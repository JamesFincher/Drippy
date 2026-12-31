/**
 * Cloudflare `cf` CLI v1.3.0+ primary control-plane driver with `wrangler` fallback.
 *
 * `cf` emits structured JSON on stdout and human diagnostics on stderr, enabling
 * deterministic resource provisioning, secret batching, D1 Time Travel bookmarks,
 * and progressive canary deployments.
 */
import { execFileSync } from "node:child_process";

export const MIN_CF_VERSION = "1.3.0";

function parseSemver(raw) {
  if (typeof raw !== "string") return null;
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(raw);
  if (!match) return null;
  return {
    raw: `${match[1]}.${match[2]}.${match[3]}`,
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
  };
}

function semverGte(a, b) {
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  return a.patch >= b.patch;
}

function normalizeExecResult(res) {
  if (typeof res === "string") {
    return { stdout: res, stderr: "", status: 0 };
  }
  if (Buffer.isBuffer(res)) {
    return { stdout: res.toString("utf8"), stderr: "", status: 0 };
  }
  if (res && typeof res === "object") {
    return {
      stdout: typeof res.stdout === "string" ? res.stdout : Buffer.isBuffer(res.stdout) ? res.stdout.toString("utf8") : "",
      stderr: typeof res.stderr === "string" ? res.stderr : Buffer.isBuffer(res.stderr) ? res.stderr.toString("utf8") : "",
      status: typeof res.status === "number" ? res.status : 0,
    };
  }
  return { stdout: "", stderr: "", status: 0 };
}

function defaultExec(bin, args, opts = {}) {
  const stdout = execFileSync(bin, args, {
    cwd: opts.cwd,
    env: opts.env || process.env,
    input: opts.input,
    encoding: "utf8",
    stdio: opts.stdio || ["pipe", "pipe", "pipe"],
  });
  return { stdout: typeof stdout === "string" ? stdout : "", stderr: "", status: 0 };
}

export function parseJsonStdout(stdout) {
  const trimmed = (stdout || "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Strip leading non-JSON metadata/banner lines (e.g., `cf v1.3.0` list prefix:
    // `result_info: {"page":1,"per_page":10,"count":10,"total_count":56}\n[\n  {...}\n]`)
    const lines = trimmed.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineStart = lines[i].trimStart();
      if (lineStart.startsWith("[") || lineStart.startsWith("{")) {
        const candidate = lines.slice(i).join("\n");
        try {
          return JSON.parse(candidate);
        } catch {
          // Keep scanning subsequent JSON line starts
        }
      }
    }

    // Fallback: locate an inline JSON array/object boundary if a banner shared the same line
    const objIdx = trimmed.indexOf("{");
    const arrIdx = trimmed.indexOf("[");
    const starts = [objIdx, arrIdx].filter((i) => i >= 0).sort((a, b) => a - b);
    for (const start of starts) {
      const candidate = trimmed.slice(start);
      try {
        return JSON.parse(candidate);
      } catch {
        // Try next candidate
      }
    }
    return { raw: trimmed };
  }
}

/**
 * Checks whether the `cf` CLI binary is installed and satisfies `>= 1.3.0`.
 * Falls back to `driver: "wrangler"` when unavailable or too old.
 */
export function detectCfCli(opts = {}) {
  const cfBin = opts.bin || process.env.BLOODWORKER_CF_BIN || "cf";
  const wranglerBin = opts.wranglerBin || "wrangler";
  const minSemver = parseSemver(opts.minVersion || MIN_CF_VERSION);
  const execFn = opts.execFn || defaultExec;

  if (opts.preferWrangler) {
    return {
      available: false,
      version: null,
      driver: "wrangler",
      bin: wranglerBin,
    };
  }

  try {
    const res = normalizeExecResult(
      execFn(cfBin, ["--version"], {
        cwd: opts.cwd,
        env: opts.env || process.env,
        stdio: ["ignore", "pipe", "pipe"],
      })
    );
    const parsed = parseSemver(res.stdout) || parseSemver(res.stderr);
    if (parsed && semverGte(parsed, minSemver)) {
      return {
        available: true,
        version: parsed.raw,
        driver: "cf",
        bin: cfBin,
      };
    }
    return {
      available: false,
      version: parsed ? parsed.raw : null,
      driver: "wrangler",
      bin: wranglerBin,
    };
  } catch {
    return {
      available: false,
      version: null,
      driver: "wrangler",
      bin: wranglerBin,
    };
  }
}

/**
 * Executes `cf <args>` and parses structured JSON stdout while leaving stderr for human logs.
 * When `opts.dryRun` is true, returns a structured plan object without invoking the binary.
 */
