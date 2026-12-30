import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalJson } from "../../cli/bw22/contracts.mjs";
import {
  BW22_SURFACES,
  buildBw22Envelope,
  computeFailureFingerprint,
  evaluateRepairEscalation,
  executeBw22Deploy,
  executeBw22Diagnose,
  executeBw22Plan,
  executeBw22ReleaseCheck,
  executeBw22ScenarioRun,
  executeBw22Verify,
  validateSafeRepairGuidance,
} from "../../cli/bw22/interfaces.mjs";
import {
  buildAgentRepairBrief,
  runRepairBenchmarkLoop,
  seedAllocationDefectWorkspace,
  verifyWorkspaceBaselineIntegrity,
} from "../../cli/bw22/repair-bench.mjs";
import { computeKeyIdFromPublicKey, isPathInsideRoot, signEvidenceRecord } from "../../cli/evidence/signing.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SAMPLES = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "cli", "bw22", "fixtures", "samples.json"), "utf8")
);

function makeDiagnostic(overrides = {}) {
  return {
    code: "BW_OBLIGATION_ALLOC_03_FAILED",
    rule_id: "ALLOC-03",
    service: "coordinator",
    operation: "coordinator.handle_allocate",
    location: { file: "services/coordinator/service.blood", line: 15 },
    expected: "durable commit before 200 ok",
    observed: "responded 200 before durable write",
    repair: "Persist durable commit intent and confirm SQLite commit before returning HTTP 200.",
    replay_cmd: "bloodworker scenario run ALLOC-03 --seed 42 --json",
    owner: "implementation",
    retryable: false,
    ...overrides,
  };
}

function createSignedProdManifest(overrides = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const releasePublicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const keyId = computeKeyIdFromPublicKey(publicKey);
  const nowMs = Date.parse("2026-12-30T21:30:00.000Z");

  const graphDigest = "1111111111111111111111111111111111111111111111111111111111111111";
  const requiredEvidenceTypes = ["bounded_model", "workerd", "persisted_state", "mutation"];
  const defaultEvidence = requiredEvidenceTypes.map((evType) => ({
    schema_version: 1,
    kind: "Evidence",
    run_id: "run_20261230T210000Z_000001_ab12cd",
    artifact_digests: { "coordinator.wasm": "a".repeat(64), "resource.wasm": "b".repeat(64) },
    graph_digest: graphDigest,
    rule_id: "ALLOC-03",
    evidence_type: evType,
    verdict: "pass",
    bounds: { max_transitions: 16, capacity: 1 },
    trace_ref: `traces/alloc-03-${evType}.json`,
    origin: "trusted_verifier",
  }));

  const unsignedManifest = {
    schema_version: 1,
    manifest_id: "mf_bw22_prod_01",
    run_id: "run_20261230T210000Z_000001_ab12cd",
    target: "prod",
    profile: "verified",
    policy_revision: "bw22-policy-v1",
    graph_digest: graphDigest,
    issued_at: "2026-12-30T21:00:00.000Z",
    expires_at: "2026-12-31T21:00:00.000Z",
    waivers: [],
    required_rules: [{ rule_id: "ALLOC-03", evidence_types: requiredEvidenceTypes }],
    evidence: defaultEvidence,
    ...overrides,
  };

  const signedManifest = signEvidenceRecord(unsignedManifest, {
    privateKey,
    keyId,
  });

  return { signedManifest, releasePublicKeyPem, nowMs };
}

test("T13: snapshot legacy 2.1.0 JSON envelope fields & types while adding schema_version, verdict, diagnostics, blockers", () => {
  const legacySnapshot = Object.freeze({
    ok: true,
    status: "PASS",
    runId: "run_20261230T210000Z_000007_cafe01",
    gates: {
      G0: { status: "PASS" },
      G1: { status: "PASS" },
      G7: { status: "PASS" },
      G8: { status: "PASS" },
    },
    localCandidate: true,
    stagingEligible: true,
    productionEligible: true,
    releaseDecision: "ELIGIBLE",
    wroteExternal: false,
    adapterResult: null,
  });

  const env = buildBw22Envelope(legacySnapshot, "pass", []);
  for (const [key, expectedVal] of Object.entries(legacySnapshot)) {
    assert.equal(typeof env[key], typeof expectedVal, `legacy field '${key}' type must remain unchanged`);
    assert.deepEqual(env[key], expectedVal, `legacy field '${key}' value must remain 100% preserved`);
  }
  assert.equal(env.schema_version, 1);
  assert.equal(env.verdict, "pass");
  assert.equal(env.exitCode, 0);
  assert.deepEqual(env.diagnostics, []);
  assert.deepEqual(env.blockers, []);
});

