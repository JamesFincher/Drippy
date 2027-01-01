/**
 * BloodWorker Phase 3 Whole-Project Multi-Microservice Management (`fabric.blood`):
 * - Blood 0.0.30 `fabric.blood` parser & multi-service workspace scaffolder
 * - Kahn's topological deploy ordering (callees FIRST) & cycle / event-storm detection
 * - Static cross-service contract drift, strict binding isolation, saga compensation
 *   liveness, and zero-hop Service Bindings / WorkerEntrypoint RPC verification
 * - Multi-service build, verify, deploy (env-isolated), preview (branch-isolated), and dev orchestration
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compileFabricGraph, toPrintedWorkflowSpecs } from "./bw22/compiler.mjs";
import { validateEvidence } from "./bw22/contracts.mjs";
import { buildBw22Envelope } from "./bw22/interfaces.mjs";
import { exploreWorkflowModel } from "./bw22/model.mjs";
import {
  buildAndSignReleaseManifest,
  createWranglerNoRebuildAdapter,
  promoteVerifiedRelease,
} from "./bw22/release.mjs";
import { compareAcceptedDesignBaseline, deriveObligationPlan } from "./bw22/rules.mjs";
import { runWorkflowMutationSuite } from "./bw22/runtime.mjs";
import { validateCapabilityRequirements } from "./capabilities/registry.mjs";
import { generateCloudflareConfigTs } from "./cloudflare-config.mjs";
import { generateWorkerTs } from "./codegen-worker.mjs";
import { compileDesignIr, sha256Hex as designSha256Hex } from "./design/ir.mjs";
import { verifyDesignLock } from "./design/lock.mjs";
import { resolveTrustDir } from "./evidence/signing.mjs";
import {
  beginVerificationRun,
  computeCandidateInventory,
  failVerificationRun,
  finalizeVerificationRun,
} from "./evidence/store.mjs";
import { buildService, verifyService } from "./index.mjs";
import { parseBloodSpec, resolveServiceEntry } from "./parser.mjs";
import { bootMesh } from "./scenarios/mesh-runner.mjs";
import { bundleWorkerDir } from "./scenarios/miniflare-loader.mjs";
import { verifyServiceSql } from "./sql-verify.mjs";
import { BLOODWORKER_VERSION } from "./version.mjs";

const SERVICE_NAME_RE = /^[a-z][a-z0-9-]{1,62}$/;
const VERSION_RE = /^[a-zA-Z0-9._+-]{1,32}$/;
const DOMAIN_RE = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;
const SQL_IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
const SAFE_RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function normalizeDeployEnv(raw, fallback = "prod") {
  const s = typeof raw === "string" && raw.trim() ? raw.trim().toLowerCase() : fallback;
  return s === "production" ? "prod" : s;
}
const BINDING_RE = /^[A-Z][A-Z0-9_]{1,62}$/;
const EVENT_NAME_RE = /^[a-z][a-z0-9._-]{1,127}$/;
const SAGA_NAME_RE = /^[a-z][a-z0-9_-]{1,62}$/;
const ACTION_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/;
const ENV_NAME_RE = /^[a-z][a-z0-9-]{0,31}$/;
const VALID_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);
const PRIVATE_STORAGE_KINDS = new Set(["d1", "kv", "r2", "hyperdrive", "vectorize"]);
const READ_ONLY_ACTION_RE = /^(get|read|list|check|verify|inspect|fetch|query|stream|lookup)(_|$)/i;
const PUBLIC_URL_RE = /^https?:\/\//i;
const FORBIDDEN_EDGE_VIA = new Set(["http", "https", "dns", "fetch", "public", "rest", "url"]);

export class FabricSpecError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {string | null} [filePath]
   * @param {number | null} [lineNo]
   */
  constructor(code, message, filePath = null, lineNo = null) {
    const loc = filePath ? (lineNo ? `${filePath}:${lineNo}: ` : `${filePath}: `) : "";
    super(`${loc}[${code}] ${message}`);
    this.name = "FabricSpecError";
    this.code = code;
    this.filePath = filePath;
    this.lineNo = lineNo ?? null;
  }
}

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
        throw new FabricSpecError("FABRIC_PARSE_ERROR", `Unterminated quoted value for '${key}'`, filePath, lineNo);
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

function normalizeRoutePattern(pattern, filePath, lineNo) {
  if (!pattern.startsWith("/") || pattern.includes("..") || pattern.includes("//")) {
    throw new FabricSpecError(
      "FABRIC_INVALID_ROUTE",
      `Invalid route pattern '${pattern}' (must start with '/' without '..' or '//')`,
      filePath,
      lineNo
    );
  }
  return pattern.length > 1 && pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
}

function parseEdgeRoute(rawRoute, filePath, lineNo) {
  const m = /^([A-Z]+)\s+(\S+)$/.exec(rawRoute.trim());
  if (!m) {
    throw new FabricSpecError(
      "FABRIC_INVALID_ROUTE",
      `Invalid @bloodworker.edge route '${rawRoute}' (expected 'METHOD /path')`,
      filePath,
      lineNo
    );
  }
  const method = m[1];
  const rawPath = m[2];
  if (PUBLIC_URL_RE.test(rawPath)) {
    throw new FabricSpecError(
      "FABRIC_PUBLIC_EDGE_FORBIDDEN",
      `Internal @bloodworker.edge route '${rawRoute}' must be a path, never a public HTTP/DNS URL`,
      filePath,
      lineNo
    );
  }
  if (!VALID_METHODS.has(method)) {
    throw new FabricSpecError("FABRIC_INVALID_ROUTE", `Unsupported HTTP method '${method}' in @bloodworker.edge`, filePath, lineNo);
  }
  return { method, pattern: normalizeRoutePattern(rawPath, filePath, lineNo) };
}

function parsePayloadFields(rawPayload, filePath, lineNo) {
  if (!rawPayload || !rawPayload.trim()) return [];
  const tokens = rawPayload.trim().split(/[\s,]+/).filter(Boolean);
  const fields = [];
  const seen = new Set();
  for (const tok of tokens) {
    const idx = tok.indexOf(":");
    if (idx <= 0 || idx === tok.length - 1) {
      throw new FabricSpecError(
        "FABRIC_INVALID_EVENT",
        `Invalid @bloodworker.event payload token '${tok}' (expected field:type)`,
        filePath,
        lineNo
      );
    }
    const name = tok.slice(0, idx);
    const type = tok.slice(idx + 1);
    if (!SQL_IDENT_RE.test(name)) {
      throw new FabricSpecError("FABRIC_INVALID_EVENT", `Invalid payload field name '${name}'`, filePath, lineNo);
    }
    if (seen.has(name)) {
      throw new FabricSpecError("FABRIC_INVALID_EVENT", `Duplicate payload field '${name}'`, filePath, lineNo);
    }
    seen.add(name);
    fields.push({ name, type });
  }
  return fields;
}

function parseSagaEntries(rawList, attrName, filePath, lineNo) {
  if (!rawList || !rawList.trim()) return [];
  const parts = rawList.split(",").map((s) => s.trim()).filter(Boolean);
  const entries = [];
  for (const raw of parts) {
    const colonIdx = raw.indexOf(":");
    if (colonIdx <= 0 || colonIdx === raw.length - 1) {
      throw new FabricSpecError(
        "FABRIC_INVALID_SAGA",
        `Invalid @bloodworker.saga ${attrName} entry '${raw}' (expected 'service:action')`,
        filePath,
        lineNo
      );
    }
    const service = raw.slice(0, colonIdx).trim();
    const action = raw.slice(colonIdx + 1).trim();
    if (!SERVICE_NAME_RE.test(service) || !ACTION_NAME_RE.test(action)) {
      throw new FabricSpecError(
        "FABRIC_INVALID_SAGA",
        `Invalid service or action in @bloodworker.saga ${attrName} entry '${raw}'`,
        filePath,
        lineNo
      );
    }
    entries.push({ service, action, raw: `${service}:${action}` });
  }
  return entries;
}

function defaultRpcBindingName(serviceName) {
  return `${serviceName.toUpperCase().replace(/-/g, "_")}_SVC`;
}

function defaultQueueBindingName(serviceName) {
  return `${serviceName.toUpperCase().replace(/-/g, "_")}_EVENTS_Q`;
}

export function resolveFabricEntry(targetArg = ".") {
  const resolved = path.resolve(targetArg);
  if (!fs.existsSync(resolved)) {
    throw new FabricSpecError("FABRIC_NOT_FOUND", `Fabric target does not exist: ${resolved}`, resolved);
  }
  const stat = fs.statSync(resolved);
  if (stat.isFile()) {
    if (!resolved.endsWith(".blood")) {
      throw new FabricSpecError("FABRIC_INVALID_ENTRY", `Expected a fabric.blood file, got: ${resolved}`, resolved);
    }
    return { fabricFile: resolved, rootDir: path.dirname(resolved) };
  }
  const candidate = path.join(resolved, "fabric.blood");
  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    return { fabricFile: candidate, rootDir: resolved };
  }
  throw new FabricSpecError("FABRIC_NOT_FOUND", `No fabric.blood found in ${resolved}`, resolved);
}

/**
 * Parses a valid Blood 0.0.30 `fabric.blood` file into a validated Fabric AST.
 * @param {string} source
 * @param {string} [filePath]
 * @param {string | null} [rootDir]
 */
export function parseFabricBlood(source, filePath = "fabric.blood", rootDir = null) {
  const resolvedRoot = rootDir ? path.resolve(rootDir) : path.dirname(path.resolve(filePath));
  const lines = source.split(/\r?\n/);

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
  const sagas = [];
  const seenSagas = new Set();
  /** @type {any[]} */
  const workflows = [];
  /** @type {any[]} */
  const transitions = [];
  /** @type {any[]} */
  const obligations = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const trimmed = lines[idx].trim();
    const dirPrefixMatch = /^\/\/\/?\s+@(?:bloodworker|bw)\./.exec(trimmed);
    if (!dirPrefixMatch) {
      continue;
    }

    const body = trimmed.slice(dirPrefixMatch[0].length).trim();
    const sp = body.search(/\s/);
    const directive = sp < 0 ? body : body.slice(0, sp);
    const rest = sp < 0 ? "" : body.slice(sp + 1).trim();

    if (directive === "fabric") {
      if (header) {
        throw new FabricSpecError("FABRIC_DUPLICATE_HEADER", "Duplicate @bloodworker.fabric declaration", filePath, lineNo);
      }
      const attrs = parseAttrs(rest, filePath, lineNo);
      const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
      if (!name || !SERVICE_NAME_RE.test(name)) {
        throw new FabricSpecError(
          "FABRIC_INVALID_NAME",
          `Invalid @bloodworker.fabric name '${name}' (must match ^[a-z][a-z0-9-]{1,62}$)`,
          filePath,
          lineNo
        );
      }
      const version = typeof attrs.version === "string" ? attrs.version.trim() : "0.6.0";
      if (!VERSION_RE.test(version)) {
        throw new FabricSpecError("FABRIC_INVALID_VERSION", `Invalid @bloodworker.fabric version '${version}'`, filePath, lineNo);
      }
      let domain = null;
      if (attrs.domain !== undefined) {
        domain = typeof attrs.domain === "string" ? attrs.domain.trim().toLowerCase() : "";
        if (!DOMAIN_RE.test(domain)) {
          throw new FabricSpecError("FABRIC_INVALID_DOMAIN", `Invalid @bloodworker.fabric domain '${domain}'`, filePath, lineNo);
        }
      }
      let authJwks = null;
      if (attrs.auth_jwks !== undefined) {
        authJwks = typeof attrs.auth_jwks === "string" ? attrs.auth_jwks.trim() : "";
        if (!/^https:\/\/[^/\s]+/.test(authJwks)) {
          throw new FabricSpecError(
            "FABRIC_INVALID_AUTH",
            `Invalid @bloodworker.fabric auth_jwks '${authJwks}' (must be an https:// URL)`,
            filePath,
            lineNo
          );
        }
      }
      const tenantKey = typeof attrs.tenant_key === "string" ? attrs.tenant_key.trim() : "tenant_id";
      if (!SQL_IDENT_RE.test(tenantKey)) {
        throw new FabricSpecError(
          "FABRIC_INVALID_TENANT_KEY",
          `Invalid @bloodworker.fabric tenant_key '${tenantKey}'`,
          filePath,
          lineNo
        );
      }
      const profile = typeof attrs.profile === "string" ? attrs.profile.trim() : null;
      header = { name, version, domain, authJwks, tenantKey, profile, lineNo };
      continue;
    }

    if (directive === "service_ref") {
      const attrs = parseAttrs(rest, filePath, lineNo);
      const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
      if (!name || !SERVICE_NAME_RE.test(name)) {
        throw new FabricSpecError(
          "FABRIC_INVALID_SERVICE",
          `Invalid @bloodworker.service_ref name '${name}'`,
          filePath,
          lineNo
        );
      }
      if (seenServices.has(name)) {
        throw new FabricSpecError("FABRIC_DUPLICATE_SERVICE", `Duplicate @bloodworker.service_ref '${name}'`, filePath, lineNo);
      }
      const relPath = typeof attrs.path === "string" ? attrs.path.trim() : "";
      if (!relPath) {
        throw new FabricSpecError(
          "FABRIC_INVALID_SERVICE",
          `@bloodworker.service_ref '${name}' requires path="./services/${name}"`,
          filePath,
          lineNo
        );
      }
      const absPath = path.resolve(resolvedRoot, relPath);
      const relCheck = path.relative(resolvedRoot, absPath);
      if (relCheck.startsWith("..") || path.isAbsolute(relCheck)) {
        throw new FabricSpecError(
          "FABRIC_PATH_TRAVERSAL",
          `@bloodworker.service_ref '${name}' path '${relPath}' escapes fabric root`,
          filePath,
          lineNo
        );
      }
      let publicPrefix = null;
      if (attrs.public_prefix !== undefined) {
        publicPrefix = typeof attrs.public_prefix === "string" ? attrs.public_prefix.trim() : "";
        publicPrefix = normalizeRoutePattern(publicPrefix, filePath, lineNo);
      }
      seenServices.add(name);
      services.push({ name, path: relPath, absPath, publicPrefix, lineNo });
      continue;
    }

    if (directive === "edge") {
      const attrs = parseAttrs(rest, filePath, lineNo);
      const from = typeof attrs.from === "string" ? attrs.from.trim() : "";
      const to = typeof attrs.to === "string" ? attrs.to.trim() : "";
      const via = typeof attrs.via === "string" ? attrs.via.trim().toLowerCase() : "";

      if (attrs.url !== undefined || attrs.host !== undefined || attrs.endpoint !== undefined) {
        throw new FabricSpecError(
          "FABRIC_PUBLIC_EDGE_FORBIDDEN",
          `Internal @bloodworker.edge from '${from}' to '${to}' must NOT declare public HTTP/DNS url/host/endpoint; use Cloudflare Service Bindings (via="rpc") or Queues (via="queue")`,
          filePath,
          lineNo
        );
      }
      if (PUBLIC_URL_RE.test(to) || PUBLIC_URL_RE.test(from)) {
        throw new FabricSpecError(
          "FABRIC_PUBLIC_EDGE_FORBIDDEN",
          `Internal @bloodworker.edge must reference service names, never public HTTP/DNS URLs ('${from}' -> '${to}')`,
          filePath,
          lineNo
        );
      }
      if (FORBIDDEN_EDGE_VIA.has(via)) {
        throw new FabricSpecError(
          "FABRIC_PUBLIC_EDGE_FORBIDDEN",
          `Internal @bloodworker.edge transport via="${via}" is forbidden; compile internal edges strictly to via="rpc" (Service Bindings + WorkerEntrypoint) or via="queue"`,
          filePath,
          lineNo
        );
      }
      if (via !== "rpc" && via !== "queue") {
        throw new FabricSpecError(
          "FABRIC_INVALID_EDGE",
          `Invalid @bloodworker.edge via="${via}" (allowed: 'rpc' or 'queue')`,
          filePath,
          lineNo
        );
      }
      if (!SERVICE_NAME_RE.test(from) || !SERVICE_NAME_RE.test(to)) {
        throw new FabricSpecError(
          "FABRIC_INVALID_EDGE",
          `Invalid @bloodworker.edge service names from='${from}' to='${to}'`,
          filePath,
          lineNo
        );
      }

      let route = null;
      let routeMethod = null;
      let routePattern = null;
      if (attrs.route !== undefined) {
        route = typeof attrs.route === "string" ? attrs.route.trim() : "";
        const parsedRoute = parseEdgeRoute(route, filePath, lineNo);
        routeMethod = parsedRoute.method;
        routePattern = parsedRoute.pattern;
        route = `${routeMethod} ${routePattern}`;
      }

      let event = null;
      if (attrs.event !== undefined) {
        event = typeof attrs.event === "string" ? attrs.event.trim() : "";
        if (!EVENT_NAME_RE.test(event)) {
          throw new FabricSpecError("FABRIC_INVALID_EDGE", `Invalid @bloodworker.edge event '${event}'`, filePath, lineNo);
        }
      }

      const binding =
        typeof attrs.binding === "string"
          ? attrs.binding.trim()
          : via === "rpc"
            ? defaultRpcBindingName(to)
            : defaultQueueBindingName(to);
      if (!BINDING_RE.test(binding)) {
        throw new FabricSpecError(
          "FABRIC_INVALID_EDGE",
          `Invalid @bloodworker.edge binding '${binding}' (must be UPPER_SNAKE_CASE)`,
          filePath,
          lineNo
        );
      }

      const scopes =
        typeof attrs.scopes === "string"
          ? attrs.scopes.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
          : [];
      let maxHops = 4;
      if (attrs.max_hops !== undefined) {
        const parsed = Number.parseInt(String(attrs.max_hops), 10);
        if (!/^\d+$/.test(String(attrs.max_hops)) || parsed < 1 || parsed > 16) {
          throw new FabricSpecError("FABRIC_INVALID_EDGE", `Invalid @bloodworker.edge max_hops '${attrs.max_hops}'`, filePath, lineNo);
        }
        maxHops = parsed;
      }

      let cost = null;
      if (attrs.cost !== undefined) {
        const parsedCost = Number.parseInt(String(attrs.cost), 10);
        if (!/^\d+$/.test(String(attrs.cost)) || parsedCost < 0 || parsedCost > 100000) {
          throw new FabricSpecError("FABRIC_INVALID_EDGE", `Invalid @bloodworker.edge cost '${attrs.cost}'`, filePath, lineNo);
        }
        cost = parsedCost;
      }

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
      const attrs = parseAttrs(rest, filePath, lineNo);
      const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
      if (!name || !EVENT_NAME_RE.test(name)) {
        throw new FabricSpecError("FABRIC_INVALID_EVENT", `Invalid @bloodworker.event name '${name}'`, filePath, lineNo);
      }
      if (seenEvents.has(name)) {
        throw new FabricSpecError("FABRIC_DUPLICATE_EVENT", `Duplicate @bloodworker.event '${name}'`, filePath, lineNo);
      }
      const producer = typeof attrs.producer === "string" ? attrs.producer.trim() : "";
      if (!SERVICE_NAME_RE.test(producer)) {
        throw new FabricSpecError("FABRIC_INVALID_EVENT", `Invalid @bloodworker.event producer '${producer}'`, filePath, lineNo);
      }
      const consumersRaw = typeof attrs.consumers === "string" ? attrs.consumers.trim() : "";
      const consumers = consumersRaw
        .split(/[,\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      if (consumers.length === 0) {
        throw new FabricSpecError("FABRIC_INVALID_EVENT", `@bloodworker.event '${name}' requires at least one consumer`, filePath, lineNo);
      }
      for (const c of consumers) {
        if (!SERVICE_NAME_RE.test(c)) {
          throw new FabricSpecError("FABRIC_INVALID_EVENT", `Invalid @bloodworker.event consumer '${c}'`, filePath, lineNo);
        }
      }
      const payloadRaw = typeof attrs.payload === "string" ? attrs.payload.trim() : "";
      const payloadFields = parsePayloadFields(payloadRaw, filePath, lineNo);
      seenEvents.add(name);
      events.push({
        name,
        producer,
        consumers: [...new Set(consumers)],
        payloadRaw,
        payloadFields,
        lineNo,
      });
      continue;
    }

    if (directive === "saga") {
      const attrs = parseAttrs(rest, filePath, lineNo);
      const name = typeof attrs.name === "string" ? attrs.name.trim() : "";
      if (!name || !SAGA_NAME_RE.test(name)) {
        throw new FabricSpecError("FABRIC_INVALID_SAGA", `Invalid @bloodworker.saga name '${name}'`, filePath, lineNo);
      }
      if (seenSagas.has(name)) {
        throw new FabricSpecError("FABRIC_DUPLICATE_SAGA", `Duplicate @bloodworker.saga '${name}'`, filePath, lineNo);
      }
      const steps = parseSagaEntries(
        typeof attrs.steps === "string" ? attrs.steps : "",
        "steps",
        filePath,
        lineNo
      );
      if (steps.length === 0) {
        throw new FabricSpecError("FABRIC_INVALID_SAGA", `@bloodworker.saga '${name}' requires non-empty steps="..."`, filePath, lineNo);
      }
      const compensations = parseSagaEntries(
        typeof attrs.compensate === "string" ? attrs.compensate : "",
        "compensate",
        filePath,
        lineNo
      );
      seenSagas.add(name);
      sagas.push({ name, steps, compensations, lineNo });
      continue;
    }

    if (directive === "workflow") {
      const attrs = parseAttrs(rest, filePath, lineNo);
      workflows.push({ ...attrs, lineNo });
      continue;
    }

    if (directive === "transition") {
      const attrs = parseAttrs(rest, filePath, lineNo);
      transitions.push({ ...attrs, lineNo });
      continue;
    }

    if (directive === "obligation") {
      const attrs = parseAttrs(rest, filePath, lineNo);
      const requiredEvidence =
        typeof attrs.evidence === "string"
          ? attrs.evidence.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
      obligations.push({ ...attrs, requiredEvidence, lineNo });
      continue;
    }

    throw new FabricSpecError("FABRIC_UNKNOWN_DIRECTIVE", `Unknown directive '@bloodworker.${directive}' in fabric.blood`, filePath, lineNo);
  }

  if (!header) {
    throw new FabricSpecError("FABRIC_MISSING_HEADER", "Missing @bloodworker.fabric declaration in fabric.blood", filePath, 1);
  }
  if (services.length === 0) {
    throw new FabricSpecError("FABRIC_NO_SERVICES", "fabric.blood must declare at least one @bloodworker.service_ref", filePath, header.lineNo);
  }

  return {
    name: header.name,
    version: header.version,
    domain: header.domain,
    authJwks: header.authJwks,
    tenantKey: header.tenantKey,
    ...(header.profile ? { profile: header.profile } : {}),
    services,
    edges,
    events,
    sagas,
    workflows,
    transitions,
    obligations,
    rootDir: resolvedRoot,
    filePath: path.resolve(filePath),
  };
}

function toBloodNamespace(name) {
  return name.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^[0-9]/, "f_$&");
}

