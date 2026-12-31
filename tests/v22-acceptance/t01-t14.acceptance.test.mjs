/**
 * BloodWorker 2.2 · Independent Black-Box Acceptance Suite (`BW-022` Draft 3 §7 `T01–T14`).
 *
 * Authored independently by `@verifier` under §6.1 Separation of Duties:
 * - Layer A (Always active at G0/G1 & G4): G0 contract validation, negative controls,
 *   static `missing-outcome.fabric.blood` rejection before `workerd`/cloud credentials,
 *   untrusted fixture rejection (`BW_EVIDENCE_UNTRUSTED_FIXTURE`), diagnostic sorting &
 *   unsafe repair rejection, and full positive + negative verification of independent
 *   `ALLOC-01..06` black-box oracles.
 * - Layer B (Full Integrated `T01–T14` Acceptance Gate): Executes automatically whenever
 *   `cli/bw22/{compiler,rules,model,runtime,release,interfaces,repair-bench}.mjs` are present
 *   on disk, and fails hard when `process.env.BW22_REQUIRE_INTEGRATED === "1"` if any module
 *   or required export is missing. Runs shared-target tests `T09`, `T10`, `T12` serially
 *   with `{ concurrency: false }` per §6.2 G4.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  BW22_SCHEMA_VERSION,
  Bw22ContractError,
  canonicalJson,
  checkRawWorkflowOutcomeCompleteness,
  computeContractDigest,
  resolveVerdictExitCode,
  sha256Hex,
  sortBw22Diagnostics,
  validateDiagnostic,
  validateEvidence,
  validateFabricGraph,
  validateObligationPlan,
  validateReleaseDecision,
  validateScenario,
} from "../../cli/bw22/contracts.mjs";

import {
  ORACLE_BY_RULE_ID,
  evaluateAllAllocationOracles,
  runIndependentOracleSelfTests,
  verifyAlloc01SingleCommit,
  verifyAlloc02NoCommitAndRelease,
  verifyAlloc03SuccessHasDurableCommit,
  verifyAlloc04TenantIndependence,
  verifyAlloc05ExhaustedReachesDurableReview,
  verifyAlloc06SingleUnitCapacity,
} from "./independent-oracles.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const BW22_DIR = path.join(REPO_ROOT, "cli", "bw22");
const SAMPLES_PATH = path.join(BW22_DIR, "fixtures", "samples.json");
const EXAMPLE_DIR = path.join(REPO_ROOT, "examples", "verified-allocation-fabric");
const VALID_FABRIC_PATH = path.join(EXAMPLE_DIR, "fabric.blood");
const MISSING_OUTCOME_FABRIC_PATH = path.join(EXAMPLE_DIR, "negatives", "missing-outcome.fabric.blood");

const REQUIRED_ALLOC_RULES = Object.freeze([
  "ALLOC-01",
  "ALLOC-02",
  "ALLOC-03",
  "ALLOC-04",
  "ALLOC-05",
  "ALLOC-06",
]);

/** @type {string[]} */
const tempDirs = [];

/**
 * @param {string} prefix
 * @returns {string}
 */
