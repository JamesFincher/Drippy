/**
 * Thin Cloudflare Workers glue generator for printed BloodSpec services.
 * ZERO duplicated DO classes, auth/crypto logic, WASM bridge, or mutation SQL live here:
 * every runtime driver is imported directly from `./runtime/*.ts` (copied from `runtime/worker/`).
 */
import fs from "node:fs";
import path from "node:path";
import { resolveQueueConsumerSpecs } from "./cloudflare-config.mjs";
import { getSpecFeatures } from "./codegen-blood.mjs";
import { BLOODWORKER_VERSION } from "./version.mjs";

function normalizeEdgeRoutePath(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().split("?")[0] || "";
  if (!trimmed || trimmed.includes("..") || trimmed.includes("//")) return null;
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withSlash.length > 1 && withSlash.endsWith("/") ? withSlash.slice(0, -1) : withSlash;
}

function edgePathMatches(edgePattern, routePattern) {
  const normEdge = normalizeEdgeRoutePath(edgePattern);
  const normRoute = normalizeEdgeRoutePath(routePattern);
  if (normEdge === null || normRoute === null) return false;
  if (normEdge === normRoute) return true;
  const eSegs = normEdge === "/" ? [] : normEdge.slice(1).split("/");
  const rSegs = normRoute === "/" ? [] : normRoute.slice(1).split("/");
  if (eSegs.length !== rSegs.length) return false;
  for (let i = 0; i < eSegs.length; i++) {
    const eSeg = eSegs[i];
    const rSeg = rSegs[i];
    const eParam = eSeg.startsWith("{") && eSeg.endsWith("}") && eSeg.length > 2;
    const rParam = rSeg.startsWith("{") && rSeg.endsWith("}") && rSeg.length > 2;
    if (eParam || rParam) continue;
    if (eSeg !== rSeg) return false;
  }
  return true;
}

