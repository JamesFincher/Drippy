export type AgentScope = "read_only" | "standard" | "admin";

export interface AuthPrincipal {
  principal: string;
  scope: AgentScope;
  maxBudget: number;
  authenticated: boolean;
  shards?: string[];
}

export interface ApiKeyEntry {
  token: string;
  principal: string;
  scope: AgentScope;
  maxBudget: number;
  shards?: string[];
}

interface PrehashedKey {
  digest: Uint8Array;
  principal: AuthPrincipal;
}

export interface AuthEnv {
  DRIPPY_DEV_MODE?: string;
  DRIPPY_API_KEYS?: string;
  DRIPPY_APPROVAL_SECRET?: string;
  DRIPPY_BUDGET_WINDOW_MS?: string;
  DRIPPY_IDEMPOTENCY_TTL_MS?: string;
}

// Local development keys active ONLY when DRIPPY_DEV_MODE === "true" AND request hostname is loopback.
const DEV_KEYS: ApiKeyEntry[] = [
  { token: "drippy_dev_ro_key", principal: "dev_readonly", scope: "read_only", maxBudget: 500, shards: ["*"] },
  { token: "drippy_dev_std_key", principal: "dev_standard", scope: "standard", maxBudget: 2000, shards: ["*"] },
  { token: "drippy_dev_std_key_b", principal: "dev_standard_b", scope: "standard", maxBudget: 2000, shards: ["beta"] },
  { token: "drippy_dev_admin_key", principal: "dev_admin", scope: "admin", maxBudget: 5000, shards: ["*"] },
  { token: "drippy_dev_lowbudget_key", principal: "dev_lowbudget", scope: "read_only", maxBudget: 1, shards: ["*"] },
  { token: "drippy_dev_exactbudget_std_key", principal: "dev_exactbudget_std", scope: "standard", maxBudget: 3, shards: ["*"] },
  { token: "drippy_dev_bench_key", principal: "dev_bench", scope: "standard", maxBudget: 1_000_000, shards: ["*"] },
];

export const DEV_APPROVAL_SECRET = "drippy_local_dev_hmac_secret_do_not_use_in_prod";
export const DEV_WEBHOOK_SECRET = "drippy_local_dev_webhook_secret_do_not_use_in_prod";

/**
 * Resolves either a plain Worker secret string or a Cloudflare Secrets Store binding (`.get()`).
 */
export async function resolveSecret(env: Record<string, unknown>, name: string): Promise<string> {
  const val = env[name];
  if (typeof val === "string") return val;
  if (val && typeof (val as { get?: unknown }).get === "function") {
    const resolved = await (val as { get(): Promise<string> }).get();
    return typeof resolved === "string" ? resolved : "";
  }
  return "";
}

/**
 * Constant-time Web Crypto HMAC-SHA256 webhook signature verifier.
 * Accepts raw 64-hex, `sha256=<hex>`, or `v1=<hex>`.
 */
export async function verifyWebhookHmac(
  rawBody: Uint8Array,
  sigHeader: string | null,
  secret: string
): Promise<boolean> {
  if (!secret || !sigHeader) return false;
  const trimmed = sigHeader.trim();
  let hex = "";
  if (trimmed.startsWith("v1=")) hex = trimmed.slice(3);
  else if (trimmed.startsWith("sha256=")) hex = trimmed.slice(7);
  else if (/^[0-9a-fA-F]{64}$/.test(trimmed)) hex = trimmed;
  else return false;
  const sigBytes = fromHex(hex, 64);
  if (!sigBytes || sigBytes.length !== 32) return false;
  const key = await getHmacKey(secret);
  return crypto.subtle.verify("HMAC", key, sigBytes, rawBody);
}

const encoder = new TextEncoder();

const ANON_SHARED: AuthPrincipal = {
  principal: "anon_shared",
  scope: "read_only",
  maxBudget: 120,
  authenticated: false,
};

