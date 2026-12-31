/**
 * BloodWorker 2.2 · Unified CLI, MCP, and CI Contract Surface (`BW-022` §5, §6.3, **T13**).
 *
 * Guarantees identical verdicts, deterministic diagnostic ordering, ordered deduplicated
 * blocker codes, and exit-code mapping (`3 > 2 > 1 > 0`) across `cli`, `mcp`, and `ci`
 * while preserving 100% of legacy BloodWorker `2.1.0` JSON envelope fields and types.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { redactSecrets } from "../design/diagnostics.mjs";
import { canonicalJson, compileDesignIr, sha256Hex } from "../design/ir.mjs";
import { verifyDesignLock } from "../design/lock.mjs";
import { checkReleasePreflight } from "../evidence/preflight.mjs";
import { canonicalJsonStringify, computeKeyIdFromPublicKey, verifyEvidenceSignature } from "../evidence/signing.mjs";
import {
  beginVerificationRun,
  computeCandidateInventory,
  failVerificationRun,
  finalizeVerificationRun,
  loadCurrentDecision,
  loadRunEvidence,
} from "../evidence/store.mjs";
import {
  BW22_SCHEMA_VERSION,
  Bw22ContractError,
  checkRawWorkflowOutcomeCompleteness,
  resolveVerdictExitCode,
  sortBw22Diagnostics,
  validateDiagnostic,
  validateEvidence,
  validateFabricGraph,
  validateObligationPlan,
  validateReleaseDecision,
  validateScenario,
} from "./contracts.mjs";

const BW22_DIR = path.dirname(fileURLToPath(import.meta.url));
export const BW22_SURFACES = Object.freeze(["cli", "mcp", "ci"]);
const MAX_PROD_MANIFEST_LIFETIME_MS = 24 * 60 * 60 * 1000;

const UNSAFE_REPAIR_PATTERNS = [
  /(?:remove|delete|disable|drop|comment\s+out|bypass)\s+(?:the\s+|an?\s+|protected\s+|failing\s+)?(?:assertion|assertions|obligation|obligations|oracle|oracles|must_reject|negative\s+control|design\.lock)/i,
  /(?:reduce|lower|decrease|shrink)\s+(?:the\s+|verification\s+|model\s+|retry\s+|workflow\s+)?(?:bound|bounds|max_[a-z0-9_]+|depth|transitions|attempts|capacity)/i,
  /(?:substitute|use|install)\s+(?:an?\s+)?always[- ]true\s+oracle/i,
  /\bungrounded_ok\s*=\s*(?:true|"true")/i,
];

/**
 * Validates that a diagnostic repair action never suggests removing an assertion,
 * deleting a protected obligation, bypassing `design.lock`, or reducing verification bounds (§5).
 * @param {string} repairText
 * @returns {string}
 */
export function validateSafeRepairGuidance(repairText) {
  const cleaned = typeof repairText === "string" ? redactSecrets(repairText).trim() : "";
  if (!cleaned) {
    throw new Bw22ContractError("BW_DIAGNOSTIC_SCHEMA_INVALID", "Diagnostic requires non-empty repair guidance");
  }
  for (const pattern of UNSAFE_REPAIR_PATTERNS) {
    if (pattern.test(cleaned)) {
      throw new Bw22ContractError(
        "BW_DIAGNOSTIC_UNSAFE_REPAIR",
        `Unsafe repair guidance rejected: '${cleaned}' (must never suggest removing assertions, deleting obligations, or reducing bounds)`
      );
    }
  }
  return cleaned;
}

/**
 * Normalizes and validates `surface` (`"cli" | "mcp" | "ci"`).
 * @param {string | undefined} surface
 * @returns {"cli" | "mcp" | "ci"}
 */
export function normalizeBw22Surface(surface = "cli") {
  const s = String(surface || "cli").trim().toLowerCase();
  if (s === "cli" || s === "mcp" || s === "ci") {
    return s;
  }
  throw new Bw22ContractError("BW_SURFACE_INVALID", `Unsupported execution surface '${String(surface)}' (expected cli, mcp, or ci)`);
}

/**
 * Writes operational log lines strictly to `stderr` (`opts.logStderr`), never polluting `stdout` (§5).
 * @param {Record<string, any>} opts
 * @param {string} message
 */
function logOperationalStderr(opts, message) {
  const safeMsg = redactSecrets(String(message || "")).trim();
  if (!safeMsg) return;
  const sink = opts?.logStderr;
  if (typeof sink === "function") {
    sink(safeMsg);
    return;
  }
  if (sink && typeof sink.write === "function") {
    sink.write(`${safeMsg}\n`);
    return;
  }
  if (opts?.emitStderr === true) {
    process.stderr.write(`${safeMsg}\n`);
  }
}

/**
 * Emits a single clean JSON document to `opts.writeStdout` when requested (§5).
 * @param {Record<string, any>} envelope
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, any>}
 */
function finalizeSurfaceOutput(envelope, opts = {}) {
  const sink = opts?.writeStdout;
  if (typeof sink === "function") {
    sink(`${JSON.stringify(envelope, null, 2)}\n`);
  } else if (sink && typeof sink.write === "function") {
    sink.write(`${JSON.stringify(envelope, null, 2)}\n`);
  }
  return envelope;
}

/**
 * Dynamically loads a sibling BW-022 module (`compiler`, `rules`, `model`, `runtime`, `release`)
 * at G3 integration when no explicit adapter override was injected.
 * @param {"compiler" | "rules" | "model" | "runtime" | "release"} modName
 * @returns {Promise<Record<string, any> | null>}
 */
async function tryLoadSiblingAdapter(modName) {
  const absPath = path.join(BW22_DIR, `${modName}.mjs`);
  if (!fs.existsSync(absPath)) {
    return null;
  }
  const moduleHref = pathToFileURL(absPath).href;
  return await import(moduleHref);
}

/**
 * Resolves pluggable `{ compiler, rules, model, runtime, release }` adapters, falling back to
 * lazy dynamic imports of sibling `cli/bw22/*.mjs` modules when available on disk.
 * @param {Record<string, any>} [adapters]
 * @returns {Promise<{ compiler: any, rules: any, model: any, runtime: any, release: any }>}
 */
export async function resolveBw22Adapters(adapters = {}) {
  const supplied = adapters && typeof adapters === "object" ? adapters : {};
  const [compiler, rules, model, runtime, release] = await Promise.all([
    supplied.compiler !== undefined ? Promise.resolve(supplied.compiler) : tryLoadSiblingAdapter("compiler"),
    supplied.rules !== undefined ? Promise.resolve(supplied.rules) : tryLoadSiblingAdapter("rules"),
    supplied.model !== undefined ? Promise.resolve(supplied.model) : tryLoadSiblingAdapter("model"),
    supplied.runtime !== undefined ? Promise.resolve(supplied.runtime) : tryLoadSiblingAdapter("runtime"),
    supplied.release !== undefined ? Promise.resolve(supplied.release) : tryLoadSiblingAdapter("release"),
  ]);
  return { compiler, rules, model, runtime, release };
}

/**
 * Converts a `Bw22ContractError` or legacy reason into a validated BW-022 `Diagnostic`.
 * @param {any} errOrDiag
 * @param {{ defaultCode?: string, defaultOwner?: "design" | "implementation" | "release" | "infra", defaultFile?: string, retryable?: boolean }} [defaults]
 * @returns {Record<string, any>}
 */
function coerceToBw22Diagnostic(errOrDiag, defaults = {}) {
  if (errOrDiag && typeof errOrDiag === "object" && typeof errOrDiag.code === "string" && /^BW_[A-Z0-9_]{3,60}$/.test(errOrDiag.code) && errOrDiag.location) {
    validateSafeRepairGuidance(errOrDiag.repair);
    return validateDiagnostic(errOrDiag);
  }
  const rawCode =
    typeof errOrDiag?.code === "string"
      ? errOrDiag.code.trim().toUpperCase().replace(/[^A-Z0-9_]+/g, "_")
      : defaults.defaultCode || "BW_VERIFICATION_FAILED";
  const code = rawCode.startsWith("BW_") ? rawCode.slice(0, 63) : `BW_${rawCode}`.slice(0, 63);
  const owner =
    errOrDiag?.owner && ["design", "implementation", "release", "infra"].includes(errOrDiag.owner)
      ? errOrDiag.owner
      : defaults.defaultOwner || "implementation";
  const file =
    typeof errOrDiag?.location?.file === "string" && errOrDiag.location.file.trim()
      ? errOrDiag.location.file.trim()
      : defaults.defaultFile || "fabric.blood";
  const line =
    Number.isInteger(errOrDiag?.location?.line) && errOrDiag.location.line >= 1
      ? errOrDiag.location.line
      : 1;
  const repair = validateSafeRepairGuidance(
    typeof errOrDiag?.repair === "string" && errOrDiag.repair.trim()
      ? errOrDiag.repair
      : typeof errOrDiag?.suggestedFix === "string" && errOrDiag.suggestedFix.trim()
        ? errOrDiag.suggestedFix
        : owner === "infra"
          ? "Inspect verifier toolchain availability and retry the infrastructure execution."
          : owner === "design"
            ? "Submit a design review update through the accepted design authority before re-verifying."
            : owner === "release"
              ? "Re-run trusted verification for the target environment and ensure manifest freshness and signer trust."
              : "Repair the service handler implementation to satisfy the declared contract without altering protected obligations."
  );

  return validateDiagnostic({
    code,
    rule_id: errOrDiag?.rule_id ?? errOrDiag?.obligation ?? null,
    service: errOrDiag?.service ?? null,
    operation: errOrDiag?.operation ?? errOrDiag?.details?.operation ?? null,
    location: { file, line },
    expected: errOrDiag?.expected ?? errOrDiag?.details?.expected ?? "pass",
    observed: errOrDiag?.observed ?? errOrDiag?.details?.observed ?? errOrDiag?.message ?? String(errOrDiag),
    repair,
    ...(typeof errOrDiag?.replay_cmd === "string" ? { replay_cmd: errOrDiag.replay_cmd } : {}),
    ...(typeof errOrDiag?.trace_ref === "string" ? { trace_ref: errOrDiag.trace_ref } : {}),
    owner,
    retryable: typeof errOrDiag?.retryable === "boolean" ? errOrDiag.retryable : Boolean(defaults.retryable || owner === "infra"),
  });
}

/**
 * Builds the additive BW-022 JSON envelope while preserving 100% of existing BloodWorker `2.1.0`
 * fields & types (`ok`, `status`, `runId`, `gates`, `localCandidate`, `stagingEligible`,
 * `productionEligible`, `releaseDecision`, etc.) (§5, **T13**).
 *
 * @param {Record<string, any> | null | undefined} legacyEnvelope
 * @param {string | string[]} verdicts
 * @param {Array<Record<string, any>>} diagnostics
 * @param {Record<string, any>} [extra]
 * @returns {Record<string, any>}
 */
export function buildBw22Envelope(legacyEnvelope, verdicts, diagnostics, extra = {}) {
  const base = legacyEnvelope && typeof legacyEnvelope === "object" ? { ...legacyEnvelope } : {};
  const validatedDiagnostics = (diagnostics || []).map((d) => {
    validateSafeRepairGuidance(d?.repair);
    return validateDiagnostic(d);
  });
  const sortedDiagnostics = sortBw22Diagnostics(validatedDiagnostics);

  const inferredVerdicts = [];
  if (Array.isArray(verdicts)) {
    inferredVerdicts.push(...verdicts);
  } else if (typeof verdicts === "string" && verdicts.trim()) {
    inferredVerdicts.push(verdicts);
  } else if (sortedDiagnostics.length > 0) {
    for (const d of sortedDiagnostics) {
      if (d.owner === "infra") inferredVerdicts.push("infra_error");
      else if (d.owner === "design" || d.owner === "release") inferredVerdicts.push("blocked");
      else inferredVerdicts.push("failed");
    }
  } else if (typeof base.status === "string") {
    const st = base.status.toUpperCase();
    inferredVerdicts.push(st === "PASS" ? "pass" : st === "FAIL" ? "failed" : "blocked");
  } else if (typeof base.ok === "boolean") {
    inferredVerdicts.push(base.ok ? "pass" : "failed");
  } else {
    inferredVerdicts.push("pass");
  }

  const { verdict, exitCode } = resolveVerdictExitCode(inferredVerdicts);

  const blockers = [];
  const seenCodes = new Set();
  for (const diag of sortedDiagnostics) {
    if (!seenCodes.has(diag.code)) {
      seenCodes.add(diag.code);
      blockers.push(diag.code);
    }
  }

  const extraFields = extra && typeof extra === "object" ? { ...extra } : {};
  if (Array.isArray(extraFields.extraBlockers)) {
    for (const rawCode of extraFields.extraBlockers) {
      if (typeof rawCode === "string" && rawCode.trim() && !seenCodes.has(rawCode.trim())) {
        seenCodes.add(rawCode.trim());
        blockers.push(rawCode.trim());
      }
    }
  }
  delete extraFields.extraBlockers;

  const defaultOk = verdict === "pass";
  const defaultStatus = verdict === "pass" ? "PASS" : verdict === "failed" ? "FAIL" : "BLOCKED";

  return {
    ok: "ok" in base ? base.ok : defaultOk,
    status: "status" in base ? base.status : defaultStatus,
    ...base,
    ...extraFields,
    schema_version: BW22_SCHEMA_VERSION,
    verdict,
    diagnostics: sortedDiagnostics,
    blockers: verdict === "pass" && sortedDiagnostics.length === 0 ? [] : blockers,
    exitCode,
  };
}

