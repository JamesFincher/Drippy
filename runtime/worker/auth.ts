import { PROTOCOL } from "./blood-abi.generated";

export type AgentScope = "read_only" | "standard" | "admin";

export type AuthSource = "bearer" | "cookie" | "api_key" | "ticket" | "webhook" | "anonymous" | (string & {});

export interface AuthPrincipal {
  principal: string;
  scope: AgentScope;
  maxBudget: number;
  authenticated: boolean;
  shards?: string[] | undefined;
  orgId?: string | undefined;
  orgRole?: string | undefined;
  authSource?: AuthSource | undefined;
  ticketRoomId?: string | undefined;
  expiresAtMs?: number | undefined;
  errorStatus?: number | undefined;
  errorCode?: string | undefined;
  errorMessage?: string | undefined;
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
  BLOODWORKER_DEV_MODE?: string | undefined;
  BLOODWORKER_API_KEYS?: string | undefined;
  BLOODWORKER_APPROVAL_SECRET?: string | undefined;
  BLOODWORKER_SESSION_SECRET?: string | undefined;
  BLOODWORKER_SESSION_PASSCODE?: string | undefined;
  BLOODWORKER_SESSION_SCOPE?: string | undefined;
  BLOODWORKER_REALTIME_SECRET?: string | undefined;
  WS_TICKET_SECRET?: string | undefined;
  BLOODWORKER_BUDGET_WINDOW_MS?: string | undefined;
  BLOODWORKER_IDEMPOTENCY_TTL_MS?: string | undefined;
  BLOODWORKER_JWKS_URL?: string | undefined;
  BLOODWORKER_JWT_ISSUER?: string | undefined;
  BLOODWORKER_JWT_AUDIENCE?: string | undefined;
  BLOODWORKER_JWT_SCOPE_CLAIM?: string | undefined;
  BLOODWORKER_JWT_PRINCIPAL_CLAIM?: string | undefined;
  CLERK_JWKS_URL?: string | undefined;
  CLERK_ISSUER?: string | undefined;
  CLERK_AUDIENCE?: string | undefined;
  BLOODWORKER_MCP_OAUTH_ENABLED?: string | undefined;
  BLOODWORKER_MCP_OAUTH_ISSUER?: string | undefined;
  BLOODWORKER_MCP_OAUTH_RESOURCE?: string | undefined;
}

export interface JwksAuthConfig {
  jwksUrl: string;
  issuer?: string | null | undefined;
  audience?: string | null | undefined;
  scopeClaim?: string | undefined;
  principalClaim?: string | undefined;
  allowLoopbackHttp?: boolean | undefined;
}

// Local development keys active ONLY when BLOODWORKER_DEV_MODE === "true" AND request hostname is loopback.
const DEV_KEYS: ApiKeyEntry[] = [
  { token: PROTOCOL.DEV_KEYS.READ_ONLY, principal: "dev_readonly", scope: "read_only", maxBudget: 500, shards: ["*"] },
  { token: PROTOCOL.DEV_KEYS.STANDARD, principal: "dev_standard", scope: "standard", maxBudget: 2000, shards: ["*"] },
  { token: "bw_dev_std_key_b", principal: "dev_standard_b", scope: "standard", maxBudget: 2000, shards: ["beta"] },
  { token: PROTOCOL.DEV_KEYS.ADMIN, principal: "dev_admin", scope: "admin", maxBudget: 5000, shards: ["*"] },
  { token: "bw_dev_lowbudget_key", principal: "dev_lowbudget", scope: "read_only", maxBudget: 1, shards: ["*"] },
  { token: "bw_dev_exactbudget_std_key", principal: "dev_exactbudget_std", scope: "standard", maxBudget: 3, shards: ["*"] },
  { token: "bw_dev_bench_key", principal: "dev_bench", scope: "standard", maxBudget: 1_000_000, shards: ["*"] },
];

export const DEV_APPROVAL_SECRET = "bw_local_dev_hmac_secret_do_not_use_in_prod";
export const DEV_WEBHOOK_SECRET = "bw_local_dev_webhook_secret_do_not_use_in_prod";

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
  authSource: "anonymous",
};

let cachedDevKeysPromise: Promise<PrehashedKey[]> | null = null;
let cachedEnvKeysRaw: string | null = null;
let cachedEnvKeysPromise: Promise<PrehashedKey[]> | null = null;
const anonPrincipalCache = new Map<string, AuthPrincipal>();
const MAX_ANON_CACHE = 512;
const hmacKeyCache = new Map<string, Promise<CryptoKey>>();
const hmacSignKeyCache = new Map<string, Promise<CryptoKey>>();
const SHARD_ID_RE = /^[a-zA-Z0-9_:-]{1,64}$/;
const ROOM_ID_RE = /^[a-zA-Z0-9_:-]{1,64}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const FORBIDDEN_QUERY_AUTH_PARAMS = new Set(["api_key", "apikey", "access_token", "bearer", "token", "jwt"]);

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

async function resolveApiKeysSecret(env: AuthEnv): Promise<string> {
  const envRec = env as unknown as Record<string, unknown>;
  return (
    (await resolveSecret(envRec, "BLOODWORKER_API_KEYS"))
  );
}

async function resolveApprovalSecret(env: AuthEnv): Promise<string> {
  const envRec = env as unknown as Record<string, unknown>;
  return (
    (await resolveSecret(envRec, "BLOODWORKER_APPROVAL_SECRET"))
  );
}

export function isLocalDevAllowed(request: Request, env: AuthEnv): boolean {
  const devMode = env.BLOODWORKER_DEV_MODE;
  if (devMode !== "true") return false;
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
        authSource: "api_key",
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
  if (auth.errorStatus && auth.errorCode) {
    return {
      status: auth.errorStatus,
      code: auth.errorCode,
      error: auth.errorMessage || "Access denied",
    };
  }
  if (!auth.authenticated) {
    return {
      status: PROTOCOL.UNAUTHORIZED,
      code: PROTOCOL.ERRORS.UNAUTHENTICATED,
      error: "Bearer authentication required to access shard resources",
    };
  }
  if (
    typeof shardId !== "string" ||
    shardId.length === 0 ||
    shardId === "." ||
    shardId === ".." ||
    shardId === "*" ||
    shardId.includes("%") ||
    shardId.includes("/") ||
    shardId.includes("\\") ||
    CONTROL_CHAR_RE.test(shardId)
  ) {
    return {
      status: PROTOCOL.BAD_REQUEST,
      code: "INVALID_SHARD_ID",
      error: "Invalid shard identifier",
    };
  }
  if (Array.isArray(auth.shards)) {
    if (auth.shards.some((s) => s === "*" || (s.length > 0 && (s === shardId || shardId.startsWith(`${s}:`))))) {
      return null;
    }
    return {
      status: PROTOCOL.FORBIDDEN,
      code: PROTOCOL.ERRORS.SHARD_ACCESS_DENIED,
      error: `Principal '${auth.principal}' is not authorized to access shard '${shardId}'`,
    };
  }
  if (auth.scope === "admin") {
    return null;
  }
  return {
    status: PROTOCOL.FORBIDDEN,
    code: PROTOCOL.ERRORS.SHARD_ACCESS_DENIED,
    error: `Principal '${auth.principal}' is not authorized to access shard '${shardId}'`,
  };
}

