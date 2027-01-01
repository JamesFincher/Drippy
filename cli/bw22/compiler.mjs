/**
 * BloodWorker 2.2 · Whole-Fabric Workflow Compiler, Closed Outcome & Scope Verifier,
 * and Sequential Rollout Compatibility Checker (`BW-022` Draft 3 §§2, 3.1, 4, 6.1, 6.3).
 *
 * Exports:
 *   - `compileFabricGraph(targetDirOrInput, opts)`
 *   - `checkRolloutCompatibility(oldGraph, newGraph, opts)`
 *   - `toPrintedWorkflowSpecs(graph, serviceName)`
 */
import fs from "node:fs";
import path from "node:path";
import { parseBloodSpec, resolveServiceEntry } from "../parser.mjs";
import {
  BW22_SCHEMA_VERSION,
  computeContractDigest,
  sortBw22Diagnostics,
  validateDiagnostic,
  validateFabricGraph,
} from "./contracts.mjs";

const SERVICE_NAME_RE = /^[a-z][a-z0-9-]{1,62}$/;
const VERSION_RE = /^[a-zA-Z0-9._+-]{1,32}$/;
const DOMAIN_RE = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;
const SQL_IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
const BINDING_RE = /^[A-Z][A-Z0-9_]{1,62}$/;
const EVENT_NAME_RE = /^[a-z][a-z0-9._-]{1,127}$/;
const WORKFLOW_ID_RE = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const STATE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const OUTCOME_LABEL_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const ACTION_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const OBLIGATION_ID_RE = /^[a-zA-Z][a-zA-Z0-9_.:-]{1,127}$/;
const EVIDENCE_KIND_RE = /^[a-z][a-z0-9_.-]{0,63}$/;
const VALID_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const VALID_PROFILES = new Set(["legacy", "draft", "verified"]);
const PUBLIC_URL_RE = /^https?:\/\//i;
const FORBIDDEN_EDGE_VIA = new Set(["http", "https", "dns", "fetch", "public", "rest", "url"]);
const DYNAMIC_CALL_RE = /[*${}?|[\]]/;
const RECOGNIZED_STD_CAPS = new Set([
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

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * @param {string} serviceName
 * @returns {string}
 */
function defaultRpcBindingName(serviceName) {
  return `${serviceName.toUpperCase().replace(/-/g, "_")}_SVC`;
}

/**
 * @param {string} serviceName
 * @returns {string}
 */
function defaultQueueBindingName(serviceName) {
  return `${serviceName.toUpperCase().replace(/-/g, "_")}_EVENTS_Q`;
}

/**
 * @param {string} filePath
 * @param {string | null} workspaceRoot
 * @returns {string}
 */
function formatLocationFile(filePath, workspaceRoot) {
  const raw = String(filePath || "fabric.blood").trim();
  if (!workspaceRoot || !path.isAbsolute(raw)) {
    return raw.split(path.sep).join("/");
  }
  const rel = path.relative(workspaceRoot, raw);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.split(path.sep).join("/");
  }
  return raw.split(path.sep).join("/");
}

/**
 * Canonicalizes a relative service path (e.g. `services/resource` or `../services/resource`
 * inside `negatives/`) to `./services/<name>` relative to `workspaceRoot` so formatting and
 * fixture subfolder layouts preserve identical canonical service paths.
 * @param {string} rawRelPath
 * @param {string | null} fabricDir
 * @param {string | null} workspaceRoot
 * @returns {string}
 */
function canonicalizeServiceRelPath(rawRelPath, fabricDir, workspaceRoot) {
  const cleaned = String(rawRelPath || "").trim().replace(/\\/g, "/");
  if (fabricDir && workspaceRoot) {
    const abs = path.resolve(fabricDir, cleaned);
    const relToWs = path.relative(workspaceRoot, abs).split(path.sep).join("/");
    if (relToWs && !relToWs.startsWith("..") && !path.isAbsolute(relToWs)) {
      return relToWs.startsWith("./") ? relToWs : `./${relToWs}`;
    }
  }
  const stripped = cleaned.replace(/^\.\/+/, "").replace(/\/+$/, "");
  if (stripped.startsWith("../")) return stripped;
  return `./${stripped}`;
}

/**
 * @param {string} raw
 * @returns {{ attrs: Record<string, string | boolean>, error: string | null }}
 */
function parseDirectiveAttrs(raw) {
  /** @type {Record<string, string | boolean>} */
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
    if (!/^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(key)) {
      return { attrs, error: `Malformed attribute key '${key}'` };
    }
    if (Object.prototype.hasOwnProperty.call(attrs, key)) {
      return { attrs, error: `Duplicate attribute '${key}'` };
    }
    if (i >= n || raw[i] !== "=") {
      attrs[key] = true;
      continue;
    }
    i++;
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
        return { attrs, error: `Unterminated quoted value for '${key}'` };
      }
      attrs[key] = val;
    } else {
      const valStart = i;
      while (i < n && raw[i] !== " " && raw[i] !== "\t") i++;
      attrs[key] = raw.slice(valStart, i);
    }
  }
  return { attrs, error: null };
}

/**
 * @param {string} pattern
 * @returns {string | null}
 */
function normalizeRoutePattern(pattern) {
  if (!pattern || !pattern.startsWith("/") || pattern.includes("..") || pattern.includes("//")) {
    return null;
  }
  return pattern.length > 1 && pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
}

/**
 * @param {string} scope
 * @returns {boolean}
 */
function isReadOnlyScope(scope) {
  const s = String(scope || "").trim().toLowerCase();
  return (
    s === "read_only" ||
    s === "readonly" ||
    s === "read" ||
    s === "ro" ||
    s.endsWith(":read") ||
    s.endsWith(":read_only") ||
    s.endsWith(".read") ||
    s.endsWith(".read_only")
  );
}

/**
 * @param {readonly string[]} scopes
 * @param {string} tier
 * @returns {boolean}
 */
function edgeScopesPermitTier(scopes, tier) {
  if (tier === "read_only") return true;
  if (!Array.isArray(scopes) || scopes.length === 0) return false;
  return scopes.some((sc) => !isReadOnlyScope(sc));
}

/**
 * Parses `outcomes="ok:held,denied:rejected,unknown:reconciling"` into a normalized map.
 * @param {string} raw
 * @returns {{ outcomes: Record<string, string>, duplicateLabels: string[], malformedTokens: string[] }}
 */
function parseTransitionOutcomesCsv(raw) {
  /** @type {Record<string, string>} */
  const outcomes = {};
  /** @type {string[]} */
  const duplicateLabels = [];
  /** @type {string[]} */
  const malformedTokens = [];
  const entries = String(raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const tok of entries) {
    const idx = tok.indexOf(":");
    if (idx <= 0 || idx === tok.length - 1) {
      malformedTokens.push(tok);
      continue;
    }
    const label = tok.slice(0, idx).trim();
    const target = tok.slice(idx + 1).trim();
    if (!OUTCOME_LABEL_RE.test(label) || !STATE_NAME_RE.test(target)) {
      malformedTokens.push(tok);
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(outcomes, label)) {
      duplicateLabels.push(label);
      continue;
    }
    outcomes[label] = target;
  }
  return { outcomes, duplicateLabels, malformedTokens };
}

/**
 * @param {string} rawList
 * @returns {{ entries: Array<{ service: string, action: string, raw: string }>, malformed: string[] }}
 */
function parseSagaEntries(rawList) {
  if (!rawList || !rawList.trim()) return { entries: [], malformed: [] };
  const parts = rawList
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  /** @type {Array<{ service: string, action: string, raw: string }>} */
  const entries = [];
  /** @type {string[]} */
  const malformed = [];
  for (const raw of parts) {
    const colonIdx = raw.indexOf(":");
    if (colonIdx <= 0 || colonIdx === raw.length - 1) {
      malformed.push(raw);
      continue;
    }
    const service = raw.slice(0, colonIdx).trim();
    const action = raw.slice(colonIdx + 1).trim();
    if (!SERVICE_NAME_RE.test(service) || !ACTION_NAME_RE.test(action)) {
      malformed.push(raw);
      continue;
    }
    entries.push({ service, action, raw: `${service}:${action}` });
  }
  return { entries, malformed };
}

/**
 * @param {string | boolean | undefined} raw
 * @returns {Record<string, any>}
 */
function parseBoundsAttr(raw) {
  if (raw === undefined || typeof raw !== "string" || !raw.trim()) return {};
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      return {};
    }
  }
  /** @type {Record<string, any>} */
  const out = {};
  for (const part of trimmed.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq <= 0 || eq === part.length - 1) continue;
    const k = part.slice(0, eq).trim();
    const vRaw = part.slice(eq + 1).trim();
    if (/^-?\d+$/.test(vRaw)) out[k] = Number.parseInt(vRaw, 10);
    else if (/^-?\d+\.\d+$/.test(vRaw)) out[k] = Number.parseFloat(vRaw);
    else if (vRaw === "true") out[k] = true;
    else if (vRaw === "false") out[k] = false;
    else out[k] = vRaw;
  }
  return out;
}

/**
 * Parses `fabric.blood` source including BW-022 `@bloodworker.workflow`, `@bloodworker.transition`,
 * `@bloodworker.obligation`, `@bloodworker.saga`, and all `@bloodworker.*` / `@bw.*` / `@bloodworker.*` aliases.
 *
 * @param {string} source
 * @param {string} displayFile
 * @param {string | null} fabricDir
 * @param {string | null} workspaceRoot
 */
