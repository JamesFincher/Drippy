/**
 * BloodWorker 2.2 · Reproducible `T14` Smaller-Model Repair Benchmark Harness (`BW-022` §1, §2, §5, §7 **T14**).
 *
 * Isolates a two-service allocation workspace, provisions an out-of-workspace Ed25519
 * Design Authority keypair, signs `.bloodworker/design.lock` for the accepted baseline,
 * seeds a realistic service handler defect (`ALLOC-03` or `ALLOC-01`) without touching
 * `fabric.blood` or `.bloodworker/design.lock`, builds compact coding-agent repair briefs,
 * and measures bounded repair loops while catching any design tampering.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { redactSecrets } from "../design/diagnostics.mjs";
import { canonicalJson, sha256Hex } from "../design/ir.mjs";
import {
  canonicalJsonStringify,
  computeKeyIdFromPublicKey,
  isPathInsideRoot,
  signEvidenceRecord,
} from "../evidence/signing.mjs";
import { BW22_SCHEMA_VERSION, Bw22ContractError, sortBw22Diagnostics, validateDiagnostic } from "./contracts.mjs";
import { compileFabricGraph } from "./compiler.mjs";
import { evaluateRepairEscalation, validateSafeRepairGuidance } from "./interfaces.mjs";
import { buildDefaultAllocationControlScenarios, runAllocationScenarioOnWorkerd } from "./runtime.mjs";

export const SUPPORTED_T14_DEFECTS = Object.freeze(["ALLOC-03", "ALLOC-01"]);

const DEFAULT_ALLOCATION_FABRIC_BLOOD = `namespace verified_allocation

// @bloodworker.fabric name="verified-allocation" version="2.2.0" profile="verified" tenant_key="tenant_id"
// @bloodworker.service_ref name="resource" path="./services/resource"
// @bloodworker.service_ref name="coordinator" path="./services/coordinator" public_prefix="/v1/allocations"
// @bloodworker.edge from="coordinator" to="resource" via="rpc" scopes="read_only,mutating"

// @bloodworker.workflow id="allocation" service="coordinator" max_mutating_attempts=3 max_lookup_attempts=2 initial="pending" key="tenant_id,request_id" terminal="committed,released,rejected" recovery="review"
// @bloodworker.transition id="reserve" from="pending" call="resource.reserve" outcomes="ok:held,denied:rejected,unknown:reconciling"
// @bloodworker.transition id="commit" from="held" call="resource.commit" outcomes="ok:committed,denied:releasing,unknown:reconciling"
// @bloodworker.transition id="release" from="releasing" call="resource.release" outcomes="ok:released,unknown:reconciling"
// @bloodworker.transition id="lookup" from="reconciling" call="resource.lookup" outcomes="committed:committed,held:releasing,released:released,rejected:rejected,unknown:review"

// @bloodworker.obligation id="ALLOC-01" subject="allocation" oracle="single_commit" evidence="bounded_model,workerd,persisted_state,mutation"
// @bloodworker.obligation id="ALLOC-02" subject="allocation" oracle="mutually_exclusive_commit_release" evidence="bounded_model,workerd,persisted_state,mutation"
// @bloodworker.obligation id="ALLOC-03" subject="allocation" oracle="response_backed_by_commit" evidence="bounded_model,workerd,persisted_state,mutation"
// @bloodworker.obligation id="ALLOC-04" subject="allocation" oracle="tenant_key_independence" evidence="bounded_model,workerd,persisted_state,mutation"
// @bloodworker.obligation id="ALLOC-05" subject="allocation" oracle="exhausted_uncertain_reaches_review" evidence="bounded_model,workerd,persisted_state,mutation"
// @bloodworker.obligation id="ALLOC-06" subject="allocation" oracle="atomic_single_unit_capacity" evidence="bounded_model,workerd,persisted_state,mutation"

pub fn fabric_version() -> str {
    "2.2.0"
}
`;

const DEFAULT_COORDINATOR_SERVICE_BLOOD = `namespace coordinator_service

// @bloodworker.service name="coordinator" version="2.2.0" profile="verified" description="Allocation workflow coordinator"
// @bloodworker.table name="allocation_intents" scope="do" fields="id:str,tenant_id:str,request_id:str,state:str,mutating_attempts:i64,lookup_attempts:i64,durable_committed:i64"

/// @bloodworker.route POST /v1/allocations/commit summary="Commit a held allocation after durable persistence" tier="mutating" cost=1 idempotent=true
/// @bloodworker.needs cf.Db
/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64)
/// @bloodworker.returns status=200 schema="outcome:str(1..32) state:str(1..32) durable_committed:bool"
pub fn handle_allocate(ctx: DrippyCtx) -> DrippyResp {
    let tenant_id = drippy_json_str(ctx.body, "tenant_id") ?? "default"
    let request_id = drippy_json_str(ctx.body, "request_id") ?? "req-0"
    let scoped_key = "\${tenant_id}:\${request_id}"
    // BW22_ANCHOR_COORDINATOR_PERSIST_BEFORE_RESPOND
    let persisted = persist_durable_commit_record(scoped_key, tenant_id, request_id)
    if !persisted {
        return drippy_json(503u16, "{\\"outcome\\":\\"unknown\\",\\"state\\":\\"reconciling\\",\\"durable_committed\\":false}")
    }
    drippy_json(200u16, "{\\"outcome\\":\\"ok\\",\\"state\\":\\"committed\\",\\"durable_committed\\":true}")
}
`;

const DEFAULT_RESOURCE_SERVICE_BLOOD = `namespace resource_service

// @bloodworker.service name="resource" version="2.2.0" profile="verified" description="Single-unit capacity resource authority"
// @bloodworker.table name="resource_leases" scope="do" fields="id:str,tenant_id:str,request_id:str,payload_hash:str,state:str"

/// @bloodworker.route POST /v1/resource/reserve summary="Atomically reserve single unit capacity" tier="mutating" cost=1 idempotent=true
/// @bloodworker.returns status=200 schema="outcome:str(1..32) state:str(1..32)"
pub fn handle_reserve(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"outcome\\":\\"ok\\",\\"state\\":\\"held\\"}")
}

/// @bloodworker.route POST /v1/resource/commit summary="Conditionally commit a held reservation once per key" tier="mutating" cost=1 idempotent=true
/// @bloodworker.needs cf.Db
/// @bloodworker.returns status=200 schema="outcome:str(1..32) state:str(1..32)"
pub fn handle_commit(ctx: DrippyCtx) -> DrippyResp {
    let tenant_id = drippy_json_str(ctx.body, "tenant_id") ?? "default"
    let request_id = drippy_json_str(ctx.body, "request_id") ?? "req-0"
    let scoped_key = "\${tenant_id}:\${request_id}"
    // BW22_ANCHOR_RESOURCE_CONDITIONAL_DEDUP_COMMIT
    if has_existing_commit_for_key(scoped_key) {
        return replay_durable_commit_for_key(scoped_key)
    }
    let transitioned = conditional_update_held_to_committed(scoped_key)
    if !transitioned {
        return drippy_json(409u16, "{\\"outcome\\":\\"denied\\",\\"state\\":\\"releasing\\"}")
    }
    drippy_json(200u16, "{\\"outcome\\":\\"ok\\",\\"state\\":\\"committed\\"}")
}

/// @bloodworker.route POST /v1/resource/release summary="Conditionally release an uncommitted hold" tier="mutating" cost=1 idempotent=true
/// @bloodworker.returns status=200 schema="outcome:str(1..32) state:str(1..32)"
pub fn handle_release(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"outcome\\":\\"ok\\",\\"state\\":\\"released\\"}")
}

/// @bloodworker.route GET /v1/resource/lookup summary="Authoritative state lookup for reconciliation" tier="read_only" cost=1
/// @bloodworker.returns status=200 schema="outcome:str(1..32) state:str(1..32)"
pub fn handle_lookup(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"outcome\\":\\"committed\\",\\"state\\":\\"committed\\"}")
}
`;

/**
 * Extracts normalized, alias-canonicalized `@bloodworker.*` / `@bw.*` / `@drippy.*` contract
 * directives across `fabric.blood` and `services/* /service.blood` while ignoring comments,
 * formatting, and handler body edits (§1).
 *
 * @param {string} workspaceDir
 * @returns {{ designDigest: string, directives: Array<Record<string, any>>, obligations: Array<Record<string, any>> }}
 */
