/**
 * Zero-hop Cloudflare Service Bindings + Workers RPC (`WorkerEntrypoint`)
 * with Attenuated Web Crypto HMAC-SHA256 Capability Tokens & Blood `drippy_rpc_policy`.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import { PROTOCOL, assertExhaustive, type RpcAttenuationResult } from "./blood-abi.generated";
import { getActivePrintedPolicyKernel, type RpcPolicyFrameInput } from "./wasm-bridge-core";

export type RpcExecutionMode = "execute" | "preview" | "simulate";

export interface ApprovedRpcOperation {
  readonly method: string;
  readonly pathPattern: string;
  readonly scopes?: readonly string[] | undefined;
  readonly allowedCallers?: readonly string[] | undefined;
}

export interface AttenuatedCapabilityTokenPayload {
  v: 1 | 2;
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
  operation_id?: string | undefined;
  span_id?: string | undefined;
  parent_span_id?: string | null | undefined;
  mode?: RpcExecutionMode | undefined;
  method?: string | undefined;
  verified_profile?: boolean | undefined;
}

export interface AttenuateRpcTokenOptions {
  targetService: string;
  narrowedScopes: string[];
  maxBudget?: number | undefined;
  ttlMs?: number | undefined;
  callerService?: string | undefined;
  nowMs?: number | undefined;
  method?: string | undefined;
  mode?: RpcExecutionMode | undefined;
  spanId?: string | undefined;
  parentSpanId?: string | null | undefined;
  operationId?: string | undefined;
  verifiedProfile?: boolean | undefined;
  maxHops?: number | undefined;
}

export type VerifyAttenuatedRpcTokenResult =
  | { ok: true; payload: AttenuatedCapabilityTokenPayload }
  | { ok: false; code: string; error: string };
export type RpcArgValue = string | number | boolean | null | object;
export type RpcArgs = Record<string, RpcArgValue>;
export type RpcResultData = RpcArgValue | RpcArgValue[];

export interface FabricRpcEnv {
  DRIPPY_SERVICE_NAME?: string | undefined;
  DRIPPY_PROFILE?: string | undefined;
  DRIPPY_RPC_SECRET?: string | undefined;
  DRIPPY_FABRIC_RPC_SECRET?: string | undefined;
  BLOODWORKER_APPROVAL_SECRET?: string | undefined;
  DRIPPY_APPROVAL_SECRET?: string | undefined;
  BLOODWORKER_DEV_MODE?: string | undefined;
  DRIPPY_DEV_MODE?: string | undefined;
  [key: string]: unknown;
}

export interface RpcActionContext<EnvT extends Record<string, unknown> = FabricRpcEnv> {
  token: AttenuatedCapabilityTokenPayload;
  action: string;
  args: RpcArgs;
  env: EnvT;
  ctx: ExecutionContext;
  idempotencyKey?: string | undefined;
}

export interface RpcActionResultMeta {
  service: string;
  action: string;
  tenant_id: string;
  principal: string;
  trace_id: string;
  hop_count: number;
  remaining_budget: number;
  operation_id?: string | undefined;
  span_id?: string | undefined;
  parent_span_id?: string | null | undefined;
  mode?: RpcExecutionMode | undefined;
  method?: string | undefined;
}

export interface RpcActionResult {
  ok: boolean;
  status: number;
  code?: string | undefined;
  error?: string | undefined;
  data?: RpcResultData | undefined;
  meta?: RpcActionResultMeta | undefined;
}

export type RpcActionHandler<EnvT extends Record<string, unknown> = FabricRpcEnv> = (
  context: RpcActionContext<EnvT>
) => Promise<unknown> | unknown;
export interface RpcPolicyKernel {
  evalRpcPolicy(input: RpcPolicyFrameInput): RpcAttenuationResult | null;
}

let registeredRpcKernel: RpcPolicyKernel | null = null;
export function registerRpcPolicyKernel(kernel: RpcPolicyKernel | null): void {
  registeredRpcKernel = kernel;
}
function resolveRpcKernel(): RpcPolicyKernel | null {
  return registeredRpcKernel ?? getActivePrintedPolicyKernel();
}

const TOKEN_PREFIX = "drpc1";
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const IDENT_VALUE_RE = /^[a-zA-Z0-9_.:/@-]{1,128}$/;
const SERVICE_NAME_RE = /^[a-z][a-z0-9-]{1,62}$/;
const SCOPE_RE = /^[a-zA-Z0-9_.:/*-]{1,128}$/;
const ACTION_RE = /^\/?[a-zA-Z][a-zA-Z0-9_.:/-]{0,126}$/;
const VALID_RPC_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const MUTATING_RPC_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const IDEMP_KEY_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const VALID_RPC_MODES = new Set<RpcExecutionMode>(["execute", "preview", "simulate"]);
const warnedMissingAllowlist = new Set<string>();

function warnMissingAllowedCallers(service: string, method: string, action: string): void {
  const key = `${service}\0${method}\0${action}`;
  if (warnedMissingAllowlist.has(key)) return;
  if (warnedMissingAllowlist.size >= 256) warnedMissingAllowlist.clear();
  warnedMissingAllowlist.add(key);
  console.warn(
    `[DrippyRPC] WARNING: operation '${method} ${action}' on legacy service '${service}' omits allowedCallers; allowing caller for backward compatibility. Set allowedCallers or profile="verified" to enforce caller-bound RPC.`
  );
}

export function formatAutoRpcIdempotencyKey(
  operationId: string | undefined,
  spanId: string | undefined
): string | null {
  if (typeof operationId !== "string" || typeof spanId !== "string") return null;
  const cleanOp = operationId.trim().replace(/[^a-zA-Z0-9._:-]/g, "_");
  const cleanSpan = spanId.trim().replace(/[^a-zA-Z0-9._:-]/g, "_");
  if (!cleanOp || !cleanSpan) return null;
  let key = `rpc:${cleanOp}:${cleanSpan}`;
  if (key.length > 128) {
    const opPart = cleanOp.slice(0, 60);
    const spanBudget = Math.max(1, 128 - 5 - opPart.length);
    key = `rpc:${opPart}:${cleanSpan.slice(-spanBudget)}`;
  }
  return IDEMP_KEY_RE.test(key) ? key : null;
}

export function resolveRpcIdempotencyKey(
  method: string,
  payload: Pick<AttenuatedCapabilityTokenPayload, "operation_id" | "span_id">,
  explicitKey?: string | undefined
): string | null {
  if (typeof explicitKey === "string") {
    const trimmed = explicitKey.trim();
    if (trimmed.length > 0 && IDEMP_KEY_RE.test(trimmed)) {
      return trimmed;
    }
  }
  if (!MUTATING_RPC_METHODS.has(method.trim().toUpperCase())) return null;
  return formatAutoRpcIdempotencyKey(payload.operation_id, payload.span_id);
}

export function generateRpcSpanId(): string {
  return `sp_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function normalizeRpcPath(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const qIdx = raw.indexOf("?");
  const noQuery = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const trimmed = noQuery.trim();
  if (!trimmed || trimmed.includes("..") || trimmed.includes("//")) return null;
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withSlash.length > 1 && withSlash.endsWith("/") ? withSlash.slice(0, -1) : withSlash;
}

/**
 * Matches an RPC action path (e.g. `/v1/tenants/acme/transfers` or `v1/tenants/acme/transfers`)
 * against a declared BloodSpec route pattern (e.g. `/v1/tenants/{tenant_id}/transfers`).
 */