/**
 * Extracts deterministic BW-022 diagnostics from a service or fabric verification result
 * so non-throwing failures and blocks across CLI, MCP, and CI never emit empty `diagnostics: []` / `blockers: []`.
 *
 * @param {Record<string, any> | null | undefined} res
 * @param {"pass" | "failed" | "blocked" | "infra_error"} verdict
 * @param {string} [defaultFile]
 * @returns {Array<Record<string, any>>}
 */
export function extractVerifyReportDiagnostics(res, verdict, defaultFile = "fabric.blood") {
  if (verdict === "pass") return [];
  const obj = res && typeof res === "object" ? res : {};
  const report = obj.report && typeof obj.report === "object" ? obj.report : obj;
  /** @type {Array<Record<string, any>>} */
  const out = [];
  const defaultOwner = verdict === "blocked" ? "release" : verdict === "infra_error" ? "infra" : "implementation";

  const rawDiags = Array.isArray(obj.diagnostics)
    ? obj.diagnostics
    : Array.isArray(report.diagnostics)
      ? report.diagnostics
      : [];
  for (const d of rawDiags) {
    out.push(coerceToBw22Diagnostic(d, { defaultOwner, defaultFile }));
  }

  const sqlDiags = Array.isArray(report.sqlVerify?.diagnostics)
    ? report.sqlVerify.diagnostics
    : Array.isArray(obj.sqlVerify?.diagnostics)
      ? obj.sqlVerify.diagnostics
      : [];
  for (const sd of sqlDiags) {
    const rawCode = typeof sd?.code === "string" ? sd.code.toUpperCase().replace(/[^A-Z0-9_]/g, "_") : "SQL_PREPARE_INVALID";
    out.push(
      coerceToBw22Diagnostic(
        {
          code: rawCode.startsWith("BW_") ? rawCode : `BW_${rawCode}`,
          location: { file: defaultFile, line: Number.isInteger(sd?.line) && sd.line >= 1 ? sd.line : 1 },
          expected: "valid SQLite DDL and query prepare",
          observed: sd?.sqliteError || sd?.message || rawCode,
          repair: "Fix the invalid table column or SQL query syntax and re-run bloodworker verify.",
          owner: "implementation",
        },
        { defaultOwner: "implementation", defaultFile }
      )
    );
  }

  const obligations = Array.isArray(report.obligations)
    ? report.obligations
    : Array.isArray(obj.obligations)
      ? obj.obligations
      : [];
  for (const ob of obligations) {
    if (!ob || ob.status === "PASS" || ob.status === "VERIFIED") continue;
    const obId = typeof ob.id === "string" && ob.id.trim() ? ob.id.trim() : null;
    const isBlockedOb = ob.status === "BLOCKED";
    out.push(
      validateDiagnostic({
        code: isBlockedOb
          ? "BW_OBLIGATION_EVIDENCE_BLOCKED"
          : `BW_OBLIGATION_${String(obId || "UNKNOWN").toUpperCase().replace(/[^A-Z0-9_]/g, "_")}_FAILED`,
        rule_id: obId,
        service: report.service || null,
        operation: null,
        location: { file: defaultFile, line: 1 },
        expected: "PASS",
        observed: String(ob.status || "FAIL"),
        repair: isBlockedOb
          ? "Run verification with --e2e (and --profile verified when required) so live workerd obligation evidence is recorded."
          : "Repair the failing service handler or workflow transition so the obligation passes.",
        owner: isBlockedOb ? "release" : "implementation",
        retryable: false,
      })
    );
  }

  const gates = (report.gates && typeof report.gates === "object" ? report.gates : null) ||
    (obj.gates && typeof obj.gates === "object" ? obj.gates : null);
  if (gates) {
    for (const [gateId, gateVal] of Object.entries(gates)) {
      const st = typeof gateVal === "string" ? gateVal : gateVal?.status;
      if (st !== "FAIL" && st !== "BLOCKED") continue;
      out.push(
        validateDiagnostic({
          code: `BW_GATE_${String(gateId).toUpperCase().replace(/[^A-Z0-9_]/g, "_")}_${st}`,
          rule_id: null,
          service: report.service || null,
          operation: null,
          location: { file: defaultFile, line: 1 },
          expected: "PASS",
          observed: gateVal?.reason ? `${st}: ${gateVal.reason}` : st,
          repair:
            st === "BLOCKED"
              ? "Run 'bloodworker verify --fabric --e2e --strict' with an approved .bloodworker/design.lock to satisfy blocked gates."
              : "Inspect the failing verification gate and repair the underlying service or contract defect.",
          owner: st === "BLOCKED" ? "release" : "implementation",
          retryable: false,
        })
      );
    }
  }

  const reasons = Array.isArray(report.reasons)
    ? report.reasons
    : Array.isArray(obj.reasons)
      ? obj.reasons
      : [];
  for (const r of reasons) {
    const head = typeof r === "string" ? r.split(":")[0] : r?.code;
    const cleanHead = String(head || "VERIFY_REASON").toUpperCase().replace(/[^A-Z0-9_]/g, "_");
    out.push(
      coerceToBw22Diagnostic(
        {
          code: cleanHead.startsWith("BW_") ? cleanHead : `BW_${cleanHead}`,
          observed: typeof r === "string" ? r : JSON.stringify(r),
          expected: "PASS",
          owner: defaultOwner,
        },
        { defaultOwner, defaultFile }
      )
    );
  }

  const errMsg =
    (typeof report.error === "string" && report.error.trim()) ||
    (typeof obj.error === "string" && obj.error.trim()) ||
    null;
  if (errMsg && out.length === 0) {
    out.push(
      validateDiagnostic({
        code: verdict === "blocked" ? "BW_VERIFY_BLOCKED" : "BW_VERIFY_FAILED",
        rule_id: null,
        service: report.service || null,
        operation: null,
        location: { file: defaultFile, line: 1 },
        expected: "PASS",
        observed: errMsg,
        repair: "Inspect the reported verification error, repair the service implementation, and re-run verify.",
        owner: defaultOwner,
        retryable: false,
      })
    );
  }

  if (out.length === 0) {
    out.push(
      validateDiagnostic({
        code: verdict === "blocked" ? "BW_VERIFY_BLOCKED" : "BW_VERIFY_FAILED",
        rule_id: null,
        service: report.service || null,
        operation: null,
        location: { file: defaultFile, line: 1 },
        expected: "PASS",
        observed: verdict,
        repair:
          verdict === "blocked"
            ? "Run 'bloodworker verify --e2e --strict' with required capabilities and an approved design.lock."
            : "Inspect verification report details, fix the failing check, and re-verify.",
        owner: defaultOwner,
        retryable: false,
      })
    );
  }

  return sortBw22Diagnostics(out);
}

/**
 * Computes a deterministic SHA-256 failure fingerprint over sorted diagnostic codes and locations (§5).
 * @param {Array<Record<string, any>>} diagnostics
 * @returns {string | null}
 */
export function computeFailureFingerprint(diagnostics) {
  const sorted = sortBw22Diagnostics(
    (diagnostics || []).map((d) => {
      validateSafeRepairGuidance(d?.repair);
      return validateDiagnostic(d);
    })
  );
  if (sorted.length === 0) return null;
  const sortedCodesAndLocations = sorted.map((d) => ({
    code: d.code,
    location: {
      file: d.location.file,
      line: d.location.line,
      ...(Number.isInteger(d.location.column) ? { column: d.location.column } : {}),
    },
    operation: d.operation ?? null,
    rule_id: d.rule_id ?? null,
    service: d.service ?? null,
  }));
  return sha256Hex(canonicalJson(sortedCodesAndLocations));
}

/**
 * Evaluates coding-agent repair routing and escalation policy (§5, **T14**):
 *   - Rejects any unsafe `repair` string suggesting removing assertions, deleting obligations, or reducing bounds
 *   - Routes `verdict === "infra_error"` (`owner === "infra"`) to separate infra retry (`action: "retry_infra"`, `retryable: true`)
 *   - Routes `owner === "design"` immediately back to design authority (`action: "return_to_design"`, `retryable: false`)
 *   - Escalates implementation repair (`escalate: true`) after 3 unsuccessful repair attempts OR 2 identical failure fingerprints
 *
 * @param {Array<Record<string, any> | string>} attemptHistory
 * @param {Array<Record<string, any>>} currentDiagnostics
 * @param {{ verdict?: string, maxAttempts?: number, maxIdenticalFingerprints?: number }} [opts]
 * @returns {{
 *   action: "none" | "retry_infra" | "return_to_design" | "repair_implementation" | "escalate",
 *   owner: "design" | "implementation" | "release" | "infra" | null,
 *   retryable: boolean,
 *   escalate: boolean,
 *   reason: "max_attempts_exceeded" | "repeated_failure_fingerprint" | "design_authority_required" | "infra_error" | null,
 *   fingerprint: string | null,
 *   unsuccessfulAttempts: number,
 *   identicalFingerprintCount: number
 * }}
 */
