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
    maxBuffer: 16 * 1024 * 1024,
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
  mustPass(results, "tests/v21-do/models (Blood pkg/verify)", BLOOD_BIN, ["test"], {
    cwd: path.join(ROOT_DIR, "tests", "v21-do", "models"),
  });

  // 4. All BloodWorker 2.0 + 2.1 test suites
  const v2Suites = [
    ["v2-design", "tests/v2-design/design-ir.test.mjs"],
    ["v2-contracts", "tests/v2-contracts/contracts.test.mjs"],
    ["v2-fabric", "tests/v2-fabric/fabric-v2.test.mjs"],
    ["v2-state", "tests/v2-state/state-v2.test.mjs"],
    ["v2-migrations", "tests/v2-migrations/migration-rehearsal.test.mjs"],
    ["v2-evidence", "tests/v2-evidence/evidence-preflight.test.mjs"],
    ["mesh-runtime-hops", "tests/mesh-runtime/hops/hops.test.mjs"],
    ["regression-oracles", "tests/regression/oracles.test.mjs"],
    ["commerce-fabric-e2e", "tests/mesh-runtime/commerce-fabric.e2e.test.mjs"],
    ["live-mutants-e2e", "tests/regression/live-mutants.e2e.test.mjs"],
    ["v21-hygiene", "tests/v21-hygiene/hygiene-v21.test.mjs"],
    ["v21-sql", "tests/v21-sql/sql-v21.test.mjs"],
    ["v21-evidence", "tests/v21-evidence/evidence-v21.test.mjs"],
    ["v21-kernel", "tests/v21-kernel/kernel-v21.test.mjs"],
    ["v21-rpc", "tests/v21-rpc/rpc-v21.test.mjs"],
    ["v21-do", "tests/v21-do/do-v21.test.mjs"],
    ["v21-integration", "tests/v21-integration/integration-v21.test.mjs"],
    ["v22-compiler", "tests/v22-compiler/compiler-v22.test.mjs"],
    ["v22-rules", "tests/v22-rules/rules-v22.test.mjs"],
    ["v22-model", "tests/v22-model/model-v22.test.mjs"],
    ["v22-runtime", "tests/v22-runtime/runtime-v22.test.mjs"],
    ["v22-release", "tests/v22-release/release-v22.test.mjs"],
    ["v22-interfaces", "tests/v22-interfaces/interfaces-v22.test.mjs"],
    ["v22-acceptance-t01-t14", "tests/v22-acceptance/t01-t14.acceptance.test.mjs"],
  ];
  for (const [label, relPath] of v2Suites) {
    mustPass(results, `node --test ${relPath}`, process.execPath, ["--test", path.join(ROOT_DIR, relPath)], {
      env: { BW22_REQUIRE_INTEGRATED: "1" },
    });
  }

  // 5. Unpacked npm tarball CLI smoke test OUTSIDE the repository checkout
  const tmpPack = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v2-pack-"));
  const packTrustEnv = { BLOODWORKER_TRUST_DIR: path.join(tmpPack, "trust-keys") };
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

    mustPass(results, "unpacked doctor --json", process.execPath, [unpackedBin, "doctor", "--json"], { cwd: tmpPack, env: packTrustEnv, capture: true });
    mustPass(results, "unpacked capabilities --json", process.execPath, [unpackedBin, "capabilities", "--json"], { cwd: tmpPack, env: packTrustEnv, capture: true });
    mustPass(results, "unpacked print api", process.execPath, [unpackedBin, "print", "api", isolatedApp], { cwd: tmpPack, env: packTrustEnv, capture: true });
    mustPass(results, "unpacked plan --json", process.execPath, [unpackedBin, "plan", isolatedApp, "--json"], { cwd: tmpPack, env: packTrustEnv, capture: true });
    mustPass(results, "unpacked verify --json", process.execPath, [unpackedBin, "verify", isolatedApp, "--json"], { cwd: tmpPack, env: packTrustEnv, capture: true });
  } finally {
    fs.rmSync(tmpPack, { recursive: true, force: true });
  }

  // 5b. Final Acceptance Question empirical proof via CLI `release check` (control PASS exit=0 vs no-receipt FAIL exit=1)
  const tmpAccept = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v2-accept-"));
  const acceptTrustEnv = { BLOODWORKER_TRUST_DIR: path.join(tmpAccept, "trust-keys") };
  try {
    const controlCopy = path.join(tmpAccept, "control");
    const brokenCopy = path.join(tmpAccept, "no-receipt");
    fs.cpSync(path.join(ROOT_DIR, "examples", "verified-commerce-fabric"), controlCopy, {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}.drippy`) && !src.includes(`${path.sep}.wrangler`),
    });
    fs.cpSync(controlCopy, brokenCopy, { recursive: true });
    const invFile = path.join(brokenCopy, "services", "inventory", "service.blood");
    const origInv = fs.readFileSync(invFile, "utf8");
    const receiptInsertNeedle =
      ',{\\"sql\\":\\"INSERT INTO inventory_receipts (id, idem_key, tenant_id, order_id, sku, qty, status, note) VALUES (?, ?, ?, ?, ?, ?, \'reserved\', \'\')\\",\\"params\\":[\\"${drippy_json_escape(res_id)}\\",\\"${drippy_json_escape(idem_key)}\\",\\"${drippy_json_escape(tenant_id)}\\",\\"${drippy_json_escape(order_id)}\\",\\"${drippy_json_escape(sku)}\\",${qty}]}';
    assert.ok(origInv.includes(receiptInsertNeedle), "Expected inventory_receipts INSERT in inventory/service.blood");
    const mutatedInv = origInv
      .replace(receiptInsertNeedle, "")
      .replace('assert step0.body.contains("inventory_receipts")', 'assert step0.body.contains("inventory_stock")');
    fs.writeFileSync(invFile, mutatedInv, "utf8");

    const cliBin = path.join(ROOT_DIR, "bin", "bloodworker.mjs");
    const ctlVerify = mustPass(
      results,
      "acceptance control verify --fabric --strict --e2e --json",
      process.execPath,
      [cliBin, "verify", controlCopy, "--fabric", "--strict", "--e2e", "--json"],
      { env: acceptTrustEnv, capture: true }
    );
    const ctlJson = JSON.parse(ctlVerify.stdout);
    assert.equal(ctlJson.ok, true);
    assert.equal(ctlJson.localCandidate, true);

    const ctlCheck = mustPass(
      results,
      "acceptance control release check --target local (exit=0)",
      process.execPath,
      [cliBin, "release", "check", "--run", ctlJson.runId, "--dir", controlCopy, "--target", "local", "--json"],
      { env: acceptTrustEnv, capture: true }
    );
    const ctlCheckJson = JSON.parse(ctlCheck.stdout);
    assert.equal(ctlCheckJson.ok, true);
    assert.equal(ctlCheckJson.status, "PASS");

    const brkVerify = runStep(
      "acceptance no-receipt verify --fabric --strict --e2e --json",
      process.execPath,
      [cliBin, "verify", brokenCopy, "--fabric", "--strict", "--e2e", "--json"],
      { env: acceptTrustEnv, capture: true }
    );
    assert.equal(brkVerify.ok, false, "no-receipt MUST exit nonzero from verify");
    assert.ok(
      brkVerify.stdout.trim().length > 0,
      `no-receipt verify emitted empty stdout (exit=${brkVerify.exitCode}, stderr=${brkVerify.stderr.slice(0, 1000)})`
    );
    const brkJson = JSON.parse(brkVerify.stdout);
    assert.equal(brkJson.ok, false);
    assert.equal(brkJson.localCandidate, false);

    const brkCheck = runStep(
      "acceptance no-receipt release check --target local (exit=1)",
      process.execPath,
      [cliBin, "release", "check", "--run", brkJson.runId, "--dir", brokenCopy, "--target", "local", "--json"],
      { env: acceptTrustEnv, capture: true }
    );
    assert.equal(brkCheck.ok, false, "no-receipt MUST fail release check");
    assert.equal(brkCheck.exitCode, 1, "no-receipt release check MUST exit 1");
    assert.ok(
      brkCheck.stdout.trim().length > 0,
      `no-receipt release check emitted empty stdout (exit=${brkCheck.exitCode}, stderr=${brkCheck.stderr.slice(0, 1000)})`
    );
    const brkCheckJson = JSON.parse(brkCheck.stdout);
    assert.equal(brkCheckJson.ok, false);
    assert.equal(brkCheckJson.wroteExternal, false);
    results.push({ label: "acceptance-final-question-control-vs-no-receipt", ok: true, exitCode: 0, durationMs: brkVerify.durationMs + brkCheck.durationMs });
    console.log(`PASS [acceptance-final-question-control-vs-no-receipt] (control=${ctlJson.runId} exit=0 PASS, no-receipt=${brkJson.runId} exit=1 FAIL)`);
  } finally {
    fs.rmSync(tmpAccept, { recursive: true, force: true });
  }

  // 6. Summary JSON
  const summary = {
    ok: true,
    version: "2.2.0",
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