export function parseFabricWorkflowSource(source, displayFile = "fabric.blood", fabricDir = null, workspaceRoot = null) {
  const lines = String(source || "").split(/\r?\n/);
  /** @type {any} */
  let header = null;
  /** @type {any[]} */
  const services = [];
  const seenServices = new Set();
  /** @type {any[]} */
  const edges = [];
  /** @type {any[]} */
  const events = [];
  const seenEvents = new Set();
  /** @type {any[]} */
  const workflows = [];
  /** @type {any} */
  let activeWorkflow = null;
  /** @type {any[]} */
  const sagas = [];
  const seenSagas = new Set();
  /** @type {any[]} */
  const obligations = [];
  /** @type {Array<Record<string, any>>} */
  const diagnostics = [];
  let hasV22Directives = false;

  /**
   * @param {Record<string, any>} d
   */
  const pushDiag = (d) => {
    diagnostics.push(validateDiagnostic(d));
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const trimmed = lines[idx].trim();
    const dirPrefixMatch = /^\/\/\/?\s+@(?:bloodworker|bw)\./.exec(trimmed);
    if (!dirPrefixMatch) continue;

    const body = trimmed.slice(dirPrefixMatch[0].length).trim();
    const sp = body.search(/\s/);
    const directive = sp < 0 ? body : body.slice(0, sp);
    const rest = sp < 0 ? "" : body.slice(sp + 1).trim();

    const { attrs, error: attrErr } = parseDirectiveAttrs(rest);
    if (attrErr) {
      pushDiag({
        code: "BW_FABRIC_PARSE_ERROR",
        location: { file: displayFile, line: lineNo },
        expected: `Valid key="value" attributes on @bloodworker.${directive}`,
        observed: attrErr,
        repair: `Fix malformed or duplicate attribute syntax on @bloodworker.${directive}.`,
        owner: "design",
        retryable: false,
      });
      continue;
    }

    if (directive === "fabric") {
      if (header) {
        pushDiag({
          code: "BW_FABRIC_DUPLICATE_HEADER",
          location: { file: displayFile, line: lineNo },
          expected: "Single @bloodworker.fabric declaration",
          observed: "Duplicate @bloodworker.fabric declaration",
          repair: "Keep exactly one @bloodworker.fabric header declaration in fabric.blood.",
          owner: "design",
          retryable: false,
        });
        continue;
      }
      const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
      if (!name || !SERVICE_NAME_RE.test(name)) {
        pushDiag({
          code: "BW_FABRIC_PARSE_ERROR",
          location: { file: displayFile, line: lineNo },
          expected: "Fabric name matching ^[a-z][a-z0-9-]{1,62}$",
          observed: name || "<empty>",
          repair: "Set a valid lowercase kebab-case name=\"...\" on @bloodworker.fabric.",
          owner: "design",
          retryable: false,
        });
      }
      const version = typeof attrs.version === "string" && VERSION_RE.test(attrs.version.trim()) ? attrs.version.trim() : "2.2.0";
      const profileExplicit = attrs.profile !== undefined;
      const rawProfile = typeof attrs.profile === "string" ? attrs.profile.trim() : "legacy";
      if (profileExplicit && !VALID_PROFILES.has(rawProfile)) {
        pushDiag({
          code: "BW_FABRIC_PARSE_ERROR",
          location: { file: displayFile, line: lineNo },
          expected: ["legacy", "draft", "verified"],
          observed: rawProfile,
          repair: "Set @bloodworker.fabric profile to 'verified', 'draft', or 'legacy'.",
          owner: "design",
          retryable: false,
        });
      }
      const tenantKey = typeof attrs.tenant_key === "string" && attrs.tenant_key.trim() ? attrs.tenant_key.trim() : "tenant_id";
      if (!SQL_IDENT_RE.test(tenantKey)) {
        pushDiag({
          code: "BW_FABRIC_PARSE_ERROR",
          location: { file: displayFile, line: lineNo },
          expected: "SQL identifier tenant_key (^[a-z][a-z0-9_]{0,62}$)",
          observed: tenantKey,
          repair: "Use a valid lowercase snake_case identifier for tenant_key on @bloodworker.fabric.",
          owner: "design",
          retryable: false,
        });
      }
      let domain = null;
      if (typeof attrs.domain === "string" && attrs.domain.trim()) {
        domain = attrs.domain.trim().toLowerCase();
        if (!DOMAIN_RE.test(domain)) {
          pushDiag({
            code: "BW_FABRIC_PARSE_ERROR",
            location: { file: displayFile, line: lineNo },
            expected: "Valid DNS hostname in domain=\"...\"",
            observed: domain,
            repair: "Provide a valid domain hostname on @bloodworker.fabric.",
            owner: "design",
            retryable: false,
          });
        }
      }
      const authJwks = typeof attrs.auth_jwks === "string" && attrs.auth_jwks.trim() ? attrs.auth_jwks.trim() : null;
      header = {
        name: name || "invalid-fabric",
        version,
        profile: VALID_PROFILES.has(rawProfile) ? rawProfile : "verified",
        profileExplicit,
        tenantKey,
        domain,
        authJwks,
        lineNo,
      };
      continue;
    }

    if (directive === "service_ref") {
      const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
      const relPath = typeof attrs.path === "string" ? attrs.path.trim() : "";
      if (!name || !SERVICE_NAME_RE.test(name) || !relPath) {
        pushDiag({
          code: "BW_FABRIC_PARSE_ERROR",
          service: name || null,
          location: { file: displayFile, line: lineNo },
          expected: "@bloodworker.service_ref name=\"<svc>\" path=\"./services/<svc>\"",
          observed: { name, path: relPath },
          repair: "Provide a valid service name and relative directory path on @bloodworker.service_ref.",
          owner: "design",
          retryable: false,
        });
        continue;
      }
      if (seenServices.has(name)) {
        pushDiag({
          code: "BW_FABRIC_SERVICE_DUPLICATE",
          service: name,
          location: { file: displayFile, line: lineNo },
          expected: `Unique @bloodworker.service_ref for '${name}'`,
          observed: `Duplicate @bloodworker.service_ref '${name}'`,
          repair: `Remove duplicate @bloodworker.service_ref declaration for '${name}'.`,
          owner: "design",
          retryable: false,
        });
        continue;
      }
      let absPath = null;
      if (fabricDir && workspaceRoot) {
        absPath = path.resolve(fabricDir, relPath);
        const relCheck = path.relative(workspaceRoot, absPath);
        if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
          pushDiag({
            code: "BW_FABRIC_PATH_TRAVERSAL",
            service: name,
            location: { file: displayFile, line: lineNo },
            expected: "Service path within fabric workspace root",
            observed: relPath,
            repair: `Place service '${name}' inside the fabric workspace directory.`,
            owner: "design",
            retryable: false,
          });
          continue;
        }
      }
      let publicPrefix = null;
      if (typeof attrs.public_prefix === "string" && attrs.public_prefix.trim()) {
        publicPrefix = normalizeRoutePattern(attrs.public_prefix.trim());
      }
      seenServices.add(name);
      services.push({
        name,
        rawPath: relPath,
        canonicalPath: canonicalizeServiceRelPath(relPath, fabricDir, workspaceRoot),
        absPath,
        publicPrefix,
        lineNo,
      });
      continue;
    }

    if (directive === "edge") {
      const from = typeof attrs.from === "string" ? attrs.from.trim() : "";
      const to = typeof attrs.to === "string" ? attrs.to.trim() : "";
      const via = typeof attrs.via === "string" ? attrs.via.trim().toLowerCase() : "";

      if (
        attrs.url !== undefined ||
        attrs.host !== undefined ||
        attrs.endpoint !== undefined ||
        PUBLIC_URL_RE.test(from) ||
        PUBLIC_URL_RE.test(to) ||
        FORBIDDEN_EDGE_VIA.has(via)
      ) {
        pushDiag({
          code: "BW_FABRIC_PUBLIC_EDGE_FORBIDDEN",
          service: from || null,
          location: { file: displayFile, line: lineNo },
          expected: "Zero-hop internal edge with via=\"rpc\" or via=\"queue\"",
          observed: { from, to, via },
          repair: "Replace public HTTP/URL edge attributes with Cloudflare Service Binding RPC (via=\"rpc\") or Queue (via=\"queue\").",
          owner: "design",
          retryable: false,
        });
        continue;
      }
      if ((via !== "rpc" && via !== "queue") || !SERVICE_NAME_RE.test(from) || !SERVICE_NAME_RE.test(to)) {
        pushDiag({
          code: "BW_FABRIC_PARSE_ERROR",
          service: from || null,
          location: { file: displayFile, line: lineNo },
          expected: "Valid from, to service names and via=\"rpc\"|\"queue\"",
          observed: { from, to, via },
          repair: "Specify valid service names on from/to and via=\"rpc\" or via=\"queue\".",
          owner: "design",
          retryable: false,
        });
        continue;
      }
      let route = null;
      let routeMethod = null;
      let routePattern = null;
      if (typeof attrs.route === "string" && attrs.route.trim()) {
        const rm = /^([A-Z]+)\s+(\S+)$/.exec(attrs.route.trim());
        const normPat = rm ? normalizeRoutePattern(rm[2]) : null;
        if (!rm || !VALID_METHODS.has(rm[1]) || !normPat || PUBLIC_URL_RE.test(rm[2])) {
          pushDiag({
            code: "BW_FABRIC_PARSE_ERROR",
            service: from,
            location: { file: displayFile, line: lineNo },
            expected: "METHOD /path on @bloodworker.edge route",
            observed: attrs.route,
            repair: "Format @bloodworker.edge route as 'METHOD /normalized/path'.",
            owner: "design",
            retryable: false,
          });
          continue;
        }
        routeMethod = rm[1];
        routePattern = normPat;
        route = `${routeMethod} ${routePattern}`;
      }
      const event = typeof attrs.event === "string" && attrs.event.trim() ? attrs.event.trim() : null;
      const binding =
        typeof attrs.binding === "string" && attrs.binding.trim()
          ? attrs.binding.trim()
          : via === "rpc"
            ? defaultRpcBindingName(to)
            : defaultQueueBindingName(to);
      if (!BINDING_RE.test(binding)) {
        pushDiag({
          code: "BW_FABRIC_PARSE_ERROR",
          service: from,
          location: { file: displayFile, line: lineNo },
          expected: "UPPER_SNAKE_CASE binding identifier",
          observed: binding,
          repair: "Use an UPPER_SNAKE_CASE binding name on @bloodworker.edge.",
          owner: "design",
          retryable: false,
        });
        continue;
      }
      const scopes =
        typeof attrs.scopes === "string"
          ? [...new Set(attrs.scopes.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean))].sort(cmpStr)
          : [];
      const maxHops =
        attrs.max_hops !== undefined && /^\d+$/.test(String(attrs.max_hops))
          ? Number.parseInt(String(attrs.max_hops), 10)
          : 4;
      const cost =
        attrs.cost !== undefined && /^\d+$/.test(String(attrs.cost))
          ? Number.parseInt(String(attrs.cost), 10)
          : null;

      edges.push({
        from,
        to,
        via,
        route,
        routeMethod,
        routePattern,
        event,
        binding,
        scopes,
        maxHops,
        cost,
        lineNo,
      });
      continue;
    }

    if (directive === "event") {
      const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
      const producer = typeof attrs.producer === "string" ? attrs.producer.trim() : "";
      const consumers =
        typeof attrs.consumers === "string"
          ? [...new Set(attrs.consumers.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean))].sort(cmpStr)
          : [];
      if (!name || !EVENT_NAME_RE.test(name) || !SERVICE_NAME_RE.test(producer) || consumers.length === 0) {
        pushDiag({
          code: "BW_FABRIC_PARSE_ERROR",
          service: producer || null,
          location: { file: displayFile, line: lineNo },
          expected: "@bloodworker.event name=\"...\" producer=\"<svc>\" consumers=\"<svc>\"",
          observed: { name, producer, consumers },
          repair: "Provide valid event name, producer service, and at least one consumer service.",
          owner: "design",
          retryable: false,
        });
        continue;
      }
      if (seenEvents.has(name)) {
        pushDiag({
          code: "BW_FABRIC_PARSE_ERROR",
          service: producer,
          location: { file: displayFile, line: lineNo },
          expected: `Unique event '${name}'`,
          observed: `Duplicate event '${name}'`,
          repair: `Remove duplicate @bloodworker.event '${name}'.`,
          owner: "design",
          retryable: false,
        });
        continue;
      }
      /** @type {Array<{ name: string, type: string }>} */
      const payloadFields = [];
      if (typeof attrs.payload === "string" && attrs.payload.trim()) {
        for (const tok of attrs.payload.trim().split(/[\s,]+/).filter(Boolean)) {
          const ci = tok.indexOf(":");
          if (ci > 0 && ci < tok.length - 1) {
            payloadFields.push({ name: tok.slice(0, ci), type: tok.slice(ci + 1) });
          }
        }
      }
      seenEvents.add(name);
      events.push({ name, producer, consumers, payloadFields, lineNo });
      continue;
    }

    if (directive === "workflow") {
      hasV22Directives = true;
      const id = typeof attrs.id === "string" ? attrs.id.trim() : "";
      const svc = typeof attrs.service === "string" ? attrs.service.trim() : "";
      if (!id || !WORKFLOW_ID_RE.test(id)) {
        pushDiag({
          code: "BW_FABRIC_PARSE_ERROR",
          service: svc || null,
          location: { file: displayFile, line: lineNo },
          expected: "Workflow id matching ^[a-zA-Z][a-zA-Z0-9_-]{0,63}$",
          observed: id || "<empty>",
          repair: "Set a valid workflow id=\"...\" on @bloodworker.workflow.",
          owner: "design",
          retryable: false,
        });
        continue;
      }
      const keyList =
        typeof attrs.key === "string"
          ? [...new Set(attrs.key.split(",").map((s) => s.trim()).filter(Boolean))]
          : [];
      const terminalList =
        typeof attrs.terminal === "string"
          ? [...new Set(attrs.terminal.split(",").map((s) => s.trim()).filter(Boolean))]
          : [];
      const wfObj = {
        id,
        service: svc,
        initial: typeof attrs.initial === "string" ? attrs.initial.trim() : "",
        key: keyList,
        terminal: terminalList,
        recovery: typeof attrs.recovery === "string" ? attrs.recovery.trim() : "",
        maxMutatingAttemptsRaw: attrs.max_mutating_attempts,
        maxLookupAttemptsRaw: attrs.max_lookup_attempts,
        transitions: /** @type {any[]} */ ([]),
        file: displayFile,
        lineNo,
      };
      workflows.push(wfObj);
      activeWorkflow = wfObj;
      continue;
    }

    if (directive === "transition") {
      hasV22Directives = true;
      const id = typeof attrs.id === "string" ? attrs.id.trim() : "";
      const targetWfId = typeof attrs.workflow === "string" && attrs.workflow.trim() ? attrs.workflow.trim() : null;
      const targetWf = targetWfId ? workflows.find((w) => w.id === targetWfId) : activeWorkflow;
      if (!targetWf) {
        pushDiag({
          code: "BW_WORKFLOW_TRANSITION_INVALID",
          location: { file: displayFile, line: lineNo },
          expected: "Active @bloodworker.workflow or valid workflow=\"<id>\"",
          observed: targetWfId || "<no active workflow>",
          repair: "Declare @bloodworker.workflow before its @bloodworker.transition directives or set workflow=\"<id>\".",
          owner: "design",
          retryable: false,
        });
        continue;
      }
      if (!id || !WORKFLOW_ID_RE.test(id)) {
        pushDiag({
          code: "BW_WORKFLOW_TRANSITION_INVALID",
          service: targetWf.service || null,
          location: { file: displayFile, line: lineNo },
          expected: "Transition id matching ^[a-zA-Z][a-zA-Z0-9_-]{0,63}$",
          observed: id || "<empty>",
          repair: "Provide a valid unique id=\"...\" on @bloodworker.transition.",
          owner: "design",
          retryable: false,
        });
        continue;
      }
      if (targetWf.transitions.some((/** @type {any} */ t) => t.id === id)) {
        pushDiag({
          code: "BW_WORKFLOW_TRANSITION_INVALID",
          service: targetWf.service || null,
          location: { file: displayFile, line: lineNo },
          expected: `Unique transition id '${id}' in workflow '${targetWf.id}'`,
          observed: `Duplicate transition id '${id}'`,
          repair: `Give each @bloodworker.transition in workflow '${targetWf.id}' a distinct id.`,
          owner: "design",
          retryable: false,
        });
        continue;
      }
      const rawOutcomes = typeof attrs.outcomes === "string" ? attrs.outcomes.trim() : "";
      const parsedOutcomes = parseTransitionOutcomesCsv(rawOutcomes);
      if (parsedOutcomes.malformedTokens.length > 0 || parsedOutcomes.duplicateLabels.length > 0) {
        pushDiag({
          code: "BW_WORKFLOW_TRANSITION_INVALID",
          service: targetWf.service || null,
          operation: typeof attrs.call === "string" ? attrs.call.trim() : null,
          location: { file: displayFile, line: lineNo },
          expected: "Comma-separated unique outcome:targetState pairs",
          observed: rawOutcomes,
          repair: "Format outcomes as unique comma-separated 'label:targetState' pairs including 'unknown:<state>'.",
          owner: "design",
          retryable: false,
        });
      }
      targetWf.transitions.push({
        id,
        workflow: targetWf.id,
        from: typeof attrs.from === "string" ? attrs.from.trim() : "",
        call: typeof attrs.call === "string" ? attrs.call.trim() : "",
        outcomes: parsedOutcomes.outcomes,
        outcomesRaw: rawOutcomes,
        file: displayFile,
        lineNo,
      });
      continue;
    }

    if (directive === "saga") {
      const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
      if (!name || !WORKFLOW_ID_RE.test(name)) {
        pushDiag({
          code: "BW_FABRIC_PARSE_ERROR",
          location: { file: displayFile, line: lineNo },
          expected: "Valid @bloodworker.saga name",
          observed: name || "<empty>",
          repair: "Provide a valid identifier in @bloodworker.saga name=\"...\".",
          owner: "design",
          retryable: false,
        });
        continue;
      }
      if (seenSagas.has(name)) {
        pushDiag({
          code: "BW_FABRIC_PARSE_ERROR",
          location: { file: displayFile, line: lineNo },
          expected: `Unique saga '${name}'`,
          observed: `Duplicate saga '${name}'`,
          repair: `Remove duplicate @bloodworker.saga '${name}'.`,
          owner: "design",
          retryable: false,
        });
        continue;
      }
      const parsedSteps = parseSagaEntries(typeof attrs.steps === "string" ? attrs.steps : "");
      const parsedComps = parseSagaEntries(typeof attrs.compensate === "string" ? attrs.compensate : "");
      seenSagas.add(name);
      sagas.push({
        name,
        service: typeof attrs.service === "string" && attrs.service.trim() ? attrs.service.trim() : null,
        lookup: typeof attrs.lookup === "string" && attrs.lookup.trim() ? attrs.lookup.trim() : null,
        key:
          typeof attrs.key === "string" && attrs.key.trim()
            ? [...new Set(attrs.key.split(",").map((s) => s.trim()).filter(Boolean))]
            : null,
        maxMutatingAttemptsRaw: attrs.max_mutating_attempts,
        maxLookupAttemptsRaw: attrs.max_lookup_attempts,
        recovery: typeof attrs.recovery === "string" && attrs.recovery.trim() ? attrs.recovery.trim() : "review",
        steps: parsedSteps.entries,
        compensations: parsedComps.entries,
        malformedEntries: [...parsedSteps.malformed, ...parsedComps.malformed],
        file: displayFile,
        lineNo,
      });
      continue;
    }

    if (directive === "obligation") {
      hasV22Directives = true;
      const id = typeof attrs.id === "string" ? attrs.id.trim() : "";
      const subject = typeof attrs.subject === "string" ? attrs.subject.trim() : "";
      const oracle = typeof attrs.oracle === "string" ? attrs.oracle.trim() : "";
      const requiredEvidence =
        typeof attrs.evidence === "string"
          ? [...new Set(attrs.evidence.split(",").map((s) => s.trim()).filter(Boolean))]
          : [];
      if (
        !id ||
        !OBLIGATION_ID_RE.test(id) ||
        !subject ||
        !oracle ||
        requiredEvidence.length === 0 ||
        requiredEvidence.some((ev) => !EVIDENCE_KIND_RE.test(ev))
      ) {
        pushDiag({
          code: "BW_FABRIC_PARSE_ERROR",
          rule_id: id || null,
          location: { file: displayFile, line: lineNo },
          expected: "@bloodworker.obligation with non-empty id, subject, oracle, and evidence",
          observed: { id, subject, oracle, evidence: requiredEvidence },
          repair: "Declare id, subject, oracle, and comma-separated evidence types on @bloodworker.obligation.",
          owner: "design",
          retryable: false,
        });
        continue;
      }
      obligations.push({
        id,
        subject,
        oracle,
        requiredEvidence,
        scenarios:
          typeof attrs.scenarios === "string"
            ? attrs.scenarios.split(",").map((s) => s.trim()).filter(Boolean)
            : [],
        mustReject:
          typeof attrs.must_reject === "string"
            ? attrs.must_reject.split(",").map((s) => s.trim()).filter(Boolean)
            : [],
        bounds: parseBoundsAttr(attrs.bounds),
        assumptions:
          typeof attrs.assumptions === "string"
            ? attrs.assumptions.split(/[;,]/).map((s) => s.trim()).filter(Boolean)
            : [],
        reviewPolicy: typeof attrs.review_policy === "string" && attrs.review_policy.trim() ? attrs.review_policy.trim() : null,
        service: null,
        routeId: null,
        file: displayFile,
        lineNo,
      });
      continue;
    }

    if (directive === "design_ref") {
      hasV22Directives = true;
      continue;
    }

    pushDiag({
      code: "BW_FABRIC_UNKNOWN_DIRECTIVE",
      location: { file: displayFile, line: lineNo },
      expected: "Known @bloodworker.* fabric directive",
      observed: `@bloodworker.${directive}`,
      repair: `Remove or correct unknown directive '@bloodworker.${directive}' in ${displayFile}.`,
      owner: "design",
      retryable: false,
    });
  }

  if (!header) {
    pushDiag({
      code: "BW_FABRIC_MISSING_HEADER",
      location: { file: displayFile, line: 1 },
      expected: "@bloodworker.fabric name=\"...\" version=\"...\"",
      observed: "Missing @bloodworker.fabric header",
      repair: "Add a // @bloodworker.fabric name=\"<fabric-name>\" version=\"2.2.0\" header to fabric.blood.",
      owner: "design",
      retryable: false,
    });
    header = {
      name: "missing-fabric-header",
      version: "2.2.0",
      profile: "verified",
      profileExplicit: false,
      tenantKey: "tenant_id",
      domain: null,
      authJwks: null,
      lineNo: 1,
    };
  }

  if (services.length === 0) {
    pushDiag({
      code: "BW_FABRIC_NO_SERVICES",
      location: { file: displayFile, line: header.lineNo || 1 },
      expected: "At least one @bloodworker.service_ref declaration",
      observed: "0 services declared",
      repair: "Declare every participating service with // @bloodworker.service_ref name=\"...\" path=\"./services/...\".",
      owner: "design",
      retryable: false,
    });
  }

  return {
    header,
    services,
    edges,
    events,
    workflows,
    sagas,
    obligations,
    hasV22Directives,
    diagnostics,
  };
}

