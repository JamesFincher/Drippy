import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { verifyFabricWorkspaceLive } from "../../cli/fabric.mjs";
import { loadRunEvidence } from "../../cli/evidence/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const FABRIC_DIR = path.join(REPO_ROOT, "examples", "verified-commerce-fabric");

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === ".bw" || entry.name === ".wrangler") continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

describe("BloodWorker 2.0 Queue F3: 4-Worker Verified Commerce, Slappcard & Intake Fabric (FAB-01..FAB-14)", () => {
  it("1. Full verifyFabricWorkspaceLive passes FAB-01..FAB-14, Slappcard, intake, and exercises every declared edge", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-v2-commerce-live-"));
    try {
      copyDirRecursive(FABRIC_DIR, tmpDir);
      const res = await verifyFabricWorkspaceLive(tmpDir, {
        e2e: true,
        strict: true,
        quiet: true,
        repoRoot: REPO_ROOT,
      });

    assert.equal(res.ok, true, `Expected verifyFabricWorkspaceLive ok=true, got error=${res.report?.error}`);
    assert.equal(res.report.ok, true);
    assert.equal(res.report.stagingEligible, false, "stagingEligible MUST remain false without staging evidence (G7)");
    assert.equal(res.report.productionEligible, false, "productionEligible MUST remain false without prod evidence (G8)");

    // Verify all 4 services booted and passed static checks under tiered WASM gzip limits
    assert.deepEqual(res.deployOrder, ["inventory", "fulfillment", "orders", "gateway"]);
    assert.equal(res.report.services.length, 4);
    for (const svc of res.report.services) {
      assert.equal(svc.profile, "verified");
      assert.equal(svc.bloodLint.count, 0, `${svc.service} must have 0 lint findings`);
      assert.equal(svc.bloodTest.failed, 0, `${svc.service} must have 0 failed blood tests`);
      assert.ok(
        svc.wasm.gzipBytes <= 256_000,
        `${svc.service} WASM gzip (${svc.wasm.gzipBytes}B) exceeds 256,000B limit`
      );
    }

    // Verify EVERY scenario FAB-01..FAB-14 + SLAPPCARD-PILOT + SELF-HOSTED-INTAKE passed
    const verdictsById = new Map((res.report.scenarioVerdicts || []).map((v) => [v.id, v]));
    const requiredScenarios = [
      "FAB-01",
      "FAB-02",
      "FAB-03",
      "FAB-04",
      "FAB-05",
      "FAB-06",
      "FAB-07",
      "FAB-08",
      "FAB-09",
      "FAB-10",
      "FAB-11",
      "FAB-12",
      "FAB-13",
      "FAB-14",
      "SLAPPCARD-PILOT",
      "SELF-HOSTED-INTAKE",
    ];
    for (const id of requiredScenarios) {
      const v = verdictsById.get(id);
      assert.ok(v, `Missing verdict for scenario '${id}'`);
      assert.equal(v.status, "PASS", `Scenario '${id}' failed: ${JSON.stringify(v)}`);
    }

    // Verify EVERY declared edge in fabric.blood has callCount >= 1
    assert.ok(res.report.edgeExecutions.length >= 12, "Expected all 12 declared fabric edges");
    for (const edge of res.report.edgeExecutions) {
      assert.ok(
        edge.callCount >= 1,
        `Declared edge '${edge.edgeId}' had zero executions (callCount=${edge.callCount})`
      );
    }

    // Verify immutable evidence record & gates
    const evidence = loadRunEvidence(tmpDir, res.runId);
    assert.ok(evidence, "Expected immutable run evidence.json");
    assert.equal(evidence.gates.G1.status, "PASS");
    assert.equal(evidence.gates.G2.status, "PASS");
    assert.equal(evidence.gates.G3.status, "PASS");
    assert.equal(evidence.gates.G4.status, "PASS");
    assert.equal(evidence.gates.G5.status, "PASS");
    assert.equal(evidence.gates.G6.status, "PASS");
    assert.equal(evidence.obligationsSummary.valid, true);
    assert.deepEqual(evidence.obligationsSummary.observedIds, [
      "INV-FABRIC-01",
      "INV-INTAKE-01",
      "INV-RESERVE-01",
      "INV-SLAPPCARD-01",
    ]);
    assert.deepEqual(
      (evidence.obligations || []).map((o) => ({ id: o.id, status: o.status })).sort((a, b) => a.id.localeCompare(b.id)),
      [
        { id: "INV-FABRIC-01", status: "PASS" },
        { id: "INV-INTAKE-01", status: "PASS" },
        { id: "INV-RESERVE-01", status: "PASS" },
        { id: "INV-SLAPPCARD-01", status: "PASS" },
      ]
    );

    // Note: Once Coordinator promotes `cloudflare-queue.support.localVerification` to `true`
    // in `cli/capabilities/registry.mjs` upon merging FAB-14's passing evidence, G0 becomes PASS
    // and `localCandidate` becomes `true`.
    assert.equal(res.report.localCandidate, true, "Expected localCandidate=true (requires cloudflare-queue localVerification=true in registry.mjs)");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("2. Independent no-receipt negative control catches HTTP 201 without durable receipt row via node:sqlite", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-v2-no-receipt-neg-"));
    try {
      copyDirRecursive(FABRIC_DIR, tmpDir);

      // Mutate inventory/service.blood to debit stock and return schema-valid HTTP 201
      // WITHOUT inserting a durable row into `inventory_receipts`!
      const invFile = path.join(tmpDir, "services", "inventory", "service.blood");
      const origInv = fs.readFileSync(invFile, "utf8");
      const receiptInsertNeedle =
        ',{\\"sql\\":\\"INSERT INTO inventory_receipts (id, idem_key, tenant_id, order_id, sku, qty, status, note) VALUES (?, ?, ?, ?, ?, ?, \'reserved\', \'\')\\",\\"params\\":[\\"${bw_json_escape(res_id)}\\",\\"${bw_json_escape(idem_key)}\\",\\"${bw_json_escape(tenant_id)}\\",\\"${bw_json_escape(order_id)}\\",\\"${bw_json_escape(sku)}\\",${qty}]}';
      assert.ok(origInv.includes(receiptInsertNeedle), "Expected inventory_receipts INSERT statement in inventory/service.blood");
      let mutatedInv = origInv.replace(receiptInsertNeedle, "");
      // Also adjust unit test inside inventory/service.blood so static build passes and the bug reaches live workerd!
      mutatedInv = mutatedInv.replace(
        'assert step0.body.contains("inventory_receipts")',
        'assert step0.body.contains("inventory_stock")'
      );
      fs.writeFileSync(invFile, mutatedInv, "utf8");

      const negRes = await verifyFabricWorkspaceLive(tmpDir, {
        e2e: true,
        strict: true,
        quiet: true,
        repoRoot: REPO_ROOT,
      });

      assert.equal(negRes.ok, false, "no-receipt mutant MUST fail verifyFabricWorkspaceLive");
      assert.equal(negRes.report.ok, false);
      assert.equal(negRes.report.localCandidate, false, "no-receipt mutant MUST have localCandidate=false");

      const fab01Verdict = (negRes.report.scenarioVerdicts || []).find((v) => v.id === "FAB-01");
      assert.ok(fab01Verdict, "Expected FAB-01 verdict on no-receipt mutant");
      assert.equal(fab01Verdict.status, "FAIL", "FAB-01 must FAIL when receipt row is missing");
      assert.equal(fab01Verdict.persistedReceipts, 0, "Independent node:sqlite observer must see 0 receipts");
      assert.equal(fab01Verdict.persistedStockAvailable, 8, "Stock debit occurred while receipt was omitted");
      assert.ok(
        Array.isArray(fab01Verdict.reserveOracleViolations) &&
          fab01Verdict.reserveOracleViolations.includes("MISSING_RECEIPT"),
        `Expected MISSING_RECEIPT oracle violation, got ${JSON.stringify(fab01Verdict.reserveOracleViolations)}`
      );

      const negEvidence = loadRunEvidence(tmpDir, negRes.runId);
      assert.ok(negEvidence, "Expected failure evidence for negative control");
      assert.equal(negEvidence.localCandidate, false);
      assert.equal(negEvidence.gates.G3.status, "FAIL");
      const invOb = (negEvidence.obligations || []).find((o) => o.id === "INV-RESERVE-01");
      assert.ok(invOb, "Expected INV-RESERVE-01 obligation entry");
      assert.equal(invOb.status, "FAIL", "INV-RESERVE-01 MUST be FAIL on no-receipt mutant");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
