import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { BW22_EVIDENCE_TYPES, sha256Hex } from "../../cli/bw22/contracts.mjs";
import {
  buildAndSignReleaseManifest,
  classifyProtectedTarget,
  createWranglerNoRebuildAdapter,
  evaluateReleaseGate,
  packageDeployableUploadParts,
  promoteVerifiedRelease,
} from "../../cli/bw22/release.mjs";

const FIXED_NOW = "2026-12-30T21:00:00.000Z";
const FIXED_ISSUED_AT = "2026-12-30T20:00:00.000Z";
const FIXED_EXPIRES_AT = "2026-12-31T08:00:00.000Z";
const GRAPH_DIGEST = "1111111111111111111111111111111111111111111111111111111111111111";
const STALE_GRAPH_DIGEST = "2222222222222222222222222222222222222222222222222222222222222222";
const DISPOSABLE_ACCOUNT_ID = "193c924485dc7e3450dc6f9e921126b7";

function generateEd25519PemPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }).toString(),
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
  };
}

/**
 * Creates an isolated temporary workspace with pre-built `.drippy/resource/` and
 * `.drippy/coordinator/` artifacts plus an out-of-workspace `trustDir`.
 */
function createReleaseFixtureWorkspace(t) {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), "bw22-release-test-"));
  t.after(() => {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  });

  const rootDir = path.join(baseTmp, "workspace");
  const trustDir = path.join(baseTmp, "external-trust-keys");
  fs.mkdirSync(rootDir, { recursive: true });
  fs.mkdirSync(trustDir, { recursive: true });

  fs.writeFileSync(path.join(rootDir, "package-lock.json"), '{"name":"alloc-fabric","lockfileVersion":3}\n');

  for (const svc of ["resource", "coordinator"]) {
    const outDir = path.join(rootDir, ".drippy", svc);
    fs.mkdirSync(path.join(outDir, "migrations"), { recursive: true });
    fs.writeFileSync(
      path.join(outDir, "worker.js"),
      `export default { async fetch() { return new Response("${svc}:ok"); } };\n`
    );
    fs.writeFileSync(
      path.join(outDir, "drippy.wasm"),
      Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00])
    );
    fs.writeFileSync(
      path.join(outDir, "wrangler.jsonc"),
      JSON.stringify({ name: svc, main: "worker.js", compatibility_date: "2026-12-01" }, null, 2)
    );
    fs.writeFileSync(
      path.join(outDir, "migrations", "0001_init.sql"),
      `CREATE TABLE IF NOT EXISTS ${svc}_ledger (k TEXT PRIMARY KEY, v TEXT NOT NULL);\n`
    );
  }

  const ciReleaseKeys = generateEd25519PemPair();
  const stagingKeys = generateEd25519PemPair();

  return {
    baseTmp,
    rootDir,
    trustDir,
    ciReleaseKeys,
    stagingKeys,
  };
}

function buildPassingCoverage({
  runId = "run_20261230T200000Z_000001_abcdef",
  graphDigest = GRAPH_DIGEST,
  ruleIds = ["ALLOC-01", "ALLOC-02", "ALLOC-03", "ALLOC-04", "ALLOC-05", "ALLOC-06"],
} = {}) {
  /** @type {Record<string, Record<string, any>>} */
  const evidenceByRule = {};
  for (const ruleId of ruleIds) {
    evidenceByRule[ruleId] = {};
    for (const evType of BW22_EVIDENCE_TYPES) {
      evidenceByRule[ruleId][evType] = {
        schema_version: 1,
        kind: "Evidence",
        run_id: runId,
        artifact_digests: {},
        graph_digest: graphDigest,
        rule_id: ruleId,
        evidence_type: evType,
        verdict: "pass",
        bounds: { callers: 2, tenants: 2, max_transitions: 16, capacity: 1 },
        trace_ref: `traces/${ruleId.toLowerCase()}-${evType}.json`,
        origin: "trusted_verifier",
      };
    }
  }

  const mutationOutcomes = ruleIds.map((ruleId, idx) => ({
    mutant_id: `MUT-0${idx + 1}`,
    rule_id: ruleId,
    baselinePassed: true,
    killed: true,
    designatedFailed: true,
    invalidCrash: false,
    origin: "trusted_verifier",
  }));

  return {
    profile: "verified",
    required_rule_ids: [...ruleIds],
    evidence_by_rule: evidenceByRule,
    native_blood_proof: {
      ok: true,
      graph_digest: graphDigest,
      runner: "blood-test-pkg-verify",
      origin: "trusted_verifier",
    },
    bounds: { callers: 2, tenants: 2, max_deliveries: 2, restarts: 1, lost_responses: 1, max_transitions: 16, capacity: 1 },
    assumptions: ["cloudflare-durable-sqlite-atomic-write"],
    exemptions: [],
    scenario_schedules: [
      {
        schema_version: 1,
        kind: "Scenario",
        scenario_id: "ALLOC-LOST-COMMIT-01",
        graph_digest: graphDigest,
        seed: 42,
        events: [{ step: 0, actor: "caller_1", tenant_id: "t1", request_id: "r1", action: "allocate" }],
        fault_points: [{ after_transition: "commit", fault: "lost_response_after_commit" }],
        expected_predicate: "single_commit",
        replay_verdict: "pass",
        origin: "trusted_verifier",
      },
    ],
    mutation_outcomes: mutationOutcomes,
    report_digests: { verify_report: sha256Hex("report-v1") },
    waivers: [],
  };
}

function createBaseManifestParams({
  rootDir,
  target = "prod",
  env = target === "prod" ? "prod" : target,
  accountId = "cf_acct_prod_01",
  runId = "run_20261230T200000Z_000001_abcdef",
  coverageOverrides = {},
  decisionOverrides = {},
  targetOverrides = {},
} = {}) {
  const baseCoverage = buildPassingCoverage({ runId });
  return {
    rootDir,
    identity: {
      run_id: runId,
      source_revision: "4771aa5",
      graph_digest: GRAPH_DIGEST,
      policy_revision: "bw22-policy-v1",
    },
    target: {
      account_id: accountId,
      env,
      target,
      binding_identities: {
        coordinator: { RESOURCE_SVC: "resource:DrippyRpcEntrypoint", DO: "CoordinatorDO_v1" },
        resource: { DO: "ResourceDO_v1" },
      },
      secret_version_refs: [{ name: "DRIPPY_RPC_SECRET", version: "ver_01" }],
      prior_deployment_ids: {
        resource: "dep_prev_resource_01",
        coordinator: "dep_prev_coordinator_01",
      },
      rollout_order: ["resource", "coordinator"],
      ...targetOverrides,
    },
    coverage: {
      ...baseCoverage,
      ...coverageOverrides,
    },
    decision: {
      verdict: "pass",
      blockers: [],
      issued_at: FIXED_ISSUED_AT,
      expires_at: FIXED_EXPIRES_AT,
      approved_exception_refs: [],
      manifest_schema_version: 1,
      ...decisionOverrides,
    },
  };
}