export function matchRpcPathPattern(pattern: string, actionPath: string): boolean {
  const normPat = normalizeRpcPath(pattern);
  const normAct = normalizeRpcPath(actionPath);
  if (normPat === null || normAct === null) return false;
  if (normPat === normAct) return true;
  const patSegs = normPat === "/" ? [] : normPat.slice(1).split("/");
  const actSegs = normAct === "/" ? [] : normAct.slice(1).split("/");
  if (patSegs.length !== actSegs.length) return false;
  for (let i = 0; i < patSegs.length; i++) {
    const pSeg = patSegs[i]!;
    const aSeg = actSegs[i]!;
    if (pSeg.startsWith("{") && pSeg.endsWith("}") && pSeg.length > 2) {
      if (aSeg.length === 0) return false;
      continue;
    }
    if (pSeg !== aSeg) return false;
  }
  return true;
}

const B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const B64URL_LUT = new Int16Array(128).fill(-1);
for (let i = 0; i < B64URL_ALPHABET.length; i++) B64URL_LUT[B64URL_ALPHABET.charCodeAt(i)] = i;

const hmacKeyCache = new Map<string, Promise<CryptoKey>>();

function encodeBase64Url(bytes: Uint8Array): string {
  let out = "";
  const len = bytes.length;
  let i = 0;
  while (i + 2 < len) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out +=
      B64URL_ALPHABET[(n >>> 18) & 63]! +
      B64URL_ALPHABET[(n >>> 12) & 63]! +
      B64URL_ALPHABET[(n >>> 6) & 63]! +
      B64URL_ALPHABET[n & 63]!;
    i += 3;
  }
  const rem = len - i;
  if (rem === 1) {
    const n = bytes[i]!;
    out += B64URL_ALPHABET[(n >>> 2) & 63]! + B64URL_ALPHABET[(n << 4) & 63]!;
  } else if (rem === 2) {
    const n = (bytes[i]! << 8) | bytes[i + 1]!;
    out +=
      B64URL_ALPHABET[(n >>> 10) & 63]! +
      B64URL_ALPHABET[(n >>> 4) & 63]! +
      B64URL_ALPHABET[(n << 2) & 63]!;
  }
  return out;
}

