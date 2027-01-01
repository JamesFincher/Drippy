import fs from "node:fs";
import path from "node:path";

const VALID_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const VALID_TIERS = new Set(["read_only", "mutating", "requires_approval"]);
const VALID_ROUTE_AUTH = new Set(["public", "required", "hmac", "optional"]);
const VALID_SERVICE_PROFILES = new Set(["legacy", "draft", "verified"]);
const VALID_RETURNS_EXTRA = new Set(["allow", "deny"]);
const VALID_TABLE_OWNERS = new Set(["tenant", "global", "service"]);
const VALID_ARRAY_ELEM_TYPES = new Set(["str", "int", "bool", "json", "f64"]);
const VALID_MIDDLEWARES = new Set(["cors", "timing", "request_id", "compress"]);
const VALID_EXTRACT_KINDS = new Set(["path", "query", "header", "cookie"]);
const VALID_BINDING_KINDS = new Set([
  "kv",
  "r2",
  "queue",
  "vectorize",
  "ai",
  "d1",
  "hyperdrive",
  "email",
  "workflow",
  "images",
  "analytics_engine",
]);
const BINDING_KIND_ALIASES = {
  sql: "d1",
  blob: "r2",
  postgres: "hyperdrive",
  vector: "vectorize",
  image: "images",
  analytics: "analytics_engine",
};
const VALID_MUTATION_KINDS = new Set(["transfer", "delta", "entity"]);
const VALID_CAP_EFFECTS = new Set([
  "cf.Tenant",
  "cf.Db",
  "cf.State",
  "cf.PubSub",
  "cf.Kv",
  "cf.Cache",
  "cf.Ai",
  "cf.Vectorize",
  "cf.Queue",
  "cf.R2",
  "cf.Email",
  "cf.Workflow",
  "cf.Images",
  "cf.Analytics",
]);
const VALID_SHARD_JURISDICTIONS = new Set(["eu", "fedramp"]);
const VALID_WAF_ACTIONS = new Set(["block", "managed_challenge", "log"]);
const DOMAIN_RE = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;
const EXT_CAP_RE = /^ext\.([A-Z][a-zA-Z0-9_]*)$/;
const SVC_CAP_RE = /^service\.([a-z0-9][a-z0-9-]{0,62})$/;
const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const VERSION_RE = /^[a-zA-Z0-9._+-]{1,32}$/;
const IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const ATTR_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;
const NAMESPACE_RE = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)*$/;
const SQL_IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
const QUEUE_NAME_RE = /^(?:[A-Z][A-Z0-9_]{0,62}|[a-z0-9][a-z0-9-]{0,62})$/;
const CONTENT_TYPE_RE = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+(?:\s*;\s*[a-zA-Z0-9_-]+=[^\s;]+)*$/i;
const OBLIGATION_ID_RE = /^[a-zA-Z][a-zA-Z0-9_.:-]{1,127}$/;
const EVIDENCE_KIND_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const LOOPBACK_HTTP_JWKS_RE = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?(?:\/[^\s]*)?$/i;
const CAP_TRAMPOLINE_RE =
  /\b(?:bw_await(?:_all)?|bw_(?:await(?:_all)?|db_[a-z0-9_]+|sql_[a-z0-9_]+|state_(?:kv_get|kv_put|lock_acquire|lock_renew|lock_release|ratelimit)|kv_(?:cache_fill|[a-z0-9_]+)|r2_(?:get|put|delete|get_b64|put_b64|put_req_body|put_typed|presign_get|presign_put|get_range|list|delete_many|delete_prefix|stream_resp)|queue_[a-z0-9_]+|ai_[a-z0-9_]+|vector_[a-z0-9_]+|workflow_[a-z0-9_]+|images_(?:transform_r2|info_r2|stream_r2_resp)|analytics_[a-z0-9_]+|rpc_[a-z0-9_]+|service_call|pubsub_publish|scratch_set|sha256(?:_b64)?|uuid|now_iso))\b/;
const STATE_EFFECT_RE = /\bbw_state_(?:kv_get|kv_put|lock_acquire|lock_renew|lock_release|ratelimit)\b/;
const PUBSUB_EFFECT_RE = /\bbw_pubsub_publish\b/;
const LITERAL_SEG_RE = /^[a-zA-Z0-9._~:@!$&'()*+,;=-]+$/;
const FIELD_TYPES = new Set(["str", "u8", "u16", "u32", "u64", "i32", "i64", "f64", "bool", "json"]);

function isValidJwksUrl(raw) {
  if (!raw || /\s/.test(raw)) return false;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") {
    return /^https:\/\/[^/\s]+/.test(raw) && Boolean(parsed.hostname);
  }
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.toLowerCase();
    return (
      LOOPBACK_HTTP_JWKS_RE.test(raw) &&
      (host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1")
    );
  }
  return false;
}

export class BloodSpecError extends Error {
  constructor(message, filePath, lineNo) {
    super(lineNo ? `${filePath}:${lineNo}: ${message}` : `${filePath}: ${message}`);
    this.name = "BloodSpecError";
    this.filePath = filePath;
    this.lineNo = lineNo ?? null;
  }
}

/**
 * Tokenizes key=value pairs supporting double-quoted values with spaces/escapes.
 * Fails closed on duplicate attribute keys or malformed key names.
 */
function parseAttrs(raw, filePath, lineNo) {
  const attrs = {};
  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && (raw[i] === " " || raw[i] === "\t")) i++;
    if (i >= n) break;
    const keyStart = i;
    while (i < n && raw[i] !== "=" && raw[i] !== " " && raw[i] !== "\t") i++;
    const key = raw.slice(keyStart, i);
    if (!key) break;
    if (!ATTR_KEY_RE.test(key)) {
      throw new BloodSpecError(`Malformed attribute key '${key}'`, filePath, lineNo);
    }
    if (Object.prototype.hasOwnProperty.call(attrs, key)) {
      throw new BloodSpecError(`Duplicate attribute '${key}'`, filePath, lineNo);
    }
    if (i >= n || raw[i] !== "=") {
      attrs[key] = true;
      continue;
    }
    i++; // skip '='
    if (i < n && raw[i] === '"') {
      i++;
      let val = "";
      let closed = false;
      while (i < n) {
        if (raw[i] === "\\" && i + 1 < n) {
          const nxt = raw[i + 1];
          val += nxt === "n" ? "\n" : nxt === "t" ? "\t" : nxt;
          i += 2;
        } else if (raw[i] === '"') {
          i++;
          closed = true;
          break;
        } else {
          val += raw[i++];
        }
      }
      if (!closed) {
        throw new BloodSpecError(`Unterminated quoted value for '${key}'`, filePath, lineNo);
      }
      attrs[key] = val;
    } else {
      const valStart = i;
      while (i < n && raw[i] !== " " && raw[i] !== "\t") i++;
      attrs[key] = raw.slice(valStart, i);
    }
  }
  return attrs;
}

function assertAllowedAttrs(attrs, allowed, directiveName, filePath, lineNo) {
  for (const k of Object.keys(attrs)) {
    if (!allowed.has(k)) {
      throw new BloodSpecError(`Unknown attribute '${k}' in @bloodworker.${directiveName}`, filePath, lineNo);
    }
  }
}

function parseBoolAttr(val, fallback = false) {
  if (val === undefined) return fallback;
  if (typeof val === "boolean") return val;
  if (val === "true" || val === "1") return true;
  if (val === "false" || val === "0") return false;
  return null;
}

function parseIntAttr(val, fallback) {
  if (val === undefined) return fallback;
  if (!/^\d+$/.test(String(val))) return null;
  const n = Number.parseInt(String(val), 10);
  return Number.isSafeInteger(n) ? n : null;
}

function parseRoutePattern(pattern, filePath, lineNo) {
  if (!pattern.startsWith("/")) {
    throw new BloodSpecError(`Route pattern '${pattern}' must start with '/'`, filePath, lineNo);
  }
  if (pattern.includes("..") || pattern.includes("//")) {
    throw new BloodSpecError(`Route pattern '${pattern}' contains forbidden '..' or '//'`, filePath, lineNo);
  }
  const normalized = pattern.length > 1 && pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  const rawSegs = normalized === "/" ? [] : normalized.slice(1).split("/");
  const segments = [];
  const params = [];
  const seenParams = new Set();

  for (const seg of rawSegs) {
    if (seg.startsWith("{") && seg.endsWith("}")) {
      const name = seg.slice(1, -1);
      if (!IDENT_RE.test(name)) {
        throw new BloodSpecError(`Invalid path parameter name '${seg}' in '${pattern}'`, filePath, lineNo);
      }
      if (seenParams.has(name)) {
        throw new BloodSpecError(`Duplicate path parameter '${name}' in '${pattern}'`, filePath, lineNo);
      }
      seenParams.add(name);
      params.push(name);
      segments.push({ kind: "param", name });
    } else {
      if (seg.includes("{") || seg.includes("}")) {
        throw new BloodSpecError(`Malformed segment '${seg}' in route '${pattern}'`, filePath, lineNo);
      }
      if (!LITERAL_SEG_RE.test(seg)) {
        throw new BloodSpecError(`Unsafe character in literal route segment '${seg}' of '${pattern}'`, filePath, lineNo);
      }
      segments.push({ kind: "literal", value: seg });
    }
  }

  return { normalized, segments, params };
}

/**
 * Parses validation rules such as:
 *   title:str(3..120) priority:int(1..5) status:enum(open|in_progress|done) tags:array? active:bool?
 */
function parseValidateTokens(raw, filePath, lineNo) {
  const rules = [];
  const tokens = raw.trim().split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    const colonIdx = tok.indexOf(":");
    if (colonIdx <= 0) {
      throw new BloodSpecError(`Invalid @bloodworker.validate rule '${tok}' (expected field:spec)`, filePath, lineNo);
    }
    const field = tok.slice(0, colonIdx);
    if (!IDENT_RE.test(field)) {
      throw new BloodSpecError(`Invalid field identifier '${field}' in @bloodworker.validate`, filePath, lineNo);
    }
    let spec = tok.slice(colonIdx + 1);
    const optional = spec.endsWith("?");
    if (optional) spec = spec.slice(0, -1);

    const strMatch = /^str\((\d+)\.\.(\d+)\)$/.exec(spec);
    if (strMatch) {
      const min = Number.parseInt(strMatch[1], 10);
      const max = Number.parseInt(strMatch[2], 10);
      if (min > max) {
        throw new BloodSpecError(`Invalid str bounds (${min}..${max}) for '${field}'`, filePath, lineNo);
      }
      rules.push({ field, kind: "str", min, max, optional });
      continue;
    }

    if (spec === "str") {
      rules.push({ field, kind: "str", min: 1, max: 10000, optional });
      continue;
    }

    const intMatch = /^int\((-?\d+)\.\.(-?\d+)\)$/.exec(spec);
    if (intMatch) {
      const min = Number.parseInt(intMatch[1], 10);
      const max = Number.parseInt(intMatch[2], 10);
      if (min > max) {
        throw new BloodSpecError(`Invalid int bounds (${min}..${max}) for '${field}'`, filePath, lineNo);
      }
      rules.push({ field, kind: "int", min, max, optional });
      continue;
    }

    const enumMatch = /^enum\(([^)]+)\)$/.exec(spec);
    if (enumMatch) {
      const values = enumMatch[1].split("|").map((s) => s.trim()).filter(Boolean);
      if (values.length === 0) {
        throw new BloodSpecError(`Empty enum values for '${field}'`, filePath, lineNo);
      }
      rules.push({ field, kind: "enum", values, optional });
      continue;
    }

    if (spec === "bool") {
      rules.push({ field, kind: "bool", optional });
      continue;
    }

    if (spec === "array") {
      rules.push({ field, kind: "array", optional });
      continue;
    }

    if (spec === "f64" || spec === "float" || spec === "number") {
      rules.push({ field, kind: "f64", optional });
      continue;
    }

    if (spec === "json" || spec === "object") {
      rules.push({ field, kind: "json", optional });
      continue;
    }

    if (spec === "int") {
      rules.push({ field, kind: "int", min: -9007199254740991, max: 9007199254740991, optional });
      continue;
    }

    throw new BloodSpecError(
      `Unsupported @bloodworker.validate type '${spec}' for '${field}'. Supported: str(min..max), int(min..max), f64, enum(a|b), bool, array, json (append '?' for optional)`,
      filePath,
      lineNo
    );
  }
  return rules;
}

/**
 * Parses @bloodworker.returns schema tokens supporting scalar types, ranges, enums,
 * typed arrays (array, array<str|int|bool|json|f64>), nullability (|null),
 * and optionality (? suffix, after |null when both are present).
 */