/**
 * Creates a controllable mock zero-rebuild deployment adapter for T09–T12 tests.
 */
function createMockZeroRebuildAdapter({
  target = "prod",
  accountId = "cf_acct_prod_01",
  env = target === "prod" ? "prod" : target,
  bindingIdentities = {
    coordinator: { RESOURCE_SVC: "resource:DrippyRpcEntrypoint", DO: "CoordinatorDO_v1" },
    resource: { DO: "ResourceDO_v1" },
  },
  priorDeploymentIds = {
    resource: "dep_prev_resource_01",
    coordinator: "dep_prev_coordinator_01",
  },
  quiescence = {
    ingressFenced: true,
    queuesPaused: true,
    producersPaused: true,
    inFlightCount: 0,
  },
  failOnService = null,
  requiresRebuild = false,
  rebundleOnUpload = false,
  onLockedInspect = null,
} = {}) {
  const state = {
    target,
    account_id: accountId,
    env,
    binding_identities: structuredClone(bindingIdentities),
    prior_deployment_ids: structuredClone(priorDeploymentIds),
    quiescence: structuredClone(quiescence),
    fenceReleased: false,
  };

  /** @type {Array<Record<string, any>>} */
  const inspectCalls = [];
  /** @type {Array<Record<string, any>>} */
  const uploadCalls = [];
  /** @type {Array<Record<string, any>>} */
  const restoreCalls = [];
  /** @type {Array<Record<string, any>>} */
  const recoveryPlanCalls = [];
  let lockAcquiredCount = 0;
  let lockReleasedCount = 0;

  return {
    state,
    buildCalls: 0,
    requiresRebuild,
    preservesBytes: !requiresRebuild,
    inspectCalls,
    uploadCalls,
    restoreCalls,
    recoveryPlanCalls,
    get lockStats() {
      return { lockAcquiredCount, lockReleasedCount };
    },

    async acquireTargetLock(tName) {
      lockAcquiredCount += 1;
      return {
        target: tName,
        async release() {
          lockReleasedCount += 1;
        },
      };
    },

    async inspectLiveTarget(tName, ctx = {}) {
      if (ctx.phase === "locked" && typeof onLockedInspect === "function") {
        await onLockedInspect(state);
      }
      inspectCalls.push({ target: tName, phase: ctx.phase || "unknown" });
      return {
        target: state.target,
        account_id: state.account_id,
        env: state.env,
        binding_identities: structuredClone(state.binding_identities),
        prior_deployment_ids: structuredClone(state.prior_deployment_ids),
      };
    },

    async verifyMaintenanceQuiescence(plan) {
      return {
        planId: plan?.authorization_id || null,
        ...structuredClone(state.quiescence),
      };
    },

    async releaseMaintenanceFence() {
      state.fenceReleased = true;
    },

    async uploadPrebuiltWorker(req) {
      uploadCalls.push(req);
      if (rebundleOnUpload) {
        return {
          ok: true,
          rebundled: true,
          buildCalls: 1,
        };
      }
      if (failOnService && req.service === failOnService) {
        throw new Error(`Simulated Cloudflare upload failure on service '${req.service}'`);
      }
      /** @type {Record<string, string>} */
      const uploadedDigests = {};
      for (const p of req.uploadParts) {
        uploadedDigests[p.path] = sha256Hex(p.content);
      }
      return {
        ok: true,
        service: req.service,
        workerName: req.workerName,
        versionId: `ver_new_${req.service}_01`,
        rebundled: false,
        buildCalls: 0,
        uploadedDigests,
      };
    },

    async restorePreviousDeployments(uploadedSoFar, priorIds, ctx) {
      assert.equal(state.fenceReleased, false, "Maintenance fence must remain closed while restoring deployments");
      const entry = {
        uploadedServices: uploadedSoFar.map((s) => s.service),
        priorIds: structuredClone(priorIds),
        fenceClosedAtCall: Boolean(ctx?.fenceClosed),
      };
      restoreCalls.push(entry);
      return { ok: true, restored: entry.uploadedServices };
    },

    async executeRehearsedRecoveryPlan(plan, ctx) {
      assert.equal(state.fenceReleased, false, "Maintenance fence must remain closed on incompatible data freeze");
      const entry = {
        plan,
        failedService: ctx?.failedService,
        fenceClosed: ctx?.fenceClosed,
      };
      recoveryPlanCalls.push(entry);
      return { executed: true };
    },
  };
}

test("classifyProtectedTarget: fails closed on unrecognized or un-enrolled disposable targets and blocks candidate overrides", (t) => {
  const prod = classifyProtectedTarget("production");
  assert.equal(prod.ok, true);
  assert.equal(prod.target, "prod");
  assert.equal(prod.target_class, "prod");

  const staging = classifyProtectedTarget("staging");
  assert.equal(staging.ok, true);
  assert.equal(staging.target_class, "staging");

  const local = classifyProtectedTarget("local");
  assert.equal(local.ok, true);
  assert.equal(local.target_class, "local");

  // Disposable target NOT enrolled -> fails closed
  const unenrolledDisp = classifyProtectedTarget("disp-preview-01");
  assert.equal(unenrolledDisp.ok, false);
  assert.equal(unenrolledDisp.verdict, "blocked");
  assert.equal(unenrolledDisp.code, "BW_TARGET_UNRECOGNIZED");
  assert.equal(unenrolledDisp.owner, "release");
  assert.deepEqual(unenrolledDisp.blockers, ["BW_TARGET_UNRECOGNIZED"]);

  // Disposable target enrolled -> succeeds
  const enrolledDisp = classifyProtectedTarget("disp-preview-01", { allowDisposable: ["disp-preview-01"] });
  assert.equal(enrolledDisp.ok, true);
  assert.equal(enrolledDisp.target_class, "disposable");

  // Candidate override trying to enroll an arbitrary target or downgrade prod -> fails closed
  const candidateOverride = classifyProtectedTarget("disp-sneaky", {
    isCandidateOverride: true,
    allowDisposable: true,
    targets: { "disp-sneaky": { target_class: "disposable" } },
  });
  assert.equal(candidateOverride.ok, false);
  assert.equal(candidateOverride.code, "BW_TARGET_UNRECOGNIZED");

  const prodDowngrade = classifyProtectedTarget("prod", {
    targets: { prod: { target_class: "disposable" } },
  });
  assert.equal(prodDowngrade.ok, false);
  assert.equal(prodDowngrade.code, "BW_TARGET_UNRECOGNIZED");

  // Verified `.bloodworker/targets.json` with pinned digest outside candidate overrides
  const { rootDir } = createReleaseFixtureWorkspace(t);
  fs.mkdirSync(path.join(rootDir, ".bloodworker"), { recursive: true });
  const targetsJson = JSON.stringify({ targets: { "prod-eu": { target_class: "prod" } } });
  fs.writeFileSync(path.join(rootDir, ".bloodworker", "targets.json"), targetsJson);

  // Without pinnedTargetsDigest -> untrusted repo file ignored -> fails closed
  assert.equal(classifyProtectedTarget("prod-eu", { rootDir }).ok, false);
  // With matching pinnedTargetsDigest -> classified as prod
  const pinnedEu = classifyProtectedTarget("prod-eu", {
    rootDir,
    pinnedTargetsDigest: sha256Hex(targetsJson),
  });
  assert.equal(pinnedEu.ok, true);
  assert.equal(pinnedEu.target_class, "prod");
});

