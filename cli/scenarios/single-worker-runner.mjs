/**
 * Single-Worker Programmatic Miniflare v5 (`workerd`) Runner & Process-Group Safe Daemon Guard.
 *
 * Replaces `spawn("wrangler", ["dev", ...])` (`~2,500ms` boot + child daemon leaks + TCP port races)
 * with in-process `esbuild` + programmatic `Miniflare` (`~180ms` boot, OS-assigned ephemeral `port: 0`
 * on `127.0.0.1`, real `workerd` SQLite DOs / D1 / KV / R2 / Queues / Static Assets, and deterministic
 * `await mf.dispose()`).
 *
 * Also exports `spawnManagedProcessGroup` + `killProcessGroup` (`detached: true` + `process.kill(-pid)`)
 * for CLI tests that intentionally exercise `bloodworker dev` or `wrangler dev`, guaranteeing zero
 * orphaned `esbuild`/`workerd` daemons even on uncaught process exit.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { parseDotEnvFile } from "../secrets.mjs";
import { bundleWorkerDir, loadMiniflare } from "./miniflare-loader.mjs";

/** @type {Set<any>} */
const activeManagedProcessGroups = new Set();
let exitCleanupRegistered = false;

function ensureExitCleanupHook() {
  if (exitCleanupRegistered) return;
  exitCleanupRegistered = true;
  process.on("exit", () => {
    for (const proc of activeManagedProcessGroups) {
      killProcessGroupSync(proc, "SIGKILL");
    }
    activeManagedProcessGroups.clear();
  });
}

function killProcessGroupSync(proc, signal = "SIGTERM") {
  if (!proc || !proc.pid) return;
  if (process.platform !== "win32") {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch {
      // Fall back to direct child PID if process group already exited
    }
  }
  try {
    proc.kill(signal);
  } catch {
    // Already exited
  }
}

/**
 * Spawns a child process in its own POSIX process group (`detached: true`) and registers
 * an automatic `process.on("exit")` `SIGKILL` sweep so grandchildren (`wrangler` -> `esbuild` / `workerd`)
 * can never leak as orphan daemons.
 *
 * @param {string} command
 * @param {string[]} [args]
 * @param {Record<string, any>} [options]
 */
export function spawnManagedProcessGroup(command, args = [], options = {}) {
  ensureExitCleanupHook();
  const detached = process.platform !== "win32";
  const proc = spawn(command, args, {
    ...options,
    detached,
  });
  activeManagedProcessGroups.add(proc);
  proc.once("exit", () => {
    activeManagedProcessGroups.delete(proc);
  });
  return proc;
}

/**
 * Terminates an entire POSIX process group (`-proc.pid`) cleanly (`SIGTERM` -> bounded wait -> `SIGKILL`).
 *
 * @param {any} proc
 * @param {number} [timeoutMs]
 */
export async function killProcessGroup(proc, timeoutMs = 2500) {
  if (!proc) return;
  activeManagedProcessGroups.delete(proc);
  if (proc.exitCode !== null) {
    killProcessGroupSync(proc, "SIGKILL");
    return;
  }
  killProcessGroupSync(proc, "SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      killProcessGroupSync(proc, "SIGKILL");
      resolve(undefined);
    }, timeoutMs);
    proc.once("exit", () => {
      clearTimeout(timer);
      killProcessGroupSync(proc, "SIGKILL");
      resolve(undefined);
    });
  });
}

export function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

/**
 * Allocates `count` guaranteed-distinct ephemeral ports on `127.0.0.1` by holding
 * all sockets open simultaneously before closing them.
 * @param {number} count
 * @returns {Promise<number[]>}
 */
export async function allocateFreePorts(count) {
  /** @type {any[]} */
  const servers = [];
  /** @type {number[]} */
  const ports = [];
  try {
    for (let i = 0; i < count; i++) {
      const srv = net.createServer();
      srv.unref();
      const port = await new Promise((resolve, reject) => {
        srv.once("error", reject);
        srv.listen(0, "127.0.0.1", () => {
          const addr = srv.address();
          resolve(typeof addr === "object" && addr ? addr.port : 0);
        });
      });
      servers.push(srv);
      ports.push(port);
    }
  } finally {
    await Promise.all(
      servers.map(
        (s) =>
          new Promise((resolve) => {
            try {
              s.close(() => resolve(undefined));
            } catch {
              resolve(undefined);
            }
          })
      )
    );
  }
  return ports;
}

/**
 * @param {any} [extraVars]
 * @returns {Record<string, string>}
 */
