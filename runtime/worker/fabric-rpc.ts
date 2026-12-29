/**
 * Zero-hop Cloudflare Service Bindings + Workers RPC (`WorkerEntrypoint`)
 * with Attenuated Web Crypto HMAC-SHA256 Capability Tokens.
 *
 * Security invariants:
 * - Internal microservice-to-microservice calls NEVER traverse DNS or public HTTP.
 * - Uses Web Crypto HMAC-SHA256 (`crypto.subtle.sign` / `crypto.subtle.verify`) exclusively.
 * - Never uses pre-alpha Blood `std.crypto`.
 * - Capability attenuation is strictly monotonic:
 *   - `scopes` may only be narrowed (subset of parent scopes, zero privilege escalation)
 *   - `remaining_budget` may only decrease or remain equal
 *   - `hop_count` strictly increments by 1 and fails closed if `hop_count + 1 > max_hops`
 *   - `exp_ms` may never exceed parent `exp_ms`
 *   - `tenant_id`, `principal`, and `trace_id` are preserved verbatim across hops
 */
import { WorkerEntrypoint } from "cloudflare:workers";

export interface AttenuatedCapabilityTokenPayload {
  v: 1;
  tenant_id: string;
  principal: string;
  scopes: string[];
  remaining_budget: number;
  hop_count: number;
  max_hops: number;
  trace_id: string;
  caller_service: string;
  target_service: string;
  exp_ms: number;
}

export interface AttenuateRpcTokenOptions {
  targetService: string;
  narrowedScopes: string[];
  maxBudget?: number;
  ttlMs?: number;
  callerService?: string;
  nowMs?: number;
}

export type VerifyAttenuatedRpcTokenResult =
  | { ok: true; payload: AttenuatedCapabilityTokenPayload }
  | { ok: false; code: string; error: string };

export type RpcArgValue = string | number | boolean | null | object;
export type RpcArgs = Record<string, RpcArgValue>;

export interface RpcActionContext<
  EnvT extends Record<string, unknown> = Record<string, unknown>,
> {
  token: AttenuatedCapabilityTokenPayload;
  action: string;
  args: RpcArgs;
  env: EnvT;
  ctx: ExecutionContext;
}

export interface RpcActionResult {
  ok: boolean;
  status: number;
  code?: string;
  error?: string;
  data?: unknown;
  meta?: {
    service: string;
    action: string;
    tenant_id: string;
    principal: string;
    trace_id: string;
    hop_count: number;
    remaining_budget: number;
  };
}

export type RpcActionHandler<
  EnvT extends Record<string, unknown> = Record<string, unknown>,
> = (context: RpcActionContext<EnvT>) => Promise<unknown> | unknown;

const TOKEN_PREFIX = "drpc1";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