function decodeBase64Url(input: string): Uint8Array | null {
  const len = input.length;
  if (len === 0 || len % 4 === 1) return null;
  const out = new Uint8Array(Math.floor((len * 3) / 4));
  let outPos = 0;
  let i = 0;
  while (i + 3 < len) {
    const c0 = input.charCodeAt(i),
      c1 = input.charCodeAt(i + 1),
      c2 = input.charCodeAt(i + 2),
      c3 = input.charCodeAt(i + 3);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128 || c3 >= 128) return null;
    const v0 = B64URL_LUT[c0]!,
      v1 = B64URL_LUT[c1]!,
      v2 = B64URL_LUT[c2]!,
      v3 = B64URL_LUT[c3]!;
    if (v0 < 0 || v1 < 0 || v2 < 0 || v3 < 0) return null;
    const n = (v0 << 18) | (v1 << 12) | (v2 << 6) | v3;
    out[outPos++] = (n >>> 16) & 0xff;
    out[outPos++] = (n >>> 8) & 0xff;
    out[outPos++] = n & 0xff;
    i += 4;
  }
  const rem = len - i;
  if (rem === 2) {
    const c0 = input.charCodeAt(i),
      c1 = input.charCodeAt(i + 1);
    if (c0 >= 128 || c1 >= 128) return null;
    const v0 = B64URL_LUT[c0]!,
      v1 = B64URL_LUT[c1]!;
    if (v0 < 0 || v1 < 0 || (v1 & 0x0f) !== 0) return null;
    out[outPos++] = ((v0 << 2) | (v1 >>> 4)) & 0xff;
  } else if (rem === 3) {
    const c0 = input.charCodeAt(i),
      c1 = input.charCodeAt(i + 1),
      c2 = input.charCodeAt(i + 2);
    if (c0 >= 128 || c1 >= 128 || c2 >= 128) return null;
    const v0 = B64URL_LUT[c0]!,
      v1 = B64URL_LUT[c1]!,
      v2 = B64URL_LUT[c2]!;
    if (v0 < 0 || v1 < 0 || v2 < 0 || (v2 & 0x03) !== 0) return null;
    const n = (v0 << 12) | (v1 << 6) | v2;
    out[outPos++] = (n >>> 10) & 0xff;
    out[outPos++] = (n >>> 2) & 0xff;
  }
  return out;
}

function getHmacKey(secret: string): Promise<CryptoKey> {
  let cached = hmacKeyCache.get(secret);
  if (!cached) {
    cached = crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [
      "sign",
      "verify",
    ]);
    if (hmacKeyCache.size >= 16) hmacKeyCache.clear();
    hmacKeyCache.set(secret, cached);
  }
  return cached;
}

function validatePayloadShape(raw: unknown): VerifyAttenuatedRpcTokenResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Capability token payload must be an object" };
  }
  const p = raw as Record<string, unknown>;
  if (p.v !== 1 && p.v !== 2) {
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

  let operation_id: string | undefined;
  if (p.operation_id !== undefined) {
    if (typeof p.operation_id !== "string" || !IDENT_VALUE_RE.test(p.operation_id)) {
      return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Invalid operation_id in capability token" };
    }
    operation_id = p.operation_id;
  }

  let span_id: string | undefined;
  if (p.span_id !== undefined) {
    if (typeof p.span_id !== "string" || !IDENT_VALUE_RE.test(p.span_id)) {
      return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Invalid span_id in capability token" };
    }
    span_id = p.span_id;
  }

  let parent_span_id: string | null | undefined;
  if (p.parent_span_id !== undefined) {
    if (p.parent_span_id === null) {
      parent_span_id = null;
    } else if (typeof p.parent_span_id === "string" && IDENT_VALUE_RE.test(p.parent_span_id)) {
      parent_span_id = p.parent_span_id;
    } else {
      return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Invalid parent_span_id in capability token" };
    }
  }

  let mode: RpcExecutionMode | undefined;
  if (p.mode !== undefined) {
    if (typeof p.mode !== "string" || !VALID_RPC_MODES.has(p.mode as RpcExecutionMode)) {
      return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Invalid mode in capability token" };
    }
    mode = p.mode as RpcExecutionMode;
  }

  let method: string | undefined;
  if (p.method !== undefined) {
    if (typeof p.method !== "string") {
      return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "Invalid method in capability token" };
    }
    const upper = p.method.trim().toUpperCase();
    if (!VALID_RPC_METHODS.has(upper)) {
      return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: `Unsupported HTTP method '${p.method}' in capability token` };
    }
    method = upper;
  }

  let verified_profile: boolean | undefined;
  if (p.verified_profile !== undefined) {
    if (typeof p.verified_profile !== "boolean") {
      return { ok: false, code: "RPC_TOKEN_INVALID_PAYLOAD", error: "verified_profile must be a boolean" };
    }
    verified_profile = p.verified_profile;
  }

  const payload: AttenuatedCapabilityTokenPayload = {
    v: p.v,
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
    ...(operation_id !== undefined ? { operation_id } : {}),
    ...(span_id !== undefined ? { span_id } : {}),
    ...(parent_span_id !== undefined ? { parent_span_id } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(method !== undefined ? { method } : {}),
    ...(verified_profile !== undefined ? { verified_profile } : {}),
  };

  return { ok: true, payload };
}