/**
 * Inspects a callee route's `@bloodworker.returns` declarations to derive its closed outcome set
 * and detect undeclared or invalid outcome discriminants (§2 & T02).
 *
 * @param {any} route
 * @returns {{
 *   outcomes: string[],
 *   hasExplicitDiscriminant: boolean,
 *   invalidReasons: string[],
 *   responseVariants: Array<Record<string, any>>
 * }}
 */
function inspectRouteOutcomeContract(route) {
  const returnsList = Array.isArray(route.returns)
    ? [...route.returns].sort((a, b) => (a.status !== b.status ? a.status - b.status : cmpStr(a.outcome || "", b.outcome || "")))
    : [];
  /** @type {string[]} */
  const outcomes = [];
  /** @type {string[]} */
  const invalidReasons = [];
  /** @type {Array<Record<string, any>>} */
  const responseVariants = [];
  let branches2xx4xx = 0;
  let branchesWithValidOutcome = 0;

  for (const ret of returnsList) {
    const fields = Array.isArray(ret.fields)
      ? [...ret.fields]
          .map((f) => normalizeSchemaRule(f))
          .sort((a, b) => cmpStr(a.field, b.field))
      : [];
    const outcomeField = (ret.fields || []).find((/** @type {any} */ f) => f.field === "outcome");
    const attrOutcome = typeof ret.outcome === "string" && ret.outcome.trim() ? ret.outcome.trim() : null;

    if (ret.status >= 500) {
      if (attrOutcome || outcomeField) {
        invalidReasons.push(`HTTP ${ret.status} return cannot declare business outcome discriminant (5xx maps to host 'unknown')`);
      }
      responseVariants.push({
        status: ret.status,
        outcome: null,
        outcomes: [],
        content_type: ret.contentType || "application/json",
        extra: ret.extra || "deny",
        fields,
      });
      continue;
    }

    if (ret.status < 200) {
      continue;
    }

    branches2xx4xx++;
    /** @type {string[]} */
    const branchOutcomes = [];

    if (outcomeField) {
      if (outcomeField.kind !== "enum" || !Array.isArray(outcomeField.values) || outcomeField.values.length === 0) {
        invalidReasons.push(
          `HTTP ${ret.status} return declares 'outcome:${outcomeField.kind}' instead of a closed 'outcome:enum(...)' discriminant`
        );
      } else if (outcomeField.optional || outcomeField.nullable) {
        invalidReasons.push(
          `HTTP ${ret.status} return declares optional or nullable 'outcome' discriminant (must be required and non-null)`
        );
      } else {
        for (const val of outcomeField.values) {
          if (!branchOutcomes.includes(val)) {
            branchOutcomes.push(val);
          }
        }
      }
    }

    if (attrOutcome) {
      if (outcomeField && outcomeField.kind === "enum" && Array.isArray(outcomeField.values)) {
        if (!outcomeField.values.includes(attrOutcome)) {
          invalidReasons.push(
            `HTTP ${ret.status} outcome="${attrOutcome}" contradicts schema outcome:enum(${outcomeField.values.join("|")})`
          );
        }
      } else if (!branchOutcomes.includes(attrOutcome)) {
        branchOutcomes.push(attrOutcome);
      }
    }

    if (branchOutcomes.length > 0) {
      branchesWithValidOutcome++;
      for (const bo of branchOutcomes) {
        if (bo !== "unknown" && !outcomes.includes(bo)) outcomes.push(bo);
      }
    }

    responseVariants.push({
      status: ret.status,
      outcome: attrOutcome ?? (branchOutcomes.length === 1 ? branchOutcomes[0] : null),
      outcomes: branchOutcomes,
      content_type: ret.contentType || "application/json",
      extra: ret.extra || "deny",
      fields,
    });
  }

  if (branchesWithValidOutcome > 0 && branchesWithValidOutcome < branches2xx4xx) {
    invalidReasons.push(
      `Only ${branchesWithValidOutcome} of ${branches2xx4xx} declared 2xx/4xx @bloodworker.returns branches specify a closed outcome discriminant`
    );
  }

  return {
    outcomes,
    hasExplicitDiscriminant: outcomes.length > 0 && invalidReasons.length === 0,
    invalidReasons,
    responseVariants,
  };
}

/**
 * @param {any} rule
 * @returns {Record<string, any>}
 */
function normalizeSchemaRule(rule) {
  /** @type {Record<string, any>} */
  const out = {
    field: rule.field,
    kind: rule.kind,
    optional: Boolean(rule.optional),
  };
  if (rule.nullable !== undefined) out.nullable = Boolean(rule.nullable);
  if (rule.min !== undefined) out.min = rule.min;
  if (rule.max !== undefined) out.max = rule.max;
  if (rule.bounded !== undefined) out.bounded = Boolean(rule.bounded);
  if (Array.isArray(rule.values)) out.values = [...rule.values];
  if (rule.itemType !== undefined) out.itemType = rule.itemType;
  return out;
}

/**
 * Orders workflow transitions canonically using BFS from `initial` (visiting primary/business
 * outcome states before `"unknown"` reconciliation states, tie-broken by transition `id`).
 *
 * @param {string} initial
 * @param {Array<Record<string, any>>} transitions
 * @returns {Array<Record<string, any>>}
 */
function canonicalOrderTransitions(initial, transitions) {
  if (transitions.length <= 1) return [...transitions];
  const byFrom = new Map();
  for (const tr of transitions) {
    if (!byFrom.has(tr.from)) byFrom.set(tr.from, []);
    byFrom.get(tr.from).push(tr);
  }
  for (const list of byFrom.values()) {
    list.sort((a, b) => cmpStr(a.id, b.id));
  }

  /** @type {Array<Record<string, any>>} */
  const ordered = [];
  const emittedIds = new Set();
  const visitedStates = new Set();
  /** @type {string[]} */
  const primaryQueue = initial ? [initial] : [];
  /** @type {string[]} */
  const deferredUnknownQueue = [];

  while (primaryQueue.length > 0 || deferredUnknownQueue.length > 0) {
    const state = primaryQueue.length > 0 ? /** @type {string} */ (primaryQueue.shift()) : /** @type {string} */ (deferredUnknownQueue.shift());
    if (visitedStates.has(state)) continue;
    visitedStates.add(state);
    const outgoing = byFrom.get(state) || [];
    for (const tr of outgoing) {
      if (emittedIds.has(tr.id)) continue;
      emittedIds.add(tr.id);
      ordered.push(tr);

      // Enqueue "ok" target first, then other non-"unknown" targets sorted by outcome label, then "unknown" target
      const outObj = tr.outcomes || {};
      if (typeof outObj.ok === "string" && !visitedStates.has(outObj.ok)) {
        primaryQueue.push(outObj.ok);
      }
      for (const label of Object.keys(outObj).sort(cmpStr)) {
        if (label === "ok" || label === "unknown") continue;
        const nxt = outObj[label];
        if (typeof nxt === "string" && !visitedStates.has(nxt)) {
          primaryQueue.push(nxt);
        }
      }
      if (typeof outObj.unknown === "string" && !visitedStates.has(outObj.unknown)) {
        deferredUnknownQueue.push(outObj.unknown);
      }
    }
  }

  const remaining = transitions.filter((tr) => !emittedIds.has(tr.id)).sort((a, b) => cmpStr(a.id, b.id));
  return [...ordered, ...remaining];
}

/**
 * Attempts to lower a legacy `@bloodworker.saga` declaration into an equivalent canonical
 * BW-022 `workflow` definition (`T01` linear saga parity & §2).
 *
 * @param {any} saga
 * @param {{
 *   fabricHeader: any,
 *   services: any[],
 *   edges: any[],
 *   opMap: Map<string, any>,
 *   effectiveProfile: string
 * }} ctx
 * @returns {{ ok: boolean, workflow?: any, reason?: string }}
 */
export function lowerLinearSagaToWorkflow(saga, ctx) {
  if (saga.malformedEntries && saga.malformedEntries.length > 0) {
    return { ok: false, reason: `Malformed saga step/compensate token(s): ${saga.malformedEntries.join(", ")}` };
  }
  const steps = saga.steps || [];
  const comps = saga.compensations || [];
  if (steps.length === 0) {
    return { ok: false, reason: `Saga '${saga.name}' declares zero steps` };
  }
  if (comps.length > steps.length) {
    return {
      ok: false,
      reason: `Saga '${saga.name}' declares more compensation actions (${comps.length}) than forward steps (${steps.length})`,
    };
  }

  // Check duplicate step calls or non-linear duplicate action IDs
  const seenActionIds = new Set();
  for (const st of steps) {
    if (seenActionIds.has(st.action)) {
      return { ok: false, reason: `Saga '${saga.name}' repeats step action '${st.action}' non-linearly` };
    }
    seenActionIds.add(st.action);
  }
  for (const cp of comps) {
    if (seenActionIds.has(cp.action)) {
      return { ok: false, reason: `Saga '${saga.name}' compensation '${cp.action}' collides with step action` };
    }
    seenActionIds.add(cp.action);
  }

  // Determine owner service
  const targetServices = new Set([...steps.map((/** @type {any} */ s) => s.service), ...comps.map((/** @type {any} */ c) => c.service)]);
  let ownerService = saga.service;
  if (!ownerService) {
    const candidates = ctx.services
      .map((s) => s.name)
      .filter((svcName) => {
        if (targetServices.has(svcName) && ctx.services.length > 1) return false;
        for (const tSvc of targetServices) {
          if (tSvc === svcName) continue;
          const hasRpcEdge = ctx.edges.some((e) => e.from === svcName && e.to === tSvc && e.via === "rpc");
          if (!hasRpcEdge) return false;
        }
        return true;
      });
    if (candidates.length === 1) {
      ownerService = candidates[0];
    } else {
      return {
        ok: false,
        reason: `Saga '${saga.name}' has ambiguous coordinator owner service (specify service="<coordinator>" or unambiguous RPC edges)`,
      };
    }
  }

  // Resolve step & compensation operations
  const stepOps = [];
  for (const st of steps) {
    const op = ctx.opMap.get(`${st.service}.${st.action}`);
    if (!op) {
      return { ok: false, reason: `Saga '${saga.name}' step '${st.raw}' does not resolve to an exported service route` };
    }
    const outs = op.outcomes.length > 0 ? op.outcomes : ctx.effectiveProfile === "verified" ? [] : ["ok", "denied"];
    if (outs.length === 0 || !outs.includes("ok") || outs.some((/** @type {string} */ o) => o !== "ok" && o !== "denied")) {
      return {
        ok: false,
        reason: `Saga '${saga.name}' step '${st.raw}' has non-linear outcomes [${outs.join(", ")}] requiring explicit @bloodworker.workflow transitions`,
      };
    }
    stepOps.push({ step: st, op, outcomes: outs });
  }

  const compOps = [];
  for (const cp of comps) {
    const op = ctx.opMap.get(`${cp.service}.${cp.action}`);
    if (!op) {
      return {
        ok: false,
        reason: `Saga '${saga.name}' compensation '${cp.raw}' does not resolve to an exported service route`,
      };
    }
    const outs = op.outcomes.length > 0 ? op.outcomes : ctx.effectiveProfile === "verified" ? [] : ["ok"];
    if (outs.length === 0 || !outs.includes("ok") || outs.some((/** @type {string} */ o) => o !== "ok" && o !== "denied")) {
      return {
        ok: false,
        reason: `Saga '${saga.name}' compensation '${cp.raw}' has non-linear outcomes [${outs.join(", ")}] requiring explicit @bloodworker.workflow transitions`,
      };
    }
    compOps.push({ comp: cp, op, outcomes: outs });
  }

  // Every mutating prefix step 0..N-2 must have a linear compensation
  const prefixCount = steps.length - 1;
  for (let i = 0; i < prefixCount; i++) {
    const isMutating = stepOps[i].op.tier !== "read_only";
    if (isMutating && i >= compOps.length) {
      return {
        ok: false,
        reason: `Saga '${saga.name}' mutating prefix step '${steps[i].raw}' lacks a linear compensation step`,
      };
    }
    if (i < compOps.length && compOps[i].comp.service !== steps[i].service) {
      return {
        ok: false,
        reason: `Saga '${saga.name}' compensation '${compOps[i].comp.raw}' does not align linearly with step '${steps[i].raw}'`,
      };
    }
  }

  // Detect optional lookup operation for reconciliation parity
  /** @type {any} */
  let lookupOp = null;
  if (saga.lookup) {
    const normCall = saga.lookup.replace(":", ".");
    lookupOp = ctx.opMap.get(normCall) || null;
    if (!lookupOp) {
      return { ok: false, reason: `Saga '${saga.name}' lookup '${saga.lookup}' does not resolve to an exported route` };
    }
  } else if (targetServices.size === 1) {
    const [onlyTarget] = [...targetServices];
    const candidateLookup = ctx.opMap.get(`${onlyTarget}.lookup`);
    if (candidateLookup && candidateLookup.tier === "read_only" && candidateLookup.outcomes.length > 0) {
      lookupOp = candidateLookup;
    }
  }

  const recovery = saga.recovery || "review";
  const isTwoStepReserveCommit =
    steps.length === 2 &&
    compOps.length === 1 &&
    (steps[0].action === "reserve" || (lookupOp && lookupOp.outcomes.includes("held")));

  /** @type {string[]} */
  const stepOkStates = [];
  for (let i = 0; i < steps.length; i++) {
    if (i === steps.length - 1) {
      stepOkStates.push("committed");
    } else if (i === 0 && isTwoStepReserveCommit) {
      stepOkStates.push("held");
    } else {
      stepOkStates.push(`after_${steps[i].action}`);
    }
  }

  /** @type {string[]} */
  const compFromStates = [];
  for (let j = 0; j < compOps.length; j++) {
    if (compOps.length === 1 && (compOps[0].comp.action === "release" || isTwoStepReserveCommit)) {
      compFromStates.push("releasing");
    } else {
      compFromStates.push(`compensating_${compOps[j].comp.action}`);
    }
  }

  const compDoneTerminal = compOps.length > 0 ? "released" : null;
  const hasRejection = stepOps[0].outcomes.includes("denied");

  // Validate that if lookupOp was auto-selected, every lookup outcome maps cleanly to a workflow state
  /** @type {Record<string, string> | null} */
  let lookupOutcomesMap = null;
  if (lookupOp) {
    /** @type {Record<string, string>} */
    const map = {};
    let allMapped = true;
    for (const lo of lookupOp.outcomes) {
      if (lo === "committed") {
        map[lo] = "committed";
      } else if (lo === "released" && compDoneTerminal) {
        map[lo] = compDoneTerminal;
      } else if (lo === "rejected") {
        map[lo] = "rejected";
      } else if (stepOkStates.includes(lo)) {
        const stepIdx = stepOkStates.indexOf(lo);
        map[lo] = stepIdx >= 0 && stepIdx < compFromStates.length ? compFromStates[stepIdx] : lo;
      } else {
        allMapped = false;
        break;
      }
    }
    if (allMapped) {
      map.unknown = recovery;
      lookupOutcomesMap = map;
    } else if (saga.lookup) {
      return {
        ok: false,
        reason: `Saga '${saga.name}' lookup '${saga.lookup}' outcomes [${lookupOp.outcomes.join(", ")}] do not map cleanly to linear saga states`,
      };
    } else {
      lookupOp = null;
    }
  }

  const uncertainTarget = lookupOutcomesMap ? "reconciling" : recovery;
  /** @type {any[]} */
  const transitions = [];

  for (let i = 0; i < stepOps.length; i++) {
    const { step, outcomes } = stepOps[i];
    const fromState = i === 0 ? "pending" : stepOkStates[i - 1];
    /** @type {Record<string, string>} */
    const outMap = {
      ok: stepOkStates[i],
      unknown: uncertainTarget,
    };
    if (outcomes.includes("denied")) {
      if (i === 0) {
        outMap.denied = "rejected";
      } else {
        const compIdx = Math.min(i - 1, compFromStates.length - 1);
        outMap.denied = compIdx >= 0 ? compFromStates[compIdx] : recovery;
      }
    }
    transitions.push({
      id: step.action,
      workflow: saga.name,
      from: fromState,
      call: `${step.service}.${step.action}`,
      outcomes: outMap,
      file: saga.file,
      lineNo: saga.lineNo,
    });
  }

  for (let j = compOps.length - 1; j >= 0; j--) {
    const { comp, outcomes } = compOps[j];
    /** @type {Record<string, string>} */
    const outMap = {
      ok: j > 0 ? compFromStates[j - 1] : /** @type {string} */ (compDoneTerminal),
      unknown: uncertainTarget,
    };
    if (outcomes.includes("denied")) {
      outMap.denied = recovery;
    }
    transitions.push({
      id: comp.action,
      workflow: saga.name,
      from: compFromStates[j],
      call: `${comp.service}.${comp.action}`,
      outcomes: outMap,
      file: saga.file,
      lineNo: saga.lineNo,
    });
  }

  if (lookupOp && lookupOutcomesMap) {
    transitions.push({
      id: lookupOp.route_id,
      workflow: saga.name,
      from: "reconciling",
      call: `${lookupOp.service}.${lookupOp.route_id}`,
      outcomes: lookupOutcomesMap,
      file: saga.file,
      lineNo: saga.lineNo,
    });
  }

  /** @type {string[]} */
  const terminal = ["committed"];
  if (compDoneTerminal) terminal.push(compDoneTerminal);
  if (hasRejection || (lookupOutcomesMap && Object.values(lookupOutcomesMap).includes("rejected"))) {
    terminal.push("rejected");
  }

  const key = saga.key || [ctx.fabricHeader.tenantKey || "tenant_id", "request_id"];

  return {
    ok: true,
    workflow: {
      id: saga.name,
      service: ownerService,
      initial: "pending",
      key,
      terminal,
      recovery,
      maxMutatingAttemptsRaw: saga.maxMutatingAttemptsRaw,
      maxLookupAttemptsRaw: saga.maxLookupAttemptsRaw,
      transitions,
      file: saga.file,
      lineNo: saga.lineNo,
    },
  };
}