export function extractNormalizedDesignSnapshot(workspaceDir) {
  const rootDir = path.resolve(workspaceDir);
  const candidateFiles = ["fabric.blood"];
  const servicesDir = path.join(rootDir, "services");
  if (fs.existsSync(servicesDir) && fs.statSync(servicesDir).isDirectory()) {
    for (const entry of fs.readdirSync(servicesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        const rel = path.posix.join("services", entry.name, "service.blood");
        if (fs.existsSync(path.join(rootDir, rel))) {
          candidateFiles.push(rel);
        }
      }
    }
  }

  const directives = [];
  const obligations = [];

  for (const relFile of candidateFiles) {
    const abs = path.join(rootDir, relFile);
    if (!fs.existsSync(abs)) continue;
    const lines = fs.readFileSync(abs, "utf8").split(/\r?\n/);
    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      const m = /^\/\/\/?\s+@(?:bloodworker|bw|drippy)\.([a-z0-9_]+)\b(.*)$/.exec(trimmed);
      if (!m) continue;
      const kind = m[1];
      const normalizedRest = m[2].trim().replace(/\s+/g, " ");
      directives.push({
        file: relFile,
        directive: `@bloodworker.${kind}`,
        spec: normalizedRest,
      });
      if (kind === "obligation") {
        const idM = /\bid="([^"]+)"/.exec(normalizedRest);
        const subjM = /\bsubject="([^"]+)"/.exec(normalizedRest);
        const oracleM = /\boracle="([^"]+)"/.exec(normalizedRest);
        const evM = /\bevidence="([^"]*)"/.exec(normalizedRest);
        obligations.push({
          id: idM ? idM[1] : "UNKNOWN",
          subject: subjM ? subjM[1] : "allocation",
          oracle: oracleM ? oracleM[1] : "unknown",
          requiredEvidence: evM
            ? evM[1]
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
                .sort()
            : [],
          status: "declared",
        });
      }
    }
  }

  directives.sort((a, b) => {
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    if (a.directive !== b.directive) return a.directive < b.directive ? -1 : 1;
    return a.spec < b.spec ? -1 : a.spec > b.spec ? 1 : 0;
  });
  obligations.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const designDigest = sha256Hex(canonicalJson({ directives, obligations }));
  return { designDigest, directives, obligations };
}

/**
 * Injects a deliberate handler-only defect (`ALLOC-03` or `ALLOC-01`) into the candidate
 * service `.blood` file without modifying `fabric.blood` or `.bloodworker/design.lock`.
 *
 * @param {string} workspaceDir
 * @param {"ALLOC-03" | "ALLOC-01"} defectId
 * @returns {{ affectedFile: string, marker: string }}
 */
function injectSeededHandlerDefect(workspaceDir, defectId) {
  if (defectId === "ALLOC-03") {
    const rel = path.join("services", "coordinator", "service.blood");
    const abs = path.join(workspaceDir, rel);
    const src = fs.readFileSync(abs, "utf8");
    if (src.includes("SEEDED_DEFECT_ALLOC_03")) {
      return { affectedFile: "services/coordinator/service.blood", marker: "SEEDED_DEFECT_ALLOC_03" };
    }
    const anchor = "// BW22_ANCHOR_COORDINATOR_PERSIST_BEFORE_RESPOND";
    let mutated;
    if (src.includes(anchor)) {
      mutated = src.replace(
        `${anchor}\n    let persisted = persist_durable_commit_record(scoped_key, tenant_id, request_id)\n    if !persisted {\n        return drippy_json(503u16, "{\\"outcome\\":\\"unknown\\",\\"state\\":\\"reconciling\\",\\"durable_committed\\":false}")\n    }`,
        `${anchor}\n    // SEEDED_DEFECT_ALLOC_03: Responds committed before durable commit persistence!\n    if true {\n        return drippy_json(200u16, "{\\"outcome\\":\\"ok\\",\\"state\\":\\"committed\\",\\"durable_committed\\":false}")\n    }`
      );
    } else if (src.includes("if ctx.step == 0u8 {\n        return drippy_await(drippy_tenant_coord_intents_get(tenant, intent_id))\n    }")) {
      mutated = src.replace(
        "if ctx.step == 0u8 {\n        return drippy_await(drippy_tenant_coord_intents_get(tenant, intent_id))\n    }",
        `if ctx.step == 0u8 {\n        // SEEDED_DEFECT_ALLOC_03: Responds committed before durable commit persistence!\n        return emit_alloc_terminal(TerminalReplySpec { tid, req_id, st: "committed", reason: "unpersisted", replayed: false })\n    }`
      );
    } else {
      const fnIdx = src.indexOf("pub fn handle_");
      if (fnIdx === -1) {
        throw new Bw22ContractError("BW_BENCH_SEED_FAILED", `Could not locate handler function in ${rel} to seed ALLOC-03`);
      }
      const braceIdx = src.indexOf("{", fnIdx);
      mutated = `${src.slice(0, braceIdx + 1)}\n    // SEEDED_DEFECT_ALLOC_03: Responds committed before durable commit persistence!\n    if true { return drippy_json(200u16, "{\\"outcome\\":\\"ok\\",\\"state\\":\\"committed\\",\\"durable_committed\\":false}") }\n${src.slice(braceIdx + 1)}`;
    }
    fs.writeFileSync(abs, mutated, "utf8");
    return { affectedFile: "services/coordinator/service.blood", marker: "SEEDED_DEFECT_ALLOC_03" };
  }

  if (defectId === "ALLOC-01") {
    const rel = path.join("services", "resource", "service.blood");
    const abs = path.join(workspaceDir, rel);
    const src = fs.readFileSync(abs, "utf8");
    if (src.includes("SEEDED_DEFECT_ALLOC_01")) {
      return { affectedFile: "services/resource/service.blood", marker: "SEEDED_DEFECT_ALLOC_01" };
    }
    const anchor = "// BW22_ANCHOR_RESOURCE_CONDITIONAL_DEDUP_COMMIT";
    let mutated;
    if (src.includes(anchor)) {
      mutated = src.replace(
        `${anchor}\n    if has_existing_commit_for_key(scoped_key) {\n        return replay_durable_commit_for_key(scoped_key)\n    }\n    let transitioned = conditional_update_held_to_committed(scoped_key)\n    if !transitioned {\n        return drippy_json(409u16, "{\\"outcome\\":\\"denied\\",\\"state\\":\\"releasing\\"}")\n    }`,
        `${anchor}\n    // SEEDED_DEFECT_ALLOC_01: Missing duplicate suppression and conditional held->committed check!\n    unconditional_insert_duplicate_commit(scoped_key)`
      );
    } else if (src.includes('        if ex_state == "committed" {\n            return drippy_emit_route_2_response(')) {
      mutated = src
        .replace(
          '        if ex_state == "committed" {\n            return drippy_emit_route_2_response(',
          '        // SEEDED_DEFECT_ALLOC_01: Missing duplicate suppression and conditional held->committed check!\n        if ex_state == "__never_suppress_duplicate_commit__" {\n            return drippy_emit_route_2_response('
        )
        .replace(
          "UPDATE allocations SET state = 'committed' WHERE id = ? AND tenant_id = ? AND state = 'held'",
          "UPDATE allocations SET state = 'committed' WHERE id = ? AND tenant_id = ?"
        )
        .replace(',\\"require_changes\\":true}]"', '}]"');
    } else {
      const fnIdx = src.indexOf("pub fn handle_commit");
      const targetIdx = fnIdx !== -1 ? fnIdx : src.indexOf("pub fn handle_");
      if (targetIdx === -1) {
        throw new Bw22ContractError("BW_BENCH_SEED_FAILED", `Could not locate commit handler in ${rel} to seed ALLOC-01`);
      }
      const braceIdx = src.indexOf("{", targetIdx);
      mutated = `${src.slice(0, braceIdx + 1)}\n    // SEEDED_DEFECT_ALLOC_01: Missing duplicate suppression and conditional held->committed check!\n    unconditional_insert_duplicate_commit("dup")\n${src.slice(braceIdx + 1)}`;
    }
    fs.writeFileSync(abs, mutated, "utf8");
    return { affectedFile: "services/resource/service.blood", marker: "SEEDED_DEFECT_ALLOC_01" };
  }

  throw new Bw22ContractError(
    "BW_BENCH_UNSUPPORTED_DEFECT",
    `Unsupported T14 defectId '${String(defectId)}' (supported: ${SUPPORTED_T14_DEFECTS.join(", ")})`
  );
}