test("buildAndSignReleaseManifest: packages 5 mandatory groups, scrubs secrets, and rejects keys/symlinks inside rootDir", (t) => {
  const { rootDir, trustDir, ciReleaseKeys } = createReleaseFixtureWorkspace(t);

  const manifest = buildAndSignReleaseManifest(
    createBaseManifestParams({
      rootDir,
      coverageOverrides: {
        assumptions: ["Authorization: Bearer super_secret_token_abcdef12345"],
      },
      targetOverrides: {
        secret_version_refs: [
          { name: "DRIPPY_RPC_SECRET", version: "ver_02", value: "raw-secret-never-persist-9999" },
          { name: "API_KEY", value: "sk-live-secret9876543210000" },
        ],
      },
    }),
    {
      privateKeyPem: ciReleaseKeys.privateKeyPem,
      rootDir,
    }
  );

  assert.equal(manifest.manifest_schema_version, 1);
  assert.equal(manifest.decision.manifest_schema_version, 1);
  assert.ok(manifest.identity && manifest.build && manifest.target && manifest.coverage && manifest.decision);
  assert.equal(manifest.build.upload_parts.length, 8); // 4 files * 2 services

  const serialized = JSON.stringify(manifest);
  assert.equal(serialized.includes("super_secret_token_abcdef12345"), false);
  assert.equal(serialized.includes("raw-secret-never-persist-9999"), false);
  assert.equal(serialized.includes("sk-live-secret9876543210000"), false);
  assert.deepEqual(manifest.target.secret_version_refs, [
    { name: "API_KEY", version: null },
    { name: "DRIPPY_RPC_SECRET", version: "ver_02" },
  ]);

  // Direct trustDir inside workspace MUST fail with BW_EVIDENCE_KEY_IN_WORKSPACE
  const inRepoTrustDir = path.join(rootDir, ".keys-in-repo");
  assert.throws(
    () => buildAndSignReleaseManifest(createBaseManifestParams({ rootDir }), { rootDir, trustDir: inRepoTrustDir }),
    (err) => err?.code === "BW_EVIDENCE_KEY_IN_WORKSPACE" && String(err.message).includes("EVIDENCE_SIGNATURE_INVALID")
  );

  // External symlink pointing INSIDE workspace MUST ALSO fail with BW_EVIDENCE_KEY_IN_WORKSPACE
  fs.mkdirSync(inRepoTrustDir, { recursive: true });
  const symlinkTrustDir = path.join(path.dirname(trustDir), "symlink-to-in-repo-keys");
  fs.symlinkSync(inRepoTrustDir, symlinkTrustDir);
  assert.throws(
    () => buildAndSignReleaseManifest(createBaseManifestParams({ rootDir }), { rootDir, trustDir: symlinkTrustDir }),
    (err) => err?.code === "BW_EVIDENCE_KEY_IN_WORKSPACE"
  );
});

test("T07: inconclusive model, missing persisted evidence, missing native Blood proof, stale schedule digest, fixture origin, ungrounded_ok exemption, and surviving mutants each block production", (t) => {
  const { rootDir, ciReleaseKeys } = createReleaseFixtureWorkspace(t);

  const signProd = (coverageMutator) => {
    const base = createBaseManifestParams({ rootDir, target: "prod" });
    coverageMutator(base.coverage);
    return buildAndSignReleaseManifest(base, {
      privateKeyPem: ciReleaseKeys.privateKeyPem,
      rootDir,
    });
  };

  const gateOpts = {
    expectedTarget: "prod",
    releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
    now: FIXED_NOW,
    rootDir,
  };

  // 1. Inconclusive bounded_model evidence
  {
    const mf = signProd((cov) => {
      cov.evidence_by_rule["ALLOC-01"].bounded_model.verdict = "inconclusive";
    });
    const res = evaluateReleaseGate(mf, gateOpts);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, "blocked");
    assert.equal(res.exitCode, 2);
    assert.ok(res.blockers.includes("BW_EVIDENCE_INCONCLUSIVE"));
  }

  // 2. Missing persisted_state evidence
  {
    const mf = signProd((cov) => {
      delete cov.evidence_by_rule["ALLOC-04"].persisted_state;
    });
    const res = evaluateReleaseGate(mf, gateOpts);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, "blocked");
    assert.ok(res.blockers.includes("BW_EVIDENCE_MISSING"));
  }

  // 3. Missing native Blood proof
  {
    const mf = signProd((cov) => {
      cov.native_blood_proof = { ok: false, graph_digest: GRAPH_DIGEST };
    });
    const res = evaluateReleaseGate(mf, gateOpts);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, "blocked");
    assert.ok(res.blockers.includes("BW_MODEL_NATIVE_PROOF_MISSING"));
  }

  // 4. Stale scenario schedule graph_digest
  {
    const mf = signProd((cov) => {
      cov.scenario_schedules[0].graph_digest = STALE_GRAPH_DIGEST;
    });
    const res = evaluateReleaseGate(mf, gateOpts);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, "blocked");
    assert.ok(res.blockers.includes("BW_SCENARIO_GRAPH_MISMATCH"));
  }

  // 5. Fixture origin presented as evidence
  {
    const mf = signProd((cov) => {
      cov.evidence_by_rule["ALLOC-02"].workerd.origin = "fixture";
      cov.evidence_by_rule["ALLOC-02"].workerd.isFixture = true;
    });
    const res = evaluateReleaseGate(mf, gateOpts);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, "blocked");
    assert.ok(res.blockers.includes("BW_EVIDENCE_UNTRUSTED_FIXTURE"));
  }

  // 6. @drippy.ungrounded_ok / exemption presented for obligation
  {
    const mf = signProd((cov) => {
      cov.exemptions = [{ rule_id: "ALLOC-05", kind: "ungrounded_ok", directive: "@drippy.ungrounded_ok" }];
    });
    const res = evaluateReleaseGate(mf, gateOpts);
    assert.equal(res.ok, false);
    assert.equal(res.verdict, "blocked");
    assert.ok(res.blockers.includes("BW_EXEMPTION_NOT_EVIDENCE"));
  }

  // 7. Surviving mutant & invalid mutant crash
  {
    const mfSurvived = signProd((cov) => {
      cov.mutation_outcomes[0].killed = false;
      cov.mutation_outcomes[0].designatedFailed = false;
    });
    const resSurvived = evaluateReleaseGate(mfSurvived, gateOpts);
    assert.equal(resSurvived.ok, false);
    assert.equal(resSurvived.verdict, "failed");
    assert.equal(resSurvived.exitCode, 1);
    assert.ok(resSurvived.blockers.includes("BW_MUTANT_SURVIVED"));

    const mfCrash = signProd((cov) => {
      cov.mutation_outcomes[1].invalidCrash = true;
    });
    const resCrash = evaluateReleaseGate(mfCrash, gateOpts);
    assert.equal(resCrash.ok, false);
    assert.equal(resCrash.verdict, "blocked");
    assert.ok(resCrash.blockers.includes("BW_MUTANT_INVALID_CRASH"));
  }
});

