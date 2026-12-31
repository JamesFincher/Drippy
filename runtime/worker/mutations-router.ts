import {
  authenticateRequest,
  authorizeShardAccess,
  decodeShardFromId,
  DEV_APPROVAL_SECRET,
  encodeMutationId,
  encodeStageId,
  isLocalDevAllowed,
  isValidShardId,
  resolveSecret,
  sha256Hex,
  signCommitToken,
  verifyApprovalTokenDetailed,
  verifyCommitToken,
  type AuthEnv,
  type AuthPrincipal,
} from "./auth";
import { PROTOCOL, assertExhaustive, type MutationAction } from "./blood-abi.generated";
import { CORS_ALLOW_HEADERS, hasUnsafePath, isDryRunMonotonic, isSimulateRequest, parsePosInt } from "./http";
import { getRegisteredShardKernel, type BwShardDO } from "./shard-do";
import type { DeltaOp, ShardKernelHost, ShardRouteCheckInput, ShardRouteCheckOutput } from "./wasm-bridge-core";

export interface MutationEnv extends AuthEnv {
  BW_SHARD: DurableObjectNamespace<BwShardDO>;
  BLOODWORKER_MAX_STAGES?: string | undefined;
  BLOODWORKER_MAX_BUDGET_PRINCIPALS?: string | undefined;
  BLOODWORKER_MAX_IDEMPOTENCY_KEYS?: string | undefined;
  BLOODWORKER_UNDO_WINDOW_MS?: string | undefined;
  BLOODWORKER_OUTBOX_WEBHOOK_URL?: string | undefined;
  BLOODWORKER_OUTBOX_WEBHOOK_SECRET?: string | undefined;
}

export interface PrintedLedgerOpts {
  transferRouteRegex?: string | undefined;
  accountRouteRegex?: string | undefined;
  creditRouteRegex?: string | undefined;
  corsOrigin?: string | undefined;
  routeTier?: "read_only" | "mutating" | "requires_approval" | undefined;
  maxStageTtlMs?: number | undefined;
  reversible?: boolean | undefined;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
};
const IDEMP_KEY_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