function sanitizeSlug(raw, fallback = "my-platform") {
  const cleaned = String(raw || fallback)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .replace(/^[^a-z]+/, "p-");
  return cleaned.length >= 2 ? cleaned.slice(0, 48) : fallback;
}

/**
 * Scaffolds a complete, runnable, formally-verifiable multi-service platform
 * (`fabric.blood` + `services/auth`, `services/billing`, `services/realtime`) in ONE command.
 */
export function printFabricWorkspace(targetDir, opts = {}) {
  const resolvedTarget = path.resolve(targetDir);
  const fabricName = sanitizeSlug(opts.name || path.basename(resolvedTarget) || "my-platform", "my-platform");
  const version = typeof opts.version === "string" && VERSION_RE.test(opts.version) ? opts.version : BLOODWORKER_VERSION;
  const domain =
    typeof opts.domain === "string" && DOMAIN_RE.test(opts.domain.trim().toLowerCase())
      ? opts.domain.trim().toLowerCase()
      : "api.myapp.com";
  const rawTenantKey = typeof opts.tenantKey === "string" ? opts.tenantKey : typeof opts.shard === "string" ? opts.shard : "";
  const tenantKey = rawTenantKey && SQL_IDENT_RE.test(rawTenantKey) ? rawTenantKey : "tenant_id";
  const authJwks =
    typeof opts.authJwks === "string" && /^https:\/\/[^/\s]+/.test(opts.authJwks)
      ? opts.authJwks
      : `https://auth.${domain.split(".").slice(-2).join(".")}/.well-known/jwks.json`;

  fs.mkdirSync(resolvedTarget, { recursive: true });
  const fabricFile = path.join(resolvedTarget, "fabric.blood");
  if (fs.existsSync(fabricFile) && !opts.force) {
    throw new FabricSpecError("FABRIC_ALREADY_EXISTS", `${fabricFile} already exists (pass force: true to overwrite)`, fabricFile);
  }

  const fabricNs = `${toBloodNamespace(fabricName)}_fabric`;

  if (opts.profile === "verified") {
    const vfBlood = `namespace ${fabricNs}

// @bloodworker.fabric name="${fabricName}" version="${version}" profile="verified" tenant_key="${tenantKey}"
// @bloodworker.service_ref name="resource" path="./services/resource"
// @bloodworker.service_ref name="coordinator" path="./services/coordinator" public_prefix="/v1/orders"
// @bloodworker.edge from="coordinator" to="resource" via="rpc" binding="RESOURCE_SVC" scopes="read_only,mutating" max_hops=4
// @bloodworker.workflow id="order_flow" service="coordinator" max_mutating_attempts=3 max_lookup_attempts=2 initial="pending" key="${tenantKey},request_id" terminal="committed,released,rejected" recovery="review"
// @bloodworker.transition id="reserve" from="pending" call="resource.reserve" outcomes="ok:held,denied:rejected,unknown:reconciling"
// @bloodworker.transition id="commit" from="held" call="resource.commit" outcomes="ok:committed,denied:releasing,unknown:reconciling"
// @bloodworker.transition id="release" from="releasing" call="resource.release" outcomes="ok:released,unknown:reconciling"
// @bloodworker.transition id="lookup" from="reconciling" call="resource.lookup" outcomes="committed:committed,held:releasing,released:released,rejected:rejected,unknown:review"
// @bloodworker.obligation id="ORD-01" subject="order_flow" oracle="single_commit" evidence="bounded_model,workerd,persisted_state,mutation"

pub fn fabric_version() -> str {
    "${version}"
}
`;
    const resBlood = `namespace resource_service

// @bloodworker.service name="resource" version="${version}" profile="verified" cors="*"
// @bloodworker.table name="reservations" scope="shard" shard="${tenantKey}" fields="id:str,${tenantKey}:str,request_id:str,state:str" unique="${tenantKey},request_id"

/// @bloodworker.route GET /health summary="Resource health" tier="read_only" cost=0 auth="public"
/// @bloodworker.returns status=200
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"resource\\"}")
}

/// @bloodworker.route POST /v1/resource/reserve summary="Reserve item" tier="mutating" cost=2 idempotent=true tenant_required=true
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.validate ${tenantKey}:str(1..64) request_id:str(1..64)
/// @bloodworker.example {"${tenantKey}":"acme","request_id":"req_1"}
/// @bloodworker.returns status=200 outcome="ok|denied"
pub fn handle_reserve(ctx: BwCtx) -> BwResp {
    let tid = bw_json_str(ctx.body, "${tenantKey}") ?? ""
    let rid = bw_json_str(ctx.body, "request_id") ?? ""
    if ctx.step == 0u8 {
        let pk = "\${tid}:\${rid}"
        let sql = "INSERT OR IGNORE INTO reservations (id, ${tenantKey}, request_id, state) VALUES (?, ?, ?, 'held')"
        let p = "[\\"\${bw_json_escape(pk)}\\",\\"\${bw_json_escape(tid)}\\",\\"\${bw_json_escape(rid)}\\"]"
        return bw_await(bw_sql_exec("LOCAL_SQL", sql, p))
    }
    bw_json(200u16, "{\\"outcome\\":\\"ok\\",\\"state\\":\\"held\\"}")
}

/// @bloodworker.route POST /v1/resource/commit summary="Commit reservation" tier="mutating" cost=2 idempotent=true tenant_required=true
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.validate ${tenantKey}:str(1..64) request_id:str(1..64)
/// @bloodworker.example {"${tenantKey}":"acme","request_id":"req_1"}
/// @bloodworker.returns status=200 outcome="ok|denied"
pub fn handle_commit(ctx: BwCtx) -> BwResp {
    let tid = bw_json_str(ctx.body, "${tenantKey}") ?? ""
    let rid = bw_json_str(ctx.body, "request_id") ?? ""
    if ctx.step == 0u8 {
        let sql = "UPDATE reservations SET state = 'committed' WHERE ${tenantKey} = ? AND request_id = ?"
        let p = "[\\"\${bw_json_escape(tid)}\\",\\"\${bw_json_escape(rid)}\\"]"
        return bw_await(bw_sql_exec("LOCAL_SQL", sql, p))
    }
    bw_json(200u16, "{\\"outcome\\":\\"ok\\",\\"state\\":\\"committed\\"}")
}

/// @bloodworker.route POST /v1/resource/release summary="Release reservation" tier="mutating" cost=2 idempotent=true tenant_required=true
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.validate ${tenantKey}:str(1..64) request_id:str(1..64)
/// @bloodworker.example {"${tenantKey}":"acme","request_id":"req_1"}
/// @bloodworker.returns status=200 outcome="ok"
pub fn handle_release(ctx: BwCtx) -> BwResp {
    let tid = bw_json_str(ctx.body, "${tenantKey}") ?? ""
    let rid = bw_json_str(ctx.body, "request_id") ?? ""
    if ctx.step == 0u8 {
        let sql = "UPDATE reservations SET state = 'released' WHERE ${tenantKey} = ? AND request_id = ?"
        let p = "[\\"\${bw_json_escape(tid)}\\",\\"\${bw_json_escape(rid)}\\"]"
        return bw_await(bw_sql_exec("LOCAL_SQL", sql, p))
    }
    bw_json(200u16, "{\\"outcome\\":\\"ok\\",\\"state\\":\\"released\\"}")
}

/// @bloodworker.route GET /v1/resource/lookup summary="Lookup reservation state" tier="read_only" cost=1 tenant_required=true
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.extract query:${tenantKey} query:request_id
/// @bloodworker.returns status=200 outcome="committed|held|released|rejected|unknown"
pub fn handle_lookup(ctx: BwCtx) -> BwResp {
    let tid = ctx.query_param("${tenantKey}") ?? ""
    let rid = ctx.query_param("request_id") ?? ""
    if ctx.step == 0u8 {
        let sql = "SELECT state FROM reservations WHERE ${tenantKey} = ? AND request_id = ? LIMIT 1"
        let p = "[\\"\${bw_json_escape(tid)}\\",\\"\${bw_json_escape(rid)}\\"]"
        return bw_await(bw_sql_query("LOCAL_SQL", sql, p))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    if res.contains("\\"committed\\"") { return bw_json(200u16, "{\\"outcome\\":\\"committed\\"}") }
    if res.contains("\\"held\\"") { return bw_json(200u16, "{\\"outcome\\":\\"held\\"}") }
    if res.contains("\\"released\\"") { return bw_json(200u16, "{\\"outcome\\":\\"released\\"}") }
    bw_json(200u16, "{\\"outcome\\":\\"rejected\\"}")
}

test "resource health returns 200" {
    let resp = handle_health(bw_test_ctx("GET", "/health", ""))
    assert resp.status == 200u16
}
`;
    const coordBlood = `namespace coordinator_service

// @bloodworker.service name="coordinator" version="${version}" profile="verified" cors="*"
// @bloodworker.use service="resource" binding="RESOURCE_SVC"
// @bloodworker.table name="order_intents" scope="shard" shard="${tenantKey}" fields="id:str,${tenantKey}:str,request_id:str,status:str" unique="${tenantKey},request_id"

/// @bloodworker.route GET /health summary="Coordinator health" tier="read_only" cost=0 auth="public"
/// @bloodworker.returns status=200
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"coordinator\\"}")
}

/// @bloodworker.route POST /v1/orders summary="Execute verified order workflow" tier="mutating" cost=3 idempotent=true tenant_required=true
/// @bloodworker.needs cf.Tenant cf.Db service.resource
/// @bloodworker.validate ${tenantKey}:str(1..64) request_id:str(1..64)
/// @bloodworker.example {"${tenantKey}":"acme","request_id":"req_1"}
/// @bloodworker.returns status=200 outcome="committed|released|rejected"
/// @bloodworker.returns status=202 outcome="review"
pub fn handle_create_order(ctx: BwCtx) -> BwResp {
    let tid = bw_json_str(ctx.body, "${tenantKey}") ?? ""
    let rid = bw_json_str(ctx.body, "request_id") ?? ""
    let payload = "{\\"${tenantKey}\\":\\"\${bw_json_escape(tid)}\\",\\"request_id\\":\\"\${bw_json_escape(rid)}\\"}"
    let pk = "\${tid}:\${rid}"
    if ctx.step == 0u8 {
        return bw_await(bw_db_get("order_intents", pk))
    }
    if ctx.step == 1u8 {
        let existing = ctx.effect_result(0u64) ?? "{}"
        let prev_st = bw_row_str(existing, "status") ?? ""
        if prev_st == "committed" || prev_st == "released" || prev_st == "rejected" {
            return bw_json(200u16, "{\\"outcome\\":\\"\${bw_json_escape(prev_st)}\\",\\"request_id\\":\\"\${bw_json_escape(rid)}\\"}")
        }
        if prev_st == "review" {
            return bw_json(202u16, "{\\"outcome\\":\\"review\\",\\"request_id\\":\\"\${bw_json_escape(rid)}\\"}")
        }
        let sql = "INSERT OR IGNORE INTO order_intents (id, ${tenantKey}, request_id, status) VALUES (?, ?, ?, 'pending')"
        let p = "[\\"\${bw_json_escape(pk)}\\",\\"\${bw_json_escape(tid)}\\",\\"\${bw_json_escape(rid)}\\"]"
        return bw_await(bw_sql_exec("LOCAL_SQL", sql, p))
    }
    if ctx.step == 2u8 {
        return bw_await(bw_rpc_mutate("RESOURCE_SVC", "/v1/resource/reserve", payload))
    }
    let last_res = ctx.effect_result(0u64) ?? "{}"
    let next_st = bw_json_str(last_res, "next_state") ?? ""
    if next_st == "held" {
        return bw_await(bw_rpc_mutate("RESOURCE_SVC", "/v1/resource/commit", payload))
    }
    if next_st == "releasing" {
        return bw_await(bw_rpc_mutate("RESOURCE_SVC", "/v1/resource/release", payload))
    }
    if next_st == "reconciling" {
        return bw_await(bw_rpc_query("RESOURCE_SVC", "/v1/resource/lookup", payload))
    }
    if next_st == "committed" || next_st == "released" || next_st == "rejected" || next_st == "review" {
        let row = "{\\"id\\":\\"\${bw_json_escape(pk)}\\",\\"${tenantKey}\\":\\"\${bw_json_escape(tid)}\\",\\"request_id\\":\\"\${bw_json_escape(rid)}\\",\\"status\\":\\"\${bw_json_escape(next_st)}\\"}"
        return bw_await(bw_db_upsert("order_intents", row))
    }
    let settled = bw_row_str(last_res, "status") ?? bw_json_str(last_res, "status") ?? "review"
    if settled == "committed" || settled == "released" || settled == "rejected" {
        return bw_json(200u16, "{\\"outcome\\":\\"\${bw_json_escape(settled)}\\",\\"request_id\\":\\"\${bw_json_escape(rid)}\\"}")
    }
    bw_json(202u16, "{\\"outcome\\":\\"review\\",\\"request_id\\":\\"\${bw_json_escape(rid)}\\"}")
}

test "coordinator health returns 200" {
    let resp = handle_health(bw_test_ctx("GET", "/health", ""))
    assert resp.status == 200u16
}
`;
    const written = [];
    fs.writeFileSync(fabricFile, vfBlood);
    written.push("fabric.blood");
    for (const [svcName, content] of [
      ["resource", resBlood],
      ["coordinator", coordBlood],
    ]) {
      const svcDir = path.join(resolvedTarget, "services", svcName);
      fs.mkdirSync(svcDir, { recursive: true });
      fs.writeFileSync(path.join(svcDir, "service.blood"), content);
      written.push(`services/${svcName}/service.blood`);
    }
    return {
      fabricName,
      version,
      profile: "verified",
      domain,
      tenantKey,
      targetDir: resolvedTarget,
      services: ["resource", "coordinator"],
      files: written,
      nextSteps: [
        `bloodworker design lock ${path.relative(process.cwd(), resolvedTarget) || "."}`,
        `bloodworker verify ${path.relative(process.cwd(), resolvedTarget) || "."} --fabric --profile verified --strict --e2e --mutations --json`,
      ],
    };
  }
  const fabricBlood = `namespace ${fabricNs}

// @bloodworker.fabric name="${fabricName}" version="${version}" domain="${domain}" auth_jwks="${authJwks}" tenant_key="${tenantKey}"
// @bloodworker.service_ref name="auth" path="./services/auth" public_prefix="/auth"
// @bloodworker.service_ref name="billing" path="./services/billing" public_prefix="/billing"
// @bloodworker.service_ref name="realtime" path="./services/realtime" public_prefix="/realtime"
// @bloodworker.edge from="auth" to="billing" via="rpc" route="POST /v1/tenants/{${tenantKey}}/transfers" binding="BILLING_SVC" scopes="billing:transfer" max_hops=4
// @bloodworker.edge from="billing" to="realtime" via="queue" event="invoice.paid" binding="REALTIME_EVENTS_Q"
// @bloodworker.event name="invoice.paid" producer="billing" consumers="realtime" payload="${tenantKey}:str amount_cents:int"
// @bloodworker.saga name="checkout" steps="billing:charge,realtime:notify" compensate="billing:refund,realtime:revoke_notify"

pub fn fabric_version() -> str {
    "${version}"
}
`;

  const authServiceBlood = `namespace auth_service

// @bloodworker.service name="auth" version="${version}" description="Zero-hop authentication gateway and attenuated capability delegator" cors="*"
// @bloodworker.middleware cors, timing, request_id
// @bloodworker.use service="billing" binding="BILLING_SVC"
// @bloodworker.binding kind="d1" name="AUTH_DB"
// @bloodworker.table name="auth_sessions" scope="global" fields="id:str,${tenantKey}:str,principal:str,scope:str"

/// @bloodworker.route GET /health summary="Auth service health check" tier="read_only" cost=1
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"auth\\",\\"mesh_transport\\":\\"service_binding_rpc\\"}")
}

/// @bloodworker.route POST /v1/auth/verify summary="Verify caller session and issue attenuated RPC capability envelope" tier="read_only" cost=1
/// @bloodworker.needs service.billing
/// @bloodworker.validate token:str(8..512) ${tenantKey}:str(2..64)
/// @bloodworker.example {"token":"sess_live_token_001","${tenantKey}":"acme"}
pub fn handle_auth_verify(ctx: BwCtx) -> BwResp {
    bw_json(
        200u16,
        "{\\"verified\\":true,\\"service\\":\\"auth\\",\\"target_binding\\":\\"BILLING_SVC\\",\\"request\\":\${ctx.body}}",
    )
}

/// @bloodworker.route POST /v1/auth/delegate summary="Delegate tenant-scoped billing transfer via zero-hop WorkerEntrypoint RPC" tier="mutating" cost=2 idempotent=true tenant_required=true
/// @bloodworker.needs cf.Tenant service.billing
/// @bloodworker.validate ${tenantKey}:str(2..64) target_service:enum(billing|realtime) amount_cents:int(1..100000000)
/// @bloodworker.example {"${tenantKey}":"acme","target_service":"billing","amount_cents":2500}
pub fn handle_auth_delegate(ctx: BwCtx) -> BwResp {
    bw_json(
        202u16,
        "{\\"delegated\\":true,\\"via\\":\\"service_binding_rpc\\",\\"binding\\":\\"BILLING_SVC\\",\\"payload\\":\${ctx.body}}",
    )
}

test "auth health handler returns 200 ok" {
    let ctx = bw_test_ctx("GET", "/health", "")
    let resp = handle_health(ctx)
    assert resp.status == 200u16
    assert resp.body.contains("\\"service\\":\\"auth\\"")
}

test "auth verify handler returns 200 verified" {
    let ctx = bw_test_ctx("POST", "/v1/auth/verify", "{\\"token\\":\\"sess_live_token_001\\",\\"${tenantKey}\\":\\"acme\\"}")
    let resp = handle_auth_verify(ctx)
    assert resp.status == 200u16
    assert resp.body.contains("\\"verified\\":true")
}
`;

  const billingServiceBlood = `namespace billing_service

// @bloodworker.service name="billing" version="${version}" description="Sharded SQLite DO billing ledger with reversible mutations and zero-hop event publishing" cors="*"
// @bloodworker.middleware cors, timing, request_id
// @bloodworker.shard key="${tenantKey}"
// @bloodworker.binding kind="d1" name="BILLING_DB"
// @bloodworker.binding kind="queue" name="REALTIME_EVENTS_Q"
// @bloodworker.table name="billing_entries" scope="shard" shard="${tenantKey}" fields="id:str,${tenantKey}:str,account:str,amount_cents:i64,memo:str"

/// @bloodworker.route GET /health summary="Billing ledger health check" tier="read_only" cost=1
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"billing\\",\\"shard_key\\":\\"${tenantKey}\\",\\"mode\\":\\"sharded_sqlite_do\\"}")
}

/// @bloodworker.route GET /v1/tenants/{${tenantKey}}/accounts/{account_id} summary="Inspect tenant ledger account balance" tier="read_only" cost=1 shard="${tenantKey}"
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.extract path:${tenantKey} path:account_id
pub fn handle_get_account(ctx: BwCtx) -> BwResp {
    let shard = ctx.path_param("${tenantKey}") ?? "default"
    let acct = ctx.path_param("account_id") ?? "main"
    bw_json(
        200u16,
        "{\\"shard\\":\\"\${bw_json_escape(shard)}\\",\\"account_id\\":\\"\${bw_json_escape(acct)}\\",\\"currency\\":\\"USD\\"}",
    )
}

/// @bloodworker.route POST /v1/tenants/{${tenantKey}}/transfers summary="Verified double-entry transfer (reversible staged mutation + outbox event)" tier="requires_approval" cost=5 idempotent=true shard="${tenantKey}"
/// @bloodworker.needs cf.Tenant cf.Db cf.PubSub
/// @bloodworker.mutation kind="transfer" reversible=true max_stage_ttl_ms=60000
/// @bloodworker.extract path:${tenantKey}
/// @bloodworker.validate from_account:str(2..64) to_account:str(2..64) amount_cents:int(1..100000000) memo:str(1..240)?
/// @bloodworker.example {"from_account":"acct_ops","to_account":"acct_escrow","amount_cents":2500,"memo":"Invoice #42"}
pub fn handle_post_transfer(ctx: BwCtx) -> BwResp {
    let shard = ctx.path_param("${tenantKey}") ?? "default"
    bw_json(
        202u16,
        "{\\"shard\\":\\"\${bw_json_escape(shard)}\\",\\"approval_verified\\":\${ctx.approval_verified},\\"transfer\\":\${ctx.body}}",
    )
}

test "billing transfer handler returns 202 envelope" {
    let ctx = bw_test_ctx("POST", "/v1/tenants/acme/transfers", "{\\"from_account\\":\\"acct_ops\\",\\"to_account\\":\\"acct_escrow\\",\\"amount_cents\\":2500}")
    let resp = handle_post_transfer(ctx)
    assert resp.status == 202u16
    assert resp.body.contains("\\"transfer\\"")
}
`;

  const realtimeServiceBlood = `namespace realtime_service

// @bloodworker.service name="realtime" version="${version}" description="Live WebSocket Hibernation and resumable SSE room pubsub" cors="*"
// @bloodworker.middleware cors, timing, request_id
// @bloodworker.pubsub key="room_id" resumable=true
// @bloodworker.binding kind="kv" name="REALTIME_PRESENCE_KV"
// @bloodworker.on_queue queue="billing-realtime-events-q"
// @bloodworker.table name="room_events" scope="shard" shard="room_id" fields="seq:u64,room_id:str,sender:str,payload:json"

/// @bloodworker.route GET /health summary="Realtime pubsub service health check" tier="read_only" cost=1
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"realtime\\",\\"resumable\\":true,\\"ws_hibernation\\":true}")
}

/// @bloodworker.route GET /v1/rooms/{room_id}/stream summary="Subscribe to resumable room SSE stream (Last-Event-ID)" tier="read_only" cost=1 sse=true shard="room_id"
/// @bloodworker.needs cf.Tenant cf.PubSub
/// @bloodworker.extract path:room_id header:Last-Event-ID
pub fn handle_room_stream(ctx: BwCtx) -> BwResp {
    let room_id = ctx.path_param("room_id") ?? "lobby"
    let cursor = ctx.header("last-event-id") ?? "0"
    bw_sse(
        "event: subscribed\\nid: \${bw_json_escape(cursor)}\\ndata: {\\"room_id\\":\\"\${bw_json_escape(room_id)}\\",\\"resumed_from\\":\\"\${bw_json_escape(cursor)}\\"}\\n\\n",
    )
}

/// @bloodworker.route POST /v1/rooms/{room_id}/messages summary="Publish real-time room event message" tier="mutating" cost=2 idempotent=true shard="room_id"
/// @bloodworker.needs cf.Tenant cf.PubSub
/// @bloodworker.extract path:room_id
/// @bloodworker.validate sender:str(1..64) text:str(1..2000)
/// @bloodworker.example {"sender":"billing","text":"Invoice paid for tenant acme"}
pub fn handle_room_publish(ctx: BwCtx) -> BwResp {
    let room_id = ctx.path_param("room_id") ?? "lobby"
    bw_json(
        202u16,
        "{\\"room_id\\":\\"\${bw_json_escape(room_id)}\\",\\"published\\":true,\\"message\\":\${ctx.body}}",
    )
}

test "realtime stream emits SSE event" {
    let ctx = bw_test_ctx("GET", "/v1/rooms/alpha/stream", "")
    let resp = handle_room_stream(ctx)
    assert resp.status == 200u16
    assert resp.content_type_code == 4u8
    assert resp.body.contains("event: subscribed")
}
`;

  const filesToWrite = [
    [fabricFile, fabricBlood],
    [path.join(resolvedTarget, "services", "auth", "service.blood"), authServiceBlood],
    [path.join(resolvedTarget, "services", "billing", "service.blood"), billingServiceBlood],
    [path.join(resolvedTarget, "services", "realtime", "service.blood"), realtimeServiceBlood],
  ];

  const writtenFiles = [];
  for (const [dest, content] of filesToWrite) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
    writtenFiles.push(dest);
  }

  return {
    ok: true,
    targetDir: resolvedTarget,
    fabricFile,
    services: ["auth", "billing", "realtime"],
    files: writtenFiles,
  };
}