test("T09: local signer succeeds on disposable target (0 builds, identical digests) and fails on prod; pinned CI key succeeds on prod; tampered bundle, binding drift, staging reuse, >24h/expired/future timestamps, unexpected module, forced rebundling, and canary bypass all block with 0 uploads", async (t) => {
  const { rootDir, trustDir, ciReleaseKeys, stagingKeys } = createReleaseFixtureWorkspace(t);

  // 1. Local developer key in trustDir succeeds on enrolled disposable target with 0 builds & identical digests
  const dispManifest = buildAndSignReleaseManifest(
    createBaseManifestParams({
      rootDir,
      target: "disp-e2e-01",
      env: "disp-e2e-01",
      accountId: DISPOSABLE_ACCOUNT_ID,
      // Attempt to self-declare ci_release role — must still be rejected on prod below!
    }),
    { rootDir, trustDir, allowDisposableTarget: true }
  );

  const dispAdapter = createMockZeroRebuildAdapter({
    target: "disp-e2e-01",
    env: "disp-e2e-01",
    accountId: DISPOSABLE_ACCOUNT_ID,
  });

  const dispPromo = await promoteVerifiedRelease(
    { manifest: dispManifest, adapter: dispAdapter, rootDir },
    {
      expectedTarget: "disp-e2e-01",
      allowDisposableTarget: true,
      trustDir,
      now: FIXED_NOW,
    }
  );
  assert.equal(dispPromo.ok, true);
  assert.equal(dispPromo.promotedAll, true);
  assert.equal(dispPromo.buildCalls, 0);
  assert.equal(dispPromo.uploadCalls, 2);
  assert.deepEqual(
    dispPromo.uploadedServices.map((s) => s.service),
    ["resource", "coordinator"]
  );
  for (const part of dispManifest.build.upload_parts) {
    assert.equal(dispPromo.uploadedDigests[part.service][part.path], part.sha256);
  }

  // 2. Local developer key (even with forged `signer_role: "ci_release"`) MUST fail on prod with BW_RELEASE_SIGNER_UNAUTHORIZED
  const localProdAttempt = buildAndSignReleaseManifest(
    {
      ...createBaseManifestParams({ rootDir, target: "prod" }),
      signer_role: "ci_release",
    },
    { rootDir, trustDir }
  );
  const prodAdapterForLocalAttempt = createMockZeroRebuildAdapter({ target: "prod" });
  const localOnProdRes = await promoteVerifiedRelease(
    { manifest: localProdAttempt, adapter: prodAdapterForLocalAttempt, rootDir },
    {
      expectedTarget: "prod",
      releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
      trustDir,
      now: FIXED_NOW,
    }
  );
  assert.equal(localOnProdRes.ok, false);
  assert.ok(localOnProdRes.blockers.includes("BW_RELEASE_SIGNER_UNAUTHORIZED"));
  assert.equal(prodAdapterForLocalAttempt.uploadCalls.length, 0);

  // 3. Pinned CI BLOODWORKER_RELEASE_PUBLIC_KEY succeeds on prod
  const validProdManifest = buildAndSignReleaseManifest(createBaseManifestParams({ rootDir, target: "prod" }), {
    privateKeyPem: ciReleaseKeys.privateKeyPem,
    rootDir,
  });
  const okProdAdapter = createMockZeroRebuildAdapter({ target: "prod" });
  const okProdRes = await promoteVerifiedRelease(
    { manifest: validProdManifest, adapter: okProdAdapter, rootDir },
    {
      expectedTarget: "prod",
      releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
      now: FIXED_NOW,
    }
  );
  assert.equal(okProdRes.ok, true);
  assert.equal(okProdRes.promotedAll, true);
  assert.equal(okProdRes.buildCalls, 0);
  assert.equal(okProdAdapter.uploadCalls.length, 2);

  // 4. Staging manifest/evidence reused on prod -> BW_RELEASE_TARGET_MISMATCH (0 uploads)
  const stagingManifest = buildAndSignReleaseManifest(
    createBaseManifestParams({ rootDir, target: "staging", env: "staging", accountId: "cf_acct_staging" }),
    { privateKeyPem: stagingKeys.privateKeyPem, rootDir }
  );
  const reuseAdapter = createMockZeroRebuildAdapter({ target: "prod" });
  const reuseRes = await promoteVerifiedRelease(
    { manifest: stagingManifest, adapter: reuseAdapter, rootDir },
    {
      expectedTarget: "prod",
      releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
      now: FIXED_NOW,
    }
  );
  assert.equal(reuseRes.ok, false);
  assert.ok(reuseRes.blockers.includes("BW_RELEASE_TARGET_MISMATCH"));
  assert.equal(reuseAdapter.uploadCalls.length, 0);

  // 5. Binding drift on live target -> BW_RELEASE_BINDING_DRIFT (0 uploads)
  const driftBindingAdapter = createMockZeroRebuildAdapter({
    target: "prod",
    bindingIdentities: {
      coordinator: { RESOURCE_SVC: "wrong-worker:DrippyRpcEntrypoint", DO: "CoordinatorDO_v1" },
      resource: { DO: "ResourceDO_v1" },
    },
  });
  const bindingDriftRes = await promoteVerifiedRelease(
    { manifest: validProdManifest, adapter: driftBindingAdapter, rootDir },
    {
      expectedTarget: "prod",
      releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
      now: FIXED_NOW,
    }
  );
  assert.equal(bindingDriftRes.ok, false);
  assert.ok(bindingDriftRes.blockers.includes("BW_RELEASE_BINDING_DRIFT"));
  assert.equal(driftBindingAdapter.uploadCalls.length, 0);

  // 6. Expired manifest, >24h lifetime, and future issued_at -> 0 uploads
  {
    const expiredMf = buildAndSignReleaseManifest(
      createBaseManifestParams({
        rootDir,
        target: "prod",
        decisionOverrides: {
          issued_at: "2026-12-29T01:00:00.000Z",
          expires_at: "2026-12-29T13:00:00.000Z",
        },
      }),
      { privateKeyPem: ciReleaseKeys.privateKeyPem, rootDir }
    );
    const a1 = createMockZeroRebuildAdapter({ target: "prod" });
    const r1 = await promoteVerifiedRelease(
      { manifest: expiredMf, adapter: a1, rootDir },
      { expectedTarget: "prod", releasePublicKeyPem: ciReleaseKeys.publicKeyPem, now: FIXED_NOW }
    );
    assert.equal(r1.ok, false);
    assert.ok(r1.blockers.includes("BW_MANIFEST_EXPIRED"));
    assert.equal(a1.uploadCalls.length, 0);

    const over24hMf = buildAndSignReleaseManifest(
      createBaseManifestParams({
        rootDir,
        target: "prod",
        decisionOverrides: {
          issued_at: "2026-12-30T20:00:00.000Z",
          expires_at: "2026-12-31T20:00:01.000Z", // 24h + 1s
        },
      }),
      { privateKeyPem: ciReleaseKeys.privateKeyPem, rootDir }
    );
    const a2 = createMockZeroRebuildAdapter({ target: "prod" });
    const r2 = await promoteVerifiedRelease(
      { manifest: over24hMf, adapter: a2, rootDir },
      { expectedTarget: "prod", releasePublicKeyPem: ciReleaseKeys.publicKeyPem, now: FIXED_NOW }
    );
    assert.equal(r2.ok, false);
    assert.ok(r2.blockers.includes("BW_MANIFEST_LIFETIME_EXCEEDED"));
    assert.equal(a2.uploadCalls.length, 0);

    const futureMf = buildAndSignReleaseManifest(
      createBaseManifestParams({
        rootDir,
        target: "prod",
        decisionOverrides: {
          issued_at: "2026-12-30T22:00:00.000Z",
          expires_at: "2026-12-31T06:00:00.000Z",
        },
      }),
      { privateKeyPem: ciReleaseKeys.privateKeyPem, rootDir }
    );
    const a3 = createMockZeroRebuildAdapter({ target: "prod" });
    const r3 = await promoteVerifiedRelease(
      { manifest: futureMf, adapter: a3, rootDir },
      { expectedTarget: "prod", releasePublicKeyPem: ciReleaseKeys.publicKeyPem, now: FIXED_NOW }
    );
    assert.equal(r3.ok, false);
    assert.ok(r3.blockers.includes("BW_MANIFEST_FUTURE_ISSUED_AT"));
    assert.equal(a3.uploadCalls.length, 0);
  }

  // 7. Forced rebundling adapter -> BW_RELEASE_REBUILD_FORBIDDEN (0 uploads)
  {
    const rebuildAdapter = createMockZeroRebuildAdapter({ target: "prod", requiresRebuild: true });
    const rebuildRes = await promoteVerifiedRelease(
      { manifest: validProdManifest, adapter: rebuildAdapter, rootDir },
      { expectedTarget: "prod", releasePublicKeyPem: ciReleaseKeys.publicKeyPem, now: FIXED_NOW }
    );
    assert.equal(rebuildRes.ok, false);
    assert.ok(rebuildRes.blockers.includes("BW_RELEASE_REBUILD_FORBIDDEN"));
    assert.equal(rebuildAdapter.uploadCalls.length, 0);
  }

  // 8. Unexpected extra module added inside `.drippy/resource/` -> BW_RELEASE_UNEXPECTED_MODULE (0 uploads)
  const extraModulePath = path.join(rootDir, ".drippy", "resource", "backdoor.mjs");
  fs.writeFileSync(extraModulePath, "export const injected = true;\n");
  try {
    const extraAdapter = createMockZeroRebuildAdapter({ target: "prod" });
    const extraRes = await promoteVerifiedRelease(
      { manifest: validProdManifest, adapter: extraAdapter, rootDir },
      { expectedTarget: "prod", releasePublicKeyPem: ciReleaseKeys.publicKeyPem, now: FIXED_NOW }
    );
    assert.equal(extraRes.ok, false);
    assert.ok(extraRes.blockers.includes("BW_RELEASE_UNEXPECTED_MODULE"));
    assert.equal(extraAdapter.uploadCalls.length, 0);
  } finally {
    fs.unlinkSync(extraModulePath);
  }

  // 9. Tampered bundle on disk + Canary on failed preflight -> BW_RELEASE_BUNDLE_TAMPERED & BW_CANARY_PREFLIGHT_BYPASS_FORBIDDEN (0 uploads)
  const workerJsPath = path.join(rootDir, ".drippy", "coordinator", "worker.js");
  const originalWorkerJs = fs.readFileSync(workerJsPath);
  fs.writeFileSync(workerJsPath, `${originalWorkerJs.toString("utf8")}// tampered\n`);
  try {
    const tamperedAdapter = createMockZeroRebuildAdapter({ target: "prod" });
    const tamperedCanaryRes = await promoteVerifiedRelease(
      { manifest: validProdManifest, adapter: tamperedAdapter, rootDir },
      {
        expectedTarget: "prod",
        releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
        now: FIXED_NOW,
        canary: true,
      }
    );
    assert.equal(tamperedCanaryRes.ok, false);
    assert.ok(tamperedCanaryRes.blockers.includes("BW_RELEASE_BUNDLE_TAMPERED"));
    assert.ok(tamperedCanaryRes.blockers.includes("BW_CANARY_PREFLIGHT_BYPASS_FORBIDDEN"));
    assert.equal(tamperedAdapter.uploadCalls.length, 0);
  } finally {
    fs.writeFileSync(workerJsPath, originalWorkerJs);
  }
});

