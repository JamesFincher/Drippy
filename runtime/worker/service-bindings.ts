/**
 * Modular, tree-shakeable Cloudflare binding drivers for `BwServiceDO`.
 * Generated `worker.ts` imports and registers ONLY the binding kinds declared
 * in `service.blood`, allowing esbuild/Wrangler to drop unused drivers completely.
 */
import { authorizeShardAccess, type AuthPrincipal } from "./auth";
import type { BindingDriverContext, BindingEffectResult, ParsedEffectItem } from "./service-do";

const encoder = new TextEncoder();
const BASE64_STRICT_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ROOM_ID_RE = /^[a-zA-Z0-9_:-]{1,64}$/;
const STATE_NS_RE = /^[a-zA-Z0-9_:-]{1,64}$/;
const STATE_KEY_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;

interface StateDoStubLike {
  kvGet(key: string): Promise<{ status: number; body: Record<string, unknown> }>;
  kvSet(
    key: string,
    opts: {
      value: string | number | boolean | null | object;
      ex_ms?: number | undefined;
      nx?: boolean | undefined;
      xx?: boolean | undefined;
      dry_run?: boolean | undefined;
    }
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  lockAcquire(lockKey: string, owner: string, ttlMs: number, dryRun?: boolean): Promise<{ status: number; body: Record<string, unknown> }>;
  lockRenew(lockKey: string, owner: string, fencingToken: number, ttlMs: number): Promise<{ status: number; body: Record<string, unknown> }>;
  lockRelease(lockKey: string, owner: string, fencingToken: number): Promise<{ status: number; body: Record<string, unknown> }>;
  rateLimitCheck(bucket: string, limit: number, windowMs: number): Promise<{ status: number; body: Record<string, unknown>; retryAfter?: string | undefined }>;
}

interface StateDoNamespaceLike {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): StateDoStubLike;
}