function normalizeSpecsMap(serviceSpecsMap) {
  if (!serviceSpecsMap) return new Map();
  if (serviceSpecsMap instanceof Map) return serviceSpecsMap;
  return new Map(Object.entries(serviceSpecsMap));
}

/**
 * Computes Kahn's topological deploy order (callees strictly BEFORE callers) across
 * RPC edges, Queue/Event edges, and parsed `serviceDeps`.
 * Throws `FabricSpecError` with code `FABRIC_CYCLE_DETECTED` naming the cycle path on any cycle.
 */
export function computeTopologicalOrder(fabric, serviceSpecsMap = null) {
  /** @type {any} */
  const specs = normalizeSpecsMap(serviceSpecsMap);
  const serviceNames = fabric.services.map((s) => s.name);
  const serviceSet = new Set(serviceNames);

  // deps.get(caller) = Set of callees that `caller` depends on (must deploy before `caller`)
  // callersOf.get(callee) = Set of callers waiting on `callee`
  const deps = new Map();
  const callersOf = new Map();
  for (const name of serviceNames) {
    deps.set(name, new Set());
    callersOf.set(name, new Set());
  }

  const addDependency = (caller, callee) => {
    if (!serviceSet.has(caller) || !serviceSet.has(callee)) return;
    if (caller === callee) {
      throw new FabricSpecError(
        "FABRIC_CYCLE_DETECTED",
        `Self-referential dependency cycle detected: ${caller} -> ${callee}`,
        fabric.filePath
      );
    }
    if (!deps.get(caller).has(callee)) {
      deps.get(caller).add(callee);
      callersOf.get(callee).add(caller);
    }
  };

  for (const edge of fabric.edges || []) {
    addDependency(edge.from, edge.to);
  }
  for (const ev of fabric.events || []) {
    for (const consumer of ev.consumers || []) {
      addDependency(ev.producer, consumer);
    }
  }
  for (const [svcName, spec] of specs.entries()) {
    for (const dep of spec?.serviceDeps || []) {
      addDependency(svcName, dep.service);
    }
  }

  // Kahn's algorithm: inDegree[svc] = number of callees that must be deployed before svc
  const inDegree = new Map();
  const ready = [];
  for (const name of serviceNames) {
    const deg = deps.get(name).size;
    inDegree.set(name, deg);
    if (deg === 0) ready.push(name);
  }
  ready.sort();

  const order = [];
  while (ready.length > 0) {
    const callee = ready.shift();
    order.push(callee);
    const waiting = [...callersOf.get(callee)].sort();
    for (const caller of waiting) {
      const nextDeg = inDegree.get(caller) - 1;
      inDegree.set(caller, nextDeg);
      if (nextDeg === 0) {
        ready.push(caller);
        ready.sort();
      }
    }
  }

  if (order.length < serviceNames.length) {
    // Extract deterministic cycle path among nodes still having inDegree > 0
    const remaining = new Set(serviceNames.filter((n) => (inDegree.get(n) || 0) > 0));
    const state = new Map(); // 0=unvisited, 1=visiting, 2=visited
    const stack = [];
    /** @type {string[] | null} */
    /** @type {string[] | null} */
    let cyclePath = null;

    const dfs = (node) => {
      state.set(node, 1);
      stack.push(node);
      const nextNodes = [...deps.get(node)].filter((d) => remaining.has(d)).sort();
      for (const next of nextNodes) {
        const st = state.get(next) || 0;
        if (st === 1) {
          const idx = stack.indexOf(next);
          cyclePath = [...stack.slice(idx), next];
          return true;
        }
        if (st === 0 && dfs(next)) {
          return true;
        }
      }
      stack.pop();
      state.set(node, 2);
      return false;
    };

    for (const node of [...remaining].sort()) {
      if ((state.get(node) || 0) === 0 && dfs(node)) break;
    }

    const cycleDisplay = cyclePath ? /** @type {string[]} */ (cyclePath).join(" -> ") : [...remaining].sort().join(" <-> ");
    throw new FabricSpecError(
      "FABRIC_CYCLE_DETECTED",
      `Cyclic RPC/Queue/Event dependency detected in fabric '${fabric.name}': ${cycleDisplay}`,
      fabric.filePath
    );
  }

  return order;
}

/**
 * Static multi-service verification across all parsed `service.blood` specs:
 * 1. Zero-hop internal networking check (no public HTTP/DNS edges)
 * 2. Cycle / event-storm detection across RPC, Queue, Event, and `@bloodworker.use` edges
 * 3. Cross-service contract drift detection (callee routes, event producers/consumers, `serviceDeps`)
 * 4. Strict binding isolation (no shared private D1/KV/R2/Hyperdrive/Vectorize/Secret bindings across services)
 * 5. Saga compensation liveness (every mutating step compensated or backed by `reversible=true` mutation)
 */
function isReadOnlyFabricScope(scope) {
  const s = String(scope || "").trim().toLowerCase();
  return s === "read_only" || s === "read" || s.endsWith(":read") || s.endsWith(".read");
}