// Isolate-level caches (zero secret plaintext keys stored in lookup maps):
// - Pre-hashed 32-byte SHA-256 digests of configured API keys (1 SHA-256 per request instead of 2*N!)
// - Bounded cache of deterministic public CF-Connecting-IP -> anon_<12hex> bucket IDs
// - Imported HMAC CryptoKey per approval secret
let cachedDevKeysPromise: Promise<PrehashedKey[]> | null = null;
let cachedEnvKeysRaw: string | null = null;
let cachedEnvKeysPromise: Promise<PrehashedKey[]> | null = null;
const anonPrincipalCache = new Map<string, AuthPrincipal>();
const MAX_ANON_CACHE = 512;
const hmacKeyCache = new Map<string, Promise<CryptoKey>>();
const hmacSignKeyCache = new Map<string, Promise<CryptoKey>>();
const SHARD_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function fromHex(hex: string, maxLen = 128): Uint8Array | null {
  if (hex.length === 0 || hex.length > maxLen || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return toHex(digest);
}

/**
 * Fast zero-allocation loopback hostname check (avoids V8 `new URL()` on hot path).
 * Strictly permits ONLY `127.0.0.1`, `localhost`, or `[::1]` on `http:`/`https:`.
 */
export function isLocalDevAllowed(request: Request, env: AuthEnv): boolean {
  if (env.DRIPPY_DEV_MODE !== "true") return false;
  const raw = request.url;
  let start = 0;
  if (raw.startsWith("http://")) {
    start = 7;
  } else if (raw.startsWith("https://")) {
    start = 8;
  } else {
    return false;
  }
  // Reject userinfo (`user@host`) via fast scan before authority end
  let end = raw.length;
  for (let i = start; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    if (c === 47 || c === 63 || c === 35) {
      end = i;
      break;
    }
    if (c === 64) {
      return false;
    }
  }
  const authority = raw.slice(start, end).toLowerCase();
  if (authority.startsWith("[::1]")) {
    return authority.length === 5 || authority.charCodeAt(5) === 58;
  }
  const colon = authority.indexOf(":");
  const host = colon >= 0 ? authority.slice(0, colon) : authority;
  return host === "127.0.0.1" || host === "localhost";
}

async function prehashEntries(entries: ApiKeyEntry[]): Promise<PrehashedKey[]> {
  return Promise.all(
    entries.map(async (entry) => ({
      digest: new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(entry.token))),
      principal: {
        principal: entry.principal,
        scope: entry.scope,
        maxBudget: entry.maxBudget,
        authenticated: true,
        shards: Array.isArray(entry.shards) ? entry.shards.filter((s) => typeof s === "string") : undefined,
      },
    }))
  );
}

/**
 * Enforces fail-closed authentication and explicit principal-to-shard authorization
 * before any shard state, mutation log, outbox, or mutation transition is accessed.
 */
export function authorizeShardAccess(
  auth: AuthPrincipal,
  shardId: string
): { status: number; code: string; error: string } | null {
  if (!auth.authenticated) {
    return {
      status: 401,
      code: "UNAUTHENTICATED",
      error: "Bearer authentication required to access shard resources",
    };
  }
  if (auth.scope === "admin") {
    return null;
  }
  if (Array.isArray(auth.shards) && (auth.shards.includes("*") || auth.shards.includes(shardId))) {
    return null;
  }
  return {
    status: 403,
    code: "SHARD_ACCESS_DENIED",
    error: `Principal '${auth.principal}' is not authorized to access shard '${shardId}'`,
  };
}

function loadPrehashedApiKeys(request: Request, env: AuthEnv): Promise<PrehashedKey[]> | null {
  if (env.DRIPPY_API_KEYS) {
    if (cachedEnvKeysRaw !== env.DRIPPY_API_KEYS || !cachedEnvKeysPromise) {
      cachedEnvKeysRaw = env.DRIPPY_API_KEYS;
      let entries: ApiKeyEntry[] = [];
      try {
        const parsed = JSON.parse(env.DRIPPY_API_KEYS);
        if (Array.isArray(parsed)) {
          entries = parsed.filter(
            (k): k is ApiKeyEntry =>
              typeof k?.token === "string" &&
              k.token.trim().length > 0 &&
              typeof k?.principal === "string" &&
              /^[a-zA-Z0-9_.:-]{1,64}$/.test(k.principal) &&
              (k.scope === "read_only" || k.scope === "standard" || k.scope === "admin") &&
              typeof k?.maxBudget === "number" &&
              Number.isFinite(k.maxBudget) &&
              k.maxBudget >= 0 &&
              k.maxBudget <= 0xffffffff
          );
        }
      } catch {
        entries = [];
      }
      cachedEnvKeysPromise = prehashEntries(entries);
    }
    return cachedEnvKeysPromise;
  }
  if (isLocalDevAllowed(request, env)) {
    if (!cachedDevKeysPromise) {
      cachedDevKeysPromise = prehashEntries(DEV_KEYS);
    }
    return cachedDevKeysPromise;
  }
  return null;
}

