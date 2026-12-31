/**
 * Dynamic Miniflare v5 + in-process esbuild loader (resolved from the installed `wrangler`
 * module tree) for fast zero-daemon local Worker and multi-Worker mesh execution.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

let cachedMiniflare = null;
let cachedEsbuild = null;
let cachedWranglerBin = null;

function createBlockedError(message, details = {}) {
  /** @type {Error & { code?: string }} */
  const err = new Error(`[BLOCKED] ${message}`);
  err.name = "MiniflareBlockedError";
  err.code = "BLOCKED";
  Object.assign(err, details);
  return err;
}

/**
 * Strips `//` line comments and `/* ... *\/` block comments from JSONC while
 * preserving string literals (including `https://...` URLs inside strings).
 */
export function stripJsoncComments(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  let inString = false;
  let escaped = false;

  while (i < n) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }

    if (ch === "/" && i + 1 < n && text[i + 1] === "/") {
      i += 2;
      while (i < n && text[i] !== "\n" && text[i] !== "\r") i++;
      continue;
    }

    if (ch === "/" && i + 1 < n && text[i + 1] === "*") {
      i += 2;
      while (i + 1 < n && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i = Math.min(n, i + 2);
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

export function parseJsoncFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const stripped = stripJsoncComments(raw).replace(/,\s*([}\]])/g, "$1");
  return JSON.parse(stripped);
}

/**
 * Lightweight parser for BloodWorker's checked-in `wrangler.toml` / `wrangler.baseline.toml`
 * (top-level scalars, `[vars]`, `[[durable_objects.bindings]]`, and `[[migrations]]`).
 * Ignores `[env.*]` sections so default local configuration matches `wrangler dev`.
 */
export function parseWranglerTomlFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  /** @type {Record<string, any>} */
  const cfg = {
    vars: {},
    durable_objects: { bindings: [] },
    migrations: [],
  };
  let section = "root";
  /** @type {Record<string, any> | null} */
  let currentItem = null;

  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[[") && trimmed.endsWith("]]")) {
      const name = trimmed.slice(2, -2).trim();
      section = name;
      if (name === "durable_objects.bindings") {
        currentItem = {};
        cfg.durable_objects.bindings.push(currentItem);
      } else if (name === "migrations") {
        currentItem = {};
        cfg.migrations.push(currentItem);
      } else {
        currentItem = null;
      }
      continue;
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      section = trimmed.slice(1, -1).trim();
      currentItem = null;
      continue;
    }
    if (section.startsWith("env.")) continue;

    const eqIdx = trimmed.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const valRaw = trimmed.slice(eqIdx + 1).trim();
    let val = valRaw;
    if (valRaw.startsWith('"') && valRaw.endsWith('"')) {
      val = valRaw.slice(1, -1);
    } else if (valRaw.startsWith("[") && valRaw.endsWith("]")) {
      try {
        val = JSON.parse(valRaw);
      } catch {
        continue;
      }
    } else if (valRaw === "true" || valRaw === "false") {
      val = valRaw === "true";
    }

    if (section === "root") {
      cfg[key] = val;
    } else if (section === "vars") {
      cfg.vars[key] = String(val);
    } else if (currentItem) {
      currentItem[key] = val;
    }
  }
  return cfg;
}

export function parseWranglerConfigFile(filePath) {
  if (filePath.endsWith(".toml")) {
    return parseWranglerTomlFile(filePath);
  }
  return parseJsoncFile(filePath);
}

/**
 * Resolves the active `wrangler` binary path (cached across calls in the same process).
 */