async function loadPrehashedApiKeys(request: Request, env: AuthEnv): Promise<PrehashedKey[] | null> {
  const apiKeysRaw = await resolveApiKeysSecret(env);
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
          "[BloodWorker Auth] BLOODWORKER_API_KEYS is non-empty but parsed 0 valid entries" +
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

  const digest = await sha256Hex(`bloodworker-anon:${cfIp}`);
  const p: AuthPrincipal = {
    principal: `anon_${digest.slice(0, 12)}`,
    scope: "read_only",
    maxBudget: 120,
    authenticated: false,
    authSource: "anonymous",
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
  const rt = await resolveSecret(envRec, "BLOODWORKER_REALTIME_SECRET");
  if (rt) return rt;
  const ws = await resolveSecret(envRec, "WS_TICKET_SECRET");
  if (ws) return ws;
  const ap = await resolveApprovalSecret(env);
  if (ap) return ap;
  if (isLocalDevAllowed(request, env)) return DEV_APPROVAL_SECRET;
  return "";
}

function resolveJwksConfig(request: Request, env: AuthEnv): JwksAuthConfig | null {
  const jwksUrl = (env.BLOODWORKER_JWKS_URL || env.CLERK_JWKS_URL || "").trim();
  if (!jwksUrl) return null;
  return {
    jwksUrl,
    issuer: env.BLOODWORKER_JWT_ISSUER || env.CLERK_ISSUER || null,
    audience: env.BLOODWORKER_JWT_AUDIENCE || env.CLERK_AUDIENCE || null,
    scopeClaim: env.BLOODWORKER_JWT_SCOPE_CLAIM,
    principalClaim: env.BLOODWORKER_JWT_PRINCIPAL_CLAIM,
    allowLoopbackHttp: isLocalDevAllowed(request, env),
  };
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
  return p.endsWith("/ws") || p.endsWith("/stream") || p.endsWith("/download");
}

export function negotiateRealtimeSubprotocol(request: Request): string | null {
  const raw = request.headers.get("Sec-WebSocket-Protocol");
  if (!raw) return null;
  for (const part of raw.split(",")) {
    if (part.trim() === "bw-realtime") return "bw-realtime";
  }
  return null;
}

const MAX_REALTIME_TICKET_TTL_SEC = PROTOCOL.MAX_REALTIME_TICKET_TTL_SEC;
const DEFAULT_REALTIME_TICKET_TTL_SEC = 120;

export async function issueRealtimeTicket(
  request: Request,
  env: AuthEnv,
  auth: AuthPrincipal,
  opts?: { ttlSec?: number | undefined; pathPrefix?: string | undefined; roomId?: string | undefined }
): Promise<{ ticket: string; expiresAtMs: number; ttlSec: number }> {
  const secret = await resolveRealtimeOrApprovalSecret(request, env);
  if (!secret) {
    throw new Error("BLOODWORKER_REALTIME_SECRET (or WS_TICKET_SECRET / BLOODWORKER_APPROVAL_SECRET) is required to mint realtime tickets");
  }
  const rawTtl =
    typeof opts?.ttlSec === "number" && Number.isFinite(opts.ttlSec)
      ? Math.trunc(opts.ttlSec)
      : DEFAULT_REALTIME_TICKET_TTL_SEC;
  const ttlSec = Math.min(MAX_REALTIME_TICKET_TTL_SEC, Math.max(5, rawTtl));
  const nowMs = Date.now();
  const expiresAtMs = nowMs + ttlSec * 1000;
  const rawOrgId = typeof auth.orgId === "string" && auth.orgId.trim() ? auth.orgId.trim() : undefined;
  const orgId = rawOrgId && SHARD_ID_RE.test(rawOrgId) ? rawOrgId : undefined;
  const rawRoomId = typeof opts?.roomId === "string" && opts.roomId.trim() ? opts.roomId.trim() : undefined;
  if (rawRoomId && !SHARD_ID_RE.test(rawRoomId)) {
    throw new Error("Invalid roomId for realtime ticket");
  }
  const roomId = rawRoomId;
  const payload = {
    t: "rtk",
    p: auth.principal,
    s: auth.scope,
    mb: auth.maxBudget,
    ...(Array.isArray(auth.shards) ? { sh: auth.shards } : {}),
    ...(orgId ? { org: orgId } : {}),
    ...(roomId ? { rm: roomId } : {}),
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

function decodeSafePathSegments(pathname: string): string[] | null {
  if (!pathname.startsWith("/") || pathname.includes("\0") || pathname.includes("\\")) {
    return null;
  }
  if (pathname === "/") return [];
  const rawParts = pathname.slice(1).split("/");
  const segments: string[] = [];
  for (let i = 0; i < rawParts.length; i++) {
    const rawSeg = rawParts[i]!;
    if (!rawSeg || CONTROL_CHAR_RE.test(rawSeg)) return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSeg);
    } catch {
      return null;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("%") ||
      CONTROL_CHAR_RE.test(decoded)
    ) {
      return null;
    }
    segments.push(decoded);
  }
  return segments;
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
  if (typeof payload.p !== "string" || !payload.p || CONTROL_CHAR_RE.test(payload.p)) return null;
  if (payload.s !== "read_only" && payload.s !== "standard" && payload.s !== "admin") return null;
  if (typeof payload.pfx === "string" && payload.pfx.length > 0) {
    const safeSegs = decodeSafePathSegments(pathname);
    if (!safeSegs) return null;
    const decodedPathname = `/${safeSegs.join("/")}`;
    const pfx = payload.pfx;
    const matchesPrefix = (candidate: string): boolean => {
      if (pfx === "/") return candidate.startsWith("/");
      if (pfx.endsWith("/")) return candidate.startsWith(pfx);
      return candidate === pfx || candidate.startsWith(`${pfx}/`);
    };
    if (!matchesPrefix(decodedPathname) && !matchesPrefix(pathname)) {
      return null;
    }
  }
  let orgId: string | undefined;
  if (payload.org !== undefined && payload.org !== null) {
    if (typeof payload.org !== "string") return null;
    if (payload.org.length > 0) {
      if (!SHARD_ID_RE.test(payload.org)) return null;
      orgId = payload.org;
    }
  }
  let ticketRoomId: string | undefined;
  if (payload.rm !== undefined && payload.rm !== null) {
    if (typeof payload.rm !== "string") return null;
    if (payload.rm.length > 0) {
      if (!SHARD_ID_RE.test(payload.rm)) return null;
      ticketRoomId = payload.rm;
    }
  }
  if (payload.sh !== undefined && payload.sh !== null && !Array.isArray(payload.sh)) {
    return null;
  }
  const rawShards = Array.isArray(payload.sh)
    ? payload.sh.filter((s): s is string => typeof s === "string" && (s === "*" || SHARD_ID_RE.test(s)))
    : undefined;
  const shards = rawShards !== undefined ? rawShards : (orgId ? [orgId] : undefined);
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
    ...(orgId !== undefined ? { orgId } : {}),
    ...(ticketRoomId !== undefined ? { ticketRoomId } : {}),
    authSource: "ticket",
  };
}