function parseSimpleEdgeAttrs(rest) {
  const attrs = {};
  const re = /([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/g;
  let m;
  while ((m = re.exec(rest)) !== null) {
    attrs[m[1]] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return attrs;
}

function isReadOnlyFabricScope(sc) {
  const low = String(sc || "").trim().toLowerCase();
  return low === "read_only" || low === "read" || low.endsWith(":read") || low.endsWith(".read");
}

function normalizeInboundEdgeEntry(edge, targetServiceName) {
  if (!edge || typeof edge !== "object") return null;
  const from = typeof edge.from === "string" ? edge.from.trim() : typeof edge.caller === "string" ? edge.caller.trim() : "";
  if (!from) return null;
  const to = typeof edge.to === "string" ? edge.to.trim() : typeof edge.service === "string" ? edge.service.trim() : "";
  if (to && to !== targetServiceName) return null;
  if (typeof edge.via === "string" && edge.via.trim().toLowerCase() !== "rpc") return null;
  let method = typeof edge.method === "string" ? edge.method.trim().toUpperCase() : null;
  let pathPattern = typeof edge.pathPattern === "string" ? edge.pathPattern.trim() : null;
  if ((!method || !pathPattern) && typeof edge.route === "string" && edge.route.trim()) {
    const rm = edge.route.trim().match(/^([A-Za-z]+)\s+(\S+)$/);
    if (rm) {
      method = method || rm[1].toUpperCase();
      pathPattern = pathPattern || rm[2];
    }
  }
  const scopes = Array.isArray(edge.scopes)
    ? edge.scopes.map((s) => String(s).trim()).filter(Boolean)
    : typeof edge.scopes === "string" && edge.scopes.trim()
      ? edge.scopes.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
      : [];
  return { from, method, pathPattern, scopes };
}

function findNearbyFabricBlood(startDir) {
  if (!startDir || typeof startDir !== "string") return null;
  let cur = path.resolve(startDir);
  for (let depth = 0; depth < 4; depth++) {
    const candidate = path.join(cur, "fabric.blood");
    if (fs.existsSync(candidate)) {
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        return null;
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolveInboundRpcEdges(spec, opts = {}) {
  const explicit = opts.inboundRpcEdges ?? spec.inboundRpcEdges ?? opts.fabricEdges ?? spec.fabricEdges;
  if (Array.isArray(explicit)) {
    const edges = [];
    for (const raw of explicit) {
      const norm = normalizeInboundEdgeEntry(raw, spec.name);
      if (norm) edges.push(norm);
    }
    return { hasGraph: true, edges };
  }
  const fabricPath = findNearbyFabricBlood(spec.serviceDir);
  if (!fabricPath) {
    return { hasGraph: false, edges: [] };
  }
  let src = "";
  try {
    src = fs.readFileSync(fabricPath, "utf8");
  } catch {
    return { hasGraph: false, edges: [] };
  }
  const edges = [];
  for (const line of src.split(/\r?\n/)) {
    const m = line.match(/^\s*\/\/\/?\s*@(?:bloodworker|bw)\.edge\s+(.+)$/);
    if (!m) continue;
    const attrs = parseSimpleEdgeAttrs(m[1]);
    const norm = normalizeInboundEdgeEntry(attrs, spec.name);
    if (norm) edges.push(norm);
  }
  return { hasGraph: true, edges };
}

function sqlTypeFor(bloodType) {
  switch (bloodType) {
    case "u8":
    case "u16":
    case "u32":
    case "u64":
    case "i32":
    case "i64":
    case "bool":
      return "INTEGER NOT NULL";
    case "f64":
      return "REAL NOT NULL";
    default:
      return "TEXT NOT NULL";
  }
}

export function generateMigrationsSql(spec) {
  if (spec.tables.length === 0) {
    return `-- BloodWorker v${BLOODWORKER_VERSION}: No @bloodworker.table declarations in ${spec.name}\n`;
  }
  const chunks = [
    `-- Auto-generated deterministic SQLite/D1 schema migration for ${spec.name} (${spec.version})`,
    `-- Generated by bloodworker-cli v${BLOODWORKER_VERSION} from ${path.basename(spec.filePath)}`,
    "",
  ];
  for (const tbl of spec.tables) {
    const colLines = tbl.columns.map((c, idx) => {
      const pk = idx === 0 ? " PRIMARY KEY" : "";
      return `  ${c.name} ${sqlTypeFor(c.type)}${pk}`;
    });
    const repNote = tbl.replication ? ` replication=${tbl.replication}` : "";
    chunks.push(`-- scope: ${tbl.scope}${tbl.shardKey ? ` (shard key: ${tbl.shardKey})` : ""}${repNote}`);
    chunks.push(`CREATE TABLE IF NOT EXISTS ${tbl.name} (`);
    chunks.push(colLines.join(",\n"));
    chunks.push(");");
    const indexedCols = [];
    const seenIdxCols = new Set();
    if (tbl.shardKey && tbl.columns.some((c) => c.name === tbl.shardKey)) {
      seenIdxCols.add(tbl.shardKey);
      indexedCols.push(tbl.shardKey);
    }
    let secondaryCount = 0;
    for (let idx = 1; idx < tbl.columns.length && secondaryCount < 4; idx++) {
      const col = tbl.columns[idx];
      if (!col || col.type === "json" || seenIdxCols.has(col.name)) continue;
      seenIdxCols.add(col.name);
      indexedCols.push(col.name);
      secondaryCount++;
    }
    for (const colName of indexedCols) {
      chunks.push(`CREATE INDEX IF NOT EXISTS idx_${tbl.name}_${colName} ON ${tbl.name}(${colName});`);
    }
    if (Array.isArray(tbl.unique) && tbl.unique.length > 0) {
      const seenUniqueIdx = new Set();
      for (const cols of tbl.unique) {
        if (!Array.isArray(cols) || cols.length === 0) continue;
        const idxName = `uidx_${tbl.name}_${cols.join("_")}`;
        if (seenUniqueIdx.has(idxName)) continue;
        seenUniqueIdx.add(idxName);
        chunks.push(`CREATE UNIQUE INDEX IF NOT EXISTS ${idxName} ON ${tbl.name}(${cols.join(", ")});`);
      }
    }
    chunks.push("");
  }
  return chunks.join("\n");
}

export function generateWranglerJsonc(spec, outDir, opts = {}) {
  const feat = getSpecFeatures(spec);
  const doBindings = [{ name: "SERVICE_DO", class_name: "BwServiceDO" }];
  const sqliteClasses = ["BwServiceDO"];

  if (feat.needsShard) {
    const shardDoBinding = { name: "BW_SHARD", class_name: "BwShardDO" };
    if (spec.shardJurisdiction) shardDoBinding.jurisdiction = spec.shardJurisdiction;
    doBindings.push(shardDoBinding);
    sqliteClasses.push("BwShardDO");
  }
  if (feat.needsState && spec.stateConfig?.adapter !== "upstash") {
    doBindings.push({ name: "BW_STATE", class_name: "BwStateDO" });
    sqliteClasses.push("BwStateDO");
  }
  if (feat.needsPubSub) {
    doBindings.push({ name: "BW_ROOM", class_name: "BwRoomDO" });
    sqliteClasses.push("BwRoomDO");
  }

  const cfg = {
    $schema: "node_modules/wrangler/config-schema.json",
    name: spec.name,
    main: "./worker.ts",
    compatibility_date: "2025-12-01",
    vars: {
      // Fail-closed production default. Use `bloodworker dev` (--var BLOODWORKER_DEV_MODE:true) for local loopback dev keys.
      BLOODWORKER_DEV_MODE: "false",
      BLOODWORKER_SERVICE_NAME: spec.name,
      ...(spec.profile && spec.profile !== "legacy" ? { BLOODWORKER_PROFILE: spec.profile } : {}),
      ...(spec.mcpConfig?.oauth ? { BLOODWORKER_MCP_OAUTH_ENABLED: "true" } : {}),
      ...(spec.mcpConfig?.oauth && spec.mcpConfig?.issuer ? { BLOODWORKER_MCP_OAUTH_ISSUER: spec.mcpConfig.issuer } : {}),
      ...(spec.mcpConfig?.oauth && spec.mcpConfig?.resource ? { BLOODWORKER_MCP_OAUTH_RESOURCE: spec.mcpConfig.resource } : {}),
      ...(spec.authConfig?.jwksUrl ? { BLOODWORKER_JWKS_URL: spec.authConfig.jwksUrl } : {}),
      ...(spec.authConfig?.issuer ? { BLOODWORKER_JWT_ISSUER: spec.authConfig.issuer } : {}),
      ...(spec.authConfig?.audience ? { BLOODWORKER_JWT_AUDIENCE: spec.authConfig.audience } : {}),
      ...(spec.authConfig?.scopeClaim ? { BLOODWORKER_JWT_SCOPE_CLAIM: spec.authConfig.scopeClaim } : {}),
      ...(spec.authConfig?.principalClaim ? { BLOODWORKER_JWT_PRINCIPAL_CLAIM: spec.authConfig.principalClaim } : {}),
    },
    durable_objects: {
      bindings: doBindings,
    },
    migrations: [
      {
        tag: "v1",
        new_sqlite_classes: sqliteClasses,
      },
    ],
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

  if (spec.assets) {
    const absAssets = path.resolve(spec.serviceDir, spec.assets);
    const relFromOut = path.relative(outDir, absAssets).split(path.sep).join("/");
    cfg.assets = {
      directory: relFromOut,
      binding: "ASSETS",
    };
  }

  const globalTables = spec.tables.filter((t) => t.scope === "global" && t.scope !== "do" && t.engine !== "postgres");
  const d1Bindings = spec.bindings.filter((b) => b.kind === "d1");
  if (globalTables.length > 0 || d1Bindings.length > 0) {
    const names = d1Bindings.length > 0 ? d1Bindings : [{ name: "DB", replication: null, resourceName: null }];
    cfg.d1_databases = names.map((b) => ({
      binding: b.name,
      database_name: b.resourceName || `${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`,
      migrations_dir: "./migrations",
    }));
  }

  const hdBindings = spec.bindings.filter((b) => b.kind === "hyperdrive");
  if (hdBindings.length > 0) {
    cfg.hyperdrive = hdBindings.map((b) => ({
      binding: b.name,
      id: b.resourceId || `local-${(b.resourceName || b.name).toLowerCase().replace(/_/g, "-")}`,
    }));
  }

  const queueBindings = spec.bindings.filter((b) => b.kind === "queue");
  const queueConsumers = resolveQueueConsumerSpecs(spec, "prod", {});
  if (queueBindings.length > 0 || queueConsumers.length > 0) {
    cfg.queues = {};
    if (queueBindings.length > 0) {
      cfg.queues.producers = queueBindings.map((b) => ({
        binding: b.name,
        queue: b.resourceName || `${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`,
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
      store_id: s.storeId || "local-store",
      secret_name: s.name.toLowerCase(),
    }));
  }

  const kvBindings = spec.bindings.filter((b) => b.kind === "kv");
  if (kvBindings.length > 0) {
    cfg.kv_namespaces = kvBindings.map((b) => ({
      binding: b.name,
      id: b.resourceId || `local-${(b.resourceName || b.name).toLowerCase()}`,
    }));
  }
  const r2Bindings = spec.bindings.filter((b) => b.kind === "r2");
  if (r2Bindings.length > 0) {
    cfg.r2_buckets = r2Bindings.map((b) => ({
      binding: b.name,
      bucket_name: b.resourceName || `${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`,
    }));
  }
  const aiBindings = spec.bindings.filter((b) => b.kind === "ai");
  if (aiBindings.length > 0 && !opts.omitAi) {
    cfg.ai = { binding: aiBindings[0].name };
  }
  const vecBindings = spec.bindings.filter((b) => b.kind === "vectorize");
  if (vecBindings.length > 0) {
    cfg.vectorize = vecBindings.map((b) => ({
      binding: b.name,
      index_name: b.resourceName || `${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`,
    }));
  }
  const workflowBindings = spec.bindings.filter((b) => b.kind === "workflow");
  if (workflowBindings.length > 0) {
    cfg.workflows = workflowBindings.map((b) => ({
      name: b.resourceName || `${spec.name}-${b.name.toLowerCase().replace(/_/g, "-")}`,
      binding: b.name,
      class_name: b.className,
    }));
  }
  const imagesBindings = spec.bindings.filter((b) => b.kind === "images");
  if (imagesBindings.length > 0) {
    cfg.images = { binding: imagesBindings[0].name };
  }
  const analyticsBindings = spec.bindings.filter((b) => b.kind === "analytics_engine");
  if (analyticsBindings.length > 0) {
    cfg.analytics_engine_datasets = analyticsBindings.map((b) => ({
      binding: b.name,
      dataset: b.resourceName || `${spec.name.replace(/-/g, "_")}_${b.name.toLowerCase()}`,
    }));
  }
  if (Array.isArray(spec.serviceDeps) && spec.serviceDeps.length > 0) {
    const seenSvcBindings = new Set();
    cfg.services = [];
    for (const d of spec.serviceDeps) {
      const key = `${d.binding}\0${d.service}`;
      if (seenSvcBindings.has(key)) continue;
      seenSvcBindings.add(key);
      cfg.services.push({
        binding: d.binding,
        service: d.service,
        entrypoint: "BwRpcEntrypoint",
      });
    }
  }
  if (Array.isArray(spec.containers) && spec.containers.length > 0) {
    cfg.containers = spec.containers.map((c, i) => ({
      name: `${spec.name}-container-${i + 1}`,
      image: c.dockerfile,
      instance_type: c.instanceType,
      max_instances: c.maxInstances,
      sleep_after: c.sleepAfter || "5m",
    }));
  }

  const headerComment = opts.omitAi
    ? `// Auto-generated local-dev config by bloodworker build (v${BLOODWORKER_VERSION}) from ${path.basename(spec.filePath)} (omits top-level "ai" for offline Wrangler v4 dev fallback) — do not edit manually`
    : `// Auto-generated by bloodworker build (v${BLOODWORKER_VERSION}) from ${path.basename(spec.filePath)} — do not edit manually`;
  return `${headerComment}\n${JSON.stringify(cfg, null, 2)}\n`;
}

export function generateLocalWranglerJsonc(spec, outDir) {
  return generateWranglerJsonc(spec, outDir, { omitAi: true });
}

function patternToRegexStr(route, captureParam) {
  let captured = false;
  const parts = route.segments.map((seg) => {
    if (seg.kind === "literal") {
      return seg.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
    if (captureParam === "all" || seg.name === captureParam) {
      captured = true;
      return "([^/]+)";
    }
    return "[^/]+";
  });
  return { regex: `^/${parts.join("/")}$`, captured };
}

function computeRouteAllowedCaps(spec, route) {
  const RO_MASK = 1 | 4 | 64 | 256 | 2048 | 4096 | 16384 | 65536 | 262144;
  let mask = 0;
  if (spec.tables.length > 0 || spec.bindings.some((b) => b.kind === "d1" || b.kind === "hyperdrive")) mask |= 1 | 2;
  if (spec.stateConfig || spec.usesStateEffect) mask |= 4 | 8;
  if (spec.pubsubConfig || spec.usesPubSubEffect) mask |= 16 | 32;
  if (spec.bindings.some((b) => b.kind === "kv")) mask |= 64 | 128;
  if (spec.bindings.some((b) => b.kind === "r2")) mask |= 256 | 512;
  if (spec.bindings.some((b) => b.kind === "queue")) mask |= 1024;
  if (spec.bindings.some((b) => b.kind === "ai")) mask |= 2048;
  if (spec.bindings.some((b) => b.kind === "vectorize")) mask |= 4096 | 8192;
  if (Array.isArray(spec.serviceDeps) && spec.serviceDeps.length > 0) mask |= 16384 | 32768;
  if (spec.bindings.some((b) => b.kind === "workflow")) mask |= 65536 | 131072;
  if (spec.bindings.some((b) => b.kind === "images")) mask |= 262144;
  if (spec.bindings.some((b) => b.kind === "analytics_engine")) mask |= 524288;

  const needs = Array.isArray(route.needs) ? route.needs : [];
  for (const n of needs) {
    if (n === "cf.Db") mask |= 1 | 2;
    else if (n === "cf.State") mask |= 4 | 8;
    else if (n === "cf.PubSub") mask |= 16 | 32;
    else if (n === "cf.Kv") mask |= 64 | 128;
    else if (n === "cf.R2") mask |= 256 | 512;
    else if (n === "cf.Queue") mask |= 1024;
    else if (n === "cf.Ai") mask |= 2048;
    else if (n === "cf.Vectorize") mask |= 4096 | 8192;
    else if (n === "cf.Workflow") mask |= 65536 | 131072;
    else if (n === "cf.Images") mask |= 262144;
    else if (n === "cf.Analytics") mask |= 524288;
    else if (typeof n === "string" && n.startsWith("service.")) mask |= 16384 | 32768;
  }

  return route.tier === "read_only" ? mask & RO_MASK : mask;
}

const PRINTED_BASE_STRING_ENV_KEYS = new Set([
  "BLOODWORKER_DEV_MODE",
  "BLOODWORKER_API_KEYS",
  "BLOODWORKER_APPROVAL_SECRET",
  "BLOODWORKER_SESSION_SECRET",
  "BLOODWORKER_SESSION_PASSCODE",
  "BLOODWORKER_SESSION_SCOPE",
  "BLOODWORKER_REALTIME_SECRET",
  "BLOODWORKER_BUDGET_WINDOW_MS",
  "BLOODWORKER_IDEMPOTENCY_TTL_MS",
  "BLOODWORKER_JWKS_URL",
  "BLOODWORKER_JWT_ISSUER",
  "BLOODWORKER_JWT_AUDIENCE",
  "BLOODWORKER_JWT_SCOPE_CLAIM",
  "BLOODWORKER_JWT_PRINCIPAL_CLAIM",
  "BLOODWORKER_MCP_OAUTH_ENABLED",
  "BLOODWORKER_MCP_OAUTH_ISSUER",
  "BLOODWORKER_MCP_OAUTH_RESOURCE",
  "BLOODWORKER_MAX_IDEMPOTENCY_KEYS",
  "BLOODWORKER_MAX_BUDGET_PRINCIPALS",
  "CLERK_JWKS_URL",
  "CLERK_ISSUER",
  "CLERK_AUDIENCE",
  "WS_TICKET_SECRET",
  "R2_ACCOUNT_ID",
  "CLOUDFLARE_ACCOUNT_ID",
  "R2_ACCESS_KEY_ID",
  "R2_SECRET_ACCESS_KEY",
  "R2_BUCKET_NAME",
]);

/**
 * Generates `.bw/<svc>/env.generated.d.ts` strongly typing `GeneratedServiceEnv`
 * directly from the BloodSpec AST (`@bloodworker.binding`, `@bloodworker.table`, `@bloodworker.secret`,
 * `@bloodworker.shard`, `@bloodworker.state`, `@bloodworker.pubsub`, `@bloodworker.use`).
 */
export function generateEnvDts(spec, _opts = {}) {
  const feat = getSpecFeatures(spec);
  const importLines = [
    `import type { BwServiceDO, PrintedServiceEnv } from "./runtime/service-do";`,
  ];
  const propLines = [];
  const seenProps = new Set();

  const addProp = (name, tsType, optional = false, isReadonly = true) => {
    if (!name || seenProps.has(name)) return;
    seenProps.add(name);
    const ro = isReadonly ? "readonly " : "";
    propLines.push(`  ${ro}${name}${optional ? "?" : ""}: ${tsType}${optional ? " | undefined" : ""};`);
  };

  addProp("SERVICE_DO", "DurableObjectNamespace<BwServiceDO>", false, false);
  if (feat.needsShard) {
    importLines.push(`import type { BwShardDO } from "./runtime/shard-do";`);
    addProp("BW_SHARD", "DurableObjectNamespace<BwShardDO>", false, false);
  }
  if (feat.needsState && spec.stateConfig?.adapter !== "upstash") {
    importLines.push(`import type { BwStateDO } from "./runtime/cf-state";`);
    addProp("BW_STATE", "DurableObjectNamespace<BwStateDO>", false, false);
  }
  if (feat.needsPubSub) {
    importLines.push(`import type { BwRoomDO } from "./runtime/cf-pubsub";`);
    addProp("BW_ROOM", "DurableObjectNamespace<BwRoomDO>", false, false);
  }

  if (spec.assets) {
    addProp("ASSETS", "Fetcher", false, false);
  }

  const globalTables = (spec.tables || []).filter((t) => t.scope === "global" && t.scope !== "do" && t.engine !== "postgres");
  const explicitD1 = (spec.bindings || []).filter((b) => b.kind === "d1");
  const d1Bindings = explicitD1.length > 0 ? explicitD1 : globalTables.length > 0 ? [{ kind: "d1", name: "DB" }] : [];
  for (const b of d1Bindings) {
    addProp(b.name, "D1Database");
  }

  for (const b of spec.bindings || []) {
    if (b.kind === "d1") {
      addProp(b.name, "D1Database");
    } else if (b.kind === "kv") {
      addProp(b.name, "KVNamespace");
    } else if (b.kind === "r2") {
      addProp(b.name, "R2Bucket");
    } else if (b.kind === "queue") {
      addProp(b.name, "Queue");
    } else if (b.kind === "ai") {
      addProp(b.name, "Ai");
    } else if (b.kind === "vectorize") {
      addProp(b.name, "VectorizeIndex");
    } else if (b.kind === "hyperdrive") {
      addProp(b.name, "Hyperdrive");
    } else if (b.kind === "email") {
      addProp(b.name, "SendEmail");
    } else if (b.kind === "workflow") {
      addProp(b.name, "Workflow");
    } else if (b.kind === "images") {
      addProp(b.name, "ImagesBinding");
    } else if (b.kind === "analytics_engine") {
      addProp(b.name, "AnalyticsEngineDataset");
    }
  }

  for (const ev of spec.r2Events || []) {
    if (ev.queue) addProp(ev.queue, "Queue");
  }

  addProp("CLERK_JWKS_URL", "string", true, false);
  addProp("CLERK_ISSUER", "string", true, false);
  addProp("CLERK_AUDIENCE", "string", true, false);
  addProp("WS_TICKET_SECRET", "string", true, false);
  if ((spec.bindings || []).some((b) => b.kind === "r2")) {
    addProp("R2_ACCOUNT_ID", "string", true, false);
    addProp("CLOUDFLARE_ACCOUNT_ID", "string", true, false);
    addProp("R2_ACCESS_KEY_ID", "string", true, false);
    addProp("R2_SECRET_ACCESS_KEY", "string", true, false);
    addProp("R2_BUCKET_NAME", "string", true, false);
  }

  const secretNames = new Set();
  for (const meta of spec.secretMeta || []) {
    if (meta?.name) secretNames.add(meta.name);
  }
  for (const sec of spec.secrets || []) {
    if (sec) secretNames.add(sec);
  }
  for (const route of spec.routes || []) {
    if (route.verifyHmac) secretNames.add(route.verifyHmac);
  }
  for (const secName of secretNames) {
    if (PRINTED_BASE_STRING_ENV_KEYS.has(secName)) continue;
    addProp(secName, "string | { get(): Promise<string> }", true);
  }

  for (const dep of spec.serviceDeps || []) {
    addProp(
      dep.binding,
      "{ invokeCapability(token: string, action: string, args: Record<string, unknown>): Promise<unknown> }"
    );
  }

  const srcName = spec.filePath ? path.basename(spec.filePath) : "service.blood";
  return `// Auto-generated environment declarations by bloodworker build (v${BLOODWORKER_VERSION}) from ${srcName} — do not edit manually
${importLines.join("\n")}

export interface GeneratedServiceEnv extends PrintedServiceEnv {
${propLines.join("\n")}
}
`;
}

export function generateWorkerTs(spec, opts = {}) {
  const feat = getSpecFeatures(spec, opts);
  const mwSet = new Set(spec.middlewares);
  const hasEdgeGuard = Boolean(spec.edgeGuard) || spec.routes.some((r) => Boolean(r.edgeGuard));
  const hasMcpOAuth = Boolean(spec.mcpConfig?.oauth);
  const hasFabricRpc = Boolean(opts.includeFabricRpc) || (Array.isArray(spec.serviceDeps) && spec.serviceDeps.length > 0);
  const needsQueryVar = feat.needsShard || feat.needsState || feat.needsPubSub;
  const needsEarlyKernelInit = hasEdgeGuard || hasMcpOAuth || hasFabricRpc || feat.needsState || feat.needsPubSub;
  const tierCodeMap = { read_only: 0, mutating: 1, requires_approval: 2 };
  const prefix = spec.name.replace(/[^a-z0-9]/gi, "_");
  const hmacSecrets = [...new Set(spec.routes.map((r) => r.verifyHmac).filter(Boolean))];
  const mcpToolMeta = {};
  const extractedHeaderSet = new Set([
    "x-agent-format",
    "last-event-id",
    "x-webhook-signature",
    "x-bloodworker-org-id",
    "x-bloodworker-org-role",
    "x-bloodworker-auth-source",
    "x-bloodworker-body-bytes",
    "x-bloodworker-scratch",
    ...(hasFabricRpc
      ? [
          "x-bloodworker-rpc-trace-id",
          "x-bloodworker-rpc-operation-id",
          "x-bloodworker-rpc-span-id",
          "x-bloodworker-rpc-parent-span-id",
          "x-bloodworker-rpc-hop-count",
          "x-bloodworker-rpc-max-hops",
          "x-bloodworker-rpc-exp-ms",
          "x-bloodworker-rpc-mode",
          "x-bloodworker-rpc-method",
          "x-bloodworker-rpc-caller-service",
          "x-bloodworker-rpc-tenant-id",
          "x-bloodworker-rpc-scopes",
        ]
      : []),
  ]);

  const routeCaps = spec.routes.map((r) => computeRouteAllowedCaps(spec, r));
  for (let i = 0; i < spec.routes.length; i++) {
    const r = spec.routes[i];
    const targetShardParam = r.shardParam || (spec.shardKey && r.params.includes(spec.shardKey) ? spec.shardKey : null);
    mcpToolMeta[`${prefix}_${r.id}`] = {
      idempotent: Boolean(r.idempotent),
      tier: tierCodeMap[r.tier] ?? 0,
      hmacSecret: r.verifyHmac || null,
      routeIndex: i,
      shardParam: targetShardParam,
    };
    for (const ex of r.extracts || []) {
      if (ex.kind === "header") extractedHeaderSet.add(ex.name.toLowerCase());
    }
    if (r.hmacHeader) extractedHeaderSet.add(r.hmacHeader.toLowerCase());
  }

  const routeAuth = spec.routes.map((r, idx) => {
    const isHealth = (r.method === "GET" || r.method === "HEAD") && r.pattern === "/health";
    const isPureRead =
      !(r.usesCapTrampoline ?? spec.usesCapTrampoline) &&
      (r.needs || []).length === 0 &&
      r.tier === "read_only";
    const stateless = Boolean(isHealth || (isPureRead && r.cost === 0));
    const resolvedAuth =
      r.auth && r.auth !== "optional"
        ? r.auth
        : isHealth || stateless
          ? "public"
          : "optional";
    return {
      routeIndex: idx,
      method: r.method,
      regex: patternToRegexStr(r, "none").regex,
      auth: resolvedAuth,
      cost: r.cost,
      stateless: resolvedAuth === "public" && stateless,
      hmacSecret: r.verifyHmac || null,
      hmacHeader: r.hmacHeader || null,
      ...(r.ungroundedOk ? { ungroundedOk: true } : {}),
    };
  });

  const shardRoutes = spec.routes
    .map((r) => {
      const targetParam = r.shardParam || (spec.shardKey && r.params.includes(spec.shardKey) ? spec.shardKey : null);
      if (!targetParam) return null;
      const { regex, captured } = patternToRegexStr(r, targetParam);
      return captured ? { method: r.method, regex } : null;
    })
    .filter(Boolean);

  const cacheRoutes = spec.routes
    .filter((r) => r.cache && r.method === "GET")
    .map((r) => ({
      pathPattern: r.pattern,
      regex: patternToRegexStr(r, "none").regex,
      ttl: r.cache.ttl,
      scope: r.cache.scope,
    }));

  const transferRoute = spec.routes.find((r) => r.mutation && r.mutation.kind === "transfer") || null;
  const accountRoute = spec.routes.find((r) => r.method === "GET" && r.pattern.includes("/accounts/")) || null;
  const creditRoute =
    spec.routes.find(
      (r) =>
        r.method === "POST" &&
        (/\/accounts\/\{[^}]+\}\/credit$/.test(r.pattern) || (r.id && r.id.includes("credit")))
    ) || null;
  const transferShardParam = transferRoute ? transferRoute.shardParam || spec.shardKey || "all" : "all";
  const transferRouteRegex = transferRoute ? patternToRegexStr(transferRoute, transferShardParam).regex : "";
  const accountRouteRegex = accountRoute ? patternToRegexStr(accountRoute, "all").regex : "";
  const creditRouteRegex = creditRoute ? patternToRegexStr(creditRoute, "all").regex : "";

  const declaredBindingKinds = new Set((spec.bindings || []).map((b) => b.kind));
  const hasSqlDriver =
    spec.tables.length > 0 || declaredBindingKinds.has("d1") || declaredBindingKinds.has("hyperdrive");
  const bindingDriverSpecs = [
    ...(feat.needsState ? [{ kind: "state", domain: 2, fn: "execStateBinding" }] : []),
    ...(feat.needsPubSub ? [{ kind: "pubsub", domain: 3, fn: "execPubSubBinding" }] : []),
    ...[
      { kind: "kv", domain: 4, fn: "execKvBinding" },
      { kind: "r2", domain: 5, fn: "execR2Binding" },
      { kind: "queue", domain: 6, fn: "execQueueBinding" },
      { kind: "ai", domain: 7, fn: "execAiBinding" },
      { kind: "vectorize", domain: 8, fn: "execVectorizeBinding" },
      { kind: "workflow", domain: 11, fn: "execWorkflowBinding" },
      { kind: "images", domain: 12, fn: "execImagesBinding" },
      { kind: "analytics_engine", domain: 13, fn: "execAnalyticsBinding" },
    ].filter((d) => declaredBindingKinds.has(d.kind)),
  ];
  const needsBindingRegistry = bindingDriverSpecs.length > 0 || hasFabricRpc;
  const serviceDoImports = [
    "BwServiceDO",
    ...(needsEarlyKernelInit ? ["ensurePrintedServiceKernel"] : []),
    "handlePrintedServiceRequest",
    ...(needsBindingRegistry ? ["registerBindingDriver"] : []),
    ...(hasSqlDriver ? ["registerSqlDriver"] : []),
    "registerServiceConfig",
    "registerServiceWasm",
    "type PrintedServiceConfig",
  ];
  const httpImports = [
    "CORS_BASE",
    ...(hasEdgeGuard ? ["evaluateEdgeGuard"] : []),
    "hasUnsafePath",
    "splitUrlFast",
    ...(hasEdgeGuard ? ["type EdgeGuardConfig"] : []),
  ];
  const imports = [
    `import bwWasm from "./bloodworker.wasm";`,
    `import type { GeneratedServiceEnv } from "./env.generated";`,
    `__HTTP_IMPORT_PLACEHOLDER__`,
    `import { ${serviceDoImports.join(", ")} } from "./runtime/service-do";`,
  ];
  const exportsList = ["BwServiceDO"];
  const topLevelDecls = [];
  const initCalls = ["registerServiceWasm(bwWasm);"];
  if (hasSqlDriver) {
    imports.push(`import { defaultServiceSqlDriver } from "./runtime/service-sql-driver";`);
    initCalls.push(`registerSqlDriver(defaultServiceSqlDriver);`);
  }
  if (bindingDriverSpecs.length > 0) {
    imports.push(`import { ${bindingDriverSpecs.map((d) => d.fn).join(", ")} } from "./runtime/service-bindings";`);
    for (const d of bindingDriverSpecs) {
      initCalls.push(`registerBindingDriver(${d.domain}, ${d.fn});`);
    }
  }
  const envExtends = ["GeneratedServiceEnv"];
  const routeChecks = [];
  if (needsEarlyKernelInit) {
    routeChecks.push(`    ensurePrintedServiceKernel();`);
  }

  if (hasFabricRpc) {
    const inbound = resolveInboundRpcEdges(spec, opts);
    const rpcTargetOps = spec.routes.map((r) => {
      const hasRouteCallers = Array.isArray(r.allowedCallers);
      if (!inbound.hasGraph && !hasRouteCallers) {
        return { method: r.method, pathPattern: r.pattern };
      }
      const callers = new Set(hasRouteCallers ? r.allowedCallers.filter((c) => typeof c === "string" && c.trim()).map((c) => c.trim()) : []);
      const routeIsReadOnly =
        r.tier === "read_only" || r.method === "GET" || r.method === "HEAD" || r.method === "OPTIONS";
      for (const edge of inbound.edges) {
        if (edge.method && edge.method.toUpperCase() !== r.method.toUpperCase()) continue;
        if (edge.pathPattern && !edgePathMatches(edge.pathPattern, r.pattern)) continue;
        if (!routeIsReadOnly && Array.isArray(edge.scopes) && edge.scopes.length > 0) {
          if (edge.scopes.every(isReadOnlyFabricScope)) continue;
        }
        callers.add(edge.from);
      }
      return {
        method: r.method,
        pathPattern: r.pattern,
        allowedCallers: [...callers].sort(),
      };
    });
    imports.push(`import { BwRpcEntrypoint, matchRpcPathPattern, resolveRpcIdempotencyKey, type ApprovedRpcOperation, type RpcActionContext } from "./runtime/fabric-rpc";`);
    imports.push(`import { execRpcBinding } from "./runtime/service-rpc-driver";`);
    initCalls.push(`registerBindingDriver(9, execRpcBinding);`);
    topLevelDecls.push(`const RPC_TARGET_OPERATIONS: readonly ApprovedRpcOperation[] = ${JSON.stringify(rpcTargetOps)};

export class ServiceRpcEntrypoint extends BwRpcEntrypoint<Env> {
  protected override approvedOperations(): ReadonlyArray<ApprovedRpcOperation> | null {
    return RPC_TARGET_OPERATIONS;
  }

  protected override async dispatchAction(context: RpcActionContext<Env>): Promise<unknown> {
    ensurePrintedServiceKernel();
    if (this.actionHandlers.has(context.action)) {
      return super.dispatchAction(context);
    }
    const rpcPath = context.action.startsWith("/") ? context.action : \`/\${context.action}\`;
    const scope = context.token.scopes.includes("admin")
      ? "admin"
      : context.token.scopes.some(
            (s) =>
              s === "standard" ||
              s === "write" ||
              s === "mutating" ||
              s === "mutate" ||
              s.endsWith(":write") ||
              s.endsWith(".write") ||
              s.endsWith(":mutate") ||
              s.endsWith(".mutate") ||
              s.endsWith(":mutating") ||
              s.endsWith(".mutating") ||
              s.endsWith(":delete") ||
              s.endsWith(".delete")
          )
        ? "standard"
        : "read_only";
    const method = (() => {
      if (typeof context.token.method === "string" && context.token.method.trim().length > 0) {
        return context.token.method.trim().toUpperCase();
      }
      const matched = RPC_TARGET_OPERATIONS.filter((op) => matchRpcPathPattern(op.pathPattern, rpcPath));
      if (matched.length === 1) return matched[0]!.method.toUpperCase();
      if (matched.length > 1) {
        const readPreferred = matched.find((op) => op.method === "GET" || op.method === "HEAD" || op.method === "OPTIONS");
        const writePreferred = matched.find((op) => op.method !== "GET" && op.method !== "HEAD" && op.method !== "OPTIONS");
        if (scope === "read_only" && readPreferred) return readPreferred.method.toUpperCase();
        if (scope !== "read_only" && writePreferred) return writePreferred.method.toUpperCase();
        return matched[0]!.method.toUpperCase();
      }
      return scope === "read_only" ? "GET" : "POST";
    })();
    const mode = context.token.mode;
    let rpcUrl = \`https://fabric-rpc.internal\${rpcPath}\`;
    if (mode === "preview") {
      rpcUrl += rpcUrl.includes("?") ? "&dry_run=true" : "?dry_run=true";
    } else if (mode === "simulate") {
      rpcUrl += rpcUrl.includes("?") ? "&simulate=true" : "?simulate=true";
    }
    const rpcHeaders: Record<string, string> = {
      "Content-Type": "application/json",
      "X-BloodWorker-Rpc-Principal": context.token.principal,
      "X-BloodWorker-Rpc-Scope": scope,
      "X-BloodWorker-Rpc-Scopes": context.token.scopes.join(","),
      "X-BloodWorker-Rpc-Trace-Id": context.token.trace_id,
      "X-BloodWorker-Rpc-Hop-Count": String(context.token.hop_count),
      "X-BloodWorker-Rpc-Max-Hops": String(context.token.max_hops),
      "X-BloodWorker-Rpc-Exp-Ms": String(context.token.exp_ms),
      "X-BloodWorker-Rpc-Method": method,
      "X-BloodWorker-Rpc-Caller-Service": context.token.caller_service,
      "X-BloodWorker-Rpc-Tenant-Id": context.token.tenant_id,
    };
    const autoIdemKey = resolveRpcIdempotencyKey(method, context.token, context.idempotencyKey);
    if (autoIdemKey && !rpcHeaders["Idempotency-Key"]) {
      rpcHeaders["Idempotency-Key"] = autoIdemKey;
    }
    if (context.token.operation_id) rpcHeaders["X-BloodWorker-Rpc-Operation-Id"] = context.token.operation_id;
    if (context.token.span_id) rpcHeaders["X-BloodWorker-Rpc-Span-Id"] = context.token.span_id;
    if (context.token.parent_span_id) rpcHeaders["X-BloodWorker-Rpc-Parent-Span-Id"] = context.token.parent_span_id;
    if (mode) rpcHeaders["X-BloodWorker-Rpc-Mode"] = mode;
    if (mode === "preview") rpcHeaders["X-BloodWorker-Dry-Run"] = "true";
    else if (mode === "simulate") rpcHeaders["X-BloodWorker-Simulate"] = "true";
    const hasBody = method !== "GET" && method !== "HEAD" && method !== "OPTIONS";
    if (!hasBody && context.args && typeof context.args === "object" && !Array.isArray(context.args)) {
      const parsedRpcUrl = new URL(rpcUrl);
      for (const [k, v] of Object.entries(context.args as Record<string, unknown>)) {
        if (v === undefined || v === null || typeof v === "object") continue;
        if (!parsedRpcUrl.searchParams.has(k)) {
          parsedRpcUrl.searchParams.set(k, String(v));
        }
      }
      rpcUrl = parsedRpcUrl.toString();
    }
    const synthReq = new Request(rpcUrl, {
      method,
      headers: rpcHeaders,
      ...(hasBody ? { body: JSON.stringify(context.args) } : {}),
    });
    const resp = await handlePrintedServiceRequest(synthReq, context.env, SERVICE_CONFIG, {
      trustedRpcPrincipal: {
        principal: context.token.principal,
        scope,
        maxBudget: context.token.remaining_budget,
        authenticated: true,
        shards: [context.token.tenant_id],
        authSource: "rpc",
      },
    });
    const text = await resp.text();
    let parsed: unknown = null;
    try { parsed = JSON.parse(text); } catch { /* raw text */ }
    if (!resp.ok) {
      const errObj = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
      const errMsg = typeof errObj?.error === "string" ? errObj.error : text || \`RPC target returned HTTP \${resp.status}\`;
      const errCode = typeof errObj?.code === "string" ? errObj.code : "RPC_TARGET_ERROR";
      throw Object.assign(new Error(errMsg), { status: resp.status, code: errCode });
    }
    return parsed !== null ? parsed : { status: resp.status, body: text };
  }
}`);
    exportsList.push("ServiceRpcEntrypoint as BwRpcEntrypoint");
  }

  if (hasEdgeGuard) {
    if (spec.edgeGuard) {
      routeChecks.push(
        `    const svcGuard = evaluateEdgeGuard(request, ${JSON.stringify(spec.edgeGuard)} as EdgeGuardConfig);\n` +
          `    if (!svcGuard.allowed) return Response.json({ error: svcGuard.error, code: svcGuard.code }, { status: svcGuard.status });`
      );
    }
    const routeGuards = spec.routes
      .filter((r) => Boolean(r.edgeGuard))
      .map((r) => ({ method: r.method, regex: patternToRegexStr(r, "none").regex, guard: r.edgeGuard }));
    if (routeGuards.length > 0) {
      const precompiledEntries = routeGuards
        .map((rg) => `  { method: ${JSON.stringify(rg.method)}, re: new RegExp(${JSON.stringify(rg.regex)}), guard: ${JSON.stringify(rg.guard)} as EdgeGuardConfig }`)
        .join(",\n");
      topLevelDecls.push(`const ROUTE_EDGE_GUARDS = [\n${precompiledEntries},\n];`);
      routeChecks.push(
        `    for (const rg of ROUTE_EDGE_GUARDS) {\n` +
          `      if ((request.method === rg.method || (request.method === "HEAD" && rg.method === "GET")) && rg.re.test(pathname)) {\n` +
          `        const gRes = evaluateEdgeGuard(request, rg.guard);\n` +
          `        if (!gRes.allowed) return Response.json({ error: gRes.error, code: gRes.code }, { status: gRes.status });\n` +
          `      }\n` +
          `    }`
      );
    }
  }

  if (hasMcpOAuth) {
    const mcpCfg = {
      enabled: true,
      issuer: spec.mcpConfig.issuer || undefined,
      resource: spec.mcpConfig.resource || undefined,
      scopes: spec.mcpConfig.scopes || ["read", "write"],
    };
    imports.push(`import { handleMcpOAuthRoute } from "./runtime/mcp-oauth";`);
    routeChecks.push(
      `    const oauthResp = await handleMcpOAuthRoute(request, env as unknown as Record<string, unknown>, pathname, ${JSON.stringify(mcpCfg)});\n` +
        `    if (oauthResp !== null) return oauthResp;`
    );
  }

  if (feat.needsShard) {
    imports.push(
      `import { BwShardDO, registerShardWasm } from "./runtime/shard-do";`,
      `import { handlePrintedLedgerRoute, type MutationEnv } from "./runtime/mutations-router";`
    );
    exportsList.push("BwShardDO");
    initCalls.push("registerShardWasm(bwWasm);");
    envExtends.push("MutationEnv");
    routeChecks.push(
      `    const ledgerResp = await handlePrintedLedgerRoute(request, env, pathname, query, {\n` +
        `      transferRouteRegex: ${JSON.stringify(transferRouteRegex)},\n` +
        `      accountRouteRegex: ${JSON.stringify(accountRouteRegex)},\n` +
        `      creditRouteRegex: ${JSON.stringify(creditRouteRegex)},\n` +
        `      corsOrigin: ${JSON.stringify(spec.cors || "*")},\n` +
        `      routeTier: ${JSON.stringify(transferRoute?.tier || "requires_approval")},\n` +
        `      maxStageTtlMs: ${JSON.stringify(transferRoute?.mutation?.maxStageTtlMs ?? 60000)},\n` +
        `      reversible: ${JSON.stringify(transferRoute?.mutation?.reversible ?? true)},\n` +
        `    });\n` +
        `    if (ledgerResp !== null) return ledgerResp;`
    );
  }
  if (feat.needsState) {
    const adapter = spec.stateConfig?.adapter || "do";
    imports.push(`import { BwStateDO, handleStateRoute, type StateEnv } from "./runtime/cf-state";`);
    if (adapter !== "upstash") exportsList.push("BwStateDO");
    envExtends.push("StateEnv");
    routeChecks.push(
      `    const stateResp = await handleStateRoute(request, env, pathname, query, { adapter: ${JSON.stringify(adapter)}, corsOrigin: ${JSON.stringify(spec.cors || "*")} });\n` +
        `    if (stateResp !== null) return stateResp;`
    );
  }
  if (feat.needsPubSub) {
    imports.push(`import { BwRoomDO, handleRoomRoute, type PubSubEnv } from "./runtime/cf-pubsub";`);
    exportsList.push("BwRoomDO");
    envExtends.push("PubSubEnv");
    routeChecks.push(
      `    const roomResp = await handleRoomRoute(request, env, pathname, query, { corsOrigin: ${JSON.stringify(spec.cors || "*")} });\n` +
        `    if (roomResp !== null) return roomResp;`
    );
  }

  const rawApprovedEdges = Array.isArray(opts.approvedRpcEdges)
    ? opts.approvedRpcEdges
    : Array.isArray(spec.approvedRpcEdges)
      ? spec.approvedRpcEdges
      : [];
  const approvedRpcEdges = rawApprovedEdges
    .filter(
      (e) =>
        e &&
        typeof e.binding === "string" &&
        typeof (e.service ?? e.targetService) === "string" &&
        typeof e.method === "string" &&
        typeof e.pathPattern === "string"
    )
    .map((e) => {
      const targetSvc = e.service ?? e.targetService;
      return {
        binding: e.binding,
        service: targetSvc,
        targetService: targetSvc,
        method: e.method.toUpperCase(),
        pathPattern: e.pathPattern,
        scopes: Array.isArray(e.scopes) ? [...e.scopes] : [],
        maxHops: typeof e.maxHops === "number" && Number.isSafeInteger(e.maxHops) ? e.maxHops : 4,
        ...(typeof e.cost === "number" && Number.isSafeInteger(e.cost) ? { cost: e.cost } : {}),
      };
    });
  const hasExtendedServiceConfig = approvedRpcEdges.length > 0;

  const serviceConfig = {
    serviceName: spec.name,
    serviceVersion: spec.version,
    ...(spec.profile ? { profile: spec.profile } : {}),
    ...(spec.auth ? { serviceAuth: spec.auth } : {}),
    useCors: mwSet.has("cors"),
    corsOrigin: spec.cors || "*",
    useTiming: mwSet.has("timing"),
    useReqId: mwSet.has("request_id"),
    useCompress: mwSet.has("compress"),
    hasAssets: Boolean(spec.assets),
    hmacSecrets,
    mcpToolMeta,
    extractedHeaders: [...extractedHeaderSet].sort(),
    shardRoutes,
    cacheRoutes,
    routeAuth,
    tables: spec.tables.map((t) => ({
      name: t.name,
      scope: t.scope,
      ...(t.owner && (t.ownerExplicit || spec.profile === "verified") ? { owner: t.owner } : {}),
      shardKey: t.shardKey,
      columns: t.columns.map((c) => ({ name: c.name, type: c.type })),
      ...(Array.isArray(t.unique) && t.unique.length > 0
        ? { unique: t.unique.map((u) => [...u]) }
        : {}),
    })),
    bindings: spec.bindings.map((b) => ({
      kind: b.kind,
      name: b.name,
      ...(b.resourceName ? { resourceName: b.resourceName } : {}),
    })),
    serviceDeps: (spec.serviceDeps || []).map((d) => ({ service: d.service, binding: d.binding })),
    ...(approvedRpcEdges.length > 0 ? { approvedRpcEdges } : {}),
    ...(Array.isArray(opts.workflows) && opts.workflows.length > 0
      ? { workflows: opts.workflows }
      : Array.isArray(spec.workflows) && spec.workflows.length > 0
        ? { workflows: spec.workflows }
        : {}),
    routeCaps,
    routeCosts: spec.routes.map((r) => r.cost),
  };

  const hasExtMiddleware = Boolean(opts.hasExtMiddleware);
  if (hasExtMiddleware) {
    imports.push(`import { onRequest as extOnRequest } from "./ext/middleware";`);
  }
  if (opts.hasExtJobs) {
    imports.push(`import "./ext/jobs";`);
  }
  const declaredWorkflowBindings = (spec.bindings || []).filter((b) => b.kind === "workflow" && b.className);
  if (declaredWorkflowBindings.length > 0) {
    const wfByImportPath = new Map();
    for (const wb of declaredWorkflowBindings) {
      const h = wb.handler || "ext/workflows.ts";
      const importPath = `./${h.replace(/\.(?:ts|mts|js|mjs)$/i, "")}`;
      if (!wfByImportPath.has(importPath)) wfByImportPath.set(importPath, []);
      wfByImportPath.get(importPath).push(wb.className);
      exportsList.push(wb.className);
    }
    for (const [importPath, classes] of wfByImportPath.entries()) {
      imports.push(`import { ${classes.join(", ")} } from ${JSON.stringify(importPath)};`);
    }
  }

  const queueConsumers = resolveQueueConsumerSpecs(spec, "prod", {});
  let queueMethodBlock = "";
  if (queueConsumers.length > 0) {
    const uniqueHandlers = [...new Set(queueConsumers.map((c) => c.handler).filter(Boolean))];
    const toImportPath = (relPath) => `./${relPath.replace(/\.ts$/, "")}`;
    if (uniqueHandlers.length === 0) {
      queueMethodBlock = `\n  async queue(batch: MessageBatch<unknown>, _env: Env, _ctx: ExecutionContext): Promise<void> {\n    for (const msg of batch.messages) {\n      msg.ack();\n    }\n  },`;
    } else if (uniqueHandlers.length === 1 && queueConsumers.every((c) => c.handler === uniqueHandlers[0])) {
      imports.push(`import { handleQueueBatch } from ${JSON.stringify(toImportPath(uniqueHandlers[0]))};`);
      queueMethodBlock = `\n  async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {\n    await handleQueueBatch(batch, env, ctx);\n  },`;
    } else {
      const handlerAlias = new Map();
      uniqueHandlers.forEach((h, idx) => {
        const alias = uniqueHandlers.length === 1 ? "handleQueueBatch" : `handleQueueBatch${idx}`;
        handlerAlias.set(h, alias);
        const importClause = alias === "handleQueueBatch" ? "handleQueueBatch" : `handleQueueBatch as ${alias}`;
        imports.push(`import { ${importClause} } from ${JSON.stringify(toImportPath(h))};`);
      });
      const envPrefixes = ["dev", "staging", "prod", "production", "preview"];
      const svcPrefix = spec.name;
      const exactConsumerQueues = new Set(queueConsumers.map((c) => c.queue));
      topLevelDecls.push(
        `function matchesQueueConsumer(queueName: string, knownNames: ReadonlySet<string>, baseNames: readonly string[], env: Env): boolean {\n` +
          `  if (knownNames.has(queueName)) return true;\n` +
          `  const deployEnv = typeof env["BLOODWORKER_ENV"] === "string" ? env["BLOODWORKER_ENV"].trim() : "";\n` +
          `  if (deployEnv.length > 0) {\n` +
          `    for (const base of baseNames) {\n` +
          `      if (queueName === \`\${deployEnv}-\${base}\`) return true;\n` +
          `    }\n` +
          `  }\n` +
          `  return false;\n` +
          `}`
      );
      const dispatchLines = [];
      queueConsumers.forEach((c, idx) => {
        const baseNames = [c.queue];
        const svcQualified = svcPrefix ? `${svcPrefix}-${c.queue}` : "";
        if (svcQualified && !c.queue.startsWith(`${svcPrefix}-`) && !exactConsumerQueues.has(svcQualified)) {
          baseNames.push(svcQualified);
        }
        const knownNames = new Set();
        for (const base of baseNames) {
          knownNames.add(base);
          for (const p of envPrefixes) {
            const candidate = `${p}-${base}`;
            if (!exactConsumerQueues.has(candidate) || candidate === c.queue) {
              knownNames.add(candidate);
            }
          }
        }
        const setName = `QUEUE_CONSUMER_NAMES_${idx}`;
        const basesName = `QUEUE_CONSUMER_BASES_${idx}`;
        topLevelDecls.push(
          `const ${basesName}: readonly string[] = ${JSON.stringify(baseNames)};\n` +
            `const ${setName}: ReadonlySet<string> = new Set(${JSON.stringify([...knownNames])});`
        );
        if (c.handler) {
          const alias = handlerAlias.get(c.handler);
          dispatchLines.push(
            `    if (matchesQueueConsumer(batch.queue, ${setName}, ${basesName}, env)) {\n` +
              `      await ${alias}(batch, env, ctx);\n` +
              `      return;\n` +
              `    }`
          );
        } else {
          dispatchLines.push(
            `    if (matchesQueueConsumer(batch.queue, ${setName}, ${basesName}, env)) {\n` +
              `      for (const msg of batch.messages) {\n` +
              `        msg.ack();\n` +
              `      }\n` +
              `      return;\n` +
              `    }`
          );
        }
      });
      queueMethodBlock = `\n  async queue(batch: MessageBatch<unknown>, env: Env, ctx: ExecutionContext): Promise<void> {\n${dispatchLines.join("\n")}\n    throw new Error(\`Unhandled queue batch: \${batch.queue}\`);\n  },`;
    }
  }

  const usesPathname = routeChecks.some((chunk) => /\bpathname\b/.test(chunk));
  if (usesPathname) {
    httpImports.splice(httpImports.indexOf("splitUrlFast"), 0, "normalizePath");
  }
  const httpImportIdx = imports.indexOf("__HTTP_IMPORT_PLACEHOLDER__");
  imports[httpImportIdx] = `import { ${httpImports.join(", ")} } from "./runtime/http";`;

  const coreFetchBody = [
    `  if (request.method === "OPTIONS" && SERVICE_CONFIG.useCors) {`,
    `    return new Response(null, {`,
    `      status: 204,`,
    `      headers: { ...CORS_BASE, "Access-Control-Allow-Origin": SERVICE_CONFIG.corsOrigin },`,
    `    });`,
    `  }`,
    `  const ${needsQueryVar ? "{ pathname: rawPath, query }" : "{ pathname: rawPath }"} = splitUrlFast(request.url);`,
    `  if (hasUnsafePath(rawPath)) {`,
    `    return Response.json({ error: "Unsafe path rejected", code: "INVALID_PATH" }, { status: 400 });`,
    `  }`,
    ...(usesPathname ? [`  const pathname = normalizePath(rawPath);`] : []),
    ...(routeChecks.length > 0 ? [routeChecks.map((line) => line.replace(/^ {2}/gm, "")).join("\n")] : []),
    `  return handlePrintedServiceRequest(request, env, SERVICE_CONFIG);`,
  ].join("\n");

  const coreFetchHelper = hasExtMiddleware
    ? `\nasync function runCoreFetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {\n${coreFetchBody}\n}\n`
    : "";

  const fetchMethodBlock = hasExtMiddleware
    ? `  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {\n    return extOnRequest(request, env, ctx, (nextReq?: Request) => runCoreFetch(nextReq ?? request, env, ctx));\n  },`
    : `  async fetch(request: Request, env: Env): Promise<Response> {\n${coreFetchBody.replace(/^/gm, "  ")}\n  },`;

  const serviceConfigTypeDecl = hasExtendedServiceConfig
    ? `type GeneratedServiceConfig = Omit<PrintedServiceConfig, "approvedRpcEdges"> & {\n` +
      `  approvedRpcEdges?: ReadonlyArray<{\n` +
      `    binding: string;\n` +
      `    service: string;\n` +
      `    targetService: string;\n` +
      `    method: string;\n` +
      `    pathPattern: string;\n` +
      `    scopes?: readonly string[] | undefined;\n` +
      `    maxHops?: number | undefined;\n` +
      `    cost?: number | undefined;\n` +
      `  }> | undefined;\n` +
      `};\n\n` +
      `const SERVICE_CONFIG: GeneratedServiceConfig = ${JSON.stringify(serviceConfig, null, 2)};`
    : `const SERVICE_CONFIG: PrintedServiceConfig = ${JSON.stringify(serviceConfig, null, 2)};`;

  return `// Auto-generated thin glue by bloodworker build (v${BLOODWORKER_VERSION}) for ${spec.name} (${spec.version})
// All DOs, auth, WASM ABI, caching, and fabric drivers live in ./runtime/*.ts (copied from runtime/worker/).
${imports.join("\n")}

export { ${exportsList.join(", ")} };

export interface Env extends ${envExtends.join(", ")} {}

${serviceConfigTypeDecl}

${initCalls.join("\n")}
registerServiceConfig(SERVICE_CONFIG);
${topLevelDecls.length > 0 ? `\n${topLevelDecls.join("\n\n")}\n` : ""}${coreFetchHelper}
export default {
${fetchMethodBlock}${queueMethodBlock}
};
`;
}