/**
 * Checks whether a callee route / service supports tenant propagation for `tenantKey`.
 * @param {any} route
 * @param {any} spec
 * @param {string} tenantKey
 * @returns {boolean}
 */
function supportsTenantPropagation(route, spec, tenantKey) {
  if (!route || !spec) return false;
  if ((route.needs || []).includes("cf.Tenant")) return true;
  if (route.tenantRequired === true) return true;
  if (route.shardParam === tenantKey) return true;
  if ((route.params || []).includes(tenantKey)) return true;
  if ((route.validates || []).some((/** @type {any} */ v) => v.field === tenantKey && !v.optional)) return true;
  if (
    (route.extracts || []).some(
      (/** @type {any} */ e) => e.name === tenantKey || e.name.toLowerCase() === "x-tenant-id"
    )
  ) {
    return true;
  }
  if (spec.shardKey === tenantKey) return true;
  if (spec.stateConfig && spec.stateConfig.key === tenantKey) return true;
  return false;
}

/**
 * Parses a positive bounded attempt budget integer (`1..32`).
 * @param {unknown} rawVal
 * @param {number} defaultValue
 * @returns {{ valid: boolean, value: number }}
 */
function parseBoundedAttemptLimit(rawVal, defaultValue) {
  if (rawVal === undefined) return { valid: true, value: defaultValue };
  const str = String(rawVal).trim();
  if (!/^-?\d+$/.test(str)) {
    return { valid: false, value: 0 };
  }
  const n = Number.parseInt(str, 10);
  if (!Number.isSafeInteger(n) || n < 1 || n > 32) {
    return { valid: false, value: n };
  }
  return { valid: true, value: n };
}

/**
 * Detects whether a state graph contains a directed cycle when restricted to `edgeFilter`.
 * @param {Array<Record<string, any>>} transitions
 * @param {(label: string, tr: Record<string, any>) => boolean} edgeFilter
 * @returns {string[] | null}
 */
function findStateCycle(transitions, edgeFilter) {
  /** @type {Map<string, Set<string>>} */
  const adj = new Map();
  const nodes = new Set();
  for (const tr of transitions) {
    if (!tr.from) continue;
    nodes.add(tr.from);
    if (!adj.has(tr.from)) adj.set(tr.from, new Set());
    for (const [label, nxt] of Object.entries(tr.outcomes || {})) {
      if (typeof nxt !== "string" || !edgeFilter(label, tr)) continue;
      nodes.add(nxt);
      adj.get(tr.from)?.add(nxt);
    }
  }

  /** @type {Map<string, number>} */
  const color = new Map(); // 0=unvisited, 1=visiting, 2=done
  /** @type {string[]} */
  const stack = [];
  /** @type {string[] | null} */
  let found = null;

  /** @param {string} u @returns {boolean} */
  const dfs = (u) => {
    color.set(u, 1);
    stack.push(u);
    const nexts = [...(adj.get(u) || [])].sort(cmpStr);
    for (const v of nexts) {
      const st = color.get(v) || 0;
      if (st === 1) {
        const idx = stack.indexOf(v);
        found = [...stack.slice(idx), v];
        return true;
      }
      if (st === 0 && dfs(v)) return true;
    }
    stack.pop();
    color.set(u, 2);
    return false;
  };

  for (const node of [...nodes].sort(cmpStr)) {
    if ((color.get(node) || 0) === 0 && dfs(node)) break;
  }
  return found;
}

/**
 * Computes topological service order (callees before callers) or returns the cycle path.
 * @param {string[]} serviceNames
 * @param {Array<{ caller: string, callee: string }>} depPairs
 * @returns {{ ok: boolean, order: string[], cyclePath: string[] | null }}
 */
function computeServiceDagOrder(serviceNames, depPairs) {
  const serviceSet = new Set(serviceNames);
  /** @type {Map<string, Set<string>>} */
  const deps = new Map();
  /** @type {Map<string, Set<string>>} */
  const callersOf = new Map();
  for (const name of serviceNames) {
    deps.set(name, new Set());
    callersOf.set(name, new Set());
  }

  for (const { caller, callee } of depPairs) {
    if (!serviceSet.has(caller) || !serviceSet.has(callee)) continue;
    if (caller === callee) {
      return { ok: false, order: [], cyclePath: [caller, callee] };
    }
    if (!deps.get(caller)?.has(callee)) {
      deps.get(caller)?.add(callee);
      callersOf.get(callee)?.add(caller);
    }
  }

  /** @type {Map<string, number>} */
  const inDegree = new Map();
  /** @type {string[]} */
  const ready = [];
  for (const name of serviceNames) {
    const deg = deps.get(name)?.size || 0;
    inDegree.set(name, deg);
    if (deg === 0) ready.push(name);
  }
  ready.sort(cmpStr);

  /** @type {string[]} */
  const order = [];
  while (ready.length > 0) {
    const callee = /** @type {string} */ (ready.shift());
    order.push(callee);
    const waiting = [...(callersOf.get(callee) || [])].sort(cmpStr);
    for (const caller of waiting) {
      const nextDeg = (inDegree.get(caller) || 0) - 1;
      inDegree.set(caller, nextDeg);
      if (nextDeg === 0) {
        ready.push(caller);
        ready.sort(cmpStr);
      }
    }
  }

  if (order.length === serviceNames.length) {
    return { ok: true, order, cyclePath: null };
  }

  const remaining = new Set(serviceNames.filter((n) => (inDegree.get(n) || 0) > 0));
  /** @type {Map<string, number>} */
  const state = new Map();
  /** @type {string[]} */
  const stack = [];
  /** @type {string[] | null} */
  let cyclePath = null;

  /** @param {string} node @returns {boolean} */
  const dfs = (node) => {
    state.set(node, 1);
    stack.push(node);
    const nextNodes = [...(deps.get(node) || [])].filter((d) => remaining.has(d)).sort(cmpStr);
    for (const next of nextNodes) {
      const st = state.get(next) || 0;
      if (st === 1) {
        const idx = stack.indexOf(next);
        cyclePath = [...stack.slice(idx), next];
        return true;
      }
      if (st === 0 && dfs(next)) return true;
    }
    stack.pop();
    state.set(node, 2);
    return false;
  };

  for (const node of [...remaining].sort(cmpStr)) {
    if ((state.get(node) || 0) === 0 && dfs(node)) break;
  }

  return { ok: false, order: [], cyclePath: cyclePath || [...remaining].sort(cmpStr) };
}

/**
 * Resolves input (`targetDirOrInput`) into `{ fabricSource, fabricDisplayFile, fabricDir, workspaceRoot, serviceSources }`.
 *
 * @param {string | Record<string, any>} targetDirOrInput
 * @param {Record<string, any>} [opts]
 */
