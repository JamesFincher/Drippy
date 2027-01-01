/**
 * BloodWorker 2.2 · Effect-to-Obligation Derivation, Signed Design Baseline Comparison,
 * and Report-Only Migration Scanner (`BW-022` Draft 3 §§1, 3.1.5, 3.2, 5, 6.1, 6.3, 6.5, 7 T01 & T08).
 *
 * Owner: @rules (`cli/bw22/rules.mjs`)
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  BW22_EVIDENCE_TYPES,
  BW22_SCHEMA_VERSION,
  Bw22ContractError,
  canonicalJson,
  computeContractDigest,
  sha256Hex,
  sortBw22Diagnostics,
  validateDiagnostic,
  validateObligationPlan,
} from "./contracts.mjs";
import { DESIGN_LOCK_REL_PATH, readDesignLock, resolveDesignLockPath } from "../design/lock.mjs";
import { SIGNATURE_ALGORITHM, computeKeyIdFromPublicKey, isPathInsideRoot } from "../evidence/signing.mjs";
import { writeTextAtomic } from "../evidence/store.mjs";

export const BW22_POLICY_REVISION = "bw22-policy-v1";
export const BW22_RULE_VERSION = 1;
export const DEFAULT_DESIGN_PRIVATE_KEY_FILE = "design.ed25519.pem";
export const DEFAULT_DESIGN_PUBLIC_KEY_FILE = "design.ed25519.pub.pem";

/**
 * Canonical §3.2 effect-to-obligation rule specifications.
 */
export const BW22_EFFECT_RULE_SPECS = Object.freeze({
  mutating_with_retries: Object.freeze({
    condition: "mutating_with_retries",
    prefix: "BW22-RETRY",
    oracle: "scoped_key_replay_and_conflict",
    evidence_types: Object.freeze(["bounded_model", "workerd", "persisted_state"]),
    checks: Object.freeze(["stable_scoped_key", "conflicting_input_rejection", "duplicate_replay"]),
  }),
  tenant_scoped: Object.freeze({
    condition: "tenant_scoped",
    prefix: "BW22-TENANT",
    oracle: "tenant_isolation_two_tenants",
    evidence_types: Object.freeze(["bounded_model", "workerd", "persisted_state"]),
    checks: Object.freeze(["identity_propagation", "scoped_persistence", "two_tenant_isolation"]),
  }),
  external_mutation: Object.freeze({
    condition: "external_mutation",
    prefix: "BW22-EXTMUT",
    oracle: "durable_intent_uncertainty_recovery",
    evidence_types: Object.freeze(["bounded_model", "workerd", "persisted_state"]),
    checks: Object.freeze(["durable_intent", "explicit_uncertainty_handling", "recovery_path"]),
  }),
  queue_consumer: Object.freeze({
    condition: "queue_consumer",
    prefix: "BW22-QUEUE",
    oracle: "queue_dup_restart_dlq",
    evidence_types: Object.freeze(["bounded_model", "workerd", "persisted_state"]),
    checks: Object.freeze(["duplicate_delivery", "restart_before_ack", "exhausted_retry_dlq"]),
  }),
  state_transition: Object.freeze({
    condition: "state_transition",
    prefix: "BW22-STATE",
    oracle: "legal_predecessor_atomic_terminal",
    evidence_types: Object.freeze(["bounded_model", "workerd", "persisted_state"]),
    checks: Object.freeze(["legal_predecessor", "atomic_update", "terminal_state_protection"]),
  }),
  schema_change: Object.freeze({
    condition: "schema_change",
    prefix: "BW22-SCHEMA",
    oracle: "migration_rehearsal_and_recovery",
    evidence_types: Object.freeze(["workerd", "persisted_state"]),
    checks: Object.freeze(["prior_version_compatibility", "migration_rehearsal", "tested_recovery_plan"]),
  }),
  read_only_or_simulate: Object.freeze({
    condition: "read_only_or_simulate",
    prefix: "BW22-ROSIM",
    oracle: "zero_durable_mutation_in_ro_simulate",
    evidence_types: Object.freeze(["bounded_model", "workerd", "persisted_state"]),
    checks: Object.freeze(["zero_durable_effects"]),
  }),
});

const BUILTIN_CLASSIFIED_EFFECTS = new Set([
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
  "mutating_with_retries",
  "tenant_scoped",
  "external_mutation",
  "queue_consumer",
  "state_transition",
  "schema_change",
  "read_only_or_simulate",
]);

const PROTECTED_BOUND_KEYS = Object.freeze([
  "max_transitions",
  "callers",
  "tenants",
  "max_deliveries",
  "restarts",
  "lost_responses",
  "max_mutating_attempts",
  "max_lookup_attempts",
  "max_steps",
  "max_tenants",
  "max_retries",
]);

const TRIVIAL_ORACLE_RE =
  /^(?:true|1|yes|ok|pass|noop|no_op|skip|none|mock|stub|tautology|always[_-]?(?:true|pass|ok|valid)|never[_-]?fail|\(\)\s*=>\s*true)$/i;

const DIGEST_64_RE = /^[a-f0-9]{64}$/;

/**
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function cmpStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Normalizes `@bloodworker.*` and `@bw.*` directive prefixes in strings to canonical `@bloodworker.*`.
 * @param {any} val
 * @returns {string}
 */
export function normalizeDirectiveAlias(val) {
  return String(val ?? "")
    .trim()
    .replace(/@bw\./g, "@bloodworker.");
}

/**
 * Sanitizes a subject identifier for inclusion in a deterministic `rule_id`.
 * @param {string} raw
 * @returns {string}
 */
