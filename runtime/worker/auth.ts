import { PROTOCOL } from "./blood-abi.generated";

export type AgentScope = "read_only" | "standard" | "admin";

export interface AuthPrincipal {
  principal: string;
  scope: AgentScope;
  maxBudget: number;
  authenticated: boolean;
  shards?: string[] | undefined;
}

export interface ApiKeyEntry {
  token?: string | undefined;
  sha256?: string | undefined;
  principal: string;
  scope: AgentScope;
  maxBudget: number;
  shards?: string[] | undefined;
}

interface ParsedApiKeySpec {
  token?: string | undefined;
  digest?: Uint8Array | undefined;
  principal: string;
  scope: AgentScope;
  maxBudget: number;
  shards: string[];
}

interface PrehashedKey {
  digest: Uint8Array;
  principal: AuthPrincipal;
}

export interface AuthEnv {
  DRIPPY_DEV_MODE?: string | undefined;
  DRIPPY_API_KEYS?: string | undefined;
  DRIPPY_APPROVAL_SECRET?: string | undefined;
  DRIPPY_REALTIME_SECRET?: string | undefined;
  DRIPPY_BUDGET_WINDOW_MS?: string | undefined;
  DRIPPY_IDEMPOTENCY_TTL_MS?: string | undefined;
  DRIPPY_JWKS_URL?: string | undefined;
  DRIPPY_JWT_ISSUER?: string | undefined;
  DRIPPY_JWT_AUDIENCE?: string | undefined;
  DRIPPY_JWT_SCOPE_CLAIM?: string | undefined;
  DRIPPY_JWT_PRINCIPAL_CLAIM?: string | undefined;
  DRIPPY_MCP_OAUTH_ENABLED?: string | undefined;
  DRIPPY_MCP_OAUTH_ISSUER?: string | undefined;
  DRIPPY_MCP_OAUTH_RESOURCE?: string | undefined;
}

export interface JwksAuthConfig {
  jwksUrl: string;
  issuer?: string | null | undefined;
  audience?: string | null | undefined;
  scopeClaim?: string | undefined;
  principalClaim?: string | undefined;
}

// Local development keys active ONLY when DRIPPY_DEV_MODE === "true" AND request hostname is loopback.
const DEV_KEYS: ApiKeyEntry[] = [
  { token: PROTOCOL.DEV_KEYS.READ_ONLY, principal: "dev_readonly", scope: "read_only", maxBudget: 500, shards: ["*"] },
  { token: PROTOCOL.DEV_KEYS.STANDARD, principal: "dev_standard", scope: "standard", maxBudget: 2000, shards: ["*"] },
  { token: "drippy_dev_std_key_b", principal: "dev_standard_b", scope: "standard", maxBudget: 2000, shards: ["beta"] },
  { token: PROTOCOL.DEV_KEYS.ADMIN, principal: "dev_admin", scope: "admin", maxBudget: 5000, shards: ["*"] },
  { token: "drippy_dev_lowbudget_key", principal: "dev_lowbudget", scope: "read_only", maxBudget: 1, shards: ["*"] },
  { token: "drippy_dev_exactbudget_std_key", principal: "dev_exactbudget_std", scope: "standard", maxBudget: 3, shards: ["*"] },
  { token: "drippy_dev_bench_key", principal: "dev_bench", scope: "standard", maxBudget: 1_000_000, shards: ["*"] },
];

export const DEV_APPROVAL_SECRET = "drippy_local_dev_hmac_secret_do_not_use_in_prod";
export const DEV_WEBHOOK_SECRET = "drippy_local_dev_webhook_secret_do_not_use_in_prod";

export async function resolveSecret(env: Record<string, unknown>, name: string): Promise<string> {
  const val = env[name];
  if (typeof val === "string") return val;
  if (val && typeof (val as { get?: unknown }).get === "function") {
    const resolved = await (val as { get(): Promise<string> }).get();
    return typeof resolved === "string" ? resolved : "";
  }
  return "";
}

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
  return crypto.subtle.verify("HMAC", key, sigBytes as BufferSource, rawBody as BufferSource);
}

const encoder = new TextEncoder();

const ANON_SHARED: AuthPrincipal = {
  principal: "anon_shared",
  scope: "read_only",
  maxBudget: 120,
  authenticated: false,
};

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
    out += bytes[i]!.toString(16).padStart(2, "0");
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

function defaultApiKeyBudgetForScope(scope: AgentScope): number {
  if (scope === "admin") return 10_000;
  if (scope === "standard") return 5_000;
  return 1_000;
}

function normalizeApiKeyScope(raw: unknown): AgentScope | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (s === "read_only" || s === "standard" || s === "admin") return s;
  return null;
}