/** @param {string} raw @param {string} [filePath] @param {number | null} [lineNo] */
export function parseReturnSchemaTokens(raw, filePath = "<returns>", lineNo = null) {
  const rules = [];
  const seenFields = new Set();
  const tokens = String(raw || "").trim().split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    const colonIdx = tok.indexOf(":");
    if (colonIdx <= 0) {
      throw new BloodSpecError(`Invalid @bloodworker.returns schema rule '${tok}' (expected field:spec)`, filePath, lineNo);
    }
    const field = tok.slice(0, colonIdx);
    if (!IDENT_RE.test(field)) {
      throw new BloodSpecError(`Invalid field identifier '${field}' in @bloodworker.returns schema`, filePath, lineNo);
    }
    if (seenFields.has(field)) {
      throw new BloodSpecError(`Duplicate field '${field}' in @bloodworker.returns schema`, filePath, lineNo);
    }
    seenFields.add(field);

    let spec = tok.slice(colonIdx + 1);
    if (!spec) {
      throw new BloodSpecError(`Missing type specification for '${field}' in @bloodworker.returns schema`, filePath, lineNo);
    }
    if (spec.endsWith("?|null")) {
      throw new BloodSpecError(
        `Invalid modifier order '${tok}' for '${field}': place '|null' before '?' (e.g. '${field}:str|null?')`,
        filePath,
        lineNo
      );
    }
    const optional = spec.endsWith("?");
    if (optional) spec = spec.slice(0, -1);

    const nullable = spec.endsWith("|null");
    if (nullable) spec = spec.slice(0, -5);

    const strMatch = /^str\((\d+)\.\.(\d+)\)$/.exec(spec);
    if (strMatch) {
      const min = Number.parseInt(strMatch[1], 10);
      const max = Number.parseInt(strMatch[2], 10);
      if (min > max) {
        throw new BloodSpecError(`Invalid str bounds (${min}..${max}) for '${field}'`, filePath, lineNo);
      }
      rules.push({ field, kind: "str", min, max, bounded: true, optional, nullable });
      continue;
    }

    if (spec === "str") {
      rules.push({ field, kind: "str", min: 0, max: 10000, bounded: false, optional, nullable });
      continue;
    }

    const intMatch = /^int\((-?\d+)\.\.(-?\d+)\)$/.exec(spec);
    if (intMatch) {
      const min = Number.parseInt(intMatch[1], 10);
      const max = Number.parseInt(intMatch[2], 10);
      if (min > max) {
        throw new BloodSpecError(`Invalid int bounds (${min}..${max}) for '${field}'`, filePath, lineNo);
      }
      rules.push({ field, kind: "int", min, max, bounded: true, optional, nullable });
      continue;
    }

    if (spec === "int") {
      rules.push({ field, kind: "int", min: -9007199254740991, max: 9007199254740991, bounded: false, optional, nullable });
      continue;
    }

    if (spec === "f64") {
      rules.push({ field, kind: "f64", optional, nullable });
      continue;
    }

    if (spec === "bool") {
      rules.push({ field, kind: "bool", optional, nullable });
      continue;
    }

    const enumMatch = /^enum\(([^)]+)\)$/.exec(spec);
    if (enumMatch) {
      const values = enumMatch[1].split("|").map((s) => s.trim()).filter(Boolean);
      if (values.length === 0) {
        throw new BloodSpecError(`Empty enum values for '${field}'`, filePath, lineNo);
      }
      const uniqueVals = [...new Set(values)];
      if (uniqueVals.length !== values.length) {
        throw new BloodSpecError(`Duplicate enum value for '${field}' in @bloodworker.returns schema`, filePath, lineNo);
      }
      rules.push({ field, kind: "enum", values, optional, nullable });
      continue;
    }

    if (spec === "json") {
      rules.push({ field, kind: "json", optional, nullable });
      continue;
    }

    if (spec === "array") {
      rules.push({ field, kind: "array", itemType: null, optional, nullable });
      continue;
    }

    const typedArrayMatch = /^array<([^>]+)>$/.exec(spec);
    if (typedArrayMatch) {
      const itemType = typedArrayMatch[1].trim();
      if (!VALID_ARRAY_ELEM_TYPES.has(itemType)) {
        throw new BloodSpecError(
          `Unsupported typed array element '${itemType}' for '${field}'. Allowed: ${[...VALID_ARRAY_ELEM_TYPES].join(", ")}`,
          filePath,
          lineNo
        );
      }
      rules.push({ field, kind: "array", itemType, optional, nullable });
      continue;
    }

    throw new BloodSpecError(
      `Unsupported @bloodworker.returns schema type '${spec}' for '${field}'. Supported: str, str(min..max), int, int(min..max), f64, bool, enum(a|b), json, array, array<str|int|bool|json|f64> (with optional '|null' and '?')`,
      filePath,
      lineNo
    );
  }
  return rules;
}

function parseObligationBounds(raw, filePath, lineNo) {
  if (raw === undefined) return {};
  if (typeof raw !== "string" || !raw.trim()) {
    throw new BloodSpecError(`Invalid @bloodworker.obligation bounds (expected JSON object or k=v pairs)`, filePath, lineNo);
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new BloodSpecError(`Invalid JSON in @bloodworker.obligation bounds: ${err.message}`, filePath, lineNo);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new BloodSpecError(`@bloodworker.obligation bounds JSON must be an object`, filePath, lineNo);
    }
    return parsed;
  }
  const out = {};
  const parts = trimmed.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length === 0) {
    throw new BloodSpecError(`Empty @bloodworker.obligation bounds`, filePath, lineNo);
  }
  for (const part of parts) {
    const eq = part.indexOf("=");
    if (eq <= 0 || eq === part.length - 1) {
      throw new BloodSpecError(`Invalid @bloodworker.obligation bounds entry '${part}' (expected k=v)`, filePath, lineNo);
    }
    const k = part.slice(0, eq).trim();
    const vRaw = part.slice(eq + 1).trim();
    if (!IDENT_RE.test(k)) {
      throw new BloodSpecError(`Invalid @bloodworker.obligation bounds key '${k}'`, filePath, lineNo);
    }
    if (Object.prototype.hasOwnProperty.call(out, k)) {
      throw new BloodSpecError(`Duplicate @bloodworker.obligation bounds key '${k}'`, filePath, lineNo);
    }
    if (/^-?\d+$/.test(vRaw)) {
      out[k] = Number.parseInt(vRaw, 10);
    } else if (/^-?\d+\.\d+$/.test(vRaw)) {
      out[k] = Number.parseFloat(vRaw);
    } else if (vRaw === "true") {
      out[k] = true;
    } else if (vRaw === "false") {
      out[k] = false;
    } else {
      out[k] = vRaw;
    }
  }
  return out;
}

