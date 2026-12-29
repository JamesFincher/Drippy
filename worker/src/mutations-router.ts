import {
  authenticateRequest,
  encodeMutationId,
  encodeStageId,
  sha256Hex,
  signCommitToken,
  verifyApprovalToken,
  verifyCommitToken,
  type AuthEnv,
} from "./auth";
import type { DrippyShardDO } from "./shard-do";
import type { DrippyWasmKernel } from "./wasm-bridge";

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

function parsePosInt(raw: string | null | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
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

    const shardHdr = decision.shard_id ? { "X-Drippy-Shard": decision.shard_id } : {};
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
      const outbox = await stub.getOutbox();
      return jsonResp(200, JSON.stringify({ shard_id: shardId, ...outbox }), { "X-Drippy-Shard": shardId });
    }

    if (decision.action === "outbox_drain") {
      const res = await stub.drainOutbox();
      return jsonResp(200, JSON.stringify({ shard_id: shardId, ...res }), { "X-Drippy-Shard": shardId });
    }

    const payloadHash = await sha256Hex(rawBody);
    const approvalHeader = request.headers.get("X-Approval-Token");
    const approvalVerified =
      auth.scope === "admin" && approvalHeader
        ? await verifyApprovalToken(request, env, approvalHeader, auth.principal, method, pathname, payloadHash)
        : false;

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

    const stageId = mode === "stage" ? encodeStageId(shardId) : undefined;
    const mutationId = mode === "commit" ? encodeMutationId(shardId, Date.now()) : undefined;
    const intentId = stageId || mutationId || encodeMutationId(shardId, Date.now());

    const reply = await stub.mutate({
      shardId,
      mode,
      principal: auth.principal,
      scope: auth.scope,
      approvalVerified,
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
    return jsonResp(
      500,
      JSON.stringify({
        error: "Shard mutation engine error",
        code: "SHARD_ERROR",
        detail: err instanceof Error ? err.message : String(err),
      })
    );
  }
}