function sanitizeRuleIdSegment(raw) {
  const cleaned = String(raw || "unknown")
    .trim()
    .replace(/[^a-zA-Z0-9_.:-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || "unknown";
}

/**
 * Orders evidence types deterministically: canonical `BW22_EVIDENCE_TYPES` order first,
 * followed by any custom evidence types sorted lexicographically.
 * @param {any} rawList
 * @returns {string[]}
 */
function normalizeEvidenceTypes(rawList) {
  /** @type {string[]} */
  let items = [];
  if (Array.isArray(rawList)) {
    items = rawList.map((x) => String(x || "").trim()).filter(Boolean);
  } else if (typeof rawList === "string" && rawList.trim()) {
    items = rawList
      .split(/[,\s]+/)
      .map((x) => x.trim())
      .filter(Boolean);
  }
  const unique = new Set(items);
  /** @type {string[]} */
  const ordered = [];
  for (const canonical of BW22_EVIDENCE_TYPES) {
    if (unique.has(canonical)) {
      ordered.push(canonical);
      unique.delete(canonical);
    }
  }
  const rest = [...unique].sort(cmpStr);
  return [...ordered, ...rest];
}

/**
 * Extracts a valid BW-022 diagnostic location from an entity or fallback file.
 * @param {any} entity
 * @param {string} [fallbackFile]
 * @returns {{ file: string, line: number, column?: number }}
 */
function resolveLocation(entity, fallbackFile = "fabric.blood") {
  const loc = entity?.location || entity?.span || null;
  if (loc && typeof loc === "object" && typeof loc.file === "string" && loc.file.trim()) {
    const line = Number.isInteger(loc.line) && loc.line >= 1 ? loc.line : 1;
    return {
      file: loc.file.trim(),
      line,
      ...(Number.isInteger(loc.column) && loc.column >= 1 ? { column: loc.column } : {}),
    };
  }
  if (typeof entity?.file === "string" && entity.file.trim()) {
    const line = Number.isInteger(entity.line) && entity.line >= 1 ? entity.line : 1;
    return { file: entity.file.trim(), line };
  }
  return { file: fallbackFile, line: 1 };
}

/**
 * Normalizes a field validation / input domain constraint into a canonical comparable object.
 * @param {string} fieldName
 * @param {any} rawRule
 * @returns {Record<string, any>}
 */
function normalizeFieldDomain(fieldName, rawRule) {
  if (Array.isArray(rawRule)) {
    return {
      field: fieldName,
      kind: "enum",
      optional: false,
      nullable: false,
      min: null,
      max: null,
      values: [...new Set(rawRule.map((v) => String(v).trim()).filter(Boolean))].sort(cmpStr),
    };
  }
  if (!rawRule || typeof rawRule !== "object") {
    const spec = String(rawRule ?? "any").trim();
    const optional = spec.endsWith("?");
    const baseSpec = optional ? spec.slice(0, -1) : spec;
    return {
      field: fieldName,
      kind: baseSpec || "any",
      optional,
      nullable: false,
      min: null,
      max: null,
      values: null,
    };
  }
  const kind = String(rawRule.kind ?? rawRule.type ?? (Array.isArray(rawRule.values || rawRule.enum) ? "enum" : "any")).trim();
  const minVal =
    typeof rawRule.min === "number"
      ? rawRule.min
      : typeof rawRule.minimum === "number"
        ? rawRule.minimum
        : typeof rawRule.minLength === "number"
          ? rawRule.minLength
          : null;
  const maxVal =
    typeof rawRule.max === "number"
      ? rawRule.max
      : typeof rawRule.maximum === "number"
        ? rawRule.maximum
        : typeof rawRule.maxLength === "number"
          ? rawRule.maxLength
          : null;
  const rawValues = Array.isArray(rawRule.values)
    ? rawRule.values
    : Array.isArray(rawRule.enum)
      ? rawRule.enum
      : null;
  const optional =
    rawRule.optional !== undefined
      ? Boolean(rawRule.optional)
      : rawRule.required !== undefined
        ? !rawRule.required
        : false;
  const nullable = Boolean(rawRule.nullable);

  return {
    field: fieldName,
    kind,
    optional,
    nullable,
    min: minVal,
    max: maxVal,
    values: rawValues ? [...new Set(rawValues.map((v) => String(v).trim()))].sort(cmpStr) : null,
  };
}

/**
 * Extracts normalized input-domain field constraints from an operation/route.
 * @param {Record<string, any>} op
 * @returns {Record<string, Record<string, any>>}
 */
function extractOperationInputDomain(op) {
  /** @type {Record<string, Record<string, any>>} */
  const domain = {};
  const sources = [op.validates, op.input_domain, op.inputDomain, op.inputs, op.request_schema, op.schema, op.params];
  for (const src of sources) {
    if (!src) continue;
    if (Array.isArray(src)) {
      for (const item of src) {
        if (!item || typeof item !== "object") continue;
        const field = String(item.field ?? item.name ?? "").trim();
        if (!field) continue;
        domain[field] = normalizeFieldDomain(field, item);
      }
    } else if (typeof src === "object") {
      const props = src.properties && typeof src.properties === "object" ? src.properties : src;
      const reqSet = new Set(Array.isArray(src.required) ? src.required.map(String) : []);
      for (const [k, v] of Object.entries(props)) {
        if (k === "required" || k === "type" || k === "additionalProperties") continue;
        const merged =
          v && typeof v === "object" && !Array.isArray(v) && reqSet.size > 0 && v.optional === undefined && v.required === undefined
            ? { ...v, required: reqSet.has(k) }
            : v;
        domain[k] = normalizeFieldDomain(k, merged);
      }
    }
  }
  /** @type {Record<string, Record<string, any>>} */
  const sorted = {};
  for (const k of Object.keys(domain).sort(cmpStr)) {
    sorted[k] = domain[k];
  }
  return sorted;
}

/**
 * Extracts normalized exemption descriptor from `ungrounded_ok` / `ungroundedOk`.
 * @param {any} raw
 * @param {string} subject
 * @param {Record<string, any>} [extra]
 * @returns {Record<string, any> | null}
 */
function buildExemptionEntry(raw, subject, extra = {}) {
  if (!raw) return null;
  let reason = "declared";
  let scope = extra.scope || "operation";
  /** @type {string[]} */
  let operations = Array.isArray(extra.operations) ? [...extra.operations].sort(cmpStr) : [];
  if (typeof raw === "string" && raw.trim()) {
    reason = normalizeDirectiveAlias(raw);
  } else if (typeof raw === "object") {
    if (typeof raw.reason === "string" && raw.reason.trim()) {
      reason = normalizeDirectiveAlias(raw.reason);
    }
    if (typeof raw.scope === "string" && raw.scope.trim()) {
      scope = raw.scope.trim();
    }
    if (Array.isArray(raw.operations)) {
      operations = [...new Set(raw.operations.map((x) => String(x).trim()).filter(Boolean))].sort(cmpStr);
    }
  }
  return {
    kind: "ungrounded_ok",
    subject,
    scope,
    reason,
    ...(operations.length > 0 ? { operations } : {}),
    waives_obligations: false,
  };
}

/**
 * Produces a canonical, alias- and formatting-invariant normalized representation of a `FabricGraph`.
 * Strips volatile source spans, comment/directive prefix differences (`@bloodworker` / `@bw` / `@bloodworker`),
 * normalizes camelCase/snake_case keys, and sorts all collections deterministically.
 *
 * @param {Record<string, any>} rawGraph
 * @returns {Record<string, any>}
 */
export function normalizeFabricGraphForRules(rawGraph) {
  const g = rawGraph && typeof rawGraph === "object" ? rawGraph : {};
  const fabricHeader = g.fabric && typeof g.fabric === "object" ? g.fabric : {};
  const fabricName = String(fabricHeader.name ?? g.graph_id ?? "fabric").trim();
  const fabricVersion = String(fabricHeader.version ?? "2.2.0").trim();
  const fabricProfile = String(fabricHeader.profile ?? "verified").trim();
  const tenantKey =
    typeof (fabricHeader.tenant_key ?? fabricHeader.tenantKey) === "string" &&
    String(fabricHeader.tenant_key ?? fabricHeader.tenantKey).trim()
      ? String(fabricHeader.tenant_key ?? fabricHeader.tenantKey).trim()
      : null;

  /** @type {Array<Record<string, any>>} */
  const services = [];
  /** @type {Array<Record<string, any>>} */
  const extraOpsFromServices = [];
  /** @type {Array<Record<string, any>>} */
  const tables = [];
  /** @type {Array<Record<string, any>>} */
  const queueConsumers = [];
  /** @type {Array<Record<string, any>>} */
  const schemaChanges = [];
  /** @type {Array<Record<string, any>>} */
  const exemptions = [];

  for (const svc of Array.isArray(g.services) ? g.services : []) {
    if (!svc || typeof svc !== "object") continue;
    const name = String(svc.name ?? "").trim();
    if (!name) continue;
    const shardKey =
      typeof (svc.shard_key ?? svc.shardKey) === "string" && String(svc.shard_key ?? svc.shardKey).trim()
        ? String(svc.shard_key ?? svc.shardKey).trim()
        : null;
    services.push({
      name,
      profile: typeof svc.profile === "string" ? svc.profile.trim() : fabricProfile,
      shard_key: shardKey,
      tenant_scoped: Boolean(svc.tenant_scoped || svc.tenantScoped || shardKey),
    });

    const svcEx = buildExemptionEntry(svc.ungrounded_ok ?? svc.ungroundedOk, `service:${name}`, { scope: "service" });
    if (svcEx) exemptions.push(svcEx);

    for (const r of Array.isArray(svc.routes) ? svc.routes : []) {
      if (r && typeof r === "object") {
        extraOpsFromServices.push({ ...r, service: r.service || name });
      }
    }
    for (const t of Array.isArray(svc.tables) ? svc.tables : []) {
      if (t && typeof t === "object") {
        tables.push({ ...t, service: t.service || name });
      }
    }
    for (const qc of Array.isArray(svc.queue_consumers ?? svc.queueConsumers) ? svc.queue_consumers ?? svc.queueConsumers : []) {
      if (qc && typeof qc === "object") {
        queueConsumers.push({ ...qc, service: qc.service || name });
      }
    }
    for (const sc of Array.isArray(svc.schema_changes ?? svc.schemaChanges ?? svc.migrations)
      ? svc.schema_changes ?? svc.schemaChanges ?? svc.migrations
      : []) {
      if (typeof sc === "string") {
        schemaChanges.push({ service: name, table: sc.trim(), kind: "migration" });
      } else if (sc && typeof sc === "object") {
        schemaChanges.push({ ...sc, service: sc.service || name });
      }
    }
  }
  services.sort((a, b) => cmpStr(a.name, b.name));

  for (const t of Array.isArray(g.tables) ? g.tables : []) {
    if (t && typeof t === "object") tables.push(t);
  }
  for (const res of Array.isArray(g.resources) ? g.resources : []) {
    if (!res || typeof res !== "object") continue;
    if (res.kind === "table" || res.kind === "state") {
      tables.push(res);
    } else if (res.kind === "queue_consumer") {
      queueConsumers.push({ service: res.service, queue: res.name, ...res.meta });
    }
  }
  for (const qc of Array.isArray(g.queue_consumers ?? g.queueConsumers) ? g.queue_consumers ?? g.queueConsumers : []) {
    if (typeof qc === "string") {
      queueConsumers.push({ service: "fabric", queue: qc.trim() });
    } else if (qc && typeof qc === "object") {
      queueConsumers.push(qc);
    }
  }
  for (const sc of Array.isArray(g.schema_changes ?? g.schemaChanges ?? g.migrations)
    ? g.schema_changes ?? g.schemaChanges ?? g.migrations
    : []) {
    if (typeof sc === "string") {
      schemaChanges.push({ service: "fabric", table: sc.trim(), kind: "migration" });
    } else if (sc && typeof sc === "object") {
      schemaChanges.push(sc);
    }
  }

  // Deduplicate & normalize operations
  const opMap = new Map();
  const rawOps = [...extraOpsFromServices, ...(Array.isArray(g.operations) ? g.operations : [])];
  for (const rawOp of rawOps) {
    if (!rawOp || typeof rawOp !== "object") continue;
    const service = String(rawOp.service ?? "").trim();
    const routeId = String(rawOp.route_id ?? rawOp.routeId ?? rawOp.id ?? "").trim();
    if (!service || !routeId) continue;
    const key = `${service}.${routeId}`;
    const tier = String(rawOp.tier ?? (rawOp.mutating ? "mutating" : "read_only")).trim();
    const needsRaw = Array.isArray(rawOp.needs)
      ? rawOp.needs
      : Array.isArray(rawOp.effects)
        ? rawOp.effects
        : [];
    const needs = [...new Set(needsRaw.map((n) => normalizeDirectiveAlias(n)).filter(Boolean))].sort(cmpStr);
    const outcomes = Array.isArray(rawOp.outcomes)
      ? [...new Set(rawOp.outcomes.map((o) => String(o).trim()).filter(Boolean))].sort(cmpStr)
      : [];
    const shardParam =
      typeof (rawOp.shard_param ?? rawOp.shardParam) === "string" && String(rawOp.shard_param ?? rawOp.shardParam).trim()
        ? String(rawOp.shard_param ?? rawOp.shardParam).trim()
        : null;
    const ungroundedRaw = rawOp.ungrounded_ok ?? rawOp.ungroundedOk ?? null;
    const opEx = buildExemptionEntry(ungroundedRaw, key, { scope: "operation" });
    if (opEx) exemptions.push(opEx);

    const simulate = Boolean(
      rawOp.simulate === true ||
        rawOp.mode === "simulate" ||
        routeId === "simulate" ||
        (typeof rawOp.pattern === "string" && /(?:^|\/)simulate(?:\/|$)/.test(rawOp.pattern.trim()))
    );

    const hasExplicitRetryMeta = Boolean(
      rawOp.idempotency_key ||
        rawOp.idempotencyKey ||
        rawOp.retry_policy ||
        rawOp.retryPolicy ||
        (typeof rawOp.max_attempts === "number" && rawOp.max_attempts > 1) ||
        (typeof rawOp.maxAttempts === "number" && rawOp.maxAttempts > 1)
    );

    opMap.set(key, {
      service,
      route_id: routeId,
      method: typeof rawOp.method === "string" && rawOp.method.trim() ? rawOp.method.trim().toUpperCase() : null,
      pattern: typeof rawOp.pattern === "string" && rawOp.pattern.trim() ? rawOp.pattern.trim() : null,
      tier,
      idempotent: Boolean(rawOp.idempotent || hasExplicitRetryMeta),
      retries:
        typeof rawOp.retries === "number"
          ? rawOp.retries
          : typeof rawOp.max_retries === "number"
            ? rawOp.max_retries
            : Boolean(rawOp.retries),
      duplicate_delivery: Boolean(rawOp.duplicate_delivery || rawOp.duplicateDelivery),
      simulate,
      tenant_scoped: Boolean(
        rawOp.tenant_scoped ||
          rawOp.tenantScoped ||
          rawOp.tenant_required ||
          rawOp.tenantRequired ||
          shardParam ||
          needs.includes("cf.Tenant")
      ),
      external_mutation: Boolean(
        rawOp.external_mutation ||
          rawOp.externalMutation ||
          ((tier === "mutating" || tier === "requires_approval") && needs.some((n) => n.startsWith("ext.")))
      ),
      queue_trigger: Boolean(
        rawOp.trigger === "queue" || rawOp.via === "queue" || rawOp.queue || rawOp.on_queue || rawOp.onQueue
      ),
      shard_param: shardParam,
      needs,
      outcomes,
      input_domain: extractOperationInputDomain(rawOp),
      mutation:
        rawOp.mutation && typeof rawOp.mutation === "object"
          ? {
              kind: String(rawOp.mutation.kind ?? "entity"),
              reversible: Boolean(rawOp.mutation.reversible),
            }
          : null,
      ungrounded_ok: opEx ? { reason: opEx.reason } : null,
      _location: resolveLocation(rawOp),
    });
  }
  const operations = [...opMap.values()].sort((a, b) => cmpStr(`${a.service}.${a.route_id}`, `${b.service}.${b.route_id}`));

  // Normalize edges
  /** @type {Array<Record<string, any>>} */
  const edges = [];
  for (const rawEdge of Array.isArray(g.edges) ? g.edges : []) {
    if (!rawEdge || typeof rawEdge !== "object") continue;
    const from = String(rawEdge.from ?? "").trim();
    const to = String(rawEdge.to ?? "").trim();
    const via = String(rawEdge.via ?? rawEdge.kind ?? "rpc").trim().toLowerCase();
    const scopes = Array.isArray(rawEdge.scopes)
      ? [...new Set(rawEdge.scopes.map((s) => String(s).trim()).filter(Boolean))].sort(cmpStr)
      : [];
    const route = typeof rawEdge.route === "string" && rawEdge.route.trim() ? rawEdge.route.trim() : null;
    const event = typeof rawEdge.event === "string" && rawEdge.event.trim() ? rawEdge.event.trim() : null;
    edges.push({
      from,
      to,
      via,
      route,
      event,
      scopes,
      _location: resolveLocation(rawEdge),
    });
  }
  edges.sort((a, b) =>
    cmpStr(`${a.via}:${a.from}->${a.to}:${a.route || ""}:${a.event || ""}`, `${b.via}:${b.from}->${b.to}:${b.route || ""}:${b.event || ""}`)
  );

  // Normalize workflows (plus legacy sagas if present)
  /** @type {Array<Record<string, any>>} */
  const workflows = [];
  for (const rawWf of Array.isArray(g.workflows) ? g.workflows : []) {
    if (!rawWf || typeof rawWf !== "object") continue;
    const id = String(rawWf.id ?? rawWf.name ?? "").trim();
    if (!id) continue;
    const wfService = String(rawWf.service ?? "").trim();
    const rawKey = Array.isArray(rawWf.key)
      ? rawWf.key
      : typeof rawWf.key === "string"
        ? rawWf.key.split(",")
        : [];
    const key = rawKey.map((k) => String(k).trim()).filter(Boolean);
    const terminal = Array.isArray(rawWf.terminal)
      ? [...new Set(rawWf.terminal.map((t) => String(t).trim()).filter(Boolean))].sort(cmpStr)
      : typeof rawWf.terminal === "string"
        ? [...new Set(rawWf.terminal.split(",").map((t) => t.trim()).filter(Boolean))].sort(cmpStr)
        : [];
    const maxMutating =
      typeof (rawWf.max_mutating_attempts ?? rawWf.maxMutatingAttempts) === "number"
        ? rawWf.max_mutating_attempts ?? rawWf.maxMutatingAttempts
        : 3;
    const maxLookup =
      typeof (rawWf.max_lookup_attempts ?? rawWf.maxLookupAttempts) === "number"
        ? rawWf.max_lookup_attempts ?? rawWf.maxLookupAttempts
        : 2;

    const wfEx = buildExemptionEntry(rawWf.ungrounded_ok ?? rawWf.ungroundedOk, id, { scope: "workflow" });
    if (wfEx) exemptions.push(wfEx);

    /** @type {Array<Record<string, any>>} */
    const transitions = [];
    for (const tr of Array.isArray(rawWf.transitions) ? rawWf.transitions : []) {
      if (!tr || typeof tr !== "object") continue;
      const trId = String(tr.id ?? "").trim();
      const from = String(tr.from ?? "").trim();
      const call = String(tr.call ?? "").trim();
      /** @type {Record<string, string>} */
      const outcomesMap = {};
      if (tr.outcomes && typeof tr.outcomes === "object") {
        for (const k of Object.keys(tr.outcomes).sort(cmpStr)) {
          outcomesMap[k.trim()] = String(tr.outcomes[k]).trim();
        }
      }
      transitions.push({
        id: trId,
        from,
        call,
        outcomes: outcomesMap,
        _location: resolveLocation(tr),
      });
    }
    transitions.sort((a, b) => cmpStr(`${a.id}:${a.from}:${a.call}`, `${b.id}:${b.from}:${b.call}`));

    workflows.push({
      id,
      service: wfService,
      initial: String(rawWf.initial ?? "pending").trim(),
      key,
      terminal,
      recovery: rawWf.recovery ? String(rawWf.recovery).trim() : null,
      max_mutating_attempts: maxMutating,
      max_lookup_attempts: maxLookup,
      bounds: rawWf.bounds && typeof rawWf.bounds === "object" ? normalizeBoundsObject(rawWf.bounds) : {},
      transitions,
      _location: resolveLocation(rawWf),
    });
  }
  for (const rawSaga of Array.isArray(g.sagas) ? g.sagas : []) {
    if (!rawSaga || typeof rawSaga !== "object") continue;
    const id = String(rawSaga.id ?? rawSaga.name ?? "").trim();
    if (!id || workflows.some((w) => w.id === id)) continue;
    const steps = Array.isArray(rawSaga.steps) ? rawSaga.steps : [];
    workflows.push({
      id,
      service: String(steps[0]?.service ?? "fabric").trim(),
      initial: "pending",
      key: tenantKey ? [tenantKey, "request_id"] : ["request_id"],
      terminal: ["completed", "compensated"],
      recovery: "review",
      max_mutating_attempts: 3,
      max_lookup_attempts: 2,
      bounds: {},
      transitions: steps.map((s, idx) => ({
        id: `step_${idx + 1}`,
        from: idx === 0 ? "pending" : `step_${idx}_ok`,
        call: `${s.service}.${s.action}`,
        outcomes: { ok: idx === steps.length - 1 ? "completed" : `step_${idx + 1}_ok`, unknown: "review" },
        _location: resolveLocation(rawSaga),
      })),
      _location: resolveLocation(rawSaga),
    });
  }
  workflows.sort((a, b) => cmpStr(a.id, b.id));

  // Normalize tables
  /** @type {Array<Record<string, any>>} */
  const normalizedTables = [];
  for (const t of tables) {
    const service = String(t.service ?? "fabric").trim();
    const name = String(t.name ?? t.table ?? t.id ?? "").trim();
    if (!name) continue;
    const owner = String(t.owner ?? (t.scope === "shard" ? "tenant" : "service")).trim();
    const shardKey =
      typeof (t.shard_key ?? t.shardKey) === "string" && String(t.shard_key ?? t.shardKey).trim()
        ? String(t.shard_key ?? t.shardKey).trim()
        : null;
    if (t.schema_change || t.schemaChange || t.migration) {
      schemaChanges.push({
        service,
        table: name,
        kind: typeof t.migration === "string" ? t.migration : "table_migration",
        _location: resolveLocation(t),
      });
    }
    normalizedTables.push({
      service,
      name,
      scope: String(t.scope ?? "service").trim(),
      owner,
      shard_key: shardKey,
      tenant_scoped: Boolean(t.tenant_scoped || t.tenantScoped || owner === "tenant" || t.scope === "shard" || shardKey),
      _location: resolveLocation(t),
    });
  }
  normalizedTables.sort((a, b) => cmpStr(`${a.service}:${a.name}`, `${b.service}:${b.name}`));

  // Normalize queue consumers
  /** @type {Array<Record<string, any>>} */
  const normalizedQueueConsumers = [];
  for (const qc of queueConsumers) {
    const service = String(qc.service ?? "fabric").trim();
    const queue = String(qc.queue ?? qc.queue_name ?? qc.queueName ?? qc.name ?? "").trim();
    if (!queue) continue;
    normalizedQueueConsumers.push({
      service,
      queue,
      dlq: typeof qc.dlq === "string" && qc.dlq.trim() ? qc.dlq.trim() : null,
      max_retries: typeof (qc.max_retries ?? qc.maxRetries) === "number" ? qc.max_retries ?? qc.maxRetries : null,
      _location: resolveLocation(qc),
    });
  }
  normalizedQueueConsumers.sort((a, b) => cmpStr(`${a.service}:${a.queue}`, `${b.service}:${b.queue}`));

  // Normalize schema changes
  const seenSchemaMap = new Map();
  for (const sc of schemaChanges) {
    const service = String(sc.service ?? "fabric").trim();
    const table = String(sc.table ?? sc.name ?? sc.id ?? "migration").trim();
    const kind = String(sc.kind ?? sc.operation ?? "migration").trim();
    const scKey = `${service}:${table}:${kind}`;
    seenSchemaMap.set(scKey, {
      service,
      table,
      kind,
      _location: resolveLocation(sc),
    });
  }
  const normalizedSchemaChanges = [...seenSchemaMap.values()].sort((a, b) =>
    cmpStr(`${a.service}:${a.table}:${a.kind}`, `${b.service}:${b.table}:${b.kind}`)
  );

  // Explicit graph exemptions
  for (const rawEx of Array.isArray(g.exemptions) ? g.exemptions : []) {
    if (typeof rawEx === "string" && rawEx.trim()) {
      const ex = buildExemptionEntry(rawEx, rawEx.trim(), { scope: "graph" });
      if (ex) exemptions.push(ex);
    } else if (rawEx && typeof rawEx === "object") {
      const subj = String(rawEx.subject ?? rawEx.operation ?? rawEx.service ?? "fabric").trim();
      const ex = buildExemptionEntry(rawEx, subj, {
        scope: rawEx.scope || "operation",
        operations: rawEx.operations,
      });
      if (ex) exemptions.push(ex);
    }
  }
  const dedupedExemptions = deduplicateExemptions(exemptions);

  // Normalize effects
  /** @type {Array<Record<string, any>>} */
  const effects = [];
  for (const rawEff of Array.isArray(g.effects) ? g.effects : []) {
    if (typeof rawEff === "string" && rawEff.trim()) {
      const name = normalizeDirectiveAlias(rawEff);
      effects.push({
        name,
        kind: name,
        service: null,
        operation: null,
        subject: null,
        tier: null,
        classified: undefined,
        _location: { file: "fabric.blood", line: 1 },
      });
    } else if (rawEff && typeof rawEff === "object") {
      const name = normalizeDirectiveAlias(rawEff.effect ?? rawEff.name ?? rawEff.kind ?? rawEff.id ?? "unknown_effect");
      const kind = normalizeDirectiveAlias(rawEff.condition ?? rawEff.kind ?? name);
      const service = typeof rawEff.service === "string" && rawEff.service.trim() ? rawEff.service.trim() : null;
      const operation =
        typeof rawEff.operation === "string" && rawEff.operation.trim()
          ? rawEff.operation.trim()
          : service && typeof (rawEff.route_id ?? rawEff.routeId) === "string"
            ? `${service}.${String(rawEff.route_id ?? rawEff.routeId).trim()}`
            : null;
      const subject =
        typeof rawEff.subject === "string" && rawEff.subject.trim()
          ? rawEff.subject.trim()
          : operation || (service ? `service:${service}` : name);
      effects.push({
        name,
        kind,
        service,
        operation,
        subject,
        tier: typeof rawEff.tier === "string" ? rawEff.tier.trim() : null,
        classified: typeof rawEff.classified === "boolean" ? rawEff.classified : undefined,
        _location: resolveLocation(rawEff),
      });
    }
  }
  effects.sort((a, b) =>
    cmpStr(`${a.name}:${a.kind}:${a.subject || ""}:${a.tier || ""}`, `${b.name}:${b.kind}:${b.subject || ""}:${b.tier || ""}`)
  );

  // Normalize negative controls if declared on graph
  const negativeControls = normalizeNegativeControls(g.negative_controls ?? g.negativeControls ?? g.mutants);

  const semanticCore = {
    schema_version: BW22_SCHEMA_VERSION,
    graph_id: String(g.graph_id ?? fabricName).trim(),
    fabric: {
      name: fabricName,
      version: fabricVersion,
      profile: fabricProfile,
      tenant_key: tenantKey,
    },
    services,
    edges: edges.map(({ _location, ...rest }) => rest),
    operations: operations.map(({ _location, ...rest }) => rest),
    workflows: workflows.map(({ _location, transitions, ...rest }) => ({
      ...rest,
      transitions: transitions.map(({ _location: _trLoc, ...trRest }) => trRest),
    })),
    tables: normalizedTables.map(({ _location, ...rest }) => rest),
    queue_consumers: normalizedQueueConsumers.map(({ _location, ...rest }) => rest),
    schema_changes: normalizedSchemaChanges.map(({ _location, ...rest }) => rest),
    effects: effects.map(({ _location, ...rest }) => rest),
    exemptions: dedupedExemptions,
    negative_controls: negativeControls,
    bounds: g.bounds && typeof g.bounds === "object" ? normalizeBoundsObject(g.bounds) : {},
    assumptions: Array.isArray(g.assumptions)
      ? [...new Set(g.assumptions.map((a) => normalizeDirectiveAlias(a)).filter(Boolean))].sort(cmpStr)
      : [],
    review_policy:
      typeof (g.review_policy ?? g.reviewPolicy) === "string" && String(g.review_policy ?? g.reviewPolicy).trim()
        ? String(g.review_policy ?? g.reviewPolicy).trim()
        : null,
  };

  const normalized_digest = sha256Hex(canonicalJson(semanticCore));

  return {
    ...semanticCore,
    _edgesWithLoc: edges,
    _operationsWithLoc: operations,
    _workflowsWithLoc: workflows,
    _tablesWithLoc: normalizedTables,
    _queueConsumersWithLoc: normalizedQueueConsumers,
    _schemaChangesWithLoc: normalizedSchemaChanges,
    _effectsWithLoc: effects,
    normalized_digest,
  };
}

/**
 * @param {Array<Record<string, any>>} list
 * @returns {Array<Record<string, any>>}
 */
function deduplicateExemptions(list) {
  const map = new Map();
  for (const ex of list || []) {
    if (!ex || typeof ex !== "object") continue;
    const opsKey = Array.isArray(ex.operations) ? ex.operations.join(",") : "";
    const k = `${ex.kind || "ungrounded_ok"}|${ex.subject}|${ex.scope || "operation"}|${opsKey}`;
    const prev = map.get(k);
    if (!prev) {
      map.set(k, {
        kind: String(ex.kind || "ungrounded_ok"),
        subject: String(ex.subject || "fabric"),
        scope: String(ex.scope || "operation"),
        reason: String(ex.reason || "declared"),
        ...(Array.isArray(ex.operations) && ex.operations.length > 0
          ? { operations: [...new Set(ex.operations.map(String))].sort(cmpStr) }
          : {}),
        waives_obligations: false,
      });
    }
  }
  return [...map.values()].sort((a, b) =>
    cmpStr(`${a.kind}:${a.subject}:${a.scope}:${a.reason}`, `${b.kind}:${b.subject}:${b.scope}:${b.reason}`)
  );
}

/**
 * @param {any} raw
 * @returns {Record<string, number>}
 */
function normalizeBoundsObject(raw) {
  /** @type {Record<string, number>} */
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const k of Object.keys(raw).sort(cmpStr)) {
    if (typeof raw[k] === "number" && Number.isFinite(raw[k])) {
      out[k] = raw[k];
    }
  }
  return out;
}

/**
 * @param {any} raw
 * @returns {Array<{ id: string, enabled: boolean }>}
 */
function normalizeNegativeControls(raw) {
  if (!raw) return [];
  /** @type {Array<{ id: string, enabled: boolean }>} */
  const list = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string" && item.trim()) {
        list.push({ id: item.trim(), enabled: true });
      } else if (item && typeof item === "object") {
        const id = String(item.id ?? item.name ?? "").trim();
        if (id) {
          list.push({ id, enabled: item.enabled !== false && item.disabled !== true });
        }
      }
    }
  } else if (typeof raw === "object") {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === "boolean") {
        list.push({ id: k.trim(), enabled: v });
      } else if (v && typeof v === "object") {
        list.push({ id: k.trim(), enabled: /** @type {any} */ (v).enabled !== false });
      }
    }
  }
  return list.sort((a, b) => cmpStr(a.id, b.id));
}

