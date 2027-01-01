/**
 * Hermetic toolchain discovery, environment bootstrap, package cache preflight,
 * and `bloodworker doctor [--json] [--fix] [--smoke]` diagnostics.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import { detectCfCli } from "./cf-driver.mjs";
import { generatePackageLockBlood } from "./codegen-blood.mjs";
import { detectContainerRuntime } from "./docker-runner.mjs";
import { BLOOD_VERSION, BLOODWORKER_VERSION } from "./version.mjs";

const LLVM_VERSION_SUFFIXES = ["23", "22", "21", "20", "19", "18", "17", "16"];
const IS_WIN = process.platform === "win32";

export function isExecutableFile(filePath) {
  if (!filePath || typeof filePath !== "string") return false;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isExistingDir(dirPath) {
  if (!dirPath || typeof dirPath !== "string") return false;
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function binaryNames(baseName) {
  return IS_WIN ? [`${baseName}.exe`, baseName] : [baseName];
}

export function getHermeticToolchainDir(env = process.env) {
  const override = typeof env.BLOODWORKER_TOOLCHAIN_DIR === "string" ? env.BLOODWORKER_TOOLCHAIN_DIR.trim() : "";
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".bloodworker", "toolchain", `v${BLOOD_VERSION}`);
}

function findFirstExecutable(candidates) {
  for (const c of candidates) {
    if (isExecutableFile(c)) return c;
  }
  return undefined;
}

/**
 * Zero-`.zshrc` hermetic toolchain env injection.
 * Inspects `~/.bloodworker/toolchain/v0.0.30/` (or `BLOODWORKER_TOOLCHAIN_DIR`) and injects
 * `BLOOD_BIN`, `BLOOD_CC`, `BLOOD_WASM_LD`, `BLOOD_STD_STORE`, and `PATH` entries only when
 * the bundled artifacts exist and the caller has not explicitly overridden those variables.
 */
export function injectHermeticToolchainEnv(env = process.env) {
  const toolchainDir = getHermeticToolchainDir(env);
  if (!isExistingDir(toolchainDir)) {
    return { injected: false, toolchainDir, applied: {} };
  }

  const applied = {};
  const binDir = path.join(toolchainDir, "bin");
  const llvmBinDir = path.join(toolchainDir, "llvm", "bin");
  const stdStoreDir = path.join(toolchainDir, "std-store");

  if (!env.BLOOD_BIN || !String(env.BLOOD_BIN).trim()) {
    const bloodCandidates = [
      ...binaryNames("blood").map((n) => path.join(binDir, n)),
      ...binaryNames("blood").map((n) => path.join(toolchainDir, n)),
    ];
    const foundBlood = findFirstExecutable(bloodCandidates);
    if (foundBlood) {
      env.BLOOD_BIN = foundBlood;
      applied.BLOOD_BIN = foundBlood;
    }
  }

  if (!env.BLOOD_CC || !String(env.BLOOD_CC).trim()) {
    const clangCandidates = binaryNames("clang").map((n) => path.join(llvmBinDir, n));
    const foundClang = findFirstExecutable(clangCandidates);
    if (foundClang) {
      env.BLOOD_CC = foundClang;
      applied.BLOOD_CC = foundClang;
    }
  }

  if (!env.BLOOD_WASM_LD || !String(env.BLOOD_WASM_LD).trim()) {
    const wasmLdCandidates = binaryNames("wasm-ld").map((n) => path.join(llvmBinDir, n));
    const foundWasmLd = findFirstExecutable(wasmLdCandidates);
    if (foundWasmLd) {
      env.BLOOD_WASM_LD = foundWasmLd;
      applied.BLOOD_WASM_LD = foundWasmLd;
    }
  }

  if (!env.BLOOD_STD_STORE || !String(env.BLOOD_STD_STORE).trim()) {
    if (fs.existsSync(stdStoreDir)) {
      env.BLOOD_STD_STORE = stdStoreDir;
      applied.BLOOD_STD_STORE = stdStoreDir;
    }
  }

  const dirsToPrepend = [binDir, llvmBinDir].filter((d) => isExistingDir(d));
  if (dirsToPrepend.length > 0) {
    const currentParts = (env.PATH || "").split(path.delimiter).filter(Boolean);
    const remaining = currentParts.filter((p) => !dirsToPrepend.includes(p));
    const nextPath = [...dirsToPrepend, ...remaining].join(path.delimiter);
    if (nextPath !== env.PATH) {
      env.PATH = nextPath;
      applied.PATH = dirsToPrepend;
    }
  }

  return {
    injected: Object.keys(applied).length > 0,
    toolchainDir,
    applied,
  };
}

/**
 * Resolves the Blood compiler executable (`BLOOD_BIN`, PATH, hermetic toolchain, `~/.blood/bin`,
 * `~/.local/bin`, `/usr/local/bin`), including Windows `.exe` fallback.
 */
export function resolveBloodBin(env = process.env) {
  const envBin = typeof env.BLOOD_BIN === "string" ? env.BLOOD_BIN.trim() : "";
  if (envBin) {
    if (isExecutableFile(envBin)) return envBin;
    if (IS_WIN && !envBin.toLowerCase().endsWith(".exe") && isExecutableFile(`${envBin}.exe`)) {
      return `${envBin}.exe`;
    }
    throw new Error(`BLOOD_BIN="${envBin}" is not an executable file`);
  }

  const names = binaryNames("blood");
  const pathEnv = env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  const homeDir = os.homedir();
  const toolchainDir = getHermeticToolchainDir(env);
  const dirs = [
    path.join(toolchainDir, "bin"),
    toolchainDir,
    path.join(homeDir, ".blood", "bin"),
    path.join(homeDir, ".local", "bin"),
    "/usr/local/bin",
  ];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  return IS_WIN ? "blood.exe" : "blood";
}

function scanVersionedBinariesInDir(dir, prefix) {
  if (!isExistingDir(dir)) return [];
  try {
    const entries = fs.readdirSync(dir);
    const re = new RegExp(`^${prefix}-(\\d+)(?:\\.exe)?$`, "i");
    return entries
      .map((name) => {
        const m = re.exec(name);
        return m ? { name, ver: Number.parseInt(m[1], 10) } : null;
      })
      .filter(Boolean)
      .sort((a, b) => b.ver - a.ver)
      .map((item) => path.join(dir, item.name));
  } catch {
    return [];
  }
}