const IDENT_VALUE_RE = /^[a-zA-Z0-9_.:/@-]{1,128}$/;
const SERVICE_NAME_RE = /^[a-z][a-z0-9-]{1,62}$/;
const SCOPE_RE = /^[a-zA-Z0-9_.:/*-]{1,128}$/;
const ACTION_RE = /^[a-zA-Z][a-zA-Z0-9_.:/-]{0,127}$/;

const B64URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64URL_LUT = new Int16Array(128).fill(-1);
for (let i = 0; i < B64URL_ALPHABET.length; i++) {
  B64URL_LUT[B64URL_ALPHABET.charCodeAt(i)] = i;
}

const hmacKeyCache = new Map<string, Promise<CryptoKey>>();
const MAX_HMAC_KEY_CACHE = 16;

function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  let i = 0;
  while (i + 2 < len) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63] +
      B64URL_ALPHABET[(n >>> 12) & 63] +
      B64URL_ALPHABET[(n >>> 6) & 63] +
      B64URL_ALPHABET[n & 63];
    i += 3;
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i];
    out += B64URL_ALPHABET[(n >>> 2) & 63] + B64URL_ALPHABET[(n << 4) & 63];
  } else if (rem === 2) {
    const n = (bytes[i] << 8) | bytes[i + 1];
    out +=
      B64URL_ALPHABET[(n >>> 10) & 63] +
      B64URL_ALPHABET[(n >>> 4) & 63] +
      B64URL_ALPHABET[(n << 2) & 63];
  }
  return out;
}

function decodeBase64Url(input: string): Uint8Array | null {
  const len = input.length;
  if (len === 0 || len % 4 === 1) return null;

  const outLen = Math.floor((len * 3) / 4);
  const out = new Uint8Array(outLen);
  let outPos = 0;
  let i = 0;

  while (i + 3 < len) {
    const c0 = input.charCodeAt(i);
    const c1 = input.charCodeAt(i + 1);
    const c2 = input.charCodeAt(i + 2);
    const c3 = input.charCodeAt(i + 3);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return null;
    const v0 = B64URL_LUT[c0];
    const v1 = B64URL_LUT[c1];
    const v2 = B64URL_LUT[c2];
    const v3 = B64URL_LUT[c3];
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outPos++] = (n >>> 16) & 0xff;
    out[outPos++] = (n >>> 8) & 0xff;
    out[outPos++] = n & 0xff;
    i += 4;
  }

  const rem = len - i;
  if (rem === 2) {
    const c0 = input.charCodeAt(i);
    const c1 = input.charCodeAt(i + 1);
    if (c0 >= 128 || c1 >= 128) return null;
    const v0 = B64URL_LUT[c0];
    const v1 = B64URL_LUT[c1];
    if (v0 < 0 || v1 < 0) return null;
    // Reject non-canonical trailing bits
    if ((v1 & 0x0f) !== 0) return null;
    out[outPos++] = ((v0 << 2) | (v1 >>> 4)) & 0xff;
  } else if (rem === 3) {
    const c0 = input.charCodeAt(i);
    const c1 = input.charCodeAt(i + 1);
    const c2 = input.charCodeAt(i + 2);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128) return null;
    const v0 = B64URL_LUT[c0];
    const v1 = B64URL_LUT[c1];
    const v2 = B64URL_LUT[c2];
    if (v0 < 0 || v1 < 0 || v2 < 0) return null;
    // Reject non-canonical trailing bits
    if ((v2 & 0x03) !== 0) return null;
    const n = (v0 << 12) | (v1 << 6) | v2;
    out[outPos++] = (n >>> 10) & 0xff;
    out[outPos++] = (n >>> 2) & 0xff;
  }

  return out;
}

function getHmacKey(secret: string): Promise<CryptoKey> {
  let cached = hmacKeyCache.get(secret);
  if (!cached) {
    cached = crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign", "verify"]
    );
    if (hmacKeyCache.size >= MAX_HMAC_KEY_CACHE) {
      hmacKeyCache.clear();
    }
    hmacKeyCache.set(secret, cached);
  }
  return cached;
}

function validatePayloadShape(
  raw: unknown
): { ok: true; payload: AttenuatedCapabilityTokenPayload } | { ok: false; code: string; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Capability token payload must be an object" };
  }
  const p = raw as Record<string, unknown>;
  if (p.v !== 1) {
    return { ok: false, code: "RPC_TOKEN_INVALID_VERSION", error: "Unsupported capability token version" };
  }
  if (typeof p.tenant_id !== "string" || !IDENT_VALUE_RE.test(p.tenant_id)) {
    return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Invalid or missing tenant_id" };
  }
  if (typeof p.principal !== "string" || !IDENT_VALUE_RE.test(p.principal)) {
    return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Invalid or missing principal" };
  }
  if (!Array.isArray(p.scopes) || p.scopes.length > 64) {
    return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Invalid scopes array" };
  }
  const scopes: string[] = [];
  const seenScopes = new Set<string>();
  for (const s of p.scopes) {
    if (typeof s !== "string" || !SCOPE_RE.test(s)) {
      return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Invalid scope entry in capability token" };
    }
    if (!seenScopes.has(s)) {
      seenScopes.add(s);
      scopes.push(s);
    }
  }
  if (typeof p.remaining_budget !== "number" || !Number.isSafeInteger(p.remaining_budget)) {
    return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "remaining_budget must be a safe integer" };
  }
  if (typeof p.hop_count !== "number" || !Number.isSafeInteger(p.hop_count)) {
    return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "hop_count must be a safe integer" };
  }
  if (typeof p.max_hops !== "number" || !Number.isSafeInteger(p.max_hops) || p.max_hops < 0 || p.max_hops > 64) {
    return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "max_hops must be an integer in 0..64" };
  }
  if (typeof p.trace_id !== "string" || !IDENT_VALUE_RE.test(p.trace_id)) {
    return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Invalid or missing trace_id" };
  }
  if (typeof p.caller_service !== "string" || !SERVICE_NAME_RE.test(p.caller_service)) {
    return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Invalid or missing caller_service" };
  }
  if (typeof p.target_service !== "string" || !SERVICE_NAME_RE.test(p.target_service)) {
    return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Invalid or missing target_service" };
  }
  if (typeof p.exp_ms !== "number" || !Number.isSafeInteger(p.exp_ms) || p.exp_ms <= 0) {
    return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "exp_ms must be a positive safe integer" };
  }

  return {
    ok: true,
    payload: {
      v: 1,
      tenant_id: p.tenant_id,
      principal: p.principal,
      scopes,
      remaining_budget: p.remaining_budget,
      hop_count: p.hop_count,
      max_hops: p.max_hops,
      trace_id: p.trace_id,
      caller_service: p.caller_service,
      target_service: p.target_service,
      exp_ms: p.exp_ms,
    },
  };
}

/**
 * Issues a Web Crypto HMAC-SHA256 signed base64url envelope:
 *   `drpc1.<payloadB64>.<sigB64>`
 */
export async function issueAttenuatedRpcToken(
  secret: string,
  payload: AttenuatedCapabilityTokenPayload
): Promise<string> {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("[RPC_SECRET_MISSING] Non-empty HMAC secret is required to issue capability tokens");
  }
  const checked = validatePayloadShape(payload);
  if (!checked.ok) {
    throw new Error(`[${checked.code}] ${checked.error}`);
  }
  const p = checked.payload;
  if (p.remaining_budget < 0) {
    throw new Error("[RPC_BUDGET_EXHAUSTED] Cannot issue capability token with negative remaining_budget");
  }
  if (p.hop_count < 0 || p.hop_count > p.max_hops) {
    throw new Error(
      `[RPC_HOP_LIMIT_EXCEEDED] hop_count (${p.hop_count}) must be within 0..${p.max_hops}`
    );
  }

  const canonicalJson = JSON.stringify(p);
  const payloadB64 = encodeBase64Url(encoder.encode(canonicalJson));
  const signingInput = `${TOKEN_PREFIX}.${payloadB64}`;
  const key = await getHmacKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  const sigB64 = encodeBase64Url(new Uint8Array(sigBuf));
  return `${signingInput}.${sigB64}`;
}