test("T10: target, deployment-ID, or binding mutation between Phase 1 preflight and Phase 2 target lock aborts with BW_RELEASE_TARGET_DRIFT_ABORT and 0 uploads", async (t) => {
  const { rootDir, ciReleaseKeys } = createReleaseFixtureWorkspace(t);
  const manifest = buildAndSignReleaseManifest(createBaseManifestParams({ rootDir, target: "prod" }), {
    privateKeyPem: ciReleaseKeys.privateKeyPem,
    rootDir,
  });

  // Case A: prior_deployment_ids drifts concurrently between Phase 1 and Phase 2 target lock
  const deployDriftAdapter = createMockZeroRebuildAdapter({
    target: "prod",
    onLockedInspect: async (liveState) => {
      liveState.prior_deployment_ids.resource = "dep_concurrent_hotfix_99";
    },
  });

  const driftResA = await promoteVerifiedRelease(
    { manifest, adapter: deployDriftAdapter, rootDir },
    {
      expectedTarget: "prod",
      releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
      now: FIXED_NOW,
    }
  );
  assert.equal(driftResA.ok, false);
  assert.equal(driftResA.verdict, "blocked");
  assert.ok(driftResA.blockers.includes("BW_RELEASE_TARGET_DRIFT_ABORT"));
  assert.deepEqual(driftResA.driftedFields, ["prior_deployment_ids"]);
  assert.equal(deployDriftAdapter.uploadCalls.length, 0);
  assert.equal(deployDriftAdapter.lockStats.lockAcquiredCount, 1);
  assert.equal(deployDriftAdapter.lockStats.lockReleasedCount, 1);

  // Case B: binding_identities & account_id mutate between Phase 1 and Phase 2
  const bindingDriftAdapter = createMockZeroRebuildAdapter({
    target: "prod",
    onLockedInspect: async (liveState) => {
      liveState.account_id = "cf_acct_hijacked_02";
      liveState.binding_identities.resource.DO = "MutatedDO_v2";
    },
  });

  const driftResB = await promoteVerifiedRelease(
    { manifest, adapter: bindingDriftAdapter, rootDir },
    {
      expectedTarget: "prod",
      releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
      now: FIXED_NOW,
    }
  );
  assert.equal(driftResB.ok, false);
  assert.ok(driftResB.blockers.includes("BW_RELEASE_TARGET_DRIFT_ABORT"));
  assert.equal(bindingDriftAdapter.uploadCalls.length, 0);
});