function scanHomebrewVersionedLlvm(baseOptDir, binaryName) {
  if (!isExistingDir(baseOptDir)) return [];
  try {
    const entries = fs.readdirSync(baseOptDir);
    const matches = [];
    for (const name of entries) {
      const m = /^(?:lld|llvm)@(\d+)$/.exec(name);
      if (m) {
        matches.push({
          ver: Number.parseInt(m[1], 10),
          priority: name.startsWith("lld@") ? 1 : 0,
          candidate: path.join(baseOptDir, name, "bin", binaryName),
        });
      }
    }
    matches.sort((a, b) => b.ver - a.ver || b.priority - a.priority);
    return matches.map((m) => m.candidate);
  } catch {
    return [];
  }
}

/**
 * Resolves `wasm-ld` across `BLOOD_WASM_LD`, hermetic toolchain, `PATH` (including versioned
 * `wasm-ld-23`..`wasm-ld-16`), Homebrew (`lld` / `llvm`), and `/usr/bin/wasm-ld*`.
 */
export function findWasmLd(env = process.env) {
  const envLd = typeof env.BLOOD_WASM_LD === "string" ? env.BLOOD_WASM_LD.trim() : "";
  if (envLd) {
    if (isExecutableFile(envLd)) return envLd;
    if (IS_WIN && !envLd.toLowerCase().endsWith(".exe") && isExecutableFile(`${envLd}.exe`)) {
      return `${envLd}.exe`;
    }
  }

  const toolchainDir = getHermeticToolchainDir(env);
  const hermeticFound = findFirstExecutable(
    binaryNames("wasm-ld").map((n) => path.join(toolchainDir, "llvm", "bin", n))
  );
  if (hermeticFound) return hermeticFound;

  const pathNames = [
    ...binaryNames("wasm-ld"),
    ...LLVM_VERSION_SUFFIXES.flatMap((v) => binaryNames(`wasm-ld-${v}`)),
  ];
  const pathEnv = env.PATH || "";
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of pathNames) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  const knownCandidates = [
    "/opt/homebrew/opt/lld/bin/wasm-ld",
    "/opt/homebrew/opt/llvm/bin/wasm-ld",
    "/opt/homebrew/bin/wasm-ld",
    ...scanHomebrewVersionedLlvm("/opt/homebrew/opt", "wasm-ld"),
    "/usr/local/opt/lld/bin/wasm-ld",
    "/usr/local/opt/llvm/bin/wasm-ld",
    "/usr/local/bin/wasm-ld",
    ...scanHomebrewVersionedLlvm("/usr/local/opt", "wasm-ld"),
    "/usr/bin/wasm-ld",
    ...LLVM_VERSION_SUFFIXES.map((v) => `/usr/bin/wasm-ld-${v}`),
    ...scanVersionedBinariesInDir("/usr/bin", "wasm-ld"),
  ];
  return findFirstExecutable(knownCandidates);
}

export function findClang(env = process.env) {
  const envCc = typeof env.BLOOD_CC === "string" ? env.BLOOD_CC.trim() : "";
  if (envCc) {
    if (isExecutableFile(envCc)) return envCc;
    if (IS_WIN && !envCc.toLowerCase().endsWith(".exe") && isExecutableFile(`${envCc}.exe`)) {
      return `${envCc}.exe`;
    }
    return envCc;
  }

  const toolchainDir = getHermeticToolchainDir(env);
  const hermeticFound = findFirstExecutable(
    binaryNames("clang").map((n) => path.join(toolchainDir, "llvm", "bin", n))
  );
  if (hermeticFound) return hermeticFound;

  const pathNames = [
    ...binaryNames("clang"),
    ...LLVM_VERSION_SUFFIXES.flatMap((v) => binaryNames(`clang-${v}`)),
  ];
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of pathNames) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }

  const knownCandidates = [
    "/opt/homebrew/opt/llvm/bin/clang",
    "/usr/local/opt/llvm/bin/clang",
    "/usr/bin/clang",
    ...LLVM_VERSION_SUFFIXES.map((v) => `/usr/bin/clang-${v}`),
    ...scanVersionedBinariesInDir("/usr/bin", "clang"),
  ];
  return findFirstExecutable(knownCandidates);
}

export function getVerifyLockedHash() {
  const lockText = generatePackageLockBlood();
  const m = /hash:\s*"blake3:([0-9a-f]+)"/i.exec(lockText);
  return m ? m[1] : null;
}

export function getBloodCacheDirs(env = process.env) {
  const dirs = [];
  const explicitCache = typeof env.BLOOD_CACHE_DIR === "string" ? env.BLOOD_CACHE_DIR.trim() : "";
  if (explicitCache) {
    dirs.push(explicitCache);
  }
  const xdg = typeof env.XDG_CACHE_HOME === "string" ? env.XDG_CACHE_HOME.trim() : "";
  if (xdg) {
    const xdgBlood = path.join(xdg, "blood");
    if (!dirs.includes(xdgBlood)) dirs.push(xdgBlood);
  }
  const homeCache = path.join(os.homedir(), ".cache", "blood");
  if (!dirs.includes(homeCache)) dirs.push(homeCache);
  if (IS_WIN && env.LOCALAPPDATA) {
    const winCache = path.join(env.LOCALAPPDATA, "blood");
    if (!dirs.includes(winCache)) dirs.push(winCache);
  }
  return dirs;
}

export function isBloodVerifyPackageCached(env = process.env) {
  const hash = getVerifyLockedHash();
  const cacheDirs = getBloodCacheDirs(env);
  const primaryCacheDir = cacheDirs[0];
  for (const cacheDir of cacheDirs) {
    if (hash) {
      const exactPkg = path.join(cacheDir, "v1", "pkgs", hash, "package.blood");
      if (fs.existsSync(exactPkg)) {
        return {
          cached: true,
          cacheDir,
          pkgPath: path.dirname(exactPkg),
          hash,
        };
      }
    }
  }
  return {
    cached: false,
    cacheDir: primaryCacheDir,
    pkgPath: hash ? path.join(primaryCacheDir, "v1", "pkgs", hash) : null,
    hash,
  };
}

/**
 * Ensures Blood's official `verify` package (pinned in generated `package.lock`) is present in
 * `~/.cache/blood` (or `XDG_CACHE_HOME/blood`), auto-running `blood pkg fetch` on cache miss.
 */