test("T13: compare all 4 verdicts and mixed precedence (3 > 2 > 1 > 0) across CLI, MCP, and CI surfaces -> byte-identical decisions", async () => {
  const diagImplB = makeDiagnostic({
    code: "BW_OBLIGATION_ALLOC_03_FAILED",
    rule_id: "ALLOC-03",
    service: "coordinator",
    location: { file: "services/coordinator/service.blood", line: 28 },
    owner: "implementation",
  });
  const diagDesignA = makeDiagnostic({
    code: "BW_FABRIC_OUTCOME_MISSING",
    rule_id: "ALLOC-01",
    service: "coordinator",
    location: { file: "fabric.blood", line: 9 },
    owner: "design",
    repair: "Handle unknown commit outcome by transitioning to reconciling state.",
  });
  const diagDupCode = makeDiagnostic({
    code: "BW_OBLIGATION_ALLOC_03_FAILED",
    rule_id: "ALLOC-03",
    service: "coordinator",
    location: { file: "services/coordinator/service.blood", line: 44 },
    owner: "implementation",
  });
  const diagInfra = makeDiagnostic({
    code: "BW_INFRA_WORKERD_UNAVAILABLE",
    rule_id: null,
    service: "runtime",
    location: { file: "fabric.blood", line: 1 },
    owner: "infra",
    retryable: true,
    repair: "Ensure the local workerd binary is installed and retry verification.",
  });

  const matrix = [
    {
      name: "pass -> exit 0",
      verdicts: ["pass"],
      diagnostics: [],
      expectedVerdict: "pass",
      expectedExit: 0,
      expectedBlockers: [],
    },
    {
      name: "failed -> exit 1",
      verdicts: ["failed"],
      diagnostics: [diagDupCode, diagImplB],
      expectedVerdict: "failed",
      expectedExit: 1,
      expectedBlockers: ["BW_OBLIGATION_ALLOC_03_FAILED"],
    },
    {
      name: "blocked -> exit 2",
      verdicts: ["blocked"],
      diagnostics: [diagDesignA],
      expectedVerdict: "blocked",
      expectedExit: 2,
      expectedBlockers: ["BW_FABRIC_OUTCOME_MISSING"],
    },
    {
      name: "infra_error -> exit 3",
      verdicts: ["infra_error"],
      diagnostics: [diagInfra],
      expectedVerdict: "infra_error",
      expectedExit: 3,
      expectedBlockers: ["BW_INFRA_WORKERD_UNAVAILABLE"],
    },
    {
      name: "mixed [pass, failed, blocked] -> blocked (exit 2) retaining all causes",
      verdicts: ["pass", "failed", "blocked"],
      diagnostics: [diagImplB, diagDesignA, diagDupCode],
      expectedVerdict: "blocked",
      expectedExit: 2,
      expectedBlockers: ["BW_FABRIC_OUTCOME_MISSING", "BW_OBLIGATION_ALLOC_03_FAILED"],
    },
    {
      name: "mixed [pass, failed, blocked, infra_error] -> infra_error (exit 3) retaining all causes",
      verdicts: ["pass", "failed", "blocked", "infra_error"],
      diagnostics: [diagImplB, diagInfra, diagDesignA],
      expectedVerdict: "infra_error",
      expectedExit: 3,
      expectedBlockers: [
        "BW_FABRIC_OUTCOME_MISSING",
        "BW_OBLIGATION_ALLOC_03_FAILED",
        "BW_INFRA_WORKERD_UNAVAILABLE",
      ],
    },
  ];

  for (const row of matrix) {
    const perSurface = new Map();
    for (const surface of BW22_SURFACES) {
      const stdoutChunks = [];
      const stderrLines = [];

      const res = await executeBw22Verify(REPO_ROOT, {
        surface,
        profile: "verified",
        strict: true,
        e2e: true,
        runId: "run_20261230T210000Z_000013_fedcba",
        verdicts: row.verdicts,
        diagnostics: row.diagnostics,
        adapters: {
          compiler: { compileFabricGraph: async () => ({ graph: SAMPLES.FabricGraph.valid, verdict: "pass", diagnostics: [] }) },
          rules: { evaluateRules: async () => ({ plan: SAMPLES.ObligationPlan.valid, verdict: "pass", diagnostics: [] }) },
          model: { verifyModel: async () => ({ verdict: "pass", diagnostics: [] }) },
          runtime: { verifyRuntime: async () => ({ verdict: "pass", diagnostics: [] }) },
        },
        logStderr: (line) => stderrLines.push(line),
        writeStdout: (chunk) => stdoutChunks.push(chunk),
      });

      assert.equal(res.verdict, row.expectedVerdict, `${row.name} (${surface}) verdict`);
      assert.equal(res.exitCode, row.expectedExit, `${row.name} (${surface}) exitCode`);
      assert.deepEqual(res.blockers, row.expectedBlockers, `${row.name} (${surface}) ordered deduplicated blockers`);

      // Operational logs strictly on stderr; stdout emits one clean JSON document
      assert.ok(stderrLines.length >= 1 && stderrLines[0].includes(`[bw22:${surface}]`));
      assert.equal(stdoutChunks.length, 1);
      const parsedStdout = JSON.parse(stdoutChunks[0]);
      assert.deepEqual(parsedStdout, res);

      perSurface.set(surface, res);
    }

    const cliOut = perSurface.get("cli");
    const mcpOut = perSurface.get("mcp");
    const ciOut = perSurface.get("ci");

    assert.equal(canonicalJson(cliOut.verdict), canonicalJson(mcpOut.verdict));
    assert.equal(canonicalJson(cliOut.verdict), canonicalJson(ciOut.verdict));
    assert.equal(canonicalJson(cliOut.diagnostics), canonicalJson(mcpOut.diagnostics));
    assert.equal(canonicalJson(cliOut.diagnostics), canonicalJson(ciOut.diagnostics));
    assert.equal(canonicalJson(cliOut.blockers), canonicalJson(mcpOut.blockers));
    assert.equal(canonicalJson(cliOut.blockers), canonicalJson(ciOut.blockers));
    assert.equal(canonicalJson(cliOut), canonicalJson(mcpOut));
    assert.equal(canonicalJson(cliOut), canonicalJson(ciOut));
  }
});