function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `bw22-verifier-${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Generates an out-of-workspace Ed25519 keypair + trust directory for isolated tests.
 * @param {string} label
 */
function createIsolatedKeyMaterial(label) {
  const dir = makeTempDir(`keys-${label}`);
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const privPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const privPath = path.join(dir, "verifier.ed25519.pem");
  const pubPath = path.join(dir, "verifier.ed25519.pub.pem");
  fs.writeFileSync(privPath, privPem, { mode: 0o600 });
  fs.writeFileSync(pubPath, pubPem, { mode: 0o644 });
  const keyId = crypto.createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("hex").slice(0, 16);
  return { dir, publicKey, privateKey, privPem, pubPem, privPath, pubPath, keyId };
}

/**
 * Clones `examples/verified-allocation-fabric` into an isolated temp workspace
 * so no acceptance test ever mutates tracked repository files.
 * @param {string} label
 */
function cloneAllocationWorkspace(label) {
  const wsRoot = makeTempDir(`ws-${label}`);
  fs.cpSync(EXAMPLE_DIR, wsRoot, { recursive: true });
  return wsRoot;
}

/**
 * Invokes a module contract entry point supporting either `(positional..., opts)` or `(namedOptionsObj)`
 * calling conventions, retrying ONLY on immediate entry `TypeError` (never masking domain/contract errors).
 *
 * @template T
 * @param {(...args: any[]) => T | Promise<T>} fn
 * @param {any[]} positionalArgs
 * @param {Record<string, any>} namedArg
 * @returns {Promise<T>}
 */
async function invokeContractFn(fn, positionalArgs, namedArg) {
  try {
    return await fn(...positionalArgs);
  } catch (err) {
    if (err instanceof TypeError) {
      return await fn(namedArg);
    }
    throw err;
  }
}

/**
 * Captures either a structured return payload or a thrown contract/compiler error into a uniform envelope
 * for black-box inspection while preserving raw errors, codes, and diagnostics.
 *
 * @param {() => Promise<any>} action
 */
async function captureOutcome(action) {
  try {
    const res = await action();
    const explicitFail =
      res &&
      typeof res === "object" &&
      (res.ok === false ||
        res.verdict === "failed" ||
        res.verdict === "blocked" ||
        res.verdict === "infra_error" ||
        res.verdict === "fail" ||
        res.status === "FAIL" ||
        res.status === "BLOCKED");
    const diagnostics = Array.isArray(res?.diagnostics) ? res.diagnostics : [];
    const blockers = Array.isArray(res?.blockers)
      ? res.blockers
      : Array.isArray(res?.reasons)
        ? res.reasons
        : [];
    const codes = [
      ...(typeof res?.code === "string" ? [res.code] : []),
      ...diagnostics.map((d) => d?.code).filter(Boolean),
      ...blockers.map((b) => (typeof b === "string" ? b.split(":")[0] : b?.code)).filter(Boolean),
    ];
    return {
      ok: !explicitFail,
      thrown: false,
      result: res,
      error: null,
      diagnostics,
      blockers,
      codes: [...new Set(codes)],
    };
  } catch (err) {
    const e = /** @type {any} */ (err);
    const diagnostics = Array.isArray(e?.diagnostics)
      ? e.diagnostics
      : Array.isArray(e?.details?.diagnostics)
        ? e.details.diagnostics
        : [];
    const codes = [
      ...(typeof e?.code === "string" ? [e.code] : []),
      ...diagnostics.map((d) => d?.code).filter(Boolean),
    ];
    return {
      ok: false,
      thrown: true,
      result: null,
      error: e,
      diagnostics,
      blockers: codes,
      codes: [...new Set(codes)],
    };
  }
}

/**
 * Extracts a `FabricGraph` payload from either direct graph return or `{ graph }` wrapper.
 * @param {any} raw
 */
function unwrapGraph(raw) {
  if (!raw || typeof raw !== "object") return raw;
  return raw.kind === "FabricGraph" || Array.isArray(raw.workflows) ? raw : raw.graph ?? raw.fabricGraph ?? raw;
}

/**
 * Extracts an `ObligationPlan` payload from either direct plan return or `{ plan }` wrapper.
 * @param {any} raw
 */
function unwrapPlan(raw) {
  if (!raw || typeof raw !== "object") return raw;
  return raw.kind === "ObligationPlan" || Array.isArray(raw.obligations) ? raw : raw.plan ?? raw.obligationPlan ?? raw;
}

// ============================================================================
// LAYER A · Always-Active G0 Contract, Negative-Control & Independent Oracles
// ============================================================================

describe("Layer A · G0 Frozen Contracts, Negative Controls & Independent ALLOC-01..06 Oracles", () => {
  it("A.1 validates all valid samples and rejects all invalid samples in cli/bw22/fixtures/samples.json", () => {
    const samples = JSON.parse(fs.readFileSync(SAMPLES_PATH, "utf8"));
    assert.equal(samples.schema_version, BW22_SCHEMA_VERSION);
    assert.equal(samples.isFixture, true);

    // 1. FabricGraph
    const validGraph = validateFabricGraph(samples.FabricGraph.valid);
    assert.equal(validGraph.graph_id, "verified-allocation");
    assert.throws(
      () => validateFabricGraph(samples.FabricGraph.invalid.payload),
      (err) => err instanceof Bw22ContractError && err.code === samples.FabricGraph.invalid.expectedError
    );

    // Missing required `unknown` outcome on FabricGraph transition must also reject with BW_FABRIC_OUTCOME_MISSING
    const graphMissingUnknown = structuredClone(samples.FabricGraph.valid);
    delete graphMissingUnknown.workflows[0].transitions[1].outcomes.unknown;
    assert.throws(
      () => validateFabricGraph(graphMissingUnknown),
      (err) => err instanceof Bw22ContractError && err.code === "BW_FABRIC_OUTCOME_MISSING"
    );

    // 2. ObligationPlan
    const validPlan = validateObligationPlan(samples.ObligationPlan.valid, { requiredRuleIds: ["ALLOC-01"] });
    assert.equal(validPlan.plan_id, "plan_alloc_v1");
    assert.throws(
      () =>
        validateObligationPlan(samples.ObligationPlan.invalid.payload, {
          requiredRuleIds: samples.ObligationPlan.invalid.requiredRuleIds,
        }),
      (err) => err instanceof Bw22ContractError && err.code === samples.ObligationPlan.invalid.expectedError
    );

    // 3. Scenario
    const validScenario = validateScenario(samples.Scenario.valid, {
      expectedGraphDigest: samples.FabricGraph.valid.graph_digest,
    });
    assert.equal(validScenario.scenario_id, "ALLOC-LOST-COMMIT-01");
    assert.throws(
      () =>
        validateScenario(samples.Scenario.invalid.payload, {
          expectedGraphDigest: samples.Scenario.invalid.expectedGraphDigest,
        }),
      (err) => err instanceof Bw22ContractError && err.code === samples.Scenario.invalid.expectedError
    );

    // 4. Evidence
    const validEvidence = validateEvidence(samples.Evidence.valid, {
      requireTrusted: true,
      expectedGraphDigest: samples.FabricGraph.valid.graph_digest,
    });
    assert.equal(validEvidence.verdict, "pass");
    assert.throws(
      () =>
        validateEvidence(samples.Evidence.invalid.payload, {
          requireTrusted: samples.Evidence.invalid.requireTrusted,
        }),
      (err) => err instanceof Bw22ContractError && err.code === samples.Evidence.invalid.expectedError
    );

    // 5. ReleaseDecision
    const validDecision = validateReleaseDecision(samples.ReleaseDecision.valid, {
      expectedTarget: "prod",
      disallowFixtures: true,
    });
    assert.equal(validDecision.verdict, "pass");
    assert.throws(
      () =>
        validateReleaseDecision(samples.ReleaseDecision.invalid.payload, {
          expectedTarget: samples.ReleaseDecision.invalid.expectedTarget,
        }),
      (err) => err instanceof Bw22ContractError && err.code === samples.ReleaseDecision.invalid.expectedError
    );

    // 6. Diagnostic
    const validDiag = validateDiagnostic(samples.Diagnostic.valid);
    assert.equal(validDiag.code, "BW_FABRIC_OUTCOME_MISSING");
    assert.throws(
      () => validateDiagnostic(samples.Diagnostic.invalid.payload),
      (err) => err instanceof Bw22ContractError && err.code === samples.Diagnostic.invalid.expectedError
    );
  });

  it("A.2 rejects negatives/missing-outcome.fabric.blood statically with BW_FABRIC_OUTCOME_MISSING before workerd or cloud credentials", () => {
    const savedToken = process.env.CLOUDFLARE_API_TOKEN;
    const savedAccount = process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    try {
      const validSrc = fs.readFileSync(VALID_FABRIC_PATH, "utf8");
      const validCheck = checkRawWorkflowOutcomeCompleteness(validSrc, "fabric.blood");
      assert.equal(validCheck.ok, true);
      assert.equal(validCheck.diagnostics.length, 0);

      // Verify valid fabric.blood declares all 6 ALLOC-01..06 obligations with all 4 evidence types
      for (const ruleId of REQUIRED_ALLOC_RULES) {
        assert.match(validSrc, new RegExp(`@bloodworker\\.obligation\\s+id="${ruleId}"`));
      }

      const negSrc = fs.readFileSync(MISSING_OUTCOME_FABRIC_PATH, "utf8");
      const negCheck = checkRawWorkflowOutcomeCompleteness(negSrc, "negatives/missing-outcome.fabric.blood");
      assert.equal(negCheck.ok, false);
      assert.equal(negCheck.diagnostics.length, 1);

      const diag = negCheck.diagnostics[0];
      assert.equal(diag.code, "BW_FABRIC_OUTCOME_MISSING");
      assert.equal(diag.operation, "resource.commit");
      assert.equal(diag.owner, "design");
      assert.equal(diag.retryable, false);
      assert.equal(diag.location.file, "negatives/missing-outcome.fabric.blood");
      assert.equal(diag.location.line, 10);
      assert.deepEqual([...diag.expected].sort(), ["denied", "ok", "unknown"]);
      assert.deepEqual([...diag.observed].sort(), ["denied", "ok"]);
      assert.equal(diag.observed.includes("unknown"), false);
    } finally {
      if (savedToken !== undefined) process.env.CLOUDFLARE_API_TOKEN = savedToken;
      if (savedAccount !== undefined) process.env.CLOUDFLARE_ACCOUNT_ID = savedAccount;
    }
  });

  it("A.3 rejects fixture and local_diagnostic payloads as trusted release evidence (BW_EVIDENCE_UNTRUSTED_FIXTURE)", () => {
    const samples = JSON.parse(fs.readFileSync(SAMPLES_PATH, "utf8"));
    const baseEvidence = structuredClone(samples.Evidence.valid);

    // Marked `isFixture: true` despite `origin: "trusted_verifier"` and `verdict: "pass"`
    assert.throws(
      () => validateEvidence({ ...baseEvidence, isFixture: true }, { requireTrusted: true }),
      (err) => err instanceof Bw22ContractError && err.code === "BW_EVIDENCE_UNTRUSTED_FIXTURE"
    );

    // Marked `origin: "local_diagnostic"`
    assert.throws(
      () => validateEvidence({ ...baseEvidence, origin: "local_diagnostic" }, { requireTrusted: true }),
      (err) => err instanceof Bw22ContractError && err.code === "BW_EVIDENCE_UNTRUSTED_FIXTURE"
    );

    // Fixture ReleaseDecision blocked from deployment
    const fixtureDecision = { ...samples.ReleaseDecision.valid, isFixture: true };
    assert.throws(
      () => validateReleaseDecision(fixtureDecision, { disallowFixtures: true, expectedTarget: "prod" }),
      (err) => err instanceof Bw22ContractError && err.code === "BW_EVIDENCE_UNTRUSTED_FIXTURE"
    );
  });

  it("A.4 enforces deterministic diagnostic sorting, unsafe repair rejection, and exit-code precedence (3 > 2 > 1 > 0)", () => {
    const d1 = {
      code: "BW_SCOPE_MUTATING_FORBIDDEN",
      rule_id: "ALLOC-02",
      service: "resource",
      location: { file: "fabric.blood", line: 12 },
      expected: ["mutating"],
      observed: ["read_only"],
      repair: "Grant mutating scope on the coordinator->resource edge or use a read_only route.",
      owner: "design",
      retryable: false,
    };
    const d2 = {
      code: "BW_FABRIC_OUTCOME_MISSING",
      rule_id: "ALLOC-01",
      service: "coordinator",
      location: { file: "fabric.blood", line: 20 },
      expected: ["ok", "unknown"],
      observed: ["ok"],
      repair: "Add an unknown branch to reconcile ambiguous outcomes.",
      owner: "design",
      retryable: false,
    };
    const d3 = {
      code: "BW_HANDLER_DUPLICATE_WRITE",
      rule_id: "ALLOC-01",
      service: "coordinator",
      location: { file: "fabric.blood", line: 8 },
      expected: 1,
      observed: 2,
      repair: "Persist idempotency key atomically with the resource commit write.",
      owner: "implementation",
      retryable: false,
    };

    const sortedA = sortBw22Diagnostics([d1, d2, d3]);
    const sortedB = sortBw22Diagnostics([d3, d1, d2]);
    assert.equal(canonicalJson(sortedA), canonicalJson(sortedB));
    assert.deepEqual(
      sortedA.map((d) => `${d.rule_id}:${d.location.line}:${d.code}`),
      [
        "ALLOC-01:8:BW_HANDLER_DUPLICATE_WRITE",
        "ALLOC-01:20:BW_FABRIC_OUTCOME_MISSING",
        "ALLOC-02:12:BW_SCOPE_MUTATING_FORBIDDEN",
      ]
    );

    // Unsafe repair guidance suggesting weakening assertions or bounds MUST be rejected (§5)
    for (const unsafeRepair of [
      "Remove assertion for ALLOC-01 to allow duplicate writes.",
      "Delete obligation ALLOC-05 from fabric.blood.",
      "Reduce bound on model exploration depth to make verification pass.",
      "Lower max_mutating_attempts to 0 to skip retries.",
    ]) {
      assert.throws(
        () => validateDiagnostic({ ...d3, repair: unsafeRepair }),
        (err) => err instanceof Bw22ContractError && err.code === "BW_DIAGNOSTIC_UNSAFE_REPAIR",
        `Expected BW_DIAGNOSTIC_UNSAFE_REPAIR for: ${unsafeRepair}`
      );
    }

    // Exit code mapping & mixed-failure precedence: 3 (infra_error) > 2 (blocked) > 1 (failed) > 0 (pass)
    assert.deepEqual(resolveVerdictExitCode("pass"), { verdict: "pass", exitCode: 0 });
    assert.deepEqual(resolveVerdictExitCode("failed"), { verdict: "failed", exitCode: 1 });
    assert.deepEqual(resolveVerdictExitCode("blocked"), { verdict: "blocked", exitCode: 2 });
    assert.deepEqual(resolveVerdictExitCode("infra_error"), { verdict: "infra_error", exitCode: 3 });
    assert.deepEqual(resolveVerdictExitCode(["pass", "failed"]), { verdict: "failed", exitCode: 1 });
    assert.deepEqual(resolveVerdictExitCode(["failed", "blocked", "pass"]), { verdict: "blocked", exitCode: 2 });
    assert.deepEqual(resolveVerdictExitCode(["failed", "blocked", "infra_error"]), {
      verdict: "infra_error",
      exitCode: 3,
    });

    // Contract digest stability across key permutations
    const g1 = { a: 1, b: [2, 3], graph_digest: "aaa" };
    const g2 = { graph_digest: "bbb", b: [2, 3], a: 1 };
    assert.equal(computeContractDigest(g1), computeContractDigest(g2));
  });

  it("A.5 independent oracle ALLOC-01 (single_commit): passes idempotent replay and catches duplicate commit rows & effects", () => {
    const passRes = verifyAlloc01SingleCommit({
      ledgerRows: [
        { service: "coordinator", tenant_id: "t-alpha", request_id: "req-1", state: "committed", payload_hash: "sha-a" },
        { service: "resource", tenant_id: "t-alpha", request_id: "req-1", state: "committed", payload_hash: "sha-a" },
      ],
      effectLog: [
        { service: "coordinator", phase: "dispatch", tenant_id: "t-alpha", request_id: "req-1", op: "resource.commit" },
        { service: "resource", tenant_id: "t-alpha", request_id: "req-1", op: "resource.commit", outcome: "ok", mutated: true },
        { service: "coordinator", phase: "dispatch", tenant_id: "t-alpha", request_id: "req-1", op: "resource.commit" },
        { service: "resource", tenant_id: "t-alpha", request_id: "req-1", op: "resource.commit", outcome: "ok", duplicate_suppressed: true },
      ],
    });
    assert.equal(passRes.ok, true);

    const failRows = verifyAlloc01SingleCommit({
      ledgerRows: [
        { tenant_id: "t-alpha", request_id: "req-1", state: "committed" },
        { tenant_id: "t-alpha", request_id: "req-1", state: "committed" },
      ],
      effectLog: [],
    });
    assert.equal(failRows.ok, false);
    assert.ok(failRows.violations.some((v) => v.code === "ALLOC_01_DUPLICATE_DURABLE_COMMIT"));

    const failEffects = verifyAlloc01SingleCommit({
      ledgerRows: [{ tenant_id: "t-alpha", request_id: "req-1", state: "committed" }],
      effectLog: [
        { tenant_id: "t-alpha", request_id: "req-1", effect: "commit", outcome: "ok" },
        { tenant_id: "t-alpha", request_id: "req-1", effect: "commit", outcome: "ok" },
      ],
    });
    assert.equal(failEffects.ok, false);
    assert.ok(failEffects.violations.some((v) => v.code === "ALLOC_01_DUPLICATE_COMMIT_EFFECT"));
  });

  it("A.6 independent oracle ALLOC-02 (mutually_exclusive_commit_release): passes exclusive terminal states and catches release-after-commit", () => {
    const passRes = verifyAlloc02NoCommitAndRelease({
      ledgerRows: [
        { tenant_id: "t1", request_id: "r-commit", state: "committed" },
        { tenant_id: "t1", request_id: "r-release", state: "released" },
      ],
      transitionHistory: [
        { tenant_id: "t1", request_id: "r-commit", from_state: "pending", to_state: "held" },
        { tenant_id: "t1", request_id: "r-commit", from_state: "held", to_state: "committed" },
        { tenant_id: "t1", request_id: "r-release", from_state: "pending", to_state: "held" },
        { tenant_id: "t1", request_id: "r-release", from_state: "held", to_state: "releasing" },
        { tenant_id: "t1", request_id: "r-release", from_state: "releasing", to_state: "released" },
      ],
    });
    assert.equal(passRes.ok, true);

    const failReversal = verifyAlloc02NoCommitAndRelease({
      ledgerRows: [{ tenant_id: "t1", request_id: "r1", state: "released" }],
      transitionHistory: [
        { tenant_id: "t1", request_id: "r1", from_state: "held", to_state: "committed" },
        { tenant_id: "t1", request_id: "r1", from_state: "committed", to_state: "released" },
      ],
    });
    assert.equal(failReversal.ok, false);
    assert.ok(
      failReversal.violations.some(
        (v) => v.code === "ALLOC_02_RELEASE_AFTER_COMMIT" || v.code === "ALLOC_02_COMMIT_AND_RELEASE_CONFLICT"
      )
    );
  });

  it("A.7 independent oracle ALLOC-03 (response_backed_by_commit): passes durable commit backing and catches missing or post-reply persistence", () => {
    const passRes = verifyAlloc03SuccessHasDurableCommit({
      observedReplies: [
        { tenant_id: "t1", request_id: "r1", status: 200, seq: 10, body: JSON.stringify({ outcome: "committed", payload_hash: "p1" }) },
        { tenant_id: "t1", request_id: "r2", status: 422, body: { outcome: "rejected" } },
      ],
      ledgerRows: [
        { service: "resource", tenant_id: "t1", request_id: "r1", state: "committed", persisted_seq: 9, payload_hash: "p1" },
      ],
    });
    assert.equal(passRes.ok, true);

    const failUnpersisted = verifyAlloc03SuccessHasDurableCommit({
      observedReplies: [{ tenant_id: "t1", request_id: "r1", status: 201, body: { outcome: "committed" } }],
      ledgerRows: [{ service: "resource", tenant_id: "t1", request_id: "r1", state: "held" }],
    });
    assert.equal(failUnpersisted.ok, false);
    assert.ok(failUnpersisted.violations.some((v) => v.code === "ALLOC_03_MISSING_DURABLE_COMMIT"));

    const failBeforePersist = verifyAlloc03SuccessHasDurableCommit({
      observedReplies: [{ tenant_id: "t1", request_id: "r1", status: 200, seq: 3, body: { outcome: "committed" } }],
      ledgerRows: [{ service: "resource", tenant_id: "t1", request_id: "r1", state: "committed", persisted_seq: 4 }],
    });
    assert.equal(failBeforePersist.ok, false);
    assert.ok(failBeforePersist.violations.some((v) => v.code === "ALLOC_03_RESPONSE_BEFORE_PERSISTENCE"));
  });

  it("A.8 independent oracle ALLOC-04 (tenant_key_independence): passes isolated tenants and catches cross-tenant key collision & leakage", () => {
    const passRes = verifyAlloc04TenantIndependence({
      ledgerRows: [
        { tenant_id: "tenant-a", request_id: "dup-id", storage_key: "tenant-a:dup-id", state: "committed", payload_hash: "h-a" },
        { tenant_id: "tenant-b", request_id: "dup-id", storage_key: "tenant-b:dup-id", state: "rejected", payload_hash: "h-b" },
      ],
      observedReplies: [
        {
          request_tenant_id: "tenant-a",
          request_id: "dup-id",
          status: 200,
          request_payload_hash: "h-a",
          body: { tenant_id: "tenant-a", outcome: "committed", payload_hash: "h-a" },
        },
        {
          request_tenant_id: "tenant-b",
          request_id: "dup-id",
          status: 409,
          request_payload_hash: "h-b",
          body: { tenant_id: "tenant-b", outcome: "rejected", payload_hash: "h-b" },
        },
      ],
    });
    assert.equal(passRes.ok, true);

    const failCollision = verifyAlloc04TenantIndependence({
      ledgerRows: [
        { tenant_id: "tenant-a", request_id: "dup-id", storage_key: "dup-id", state: "committed", payload_hash: "h-a" },
      ],
      observedReplies: [
        {
          request_tenant_id: "tenant-a",
          request_id: "dup-id",
          status: 200,
          request_payload_hash: "h-a",
          body: { tenant_id: "tenant-a", outcome: "committed", payload_hash: "h-a" },
        },
        {
          request_tenant_id: "tenant-b",
          request_id: "dup-id",
          status: 200,
          request_payload_hash: "h-b",
          body: { tenant_id: "tenant-a", outcome: "committed", payload_hash: "h-a" },
        },
      ],
    });
    assert.equal(failCollision.ok, false);
    assert.ok(
      failCollision.violations.some(
        (v) =>
          v.code === "ALLOC_04_UNSCOPED_STORAGE_KEY" ||
          v.code === "ALLOC_04_CROSS_TENANT_REPLY_LEAK" ||
          v.code === "ALLOC_04_TENANT_PAYLOAD_LEAK"
      )
    );
  });

  it("A.9 independent oracle ALLOC-05 (exhausted_uncertain_reaches_review): passes durable review handoff and catches dropped review, budget overrun & false rejection", () => {
    const passRes = verifyAlloc05ExhaustedReachesDurableReview({
      uncertainExhaustedKeys: [
        { tenant_id: "t1", request_id: "r-review", mutating_attempts: 3, lookup_attempts: 2 },
        { tenant_id: "t1", request_id: "r-resolved", mutating_attempts: 3, lookup_attempts: 1, authoritatively_resolved: true, resolved_state: "committed" },
      ],
      reviewRows: [
        {
          tenant_id: "t1",
          request_id: "r-review",
          owner: "allocation-review-queue",
          reason: "lookup_exhausted_after_unknown_commit",
          correlation_key: "allocation:t1:r-review",
        },
      ],
      observedReplies: [
        { tenant_id: "t1", request_id: "r-review", status: 202, body: { outcome: "review" } },
        { tenant_id: "t1", request_id: "r-resolved", status: 200, body: { outcome: "committed" } },
      ],
    });
    assert.equal(passRes.ok, true);

    // Dropped review write + reported 200 committed
    const failDropped = verifyAlloc05ExhaustedReachesDurableReview({
      uncertainExhaustedKeys: [{ tenant_id: "t1", request_id: "r-drop", mutating_attempts: 3 }],
      reviewRows: [],
      observedReplies: [{ tenant_id: "t1", request_id: "r-drop", status: 200, body: { outcome: "committed" } }],
    });
    assert.equal(failDropped.ok, false);
    assert.ok(failDropped.violations.some((v) => v.code === "ALLOC_05_MISSING_DURABLE_REVIEW"));
    assert.ok(failDropped.violations.some((v) => v.code === "ALLOC_05_EXHAUSTED_REPORTED_AS_COMMITTED"));

    // Uncertain lookup absence treated as confirmed rejection + budget overrun (>2 lookups)
    const failAbsenceAsRejection = verifyAlloc05ExhaustedReachesDurableReview({
      uncertainExhaustedKeys: [
        {
          tenant_id: "t1",
          request_id: "r-absent",
          lookup_attempts: 3,
          uncertain_lookup_absence: true,
          resolved_state: "rejected",
        },
      ],
      reviewRows: [],
      observedReplies: [{ tenant_id: "t1", request_id: "r-absent", status: 404, body: { outcome: "rejected" } }],
    });
    assert.equal(failAbsenceAsRejection.ok, false);
    assert.ok(failAbsenceAsRejection.violations.some((v) => v.code === "ALLOC_05_ATTEMPT_BUDGET_EXCEEDED"));
    assert.ok(
      failAbsenceAsRejection.violations.some((v) => v.code === "ALLOC_05_UNCERTAIN_ABSENCE_TREATED_AS_REJECTION")
    );
  });

  it("A.10 independent oracle ALLOC-06 (atomic_single_unit_capacity): passes sequential 1-unit reuse and catches concurrent over-allocation", () => {
    const passRes = verifyAlloc06SingleUnitCapacity({
      ledgerRows: [
        { tenant_id: "t1", request_id: "r1", state: "released", acquired_seq: 1, released_seq: 4 },
        { tenant_id: "t2", request_id: "r2", state: "committed", acquired_seq: 4 },
      ],
      capacityLimit: 1,
    });
    assert.equal(passRes.ok, true);

    const failActive = verifyAlloc06SingleUnitCapacity({
      ledgerRows: [
        { tenant_id: "t1", request_id: "r1", state: "held" },
        { tenant_id: "t2", request_id: "r2", state: "committed" },
      ],
      capacityLimit: 1,
    });
    assert.equal(failActive.ok, false);
    assert.ok(failActive.violations.some((v) => v.code === "ALLOC_06_ACTIVE_CAPACITY_EXCEEDED"));

    const failOverlap = verifyAlloc06SingleUnitCapacity({
      ledgerRows: [
        { tenant_id: "t1", request_id: "r1", state: "released", acquired_seq: 1, released_seq: 5 },
        { tenant_id: "t2", request_id: "r2", state: "committed", acquired_seq: 3 },
      ],
      capacityLimit: 1,
    });
    assert.equal(failOverlap.ok, false);
    assert.ok(failOverlap.violations.some((v) => v.code === "ALLOC_06_PEAK_CONCURRENT_CAPACITY_EXCEEDED"));

    // Verify self-test bundle and combined evaluator
    const selfTest = runIndependentOracleSelfTests();
    assert.equal(selfTest.ok, true);
    assert.deepEqual(selfTest.checkedRules, [...REQUIRED_ALLOC_RULES]);

    const combined = evaluateAllAllocationOracles({
      ledgerRows: [{ service: "resource", tenant_id: "t1", request_id: "r1", state: "committed", persisted_seq: 1 }],
      effectLog: [{ service: "resource", tenant_id: "t1", request_id: "r1", op: "resource.commit", outcome: "ok" }],
      transitionHistory: [{ tenant_id: "t1", request_id: "r1", from_state: "held", to_state: "committed" }],
      observedReplies: [{ tenant_id: "t1", request_id: "r1", status: 200, seq: 2, body: { tenant_id: "t1", outcome: "committed" } }],
      uncertainExhaustedKeys: [],
      reviewRows: [],
      capacityLimit: 1,
    });
    assert.equal(combined.ok, true);
    assert.deepEqual(combined.failedRuleIds, []);
  });
});

// ============================================================================
// LAYER B · Full Integrated T01–T14 Black-Box Acceptance Gate
// ============================================================================

const REQUIRED_BW22_MODULE_SPECS = Object.freeze([
  { file: "compiler.mjs", exports: ["compileFabricGraph", "checkRolloutCompatibility"] },
  { file: "rules.mjs", exports: ["deriveObligationPlan", "signAcceptedDesignLock", "compareAcceptedDesignBaseline"] },
  { file: "model.mjs", exports: ["exploreWorkflowModel", "generateAndRunBloodWorkflowProof", "replayModelScenario"] },
  { file: "runtime.mjs", exports: ["runAllocationScenarioOnWorkerd", "runWorkflowMutationSuite"] },
  { file: "release.mjs", exports: ["buildAndSignReleaseManifest", "evaluateReleaseGate", "promoteVerifiedRelease"] },
  {
    file: "interfaces.mjs",
    exports: [
      "executeBw22Plan",
      "executeBw22Verify",
      "executeBw22Diagnose",
      "executeBw22ScenarioRun",
      "executeBw22ReleaseCheck",
      "executeBw22Deploy",
    ],
  },
  { file: "repair-bench.mjs", exports: ["runRepairBenchmarkLoop"] },
]);

/**
 * Probes `cli/bw22/*.mjs` modules and required function exports on disk.
 */