function resolveCompilerInput(targetDirOrInput, opts = {}) {
  if (targetDirOrInput && typeof targetDirOrInput === "object") {
    if (typeof targetDirOrInput.fabricSource !== "string") {
      const diskTarget =
        targetDirOrInput.fabricPath ||
        targetDirOrInput.fabricFilePath ||
        targetDirOrInput.rootDir ||
        targetDirOrInput.workspaceDir;
      return resolveCompilerInput(diskTarget, { ...targetDirOrInput, ...opts });
    }
    const workspaceRoot = targetDirOrInput.rootDir
      ? path.resolve(targetDirOrInput.rootDir)
      : opts.rootDir
        ? path.resolve(opts.rootDir)
        : null;
    const rawFile = targetDirOrInput.fabricFilePath || "fabric.blood";
    const fabricDir = path.isAbsolute(rawFile) ? path.dirname(rawFile) : workspaceRoot;
    return {
      fabricSource: String(targetDirOrInput.fabricSource || ""),
      fabricDisplayFile: formatLocationFile(rawFile, workspaceRoot),
      fabricDir,
      workspaceRoot,
      serviceSources: targetDirOrInput.serviceSources || opts.serviceSources || {},
      isMemory: true,
    };
  }

  if (typeof targetDirOrInput !== "string" || !targetDirOrInput.trim()) {
    throw new Error("compileFabricGraph requires a target directory/file path or { fabricSource, serviceSources } object");
  }

  const resolved = path.resolve(targetDirOrInput);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Fabric target does not exist: ${resolved}`);
  }
  const st = fs.statSync(resolved);
  let fabricFile;
  let fabricDir;
  let workspaceRoot;
  const overrideFabricPath = opts.fabricPath || opts.fabricFilePath || null;
  if (st.isFile()) {
    fabricFile = resolved;
    fabricDir = path.dirname(resolved);
    if (opts.rootDir) {
      workspaceRoot = path.resolve(opts.rootDir);
    } else {
      const parentDir = path.dirname(fabricDir);
      const baseName = path.basename(fabricDir);
      if (
        (baseName === "negatives" || baseName === "fixtures") &&
        (fs.existsSync(path.join(parentDir, "fabric.blood")) || fs.existsSync(path.join(parentDir, "services")))
      ) {
        workspaceRoot = parentDir;
      } else {
        workspaceRoot = fabricDir;
      }
    }
  } else if (typeof overrideFabricPath === "string" && overrideFabricPath.trim()) {
    fabricFile = path.resolve(resolved, overrideFabricPath.trim());
    if (!fs.existsSync(fabricFile) || !fs.statSync(fabricFile).isFile()) {
      throw new Error(`No fabric.blood found at ${fabricFile}`);
    }
    fabricDir = path.dirname(fabricFile);
    workspaceRoot = opts.rootDir ? path.resolve(opts.rootDir) : resolved;
  } else {
    fabricFile = path.join(resolved, "fabric.blood");
    if (!fs.existsSync(fabricFile) || !fs.statSync(fabricFile).isFile()) {
      throw new Error(`No fabric.blood found in ${resolved}`);
    }
    fabricDir = resolved;
    workspaceRoot = opts.rootDir ? path.resolve(opts.rootDir) : resolved;
  }

  return {
    fabricSource: fs.readFileSync(fabricFile, "utf8"),
    fabricDisplayFile: formatLocationFile(fabricFile, workspaceRoot),
    fabricDir,
    workspaceRoot,
    serviceSources: opts.serviceSources || {},
    isMemory: false,
  };
}

/**
 * Compiles a BloodWorker 2.2 Fabric workspace (or in-memory fabric + service sources) into a
 * canonical `FabricGraph` with deterministic `graph_digest`, whole-Fabric static checks,
 * effect classifications, and sorted BW-022 diagnostics.
 *
 * @param {string | {
 *   fabricSource: string,
 *   fabricFilePath?: string,
 *   rootDir?: string,
 *   serviceSources?: Record<string, string | { source: string, filePath?: string }>
 * }} targetDirOrInput
 * @param {string | Record<string, any>} targetDirOrInput
 * @param {Record<string, any>} [opts]
 */
export function compileFabricGraph(targetDirOrInput, opts = {}) {
  const input = resolveCompilerInput(targetDirOrInput, opts);
  const parsedFabric = parseFabricWorkflowSource(
    input.fabricSource,
    input.fabricDisplayFile,
    input.fabricDir,
    input.workspaceRoot
  );

  /** @type {Array<Record<string, any>>} */
  const rawDiagnostics = [...parsedFabric.diagnostics];
  /**
   * @param {Record<string, any>} d
   */
  const pushDiag = (d) => {
    rawDiagnostics.push(validateDiagnostic(d));
  };

  /** @type {Map<string, { spec: any, displayFile: string, ref: any }>} */
  const parsedServices = new Map();
  /** @type {Record<string, { file: string, line: number }>} */
  const serviceSpans = {};
  /** @type {Record<string, { file: string, line: number }>} */
  const operationSpans = {};
  /** @type {Record<string, { file: string, line: number }>} */
  const workflowSpans = {};
  /** @type {Record<string, { file: string, line: number }>} */
  const transitionSpans = {};
  /** @type {Record<string, { file: string, line: number }>} */
  const edgeSpans = {};

  for (const svcRef of parsedFabric.services) {
    serviceSpans[svcRef.name] = { file: input.fabricDisplayFile, line: svcRef.lineNo };
    const memEntry = input.serviceSources ? input.serviceSources[svcRef.name] : undefined;
    let svcSource = null;
    let svcDisplayFile = `services/${svcRef.name}/service.blood`;
    let svcDir = input.workspaceRoot ? path.join(input.workspaceRoot, "services", svcRef.name) : `/virtual/services/${svcRef.name}`;

    if (memEntry !== undefined) {
      if (typeof memEntry === "string") {
        svcSource = memEntry;
      } else if (memEntry && typeof memEntry === "object" && typeof memEntry.source === "string") {
        svcSource = memEntry.source;
        if (memEntry.filePath) {
          svcDisplayFile = formatLocationFile(memEntry.filePath, input.workspaceRoot);
        }
      }
    } else if (svcRef.absPath && fs.existsSync(svcRef.absPath)) {
      try {
        const entry = resolveServiceEntry(svcRef.absPath);
        svcSource = fs.readFileSync(entry.serviceFile, "utf8");
        svcDisplayFile = formatLocationFile(entry.serviceFile, input.workspaceRoot);
        svcDir = entry.serviceDir;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        pushDiag({
          code: "BW_FABRIC_SERVICE_MISSING",
          service: svcRef.name,
          location: { file: input.fabricDisplayFile, line: svcRef.lineNo },
          expected: `Readable service.blood under '${svcRef.rawPath}'`,
          observed: msg,
          repair: `Create a valid service.blood file for service '${svcRef.name}' at '${svcRef.rawPath}'.`,
          owner: "design",
          retryable: false,
        });
        continue;
      }
    } else {
      pushDiag({
        code: "BW_FABRIC_SERVICE_MISSING",
        service: svcRef.name,
        location: { file: input.fabricDisplayFile, line: svcRef.lineNo },
        expected: `Service specification for '${svcRef.name}' at '${svcRef.rawPath}'`,
        observed: "Missing service.blood",
        repair: `Provide service.blood for '${svcRef.name}' at '${svcRef.rawPath}'.`,
        owner: "design",
        retryable: false,
      });
      continue;
    }

    if (svcSource !== null) {
      try {
        const spec = parseBloodSpec(svcSource, svcDisplayFile, svcDir);
        if (spec.name !== svcRef.name) {
          pushDiag({
            code: "BW_FABRIC_SERVICE_NAME_MISMATCH",
            service: svcRef.name,
            location: { file: svcDisplayFile, line: 1 },
            peer_location: { file: input.fabricDisplayFile, line: svcRef.lineNo },
            expected: svcRef.name,
            observed: spec.name,
            repair: `Align @bloodworker.service name="${svcRef.name}" in ${svcDisplayFile} with @bloodworker.service_ref.`,
            owner: "design",
            retryable: false,
          });
        }
        parsedServices.set(svcRef.name, { spec, displayFile: svcDisplayFile, ref: svcRef });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const lineNo = /** @type {any} */ (err)?.lineNo && Number.isInteger(/** @type {any} */ (err).lineNo) ? /** @type {any} */ (err).lineNo : 1;
        const isDupOp = /Duplicate (?:normalized route id|route handler function|route declaration)/i.test(msg);
        pushDiag({
          code: isDupOp ? "BW_FABRIC_OPERATION_DUPLICATE" : "BW_FABRIC_PARSE_ERROR",
          service: svcRef.name,
          location: { file: svcDisplayFile, line: lineNo },
          expected: isDupOp ? "Unique exported route handler IDs per service" : "Valid BloodSpec service.blood",
          observed: msg,
          repair: isDupOp
            ? `Rename duplicate route handler in ${svcDisplayFile} so every exported operation has a unique route ID.`
            : `Fix syntax or directive error in ${svcDisplayFile}.`,
          owner: "design",
          retryable: false,
        });
      }
    }
  }

  // Determine effective profile across options, fabric header, V2.2 directives, and service specs
  let effectiveProfile = "legacy";
  if (opts.profile && VALID_PROFILES.has(opts.profile)) {
    effectiveProfile = opts.profile;
  } else if (parsedFabric.header.profileExplicit) {
    effectiveProfile = parsedFabric.header.profile;
  } else {
    const svcProfiles = [...parsedServices.values()].map((s) => s.spec.profile || "legacy");
    const anySvcWorkflowsOrObs = [...parsedServices.values()].some(
      (s) => (s.spec.workflows || []).length > 0 || (s.spec.obligations || []).length > 0
    );
    if (svcProfiles.includes("verified") || parsedFabric.hasV22Directives || anySvcWorkflowsOrObs) {
      effectiveProfile = "verified";
    } else if (svcProfiles.includes("draft")) {
      effectiveProfile = "draft";
    }
  }

  // Build canonical operations & route lookup index
  /** @type {Map<string, { op: Record<string, any>, route: any, spec: any, file: string, inspection: ReturnType<typeof inspectRouteOutcomeContract> }>} */
  const opMetaMap = new Map();
  /** @type {Array<Record<string, any>>} */
  const operations = [];

  const sortedServiceNames = [...parsedServices.keys()].sort(cmpStr);
  for (const svcName of sortedServiceNames) {
    const entry = /** @type {{ spec: any, displayFile: string, ref: any }} */ (parsedServices.get(svcName));
    const { spec, displayFile } = entry;
    const sortedRoutes = [...(spec.routes || [])].sort((a, b) => cmpStr(a.id, b.id));
    for (const r of sortedRoutes) {
      const opKey = `${svcName}.${r.id}`;
      if (opMetaMap.has(opKey)) {
        const prev = opMetaMap.get(opKey);
        pushDiag({
          code: "BW_FABRIC_OPERATION_DUPLICATE",
          service: svcName,
          operation: opKey,
          location: { file: displayFile, line: r.lineNo || 1 },
          ...(prev ? { peer_location: { file: prev.file, line: prev.route.lineNo || 1 } } : {}),
          expected: `Unique operation '${opKey}'`,
          observed: `Duplicate operation '${opKey}'`,
          repair: `Give each exported route handler on '${svcName}' a distinct normalized name.`,
          owner: "design",
          retryable: false,
        });
        continue;
      }

      const inspection = inspectRouteOutcomeContract(r);
      const requestFields = [...(r.validates || [])].map(normalizeSchemaRule).sort((a, b) => cmpStr(a.field, b.field));
      const sortedNeeds = [...new Set(r.needs || [])].sort(cmpStr);
      const tenantBound = supportsTenantPropagation(r, spec, parsedFabric.header.tenantKey);

      const opRecord = {
        id: opKey,
        service: svcName,
        route_id: r.id,
        handler_name: r.handlerName,
        method: r.method,
        pattern: r.pattern,
        tier: r.tier,
        auth: r.auth,
        cost: r.cost,
        idempotent: Boolean(r.idempotent),
        tenant_bound: tenantBound,
        shard_param: r.shardParam || null,
        needs: sortedNeeds,
        request_fields: requestFields,
        response_variants: inspection.responseVariants,
        outcomes: inspection.outcomes,
        mutation: r.mutation
          ? {
              kind: r.mutation.kind,
              reversible: Boolean(r.mutation.reversible),
              max_stage_ttl_ms: r.mutation.maxStageTtlMs,
            }
          : null,
        ungrounded_ok: r.ungroundedOk ? { reason: r.ungroundedOk.reason } : null,
      };
      operations.push(opRecord);
      operationSpans[opKey] = { file: displayFile, line: r.lineNo || 1 };
      opMetaMap.set(opKey, { op: opRecord, route: r, spec, file: displayFile, inspection });
    }
  }

  // Collect authored obligations from fabric.blood and services/*/service.blood
  /** @type {Array<Record<string, any>>} */
  const authoredObligations = [];
  /** @type {Map<string, { ob: Record<string, any>, file: string, line: number }>} */
  const seenObligations = new Map();

  const registerObligation = (/** @type {any} */ rawOb, /** @type {string | null} */ svcName, /** @type {string} */ file) => {
    const norm = {
      rule_id: rawOb.id,
      id: rawOb.id,
      version: 1,
      origin: "authored",
      service: svcName,
      route_id: rawOb.routeId ?? null,
      subject: rawOb.subject,
      oracle: rawOb.oracle,
      evidence_types: [...new Set(rawOb.requiredEvidence || [])].sort(cmpStr),
      scenarios: [...new Set(rawOb.scenarios || [])].sort(cmpStr),
      must_reject: [...new Set(rawOb.mustReject || [])].sort(cmpStr),
      bounds: rawOb.bounds || {},
      assumptions: [...new Set(rawOb.assumptions || [])].sort(cmpStr),
      review_policy: rawOb.reviewPolicy ?? null,
      protected: true,
    };
    const prev = seenObligations.get(norm.rule_id);
    if (prev) {
      pushDiag({
        code: "BW_FABRIC_OBLIGATION_CONFLICT",
        rule_id: norm.rule_id,
        service: svcName,
        location: { file, line: rawOb.lineNo || 1 },
        peer_location: { file: prev.file, line: prev.line },
        expected: `Unique definition for obligation '${norm.rule_id}'`,
        observed: `Duplicate obligation '${norm.rule_id}'`,
        repair: `Keep a single authoritative @bloodworker.obligation definition for '${norm.rule_id}'.`,
        owner: "design",
        retryable: false,
      });
      return;
    }
    seenObligations.set(norm.rule_id, { ob: norm, file, line: rawOb.lineNo || 1 });
    authoredObligations.push(norm);
  };

  for (const ob of parsedFabric.obligations) {
    registerObligation(ob, null, ob.file || input.fabricDisplayFile);
  }
  for (const svcName of sortedServiceNames) {
    const entry = /** @type {{ spec: any, displayFile: string, ref: any }} */ (parsedServices.get(svcName));
    for (const ob of entry.spec.obligations || []) {
      registerObligation(ob, svcName, entry.displayFile);
    }
  }
  authoredObligations.sort((a, b) => cmpStr(a.rule_id, b.rule_id));

  /**
   * Helper to associate a workflow diagnostic with a matching authored obligation rule_id if present.
   * @param {string} wfId
   * @param {string} [preferredOracle]
   * @returns {string | null}
   */
  const findWorkflowRuleId = (wfId, preferredOracle = "") => {
    const matches = authoredObligations.filter((ob) => ob.subject === wfId);
    if (matches.length === 0) return null;
    if (preferredOracle) {
      const exact = matches.find((ob) => ob.oracle === preferredOracle);
      if (exact) return exact.rule_id;
    }
    return matches[0].rule_id;
  };

  // Validate declared edges & check explicit edge.route permissions
  const declaredServiceSet = new Set(parsedFabric.services.map((s) => s.name));
  for (const edge of parsedFabric.edges) {
    const edgeId = `edge:${edge.from}->${edge.to}:${edge.via}:${edge.binding}${edge.route ? `:${edge.route}` : ""}`;
    edgeSpans[edgeId] = { file: input.fabricDisplayFile, line: edge.lineNo };

    if (!declaredServiceSet.has(edge.from) || !declaredServiceSet.has(edge.to)) {
      pushDiag({
        code: "BW_FABRIC_EDGE_MISSING",
        service: edge.from,
        location: { file: input.fabricDisplayFile, line: edge.lineNo },
        expected: "Both edge endpoints declared via @bloodworker.service_ref",
        observed: `${edge.from} -> ${edge.to}`,
        repair: "Declare both caller and callee services with @bloodworker.service_ref in fabric.blood.",
        owner: "design",
        retryable: false,
      });
      continue;
    }

    if (edge.via === "rpc" && edge.routeMethod && edge.routePattern) {
      const targetSvc = parsedServices.get(edge.to);
      if (targetSvc) {
        const matchedRoute = (targetSvc.spec.routes || []).find(
          (/** @type {any} */ r) => r.method === edge.routeMethod && r.pattern === edge.routePattern
        );
        if (!matchedRoute) {
          pushDiag({
            code: "BW_FABRIC_OPERATION_UNRESOLVED",
            service: edge.from,
            operation: `${edge.to}:${edge.route}`,
            location: { file: input.fabricDisplayFile, line: edge.lineNo },
            expected: `Exported route '${edge.route}' on '${edge.to}'`,
            observed: "Unresolved edge route",
            repair: `Export '${edge.route}' on '${edge.to}' or update @bloodworker.edge route.`,
            owner: "design",
            retryable: false,
          });
        } else if (
          matchedRoute.tier !== "read_only" &&
          ((effectiveProfile === "verified" && !edgeScopesPermitTier(edge.scopes, matchedRoute.tier)) ||
            (edge.scopes.length > 0 && !edgeScopesPermitTier(edge.scopes, matchedRoute.tier)))
        ) {
          pushDiag({
            code: "BW_FABRIC_EDGE_PERMISSION_DENIED",
            service: edge.from,
            operation: `${edge.to}.${matchedRoute.id}`,
            location: { file: input.fabricDisplayFile, line: edge.lineNo },
            peer_location: { file: targetSvc.displayFile, line: matchedRoute.lineNo || 1 },
            expected: `Mutating scope (e.g. 'mutating') on edge '${edge.from}' -> '${edge.to}' for tier='${matchedRoute.tier}'`,
            observed: edge.scopes,
            repair: `Grant 'mutating' scope on @bloodworker.edge from="${edge.from}" to="${edge.to}" or make '${edge.to}.${matchedRoute.id}' read_only.`,
            owner: "design",
            retryable: false,
          });
        }
      }
    }
  }

  // Gather workflows from fabric.blood, service.blood files, and lowered linear @bloodworker.saga declarations
  /** @type {any[]} */
  const rawWorkflows = [...parsedFabric.workflows];
  for (const svcName of sortedServiceNames) {
    const entry = /** @type {{ spec: any, displayFile: string, ref: any }} */ (parsedServices.get(svcName));
    for (const swf of entry.spec.workflows || []) {
      rawWorkflows.push({
        id: swf.id,
        service: swf.service || svcName,
        initial: swf.initial,
        key: swf.key,
        terminal: swf.terminal,
        recovery: swf.recovery,
        maxMutatingAttemptsRaw: swf.maxMutatingAttemptsRaw,
        maxLookupAttemptsRaw: swf.maxLookupAttemptsRaw,
        transitions: (swf.transitions || []).map((/** @type {any} */ tr) => ({
          ...tr,
          file: entry.displayFile,
        })),
        file: entry.displayFile,
        lineNo: swf.lineNo || 1,
      });
    }
  }

  const plainOpMap = new Map(operations.map((op) => [op.id, op]));
  for (const saga of parsedFabric.sagas) {
    const lowered = lowerLinearSagaToWorkflow(saga, {
      fabricHeader: parsedFabric.header,
      services: parsedFabric.services,
      edges: parsedFabric.edges,
      opMap: plainOpMap,
      effectiveProfile,
    });
    if (lowered.ok && lowered.workflow) {
      rawWorkflows.push(lowered.workflow);
    } else if (effectiveProfile === "verified") {
      pushDiag({
        code: "BW_FABRIC_SAGA_NON_EQUIVALENT",
        location: { file: saga.file || input.fabricDisplayFile, line: saga.lineNo || 1 },
        expected: "Linearly representable saga or explicit @bloodworker.workflow state machine",
        observed: lowered.reason || `Saga '${saga.name}' cannot be lowered cleanly in verified profile`,
        repair: `Rewrite @bloodworker.saga '${saga.name}' as an explicit @bloodworker.workflow with closed outcome transitions and recovery handling.`,
        owner: "design",
        retryable: false,
      });
    }
  }

  // Whole-Fabric workflow & transition static verification (§3.1)
  /** @type {Array<Record<string, any>>} */
  const compiledWorkflows = [];
  const seenWorkflowIds = new Set();
  /** @type {Array<{ caller: string, callee: string }>} */
  const workflowServiceDeps = [];

  for (const wf of rawWorkflows) {
    const wfFile = wf.file || input.fabricDisplayFile;
    const wfLine = wf.lineNo || 1;
    workflowSpans[wf.id] = { file: wfFile, line: wfLine };

    if (seenWorkflowIds.has(wf.id)) {
      pushDiag({
        code: "BW_WORKFLOW_DUPLICATE",
        service: wf.service || null,
        location: { file: wfFile, line: wfLine },
        expected: `Unique workflow id '${wf.id}'`,
        observed: `Duplicate workflow id '${wf.id}'`,
        repair: `Ensure workflow id '${wf.id}' is declared only once across the Fabric.`,
        owner: "design",
        retryable: false,
      });
      continue;
    }
    seenWorkflowIds.add(wf.id);

    if (!wf.service || !declaredServiceSet.has(wf.service)) {
      pushDiag({
        code: "BW_WORKFLOW_SERVICE_UNRESOLVED",
        service: wf.service || null,
        location: { file: wfFile, line: wfLine },
        expected: [...declaredServiceSet].sort(cmpStr),
        observed: wf.service || "<missing>",
        repair: `Set service="<declared-service>" on @bloodworker.workflow '${wf.id}'.`,
        owner: "design",
        retryable: false,
      });
    }

    const mutBudget = parseBoundedAttemptLimit(wf.maxMutatingAttemptsRaw, 3);
    const lookBudget = parseBoundedAttemptLimit(wf.maxLookupAttemptsRaw, 2);
    if (!mutBudget.valid || !lookBudget.valid) {
      pushDiag({
        code: "BW_WORKFLOW_UNBOUNDED_RETRY",
        rule_id: findWorkflowRuleId(wf.id),
        service: wf.service || null,
        location: { file: wfFile, line: wfLine },
        expected: "Positive bounded integer attempt limits in 1..32 for max_mutating_attempts and max_lookup_attempts",
        observed: {
          max_mutating_attempts: wf.maxMutatingAttemptsRaw ?? 3,
          max_lookup_attempts: wf.maxLookupAttemptsRaw ?? 2,
        },
        repair: "Set max_mutating_attempts (1..32, default 3) and max_lookup_attempts (1..32, default 2) to positive bounded integers.",
        owner: "design",
        retryable: false,
      });
    }

    const terminalSet = new Set(wf.terminal || []);
    const transitions = wf.transitions || [];

    // 1. Initial state validation
    if (!wf.initial || !STATE_NAME_RE.test(wf.initial) || terminalSet.has(wf.initial) || !transitions.some((/** @type {any} */ t) => t.from === wf.initial)) {
      pushDiag({
        code: "BW_WORKFLOW_INITIAL_MISSING",
        rule_id: findWorkflowRuleId(wf.id),
        service: wf.service || null,
        location: { file: wfFile, line: wfLine },
        expected: "Non-terminal initial state with at least one outgoing @bloodworker.transition",
        observed: wf.initial || "<missing>",
        repair: `Declare a valid non-terminal initial="<state>" on workflow '${wf.id}' and add an outgoing transition from that state.`,
        owner: "design",
        retryable: false,
      });
    }

    // 2. Recovery state validation
    if (!wf.recovery || !STATE_NAME_RE.test(wf.recovery) || terminalSet.has(wf.recovery)) {
      pushDiag({
        code: "BW_WORKFLOW_RECOVERY_UNRESOLVED",
        rule_id: findWorkflowRuleId(wf.id, "exhausted_uncertain_reaches_review"),
        service: wf.service || null,
        location: { file: wfFile, line: wfLine },
        expected: "Distinct non-terminal durable recovery state (e.g. recovery=\"review\")",
        observed: wf.recovery || "<missing>",
        repair: `Set recovery="review" (distinct from terminal completion states) on @bloodworker.workflow '${wf.id}'.`,
        owner: "design",
        retryable: false,
      });
    }

    // 3. Per-transition call, edge, scope, tenant, outcome, and terminal-outgoing checks
    const wfRequiresTenant = (wf.key || []).includes(parsedFabric.header.tenantKey);
    /** @type {Array<Record<string, any>>} */
    const normalizedTransitions = [];

    for (const tr of transitions) {
      const trFile = tr.file || wfFile;
      const trLine = tr.lineNo || wfLine;
      transitionSpans[`${wf.id}.${tr.id}`] = { file: trFile, line: trLine };

      if (terminalSet.has(tr.from)) {
        pushDiag({
          code: "BW_WORKFLOW_TERMINAL_OUTGOING",
          rule_id: findWorkflowRuleId(wf.id),
          service: wf.service || null,
          operation: tr.call || null,
          location: { file: trFile, line: trLine },
          expected: `Zero outgoing transitions from terminal state '${tr.from}'`,
          observed: `Transition '${tr.id}' leaves terminal state '${tr.from}'`,
          repair: `Keep terminal state '${tr.from}' final or move '${tr.from}' out of terminal="..." if intermediate.`,
          owner: "design",
          retryable: false,
        });
      }

      const callRaw = String(tr.call || "").trim();
      if (!callRaw || DYNAMIC_CALL_RE.test(callRaw)) {
        pushDiag({
          code: "BW_FABRIC_DYNAMIC_DISPATCH_FORBIDDEN",
          rule_id: findWorkflowRuleId(wf.id),
          service: wf.service || null,
          operation: callRaw || null,
          location: { file: trFile, line: trLine },
          expected: "Concrete static operation target '<service>.<route_id>'",
          observed: callRaw || "<empty>",
          repair: "Replace dynamic or wildcard call targets with an explicit '<service>.<route_id>' target.",
          owner: "design",
          retryable: false,
        });
        continue;
      }

      const dotIdx = callRaw.indexOf(".");
      if (dotIdx <= 0 || dotIdx === callRaw.length - 1 || callRaw.indexOf(".", dotIdx + 1) !== -1) {
        pushDiag({
          code: "BW_FABRIC_OPERATION_UNRESOLVED",
          rule_id: findWorkflowRuleId(wf.id),
          service: wf.service || null,
          operation: callRaw,
          location: { file: trFile, line: trLine },
          expected: "Target operation formatted as '<service>.<route_id>'",
          observed: callRaw,
          repair: "Specify call=\"<service>.<route_id>\" referencing an exported pub fn handle_<route_id>.",
          owner: "design",
          retryable: false,
        });
        continue;
      }

      const targetSvcName = callRaw.slice(0, dotIdx);
      const targetRouteId = callRaw.slice(dotIdx + 1);
      if (wf.service && targetSvcName !== wf.service) {
        workflowServiceDeps.push({ caller: wf.service, callee: targetSvcName });
      }

      // Check RPC edge existence & scope permission
      const matchingRpcEdges = parsedFabric.edges.filter(
        (e) => e.from === wf.service && e.to === targetSvcName && e.via === "rpc"
      );
      const calleeMeta = opMetaMap.get(callRaw);

      if (wf.service && wf.service !== targetSvcName) {
        const routeCompatibleEdges = calleeMeta
          ? matchingRpcEdges.filter(
              (e) => !e.route || (e.routeMethod === calleeMeta.route.method && e.routePattern === calleeMeta.route.pattern)
            )
          : matchingRpcEdges;

        if (routeCompatibleEdges.length === 0) {
          pushDiag({
            code: "BW_FABRIC_EDGE_MISSING",
            rule_id: findWorkflowRuleId(wf.id),
            service: wf.service,
            operation: callRaw,
            location: { file: trFile, line: trLine },
            ...(calleeMeta ? { peer_location: { file: calleeMeta.file, line: calleeMeta.route.lineNo || 1 } } : {}),
            expected: `@bloodworker.edge from="${wf.service}" to="${targetSvcName}" via="rpc"`,
            observed: "No matching RPC edge declared",
            repair: `Declare // @bloodworker.edge from="${wf.service}" to="${targetSvcName}" via="rpc" scopes="read_only,mutating" in fabric.blood.`,
            owner: "design",
            retryable: false,
          });
        } else if (calleeMeta && calleeMeta.route.tier !== "read_only") {
          const permitted = routeCompatibleEdges.some((e) => edgeScopesPermitTier(e.scopes, calleeMeta.route.tier));
          if (!permitted) {
            const observedScopes = [...new Set(routeCompatibleEdges.flatMap((e) => e.scopes))].sort(cmpStr);
            pushDiag({
              code: "BW_FABRIC_EDGE_PERMISSION_DENIED",
              rule_id: findWorkflowRuleId(wf.id),
              service: wf.service,
              operation: callRaw,
              location: { file: trFile, line: trLine },
              peer_location: { file: calleeMeta.file, line: calleeMeta.route.lineNo || 1 },
              expected: `Edge scope permitting tier='${calleeMeta.route.tier}' (e.g. 'mutating')`,
              observed: observedScopes,
              repair: `Add 'mutating' to scopes="..." on @bloodworker.edge from="${wf.service}" to="${targetSvcName}" in fabric.blood.`,
              owner: "design",
              retryable: false,
            });
          }
        }
      }

      if (!calleeMeta) {
        // Even when callee service/route is unresolved, still check mandatory 'unknown' handling on transition!
        const handledLabels = Object.keys(tr.outcomes || {}).sort(cmpStr);
        if (!handledLabels.includes("unknown")) {
          pushDiag({
            code: "BW_FABRIC_OUTCOME_MISSING",
            rule_id: findWorkflowRuleId(wf.id, "response_backed_by_commit"),
            service: wf.service || null,
            operation: callRaw,
            location: { file: trFile, line: trLine },
            expected: [...new Set([...handledLabels, "unknown"])].sort(cmpStr),
            observed: handledLabels,
            repair: "Handle an unknown remote outcome by transitioning to reconciliation and querying authoritative state.",
            owner: "design",
            retryable: false,
          });
        }
        // Only emit OPERATION_UNRESOLVED if the target service spec itself was loaded (avoid noisy cascade when service.blood is missing)
        if (parsedServices.has(targetSvcName) || !declaredServiceSet.has(targetSvcName)) {
          pushDiag({
            code: "BW_FABRIC_OPERATION_UNRESOLVED",
            rule_id: findWorkflowRuleId(wf.id),
            service: wf.service || null,
            operation: callRaw,
            location: { file: trFile, line: trLine },
            expected: `Exported route 'handle_${targetRouteId}' on service '${targetSvcName}'`,
            observed: `Unresolved operation '${callRaw}'`,
            repair: `Export 'pub fn handle_${targetRouteId}' with @bloodworker.route on service '${targetSvcName}'.`,
            owner: "design",
            retryable: false,
          });
        }
        continue;
      }

      const peerLocation = { file: calleeMeta.file, line: calleeMeta.route.lineNo || 1 };

      // Tenant propagation check
      if (wfRequiresTenant && !calleeMeta.op.tenant_bound) {
        pushDiag({
          code: "BW_FABRIC_TENANT_KEY_MISSING",
          rule_id: findWorkflowRuleId(wf.id, "tenant_key_independence"),
          service: wf.service || null,
          operation: callRaw,
          location: { file: trFile, line: trLine },
          peer_location: peerLocation,
          expected: `Tenant propagation for '${parsedFabric.header.tenantKey}' on '${callRaw}'`,
          observed: "Callee route neither binds cf.Tenant/shard nor validates tenant_key",
          repair: `Declare @bloodworker.needs cf.Tenant (or validate ${parsedFabric.header.tenantKey}:str) on '${callRaw}'.`,
          owner: "design",
          retryable: false,
        });
      } else if (!wfRequiresTenant && (calleeMeta.route.tenantRequired || calleeMeta.route.shardParam === parsedFabric.header.tenantKey)) {
        pushDiag({
          code: "BW_FABRIC_TENANT_KEY_MISSING",
          rule_id: findWorkflowRuleId(wf.id, "tenant_key_independence"),
          service: wf.service || null,
          operation: callRaw,
          location: { file: wfFile, line: wfLine },
          peer_location: peerLocation,
          expected: `Workflow '${wf.id}' key="..." to include '${parsedFabric.header.tenantKey}'`,
          observed: wf.key || [],
          repair: `Include '${parsedFabric.header.tenantKey}' in key="..." on @bloodworker.workflow '${wf.id}'.`,
          owner: "design",
          retryable: false,
        });
      }

      // Closed outcome & callee discriminant checks (T02)
      const { outcomes: declaredOutcomes, invalidReasons } = calleeMeta.inspection;
      if (effectiveProfile === "verified" && (declaredOutcomes.length === 0 || invalidReasons.length > 0)) {
        pushDiag({
          code: "BW_FABRIC_CALLEE_OUTCOME_UNDECLARED",
          rule_id: findWorkflowRuleId(wf.id, "response_backed_by_commit"),
          service: calleeMeta.op.service,
          operation: callRaw,
          location: { file: trFile, line: trLine },
          peer_location: peerLocation,
          expected: "Closed non-optional @bloodworker.returns outcome=\"...\" or schema=\"outcome:enum(...)\" on every 2xx/4xx branch",
          observed:
            invalidReasons.length > 0
              ? invalidReasons.join("; ")
              : "Zero closed outcome discriminants declared on callee route",
          repair: `Declare closed outcome discriminants (e.g. @bloodworker.returns status=200 outcome="ok" schema="outcome:enum(ok)") on '${callRaw}'.`,
          owner: "design",
          retryable: false,
        });
      }

      const handledLabels = Object.keys(tr.outcomes || {}).sort(cmpStr);
      const expectedAll = [...new Set([...declaredOutcomes, "unknown"])].sort(cmpStr);

      if (!handledLabels.includes("unknown")) {
        pushDiag({
          code: "BW_FABRIC_OUTCOME_MISSING",
          rule_id: findWorkflowRuleId(wf.id, "response_backed_by_commit"),
          service: wf.service || null,
          operation: callRaw,
          location: { file: trFile, line: trLine },
          peer_location: peerLocation,
          expected: expectedAll,
          observed: handledLabels,
          repair: `Handle an unknown '${callRaw}' result by transitioning to reconciliation and querying authoritative state.`,
          owner: "design",
          retryable: false,
        });
      }

      if (declaredOutcomes.length > 0) {
        const missingBusiness = declaredOutcomes.filter((o) => !handledLabels.includes(o));
        const extraUndeclared = handledLabels.filter((h) => h !== "unknown" && !declaredOutcomes.includes(h));
        if (missingBusiness.length > 0 || extraUndeclared.length > 0) {
          pushDiag({
            code: "BW_FABRIC_OUTCOME_NARROWED",
            rule_id: findWorkflowRuleId(wf.id, "response_backed_by_commit"),
            service: wf.service || null,
            operation: callRaw,
            location: { file: trFile, line: trLine },
            peer_location: peerLocation,
            expected: expectedAll,
            observed: handledLabels,
            repair:
              missingBusiness.length > 0
                ? `Handle all declared '${callRaw}' outcomes (${missingBusiness.join(", ")}) in transition '${tr.id}'.`
                : `Remove undeclared outcome(s) (${extraUndeclared.join(", ")}) from transition '${tr.id}' or declare them on '${callRaw}'.`,
            owner: "design",
            retryable: false,
          });
        }
      }

      /** @type {Record<string, string>} */
      const sortedOutcomesObj = {};
      for (const k of Object.keys(tr.outcomes || {}).sort(cmpStr)) {
        sortedOutcomesObj[k] = tr.outcomes[k];
      }

      normalizedTransitions.push({
        id: tr.id,
        from: tr.from,
        call: callRaw,
        kind: calleeMeta.op.tier === "read_only" ? "lookup" : "mutating",
        outcomes: sortedOutcomesObj,
      });
    }

    // 4. Reachability, dead-end recovery, and pure-ok unbounded cycle checks (§3.1.3)
    const reachable = new Set();
    if (wf.initial) {
      const queue = [wf.initial];
      while (queue.length > 0) {
        const cur = /** @type {string} */ (queue.shift());
        if (reachable.has(cur)) continue;
        reachable.add(cur);
        for (const tr of transitions) {
          if (tr.from !== cur) continue;
          for (const nxt of Object.values(tr.outcomes || {})) {
            if (typeof nxt === "string" && !reachable.has(nxt)) {
              queue.push(nxt);
            }
          }
        }
      }
    }

    // Check unreachable transition source states and unreachable declared terminal states
    const reportedUnreachable = new Set();
    for (const tr of transitions) {
      if (tr.from && !reachable.has(tr.from) && !reportedUnreachable.has(tr.from)) {
        reportedUnreachable.add(tr.from);
        pushDiag({
          code: "BW_WORKFLOW_STATE_UNREACHABLE",
          rule_id: findWorkflowRuleId(wf.id),
          service: wf.service || null,
          operation: tr.call || null,
          location: { file: tr.file || wfFile, line: tr.lineNo || wfLine },
          expected: `State '${tr.from}' reachable from initial state '${wf.initial}'`,
          observed: `Unreachable state '${tr.from}'`,
          repair: `Connect '${tr.from}' from an upstream transition outcome or remove dead transition '${tr.id}'.`,
          owner: "design",
          retryable: false,
        });
      }
    }
    for (const termState of wf.terminal || []) {
      if (!reachable.has(termState) && !reportedUnreachable.has(termState)) {
        reportedUnreachable.add(termState);
        pushDiag({
          code: "BW_WORKFLOW_STATE_UNREACHABLE",
          rule_id: findWorkflowRuleId(wf.id),
          service: wf.service || null,
          location: { file: wfFile, line: wfLine },
          expected: `Declared terminal state '${termState}' reachable from '${wf.initial}'`,
          observed: `Unreachable terminal state '${termState}'`,
          repair: `Route at least one transition outcome to '${termState}' or remove unused terminal state '${termState}'.`,
          owner: "design",
          retryable: false,
        });
      }
    }

    // Check dead-end non-terminal states (reachable states with no outgoing transition that are neither terminal nor wf.recovery)
    const statesWithOutgoing = new Set(transitions.map((/** @type {any} */ t) => t.from));
    for (const st of [...reachable].sort(cmpStr)) {
      if (st === wf.initial && transitions.length === 0) continue;
      if (terminalSet.has(st) || st === wf.recovery) continue;
      if (!statesWithOutgoing.has(st)) {
        pushDiag({
          code: "BW_WORKFLOW_RECOVERY_UNRESOLVED",
          rule_id: findWorkflowRuleId(wf.id, "exhausted_uncertain_reaches_review"),
          service: wf.service || null,
          location: { file: wfFile, line: wfLine },
          expected: `Non-terminal state '${st}' to transition toward a terminal state or recovery='${wf.recovery}'`,
          observed: `Dead-end non-terminal state '${st}' with zero outgoing transitions`,
          repair: `Add a reconciliation/recovery transition from '${st}' or route directly to recovery="${wf.recovery}".`,
          owner: "design",
          retryable: false,
        });
      }
    }

    // Check pure-"ok" cycle (unbounded primary progress loop that cycles even when every operation succeeds)
    const okOnlyCycle = findStateCycle(transitions, (label) => label === "ok");
    if (okOnlyCycle) {
      pushDiag({
        code: "BW_WORKFLOW_UNBOUNDED_RETRY",
        rule_id: findWorkflowRuleId(wf.id),
        service: wf.service || null,
        location: { file: wfFile, line: wfLine },
        expected: "Acyclic primary 'ok' progression toward terminal states (cycles permitted only on bounded retry/reconciliation)",
        observed: okOnlyCycle.join(" -> "),
        repair: `Break the primary 'ok' cycle (${okOnlyCycle.join(" -> ")}) so successful operations advance monotonically to a terminal state.`,
        owner: "design",
        retryable: false,
      });
    }

    compiledWorkflows.push({
      id: wf.id,
      service: wf.service,
      initial: wf.initial,
      key: [...(wf.key || [])],
      terminal: [...(wf.terminal || [])],
      recovery: wf.recovery,
      max_mutating_attempts: mutBudget.valid ? mutBudget.value : 3,
      max_lookup_attempts: lookBudget.valid ? lookBudget.value : 2,
      transitions: canonicalOrderTransitions(wf.initial, normalizedTransitions),
    });
  }

  compiledWorkflows.sort((a, b) => cmpStr(a.id, b.id));

  // Service dependency DAG cycle check (separate from bounded workflow state retry cycles!)
  /** @type {Array<{ caller: string, callee: string }>} */
  const serviceDepPairs = [];
  for (const edge of parsedFabric.edges) {
    serviceDepPairs.push({ caller: edge.from, callee: edge.to });
  }
  for (const ev of parsedFabric.events) {
    for (const consumer of ev.consumers) {
      serviceDepPairs.push({ caller: ev.producer, callee: consumer });
    }
  }
  for (const [svcName, entry] of parsedServices.entries()) {
    for (const dep of entry.spec.serviceDeps || []) {
      serviceDepPairs.push({ caller: svcName, callee: dep.service });
    }
  }
  for (const pair of workflowServiceDeps) {
    serviceDepPairs.push(pair);
  }

  const allDeclaredServiceNames = parsedFabric.services.map((s) => s.name).sort(cmpStr);
  const dagResult = computeServiceDagOrder(allDeclaredServiceNames, serviceDepPairs);
  if (!dagResult.ok) {
    pushDiag({
      code: "BW_FABRIC_SERVICE_DAG_CYCLE",
      location: { file: input.fabricDisplayFile, line: parsedFabric.header.lineNo || 1 },
      expected: "Acyclic service dependency DAG (callees deployable before callers)",
      observed: (dagResult.cyclePath || []).join(" -> "),
      repair: `Break the cross-service dependency cycle (${(dagResult.cyclePath || []).join(" -> ")}) so caller/callee promotion order is a DAG.`,
      owner: "design",
      retryable: false,
    });
  }

  // Effect classification across all operations, services, and workflows (§3.1.5 & §3.2)
  /** @type {Map<string, Record<string, any>>} */
  const effectsById = new Map();
  /**
   * @param {string} kind
   * @param {string} service
   * @param {string} subject
   * @param {string | null} operation
   * @param {string | null} workflowId
   */
  const addEffect = (kind, service, subject, operation = null, workflowId = null) => {
    const id = `effect:${kind}:${subject}`;
    if (effectsById.has(id)) return;
    effectsById.set(id, {
      id,
      kind,
      service,
      subject,
      operation,
      workflow_id: workflowId,
      recognized: !kind.startsWith("unrecognized:"),
    });
  };

  const opsTargetedByWorkflow = new Set();
  for (const wf of compiledWorkflows) {
    if (wf.transitions.length > 0) {
      addEffect("state_transition", wf.service, wf.id, null, wf.id);
    }
    if ((wf.key || []).includes(parsedFabric.header.tenantKey)) {
      addEffect("tenant_scoped", wf.service, wf.id, null, wf.id);
    }
    for (const tr of wf.transitions) {
      opsTargetedByWorkflow.add(tr.call);
      if (tr.kind === "mutating") {
        addEffect("external_mutation", wf.service, `${wf.id}.${tr.id}`, tr.call, wf.id);
        addEffect("mutating_with_retries", tr.call.split(".")[0], tr.call, tr.call, wf.id);
      }
    }
  }

  for (const op of operations) {
    if (op.tier === "read_only") {
      addEffect("read_only_or_simulate", op.service, op.id, op.id, null);
    } else {
      if (op.idempotent || opsTargetedByWorkflow.has(op.id)) {
        addEffect("mutating_with_retries", op.service, op.id, op.id, null);
      }
      if (op.mutation || (op.needs || []).includes("cf.State")) {
        addEffect("state_transition", op.service, op.id, op.id, null);
      }
      if (
        (op.needs || []).some(
          (/** @type {string} */ n) =>
            n.startsWith("service.") ||
            n.startsWith("ext.") ||
            n === "cf.Queue" ||
            n === "cf.Email" ||
            n === "cf.R2" ||
            n === "cf.Workflow"
        )
      ) {
        addEffect("external_mutation", op.service, op.id, op.id, null);
      }
    }
    if (op.tenant_bound) {
      addEffect("tenant_scoped", op.service, op.id, op.id, null);
    }
    for (const need of op.needs || []) {
      if (!RECOGNIZED_STD_CAPS.has(need) && !need.startsWith("service.")) {
        addEffect(`unrecognized:${need}`, op.service, op.id, op.id, null);
      }
    }
  }

  for (const svcName of sortedServiceNames) {
    const entry = /** @type {{ spec: any, displayFile: string, ref: any }} */ (parsedServices.get(svcName));
    const { spec } = entry;
    for (const qc of spec.queueConsumers || []) {
      addEffect("queue_consumer", svcName, `${svcName}:queue:${qc.queue}`, null, null);
    }
    if ((spec.upcasts || []).length > 0 || (spec.tables || []).some((/** @type {any} */ t) => Boolean(t.deprecated))) {
      addEffect("schema_change", svcName, `${svcName}:schema`, null, null);
    }
  }
  for (const edge of parsedFabric.edges) {
    if (edge.via === "queue") {
      addEffect("queue_consumer", edge.to, `${edge.to}:queue:${edge.binding}`, null, null);
    }
  }

  const effects = [...effectsById.values()].sort((a, b) => cmpStr(a.id, b.id));

  // Canonical services, edges, events lists (zero file/line spans in hashed enumerable graph!)
  const canonicalServices = [...parsedFabric.services]
    .sort((a, b) => cmpStr(a.name, b.name))
    .map((svcRef) => {
      const loaded = parsedServices.get(svcRef.name);
      const spec = loaded?.spec;
      return {
        name: svcRef.name,
        path: svcRef.canonicalPath,
        version: spec?.version || parsedFabric.header.version,
        profile: spec?.profile && spec.profile !== "legacy" ? spec.profile : effectiveProfile,
        auth: spec?.auth ?? null,
        shard_key: spec?.shardKey ?? null,
        public_prefix: svcRef.publicPrefix ?? null,
        tables: [...(spec?.tables || [])]
          .sort((a, b) => cmpStr(a.name, b.name))
          .map((t) => ({
            name: t.name,
            scope: t.scope,
            owner: t.owner,
            shard_key: t.shardKey ?? null,
            columns: (t.columns || []).map((/** @type {any} */ c) => ({ name: c.name, type: c.type })),
            unique: (t.unique || []).map((/** @type {string[]} */ u) => [...u]),
            deprecated: t.deprecated ?? null,
          })),
        bindings: [...(spec?.bindings || [])]
          .sort((a, b) => cmpStr(a.name, b.name))
          .map((b) => ({ kind: b.kind, name: b.name })),
        queue_consumers: [...(spec?.queueConsumers || [])]
          .sort((a, b) => cmpStr(a.queue, b.queue))
          .map((q) => ({
            queue: q.queue,
            max_batch_size: q.maxBatchSize,
            max_retries: q.maxRetries,
            dlq: q.dlq ?? null,
          })),
      };
    });

  const canonicalEdges = [...parsedFabric.edges]
    .map((e) => ({
      id: `edge:${e.from}->${e.to}:${e.via}:${e.binding}${e.route ? `:${e.route}` : ""}`,
      from: e.from,
      to: e.to,
      via: e.via,
      binding: e.binding,
      route: e.route,
      event: e.event,
      scopes: [...e.scopes].sort(cmpStr),
      max_hops: e.maxHops,
      cost: e.cost,
    }))
    .sort((a, b) => cmpStr(a.id, b.id));

  const canonicalEvents = [...parsedFabric.events]
    .sort((a, b) => cmpStr(a.name, b.name))
    .map((ev) => ({
      name: ev.name,
      producer: ev.producer,
      consumers: [...ev.consumers].sort(cmpStr),
      payload_fields: [...ev.payloadFields].sort((a, b) => cmpStr(a.name, b.name)),
    }));

  /** @type {Record<string, any>} */
  const graph = {
    schema_version: BW22_SCHEMA_VERSION,
    kind: "FabricGraph",
    graph_id: parsedFabric.header.name,
    graph_digest: "",
    fabric: {
      name: parsedFabric.header.name,
      version: parsedFabric.header.version,
      profile: effectiveProfile,
      tenant_key: parsedFabric.header.tenantKey,
      domain: parsedFabric.header.domain,
      auth_jwks: parsedFabric.header.authJwks,
    },
    services: canonicalServices,
    edges: canonicalEdges,
    events: canonicalEvents,
    operations,
    workflows: compiledWorkflows,
    effects,
    authored_obligations: authoredObligations,
    deploy_order: dagResult.ok ? dagResult.order : [],
  };

  graph.graph_digest = computeContractDigest(graph);

  const spans = {
    fabric: { file: input.fabricDisplayFile, line: parsedFabric.header.lineNo || 1 },
    services: serviceSpans,
    edges: edgeSpans,
    operations: operationSpans,
    workflows: workflowSpans,
    transitions: transitionSpans,
  };

  // Attach non-enumerable `spans` so `graph.spans` preserves all source spans while
  // `computeContractDigest(graph)` remains 100% invariant to comments, blank lines, and paths!
  Object.defineProperty(graph, "spans", {
    value: spans,
    enumerable: false,
    configurable: true,
    writable: false,
  });

  const diagnostics = sortBw22Diagnostics(rawDiagnostics);
  if (diagnostics.length === 0) {
    validateFabricGraph(graph);
  }

  /** @type {string[]} */
  const blockers = [];
  for (const d of diagnostics) {
    if (!blockers.includes(d.code)) blockers.push(d.code);
  }

  return {
    ok: diagnostics.length === 0,
    graph,
    spans,
    diagnostics,
    blockers,
  };
}

