/**
 * Idempotent Cloudflare infrastructure provisioning, deploy-state tracking,
 * D1 Time Travel pre-migration bookmarks, post-deploy OpenAPI parity canary
 * verification, rollback automation, and environment teardown.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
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
import { detectDestructiveSqlChanges, diffBloodSpecs } from "./diff.mjs";
import { checkSecretReadiness } from "./secrets.mjs";

function deployStatePath(bloodworkerRoot, env) {
  const safeEnv = normalizeEnv(env);
  return path.join(bloodworkerRoot, `deploy-state.${safeEnv}.json`);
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
 * Loads `.bw/deploy-state.<env>.json` idempotently, returning a clean initial
 * state structure when the file does not yet exist.
 */
export function loadDeployState(bloodworkerRoot, env = "prod") {
  const safeEnv = normalizeEnv(env);
  const filePath = deployStatePath(bloodworkerRoot, safeEnv);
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
 * Persists `.bw/deploy-state.<env>.json` atomically.
 */
export function saveDeployState(bloodworkerRoot, env = "prod", state = {}) {
  const safeEnv = normalizeEnv(env);
  const filePath = deployStatePath(bloodworkerRoot, safeEnv);
  fs.mkdirSync(bloodworkerRoot, { recursive: true });
  const nextState = {
    ...createEmptyDeployState(safeEnv),
    ...state,
    env: safeEnv,
    updatedAt: new Date().toISOString(),
  };
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeFileSync(fd, `${JSON.stringify(nextState, null, 2)}\n`, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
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
    name: b.resourceName
      ? env === "prod" ? b.resourceName : envResourceName(b.resourceName, env)
      : envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env),
    ...(b.resourceId ? { id: b.resourceId } : {}),
    replication: b.replication || null,
    jurisdiction: spec.shardJurisdiction || null,
  }));

  const kv = (spec.bindings || [])
    .filter((b) => b.kind === "kv")
    .map((b) => ({
      kind: "kv",
      binding: b.name,
      name: b.resourceName
        ? env === "prod" ? b.resourceName : envResourceName(b.resourceName, env)
        : envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env),
      ...(b.resourceId ? { id: b.resourceId } : {}),
      jurisdiction: spec.shardJurisdiction || null,
    }));

  const r2 = (spec.bindings || [])
    .filter((b) => b.kind === "r2")
    .map((b) => ({
      kind: "r2",
      binding: b.name,
      name: b.resourceName
        ? env === "prod" ? b.resourceName : envResourceName(b.resourceName, env)
        : envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env),
      jurisdiction: spec.shardJurisdiction || null,
    }));

  const queueByName = new Map();
  const queueBindingResourceMap = new Map(
    (spec.bindings || [])
      .filter((x) => x.kind === "queue" && x.resourceName)
      .map((x) => [x.name, x.resourceName])
  );
  const resolveQueueName = (raw, explicitQueueName = null) => {
    const pinned = queueBindingResourceMap.get(raw) || explicitQueueName;
    if (pinned) return env === "prod" ? pinned : envResourceName(pinned, env);
    const isUpperSnake = /^[A-Z][A-Z0-9_]*$/.test(raw);
    const base = isUpperSnake ? `${spec.name}-${raw.toLowerCase().replace(/_/g, "-")}` : raw;
    return envResourceName(base, env);
  };
  const addQueue = (binding, name) => {
    if (!name || queueByName.has(name)) return;
    queueByName.set(name, {
      kind: "queues",
      binding,
      name,
      jurisdiction: spec.shardJurisdiction || null,
    });
  };
  for (const b of (spec.bindings || []).filter((x) => x.kind === "queue")) {
    addQueue(
      b.name,
      b.resourceName
        ? env === "prod" ? b.resourceName : envResourceName(b.resourceName, env)
        : envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env)
    );
  }
  for (const ev of [...(spec.r2Events || []), ...(spec.r2Triggers || [])]) {
    if (!ev?.queue) continue;
    addQueue(ev.queue, resolveQueueName(ev.queue));
  }
  for (const qc of spec.queueConsumers || []) {
    if (!qc?.queue) continue;
    addQueue(qc.queue, resolveQueueName(qc.queue, qc.queueName));
    const dlqRaw = qc.dlq || qc.deadLetterQueue || qc.dead_letter_queue;
    if (dlqRaw) {
      addQueue(dlqRaw, resolveQueueName(dlqRaw));
    }
  }
  const queues = [...queueByName.values()];

  const hyperdrive = (spec.bindings || [])
    .filter((b) => b.kind === "hyperdrive")
    .map((b) => ({
      kind: "hyperdrive",
      binding: b.name,
      name: b.resourceName
        ? env === "prod" ? b.resourceName : envResourceName(b.resourceName, env)
        : envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env),
      ...(b.resourceId ? { id: b.resourceId } : {}),
    }));

  const vectorize = (spec.bindings || [])
    .filter((b) => b.kind === "vectorize")
    .map((b) => ({
      kind: "vectorize",
      binding: b.name,
      name: b.resourceName
        ? env === "prod" ? b.resourceName : envResourceName(b.resourceName, env)
        : envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env),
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
 * Compares desired BloodSpec infrastructure against recorded `.bw/deploy-state.<env>.json`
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
      const targetId = rec?.id || item.id || null;
      const liveMatch = liveList.find(
        (entry) =>
          entry &&
          ((targetId && (entry.id === targetId || entry.uuid === targetId || entry.queue_id === targetId)) ||
            entry.name === item.name ||
            entry.title === item.name ||
            entry.queue_name === item.name)
      );

      // Explicit pinned resourceId in @bloodworker.binding (id="...") is already provisioned externally
      if (!rec && !liveMatch && !item.id) {
        toCreate.push({
          ...item,
          reason: `Missing ${category} resource '${item.name}' in env '${env}'`,
        });
        continue;
      }

      const currentName = rec?.name || rec?.title || liveMatch?.name || liveMatch?.title || liveMatch?.queue_name || item.name;
      const currentId = rec?.id || liveMatch?.uuid || liveMatch?.id || liveMatch?.queue_id || item.id || null;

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
 * 2. `GET /_bench/router` returns `404` (proving `BLOODWORKER_DEV_MODE="false"`)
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
  const allowedPreviousSha256 = typeof opts.allowedPreviousSha256 === "string" ? opts.allowedPreviousSha256 : null;
  const reqHeaders = opts.headers && typeof opts.headers === "object" ? opts.headers : undefined;
  const failures = [];
  let actualSha256 = null;

  // 1. OpenAPI parity check
  let openapiParity = { ok: false, status: null, expectedSha256, actualSha256: null };
  try {
    const resp = await fetchFn(`${cleanBase}/openapi.json`, {
      method: "GET",
      ...(reqHeaders ? { headers: reqHeaders } : {}),
    });
    const bodyText = await resp.text();
    if (resp.status !== 200) {
      failures.push(`GET /openapi.json returned HTTP ${resp.status} (expected 200)`);
      openapiParity = { ok: false, status: resp.status, expectedSha256, actualSha256: null };
    } else {
      actualSha256 = sha256CanonicalJson(bodyText);
      const matched =
        actualSha256 === expectedSha256 || (allowedPreviousSha256 !== null && actualSha256 === allowedPreviousSha256);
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
    const resp = await fetchFn(`${cleanBase}/_bench/router`, {
      method: "GET",
      ...(reqHeaders ? { headers: reqHeaders } : {}),
    });
    const ok = resp.status === 404;
    if (!ok) {
      failures.push(`GET /_bench/router returned HTTP ${resp.status} (expected 404; BLOODWORKER_DEV_MODE may be enabled!)`);
    }
    devModeDisabled = { ok, status: resp.status };
  } catch (err) {
    failures.push(`GET /_bench/router failed: ${err.message}`);
  }

  // 3. Health / first GET route returns < 500
  const healthPath = selectHealthPath(opts);
  let health = { ok: false, path: healthPath, status: null };
  try {
    const resp = await fetchFn(`${cleanBase}${healthPath}`, {
      method: "GET",
      ...(reqHeaders ? { headers: reqHeaders } : {}),
    });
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

function extractCfListArray(data) {
  if (Array.isArray(data)) return data;
  if (!data || typeof data !== "object") return [];
  for (const candidate of [
    data.result,
    data.data,
    data.buckets,
    data.result?.buckets,
    data.queues,
    data.result?.queues,
    data.namespaces,
    data.result?.namespaces,
    data.databases,
    data.result?.databases,
    data.items,
  ]) {
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

const LIVE_ADOPT_LIST_ARGS = {
  d1: ["d1", "list"],
  kv: ["kv", "namespaces", "list"],
  r2: ["r2", "buckets", "list"],
  queues: ["queues", "list"],
  hyperdrive: ["hyperdrive", "list"],
};

function assertNoDestructiveCanaryMigrations(spec, outDir, workerName, state, opts = {}) {
  const issues = [];
  const migrationsDir = path.join(outDir, "migrations");
  if (fs.existsSync(migrationsDir) && fs.statSync(migrationsDir).isDirectory()) {
    const sqlFiles = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    for (const file of sqlFiles) {
      const content = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      const check = detectDestructiveSqlChanges(content);
      for (const issue of check.issues) {
        issues.push(`${file}: ${issue.detail}`);
      }
    }
  }

  if (opts.migrationSql) {
    const check = detectDestructiveSqlChanges(opts.migrationSql);
    for (const issue of check.issues) {
      issues.push(issue.detail);
    }
  }

  const explicitPriorSpec = opts.oldSpec || opts.previousSpec || null;
  const persistedPriorSpec =
    !explicitPriorSpec && state?.lastSpec && Array.isArray(state.lastSpec.tables)
      ? {
          name: spec.name,
          version: state.lastSpec.version || "0.0.0",
          shardKey: state.lastSpec.shardKey || null,
          routes: spec.routes || [],
          tables: state.lastSpec.tables,
          upcasts: state.lastSpec.upcasts || [],
          bindings: [],
          middlewares: [],
        }
      : null;
  const priorSpec = explicitPriorSpec || persistedPriorSpec;
  const diffResult = opts.diffResult || (priorSpec ? diffBloodSpecs(priorSpec, spec) : null);
  if (diffResult) {
    const check = detectDestructiveSqlChanges(diffResult);
    for (const issue of check.issues) {
      issues.push(issue.detail);
    }
  }

  if (issues.length > 0) {
    throw new Error(
      `[CANARY_DESTRUCTIVE_MIGRATION_BLOCKED] Refusing progressive --canary deploy for '${workerName}' due to destructive D1/schema migration(s): ${issues.join("; ")}. Use expand-and-contract (@bloodworker.upcast) migrations so automatic rollback remains safe.`
    );
  }
}

/**
 * Full 7-step idempotent Cloudflare deploy pipeline:
 *   1. Pre-deploy secret readiness check
 *   2. Load `.bw/deploy-state.<env>.json` & compute incremental DO migrations
 *   3. Emit `.bw/<svc>/cloudflare.config.ts` and updated `wrangler.jsonc` fallback
 *   4. Provision missing resources via `cf` JSON stdout, storing real API IDs
 *   5. Capture D1 Time Travel bookmark BEFORE applying D1 migrations (strictly by DB ID)
 *   6. Deploy via `cf deploy` / progressive `--canary` (`5% -> 25% -> 100%`) / `wrangler deploy`
 *   7. Verify live post-deploy canary, triggering automatic rollback + surfacing D1 bookmark on failure
 */
export async function deployServiceWithCf(build, opts = {}) {
  const spec = build.spec;
  const bloodworkerRoot = build.bloodworkerRoot || path.join(spec.serviceDir || ".", ".bw");
  const outDir = build.outDir || path.join(bloodworkerRoot, spec.name);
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
      `[SECRETS_MISSING] Missing required production secret(s) for '${workerName}': ${secretCheck.missing.join(", ")}. Populate .dev.vars and run 'bloodworker secrets push --env ${env}' first.`
    );
  }

  // Step 2: Load deploy state, adopt live Cloudflare resources if state is fresh, & compute incremental DO migrations
  const state = loadDeployState(bloodworkerRoot, env);
  if (opts.canary) {
    assertNoDestructiveCanaryMigrations(spec, outDir, workerName, state, opts);
  }

  const adopted = [];
  let adoptedMutatedState = false;
  if (driverInfo.driver === "cf" && (!dryRun || opts.adoptInDryRun)) {
    const desiredForAdopt = getDesiredInfra(spec, env);
    for (const category of ["d1", "kv", "r2", "queues", "hyperdrive"]) {
      const recMap = state.resources[category] || {};
      const preloadedLive = opts.liveResources?.[category];
      const missingItems = (desiredForAdopt[category] || []).filter((item) => !recMap[item.binding]);
      if (missingItems.length === 0) continue;

      let listItems = Array.isArray(preloadedLive) ? preloadedLive : null;
      if (!listItems) {
        const listRes = runCfJson(LIVE_ADOPT_LIST_ARGS[category], {
          ...opts,
          bin: driverInfo.bin,
          dryRun: false,
          throwOnError: false,
          cwd: outDir,
        });
        commands.push(listRes.command);
        listItems = listRes.ok ? extractCfListArray(listRes.data) : [];
      }

      for (const item of missingItems) {
        const match = listItems.find(
          (entry) =>
            entry &&
            typeof entry === "object" &&
            ((item.id && (entry.id === item.id || entry.uuid === item.id || entry.queue_id === item.id || entry.database_id === item.id)) ||
              entry.name === item.name ||
              entry.title === item.name ||
              entry.queue_name === item.name ||
              entry.bucket_name === item.name)
        );
        if (!match) continue;
        const foundId = extractApiId(match, ["uuid", "id", "queue_id", "database_id"]);
        if (category === "d1") {
          if (!foundId || foundId === item.name) continue;
          state.resources.d1[item.binding] = {
            id: foundId,
            name: item.name,
            binding: item.binding,
            replication: item.replication || null,
          };
          adopted.push({ kind: "d1", binding: item.binding, name: item.name, id: foundId });
          adoptedMutatedState = true;
        } else if (category === "kv") {
          if (!foundId) continue;
          state.resources.kv[item.binding] = {
            id: foundId,
            title: item.name,
            name: item.name,
            binding: item.binding,
          };
          adopted.push({ kind: "kv", binding: item.binding, name: item.name, id: foundId });
          adoptedMutatedState = true;
        } else if (category === "r2") {
          state.resources.r2[item.binding] = {
            ...(foundId ? { id: foundId } : {}),
            name: item.name,
            binding: item.binding,
          };
          adopted.push({ kind: "r2", binding: item.binding, name: item.name, id: foundId || item.name });
          adoptedMutatedState = true;
        } else if (category === "queues") {
          if (!foundId) continue;
          state.resources.queues[item.binding] = {
            id: foundId,
            name: item.name,
            binding: item.binding,
          };
          adopted.push({ kind: "queues", binding: item.binding, name: item.name, id: foundId });
          adoptedMutatedState = true;
        } else if (category === "hyperdrive") {
          if (!foundId) continue;
          state.resources.hyperdrive = state.resources.hyperdrive || {};
          state.resources.hyperdrive[item.binding] = {
            id: foundId,
            name: item.name,
            binding: item.binding,
          };
          adopted.push({ kind: "hyperdrive", binding: item.binding, name: item.name, id: foundId });
          adoptedMutatedState = true;
        }
      }
    }
  }

  // Support adopting existing Worker DO migrations (`--adopt-existing-migrations`,
  // `--existing-migration-tag v1`, `--adopt-do-classes StudioRoomDO`) so v1 -> v2
  // migrations append cleanly instead of colliding on tag v1.
  if (
    opts.adoptExistingMigrations &&
    (!Array.isArray(state.doMigrations) || state.doMigrations.length === 0)
  ) {
    let rawTag = "v1";
    if (opts.existingMigrationTag !== undefined && opts.existingMigrationTag !== null && String(opts.existingMigrationTag).trim() !== "") {
      const candidate = String(opts.existingMigrationTag).trim();
      if (!/^v\d+$/.test(candidate)) {
        throw new Error(
          `[INVALID_MIGRATION_TAG] Invalid --existing-migration-tag '${candidate}': expected 'v<N>' (e.g. v1, v2, v3).`
        );
      }
      rawTag = candidate;
    }
    const adoptedClasses = Array.isArray(opts.adoptDoClasses)
      ? opts.adoptDoClasses.map((c) => String(c).trim()).filter(Boolean)
      : typeof opts.adoptDoClasses === "string" && opts.adoptDoClasses.trim()
        ? opts.adoptDoClasses.split(",").map((c) => c.trim()).filter(Boolean)
        : [];
    state.doMigrations = [
      {
        tag: rawTag,
        new_sqlite_classes: adoptedClasses,
      },
    ];
    adoptedMutatedState = true;
    adopted.push({ kind: "doMigrations", tag: rawTag, classes: adoptedClasses });
  }

  const infraPlan = planInfraDiff(spec, state, { env, liveResources: opts.liveResources });
  const migrationsPlan = infraPlan.migrationsPlan;
  steps.push({
    step: 2,
    name: "deploy_state_and_do_migrations",
    ok: true,
    latestTag: migrationsPlan.latestTag,
    changed: migrationsPlan.changed,
    toCreateCount: infraPlan.toCreate.length,
    adoptedCount: adopted.length,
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
  let stateMutatedWithIds = adoptedMutatedState;
  const cfBin = driverInfo.driver === "cf" ? driverInfo.bin : "cf";
  const provisionableItems = infraPlan.toCreate.filter(
    (item) => item.kind !== "doMigrations" && item.kind !== "domains"
  );
  if (driverInfo.driver !== "cf" && !dryRun && provisionableItems.length > 0) {
    const needed = provisionableItems.map((i) => `${i.kind}:${i.binding}`).join(", ");
    throw new Error(
      `[CF_CLI_REQUIRED] Control-plane provisioning for ${needed} requires Cloudflare 'cf' CLI >= 1.3.0 ` +
        `(current driver: '${driverInfo.driver}'). Install 'cf' via 'npm install -g cf' ` +
        `(verify with 'bloodworker doctor'), or pre-provision these bindings and record their IDs in ` +
        `.bw/deploy-state.${env}.json.`
    );
  }

  for (const item of infraPlan.toCreate) {
    if (item.kind === "doMigrations" || item.kind === "domains") continue;

    if (item.kind === "hyperdrive") {
      // NEVER pass `--origin-password` on OS process argv (`ps aux`); upload via a 0o600 temp JSON file.
      const origin = opts.hyperdriveOrigins?.[item.binding];
      const hdPayload = {
        name: item.name,
        ...(origin
          ? {
              origin: {
                ...(origin.host ? { host: String(origin.host) } : {}),
                ...(origin.port ? { port: Number(origin.port) } : {}),
                ...(origin.database ? { database: String(origin.database) } : {}),
                ...(origin.user ? { user: String(origin.user) } : {}),
                ...(origin.password ? { password: String(origin.password) } : {}),
                ...(origin.scheme ? { scheme: String(origin.scheme) } : {}),
              },
            }
          : {}),
      };
      const redactedHdCmd = [
        cfBin,
        "hyperdrive",
        "create",
        "--name",
        item.name,
        "--file",
        "<temp-0600:hyperdrive-origin.json>",
      ];
      commands.push(redactedHdCmd);

      if (dryRun) {
        provisioned.push({ kind: item.kind, binding: item.binding, name: item.name, id: null, planned: true });
      } else {
        const tmpHdFile = path.join(
          os.tmpdir(),
          `bloodworker-hd-${process.pid}-${crypto.randomBytes(6).toString("hex")}.json`
        );
        let res;
        try {
          fs.writeFileSync(tmpHdFile, JSON.stringify(hdPayload), { mode: 0o600 });
          fs.chmodSync(tmpHdFile, 0o600);
          res = runCfJson(["hyperdrive", "create", "--name", item.name, "--file", tmpHdFile], {
            ...opts,
            bin: cfBin,
            dryRun: false,
            cwd: outDir,
          });
        } finally {
          if (fs.existsSync(tmpHdFile)) fs.unlinkSync(tmpHdFile);
        }
        const realId = extractApiId(res.data, ["uuid", "id"]);
        state.resources.hyperdrive[item.binding] = { id: realId, name: item.name, binding: item.binding };
        stateMutatedWithIds = true;
        provisioned.push({ kind: item.kind, binding: item.binding, name: item.name, id: realId });
      }
      continue;
    }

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
    const res = runCfJson(cfArgs, { ...opts, bin: cfBin, dryRun, cwd: outDir });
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
    saveDeployState(bloodworkerRoot, env, state);
    writeConfigs();
  }
  steps.push({ step: 4, name: "provision_resources", ok: true, provisioned, adopted });

  // Step 5: D1 Time Travel pre-migration bookmarks + `cf d1 migrations apply <database-id>`
  const d1Bookmarks = [];
  const d1MigrationsApplied = [];
  const d1ByBinding = new Map();
  for (const rec of Object.values(state.resources.d1 || {})) {
    if (rec?.binding) d1ByBinding.set(rec.binding, rec);
  }
  /** @type {Array<any>} */
  const pinnedD1Candidates = [...infraPlan.unchanged, ...infraPlan.toUpdate];
  for (const pinned of pinnedD1Candidates) {
    if (pinned.kind !== "d1" || !pinned.id || !pinned.binding) continue;
    if (!d1ByBinding.has(pinned.binding)) {
      const entry = {
        id: pinned.id,
        name: pinned.name,
        binding: pinned.binding,
        replication: pinned.replication || null,
      };
      d1ByBinding.set(pinned.binding, entry);
      if (!dryRun) {
        state.resources.d1[pinned.binding] = entry;
      }
    }
  }
  const d1Entries = [...d1ByBinding.values()];
  const plannedD1Entries = dryRun
    ? infraPlan.toCreate.filter((x) => x.kind === "d1").map((x) => ({ id: `<database-id:${x.binding}>`, name: x.name, binding: x.binding }))
    : [];

  if (driverInfo.driver !== "cf" && !dryRun && d1Entries.length > 0) {
    const dbs = d1Entries.map((d) => `${d.binding} (${d.name})`).join(", ");
    throw new Error(
      `[CF_CLI_REQUIRED] Automated D1 Time Travel pre-migration bookmarks and SQL migrations for ${dbs} ` +
        `require Cloudflare 'cf' CLI >= 1.3.0 (current driver: '${driverInfo.driver}'). ` +
        `Install 'cf' via 'npm install -g cf', or apply D1 migrations manually via ` +
        `'wrangler d1 migrations apply <database-name> --remote -c ${wranglerConfigPath}'.`
    );
  }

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
      bin: cfBin,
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
      saveDeployState(bloodworkerRoot, env, state);
    }

    const migRes = runCfJson(["d1", "migrations", "apply", dbId], {
      ...opts,
      bin: cfBin,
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

  // Step 6: Deploy Worker via `cf deploy` / staged `--canary` (`5% -> probe -> 25% -> probe -> 100%`) / `wrangler deploy`
  const activeDeployments = state.deployments.filter(
    (d) => d && d.status !== "rolled_back" && d.versionId && !String(d.versionId).startsWith("<")
  );
  const previousVersionId =
    opts.previousVersionId ||
    (activeDeployments.length > 0 ? activeDeployments[activeDeployments.length - 1]?.versionId || null : null);

  let statePath = deployStatePath(bloodworkerRoot, env);
  const shouldProbeCanary = Boolean(opts.canaryUrl && (!dryRun || opts.verifyInDryRun));
  const resolveExpectedOpenApiJson = () => {
    const oaJson =
      opts.expectedOpenApiJson ||
      (fs.existsSync(path.join(outDir, "contracts", "openapi.json"))
        ? fs.readFileSync(path.join(outDir, "contracts", "openapi.json"), "utf8")
        : null);
    if (!oaJson) {
      throw new Error(
        `Cannot run post-deploy canary verification: missing expected OpenAPI JSON at ${path.join(outDir, "contracts", "openapi.json")}`
      );
    }
    return oaJson;
  };

  /** @param {any} failedVersionId @param {any} failedCanary @param {number | null} [failedAtPercentage] */
  const executeRollback = (failedVersionId, failedCanary, failedAtPercentage = null) => {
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
        versionId: failedVersionId,
        previousVersionId,
        deployedAt: new Date().toISOString(),
        driver: driverInfo.driver,
        canary: Boolean(opts.canary),
        ...(failedAtPercentage !== null ? { failedAtPercentage } : {}),
        status: "rolled_back",
      });
      const saved = saveDeployState(bloodworkerRoot, env, state);
      statePath = saved.statePath;
    }

    const rollbackObj = {
      triggered: true,
      previousVersionId,
      failedAtPercentage,
      workerRollback,
      d1Bookmarks,
      d1RestoreCommands,
    };

    return {
      ok: false,
      rolledBack: Boolean(workerRollback?.ok),
      failedAtPercentage,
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
      adopted,
      d1Bookmarks,
      versionId: failedVersionId,
      canary: failedCanary,
      rollback: rollbackObj,
      steps,
      commands,
    };
  };

  let deployedVersionId = null;
  const deployCommands = [];
  const canaryRolloutSteps = [];
  let canary = null;
  let stagedCanaryCompleted = false;

  if (driverInfo.driver === "cf") {
    if (opts.canary) {
      const uploadArgs = ["workers", "versions", "upload"];
      if (opts.mode) uploadArgs.push("--mode", String(opts.mode));
      const upRes = runCfJson(uploadArgs, { ...opts, bin: driverInfo.bin, dryRun, cwd: outDir });
      commands.push(upRes.command);
      deployCommands.push(upRes.command);
      if (dryRun) {
        deployedVersionId = opts.versionId || "<new-version-id>";
      } else {
        deployedVersionId = extractApiId(upRes.data, ["version_id", "versionId", "id"]) || opts.versionId || null;
        if (!deployedVersionId) {
          throw new Error(
            `[CANARY_VERSION_ID_MISSING] Failed to extract Worker version ID from 'cf workers versions upload' output for '${workerName}'`
          );
        }
      }

      const expectedOpenApiJson = shouldProbeCanary ? resolveExpectedOpenApiJson() : null;
      const stages = Array.isArray(opts.canarySteps) && opts.canarySteps.length > 0 ? opts.canarySteps : [5, 25, 100];

      for (const pct of stages) {
        const versions =
          pct < 100 && previousVersionId
            ? [
                { version_id: deployedVersionId, percentage: pct },
                { version_id: previousVersionId, percentage: 100 - pct },
              ]
            : [{ version_id: deployedVersionId, percentage: 100 }];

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

        if (shouldProbeCanary) {
          const probeUrl = pct < 100 && opts.canaryPreviewUrl ? opts.canaryPreviewUrl : opts.canaryUrl;
          const versionHeaders =
            pct < 100 && deployedVersionId
              ? { "Cloudflare-Workers-Version-Overrides": `${workerName}="${deployedVersionId}"` }
              : undefined;
          const allowedPreviousSha256 =
            pct < 100 && previousVersionId && !opts.canaryPreviewUrl && typeof state.lastOpenApiSha256 === "string"
              ? state.lastOpenApiSha256
              : null;
          canary = await verifyPostDeployCanary(probeUrl, expectedOpenApiJson, {
            fetchFn: opts.fetchFn,
            spec,
            healthPath: opts.healthPath,
            headers: versionHeaders,
            allowedPreviousSha256,
          });
          canaryRolloutSteps.push({
            percentage: pct,
            versions,
            ok: stageRes.ok && canary.ok,
            canaryOk: canary.ok,
            failures: canary.failures,
          });
          if (!canary.ok) {
            steps.push({
              step: 6,
              name: "deploy_worker",
              ok: false,
              driver: driverInfo.driver,
              versionId: deployedVersionId,
              failedAtPercentage: pct,
              canaryRolloutSteps,
            });
            steps.push({
              step: 7,
              name: "post_deploy_canary",
              ok: false,
              failedAtPercentage: pct,
              failures: canary.failures,
            });
            return executeRollback(deployedVersionId, canary, pct);
          }
        } else {
          canaryRolloutSteps.push({ percentage: pct, versions, ok: stageRes.ok });
        }
      }

      if (shouldProbeCanary) {
        stagedCanaryCompleted = true;
      }
    } else {
      const deployArgs = ["deploy"];
      if (opts.mode) deployArgs.push("--mode", String(opts.mode));
      const depRes = runCfJson(deployArgs, { ...opts, bin: driverInfo.bin, dryRun, cwd: outDir });
      commands.push(depRes.command);
      deployCommands.push(depRes.command);
      deployedVersionId = dryRun
        ? "<new-version-id>"
        : extractApiId(depRes.data, ["version_id", "versionId", "id"]) || opts.versionId || null;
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
  const rollback = null;
  if (stagedCanaryCompleted && canary) {
    steps.push({ step: 7, name: "post_deploy_canary", ok: canary.ok, failures: canary.failures, staged: true });
  } else if (shouldProbeCanary) {
    const expectedOpenApiJson = resolveExpectedOpenApiJson();
    canary = await verifyPostDeployCanary(opts.canaryUrl, expectedOpenApiJson, {
      fetchFn: opts.fetchFn,
      spec,
      healthPath: opts.healthPath,
    });
    steps.push({ step: 7, name: "post_deploy_canary", ok: canary.ok, failures: canary.failures });

    if (!canary.ok) {
      return executeRollback(deployedVersionId, canary, 100);
    }
  } else {
    steps.push({ step: 7, name: "post_deploy_canary", ok: true, skipped: true });
  }

  // Persist active deploy state only AFTER canary verification passes (never mutate state on dryRun)
  if (!dryRun) {
    let currentOpenApiSha256 = null;
    try {
      const oaText = resolveExpectedOpenApiJson();
      if (oaText) currentOpenApiSha256 = sha256CanonicalJson(oaText);
    } catch {
      // optional openapi snapshot
    }
    state.service = spec.name;
    state.workerName = workerName;
    state.doMigrations = migrationsPlan.migrations;
    state.lastSpec = {
      version: spec.version,
      shardKey: spec.shardKey || null,
      tables: (spec.tables || []).map((t) => ({
        name: t.name,
        scope: t.scope,
        shardKey: t.shardKey || null,
        engine: t.engine || "sqlite",
        deprecated: t.deprecated || null,
        columns: (t.columns || []).map((c) => ({ name: c.name, type: c.type })),
      })),
      upcasts: spec.upcasts || [],
    };
    if (currentOpenApiSha256) {
      state.lastOpenApiSha256 = currentOpenApiSha256;
    }
    state.deployments.push({
      versionId: deployedVersionId,
      previousVersionId,
      deployedAt: new Date().toISOString(),
      driver: driverInfo.driver,
      canary: Boolean(opts.canary),
      status: "active",
    });
    const saved = saveDeployState(bloodworkerRoot, env, state);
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
    adopted,
    d1Bookmarks,
    versionId: deployedVersionId,
    canary,
    rollback,
    steps,
    commands,
  };
}

/**
 * Tears down ephemeral preview/staging Cloudflare resources recorded in `.bw/deploy-state.<env>.json`.
 * HARD-REFUSES `env === "prod"` unless `opts.confirmProd === true`.
 */
export function destroyEnvResources(spec, bloodworkerRoot, opts = {}) {
  const env = normalizeEnv(opts.env || "prod");
  if (env === "prod" && opts.confirmProd !== true) {
    throw new Error(
      `[PROD_DESTROY_REFUSED] Refusing to destroy production resources for '${spec?.name || "service"}'. Pass confirmProd: true explicitly to override.`
    );
  }

  const dryRun = Boolean(opts.dryRun);
  const statePath = deployStatePath(bloodworkerRoot, env);
  const state = loadDeployState(bloodworkerRoot, env);
  const resMap = state.resources || {};
  const hasRecordedResources =
    Object.values(resMap.d1 || {}).some((item) => Boolean(item?.id)) ||
    Object.values(resMap.kv || {}).some((item) => Boolean(item?.id)) ||
    Object.values(resMap.r2 || {}).some((item) => Boolean(item?.name)) ||
    Object.values(resMap.queues || {}).some((item) => Boolean(item?.id)) ||
    Object.values(resMap.hyperdrive || {}).some((item) => Boolean(item?.id)) ||
    Object.values(resMap.vectorize || {}).some((item) => Boolean(item?.name));

  let bin = opts.bin || "cf";
  if (!dryRun && !opts.execFn && !opts.bin && hasRecordedResources) {
    const driverInfo = opts.driver
      ? { driver: opts.driver, bin: opts.driver }
      : detectCfCli(opts);
    if (driverInfo.driver !== "cf") {
      throw new Error(
        `[CF_CLI_REQUIRED] Destroying Cloudflare resources in env '${env}' requires Cloudflare 'cf' CLI >= 1.3.0 ` +
          `(current driver: '${driverInfo.driver}'). Install 'cf' via 'npm install -g cf'.`
      );
    }
    bin = driverInfo.bin;
  }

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