function parseVarPairs(extraVars = []) {
  /** @type {Record<string, string>} */
  const out = {};
  if (Array.isArray(extraVars)) {
    for (let i = 0; i < extraVars.length; i++) {
      const entry = String(extraVars[i] ?? "");
      if (entry === "--var") {
        const next = String(extraVars[++i] ?? "");
        const colon = next.indexOf(":");
        if (colon > 0) out[next.slice(0, colon)] = next.slice(colon + 1);
        continue;
      }
      const colon = entry.indexOf(":");
      if (colon > 0) {
        out[entry.slice(0, colon)] = entry.slice(colon + 1);
      }
    }
  } else if (extraVars && typeof extraVars === "object") {
    for (const [k, v] of Object.entries(extraVars)) {
      if (v !== undefined && v !== null) out[k] = String(v);
    }
  }
  return out;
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

/**
 * Boots a single BloodWorker Worker (either root `wrangler.toml` or printed `.bw/<svc>/wrangler.jsonc`)
 * inside programmatic Miniflare v5 (`workerd`) on `127.0.0.1` (`port: 0`), falling back to a
 * process-group managed `wrangler dev` subprocess only if `BLOODWORKER_FORCE_WRANGLER_DEV=1`
 * or an unsupported binding requires the Wrangler CLI.
 *
 * @param {{
 *   cwd: string,
 *   configPath?: string,
 *   persistDir?: string,
 *   devMode?: boolean,
 *   extraVars?: string[] | Record<string, string>,
 *   port?: number,
 *   readyPath?: string,
 * }} opts
 */
export async function bootSingleWorker(opts) {
  const cwd = path.resolve(opts.cwd);
  const ownedPersist = !opts.persistDir;
  const persistDir = opts.persistDir
    ? path.resolve(opts.persistDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-mf-single-"));
  fs.mkdirSync(persistDir, { recursive: true });

  const explicitVars = parseVarPairs(opts.extraVars || []);
  const devModeVal =
    explicitVars.BLOODWORKER_DEV_MODE !== undefined
      ? explicitVars.BLOODWORKER_DEV_MODE
      : opts.devMode === false
        ? "false"
        : "true";

  let configFileRel;
  if (opts.configPath) {
    configFileRel = path.resolve(cwd, opts.configPath);
  } else if (fs.existsSync(path.join(cwd, "wrangler.local.jsonc"))) {
    configFileRel = path.join(cwd, "wrangler.local.jsonc");
  } else if (fs.existsSync(path.join(cwd, "wrangler.jsonc"))) {
    configFileRel = path.join(cwd, "wrangler.jsonc");
  } else {
    configFileRel = path.join(cwd, "wrangler.toml");
  }

  const logs = [];

  if (process.env.BLOODWORKER_FORCE_WRANGLER_DEV !== "1") {
    let tmpBundleDir = null;
    /** @type {any} */
    let mf = null;
    try {
      const { Miniflare, NoOpLog } = loadMiniflare();
      tmpBundleDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-single-bundle-"));
      const bundle = bundleWorkerDir(cwd, tmpBundleDir, {
        configFile: configFileRel,
        preferLocalConfig: !opts.configPath,
      });
      const cfg = bundle.wranglerConfig;
      const workerName = cfg.name || "bloodworker-single";
      const sqliteClasses = collectSqliteClasses(cfg);

      /** @type {Record<string, any>} */
      const exportsMap = {};
      /** @type {Record<string, any>} */
      const envMap = {};

      // 1. Plaintext vars from wrangler config + .dev.vars + explicit overrides
      for (const [k, v] of Object.entries(cfg.vars || {})) {
        envMap[k] = { type: "text", value: String(v) };
      }
      const devVarsFile = path.join(path.dirname(configFileRel), ".dev.vars");
      const cwdDevVarsFile = path.join(cwd, ".dev.vars");
      for (const dvPath of [cwdDevVarsFile, devVarsFile]) {
        if (fs.existsSync(dvPath)) {
          const parsedDv = parseDotEnvFile(dvPath);
          for (const [k, v] of Object.entries(parsedDv)) {
            envMap[k] = { type: "text", value: String(v) };
          }
        }
      }
      envMap.BLOODWORKER_DEV_MODE = { type: "text", value: String(devModeVal) };
      for (const [k, v] of Object.entries(explicitVars)) {
        envMap[k] = { type: "text", value: String(v) };
      }

      // 2. Durable Objects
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

      // 6. Queue producers & consumer triggers
      for (const prod of cfg.queues?.producers || []) {
        envMap[prod.binding] = {
          type: "queue",
          name: prod.queue,
        };
      }
      const triggers = [];
      for (const cons of cfg.queues?.consumers || []) {
        /** @type {Record<string, any>} */
        const trigger = { type: "queue", name: cons.queue };
        if (cons.max_batch_size != null) trigger.maxBatchSize = cons.max_batch_size;
        if (cons.max_batch_timeout != null) trigger.maxBatchTimeout = cons.max_batch_timeout;
        if (cons.max_retries != null) trigger.maxRetries = cons.max_retries;
        if (cons.dead_letter_queue) trigger.deadLetterQueue = cons.dead_letter_queue;
        if (cons.retry_delay != null) trigger.retryDelay = cons.retry_delay;
        triggers.push(trigger);
      }

      // 7. Static Assets (`cfg.assets.directory`)
      /** @type {Record<string, any> | undefined} */
      let workerAssets;
      if (cfg.assets && cfg.assets.directory) {
        const absAssetsDir = path.resolve(path.dirname(configFileRel), cfg.assets.directory);
        if (fs.existsSync(absAssetsDir)) {
          const assetBinding = cfg.assets.binding || "ASSETS";
          envMap[assetBinding] = { type: "assets" };
          workerAssets = {
            directory: absAssetsDir,
            binding: assetBinding,
            routerConfig: {
              has_user_worker: true,
              invoke_user_worker_ahead_of_assets: Boolean(cfg.assets.run_worker_first),
            },
          };
        }
      }

      // 8. Secrets Store local text stubs
      for (const ss of cfg.secrets_store_secrets || []) {
        if (ss.binding && !envMap[ss.binding]) {
          envMap[ss.binding] = { type: "text", value: `local-secret-${ss.secret_name || ss.binding}` };
        }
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

      // 10. Cloudflare Images binding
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

      mf = new Miniflare({
        host: "127.0.0.1",
        port: typeof opts.port === "number" && opts.port > 0 ? opts.port : 0,
        resourcePersistencePath: persistDir,
        ...(NoOpLog ? { log: new NoOpLog() } : {}),
        handleStructuredLogs: (entry) => {
          if (entry && entry.message) logs.push(String(entry.message));
        },
        workers: [
          {
            config: {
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
            },
            ...(workerAssets ? { assets: workerAssets } : {}),
          },
        ],
      });

      const readyUrl = await mf.ready;
      fs.rmSync(tmpBundleDir, { recursive: true, force: true });
      tmpBundleDir = null;

      const baseUrl = readyUrl.origin;
      const port = Number(readyUrl.port);
      let disposed = false;

      return {
        baseUrl,
        port,
        persistDir,
        logs,
        mf,
        proc: { exitCode: null },
        async close() {
          if (disposed) return;
          disposed = true;
          try {
            await mf.dispose();
          } finally {
            if (ownedPersist) {
              fs.rmSync(persistDir, { recursive: true, force: true });
            }
          }
        },
      };
    } catch (mfErr) {
      if (mf) {
        await mf.dispose().catch(() => {});
      }
      if (tmpBundleDir) {
        fs.rmSync(tmpBundleDir, { recursive: true, force: true });
      }
      logs.push(`[miniflare-fallback] ${mfErr?.message || String(mfErr)}\n`);
    }
  }

  // Fallback: process-group managed `wrangler dev` subprocess (guaranteed negative-PID cleanup)
  const port = typeof opts.port === "number" && opts.port > 0 ? opts.port : await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const args = [
    "dev",
    "--local",
    "-c",
    configFileRel,
    "--port",
    String(port),
    "--ip",
    "127.0.0.1",
    "--inspector-port",
    "0",
    "--persist-to",
    persistDir,
    "--show-interactive-dev-session=false",
    "--var",
    `BLOODWORKER_DEV_MODE:${devModeVal}`,
  ];
  for (const [k, v] of Object.entries(explicitVars)) {
    if (k === "BLOODWORKER_DEV_MODE") continue;
    args.push("--var", `${k}:${v}`);
  }
  const proc = spawnManagedProcessGroup("wrangler", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout?.on("data", (d) => logs.push(d.toString("utf8")));
  proc.stderr?.on("data", (d) => logs.push(d.toString("utf8")));

  const readyPath = opts.readyPath || "/openapi.json";
  const deadline = Date.now() + 25_000;
  let ready = false;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      await killProcessGroup(proc);
      if (ownedPersist) fs.rmSync(persistDir, { recursive: true, force: true });
      throw new Error(`wrangler dev exited early (${proc.exitCode}):\n${logs.join("")}`);
    }
    try {
      const r = await fetch(`${baseUrl}${readyPath}`);
      if (r.ok || r.status < 500) {
        ready = true;
        break;
      }
    } catch {
      // still starting
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (!ready) {
    await killProcessGroup(proc);
    if (ownedPersist) fs.rmSync(persistDir, { recursive: true, force: true });
    throw new Error(`Timed out waiting for worker at ${baseUrl}${readyPath}:\n${logs.join("")}`);
  }

  return {
    baseUrl,
    port,
    persistDir,
    logs,
    mf: null,
    proc,
    async close() {
      await killProcessGroup(proc);
      if (ownedPersist) {
        fs.rmSync(persistDir, { recursive: true, force: true });
      }
    },
  };
}