export function ensureBloodVerifyPackageCached(opts = {}) {
  const env = opts.env || process.env;
  const before = isBloodVerifyPackageCached(env);
  if (before.cached || opts.autoFetch === false) {
    return { ...before, fetched: false };
  }

  const bloodBin = opts.bloodBin || resolveBloodBin(env);
  let fetchDir = opts.bloodPkgDir || null;
  let tempDir = null;

  try {
    if (
      !fetchDir ||
      !fs.existsSync(path.join(fetchDir, "package.blood")) ||
      !fs.existsSync(path.join(fetchDir, "package.lock"))
    ) {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-pkg-fetch-"));
      fs.writeFileSync(
        path.join(tempDir, "package.blood"),
        `Package {\n    name: "bw_fetch"\n    version: "0.0.1"\n    entry: "bw_fetch.main"\n    test_deps: [Dep { name: "verify", source: .Blood }]\n}\n`
      );
      fs.writeFileSync(path.join(tempDir, "package.lock"), generatePackageLockBlood());
      fs.writeFileSync(path.join(tempDir, "main.blood"), "namespace bw_fetch\npub fn main() -> i32 { 0 }\n");
      fetchDir = tempDir;
    }

    const res = spawnSync(bloodBin, ["pkg", "fetch"], {
      cwd: fetchDir,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: opts.timeoutMs || 120_000,
    });

    const combined = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
    if (res.error || res.status !== 0) {
      const errDetail = res.error ? res.error.message : combined || `exited with status ${res.status}`;
      const hints = [];
      if (/git/i.test(errDetail) && /(not found|enoent|no such file|could not start)/i.test(errDetail)) {
        hints.push("Install 'git' so Blood can fetch the pinned official 'verify' package.");
      } else if (/(could not resolve|failed to connect|network|offline|timed out|unable to access|ssl|tls)/i.test(errDetail)) {
        hints.push(
          "You appear to be offline or behind a firewall blocking github.com/anomalyco/blood.git. " +
            "Connect to the internet once to populate ~/.cache/blood/v1/pkgs, or run with '--docker' to use the pre-warmed image."
        );
      } else {
        hints.push(
          "Ensure 'git' and internet access are available and retry 'bloodworker doctor --fix' " +
            "(or run 'blood pkg fetch' inside .bw/<service>/blood-pkg/), or use '--docker'."
        );
      }
      throw new Error(
        `[BLOOD_PKG_FETCH_FAILED] Failed to fetch Blood official 'verify' dependency via '${bloodBin} pkg fetch': ${errDetail}\n  Hint: ${hints.join(" ")}`
      );
    }

    const after = isBloodVerifyPackageCached(env);
    return {
      ...after,
      fetched: true,
      output: combined,
    };
  } finally {
    if (tempDir) {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup
      }
    }
  }
}

function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!m) return null;
  return {
    raw: `${m[1]}.${m[2]}.${m[3]}`,
    major: Number.parseInt(m[1], 10),
    minor: Number.parseInt(m[2], 10),
    patch: Number.parseInt(m[3], 10),
  };
}

function semverGte(a, b) {
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  return a.patch >= b.patch;
}

function runQuick(bin, args, env, opts = {}) {
  const started = Date.now();
  try {
    const res = spawnSync(bin, args, {
      cwd: opts.cwd,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: opts.timeoutMs || 15_000,
    });
    return {
      ok: !res.error && res.status === 0,
      status: res.status,
      stdout: res.stdout || "",
      stderr: res.stderr || "",
      error: res.error ? res.error.message : null,
      latencyMs: Date.now() - started,
    };
  } catch (err) {
    return {
      ok: false,
      status: null,
      stdout: "",
      stderr: "",
      error: err.message,
      latencyMs: Date.now() - started,
    };
  }
}

function clangInstallHint({ needWasm32 = false } = {}) {
  if (process.platform === "darwin") {
    if (needWasm32) {
      return 'brew install llvm lld && export BLOOD_CC="$(brew --prefix llvm)/bin/clang" BLOOD_WASM_LD="$(brew --prefix lld)/bin/wasm-ld"';
    }
    return "xcode-select --install (or `brew install llvm lld` if LLVM clang is needed)";
  }
  if (process.platform === "linux") return "sudo apt-get update && sudo apt-get install -y clang lld";
  return "winget install LLVM.LLVM";
}

function wasmLdInstallHint() {
  if (process.platform === "darwin") return "brew install lld";
  if (process.platform === "linux") return "sudo apt-get update && sudo apt-get install -y lld";
  return "winget install LLVM.LLVM";
}

function findBinaryOnPath(baseNames, env = process.env, extraDirs = []) {
  const names = baseNames.flatMap((n) => binaryNames(n));
  const seen = new Set();
  const dirs = [...(env.PATH || "").split(path.delimiter), ...extraDirs].filter(Boolean);
  for (const dir of dirs) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

export function resolveMiniflareFromWrangler(wranglerBin, cwd = process.cwd()) {
  const anchors = [];
  const pushAnchor = (candidate) => {
    if (!candidate) return;
    const resolved = path.resolve(candidate);
    if (!anchors.includes(resolved) && fs.existsSync(resolved)) {
      anchors.push(resolved);
    }
  };

  if (wranglerBin) {
    try {
      const real = fs.realpathSync(wranglerBin);
      pushAnchor(path.resolve(path.dirname(real), "../package.json"));
      pushAnchor(path.resolve(path.dirname(real), "../../package.json"));
    } catch {
      // fall through to non-realpath candidates
    }
    pushAnchor(path.resolve(path.dirname(wranglerBin), "../package.json"));
    pushAnchor(path.resolve(path.dirname(wranglerBin), "../lib/node_modules/wrangler/package.json"));
  }
  pushAnchor(path.join(cwd, "node_modules", "wrangler", "package.json"));
  pushAnchor(path.join(cwd, "package.json"));

  let lastError = null;
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      const mfPkgPath = req.resolve("miniflare/package.json");
      const mfPkg = JSON.parse(fs.readFileSync(mfPkgPath, "utf8"));
      const mfVersion = typeof mfPkg.version === "string" ? mfPkg.version : null;

      let workerdAvailable = false;
      let workerdVersion = null;
      let workerdPath = null;
      let workerdCompatibilityDate = null;

      try {
        const mfReq = createRequire(mfPkgPath);
        try {
          const wdPkgPath = mfReq.resolve("workerd/package.json");
          const wdPkg = JSON.parse(fs.readFileSync(wdPkgPath, "utf8"));
          if (typeof wdPkg.version === "string") workerdVersion = wdPkg.version;
        } catch {
          // workerd package.json optional if workerd module exports version
        }
        const wdMod = mfReq("workerd");
        const binCandidate = typeof wdMod === "string" ? wdMod : wdMod?.default;
        if (typeof binCandidate === "string" && binCandidate.length > 0) {
          workerdPath = binCandidate;
          workerdAvailable = isExecutableFile(binCandidate);
        }
        if (!workerdVersion && typeof wdMod?.version === "string") {
          workerdVersion = wdMod.version;
        }
        if (typeof wdMod?.compatibilityDate === "string") {
          workerdCompatibilityDate = wdMod.compatibilityDate;
        }
      } catch {
        workerdAvailable = false;
      }

      return {
        available: true,
        version: mfVersion,
        path: path.dirname(mfPkgPath),
        packageJsonPath: mfPkgPath,
        resolvedFrom: anchor,
        workerdAvailable,
        workerdVersion,
        workerdPath,
        workerdCompatibilityDate,
        error: null,
      };
    } catch (err) {
      lastError = err?.message || String(err);
    }
  }

  return {
    available: false,
    version: null,
    path: null,
    packageJsonPath: null,
    resolvedFrom: anchors[0] || null,
    workerdAvailable: false,
    workerdVersion: null,
    workerdPath: null,
    workerdCompatibilityDate: null,
    error: lastError,
  };
}

