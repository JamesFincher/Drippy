import { canonicalJson, sha256Hex } from "./ir.mjs";

const VALID_PHASES = new Set([
  "parse",
  "design_ir",
  "lock",
  "codegen",
  "compile",
  "verify",
  "runtime",
  "migration",
  "deploy",
]);
const VALID_KINDS = new Set(["diagnostic", "repair", "verification", "review"]);
const VALID_SEVERITIES = new Set(["error", "warning", "info"]);
const CODE_RE = /^[A-Z][A-Z0-9_]{2,63}$/;
const SENSITIVE_KEY_RE = /(?:secret|token|password|passwd|api[_-]?key|authorization|private[_-]?key|webhook[_-]?sig)/i;

/**
 * Redacts Bearer/Basic credentials, `sk_...` keys, `*_SECRET=...`, `api_key`, `token`,
 * `password`, and sensitive JSON/header values from strings or nested objects.
 */
export function redactSecrets(value) {
  if (typeof value === "string") {
    let out = value;
    // Authorization: Bearer <token> or standalone Bearer <token>
    out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, "$1 [REDACTED]");
    // sk_... API keys (e.g. sk_live_..., sk_test_..., sk_...)
    out = out.replace(/\bsk_[A-Za-z0-9_-]{6,}\b/g, "[REDACTED]");
    // Common provider prefixes (ghp_, gho_, xoxb-, AKIA...)
    out = out.replace(/\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{10,}\b/g, "[REDACTED]");
    out = out.replace(/\bAKIA[0-9A-Z]{16}\b/g, "[REDACTED]");
    // ENV-style *_SECRET=..., *_TOKEN=..., *_PASSWORD=..., *_API_KEY=...
    out = out.replace(
      /\b([A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY))\s*=\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/g,
      "$1=[REDACTED]"
    );
    // JSON key-value pairs for api_key, token, password, secret, authorization
    out = out.replace(
      /("(?:[a-zA-Z0-9_-]*(?:api[_-]?key|token|password|passwd|secret|authorization)[a-zA-Z0-9_-]*)"\s*:\s*)"([^"\\]*(?:\\.[^"\\]*)*)"/gi,
      '$1"[REDACTED]"'
    );
    // Query/kv style api_key=..., token=..., password=..., secret=...
    out = out.replace(
      /\b(api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|token|password|passwd|secret)\s*([=:])\s*(?:"[^"]*"|'[^']*'|[^\s,&;"'}]+)/gi,
      "$1$2[REDACTED]"
    );
    return out;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k) && typeof v === "string") {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out;
  }
  return value;
}

function normalizeCode(rawCode) {
  const cleaned = String(rawCode || "DIAGNOSTIC_ERROR")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (CODE_RE.test(cleaned)) return cleaned;
  if (/^[0-9]/.test(cleaned)) return `ERR_${cleaned}`.slice(0, 64);
  return cleaned.length >= 3 ? cleaned.slice(0, 64) : "DIAGNOSTIC_ERROR";
}

function normalizePhase(rawPhase) {
  const p = String(rawPhase || "verify").trim().toLowerCase();
  return VALID_PHASES.has(p) ? p : "verify";
}

function normalizeLocation(loc) {
  if (!loc) return null;
  if (typeof loc === "string") {
    const m = /^(.+?):(\d+)(?::(\d+))?$/.exec(loc.trim());
    if (m) {
      return {
        file: redactSecrets(m[1]),
        line: Math.max(1, Number.parseInt(m[2], 10)),
        column: m[3] ? Math.max(1, Number.parseInt(m[3], 10)) : null,
      };
    }
    return { file: redactSecrets(loc.trim()), line: 1, column: null };
  }
  if (typeof loc === "object" && typeof loc.file === "string" && loc.file.trim()) {
    const lineNum = Number.isInteger(loc.line) && loc.line >= 1 ? loc.line : 1;
    const colNum = Number.isInteger(loc.column) && loc.column >= 1 ? loc.column : null;
    return {
      file: redactSecrets(loc.file.trim()),
      line: lineNum,
      column: colNum,
    };
  }
  return null;
}

function normalizeOptionalString(val) {
  if (val === undefined || val === null) return null;
  const s = redactSecrets(String(val)).trim();
  return s.length > 0 ? s : null;
}

function normalizeRequiredString(val, fallback) {
  if (val === undefined || val === null) return fallback;
  const s = redactSecrets(String(val)).trim();
  return s.length > 0 ? s : fallback;
}

/**
 * Normalizes a diagnostic object into the canonical BloodWorker v2 diagnostic shape
 * with automatic secret redaction across all text fields.
 */
export function formatDiagnostic(diag = {}) {
  const code = normalizeCode(diag.code);
  const phase = normalizePhase(diag.phase);
  const service = normalizeRequiredString(diag.service, "unknown");
  const edgeOrRoute = normalizeOptionalString(diag.edgeOrRoute ?? diag.route ?? diag.edge);
  const location = normalizeLocation(diag.location);
  const obligation = normalizeOptionalString(diag.obligation ?? diag.obligationId);
  const expected = normalizeRequiredString(diag.expected, "Valid contract compliance");
  const observed = normalizeRequiredString(diag.observed ?? diag.message, "Contract violation observed");
  const reproducer = normalizeOptionalString(diag.reproducer);
  const evidenceRef = normalizeOptionalString(diag.evidenceRef ?? diag.evidence_ref);
  const suggestedFix = normalizeRequiredString(diag.suggestedFix ?? diag.suggested_fix, "Inspect diagnostic details and update service specification");
  const retryable = Boolean(diag.retryable);

  return {
    code,
    phase,
    service,
    edgeOrRoute,
    location,
    obligation,
    expected,
    observed,
    reproducer,
    evidenceRef,
    suggestedFix,
    retryable,
  };
}

/**
 * Builds a deterministic, secret-redacted machine-readable packet conforming to
 * `cli/design/schemas/packet.v1.schema.json`.
 */
export function buildWorkPacket(diagOrTask = {}) {
  const formatted = formatDiagnostic(diagOrTask);
  const rawKind = typeof diagOrTask.kind === "string" ? diagOrTask.kind.trim().toLowerCase() : "diagnostic";
  const kind = VALID_KINDS.has(rawKind) ? rawKind : "diagnostic";
  const rawSeverity = typeof diagOrTask.severity === "string" ? diagOrTask.severity.trim().toLowerCase() : "error";
  const severity = VALID_SEVERITIES.has(rawSeverity) ? rawSeverity : "error";

  const packetId =
    typeof diagOrTask.packetId === "string" && /^[a-zA-Z0-9_.:-]{3,128}$/.test(diagOrTask.packetId.trim())
      ? diagOrTask.packetId.trim()
      : `pkt_${sha256Hex(canonicalJson({ kind, severity, ...formatted })).slice(0, 16)}`;

  return {
    schemaVersion: "1.0.0",
    packetId,
    kind,
    severity,
    ...formatted,
    redacted: true,
  };
}
