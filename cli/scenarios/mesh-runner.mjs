/**
 * Multi-Worker Miniflare v5 (`workerd`) Mesh Runner for BloodWorker 2.0.
 *
 * Boots N bundled BloodWorker Workers together inside a single Miniflare instance with:
 * - Real Service Bindings mapped to `{ type: "worker", worker: target, exportName: "BwRpcEntrypoint" }`
 * - Real SQLite Durable Objects persisted to a unique per-run temp directory (`resourcePersistencePath`)
 * - Real D1 databases, KV namespaces, R2 buckets, and Queue producers/consumers
 * - Shared ephemeral `BLOODWORKER_RPC_SECRET` (with `omitRpcSecret: true` negative test toggle)
 * - Missing-peer testing via `excludeServices: [...]` failing cleanly with `PEER_MISSING`
 * - Readiness `/health` verification (`assertAllReady`), `fetchService`, cold `restart`, and guaranteed `close()` cleanup
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bundleWorkerDir, loadMiniflare } from "./miniflare-loader.mjs";

export class MeshRunnerError extends Error {
  constructor(code, message, details = {}) {
    super(`[${code}] ${message}`);
    this.name = "MeshRunnerError";
    this.code = code;
    Object.assign(this, details);
  }
}

function resolveServiceBundle(svcInput, bundleRootDir) {
  if (svcInput.bundle && typeof svcInput.bundle === "object") {
    return {
      ...svcInput.bundle,
      name: svcInput.name || svcInput.bundle.name,
    };
  }
  const outDir = svcInput.outDir
    ? path.resolve(svcInput.outDir)
    : svcInput.serviceDir
      ? path.resolve(svcInput.serviceDir, ".bw", svcInput.name)
      : null;

  if (!outDir) {
    throw new MeshRunnerError(
      "INVALID_SERVICE_INPUT",
      `Service entry '${svcInput.name || "<unnamed>"}' requires bundle, outDir, or serviceDir`
    );
  }

  const name = svcInput.name || path.basename(outDir);
  const subDir = bundleRootDir ? path.join(bundleRootDir, name) : ".mesh-bundle";
  const bundled = bundleWorkerDir(outDir, subDir, {
    configFile: svcInput.configFile,
    preferLocalConfig: svcInput.preferLocalConfig,
  });
  return {
    ...bundled,
    name,
  };
}

function collectSqliteClasses(wranglerConfig) {
  const set = new Set();
  for (const mig of wranglerConfig.migrations || []) {
    for (const cls of mig.new_sqlite_classes || []) {
      set.add(cls);
    }
  }
  return set;
}

function buildWorkerV5Config(svcSpec, ctx) {
  const { bundle, cfg } = svcSpec;
  const workerName = svcSpec.name;
  const sqliteClasses = collectSqliteClasses(cfg);

  const exportsMap = {};
  const envMap = {};

  // 1. Plaintext vars from wrangler.jsonc
  for (const [k, v] of Object.entries(cfg.vars || {})) {
    envMap[k] = { type: "text", value: String(v) };
  }

  // Always pin BLOODWORKER_SERVICE_NAME to the worker's mesh name
  envMap.BLOODWORKER_SERVICE_NAME = { type: "text", value: workerName };

  // Global / per-service devMode override
  const effectiveDevMode = svcSpec.devMode !== undefined ? svcSpec.devMode : ctx.devMode;
  if (effectiveDevMode !== undefined) {
    envMap.BLOODWORKER_DEV_MODE = { type: "text", value: effectiveDevMode ? "true" : "false" };
  }

  // Optional API keys
  const effectiveApiKeys = svcSpec.apiKeys !== undefined ? svcSpec.apiKeys : ctx.apiKeys;
  if (effectiveApiKeys !== undefined && effectiveApiKeys !== null) {
    envMap.BLOODWORKER_API_KEYS = {
      type: "text",
      value: typeof effectiveApiKeys === "string" ? effectiveApiKeys : JSON.stringify(effectiveApiKeys),
    };
  }

  // Global / per-service extra vars
  const mergedExtraVars = { ...(ctx.extraVars || {}), ...(svcSpec.vars || {}) };
  for (const [k, v] of Object.entries(mergedExtraVars)) {
    if (v === undefined || v === null) {
      delete envMap[k];
    } else {
      envMap[k] = { type: "text", value: String(v) };
    }
  }

  // Shared ephemeral BLOODWORKER_RPC_SECRET (or explicitly omitted for negative testing)
  /** @type {Record<string, any>} */
  const envMapRef = envMap;
  const effectiveOmitSecret =
    svcSpec.omitRpcSecret !== undefined ? Boolean(svcSpec.omitRpcSecret) : Boolean(ctx.omitRpcSecret);
  if (effectiveOmitSecret) {
    delete envMapRef.BLOODWORKER_RPC_SECRET;
    delete envMapRef.BLOODWORKER_FABRIC_RPC_SECRET;
    delete envMapRef.BLOODWORKER_APPROVAL_SECRET;
    delete envMapRef.BLOODWORKER_APPROVAL_SECRET;
  } else if (ctx.rpcSecret) {
    envMapRef.BLOODWORKER_RPC_SECRET = { type: "text", value: ctx.rpcSecret };
  }

  // 2. Durable Objects (SQLite where declared in migrations.new_sqlite_classes)
  for (const doBinding of cfg.durable_objects?.bindings || []) {
    const targetWorker = doBinding.script_name || workerName;
    if (targetWorker === workerName) {
      exportsMap[doBinding.class_name] = {
        type: "durable-object",
        storage: sqliteClasses.has(doBinding.class_name) ? "sqlite" : "legacy-kv",
      };
    }
    envMap[doBinding.name] = {
      type: "durable-object",
      worker: targetWorker,
      exportName: doBinding.class_name,
    };
  }

  // 3. D1 databases
  for (const d1 of cfg.d1_databases || []) {
    const id = d1.database_id || d1.database_name || d1.binding;
    envMap[d1.binding] = {
      type: "d1",
      name: d1.database_name || d1.binding,
      id,
    };
  }

  // 4. KV namespaces
  for (const kv of cfg.kv_namespaces || []) {
    envMap[kv.binding] = {
      type: "kv",
      id: kv.id || `${workerName}-${kv.binding}`,
    };
  }

  // 5. R2 buckets
  for (const r2 of cfg.r2_buckets || []) {
    envMap[r2.binding] = {
      type: "r2",
      name: r2.bucket_name || `${workerName}-${r2.binding.toLowerCase()}`,
    };
  }

  // 6. Queue producers
  for (const prod of cfg.queues?.producers || []) {
    envMap[prod.binding] = {
      type: "queue",
      name: prod.queue,
    };
  }

  // 7. Queue consumers (Miniflare v5 triggers)
  const triggers = [];
  for (const cons of cfg.queues?.consumers || []) {
    const trigger = {
      type: "queue",
      name: cons.queue,
    };
    if (cons.max_batch_size != null) trigger.maxBatchSize = cons.max_batch_size;
    if (cons.max_batch_timeout != null) trigger.maxBatchTimeout = cons.max_batch_timeout;
    if (cons.max_retries != null) trigger.maxRetries = cons.max_retries;
    if (cons.dead_letter_queue) trigger.deadLetterQueue = cons.dead_letter_queue;
    if (cons.retry_delay != null) trigger.retryDelay = cons.retry_delay;
    triggers.push(trigger);
  }

  // 8. Service Bindings -> WorkerEntrypoint RPC (BwRpcEntrypoint)
  const excludedBindings = new Set(svcSpec.excludeBindings || []);
  const declaredServices = [
    ...(cfg.services || []),
    ...(svcSpec.serviceBindings || []),
    ...((ctx.extraServiceBindings && ctx.extraServiceBindings[workerName]) || []),
  ];
  const seenBindingNames = new Set();
  const missingPeers = [];

  for (const sb of declaredServices) {
    if (!sb || !sb.binding || !sb.service) continue;
    if (excludedBindings.has(sb.binding) || seenBindingNames.has(sb.binding)) continue;
    seenBindingNames.add(sb.binding);

    if (!ctx.activeServiceNames.has(sb.service)) {
      missingPeers.push({
        caller: workerName,
        binding: sb.binding,
        targetService: sb.service,
        entrypoint: sb.entrypoint || "BwRpcEntrypoint",
      });
      continue;
    }

    envMap[sb.binding] = {
      type: "worker",
      worker: sb.service,
      exportName: sb.entrypoint || "BwRpcEntrypoint",
    };
  }

  // 9. Cloudflare Workflows
  for (const wf of cfg.workflows || []) {
    if (!wf?.binding || !wf?.class_name) continue;
    const targetWorker = wf.script_name || workerName;
    const wfName = wf.name || `${workerName}-${wf.binding.toLowerCase().replace(/_/g, "-")}`;
    if (targetWorker === workerName) {
      exportsMap[wf.class_name] = {
        type: "workflow",
        name: wfName,
      };
    }
    envMap[wf.binding] = {
      type: "workflow",
      name: wfName,
      worker: targetWorker,
      exportName: wf.class_name,
    };
  }

  // 10. Cloudflare Images
  if (cfg.images?.binding) {
    envMap[cfg.images.binding] = { type: "images" };
  }

  // 11. Workers Analytics Engine datasets
  for (const ae of cfg.analytics_engine_datasets || []) {
    if (!ae?.binding) continue;
    envMap[ae.binding] = {
      type: "analytics-engine-dataset",
      ...(ae.dataset ? { name: ae.dataset } : {}),
    };
  }

  const workerConfig = {
    name: workerName,
    compatibilityDate: cfg.compatibility_date || "2025-12-01",
    ...(Array.isArray(cfg.compatibility_flags) && cfg.compatibility_flags.length > 0
      ? { compatibilityFlags: cfg.compatibility_flags }
      : {}),
    manifest: {
      mainModule: bundle.mainModule,
      modulesRoot: "/",
      modules: bundle.manifestModules,
    },
    ...(Object.keys(exportsMap).length > 0 ? { exports: exportsMap } : {}),
    env: envMap,
    ...(triggers.length > 0 ? { triggers } : {}),
  };

  return { workerConfig, missingPeers };
}

