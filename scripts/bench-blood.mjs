#!/usr/bin/env node
/**
 * BloodWorker Blood 0.0.30 Microbenchmark & Baseline Comparison Runner (`npm run bench:blood`).
 *
 * Wraps `blood bench` over `blood-core/` with optional `--save <name|path>` and
 * `--compare <ref>` baseline regression tracking.
 *
 * Examples:
 *   npm run bench:blood
 *   npm run bench:blood -- --samples 15 --save baseline
 *   npm run bench:blood -- --samples 15 --compare baseline
 */
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { injectHermeticToolchainEnv, resolveBloodBin } from "../cli/doctor.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const effectiveEnv = {
  ...process.env,
  PATH: [process.env.PATH || "", path.join(os.homedir(), ".blood", "bin"), path.join(os.homedir(), ".local", "bin")]
    .filter(Boolean)
    .join(path.delimiter),
};
injectHermeticToolchainEnv(effectiveEnv);
const bloodBin = resolveBloodBin(effectiveEnv);

const rawArgs = process.argv.slice(2);
let hasSamples = false;
let hasWarmup = false;
let hasMinMs = false;

for (const arg of rawArgs) {
  if (arg === "--") break;
  if (arg === "--samples" || arg.startsWith("--samples=")) hasSamples = true;
  if (arg === "--warmup-ms" || arg.startsWith("--warmup-ms=")) hasWarmup = true;
  if (arg === "--min-ms" || arg.startsWith("--min-ms=")) hasMinMs = true;
}

const defaultFlags = [];
if (!hasSamples) defaultFlags.push("--samples", "10");
if (!hasWarmup) defaultFlags.push("--warmup-ms", "50");
if (!hasMinMs) defaultFlags.push("--min-ms", "50");

// Prepend defaults before rawArgs so `--` passthrough args remain intact
const benchArgs = ["bench", ...defaultFlags, ...rawArgs];

const res = spawnSync(bloodBin, benchArgs, {
  cwd: ROOT_DIR,
  env: effectiveEnv,
  stdio: "inherit",
});

if (res.error) {
  console.error(`bench:blood failed to launch '${bloodBin}': ${res.error.message}`);
  process.exit(1);
}

process.exit(res.status ?? 1);