/**
 * @param {string | undefined} auth
 * @returns {number}
 */
function authRank(auth) {
  if (auth === "hmac") return 3;
  if (auth === "required") return 2;
  if (auth === "optional") return 1;
  return 0; // "public" or unset
}

/**
 * @param {string | undefined} tier
 * @returns {number}
 */
function tierRank(tier) {
  if (tier === "requires_approval") return 2;
  if (tier === "mutating") return 1;
  return 0; // "read_only"
}

/**
 * Checks whether `senderOp` request fields are valid inputs to `receiverOp` request fields.
 * (`senderOp` represents the schema the caller conforms to; `receiverOp` is the callee executing the request.)
 *
 * @param {Array<Record<string, any>>} senderFields
 * @param {Array<Record<string, any>>} receiverFields
 * @returns {string[]}
 */
function findRequestSchemaIncompatibilities(senderFields, receiverFields) {
  /** @type {string[]} */
  const issues = [];
  const senderByName = new Map((senderFields || []).map((f) => [f.field, f]));

  for (const recv of receiverFields || []) {
    const sent = senderByName.get(recv.field);
    if (!sent) {
      if (!recv.optional) {
        issues.push(`callee requires request field '${recv.field}' (${recv.kind}) omitted by caller version`);
      }
      continue;
    }
    if (!recv.optional && sent.optional) {
      issues.push(`callee requires request field '${recv.field}' which is optional in caller version`);
    }
    if (sent.kind !== recv.kind) {
      issues.push(`request field '${recv.field}' type mismatch (caller=${sent.kind}, callee=${recv.kind})`);
      continue;
    }
    if (typeof recv.min === "number" && typeof sent.min === "number" && sent.min < recv.min) {
      issues.push(`request field '${recv.field}' min bound (${sent.min}) can violate callee min (${recv.min})`);
    }
    if (typeof recv.max === "number" && typeof sent.max === "number" && sent.max > recv.max) {
      issues.push(`request field '${recv.field}' max bound (${sent.max}) can exceed callee max (${recv.max})`);
    }
    if (Array.isArray(recv.values) && Array.isArray(sent.values)) {
      const recvSet = new Set(recv.values);
      const extraVals = sent.values.filter((/** @type {string} */ v) => !recvSet.has(v));
      if (extraVals.length > 0) {
        issues.push(`request field '${recv.field}' enum allows [${extraVals.join(", ")}] rejected by callee`);
      }
    }
  }

  return issues;
}