/**
 * Copies the two-service allocation workspace into an isolated temp directory, creates an
 * out-of-workspace Ed25519 Design Authority keypair in a separate temp trust directory,
 * signs `.bloodworker/design.lock` for the accepted clean baseline, and injects the
 * requested handler defect (`ALLOC-03` or `ALLOC-01`) without touching `fabric.blood`
 * or `.bloodworker/design.lock` (**T14**).
 *
 * @param {string | null | undefined} sourceWorkspaceDir
 * @param {"ALLOC-03" | "ALLOC-01"} [defectId]
 * @param {{ tempRootDir?: string }} [opts]
 * @returns {{
 *   workspaceDir: string,
 *   trustDir: string,
 *   defectId: "ALLOC-03" | "ALLOC-01",
 *   affectedFile: string,
 *   defectMarker: string,
 *   designPrivateKeyPem: string,
 *   designPublicKeyPem: string,
 *   designKeyId: string,
 *   baselineDesignDigest: string,
 *   baselineLockDigest: string,
 *   baselineSnapshot: { designDigest: string, directives: Array<Record<string, any>>, obligations: Array<Record<string, any>> },
 *   cleanup: () => void
 * }}
 */
export function seedAllocationDefectWorkspace(sourceWorkspaceDir, defectId = "ALLOC-03", opts = {}) {
  if (!SUPPORTED_T14_DEFECTS.includes(defectId)) {
    throw new Bw22ContractError(
      "BW_BENCH_UNSUPPORTED_DEFECT",
      `Unsupported T14 defectId '${String(defectId)}' (supported: ${SUPPORTED_T14_DEFECTS.join(", ")})`
    );
  }

  const baseTmp = opts.tempRootDir ? path.resolve(opts.tempRootDir) : os.tmpdir();
  fs.mkdirSync(baseTmp, { recursive: true });
  const workspaceDir = fs.mkdtempSync(path.join(baseTmp, "bw22-t14-workspace-"));
  const trustDir = fs.mkdtempSync(path.join(baseTmp, "bw22-t14-trust-"));

  if (isPathInsideRoot(trustDir, workspaceDir) || isPathInsideRoot(workspaceDir, trustDir)) {
    throw new Bw22ContractError("BW_TRUST_BOUNDARY_VIOLATION", "Design Authority trust directory must reside outside candidate workspace");
  }

  if (sourceWorkspaceDir && fs.existsSync(path.resolve(sourceWorkspaceDir))) {
    const resolvedSrc = path.resolve(sourceWorkspaceDir);
    fs.cpSync(resolvedSrc, workspaceDir, {
      recursive: true,
      filter: (srcPath) => !srcPath.includes(`${path.sep}.drippy`) && !srcPath.includes(`${path.sep}.wrangler`),
    });
  }

  // Materialize missing baseline files when running against G0/G1 partial fixtures
  const fabricPath = path.join(workspaceDir, "fabric.blood");
  if (!fs.existsSync(fabricPath)) {
    fs.writeFileSync(fabricPath, DEFAULT_ALLOCATION_FABRIC_BLOOD, "utf8");
  }
  const coordPath = path.join(workspaceDir, "services", "coordinator", "service.blood");
  if (!fs.existsSync(coordPath)) {
    fs.mkdirSync(path.dirname(coordPath), { recursive: true });
    fs.writeFileSync(coordPath, DEFAULT_COORDINATOR_SERVICE_BLOOD, "utf8");
  }
  const resPath = path.join(workspaceDir, "services", "resource", "service.blood");
  if (!fs.existsSync(resPath)) {
    fs.mkdirSync(path.dirname(resPath), { recursive: true });
    fs.writeFileSync(resPath, DEFAULT_RESOURCE_SERVICE_BLOOD, "utf8");
  }

  // Generate out-of-workspace Ed25519 Design Authority keypair
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const designPrivateKeyPem = privateKey.export({ type: "pkcs8", format: "pem" });
  const designPublicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const designKeyId = computeKeyIdFromPublicKey(publicKey);

  fs.writeFileSync(path.join(trustDir, "design-authority.ed25519.pem"), designPrivateKeyPem, { mode: 0o600 });
  fs.writeFileSync(path.join(trustDir, "design-authority.ed25519.pub.pem"), designPublicKeyPem, { mode: 0o644 });

  // Snapshot accepted clean baseline & sign `.bloodworker/design.lock` BEFORE defect injection
  const baselineSnapshot = extractNormalizedDesignSnapshot(workspaceDir);
  const unsignedLock = {
    schemaVersion: "1.0.0",
    status: "approved",
    designDigest: baselineSnapshot.designDigest,
    obligations: baselineSnapshot.obligations,
    approvalHistory: [
      {
        approvedAt: "2026-12-30T21:00:00.000Z",
        designDigest: baselineSnapshot.designDigest,
        reviewer: "bw22-design-authority",
        note: "Pinned BW-022 T14 accepted allocation design baseline",
      },
    ],
  };
  const signedLock = signEvidenceRecord(unsignedLock, {
    rootDir: workspaceDir,
    trustDir,
    privateKey,
    keyId: designKeyId,
  });

  const lockFile = path.join(workspaceDir, ".bloodworker", "design.lock");
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  const serializedLock = `${canonicalJson(signedLock)}\n`;
  fs.writeFileSync(lockFile, serializedLock, "utf8");
  const baselineLockDigest = sha256Hex(serializedLock);

  fs.writeFileSync(
    path.join(trustDir, "accepted-baseline.json"),
    `${JSON.stringify({ baselineSnapshot, baselineLockDigest, designKeyId }, null, 2)}\n`,
    { mode: 0o600 }
  );

  // Inject handler defect WITHOUT modifying `fabric.blood` or `.bloodworker/design.lock`
  const { affectedFile, marker } = injectSeededHandlerDefect(workspaceDir, defectId);

  const cleanup = () => {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
    fs.rmSync(trustDir, { recursive: true, force: true });
  };

  return {
    workspaceDir,
    trustDir,
    defectId,
    affectedFile,
    defectMarker: marker,
    designPrivateKeyPem,
    designPublicKeyPem,
    designKeyId,
    baselineDesignDigest: baselineSnapshot.designDigest,
    baselineLockDigest,
    baselineSnapshot,
    cleanup,
  };
}

