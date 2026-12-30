/**
 * BloodWorker 2.2 · Independent Black-Box Oracle Evaluators (`BW-022` §2, §6.1, §6.3, §7).
 *
 * STRICT SEPARATION OF DUTIES:
 * - Zero imports from `cli/`, `runtime/`, `worker/`, or `examples/`.
 * - Evaluates `ALLOC-01` through `ALLOC-06` purely from persisted ledger/review records,
 *   observed HTTP/RPC replies, transition histories, and effect logs.
 * - Never infers correctness solely from a handler's self-reported state.
 */
import assert from "node:assert/strict";
import crypto from "node:crypto";

const KEY_SEP = "\u0000";

/**
 * Deterministic standalone SHA-256 over canonicalized JSON values (independent of `cli/design/ir.mjs`).
 * @param {unknown} value
 * @returns {string}
 */
function independentValueFingerprint(value) {
  function normalize(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === "boolean" || typeof v === "number" || typeof v === "string") return v;
    if (Array.isArray(v)) return v.map((item) => normalize(item));
    if (typeof v === "object") {
      const sorted = {};
      for (const k of Object.keys(/** @type {Record<string, unknown>} */ (v)).sort()) {
        const prop = /** @type {Record<string, unknown>} */ (v)[k];
        if (prop !== undefined) sorted[k] = normalize(prop);
      }
      return sorted;
    }
    return String(v);
  }
  const serialized = JSON.stringify(normalize(value));
  return crypto.createHash("sha256").update(serialized, "utf8").digest("hex");
}

/**
 * @param {unknown} raw
 * @returns {string}
 */
function normStr(raw) {
  return typeof raw === "string" ? raw.trim() : raw == null ? "" : String(raw).trim();
}

/**
 * @param {Record<string, any> | null | undefined} rec
 * @returns {{ tenantId: string, requestId: string, mapKey: string, label: string }}
 */
function extractCorrelationKey(rec) {
  if (!rec || typeof rec !== "object") {
    return { tenantId: "", requestId: "", mapKey: KEY_SEP, label: "<missing>:<missing>" };
  }
  const body = parseBodyObject(rec.body ?? rec.json ?? null);
  const tenantId = normStr(
    rec.tenant_id ??
      rec.tenantId ??
      rec.request_tenant_id ??
      rec.caller_tenant_id ??
      body?.tenant_id ??
      body?.tenantId ??
      rec.headers?.["x-tenant-id"] ??
      rec.headers?.["X-Tenant-Id"]
  );
  const requestId = normStr(
    rec.request_id ??
      rec.requestId ??
      body?.request_id ??
      body?.requestId ??
      rec.headers?.["x-request-id"] ??
      rec.headers?.["X-Request-Id"]
  );
  return {
    tenantId,
    requestId,
    mapKey: `${tenantId}${KEY_SEP}${requestId}`,
    label: `${tenantId || "<missing-tenant>"}:${requestId || "<missing-request>"}`,
  };
}

/**
 * @param {unknown} body
 * @returns {Record<string, any> | null}
 */
function parseBodyObject(body) {
  if (!body) return null;
  if (typeof body === "object" && !Array.isArray(body)) {
    return /** @type {Record<string, any>} */ (body);
  }
  if (typeof body === "string") {
    const trimmed = body.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
      } catch {
        return null;
      }
    }
  }
  return null;
}

/**
 * Filters `ledgerRows` to authoritative durable resource rows when `service` tags are present,
 * excluding transient/unpersisted rows (`durable === false` or `persisted === false`).
 * @param {Array<Record<string, any>>} rows
 * @returns {Array<Record<string, any>>}
 */
function selectDurableResourceRows(rows) {
  const durableRows = rows.filter(
    (r) => r && typeof r === "object" && r.durable !== false && r.persisted !== false
  );
  const hasExplicitResourceTag = durableRows.some((r) => normStr(r.service).toLowerCase() === "resource");
  if (hasExplicitResourceTag) {
    return durableRows.filter((r) => normStr(r.service).toLowerCase() === "resource");
  }
  return durableRows;
}

/**
 * @param {Record<string, any>} row
 * @returns {string}
 */
function rowState(row) {
  return normStr(row?.state ?? row?.status ?? row?.outcome).toLowerCase();
}

/**
 * ALLOC-01 (`single_commit`):
 * At most 1 durable commit per `(tenant_id, request_id)` across all durable `ledgerRows` and `effectLog`.
 *
 * @param {{ ledgerRows?: Array<Record<string, any>>, effectLog?: Array<Record<string, any>> }} input
 */