export function runCfJson(args, opts = {}) {
  const bin = opts.bin || process.env.BLOODWORKER_CF_BIN || "cf";
  const argList = Array.isArray(args) ? args.map((a) => String(a)) : [];
  const command = [bin, ...argList];

  if (opts.dryRun) {
    return {
      dryRun: true,
      command,
      ok: true,
    };
  }

  const execFn = opts.execFn || defaultExec;
  const throwOnError = opts.throwOnError !== false;

  try {
    const res = normalizeExecResult(
      execFn(bin, argList, {
        cwd: opts.cwd,
        env: opts.env || process.env,
        input: opts.input,
        stdio: opts.stdio || ["pipe", "pipe", "pipe"],
      })
    );
    if (res.status !== 0) {
      const msg = (res.stderr || res.stdout || `cf exited with status ${res.status}`).trim();
      if (!throwOnError) {
        return {
          ok: false,
          dryRun: false,
          command,
          status: res.status,
          error: msg,
          stdout: res.stdout,
          stderr: res.stderr,
          data: parseJsonStdout(res.stdout),
        };
      }
      const err = /** @type {Error & { command?: string[], status?: number | null, stdout?: string, stderr?: string }} */ (
        new Error(`cf command failed (${command.join(" ")}): ${msg}`)
      );
      err.command = command;
      err.status = res.status;
      err.stdout = res.stdout;
      err.stderr = res.stderr;
      throw err;
    }

    const data = parseJsonStdout(res.stdout);
    return {
      ok: true,
      dryRun: false,
      command,
      data,
      stdout: res.stdout,
      stderr: res.stderr,
    };
  } catch (err) {
    if (!throwOnError) {
      return {
        ok: false,
        dryRun: false,
        command,
        status: typeof err.status === "number" ? err.status : 1,
        error: err.message,
        stdout: typeof err.stdout === "string" ? err.stdout : Buffer.isBuffer(err.stdout) ? err.stdout.toString("utf8") : "",
        stderr: typeof err.stderr === "string" ? err.stderr : Buffer.isBuffer(err.stderr) ? err.stderr.toString("utf8") : "",
        data: null,
      };
    }
    throw err;
  }
}

/**
 * Authenticates via `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID` environment variables
 * or falls back to interactive `cf auth`.
 */
export function cfLogin(opts = {}) {
  const env = opts.env || process.env;
  const bin = opts.bin || process.env.BLOODWORKER_CF_BIN || "cf";
  const token = typeof env.CLOUDFLARE_API_TOKEN === "string" ? env.CLOUDFLARE_API_TOKEN.trim() : "";
  const accountId = typeof env.CLOUDFLARE_ACCOUNT_ID === "string" ? env.CLOUDFLARE_ACCOUNT_ID.trim() : "";

  if (token) {
    if (!accountId && opts.requireAccountId !== false) {
      return {
        ok: false,
        authenticated: false,
        mode: "api_token",
        error: "CLOUDFLARE_API_TOKEN is set, but CLOUDFLARE_ACCOUNT_ID is missing",
      };
    }
    return {
      ok: true,
      authenticated: true,
      mode: "api_token",
      accountId: accountId || null,
    };
  }

  const args = ["auth", ...(Array.isArray(opts.args) ? opts.args : [])];
  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      authenticated: false,
      mode: "cf_auth",
      command: [bin, ...args],
    };
  }

  const execFn = opts.execFn;
  if (execFn) {
    const res = normalizeExecResult(execFn(bin, args, { cwd: opts.cwd, env, stdio: "inherit" }));
    return {
      ok: res.status === 0,
      dryRun: false,
      authenticated: res.status === 0,
      mode: "cf_auth",
      command: [bin, ...args],
      stdout: res.stdout,
      stderr: res.stderr,
    };
  }

  execFileSync(bin, args, { cwd: opts.cwd, env, stdio: "inherit" });
  return {
    ok: true,
    dryRun: false,
    authenticated: true,
    mode: "cf_auth",
    command: [bin, ...args],
  };
}

/**
 * Validates the built Worker bundle using `cf workers check` (or `wrangler deploy --dry-run` fallback).
 */
export function cfCheckWorker(outDir, opts = {}) {
  const detected = opts.driver
    ? {
        available: opts.driver === "cf",
        driver: opts.driver,
        bin: opts.bin || (opts.driver === "cf" ? "cf" : "wrangler"),
        version: opts.driver === "cf" ? MIN_CF_VERSION : null,
      }
    : detectCfCli(opts);

  if (detected.driver === "cf") {
    const args = ["workers", "check"];
    if (opts.mode) args.push("--mode", String(opts.mode));
    const res = runCfJson(args, {
      ...opts,
      bin: detected.bin,
      cwd: outDir,
    });
    return {
      ...res,
      driver: "cf",
    };
  }

  const wranglerBin = detected.bin || "wrangler";
  const args = ["deploy", "--dry-run", "-c", "wrangler.jsonc"];
  const command = [wranglerBin, ...args];
  if (opts.dryRun) {
    return {
      ok: true,
      dryRun: true,
      driver: "wrangler",
      command,
    };
  }

  const execFn = opts.execFn || defaultExec;
  const res = normalizeExecResult(
    execFn(wranglerBin, args, {
      cwd: outDir,
      env: opts.env || process.env,
      stdio: ["pipe", "pipe", "pipe"],
    })
  );
  if (res.status !== 0 && opts.throwOnError !== false) {
    throw new Error(`wrangler deploy --dry-run failed: ${(res.stderr || res.stdout).trim()}`);
  }
  return {
    ok: res.status === 0,
    dryRun: false,
    driver: "wrangler",
    command,
    data: null,
    stdout: res.stdout,
    stderr: res.stderr,
  };
}