/**
 * Boots N BloodWorker services together inside one Miniflare v5 (`workerd`) instance.
 *
 * @param {object} opts
 * @param {Array<{ name?: string, bundle?: object, outDir?: string, serviceDir?: string, vars?: Record<string,string>, omitRpcSecret?: boolean, devMode?: boolean, serviceBindings?: Array<object>, excludeBindings?: string[], skipHealthCheck?: boolean }>} opts.services
 * @param {string} [opts.persistDir] - Directory for SQLite DO / D1 / KV / R2 persistence (auto-created in `os.tmpdir()` if omitted)
 * @param {boolean} [opts.cleanup] - Remove temp dirs on `close()` (defaults to `true` when persistDir was auto-created)
 * @param {string} [opts.rpcSecret] - Shared `BLOODWORKER_RPC_SECRET` (ephemeral 32-byte hex generated if omitted)
 * @param {boolean} [opts.omitRpcSecret] - Omit `BLOODWORKER_RPC_SECRET` from workers for negative testing (HOP-03)
 * @param {boolean} [opts.devMode] - Set `BLOODWORKER_DEV_MODE` ("true" / "false") on all workers
 * @param {string | object} [opts.apiKeys] - Inject `BLOODWORKER_API_KEYS` on all workers
 * @param {string[]} [opts.excludeServices] - Omit named services from booting for missing-peer testing (HOP-01 / FAB-12)
 * @param {boolean} [opts.allowMissingPeers] - If false (default), fails boot cleanly with `PEER_MISSING` when a required peer is absent
 * @param {Record<string, string>} [opts.extraVars] - Additional vars injected on all workers
 * @param {Record<string, Array<{ binding: string, service: string, entrypoint?: string }>>} [opts.extraServiceBindings]
 * @param {boolean} [opts.skipReadyCheck] - Skip initial `/health` probe on boot
 * @param {boolean} [opts.verbose] - Enable Miniflare logs
 */