/**
 * @param {Record<string, any>} op
 * @returns {boolean}
 */
function isMutatingOp(op) {
  return op.tier === "mutating" || op.tier === "requires_approval" || op.mutation !== null;
}

/**
 * Normalizes `opts.classifiedEffects` into a lookup Map.
 * @param {any} rawClassified
 * @returns {Map<string, Record<string, any>>}
 */
function parseClassifiedEffectsOption(rawClassified) {
  const map = new Map();
  if (!rawClassified) return map;
  if (rawClassified instanceof Set || Array.isArray(rawClassified)) {
    for (const item of rawClassified) {
      if (typeof item === "string" && item.trim()) {
        map.set(normalizeDirectiveAlias(item), { classified: true });
      } else if (item && typeof item === "object") {
        const key = normalizeDirectiveAlias(item.effect ?? item.name ?? item.id ?? "");
        if (key) map.set(key, { classified: true, ...item });
      }
    }
  } else if (typeof rawClassified === "object") {
    for (const [k, v] of Object.entries(rawClassified)) {
      const key = normalizeDirectiveAlias(k);
      if (!key) continue;
      if (v === true) {
        map.set(key, { classified: true });
      } else if (typeof v === "string" && v.trim()) {
        map.set(key, { classified: true, condition: v.trim() });
      } else if (v && typeof v === "object") {
        map.set(key, { classified: /** @type {any} */ (v).classified !== false, ...v });
      }
    }
  }
  return map;
}

/**
 * 1. Derives a deterministic, versioned `ObligationPlan` (`BW-022` §§3.1.5, 3.2, 6.3, 7 T01)
 * covering all 7 §3.2 effect-to-obligation conditions, merging authored obligations by `rule_id`,
 * detecting conflicts (`BW_RULE_CONFLICT`), missing oracles (`BW_RULE_ORACLE_MISSING`),
 * and unclassified effects (`BW_EFFECT_UNCLASSIFIED`), while recording `ungrounded_ok` exemptions
 * without ever waiving or satisfying any mandatory obligation.
 *
 * @param {Record<string, any>} graph
 * @param {Record<string, any>} [opts]
 * @returns {{
 *   ok: boolean,
 *   verdict: "pass" | "blocked",
 *   plan: Record<string, any>,
 *   diagnostics: Array<Record<string, any>>,
 *   blockers: string[],
 * }}
 */
export function deriveObligationPlan(graph, opts = {}) {
  if (
    graph &&
    typeof graph === "object" &&
    !Array.isArray(graph.workflows) &&
    graph.kind !== "FabricGraph" &&
    (graph.graph || graph.fabricGraph)
  ) {
    const bag = graph;
    return deriveObligationPlan(bag.graph || bag.fabricGraph, { ...bag, ...opts });
  }
  const norm = normalizeFabricGraphForRules(graph);
  const serviceSet = new Set(norm.services.map((s) => s.name));
  const opByCall = new Map();
  for (const op of norm._operationsWithLoc) {
    opByCall.set(`${op.service}.${op.route_id}`, op);
  }

  /** @type {Array<Record<string, any>>} */
  const diagnostics = [];
  /** @type {Map<string, Record<string, any>>} */
  const generatedById = new Map();
  /** @type {Set<string>} */
  const assumptionsSet = new Set(norm.assumptions);

  if (Array.isArray(opts.assumptions)) {
    for (const a of opts.assumptions) {
      const s = normalizeDirectiveAlias(a);
      if (s) assumptionsSet.add(s);
    }
  }

  /**
   * Registers a generated §3.2 obligation deterministically.
   * @param {keyof typeof BW22_EFFECT_RULE_SPECS} conditionKey
   * @param {string} subject
   * @param {string[]} applicableOps
   */
  const addGeneratedRule = (conditionKey, subject, applicableOps = []) => {
    const spec = BW22_EFFECT_RULE_SPECS[conditionKey];
    if (!spec) return;
    const ruleId = `${spec.prefix}-${sanitizeRuleIdSegment(subject)}`;
    const existing = generatedById.get(ruleId);
    const mergedOps = [
      ...new Set([...(existing?.applicable_operations || []), ...applicableOps.filter(Boolean)]),
    ].sort(cmpStr);
    generatedById.set(ruleId, {
      rule_id: ruleId,
      version: BW22_RULE_VERSION,
      origin: "generated",
      condition: spec.condition,
      subject,
      oracle: spec.oracle,
      checks: [...spec.checks],
      evidence_types: normalizeEvidenceTypes(spec.evidence_types),
      applicable_operations: mergedOps,
      protected: true,
      waived: false,
    });
  };

  // Precompute which operations are called by workflow transitions or queue edges
  const workflowCalledOps = new Set();
  const queueTargetedServices = new Set();
  for (const wf of norm._workflowsWithLoc) {
    for (const tr of wf.transitions) {
      if (tr.call) workflowCalledOps.add(tr.call);
    }
  }
  for (const ed of norm._edgesWithLoc) {
    if (ed.via === "queue" && ed.to) {
      queueTargetedServices.add(ed.to);
    }
  }

  // Condition 1: mutating_with_retries -> scoped_key_replay_and_conflict
  for (const op of norm._operationsWithLoc) {
    const opId = `${op.service}.${op.route_id}`;
    if (!isMutatingOp(op)) continue;
    const hasRetriesOrDup =
      op.idempotent ||
      Boolean(op.retries) ||
      op.duplicate_delivery ||
      op.queue_trigger ||
      workflowCalledOps.has(opId) ||
      queueTargetedServices.has(op.service);
    if (hasRetriesOrDup) {
      addGeneratedRule("mutating_with_retries", opId, [opId]);
    }
  }

  // Condition 2: tenant_scoped -> tenant_isolation_two_tenants
  const fabricTenantKey = norm.fabric.tenant_key;
  let sawTenantTrigger = false;
  for (const wf of norm._workflowsWithLoc) {
    const wfUsesTenant =
      wf.key.some((k) => k === "tenant_id" || (fabricTenantKey && k === fabricTenantKey) || /tenant/i.test(k));
    if (wfUsesTenant) {
      sawTenantTrigger = true;
      const wfOps = wf.transitions.map((t) => t.call).filter(Boolean);
      addGeneratedRule("tenant_scoped", wf.id, wfOps);
    }
  }
  for (const op of norm._operationsWithLoc) {
    if (op.tenant_scoped) {
      sawTenantTrigger = true;
      const opId = `${op.service}.${op.route_id}`;
      addGeneratedRule("tenant_scoped", opId, [opId]);
    }
  }
  for (const tbl of norm._tablesWithLoc) {
    if (tbl.tenant_scoped) {
      sawTenantTrigger = true;
      addGeneratedRule("tenant_scoped", `${tbl.service}:table:${tbl.name}`, []);
    }
  }
  for (const svc of norm.services) {
    if (svc.tenant_scoped) {
      sawTenantTrigger = true;
      const svcOps = norm._operationsWithLoc.filter((o) => o.service === svc.name).map((o) => `${o.service}.${o.route_id}`);
      addGeneratedRule("tenant_scoped", `service:${svc.name}`, svcOps);
    }
  }
  if (fabricTenantKey && !sawTenantTrigger) {
    addGeneratedRule("tenant_scoped", `fabric:${norm.fabric.name}`, []);
  }

  // Condition 3: external_mutation -> durable_intent_uncertainty_recovery
  const externalMutCoveredOps = new Set();
  for (const wf of norm._workflowsWithLoc) {
    /** @type {string[]} */
    const extMutCalls = [];
    for (const tr of wf.transitions) {
      const targetOp = opByCall.get(tr.call);
      const calleeSvc = tr.call.split(".")[0] || "";
      const crossService = Boolean(calleeSvc && calleeSvc !== wf.service);
      const matchingEdge = norm._edgesWithLoc.find((e) => e.from === wf.service && e.to === calleeSvc);
      const isMutCall =
        (targetOp && isMutatingOp(targetOp)) ||
        (!targetOp && matchingEdge && (matchingEdge.scopes.includes("mutating") || matchingEdge.via === "queue"));
      if (isMutCall && (crossService || matchingEdge)) {
        extMutCalls.push(tr.call);
        externalMutCoveredOps.add(tr.call);
      }
    }
    if (extMutCalls.length > 0) {
      addGeneratedRule("external_mutation", wf.id, extMutCalls);
    }
  }
  for (const op of norm._operationsWithLoc) {
    const opId = `${op.service}.${op.route_id}`;
    if (op.external_mutation) {
      externalMutCoveredOps.add(opId);
      addGeneratedRule("external_mutation", opId, [opId]);
    }
  }
  for (const ed of norm._edgesWithLoc) {
    const edgeMutating = ed.scopes.includes("mutating") || ed.via === "queue";
    if (!edgeMutating || !ed.from || !ed.to) continue;
    const targetMutOps = norm._operationsWithLoc
      .filter((o) => o.service === ed.to && isMutatingOp(o))
      .map((o) => `${o.service}.${o.route_id}`);
    const alreadyCovered = targetMutOps.length > 0 && targetMutOps.every((opId) => externalMutCoveredOps.has(opId));
    if (!alreadyCovered && ed.scopes.includes("mutating")) {
      addGeneratedRule("external_mutation", `edge:${ed.from}->${ed.to}`, targetMutOps);
    }
  }

  // Condition 4: queue_consumer -> queue_dup_restart_dlq
  for (const qc of norm._queueConsumersWithLoc) {
    addGeneratedRule("queue_consumer", `${qc.service}:queue:${qc.queue}`, []);
  }
  for (const op of norm._operationsWithLoc) {
    if (op.queue_trigger) {
      const opId = `${op.service}.${op.route_id}`;
      addGeneratedRule("queue_consumer", opId, [opId]);
    }
  }
  for (const ed of norm._edgesWithLoc) {
    if (ed.via === "queue") {
      const target = ed.to || ed.event || "queue";
      const subject = `edge:${ed.from || "producer"}->${target}:queue`;
      addGeneratedRule("queue_consumer", subject, []);
    }
  }

  // Condition 5: state_transition -> legal_predecessor_atomic_terminal
  for (const wf of norm._workflowsWithLoc) {
    if (wf.transitions.length > 0) {
      const wfOps = wf.transitions.map((t) => t.call).filter(Boolean);
      addGeneratedRule("state_transition", wf.id, wfOps);
    }
  }

  // Condition 6: schema_change -> migration_rehearsal_and_recovery
  for (const sc of norm._schemaChangesWithLoc) {
    addGeneratedRule("schema_change", `${sc.service}:${sc.table}`, []);
  }

  // Condition 7: read_only_or_simulate -> zero_durable_mutation_in_ro_simulate
  for (const op of norm._operationsWithLoc) {
    if (op.tier === "read_only" || op.simulate) {
      const opId = `${op.service}.${op.route_id}`;
      addGeneratedRule("read_only_or_simulate", opId, [opId]);
    }
  }

  // Inspect explicit `graph.effects` for classified §3.2 triggers vs unrecognized/unclassified effects
  const classifiedOptMap = parseClassifiedEffectsOption(opts.classifiedEffects);
  /** @type {string[]} */
  const unrecognizedEffects = [];

  for (const eff of norm._effectsWithLoc) {
    const optEntry = classifiedOptMap.get(eff.name) || classifiedOptMap.get(eff.kind) || null;
    const isServiceRpc = /^service\.([a-z0-9][a-z0-9-]{0,62})$/.exec(eff.name);
    const isKnownBuiltin =
      eff.classified !== false &&
      (BUILTIN_CLASSIFIED_EFFECTS.has(eff.name) ||
        BUILTIN_CLASSIFIED_EFFECTS.has(eff.kind) ||
        Boolean(isServiceRpc && (serviceSet.size === 0 || serviceSet.has(isServiceRpc[1]))));

    const isClassified = Boolean((optEntry && optEntry.classified !== false) || isKnownBuiltin);

    if (!isClassified) {
      unrecognizedEffects.push(eff.name);
      diagnostics.push(
        validateDiagnostic({
          code: "BW_EFFECT_UNCLASSIFIED",
          rule_id: null,
          service: eff.service,
          operation: eff.operation,
          location: eff._location,
          expected: "Classified effect in accepted design or opts.classifiedEffects",
          observed: eff.name,
          repair: `Classify effect '${eff.name}' under an explicit BW-022 effect category and record external adapter assumptions in the accepted design.`,
          owner: "design",
          retryable: false,
        })
      );
      continue;
    }

    if (optEntry?.assumption) {
      assumptionsSet.add(String(optEntry.assumption).trim());
    }

    const mappedCondition = optEntry?.condition || ( Object.prototype.hasOwnProperty.call(BW22_EFFECT_RULE_SPECS, eff.kind) ? eff.kind : null );
    if (mappedCondition && Object.prototype.hasOwnProperty.call(BW22_EFFECT_RULE_SPECS, mappedCondition)) {
      const subj = optEntry?.subject || eff.subject || eff.operation || eff.name;
      addGeneratedRule(
        /** @type {keyof typeof BW22_EFFECT_RULE_SPECS} */ (mappedCondition),
        subj,
        eff.operation ? [eff.operation] : []
      );
    }
  }

  // Merge generated obligations with authored obligations by `rule_id`
  const rawAuthoredList = [
    ...(Array.isArray(graph?.authored_obligations) ? graph.authored_obligations : []),
    ...(Array.isArray(graph?.authoredObligations) ? graph.authoredObligations : []),
    ...(Array.isArray(graph?.obligations) ? graph.obligations : []),
    ...(Array.isArray(opts.authoredObligations) ? opts.authoredObligations : []),
  ];

  /** @type {Map<string, Record<string, any>>} */
  const mergedById = new Map(generatedById);
  /** @type {Map<string, string>} */
  const seenAuthoredPayloads = new Map();

  for (const rawOb of rawAuthoredList) {
    if (!rawOb || typeof rawOb !== "object") continue;
    const ruleId = String(rawOb.rule_id ?? rawOb.id ?? "").trim();
    if (!ruleId) continue;
    const loc = resolveLocation(rawOb);
    const subject = String(rawOb.subject ?? "").trim();
    const oracle = String(rawOb.oracle ?? "").trim();

    if (!oracle) {
      diagnostics.push(
        validateDiagnostic({
          code: "BW_RULE_ORACLE_MISSING",
          rule_id: ruleId,
          service: typeof rawOb.service === "string" ? rawOb.service : null,
          operation: typeof rawOb.operation === "string" ? rawOb.operation : null,
          location: loc,
          expected: "Non-empty executable oracle identifier",
          observed: rawOb.oracle ?? null,
          repair: `Declare a domain-specific executable oracle predicate on obligation '${ruleId}'.`,
          owner: "design",
          retryable: false,
        })
      );
      continue;
    }

    const evTypes = normalizeEvidenceTypes(
      rawOb.evidence_types ?? rawOb.requiredEvidence ?? rawOb.evidence ?? ["bounded_model", "workerd", "persisted_state"]
    );
    const obBounds = rawOb.bounds && typeof rawOb.bounds === "object" ? normalizeBoundsObject(rawOb.bounds) : {};
    const obAssumptions = Array.isArray(rawOb.assumptions)
      ? [...new Set(rawOb.assumptions.map((a) => normalizeDirectiveAlias(a)).filter(Boolean))].sort(cmpStr)
      : [];
    for (const a of obAssumptions) assumptionsSet.add(a);

    const obMustReject = Array.isArray(rawOb.must_reject ?? rawOb.mustReject)
      ? [...new Set((rawOb.must_reject ?? rawOb.mustReject).map((m) => String(m).trim()).filter(Boolean))].sort(cmpStr)
      : [];
    const obScenarios = Array.isArray(rawOb.scenarios)
      ? [...new Set(rawOb.scenarios.map((s) => String(s).trim()).filter(Boolean))].sort(cmpStr)
      : [];
    const obReviewPolicy =
      typeof (rawOb.review_policy ?? rawOb.reviewPolicy) === "string" &&
      String(rawOb.review_policy ?? rawOb.reviewPolicy).trim()
        ? String(rawOb.review_policy ?? rawOb.reviewPolicy).trim()
        : null;

    const normalizedAuthored = {
      rule_id: ruleId,
      version: Number.isInteger(rawOb.version) && rawOb.version >= 1 ? rawOb.version : BW22_RULE_VERSION,
      origin: "authored",
      condition: typeof rawOb.condition === "string" ? rawOb.condition : null,
      subject: subject || norm.graph_id,
      oracle,
      checks: Array.isArray(rawOb.checks) ? [...new Set(rawOb.checks.map(String))].sort(cmpStr) : [oracle],
      evidence_types: evTypes.length > 0 ? evTypes : ["bounded_model", "workerd", "persisted_state"],
      applicable_operations: Array.isArray(rawOb.applicable_operations)
        ? [...new Set(rawOb.applicable_operations.map(String))].sort(cmpStr)
        : [],
      ...(Object.keys(obBounds).length > 0 ? { bounds: obBounds } : {}),
      ...(obAssumptions.length > 0 ? { assumptions: obAssumptions } : {}),
      ...(obMustReject.length > 0 ? { must_reject: obMustReject } : {}),
      ...(obScenarios.length > 0 ? { scenarios: obScenarios } : {}),
      ...(obReviewPolicy ? { review_policy: obReviewPolicy } : {}),
      protected: rawOb.protected !== false,
      waived: false,
    };

    // Deduplicate exact identical authored entries (e.g. if passed in both graph and opts)
    const canonicalAuthoredStr = canonicalJson(normalizedAuthored);
    if (seenAuthoredPayloads.get(ruleId) === canonicalAuthoredStr) {
      continue;
    }
    seenAuthoredPayloads.set(ruleId, canonicalAuthoredStr);

    const existing = mergedById.get(ruleId);
    if (!existing) {
      mergedById.set(ruleId, normalizedAuthored);
      continue;
    }

    if (existing.subject !== normalizedAuthored.subject || existing.oracle !== normalizedAuthored.oracle) {
      diagnostics.push(
        validateDiagnostic({
          code: "BW_RULE_CONFLICT",
          rule_id: ruleId,
          service: typeof rawOb.service === "string" ? rawOb.service : null,
          operation: null,
          location: loc,
          expected: { subject: existing.subject, oracle: existing.oracle },
          observed: { subject: normalizedAuthored.subject, oracle: normalizedAuthored.oracle },
          repair: `Align subject and oracle for '${ruleId}' or assign a distinct rule_id for the domain predicate.`,
          owner: "design",
          retryable: false,
        })
      );
      continue;
    }

    // Compatible merge: preserve union (superset) of required evidence_types, checks, and metadata
    const mergedEvidence = normalizeEvidenceTypes([...existing.evidence_types, ...normalizedAuthored.evidence_types]);
    const mergedChecks = [...new Set([...(existing.checks || []), ...(normalizedAuthored.checks || [])])].sort(cmpStr);
    const mergedApplicableOps = [
      ...new Set([...(existing.applicable_operations || []), ...(normalizedAuthored.applicable_operations || [])]),
    ].sort(cmpStr);

    mergedById.set(ruleId, {
      ...existing,
      ...normalizedAuthored,
      origin: existing.origin === "generated" ? "merged" : existing.origin,
      condition: existing.condition || normalizedAuthored.condition,
      evidence_types: mergedEvidence,
      checks: mergedChecks,
      applicable_operations: mergedApplicableOps,
      protected: existing.protected || normalizedAuthored.protected,
      waived: false,
    });
  }

  // Collect exemptions (never waiving any obligation!)
  const extraOptExemptions = [];
  for (const rawEx of Array.isArray(opts.exemptions) ? opts.exemptions : []) {
    if (typeof rawEx === "string" && rawEx.trim()) {
      const ex = buildExemptionEntry(rawEx, rawEx.trim(), { scope: "opts" });
      if (ex) extraOptExemptions.push(ex);
    } else if (rawEx && typeof rawEx === "object") {
      const ex = buildExemptionEntry(rawEx, String(rawEx.subject ?? "fabric"), {
        scope: rawEx.scope || "operation",
        operations: rawEx.operations,
      });
      if (ex) extraOptExemptions.push(ex);
    }
  }
  const allExemptions = deduplicateExemptions([...norm.exemptions, ...extraOptExemptions]);

  const sortedObligations = [...mergedById.values()].sort((a, b) => cmpStr(a.rule_id, b.rule_id));
  const graphDigest =
    !opts.useNormalizedGraphDigest && typeof graph?.graph_digest === "string" && DIGEST_64_RE.test(graph.graph_digest)
      ? graph.graph_digest
      : norm.normalized_digest;
  const policyRevision =
    typeof opts.policyRevision === "string" && opts.policyRevision.trim()
      ? opts.policyRevision.trim()
      : BW22_POLICY_REVISION;

  const planCore = {
    schema_version: BW22_SCHEMA_VERSION,
    kind: "ObligationPlan",
    ...(graph?.isFixture === true ? { isFixture: true } : {}),
    policy_revision: policyRevision,
    graph_digest: graphDigest,
    normalized_contract_digest: norm.normalized_digest,
    obligations: sortedObligations,
    assumptions: [...assumptionsSet].sort(cmpStr),
    unrecognized_effects: [...new Set(unrecognizedEffects)].sort(cmpStr),
    exemptions: allExemptions,
  };

  // Compute plan_digest over canonical semantic fields (excluding caller-stubbed graph_digest if volatile)
  const plan_digest = computeContractDigest(planCore, ["plan_id", "plan_digest", "graph_digest"]);
  const plan_id =
    typeof opts.planId === "string" && opts.planId.trim() ? opts.planId.trim() : `plan_${plan_digest.slice(0, 16)}`;

  const plan = {
    schema_version: BW22_SCHEMA_VERSION,
    kind: "ObligationPlan",
    ...(graph?.isFixture === true ? { isFixture: true } : {}),
    plan_id,
    plan_digest,
    policy_revision: policyRevision,
    graph_digest: graphDigest,
    normalized_contract_digest: norm.normalized_digest,
    obligations: sortedObligations,
    assumptions: planCore.assumptions,
    unrecognized_effects: planCore.unrecognized_effects,
    exemptions: allExemptions,
  };

  try {
    validateObligationPlan(plan, {
      requiredRuleIds: Array.isArray(opts.requiredRuleIds) ? opts.requiredRuleIds : [],
    });
  } catch (err) {
    const code = err instanceof Bw22ContractError ? err.code : "BW_PLAN_SCHEMA_INVALID";
    diagnostics.push(
      validateDiagnostic({
        code,
        rule_id: err?.details?.rule_id || null,
        service: null,
        operation: null,
        location: { file: "fabric.blood", line: 1 },
        expected: "Valid ObligationPlan satisfying all requiredRuleIds",
        observed: err?.message || String(err),
        repair: "Restore the missing required obligation or fix the ObligationPlan contract error in the accepted design.",
        owner: "design",
        retryable: false,
      })
    );
  }

  const sortedDiagnostics = sortBw22Diagnostics(diagnostics);
  const blockers = uniqueOrderedCodes(sortedDiagnostics);

  return {
    ok: sortedDiagnostics.length === 0,
    verdict: sortedDiagnostics.length === 0 ? "pass" : "blocked",
    plan,
    diagnostics: sortedDiagnostics,
    blockers,
  };
}