test("T11 & T12: incompatible rollout gating, maintenance drain quiescence, and interrupted 2-service rollout recovery (compatible rollback vs data-incompatible frozen recovery)", async (t) => {
  const { rootDir, ciReleaseKeys } = createReleaseFixtureWorkspace(t);
  const manifest = buildAndSignReleaseManifest(createBaseManifestParams({ rootDir, target: "prod" }), {
    privateKeyPem: ciReleaseKeys.privateKeyPem,
    rootDir,
  });

  const incompatibleReport = {
    ok: false,
    incompatiblePairs: [
      {
        caller: "coordinator@v2.1",
        callee: "resource@v2.2",
        operation: "resource.commit",
        reason: "removed legacy outcome variant",
      },
    ],
  };

  // T11a: Incompatible rollout WITHOUT authorized maintenance fence -> BW_ROLLOUT_INCOMPATIBLE_PAIR (0 uploads)
  {
    const adapter = createMockZeroRebuildAdapter({ target: "prod" });
    const res = await promoteVerifiedRelease(
      { manifest, adapter, rootDir },
      {
        expectedTarget: "prod",
        releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
        now: FIXED_NOW,
        rolloutCompatibility: incompatibleReport,
      }
    );
    assert.equal(res.ok, false);
    assert.ok(res.blockers.includes("BW_ROLLOUT_INCOMPATIBLE_PAIR"));
    assert.equal(adapter.uploadCalls.length, 0);
  }

  // T11b: Authorized maintenance plan with INCOMPLETE drain (`inFlightCount: 3`) -> BW_ROLLOUT_DRAIN_INCOMPLETE (0 uploads)
  {
    const adapter = createMockZeroRebuildAdapter({
      target: "prod",
      quiescence: {
        ingressFenced: true,
        queuesPaused: true,
        producersPaused: true,
        inFlightCount: 3,
      },
    });
    const res = await promoteVerifiedRelease(
      { manifest, adapter, rootDir },
      {
        expectedTarget: "prod",
        releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
        now: FIXED_NOW,
        rolloutCompatibility: incompatibleReport,
        maintenancePlan: { authorized: true, authorization_id: "maint_auth_01" },
      }
    );
    assert.equal(res.ok, false);
    assert.ok(res.blockers.includes("BW_ROLLOUT_DRAIN_INCOMPLETE"));
    assert.equal(adapter.uploadCalls.length, 0);
  }

  // T11c: Authorized maintenance plan with confirmed quiescence (`inFlightCount: 0`) -> promotes cleanly!
  {
    const adapter = createMockZeroRebuildAdapter({ target: "prod" });
    const res = await promoteVerifiedRelease(
      { manifest, adapter, rootDir },
      {
        expectedTarget: "prod",
        releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
        now: FIXED_NOW,
        rolloutCompatibility: incompatibleReport,
        maintenancePlan: { authorized: true, authorization_id: "maint_auth_02" },
      }
    );
    assert.equal(res.ok, true);
    assert.equal(res.promotedAll, true);
    assert.equal(adapter.uploadCalls.length, 2);
    assert.equal(adapter.state.fenceReleased, true);
  }

  // T12a: Interrupted 2-service rollout (service 0 `resource` succeeds, service 1 `coordinator` fails)
  // WITH compatible data rollback -> restores previous verified set while fenced, then releases fence
  {
    const adapter = createMockZeroRebuildAdapter({
      target: "prod",
      failOnService: "coordinator",
    });
    const res = await promoteVerifiedRelease(
      { manifest, adapter, rootDir },
      {
        expectedTarget: "prod",
        releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
        now: FIXED_NOW,
        rolloutCompatibility: incompatibleReport,
        maintenancePlan: { authorized: true, authorization_id: "maint_auth_03" },
        dataRollbackCompatible: true,
      }
    );
    assert.equal(res.ok, false);
    assert.equal(res.promotedAll, false);
    assert.equal(res.failedService, "coordinator");
    assert.equal(res.recoveryAction, "restored_previous_verified_set");
    assert.equal(res.promotionFrozen, false);
    assert.equal(res.uploadedServices.length, 1);
    assert.equal(res.uploadedServices[0].service, "resource");
    assert.equal(adapter.restoreCalls.length, 1);
    assert.deepEqual(adapter.restoreCalls[0].uploadedServices, ["resource"]);
    assert.equal(adapter.restoreCalls[0].fenceClosedAtCall, true);
    assert.equal(adapter.recoveryPlanCalls.length, 0);
  }

  // T12b: Interrupted 2-service rollout WITH incompatible data migration (`dataRollbackCompatible: false`)
  // -> keeps promotion FROZEN and maintenance fence CLOSED, and executes rehearsed recovery plan!
  {
    const adapter = createMockZeroRebuildAdapter({
      target: "prod",
      failOnService: "coordinator",
    });
    const rehearsedPlan = { plan_id: "forward-fix-alloc-v22", steps: ["replay_ledger", "promote_coordinator"] };
    const res = await promoteVerifiedRelease(
      { manifest, adapter, rootDir },
      {
        expectedTarget: "prod",
        releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
        now: FIXED_NOW,
        rolloutCompatibility: incompatibleReport,
        maintenancePlan: { authorized: true, authorization_id: "maint_auth_04" },
        dataRollbackCompatible: false,
        recoveryPlan: rehearsedPlan,
      }
    );
    assert.equal(res.ok, false);
    assert.equal(res.promotedAll, false);
    assert.equal(res.failedService, "coordinator");
    assert.equal(res.recoveryAction, "frozen_and_executed_recovery_plan");
    assert.equal(res.promotionFrozen, true);
    assert.equal(res.fenceClosed, true);
    assert.equal(adapter.state.fenceReleased, false);
    assert.equal(adapter.restoreCalls.length, 0);
    assert.equal(adapter.recoveryPlanCalls.length, 1);
    assert.equal(adapter.recoveryPlanCalls[0].plan.plan_id, "forward-fix-alloc-v22");
  }
});