async function resolveSessionSecret(request: Request, env: AuthEnv): Promise<string | null> {
  const envRec = env as unknown as Record<string, unknown>;
  const explicit = await resolveSecret(envRec, "BLOODWORKER_SESSION_SECRET");
  if (explicit) return explicit;
  return resolveRealtimeOrApprovalSecret(request, env);
}

export function clearSessionCookieHeader(request: Request): string {
  const secureAttr = request.url.startsWith("https://") ? "; Secure" : "";
  return `bw_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secureAttr}`;
}

export async function issueSessionCookie(
  request: Request,
  env: AuthEnv,
  auth: AuthPrincipal,
  opts?: { ttlSec?: number | undefined }
): Promise<{ cookieValue: string; setCookieHeader: string; expiresAtMs: number }> {
  const secret = await resolveSessionSecret(request, env);
  if (!secret) {
    throw new Error("BLOODWORKER_SESSION_SECRET (or BLOODWORKER_REALTIME_SECRET / WS_TICKET_SECRET / BLOODWORKER_APPROVAL_SECRET) is required to mint session cookies");
  }
  const requestedTtl = Math.min(86400 * 7, Math.max(30, Math.trunc(opts?.ttlSec ?? 3600)));
  let ttlSec = requestedTtl;
  if (typeof auth.expiresAtMs === "number" && Number.isFinite(auth.expiresAtMs)) {
    const remainingSec = Math.floor((auth.expiresAtMs - Date.now()) / 1000);
    if (remainingSec < 1) {
      throw new Error("Authenticating credential has expired and cannot mint a session cookie");
    }
    ttlSec = Math.min(ttlSec, remainingSec);
  }
  const expiresAtMs = Date.now() + ttlSec * 1000;
  const rawOrgId = typeof auth.orgId === "string" && auth.orgId.trim() ? auth.orgId.trim() : undefined;
  const orgId = rawOrgId && SHARD_ID_RE.test(rawOrgId) ? rawOrgId : undefined;
  const payload = {
    t: "bws",
    p: auth.principal,
    s: auth.scope,
    mb: auth.maxBudget,
    ...(Array.isArray(auth.shards) ? { sh: auth.shards } : {}),
    ...(orgId ? { org: orgId } : {}),
    exp: expiresAtMs,
  };
  const payloadB64u = encodeBase64UrlBytes(encoder.encode(JSON.stringify(payload)));
  const signingInput = `bws1.${payloadB64u}`;
  const key = await getHmacSignKey(secret);
  const sigBuf = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  const cookieValue = `${signingInput}.${encodeBase64UrlBytes(new Uint8Array(sigBuf))}`;
  const secureAttr = request.url.startsWith("https://") ? "; Secure" : "";
  const setCookieHeader = `bw_session=${cookieValue}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${ttlSec}${secureAttr}`;
  return { cookieValue, setCookieHeader, expiresAtMs };
}

export async function verifySessionCookie(
  request: Request,
  env: AuthEnv,
  cookieValue: string
): Promise<AuthPrincipal | null> {
  const prefix = cookieValue.startsWith("bws1.") ? "bws1" : cookieValue.startsWith("dsess1.") ? "dsess1" : "";
  if (!prefix) return null;
  const parts = cookieValue.split(".");
  if (parts.length !== 3) return null;
  const payloadPart = parts[1];
  const sigPart = parts[2];
  if (!payloadPart || !sigPart) return null;
  const secret = await resolveSessionSecret(request, env);
  if (!secret) return null;
  const sigBytes = decodeBase64UrlBytes(sigPart);
  if (!sigBytes || sigBytes.length !== 32) return null;
  const key = await getHmacKey(secret);
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes as BufferSource, encoder.encode(`${prefix}.${payloadPart}`));
  if (!valid) return null;
  const payload = decodeBase64UrlJson(payloadPart);
  const expectedType = prefix === "bws1" ? "bws" : "dsess";
  if (!payload || payload.t !== expectedType) return null;
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || Date.now() >= payload.exp) return null;
  if (typeof payload.p !== "string" || !payload.p || CONTROL_CHAR_RE.test(payload.p)) return null;
  if (payload.s !== "read_only" && payload.s !== "standard" && payload.s !== "admin") return null;
  let orgId: string | undefined;
  if (payload.org !== undefined && payload.org !== null) {
    if (typeof payload.org !== "string") return null;
    if (payload.org.length > 0) {
      if (!SHARD_ID_RE.test(payload.org)) return null;
      orgId = payload.org;
    }
  }
  if (payload.sh !== undefined && payload.sh !== null && !Array.isArray(payload.sh)) {
    return null;
  }
  const rawShards = Array.isArray(payload.sh)
    ? payload.sh.filter((s): s is string => typeof s === "string" && (s === "*" || SHARD_ID_RE.test(s)))
    : undefined;
  const shards = rawShards !== undefined ? rawShards : (orgId ? [orgId] : undefined);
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
    ...(orgId !== undefined ? { orgId } : {}),
    expiresAtMs: payload.exp,
    authSource: "cookie",
  };
}

/**
 * First-class browser cookie session endpoint (`/_auth/session`):
 * - `GET /_auth/session`: returns `{ authenticated, principal, scope, authSource }`
 * - `POST /_auth/session`: exchanges `{ passcode }` (constant-time SHA-256 against
 *   `BLOODWORKER_SESSION_PASSCODE`) OR an authenticated `Authorization: Bearer` token
 *   for a signed `HttpOnly; SameSite=Lax; Secure` `bw_session` cookie (least-privilege
 *   `standard` scope by default, never implicit admin).
 * - `DELETE /_auth/session`: clears `bw_session` cookie (CSRF-protected).
 */