/** @param {any} fabric @param {any} serviceSpecsMap @param {any} [opts] */
export function verifyFabricContracts(fabric, serviceSpecsMap, opts = {}) {
  /** @type {any} */
  const specs = normalizeSpecsMap(serviceSpecsMap);
  const serviceMap = new Map(fabric.services.map((s) => [s.name, s]));
  const eventsByName = new Map((fabric.events || []).map((ev) => [ev.name, ev]));
  const queueAlignmentWarnings = [];

  // Gate 0: Ensure every declared service_ref has a parsed spec
  for (const svc of fabric.services) {
    if (!specs.has(svc.name)) {
      throw new FabricSpecError(
        "FABRIC_CONTRACT_DRIFT",
        `Service '${svc.name}' declared in fabric.blood is missing a parsed service.blood specification`,
        fabric.filePath,
        svc.lineNo
      );
    }
  }

  // Gate 1: Zero-hop internal networking check
  for (const edge of fabric.edges || []) {
    const via = String(edge.via || "").toLowerCase();
    if (
      (via !== "rpc" && via !== "queue") ||
      PUBLIC_URL_RE.test(String(edge.to || "")) ||
      PUBLIC_URL_RE.test(String(edge.from || "")) ||
      (edge.routePattern && PUBLIC_URL_RE.test(edge.routePattern)) ||
      edge.url ||
      edge.host
    ) {
      throw new FabricSpecError(
        "FABRIC_PUBLIC_EDGE_FORBIDDEN",
        `Internal edge '${edge.from}' -> '${edge.to}' (via='${edge.via}') violates zero-hop Service Binding invariant`,
        fabric.filePath,
        edge.lineNo
      );
    }
  }

  // Gate 2: Cycle / event-storm detection + Kahn topological deploy order (callees first)
  const deployOrder = computeTopologicalOrder(fabric, specs);

  // Gate 3: Cross-service contract drift, scope/tier compatibility & queue alignment detection
  const matchedEdgeRouteMeta = new Map();
  for (const edge of fabric.edges || []) {
    if (!serviceMap.has(edge.from)) {
      throw new FabricSpecError(
        "FABRIC_CONTRACT_DRIFT",
        `@bloodworker.edge caller service '${edge.from}' is not declared in fabric.blood`,
        fabric.filePath,
        edge.lineNo
      );
    }
    if (!serviceMap.has(edge.to)) {
      throw new FabricSpecError(
        "FABRIC_CONTRACT_DRIFT",
        `@bloodworker.edge target service '${edge.to}' is not declared in fabric.blood`,
        fabric.filePath,
        edge.lineNo
      );
    }
    if (edge.via === "rpc" && edge.route) {
      const targetSpec = specs.get(edge.to);
      const parsedRoute =
        edge.routeMethod && edge.routePattern
          ? { method: edge.routeMethod, pattern: edge.routePattern }
          : parseEdgeRoute(edge.route, fabric.filePath, edge.lineNo);
      const matchedRoute = (targetSpec.routes || []).find(
        (r) => r.method === parsedRoute.method && r.pattern === parsedRoute.pattern
      );
      if (!matchedRoute) {
        const declared = (targetSpec.routes || []).map((r) => `${r.method} ${r.pattern}`).join(", ");
        throw new FabricSpecError(
          "FABRIC_CONTRACT_DRIFT",
          `RPC edge '${edge.from}' -> '${edge.to}' expects route '${parsedRoute.method} ${parsedRoute.pattern}', which is NOT declared by '${edge.to}' (declared: ${declared || "none"})`,
          fabric.filePath,
          edge.lineNo
        );
      }
      if (
        Array.isArray(edge.scopes) &&
        edge.scopes.length > 0 &&
        edge.scopes.every(isReadOnlyFabricScope) &&
        matchedRoute.tier !== "read_only"
      ) {
        throw new FabricSpecError(
          "FABRIC_SCOPE_TIER_MISMATCH",
          `RPC edge '${edge.from}' -> '${edge.to}' grants only read-only scope(s) [${edge.scopes.join(", ")}] but targets ${matchedRoute.tier} route '${parsedRoute.method} ${parsedRoute.pattern}'`,
          fabric.filePath,
          edge.lineNo
        );
      }
      matchedEdgeRouteMeta.set(edge, { parsedRoute, matchedRoute });
    } else if (edge.via === "rpc" && !edge.route && Array.isArray(edge.scopes) && edge.scopes.length > 0 && edge.scopes.every(isReadOnlyFabricScope)) {
      const targetSpec = specs.get(edge.to);
      const mutatingTransitions = (fabric.transitions || []).filter((tr) => {
        const call = String(tr.call || "");
        if (!call.startsWith(`${edge.to}.`)) return false;
        const routeId = call.slice(edge.to.length + 1);
        const r = (targetSpec?.routes || []).find((rt) => rt.id === routeId);
        return Boolean(r && r.tier !== "read_only");
      });
      if (mutatingTransitions.length > 0) {
        throw new FabricSpecError(
          "FABRIC_SCOPE_TIER_MISMATCH",
          `Wildcard RPC edge '${edge.from}' -> '${edge.to}' grants only read-only scope(s) [${edge.scopes.join(", ")}] but workflow transition '${mutatingTransitions[0].id}' calls mutating operation '${mutatingTransitions[0].call}'. Add 'mutating' or 'standard' to scopes.`,
          fabric.filePath,
          edge.lineNo
        );
      }
    }
    if (edge.via === "queue") {
      const producerSpec = specs.get(edge.from);
      const consumerSpec = specs.get(edge.to);
      const bindingName = edge.binding || defaultQueueBindingName(edge.to);
      const expectedProducerQueue = `${edge.from}-${bindingName.toLowerCase().replace(/_/g, "-")}`;
      const expectedSlug = bindingName.toLowerCase().replace(/_/g, "-");

      const hasProducerBinding = (producerSpec.bindings || []).some(
        (b) => b.kind === "queue" && b.name === bindingName
      );
      if (!hasProducerBinding) {
        queueAlignmentWarnings.push(
          `Queue edge '${edge.from}' -> '${edge.to}' declares binding '${bindingName}', which is not declared via @bloodworker.binding kind="queue" on producer '${edge.from}'`
        );
      }

      if (edge.event) {
        const ev = eventsByName.get(edge.event);
        if (!ev) {
          queueAlignmentWarnings.push(
            `Queue edge '${edge.from}' -> '${edge.to}' references undeclared @bloodworker.event '${edge.event}'`
          );
        } else if (ev.producer !== edge.from || !(ev.consumers || []).includes(edge.to)) {
          throw new FabricSpecError(
            "FABRIC_CONTRACT_DRIFT",
            `Queue edge '${edge.from}' -> '${edge.to}' event '${edge.event}' disagrees with @bloodworker.event (producer='${ev.producer}', consumers=[${(ev.consumers || []).join(", ")}])`,
            fabric.filePath,
            edge.lineNo
          );
        }
      }

      const consumerQueues = consumerSpec.queueConsumers || [];
      const hasConsumerMatch = consumerQueues.some(
        (qc) =>
          qc.queueName === expectedProducerQueue ||
          qc.queue === expectedProducerQueue ||
          qc.queue === bindingName ||
          qc.queueName === expectedSlug ||
          qc.queue === expectedSlug
      );
      if (!hasConsumerMatch) {
        queueAlignmentWarnings.push(
          `Queue edge '${edge.from}' -> '${edge.to}' (binding '${bindingName}', queue '${expectedProducerQueue}') has no matching @bloodworker.on_queue consumer on '${edge.to}'`
        );
      }
    }
  }

  if (opts?.strict === true && queueAlignmentWarnings.length > 0) {
    throw new FabricSpecError(
      "FABRIC_QUEUE_ALIGNMENT",
      queueAlignmentWarnings.join("; "),
      fabric.filePath
    );
  }

  for (const ev of fabric.events || []) {
    if (!serviceMap.has(ev.producer)) {
      throw new FabricSpecError(
        "FABRIC_CONTRACT_DRIFT",
        `@bloodworker.event '${ev.name}' producer '${ev.producer}' is not declared in fabric.blood`,
        fabric.filePath,
        ev.lineNo
      );
    }
    for (const consumer of ev.consumers || []) {
      if (!serviceMap.has(consumer)) {
        throw new FabricSpecError(
          "FABRIC_CONTRACT_DRIFT",
          `@bloodworker.event '${ev.name}' consumer '${consumer}' is not declared in fabric.blood`,
          fabric.filePath,
          ev.lineNo
        );
      }
      // If the consumer explicitly declares an event handler route for this event name, check field compatibility
      const consumerSpec = specs.get(consumer);
      const eventSlug = ev.name.replace(/[^a-zA-Z0-9]/g, "_").toLowerCase();
      const matchingEventRoute = (consumerSpec.routes || []).find(
        (r) =>
          r.pattern.includes(`/events/${ev.name}`) ||
          r.id === `on_${eventSlug}` ||
          r.id === eventSlug
      );
      if (matchingEventRoute && ev.payloadFields && ev.payloadFields.length > 0) {
        const producedFields = new Set(ev.payloadFields.map((f) => f.name));
        for (const rule of matchingEventRoute.validates || []) {
          if (!rule.optional && !producedFields.has(rule.field)) {
            throw new FabricSpecError(
              "FABRIC_CONTRACT_DRIFT",
              `Event '${ev.name}' consumer '${consumer}' route '${matchingEventRoute.method} ${matchingEventRoute.pattern}' requires field '${rule.field}' missing from event payload`,
              consumerSpec.filePath,
              matchingEventRoute.lineNo
            );
          }
        }
      }
    }
  }

  for (const [svcName, spec] of specs.entries()) {
    for (const dep of spec.serviceDeps || []) {
      if (!serviceMap.has(dep.service)) {
        throw new FabricSpecError(
          "FABRIC_CONTRACT_DRIFT",
          `Service '${svcName}' depends on unknown service '${dep.service}' (not declared in fabric.blood)`,
          spec.filePath,
          dep.lineNo
        );
      }
    }

    // Static cross-service RPC call check: verify every literal bw_rpc_mutate / bw_rpc_query call
    // (across service.blood and src/*.blood, stripping comments) targets a declared RPC edge binding,
    // a valid relative route on the target service (no '?' query strings), and a compatible HTTP method/scope.
    if (spec.filePath && fs.existsSync(spec.filePath)) {
      const filesToScan = [{ file: spec.filePath, raw: fs.readFileSync(spec.filePath, "utf8") }];
      const extraSrcDir = path.join(path.dirname(spec.filePath), "src");
      if (fs.existsSync(extraSrcDir) && fs.statSync(extraSrcDir).isDirectory()) {
        for (const entry of fs.readdirSync(extraSrcDir).sort()) {
          if (entry.endsWith(".blood")) {
            const p = path.join(extraSrcDir, entry);
            filesToScan.push({ file: p, raw: fs.readFileSync(p, "utf8") });
          }
        }
      }
      const stripComments = (text) => {
        let out = "";
        let inStr = false;
        let esc = false;
        let inLine = false;
        let inBlock = false;
        for (let ci = 0; ci < text.length; ci++) {
          const ch = text[ci];
          const nx = text[ci + 1];
          if (inLine) {
            if (ch === "\n") { inLine = false; out += "\n"; }
            continue;
          }
          if (inBlock) {
            if (ch === "*" && nx === "/") { inBlock = false; ci++; }
            else if (ch === "\n") out += "\n";
            continue;
          }
          if (inStr) {
            out += ch;
            if (esc) esc = false;
            else if (ch === "\\") esc = true;
            else if (ch === '"') inStr = false;
            continue;
          }
          if (ch === "/" && nx === "/") { inLine = true; ci++; continue; }
          if (ch === "/" && nx === "*") { inBlock = true; ci++; continue; }
          if (ch === '"') { inStr = true; out += ch; continue; }
          out += ch;
        }
        return out;
      };
      const outEdgesByBinding = new Map();
      for (const edge of fabric.edges || []) {
        if (edge.from === svcName && edge.via === "rpc") {
          if (!outEdgesByBinding.has(edge.binding)) outEdgesByBinding.set(edge.binding, []);
          outEdgesByBinding.get(edge.binding).push(edge);
        }
      }
      const rpcRe = /\b(bw_rpc_mutate|bw_rpc_query)\s*\(\s*"([^"]+)"\s*,\s*"([^"]*)"/g;
      for (const scanItem of filesToScan) {
        const src = stripComments(scanItem.raw);
        rpcRe.lastIndex = 0;
        let m;
        while ((m = rpcRe.exec(src)) !== null) {
          const fnName = m[1];
          const binding = m[2];
          const rawPath = m[3];
          const lineNo = src.slice(0, m.index).split("\n").length;
          if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\//i.test(rawPath)) {
            throw new FabricSpecError(
              "FABRIC_RPC_ACTION_INVALID",
              `Service '${svcName}' passes HTTP method prefix in ${fnName}("${binding}", "${rawPath}") — use bare path '${rawPath.replace(/^[A-Z]+\s+/i, "")}'`,
              scanItem.file,
              lineNo
            );
          }
          if (rawPath.includes("?")) {
            throw new FabricSpecError(
              "FABRIC_RPC_ACTION_INVALID",
              `Service '${svcName}' passes query string in ${fnName}("${binding}", "${rawPath}") — pass bare path '${rawPath.split("?")[0]}' and supply query params in the JSON payload`,
              scanItem.file,
              lineNo
            );
          }
          if (!rawPath || !rawPath.startsWith("/") || /\s/.test(rawPath)) {
            throw new FabricSpecError(
              "FABRIC_RPC_ACTION_INVALID",
              `Service '${svcName}' passes invalid RPC path '${rawPath}' in ${fnName}("${binding}", ...) — expected a relative path starting with '/'`,
              scanItem.file,
              lineNo
            );
          }
          const edgesForBinding = outEdgesByBinding.get(binding);
          const depMatch = (spec.serviceDeps || []).find((d) => d.binding === binding);
          if ((!edgesForBinding || edgesForBinding.length === 0) && !depMatch) {
            throw new FabricSpecError(
              "FABRIC_RPC_BINDING_UNDECLARED",
              `Service '${svcName}' calls ${fnName}("${binding}", "${rawPath}") but no @bloodworker.edge from="${svcName}" via="rpc" binding="${binding}" is declared in fabric.blood`,
              scanItem.file,
              lineNo
            );
          }
          const callSegs = rawPath.split("/").filter(Boolean);
          const targetSvcName =
            edgesForBinding && edgesForBinding.length > 0 ? edgesForBinding[0].to : depMatch?.service;
          const targetSpec = targetSvcName ? specs.get(targetSvcName) : null;
          if (targetSpec && Array.isArray(targetSpec.routes) && targetSpec.routes.length > 0) {
            const matchingRoutes = targetSpec.routes.filter((r) => {
              const patSegs = String(r.pattern || "").split("/").filter(Boolean);
              if (patSegs.length !== callSegs.length) return false;
              return patSegs.every((pSeg, idx) => {
                const cSeg = callSegs[idx];
                if (pSeg.startsWith("{") && pSeg.endsWith("}")) return true;
                if (cSeg.includes("${")) return true;
                return pSeg === cSeg;
              });
            });
            if (matchingRoutes.length === 0) {
              throw new FabricSpecError(
                "FABRIC_CONTRACT_DRIFT",
                `Service '${svcName}' calls ${fnName}("${binding}", "${rawPath}") but target service '${targetSvcName}' declares no matching route`,
                scanItem.file,
                lineNo
              );
            }
            if (fnName === "bw_rpc_query") {
              const hasReadRoute = matchingRoutes.some((r) => r.method === "GET" || r.method === "HEAD" || r.method === "OPTIONS");
              if (!hasReadRoute) {
                throw new FabricSpecError(
                  "FABRIC_RPC_METHOD_MISMATCH",
                  `Service '${svcName}' calls read-only bw_rpc_query("${binding}", "${rawPath}") against non-GET route(s) [${matchingRoutes.map((r) => `${r.method} ${r.pattern}`).join(", ")}] on '${targetSvcName}' — use bw_rpc_mutate(...) instead`,
                  scanItem.file,
                  lineNo
                );
              }
            } else if (fnName === "bw_rpc_mutate") {
              const hasMutRoute = matchingRoutes.some((r) => r.method !== "GET" && r.method !== "HEAD" && r.method !== "OPTIONS");
              if (!hasMutRoute) {
                throw new FabricSpecError(
                  "FABRIC_RPC_METHOD_MISMATCH",
                  `Service '${svcName}' calls bw_rpc_mutate("${binding}", "${rawPath}") against read-only GET route(s) [${matchingRoutes.map((r) => `${r.method} ${r.pattern}`).join(", ")}] on '${targetSvcName}' — use bw_rpc_query(...) instead`,
                  scanItem.file,
                  lineNo
                );
              }
              if (edgesForBinding && edgesForBinding.length > 0) {
                const hasWriteEdgeScope = edgesForBinding.some((e) => {
                  if (!e.scopes || e.scopes.length === 0) return true;
                  return e.scopes.some((sc) => {
                    const low = String(sc).toLowerCase();
                    return (
                      low === "mutating" ||
                      low === "mutate" ||
                      low === "standard" ||
                      low === "admin" ||
                      low === "write" ||
                      low === "destructive" ||
                      low === "*" ||
                      low.includes(":write") ||
                      low.includes(":mutate") ||
                      low.includes(":mutating") ||
                      low.includes(":admin") ||
                      low.includes(":destructive")
                    );
                  });
                });
                if (!hasWriteEdgeScope) {
                  throw new FabricSpecError(
                    "FABRIC_SCOPE_TIER_MISMATCH",
                    `Service '${svcName}' calls bw_rpc_mutate("${binding}", "${rawPath}") but edge '${svcName}->${targetSvcName}' only grants read-only scopes (${edgesForBinding.flatMap((e) => e.scopes || []).join(", ")})`,
                    scanItem.file,
                    lineNo
                  );
                }
              }
            }
          }
        }
      }
    }
  }

  // Gate 4: Strict binding isolation
  // Every private storage binding (D1, KV, R2, Hyperdrive, Vectorize) and private DO/Secret
  // MUST belong strictly to one service — no cross-service direct DB/KV/R2/DO/Secret binding!
  const privateBindingOwners = new Map(); // bindingName -> { service, kind, filePath, lineNo }
  const servicePrefixes = new Map();
  for (const svc of fabric.services) {
    servicePrefixes.set(svc.name, `${svc.name.toUpperCase().replace(/-/g, "_")}_`);
  }

  for (const svc of fabric.services) {
    const spec = specs.get(svc.name);
    const ownPrefix = servicePrefixes.get(svc.name);

    for (const b of spec.bindings || []) {
      if (!PRIVATE_STORAGE_KINDS.has(b.kind)) continue;

      const existing = privateBindingOwners.get(b.name);
      if (existing && existing.service !== svc.name) {
        throw new FabricSpecError(
          "FABRIC_BINDING_ISOLATION",
          `Strict binding isolation violation: service '${svc.name}' binds private ${b.kind.toUpperCase()} resource '${b.name}' already owned by '${existing.service}' (use zero-hop WorkerEntrypoint RPC instead of sharing storage bindings)`,
          spec.filePath,
          b.lineNo
        );
      }
      privateBindingOwners.set(b.name, {
        service: svc.name,
        kind: b.kind,
        filePath: spec.filePath,
        lineNo: b.lineNo,
      });

      // Reject explicit cross-service storage binding names (e.g. auth binding BILLING_DB or REALTIME_KV)
      for (const [otherSvc, otherPrefix] of servicePrefixes.entries()) {
        if (otherSvc === svc.name) continue;
        if (b.name.startsWith(otherPrefix) && !b.name.startsWith(ownPrefix)) {
          throw new FabricSpecError(
            "FABRIC_BINDING_ISOLATION",
            `Strict binding isolation violation: service '${svc.name}' attempts to bind directly to '${otherSvc}' private ${b.kind.toUpperCase()} resource '${b.name}'`,
            spec.filePath,
            b.lineNo
          );
        }
      }
    }

    // Also guard against direct cross-service private secrets (e.g., auth binding BILLING_DB_SECRET)
    for (const sec of spec.secretMeta || []) {
      for (const [otherSvc, otherPrefix] of servicePrefixes.entries()) {
        if (otherSvc === svc.name) continue;
        if (sec.name.startsWith(otherPrefix) && !sec.name.startsWith(ownPrefix)) {
          throw new FabricSpecError(
            "FABRIC_BINDING_ISOLATION",
            `Strict binding isolation violation: service '${svc.name}' attempts to bind directly to '${otherSvc}' private secret '${sec.name}'`,
            spec.filePath
          );
        }
      }
    }
  }

  // Gate 5: Saga compensation liveness
  for (const saga of fabric.sagas || []) {
    const compByService = new Map();
    for (const comp of saga.compensations || []) {
      if (!serviceMap.has(comp.service)) {
        throw new FabricSpecError(
          "FABRIC_CONTRACT_DRIFT",
          `Saga '${saga.name}' compensation '${comp.raw}' references unknown service '${comp.service}'`,
          fabric.filePath,
          saga.lineNo
        );
      }
      if (!compByService.has(comp.service)) compByService.set(comp.service, []);
      compByService.get(comp.service).push(comp.action);
    }

    for (const step of saga.steps || []) {
      if (!serviceMap.has(step.service)) {
        throw new FabricSpecError(
          "FABRIC_CONTRACT_DRIFT",
          `Saga '${saga.name}' step '${step.raw}' references unknown service '${step.service}'`,
          fabric.filePath,
          saga.lineNo
        );
      }
      const targetSpec = specs.get(step.service);
      const exactRoute = (targetSpec.routes || []).find(
        (r) => r.id === step.action || r.handlerName === `handle_${step.action}`
      );
      const isMutating = exactRoute
        ? exactRoute.tier !== "read_only" || Boolean(exactRoute.mutation)
        : !READ_ONLY_ACTION_RE.test(step.action);

      if (!isMutating) continue;

      const serviceComps = compByService.get(step.service) || [];
      const hasExplicitCompensation = serviceComps.some((act) => act !== step.action);
      const hasReversibleMutation = exactRoute
        ? Boolean(exactRoute.mutation && exactRoute.mutation.reversible === true)
        : (targetSpec.routes || []).some((r) => Boolean(r.mutation && r.mutation.reversible === true));

      if (!hasExplicitCompensation && !hasReversibleMutation) {
        throw new FabricSpecError(
          "FABRIC_SAGA_UNCOMPENSATED",
          `Saga '${saga.name}' mutating step '${step.raw}' has no matching compensation entry and target service '${step.service}' declares no reversible=true mutation`,
          fabric.filePath,
          saga.lineNo
        );
      }
    }
  }

  // Build deterministic zero-hop Service Bindings map (deduplicated by binding+service for wrangler.jsonc)
  // AND preserve EVERY declared RPC operation in serviceEdgesMap (multi-op shared bindings, FAB-13).
  const serviceBindingsMap = {};
  const serviceEdgesMap = {};
  for (const svc of fabric.services) {
    const bindings = [];
    const bindingByName = new Map();
    const seenBindingPairs = new Set();
    const approvedEdges = [];
    const seenEdgeOps = new Set();

    for (const edge of fabric.edges || []) {
      if (edge.from !== svc.name || edge.via !== "rpc") continue;
      const bindingName = edge.binding || defaultRpcBindingName(edge.to);
      const existingSvcForBinding = bindingByName.get(bindingName);
      if (existingSvcForBinding && existingSvcForBinding !== edge.to) {
        throw new FabricSpecError(
          "FABRIC_BINDING_CONFLICT",
          `Service '${svc.name}' maps RPC binding '${bindingName}' to conflicting targets '${existingSvcForBinding}' and '${edge.to}'`,
          fabric.filePath,
          edge.lineNo
        );
      }
      bindingByName.set(bindingName, edge.to);

      const pairKey = `${bindingName}\0${edge.to}`;
      if (!seenBindingPairs.has(pairKey)) {
        seenBindingPairs.add(pairKey);
        bindings.push({
          binding: bindingName,
          service: edge.to,
          entrypoint: "BwRpcEntrypoint",
          via: "rpc",
          route: edge.route || null,
          routes: edge.route ? [edge.route] : [],
          scopes: [...(edge.scopes || [])],
          maxHops: edge.maxHops ?? 4,
        });
      } else {
        const existingBinding = bindings.find((b) => b.binding === bindingName && b.service === edge.to);
        if (existingBinding) {
          if (edge.route && !existingBinding.routes.includes(edge.route)) {
            existingBinding.routes.push(edge.route);
          }
          for (const sc of edge.scopes || []) {
            if (!existingBinding.scopes.includes(sc)) existingBinding.scopes.push(sc);
          }
          if (typeof edge.maxHops === "number") {
            existingBinding.maxHops = Math.max(existingBinding.maxHops, edge.maxHops);
          }
        }
      }

      const routeMeta = matchedEdgeRouteMeta.get(edge);
      if (routeMeta) {
        const opKey = `${bindingName}\0${edge.to}\0${routeMeta.parsedRoute.method}\0${routeMeta.parsedRoute.pattern}`;
        if (!seenEdgeOps.has(opKey)) {
          seenEdgeOps.add(opKey);
          approvedEdges.push({
            binding: bindingName,
            service: edge.to,
            method: routeMeta.parsedRoute.method,
            pathPattern: routeMeta.parsedRoute.pattern,
            route: `${routeMeta.parsedRoute.method} ${routeMeta.parsedRoute.pattern}`,
            scopes: [...(edge.scopes || [])],
            maxHops: edge.maxHops ?? 4,
            cost: edge.cost ?? routeMeta.matchedRoute?.cost ?? 1,
          });
        }
      } else {
        // Expand wildcard RPC edge (!edge.route) into explicit approvedRpcEdges filtered by edge.scopes
        // so runtime enforces max_hops, cost, and least-privilege scopes on every wildcard edge.
        const targetSpec = specs.get(edge.to);
        const edgeScopes = edge.scopes || [];
        const edgeGrantsWrite =
          edgeScopes.length === 0 ||
          edgeScopes.some((sc) => {
            const low = String(sc).toLowerCase();
            return (
              low === "standard" ||
              low === "write" ||
              low === "mutating" ||
              low === "mutate" ||
              low === "admin" ||
              low === "destructive" ||
              low === "*" ||
              low.endsWith(":write") ||
              low.endsWith(".write") ||
              low.endsWith(":mutate") ||
              low.endsWith(".mutate") ||
              low.endsWith(":mutating") ||
              low.endsWith(".mutating") ||
              low.endsWith(":delete") ||
              low.endsWith(".delete") ||
              low.endsWith(":admin") ||
              low.endsWith(".admin") ||
              low.endsWith(":destructive") ||
              low.endsWith(".destructive")
            );
          });
        for (const tr of targetSpec?.routes || []) {
          const isReadRoute = tr.method === "GET" || tr.method === "HEAD" || tr.method === "OPTIONS";
          if (!isReadRoute && !edgeGrantsWrite) continue;
          const opKey = `${bindingName}\0${edge.to}\0${tr.method}\0${tr.pattern}`;
          if (!seenEdgeOps.has(opKey)) {
            seenEdgeOps.add(opKey);
            approvedEdges.push({
              binding: bindingName,
              service: edge.to,
              method: tr.method,
              pathPattern: tr.pattern,
              route: `${tr.method} ${tr.pattern}`,
              scopes: [...edgeScopes],
              maxHops: edge.maxHops ?? 4,
              cost: edge.cost ?? tr.cost ?? 1,
            });
          }
        }
      }
    }

    const spec = specs.get(svc.name);
    for (const dep of spec.serviceDeps || []) {
      const bindingName = dep.binding || defaultRpcBindingName(dep.service);
      const existingSvcForBinding = bindingByName.get(bindingName);
      if (existingSvcForBinding && existingSvcForBinding !== dep.service) {
        throw new FabricSpecError(
          "FABRIC_BINDING_CONFLICT",
          `Service '${svc.name}' maps @bloodworker.use binding '${bindingName}' to '${dep.service}', conflicting with edge target '${existingSvcForBinding}'`,
          spec.filePath,
          dep.lineNo
        );
      }
      bindingByName.set(bindingName, dep.service);
      const pairKey = `${bindingName}\0${dep.service}`;
      if (seenBindingPairs.has(pairKey)) continue;
      seenBindingPairs.add(pairKey);
      bindings.push({
        binding: bindingName,
        service: dep.service,
        entrypoint: "BwRpcEntrypoint",
        via: "rpc",
        route: null,
        routes: [],
        scopes: [],
        maxHops: 4,
      });
    }

    serviceBindingsMap[svc.name] = bindings;
    serviceEdgesMap[svc.name] = approvedEdges;
  }

  return {
    ok: true,
    deployOrder,
    serviceBindingsMap,
    serviceEdgesMap,
    checks: {
      zeroHopNetworking: { ok: true, rpcEdges: (fabric.edges || []).filter((e) => e.via === "rpc").length, queueEdges: (fabric.edges || []).filter((e) => e.via === "queue").length },
      cycles: { ok: true, deployOrder },
      contractDrift: { ok: true, servicesVerified: fabric.services.length, eventsVerified: (fabric.events || []).length },
      bindingIsolation: { ok: true, privateBindingsVerified: privateBindingOwners.size },
      sagaLiveness: { ok: true, sagasVerified: (fabric.sagas || []).length },
      queueAlignment: { ok: queueAlignmentWarnings.length === 0, warnings: queueAlignmentWarnings },
    },
  };
}

