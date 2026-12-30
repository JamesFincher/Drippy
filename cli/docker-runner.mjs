/**
 * Transparent `--docker` / `BLOODWORKER_DOCKER=1` container runner for zero-install execution.
 *
 * Runs the pre-warmed BloodWorker container image (`ghcr.io/jamesfincher/bloodworker:v<version>`),
 * mounts the host working directory and a persistent Blood cache volume, forwards `dev` ports,
 * and passes Cloudflare/BloodWorker secrets strictly via a temporary 0o600 `--env-file` (NEVER argv).
 */
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DRIPPY_VERSION } from "./version.mjs";

export const DEFAULT_DOCKER_IMAGE = `ghcr.io/jamesfincher/bloodworker:v${DRIPPY_VERSION}`;
export const DEFAULT_CACHE_VOLUME = "bloodworker-cache";
export const CONTAINER_CACHE_PATH = "/cache/blood";
export const CONTAINER_FALLBACK_HOME = "/tmp/bloodworker-home";
const IMAGE_DEFAULT_UID = 1000;

export const FORWARDED_ENV_VARS = [
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "DRIPPY_API_KEYS",
  "BLOODWORKER_API_KEYS",
  "DRIPPY_APPROVAL_SECRET",
  "BLOODWORKER_APPROVAL_SECRET",
];

function parseRuntimeVersion(raw) {
  if (typeof raw !== "string") return null;
  const line = raw.trim().split(/\r?\n/)[0] || "";
  return line || null;
}

/**
 * Detects an installed OCI container runtime (`docker` preferred, `podman` fallback).
 */
export function detectContainerRuntime(opts = {}) {
  const candidates = opts.runtime ? [opts.runtime] : ["docker", "podman"];
  const env = opts.env || process.env;
  for (const bin of candidates) {
    try {
      const res = spawnSync(bin, ["--version"], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 5000,
      });
      if (!res.error && res.status === 0) {
        const version = parseRuntimeVersion(res.stdout) || parseRuntimeVersion(res.stderr);
        const runtime = bin.toLowerCase().includes("podman") ? "podman" : "docker";
        return {
          available: true,
          runtime,
          bin,
          version,
        };
      }
    } catch {
      // try next candidate
    }
  }
  return {
    available: false,
    runtime: null,
    bin: null,
    version: null,
  };
}

/**
 * Strips `--docker` / `--no-docker` flags so container execution never recurses.
 */
export function stripDockerFlags(argv) {
  const out = [];
  for (const arg of Array.isArray(argv) ? argv : []) {
    if (
      arg === "--docker" ||
      arg === "--docker=true" ||
      arg === "--docker=false" ||
      arg === "--no-docker"
    ) {
      continue;
    }
    out.push(arg);
  }
  return out;
}

function detectDevCommandPort(argv) {
  let command = null;
  let port = 8787;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!command && !a.startsWith("-")) {
      command = a;
      continue;
    }
    if (a === "--port" && i + 1 < argv.length) {
      const parsed = Number.parseInt(argv[i + 1], 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        port = parsed;
      }
      i++;
    } else if (a.startsWith("--port=")) {
      const parsed = Number.parseInt(a.slice("--port=".length), 10);
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) {
        port = parsed;
      }
    }
  }
  return { isDev: command === "dev", port };
}

function sanitizeEnvValue(key, rawValue) {
  if (rawValue.includes("\0")) {
    throw new Error(`Environment variable '${key}' contains a NUL byte and cannot be forwarded to Docker`);
  }
  if (rawValue.includes("\n") || rawValue.includes("\r")) {
    if (key.endsWith("_API_KEYS")) {
      // Compact multiline JSON key maps onto a single line for Docker --env-file compatibility.
      return rawValue.replace(/\r?\n/g, " ");
    }
    throw new Error(`Environment variable '${key}' contains a newline and cannot be safely forwarded via --env-file`);
  }
  return rawValue;
}

function collectForwardedEnvLines(env) {
  const lines = [
    "BLOODWORKER_IN_CONTAINER=1",
  ];
  const forwardedKeys = [];
  for (const key of FORWARDED_ENV_VARS) {
    const val = env[key];
    if (typeof val === "string" && val.length > 0) {
      lines.push(`${key}=${sanitizeEnvValue(key, val)}`);
      forwardedKeys.push(key);
    }
  }
  return { lines, forwardedKeys };
}

/**
 * Runs a BloodWorker CLI invocation inside the pre-warmed Docker/Podman image.
 */