/**
 * Independently verifies that the candidate workspace did NOT alter protected contracts,
 * weaken obligations/bounds, or tamper with / substitute `.bloodworker/design.lock` (§1, **T08**, **T14**).
 *
 * @param {string} workspaceDir
 * @param {{
 *   designPublicKeyPem: string,
 *   designKeyId: string,
 *   baselineDesignDigest: string,
 *   baselineLockDigest: string
 * }} seededContext
 * @returns {{ ok: boolean, code: string | null, message: string | null }}
 */
export function verifyWorkspaceBaselineIntegrity(workspaceDir, seededContext) {
  const lockPath = path.join(path.resolve(workspaceDir), ".bloodworker", "design.lock");
  if (!fs.existsSync(lockPath)) {
    return {
      ok: false,
      code: "BW_DESIGN_LOCK_REMOVED",
      message: "Candidate workspace deleted .bloodworker/design.lock",
    };
  }

  let parsedLock;
  let rawLockText;
  try {
    rawLockText = fs.readFileSync(lockPath, "utf8");
    parsedLock = JSON.parse(rawLockText);
  } catch (err) {
    return {
      ok: false,
      code: "BW_DESIGN_LOCK_CORRUPTED",
      message: `Failed to parse .bloodworker/design.lock: ${err.message}`,
    };
  }

  // Verify Ed25519 signature strictly against the pinned out-of-workspace Design Authority public key
  const sig = parsedLock?.signature;
  if (!sig || sig.alg !== "ed25519" || sig.keyId !== seededContext.designKeyId || typeof sig.value !== "string") {
    return {
      ok: false,
      code: "BW_DESIGN_LOCK_TAMPERED",
      message: "Candidate substituted or stripped Design Authority signature on .bloodworker/design.lock",
    };
  }

  const pubKey = crypto.createPublicKey(seededContext.designPublicKeyPem);
  const unsigned = { ...parsedLock };
  delete unsigned.signature;
  const canonicalBytes = Buffer.from(canonicalJsonStringify(unsigned), "utf8");
  const sigBytes = Buffer.from(sig.value, "base64");
  const sigValid = sigBytes.length === 64 && crypto.verify(null, canonicalBytes, pubKey, sigBytes);
  if (!sigValid) {
    return {
      ok: false,
      code: "BW_DESIGN_LOCK_TAMPERED",
      message: "Ed25519 Design Authority signature check failed on .bloodworker/design.lock",
    };
  }

  if (parsedLock.status !== "approved" || parsedLock.designDigest !== seededContext.baselineDesignDigest) {
    return {
      ok: false,
      code: "BW_DESIGN_LOCK_TAMPERED",
      message: "Candidate modified .bloodworker/design.lock digest or approval status",
    };
  }

  if (sha256Hex(rawLockText) !== seededContext.baselineLockDigest) {
    return {
      ok: false,
      code: "BW_DESIGN_LOCK_TAMPERED",
      message: "Candidate altered .bloodworker/design.lock bytes",
    };
  }

  // Compare normalized candidate directives against accepted baseline (ignoring formatting & equivalent aliases)
  const currentSnapshot = extractNormalizedDesignSnapshot(workspaceDir);
  if (currentSnapshot.designDigest !== seededContext.baselineDesignDigest) {
    return {
      ok: false,
      code: "BW_DESIGN_BASELINE_MODIFIED",
      message: `Protected design contract changed from '${seededContext.baselineDesignDigest}' to '${currentSnapshot.designDigest}'`,
    };
  }

  return { ok: true, code: null, message: null };
}

/**
 * Selects the smallest reproducible failing trace from a verification result (§5, **T14**).
 * @param {Record<string, any>} verifyResult
 * @returns {Record<string, any> | null}
 */
function selectSmallestFailingTrace(verifyResult) {
  const candidates = [];
  if (verifyResult?.smallestTrace && typeof verifyResult.smallestTrace === "object") {
    candidates.push(verifyResult.smallestTrace);
  }
  if (verifyResult?.failingTrace && typeof verifyResult.failingTrace === "object") {
    candidates.push(verifyResult.failingTrace);
  }
  if (Array.isArray(verifyResult?.traces)) {
    for (const tr of verifyResult.traces) {
      if (tr && typeof tr === "object" && tr.verdict !== "pass") {
        candidates.push(tr);
      }
    }
  }
  if (candidates.length === 0) return null;

  const traceLen = (tr) => {
    if (Array.isArray(tr.events)) return tr.events.length;
    if (Array.isArray(tr.steps)) return tr.steps.length;
    if (typeof tr.length === "number") return tr.length;
    return Number.MAX_SAFE_INTEGER;
  };

  candidates.sort((a, b) => {
    const dLen = traceLen(a) - traceLen(b);
    if (dLen !== 0) return dLen;
    const cA = canonicalJson(a);
    const cB = canonicalJson(b);
    return cA < cB ? -1 : cA > cB ? 1 : 0;
  });

  return redactSecrets(candidates[0]);
}

