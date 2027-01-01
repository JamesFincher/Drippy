/**
 * Modular, tree-shakeable Cloudflare binding drivers for `BwServiceDO`.
 * Generated `worker.ts` imports and registers ONLY the binding kinds declared
 * in `service.blood`, allowing esbuild/Wrangler to drop unused drivers completely.
 */
import { authorizeShardAccess, type AuthPrincipal } from "./auth";
import { createR2PresignedUrl, isSafePresignR2Key } from "./r2-presign";
import type { BindingDriverContext, BindingEffectResult, ParsedEffectItem } from "./service-do";

const VALID_IMAGE_FORMATS = new Set(["image/webp", "image/avif", "image/jpeg", "image/png"]);
const VALID_IMAGE_FITS = new Set(["scale-down", "contain", "cover", "crop", "pad"]);
const WORKFLOW_ID_RE = /^[a-zA-Z0-9_-]{1,100}$/;
const WORKFLOW_EVENT_RE = /^[a-zA-Z0-9_.:-]{1,64}$/;
const MAX_ANALYTICS_BLOBS_BYTES = 16384;

async function readEnvStringOrSecret(env: Record<string, unknown>, key: string): Promise<string> {
  const val = env[key];
  if (typeof val === "string") return val.trim();
  if (val && typeof val === "object" && typeof (val as { get?: unknown }).get === "function") {
    try {
      const s = await (val as { get(): Promise<string> }).get();
      return typeof s === "string" ? s.trim() : "";
    } catch {
      return "";
    }
  }
  return "";
}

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