export function loadFabricAndSpecs(targetDir) {
  const { fabricFile, rootDir } = resolveFabricEntry(targetDir);
  const fabricSource = fs.readFileSync(fabricFile, "utf8");
  const fabric = parseFabricBlood(fabricSource, fabricFile, rootDir);

  const serviceSpecsMap = new Map();
  for (const svc of fabric.services) {
    const { serviceFile, serviceDir } = resolveServiceEntry(svc.absPath);
    const src = fs.readFileSync(serviceFile, "utf8");
    const spec = parseBloodSpec(src, serviceFile, serviceDir);
    if (spec.name !== svc.name) {
      throw new FabricSpecError(
        "FABRIC_CONTRACT_DRIFT",
        `Service at '${svc.path}' declares @bloodworker.service name="${spec.name}" which does not match fabric.blood service_ref name="${svc.name}"`,
        serviceFile
      );
    }
    serviceSpecsMap.set(svc.name, spec);
  }

  return { fabric, serviceSpecsMap };
}

function writeAtomicSync(targetPath, content) {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, content);
  fs.renameSync(tmpPath, targetPath);
}

function stripJsoncLineComments(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
}

function injectServiceBindingsIntoWrangler(outDir, serviceName, serviceBindings, extraMeta = {}) {
  const baseWranglerPath = path.join(outDir, "wrangler.jsonc");
  if (!fs.existsSync(baseWranglerPath)) return null;
  const raw = fs.readFileSync(baseWranglerPath, "utf8");
  const cfg = JSON.parse(stripJsoncLineComments(raw));
  const workerName = extraMeta.workerName || serviceName;
  if (workerName) cfg.name = workerName;

  const dedupedServices = [];
  const seenSvcPairs = new Set();
  for (const b of serviceBindings) {
    const key = `${b.binding}\0${b.service}`;
    if (seenSvcPairs.has(key)) continue;
    seenSvcPairs.add(key);
    dedupedServices.push({
      binding: b.binding,
      service: b.service,
      entrypoint: b.entrypoint || "BwRpcEntrypoint",
    });
  }
  const approvedRpcEdges = Array.isArray(extraMeta.approvedRpcEdges) ? extraMeta.approvedRpcEdges : [];
  const inboundRpcEdges = Array.isArray(extraMeta.inboundRpcEdges) ? extraMeta.inboundRpcEdges : [];

  cfg.vars = {
    ...(cfg.vars || {}),
    BLOODWORKER_SERVICE_NAME: serviceName,
    BLOODWORKER_FABRIC_TRANSPORT: "service_binding_rpc",
    ...(extraMeta.spec?.profile && extraMeta.spec.profile !== "legacy" ? { BLOODWORKER_PROFILE: extraMeta.spec.profile } : {}),
    ...(extraMeta.envName && extraMeta.envName !== "prod" ? { BLOODWORKER_ENV: extraMeta.envName } : {}),
  };

  if (dedupedServices.length > 0) {
    cfg.services = dedupedServices;
  }

  const wranglerFileName = extraMeta.wranglerFileName || "wrangler.jsonc";
  const wranglerPath = path.join(outDir, wranglerFileName);
  writeAtomicSync(
    wranglerPath,
    `// Auto-generated by bloodworker fabric (v${BLOODWORKER_VERSION}) — zero-hop Service Bindings wired\n${JSON.stringify(cfg, null, 2)}\n`
  );

  // Re-emit worker.ts with approvedRpcEdges when building the base worker artifact
  if (wranglerFileName === "wrangler.jsonc" && extraMeta.spec) {
    const workerPath = path.join(outDir, "worker.ts");
    if (fs.existsSync(workerPath)) {
      const hasExtMiddleware = fs.existsSync(path.join(outDir, "ext", "middleware.ts"));
      const logicalByBinding = new Map(
        serviceBindings.map((b) => [b.binding, b.targetServiceLogical || b.service])
      );
      const workerSpec = {
        ...extraMeta.spec,
        serviceDeps:
          dedupedServices.length > 0
            ? dedupedServices.map((s) => ({
                service: logicalByBinding.get(s.binding) || s.service,
                binding: s.binding,
              }))
            : extraMeta.spec.serviceDeps || [],
      };
      writeAtomicSync(
        workerPath,
        generateWorkerTs(workerSpec, {
          includeFabricRpc: true,
          hasExtMiddleware,
          hasExtJobs: fs.existsSync(path.join(outDir, "ext", "jobs.ts")),
          approvedRpcEdges,
          inboundRpcEdges,
          ...(Array.isArray(extraMeta.workflows) && extraMeta.workflows.length > 0
            ? { workflows: extraMeta.workflows }
            : {}),
        })
      );
    }
  }

  let localWranglerPath = null;
  if (wranglerFileName === "wrangler.jsonc") {
    const candidateLocalPath = path.join(outDir, "wrangler.local.jsonc");
    if (fs.existsSync(candidateLocalPath)) {
      const localRaw = fs.readFileSync(candidateLocalPath, "utf8");
      const localCfg = JSON.parse(stripJsoncLineComments(localRaw));
      if (workerName) localCfg.name = workerName;
      localCfg.vars = {
        ...(localCfg.vars || {}),
        BLOODWORKER_SERVICE_NAME: serviceName,
        BLOODWORKER_FABRIC_TRANSPORT: "service_binding_rpc",
        ...(extraMeta.spec?.profile && extraMeta.spec.profile !== "legacy" ? { BLOODWORKER_PROFILE: extraMeta.spec.profile } : {}),
        ...(extraMeta.envName && extraMeta.envName !== "prod" ? { BLOODWORKER_ENV: extraMeta.envName } : {}),
      };
      if (dedupedServices.length > 0) {
        localCfg.services = dedupedServices;
      }
      writeAtomicSync(
        candidateLocalPath,
        `// Auto-generated local-dev config by bloodworker fabric (v${BLOODWORKER_VERSION}) — zero-hop Service Bindings wired (omits top-level "ai" for offline Wrangler v4 dev fallback)\n${JSON.stringify(localCfg, null, 2)}\n`
      );
      localWranglerPath = candidateLocalPath;
    }
  }

  const cfConfigFileName = extraMeta.cfConfigFileName || "cloudflare.config.ts";
  const cfConfigPath = path.join(outDir, cfConfigFileName);
  let cfConfigSrc = "";
  if (extraMeta.spec) {
    cfConfigSrc = generateCloudflareConfigTs(extraMeta.spec, outDir, {
      env: extraMeta.envName || "prod",
      includeFabricRpc: true,
      serviceBindings: cfg.services || [],
    });
  } else {
    const svcEnvLines = (cfg.services || []).map(
      (s) => `      ${s.binding}: bindings.worker({ worker: ${JSON.stringify(s.service)}, entrypoint: ${JSON.stringify(s.entrypoint || "BwRpcEntrypoint")} }),`
    );
    cfConfigSrc =
      `// Auto-generated by bloodworker fabric (v${BLOODWORKER_VERSION})\n` +
      `import { bindings, defineConfig, exports } from "cf/config";\n` +
      `import * as entrypoint from "./worker.ts" with { type: "cf-worker" };\n\n` +
      `export default defineConfig({\n` +
      `  worker: {\n` +
      `    name: ${JSON.stringify(workerName)},\n` +
      `    compatibilityDate: "2025-12-01",\n` +
      `    entrypoint,\n` +
      `    exports: {\n` +
      `      BwServiceDO: exports.durableObject({ storage: "sqlite" }),\n` +
      `      BwRpcEntrypoint: exports.workerEntrypoint(),\n` +
      `    },\n` +
      `    env: {\n` +
      `      BLOODWORKER_DEV_MODE: bindings.text("false"),\n` +
      `      BLOODWORKER_SERVICE_NAME: bindings.text(${JSON.stringify(serviceName)}),\n` +
      `${svcEnvLines.join("\n")}${svcEnvLines.length > 0 ? "\n" : ""}` +
      `    },\n` +
      `  },\n` +
      `});\n`;
  }
  cfConfigSrc +=
    `\nexport const fabricCloudflareConfig = ${JSON.stringify(
      {
        service: serviceName,
        workerName,
        transport: "service_binding_rpc",
        entrypoint: "BwRpcEntrypoint",
        serviceBindings: cfg.services || [],
        approvedRpcEdges,
        publicRoute: extraMeta.publicRoute || null,
      },
      null,
      2
    )} as const;\n`;
  writeAtomicSync(cfConfigPath, cfConfigSrc);

  return { wranglerPath, localWranglerPath, cfConfigPath, cfg };
}

/**
 * Parses `fabric.blood` + every service, runs static mesh verification, builds every
 * service in topological order (callees first), wires Service Bindings into `wrangler.jsonc`
 * and `cloudflare.config.ts`, and writes `.bw/fabric-manifest.json`.
 */
function tryCompileBw22FabricWorkflows(fabric, opts = {}) {
  const hasWorkflows = Array.isArray(fabric?.workflows) && fabric.workflows.length > 0;
  if (!hasWorkflows && opts.profile !== "verified") {
    return { active: false, compRes: null, byService: () => [] };
  }
  const compRes = compileFabricGraph(fabric.rootDir, {
    ...(opts.profile ? { profile: opts.profile } : {}),
  });
  return {
    active: hasWorkflows || Boolean(compRes?.graph?.workflows?.length),
    compRes,
    byService: (/** @type {string} */ svcName) =>
      compRes?.graph ? toPrintedWorkflowSpecs(compRes.graph, svcName) : [],
  };
}

export function buildAndWireFabricGraph(targetDir = ".", opts = {}) {
  const { fabric, serviceSpecsMap } = loadFabricAndSpecs(targetDir);
  const contracts = verifyFabricContracts(fabric, serviceSpecsMap, { strict: Boolean(opts.strict) });
  const serviceRefMap = new Map(fabric.services.map((s) => [s.name, s]));
  const bw22Wf = tryCompileBw22FabricWorkflows(fabric, opts);
  if (bw22Wf.active && bw22Wf.compRes && !bw22Wf.compRes.ok) {
    const first = bw22Wf.compRes.diagnostics?.[0];
    throw new FabricSpecError(
      first?.code || "BW_FABRIC_COMPILE_FAILED",
      first?.repair || `Fabric workflow check failed: ${(bw22Wf.compRes.blockers || []).join(", ")}`,
      fabric.filePath,
      first?.location?.line || 1
    );
  }

  const builtServices = [];
  for (const svcName of contracts.deployOrder) {
    const ref = serviceRefMap.get(svcName);
    const bindings = contracts.serviceBindingsMap[svcName] || [];
    const build = buildService(ref.absPath, {
      quiet: opts.quiet ?? true,
      fast: Boolean(opts.fast),
      strict: Boolean(opts.strict),
      dead: Boolean(opts.dead),
      includeFabricRpc: true,
      allowedRpcBindings: new Set(bindings.map((b) => b.binding).filter(Boolean)),
    });
    const approvedRpcEdges = contracts.serviceEdgesMap[svcName] || [];
    const inboundRpcEdges = (fabric.edges || []).filter((e) => e.via === "rpc" && e.to === svcName);
    const publicRoute =
      fabric.domain && ref.publicPrefix ? `${fabric.domain}${ref.publicPrefix}/*` : null;
    const wired = injectServiceBindingsIntoWrangler(build.outDir, svcName, bindings, {
      workerName: svcName,
      publicRoute,
      spec: build.spec,
      approvedRpcEdges,
      inboundRpcEdges,
      workflows: bw22Wf.byService(svcName),
    });
    builtServices.push({
      service: svcName,
      version: build.spec.version,
      outDir: build.outDir,
      wranglerConfig: wired?.wranglerPath || path.join(build.outDir, "wrangler.jsonc"),
      cloudflareConfig: wired?.cfConfigPath || path.join(build.outDir, "cloudflare.config.ts"),
      wasmOutPath: build.wasmOutPath,
      wasmBytes: build.wasmBytes,
      wasmGzipBytes: build.wasmGzipBytes,
      withinWasmBudget: build.withinWasmBudget,
      serviceBindings: bindings,
      approvedRpcEdges,
      publicRoute,
    });
  }

  const bloodworkerDir = path.join(fabric.rootDir, ".bw");
  fs.mkdirSync(bloodworkerDir, { recursive: true });
  const manifestPath = path.join(bloodworkerDir, "fabric-manifest.json");
  const manifest = {
    ok: true,
    timestamp: new Date().toISOString(),
    bloodworkerVersion: BLOODWORKER_VERSION,
    fabric: fabric.name,
    version: fabric.version,
    domain: fabric.domain,
    tenantKey: fabric.tenantKey,
    deployOrder: contracts.deployOrder,
    serviceBindingsMap: contracts.serviceBindingsMap,
    serviceEdgesMap: contracts.serviceEdgesMap,
    checks: contracts.checks,
    services: builtServices,
  };
  writeAtomicSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  return {
    ok: true,
    fabric,
    deployOrder: contracts.deployOrder,
    serviceBindingsMap: contracts.serviceBindingsMap,
    serviceEdgesMap: contracts.serviceEdgesMap,
    checks: contracts.checks,
    services: builtServices,
    manifest,
    manifestPath,
  };
}

export function buildFabricWorkspace(targetDir = ".", opts = {}) {
  return buildAndWireFabricGraph(targetDir, opts);
}

/**
 * Runs static multi-service contract verification AND full formal Blood verification
 * (`verifyService`) on every service in topological order, writing `.bw/fabric-verify-report.json`.
 */