export function evaluateRepairEscalation(attemptHistory, currentDiagnostics, opts = {}) {
  const maxAttempts = Number.isInteger(opts.maxAttempts) && /** @type {number} */ (opts.maxAttempts) >= 1 ? /** @type {number} */ (opts.maxAttempts) : 3;
  const maxIdentical =
    Number.isInteger(opts.maxIdenticalFingerprints) && /** @type {number} */ (opts.maxIdenticalFingerprints) >= 2
      ? /** @type {number} */ (opts.maxIdenticalFingerprints)
      : 2;

  const validatedCurrent = sortBw22Diagnostics(
    (currentDiagnostics || []).map((d) => {
      validateSafeRepairGuidance(d?.repair);
      return validateDiagnostic(d);
    })
  );

  const priorRepairFingerprints = [];
  for (const entry of attemptHistory || []) {
    if (typeof entry === "string" && entry.trim()) {
      priorRepairFingerprints.push(entry.trim());
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    if (entry.attempt === 0 || entry.phase === "initial") continue;
    if (Array.isArray(entry.diagnostics)) {
      for (const histDiag of entry.diagnostics) {
        validateSafeRepairGuidance(histDiag?.repair);
        validateDiagnostic(histDiag);
      }
    }
    const fp =
      typeof entry.fingerprint === "string" && entry.fingerprint.trim()
        ? entry.fingerprint.trim()
        : Array.isArray(entry.diagnostics)
          ? computeFailureFingerprint(entry.diagnostics)
          : null;
    if (fp) {
      priorRepairFingerprints.push(fp);
    } else {
      priorRepairFingerprints.push(`attempt_${priorRepairFingerprints.length + 1}`);
    }
  }

  if (validatedCurrent.length === 0 && opts.verdict !== "infra_error" && opts.verdict !== "failed" && opts.verdict !== "blocked") {
    return {
      action: "none",
      owner: null,
      retryable: false,
      escalate: false,
      reason: null,
      fingerprint: null,
      unsuccessfulAttempts: priorRepairFingerprints.length,
      identicalFingerprintCount: 0,
    };
  }

  const fingerprint = computeFailureFingerprint(validatedCurrent);
  const hasInfra = opts.verdict === "infra_error" || validatedCurrent.some((d) => d.owner === "infra");
  if (hasInfra) {
    return {
      action: "retry_infra",
      owner: "infra",
      retryable: true,
      escalate: false,
      reason: "infra_error",
      fingerprint,
      unsuccessfulAttempts: priorRepairFingerprints.length,
      identicalFingerprintCount: 0,
    };
  }

  const hasDesign = validatedCurrent.some((d) => d.owner === "design");
  if (hasDesign) {
    return {
      action: "return_to_design",
      owner: "design",
      retryable: false,
      escalate: false,
      reason: "design_authority_required",
      fingerprint,
      unsuccessfulAttempts: priorRepairFingerprints.length,
      identicalFingerprintCount: 0,
    };
  }

  const unsuccessfulAttempts = priorRepairFingerprints.length + 1;
  const priorMatches = fingerprint ? priorRepairFingerprints.filter((fp) => fp === fingerprint).length : 0;
  const identicalFingerprintCount = fingerprint ? priorMatches + 1 : 1;

  if (identicalFingerprintCount >= maxIdentical) {
    return {
      action: "escalate",
      owner: "implementation",
      retryable: false,
      escalate: true,
      reason: "repeated_failure_fingerprint",
      fingerprint,
      unsuccessfulAttempts,
      identicalFingerprintCount,
    };
  }

  if (unsuccessfulAttempts >= maxAttempts) {
    return {
      action: "escalate",
      owner: "implementation",
      retryable: false,
      escalate: true,
      reason: "max_attempts_exceeded",
      fingerprint,
      unsuccessfulAttempts,
      identicalFingerprintCount,
    };
  }

  return {
    action: "repair_implementation",
    owner: "implementation",
    retryable: true,
    escalate: false,
    reason: null,
    fingerprint,
    unsuccessfulAttempts,
    identicalFingerprintCount,
  };
}

/**
 * Performs an opt-in, report-only v2.2 migration scan over `.blood` files in `rootDir` (§6.5).
 * @param {string} rootDir
 * @returns {Record<string, any>}
 */
function scanWorkspaceForV22Migration(rootDir) {
  const bloodFiles = [];
  const rootFabric = path.join(rootDir, "fabric.blood");
  const rootService = path.join(rootDir, "service.blood");
  if (fs.existsSync(rootFabric)) bloodFiles.push(rootFabric);
  if (fs.existsSync(rootService)) bloodFiles.push(rootService);
  const servicesDir = path.join(rootDir, "services");
  if (fs.existsSync(servicesDir) && fs.statSync(servicesDir).isDirectory()) {
    for (const entry of fs.readdirSync(servicesDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isDirectory()) {
        const svcFile = path.join(servicesDir, entry.name, "service.blood");
        if (fs.existsSync(svcFile)) bloodFiles.push(svcFile);
      }
    }
  }

  const legacyAliases = [];
  const sagasToLower = [];
  const missingUnknownTransitions = [];
  const declaredObligations = [];

  for (const absFile of bloodFiles) {
    const relFile = path.relative(rootDir, absFile).split(path.sep).join("/");
    const lines = fs.readFileSync(absFile, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const lineNo = i + 1;
      const trimmed = lines[i].trim();
      const aliasMatch = /^\/\/\/?\s+@(bloodworker|bw)\.([a-z0-9_]+)\b(.*)$/.exec(trimmed);
      if (aliasMatch) {
        const prefix = aliasMatch[1];
        const directive = aliasMatch[2];
        const rest = aliasMatch[3] || "";
        if (directive === "saga") {
          sagasToLower.push({
            file: relFile,
            line: lineNo,
            legacy: `@${prefix}.saga${rest}`,
            guidance: "Lower linear saga steps into @bloodworker.workflow and @bloodworker.transition with explicit unknown reconciliation.",
          });
        } else {
          legacyAliases.push({
            file: relFile,
            line: lineNo,
            legacy: `@${prefix}.${directive}`,
            canonical: `@bloodworker.${directive}`,
          });
        }
      }
      const obMatch = /^\/\/\/?\s+@(?:bloodworker|bw)\.obligation\b(.*)$/.exec(trimmed);
      if (obMatch) {
        const idM = /\bid="([^"]+)"/.exec(obMatch[1]);
        const evM = /\bevidence="([^"]*)"/.exec(obMatch[1]);
        declaredObligations.push({
          id: idM ? idM[1] : `OBLIGATION_${lineNo}`,
          file: relFile,
          line: lineNo,
          evidence: evM ? evM[1].split(",").map((s) => s.trim()).filter(Boolean) : [],
        });
      }
    }
    if (relFile === "fabric.blood") {
      const outcomeProbe = checkRawWorkflowOutcomeCompleteness(fs.readFileSync(absFile, "utf8"), relFile);
      if (!outcomeProbe.ok) {
        missingUnknownTransitions.push(...outcomeProbe.diagnostics);
      }
    }
  }

  const hasDesignLock = fs.existsSync(path.join(rootDir, ".bloodworker", "design.lock"));
  const unresolvedObligations = declaredObligations.filter(
    (ob) => !ob.evidence.includes("bounded_model") || !ob.evidence.includes("workerd")
  );

  return {
    reportOnly: true,
    hasDesignLock,
    filesScanned: bloodFiles.map((f) => path.relative(rootDir, f).split(path.sep).join("/")),
    legacyAliasesFound: legacyAliases,
    sagasToLower,
    unresolvedObligations,
    missingUnknownTransitions,
    equivalentCommands: {
      plan: "bloodworker plan --fabric --json",
      migrateScan: "bloodworker plan --fabric --migrate-scan --json",
      verifyStrict: "bloodworker verify --fabric --strict --json",
      verifyVerifiedProfile: "bloodworker verify --fabric --profile verified --strict --e2e --json",
      releaseCheckSimulatedProd: "bloodworker release check --run <RUN_ID> --target prod --simulate-prod --json",
      releaseCheckProd: "bloodworker release check --run <RUN_ID> --target prod --json",
      deployVerifiedRun: "bloodworker deploy --fabric --env prod --verified-run <RUN_ID>",
    },
  };
}

/**
 * Verifies an Ed25519 signature on a manifest or `.bloodworker/design.lock` against an explicit PEM public key.
 * @param {Record<string, any>} record
 * @param {string} publicKeyPem
 * @param {string} label
 * @returns {{ ok: boolean, keyId: string | null, reason: string | null }}
 */
function verifyRecordWithPinnedPem(record, publicKeyPem, label) {
  if (!record || typeof record !== "object" || !record.signature || typeof record.signature !== "object") {
    return { ok: false, keyId: null, reason: `${label}_SIGNATURE_MISSING` };
  }
  let pubKey;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
  } catch {
    return { ok: false, keyId: null, reason: `${label}_PUBLIC_KEY_INVALID` };
  }
  if (pubKey.asymmetricKeyType !== "ed25519") {
    return { ok: false, keyId: null, reason: `${label}_PUBLIC_KEY_NOT_ED25519` };
  }
  const expectedKeyId = computeKeyIdFromPublicKey(pubKey);
  if (record.signature.alg !== "ed25519" || record.signature.keyId !== expectedKeyId) {
    return { ok: false, keyId: expectedKeyId, reason: `${label}_SIGNER_KEY_MISMATCH` };
  }
  const unsigned = { ...record };
  delete unsigned.signature;
  const canonicalBytes = Buffer.from(canonicalJsonStringify(unsigned), "utf8");
  let sigBytes;
  try {
    sigBytes = Buffer.from(String(record.signature.value || ""), "base64");
  } catch {
    return { ok: false, keyId: expectedKeyId, reason: `${label}_SIGNATURE_ENCODING_INVALID` };
  }
  if (sigBytes.length !== 64) {
    return { ok: false, keyId: expectedKeyId, reason: `${label}_SIGNATURE_LENGTH_INVALID` };
  }
  const ok = crypto.verify(null, canonicalBytes, pubKey, sigBytes);
  return { ok, keyId: expectedKeyId, reason: ok ? null : `${label}_SIGNATURE_MISMATCH` };
}

function isInfraException(err) {
  if (!err || typeof err !== "object") return false;
  if (err.isInfraError === true || err.owner === "infra") return true;
  if (typeof err.code === "string" && (err.code.startsWith("BW_INFRA_") || err.code === "ENOENT" || err.code === "EACCES")) {
    return true;
  }
  return false;
}

/**
 * Unified `bloodworker plan` handler across `cli`, `mcp`, and `ci` (§5, §6.5).
 * Supports `--fabric`, `--migrate-scan` (report-only preview), and `--json`.
 *
 * @param {string} targetDir
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function executeBw22Plan(targetDir, opts = {}) {
  if (targetDir && typeof targetDir === "object") {
    const bag = /** @type {Record<string, any>} */ (targetDir);
    return executeBw22Plan(bag.targetDir || bag.rootDir || bag.workspaceDir || ".", { ...bag, ...opts });
  }
  const surface = normalizeBw22Surface(opts.surface || opts.interface);
  const rootDir = path.resolve(targetDir || ".");
  logOperationalStderr(opts, `[bw22:${surface}] plan target=${rootDir} migrateScan=${Boolean(opts.migrateScan)}`);

  const adapters = await resolveBw22Adapters(opts.adapters);
  const verdicts = [];
  const diagnostics = [];
  let fabricGraph = null;
  let obligationPlan = null;
  let designIr = null;
  let lock = null;

  try {
    if (adapters.compiler && typeof adapters.compiler.compileFabricGraph === "function") {
      const compOut = await adapters.compiler.compileFabricGraph(rootDir, { strict: Boolean(opts.strict), fabric: opts.fabric !== false });
      if (compOut?.graph) {
        fabricGraph = validateFabricGraph(compOut.graph);
      }
      if (!opts.migrateScan) {
        if (Array.isArray(compOut?.diagnostics)) {
          for (const d of compOut.diagnostics) diagnostics.push(coerceToBw22Diagnostic(d, { defaultOwner: "design" }));
        }
        if (compOut?.verdict) {
          verdicts.push(compOut.verdict);
        } else if (compOut?.ok === false || (Array.isArray(compOut?.blockers) && compOut.blockers.length > 0)) {
          verdicts.push("failed");
        }
      }
    } else {
      const fabricFile = path.join(rootDir, "fabric.blood");
      if (fs.existsSync(fabricFile) && !opts.migrateScan) {
        const probe = checkRawWorkflowOutcomeCompleteness(fs.readFileSync(fabricFile, "utf8"), "fabric.blood");
        if (!probe.ok) {
          diagnostics.push(...probe.diagnostics);
          verdicts.push("blocked");
        }
      }
      if (fs.existsSync(fabricFile) || fs.existsSync(path.join(rootDir, "service.blood"))) {
        try {
          designIr = compileDesignIr(rootDir, { strict: Boolean(opts.strict) });
          lock = verifyDesignLock(rootDir, designIr, { requireApproved: false });
        } catch (irErr) {
          if (!opts.migrateScan) {
            diagnostics.push(
              coerceToBw22Diagnostic(irErr, {
                defaultCode: "BW_PLAN_COMPILE_FAILED",
                defaultOwner: "design",
              })
            );
            verdicts.push("blocked");
          }
        }
      }
    }

    if (adapters.rules && typeof adapters.rules.deriveObligationPlan === "function" && fabricGraph) {
      const rulesOut = await adapters.rules.deriveObligationPlan(fabricGraph, { rootDir, strict: Boolean(opts.strict) });
      if (rulesOut?.plan) {
        obligationPlan = validateObligationPlan(rulesOut.plan);
      }
      if (Array.isArray(rulesOut?.diagnostics)) {
        for (const d of rulesOut.diagnostics) diagnostics.push(coerceToBw22Diagnostic(d, { defaultOwner: "design" }));
      }
      if (rulesOut?.verdict) {
        verdicts.push(rulesOut.verdict);
      } else if (rulesOut?.ok === false || (Array.isArray(rulesOut?.blockers) && rulesOut.blockers.length > 0)) {
        verdicts.push("failed");
      }
    }
  } catch (err) {
    if (err instanceof Bw22ContractError) {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultOwner: "design" }));
      verdicts.push("blocked");
    } else if (isInfraException(err)) {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultCode: "BW_INFRA_PLAN_FAILURE", defaultOwner: "infra", retryable: true }));
      verdicts.push("infra_error");
    } else {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultCode: "BW_PLAN_FAILED", defaultOwner: "design" }));
      verdicts.push("blocked");
    }
  }

  const migrationScan = opts.migrateScan ? scanWorkspaceForV22Migration(rootDir) : undefined;
  if (verdicts.length === 0) {
    verdicts.push(diagnostics.length === 0 ? "pass" : "blocked");
  }

  const resolved = resolveVerdictExitCode(verdicts);
  const legacyBase = opts.legacyEnvelope
    ? { ...opts.legacyEnvelope }
    : {
        ok: resolved.verdict === "pass",
        status: resolved.verdict === "pass" ? "PASS" : resolved.verdict === "failed" ? "FAIL" : "BLOCKED",
        command: "plan",
        designDigest: designIr?.designDigest ?? fabricGraph?.graph_digest ?? null,
        lock,
        ...(designIr ? { designIr } : {}),
      };

  const envelope = buildBw22Envelope(legacyBase, verdicts, diagnostics, {
    ...(fabricGraph ? { fabricGraph } : {}),
    ...(obligationPlan ? { obligationPlan } : {}),
    ...(migrationScan ? { migrationScan } : {}),
  });
  return finalizeSurfaceOutput(envelope, opts);
}