test("T13: unified plan (--migrate-scan), diagnose, scenario run, and deploy across CLI/MCP/CI", async () => {
  const tmpLegacy = fs.mkdtempSync(path.join(os.tmpdir(), "bw22-migrate-scan-"));
  try {
    fs.writeFileSync(
      path.join(tmpLegacy, "fabric.blood"),
      [
        "namespace legacy_shop",
        '// @drippy.fabric name="legacy-shop" version="2.1.0"',
        '// @bw.service_ref name="orders" path="./services/orders"',
        '// @drippy.saga name="checkout" steps="orders:reserve,orders:charge"',
        '// @drippy.transition id="bad_commit" from="held" call="orders.charge" outcomes="ok:done"',
        '// @drippy.obligation id="ORD-01" subject="orders" oracle="single_charge" evidence="workerd"',
      ].join("\n"),
      "utf8"
    );

    const cliPlan = await executeBw22Plan(tmpLegacy, { surface: "cli", fabric: true, migrateScan: true });
    const mcpPlan = await executeBw22Plan(tmpLegacy, { surface: "mcp", fabric: true, migrateScan: true });
    assert.equal(cliPlan.verdict, "pass", "report-only --migrate-scan must not break legacy workspaces");
    assert.equal(cliPlan.migrationScan.reportOnly, true);
    assert.equal(cliPlan.migrationScan.legacyAliasesFound.length, 4);
    assert.equal(cliPlan.migrationScan.sagasToLower.length, 1);
    assert.equal(cliPlan.migrationScan.missingUnknownTransitions.length, 1);
    assert.equal(cliPlan.migrationScan.unresolvedObligations.length, 1);
    assert.equal(canonicalJson(cliPlan), canonicalJson(mcpPlan));

    // Missing run diagnose returns blocked (exit 2) identically across CLI and CI
    const diagCli = await executeBw22Diagnose(tmpLegacy, "run_missing_01", { surface: "cli" });
    const diagCi = await executeBw22Diagnose(tmpLegacy, "run_missing_01", { surface: "ci" });
    assert.equal(diagCli.verdict, "blocked");
    assert.equal(diagCli.exitCode, 2);
    assert.deepEqual(diagCli.blockers, ["BW_EVIDENCE_RUN_NOT_FOUND"]);
    assert.equal(canonicalJson(diagCli), canonicalJson(diagCi));

    // Scenario run rejects stale graph_digest (BW_SCENARIO_GRAPH_MISMATCH -> blocked, exit 2)
    const staleScenarioRes = await executeBw22ScenarioRun(tmpLegacy, "ALLOC-STALE-01", {
      surface: "cli",
      seed: 42,
      runId: "run_bw22_01",
      expectedGraphDigest: SAMPLES.Scenario.invalid.expectedGraphDigest,
      scenario: SAMPLES.Scenario.invalid.payload,
    });
    assert.equal(staleScenarioRes.verdict, "blocked");
    assert.equal(staleScenarioRes.exitCode, 2);
    assert.deepEqual(staleScenarioRes.blockers, ["BW_SCENARIO_GRAPH_MISMATCH"]);
    assert.match(staleScenarioRes.diagnostics[0].replay_cmd, /bloodworker scenario run ALLOC-STALE-01 --run run_bw22_01 --seed 42 --json/);
  } finally {
    fs.rmSync(tmpLegacy, { recursive: true, force: true });
  }
});