function constantTimeEq32(a: Uint8Array, b: Uint8Array): boolean {
  let diff = 0;
  for (let i = 0; i < 32; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * Isolates unauthenticated callers per platform-supplied Cloudflare CF-Connecting-IP hash.
 * Ignores client-spoofable X-Forwarded-For; caches deterministic public-IP bucket IDs.
 */
async function anonymousPrincipalFor(request: Request): Promise<AuthPrincipal> {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (!cfIp) {
    return ANON_SHARED;
  }
  const cached = anonPrincipalCache.get(cfIp);
  if (cached) return cached;

  const digest = await sha256Hex(`drippy-anon:${cfIp}`);
  const p: AuthPrincipal = {
    principal: `anon_${digest.slice(0, 12)}`,
    scope: "read_only",
    maxBudget: 120,
    authenticated: false,
  };
  if (anonPrincipalCache.size >= MAX_ANON_CACHE) {
    anonPrincipalCache.clear();
  }
  anonPrincipalCache.set(cfIp, p);
  return p;
}

/**
 * Authenticates the caller strictly from server-side Bearer credentials.
 * Uses ONE SHA-256 digest + constant-time 32-byte XOR scan across all pre-hashed keys.
 * Never trusts client-supplied X-Agent-Scope, X-Agent-Id, or budget override headers.
 */
export async function authenticateRequest(
  request: Request,
  env: AuthEnv
): Promise<AuthPrincipal> {
  const auth = request.headers.get("Authorization");
  if (!auth || !auth.startsWith("Bearer ")) {
    return anonymousPrincipalFor(request);
  }

  const presented = auth.slice(7).trim();
  if (!presented) {
    return anonymousPrincipalFor(request);
  }

  const keysPromise = loadPrehashedApiKeys(request, env);
  if (keysPromise) {
    const [keys, presentedDigestBuf] = await Promise.all([
      keysPromise,
      crypto.subtle.digest("SHA-256", encoder.encode(presented)),
    ]);
    const presentedDigest = new Uint8Array(presentedDigestBuf);
    let matched: AuthPrincipal | null = null;
    // Scan every key unconditionally to avoid key-index timing leak
    for (let i = 0; i < keys.length; i++) {
      if (constantTimeEq32(presentedDigest, keys[i].digest)) {
        matched = keys[i].principal;
      }
    }
    if (matched) return matched;
  }

  // Invalid bearer token -> separate low-budget unauthenticated principal
  const anon = await anonymousPrincipalFor(request);
  return {
    ...anon,
    principal: `invalid_${anon.principal}`,
    maxBudget: 50,
  };
}

function getHmacKey(secret: string): Promise<CryptoKey> {
  let cached = hmacKeyCache.get(secret);
  if (!cached) {
    cached = crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    if (hmacKeyCache.size >= 16) hmacKeyCache.clear();
    hmacKeyCache.set(secret, cached);
  }
  return cached;
}

export interface ApprovalVerifyResult {
  valid: boolean;
  nonce?: string;
  expiresAtMs?: number;
}

/**
 * Verifies an X-Approval-Token cryptographically bound to the exact principal, method, path,
 * and SHA-256 payload digest.
 * Supports:
 * - `v2.<exp_ms>.<nonce>.<hmac_hex>` (recommended: binds expiry, single-use nonce, and optional mode)
 * - `v1.<hmac_hex>` (legacy compatibility)
 */
export async function verifyApprovalTokenDetailed(
  request: Request,
  env: AuthEnv,
  token: string | null,
  principal: string,
  method: string,
  path: string,
  payloadHash: string,
  mode?: string
): Promise<ApprovalVerifyResult> {
  if (!token) return { valid: false };
  const secret =
    env.DRIPPY_APPROVAL_SECRET ||
    (isLocalDevAllowed(request, env) ? DEV_APPROVAL_SECRET : "");
  if (!secret) return { valid: false };

  if (token.startsWith("v2.")) {
    const parts = token.split(".");
    if (parts.length !== 4) return { valid: false };
    const expRaw = parts[1];
    const nonce = parts[2];
    const sigHex = parts[3];
    if (!/^[0-9]{1,16}$/.test(expRaw) || !/^[a-zA-Z0-9_-]{8,64}$/.test(nonce) || sigHex.length !== 64) {
      return { valid: false };
    }
    const expMs = Number(expRaw);
    if (!Number.isSafeInteger(expMs) || Date.now() >= expMs) {
      return { valid: false };
    }
    const sigBytes = fromHex(sigHex, 64);
    if (!sigBytes || sigBytes.length !== 32) return { valid: false };
    const key = await getHmacKey(secret);
    const modeLine = mode ? `\n${mode}` : "";
    const message = `v2\n${principal}\n${method.toUpperCase()}\n${path}\n${payloadHash}\n${expMs}\n${nonce}${modeLine}`;
    const ok = await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(message));
    return ok ? { valid: true, nonce, expiresAtMs: expMs } : { valid: false };
  }

  // Legacy v1 approval tokens lack expiry/nonce; permit ONLY in loopback local dev mode.
  if (!token.startsWith("v1.") || token.length !== 67) return { valid: false };
  if (!isLocalDevAllowed(request, env)) return { valid: false };
  const sigBytes = fromHex(token.slice(3), 64);
  if (!sigBytes || sigBytes.length !== 32) return { valid: false };

  const key = await getHmacKey(secret);
  const message = `${principal}\n${method.toUpperCase()}\n${path}\n${payloadHash}`;
  const ok = await crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(message));
  return ok ? { valid: true } : { valid: false };
}