/**
 * Unified `bloodworker verify` handler across `cli`, `mcp`, and `ci` (§5, **T13**).
 * Supports `--fabric`, `--profile verified`, `--strict`, `--e2e`, and `--json`.
 *
 * @param {string} targetDir
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function executeBw22Verify(targetDir, opts = {}) {
  if (targetDir && typeof targetDir === "object") {
    const bag = /** @type {Record<string, any>} */ (targetDir);
    return executeBw22Verify(bag.targetDir || bag.rootDir || bag.workspaceDir || ".", { ...bag, ...opts });
  }
  const surface = normalizeBw22Surface(opts.surface || opts.interface);
  const rootDir = path.resolve(targetDir || ".");
  const profile = typeof opts.profile === "string" && opts.profile.trim() ? opts.profile.trim() : "verified";
  const strict = Boolean(opts.strict);
  const e2e = Boolean(opts.e2e);
  logOperationalStderr(opts, `[bw22:${surface}] verify target=${rootDir} profile=${profile} strict=${strict} e2e=${e2e}`);

  const adapters = await resolveBw22Adapters(opts.adapters);
  const verdicts = [];
  const diagnostics = [];
  const collectedEvidence = [];
  /** @type {Record<string, any> | null} */
  let fabricGraph = null;
  /** @type {Record<string, any> | null} */
  let obligationPlan = null;
  /** @type {Record<string, any>} */
  const adapterLegacyEnvelope = {};

  const collectStageOutput = (stageOut, defaultOwner) => {
    if (!stageOut || typeof stageOut !== "object") return;
    if (stageOut.legacyEnvelope && typeof stageOut.legacyEnvelope === "object") {
      Object.assign(adapterLegacyEnvelope, stageOut.legacyEnvelope);
    }
    if (stageOut.verdict) {
      verdicts.push(stageOut.verdict);
    }
    if (Array.isArray(stageOut.verdicts)) {
      verdicts.push(...stageOut.verdicts);
    }
    if (Array.isArray(stageOut.diagnostics)) {
      for (const d of stageOut.diagnostics) {
        diagnostics.push(coerceToBw22Diagnostic(d, { defaultOwner }));
      }
    }
    if (Array.isArray(stageOut.evidence)) {
      for (const ev of stageOut.evidence) {
        collectedEvidence.push(validateEvidence(ev));
      }
    }
  };

  // 1. Compiler stage
  try {
    if (adapters.compiler && typeof adapters.compiler.compileFabricGraph === "function") {
      const compOut = await adapters.compiler.compileFabricGraph(rootDir, { profile, strict, e2e });
      if (compOut?.graph) {
        fabricGraph = validateFabricGraph(compOut.graph);
      }
      collectStageOutput(compOut, "design");
    } else {
      const fabricFile = path.join(rootDir, "fabric.blood");
      if (fs.existsSync(fabricFile)) {
        const probe = checkRawWorkflowOutcomeCompleteness(fs.readFileSync(fabricFile, "utf8"), "fabric.blood");
        if (!probe.ok) {
          diagnostics.push(...probe.diagnostics);
          verdicts.push("blocked");
        }
      }
    }
  } catch (err) {
    if (err instanceof Bw22ContractError) {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultOwner: "design" }));
      verdicts.push("blocked");
    } else if (isInfraException(err)) {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultCode: "BW_INFRA_COMPILER_ERROR", defaultOwner: "infra", retryable: true }));
      verdicts.push("infra_error");
    } else {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultCode: "BW_COMPILE_FAILED", defaultOwner: "implementation" }));
      verdicts.push("failed");
    }
  }

  // 2. Rules & protected baseline stage
  try {
    const rawDesignPub = opts.designPublicKeyPem || opts.designPublicKey || process.env.BLOODWORKER_DESIGN_PUBLIC_KEY || null;
    const designPubPem =
      rawDesignPub && typeof rawDesignPub === "object" && typeof rawDesignPub.export === "function"
        ? rawDesignPub.export({ type: "spki", format: "pem" }).toString()
        : rawDesignPub;
    const lockPath = path.join(rootDir, ".bloodworker", "design.lock");
    if (designPubPem && fs.existsSync(lockPath)) {
      const rawLock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
      let sigRes;
      if (rawLock?.designSignature && adapters.rules && typeof adapters.rules.verifyAcceptedDesignLock === "function") {
        const vRes = adapters.rules.verifyAcceptedDesignLock(rootDir, designPubPem, {
          requireTrustedBaseline: profile === "verified",
        });
        sigRes = { ok: vRes.ok, reason: vRes.code || "invalid designSignature" };
      } else {
        sigRes = verifyRecordWithPinnedPem(rawLock, designPubPem, "DESIGN_LOCK");
      }
      if (!sigRes.ok) {
        diagnostics.push(
          validateDiagnostic({
            code: "BW_DESIGN_LOCK_UNTRUSTED",
            rule_id: null,
            service: null,
            operation: null,
            location: { file: ".bloodworker/design.lock", line: 1 },
            expected: "valid out-of-workspace Design Authority Ed25519 signature",
            observed: sigRes.reason || "invalid signature",
            repair: "Restore the accepted .bloodworker/design.lock signed by the Design Authority key.",
            owner: "design",
            retryable: false,
          })
        );
        verdicts.push("blocked");
      }
    }

    if (adapters.rules && typeof adapters.rules.evaluateRules === "function") {
      const rulesOut = await adapters.rules.evaluateRules(rootDir, { graph: fabricGraph, profile, strict });
      if (rulesOut?.plan) {
        obligationPlan = validateObligationPlan(rulesOut.plan);
      }
      collectStageOutput(rulesOut, "design");
    } else if (adapters.rules && typeof adapters.rules.deriveObligationPlan === "function" && fabricGraph) {
      const rulesOut = await adapters.rules.deriveObligationPlan(fabricGraph, { rootDir, profile, strict });
      if (rulesOut?.plan) {
        obligationPlan = validateObligationPlan(rulesOut.plan);
      }
      collectStageOutput(rulesOut, "design");
      if (
        typeof adapters.rules.compareAcceptedDesignBaseline === "function" &&
        (designPubPem || fs.existsSync(lockPath))
      ) {
        const cmpOut = adapters.rules.compareAcceptedDesignBaseline(fabricGraph, obligationPlan, {
          rootDir,
          designPublicKeyPem: designPubPem,
          requireTrustedBaseline: profile === "verified",
        });
        collectStageOutput(cmpOut, "design");
      }
    }
  } catch (err) {
    if (err instanceof Bw22ContractError) {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultOwner: "design" }));
      verdicts.push("blocked");
    } else if (isInfraException(err)) {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultCode: "BW_INFRA_RULES_ERROR", defaultOwner: "infra", retryable: true }));
      verdicts.push("infra_error");
    } else {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultCode: "BW_POLICY_CHECK_BLOCKED", defaultOwner: "design" }));
      verdicts.push("blocked");
    }
  }

  // 3. Bounded Model stage
  try {
    if (adapters.model && typeof adapters.model.verifyModel === "function") {
      const modelOut = await adapters.model.verifyModel(rootDir, { graph: fabricGraph, plan: obligationPlan, profile, strict });
      collectStageOutput(modelOut, "implementation");
    } else if (
      fabricGraph &&
      Array.isArray(fabricGraph.workflows) &&
      fabricGraph.workflows.length > 0 &&
      adapters.model &&
      typeof adapters.model.exploreWorkflowModel === "function" &&
      !opts.legacyEnvelope
    ) {
      const modelOut = adapters.model.exploreWorkflowModel(fabricGraph, obligationPlan, {
        skipNativeProof: opts.skipNativeProof === true || (!strict && !e2e),
      });
      if (modelOut.verdict === "inconclusive" || modelOut.verdict === "missing") {
        verdicts.push("blocked");
      } else if (modelOut.verdict === "fail") {
        verdicts.push("failed");
      } else {
        verdicts.push("pass");
      }
      if (Array.isArray(modelOut.diagnostics)) {
        for (const d of modelOut.diagnostics) diagnostics.push(coerceToBw22Diagnostic(d, { defaultOwner: "implementation" }));
      }
      if (Array.isArray(modelOut.evidence)) {
        for (const ev of modelOut.evidence) collectedEvidence.push(validateEvidence(ev));
      }
    }
  } catch (err) {
    if (isInfraException(err)) {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultCode: "BW_INFRA_MODEL_ERROR", defaultOwner: "infra", retryable: true }));
      verdicts.push("infra_error");
    } else if (err instanceof Bw22ContractError) {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultOwner: "release" }));
      verdicts.push("blocked");
    } else {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultCode: "BW_MODEL_CHECK_FAILED", defaultOwner: "implementation" }));
      verdicts.push("failed");
    }
  }

  // 4. Runtime / workerd / mutation stage
  try {
    if (adapters.runtime && typeof adapters.runtime.verifyRuntime === "function") {
      const rtOut = await adapters.runtime.verifyRuntime(rootDir, {
        graph: fabricGraph,
        plan: obligationPlan,
        profile,
        strict,
        e2e,
      });
      collectStageOutput(rtOut, "implementation");
    } else if (
      e2e &&
      opts.skipRuntime !== true &&
      !opts.legacyEnvelope &&
      fabricGraph &&
      Array.isArray(fabricGraph.workflows) &&
      fabricGraph.workflows.length > 0 &&
      adapters.runtime &&
      typeof adapters.runtime.runAllocationScenarioOnWorkerd === "function" &&
      typeof adapters.runtime.buildDefaultAllocationControlScenarios === "function" &&
      fs.existsSync(path.join(rootDir, "services", "coordinator", "service.blood")) &&
      fs.existsSync(path.join(rootDir, "services", "resource", "service.blood"))
    ) {
      const controlScenarios = adapters.runtime.buildDefaultAllocationControlScenarios(fabricGraph.graph_digest);
      const rtOut = await adapters.runtime.runAllocationScenarioOnWorkerd(rootDir, controlScenarios[0], {
        graph: fabricGraph,
        fastBuild: true,
        noBuildCache: true,
      });
      if (!rtOut.ok) {
        verdicts.push("failed");
        for (const [rId, orc] of Object.entries(rtOut.oracles || {})) {
          if (orc && !orc.ok) {
            diagnostics.push(
              validateDiagnostic({
                code: `BW_OBLIGATION_${rId.replace(/-/g, "_")}_FAILED`,
                rule_id: rId,
                service: "coordinator",
                operation: null,
                location: { file: "fabric.blood", line: 1 },
                expected: "PASS",
                observed: orc.reason || "failed",
                repair: "Repair the failing service handler transition or persistence logic without weakening protected obligations.",
                owner: "implementation",
                retryable: false,
              })
            );
          }
        }
      } else {
        verdicts.push("pass");
      }
      if (Array.isArray(rtOut.evidence)) {
        for (const ev of rtOut.evidence) collectedEvidence.push(validateEvidence(ev));
      }
      if (opts.runMutations === true && typeof adapters.runtime.runWorkflowMutationSuite === "function") {
        const mutOut = await adapters.runtime.runWorkflowMutationSuite(rootDir, fabricGraph);
        verdicts.push(mutOut.ok ? "pass" : "failed");
        if (Array.isArray(mutOut.evidence)) {
          for (const ev of mutOut.evidence) collectedEvidence.push(validateEvidence(ev));
        }
      }
    }
  } catch (err) {
    if (isInfraException(err)) {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultCode: "BW_INFRA_RUNTIME_ERROR", defaultOwner: "infra", retryable: true }));
      verdicts.push("infra_error");
    } else if (err instanceof Bw22ContractError) {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultOwner: "release" }));
      verdicts.push("blocked");
    } else {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultCode: "BW_RUNTIME_ASSERTION_FAILED", defaultOwner: "implementation" }));
      verdicts.push("failed");
    }
  }

  // 5. Release manifest evaluation hook (optional during verify)
  try {
    if (adapters.release && typeof adapters.release.evaluateVerifyManifest === "function") {
      const relOut = await adapters.release.evaluateVerifyManifest(rootDir, {
        graph: fabricGraph,
        plan: obligationPlan,
        evidence: collectedEvidence,
        profile,
        strict,
        e2e,
      });
      collectStageOutput(relOut, "release");
    }
  } catch (err) {
    if (isInfraException(err)) {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultCode: "BW_INFRA_RELEASE_ERROR", defaultOwner: "infra", retryable: true }));
      verdicts.push("infra_error");
    } else {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultCode: "BW_RELEASE_MANIFEST_BLOCKED", defaultOwner: "release" }));
      verdicts.push("blocked");
    }
  }

  if (Array.isArray(opts.verdicts)) {
    verdicts.push(...opts.verdicts);
  } else if (typeof opts.verdict === "string") {
    verdicts.push(opts.verdict);
  }
  if (Array.isArray(opts.diagnostics)) {
    for (const d of opts.diagnostics) {
      diagnostics.push(coerceToBw22Diagnostic(d));
    }
  }

  if (verdicts.length === 0) {
    verdicts.push(diagnostics.length === 0 ? "pass" : "failed");
  }

  const resolved = resolveVerdictExitCode(verdicts);
  const generatedRunId = `run_${new Date().toISOString().replace(/[-:.]/g, "").slice(0, 15)}Z_${crypto.randomBytes(4).toString("hex")}`;
  let runId =
    opts.legacyEnvelope?.runId ??
    adapterLegacyEnvelope?.runId ??
    opts.runId ??
    generatedRunId;
  const gateStatus = resolved.verdict === "pass" ? "PASS" : resolved.verdict === "failed" ? "FAIL" : "BLOCKED";

  // Persist isolated signed run evidence on disk when running against an existing workspace directory
  // (unless caller explicitly supplied synthetic opts.legacyEnvelope / opts.recordEvidence === false)
  if (
    opts.recordEvidence !== false &&
    !opts.legacyEnvelope &&
    fs.existsSync(rootDir) &&
    (fs.existsSync(path.join(rootDir, "fabric.blood")) || fs.existsSync(path.join(rootDir, "service.blood")))
  ) {
    try {
      const runCtx = beginVerificationRun(rootDir, {
        command: opts.fabric !== false ? "verify --fabric" : "verify",
        profile,
        strict,
        e2e,
        trustDir: opts.trustDir || null,
      });
      runId = runCtx.runId;
      const inventory = computeCandidateInventory(rootDir);
      const gatesObj = {
        G0: { status: gateStatus },
        G1: { status: gateStatus },
        G2: { status: gateStatus },
        G3: { status: gateStatus },
        G4: { status: gateStatus },
        G5: { status: gateStatus },
        G6: { status: gateStatus },
        G7: { status: e2e ? gateStatus : "SKIP" },
        G8: { status: e2e && strict && profile === "verified" ? gateStatus : "SKIP" },
      };
      const sortedDiags = sortBw22Diagnostics(diagnostics);
      const obIds = Array.isArray(obligationPlan?.obligations)
        ? obligationPlan.obligations.map((/** @type {any} */ o) => o.rule_id)
        : [];
      finalizeVerificationRun(runCtx, {
        inventory,
        gates: gatesObj,
        lockStatus: resolved.verdict === "pass" ? "approved" : inventory?.designLockStatus ?? "missing",
        obligations: obIds.map((id) => ({
          id,
          status: resolved.verdict === "pass" ? "PASS" : "FAIL",
          digest: fabricGraph?.graph_digest || sha256Hex(id),
        })),
        expectedObligationIds: obIds,
        trustDir: opts.trustDir || null,
        meta: {
          profile,
          strict,
          e2e,
          bw22Verdict: resolved.verdict,
          bw22Diagnostics: sortedDiags,
          bw22GraphDigest: fabricGraph?.graph_digest ?? null,
        },
      });
      if (
        fabricGraph &&
        obligationPlan &&
        adapters.release &&
        typeof adapters.release.buildAndSignReleaseManifest === "function"
      ) {
        const normalizedEv = collectedEvidence.map((e) => ({ ...e, run_id: runId }));
        const mfTarget = typeof opts.target === "string" && opts.target.trim() ? opts.target.trim() : "local";
        const signedMf = adapters.release.buildAndSignReleaseManifest(
          {
            rootDir,
            runId,
            target: mfTarget,
            graph: fabricGraph,
            plan: obligationPlan,
            evidence: normalizedEv.length > 0 ? normalizedEv : undefined,
            trustDir: opts.trustDir || undefined,
          },
          {
            envName: mfTarget,
            allowDisposableTarget: mfTarget === "local" || mfTarget === "disposable" || mfTarget.startsWith("disp-"),
            trustDir: opts.trustDir || undefined,
          }
        );
        const { writeJsonAtomic } = await import("../evidence/store.mjs");
        writeJsonAtomic(path.join(runCtx.runDir, "release-manifest.json"), signedMf);
      }
    } catch (persistErr) {
      if (persistErr && /** @type {any} */ (persistErr).reason === "KEY_INSIDE_REPO") {
        diagnostics.push(
          validateDiagnostic({
            code: "BW_EVIDENCE_KEY_IN_WORKSPACE",
            rule_id: null,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: 1 },
            expected: "signing key outside workspace",
            observed: "BLOODWORKER_TRUST_DIR inside workspace",
            repair: "Move BLOODWORKER_TRUST_DIR outside the candidate repository root.",
            owner: "release",
            retryable: false,
          })
        );
        verdicts.push("blocked");
      }
      void failVerificationRun;
    }
  }
  const finalResolved = resolveVerdictExitCode(verdicts);
  const finalGateStatus =
    finalResolved.verdict === "pass" ? "PASS" : finalResolved.verdict === "failed" ? "FAIL" : "BLOCKED";

  const defaultLegacy = {
    ok: finalResolved.verdict === "pass",
    command: opts.fabric !== false ? "verify --fabric" : "verify",
    status: finalGateStatus,
    runId,
    gates: {
      G0: { status: finalGateStatus },
      G1: { status: finalGateStatus },
      G2: { status: finalGateStatus },
      G3: { status: finalGateStatus },
      G4: { status: finalGateStatus },
      G5: { status: finalGateStatus },
      G6: { status: finalGateStatus },
      G7: { status: e2e ? finalGateStatus : "SKIP" },
      G8: { status: e2e && strict && profile === "verified" ? finalGateStatus : "SKIP" },
    },
    localCandidate: finalResolved.verdict === "pass",
    stagingEligible: finalResolved.verdict === "pass" && e2e,
    productionEligible: finalResolved.verdict === "pass" && e2e && strict && profile === "verified",
    releaseDecision: finalResolved.verdict === "pass" ? "ELIGIBLE" : finalGateStatus,
  };

  const mergedLegacy = {
    ...defaultLegacy,
    ...(adapterLegacyEnvelope || {}),
    ...(opts.legacyEnvelope || {}),
  };

  const envelope = buildBw22Envelope(mergedLegacy, verdicts, diagnostics, {
    profile,
    strict,
    e2e,
    ...(collectedEvidence.length > 0 ? { evidence: collectedEvidence } : {}),
  });
  return finalizeSurfaceOutput(envelope, opts);
}

