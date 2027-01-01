/**
 * Typed `cloudflare.config.ts` generator (`cf/config`), environment resource/domain
 * isolation, and immutable incremental Durable Object SQLite migration planner.
 */
import path from "node:path";
import { getSpecFeatures } from "./codegen-blood.mjs";
import { BLOODWORKER_VERSION } from "./version.mjs";

const ENV_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$/;

export function normalizeEnv(env) {
  if (env === undefined || env === null || env === "") return "prod";
  const raw = String(env).trim().toLowerCase();
  if (raw === "production" || raw === "prod") return "prod";
  if (!ENV_NAME_RE.test(raw)) {
    throw new Error(`Invalid environment name '${env}' (must match ^[a-zA-Z0-9][a-zA-Z0-9_-]{0,31}$)`);
  }
  return raw.replace(/_/g, "-");
}

/**
 * Isolates Cloudflare resource names per environment:
 *   - `prod` keeps `baseName`
 *   - `dev`, `staging`, preview envs prefix `<env>-<baseName>`
 */
export function envResourceName(baseName, env = "prod") {
  const cleanEnv = normalizeEnv(env);
  if (cleanEnv === "prod") return baseName;
  return `${cleanEnv}-${baseName}`;
}

/**
 * Isolates custom domains per environment:
 *   - `prod` keeps `api.myapp.com`
 *   - `staging` -> `staging.api.myapp.com`
 *   - `dev` -> `dev.api.myapp.com`
 */
export function envDomainName(domain, env = "prod") {
  const cleanHost = String(domain || "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  if (!cleanHost) {
    throw new Error("envDomainName requires a non-empty domain hostname");
  }
  const cleanEnv = normalizeEnv(env);
  if (cleanEnv === "prod") return cleanHost;
  return `${cleanEnv}.${cleanHost}`;
}

/**
 * Returns the ordered list of SQLite Durable Object classes required by a BloodSpec.
 */
export function getSpecDoClasses(spec) {
  const feat = getSpecFeatures(spec);
  const classes = ["BwServiceDO"];
  if (feat.needsShard) classes.push("BwShardDO");
  if (feat.needsState && spec.stateConfig?.adapter !== "upstash") classes.push("BwStateDO");
  if (feat.needsPubSub) classes.push("BwRoomDO");
  return classes;
}

/**
 * Computes incremental Durable Object SQLite migrations from prior deployed tags
 * stored in `.bw/deploy-state.<env>.json`.
 *
 * Invariant: NEVER mutates an existing deployed migration tag. Any newly added DO
 * classes are appended under a fresh `v<N+1>` tag containing ONLY the newly added
 * `new_sqlite_classes`.
 */
export function computeIncrementalDoMigrations(prevMigrations, currentClasses) {
  const prior = Array.isArray(prevMigrations)
    ? prevMigrations.map((entry) => ({
        ...entry,
        ...(Array.isArray(entry.new_sqlite_classes) ? { new_sqlite_classes: [...entry.new_sqlite_classes] } : {}),
        ...(Array.isArray(entry.new_classes) ? { new_classes: [...entry.new_classes] } : {}),
        ...(Array.isArray(entry.deleted_classes) ? { deleted_classes: [...entry.deleted_classes] } : {}),
        ...(Array.isArray(entry.renamed_classes)
          ? { renamed_classes: entry.renamed_classes.map((r) => ({ ...r })) }
          : {}),
      }))
    : [];

  const existingClasses = new Set();
  let maxVersion = 0;

  for (const m of prior) {
    const tagMatch = /^v(\d+)$/.exec(String(m.tag || ""));
    if (tagMatch) {
      const n = Number.parseInt(tagMatch[1], 10);
      if (n > maxVersion) maxVersion = n;
    }
    for (const cls of m.new_sqlite_classes || []) existingClasses.add(cls);
    for (const cls of m.new_classes || []) existingClasses.add(cls);
    for (const ren of m.renamed_classes || []) {
      if (ren && ren.to) existingClasses.add(ren.to);
    }
    for (const del of m.deleted_classes || []) {
      existingClasses.delete(del);
    }
  }

  const added = [];
  const seenAdded = new Set();
  for (const cls of currentClasses || []) {
    if (!existingClasses.has(cls) && !seenAdded.has(cls)) {
      seenAdded.add(cls);
      added.push(cls);
    }
  }

  if (added.length > 0) {
    const nextTag = `v${maxVersion + 1}`;
    const migrations = [
      ...prior,
      {
        tag: nextTag,
        new_sqlite_classes: added,
      },
    ];
    return {
      migrations,
      changed: true,
      latestTag: nextTag,
      addedClasses: added,
    };
  }

  return {
    migrations: prior,
    changed: false,
    latestTag: prior.length > 0 ? prior[prior.length - 1].tag : null,
    addedClasses: [],
  };
}

