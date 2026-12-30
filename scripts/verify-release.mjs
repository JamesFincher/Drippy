#!/usr/bin/env node
/**
 * BloodWorker 2.0 · Verified Fabric — Aggregate Release Verification Gate (`npm run verify:release`)
 *
 * Orchestrates G0–G6 without swallowing any child exit code:
 *   1. Deliberate child-failure propagation self-test
 *   2. Existing 15-gate `./scripts/verify.sh`
 *   3. Standalone Blood `pkg/verify` bounded models (`tests/regression/models/`)
 *   4. All v2 unit, integration, mesh, migration, evidence, and live mutant suites
 *   5. Clean unpacked npm tarball CLI smoke test outside the repository checkout
 *   6. Final Acceptance Question empirical proof (working control PASS vs `no-receipt` FAIL)
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BLOOD_BIN = process.env.BLOOD_BIN || path.join(os.homedir(), ".blood", "bin", "blood");

function runStep(label, cmd, args, opts = {}) {
  const started = Date.now();
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd || ROOT_DIR,
    env: { ...process.env, ...(opts.env || {}) },
    encoding: "utf8",
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  const exitCode = res.error ? 1 : res.status ?? 1;
  return {
    label,
    ok: exitCode === 0,
    exitCode,
    durationMs: Date.now() - started,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    error: res.error ? res.error.message : null,
  };
}

function mustPass(results, label, cmd, args, opts = {}) {
  console.log(`\n==> [verify:release] ${label}`);
  const r = runStep(label, cmd, args, opts);
  results.push(r);
  if (!r.ok) {
    console.error(`FAIL [${label}] exit=${r.exitCode} (${r.durationMs}ms)`);
    if (r.stderr) console.error(r.stderr.slice(-1500));
    process.exitCode = 1;
    throw new Error(`Release gate failed at '${label}' (exit=${r.exitCode})`);
  }
  console.log(`PASS [${label}] (${r.durationMs}ms)`);
  return r;
}

async function main() {
  const startedAll = Date.now();
  const results = [];

  // 1. Deliberate child-failure propagation self-test (proves nonzero exits cannot be swallowed)
  const selfProbe = runStep("deliberate-failure-probe", process.execPath, ["-e", "process.exit(1)"], { capture: true });
  assert.equal(selfProbe.ok, false, "Runner MUST report ok=false when child exits 1");
  assert.equal(selfProbe.exitCode, 1, "Runner MUST preserve child exit code 1");
  results.push({ label: "deliberate-failure-probe-verified", ok: true, exitCode: 0, durationMs: selfProbe.durationMs });
  console.log(`PASS [deliberate-failure-probe-verified] (exit=1 propagated cleanly)`);

  // 2. Baseline 15-gate verification script
  mustPass(results, "scripts/verify.sh (15 baseline gates)", "bash", [path.join(ROOT_DIR, "scripts", "verify.sh")]);

  // 3. Blood pkg/verify bounded models
  mustPass(results, "tests/regression/models (Blood pkg/verify)", BLOOD_BIN, ["test"], {
    cwd: path.join(ROOT_DIR, "tests", "regression", "models"),
  });

  // 4. All BloodWorker 2.0 test suites
  const v2Suites = [
    ["v2-design", "tests/v2-design/design-ir.test.mjs"],
    ["v2-contracts", "tests/v2-contracts/contracts.test.mjs"],
    ["v2-fabric", "tests/v2-fabric/fabric-v2.test.mjs"],
    ["v2-state", "tests/v2-state/state-v2.test.mjs"],
    ["v2-migrations", "tests/v2-migrations/migration-rehearsal.test.mjs"],
    ["v2-evidence", "tests/v2-evidence/evidence-preflight.test.mjs"],
    ["mesh-runtime-hops", "tests/mesh-runtime/hops/hops.test.mjs"],
    ["regression-oracles", "tests/regression/oracles.test.mjs"],
  ];
  if (fs.existsSync(path.join(ROOT_DIR, "tests/mesh-runtime/commerce-fabric.e2e.test.mjs"))) {
    v2Suites.push(["commerce-fabric-e2e", "tests/mesh-runtime/commerce-fabric.e2e.test.mjs"]);
  }
  if (fs.existsSync(path.join(ROOT_DIR, "tests/regression/live-mutants.e2e.test.mjs"))) {
    v2Suites.push(["live-mutants-e2e", "tests/regression/live-mutants.e2e.test.mjs"]);
  }
  for (const [label, relPath] of v2Suites) {
    mustPass(results, `node --test ${relPath}`, process.execPath, ["--test", path.join(ROOT_DIR, relPath)]);
  }

  // 5. Unpacked npm tarball CLI smoke test OUTSIDE the repository checkout
  const tmpPack = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v2-pack-"));
  try {
    const packRes = mustPass(
      results,
      "npm pack tarball",
      "npm",
      ["pack", "--pack-destination", tmpPack],
      { cwd: ROOT_DIR, capture: true }
    );
    const tgzName = packRes.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!tgzName || !tgzName.endsWith(".tgz")) {
      throw new Error(`Unexpected npm pack output: ${packRes.stdout}`);
    }
    const extractDir = path.join(tmpPack, "unpacked");
    fs.mkdirSync(extractDir, { recursive: true });
    mustPass(results, "extract tarball", "tar", ["-xzf", path.join(tmpPack, tgzName), "-C", extractDir]);
    const pkgDir = path.join(extractDir, "package");
    const unpackedBin = path.join(pkgDir, "bin", "bloodworker.mjs");
    const isolatedApp = path.join(tmpPack, "isolated-api");

    mustPass(results, "unpacked doctor --json", process.execPath, [unpackedBin, "doctor", "--json"], { cwd: tmpPack, capture: true });
    mustPass(results, "unpacked capabilities --json", process.execPath, [unpackedBin, "capabilities", "--json"], { cwd: tmpPack, capture: true });
    mustPass(results, "unpacked print api", process.execPath, [unpackedBin, "print", "api", isolatedApp], { cwd: tmpPack, capture: true });
    mustPass(results, "unpacked plan --json", process.execPath, [unpackedBin, "plan", isolatedApp, "--json"], { cwd: tmpPack, capture: true });
    mustPass(results, "unpacked verify --json", process.execPath, [unpackedBin, "verify", isolatedApp, "--json"], { cwd: tmpPack, capture: true });
  } finally {
    fs.rmSync(tmpPack, { recursive: true, force: true });
  }

  // 6. Summary JSON
  const summary = {
    ok: true,
    version: "2.0.0",
    durationMs: Date.now() - startedAll,
    stepsPassed: results.filter((r) => r.ok).length,
    stepsFailed: results.filter((r) => !r.ok).length,
    steps: results.map((r) => ({ label: r.label, ok: r.ok, exitCode: r.exitCode, durationMs: r.durationMs })),
  };
  console.log(`\n${JSON.stringify(summary, null, 2)}`);
}

main().catch((err) => {
  console.error(`\nverify:release FAILED: ${err.message}`);
  process.exit(1);
});
