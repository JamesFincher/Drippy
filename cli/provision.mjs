/**
 * Idempotent Cloudflare infrastructure provisioning, deploy-state tracking,
 * D1 Time Travel pre-migration bookmarks, post-deploy OpenAPI parity canary
 * verification, rollback automation, and environment teardown.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { detectCfCli, runCfJson } from "./cf-driver.mjs";
import {
  computeIncrementalDoMigrations,
  envDomainName,
  envResourceName,
  generateCloudflareConfigTs,
  generateWranglerJsoncForEnv,
  getSpecDoClasses,
  normalizeEnv,
} from "./cloudflare-config.mjs";
import { checkSecretReadiness } from "./secrets.mjs";

function deployStatePath(drippyRoot, env) {
  const safeEnv = normalizeEnv(env);
  return path.join(drippyRoot, `deploy-state.${safeEnv}.json`);
}

function createEmptyDeployState(env) {
  return {
    schemaVersion: 1,
    env: normalizeEnv(env),
    service: null,
    workerName: null,
    updatedAt: null,
    doMigrations: [],
    resources: {
      d1: {},
      kv: {},
      r2: {},
      queues: {},
      hyperdrive: {},
      vectorize: {},
      domains: {},
    },
    deployments: [],
    d1Bookmarks: {},
  };
}

/**
 * Loads `.drippy/deploy-state.<env>.json` idempotently, returning a clean initial
 * state structure when the file does not yet exist.
 */
export function loadDeployState(drippyRoot, env = "prod") {
  const safeEnv = normalizeEnv(env);
  const filePath = deployStatePath(drippyRoot, safeEnv);
  if (!fs.existsSync(filePath)) {
    return createEmptyDeployState(safeEnv);
  }
  const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  const base = createEmptyDeployState(safeEnv);
  return {
    ...base,
    ...parsed,
    env: safeEnv,
    doMigrations: Array.isArray(parsed.doMigrations) ? parsed.doMigrations : [],
    resources: {
      ...base.resources,
      ...(parsed.resources || {}),
    },
    deployments: Array.isArray(parsed.deployments) ? parsed.deployments : [],
    d1Bookmarks: parsed.d1Bookmarks && typeof parsed.d1Bookmarks === "object" ? parsed.d1Bookmarks : {},
  };
}

/**
 * Persists `.drippy/deploy-state.<env>.json` atomically.
 */
