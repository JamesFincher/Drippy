import fs from "node:fs";
import path from "node:path";
import { canonicalJson } from "./ir.mjs";

export const DESIGN_LOCK_REL_PATH = path.join(".bloodworker", "design.lock");
const VALID_LOCK_STATUSES = new Set(["approved", "draft"]);
const DIGEST_RE = /^[a-f0-9]{64}$/;

export class DesignLockError extends Error {
  constructor(code, message, details = null) {
    super(`[${code}] ${message}`);
    this.name = "DesignLockError";
    this.code = code;
    this.details = details;
  }
}

export function resolveDesignLockPath(rootDir) {
  return path.join(path.resolve(rootDir), DESIGN_LOCK_REL_PATH);
}

/**
 * Reads and validates `.bloodworker/design.lock`.
 * Returns `null` if the lock file does not exist.
 */
export function readDesignLock(rootDir) {
  const lockPath = resolveDesignLockPath(rootDir);
  if (!fs.existsSync(lockPath)) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch (err) {
    throw new DesignLockError("DESIGN_LOCK_INVALID_JSON", `Failed to parse ${DESIGN_LOCK_REL_PATH}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new DesignLockError("DESIGN_LOCK_INVALID", `${DESIGN_LOCK_REL_PATH} must be a JSON object`);
  }
  if (!VALID_LOCK_STATUSES.has(parsed.status)) {
    throw new DesignLockError(
      "DESIGN_LOCK_INVALID_STATUS",
      `Invalid design.lock status '${parsed.status}' (expected 'approved' or 'draft')`
    );
  }
  if (typeof parsed.designDigest !== "string" || !DIGEST_RE.test(parsed.designDigest)) {
    throw new DesignLockError(
      "DESIGN_LOCK_INVALID_DIGEST",
      `Invalid design.lock designDigest '${parsed.designDigest}' (expected 64-char hex SHA-256)`
    );
  }
  if (parsed.obligations !== undefined && !Array.isArray(parsed.obligations)) {
    throw new DesignLockError("DESIGN_LOCK_INVALID", "design.lock obligations must be an array");
  }
  if (parsed.approvalHistory !== undefined && !Array.isArray(parsed.approvalHistory)) {
    throw new DesignLockError("DESIGN_LOCK_INVALID", "design.lock approvalHistory must be an array");
  }
  return {
    schemaVersion: parsed.schemaVersion || "1.0.0",
    status: parsed.status,
    designDigest: parsed.designDigest,
    obligations: parsed.obligations || [],
    approvalHistory: parsed.approvalHistory || [],
  };
}

/**
 * Writes a canonical `.bloodworker/design.lock` file.
 */
export function writeDesignLock(rootDir, lockData) {
  if (!lockData || !VALID_LOCK_STATUSES.has(lockData.status)) {
    throw new DesignLockError("DESIGN_LOCK_INVALID_STATUS", `Invalid status '${lockData?.status}'`);
  }
  if (typeof lockData.designDigest !== "string" || !DIGEST_RE.test(lockData.designDigest)) {
    throw new DesignLockError("DESIGN_LOCK_INVALID_DIGEST", `Invalid designDigest '${lockData?.designDigest}'`);
  }
  const lockPath = resolveDesignLockPath(rootDir);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const payload = {
    schemaVersion: lockData.schemaVersion || "1.0.0",
    status: lockData.status,
    designDigest: lockData.designDigest,
    obligations: Array.isArray(lockData.obligations) ? lockData.obligations : [],
    approvalHistory: Array.isArray(lockData.approvalHistory) ? lockData.approvalHistory : [],
  };
  fs.writeFileSync(lockPath, `${canonicalJson(payload)}\n`, "utf8");
  return lockPath;
}

function toStringSet(arr) {
  return new Set(Array.isArray(arr) ? arr.map((x) => String(x).trim()).filter(Boolean) : []);
}

function detectWeakening(lockedObligations, currentObligations) {
  const violations = [];
  const currentById = new Map();
  for (const ob of currentObligations || []) {
    if (ob && typeof ob.id === "string") {
      currentById.set(ob.id, ob);
    }
  }

  for (const locked of lockedObligations || []) {
    if (!locked || typeof locked.id !== "string") continue;
    const current = currentById.get(locked.id);
    if (!current) {
      violations.push({
        code: "OBLIGATION_REMOVED",
        obligationId: locked.id,
        message: `Locked obligation '${locked.id}' was removed without approval`,
      });
      continue;
    }

    if (locked.subject && current.subject !== locked.subject) {
      violations.push({
        code: "OBLIGATION_SUBJECT_CHANGED",
        obligationId: locked.id,
        message: `Locked obligation '${locked.id}' subject changed from '${locked.subject}' to '${current.subject}'`,
      });
    }

    if (locked.oracle && current.oracle !== locked.oracle) {
      violations.push({
        code: "OBLIGATION_ORACLE_CHANGED",
        obligationId: locked.id,
        message: `Locked obligation '${locked.id}' oracle changed from '${locked.oracle}' to '${current.oracle}'`,
      });
    }

    const lockedEvidence = toStringSet(locked.requiredEvidence || locked.evidence);
    const currentEvidence = toStringSet(current.requiredEvidence || current.evidence);
    for (const ev of lockedEvidence) {
      if (!currentEvidence.has(ev)) {
        violations.push({
          code: "OBLIGATION_EVIDENCE_WEAKENED",
          obligationId: locked.id,
          missing: ev,
          message: `Locked obligation '${locked.id}' dropped required evidence '${ev}'`,
        });
      }
    }

    const lockedScenarios = toStringSet(locked.scenarios);
    const currentScenarios = toStringSet(current.scenarios);
    for (const sc of lockedScenarios) {
      if (!currentScenarios.has(sc)) {
        violations.push({
          code: "OBLIGATION_SCENARIO_REMOVED",
          obligationId: locked.id,
          missing: sc,
          message: `Locked obligation '${locked.id}' dropped required scenario '${sc}'`,
        });
      }
    }

    const lockedMustReject = toStringSet(locked.mustReject || locked.must_reject);
    const currentMustReject = toStringSet(current.mustReject || current.must_reject);
    for (const mr of lockedMustReject) {
      if (!currentMustReject.has(mr)) {
        violations.push({
          code: "OBLIGATION_MUST_REJECT_REMOVED",
          obligationId: locked.id,
          missing: mr,
          message: `Locked obligation '${locked.id}' dropped mustReject case '${mr}'`,
        });
      }
    }

    const lockedPolicy = locked.reviewPolicy || locked.review_policy || null;
    const currentPolicy = current.reviewPolicy || current.review_policy || null;
    if (lockedPolicy && lockedPolicy !== "none" && currentPolicy !== lockedPolicy) {
      violations.push({
        code: "OBLIGATION_REVIEW_POLICY_WEAKENED",
        obligationId: locked.id,
        message: `Locked obligation '${locked.id}' changed reviewPolicy from '${lockedPolicy}' to '${currentPolicy}'`,
      });
    }

    if (locked.bounds !== undefined && canonicalJson(locked.bounds) !== canonicalJson(current.bounds)) {
      violations.push({
        code: "OBLIGATION_BOUNDS_CHANGED",
        obligationId: locked.id,
        message: `Locked obligation '${locked.id}' changed bounds from '${canonicalJson(locked.bounds)}' to '${canonicalJson(current.bounds)}'`,
      });
    }

    const lockedAssumptions = toStringSet(locked.assumptions);
    const currentAssumptions = toStringSet(current.assumptions);
    for (const asmp of currentAssumptions) {
      if (!lockedAssumptions.has(asmp)) {
        violations.push({
          code: "OBLIGATION_ASSUMPTION_ADDED",
          obligationId: locked.id,
          assumption: asmp,
          message: `Locked obligation '${locked.id}' added unapproved assumption '${asmp}'`,
        });
      }
    }
    for (const asmp of lockedAssumptions) {
      if (!currentAssumptions.has(asmp)) {
        violations.push({
          code: "OBLIGATION_ASSUMPTION_CHANGED",
          obligationId: locked.id,
          assumption: asmp,
          message: `Locked obligation '${locked.id}' removed assumption '${asmp}'`,
        });
      }
    }
  }

  return violations;
}

/**
 * Verifies a compiled Design IR against `.bloodworker/design.lock`.
 * - Rejects unapproved obligation weakening (removed IDs, weakened evidence/oracle, missing scenarios, removed mustReject)
 * - Marks `status: "draft"` as `developmentOnly: true` and `releaseAllowed: false`
 * - Fails with `DESIGN_LOCK_DRAFT` when `opts.requireApproved` is true and lock is draft
 */
export function verifyDesignLock(rootDir, designIr, opts = {}) {
  const requireApproved = Boolean(opts.requireApproved);
  let lock;
  try {
    lock = opts.lockOverride !== undefined ? opts.lockOverride : readDesignLock(rootDir);
  } catch (err) {
    return {
      ok: false,
      code: err.code || "DESIGN_LOCK_INVALID",
      status: "invalid",
      developmentOnly: true,
      releaseAllowed: false,
      digestMatched: false,
      violations: [{ code: err.code || "DESIGN_LOCK_INVALID", message: err.message }],
      designDigest: designIr?.designDigest || null,
      lockedDigest: null,
    };
  }

  if (!lock) {
    const profile = designIr?.project?.profile || "legacy";
    if (requireApproved || profile === "verified") {
      return {
        ok: false,
        code: "DESIGN_LOCK_MISSING",
        status: "missing",
        developmentOnly: true,
        releaseAllowed: false,
        digestMatched: false,
        violations: [
          {
            code: "DESIGN_LOCK_MISSING",
            message: `Missing ${DESIGN_LOCK_REL_PATH} (required for verified profile or release verification)`,
          },
        ],
        designDigest: designIr?.designDigest || null,
        lockedDigest: null,
      };
    }
    return {
      ok: true,
      code: "DESIGN_UNLOCKED",
      status: "unlocked",
      developmentOnly: true,
      releaseAllowed: false,
      digestMatched: false,
      violations: [],
      designDigest: designIr?.designDigest || null,
      lockedDigest: null,
    };
  }

  const weakeningViolations = detectWeakening(lock.obligations, designIr?.obligations || []);
  if (weakeningViolations.length > 0) {
    return {
      ok: false,
      code: "DESIGN_LOCK_WEAKENED",
      status: lock.status,
      developmentOnly: lock.status === "draft",
      releaseAllowed: false,
      digestMatched: lock.designDigest === designIr?.designDigest,
      violations: weakeningViolations,
      designDigest: designIr?.designDigest || null,
      lockedDigest: lock.designDigest,
      approvalHistory: lock.approvalHistory,
    };
  }

  const digestMatched = lock.designDigest === designIr?.designDigest;

  if (lock.status === "draft") {
    if (requireApproved) {
      return {
        ok: false,
        code: "DESIGN_LOCK_DRAFT",
        status: "draft",
        developmentOnly: true,
        releaseAllowed: false,
        digestMatched,
        violations: [
          {
            code: "DESIGN_LOCK_DRAFT",
            message: "Design lock status is 'draft' (developmentOnly); an approved design.lock is required for release",
          },
        ],
        designDigest: designIr?.designDigest || null,
        lockedDigest: lock.designDigest,
        approvalHistory: lock.approvalHistory,
      };
    }
    return {
      ok: true,
      code: "DESIGN_LOCK_DRAFT_DEV_ONLY",
      status: "draft",
      developmentOnly: true,
      releaseAllowed: false,
      digestMatched,
      violations: [],
      designDigest: designIr?.designDigest || null,
      lockedDigest: lock.designDigest,
      approvalHistory: lock.approvalHistory,
    };
  }

  // status === "approved"
  if (!digestMatched) {
    return {
      ok: false,
      code: "DESIGN_DIGEST_MISMATCH",
      status: "approved",
      developmentOnly: false,
      releaseAllowed: false,
      digestMatched: false,
      violations: [
        {
          code: "DESIGN_DIGEST_MISMATCH",
          message: `Current designDigest '${designIr?.designDigest}' does not match approved lock digest '${lock.designDigest}'`,
        },
      ],
      designDigest: designIr?.designDigest || null,
      lockedDigest: lock.designDigest,
      approvalHistory: lock.approvalHistory,
    };
  }

  return {
    ok: true,
    code: "DESIGN_LOCK_APPROVED",
    status: "approved",
    developmentOnly: false,
    releaseAllowed: true,
    digestMatched: true,
    violations: [],
    designDigest: designIr?.designDigest || null,
    lockedDigest: lock.designDigest,
    approvalHistory: lock.approvalHistory,
  };
}