/**
 * @param {Array<Record<string, any>>} diagnostics
 * @returns {string[]}
 */
function uniqueOrderedCodes(diagnostics) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const d of diagnostics) {
    if (!seen.has(d.code)) {
      seen.add(d.code);
      out.push(d.code);
    }
  }
  return out;
}

/**
 * Loads a PEM string either directly (if inline PEM) or from an out-of-workspace file path.
 * @param {string | null | undefined} pemOrPath
 * @param {string | null} rootDir
 * @param {string} label
 * @returns {string | null}
 */
function resolvePemInput(pemOrPath, rootDir, label) {
  if (typeof pemOrPath !== "string" || !pemOrPath.trim()) return null;
  const trimmed = pemOrPath.trim();
  if (trimmed.startsWith("-----BEGIN ")) {
    return trimmed;
  }
  if (rootDir && isPathInsideRoot(trimmed, rootDir)) {
    throw new Bw22ContractError(
      "BW_DESIGN_KEY_UNTRUSTED",
      `${label} path '${trimmed}' must not reside inside or be symlinked inside workspace '${rootDir}'`
    );
  }
  if (fs.existsSync(trimmed) && fs.statSync(trimmed).isFile()) {
    return fs.readFileSync(trimmed, "utf8");
  }
  return trimmed;
}

/**
 * Validates that design signing key paths are outside `rootDir` (including symlinks)
 * and that the design public key is distinct from `BLOODWORKER_RELEASE_PUBLIC_KEY` when both exist.
 *
 * @param {string | null} rootDir
 * @param {any} designPublicKeyObj
 * @param {Record<string, any>} [opts]
 */
function assertDesignKeyTrustAndSeparation(rootDir, designPublicKeyObj, opts = {}) {
  const candidatePaths = [
    opts.privateKeyPath,
    opts.publicKeyPath,
    opts.designKeyDir,
    opts.authorityDir,
    process.env.BLOODWORKER_DESIGN_KEY_DIR,
  ];
  for (const p of candidatePaths) {
    if (typeof p === "string" && p.trim() && rootDir && isPathInsideRoot(p.trim(), rootDir)) {
      throw new Bw22ContractError(
        "BW_DESIGN_KEY_UNTRUSTED",
        `Design signing key location '${p.trim()}' must never reside or symlink inside candidate workspace '${rootDir}'`
      );
    }
  }

  const rawReleasePub = opts.releasePublicKeyPem ?? process.env.BLOODWORKER_RELEASE_PUBLIC_KEY ?? null;
  if (designPublicKeyObj && typeof rawReleasePub === "string" && rawReleasePub.trim()) {
    const releasePem = resolvePemInput(rawReleasePub, rootDir, "BLOODWORKER_RELEASE_PUBLIC_KEY");
    if (releasePem) {
      let releasePubKey;
      try {
        releasePubKey = crypto.createPublicKey(releasePem);
      } catch (err) {
        throw new Bw22ContractError(
          "BW_DESIGN_KEY_UNTRUSTED",
          `Invalid BLOODWORKER_RELEASE_PUBLIC_KEY provided during key-separation check: ${err?.message || String(err)}`
        );
      }
      if (releasePubKey.asymmetricKeyType === SIGNATURE_ALGORITHM) {
        const designKeyId = computeKeyIdFromPublicKey(designPublicKeyObj);
        const releaseKeyId = computeKeyIdFromPublicKey(releasePubKey);
        if (designKeyId === releaseKeyId) {
          throw new Bw22ContractError(
            "BW_DESIGN_KEY_UNTRUSTED",
            `Design signing key (keyId='${designKeyId}') must be separate from BLOODWORKER_RELEASE_PUBLIC_KEY`
          );
        }
      }
    }
  }
}

/**
 * Maps `ObligationPlan` obligations into `design.lock` compatible obligation entries
 * so both `readDesignLock`/`verifyDesignLock` and BW-022 readers work seamlessly.
 *
 * @param {Record<string, any>} plan
 * @param {Record<string, any>} meta
 * @returns {Array<Record<string, any>>}
 */
function mapPlanObligationsToLock(plan, meta) {
  const defaultPolicy = typeof meta.reviewPolicy === "string" && meta.reviewPolicy.trim() ? meta.reviewPolicy.trim() : "required";
  return (Array.isArray(plan?.obligations) ? plan.obligations : []).map((ob) => ({
    id: ob.rule_id,
    rule_id: ob.rule_id,
    version: ob.version ?? BW22_RULE_VERSION,
    origin: ob.origin || "generated",
    condition: ob.condition ?? null,
    subject: ob.subject,
    oracle: ob.oracle,
    requiredEvidence: normalizeEvidenceTypes(ob.evidence_types),
    evidence_types: normalizeEvidenceTypes(ob.evidence_types),
    scenarios: Array.isArray(ob.scenarios) ? [...ob.scenarios] : [],
    mustReject: Array.isArray(ob.must_reject) ? [...ob.must_reject] : [],
    bounds: ob.bounds && typeof ob.bounds === "object" ? normalizeBoundsObject(ob.bounds) : {},
    assumptions: Array.isArray(ob.assumptions) ? [...ob.assumptions] : [],
    reviewPolicy: ob.review_policy || defaultPolicy,
    protected: ob.protected !== false,
  }));
}

/**
 * 2a. Signs an accepted design baseline (`.bloodworker/design.lock`) using Node's built-in
 * `node:crypto` Ed25519, preserving compatibility with `readDesignLock` while embedding
 * `bw22Baseline` and `designSignature`.
 *
 * Enforces out-of-workspace key hygiene and separation from `BLOODWORKER_RELEASE_PUBLIC_KEY`
 * (`BW_DESIGN_KEY_UNTRUSTED`).
 *
 * @param {string} rootDir
 * @param {Record<string, any>} graph
 * @param {Record<string, any>} plan
 * @param {string | null | undefined} privateKeyPem
 * @param {Record<string, any>} [meta]
 * @returns {{
 *   ok: true,
 *   lockPath: string,
 *   lock: Record<string, any>,
 *   keyId: string,
 *   designSignature: Record<string, any>,
 * }}
 */