function evaluateRpcValidationDecision(
  payload: AttenuatedCapabilityTokenPayload,
  expectedTargetService: string | undefined,
  now: number
): RpcAttenuationResult {
  if (!Number.isFinite(now) || now >= payload.exp_ms) {
    return {
      kind: "deny",
      status: PROTOCOL.UNAUTHORIZED,
      code: "RPC_TOKEN_EXPIRED",
      error: `Capability token expired at ${payload.exp_ms} (now=${now})`,
    };
  }
  if (payload.hop_count < 0 || payload.hop_count > payload.max_hops) {
    return {
      kind: "deny",
      status: PROTOCOL.FORBIDDEN,
      code: "RPC_HOP_LIMIT_EXCEEDED",
      error: `Capability token hop_count (${payload.hop_count}) exceeds max_hops (${payload.max_hops})`,
    };
  }
  if (payload.remaining_budget < 0) {
    return {
      kind: "deny",
      status: PROTOCOL.RATE_LIMITED,
      code: "RPC_BUDGET_EXHAUSTED",
      error: `Capability token remaining_budget (${payload.remaining_budget}) is negative`,
    };
  }
  const rpcKernel = resolveRpcKernel();
  if (rpcKernel) {
    const w = rpcKernel.evalRpcPolicy({
      op: 1,
      nowMs: now,
      parentExpMs: payload.exp_ms,
      parentBudget: payload.remaining_budget,
      reqBudget: 0,
      ttlMs: 0,
      parentHop: payload.hop_count,
      maxHops: payload.max_hops,
      tenantId: payload.tenant_id,
      principal: payload.principal,
      traceId: payload.trace_id,
      callerService: payload.caller_service,
      targetService: payload.target_service,
      expectedAndReqScope: `${expectedTargetService || payload.target_service}\n`,
      scopesPair: `${payload.scopes.join(",")}\n`,
    });
    if (w) return w;
  }
  if (expectedTargetService && payload.target_service !== expectedTargetService) {
    return {
      kind: "deny",
      status: PROTOCOL.FORBIDDEN,
      code: PROTOCOL.ERRORS.RPC_TARGET_MISMATCH,
      error: `Capability token target_service '${payload.target_service}' does not match expected '${expectedTargetService}'`,
    };
  }
  return {
    kind: "allow",
    scopes: payload.scopes,
    remainingBudget: payload.remaining_budget,
    nextHopCount: payload.hop_count,
    expMs: payload.exp_ms,
  };
}