function parseRawApiKeyEntry(raw: unknown, fallbackToken?: string, fallbackPrincipal?: string): ParsedApiKeySpec | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const tokenRaw = typeof rec.token === "string" && rec.token.trim().length > 0 ? rec.token : fallbackToken;
  let digest: Uint8Array | undefined;
  if (!tokenRaw) {
    if (typeof rec.sha256 === "string" && rec.sha256.trim().length === 64) {
      const hexBytes = fromHex(rec.sha256.trim(), 64);
      if (hexBytes && hexBytes.length === 32) {
        digest = hexBytes;
      }
    }
    if (!digest) return null;
  }

  const principalRaw =
    typeof rec.principal === "string" && rec.principal.trim().length > 0
      ? rec.principal.trim()
      : fallbackPrincipal;
  if (!principalRaw || !/^[a-zA-Z0-9_.:-]{1,64}$/.test(principalRaw)) return null;

  const scope = normalizeApiKeyScope(rec.scope !== undefined ? rec.scope : rec.role);
  if (!scope) return null;

  const rawBudget = rec.maxBudget !== undefined ? rec.maxBudget : rec.max_budget;
  let maxBudget: number;
  if (rawBudget === undefined || rawBudget === null) {
    maxBudget = defaultApiKeyBudgetForScope(scope);
  } else if (
    typeof rawBudget === "number" &&
    Number.isFinite(rawBudget) &&
    rawBudget >= 0 &&
    rawBudget <= 0xffffffff
  ) {
    maxBudget = rawBudget;
  } else {
    return null;
  }

  const shards =
    rec.shards === undefined || rec.shards === null
      ? ["*"]
      : Array.isArray(rec.shards)
        ? rec.shards.filter((s): s is string => typeof s === "string")
        : ["*"];

  return {
    ...(tokenRaw ? { token: tokenRaw } : {}),
    ...(digest ? { digest } : {}),
    principal: principalRaw,
    scope,
    maxBudget,
    shards,
  };
}

async function prehashSpecs(specs: ParsedApiKeySpec[]): Promise<PrehashedKey[]> {
  return Promise.all(
    specs.map(async (entry) => ({
      digest:
        entry.digest ??
        new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(entry.token!))),
      principal: {
        principal: entry.principal,
        scope: entry.scope,
        maxBudget: entry.maxBudget,
        authenticated: true,
        shards: entry.shards,
      },
    }))
  );
}

async function prehashEntries(entries: ApiKeyEntry[]): Promise<PrehashedKey[]> {
  const specs: ParsedApiKeySpec[] = [];
  for (const e of entries) {
    const spec = parseRawApiKeyEntry(e);
    if (spec) specs.push(spec);
  }
  return prehashSpecs(specs);
}