export function verifyFabricWorkspace(targetDir = ".", opts = {}) {
  const started = Date.now();
  const { fabric, serviceSpecsMap } = loadFabricAndSpecs(targetDir);
  const contracts = verifyFabricContracts(fabric, serviceSpecsMap, { strict: Boolean(opts.strict) });
  const serviceRefMap = new Map(fabric.services.map((s) => [s.name, s]));
  const bw22Wf = tryCompileBw22FabricWorkflows(fabric, opts);
  if (bw22Wf.active && bw22Wf.compRes && !bw22Wf.compRes.ok) {
    const first = bw22Wf.compRes.diagnostics?.[0];
    throw new FabricSpecError(
      first?.code || "BW_FABRIC_COMPILE_FAILED",
      first?.repair || `Fabric workflow check failed: ${(bw22Wf.compRes.blockers || []).join(", ")}`,
      fabric.filePath,
      first?.location?.line || 1
    );
  }

  const verifiedServices = [];
  for (const svcName of contracts.deployOrder) {
    const ref = serviceRefMap.get(svcName);
    const { build, report } = verifyService(ref.absPath, {
      quiet: opts.quiet ?? true,
      e2e: Boolean(opts.e2e || opts.ui),
      strict: Boolean(opts.strict),
      ui: Boolean(opts.ui),
    });
    const bindings = contracts.serviceBindingsMap[svcName] || [];
    const approvedRpcEdges = contracts.serviceEdgesMap[svcName] || [];
    const inboundRpcEdges = (fabric.edges || []).filter((e) => e.via === "rpc" && e.to === svcName);
    const publicRoute =
      fabric.domain && ref.publicPrefix ? `${fabric.domain}${ref.publicPrefix}/*` : null;
    const wired = injectServiceBindingsIntoWrangler(build.outDir, svcName, bindings, {
      workerName: svcName,
      publicRoute,
      spec: build.spec,
      approvedRpcEdges,
      inboundRpcEdges,
      workflows: bw22Wf.byService(svcName),
    });
    verifiedServices.push({
      service: svcName,
      version: build.spec.version,
      outDir: build.outDir,
      wranglerConfig: wired?.wranglerPath || path.join(build.outDir, "wrangler.jsonc"),
      serviceBindings: bindings,
      approvedRpcEdges,
      publicRoute,
      report,
    });
  }

  const report = {
    ok: true,
    timestamp: new Date().toISOString(),
    durationMs: Date.now() - started,
    fabric: fabric.name,
    version: fabric.version,
    domain: fabric.domain,
    deployOrder: contracts.deployOrder,
    serviceBindingsMap: contracts.serviceBindingsMap,
    serviceEdgesMap: contracts.serviceEdgesMap,
    checks: contracts.checks,
    staticChecks: {
      ok: true,
      mode: "static_and_per_service",
      servicesCount: verifiedServices.length,
    },
    services: verifiedServices.map((s) => ({
      service: s.service,
      version: s.version,
      bloodCheck: s.report.bloodCheck,
      bloodLint: s.report.bloodLint,
      bloodTest: { passed: s.report.bloodTest.passed, failed: s.report.bloodTest.failed },
      wasm: s.report.wasm,
      serviceBindings: s.serviceBindings,
      approvedRpcEdges: s.approvedRpcEdges,
      publicRoute: s.publicRoute,
    })),
  };

  const bloodworkerDir = path.join(fabric.rootDir, ".bw");
  fs.mkdirSync(bloodworkerDir, { recursive: true });
  const reportPath = path.join(bloodworkerDir, "fabric-verify-report.json");
  writeAtomicSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  return {
    ok: true,
    fabric,
    deployOrder: contracts.deployOrder,
    serviceBindingsMap: contracts.serviceBindingsMap,
    serviceEdgesMap: contracts.serviceEdgesMap,
    checks: contracts.checks,
    services: verifiedServices,
    report,
    reportPath,
  };
}

/**
 * Full BloodWorker 2.0 live multi-Worker Fabric verification:
 * 1. Allocates a run-isolated directory under `.bw/runs/<runId>/` (`PENDING`).
 * 2. Compiles Design IR v1 & checks `.bloodworker/design.lock`.
 * 3. Runs static verification + builds every service once, then injects Service Bindings & approved RPC edges.
 * 4. Bundles all final Worker modules and boots them TOGETHER in one local `workerd` (Miniflare) mesh.
 * 5. Verifies `/health` readiness for every peer, executes live scenarios (`scenarios.mjs`/`fabric.e2e.mjs` or
 *    declared edge probes), verifies zero unexecuted required edges, and records immutable run-isolated evidence.
 */