function evaluateRpcAttenuationDecision(
  parent: AttenuatedCapabilityTokenPayload,
  opts: AttenuateRpcTokenOptions
): RpcAttenuationResult {
  if (typeof opts.targetService !== "string" || !SERVICE_NAME_RE.test(opts.targetService)) {
    return {
      kind: "deny",
      status: PROTOCOL.BAD_REQUEST,
      code: "RPC_INVALID_TARGET",
      error: `Invalid targetService '${String(opts.targetService)}' (must match ^[a-z][a-z0-9-]{1,62}$)`,
    };
  }
  if (!Array.isArray(opts.narrowedScopes)) {
    return {
      kind: "deny",
      status: PROTOCOL.BAD_REQUEST,
      code: "RPC_INVALID_SCOPES",
      error: "narrowedScopes must be an array of scope strings",
    };
  }
  if (opts.maxBudget !== undefined && (typeof opts.maxBudget !== "number" || !Number.isSafeInteger(opts.maxBudget) || opts.maxBudget < 0)) {
    return {
      kind: "deny",
      status: PROTOCOL.BAD_REQUEST,
      code: "RPC_BUDGET_INVALID",
      error: `maxBudget must be a non-negative safe integer (got ${String(opts.maxBudget)})`,
    };
  }
  if (opts.ttlMs !== undefined && (typeof opts.ttlMs !== "number" || !Number.isSafeInteger(opts.ttlMs) || opts.ttlMs <= 0)) {
    return {
      kind: "deny",
      status: PROTOCOL.BAD_REQUEST,
      code: "RPC_TTL_INVALID",
      error: `ttlMs must be a positive safe integer (got ${String(opts.ttlMs)})`,
    };
  }
  if (
    opts.maxHops !== undefined &&
    (typeof opts.maxHops !== "number" || !Number.isSafeInteger(opts.maxHops) || opts.maxHops < 0 || opts.maxHops > 64)
  ) {
    return {
      kind: "deny",
      status: PROTOCOL.BAD_REQUEST,
      code: "RPC_HOP_LIMIT_INVALID",
      error: `maxHops must be an integer in 0..64 (got ${String(opts.maxHops)})`,
    };
  }
  if (opts.method !== undefined && (typeof opts.method !== "string" || !VALID_RPC_METHODS.has(opts.method.trim().toUpperCase()))) {
    return {
      kind: "deny",
      status: PROTOCOL.BAD_REQUEST,
      code: "RPC_INVALID_METHOD",
      error: `Invalid HTTP method '${String(opts.method)}'`,
    };
  }
  if (opts.mode !== undefined && !VALID_RPC_MODES.has(opts.mode)) {
    return {
      kind: "deny",
      status: PROTOCOL.BAD_REQUEST,
      code: "RPC_INVALID_MODE",
      error: `Invalid RPC execution mode '${String(opts.mode)}'`,
    };
  }
  if (parent.mode === "preview" && opts.mode !== undefined && opts.mode !== "preview") {
    return {
      kind: "deny",
      status: PROTOCOL.FORBIDDEN,
      code: "RPC_MODE_ESCALATION",
      error: `Cannot escalate RPC execution mode from 'preview' to '${opts.mode}'`,
    };
  }
  if (parent.mode === "simulate" && opts.mode === "execute") {
    return {
      kind: "deny",
      status: PROTOCOL.FORBIDDEN,
      code: "RPC_MODE_ESCALATION",
      error: "Cannot escalate RPC execution mode from 'simulate' to 'execute'",
    };
  }

  const callerService = opts.callerService ?? parent.target_service;
  if (!SERVICE_NAME_RE.test(callerService)) {
    return {
      kind: "deny",
      status: PROTOCOL.BAD_REQUEST,
      code: "RPC_INVALID_CALLER",
      error: `Invalid callerService '${callerService}'`,
    };
  }

  const effectiveMaxHops = opts.maxHops !== undefined ? Math.min(parent.max_hops, opts.maxHops) : parent.max_hops;
  const now = opts.nowMs ?? Date.now();
  if (!Number.isFinite(now)) {
    return {
      kind: "deny",
      status: PROTOCOL.BAD_REQUEST,
      code: "RPC_TTL_INVALID",
      error: `nowMs must be a finite timestamp (got ${String(now)})`,
    };
  }

  const rpcKernel = resolveRpcKernel();
  if (rpcKernel && opts.narrowedScopes.every((s) => typeof s === "string" && SCOPE_RE.test(s))) {
    const w = rpcKernel.evalRpcPolicy({
      op: 2,
      nowMs: now,
      parentExpMs: parent.exp_ms,
      parentBudget: parent.remaining_budget,
      reqBudget: opts.maxBudget !== undefined ? opts.maxBudget : -1,
      ttlMs: opts.ttlMs !== undefined ? opts.ttlMs : 0,
      parentHop: parent.hop_count,
      maxHops: effectiveMaxHops,
      tenantId: parent.tenant_id,
      principal: parent.principal,
      traceId: parent.trace_id,
      callerService,
      targetService: opts.targetService,
      expectedAndReqScope: `${opts.targetService}\n`,
      scopesPair: `${parent.scopes.join(",")}\n${opts.narrowedScopes.join(",")}`,
    });
    if (w) return w;
  }

  const parentScopes = new Set(parent.scopes);
  const dedupedNarrowed: string[] = [];
  const seenNarrowed = new Set<string>();
  for (const scope of opts.narrowedScopes) {
    if (typeof scope !== "string" || !SCOPE_RE.test(scope)) {
      return { kind: "deny", status: PROTOCOL.BAD_REQUEST, code: "RPC_INVALID_SCOPES", error: `Invalid narrowed scope '${String(scope)}'` };
    }
    if (!parentScopes.has(scope)) {
      return {
        kind: "deny",
        status: PROTOCOL.FORBIDDEN,
        code: PROTOCOL.ERRORS.RPC_SCOPE_ESCALATION,
        error: `Scope '${scope}' is not granted by parent token (parent scopes: ${parent.scopes.join(", ") || "<none>"})`,
      };
    }
    if (!seenNarrowed.has(scope)) {
      seenNarrowed.add(scope);
      dedupedNarrowed.push(scope);
    }
  }
  const reqBudget = opts.maxBudget !== undefined ? opts.maxBudget : parent.remaining_budget;
  if (reqBudget > parent.remaining_budget) {
    return {
      kind: "deny",
      status: PROTOCOL.FORBIDDEN,
      code: PROTOCOL.ERRORS.RPC_BUDGET_ESCALATION,
      error: `Requested maxBudget (${reqBudget}) exceeds parent remaining_budget (${parent.remaining_budget})`,
    };
  }
  const nextHopCount = parent.hop_count + 1;
  if (nextHopCount > effectiveMaxHops) {
    return {
      kind: "deny",
      status: PROTOCOL.FORBIDDEN,
      code: "RPC_HOP_LIMIT_EXCEEDED",
      error: `Attenuated hop_count (${nextHopCount}) exceeds max_hops (${effectiveMaxHops})`,
    };
  }
  const nextExpMs = opts.ttlMs !== undefined ? Math.min(parent.exp_ms, now + opts.ttlMs) : parent.exp_ms;
  if (now >= nextExpMs) {
    return {
      kind: "deny",
      status: PROTOCOL.UNAUTHORIZED,
      code: "RPC_TOKEN_EXPIRED",
      error: `Resulting attenuated token is already expired (${nextExpMs} <= ${now})`,
    };
  }
  return { kind: "allow", scopes: dedupedNarrowed, remainingBudget: reqBudget, nextHopCount, expMs: nextExpMs };
}