/**
 * Checks status/discriminant compatibility between `producerOp` (callee sending response)
 * and `consumerOp` (caller's compile-time view of that callee operation).
 *
 * @param {Record<string, any>} producerOp
 * @param {Record<string, any>} consumerOp
 * @returns {string[]}
 */
function findResponseVariantIncompatibilities(producerOp, consumerOp) {
  /** @type {string[]} */
  const issues = [];
  const prodVars = Array.isArray(producerOp.response_variants) ? producerOp.response_variants : [];
  const consVars = Array.isArray(consumerOp.response_variants) ? consumerOp.response_variants : [];
  if (prodVars.length === 0 || consVars.length === 0) return issues;

  /** @type {Map<string, Set<number>>} */
  const consStatusClassesByOutcome = new Map();
  /** @type {Map<string, Map<string, any>>} */
  const consReqFieldsByOutcome = new Map();

  for (const cv of consVars) {
    const outs = Array.isArray(cv.outcomes) && cv.outcomes.length > 0 ? cv.outcomes : cv.outcome ? [cv.outcome] : [];
    const statusClass = Math.floor((cv.status || 200) / 100);
    for (const o of outs) {
      if (!consStatusClassesByOutcome.has(o)) consStatusClassesByOutcome.set(o, new Set());
      consStatusClassesByOutcome.get(o)?.add(statusClass);
      if (!consReqFieldsByOutcome.has(o)) consReqFieldsByOutcome.set(o, new Map());
      for (const f of cv.fields || []) {
        if (!f.optional) consReqFieldsByOutcome.get(o)?.set(f.field, f);
      }
    }
  }

  for (const pv of prodVars) {
    const outs = Array.isArray(pv.outcomes) && pv.outcomes.length > 0 ? pv.outcomes : pv.outcome ? [pv.outcome] : [];
    const prodClass = Math.floor((pv.status || 200) / 100);
    const prodFieldMap = new Map((pv.fields || []).map((/** @type {any} */ f) => [f.field, f]));

    for (const o of outs) {
      const allowedClasses = consStatusClassesByOutcome.get(o);
      if (allowedClasses && !allowedClasses.has(prodClass)) {
        issues.push(
          `outcome '${o}' changed HTTP status class (${pv.status} vs expected ${[...allowedClasses].map((c) => `${c}xx`).join("/")})`
        );
      }
      const reqFields = consReqFieldsByOutcome.get(o);
      if (reqFields) {
        for (const [fName, cField] of reqFields.entries()) {
          const pField = prodFieldMap.get(fName);
          if (!pField || pField.optional) {
            issues.push(`response for outcome '${o}' omits or makes optional required field '${fName}'`);
          } else if (pField.kind !== cField.kind) {
            issues.push(`response field '${fName}' for outcome '${o}' changed type (${pField.kind} vs ${cField.kind})`);
          }
        }
      }
    }
  }

  return issues;
}

