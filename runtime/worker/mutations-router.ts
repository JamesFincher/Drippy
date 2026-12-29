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
} from "./auth";
import { hasUnsafePath, isDryRunMonotonic, parsePosInt } from "./http";
import type { DrippyShardDO } from "./shard-do";
import type { DeltaOp, DrippyWasmKernel } from "./wasm-bridge-core";

export interface MutationEnv extends AuthEnv {
  DRIPPY_SHARD: DurableObjectNamespace<DrippyShardDO>;
  DRIPPY_MAX_STAGES?: string;
  DRIPPY_MAX_BUDGET_PRINCIPALS?: string;
  DRIPPY_MAX_IDEMPOTENCY_KEYS?: string;
  DRIPPY_UNDO_WINDOW_MS?: string;
  DRIPPY_OUTBOX_WEBHOOK_URL?: string;
  DRIPPY_OUTBOX_WEBHOOK_SECRET?: string;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Token-Budget, X-Agent-Format, X-Drippy-Dry-Run, X-Drippy-Mode, X-Drippy-Stage-Ttl-Ms, X-Commit-Token, If-Match, Idempotency-Key, X-Approval-Token",
};

function jsonResp(status: number, body: string, extraHeaders: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Drippy-Engine": "blood-wasm-0.0.25",
      ...extraHeaders,
    },
  });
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

/**
 * Thin Cloudflare Workers edge shell for Drippy v0.4.0 sharded SQLite DO mutation routes.
 * ALL route matching, principal-to-shard authorization, capability checks, mode/TTL/If-Match/
 * Idempotency-Key validation, and DeltaOp normalization execute inside Blood WASM
 * (`drippy_shard_route_check`). This module handles only HTTP transport, Web Crypto
 * authentication/HMAC/SHA-256, and Durable Object RPC forwarding.
 */