export function authorizeShardAccess(
  auth: AuthPrincipal,
  shardId: string
): { status: number; code: string; error: string } | null {
  if (!auth.authenticated) {
    return {
      status: PROTOCOL.UNAUTHORIZED,
      code: PROTOCOL.ERRORS.UNAUTHENTICATED,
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
    status: PROTOCOL.FORBIDDEN,
    code: PROTOCOL.ERRORS.SHARD_ACCESS_DENIED,
    error: `Principal '${auth.principal}' is not authorized to access shard '${shardId}'`,
  };
}

async function loadPrehashedApiKeys(request: Request, env: AuthEnv): Promise<PrehashedKey[] | null> {
  const apiKeysRaw = await resolveSecret(env as unknown as Record<string, unknown>, "DRIPPY_API_KEYS");
  let envKeys: PrehashedKey[] | null = null;
  if (apiKeysRaw && apiKeysRaw.trim().length > 0) {
    if (cachedEnvKeysRaw !== apiKeysRaw || !cachedEnvKeysPromise) {
      cachedEnvKeysRaw = apiKeysRaw;
      const specs: ParsedApiKeySpec[] = [];
      let parseFailed = false;
      try {
        const parsed: unknown = JSON.parse(apiKeysRaw);
        if (Array.isArray(parsed)) {
          for (let i = 0; i < parsed.length; i++) {
            const spec = parseRawApiKeyEntry(parsed[i]);
            if (spec) specs.push(spec);
          }
        } else if (parsed && typeof parsed === "object") {
          const obj = parsed as Record<string, unknown>;
          const objKeys = Object.keys(obj);
          for (let i = 0; i < objKeys.length; i++) {
            const tokenKey = objKeys[i]!;
            if (!tokenKey.trim()) continue;
            const spec = parseRawApiKeyEntry(obj[tokenKey], tokenKey, `api_key_${i + 1}`);
            if (spec) specs.push(spec);
          }
        } else {
          parseFailed = true;
        }
      } catch {
        parseFailed = true;
      }
      if (parseFailed || specs.length === 0) {
        console.warn(
          "[Drippy Auth] DRIPPY_API_KEYS is non-empty but parsed 0 valid entries" +
            (parseFailed ? " (invalid JSON or unsupported root type)" : "") +
            '. Accepted schemas: array [{ "token"|"sha256", "principal", "scope"|"role": "read_only"|"standard"|"admin", "maxBudget"?: number, "shards"?: string[] }] ' +
            'or object map { "<token>": { "principal"?: string, "scope"|"role": "read_only"|"standard"|"admin", "maxBudget"?: number, "shards"?: string[] } }.'
        );
      }
      cachedEnvKeysPromise = prehashSpecs(specs);
    }
    envKeys = await cachedEnvKeysPromise;
  }
  if (isLocalDevAllowed(request, env)) {
    if (!cachedDevKeysPromise) {
      cachedDevKeysPromise = prehashEntries(DEV_KEYS);
    }
    const devKeys = await cachedDevKeysPromise;
    return envKeys ? [...devKeys, ...envKeys] : devKeys;
  }
  return envKeys;
}

function constantTimeEq32(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length < 32 || b.length < 32) return false;
  let diff = 0;
  for (let i = 0; i < 32; i++) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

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

function encodeBase64UrlBytes(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function resolveRealtimeOrApprovalSecret(request: Request, env: AuthEnv): Promise<string> {
  const envRec = env as unknown as Record<string, unknown>;
  const rt = await resolveSecret(envRec, "DRIPPY_REALTIME_SECRET");
  if (rt) return rt;
  const ap = await resolveSecret(envRec, "DRIPPY_APPROVAL_SECRET");
  if (ap) return ap;
  if (isLocalDevAllowed(request, env)) return DEV_APPROVAL_SECRET;
  return "";
}

function extractUrlPathAndQuery(rawUrl: string): { pathname: string; query: string } {
  const qIdx = rawUrl.indexOf("?");
  const hIdx = rawUrl.indexOf("#");
  const schemeIdx = rawUrl.indexOf("://");
  const pathStart = schemeIdx >= 0 ? rawUrl.indexOf("/", schemeIdx + 3) : 0;
  if (pathStart < 0) return { pathname: "/", query: "" };
  const pathEnd = qIdx >= 0 ? qIdx : hIdx >= 0 ? hIdx : rawUrl.length;
  const queryEnd = hIdx >= 0 ? hIdx : rawUrl.length;
  const rawPath = rawUrl.slice(pathStart, pathEnd) || "/";
  const pathname = rawPath.length > 1 && rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
  const query = qIdx >= 0 && qIdx + 1 < queryEnd ? rawUrl.slice(qIdx + 1, queryEnd) : "";
  return { pathname, query };
}

export function isRealtimeBrowserRequest(request: Request, pathname?: string): boolean {
  if (request.method !== "GET") return false;
  const p = pathname ?? extractUrlPathAndQuery(request.url).pathname;
  if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") return true;
  if ((request.headers.get("Accept") || "").toLowerCase().includes("text/event-stream")) return true;
  return p.endsWith("/ws") || p.endsWith("/stream");
}

export function negotiateRealtimeSubprotocol(request: Request): string | null {
  const raw = request.headers.get("Sec-WebSocket-Protocol");
  if (!raw) return null;
  for (const part of raw.split(",")) {
    if (part.trim() === "drippy-realtime") return "drippy-realtime";
  }
  return null;
}

const MAX_REALTIME_TICKET_TTL_SEC = PROTOCOL.MAX_REALTIME_TICKET_TTL_SEC;
const DEFAULT_REALTIME_TICKET_TTL_SEC = 120;

export async function issueRealtimeTicket(
  request: Request,
  env: AuthEnv,
  auth: AuthPrincipal,
  opts?: { ttlSec?: number | undefined; pathPrefix?: string | undefined }
): Promise<{ ticket: string; expiresAtMs: number; ttlSec: number }> {
  const secret = await resolveRealtimeOrApprovalSecret(request, env);
  if (!secret) {
    throw new Error("DRIPPY_REALTIME_SECRET (or DRIPPY_APPROVAL_SECRET) is required to mint realtime tickets");
  }
  const rawTtl =
    typeof opts?.ttlSec === "number" && Number.isFinite(opts.ttlSec)
      ? Math.trunc(opts.ttlSec)
      : DEFAULT_REALTIME_TICKET_TTL_SEC;
  const ttlSec = Math.min(MAX_REALTIME_TICKET_TTL_SEC, Math.max(5, rawTtl));
  const nowMs = Date.now();
  const expiresAtMs = nowMs + ttlSec * 1000;
  const payload = {
    t: "rtk",
    p: auth.principal,
    s: auth.scope,
    mb: auth.maxBudget,
    ...(Array.isArray(auth.shards) ? { sh: auth.shards } : {}),
    pfx: typeof opts?.pathPrefix === "string" ? opts.pathPrefix : "",
    iat: nowMs,
    exp: expiresAtMs,
    jti: randomHex(8),
  };
  const payloadB64u = encodeBase64UrlBytes(encoder.encode(JSON.stringify(payload)));
  const signingInput = `rtk1.${payloadB64u}`;
  const key = await getHmacSignKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  const sigB64u = encodeBase64UrlBytes(new Uint8Array(sigBuf));
  return { ticket: `${signingInput}.${sigB64u}`, expiresAtMs, ttlSec };
}

export async function verifyRealtimeTicket(
  request: Request,
  env: AuthEnv,
  ticket: string,
  pathname: string
): Promise<AuthPrincipal | null> {
  if (!ticket || !ticket.startsWith("rtk1.")) return null;
  const parts = ticket.split(".");
  if (parts.length !== 3) return null;
  const payloadPart = parts[1];
  const sigPart = parts[2];
  if (!payloadPart || !sigPart) return null;
  const secret = await resolveRealtimeOrApprovalSecret(request, env);
  if (!secret) return null;
  const sigBytes = decodeBase64UrlBytes(sigPart);
  if (!sigBytes || sigBytes.length !== 32) return null;
  const key = await getHmacKey(secret);
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes as BufferSource, encoder.encode(`rtk1.${payloadPart}`));
  if (!valid) return null;
  const payload = decodeBase64UrlJson(payloadPart);
  if (!payload || payload.t !== "rtk") return null;
  const nowMs = Date.now();
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || nowMs >= payload.exp) return null;
  if (payload.exp - nowMs > (MAX_REALTIME_TICKET_TTL_SEC + 5) * 1000) return null;
  if (typeof payload.p !== "string" || !payload.p) return null;
  if (payload.s !== "read_only" && payload.s !== "standard" && payload.s !== "admin") return null;
  if (typeof payload.pfx === "string" && payload.pfx.length > 0 && !pathname.startsWith(payload.pfx)) {
    return null;
  }
  const shards = Array.isArray(payload.sh)
    ? payload.sh.filter((s): s is string => typeof s === "string")
    : undefined;
  const maxBudget =
    typeof payload.mb === "number" && Number.isFinite(payload.mb) && payload.mb >= 0
      ? payload.mb
      : defaultBudgetForScope(payload.s);
  return {
    principal: payload.p,
    scope: payload.s,
    maxBudget,
    authenticated: true,
    shards,
  };
}