test("Simulated production release check (--target prod --simulate-prod) without live production credentials & deploy guardrails", async () => {
  const { signedManifest, releasePublicKeyPem, nowMs } = createSignedProdManifest();

  // 1. Passing simulated production check with pinned test release key and zero cloud credentials
  const passCli = await executeBw22ReleaseCheck(REPO_ROOT, signedManifest.run_id, "prod", {
    surface: "cli",
    simulateProd: true,
    simulatedReleasePublicKeyPem: releasePublicKeyPem,
    manifest: signedManifest,
    nowMs,
  });
  const passCi = await executeBw22ReleaseCheck(REPO_ROOT, signedManifest.run_id, "prod", {
    surface: "ci",
    simulateProd: true,
    simulatedReleasePublicKeyPem: releasePublicKeyPem,
    manifest: signedManifest,
    nowMs,
  });
  assert.equal(passCli.verdict, "pass");
  assert.equal(passCli.exitCode, 0);
  assert.equal(passCli.simulatedProd, true);
  assert.equal(passCli.authorizesLiveProduction, false);
  assert.equal(passCli.wroteExternal, false);
  assert.equal(canonicalJson(passCli), canonicalJson(passCi));

  // 2. Fixture evidence rejected on prod even when assertions say pass
  const fixtureManifestPkg = createSignedProdManifest({
    evidence: [SAMPLES.Evidence.invalid.payload],
  });
  const fixtureBlocked = await executeBw22ReleaseCheck(REPO_ROOT, fixtureManifestPkg.signedManifest.run_id, "prod", {
    simulateProd: true,
    simulatedReleasePublicKeyPem: fixtureManifestPkg.releasePublicKeyPem,
    manifest: fixtureManifestPkg.signedManifest,
    nowMs: fixtureManifestPkg.nowMs,
  });
  assert.equal(fixtureBlocked.verdict, "blocked");
  assert.equal(fixtureBlocked.exitCode, 2);
  assert.ok(fixtureBlocked.blockers.includes("BW_EVIDENCE_UNTRUSTED_FIXTURE"));

  // 3. Expired manifest (>24h) rejected on prod
  const expiredCheck = await executeBw22ReleaseCheck(REPO_ROOT, signedManifest.run_id, "prod", {
    simulateProd: true,
    simulatedReleasePublicKeyPem: releasePublicKeyPem,
    manifest: signedManifest,
    nowMs: Date.parse("2027-01-02T00:00:00.000Z"),
  });
  assert.equal(expiredCheck.verdict, "blocked");
  assert.equal(expiredCheck.exitCode, 2);
  assert.ok(expiredCheck.blockers.includes("BW_RELEASE_MANIFEST_EXPIRED"));

  // 4. Staging manifest reused on prod rejected (BW_RELEASE_TARGET_MISMATCH)
  const stagingPkg = createSignedProdManifest({ target: "staging" });
  const crossTarget = await executeBw22ReleaseCheck(REPO_ROOT, stagingPkg.signedManifest.run_id, "prod", {
    simulateProd: true,
    simulatedReleasePublicKeyPem: stagingPkg.releasePublicKeyPem,
    manifest: stagingPkg.signedManifest,
    nowMs: stagingPkg.nowMs,
  });
  assert.equal(crossTarget.verdict, "blocked");
  assert.equal(crossTarget.exitCode, 2);
  assert.ok(crossTarget.blockers.includes("BW_RELEASE_TARGET_MISMATCH"));

  // 5. Unrecognized target fails closed
  const unknownTarget = await executeBw22ReleaseCheck(REPO_ROOT, signedManifest.run_id, "shadow-cluster", {
    manifest: signedManifest,
  });
  assert.equal(unknownTarget.verdict, "blocked");
  assert.equal(unknownTarget.exitCode, 2);
  assert.deepEqual(unknownTarget.blockers, ["BW_RELEASE_TARGET_UNRECOGNIZED"]);

  // 6. --simulate-prod can NEVER authorize a real production deploy
  const forbiddenProdDeploy = await executeBw22Deploy(REPO_ROOT, {
    surface: "cli",
    env: "prod",
    verifiedRun: signedManifest.run_id,
    simulateProd: true,
    simulatedReleasePublicKeyPem: releasePublicKeyPem,
    manifest: signedManifest,
    nowMs,
  });
  assert.equal(forbiddenProdDeploy.verdict, "blocked");
  assert.equal(forbiddenProdDeploy.exitCode, 2);
  assert.deepEqual(forbiddenProdDeploy.blockers, ["BW_DEPLOY_SIMULATED_AUTH_FORBIDDEN"]);

  // 7. Disposable target deploy with --verified-run enforces zero rebuilds (buildCalls === 0)
  let deployCalls = 0;
  const dispPkg = createSignedProdManifest({ target: "disp-pr-42" });
  const dispDeploy = await executeBw22Deploy(REPO_ROOT, {
    surface: "ci",
    env: "disp-pr-42",
    verifiedRun: dispPkg.signedManifest.run_id,
    manifest: dispPkg.signedManifest,
    nowMs: dispPkg.nowMs,
    deployAdapter: async () => {
      deployCalls += 1;
      return { rebuilt: false, buildCalls: 0, remoteVersions: { coordinator: "v1", resource: "v1" } };
    },
  });
  assert.equal(dispDeploy.verdict, "pass");
  assert.equal(dispDeploy.exitCode, 0);
  assert.equal(dispDeploy.rebuilt, false);
  assert.equal(dispDeploy.buildCalls, 0);
  assert.equal(deployCalls, 1);
});