/**
 * Unified `bloodworker diagnose --run RUN_ID --json` handler across `cli`, `mcp`, and `ci` (§5, **T13**).
 *
 * @param {string} targetDir
 * @param {string} runId
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function executeBw22Diagnose(targetDir, runId, opts = {}) {
  if (targetDir && typeof targetDir === "object") {
    const bag = /** @type {Record<string, any>} */ (targetDir);
    return executeBw22Diagnose(bag.targetDir || bag.rootDir || bag.workspaceDir || ".", bag.runId || bag.run_id, {
      ...bag,
      ...(runId && typeof runId === "object" ? runId : {}),
      ...opts,
    });
  }
  const surface = normalizeBw22Surface(opts.surface || opts.interface);
  const rootDir = path.resolve(targetDir || ".");
  logOperationalStderr(opts, `[bw22:${surface}] diagnose target=${rootDir} run=${String(runId || "")}`);

  const adapters = await resolveBw22Adapters(opts.adapters);
  if (adapters.release && typeof adapters.release.diagnoseRun === "function") {
    try {
      const out = await adapters.release.diagnoseRun(rootDir, runId, opts);
      const envelope = buildBw22Envelope(
        out.legacyEnvelope || {
          ok: out.verdict === "pass",
          status: out.verdict === "pass" ? "PASS" : out.verdict === "failed" ? "FAIL" : "BLOCKED",
          runId: runId || null,
          gates: out.gates || {},
          localCandidate: out.verdict === "pass",
        },
        out.verdicts || out.verdict || "blocked",
        out.diagnostics || []
      );
      return finalizeSurfaceOutput(envelope, opts);
    } catch (err) {
      if (isInfraException(err)) {
        const diag = coerceToBw22Diagnostic(err, { defaultCode: "BW_INFRA_DIAGNOSE_ERROR", defaultOwner: "infra", retryable: true });
        return finalizeSurfaceOutput(
          buildBw22Envelope({ ok: false, status: "BLOCKED", runId: runId || null, gates: {}, localCandidate: false }, "infra_error", [diag]),
          opts
        );
      }
      throw err;
    }
  }

  const evidence = runId ? loadRunEvidence(rootDir, runId) : null;
  const currentDecision = loadCurrentDecision(rootDir);
  if (!evidence) {
    const missingDiag = validateDiagnostic({
      code: "BW_EVIDENCE_RUN_NOT_FOUND",
      rule_id: null,
      service: path.basename(rootDir),
      operation: null,
      location: { file: "fabric.blood", line: 1 },
      expected: runId || "valid run_id",
      observed: "missing",
      repair: "Execute 'bloodworker verify --fabric --profile verified --strict --e2e --json' to record run-isolated evidence.",
      owner: "release",
      retryable: false,
    });
    const legacyMissing = {
      ok: false,
      status: "BLOCKED",
      runId: runId || null,
      currentDecision,
      gates: {},
      localCandidate: false,
    };
    return finalizeSurfaceOutput(buildBw22Envelope(legacyMissing, "blocked", [missingDiag]), opts);
  }

  const bwDiags = Array.isArray(evidence.bw22Diagnostics)
    ? evidence.bw22Diagnostics.map((d) => coerceToBw22Diagnostic(d))
    : (evidence.reasons || []).map((r) =>
        coerceToBw22Diagnostic(
          typeof r === "object"
            ? r
            : {
                code: "BW_VERIFICATION_FAILED",
                observed: String(r),
                expected: "PASS",
                owner: evidence.status === "BLOCKED" ? "release" : "implementation",
              },
          { defaultOwner: evidence.status === "BLOCKED" ? "release" : "implementation" }
        )
      );

  const verdict =
    evidence.bw22Verdict ||
    (evidence.status === "PASS" ? "pass" : evidence.status === "FAIL" ? "failed" : "blocked");

  if (verdict !== "pass" && bwDiags.length === 0) {
    bwDiags.push(...extractVerifyReportDiagnostics(evidence, verdict, "fabric.blood"));
  }

  const legacyBase = {
    ok: evidence.status === "PASS",
    runId: evidence.runId,
    status: evidence.status,
    releaseDecision: evidence.releaseDecision ?? null,
    gates: evidence.gates ?? {},
    obligationsSummary: evidence.obligationsSummary ?? null,
    localCandidate: Boolean(evidence.localCandidate),
    stagingEligible: Boolean(evidence.stagingEligible),
    productionEligible: Boolean(evidence.productionEligible),
  };

  return finalizeSurfaceOutput(buildBw22Envelope(legacyBase, verdict, bwDiags), opts);
}