export async function issueSessionCookie(
  request: Request,
  env: AuthEnv,
  auth: AuthPrincipal,
  opts?: { ttlSec?: number | undefined }
): Promise<{ cookieValue: string; setCookieHeader: string; expiresAtMs: number }> {
  const secret = await resolveRealtimeOrApprovalSecret(request, env);
  if (!secret) {
    throw new Error("DRIPPY_REALTIME_SECRET (or DRIPPY_APPROVAL_SECRET) is required to mint session cookies");
  }
  const ttlSec = Math.min(86400, Math.max(30, Math.trunc(opts?.ttlSec ?? 3600)));
  const expiresAtMs = Date.now() + ttlSec * 1000;
  const payload = {
    t: "dsess",
    p: auth.principal,
    s: auth.scope,
    mb: auth.maxBudget,
    ...(Array.isArray(auth.shards) ? { sh: auth.shards } : {}),
    exp: expiresAtMs,
  };
  const payloadB64u = encodeBase64UrlBytes(encoder.encode(JSON.stringify(payload)));
  const signingInput = `dsess1.${payloadB64u}`;
  const key = await getHmacSignKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  const cookieValue = `${signingInput}.${encodeBase64UrlBytes(new Uint8Array(sigBuf))}`;
  const secureAttr = request.url.startsWith("https://") ? "; Secure" : "";
  const setCookieHeader = `drippy_session=${cookieValue}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${ttlSec}${secureAttr}`;
  return { cookieValue, setCookieHeader, expiresAtMs };
}

export async function verifySessionCookie(
  request: Request,
  env: AuthEnv,
  cookieValue: string
): Promise<AuthPrincipal | null> {
  if (!cookieValue || !cookieValue.startsWith("dsess1.")) return null;
  const parts = cookieValue.split(".");
  if (parts.length !== 3) return null;
  const payloadPart = parts[1];
  const sigPart = parts[2];
  if (!payloadPart || !sigPart) return null;
  const secret = await resolveRealtimeOrApprovalSecret(request, env);
  if (!secret) return null;
  const sigBytes = decodeBase64UrlBytes(sigPart);
  if (!sigBytes || sigBytes.length !== 32) return null;
  const key = await getHmacKey(secret);
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes as BufferSource, encoder.encode(`dsess1.${payloadPart}`));
  if (!valid) return null;
  const payload = decodeBase64UrlJson(payloadPart);
  if (!payload || payload.t !== "dsess") return null;
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || Date.now() >= payload.exp) return null;
  if (typeof payload.p !== "string" || !payload.p) return null;
  if (payload.s !== "read_only" && payload.s !== "standard" && payload.s !== "admin") return null;
  const shards = Array.isArray(payload.sh)
    ? payload.sh.filter((s): s is string => typeof s === "string")
    : undefined;
  const maxBudget =
    typeof payload.mb === "number" && Number.isFinite(payload.mb) && payload.mb >= 0
      ? payload.mb
      : defaultBudgetForScope(payload.s);
  return {
    principal: payload.p,
    scope: payload.s,
    maxBudget,
    authenticated: true,
    shards,
  };
}

function readCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq > 0 && trimmed.slice(0, eq).trim() === name) {
      return trimmed.slice(eq + 1).trim();
    }
  }
  return null;
}

function readSubprotocolTicket(secWsProto: string | null): { present: boolean; ticket: string } {
  if (!secWsProto) return { present: false, ticket: "" };
  for (const part of secWsProto.split(",")) {
    const t = part.trim();
    if (t.startsWith("drippy-ticket.")) {
      return { present: true, ticket: t.slice("drippy-ticket.".length) };
    }
  }
  return { present: false, ticket: "" };
}