export async function bootMesh(opts = /** @type {any} */ ({})) {
  if (!Array.isArray(opts.services) || opts.services.length === 0) {
    throw new MeshRunnerError("NO_SERVICES", "bootMesh requires a non-empty services array");
  }

  const mfLoaded = loadMiniflare();
  const { Miniflare, NoOpLog } = mfLoaded;

  const ownedPersistDir = !opts.persistDir;
  const persistDir = opts.persistDir
    ? path.resolve(opts.persistDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-mesh-persist-"));
  fs.mkdirSync(persistDir, { recursive: true });

  let ownedBundleDir = null;
  const needsBundling = opts.services.some((s) => !s.bundle);
  if (needsBundling) {
    ownedBundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-mesh-bundles-"));
  }

  const defaultCleanup = opts.cleanup !== undefined ? Boolean(opts.cleanup) : ownedPersistDir;
  let closed = false;

  // Pre-resolve bundles once so restart() is fast and deterministic
  let preparedServices;
  try {
    preparedServices = opts.services.map((s) => {
      const bundle = resolveServiceBundle(s, ownedBundleDir);
      return {
        ...s,
        name: bundle.name,
        bundle,
        cfg: bundle.wranglerConfig,
      };
    });
  } catch (err) {
    if (ownedBundleDir) fs.rmSync(ownedBundleDir, { recursive: true, force: true });
    if (ownedPersistDir && defaultCleanup) fs.rmSync(persistDir, { recursive: true, force: true });
    throw err;
  }

  let currentOpts = {
    rpcSecret:
      opts.omitRpcSecret === true
        ? null
        : typeof opts.rpcSecret === "string" && opts.rpcSecret.length > 0
          ? opts.rpcSecret
          : crypto.randomBytes(32).toString("hex"),
    omitRpcSecret: Boolean(opts.omitRpcSecret),
    devMode: opts.devMode,
    apiKeys: opts.apiKeys,
    excludeServices: Array.isArray(opts.excludeServices) ? [...opts.excludeServices] : [],
    allowMissingPeers: Boolean(opts.allowMissingPeers),
    extraVars: opts.extraVars ? { ...opts.extraVars } : {},
    extraServiceBindings: opts.extraServiceBindings ? { ...opts.extraServiceBindings } : {},
    verbose: Boolean(opts.verbose),
  };

  let mf = null;
  let activeServices = [];
  let lastMissingPeers = [];

  async function startInstance(runOpts) {
    const excluded = new Set(runOpts.excludeServices || []);
    const selected = preparedServices.filter((s) => !excluded.has(s.name));
    if (selected.length === 0) {
      throw new MeshRunnerError(
        "NO_ACTIVE_SERVICES",
        "All services were excluded; cannot boot empty mesh",
        { excludedServices: [...excluded] }
      );
    }

    const activeNames = new Set(selected.map((s) => s.name));
    const allMissingPeers = [];
    const workerConfigs = [];

    for (const svc of selected) {
      const { workerConfig, missingPeers } = buildWorkerV5Config(svc, {
        ...runOpts,
        activeServiceNames: activeNames,
      });
      workerConfigs.push({ config: workerConfig });
      allMissingPeers.push(...missingPeers);
    }

    lastMissingPeers = allMissingPeers;
    if (allMissingPeers.length > 0 && !runOpts.allowMissingPeers) {
      const summary = allMissingPeers
        .map((m) => `${m.caller}.${m.binding} -> ${m.targetService}`)
        .join(", ");
      throw new MeshRunnerError(
        "PEER_MISSING",
        `Required peer service(s) missing from mesh: ${summary}`,
        { missingPeers: allMissingPeers, activeServices: [...activeNames] }
      );
    }

    const mfOptions = {
      resourcePersistencePath: persistDir,
      workers: workerConfigs,
      ...(NoOpLog && !runOpts.verbose ? { log: new NoOpLog() } : {}),
    };

    const instance = new Miniflare(mfOptions);
    try {
      await instance.ready;
    } catch (err) {
      try {
        await instance.dispose();
      } catch {
        // ignore disposal failure on failed boot
      }
      throw new MeshRunnerError("MINIFLARE_BOOT_FAILED", `Miniflare failed to boot mesh: ${err.message}`, {
        cause: err,
        miniflareVersion: mfLoaded.version,
      });
    }

    mf = instance;
    activeServices = selected;
  }

  async function fetchService(serviceName, reqPath = "/health", init = undefined) {
    if (!mf) {
      throw new MeshRunnerError("MESH_CLOSED", "Mesh instance is not running");
    }
    if (!activeServices.some((s) => s.name === serviceName)) {
      throw new MeshRunnerError("PEER_MISSING", `Service '${serviceName}' is not running in this mesh`, {
        serviceName,
        activeServices: activeServices.map((s) => s.name),
      });
    }
    const worker = await mf.getWorker(serviceName);
    const url = /^https?:\/\//i.test(reqPath)
      ? reqPath
      : `http://localhost${reqPath.startsWith("/") ? reqPath : `/${reqPath}`}`;
    return worker.fetch(url, init);
  }

  async function assertAllReady() {
    if (!mf) {
      throw new MeshRunnerError("MESH_CLOSED", "Mesh instance is not running");
    }
    if (lastMissingPeers.length > 0 && !currentOpts.allowMissingPeers) {
      throw new MeshRunnerError("PEER_MISSING", "Mesh has unsatisfied peer service bindings", {
        missingPeers: lastMissingPeers,
      });
    }

    const results = {};
    for (const svc of activeServices) {
      if (svc.skipHealthCheck) continue;
      let resp;
      let text = "";
      try {
        resp = await fetchService(svc.name, "/health");
        text = await resp.text();
      } catch (err) {
        throw new MeshRunnerError(
          "WORKER_NOT_READY",
          `Health probe for '${svc.name}' threw an error: ${err.message}`,
          { service: svc.name, cause: err }
        );
      }
      if (resp.status !== 200) {
        throw new MeshRunnerError(
          "WORKER_NOT_READY",
          `Health probe for '${svc.name}' returned HTTP ${resp.status}: ${text}`,
          { service: svc.name, status: resp.status, body: text }
        );
      }
      let body = text;
      try {
        body = JSON.parse(text);
      } catch {
        // non-JSON health body is allowed if status === 200
      }
      results[svc.name] = { status: resp.status, body };
    }
    return { ok: true, services: activeServices.map((s) => s.name), results };
  }

  async function close(closeOpts = {}) {
    if (mf) {
      const toDispose = mf;
      mf = null;
      await toDispose.dispose();
    }
    if (closed) return;
    closed = true;

    const shouldCleanup =
      closeOpts.cleanup !== undefined ? Boolean(closeOpts.cleanup) : defaultCleanup;
    if (ownedBundleDir) {
      fs.rmSync(ownedBundleDir, { recursive: true, force: true });
      ownedBundleDir = null;
    }
    if (shouldCleanup) {
      fs.rmSync(persistDir, { recursive: true, force: true });
    }
  }

  async function restart(overrideOpts = {}) {
    if (mf) {
      const toDispose = mf;
      mf = null;
      await toDispose.dispose();
    }
    closed = false;

    const nextOmitSecret =
      overrideOpts.omitRpcSecret !== undefined
        ? Boolean(overrideOpts.omitRpcSecret)
        : currentOpts.omitRpcSecret;
    const nextRpcSecret = nextOmitSecret
      ? null
      : overrideOpts.rpcSecret !== undefined
        ? overrideOpts.rpcSecret
        : currentOpts.rpcSecret || crypto.randomBytes(32).toString("hex");

    currentOpts = {
      ...currentOpts,
      ...overrideOpts,
      omitRpcSecret: nextOmitSecret,
      rpcSecret: nextRpcSecret,
      extraVars: {
        ...(currentOpts.extraVars || {}),
        ...(overrideOpts.extraVars || {}),
      },
      extraServiceBindings: {
        ...(currentOpts.extraServiceBindings || {}),
        ...(overrideOpts.extraServiceBindings || {}),
      },
    };

    await startInstance(currentOpts);
    if (!overrideOpts.skipReadyCheck) {
      await assertAllReady();
    }
    return handle;
  }

  const handle = {
    persistDir,
    miniflareVersion: mfLoaded.version,
    get rpcSecret() {
      return currentOpts.rpcSecret;
    },
    get services() {
      return activeServices.map((s) => s.name);
    },
    get missingPeers() {
      return [...lastMissingPeers];
    },
    get mf() {
      return mf;
    },
    assertAllReady,
    fetchService,
    async getBindings(serviceName) {
      if (!mf) throw new MeshRunnerError("MESH_CLOSED", "Mesh instance is not running");
      return mf.getBindings(serviceName);
    },
    restart,
    close,
  };

  try {
    await startInstance(currentOpts);
    if (!opts.skipReadyCheck) {
      await assertAllReady();
    }
  } catch (err) {
    await close({ cleanup: defaultCleanup });
    throw err;
  }

  return handle;
}