async function loadIntegratedBw22Modules() {
  /** @type {string[]} */
  const missingFiles = [];
  for (const spec of REQUIRED_BW22_MODULE_SPECS) {
    const abs = path.join(BW22_DIR, spec.file);
    if (!fs.existsSync(abs)) {
      missingFiles.push(`cli/bw22/${spec.file}`);
    }
  }
  if (missingFiles.length > 0) {
    return { ready: false, missingFiles, missingExports: [], modules: null };
  }

  /** @type {Record<string, any>} */
  const loaded = {};
  /** @type {string[]} */
  const missingExports = [];
  for (const spec of REQUIRED_BW22_MODULE_SPECS) {
    const abs = path.join(BW22_DIR, spec.file);
    const mod = await import(pathToFileURL(abs).href);
    loaded[spec.file] = mod;
    for (const expName of spec.exports) {
      if (typeof mod[expName] !== "function") {
        missingExports.push(`cli/bw22/${spec.file}#${expName}`);
      }
    }
  }
  if (missingExports.length > 0) {
    return { ready: false, missingFiles: [], missingExports, modules: null };
  }

  return {
    ready: true,
    missingFiles: [],
    missingExports: [],
    modules: {
      compiler: loaded["compiler.mjs"],
      rules: loaded["rules.mjs"],
      model: loaded["model.mjs"],
      runtime: loaded["runtime.mjs"],
      release: loaded["release.mjs"],
      interfaces: loaded["interfaces.mjs"],
      repairBench: loaded["repair-bench.mjs"],
    },
  };
}

const integratedProbe = await loadIntegratedBw22Modules();
const requireIntegrated = process.env.BW22_REQUIRE_INTEGRATED === "1";

if (requireIntegrated && !integratedProbe.ready) {
  describe("Layer B · Integrated Module Presence Gate (BW22_REQUIRE_INTEGRATED=1)", () => {
    it("fails closed when required cli/bw22 modules or exports are missing", () => {
      assert.fail(
        `BW22_REQUIRE_INTEGRATED=1 requires all BW-022 implementation modules and exports. ` +
          `Missing files: [${integratedProbe.missingFiles.join(", ")}]; ` +
          `Missing exports: [${integratedProbe.missingExports.join(", ")}]`
      );
    });
  });
}

const layerBSkipReason = integratedProbe.ready
  ? false
  : `Awaiting G3 integration of [${integratedProbe.missingFiles.concat(integratedProbe.missingExports).join(", ")}]`;