export async function handleRealtimeTicketRoute(
  request: Request,
  env: AuthEnv,
  pathname: string
): Promise<Response | null> {
  if (pathname !== "/v1/auth/realtime-ticket" && pathname !== "/_auth/ws-ticket") return null;
  if (request.method !== "POST") {
    return Response.json(
      { error: "Method not allowed; use POST /v1/auth/realtime-ticket", code: "METHOD_NOT_ALLOWED" },
      { status: PROTOCOL.METHOD_NOT_ALLOWED, headers: { Allow: "POST", "Cache-Control": "no-store" } }
    );
  }
  const authHeader = request.headers.get("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return Response.json(
      { error: "Bearer authentication required to mint browser realtime tickets", code: PROTOCOL.ERRORS.UNAUTHENTICATED },
      { status: PROTOCOL.UNAUTHORIZED, headers: { "Cache-Control": "no-store" } }
    );
  }
  const auth = await authenticateRequest(request, env);
  if (!auth.authenticated) {
    return Response.json(
      { error: "Invalid Bearer credential", code: PROTOCOL.ERRORS.UNAUTHENTICATED },
      { status: PROTOCOL.UNAUTHORIZED, headers: { "Cache-Control": "no-store" } }
    );
  }
  let body: { ttl_sec?: number; path_prefix?: string; set_cookie?: boolean; cookie_ttl_sec?: number } = {};
  try {
    const raw = await request.text();
    if (raw.trim()) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return Response.json(
          { error: "Expected JSON object body", code: PROTOCOL.ERRORS.VALIDATION_ERROR },
          { status: PROTOCOL.VALIDATION_ERROR }
        );
      }
      body = parsed as typeof body;
    }
  } catch {
    return Response.json(
      { error: "Malformed JSON body", code: PROTOCOL.ERRORS.JSON_DECODE_ERROR },
      { status: PROTOCOL.VALIDATION_ERROR }
    );
  }
  if (
    body.path_prefix !== undefined &&
    (typeof body.path_prefix !== "string" || (body.path_prefix.length > 0 && !body.path_prefix.startsWith("/")))
  ) {
    return Response.json(
      { error: "path_prefix must start with '/'", code: PROTOCOL.ERRORS.VALIDATION_ERROR },
      { status: PROTOCOL.VALIDATION_ERROR }
    );
  }
  const secret = await resolveRealtimeOrApprovalSecret(request, env);
  if (!secret) {
    return Response.json(
      { error: "DRIPPY_REALTIME_SECRET or DRIPPY_APPROVAL_SECRET is not configured", code: "REALTIME_SECRET_MISSING" },
      { status: PROTOCOL.SERVICE_UNAVAILABLE, headers: { "Cache-Control": "no-store" } }
    );
  }
  const minted = await issueRealtimeTicket(request, env, auth, {
    ttlSec: body.ttl_sec,
    pathPrefix: body.path_prefix,
  });
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  if (body.set_cookie === true) {
    const cookie = await issueSessionCookie(request, env, auth, { ttlSec: body.cookie_ttl_sec });
    headers.set("Set-Cookie", cookie.setCookieHeader);
  }
  return new Response(
    JSON.stringify({
      ok: true,
      ticket: minted.ticket,
      expires_at_ms: minted.expiresAtMs,
      ttl_sec: minted.ttlSec,
      expires_in: minted.ttlSec,
      principal: auth.principal,
      scope: auth.scope,
      ws_subprotocol: `drippy-ticket.${minted.ticket}`,
    }),
    { status: PROTOCOL.OK, headers }
  );
}