export function saveDeployState(drippyRoot, env = "prod", state = {}) {
  const safeEnv = normalizeEnv(env);
  const filePath = deployStatePath(drippyRoot, safeEnv);
  fs.mkdirSync(drippyRoot, { recursive: true });
  const nextState = {
    ...createEmptyDeployState(safeEnv),
    ...state,
    env: safeEnv,
    updatedAt: new Date().toISOString(),
  };
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(nextState, null, 2)}\n`);
  fs.renameSync(tmpPath, filePath);
  return { statePath: filePath, state: nextState };
}

function getDesiredInfra(spec, env) {
  const globalTables = (spec.tables || []).filter((t) => t.scope === "global" && t.engine !== "postgres");
  const explicitD1 = (spec.bindings || []).filter((b) => b.kind === "d1");
  const d1List =
    explicitD1.length > 0
      ? explicitD1
      : globalTables.length > 0
        ? [{ name: "DB", replication: globalTables.find((t) => t.replication)?.replication || null }]
        : [];

  const d1 = d1List.map((b) => ({
    kind: "d1",
    binding: b.name,
    name: envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env),
    replication: b.replication || null,
    jurisdiction: spec.shardJurisdiction || null,
  }));

  const kv = (spec.bindings || [])
    .filter((b) => b.kind === "kv")
    .map((b) => ({
      kind: "kv",
      binding: b.name,
      name: envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env),
      jurisdiction: spec.shardJurisdiction || null,
    }));

  const r2 = (spec.bindings || [])
    .filter((b) => b.kind === "r2")
    .map((b) => ({
      kind: "r2",
      binding: b.name,
      name: envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env),
      jurisdiction: spec.shardJurisdiction || null,
    }));

  const queueMap = new Map();
  for (const b of (spec.bindings || []).filter((x) => x.kind === "queue")) {
    queueMap.set(b.name, {
      kind: "queues",
      binding: b.name,
      name: envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env),
      jurisdiction: spec.shardJurisdiction || null,
    });
  }
  for (const ev of spec.r2Events || []) {
    if (!queueMap.has(ev.queue)) {
      queueMap.set(ev.queue, {
        kind: "queues",
        binding: ev.queue,
        name: envResourceName(`${spec.name}-${ev.queue.toLowerCase().replace(/_/g, "-")}`, env),
        jurisdiction: spec.shardJurisdiction || null,
      });
    }
  }
  const queues = [...queueMap.values()];

  const hyperdrive = (spec.bindings || [])
    .filter((b) => b.kind === "hyperdrive")
    .map((b) => ({
      kind: "hyperdrive",
      binding: b.name,
      name: envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env),
    }));

  const vectorize = (spec.bindings || [])
    .filter((b) => b.kind === "vectorize")
    .map((b) => ({
      kind: "vectorize",
      binding: b.name,
      name: envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env),
    }));

  const domains = (spec.domains || []).map((d) => ({
    kind: "domains",
    binding: d.host,
    name: envDomainName(d.host, env),
    zone: d.zone,
    saas: Boolean(d.saas),
  }));

  return { d1, kv, r2, queues, hyperdrive, vectorize, domains };
}

/**
 * Compares desired BloodSpec infrastructure against recorded `.drippy/deploy-state.<env>.json`
 * (and optional `opts.liveResources`) across D1, KV, R2, Queues, Hyperdrive, Vectorize,
 * incremental DO migrations, and custom domains.
 */
export function planInfraDiff(spec, deployState, opts = {}) {
  const env = normalizeEnv(opts.env || deployState?.env || "prod");
  const state = deployState || createEmptyDeployState(env);
  const recorded = state.resources || {};
  const live = opts.liveResources || {};
  const desired = getDesiredInfra(spec, env);

  const toCreate = [];
  const toUpdate = [];
  const unchanged = [];

  const checkCategory = (category, items) => {
    const recMap = recorded[category] || {};
    const liveList = Array.isArray(live[category]) ? live[category] : [];

    for (const item of items) {
      const rec = recMap[item.binding];
      const liveMatch = liveList.find(
        (entry) =>
          entry &&
          ((rec?.id && (entry.id === rec.id || entry.uuid === rec.id || entry.queue_id === rec.id)) ||
            entry.name === item.name ||
            entry.title === item.name ||
            entry.queue_name === item.name)
      );

      if (!rec && !liveMatch) {
        toCreate.push({
          ...item,
          reason: `Missing ${category} resource '${item.name}' in env '${env}'`,
        });
        continue;
      }

      const currentName = rec?.name || rec?.title || liveMatch?.name || liveMatch?.title || liveMatch?.queue_name;
      const currentId = rec?.id || liveMatch?.uuid || liveMatch?.id || liveMatch?.queue_id || null;

      if (currentName && currentName !== item.name) {
        toUpdate.push({
          ...item,
          id: currentId,
          current: rec || liveMatch,
          reason: `${category} resource renamed '${currentName}' -> '${item.name}'`,
        });
      } else if (category === "d1" && item.replication && rec?.replication && rec.replication !== item.replication) {
        toUpdate.push({
          ...item,
          id: currentId,
          current: rec,
          reason: `D1 replication mode changed '${rec.replication}' -> '${item.replication}'`,
        });
      } else {
        unchanged.push({
          ...item,
          id: currentId,
        });
      }
    }
  };

  checkCategory("d1", desired.d1);
  checkCategory("kv", desired.kv);
  checkCategory("r2", desired.r2);
  checkCategory("queues", desired.queues);
  checkCategory("hyperdrive", desired.hyperdrive);
  checkCategory("vectorize", desired.vectorize);
  checkCategory("domains", desired.domains);

  const currentDoClasses = getSpecDoClasses(spec);
  const migrationsPlan = computeIncrementalDoMigrations(state.doMigrations || [], currentDoClasses);
  if (migrationsPlan.changed) {
    const isInitial = (state.doMigrations || []).length === 0;
    const entry = {
      kind: "doMigrations",
      tag: migrationsPlan.latestTag,
      classes: migrationsPlan.addedClasses,
      reason: `Append incremental DO SQLite migration ${migrationsPlan.latestTag} (${migrationsPlan.addedClasses.join(", ")})`,
    };
    if (isInitial) toCreate.push(entry);
    else toUpdate.push(entry);
  } else if (migrationsPlan.latestTag) {
    unchanged.push({
      kind: "doMigrations",
      tag: migrationsPlan.latestTag,
      classes: currentDoClasses,
    });
  }

  return {
    env,
    workerName: envResourceName(spec.name, env),
    toCreate,
    toUpdate,
    unchanged,
    migrationsPlan,
  };
}

function canonicalizeJson(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalizeJson);
  const sorted = {};
  for (const k of Object.keys(value).sort()) {
    sorted[k] = canonicalizeJson(value[k]);
  }
  return sorted;
}

function sha256CanonicalJson(input) {
  const obj = typeof input === "string" ? JSON.parse(input) : input;
  const canonical = JSON.stringify(canonicalizeJson(obj));
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

function selectHealthPath(opts = {}) {
  if (opts.healthPath) return opts.healthPath;
  const routes = opts.spec?.routes || [];
  const explicitHealth = routes.find((r) => r.method === "GET" && r.pattern === "/health");
  if (explicitHealth) return "/health";
  const firstStaticGet = routes.find((r) => r.method === "GET" && (!r.params || r.params.length === 0));
  return firstStaticGet ? firstStaticGet.pattern : "/health";
}

/**
 * Post-deploy live canary verification:
 * 1. `GET /openapi.json` canonical SHA-256 matches compiled `expectedOpenApiJson`
 * 2. `GET /_bench/router` returns `404` (proving `DRIPPY_DEV_MODE="false"`)
 * 3. `GET /health` (or first static GET route) returns HTTP status `< 500`
 */
export async function verifyPostDeployCanary(baseUrl, expectedOpenApiJson, opts = {}) {
  const fetchFn = opts.fetchFn || globalThis.fetch;
  if (typeof fetchFn !== "function") {
    throw new Error("verifyPostDeployCanary requires globalThis.fetch or opts.fetchFn");
  }
  const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
  if (!cleanBase) {
    throw new Error("verifyPostDeployCanary requires a non-empty baseUrl");
  }

  const expectedSha256 = sha256CanonicalJson(expectedOpenApiJson);
  const failures = [];
  let actualSha256 = null;

  // 1. OpenAPI parity check
  let openapiParity = { ok: false, status: null, expectedSha256, actualSha256: null };
  try {
    const resp = await fetchFn(`${cleanBase}/openapi.json`, { method: "GET" });
    const bodyText = await resp.text();
    if (resp.status !== 200) {
      failures.push(`GET /openapi.json returned HTTP ${resp.status} (expected 200)`);
      openapiParity = { ok: false, status: resp.status, expectedSha256, actualSha256: null };
    } else {
      actualSha256 = sha256CanonicalJson(bodyText);
      const matched = actualSha256 === expectedSha256;
      if (!matched) {
        failures.push(`OpenAPI SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`);
      }
      openapiParity = { ok: matched, status: resp.status, expectedSha256, actualSha256 };
    }
  } catch (err) {
    failures.push(`GET /openapi.json failed: ${err.message}`);
  }

  // 2. Production dev-mode guard (`/_bench/router` MUST return 404)
  let devModeDisabled = { ok: false, status: null };
  try {
    const resp = await fetchFn(`${cleanBase}/_bench/router`, { method: "GET" });
    const ok = resp.status === 404;
    if (!ok) {
      failures.push(`GET /_bench/router returned HTTP ${resp.status} (expected 404; DRIPPY_DEV_MODE may be enabled!)`);
    }
    devModeDisabled = { ok, status: resp.status };
  } catch (err) {
    failures.push(`GET /_bench/router failed: ${err.message}`);
  }

  // 3. Health / first GET route returns < 500
  const healthPath = selectHealthPath(opts);
  let health = { ok: false, path: healthPath, status: null };
  try {
    const resp = await fetchFn(`${cleanBase}${healthPath}`, { method: "GET" });
    const ok = resp.status < 500;
    if (!ok) {
      failures.push(`GET ${healthPath} returned HTTP ${resp.status} (expected < 500)`);
    }
    health = { ok, path: healthPath, status: resp.status };
  } catch (err) {
    failures.push(`GET ${healthPath} failed: ${err.message}`);
  }

  return {
    ok: failures.length === 0,
    baseUrl: cleanBase,
    expectedSha256,
    actualSha256,
    checks: {
      openapiParity,
      devModeDisabled,
      health,
    },
    failures,
  };
}

function extractApiId(data, keys) {
  if (!data || typeof data !== "object") return null;
  const targets = [data, data.result, data.data].filter((x) => x && typeof x === "object");
  for (const t of targets) {
    for (const k of keys) {
      if (typeof t[k] === "string" && t[k].trim()) return t[k].trim();
    }
  }
  return null;
}

/**
 * Full 7-step idempotent Cloudflare deploy pipeline:
 *   1. Pre-deploy secret readiness check
 *   2. Load `.drippy/deploy-state.<env>.json` & compute incremental DO migrations
 *   3. Emit `.drippy/<svc>/cloudflare.config.ts` and updated `wrangler.jsonc` fallback
 *   4. Provision missing resources via `cf` JSON stdout, storing real API IDs
 *   5. Capture D1 Time Travel bookmark BEFORE applying D1 migrations (strictly by DB ID)
 *   6. Deploy via `cf deploy` / progressive `--canary` (`5% -> 25% -> 100%`) / `wrangler deploy`
 *   7. Verify live post-deploy canary, triggering automatic rollback + surfacing D1 bookmark on failure
 */
export async function deployServiceWithCf(build, opts = {}) {
  const spec = build.spec;
  const drippyRoot = build.drippyRoot || path.join(spec.serviceDir || ".", ".drippy");
  const outDir = build.outDir || path.join(drippyRoot, spec.name);
  const env = normalizeEnv(opts.env || "prod");
  const dryRun = Boolean(opts.dryRun);
  const workerName = envResourceName(spec.name, env);

  const driverInfo = opts.driver
    ? {
        available: opts.driver === "cf",
        driver: opts.driver,
        bin: opts.bin || opts.driver,
        version: opts.driver === "cf" ? "1.3.0" : null,
      }
    : detectCfCli(opts);

  const steps = [];
  const commands = [];

  // Step 1: Pre-deploy secret readiness check
  const secretCheck = checkSecretReadiness(spec, {
    ...opts,
    env,
    serviceDir: spec.serviceDir,
    checkRemote: !dryRun && driverInfo.driver === "cf" && opts.checkRemote !== false,
  });
  steps.push({ step: 1, name: "secret_readiness", ok: secretCheck.ok, missing: secretCheck.missing });
  if (!secretCheck.ok && !opts.skipSecretCheck && !dryRun) {
    throw new Error(
      `[SECRETS_MISSING] Missing required production secret(s) for '${workerName}': ${secretCheck.missing.join(", ")}. Populate .dev.vars and run 'drippy secrets push --env ${env}' first.`
    );
  }

  // Step 2: Load deploy state & compute incremental DO migrations
  const state = loadDeployState(drippyRoot, env);
  const infraPlan = planInfraDiff(spec, state, { env, liveResources: opts.liveResources });
  const migrationsPlan = infraPlan.migrationsPlan;
  steps.push({
    step: 2,
    name: "deploy_state_and_do_migrations",
    ok: true,
    latestTag: migrationsPlan.latestTag,
    changed: migrationsPlan.changed,
    toCreateCount: infraPlan.toCreate.length,
  });

  // Step 3: Emit cloudflare.config.ts and updated wrangler.jsonc fallback
  fs.mkdirSync(outDir, { recursive: true });
  const cfConfigPath = path.join(outDir, "cloudflare.config.ts");
  const wranglerConfigPath = path.join(outDir, "wrangler.jsonc");
  const writeConfigs = () => {
    fs.writeFileSync(cfConfigPath, generateCloudflareConfigTs(spec, outDir, { env, deployState: state }));
    fs.writeFileSync(
      wranglerConfigPath,
      generateWranglerJsoncForEnv(spec, outDir, {
        env,
        deployState: state,
        migrations: migrationsPlan.migrations,
      })
    );
  };
  writeConfigs();
  steps.push({
    step: 3,
    name: "emit_configs",
    ok: true,
    cfConfigPath,
    wranglerConfigPath,
  });

  // Step 4: Provision missing resources via `cf` JSON stdout
  const provisioned = [];
  let stateMutatedWithIds = false;

  for (const item of infraPlan.toCreate) {
    if (item.kind === "doMigrations" || item.kind === "domains") continue;

    let cfArgs = null;
    if (item.kind === "d1") {
      cfArgs = ["d1", "create", "--name", item.name];
      if (item.replication) cfArgs.push("--read-replication-mode", "auto");
      if (item.jurisdiction) cfArgs.push("--jurisdiction", item.jurisdiction);
    } else if (item.kind === "kv") {
      cfArgs = ["kv", "namespaces", "create", "--title", item.name];
      if (item.jurisdiction) cfArgs.push("--jurisdiction", item.jurisdiction);
    } else if (item.kind === "r2") {
      cfArgs = ["r2", "buckets", "create", "--name", item.name];
    } else if (item.kind === "queues") {
      cfArgs = ["queues", "create", "--queue-name", item.name];
      if (item.jurisdiction) cfArgs.push("--jurisdiction", item.jurisdiction);
    } else if (item.kind === "hyperdrive") {
      cfArgs = ["hyperdrive", "create", "--name", item.name];
      const origin = opts.hyperdriveOrigins?.[item.binding];
      if (origin?.host) cfArgs.push("--origin-host", String(origin.host));
      if (origin?.port) cfArgs.push("--origin-port", String(origin.port));
      if (origin?.database) cfArgs.push("--origin-database", String(origin.database));
      if (origin?.user) cfArgs.push("--origin-user", String(origin.user));
      if (origin?.password) cfArgs.push("--origin-password", String(origin.password));
      if (origin?.scheme) cfArgs.push("--origin-scheme", String(origin.scheme));
    } else if (item.kind === "vectorize") {
      const vecCfg = opts.vectorizeConfig?.[item.binding] || {};
      cfArgs = [
        "vectorize",
        "create",
        "--name",
        item.name,
        "--index-config-dimensions",
        String(vecCfg.dimensions || 768),
        "--index-config-metric",
        String(vecCfg.metric || "cosine"),
      ];
    }

    if (!cfArgs) continue;
    const res = runCfJson(cfArgs, { ...opts, bin: driverInfo.driver === "cf" ? driverInfo.bin : "cf", dryRun, cwd: outDir });
    commands.push(res.command);

    if (!dryRun) {
      const realId = extractApiId(res.data, ["uuid", "id", "queue_id", "database_id"]);
      if (item.kind === "d1") {
        if (!realId) {
          throw new Error(`Failed to extract D1 database ID from 'cf d1 create --name ${item.name}' output`);
        }
        state.resources.d1[item.binding] = {
          id: realId,
          name: item.name,
          binding: item.binding,
          replication: item.replication || null,
        };
      } else if (item.kind === "kv") {
        state.resources.kv[item.binding] = { id: realId, title: item.name, name: item.name, binding: item.binding };
      } else if (item.kind === "r2") {
        state.resources.r2[item.binding] = { name: item.name, binding: item.binding };
      } else if (item.kind === "queues") {
        state.resources.queues[item.binding] = { id: realId, name: item.name, binding: item.binding };
      } else if (item.kind === "hyperdrive") {
        state.resources.hyperdrive[item.binding] = { id: realId, name: item.name, binding: item.binding };
      } else if (item.kind === "vectorize") {
        state.resources.vectorize[item.binding] = { name: item.name, binding: item.binding };
      }
      stateMutatedWithIds = true;
      provisioned.push({ kind: item.kind, binding: item.binding, name: item.name, id: realId });
    } else {
      provisioned.push({ kind: item.kind, binding: item.binding, name: item.name, id: null, planned: true });
    }
  }

  if (stateMutatedWithIds && !dryRun) {
    state.service = spec.name;
    state.workerName = workerName;
    saveDeployState(drippyRoot, env, state);
    writeConfigs();
  }
  steps.push({ step: 4, name: "provision_resources", ok: true, provisioned });

  // Step 5: D1 Time Travel pre-migration bookmarks + `cf d1 migrations apply <database-id>`
  const d1Bookmarks = [];
  const d1MigrationsApplied = [];
  const d1Entries = Object.values(state.resources.d1 || {});
  const plannedD1Entries = dryRun
    ? infraPlan.toCreate.filter((x) => x.kind === "d1").map((x) => ({ id: `<database-id:${x.binding}>`, name: x.name, binding: x.binding }))
    : [];

  for (const db of [...d1Entries, ...plannedD1Entries]) {
    const dbId = db.id;
    // Strict invariant: NEVER pass database_name to `cf d1 migrations apply` — API database ID required!
    if (!dbId || (!dryRun && dbId === db.name)) {
      throw new Error(
        `[D1_DATABASE_ID_REQUIRED] Refusing to run 'cf d1 migrations apply' for binding '${db.binding}': missing real D1 database ID (never pass database name '${db.name}')`
      );
    }

    const bmRes = runCfJson(["d1", "time-travel", "get-bookmark", dbId], {
      ...opts,
      bin: driverInfo.driver === "cf" ? driverInfo.bin : "cf",
      dryRun,
      cwd: outDir,
    });
    commands.push(bmRes.command);

    const bookmark = dryRun
      ? `<bookmark:${db.binding}>`
      : extractApiId(bmRes.data, ["bookmark"]) || null;

    d1Bookmarks.push({ binding: db.binding, databaseId: dbId, bookmark });
    if (!dryRun && bookmark) {
      state.d1Bookmarks[dbId] = {
        binding: db.binding,
        databaseId: dbId,
        bookmark,
        capturedAt: new Date().toISOString(),
      };
      // Checkpoint bookmark immediately BEFORE applying destructive/irreversible D1 SQL migrations
      saveDeployState(drippyRoot, env, state);
    }

    const migRes = runCfJson(["d1", "migrations", "apply", dbId], {
      ...opts,
      bin: driverInfo.driver === "cf" ? driverInfo.bin : "cf",
      dryRun,
      cwd: outDir,
    });
    commands.push(migRes.command);
    d1MigrationsApplied.push({ binding: db.binding, databaseId: dbId, dryRun, ok: migRes.ok });
  }
  steps.push({
    step: 5,
    name: "d1_bookmarks_and_migrations",
    ok: true,
    bookmarks: d1Bookmarks,
    migrationsApplied: d1MigrationsApplied,
  });

  // Step 6: Deploy Worker via `cf deploy` / progressive `--canary` / `wrangler deploy` fallback
  const activeDeployments = state.deployments.filter((d) => d && d.status !== "rolled_back" && d.versionId);
  const previousVersionId =
    opts.previousVersionId ||
    (activeDeployments.length > 0 ? activeDeployments[activeDeployments.length - 1]?.versionId || null : null);

  let deployedVersionId = null;
  const deployCommands = [];
  const canaryRolloutSteps = [];

  if (driverInfo.driver === "cf") {
    const deployArgs = ["deploy"];
    if (opts.mode) deployArgs.push("--mode", String(opts.mode));
    const depRes = runCfJson(deployArgs, { ...opts, bin: driverInfo.bin, dryRun, cwd: outDir });
    commands.push(depRes.command);
    deployCommands.push(depRes.command);
    deployedVersionId = dryRun
      ? "<new-version-id>"
      : extractApiId(depRes.data, ["version_id", "versionId", "id"]) || opts.versionId || null;

    if (opts.canary) {
      const stages = Array.isArray(opts.canarySteps) && opts.canarySteps.length > 0 ? opts.canarySteps : [5, 25, 100];
      for (const pct of stages) {
        const versions =
          pct < 100 && previousVersionId
            ? [
                { version_id: deployedVersionId || "<new-version-id>", percentage: pct },
                { version_id: previousVersionId, percentage: 100 - pct },
              ]
            : [{ version_id: deployedVersionId || "<new-version-id>", percentage: 100 }];

        const stageRes = runCfJson(
          [
            "workers",
            "deployments",
            "create",
            "--worker",
            workerName,
            "--strategy",
            "percentage",
            "--versions",
            JSON.stringify(versions),
          ],
          { ...opts, bin: driverInfo.bin, dryRun, cwd: outDir }
        );
        commands.push(stageRes.command);
        deployCommands.push(stageRes.command);
        canaryRolloutSteps.push({ percentage: pct, versions, ok: stageRes.ok });
      }
    }
  } else {
    const wranglerArgs = ["deploy", "-c", wranglerConfigPath];
    if (dryRun) wranglerArgs.push("--dry-run");
    const wranglerCmd = [driverInfo.bin || "wrangler", ...wranglerArgs];
    commands.push(wranglerCmd);
    deployCommands.push(wranglerCmd);
    if (!dryRun) {
      const res = runCfJson(wranglerArgs, { ...opts, bin: driverInfo.bin || "wrangler", dryRun: false, cwd: outDir });
      deployedVersionId = extractApiId(res.data, ["version_id", "id"]) || null;
    }
  }

  steps.push({
    step: 6,
    name: "deploy_worker",
    ok: true,
    driver: driverInfo.driver,
    versionId: deployedVersionId,
    canaryRolloutSteps,
  });

  // Step 7: Post-deploy live canary parity check + automatic rollback on failure
  let statePath = deployStatePath(drippyRoot, env);
  let canary = null;
  let rollback = null;
  if (opts.canaryUrl && (!dryRun || opts.verifyInDryRun)) {
    const expectedOpenApiJson =
      opts.expectedOpenApiJson ||
      (fs.existsSync(path.join(outDir, "contracts", "openapi.json"))
        ? fs.readFileSync(path.join(outDir, "contracts", "openapi.json"), "utf8")
        : null);

    if (!expectedOpenApiJson) {
      throw new Error(`Cannot run post-deploy canary verification: missing expected OpenAPI JSON at ${path.join(outDir, "contracts", "openapi.json")}`);
    }

    canary = await verifyPostDeployCanary(opts.canaryUrl, expectedOpenApiJson, {
      fetchFn: opts.fetchFn,
      spec,
      healthPath: opts.healthPath,
    });
    steps.push({ step: 7, name: "post_deploy_canary", ok: canary.ok, failures: canary.failures });

    if (!canary.ok) {
      const d1RestoreCommands = d1Bookmarks
        .filter((b) => b.databaseId && b.bookmark)
        .map((b) => [
          driverInfo.driver === "cf" ? driverInfo.bin : "cf",
          "d1",
          "time-travel",
          "restore",
          b.databaseId,
          "--bookmark",
          b.bookmark,
        ]);

      let workerRollback = null;
      if (previousVersionId && driverInfo.driver === "cf") {
        const rbVersions = [{ version_id: previousVersionId, percentage: 100 }];
        const rbRes = runCfJson(
          [
            "workers",
            "deployments",
            "create",
            "--worker",
            workerName,
            "--strategy",
            "percentage",
            "--versions",
            JSON.stringify(rbVersions),
          ],
          { ...opts, bin: driverInfo.bin, dryRun, cwd: outDir }
        );
        commands.push(rbRes.command);
        workerRollback = { executed: !dryRun, ok: rbRes.ok, command: rbRes.command, previousVersionId };
      }

      if (!dryRun) {
        state.service = spec.name;
        state.workerName = workerName;
        state.doMigrations = migrationsPlan.migrations;
        state.deployments.push({
          versionId: deployedVersionId,
          previousVersionId,
          deployedAt: new Date().toISOString(),
          driver: driverInfo.driver,
          canary: Boolean(opts.canary),
          status: "rolled_back",
        });
        const saved = saveDeployState(drippyRoot, env, state);
        statePath = saved.statePath;
      }

      rollback = {
        triggered: true,
        previousVersionId,
        workerRollback,
        d1Bookmarks,
        d1RestoreCommands,
      };

      return {
        ok: false,
        rolledBack: Boolean(workerRollback?.ok),
        env,
        dryRun,
        driver: driverInfo.driver,
        service: spec.name,
        workerName,
        statePath,
        cfConfigPath,
        wranglerConfigPath,
        secretCheck,
        infraPlan,
        provisioned,
        d1Bookmarks,
        versionId: deployedVersionId,
        canary,
        rollback,
        steps,
        commands,
      };
    }
  } else {
    steps.push({ step: 7, name: "post_deploy_canary", ok: true, skipped: true });
  }

  // Persist active deploy state only AFTER canary verification passes (never mutate state on dryRun)
  if (!dryRun) {
    state.service = spec.name;
    state.workerName = workerName;
    state.doMigrations = migrationsPlan.migrations;
    state.deployments.push({
      versionId: deployedVersionId,
      previousVersionId,
      deployedAt: new Date().toISOString(),
      driver: driverInfo.driver,
      canary: Boolean(opts.canary),
      status: "active",
    });
    const saved = saveDeployState(drippyRoot, env, state);
    statePath = saved.statePath;
  }

  return {
    ok: true,
    rolledBack: false,
    env,
    dryRun,
    driver: driverInfo.driver,
    service: spec.name,
    workerName,
    statePath,
    cfConfigPath,
    wranglerConfigPath,
    secretCheck,
    infraPlan,
    provisioned,
    d1Bookmarks,
    versionId: deployedVersionId,
    canary,
    rollback,
    steps,
    commands,
  };
}

/**
 * Tears down ephemeral preview/staging Cloudflare resources recorded in `.drippy/deploy-state.<env>.json`.
 * HARD-REFUSES `env === "prod"` unless `opts.confirmProd === true`.
 */
export function destroyEnvResources(spec, drippyRoot, opts = {}) {
  const env = normalizeEnv(opts.env || "prod");
  if (env === "prod" && opts.confirmProd !== true) {
    throw new Error(
      `[PROD_DESTROY_REFUSED] Refusing to destroy production resources for '${spec?.name || "service"}'. Pass confirmProd: true explicitly to override.`
    );
  }

  const dryRun = Boolean(opts.dryRun);
  const statePath = deployStatePath(drippyRoot, env);
  const state = loadDeployState(drippyRoot, env);
  const resMap = state.resources || {};
  const bin = opts.bin || "cf";

  const deleted = [];
  const commands = [];

  const runDelete = (kind, binding, identifier, cfArgs) => {
    const res = runCfJson(cfArgs, { ...opts, bin, dryRun, throwOnError: opts.throwOnError ?? false });
    commands.push(res.command);
    deleted.push({
      kind,
      binding,
      identifier,
      ok: res.ok,
      dryRun,
      command: res.command,
    });
  };

  for (const [binding, item] of Object.entries(resMap.d1 || {})) {
    if (item?.id) runDelete("d1", binding, item.id, ["d1", "delete", item.id]);
  }
  for (const [binding, item] of Object.entries(resMap.kv || {})) {
    if (item?.id) runDelete("kv", binding, item.id, ["kv", "namespaces", "delete", item.id]);
  }
  for (const [binding, item] of Object.entries(resMap.r2 || {})) {
    if (item?.name) runDelete("r2", binding, item.name, ["r2", "buckets", "delete", item.name]);
  }
  for (const [binding, item] of Object.entries(resMap.queues || {})) {
    if (item?.id) runDelete("queues", binding, item.id, ["queues", "delete", item.id]);
  }
  for (const [binding, item] of Object.entries(resMap.hyperdrive || {})) {
    if (item?.id) runDelete("hyperdrive", binding, item.id, ["hyperdrive", "delete", item.id]);
  }
  for (const [binding, item] of Object.entries(resMap.vectorize || {})) {
    if (item?.name) runDelete("vectorize", binding, item.name, ["vectorize", "delete", item.name]);
  }

  let stateRemoved = false;
  if (!dryRun && fs.existsSync(statePath)) {
    fs.unlinkSync(statePath);
    stateRemoved = true;
  }

  return {
    ok: deleted.every((d) => d.ok),
    env,
    dryRun,
    service: spec?.name || state.service || null,
    workerName: state.workerName || (spec?.name ? envResourceName(spec.name, env) : null),
    deleted,
    commands,
    statePath,
    stateRemoved,
  };
}