export async function handleSessionAuthRoute(
  request: Request,
  env: AuthEnv,
  pathname: string
): Promise<Response | null> {
  if (pathname !== "/_auth/session") return null;
  const method = request.method.toUpperCase();
  const baseHeaders = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };

  if (method === "GET") {
    const auth = await authenticateRequest(request, env);
    return new Response(
      JSON.stringify({
        authenticated: auth.authenticated,
        principal: auth.authenticated ? auth.principal : null,
        scope: auth.authenticated ? auth.scope : null,
        auth_source: auth.authSource ?? "anonymous",
      }),
      { status: 200, headers: baseHeaders }
    );
  }

  if (method === "DELETE") {
    const csrfDenied = checkCookieCsrf(request);
    if (csrfDenied) {
      return new Response(JSON.stringify({ error: csrfDenied.error, code: csrfDenied.code }), {
        status: csrfDenied.status,
        headers: baseHeaders,
      });
    }
    const headers = new Headers(baseHeaders);
    headers.set("Set-Cookie", clearSessionCookieHeader(request));
    return new Response(JSON.stringify({ ok: true, authenticated: false }), { status: 200, headers });
  }

  if (method !== "POST") {
    return new Response(
      JSON.stringify({ error: "Method not allowed", code: "METHOD_NOT_ALLOWED" }),
      { status: 405, headers: { ...baseHeaders, Allow: "GET, POST, DELETE, OPTIONS" } }
    );
  }

  // Login-CSRF protection: reject cross-site Origin/Sec-Fetch-Site AND non-JSON form POSTs (e.g. text/plain)
  const loginCsrfDenied = checkCookieCsrf(request);
  if (loginCsrfDenied) {
    return new Response(JSON.stringify({ error: loginCsrfDenied.error, code: loginCsrfDenied.code }), {
      status: loginCsrfDenied.status,
      headers: baseHeaders,
    });
  }
  const ctHeader = (request.headers.get("Content-Type") || "").split(";")[0]!.trim().toLowerCase();
  if (ctHeader !== "application/json" && !ctHeader.endsWith("+json")) {
    return new Response(
      JSON.stringify({
        error: "POST /_auth/session requires Content-Type: application/json",
        code: "UNSUPPORTED_MEDIA_TYPE",
      }),
      { status: 415, headers: baseHeaders }
    );
  }

  const secret = await resolveSessionSecret(request, env);
  if (!secret) {
    return new Response(
      JSON.stringify({
        error: "Session cookie signing requires BLOODWORKER_SESSION_SECRET (or BLOODWORKER_REALTIME_SECRET / BLOODWORKER_APPROVAL_SECRET)",
        code: "SESSION_SECRET_MISSING",
      }),
      { status: 503, headers: baseHeaders }
    );
  }

  let body: { passcode?: unknown; principal?: unknown; ttl_sec?: unknown } = {};
  try {
    const raw = await request.text();
    if (raw.trim()) {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return new Response(JSON.stringify({ error: "Expected JSON object body", code: PROTOCOL.ERRORS.JSON_DECODE_ERROR }), {
          status: 422,
          headers: baseHeaders,
        });
      }
      body = parsed as typeof body;
    }
  } catch {
    return new Response(JSON.stringify({ error: "Invalid JSON body", code: PROTOCOL.ERRORS.JSON_DECODE_ERROR }), {
      status: 422,
      headers: baseHeaders,
    });
  }

  const ttlSec =
    typeof body.ttl_sec === "number" && Number.isFinite(body.ttl_sec)
      ? Math.min(86400 * 7, Math.max(30, Math.trunc(body.ttl_sec)))
      : 86400;

  let effectiveTtlSec = ttlSec;
  let principalToMint: AuthPrincipal | null = null;
  const authHeader = request.headers.get("Authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const bearerAuth = await authenticateRequest(request, env);
    if (!bearerAuth.authenticated) {
      return new Response(
        JSON.stringify({ error: "Invalid Bearer credentials", code: PROTOCOL.ERRORS.UNAUTHENTICATED }),
        { status: 401, headers: baseHeaders }
      );
    }
    if (typeof bearerAuth.expiresAtMs === "number" && Number.isFinite(bearerAuth.expiresAtMs)) {
      const remainingSec = Math.floor((bearerAuth.expiresAtMs - Date.now()) / 1000);
      if (remainingSec < 30) {
        return new Response(
          JSON.stringify({ error: "Bearer token expires too soon to mint a session cookie", code: PROTOCOL.ERRORS.UNAUTHENTICATED }),
          { status: 401, headers: baseHeaders }
        );
      }
      effectiveTtlSec = Math.min(effectiveTtlSec, remainingSec);
    }
    principalToMint = bearerAuth;
  } else {
    const envRec = env as unknown as Record<string, unknown>;
    const expectedPasscode = await resolveSecret(envRec, "BLOODWORKER_SESSION_PASSCODE");
    if (!expectedPasscode) {
      return new Response(
        JSON.stringify({
          error: "Passcode login is not enabled (configure BLOODWORKER_SESSION_PASSCODE or supply Bearer token)",
          code: PROTOCOL.ERRORS.UNAUTHENTICATED,
        }),
        { status: 401, headers: baseHeaders }
      );
    }
    const provided = typeof body.passcode === "string" ? body.passcode : "";
    const [expHash, gotHash] = await Promise.all([
      crypto.subtle.digest("SHA-256", encoder.encode(expectedPasscode)),
      crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    ]);
    const a = new Uint8Array(expHash);
    const b = new Uint8Array(gotHash);
    let diff = 0;
    for (let i = 0; i < a.length; i++) diff |= (a[i]! ^ b[i]!);
    if (!provided || diff !== 0) {
      return new Response(
        JSON.stringify({ error: "Invalid session passcode", code: PROTOCOL.ERRORS.UNAUTHENTICATED }),
        { status: 401, headers: baseHeaders }
      );
    }
    const rawScope = (await resolveSecret(envRec, "BLOODWORKER_SESSION_SCOPE"))?.trim().toLowerCase() || "standard";
    const sessionScope: AuthPrincipal["scope"] =
      rawScope === "read_only" || rawScope === "admin" ? rawScope : "standard";
    const rawUser =
      typeof body.principal === "string" && /^[a-zA-Z0-9._:@-]{1,64}$/.test(body.principal.trim())
        ? body.principal.trim()
        : "session_user";
    principalToMint = {
      principal: rawUser,
      scope: sessionScope,
      maxBudget: defaultBudgetForScope(sessionScope),
      authenticated: true,
      shards: ["*"],
      authSource: "cookie",
    };
  }

  const issued = await issueSessionCookie(request, env, principalToMint, { ttlSec: effectiveTtlSec });
  const headers = new Headers(baseHeaders);
  headers.set("Set-Cookie", issued.setCookieHeader);
  return new Response(
    JSON.stringify({
      ok: true,
      authenticated: true,
      principal: principalToMint.principal,
      scope: principalToMint.scope,
      expires_at_ms: issued.expiresAtMs,
    }),
    { status: 200, headers }
  );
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
    if (t.startsWith("bw-ticket.")) {
      return { present: true, ticket: t.slice("bw-ticket.".length) };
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
  const auth = await authenticateRequest(request, env);
  if (auth.errorStatus && auth.errorCode) {
    return Response.json(
      { error: auth.errorMessage || "Access denied", code: auth.errorCode },
      { status: auth.errorStatus, headers: { "Cache-Control": "no-store" } }
    );
  }
  if (!auth.authenticated || auth.authSource === "ticket") {
    return Response.json(
      { error: "Authentication required to mint browser realtime tickets", code: PROTOCOL.ERRORS.UNAUTHENTICATED },
      { status: PROTOCOL.UNAUTHORIZED, headers: { "Cache-Control": "no-store" } }
    );
  }
  let body: { ttl_sec?: number; path_prefix?: string; room_id?: string; set_cookie?: boolean; cookie_ttl_sec?: number } = {};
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
  let roomId: string | undefined;
  if (body.room_id !== undefined) {
    if (typeof body.room_id !== "string" || !ROOM_ID_RE.test(body.room_id.trim())) {
      return Response.json(
        { error: "room_id must match ^[a-zA-Z0-9_:-]{1,64}$", code: PROTOCOL.ERRORS.VALIDATION_ERROR },
        { status: PROTOCOL.VALIDATION_ERROR, headers: { "Cache-Control": "no-store" } }
      );
    }
    roomId = body.room_id.trim();
    const deniedRoom = authorizeShardAccess(auth, roomId);
    if (deniedRoom) {
      return Response.json(
        { error: deniedRoom.error, code: PROTOCOL.ERRORS.ROOM_ACCESS_DENIED },
        { status: PROTOCOL.FORBIDDEN, headers: { "Cache-Control": "no-store" } }
      );
    }
  }
  const secret = await resolveRealtimeOrApprovalSecret(request, env);
  if (!secret) {
    return Response.json(
      { error: "BLOODWORKER_REALTIME_SECRET, WS_TICKET_SECRET, or BLOODWORKER_APPROVAL_SECRET is not configured", code: "REALTIME_SECRET_MISSING" },
      { status: PROTOCOL.SERVICE_UNAVAILABLE, headers: { "Cache-Control": "no-store" } }
    );
  }
  const minted = await issueRealtimeTicket(request, env, auth, {
    ttlSec: body.ttl_sec,
    pathPrefix: body.path_prefix,
    roomId,
  });
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  if (body.set_cookie === true) {
    if (typeof auth.expiresAtMs === "number" && Number.isFinite(auth.expiresAtMs)) {
      const remainingSec = Math.floor((auth.expiresAtMs - Date.now()) / 1000);
      if (remainingSec < 30) {
        return Response.json(
          { error: "Authenticating credential expires too soon to mint a session cookie", code: PROTOCOL.ERRORS.UNAUTHENTICATED },
          { status: PROTOCOL.UNAUTHORIZED, headers: { "Cache-Control": "no-store" } }
        );
      }
    }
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
      org_id: auth.orgId ?? null,
      room_id: roomId ?? null,
      ws_subprotocol: `bw-ticket.${minted.ticket}`,
    }),
    { status: PROTOCOL.OK, headers }
  );
}