export async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  const out = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < out.length; i++) {
    hex += out[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export function base64ToBytes(b64: string): Uint8Array | null {
  const cleaned = b64.replace(/\s+/g, "");
  if (cleaned.length === 0) return new Uint8Array(0);
  if (cleaned.length % 4 !== 0 || !BASE64_STRICT_RE.test(cleaned)) return null;
  try {
    const bin = atob(cleaned);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  const CHUNK = 0x2000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const end = Math.min(i + CHUNK, bytes.length);
    let chunk = "";
    for (let j = i; j < end; j++) {
      chunk += String.fromCharCode(bytes[j]!);
    }
    parts.push(chunk);
  }
  return btoa(parts.join(""));
}

export async function execStateBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const stateBindingName = eff.binding && eff.binding !== "BW_STATE" ? eff.binding : "BW_STATE";
  const stateNs = ctx.env[stateBindingName] as StateDoNamespaceLike | undefined;
  if (!stateNs || typeof stateNs.idFromName !== "function" || typeof stateNs.get !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `${stateBindingName} binding unavailable`, code: "STATE_UNAVAILABLE" })),
    };
  }
  const ns = typeof eff.payload.ns === "string" ? eff.payload.ns.trim() : "";
  const key = typeof eff.payload.key === "string" ? eff.payload.key.trim() : "";
  if (!ns || !key || !STATE_NS_RE.test(ns) || !STATE_KEY_RE.test(key)) {
    return {
      ok: false,
      status: 400,
      bodyBytes: encoder.encode(JSON.stringify({ error: "Invalid cf.State namespace or key", code: "INVALID_STATE_KEY" })),
    };
  }
  const scopeStr = ctx.req.scope >= 2 ? "admin" : ctx.req.scope === 1 ? "standard" : "read_only";
  const authObj: AuthPrincipal = {
    principal: ctx.req.principal,
    scope: scopeStr,
    maxBudget: ctx.req.maxBudget,
    authenticated: ctx.req.authenticated ?? !ctx.req.principal.startsWith("anon"),
    shards: ctx.req.authShards,
    ...(ctx.req.orgId !== undefined ? { orgId: ctx.req.orgId } : {}),
    ...(ctx.req.orgRole !== undefined ? { orgRole: ctx.req.orgRole } : {}),
    ...(ctx.req.authSource !== undefined ? { authSource: ctx.req.authSource } : {}),
  };
  const denied = authorizeShardAccess(authObj, ns);
  if (denied) {
    return {
      ok: false,
      status: denied.status,
      bodyBytes: encoder.encode(
        JSON.stringify({
          error: denied.error,
          code: denied.status === 403 ? "SHARD_ACCESS_DENIED" : denied.code,
        })
      ),
    };
  }
  const isReadOnlyMode = ctx.req.dryRun || Boolean(ctx.req.simulate);
  if (isReadOnlyMode && (eff.opcode === 2 || eff.opcode === 3 || eff.opcode === 4 || eff.opcode === 5)) {
    return {
      ok: false,
      status: 403,
      bodyBytes: encoder.encode(
        JSON.stringify({
          error: "Mutating cf.State operation denied under read-only or simulate guard",
          code: "CAP_DENIED",
        })
      ),
    };
  }

  const stub = stateNs.get(stateNs.idFromName(`state:${ns}`));
  const rawOwner =
    typeof eff.payload.owner === "string" && eff.payload.owner.trim() ? eff.payload.owner.trim() : "default";
  const principalPrefix = `${ctx.req.principal}:`;
  const scopedOwner = rawOwner.startsWith(principalPrefix) ? rawOwner : `${principalPrefix}${rawOwner}`;

  if (eff.opcode === 1) {
    const res = await stub.kvGet(key);
    if (res.status >= 500) {
      return { ok: false, status: res.status, bodyBytes: encoder.encode(JSON.stringify(res.body)) };
    }
    return { ok: true, result: JSON.stringify(res.body) };
  }
  if (eff.opcode === 2) {
    const rawEx = eff.payload.ex_ms !== undefined ? Number(eff.payload.ex_ms) : 0;
    const exMs = Number.isFinite(rawEx) && rawEx > 0 ? Math.floor(rawEx) : undefined;
    const val = (eff.payload.value === undefined ? null : eff.payload.value) as string | number | boolean | null | object;
    const res = await stub.kvSet(key, {
      value: val,
      ...(exMs !== undefined ? { ex_ms: exMs } : {}),
      nx: eff.payload.nx === true,
      xx: eff.payload.xx === true,
      dry_run: false,
    });
    if (res.status >= 500 || res.status === 422) {
      return { ok: false, status: res.status, bodyBytes: encoder.encode(JSON.stringify(res.body)) };
    }
    return { ok: true, result: JSON.stringify(res.body) };
  }
  if (eff.opcode === 3) {
    const ttlMs = eff.payload.ttl_ms !== undefined ? Number(eff.payload.ttl_ms) : 10_000;
    const res = await stub.lockAcquire(key, scopedOwner, ttlMs, false);
    if (res.status >= 500 || res.status === 422) {
      return { ok: false, status: res.status, bodyBytes: encoder.encode(JSON.stringify(res.body)) };
    }
    return { ok: true, result: JSON.stringify(res.body) };
  }
  if (eff.opcode === 4) {
    const fencingToken = Number(eff.payload.fencing_token ?? 0);
    const ttlMs = eff.payload.ttl_ms !== undefined ? Number(eff.payload.ttl_ms) : 10_000;
    const res = await stub.lockRenew(key, scopedOwner, fencingToken, ttlMs);
    if (res.status >= 500 || res.status === 422) {
      return { ok: false, status: res.status, bodyBytes: encoder.encode(JSON.stringify(res.body)) };
    }
    return { ok: true, result: JSON.stringify(res.body) };
  }
  if (eff.opcode === 5) {
    const fencingToken = Number(eff.payload.fencing_token ?? 0);
    const res = await stub.lockRelease(key, scopedOwner, fencingToken);
    if (res.status >= 500 || res.status === 422) {
      return { ok: false, status: res.status, bodyBytes: encoder.encode(JSON.stringify(res.body)) };
    }
    return { ok: true, result: JSON.stringify(res.body) };
  }
  if (eff.opcode === 6) {
    const limit = eff.payload.limit !== undefined ? Number(eff.payload.limit) : 10;
    const windowMs = eff.payload.window_ms !== undefined ? Number(eff.payload.window_ms) : 60_000;
    if (isReadOnlyMode) {
      return {
        ok: true,
        result: JSON.stringify({
          allowed: true,
          simulated: true,
          bucket: key,
          limit: Number.isFinite(limit) ? Math.floor(limit) : 10,
          window_ms: Number.isFinite(windowMs) ? Math.floor(windowMs) : 60_000,
        }),
      };
    }
    const res = await stub.rateLimitCheck(key, limit, windowMs);
    if (res.status >= 500 || res.status === 422) {
      return { ok: false, status: res.status, bodyBytes: encoder.encode(JSON.stringify(res.body)) };
    }
    return { ok: true, result: JSON.stringify(res.body) };
  }
  return {
    ok: false,
    status: 400,
    bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported cf.State opcode ${eff.opcode}`, code: "CAP_OPCODE_INVALID" })),
  };
}

export async function execPubSubBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const roomNs = ctx.env.BW_ROOM as
    | {
        idFromName(name: string): DurableObjectId;
        get(id: DurableObjectId): {
          publish(opts: {
            roomId?: string;
            topic: string;
            sender: string;
            payload: unknown;
            dryRun?: boolean;
            idempotencyKey?: string;
            requestHash?: string;
          }): Promise<{ status: number; body: Record<string, unknown> }>;
        };
      }
    | undefined;
  if (!roomNs || typeof roomNs.idFromName !== "function" || typeof roomNs.get !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: "BW_ROOM binding unavailable", code: "PUBSUB_UNAVAILABLE" })),
    };
  }
  const roomId = typeof eff.payload.room_id === "string" ? eff.payload.room_id.trim() : "";
  if (!roomId || !ROOM_ID_RE.test(roomId)) {
    return {
      ok: false,
      status: 400,
      bodyBytes: encoder.encode(JSON.stringify({ error: "Invalid room_id", code: "INVALID_ROOM_ID" })),
    };
  }
  const scopeStr = ctx.req.scope >= 2 ? "admin" : ctx.req.scope === 1 ? "standard" : "read_only";
  const authObj: AuthPrincipal = {
    principal: ctx.req.principal,
    scope: scopeStr,
    maxBudget: ctx.req.maxBudget,
    authenticated: ctx.req.authenticated ?? !ctx.req.principal.startsWith("anon"),
    shards: ctx.req.authShards,
    ...(ctx.req.orgId !== undefined ? { orgId: ctx.req.orgId } : {}),
    ...(ctx.req.orgRole !== undefined ? { orgRole: ctx.req.orgRole } : {}),
    ...(ctx.req.authSource !== undefined ? { authSource: ctx.req.authSource } : {}),
  };
  const denied = authorizeShardAccess(authObj, roomId);
  if (denied) {
    return {
      ok: false,
      status: denied.status,
      bodyBytes: encoder.encode(
        JSON.stringify({
          error: denied.error,
          code: denied.status === 403 ? "ROOM_ACCESS_DENIED" : denied.code,
        })
      ),
    };
  }
  const topic = typeof eff.payload.topic === "string" && eff.payload.topic.trim() ? eff.payload.topic.trim() : "default";
  const payload = eff.payload.payload !== undefined ? eff.payload.payload : {};
  const stub = roomNs.get(roomNs.idFromName(`room:${roomId}`));
  const pubRes = await stub.publish({
    roomId,
    topic,
    sender: ctx.req.principal,
    payload,
    dryRun: false,
    idempotencyKey: "",
    requestHash: "",
  });
  if (pubRes.status >= 400) {
    return {
      ok: false,
      status: pubRes.status,
      bodyBytes: encoder.encode(JSON.stringify(pubRes.body)),
    };
  }
  return {
    ok: true,
    result: JSON.stringify({
      ok: true,
      room_id: roomId,
      seq: pubRes.body.seq ?? 0,
      event_id: pubRes.body.event_id ?? "",
    }),
  };
}

export async function execHostUtilsBinding(eff: ParsedEffectItem, _ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const op = String(eff.payload.op || "");
  if (op === "sha256") {
    const input = String(eff.payload.input ?? "");
    const sha256 = await sha256BytesHex(encoder.encode(input));
    return { ok: true, result: JSON.stringify({ sha256 }) };
  }
  if (op === "sha256_b64") {
    const rawB64 = typeof eff.payload.input_base64 === "string" ? eff.payload.input_base64 : null;
    const bytes = rawB64 !== null ? base64ToBytes(rawB64) : null;
    if (bytes === null) {
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: "Invalid input_base64 for sha256_b64", code: "INVALID_BASE64" })),
      };
    }
    const sha256 = await sha256BytesHex(bytes);
    return { ok: true, result: JSON.stringify({ sha256, size: bytes.length }) };
  }
  if (op === "uuid") {
    return { ok: true, result: JSON.stringify({ uuid: crypto.randomUUID() }) };
  }
  if (op === "now_iso") {
    const nowMs = Date.now();
    return { ok: true, result: JSON.stringify({ now_iso: new Date(nowMs).toISOString(), now_ms: nowMs }) };
  }
  if (op === "scratch_set") {
    const rawVal = eff.payload.value;
    const val =
      typeof rawVal === "string"
        ? rawVal
        : rawVal === undefined || rawVal === null
          ? ""
          : typeof rawVal === "object"
            ? JSON.stringify(rawVal)
            : String(rawVal);
    if (encoder.encode(val).length > 32768) {
      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: "Scratch value exceeds 32768 byte limit", code: "SCRATCH_TOO_LARGE" })),
      };
    }
    return { ok: true, result: JSON.stringify({ ok: true, __bw_scratch: val }) };
  }
  return {
    ok: false,
    status: 400,
    bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported host util op '${op}'`, code: "HOST_UTIL_OP_INVALID" })),
  };
}