export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export async function sha256BytesHex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  return bytesToHex(new Uint8Array(digest));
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
        get(
          key: string,
          opts?: { range?: { offset?: number; length?: number; suffix?: number } }
        ): Promise<{
          text(): Promise<string>;
          arrayBuffer(): Promise<ArrayBuffer>;
          size: number;
          etag?: string;
          httpMetadata?: { contentType?: string };
        } | null>;
        head?(key: string): Promise<{
          size: number;
          etag?: string;
          httpMetadata?: { contentType?: string };
        } | null>;
        put(
          key: string,
          value: string | Uint8Array | ArrayBuffer,
          opts?: { httpMetadata?: { contentType?: string } }
        ): Promise<{ etag?: string } | null>;
        delete(keys: string | string[]): Promise<void>;
        list?(opts?: { prefix?: string; limit?: number; cursor?: string }): Promise<{
          objects: Array<{ key: string; size: number; etag?: string; uploaded?: Date | string }>;
          truncated: boolean;
          cursor?: string;
        }>;
      }
    | undefined;
  if (!r2 || typeof r2.get !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `R2 binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  const isMutatingOp = eff.opcode === 2 || eff.opcode === 3 || eff.opcode === 5 || eff.opcode === 8 || eff.opcode === 9;
  if (isMutatingOp && (ctx.req.dryRun || Boolean(ctx.req.simulate))) {
    return {
      ok: false,
      status: 403,
      bodyBytes: encoder.encode(
        JSON.stringify({ error: "Mutating cf.R2 operation denied under dry_run or simulate mode", code: "CAP_DENIED" })
      ),
    };
  }

  // Opcodes 7 (list), 8 (delete_many), and 9 (delete_prefix) operate on prefixes or key arrays rather than a single key.
  if (eff.opcode === 7) {
    if (typeof r2.list !== "function") {
      return {
        ok: false,
        status: 503,
        bodyBytes: encoder.encode(JSON.stringify({ error: `R2 binding '${eff.binding}' does not support list()`, code: "BINDING_UNAVAILABLE" })),
      };
    }
    if (eff.payload.prefix !== undefined && typeof eff.payload.prefix !== "string") {
      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: "R2 list prefix must be a string", code: "INVALID_OBJECT_KEY" })),
      };
    }
    const prefix = typeof eff.payload.prefix === "string" ? eff.payload.prefix : "";
    if (prefix.length > 0 && !isSafePresignR2Key(prefix)) {
      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: `Invalid R2 prefix '${prefix}'`, code: "INVALID_OBJECT_KEY" })),
      };
    }
    const rawLimit = eff.payload.limit === undefined ? 100 : Number(eff.payload.limit);
    if (!Number.isFinite(rawLimit) || !Number.isInteger(rawLimit) || rawLimit < 0 || rawLimit > 1000) {
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: "R2 list limit must be an integer in 0..1000", code: "INVALID_LIMIT" })),
      };
    }
    const limit = rawLimit === 0 ? 100 : rawLimit;
    if (eff.payload.cursor !== undefined && typeof eff.payload.cursor !== "string") {
      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: "R2 list cursor must be a string", code: "INVALID_CURSOR" })),
      };
    }
    const rawCursor = typeof eff.payload.cursor === "string" ? eff.payload.cursor : "";
    if (rawCursor.length > 2048 || /[\x00-\x1f\x7f]/.test(rawCursor)) {
      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: "Invalid R2 list cursor", code: "INVALID_CURSOR" })),
      };
    }
    const cursor = rawCursor.length > 0 ? rawCursor : undefined;
    let listed: Awaited<ReturnType<NonNullable<typeof r2.list>>>;
    try {
      listed = await r2.list({
        ...(prefix ? { prefix } : {}),
        limit,
        ...(cursor ? { cursor } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/\b10023\b|invalid cursor/i.test(msg)) {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: "Invalid R2 list cursor", code: "INVALID_CURSOR" })),
        };
      }
      throw err;
    }
    const objects = (listed.objects || []).map((o) => ({
      key: o.key,
      size: o.size,
      etag: o.etag ?? null,
      uploaded: o.uploaded ? new Date(o.uploaded).toISOString() : null,
    }));
    return {
      ok: true,
      result: JSON.stringify({
        prefix,
        objects,
        truncated: Boolean(listed.truncated),
        cursor: listed.truncated && typeof listed.cursor === "string" ? listed.cursor : null,
        count: objects.length,
      }),
    };
  }

  if (eff.opcode === 8) {
    if (!Array.isArray(eff.payload.keys)) {
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: "R2 delete_many requires a 'keys' string array", code: "INVALID_KEYS" })),
      };
    }
    if (eff.payload.keys.length > 1000) {
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: "R2 delete_many supports at most 1000 keys per call", code: "INVALID_KEYS" })),
      };
    }
    const seen = new Set<string>();
    const validatedKeys: string[] = [];
    for (const rawKey of eff.payload.keys) {
      if (typeof rawKey !== "string" || !isSafePresignR2Key(rawKey)) {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Invalid R2 object key '${String(rawKey)}'`, code: "INVALID_OBJECT_KEY" })),
        };
      }
      if (!seen.has(rawKey)) {
        seen.add(rawKey);
        validatedKeys.push(rawKey);
      }
    }
    if (validatedKeys.length > 0) {
      await r2.delete(validatedKeys);
    }
    return {
      ok: true,
      result: JSON.stringify({ ok: true, deleted_count: validatedKeys.length, keys: validatedKeys }),
    };
  }

  if (eff.opcode === 9) {
    if (typeof r2.list !== "function") {
      return {
        ok: false,
        status: 503,
        bodyBytes: encoder.encode(JSON.stringify({ error: `R2 binding '${eff.binding}' does not support list()`, code: "BINDING_UNAVAILABLE" })),
      };
    }
    if (eff.payload.prefix !== undefined && typeof eff.payload.prefix !== "string") {
      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: "R2 delete_prefix prefix must be a string", code: "INVALID_OBJECT_KEY" })),
      };
    }
    const prefix = typeof eff.payload.prefix === "string" ? eff.payload.prefix : "";
    if (!prefix || !isSafePresignR2Key(prefix)) {
      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(
          JSON.stringify({ error: `Invalid or empty R2 delete prefix '${prefix}'`, code: "INVALID_OBJECT_KEY" })
        ),
      };
    }
    const rawMax = eff.payload.max_keys === undefined ? 1000 : Number(eff.payload.max_keys);
    if (!Number.isFinite(rawMax) || !Number.isInteger(rawMax) || rawMax < 0 || rawMax > 1000) {
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: "R2 delete_prefix max_keys must be an integer in 0..1000", code: "INVALID_LIMIT" })),
      };
    }
    const maxKeys = rawMax === 0 ? 1000 : rawMax;
    let deletedCount = 0;
    let cursor: string | undefined = undefined;
    let truncated = false;
    try {
      for (let page = 0; page < 10 && deletedCount < maxKeys; page++) {
        const remaining = maxKeys - deletedCount;
        const listed = await r2.list({
          prefix,
          limit: remaining,
          ...(cursor ? { cursor } : {}),
        });
        const listedObjects = listed.objects || [];
        const batchKeys = listedObjects
          .map((o) => o.key)
          .filter((k) => typeof k === "string" && k.length > 0 && k.startsWith(prefix));
        if (batchKeys.length > 0) {
          await r2.delete(batchKeys);
          deletedCount += batchKeys.length;
        }
        truncated = Boolean(listed.truncated);
        cursor = truncated && typeof listed.cursor === "string" ? listed.cursor : undefined;
        if (!truncated || !cursor || listedObjects.length === 0) {
          break;
        }
      }
    } catch (err) {
      if (deletedCount > 0) {
        return {
          ok: false,
          status: 502,
          bodyBytes: encoder.encode(
            JSON.stringify({
              error: `R2 delete_prefix partially failed after deleting ${deletedCount} object(s): ${err instanceof Error ? err.message : String(err)}`,
              code: "R2_PARTIAL_DELETE_FAILED",
              prefix,
              deleted_count: deletedCount,
            })
          ),
          anyMutatingSucceeded: true,
        };
      }
      throw err;
    }
    return {
      ok: true,
      result: JSON.stringify({
        ok: true,
        prefix,
        deleted_count: deletedCount,
        truncated,
        cursor: truncated && cursor ? cursor : null,
      }),
    };
  }

  const key = String(eff.payload.key || "");
  if (!isSafePresignR2Key(key)) {
    return {
      ok: false,
      status: 400,
      bodyBytes: encoder.encode(JSON.stringify({ error: `Invalid R2 object key '${key}'`, code: "INVALID_OBJECT_KEY" })),
    };
  }
  if (eff.opcode === 6) {
    const offset = eff.payload.offset === undefined ? 0 : Number(eff.payload.offset);
    const length = eff.payload.length === undefined ? 16 : Number(eff.payload.length);
    if (!Number.isSafeInteger(offset) || offset < 0) {
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: "R2 range offset must be a non-negative integer", code: "INVALID_RANGE" })),
      };
    }
    if (!Number.isSafeInteger(length) || length < 1 || length > 65536) {
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: "R2 range length must be an integer in 1..65536", code: "INVALID_RANGE" })),
      };
    }
    let obj: Awaited<ReturnType<typeof r2.get>> = null;
    try {
      obj = await r2.get(key, { range: { offset, length } });
    } catch (err) {
      if (typeof r2.head === "function") {
        let head: Awaited<ReturnType<NonNullable<typeof r2.head>>> = null;
        try {
          head = await r2.head(key);
        } catch {
          return {
            ok: false,
            status: 502,
            bodyBytes: encoder.encode(
              JSON.stringify({
                error: `R2 range read failed for key '${key}': ${err instanceof Error ? err.message : String(err)}`,
                code: "R2_RANGE_READ_FAILED",
              })
            ),
          };
        }
        if (!head) {
          return {
            ok: true,
            result: JSON.stringify({
              key,
              found: false,
              size: 0,
              offset,
              length,
              bytes_read: 0,
              content_type: null,
              etag: null,
              hex: "",
              base64: "",
            }),
          };
        }
        if (offset >= head.size) {
          return {
            ok: true,
            result: JSON.stringify({
              key,
              found: true,
              size: head.size,
              offset,
              length,
              bytes_read: 0,
              content_type: head.httpMetadata?.contentType ?? "application/octet-stream",
              etag: head.etag ?? null,
              hex: "",
              base64: "",
            }),
          };
        }
      }
      return {
        ok: false,
        status: 502,
        bodyBytes: encoder.encode(
          JSON.stringify({
            error: `R2 range read failed for key '${key}': ${err instanceof Error ? err.message : String(err)}`,
            code: "R2_RANGE_READ_FAILED",
          })
        ),
      };
    }
    if (!obj) {
      return {
        ok: true,
        result: JSON.stringify({
          key,
          found: false,
          size: 0,
          offset,
          length,
          bytes_read: 0,
          content_type: null,
          etag: null,
          hex: "",
          base64: "",
        }),
      };
    }
    let rawBuf: ArrayBuffer;
    if (offset >= obj.size) {
      try {
        await (obj as { body?: { cancel?: () => Promise<void> } }).body?.cancel?.();
      } catch {
        // Best-effort stream cancel to prevent unconsumed body leaks in workerd/Miniflare.
      }
      rawBuf = new ArrayBuffer(0);
    } else if (typeof obj.arrayBuffer !== "function") {
      return {
        ok: false,
        status: 502,
        bodyBytes: encoder.encode(
          JSON.stringify({
            error: `R2 range read returned unreadable object body for key '${key}'`,
            code: "R2_RANGE_READ_FAILED",
          })
        ),
      };
    } else {
      rawBuf = await obj.arrayBuffer();
    }
    const rawBytes = new Uint8Array(rawBuf);
    const bytes = rawBytes.length > length ? rawBytes.subarray(0, length) : rawBytes;
    return {
      ok: true,
      result: JSON.stringify({
        key,
        found: true,
        size: obj.size,
        offset,
        length,
        bytes_read: bytes.length,
        content_type: obj.httpMetadata?.contentType ?? "application/octet-stream",
        etag: obj.etag ?? null,
        hex: bytesToHex(bytes),
        base64: bytesToBase64(bytes),
      }),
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
  if (eff.opcode === 4 || eff.opcode === 5) {
    const method: "GET" | "PUT" = eff.opcode === 5 ? "PUT" : "GET";
    const declaredBinding = ctx.config?.bindings?.find((b) => b.kind === "r2" && b.name === eff.binding);
    const defaultBucket = ctx.config?.serviceName
      ? `${ctx.config.serviceName}-${eff.binding.toLowerCase().replace(/_/g, "-")}`
      : eff.binding.toLowerCase().replace(/_/g, "-");
    const envBucket =
      (await readEnvStringOrSecret(ctx.env, `R2_BUCKET_${eff.binding}`)) ||
      (await readEnvStringOrSecret(ctx.env, "R2_BUCKET_NAME"));
    const deployEnvRaw = (await readEnvStringOrSecret(ctx.env, "BLOODWORKER_ENV")).toLowerCase().replace(/_/g, "-");
    const baseBucket = declaredBinding?.resourceName || defaultBucket;
    const envScopedBucket =
      deployEnvRaw && deployEnvRaw !== "prod" && deployEnvRaw !== "production"
        ? `${deployEnvRaw}-${baseBucket}`
        : baseBucket;
    const bucket = envBucket || envScopedBucket;
    const accountId =
      (await readEnvStringOrSecret(ctx.env, "R2_ACCOUNT_ID")) ||
      (await readEnvStringOrSecret(ctx.env, "CLOUDFLARE_ACCOUNT_ID"));
    const accessKeyId = await readEnvStringOrSecret(ctx.env, "R2_ACCESS_KEY_ID");
    const secretAccessKey = await readEnvStringOrSecret(ctx.env, "R2_SECRET_ACCESS_KEY");
    const rawExp = typeof eff.payload.expires_sec === "number" ? eff.payload.expires_sec : 900;
    const contentType =
      method === "PUT" && typeof eff.payload.content_type === "string" ? eff.payload.content_type : undefined;
    const signed = await createR2PresignedUrl({
      accountId,
      bucket,
      key,
      method,
      accessKeyId,
      secretAccessKey,
      expiresInSec: rawExp,
      contentType,
    });
    if (!signed.ok) {
      return {
        ok: false,
        status: signed.status,
        bodyBytes: encoder.encode(JSON.stringify({ error: signed.error, code: signed.code })),
      };
    }
    return { ok: true, result: JSON.stringify(signed) };
  }
  if (eff.opcode === 3) {
    await r2.delete(key);
    return { ok: true, result: JSON.stringify({ ok: true, key }) };
  }
  return {
    ok: false,
    status: 400,
    bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported R2 opcode ${eff.opcode}`, code: "CAP_OPCODE_INVALID" })),
  };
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

interface WorkflowInstanceLike {
  id: string;
  status(): Promise<{ status: string; error?: string; output?: unknown }>;
  sendEvent(event: { type: string; payload?: unknown }): Promise<void>;
  terminate(): Promise<void>;
}

interface WorkflowBindingLike {
  create(opts?: { id?: string; params?: unknown }): Promise<WorkflowInstanceLike>;
  get(id: string): Promise<WorkflowInstanceLike>;
}

function mapWorkflowError(err: unknown, fallbackAction: string): BindingEffectResult {
  const msg = err instanceof Error ? err.message : String(err);
  const low = msg.toLowerCase();
  if (low.includes("not_found") || low.includes("not found") || low.includes("does not exist") || low.includes("no such instance")) {
    return {
      ok: false,
      status: 404,
      bodyBytes: encoder.encode(JSON.stringify({ error: msg || `Workflow instance not found during ${fallbackAction}`, code: "WORKFLOW_NOT_FOUND" })),
    };
  }
  if (low.includes("already_exists") || low.includes("already exists") || low.includes("duplicate")) {
    return {
      ok: false,
      status: 409,
      bodyBytes: encoder.encode(JSON.stringify({ error: msg || `Workflow instance already exists during ${fallbackAction}`, code: "WORKFLOW_CONFLICT" })),
    };
  }
  if (low.includes("terminated") || low.includes("completed") || low.includes("errored") || low.includes("cannot")) {
    return {
      ok: false,
      status: 409,
      bodyBytes: encoder.encode(JSON.stringify({ error: msg || `Workflow instance state conflict during ${fallbackAction}`, code: "WORKFLOW_STATE_CONFLICT" })),
    };
  }
  return {
    ok: false,
    status: 502,
    bodyBytes: encoder.encode(JSON.stringify({ error: msg || `Workflow ${fallbackAction} failed`, code: "WORKFLOW_EXEC_ERROR" })),
  };
}

export async function execWorkflowBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const wf = ctx.env[eff.binding] as WorkflowBindingLike | undefined;
  if (!wf || typeof wf.create !== "function" || typeof wf.get !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `Workflow binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  const instanceId = typeof eff.payload.id === "string" ? eff.payload.id.trim() : "";
  if (eff.opcode === 1) {
    if (instanceId && !WORKFLOW_ID_RE.test(instanceId)) {
      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: `Invalid workflow instance id '${instanceId}'`, code: "INVALID_WORKFLOW_ID" })),
      };
    }
    try {
      const inst = await wf.create({
        ...(instanceId ? { id: instanceId } : {}),
        params: eff.payload.params ?? {},
      });
      const st = typeof inst.status === "function" ? await inst.status().catch(() => ({ status: "queued" })) : { status: "queued" };
      return { ok: true, result: JSON.stringify({ ok: true, id: inst.id, status: st.status }) };
    } catch (err) {
      return mapWorkflowError(err, "create");
    }
  }
  if (!instanceId || !WORKFLOW_ID_RE.test(instanceId)) {
    return {
      ok: false,
      status: 400,
      bodyBytes: encoder.encode(JSON.stringify({ error: "Valid workflow instance id is required", code: "INVALID_WORKFLOW_ID" })),
    };
  }
  try {
    const inst = await wf.get(instanceId);
    if (eff.opcode === 2) {
      const st = await inst.status();
      return { ok: true, result: JSON.stringify({ ok: true, id: inst.id, ...st }) };
    }
    if (eff.opcode === 3) {
      const eventType = typeof eff.payload.type === "string" ? eff.payload.type.trim() : "";
      if (!eventType || !WORKFLOW_EVENT_RE.test(eventType)) {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: "Valid workflow event type is required", code: "INVALID_WORKFLOW_EVENT" })),
        };
      }
      await inst.sendEvent({ type: eventType, payload: eff.payload.payload ?? {} });
      return { ok: true, result: JSON.stringify({ ok: true, id: inst.id, event_type: eventType, delivered: true }) };
    }
    if (eff.opcode === 4) {
      await inst.terminate();
      return { ok: true, result: JSON.stringify({ ok: true, id: inst.id, terminated: true }) };
    }
  } catch (err) {
    return mapWorkflowError(err, `opcode ${eff.opcode}`);
  }
  return {
    ok: false,
    status: 400,
    bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported workflow opcode ${eff.opcode}`, code: "CAP_OPCODE_INVALID" })),
  };
}

interface ImagesTransformBuilderLike {
  transform(opts: { width?: number; height?: number; fit?: string }): ImagesTransformBuilderLike;
  output(opts: { format: string; quality?: number }): Promise<{ response(): Response; image(): ReadableStream; contentType(): string }>;
}

interface ImagesBindingLike {
  input(stream: ReadableStream | Uint8Array): ImagesTransformBuilderLike;
  info(stream: ReadableStream | Uint8Array): Promise<{ format: string; fileSize?: number; width?: number; height?: number }>;
}

export async function execImagesBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const images = ctx.env[eff.binding] as ImagesBindingLike | undefined;
  if (!images || typeof images.input !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `Images binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  const r2Binding = typeof eff.payload.r2_binding === "string" ? eff.payload.r2_binding.trim() : "";
  const r2Key = typeof eff.payload.r2_key === "string" ? eff.payload.r2_key : "";
  if (!r2Binding || !ctx.config?.bindings?.some((b) => b.kind === "r2" && b.name === r2Binding)) {
    return {
      ok: false,
      status: 403,
      bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared r2 binding '${r2Binding}'`, code: "CAP_BINDING_DENIED" })),
    };
  }
  if (!isSafePresignR2Key(r2Key)) {
    return {
      ok: false,
      status: 400,
      bodyBytes: encoder.encode(JSON.stringify({ error: `Invalid R2 object key '${r2Key}'`, code: "INVALID_OBJECT_KEY" })),
    };
  }
  const r2 = ctx.env[r2Binding] as { get(key: string): Promise<{ body: ReadableStream | null; arrayBuffer(): Promise<ArrayBuffer> } | null> } | undefined;
  if (!r2 || typeof r2.get !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `R2 binding '${r2Binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  const obj = await r2.get(r2Key);
  if (!obj || !obj.body) {
    return {
      ok: true,
      result: JSON.stringify({ ok: false, found: false, r2_key: r2Key }),
    };
  }
  if (eff.opcode === 2) {
    try {
      const info = await images.info(obj.body);
      return { ok: true, result: JSON.stringify({ ok: true, found: true, ...info }) };
    } catch (err) {
      void obj.body.cancel?.();
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: msg || "Cloudflare Images info failed", code: "IMAGES_EXEC_ERROR" })),
      };
    }
  }
  if (eff.opcode === 1) {
    const format = typeof eff.payload.format === "string" && VALID_IMAGE_FORMATS.has(eff.payload.format.trim())
      ? eff.payload.format.trim()
      : "image/webp";
    const fit = typeof eff.payload.fit === "string" && VALID_IMAGE_FITS.has(eff.payload.fit.trim())
      ? eff.payload.fit.trim()
      : "scale-down";
    const width = typeof eff.payload.width === "number" && Number.isFinite(eff.payload.width) && eff.payload.width > 0
      ? Math.min(4096, Math.trunc(eff.payload.width))
      : undefined;
    const height = typeof eff.payload.height === "number" && Number.isFinite(eff.payload.height) && eff.payload.height > 0
      ? Math.min(4096, Math.trunc(eff.payload.height))
      : undefined;
    const quality = typeof eff.payload.quality === "number" && Number.isFinite(eff.payload.quality) && eff.payload.quality > 0
      ? Math.min(100, Math.max(1, Math.trunc(eff.payload.quality)))
      : 85;
    try {
      const out = await images
        .input(obj.body)
        .transform({ ...(width ? { width } : {}), ...(height ? { height } : {}), fit })
        .output({ format, quality });
      const resp = out.response();
      const bytes = new Uint8Array(await resp.arrayBuffer());
      const sha256 = await sha256BytesHex(bytes);
      return {
        ok: true,
        result: JSON.stringify({
          ok: true,
          found: true,
          content_type: out.contentType?.() || resp.headers.get("Content-Type") || format,
          size: bytes.length,
          sha256,
          body_base64: bytesToBase64(bytes),
        }),
      };
    } catch (err) {
      void obj.body.cancel?.();
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: msg || "Cloudflare Images transform failed", code: "IMAGES_EXEC_ERROR" })),
      };
    }
  }
  return {
    ok: false,
    status: 400,
    bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported images opcode ${eff.opcode}`, code: "CAP_OPCODE_INVALID" })),
  };
}

interface AnalyticsEngineDatasetLike {
  writeDataPoint(point: { indexes?: string[]; blobs?: (string | ArrayBuffer)[]; doubles?: number[] }): void;
}

export async function execAnalyticsBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const ds = ctx.env[eff.binding] as AnalyticsEngineDatasetLike | undefined;
  if (!ds || typeof ds.writeDataPoint !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `Analytics Engine binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  const indexes: string[] = [];
  if (typeof eff.payload.index === "string" && eff.payload.index.trim()) {
    const idx = eff.payload.index.trim();
    if (encoder.encode(idx).byteLength > 96) {
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: "Analytics Engine index exceeds 96 bytes", code: "INVALID_ANALYTICS_POINT" })),
      };
    }
    indexes.push(idx);
  } else if (Array.isArray(eff.payload.indexes)) {
    if (eff.payload.indexes.length > 1) {
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: "Analytics Engine supports at most 1 index per data point", code: "INVALID_ANALYTICS_POINT" })),
      };
    }
    if (eff.payload.indexes.length === 1) {
      const idx = String(eff.payload.indexes[0] ?? "").trim();
      if (encoder.encode(idx).byteLength > 96) {
        return {
          ok: false,
          status: 422,
          bodyBytes: encoder.encode(JSON.stringify({ error: "Analytics Engine index exceeds 96 bytes", code: "INVALID_ANALYTICS_POINT" })),
        };
      }
      if (idx) indexes.push(idx);
    }
  }
  const blobs: string[] = [];
  if (Array.isArray(eff.payload.blobs)) {
    if (eff.payload.blobs.length > 20) {
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: "Analytics Engine supports at most 20 blobs per data point", code: "INVALID_ANALYTICS_POINT" })),
      };
    }
    let totalBlobBytes = 0;
    for (const b of eff.payload.blobs) {
      if (b !== null && b !== undefined && typeof b !== "string" && typeof b !== "number" && typeof b !== "boolean") {
        return {
          ok: false,
          status: 422,
          bodyBytes: encoder.encode(JSON.stringify({ error: "Analytics Engine blobs must be primitive string/number/boolean values", code: "INVALID_ANALYTICS_POINT" })),
        };
      }
      const s = b === null || b === undefined ? "" : String(b);
      totalBlobBytes += encoder.encode(s).byteLength;
      if (totalBlobBytes > MAX_ANALYTICS_BLOBS_BYTES) {
        return {
          ok: false,
          status: 422,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Analytics Engine total blobs exceed ${MAX_ANALYTICS_BLOBS_BYTES} bytes`, code: "INVALID_ANALYTICS_POINT" })),
        };
      }
      blobs.push(s);
    }
  }
  const doubles: number[] = [];
  if (Array.isArray(eff.payload.doubles)) {
    if (eff.payload.doubles.length > 20) {
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: "Analytics Engine supports at most 20 doubles per data point", code: "INVALID_ANALYTICS_POINT" })),
      };
    }
    for (const d of eff.payload.doubles) {
      const n = Number(d);
      if (!Number.isFinite(n)) {
        return {
          ok: false,
          status: 422,
          bodyBytes: encoder.encode(JSON.stringify({ error: "Analytics Engine doubles must be finite numbers", code: "INVALID_ANALYTICS_POINT" })),
        };
      }
      doubles.push(n);
    }
  }
  ds.writeDataPoint({
    ...(indexes.length > 0 ? { indexes } : {}),
    ...(blobs.length > 0 ? { blobs } : {}),
    ...(doubles.length > 0 ? { doubles } : {}),
  });
  return {
    ok: true,
    result: JSON.stringify({ ok: true, written: true, indexes: indexes.length, blobs: blobs.length, doubles: doubles.length }),
  };
}