export async function verifyFabricWorkspaceLive(targetDir = ".", opts = {}) {
  const started = Date.now();
  const { fabric, serviceSpecsMap } = loadFabricAndSpecs(targetDir);
  const runCtx = beginVerificationRun(fabric.rootDir, {
    kind: "fabric",
    target: fabric.name,
    version: fabric.version,
    strict: Boolean(opts.strict),
    e2e: Boolean(opts.e2e || opts.ui),
  });

  let mesh = null;
  try {
    const contracts = verifyFabricContracts(fabric, serviceSpecsMap, { strict: Boolean(opts.strict) });
    const serviceRefMap = new Map(fabric.services.map((s) => [s.name, s]));
    const bw22Wf = tryCompileBw22FabricWorkflows(fabric, opts);
    if (bw22Wf.active && bw22Wf.compRes && !bw22Wf.compRes.ok) {
      const first = bw22Wf.compRes.diagnostics?.[0];
      throw new FabricSpecError(
        first?.code || "BW_FABRIC_COMPILE_FAILED",
        first?.repair || `Fabric workflow check failed: ${(bw22Wf.compRes.blockers || []).join(", ")}`,
        fabric.filePath,
        first?.location?.line || 1
      );
    }
    const bw22Graph = bw22Wf.compRes?.graph || null;
    const bw22Plan = bw22Graph ? deriveObligationPlan(bw22Graph, { rootDir: fabric.rootDir }).plan : null;

    // G0: Design IR v1 + lock + capabilities
    let designIr = null;
    /** @type {any} */
    let lockRes = { ok: true, status: "missing", releaseAllowed: false, reasons: [] };
    const rawLockPath = path.join(fabric.rootDir, ".bloodworker", "design.lock");
    let rawLockObj = null;
    if (fs.existsSync(rawLockPath)) {
      try {
        rawLockObj = JSON.parse(fs.readFileSync(rawLockPath, "utf8"));
      } catch {
        rawLockObj = null;
      }
    }
    const pinnedDesignPubKey = opts.designPublicKey || process.env.BLOODWORKER_DESIGN_PUBLIC_KEY || null;
    if (
      bw22Graph &&
      (Boolean(pinnedDesignPubKey) || Boolean(rawLockObj && (rawLockObj.bw22Baseline || rawLockObj.designSignature)))
    ) {
      const cmp = compareAcceptedDesignBaseline(bw22Graph, bw22Plan, {
        rootDir: fabric.rootDir,
        target: opts.target || opts.env || "local",
        ...(pinnedDesignPubKey
          ? { designPublicKey: pinnedDesignPubKey }
          : rawLockObj
            ? { baselineLock: rawLockObj }
            : {}),
        requireTrustedBaseline: true,
      });
      const lockApproved = Boolean(rawLockObj && rawLockObj.status === "approved");
      lockRes = {
        ok: cmp.ok && lockApproved,
        status: rawLockObj?.status || "missing",
        releaseAllowed: cmp.ok && lockApproved,
        reasons: cmp.blockers || [],
      };
      if (!cmp.ok && (Boolean(opts.strict) || opts.profile === "verified" || Boolean(pinnedDesignPubKey))) {
        const firstDiag = cmp.diagnostics?.[0];
        throw new FabricSpecError(
          firstDiag?.code || cmp.blockers?.[0] || "BW_BASELINE_UNTRUSTED_LOCK",
          firstDiag?.repair || `Design baseline verification failed: ${(cmp.blockers || []).join(", ")}`,
          path.join(fabric.rootDir, ".bloodworker", "design.lock"),
          1
        );
      }
    } else {
      try {
        designIr = compileDesignIr(fabric.rootDir, { fabricAst: fabric, serviceSpecs: serviceSpecsMap, strict: Boolean(opts.strict) });
        lockRes = verifyDesignLock(fabric.rootDir, designIr, { requireApproved: false });
      } catch (err) {
        if (opts.strict && [...serviceSpecsMap.values()].some((s) => s.profile === "verified")) {
          throw err;
        }
        lockRes = { ok: false, status: "invalid", releaseAllowed: false, reasons: [err.message] };
      }
    }
    const requiredCaps = new Set(["do-sqlite"]);
    if ((fabric.edges || []).some((e) => e.via === "rpc")) requiredCaps.add("service-binding-rpc");
    if ((fabric.edges || []).some((e) => e.via === "queue")) requiredCaps.add("cloudflare-queue");
    for (const spec of serviceSpecsMap.values()) {
      for (const b of spec.bindings || []) {
        if (["d1", "kv", "r2", "ai", "vectorize"].includes(b.kind)) requiredCaps.add(b.kind);
      }
    }
    const capCheck = validateCapabilityRequirements([...requiredCaps], {
      requireLocalExecution: Boolean(opts.e2e || opts.ui),
      requireLocalVerification: Boolean(opts.e2e || opts.ui),
    });

    // G1 & G2: Static verification + compile + bind final graph BEFORE live mesh boot
    const verifiedServices = [];
    const artifactPaths = [];
    const hasVerifiedService = [...serviceSpecsMap.values()].some((s) => s.profile === "verified");
    for (const svcName of contracts.deployOrder) {
      const ref = serviceRefMap.get(svcName);
      const spec = serviceSpecsMap.get(svcName);
      const bindings = contracts.serviceBindingsMap[svcName] || [];
      const approvedRpcEdges = contracts.serviceEdgesMap[svcName] || [];
      const inboundRpcEdges = (fabric.edges || []).filter((e) => e.via === "rpc" && e.to === svcName);
      const publicRoute =
        fabric.domain && ref.publicPrefix ? `${fabric.domain}${ref.publicPrefix}/*` : null;

      // Always verify statically first (no premature disconnected per-service E2E before bindings are wired)
      const { build, report } = verifyService(ref.absPath, {
        quiet: opts.quiet ?? true,
        e2e: false,
        strict: Boolean(opts.strict),
        dead: Boolean(opts.dead),
        fix: Boolean(opts.fix),
        fuzz: typeof opts.fuzz === "string" ? opts.fuzz : undefined,
        guard: Boolean(opts.guard),
        ui: false,
        includeFabricRpc: true,
      });
      const sqlVerify = report.sqlVerify || await verifyServiceSql(build.spec, {
        strict: Boolean(opts.strict) || build.spec.profile === "verified",
        profile: build.spec.profile,
        sourcePath: build.spec.filePath,
        migrationsDir: path.join(build.outDir, "migrations"),
      });
      const svcWorkflows = bw22Wf.byService(svcName);
      const wired = injectServiceBindingsIntoWrangler(build.outDir, svcName, bindings, {
        workerName: svcName,
        publicRoute,
        spec: build.spec,
        approvedRpcEdges,
        inboundRpcEdges,
        workflows: svcWorkflows,
      });
      const workerTsPath = path.join(build.outDir, "worker.ts");
      if (bw22Wf.active) {
        const rawTargetEnv = typeof opts.target === "string" && opts.target.trim()
          ? opts.target
          : typeof opts.env === "string" && opts.env.trim()
            ? opts.env
            : null;
        const targetEnv = rawTargetEnv ? normalizeDeployEnv(rawTargetEnv, "local") : null;
        if (targetEnv && !ENV_NAME_RE.test(targetEnv)) {
          throw new FabricSpecError(
            "FABRIC_INVALID_ENV",
            `Invalid target environment '${targetEnv}' (must match ^[a-z][a-z0-9-]{0,31}$)`
          );
        }
        let prebundleConfigFile = "wrangler.jsonc";
        if (targetEnv && targetEnv !== "local" && targetEnv !== "prod") {
          const isolatedBindings = bindings.map((b) => ({
            ...b,
            service: `${targetEnv}-${b.service}`,
            targetServiceLogical: b.service,
            entrypoint: b.entrypoint || "BwRpcEntrypoint",
            via: "rpc",
          }));
          prebundleConfigFile = `wrangler.${targetEnv}.jsonc`;
          injectServiceBindingsIntoWrangler(build.outDir, svcName, isolatedBindings, {
            workerName: `${targetEnv}-${svcName}`,
            envName: targetEnv,
            publicRoute: null,
            wranglerFileName: prebundleConfigFile,
            cfConfigFileName: `cloudflare.config.${targetEnv}.ts`,
            spec: build.spec,
            approvedRpcEdges,
            inboundRpcEdges,
            workflows: svcWorkflows,
          });
        }
        // Pre-bundle worker.js + hashed WASM into build.outDir AT VERIFY TIME so zero-rebuild
        // `wrangler deploy --no-bundle` uploads exact verified bytes without compiling or bundling!
        const tmpPrebundle = fs.mkdtempSync(path.join(os.tmpdir(), `bw22-prebundle-${svcName}-`));
        try {
          const prebundled = bundleWorkerDir(build.outDir, tmpPrebundle, { configFile: prebundleConfigFile });
          const prebundleJsOut = path.join(build.outDir, "worker.js");
          fs.copyFileSync(prebundled.entryPath, prebundleJsOut);
          artifactPaths.push(prebundleJsOut);
          for (const mod of prebundled.wasmModules || []) {
            if (mod.absPath && fs.existsSync(mod.absPath)) {
              const destWasm = path.join(build.outDir, path.basename(mod.relPath));
              if (path.resolve(mod.absPath) !== path.resolve(destWasm)) {
                fs.copyFileSync(mod.absPath, destWasm);
              }
              artifactPaths.push(destWasm);
            }
          }
        } finally {
          fs.rmSync(tmpPrebundle, { recursive: true, force: true });
        }
      }
      if (build.wasmOutPath) artifactPaths.push(build.wasmOutPath);
      artifactPaths.push(workerTsPath);
      const oaPath = path.join(build.outDir, "contracts", "openapi.json");
      if (fs.existsSync(oaPath)) artifactPaths.push(oaPath);

      verifiedServices.push({
        service: svcName,
        version: build.spec.version,
        profile: spec?.profile || "legacy",
        outDir: build.outDir,
        wranglerConfig: wired?.wranglerPath || path.join(build.outDir, "wrangler.jsonc"),
        serviceBindings: bindings,
        approvedRpcEdges,
        publicRoute,
        sqlVerify,
        report,
      });
    }

    const edgeExecutions = [];
    const edgeKeyCount = new Map();
    const recordEdgeCall = (from, to, via, binding, route, delta = 1) => {
      const k = `${from}->${to}:${via}:${binding}:${route || "*"}`;
      edgeKeyCount.set(k, (edgeKeyCount.get(k) || 0) + delta);
    };
    const eventReceipts = [];
    const scenarioVerdicts = [];
    const peerStatuses = [];
    let observedObligations = [];
    let g4Status = "SKIP";
    let g3Status = "PASS";
    let g5Status = "NOT_APPLICABLE";
    let customFailure = null;

    if (opts.e2e || opts.ui) {
      const excludeServices = Array.isArray(opts.excludeServices) ? opts.excludeServices : [];
      const bundledServices = [];
      for (const s of verifiedServices) {
        if (excludeServices.includes(s.service)) continue;
        const bundle = bundleWorkerDir(s.outDir, ".mesh-bundle");
        bundledServices.push({
          name: s.service,
          bundle,
          env: {
            BLOODWORKER_SERVICE_NAME: s.service,
            ...(s.profile && s.profile !== "legacy" ? { BLOODWORKER_PROFILE: s.profile } : {}),
          },
        });
      }

      // Collect any tenant_id used by route @bloodworker.example payloads so built-in edge probes
      // authenticate with a single-tenant API key when targeting owner="tenant" Verified Fabric tables.
      const fabricTenantKey = fabric.tenantKey || "tenant_id";
      let probeTenantId = null;
      const hasTenantOwnedTable = Array.from(serviceSpecsMap.values()).some((sp) =>
        (sp.tables || []).some((t) => t.owner === "tenant")
      );
      if (hasTenantOwnedTable && !opts.apiKeys) {
        for (const sp of serviceSpecsMap.values()) {
          for (const r of sp.routes || []) {
            if (!r.exampleJson) continue;
            try {
              const ex = JSON.parse(r.exampleJson);
              const exTenant = ex?.[fabricTenantKey] ?? ex?.tenant_id;
              if (typeof exTenant === "string" && exTenant.trim()) {
                probeTenantId = exTenant.trim();
                break;
              }
            } catch {
              // ignore
            }
          }
          if (probeTenantId) break;
        }
        if (!probeTenantId) probeTenantId = "acme";
      }
      const effectiveApiKeys =
        opts.apiKeys !== undefined
          ? opts.apiKeys
          : probeTenantId
            ? [
                {
                  token: "bw_probe_tenant_key",
                  principal: `bw-verifier-${probeTenantId}`,
                  scope: "standard",
                  shards: [probeTenantId],
                },
                {
                  token: "bw_probe_tenant_ro_key",
                  principal: `bw-verifier-ro-${probeTenantId}`,
                  scope: "read_only",
                  shards: [probeTenantId],
                },
                {
                  token: "bw_probe_tenant_b_key",
                  principal: "bw-verifier-beta-iso",
                  scope: "standard",
                  shards: ["beta_iso_tenant"],
                },
              ]
            : undefined;

      mesh = await bootMesh({
        services: bundledServices,
        devMode: opts.devMode ?? true,
        omitRpcSecret: Boolean(opts.omitRpcSecret),
        allowMissingPeers: Boolean(opts.allowMissingPeers),
        apiKeys: effectiveApiKeys,
        excludeServices,
      });

      for (const s of verifiedServices) {
        if (excludeServices.includes(s.service)) {
          peerStatuses.push({ service: s.service, ready: false, status: "MISSING" });
          continue;
        }
        const h = await mesh.fetchService(s.service, "/health");
        peerStatuses.push({ service: s.service, ready: h.status === 200, status: h.status });
        if (h.status !== 200) {
          throw new Error(`Peer '${s.service}' /health readiness failed with HTTP ${h.status}`);
        }
      }

      // Check for custom fabric scenario runner (`scenarios.mjs` or `fabric.e2e.mjs`)
      const scenarioCandidates = [
        opts.scenarioFile ? path.resolve(opts.scenarioFile) : null,
        path.join(fabric.rootDir, "scenarios.mjs"),
        path.join(fabric.rootDir, "fabric.e2e.mjs"),
      ].filter(Boolean);
      const customScenarioFile = scenarioCandidates.find((p) => fs.existsSync(p));

      if (customScenarioFile) {
        const mod = await import(`${pathToFileURL(customScenarioFile).href}?t=${Date.now()}`);
        if (typeof mod.runFabricScenarios === "function") {
          const customRes = await mod.runFabricScenarios({
            fabric,
            mesh,
            services: verifiedServices,
            recordEdgeCall,
            opts,
          });
          if (Array.isArray(customRes?.scenarioVerdicts)) {
            scenarioVerdicts.push(...customRes.scenarioVerdicts);
          }
          if (Array.isArray(customRes?.eventReceipts)) {
            eventReceipts.push(...customRes.eventReceipts);
          }
          if (Array.isArray(customRes?.edgeExecutions)) {
            for (const ex of customRes.edgeExecutions) {
              recordEdgeCall(ex.from, ex.to, ex.via, ex.binding, ex.route, ex.callCount ?? 1);
            }
          }
          if (Array.isArray(customRes?.obligations)) {
            observedObligations = customRes.obligations;
          }
          if (customRes?.g3Status) g3Status = customRes.g3Status;
          if (customRes?.g5Status) g5Status = customRes.g5Status;
          if (customRes?.ok === false) {
            customFailure = customRes.error || "One or more fabric scenarios failed";
          }
        }
      } else {
        // Built-in live edge probe: exercise every declared ingress route corresponding to an RPC edge
        const devKey = opts.probeToken || (probeTenantId ? "bw_probe_tenant_key" : "bw_dev_std_key");
        const roKey = opts.probeRoToken || (probeTenantId ? "bw_probe_tenant_ro_key" : "bw_dev_ro_key");
        for (const edge of fabric.edges || []) {
          if (edge.via !== "rpc") continue;
          const callerSpec = serviceSpecsMap.get(edge.from);
          const candidateRoute =
            (callerSpec?.routes || []).find((r) => r.pattern === edge.routePattern) ||
            (callerSpec?.routes || []).find((r) => (r.needs || []).includes(`service.${edge.to}`));
          if (!candidateRoute) continue;
          if (candidateRoute.params.length > 0 && !candidateRoute.exampleJson) continue;
          const urlPath = candidateRoute.pattern.replace(/\{[^}]+\}/g, "sample_1");
          const isRead = candidateRoute.method === "GET";
          const hdrs = {
            Authorization: `Bearer ${isRead ? roKey : devKey}`,
            ...(isRead ? {} : { "Content-Type": "application/json" }),
          };
          const resp = await /** @type {any} */ (mesh).fetchService(edge.from, urlPath, {
            method: candidateRoute.method,
            headers: hdrs,
            ...(isRead ? {} : { body: candidateRoute.exampleJson || "{}" }),
          });
          const bodyText = await resp.text();
          let bodyJson = null;
          try { bodyJson = JSON.parse(bodyText); } catch { /* ignore */ }
          const okProbe = resp.status >= 200 && resp.status < 300;
          scenarioVerdicts.push({
            id: `EDGE:${edge.from}->${edge.to}:${edge.route || candidateRoute.pattern}`,
            status: okProbe ? "PASS" : "FAIL",
            httpStatus: resp.status,
            ...(okProbe ? {} : { error: bodyJson?.error || bodyText.slice(0, 200), code: bodyJson?.code || "EDGE_PROBE_FAILED" }),
          });
          if (okProbe) {
            const declaredRouteKey = edge.route || edge.event || "*";
            recordEdgeCall(edge.from, edge.to, edge.via, edge.binding, declaredRouteKey, 1);
            if (edge.route && edge.route !== `${candidateRoute.method} ${candidateRoute.pattern}`) {
              recordEdgeCall(edge.from, edge.to, edge.via, edge.binding, `${candidateRoute.method} ${candidateRoute.pattern}`, 1);
            }
            // For Verified Fabric mutating workflow routes: also verify duplicate idempotent replay,
            // two-tenant isolation (tenant B cannot spoof tenant A), and persisted callee lookup state!
            if (!isRead && hasVerifiedService && candidateRoute.exampleJson) {
              const replayResp = await /** @type {any} */ (mesh).fetchService(edge.from, urlPath, {
                method: candidateRoute.method,
                headers: hdrs,
                body: candidateRoute.exampleJson,
              });
              const replayText = await replayResp.text();
              let replayJson = null;
              try { replayJson = JSON.parse(replayText); } catch { /* ignore */ }
              const replayStatusOk = replayResp.status >= 200 && replayResp.status < 300;
              const replayOutcomeOk =
                !bodyJson?.outcome || (Boolean(replayJson) && replayJson.outcome === bodyJson.outcome);
              const replayOk = replayStatusOk && replayOutcomeOk;
              scenarioVerdicts.push({
                id: `REPLAY:${edge.from}->${edge.to}:${candidateRoute.pattern}`,
                status: replayOk ? "PASS" : "FAIL",
                httpStatus: replayResp.status,
                ...(replayOutcomeOk ? {} : { error: `Replay outcome '${replayJson?.outcome}' != initial '${bodyJson?.outcome}'` }),
              });
              if (!replayOk) {
                customFailure = customFailure || `Duplicate idempotent replay on ${edge.from} ${candidateRoute.pattern} failed (HTTP ${replayResp.status}, outcome=${replayJson?.outcome || "none"})`;
              }
              if (probeTenantId) {
                const isoResp = await /** @type {any} */ (mesh).fetchService(edge.from, urlPath, {
                  method: candidateRoute.method,
                  headers: {
                    Authorization: "Bearer bw_probe_tenant_b_key",
                    "Content-Type": "application/json",
                  },
                  body: candidateRoute.exampleJson,
                });
                const isoBlocked = isoResp.status === 403 || isoResp.status === 401;
                scenarioVerdicts.push({
                  id: `TENANT-ISO:${edge.from}:${candidateRoute.pattern}`,
                  status: isoBlocked ? "PASS" : "FAIL",
                  httpStatus: isoResp.status,
                });
                if (!isoBlocked) {
                  customFailure = customFailure || `Two-tenant isolation probe expected 401/403 when tenant B submitted tenant A payload on ${edge.from} ${candidateRoute.pattern}, got HTTP ${isoResp.status}`;
                }
              }
              // Persisted-state check: if callee declares a GET lookup route, query it directly for the committed request_id
              const calleeSpec = serviceSpecsMap.get(edge.to);
              const lookupRoute = (calleeSpec?.routes || []).find(
                (r) => r.method === "GET" && (r.id === "lookup" || /\/lookup$/.test(r.pattern))
              );
              if (lookupRoute) {
                try {
                  const exObj = JSON.parse(candidateRoute.exampleJson);
                  const qs = new URLSearchParams();
                  const exTenantVal = exObj?.[fabricTenantKey] ?? exObj?.tenant_id;
                  if (exTenantVal) qs.set(fabricTenantKey, String(exTenantVal));
                  if (exObj.request_id) qs.set("request_id", String(exObj.request_id));
                  const lookupUrl = `${lookupRoute.pattern}${qs.toString() ? `?${qs.toString()}` : ""}`;
                  const lResp = await /** @type {any} */ (mesh).fetchService(edge.to, lookupUrl, {
                    method: "GET",
                    headers: { Authorization: `Bearer ${roKey}` },
                  });
                  const lText = await lResp.text();
                  let lJson = null;
                  try { lJson = JSON.parse(lText); } catch { /* ignore */ }
                  const persistedOk = lResp.status === 200 && lJson?.outcome && lJson.outcome !== "unknown";
                  scenarioVerdicts.push({
                    id: `PERSISTED:${edge.to}:${lookupRoute.pattern}`,
                    status: persistedOk ? "PASS" : "FAIL",
                    httpStatus: lResp.status,
                    ...(lJson?.outcome ? { outcome: lJson.outcome } : {}),
                  });
                  if (!persistedOk) {
                    customFailure = customFailure || `Persisted-state readback on ${edge.to} ${lookupUrl} returned HTTP ${lResp.status} outcome='${lJson?.outcome || "none"}'`;
                  }
                } catch {
                  // ignore unparseable example JSON
                }
              }
            }
          } else {
            customFailure = customFailure || `Edge probe ${edge.from}->${edge.to} (${edge.route || candidateRoute.pattern}) failed with HTTP ${resp.status}`;
          }
        }
      }

      for (const edge of fabric.edges || []) {
        const routeKey = edge.route || edge.event || "*";
        const k = `${edge.from}->${edge.to}:${edge.via}:${edge.binding}:${routeKey}`;
        const altK = `${edge.from}->${edge.to}:${edge.via}:${edge.binding}:${edge.route || "*"}`;
        const callCount = edgeKeyCount.get(k) ?? edgeKeyCount.get(altK) ?? 0;
        edgeExecutions.push({
          edgeId: `${edge.from}->${edge.to}:${edge.via}:${edge.binding}:${routeKey}`,
          from: edge.from,
          to: edge.to,
          via: edge.via,
          binding: edge.binding,
          route: edge.route || null,
          event: edge.event || null,
          callCount,
        });
      }

      const strictEdges = opts.strictEdges ?? (opts.strict && hasVerifiedService);
      const unexecutedEdges = edgeExecutions.filter(
        (e) => e.callCount === 0 && (e.via === "rpc" || hasVerifiedService)
      );
      if (customFailure) {
        g4Status = "FAIL";
      } else if (strictEdges && unexecutedEdges.length > 0) {
        g4Status = "FAIL";
        customFailure = `Declared edge(s) had zero executions: ${unexecutedEdges.map((e) => e.edgeId).join(", ")}`;
      } else {
        g4Status = "PASS";
      }
    } else {
      for (const edge of fabric.edges || []) {
        edgeExecutions.push({
          edgeId: `${edge.from}->${edge.to}:${edge.via}:${edge.binding}:${edge.route || edge.event || "*"}`,
          from: edge.from,
          to: edge.to,
          via: edge.via,
          binding: edge.binding,
          route: edge.route || null,
          event: edge.event || null,
          callCount: 0,
        });
      }
      g4Status = hasVerifiedService ? "BLOCKED" : "SKIP";
    }

    const expectedObligationIds = bw22Plan
      ? (bw22Plan.obligations || []).map((/** @type {any} */ o) => o.rule_id)
      : (designIr?.obligations || []).map((o) => o.id);
    /** @type {any} */
    let bw22ModelResult = null;
    /** @type {any} */
    let bw22MutationResult = null;
    if (bw22Graph && bw22Plan) {
      bw22ModelResult = exploreWorkflowModel(bw22Graph, bw22Plan, {
        runId: runCtx.runId,
        origin: "trusted_verifier",
      });
      if (bw22ModelResult.verdict !== "pass") {
        g3Status = "FAIL";
        customFailure = customFailure || `BW-022 bounded model check returned '${bw22ModelResult.verdict}'`;
      }
      const shouldRunMutations =
        Boolean(opts.e2e || opts.ui) &&
        (opts.runMutations === true || (opts.profile === "verified" && opts.runMutations !== false));
      if (shouldRunMutations) {
        bw22MutationResult = await runWorkflowMutationSuite(fabric.rootDir, bw22Graph, {
          runId: runCtx.runId,
          origin: "trusted_verifier",
        });
        if (!bw22MutationResult.ok) {
          g4Status = "FAIL";
          customFailure = customFailure || "BW-022 workflow mutation suite failed";
        }
      }
      if (observedObligations.length > 0) {
        const allAuthoredPassed =
          !customFailure &&
          bw22ModelResult?.verdict === "pass" &&
          (!bw22MutationResult || bw22MutationResult.ok) &&
          observedObligations.every((o) => o.status === "PASS" || o.status === "VERIFIED");
        const seenObIds = new Set(observedObligations.map((o) => o.id));
        for (const id of expectedObligationIds) {
          if (!seenObIds.has(id)) {
            observedObligations.push({
              id,
              status: allAuthoredPassed ? "PASS" : "FAIL",
              digest: bw22Graph.graph_digest,
              summary: allAuthoredPassed
                ? "Verified via bounded model + live mesh scenarios"
                : customFailure || `Model verdict '${bw22ModelResult?.verdict || "unknown"}' or authored obligation failed`,
            });
          }
        }
      } else if ((opts.e2e || opts.ui) && expectedObligationIds.length > 0) {
        const builtInAllPassed =
          !customFailure &&
          g4Status === "PASS" &&
          bw22ModelResult?.verdict === "pass" &&
          (!bw22MutationResult || bw22MutationResult.ok);
        const failDetail =
          customFailure ||
          (bw22ModelResult?.verdict !== "pass"
            ? `Bounded workflow model check returned '${bw22ModelResult?.verdict || "fail"}'`
            : bw22MutationResult && !bw22MutationResult.ok
              ? "Workflow mutation suite failed"
              : g4Status !== "PASS"
                ? `Live mesh gate G4 returned '${g4Status}'`
                : null);
        observedObligations = expectedObligationIds.map((id) => ({
          id,
          status: builtInAllPassed ? "PASS" : "FAIL",
          digest: bw22Graph.graph_digest,
          summary: builtInAllPassed
            ? "Verified via Blood pkg/verify workflow model and live Miniflare RPC edge probes"
            : failDetail || "Verification failed",
        }));
        if (g5Status === "NOT_APPLICABLE") {
          g5Status = builtInAllPassed ? "PASS" : "FAIL";
        }
      }
    }
    if (observedObligations.length === 0 && expectedObligationIds.length > 0) {
      const blockedReason = !(opts.e2e || opts.ui)
        ? "Pass --e2e to execute live workerd verification"
        : customFailure || "No executable scenario evidence collected";
      observedObligations = expectedObligationIds.map((id) => ({
        id,
        status: "BLOCKED",
        digest: designSha256Hex(`${runCtx.runId}:${id}:BLOCKED`),
        summary: blockedReason,
      }));
      if (g5Status === "NOT_APPLICABLE") {
        g5Status = "BLOCKED";
      }
    } else if (expectedObligationIds.length > 0 && g5Status === "NOT_APPLICABLE") {
      const anyFail = observedObligations.some((o) => String(o?.status || "").toUpperCase() === "FAIL");
      const allPass = observedObligations.length >= expectedObligationIds.length &&
        observedObligations.every((o) => ["PASS", "VERIFIED"].includes(String(o?.status || "").toUpperCase()));
      g5Status = anyFail ? "FAIL" : allPass ? "PASS" : "BLOCKED";
    }

    const sqlFailedServices = verifiedServices.filter((s) => s.sqlVerify && !s.sqlVerify.ok);
    const inventory = computeCandidateInventory(fabric.rootDir, {
      artifacts: artifactPaths,
      topology: {
        fabric: fabric.name,
        deployOrder: contracts.deployOrder,
        serviceBindingsMap: contracts.serviceBindingsMap,
        serviceEdgesMap: contracts.serviceEdgesMap,
      },
    });

    const g0Status = !capCheck.ok
      ? "BLOCKED"
      : !lockRes.ok
        ? "FAIL"
        : lockRes.status === "missing" && hasVerifiedService
          ? "FAIL"
          : "PASS";
    const gateResults = {
      G0: g0Status,
      G1: sqlFailedServices.length > 0 ? "FAIL" : "PASS",
      G2: contracts.ok ? "PASS" : "FAIL",
      G3: g3Status,
      G4: g4Status,
      G5: g5Status,
      G6:
        customFailure || sqlFailedServices.length > 0 || !lockRes.ok
          ? "FAIL"
          : lockRes.status === "approved" && g4Status === "PASS"
            ? "PASS"
            : hasVerifiedService
              ? "BLOCKED"
              : "PASS",
      G7: "SKIP",
      G8: "SKIP",
    };

    const evidence = finalizeVerificationRun(runCtx, {
      inventory,
      gateResults,
      obligations: observedObligations,
      expectedObligationIds,
      lockStatus: lockRes.status,
      draftAllowed: !hasVerifiedService && lockRes.status !== "approved",
      edges: edgeExecutions,
      peers: peerStatuses,
      capabilities: capCheck,
      meta: {
        fabric: fabric.name,
        version: fabric.version,
        durationMs: Date.now() - started,
        e2e: Boolean(opts.e2e || opts.ui),
        ...(sqlFailedServices.length > 0
          ? { sqlVerifyErrors: sqlFailedServices.map((s) => ({ service: s.service, diagnostics: s.sqlVerify.diagnostics })) }
          : {}),
      },
    });

    const overallOk = evidence.evidence.status === "PASS";
    let releaseManifestPath = null;
    if (bw22Graph && bw22Plan) {
      const targetForManifest =
        typeof opts.target === "string" && opts.target.trim()
          ? normalizeDeployEnv(opts.target, "local")
          : typeof opts.env === "string" && opts.env.trim()
            ? normalizeDeployEnv(opts.env, "local")
            : "local";
      const allEv = [];
      const artifactDigests = Object.fromEntries(
        Object.entries(inventory?.artifacts || {}).map(([rel, info]) => [rel, info.sha256])
      );
      for (const rId of expectedObligationIds) {
        const obRec = observedObligations.find((o) => o.id === rId);
        const passed = overallOk && obRec?.status === "PASS";
        for (const evType of ["bounded_model", "workerd", "persisted_state", "mutation"]) {
          let evVerdict;
          if (evType === "bounded_model") {
            evVerdict =
              bw22ModelResult?.verdict === "pass"
                ? "pass"
                : bw22ModelResult?.verdict || "fail";
          } else if (evType === "mutation") {
            if (!bw22MutationResult) {
              evVerdict = "skipped";
            } else {
              const mutEv = Array.isArray(bw22MutationResult.evidence)
                ? bw22MutationResult.evidence.find((e) => e.rule_id === rId)
                : null;
              evVerdict = mutEv ? mutEv.verdict : bw22MutationResult.ok && passed ? "pass" : "fail";
            }
          } else {
            evVerdict = opts.e2e || opts.ui ? (passed ? "pass" : "fail") : "skipped";
          }
          allEv.push(
            validateEvidence({
              schema_version: 1,
              kind: "Evidence",
              run_id: runCtx.runId,
              artifact_digests: artifactDigests,
              graph_digest: bw22Graph.graph_digest,
              rule_id: rId,
              evidence_type: evType,
              verdict: evVerdict,
              bounds: bw22ModelResult?.bounds || { max_transitions: 16, capacity: 1 },
              trace_ref: `run://${runCtx.runId}/${rId}/${evType}`,
              origin: "trusted_verifier",
            })
          );
        }
      }
      const manifestBlockers = [];
      if (!overallOk) {
        if (!lockRes.ok || (lockRes.status === "missing" && hasVerifiedService)) {
          manifestBlockers.push("BW_BASELINE_MISSING");
        }
        if (customFailure) manifestBlockers.push(customFailure);
        for (const [gateName, gState] of Object.entries(gateResults)) {
          if (gState === "FAIL" || gState === "BLOCKED") {
            manifestBlockers.push(`${gateName}:${gState}`);
          }
        }
      }
      const manifestVerdict = overallOk
        ? "pass"
        : evidence.evidence.exitCode === 2
          ? "blocked"
          : "failed";
      const signedReleaseManifest = buildAndSignReleaseManifest(
        {
          rootDir: fabric.rootDir,
          runId: runCtx.runId,
          target: targetForManifest,
          graph: bw22Graph,
          plan: bw22Plan,
          evidence: allEv,
          rolloutOrder: contracts.deployOrder,
          decision: {
            verdict: manifestVerdict,
            blockers: manifestBlockers,
          },
          trustDir: opts.trustDir || undefined,
        },
        {
          accountId: process.env.CLOUDFLARE_ACCOUNT_ID || "local",
          envName: targetForManifest,
          allowDisposableTarget:
            targetForManifest === "local" ||
            targetForManifest === "disposable" ||
            targetForManifest.startsWith("disp-"),
          trustDir: opts.trustDir || undefined,
        }
      );
      releaseManifestPath = path.join(runCtx.runDir, "release-manifest.json");
      writeAtomicSync(releaseManifestPath, `${JSON.stringify(signedReleaseManifest, null, 2)}\n`);
    }
    const verifierTrustDir = resolveTrustDir({ trustDir: opts.trustDir });
    const verifierPublicKeyPath =
      verifierTrustDir && fs.existsSync(path.join(verifierTrustDir, "verifier.ed25519.pub.pem"))
        ? path.join(verifierTrustDir, "verifier.ed25519.pub.pem")
        : verifierTrustDir && fs.existsSync(path.join(verifierTrustDir, "verifier.pub.pem"))
          ? path.join(verifierTrustDir, "verifier.pub.pem")
          : null;
    const report = {
      ok: overallOk,
      runId: runCtx.runId,
      evidencePath: evidence.evidencePath,
      ...(releaseManifestPath ? { releaseManifestPath } : {}),
      ...(verifierTrustDir ? { trustDir: verifierTrustDir } : {}),
      ...(verifierPublicKeyPath ? { verifierPublicKeyPath } : {}),
      timestamp: new Date().toISOString(),
      durationMs: Date.now() - started,
      fabric: fabric.name,
      version: fabric.version,
      domain: fabric.domain,
      deployOrder: contracts.deployOrder,
      serviceBindingsMap: contracts.serviceBindingsMap,
      serviceEdgesMap: contracts.serviceEdgesMap,
      checks: contracts.checks,
      staticChecks: {
        ok: true,
        servicesCount: verifiedServices.length,
      },
      edgeExecutions,
      eventReceipts,
      scenarioVerdicts,
      peers: peerStatuses,
      gates: evidence.evidence.gates,
      localCandidate: evidence.evidence.localCandidate,
      stagingEligible: evidence.evidence.stagingEligible,
      productionEligible: evidence.evidence.productionEligible,
      releaseDecision: evidence.evidence.releaseDecision,
      exitCode: evidence.evidence.exitCode,
      ...(customFailure ? { error: customFailure } : {}),
      services: verifiedServices.map((s) => ({
        service: s.service,
        version: s.version,
        profile: s.profile,
        bloodCheck: s.report.bloodCheck,
        bloodLint: s.report.bloodLint,
        bloodTest: { passed: s.report.bloodTest.passed, failed: s.report.bloodTest.failed },
        wasm: s.report.wasm,
        serviceBindings: s.serviceBindings,
        approvedRpcEdges: s.approvedRpcEdges,
        publicRoute: s.publicRoute,
      })),
    };

    const bloodworkerDir = path.join(fabric.rootDir, ".bw");
    fs.mkdirSync(bloodworkerDir, { recursive: true });
    const reportPath = path.join(bloodworkerDir, "fabric-verify-report.json");
    writeAtomicSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);

    return {
      ok: overallOk,
      runId: runCtx.runId,
      evidencePath: evidence.evidencePath,
      fabric,
      deployOrder: contracts.deployOrder,
      serviceBindingsMap: contracts.serviceBindingsMap,
      serviceEdgesMap: contracts.serviceEdgesMap,
      checks: contracts.checks,
      services: verifiedServices,
      report,
      reportPath,
    };
  } catch (err) {
    const isBlocked = err?.code === "PEER_MISSING" || err?.code === "MINIFLARE_UNAVAILABLE";
    failVerificationRun(runCtx, err, isBlocked ? "BLOCKED" : "FAIL");
    throw err;
  } finally {
    if (mesh) {
      await mesh.close({ cleanup: true });
    }
  }
}