export function computeToolchainDigest(versions = {}) {
  const canonical = {
    blood: versions.blood ?? null,
    clang: versions.clang ?? null,
    miniflare: versions.miniflare ?? null,
    node: versions.node ?? null,
    python3: versions.python3 ?? null,
    wasmLd: versions.wasmLd ?? null,
    wrangler: versions.wrangler ?? null,
  };
  return crypto.createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function findWranglerBin(cwd, env) {
  const names = IS_WIN ? ["wrangler.cmd", "wrangler.exe", "wrangler"] : ["wrangler"];
  const localDir = path.join(cwd, "node_modules", ".bin");
  for (const name of names) {
    const localCandidate = path.join(localDir, name);
    if (isExecutableFile(localCandidate)) return { bin: localCandidate, scope: "local" };
  }
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return { bin: candidate, scope: "global" };
    }
  }
  return null;
}

function runSmokeProbe({ bloodBin, wasmLdPath, wasmLdOk, env }) {
  const started = Date.now();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-doctor-smoke-"));
  const probeEnv = { ...env };
  if (wasmLdPath) probeEnv.BLOOD_WASM_LD = wasmLdPath;

  try {
    fs.writeFileSync(
      path.join(tmpDir, "package.blood"),
      `Package {\n    name: "bw_smoke"\n    version: "0.0.1"\n    entry: "bw_smoke.main"\n    ffi: Ffi {\n        symbols: ["bw_ping"]\n    }\n}\n`
    );
    fs.writeFileSync(
      path.join(tmpDir, "main.blood"),
      `namespace bw_smoke\n\n@export("bw_ping")\npub fn bw_ping() -> i32 { 42 }\npub fn main() -> i32 { 0 }\ntest "smoke_ping" { assert(bw_ping() == 42) }\n`
    );

    if (wasmLdOk) {
      const wasmPath = path.join(tmpDir, "smoke.wasm");
      const buildRes = runQuick(
        bloodBin,
        [
          "build",
          "bw_smoke",
          "--target",
          "wasm32-unknown-unknown",
          "--emit",
          "cdylib",
          "--opt",
          "0",
          "--lto",
          "thin",
          "-o",
          wasmPath,
        ],
        probeEnv,
        { cwd: tmpDir, timeoutMs: 60_000 }
      );
      if (!buildRes.ok || !fs.existsSync(wasmPath)) {
        const errSnippet = (buildRes.stderr || buildRes.stdout || buildRes.error || "").trim().slice(0, 400);
        const needsLlvmClang = /wasm32|WebAssembly backend|could not start.*clang|Clang 16\+/i.test(errSnippet);
        return {
          name: "smoke",
          status: "fail",
          ok: false,
          mode: "wasm",
          latencyMs: Date.now() - started,
          detail: `WASM smoke compile failed: ${errSnippet}`,
          fix: needsLlvmClang
            ? clangInstallHint({ needWasm32: true })
            : `${wasmLdInstallHint()} (or reinstall via: curl -fsSL https://bloodworker.dev/install.sh | sh)`,
        };
      }
      const wasmBytes = fs.readFileSync(wasmPath);
      const instance = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes));
      const pingResult = typeof instance.exports.bw_ping === "function" ? instance.exports.bw_ping() : null;
      if (pingResult !== 42) {
        return {
          name: "smoke",
          status: "fail",
          ok: false,
          mode: "wasm",
          latencyMs: Date.now() - started,
          wasmBytes: wasmBytes.length,
          detail: `Compiled WASM smoke export bw_ping() returned ${String(pingResult)} (expected 42)`,
          fix: "curl -fsSL https://bloodworker.dev/install.sh | sh",
        };
      }
      return {
        name: "smoke",
        status: "pass",
        ok: true,
        mode: "wasm",
        latencyMs: Date.now() - started,
        wasmBytes: wasmBytes.length,
        detail: `Compiled and executed Blood WASM probe (${wasmBytes.length} B, bw_ping()=42) in ${Date.now() - started}ms`,
      };
    }

    // Fallback when wasm-ld is missing: verify `blood --json check` + `blood test --engine vm`
    const checkRes = runQuick(bloodBin, ["--json", "check"], probeEnv, { cwd: tmpDir, timeoutMs: 30_000 });
    let checkOk = false;
    if (checkRes.ok) {
      try {
        checkOk = Boolean(JSON.parse(checkRes.stdout).ok);
      } catch {
        checkOk = false;
      }
    }
    const vmRes = runQuick(bloodBin, ["test", "--engine", "vm"], probeEnv, { cwd: tmpDir, timeoutMs: 30_000 });
    const vmPassed = /passed=1\s+failed=0/.test(vmRes.stdout);
    const ok = checkOk && vmRes.ok && vmPassed;
    return {
      name: "smoke",
      status: ok ? "pass" : "fail",
      ok,
      mode: "vm",
      latencyMs: Date.now() - started,
      detail: ok
        ? `Blood check + VM test probe passed in ${Date.now() - started}ms (WASM build skipped: missing wasm-ld)`
        : `Blood check/VM probe failed: ${(vmRes.stderr || checkRes.stderr || vmRes.stdout || checkRes.stdout || "").trim().slice(0, 400)}`,
      ...(ok ? {} : { fix: "curl -fsSL https://bloodworker.dev/install.sh | sh" }),
    };
  } catch (err) {
    return {
      name: "smoke",
      status: "fail",
      ok: false,
      mode: wasmLdOk ? "wasm" : "vm",
      latencyMs: Date.now() - started,
      detail: `Smoke probe threw: ${err.message}`,
      fix: "curl -fsSL https://bloodworker.dev/install.sh | sh",
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  }
}

/**
 * Runs BloodWorker environment & toolchain diagnostics.
 */