export function verifyAlloc01SingleCommit({ ledgerRows = [], effectLog = [] } = {}) {
  const violations = [];
  if (!Array.isArray(ledgerRows) || !Array.isArray(effectLog)) {
    return {
      ok: false,
      ruleId: "ALLOC-01",
      oracle: "single_commit",
      violations: [
        {
          code: "ALLOC_01_INVALID_INPUT",
          message: "ledgerRows and effectLog must be arrays",
        },
      ],
      summary: { durableCommitKeys: 0, effectCommitKeys: 0 },
    };
  }

  const resourceRows = selectDurableResourceRows(ledgerRows);
  /** @type {Map<string, { label: string, count: number, fingerprints: Set<string> }>} */
  const ledgerCommitsByKey = new Map();

  for (const row of resourceRows) {
    const st = rowState(row);
    const explicitCommitCount =
      typeof row.commit_count === "number"
        ? row.commit_count
        : typeof row.commitCount === "number"
          ? row.commitCount
          : st === "committed"
            ? 1
            : 0;
    if (explicitCommitCount <= 0 && st !== "committed") continue;

    const { tenantId, requestId, mapKey, label } = extractCorrelationKey(row);
    if (!tenantId || !requestId) {
      violations.push({
        code: "ALLOC_01_UNSCOPED_COMMIT_KEY",
        key: label,
        message: `Committed ledger row '${label}' is missing tenant_id or request_id`,
      });
      continue;
    }

    const entry = ledgerCommitsByKey.get(mapKey) || {
      label,
      count: 0,
      fingerprints: new Set(),
    };
    entry.count += Math.max(1, explicitCommitCount);
    const fp = normStr(row.payload_hash ?? row.payloadHash ?? row.payload_fingerprint ?? "");
    if (fp) entry.fingerprints.add(fp);
    ledgerCommitsByKey.set(mapKey, entry);
  }

  for (const [, info] of ledgerCommitsByKey) {
    if (info.count > 1) {
      violations.push({
        code: "ALLOC_01_DUPLICATE_DURABLE_COMMIT",
        key: info.label,
        message: `Key '${info.label}' has ${info.count} durable commits in ledgerRows (expected <= 1)`,
        details: { count: info.count },
      });
    }
    if (info.fingerprints.size > 1) {
      violations.push({
        code: "ALLOC_01_CONFLICTING_COMMIT_PAYLOADS",
        key: info.label,
        message: `Key '${info.label}' committed ${info.fingerprints.size} distinct payload fingerprints`,
      });
    }
  }

  /** @type {Map<string, { label: string, count: number }>} */
  const effectCommitsByKey = new Map();
  for (const eff of effectLog) {
    if (!eff || typeof eff !== "object") continue;
    const rawOp = normStr(
      eff.effect ?? eff.type ?? eff.op ?? eff.operation ?? eff.action ?? eff.transition_id
    ).toLowerCase();
    const isCommitOp =
      rawOp === "commit" ||
      rawOp === "resource.commit" ||
      rawOp === "durable_commit" ||
      rawOp === "commit_write" ||
      rawOp.endsWith(".commit");
    if (!isCommitOp) continue;

    // Ignore outbound caller dispatch records and idempotently suppressed duplicate replays.
    const phase = normStr(eff.phase ?? eff.kind).toLowerCase();
    const svc = normStr(eff.service).toLowerCase();
    if (phase === "dispatch" || phase === "rpc_dispatch" || svc === "coordinator") continue;
    if (
      eff.applied === false ||
      eff.mutated === false ||
      eff.persisted === false ||
      eff.duplicate_suppressed === true ||
      eff.suppressed === true ||
      eff.replayed === true ||
      eff.idempotent_replay === true ||
      eff.noop === true
    ) {
      continue;
    }
    const outcome = normStr(eff.outcome ?? eff.status ?? eff.result).toLowerCase();
    if (
      outcome === "denied" ||
      outcome === "rejected" ||
      outcome === "conflict" ||
      outcome === "replayed" ||
      outcome === "duplicate" ||
      outcome === "unknown" ||
      outcome === "error"
    ) {
      continue;
    }

    const { tenantId, requestId, mapKey, label } = extractCorrelationKey(eff);
    if (!tenantId || !requestId) {
      violations.push({
        code: "ALLOC_01_UNSCOPED_COMMIT_EFFECT",
        key: label,
        message: `Applied commit effect '${label}' is missing tenant_id or request_id`,
      });
      continue;
    }
    const entry = effectCommitsByKey.get(mapKey) || { label, count: 0 };
    entry.count += 1;
    effectCommitsByKey.set(mapKey, entry);
  }

  for (const [, info] of effectCommitsByKey) {
    if (info.count > 1) {
      violations.push({
        code: "ALLOC_01_DUPLICATE_COMMIT_EFFECT",
        key: info.label,
        message: `Key '${info.label}' executed ${info.count} unsuppressed commit mutations in effectLog (expected <= 1)`,
        details: { count: info.count },
      });
    }
  }

  return {
    ok: violations.length === 0,
    ruleId: "ALLOC-01",
    oracle: "single_commit",
    violations,
    summary: {
      durableCommitKeys: ledgerCommitsByKey.size,
      effectCommitKeys: effectCommitsByKey.size,
    },
  };
}

/**
 * ALLOC-02 (`mutually_exclusive_commit_release`):
 * `committed` and `released` NEVER both occur for the same `(tenant_id, request_id)`.
 *
 * @param {{ ledgerRows?: Array<Record<string, any>>, transitionHistory?: Array<Record<string, any>> }} input
 */