export async function issueAttenuatedRpcToken(secret: string, payload: AttenuatedCapabilityTokenPayload): Promise<string> {
  if (typeof secret !== "string" || secret.length === 0) {
    throw new Error("[RPC_SECRET_MISSING] Non-empty HMAC secret is required to issue capability tokens");
  }
  const checked = validatePayloadShape(payload);
  if (!checked.ok) throw new Error(`[${checked.code}] ${checked.error}`);
  const p = checked.payload;
  if (p.remaining_budget < 0) {
    throw new Error("[RPC_BUDGET_EXHAUSTED] Cannot issue capability token with negative remaining_budget");
  }
  if (p.hop_count < 0 || p.hop_count > p.max_hops) {
    throw new Error(`[RPC_HOP_LIMIT_EXCEEDED] hop_count (${p.hop_count}) must be within 0..${p.max_hops}`);
  }
  const signingInput = `${TOKEN_PREFIX}.${encodeBase64Url(encoder.encode(JSON.stringify(p)))}`;
  const sigBuf = await crypto.subtle.sign("HMAC", await getHmacKey(secret), encoder.encode(signingInput));
  return `${signingInput}.${encodeBase64Url(new Uint8Array(sigBuf))}`;
}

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
    return { ok: false, code: "RPC_TOKEN_MALFORMED", error: "Capability token must use envelope format drpc1.<payloadB64>.<sigB64>" };
  }
  const sigBytes = decodeBase64Url(parts[2]);
  if (!sigBytes || sigBytes.length !== 32) {
    return { ok: false, code: "RPC_TOKEN_MALFORMED", error: "Invalid HMAC-SHA256 signature encoding" };
  }
  const sigValid = await crypto.subtle.verify(
    "HMAC",
    await getHmacKey(secret),
    sigBytes as BufferSource,
    encoder.encode(`${TOKEN_PREFIX}.${parts[1]}`)
  );
  if (!sigValid) {
    return { ok: false, code: "RPC_TOKEN_INVALID_SIGNATURE", error: "Capability token HMAC-SHA256 signature verification failed" };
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
  if (!checked.ok) return checked;
  const decision = evaluateRpcValidationDecision(checked.payload, expectedTargetService, nowMs ?? Date.now());
  switch (decision.kind) {
    case "allow":
      return { ok: true, payload: checked.payload };
    case "deny":
      return { ok: false, code: decision.code, error: decision.error };
    default:
      return assertExhaustive(decision, "RpcAttenuationResult");
  }
}