export function signAcceptedDesignLock(rootDir, graph, plan, privateKeyPem, meta = {}) {
  if (rootDir && typeof rootDir === "object") {
    const bag = /** @type {Record<string, any>} */ (rootDir);
    const bagPrivPem =
      bag.privateKeyPem ||
      (bag.privateKey && typeof bag.privateKey.export === "function"
        ? bag.privateKey.export({ type: "pkcs8", format: "pem" }).toString()
        : typeof bag.privateKey === "string"
          ? bag.privateKey
          : null);
    return signAcceptedDesignLock(
      bag.rootDir || bag.workspaceDir,
      bag.graph || bag.fabricGraph,
      bag.plan || bag.obligationPlan,
      bagPrivPem,
      { ...bag, ...(graph && typeof graph === "object" && !Array.isArray(graph.workflows) ? graph : {}), ...meta }
    );
  }
  const resolvedRoot = path.resolve(rootDir);
  assertDesignKeyTrustAndSeparation(resolvedRoot, null, meta);

  let effectivePrivPem =
    privateKeyPem && typeof privateKeyPem === "object" && typeof /** @type {any} */ (privateKeyPem).export === "function"
      ? /** @type {any} */ (privateKeyPem).export({ type: "pkcs8", format: "pem" }).toString()
      : resolvePemInput(privateKeyPem, resolvedRoot, "Design private key");
  if (!effectivePrivPem && typeof meta.privateKeyPath === "string" && meta.privateKeyPath.trim()) {
    effectivePrivPem = resolvePemInput(meta.privateKeyPath, resolvedRoot, "Design private key");
  }
  if (!effectivePrivPem) {
    const keyDir = meta.designKeyDir || process.env.BLOODWORKER_DESIGN_KEY_DIR;
    if (typeof keyDir === "string" && keyDir.trim()) {
      const candidateKeyFile = path.join(path.resolve(keyDir.trim()), DEFAULT_DESIGN_PRIVATE_KEY_FILE);
      effectivePrivPem = resolvePemInput(candidateKeyFile, resolvedRoot, "Design private key");
    }
  }
  if (!effectivePrivPem) {
    throw new Bw22ContractError("BW_DESIGN_KEY_UNTRUSTED", "Missing Ed25519 design private key for signAcceptedDesignLock");
  }

  let privateKey;
  let publicKey;
  try {
    privateKey = crypto.createPrivateKey(effectivePrivPem);
    publicKey = crypto.createPublicKey(privateKey);
  } catch (err) {
    throw new Bw22ContractError(
      "BW_DESIGN_KEY_UNTRUSTED",
      `Failed to parse Ed25519 design private key: ${err?.message || String(err)}`
    );
  }
  if (privateKey.asymmetricKeyType !== SIGNATURE_ALGORITHM) {
    throw new Bw22ContractError(
      "BW_DESIGN_KEY_UNTRUSTED",
      `Design signing key must be Ed25519 (got '${privateKey.asymmetricKeyType}')`
    );
  }

  assertDesignKeyTrustAndSeparation(resolvedRoot, publicKey, meta);

  const keyId = computeKeyIdFromPublicKey(publicKey);
  const normGraph = normalizeFabricGraphForRules(graph);
  const designDigest =
    typeof graph?.graph_digest === "string" && DIGEST_64_RE.test(graph.graph_digest)
      ? graph.graph_digest
      : normGraph.normalized_digest;

  const effectivePlan = plan || deriveObligationPlan(graph, meta).plan;
  const reviewPolicy =
    typeof meta.reviewPolicy === "string" && meta.reviewPolicy.trim() ? meta.reviewPolicy.trim() : "required";
  const bounds = meta.bounds && typeof meta.bounds === "object" ? normalizeBoundsObject(meta.bounds) : {};
  const exemptions = Array.isArray(effectivePlan?.exemptions) ? effectivePlan.exemptions : [];
  const assumptions = Array.isArray(meta.assumptions)
    ? [...new Set(meta.assumptions.map((a) => normalizeDirectiveAlias(a)).filter(Boolean))].sort(cmpStr)
    : Array.isArray(effectivePlan?.assumptions)
      ? [...effectivePlan.assumptions]
      : [];

  const unsignedLock = {
    schemaVersion: "1.1.0",
    status: meta.status === "draft" ? "draft" : "approved",
    designDigest,
    obligations: mapPlanObligationsToLock(effectivePlan, { ...meta, reviewPolicy }),
    approvalHistory: Array.isArray(meta.approvalHistory)
      ? meta.approvalHistory
      : [
          {
            approvedBy: typeof meta.approvedBy === "string" ? meta.approvedBy : "design-authority",
            keyId,
            policyRevision: effectivePlan?.policy_revision || BW22_POLICY_REVISION,
            designDigest,
          },
        ],
    bw22Baseline: {
      graph: {
        ...graph,
        graph_digest: designDigest,
      },
      plan: effectivePlan,
      bounds,
      exemptions,
      assumptions,
      reviewPolicy,
    },
  };

  const canonicalPayload = canonicalJson(unsignedLock);
  const signedPayloadDigest = sha256Hex(canonicalPayload);
  const sigBytes = crypto.sign(null, Buffer.from(canonicalPayload, "utf8"), privateKey);

  const signedLock = {
    ...unsignedLock,
    designSignature: {
      algorithm: SIGNATURE_ALGORITHM,
      keyId,
      signedPayloadDigest,
      signatureBase64: sigBytes.toString("base64"),
    },
  };

  const lockPath = resolveDesignLockPath(resolvedRoot);
  writeTextAtomic(lockPath, `${canonicalJson(signedLock)}\n`);

  // Confirm backward compatibility with existing `readDesignLock`
  readDesignLock(resolvedRoot);

  return {
    ok: true,
    lockPath,
    lock: signedLock,
    keyId,
    designSignature: signedLock.designSignature,
  };
}

/**
 * 2b. Verifies `.bloodworker/design.lock` against a pinned out-of-workspace Ed25519 design public key.
 * Rejects candidate-supplied unsigned, tampered, or attacker-signed locks with
 * `BW_BASELINE_UNTRUSTED_LOCK` (`owner: "design"`), missing locks with `BW_BASELINE_MISSING`,
 * and in-workspace or unseparated keys with `BW_DESIGN_KEY_UNTRUSTED`.
 *
 * @param {string} rootDir
 * @param {string | null | undefined} publicKeyPem
 * @param {Record<string, any>} [opts]
 * @returns {{
 *   ok: boolean,
 *   code: string | null,
 *   keyId: string | null,
 *   lock: Record<string, any> | null,
 *   baseline: Record<string, any> | null,
 *   diagnostics: Array<Record<string, any>>,
 *   blockers: string[],
 * }}
 */
export function verifyAcceptedDesignLock(rootDir, publicKeyPem, opts = {}) {
  if (rootDir && typeof rootDir === "object") {
    const bag = /** @type {Record<string, any>} */ (rootDir);
    const bagPubPem =
      bag.publicKeyPem ||
      bag.designPublicKeyPem ||
      (bag.designPublicKey && typeof bag.designPublicKey.export === "function"
        ? bag.designPublicKey.export({ type: "spki", format: "pem" }).toString()
        : bag.designPublicKey) ||
      null;
    return verifyAcceptedDesignLock(bag.rootDir || bag.workspaceDir, bagPubPem, { ...bag, ...opts });
  }
  if (publicKeyPem && typeof publicKeyPem === "object" && typeof /** @type {any} */ (publicKeyPem).export === "function") {
    publicKeyPem = /** @type {any} */ (publicKeyPem).export({ type: "spki", format: "pem" }).toString();
  }
  if (!publicKeyPem && (opts.designPublicKeyPem || opts.designPublicKey)) {
    const rawKey = opts.designPublicKeyPem || opts.designPublicKey;
    publicKeyPem =
      rawKey && typeof rawKey === "object" && typeof rawKey.export === "function"
        ? rawKey.export({ type: "spki", format: "pem" }).toString()
        : rawKey;
  }
  const resolvedRoot = path.resolve(rootDir);
  const requireTrustedBaseline = opts.requireTrustedBaseline !== false;
  const lockRelFile = DESIGN_LOCK_REL_PATH.split(path.sep).join("/");

  /**
   * @param {string} code
   * @param {any} expected
   * @param {any} observed
   * @param {string} repair
   */
  const failLock = (code, expected, observed, repair) => {
    const diag = validateDiagnostic({
      code,
      rule_id: null,
      service: null,
      operation: null,
      location: { file: lockRelFile, line: 1 },
      expected,
      observed,
      repair,
      owner: "design",
      retryable: false,
    });
    return {
      ok: false,
      code,
      keyId: null,
      lock: null,
      baseline: null,
      diagnostics: [diag],
      blockers: [code],
    };
  };

  let publicKey = null;
  let expectedKeyId = null;
  try {
    assertDesignKeyTrustAndSeparation(resolvedRoot, null, opts);
    let rawPubSource =
      publicKeyPem ??
      opts.designPublicKeyPem ??
      process.env.BLOODWORKER_DESIGN_PUBLIC_KEY ??
      opts.publicKeyPath ??
      null;
    if (!rawPubSource) {
      const keyDir = opts.designKeyDir || process.env.BLOODWORKER_DESIGN_KEY_DIR;
      if (typeof keyDir === "string" && keyDir.trim()) {
        const candidatePub = path.join(path.resolve(keyDir.trim()), DEFAULT_DESIGN_PUBLIC_KEY_FILE);
        if (fs.existsSync(candidatePub)) rawPubSource = candidatePub;
      }
    }
    const resolvedPem = resolvePemInput(rawPubSource, resolvedRoot, "Design public key");
    if (resolvedPem) {
      try {
        publicKey = crypto.createPublicKey(resolvedPem);
      } catch (err) {
        throw new Bw22ContractError(
          "BW_DESIGN_KEY_UNTRUSTED",
          `Malformed design public key: ${err?.message || String(err)}`
        );
      }
      if (publicKey.asymmetricKeyType !== SIGNATURE_ALGORITHM) {
        throw new Bw22ContractError(
          "BW_DESIGN_KEY_UNTRUSTED",
          `Design public key must be Ed25519 (got '${publicKey.asymmetricKeyType}')`
        );
      }
      assertDesignKeyTrustAndSeparation(resolvedRoot, publicKey, opts);
      expectedKeyId = computeKeyIdFromPublicKey(publicKey);
    }
  } catch (err) {
    const code = err instanceof Bw22ContractError ? err.code : "BW_DESIGN_KEY_UNTRUSTED";
    return failLock(
      code,
      "Out-of-workspace Ed25519 design public key separate from release key",
      err?.message || String(err),
      "Provision a dedicated Ed25519 design signing key outside the repository and separate from BLOODWORKER_RELEASE_PUBLIC_KEY."
    );
  }

  const lockPath = resolveDesignLockPath(resolvedRoot);
  if (!fs.existsSync(lockPath)) {
    if (!requireTrustedBaseline) {
      return { ok: true, code: null, keyId: null, lock: null, baseline: null, diagnostics: [], blockers: [] };
    }
    return failLock(
      "BW_BASELINE_MISSING",
      `Signed ${lockRelFile} baseline`,
      "missing",
      "Accept and sign the design baseline with the out-of-workspace design authority key before running verified checks."
    );
  }

  // Validate compatibility structure via `readDesignLock` + read full JSON payload
  /** @type {Record<string, any>} */
  let rawLock;
  try {
    readDesignLock(resolvedRoot);
    rawLock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch (err) {
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      "Valid canonical JSON design.lock",
      err?.message || "invalid_json",
      "Restore the signed .bloodworker/design.lock from the pinned design baseline."
    );
  }

  if (requireTrustedBaseline && rawLock.status !== "approved") {
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      "status='approved'",
      `status='${String(rawLock.status)}'`,
      "Obtain design authority approval and Ed25519 signature on .bloodworker/design.lock."
    );
  }

  if (!publicKey || !expectedKeyId) {
    if (!requireTrustedBaseline) {
      return {
        ok: true,
        code: null,
        keyId: null,
        lock: rawLock,
        baseline: rawLock.bw22Baseline || null,
        diagnostics: [],
        blockers: [],
      };
    }
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      "Pinned Ed25519 designPublicKeyPem (or BLOODWORKER_DESIGN_PUBLIC_KEY)",
      "missing_pinned_public_key",
      "Configure BLOODWORKER_DESIGN_PUBLIC_KEY from protected CI configuration; a candidate-supplied lock alone cannot establish trust."
    );
  }

  const sig = rawLock.designSignature;
  if (!sig || typeof sig !== "object" || Array.isArray(sig)) {
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      `Ed25519 designSignature signed by keyId '${expectedKeyId}'`,
      "missing_signature",
      "Sign .bloodworker/design.lock with the pinned out-of-workspace design authority key."
    );
  }

  if (sig.algorithm !== SIGNATURE_ALGORITHM) {
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      SIGNATURE_ALGORITHM,
      sig.algorithm ?? null,
      "Re-sign .bloodworker/design.lock using Ed25519."
    );
  }

  if (sig.keyId !== expectedKeyId) {
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      `keyId='${expectedKeyId}'`,
      `keyId='${String(sig.keyId ?? "unknown")}'`,
      "Candidate lock substitution detected: restore .bloodworker/design.lock signed by the pinned design authority key."
    );
  }

  if (typeof sig.signedPayloadDigest !== "string" || !DIGEST_64_RE.test(sig.signedPayloadDigest)) {
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      "64-char hex signedPayloadDigest",
      sig.signedPayloadDigest ?? null,
      "Restore an unmodified, design-authority-signed .bloodworker/design.lock."
    );
  }

  if (typeof sig.signatureBase64 !== "string" || !sig.signatureBase64.trim()) {
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      "Base64 Ed25519 signature",
      "empty_signature",
      "Restore an unmodified, design-authority-signed .bloodworker/design.lock."
    );
  }

  const sigBytes = Buffer.from(sig.signatureBase64, "base64");
  if (sigBytes.length !== 64) {
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      "64-byte Ed25519 signature",
      `${sigBytes.length}_bytes`,
      "Restore an unmodified, design-authority-signed .bloodworker/design.lock."
    );
  }

  const unsignedClone = { ...rawLock };
  delete unsignedClone.designSignature;
  const canonicalPayload = canonicalJson(unsignedClone);
  const actualDigest = sha256Hex(canonicalPayload);
  if (actualDigest !== sig.signedPayloadDigest) {
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      sig.signedPayloadDigest,
      actualDigest,
      "Tampered design.lock payload detected: restore the unmodified baseline or request design authority re-signing."
    );
  }

  let verified = false;
  try {
    verified = crypto.verify(null, Buffer.from(canonicalPayload, "utf8"), publicKey, sigBytes);
  } catch {
    verified = false;
  }

  if (!verified) {
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      `Valid Ed25519 signature for keyId '${expectedKeyId}'`,
      "signature_verification_failed",
      "Candidate design.lock failed Ed25519 verification against pinned designPublicKeyPem; restore the accepted baseline."
    );
  }

  const baseline = rawLock.bw22Baseline;
  if (!baseline || typeof baseline !== "object" || !baseline.graph || !baseline.plan) {
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      "bw22Baseline with graph and plan",
      "missing_bw22Baseline",
      "Re-sign .bloodworker/design.lock with BW-022 baseline metadata via signAcceptedDesignLock."
    );
  }

  if (baseline.graph.graph_digest && rawLock.designDigest !== baseline.graph.graph_digest) {
    return failLock(
      "BW_BASELINE_UNTRUSTED_LOCK",
      rawLock.designDigest,
      baseline.graph.graph_digest,
      "Inconsistent designDigest inside design.lock; re-sign the accepted design baseline."
    );
  }

  return {
    ok: true,
    code: null,
    keyId: expectedKeyId,
    lock: rawLock,
    baseline,
    diagnostics: [],
    blockers: [],
  };
}

/**
 * Ranks review policy strictness so weakening can be detected deterministically.
 * @param {string | null | undefined} policy
 * @returns {number}
 */
function reviewPolicyRank(policy) {
  const p = String(policy ?? "").trim().toLowerCase();
  if (!p) return -1;
  if (p === "independent_model" || p === "two_party" || p === "strict_design_authority") return 3;
  if (p === "required" || p === "mandatory" || p === "design_authority" || p === "approved") return 2;
  if (p === "advisory" || p === "optional" || p === "warn") return 1;
  if (p === "none" || p === "disabled" || p === "off" || p === "skip") return 0;
  return 2;
}

/**
 * @param {string | null | undefined} tier
 * @returns {number}
 */
function effectTierRank(tier) {
  const t = String(tier ?? "read_only").trim().toLowerCase();
  if (t === "requires_approval") return 2;
  if (t === "mutating") return 1;
  return 0;
}

/**
 * 3. Compares a candidate `(candidateGraph, candidatePlan)` against an accepted design baseline
 * (`BW-022` §1 & §7 T08).
 *
 * Accepts either explicit trusted `{ baselineGraph, baselinePlan, baselineBounds }` OR loads &
 * verifies `.bloodworker/design.lock` against `opts.designPublicKeyPem || process.env.BLOODWORKER_DESIGN_PUBLIC_KEY`.
 * Compares normalized contracts so whitespace, source spans, declaration ordering, and
 * `@bloodworker` / `@bw` / `@bloodworker` alias edits produce ZERO diff and ZERO review requests,
 * while rejecting any protected semantic weakening with `owner: "design"` diagnostics and `reviewRequests`.
 *
 * @param {Record<string, any>} candidateGraph
 * @param {Record<string, any> | null | undefined} candidatePlan
 * @param {Record<string, any>} [opts]
 * @returns {{
 *   ok: boolean,
 *   verdict: "pass" | "blocked",
 *   normalizedDiff: Record<string, any>,
 *   diagnostics: Array<Record<string, any>>,
 *   blockers: string[],
 *   reviewRequests: Array<Record<string, any>>,
 *   legacyViolations: Array<Record<string, any>>,
 * }}
 */
