import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseBloodSpec, resolveServiceEntry } from "../parser.mjs";
import { validateAgainstSchema } from "./validate-schema.mjs";

const SERVICE_NAME_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const VERSION_RE = /^[a-zA-Z0-9._+-]{1,32}$/;
const SQL_IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
const VALID_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const OBLIGATION_ID_RE = /^[a-zA-Z][a-zA-Z0-9_.:-]{1,127}$/;
const EVIDENCE_KIND_RE = /^[a-z][a-z0-9_.-]{0,63}$/;

const VOLATILE_DESIGN_REF_KEYS = new Set([
  "timestamp",
  "timestamps",
  "createdAt",
  "created_at",
  "updatedAt",
  "updated_at",
  "generatedAt",
  "generated_at",
  "absPath",
  "abs_path",
  "filePath",
  "file_path",
  "rootDir",
  "root_dir",
  "serviceDir",
  "service_dir",
  "cwd",
]);

export class DesignIrError extends Error {
  constructor(code, message, details = null) {
    super(`[${code}] ${message}`);
    this.name = "DesignIrError";
    this.code = code;
    this.details = details;
  }
}

function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic JSON stringifier:
 * - Object keys sorted lexicographically
 * - Preserves array order
 * - Omits undefined object properties (like JSON.stringify)
 * - No trailing whitespace
 */