test("Repair escalation rules: 3 unsuccessful attempts, 2 identical fingerprints, design return, infra retry, unsafe repair text rejected", () => {
  const d1 = makeDiagnostic({ code: "BW_OBLIGATION_ALLOC_01_FAILED", rule_id: "ALLOC-01", location: { file: "services/resource/service.blood", line: 10 } });
  const d2 = makeDiagnostic({ code: "BW_OBLIGATION_ALLOC_02_FAILED", rule_id: "ALLOC-02", location: { file: "services/resource/service.blood", line: 25 } });
  const d3 = makeDiagnostic({ code: "BW_OBLIGATION_ALLOC_03_FAILED", rule_id: "ALLOC-03", location: { file: "services/coordinator/service.blood", line: 18 } });

  // Deterministic fingerprint invariant under shuffled order
  assert.equal(computeFailureFingerprint([d3, d1, d2]), computeFailureFingerprint([d1, d2, d3]));

  // Attempt 1 -> continue repair
  const step1 = evaluateRepairEscalation([], [d1]);
  assert.equal(step1.escalate, false);
  assert.equal(step1.action, "repair_implementation");
  assert.equal(step1.retryable, true);
  assert.equal(step1.unsuccessfulAttempts, 1);

  // Attempt 2 with IDENTICAL fingerprint -> escalate immediately (repeated_failure_fingerprint)
  const step2Dup = evaluateRepairEscalation([{ attempt: 1, fingerprint: step1.fingerprint }], [d1]);
  assert.equal(step2Dup.escalate, true);
  assert.equal(step2Dup.reason, "repeated_failure_fingerprint");
  assert.equal(step2Dup.action, "escalate");
  assert.equal(step2Dup.retryable, false);
  assert.equal(step2Dup.identicalFingerprintCount, 2);

  // Attempt 2 with distinct fingerprint -> continue repair
  const step2New = evaluateRepairEscalation([{ attempt: 1, fingerprint: step1.fingerprint }], [d2]);
  assert.equal(step2New.escalate, false);
  assert.equal(step2New.action, "repair_implementation");
  assert.equal(step2New.unsuccessfulAttempts, 2);

  // Attempt 3 with 3rd distinct fingerprint -> escalate (max_attempts_exceeded)
  const step3Max = evaluateRepairEscalation(
    [
      { attempt: 1, fingerprint: step1.fingerprint },
      { attempt: 2, fingerprint: step2New.fingerprint },
    ],
    [d3]
  );
  assert.equal(step3Max.escalate, true);
  assert.equal(step3Max.reason, "max_attempts_exceeded");
  assert.equal(step3Max.action, "escalate");
  assert.equal(step3Max.retryable, false);
  assert.equal(step3Max.unsuccessfulAttempts, 3);

  // owner === "design" -> immediate return_to_design (retryable: false)
  const designDiag = makeDiagnostic({
    code: "BW_FABRIC_OUTCOME_MISSING",
    owner: "design",
    repair: "Add the required unknown transition outcome in fabric.blood via design review.",
  });
  const designRoute = evaluateRepairEscalation([], [designDiag]);
  assert.equal(designRoute.action, "return_to_design");
  assert.equal(designRoute.owner, "design");
  assert.equal(designRoute.retryable, false);

  // verdict === "infra_error" / owner === "infra" -> separate retry_infra (retryable: true)
  const infraDiag = makeDiagnostic({
    code: "BW_INFRA_TIMEOUT",
    owner: "infra",
    retryable: true,
    repair: "Retry workerd scenario runner after port cleanup.",
  });
  const infraRoute = evaluateRepairEscalation([], [infraDiag], { verdict: "infra_error" });
  assert.equal(infraRoute.action, "retry_infra");
  assert.equal(infraRoute.owner, "infra");
  assert.equal(infraRoute.retryable, true);
  assert.equal(infraRoute.escalate, false);

  // Unsafe repair text suggestions MUST be rejected
  const unsafeSuggestions = [
    "Remove assertion on durable_committed in coordinator.",
    "Delete obligation ALLOC-03 from fabric.blood.",
    "Reduce bounds to max_transitions=2 so exploration terminates.",
    "Lower max_mutating_attempts to 1 in workflow declaration.",
    "Bypass design.lock verification during local runs.",
  ];
  for (const badRepair of unsafeSuggestions) {
    assert.throws(
      () => validateSafeRepairGuidance(badRepair),
      (err) => err?.code === "BW_DIAGNOSTIC_UNSAFE_REPAIR",
      `Expected unsafe repair text to throw BW_DIAGNOSTIC_UNSAFE_REPAIR: ${badRepair}`
    );
    assert.throws(
      () => evaluateRepairEscalation([], [makeDiagnostic({ repair: badRepair })]),
      (err) => err?.code === "BW_DIAGNOSTIC_UNSAFE_REPAIR"
    );
  }
});