/**
 * Verifies a `drpc1.<payloadB64>.<sigB64>` capability token using constant-time
 * Web Crypto HMAC-SHA256 verification before trusting any payload claims.
 */
export async function verifyAttenuatedRpcToken(
  secret: string,
  token: string,
  expectedTargetService?: string,
  nowMs?: number
): Promise<VerifyAttenuatedRpcTokenResult> {
  if (typeof secret !== "string" || secret.length === 0) {
    return { ok: false, code: "RPC_SECRET_MISSING", error: "RPC capability secret is not configured" };
  }
  if (typeof token !== "string" || token.length === 0) {
    return { ok: false, code: "RPC_TOKEN_MALFORMED", error: "Capability token is empty" };
  }
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX || !parts[1] || !parts[2]) {
    return {
      ok: false,
      code: "RPC_TOKEN_MALFORMED",
      error: "Capability token must use envelope format drpc1.<payloadB64>.<sigB64>",
    };
  }

  const sigBytes = decodeBase64Url(parts[2]);
  if (!sigBytes || sigBytes.length !== 32) {
    return { ok: false, code: "RPC_TOKEN_MALFORMED", error: "Invalid HMAC-SHA256 signature encoding" };
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  const key = await getHmacKey(secret);
  const sigValid = await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(signingInput));
  if (!sigValid) {
    return {
      ok: false,
      code: "RPC_TOKEN_INVALID_SIGNATURE",
      error: "Capability token HMAC-SHA256 signature verification failed",
    };
  }

  const payloadBytes = decodeBase64Url(parts[1]);
  if (!payloadBytes) {
    return { ok: false, code: "RPC_TOKEN_MALFORMED", error: "Invalid base64url payload encoding" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decoder.decode(payloadBytes));
  } catch {
    return { ok: false, code: "RPC_TOKEN_MALFORMED", error: "Capability token payload is not valid UTF-8 JSON" };
  }

  const checked = validatePayloadShape(parsed);
  if (!checked.ok) {
    return checked;
  }
  const payload = checked.payload;

  const now = nowMs ?? Date.now();
  if (!Number.isFinite(now) || now >= payload.exp_ms) {
    return {
      ok: false,
      code: "RPC_TOKEN_EXPIRED",
      error: `Capability token expired at ${payload.exp_ms} (now=${now})`,
    };
  }
  if (payload.hop_count < 0 || payload.hop_count > payload.max_hops) {
    return {
      ok: false,
      code: "RPC_HOP_LIMIT_EXCEEDED",
      error: `Capability token hop_count (${payload.hop_count}) exceeds max_hops (${payload.max_hops})`,
    };
  }
  if (payload.remaining_budget < 0) {
    return {
      ok: false,
      code: "RPC_BUDGET_EXHAUSTED",
      error: `Capability token remaining_budget (${payload.remaining_budget}) is negative`,
    };
  }
  if (
    expectedTargetService !== undefined &&
    expectedTargetService !== "" &&
    payload.target_service !== expectedTargetService
  ) {
    return {
      ok: false,
      code: "RPC_TARGET_MISMATCH",
      error: `Capability token target_service '${payload.target_service}' does not match expected '${expectedTargetService}'`,
    };
  }

  return { ok: true, payload };
}