export async function execKvBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const kv = ctx.env[eff.binding] as
    | {
        get(key: string): Promise<string | null>;
        put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
        delete(key: string): Promise<void>;
      }
    | undefined;
  if (!kv || typeof kv.get !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `KV binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  const key = String(eff.payload.key || "");
  if (eff.opcode === 1) {
    const val = await kv.get(key);
    return { ok: true, result: JSON.stringify({ key, found: val !== null, value: val }) };
  }
  if (eff.opcode === 2) {
    const val = String(eff.payload.value ?? "");
    const ttlSec = Math.trunc(Number(eff.payload.ttl_sec || 0));
    await kv.put(key, val, ttlSec > 0 ? { expirationTtl: Math.max(60, ttlSec) } : undefined);
    return { ok: true, result: JSON.stringify({ ok: true, key }) };
  }
  if (eff.opcode === 3) {
    await kv.delete(key);
    return { ok: true, result: JSON.stringify({ ok: true, key }) };
  }
  if (eff.opcode === 4) {
    if (ctx.req.dryRun || Boolean(ctx.req.simulate)) {
      return { ok: true, result: JSON.stringify({ ok: true, key, cached: false, dry_run: true }) };
    }
    const val = String(eff.payload.value ?? "");
    const ttlSec = Math.trunc(Number(eff.payload.ttl_sec || 0));
    await kv.put(key, val, ttlSec > 0 ? { expirationTtl: Math.max(60, ttlSec) } : undefined);
    return { ok: true, result: JSON.stringify({ ok: true, key, cached: true }) };
  }
  return {
    ok: false,
    status: 400,
    bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported KV opcode ${eff.opcode}`, code: "CAP_OPCODE_INVALID" })),
  };
}