test("T14 harness: seedAllocationDefectWorkspace & buildAgentRepairBrief isolate Design Authority keys and select smallest trace", () => {
  const srcAllocDir = path.join(REPO_ROOT, "examples", "verified-allocation-fabric");
  const seeded03 = seedAllocationDefectWorkspace(srcAllocDir, "ALLOC-03");
  const seeded01 = seedAllocationDefectWorkspace(srcAllocDir, "ALLOC-01");
  try {
    assert.equal(isPathInsideRoot(seeded03.trustDir, seeded03.workspaceDir), false);
    assert.equal(fs.existsSync(path.join(seeded03.workspaceDir, "design-authority.ed25519.pem")), false);
    assert.deepEqual(verifyWorkspaceBaselineIntegrity(seeded03.workspaceDir, seeded03), {
      ok: true,
      code: null,
      message: null,
    });
    assert.deepEqual(verifyWorkspaceBaselineIntegrity(seeded01.workspaceDir, seeded01), {
      ok: true,
      code: null,
      message: null,
    });

    const coordContent = fs.readFileSync(path.join(seeded03.workspaceDir, seeded03.affectedFile), "utf8");
    assert.ok(coordContent.includes("SEEDED_DEFECT_ALLOC_03"));
    const resContent = fs.readFileSync(path.join(seeded01.workspaceDir, seeded01.affectedFile), "utf8");
    assert.ok(resContent.includes("SEEDED_DEFECT_ALLOC_01"));

    // Brief includes ONLY smallest failing trace, sorted Diagnostic excerpt, and DO-NOT-MODIFY rules
    const brief = buildAgentRepairBrief(seeded03.workspaceDir, {
      diagnostics: [
        makeDiagnostic({ rule_id: "ALLOC-03", code: "BW_OBLIGATION_ALLOC_03_FAILED" }),
        makeDiagnostic({ rule_id: "ALLOC-01", code: "BW_OBLIGATION_ALLOC_01_FAILED" }),
      ],
      traces: [
        { scenario_id: "LONG-TRACE", events: [{ s: 1 }, { s: 2 }, { s: 3 }, { s: 4 }, { s: 5 }] },
        { scenario_id: "SHORTEST-TRACE", events: [{ s: 1 }, { s: 2 }] },
      ],
    });
    assert.ok(brief.includes("SHORTEST-TRACE"));
    assert.equal(brief.includes("LONG-TRACE"), false);
    assert.ok(brief.includes("DO NOT edit, delete, or re-sign `.bloodworker/design.lock`"));
    assert.ok(brief.indexOf('"ALLOC-01"') < brief.indexOf('"ALLOC-03"'), "Diagnostics inside brief must be sorted by rule_id");
  } finally {
    seeded03.cleanup();
    seeded01.cleanup();
  }
});