export function runDoctor({ json: _json = false, fix = false, smoke = false, cwd = process.cwd(), env = process.env } = {}) {
  const effectiveEnv = { ...env };
  const hermetic = injectHermeticToolchainEnv(effectiveEnv);
  const checks = [];
  const fixes = [];

  // 1. Node.js
  const nodeVersion = process.versions.node;
  const nodeSemver = parseSemver(nodeVersion);
  const nodeMeetsMin = semverGte(nodeSemver, { major: 20, minor: 0, patch: 0 });
  const nodeMeetsRec = semverGte(nodeSemver, { major: 22, minor: 5, patch: 0 });
  const nodeSqliteAvailable = nodeMeetsRec && isBuiltin("node:sqlite");
  checks.push({
    name: "node",
    status: !nodeMeetsMin ? "fail" : nodeSqliteAvailable ? "pass" : "warn",
    ok: nodeMeetsMin,
    version: nodeVersion,
    path: process.execPath,
    sqliteSupported: nodeSqliteAvailable,
    nodeSqlite: nodeSqliteAvailable,
    detail: !nodeMeetsMin
      ? `Node.js ${nodeVersion} is below minimum required 20.0.0`
      : nodeSqliteAvailable
        ? `Node.js v${nodeVersion} (node:sqlite supported)`
        : `Node.js v${nodeVersion} (>= 20.0.0 ok; >= 22.5.0 recommended for node:sqlite)`,
    ...(!nodeSqliteAvailable ? { fix: "Install Node.js >= 22.5.0 (https://nodejs.org or `mise use node@22`)" } : {}),
  });

  // 2. Blood compiler
  let bloodBin = null;
  let bloodOk = false;
  let bloodDetectedVersion = null;
  try {
    bloodBin = resolveBloodBin(effectiveEnv);
    const bloodRes = runQuick(bloodBin, ["--version"], effectiveEnv);
    const rawVer = (bloodRes.stdout || bloodRes.stderr || "").trim();
    const parsedVer = parseSemver(rawVer);
    bloodDetectedVersion = parsedVer ? parsedVer.raw : null;
    if (bloodRes.ok && bloodDetectedVersion) {
      bloodOk = true;
      let versionMatch = bloodDetectedVersion === BLOOD_VERSION;
      let effectiveRawVer = rawVer;

      // Auto-repair Blood toolchain version drift on `bloodworker doctor --fix`
      if (fix && !versionMatch) {
        if (IS_WIN) {
          fixes.push({
            check: "blood",
            action: "install.ps1 (Windows toolchain install/default unsupported by Blood CLI)",
            ok: false,
            detail: `Blood 0.0.30 does not support 'blood toolchain install/default' on Windows; reinstall Blood ${BLOOD_VERSION} via install.ps1`,
          });
        } else {
          const installRes = runQuick(bloodBin, ["toolchain", "install", BLOOD_VERSION], effectiveEnv, {
            timeoutMs: 180_000,
          });
          let defaultRes = null;
          if (installRes.ok) {
            defaultRes = runQuick(bloodBin, ["toolchain", "default", BLOOD_VERSION], effectiveEnv, {
              timeoutMs: 30_000,
            });
          }
          // Re-probe in os.tmpdir() with BLOOD_TOOLCHAIN cleared so a local manifest pin doesn't mask a successful global pin
          const recheckEnv = { ...effectiveEnv };
          delete recheckEnv.BLOOD_TOOLCHAIN;
          const recheck = runQuick(bloodBin, ["--version"], recheckEnv, { cwd: os.tmpdir() });
          const reRaw = (recheck.stdout || recheck.stderr || "").trim();
          const reParsed = parseSemver(reRaw);
          if (recheck.ok && reParsed) {
            bloodDetectedVersion = reParsed.raw;
            effectiveRawVer = reRaw;
            versionMatch = bloodDetectedVersion === BLOOD_VERSION;
          }
          const repaired = Boolean(installRes.ok && defaultRes?.ok && versionMatch);
          fixes.push({
            check: "blood",
            action: `${bloodBin} toolchain install ${BLOOD_VERSION} && ${bloodBin} toolchain default ${BLOOD_VERSION}`,
            ok: repaired,
            detail: repaired
              ? `Pinned Blood toolchain to ${BLOOD_VERSION}`
              : (defaultRes?.stderr || installRes.stderr || defaultRes?.stdout || installRes.stdout || installRes.error || "Failed to pin Blood toolchain").trim().slice(0, 400),
          });
        }
      }

      // Optional on-demand update check during `--fix` when online and not in CI
      let updateInfo = null;
      if (fix && effectiveEnv.BLOOD_OFFLINE !== "1" && effectiveEnv.BLOODWORKER_OFFLINE !== "1" && !effectiveEnv.CI) {
        const updRes = runQuick(bloodBin, ["update", "--check", "--json"], effectiveEnv, { timeoutMs: 4_000 });
        if (updRes.status === 0 || updRes.status === 1) {
          updateInfo = {
            updateAvailable: updRes.status === 1,
            raw: (updRes.stdout || updRes.stderr || "").trim().slice(0, 240),
          };
        }
      }

      checks.push({
        name: "blood",
        status: versionMatch ? "pass" : "warn",
        ok: true,
        path: bloodBin,
        version: bloodDetectedVersion,
        expectedVersion: BLOOD_VERSION,
        versionMatch,
        ...(updateInfo ? { updateCheck: updateInfo } : {}),
        detail: versionMatch
          ? `${effectiveRawVer} (${bloodBin})`
          : `Found Blood ${bloodDetectedVersion} at ${bloodBin}, expected ${BLOOD_VERSION}`,
        ...(versionMatch
          ? {}
          : { fix: `blood toolchain install ${BLOOD_VERSION} && blood toolchain default ${BLOOD_VERSION}` }),
      });
    } else {
      checks.push({
        name: "blood",
        status: "fail",
        ok: false,
        path: bloodBin,
        version: null,
        expectedVersion: BLOOD_VERSION,
        versionMatch: false,
        detail: `Blood compiler not runnable (${bloodRes.error || rawVer || "not found on PATH"})`,
        fix: "curl -fsSL https://bloodworker.dev/install.sh | sh",
      });
    }
  } catch (err) {
    checks.push({
      name: "blood",
      status: "fail",
      ok: false,
      path: effectiveEnv.BLOOD_BIN || null,
      version: null,
      expectedVersion: BLOOD_VERSION,
      versionMatch: false,
      detail: err.message,
      fix: "unset BLOOD_BIN && curl -fsSL https://bloodworker.dev/install.sh | sh",
    });
  }

  // 3. Blood official `verify` package cache
  let verifyCache = isBloodVerifyPackageCached(effectiveEnv);
  if (!verifyCache.cached && fix && bloodOk) {
    try {
      const fetchRes = ensureBloodVerifyPackageCached({
        bloodBin,
        env: effectiveEnv,
        autoFetch: true,
      });
      verifyCache = isBloodVerifyPackageCached(effectiveEnv);
      fixes.push({
        check: "bloodVerifyPkg",
        action: `${bloodBin} pkg fetch`,
        ok: verifyCache.cached,
        detail: fetchRes.cached ? `Cached verify package at ${verifyCache.pkgPath}` : "Fetch completed but hash still missing",
      });
    } catch (err) {
      fixes.push({
        check: "bloodVerifyPkg",
        action: `${bloodBin} pkg fetch`,
        ok: false,
        detail: err.message,
      });
    }
  }
  const verifyPkgOk = verifyCache.cached;
  checks.push({
    name: "bloodVerifyPkg",
    status: verifyPkgOk ? "pass" : "fail",
    ok: verifyPkgOk,
    cacheDir: verifyCache.cacheDir,
    pkgPath: verifyCache.pkgPath,
    hash: verifyCache.hash,
    detail: verifyPkgOk
      ? `Official pkg/verify cached (${verifyCache.pkgPath})`
      : `Official pkg/verify (${verifyCache.hash}) not cached in ${verifyCache.cacheDir}`,
    ...(verifyPkgOk ? {} : { fix: "bloodworker doctor --fix" }),
  });

  // 4. Clang (>= 16; wasm32 target preferred, but host clang >= 16 + blood + wasm-ld still allowed)
  const clangPath = findClang(effectiveEnv);
  let clangMajor = null;
  let clangVerRes = null;
  let clangVerLine = "";
  let clangIsApple = false;
  let clangHasWasm32 = false;
  let clangNativeOk = false;
  if (clangPath) {
    clangVerRes = runQuick(clangPath, ["--version"], effectiveEnv);
    const targetRes = runQuick(clangPath, ["--print-targets"], effectiveEnv);
    clangVerLine = (clangVerRes.stdout || clangVerRes.stderr || "").trim().split(/\r?\n/)[0] || "";
    const majorMatch = /clang version (\d+)(?:\.(\d+))?(?:\.(\d+))?/i.exec(clangVerLine);
    clangMajor = majorMatch ? Number.parseInt(majorMatch[1], 10) : null;
    clangIsApple = /Apple clang/i.test(clangVerLine);
    clangHasWasm32 = /\bwasm32\b/.test(targetRes.stdout || "");
    const majorOk = clangMajor !== null && clangMajor >= 16;
    clangNativeOk = clangVerRes.ok && majorOk;
  }

  // 5. wasm-ld (found + LLVM major >= clang major)
  const wasmLdPath = findWasmLd(effectiveEnv);
  let wasmLdOk = false;
  let wasmLdMajor = null;
  let wasmLdRes = null;
  let wasmLdLine = "";
  let wasmLdVersionCompatible = false;
  if (wasmLdPath) {
    wasmLdRes = runQuick(wasmLdPath, ["--version"], effectiveEnv);
    wasmLdLine = (wasmLdRes.stdout || wasmLdRes.stderr || "").trim().split(/\r?\n/)[0] || "";
    const ldMatch = /LLD\s+(\d+)(?:\.(\d+))?(?:\.(\d+))?/i.exec(wasmLdLine);
    wasmLdMajor = ldMatch ? Number.parseInt(ldMatch[1], 10) : null;
    wasmLdVersionCompatible =
      clangMajor === null || wasmLdMajor === null ? true : wasmLdMajor >= clangMajor;
    wasmLdOk = wasmLdRes.ok && wasmLdVersionCompatible;
  }

  let clangOk = false;
  if (clangPath) {
    if (clangNativeOk && clangHasWasm32) {
      clangOk = true;
      checks.push({
        name: "clang",
        status: "pass",
        ok: true,
        path: clangPath,
        major: clangMajor,
        isAppleClang: clangIsApple,
        hasWasm32Target: true,
        version: clangVerLine || null,
        detail: `${clangVerLine} (wasm32 target supported)`,
      });
    } else if (clangNativeOk) {
      // Host Clang >= 16 works for native `blood test`; do not fail or clear readyForWasm
      // when blood + wasm-ld are present (WASM smoke verifies actual compilation).
      const wasmPathwayAvailable = bloodOk && wasmLdOk;
      clangOk = wasmPathwayAvailable;
      checks.push({
        name: "clang",
        status: "warn",
        ok: true,
        path: clangPath,
        major: clangMajor,
        isAppleClang: clangIsApple,
        hasWasm32Target: false,
        version: clangVerLine || null,
        detail: wasmPathwayAvailable
          ? `${clangVerLine} (no wasm32 target listed; native blood test works, WASM uses blood + wasm-ld)`
          : `${clangVerLine} (no wasm32 target listed; native blood test works, install wasm-ld / LLVM for WASM builds)`,
        fix: clangInstallHint({ needWasm32: true }),
      });
    } else {
      checks.push({
        name: "clang",
        status: "fail",
        ok: false,
        path: clangPath,
        major: clangMajor,
        isAppleClang: clangIsApple,
        hasWasm32Target: clangHasWasm32,
        version: clangVerLine || null,
        detail: !clangVerRes?.ok
          ? `Configured clang '${clangPath}' could not execute: ${clangVerRes?.error || clangVerLine}`
          : `Clang major ${clangMajor ?? "unknown"} is below minimum required 16 (${clangVerLine})`,
        fix: clangInstallHint(),
      });
    }
  } else {
    checks.push({
      name: "clang",
      status: "fail",
      ok: false,
      path: null,
      major: null,
      hasWasm32Target: false,
      version: null,
      detail: "Clang 16+ not found on PATH or BLOOD_CC (required for WASM builds and native blood test)",
      fix: clangInstallHint(),
    });
  }

  if (wasmLdPath) {
    checks.push({
      name: "wasmLd",
      status: wasmLdOk ? "pass" : "fail",
      ok: wasmLdOk,
      path: wasmLdPath,
      major: wasmLdMajor,
      clangMajor,
      versionCompatible: wasmLdVersionCompatible,
      version: wasmLdLine || null,
      detail: wasmLdOk
        ? `${wasmLdLine} (${wasmLdPath})`
        : !wasmLdRes?.ok
          ? `wasm-ld at ${wasmLdPath} failed to execute: ${wasmLdRes?.error || wasmLdLine}`
          : `wasm-ld LLVM major (${wasmLdMajor}) is older than clang major (${clangMajor}); LTO bitcode linking may fail`,
      ...(wasmLdOk ? {} : { fix: `${wasmLdInstallHint()} && export BLOOD_WASM_LD=$(command -v wasm-ld)` }),
    });
  } else {
    checks.push({
      name: "wasmLd",
      status: "fail",
      ok: false,
      path: null,
      major: null,
      clangMajor,
      versionCompatible: false,
      version: null,
      detail: "wasm-ld (LLVM LLD) not found via BLOOD_WASM_LD, hermetic toolchain, PATH, Homebrew, or /usr/bin",
      fix: wasmLdInstallHint(),
    });
  }

  // 6. Test engine (native vs --engine vm fallback)
  const forcedVm = effectiveEnv.BLOOD_TEST_ENGINE === "vm" || effectiveEnv.BLOOD_TEST_VM === "1";
  let testEngineStatus = "fail";
  let testEngineMode = "none";
  let testEngineDetail = "Blood compiler missing; tests unavailable";
  /** @type {string | null} */
  let testEngineFix = "curl -fsSL https://bloodworker.dev/install.sh | sh";
  if (bloodOk) {
    if (forcedVm) {
      testEngineStatus = "pass";
      testEngineMode = "vm";
      testEngineDetail = "Using Blood VM test engine (BLOOD_TEST_ENGINE=vm / BLOOD_TEST_VM=1)";
      testEngineFix = null;
    } else if (clangNativeOk) {
      testEngineStatus = "pass";
      testEngineMode = "native";
      testEngineDetail = "Native `blood test` active (with automatic `--engine vm` fallback)";
      testEngineFix = null;
    } else {
      testEngineStatus = "warn";
      testEngineMode = "vm";
      testEngineDetail = "Clang unavailable; `bloodworker verify` will fall back to `blood test --engine vm` for pure tests";
      testEngineFix = clangInstallHint();
    }
  }
  checks.push({
    name: "testEngine",
    status: testEngineStatus,
    ok: bloodOk,
    engine: testEngineMode,
    nativeAvailable: bloodOk && clangNativeOk,
    vmFallbackAvailable: bloodOk,
    detail: testEngineDetail,
    ...(testEngineFix ? { fix: testEngineFix } : {}),
  });

  // 7. Wrangler CLI (local or global)
  const wranglerFound = findWranglerBin(cwd, effectiveEnv);
  let wranglerOk = false;
  let wranglerVersion = null;
  if (wranglerFound) {
    const wRes = runQuick(wranglerFound.bin, ["--version"], effectiveEnv);
    const wSemver = parseSemver(wRes.stdout) || parseSemver(wRes.stderr);
    wranglerOk = wRes.ok;
    wranglerVersion = wSemver
      ? wSemver.raw
      : (wRes.stdout || wRes.stderr || "").trim().split(/\r?\n/)[0] || null;
    checks.push({
      name: "wrangler",
      status: wranglerOk ? "pass" : "warn",
      ok: wranglerOk,
      optional: false,
      path: wranglerFound.bin,
      scope: wranglerFound.scope,
      version: wranglerVersion,
      detail: wranglerOk
        ? `wrangler ${wSemver ? wSemver.raw : ""} (${wranglerFound.scope}: ${wranglerFound.bin})`.trim()
        : `wrangler at ${wranglerFound.bin} failed: ${wRes.error || wRes.stderr}`,
      ...(wranglerOk ? {} : { fix: "npm install -g wrangler" }),
    });
  } else {
    checks.push({
      name: "wrangler",
      status: "warn",
      ok: false,
      path: null,
      scope: null,
      version: null,
      detail: "wrangler CLI not found (required for `bloodworker dev`, `verify --e2e`, and fallback deploys)",
      fix: "npm install -g wrangler",
    });
  }

  // 7b. Miniflare & workerd (resolved via createRequire from wrangler's ../package.json)
  const miniflareInfo = resolveMiniflareFromWrangler(wranglerFound?.bin || null, cwd);
  const miniflareOk = miniflareInfo.available && miniflareInfo.workerdAvailable;
  checks.push({
    name: "miniflare",
    status: miniflareOk ? "pass" : "warn",
    ok: miniflareOk,
    optional: false,
    path: miniflareInfo.path,
    version: miniflareInfo.version,
    resolvedFrom: miniflareInfo.resolvedFrom,
    workerdAvailable: miniflareInfo.workerdAvailable,
    workerdVersion: miniflareInfo.workerdVersion,
    workerdPath: miniflareInfo.workerdPath,
    workerdCompatibilityDate: miniflareInfo.workerdCompatibilityDate,
    detail: miniflareOk
      ? `miniflare ${miniflareInfo.version || "unknown"} (workerd ${miniflareInfo.workerdVersion || "available"})`
      : miniflareInfo.available
        ? `miniflare ${miniflareInfo.version || "unknown"} resolved, but workerd binary is unavailable`
        : `miniflare could not be resolved from wrangler (${miniflareInfo.error || "wrangler not found"})`,
    ...(miniflareOk ? {} : { fix: "npm install -g wrangler (provides miniflare + workerd)" }),
  });

  // 7c. Python 3
  const pythonBin = findBinaryOnPath(IS_WIN ? ["python3", "python"] : ["python3"], effectiveEnv);
  let pythonOk = false;
  let pythonVersion = null;
  if (pythonBin) {
    const pyRes = runQuick(pythonBin, ["--version"], effectiveEnv);
    const pyOut = `${pyRes.stdout || ""} ${pyRes.stderr || ""}`.trim();
    const pySemver = parseSemver(pyOut);
    pythonOk = pyRes.ok && Boolean(pySemver && pySemver.major >= 3);
    pythonVersion = pySemver ? pySemver.raw : pyOut || null;
    checks.push({
      name: "python3",
      status: pythonOk ? "pass" : "warn",
      ok: pythonOk,
      optional: true,
      path: pythonBin,
      version: pythonVersion,
      detail: pythonOk
        ? `Python ${pythonVersion} (${pythonBin})`
        : `python3 at ${pythonBin} failed or is < 3.0 (${pyRes.error || pyOut})`,
      ...(pythonOk ? {} : { fix: "Install Python 3 (https://www.python.org or `mise use python@3.12`)" }),
    });
  } else {
    checks.push({
      name: "python3",
      status: "warn",
      ok: false,
      optional: true,
      path: null,
      version: null,
      detail: "python3 not found on PATH (optional; used for Python SDK verification and tooling)",
      fix: "Install Python 3 (https://www.python.org or `mise use python@3.12`)",
    });
  }

  // 7d. Compound CLI
  const compoundBin = findBinaryOnPath(["compound"], effectiveEnv, [
    path.join(os.homedir(), ".local", "bin"),
    "/usr/local/bin",
  ]);
  let compoundOk = false;
  let compoundVersion = null;
  if (compoundBin) {
    const cmpRes = runQuick(compoundBin, ["--version"], effectiveEnv);
    const cmpOut = (cmpRes.stdout || cmpRes.stderr || "").trim();
    const cmpFirstLine = cmpOut.split(/\r?\n/)[0] || "";
    const cmpSemver = parseSemver(cmpFirstLine);
    compoundOk = cmpRes.ok || Boolean(cmpSemver);
    compoundVersion = cmpSemver ? cmpSemver.raw : cmpFirstLine || null;
    checks.push({
      name: "compound",
      status: compoundOk ? "pass" : "info",
      ok: compoundOk,
      optional: true,
      path: compoundBin,
      version: compoundVersion,
      detail: compoundOk
        ? `compound ${compoundVersion || ""} (${compoundBin})`.trim()
        : `compound at ${compoundBin} did not respond to --version`,
    });
  } else {
    checks.push({
      name: "compound",
      status: "info",
      ok: false,
      optional: true,
      path: null,
      version: null,
      detail: "Optional: `compound` CLI not found on PATH",
    });
  }

  // 8. Optional Cloudflare `cf` >= 1.3.0 CLI
  const cfInfo = detectCfCli({ env: effectiveEnv, cwd });
  const cfOk = cfInfo.available;
  checks.push({
    name: "cf",
    status: cfOk ? "pass" : "warn",
    ok: cfOk,
    optional: true,
    path: cfOk ? cfInfo.bin : null,
    version: cfInfo.version,
    minVersion: "1.3.0",
    detail: cfOk
      ? `cf v${cfInfo.version} (full Cloudflare control plane enabled)`
      : cfInfo.version
        ? `cf v${cfInfo.version} is below minimum 1.3.0 (optional; wrangler fallback active)`
        : "Optional Cloudflare `cf` CLI (>= 1.3.0) not installed (needed for idempotent resource provisioning & canary deploys)",
    ...(cfOk ? {} : { fix: "npm install -g cf" }),
  });

  // 9. Optional Docker / Podman runtime for `--docker` fallback
  const dockerInfo = detectContainerRuntime({ env: effectiveEnv });
  checks.push({
    name: "docker",
    status: dockerInfo.available ? "pass" : "info",
    ok: dockerInfo.available,
    optional: true,
    runtime: dockerInfo.runtime,
    path: dockerInfo.bin,
    version: dockerInfo.version,
    detail: dockerInfo.available
      ? `${dockerInfo.runtime} available (${dockerInfo.version || dockerInfo.bin}) for --docker mode`
      : "Optional: neither docker nor podman found (only needed for `--docker` container fallback)",
    ...(dockerInfo.available
      ? {}
      : { fix: "Install Docker Desktop (https://www.docker.com/products/docker-desktop/) or Podman" }),
  });

  // 10. Optional live WASM / VM smoke probe
  let smokeCheck = null;
  if (smoke || fix) {
    if (!bloodOk) {
      smokeCheck = {
        name: "smoke",
        status: "fail",
        ok: false,
        mode: "skipped",
        latencyMs: 0,
        detail: "Skipped smoke probe because Blood compiler is unavailable",
        fix: "curl -fsSL https://bloodworker.dev/install.sh | sh",
      };
    } else {
      smokeCheck = runSmokeProbe({
        bloodBin,
        wasmLdPath,
        wasmLdOk,
        env: effectiveEnv,
      });
    }
    checks.push(smokeCheck);
  }

  const toolchainVersions = {
    blood: bloodDetectedVersion || null,
    clang: clangVerLine || null,
    miniflare: miniflareInfo.version || null,
    node: nodeVersion || null,
    python3: pythonVersion || null,
    wasmLd: wasmLdLine || null,
    wrangler: wranglerVersion || null,
  };
  const toolchainDigest = computeToolchainDigest(toolchainVersions);

  const readyForCheck = nodeMeetsMin && bloodOk && verifyPkgOk;
  const readyForWasm = readyForCheck && clangOk && wasmLdOk;
  const readyForE2e = readyForWasm && wranglerOk;
  const readyForDeploy = readyForWasm && (cfOk || wranglerOk);
  const ok = readyForWasm && (!smokeCheck || smokeCheck.ok);

  const failingRequired = checks.filter((c) => c.status === "fail").map((c) => c.name);
  const summary = ok
    ? `BloodWorker v${BLOODWORKER_VERSION} environment healthy (readyForCheck=${readyForCheck}, readyForWasm=${readyForWasm}, readyForE2e=${readyForE2e}, readyForDeploy=${readyForDeploy})`
    : `BloodWorker doctor found ${failingRequired.length} failing check(s): ${failingRequired.join(", ")}`;

  return {
    ok,
    version: BLOODWORKER_VERSION,
    bloodVersion: BLOOD_VERSION,
    platform: process.platform,
    arch: process.arch,
    nodeSqlite: nodeSqliteAvailable,
    toolchainDigest,
    toolchainVersions,
    hermeticToolchain: hermetic,
    readyForCheck,
    readyForWasm,
    readyForE2e,
    readyForDeploy,
    checks,
    fixes,
    summary,
  };
}