function jsonResp(status: number, body: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(body, { status, headers: { ...CORS_HEADERS, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-BloodWorker-Engine": `blood-wasm-${PROTOCOL.BLOOD_VERSION}`, ...extraHeaders } });
}

const regexCache = new Map<string, RegExp>();
function getCachedRegex(pattern: string): RegExp {
  let re = regexCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern);
    if (regexCache.size >= 128) regexCache.clear();
    regexCache.set(pattern, re);
  }
  return re;
}

function enrichTransferResponse(rawBody: string, fromAccount: string, toAccount: string, mode: string): string {
  try {
    const obj = JSON.parse(rawBody) as Record<string, unknown>;
    const patch = obj.patch as Record<string, unknown> | undefined;
    if (mode === "simulate") {
      if (patch && typeof patch.from_balance_cents === "number" && obj.projected_from_balance === undefined) obj.projected_from_balance = patch.from_balance_cents;
      if (patch && typeof patch.to_balance_cents === "number" && obj.projected_to_balance === undefined) obj.projected_to_balance = patch.to_balance_cents;
    } else {
      if (patch && typeof patch.from_balance_cents === "number" && obj.from_balance_cents === undefined) obj.from_balance_cents = patch.from_balance_cents;
      if (patch && typeof patch.to_balance_cents === "number" && obj.to_balance_cents === undefined) obj.to_balance_cents = patch.to_balance_cents;
      if (fromAccount && obj.from_balance_cents === undefined) obj.from_balance_cents = 0;
      if (toAccount && obj.to_balance_cents === undefined) obj.to_balance_cents = 0;
    }
    return JSON.stringify(obj);
  } catch { return rawBody; }
}

const VALID_ACTIONS = new Set<string>(["mutate", "commit", "abort", "undo", "state", "stream", "log", "outbox", "outbox_drain", "account_get", "account_credit"]);
function isMutationAction(a: string): a is MutationAction { return VALID_ACTIONS.has(a); }

function buildRouteCheckInput(request: Request, pathname: string, query: string, auth: AuthPrincipal, rawBody: string, simReq: boolean): ShardRouteCheckInput {
  const stageTtlHdr = request.headers.get("X-BloodWorker-Stage-Ttl-Ms");
  const ifMatchHdr = request.headers.get("If-Match");
  return {
    method: request.method, path: pathname, query, authenticated: auth.authenticated, principal: auth.principal, scope: auth.scope,
    allowed_shards: Array.isArray(auth.shards) ? auth.shards : [], has_allowed_shards: Array.isArray(auth.shards),
    dry_run_header: request.headers.get("X-BloodWorker-Dry-Run") || "", mode_header: simReq ? "simulate" : (request.headers.get("X-BloodWorker-Mode") || ""),
    has_stage_ttl_header: stageTtlHdr !== null, stage_ttl_header: stageTtlHdr ?? "",
    has_if_match: ifMatchHdr !== null, if_match_header: ifMatchHdr ?? "",
    idempotency_key: request.headers.get("Idempotency-Key")?.trim() || "", raw_body: rawBody,
  };
}

const BASE_UNMATCHED: ShardRouteCheckOutput = {
  matched: false, ok: false, status: PROTOCOL.NOT_FOUND, error_body_json: "", action: "", shard_id: "", target_id: "",
  mode: "", stage_ttl_ms: 60_000, route_tier: "read_only", route_id: "", op: null, after_seq: 0, limit: 100, is_transfer_shortcut: false,
};
function errDecision(status: number, code: string, error: string, shardId = ""): ShardRouteCheckOutput {
  return { ...BASE_UNMATCHED, matched: true, ok: false, status, shard_id: shardId, error_body_json: JSON.stringify({ error, code }) };
}

function evaluatePrintedShardRouteFallback(input: ShardRouteCheckInput, opts: PrintedLedgerOpts): ShardRouteCheckOutput {
  const { method, path: pathname, query } = input;
  const mutActMatch = /^\/_mutations\/([^/]+)\/(commit|abort|undo)$/.exec(pathname);
  const scopedMutActMatch = /^\/v1\/(?:tenants|shards)\/([^/]+)\/_mutations\/([^/]+)\/(commit|abort|undo)$/.exec(pathname);
  const creditMatch =
    (opts.creditRouteRegex ? getCachedRegex(opts.creditRouteRegex).exec(pathname) : null) ??
    /^\/v1\/(?:tenants|shards)\/([^/]+)\/accounts\/([^/]+)\/credit$/.exec(pathname);
  const outboxMatch = /^\/v1\/(?:tenants|shards)\/([^/]+)\/_mutations\/outbox(\/drain)?$/.exec(pathname);
  const stateMatch = /^\/v1\/(?:tenants|shards)\/([^/]+)\/state$/.exec(pathname);
  const streamMatch = /^\/v1\/(?:tenants|shards)\/([^/]+)\/stream$/.exec(pathname);
  const logMatch = /^\/v1\/(?:tenants|shards)\/([^/]+)\/_mutations\/log$/.exec(pathname);
  const accountMatch = opts.accountRouteRegex ? getCachedRegex(opts.accountRouteRegex).exec(pathname) : null;
  const transferMatch = opts.transferRouteRegex ? getCachedRegex(opts.transferRouteRegex).exec(pathname) : null;
  if (!mutActMatch && !scopedMutActMatch && !creditMatch && !outboxMatch && !stateMatch && !streamMatch && !logMatch && !accountMatch && !transferMatch) return BASE_UNMATCHED;

  const auth: AuthPrincipal = {
    principal: input.principal, scope: input.scope === "admin" || input.scope === "standard" ? input.scope : "read_only",
    maxBudget: 0, authenticated: input.authenticated, ...(input.has_allowed_shards ? { shards: input.allowed_shards } : {}),
  };
  const checkShard = (sid: string | undefined): ShardRouteCheckOutput | null => {
    if (!sid || !isValidShardId(sid)) return errDecision(PROTOCOL.BAD_REQUEST, "INVALID_SHARD_ID", "Invalid shard identifier");
    const denied = authorizeShardAccess(auth, sid);
    return denied ? errDecision(denied.status, denied.code, denied.error, sid) : null;
  };
  const sp = query ? new URLSearchParams(query) : null;

  if (streamMatch && method === "GET") return checkShard(streamMatch[1]) ?? { ...BASE_UNMATCHED, matched: true, ok: true, status: 200, action: "stream", shard_id: streamMatch[1]!, after_seq: Math.max(0, Number.parseInt(sp?.get("last_event_id") || sp?.get("after_seq") || "0", 10) || 0) };
  if (stateMatch && method === "GET") return checkShard(stateMatch[1]) ?? { ...BASE_UNMATCHED, matched: true, ok: true, status: 200, action: "state", shard_id: stateMatch[1]! };
  if (logMatch && method === "GET") return checkShard(logMatch[1]) ?? { ...BASE_UNMATCHED, matched: true, ok: true, status: 200, action: "log", shard_id: logMatch[1]!, after_seq: Number(sp?.get("after_seq") || 0), limit: Number(sp?.get("limit") || 100) };
  if (outboxMatch) {
    const bad = checkShard(outboxMatch[1]);
    if (bad) return bad;
    if (outboxMatch[2] && method === "POST") return auth.scope === "read_only" ? errDecision(PROTOCOL.FORBIDDEN, PROTOCOL.ERRORS.SCOPE_READ_ONLY, "Scope denied", outboxMatch[1]!) : { ...BASE_UNMATCHED, matched: true, ok: true, status: 200, action: "outbox_drain", shard_id: outboxMatch[1]! };
    if (!outboxMatch[2] && method === "GET") return { ...BASE_UNMATCHED, matched: true, ok: true, status: 200, action: "outbox", shard_id: outboxMatch[1]!, after_seq: Number(sp?.get("after_seq") || 0), limit: Number(sp?.get("limit") || 200) };
  }
  if (creditMatch && method === "POST") {
    const shardId = creditMatch[1]!, acctId = creditMatch[2]!;
    if (!isValidShardId(shardId) || !isValidShardId(acctId)) return errDecision(PROTOCOL.BAD_REQUEST, "INVALID_ID", "Invalid shard or account ID");
    const bad = checkShard(shardId);
    if (bad) return bad;
    if (auth.scope === "read_only") return errDecision(PROTOCOL.FORBIDDEN, PROTOCOL.ERRORS.SCOPE_READ_ONLY, "Standard or Admin scope required", shardId);
    try {
      const v = JSON.parse(input.raw_body) as unknown;
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not object");
      const rec = v as { amount_cents?: unknown; delta?: unknown };
      return { ...BASE_UNMATCHED, matched: true, ok: true, status: 200, action: "account_credit", shard_id: shardId, target_id: acctId, after_seq: Number(rec.amount_cents ?? rec.delta ?? 0) };
    } catch { return errDecision(PROTOCOL.VALIDATION_ERROR, PROTOCOL.ERRORS.JSON_DECODE_ERROR, "Expected valid JSON object body", shardId); }
  }
  if (accountMatch && method === "GET") {
    const shardId = accountMatch[1], acctId = accountMatch[2];
    if (!shardId || !acctId || !isValidShardId(shardId) || !isValidShardId(acctId)) return errDecision(PROTOCOL.BAD_REQUEST, "INVALID_ID", "Invalid shard or account ID");
    return checkShard(shardId) ?? { ...BASE_UNMATCHED, matched: true, ok: true, status: 200, action: "account_get", shard_id: shardId, target_id: acctId };
  }
  if (scopedMutActMatch && method === "POST") {
    const shardId = scopedMutActMatch[1]!, actId = scopedMutActMatch[2]!, act = scopedMutActMatch[3] as "commit" | "abort" | "undo";
    const bad = checkShard(shardId);
    if (bad) return bad;
    const decodedShard = decodeShardFromId(actId, act === "undo" ? "mut" : "stg");
    if (!decodedShard || decodedShard !== shardId) return errDecision(PROTOCOL.NOT_FOUND, "INVALID_MUTATION_ID", "Invalid mutation/stage ID", shardId);
    if (isDryRunMonotonic(query, input.dry_run_header || null)) return errDecision(PROTOCOL.CONFLICT, "DRY_RUN_UNSUPPORTED", `Action '${act}' cannot run with dry_run`, shardId);
    return { ...BASE_UNMATCHED, matched: true, ok: true, status: 200, action: act, shard_id: shardId, target_id: actId };
  }
  if (mutActMatch && method === "POST") {
    const actId = mutActMatch[1]!, act = mutActMatch[2] as "commit" | "abort" | "undo";
    const shardId = decodeShardFromId(actId, act === "undo" ? "mut" : "stg");
    if (!shardId) return errDecision(PROTOCOL.NOT_FOUND, "INVALID_MUTATION_ID", "Invalid mutation/stage ID");
    const bad = checkShard(shardId);
    if (bad) return bad;
    if (isDryRunMonotonic(query, input.dry_run_header || null)) return errDecision(PROTOCOL.CONFLICT, "DRY_RUN_UNSUPPORTED", `Action '${act}' cannot run with dry_run`, shardId);
    return { ...BASE_UNMATCHED, matched: true, ok: true, status: 200, action: act, shard_id: shardId, target_id: actId };
  }
  if (transferMatch && method === "POST") {
    const shardId = transferMatch[1];
    const bad = checkShard(shardId);
    if (bad) return bad;
    let bodyObj: Record<string, unknown> = {};
    try { bodyObj = JSON.parse(input.raw_body || "{}") as Record<string, unknown>; } catch { return errDecision(PROTOCOL.VALIDATION_ERROR, PROTOCOL.ERRORS.JSON_DECODE_ERROR, "Invalid JSON", shardId!); }
    const mRaw = isDryRunMonotonic(query, input.dry_run_header || null) ? "simulate" : (input.mode_header || sp?.get("mode") || (typeof bodyObj.mode === "string" ? bodyObj.mode : "commit")).trim();
    if (mRaw !== "simulate" && mRaw !== "stage" && mRaw !== "commit") return errDecision(PROTOCOL.VALIDATION_ERROR, "INVALID_MUTATION_MODE", "Invalid mode", shardId!);
    const ttlRaw = input.has_stage_ttl_header ? input.stage_ttl_header : (sp?.get("stage_ttl_ms") ?? null);
    const maxAllowedTtl = opts.maxStageTtlMs && opts.maxStageTtlMs >= 1_000 ? opts.maxStageTtlMs : 300_000;
    let stageTtlMs = Math.min(60_000, maxAllowedTtl);
    if (ttlRaw !== null) {
      if (!/^-?\d+$/.test(ttlRaw.trim())) return errDecision(PROTOCOL.VALIDATION_ERROR, "INVALID_STAGE_TTL", "stage_ttl_ms must be a base-10 integer", shardId!);
      stageTtlMs = Number.parseInt(ttlRaw.trim(), 10);
      if (stageTtlMs < 1_000 || stageTtlMs > maxAllowedTtl) return errDecision(PROTOCOL.VALIDATION_ERROR, "INVALID_STAGE_TTL", `stage_ttl_ms must be between 1000 and ${maxAllowedTtl}`, shardId!);
    }
    if (input.idempotency_key && !IDEMP_KEY_RE.test(input.idempotency_key)) return errDecision(PROTOCOL.BAD_REQUEST, "INVALID_IDEMPOTENCY_KEY", "Invalid Idempotency-Key", shardId!);
    const op: DeltaOp = {
      kind: "transfer", account_id: "", from_account: String(bodyObj.from_account || ""), to_account: String(bodyObj.to_account || ""),
      entity_id: "", delta: Number(bodyObj.amount_cents || 0), min_value: 0, member: "", title: "", status: "",
      memo: String(bodyObj.memo || ""), expected_version: null, prev_title: "", prev_status: "", prev_count: 0, prev_tags: [], existed: false,
    };
    return { ...BASE_UNMATCHED, matched: true, ok: true, status: 200, action: "mutate", shard_id: shardId!, mode: mRaw, stage_ttl_ms: stageTtlMs, route_tier: opts.routeTier || "requires_approval", route_id: "transfer", op, is_transfer_shortcut: true };
  }
  return BASE_UNMATCHED;
}

async function dispatchShardDecision(opts: {
  request: Request; env: MutationEnv; pathname: string; auth: AuthPrincipal;
  rawBody: string; idemKey: string; decision: ShardRouteCheckOutput; isPrinted: boolean; reversible?: boolean | undefined; simReq: boolean;
}): Promise<Response> {
  const { request, env, pathname, auth, rawBody, idemKey, decision, isPrinted, reversible, simReq } = opts;
  const shardId = decision.shard_id;
  const shardHdr: Record<string, string> = shardId ? { "X-BloodWorker-Shard": shardId } : {};
  if (shardId && (decision.ok || (decision.status !== PROTOCOL.BAD_REQUEST && decision.status !== PROTOCOL.METHOD_NOT_ALLOWED))) {
    const denied = authorizeShardAccess(auth, shardId);
    if (denied) {
      return jsonResp(denied.status, JSON.stringify({ error: denied.error, code: denied.code }), shardHdr);
    }
  }
  if (!decision.ok) {
    return jsonResp(decision.status, decision.error_body_json, {
      ...shardHdr,
      ...(simReq && decision.status === PROTOCOL.CONFLICT ? { "X-BloodWorker-Simulated": "true" } : {}),
    });
  }
  if (!shardId) {
    return jsonResp(PROTOCOL.BAD_REQUEST, JSON.stringify({ error: "Invalid shard identifier", code: "INVALID_SHARD_ID" }));
  }
  if (!isMutationAction(decision.action)) return jsonResp(PROTOCOL.NOT_FOUND, JSON.stringify({ error: "Unknown shard action", code: PROTOCOL.ERRORS.ROUTE_NOT_FOUND }), shardHdr);

  const action: MutationAction = decision.action;
  if (
    simReq &&
    (action === "commit" ||
      action === "abort" ||
      action === "undo" ||
      action === "account_credit" ||
      action === "outbox_drain")
  ) {
    return jsonResp(
      PROTOCOL.CONFLICT,
      JSON.stringify({ error: "Endpoint does not support ?simulate=true", code: "SIMULATE_UNSUPPORTED" }),
      { ...shardHdr, "X-BloodWorker-Simulated": "true" }
    );
  }

  const stub = env.BW_SHARD.get(env.BW_SHARD.idFromName(`shard:${shardId}`));
  const outboxKey = isPrinted ? "shard" : "shard_id";

  switch (action) {
    case "state": return jsonResp(PROTOCOL.OK, JSON.stringify(await stub.getState(shardId)), { "X-BloodWorker-Shard": shardId });
    case "log": return jsonResp(PROTOCOL.OK, JSON.stringify({ shard_id: shardId, entries: await stub.getMutationLog(decision.after_seq, decision.limit) }), { "X-BloodWorker-Shard": shardId });
    case "outbox": return jsonResp(PROTOCOL.OK, JSON.stringify({ [outboxKey]: shardId, ...(await stub.getOutbox(decision.after_seq, decision.limit)) }), { "X-BloodWorker-Shard": shardId });
    case "outbox_drain": return jsonResp(PROTOCOL.OK, JSON.stringify({ [outboxKey]: shardId, ...(await stub.drainOutbox()) }), { "X-BloodWorker-Shard": shardId });
    case "stream": {
      const lastHdr = request.headers.get("Last-Event-ID");
      const afterSeq = lastHdr ? Math.max(0, Number.parseInt(lastHdr, 10) || 0) : decision.after_seq;
      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
        const doUrl = new URL("https://bloodworker-shard.internal/ws");
        doUrl.searchParams.set("shard_id", shardId);
        doUrl.searchParams.set("last_event_id", lastHdr || String(afterSeq));
        return stub.fetch(new Request(doUrl.toString(), { headers: request.headers }));
      }
      return new Response(await stub.readStreamSse(afterSeq), { status: PROTOCOL.OK, headers: { ...CORS_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-BloodWorker-Shard": shardId } });
    }
    case "account_get": return jsonResp(PROTOCOL.OK, JSON.stringify(await stub.getAccount(shardId, decision.target_id)), { "X-BloodWorker-Shard": shardId });
    case "account_credit": {
      const creditCents = decision.op ? decision.op.delta : decision.after_seq;
      const res = await stub.creditAccount(shardId, decision.target_id, creditCents);
      return jsonResp(res.status, JSON.stringify(res), { "X-BloodWorker-Shard": shardId });
    }
    case "commit":
    case "abort":
    case "undo": {
      const payloadHash = await sha256Hex(rawBody);
      const approvalHeader = request.headers.get("X-Approval-Token");
      const av = auth.scope === "admin" && approvalHeader ? await verifyApprovalTokenDetailed(request, env, approvalHeader, auth.principal, request.method, pathname, payloadHash) : { valid: false };
      let parsedBody: Record<string, unknown> = {};
      if (rawBody.trim()) {
        try {
          const v = JSON.parse(rawBody) as unknown;
          if (v && typeof v === "object" && !Array.isArray(v)) parsedBody = v as Record<string, unknown>;
        } catch { /* optional JSON */ }
      }
      const commitToken = request.headers.get("X-Commit-Token") || (typeof parsedBody.commit_token === "string" ? parsedBody.commit_token : null);
      const id = decision.target_id;

      if (action === "commit") {
        const info = await stub.lookupStage(id);
        if (!info.found) return jsonResp(PROTOCOL.NOT_FOUND, JSON.stringify({ error: `Stage '${id}' not found`, code: "STAGE_NOT_FOUND" }), { "X-BloodWorker-Shard": shardId });
        if (info.expired) return jsonResp(PROTOCOL.GONE, JSON.stringify({ error: `Stage lease '${id}' expired`, code: "STAGE_LEASE_EXPIRED" }), { "X-BloodWorker-Shard": shardId });
        if (info.principal !== auth.principal) return jsonResp(PROTOCOL.FORBIDDEN, JSON.stringify({ error: "Stage commit principal mismatch", code: "STAGE_PRINCIPAL_MISMATCH" }), { "X-BloodWorker-Shard": shardId });
        if (!(await verifyCommitToken(request, env, commitToken, auth.principal, shardId, id, info.diff_sha256 ?? "", info.expires_at ?? 0))) {
          return jsonResp(PROTOCOL.FORBIDDEN, JSON.stringify({ error: "Invalid or missing X-Commit-Token", code: "INVALID_COMMIT_TOKEN" }), { "X-BloodWorker-Shard": shardId });
        }
        const reply = await stub.commitStage({
          shardId, stageId: id, mutationId: encodeMutationId(shardId, Date.now()), principal: auth.principal, scope: auth.scope,
          approvalVerified: av.valid, approvalNonce: av.nonce, approvalExpMs: av.expiresAtMs, expectedDiffSha256: info.diff_sha256 ?? "",
          undoWindowMs: parsePosInt(env.BLOODWORKER_UNDO_WINDOW_MS, 3_600_000), maxBudget: auth.maxBudget,
          windowMs: parsePosInt(env.BLOODWORKER_BUDGET_WINDOW_MS, 60_000), maxBudgetPrincipals: parsePosInt(env.BLOODWORKER_MAX_BUDGET_PRINCIPALS, 4096),
        });
        const body = isPrinted && reply.status === 200 ? enrichTransferResponse(reply.body, "", "", "commit") : reply.body;
        return jsonResp(reply.status, body, { "X-BloodWorker-Shard": shardId, "X-BloodWorker-Budget-Remaining": String(reply.budgetRemaining), ...(reply.retryAfter ? { "Retry-After": reply.retryAfter } : {}) });
      }

      if (action === "abort") {
        const info = await stub.lookupStage(id);
        if (!info.found) return jsonResp(PROTOCOL.NOT_FOUND, JSON.stringify({ error: `Stage '${id}' not found`, code: "STAGE_NOT_FOUND" }), { "X-BloodWorker-Shard": shardId });
        if (info.expired) return jsonResp(PROTOCOL.GONE, JSON.stringify({ error: `Stage lease '${id}' expired`, code: "STAGE_LEASE_EXPIRED" }), { "X-BloodWorker-Shard": shardId });
        const tokenOk = info.principal === auth.principal && (await verifyCommitToken(request, env, commitToken, auth.principal, shardId, id, info.diff_sha256 ?? "", info.expires_at ?? 0));
        const reply = await stub.abortStage(id, auth.principal, auth.scope, tokenOk);
        return jsonResp(reply.status, reply.body, { "X-BloodWorker-Shard": shardId });
      }

      const reply = await stub.undoMutation({
        shardId, mutationId: id, undoMutationId: encodeMutationId(shardId, Date.now()), principal: auth.principal, scope: auth.scope,
        approvalVerified: av.valid, approvalNonce: av.nonce, approvalExpMs: av.expiresAtMs, maxBudget: auth.maxBudget,
        windowMs: parsePosInt(env.BLOODWORKER_BUDGET_WINDOW_MS, 60_000), maxBudgetPrincipals: parsePosInt(env.BLOODWORKER_MAX_BUDGET_PRINCIPALS, 4096),
      });
      let body = reply.body;
      if (isPrinted && reply.status === 200) {
        try {
          const obj = JSON.parse(reply.body) as Record<string, unknown>;
          const patch = obj.patch as Record<string, unknown> | undefined;
          if (patch && typeof patch.to_balance_cents === "number") obj.from_balance_cents = patch.to_balance_cents;
          if (patch && typeof patch.from_balance_cents === "number") obj.to_balance_cents = patch.from_balance_cents;
          body = JSON.stringify(obj);
        } catch { /* raw body */ }
      }
      return jsonResp(reply.status, body, { "X-BloodWorker-Shard": shardId, "X-BloodWorker-Budget-Remaining": String(reply.budgetRemaining), ...(reply.retryAfter ? { "Retry-After": reply.retryAfter } : {}) });
    }
    case "mutate": {
      const mode = simReq ? "simulate" : (decision.mode as "simulate" | "stage" | "commit");
      const op = decision.op!;
      const payloadHash = await sha256Hex(rawBody);
      const approvalHeader = request.headers.get("X-Approval-Token");
      const av = auth.scope === "admin" && approvalHeader ? await verifyApprovalTokenDetailed(request, env, approvalHeader, auth.principal, request.method, pathname, payloadHash) : { valid: false };
      const canonicalHash = idemKey ? await sha256Hex(JSON.stringify([shardId, decision.is_transfer_shortcut ? "/transfers" : "/mutate", mode, op, rawBody])) : payloadHash;

      if (mode === "stage") {
        const envRec = env as unknown as Record<string, unknown>;
        const secret =
          (await resolveSecret(envRec, "BLOODWORKER_APPROVAL_SECRET")) ||
          (isLocalDevAllowed(request, env) ? DEV_APPROVAL_SECRET : "");
        if (!secret) return jsonResp(PROTOCOL.SERVICE_UNAVAILABLE, JSON.stringify({ error: "BLOODWORKER_APPROVAL_SECRET is required for staged mutations", code: "APPROVAL_SECRET_MISSING" }), { "X-BloodWorker-Shard": shardId });
      }

      const stageId = mode === "stage" ? encodeStageId(shardId) : undefined;
      const mutationId = mode === "commit" ? encodeMutationId(shardId, Date.now()) : undefined;
      const reply = await stub.mutate({
        shardId, mode, principal: auth.principal, scope: auth.scope, approvalVerified: av.valid, approvalNonce: av.nonce, approvalExpMs: av.expiresAtMs,
        routeTier: decision.route_tier, routeId: decision.route_id, op, intentId: stageId || mutationId || encodeMutationId(shardId, Date.now()),
        stageId, mutationId, stageTtlMs: decision.stage_ttl_ms, undoWindowMs: parsePosInt(env.BLOODWORKER_UNDO_WINDOW_MS, 3_600_000),
        ...(reversible !== undefined ? { reversible } : {}), maxBudget: auth.maxBudget,
        windowMs: parsePosInt(env.BLOODWORKER_BUDGET_WINDOW_MS, 60_000), idempTtlMs: parsePosInt(env.BLOODWORKER_IDEMPOTENCY_TTL_MS, 86_400_000),
        idempotencyKey: idemKey, canonicalRequestHash: canonicalHash, maxStages: parsePosInt(env.BLOODWORKER_MAX_STAGES, 256),
        maxBudgetPrincipals: parsePosInt(env.BLOODWORKER_MAX_BUDGET_PRINCIPALS, 4096), maxIdempRows: parsePosInt(env.BLOODWORKER_MAX_IDEMPOTENCY_KEYS, 4096),
      });

      const outHeaders: Record<string, string> = {
        "X-BloodWorker-Shard": shardId,
        "X-BloodWorker-Mode": mode,
        "X-BloodWorker-Principal": auth.principal,
        "X-BloodWorker-Budget-Remaining": String(reply.budgetRemaining),
        ...(simReq ? { "X-BloodWorker-Simulated": "true" } : {}),
      };
      if (reply.idempotencyStatus) {
        outHeaders["X-BloodWorker-Idempotency"] = reply.idempotencyStatus;
        if (reply.idempotencyStatus === "replayed") outHeaders["X-BloodWorker-Idempotency-Replayed"] = "true";
      }
      if (reply.retryAfter) outHeaders["Retry-After"] = reply.retryAfter;

      let outBody = isPrinted && reply.status >= 200 && reply.status < 300 ? enrichTransferResponse(reply.body, op.from_account, op.to_account, mode) : reply.body;
      if (mode === "stage" && reply.status === 202 && reply.stageId && reply.diffSha256 && reply.expiresAt) {
        const commitToken = await signCommitToken(request, env, auth.principal, shardId, reply.stageId, reply.diffSha256, reply.expiresAt);
        return jsonResp(reply.status, JSON.stringify({ ...JSON.parse(outBody), commit_token: commitToken }), outHeaders);
      }
      return jsonResp(reply.status, outBody, outHeaders);
    }
    default:
      return assertExhaustive(action, "MutationAction");
  }
}

function isPrintedShardRoutePath(pathname: string, opts: PrintedLedgerOpts): boolean {
  if (
    /^\/_mutations\/[^/]+\/(?:commit|abort|undo)$/.test(pathname) ||
    /^\/v1\/(?:tenants|shards)\/[^/]+\/_mutations\/[^/]+\/(?:commit|abort|undo)$/.test(pathname) ||
    /^\/v1\/(?:tenants|shards)\/[^/]+\/accounts\/[^/]+\/credit$/.test(pathname) ||
    /^\/v1\/(?:tenants|shards)\/[^/]+\/_mutations\/outbox(?:\/drain)?$/.test(pathname) ||
    /^\/v1\/(?:tenants|shards)\/[^/]+\/(?:state|stream|_mutations\/log)$/.test(pathname)
  ) {
    return true;
  }
  if (opts.creditRouteRegex && getCachedRegex(opts.creditRouteRegex).test(pathname)) return true;
  if (opts.accountRouteRegex && getCachedRegex(opts.accountRouteRegex).test(pathname)) return true;
  if (opts.transferRouteRegex && getCachedRegex(opts.transferRouteRegex).test(pathname)) return true;
  return false;
}

async function handleDevTestHook(request: Request, env: MutationEnv, pathname: string): Promise<Response | null> {
  const testMatch = /^\/v1\/shards\/([a-zA-Z0-9_-]{1,64})\/_test\/(clock|prearm-delay|alarm|seed-v1|poison-wasm)$/.exec(pathname);
  if (!testMatch) return null;
  if (!isLocalDevAllowed(request, env)) {
    return jsonResp(PROTOCOL.NOT_FOUND, JSON.stringify({ error: "Route not found", code: PROTOCOL.ERRORS.ROUTE_NOT_FOUND }));
  }
  const shardId = testMatch[1]!, hook = testMatch[2]!;
  const stub = env.BW_SHARD.get(env.BW_SHARD.idFromName(`shard:${shardId}`));
  if (hook === "clock" && request.method === "POST") {
    const b = (await request.json().catch(() => ({}))) as { offset_ms?: number };
    return jsonResp(PROTOCOL.OK, JSON.stringify(await stub._testSetClockOffset(Number(b.offset_ms ?? 0))));
  }
  if (hook === "prearm-delay" && request.method === "POST") {
    const b = (await request.json().catch(() => ({}))) as { delay_ms?: number };
    return jsonResp(PROTOCOL.OK, JSON.stringify(await stub._testSetPreArmDelayMs(Number(b.delay_ms ?? 0))));
  }
  if (hook === "alarm" && request.method === "GET") return jsonResp(PROTOCOL.OK, JSON.stringify(await stub._testGetAlarmStatus()));
  if (hook === "alarm" && request.method === "POST") {
    await stub._testRunAlarm();
    return jsonResp(PROTOCOL.OK, JSON.stringify({ ok: true, ...(await stub._testGetAlarmStatus()) }));
  }
  if (hook === "seed-v1" && request.method === "POST") {
    const b = (await request.json().catch(() => ({}))) as { entity_id?: string; title?: string };
    return jsonResp(PROTOCOL.OK, JSON.stringify(await stub._testSeedLegacyV1Entity(shardId, b.entity_id || "legacy_1", b.title || "Legacy v1")));
  }
  if (hook === "poison-wasm" && request.method === "POST") {
    return jsonResp(PROTOCOL.OK, JSON.stringify(await stub._testInduceWasmPoison(shardId)));
  }
  return jsonResp(PROTOCOL.NOT_FOUND, JSON.stringify({ error: "Route not found", code: PROTOCOL.ERRORS.ROUTE_NOT_FOUND }));
}

export async function handleShardMutationRoute(request: Request, env: MutationEnv, pathname: string, query: string, getKernel: () => ShardKernelHost): Promise<Response | null> {
  if (!pathname.startsWith("/v1/shards/") && !pathname.startsWith("/_mutations/")) return null;
  try {
    const testResp = await handleDevTestHook(request, env, pathname);
    if (testResp) return testResp;

    const auth = await authenticateRequest(request, env);
    const rawBody = request.method === "POST" ? await request.clone().text() : "";
    const simReq = !isDryRunMonotonic(query, request.headers.get("X-BloodWorker-Dry-Run")) && isSimulateRequest(query, request.headers.get("X-BloodWorker-Simulate"));
    const input = buildRouteCheckInput(request, pathname, query, auth, rawBody, simReq);
    const decision = getKernel().shardRouteCheck(input);
    if (!decision.matched) return null;
    return dispatchShardDecision({ request, env, pathname, auth, rawBody, idemKey: input.idempotency_key, decision, isPrinted: false, simReq });
  } catch (err) {
    return jsonResp(PROTOCOL.INTERNAL_ERROR, JSON.stringify({ error: "Shard mutation engine error", code: "SHARD_ERROR", ...(isLocalDevAllowed(request, env) ? { detail: err instanceof Error ? err.message : String(err) } : {}) }));
  }
}

export async function handlePrintedLedgerRoute(request: Request, env: MutationEnv, pathname: string, query: string, opts: PrintedLedgerOpts = {}): Promise<Response | null> {
  if (hasUnsafePath(pathname)) return jsonResp(PROTOCOL.BAD_REQUEST, JSON.stringify({ error: "Unsafe path rejected", code: PROTOCOL.ERRORS.INVALID_PATH }));
  const testResp = await handleDevTestHook(request, env, pathname);
  if (testResp) return testResp;
  if (!isPrintedShardRoutePath(pathname, opts)) return null;

  try {
    const auth = await authenticateRequest(request, env);
    const rawBody = request.method === "POST" ? await request.clone().text() : "";
    const simReq = !isDryRunMonotonic(query, request.headers.get("X-BloodWorker-Dry-Run")) && isSimulateRequest(query, request.headers.get("X-BloodWorker-Simulate"));
    const input = buildRouteCheckInput(request, pathname, query, auth, rawBody, simReq);

    const shardKernel = getRegisteredShardKernel();
    let decision: ShardRouteCheckOutput | null = null;
    if (shardKernel?.hasShardRouteCheck()) {
      let checkPath = pathname;
      const customTransfer = opts.transferRouteRegex ? getCachedRegex(opts.transferRouteRegex).exec(pathname) : null;
      const customCredit = opts.creditRouteRegex ? getCachedRegex(opts.creditRouteRegex).exec(pathname) : null;
      const customAccount = opts.accountRouteRegex ? getCachedRegex(opts.accountRouteRegex).exec(pathname) : null;
      if (customTransfer?.[1]) checkPath = `/v1/shards/${customTransfer[1]}/transfers`;
      else if (customCredit?.[1] && customCredit?.[2]) checkPath = `/v1/tenants/${customCredit[1]}/accounts/${customCredit[2]}/credit`;
      else if (customAccount?.[1] && customAccount?.[2]) checkPath = `/v1/tenants/${customAccount[1]}/accounts/${customAccount[2]}`;
      const wasmDecision = shardKernel.shardRouteCheck({ ...input, path: checkPath });
      if (wasmDecision.matched) {
        const maxAllowedTtl = opts.maxStageTtlMs && opts.maxStageTtlMs >= 1_000 ? opts.maxStageTtlMs : 300_000;
        decision = wasmDecision.ok && wasmDecision.action === "mutate" && wasmDecision.stage_ttl_ms > maxAllowedTtl
          ? errDecision(PROTOCOL.VALIDATION_ERROR, "INVALID_STAGE_TTL", `stage_ttl_ms must be between 1000 and ${maxAllowedTtl}`, wasmDecision.shard_id)
          : { ...wasmDecision, ...(wasmDecision.action === "mutate" && opts.routeTier ? { route_tier: opts.routeTier } : {}), ...(wasmDecision.action === "mutate" ? { route_id: "transfer" } : {}) };
      }
    }
    if (!decision) decision = evaluatePrintedShardRouteFallback(input, opts);
    if (!decision.matched) return null;
    if (!env.BW_SHARD) return jsonResp(PROTOCOL.SERVICE_UNAVAILABLE, JSON.stringify({ error: "BW_SHARD Durable Object binding unavailable", code: PROTOCOL.ERRORS.SHARD_UNAVAILABLE }));

    const resp = await dispatchShardDecision({ request, env, pathname, auth, rawBody, idemKey: input.idempotency_key, decision, isPrinted: true, reversible: opts.reversible ?? true, simReq });
    if (resp.status !== 101 && opts.corsOrigin) {
      const h = new Headers(resp.headers);
      h.set("Access-Control-Allow-Origin", opts.corsOrigin);
      return new Response(resp.body, { status: resp.status, headers: h });
    }
    return resp;
  } catch (err) {
    return jsonResp(PROTOCOL.INTERNAL_ERROR, JSON.stringify({ error: "Ledger shard error", code: "SHARD_ERROR", ...(isLocalDevAllowed(request, env) ? { detail: err instanceof Error ? err.message : String(err) } : {}) }));
  }
}