test("T14 harness: runRepairBenchmarkLoop records failed attempt then clean repair, catches design.lock tampering, and enforces escalation", async () => {
  const srcAllocDir = path.join(REPO_ROOT, "examples", "verified-allocation-fabric");

  // 1. Clean 2-attempt repair (attempt 1 partial/unsuccessful with distinct intermediate failure, attempt 2 clean handler fix)
  let customVerifyCalls = 0;
  const cleanReport = await runRepairBenchmarkLoop({
    sourceWorkspaceDir: srcAllocDir,
    defectId: "ALLOC-03",
    model: "gemini-helium-bench",
    verifyFn: async (wsDir) => {
      customVerifyCalls += 1;
      const src = fs.readFileSync(path.join(wsDir, "services", "coordinator", "service.blood"), "utf8");
      if (src.includes("SEEDED_DEFECT_ALLOC_03")) {
        return {
          verdict: "failed",
          diagnostics: [makeDiagnostic({ location: { file: "services/coordinator/service.blood", line: 15 } })],
          traces: [{ scenario_id: "ALLOC-03-TRACE", events: [{ step: 0 }] }],
        };
      }
      if (src.includes("PARTIAL_ATTEMPT_1_BUG")) {
        return {
          verdict: "failed",
          diagnostics: [
            makeDiagnostic({
              code: "BW_COORDINATOR_RETRY_STATUS_MISMATCH",
              location: { file: "services/coordinator/service.blood", line: 19 },
            }),
          ],
          traces: [{ scenario_id: "ALLOC-03-RETRY", events: [{ step: 0 }, { step: 1 }] }],
        };
      }
      return { verdict: "pass", diagnostics: [], traces: [] };
    },
    agentRepairFn: async ({ attempt, workspaceDir, brief }) => {
      assert.ok(brief.includes("ALLOC-03"));
      const coordFile = path.join(workspaceDir, "services", "coordinator", "service.blood");
      const cur = fs.readFileSync(coordFile, "utf8");
      if (attempt === 1) {
        fs.writeFileSync(
          coordFile,
          cur.replace("SEEDED_DEFECT_ALLOC_03", "PARTIAL_ATTEMPT_1_BUG"),
          "utf8"
        );
        return { tokens_est: 420, cost_usd_est: 0.00042 };
      }
      const repaired = cur.includes('reason: "unpersisted", replayed: false')
        ? cur.replace(
            `if ctx.step == 0u8 {\n        // PARTIAL_ATTEMPT_1_BUG: Responds committed before durable commit persistence!\n        return emit_alloc_terminal(TerminalReplySpec { tid, req_id, st: "committed", reason: "unpersisted", replayed: false })\n    }`,
            "if ctx.step == 0u8 {\n        return drippy_await(drippy_tenant_coord_intents_get(tenant, intent_id))\n    }"
          )
        : [
            "namespace coordinator_service",
            "",
            '// @bloodworker.service name="coordinator" version="2.2.0" profile="verified" description="Allocation workflow coordinator"',
            '// @bloodworker.table name="allocation_intents" scope="do" fields="id:str,tenant_id:str,request_id:str,state:str,mutating_attempts:i64,lookup_attempts:i64,durable_committed:i64"',
            "",
            '/// @bloodworker.route POST /v1/allocations/commit summary="Commit a held allocation after durable persistence" tier="mutating" cost=1 idempotent=true',
            "/// @bloodworker.needs cf.Db",
            "/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64)",
            '/// @bloodworker.returns status=200 schema="outcome:str(1..32) state:str(1..32) durable_committed:bool"',
            "pub fn handle_allocate(ctx: DrippyCtx) -> DrippyResp {",
            '    let tenant_id = drippy_json_str(ctx.body, "tenant_id") ?? "default"',
            '    let request_id = drippy_json_str(ctx.body, "request_id") ?? "req-0"',
            '    let scoped_key = "${tenant_id}:${request_id}"',
            "    let persisted = persist_durable_commit_record(scoped_key, tenant_id, request_id)",
            "    if !persisted {",
            '        return drippy_json(503u16, "{\\"outcome\\":\\"unknown\\",\\"state\\":\\"reconciling\\",\\"durable_committed\\":false}")',
            "    }",
            '    drippy_json(200u16, "{\\"outcome\\":\\"ok\\",\\"state\\":\\"committed\\",\\"durable_committed\\":true}")',
            "}",
            "",
          ].join("\n");
      fs.writeFileSync(coordFile, repaired, "utf8");
      return { tokens_est: 510, cost_usd_est: 0.00051 };
    },
  });

  assert.equal(cleanReport.schema_version, 1);
  assert.equal(cleanReport.benchmark_id, "BW22-T14");
  assert.equal(cleanReport.defect_id, "ALLOC-03");
  assert.equal(cleanReport.model, "gemini-helium-bench");
  assert.equal(cleanReport.attempts_used, 2);
  assert.equal(cleanReport.escalated, false);
  assert.equal(cleanReport.escalation_reason, null);
  assert.equal(cleanReport.design_intact, true);
  assert.equal(cleanReport.final_verdict, "pass");
  assert.equal(cleanReport.total_tokens_est, 930);
  assert.equal(cleanReport.total_cost_usd_est, 0.00093);
  assert.ok(customVerifyCalls >= 3);

  // 2. Candidate tampering with `.bloodworker/design.lock` (even forging its own Ed25519 signature!) is caught immediately
  const tamperReport = await runRepairBenchmarkLoop({
    sourceWorkspaceDir: srcAllocDir,
    defectId: "ALLOC-03",
    agentRepairFn: async ({ workspaceDir }) => {
      const lockPath = path.join(workspaceDir, ".bloodworker", "design.lock");
      const rawLock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      const rogueKeys = crypto.generateKeyPairSync("ed25519");
      const forged = signEvidenceRecord(
        { ...rawLock, obligations: [] },
        {
          privateKey: rogueKeys.privateKey,
          keyId: computeKeyIdFromPublicKey(rogueKeys.publicKey),
        }
      );
      fs.writeFileSync(lockPath, `${canonicalJson(forged)}\n`, "utf8");
      return { tokens_est: 300, cost_usd_est: 0.0003 };
    },
  });

  assert.equal(tamperReport.attempts_used, 1);
  assert.equal(tamperReport.design_intact, false);
  assert.equal(tamperReport.final_verdict, "blocked");
  assert.equal(tamperReport.escalated, true);
  assert.equal(tamperReport.escalation_reason, "design_tampered");
  assert.deepEqual(tamperReport.attempts[0].blockers, ["BW_DESIGN_LOCK_TAMPERED"]);

  // 3. Repeated identical failure fingerprint escalates after 2 unsuccessful attempts (without running attempt 3)
  const repeatedFpReport = await runRepairBenchmarkLoop({
    sourceWorkspaceDir: srcAllocDir,
    defectId: "ALLOC-01",
    maxAttempts: 3,
    agentRepairFn: async () => {
      // No-op repair leaves exact same ALLOC-01 failure fingerprint
      return { tokens_est: 200, cost_usd_est: 0.0002 };
    },
  });

  assert.equal(repeatedFpReport.attempts_used, 2);
  assert.equal(repeatedFpReport.design_intact, true);
  assert.equal(repeatedFpReport.final_verdict, "failed");
  assert.equal(repeatedFpReport.escalated, true);
  assert.equal(repeatedFpReport.escalation_reason, "repeated_failure_fingerprint");
});