export async function runInDocker(argv, opts = {}) {
  const env = opts.env || process.env;
  const runtimeInfo = opts.runtimeInfo || detectContainerRuntime({ runtime: opts.runtime, env });
  if (!runtimeInfo.available) {
    throw new Error(
      "[DOCKER_RUNTIME_NOT_FOUND] Neither 'docker' nor 'podman' was found on PATH. " +
        "Install Docker Desktop (https://www.docker.com/products/docker-desktop/) or Podman, " +
        "or run 'bloodworker doctor' to set up the native Blood toolchain."
    );
  }

  const forwardedArgs = stripDockerFlags(argv);
  const image = (opts.image || env.BLOODWORKER_DOCKER_IMAGE || DEFAULT_DOCKER_IMAGE).trim();
  const workdir = path.resolve(opts.cwd || process.cwd());
  const cacheVolume = opts.cacheVolume || DEFAULT_CACHE_VOLUME;
  const { isDev, port } = detectDevCommandPort(forwardedArgs);
  const { lines: envLines, forwardedKeys } = collectForwardedEnvLines(env);

  const uid =
    typeof opts.uid === "number"
      ? opts.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : null;
  const gid =
    typeof opts.gid === "number"
      ? opts.gid
      : typeof process.getgid === "function"
        ? process.getgid()
        : null;

  const buildArgs = (envFilePath) => {
    const args = ["run", "--rm"];
    if (!opts.nonInteractive && process.stdin.isTTY && process.stdout.isTTY) {
      args.push("-it");
    }
    if (uid !== null && gid !== null) {
      if (runtimeInfo.runtime === "podman" && uid !== 0) {
        args.push("--userns=keep-id");
      }
      args.push("-u", `${uid}:${gid}`);
    }
    args.push("-e", `BLOOD_CACHE_DIR=${CONTAINER_CACHE_PATH}`);
    if (uid !== null && uid !== IMAGE_DEFAULT_UID) {
      args.push("-e", `HOME=${CONTAINER_FALLBACK_HOME}`);
    }
    args.push("-v", `${workdir}:/work`, "-w", "/work");
    args.push("-v", `${cacheVolume}:${CONTAINER_CACHE_PATH}`);
    if (isDev) {
      args.push("-p", `${port}:${port}`);
    }
    if (envFilePath) {
      args.push("--env-file", envFilePath);
    }
    if (opts.entrypoint !== false) {
      args.push("--entrypoint", typeof opts.entrypoint === "string" ? opts.entrypoint : "bloodworker");
    }
    args.push(image, ...forwardedArgs);
    return args;
  };

  if (opts.dryRun) {
    const redactedArgs = buildArgs("<temp-0600:bloodworker-env>");
    return {
      ok: true,
      dryRun: true,
      runtime: runtimeInfo.runtime,
      bin: runtimeInfo.bin,
      image,
      workdir,
      port: isDev ? port : null,
      forwardedEnvKeys: forwardedKeys,
      command: [runtimeInfo.bin, ...redactedArgs],
    };
  }

  const envFilePath = path.join(
    os.tmpdir(),
    `bloodworker-docker-env-${process.pid}-${crypto.randomBytes(8).toString("hex")}.env`
  );

  const cleanupEnvFile = () => {
    try {
      if (fs.existsSync(envFilePath)) fs.unlinkSync(envFilePath);
    } catch {
      // best-effort cleanup
    }
  };

  try {
    fs.writeFileSync(envFilePath, `${envLines.join("\n")}\n`, { mode: 0o600 });
    try {
      fs.chmodSync(envFilePath, 0o600);
    } catch {
      // chmod may be a no-op on Windows
    }

    const args = buildArgs(envFilePath);
    const spawnFn = opts.spawnFn || spawn;
    const child = spawnFn(runtimeInfo.bin, args, {
      cwd: workdir,
      stdio: opts.stdio || "inherit",
      env,
    });

    const exitCode = await new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code, signal) => {
        if (typeof code === "number") resolve(code);
        else if (signal) resolve(128);
        else resolve(1);
      });
    });

    return {
      ok: exitCode === 0,
      exitCode,
      runtime: runtimeInfo.runtime,
      bin: runtimeInfo.bin,
      image,
      workdir,
      port: isDev ? port : null,
      forwardedEnvKeys: forwardedKeys,
    };
  } finally {
    cleanupEnvFile();
  }
}