/**
 * Checks sequential multi-service rollout compatibility (`BW-022` §4 & `T11`) across BOTH
 * mixed-version coexistence directions:
 *   1. `old_caller_new_callee` (old caller workflows/edges calling new callee operations)
 *   2. `new_caller_old_callee` (new caller workflows/edges calling old callee operations)
 *
 * Emits `BW_ROLLOUT_INCOMPATIBLE_PAIR` and `requiresMaintenanceFence: true` on any
 * incompatible coexisting pair, while passing expand-and-contract bridge revisions.
 *
 * @param {Record<string, any>} oldGraph
 * @param {Record<string, any>} newGraph
 * @param {{ locationFile?: string }} [opts]
 */
export function checkRolloutCompatibility(oldGraph, newGraph, opts = {}) {
  if (
    oldGraph &&
    typeof oldGraph === "object" &&
    !Array.isArray(oldGraph.workflows) &&
    oldGraph.kind !== "FabricGraph" &&
    (oldGraph.oldGraph || oldGraph.newGraph)
  ) {
    const bag = oldGraph;
    return checkRolloutCompatibility(bag.oldGraph, bag.newGraph, { ...bag, ...opts });
  }
  if (!oldGraph || typeof oldGraph !== "object" || !newGraph || typeof newGraph !== "object") {
    throw new Error("checkRolloutCompatibility requires both oldGraph and newGraph objects");
  }
  const defaultFile = opts.locationFile || oldGraph.spans?.fabric?.file || newGraph.spans?.fabric?.file || "fabric.blood";

  /** @param {Record<string, any>} g */
  const indexOps = (g) => {
    /** @type {Map<string, Record<string, any>>} */
    const map = new Map();
    for (const op of g.operations || []) {
      const key = op.id || `${op.service}.${op.route_id}`;
      map.set(key, op);
    }
    return map;
  };

  /**
   * @param {Record<string, any>} g
   * @param {string} from
   * @param {string} to
   */
  const getRpcEdges = (g, from, to) =>
    (g.edges || []).filter((/** @type {any} */ e) => e.from === from && e.to === to && e.via === "rpc");

  const oldOps = indexOps(oldGraph);
  const newOps = indexOps(newGraph);

  /** @type {Array<Record<string, any>>} */
  const checkedPairs = [];
  /** @type {Array<Record<string, any>>} */
  const incompatiblePairs = [];
  /** @type {Array<Record<string, any>>} */
  const rawDiagnostics = [];

  /**
   * Evaluates one `(callerGraph, calleeGraph, direction)` coexistence slice.
   * @param {Record<string, any>} callerGraph
   * @param {Map<string, Record<string, any>>} callerSideOpIndex
   * @param {Record<string, any>} calleeGraph
   * @param {Map<string, Record<string, any>>} calleeSideOpIndex
   * @param {"old_caller_new_callee" | "new_caller_old_callee"} direction
   */
  const evaluateDirection = (callerGraph, callerSideOpIndex, calleeGraph, calleeSideOpIndex, direction) => {
    for (const wf of callerGraph.workflows || []) {
      const callerSvc = wf.service;
      for (const tr of wf.transitions || []) {
        const call = String(tr.call || "");
        const dot = call.indexOf(".");
        if (dot <= 0) continue;
        const calleeSvc = call.slice(0, dot);
        if (calleeSvc === callerSvc) continue; // Same-service atomic deploy unit

        const callerExpectsOp = callerSideOpIndex.get(call);
        const liveCalleeOp = calleeSideOpIndex.get(call);
        /** @type {string[]} */
        const reasons = [];

        const trSpan =
          callerGraph.spans?.transitions?.[`${wf.id}.${tr.id}`] ||
          callerGraph.spans?.workflows?.[wf.id] || { file: defaultFile, line: 1 };
        const peerSpan =
          calleeGraph.spans?.operations?.[call] ||
          calleeGraph.spans?.services?.[calleeSvc] ||
          undefined;

        if (!liveCalleeOp) {
          reasons.push(
            direction === "old_caller_new_callee"
              ? `new callee '${calleeSvc}' removed operation '${call}' still called by old '${callerSvc}'`
              : `new caller '${callerSvc}' calls '${call}' which does not yet exist on old callee '${calleeSvc}'`
          );
        } else {
          if (
            callerExpectsOp &&
            callerExpectsOp.method &&
            liveCalleeOp.method &&
            (callerExpectsOp.method !== liveCalleeOp.method || callerExpectsOp.pattern !== liveCalleeOp.pattern)
          ) {
            reasons.push(
              `HTTP route signature changed from '${callerExpectsOp.method} ${callerExpectsOp.pattern}' to '${liveCalleeOp.method} ${liveCalleeOp.pattern}'`
            );
          }

          const handledSet = new Set(Object.keys(tr.outcomes || {}));
          const calleeOutcomes = Array.isArray(liveCalleeOp.outcomes) ? liveCalleeOp.outcomes : [];
          const calleeOutcomeSet = new Set(calleeOutcomes);

          // 1. Every outcome emitted by the live callee must be handled by the live caller transition
          const unhandledByCaller = calleeOutcomes.filter((/** @type {string} */ o) => !handledSet.has(o));
          if (unhandledByCaller.length > 0) {
            reasons.push(
              `callee '${call}' emits outcome(s) [${unhandledByCaller.join(", ")}] not handled by caller '${callerSvc}' transition '${tr.id}'`
            );
          }

          // 2. In new_caller_old_callee, check if new caller expects an outcome old callee never emits
          if (direction === "new_caller_old_callee") {
            const missingOnOldCallee = [...handledSet].filter((h) => h !== "unknown" && !calleeOutcomeSet.has(h));
            if (missingOnOldCallee.length > 0) {
              reasons.push(
                `new caller '${callerSvc}' transition '${tr.id}' expects outcome(s) [${missingOnOldCallee.join(", ")}] not emitted by old '${call}'`
              );
            }
          }

          // 3. Request schema, response discriminant, tier, auth, and scope checks
          if (callerExpectsOp) {
            const reqIssues = findRequestSchemaIncompatibilities(
              callerExpectsOp.request_fields || [],
              liveCalleeOp.request_fields || []
            );
            reasons.push(...reqIssues);

            const respIssues = findResponseVariantIncompatibilities(liveCalleeOp, callerExpectsOp);
            reasons.push(...respIssues);

            if (authRank(liveCalleeOp.auth) > authRank(callerExpectsOp.auth)) {
              reasons.push(
                `callee '${call}' requires stricter auth ('${liveCalleeOp.auth}') than caller version supplies ('${callerExpectsOp.auth || "public"}')`
              );
            }
            if (tierRank(liveCalleeOp.tier) > tierRank(callerExpectsOp.tier)) {
              reasons.push(
                `callee '${call}' escalated tier from '${callerExpectsOp.tier}' to '${liveCalleeOp.tier}'`
              );
            }
          }

          const callerEdges = getRpcEdges(callerGraph, callerSvc, calleeSvc);
          if (callerEdges.length > 0 && liveCalleeOp.tier && liveCalleeOp.tier !== "read_only") {
            const hasPerm = callerEdges.some((/** @type {any} */ e) => edgeScopesPermitTier(e.scopes || [], liveCalleeOp.tier));
            if (!hasPerm) {
              reasons.push(
                `caller '${callerSvc}' RPC edge scopes do not permit callee '${call}' tier '${liveCalleeOp.tier}'`
              );
            }
          }
        }

        const compatible = reasons.length === 0;
        checkedPairs.push({
          caller: callerSvc,
          callee: calleeSvc,
          direction,
          workflow_id: wf.id,
          transition_id: tr.id,
          operation: call,
          compatible,
        });

        if (!compatible) {
          const expectedSummary =
            direction === "old_caller_new_callee"
              ? `New callee '${calleeSvc}' backward-compatible with active old caller '${callerSvc}' on '${call}'`
              : `New caller '${callerSvc}' compatible with active old callee '${calleeSvc}' on '${call}'`;
          const observedSummary = `${direction} (${callerSvc} -> ${calleeSvc} :: ${call}): ${reasons.join("; ")}`;

          incompatiblePairs.push({
            caller: callerSvc,
            callee: calleeSvc,
            direction,
            workflow_id: wf.id,
            transition_id: tr.id,
            operation: call,
            reasons,
            expected: expectedSummary,
            observed: observedSummary,
          });

          rawDiagnostics.push(
            validateDiagnostic({
              code: "BW_ROLLOUT_INCOMPATIBLE_PAIR",
              service: callerSvc,
              operation: call,
              location: trSpan,
              ...(peerSpan ? { peer_location: peerSpan } : {}),
              expected: expectedSummary,
              observed: observedSummary,
              repair: `Deploy an expand-and-contract bridge supporting both '${callerSvc}' and '${calleeSvc}' versions during sequential promotion, or execute an authorized maintenance fence with verified ingress drain.`,
              owner: "release",
              retryable: false,
            })
          );
        }
      }
    }
  };

  evaluateDirection(oldGraph, oldOps, newGraph, newOps, "old_caller_new_callee");
  evaluateDirection(newGraph, newOps, oldGraph, oldOps, "new_caller_old_callee");

  const diagnostics = sortBw22Diagnostics(rawDiagnostics);
  return {
    ok: incompatiblePairs.length === 0,
    compatible: incompatiblePairs.length === 0,
    verdict: incompatiblePairs.length === 0 ? "pass" : "blocked",
    requiresMaintenanceFence: incompatiblePairs.length > 0,
    checkedPairs,
    incompatiblePairs,
    diagnostics,
    blockers: incompatiblePairs.length === 0 ? [] : ["BW_ROLLOUT_INCOMPATIBLE_PAIR"],
  };
}

/**
 * Converts compiled `graph.workflows` owned by `serviceName` into `PrintedWorkflowSpec[]`
 * matching `runtime/worker/service-do.ts`.
 *
 * @param {Record<string, any>} graph
 * @param {string} [serviceName]
 * @returns {Array<{
 *   id: string,
 *   service: string,
 *   initial: string,
 *   keyFields: string[],
 *   terminal: string[],
 *   recovery: string,
 *   maxMutatingAttempts: number,
 *   maxLookupAttempts: number,
 *   transitions: Array<{
 *     id: string,
 *     from: string,
 *     call: string,
 *     targetService: string,
 *     targetRouteId: string,
 *     binding?: string,
 *     method?: string,
 *     pathPattern?: string,
 *     kind: "mutating" | "lookup",
 *     outcomes: Record<string, string>
 *   }>
 * }>}
 */
export function toPrintedWorkflowSpecs(graph, serviceName) {
  if (!graph || typeof graph !== "object" || !Array.isArray(graph.workflows)) {
    return [];
  }
  /** @type {Map<string, Record<string, any>>} */
  const opByCall = new Map();
  for (const op of graph.operations || []) {
    if (op && typeof op.service === "string" && typeof op.route_id === "string") {
      opByCall.set(`${op.service}.${op.route_id}`, op);
    }
  }
  const rpcEdges = (graph.edges || []).filter((/** @type {any} */ e) => e && e.via === "rpc");

  return graph.workflows
    .filter((/** @type {any} */ wf) => !serviceName || wf.service === serviceName)
    .map((/** @type {any} */ wf) => {
      const transitions = (wf.transitions || []).map((/** @type {any} */ tr) => {
        const call = String(tr.call || "");
        const dot = call.indexOf(".");
        const targetService = dot > 0 ? call.slice(0, dot) : "";
        const targetRouteId = dot > 0 ? call.slice(dot + 1) : call;
        const op = opByCall.get(call);
        const matchedEdge = rpcEdges.find(
          (/** @type {any} */ e) =>
            e.from === wf.service &&
            e.to === targetService &&
            (!e.route || !op?.method || e.route === `${op.method} ${op.pattern}`)
        );
        const binding =
          matchedEdge?.binding || (targetService ? defaultRpcBindingName(targetService) : undefined);
        /** @type {"mutating" | "lookup"} */
        const kind = tr.kind === "lookup" || op?.tier === "read_only" ? "lookup" : "mutating";

        /** @type {{
         *   id: string,
         *   from: string,
         *   call: string,
         *   targetService: string,
         *   targetRouteId: string,
         *   binding?: string,
         *   method?: string,
         *   pathPattern?: string,
         *   kind: "mutating" | "lookup",
         *   outcomes: Record<string, string>
         * }} */
        const specTr = {
          id: tr.id,
          from: tr.from,
          call,
          targetService,
          targetRouteId,
          ...(binding ? { binding } : {}),
          ...(typeof op?.method === "string" ? { method: op.method } : {}),
          ...(typeof op?.pattern === "string" ? { pathPattern: op.pattern } : {}),
          kind,
          outcomes: { ...(tr.outcomes || {}) },
        };
        return specTr;
      });

      return {
        id: wf.id,
        service: wf.service,
        initial: wf.initial,
        keyFields: Array.isArray(wf.key) ? [...wf.key] : [],
        terminal: Array.isArray(wf.terminal) ? [...wf.terminal] : [],
        recovery: wf.recovery || "review",
        maxMutatingAttempts:
          typeof wf.max_mutating_attempts === "number" ? wf.max_mutating_attempts : 3,
        maxLookupAttempts:
          typeof wf.max_lookup_attempts === "number" ? wf.max_lookup_attempts : 2,
        transitions,
      };
    });
}