function parseObligationAssumptions(raw, filePath, lineNo) {
  if (raw === undefined) return [];
  if (typeof raw !== "string" || !raw.trim()) {
    throw new BloodSpecError(`Invalid @bloodworker.obligation assumptions (expected non-empty list or JSON array)`, filePath, lineNo);
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("[")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      throw new BloodSpecError(`Invalid JSON in @bloodworker.obligation assumptions: ${err.message}`, filePath, lineNo);
    }
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string" || !item.trim())) {
      throw new BloodSpecError(`@bloodworker.obligation assumptions JSON must be an array of non-empty strings`, filePath, lineNo);
    }
    return parsed.map((s) => s.trim());
  }
  return trimmed
    .split(/[;,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseObligationDirective(raw, filePath, lineNo) {
  const attrs = parseAttrs(raw, filePath, lineNo);
  const allowed = new Set([
    "id",
    "subject",
    "oracle",
    "evidence",
    "scenarios",
    "must_reject",
    "bounds",
    "assumptions",
    "review_policy",
  ]);
  assertAllowedAttrs(attrs, allowed, "obligation", filePath, lineNo);

  const id = typeof attrs.id === "string" ? attrs.id.trim() : "";
  if (!id || !OBLIGATION_ID_RE.test(id)) {
    throw new BloodSpecError(
      `Invalid or missing @bloodworker.obligation id '${attrs.id}' (must match ^[a-zA-Z][a-zA-Z0-9_.:-]{1,127}$)`,
      filePath,
      lineNo
    );
  }
  const subject = typeof attrs.subject === "string" ? attrs.subject.trim() : "";
  if (!subject) {
    throw new BloodSpecError(`@bloodworker.obligation '${id}' requires non-empty subject="..."`, filePath, lineNo);
  }
  const oracle = typeof attrs.oracle === "string" ? attrs.oracle.trim() : "";
  if (!oracle) {
    throw new BloodSpecError(`@bloodworker.obligation '${id}' requires non-empty oracle="..."`, filePath, lineNo);
  }
  const evidenceRaw = typeof attrs.evidence === "string" ? attrs.evidence.trim() : "";
  if (!evidenceRaw) {
    throw new BloodSpecError(`@bloodworker.obligation '${id}' requires non-empty evidence="..."`, filePath, lineNo);
  }
  const requiredEvidence = [];
  for (const part of evidenceRaw.split(",")) {
    const tok = part.trim();
    if (!tok || !EVIDENCE_KIND_RE.test(tok)) {
      throw new BloodSpecError(
        `Invalid evidence token '${tok}' in @bloodworker.obligation '${id}'`,
        filePath,
        lineNo
      );
    }
    if (!requiredEvidence.includes(tok)) requiredEvidence.push(tok);
  }
  if (requiredEvidence.length === 0) {
    throw new BloodSpecError(`@bloodworker.obligation '${id}' requires at least one evidence kind`, filePath, lineNo);
  }

  let scenarios = [];
  if (attrs.scenarios !== undefined) {
    if (typeof attrs.scenarios !== "string" || !attrs.scenarios.trim()) {
      throw new BloodSpecError(`Invalid @bloodworker.obligation scenarios in '${id}'`, filePath, lineNo);
    }
    scenarios = attrs.scenarios
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (scenarios.length === 0) {
      throw new BloodSpecError(`Empty @bloodworker.obligation scenarios in '${id}'`, filePath, lineNo);
    }
  }

  let mustReject = [];
  if (attrs.must_reject !== undefined) {
    if (typeof attrs.must_reject !== "string" || !attrs.must_reject.trim()) {
      throw new BloodSpecError(`Invalid @bloodworker.obligation must_reject in '${id}'`, filePath, lineNo);
    }
    mustReject = attrs.must_reject
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (mustReject.length === 0) {
      throw new BloodSpecError(`Empty @bloodworker.obligation must_reject in '${id}'`, filePath, lineNo);
    }
  }

  const bounds = parseObligationBounds(attrs.bounds, filePath, lineNo);
  const assumptions = parseObligationAssumptions(attrs.assumptions, filePath, lineNo);

  let reviewPolicy = null;
  if (attrs.review_policy !== undefined) {
    if (typeof attrs.review_policy !== "string" || !attrs.review_policy.trim()) {
      throw new BloodSpecError(`Invalid @bloodworker.obligation review_policy in '${id}'`, filePath, lineNo);
    }
    reviewPolicy = attrs.review_policy.trim();
  }

  return {
    id,
    subject,
    oracle,
    requiredEvidence,
    scenarios,
    mustReject,
    bounds,
    assumptions,
    reviewPolicy,
    lineNo,
  };
}

function parseTableDirective(raw, filePath, lineNo) {
  const attrs = parseAttrs(raw, filePath, lineNo);
  const allowed = new Set(["name", "scope", "shard", "fields", "engine", "deprecated", "replication", "owner", "unique"]);
  assertAllowedAttrs(attrs, allowed, "table", filePath, lineNo);
  const replication = attrs.replication !== undefined ? String(attrs.replication) : null;
  if (replication !== null && replication !== "first-unconstrained" && replication !== "first-primary") {
    throw new BloodSpecError(
      `Invalid @bloodworker.table replication '${replication}' (use 'first-unconstrained' or 'first-primary')`,
      filePath,
      lineNo
    );
  }
  const name = attrs.name;
  if (typeof name !== "string" || !SQL_IDENT_RE.test(name)) {
    throw new BloodSpecError(`Invalid @bloodworker.table name '${name}' (must match ^[a-z][a-z0-9_]*$)`, filePath, lineNo);
  }
  if (/^_?bw_/i.test(name)) {
    throw new BloodSpecError(
      `Reserved @bloodworker.table name '${name}': table names starting with 'bw_' or '_bw_' are reserved for internal runtime tables`,
      filePath,
      lineNo
    );
  }
  if (attrs.shard === true) {
    throw new BloodSpecError(`@bloodworker.table shard requires a column name (shard="tenant_id")`, filePath, lineNo);
  }
  const scope = attrs.scope || (attrs.shard ? "shard" : "global");
  if (scope !== "shard" && scope !== "global" && scope !== "do") {
    throw new BloodSpecError(`Invalid @bloodworker.table scope '${scope}' (use 'shard', 'global', or 'do')`, filePath, lineNo);
  }
  const ownerExplicit = attrs.owner !== undefined;
  let owner;
  if (ownerExplicit) {
    if (typeof attrs.owner !== "string" || !VALID_TABLE_OWNERS.has(attrs.owner.trim())) {
      throw new BloodSpecError(
        `Invalid @bloodworker.table owner '${attrs.owner}' (use 'tenant', 'global', or 'service')`,
        filePath,
        lineNo
      );
    }
    owner = attrs.owner.trim();
  } else {
    owner = scope === "shard" ? "tenant" : scope === "do" ? "service" : "global";
  }
  const engine = attrs.engine ? String(attrs.engine) : "sqlite";
  if (engine !== "sqlite" && engine !== "postgres") {
    throw new BloodSpecError(`Invalid @bloodworker.table engine '${engine}' (use 'sqlite' or 'postgres')`, filePath, lineNo);
  }
  const shardKey = attrs.shard ? String(attrs.shard) : null;
  if (shardKey && !SQL_IDENT_RE.test(shardKey)) {
    throw new BloodSpecError(`Invalid @bloodworker.table shard column '${shardKey}'`, filePath, lineNo);
  }
  const rawFields = typeof attrs.fields === "string" ? attrs.fields : "";
  if (!rawFields.trim()) {
    throw new BloodSpecError(`@bloodworker.table '${name}' requires non-empty fields="..."`, filePath, lineNo);
  }
  const columns = [];
  const seenCols = new Set();
  for (const part of rawFields.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [colName, colType] = trimmed.split(":").map((s) => s.trim());
    if (!colName || !SQL_IDENT_RE.test(colName)) {
      throw new BloodSpecError(`Invalid column name '${colName}' in @bloodworker.table '${name}'`, filePath, lineNo);
    }
    if (seenCols.has(colName)) {
      throw new BloodSpecError(`Duplicate column '${colName}' in @bloodworker.table '${name}'`, filePath, lineNo);
    }
    seenCols.add(colName);
    if (!colType || !FIELD_TYPES.has(colType)) {
      throw new BloodSpecError(
        `Invalid column type '${colType}' for '${name}.${colName}'. Allowed: ${[...FIELD_TYPES].join(", ")}`,
        filePath,
        lineNo
      );
    }
    columns.push({ name: colName, type: colType });
  }
  if (columns.length === 0) {
    throw new BloodSpecError(`@bloodworker.table '${name}' has zero columns`, filePath, lineNo);
  }
  if (shardKey && !seenCols.has(shardKey)) {
    throw new BloodSpecError(`@bloodworker.table '${name}' shard column '${shardKey}' must be declared in fields="..."`, filePath, lineNo);
  }
  const unique = [];
  if (attrs.unique !== undefined) {
    if (typeof attrs.unique !== "string" || !attrs.unique.trim()) {
      throw new BloodSpecError(`Invalid @bloodworker.table unique attribute on '${name}' (expected e.g. unique="col1,col2|col3")`, filePath, lineNo);
    }
    const rawTuples = attrs.unique.split("|");
    const seenTuples = new Set();
    for (const rawTuple of rawTuples) {
      const tupleTrimmed = rawTuple.trim();
      if (!tupleTrimmed) {
        throw new BloodSpecError(`Empty unique tuple in @bloodworker.table '${name}' unique="${attrs.unique}"`, filePath, lineNo);
      }
      const cols = [];
      const seenInTuple = new Set();
      for (const rawCol of tupleTrimmed.split(",")) {
        const col = rawCol.trim();
        if (!col || !SQL_IDENT_RE.test(col)) {
          throw new BloodSpecError(`Invalid column '${col}' in @bloodworker.table '${name}' unique constraint`, filePath, lineNo);
        }
        if (!seenCols.has(col)) {
          throw new BloodSpecError(
            `@bloodworker.table '${name}' unique column '${col}' does not exist in fields="..."`,
            filePath,
            lineNo
          );
        }
        if (seenInTuple.has(col)) {
          throw new BloodSpecError(
            `Duplicate column '${col}' within unique tuple '${tupleTrimmed}' in @bloodworker.table '${name}'`,
            filePath,
            lineNo
          );
        }
        seenInTuple.add(col);
        cols.push(col);
      }
      const tupleKey = cols.join(",");
      if (seenTuples.has(tupleKey)) {
        throw new BloodSpecError(`Duplicate unique constraint (${tupleKey}) in @bloodworker.table '${name}'`, filePath, lineNo);
      }
      seenTuples.add(tupleKey);
      unique.push(cols);
    }
  }
  const deprecated = attrs.deprecated ? String(attrs.deprecated) : null;
  return { name, scope, owner, ownerExplicit, engine, shardKey, columns, unique, deprecated, replication, lineNo };
}

/**
 * Resolves a CLI target (either a `service.blood` file or directory containing `service.blood`/`app.blood`).
 */
export function resolveServiceEntry(targetArg = ".") {
  const resolved = path.resolve(targetArg);
  if (!fs.existsSync(resolved)) {
    throw new BloodSpecError(`Target does not exist: ${resolved}`, resolved);
  }
  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    if (!resolved.endsWith(".blood")) {
      throw new BloodSpecError(`Expected a .blood file, got: ${resolved}`, resolved);
    }
    return { serviceFile: resolved, serviceDir: path.dirname(resolved) };
  }
  for (const candidate of ["service.blood", "app.blood"]) {
    const full = path.join(resolved, candidate);
    if (fs.existsSync(full) && fs.statSync(full).isFile()) {
      return { serviceFile: full, serviceDir: resolved };
    }
  }
  throw new BloodSpecError(
    `No service.blood or app.blood found in ${resolved}`,
    resolved
  );
}

/**
 * Parses a 100% valid Blood 0.0.30 `service.blood` file with `/// @bloodworker.*` directives
 * into a validated ServiceSpec AST.
 */
export function parseBloodSpec(source, filePath, serviceDir) {
  const lines = source.split(/\r?\n/);
  let namespaceName = null;

  /** @type {any} */
  const service = {
    name: null,
    version: "0.1.0",
    description: "Printed BloodWorker AI-native Blood WASM microservice",
    profile: "legacy",
    profileExplicit: false,
    hasV2Declarations: false,
    assets: null,
    cors: "*",
    placement: null,
    auth: null,
    domain: null,
    domains: [],
    shardKey: null,
    shardJurisdiction: null,
    shardLocation: null,
    stateConfig: null,
    pubsubConfig: null,
    authConfig: null,
    mcpConfig: null,
    edgeGuard: null,
    wafRules: [],
    accessPolicies: [],
    aiSecurity: null,
    r2Events: [],
    queueConsumers: [],
    emailConfig: null,
    containers: [],
    serviceDeps: [],
    extCapabilities: [],
    middlewares: ["cors", "timing", "request_id"],
    secrets: [],
    secretMeta: [],
    tables: [],
    upcasts: [],
    bindings: [],
    obligations: [],
    designRefs: [],
    workflows: [],
    routes: [],
    redactFields: [],
    strictTenancy: false,
  };

  let hasExplicitMiddleware = false;
  /** @type {any} */
  let activeWorkflow = null;
  let pendingRoute = null;
  let pendingExtracts = [];
  let pendingValidates = [];
  let pendingExample = null;
  let pendingMutation = null;
  let pendingNeeds = [];
  let pendingCache = null;
  let pendingDeprecated = null;
  let pendingReturns = [];
  let pendingObligations = [];
  let pendingWaf = null;
  let pendingGuard = null;
  let pendingAccess = null;
  let pendingUngroundedOk = null;
  let pendingRedactFields = [];
  const seenRouteKeys = new Set();
  const seenStructuralRoutes = new Map();
  const seenRouteIds = new Set();
  const seenHandlers = new Set();
  const seenObligationIds = new Set();
  const seenDesignRefs = new Set();

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();

    if (!namespaceName && trimmed.startsWith("namespace ")) {
      const ns = trimmed.slice("namespace ".length).trim();
      if (!NAMESPACE_RE.test(ns)) {
        throw new BloodSpecError(`Invalid namespace '${ns}'`, filePath, lineNo);
      }
      namespaceName = ns;
      continue;
    }

    const dirPrefixMatch = /^\/\/\/?\s+@(?:bloodworker|bw)\./.exec(trimmed);
    if (dirPrefixMatch) {
      const body = trimmed.slice(dirPrefixMatch[0].length).trim();
      const sp = body.search(/\s/);
      const directive = sp < 0 ? body : body.slice(0, sp);
      const rest = sp < 0 ? "" : body.slice(sp + 1).trim();

      if (directive === "service") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(
          attrs,
          new Set(["name", "version", "description", "cors", "placement", "auth", "assets", "profile"]),
          "service",
          filePath,
          lineNo
        );
        if (attrs.name !== undefined) {
          if (typeof attrs.name !== "string" || !SERVICE_NAME_RE.test(attrs.name)) {
            throw new BloodSpecError(
              `Invalid @bloodworker.service name '${attrs.name}' (must match ^[a-z0-9][a-z0-9-]{0,62}$)`,
              filePath,
              lineNo
            );
          }
          service.name = attrs.name;
        }
        if (typeof attrs.version === "string") {
          if (!VERSION_RE.test(attrs.version)) {
            throw new BloodSpecError(
              `Invalid @bloodworker.service version '${attrs.version}' (must match ^[a-zA-Z0-9._+-]{1,32}$)`,
              filePath,
              lineNo
            );
          }
          service.version = attrs.version;
        }
        if (typeof attrs.description === "string") service.description = attrs.description;
        if (typeof attrs.cors === "string") service.cors = attrs.cors;
        if (typeof attrs.placement === "string") {
          if (attrs.placement !== "smart" && attrs.placement !== "off") {
            throw new BloodSpecError(`Invalid placement '${attrs.placement}' (use 'smart' or 'off')`, filePath, lineNo);
          }
          service.placement = attrs.placement;
        }
        if (attrs.auth !== undefined) {
          const svcAuth = String(attrs.auth);
          if (svcAuth !== "optional" && svcAuth !== "required" && svcAuth !== "public") {
            throw new BloodSpecError(
              `Invalid @bloodworker.service auth '${svcAuth}' (use 'optional', 'required', or 'public')`,
              filePath,
              lineNo
            );
          }
          service.auth = svcAuth;
        }
        if (attrs.profile !== undefined) {
          if (typeof attrs.profile !== "string" || !VALID_SERVICE_PROFILES.has(attrs.profile.trim())) {
            throw new BloodSpecError(
              `Invalid @bloodworker.service profile '${attrs.profile}' (use 'legacy', 'draft', or 'verified')`,
              filePath,
              lineNo
            );
          }
          service.profile = attrs.profile.trim();
          service.profileExplicit = true;
          if (service.profile !== "legacy") {
            service.hasV2Declarations = true;
          }
        }
        if (typeof attrs.assets === "string") {
          const rel = attrs.assets.trim();
          const absAssets = path.resolve(serviceDir, rel);
          const relCheck = path.relative(serviceDir, absAssets);
          if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
            throw new BloodSpecError(
              `Assets directory '${rel}' escapes service root (path traversal rejected)`,
              filePath,
              lineNo
            );
          }
          service.assets = rel;
        }
        continue;
      }

      if (directive === "middleware") {
        const list = rest
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        for (const mw of list) {
          if (!VALID_MIDDLEWARES.has(mw)) {
            throw new BloodSpecError(
              `Unknown middleware '${mw}'. Allowed: ${[...VALID_MIDDLEWARES].join(", ")}`,
              filePath,
              lineNo
            );
          }
        }
        service.middlewares = hasExplicitMiddleware
          ? [...new Set([...service.middlewares, ...list])]
          : [...new Set(list)];
        hasExplicitMiddleware = true;
        continue;
      }

      if (directive === "secret") {
        const parts = rest.split(/\s+/).filter(Boolean);
        const secName = parts[0];
        if (!secName || !/^[A-Z][A-Z0-9_]*$/.test(secName)) {
          throw new BloodSpecError(
            `Invalid @bloodworker.secret name '${secName}' (must be UPPER_SNAKE_CASE)`,
            filePath,
            lineNo
          );
        }
        const attrs = parseAttrs(parts.slice(1).join(" "), filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["store", "store_id"]), "secret", filePath, lineNo);
        const store = attrs.store ? String(attrs.store) : "worker_secret";
        if (store !== "worker_secret" && store !== "secrets_store") {
          throw new BloodSpecError(`Invalid @bloodworker.secret store '${store}' (use 'worker_secret' or 'secrets_store')`, filePath, lineNo);
        }
        const storeId = attrs.store_id ? String(attrs.store_id) : null;
        if (!service.secrets.includes(secName)) {
          service.secrets.push(secName);
          service.secretMeta.push({ name: secName, store, storeId });
        }
        continue;
      }

      if (directive === "upcast") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["table", "from", "to", "rename", "default"]), "upcast", filePath, lineNo);
        const table = attrs.table ? String(attrs.table) : "";
        const from = parseIntAttr(attrs.from, null);
        const to = parseIntAttr(attrs.to, null);
        if (!SQL_IDENT_RE.test(table) || from === null || to === null || to <= from) {
          throw new BloodSpecError(
            `Invalid @bloodworker.upcast (expected table="name" from=1 to=2)`,
            filePath,
            lineNo
          );
        }
        service.upcasts.push({
          table,
          from,
          to,
          rename: typeof attrs.rename === "string" ? attrs.rename : null,
          defaultVal: typeof attrs.default === "string" ? attrs.default : null,
          lineNo,
        });
        continue;
      }

      if (directive === "shard") {
        let positionalKey = null;
        let attrStr = rest;
        if (rest && !rest.split(/\s+/)[0].includes("=")) {
          const spIdx = rest.search(/\s/);
          positionalKey = spIdx < 0 ? rest : rest.slice(0, spIdx);
          attrStr = spIdx < 0 ? "" : rest.slice(spIdx + 1).trim();
        }
        const attrs = parseAttrs(attrStr, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["key", "jurisdiction", "location"]), "shard", filePath, lineNo);
        if (positionalKey && attrs.key !== undefined) {
          throw new BloodSpecError(`Ambiguous @bloodworker.shard key (both positional '${positionalKey}' and key="${attrs.key}")`, filePath, lineNo);
        }
        const key = typeof attrs.key === "string" ? attrs.key : positionalKey;
        if (!key || !SQL_IDENT_RE.test(key)) {
          throw new BloodSpecError(`Invalid @bloodworker.shard key '${key}' (must match ^[a-z][a-z0-9_]*$)`, filePath, lineNo);
        }
        service.shardKey = key;
        if (attrs.jurisdiction !== undefined) {
          const jur = String(attrs.jurisdiction).toLowerCase();
          if (!VALID_SHARD_JURISDICTIONS.has(jur)) {
            throw new BloodSpecError(
              `Invalid @bloodworker.shard jurisdiction '${attrs.jurisdiction}' (use 'eu' or 'fedramp')`,
              filePath,
              lineNo
            );
          }
          service.shardJurisdiction = jur;
        }
        if (typeof attrs.location === "string" && attrs.location.trim()) {
          service.shardLocation = attrs.location.trim().toLowerCase();
        }
        continue;
      }

      if (directive === "domain") {
        let rawHost = null;
        let attrStr = rest;
        const quotedMatch = /^"([^"]+)"(?:\s+(.*))?$/.exec(rest);
        if (quotedMatch) {
          rawHost = quotedMatch[1].trim().toLowerCase();
          attrStr = quotedMatch[2] || "";
        }
        const attrs = parseAttrs(attrStr, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["host", "zone", "saas"]), "domain", filePath, lineNo);
        if (rawHost && attrs.host !== undefined) {
          throw new BloodSpecError(`Ambiguous @bloodworker.domain host (both positional and host="...")`, filePath, lineNo);
        }
        const host = rawHost || (typeof attrs.host === "string" ? attrs.host.trim().toLowerCase() : null);
        if (!host || !DOMAIN_RE.test(host)) {
          throw new BloodSpecError(`Invalid @bloodworker.domain hostname '${host}'`, filePath, lineNo);
        }
        const zone = typeof attrs.zone === "string" ? attrs.zone.trim().toLowerCase() : host.split(".").slice(-2).join(".");
        const saas = parseBoolAttr(attrs.saas, false);
        if (saas === null) {
          throw new BloodSpecError(`Invalid @bloodworker.domain saas boolean`, filePath, lineNo);
        }
        if (!service.domains.some((d) => d.host === host)) {
          service.domains.push({ host, zone, saas, lineNo });
          if (!service.domain) service.domain = host;
        }
        continue;
      }

      if (directive === "auth") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(
          attrs,
          new Set(["jwks", "issuer", "audience", "scope_claim", "principal_claim"]),
          "auth",
          filePath,
          lineNo
        );
        const jwksUrl = typeof attrs.jwks === "string" ? attrs.jwks.trim() : "";
        if (!isValidJwksUrl(jwksUrl)) {
          throw new BloodSpecError(
            `Invalid @bloodworker.auth jwks='${jwksUrl}' (must be a valid https:// JWKS URL or loopback http://127.0.0.1|localhost|[::1] URL)`,
            filePath,
            lineNo
          );
        }
        service.authConfig = {
          jwksUrl,
          issuer: typeof attrs.issuer === "string" ? attrs.issuer.trim() : null,
          audience: typeof attrs.audience === "string" ? attrs.audience.trim() : null,
          scopeClaim: typeof attrs.scope_claim === "string" ? attrs.scope_claim.trim() : "scope",
          principalClaim: typeof attrs.principal_claim === "string" ? attrs.principal_claim.trim() : "sub",
          lineNo,
        };
        continue;
      }

      if (directive === "mcp") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["oauth", "scopes", "issuer", "resource"]), "mcp", filePath, lineNo);
        const oauth = parseBoolAttr(attrs.oauth, false);
        if (oauth === null) {
          throw new BloodSpecError(`Invalid @bloodworker.mcp oauth boolean`, filePath, lineNo);
        }
        const scopes =
          typeof attrs.scopes === "string"
            ? attrs.scopes.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
            : ["read", "write"];
        service.mcpConfig = {
          oauth,
          scopes,
          issuer: typeof attrs.issuer === "string" ? attrs.issuer.trim() : null,
          resource: typeof attrs.resource === "string" ? attrs.resource.trim() : null,
          lineNo,
        };
        continue;
      }

      if (directive === "waf") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["rate", "action"]), "waf", filePath, lineNo);
        const rateStr = typeof attrs.rate === "string" ? attrs.rate.trim() : "";
        const rm = /^(\d+)\/(sec|min|hour)$/.exec(rateStr);
        if (!rm) {
          throw new BloodSpecError(
            `Invalid @bloodworker.waf rate='${rateStr}' (expected e.g. '100/min', '10/sec', '1000/hour')`,
            filePath,
            lineNo
          );
        }
        const requests = Number.parseInt(rm[1], 10);
        const periodSeconds = rm[2] === "sec" ? 1 : rm[2] === "min" ? 60 : 3600;
        const action = typeof attrs.action === "string" ? attrs.action.trim() : "block";
        if (!VALID_WAF_ACTIONS.has(action)) {
          throw new BloodSpecError(`Invalid @bloodworker.waf action '${action}' (use block, managed_challenge, or log)`, filePath, lineNo);
        }
        const wafRule = { rate: rateStr, requests, periodSeconds, action, lineNo };
        if (pendingRoute) {
          pendingWaf = wafRule;
        } else {
          service.wafRules.push(wafRule);
        }
        continue;
      }

      if (directive === "guard") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(
          attrs,
          new Set(["countries", "deny_countries", "asns", "min_bot_score", "mtls"]),
          "guard",
          filePath,
          lineNo
        );
        const countries =
          typeof attrs.countries === "string"
            ? attrs.countries.split(/[,\s]+/).map((s) => s.trim().toUpperCase()).filter(Boolean)
            : [];
        const denyCountries =
          typeof attrs.deny_countries === "string"
            ? attrs.deny_countries.split(/[,\s]+/).map((s) => s.trim().toUpperCase()).filter(Boolean)
            : [];
        const asns =
          typeof attrs.asns === "string"
            ? attrs.asns.split(/[,\s]+/).map((s) => Number.parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n > 0)
            : [];
        const minBotScore = attrs.min_bot_score !== undefined ? parseIntAttr(attrs.min_bot_score, null) : null;
        if (attrs.min_bot_score !== undefined && (minBotScore === null || minBotScore < 1 || minBotScore > 99)) {
          throw new BloodSpecError(`Invalid @bloodworker.guard min_bot_score '${attrs.min_bot_score}' (must be 1..99)`, filePath, lineNo);
        }
        const mtls = parseBoolAttr(attrs.mtls, false);
        if (mtls === null) {
          throw new BloodSpecError(`Invalid @bloodworker.guard mtls boolean`, filePath, lineNo);
        }
        const guardRule = { countries, denyCountries, minBotScore, mtls, asns, lineNo };
        if (pendingRoute) {
          pendingGuard = guardRule;
        } else {
          service.edgeGuard = guardRule;
        }
        continue;
      }

      if (directive === "access") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["group", "policy", "domain"]), "access", filePath, lineNo);
        const group = typeof attrs.group === "string" ? attrs.group.trim() : "";
        if (!group) {
          throw new BloodSpecError(`@bloodworker.access requires group="..."`, filePath, lineNo);
        }
        const policy = typeof attrs.policy === "string" ? attrs.policy.trim() : "allow";
        if (policy !== "allow" && policy !== "block") {
          throw new BloodSpecError(`Invalid @bloodworker.access policy '${policy}' (use 'allow' or 'block')`, filePath, lineNo);
        }
        const accessRule = {
          group,
          policy,
          domain: typeof attrs.domain === "string" ? attrs.domain.trim().toLowerCase() : null,
          lineNo,
        };
        if (pendingRoute) {
          pendingAccess = accessRule;
        } else {
          service.accessPolicies.push(accessRule);
        }
        continue;
      }

      if (directive === "ai_security") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["pii", "prompt_injection"]), "ai_security", filePath, lineNo);
        const pii = parseBoolAttr(attrs.pii, true);
        const promptInjection = parseBoolAttr(attrs.prompt_injection, true);
        if (pii === null || promptInjection === null) {
          throw new BloodSpecError(`Invalid boolean in @bloodworker.ai_security`, filePath, lineNo);
        }
        service.aiSecurity = { enabled: true, pii, promptInjection, lineNo };
        continue;
      }

      if (directive === "on_r2_upload") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["bucket", "queue", "prefix", "suffix"]), "on_r2_upload", filePath, lineNo);
        const bucket = typeof attrs.bucket === "string" ? attrs.bucket.trim() : "";
        if (!bucket || !/^[A-Z][A-Z0-9_]*$/.test(bucket)) {
          throw new BloodSpecError(`Invalid @bloodworker.on_r2_upload bucket '${bucket}' (must be UPPER_SNAKE_CASE binding)`, filePath, lineNo);
        }
        const queue = typeof attrs.queue === "string" ? attrs.queue.trim() : `${bucket}_EVENTS`;
        if (!/^[A-Z][A-Z0-9_]*$/.test(queue)) {
          throw new BloodSpecError(`Invalid @bloodworker.on_r2_upload queue '${queue}' (must be UPPER_SNAKE_CASE)`, filePath, lineNo);
        }
        service.r2Events.push({
          bucket,
          queue,
          prefix: typeof attrs.prefix === "string" ? attrs.prefix : "",
          suffix: typeof attrs.suffix === "string" ? attrs.suffix : "",
          lineNo,
        });
        continue;
      }

      if (directive === "on_queue") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        const allowedQueueAttrs = new Set([
          "queue",
          "max_batch_size",
          "max_batch_timeout",
          "max_retries",
          "dlq",
          "dead_letter_queue",
          "handler",
        ]);
        for (const k of Object.keys(attrs)) {
          if (!allowedQueueAttrs.has(k)) {
            throw new BloodSpecError(`Unknown attribute '${k}' in @bloodworker.on_queue`, filePath, lineNo);
          }
        }
        const queue = typeof attrs.queue === "string" ? attrs.queue.trim() : "";
        if (!queue || !QUEUE_NAME_RE.test(queue)) {
          throw new BloodSpecError(
            `Invalid @bloodworker.on_queue queue '${queue}' (must be UPPER_SNAKE_CASE or kebab-case queue name)`,
            filePath,
            lineNo
          );
        }
        if (service.queueConsumers.some((c) => c.queue === queue)) {
          throw new BloodSpecError(`Duplicate @bloodworker.on_queue consumer for queue '${queue}'`, filePath, lineNo);
        }
        const maxBatchSize = parseIntAttr(attrs.max_batch_size, 10);
        if (maxBatchSize === null || maxBatchSize < 1 || maxBatchSize > 100) {
          throw new BloodSpecError(
            `Invalid @bloodworker.on_queue max_batch_size '${attrs.max_batch_size}' (must be 1..100)`,
            filePath,
            lineNo
          );
        }
        const maxBatchTimeout = parseIntAttr(attrs.max_batch_timeout, 5);
        if (maxBatchTimeout === null || maxBatchTimeout < 0 || maxBatchTimeout > 60) {
          throw new BloodSpecError(
            `Invalid @bloodworker.on_queue max_batch_timeout '${attrs.max_batch_timeout}' (must be 0..60)`,
            filePath,
            lineNo
          );
        }
        const maxRetries = parseIntAttr(attrs.max_retries, 3);
        if (maxRetries === null || maxRetries < 0 || maxRetries > 10) {
          throw new BloodSpecError(
            `Invalid @bloodworker.on_queue max_retries '${attrs.max_retries}' (must be 0..10)`,
            filePath,
            lineNo
          );
        }
        if (attrs.dlq !== undefined && attrs.dead_letter_queue !== undefined) {
          throw new BloodSpecError(
            `Ambiguous alias in @bloodworker.on_queue: specify either 'dlq' or 'dead_letter_queue', not both`,
            filePath,
            lineNo
          );
        }
        const rawDlq = attrs.dlq !== undefined ? attrs.dlq : attrs.dead_letter_queue;
        let dlq = null;
        if (rawDlq !== undefined) {
          if (typeof rawDlq !== "string" || !QUEUE_NAME_RE.test(rawDlq.trim())) {
            throw new BloodSpecError(
              `Invalid @bloodworker.on_queue dlq '${rawDlq}' (must be UPPER_SNAKE_CASE or kebab-case queue name)`,
              filePath,
              lineNo
            );
          }
          dlq = rawDlq.trim();
        }
        let handler = null;
        if (attrs.handler !== undefined) {
          if (typeof attrs.handler !== "string" || !attrs.handler.trim()) {
            throw new BloodSpecError(`Invalid @bloodworker.on_queue handler`, filePath, lineNo);
          }
          let relHandler = attrs.handler.trim();
          if (relHandler.startsWith("./")) relHandler = relHandler.slice(2);
          if (
            path.isAbsolute(relHandler) ||
            relHandler.includes("\\") ||
            relHandler.includes("..") ||
            !relHandler.startsWith("ext/") ||
            !/^ext\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+(?:\.ts|\.mjs|\.js)?$/.test(relHandler)
          ) {
            throw new BloodSpecError(
              `Invalid @bloodworker.on_queue handler '${attrs.handler}' (must be a relative path under ext/ with no '..' traversal)`,
              filePath,
              lineNo
            );
          }
          if (serviceDir) {
            const extRoot = path.resolve(serviceDir, "ext");
            const absHandler = path.resolve(serviceDir, relHandler);
            const relCheck = path.relative(extRoot, absHandler);
            if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
              throw new BloodSpecError(
                `Invalid @bloodworker.on_queue handler '${attrs.handler}' (escapes ext/ directory)`,
                filePath,
                lineNo
              );
            }
          }
          handler = relHandler;
        }
        service.queueConsumers.push({
          queue,
          queueName: null,
          maxBatchSize,
          maxBatchTimeout,
          maxRetries,
          dlq,
          handler,
          line: lineNo,
          lineNo,
        });
        continue;
      }

      if (directive === "on_email") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["domain", "address"]), "on_email", filePath, lineNo);
        const domain = typeof attrs.domain === "string" ? attrs.domain.trim().toLowerCase() : service.domain;
        service.emailConfig = {
          enabled: true,
          domain: domain || null,
          address: typeof attrs.address === "string" ? attrs.address.trim() : null,
          lineNo,
        };
        continue;
      }

      if (directive === "container") {
        let dockerfile = null;
        let attrStr = rest;
        const qm = /^"([^"]+)"(?:\s+(.*))?$/.exec(rest);
        if (qm) {
          dockerfile = qm[1].trim();
          attrStr = qm[2] || "";
        }
        const attrs = parseAttrs(attrStr, filePath, lineNo);
        assertAllowedAttrs(
          attrs,
          new Set(["dockerfile", "port", "max_instances", "instance_type", "sleep_after"]),
          "container",
          filePath,
          lineNo
        );
        if (dockerfile && attrs.dockerfile !== undefined) {
          throw new BloodSpecError(`Ambiguous @bloodworker.container dockerfile (both positional and dockerfile="...")`, filePath, lineNo);
        }
        dockerfile = dockerfile || (typeof attrs.dockerfile === "string" ? attrs.dockerfile.trim() : "");
        if (!dockerfile) {
          throw new BloodSpecError(`@bloodworker.container requires a Dockerfile path (e.g. "./Dockerfile")`, filePath, lineNo);
        }
        const absDf = path.resolve(serviceDir, dockerfile);
        const relCheck = path.relative(serviceDir, absDf);
        if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
          throw new BloodSpecError(`Container Dockerfile '${dockerfile}' escapes service root`, filePath, lineNo);
        }
        const port = parseIntAttr(attrs.port, 8080);
        const maxInstances = parseIntAttr(attrs.max_instances, 10);
        if (port === null || port < 1 || port > 65535 || maxInstances === null || maxInstances < 1) {
          throw new BloodSpecError(`Invalid port or max_instances in @bloodworker.container`, filePath, lineNo);
        }
        const instanceType = typeof attrs.instance_type === "string" ? attrs.instance_type.trim() : "lite";
        const sleepAfter = typeof attrs.sleep_after === "string" ? attrs.sleep_after.trim() : "5m";
        if (!/^\d+(?:ms|s|m|h)$/.test(sleepAfter)) {
          throw new BloodSpecError(
            `Invalid sleep_after '${sleepAfter}' in @bloodworker.container (expected duration like "30s", "5m", "1h")`,
            filePath,
            lineNo
          );
        }
        service.containers.push({ dockerfile, port, instanceType, maxInstances, sleepAfter, lineNo });
        continue;
      }

      if (directive === "use") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["service", "binding"]), "use", filePath, lineNo);
        const svc = typeof attrs.service === "string" ? attrs.service.trim() : "";
        if (!svc || !SERVICE_NAME_RE.test(svc)) {
          throw new BloodSpecError(`Invalid @bloodworker.use service '${svc}' (must match ^[a-z0-9][a-z0-9-]{0,62}$)`, filePath, lineNo);
        }
        const binding =
          typeof attrs.binding === "string"
            ? attrs.binding.trim()
            : `${svc.toUpperCase().replace(/-/g, "_")}_SVC`;
        if (!/^[A-Z][A-Z0-9_]*$/.test(binding)) {
          throw new BloodSpecError(`Invalid @bloodworker.use binding '${binding}'`, filePath, lineNo);
        }
        if (!service.serviceDeps.some((d) => d.service === svc)) {
          service.serviceDeps.push({ service: svc, binding, lineNo });
        }
        continue;
      }

      if (directive === "state") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["key", "adapter"]), "state", filePath, lineNo);
        const key = typeof attrs.key === "string" ? attrs.key : "tenant_id";
        if (!SQL_IDENT_RE.test(key)) {
          throw new BloodSpecError(`Invalid @bloodworker.state key '${key}' (must match ^[a-z][a-z0-9_]*$)`, filePath, lineNo);
        }
        const adapter = typeof attrs.adapter === "string" ? attrs.adapter : "do";
        if (adapter !== "do" && adapter !== "upstash") {
          throw new BloodSpecError(`Invalid @bloodworker.state adapter '${adapter}' (use 'do' or 'upstash')`, filePath, lineNo);
        }
        service.stateConfig = { key, adapter, lineNo };
        continue;
      }

      if (directive === "pubsub") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["key", "resumable"]), "pubsub", filePath, lineNo);
        const key = typeof attrs.key === "string" ? attrs.key : "room_id";
        if (!SQL_IDENT_RE.test(key)) {
          throw new BloodSpecError(`Invalid @bloodworker.pubsub key '${key}' (must match ^[a-z][a-z0-9_]*$)`, filePath, lineNo);
        }
        const resumable = parseBoolAttr(attrs.resumable, true);
        if (resumable === null) {
          throw new BloodSpecError(`Invalid @bloodworker.pubsub resumable boolean`, filePath, lineNo);
        }
        service.pubsubConfig = { key, resumable, lineNo };
        if (!service.shardKey) service.shardKey = key;
        continue;
      }

      if (directive === "table") {
        const tbl = parseTableDirective(rest, filePath, lineNo);
        if (service.tables.some((t) => t.name === tbl.name)) {
          throw new BloodSpecError(`Duplicate @bloodworker.table '${tbl.name}'`, filePath, lineNo);
        }
        if (tbl.scope === "shard" && tbl.shardKey && !service.shardKey) {
          service.shardKey = tbl.shardKey;
        }
        service.tables.push(tbl);
        continue;
      }

      if (directive === "binding") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(
          attrs,
          new Set([
            "kind",
            "name",
            "replication",
            "bucket",
            "database",
            "namespace",
            "queue",
            "index",
            "resource_name",
            "id",
            "class_name",
            "workflow_name",
            "handler",
            "dataset",
          ]),
          "binding",
          filePath,
          lineNo
        );
        const rawKind = attrs.kind ? String(attrs.kind).toLowerCase() : "";
        const canonicalKind = BINDING_KIND_ALIASES[rawKind] || rawKind;
        if (!canonicalKind || !VALID_BINDING_KINDS.has(canonicalKind)) {
          throw new BloodSpecError(
            `Invalid @bloodworker.binding kind '${attrs.kind}'. Allowed: ${[...VALID_BINDING_KINDS, ...Object.keys(BINDING_KIND_ALIASES)].join(", ")}`,
            filePath,
            lineNo
          );
        }
        if (!attrs.name || !/^[A-Z][A-Z0-9_]*$/.test(String(attrs.name))) {
          throw new BloodSpecError(
            `Invalid @bloodworker.binding name '${attrs.name}' (must be UPPER_SNAKE_CASE)`,
            filePath,
            lineNo
          );
        }
        if (service.bindings.some((b) => b.name === String(attrs.name))) {
          throw new BloodSpecError(`Duplicate @bloodworker.binding name '${attrs.name}'`, filePath, lineNo);
        }
        if (canonicalKind === "images" && service.bindings.some((b) => b.kind === "images")) {
          throw new BloodSpecError(
            `Duplicate @bloodworker.binding kind="images": Cloudflare Workers supports at most one Images binding per Worker`,
            filePath,
            lineNo
          );
        }
        if (canonicalKind !== "workflow" && (attrs.class_name !== undefined || attrs.workflow_name !== undefined || attrs.handler !== undefined)) {
          throw new BloodSpecError(
            `Attributes 'class_name', 'workflow_name', and 'handler' are only valid on @bloodworker.binding kind="workflow"`,
            filePath,
            lineNo
          );
        }
        if (canonicalKind !== "analytics_engine" && attrs.dataset !== undefined) {
          throw new BloodSpecError(
            `Attribute 'dataset' is only valid on @bloodworker.binding kind="analytics_engine"`,
            filePath,
            lineNo
          );
        }
        let className = null;
        let handler = null;
        if (canonicalKind === "workflow") {
          const rawCls = typeof attrs.class_name === "string" ? attrs.class_name.trim() : "";
          const RESERVED_EXPORT_CLASSES = new Set([
            "BwServiceDO",
            "BwShardDO",
            "BwStateDO",
            "BwRoomDO",
            "BwLedgerDO",
            "BwRpcEntrypoint",
            "ServiceRpcEntrypoint",
          ]);
          if (!rawCls || !/^[A-Z][a-zA-Z0-9_]{1,62}$/.test(rawCls) || RESERVED_EXPORT_CLASSES.has(rawCls)) {
            throw new BloodSpecError(
              `Invalid or missing @bloodworker.binding class_name '${attrs.class_name ?? ""}' for kind="workflow" (must be a non-reserved PascalCase TypeScript class identifier)`,
              filePath,
              lineNo
            );
          }
          if (service.bindings.some((b) => b.kind === "workflow" && b.className === rawCls)) {
            throw new BloodSpecError(
              `Duplicate @bloodworker.binding workflow class_name '${rawCls}'`,
              filePath,
              lineNo
            );
          }
          className = rawCls;
          const rawHandler = attrs.handler !== undefined ? String(attrs.handler).trim() : "ext/workflows.ts";
          if (!rawHandler) {
            throw new BloodSpecError(`Invalid empty @bloodworker.binding handler`, filePath, lineNo);
          }
          let relHandler = rawHandler.startsWith("./") ? rawHandler.slice(2) : rawHandler;
          if (
            path.isAbsolute(relHandler) ||
            relHandler.includes("\\") ||
            relHandler.includes("..") ||
            !relHandler.startsWith("ext/") ||
            !/^ext\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_.-]+(?:\.ts|\.mjs|\.js)?$/.test(relHandler)
          ) {
            throw new BloodSpecError(
              `Invalid @bloodworker.binding workflow handler '${attrs.handler}' (must be a relative path under ext/ with no '..' traversal)`,
              filePath,
              lineNo
            );
          }
          if (serviceDir) {
            const extRoot = path.resolve(serviceDir, "ext");
            const absHandler = path.resolve(serviceDir, relHandler);
            const relCheck = path.relative(extRoot, absHandler);
            if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
              throw new BloodSpecError(
                `Invalid @bloodworker.binding workflow handler '${attrs.handler}' (escapes ext/ directory)`,
                filePath,
                lineNo
              );
            }
          }
          handler = relHandler;
        }
        const explicitResourceName =
          attrs.bucket ??
          attrs.database ??
          attrs.namespace ??
          attrs.queue ??
          attrs.index ??
          attrs.workflow_name ??
          attrs.dataset ??
          attrs.resource_name ??
          null;
        if (explicitResourceName !== null) {
          const rn = String(explicitResourceName).trim();
          if (!/^[a-z0-9][a-z0-9_-]{1,62}$/i.test(rn)) {
            throw new BloodSpecError(
              `Invalid @bloodworker.binding resource name '${rn}' (must match /^[a-z0-9][a-z0-9_-]{1,62}$/i)`,
              filePath,
              lineNo
            );
          }
        }
        const explicitResourceId = attrs.id !== undefined ? String(attrs.id).trim() : null;
        if (explicitResourceId !== null && !/^[a-zA-Z0-9_-]{2,128}$/.test(explicitResourceId)) {
          throw new BloodSpecError(
            `Invalid @bloodworker.binding id '${explicitResourceId}'`,
            filePath,
            lineNo
          );
        }
        service.bindings.push({
          kind: canonicalKind,
          rawKind,
          name: String(attrs.name),
          replication: typeof attrs.replication === "string" ? attrs.replication : null,
          resourceName: explicitResourceName !== null ? String(explicitResourceName).trim() : null,
          resourceId: explicitResourceId,
          ...(className ? { className } : {}),
          ...(handler ? { handler } : {}),
          lineNo,
        });
        continue;
      }

      if (directive === "obligation") {
        const ob = parseObligationDirective(rest, filePath, lineNo);
        if (seenObligationIds.has(ob.id)) {
          throw new BloodSpecError(`Duplicate @bloodworker.obligation id '${ob.id}'`, filePath, lineNo);
        }
        seenObligationIds.add(ob.id);
        service.hasV2Declarations = true;
        if (pendingRoute) {
          ob.scope = "route";
          pendingObligations.push(ob);
        } else {
          ob.scope = "service";
          ob.routeId = null;
          service.obligations.push(ob);
        }
        continue;
      }

      if (directive === "design_ref") {
        if (pendingRoute) {
          throw new BloodSpecError(`@bloodworker.design_ref must appear at service level, not inside @bloodworker.route`, filePath, lineNo);
        }
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["path"]), "design_ref", filePath, lineNo);
        const rawPath = typeof attrs.path === "string" ? attrs.path.trim() : "";
        if (!rawPath) {
          throw new BloodSpecError(`@bloodworker.design_ref requires non-empty path="./design.json"`, filePath, lineNo);
        }
        if (
          path.isAbsolute(rawPath) ||
          rawPath.includes("\\") ||
          rawPath.split("/").some((seg) => seg === "..")
        ) {
          throw new BloodSpecError(
            `@bloodworker.design_ref path '${rawPath}' must be a relative path inside the service root (path traversal rejected)`,
            filePath,
            lineNo
          );
        }
        const rootBase = serviceDir ? path.resolve(serviceDir) : path.dirname(path.resolve(filePath));
        const absRef = path.resolve(rootBase, rawPath);
        const relCheck = path.relative(rootBase, absRef);
        if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
          throw new BloodSpecError(
            `@bloodworker.design_ref path '${rawPath}' escapes service root (path traversal rejected)`,
            filePath,
            lineNo
          );
        }
        const normalizedRel = relCheck.split(path.sep).join("/");
        if (seenDesignRefs.has(normalizedRel)) {
          throw new BloodSpecError(`Duplicate @bloodworker.design_ref '${normalizedRel}'`, filePath, lineNo);
        }
        seenDesignRefs.add(normalizedRel);
        service.hasV2Declarations = true;
        service.designRefs.push(normalizedRel);
        continue;
      }

      if (directive === "route") {
        if (pendingRoute) {
          throw new BloodSpecError(
            `@bloodworker.route at line ${pendingRoute.lineNo} was not followed by a pub fn handler`,
            filePath,
            lineNo
          );
        }
        const m = /^([A-Z]+)\s+(\S+)(?:\s+(.*))?$/.exec(rest);
        if (!m) {
          throw new BloodSpecError(
            `Invalid @bloodworker.route syntax (expected: METHOD /path [key=value...])`,
            filePath,
            lineNo
          );
        }
        const method = m[1];
        const rawPath = m[2];
        const attrRaw = m[3] || "";
        if (!VALID_METHODS.has(method)) {
          throw new BloodSpecError(`Unsupported HTTP method '${method}'`, filePath, lineNo);
        }
        const parsedPattern = parseRoutePattern(rawPath, filePath, lineNo);
        const routeKey = `${method} ${parsedPattern.normalized}`;
        if (seenRouteKeys.has(routeKey)) {
          throw new BloodSpecError(`Duplicate route declaration '${routeKey}'`, filePath, lineNo);
        }
        const structuralKey = `${method} /${parsedPattern.segments.map((s) => (s.kind === "param" ? "{*}" : s.value)).join("/")}`;
        if (seenStructuralRoutes.has(structuralKey)) {
          throw new BloodSpecError(
            `Ambiguous route alias '${routeKey}' conflicts structurally with '${seenStructuralRoutes.get(structuralKey)}'`,
            filePath,
            lineNo
          );
        }
        seenRouteKeys.add(routeKey);
        seenStructuralRoutes.set(structuralKey, routeKey);

        const attrs = parseAttrs(attrRaw, filePath, lineNo);
        const allowedRouteAttrs = new Set(["summary", "description", "tier", "cost", "idempotent", "sse", "cache_ttl", "verify_hmac", "hmac_header", "auth", "shard", "tenant_required"]);
        for (const k of Object.keys(attrs)) {
          if (!allowedRouteAttrs.has(k)) {
            throw new BloodSpecError(`Unknown attribute '${k}' in @bloodworker.route`, filePath, lineNo);
          }
        }
        const tier = String(attrs.tier || (method === "GET" ? "read_only" : "mutating"));
        if (!VALID_TIERS.has(tier)) {
          throw new BloodSpecError(
            `Invalid safety tier '${tier}' (use read_only, mutating, or requires_approval)`,
            filePath,
            lineNo
          );
        }
        const cost = parseIntAttr(attrs.cost, tier === "read_only" ? 1 : tier === "mutating" ? 3 : 5);
        if (cost === null || cost < 0 || cost > 1000) {
          throw new BloodSpecError(`Invalid route budget cost '${attrs.cost}'`, filePath, lineNo);
        }
        const idempotent = parseBoolAttr(attrs.idempotent, method !== "GET");
        const sse = parseBoolAttr(attrs.sse, false);
        const tenantRequired = parseBoolAttr(attrs.tenant_required, false);
        if (idempotent === null || sse === null || tenantRequired === null) {
          throw new BloodSpecError(`Invalid boolean attribute in @bloodworker.route`, filePath, lineNo);
        }
        const cacheTtl = parseIntAttr(attrs.cache_ttl, 0);
        if (cacheTtl === null) {
          throw new BloodSpecError(`Invalid cache_ttl '${attrs.cache_ttl}'`, filePath, lineNo);
        }
        let verifyHmac = null;
        if (attrs.verify_hmac !== undefined) {
          if (typeof attrs.verify_hmac !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(attrs.verify_hmac)) {
            throw new BloodSpecError(
              `Invalid verify_hmac secret name '${attrs.verify_hmac}' (must be UPPER_SNAKE_CASE)`,
              filePath,
              lineNo
            );
          }
          verifyHmac = attrs.verify_hmac;
        }

        let hmacHeader = null;
        if (attrs.hmac_header !== undefined) {
          if (typeof attrs.hmac_header !== "string" || !/^[a-zA-Z0-9_-]{1,64}$/.test(attrs.hmac_header.trim())) {
            throw new BloodSpecError(
              `Invalid hmac_header '${attrs.hmac_header}' in @bloodworker.route`,
              filePath,
              lineNo
            );
          }
          hmacHeader = attrs.hmac_header.trim();
        }

        let auth;
        const explicitAuth = attrs.auth !== undefined;
        if (explicitAuth) {
          const rawAuth = String(attrs.auth);
          if (!VALID_ROUTE_AUTH.has(rawAuth)) {
            throw new BloodSpecError(
              `Invalid @bloodworker.route auth '${rawAuth}' (use 'public', 'required', 'hmac', or 'optional')`,
              filePath,
              lineNo
            );
          }
          auth = rawAuth;
        } else if (verifyHmac) {
          auth = "hmac";
        } else if (method === "GET" && parsedPattern.normalized === "/health") {
          auth = "public";
        } else if (service.auth === "required") {
          auth = "required";
        } else if (service.auth === "public") {
          auth = "public";
        } else {
          auth = "optional";
        }
        if (auth === "hmac" && !verifyHmac) {
          throw new BloodSpecError(
            `@bloodworker.route with auth="hmac" requires verify_hmac="<UPPER_SNAKE_SECRET>"`,
            filePath,
            lineNo
          );
        }

        let shardParam = null;
        if (attrs.shard !== undefined) {
          if (typeof attrs.shard !== "string" || !parsedPattern.params.includes(attrs.shard)) {
            throw new BloodSpecError(
              `@bloodworker.route shard='${attrs.shard}' does not match any {param} in '${parsedPattern.normalized}'`,
              filePath,
              lineNo
            );
          }
          shardParam = attrs.shard;
        }

        pendingRoute = {
          method,
          pattern: parsedPattern.normalized,
          segments: parsedPattern.segments,
          params: parsedPattern.params,
          summary: String(attrs.summary || `${method} ${parsedPattern.normalized}`),
          description: String(attrs.description || attrs.summary || `BloodWorker route ${method} ${parsedPattern.normalized}`),
          tier,
          cost,
          idempotent,
          sse,
          cacheTtl,
          verifyHmac,
          hmacHeader,
          auth,
          explicitAuth,
          shardParam,
          tenantRequired,
          lineNo,
        };
        pendingExtracts = [];
        pendingValidates = [];
        pendingExample = null;
        pendingMutation = null;
        pendingNeeds = [];
        pendingCache = null;
        pendingDeprecated = null;
        pendingReturns = [];
        pendingObligations = [];
        pendingWaf = null;
        pendingGuard = null;
        pendingAccess = null;
        pendingUngroundedOk = null;
        continue;
      }

      if (directive === "needs") {
        if (!pendingRoute) {
          throw new BloodSpecError(`@bloodworker.needs must appear after @bloodworker.route`, filePath, lineNo);
        }
        const tokens = rest.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
        for (const t of tokens) {
          const extMatch = EXT_CAP_RE.exec(t);
          const svcMatch = SVC_CAP_RE.exec(t);
          if (extMatch) {
            if (!service.extCapabilities.includes(extMatch[1])) {
              service.extCapabilities.push(extMatch[1]);
            }
          } else if (svcMatch) {
            const svc = svcMatch[1];
            if (!service.serviceDeps.some((d) => d.service === svc)) {
              service.serviceDeps.push({
                service: svc,
                binding: `${svc.toUpperCase().replace(/-/g, "_")}_SVC`,
                lineNo,
              });
            }
          } else if (!VALID_CAP_EFFECTS.has(t)) {
            throw new BloodSpecError(
              `Unknown capability effect '${t}' in @bloodworker.needs. Allowed: ${[...VALID_CAP_EFFECTS].join(", ")}, ext.<Name>, service.<name>`,
              filePath,
              lineNo
            );
          }
          if (t === "cf.Email" && !service.emailConfig) {
            service.emailConfig = { enabled: true, domain: service.domain, address: null, lineNo };
          }
          if (!pendingNeeds.includes(t)) pendingNeeds.push(t);
        }
        continue;
      }

      if (directive === "cache") {
        if (!pendingRoute) {
          throw new BloodSpecError(`@bloodworker.cache must appear after @bloodworker.route`, filePath, lineNo);
        }
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["ttl", "scope"]), "cache", filePath, lineNo);
        const ttl = parseIntAttr(attrs.ttl, null);
        if (ttl === null || ttl < 1 || ttl > 86400) {
          throw new BloodSpecError(`Invalid @bloodworker.cache ttl '${attrs.ttl}' (must be 1..86400)`, filePath, lineNo);
        }
        const scope = attrs.scope ? String(attrs.scope) : "public";
        if (scope !== "public" && scope !== "private") {
          throw new BloodSpecError(`Invalid @bloodworker.cache scope '${scope}'`, filePath, lineNo);
        }
        pendingCache = { ttl, scope };
        continue;
      }

      if (directive === "deprecated") {
        if (!pendingRoute) {
          throw new BloodSpecError(`@bloodworker.deprecated must appear after @bloodworker.route`, filePath, lineNo);
        }
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["reason"]), "deprecated", filePath, lineNo);
        pendingDeprecated = typeof attrs.reason === "string" ? attrs.reason : "deprecated";
        continue;
      }

      if (directive === "mutation") {
        if (!pendingRoute) {
          throw new BloodSpecError(`@bloodworker.mutation must appear after @bloodworker.route`, filePath, lineNo);
        }
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["kind", "reversible", "max_stage_ttl_ms"]), "mutation", filePath, lineNo);
        const kind = String(attrs.kind || "transfer");
        if (!VALID_MUTATION_KINDS.has(kind)) {
          throw new BloodSpecError(
            `Invalid @bloodworker.mutation kind '${kind}'. Allowed: ${[...VALID_MUTATION_KINDS].join(", ")}`,
            filePath,
            lineNo
          );
        }
        const reversible = parseBoolAttr(attrs.reversible, true);
        if (reversible === null) {
          throw new BloodSpecError(`Invalid reversible boolean in @bloodworker.mutation`, filePath, lineNo);
        }
        const maxStageTtlMs = parseIntAttr(attrs.max_stage_ttl_ms, 60_000);
        if (maxStageTtlMs === null || maxStageTtlMs < 1_000 || maxStageTtlMs > 300_000) {
          throw new BloodSpecError(
            `Invalid max_stage_ttl_ms '${attrs.max_stage_ttl_ms}' (must be in 1000..=300000)`,
            filePath,
            lineNo
          );
        }
        pendingMutation = { kind, reversible, maxStageTtlMs };
        continue;
      }

      if (directive === "redact") {
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["fields"]), "redact", filePath, lineNo);
        const rawFields = typeof attrs.fields === "string" ? attrs.fields.trim() : "";
        const fieldList = rawFields
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter(Boolean);
        if (fieldList.length === 0 || fieldList.some((f) => !/^[a-zA-Z_][a-zA-Z0-9_-]{0,63}$/.test(f))) {
          throw new BloodSpecError(
            `Invalid @bloodworker.redact fields '${attrs.fields}' (expected comma-separated field names like fields="llmApiKey,secretToken")`,
            filePath,
            lineNo
          );
        }
        const targetList = pendingRoute ? pendingRedactFields : service.redactFields;
        for (const f of fieldList) {
          if (!targetList.includes(f)) targetList.push(f);
        }
        continue;
      }

      if (directive === "extract") {
        if (!pendingRoute) {
          throw new BloodSpecError(`@bloodworker.extract must appear after @bloodworker.route`, filePath, lineNo);
        }
        const VALID_PATH_PATTERNS = new Set(["slug", "uuid", "alnum", "int", "safe_key"]);
        const tokens = rest.split(/\s+/).filter(Boolean);
        let pendingPatternAttr = null;
        let pendingExampleAttr = null;
        const extractTokens = [];
        for (const tok of tokens) {
          const pm = /^pattern=(?:"([^"]+)"|'([^']+)'|([a-z0-9_]+))$/i.exec(tok);
          if (pm) {
            const pVal = (pm[1] || pm[2] || pm[3] || "").trim().toLowerCase();
            if (!VALID_PATH_PATTERNS.has(pVal)) {
              throw new BloodSpecError(
                `Invalid @bloodworker.extract pattern '${pVal}' (allowed: ${[...VALID_PATH_PATTERNS].join(", ")})`,
                filePath,
                lineNo
              );
            }
            pendingPatternAttr = pVal;
            continue;
          }
          const em = /^example=(?:"([^"]+)"|'([^']+)'|([^\s]+))$/i.exec(tok);
          if (em) {
            const eVal = (em[1] || em[2] || em[3] || "").trim();
            if (!eVal || eVal.includes("..") || eVal.includes("/") || eVal.includes("\\")) {
              throw new BloodSpecError(
                `Invalid @bloodworker.extract example '${eVal}' (must be a safe single path segment)`,
                filePath,
                lineNo
              );
            }
            pendingExampleAttr = eVal;
            continue;
          }
          extractTokens.push(tok);
        }
        for (const tok of extractTokens) {
          const parts = tok.split(":");
          const kind = parts[0];
          const name = parts[1];
          const inlinePat = parts[2] ? parts[2].trim().toLowerCase() : null;
          if (!VALID_EXTRACT_KINDS.has(kind) || !name || !/^[a-zA-Z0-9_-]+$/.test(name) || parts.length > 3) {
            throw new BloodSpecError(
              `Invalid @bloodworker.extract token '${tok}' (expected path|query|header|cookie:name[:pattern])`,
              filePath,
              lineNo
            );
          }
          const resolvedPattern = inlinePat || (kind === "path" ? pendingPatternAttr : null);
          const resolvedExample = kind === "path" ? pendingExampleAttr : null;
          if (resolvedPattern && !VALID_PATH_PATTERNS.has(resolvedPattern)) {
            throw new BloodSpecError(
              `Invalid @bloodworker.extract pattern '${resolvedPattern}' (allowed: ${[...VALID_PATH_PATTERNS].join(", ")})`,
              filePath,
              lineNo
            );
          }
          if (kind === "path" && !pendingRoute.params.includes(name)) {
            throw new BloodSpecError(
              `@bloodworker.extract path:${name} does not match any {${name}} param in '${pendingRoute.pattern}'`,
              filePath,
              lineNo
            );
          }
          if (kind === "header") {
            const low = name.toLowerCase();
            if (low === "authorization") {
              throw new BloodSpecError(
                `@bloodworker.extract header:authorization is forbidden (auth credentials are verified by edge Web Crypto; use ctx.principal and ctx.scope)`,
                filePath,
                lineNo
              );
            }
            if (low === "cookie") {
              throw new BloodSpecError(
                `@bloodworker.extract header:cookie is forbidden (use @bloodworker.extract cookie:<name> and ctx.cookie("<name>") instead)`,
                filePath,
                lineNo
              );
            }
          }
          if (pendingExtracts.some((e) => e.kind === kind && e.name === name)) {
            throw new BloodSpecError(`Duplicate @bloodworker.extract '${tok}'`, filePath, lineNo);
          }
          pendingExtracts.push({
            kind,
            name,
            ...(resolvedPattern ? { pattern: resolvedPattern } : {}),
            ...(resolvedExample ? { example: resolvedExample } : {}),
          });
        }
        continue;
      }

      if (directive === "validate") {
        if (!pendingRoute) {
          throw new BloodSpecError(`@bloodworker.validate must appear after @bloodworker.route`, filePath, lineNo);
        }
        const parsedRules = parseValidateTokens(rest, filePath, lineNo);
        for (const r of parsedRules) {
          if (pendingValidates.some((existing) => existing.field === r.field)) {
            throw new BloodSpecError(`Duplicate @bloodworker.validate rule for field '${r.field}'`, filePath, lineNo);
          }
          pendingValidates.push(r);
        }
        continue;
      }

      if (directive === "example") {
        if (!pendingRoute) {
          throw new BloodSpecError(`@bloodworker.example must appear after @bloodworker.route`, filePath, lineNo);
        }
        try {
          JSON.parse(rest);
        } catch (err) {
          throw new BloodSpecError(`Invalid JSON in @bloodworker.example: ${err.message}`, filePath, lineNo);
        }
        pendingExample = rest;
        continue;
      }

      if (directive === "returns") {
        if (!pendingRoute) {
          throw new BloodSpecError(`@bloodworker.returns must appear after @bloodworker.route`, filePath, lineNo);
        }
        // Support bare shorthand `outcome:enum(ok|denied)` OUTSIDE quoted attributes (never rewrite inside schema="...")
        let normalizedRest = "";
        let inQuotes = false;
        let escaped = false;
        let buf = "";
        const flushUnquoted = () => {
          if (!buf) return;
          normalizedRest += buf.replace(
            /\boutcome:enum\(([^)]+)\)/g,
            (_m, vals) => `outcome="enum(${String(vals).trim()})"`
          );
          buf = "";
        };
        for (let ci = 0; ci < rest.length; ci++) {
          const ch = rest[ci];
          if (inQuotes) {
            normalizedRest += ch;
            if (escaped) {
              escaped = false;
            } else if (ch === "\\") {
              escaped = true;
            } else if (ch === '"') {
              inQuotes = false;
            }
          } else if (ch === '"') {
            flushUnquoted();
            inQuotes = true;
            normalizedRest += ch;
          } else {
            buf += ch;
          }
        }
        flushUnquoted();
        const attrs = parseAttrs(normalizedRest, filePath, lineNo);
        assertAllowedAttrs(
          attrs,
          new Set(["status", "content_type", "extra", "description", "schema", "outcome"]),
          "returns",
          filePath,
          lineNo
        );
        /** @type {Array<string | null>} */
        let outcomeList = [null];
        if (attrs.outcome !== undefined) {
          if (typeof attrs.outcome !== "string" || !attrs.outcome.trim()) {
            throw new BloodSpecError(
              `Invalid @bloodworker.returns outcome '${attrs.outcome}' (expected non-empty outcome label)`,
              filePath,
              lineNo
            );
          }
          const rawOutcome = attrs.outcome.trim();
          const enumWrapped = /^enum\(([^)]+)\)$/.exec(rawOutcome);
          const rawChoices = (enumWrapped ? enumWrapped[1] : rawOutcome)
            .split("|")
            .map((s) => s.trim())
            .filter(Boolean);
          if (rawChoices.length === 0) {
            throw new BloodSpecError(
              `Invalid @bloodworker.returns outcome '${attrs.outcome}' (expected non-empty outcome label)`,
              filePath,
              lineNo
            );
          }
          for (const choice of rawChoices) {
            if (!/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/.test(choice)) {
              throw new BloodSpecError(
                `Invalid @bloodworker.returns outcome '${attrs.outcome}' (expected non-empty outcome label)`,
                filePath,
                lineNo
              );
            }
          }
          outcomeList = rawChoices;
        }
        const status = /** @type {number | null} */ (parseIntAttr(attrs.status, 200));
        if (status === null || status < 100 || status > 599) {
          throw new BloodSpecError(`Invalid @bloodworker.returns status '${attrs.status}' (must be 100..599)`, filePath, lineNo);
        }
        let contentType = "application/json";
        if (attrs.content_type !== undefined) {
          if (typeof attrs.content_type !== "string" || !CONTENT_TYPE_RE.test(attrs.content_type.trim())) {
            throw new BloodSpecError(
              `Invalid @bloodworker.returns content_type '${attrs.content_type}' (expected MIME type e.g. 'application/json' or 'text/plain')`,
              filePath,
              lineNo
            );
          }
          contentType = attrs.content_type.trim();
        }
        let extra = service.profile === "verified" ? "deny" : "allow";
        let extraExplicit = false;
        if (attrs.extra !== undefined) {
          if (typeof attrs.extra !== "string" || !VALID_RETURNS_EXTRA.has(attrs.extra.trim())) {
            throw new BloodSpecError(
              `Invalid @bloodworker.returns extra '${attrs.extra}' (use 'allow' or 'deny')`,
              filePath,
              lineNo
            );
          }
          extra = attrs.extra.trim();
          extraExplicit = true;
        }
        if (attrs.schema === true) {
          throw new BloodSpecError(`@bloodworker.returns schema requires a value (schema="...")`, filePath, lineNo);
        }
        const schemaRaw = typeof attrs.schema === "string" ? attrs.schema.trim() : "";
        const fields = schemaRaw ? parseReturnSchemaTokens(schemaRaw, filePath, lineNo) : [];
        const description = typeof attrs.description === "string" ? attrs.description : null;
        for (const outcome of outcomeList) {
          if (
            pendingReturns.some(
              (ret) => ret.status === status && (!outcome || !ret.outcome || ret.outcome === outcome)
            )
          ) {
            throw new BloodSpecError(
              `Duplicate @bloodworker.returns status '${status}' on route '${pendingRoute.method} ${pendingRoute.pattern}'`,
              filePath,
              lineNo
            );
          }
          pendingReturns.push({ status, contentType, extra, extraExplicit, schemaRaw, fields, description, outcome, lineNo });
        }
        continue;
      }

      if (directive === "workflow") {
        if (pendingRoute) {
          throw new BloodSpecError(`@bloodworker.workflow must appear at service level, not inside @bloodworker.route`, filePath, lineNo);
        }
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(
          attrs,
          new Set([
            "id",
            "service",
            "max_mutating_attempts",
            "max_lookup_attempts",
            "initial",
            "key",
            "terminal",
            "recovery",
          ]),
          "workflow",
          filePath,
          lineNo
        );
        const wfId = typeof attrs.id === "string" ? attrs.id.trim() : "";
        if (!wfId || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(wfId)) {
          throw new BloodSpecError(`Invalid @bloodworker.workflow id '${attrs.id}'`, filePath, lineNo);
        }
        if (service.workflows.some((/** @type {any} */ w) => w.id === wfId)) {
          throw new BloodSpecError(`Duplicate @bloodworker.workflow id '${wfId}'`, filePath, lineNo);
        }
        const wfEntry = {
          id: wfId,
          service: typeof attrs.service === "string" && attrs.service.trim() ? attrs.service.trim() : null,
          maxMutatingAttempts:
            attrs.max_mutating_attempts !== undefined ? parseIntAttr(attrs.max_mutating_attempts, null) : 3,
          maxMutatingAttemptsRaw: attrs.max_mutating_attempts,
          maxLookupAttempts:
            attrs.max_lookup_attempts !== undefined ? parseIntAttr(attrs.max_lookup_attempts, null) : 2,
          maxLookupAttemptsRaw: attrs.max_lookup_attempts,
          initial: typeof attrs.initial === "string" ? attrs.initial.trim() : "",
          key:
            typeof attrs.key === "string"
              ? attrs.key
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
              : [],
          terminal:
            typeof attrs.terminal === "string"
              ? attrs.terminal
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
              : [],
          recovery: typeof attrs.recovery === "string" ? attrs.recovery.trim() : "",
          transitions: [],
          lineNo,
        };
        service.workflows.push(wfEntry);
        service.hasV2Declarations = true;
        activeWorkflow = wfEntry;
        continue;
      }

      if (directive === "transition") {
        if (pendingRoute) {
          throw new BloodSpecError(`@bloodworker.transition must appear at service level, not inside @bloodworker.route`, filePath, lineNo);
        }
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(
          attrs,
          new Set(["id", "workflow", "from", "call", "outcomes"]),
          "transition",
          filePath,
          lineNo
        );
        const targetWfId = typeof attrs.workflow === "string" && attrs.workflow.trim() ? attrs.workflow.trim() : null;
        const targetWf = targetWfId
          ? service.workflows.find((/** @type {any} */ w) => w.id === targetWfId)
          : activeWorkflow;
        if (!targetWf) {
          throw new BloodSpecError(
            `@bloodworker.transition requires an active @bloodworker.workflow or matching workflow="..."`,
            filePath,
            lineNo
          );
        }
        const trId = typeof attrs.id === "string" ? attrs.id.trim() : "";
        if (!trId || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(trId)) {
          throw new BloodSpecError(`Invalid @bloodworker.transition id '${attrs.id}'`, filePath, lineNo);
        }
        const outcomesRaw = typeof attrs.outcomes === "string" ? attrs.outcomes.trim() : "";
        /** @type {Record<string, string>} */
        const outcomesMap = {};
        if (outcomesRaw) {
          for (const pair of outcomesRaw.split(",").map((s) => s.trim()).filter(Boolean)) {
            const colonIdx = pair.indexOf(":");
            if (colonIdx <= 0 || colonIdx === pair.length - 1) {
              throw new BloodSpecError(
                `Invalid @bloodworker.transition outcome mapping '${pair}' (expected label:targetState)`,
                filePath,
                lineNo
              );
            }
            const label = pair.slice(0, colonIdx).trim();
            const nextState = pair.slice(colonIdx + 1).trim();
            if (Object.prototype.hasOwnProperty.call(outcomesMap, label)) {
              throw new BloodSpecError(
                `Duplicate outcome '${label}' in @bloodworker.transition '${trId}'`,
                filePath,
                lineNo
              );
            }
            outcomesMap[label] = nextState;
          }
        }
        targetWf.transitions.push({
          id: trId,
          workflow: targetWf.id,
          from: typeof attrs.from === "string" ? attrs.from.trim() : "",
          call: typeof attrs.call === "string" ? attrs.call.trim() : "",
          outcomes: outcomesMap,
          outcomesRaw,
          lineNo,
        });
        continue;
      }

      if (directive === "ungrounded_ok") {
        if (!pendingRoute) {
          throw new BloodSpecError(`@bloodworker.ungrounded_ok must appear after @bloodworker.route`, filePath, lineNo);
        }
        const attrs = parseAttrs(rest, filePath, lineNo);
        assertAllowedAttrs(attrs, new Set(["reason"]), "ungrounded_ok", filePath, lineNo);
        const reason = typeof attrs.reason === "string" ? attrs.reason.trim() : "";
        if (!reason) {
          throw new BloodSpecError(
            `@bloodworker.ungrounded_ok requires a non-empty reason="..." justification`,
            filePath,
            lineNo
          );
        }
        pendingUngroundedOk = { reason, lineNo };
        continue;
      }

      throw new BloodSpecError(`Unknown directive '@bloodworker.${directive}'`, filePath, lineNo);
    }

    // Attach pending @bloodworker.route to the next pub fn declaration
    if (pendingRoute) {
      if (trimmed === "" || trimmed.startsWith("///") || trimmed.startsWith("//") || trimmed.startsWith("@")) {
        continue;
      }
      const fnMatch = /^pub\s+fn\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(([^)]*)\)\s*->\s*BwResp\b/.exec(trimmed);
      if (!fnMatch) {
        throw new BloodSpecError(
          `@bloodworker.route at line ${pendingRoute.lineNo} must precede 'pub fn <name>(ctx: BwCtx) -> BwResp'`,
          filePath,
          lineNo
        );
      }
      const handlerName = fnMatch[1];
      const routeId = handlerName.startsWith("handle_") ? handlerName.slice(7) : handlerName;
      if (seenHandlers.has(handlerName)) {
        throw new BloodSpecError(`Duplicate route handler function '${handlerName}'`, filePath, lineNo);
      }
      if (seenRouteIds.has(routeId)) {
        throw new BloodSpecError(
          `Duplicate normalized route id '${routeId}' (from handler '${handlerName}')`,
          filePath,
          lineNo
        );
      }
      seenHandlers.add(handlerName);
      seenRouteIds.add(routeId);
      // Parse optional Blood `needs { cf.Tenant, ... }` clause directly from function signature
      const needsMatch = /\bneeds\s*\{([^}]*)\}/.exec(trimmed);
      if (needsMatch) {
        for (const t of needsMatch[1].split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)) {
          if (!pendingNeeds.includes(t)) pendingNeeds.push(t);
        }
      }

      // Compiler-enforced multi-tenancy: sharded or tenant_required routes MUST declare cf.Tenant!
      if ((pendingRoute.shardParam || pendingRoute.tenantRequired) && !pendingNeeds.includes("cf.Tenant")) {
        throw new BloodSpecError(
          `[MISSING_TENANT_EFFECT] Route '${pendingRoute.method} ${pendingRoute.pattern}' accesses a tenant/shard resource without declaring 'cf.Tenant' (add '/// @bloodworker.needs cf.Tenant')`,
          filePath,
          pendingRoute.lineNo
        );
      }

      if (pendingCache && (pendingRoute.method !== "GET" || pendingRoute.tier !== "read_only")) {
        throw new BloodSpecError(
          `@bloodworker.cache is only allowed on GET read_only routes (got ${pendingRoute.method} ${pendingRoute.pattern} tier=${pendingRoute.tier})`,
          filePath,
          pendingRoute.lineNo
        );
      }

      if (pendingRoute.verifyHmac && !service.secrets.includes(pendingRoute.verifyHmac)) {
        throw new BloodSpecError(
          `Route '${pendingRoute.method} ${pendingRoute.pattern}' references undeclared verify_hmac secret '${pendingRoute.verifyHmac}' (add '// @bloodworker.secret ${pendingRoute.verifyHmac}')`,
          filePath,
          pendingRoute.lineNo
        );
      }

      for (const ob of pendingObligations) {
        ob.routeId = routeId;
        service.obligations.push(ob);
      }

      /** @type {string[]} */
      const routeOutcomes = [];
      const sortedPendingReturnsForOutcomes = [...pendingReturns].sort((a, b) => a.status - b.status);
      for (const ret of sortedPendingReturnsForOutcomes) {
        if (ret.status >= 200 && ret.status < 500) {
          if (ret.outcome && !routeOutcomes.includes(ret.outcome)) {
            routeOutcomes.push(ret.outcome);
          }
          for (const f of ret.fields || []) {
            if (f.field === "outcome" && f.kind === "enum" && !f.optional && !f.nullable && Array.isArray(f.values)) {
              for (const v of f.values) {
                if (!routeOutcomes.includes(v)) routeOutcomes.push(v);
              }
            }
          }
        }
      }

      service.routes.push({
        id: routeId,
        handlerName,
        ...pendingRoute,
        extracts: pendingExtracts,
        validates: pendingValidates,
        exampleJson: pendingExample,
        mutation: pendingMutation,
        needs: pendingNeeds,
        cache: pendingCache,
        deprecated: pendingDeprecated,
        returns: pendingReturns,
        outcomes: routeOutcomes,
        obligations: pendingObligations,
        waf: pendingWaf,
        edgeGuard: pendingGuard,
        accessPolicy: pendingAccess,
        ungroundedOk: pendingUngroundedOk,
        redactFields: [...new Set([...service.redactFields, ...pendingRedactFields])],
      });
      pendingRoute = null;
      pendingExtracts = [];
      pendingValidates = [];
      pendingExample = null;
      pendingMutation = null;
      pendingNeeds = [];
      pendingCache = null;
      pendingDeprecated = null;
      pendingReturns = [];
      pendingObligations = [];
      pendingWaf = null;
      pendingGuard = null;
      pendingAccess = null;
      pendingUngroundedOk = null;
      pendingRedactFields = [];
      pendingUngroundedOk = null;
    }
  }

  if (pendingRoute) {
    throw new BloodSpecError(
      `Dangling @bloodworker.route at line ${pendingRoute.lineNo} with no handler function`,
      filePath,
      pendingRoute.lineNo
    );
  }

  if (!namespaceName) {
    throw new BloodSpecError(`Missing 'namespace <name>' declaration in service.blood`, filePath, 1);
  }

  if (!service.name) {
    service.name = namespaceName.replace(/[^a-z0-9-]/gi, "-").toLowerCase();
    if (!SERVICE_NAME_RE.test(service.name)) {
      service.name = `svc-${service.name}`;
    }
  }

  const queueResourceByBinding = new Map(
    (service.bindings || [])
      .filter((b) => b.kind === "queue" && b.resourceName)
      .map((b) => [b.name, b.resourceName])
  );
  const seenResolvedQueues = new Set();
  for (const qc of service.queueConsumers) {
    if (queueResourceByBinding.has(qc.queue)) {
      qc.queueName = queueResourceByBinding.get(qc.queue);
    } else {
      qc.queueName = /^[A-Z][A-Z0-9_]*$/.test(qc.queue)
        ? `${service.name}-${qc.queue.toLowerCase().replace(/_/g, "-")}`
        : qc.queue;
    }
    if (seenResolvedQueues.has(qc.queueName)) {
      throw new BloodSpecError(
        `Duplicate resolved @bloodworker.on_queue target '${qc.queueName}'`,
        filePath,
        qc.line
      );
    }
    seenResolvedQueues.add(qc.queueName);
  }

  if (service.routes.length === 0) {
    throw new BloodSpecError(`Service '${service.name}' declares zero @bloodworker.route handlers`, filePath, 1);
  }

  // Finalize @bloodworker.returns default `extra` based on service.profile
  const defaultReturnsExtra = service.profile === "verified" ? "deny" : "allow";
  for (const r of service.routes) {
    for (const ret of r.returns || []) {
      if (!ret.extraExplicit) {
        ret.extra = defaultReturnsExtra;
      }
    }
  }

  // Validate local obligation references (route:, table:, binding:, secret:) fail closed
  const routeIdSet = new Set(service.routes.map((r) => r.id));
  const routeKeySet = new Set(service.routes.map((r) => `${r.method} ${r.pattern}`));
  const tableNameSet = new Set(service.tables.map((t) => t.name));
  const bindingNameSet = new Set(service.bindings.map((b) => b.name));
  const secretNameSet = new Set(service.secrets);
  for (const ob of service.obligations) {
    const subj = ob.subject;
    if (subj.startsWith("route:")) {
      const target = subj.slice("route:".length).trim();
      const scopedMatch = target.startsWith(`${service.name}:`) ? target.slice(service.name.length + 1) : target;
      if (!routeIdSet.has(target) && !routeIdSet.has(scopedMatch) && !routeKeySet.has(target) && !routeKeySet.has(scopedMatch)) {
        throw new BloodSpecError(
          `Unresolved local route reference '${subj}' in @bloodworker.obligation '${ob.id}'`,
          filePath,
          ob.lineNo
        );
      }
    } else if (subj.startsWith("table:")) {
      const target = subj.slice("table:".length).trim();
      const scopedMatch = target.startsWith(`${service.name}:`) ? target.slice(service.name.length + 1) : target;
      if (!tableNameSet.has(target) && !tableNameSet.has(scopedMatch)) {
        throw new BloodSpecError(
          `Unresolved local table reference '${subj}' in @bloodworker.obligation '${ob.id}'`,
          filePath,
          ob.lineNo
        );
      }
    } else if (subj.startsWith("binding:")) {
      const target = subj.slice("binding:".length).trim();
      const scopedMatch = target.startsWith(`${service.name}:`) ? target.slice(service.name.length + 1) : target;
      if (!bindingNameSet.has(target) && !bindingNameSet.has(scopedMatch)) {
        throw new BloodSpecError(
          `Unresolved local binding reference '${subj}' in @bloodworker.obligation '${ob.id}'`,
          filePath,
          ob.lineNo
        );
      }
    } else if (subj.startsWith("secret:")) {
      const target = subj.slice("secret:".length).trim();
      if (!secretNameSet.has(target)) {
        throw new BloodSpecError(
          `Unresolved local secret reference '${subj}' in @bloodworker.obligation '${ob.id}'`,
          filePath,
          ob.lineNo
        );
      }
    }
  }

  // Apply service-level default auth to routes that did not set an explicit auth attribute
  if (service.auth === "required" || service.auth === "public") {
    for (const r of service.routes) {
      if (!r.explicitAuth && !r.verifyHmac && !(r.method === "GET" && r.pattern === "/health")) {
        r.auth = service.auth;
      }
    }
  }

  // Also enforce cf.Tenant on routes implicitly sharded by service-level @bloodworker.shard / @bloodworker.table shard="..."
  if (service.shardKey) {
    for (const r of service.routes) {
      if (r.params.includes(service.shardKey) && !(r.needs || []).includes("cf.Tenant")) {
        throw new BloodSpecError(
          `[MISSING_TENANT_EFFECT] Route '${r.method} ${r.pattern}' is sharded by '${service.shardKey}' without declaring 'cf.Tenant' (add '/// @bloodworker.needs cf.Tenant')`,
          filePath,
          r.lineNo
        );
      }
    }
  }

  let usesCapTrampoline = CAP_TRAMPOLINE_RE.test(source);
  let usesStateEffect = STATE_EFFECT_RE.test(source);
  let usesPubSubEffect = PUBSUB_EFFECT_RE.test(source);
  if ((!usesCapTrampoline || !usesStateEffect || !usesPubSubEffect) && serviceDir) {
    const extraSrcDir = path.join(serviceDir, "src");
    try {
      if (fs.existsSync(extraSrcDir) && fs.statSync(extraSrcDir).isDirectory()) {
        for (const entry of fs.readdirSync(extraSrcDir)) {
          if (entry.endsWith(".blood")) {
            const extraSrc = fs.readFileSync(path.join(extraSrcDir, entry), "utf8");
            if (!usesCapTrampoline && CAP_TRAMPOLINE_RE.test(extraSrc)) {
              usesCapTrampoline = true;
            }
            if (!usesStateEffect && STATE_EFFECT_RE.test(extraSrc)) {
              usesStateEffect = true;
            }
            if (!usesPubSubEffect && PUBSUB_EFFECT_RE.test(extraSrc)) {
              usesPubSubEffect = true;
            }
            if (usesCapTrampoline && usesStateEffect && usesPubSubEffect) {
              break;
            }
          }
        }
      }
    } catch {
      // ignore unreadable optional src dir
    }
  }

  return {
    namespace: namespaceName,
    filePath,
    serviceDir,
    usesCapTrampoline,
    usesStateEffect,
    usesPubSubEffect,
    ...service,
  };
}
