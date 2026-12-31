/**
 * Release preflight guard for BloodWorker 2.0 Verified Fabric.
 *
 * Verifies run freshness, immutable evidence, artifact SHA-256 + byte integrity,
 * design.lock approval, gate/obligation completeness, edge execution, peer readiness,
 * capability support, and target-level eligibility before ANY deploy adapter is called.
 */
import fs from "node:fs";
import path from "node:path";
import { compileFabricGraph } from "../bw22/compiler.mjs";
import { compareAcceptedDesignBaseline } from "../bw22/rules.mjs";
import { compileDesignIr } from "../design/ir.mjs";
import { verifyDesignLock } from "../design/lock.mjs";
import { EVIDENCE_SIGNATURE_INVALID, verifyEvidenceSignature } from "./signing.mjs";
import {
  computeCandidateInventory,
  evaluateGates,
  loadCurrentDecision,
  loadRunEvidence,
  loadRunStatus,
  sha256Hex,
} from "./store.mjs";

const VALID_TARGETS = new Set(["local", "staging", "prod", "production"]);

function normalizeTarget(target) {
  const raw = typeof target === "string" ? target.trim().toLowerCase() : "";
  if (raw === "production") return "prod";
  return raw;
}

/** @param {{ status: string, reasons: string[], target: string, runId?: string | null, code?: string | null, unsignedDev?: boolean }} args */
function rejectResult({ status, reasons, target, runId, code = null, unsignedDev = false }) {
  const normalizedStatus = status === "FAIL" ? "FAIL" : "BLOCKED";
  return {
    ok: false,
    status: normalizedStatus,
    exitCode: normalizedStatus === "FAIL" ? 1 : 2,
    ...(code ? { code } : {}),
    target,
    runId: runId ?? null,
    localCandidate: false,
    ...(unsignedDev ? { unsignedDev: true } : {}),
    reasons,
    wroteExternal: false,
    adapterResult: null,
  };
}

function verifyEvidenceArtifactsOnDisk(rootDir, evidenceArtifacts) {
  const failReasons = [];
  const resolvedRoot = path.resolve(rootDir);
  for (const [relPath, expected] of Object.entries(evidenceArtifacts || {})) {
    const abs = path.resolve(resolvedRoot, relPath);
    if (!abs.startsWith(resolvedRoot + path.sep) && abs !== resolvedRoot) {
      failReasons.push(`ARTIFACT_PATH_ESCAPE:${relPath}`);
      continue;
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      failReasons.push(`ARTIFACT_MISSING:${relPath}`);
      continue;
    }
    const buf = fs.readFileSync(abs);
    if (buf.length !== expected.bytes) {
      failReasons.push(`ARTIFACT_SIZE_MISMATCH:${relPath}:expected=${expected.bytes}:actual=${buf.length}`);
    }
    const actualSha = sha256Hex(buf);
    if (actualSha !== expected.sha256) {
      failReasons.push(`ARTIFACT_SHA256_MISMATCH:${relPath}`);
    }
  }
  return failReasons;
}

function compareInventories(evidenceInventory, liveInventory) {
  const failReasons = [];
  const expectedArtifacts = evidenceInventory?.artifacts || {};
  const liveArtifacts = liveInventory?.artifacts || {};

  for (const [relPath, expected] of Object.entries(expectedArtifacts)) {
    const actual = liveArtifacts[relPath];
    if (!actual) {
      failReasons.push(`ARTIFACT_MISSING:${relPath}`);
      continue;
    }
    if (actual.bytes !== expected.bytes) {
      failReasons.push(`ARTIFACT_SIZE_MISMATCH:${relPath}:expected=${expected.bytes}:actual=${actual.bytes}`);
    }
    if (actual.sha256 !== expected.sha256) {
      failReasons.push(`ARTIFACT_SHA256_MISMATCH:${relPath}`);
    }
  }

  for (const relPath of Object.keys(liveArtifacts)) {
    if (!(relPath in expectedArtifacts)) {
      failReasons.push(`ARTIFACT_UNEXPECTED:${relPath}`);
    }
  }

  if (
    evidenceInventory?.candidateDigest &&
    liveInventory?.candidateDigest &&
    evidenceInventory.candidateDigest !== liveInventory.candidateDigest
  ) {
    failReasons.push("CANDIDATE_DIGEST_MISMATCH");
  }

  return failReasons;
}