export async function execR2Binding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const r2 = ctx.env[eff.binding] as
    | {
        get(key: string): Promise<{
          text(): Promise<string>;
          arrayBuffer(): Promise<ArrayBuffer>;
          size: number;
          etag?: string;
          httpMetadata?: { contentType?: string };
        } | null>;
        put(
          key: string,
          value: string | Uint8Array | ArrayBuffer,
          opts?: { httpMetadata?: { contentType?: string } }
        ): Promise<{ etag?: string } | null>;
        delete(key: string): Promise<void>;
      }
    | undefined;
  if (!r2 || typeof r2.get !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `R2 binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  const key = String(eff.payload.key || "");
  if (
    !key ||
    key.length > 1024 ||
    key.startsWith("/") ||
    key.includes("\\") ||
    /(?:^|\/)\.\.(?:\/|$)/.test(key) ||
    /%2e%2e|%2f|%5c|%00/i.test(key) ||
    /[\x00-\x1f\x7f]/.test(key)
  ) {
    return {
      ok: false,
      status: 400,
      bodyBytes: encoder.encode(JSON.stringify({ error: `Invalid R2 object key '${key}'`, code: "INVALID_OBJECT_KEY" })),
    };
  }
  if (eff.opcode === 1) {
    const isBase64 = eff.payload.encoding === "base64";
    const obj = await r2.get(key);
    if (!obj) {
      if (isBase64) {
        return {
          ok: true,
          result: JSON.stringify({ key, found: false, body_base64: null, content_type: null, size: 0, sha256: null, etag: null }),
        };
      }
      return { ok: true, result: JSON.stringify({ key, found: false, body: null, size: 0, etag: null }) };
    }
    if (isBase64) {
      const bytes = new Uint8Array(await obj.arrayBuffer());
      const sha256 = await sha256BytesHex(bytes);
      return {
        ok: true,
        result: JSON.stringify({
          key,
          found: true,
          body_base64: bytesToBase64(bytes),
          content_type: obj.httpMetadata?.contentType ?? "application/octet-stream",
          size: bytes.length,
          sha256,
          etag: obj.etag ?? null,
        }),
      };
    }
    const body = await obj.text();
    return { ok: true, result: JSON.stringify({ key, found: true, body, size: obj.size, etag: obj.etag ?? null }) };
  }
  if (eff.opcode === 2) {
    const ct =
      typeof eff.payload.content_type === "string" && eff.payload.content_type.trim()
        ? eff.payload.content_type.trim()
        : "application/octet-stream";
    if (eff.payload.from_request_body === true) {
      const rawBytes = ctx.req.bodyBytes;
      const putRes = await r2.put(key, rawBytes, { httpMetadata: { contentType: ct } });
      const sha256 = await sha256BytesHex(rawBytes);
      return {
        ok: true,
        result: JSON.stringify({ ok: true, key, size: rawBytes.length, sha256, etag: putRes?.etag ?? null }),
      };
    }
    if (typeof eff.payload.body_base64 === "string") {
      const bytes = base64ToBytes(eff.payload.body_base64);
      if (bytes === null) {
        return {
          ok: false,
          status: 422,
          bodyBytes: encoder.encode(JSON.stringify({ error: "Invalid base64 payload in R2 put effect", code: "INVALID_BASE64" })),
        };
      }
      const putRes = await r2.put(key, bytes, { httpMetadata: { contentType: ct } });
      const sha256 = await sha256BytesHex(bytes);
      return {
        ok: true,
        result: JSON.stringify({ ok: true, key, size: bytes.length, sha256, etag: putRes?.etag ?? null }),
      };
    }
    const body = String(eff.payload.body ?? "");
    const bodyBytes = encoder.encode(body);
    const putRes = await r2.put(key, body, { httpMetadata: { contentType: ct } });
    const sha256 = await sha256BytesHex(bodyBytes);
    return {
      ok: true,
      result: JSON.stringify({ ok: true, key, size: bodyBytes.length, sha256, etag: putRes?.etag ?? null }),
    };
  }
  await r2.delete(key);
  return { ok: true, result: JSON.stringify({ ok: true, key }) };
}

export async function execQueueBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const q = ctx.env[eff.binding] as { send(msg: unknown): Promise<void> } | undefined;
  if (!q || typeof q.send !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `Queue binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  await q.send(eff.payload.message ?? {});
  return { ok: true, result: JSON.stringify({ queued: true, binding: eff.binding }) };
}