export async function authenticateRequest(
  request: Request,
  env: AuthEnv
): Promise<AuthPrincipal> {
  const { pathname, query } = extractUrlPathAndQuery(request.url);
  if (query) {
    const sp = new URLSearchParams(query);
    if (sp.has("api_key") || sp.has("apikey") || sp.has("access_token") || sp.has("bearer")) {
      const anon = await anonymousPrincipalFor(request);
      return { ...anon, principal: `rejected_query_key_${anon.principal}`, maxBudget: 10, authenticated: false };
    }
  }

  const auth = request.headers.get("Authorization");
  if (!auth || !auth.startsWith("Bearer ")) {
    if (isRealtimeBrowserRequest(request, pathname)) {
      const subTicket = readSubprotocolTicket(request.headers.get("Sec-WebSocket-Protocol"));
      if (subTicket.present) {
        const verified = await verifyRealtimeTicket(request, env, subTicket.ticket, pathname);
        if (verified) return verified;
        const anon = await anonymousPrincipalFor(request);
        return { ...anon, principal: `invalid_ws_ticket_${anon.principal}`, maxBudget: 20, authenticated: false };
      }
      if (query) {
        const sp = new URLSearchParams(query);
        if (sp.has("ticket")) {
          const rawTicket = sp.get("ticket") || "";
          const verified = await verifyRealtimeTicket(request, env, rawTicket, pathname);
          if (verified) return verified;
          const anon = await anonymousPrincipalFor(request);
          return { ...anon, principal: `invalid_ticket_${anon.principal}`, maxBudget: 20, authenticated: false };
        }
      }
      const sessCookie = readCookieValue(request.headers.get("Cookie"), "drippy_session");
      if (sessCookie && sessCookie.startsWith("dsess1.")) {
        const verified = await verifySessionCookie(request, env, sessCookie);
        if (verified) return verified;
        const anon = await anonymousPrincipalFor(request);
        return { ...anon, principal: `invalid_cookie_${anon.principal}`, maxBudget: 20, authenticated: false };
      }
    }
    return anonymousPrincipalFor(request);
  }

  const presented = auth.slice(7).trim();
  if (!presented) {
    return anonymousPrincipalFor(request);
  }

  const keys = await loadPrehashedApiKeys(request, env);
  if (keys) {
    const presentedDigestBuf = await crypto.subtle.digest("SHA-256", encoder.encode(presented));
    const presentedDigest = new Uint8Array(presentedDigestBuf);
    let matched: AuthPrincipal | null = null;
    for (let i = 0; i < keys.length; i++) {
      const entry = keys[i];
      if (entry && constantTimeEq32(presentedDigest, entry.digest)) {
        matched = entry.principal;
      }
    }
    if (matched) return matched;
  }

  if (presented.startsWith("dat1.") && env.DRIPPY_MCP_OAUTH_ENABLED === "true") {
    const parts = presented.split(".");
    if (parts.length === 3) {
      const payloadPart = parts[1];
      const sigPart = parts[2];
      if (payloadPart && sigPart) {
        const envRec = env as unknown as Record<string, unknown>;
        const secret =
          (await resolveSecret(envRec, "DRIPPY_OAUTH_SECRET")) ||
          (await resolveSecret(envRec, "DRIPPY_APPROVAL_SECRET")) ||
          (isLocalDevAllowed(request, env) ? DEV_APPROVAL_SECRET : "");
        const sigBytes = decodeBase64UrlBytes(sigPart);
        if (secret && sigBytes && sigBytes.length === 32) {
          const key = await getHmacKey(secret);
          const valid = await crypto.subtle.verify(
            "HMAC",
            key,
            sigBytes as BufferSource,
            encoder.encode(`dat1.${payloadPart}`)
          );
          if (valid) {
            const payload = decodeBase64UrlJson(payloadPart);
            const nowSec = Math.floor(Date.now() / 1000);
            let origin = "";
            try {
              origin = new URL(request.url).origin.replace(/\/+$/, "");
            } catch {
              // ignore URL error
            }
            const expectedIss = (env.DRIPPY_MCP_OAUTH_ISSUER || origin).replace(/\/+$/, "");
            const expectedAud = (env.DRIPPY_MCP_OAUTH_RESOURCE || (origin ? `${origin}/mcp` : "")).replace(/\/+$/, "");
            if (
              payload &&
              payload.t === "access" &&
              typeof payload.exp === "number" &&
              nowSec < payload.exp &&
              typeof payload.p === "string" &&
              payload.p &&
              (payload.s === "read_only" || payload.s === "standard" || payload.s === "admin") &&
              (!expectedIss || payload.iss === expectedIss) &&
              (!expectedAud || payload.aud === expectedAud)
            ) {
              const shards = Array.isArray(payload.sh)
                ? payload.sh.filter((s): s is string => typeof s === "string")
                : undefined;
              const maxBudget =
                typeof payload.mb === "number" && Number.isFinite(payload.mb) && payload.mb >= 0
                  ? Math.min(payload.mb, defaultBudgetForScope(payload.s))
                  : defaultBudgetForScope(payload.s);
              return {
                principal: payload.p,
                scope: payload.s,
                maxBudget,
                authenticated: true,
                shards,
              };
            }
          }
        }
      }
    }
  }

  if (env.DRIPPY_JWKS_URL && isJwtShape(presented)) {
    const jwtPrincipal = await authenticateJwtJwks(presented, {
      jwksUrl: env.DRIPPY_JWKS_URL,
      issuer: env.DRIPPY_JWT_ISSUER ?? null,
      audience: env.DRIPPY_JWT_AUDIENCE ?? null,
      scopeClaim: env.DRIPPY_JWT_SCOPE_CLAIM,
      principalClaim: env.DRIPPY_JWT_PRINCIPAL_CLAIM,
    });
    if (jwtPrincipal) return jwtPrincipal;
  }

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
  nonce?: string | undefined;
  expiresAtMs?: number | undefined;
}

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
    (await resolveSecret(env as unknown as Record<string, unknown>, "DRIPPY_APPROVAL_SECRET")) ||
    (isLocalDevAllowed(request, env) ? DEV_APPROVAL_SECRET : "");
  if (!secret) return { valid: false };

  if (token.startsWith("v2.")) {
    const parts = token.split(".");
    if (parts.length !== 4) return { valid: false };
    const expRaw = parts[1];
    const nonce = parts[2];
    const sigHex = parts[3];
    if (!expRaw || !nonce || !sigHex) return { valid: false };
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
    const ok = await crypto.subtle.verify("HMAC", key, sigBytes as BufferSource, encoder.encode(message));
    return ok ? { valid: true, nonce, expiresAtMs: expMs } : { valid: false };
  }

  if (!token.startsWith("v1.") || token.length !== 67) return { valid: false };
  if (!isLocalDevAllowed(request, env)) return { valid: false };
  const sigBytes = fromHex(token.slice(3), 64);
  if (!sigBytes || sigBytes.length !== 32) return { valid: false };

  const key = await getHmacKey(secret);
  const message = `${principal}\n${method.toUpperCase()}\n${path}\n${payloadHash}`;
  const ok = await crypto.subtle.verify("HMAC", key, sigBytes as BufferSource, encoder.encode(message));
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
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, "0");
  return out;
}