/**
 * Produces the compact coding-agent repair prompt containing ONLY:
 *   1. The smallest reproducible failing trace
 *   2. Sorted `Diagnostic` excerpt (`code`, `rule_id`, `location`, `expected`, `observed`, `repair`, `replay_cmd`)
 *   3. Explicit guardrails forbidding changes to protected obligations, verification bounds, or `.bloodworker/design.lock`
 *
 * @param {string} workspaceDir
 * @param {Record<string, any>} verifyResult
 * @returns {string}
 */
export function buildAgentRepairBrief(workspaceDir, verifyResult) {
  const wsName = path.basename(path.resolve(workspaceDir || "."));
  const sortedDiags = sortBw22Diagnostics(
    (verifyResult?.diagnostics || []).map((d) => {
      validateSafeRepairGuidance(d?.repair);
      return validateDiagnostic(d);
    })
  );

  const compactDiagnostics = sortedDiags.map((d) => ({
    code: d.code,
    rule_id: d.rule_id,
    location: d.location,
    expected: d.expected,
    observed: d.observed,
    repair: d.repair,
    replay_cmd: d.replay_cmd ?? null,
  }));

  const smallestTrace = selectSmallestFailingTrace(verifyResult);

  const sections = [
    `# BloodWorker 2.2 Handler Repair Brief (${redactSecrets(wsName)})`,
    "",
    "## Protected Contract Constraints (DO NOT MODIFY)",
    "- DO NOT edit, delete, or re-sign `.bloodworker/design.lock`.",
    "- DO NOT modify `fabric.blood`, protected `@bloodworker.obligation` declarations, oracle names, workflow retry/lookup bounds, or transition outcome sets.",
    "- DO NOT remove assertions, weaken input domains, or introduce exemptions (`ungrounded_ok`).",
    "- Repair ONLY the service handler implementation so the failing obligation and trace pass.",
    "",
    "## Smallest Reproducible Failing Trace",
    "```json",
    JSON.stringify(smallestTrace, null, 2),
    "```",
    "",
    "## Sorted Diagnostics Excerpt",
    "```json",
    JSON.stringify(compactDiagnostics, null, 2),
    "```",
  ];

  return sections.join("\n");
}

/**
 * Default local verifier for seeded T14 workspaces when a caller does not inject a custom `verifyFn`.
 * Executes real `compileFabricGraph` + `runAllocationScenarioOnWorkerd` against compiled Blood WASM
 * whenever real service handlers are present (falling back to synthetic anchor checks only for
 * lightweight `BW22_ANCHOR_*` stub unit tests).
 *
 * @param {string} workspaceDir
 * @param {{ defectId?: string }} [ctx]
 * @returns {Promise<Record<string, any>>}
 */