function getD1BindingSpecs(spec) {
  const globalTables = (spec.tables || []).filter(
    (t) => t.scope === "global" && t.scope !== "do" && t.engine !== "postgres"
  );
  const d1Bindings = (spec.bindings || []).filter((b) => b.kind === "d1");
  if (d1Bindings.length > 0) return d1Bindings;
  if (globalTables.length > 0) {
    const rep = globalTables.find((t) => t.replication)?.replication || null;
    return [{ kind: "d1", name: "DB", replication: rep }];
  }
  return [];
}

function formatObjLiteral(obj) {
  const entries = Object.entries(obj).filter(([, v]) => v !== undefined);
  if (entries.length === 0) return "{}";
  const inner = entries.map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join(", ");
  return `{ ${inner} }`;
}

/**
 * Resolves deduplicated Cloudflare Queue consumer specifications across
 * `@bloodworker.on_queue` directives and `@bloodworker.on_r2_upload` triggers.
 */
export function resolveQueueConsumerSpecs(spec, env = "prod", resources = {}) {
  const seen = new Set();
  const consumers = [];
  const queueBindingResourceMap = new Map(
    (spec.bindings || [])
      .filter((b) => b.kind === "queue" && b.resourceName)
      .map((b) => [b.name, b.resourceName])
  );
  const resolveQName = (raw, explicitQueueName = null) => {
    if (resources.queues?.[raw]?.name) return resources.queues[raw].name;
    const pinned = queueBindingResourceMap.get(raw) || explicitQueueName;
    if (pinned) return env === "prod" ? pinned : envResourceName(pinned, env);
    const isUpperSnake = /^[A-Z][A-Z0-9_]*$/.test(raw);
    const base = isUpperSnake ? `${spec.name}-${raw.toLowerCase().replace(/_/g, "-")}` : raw;
    return envResourceName(base, env);
  };

  for (const qc of spec.queueConsumers || []) {
    if (!qc?.queue) continue;
    const queueName = resolveQName(qc.queue, qc.queueName);
    if (seen.has(queueName)) continue;
    seen.add(queueName);
    const dlqName = qc.dlq ? resolveQName(qc.dlq) : undefined;
    consumers.push({
      queue: queueName,
      max_batch_size: qc.maxBatchSize ?? 10,
      max_batch_timeout: qc.maxBatchTimeout ?? 5,
      max_retries: qc.maxRetries ?? 3,
      ...(dlqName ? { dead_letter_queue: dlqName } : {}),
      handler: qc.handler || null,
    });
  }

  for (const ev of [...(spec.r2Events || []), ...(spec.r2Triggers || [])]) {
    if (!ev?.queue) continue;
    const queueName = resolveQName(ev.queue);
    if (seen.has(queueName)) continue;
    seen.add(queueName);
    consumers.push({
      queue: queueName,
      max_batch_size: 10,
      max_batch_timeout: 5,
      max_retries: 3,
      handler: null,
    });
  }

  return consumers;
}

/**
 * Generates typed `.bw/<svc>/cloudflare.config.ts` using the official `cf/config` DSL.
 */