function randomHex(byteLen: number): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  let out = "";
  for (let i = 0; i < buf.length; i++) out += buf[i]!.toString(16).padStart(2, "0");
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
  const hexPart = parts[1];
  if (!hexPart) return null;
  const bytes = fromHex(hexPart);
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
    (await resolveSecret(env as unknown as Record<string, unknown>, "DRIPPY_APPROVAL_SECRET")) ||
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
    (await resolveSecret(env as unknown as Record<string, unknown>, "DRIPPY_APPROVAL_SECRET")) ||
    (isLocalDevAllowed(request, env) ? DEV_APPROVAL_SECRET : "");
  if (!secret) return false;
  const sigBytes = fromHex(token.slice(6), 64);
  if (!sigBytes || sigBytes.length !== 32) return false;
  const key = await getHmacKey(secret);
  const msg = `stage-commit\n${principal}\n${shardId}\n${stageId}\n${diffSha256}\n${expiresAt}`;
  return crypto.subtle.verify("HMAC", key, sigBytes as BufferSource, encoder.encode(msg));
}

// ============================================================================
// OIDC / JWT JWKS Verification (Web Crypto RS256 & ES256)
// ============================================================================

const jwtDecoder = new TextDecoder();
const JWT_B64U_RE = /^[A-Za-z0-9_-]+$/;
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_JWKS_CACHE_ENTRIES = 32;

interface CachedJwks {
  keys: JsonWebKey[];
  expiresAtMs: number;
}

const jwksCache = new Map<string, CachedJwks>();

function isJwtShape(token: string): boolean {
  const first = token.indexOf(".");
  if (first <= 0) return false;
  const second = token.indexOf(".", first + 1);
  if (second <= first + 1) return false;
  return token.indexOf(".", second + 1) < 0 && second + 1 < token.length;
}

function decodeBase64UrlBytes(input: string): Uint8Array | null {
  if (!input || !JWT_B64U_RE.test(input)) return null;
  const padLen = (4 - (input.length % 4)) % 4;
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function decodeBase64UrlJson(input: string): Record<string, unknown> | null {
  const bytes = decodeBase64UrlBytes(input);
  if (!bytes) return null;
  try {
    const parsed = JSON.parse(jwtDecoder.decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function deriveScopeFromClaim(rawClaim: unknown): AgentScope {
  const tokens: string[] = [];
  if (typeof rawClaim === "string") {
    for (const part of rawClaim.split(/[\s,]+/)) {
      const trimmed = part.trim().toLowerCase();
      if (trimmed) tokens.push(trimmed);
    }
  } else if (Array.isArray(rawClaim)) {
    for (const item of rawClaim) {
      if (typeof item === "string" && item.trim()) {
        tokens.push(item.trim().toLowerCase());
      }
    }
  }
  let scope: AgentScope = "read_only";
  for (const t of tokens) {
    if (t === "admin" || t === "drippy:admin") {
      return "admin";
    }
    if (t === "standard" || t === "write" || t === "drippy:standard" || t === "drippy:write") {
      scope = "standard";
    }
  }
  return scope;
}

function defaultBudgetForScope(scope: AgentScope): number {
  if (scope === "admin") return 5000;
  if (scope === "standard") return 2000;
  return 500;
}

export async function verifyJwtWithJwk(
  token: string,
  jwk: JsonWebKey,
  opts?: {
    issuer?: string | null | undefined;
    audience?: string | null | undefined;
    nowSec?: number | undefined;
    scopeClaim?: string | undefined;
    principalClaim?: string | undefined;
  }
): Promise<AuthPrincipal | null> {
  if (!token || !jwk || typeof jwk !== "object") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const hdrPart = parts[0];
  const claimsPart = parts[1];
  const sigPart = parts[2];
  if (!hdrPart || !claimsPart || !sigPart) return null;

  const header = decodeBase64UrlJson(hdrPart);
  const claims = decodeBase64UrlJson(claimsPart);
  const sigBytes = decodeBase64UrlBytes(sigPart);
  if (!header || !claims || !sigBytes || sigBytes.length === 0) return null;

  const alg = typeof header.alg === "string" ? header.alg : "";
  if (alg !== "RS256" && alg !== "ES256") {
    return null;
  }

  if (jwk.use !== undefined && jwk.use !== "sig") return null;
  if (jwk.alg !== undefined && jwk.alg !== alg) return null;

  let importAlg: { name: "RSASSA-PKCS1-v1_5"; hash: "SHA-256" } | { name: "ECDSA"; namedCurve: "P-256" };
  let verifyAlg: "RSASSA-PKCS1-v1_5" | { name: "ECDSA"; hash: "SHA-256" };
  if (alg === "RS256") {
    if (jwk.kty !== "RSA") return null;
    importAlg = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
    verifyAlg = "RSASSA-PKCS1-v1_5";
  } else {
    if (jwk.kty !== "EC" || jwk.crv !== "P-256") return null;
    if (sigBytes.length !== 64) return null;
    importAlg = { name: "ECDSA", namedCurve: "P-256" };
    verifyAlg = { name: "ECDSA", hash: "SHA-256" };
  }

  const publicJwk: JsonWebKey = {
    kty: jwk.kty,
    ...(jwk.n !== undefined ? { n: jwk.n } : {}),
    ...(jwk.e !== undefined ? { e: jwk.e } : {}),
    ...(jwk.crv !== undefined ? { crv: jwk.crv } : {}),
    ...(jwk.x !== undefined ? { x: jwk.x } : {}),
    ...(jwk.y !== undefined ? { y: jwk.y } : {}),
    ext: true,
    key_ops: ["verify"],
  };

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey("jwk", publicJwk, importAlg, false, ["verify"]);
  } catch {
    return null;
  }

  const signingInput = encoder.encode(`${hdrPart}.${claimsPart}`);
  let sigValid = false;
  try {
    sigValid = await crypto.subtle.verify(verifyAlg, cryptoKey, sigBytes as BufferSource, signingInput);
  } catch {
    return null;
  }
  if (!sigValid) return null;

  const nowSec =
    typeof opts?.nowSec === "number" && Number.isFinite(opts.nowSec) ? opts.nowSec : Math.floor(Date.now() / 1000);

  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp) || nowSec >= claims.exp) {
    return null;
  }
  if (claims.nbf !== undefined) {
    if (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf) || nowSec < claims.nbf) {
      return null;
    }
  }
  if (opts?.issuer) {
    if (claims.iss !== opts.issuer) return null;
  }
  if (opts?.audience) {
    const aud = claims.aud;
    const audMatched = aud === opts.audience || (Array.isArray(aud) && aud.includes(opts.audience));
    if (!audMatched) return null;
  }

  const principalClaim = opts?.principalClaim || "sub";
  const rawPrincipal = claims[principalClaim];
  if (typeof rawPrincipal !== "string" || !rawPrincipal.trim()) {
    return null;
  }
  const principal = rawPrincipal.trim().slice(0, 128);

  const scopeClaim = opts?.scopeClaim || "scope";
  const scope = deriveScopeFromClaim(claims[scopeClaim]);
  const shards = Array.isArray(claims.shards)
    ? claims.shards.filter((s): s is string => typeof s === "string")
    : undefined;

  return {
    principal,
    scope,
    maxBudget: defaultBudgetForScope(scope),
    authenticated: true,
    shards,
  };
}