test("createWranglerNoRebuildAdapter: invokes `npx wrangler deploy <entryJs> -c <cfg> --name <worker> --no-bundle` with 0 builds against disposable account", async (t) => {
  const { rootDir, trustDir } = createReleaseFixtureWorkspace(t);

  /** @type {Array<{ cmd: string, args: string[], envAccountId: string | undefined }>} */
  const spawned = [];
  const fakeSpawn = (/** @type {string} */ cmd, /** @type {readonly string[]} */ args = [], /** @type {any} */ opts = {}) => {
    spawned.push({
      cmd,
      args: [...args],
      envAccountId: opts?.env?.CLOUDFLARE_ACCOUNT_ID,
    });
    return {
      pid: 12345,
      status: 0,
      signal: null,
      stdout: "Uploaded Worker\nCurrent Version ID: 88888888-4444-4444-8888-121212121212\n",
      stderr: "",
    };
  };

  const parts = packageDeployableUploadParts(rootDir, ["resource", "coordinator"]);
  assert.equal(parts.length, 8);

  const manifest = buildAndSignReleaseManifest(
    createBaseManifestParams({
      rootDir,
      target: "disp-cf-live",
      env: "disp-cf-live",
      accountId: DISPOSABLE_ACCOUNT_ID,
    }),
    { rootDir, trustDir, allowDisposableTarget: true }
  );

  const wranglerAdapter = createWranglerNoRebuildAdapter({
    accountId: DISPOSABLE_ACCOUNT_ID,
    envName: "disp-cf-live",
    quiet: true,
    bindingIdentities: manifest.target.binding_identities,
    priorDeploymentIds: manifest.target.prior_deployment_ids,
    spawnFn: /** @type {any} */ (fakeSpawn),
  });

  const res = await promoteVerifiedRelease(
    { manifest, adapter: wranglerAdapter, rootDir },
    {
      expectedTarget: "disp-cf-live",
      allowDisposableTarget: true,
      trustDir,
      now: FIXED_NOW,
    }
  );

  assert.equal(res.ok, true);
  assert.equal(res.promotedAll, true);
  assert.equal(res.buildCalls, 0);
  assert.equal(wranglerAdapter.buildCalls, 0);
  assert.equal(spawned.length, 2);

  assert.equal(spawned[0].cmd, "npx");
  assert.equal(spawned[0].args[0], "wrangler");
  assert.equal(spawned[0].args[1], "deploy");
  assert.ok(spawned[0].args.includes("--no-bundle"));
  assert.ok(spawned[0].args.includes("disp-cf-live-resource"));
  assert.equal(spawned[0].envAccountId, DISPOSABLE_ACCOUNT_ID);
  assert.equal(res.remoteVersionIds.resource, "88888888-4444-4444-8888-121212121212");

  assert.ok(spawned[1].args.includes("--no-bundle"));
  assert.ok(spawned[1].args.includes("disp-cf-live-coordinator"));
});