export async function execAiBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const ai = ctx.env[eff.binding] as { run(model: string, input: unknown): Promise<unknown> } | undefined;
  const model = String(eff.payload.model || "@cf/meta/llama-3.1-8b-instruct");
  const input = eff.payload.input ?? {};
  if (ai && typeof ai.run === "function") {
    try {
      const aiRes = await ai.run(model, input);
      return { ok: true, result: JSON.stringify({ ok: true, model, result: aiRes }) };
    } catch (err) {
      if (!ctx.req.isLocalDev) {
        return {
          ok: false,
          status: 502,
          bodyBytes: encoder.encode(JSON.stringify({ error: err instanceof Error ? err.message : String(err), code: "AI_EXEC_ERROR" })),
        };
      }
    }
  } else if (!ctx.req.isLocalDev) {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `AI binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  return {
    ok: true,
    result: JSON.stringify({
      ok: true,
      model,
      local_dev_fallback: true,
      result: { response: `[local-dev ${model}] processed input`, embedding: [0.25, 0.5, 0.75, 0.1] },
    }),
  };
}

function execLocalVectorizeFallback(eff: ParsedEffectItem, ctx: BindingDriverContext): string {
  const op = String(eff.payload.op || "query");
  if (op === "upsert") {
    const vectors = Array.isArray(eff.payload.vectors) ? eff.payload.vectors : [];
    let count = 0;
    ctx.transactionSync(() => {
      for (const v of vectors) {
        if (!v || typeof v !== "object") continue;
        const rec = v as Record<string, unknown>;
        const id = typeof rec.id === "string" && rec.id ? rec.id : crypto.randomUUID();
        const vals = Array.isArray(rec.values) ? rec.values.map((n) => Number(n) || 0) : [];
        const meta = rec.metadata && typeof rec.metadata === "object" ? rec.metadata : {};
        ctx.sql.exec(
          "INSERT OR REPLACE INTO bw_dev_vectors(binding, vec_id, vec_json, metadata_json) VALUES (?, ?, ?, ?)",
          eff.binding,
          id,
          JSON.stringify(vals),
          JSON.stringify(meta)
        );
        count++;
      }
    });
    return JSON.stringify({ ok: true, upserted: count, local_dev_fallback: true });
  }
  const qVec = Array.isArray(eff.payload.vector) ? eff.payload.vector.map((n) => Number(n) || 0) : [];
  const topK = Math.min(50, Math.max(1, Number(eff.payload.top_k) || 5));
  const rows = ctx.sql
    .exec("SELECT vec_id, vec_json, metadata_json FROM bw_dev_vectors WHERE binding = ?", eff.binding)
    .toArray() as Array<{ vec_id: string; vec_json: string; metadata_json: string }>;
  const scored = rows.map((r) => {
    let vals: number[] = [];
    let metadata: Record<string, unknown> = {};
    try { vals = JSON.parse(r.vec_json); } catch {}
    try { metadata = JSON.parse(r.metadata_json); } catch {}
    let dot = 0;
    let na = 0;
    let nb = 0;
    const len = Math.min(qVec.length, vals.length);
    for (let i = 0; i < len; i++) {
      const qi = qVec[i]!;
      const vi = vals[i]!;
      dot += qi * vi;
      na += qi * qi;
      nb += vi * vi;
    }
    const score = na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
    return { id: r.vec_id, score: Math.round(score * 10000) / 10000, metadata };
  });
  scored.sort((a, b) => b.score - a.score);
  const matches = scored.slice(0, topK);
  return JSON.stringify({ matches, count: matches.length, local_dev_fallback: true });
}

export async function execVectorizeBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const vec = ctx.env[eff.binding] as
    | {
        query(vector: number[], opts?: { topK?: number; returnMetadata?: string }): Promise<unknown>;
        upsert(vectors: unknown[]): Promise<unknown>;
      }
    | undefined;
  const op = String(eff.payload.op || "query");
  if (vec && typeof vec.query === "function") {
    try {
      if (op === "upsert") {
        const vectors = Array.isArray(eff.payload.vectors) ? eff.payload.vectors : [];
        const upRes = await vec.upsert(vectors);
        return { ok: true, result: JSON.stringify({ ok: true, result: upRes }) };
      }
      const qVec = Array.isArray(eff.payload.vector) ? eff.payload.vector.map((n) => Number(n) || 0) : [];
      const topK = Math.min(50, Math.max(1, Number(eff.payload.top_k) || 5));
      const qRes = await vec.query(qVec, { topK, returnMetadata: "all" });
      return {
        ok: true,
        result: JSON.stringify({ ok: true, ...(typeof qRes === "object" && qRes ? (qRes as Record<string, unknown>) : { matches: [] }) }),
      };
    } catch (err) {
      if (!ctx.req.isLocalDev) {
        return {
          ok: false,
          status: 502,
          bodyBytes: encoder.encode(JSON.stringify({ error: err instanceof Error ? err.message : String(err), code: "VECTORIZE_EXEC_ERROR" })),
        };
      }
    }
  } else if (!ctx.req.isLocalDev) {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `Vectorize binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  return { ok: true, result: execLocalVectorizeFallback(eff, ctx) };
}