export async function handleShardMutationRoute(
  request: Request,
  env: MutationEnv,
  pathname: string,
  query: string,
  getKernel: () => DrippyWasmKernel
): Promise<Response | null> {
  // Fast zero-overhead bailout for all non-shard routes (/health, /v1/tasks, /openapi.json, etc.)
  if (!pathname.startsWith("/v1/shards/") && !pathname.startsWith("/_mutations/")) {
    return null;
  }

  try {
    // Dev-only controlled-clock / delayed acquirePreArm / legacy v1 seed test hooks
    const testMatch = pathname.match(/^\/v1\/shards\/([a-zA-Z0-9_-]{1,64})\/_test\/(clock|prearm-delay|alarm|seed-v1|poison-wasm)$/);
    if (testMatch) {
      if (!isLocalDevAllowed(request, env)) {
        return jsonResp(404, JSON.stringify({ error: "Route not found", code: "ROUTE_NOT_FOUND" }));
      }
      const shardId = testMatch[1];
      const hook = testMatch[2];
      const stub = env.DRIPPY_SHARD.get(env.DRIPPY_SHARD.idFromName(`shard:${shardId}`));
      if (hook === "clock" && request.method === "POST") {
        const b = (await request.json().catch(() => ({}))) as { offset_ms?: number };
        return jsonResp(200, JSON.stringify(await stub._testSetClockOffset(Number(b.offset_ms ?? 0))));
      }
      if (hook === "prearm-delay" && request.method === "POST") {
        const b = (await request.json().catch(() => ({}))) as { delay_ms?: number };
        return jsonResp(200, JSON.stringify(await stub._testSetPreArmDelayMs(Number(b.delay_ms ?? 0))));
      }
      if (hook === "alarm" && request.method === "GET") {
        return jsonResp(200, JSON.stringify(await stub._testGetAlarmStatus()));
      }
      if (hook === "alarm" && request.method === "POST") {
        await stub._testRunAlarm();
        return jsonResp(200, JSON.stringify({ ok: true, ...(await stub._testGetAlarmStatus()) }));
      }
      if (hook === "seed-v1" && request.method === "POST") {
        const b = (await request.json().catch(() => ({}))) as { entity_id?: string; title?: string };
        return jsonResp(200, JSON.stringify(await stub._testSeedLegacyV1Entity(shardId, b.entity_id || "legacy_1", b.title || "Legacy v1")));
      }
      if (hook === "poison-wasm" && request.method === "POST") {
        return jsonResp(200, JSON.stringify(await stub._testInduceWasmPoison(shardId)));
      }
    }

    const method = request.method;
    const auth = await authenticateRequest(request, env);
    const rawBody = method === "POST" ? await request.text() : "";
    const stageTtlHdr = request.headers.get("X-Drippy-Stage-Ttl-Ms");
    const ifMatchHdr = request.headers.get("If-Match");
    const idemKey = request.headers.get("Idempotency-Key")?.trim() || "";

    const decision = getKernel().shardRouteCheck({
      method,
      path: pathname,
      query,
      authenticated: auth.authenticated,
      principal: auth.principal,
      scope: auth.scope,
      allowed_shards: Array.isArray(auth.shards) ? auth.shards : [],
      has_allowed_shards: Array.isArray(auth.shards),
      dry_run_header: request.headers.get("X-Drippy-Dry-Run") || "",
      mode_header: request.headers.get("X-Drippy-Mode") || "",
      has_stage_ttl_header: stageTtlHdr !== null,
      stage_ttl_header: stageTtlHdr ?? "",
      has_if_match: ifMatchHdr !== null,
      if_match_header: ifMatchHdr ?? "",
      idempotency_key: idemKey,
      raw_body: rawBody,
    });

    if (!decision.matched) {
      return null;
    }

    const shardHdr: Record<string, string> = decision.shard_id ? { "X-Drippy-Shard": decision.shard_id } : {};
    if (!decision.ok) {
      return jsonResp(decision.status, decision.error_body_json, shardHdr);
    }

    const shardId = decision.shard_id;
    const stub = env.DRIPPY_SHARD.get(env.DRIPPY_SHARD.idFromName(`shard:${shardId}`));

    if (decision.action === "state") {
      const state = await stub.getState(shardId);
      return jsonResp(200, JSON.stringify(state), { "X-Drippy-Shard": shardId });
    }

    if (decision.action === "log") {
      const log = await stub.getMutationLog(decision.after_seq, decision.limit);
      return jsonResp(200, JSON.stringify({ shard_id: shardId, entries: log }), { "X-Drippy-Shard": shardId });
    }

    if (decision.action === "outbox") {
      const outbox = await stub.getOutbox(decision.after_seq, decision.limit);
      return jsonResp(200, JSON.stringify({ shard_id: shardId, ...outbox }), { "X-Drippy-Shard": shardId });
    }

    if (decision.action === "stream") {
      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
        const doUrl = new URL("https://drippy-shard.internal/ws");
        doUrl.searchParams.set("shard_id", shardId);
        const lastRaw = request.headers.get("Last-Event-ID") || String(decision.after_seq);
        doUrl.searchParams.set("last_event_id", lastRaw);
        return stub.fetch(new Request(doUrl.toString(), { headers: request.headers }));
      }
      const lastRaw = request.headers.get("Last-Event-ID");
      const afterSeq = lastRaw ? Math.max(0, Number.parseInt(lastRaw, 10) || 0) : decision.after_seq;
      const sse = await stub.readStreamSse(afterSeq);
      return new Response(sse, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Drippy-Shard": shardId,
        },
      });
    }

    if (decision.action === "outbox_drain") {
      const res = await stub.drainOutbox();
      return jsonResp(200, JSON.stringify({ shard_id: shardId, ...res }), { "X-Drippy-Shard": shardId });
    }

    const payloadHash = await sha256Hex(rawBody);
    const approvalHeader = request.headers.get("X-Approval-Token");
    const av =
      auth.scope === "admin" && approvalHeader
        ? await verifyApprovalTokenDetailed(request, env, approvalHeader, auth.principal, method, pathname, payloadHash)
        : { valid: false };
    const approvalVerified = av.valid;

    if (decision.action === "commit" || decision.action === "abort" || decision.action === "undo") {
      let parsedBody: Record<string, unknown> = {};
      if (rawBody.trim()) {
        try {
          const v = JSON.parse(rawBody);
          if (v && typeof v === "object" && !Array.isArray(v)) parsedBody = v as Record<string, unknown>;
        } catch {
          // optional JSON body
        }
      }
      const commitToken =
        request.headers.get("X-Commit-Token") ||
        (typeof parsedBody.commit_token === "string" ? parsedBody.commit_token : null);
      const id = decision.target_id;

      if (decision.action === "commit") {
        const info = await stub.lookupStage(id);
        if (!info.found) {
          return jsonResp(404, JSON.stringify({ error: `Stage '${id}' not found`, code: "STAGE_NOT_FOUND" }), { "X-Drippy-Shard": shardId });
        }
        if (info.expired) {
          return jsonResp(410, JSON.stringify({ error: `Stage lease '${id}' expired`, code: "STAGE_LEASE_EXPIRED" }), { "X-Drippy-Shard": shardId });
        }
        if (info.principal !== auth.principal) {
          return jsonResp(403, JSON.stringify({ error: "Stage commit principal mismatch", code: "STAGE_PRINCIPAL_MISMATCH" }), { "X-Drippy-Shard": shardId });
        }
        const tokenOk = await verifyCommitToken(
          request,
          env,
          commitToken,
          auth.principal,
          shardId,
          id,
          info.diff_sha256!,
          info.expires_at!
        );
        if (!tokenOk) {
          return jsonResp(403, JSON.stringify({ error: "Invalid or missing X-Commit-Token", code: "INVALID_COMMIT_TOKEN" }), { "X-Drippy-Shard": shardId });
        }
        const reply = await stub.commitStage({
          shardId,
          stageId: id,
          mutationId: encodeMutationId(shardId, Date.now()),
          principal: auth.principal,
          scope: auth.scope,
          approvalVerified,
          approvalNonce: av.nonce,
          approvalExpMs: av.expiresAtMs,
          expectedDiffSha256: info.diff_sha256!,
          undoWindowMs: parsePosInt(env.DRIPPY_UNDO_WINDOW_MS, 60 * 60 * 1000),
          maxBudget: auth.maxBudget,
          windowMs: parsePosInt(env.DRIPPY_BUDGET_WINDOW_MS, 60_000),
          maxBudgetPrincipals: parsePosInt(env.DRIPPY_MAX_BUDGET_PRINCIPALS, 4096),
        });
        return jsonResp(reply.status, reply.body, {
          "X-Drippy-Shard": shardId,
          "X-Drippy-Budget-Remaining": String(reply.budgetRemaining),
          ...(reply.retryAfter ? { "Retry-After": reply.retryAfter } : {}),
        });
      }

      if (decision.action === "abort") {
        const info = await stub.lookupStage(id);
        if (!info.found) {
          return jsonResp(404, JSON.stringify({ error: `Stage '${id}' not found`, code: "STAGE_NOT_FOUND" }), { "X-Drippy-Shard": shardId });
        }
        if (info.expired) {
          return jsonResp(410, JSON.stringify({ error: `Stage lease '${id}' expired`, code: "STAGE_LEASE_EXPIRED" }), { "X-Drippy-Shard": shardId });
        }
        const tokenOk =
          info.principal !== auth.principal
            ? false
            : await verifyCommitToken(
                request,
                env,
                commitToken,
                auth.principal,
                shardId,
                id,
                info.diff_sha256!,
                info.expires_at!
              );
        const reply = await stub.abortStage(id, auth.principal, auth.scope, tokenOk);
        return jsonResp(reply.status, reply.body, { "X-Drippy-Shard": shardId });
      }

      // action === "undo"
      const reply = await stub.undoMutation({
        shardId,
        mutationId: id,
        undoMutationId: encodeMutationId(shardId, Date.now()),
        principal: auth.principal,
        scope: auth.scope,
        approvalVerified,
        approvalNonce: av.nonce,
        approvalExpMs: av.expiresAtMs,
        maxBudget: auth.maxBudget,
        windowMs: parsePosInt(env.DRIPPY_BUDGET_WINDOW_MS, 60_000),
        maxBudgetPrincipals: parsePosInt(env.DRIPPY_MAX_BUDGET_PRINCIPALS, 4096),
      });
      return jsonResp(reply.status, reply.body, {
        "X-Drippy-Shard": shardId,
        "X-Drippy-Budget-Remaining": String(reply.budgetRemaining),
        ...(reply.retryAfter ? { "Retry-After": reply.retryAfter } : {}),
      });
    }

    // decision.action === "mutate"
    const mode = decision.mode as "simulate" | "stage" | "commit";
    const op = decision.op!;
    const subPath = decision.is_transfer_shortcut ? "/transfers" : "/mutate";
    const canonicalHash = idemKey
      ? await sha256Hex(JSON.stringify([shardId, subPath, mode, op, rawBody]))
      : payloadHash;

    // Fail closed BEFORE acquiring a stage lease if approval secret is missing (no orphaned lock!)
    if (mode === "stage") {
      const secret =
        (await resolveSecret(env as unknown as Record<string, unknown>, "DRIPPY_APPROVAL_SECRET")) ||
        (isLocalDevAllowed(request, env) ? DEV_APPROVAL_SECRET : "");
      if (!secret) {
        return jsonResp(
          503,
          JSON.stringify({ error: "DRIPPY_APPROVAL_SECRET is required for staged mutations", code: "APPROVAL_SECRET_MISSING" }),
          { "X-Drippy-Shard": shardId }
        );
      }
    }

    const stageId = mode === "stage" ? encodeStageId(shardId) : undefined;
    const mutationId = mode === "commit" ? encodeMutationId(shardId, Date.now()) : undefined;
    const intentId = stageId || mutationId || encodeMutationId(shardId, Date.now());

    const reply = await stub.mutate({
      shardId,
      mode,
      principal: auth.principal,
      scope: auth.scope,
      approvalVerified,
      approvalNonce: av.nonce,
      approvalExpMs: av.expiresAtMs,
      routeTier: decision.route_tier,
      routeId: decision.route_id,
      op,
      intentId,
      stageId,
      mutationId,
      stageTtlMs: decision.stage_ttl_ms,
      undoWindowMs: parsePosInt(env.DRIPPY_UNDO_WINDOW_MS, 60 * 60 * 1000),
      maxBudget: auth.maxBudget,
      windowMs: parsePosInt(env.DRIPPY_BUDGET_WINDOW_MS, 60_000),
      idempTtlMs: parsePosInt(env.DRIPPY_IDEMPOTENCY_TTL_MS, 24 * 60 * 60 * 1000),
      idempotencyKey: idemKey,
      canonicalRequestHash: canonicalHash,
      maxStages: parsePosInt(env.DRIPPY_MAX_STAGES, 256),
      maxBudgetPrincipals: parsePosInt(env.DRIPPY_MAX_BUDGET_PRINCIPALS, 4096),
      maxIdempRows: parsePosInt(env.DRIPPY_MAX_IDEMPOTENCY_KEYS, 4096),
    });

    const outHeaders: Record<string, string> = {
      "X-Drippy-Shard": shardId,
      "X-Drippy-Mode": mode,
      "X-Drippy-Principal": auth.principal,
      "X-Drippy-Budget-Remaining": String(reply.budgetRemaining),
    };
    if (reply.idempotencyStatus) {
      outHeaders["X-Drippy-Idempotency"] = reply.idempotencyStatus;
      if (reply.idempotencyStatus === "replayed") outHeaders["X-Drippy-Idempotency-Replayed"] = "true";
    }
    if (reply.retryAfter) outHeaders["Retry-After"] = reply.retryAfter;

    if (mode === "stage" && reply.status === 202 && reply.stageId && reply.diffSha256 && reply.expiresAt) {
      const commitToken = await signCommitToken(
        request,
        env,
        auth.principal,
        shardId,
        reply.stageId,
        reply.diffSha256,
        reply.expiresAt
      );
      const enriched = { ...JSON.parse(reply.body), commit_token: commitToken };
      return jsonResp(reply.status, JSON.stringify(enriched), outHeaders);
    }

    return jsonResp(reply.status, reply.body, outHeaders);
  } catch (err) {
    const devMode = isLocalDevAllowed(request, env);
    return jsonResp(
      500,
      JSON.stringify({
        error: "Shard mutation engine error",
        code: "SHARD_ERROR",
        ...(devMode ? { detail: err instanceof Error ? err.message : String(err) } : {}),
      })
    );
  }
}