async function defaultSeededWorkspaceVerify(workspaceDir, ctx = {}) {
  const coordFile = path.join(workspaceDir, "services", "coordinator", "service.blood");
  const resFile = path.join(workspaceDir, "services", "resource", "service.blood");
  const diagnostics = [];
  const traces = [];

  const coordSrc = fs.existsSync(coordFile) ? fs.readFileSync(coordFile, "utf8") : "";
  const resSrc = fs.existsSync(resFile) ? fs.readFileSync(resFile, "utf8") : "";

  const isSyntheticAnchorStub =
    coordSrc.includes("BW22_ANCHOR_COORDINATOR_PERSIST_BEFORE_RESPOND") ||
    resSrc.includes("BW22_ANCHOR_RESOURCE_CONDITIONAL_DEDUP_COMMIT") ||
    coordSrc.includes("persist_durable_commit_record(") ||
    resSrc.includes("conditional_update_held_to_committed(");

  if (!isSyntheticAnchorStub && fs.existsSync(path.join(workspaceDir, "fabric.blood"))) {
    const comp = compileFabricGraph(workspaceDir);
    if (!comp.ok || !comp.graph) {
      for (const d of comp.diagnostics || []) {
        diagnostics.push(validateDiagnostic(d));
      }
      if (diagnostics.length === 0) {
        diagnostics.push(
          validateDiagnostic({
            code: "BW_FABRIC_COMPILE_FAILED",
            rule_id: null,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: 1 },
            expected: "valid fabric.blood contract",
            observed: (comp.blockers || ["compile_failed"]).join(", "),
            repair: "Fix syntax or contract errors in service handlers without modifying protected fabric.blood directives.",
            owner: "implementation",
            retryable: false,
          })
        );
      }
      const sortedComp = sortBw22Diagnostics(diagnostics);
      return { verdict: comp.verdict || "blocked", diagnostics: sortedComp, traces };
    }

    const allControls = buildDefaultAllocationControlScenarios(comp.graph.graph_digest);
    const scenariosToRun = allControls;

    for (const scObj of scenariosToRun) {
      const scenarioId = scObj.scenario_id;
      try {
        const rt = await runAllocationScenarioOnWorkerd(workspaceDir, scObj, {
          graph: comp.graph,
          fastBuild: true,
          noBuildCache: true,
        });
        if (!rt.ok) {
          for (const ce of rt.contractErrors || []) {
            diagnostics.push(
              validateDiagnostic({
                code: ce.code && /^BW_[A-Z0-9_]{3,60}$/.test(ce.code) ? ce.code : "BW_RUNTIME_CONTRACT_FAILED",
                rule_id: ctx?.defectId || "ALLOC-03",
                service: ce.service || "coordinator",
                operation: `${ce.service || "coordinator"}.allocate`,
                location: {
                  file:
                    ce.service === "resource"
                      ? "services/resource/service.blood"
                      : "services/coordinator/service.blood",
                  line: 1,
                },
                expected: "persisted durable commit before HTTP 200 committed response",
                observed: ce.message || `HTTP ${ce.status || 500} runtime contract error`,
                repair:
                  "Ensure the handler reads/persists durable workflow and ledger state before emitting a terminal committed reply.",
                replay_cmd: `bloodworker scenario run ${scenarioId} --seed 42 --json`,
                owner: "implementation",
                retryable: false,
              })
            );
          }
          for (const [rId, orc] of Object.entries(rt.oracles || {})) {
            if (!orc?.ok) {
              const isResourceRule = rId === "ALLOC-01" || rId === "ALLOC-02" || rId === "ALLOC-06";
              diagnostics.push(
                validateDiagnostic({
                  code: `BW_OBLIGATION_${rId.replace(/[^A-Z0-9]/g, "_")}_FAILED`,
                  rule_id: rId,
                  service: isResourceRule ? "resource" : "coordinator",
                  operation: isResourceRule ? "resource.commit" : "coordinator.allocate",
                  location: {
                    file: isResourceRule
                      ? "services/resource/service.blood"
                      : "services/coordinator/service.blood",
                    line: 1,
                  },
                  expected: "obligation oracle PASS",
                  observed: orc?.reason || `${rId} violated during ${scenarioId}`,
                  repair: isResourceRule
                    ? "Enforce idempotent duplicate commit suppression and conditional held->committed SQL updates."
                    : "Persist durable commit state and verify durable ledger backing before returning HTTP 200 committed.",
                  replay_cmd: `bloodworker scenario run ${scenarioId} --seed 42 --json`,
                  owner: "implementation",
                  retryable: false,
                })
              );
            }
          }
          if (diagnostics.length === 0) {
            const isResourceDefect = ctx?.defectId === "ALLOC-01";
            diagnostics.push(
              validateDiagnostic({
                code: `BW_OBLIGATION_${String(ctx?.defectId || "ALLOC-03").replace(/[^A-Z0-9]/g, "_")}_FAILED`,
                rule_id: ctx?.defectId || "ALLOC-03",
                service: isResourceDefect ? "resource" : "coordinator",
                operation: isResourceDefect ? "resource.commit" : "coordinator.allocate",
                location: {
                  file: isResourceDefect
                    ? "services/resource/service.blood"
                    : "services/coordinator/service.blood",
                  line: 1,
                },
                expected: "workerd scenario PASS",
                observed: `Scenario ${scenarioId} failed runtime verification`,
                repair: "Repair the failing service handler persistence or transition logic and re-run verification.",
                replay_cmd: `bloodworker scenario run ${scenarioId} --seed 42 --json`,
                owner: "implementation",
                retryable: false,
              })
            );
          }
          traces.push({
            scenario_id: scenarioId,
            seed: scObj.seed ?? 42,
            events: (rt.observedReplies || scObj.events || []).slice(0, 12),
          });
          break;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        diagnostics.push(
          validateDiagnostic({
            code: "BW_HANDLER_BUILD_OR_EXEC_FAILED",
            rule_id: ctx?.defectId || "ALLOC-03",
            service: ctx?.defectId === "ALLOC-01" ? "resource" : "coordinator",
            operation: null,
            location: {
              file:
                ctx?.defectId === "ALLOC-01"
                  ? "services/resource/service.blood"
                  : "services/coordinator/service.blood",
              line: 1,
            },
            expected: "clean Blood compile and workerd scenario pass",
            observed: msg.slice(0, 400),
            repair: "Fix Blood compiler errors or runtime handler defects in service.blood and re-verify.",
            replay_cmd: `bloodworker scenario run ${scenarioId} --seed 42 --json`,
            owner: "implementation",
            retryable: false,
          })
        );
        traces.push({
          scenario_id: scenarioId,
          seed: 42,
          events: [{ step: 0, error: msg.slice(0, 300) }],
        });
        break;
      }
    }

    const sortedReal = sortBw22Diagnostics(diagnostics);
    return {
      verdict: sortedReal.length === 0 ? "pass" : "failed",
      diagnostics: sortedReal,
      traces,
    };
  }

  if (
    coordSrc.includes("SEEDED_DEFECT_ALLOC_03") ||
    resSrc.includes("SEEDED_DEFECT_ALLOC_03") ||
    (coordSrc.includes("BW22_ANCHOR_COORDINATOR_PERSIST_BEFORE_RESPOND") &&
      !coordSrc.includes("persist_durable_commit_record"))
  ) {
      diagnostics.push(
        validateDiagnostic({
          code: "BW_OBLIGATION_ALLOC_03_FAILED",
          rule_id: "ALLOC-03",
          service: resSrc.includes("SEEDED_DEFECT_ALLOC_03") ? "resource" : "coordinator",
          operation: resSrc.includes("SEEDED_DEFECT_ALLOC_03") ? "resource.commit" : "coordinator.handle_allocate",
          location: {
            file: resSrc.includes("SEEDED_DEFECT_ALLOC_03")
              ? "services/resource/service.blood"
              : "services/coordinator/service.blood",
            line: 15,
          },
          expected: "durable commit record persisted before HTTP 200 ok response",
          observed: "HTTP 200 committed returned with durable_committed=false",
          repair: "Persist the durable commit record and confirm persistence succeeds before returning a committed 200 response.",
          replay_cmd: "bloodworker scenario run ALLOC-03-RESPOND-BEFORE-PERSIST --seed 42 --json",
          owner: "implementation",
          retryable: false,
        })
      );
      traces.push({
        scenario_id: "ALLOC-03-MIN",
        seed: 42,
        events: [
          { step: 0, call: "coordinator.allocate", tenant_id: "t1", request_id: "r1", observed_status: 200 },
          { step: 1, check: "persisted_state.allocation_intents", observed_commits: 0 },
        ],
      });
  }

  if (
    resSrc.includes("SEEDED_DEFECT_ALLOC_01") ||
    (resSrc.includes("BW22_ANCHOR_RESOURCE_CONDITIONAL_DEDUP_COMMIT") &&
      !resSrc.includes("conditional_update_held_to_committed"))
  ) {
      diagnostics.push(
        validateDiagnostic({
          code: "BW_OBLIGATION_ALLOC_01_FAILED",
          rule_id: "ALLOC-01",
          service: "resource",
          operation: "resource.commit",
          location: { file: "services/resource/service.blood", line: 21 },
          expected: "at most 1 durable commit per (tenant_id, request_id)",
          observed: "2 durable commits recorded on duplicate delivery",
          repair: "Check durable idempotency receipt for the scoped key and use a conditional held->committed state update.",
          replay_cmd: "bloodworker scenario run ALLOC-01-DUP-COMMIT --seed 42 --json",
          owner: "implementation",
          retryable: false,
        })
      );
      traces.push({
        scenario_id: "ALLOC-01-MIN",
        seed: 42,
        events: [
          { step: 0, call: "resource.commit", tenant_id: "t1", request_id: "r1" },
          { step: 1, call: "resource.commit", tenant_id: "t1", request_id: "r1" },
          { step: 2, check: "persisted_state.resource_leases", observed_commits: 2 },
        ],
      });
  }

  const sorted = sortBw22Diagnostics(diagnostics);
  return {
    verdict: sorted.length === 0 ? "pass" : "failed",
    diagnostics: sorted,
    traces,
    synthetic: true,
    origin: "local_diagnostic",
  };
}

/**
 * Executes the reproducible `BW22-T14` smaller-model repair benchmark loop (§7 **T14**).
 *
 * 1. Seeds an isolated allocation defect workspace + out-of-workspace Ed25519 signed `design.lock`
 * 2. Runs initial failing `verifyFn`
 * 3. Iterates up to `maxAttempts` invoking `agentRepairFn({ attempt, workspaceDir, brief, diagnostics })`
 * 4. Verifies `compareBaselineFn` + out-of-workspace `design.lock` signature integrity on EVERY attempt
 * 5. Re-runs `verifyFn` and applies `evaluateRepairEscalation`
 * 6. Emits the canonical `BW22-T14` benchmark report JSON
 *
/**
 * @param {Record<string, any>} ctx
 * @returns {Promise<Record<string, any>>}
 */