export function resolveWranglerBin() {
  if (process.env.WRANGLER_BIN && fs.existsSync(process.env.WRANGLER_BIN)) {
    return fs.realpathSync(process.env.WRANGLER_BIN);
  }
  if (cachedWranglerBin && fs.existsSync(cachedWranglerBin)) {
    return cachedWranglerBin;
  }
  try {
    const raw = execFileSync("which", ["wrangler"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (!raw) {
      throw new Error("`which wrangler` returned empty output");
    }
    cachedWranglerBin = fs.realpathSync(raw);
    return cachedWranglerBin;
  } catch (cause) {
    throw createBlockedError(
      "Could not locate `wrangler` CLI on PATH (or via WRANGLER_BIN). Install Wrangler v4+ to run local Miniflare mesh scenarios.",
      { cause }
    );
  }
}

/**
 * Dynamically resolves `esbuild` from Wrangler's dependency tree so Worker TypeScript
 * bundles compile in-process (~8-15ms) instead of spawning `wrangler deploy --dry-run` (~1.5s).
 */
export function loadEsbuild() {
  if (cachedEsbuild) return cachedEsbuild;
  const wranglerPath = resolveWranglerBin();
  const wranglerPkgPath = path.resolve(path.dirname(wranglerPath), "..", "package.json");
  const req = createRequire(wranglerPkgPath);
  cachedEsbuild = req("esbuild");
  return cachedEsbuild;
}

/**
 * Dynamically resolves `Miniflare` from Wrangler's own dependency tree so projects
 * do not need a duplicate root `node_modules/miniflare` install.
 * Throws an Error with `code: "BLOCKED"` if Wrangler or Miniflare cannot be loaded.
 */
export function loadMiniflare({ forceReload = false } = {}) {
  if (cachedMiniflare && !forceReload) {
    return cachedMiniflare;
  }

  const wranglerPath = resolveWranglerBin();
  const wranglerPkgPath = path.resolve(path.dirname(wranglerPath), "..", "package.json");
  if (!fs.existsSync(wranglerPkgPath)) {
    throw createBlockedError(
      `Wrangler package.json not found at '${wranglerPkgPath}' (resolved from '${wranglerPath}')`,
      { wranglerPath, wranglerPkgPath }
    );
  }

  let req;
  try {
    req = createRequire(wranglerPkgPath);
  } catch (cause) {
    throw createBlockedError(`Failed to create module resolver from '${wranglerPkgPath}': ${cause.message}`, {
      wranglerPath,
      wranglerPkgPath,
      cause,
    });
  }

  let mfPkgPath;
  let mfMod;
  try {
    mfPkgPath = req.resolve("miniflare/package.json");
    mfMod = req("miniflare");
  } catch (cause) {
    throw createBlockedError(
      `Miniflare could not be resolved from Wrangler's module tree (${wranglerPkgPath}): ${cause.message}`,
      { wranglerPath, wranglerPkgPath, cause }
    );
  }

  if (!mfMod || typeof mfMod.Miniflare !== "function") {
    throw createBlockedError(`Loaded miniflare module from '${mfPkgPath}' does not export a Miniflare constructor`, {
      wranglerPath,
      mfPkgPath,
    });
  }

  const mfPkg = JSON.parse(fs.readFileSync(mfPkgPath, "utf8"));
  cachedMiniflare = {
    Miniflare: mfMod.Miniflare,
    NoOpLog: mfMod.NoOpLog || null,
    Log: mfMod.Log || null,
    LogLevel: mfMod.LogLevel || null,
    version: mfPkg.version || "unknown",
    miniflareDir: path.dirname(mfPkgPath),
    wranglerPath,
    module: mfMod,
  };
  return cachedMiniflare;
}

function classifyBundledModule(relPath) {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".wasm")) return "wasm";
  if (lower.endsWith(".mjs") || lower.endsWith(".js")) return "esm";
  if (lower.endsWith(".cjs")) return "cjs";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".txt") || lower.endsWith(".sql") || lower.endsWith(".html")) return "text";
  if (lower.endsWith(".map")) return "sourcemap";
  return "data";
}

function walkFiles(dir, rootDir = dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const absPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(absPath, rootDir, acc);
    } else if (entry.isFile()) {
      const relPath = path.relative(rootDir, absPath).split(path.sep).join("/");
      acc.push({ absPath, relPath });
    }
  }
  return acc;
}

/**
 * Fast in-process esbuild bundler (~8-15ms) emitting identical `bundleDir` structure
 * (`<mainBase>.js` + externalized `.wasm` modules) to `wrangler deploy --dry-run`.
 */
function tryBundleWithInProcessEsbuild(resolvedOutDir, configPath, wranglerConfig, bundleDir) {
  const mainRel = wranglerConfig.main || "worker.ts";
  const entryAbs = path.resolve(path.dirname(configPath), mainRel);
  if (!fs.existsSync(entryAbs)) {
    const altAbs = path.resolve(resolvedOutDir, mainRel);
    if (!fs.existsSync(altAbs)) return false;
  }
  const actualEntry = fs.existsSync(entryAbs) ? entryAbs : path.resolve(resolvedOutDir, mainRel);
  const esbuild = loadEsbuild();
  const mainBase = path.basename(actualEntry, path.extname(actualEntry));
  const outJsPath = path.join(bundleDir, `${mainBase}.js`);
  /** @type {Map<string, string>} */
  const copiedWasms = new Map();

  esbuild.buildSync({
    entryPoints: [actualEntry],
    outfile: outJsPath,
    bundle: true,
    format: "esm",
    target: "es2022",
    platform: "neutral",
    mainFields: ["workerd", "worker", "module", "main"],
    conditions: ["workerd", "worker", "browser"],
    external: ["cloudflare:*", "node:*"],
    logLevel: "silent",
    plugins: [
      {
        name: "bloodworker-wasm-external",
        setup(build) {
          build.onResolve({ filter: /\.wasm$/ }, (args) => {
            const absWasm = path.resolve(args.resolveDir, args.path);
            let targetName = path.basename(absWasm);
            if (copiedWasms.has(targetName) && copiedWasms.get(targetName) !== absWasm) {
              targetName = `${copiedWasms.size}_${targetName}`;
            }
            if (!copiedWasms.has(targetName) && fs.existsSync(absWasm)) {
              fs.copyFileSync(absWasm, path.join(bundleDir, targetName));
              copiedWasms.set(targetName, absWasm);
            }
            return {
              path: `./${targetName}`,
              external: true,
            };
          });
        },
      },
    ],
  });
  return fs.existsSync(outJsPath);
}