export function canonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? "null" : canonicalJson(item)));
    return `[${items.join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort(cmpStr);
  const parts = [];
  for (const k of keys) {
    parts.push(`${JSON.stringify(k)}:${canonicalJson(value[k])}`);
  }
  return `{${parts.join(",")}}`;
}

export function sha256Hex(str) {
  return crypto.createHash("sha256").update(String(str), "utf8").digest("hex");
}

function stripVolatileFields(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stripVolatileFields);
  const out = {};
  for (const k of Object.keys(value).sort(cmpStr)) {
    if (VOLATILE_DESIGN_REF_KEYS.has(k)) continue;
    const v = value[k];
    if (v === undefined) continue;
    out[k] = stripVolatileFields(v);
  }
  return out;
}

function canonicalizeDesignRefPayload(rawData, defaultService = null) {
  const stripped = stripVolatileFields(rawData);
  if (stripped && typeof stripped === "object" && !Array.isArray(stripped) && Array.isArray(stripped.obligations)) {
    stripped.obligations = stripped.obligations
      .map((ob) => normalizeObligation(ob, defaultService))
      .sort((a, b) => cmpStr(a.id, b.id));
  }
  return stripped;
}

function parseSimpleAttrs(raw, filePath, lineNo) {
  const attrs = {};
  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && (raw[i] === " " || raw[i] === "\t")) i++;
    if (i >= n) break;
    const start = i;
    while (i < n && raw[i] !== "=" && raw[i] !== " " && raw[i] !== "\t") i++;
    const key = raw.slice(start, i);
    if (!key) break;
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
        throw new DesignIrError("FABRIC_PARSE_ERROR", `${filePath}:${lineNo}: Unterminated quoted value for '${key}'`);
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

function parseSagaEntriesMinimal(raw) {
  if (!raw || typeof raw !== "string") return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((entry) => {
      const idx = entry.indexOf(":");
      if (idx <= 0 || idx === entry.length - 1) {
        throw new DesignIrError("FABRIC_INVALID_SAGA", `Invalid saga entry '${entry}' (expected service:action)`);
      }
      return { service: entry.slice(0, idx).trim(), action: entry.slice(idx + 1).trim() };
    });
}

/**
 * Minimal standalone parser for `fabric.blood` so `ir.mjs` never circularly imports `cli/fabric.mjs`.
 */
function parseFabricMinimal(source, fabricFile, rootDir) {
  const lines = source.split(/\r?\n/);
  let header = null;
  const services = [];
  const edges = [];
  const events = [];
  const sagas = [];
  const workflows = [];
  const obligations = [];
  const designRefs = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const trimmed = lines[idx].trim();
    const dirMatch = /^\/\/\/?\s+@(?:bloodworker|bw)\./.exec(trimmed);
    if (!dirMatch) continue;
    const body = trimmed.slice(dirMatch[0].length).trim();
    const sp = body.search(/\s/);
    const directive = sp < 0 ? body : body.slice(0, sp);
    const rest = sp < 0 ? "" : body.slice(sp + 1).trim();
    const attrs = parseSimpleAttrs(rest, fabricFile, lineNo);

    if (directive === "fabric") {
      const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
      if (!name || !SERVICE_NAME_RE.test(name)) {
        throw new DesignIrError("FABRIC_INVALID_NAME", `Invalid @bloodworker.fabric name '${name}'`);
      }
      const version = typeof attrs.version === "string" && VERSION_RE.test(attrs.version.trim())
        ? attrs.version.trim()
        : "0.6.0";
      const profile = typeof attrs.profile === "string" ? attrs.profile.trim() : "legacy";
      if (!["legacy", "draft", "verified"].includes(profile)) {
        throw new DesignIrError("FABRIC_INVALID_PROFILE", `Invalid @bloodworker.fabric profile '${profile}'`);
      }
      const tenantKey = typeof attrs.tenant_key === "string" && SQL_IDENT_RE.test(attrs.tenant_key.trim())
        ? attrs.tenant_key.trim()
        : "tenant_id";
      const domain = typeof attrs.domain === "string" ? attrs.domain.trim().toLowerCase() : null;
      header = { name, version, profile, tenantKey, domain };
      continue;
    }

    if (directive === "service_ref") {
      const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
      const relPath = typeof attrs.path === "string" ? attrs.path.trim() : "";
      if (!name || !relPath) {
        throw new DesignIrError("FABRIC_INVALID_SERVICE", `Invalid @bloodworker.service_ref at line ${lineNo}`);
      }
      const absPath = path.resolve(rootDir, relPath);
      const relCheck = path.relative(rootDir, absPath);
      if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        throw new DesignIrError("FABRIC_PATH_TRAVERSAL", `@bloodworker.service_ref '${name}' escapes fabric root`);
      }
      const publicPrefix = typeof attrs.public_prefix === "string" ? attrs.public_prefix.trim() : null;
      services.push({ name, path: relPath, absPath, publicPrefix });
      continue;
    }

    if (directive === "edge") {
      const from = typeof attrs.from === "string" ? attrs.from.trim() : "";
      const to = typeof attrs.to === "string" ? attrs.to.trim() : "";
      const via = typeof attrs.via === "string" ? attrs.via.trim().toLowerCase() : "";
      if (!from || !to || (via !== "rpc" && via !== "queue")) {
        throw new DesignIrError("FABRIC_INVALID_EDGE", `Invalid @bloodworker.edge at line ${lineNo}`);
      }
      const route = typeof attrs.route === "string" ? attrs.route.trim() : null;
      if (route) {
        const rm = /^([A-Z]+)\s+(\/\S*)$/.exec(route);
        if (!rm || !VALID_METHODS.has(rm[1])) {
          throw new DesignIrError("FABRIC_INVALID_ROUTE", `Invalid @bloodworker.edge route '${route}'`);
        }
      }
      const event = typeof attrs.event === "string" ? attrs.event.trim() : null;
      const binding =
        typeof attrs.binding === "string"
          ? attrs.binding.trim()
          : via === "rpc"
            ? `${to.toUpperCase().replace(/-/g, "_")}_SVC`
            : `${to.toUpperCase().replace(/-/g, "_")}_EVENTS_Q`;
      const scopes =
        typeof attrs.scopes === "string"
          ? attrs.scopes.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
          : [];
      const maxHops = attrs.max_hops !== undefined ? Number.parseInt(String(attrs.max_hops), 10) : 4;
      edges.push({ from, to, via, route, event, binding, scopes, maxHops });
      continue;
    }

    if (directive === "event") {
      const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
      const producer = typeof attrs.producer === "string" ? attrs.producer.trim() : "";
      const consumers =
        typeof attrs.consumers === "string"
          ? [...new Set(attrs.consumers.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean))]
          : [];
      const payloadFields = [];
      if (typeof attrs.payload === "string" && attrs.payload.trim()) {
        for (const tok of attrs.payload.trim().split(/[\s,]+/).filter(Boolean)) {
          const ci = tok.indexOf(":");
          if (ci > 0 && ci < tok.length - 1) {
            payloadFields.push({ name: tok.slice(0, ci), type: tok.slice(ci + 1) });
          }
        }
      }
      events.push({ name, producer, consumers, payloadFields });
      continue;
    }

    if (directive === "saga") {
      const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
      const steps = parseSagaEntriesMinimal(attrs.steps);
      const compensations = parseSagaEntriesMinimal(attrs.compensate);
      sagas.push({ name, steps, compensations });
      continue;
    }

    if (directive === "obligation") {
      const requiredEvidence =
        typeof attrs.evidence === "string"
          ? attrs.evidence.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
      obligations.push({
        id: typeof attrs.id === "string" ? attrs.id.trim() : "",
        subject: typeof attrs.subject === "string" ? attrs.subject.trim() : "",
        oracle: typeof attrs.oracle === "string" ? attrs.oracle.trim() : "",
        requiredEvidence,
        scenarios:
          typeof attrs.scenarios === "string"
            ? attrs.scenarios.split(",").map((s) => s.trim()).filter(Boolean)
            : [],
        mustReject:
          typeof attrs.must_reject === "string"
            ? attrs.must_reject.split(",").map((s) => s.trim()).filter(Boolean)
            : [],
        bounds: typeof attrs.bounds === "string" && attrs.bounds.trim().startsWith("{") ? JSON.parse(attrs.bounds) : {},
        assumptions:
          typeof attrs.assumptions === "string"
            ? attrs.assumptions.split(/[;,]/).map((s) => s.trim()).filter(Boolean)
            : [],
        reviewPolicy: typeof attrs.review_policy === "string" ? attrs.review_policy.trim() : null,
        service: null,
        routeId: null,
      });
      continue;
    }

    if (directive === "workflow") {
      const wfId = typeof attrs.id === "string" ? attrs.id.trim() : "";
      const wfService = typeof attrs.service === "string" ? attrs.service.trim() : "";
      if (wfId) workflows.push({ id: wfId, service: wfService });
      continue;
    }

    if (directive === "design_ref") {
      const rawPath = typeof attrs.path === "string" ? attrs.path.trim() : "";
      if (!rawPath || path.isAbsolute(rawPath) || rawPath.includes("\\") || rawPath.split("/").some((s) => s === "..")) {
        throw new DesignIrError("DESIGN_REF_INVALID_PATH", `Invalid @bloodworker.design_ref path '${rawPath}'`);
      }
      const absRef = path.resolve(rootDir, rawPath);
      const relCheck = path.relative(rootDir, absRef);
      if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        throw new DesignIrError("DESIGN_REF_INVALID_PATH", `@bloodworker.design_ref '${rawPath}' escapes fabric root`);
      }
      designRefs.push(relCheck.split(path.sep).join("/"));
      continue;
    }
  }

  if (!header) {
    throw new DesignIrError("FABRIC_MISSING_HEADER", `Missing @bloodworker.fabric declaration in ${fabricFile}`);
  }
  return {
    ...header,
    services,
    edges,
    events,
    sagas,
    workflows,
    obligations,
    designRefs,
    rootDir,
  };
}

function resolveSafeDesignRef(baseDir, relPath) {
  if (
    typeof relPath !== "string" ||
    !relPath.trim() ||
    path.isAbsolute(relPath) ||
    relPath.includes("\\") ||
    relPath.split("/").some((seg) => seg === "..")
  ) {
    throw new DesignIrError(
      "DESIGN_REF_PATH_TRAVERSAL",
      `Referenced design file '${relPath}' must be a relative path inside the project root`
    );
  }
  const resolvedRoot = path.resolve(baseDir);
  const absPath = path.resolve(resolvedRoot, relPath);
  const relCheck = path.relative(resolvedRoot, absPath);
  if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
    throw new DesignIrError(
      "DESIGN_REF_PATH_TRAVERSAL",
      `Referenced design file '${relPath}' escapes root directory`
    );
  }
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    throw new DesignIrError(
      "DESIGN_REF_MISSING",
      `Referenced design file '${relCheck.split(path.sep).join("/")}' does not exist`
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(absPath, "utf8"));
  } catch (err) {
    throw new DesignIrError(
      "DESIGN_REF_INVALID_JSON",
      `Invalid JSON in design reference '${relCheck.split(path.sep).join("/")}': ${err.message}`
    );
  }
  return {
    normalizedRel: relCheck.split(path.sep).join("/"),
    data: parsed,
  };
}

function normalizeObligation(rawOb, defaultService = null) {
  if (!rawOb || typeof rawOb !== "object") {
    throw new DesignIrError("OBLIGATION_INVALID", "Obligation entry must be an object");
  }
  const id = typeof rawOb.id === "string" ? rawOb.id.trim() : "";
  if (!id || !OBLIGATION_ID_RE.test(id)) {
    throw new DesignIrError("OBLIGATION_INVALID_ID", `Invalid obligation id '${rawOb.id}'`);
  }
  const subject = typeof rawOb.subject === "string" ? rawOb.subject.trim() : "";
  if (!subject) {
    throw new DesignIrError("OBLIGATION_MISSING_SUBJECT", `Obligation '${id}' is missing subject`);
  }
  const oracle = typeof rawOb.oracle === "string" ? rawOb.oracle.trim() : "";
  if (!oracle) {
    throw new DesignIrError("OBLIGATION_MISSING_ORACLE", `Obligation '${id}' lacks an executable oracle binding`);
  }
  const rawEv = Array.isArray(rawOb.requiredEvidence)
    ? rawOb.requiredEvidence
    : typeof rawOb.requiredEvidence === "string"
      ? rawOb.requiredEvidence.split(",")
      : Array.isArray(rawOb.evidence)
        ? rawOb.evidence
        : typeof rawOb.evidence === "string"
          ? rawOb.evidence.split(",")
          : [];
  const requiredEvidence = [...new Set(rawEv.map((e) => String(e).trim()).filter(Boolean))].sort(cmpStr);
  if (requiredEvidence.length === 0) {
    throw new DesignIrError(
      "OBLIGATION_MISSING_EVIDENCE",
      `Obligation '${id}' lacks executable requiredEvidence binding`
    );
  }
  for (const ev of requiredEvidence) {
    if (!EVIDENCE_KIND_RE.test(ev)) {
      throw new DesignIrError("OBLIGATION_INVALID_EVIDENCE", `Invalid evidence kind '${ev}' on obligation '${id}'`);
    }
  }
  const scenarios = Array.isArray(rawOb.scenarios)
    ? [...new Set(rawOb.scenarios.map((s) => String(s).trim()).filter(Boolean))].sort(cmpStr)
    : [];
  const mustReject = Array.isArray(rawOb.mustReject)
    ? [...new Set(rawOb.mustReject.map((s) => String(s).trim()).filter(Boolean))].sort(cmpStr)
    : Array.isArray(rawOb.must_reject)
      ? [...new Set(rawOb.must_reject.map((s) => String(s).trim()).filter(Boolean))].sort(cmpStr)
      : [];
  const bounds =
    rawOb.bounds && typeof rawOb.bounds === "object" && !Array.isArray(rawOb.bounds)
      ? stripVolatileFields(rawOb.bounds)
      : {};
  const assumptions = Array.isArray(rawOb.assumptions)
    ? [...new Set(rawOb.assumptions.map((s) => String(s).trim()).filter(Boolean))].sort(cmpStr)
    : [];
  const reviewPolicy =
    typeof rawOb.reviewPolicy === "string" && rawOb.reviewPolicy.trim()
      ? rawOb.reviewPolicy.trim()
      : typeof rawOb.review_policy === "string" && rawOb.review_policy.trim()
        ? rawOb.review_policy.trim()
        : null;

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
    service: rawOb.service ?? defaultService ?? null,
    routeId: rawOb.routeId ?? null,
    status: rawOb.status || "declared",
  };
}

function normalizeRuleForIr(rule) {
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

function resolveProfile(profiles) {
  if (profiles.includes("verified")) return "verified";
  if (profiles.includes("draft")) return "draft";
  return "legacy";
}

function buildCapabilityId(service, kind, name, routeId = null) {
  return routeId ? `${service}:${routeId}:${kind}:${name}` : `${service}:${kind}:${name}`;
}

/**
 * Compiles a single-service directory/file or multi-service fabric into canonical Design IR v1
 * with deterministic SHA-256 `designDigest`.
 */
export function compileDesignIr(targetDir, opts = {}) {
  const resolvedTarget = targetDir ? path.resolve(targetDir) : null;

  let kind = "service";
  let fabricAst = opts.fabricAst || null;
  let rootDir = resolvedTarget;
  const serviceEntries = []; // { spec, baseDir, publicPrefix }

  if (!fabricAst && resolvedTarget) {
    if (!fs.existsSync(resolvedTarget)) {
      throw new DesignIrError("TARGET_NOT_FOUND", `Target does not exist: ${resolvedTarget}`);
    }
    const stat = fs.statSync(resolvedTarget);
    if (stat.isDirectory() && fs.existsSync(path.join(resolvedTarget, "fabric.blood"))) {
      kind = "fabric";
      const fabricFile = path.join(resolvedTarget, "fabric.blood");
      fabricAst = parseFabricMinimal(fs.readFileSync(fabricFile, "utf8"), fabricFile, resolvedTarget);
      rootDir = resolvedTarget;
    } else if (stat.isFile() && path.basename(resolvedTarget) === "fabric.blood") {
      kind = "fabric";
      rootDir = path.dirname(resolvedTarget);
      fabricAst = parseFabricMinimal(fs.readFileSync(resolvedTarget, "utf8"), resolvedTarget, rootDir);
    }
  } else if (fabricAst) {
    kind = "fabric";
    rootDir = fabricAst.rootDir || resolvedTarget;
  }

  if (kind === "fabric") {
    const providedSpecs = new Map();
    if (opts.serviceSpecs instanceof Map) {
      for (const [k, v] of opts.serviceSpecs.entries()) providedSpecs.set(k, v);
    } else if (Array.isArray(opts.serviceSpecs)) {
      for (const s of opts.serviceSpecs) providedSpecs.set(s.name, s);
    } else if (opts.serviceSpecs && typeof opts.serviceSpecs === "object") {
      for (const [k, v] of Object.entries(opts.serviceSpecs)) providedSpecs.set(k, v);
    }

    for (const ref of fabricAst.services || []) {
      let spec = providedSpecs.get(ref.name);
      const svcBaseDir = ref.absPath || (rootDir ? path.resolve(rootDir, ref.path) : null);
      if (!spec) {
        const entry = resolveServiceEntry(svcBaseDir);
        const src = fs.readFileSync(entry.serviceFile, "utf8");
        spec = parseBloodSpec(src, entry.serviceFile, entry.serviceDir);
      }
      serviceEntries.push({
        spec,
        baseDir: spec.serviceDir || svcBaseDir,
        publicPrefix: ref.publicPrefix || null,
      });
    }
  } else {
    let spec = null;
    if (Array.isArray(opts.serviceSpecs) && opts.serviceSpecs.length === 1) {
      spec = opts.serviceSpecs[0];
    } else if (opts.serviceSpec) {
      spec = opts.serviceSpec;
    } else {
      const entry = resolveServiceEntry(resolvedTarget);
      const src = fs.readFileSync(entry.serviceFile, "utf8");
      spec = parseBloodSpec(src, entry.serviceFile, entry.serviceDir);
      rootDir = entry.serviceDir;
    }
    serviceEntries.push({
      spec,
      baseDir: spec.serviceDir || rootDir,
      publicPrefix: null,
    });
  }

  const serviceDescriptors = [];
  const routes = [];
  const resources = [];
  const edges = [];
  const obligations = [];
  const capabilities = [];
  const designRefRecords = [];
  const seenObligationIds = new Set();
  const seenCapabilityIds = new Set();

  const addObligation = (ob) => {
    if (seenObligationIds.has(ob.id)) {
      throw new DesignIrError("DUPLICATE_OBLIGATION_ID", `Duplicate obligation id '${ob.id}' in Design IR`);
    }
    seenObligationIds.add(ob.id);
    obligations.push(ob);
  };

  const addCapability = (cap) => {
    if (seenCapabilityIds.has(cap.id)) return;
    seenCapabilityIds.add(cap.id);
    capabilities.push(cap);
  };

  // Load fabric-level designRefs and obligations if fabric
  if (kind === "fabric") {
    for (const refPath of fabricAst.designRefs || []) {
      const loaded = resolveSafeDesignRef(rootDir, refPath);
      const stripped = canonicalizeDesignRefPayload(loaded.data, null);
      designRefRecords.push({
        service: fabricAst.name,
        path: loaded.normalizedRel,
        digest: sha256Hex(canonicalJson(stripped)),
      });
      if (Array.isArray(loaded.data?.obligations)) {
        for (const rawOb of loaded.data.obligations) {
          addObligation(normalizeObligation(rawOb, null));
        }
      }
    }
    for (const ob of fabricAst.obligations || []) {
      addObligation(normalizeObligation(ob, null));
    }
  }

  for (const { spec, baseDir, publicPrefix } of serviceEntries) {
    const svcName = spec.name;
    const svcDesignRefs = [...(spec.designRefs || [])].sort(cmpStr);

    for (const refPath of svcDesignRefs) {
      const loaded = resolveSafeDesignRef(baseDir, refPath);
      const stripped = canonicalizeDesignRefPayload(loaded.data, svcName);
      designRefRecords.push({
        service: svcName,
        path: loaded.normalizedRel,
        digest: sha256Hex(canonicalJson(stripped)),
      });
      if (Array.isArray(loaded.data?.obligations)) {
        for (const rawOb of loaded.data.obligations) {
          addObligation(normalizeObligation(rawOb, svcName));
        }
      }
    }

    serviceDescriptors.push({
      id: `service:${svcName}`,
      name: svcName,
      version: spec.version,
      profile: spec.profile || "legacy",
      namespace: spec.namespace,
      auth: spec.auth || null,
      shardKey: spec.shardKey || null,
      publicPrefix: publicPrefix || null,
      middlewares: [...(spec.middlewares || [])].sort(cmpStr),
      designRefs: svcDesignRefs,
    });

    for (const r of spec.routes || []) {
      const routeCanonicalId = `${svcName}:${r.method}:${r.pattern}`;
      const sortedNeeds = [...(r.needs || [])].sort(cmpStr);
      const sortedExtracts = [...(r.extracts || [])]
        .map((e) => ({ kind: e.kind, name: e.name }))
        .sort((a, b) => cmpStr(`${a.kind}:${a.name}`, `${b.kind}:${b.name}`));
      const sortedValidates = [...(r.validates || [])]
        .map(normalizeRuleForIr)
        .sort((a, b) => cmpStr(a.field, b.field));
      const sortedReturns = [...(r.returns || [])]
        .map((ret) => ({
          status: ret.status,
          contentType: ret.contentType || "application/json",
          extra: ret.extra || ((spec.profile || "legacy") === "verified" ? "deny" : "allow"),
          description: ret.description ?? null,
          fields: [...(ret.fields || [])].map(normalizeRuleForIr).sort((a, b) => cmpStr(a.field, b.field)),
        }))
        .sort((a, b) => a.status - b.status);

      routes.push({
        id: routeCanonicalId,
        service: svcName,
        routeId: r.id,
        method: r.method,
        pattern: r.pattern,
        tier: r.tier,
        auth: r.auth,
        cost: r.cost,
        idempotent: Boolean(r.idempotent),
        sse: Boolean(r.sse),
        shardParam: r.shardParam || null,
        tenantRequired: Boolean(r.tenantRequired),
        verifyHmac: r.verifyHmac || null,
        needs: sortedNeeds,
        extracts: sortedExtracts,
        validates: sortedValidates,
        returns: sortedReturns,
        mutation: r.mutation
          ? {
              kind: r.mutation.kind,
              reversible: Boolean(r.mutation.reversible),
              maxStageTtlMs: r.mutation.maxStageTtlMs,
            }
          : null,
        cache: r.cache ? { ttl: r.cache.ttl, scope: r.cache.scope } : null,
        deprecated: r.deprecated ?? null,
        ungroundedOk: r.ungroundedOk ? { reason: r.ungroundedOk.reason } : null,
      });

      for (const eff of sortedNeeds) {
        const isServiceRpc = eff.startsWith("service.");
        const isExt = eff.startsWith("ext.");
        const capKind = isServiceRpc ? "service_rpc" : isExt ? "external" : "effect";
        addCapability({
          id: buildCapabilityId(svcName, capKind, eff, r.id),
          kind: capKind,
          name: eff,
          scope: "route",
          service: svcName,
          routeId: r.id,
          effect: eff,
          binding: null,
          attenuation: {
            scopes: [],
            tenantBound: Boolean(r.shardParam || r.tenantRequired || sortedNeeds.includes("cf.Tenant")),
            maxHops: 4,
          },
          required: true,
        });
      }
    }

    for (const t of spec.tables || []) {
      const sortedUnique = [...(t.unique || [])]
        .map((tuple) => [...tuple])
        .sort((a, b) => cmpStr(a.join(","), b.join(",")));
      resources.push({
        id: `${svcName}:table:${t.name}`,
        service: svcName,
        kind: "table",
        name: t.name,
        scope: t.scope,
        owner: t.owner || (t.scope === "shard" ? "tenant" : t.scope === "do" ? "service" : "global"),
        engine: t.engine || "sqlite",
        shardKey: t.shardKey || null,
        columns: (t.columns || []).map((c) => ({ name: c.name, type: c.type })),
        unique: sortedUnique,
        bindingKind: null,
        meta: {
          deprecated: t.deprecated ?? null,
          replication: t.replication ?? null,
        },
      });
    }

    for (const b of spec.bindings || []) {
      resources.push({
        id: `${svcName}:binding:${b.name}`,
        service: svcName,
        kind: "binding",
        name: b.name,
        scope: "service",
        owner: "service",
        engine: null,
        shardKey: null,
        columns: [],
        unique: [],
        bindingKind: b.kind,
        meta: {
          replication: b.replication ?? null,
        },
      });
      addCapability({
        id: buildCapabilityId(svcName, "binding", b.name),
        kind: "binding",
        name: b.name,
        scope: "service",
        service: svcName,
        routeId: null,
        effect: null,
        binding: b.name,
        required: true,
      });
    }

    for (const sec of spec.secretMeta || []) {
      resources.push({
        id: `${svcName}:secret:${sec.name}`,
        service: svcName,
        kind: "secret",
        name: sec.name,
        scope: "service",
        owner: "service",
        engine: null,
        shardKey: null,
        columns: [],
        unique: [],
        bindingKind: null,
        meta: {
          store: sec.store,
          storeId: sec.storeId ?? null,
        },
      });
      addCapability({
        id: buildCapabilityId(svcName, "secret", sec.name),
        kind: "secret",
        name: sec.name,
        scope: "service",
        service: svcName,
        routeId: null,
        effect: null,
        binding: sec.name,
        required: true,
      });
    }

    if (spec.stateConfig) {
      resources.push({
        id: `${svcName}:state:${spec.stateConfig.key}`,
        service: svcName,
        kind: "state",
        name: spec.stateConfig.key,
        scope: "shard",
        owner: "tenant",
        engine: spec.stateConfig.adapter,
        shardKey: spec.stateConfig.key,
        columns: [],
        unique: [],
        bindingKind: null,
        meta: { adapter: spec.stateConfig.adapter },
      });
    }

    if (spec.pubsubConfig) {
      resources.push({
        id: `${svcName}:pubsub:${spec.pubsubConfig.key}`,
        service: svcName,
        kind: "pubsub",
        name: spec.pubsubConfig.key,
        scope: "shard",
        owner: "tenant",
        engine: "do",
        shardKey: spec.pubsubConfig.key,
        columns: [],
        unique: [],
        bindingKind: null,
        meta: { resumable: Boolean(spec.pubsubConfig.resumable) },
      });
    }

    for (const qc of spec.queueConsumers || []) {
      resources.push({
        id: `${svcName}:queue_consumer:${qc.queue}`,
        service: svcName,
        kind: "queue_consumer",
        name: qc.queue,
        scope: "service",
        owner: "service",
        engine: null,
        shardKey: null,
        columns: [],
        unique: [],
        bindingKind: "queue",
        meta: {
          queueName: qc.queueName ?? null,
          maxBatchSize: qc.maxBatchSize,
          maxBatchTimeout: qc.maxBatchTimeout,
          maxRetries: qc.maxRetries,
          dlq: qc.dlq ?? null,
          handler: qc.handler ?? null,
        },
      });
    }

    for (const r2ev of spec.r2Events || []) {
      resources.push({
        id: `${svcName}:r2_event:${r2ev.bucket}:${r2ev.queue}`,
        service: svcName,
        kind: "r2_event",
        name: `${r2ev.bucket}:${r2ev.queue}`,
        scope: "service",
        owner: "service",
        engine: null,
        shardKey: null,
        columns: [],
        unique: [],
        bindingKind: "r2",
        meta: {
          bucket: r2ev.bucket,
          queue: r2ev.queue,
          prefix: r2ev.prefix || "",
          suffix: r2ev.suffix || "",
        },
      });
    }

    for (const d of spec.domains || []) {
      resources.push({
        id: `${svcName}:domain:${d.host}`,
        service: svcName,
        kind: "domain",
        name: d.host,
        scope: "global",
        owner: "global",
        engine: null,
        shardKey: null,
        columns: [],
        unique: [],
        bindingKind: null,
        meta: { zone: d.zone, saas: Boolean(d.saas) },
      });
    }

    for (const dep of spec.serviceDeps || []) {
      edges.push({
        id: `service_dep:${svcName}->${dep.service}:${dep.binding}`,
        kind: "service_dep",
        from: svcName,
        to: dep.service,
        via: "rpc",
        route: null,
        event: null,
        binding: dep.binding,
        scopes: [],
        maxHops: 4,
        consumers: [],
        payloadFields: [],
        steps: [],
        compensations: [],
      });
    }

    for (const ob of spec.obligations || []) {
      addObligation(normalizeObligation(ob, svcName));
    }
  }

  if (kind === "fabric") {
    for (const e of fabricAst.edges || []) {
      const qualifier = e.route || e.event || e.binding || "";
      edges.push({
        id: `${e.via}:${e.from}->${e.to}:${qualifier}`,
        kind: e.via,
        from: e.from,
        to: e.to,
        via: e.via,
        route: e.route || null,
        event: e.event || null,
        binding: e.binding || null,
        scopes: [...(e.scopes || [])].sort(cmpStr),
        maxHops: e.maxHops ?? 4,
        consumers: [],
        payloadFields: [],
        steps: [],
        compensations: [],
      });
      addCapability({
        id: buildCapabilityId(e.from, e.via === "rpc" ? "service_rpc" : "queue", `${e.to}:${e.binding || qualifier}`),
        kind: e.via === "rpc" ? "service_rpc" : "queue",
        name: e.to,
        scope: "edge",
        service: e.from,
        routeId: null,
        effect: e.via === "rpc" ? `service.${e.to}` : "cf.Queue",
        binding: e.binding || null,
        attenuation: {
          scopes: [...(e.scopes || [])].sort(cmpStr),
          tenantBound: Boolean(fabricAst.tenantKey),
          maxHops: e.maxHops ?? 4,
        },
        required: true,
      });
    }

    for (const ev of fabricAst.events || []) {
      edges.push({
        id: `event:${ev.name}`,
        kind: "event",
        from: ev.producer,
        to: null,
        via: "queue",
        route: null,
        event: ev.name,
        binding: null,
        scopes: [],
        maxHops: null,
        consumers: [...(ev.consumers || [])].sort(cmpStr),
        payloadFields: [...(ev.payloadFields || [])]
          .map((f) => ({ name: f.name, type: f.type }))
          .sort((a, b) => cmpStr(a.name, b.name)),
        steps: [],
        compensations: [],
      });
    }

    for (const saga of fabricAst.sagas || []) {
      edges.push({
        id: `saga:${saga.name}`,
        kind: "saga",
        from: null,
        to: null,
        via: null,
        route: null,
        event: null,
        binding: null,
        scopes: [],
        maxHops: null,
        consumers: [],
        payloadFields: [],
        // Preserve ordered transitions for sagas!
        steps: (saga.steps || []).map((s) => ({ service: s.service, action: s.action })),
        compensations: (saga.compensations || []).map((c) => ({ service: c.service, action: c.action })),
      });
    }
  }

  // Canonical sort of all unordered collections by stable id
  serviceDescriptors.sort((a, b) => cmpStr(a.id, b.id));
  designRefRecords.sort((a, b) => cmpStr(`${a.service}:${a.path}`, `${b.service}:${b.path}`));
  routes.sort((a, b) => cmpStr(a.id, b.id));
  resources.sort((a, b) => cmpStr(a.id, b.id));
  edges.sort((a, b) => cmpStr(a.id, b.id));
  obligations.sort((a, b) => cmpStr(a.id, b.id));
  capabilities.sort((a, b) => cmpStr(a.id, b.id));

  const projectName = kind === "fabric" ? fabricAst.name : serviceDescriptors[0].name;
  const projectVersion = kind === "fabric" ? fabricAst.version : serviceDescriptors[0].version;
  const effectiveProfile = resolveProfile([
    ...(kind === "fabric" && fabricAst.profile ? [fabricAst.profile] : []),
    ...serviceDescriptors.map((s) => s.profile),
  ]);
  const strictMode = Boolean(opts.strict || opts.verified || effectiveProfile === "verified");

  // Validate obligation subject references in verified/strict mode
  const knownSubjects = new Set([
    projectName,
    `project:${projectName}`,
    kind === "fabric" ? `fabric:${projectName}` : `service:${projectName}`,
  ]);
  for (const s of serviceDescriptors) {
    knownSubjects.add(s.id);
    knownSubjects.add(s.name);
    knownSubjects.add(`service:${s.name}`);
  }
  for (const r of routes) {
    knownSubjects.add(r.id);
    knownSubjects.add(r.routeId);
    knownSubjects.add(`route:${r.routeId}`);
    knownSubjects.add(`route:${r.service}:${r.routeId}`);
    knownSubjects.add(`route:${r.method} ${r.pattern}`);
    knownSubjects.add(`${r.method} ${r.pattern}`);
  }
  for (const res of resources) {
    knownSubjects.add(res.id);
    knownSubjects.add(`resource:${res.id}`);
    knownSubjects.add(`${res.kind}:${res.name}`);
    knownSubjects.add(`${res.kind}:${res.service}:${res.name}`);
  }
  for (const ed of edges) {
    knownSubjects.add(ed.id);
    knownSubjects.add(`edge:${ed.id}`);
    if (ed.from && ed.to) {
      knownSubjects.add(`edge:${ed.from}->${ed.to}`);
    }
    if (ed.kind === "event" && ed.event) {
      knownSubjects.add(`event:${ed.event}`);
    }
    if (ed.kind === "saga") {
      knownSubjects.add(ed.id); // saga:<name>
    }
  }
  if (kind === "fabric" && Array.isArray(fabricAst?.workflows)) {
    for (const wf of fabricAst.workflows) {
      if (wf?.id) {
        knownSubjects.add(wf.id);
        knownSubjects.add(`workflow:${wf.id}`);
      }
    }
  }

  for (const ob of obligations) {
    if (strictMode && !knownSubjects.has(ob.subject)) {
      throw new DesignIrError(
        "OBLIGATION_UNKNOWN_SUBJECT",
        `Obligation '${ob.id}' references unknown subject '${ob.subject}' in verified/strict mode`
      );
    }
  }

  const tenantKey =
    kind === "fabric"
      ? fabricAst.tenantKey || null
      : serviceDescriptors.find((s) => s.shardKey)?.shardKey || null;

  const domain =
    kind === "fabric"
      ? fabricAst.domain || null
      : serviceEntries[0]?.spec?.domain || null;

  const irCore = {
    schemaVersion: "1.0.0",
    project: {
      id: `${kind}:${projectName}`,
      name: projectName,
      version: projectVersion,
      kind,
      profile: effectiveProfile,
      tenantKey,
      domain,
      designRefs: designRefRecords,
      services: serviceDescriptors,
    },
    routes,
    resources,
    edges,
    obligations,
    capabilities,
    release: {
      profile: effectiveProfile,
      lockRequired: effectiveProfile === "verified",
      releaseAllowed: effectiveProfile !== "draft",
      strictReturns: effectiveProfile === "verified",
      designRefCount: designRefRecords.length,
    },
  };

  const designDigest = sha256Hex(canonicalJson(irCore));
  const designIr = {
    ...irCore,
    designDigest,
  };

  const validation = validateAgainstSchema("design-ir.v1.schema.json", designIr);
  if (!validation.ok) {
    throw new DesignIrError(
      "DESIGN_IR_SCHEMA_INVALID",
      `Compiled Design IR failed schema validation: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
      /** @type {any} */ (validation.errors)
    );
  }

  return designIr;
}
