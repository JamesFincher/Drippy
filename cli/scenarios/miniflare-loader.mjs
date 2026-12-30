/**
 * Dynamic Miniflare v5 loader (resolved from the installed `wrangler` module tree)
 * and Wrangler dry-run Worker bundler for multi-worker local mesh scenarios.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

let cachedMiniflare = null;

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
 * Resolves the active `wrangler` binary path.
 */
export function resolveWranglerBin() {
  if (process.env.WRANGLER_BIN && fs.existsSync(process.env.WRANGLER_BIN)) {
    return fs.realpathSync(process.env.WRANGLER_BIN);
  }
  try {
    const raw = execFileSync("which", ["wrangler"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
    if (!raw) {
      throw new Error("`which wrangler` returned empty output");
    }
    return fs.realpathSync(raw);
  } catch (cause) {
    throw createBlockedError(
      "Could not locate `wrangler` CLI on PATH (or via WRANGLER_BIN). Install Wrangler v4+ to run local Miniflare mesh scenarios.",
      { cause }
    );
  }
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
 * Bundles a built BloodWorker output directory (`.drippy/<svc>`) using
 * `wrangler deploy -c <cfg> --dry-run --outdir <bundleDir>` and discovers
 * the emitted ESM entry module, all `.wasm` modules, and parsed `wrangler.jsonc`.
 *
 * @param {string} outDir - Directory containing `wrangler.jsonc` and `worker.ts`
 * @param {string} [outSubdir] - Subdirectory inside `outDir` (or absolute path) for bundled artifacts
 * @param {{ configFile?: string, preferLocalConfig?: boolean }} [opts]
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
    if (opts.preferLocalConfig && fs.existsSync(localCfg)) {
      configPath = localCfg;
    } else if (fs.existsSync(defaultCfg)) {
      configPath = defaultCfg;
    } else if (fs.existsSync(localCfg)) {
      configPath = localCfg;
    }
  }
  if (!configPath || !fs.existsSync(configPath)) {
    throw new Error(`No wrangler.jsonc found in '${resolvedOutDir}'`);
  }

  const wranglerConfig = parseJsoncFile(configPath);
  const bundleDir = path.isAbsolute(outSubdir)
    ? outSubdir
    : path.resolve(resolvedOutDir, outSubdir);

  fs.rmSync(bundleDir, { recursive: true, force: true });
  fs.mkdirSync(bundleDir, { recursive: true });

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

  const emitted = walkFiles(bundleDir).sort((a, b) => a.relPath.localeCompare(b.relPath));
  const jsFiles = emitted.filter((f) => /\.(?:m?js)$/.test(f.relPath));
  if (jsFiles.length === 0) {
    throw new Error(`Wrangler bundle in '${bundleDir}' emitted no JS/MJS entry file`);
  }

  // Prefer worker.js / index.js / matching main basename, else first emitted JS file.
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