export async function authenticateJwtJwks(
  token: string,
  cfg: JwksAuthConfig,
  fetchFn?: typeof fetch
): Promise<AuthPrincipal | null> {
  if (!token || !cfg?.jwksUrl || !cfg.jwksUrl.startsWith("https://")) return null;
  if (!isJwtShape(token)) return null;

  const firstDot = token.indexOf(".");
  const header = decodeBase64UrlJson(token.slice(0, firstDot));
  if (!header) return null;
  const alg = typeof header.alg === "string" ? header.alg : "";
  if (alg !== "RS256" && alg !== "ES256") return null;
  const kid = typeof header.kid === "string" ? header.kid : null;

  const nowMs = Date.now();
  let cached = jwksCache.get(cfg.jwksUrl);
  if (!cached || nowMs >= cached.expiresAtMs) {
    const fetcher = fetchFn || fetch;
    let resp: Response;
    try {
      resp = await fetcher(cfg.jwksUrl, {
        method: "GET",
        headers: { Accept: "application/json" },
      });
    } catch {
      return null;
    }
    if (!resp || !resp.ok) return null;
    let body: unknown;
    try {
      body = await resp.json();
    } catch {
      return null;
    }
    const keysRaw = (body as { keys?: unknown })?.keys;
    if (!Array.isArray(keysRaw)) return null;
    const keys = keysRaw.filter((k): k is JsonWebKey => Boolean(k) && typeof k === "object" && !Array.isArray(k));
    if (jwksCache.size >= MAX_JWKS_CACHE_ENTRIES) {
      jwksCache.clear();
    }
    cached = { keys, expiresAtMs: nowMs + JWKS_CACHE_TTL_MS };
    jwksCache.set(cfg.jwksUrl, cached);
  }

  const verifyOpts = {
    issuer: cfg.issuer ?? null,
    audience: cfg.audience ?? null,
    scopeClaim: cfg.scopeClaim,
    principalClaim: cfg.principalClaim,
  };

  if (kid) {
    const matchedKey = cached.keys.find((k) => (k as JsonWebKey & { kid?: string }).kid === kid);
    if (!matchedKey) return null;
    return verifyJwtWithJwk(token, matchedKey, verifyOpts);
  }

  const expectedKty = alg === "RS256" ? "RSA" : "EC";
  const candidates = cached.keys.filter((k) => k.kty === expectedKty).slice(0, 5);
  for (const jwk of candidates) {
    const res = await verifyJwtWithJwk(token, jwk, verifyOpts);
    if (res) return res;
  }
  return null;
}