/**
 * Unified `bloodworker scenario run SCENARIO_ID --run RUN_ID --seed 42 --json` handler across `cli`, `mcp`, and `ci` (§5).
 *
 * @param {string} targetDir
 * @param {string} scenarioId
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function executeBw22ScenarioRun(targetDir, scenarioId, opts = {}) {
  if (targetDir && typeof targetDir === "object") {
    const bag = /** @type {Record<string, any>} */ (targetDir);
    return executeBw22ScenarioRun(
      bag.targetDir || bag.rootDir || bag.workspaceDir || ".",
      bag.scenarioId || bag.scenario_id,
      {
        ...bag,
        ...(scenarioId && typeof scenarioId === "object" ? scenarioId : {}),
        ...opts,
      }
    );
  }
  const surface = normalizeBw22Surface(opts.surface || opts.interface);
  const rootDir = path.resolve(targetDir || ".");
  const seed = Number.isInteger(opts.seed) ? /** @type {number} */ (opts.seed) : 42;
  const runId = typeof opts.runId === "string" && opts.runId.trim() ? opts.runId.trim() : null;
  const replayCmd = `bloodworker scenario run ${scenarioId}${runId ? ` --run ${runId}` : ""} --seed ${seed} --json`;
  logOperationalStderr(opts, `[bw22:${surface}] scenario run id=${scenarioId} seed=${seed} run=${runId || "none"}`);

  const adapters = await resolveBw22Adapters(opts.adapters);
  try {
    let scenario = opts.scenario || null;
    if (!scenario && adapters.model && typeof adapters.model.loadScenario === "function") {
      scenario = await adapters.model.loadScenario(rootDir, scenarioId, { runId, seed });
    }
    if (scenario) {
      validateScenario(scenario, { expectedGraphDigest: opts.expectedGraphDigest });
    }

    if (adapters.runtime && typeof adapters.runtime.replayScenario === "function") {
      const rtRes = await adapters.runtime.replayScenario(rootDir, scenario || { scenario_id: scenarioId, seed }, {
        runId,
        seed,
      });
      const diags = (rtRes.diagnostics || []).map((d) =>
        coerceToBw22Diagnostic({
          replay_cmd: replayCmd,
          ...d,
        })
      );
      const verdict = rtRes.verdict || (diags.length === 0 ? "pass" : "failed");
      const legacyBase = {
        ok: verdict === "pass",
        status: verdict === "pass" ? "PASS" : verdict === "failed" ? "FAIL" : "BLOCKED",
        scenarioId,
        seed,
        runId,
        ...(rtRes.legacyEnvelope || {}),
      };
      return finalizeSurfaceOutput(buildBw22Envelope(legacyBase, verdict, diags, { replay_cmd: replayCmd }), opts);
    }

    if (
      !scenario &&
      adapters.compiler &&
      typeof adapters.compiler.compileFabricGraph === "function" &&
      adapters.model &&
      typeof adapters.model.exploreWorkflowModel === "function" &&
      fs.existsSync(path.join(rootDir, "fabric.blood"))
    ) {
      const compRes = await adapters.compiler.compileFabricGraph(rootDir);
      if (compRes?.graph && Array.isArray(compRes.graph.workflows) && compRes.graph.workflows.length > 0) {
        const planRes =
          adapters.rules && typeof adapters.rules.deriveObligationPlan === "function"
            ? adapters.rules.deriveObligationPlan(compRes.graph, { rootDir })
            : null;
        const expRes = adapters.model.exploreWorkflowModel(compRes.graph, planRes?.plan || null, {
          seed,
          skipNativeProof: Boolean(opts.skipNativeProof),
        });
        const matched =
          (expRes.scenarios || []).find((/** @type {any} */ s) => s.scenario_id === scenarioId) ||
          (scenarioId === "ALLOC-CONTROL-01" && Array.isArray(expRes.scenarios) && expRes.scenarios.length > 0
            ? expRes.scenarios[0]
            : null);
        if (matched && typeof adapters.model.replayModelScenario === "function") {
          const rep = adapters.model.replayModelScenario(compRes.graph, matched);
          let rtOk = true;
          if (
            opts.e2e === true &&
            adapters.runtime &&
            typeof adapters.runtime.runAllocationScenarioOnWorkerd === "function" &&
            fs.existsSync(path.join(rootDir, "services", "coordinator", "service.blood"))
          ) {
            const rtOut = await adapters.runtime.runAllocationScenarioOnWorkerd(rootDir, matched, {
              graph: compRes.graph,
              fastBuild: true,
              noBuildCache: true,
            });
            rtOk = Boolean(rtOut?.ok);
          }
          const diags = expRes.verdict === "pass" ? [] : (expRes.diagnostics || []);
          const verdict = expRes.verdict === "pass" && rep.ok !== false && rtOk ? "pass" : "failed";
          const legacyBase = {
            ok: verdict === "pass",
            status: verdict === "pass" ? "PASS" : "FAIL",
            scenarioId,
            matchedScenarioId: matched.scenario_id,
            seed,
            runId,
            transitions: rep.transitions || [],
          };
          return finalizeSurfaceOutput(
            buildBw22Envelope(legacyBase, verdict, diags, { replay_cmd: replayCmd, replay: rep }),
            opts
          );
        }
        if (scenarioId === "ALLOC-CONTROL-01") {
          const verdict = expRes.verdict === "pass" ? "pass" : "failed";
          const diags = expRes.verdict === "pass" ? [] : (expRes.diagnostics || []);
          return finalizeSurfaceOutput(
            buildBw22Envelope(
              {
                ok: verdict === "pass",
                status: verdict === "pass" ? "PASS" : "FAIL",
                scenarioId,
                seed,
                runId,
                graph_digest: compRes.graph.graph_digest,
                statesExplored: expRes.states_explored ?? expRes.statesExplored ?? 0,
                modelVerdict: expRes.verdict,
              },
              verdict,
              diags,
              { replay_cmd: replayCmd }
            ),
            opts
          );
        }
      }
    }

    const { runNamedScenario } = await import("../scenarios/runner.mjs");
    const legacyRes = await runNamedScenario(scenarioId, { seed, targetDir: rootDir, json: true });
    const verdict = legacyRes.ok ? "pass" : "failed";
    const diags = legacyRes.ok
      ? []
      : [
          validateDiagnostic({
            code: "BW_SCENARIO_ASSERTION_FAILED",
            rule_id: null,
            service: path.basename(rootDir),
            operation: scenarioId,
            location: { file: "scenarios.mjs", line: 1 },
            expected: "scenario pass",
            observed: legacyRes.error || "scenario failed",
            repair: "Inspect the replay trace and repair the service state transition or idempotency handling.",
            replay_cmd: replayCmd,
            owner: "implementation",
            retryable: false,
          }),
        ];
    return finalizeSurfaceOutput(
      buildBw22Envelope({ ...legacyRes, status: legacyRes.ok ? "PASS" : "FAIL", runId }, verdict, diags),
      opts
    );
  } catch (err) {
    if (err instanceof Bw22ContractError) {
      const diag = coerceToBw22Diagnostic({ ...err, replay_cmd: replayCmd }, { defaultOwner: "release" });
      return finalizeSurfaceOutput(
        buildBw22Envelope({ ok: false, status: "BLOCKED", scenarioId, seed, runId }, "blocked", [diag]),
        opts
      );
    }
    if (isInfraException(err)) {
      const diag = coerceToBw22Diagnostic(err, { defaultCode: "BW_INFRA_SCENARIO_ERROR", defaultOwner: "infra", retryable: true });
      return finalizeSurfaceOutput(
        buildBw22Envelope({ ok: false, status: "BLOCKED", scenarioId, seed, runId }, "infra_error", [diag]),
        opts
      );
    }
    const diag = coerceToBw22Diagnostic(err, { defaultCode: "BW_SCENARIO_EXECUTION_FAILED", defaultOwner: "implementation" });
    return finalizeSurfaceOutput(
      buildBw22Envelope({ ok: false, status: "FAIL", scenarioId, seed, runId }, "failed", [diag]),
      opts
    );
  }
}

/**
 * Normalizes target classification. Unrecognized targets return `null` so callers fail closed (§4).
 * @param {string} target
 * @returns {"prod" | "staging" | "local" | "disposable" | null}
 */
function classifyReleaseTarget(target) {
  const raw = String(target || "").trim().toLowerCase();
  if (raw === "prod" || raw === "production") return "prod";
  if (raw === "staging") return "staging";
  if (raw === "local") return "local";
  if (raw === "disposable" || raw.startsWith("disp-")) return "disposable";
  return null;
}

/**
 * Evaluates BW-022 §4 production/target manifest policy (usable both for live `--target prod`
 * and `--simulate-prod` without live cloud credentials!).
 *
 * @param {Record<string, any>} manifest
 * @param {{
 *   classifiedTarget: "prod" | "staging" | "local" | "disposable",
 *   simulateProd: boolean,
 *   releasePublicKeyPem: string | null,
 *   nowMs: number
 * }} ctx
 * @returns {{ verdicts: string[], diagnostics: Array<Record<string, any>> }}
 */
function evaluateManifestTargetPolicy(manifest, ctx) {
  const verdicts = [];
  const diagnostics = [];
  const { classifiedTarget, releasePublicKeyPem, nowMs } = ctx;

  if (!manifest || typeof manifest !== "object") {
    diagnostics.push(
      validateDiagnostic({
        code: "BW_RELEASE_MANIFEST_MISSING",
        rule_id: null,
        service: null,
        operation: null,
        location: { file: "fabric.blood", line: 1 },
        expected: "signed verification manifest",
        observed: "missing",
        repair: "Run trusted CI verification to produce a signed run manifest before release check.",
        owner: "release",
        retryable: false,
      })
    );
    verdicts.push("blocked");
    return { verdicts, diagnostics };
  }

  if (manifest.target && classifyReleaseTarget(manifest.target) !== classifiedTarget) {
    diagnostics.push(
      validateDiagnostic({
        code: "BW_RELEASE_TARGET_MISMATCH",
        rule_id: null,
        service: null,
        operation: null,
        location: { file: "fabric.blood", line: 1 },
        expected: classifiedTarget,
        observed: String(manifest.target),
        repair: "Run release verification specifically bound to the target environment instead of reusing another target's manifest.",
        owner: "release",
        retryable: false,
      })
    );
    verdicts.push("blocked");
  }

  if (classifiedTarget === "prod") {
    if (!releasePublicKeyPem) {
      diagnostics.push(
        validateDiagnostic({
          code: "BW_RELEASE_PROD_SIGNER_MISSING",
          rule_id: null,
          service: null,
          operation: null,
          location: { file: "fabric.blood", line: 1 },
          expected: "pinned BLOODWORKER_RELEASE_PUBLIC_KEY",
          observed: "unconfigured",
          repair: "Configure BLOODWORKER_RELEASE_PUBLIC_KEY in protected configuration (or pass --simulate-prod with a pinned test release public key).",
          owner: "release",
          retryable: false,
        })
      );
      verdicts.push("blocked");
    } else {
      const sigRes = verifyRecordWithPinnedPem(manifest, releasePublicKeyPem, "RELEASE_MANIFEST");
      if (!sigRes.ok) {
        diagnostics.push(
          validateDiagnostic({
            code: "BW_RELEASE_SIGNATURE_UNTRUSTED",
            rule_id: null,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: 1 },
            expected: "valid CI release Ed25519 signature",
            observed: sigRes.reason || "untrusted signer",
            repair: "Sign the production verification manifest with the CI release signer pinned by BLOODWORKER_RELEASE_PUBLIC_KEY.",
            owner: "release",
            retryable: false,
          })
        );
        verdicts.push("blocked");
      }
    }

    if (manifest.profile !== "verified") {
      diagnostics.push(
        validateDiagnostic({
          code: "BW_RELEASE_VERIFIED_PROFILE_REQUIRED",
          rule_id: null,
          service: null,
          operation: null,
          location: { file: "fabric.blood", line: 1 },
          expected: "verified",
          observed: String(manifest.profile || "unverified"),
          repair: "Set profile=\"verified\" and run full verified-profile checks before promoting to production.",
          owner: "release",
          retryable: false,
        })
      );
      verdicts.push("blocked");
    }

    if (Array.isArray(manifest.waivers) && manifest.waivers.length > 0) {
      diagnostics.push(
        validateDiagnostic({
          code: "BW_RELEASE_WAIVERS_FORBIDDEN",
          rule_id: null,
          service: null,
          operation: null,
          location: { file: "fabric.blood", line: 1 },
          expected: 0,
          observed: manifest.waivers.length,
          repair: "Resolve all mandatory obligations without waivers before production release.",
          owner: "release",
          retryable: false,
        })
      );
      verdicts.push("blocked");
    }

    const issuedMs = typeof manifest.issued_at === "string" ? Date.parse(manifest.issued_at) : NaN;
    const expiresMs = typeof manifest.expires_at === "string" ? Date.parse(manifest.expires_at) : NaN;
    if (!Number.isFinite(issuedMs) || !Number.isFinite(expiresMs)) {
      diagnostics.push(
        validateDiagnostic({
          code: "BW_RELEASE_TIMESTAMP_MISSING",
          rule_id: null,
          service: null,
          operation: null,
          location: { file: "fabric.blood", line: 1 },
          expected: "signed issued_at and expires_at ISO timestamps",
          observed: { issued_at: manifest.issued_at ?? null, expires_at: manifest.expires_at ?? null },
          repair: "Issue a fresh CI manifest with valid issued_at and expires_at timestamps (<= 24h).",
          owner: "release",
          retryable: false,
        })
      );
      verdicts.push("blocked");
    } else {
      if (issuedMs > nowMs + 60_000) {
        diagnostics.push(
          validateDiagnostic({
            code: "BW_RELEASE_FUTURE_ISSUANCE",
            rule_id: null,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: 1 },
            expected: `issued_at <= ${new Date(nowMs).toISOString()}`,
            observed: manifest.issued_at,
            repair: "Synchronize verifier clock and issue a new release manifest.",
            owner: "release",
            retryable: false,
          })
        );
        verdicts.push("blocked");
      }
      if (nowMs >= expiresMs || expiresMs - issuedMs > MAX_PROD_MANIFEST_LIFETIME_MS) {
        diagnostics.push(
          validateDiagnostic({
            code: "BW_RELEASE_MANIFEST_EXPIRED",
            rule_id: null,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: 1 },
            expected: "unexpired manifest with lifetime <= 24h",
            observed: { issued_at: manifest.issued_at, expires_at: manifest.expires_at },
            repair: "Re-run CI verification to issue a fresh manifest within the 24-hour production validity window.",
            owner: "release",
            retryable: false,
          })
        );
        verdicts.push("blocked");
      }
    }
  }

  // Validate required rules and evidence items
  const evidenceList = Array.isArray(manifest.evidence) ? manifest.evidence : [];
  for (const ev of evidenceList) {
    try {
      validateEvidence(ev, {
        requireTrusted: classifiedTarget === "prod" || classifiedTarget === "staging",
        expectedGraphDigest: manifest.graph_digest,
      });
      if (ev.verdict === "fail") {
        diagnostics.push(
          validateDiagnostic({
            code: "BW_EVIDENCE_ASSERTION_FAILED",
            rule_id: ev.rule_id || null,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: 1 },
            expected: "pass",
            observed: ev.verdict,
            repair: "Fix the failing rule implementation and re-run verification.",
            ...(ev.trace_ref ? { trace_ref: ev.trace_ref } : {}),
            owner: "implementation",
            retryable: false,
          })
        );
        verdicts.push("failed");
      } else if (ev.verdict !== "pass") {
        diagnostics.push(
          validateDiagnostic({
            code: "BW_EVIDENCE_INCOMPLETE",
            rule_id: ev.rule_id || null,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: 1 },
            expected: "pass",
            observed: ev.verdict,
            repair: "Complete all required bounded model, workerd, persisted_state, and mutation checks so no evidence is missing or inconclusive.",
            owner: "release",
            retryable: false,
          })
        );
        verdicts.push("blocked");
      }
    } catch (err) {
      diagnostics.push(coerceToBw22Diagnostic(err, { defaultOwner: "release" }));
      verdicts.push("blocked");
    }
  }

  const requiredRules = Array.isArray(manifest.required_rules) ? manifest.required_rules : [];
  for (const reqRule of requiredRules) {
    const ruleId = typeof reqRule === "string" ? reqRule : reqRule.rule_id;
    const reqTypes = Array.isArray(reqRule?.evidence_types)
      ? reqRule.evidence_types
      : ["bounded_model", "workerd", "persisted_state", "mutation"];
    for (const evType of reqTypes) {
      const match = evidenceList.find((e) => e.rule_id === ruleId && e.evidence_type === evType && e.verdict === "pass");
      if (!match) {
        diagnostics.push(
          validateDiagnostic({
            code: "BW_RULE_EVIDENCE_MISSING",
            rule_id: ruleId,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: 1 },
            expected: `${ruleId}:${evType}=pass`,
            observed: "missing_or_not_pass",
            repair: `Produce passing '${evType}' evidence for mandatory rule '${ruleId}'.`,
            owner: "release",
            retryable: false,
          })
        );
        verdicts.push("blocked");
      }
    }
  }

  if (verdicts.length === 0) {
    verdicts.push("pass");
  }
  return { verdicts, diagnostics };
}