function isPathnameAllowedForRoomTicket(
  pathname: string,
  ticketRoomId: string,
  principal: AuthPrincipal
): boolean {
  if (!pathname.startsWith("/") || !ticketRoomId || !SHARD_ID_RE.test(ticketRoomId)) return false;
  const segments = decodeSafePathSegments(pathname);
  if (!segments) return false;
  if (segments.length >= 3 && segments[0] === "v1" && segments[1] === "rooms" && segments[2] === ticketRoomId) {
    return authorizeShardAccess(principal, ticketRoomId) === null;
  }
  if (
    segments.length >= 5 &&
    segments[0] === "v1" &&
    segments[1] === "orgs" &&
    segments[3] === "rooms" &&
    segments[4] === ticketRoomId
  ) {
    const orgSeg = segments[2]!;
    if (!SHARD_ID_RE.test(orgSeg)) return false;
    return authorizeShardAccess(principal, orgSeg) === null && authorizeShardAccess(principal, ticketRoomId) === null;
  }
  return false;
}

function checkCookieCsrf(
  request: Request,
  opts?: { requireOriginHeader?: boolean | undefined }
): { status: number; code: string; error: string } | null {
  const method = request.method.toUpperCase();
  const isWsUpgrade = (request.headers.get("Upgrade") || "").trim().toLowerCase() === "websocket";
  if (SAFE_HTTP_METHODS.has(method) && !isWsUpgrade) return null;

  const secFetchSite = request.headers.get("Sec-Fetch-Site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    return {
      status: PROTOCOL.FORBIDDEN,
      code: "CSRF_REJECTED",
      error: isWsUpgrade
        ? "Cross-site cookie-authenticated WebSocket upgrade rejected (CSWSH)"
        : "Cross-site cookie-authenticated state-changing request rejected",
    };
  }

  const originHeader = request.headers.get("Origin");
  if (originHeader !== null) {
    const trimmedOrigin = originHeader.trim();
    if (!trimmedOrigin || trimmedOrigin.toLowerCase() === "null") {
      return {
        status: PROTOCOL.FORBIDDEN,
        code: "CSRF_REJECTED",
        error: "Null or empty Origin rejected for cookie-authenticated state-changing request",
      };
    }
    let reqOrigin: string;
    try {
      reqOrigin = new URL(request.url).origin;
    } catch {
      return {
        status: PROTOCOL.FORBIDDEN,
        code: "CSRF_REJECTED",
        error: "Invalid request URL origin for CSRF check",
      };
    }
    if (trimmedOrigin !== reqOrigin) {
      return {
        status: PROTOCOL.FORBIDDEN,
        code: "CSRF_REJECTED",
        error: isWsUpgrade
          ? "Cross-origin cookie-authenticated WebSocket upgrade rejected (CSWSH)"
          : "Cross-origin cookie-authenticated state-changing request rejected",
      };
    }
    return null;
  }

  // Fail closed on WebSocket upgrades (CSWSH) or strict bw_session mutations when Origin is absent
  if (isWsUpgrade || opts?.requireOriginHeader) {
    if (!isWsUpgrade && secFetchSite === "same-origin") {
      return null;
    }
    return {
      status: PROTOCOL.FORBIDDEN,
      code: "CSRF_REJECTED",
      error: isWsUpgrade
        ? "Missing Origin header on cookie-authenticated WebSocket upgrade (CSWSH)"
        : "Missing Origin header on cookie-authenticated state-changing request",
    };
  }
  return null;
}

async function enforceVerifiedRealtimeTicket(
  request: Request,
  verified: AuthPrincipal,
  pathname: string
): Promise<AuthPrincipal> {
  if (verified.ticketRoomId && !isPathnameAllowedForRoomTicket(pathname, verified.ticketRoomId, verified)) {
    const anon = await anonymousPrincipalFor(request);
    return {
      ...anon,
      principal: `denied_room_ticket_${anon.principal}`,
      scope: "read_only",
      maxBudget: 20,
      authenticated: false,
      shards: [],
      authSource: "anonymous",
      errorStatus: PROTOCOL.FORBIDDEN,
      errorCode: PROTOCOL.ERRORS.ROOM_ACCESS_DENIED,
      errorMessage: "Realtime ticket is bound to a different room",
    };
  }
  return verified;
}