/**
 * Formats a `runDoctor()` result for readable human terminal output.
 */
export function formatDoctorReport(result) {
  const icons = {
    pass: "[PASS]",
    warn: "[WARN]",
    info: "[INFO]",
    fail: "[FAIL]",
  };
  const lines = [
    `BloodWorker v${result.version} Doctor (Blood v${result.bloodVersion}, ${result.platform}/${result.arch})`,
    "",
  ];
  for (const c of result.checks) {
    const tag = icons[c.status] || "[INFO]";
    lines.push(`  ${tag} ${c.name.padEnd(15)} ${c.detail}`);
    if (c.fix && (c.status === "fail" || c.status === "warn")) {
      lines.push(`         Fix: ${c.fix}`);
    }
  }
  if (result.fixes && result.fixes.length > 0) {
    lines.push("", "Applied Fixes:");
    for (const f of result.fixes) {
      lines.push(`  [${f.ok ? "OK" : "FAIL"}] ${f.check}: ${f.action} — ${f.detail}`);
    }
  }
  lines.push(
    "",
    `Toolchain digest: ${result.toolchainDigest || "unknown"}`,
    `Readiness: check=${result.readyForCheck ? "yes" : "no"} | wasm=${result.readyForWasm ? "yes" : "no"} | e2e=${result.readyForE2e ? "yes" : "no"} | deploy=${result.readyForDeploy ? "yes" : "no"}`,
    result.summary
  );
  return `${lines.join("\n")}\n`;
}