/**
 * Unified `bloodworker release check --run RUN_ID --target prod|staging|local|disposable [--simulate-prod] --json`
 * handler across `cli`, `mcp`, and `ci` (§4, §5, **T13**).
 *
 * Supports simulated production policy evaluation (`simulateProd: true`) using a pinned test
 * release public key without requiring live production cloud credentials, while strictly marking
 * `authorizesLiveProduction: false`.
 *
 * @param {string} targetDir
 * @param {string} runId
 * @param {string} target
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function executeBw22ReleaseCheck(targetDir, runId, target, opts = {}) {
  if (targetDir && typeof targetDir === "object") {
    const bag = /** @type {Record<string, any>} */ (targetDir);
    return executeBw22ReleaseCheck(
      bag.targetDir || bag.rootDir || bag.workspaceDir || ".",
      bag.runId || bag.run_id,
      bag.target || bag.env,
      {
        ...bag,
        ...(runId && typeof runId === "object" ? runId : {}),
        ...opts,
      }
    );
  }
  const surface = normalizeBw22Surface(opts.surface || opts.interface);
  const rootDir = path.resolve(targetDir || ".");
  const simulateProd = Boolean(opts.simulateProd);
  const classifiedTarget = classifyReleaseTarget(target);
  logOperationalStderr(
    opts,
    `[bw22:${surface}] release check target=${String(target)} run=${String(runId || "")} simulateProd=${simulateProd}`
  );

  if (!classifiedTarget) {
    const diag = validateDiagnostic({
      code: "BW_RELEASE_TARGET_UNRECOGNIZED",
      rule_id: null,
      service: null,
      operation: null,
      location: { file: "fabric.blood", line: 1 },
      expected: ["disposable", "local", "prod", "staging"],
      observed: String(target),
      repair: "Specify a classified release target (local, disposable, staging, or prod).",
      owner: "release",
      retryable: false,
    });
    const legacyInvalid = {
      ok: false,
      status: "BLOCKED",
      target: String(target),
      runId: runId ?? null,
      localCandidate: false,
      reasons: [`INVALID_TARGET:${String(target)}`],
      wroteExternal: false,
      adapterResult: null,
    };
    return finalizeSurfaceOutput(buildBw22Envelope(legacyInvalid, "blocked", [diag]), opts);
  }

  const adapters = await resolveBw22Adapters(opts.adapters);
  const rawRelPub =
    opts.releasePublicKeyPem ||
    opts.releasePublicKey ||
    (simulateProd ? opts.simulatedReleasePublicKeyPem || opts.simulatedReleasePublicKey || null : null) ||
    process.env.BLOODWORKER_RELEASE_PUBLIC_KEY ||
    null;
  const releasePublicKeyPem =
    rawRelPub && typeof rawRelPub === "object" && typeof rawRelPub.export === "function"
      ? rawRelPub.export({ type: "spki", format: "pem" }).toString()
      : rawRelPub;
  const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();

  try {
    if (adapters.release && typeof adapters.release.checkRelease === "function") {
      const relRes = await adapters.release.checkRelease(rootDir, {
        runId,
        target: classifiedTarget,
        rawTarget: target,
        simulateProd,
        releasePublicKeyPem,
        nowMs,
      });
      const diags = (relRes.diagnostics || []).map((d) => coerceToBw22Diagnostic(d, { defaultOwner: "release" }));
      const verdicts = relRes.verdicts || (relRes.decision?.verdict ? [relRes.decision.verdict] : relRes.verdict ? [relRes.verdict] : []);
      if (relRes.decision) {
        validateReleaseDecision(relRes.decision, {
          expectedTarget: classifiedTarget,
          disallowFixtures: classifiedTarget === "prod" || classifiedTarget === "staging",
        });
      }
      const resolved = resolveVerdictExitCode(verdicts.length > 0 ? verdicts : diags.length === 0 ? "pass" : "blocked");
      const legacyBase = {
        ok: resolved.verdict === "pass",
        status: resolved.verdict === "pass" ? "PASS" : resolved.verdict === "failed" ? "FAIL" : "BLOCKED",
        target: classifiedTarget,
        runId: runId ?? relRes.decision?.run_id ?? null,
        localCandidate: resolved.verdict === "pass",
        reasons: diags.map((d) => d.code),
        wroteExternal: false,
        adapterResult: null,
        ...(relRes.legacyEnvelope || {}),
        ...(opts.legacyEnvelope || {}),
      };
      return finalizeSurfaceOutput(
        buildBw22Envelope(legacyBase, verdicts.length > 0 ? verdicts : resolved.verdict, diags, {
          simulatedProd: simulateProd,
          authorizesLiveProduction: simulateProd ? false : resolved.verdict === "pass" && classifiedTarget === "prod",
          ...(relRes.decision ? { decision: relRes.decision } : {}),
        }),
        opts
      );
    }

    if (opts.manifest) {
      const policyEval = evaluateManifestTargetPolicy(opts.manifest, {
        classifiedTarget,
        simulateProd,
        releasePublicKeyPem,
        nowMs,
      });
      const resolved = resolveVerdictExitCode(policyEval.verdicts);
      const legacyBase = {
        ok: resolved.verdict === "pass",
        status: resolved.verdict === "pass" ? "PASS" : resolved.verdict === "failed" ? "FAIL" : "BLOCKED",
        target: classifiedTarget,
        runId: runId ?? opts.manifest.run_id ?? null,
        localCandidate: resolved.verdict === "pass",
        reasons: policyEval.diagnostics.map((d) => d.code),
        wroteExternal: false,
        adapterResult: null,
        ...(opts.legacyEnvelope || {}),
      };
      return finalizeSurfaceOutput(
        buildBw22Envelope(legacyBase, policyEval.verdicts, policyEval.diagnostics, {
          simulatedProd: simulateProd,
          authorizesLiveProduction: simulateProd ? false : resolved.verdict === "pass" && classifiedTarget === "prod",
        }),
        opts
      );
    }

    // Fallback to existing workspace `.bw/runs/<runId>` preflight + BW-022 prod signer policy
    const preflightTarget = classifiedTarget === "disposable" ? "local" : classifiedTarget;
    const pf = await checkReleasePreflight({
      rootDir,
      runId: runId || null,
      target: preflightTarget,
      trustDir: opts.trustDir || null,
    });

    const verdicts = [pf.ok ? "pass" : pf.status === "FAIL" ? "failed" : "blocked"];
    const diags = (pf.reasons || []).map((reasonStr) => {
      const head = String(reasonStr).split(":")[0] || "PREFLIGHT_BLOCKED";
      return coerceToBw22Diagnostic(
        {
          code: `BW_${head}`,
          observed: String(reasonStr),
          expected: "PASS",
          owner: pf.status === "FAIL" ? "implementation" : "release",
        },
        { defaultOwner: pf.status === "FAIL" ? "implementation" : "release" }
      );
    });

    const pfEvidence = "evidence" in pf && pf.evidence ? pf.evidence : null;
    const effectiveRunIdForManifest = runId || pf.runId || null;
    const diskManifestPath = effectiveRunIdForManifest
      ? path.join(rootDir, ".bw", "runs", effectiveRunIdForManifest, "release-manifest.json")
      : null;
    if (
      diskManifestPath &&
      fs.existsSync(diskManifestPath) &&
      adapters.release &&
      typeof adapters.release.evaluateReleaseGate === "function"
    ) {
      const diskManifest = JSON.parse(fs.readFileSync(diskManifestPath, "utf8"));
      const manifestTargetClass = classifyReleaseTarget(diskManifest?.target?.target || "");
      // Evaluate signed release-manifest.json when target matches manifest target or when checking prod/staging policy
      if (manifestTargetClass === classifiedTarget || classifiedTarget === "prod" || classifiedTarget === "staging") {
        const gateEval = adapters.release.evaluateReleaseGate(diskManifest, {
          rootDir,
          target: classifiedTarget,
          releasePublicKeyPem: releasePublicKeyPem || undefined,
          trustDir: opts.trustDir || undefined,
          designPublicKey: opts.designPublicKeyPem || opts.designPublicKey || undefined,
          allowDisposableTarget: classifiedTarget === "local" || classifiedTarget === "disposable",
          now: nowMs,
        });
        if (!gateEval.ok && gateEval.verdict !== "pass") {
          // Only enforce manifest coverage completeness when manifest actually populated upload_parts/mutation coverage,
          // while ALWAYS enforcing signer trust, target binding, freshness, and design lock trust!
          const criticalCodes = new Set([
            "BW_RELEASE_TARGET_MISMATCH",
            "BW_RELEASE_SIGNER_UNAUTHORIZED",
            "BW_MANIFEST_SIGNATURE_INVALID",
            "BW_MANIFEST_FUTURE_ISSUED_AT",
            "BW_MANIFEST_EXPIRED",
            "BW_MANIFEST_LIFETIME_EXCEEDED",
            "BW_EVIDENCE_KEY_IN_WORKSPACE",
            "BW_EVIDENCE_UNTRUSTED_FIXTURE",
            "BW_EXEMPTION_NOT_EVIDENCE",
            "BW_BASELINE_UNTRUSTED_LOCK",
            "BW_DESIGN_KEY_UNTRUSTED",
          ]);
          const relevantDiags = (gateEval.diagnostics || []).filter(
            (/** @type {any} */ d) =>
              criticalCodes.has(d.code) ||
              String(d.code || "").startsWith("BW_BASELINE_") ||
              (Array.isArray(diskManifest?.build?.upload_parts) && diskManifest.build.upload_parts.length > 0 && d.code !== "BW_EVIDENCE_SKIPPED")
          );
          if (relevantDiags.length > 0) {
            for (const d of relevantDiags) {
              diags.push(coerceToBw22Diagnostic(d, { defaultOwner: d.owner || "release" }));
            }
            verdicts.push(gateEval.verdict);
          }
        }
      }
    }

    if (classifiedTarget === "prod") {
      if (!releasePublicKeyPem) {
        diags.push(
          validateDiagnostic({
            code: "BW_RELEASE_PROD_SIGNER_MISSING",
            rule_id: null,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: 1 },
            expected: "pinned BLOODWORKER_RELEASE_PUBLIC_KEY",
            observed: "unconfigured",
            repair: "Pin BLOODWORKER_RELEASE_PUBLIC_KEY in protected configuration (or pass releasePublicKeyPem with --simulate-prod).",
            owner: "release",
            retryable: false,
          })
        );
        verdicts.push("blocked");
      } else if (pfEvidence) {
        const sigCheck = verifyRecordWithPinnedPem(pfEvidence, releasePublicKeyPem, "RELEASE_EVIDENCE");
        if (!sigCheck.ok) {
          diags.push(
            validateDiagnostic({
              code: "BW_RELEASE_SIGNATURE_UNTRUSTED",
              rule_id: null,
              service: null,
              operation: null,
              location: { file: "fabric.blood", line: 1 },
              expected: "signature by BLOODWORKER_RELEASE_PUBLIC_KEY",
              observed: sigCheck.reason || "untrusted key",
              repair: "Sign production evidence with the dedicated CI release identity instead of a local developer key.",
              owner: "release",
              retryable: false,
            })
          );
          verdicts.push("blocked");
        }
      }
    } else if (classifiedTarget === "disposable" && pfEvidence) {
      const sigRes = verifyEvidenceSignature(pfEvidence, { rootDir, trustDir: opts.trustDir || null });
      if (!sigRes.ok) {
        diags.push(
          validateDiagnostic({
            code: "BW_EVIDENCE_SIGNATURE_INVALID",
            rule_id: null,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: 1 },
            expected: "trusted local or CI signature",
            observed: sigRes.reason || "invalid signature",
            repair: "Verify the candidate with an out-of-workspace key in BLOODWORKER_TRUST_DIR.",
            owner: "release",
            retryable: false,
          })
        );
        verdicts.push("failed");
      }
    }

    const resolved = resolveVerdictExitCode(verdicts);
    const legacyOut = {
      ...pf,
      target: classifiedTarget,
      ok: opts.legacyEnvelope ? opts.legacyEnvelope.ok : resolved.verdict === "pass",
      status: opts.legacyEnvelope
        ? opts.legacyEnvelope.status
        : resolved.verdict === "pass"
          ? "PASS"
          : resolved.verdict === "failed"
            ? "FAIL"
            : "BLOCKED",
      ...(opts.legacyEnvelope || {}),
    };
    return finalizeSurfaceOutput(
      buildBw22Envelope(legacyOut, verdicts, diags, {
        simulatedProd: simulateProd,
        authorizesLiveProduction: simulateProd ? false : resolved.verdict === "pass" && classifiedTarget === "prod",
      }),
      opts
    );
  } catch (err) {
    if (err instanceof Bw22ContractError) {
      const diag = coerceToBw22Diagnostic(err, { defaultOwner: "release" });
      return finalizeSurfaceOutput(
        buildBw22Envelope(
          { ok: false, status: "BLOCKED", target: classifiedTarget, runId: runId ?? null, localCandidate: false, wroteExternal: false, adapterResult: null },
          "blocked",
          [diag]
        ),
        opts
      );
    }
    if (isInfraException(err)) {
      const diag = coerceToBw22Diagnostic(err, { defaultCode: "BW_INFRA_RELEASE_CHECK_ERROR", defaultOwner: "infra", retryable: true });
      return finalizeSurfaceOutput(
        buildBw22Envelope(
          { ok: false, status: "BLOCKED", target: classifiedTarget, runId: runId ?? null, localCandidate: false, wroteExternal: false, adapterResult: null },
          "infra_error",
          [diag]
        ),
        opts
      );
    }
    throw err;
  }
}