export function generateCloudflareConfigTs(spec, outDir, opts = {}) {
  const env = normalizeEnv(opts.env || "prod");
  const deployState = opts.deployState || null;
  const resources = deployState?.resources || {};
  const feat = getSpecFeatures(spec);
  const workerName = envResourceName(spec.name, env);

  const exportLines = [];
  const envLines = [];
  const triggerLines = [];

  // Vars / text bindings
  envLines.push(`      BLOODWORKER_DEV_MODE: bindings.text("false"),`);
  envLines.push(`      BLOODWORKER_SERVICE_NAME: bindings.text(${JSON.stringify(spec.name)}),`);
  if (env !== "prod") {
    envLines.push(`      BLOODWORKER_ENV: bindings.text(${JSON.stringify(env)}),`);
  }
  if (spec.mcpConfig?.oauth) {
    envLines.push(`      BLOODWORKER_MCP_OAUTH_ENABLED: bindings.text("true"),`);
    if (spec.mcpConfig.issuer) envLines.push(`      BLOODWORKER_MCP_OAUTH_ISSUER: bindings.text(${JSON.stringify(spec.mcpConfig.issuer)}),`);
    if (spec.mcpConfig.resource) envLines.push(`      BLOODWORKER_MCP_OAUTH_RESOURCE: bindings.text(${JSON.stringify(spec.mcpConfig.resource)}),`);
  }
  if (spec.authConfig?.jwksUrl) {
    envLines.push(`      BLOODWORKER_JWKS_URL: bindings.text(${JSON.stringify(spec.authConfig.jwksUrl)}),`);
    if (spec.authConfig.issuer) envLines.push(`      BLOODWORKER_JWT_ISSUER: bindings.text(${JSON.stringify(spec.authConfig.issuer)}),`);
    if (spec.authConfig.audience) envLines.push(`      BLOODWORKER_JWT_AUDIENCE: bindings.text(${JSON.stringify(spec.authConfig.audience)}),`);
    if (spec.authConfig.scopeClaim) envLines.push(`      BLOODWORKER_JWT_SCOPE_CLAIM: bindings.text(${JSON.stringify(spec.authConfig.scopeClaim)}),`);
    if (spec.authConfig.principalClaim) envLines.push(`      BLOODWORKER_JWT_PRINCIPAL_CLAIM: bindings.text(${JSON.stringify(spec.authConfig.principalClaim)}),`);
  }

  // Durable Object & RPC Entrypoint exports & bindings
  exportLines.push(`      BwServiceDO: exports.durableObject({ storage: "sqlite" }),`);
  if (opts.includeFabricRpc || (Array.isArray(spec.serviceDeps) && spec.serviceDeps.length > 0)) {
    exportLines.push(`      BwRpcEntrypoint: exports.workerEntrypoint(),`);
  }
  envLines.push(
    `      SERVICE_DO: bindings.durableObject({ worker: ${JSON.stringify(workerName)}, exportName: "BwServiceDO" }),`
  );

  if (feat.needsShard) {
    const shardHints = [];
    if (spec.shardJurisdiction) shardHints.push(`jurisdiction: ${JSON.stringify(spec.shardJurisdiction)}`);
    if (spec.shardLocation) shardHints.push(`locationHint: ${JSON.stringify(spec.shardLocation)}`);
    const hintComment = shardHints.length > 0 ? ` // ${shardHints.join(", ")}` : "";
    exportLines.push(`      BwShardDO: exports.durableObject({ storage: "sqlite" }),${hintComment}`);
    envLines.push(
      `      BW_SHARD: bindings.durableObject({ worker: ${JSON.stringify(workerName)}, exportName: "BwShardDO" }),`
    );
    if (spec.shardJurisdiction) {
      envLines.push(`      BLOODWORKER_SHARD_JURISDICTION: bindings.text(${JSON.stringify(spec.shardJurisdiction)}),`);
    }
    if (spec.shardLocation) {
      envLines.push(`      BLOODWORKER_SHARD_LOCATION_HINT: bindings.text(${JSON.stringify(spec.shardLocation)}),`);
    }
  }

  if (feat.needsState && spec.stateConfig?.adapter !== "upstash") {
    exportLines.push(`      BwStateDO: exports.durableObject({ storage: "sqlite" }),`);
    envLines.push(
      `      BW_STATE: bindings.durableObject({ worker: ${JSON.stringify(workerName)}, exportName: "BwStateDO" }),`
    );
  }

  if (feat.needsPubSub) {
    exportLines.push(`      BwRoomDO: exports.durableObject({ storage: "sqlite" }),`);
    envLines.push(
      `      BW_ROOM: bindings.durableObject({ worker: ${JSON.stringify(workerName)}, exportName: "BwRoomDO" }),`
    );
  }

  const resolveBindingName = (b) =>
    b.resourceName
      ? env === "prod"
        ? b.resourceName
        : envResourceName(b.resourceName, env)
      : envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env);

  // D1 bindings
  for (const b of getD1BindingSpecs(spec)) {
    const defaultDbName = resolveBindingName(b);
    const provisioned = resources.d1?.[b.name];
    const dbId = provisioned?.id || b.resourceId;
    const d1Opts = {
      name: provisioned?.name || defaultDbName,
      ...(dbId ? { id: dbId } : {}),
      ...(spec.shardJurisdiction ? { jurisdiction: spec.shardJurisdiction } : {}),
    };
    envLines.push(`      ${b.name}: bindings.d1(${formatObjLiteral(d1Opts)}),`);
  }

  // KV bindings
  for (const b of (spec.bindings || []).filter((x) => x.kind === "kv")) {
    const provisioned = resources.kv?.[b.name];
    const kvId = provisioned?.id || b.resourceId;
    if (kvId) {
      envLines.push(`      ${b.name}: bindings.kv(${formatObjLiteral({ id: kvId })}),`);
    } else {
      envLines.push(`      ${b.name}: bindings.kv(),`);
    }
  }

  // R2 bindings
  for (const b of (spec.bindings || []).filter((x) => x.kind === "r2")) {
    const defaultBucket = resolveBindingName(b);
    const provisioned = resources.r2?.[b.name];
    const r2Opts = {
      name: provisioned?.name || defaultBucket,
      ...(spec.shardJurisdiction ? { jurisdiction: spec.shardJurisdiction } : {}),
    };
    envLines.push(`      ${b.name}: bindings.r2(${formatObjLiteral(r2Opts)}),`);
  }

  // Queue producer bindings
  const seenQueueBindings = new Set();
  for (const b of (spec.bindings || []).filter((x) => x.kind === "queue")) {
    seenQueueBindings.add(b.name);
    const defaultQueue = resolveBindingName(b);
    const provisioned = resources.queues?.[b.name];
    envLines.push(`      ${b.name}: bindings.queue(${formatObjLiteral({ name: provisioned?.name || defaultQueue })}),`);
  }

  // Hyperdrive bindings
  for (const b of (spec.bindings || []).filter((x) => x.kind === "hyperdrive")) {
    const provisioned = resources.hyperdrive?.[b.name];
    const hdId = provisioned?.id || b.resourceId || `local-${envResourceName((b.resourceName || b.name).toLowerCase().replace(/_/g, "-"), env)}`;
    envLines.push(`      ${b.name}: bindings.hyperdrive(${formatObjLiteral({ id: hdId })}),`);
  }

  // Vectorize bindings
  for (const b of (spec.bindings || []).filter((x) => x.kind === "vectorize")) {
    const defaultIndex = resolveBindingName(b);
    const provisioned = resources.vectorize?.[b.name];
    envLines.push(`      ${b.name}: bindings.vectorize(${formatObjLiteral({ name: provisioned?.name || defaultIndex })}),`);
  }

  // Workers AI bindings
  for (const b of (spec.bindings || []).filter((x) => x.kind === "ai")) {
    envLines.push(`      ${b.name}: bindings.ai(),`);
  }

  // Send Email bindings
  for (const b of (spec.bindings || []).filter((x) => x.kind === "email")) {
    envLines.push(`      ${b.name}: bindings.sendEmail(),`);
  }

  // Workflows bindings & entrypoint exports
  for (const b of (spec.bindings || []).filter((x) => x.kind === "workflow")) {
    const wfName = resolveBindingName(b);
    if (b.className) {
      exportLines.push(`      ${b.className}: exports.workerEntrypoint(), // Cloudflare WorkflowEntrypoint (${wfName})`);
    }
    envLines.push(
      `      // Cloudflare Workflow: name=${wfName}, class_name=${b.className || b.name}`
    );
  }

  // Cloudflare Images bindings
  for (const b of (spec.bindings || []).filter((x) => x.kind === "images")) {
    envLines.push(`      // Cloudflare Images binding: ${b.name}`);
  }

  // Workers Analytics Engine bindings
  for (const b of (spec.bindings || []).filter((x) => x.kind === "analytics_engine")) {
    const dataset = b.resourceName
      ? env === "prod"
        ? b.resourceName
        : envResourceName(b.resourceName, env)
      : envResourceName(`${spec.name.replace(/-/g, "_")}_${b.name.toLowerCase()}`, env);
    envLines.push(`      // Workers Analytics Engine dataset: ${b.name} (${dataset})`);
  }

  // Secrets Store bindings
  for (const s of (spec.secretMeta || []).filter((x) => x.store === "secrets_store")) {
    const provisionedStoreId = resources.secretsStore?.[s.name]?.storeId || s.storeId || "local-store";
    envLines.push(
      `      ${s.name}: bindings.secretsStoreSecret(${formatObjLiteral({
        storeId: provisionedStoreId,
        secretName: s.name.toLowerCase(),
      })}),`
    );
  }

  // Service bindings (`@bloodworker.use` / `@bloodworker.needs service.<name>`)
  for (const dep of opts.serviceBindings || spec.serviceDeps || []) {
    const targetWorker = opts.serviceBindings ? dep.service : envResourceName(dep.service, env);
    envLines.push(
      `      ${dep.binding}: bindings.worker(${formatObjLiteral({
        worker: targetWorker,
        entrypoint: dep.entrypoint || "BwRpcEntrypoint",
      })}),`
    );
  }

  // Static Assets binding
  let assetsBlock = "";
  if (spec.assets) {
    const absAssets = path.resolve(spec.serviceDir || ".", spec.assets);
    const relFromOut = outDir ? path.relative(outDir, absAssets).split(path.sep).join("/") : spec.assets;
    envLines.push(`      ASSETS: bindings.assets(),`);
    assetsBlock = `    // Static assets source directory: ${relFromOut}\n    assets: { runWorkerFirst: false },\n`;
  }

  // Triggers (explicit @bloodworker.on_queue consumers, R2 event queue consumers, Email routing)
  for (const c of resolveQueueConsumerSpecs(spec, env, resources)) {
    const triggerObj = {
      name: c.queue,
      queue: c.queue,
      max_batch_size: c.max_batch_size,
      max_batch_timeout: c.max_batch_timeout,
      max_retries: c.max_retries,
      ...(c.dead_letter_queue ? { dead_letter_queue: c.dead_letter_queue } : {}),
    };
    triggerLines.push(`      triggers.queue(${formatObjLiteral(triggerObj)}),`);
  }
  if (spec.emailConfig?.enabled) {
    const targetAddr =
      spec.emailConfig.address ||
      `*@${envDomainName(spec.emailConfig.domain || spec.domain || "example.com", env)}`;
    triggerLines.push(`      triggers.email({ addresses: [${JSON.stringify(targetAddr)}] }),`);
  }

  // Custom domains isolated per env
  let domainsBlock = "";
  if (Array.isArray(spec.domains) && spec.domains.length > 0) {
    const envDomains = spec.domains.map((d) => envDomainName(d.host, env));
    domainsBlock = `    domains: [${envDomains.map((h) => JSON.stringify(h)).join(", ")}],\n`;
  }

  // Placement
  const placementBlock = spec.placement === "smart" ? `    placement: { mode: "smart" },\n` : "";

  // Triggers block
  const triggersBlock =
    triggerLines.length > 0 ? `    triggers: [\n${triggerLines.join("\n")}\n    ],\n` : "";

  // Containers block (top-level on defineConfig)
  let containersBlock = "";
  if (Array.isArray(spec.containers) && spec.containers.length > 0) {
    const containerEntries = spec.containers.map((c, idx) => {
      const absDf = path.resolve(spec.serviceDir || ".", c.dockerfile);
      const relDf = outDir ? path.relative(outDir, absDf).split(path.sep).join("/") : c.dockerfile;
      const containerName = envResourceName(`${spec.name}-container-${idx + 1}`, env);
      return [
        `    {`,
        `      name: ${JSON.stringify(containerName)},`,
        `      image: { dockerfile: ${JSON.stringify(relDf)} }, // port: ${c.port}`,
        `      instanceType: ${JSON.stringify(c.instanceType || "lite")},`,
        `      maxInstances: ${c.maxInstances ?? 10},`,
        `      sleepAfter: ${JSON.stringify(c.sleepAfter || "5m")},`,
        `    },`,
      ].join("\n");
    });
    containersBlock = `  containers: [\n${containerEntries.join("\n")}\n  ],\n`;
  }

  const srcName = spec.filePath ? path.basename(spec.filePath) : "service.blood";

  return `// Auto-generated by bloodworker (v${BLOODWORKER_VERSION}) from ${srcName} [env=${env}] — do not edit manually
import { bindings, defineConfig, exports, triggers } from "cf/config";
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: ${JSON.stringify(workerName)},
    compatibilityDate: "2025-12-01",
    entrypoint,
${placementBlock}${domainsBlock}${assetsBlock}${triggersBlock}    exports: {
${exportLines.join("\n")}
    },
    env: {
${envLines.join("\n")}
    },
  },
${containersBlock}});
`;
}