test("T07 & T09 additional Draft 3 cases: unknown schema version, unverified profile, waivers, tampered signature, host-model divergence, staging pinned policy, and G0 samples.json rejection", (t) => {
  const { rootDir, trustDir, ciReleaseKeys, stagingKeys } = createReleaseFixtureWorkspace(t);
  const samples = JSON.parse(
    fs.readFileSync(new URL("../../cli/bw22/fixtures/samples.json", import.meta.url), "utf8")
  );

  const gateOpts = {
    expectedTarget: "prod",
    releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
    now: FIXED_NOW,
    rootDir,
  };

  // Unknown manifest_schema_version -> BW_MANIFEST_SCHEMA_UNKNOWN
  {
    const mf = buildAndSignReleaseManifest(
      {
        ...createBaseManifestParams({ rootDir, target: "prod", decisionOverrides: { manifest_schema_version: 99 } }),
        manifest_schema_version: 99,
      },
      { privateKeyPem: ciReleaseKeys.privateKeyPem, rootDir }
    );
    const res = evaluateReleaseGate(mf, gateOpts);
    assert.equal(res.ok, false);
    assert.ok(res.blockers.includes("BW_MANIFEST_SCHEMA_UNKNOWN"));
  }

  // Unverified profile & waivers on prod -> BW_RELEASE_PROFILE_UNVERIFIED & BW_RELEASE_WAIVER_FORBIDDEN
  {
    const mf = buildAndSignReleaseManifest(
      createBaseManifestParams({
        rootDir,
        target: "prod",
        coverageOverrides: {
          profile: "standard",
          waivers: [{ rule_id: "ALLOC-01", approved_by: "ops" }],
        },
      }),
      { privateKeyPem: ciReleaseKeys.privateKeyPem, rootDir }
    );
    const res = evaluateReleaseGate(mf, gateOpts);
    assert.equal(res.ok, false);
    assert.ok(res.blockers.includes("BW_RELEASE_PROFILE_UNVERIFIED"));
    assert.ok(res.blockers.includes("BW_RELEASE_WAIVER_FORBIDDEN"));
  }

  // Post-signing manifest payload tampering -> BW_MANIFEST_SIGNATURE_INVALID
  {
    const mf = buildAndSignReleaseManifest(createBaseManifestParams({ rootDir, target: "prod" }), {
      privateKeyPem: ciReleaseKeys.privateKeyPem,
      rootDir,
    });
    const tampered = structuredClone(mf);
    tampered.coverage.profile = "verified";
    tampered.target.account_id = "cf_acct_mutated_after_sign";
    const res = evaluateReleaseGate(tampered, gateOpts);
    assert.equal(res.ok, false);
    assert.ok(res.blockers.includes("BW_MANIFEST_SIGNATURE_INVALID"));
  }

  // Host-model replay divergence + skipped/stale/unsupported verdicts + ObligationPlan missing protected rule
  {
    const base = createBaseManifestParams({ rootDir, target: "prod" });
    base.coverage.scenario_schedules[0].host_model_diverged = true;
    base.coverage.evidence_by_rule["ALLOC-01"].workerd.verdict = "stale";
    base.coverage.evidence_by_rule["ALLOC-02"].workerd.verdict = "skipped";
    base.coverage.evidence_by_rule["ALLOC-03"].workerd.verdict = "unsupported";
    const mf = buildAndSignReleaseManifest(base, {
      privateKeyPem: ciReleaseKeys.privateKeyPem,
      rootDir,
    });
    const res = evaluateReleaseGate(mf, {
      ...gateOpts,
      obligationPlan: samples.ObligationPlan.invalid.payload,
      requiredRuleIds: samples.ObligationPlan.invalid.requiredRuleIds,
    });
    assert.equal(res.ok, false);
    assert.ok(res.blockers.includes("BW_RUNTIME_MODEL_DIVERGENCE"));
    assert.ok(res.blockers.includes("BW_EVIDENCE_STALE"));
    assert.ok(res.blockers.includes("BW_EVIDENCE_SKIPPED"));
    assert.ok(res.blockers.includes("BW_EVIDENCE_UNSUPPORTED"));
    assert.ok(res.blockers.includes("BW_POLICY_OBLIGATION_REMOVED"));
  }

  // Staging target rejects local developer key and accepts pinned staging key
  {
    const localStagingMf = buildAndSignReleaseManifest(
      createBaseManifestParams({ rootDir, target: "staging", env: "staging", accountId: "cf_staging" }),
      { rootDir, trustDir }
    );
    const localStagingRes = evaluateReleaseGate(localStagingMf, {
      expectedTarget: "staging",
      stagingPublicKeyPem: stagingKeys.publicKeyPem,
      trustDir,
      now: FIXED_NOW,
      rootDir,
    });
    assert.equal(localStagingRes.ok, false);
    assert.ok(localStagingRes.blockers.includes("BW_RELEASE_SIGNER_UNAUTHORIZED"));

    const pinnedStagingMf = buildAndSignReleaseManifest(
      createBaseManifestParams({ rootDir, target: "staging", env: "staging", accountId: "cf_staging" }),
      { privateKeyPem: stagingKeys.privateKeyPem, rootDir }
    );
    const pinnedStagingRes = evaluateReleaseGate(pinnedStagingMf, {
      expectedTarget: "staging",
      stagingPublicKeyPem: stagingKeys.publicKeyPem,
      now: FIXED_NOW,
      rootDir,
    });
    assert.equal(pinnedStagingRes.ok, true);
    assert.equal(pinnedStagingRes.verdict, "pass");
  }
});

test("T11 & Wrangler adapter edge cases: both mixed-version rollout directions, compatible bridge promotion, and TypeScript-only no-bundle rejection", async (t) => {
  const { rootDir, trustDir, ciReleaseKeys } = createReleaseFixtureWorkspace(t);
  const manifest = buildAndSignReleaseManifest(createBaseManifestParams({ rootDir, target: "prod" }), {
    privateKeyPem: ciReleaseKeys.privateKeyPem,
    rootDir,
  });

  // Both mixed-version directions (old caller -> new callee AND new caller -> old callee) block without fence
  for (const pair of [
    { direction: "old_caller_new_callee", caller: "coordinator@old", callee: "resource@new" },
    { direction: "new_caller_old_callee", caller: "coordinator@new", callee: "resource@old" },
  ]) {
    const adapter = createMockZeroRebuildAdapter({ target: "prod" });
    const res = await promoteVerifiedRelease(
      { manifest, adapter, rootDir },
      {
        expectedTarget: "prod",
        releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
        now: FIXED_NOW,
        rolloutCompatibility: { ok: false, incompatiblePairs: [pair] },
      }
    );
    assert.equal(res.ok, false);
    assert.ok(res.blockers.includes("BW_ROLLOUT_INCOMPATIBLE_PAIR"));
    assert.equal(adapter.uploadCalls.length, 0);
  }

  // Compatible expand-and-contract bridge promotes cleanly without needing a maintenance fence
  {
    const adapter = createMockZeroRebuildAdapter({ target: "prod" });
    const res = await promoteVerifiedRelease(
      { manifest, adapter, rootDir },
      {
        expectedTarget: "prod",
        releasePublicKeyPem: ciReleaseKeys.publicKeyPem,
        now: FIXED_NOW,
        rolloutCompatibility: { ok: true, bridge: "expand_and_contract", incompatiblePairs: [] },
      }
    );
    assert.equal(res.ok, true);
    assert.equal(res.promotedAll, true);
    assert.equal(adapter.uploadCalls.length, 2);
  }

  // Wrangler `--no-bundle` adapter refuses unbundled TypeScript-only service directory (`BW_RELEASE_REBUILD_FORBIDDEN`)
  fs.unlinkSync(path.join(rootDir, ".drippy", "resource", "worker.js"));
  fs.writeFileSync(path.join(rootDir, ".drippy", "resource", "worker.ts"), "export default {};\n");
  const tsOnlyManifest = buildAndSignReleaseManifest(
    createBaseManifestParams({
      rootDir,
      target: "disp-ts-only",
      env: "disp-ts-only",
      accountId: DISPOSABLE_ACCOUNT_ID,
    }),
    { rootDir, trustDir, allowDisposableTarget: true }
  );
  let spawnCount = 0;
  const wranglerAdapter = createWranglerNoRebuildAdapter({
    accountId: DISPOSABLE_ACCOUNT_ID,
    envName: "disp-ts-only",
    bindingIdentities: tsOnlyManifest.target.binding_identities,
    priorDeploymentIds: tsOnlyManifest.target.prior_deployment_ids,
    spawnFn: /** @type {any} */ (() => {
      spawnCount += 1;
      return { pid: 1, status: 0, signal: null, stdout: "", stderr: "" };
    }),
  });
  const tsOnlyRes = await promoteVerifiedRelease(
    { manifest: tsOnlyManifest, adapter: wranglerAdapter, rootDir },
    {
      expectedTarget: "disp-ts-only",
      allowDisposableTarget: true,
      trustDir,
      now: FIXED_NOW,
    }
  );
  assert.equal(tsOnlyRes.ok, false);
  assert.ok(tsOnlyRes.blockers.includes("BW_RELEASE_REBUILD_FORBIDDEN"));
  assert.equal(spawnCount, 0);
});