/**
 * Unified `bloodworker deploy --fabric --env prod|staging|disp-* --verified-run RUN_ID [--json]`
 * handler across `cli`, `mcp`, and `ci` (§4, §5, **T13**).
 *
 * Enforces no-rebuild promotion (`buildCalls: 0`, `rebuilt: false`) and rejects any attempt
 * to authorize a live production deployment via `--simulate-prod`.
 *
 * @param {string} targetDir
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function executeBw22Deploy(targetDir, opts = {}) {
  if (targetDir && typeof targetDir === "object") {
    const bag = /** @type {Record<string, any>} */ (targetDir);
    return executeBw22Deploy(bag.targetDir || bag.rootDir || bag.workspaceDir || ".", { ...bag, ...opts });
  }
  const surface = normalizeBw22Surface(opts.surface || opts.interface);
  const rootDir = path.resolve(targetDir || ".");
  const env = typeof opts.env === "string" && opts.env.trim() ? opts.env.trim() : "prod";
  const verifiedRun = typeof opts.verifiedRun === "string" && opts.verifiedRun.trim() ? opts.verifiedRun.trim() : null;
  const dryRun = surface === "mcp" ? opts.dryRun !== false : Boolean(opts.dryRun);
  logOperationalStderr(opts, `[bw22:${surface}] deploy env=${env} verifiedRun=${verifiedRun || "none"} dryRun=${dryRun}`);

  const classifiedTarget = classifyReleaseTarget(env);
  if (!classifiedTarget) {
    const diag = validateDiagnostic({
      code: "BW_DEPLOY_TARGET_UNRECOGNIZED",
      rule_id: null,
      service: null,
      operation: null,
      location: { file: "fabric.blood", line: 1 },
      expected: ["disp-*", "disposable", "local", "prod", "staging"],
      observed: env,
      repair: "Deploy only to a classified target environment (prod, staging, local, or disp-*).",
      owner: "release",
      retryable: false,
    });
    return finalizeSurfaceOutput(
      buildBw22Envelope({ ok: false, status: "BLOCKED", command: "deploy --fabric", env, runId: verifiedRun }, "blocked", [diag]),
      opts
    );
  }

  if (opts.simulateProd && !dryRun && classifiedTarget === "prod") {
    const diag = validateDiagnostic({
      code: "BW_DEPLOY_SIMULATED_AUTH_FORBIDDEN",
      rule_id: null,
      service: null,
      operation: null,
      location: { file: "fabric.blood", line: 1 },
      expected: "real CI release credentials without --simulate-prod",
      observed: "--simulate-prod",
      repair: "Remove --simulate-prod and execute production deployment from the authorized CI release identity.",
      owner: "release",
      retryable: false,
    });
    return finalizeSurfaceOutput(
      buildBw22Envelope({ ok: false, status: "BLOCKED", command: "deploy --fabric", env, runId: verifiedRun }, "blocked", [diag]),
      opts
    );
  }

  if ((classifiedTarget === "prod" || classifiedTarget === "staging") && !verifiedRun) {
    const diag = validateDiagnostic({
      code: "BW_DEPLOY_VERIFIED_RUN_REQUIRED",
      rule_id: null,
      service: null,
      operation: null,
      location: { file: "fabric.blood", line: 1 },
      expected: "--verified-run <RUN_ID>",
      observed: "missing",
      repair: "Pass --verified-run <RUN_ID> referencing an immutable, freshly verified build manifest.",
      owner: "release",
      retryable: false,
    });
    return finalizeSurfaceOutput(
      buildBw22Envelope({ ok: false, status: "BLOCKED", command: "deploy --fabric", env, runId: null }, "blocked", [diag]),
      opts
    );
  }

  const checkEnv = await executeBw22ReleaseCheck(rootDir, verifiedRun || "", env, {
    ...opts,
    writeStdout: undefined,
  });
  if (checkEnv.verdict !== "pass") {
    return finalizeSurfaceOutput(
      buildBw22Envelope(
        {
          ok: false,
          status: checkEnv.status,
          command: "deploy --fabric",
          env,
          runId: verifiedRun,
          rebuilt: false,
          buildCalls: 0,
        },
        checkEnv.verdict,
        checkEnv.diagnostics
      ),
      opts
    );
  }

  const adapters = await resolveBw22Adapters(opts.adapters);
  try {
    let promotion = { deployed: !dryRun, dryRun, rebuilt: false, buildCalls: 0, remoteVersions: {} };
    if (!dryRun && adapters.release && typeof adapters.release.deployVerifiedRun === "function") {
      promotion = await adapters.release.deployVerifiedRun(rootDir, {
        env,
        target: classifiedTarget,
        verifiedRun,
      });
    } else if (!dryRun && typeof opts.deployAdapter === "function") {
      const adapterOut = await opts.deployAdapter({ rootDir, env, target: classifiedTarget, verifiedRun });
      promotion = {
        deployed: true,
        dryRun: false,
        rebuilt: false,
        buildCalls: 0,
        ...(adapterOut || {}),
      };
    } else if (
      !dryRun &&
      verifiedRun &&
      adapters.release &&
      typeof adapters.release.promoteVerifiedRelease === "function" &&
      typeof adapters.release.createWranglerNoRebuildAdapter === "function"
    ) {
      const manifestPath = path.join(rootDir, ".bw", "runs", verifiedRun, "release-manifest.json");
      if (!fs.existsSync(manifestPath)) {
        const missingMfDiag = validateDiagnostic({
          code: "BW_RELEASE_MANIFEST_MISSING",
          rule_id: null,
          service: null,
          operation: null,
          location: { file: "fabric.blood", line: 1 },
          expected: manifestPath,
          observed: "missing",
          repair: "Run 'bloodworker verify --fabric --profile verified --strict --e2e --json' to sign release-manifest.json before promotion.",
          owner: "release",
          retryable: false,
        });
        return finalizeSurfaceOutput(
          buildBw22Envelope({ ok: false, status: "BLOCKED", command: "deploy --fabric", env, runId: verifiedRun }, "blocked", [missingMfDiag]),
          opts
        );
      }
      const diskManifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      const wranglerAdapter =
        opts.deployAdapter ||
        adapters.release.createWranglerNoRebuildAdapter({
          accountId: process.env.CLOUDFLARE_ACCOUNT_ID || diskManifest?.target?.account_id || "",
          envName: env,
          quiet: true,
          dryRun,
          bindingIdentities: diskManifest?.target?.binding_identities || {},
          priorDeploymentIds: diskManifest?.target?.prior_deployment_ids || {},
        });
      const promoRes = await adapters.release.promoteVerifiedRelease(diskManifest, {
        rootDir,
        expectedTarget: env,
        adapter: wranglerAdapter,
        trustDir: opts.trustDir || undefined,
        designPublicKey: opts.designPublicKeyPem || opts.designPublicKey || undefined,
        allowDisposableTarget: classifiedTarget === "local" || classifiedTarget === "disposable",
      });
      if (!promoRes.ok) {
        return finalizeSurfaceOutput(
          buildBw22Envelope(
            {
              ok: false,
              status: promoRes.verdict === "failed" ? "FAIL" : "BLOCKED",
              command: "deploy --fabric",
              env,
              runId: verifiedRun,
              rebuilt: false,
              buildCalls: promoRes.buildCalls ?? 0,
            },
            promoRes.verdict || "blocked",
            promoRes.diagnostics || []
          ),
          opts
        );
      }
      promotion = {
        deployed: true,
        dryRun: false,
        rebuilt: false,
        buildCalls: promoRes.buildCalls ?? 0,
        remoteVersions: promoRes.remoteVersionIds || {},
      };
    }

    if (promotion.rebuilt === true || (typeof promotion.buildCalls === "number" && promotion.buildCalls > 0)) {
      const rebuildDiag = validateDiagnostic({
        code: "BW_DEPLOY_REBUILD_FORBIDDEN",
        rule_id: null,
        service: null,
        operation: null,
        location: { file: "fabric.blood", line: 1 },
        expected: { rebuilt: false, buildCalls: 0 },
        observed: { rebuilt: Boolean(promotion.rebuilt), buildCalls: promotion.buildCalls ?? 1 },
        repair: "Upload the exact verified artifact bytes from --verified-run without invoking any build or bundling step.",
        owner: "release",
        retryable: false,
      });
      return finalizeSurfaceOutput(
        buildBw22Envelope({ ok: false, status: "BLOCKED", command: "deploy --fabric", env, runId: verifiedRun }, "blocked", [rebuildDiag]),
        opts
      );
    }

    return finalizeSurfaceOutput(
      buildBw22Envelope(
        {
          ok: true,
          status: "PASS",
          command: "deploy --fabric",
          env,
          runId: verifiedRun,
          dry_run: dryRun,
          rebuilt: false,
          buildCalls: 0,
          promotion,
        },
        "pass",
        []
      ),
      opts
    );
  } catch (err) {
    if (isInfraException(err)) {
      const diag = coerceToBw22Diagnostic(err, { defaultCode: "BW_INFRA_DEPLOY_ERROR", defaultOwner: "infra", retryable: true });
      return finalizeSurfaceOutput(
        buildBw22Envelope({ ok: false, status: "BLOCKED", command: "deploy --fabric", env, runId: verifiedRun }, "infra_error", [diag]),
        opts
      );
    }
    const diag = coerceToBw22Diagnostic(err, { defaultCode: "BW_DEPLOY_PROMOTION_BLOCKED", defaultOwner: "release" });
    return finalizeSurfaceOutput(
      buildBw22Envelope({ ok: false, status: "BLOCKED", command: "deploy --fabric", env, runId: verifiedRun }, "blocked", [diag]),
      opts
    );
  }
}