export async function verifyApprovalToken(
  request: Request,
  env: AuthEnv,
  token: string | null,
  principal: string,
  method: string,
  path: string,
  payloadHash: string,
  mode?: string
): Promise<boolean> {
  const res = await verifyApprovalTokenDetailed(request, env, token, principal, method, path, payloadHash, mode);
  return res.valid;
}

function getHmacSignKey(secret: string): Promise<CryptoKey> {
  let cached = hmacSignKeyCache.get(secret);
  if (!cached) {
    cached = crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    if (hmacSignKeyCache.size >= 16) hmacSignKeyCache.clear();
    hmacSignKeyCache.set(secret, cached);
  }
  return cached;
}

function utf8ToHex(str: string): string {
  const bytes = encoder.encode(str);
  let out = "";
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, "0");
  return out;
}

function randomHex(byteLen: number): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < buf.length; i++) out += buf[i].toString(16).padStart(2, "0");
  return out;
}

export function isValidShardId(shardId: string): boolean {
  return SHARD_ID_RE.test(shardId);
}

export function encodeStageId(shardId: string): string {
  return `stg_${utf8ToHex(shardId)}_${randomHex(12)}`;
}

export function encodeMutationId(shardId: string, seq: number): string {
  return `mut_${utf8ToHex(shardId)}_${seq}_${randomHex(8)}`;
}

export function decodeShardFromId(id: string, prefix: "stg" | "mut"): string | null {
  const parts = id.split("_");
  if (parts[0] !== prefix) return null;
  if (prefix === "stg" && parts.length !== 3) return null;
  if (prefix === "mut" && parts.length !== 4) return null;
  const bytes = fromHex(parts[1]);
  if (!bytes) return null;
  const shardId = new TextDecoder().decode(bytes);
  return SHARD_ID_RE.test(shardId) ? shardId : null;
}

export async function signCommitToken(
  request: Request,
  env: AuthEnv,
  principal: string,
  shardId: string,
  stageId: string,
  diffSha256: string,
  expiresAt: number
): Promise<string> {
  const secret =
    env.DRIPPY_APPROVAL_SECRET ||
    (isLocalDevAllowed(request, env) ? DEV_APPROVAL_SECRET : "");
  if (!secret) {
    throw new Error("DRIPPY_APPROVAL_SECRET is required to sign staged mutation commit tokens");
  }
  const key = await getHmacSignKey(secret);
  const msg = `stage-commit\n${principal}\n${shardId}\n${stageId}\n${diffSha256}\n${expiresAt}`;
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(msg));
  return `stgv1.${toHex(sig)}`;
}

export async function verifyCommitToken(
  request: Request,
  env: AuthEnv,
  token: string | null,
  principal: string,
  shardId: string,
  stageId: string,
  diffSha256: string,
  expiresAt: number
): Promise<boolean> {
  if (!token || !token.startsWith("stgv1.") || token.length !== 70) return false;
  const secret =
    env.DRIPPY_APPROVAL_SECRET ||
    (isLocalDevAllowed(request, env) ? DEV_APPROVAL_SECRET : "");
  if (!secret) return false;
  const sigBytes = fromHex(token.slice(6), 64);
  if (!sigBytes || sigBytes.length !== 32) return false;
  const key = await getHmacKey(secret);
  const msg = `stage-commit\n${principal}\n${shardId}\n${stageId}\n${diffSha256}\n${expiresAt}`;
  return crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(msg));
}