function buildOutputsFromEvidence(evidence) {
  const cats = evidence?.inventory?.categories || {};
  return {
    sourceFiles: (cats.bloodSources || []).map((e) => e.path),
    scenarioFiles: (cats.scenarioFiles || []).map((e) => e.path),
    lockFiles: (cats.dependencyLocks || []).map((e) => e.path),
    migrations: (cats.migrations || []).map((e) => e.path),
    workerBundles: (cats.workerBundles || []).map((e) => e.path),
    wasmFiles: (cats.wasmFiles || []).map((e) => e.path),
    contracts: (cats.contracts || []).map((e) => e.path),
    artifacts: (cats.explicitArtifacts || []).map((e) => e.path),
    fabricTopology: evidence?.inventory?.fabricTopology ?? null,
    configVars: evidence?.inventory?.configVars ?? {},
    secretRefs: evidence?.inventory?.secretRefs ?? [],
  };
}

function readRawDesignLockObject(rootDir) {
  const lockPath = path.join(path.resolve(rootDir), ".bloodworker", "design.lock");
  if (!fs.existsSync(lockPath) || !fs.statSync(lockPath).isFile()) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Release preflight gatekeeper. Never invokes `deployAdapter` on any rejection.
 * @param {{ rootDir?: string, runId?: string | null, target?: string, deployAdapter?: any, currentInventory?: any, buildOutputs?: any, trustDir?: string | null, unsignedDev?: boolean }} [opts]
 */
export async function checkReleasePreflight({
  rootDir,
  runId = null,
  target = "local",
  deployAdapter = null,
  currentInventory = null,
  buildOutputs = null,
  trustDir = null,
  unsignedDev = false,
} = {}) {
  const normalizedTarget = normalizeTarget(target);
  if (!VALID_TARGETS.has(normalizedTarget)) {
    return rejectResult({
      status: "BLOCKED",
      reasons: [`INVALID_TARGET:${String(target)}`],
      target: normalizedTarget || String(target),
      runId,
    });
  }

  const resolvedRoot = path.resolve(rootDir);
  const currentDecision = loadCurrentDecision(resolvedRoot);
  if (!currentDecision) {
    return rejectResult({
      status: "BLOCKED",
      reasons: ["NO_CURRENT_DECISION: no verification run recorded in .drippy/current-decision.json"],
      target: normalizedTarget,
      runId,
    });
  }

  const effectiveRunId = runId || currentDecision.runId;
  if (!effectiveRunId) {
    return rejectResult({
      status: "BLOCKED",
      reasons: ["RUN_ID_MISSING: current decision has no runId"],
      target: normalizedTarget,
      runId: null,
    });
  }

  // Reject stale runId that does not match current candidate decision
  if (runId && currentDecision.runId !== runId) {
    return rejectResult({
      status: "BLOCKED",
      reasons: [
        `STALE_RUN: requested runId ${runId} does not match current decision ${currentDecision.runId}`,
      ],
      target: normalizedTarget,
      runId: effectiveRunId,
    });
  }

  let runStatus = null;
  let evidence = null;
  try {
    runStatus = loadRunStatus(resolvedRoot, effectiveRunId);
    evidence = loadRunEvidence(resolvedRoot, effectiveRunId);
  } catch (err) {
    return rejectResult({
      status: "BLOCKED",
      reasons: [`INVALID_RUN_ID:${err.message}`],
      target: normalizedTarget,
      runId: effectiveRunId,
    });
  }

  if (!runStatus) {
    return rejectResult({
      status: "BLOCKED",
      reasons: [`RUN_MISSING: status.json not found for ${effectiveRunId}`],
      target: normalizedTarget,
      runId: effectiveRunId,
    });
  }

  if (currentDecision.status === "PENDING" || runStatus.status === "PENDING" || !evidence) {
    return rejectResult({
      status: "BLOCKED",
      reasons: [`RUN_PENDING: verification run ${effectiveRunId} is incomplete or interrupted`],
      target: normalizedTarget,
      runId: effectiveRunId,
    });
  }

  const failReasons = [];
  const blockReasons = [];
  const warnings = [];
  let signatureFailed = false;
  let forceLocalCandidateFalse = false;

  // Verify out-of-workspace Ed25519 signature on evidence.json and current-decision.json
  const evidenceSig = verifyEvidenceSignature(evidence, { rootDir: resolvedRoot, trustDir });
  if (!evidenceSig.ok) {
    if (unsignedDev === true && normalizedTarget === "local" && evidenceSig.reason === "SIGNATURE_MISSING") {
      forceLocalCandidateFalse = true;
      warnings.push("UNSIGNED_DEV_EVIDENCE: missing signature allowed in unsignedDev mode; localCandidate forced false");
    } else {
      signatureFailed = true;
      failReasons.push(`${EVIDENCE_SIGNATURE_INVALID}:${evidenceSig.reason}`);
    }
  }

  const decisionSig = verifyEvidenceSignature(currentDecision, { rootDir: resolvedRoot, trustDir });
  if (!decisionSig.ok) {
    if (unsignedDev === true && normalizedTarget === "local" && decisionSig.reason === "SIGNATURE_MISSING") {
      forceLocalCandidateFalse = true;
      warnings.push("UNSIGNED_DEV_CURRENT_DECISION: missing signature allowed in unsignedDev mode; localCandidate forced false");
    } else {
      signatureFailed = true;
      failReasons.push(`${EVIDENCE_SIGNATURE_INVALID}:CURRENT_DECISION:${decisionSig.reason}`);
    }
  }

  if (
    evidence.runId !== effectiveRunId ||
    evidence.sequence !== currentDecision.sequence ||
    (currentDecision.candidateDigest &&
      evidence.candidateDigest &&
      currentDecision.candidateDigest !== evidence.candidateDigest)
  ) {
    blockReasons.push(`RUN_METADATA_MISMATCH:${effectiveRunId}`);
  }

  if (evidence.status === "FAIL" || currentDecision.status === "FAIL") {
    failReasons.push(`RUN_FAILED:${effectiveRunId}`);
  } else if (evidence.status === "BLOCKED" || currentDecision.status === "BLOCKED") {
    blockReasons.push(`RUN_BLOCKED:${effectiveRunId}`);
  } else if (evidence.status !== "PASS") {
    blockReasons.push(`RUN_STATUS_NOT_PASS:${String(evidence.status)}`);
  }

  // Recompute / verify live candidate inventory & every artifact SHA-256 + byte length
  const liveInventory =
    currentInventory ||
    computeCandidateInventory(resolvedRoot, buildOutputs || buildOutputsFromEvidence(evidence));

  if (!evidence.inventory || !evidence.candidateDigest) {
    blockReasons.push("EVIDENCE_INVENTORY_MISSING");
  } else {
    if (currentInventory) {
      failReasons.push(...compareInventories(evidence.inventory, liveInventory));
    } else {
      failReasons.push(...verifyEvidenceArtifactsOnDisk(resolvedRoot, evidence.inventory.artifacts));
      failReasons.push(...compareInventories(evidence.inventory, liveInventory));
    }
  }

  // Verify .bloodworker/design.lock status & digest
  const liveLockStatus = liveInventory?.designLockStatus ?? "missing";
  const evidenceLockDigest = evidence?.inventory?.designLockDigest ?? null;
  const liveLockDigest = liveInventory?.designLockDigest ?? null;

  if (liveLockStatus === "draft") {
    blockReasons.push("DESIGN_LOCK_DRAFT: .bloodworker/design.lock is draft (approved required for release)");
  } else if (liveLockStatus !== "approved") {
    blockReasons.push(`DESIGN_LOCK_NOT_APPROVED:${liveLockStatus}`);
  }

  if (!evidenceLockDigest || !liveLockDigest) {
    blockReasons.push("DESIGN_LOCK_DIGEST_MISSING");
  } else if (evidenceLockDigest !== liveLockDigest) {
    failReasons.push("DESIGN_LOCK_CHANGED: .bloodworker/design.lock digest differs from verified evidence");
  }

  // Re-verify structured design.lock or verified profile against compiled Design IR
  const rawLockObj = readRawDesignLockObject(resolvedRoot);
  const hasStructuredLock = Boolean(
    rawLockObj &&
      ("designDigest" in rawLockObj || "obligations" in rawLockObj || "approvalHistory" in rawLockObj)
  );
  const evidenceVerified = evidence?.meta?.profile === "verified";
  const hasEntrySource =
    fs.existsSync(path.join(resolvedRoot, "service.blood")) ||
    fs.existsSync(path.join(resolvedRoot, "fabric.blood"));

  const pinnedDesignPubKey = process.env.BLOODWORKER_DESIGN_PUBLIC_KEY || null;
  const hasFabricBlood = fs.existsSync(path.join(resolvedRoot, "fabric.blood"));
  const requiresBw22LockVerify = Boolean(
    (rawLockObj && (rawLockObj.bw22Baseline || rawLockObj.designSignature)) ||
      (pinnedDesignPubKey && hasFabricBlood)
  );

  if (requiresBw22LockVerify) {
    if (!rawLockObj) {
      failReasons.push("DESIGN_LOCK_WEAKENED:BW_BASELINE_MISSING");
    } else if (rawLockObj.status !== "approved") {
      blockReasons.push(`DESIGN_LOCK_NOT_APPROVED:${String(rawLockObj.status || "missing")}`);
    } else {
      try {
        const compRes = compileFabricGraph(resolvedRoot);
        if (!compRes.ok || !compRes.graph) {
          failReasons.push(`DESIGN_LOCK_VERIFY_FAILED:${(compRes.blockers || ["BW_COMPILE_FAILED"]).join(",")}`);
        } else {
          const cmp = compareAcceptedDesignBaseline(compRes.graph, null, {
            rootDir: resolvedRoot,
            target: normalizedTarget,
            ...(pinnedDesignPubKey ? { designPublicKey: pinnedDesignPubKey } : { baselineLock: rawLockObj }),
            requireTrustedBaseline: true,
          });
          if (!cmp.ok) {
            failReasons.push(`DESIGN_LOCK_WEAKENED:${(cmp.blockers || ["BW_BASELINE_MODIFIED"]).join(",")}`);
          }
        }
      } catch (err) {
        failReasons.push(`DESIGN_LOCK_VERIFY_FAILED:${err instanceof Error ? err.message : String(err)}`);
      }
    }
  } else if (hasStructuredLock || evidenceVerified || (rawLockObj && hasEntrySource)) {
    let compiledIr = null;
    let irCompileErr = null;
    try {
      compiledIr = compileDesignIr(resolvedRoot);
    } catch (err) {
      irCompileErr = err;
    }

    const irIsVerified = compiledIr?.project?.profile === "verified";
    if (hasStructuredLock || evidenceVerified || irIsVerified) {
      if (irCompileErr) {
        failReasons.push(`DESIGN_LOCK_VERIFY_FAILED:${irCompileErr.message}`);
      } else if (compiledIr) {
        const lockRes = verifyDesignLock(resolvedRoot, compiledIr, { requireApproved: true });
        if (!lockRes.ok) {
          const detail = lockRes.violations?.[0]?.message || lockRes.status;
          if (
            lockRes.code === "DESIGN_LOCK_WEAKENED" ||
            lockRes.code === "DESIGN_DIGEST_MISMATCH" ||
            lockRes.code === "DESIGN_LOCK_INVALID" ||
            lockRes.code === "DESIGN_LOCK_INVALID_DIGEST" ||
            lockRes.code === "DESIGN_LOCK_INVALID_JSON" ||
            lockRes.code === "DESIGN_LOCK_INVALID_STATUS"
          ) {
            failReasons.push(`${lockRes.code}:${detail}`);
          } else {
            blockReasons.push(`${lockRes.code}:${detail}`);
          }
        }
      }
    }
  }

  // Independently re-evaluate gates & obligations (strict release mode: draftAllowed=false)
  const gateCheck = evaluateGates({
    gateResults: evidence.gates || {},
    obligations: evidence.obligations || [],
    expectedObligationIds: evidence.expectedObligationIds || [],
    lockStatus: liveLockStatus,
    draftAllowed: false,
  });
  failReasons.push(...gateCheck.failReasons);
  blockReasons.push(...gateCheck.blockReasons);

  // Verify required edge execution (callCount > 0)
  for (const edge of evidence.edges || []) {
    if (!edge || edge.required === false) continue;
    const edgeLabel = edge.id || `${edge.from || "?"}->${edge.to || "?"}`;
    if (typeof edge.callCount !== "number" || edge.callCount <= 0) {
      failReasons.push(`REQUIRED_EDGE_UNEXECUTED:${edgeLabel}`);
    }
  }

  // Verify peer readiness
  for (const peer of evidence.peers || []) {
    if (!peer || peer.required === false) continue;
    const peerName = peer.name || peer.id || "unknown";
    const peerStatus = typeof peer.status === "string" ? peer.status.toLowerCase() : null;
    if (peer.ready !== true || peerStatus === "absent" || peerStatus === "failed" || peerStatus === "unready") {
      failReasons.push(`PEER_NOT_READY:${peerName}`);
    }
  }

  // Verify required capabilities
  const caps = evidence.capabilities;
  if (Array.isArray(caps)) {
    for (const cap of caps) {
      if (!cap || cap.required === false) continue;
      if (cap.supported !== true) {
        blockReasons.push(`CAPABILITY_UNSUPPORTED:${cap.name || cap.id || "unknown"}`);
      }
    }
  } else if (caps && typeof caps === "object") {
    const requiredCaps = Array.isArray(caps.required) ? caps.required : [];
    const supportedSet = new Set(Array.isArray(caps.supported) ? caps.supported : []);
    for (const capName of requiredCaps) {
      if (!supportedSet.has(capName)) {
        blockReasons.push(`CAPABILITY_UNSUPPORTED:${capName}`);
      }
    }
  }

  if (unsignedDev === true) {
    forceLocalCandidateFalse = true;
  }

  // Target-specific release eligibility checks
  if (!evidence.localCandidate || !gateCheck.localCandidate) {
    blockReasons.push("LOCAL_CANDIDATE_NOT_ELIGIBLE");
  }

  if (normalizedTarget === "staging" || normalizedTarget === "prod") {
    if (forceLocalCandidateFalse) {
      blockReasons.push("UNSIGNED_DEV_NOT_ELIGIBLE_FOR_RELEASE");
    }
    const g7Status = gateCheck.gates.G7?.status;
    if (g7Status === "FAIL") {
      failReasons.push("STAGING_GATE_G7_FAILED");
    } else if (!evidence.stagingEligible || !gateCheck.stagingEligible || g7Status !== "PASS") {
      blockReasons.push("STAGING_NOT_ELIGIBLE: requires G7 PASS evidence");
    }
  }

  if (normalizedTarget === "prod") {
    const g8Status = gateCheck.gates.G8?.status;
    if (g8Status === "FAIL") {
      failReasons.push("PRODUCTION_GATE_G8_FAILED");
    } else if (!evidence.productionEligible || !gateCheck.productionEligible || g8Status !== "PASS") {
      blockReasons.push("PRODUCTION_NOT_ELIGIBLE: requires G8 PASS evidence");
    }
  }

  const dedupedFails = [...new Set(failReasons)];
  const dedupedBlocks = [...new Set(blockReasons)];
  const allReasons = [...dedupedFails, ...dedupedBlocks];

  if (allReasons.length > 0) {
    return rejectResult({
      status: dedupedFails.length > 0 ? "FAIL" : "BLOCKED",
      reasons: allReasons,
      target: normalizedTarget,
      runId: effectiveRunId,
      code: signatureFailed ? EVIDENCE_SIGNATURE_INVALID : null,
      unsignedDev,
    });
  }

  // Approved: invoke deploy adapter ONLY now
  let adapterResult = null;
  let wroteExternal = false;
  if (typeof deployAdapter === "function") {
    adapterResult = await deployAdapter(evidence, {
      rootDir: resolvedRoot,
      target: normalizedTarget,
      runId: effectiveRunId,
    });
    wroteExternal = true;
  } else if (deployAdapter && typeof deployAdapter.deploy === "function") {
    adapterResult = await deployAdapter.deploy(evidence, {
      rootDir: resolvedRoot,
      target: normalizedTarget,
      runId: effectiveRunId,
    });
    wroteExternal = true;
  }

  return {
    ok: true,
    status: "PASS",
    exitCode: 0,
    target: normalizedTarget,
    runId: effectiveRunId,
    localCandidate: forceLocalCandidateFalse ? false : true,
    ...(unsignedDev ? { unsignedDev: true } : {}),
    ...(warnings.length > 0 ? { warnings: [...new Set(warnings)] } : {}),
    reasons: [],
    wroteExternal,
    adapterResult,
    evidence,
  };
}

/**
 * Local in-memory recording deploy adapter for deterministic preflight testing.
 * Callable directly (`adapter(evidence, ctx)`) and via `adapter.deploy(evidence, ctx)`.
 */
export function createRecordingDeployAdapter() {
  const calls = [];
  const adapter = async (evidence, ctx = {}) => {
    const record = {
      callIndex: calls.length + 1,
      runId: evidence?.runId ?? null,
      target: ctx?.target ?? null,
      candidateDigest: evidence?.candidateDigest ?? null,
      timestamp: new Date().toISOString(),
      evidence,
    };
    calls.push(record);
    return {
      deployed: true,
      callIndex: record.callIndex,
      runId: record.runId,
      target: record.target,
    };
  };
  adapter.calls = calls;
  adapter.deploy = adapter;
  adapter.reset = () => {
    calls.length = 0;
  };
  return adapter;
}