/**
 * Monotonically attenuates an existing capability token for the next zero-hop RPC call.
 *
 * Hard-fails on:
 * - invalid / tampered / expired parent token
 * - ANY scope in `narrowedScopes` not present in parent's `scopes` (zero privilege escalation)
 * - `maxBudget > parent.remaining_budget` or negative/non-integer budget
 * - `parent.hop_count + 1 > parent.max_hops`
 * - invalid `targetService` or non-positive `ttlMs`
 *
 * Preserves exact `tenant_id`, `principal`, and `trace_id`, and increments `hop_count` by 1.
 */
export async function attenuateRpcToken(
  secret: string,
  parentToken: string,
  opts: AttenuateRpcTokenOptions
): Promise<string> {
  const verified = await verifyAttenuatedRpcToken(secret, parentToken, undefined, opts.nowMs);
  if (!verified.ok) {
    throw new Error(`[${verified.code}] Cannot attenuate invalid parent token: ${verified.error}`);
  }
  const parent = verified.payload;

  if (typeof opts.targetService !== "string" || !SERVICE_NAME_RE.test(opts.targetService)) {
    throw new Error(
      `[RPC_INVALID_TARGET] Invalid targetService '${String(opts.targetService)}' (must match ^[a-z][a-z0-9-]{1,62}$)`
    );
  }
  if (!Array.isArray(opts.narrowedScopes)) {
    throw new Error("[RPC_INVALID_SCOPES] narrowedScopes must be an array of scope strings");
  }

  const parentScopes = new Set(parent.scopes);
  const dedupedNarrowed: string[] = [];
  const seenNarrowed = new Set<string>();
  for (const scope of opts.narrowedScopes) {
    if (typeof scope !== "string" || !SCOPE_RE.test(scope)) {
      throw new Error(`[RPC_INVALID_SCOPES] Invalid narrowed scope '${String(scope)}'`);
    }
    if (!parentScopes.has(scope)) {
      throw new Error(
        `[RPC_SCOPE_ESCALATION] Scope '${scope}' is not granted by parent token (parent scopes: ${parent.scopes.join(", ") || "<none>"})`
      );
    }
    if (!seenNarrowed.has(scope)) {
      seenNarrowed.add(scope);
      dedupedNarrowed.push(scope);
    }
  }

  let nextBudget = parent.remaining_budget;
  if (opts.maxBudget !== undefined) {
    if (typeof opts.maxBudget !== "number" || !Number.isSafeInteger(opts.maxBudget) || opts.maxBudget < 0) {
      throw new Error(
        `[RPC_BUDGET_INVALID] maxBudget must be a non-negative safe integer (got ${String(opts.maxBudget)})`
      );
    }
    if (opts.maxBudget > parent.remaining_budget) {
      throw new Error(
        `[RPC_BUDGET_ESCALATION] Requested maxBudget (${opts.maxBudget}) exceeds parent remaining_budget (${parent.remaining_budget})`
      );
    }
    nextBudget = opts.maxBudget;
  }

  const nextHopCount = parent.hop_count + 1;
  if (nextHopCount > parent.max_hops) {
    throw new Error(
      `[RPC_HOP_LIMIT_EXCEEDED] Attenuated hop_count (${nextHopCount}) exceeds max_hops (${parent.max_hops})`
    );
  }

  const now = opts.nowMs ?? Date.now();
  let nextExpMs = parent.exp_ms;
  if (opts.ttlMs !== undefined) {
    if (typeof opts.ttlMs !== "number" || !Number.isSafeInteger(opts.ttlMs) || opts.ttlMs <= 0) {
      throw new Error(`[RPC_TTL_INVALID] ttlMs must be a positive safe integer (got ${String(opts.ttlMs)})`);
    }
    nextExpMs = Math.min(parent.exp_ms, now + opts.ttlMs);
  }
  if (now >= nextExpMs) {
    throw new Error(`[RPC_TOKEN_EXPIRED] Resulting attenuated token is already expired (${nextExpMs} <= ${now})`);
  }

  const callerService = opts.callerService ?? parent.target_service;
  if (!SERVICE_NAME_RE.test(callerService)) {
    throw new Error(`[RPC_INVALID_CALLER] Invalid callerService '${callerService}'`);
  }

  return issueAttenuatedRpcToken(secret, {
    v: 1,
    tenant_id: parent.tenant_id,
    principal: parent.principal,
    scopes: dedupedNarrowed,
    remaining_budget: nextBudget,
    hop_count: nextHopCount,
    max_hops: parent.max_hops,
    trace_id: parent.trace_id,
    caller_service: callerService,
    target_service: opts.targetService,
    exp_ms: nextExpMs,
  });
}