export interface PrintedLedgerOpts {
  transferRouteRegex?: string;
  accountRouteRegex?: string;
  corsOrigin?: string;
  routeTier?: "read_only" | "mutating" | "requires_approval";
  maxStageTtlMs?: number;
  reversible?: boolean;
}

const IDEMP_KEY_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

function enrichTransferResponse(
  rawBody: string,
  fromAccount: string,
  toAccount: string,
  mode: string,
  accounts?: Array<{ id: string; balance_cents: number }>
): string {
  try {
    const obj = JSON.parse(rawBody) as Record<string, unknown>;
    const patch = obj.patch as Record<string, unknown> | undefined;
    if (mode === "simulate") {
      if (patch && typeof patch.from_balance_cents === "number" && obj.projected_from_balance === undefined) {
        obj.projected_from_balance = patch.from_balance_cents;
      }
      if (patch && typeof patch.to_balance_cents === "number" && obj.projected_to_balance === undefined) {
        obj.projected_to_balance = patch.to_balance_cents;
      }
    } else {
      if (patch && typeof patch.from_balance_cents === "number" && obj.from_balance_cents === undefined) {
        obj.from_balance_cents = patch.from_balance_cents;
      }
      if (patch && typeof patch.to_balance_cents === "number" && obj.to_balance_cents === undefined) {
        obj.to_balance_cents = patch.to_balance_cents;
      }
      if (accounts && fromAccount && obj.from_balance_cents === undefined) {
        obj.from_balance_cents = accounts.find((a) => a.id === fromAccount)?.balance_cents ?? 0;
      }
      if (accounts && toAccount && obj.to_balance_cents === undefined) {
        obj.to_balance_cents = accounts.find((a) => a.id === toAccount)?.balance_cents ?? 0;
      }
    }
    return JSON.stringify(obj);
  } catch {
    return rawBody;
  }
}