async function verifyMcpOAuthBearerInternal(
  request: Request,
  env: AuthEnv,
  presented: string
): Promise<AuthPrincipal | null> {
  if (!presented.startsWith("dat1.") || env.BLOODWORKER_MCP_OAUTH_ENABLED !== "true") {
    return null;
  }
  const parts = presented.split(".");
  if (parts.length !== 3) return null;
  const payloadPart = parts[1];
  const sigPart = parts[2];
  if (!payloadPart || !sigPart) return null;

  const envRec = env as unknown as Record<string, unknown>;
  const secret =
    (await resolveSecret(envRec, "BLOODWORKER_OAUTH_SECRET")) ||
    (await resolveApprovalSecret(env)) ||
    (isLocalDevAllowed(request, env) ? DEV_APPROVAL_SECRET : "");
  const sigBytes = decodeBase64UrlBytes(sigPart);
  if (!secret || !sigBytes || sigBytes.length !== 32) return null;

  const key = await getHmacKey(secret);
  const valid = await crypto.subtle.verify(
    "HMAC",
    key,
    sigBytes as BufferSource,
    encoder.encode(`dat1.${payloadPart}`)
  );
  if (!valid) return null;

  const payload = decodeBase64UrlJson(payloadPart);
  const nowSec = Math.floor(Date.now() / 1000);
  let origin = "";
  try {
    origin = new URL(request.url).origin.replace(/\/+$/, "");
  } catch {
    // ignore URL error
  }
  const expectedIss = (env.BLOODWORKER_MCP_OAUTH_ISSUER || origin).replace(/\/+$/, "");
  const expectedAud = (env.BLOODWORKER_MCP_OAUTH_RESOURCE || (origin ? `${origin}/mcp` : "")).replace(/\/+$/, "");
  if (
    !payload ||
    payload.t !== "access" ||
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    nowSec >= payload.exp ||
    typeof payload.p !== "string" ||
    !payload.p ||
    CONTROL_CHAR_RE.test(payload.p) ||
    (payload.s !== "read_only" && payload.s !== "standard" && payload.s !== "admin") ||
    (expectedIss && payload.iss !== expectedIss) ||
    (expectedAud && payload.aud !== expectedAud)
  ) {
    return null;
  }

  let orgId: string | undefined;
  if (payload.org !== undefined && payload.org !== null) {
    if (typeof payload.org !== "string") return null;
    if (payload.org.length > 0) {
      if (payload.org === "*" || CONTROL_CHAR_RE.test(payload.org) || !SHARD_ID_RE.test(payload.org)) {
        return null;
      }
      orgId = payload.org;
    }
  }

  if (payload.sh !== undefined && payload.sh !== null && !Array.isArray(payload.sh)) {
    return null;
  }
  const rawShards = Array.isArray(payload.sh)
    ? payload.sh.filter((s): s is string => typeof s === "string" && (s === "*" || SHARD_ID_RE.test(s)))
    : undefined;
  const shards = rawShards !== undefined ? rawShards : (orgId ? [orgId] : undefined);

  if (
    orgId === undefined &&
    Array.isArray(payload.sh) &&
    payload.sh.length === 1 &&
    Array.isArray(shards) &&
    shards.length === 1
  ) {
    const onlyShard = shards[0];
    if (onlyShard && onlyShard !== "*" && SHARD_ID_RE.test(onlyShard)) {
      orgId = onlyShard;
    }
  }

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
    ...(orgId !== undefined ? { orgId } : {}),
    expiresAtMs: payload.exp * 1000,
    authSource: "bearer",
  };
}