/**
 * Bundles a built BloodWorker output directory (`.bw/<svc>` or root Worker dir)
 * using fast in-process `esbuild` (with automatic `wrangler deploy --dry-run` fallback)
 * and discovers the emitted ESM entry module, all `.wasm` modules, and parsed config.
 *
 * @param {string} outDir - Directory containing `wrangler.jsonc` / `wrangler.toml` and `worker.ts`
 * @param {string} [outSubdir] - Subdirectory inside `outDir` (or absolute path) for bundled artifacts
 * @param {{ configFile?: string, preferLocalConfig?: boolean, forceWranglerCli?: boolean }} [opts]
 */
export function bundleWorkerDir(outDir, outSubdir = ".mesh-bundle", opts = {}) {
  const resolvedOutDir = path.resolve(outDir);
  if (!fs.existsSync(resolvedOutDir) || !fs.statSync(resolvedOutDir).isDirectory()) {
    throw new Error(`Worker output directory does not exist: ${resolvedOutDir}`);
  }

  let configPath = opts.configFile ? path.resolve(resolvedOutDir, opts.configFile) : null;
  if (!configPath) {
    const localCfg = path.join(resolvedOutDir, "wrangler.local.jsonc");
    const defaultCfg = path.join(resolvedOutDir, "wrangler.jsonc");
    const tomlCfg = path.join(resolvedOutDir, "wrangler.toml");
    if (opts.preferLocalConfig && fs.existsSync(localCfg)) {
      configPath = localCfg;
    } else if (fs.existsSync(defaultCfg)) {
      configPath = defaultCfg;
    } else if (fs.existsSync(localCfg)) {
      configPath = localCfg;
    } else if (fs.existsSync(tomlCfg)) {
      configPath = tomlCfg;
    }
  }
  if (!configPath || !fs.existsSync(configPath)) {
    throw new Error(`No wrangler.jsonc or wrangler.toml found in '${resolvedOutDir}'`);
  }

  const wranglerConfig = parseWranglerConfigFile(configPath);
  const bundleDir = path.isAbsolute(outSubdir)
    ? outSubdir
    : path.resolve(resolvedOutDir, outSubdir);

  fs.rmSync(bundleDir, { recursive: true, force: true });
  fs.mkdirSync(bundleDir, { recursive: true });

  let bundledFast = false;
  if (!opts.forceWranglerCli && process.env.BLOODWORKER_FORCE_WRANGLER_BUNDLE !== "1") {
    try {
      bundledFast = tryBundleWithInProcessEsbuild(resolvedOutDir, configPath, wranglerConfig, bundleDir);
    } catch {
      bundledFast = false;
    }
  }

  if (!bundledFast) {
    const wranglerBin = resolveWranglerBin();
    try {
      execFileSync(
        wranglerBin,
        ["deploy", "-c", configPath, "--dry-run", "--outdir", bundleDir],
        {
          cwd: resolvedOutDir,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            WRANGLER_SEND_METRICS: "false",
            CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN || "",
          },
        }
      );
    } catch (err) {
      const stderr = err?.stderr ? String(err.stderr).trim() : "";
      const stdout = err?.stdout ? String(err.stdout).trim() : "";
      throw new Error(
        `wrangler deploy --dry-run failed for '${configPath}': ${stderr || stdout || err.message}`
      );
    }
  }

  const emitted = walkFiles(bundleDir).sort((a, b) => a.relPath.localeCompare(b.relPath));
  const jsFiles = emitted.filter((f) => /\.(?:m?js)$/.test(f.relPath));
  if (jsFiles.length === 0) {
    throw new Error(`Wrangler bundle in '${bundleDir}' emitted no JS/MJS entry file`);
  }

  const mainBase = wranglerConfig.main
    ? path.basename(wranglerConfig.main, path.extname(wranglerConfig.main))
    : "worker";
  const entryFile =
    jsFiles.find((f) => path.basename(f.relPath, path.extname(f.relPath)) === mainBase) ||
    jsFiles.find((f) => f.relPath === "worker.js" || f.relPath === "index.js") ||
    jsFiles[0];

  const wasmModules = [];
  const manifestModules = {};

  for (const file of emitted) {
    const type = classifyBundledModule(file.relPath);
    if (type === "sourcemap") continue;
    if (type === "wasm" || type === "data") {
      const bytes = new Uint8Array(fs.readFileSync(file.absPath));
      manifestModules[file.relPath] = { type, contents: bytes };
      if (type === "wasm") {
        wasmModules.push({
          name: path.basename(file.relPath),
          relPath: file.relPath,
          absPath: file.absPath,
          byteLength: bytes.byteLength,
          bytes,
        });
      }
    } else {
      const text = fs.readFileSync(file.absPath, "utf8");
      manifestModules[file.relPath] = { type, contents: text };
    }
  }

  return {
    name: wranglerConfig.name || path.basename(resolvedOutDir),
    outDir: resolvedOutDir,
    configPath,
    bundleDir,
    entryPath: entryFile.absPath,
    mainModule: entryFile.relPath,
    wasmModules,
    manifestModules,
    wranglerConfig,
  };
}