/**
 * Shared edge router for printed BloodSpec services declaring `@drippy.mutation` / `@drippy.shard`.
 * Delegates all state transitions, stage leases, undo logs, outbox delivery, and reactive streams
 * directly to the SAME `DrippyShardDO` + Blood WASM `do_policy` used by the reference worker.
 */
export async function handlePrintedLedgerRoute(
  request: Request,
  env: MutationEnv,
  pathname: string,
  query: string,
  opts: PrintedLedgerOpts = {}
): Promise<Response | null> {
  const resp = await handlePrintedLedgerRouteInner(request, env, pathname, query, opts);
  if (resp && resp.status !== 101 && opts.corsOrigin) {
    const h = new Headers(resp.headers);
    h.set("Access-Control-Allow-Origin", opts.corsOrigin);
    return new Response(resp.body, { status: resp.status, headers: h });
  }
  return resp;
}

async function handlePrintedLedgerRouteInner(
  request: Request,
  env: MutationEnv,
  pathname: string,
  query: string,
  opts: PrintedLedgerOpts = {}
): Promise<Response | null> {
  if (hasUnsafePath(pathname)) {
    return jsonResp(400, JSON.stringify({ error: "Unsafe path rejected", code: "INVALID_PATH" }));
  }

  const method = request.method;
  const mutActMatch = /^\/_mutations\/([^/]+)\/(commit|abort|undo)$/.exec(pathname);
  const creditMatch = /^\/v1\/tenants\/([^/]+)\/accounts\/([^/]+)\/credit$/.exec(pathname);
  const outboxMatch = /^\/v1\/tenants\/([^/]+)\/_mutations\/outbox(\/drain)?$/.exec(pathname);
  const stateMatch = /^\/v1\/(?:tenants|shards)\/([^/]+)\/state$/.exec(pathname);
  const streamMatch = /^\/v1\/(?:tenants|shards)\/([^/]+)\/stream$/.exec(pathname);
  const logMatch = /^\/v1\/(?:tenants|shards)\/([^/]+)\/_mutations\/log$/.exec(pathname);
  const accountMatch = opts.accountRouteRegex ? getCachedRegex(opts.accountRouteRegex).exec(pathname) : null;
  const transferMatch = opts.transferRouteRegex ? getCachedRegex(opts.transferRouteRegex).exec(pathname) : null;

  if (!mutActMatch && !creditMatch && !outboxMatch && !stateMatch && !streamMatch && !logMatch && !accountMatch && !transferMatch) {
    return null;
  }
  if (!env.DRIPPY_SHARD) {
    return jsonResp(503, JSON.stringify({ error: "DRIPPY_SHARD Durable Object binding unavailable", code: "SHARD_UNAVAILABLE" }));
  }

  try {
    // 1. Reactive WS Hibernation & SSE stream
    if (streamMatch && method === "GET") {
      const shardId = streamMatch[1];
      if (!isValidShardId(shardId)) return jsonResp(400, JSON.stringify({ error: "Invalid shard identifier", code: "INVALID_SHARD_ID" }));
      const auth = await authenticateRequest(request, env);
      const denied = authorizeShardAccess(auth, shardId);
      if (denied) return jsonResp(denied.status, JSON.stringify({ error: denied.error, code: denied.code }));
      const stub = env.DRIPPY_SHARD.get(env.DRIPPY_SHARD.idFromName(`shard:${shardId}`));
      const sp = new URLSearchParams(query);
      const lastRaw = request.headers.get("Last-Event-ID") || sp.get("last_event_id") || sp.get("after_seq") || "0";
      const afterSeq = Math.max(0, Number.parseInt(lastRaw, 10) || 0);
      if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
        const doUrl = new URL("https://drippy-shard.internal/ws");
        doUrl.searchParams.set("shard_id", shardId);
        doUrl.searchParams.set("last_event_id", String(afterSeq));
        return stub.fetch(new Request(doUrl.toString(), { headers: request.headers }));
      }
      const sse = await stub.readStreamSse(afterSeq);
      return new Response(sse, {
        status: 200,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Drippy-Shard": shardId,
        },
      });
    }

    // 2. State / log / outbox inspection & drain
    if (stateMatch && method === "GET") {
      const shardId = stateMatch[1];
      if (!isValidShardId(shardId)) return jsonResp(400, JSON.stringify({ error: "Invalid shard identifier", code: "INVALID_SHARD_ID" }));
      const auth = await authenticateRequest(request, env);
      const denied = authorizeShardAccess(auth, shardId);
      if (denied) return jsonResp(denied.status, JSON.stringify({ error: denied.error, code: denied.code }));
      const stub = env.DRIPPY_SHARD.get(env.DRIPPY_SHARD.idFromName(`shard:${shardId}`));
      return jsonResp(200, JSON.stringify(await stub.getState(shardId)), { "X-Drippy-Shard": shardId });
    }

    if (logMatch && method === "GET") {
      const shardId = logMatch[1];
      if (!isValidShardId(shardId)) return jsonResp(400, JSON.stringify({ error: "Invalid shard identifier", code: "INVALID_SHARD_ID" }));
      const auth = await authenticateRequest(request, env);
      const denied = authorizeShardAccess(auth, shardId);
      if (denied) return jsonResp(denied.status, JSON.stringify({ error: denied.error, code: denied.code }));
      const sp = new URLSearchParams(query);
      const stub = env.DRIPPY_SHARD.get(env.DRIPPY_SHARD.idFromName(`shard:${shardId}`));
      const entries = await stub.getMutationLog(Number(sp.get("after_seq") || 0), Number(sp.get("limit") || 100));
      return jsonResp(200, JSON.stringify({ shard_id: shardId, entries }), { "X-Drippy-Shard": shardId });
    }

    if (outboxMatch) {
      const shardId = outboxMatch[1];
      if (!isValidShardId(shardId)) return jsonResp(400, JSON.stringify({ error: "Invalid shard identifier", code: "INVALID_SHARD_ID" }));
      const auth = await authenticateRequest(request, env);
      const denied = authorizeShardAccess(auth, shardId);
      if (denied) return jsonResp(denied.status, JSON.stringify({ error: denied.error, code: denied.code }));
      const stub = env.DRIPPY_SHARD.get(env.DRIPPY_SHARD.idFromName(`shard:${shardId}`));
      if (outboxMatch[2] && method === "POST") {
        if (auth.scope === "read_only") return jsonResp(403, JSON.stringify({ error: "Scope denied", code: "SCOPE_READ_ONLY" }));
        const res = await stub.drainOutbox();
        return jsonResp(200, JSON.stringify({ shard: shardId, ...res }), { "X-Drippy-Shard": shardId });
      }
      if (!outboxMatch[2] && method === "GET") {
        const sp = new URLSearchParams(query);
        const ob = await stub.getOutbox(Number(sp.get("after_seq") || 0), Number(sp.get("limit") || 200));
        return jsonResp(200, JSON.stringify({ shard: shardId, ...ob }), { "X-Drippy-Shard": shardId });
      }
    }

    // 3. Account credit & read
    if (creditMatch && method === "POST") {
      const shardId = creditMatch[1];
      const acctId = creditMatch[2];
      if (!isValidShardId(shardId) || !isValidShardId(acctId)) {
        return jsonResp(400, JSON.stringify({ error: "Invalid shard or account ID", code: "INVALID_ID" }));
      }
      const auth = await authenticateRequest(request, env);
      const denied = authorizeShardAccess(auth, shardId);
      if (denied) return jsonResp(denied.status, JSON.stringify({ error: denied.error, code: denied.code }));
      if (auth.scope === "read_only") {
        return jsonResp(403, JSON.stringify({ error: "Standard or Admin scope required", code: "SCOPE_READ_ONLY" }));
      }
      let payload: { amount_cents?: number };
      try {
        const v = JSON.parse(await request.text());
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not object");
        payload = v as { amount_cents?: number };
      } catch {
        return jsonResp(422, JSON.stringify({ error: "Expected valid JSON object body", code: "JSON_DECODE_ERROR" }));
      }
      const amt = Number(payload.amount_cents ?? 0);
      const stub = env.DRIPPY_SHARD.get(env.DRIPPY_SHARD.idFromName(`shard:${shardId}`));
      const res = await stub.creditAccount(shardId, acctId, amt);
      return jsonResp(res.status, JSON.stringify(res), { "X-Drippy-Shard": shardId });
    }

    if (accountMatch && method === "GET") {
      const shardId = accountMatch[1];
      const acctId = accountMatch[2];
      if (!isValidShardId(shardId) || !isValidShardId(acctId)) {
        return jsonResp(400, JSON.stringify({ error: "Invalid shard or account ID", code: "INVALID_ID" }));
      }
      const auth = await authenticateRequest(request, env);
      const denied = authorizeShardAccess(auth, shardId);
      if (denied) return jsonResp(denied.status, JSON.stringify({ error: denied.error, code: denied.code }));
      const stub = env.DRIPPY_SHARD.get(env.DRIPPY_SHARD.idFromName(`shard:${shardId}`));
      const acct = await stub.getAccount(shardId, acctId);
      return jsonResp(200, JSON.stringify(acct), { "X-Drippy-Shard": shardId });
    }

    // 4. Commit / Abort / Undo
    if (mutActMatch && method === "POST") {
      const actId = mutActMatch[1];
      const act = mutActMatch[2];
      const shardId = decodeShardFromId(actId, act === "undo" ? "mut" : "stg");
      if (!shardId) {
        return jsonResp(404, JSON.stringify({ error: "Invalid mutation/stage ID", code: "INVALID_MUTATION_ID" }));
      }
      const auth = await authenticateRequest(request, env);
      const denied = authorizeShardAccess(auth, shardId);
      if (denied) return jsonResp(denied.status, JSON.stringify({ error: denied.error, code: denied.code }));
      const rawBody = await request.text();
      const payloadHash = await sha256Hex(rawBody);
      const apTok = request.headers.get("X-Approval-Token");
      const avAct =
        auth.scope === "admin" && apTok
          ? await verifyApprovalTokenDetailed(request, env, apTok, auth.principal, method, pathname, payloadHash)
          : { valid: false };
      const apOk = avAct.valid;
      if (isDryRunMonotonic(query, request.headers.get("X-Drippy-Dry-Run"))) {
        return jsonResp(409, JSON.stringify({ error: `Action '${act}' cannot run with dry_run`, code: "DRY_RUN_UNSUPPORTED" }));
      }
      const stub = env.DRIPPY_SHARD.get(env.DRIPPY_SHARD.idFromName(`shard:${shardId}`));
      const commitToken = request.headers.get("X-Commit-Token");

      if (act === "commit") {
        const info = await stub.lookupStage(actId);
        if (!info.found) return jsonResp(404, JSON.stringify({ error: "Stage not found", code: "STAGE_NOT_FOUND" }), { "X-Drippy-Shard": shardId });
        if (info.expired) return jsonResp(410, JSON.stringify({ error: "Stage expired", code: "STAGE_LEASE_EXPIRED" }), { "X-Drippy-Shard": shardId });
        if (info.principal !== auth.principal) return jsonResp(403, JSON.stringify({ error: "Principal mismatch", code: "STAGE_PRINCIPAL_MISMATCH" }), { "X-Drippy-Shard": shardId });
        const tokOk = await verifyCommitToken(request, env, commitToken, auth.principal, shardId, actId, info.diff_sha256!, info.expires_at!);
        if (!tokOk) return jsonResp(403, JSON.stringify({ error: "Invalid X-Commit-Token", code: "INVALID_COMMIT_TOKEN" }), { "X-Drippy-Shard": shardId });
        const reply = await stub.commitStage({
          shardId,
          stageId: actId,
          mutationId: encodeMutationId(shardId, Date.now()),
          principal: auth.principal,
          scope: auth.scope,
          approvalVerified: apOk,
          approvalNonce: avAct.nonce,
          approvalExpMs: avAct.expiresAtMs,
          expectedDiffSha256: info.diff_sha256!,
          undoWindowMs: parsePosInt(env.DRIPPY_UNDO_WINDOW_MS, 60 * 60 * 1000),
          maxBudget: auth.maxBudget,
          windowMs: parsePosInt(env.DRIPPY_BUDGET_WINDOW_MS, 60_000),
          maxBudgetPrincipals: parsePosInt(env.DRIPPY_MAX_BUDGET_PRINCIPALS, 4096),
        });
        const body = reply.status === 200 ? enrichTransferResponse(reply.body, "", "", "commit") : reply.body;
        return jsonResp(reply.status, body, { "X-Drippy-Shard": shardId });
      }

      if (act === "abort") {
        const info = await stub.lookupStage(actId);
        if (!info.found) return jsonResp(404, JSON.stringify({ error: "Stage not found", code: "STAGE_NOT_FOUND" }), { "X-Drippy-Shard": shardId });
        if (info.expired) return jsonResp(410, JSON.stringify({ error: "Stage expired", code: "STAGE_LEASE_EXPIRED" }), { "X-Drippy-Shard": shardId });
        const tokOk =
          info.principal === auth.principal &&
          (await verifyCommitToken(request, env, commitToken, auth.principal, shardId, actId, info.diff_sha256!, info.expires_at!));
        const reply = await stub.abortStage(actId, auth.principal, auth.scope, tokOk);
        return jsonResp(reply.status, reply.body, { "X-Drippy-Shard": shardId });
      }

      const reply = await stub.undoMutation({
        shardId,
        mutationId: actId,
        undoMutationId: encodeMutationId(shardId, Date.now()),
        principal: auth.principal,
        scope: auth.scope,
        approvalVerified: apOk,
        approvalNonce: avAct.nonce,
        approvalExpMs: avAct.expiresAtMs,
        maxBudget: auth.maxBudget,
        windowMs: parsePosInt(env.DRIPPY_BUDGET_WINDOW_MS, 60_000),
        maxBudgetPrincipals: parsePosInt(env.DRIPPY_MAX_BUDGET_PRINCIPALS, 4096),
      });
      // For undo of a transfer, Blood WASM patch contains from_after / to_after in reversed order;
      // derive caller-facing balances from patch.accounts or reverse patch.
      let body = reply.body;
      if (reply.status === 200) {
        try {
          const obj = JSON.parse(reply.body) as Record<string, unknown>;
          const patch = obj.patch as Record<string, unknown> | undefined;
          // On undo of transfer(from -> to), patch moves funds from `to` back to `from`:
          // patch.from_balance_cents is original `to_balance_cents`, patch.to_balance_cents is original `from_balance_cents`.
          if (patch && typeof patch.to_balance_cents === "number") obj.from_balance_cents = patch.to_balance_cents;
          if (patch && typeof patch.from_balance_cents === "number") obj.to_balance_cents = patch.from_balance_cents;
          body = JSON.stringify(obj);
        } catch {}
      }
      return jsonResp(reply.status, body, { "X-Drippy-Shard": shardId });
    }

    // 5. Transfer mutate (simulate | stage | commit)
    if (transferMatch && method === "POST") {
      const shardId = transferMatch[1];
      if (!isValidShardId(shardId)) return jsonResp(400, JSON.stringify({ error: "Invalid shard identifier", code: "INVALID_SHARD_ID" }));
      const auth = await authenticateRequest(request, env);
      const denied = authorizeShardAccess(auth, shardId);
      if (denied) return jsonResp(denied.status, JSON.stringify({ error: denied.error, code: denied.code }));
      const rawBody = await request.text();
      let bodyObj: Record<string, unknown> = {};
      try {
        bodyObj = JSON.parse(rawBody || "{}");
      } catch {
        return jsonResp(422, JSON.stringify({ error: "Invalid JSON", code: "JSON_DECODE_ERROR" }));
      }
      const sp = query ? new URLSearchParams(query) : null;
      const dryRunFlag = isDryRunMonotonic(query, request.headers.get("X-Drippy-Dry-Run"));
      const mRaw = dryRunFlag
        ? "simulate"
        : (request.headers.get("X-Drippy-Mode") || sp?.get("mode") || (typeof bodyObj.mode === "string" ? bodyObj.mode : "commit")).trim();
      if (mRaw !== "simulate" && mRaw !== "stage" && mRaw !== "commit") {
        return jsonResp(422, JSON.stringify({ error: "Invalid mode", code: "INVALID_MUTATION_MODE" }));
      }
      if (mRaw === "stage") {
        const stgSecret =
          (await resolveSecret(env as unknown as Record<string, unknown>, "DRIPPY_APPROVAL_SECRET")) ||
          (isLocalDevAllowed(request, env) ? DEV_APPROVAL_SECRET : "");
        if (!stgSecret) {
          return jsonResp(503, JSON.stringify({ error: "DRIPPY_APPROVAL_SECRET is required for staged mutations", code: "APPROVAL_SECRET_MISSING" }));
        }
      }
      const ttlRaw = request.headers.get("X-Drippy-Stage-Ttl-Ms") ?? sp?.get("stage_ttl_ms") ?? null;
      const maxAllowedTtl = opts.maxStageTtlMs && opts.maxStageTtlMs >= 1_000 ? opts.maxStageTtlMs : 300_000;
      let stageTtlMs = Math.min(60_000, maxAllowedTtl);
      if (ttlRaw !== null) {
        if (!/^-?\d+$/.test(ttlRaw.trim())) {
          return jsonResp(422, JSON.stringify({ error: "stage_ttl_ms must be a base-10 integer", code: "INVALID_STAGE_TTL" }));
        }
        stageTtlMs = Number.parseInt(ttlRaw.trim(), 10);
        if (stageTtlMs < 1_000 || stageTtlMs > maxAllowedTtl) {
          return jsonResp(
            422,
            JSON.stringify({
              error: `stage_ttl_ms must be between 1000 and ${maxAllowedTtl}`,
              code: "INVALID_STAGE_TTL",
            })
          );
        }
      }
      const idemKey = request.headers.get("Idempotency-Key")?.trim() || "";
      if (idemKey && !IDEMP_KEY_RE.test(idemKey)) {
        return jsonResp(400, JSON.stringify({ error: "Invalid Idempotency-Key", code: "INVALID_IDEMPOTENCY_KEY" }));
      }
      const fromAccount = String(bodyObj.from_account || "");
      const toAccount = String(bodyObj.to_account || "");
      const amountCents = Number(bodyObj.amount_cents || 0);
      const memo = String(bodyObj.memo || "");
      const op: DeltaOp = {
        kind: "transfer",
        account_id: "",
        from_account: fromAccount,
        to_account: toAccount,
        entity_id: "",
        delta: amountCents,
        min_value: 0,
        member: "",
        title: "",
        status: "",
        memo,
        expected_version: null,
        prev_title: "",
        prev_status: "",
        prev_count: 0,
        prev_tags: [],
        existed: false,
      };
      const payloadHash = await sha256Hex(rawBody);
      const canonicalHash = idemKey
        ? await sha256Hex(JSON.stringify([shardId, "/transfers", mRaw, op, rawBody]))
        : payloadHash;
      const apTok = request.headers.get("X-Approval-Token");
      const avTx =
        auth.scope === "admin" && apTok
          ? await verifyApprovalTokenDetailed(request, env, apTok, auth.principal, method, pathname, payloadHash)
          : { valid: false };
      const apOk = avTx.valid;
      const stageId = mRaw === "stage" ? encodeStageId(shardId) : undefined;
      const mutationId = mRaw === "commit" ? encodeMutationId(shardId, Date.now()) : undefined;
      const stub = env.DRIPPY_SHARD.get(env.DRIPPY_SHARD.idFromName(`shard:${shardId}`));
      const reply = await stub.mutate({
        shardId,
        mode: mRaw,
        principal: auth.principal,
        scope: auth.scope,
        approvalVerified: apOk,
        approvalNonce: avTx.nonce,
        approvalExpMs: avTx.expiresAtMs,
        routeTier: opts.routeTier || "requires_approval",
        routeId: "transfer",
        op,
        intentId: stageId || mutationId || encodeMutationId(shardId, Date.now()),
        stageId,
        mutationId,
        stageTtlMs,
        undoWindowMs: parsePosInt(env.DRIPPY_UNDO_WINDOW_MS, 60 * 60 * 1000),
        reversible: opts.reversible ?? true,
        maxBudget: auth.maxBudget,
        windowMs: parsePosInt(env.DRIPPY_BUDGET_WINDOW_MS, 60_000),
        idempTtlMs: parsePosInt(env.DRIPPY_IDEMPOTENCY_TTL_MS, 24 * 60 * 60 * 1000),
        idempotencyKey: idemKey,
        canonicalRequestHash: canonicalHash,
        maxStages: parsePosInt(env.DRIPPY_MAX_STAGES, 256),
        maxBudgetPrincipals: parsePosInt(env.DRIPPY_MAX_BUDGET_PRINCIPALS, 4096),
        maxIdempRows: parsePosInt(env.DRIPPY_MAX_IDEMPOTENCY_KEYS, 4096),
      });
      const hdrs: Record<string, string> = {
        "X-Drippy-Shard": shardId,
        "X-Drippy-Mode": mRaw,
        "X-Drippy-Principal": auth.principal,
        "X-Drippy-Budget-Remaining": String(reply.budgetRemaining),
      };
      if (reply.idempotencyStatus) {
        hdrs["X-Drippy-Idempotency"] = reply.idempotencyStatus;
        if (reply.idempotencyStatus === "replayed") hdrs["X-Drippy-Idempotency-Replayed"] = "true";
      }
      if (reply.retryAfter) hdrs["Retry-After"] = reply.retryAfter;

      let outBody = reply.body;
      if (reply.status >= 200 && reply.status < 300) {
        outBody = enrichTransferResponse(reply.body, fromAccount, toAccount, mRaw);
      }
      if (mRaw === "stage" && reply.status === 202 && reply.stageId && reply.diffSha256 && reply.expiresAt) {
        const commitToken = await signCommitToken(
          request,
          env,
          auth.principal,
          shardId,
          reply.stageId,
          reply.diffSha256,
          reply.expiresAt
        );
        return jsonResp(202, JSON.stringify({ ...JSON.parse(outBody), commit_token: commitToken }), hdrs);
      }
      return jsonResp(reply.status, outBody, hdrs);
    }

    return null;
  } catch (err) {
    const devMode = isLocalDevAllowed(request, env);
    return jsonResp(
      500,
      JSON.stringify({
        error: "Ledger shard error",
        code: "SHARD_ERROR",
        ...(devMode ? { detail: err instanceof Error ? err.message : String(err) } : {}),
      })
    );
  }
}