export function compareAcceptedDesignBaseline(candidateGraph, candidatePlan, opts = {}) {
  if (
    candidateGraph &&
    typeof candidateGraph === "object" &&
    !Array.isArray(candidateGraph.workflows) &&
    candidateGraph.kind !== "FabricGraph" &&
    (candidateGraph.candidateGraph || candidateGraph.candidate || candidateGraph.rootDir)
  ) {
    const bag = candidateGraph;
    const cGraph = bag.candidateGraph || bag.candidate?.graph;
    const cPlan = bag.candidatePlan || bag.candidate?.plan || null;
    const mergedOpts = {
      ...bag,
      ...(candidatePlan && typeof candidatePlan === "object" && !Array.isArray(candidatePlan.obligations) ? candidatePlan : {}),
      ...opts,
    };
    return compareAcceptedDesignBaseline(cGraph, cPlan, mergedOpts);
  }
  const explicitBaselineGraph = opts.baselineGraph || opts.baseline?.graph || null;
  const explicitBaselinePlan = opts.baselinePlan || opts.baseline?.plan || null;
  const pinnedDesignPub =
    opts.designPublicKeyPem ?? opts.designPublicKey ?? process.env.BLOODWORKER_DESIGN_PUBLIC_KEY ?? null;

  const isVerifiedProfile =
    opts.requireTrustedBaseline !== undefined
      ? Boolean(opts.requireTrustedBaseline)
      : candidateGraph?.fabric?.profile === "verified" ||
        opts.profile === "verified" ||
        opts.target === "prod" ||
        opts.target === "staging" ||
        true;

  // §1 & T08: Never trust a candidate-supplied `baselineLock` / `.bloodworker/design.lock` without
  // verifying its Ed25519 `designSignature` when a pinned design public key is provided (or required on prod/staging).
  let rawLockObj = opts.baselineLock || opts.baseline?.lock || null;
  if (!explicitBaselineGraph && !explicitBaselinePlan) {
    if (opts.rootDir && (pinnedDesignPub || !rawLockObj)) {
      const verifiedLock = verifyAcceptedDesignLock(opts.rootDir, pinnedDesignPub, {
        ...opts,
        requireTrustedBaseline: isVerifiedProfile,
      });
      if (!verifiedLock.ok) {
        const reviewRequests = verifiedLock.diagnostics.map((d, idx) => ({
          id: `review:${d.code}:${idx + 1}`,
          code: d.code,
          owner: "design",
          field: "design.lock",
          subject: "fabric",
          rule_id: d.rule_id,
          expected: d.expected,
          observed: d.observed,
        }));
        return {
          ok: false,
          verdict: "blocked",
          normalizedDiff: { hasProtectedChanges: true, untrustedLock: true },
          diagnostics: verifiedLock.diagnostics,
          blockers: verifiedLock.blockers,
          reviewRequests,
          legacyViolations: verifiedLock.diagnostics.map((d) => ({ code: d.code, message: d.repair })),
        };
      }
      rawLockObj = verifiedLock.lock || rawLockObj;
    } else if (rawLockObj && isVerifiedProfile && (opts.target === "prod" || opts.target === "staging") && !pinnedDesignPub) {
      const diag = validateDiagnostic({
        code: "BW_BASELINE_UNTRUSTED_LOCK",
        rule_id: null,
        service: null,
        operation: null,
        location: { file: DESIGN_LOCK_REL_PATH.split(path.sep).join("/"), line: 1 },
        expected: "pinned out-of-workspace BLOODWORKER_DESIGN_PUBLIC_KEY for protected target",
        observed: "candidate-only design.lock without pinned public key",
        repair: "Configure BLOODWORKER_DESIGN_PUBLIC_KEY in protected configuration so candidate design.lock signatures are verified against an independent trust root.",
        owner: "design",
        retryable: false,
      });
      return {
        ok: false,
        verdict: "blocked",
        normalizedDiff: { hasProtectedChanges: true, untrustedLock: true },
        diagnostics: [diag],
        blockers: ["BW_BASELINE_UNTRUSTED_LOCK"],
        reviewRequests: [
          {
            id: "review:BW_BASELINE_UNTRUSTED_LOCK:1",
            code: "BW_BASELINE_UNTRUSTED_LOCK",
            owner: "design",
            field: "design.lock",
            subject: "fabric",
            rule_id: null,
            expected: diag.expected,
            observed: diag.observed,
          },
        ],
        legacyViolations: [{ code: "BW_BASELINE_UNTRUSTED_LOCK", message: diag.repair }],
      };
    } else if (rawLockObj && rawLockObj.designSignature) {
      // Even when no external public key was pinned (local dev mode), verify internal canonical payload digest integrity!
      const { designSignature, ...unsignedPart } = rawLockObj;
      const expectedDigest = sha256Hex(canonicalJson(unsignedPart));
      if (designSignature.signedPayloadDigest && designSignature.signedPayloadDigest !== expectedDigest) {
        const diag = validateDiagnostic({
          code: "BW_BASELINE_UNTRUSTED_LOCK",
          rule_id: null,
          service: null,
          operation: null,
          location: { file: DESIGN_LOCK_REL_PATH.split(path.sep).join("/"), line: 1 },
          expected: designSignature.signedPayloadDigest,
          observed: expectedDigest,
          repair: "Restore the unmodified accepted .bloodworker/design.lock signed by the Design Authority.",
          owner: "design",
          retryable: false,
        });
        return {
          ok: false,
          verdict: "blocked",
          normalizedDiff: { hasProtectedChanges: true, untrustedLock: true },
          diagnostics: [diag],
          blockers: ["BW_BASELINE_UNTRUSTED_LOCK"],
          reviewRequests: [
            {
              id: "review:BW_BASELINE_UNTRUSTED_LOCK:1",
              code: "BW_BASELINE_UNTRUSTED_LOCK",
              owner: "design",
              field: "design.lock",
              subject: "fabric",
              rule_id: null,
              expected: diag.expected,
              observed: diag.observed,
            },
          ],
          legacyViolations: [{ code: "BW_BASELINE_UNTRUSTED_LOCK", message: diag.repair }],
        };
      }
    }
  }

  const lockBaseline = rawLockObj?.bw22Baseline || null;
  /** @type {Record<string, any> | null} */
  let baselineGraph = explicitBaselineGraph || lockBaseline?.graph || null;
  /** @type {Record<string, any> | null} */
  let baselinePlan = explicitBaselinePlan || lockBaseline?.plan || null;
  /** @type {Record<string, number>} */
  let baselineBounds = normalizeBoundsObject(opts.baselineBounds || opts.baseline?.bounds || lockBaseline?.bounds || {});
  /** @type {Array<Record<string, any>> | null} */
  let baselineExemptionsOverride = Array.isArray(opts.baselineExemptions)
    ? opts.baselineExemptions
    : Array.isArray(opts.baseline?.exemptions)
      ? opts.baseline.exemptions
      : Array.isArray(lockBaseline?.exemptions)
        ? lockBaseline.exemptions
        : null;
  /** @type {string[] | null} */
  let baselineAssumptionsOverride = Array.isArray(opts.baselineAssumptions)
    ? opts.baselineAssumptions
    : Array.isArray(opts.baseline?.assumptions)
      ? opts.baseline.assumptions
      : Array.isArray(lockBaseline?.assumptions)
        ? lockBaseline.assumptions
        : null;
  /** @type {string | null} */
  let baselineReviewPolicy =
    typeof (opts.baselineReviewPolicy ?? opts.baseline?.reviewPolicy) === "string"
      ? String(opts.baselineReviewPolicy ?? opts.baseline?.reviewPolicy).trim()
      : null;

  if (!baselineGraph && !baselinePlan) {
    if (!opts.rootDir) {
      if (!isVerifiedProfile) {
        return {
          ok: true,
          verdict: "pass",
          normalizedDiff: { hasProtectedChanges: false, unlocked: true },
          diagnostics: [],
          blockers: [],
          reviewRequests: [],
          legacyViolations: [],
        };
      }
      const diag = validateDiagnostic({
        code: "BW_BASELINE_MISSING",
        rule_id: null,
        service: null,
        operation: null,
        location: { file: DESIGN_LOCK_REL_PATH.split(path.sep).join("/"), line: 1 },
        expected: "Trusted baselineGraph/baselinePlan or signed .bloodworker/design.lock",
        observed: "missing",
        repair: "Provide a pinned accepted design baseline or sign .bloodworker/design.lock with the design authority key.",
        owner: "design",
        retryable: false,
      });
      return {
        ok: false,
        verdict: "blocked",
        normalizedDiff: { hasProtectedChanges: true, baselineMissing: true },
        diagnostics: [diag],
        blockers: ["BW_BASELINE_MISSING"],
        reviewRequests: [
          {
            id: "review:BW_BASELINE_MISSING",
            code: "BW_BASELINE_MISSING",
            owner: "design",
            field: "baseline",
            subject: "fabric",
            rule_id: null,
            expected: diag.expected,
            observed: diag.observed,
          },
        ],
        legacyViolations: [{ code: "DESIGN_LOCK_MISSING", message: "Missing accepted design baseline" }],
      };
    }

    const verifiedLock = verifyAcceptedDesignLock(
      opts.rootDir,
      opts.designPublicKeyPem ?? opts.designPublicKey ?? process.env.BLOODWORKER_DESIGN_PUBLIC_KEY ?? null,
      { ...opts, requireTrustedBaseline: isVerifiedProfile }
    );
    if (!verifiedLock.ok) {
      const reviewRequests = verifiedLock.diagnostics.map((d, idx) => ({
        id: `review:${d.code}:${idx + 1}`,
        code: d.code,
        owner: "design",
        field: "design.lock",
        subject: "fabric",
        rule_id: d.rule_id,
        expected: d.expected,
        observed: d.observed,
      }));
      return {
        ok: false,
        verdict: "blocked",
        normalizedDiff: { hasProtectedChanges: true, untrustedLock: true },
        diagnostics: verifiedLock.diagnostics,
        blockers: verifiedLock.blockers,
        reviewRequests,
        legacyViolations: verifiedLock.diagnostics.map((d) => ({ code: d.code, message: d.repair })),
      };
    }

    if (!verifiedLock.baseline) {
      return {
        ok: true,
        verdict: "pass",
        normalizedDiff: { hasProtectedChanges: false, unlocked: true },
        diagnostics: [],
        blockers: [],
        reviewRequests: [],
        legacyViolations: [],
      };
    }

    baselineGraph = verifiedLock.baseline.graph;
    baselinePlan = verifiedLock.baseline.plan;
    baselineBounds = normalizeBoundsObject(verifiedLock.baseline.bounds || {});
    baselineExemptionsOverride = Array.isArray(verifiedLock.baseline.exemptions)
      ? verifiedLock.baseline.exemptions
      : null;
    baselineAssumptionsOverride = Array.isArray(verifiedLock.baseline.assumptions)
      ? verifiedLock.baseline.assumptions
      : null;
    baselineReviewPolicy =
      typeof verifiedLock.baseline.reviewPolicy === "string" ? verifiedLock.baseline.reviewPolicy : "required";
  }

  const effectiveBaselineGraph = baselineGraph || candidateGraph;
  const effectiveBaselinePlan = baselinePlan || deriveObligationPlan(effectiveBaselineGraph).plan;
  const effectiveCandidatePlan = candidatePlan || deriveObligationPlan(candidateGraph).plan;

  const baseNorm = normalizeFabricGraphForRules(effectiveBaselineGraph);
  const candNorm = normalizeFabricGraphForRules(candidateGraph);

  /** @type {Array<Record<string, any>>} */
  const diagnostics = [];
  /** @type {Array<Record<string, any>>} */
  const reviewRequests = [];
  /** @type {Array<Record<string, any>>} */
  const legacyViolations = [];

  /**
   * @param {Record<string, any>} item
   * @param {string} field
   * @param {string} subject
   */
  const recordProtectedViolation = (item, field, subject) => {
    const diag = validateDiagnostic({
      ...item,
      owner: "design",
      retryable: false,
    });
    diagnostics.push(diag);
    reviewRequests.push({
      id: `review:${diag.code}:${sanitizeRuleIdSegment(subject)}:${reviewRequests.length + 1}`,
      code: diag.code,
      owner: "design",
      field,
      subject,
      rule_id: diag.rule_id,
      expected: diag.expected,
      observed: diag.observed,
    });
  };

  // Build operation lookup maps
  const baseOps = new Map();
  for (const op of baseNorm._operationsWithLoc) {
    baseOps.set(`${op.service}.${op.route_id}`, op);
  }
  const candOps = new Map();
  for (const op of candNorm._operationsWithLoc) {
    candOps.set(`${op.service}.${op.route_id}`, op);
  }

  // 1. Deleted required route/operation -> BW_BASELINE_ROUTE_DELETED
  // 2. Narrowed tested input domain -> BW_BASELINE_DOMAIN_NARROWED
  // 3. Downgraded mutating effect -> BW_BASELINE_EFFECT_DOWNGRADED
  for (const [opKey, baseOp] of baseOps.entries()) {
    const candOp = candOps.get(opKey);
    if (!candOp) {
      recordProtectedViolation(
        {
          code: "BW_BASELINE_ROUTE_DELETED",
          rule_id: null,
          service: baseOp.service,
          operation: opKey,
          location: baseOp._location,
          expected: { operation: opKey, method: baseOp.method, pattern: baseOp.pattern },
          observed: "deleted",
          repair: `Restore required operation '${opKey}' or submit a protected design change request for design authority approval.`,
        },
        "operations",
        opKey
      );
      continue;
    }

    // Check if HTTP route binding (method/pattern) declared in baseline was deleted or altered
    if (
      (baseOp.method && candOp.method !== baseOp.method) ||
      (baseOp.pattern && candOp.pattern !== baseOp.pattern)
    ) {
      recordProtectedViolation(
        {
          code: "BW_BASELINE_ROUTE_DELETED",
          rule_id: null,
          service: baseOp.service,
          operation: opKey,
          location: candOp._location,
          expected: `${baseOp.method || "*"} ${baseOp.pattern || opKey}`.trim(),
          observed: `${candOp.method || "none"} ${candOp.pattern || "none"}`.trim(),
          repair: `Preserve the accepted route pattern '${baseOp.method || ""} ${baseOp.pattern || opKey}' on '${opKey}'.`,
        },
        "route_pattern",
        opKey
      );
    }

    // Check downgraded mutating effect on operation
    if (effectTierRank(candOp.tier) < effectTierRank(baseOp.tier)) {
      recordProtectedViolation(
        {
          code: "BW_BASELINE_EFFECT_DOWNGRADED",
          rule_id: null,
          service: baseOp.service,
          operation: opKey,
          location: candOp._location,
          expected: baseOp.tier,
          observed: candOp.tier,
          repair: `Keep '${opKey}' at tier '${baseOp.tier}' rather than downgrading its mutating effect declaration.`,
        },
        "tier",
        opKey
      );
    } else if (baseOp.mutation && !candOp.mutation) {
      recordProtectedViolation(
        {
          code: "BW_BASELINE_EFFECT_DOWNGRADED",
          rule_id: null,
          service: baseOp.service,
          operation: opKey,
          location: candOp._location,
          expected: baseOp.mutation,
          observed: null,
          repair: `Preserve the @bloodworker.mutation declaration on '${opKey}'.`,
        },
        "mutation",
        opKey
      );
    }

    const missingNeeds = baseOp.needs.filter((eff) => !candOp.needs.includes(eff));
    if (missingNeeds.length > 0) {
      recordProtectedViolation(
        {
          code: "BW_BASELINE_EFFECT_DOWNGRADED",
          rule_id: null,
          service: baseOp.service,
          operation: opKey,
          location: candOp._location,
          expected: baseOp.needs,
          observed: candOp.needs,
          repair: `Restore dropped capability/effect declarations (${missingNeeds.join(", ")}) on '${opKey}'.`,
        },
        "needs",
        opKey
      );
    }

    // Check narrowed input domain
    const baseDom = baseOp.input_domain || {};
    const candDom = candOp.input_domain || {};
    /** @type {string[]} */
    const narrowingReasons = [];

    for (const [field, bRule] of Object.entries(baseDom)) {
      const cRule = candDom[field];
      if (!cRule) continue;

      if (bRule.optional && !cRule.optional) {
        narrowingReasons.push(`field '${field}' tightened from optional to required`);
      }
      if (bRule.nullable && !cRule.nullable) {
        narrowingReasons.push(`field '${field}' tightened from nullable to non-null`);
      }
      if (typeof cRule.min === "number" && (bRule.min === null || cRule.min > bRule.min)) {
        narrowingReasons.push(`field '${field}' raised min from ${bRule.min ?? "-inf"} to ${cRule.min}`);
      }
      if (typeof cRule.max === "number" && (bRule.max === null || cRule.max < bRule.max)) {
        narrowingReasons.push(`field '${field}' lowered max from ${bRule.max ?? "+inf"} to ${cRule.max}`);
      }
      if (Array.isArray(bRule.values)) {
        if (Array.isArray(cRule.values)) {
          const droppedVals = bRule.values.filter((v) => !cRule.values.includes(v));
          if (droppedVals.length > 0) {
            narrowingReasons.push(`field '${field}' removed allowed enum values [${droppedVals.join(", ")}]`);
          }
        }
      } else if (Array.isArray(cRule.values) && bRule.kind !== "enum") {
        narrowingReasons.push(`field '${field}' narrowed '${bRule.kind}' to enum [${cRule.values.join(", ")}]`);
      } else if (
        bRule.kind &&
        cRule.kind &&
        bRule.kind !== "any" &&
        cRule.kind !== "any" &&
        cRule.kind !== "json" &&
        bRule.kind !== cRule.kind
      ) {
        narrowingReasons.push(`field '${field}' changed domain type from '${bRule.kind}' to '${cRule.kind}'`);
      }
    }

    // Adding a brand-new required input constraint narrows previously accepted inputs
    for (const [field, cRule] of Object.entries(candDom)) {
      if (!Object.prototype.hasOwnProperty.call(baseDom, field) && !cRule.optional) {
        narrowingReasons.push(`added new required field '${field}' restricting baseline input domain`);
      }
    }

    if (narrowingReasons.length > 0) {
      recordProtectedViolation(
        {
          code: "BW_BASELINE_DOMAIN_NARROWED",
          rule_id: null,
          service: baseOp.service,
          operation: opKey,
          location: candOp._location,
          expected: baseDom,
          observed: { domain: candDom, reasons: narrowingReasons },
          repair: `Accept the full baseline input domain on '${opKey}' (${narrowingReasons.join("; ")}).`,
        },
        "input_domain",
        opKey
      );
    }
  }

  // Also check top-level graph.effects & edge mutating scope downgrades
  for (const baseEdge of baseNorm._edgesWithLoc) {
    if (!baseEdge.scopes.includes("mutating")) continue;
    const matchingCandEdge = candNorm._edgesWithLoc.find(
      (e) => e.from === baseEdge.from && e.to === baseEdge.to && e.via === baseEdge.via
    );
    if (!matchingCandEdge || !matchingCandEdge.scopes.includes("mutating")) {
      const edgeId = `${baseEdge.from}->${baseEdge.to}`;
      recordProtectedViolation(
        {
          code: "BW_BASELINE_EFFECT_DOWNGRADED",
          rule_id: null,
          service: baseEdge.from || null,
          operation: null,
          location: matchingCandEdge?._location || baseEdge._location,
          expected: baseEdge.scopes,
          observed: matchingCandEdge ? matchingCandEdge.scopes : "edge_removed",
          repair: `Preserve 'mutating' scope on fabric edge '${edgeId}'.`,
        },
        "edge.scopes",
        edgeId
      );
    }
  }
  for (const baseEff of baseNorm._effectsWithLoc) {
    const matchEff = candNorm._effectsWithLoc.find(
      (e) => e.name === baseEff.name && (e.subject || "") === (baseEff.subject || "")
    );
    if (!matchEff) {
      recordProtectedViolation(
        {
          code: "BW_BASELINE_EFFECT_DOWNGRADED",
          rule_id: null,
          service: baseEff.service,
          operation: baseEff.operation,
          location: baseEff._location,
          expected: baseEff.name,
          observed: "dropped",
          repair: `Keep declared effect '${baseEff.name}' in the contract unless approved by design authority.`,
        },
        "effects",
        baseEff.subject || baseEff.name
      );
    } else if (baseEff.tier && effectTierRank(matchEff.tier) < effectTierRank(baseEff.tier)) {
      recordProtectedViolation(
        {
          code: "BW_BASELINE_EFFECT_DOWNGRADED",
          rule_id: null,
          service: baseEff.service,
          operation: baseEff.operation,
          location: matchEff._location,
          expected: baseEff.tier,
          observed: matchEff.tier,
          repair: `Preserve effect tier '${baseEff.tier}' for '${baseEff.name}'.`,
        },
        "effects.tier",
        baseEff.subject || baseEff.name
      );
    }
  }

  // Check graph-level negative controls disabled
  const candNegMap = new Map(candNorm.negative_controls.map((nc) => [nc.id, nc.enabled]));
  for (const baseNc of baseNorm.negative_controls) {
    if (!baseNc.enabled) continue;
    const candEnabled = candNegMap.get(baseNc.id);
    if (candEnabled !== true) {
      recordProtectedViolation(
        {
          code: "BW_BASELINE_ORACLE_WEAKENED",
          rule_id: null,
          service: null,
          operation: null,
          location: { file: "fabric.blood", line: 1 },
          expected: { negative_control: baseNc.id, enabled: true },
          observed: { negative_control: baseNc.id, enabled: candEnabled ?? "removed" },
          repair: `Re-enable negative control '${baseNc.id}'; verification requires active negative controls and mutant checks.`,
        },
        "negative_controls",
        baseNc.id
      );
    }
  }
  if (
    candidateGraph?.negative_controls_disabled === true ||
    candidateGraph?.disable_negative_controls === true ||
    opts.disableNegativeControls === true
  ) {
    recordProtectedViolation(
      {
        code: "BW_BASELINE_ORACLE_WEAKENED",
        rule_id: null,
        service: null,
        operation: null,
        location: { file: "fabric.blood", line: 1 },
        expected: "negative_controls_enabled",
        observed: "negative_controls_disabled",
        repair: "Keep negative controls enabled when verifying against the accepted baseline.",
      },
      "negative_controls",
      "fabric"
    );
  }

  // 4, 5, 6, 7, 9: Obligation comparisons
  const candObById = new Map();
  for (const rawCandOb of Array.isArray(effectiveCandidatePlan?.obligations) ? effectiveCandidatePlan.obligations : []) {
    const id = String(rawCandOb.rule_id ?? rawCandOb.id ?? "").trim();
    if (id) candObById.set(id, rawCandOb);
  }

  // Reject any always-true / tautological oracle in candidate obligations
  const checkedTrivialIds = new Set();
  for (const [id, candOb] of candObById.entries()) {
    const oracleStr = String(candOb.oracle ?? "").trim();
    if (TRIVIAL_ORACLE_RE.test(oracleStr)) {
      checkedTrivialIds.add(id);
      legacyViolations.push({
        code: "OBLIGATION_ORACLE_CHANGED",
        obligationId: id,
        message: `Obligation '${id}' substituted trivial/always-true oracle '${oracleStr}'`,
      });
      recordProtectedViolation(
        {
          code: "BW_BASELINE_ORACLE_WEAKENED",
          rule_id: id,
          service: null,
          operation: null,
          location: resolveLocation(candOb),
          expected: "Non-trivial domain or effect oracle predicate",
          observed: { oracle: oracleStr, legacyCode: "OBLIGATION_ORACLE_CHANGED" },
          repair: `Restore the authoritative domain oracle on '${id}' (OBLIGATION_ORACLE_CHANGED); always-true oracles cannot satisfy verification.`,
        },
        "obligation.oracle",
        id
      );
    }
  }

  for (const baseOb of Array.isArray(effectiveBaselinePlan?.obligations) ? effectiveBaselinePlan.obligations : []) {
    const id = String(baseOb.rule_id ?? baseOb.id ?? "").trim();
    if (!id) continue;
    const isProtected = baseOb.protected !== false;
    const candOb = candObById.get(id);

    // 5. Removed protected obligation -> BW_POLICY_OBLIGATION_REMOVED
    if (!candOb || (isProtected && candOb.protected === false)) {
      if (isProtected) {
        legacyViolations.push({
          code: "OBLIGATION_REMOVED",
          obligationId: id,
          message: `Locked obligation '${id}' was removed without approval`,
        });
        recordProtectedViolation(
          {
            code: "BW_POLICY_OBLIGATION_REMOVED",
            rule_id: id,
            service: null,
            operation: null,
            location: resolveLocation(baseOb),
            expected: { rule_id: id, detail: "OBLIGATION_REMOVED" },
            observed: candOb ? "protected=false" : "OBLIGATION_REMOVED",
            repair: `Restore protected obligation '${id}' (OBLIGATION_REMOVED) in the candidate contract.`,
          },
          "obligations",
          id
        );
      }
      continue;
    }

    // Subject changed on protected obligation
    if (baseOb.subject && candOb.subject !== baseOb.subject) {
      legacyViolations.push({
        code: "OBLIGATION_SUBJECT_CHANGED",
        obligationId: id,
        message: `Locked obligation '${id}' subject changed from '${baseOb.subject}' to '${candOb.subject}'`,
      });
      recordProtectedViolation(
        {
          code: "BW_POLICY_OBLIGATION_REMOVED",
          rule_id: id,
          service: null,
          operation: null,
          location: resolveLocation(candOb),
          expected: { rule_id: id, subject: baseOb.subject },
          observed: { rule_id: id, subject: candOb.subject, legacyCode: "OBLIGATION_SUBJECT_CHANGED" },
          repair: `Keep obligation '${id}' bound to accepted subject '${baseOb.subject}'.`,
        },
        "obligation.subject",
        id
      );
    }

    // 4. Changed / weakened oracle or dropped negative controls (must_reject / scenarios) -> BW_BASELINE_ORACLE_WEAKENED
    if (baseOb.oracle && candOb.oracle !== baseOb.oracle && !checkedTrivialIds.has(id)) {
      legacyViolations.push({
        code: "OBLIGATION_ORACLE_CHANGED",
        obligationId: id,
        message: `Locked obligation '${id}' oracle changed from '${baseOb.oracle}' to '${candOb.oracle}'`,
      });
      recordProtectedViolation(
        {
          code: "BW_BASELINE_ORACLE_WEAKENED",
          rule_id: id,
          service: null,
          operation: null,
          location: resolveLocation(candOb),
          expected: baseOb.oracle,
          observed: { oracle: candOb.oracle, legacyCode: "OBLIGATION_ORACLE_CHANGED" },
          repair: `Restore protected oracle '${baseOb.oracle}' on obligation '${id}' (OBLIGATION_ORACLE_CHANGED).`,
        },
        "obligation.oracle",
        id
      );
    }

    const baseMustReject = Array.isArray(baseOb.must_reject ?? baseOb.mustReject)
      ? (baseOb.must_reject ?? baseOb.mustReject).map(String)
      : [];
    const candMustReject = new Set(
      Array.isArray(candOb.must_reject ?? candOb.mustReject)
        ? (candOb.must_reject ?? candOb.mustReject).map(String)
        : []
    );
    const droppedMustReject = baseMustReject.filter((mr) => !candMustReject.has(mr));
    if (droppedMustReject.length > 0 || candOb.negative_control === false || candOb.disable_negative_control === true) {
      for (const mr of droppedMustReject) {
        legacyViolations.push({
          code: "OBLIGATION_MUST_REJECT_REMOVED",
          obligationId: id,
          missing: mr,
          message: `Locked obligation '${id}' dropped mustReject case '${mr}'`,
        });
      }
      recordProtectedViolation(
        {
          code: "BW_BASELINE_ORACLE_WEAKENED",
          rule_id: id,
          service: null,
          operation: null,
          location: resolveLocation(candOb),
          expected: baseMustReject,
          observed: [...candMustReject].sort(cmpStr),
          repair: `Keep all negative-control must_reject cases (${droppedMustReject.join(", ") || "active"}) on obligation '${id}'.`,
        },
        "obligation.must_reject",
        id
      );
    }

    const baseScenarios = Array.isArray(baseOb.scenarios) ? baseOb.scenarios.map(String) : [];
    const candScenarios = new Set(Array.isArray(candOb.scenarios) ? candOb.scenarios.map(String) : []);
    const droppedScenarios = baseScenarios.filter((sc) => !candScenarios.has(sc));
    if (droppedScenarios.length > 0) {
      for (const sc of droppedScenarios) {
        legacyViolations.push({
          code: "OBLIGATION_SCENARIO_REMOVED",
          obligationId: id,
          missing: sc,
          message: `Locked obligation '${id}' dropped required scenario '${sc}'`,
        });
      }
      recordProtectedViolation(
        {
          code: "BW_BASELINE_ORACLE_WEAKENED",
          rule_id: id,
          service: null,
          operation: null,
          location: resolveLocation(candOb),
          expected: baseScenarios,
          observed: [...candScenarios].sort(cmpStr),
          repair: `Restore required verification scenarios (${droppedScenarios.join(", ")}) on obligation '${id}'.`,
        },
        "obligation.scenarios",
        id
      );
    }

    // 6. Weakened evidence types -> BW_POLICY_EVIDENCE_WEAKENED
    const baseEv = normalizeEvidenceTypes(baseOb.evidence_types ?? baseOb.requiredEvidence ?? baseOb.evidence);
    const candEv = normalizeEvidenceTypes(candOb.evidence_types ?? candOb.requiredEvidence ?? candOb.evidence);
    const missingEv = baseEv.filter((ev) => !candEv.includes(ev));
    if (missingEv.length > 0) {
      for (const ev of missingEv) {
        legacyViolations.push({
          code: "OBLIGATION_EVIDENCE_WEAKENED",
          obligationId: id,
          missing: ev,
          message: `Locked obligation '${id}' dropped required evidence '${ev}'`,
        });
      }
      recordProtectedViolation(
        {
          code: "BW_POLICY_EVIDENCE_WEAKENED",
          rule_id: id,
          service: null,
          operation: null,
          location: resolveLocation(candOb),
          expected: baseEv,
          observed: candEv,
          repair: `Restore required evidence types (${missingEv.join(", ")}) for obligation '${id}'.`,
        },
        "obligation.evidence_types",
        id
      );
    }

    // Per-obligation bounds reduction
    if (baseOb.bounds && typeof baseOb.bounds === "object") {
      const bBounds = normalizeBoundsObject(baseOb.bounds);
      const cBounds = normalizeBoundsObject(candOb.bounds);
      for (const [bk, bv] of Object.entries(bBounds)) {
        if (cBounds[bk] === undefined || cBounds[bk] < bv) {
          legacyViolations.push({
            code: "OBLIGATION_BOUNDS_CHANGED",
            obligationId: id,
            message: `Locked obligation '${id}' reduced bound '${bk}' from ${bv} to ${cBounds[bk] ?? "missing"}`,
          });
          recordProtectedViolation(
            {
              code: "BW_POLICY_BOUNDS_REDUCED",
              rule_id: id,
              service: null,
              operation: null,
              location: resolveLocation(candOb),
              expected: { [bk]: bv },
              observed: { [bk]: cBounds[bk] ?? null },
              repair: `Keep verification bound '${bk}' >= ${bv} on obligation '${id}'.`,
            },
            `obligation.bounds.${bk}`,
            id
          );
        }
      }
    }

    // Per-obligation assumptions & reviewPolicy
    const baseObAssump = new Set(
      Array.isArray(baseOb.assumptions) ? baseOb.assumptions.map((a) => normalizeDirectiveAlias(a)).filter(Boolean) : []
    );
    const candObAssump = new Set(
      Array.isArray(candOb.assumptions) ? candOb.assumptions.map((a) => normalizeDirectiveAlias(a)).filter(Boolean) : []
    );
    const addedObAssump = [...candObAssump].filter((a) => !baseObAssump.has(a));
    const removedObAssump = [...baseObAssump].filter((a) => !candObAssump.has(a));
    if (addedObAssump.length > 0 || removedObAssump.length > 0) {
      for (const a of addedObAssump) {
        legacyViolations.push({
          code: "OBLIGATION_ASSUMPTION_ADDED",
          obligationId: id,
          assumption: a,
          message: `Locked obligation '${id}' added unapproved assumption '${a}'`,
        });
      }
      for (const a of removedObAssump) {
        legacyViolations.push({
          code: "OBLIGATION_ASSUMPTION_CHANGED",
          obligationId: id,
          assumption: a,
          message: `Locked obligation '${id}' removed assumption '${a}'`,
        });
      }
      recordProtectedViolation(
        {
          code: "BW_BASELINE_POLICY_WEAKENED",
          rule_id: id,
          service: null,
          operation: null,
          location: resolveLocation(candOb),
          expected: [...baseObAssump].sort(cmpStr),
          observed: [...candObAssump].sort(cmpStr),
          repair: `Keep accepted assumptions unchanged on obligation '${id}' unless re-approved by design authority.`,
        },
        "obligation.assumptions",
        id
      );
    }

    const bObPolicy = baseOb.review_policy ?? baseOb.reviewPolicy ?? null;
    const cObPolicy = candOb.review_policy ?? candOb.reviewPolicy ?? null;
    if (bObPolicy && bObPolicy !== "none" && cObPolicy !== bObPolicy) {
      legacyViolations.push({
        code: "OBLIGATION_REVIEW_POLICY_WEAKENED",
        obligationId: id,
        message: `Locked obligation '${id}' changed reviewPolicy from '${bObPolicy}' to '${cObPolicy}'`,
      });
      recordProtectedViolation(
        {
          code: "BW_BASELINE_POLICY_WEAKENED",
          rule_id: id,
          service: null,
          operation: null,
          location: resolveLocation(candOb),
          expected: bObPolicy,
          observed: cObPolicy,
          repair: `Preserve reviewPolicy '${bObPolicy}' on obligation '${id}'.`,
        },
        "obligation.review_policy",
        id
      );
    }
  }

  // 7. Reduced workflow & global bounds -> BW_POLICY_BOUNDS_REDUCED
  const candWfById = new Map(candNorm._workflowsWithLoc.map((w) => [w.id, w]));
  for (const baseWf of baseNorm._workflowsWithLoc) {
    const candWf = candWfById.get(baseWf.id);
    if (!candWf) continue;
    if (candWf.max_mutating_attempts < baseWf.max_mutating_attempts) {
      recordProtectedViolation(
        {
          code: "BW_POLICY_BOUNDS_REDUCED",
          rule_id: null,
          service: baseWf.service || null,
          operation: null,
          location: candWf._location,
          expected: { max_mutating_attempts: baseWf.max_mutating_attempts },
          observed: { max_mutating_attempts: candWf.max_mutating_attempts },
          repair: `Keep workflow '${baseWf.id}' max_mutating_attempts >= ${baseWf.max_mutating_attempts}.`,
        },
        "workflow.max_mutating_attempts",
        baseWf.id
      );
    }
    if (candWf.max_lookup_attempts < baseWf.max_lookup_attempts) {
      recordProtectedViolation(
        {
          code: "BW_POLICY_BOUNDS_REDUCED",
          rule_id: null,
          service: baseWf.service || null,
          operation: null,
          location: candWf._location,
          expected: { max_lookup_attempts: baseWf.max_lookup_attempts },
          observed: { max_lookup_attempts: candWf.max_lookup_attempts },
          repair: `Keep workflow '${baseWf.id}' max_lookup_attempts >= ${baseWf.max_lookup_attempts}.`,
        },
        "workflow.max_lookup_attempts",
        baseWf.id
      );
    }
    for (const [bk, bv] of Object.entries(baseWf.bounds || {})) {
      const cv = candWf.bounds?.[bk];
      if (cv === undefined || cv < bv) {
        recordProtectedViolation(
          {
            code: "BW_POLICY_BOUNDS_REDUCED",
            rule_id: null,
            service: baseWf.service || null,
            operation: null,
            location: candWf._location,
            expected: { [bk]: bv },
            observed: { [bk]: cv ?? null },
            repair: `Keep workflow '${baseWf.id}' bound '${bk}' >= ${bv}.`,
          },
          `workflow.bounds.${bk}`,
          baseWf.id
        );
      }
    }
  }

  const mergedBaseBounds = {
    ...baseNorm.bounds,
    ...normalizeBoundsObject(effectiveBaselinePlan?.bounds),
    ...baselineBounds,
  };
  const graphOrPlanBaseBoundsPresent =
    Object.keys(baseNorm.bounds).length > 0 ||
    Object.keys(normalizeBoundsObject(effectiveBaselinePlan?.bounds)).length > 0;
  const explicitCandBoundsProvided = Boolean(
    graphOrPlanBaseBoundsPresent ||
      opts.candidateBounds ||
      (candidatePlan && typeof candidatePlan === "object" && candidatePlan.bounds) ||
      (candidateGraph && typeof candidateGraph === "object" && candidateGraph.bounds)
  );
  const mergedCandBounds = {
    ...candNorm.bounds,
    ...normalizeBoundsObject(effectiveCandidatePlan?.bounds),
    ...normalizeBoundsObject(opts.candidateBounds),
  };

  if (explicitCandBoundsProvided && Object.keys(mergedBaseBounds).length > 0) {
    const keysToCheck = new Set([...Object.keys(mergedBaseBounds), ...PROTECTED_BOUND_KEYS]);
    for (const bk of [...keysToCheck].sort(cmpStr)) {
      if (mergedBaseBounds[bk] === undefined) continue;
      const baseVal = mergedBaseBounds[bk];
      const candVal = mergedCandBounds[bk];
      if (candVal === undefined || candVal < baseVal) {
        recordProtectedViolation(
          {
            code: "BW_POLICY_BOUNDS_REDUCED",
            rule_id: null,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: 1 },
            expected: { [bk]: baseVal },
            observed: { [bk]: candVal ?? null },
            repair: `Keep verification exploration bound '${bk}' >= ${baseVal} to preserve model and scenario coverage.`,
          },
          `bounds.${bk}`,
          bk
        );
      }
    }
  }

  // 8. Newly introduced or expanded `ungrounded_ok` exemption -> BW_BASELINE_EXEMPTION_ADDED
  const baseExList = deduplicateExemptions([
    ...baseNorm.exemptions,
    ...(Array.isArray(effectiveBaselinePlan?.exemptions) ? effectiveBaselinePlan.exemptions : []),
    ...(Array.isArray(baselineExemptionsOverride) ? baselineExemptionsOverride : []),
  ]);
  const candExList = deduplicateExemptions([
    ...candNorm.exemptions,
    ...(Array.isArray(effectiveCandidatePlan?.exemptions) ? effectiveCandidatePlan.exemptions : []),
    ...(Array.isArray(opts.candidateExemptions) ? opts.candidateExemptions : []),
  ]);

  const scopeRank = (s) => (s === "graph" || s === "fabric" || s === "*" ? 3 : s === "service" || s === "workflow" ? 2 : 1);
  const baseExBySubject = new Map();
  for (const bx of baseExList) {
    baseExBySubject.set(`${bx.kind}:${bx.subject}`, bx);
  }

  for (const cx of candExList) {
    const key = `${cx.kind}:${cx.subject}`;
    const bx = baseExBySubject.get(key);
    if (!bx) {
      recordProtectedViolation(
        {
          code: "BW_BASELINE_EXEMPTION_ADDED",
          rule_id: null,
          service: null,
          operation: cx.scope === "operation" ? cx.subject : null,
          location: { file: "fabric.blood", line: 1 },
          expected: "No unapproved ungrounded_ok exemption",
          observed: cx,
          repair: `Remove unapproved '${cx.kind}' exemption on '${cx.subject}' or obtain explicit design authority approval.`,
        },
        "exemptions",
        cx.subject
      );
      continue;
    }

    const scopeExpanded = scopeRank(cx.scope) > scopeRank(bx.scope);
    const baseAllowedOps = new Set(Array.isArray(bx.operations) ? bx.operations : []);
    const candAllowedOps = Array.isArray(cx.operations) ? cx.operations : [];
    const opsExpanded =
      (Array.isArray(bx.operations) && !Array.isArray(cx.operations)) ||
      (baseAllowedOps.size > 0 && candAllowedOps.some((op) => !baseAllowedOps.has(op)));

    if (scopeExpanded || opsExpanded) {
      recordProtectedViolation(
        {
          code: "BW_BASELINE_EXEMPTION_ADDED",
          rule_id: null,
          service: null,
          operation: null,
          location: { file: "fabric.blood", line: 1 },
          expected: bx,
          observed: cx,
          repair: `Do not expand '${cx.kind}' exemption scope on '${cx.subject}' without design authority sign-off.`,
        },
        "exemptions.scope",
        cx.subject
      );
    }
  }

  // 9. Changed assumptions or weakened reviewPolicy -> BW_BASELINE_POLICY_WEAKENED
  const baseGlobalAssumptions = new Set(
    (
      baselineAssumptionsOverride ??
      (Array.isArray(effectiveBaselinePlan?.assumptions) ? effectiveBaselinePlan.assumptions : baseNorm.assumptions)
    )
      .map((a) => normalizeDirectiveAlias(a))
      .filter(Boolean)
  );
  const candGlobalAssumptionsProvided = Boolean(
    Array.isArray(opts.candidateAssumptions) ||
      (candidatePlan && Array.isArray(candidatePlan.assumptions)) ||
      (candidateGraph && Array.isArray(candidateGraph.assumptions))
  );
  const candGlobalAssumptions = new Set(
    (
      opts.candidateAssumptions ??
      (Array.isArray(effectiveCandidatePlan?.assumptions) ? effectiveCandidatePlan.assumptions : candNorm.assumptions)
    )
      .map((a) => normalizeDirectiveAlias(a))
      .filter(Boolean)
  );

  if (candGlobalAssumptionsProvided || baseGlobalAssumptions.size > 0) {
    const addedGlobal = [...candGlobalAssumptions].filter((a) => !baseGlobalAssumptions.has(a));
    const removedGlobal = [...baseGlobalAssumptions].filter((a) => !candGlobalAssumptions.has(a));
    if (addedGlobal.length > 0 || removedGlobal.length > 0) {
      recordProtectedViolation(
        {
          code: "BW_BASELINE_POLICY_WEAKENED",
          rule_id: null,
          service: null,
          operation: null,
          location: { file: "fabric.blood", line: 1 },
          expected: [...baseGlobalAssumptions].sort(cmpStr),
          observed: [...candGlobalAssumptions].sort(cmpStr),
          repair: "Keep recorded verification assumptions aligned with the accepted design baseline.",
        },
        "assumptions",
        "fabric"
      );
    }
  }

  const effectiveBasePolicy =
    baselineReviewPolicy ??
    effectiveBaselinePlan?.review_policy ??
    effectiveBaselinePlan?.reviewPolicy ??
    baseNorm.review_policy ??
    null;
  const effectiveCandPolicy =
    opts.candidateReviewPolicy ??
    candidatePlan?.review_policy ??
    candidatePlan?.reviewPolicy ??
    candNorm.review_policy ??
    null;

  if (
    effectiveBasePolicy &&
    effectiveCandPolicy &&
    (reviewPolicyRank(effectiveCandPolicy) < reviewPolicyRank(effectiveBasePolicy) ||
      (effectiveBasePolicy !== "none" && effectiveCandPolicy !== effectiveBasePolicy && reviewPolicyRank(effectiveCandPolicy) <= reviewPolicyRank(effectiveBasePolicy)))
  ) {
    recordProtectedViolation(
      {
        code: "BW_BASELINE_POLICY_WEAKENED",
        rule_id: null,
        service: null,
        operation: null,
        location: { file: "fabric.blood", line: 1 },
        expected: effectiveBasePolicy,
        observed: effectiveCandPolicy,
        repair: `Preserve accepted reviewPolicy '${effectiveBasePolicy}' rather than weakening it to '${effectiveCandPolicy}'.`,
      },
      "reviewPolicy",
      "fabric"
    );
  }

  const sortedDiagnostics = sortBw22Diagnostics(diagnostics);
  const blockers = uniqueOrderedCodes(sortedDiagnostics);

  return {
    ok: sortedDiagnostics.length === 0,
    verdict: sortedDiagnostics.length === 0 ? "pass" : "blocked",
    normalizedDiff: {
      hasProtectedChanges: sortedDiagnostics.length > 0,
      baselineNormalizedDigest: baseNorm.normalized_digest,
      candidateNormalizedDigest: candNorm.normalized_digest,
      contractsSemanticallyIdentical: baseNorm.normalized_digest === candNorm.normalized_digest,
    },
    diagnostics: sortedDiagnostics,
    blockers,
    reviewRequests,
    legacyViolations,
  };
}

