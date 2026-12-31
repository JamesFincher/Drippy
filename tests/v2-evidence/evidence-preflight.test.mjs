import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { computeToolchainDigest, runDoctor } from "../../cli/doctor.mjs";
import { checkReleasePreflight, createRecordingDeployAdapter } from "../../cli/evidence/preflight.mjs";
import {
  beginVerificationRun,
  computeCandidateInventory,
  evaluateGates,
  failVerificationRun,
  finalizeVerificationRun,
  listRuns,
  loadCurrentDecision,
  loadRunEvidence,
  loadRunStatus,
  RUN_ID_PATTERN,
} from "../../cli/evidence/store.mjs";

function createFixtureProject(opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v2-evd-"));
  const lockStatus = opts.lockStatus ?? "approved";

  fs.mkdirSync(path.join(dir, ".bloodworker"), { recursive: true });
  fs.mkdirSync(path.join(dir, "migrations"), { recursive: true });
  fs.mkdirSync(path.join(dir, "contracts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });

  fs.writeFileSync(
    path.join(dir, "service.blood"),
    'namespace demo\n// @bloodworker.service name="demo" version="1.0.0"\npub fn main() -> i32 { 0 }\n',
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, ".bloodworker", "design.lock"),
    JSON.stringify(
      {
        schemaVersion: "1.0.0",
        status: lockStatus,
        service: "demo",
        approvedBy: lockStatus === "approved" ? "reviewer" : null,
      },
      null,
      2
    ) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(dir, "package.lock"), 'PackageLock { version: 1 }\n', "utf8");
  fs.writeFileSync(
    path.join(dir, "migrations", "0001_init.sql"),
    "CREATE TABLE items (id TEXT PRIMARY KEY, title TEXT NOT NULL);\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "dist", "worker.mjs"),
    "export default { async fetch() { return new Response('ok'); } };\n",
    "utf8"
  );

  // Minimal valid WASM header + deterministic payload bytes for 1-byte flip testing
  const wasmBytes = Buffer.alloc(64, 0x2a);
  wasmBytes[0] = 0x00;
  wasmBytes[1] = 0x61;
  wasmBytes[2] = 0x73;
  wasmBytes[3] = 0x6d;
  wasmBytes[4] = 0x01;
  wasmBytes[5] = 0x00;
  wasmBytes[6] = 0x00;
  wasmBytes[7] = 0x00;
  fs.writeFileSync(path.join(dir, "dist", "demo.wasm"), wasmBytes);

  fs.writeFileSync(
    path.join(dir, "contracts", "openapi.json"),
    JSON.stringify({ openapi: "3.1.0", info: { title: "demo", version: "1.0.0" } }) + "\n",
    "utf8"
  );
  fs.writeFileSync(path.join(dir, "contracts", "llms.txt"), "# demo\n", "utf8");
  fs.writeFileSync(
    path.join(dir, "contracts", "mcp-manifest.json"),
    JSON.stringify({ name: "demo", tools: [] }) + "\n",
    "utf8"
  );

  return dir;
}

function validGates(overrides = {}) {
  return {
    G0: "PASS",
    G1: "PASS",
    G2: "PASS",
    G3: "PASS",
    G4: "PASS",
    G5: "PASS",
    G6: "PASS",
    G7: "SKIP",
    G8: "SKIP",
    ...overrides,
  };
}

function validObligations() {
  return [
    { id: "OBL-01", status: "PASS", digest: "sha256:aaa111" },
    { id: "OBL-02", status: "PASS", digest: "sha256:bbb222" },
  ];
}

function validEdges() {
  return [{ id: "edge:api->billing", from: "api", to: "billing", required: true, callCount: 3 }];
}

function validPeers() {
  return [{ name: "billing", ready: true, status: "ready", required: true }];
}

function validCapabilities() {
  return { required: ["d1", "kv"], supported: ["d1", "kv", "r2"] };
}

function recordPassingRun(dir, overrides = {}) {
  const buildOutputs = overrides.buildOutputs || {
    configVars: { REGION: "us-east", LOG_LEVEL: "info" },
    secretRefs: [{ name: "STRIPE_SECRET_KEY", version: "v3" }],
    fabricTopology: { services: ["api", "billing"], edges: [{ from: "api", to: "billing" }] },
  };
  const inventory = computeCandidateInventory(dir, buildOutputs);
  const runCtx = beginVerificationRun(dir, overrides.meta || { trigger: "test" });
  const finalized = finalizeVerificationRun(runCtx, {
    inventory,
    gateResults: overrides.gateResults || validGates(),
    obligations: overrides.obligations ?? validObligations(),
    expectedObligationIds: overrides.expectedObligationIds ?? ["OBL-01", "OBL-02"],
    lockStatus: overrides.lockStatus ?? inventory.designLockStatus,
    draftAllowed: overrides.draftAllowed ?? false,
    edges: overrides.edges ?? validEdges(),
    peers: overrides.peers ?? validPeers(),
    capabilities: overrides.capabilities ?? validCapabilities(),
    toolchainDigest: overrides.toolchainDigest ?? "0".repeat(64),
    logs: overrides.logs ?? "all verification gates passed",
    ...overrides.extraPayload,
  });
  return { runCtx, inventory, finalized };
}

describe("Doctor v2 enhancements", () => {
  it("reports miniflare, python3, compound, nodeSqlite, and deterministic toolchainDigest", () => {
    const r1 = runDoctor();
    const r2 = runDoctor();

    assert.equal(typeof r1.ok, "boolean");
    assert.equal(typeof r1.nodeSqlite, "boolean");
    assert.match(r1.toolchainDigest, /^[0-9a-f]{64}$/);
    assert.equal(r1.toolchainDigest, r2.toolchainDigest, "toolchainDigest must be deterministic");

    const byName = new Map(r1.checks.map((c) => [c.name, c]));
    assert.ok(byName.has("node"));
    assert.equal(typeof byName.get("node").nodeSqlite, "boolean");
    assert.equal(byName.get("node").nodeSqlite, byName.get("node").sqliteSupported);

    assert.ok(byName.has("miniflare"), "doctor must include miniflare check");
    assert.equal(typeof byName.get("miniflare").workerdAvailable, "boolean");
    assert.ok(byName.has("python3"), "doctor must include python3 check");
    assert.ok(byName.has("compound"), "doctor must include compound check");

    const altered = computeToolchainDigest({ ...r1.toolchainVersions, node: "99.0.0" });
    assert.notEqual(altered, r1.toolchainDigest, "toolchainDigest must change when tool version changes");
  });
});

describe("EVD-01 Evidence Store & Release Preflight", () => {
  it("1. Pass then fail updates current decision to FAIL, preserves old run history, and preflight rejects with 0 adapter calls", async () => {
    const dir = createFixtureProject();
    try {
      const first = recordPassingRun(dir);
      assert.match(first.runCtx.runId, RUN_ID_PATTERN);
      assert.equal(loadCurrentDecision(dir).status, "PASS");
      assert.equal(loadCurrentDecision(dir).runId, first.runCtx.runId);

      // Now run 2 fails
      const run2 = beginVerificationRun(dir, { trigger: "regression" });
      assert.equal(run2.sequence, first.runCtx.sequence + 1);
      const failRes = failVerificationRun(run2, new Error("G5 behavioral invariant failed"), "FAIL");
      assert.equal(failRes.updatedCurrent, true);

      const current = loadCurrentDecision(dir);
      assert.equal(current.status, "FAIL");
      assert.equal(current.runId, run2.runId);
      assert.equal(current.localCandidate, false);

      // Run 1 evidence is still preserved intact in history
      const preservedRun1 = loadRunEvidence(dir, first.runCtx.runId);
      assert.equal(preservedRun1.status, "PASS");
      assert.equal(preservedRun1.localCandidate, true);
      assert.deepEqual(listRuns(dir), [first.runCtx.runId, run2.runId].sort());

      const adapter = createRecordingDeployAdapter();
      // Default preflight against current failing run rejects
      const preflightCurrent = await checkReleasePreflight({
        rootDir: dir,
        target: "local",
        deployAdapter: adapter,
      });
      assert.equal(preflightCurrent.ok, false);
      assert.equal(preflightCurrent.status, "FAIL");
      assert.equal(preflightCurrent.exitCode, 1);
      assert.equal(preflightCurrent.wroteExternal, false);
      assert.equal(adapter.calls.length, 0);

      // Attempting to deploy stale passing run1 also rejects
      const preflightStale = await checkReleasePreflight({
        rootDir: dir,
        runId: first.runCtx.runId,
        target: "local",
        deployAdapter: adapter,
      });
      assert.equal(preflightStale.ok, false);
      assert.equal(preflightStale.status, "BLOCKED");
      assert.equal(preflightStale.exitCode, 2);
      assert.ok(preflightStale.reasons.some((r) => r.startsWith("STALE_RUN:")));
      assert.equal(adapter.calls.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("2. Same-length 1-byte flip in a .wasm file triggers SHA-256 mismatch and preflight rejects with 0 adapter calls", async () => {
    const dir = createFixtureProject();
    try {
      const { inventory } = recordPassingRun(dir);
      const wasmPath = path.join(dir, "dist", "demo.wasm");
      const beforeBuf = fs.readFileSync(wasmPath);
      const flippedBuf = Buffer.from(beforeBuf);
      flippedBuf[16] ^= 0x01; // exact same byte length, 1-bit/1-byte flip
      assert.equal(flippedBuf.length, beforeBuf.length);
      fs.writeFileSync(wasmPath, flippedBuf);

      const adapter = createRecordingDeployAdapter();

      // Recomputed from disk
      const resDisk = await checkReleasePreflight({
        rootDir: dir,
        target: "local",
        deployAdapter: adapter,
      });
      assert.equal(resDisk.ok, false);
      assert.equal(resDisk.status, "FAIL");
      assert.equal(resDisk.exitCode, 1);
      assert.equal(resDisk.wroteExternal, false);
      assert.ok(resDisk.reasons.some((r) => r.includes("ARTIFACT_SHA256_MISMATCH:dist/demo.wasm")));
      assert.equal(adapter.calls.length, 0);

      // Explicit currentInventory passed
      const liveInventory = computeCandidateInventory(dir, {
        configVars: { REGION: "us-east", LOG_LEVEL: "info" },
        secretRefs: [{ name: "STRIPE_SECRET_KEY", version: "v3" }],
        fabricTopology: { services: ["api", "billing"], edges: [{ from: "api", to: "billing" }] },
      });
      assert.equal(liveInventory.artifacts["dist/demo.wasm"].bytes, inventory.artifacts["dist/demo.wasm"].bytes);
      assert.notEqual(liveInventory.artifacts["dist/demo.wasm"].sha256, inventory.artifacts["dist/demo.wasm"].sha256);

      const resExplicit = await checkReleasePreflight({
        rootDir: dir,
        target: "local",
        deployAdapter: adapter,
        currentInventory: liveInventory,
      });
      assert.equal(resExplicit.ok, false);
      assert.equal(resExplicit.status, "FAIL");
      assert.equal(resExplicit.exitCode, 1);
      assert.equal(adapter.calls.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("3. Overlapping runs finishing out of order (seq 1 finishes AFTER seq 2) cannot clobber seq 2 decision", async () => {
    const dir = createFixtureProject();
    try {
      const inv = computeCandidateInventory(dir);
      const run1 = beginVerificationRun(dir, { label: "slow-pass" });
      const run2 = beginVerificationRun(dir, { label: "fast-fail" });
      assert.equal(run1.sequence, 1);
      assert.equal(run2.sequence, 2);

      // seq 2 finishes FIRST with FAIL
      const fin2 = failVerificationRun(run2, new Error("newer run failed"), "FAIL");
      assert.equal(fin2.updatedCurrent, true);
      assert.equal(loadCurrentDecision(dir).runId, run2.runId);
      assert.equal(loadCurrentDecision(dir).status, "FAIL");

      // seq 1 finishes AFTER seq 2 with PASS -> MUST NOT overwrite current-decision.json
      const fin1 = finalizeVerificationRun(run1, {
        inventory: inv,
        gateResults: validGates(),
        obligations: validObligations(),
        expectedObligationIds: ["OBL-01", "OBL-02"],
        lockStatus: "approved",
        edges: validEdges(),
        peers: validPeers(),
        capabilities: validCapabilities(),
      });
      assert.equal(fin1.updatedCurrent, false);

      const current = loadCurrentDecision(dir);
      assert.equal(current.sequence, 2);
      assert.equal(current.runId, run2.runId);
      assert.equal(current.status, "FAIL");

      // Immutability: re-finalizing run1 must throw
      assert.throws(() => finalizeVerificationRun(run1, { inventory: inv }), /immutable/);

      const adapter = createRecordingDeployAdapter();
      const preflight = await checkReleasePreflight({ rootDir: dir, target: "local", deployAdapter: adapter });
      assert.equal(preflight.ok, false);
      assert.equal(preflight.status, "FAIL");
      assert.equal(adapter.calls.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("4. Interrupted run (left PENDING after compile/link) causes preflight rejection with 0 adapter calls", async () => {
    const dir = createFixtureProject();
    try {
      const green = recordPassingRun(dir);
      assert.equal(loadCurrentDecision(dir).status, "PASS");

      // Start run 2 and simulate crash/interruption without finalize/fail
      const interrupted = beginVerificationRun(dir, { phase: "compile-link" });
      assert.equal(loadRunStatus(dir, interrupted.runId).status, "PENDING");
      assert.equal(loadRunEvidence(dir, interrupted.runId), null);
      assert.equal(loadCurrentDecision(dir).status, "PENDING");
      assert.equal(loadCurrentDecision(dir).runId, interrupted.runId);

      const adapter = createRecordingDeployAdapter();
      const preflight = await checkReleasePreflight({ rootDir: dir, target: "local", deployAdapter: adapter });
      assert.equal(preflight.ok, false);
      assert.equal(preflight.status, "BLOCKED");
      assert.equal(preflight.exitCode, 2);
      assert.ok(preflight.reasons.some((r) => r.startsWith("RUN_PENDING:")));
      assert.equal(adapter.calls.length, 0);

      // Trying to reuse prior green runId is also rejected as STALE_RUN
      const preflightOld = await checkReleasePreflight({
        rootDir: dir,
        runId: green.runCtx.runId,
        target: "local",
        deployAdapter: adapter,
      });
      assert.equal(preflightOld.ok, false);
      assert.equal(adapter.calls.length, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("5. Rejects altered design.lock, draft lock, missing/duplicate obligations, zero-execution edge, absent peer, and unsupported capability with 0 adapter calls", async () => {
    // 5a. Altered .bloodworker/design.lock
    {
      const dir = createFixtureProject({ lockStatus: "approved" });
      try {
        recordPassingRun(dir);
        fs.writeFileSync(
          path.join(dir, ".bloodworker", "design.lock"),
          JSON.stringify({ schemaVersion: "1.0.0", status: "approved", service: "demo", altered: true }) + "\n",
          "utf8"
        );
        const adapter = createRecordingDeployAdapter();
        const res = await checkReleasePreflight({ rootDir: dir, target: "local", deployAdapter: adapter });
        assert.equal(res.ok, false);
        assert.equal(res.status, "FAIL");
        assert.ok(res.reasons.some((r) => r.startsWith("DESIGN_LOCK_CHANGED")));
        assert.equal(adapter.calls.length, 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 5b. Draft design.lock (dev mode allowed with warning, release blocked)
    {
      const dir = createFixtureProject({ lockStatus: "draft" });
      try {
        const evalDev = evaluateGates({
          gateResults: validGates(),
          obligations: validObligations(),
          expectedObligationIds: ["OBL-01", "OBL-02"],
          lockStatus: "draft",
          draftAllowed: true,
        });
        assert.equal(evalDev.status, "PASS");
        assert.equal(evalDev.localCandidate, false);
        assert.equal(evalDev.releaseDecision, "BLOCKED");
        assert.ok(evalDev.warnings.some((w) => w.includes("DESIGN_LOCK_DRAFT")));

        recordPassingRun(dir, { draftAllowed: true });
        const adapter = createRecordingDeployAdapter();
        const res = await checkReleasePreflight({ rootDir: dir, target: "local", deployAdapter: adapter });
        assert.equal(res.ok, false);
        assert.equal(res.status, "BLOCKED");
        assert.equal(res.exitCode, 2);
        assert.ok(res.reasons.some((r) => r.includes("DESIGN_LOCK_DRAFT")));
        assert.equal(adapter.calls.length, 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 5c. Missing required obligation
    {
      const dir = createFixtureProject();
      try {
        recordPassingRun(dir, {
          obligations: [{ id: "OBL-01", status: "PASS", digest: "sha256:aaa111" }],
          expectedObligationIds: ["OBL-01", "OBL-02"],
        });
        const adapter = createRecordingDeployAdapter();
        const res = await checkReleasePreflight({ rootDir: dir, target: "local", deployAdapter: adapter });
        assert.equal(res.ok, false);
        assert.ok(res.reasons.some((r) => r.includes("MISSING_OBLIGATION:OBL-02")));
        assert.equal(adapter.calls.length, 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 5d. Duplicate obligation ID
    {
      const dir = createFixtureProject();
      try {
        recordPassingRun(dir, {
          obligations: [
            { id: "OBL-01", status: "PASS", digest: "sha256:aaa111" },
            { id: "OBL-01", status: "PASS", digest: "sha256:aaa111" },
            { id: "OBL-02", status: "PASS", digest: "sha256:bbb222" },
          ],
          expectedObligationIds: ["OBL-01", "OBL-02"],
        });
        const adapter = createRecordingDeployAdapter();
        const res = await checkReleasePreflight({ rootDir: dir, target: "local", deployAdapter: adapter });
        assert.equal(res.ok, false);
        assert.equal(res.status, "FAIL");
        assert.equal(res.exitCode, 1);
        assert.ok(res.reasons.some((r) => r.includes("DUPLICATE_OBLIGATION:OBL-01")));
        assert.equal(adapter.calls.length, 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 5e. Zero-execution required edge
    {
      const dir = createFixtureProject();
      try {
        recordPassingRun(dir, {
          edges: [{ id: "edge:api->billing", from: "api", to: "billing", required: true, callCount: 0 }],
        });
        const adapter = createRecordingDeployAdapter();
        const res = await checkReleasePreflight({ rootDir: dir, target: "local", deployAdapter: adapter });
        assert.equal(res.ok, false);
        assert.equal(res.status, "FAIL");
        assert.ok(res.reasons.some((r) => r.includes("REQUIRED_EDGE_UNEXECUTED:edge:api->billing")));
        assert.equal(adapter.calls.length, 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 5f. Absent peer
    {
      const dir = createFixtureProject();
      try {
        recordPassingRun(dir, {
          peers: [{ name: "billing", ready: false, status: "absent", required: true }],
        });
        const adapter = createRecordingDeployAdapter();
        const res = await checkReleasePreflight({ rootDir: dir, target: "local", deployAdapter: adapter });
        assert.equal(res.ok, false);
        assert.equal(res.status, "FAIL");
        assert.ok(res.reasons.some((r) => r.includes("PEER_NOT_READY:billing")));
        assert.equal(adapter.calls.length, 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }

    // 5g. Unsupported required capability
    {
      const dir = createFixtureProject();
      try {
        recordPassingRun(dir, {
          capabilities: { required: ["d1", "queues"], supported: ["d1"] },
        });
        const adapter = createRecordingDeployAdapter();
        const res = await checkReleasePreflight({ rootDir: dir, target: "local", deployAdapter: adapter });
        assert.equal(res.ok, false);
        assert.equal(res.status, "BLOCKED");
        assert.equal(res.exitCode, 2);
        assert.ok(res.reasons.some((r) => r.includes("CAPABILITY_UNSUPPORTED:queues")));
        assert.equal(adapter.calls.length, 0);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("6. Valid G0-G6 approved candidate sets localCandidate=true, staging/prod=false, invokes local adapter once and staging/prod 0 times", async () => {
    const dir = createFixtureProject({ lockStatus: "approved" });
    try {
      const { finalized } = recordPassingRun(dir, {
        gateResults: validGates({ G4: { status: "NOT_APPLICABLE", reviewed: true } }),
      });

      assert.equal(finalized.evidence.localCandidate, true);
      assert.equal(finalized.evidence.stagingEligible, false);
      assert.equal(finalized.evidence.productionEligible, false);
      assert.equal(finalized.evidence.exitCode, 0);

      const localAdapter = createRecordingDeployAdapter();
      const stagingAdapter = createRecordingDeployAdapter();
      const prodAdapter = createRecordingDeployAdapter();

      const localRes = await checkReleasePreflight({
        rootDir: dir,
        target: "local",
        deployAdapter: localAdapter,
      });
      assert.equal(localRes.ok, true);
      assert.equal(localRes.status, "PASS");
      assert.equal(localRes.exitCode, 0);
      assert.equal(localRes.wroteExternal, true);
      assert.equal(localAdapter.calls.length, 1);
      assert.equal(localAdapter.calls[0].target, "local");

      const stagingRes = await checkReleasePreflight({
        rootDir: dir,
        target: "staging",
        deployAdapter: stagingAdapter,
      });
      assert.equal(stagingRes.ok, false);
      assert.equal(stagingRes.status, "BLOCKED");
      assert.equal(stagingRes.exitCode, 2);
      assert.equal(stagingRes.wroteExternal, false);
      assert.equal(stagingAdapter.calls.length, 0);

      const prodRes = await checkReleasePreflight({
        rootDir: dir,
        target: "prod",
        deployAdapter: prodAdapter,
      });
      assert.equal(prodRes.ok, false);
      assert.equal(prodRes.status, "BLOCKED");
      assert.equal(prodRes.exitCode, 2);
      assert.equal(prodRes.wroteExternal, false);
      assert.equal(prodAdapter.calls.length, 0);

      // Promote with G7 + G8 PASS -> staging and prod become eligible
      const promoted = recordPassingRun(dir, {
        gateResults: validGates({ G7: "PASS", G8: "PASS" }),
      });
      assert.equal(promoted.finalized.evidence.stagingEligible, true);
      assert.equal(promoted.finalized.evidence.productionEligible, true);

      const prodOk = await checkReleasePreflight({
        rootDir: dir,
        target: "prod",
        deployAdapter: prodAdapter,
      });
      assert.equal(prodOk.ok, true);
      assert.equal(prodAdapter.calls.length, 1);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("7. Strictly redacts secret values from inventory, candidateDigest, evidence.json, and logs", () => {
    const dir = createFixtureProject({ lockStatus: "approved" });
    try {
      const secretA = "super_live_secret_value_XYZ987654";
      const secretB = "sk-live-99887766554433221100";
      const secretC = "my_db_password_never_write_this";

      const inv1 = computeCandidateInventory(dir, {
        env: {
          APP_ENV: "production",
          STRIPE_SECRET_KEY: secretA,
          DB_PASSWORD: secretC,
        },
        secrets: [{ name: "OPENAI_API_KEY", version: "2026-01", value: secretB }],
      });

      const inv2 = computeCandidateInventory(dir, {
        env: {
          APP_ENV: "production",
          STRIPE_SECRET_KEY: "completely_different_rotated_secret_value",
          DB_PASSWORD: "completely_different_db_password",
        },
        secrets: [{ name: "OPENAI_API_KEY", version: "2026-01", value: "sk-different-999999999999" }],
      });

      // Secret values must NEVER be hashed into candidateDigest
      assert.equal(inv1.candidateDigest, inv2.candidateDigest);
      assert.deepEqual(inv1.configVars, { APP_ENV: "production" });
      assert.deepEqual(inv1.secretRefs, [
        { name: "DB_PASSWORD", version: null },
        { name: "OPENAI_API_KEY", version: "2026-01" },
        { name: "STRIPE_SECRET_KEY", version: null },
      ]);

      const runCtx = beginVerificationRun(dir, {
        trigger: "secret-audit",
        API_TOKEN: secretA,
      });
      const { evidencePath } = finalizeVerificationRun(runCtx, {
        inventory: inv1,
        gateResults: validGates(),
        obligations: validObligations(),
        expectedObligationIds: ["OBL-01", "OBL-02"],
        lockStatus: "approved",
        env: { STRIPE_SECRET_KEY: secretA, DB_PASSWORD: secretC },
        meta: { header: `Authorization: Bearer ${secretA}`, key: secretB },
        logs: `Connecting with ${secretA}, token=${secretB}, password=${secretC}`,
      });

      const rawEvidenceText = fs.readFileSync(evidencePath, "utf8");
      const rawLogText = fs.readFileSync(path.join(runCtx.runDir, "logs.txt"), "utf8");
      const rawStatusText = fs.readFileSync(path.join(runCtx.runDir, "status.json"), "utf8");

      for (const secret of [secretA, secretB, secretC]) {
        assert.equal(rawEvidenceText.includes(secret), false, `evidence.json leaked secret`);
        assert.equal(rawLogText.includes(secret), false, `logs.txt leaked secret`);
        assert.equal(rawStatusText.includes(secret), false, `status.json leaked secret`);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