export async function attenuateRpcToken(secret: string, parentToken: string, opts: AttenuateRpcTokenOptions): Promise<string> {
  const verified = await verifyAttenuatedRpcToken(secret, parentToken, undefined, opts.nowMs);
  if (!verified.ok) throw new Error(`[${verified.code}] Cannot attenuate invalid parent token: ${verified.error}`);
  const parent = verified.payload;
  const decision = evaluateRpcAttenuationDecision(parent, opts);
  switch (decision.kind) {
    case "allow": {
      const effectiveMaxHops = opts.maxHops !== undefined ? Math.min(parent.max_hops, opts.maxHops) : parent.max_hops;
      const operationId = parent.operation_id ?? opts.operationId;
      const parentSpanId = opts.parentSpanId !== undefined ? opts.parentSpanId : parent.span_id;
      const spanId =
        opts.spanId ??
        (parent.span_id !== undefined || operationId !== undefined || opts.verifiedProfile ? generateRpcSpanId() : undefined);
      const mode = opts.mode ?? parent.mode;
      const method = opts.method !== undefined ? opts.method.trim().toUpperCase() : parent.method;
      const verifiedProfile =
        opts.verifiedProfile === true || parent.verified_profile === true
          ? true
          : opts.verifiedProfile ?? parent.verified_profile;
      return issueAttenuatedRpcToken(secret, {
        v: parent.v,
        tenant_id: parent.tenant_id,
        principal: parent.principal,
        scopes: [...decision.scopes],
        remaining_budget: decision.remainingBudget,
        hop_count: decision.nextHopCount,
        max_hops: effectiveMaxHops,
        trace_id: parent.trace_id,
        caller_service: opts.callerService ?? parent.target_service,
        target_service: opts.targetService,
        exp_ms: decision.expMs,
        ...(operationId !== undefined ? { operation_id: operationId } : {}),
        ...(spanId !== undefined ? { span_id: spanId } : {}),
        ...(parentSpanId !== undefined ? { parent_span_id: parentSpanId } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(method !== undefined ? { method } : {}),
        ...(verifiedProfile !== undefined ? { verified_profile: verifiedProfile } : {}),
      });
    }
    case "deny":
      throw new Error(`[${decision.code}] ${decision.error}`);
    default:
      return assertExhaustive(decision, "RpcAttenuationResult");
  }
}

const RPC_SECRET_KEYS = [
  "DRIPPY_RPC_SECRET",
  "DRIPPY_FABRIC_RPC_SECRET",
  "BLOODWORKER_APPROVAL_SECRET",
  "DRIPPY_APPROVAL_SECRET",
] as const;

export class DrippyRpcEntrypoint<EnvT extends Record<string, unknown> = FabricRpcEnv> extends WorkerEntrypoint<EnvT> {
  protected readonly actionHandlers = new Map<string, RpcActionHandler<EnvT>>();
  protected registerAction(action: string, handler: RpcActionHandler<EnvT>): void {
    this.actionHandlers.set(action, handler);
  }
  protected serviceName(): string {
    return typeof this.env.DRIPPY_SERVICE_NAME === "string" ? this.env.DRIPPY_SERVICE_NAME : "";
  }
  protected isVerifiedProfile(): boolean {
    const profile = this.env.DRIPPY_PROFILE;
    return typeof profile === "string" && profile.trim().toLowerCase() === "verified";
  }
  protected approvedOperations(): ReadonlyArray<ApprovedRpcOperation> | null {
    return null;
  }

  protected rpcSecret(): string {
    for (const key of RPC_SECRET_KEYS) {
      const val = this.env[key];
      if (typeof val === "string" && val.length > 0) return val;
    }
    return "";
  }

  protected async resolveRpcSecret(): Promise<string> {
    for (const key of RPC_SECRET_KEYS) {
      const val = this.env[key];
      if (typeof val === "string" && val.length > 0) return val;
      if (val && typeof (val as { get?: unknown }).get === "function") {
        const resolved = await (val as { get(): Promise<string> }).get();
        if (typeof resolved === "string" && resolved.length > 0) return resolved;
      }
    }
    const sync = this.rpcSecret();
    if (sync) return sync;
    if (this.isVerifiedProfile()) return "";
    const devMode = this.env.BLOODWORKER_DEV_MODE ?? this.env.DRIPPY_DEV_MODE;
    return devMode === "true" ? "drippy_local_dev_hmac_secret_do_not_use_in_prod" : "";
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
        status: PROTOCOL.NOT_FOUND,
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
        status: PROTOCOL.INTERNAL_ERROR,
        code: "RPC_SECRET_MISSING",
        error: "DRIPPY_RPC_SECRET (or BLOODWORKER_APPROVAL_SECRET / DRIPPY_APPROVAL_SECRET) is required for zero-hop RPC dispatch",
      };
    }
    const expectedService = this.serviceName().trim();
    if (!expectedService) {
      return {
        ok: false,
        status: PROTOCOL.INTERNAL_ERROR,
        code: "RPC_SERVICE_NAME_MISSING",
        error: "DRIPPY_SERVICE_NAME is required on target Worker for fail-closed RPC target verification",
      };
    }
    const verified = await verifyAttenuatedRpcToken(secret, token, expectedService);
    if (!verified.ok) {
      const status =
        verified.code === PROTOCOL.ERRORS.RPC_TARGET_MISMATCH ||
        verified.code === PROTOCOL.ERRORS.RPC_HOP_EXCEEDED ||
        verified.code === "RPC_HOP_LIMIT_EXCEEDED"
          ? PROTOCOL.FORBIDDEN
          : verified.code === "RPC_BUDGET_EXHAUSTED"
            ? PROTOCOL.RATE_LIMITED
            : PROTOCOL.UNAUTHORIZED;
      return { ok: false, status, code: verified.code, error: verified.error };
    }
    if (typeof action !== "string" || !ACTION_RE.test(action) || action.includes("..") || action.includes("//")) {
      return { ok: false, status: PROTOCOL.BAD_REQUEST, code: "RPC_INVALID_ACTION", error: `Invalid capability action '${String(action)}'` };
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      return { ok: false, status: PROTOCOL.BAD_REQUEST, code: "RPC_INVALID_ARGS", error: "RPC capability args must be a plain object" };
    }

    const payload = verified.payload;

    // Enforce hop bounds strictly for RPC invocations (must be >= 1 and <= max_hops)
    if (payload.hop_count < 1 || payload.hop_count > payload.max_hops) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        code: "RPC_HOP_LIMIT_EXCEEDED",
        error: `RPC invocation hop_count (${payload.hop_count}) must be within 1..${payload.max_hops}`,
      };
    }

    // Verified profile requires v2 lineage claims (operation_id, span_id, method)
    if (this.isVerifiedProfile()) {
      if (!payload.operation_id || !payload.span_id || !payload.method) {
        return {
          ok: false,
          status: PROTOCOL.FORBIDDEN,
          code: "RPC_LEGACY_PEER_UNSUPPORTED",
          error:
            "Verified profile requires v2 RPC capability claims (operation_id, span_id, method); legacy peer token rejected",
        };
      }
    }

    // Enforce approved target operations allowlist when configured
    const approved = this.approvedOperations();
    if (approved !== null) {
      const pathMatches = approved.filter((op) => matchRpcPathPattern(op.pathPattern, action));
      if (pathMatches.length === 0) {
        return {
          ok: false,
          status: PROTOCOL.FORBIDDEN,
          code: PROTOCOL.ERRORS.RPC_OPERATION_UNDECLARED,
          error: `RPC action '${action}' is not declared in approved operations for service '${expectedService}'`,
        };
      }
      if (payload.method) {
        const reqMethod = payload.method.toUpperCase();
        const methodMatch = pathMatches.some((op) => op.method.toUpperCase() === reqMethod);
        if (!methodMatch) {
          const allowedMethods = [...new Set(pathMatches.map((op) => op.method.toUpperCase()))].join(", ");
          return {
            ok: false,
            status: PROTOCOL.METHOD_NOT_ALLOWED,
            code: PROTOCOL.ERRORS.RPC_METHOD_MISMATCH,
            error: `RPC method '${reqMethod}' does not match allowed method(s) [${allowedMethods}] for action '${action}'`,
          };
        }
      }
      // HF-10: Enforce caller-bound allowedCallers after path and method checks, before DO dispatch or budget deduction.
      const matchingOps = payload.method
        ? pathMatches.filter((op) => op.method.toUpperCase() === payload.method!.toUpperCase())
        : pathMatches;
      const opsWithAllowlist = matchingOps.filter((op) => Array.isArray(op.allowedCallers));
      if (opsWithAllowlist.length > 0) {
        const callerAllowed = opsWithAllowlist.some((op) => op.allowedCallers!.includes(payload.caller_service));
        if (!callerAllowed) {
          return {
            ok: false,
            status: PROTOCOL.FORBIDDEN,
            code: PROTOCOL.ERRORS.RPC_CALLER_UNAUTHORIZED,
            error: `Caller service '${payload.caller_service}' is not authorized to invoke '${action}' on '${expectedService}'`,
          };
        }
      } else if (this.isVerifiedProfile()) {
        return {
          ok: false,
          status: PROTOCOL.FORBIDDEN,
          code: PROTOCOL.ERRORS.RPC_CALLER_UNAUTHORIZED,
          error: `Operation '${action}' on verified service '${expectedService}' is missing required allowedCallers allowlist`,
        };
      } else {
        warnMissingAllowedCallers(expectedService, payload.method ?? "*", action);
      }
    }

    const reqScope = this.requiredScopeForAction(action);
    const cost = this.actionCost(action);
    const actionDecision: RpcAttenuationResult = (() => {
      const rpcKernel = resolveRpcKernel();
      if (rpcKernel && Number.isSafeInteger(cost) && cost >= 0) {
        const w = rpcKernel.evalRpcPolicy({
          op: 1,
          nowMs: Date.now(),
          parentExpMs: payload.exp_ms,
          parentBudget: payload.remaining_budget,
          reqBudget: cost,
          ttlMs: 0,
          parentHop: payload.hop_count,
          maxHops: payload.max_hops,
          tenantId: payload.tenant_id,
          principal: payload.principal,
          traceId: payload.trace_id,
          callerService: payload.caller_service,
          targetService: payload.target_service,
          expectedAndReqScope: `${expectedService}\n${reqScope ?? ""}`,
          scopesPair: `${payload.scopes.join(",")}\n`,
        });
        if (w) return w;
      }
      if (reqScope !== null && !payload.scopes.includes(reqScope)) {
        return {
          kind: "deny",
          status: PROTOCOL.FORBIDDEN,
          code: "RPC_SCOPE_DENIED",
          error: `Capability token lacks required scope '${reqScope}' for action '${action}'`,
        };
      }
      if (cost < 0 || !Number.isSafeInteger(cost) || payload.remaining_budget < cost) {
        return {
          kind: "deny",
          status: PROTOCOL.RATE_LIMITED,
          code: "RPC_BUDGET_EXHAUSTED",
          error: `Remaining capability budget (${payload.remaining_budget}) is insufficient for action '${action}' (cost=${cost})`,
        };
      }
      return {
        kind: "allow",
        scopes: payload.scopes,
        remainingBudget: payload.remaining_budget - cost,
        nextHopCount: payload.hop_count,
        expMs: payload.exp_ms,
      };
    })();

    switch (actionDecision.kind) {
      case "deny":
        return { ok: false, status: actionDecision.status, code: actionDecision.code, error: actionDecision.error };
      case "allow": {
        try {
          const autoIdempotencyKey = payload.method
            ? resolveRpcIdempotencyKey(payload.method, payload)
            : null;
          const data = (await this.dispatchAction({
            token: payload,
            action,
            args,
            env: this.env,
            ctx: this.ctx,
            ...(autoIdempotencyKey ? { idempotencyKey: autoIdempotencyKey } : {}),
          })) as RpcResultData | undefined;
          return {
            ok: true,
            status: PROTOCOL.OK,
            ...(data !== undefined ? { data } : {}),
            meta: {
              service: payload.target_service,
              action,
              tenant_id: payload.tenant_id,
              principal: payload.principal,
              trace_id: payload.trace_id,
              hop_count: payload.hop_count,
              remaining_budget: actionDecision.remainingBudget,
              ...(payload.operation_id !== undefined ? { operation_id: payload.operation_id } : {}),
              ...(payload.span_id !== undefined ? { span_id: payload.span_id } : {}),
              ...(payload.parent_span_id !== undefined ? { parent_span_id: payload.parent_span_id } : {}),
              ...(payload.mode !== undefined ? { mode: payload.mode } : {}),
              ...(payload.method !== undefined ? { method: payload.method } : {}),
            },
          };
        } catch (err: unknown) {
          const e = err as { code?: unknown; status?: unknown; message?: unknown };
          return {
            ok: false,
            status: typeof e?.status === "number" ? e.status : PROTOCOL.INTERNAL_ERROR,
            code: typeof e?.code === "string" ? e.code : "RPC_DISPATCH_ERROR",
            error: typeof e?.message === "string" ? e.message : String(err),
          };
        }
      }
      default:
        return assertExhaustive(actionDecision, "RpcAttenuationResult");
    }
  }
}