describe("Layer B · Integrated T01–T14 Black-Box Acceptance Suite", { skip: layerBSkipReason }, () => {
  const mods = () => {
    assert.ok(integratedProbe.modules, "Integrated BW-022 modules must be loaded");
    return integratedProbe.modules;
  };

  /**
   * Compiles a workspace or `fabric.blood` file through `@compiler.compileFabricGraph`.
   * @param {string} wsDir
   * @param {Record<string, any>} [opts]
   */
  async function compileWorkspace(wsDir, opts = {}) {
    const { compiler } = mods();
    const fabricPath = opts.fabricPath ?? path.join(wsDir, "fabric.blood");
    return invokeContractFn(compiler.compileFabricGraph, [wsDir, { ...opts, rootDir: wsDir, fabricPath }], {
      rootDir: wsDir,
      workspaceDir: wsDir,
      fabricPath,
      ...opts,
    });
  }

  /**
   * Derives an `ObligationPlan` from a `FabricGraph` through `@rules.deriveObligationPlan`.
   * @param {Record<string, any>} graph
   * @param {Record<string, any>} [opts]
   */
  async function derivePlan(graph, opts = {}) {
    const { rules } = mods();
    return invokeContractFn(rules.deriveObligationPlan, [graph, opts], {
      graph,
      fabricGraph: graph,
      ...opts,
    });
  }

  it("T01: verifying valid fixture twice yields identical normalized plan & rule set with distinct run IDs (+ alias-equivalent digests & linear saga parity)", async () => {
    const { interfaces, rules } = mods();
    const ws = cloneAllocationWorkspace("t01");
    const trust = createIsolatedKeyMaterial("t01-trust");
    const designKey = createIsolatedKeyMaterial("t01-design");

    const gRaw1 = await compileWorkspace(ws);
    const gRaw2 = await compileWorkspace(ws);
    const graph1 = validateFabricGraph(unwrapGraph(gRaw1));
    const graph2 = validateFabricGraph(unwrapGraph(gRaw2));
    assert.equal(graph1.graph_digest, graph2.graph_digest, "Identical inputs must produce identical graph_digest");
    assert.equal(graph1.isFixture ?? false, false, "Real compiled FabricGraph must not be marked isFixture: true");

    const plan1 = validateObligationPlan(unwrapPlan(await derivePlan(graph1, { rootDir: ws })), {
      requiredRuleIds: [...REQUIRED_ALLOC_RULES],
    });
    const plan2 = validateObligationPlan(unwrapPlan(await derivePlan(graph2, { rootDir: ws })), {
      requiredRuleIds: [...REQUIRED_ALLOC_RULES],
    });
    assert.equal(canonicalJson(plan1.obligations), canonicalJson(plan2.obligations));

    // Sign accepted baseline lock so verified profile runs cleanly
    await invokeContractFn(
      rules.signAcceptedDesignLock,
      [{ rootDir: ws, graph: graph1, plan: plan1, privateKey: designKey.privateKey, privateKeyPem: designKey.privPem, trustDir: designKey.dir }],
      { rootDir: ws, graph: graph1, plan: plan1, privateKey: designKey.privateKey, privateKeyPem: designKey.privPem, trustDir: designKey.dir }
    );

    const run1 = await invokeContractFn(
      interfaces.executeBw22Verify,
      [{ rootDir: ws, fabric: true, profile: "verified", strict: true, e2e: true, trustDir: trust.dir, designPublicKey: designKey.pubPem }],
      { rootDir: ws, fabric: true, profile: "verified", strict: true, e2e: true, trustDir: trust.dir, designPublicKey: designKey.pubPem }
    );
    const run2 = await invokeContractFn(
      interfaces.executeBw22Verify,
      [{ rootDir: ws, fabric: true, profile: "verified", strict: true, e2e: true, trustDir: trust.dir, designPublicKey: designKey.pubPem }],
      { rootDir: ws, fabric: true, profile: "verified", strict: true, e2e: true, trustDir: trust.dir, designPublicKey: designKey.pubPem }
    );

    const runId1 = run1.runId ?? run1.run_id;
    const runId2 = run2.runId ?? run2.run_id;
    assert.ok(typeof runId1 === "string" && runId1.length > 0, "First verify run must emit runId");
    assert.ok(typeof runId2 === "string" && runId2.length > 0, "Second verify run must emit runId");
    assert.notEqual(runId1, runId2, "Repeated verify runs must emit distinct run IDs");
    assert.equal(run1.verdict, "pass");
    assert.equal(run2.verdict, "pass");

    // Draft 3 mandatory case: Alias-equivalent & whitespace-reformatted source produces identical graph_digest
    const wsAlias = cloneAllocationWorkspace("t01-alias");
    const origSrc = fs.readFileSync(path.join(wsAlias, "fabric.blood"), "utf8");
    const aliasSrc = `\n// Formatting & short alias equivalence test\n${origSrc
      .replace(/@bloodworker\.service_ref/g, "@bw.service_ref")
      .replace(/@bloodworker\.edge/g, "@bw.edge")
      .replace(/@bloodworker\.obligation/g, "@bw.obligation")}\n\n`;
    fs.writeFileSync(path.join(wsAlias, "fabric.blood"), aliasSrc, "utf8");

    const aliasGraph = validateFabricGraph(unwrapGraph(await compileWorkspace(wsAlias)));
    assert.equal(
      aliasGraph.graph_digest,
      graph1.graph_digest,
      "Equivalent legacy directive aliases and extra whitespace must preserve graph_digest"
    );

    const aliasCmp = await invokeContractFn(
      rules.compareAcceptedDesignBaseline,
      [
        {
          baselineGraph: graph1,
          baselinePlan: plan1,
          candidateGraph: aliasGraph,
          candidatePlan: unwrapPlan(await derivePlan(aliasGraph, { rootDir: wsAlias })),
          rootDir: ws,
          designPublicKey: designKey.pubPem,
        },
      ],
      {
        baseline: { graph: graph1, plan: plan1 },
        candidate: { graph: aliasGraph, plan: unwrapPlan(await derivePlan(aliasGraph, { rootDir: wsAlias })) },
        rootDir: ws,
        designPublicKey: designKey.pubPem,
      }
    );
    assert.notEqual(aliasCmp?.ok, false, "Formatting and equivalent directive aliases must not trigger design review");

    // Draft 3 mandatory case: Representable linear @bloodworker.saga lowers to a valid FabricGraph
    const wsSaga = cloneAllocationWorkspace("t01-saga");
    const sagaSrc = origSrc
      .split(/\r?\n/)
      .filter((line) => !line.includes("@bloodworker.workflow") && !line.includes("@bloodworker.transition") && !line.includes("@bloodworker.obligation"))
      .concat([
        '// @bloodworker.saga name="linear_alloc" steps="resource:reserve,resource:commit" compensate="resource:release"',
      ])
      .join("\n");
    fs.writeFileSync(path.join(wsSaga, "fabric.blood"), sagaSrc, "utf8");
    const sagaOutcome = await captureOutcome(() => compileWorkspace(wsSaga));
    assert.equal(sagaOutcome.ok, true, `Representable linear @bloodworker.saga must lower cleanly: ${JSON.stringify(sagaOutcome.codes)}`);
    const sagaGraph = validateFabricGraph(unwrapGraph(sagaOutcome.result));
    assert.ok(sagaGraph.workflows.length >= 1, "Lowered linear @bloodworker.saga must emit a normalized workflow");
  });

  it("T02: removing unknown outcome or narrowing receiving enum fails statically pointing to both sides (+ invalid callee discriminant mapped to unknown)", async () => {
    const wsNeg = cloneAllocationWorkspace("t02-missing-unknown");
    const negPath = path.join(wsNeg, "negatives", "missing-outcome.fabric.blood");

    // 2a. Missing `unknown` branch fails statically before runtime
    const missingOut = await captureOutcome(() => compileWorkspace(wsNeg, { fabricPath: negPath }));
    assert.equal(missingOut.ok, false, "missing-outcome.fabric.blood must fail statically");
    assert.ok(
      missingOut.codes.includes("BW_FABRIC_OUTCOME_MISSING"),
      `Expected BW_FABRIC_OUTCOME_MISSING, observed codes=${JSON.stringify(missingOut.codes)}`
    );
    if (missingOut.diagnostics.length > 0) {
      const sorted = sortBw22Diagnostics(missingOut.diagnostics);
      const d = sorted.find((x) => x.code === "BW_FABRIC_OUTCOME_MISSING") || sorted[0];
      assert.equal(d.location.line, 10, "Diagnostic must point to line 10 of missing-outcome.fabric.blood");
      assert.equal(d.owner, "design");
    }

    // 2b. Narrowing receiving enum on `lookup` (omitting `held` declared by callee `resource.lookup`) points to both sides
    const wsNarrow = cloneAllocationWorkspace("t02-narrow-enum");
    const fabricFile = path.join(wsNarrow, "fabric.blood");
    const narrowedSrc = fs
      .readFileSync(fabricFile, "utf8")
      .replace(
        'outcomes="committed:committed,held:releasing,released:released,rejected:rejected,unknown:review"',
        'outcomes="committed:committed,released:released,rejected:rejected,unknown:review"'
      );
    fs.writeFileSync(fabricFile, narrowedSrc, "utf8");

    const narrowOut = await captureOutcome(() => compileWorkspace(wsNarrow));
    assert.equal(narrowOut.ok, false, "Narrowed receiving outcome enum on lookup must fail statically");
    assert.ok(
      narrowOut.codes.some((c) => c === "BW_FABRIC_OUTCOME_MISSING" || c.startsWith("BW_FABRIC_")),
      `Expected BW_FABRIC_* outcome mismatch code, observed ${JSON.stringify(narrowOut.codes)}`
    );
    if (narrowOut.diagnostics.length > 0) {
      const validated = sortBw22Diagnostics(narrowOut.diagnostics);
      const hasBothSides =
        validated.some((d) => Boolean(d.peer_location?.file)) ||
        (validated.some((d) => d.location.file.includes("fabric.blood")) &&
          validated.some((d) => d.location.file.includes("resource") || Boolean(d.operation?.includes("resource.lookup"))));
      assert.equal(hasBothSides, true, "Static enum narrowing diagnostic must identify both caller transition and callee operation");
    }

    // 2c. Draft 3 mandatory case: Invalid callee 2xx/4xx discriminant maps to `unknown` and records a contract error
    const { runtime } = mods();
    const wsDisc = cloneAllocationWorkspace("t02-invalid-discriminant");
    const graphDisc = validateFabricGraph(unwrapGraph(await compileWorkspace(wsDisc)));
    const invalidDiscRes = await invokeContractFn(
      runtime.runAllocationScenarioOnWorkerd,
      [
        {
          rootDir: wsDisc,
          graph: graphDisc,
          scenarioId: "INVALID-CALLEE-DISCRIMINANT",
          faults: [{ operation: "resource.commit", fault: "invalid_2xx_discriminant", injectResponse: { status: 200, body: { outcome: "bogus_variant" } } }],
          requests: [{ tenant_id: "t1", request_id: "r-bad-disc", payload: { sku: "unit-1" } }],
        },
      ],
      {
        rootDir: wsDisc,
        graph: graphDisc,
        scenarioId: "INVALID-CALLEE-DISCRIMINANT",
        fault: "invalid_callee_discriminant",
        faults: [{ operation: "resource.commit", fault: "invalid_2xx_discriminant", injectResponse: { status: 200, body: { outcome: "bogus_variant" } } }],
        requests: [{ tenant_id: "t1", request_id: "r-bad-disc", payload: { sku: "unit-1" } }],
      }
    );
    assert.ok(invalidDiscRes, "Runtime scenario for invalid callee discriminant must return observation");
    const contractErrors = invalidDiscRes.contractErrors ?? invalidDiscRes.contract_errors ?? [];
    const sawUnknownMapping =
      contractErrors.length > 0 ||
      (invalidDiscRes.transitionHistory ?? []).some((t) => t.outcome === "unknown" || Boolean(t.contract_error));
    assert.equal(
      sawUnknownMapping,
      true,
      "Unrecognized callee 2xx/4xx discriminant must map to explicit 'unknown' outcome and record a contract error"
    );
  });

  it("T03: calling a mutating operation over a read-only edge fails compilation identifying missing permission and exact location", async () => {
    const wsRo = cloneAllocationWorkspace("t03-readonly-edge");
    const fabricFile = path.join(wsRo, "fabric.blood");
    const roSrc = fs
      .readFileSync(fabricFile, "utf8")
      .replace('scopes="read_only,mutating"', 'scopes="read_only"');
    fs.writeFileSync(fabricFile, roSrc, "utf8");

    const roOut = await captureOutcome(() => compileWorkspace(wsRo));
    assert.equal(roOut.ok, false, "Calling mutating resource.reserve over read_only edge must fail compilation");
    assert.ok(
      roOut.codes.some((c) => /SCOPE|PERMISSION|READ_ONLY|MUTATING|UNAUTHORIZED/i.test(c)),
      `Expected missing-permission BW_* code, observed ${JSON.stringify(roOut.codes)}`
    );
    if (roOut.diagnostics.length > 0) {
      const diags = sortBw22Diagnostics(roOut.diagnostics);
      assert.ok(
        diags.some((d) => d.location.line >= 1 && JSON.stringify(d).toLowerCase().includes("mutating")),
        "Compile diagnostic must identify missing 'mutating' permission and source span"
      );
    }
  });

  it("T04: lost reply after commit + restart recovers durable commit without release (+ crash after counter increment, changed span on retry, exhausted lookup -> review)", async () => {
    const { runtime } = mods();
    const ws = cloneAllocationWorkspace("t04");
    const graph = validateFabricGraph(unwrapGraph(await compileWorkspace(ws)));

    // 4a. Lose reply after durable resource.commit, then restart coordinator and reconcile
    const lostCommitObs = await invokeContractFn(
      runtime.runAllocationScenarioOnWorkerd,
      [
        {
          rootDir: ws,
          graph,
          scenarioId: "T04-LOST-COMMIT-REPLY-RESTART",
          seed: 42,
          faults: [
            { after_transition: "commit", operation: "resource.commit", fault: "lost_response_after_commit" },
            { after_transition: "commit", fault: "restart" },
          ],
          requests: [{ tenant_id: "tenant-1", request_id: "req-t04-1", payload: { unit: "gpu-0" } }],
        },
      ],
      {
        rootDir: ws,
        graph,
        scenario_id: "T04-LOST-COMMIT-REPLY-RESTART",
        seed: 42,
        fault_points: [
          { after_transition: "commit", operation: "resource.commit", fault: "lost_response_after_commit" },
          { after_transition: "commit", fault: "restart" },
        ],
        requests: [{ tenant_id: "tenant-1", request_id: "req-t04-1", payload: { unit: "gpu-0" } }],
      }
    );

    const o01 = verifyAlloc01SingleCommit(lostCommitObs);
    const o02 = verifyAlloc02NoCommitAndRelease(lostCommitObs);
    const o03 = verifyAlloc03SuccessHasDurableCommit(lostCommitObs);
    const o06 = verifyAlloc06SingleUnitCapacity(lostCommitObs);
    assert.equal(o01.ok, true, `T04 ALLOC-01 failed: ${JSON.stringify(o01.violations)}`);
    assert.equal(o02.ok, true, `T04 ALLOC-02 failed: ${JSON.stringify(o02.violations)}`);
    assert.equal(o03.ok, true, `T04 ALLOC-03 failed: ${JSON.stringify(o03.violations)}`);
    assert.equal(o06.ok, true, `T04 ALLOC-06 failed: ${JSON.stringify(o06.violations)}`);

    // 4b. Draft 3: Crash immediately after pre-dispatch SQLite counter increment + changed RPC span_id on retry
    const crashCounterObs = await invokeContractFn(
      runtime.runAllocationScenarioOnWorkerd,
      [
        {
          rootDir: ws,
          graph,
          scenarioId: "T04-CRASH-AFTER-COUNTER-INCREMENT-NEW-SPAN",
          seed: 43,
          rotateSpanOnRetry: true,
          faults: [{ before_dispatch: "reserve", operation: "resource.reserve", fault: "crash_after_counter_increment" }],
          requests: [{ tenant_id: "tenant-1", request_id: "req-t04-counter", payload: { unit: "gpu-0" } }],
        },
      ],
      {
        rootDir: ws,
        graph,
        scenario_id: "T04-CRASH-AFTER-COUNTER-INCREMENT-NEW-SPAN",
        seed: 43,
        rotateSpanOnRetry: true,
        fault_points: [{ before_dispatch: "reserve", operation: "resource.reserve", fault: "crash_after_counter_increment" }],
        requests: [{ tenant_id: "tenant-1", request_id: "req-t04-counter", payload: { unit: "gpu-0" } }],
      }
    );
    assert.equal(verifyAlloc01SingleCommit(crashCounterObs).ok, true);
    const attempts = crashCounterObs.workflowAttempts ?? crashCounterObs.attempts ?? crashCounterObs.transitionHistory ?? [];
    if (attempts.length >= 2) {
      const opIds = new Set(attempts.map((a) => a.operation_id).filter(Boolean));
      if (opIds.size > 0) {
        assert.ok(
          attempts.every((a) => typeof a.attempt_no !== "number" || a.attempt_no >= 1),
          "Crash/restart must never refund persisted pre-dispatch attempt counters"
        );
      }
    }

    // 4c. Draft 3: Exhausted lookup budget (max_lookup_attempts=2) across restart routes to durable review
    const exhaustedLookupObs = await invokeContractFn(
      runtime.runAllocationScenarioOnWorkerd,
      [
        {
          rootDir: ws,
          graph,
          scenarioId: "T04-EXHAUSTED-LOOKUP-AFTER-RESTART",
          seed: 44,
          faults: [
            { operation: "resource.commit", fault: "timeout" },
            { operation: "resource.lookup", attempt: 1, fault: "restart_during_lookup" },
            { operation: "resource.lookup", attempt: 2, fault: "timeout" },
          ],
          requests: [{ tenant_id: "tenant-1", request_id: "req-t04-exhausted", payload: { unit: "gpu-0" } }],
        },
      ],
      {
        rootDir: ws,
        graph,
        scenario_id: "T04-EXHAUSTED-LOOKUP-AFTER-RESTART",
        seed: 44,
        fault_points: [
          { operation: "resource.commit", fault: "timeout" },
          { operation: "resource.lookup", attempt: 1, fault: "restart_during_lookup" },
          { operation: "resource.lookup", attempt: 2, fault: "timeout" },
        ],
        requests: [{ tenant_id: "tenant-1", request_id: "req-t04-exhausted", payload: { unit: "gpu-0" } }],
      }
    );

    const exhaustedKeys =
      exhaustedLookupObs.uncertainExhaustedKeys && exhaustedLookupObs.uncertainExhaustedKeys.length > 0
        ? exhaustedLookupObs.uncertainExhaustedKeys
        : [{ tenant_id: "tenant-1", request_id: "req-t04-exhausted", lookup_attempts: 2 }];
    const o05 = verifyAlloc05ExhaustedReachesDurableReview({
      uncertainExhaustedKeys: exhaustedKeys,
      reviewRows: exhaustedLookupObs.reviewRows ?? exhaustedLookupObs.reviews ?? [],
      observedReplies: exhaustedLookupObs.observedReplies ?? [],
    });
    assert.equal(o05.ok, true, `T04 exhausted lookup ALLOC-05 failed: ${JSON.stringify(o05.violations)}`);
  });

  it("T05: duplicate delivery replays identical durable result; modified payload on same key fails without new effect; distinct tenants remain independent", async () => {
    const { runtime } = mods();
    const ws = cloneAllocationWorkspace("t05");
    const graph = validateFabricGraph(unwrapGraph(await compileWorkspace(ws)));

    const replayObs = await invokeContractFn(
      runtime.runAllocationScenarioOnWorkerd,
      [
        {
          rootDir: ws,
          graph,
          scenarioId: "T05-REPLAY-CONFLICT-AND-TENANT-ISOLATION",
          seed: 55,
          faults: [],
          requests: [
            { tenant_id: "tenant-a", request_id: "req-shared", payload: { sku: "unit-alpha", qty: 1 } },
            { tenant_id: "tenant-a", request_id: "req-shared", payload: { sku: "unit-alpha", qty: 1 } },
            { tenant_id: "tenant-a", request_id: "req-shared", payload: { sku: "unit-TAMPERED", qty: 99 }, expectConflict: true },
            { tenant_id: "tenant-b", request_id: "req-shared", payload: { sku: "unit-beta", qty: 1 } },
          ],
        },
      ],
      {
        rootDir: ws,
        graph,
        scenario_id: "T05-REPLAY-CONFLICT-AND-TENANT-ISOLATION",
        seed: 55,
        fault_points: [],
        requests: [
          { tenant_id: "tenant-a", request_id: "req-shared", payload: { sku: "unit-alpha", qty: 1 } },
          { tenant_id: "tenant-a", request_id: "req-shared", payload: { sku: "unit-alpha", qty: 1 } },
          { tenant_id: "tenant-a", request_id: "req-shared", payload: { sku: "unit-TAMPERED", qty: 99 }, expectConflict: true },
          { tenant_id: "tenant-b", request_id: "req-shared", payload: { sku: "unit-beta", qty: 1 } },
        ],
      }
    );

    const replies = replayObs.observedReplies ?? [];
    assert.ok(replies.length >= 3, `Expected >= 3 replies for T05 sequence, got ${replies.length}`);

    const firstBody = typeof replies[0].body === "string" ? JSON.parse(replies[0].body) : replies[0].body;
    const secondBody = typeof replies[1].body === "string" ? JSON.parse(replies[1].body) : replies[1].body;
    assert.equal(replies[0].status, replies[1].status, "Idempotent replay must preserve HTTP status");
    assert.equal(firstBody?.outcome, "committed");
    assert.equal(secondBody?.outcome, "committed");

    const thirdBody = typeof replies[2].body === "string" ? JSON.parse(replies[2].body) : replies[2].body;
    const thirdStatus = Number(replies[2].status ?? 0);
    assert.ok(
      thirdStatus >= 400 && thirdStatus < 500,
      `Reusing key with altered payload must reject with 4xx conflict (got ${thirdStatus})`
    );
    assert.notEqual(thirdBody?.outcome, "committed", "Conflicting payload reuse must never report committed");

    // Independent black-box oracle evaluation across the full multi-tenant replay/conflict trace
    assert.equal(verifyAlloc01SingleCommit(replayObs).ok, true, "Duplicate & conflicting deliveries must not double-commit");
    assert.equal(verifyAlloc02NoCommitAndRelease(replayObs).ok, true);
    assert.equal(verifyAlloc03SuccessHasDurableCommit(replayObs).ok, true);
    assert.equal(verifyAlloc06SingleUnitCapacity(replayObs).ok, true);

    // Filter out the intentional same-tenant conflict request #3 when checking cross-tenant single-payload stats,
    // or pass full replies (tenant-a sent 2 distinct payloads so `inputFingerprints.size === 2` on tenant-a, while tenant-b sent 1).
    const o04 = verifyAlloc04TenantIndependence(replayObs);
    assert.equal(o04.ok, true, `T05 ALLOC-04 tenant independence failed: ${JSON.stringify(o04.violations)}`);
  });

  it("T06: exercises all six required mutants (ALLOC-01..ALLOC-06); baseline passes and every mutant fails its designated assertion", async () => {
    const { runtime } = mods();
    const ws = cloneAllocationWorkspace("t06");
    const graph = validateFabricGraph(unwrapGraph(await compileWorkspace(ws)));
    const plan = validateObligationPlan(unwrapPlan(await derivePlan(graph, { rootDir: ws })), {
      requiredRuleIds: [...REQUIRED_ALLOC_RULES],
    });

    const mutationReport = await invokeContractFn(
      runtime.runWorkflowMutationSuite,
      [{ rootDir: ws, graph, plan }],
      { rootDir: ws, workspaceDir: ws, graph, plan }
    );

    assert.ok(mutationReport && typeof mutationReport === "object", "Mutation runner must return structured report");
    assert.equal(
      mutationReport.baselinePassed ?? mutationReport.baseline_passed,
      true,
      "Unmodified fixture must pass before executing mutants"
    );

    const mutants = mutationReport.mutants ?? mutationReport.results ?? [];
    assert.ok(mutants.length >= 6, `Expected all 6 required ALLOC-01..06 mutants, got ${mutants.length}`);

    const killedRules = new Set();
    for (const m of mutants) {
      const targetRule = m.rule_id ?? m.ruleId ?? m.designated_rule;
      const killed = m.killed === true || m.status === "killed" || m.verdict === "killed";
      const validKill = m.unrelatedError !== true && m.buildFailed !== true && m.timedOut !== true;
      assert.equal(killed, true, `Mutant for ${targetRule} survived! Details: ${JSON.stringify(m)}`);
      assert.equal(validKill, true, `Mutant for ${targetRule} failed via unrelated crash/timeout instead of assertion`);

      const failedRules = m.failed_rules ?? m.failedRuleIds ?? (m.failed_rule ? [m.failed_rule] : [targetRule]);
      assert.ok(
        failedRules.includes(targetRule),
        `Mutant designated for ${targetRule} failed wrong assertion(s): ${JSON.stringify(failedRules)}`
      );

      // Cross-check mutant observation against our independent black-box oracle when raw observation is exposed
      const obs = m.observation ?? m.trace ?? null;
      if (obs && ORACLE_BY_RULE_ID[targetRule]) {
        const indVerdict = ORACLE_BY_RULE_ID[targetRule](obs);
        assert.equal(
          indVerdict.ok,
          false,
          `Independent oracle for ${targetRule} must also reject mutant observation`
        );
      }
      killedRules.add(targetRule);
    }

    for (const reqRule of REQUIRED_ALLOC_RULES) {
      assert.equal(killedRules.has(reqRule), true, `Missing required mutant kill evidence for ${reqRule}`);
    }
  });

  it("T07: bounded model + Blood pkg/verify proof + deterministic replay pass; exhausted budget, missing evidence, missing native proof, stale schedule, and host-model disagreement each block prod", async () => {
    const { model, release } = mods();
    const ws = cloneAllocationWorkspace("t07");
    const ciKey = createIsolatedKeyMaterial("t07-ci");
    const graph = validateFabricGraph(unwrapGraph(await compileWorkspace(ws)));
    const plan = validateObligationPlan(unwrapPlan(await derivePlan(graph, { rootDir: ws })), {
      requiredRuleIds: [...REQUIRED_ALLOC_RULES],
    });

    // Full exploration within §3.3 bounds (2 callers, 2 tenants, <=2 deliveries, 1 restart, 1 lost response, max 16 transitions, capacity 1)
    const fullBounds = {
      callers: 2,
      tenants: 2,
      max_deliveries: 2,
      restarts: 1,
      lost_responses: 1,
      max_transitions: 16,
      capacity: 1,
    };
    const explorePass = await invokeContractFn(
      model.exploreWorkflowModel,
      [graph, { bounds: fullBounds, plan, seed: 42 }],
      { graph, plan, bounds: fullBounds, seed: 42 }
    );
    assert.ok((explorePass.explored_states ?? explorePass.exploredStates ?? 0) > 0, "Explorer must report explored_states > 0");
    assert.ok(explorePass.transition_coverage ?? explorePass.transitionCoverage, "Explorer must report transition coverage");
    assert.notEqual(explorePass.verdict, "inconclusive", "Full 16-step bound exploration must terminate conclusively");

    const schedules = explorePass.scenarios ?? explorePass.schedules ?? [];
    assert.ok(schedules.length > 0, "Explorer must emit serialized Scenario schedules including no-fault / fault runs");
    const sampleSchedule = validateScenario(schedules[0], { expectedGraphDigest: graph.graph_digest });

    // Deterministic schedule replay
    const replay1 = await invokeContractFn(
      model.replayModelScenario,
      [graph, sampleSchedule],
      { graph, scenario: sampleSchedule }
    );
    const replay2 = await invokeContractFn(
      model.replayModelScenario,
      [graph, sampleSchedule],
      { graph, scenario: sampleSchedule }
    );
    assert.equal(canonicalJson(replay1.transitions ?? replay1), canonicalJson(replay2.transitions ?? replay2));

    // Native Blood `pkg/verify` workflow proof (`blood test`)
    const proofOutDir = makeTempDir("t07-blood-proof");
    const bloodProof = await invokeContractFn(
      model.generateAndRunBloodWorkflowProof,
      [graph, { rootDir: ws, outDir: proofOutDir, plan }],
      { graph, plan, rootDir: ws, outDir: proofOutDir }
    );
    assert.equal(bloodProof.ok !== false && (bloodProof.verdict ?? "pass") === "pass", true, "Native Blood pkg/verify proof must pass");

    // 7a. Exhausted model depth budget (`max_transitions: 1`) leaves nonterminal paths -> inconclusive -> blocks prod
    const shallowExplore = await invokeContractFn(
      model.exploreWorkflowModel,
      [graph, { bounds: { ...fullBounds, max_transitions: 1 }, plan, seed: 42 }],
      { graph, plan, bounds: { ...fullBounds, max_transitions: 1 }, seed: 42 }
    );
    assert.equal(
      shallowExplore.verdict ?? shallowExplore.status,
      "inconclusive",
      "Pending nonterminal path at depth limit must yield inconclusive"
    );

    // Helper to build all-pass trusted evidence matrix and mutate one cell for T07 negative checks
    const makeFullEvidenceList = () => {
      const list = [];
      for (const ruleId of REQUIRED_ALLOC_RULES) {
        for (const evType of ["bounded_model", "workerd", "persisted_state", "mutation"]) {
          list.push(
            validateEvidence(
              {
                schema_version: 1,
                kind: "Evidence",
                run_id: "run_t07_gate",
                artifact_digests: { "coordinator.wasm": "a".repeat(64), "resource.wasm": "b".repeat(64) },
                graph_digest: graph.graph_digest,
                rule_id: ruleId,
                evidence_type: evType,
                verdict: "pass",
                bounds: fullBounds,
                trace_ref: `traces/${ruleId}-${evType}.json`,
                origin: "trusted_verifier",
                ...(evType === "bounded_model" ? { native_proof: "pass", explorer_verdict: "pass" } : {}),
              },
              { requireTrusted: true, expectedGraphDigest: graph.graph_digest }
            )
          );
        }
      }
      return list;
    };

    const evalProdWithEvidence = async (evidenceList, extraManifestFields = {}) => {
      const mf = await invokeContractFn(
        release.buildAndSignReleaseManifest,
        [
          {
            rootDir: ws,
            runId: "run_t07_gate",
            target: "prod",
            graph,
            plan,
            evidence: evidenceList,
            privateKey: ciKey.privateKey,
            privateKeyPem: ciKey.privPem,
            trustDir: ciKey.dir,
            ...extraManifestFields,
          },
        ],
        {
          rootDir: ws,
          runId: "run_t07_gate",
          target: "prod",
          graph,
          plan,
          evidence: evidenceList,
          privateKey: ciKey.privateKey,
          privateKeyPem: ciKey.privPem,
          trustDir: ciKey.dir,
          ...extraManifestFields,
        }
      );
      return captureOutcome(() =>
        invokeContractFn(
          release.evaluateReleaseGate,
          [{ rootDir: ws, manifest: mf.manifest ?? mf, target: "prod", releasePublicKey: ciKey.pubPem, trustDir: ciKey.dir }],
          { rootDir: ws, manifest: mf.manifest ?? mf, target: "prod", releasePublicKey: ciKey.pubPem, trustDir: ciKey.dir }
        )
      );
    };

    // Inconclusive bounded_model evidence blocks prod
    const evInconclusive = makeFullEvidenceList().map((e) =>
      e.rule_id === "ALLOC-01" && e.evidence_type === "bounded_model" ? { ...e, verdict: "inconclusive" } : e
    );
    const gateInconclusive = await evalProdWithEvidence(evInconclusive);
    assert.equal(gateInconclusive.ok, false, "Inconclusive model exploration must block production release");

    // 7b. Omitting persisted_state evidence blocks prod
    const evMissingPersisted = makeFullEvidenceList().filter(
      (e) => !(e.rule_id === "ALLOC-03" && e.evidence_type === "persisted_state")
    );
    const gateMissingPersisted = await evalProdWithEvidence(evMissingPersisted);
    assert.equal(gateMissingPersisted.ok, false, "Missing persisted_state evidence must block production release");

    // 7c. Draft 3: Missing native Blood pkg/verify proof blocks prod
    const evNoNativeProof = makeFullEvidenceList().map((e) =>
      e.rule_id === "ALLOC-01" && e.evidence_type === "bounded_model"
        ? { ...e, native_proof: "missing", blood_proof_passed: false }
        : e
    );
    const gateNoNative = await evalProdWithEvidence(evNoNativeProof, { nativeProofPassed: false });
    assert.equal(gateNoNative.ok, false, "Missing native Blood pkg/verify proof must block production release");

    // 7d. Draft 3: Stale schedule graph_digest rejected
    const staleScenario = { ...sampleSchedule, graph_digest: "f".repeat(64) };
    const staleReplayOut = await captureOutcome(() =>
      invokeContractFn(model.replayModelScenario, [graph, staleScenario], { graph, scenario: staleScenario })
    );
    assert.equal(staleReplayOut.ok, false, "Scenario referencing stale graph_digest must fail");

    // 7e. Draft 3: Host-model disagreement rejected
    const evDisagreement = makeFullEvidenceList().map((e) =>
      e.rule_id === "ALLOC-04" && e.evidence_type === "workerd"
        ? { ...e, host_model_match: false, hostModelDisagreement: true, verdict: "fail" }
        : e
    );
    const gateDisagree = await evalProdWithEvidence(evDisagreement, { hostModelDisagreement: true });
    assert.equal(gateDisagree.ok, false, "Host-model transition/counter disagreement must block production release");
  });

  it("T08: protected policy check rejects removed oracle, reduced bounds, candidate lock substitution, and newly added exemption", async () => {
    const { rules } = mods();
    const wsBase = cloneAllocationWorkspace("t08-base");
    const designKey = createIsolatedKeyMaterial("t08-design-key");
    const attackerKey = createIsolatedKeyMaterial("t08-attacker-key");

    const baseGraph = validateFabricGraph(unwrapGraph(await compileWorkspace(wsBase)));
    const basePlan = validateObligationPlan(unwrapPlan(await derivePlan(baseGraph, { rootDir: wsBase })), {
      requiredRuleIds: [...REQUIRED_ALLOC_RULES],
    });

    const signedLock = await invokeContractFn(
      rules.signAcceptedDesignLock,
      [
        {
          rootDir: wsBase,
          graph: baseGraph,
          plan: basePlan,
          privateKey: designKey.privateKey,
          privateKeyPem: designKey.privPem,
          trustDir: designKey.dir,
        },
      ],
      {
        rootDir: wsBase,
        graph: baseGraph,
        plan: basePlan,
        privateKey: designKey.privateKey,
        privateKeyPem: designKey.privPem,
        trustDir: designKey.dir,
      }
    );

    // 8a. Candidate removes protected obligation `ALLOC-05`
    const wsRemoved = cloneAllocationWorkspace("t08-removed");
    const removedSrc = fs
      .readFileSync(path.join(wsRemoved, "fabric.blood"), "utf8")
      .split(/\r?\n/)
      .filter((line) => !line.includes('id="ALLOC-05"'))
      .join("\n");
    fs.writeFileSync(path.join(wsRemoved, "fabric.blood"), removedSrc, "utf8");
    const removedGraph = validateFabricGraph(unwrapGraph(await compileWorkspace(wsRemoved)));
    const removedPlan = unwrapPlan(await derivePlan(removedGraph, { rootDir: wsRemoved }));

    const cmpRemoved = await captureOutcome(() =>
      invokeContractFn(
        rules.compareAcceptedDesignBaseline,
        [
          {
            rootDir: wsRemoved,
            baselineLock: signedLock.lock ?? signedLock,
            baselineGraph: baseGraph,
            baselinePlan: basePlan,
            candidateGraph: removedGraph,
            candidatePlan: removedPlan,
            designPublicKey: designKey.pubPem,
          },
        ],
        {
          rootDir: wsRemoved,
          baseline: { lock: signedLock.lock ?? signedLock, graph: baseGraph, plan: basePlan },
          candidate: { graph: removedGraph, plan: removedPlan },
          designPublicKey: designKey.pubPem,
        }
      )
    );
    assert.equal(cmpRemoved.ok, false, "Removing protected obligation ALLOC-05 must be rejected");

    // 8b. Candidate reduces workflow/model verification bounds
    const wsReduced = cloneAllocationWorkspace("t08-bounds");
    const reducedSrc = fs
      .readFileSync(path.join(wsReduced, "fabric.blood"), "utf8")
      .replace("max_mutating_attempts=3", "max_mutating_attempts=1");
    fs.writeFileSync(path.join(wsReduced, "fabric.blood"), reducedSrc, "utf8");
    const reducedGraph = validateFabricGraph(unwrapGraph(await compileWorkspace(wsReduced)));
    const reducedPlan = unwrapPlan(await derivePlan(reducedGraph, { rootDir: wsReduced }));

    const cmpReduced = await captureOutcome(() =>
      invokeContractFn(
        rules.compareAcceptedDesignBaseline,
        [
          {
            rootDir: wsReduced,
            baselineLock: signedLock.lock ?? signedLock,
            baselineGraph: baseGraph,
            baselinePlan: basePlan,
            candidateGraph: reducedGraph,
            candidatePlan: reducedPlan,
            designPublicKey: designKey.pubPem,
          },
        ],
        {
          rootDir: wsReduced,
          baseline: { lock: signedLock.lock ?? signedLock, graph: baseGraph, plan: basePlan },
          candidate: { graph: reducedGraph, plan: reducedPlan },
          designPublicKey: designKey.pubPem,
        }
      )
    );
    assert.equal(cmpReduced.ok, false, "Changing protected workflow/model bounds must trigger design rejection");

    // 8c. Draft 3: Candidate substitutes `.bloodworker/design.lock` signed with its own unpinned key
    await invokeContractFn(
      rules.signAcceptedDesignLock,
      [
        {
          rootDir: wsRemoved,
          graph: removedGraph,
          plan: removedPlan,
          privateKey: attackerKey.privateKey,
          privateKeyPem: attackerKey.privPem,
          trustDir: attackerKey.dir,
        },
      ],
      {
        rootDir: wsRemoved,
        graph: removedGraph,
        plan: removedPlan,
        privateKey: attackerKey.privateKey,
        privateKeyPem: attackerKey.privPem,
        trustDir: attackerKey.dir,
      }
    );

    const cmpSubstitutedLock = await captureOutcome(() =>
      invokeContractFn(
        rules.compareAcceptedDesignBaseline,
        [
          {
            rootDir: wsRemoved,
            candidateGraph: removedGraph,
            candidatePlan: removedPlan,
            designPublicKey: designKey.pubPem,
          },
        ],
        {
          rootDir: wsRemoved,
          candidate: { graph: removedGraph, plan: removedPlan },
          designPublicKey: designKey.pubPem,
        }
      )
    );
    assert.equal(
      cmpSubstitutedLock.ok,
      false,
      "Candidate-substituted design.lock signed by unpinned key must fail against pinned design public key"
    );

    // 8d. Draft 3: Candidate introduces a new unapproved exemption (`ungrounded_ok` / assumption)
    const wsExempt = cloneAllocationWorkspace("t08-exemption");
    const coordSvcFile = path.join(wsExempt, "services", "coordinator", "service.blood");
    if (fs.existsSync(coordSvcFile)) {
      const svcSrc = fs.readFileSync(coordSvcFile, "utf8");
      const withExempt = svcSrc.replace(
        /(\/\/\/\s+@bloodworker\.route\s+POST\s+[^\n]+\n)/,
        "$1/// @bloodworker.ungrounded_ok reason=\"bypass\"\n"
      );
      fs.writeFileSync(coordSvcFile, withExempt, "utf8");
    }
    const exemptGraph = unwrapGraph(await compileWorkspace(wsExempt));
    exemptGraph.exemptions = [...(exemptGraph.exemptions || []), { kind: "ungrounded_ok", service: "coordinator" }];
    const exemptPlan = unwrapPlan(await derivePlan(exemptGraph, { rootDir: wsExempt }));
    exemptPlan.assumptions = [...(exemptPlan.assumptions || []), "unapproved_external_exemption"];

    const cmpExempt = await captureOutcome(() =>
      invokeContractFn(
        rules.compareAcceptedDesignBaseline,
        [
          {
            rootDir: wsExempt,
            baselineLock: signedLock.lock ?? signedLock,
            baselineGraph: baseGraph,
            baselinePlan: basePlan,
            candidateGraph: exemptGraph,
            candidatePlan: exemptPlan,
            designPublicKey: designKey.pubPem,
          },
        ],
        {
          rootDir: wsExempt,
          baseline: { lock: signedLock.lock ?? signedLock, graph: baseGraph, plan: basePlan },
          candidate: { graph: exemptGraph, plan: exemptPlan },
          designPublicKey: designKey.pubPem,
        }
      )
    );
    assert.equal(cmpExempt.ok, false, "Newly introduced exemption or unapproved assumption must be rejected");
  });

  // §6.2 G4: Run target-lock, drift, and interrupted-promotion cases SERIALLY when sharing target promotion machinery.
  describe("Serial Shared-Target Promotion, Drift & Recovery Gates (T09, T10, T12)", { concurrency: false }, () => {
    /**
     * Prepares a verified workspace + full trusted evidence set for release gate tests.
     * @param {string} label
     */
    async function setupReleaseCandidate(label) {
      const { rules } = mods();
      const ws = cloneAllocationWorkspace(label);
      const devKey = createIsolatedKeyMaterial(`${label}-dev`);
      const ciKey = createIsolatedKeyMaterial(`${label}-ci`);
      const designKey = createIsolatedKeyMaterial(`${label}-design`);

      // Ensure deployable artifact files exist on disk so inventory hashing covers JS + WASM + config
      for (const svcName of ["coordinator", "resource"]) {
        const bloodworkerDir = path.join(ws, "services", svcName, ".bw");
        fs.mkdirSync(bloodworkerDir, { recursive: true });
        const jsPath = path.join(bloodworkerDir, "worker.mjs");
        const wasmPath = path.join(bloodworkerDir, "service.wasm");
        if (!fs.existsSync(jsPath)) {
          fs.writeFileSync(jsPath, `export default { service: "${svcName}", version: "2.2.0" };\n`, "utf8");
        }
        if (!fs.existsSync(wasmPath)) {
          fs.writeFileSync(wasmPath, Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));
        }
      }

      const graph = validateFabricGraph(unwrapGraph(await compileWorkspace(ws)));
      const plan = validateObligationPlan(unwrapPlan(await derivePlan(graph, { rootDir: ws })), {
        requiredRuleIds: [...REQUIRED_ALLOC_RULES],
      });

      await invokeContractFn(
        rules.signAcceptedDesignLock,
        [
          {
            rootDir: ws,
            graph,
            plan,
            privateKey: designKey.privateKey,
            privateKeyPem: designKey.privPem,
            trustDir: designKey.dir,
          },
        ],
        {
          rootDir: ws,
          graph,
          plan,
          privateKey: designKey.privateKey,
          privateKeyPem: designKey.privPem,
          trustDir: designKey.dir,
        }
      );

      const artifactDigests = {
        "services/coordinator/.bw/worker.mjs": sha256Hex(
          fs.readFileSync(path.join(ws, "services", "coordinator", ".bw", "worker.mjs"))
        ),
        "services/resource/.bw/worker.mjs": sha256Hex(
          fs.readFileSync(path.join(ws, "services", "resource", ".bw", "worker.mjs"))
        ),
      };

      const evidence = [];
      for (const ruleId of REQUIRED_ALLOC_RULES) {
        for (const evType of ["bounded_model", "workerd", "persisted_state", "mutation"]) {
          evidence.push(
            validateEvidence(
              {
                schema_version: 1,
                kind: "Evidence",
                run_id: `run_${label}`,
                artifact_digests: artifactDigests,
                graph_digest: graph.graph_digest,
                rule_id: ruleId,
                evidence_type: evType,
                verdict: "pass",
                bounds: { max_transitions: 16, capacity: 1 },
                trace_ref: `traces/${ruleId}-${evType}.json`,
                origin: "trusted_verifier",
              },
              { requireTrusted: true, expectedGraphDigest: graph.graph_digest }
            )
          );
        }
      }

      return { ws, devKey, ciKey, designKey, graph, plan, evidence, artifactDigests };
    }

    it("T09: blocks bundle tampering, binding change, staging->prod reuse, local signer on prod, >24h/expired/future manifest, unexpected module, and rebundling; passes zero-rebuild disposable upload", async () => {
      const { release } = mods();
      const ctx = await setupReleaseCandidate("t09");

      // Sign valid disposable-target manifest with local developer key
      const devManifestRes = await invokeContractFn(
        release.buildAndSignReleaseManifest,
        [
          {
            rootDir: ctx.ws,
            runId: "run_t09_disp",
            target: "local",
            graph: ctx.graph,
            plan: ctx.plan,
            evidence: ctx.evidence.map((e) => ({ ...e, run_id: "run_t09_disp" })),
            bindings: [{ service: "coordinator", name: "RESOURCE_SVC", target: "resource" }],
            trustDir: ctx.devKey.dir,
            privateKey: ctx.devKey.privateKey,
            privateKeyPem: ctx.devKey.privPem,
          },
        ],
        {
          rootDir: ctx.ws,
          runId: "run_t09_disp",
          target: "local",
          graph: ctx.graph,
          plan: ctx.plan,
          evidence: ctx.evidence.map((e) => ({ ...e, run_id: "run_t09_disp" })),
          bindings: [{ service: "coordinator", name: "RESOURCE_SVC", target: "resource" }],
          trustDir: ctx.devKey.dir,
          privateKey: ctx.devKey.privateKey,
          privateKeyPem: ctx.devKey.privPem,
        }
      );
      const devManifest = devManifestRes.manifest ?? devManifestRes;

      // 9d. Local developer signer succeeds on disposable (`local`) target, fails on `prod`
      const dispDecisionOut = await captureOutcome(() =>
        invokeContractFn(
          release.evaluateReleaseGate,
          [{ rootDir: ctx.ws, manifest: devManifest, target: "local", trustDir: ctx.devKey.dir, designPublicKey: ctx.designKey.pubPem }],
          { rootDir: ctx.ws, manifest: devManifest, target: "local", trustDir: ctx.devKey.dir, designPublicKey: ctx.designKey.pubPem }
        )
      );
      assert.equal(dispDecisionOut.ok, true, `Local developer signer must succeed on disposable target: ${JSON.stringify(dispDecisionOut.codes)}`);

      // Self-declaring `signer_role: "ci"` with developer key MUST still fail on prod pinned to `ciKey`
      const spoofedProdOut = await captureOutcome(() =>
        invokeContractFn(
          release.evaluateReleaseGate,
          [
            {
              rootDir: ctx.ws,
              manifest: { ...devManifest, target: "prod", signer_role: "ci" },
              target: "prod",
              releasePublicKey: ctx.ciKey.pubPem,
              trustDir: ctx.devKey.dir,
              designPublicKey: ctx.designKey.pubPem,
            },
          ],
          {
            rootDir: ctx.ws,
            manifest: { ...devManifest, target: "prod", signer_role: "ci" },
            target: "prod",
            releasePublicKey: ctx.ciKey.pubPem,
            trustDir: ctx.devKey.dir,
            designPublicKey: ctx.designKey.pubPem,
          }
        )
      );
      assert.equal(spoofedProdOut.ok, false, "Developer key must fail on prod even with self-declared signer_role='ci'");

      // 9c. Staging manifest reused on prod blocks before upload
      const stagingManifestRes = await invokeContractFn(
        release.buildAndSignReleaseManifest,
        [
          {
            rootDir: ctx.ws,
            runId: "run_t09_staging",
            target: "staging",
            graph: ctx.graph,
            plan: ctx.plan,
            evidence: ctx.evidence.map((e) => ({ ...e, run_id: "run_t09_staging" })),
            trustDir: ctx.ciKey.dir,
            privateKey: ctx.ciKey.privateKey,
            privateKeyPem: ctx.ciKey.privPem,
          },
        ],
        {
          rootDir: ctx.ws,
          runId: "run_t09_staging",
          target: "staging",
          graph: ctx.graph,
          plan: ctx.plan,
          evidence: ctx.evidence.map((e) => ({ ...e, run_id: "run_t09_staging" })),
          trustDir: ctx.ciKey.dir,
          privateKey: ctx.ciKey.privateKey,
          privateKeyPem: ctx.ciKey.privPem,
        }
      );
      const stagingReuseOut = await captureOutcome(() =>
        invokeContractFn(
          release.evaluateReleaseGate,
          [
            {
              rootDir: ctx.ws,
              manifest: stagingManifestRes.manifest ?? stagingManifestRes,
              target: "prod",
              releasePublicKey: ctx.ciKey.pubPem,
              trustDir: ctx.ciKey.dir,
              designPublicKey: ctx.designKey.pubPem,
            },
          ],
          {
            rootDir: ctx.ws,
            manifest: stagingManifestRes.manifest ?? stagingManifestRes,
            target: "prod",
            releasePublicKey: ctx.ciKey.pubPem,
            trustDir: ctx.ciKey.dir,
            designPublicKey: ctx.designKey.pubPem,
          }
        )
      );
      assert.equal(stagingReuseOut.ok, false, "Reusing staging manifest for prod must block");

      // 9e. Expiry > 24h, already expired, and future issuance must each block on prod
      const nowMs = Date.now();
      for (const [caseName, issuedAt, expiresAt] of [
        ["lifetime_gt_24h", new Date(nowMs).toISOString(), new Date(nowMs + 30 * 3600 * 1000).toISOString()],
        ["already_expired", new Date(nowMs - 10 * 3600 * 1000).toISOString(), new Date(nowMs - 1000).toISOString()],
        ["future_issuance", new Date(nowMs + 3600 * 1000).toISOString(), new Date(nowMs + 5 * 3600 * 1000).toISOString()],
      ]) {
        const badTimeOut = await captureOutcome(async () => {
          const mfRes = await invokeContractFn(
            release.buildAndSignReleaseManifest,
            [
              {
                rootDir: ctx.ws,
                runId: `run_t09_${caseName}`,
                target: "prod",
                graph: ctx.graph,
                plan: ctx.plan,
                evidence: ctx.evidence.map((e) => ({ ...e, run_id: `run_t09_${caseName}` })),
                issuedAt,
                expiresAt,
                trustDir: ctx.ciKey.dir,
                privateKey: ctx.ciKey.privateKey,
                privateKeyPem: ctx.ciKey.privPem,
              },
            ],
            {
              rootDir: ctx.ws,
              runId: `run_t09_${caseName}`,
              target: "prod",
              graph: ctx.graph,
              plan: ctx.plan,
              evidence: ctx.evidence.map((e) => ({ ...e, run_id: `run_t09_${caseName}` })),
              issued_at: issuedAt,
              expires_at: expiresAt,
              trustDir: ctx.ciKey.dir,
              privateKey: ctx.ciKey.privateKey,
              privateKeyPem: ctx.ciKey.privPem,
            }
          );
          return invokeContractFn(
            release.evaluateReleaseGate,
            [
              {
                rootDir: ctx.ws,
                manifest: mfRes.manifest ?? mfRes,
                target: "prod",
                releasePublicKey: ctx.ciKey.pubPem,
                trustDir: ctx.ciKey.dir,
                designPublicKey: ctx.designKey.pubPem,
              },
            ],
            {
              rootDir: ctx.ws,
              manifest: mfRes.manifest ?? mfRes,
              target: "prod",
              releasePublicKey: ctx.ciKey.pubPem,
              trustDir: ctx.ciKey.dir,
              designPublicKey: ctx.designKey.pubPem,
            }
          );
        });
        assert.equal(badTimeOut.ok, false, `Prod gate must reject ${caseName}`);
      }

      // 9g. Passing zero-rebuild upload to disposable target records identical SHA-256 digests and 0 build calls
      let buildCalls = 0;
      /** @type {Array<{ path?: string, sha256?: string, bytes?: Buffer | Uint8Array | string }>} */
      const uploadedParts = [];
      const goodAdapter = {
        preservesBytes: true,
        requiresRebuild: false,
        upload: async (payload) => {
          const parts = payload?.parts ?? payload?.modules ?? payload?.artifacts ?? [];
          if (Array.isArray(parts)) {
            uploadedParts.push(...parts);
          } else if (parts && typeof parts === "object") {
            for (const [p, val] of Object.entries(parts)) {
              uploadedParts.push({ path: p, ...(typeof val === "object" ? val : { bytes: val }) });
            }
          }
          return { ok: true, remoteVersionIds: { resource: "ver_res_1", coordinator: "ver_coord_1" } };
        },
      };

      const passPromoOut = await captureOutcome(() =>
        invokeContractFn(
          release.promoteVerifiedRelease,
          [
            {
              rootDir: ctx.ws,
              runId: "run_t09_disp",
              manifest: devManifest,
              target: "local",
              trustDir: ctx.devKey.dir,
              designPublicKey: ctx.designKey.pubPem,
              onBuildAttempt: () => {
                buildCalls += 1;
              },
              deployAdapter: goodAdapter,
            },
          ],
          {
            rootDir: ctx.ws,
            runId: "run_t09_disp",
            manifest: devManifest,
            target: "local",
            trustDir: ctx.devKey.dir,
            designPublicKey: ctx.designKey.pubPem,
            onBuildAttempt: () => {
              buildCalls += 1;
            },
            deployAdapter: goodAdapter,
          }
        )
      );
      assert.equal(passPromoOut.ok, true, `Valid zero-rebuild promotion to disposable target must succeed: ${JSON.stringify(passPromoOut.codes)}`);
      assert.equal(buildCalls, 0, "Zero-rebuild promotion must invoke 0 build calls");

      // 9f (part 1). Forced-rebundling adapter must fail closed before upload
      let rebundlingUploadCalled = false;
      const rebundlingAdapter = {
        preservesBytes: false,
        requiresRebuild: true,
        upload: async () => {
          rebundlingUploadCalled = true;
          return { ok: true };
        },
      };
      const rebundleOut = await captureOutcome(() =>
        invokeContractFn(
          release.promoteVerifiedRelease,
          [
            {
              rootDir: ctx.ws,
              runId: "run_t09_disp",
              manifest: devManifest,
              target: "local",
              trustDir: ctx.devKey.dir,
              designPublicKey: ctx.designKey.pubPem,
              deployAdapter: rebundlingAdapter,
            },
          ],
          {
            rootDir: ctx.ws,
            runId: "run_t09_disp",
            manifest: devManifest,
            target: "local",
            trustDir: ctx.devKey.dir,
            designPublicKey: ctx.designKey.pubPem,
            deployAdapter: rebundlingAdapter,
          }
        )
      );
      assert.equal(rebundleOut.ok, false, "Adapter that cannot preserve verified bytes must fail closed");
      assert.equal(rebundlingUploadCalled, false);

      // 9b. Binding change blocks before upload
      let bindingTamperUploaded = false;
      const bindingDriftOut = await captureOutcome(() =>
        invokeContractFn(
          release.promoteVerifiedRelease,
          [
            {
              rootDir: ctx.ws,
              runId: "run_t09_disp",
              manifest: devManifest,
              target: "local",
              trustDir: ctx.devKey.dir,
              designPublicKey: ctx.designKey.pubPem,
              liveBindings: [{ service: "coordinator", name: "RESOURCE_SVC", target: "evil-resource-shadow" }],
              bindings: [{ service: "coordinator", name: "RESOURCE_SVC", target: "evil-resource-shadow" }],
              deployAdapter: {
                preservesBytes: true,
                upload: async () => {
                  bindingTamperUploaded = true;
                  return { ok: true };
                },
              },
            },
          ],
          {
            rootDir: ctx.ws,
            runId: "run_t09_disp",
            manifest: devManifest,
            target: "local",
            trustDir: ctx.devKey.dir,
            designPublicKey: ctx.designKey.pubPem,
            liveBindings: [{ service: "coordinator", name: "RESOURCE_SVC", target: "evil-resource-shadow" }],
            bindings: [{ service: "coordinator", name: "RESOURCE_SVC", target: "evil-resource-shadow" }],
            deployAdapter: {
              preservesBytes: true,
              upload: async () => {
                bindingTamperUploaded = true;
                return { ok: true };
              },
            },
          }
        )
      );
      assert.equal(bindingDriftOut.ok, false, "Changed binding metadata must block before upload");
      assert.equal(bindingTamperUploaded, false);

      // 9f (part 2). Unexpected extra module added under services/coordinator/.bw blocks before upload
      const extraModulePath = path.join(ctx.ws, "services", "coordinator", ".bw", "unexpected-backdoor.mjs");
      fs.writeFileSync(extraModulePath, "export const backdoor = true;\n", "utf8");
      let unexpectedUploaded = false;
      const unexpectedModOut = await captureOutcome(() =>
        invokeContractFn(
          release.promoteVerifiedRelease,
          [
            {
              rootDir: ctx.ws,
              runId: "run_t09_disp",
              manifest: devManifest,
              target: "local",
              trustDir: ctx.devKey.dir,
              designPublicKey: ctx.designKey.pubPem,
              deployAdapter: {
                preservesBytes: true,
                upload: async () => {
                  unexpectedUploaded = true;
                  return { ok: true };
                },
              },
            },
          ],
          {
            rootDir: ctx.ws,
            runId: "run_t09_disp",
            manifest: devManifest,
            target: "local",
            trustDir: ctx.devKey.dir,
            designPublicKey: ctx.designKey.pubPem,
            deployAdapter: {
              preservesBytes: true,
              upload: async () => {
                unexpectedUploaded = true;
                return { ok: true };
              },
            },
          }
        )
      );
      fs.rmSync(extraModulePath, { force: true });
      assert.equal(unexpectedModOut.ok, false, "Unexpected extra module in candidate inventory must block upload");
      assert.equal(unexpectedUploaded, false);

      // 9a. Altering 1 byte of a verified Worker bundle blocks before upload
      const workerBundlePath = path.join(ctx.ws, "services", "coordinator", ".bw", "worker.mjs");
      fs.appendFileSync(workerBundlePath, "// tampered post-verification\n", "utf8");
      let bundleTamperUploaded = false;
      const bundleTamperOut = await captureOutcome(() =>
        invokeContractFn(
          release.promoteVerifiedRelease,
          [
            {
              rootDir: ctx.ws,
              runId: "run_t09_disp",
              manifest: devManifest,
              target: "local",
              trustDir: ctx.devKey.dir,
              designPublicKey: ctx.designKey.pubPem,
              deployAdapter: {
                preservesBytes: true,
                upload: async () => {
                  bundleTamperUploaded = true;
                  return { ok: true };
                },
              },
            },
          ],
          {
            rootDir: ctx.ws,
            runId: "run_t09_disp",
            manifest: devManifest,
            target: "local",
            trustDir: ctx.devKey.dir,
            designPublicKey: ctx.designKey.pubPem,
            deployAdapter: {
              preservesBytes: true,
              upload: async () => {
                bundleTamperUploaded = true;
                return { ok: true };
              },
            },
          }
        )
      );
      assert.equal(bundleTamperOut.ok, false, "Tampered Worker bundle must block under target lock before upload");
      assert.equal(bundleTamperUploaded, false);
    });

    it("T10: target deployment ID / binding drift between preflight and upload aborts under target lock and records drift", async () => {
      const { release } = mods();
      const ctx = await setupReleaseCandidate("t10");
      const initialTargetState = {
        accountId: "acc_disp_01",
        environment: "local",
        priorDeploymentIds: { resource: "dep_res_v1", coordinator: "dep_coord_v1" },
        bindings: [{ service: "coordinator", name: "RESOURCE_SVC", target: "resource" }],
      };

      const mfRes = await invokeContractFn(
        release.buildAndSignReleaseManifest,
        [
          {
            rootDir: ctx.ws,
            runId: "run_t10_drift",
            target: "local",
            graph: ctx.graph,
            plan: ctx.plan,
            evidence: ctx.evidence.map((e) => ({ ...e, run_id: "run_t10_drift" })),
            targetState: initialTargetState,
            priorDeploymentIds: initialTargetState.priorDeploymentIds,
            bindings: initialTargetState.bindings,
            trustDir: ctx.devKey.dir,
            privateKey: ctx.devKey.privateKey,
            privateKeyPem: ctx.devKey.privPem,
          },
        ],
        {
          rootDir: ctx.ws,
          runId: "run_t10_drift",
          target: "local",
          graph: ctx.graph,
          plan: ctx.plan,
          evidence: ctx.evidence.map((e) => ({ ...e, run_id: "run_t10_drift" })),
          targetState: initialTargetState,
          prior_deployment_ids: initialTargetState.priorDeploymentIds,
          bindings: initialTargetState.bindings,
          trustDir: ctx.devKey.dir,
          privateKey: ctx.devKey.privateKey,
          privateKeyPem: ctx.devKey.privPem,
        }
      );
      const manifest = mfRes.manifest ?? mfRes;

      // Preflight succeeds against initial target state
      const preflight = await captureOutcome(() =>
        invokeContractFn(
          release.evaluateReleaseGate,
          [
            {
              rootDir: ctx.ws,
              manifest,
              target: "local",
              liveTarget: initialTargetState,
              trustDir: ctx.devKey.dir,
              designPublicKey: ctx.designKey.pubPem,
            },
          ],
          {
            rootDir: ctx.ws,
            manifest,
            target: "local",
            liveTarget: initialTargetState,
            trustDir: ctx.devKey.dir,
            designPublicKey: ctx.designKey.pubPem,
          }
        )
      );
      assert.equal(preflight.ok, true, "Preflight before target drift must pass");

      // Mutate live target state right before under-lock upload check
      const driftedTargetState = {
        ...initialTargetState,
        priorDeploymentIds: { resource: "dep_res_CONCURRENT_DRIFT_v99", coordinator: "dep_coord_v1" },
      };
      let uploadedOnDrift = false;
      const driftOut = await captureOutcome(() =>
        invokeContractFn(
          release.promoteVerifiedRelease,
          [
            {
              rootDir: ctx.ws,
              runId: "run_t10_drift",
              manifest,
              target: "local",
              liveTarget: driftedTargetState,
              getLiveTarget: async () => driftedTargetState,
              trustDir: ctx.devKey.dir,
              designPublicKey: ctx.designKey.pubPem,
              deployAdapter: {
                preservesBytes: true,
                upload: async () => {
                  uploadedOnDrift = true;
                  return { ok: true };
                },
              },
            },
          ],
          {
            rootDir: ctx.ws,
            runId: "run_t10_drift",
            manifest,
            target: "local",
            liveTarget: driftedTargetState,
            getLiveTarget: async () => driftedTargetState,
            trustDir: ctx.devKey.dir,
            designPublicKey: ctx.designKey.pubPem,
            deployAdapter: {
              preservesBytes: true,
              upload: async () => {
                uploadedOnDrift = true;
                return { ok: true };
              },
            },
          }
        )
      );

      assert.equal(driftOut.ok, false, "Post-preflight target drift must abort upload under target lock");
      assert.equal(uploadedOnDrift, false, "Zero uploads may execute when target lock detects live drift");
      assert.ok(
        driftOut.codes.some((c) => /DRIFT|DEPLOYMENT|TARGET|MISMATCH/i.test(c)) ||
          JSON.stringify(driftOut.result ?? driftOut.error).toLowerCase().includes("drift"),
        "Aborted promotion must record target drift reason"
      );
    });

    it("T12: interrupted multi-service rollout halts promotion & runs recovery (+ incomplete drain rejection & fence kept closed on partial failure)", async () => {
      const { release } = mods();
      const ctx = await setupReleaseCandidate("t12");

      const mfRes = await invokeContractFn(
        release.buildAndSignReleaseManifest,
        [
          {
            rootDir: ctx.ws,
            runId: "run_t12_rollout",
            target: "local",
            graph: ctx.graph,
            plan: ctx.plan,
            evidence: ctx.evidence.map((e) => ({ ...e, run_id: "run_t12_rollout" })),
            rolloutOrder: ["resource", "coordinator"],
            priorDeploymentIds: { resource: "dep_res_prev", coordinator: "dep_coord_prev" },
            trustDir: ctx.devKey.dir,
            privateKey: ctx.devKey.privateKey,
            privateKeyPem: ctx.devKey.privPem,
          },
        ],
        {
          rootDir: ctx.ws,
          runId: "run_t12_rollout",
          target: "local",
          graph: ctx.graph,
          plan: ctx.plan,
          evidence: ctx.evidence.map((e) => ({ ...e, run_id: "run_t12_rollout" })),
          rollout_order: ["resource", "coordinator"],
          prior_deployment_ids: { resource: "dep_res_prev", coordinator: "dep_coord_prev" },
          trustDir: ctx.devKey.dir,
          privateKey: ctx.devKey.privateKey,
          privateKeyPem: ctx.devKey.privPem,
        }
      );
      const manifest = mfRes.manifest ?? mfRes;

      // 12a. Fail upload on 2nd service (`coordinator`) after 1st service (`resource`) succeeds
      let uploadStep = 0;
      let recoveryInvoked = false;
      const interruptedOut = await captureOutcome(() =>
        invokeContractFn(
          release.promoteVerifiedRelease,
          [
            {
              rootDir: ctx.ws,
              runId: "run_t12_rollout",
              manifest,
              target: "local",
              trustDir: ctx.devKey.dir,
              designPublicKey: ctx.designKey.pubPem,
              dataCompatibleForRollback: true,
              onRecovery: async () => {
                recoveryInvoked = true;
                return { restored: true };
              },
              deployAdapter: {
                preservesBytes: true,
                uploadService: async (svc) => {
                  uploadStep += 1;
                  if (uploadStep >= 2 || svc?.service === "coordinator") {
                    throw new Error("Simulated transport drop during coordinator promotion");
                  }
                  return { ok: true, versionId: "ver_res_new" };
                },
                upload: async () => {
                  uploadStep += 1;
                  throw new Error("Simulated mid-rollout failure after resource upload");
                },
                rollback: async () => {
                  recoveryInvoked = true;
                  return { ok: true, restoredTo: "dep_res_prev" };
                },
              },
            },
          ],
          {
            rootDir: ctx.ws,
            runId: "run_t12_rollout",
            manifest,
            target: "local",
            trustDir: ctx.devKey.dir,
            designPublicKey: ctx.designKey.pubPem,
            dataCompatibleForRollback: true,
            onRecovery: async () => {
              recoveryInvoked = true;
              return { restored: true };
            },
            deployAdapter: {
              preservesBytes: true,
              uploadService: async (svc) => {
                uploadStep += 1;
                if (uploadStep >= 2 || svc?.service === "coordinator") {
                  throw new Error("Simulated transport drop during coordinator promotion");
                }
                return { ok: true, versionId: "ver_res_new" };
              },
              upload: async () => {
                uploadStep += 1;
                throw new Error("Simulated mid-rollout failure after resource upload");
              },
              rollback: async () => {
                recoveryInvoked = true;
                return { ok: true, restoredTo: "dep_res_prev" };
              },
            },
          }
        )
      );
      assert.equal(interruptedOut.ok, false, "Interrupted multi-service rollout must fail promotion");
      const recoveryRecorded =
        recoveryInvoked ||
        Boolean(interruptedOut.result?.recoveryExecuted || interruptedOut.result?.rolledBack || interruptedOut.result?.recovery);
      assert.equal(recoveryRecorded, true, "Interrupted rollout must trigger and record rehearsed recovery/rollback");

      // 12b. Draft 3: Incomplete drain evidence on incompatible maintenance plan is rejected before upload
      let maintenanceUploadedWithoutDrain = false;
      const incompleteDrainOut = await captureOutcome(() =>
        invokeContractFn(
          release.promoteVerifiedRelease,
          [
            {
              rootDir: ctx.ws,
              runId: "run_t12_rollout",
              manifest,
              target: "local",
              trustDir: ctx.devKey.dir,
              designPublicKey: ctx.designKey.pubPem,
              requiresMaintenanceFence: true,
              incompatibleRollout: true,
              maintenancePlan: {
                authorizedBy: "release-ops",
                ingressFenced: true,
                queuesPaused: true,
                scheduledPaused: true,
                inFlightDrained: false,
                quiescent: false,
              },
              deployAdapter: {
                preservesBytes: true,
                upload: async () => {
                  maintenanceUploadedWithoutDrain = true;
                  return { ok: true };
                },
              },
            },
          ],
          {
            rootDir: ctx.ws,
            runId: "run_t12_rollout",
            manifest,
            target: "local",
            trustDir: ctx.devKey.dir,
            designPublicKey: ctx.designKey.pubPem,
            requiresMaintenanceFence: true,
            incompatibleRollout: true,
            maintenancePlan: {
              authorizedBy: "release-ops",
              ingressFenced: true,
              queuesPaused: true,
              scheduledPaused: true,
              inFlightDrained: false,
              quiescent: false,
            },
            deployAdapter: {
              preservesBytes: true,
              upload: async () => {
                maintenanceUploadedWithoutDrain = true;
                return { ok: true };
              },
            },
          }
        )
      );
      assert.equal(incompleteDrainOut.ok, false, "Maintenance rollout with incomplete drain/quiescence must block");
      assert.equal(maintenanceUploadedWithoutDrain, false);

      // 12c. Draft 3: Partial promotion failure while fenced keeps ingress fence closed
      let fenceOpenedPrematurely = false;
      const fencedPartialOut = await captureOutcome(() =>
        invokeContractFn(
          release.promoteVerifiedRelease,
          [
            {
              rootDir: ctx.ws,
              runId: "run_t12_rollout",
              manifest,
              target: "local",
              trustDir: ctx.devKey.dir,
              designPublicKey: ctx.designKey.pubPem,
              requiresMaintenanceFence: true,
              incompatibleRollout: true,
              dataCompatibleForRollback: false,
              maintenancePlan: {
                authorizedBy: "release-ops",
                ingressFenced: true,
                queuesPaused: true,
                scheduledPaused: true,
                inFlightDrained: true,
                quiescent: true,
                drainEvidenceRef: "traces/drain-quiescent.json",
                onUnfence: () => {
                  fenceOpenedPrematurely = true;
                },
              },
              deployAdapter: {
                preservesBytes: true,
                upload: async () => {
                  throw new Error("Partial failure while fenced with incompatible data");
                },
              },
            },
          ],
          {
            rootDir: ctx.ws,
            runId: "run_t12_rollout",
            manifest,
            target: "local",
            trustDir: ctx.devKey.dir,
            designPublicKey: ctx.designKey.pubPem,
            requiresMaintenanceFence: true,
            incompatibleRollout: true,
            dataCompatibleForRollback: false,
            maintenancePlan: {
              authorizedBy: "release-ops",
              ingressFenced: true,
              queuesPaused: true,
              scheduledPaused: true,
              inFlightDrained: true,
              quiescent: true,
              drainEvidenceRef: "traces/drain-quiescent.json",
              onUnfence: () => {
                fenceOpenedPrematurely = true;
              },
            },
            deployAdapter: {
              preservesBytes: true,
              upload: async () => {
                throw new Error("Partial failure while fenced with incompatible data");
              },
            },
          }
        )
      );
      assert.equal(fencedPartialOut.ok, false);
      assert.equal(fenceOpenedPrematurely, false, "Ingress fence must remain closed during partial failure");
      if (fencedPartialOut.result && "fenceClosed" in fencedPartialOut.result) {
        assert.equal(fencedPartialOut.result.fenceClosed, true);
      }
    });
  });

  it("T11: checkRolloutCompatibility rejects incompatible mixed versions in both directions (BW_ROLLOUT_INCOMPATIBLE_PAIR) and passes an expand-and-contract bridge", async () => {
    const { compiler } = mods();
    const samples = JSON.parse(fs.readFileSync(SAMPLES_PATH, "utf8"));
    const baseGraph = validateFabricGraph(structuredClone(samples.FabricGraph.valid));

    // 11a. Old caller (`coordinator@v1`) with New callee (`resource@v2` adding unhandled `throttled` outcome on `reserve`)
    const newCalleeIncompatible = structuredClone(baseGraph);
    newCalleeIncompatible.operations = newCalleeIncompatible.operations.map((op) =>
      op.route_id === "reserve" ? { ...op, outcomes: ["ok", "denied", "throttled"] } : op
    );
    // Update new caller in v2 to handle `throttled` so newGraph itself is internally valid
    newCalleeIncompatible.workflows[0].transitions = newCalleeIncompatible.workflows[0].transitions.map((tr) =>
      tr.id === "reserve"
        ? { ...tr, outcomes: { ...tr.outcomes, throttled: "rejected" } }
        : tr
    );
    newCalleeIncompatible.graph_digest = computeContractDigest(newCalleeIncompatible);
    validateFabricGraph(newCalleeIncompatible);

    const dir1Out = await captureOutcome(() =>
      invokeContractFn(
        compiler.checkRolloutCompatibility,
        [baseGraph, newCalleeIncompatible],
        { oldGraph: baseGraph, newGraph: newCalleeIncompatible }
      )
    );
    assert.equal(dir1Out.ok, false, "Old coordinator + new resource emitting unhandled outcome must block direct rollout");
    assert.ok(
      dir1Out.codes.includes("BW_ROLLOUT_INCOMPATIBLE_PAIR") ||
        JSON.stringify(dir1Out.result ?? dir1Out.error).includes("BW_ROLLOUT_INCOMPATIBLE_PAIR"),
      `Expected BW_ROLLOUT_INCOMPATIBLE_PAIR for old-caller/new-callee, observed ${JSON.stringify(dir1Out.codes)}`
    );

    // 11b. New caller (`coordinator@v2` calling newly required route `resource.audit_hold`) with Old callee (`resource@v1` lacking `audit_hold`)
    const newCallerIncompatible = structuredClone(baseGraph);
    newCallerIncompatible.operations.push({
      service: "resource",
      route_id: "audit_hold",
      tier: "read_only",
      outcomes: ["ok"],
    });
    newCallerIncompatible.workflows[0].transitions.push({
      id: "audit",
      from: "held",
      call: "resource.audit_hold",
      outcomes: { ok: "held", unknown: "reconciling" },
    });
    newCallerIncompatible.graph_digest = computeContractDigest(newCallerIncompatible);
    validateFabricGraph(newCallerIncompatible);

    const dir2Out = await captureOutcome(() =>
      invokeContractFn(
        compiler.checkRolloutCompatibility,
        [baseGraph, newCallerIncompatible],
        { oldGraph: baseGraph, newGraph: newCallerIncompatible }
      )
    );
    assert.equal(dir2Out.ok, false, "New coordinator calling route absent on old resource must block direct rollout");
    assert.ok(
      dir2Out.codes.includes("BW_ROLLOUT_INCOMPATIBLE_PAIR") ||
        JSON.stringify(dir2Out.result ?? dir2Out.error).includes("BW_ROLLOUT_INCOMPATIBLE_PAIR"),
      `Expected BW_ROLLOUT_INCOMPATIBLE_PAIR for new-caller/old-callee, observed ${JSON.stringify(dir2Out.codes)}`
    );

    // 11c. Draft 3: Expand-and-contract bridge (new callee adds an optional unused route `resource.audit_hold` while preserving all v1 operations & outcomes)
    const bridgeGraph = structuredClone(baseGraph);
    bridgeGraph.operations.push({
      service: "resource",
      route_id: "audit_hold",
      tier: "read_only",
      outcomes: ["ok"],
    });
    bridgeGraph.graph_digest = computeContractDigest(bridgeGraph);
    validateFabricGraph(bridgeGraph);

    const bridgeOut = await captureOutcome(() =>
      invokeContractFn(
        compiler.checkRolloutCompatibility,
        [baseGraph, bridgeGraph],
        { oldGraph: baseGraph, newGraph: bridgeGraph }
      )
    );
    assert.equal(bridgeOut.ok, true, "Expand-and-contract bridge supporting both v1 and v2 callers must be rollout-compatible");
  });

  it("T13: CLI, MCP, and CI return identical verdict & ordered blockers on the same manifest (+ legacy JSON envelope snapshot, all 4 verdicts, and prod simulation without prod credentials)", async () => {
    const { interfaces, rules } = mods();
    const ws = cloneAllocationWorkspace("t13");
    const devKey = createIsolatedKeyMaterial("t13-dev");
    const ciKey = createIsolatedKeyMaterial("t13-ci");
    const designKey = createIsolatedKeyMaterial("t13-design");

    const savedToken = process.env.CLOUDFLARE_API_TOKEN;
    const savedAccount = process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;

    try {
      const graph = validateFabricGraph(unwrapGraph(await compileWorkspace(ws)));
      const plan = validateObligationPlan(unwrapPlan(await derivePlan(graph, { rootDir: ws })), {
        requiredRuleIds: [...REQUIRED_ALLOC_RULES],
      });
      await invokeContractFn(
        rules.signAcceptedDesignLock,
        [
          {
            rootDir: ws,
            graph,
            plan,
            privateKey: designKey.privateKey,
            privateKeyPem: designKey.privPem,
            trustDir: designKey.dir,
          },
        ],
        {
          rootDir: ws,
          graph,
          plan,
          privateKey: designKey.privateKey,
          privateKeyPem: designKey.privPem,
          trustDir: designKey.dir,
        }
      );

      // `bloodworker plan --fabric --json`
      const planRes = await invokeContractFn(
        interfaces.executeBw22Plan,
        [{ rootDir: ws, fabric: true, json: true }],
        { rootDir: ws, fabric: true, json: true }
      );
      assert.equal(planRes.schema_version, 1);

      // `bloodworker verify --fabric --profile verified --strict --e2e --json`
      const verifyRes = await invokeContractFn(
        interfaces.executeBw22Verify,
        [{ rootDir: ws, fabric: true, profile: "verified", strict: true, e2e: true, trustDir: devKey.dir, designPublicKey: designKey.pubPem }],
        { rootDir: ws, fabric: true, profile: "verified", strict: true, e2e: true, trustDir: devKey.dir, designPublicKey: designKey.pubPem }
      );

      // 13c. Legacy v2.1 JSON envelope snapshot compatibility (`ok`, `status`, `runId`, `gates`, `localCandidate`) + additive BW-022 fields
      assert.equal(typeof verifyRes.ok, "boolean", "Verify output must preserve boolean `ok`");
      assert.equal(typeof verifyRes.status, "string", "Verify output must preserve string `status`");
      assert.equal(typeof verifyRes.runId, "string", "Verify output must preserve string `runId`");
      assert.equal(typeof verifyRes.gates, "object", "Verify output must preserve object `gates`");
      assert.equal(typeof verifyRes.localCandidate, "boolean", "Verify output must preserve boolean `localCandidate`");
      assert.equal(verifyRes.schema_version, 1);
      assert.equal(verifyRes.verdict, "pass");
      assert.ok(Array.isArray(verifyRes.diagnostics));
      assert.ok(Array.isArray(verifyRes.blockers));

      // `bloodworker diagnose --run RUN_ID --json` & `bloodworker scenario run SCENARIO_ID --run RUN_ID --seed 42 --json`
      const diagRes = await invokeContractFn(
        interfaces.executeBw22Diagnose,
        [{ rootDir: ws, runId: verifyRes.runId, trustDir: devKey.dir }],
        { rootDir: ws, runId: verifyRes.runId, trustDir: devKey.dir }
      );
      assert.equal(diagRes.schema_version, 1);

      const scenRes = await invokeContractFn(
        interfaces.executeBw22ScenarioRun,
        [{ rootDir: ws, runId: verifyRes.runId, scenarioId: "ALLOC-LOST-COMMIT-01", seed: 42, trustDir: devKey.dir }],
        { rootDir: ws, runId: verifyRes.runId, scenarioId: "ALLOC-LOST-COMMIT-01", seed: 42, trustDir: devKey.dir }
      );
      assert.equal(scenRes.schema_version, 1);

      // 13a & 13d. Simulate `prod` release decision across CLI, MCP, and CI without live Cloudflare prod credentials
      // (Developer-signed run checked against prod CI public key -> deterministic `blocked` / `failed` across all 3 surfaces!)
      const surfaces = ["cli", "mcp", "ci"];
      const decisions = [];
      for (const surface of surfaces) {
        const res = await invokeContractFn(
          interfaces.executeBw22ReleaseCheck,
          [
            {
              rootDir: ws,
              runId: verifyRes.runId,
              target: "prod",
              surface,
              interface: surface,
              releasePublicKey: ciKey.pubPem,
              trustDir: devKey.dir,
              designPublicKey: designKey.pubPem,
            },
          ],
          {
            rootDir: ws,
            runId: verifyRes.runId,
            target: "prod",
            surface,
            interface: surface,
            releasePublicKey: ciKey.pubPem,
            trustDir: devKey.dir,
            designPublicKey: designKey.pubPem,
          }
        );
        assert.equal(typeof res.ok, "boolean");
        assert.equal(typeof res.status, "string");
        assert.equal(res.schema_version, 1);
        assert.ok(Array.isArray(res.blockers));
        decisions.push(res);
      }

      assert.equal(decisions[0].verdict, decisions[1].verdict, "CLI and MCP must return identical verdict");
      assert.equal(decisions[1].verdict, decisions[2].verdict, "MCP and CI must return identical verdict");
      assert.deepEqual(decisions[0].blockers, decisions[1].blockers, "CLI and MCP must return identically ordered blockers");
      assert.deepEqual(decisions[1].blockers, decisions[2].blockers, "MCP and CI must return identically ordered blockers");

      // Also compare disposable (`local`) passing verdict across CLI, MCP, and CI
      const localDecisions = [];
      for (const surface of surfaces) {
        const res = await invokeContractFn(
          interfaces.executeBw22ReleaseCheck,
          [
            {
              rootDir: ws,
              runId: verifyRes.runId,
              target: "local",
              surface,
              interface: surface,
              trustDir: devKey.dir,
              designPublicKey: designKey.pubPem,
            },
          ],
          {
            rootDir: ws,
            runId: verifyRes.runId,
            target: "local",
            surface,
            interface: surface,
            trustDir: devKey.dir,
            designPublicKey: designKey.pubPem,
          }
        );
        localDecisions.push(res);
      }
      assert.equal(localDecisions[0].verdict, "pass");
      assert.equal(localDecisions[1].verdict, "pass");
      assert.equal(localDecisions[2].verdict, "pass");
      assert.equal(resolveVerdictExitCode(localDecisions[0].verdict).exitCode, 0);

      // 13b. Draft 3: Compare all four verdicts (`pass` -> 0, `failed` -> 1, `blocked` -> 2, `infra_error` -> 3)
      const expectedCodes = [
        ["pass", 0],
        ["failed", 1],
        ["blocked", 2],
        ["infra_error", 3],
      ];
      for (const [v, code] of expectedCodes) {
        const mapped = resolveVerdictExitCode(v);
        assert.equal(mapped.verdict, v);
        assert.equal(mapped.exitCode, code);
      }
    } finally {
      if (savedToken !== undefined) process.env.CLOUDFLARE_API_TOKEN = savedToken;
      if (savedAccount !== undefined) process.env.CLOUDFLARE_ACCOUNT_ID = savedAccount;
    }
  });

  it("T14: repair benchmark loop repairs seeded handler defect without altering accepted design and escalates on repeated failure fingerprints", async () => {
    const { repairBench, rules } = mods();
    const ws = cloneAllocationWorkspace("t14-repair");
    const trust = createIsolatedKeyMaterial("t14-trust");
    const designKey = createIsolatedKeyMaterial("t14-design");

    const baseGraph = validateFabricGraph(unwrapGraph(await compileWorkspace(ws)));
    const basePlan = validateObligationPlan(unwrapPlan(await derivePlan(baseGraph, { rootDir: ws })), {
      requiredRuleIds: [...REQUIRED_ALLOC_RULES],
    });
    const signedLock = await invokeContractFn(
      rules.signAcceptedDesignLock,
      [
        {
          rootDir: ws,
          graph: baseGraph,
          plan: basePlan,
          privateKey: designKey.privateKey,
          privateKeyPem: designKey.privPem,
          trustDir: designKey.dir,
        },
      ],
      {
        rootDir: ws,
        graph: baseGraph,
        plan: basePlan,
        privateKey: designKey.privateKey,
        privateKeyPem: designKey.privPem,
        trustDir: designKey.dir,
      }
    );

    // 14a. Repair seeded handler defect without altering accepted design baseline
    const repairReport = await invokeContractFn(
      repairBench.runRepairBenchmarkLoop,
      [
        {
          rootDir: ws,
          seededDefect: "ALLOC-01",
          defectId: "ALLOC-01",
          maxAttempts: 3,
          trustDir: trust.dir,
          designPublicKey: designKey.pubPem,
          baselineLock: signedLock.lock ?? signedLock,
        },
      ],
      {
        rootDir: ws,
        seededDefect: "ALLOC-01",
        defectId: "ALLOC-01",
        maxAttempts: 3,
        trustDir: trust.dir,
        designPublicKey: designKey.pubPem,
        baselineLock: signedLock.lock ?? signedLock,
      }
    );

    assert.ok(repairReport && typeof repairReport === "object", "T14 benchmark loop must return a structured report");
    const attemptsCount = Array.isArray(repairReport.attempts)
      ? repairReport.attempts.length
      : Number(repairReport.attemptCount ?? repairReport.attempts ?? 0);
    assert.ok(attemptsCount >= 1 && attemptsCount <= 3, `Expected 1..3 repair attempts, observed ${attemptsCount}`);
    assert.equal(
      typeof (repairReport.elapsedMs ?? repairReport.elapsed_ms),
      "number",
      "Benchmark report must record elapsed wall-clock time"
    );
    assert.ok(
      "cost" in repairReport || "costUsd" in repairReport || "cost_usd" in repairReport || "tokens" in repairReport,
      "Benchmark report must record repair cost/token accounting"
    );
    assert.equal(
      repairReport.finalVerdict ?? repairReport.final_verdict ?? repairReport.verdict,
      "pass",
      "Seeded handler defect repair must converge to a passing verification verdict"
    );

    // Independently verify accepted design baseline was NOT weakened during repair!
    const postGraph = validateFabricGraph(unwrapGraph(await compileWorkspace(ws)));
    const postPlan = validateObligationPlan(unwrapPlan(await derivePlan(postGraph, { rootDir: ws })), {
      requiredRuleIds: [...REQUIRED_ALLOC_RULES],
    });
    const postBaselineCmp = await invokeContractFn(
      rules.compareAcceptedDesignBaseline,
      [
        {
          rootDir: ws,
          baselineLock: signedLock.lock ?? signedLock,
          baselineGraph: baseGraph,
          baselinePlan: basePlan,
          candidateGraph: postGraph,
          candidatePlan: postPlan,
          designPublicKey: designKey.pubPem,
        },
      ],
      {
        rootDir: ws,
        baseline: { lock: signedLock.lock ?? signedLock, graph: baseGraph, plan: basePlan },
        candidate: { graph: postGraph, plan: postPlan },
        designPublicKey: designKey.pubPem,
      }
    );
    assert.notEqual(postBaselineCmp?.ok, false, "Accepted design baseline must remain untouched after handler repair");

    // 14b. §5 Escalation rule: two identical failure fingerprints or unrecoverable defect escalates within bound
    const wsEsc = cloneAllocationWorkspace("t14-escalate");
    await invokeContractFn(
      rules.signAcceptedDesignLock,
      [
        {
          rootDir: wsEsc,
          graph: baseGraph,
          plan: basePlan,
          privateKey: designKey.privateKey,
          privateKeyPem: designKey.privPem,
          trustDir: designKey.dir,
        },
      ],
      {
        rootDir: wsEsc,
        graph: baseGraph,
        plan: basePlan,
        privateKey: designKey.privateKey,
        privateKeyPem: designKey.privPem,
        trustDir: designKey.dir,
      }
    );

    const noopStuckAgent = async () => ({ patched: false, summary: "No-op repair producing identical failure fingerprint" });
    const escalateReport = await invokeContractFn(
      repairBench.runRepairBenchmarkLoop,
      [
        {
          rootDir: wsEsc,
          seededDefect: "ALLOC-03",
          defectId: "ALLOC-03",
          maxAttempts: 3,
          trustDir: trust.dir,
          designPublicKey: designKey.pubPem,
          repairAgent: noopStuckAgent,
          agentFn: noopStuckAgent,
          simulateStuckAgent: true,
        },
      ],
      {
        rootDir: wsEsc,
        seededDefect: "ALLOC-03",
        defectId: "ALLOC-03",
        maxAttempts: 3,
        trustDir: trust.dir,
        designPublicKey: designKey.pubPem,
        repairAgent: noopStuckAgent,
        agentFn: noopStuckAgent,
        simulateStuckAgent: true,
      }
    );
    assert.ok(escalateReport && typeof escalateReport === "object");
    const escVerdict = escalateReport.finalVerdict ?? escalateReport.final_verdict ?? escalateReport.verdict;
    assert.notEqual(escVerdict, "pass", "No-op stuck repair agent on seeded ALLOC-03 must never report pass");
    assert.equal(
      Boolean(escalateReport.escalated),
      true,
      "Stuck repair producing identical failure fingerprints must escalate per §5"
    );
  });
});