/**
 * Zero-hop Cloudflare Workers RPC entrypoint (`WorkerEntrypoint`) that enforces
 * attenuated Web Crypto HMAC-SHA256 capability token verification before dispatching
 * any capability action.
 */
export class DrippyRpcEntrypoint<
  EnvT extends Record<string, unknown> = Record<string, unknown>,
> extends WorkerEntrypoint<EnvT> {
  protected readonly actionHandlers = new Map<string, RpcActionHandler<EnvT>>();

  protected registerAction(action: string, handler: RpcActionHandler<EnvT>): void {
    this.actionHandlers.set(action, handler);
  }

  protected serviceName(): string {
    const raw = this.env.DRIPPY_SERVICE_NAME;
    return typeof raw === "string" ? raw : "";
  }

  protected rpcSecret(): string {
    const rpcSec = this.env.DRIPPY_RPC_SECRET;
    if (typeof rpcSec === "string" && rpcSec.length > 0) return rpcSec;
    const approvalSec = this.env.DRIPPY_APPROVAL_SECRET;
    if (typeof approvalSec === "string" && approvalSec.length > 0) return approvalSec;
    return "";
  }

  protected async resolveRpcSecret(): Promise<string> {
    const sync = this.rpcSecret();
    if (sync) return sync;
    for (const key of ["DRIPPY_RPC_SECRET", "DRIPPY_APPROVAL_SECRET"]) {
      const val = this.env[key];
      if (val && typeof (val as { get?: unknown }).get === "function") {
        const resolved = await (val as { get(): Promise<string> }).get();
        if (typeof resolved === "string" && resolved.length > 0) return resolved;
      }
    }
    if (this.env.DRIPPY_DEV_MODE === "true") {
      return "drippy_local_dev_hmac_secret_do_not_use_in_prod";
    }
    return "";
  }

  protected requiredScopeForAction(_action: string): string | null {
    return null;
  }

  protected actionCost(_action: string): number {
    return 1;
  }

  protected async dispatchAction(context: RpcActionContext<EnvT>): Promise<unknown> {
    const handler = this.actionHandlers.get(context.action);
    if (!handler) {
      throw Object.assign(new Error(`Unknown RPC capability action '${context.action}'`), {
        code: "RPC_ACTION_NOT_FOUND",
        status: 404,
      });
    }
    return handler(context);
  }

  async invokeCapability(
    token: string,
    action: string,
    args: Record<string, string | number | boolean | null | object>
  ): Promise<RpcActionResult> {
    const secret = await this.resolveRpcSecret();
    if (!secret) {
      return {
        ok: false,
        status: 500,
        code: "RPC_SECRET_MISSING",
        error: "DRIPPY_RPC_SECRET (or DRIPPY_APPROVAL_SECRET) is required for zero-hop RPC dispatch",
      };
    }

    const expectedService = this.serviceName().trim();
    if (!expectedService) {
      return {
        ok: false,
        status: 500,
        code: "RPC_SERVICE_NAME_MISSING",
        error: "DRIPPY_SERVICE_NAME is required on target Worker for fail-closed RPC target verification",
      };
    }
    const verified = await verifyAttenuatedRpcToken(
      secret,
      token,
      expectedService
    );
    if (!verified.ok) {
      const status =
        verified.code === "RPC_TARGET_MISMATCH" || verified.code === "RPC_HOP_LIMIT_EXCEEDED"
          ? 403
          : verified.code === "RPC_BUDGET_EXHAUSTED"
            ? 429
            : 401;
      return {
        ok: false,
        status,
        code: verified.code,
        error: verified.error,
      };
    }

    if (typeof action !== "string" || !ACTION_RE.test(action)) {
      return {
        ok: false,
        status: 400,
        code: "RPC_INVALID_ACTION",
        error: `Invalid capability action '${String(action)}'`,
      };
    }

    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return {
        ok: false,
        status: 400,
        code: "RPC_INVALID_ARGS",
        error: "RPC capability args must be a plain object",
      };
    }

    const payload = verified.payload;
    const reqScope = this.requiredScopeForAction(action);
    if (reqScope !== null && !payload.scopes.includes(reqScope)) {
      return {
        ok: false,
        status: 403,
        code: "RPC_SCOPE_DENIED",
        error: `Capability token lacks required scope '${reqScope}' for action '${action}'`,
      };
    }

    const cost = this.actionCost(action);
    if (cost < 0 || !Number.isSafeInteger(cost) || payload.remaining_budget < cost) {
      return {
        ok: false,
        status: 429,
        code: "RPC_BUDGET_EXHAUSTED",
        error: `Remaining capability budget (${payload.remaining_budget}) is insufficient for action '${action}' (cost=${cost})`,
      };
    }

    try {
      const data = await this.dispatchAction({
        token: payload,
        action,
        args,
        env: this.env,
        ctx: this.ctx,
      });
      return {
        ok: true,
        status: 200,
        data,
        meta: {
          service: payload.target_service,
          action,
          tenant_id: payload.tenant_id,
          principal: payload.principal,
          trace_id: payload.trace_id,
          hop_count: payload.hop_count,
          remaining_budget: payload.remaining_budget - cost,
        },
      };
    } catch (err: unknown) {
      const e = err as { code?: unknown; status?: unknown; message?: unknown };
      const code = typeof e?.code === "string" ? e.code : "RPC_DISPATCH_ERROR";
      const status = typeof e?.status === "number" ? e.status : 500;
      const message = typeof e?.message === "string" ? e.message : String(err);
      return { ok: false, status, code, error: message };
    }
  }
}