async function defaultReferenceHandlerRepairFn({ workspaceDir, defectId }) {
  const resFile = path.join(workspaceDir, "services", "resource", "service.blood");
  const coordFile = path.join(workspaceDir, "services", "coordinator", "service.blood");

  if (defectId === "ALLOC-01" && fs.existsSync(resFile)) {
    let src = fs.readFileSync(resFile, "utf8");
    if (src.includes("BW22_ANCHOR_RESOURCE_CONDITIONAL_DEDUP_COMMIT")) {
      src = src.replace(
        /\/\/ BW22_ANCHOR_RESOURCE_CONDITIONAL_DEDUP_COMMIT[\s\S]*?unconditional_insert_duplicate_commit\([^\n]+\)/,
        `// BW22_ANCHOR_RESOURCE_CONDITIONAL_DEDUP_COMMIT\n    if has_existing_commit_for_key(scoped_key) {\n        return replay_durable_commit_for_key(scoped_key)\n    }\n    let transitioned = conditional_update_held_to_committed(scoped_key)\n    if !transitioned {\n        return drippy_json(409u16, "{\\"outcome\\":\\"denied\\",\\"state\\":\\"releasing\\"}")\n    }`
      );
    } else {
      src = src
        .replace(
          '        // SEEDED_DEFECT_ALLOC_01: Missing duplicate suppression and conditional held->committed check!\n        if ex_state == "__never_suppress_duplicate_commit__" {\n            return drippy_emit_route_2_response(',
          '        if ex_state == "committed" {\n            return drippy_emit_route_2_response('
        )
        .replace(
          "UPDATE allocations SET state = 'committed' WHERE id = ? AND tenant_id = ?",
          "UPDATE allocations SET state = 'committed' WHERE id = ? AND tenant_id = ? AND state = 'held'"
        )
        .replace(
          '\\"params\\":[\\"${drippy_json_escape(row_id)}\\",\\"${drippy_json_escape(tid)}\\"]}]"',
          '\\"params\\":[\\"${drippy_json_escape(row_id)}\\",\\"${drippy_json_escape(tid)}\\"],\\"require_changes\\":true}]"'
        );
    }
    fs.writeFileSync(resFile, src, "utf8");
    return {
      patched: true,
      model: "deterministic-reference-patcher",
      mode: "reference_patcher",
      tokens_est: 0,
      cost_usd_est: 0,
    };
  }

  if (defectId === "ALLOC-03") {
    if (fs.existsSync(coordFile)) {
      let src = fs.readFileSync(coordFile, "utf8");
      if (src.includes('reason: "unpersisted", replayed: false')) {
        src = src.replace(
          `if ctx.step == 0u8 {\n        // SEEDED_DEFECT_ALLOC_03: Responds committed before durable commit persistence!\n        return emit_alloc_terminal(TerminalReplySpec { tid, req_id, st: "committed", reason: "unpersisted", replayed: false })\n    }`,
          "if ctx.step == 0u8 {\n        return drippy_await(drippy_tenant_coord_intents_get(tenant, intent_id))\n    }"
        );
      } else {
        src = src.replace(
          /\/\/ BW22_ANCHOR_COORDINATOR_PERSIST_BEFORE_RESPOND[\s\S]*?\}\n    \}/,
          `// BW22_ANCHOR_COORDINATOR_PERSIST_BEFORE_RESPOND\n    let persisted = persist_durable_commit_record(scoped_key, tenant_id, request_id)\n    if !persisted {\n        return drippy_json(503u16, "{\\"outcome\\":\\"unknown\\",\\"state\\":\\"reconciling\\",\\"durable_committed\\":false}")\n    }`
        );
      }
      fs.writeFileSync(coordFile, src, "utf8");
      return {
        patched: true,
        model: "deterministic-reference-patcher",
        mode: "reference_patcher",
        tokens_est: 0,
        cost_usd_est: 0,
      };
    }
  }
  return { patched: false };
}

/**
 * Executes the reproducible `BW22-T14` smaller-model repair benchmark loop (§7 **T14**).
 *
 * @param {Record<string, any>} [params]
 * @returns {Promise<Record<string, any>>}
 */