export async function authenticateRequest(
  request: Request,
  env: AuthEnv
): Promise<AuthPrincipal> {
  const { pathname, query } = extractUrlPathAndQuery(request.url);
  if (query) {
    const sp = new URLSearchParams(query);
    for (const key of sp.keys()) {
      if (FORBIDDEN_QUERY_AUTH_PARAMS.has(key.toLowerCase())) {
        const anon = await anonymousPrincipalFor(request);
        return {
          ...anon,
          principal: `rejected_query_key_${anon.principal}`,
          scope: "read_only",
          maxBudget: 10,
          authenticated: false,
          authSource: "anonymous",
        };
      }
    }
  }

  const jwksCfg = resolveJwksConfig(request, env);
  const auth = request.headers.get("Authorization");
  if (auth === null) {
    if (isRealtimeBrowserRequest(request, pathname)) {
      const subTicket = readSubprotocolTicket(request.headers.get("Sec-WebSocket-Protocol"));
      if (subTicket.present) {
        const verified = await verifyRealtimeTicket(request, env, subTicket.ticket, pathname);
        if (verified) return enforceVerifiedRealtimeTicket(request, verified, pathname);
        const anon = await anonymousPrincipalFor(request);
        return { ...anon, principal: `invalid_ws_ticket_${anon.principal}`, maxBudget: 20, authenticated: false, authSource: "anonymous" };
      }
      if (query) {
        const sp = new URLSearchParams(query);
        if (sp.has("ticket")) {
          const rawTicket = sp.get("ticket") || "";
          const verified = await verifyRealtimeTicket(request, env, rawTicket, pathname);
          if (verified) return enforceVerifiedRealtimeTicket(request, verified, pathname);
          // If an EventSource ?ticket= expired during a long-lived stream, allow a valid
          // bw_session / Clerk __session cookie to authenticate the auto-reconnect instead of
          // permanently killing EventSource with HTTP 401.
          const rawCookieHdr = request.headers.get("Cookie");
          const hasFallbackCookie =
            Boolean(readCookieValue(rawCookieHdr, "bw_session")) ||
            Boolean(readCookieValue(rawCookieHdr, "__session"));
          if (!hasFallbackCookie) {
            const anon = await anonymousPrincipalFor(request);
            return { ...anon, principal: `invalid_ticket_${anon.principal}`, maxBudget: 20, authenticated: false, authSource: "anonymous" };
          }
        }
      }
    }
    // First-class signed `bw_session` cookie auth across ALL routes (CSRF/CSWSH-protected on mutations & WS upgrades)
    const sessCookie = readCookieValue(request.headers.get("Cookie"), "bw_session");
    if (sessCookie && (sessCookie.startsWith("bws1.") || sessCookie.startsWith("dsess1."))) {
      const verified = await verifySessionCookie(request, env, sessCookie);
      if (verified) {
        const csrfDenied = checkCookieCsrf(request, { requireOriginHeader: true });
        if (csrfDenied) {
          const anon = await anonymousPrincipalFor(request);
          return {
            ...anon,
            principal: `csrf_rejected_${anon.principal}`,
            scope: "read_only",
            maxBudget: 20,
            authenticated: false,
            shards: [],
            authSource: "anonymous",
            errorStatus: csrfDenied.status,
            errorCode: csrfDenied.code,
            errorMessage: csrfDenied.error,
          };
        }
        return verified;
      }
      const anon = await anonymousPrincipalFor(request);
      return { ...anon, principal: `invalid_cookie_${anon.principal}`, maxBudget: 20, authenticated: false, authSource: "anonymous" };
    }
    const clerkSession = readCookieValue(request.headers.get("Cookie"), "__session");
    if (clerkSession) {
      if (jwksCfg && isJwtShape(clerkSession)) {
        const jwtRes = await authenticateJwtJwksDetailed(clerkSession, jwksCfg);
        if (jwtRes && "principal" in jwtRes) {
          const csrfDenied = checkCookieCsrf(request);
          if (csrfDenied) {
            const anon = await anonymousPrincipalFor(request);
            return {
              ...anon,
              principal: `csrf_rejected_${anon.principal}`,
              scope: "read_only",
              maxBudget: 20,
              authenticated: false,
              shards: [],
              authSource: "anonymous",
              errorStatus: csrfDenied.status,
              errorCode: csrfDenied.code,
              errorMessage: csrfDenied.error,
            };
          }
          return { ...jwtRes.principal, authSource: "cookie" };
        }
        if (jwtRes && "errorCode" in jwtRes) {
          const anon = await anonymousPrincipalFor(request);
          return {
            ...anon,
            principal: `invalid_cookie_${anon.principal}`,
            maxBudget: 20,
            authenticated: false,
            shards: [],
            authSource: "anonymous",
            errorStatus: jwtRes.errorStatus,
            errorCode: jwtRes.errorCode,
            errorMessage: jwtRes.errorMessage,
          };
        }
      }
      const anon = await anonymousPrincipalFor(request);
      return { ...anon, principal: `invalid_cookie_${anon.principal}`, maxBudget: 20, authenticated: false, authSource: "anonymous" };
    }
    return anonymousPrincipalFor(request);
  }

  if (!auth.startsWith("Bearer ")) {
    const anon = await anonymousPrincipalFor(request);
    return {
      ...anon,
      principal: `invalid_${anon.principal}`,
      maxBudget: 50,
      authenticated: false,
      authSource: "anonymous",
    };
  }

  const presented = auth.slice(7).trim();
  if (!presented) {
    const anon = await anonymousPrincipalFor(request);
    return {
      ...anon,
      principal: `invalid_${anon.principal}`,
      maxBudget: 50,
      authenticated: false,
      authSource: "anonymous",
    };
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

  const mcpOAuthPrincipal = await verifyMcpOAuthBearerInternal(request, env, presented);
  if (mcpOAuthPrincipal) return mcpOAuthPrincipal;

  if (jwksCfg && isJwtShape(presented)) {
    const jwtRes = await authenticateJwtJwksDetailed(presented, jwksCfg);
    if (jwtRes && "principal" in jwtRes) return jwtRes.principal;
    if (jwtRes && "errorCode" in jwtRes) {
      const anon = await anonymousPrincipalFor(request);
      return {
        ...anon,
        principal: `invalid_${anon.principal}`,
        maxBudget: 50,
        authenticated: false,
        shards: [],
        authSource: "anonymous",
        errorStatus: jwtRes.errorStatus,
        errorCode: jwtRes.errorCode,
        errorMessage: jwtRes.errorMessage,
      };
    }
  }

  const anon = await anonymousPrincipalFor(request);
  return {
    ...anon,
    principal: `invalid_${anon.principal}`,
    maxBudget: 50,
    authenticated: false,
    authSource: "anonymous",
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
    (await resolveApprovalSecret(env)) ||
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
    (await resolveApprovalSecret(env)) ||
    (isLocalDevAllowed(request, env) ? DEV_APPROVAL_SECRET : "");
  if (!secret) {
    throw new Error("BLOODWORKER_APPROVAL_SECRET is required to sign staged mutation commit tokens");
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
    (await resolveApprovalSecret(env)) ||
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
const JWKS_MISS_REFRESH_COOLDOWN_MS = 5 * 1000;
const MAX_JWKS_CACHE_ENTRIES = 32;

interface CachedJwks {
  keys: JsonWebKey[];
  fetchedAtMs: number;
  expiresAtMs: number;
  lastMissRefreshAtMs: number;
}

const jwksCache = new Map<string, CachedJwks>();

export function isAllowedJwksUrl(urlStr: string, allowLoopbackHttp = false): boolean {
  if (!urlStr || typeof urlStr !== "string") return false;
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") {
    return parsed.hostname.length > 0;
  }
  if (parsed.protocol === "http:" && allowLoopbackHttp === true) {
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
  }
  return false;
}

function hasClaimValue(v: unknown): boolean {
  if (typeof v === "string") return v.trim().length > 0;
  if (Array.isArray(v)) return v.some((x) => typeof x === "string" && x.trim().length > 0);
  return false;
}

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

function extractScopeTokens(rawClaim: unknown): string[] {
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
  return tokens;
}

function deriveScopeFromClaim(rawClaim: unknown, allowOrgRoles = true): AgentScope {
  const tokens = extractScopeTokens(rawClaim);
  let scope: AgentScope = "read_only";
  for (const t of tokens) {
    if (t === "admin" || t === "bw:admin" || (allowOrgRoles && t === "org:admin")) {
      return "admin";
    }
    if (
      t === "standard" ||
      t === "write" ||
      t === "bloodworker:standard" ||
      t === "bw:write" ||
      (allowOrgRoles && t === "org:member")
    ) {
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

type JwtVerifyDetailedResult =
  | { principal: AuthPrincipal }
  | { errorStatus: number; errorCode: string; errorMessage: string }
  | null;

async function verifyJwtWithJwkDetailed(
  token: string,
  jwk: JsonWebKey,
  opts?: {
    issuer?: string | null | undefined;
    audience?: string | null | undefined;
    nowSec?: number | undefined;
    scopeClaim?: string | undefined;
    principalClaim?: string | undefined;
  }
): Promise<JwtVerifyDetailedResult> {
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
    return {
      errorStatus: PROTOCOL.UNAUTHORIZED,
      errorCode: "INVALID_TOKEN_CLAIMS",
      errorMessage: `JWT '${principalClaim}' claim is missing or invalid`,
    };
  }
  if (CONTROL_CHAR_RE.test(rawPrincipal)) {
    return {
      errorStatus: PROTOCOL.UNAUTHORIZED,
      errorCode: "INVALID_TOKEN_CLAIMS",
      errorMessage: `JWT '${principalClaim}' claim contains forbidden control characters`,
    };
  }
  const principal = rawPrincipal.trim().slice(0, 128);

  const metadata =
    claims.metadata && typeof claims.metadata === "object" && !Array.isArray(claims.metadata)
      ? (claims.metadata as Record<string, unknown>)
      : undefined;

  let orgId: string | undefined;
  if (claims.org_id !== undefined && claims.org_id !== null) {
    if (typeof claims.org_id !== "string") {
      return {
        errorStatus: PROTOCOL.UNAUTHORIZED,
        errorCode: "INVALID_ORG_CLAIM",
        errorMessage: "JWT org_id claim must be a string",
      };
    }
    if (claims.org_id.length > 0) {
      if (!SHARD_ID_RE.test(claims.org_id)) {
        return {
          errorStatus: PROTOCOL.UNAUTHORIZED,
          errorCode: "INVALID_ORG_CLAIM",
          errorMessage: "JWT org_id claim must match ^[a-zA-Z0-9_:-]{1,64}$",
        };
      }
      orgId = claims.org_id;
    }
  }
  if (metadata?.org_id !== undefined && metadata.org_id !== null) {
    if (typeof metadata.org_id !== "string") {
      return {
        errorStatus: PROTOCOL.UNAUTHORIZED,
        errorCode: "INVALID_ORG_CLAIM",
        errorMessage: "JWT metadata.org_id claim must be a string",
      };
    }
    if (metadata.org_id.length > 0) {
      if (!SHARD_ID_RE.test(metadata.org_id)) {
        return {
          errorStatus: PROTOCOL.UNAUTHORIZED,
          errorCode: "INVALID_ORG_CLAIM",
          errorMessage: "JWT metadata.org_id claim must match ^[a-zA-Z0-9_:-]{1,64}$",
        };
      }
      if (orgId === undefined) {
        orgId = metadata.org_id;
      } else if (orgId !== metadata.org_id) {
        return {
          errorStatus: PROTOCOL.UNAUTHORIZED,
          errorCode: "INVALID_ORG_CLAIM",
          errorMessage: "JWT org_id and metadata.org_id claims conflict",
        };
      }
    }
  }

  const rawTopOrgRole = typeof claims.org_role === "string" ? claims.org_role : undefined;
  const rawMetaOrgRole = typeof metadata?.org_role === "string" ? metadata.org_role : undefined;
  if (
    (rawTopOrgRole !== undefined && CONTROL_CHAR_RE.test(rawTopOrgRole)) ||
    (rawMetaOrgRole !== undefined && CONTROL_CHAR_RE.test(rawMetaOrgRole))
  ) {
    return {
      errorStatus: PROTOCOL.UNAUTHORIZED,
      errorCode: "INVALID_TOKEN_CLAIMS",
      errorMessage: "JWT org_role claim contains forbidden control characters",
    };
  }
  const rawOrgRole =
    rawTopOrgRole && rawTopOrgRole.trim()
      ? rawTopOrgRole.trim()
      : rawMetaOrgRole && rawMetaOrgRole.trim()
        ? rawMetaOrgRole.trim()
        : undefined;
  const orgRole = rawOrgRole ? rawOrgRole.slice(0, 64) : undefined;

  const scopeClaim = opts?.scopeClaim || "scope";
  const explicitScopeSource = hasClaimValue(claims[scopeClaim])
    ? claims[scopeClaim]
    : hasClaimValue(metadata?.scope)
      ? metadata!.scope
      : undefined;
  const hasExplicitScope = explicitScopeSource !== undefined;
  const explicitScopeTokens = hasExplicitScope ? extractScopeTokens(explicitScopeSource) : [];
  const hasOrgPrefixedScopeToken = explicitScopeTokens.some((t) => t.startsWith("org:"));
  const hasExplicitShards = Array.isArray(claims.shards);

  const allowOrgRoles = orgId !== undefined;
  const rawScopeSource = hasExplicitScope ? explicitScopeSource : orgRole;
  let scope = deriveScopeFromClaim(rawScopeSource, allowOrgRoles);

  let shards: string[] | undefined = hasExplicitShards
    ? (claims.shards as unknown[]).filter(
        (s): s is string => typeof s === "string" && (s === "*" || SHARD_ID_RE.test(s))
      )
    : orgId
      ? [orgId]
      : undefined;

  if (!orgId && !hasExplicitShards && (orgRole !== undefined || hasOrgPrefixedScopeToken)) {
    const hasNonOrgScopeToken = explicitScopeTokens.some((t) => !t.startsWith("org:"));
    if (!hasNonOrgScopeToken) {
      scope = "read_only";
      shards = [];
    } else {
      shards = [];
    }
  }

  return {
    principal: {
      principal,
      scope,
      maxBudget: defaultBudgetForScope(scope),
      authenticated: true,
      shards,
      expiresAtMs: claims.exp * 1000,
      ...(orgId !== undefined ? { orgId } : {}),
      ...(orgRole !== undefined ? { orgRole } : {}),
      authSource: "bearer",
    },
  };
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
  const res = await verifyJwtWithJwkDetailed(token, jwk, opts);
  return res && "principal" in res ? res.principal : null;
}

async function fetchJwksKeys(
  jwksUrl: string,
  allowLoopbackHttp: boolean,
  fetchFn?: typeof fetch
): Promise<JsonWebKey[] | null> {
  const fetcher = fetchFn || fetch;
  let resp: Response;
  try {
    resp = await fetcher(jwksUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "manual",
    });
  } catch {
    return null;
  }
  if (!resp || !resp.ok) return null;
  if (resp.status >= 300 && resp.status < 400) return null;
  if (resp.url && resp.url !== jwksUrl && !isAllowedJwksUrl(resp.url, allowLoopbackHttp)) {
    return null;
  }
  let body: unknown;
  try {
    body = await resp.json();
  } catch {
    return null;
  }
  const keysRaw = (body as { keys?: unknown })?.keys;
  if (!Array.isArray(keysRaw)) return null;
  return keysRaw.filter((k): k is JsonWebKey => Boolean(k) && typeof k === "object" && !Array.isArray(k));
}

async function authenticateJwtJwksDetailed(
  token: string,
  cfg: JwksAuthConfig,
  fetchFn?: typeof fetch
): Promise<JwtVerifyDetailedResult> {
  const allowLoopbackHttp = cfg?.allowLoopbackHttp === true;
  if (!token || !cfg?.jwksUrl || !isAllowedJwksUrl(cfg.jwksUrl, allowLoopbackHttp)) return null;
  if (!isJwtShape(token)) return null;

  const firstDot = token.indexOf(".");
  const header = decodeBase64UrlJson(token.slice(0, firstDot));
  if (!header) return null;
  const alg = typeof header.alg === "string" ? header.alg : "";
  if (alg !== "RS256" && alg !== "ES256") return null;
  const kid = typeof header.kid === "string" ? header.kid : null;

  const nowMs = Date.now();
  let cached = jwksCache.get(cfg.jwksUrl);
  let didRefresh = false;
  if (!cached || nowMs >= cached.expiresAtMs) {
    const keys = await fetchJwksKeys(cfg.jwksUrl, allowLoopbackHttp, fetchFn);
    if (!keys) return null;
    if (jwksCache.size >= MAX_JWKS_CACHE_ENTRIES) {
      jwksCache.clear();
    }
    cached = {
      keys,
      fetchedAtMs: nowMs,
      expiresAtMs: nowMs + JWKS_CACHE_TTL_MS,
      lastMissRefreshAtMs: 0,
    };
    jwksCache.set(cfg.jwksUrl, cached);
    didRefresh = true;
  }

  const verifyOpts = {
    issuer: cfg.issuer ?? null,
    audience: cfg.audience ?? null,
    scopeClaim: cfg.scopeClaim,
    principalClaim: cfg.principalClaim,
  };

  if (kid) {
    let matchedKey = cached.keys.find((k) => (k as JsonWebKey & { kid?: string }).kid === kid);
    if (!matchedKey) {
      if (
        !didRefresh &&
        (cached.lastMissRefreshAtMs === 0 || nowMs - cached.lastMissRefreshAtMs >= JWKS_MISS_REFRESH_COOLDOWN_MS)
      ) {
        const refreshedKeys = await fetchJwksKeys(cfg.jwksUrl, allowLoopbackHttp, fetchFn);
        if (refreshedKeys) {
          cached = {
            keys: refreshedKeys,
            fetchedAtMs: nowMs,
            expiresAtMs: nowMs + JWKS_CACHE_TTL_MS,
            lastMissRefreshAtMs: nowMs,
          };
          jwksCache.set(cfg.jwksUrl, cached);
          matchedKey = cached.keys.find((k) => (k as JsonWebKey & { kid?: string }).kid === kid);
        } else {
          cached.lastMissRefreshAtMs = nowMs;
        }
      } else if (didRefresh) {
        cached.lastMissRefreshAtMs = nowMs;
      }
    }
    if (!matchedKey) return null;
    return verifyJwtWithJwkDetailed(token, matchedKey, verifyOpts);
  }

  const expectedKty = alg === "RS256" ? "RSA" : "EC";
  const candidates = cached.keys.filter((k) => k.kty === expectedKty).slice(0, 5);
  let lastError: JwtVerifyDetailedResult = null;
  for (const jwk of candidates) {
    const res = await verifyJwtWithJwkDetailed(token, jwk, verifyOpts);
    if (res && "principal" in res) return res;
    if (res && "errorCode" in res) lastError = res;
  }
  return lastError;
}

export async function authenticateJwtJwks(
  token: string,
  cfg: JwksAuthConfig,
  fetchFn?: typeof fetch
): Promise<AuthPrincipal | null> {
  const res = await authenticateJwtJwksDetailed(token, cfg, fetchFn);
  return res && "principal" in res ? res.principal : null;
}