async function promoteFabricVerifiedRun(targetDir, env, dryRun, opts) {
  const resolvedRoot = path.resolve(targetDir);
  const runId = opts.verifiedRun.trim();
  if (!SAFE_RUN_ID_RE.test(runId) || runId.includes("..")) {
    throw new FabricSpecError(
      "BW_INVALID_RUN_ID",
      `Invalid --verified-run identifier '${runId}' (path traversal and unsafe characters are forbidden)`,
      path.join(resolvedRoot, "fabric.blood"),
      1
    );
  }
  const runsRoot = path.resolve(resolvedRoot, ".bw", "runs");
  const manifestPath = path.resolve(runsRoot, runId, "release-manifest.json");
  if (!manifestPath.startsWith(runsRoot + path.sep)) {
    throw new FabricSpecError(
      "BW_INVALID_RUN_ID",
      `Refusing --verified-run '${runId}' escaping ${runsRoot}`,
      path.join(resolvedRoot, "fabric.blood"),
      1
    );
  }
  if (!fs.existsSync(manifestPath)) {
    throw new FabricSpecError(
      "BW_RELEASE_MANIFEST_MISSING",
      `No signed BW-022 release-manifest.json found for --verified-run '${runId}' at ${manifestPath}`,
      path.join(resolvedRoot, "fabric.blood"),
      1
    );
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const adapter =
    opts.deployAdapter ||
    createWranglerNoRebuildAdapter({
      accountId: process.env.CLOUDFLARE_ACCOUNT_ID || manifest?.target?.account_id || "",
      envName: env,
      quiet: opts.quiet ?? true,
      dryRun,
      bindingIdentities: manifest?.target?.binding_identities || {},
      priorDeploymentIds: manifest?.target?.prior_deployment_ids || {},
    });
  const promo = await promoteVerifiedRelease(manifest, {
    rootDir: resolvedRoot,
    expectedTarget: env,
    adapter,
    canary: Boolean(opts.canary),
    trustDir: opts.trustDir || undefined,
    allowDisposableTarget: env === "local" || env === "disposable" || env.startsWith("disp-"),
  });
  const promoVerdict = promo.verdict || (promo.ok ? "pass" : "blocked");
  return buildBw22Envelope(
    {
      ...promo,
      ok: Boolean(promo.ok),
      status: promo.ok ? "PASS" : promoVerdict === "failed" ? "FAIL" : "BLOCKED",
      command: "deploy --fabric",
      env,
      dryRun,
      verifiedRun: runId,
      rebuilt: false,
    },
    promoVerdict,
    Array.isArray(promo.diagnostics) ? promo.diagnostics : []
  );
}

/**
 * Deploys (or plans in `--dry-run`) every service in strict topological order (callees first!)
 * with `--env` isolation, zero-hop Service Bindings, and shared domain route attachment.
 * Remains synchronous when `opts.verifiedRun` is omitted so existing sync callers work without `await`.
 */
export function deployFabricWorkspace(targetDir = ".", opts = {}) {
  const env = normalizeDeployEnv(opts.env, "prod");
  if (!ENV_NAME_RE.test(env)) {
    throw new FabricSpecError("FABRIC_INVALID_ENV", `Invalid deploy environment '${env}' (must match ^[a-z][a-z0-9-]{0,31}$)`);
  }
  const dryRun = Boolean(opts.dryRun);

  // BW-022 §4: Zero-rebuild verified-run promotion (`--verified-run <RUN_ID>`)
  if (typeof opts.verifiedRun === "string" && opts.verifiedRun.trim()) {
    return promoteFabricVerifiedRun(targetDir, env, dryRun, opts);
  }

  let fabric;
  let deployOrder;
  let serviceBindingsMap;
  let serviceEdgesMap = {};
  let serviceSpecsMap = new Map();
  let checks;
  let verifiedMap = new Map();

  if (opts.skipVerify) {
    const loaded = loadFabricAndSpecs(targetDir);
    fabric = loaded.fabric;
    serviceSpecsMap = loaded.serviceSpecsMap;
    const contracts = verifyFabricContracts(fabric, loaded.serviceSpecsMap);
    deployOrder = contracts.deployOrder;
    serviceBindingsMap = contracts.serviceBindingsMap;
    serviceEdgesMap = contracts.serviceEdgesMap || {};
    checks = contracts.checks;
  } else {
    const loaded = loadFabricAndSpecs(targetDir);
    serviceSpecsMap = loaded.serviceSpecsMap;
    const verified = verifyFabricWorkspace(targetDir, {
      quiet: opts.quiet ?? true,
      strict: Boolean(opts.strict),
    });
    fabric = verified.fabric;
    deployOrder = verified.deployOrder;
    serviceBindingsMap = verified.serviceBindingsMap;
    serviceEdgesMap = verified.serviceEdgesMap || {};
    checks = verified.checks;
    for (const s of verified.services) verifiedMap.set(s.service, s);
  }

  const serviceRefMap = new Map(fabric.services.map((s) => [s.name, s]));
  const envWorkerName = (svcName) => (env === "prod" ? svcName : `${env}-${svcName}`);
  const envDomain = fabric.domain
    ? env === "prod"
      ? fabric.domain
      : `${env}.${fabric.domain}`
    : null;

  const bw22DeployWf = tryCompileBw22FabricWorkflows(fabric, opts);
  if (bw22DeployWf.active && bw22DeployWf.compRes && !bw22DeployWf.compRes.ok) {
    const first = bw22DeployWf.compRes.diagnostics?.[0];
    throw new FabricSpecError(
      first?.code || "BW_FABRIC_COMPILE_FAILED",
      first?.repair || `Fabric workflow check failed: ${(bw22DeployWf.compRes.blockers || []).join(", ")}`,
      fabric.filePath,
      first?.location?.line || 1
    );
  }
  if (!dryRun && (env === "prod" || env === "staging") && bw22DeployWf.active) {
    throw new FabricSpecError(
      "BW_DEPLOY_VERIFIED_RUN_REQUIRED",
      `Deploying a BW-022 workflow fabric to '${env}' requires --verified-run <RUN_ID> for zero-rebuild promotion`,
      fabric.filePath,
      1
    );
  }
  const steps = [];
  for (let i = 0; i < deployOrder.length; i++) {
    const svcName = deployOrder[i];
    const ref = serviceRefMap.get(svcName);
    const workerName = envWorkerName(svcName);
    const rawBindings = serviceBindingsMap[svcName] || [];
    const isolatedBindings = rawBindings.map((b) => ({
      ...b,
      service: envWorkerName(b.service),
      targetServiceLogical: b.service,
      entrypoint: b.entrypoint || "BwRpcEntrypoint",
      via: "rpc",
    }));
    const publicRoute = envDomain && ref.publicPrefix ? `${envDomain}${ref.publicPrefix}/*` : null;
    const svcOutDir = verifiedMap.get(svcName)?.outDir || path.join(ref.absPath, ".bw", svcName);
    const envWranglerFile = env === "prod" ? "wrangler.jsonc" : `wrangler.${env}.jsonc`;
    const envCfConfigFile = env === "prod" ? "cloudflare.config.ts" : `cloudflare.config.${env}.ts`;
    const wiredEnv = injectServiceBindingsIntoWrangler(svcOutDir, svcName, isolatedBindings, {
      workerName,
      envName: env,
      publicRoute,
      wranglerFileName: envWranglerFile,
      cfConfigFileName: envCfConfigFile,
      spec: serviceSpecsMap.get(svcName),
      approvedRpcEdges: serviceEdgesMap[svcName] || [],
      inboundRpcEdges: (fabric.edges || []).filter((e) => e.via === "rpc" && e.to === svcName),
      workflows: bw22DeployWf.byService(svcName),
    });
    const wranglerConfig = wiredEnv?.wranglerPath || path.join(svcOutDir, envWranglerFile);

    const args = ["deploy", "-c", wranglerConfig, "--name", workerName];
    if (env !== "prod") {
      args.push("--var", `BLOODWORKER_ENV:${env}`);
    }
    if (dryRun) {
      args.push("--dry-run");
    }

    const step = {
      orderIndex: i,
      service: svcName,
      workerName,
      env,
      transport: "service_binding_rpc",
      wranglerConfig,
      serviceBindings: isolatedBindings,
      publicRoute,
      command: ["wrangler", ...args],
    };

    if (!dryRun) {
      execFileSync("wrangler", args, {
        cwd: path.dirname(wranglerConfig),
        stdio: opts.quiet ? "pipe" : "inherit",
      });
    }

    steps.push(step);
  }

  const bloodworkerDir = path.join(fabric.rootDir, ".bw");
  fs.mkdirSync(bloodworkerDir, { recursive: true });
  const planPath = path.join(bloodworkerDir, `fabric-deploy-${env}.json`);
  const plan = {
    ok: true,
    timestamp: new Date().toISOString(),
    dryRun,
    env,
    fabric: fabric.name,
    version: fabric.version,
    domain: envDomain,
    deployOrder,
    checks,
    steps,
  };
  writeAtomicSync(planPath, `${JSON.stringify(plan, null, 2)}\n`);

  return {
    ...plan,
    planPath,
  };
}

/**
 * Stands up (or plans in `--dry-run`) an isolated preview copy of the entire multi-service
 * stack for `--branch <name>` with `<branch>-<svc>` preview Worker names, isolated Service
 * Bindings pointing strictly to preview callees (NEVER production), `<branch>.preview.<domain>`
 * DNS routing, and a clean reverse-topological teardown plan.
 */
export function previewFabricWorkspace(targetDir = ".", opts = {}) {
  const rawBranch = typeof opts.branch === "string" ? opts.branch.trim() : "";
  if (!rawBranch) {
    throw new FabricSpecError("FABRIC_INVALID_BRANCH", "previewFabricWorkspace requires opts.branch (e.g. 'feat-42')");
  }
  const branchSlug = rawBranch
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  if (!branchSlug || !/^[a-z0-9][a-z0-9-]*$/.test(branchSlug)) {
    throw new FabricSpecError("FABRIC_INVALID_BRANCH", `Invalid preview branch name '${rawBranch}'`);
  }
  if (branchSlug === "prod" || branchSlug === "production") {
    throw new FabricSpecError(
      "FABRIC_PREVIEW_PROD_FORBIDDEN",
      `Preview branch '${branchSlug}' cannot target production`
    );
  }

  const dryRun = Boolean(opts.dryRun);
  const teardown = Boolean(opts.teardown);

  const { fabric, serviceSpecsMap } = loadFabricAndSpecs(targetDir);
  const contracts = verifyFabricContracts(fabric, serviceSpecsMap);
  const serviceRefMap = new Map(fabric.services.map((s) => [s.name, s]));

  if (!dryRun && !teardown && !opts.skipVerify) {
    verifyFabricWorkspace(targetDir, { quiet: opts.quiet ?? true });
  }

  const previewWorkerName = (svcName) => `${branchSlug}-${svcName}`;
  const baseDomain = fabric.domain || `${fabric.name}.workers.dev`;
  const previewDomain = `${branchSlug}.preview.${baseDomain}`;

  const bw22PreviewWf = tryCompileBw22FabricWorkflows(fabric, opts);
  if (bw22PreviewWf.active && bw22PreviewWf.compRes && !bw22PreviewWf.compRes.ok) {
    const first = bw22PreviewWf.compRes.diagnostics?.[0];
    throw new FabricSpecError(
      first?.code || "BW_FABRIC_COMPILE_FAILED",
      first?.repair || `Fabric workflow check failed: ${(bw22PreviewWf.compRes.blockers || []).join(", ")}`,
      fabric.filePath,
      first?.location?.line || 1
    );
  }
  const previewBindingsMap = {};
  const workers = [];
  for (let i = 0; i < contracts.deployOrder.length; i++) {
    const svcName = contracts.deployOrder[i];
    const ref = serviceRefMap.get(svcName);
    const workerName = previewWorkerName(svcName);
    const rawBindings = contracts.serviceBindingsMap[svcName] || [];
    const isolatedBindings = rawBindings.map((b) => ({
      binding: b.binding,
      service: previewWorkerName(b.service),
      targetServiceLogical: b.service,
      entrypoint: b.entrypoint || "BwRpcEntrypoint",
      via: "rpc",
      isolatedFromProd: true,
    }));
    previewBindingsMap[svcName] = isolatedBindings;

    const publicRoute = ref.publicPrefix ? `${previewDomain}${ref.publicPrefix}/*` : `${previewDomain}/${svcName}/*`;
    const svcOutDir = path.join(ref.absPath, ".bw", svcName);
    const previewWranglerFile = `wrangler.preview-${branchSlug}.jsonc`;
    const previewCfFile = `cloudflare.config.preview-${branchSlug}.ts`;
    const wiredPreview = injectServiceBindingsIntoWrangler(svcOutDir, svcName, isolatedBindings, {
      workerName,
      envName: `preview-${branchSlug}`,
      publicRoute,
      wranglerFileName: previewWranglerFile,
      cfConfigFileName: previewCfFile,
      spec: serviceSpecsMap.get(svcName),
      approvedRpcEdges: contracts.serviceEdgesMap?.[svcName] || [],
      inboundRpcEdges: (fabric.edges || []).filter((e) => e.via === "rpc" && e.to === svcName),
      workflows: bw22PreviewWf.byService(svcName),
    });
    const wranglerConfig = wiredPreview?.wranglerPath || path.join(svcOutDir, previewWranglerFile);
    const deployArgs = [
      "deploy",
      "-c",
      wranglerConfig,
      "--name",
      workerName,
      "--var",
      `BLOODWORKER_ENV:preview-${branchSlug}`,
      ...(dryRun ? ["--dry-run"] : []),
    ];

    workers.push({
      orderIndex: i,
      service: svcName,
      workerName,
      previewDomain,
      publicRoute,
      wranglerConfig,
      serviceBindings: isolatedBindings,
      command: ["wrangler", ...deployArgs],
    });
  }

  // Teardown strictly in reverse topological order (callers removed BEFORE callees!)
  const teardownOrder = [...contracts.deployOrder].reverse();
  const teardownPlan = {
    branch: branchSlug,
    previewDomain,
    teardownOrder,
    steps: teardownOrder.map((svcName, idx) => {
      const workerName = previewWorkerName(svcName);
      return {
        orderIndex: idx,
        service: svcName,
        workerName,
        command: ["wrangler", "delete", "--name", workerName, "--force"],
      };
    }),
    dnsCleanup: {
      hostname: previewDomain,
      action: "delete_preview_routes",
    },
  };

  if (!dryRun) {
    if (teardown) {
      for (const step of teardownPlan.steps) {
        execFileSync(step.command[0], step.command.slice(1), {
          stdio: opts.quiet ? "pipe" : "inherit",
        });
      }
    } else {
      for (const w of workers) {
        execFileSync(w.command[0], w.command.slice(1), {
          cwd: path.dirname(w.wranglerConfig),
          stdio: opts.quiet ? "pipe" : "inherit",
        });
      }
    }
  }

  const bloodworkerDir = path.join(fabric.rootDir, ".bw");
  fs.mkdirSync(bloodworkerDir, { recursive: true });
  const planPath = path.join(bloodworkerDir, `fabric-preview-${branchSlug}.json`);
  const result = {
    ok: true,
    timestamp: new Date().toISOString(),
    dryRun,
    teardown,
    branch: branchSlug,
    fabric: fabric.name,
    previewDomain,
    deployOrder: contracts.deployOrder,
    workers,
    serviceBindingsMap: previewBindingsMap,
    teardownPlan,
    planPath,
  };
  writeAtomicSync(planPath, `${JSON.stringify(result, null, 2)}\n`);

  return result;
}

/**
 * Builds all services in topological order and returns multi-service `wrangler dev`
 * command arguments with wired local Cloudflare Service Bindings.
 */
export function getFabricDevPlan(targetDir = ".", opts = {}) {
  const built = buildFabricWorkspace(targetDir, { quiet: opts.quiet ?? true, fast: Boolean(opts.fast) });
  const rawPort = opts.port ?? opts.basePort ?? 8787;
  const basePort = Number.isInteger(rawPort) ? rawPort : Number.parseInt(String(rawPort), 10) || 8787;

  const args = ["dev"];
  const devServices = [];
  for (let i = 0; i < built.services.length; i++) {
    const svc = built.services[i];
    const localWranglerPath = path.join(svc.outDir, "wrangler.local.jsonc");
    const devWranglerConfig = fs.existsSync(localWranglerPath) ? localWranglerPath : svc.wranglerConfig;
    args.push("-c", devWranglerConfig);
    devServices.push({
      service: svc.service,
      port: basePort + i,
      wranglerConfig: devWranglerConfig,
      serviceBindings: svc.serviceBindings,
      publicRoute: svc.publicRoute,
    });
  }
  args.push("--port", String(basePort), "--ip", "127.0.0.1", "--var", "BLOODWORKER_DEV_MODE:true");

  return {
    ok: true,
    fabric: built.fabric.name,
    deployOrder: built.deployOrder,
    basePort,
    command: "wrangler",
    args,
    services: devServices,
    serviceBindingsMap: built.serviceBindingsMap,
    manifestPath: built.manifestPath,
  };
}