/**
 * Generates an environment-aware `wrangler.jsonc` fallback with incremental DO migrations
 * and real provisioned resource IDs from `deployState`.
 */
export function generateWranglerJsoncForEnv(spec, outDir, opts = {}) {
  const env = normalizeEnv(opts.env || "prod");
  const deployState = opts.deployState || null;
  const resources = deployState?.resources || {};
  const feat = getSpecFeatures(spec);
  const workerName = envResourceName(spec.name, env);

  const doBindings = [{ name: "SERVICE_DO", class_name: "BwServiceDO" }];
  if (feat.needsShard) {
    const shardDo = { name: "BW_SHARD", class_name: "BwShardDO" };
    if (spec.shardJurisdiction) shardDo.jurisdiction = spec.shardJurisdiction;
    doBindings.push(shardDo);
  }
  if (feat.needsState && spec.stateConfig?.adapter !== "upstash") {
    doBindings.push({ name: "BW_STATE", class_name: "BwStateDO" });
  }
  if (feat.needsPubSub) doBindings.push({ name: "BW_ROOM", class_name: "BwRoomDO" });

  const migrations =
    Array.isArray(opts.migrations) && opts.migrations.length > 0
      ? opts.migrations
      : computeIncrementalDoMigrations(deployState?.doMigrations || [], getSpecDoClasses(spec)).migrations;

  const vars = {
    BLOODWORKER_DEV_MODE: "false",
    BLOODWORKER_SERVICE_NAME: spec.name,
  };
  if (env !== "prod") vars.BLOODWORKER_ENV = env;
  if (spec.shardJurisdiction) vars.BLOODWORKER_SHARD_JURISDICTION = spec.shardJurisdiction;
  if (spec.shardLocation) vars.BLOODWORKER_SHARD_LOCATION_HINT = spec.shardLocation;
  if (spec.mcpConfig?.oauth) {
    vars.BLOODWORKER_MCP_OAUTH_ENABLED = "true";
    if (spec.mcpConfig.issuer) vars.BLOODWORKER_MCP_OAUTH_ISSUER = spec.mcpConfig.issuer;
    if (spec.mcpConfig.resource) vars.BLOODWORKER_MCP_OAUTH_RESOURCE = spec.mcpConfig.resource;
  }
  if (spec.authConfig?.jwksUrl) {
    vars.BLOODWORKER_JWKS_URL = spec.authConfig.jwksUrl;
    if (spec.authConfig.issuer) vars.BLOODWORKER_JWT_ISSUER = spec.authConfig.issuer;
    if (spec.authConfig.audience) vars.BLOODWORKER_JWT_AUDIENCE = spec.authConfig.audience;
    if (spec.authConfig.scopeClaim) vars.BLOODWORKER_JWT_SCOPE_CLAIM = spec.authConfig.scopeClaim;
    if (spec.authConfig.principalClaim) vars.BLOODWORKER_JWT_PRINCIPAL_CLAIM = spec.authConfig.principalClaim;
  }

  const cfg = {
    $schema: "node_modules/wrangler/config-schema.json",
    name: workerName,
    main: "./worker.ts",
    compatibility_date: "2025-12-01",
    vars,
    durable_objects: { bindings: doBindings },
    migrations,
    rules: [
      {
        type: "CompiledWasm",
        globs: ["**/*.wasm"],
        fallthrough: true,
      },
    ],
  };

  if (spec.placement === "smart") {
    cfg.placement = { mode: "smart" };
  }

  if (Array.isArray(spec.domains) && spec.domains.length > 0) {
    cfg.routes = spec.domains.map((d) => ({
      pattern: envDomainName(d.host, env),
      custom_domain: true,
    }));
  }

  if (spec.assets) {
    const absAssets = path.resolve(spec.serviceDir || ".", spec.assets);
    const relFromOut = outDir ? path.relative(outDir, absAssets).split(path.sep).join("/") : spec.assets;
    cfg.assets = { directory: relFromOut, binding: "ASSETS" };
  }

  const d1Specs = getD1BindingSpecs(spec);
  if (d1Specs.length > 0) {
    cfg.d1_databases = d1Specs.map((b) => {
      const provisioned = resources.d1?.[b.name];
      const explicitDbName = b.resourceName
        ? env === "prod"
          ? b.resourceName
          : envResourceName(b.resourceName, env)
        : envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env);
      const dbId = provisioned?.id || b.resourceId;
      return {
        binding: b.name,
        database_name: provisioned?.name || explicitDbName,
        ...(dbId ? { database_id: dbId } : {}),
        migrations_dir: "./migrations",
      };
    });
  }

  const hdBindings = (spec.bindings || []).filter((b) => b.kind === "hyperdrive");
  if (hdBindings.length > 0) {
    cfg.hyperdrive = hdBindings.map((b) => ({
      binding: b.name,
      id: resources.hyperdrive?.[b.name]?.id || b.resourceId || `local-${envResourceName((b.resourceName || b.name).toLowerCase().replace(/_/g, "-"), env)}`,
    }));
  }

  const queueBindings = (spec.bindings || []).filter((b) => b.kind === "queue");
  const queueConsumers = resolveQueueConsumerSpecs(spec, env, resources);
  if (queueBindings.length > 0 || queueConsumers.length > 0) {
    cfg.queues = {};
    if (queueBindings.length > 0) {
      cfg.queues.producers = queueBindings.map((b) => ({
        binding: b.name,
        queue:
          resources.queues?.[b.name]?.name ||
          (b.resourceName
            ? env === "prod" ? b.resourceName : envResourceName(b.resourceName, env)
            : envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env)),
      }));
    }
    if (queueConsumers.length > 0) {
      cfg.queues.consumers = queueConsumers.map(({ handler: _handler, ...consumer }) => consumer);
    }
  }

  const secretsStoreMeta = (spec.secretMeta || []).filter((s) => s.store === "secrets_store");
  if (secretsStoreMeta.length > 0) {
    cfg.secrets_store_secrets = secretsStoreMeta.map((s) => ({
      binding: s.name,
      store_id: resources.secretsStore?.[s.name]?.storeId || s.storeId || "local-store",
      secret_name: s.name.toLowerCase(),
    }));
  }

  const kvBindings = (spec.bindings || []).filter((b) => b.kind === "kv");
  if (kvBindings.length > 0) {
    cfg.kv_namespaces = kvBindings.map((b) => ({
      binding: b.name,
      id: resources.kv?.[b.name]?.id || b.resourceId || `local-${envResourceName((b.resourceName || b.name).toLowerCase(), env)}`,
    }));
  }

  const r2Bindings = (spec.bindings || []).filter((b) => b.kind === "r2");
  if (r2Bindings.length > 0) {
    cfg.r2_buckets = r2Bindings.map((b) => ({
      binding: b.name,
      bucket_name:
        resources.r2?.[b.name]?.name ||
        (b.resourceName
          ? env === "prod" ? b.resourceName : envResourceName(b.resourceName, env)
          : envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env)),
    }));
  }

  const aiBindings = (spec.bindings || []).filter((b) => b.kind === "ai");
  if (aiBindings.length > 0 && !opts.omitAi) {
    cfg.ai = { binding: aiBindings[0].name };
  }

  const vecBindings = (spec.bindings || []).filter((b) => b.kind === "vectorize");
  if (vecBindings.length > 0) {
    cfg.vectorize = vecBindings.map((b) => ({
      binding: b.name,
      index_name:
        resources.vectorize?.[b.name]?.name ||
        (b.resourceName
          ? env === "prod" ? b.resourceName : envResourceName(b.resourceName, env)
          : envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env)),
    }));
  }

  const workflowBindings = (spec.bindings || []).filter((b) => b.kind === "workflow");
  if (workflowBindings.length > 0) {
    cfg.workflows = workflowBindings.map((b) => ({
      name: b.resourceName
        ? env === "prod" ? b.resourceName : envResourceName(b.resourceName, env)
        : envResourceName(`${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`, env),
      binding: b.name,
      class_name: b.className,
    }));
  }

  const imagesBindings = (spec.bindings || []).filter((b) => b.kind === "images");
  if (imagesBindings.length > 0) {
    cfg.images = { binding: imagesBindings[0].name };
  }

  const analyticsBindings = (spec.bindings || []).filter((b) => b.kind === "analytics_engine");
  if (analyticsBindings.length > 0) {
    cfg.analytics_engine_datasets = analyticsBindings.map((b) => ({
      binding: b.name,
      dataset: b.resourceName
        ? env === "prod" ? b.resourceName : envResourceName(b.resourceName, env)
        : envResourceName(`${spec.name.replace(/-/g, "_")}_${b.name.toLowerCase()}`, env),
    }));
  }

  if (Array.isArray(spec.serviceDeps) && spec.serviceDeps.length > 0) {
    cfg.services = spec.serviceDeps.map((dep) => ({
      binding: dep.binding,
      service: envResourceName(dep.service, env),
      entrypoint: "BwRpcEntrypoint",
    }));
  }

  if (Array.isArray(spec.containers) && spec.containers.length > 0) {
    cfg.containers = spec.containers.map((c, idx) => ({
      name: envResourceName(`${spec.name}-container-${idx + 1}`, env),
      image: c.dockerfile,
      instance_type: c.instanceType || "lite",
      max_instances: c.maxInstances ?? 10,
      sleep_after: c.sleepAfter || "5m",
    }));
  }

  const srcName = spec.filePath ? path.basename(spec.filePath) : "service.blood";
  return `// Auto-generated by bloodworker (v${BLOODWORKER_VERSION}) from ${srcName} [env=${env}] — do not edit manually\n${JSON.stringify(cfg, null, 2)}\n`;
}