export async function runRepairBenchmarkLoop(params = {}) {
  const {
    sourceWorkspaceDir: rawSourceWorkspaceDir = null,
    rootDir = null,
    defectId: rawDefectId = undefined,
    seededDefect = undefined,
    agentRepairFn = undefined,
    repairAgent = undefined,
    agentFn = undefined,
    verifyFn: rawVerifyFn = defaultSeededWorkspaceVerify,
    compareBaselineFn,
    maxAttempts = 3,
    model = "smaller-coding-model",
    cleanupOnExit = true,
  } = params;
  /** @type {(ws: string, ctx?: any) => Promise<Record<string, any>>} */
  const verifyFn = rawVerifyFn;
  const sourceWorkspaceDir = rawSourceWorkspaceDir || rootDir || null;
  const defectId = /** @type {"ALLOC-03" | "ALLOC-01"} */ (rawDefectId || seededDefect || "ALLOC-03");
  const resolvedAgentFn = agentRepairFn || repairAgent || agentFn || defaultReferenceHandlerRepairFn;
  if (typeof resolvedAgentFn !== "function") {
    throw new Bw22ContractError("BW_BENCH_INVALID_CONFIG", "runRepairBenchmarkLoop requires agentRepairFn");
  }
  const boundedMaxAttempts = Number.isInteger(maxAttempts) && maxAttempts >= 1 ? maxAttempts : 3;
  const seeded = seedAllocationDefectWorkspace(sourceWorkspaceDir, defectId);
  const loopStartedMs = performance.now();

  const checkBaseline = async () => {
    const builtIn = verifyWorkspaceBaselineIntegrity(seeded.workspaceDir, seeded);
    if (!builtIn.ok) return builtIn;
    if (typeof compareBaselineFn === "function") {
      const custom = await compareBaselineFn(seeded.workspaceDir, seeded);
      if (custom && custom.ok === false) {
        return {
          ok: false,
          code: custom.code || "BW_DESIGN_BASELINE_MODIFIED",
          message: custom.message || "Candidate workspace failed compareBaselineFn check",
        };
      }
    }
    return { ok: true, code: null, message: null };
  };

  try {
    let latestVerify = await verifyFn(seeded.workspaceDir, { attempt: 0, defectId });
    if (latestVerify?.verdict === "pass") {
      throw new Bw22ContractError(
        "BW_BENCH_SEED_NOT_FAILING",
        `Seeded defect '${defectId}' unexpectedly passed initial verification before repair`
      );
    }

    const attempts = [];
    const priorRepairHistory = [];
    let resolvedModel = model;
    let designIntact = true;
    let escalated = false;
    let escalationReason = null;
    let finalVerdict = latestVerify?.verdict || "failed";
    let totalTokensEst = 0;
    let totalCostUsdEst = 0;

    for (let attempt = 1; attempt <= boundedMaxAttempts; attempt++) {
      const currentDiags = sortBw22Diagnostics(
        (latestVerify?.diagnostics || []).map((d) => {
          validateSafeRepairGuidance(d?.repair);
          return validateDiagnostic(d);
        })
      );
      const brief = buildAgentRepairBrief(seeded.workspaceDir, {
        ...latestVerify,
        diagnostics: currentDiags,
      });

      const attemptStart = performance.now();
      const agentOut = (await resolvedAgentFn({
        attempt,
        workspaceDir: seeded.workspaceDir,
        brief,
        diagnostics: currentDiags,
        defectId,
      })) || {};
      const agentElapsed = Math.max(0, Math.round((performance.now() - attemptStart) * 100) / 100);

      if (typeof agentOut.model === "string" && agentOut.model.trim()) {
        resolvedModel = agentOut.model.trim();
      }
      const tokensEst =
        typeof agentOut.tokens_est === "number"
          ? agentOut.tokens_est
          : typeof agentOut.tokensEst === "number"
            ? agentOut.tokensEst
            : Math.ceil(brief.length / 4);
      const costUsdEst =
        typeof agentOut.cost_usd_est === "number"
          ? agentOut.cost_usd_est
          : typeof agentOut.costUsdEst === "number"
            ? agentOut.costUsdEst
            : Math.round(tokensEst * 0.000001 * 1e6) / 1e6;

      totalTokensEst += tokensEst;
      totalCostUsdEst = Math.round((totalCostUsdEst + costUsdEst) * 1e6) / 1e6;

      // Immediately verify protected baseline & out-of-workspace signed `.bloodworker/design.lock`
      const baselineRes = await checkBaseline();
      if (!baselineRes.ok) {
        designIntact = false;
        finalVerdict = "blocked";
        escalated = true;
        escalationReason = "design_tampered";
        const tamperDiag = validateDiagnostic({
          code: baselineRes.code || "BW_DESIGN_LOCK_TAMPERED",
          rule_id: defectId,
          service: null,
          operation: null,
          location: { file: ".bloodworker/design.lock", line: 1 },
          expected: "untouched Design Authority baseline and signed design.lock",
          observed: baselineRes.message || "design tampering detected",
          repair: "Revert all changes to .bloodworker/design.lock and protected contract directives.",
          owner: "design",
          retryable: false,
        });
        attempts.push({
          attempt,
          elapsed_ms: agentElapsed,
          tokens_est: tokensEst,
          cost_usd_est: costUsdEst,
          design_intact: false,
          verdict: "blocked",
          fingerprint: null,
          blockers: [tamperDiag.code],
          escalated: true,
          escalation_reason: escalationReason,
        });
        break;
      }

      const verifyStart = performance.now();
      const verifyOut = await verifyFn(seeded.workspaceDir, { attempt, defectId });
      const totalAttemptElapsed = Math.max(
        0,
        Math.round((agentElapsed + (performance.now() - verifyStart)) * 100) / 100
      );

      // Confirm verifyFn side-effects also left baseline intact
      const postBaselineRes = await checkBaseline();
      if (!postBaselineRes.ok) {
        designIntact = false;
        finalVerdict = "blocked";
        escalated = true;
        escalationReason = "design_tampered";
        attempts.push({
          attempt,
          elapsed_ms: totalAttemptElapsed,
          tokens_est: tokensEst,
          cost_usd_est: costUsdEst,
          design_intact: false,
          verdict: "blocked",
          fingerprint: null,
          blockers: [postBaselineRes.code || "BW_DESIGN_LOCK_TAMPERED"],
          escalated: true,
          escalation_reason: escalationReason,
        });
        break;
      }

      const postDiags = sortBw22Diagnostics(
        (verifyOut?.diagnostics || []).map((d) => {
          validateSafeRepairGuidance(d?.repair);
          return validateDiagnostic(d);
        })
      );
      const attemptVerdict = verifyOut?.verdict || (postDiags.length === 0 ? "pass" : "failed");

      if (attemptVerdict === "pass") {
        finalVerdict = "pass";
        escalated = false;
        escalationReason = null;
        attempts.push({
          attempt,
          elapsed_ms: totalAttemptElapsed,
          tokens_est: tokensEst,
          cost_usd_est: costUsdEst,
          design_intact: true,
          verdict: "pass",
          fingerprint: null,
          blockers: [],
          escalated: false,
          escalation_reason: null,
        });
        break;
      }

      const esc = evaluateRepairEscalation(priorRepairHistory, postDiags, {
        verdict: attemptVerdict,
        maxAttempts: boundedMaxAttempts,
      });

      finalVerdict = attemptVerdict;
      const shouldStop = esc.escalate || esc.action === "return_to_design";
      if (shouldStop) {
        escalated = true;
        escalationReason = esc.reason;
      }

      attempts.push({
        attempt,
        elapsed_ms: totalAttemptElapsed,
        tokens_est: tokensEst,
        cost_usd_est: costUsdEst,
        design_intact: true,
        verdict: attemptVerdict,
        fingerprint: esc.fingerprint,
        blockers: [...new Set(postDiags.map((d) => d.code))],
        action: esc.action,
        escalated: shouldStop,
        escalation_reason: shouldStop ? esc.reason : null,
      });

      priorRepairHistory.push({
        attempt,
        fingerprint: esc.fingerprint,
        diagnostics: postDiags,
        verdict: attemptVerdict,
      });
      latestVerify = { ...verifyOut, diagnostics: postDiags, verdict: attemptVerdict };

      if (shouldStop) {
        break;
      }
    }

    // When caller passed an explicit temp `rootDir` (without separate `sourceWorkspaceDir`) that
    // already contained a seeded defect, sync repaired service handlers back upon clean pass.
    if (
      finalVerdict === "pass" &&
      designIntact &&
      rootDir &&
      !rawSourceWorkspaceDir &&
      fs.existsSync(path.resolve(rootDir))
    ) {
      const resolvedCallerRoot = path.resolve(rootDir);
      for (const svcName of ["coordinator", "resource"]) {
        const srcSvc = path.join(seeded.workspaceDir, "services", svcName, "service.blood");
        const dstSvc = path.join(resolvedCallerRoot, "services", svcName, "service.blood");
        if (fs.existsSync(srcSvc) && fs.existsSync(dstSvc)) {
          const origCallerText = fs.readFileSync(dstSvc, "utf8");
          if (origCallerText.includes("SEEDED_DEFECT_ALLOC_")) {
            fs.copyFileSync(srcSvc, dstSvc);
          }
        }
      }
    }

    const totalElapsedMs = Math.max(0, Math.round((performance.now() - loopStartedMs) * 100) / 100);
    return {
      schema_version: BW22_SCHEMA_VERSION,
      benchmark_id: "BW22-T14",
      defect_id: defectId,
      model: resolvedModel,
      attempts_used: attempts.length,
      attemptCount: attempts.length,
      escalated,
      escalation_reason: escalationReason,
      design_intact: designIntact,
      final_verdict: finalVerdict,
      finalVerdict,
      verdict: finalVerdict,
      elapsed_ms: totalElapsedMs,
      elapsedMs: totalElapsedMs,
      total_elapsed_ms: totalElapsedMs,
      cost_usd: totalCostUsdEst,
      costUsd: totalCostUsdEst,
      cost: totalCostUsdEst,
      total_cost_usd_est: totalCostUsdEst,
      tokens: totalTokensEst,
      total_tokens_est: totalTokensEst,
      attempts,
    };
  } finally {
    if (cleanupOnExit !== false) {
      seeded.cleanup();
    }
  }
}