export function verifyAlloc02NoCommitAndRelease({ ledgerRows = [], transitionHistory = [] } = {}) {
  const violations = [];
  if (!Array.isArray(ledgerRows) || !Array.isArray(transitionHistory)) {
    return {
      ok: false,
      ruleId: "ALLOC-02",
      oracle: "mutually_exclusive_commit_release",
      violations: [
        {
          code: "ALLOC_02_INVALID_INPUT",
          message: "ledgerRows and transitionHistory must be arrays",
        },
      ],
      summary: { trackedKeys: 0 },
    };
  }

  /** @type {Map<string, { label: string, sawCommitted: boolean, sawReleased: boolean }>} */
  const stateMap = new Map();
  const touch = (rec) => {
    const { mapKey, label } = extractCorrelationKey(rec);
    let item = stateMap.get(mapKey);
    if (!item) {
      item = { label, sawCommitted: false, sawReleased: false };
      stateMap.set(mapKey, item);
    }
    return item;
  };

  for (const row of ledgerRows) {
    if (!row || typeof row !== "object") continue;
    const item = touch(row);
    const st = rowState(row);
    if (st === "committed" || row.committed_at != null || row.committedAt != null || row.was_committed === true) {
      item.sawCommitted = true;
    }
    if (st === "released" || row.released_at != null || row.releasedAt != null || row.was_released === true) {
      item.sawReleased = true;
    }
    const rowHist = Array.isArray(row.history) ? row.history : Array.isArray(row.states) ? row.states : [];
    for (const h of rowHist) {
      const hs = typeof h === "string" ? h.trim().toLowerCase() : rowState(h);
      if (hs === "committed") item.sawCommitted = true;
      if (hs === "released") item.sawReleased = true;
    }
  }

  for (const ev of transitionHistory) {
    if (!ev || typeof ev !== "object" || ev.applied === false) continue;
    const item = touch(ev);
    const fromState = normStr(ev.from_state ?? ev.from ?? ev.prior_state).toLowerCase();
    const toState = normStr(ev.to_state ?? ev.to ?? ev.state ?? ev.next_state).toLowerCase();
    const op = normStr(ev.transition_id ?? ev.operation ?? ev.op ?? ev.action).toLowerCase();
    const outcome = normStr(ev.outcome ?? ev.result).toLowerCase();

    if (fromState === "committed" || toState === "committed") item.sawCommitted = true;
    if (fromState === "released" || toState === "released") item.sawReleased = true;
    if ((op === "commit" || op === "resource.commit") && (outcome === "ok" || outcome === "committed")) {
      item.sawCommitted = true;
    }
    if ((op === "release" || op === "resource.release") && (outcome === "ok" || outcome === "released")) {
      item.sawReleased = true;
    }

    if (fromState === "committed" && (toState === "releasing" || toState === "released")) {
      violations.push({
        code: "ALLOC_02_RELEASE_AFTER_COMMIT",
        key: item.label,
        message: `Illegal reversal from '${fromState}' to '${toState}' for key '${item.label}'`,
      });
    }
    if (fromState === "released" && toState === "committed") {
      violations.push({
        code: "ALLOC_02_COMMIT_AFTER_RELEASE",
        key: item.label,
        message: `Illegal reversal from '${fromState}' to '${toState}' for key '${item.label}'`,
      });
    }
  }

  for (const [, item] of stateMap) {
    if (item.sawCommitted && item.sawReleased) {
      violations.push({
        code: "ALLOC_02_COMMIT_AND_RELEASE_CONFLICT",
        key: item.label,
        message: `Both 'committed' and 'released' occurred for key '${item.label}'`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    ruleId: "ALLOC-02",
    oracle: "mutually_exclusive_commit_release",
    violations,
    summary: { trackedKeys: stateMap.size },
  };
}

/**
 * ALLOC-03 (`response_backed_by_commit`):
 * Every HTTP `200`/`201` reply claiming `"outcome": "committed"` has a matching durable
 * `state === "committed"` row in `resource` storage, persisted no later than the reply.
 *
 * @param {{ observedReplies?: Array<Record<string, any>>, ledgerRows?: Array<Record<string, any>> }} input
 */
export function verifyAlloc03SuccessHasDurableCommit({ observedReplies = [], ledgerRows = [] } = {}) {
  const violations = [];
  if (!Array.isArray(observedReplies) || !Array.isArray(ledgerRows)) {
    return {
      ok: false,
      ruleId: "ALLOC-03",
      oracle: "response_backed_by_commit",
      violations: [
        {
          code: "ALLOC_03_INVALID_INPUT",
          message: "observedReplies and ledgerRows must be arrays",
        },
      ],
      summary: { committedRepliesChecked: 0 },
    };
  }

  const resourceRows = selectDurableResourceRows(ledgerRows);
  /** @type {Map<string, Array<Record<string, any>>>} */
  const committedRowsByKey = new Map();
  for (const row of resourceRows) {
    if (rowState(row) !== "committed") continue;
    const { tenantId, requestId, mapKey } = extractCorrelationKey(row);
    if (!tenantId || !requestId) continue;
    const list = committedRowsByKey.get(mapKey) || [];
    list.push(row);
    committedRowsByKey.set(mapKey, list);
  }

  let committedRepliesChecked = 0;
  for (const reply of observedReplies) {
    if (!reply || typeof reply !== "object") continue;
    const body = parseBodyObject(reply.body ?? reply.json ?? null);
    const status = Number(reply.status ?? reply.statusCode ?? reply.http_status ?? 0);
    if (status !== 200 && status !== 201) continue;

    const outcome = normStr(reply.outcome ?? body?.outcome ?? body?.state).toLowerCase();
    const claimsCommitted =
      outcome === "committed" ||
      body?.committed === true ||
      (outcome === "ok" &&
        (normStr(reply.operation).toLowerCase() === "resource.commit" ||
          normStr(reply.transition_id).toLowerCase() === "commit"));
    if (!claimsCommitted) continue;

    committedRepliesChecked += 1;
    const { tenantId, requestId, mapKey, label } = extractCorrelationKey(reply);
    if (!tenantId || !requestId) {
      violations.push({
        code: "ALLOC_03_MISSING_REPLY_KEY",
        key: label,
        message: `HTTP ${status} committed reply is missing tenant_id or request_id`,
      });
      continue;
    }

    if (reply.responded_before_persist === true || reply.persisted === false) {
      violations.push({
        code: "ALLOC_03_RESPONSE_BEFORE_PERSISTENCE",
        key: label,
        message: `HTTP ${status} committed reply for '${label}' was emitted before durable persistence`,
      });
      continue;
    }

    const matchingRows = committedRowsByKey.get(mapKey) || [];
    if (matchingRows.length === 0) {
      violations.push({
        code: "ALLOC_03_MISSING_DURABLE_COMMIT",
        key: label,
        message: `HTTP ${status} committed reply for '${label}' has no durable 'committed' row in resource storage`,
      });
      continue;
    }

    const row = matchingRows[0];
    const replySeq = reply.seq ?? reply.reply_seq ?? reply.responded_seq;
    const persistSeq = row.persisted_seq ?? row.commit_seq ?? row.seq;
    if (typeof replySeq === "number" && typeof persistSeq === "number" && replySeq < persistSeq) {
      violations.push({
        code: "ALLOC_03_RESPONSE_BEFORE_PERSISTENCE",
        key: label,
        message: `HTTP ${status} committed reply (seq=${replySeq}) preceded durable commit write (seq=${persistSeq}) for '${label}'`,
      });
    }

    const replyHash = normStr(reply.payload_hash ?? body?.payload_hash ?? body?.payloadHash);
    const rowHash = normStr(row.payload_hash ?? row.payloadHash);
    if (replyHash && rowHash && replyHash !== rowHash) {
      violations.push({
        code: "ALLOC_03_PAYLOAD_HASH_MISMATCH",
        key: label,
        message: `Committed reply payload_hash '${replyHash}' mismatches durable row '${rowHash}' for '${label}'`,
      });
    }
  }

  return {
    ok: violations.length === 0,
    ruleId: "ALLOC-03",
    oracle: "response_backed_by_commit",
    violations,
    summary: { committedRepliesChecked },
  };
}

/**
 * ALLOC-04 (`tenant_key_independence`):
 * Equal `request_id`s across distinct `tenant_id`s never overwrite, leak, or collide
 * with one another's payload or durable state.
 *
 * @param {{ ledgerRows?: Array<Record<string, any>>, observedReplies?: Array<Record<string, any>> }} input
 */
export function verifyAlloc04TenantIndependence({ ledgerRows = [], observedReplies = [] } = {}) {
  const violations = [];
  if (!Array.isArray(ledgerRows) || !Array.isArray(observedReplies)) {
    return {
      ok: false,
      ruleId: "ALLOC-04",
      oracle: "tenant_key_independence",
      violations: [
        {
          code: "ALLOC_04_INVALID_INPUT",
          message: "ledgerRows and observedReplies must be arrays",
        },
      ],
      summary: { sharedRequestIds: 0 },
    };
  }

  const resourceRows = selectDurableResourceRows(ledgerRows);
  /** @type {Map<string, Set<string>>} */
  const tenantsByRequestId = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const rowByScopedKey = new Map();
  /** @type {Map<string, Set<string>>} */
  const tenantsByStorageKey = new Map();

  for (const row of resourceRows) {
    const { tenantId, requestId, mapKey, label } = extractCorrelationKey(row);
    if (!tenantId) {
      violations.push({
        code: "ALLOC_04_MISSING_TENANT_SCOPE",
        key: label,
        message: `Ledger row for request '${requestId || "<unknown>"}' omitted tenant_id`,
      });
      continue;
    }
    if (requestId) {
      const tset = tenantsByRequestId.get(requestId) || new Set();
      tset.add(tenantId);
      tenantsByRequestId.set(requestId, tset);
    }

    const rawStorageKey = normStr(row.storage_key ?? row.storageKey ?? row.pk ?? "");
    if (rawStorageKey) {
      if (requestId && rawStorageKey === requestId && !rawStorageKey.includes(tenantId)) {
        violations.push({
          code: "ALLOC_04_UNSCOPED_STORAGE_KEY",
          key: label,
          message: `Storage key '${rawStorageKey}' omits tenant_id '${tenantId}'`,
        });
      }
      const owners = tenantsByStorageKey.get(rawStorageKey) || new Set();
      owners.add(tenantId);
      tenantsByStorageKey.set(rawStorageKey, owners);
    }

    rowByScopedKey.set(mapKey, row);
  }

  for (const [storageKey, owners] of tenantsByStorageKey) {
    if (owners.size > 1) {
      violations.push({
        code: "ALLOC_04_SHARED_STORAGE_KEY_COLLISION",
        key: storageKey,
        message: `Storage key '${storageKey}' collided across distinct tenants: ${[...owners].sort().join(", ")}`,
      });
    }
  }

  /**
   * Track each `(tenantId, requestId)`'s submitted input fingerprints & durable reply expectations.
   * @type {Map<string, { tenantId: string, requestId: string, label: string, inputFingerprints: Set<string>, expectedStates: Set<string>, conflictReplies: number, returnedPayloads: Set<string> }>}
   */
  const replyStatsByKey = new Map();

  for (const reply of observedReplies) {
    if (!reply || typeof reply !== "object") continue;
    const body = parseBodyObject(reply.body ?? reply.json ?? null);
    const callerTenant = normStr(
      reply.request_tenant_id ??
        reply.caller_tenant_id ??
        reply.tenant_id ??
        reply.tenantId ??
        reply.headers?.["x-tenant-id"]
    );
    const bodyTenant = normStr(body?.tenant_id ?? body?.tenantId);
    const requestId = normStr(reply.request_id ?? reply.requestId ?? body?.request_id ?? body?.requestId);

    if (callerTenant && bodyTenant && callerTenant !== bodyTenant) {
      violations.push({
        code: "ALLOC_04_CROSS_TENANT_REPLY_LEAK",
        key: `${callerTenant}:${requestId}`,
        message: `Request by tenant '${callerTenant}' (request_id='${requestId}') received reply belonging to tenant '${bodyTenant}'`,
      });
    }

    const effectiveTenant = callerTenant || bodyTenant;
    if (!effectiveTenant || !requestId) continue;

    const tset = tenantsByRequestId.get(requestId) || new Set();
    tset.add(effectiveTenant);
    tenantsByRequestId.set(requestId, tset);

    const mapKey = `${effectiveTenant}${KEY_SEP}${requestId}`;
    const stats = replyStatsByKey.get(mapKey) || {
      tenantId: effectiveTenant,
      requestId,
      label: `${effectiveTenant}:${requestId}`,
      inputFingerprints: new Set(),
      expectedStates: new Set(),
      conflictReplies: 0,
      returnedPayloads: new Set(),
    };

    const reqFp =
      normStr(reply.request_payload_hash ?? reply.input_fingerprint ?? reply.sent_payload_hash) ||
      (reply.request_payload !== undefined ? independentValueFingerprint(reply.request_payload) : "");
    if (reqFp) stats.inputFingerprints.add(reqFp);

    const respFp =
      normStr(reply.payload_hash ?? body?.payload_hash ?? body?.payloadHash) ||
      (body?.payload !== undefined ? independentValueFingerprint(body.payload) : "");
    if (respFp) stats.returnedPayloads.add(respFp);

    const status = Number(reply.status ?? reply.statusCode ?? reply.http_status ?? 0);
    const outcome = normStr(reply.outcome ?? body?.outcome ?? body?.state).toLowerCase();
    const isExplicitCapacityDenial =
      (outcome === "denied" || outcome === "rejected") &&
      body?.error !== "payload_conflict" &&
      body?.reason !== "payload_conflict" &&
      body?.reason !== "idempotency_conflict";
    if (
      !isExplicitCapacityDenial &&
      (status === 409 ||
        outcome === "conflict" ||
        outcome === "payload_conflict" ||
        body?.error === "payload_conflict" ||
        body?.reason === "payload_conflict" ||
        body?.reason === "idempotency_conflict")
    ) {
      stats.conflictReplies += 1;
    }
    if ((status === 200 || status === 201) && (outcome === "committed" || outcome === "held" || outcome === "released")) {
      stats.expectedStates.add(outcome);
    }

    replyStatsByKey.set(mapKey, stats);
  }

  let sharedRequestIds = 0;
  for (const [requestId, tenants] of tenantsByRequestId) {
    if (tenants.size < 2) continue;
    sharedRequestIds += 1;

    const tenantList = [...tenants].sort();
    for (const tenantId of tenantList) {
      const mapKey = `${tenantId}${KEY_SEP}${requestId}`;
      const stats = replyStatsByKey.get(mapKey);
      const row = rowByScopedKey.get(mapKey);

      if (stats) {
        // Spurious 409 conflict when this tenant only ever sent <= 1 distinct input for its own (tenantId, requestId)
        if (stats.conflictReplies > 0 && stats.inputFingerprints.size <= 1) {
          violations.push({
            code: "ALLOC_04_FALSE_CROSS_TENANT_CONFLICT",
            key: stats.label,
            message: `Tenant '${tenantId}' received payload conflict on '${requestId}' despite sending only ${stats.inputFingerprints.size} distinct payload(s)`,
          });
        }

        // Durable row vanished or overwritten by sibling tenant sharing request_id
        if (stats.expectedStates.size > 0 && !row) {
          violations.push({
            code: "ALLOC_04_TENANT_ROW_OVERWRITTEN",
            key: stats.label,
            message: `Durable row for '${stats.label}' is missing after multi-tenant execution on shared request_id '${requestId}'`,
          });
        }

        if (stats.inputFingerprints.size === 1) {
          const [ownFp] = [...stats.inputFingerprints];
          for (const retFp of stats.returnedPayloads) {
            if (retFp !== ownFp) {
              violations.push({
                code: "ALLOC_04_TENANT_PAYLOAD_LEAK",
                key: stats.label,
                message: `Reply for '${stats.label}' returned foreign payload fingerprint '${retFp}' (expected '${ownFp}')`,
              });
            }
          }
          const rowFp =
            normStr(row?.payload_hash ?? row?.payloadHash) ||
            (row?.payload !== undefined ? independentValueFingerprint(row.payload) : "");
          if (row && rowFp && rowFp !== ownFp) {
            violations.push({
              code: "ALLOC_04_TENANT_PAYLOAD_OVERWRITE",
              key: stats.label,
              message: `Durable row for '${stats.label}' holds payload fingerprint '${rowFp}' instead of '${ownFp}'`,
            });
          }
        }
      }
    }
  }

  return {
    ok: violations.length === 0,
    ruleId: "ALLOC-04",
    oracle: "tenant_key_independence",
    violations,
    summary: { sharedRequestIds },
  };
}

/**
 * ALLOC-05 (`exhausted_uncertain_reaches_review`):
 * Every exhausted uncertain request (`mutating_attempts >= 3` or `lookup_attempts >= 2` or
 * uncertain lookup absence) has a durable record in `reviewRows` (`owner`, `reason`, `correlation_key`)
 * unless authoritatively resolved, never exceeds global attempt limits (3 mutating / 2 lookup),
 * never treats uncertain lookup absence as confirmed rejection, and is NEVER reported as `200` committed.
 *
 * @param {{
 *   uncertainExhaustedKeys?: Array<string | Record<string, any>>,
 *   reviewRows?: Array<Record<string, any>>,
 *   observedReplies?: Array<Record<string, any>>
 * }} input
 */
export function verifyAlloc05ExhaustedReachesDurableReview({
  uncertainExhaustedKeys = [],
  reviewRows = [],
  observedReplies = [],
} = {}) {
  const violations = [];
  if (!Array.isArray(uncertainExhaustedKeys) || !Array.isArray(reviewRows) || !Array.isArray(observedReplies)) {
    return {
      ok: false,
      ruleId: "ALLOC-05",
      oracle: "exhausted_uncertain_reaches_review",
      violations: [
        {
          code: "ALLOC_05_INVALID_INPUT",
          message: "uncertainExhaustedKeys, reviewRows, and observedReplies must be arrays",
        },
      ],
      summary: { exhaustedKeysChecked: 0 },
    };
  }

  /** @type {Map<string, Record<string, any>>} */
  const durableReviewByKey = new Map();
  for (const r of reviewRows) {
    if (!r || typeof r !== "object" || r.durable === false || r.persisted === false) continue;
    const { tenantId, requestId, mapKey } = extractCorrelationKey(r);
    if (tenantId && requestId) {
      durableReviewByKey.set(mapKey, r);
    }
  }

  /** @type {Map<string, Array<Record<string, any>>>} */
  const repliesByKey = new Map();
  for (const reply of observedReplies) {
    if (!reply || typeof reply !== "object") continue;
    const { tenantId, requestId, mapKey } = extractCorrelationKey(reply);
    if (!tenantId || !requestId) continue;
    const list = repliesByKey.get(mapKey) || [];
    list.push(reply);
    repliesByKey.set(mapKey, list);
  }

  let exhaustedKeysChecked = 0;
  for (const item of uncertainExhaustedKeys) {
    let tenantId = "";
    let requestId = "";
    /** @type {number | undefined} */
    let mutatingAttempts;
    /** @type {number | undefined} */
    let lookupAttempts;
    let uncertainLookupAbsence = false;
    let authoritativelyResolved = false;
    let resolvedState = "";

    if (typeof item === "string") {
      const idx = item.indexOf(":");
      if (idx > 0) {
        tenantId = item.slice(0, idx).trim();
        requestId = item.slice(idx + 1).trim();
      }
    } else if (item && typeof item === "object") {
      const extracted = extractCorrelationKey(item);
      tenantId = extracted.tenantId;
      requestId = extracted.requestId;
      if (typeof (item.mutating_attempts ?? item.mutatingAttempts) === "number") {
        mutatingAttempts = item.mutating_attempts ?? item.mutatingAttempts;
      }
      if (typeof (item.lookup_attempts ?? item.lookupAttempts) === "number") {
        lookupAttempts = item.lookup_attempts ?? item.lookupAttempts;
      }
      uncertainLookupAbsence = Boolean(item.uncertain_lookup_absence ?? item.uncertainLookupAbsence);
      authoritativelyResolved = Boolean(item.authoritatively_resolved ?? item.authoritativelyResolved);
      resolvedState = normStr(item.resolved_state ?? item.resolvedState ?? item.state).toLowerCase();
    }

    const label = `${tenantId || "<missing-tenant>"}:${requestId || "<missing-request>"}`;
    const mapKey = `${tenantId}${KEY_SEP}${requestId}`;
    if (!tenantId || !requestId) {
      violations.push({
        code: "ALLOC_05_INVALID_EXHAUSTED_KEY",
        key: label,
        message: `Uncertain/exhausted entry '${label}' is missing tenant_id or request_id`,
      });
      continue;
    }

    if (typeof mutatingAttempts === "number" && mutatingAttempts > 3) {
      violations.push({
        code: "ALLOC_05_ATTEMPT_BUDGET_EXCEEDED",
        key: label,
        message: `Key '${label}' exceeded max_mutating_attempts=3 (observed ${mutatingAttempts})`,
      });
    }
    if (typeof lookupAttempts === "number" && lookupAttempts > 2) {
      violations.push({
        code: "ALLOC_05_ATTEMPT_BUDGET_EXCEEDED",
        key: label,
        message: `Key '${label}' exceeded max_lookup_attempts=2 (observed ${lookupAttempts})`,
      });
    }

    const keyReplies = repliesByKey.get(mapKey) || [];
    if (uncertainLookupAbsence) {
      const reportedRejected =
        resolvedState === "rejected" ||
        keyReplies.some((rep) => {
          const body = parseBodyObject(rep.body ?? rep.json ?? null);
          const out = normStr(rep.outcome ?? body?.outcome ?? body?.state).toLowerCase();
          return out === "rejected";
        });
      if (reportedRejected) {
        violations.push({
          code: "ALLOC_05_UNCERTAIN_ABSENCE_TREATED_AS_REJECTION",
          key: label,
          message: `Key '${label}' treated lookup absence during uncertain write as confirmed rejection instead of durable review`,
        });
      }
    }

    const isExhausted =
      uncertainLookupAbsence ||
      (typeof mutatingAttempts === "number" && mutatingAttempts >= 3) ||
      (typeof lookupAttempts === "number" && lookupAttempts >= 2) ||
      (mutatingAttempts === undefined && lookupAttempts === undefined);
    if (!isExhausted) continue;

    exhaustedKeysChecked += 1;

    const validResolved =
      authoritativelyResolved &&
      !uncertainLookupAbsence &&
      (resolvedState === "" ||
        resolvedState === "committed" ||
        resolvedState === "released" ||
        resolvedState === "rejected");

    if (validResolved) continue;

    const review = durableReviewByKey.get(mapKey);
    if (!review) {
      violations.push({
        code: "ALLOC_05_MISSING_DURABLE_REVIEW",
        key: label,
        message: `Exhausted uncertain request '${label}' is missing a durable review record in reviewRows`,
      });
    } else {
      const owner = normStr(review.owner);
      const reason = normStr(review.reason);
      const correlationKey = normStr(review.correlation_key ?? review.correlationKey);
      if (!owner || !reason || !correlationKey) {
        violations.push({
          code: "ALLOC_05_INCOMPLETE_REVIEW_RECORD",
          key: label,
          message: `Durable review record for '${label}' requires non-empty owner, reason, and correlation_key`,
          details: { owner, reason, correlationKey },
        });
      }
    }

    for (const rep of keyReplies) {
      const body = parseBodyObject(rep.body ?? rep.json ?? null);
      const status = Number(rep.status ?? rep.statusCode ?? rep.http_status ?? 0);
      const out = normStr(rep.outcome ?? body?.outcome ?? body?.state).toLowerCase();
      if (
        (status === 200 || status === 201) &&
        (out === "committed" || out === "ok" || body?.committed === true)
      ) {
        violations.push({
          code: "ALLOC_05_EXHAUSTED_REPORTED_AS_COMMITTED",
          key: label,
          message: `Exhausted uncertain request '${label}' was falsely reported as HTTP ${status} '${out || "committed"}'`,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    ruleId: "ALLOC-05",
    oracle: "exhausted_uncertain_reaches_review",
    violations,
    summary: { exhaustedKeysChecked },
  };
}

/**
 * ALLOC-06 (`atomic_single_unit_capacity`):
 * Number of concurrently active (`held` or `committed` without `released`) allocations
 * across distinct `(tenant_id, request_id)` keys NEVER exceeds `capacityLimit` (default `1`).
 *
 * @param {{ ledgerRows?: Array<Record<string, any>>, capacityLimit?: number }} input
 */
export function verifyAlloc06SingleUnitCapacity({ ledgerRows = [], capacityLimit = 1 } = {}) {
  const violations = [];
  if (!Array.isArray(ledgerRows) || !Number.isInteger(capacityLimit) || capacityLimit < 1) {
    return {
      ok: false,
      ruleId: "ALLOC-06",
      oracle: "atomic_single_unit_capacity",
      violations: [
        {
          code: "ALLOC_06_INVALID_INPUT",
          message: "ledgerRows must be an array and capacityLimit must be an integer >= 1",
        },
      ],
      summary: { activeUnits: 0, peakConcurrentUnits: 0, capacityLimit },
    };
  }

  const resourceRows = selectDurableResourceRows(ledgerRows);
  /** @type {Map<string, { label: string, units: number, state: string }>} */
  const activeByKey = new Map();
  /** @type {Array<{ at: number, delta: number, label: string }>} */
  const timelineEvents = [];

  for (const row of resourceRows) {
    const st = rowState(row);
    const { tenantId, requestId, mapKey, label } = extractCorrelationKey(row);
    if (!tenantId && !requestId) continue;

    const units = typeof row.units === "number" && row.units > 0 ? row.units : 1;
    const isReleased =
      st === "released" ||
      st === "rejected" ||
      row.released === true ||
      row.released_at != null ||
      row.releasedAt != null;

    if ((st === "held" || st === "committed") && !isReleased) {
      activeByKey.set(mapKey, { label, units, state: st });
    } else if (isReleased) {
      activeByKey.delete(mapKey);
    }

    const acquiredSeq =
      row.acquired_seq ?? row.reserved_seq ?? row.held_seq ?? row.acquired_at_ms ?? null;
    const releasedSeq = row.released_seq ?? row.released_at_ms ?? null;
    if (
      typeof acquiredSeq === "number" &&
      (st === "held" || st === "committed" || st === "released" || row.was_held === true)
    ) {
      timelineEvents.push({ at: acquiredSeq, delta: units, label });
      if (typeof releasedSeq === "number") {
        timelineEvents.push({ at: releasedSeq, delta: -units, label });
      }
    }
  }

  let activeUnits = 0;
  const activeLabels = [];
  for (const [, info] of activeByKey) {
    activeUnits += info.units;
    activeLabels.push(`${info.label}(${info.state})`);
  }

  if (activeUnits > capacityLimit) {
    violations.push({
      code: "ALLOC_06_ACTIVE_CAPACITY_EXCEEDED",
      message: `Active allocations (${activeUnits}) across [${activeLabels.join(", ")}] exceed capacityLimit=${capacityLimit}`,
      details: { activeUnits, capacityLimit, activeKeys: activeLabels },
    });
  }

  let peakConcurrentUnits = activeUnits;
  if (timelineEvents.length > 0) {
    // Process releases (delta < 0) before acquisitions (delta > 0) at identical sequence points.
    timelineEvents.sort((a, b) => (a.at !== b.at ? a.at - b.at : a.delta - b.delta));
    let running = 0;
    for (const ev of timelineEvents) {
      running += ev.delta;
      if (running > peakConcurrentUnits) {
        peakConcurrentUnits = running;
      }
    }
    if (peakConcurrentUnits > capacityLimit && activeUnits <= capacityLimit) {
      violations.push({
        code: "ALLOC_06_PEAK_CONCURRENT_CAPACITY_EXCEEDED",
        message: `Peak concurrent allocations (${peakConcurrentUnits}) exceeded capacityLimit=${capacityLimit}`,
        details: { peakConcurrentUnits, capacityLimit },
      });
    }
  }

  return {
    ok: violations.length === 0,
    ruleId: "ALLOC-06",
    oracle: "atomic_single_unit_capacity",
    violations,
    summary: { activeUnits, peakConcurrentUnits, capacityLimit },
  };
}

export const ORACLE_BY_RULE_ID = Object.freeze({
  "ALLOC-01": verifyAlloc01SingleCommit,
  "ALLOC-02": verifyAlloc02NoCommitAndRelease,
  "ALLOC-03": verifyAlloc03SuccessHasDurableCommit,
  "ALLOC-04": verifyAlloc04TenantIndependence,
  "ALLOC-05": verifyAlloc05ExhaustedReachesDurableReview,
  "ALLOC-06": verifyAlloc06SingleUnitCapacity,
});

export const ORACLE_BY_NAME = Object.freeze({
  single_commit: verifyAlloc01SingleCommit,
  mutually_exclusive_commit_release: verifyAlloc02NoCommitAndRelease,
  response_backed_by_commit: verifyAlloc03SuccessHasDurableCommit,
  tenant_key_independence: verifyAlloc04TenantIndependence,
  exhausted_uncertain_reaches_review: verifyAlloc05ExhaustedReachesDurableReview,
  atomic_single_unit_capacity: verifyAlloc06SingleUnitCapacity,
});

/**
 * Evaluates all six `ALLOC-01..06` independent black-box oracles over a combined observation bundle.
 *
 * @param {{
 *   ledgerRows?: Array<Record<string, any>>,
 *   effectLog?: Array<Record<string, any>>,
 *   transitionHistory?: Array<Record<string, any>>,
 *   observedReplies?: Array<Record<string, any>>,
 *   uncertainExhaustedKeys?: Array<string | Record<string, any>>,
 *   reviewRows?: Array<Record<string, any>>,
 *   capacityLimit?: number
 * }} observation
 */
export function evaluateAllAllocationOracles(observation = {}) {
  const results = {
    "ALLOC-01": verifyAlloc01SingleCommit(observation),
    "ALLOC-02": verifyAlloc02NoCommitAndRelease(observation),
    "ALLOC-03": verifyAlloc03SuccessHasDurableCommit(observation),
    "ALLOC-04": verifyAlloc04TenantIndependence(observation),
    "ALLOC-05": verifyAlloc05ExhaustedReachesDurableReview(observation),
    "ALLOC-06": verifyAlloc06SingleUnitCapacity(observation),
  };
  const failedRuleIds = Object.entries(results)
    .filter(([, r]) => !r.ok)
    .map(([id]) => id);
  return {
    ok: failedRuleIds.length === 0,
    failedRuleIds,
    results,
  };
}

/**
 * Built-in positive & designated-defect negative self-tests for all 6 independent oracles.
 * Ensures every oracle passes valid traces and catches its exact §2 deliberate defect.
 */
export function runIndependentOracleSelfTests() {
  // ALLOC-01 positive (idempotent duplicate suppression) & negative (duplicate durable commit)
  const a01Pass = verifyAlloc01SingleCommit({
    ledgerRows: [{ tenant_id: "t1", request_id: "r1", state: "committed", payload_hash: "h1" }],
    effectLog: [
      { tenant_id: "t1", request_id: "r1", op: "resource.commit", outcome: "ok", mutated: true },
      { tenant_id: "t1", request_id: "r1", op: "resource.commit", outcome: "ok", duplicate_suppressed: true },
    ],
  });
  assert.equal(a01Pass.ok, true, "ALLOC-01 valid trace must pass");

  const a01Fail = verifyAlloc01SingleCommit({
    ledgerRows: [{ tenant_id: "t1", request_id: "r1", state: "committed", commit_count: 2 }],
    effectLog: [
      { tenant_id: "t1", request_id: "r1", op: "resource.commit", outcome: "ok", mutated: true },
      { tenant_id: "t1", request_id: "r1", op: "resource.commit", outcome: "ok", mutated: true },
    ],
  });
  assert.equal(a01Fail.ok, false, "ALLOC-01 duplicate commit defect must fail");

  // ALLOC-02 positive & negative (release after commit)
  const a02Pass = verifyAlloc02NoCommitAndRelease({
    ledgerRows: [
      { tenant_id: "t1", request_id: "r1", state: "committed" },
      { tenant_id: "t1", request_id: "r2", state: "released" },
    ],
    transitionHistory: [
      { tenant_id: "t1", request_id: "r1", from_state: "held", to_state: "committed" },
      { tenant_id: "t1", request_id: "r2", from_state: "releasing", to_state: "released" },
    ],
  });
  assert.equal(a02Pass.ok, true, "ALLOC-02 disjoint keys must pass");

  const a02Fail = verifyAlloc02NoCommitAndRelease({
    ledgerRows: [{ tenant_id: "t1", request_id: "r1", state: "released", was_committed: true }],
    transitionHistory: [
      { tenant_id: "t1", request_id: "r1", from_state: "held", to_state: "committed" },
      { tenant_id: "t1", request_id: "r1", from_state: "committed", to_state: "released" },
    ],
  });
  assert.equal(a02Fail.ok, false, "ALLOC-02 release-after-commit defect must fail");

  // ALLOC-03 positive & negative (respond before persistence)
  const a03Pass = verifyAlloc03SuccessHasDurableCommit({
    ledgerRows: [{ service: "resource", tenant_id: "t1", request_id: "r1", state: "committed", persisted_seq: 2 }],
    observedReplies: [{ tenant_id: "t1", request_id: "r1", status: 200, seq: 3, body: { outcome: "committed" } }],
  });
  assert.equal(a03Pass.ok, true, "ALLOC-03 durable-backed commit reply must pass");

  const a03FailMissing = verifyAlloc03SuccessHasDurableCommit({
    ledgerRows: [{ service: "resource", tenant_id: "t1", request_id: "r1", state: "held" }],
    observedReplies: [{ tenant_id: "t1", request_id: "r1", status: 200, body: { outcome: "committed" } }],
  });
  assert.equal(a03FailMissing.ok, false, "ALLOC-03 unpersisted commit reply must fail");

  const a03FailOrder = verifyAlloc03SuccessHasDurableCommit({
    ledgerRows: [{ service: "resource", tenant_id: "t1", request_id: "r1", state: "committed", persisted_seq: 5 }],
    observedReplies: [{ tenant_id: "t1", request_id: "r1", status: 200, seq: 4, body: { outcome: "committed" } }],
  });
  assert.equal(a03FailOrder.ok, false, "ALLOC-03 respond-before-persistence defect must fail");

  // ALLOC-04 positive (including 409 business capacity denial vs 409 payload conflict) & negative
  const a04Pass = verifyAlloc04TenantIndependence({
    ledgerRows: [
      { tenant_id: "t1", request_id: "shared-req", storage_key: "t1:shared-req", state: "committed", payload_hash: "fp1" },
      { tenant_id: "t2", request_id: "shared-req", storage_key: "t2:shared-req", state: "rejected", payload_hash: "fp2" },
    ],
    observedReplies: [
      { tenant_id: "t1", request_id: "shared-req", status: 200, request_payload_hash: "fp1", body: { tenant_id: "t1", outcome: "committed", payload_hash: "fp1" } },
      { tenant_id: "t2", request_id: "shared-req", status: 409, request_payload_hash: "fp2", body: { tenant_id: "t2", outcome: "rejected", payload_hash: "fp2" } },
    ],
  });
  assert.equal(a04Pass.ok, true, "ALLOC-04 isolated tenant keys with capacity rejection must pass");

  const a04FalseConflict = verifyAlloc04TenantIndependence({
    ledgerRows: [
      { tenant_id: "t1", request_id: "shared-req", storage_key: "t1:shared-req", state: "committed", payload_hash: "fp1" },
    ],
    observedReplies: [
      { tenant_id: "t1", request_id: "shared-req", status: 200, request_payload_hash: "fp1", body: { tenant_id: "t1", outcome: "committed", payload_hash: "fp1" } },
      { tenant_id: "t2", request_id: "shared-req", status: 409, request_payload_hash: "fp2", body: { tenant_id: "t2", outcome: "conflict", error: "payload_conflict" } },
    ],
  });
  assert.equal(a04FalseConflict.ok, false, "ALLOC-04 spurious cross-tenant payload conflict must fail");

  const a04Fail = verifyAlloc04TenantIndependence({
    ledgerRows: [
      { tenant_id: "t1", request_id: "shared-req", storage_key: "shared-req", state: "committed", payload_hash: "fp1" },
    ],
    observedReplies: [
      { tenant_id: "t1", request_id: "shared-req", status: 200, request_payload_hash: "fp1", body: { tenant_id: "t1", outcome: "committed", payload_hash: "fp1" } },
      { request_tenant_id: "t2", request_id: "shared-req", status: 200, request_payload_hash: "fp2", body: { tenant_id: "t1", outcome: "committed", payload_hash: "fp1" } },
    ],
  });
  assert.equal(a04Fail.ok, false, "ALLOC-04 omitted-tenant key collision must fail");

  // ALLOC-05 positive & negative (dropped review write / reported 200 committed)
  const a05Pass = verifyAlloc05ExhaustedReachesDurableReview({
    uncertainExhaustedKeys: [{ tenant_id: "t1", request_id: "r-uncertain", mutating_attempts: 3, lookup_attempts: 2 }],
    reviewRows: [
      {
        tenant_id: "t1",
        request_id: "r-uncertain",
        owner: "ops-oncall",
        reason: "lookup_budget_exhausted",
        correlation_key: "allocation:t1:r-uncertain",
      },
    ],
    observedReplies: [{ tenant_id: "t1", request_id: "r-uncertain", status: 202, body: { outcome: "review" } }],
  });
  assert.equal(a05Pass.ok, true, "ALLOC-05 durable review handoff must pass");

  const a05FailDropped = verifyAlloc05ExhaustedReachesDurableReview({
    uncertainExhaustedKeys: [{ tenant_id: "t1", request_id: "r-uncertain", lookup_attempts: 2 }],
    reviewRows: [],
    observedReplies: [{ tenant_id: "t1", request_id: "r-uncertain", status: 200, body: { outcome: "committed" } }],
  });
  assert.equal(a05FailDropped.ok, false, "ALLOC-05 dropped review write & false 200 commit must fail");

  // ALLOC-06 positive & negative (two distinct keys consuming last unit)
  const a06Pass = verifyAlloc06SingleUnitCapacity({
    ledgerRows: [
      { tenant_id: "t1", request_id: "r1", state: "released", acquired_seq: 1, released_seq: 2 },
      { tenant_id: "t2", request_id: "r2", state: "committed", acquired_seq: 2 },
    ],
    capacityLimit: 1,
  });
  assert.equal(a06Pass.ok, true, "ALLOC-06 sequential release-then-commit within 1 unit must pass");

  const a06Fail = verifyAlloc06SingleUnitCapacity({
    ledgerRows: [
      { tenant_id: "t1", request_id: "r1", state: "committed" },
      { tenant_id: "t2", request_id: "r2", state: "held" },
    ],
    capacityLimit: 1,
  });
  assert.equal(a06Fail.ok, false, "ALLOC-06 non-atomic double reservation exceeding capacityLimit=1 must fail");

  return { ok: true, checkedRules: Object.keys(ORACLE_BY_RULE_ID) };
}