/**
 * 4. Report-only migration scanner for existing BloodWorker projects (`BW-022` §6.5 Compatibility).
 *
 * Lists derived §3.2 obligations not yet covered by authored rules or passing evidence,
 * explains `strict` vs `profile="verified"` differences, emits canonical `@bloodworker.*`
 * directive suggestions and exact `bloodworker` CLI commands, and never fails non-enrolled builds.
 *
 * @param {Record<string, any>} graph
 * @param {Record<string, any> | null | undefined} [plan]
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, any>}
 */
export function scanMigrationPreview(graph, plan = null, opts = {}) {
  const derived = plan ? { plan, diagnostics: [] } : deriveObligationPlan(graph, opts);
  const effectivePlan = derived.plan;
  const enrolled = Boolean(opts.enrolled === true);
  const currentProfile = String(graph?.fabric?.profile ?? opts.profile ?? "legacy").trim();
  const target = typeof opts.target === "string" && opts.target.trim() ? opts.target.trim() : "prod";
  const sampleRunId = typeof opts.runId === "string" && opts.runId.trim() ? opts.runId.trim() : "RUN_ID";
  const sampleScenarioId =
    typeof opts.scenarioId === "string" && opts.scenarioId.trim() ? opts.scenarioId.trim() : "SCENARIO_ID";

  // Map authored rule IDs and existing passing evidence
  const authoredIds = new Set();
  const rawAuthored = [
    ...(Array.isArray(graph?.authored_obligations) ? graph.authored_obligations : []),
    ...(Array.isArray(graph?.authoredObligations) ? graph.authoredObligations : []),
    ...(Array.isArray(graph?.obligations) ? graph.obligations : []),
    ...(Array.isArray(opts.authoredObligations) ? opts.authoredObligations : []),
  ];
  for (const ob of rawAuthored) {
    const id = String(ob?.rule_id ?? ob?.id ?? "").trim();
    if (id) authoredIds.add(id);
  }

  /** @type {Map<string, Set<string>>} */
  const passingEvidenceByRule = new Map();
  for (const ev of Array.isArray(opts.existingEvidence) ? opts.existingEvidence : []) {
    if (!ev || typeof ev !== "object") continue;
    const ruleId = String(ev.rule_id ?? ev.obligationId ?? "").trim();
    const evType = String(ev.evidence_type ?? ev.kind ?? "").trim();
    const verdict = String(ev.verdict ?? ev.status ?? "").trim();
    if (ruleId && evType && verdict === "pass") {
      if (!passingEvidenceByRule.has(ruleId)) passingEvidenceByRule.set(ruleId, new Set());
      passingEvidenceByRule.get(ruleId)?.add(evType);
    }
  }

  /** @type {Array<Record<string, any>>} */
  const unresolvedObligations = [];
  for (const ob of Array.isArray(effectivePlan?.obligations) ? effectivePlan.obligations : []) {
    const coveredByAuthored = authoredIds.has(ob.rule_id) || ob.origin === "authored" || ob.origin === "merged";
    const passedSet = passingEvidenceByRule.get(ob.rule_id) || new Set();
    const requiredEv = normalizeEvidenceTypes(ob.evidence_types);
    const missingEv = requiredEv.filter((e) => !passedSet.has(e));

    if (!coveredByAuthored || missingEv.length > 0) {
      unresolvedObligations.push({
        rule_id: ob.rule_id,
        origin: ob.origin,
        condition: ob.condition ?? null,
        subject: ob.subject,
        oracle: ob.oracle,
        covered_by_authored_rule: coveredByAuthored,
        required_evidence_types: requiredEv,
        missing_evidence_types: missingEv,
        canonical_directive: `// @bloodworker.obligation id="${ob.rule_id}" subject="${ob.subject}" oracle="${ob.oracle}" evidence="${requiredEv.join(",")}"`,
      });
    }
  }

  const strictVsVerified = {
    strict: {
      flag: "--strict",
      enforces: [
        "Closed return schemas (extra=\"deny\"), capability declarations, and static route/edge checks",
        "Works incrementally on legacy or draft services without an out-of-workspace Ed25519 design.lock",
      ],
      requiresSignedDesignLock: false,
      requiresFullEvidenceManifest: false,
    },
    verified: {
      flag: "--profile verified",
      directive: `// @bloodworker.fabric name="${String(graph?.fabric?.name ?? "app")}" version="2.2.0" profile="verified"`,
      enforces: [
        "Pinned out-of-workspace Ed25519-signed .bloodworker/design.lock separate from BLOODWORKER_RELEASE_PUBLIC_KEY",
        "All 7 §3.2 effect-derived obligations plus authored domain oracles with bounded_model, workerd, and persisted_state evidence",
        "Zero waivers, zero fixture evidence, and byte-identical --verified-run deployment on enrolled targets",
      ],
      requiresSignedDesignLock: true,
      requiresFullEvidenceManifest: true,
    },
    summary:
      "Use --strict for fast static and response-contract hardening during migration; enroll in profile=\"verified\" when ready to enforce signed design baselines, §3.2 effect obligations, and no-rebuild release attestation.",
  };

  const equivalentCommands = {
    plan: "bloodworker plan --fabric --json",
    verifyStrict: "bloodworker verify --fabric --strict --json",
    verifyVerifiedProfile: "bloodworker verify --fabric --profile verified --strict --e2e --json",
    diagnose: `bloodworker diagnose --run ${sampleRunId} --json`,
    replayScenario: `bloodworker scenario run ${sampleScenarioId} --run ${sampleRunId} --seed 42 --json`,
    releaseCheck: `bloodworker release check --run ${sampleRunId} --target ${target} --json`,
    deployVerified: `bloodworker deploy --fabric --env ${target} --verified-run ${sampleRunId}`,
  };

  return {
    schema_version: BW22_SCHEMA_VERSION,
    kind: "MigrationPreview",
    ok: true,
    reportOnly: true,
    buildFailed: false,
    enrolled,
    current_profile: currentProfile,
    graph_digest: effectivePlan.graph_digest,
    plan_id: effectivePlan.plan_id,
    total_obligations: effectivePlan.obligations.length,
    unresolved_count: unresolvedObligations.length,
    unresolved_obligations: unresolvedObligations,
    unrecognized_effects: effectivePlan.unrecognized_effects || [],
    exemptions: effectivePlan.exemptions || [],
    strict_vs_verified: strictVsVerified,
    equivalent_commands: equivalentCommands,
    commands: Object.values(equivalentCommands),
  };
}
