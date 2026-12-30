/**
 * Pure Web Crypto (crypto.subtle) OAuth 2.1 + PKCE (S256) + Dynamic Client Registration
 * handler for Remote MCP (`@drippy.mcp oauth=true`), backed by Blood `drippy_oauth_policy`.
 */
import {
  authenticateRequest,
  DEV_APPROVAL_SECRET,
  isLocalDevAllowed,
  isValidShardId,
  resolveSecret,
  type AgentScope,
  type AuthEnv,
} from "./auth";
import { PROTOCOL, assertExhaustive, type OAuthPolicyDecision } from "./blood-abi.generated";
import { getActivePrintedPolicyKernel, type OAuthPolicyFrameInput } from "./wasm-bridge-core";

export interface McpOAuthEnv extends AuthEnv {
  DRIPPY_OAUTH_SECRET?: string | undefined;
  BLOODWORKER_APPROVAL_SECRET?: string | undefined;
  DRIPPY_APPROVAL_SECRET?: string | undefined;
  BLOODWORKER_DEV_MODE?: string | undefined;
  DRIPPY_DEV_MODE?: string | undefined;
  SERVICE_DO?:
    | { idFromName(name: string): unknown; get(id: unknown): { consumeNonce(nonce: string, expMs: number): Promise<boolean> | boolean } }
    | undefined;
  [key: string]: unknown;
}
export interface McpOAuthConfig { enabled: boolean; issuer?: string | undefined; resource?: string | undefined; scopes: string[]; }
export interface VerifiedMcpBearer {
  principal: string;
  scope: AgentScope;
  clientId: string;
  orgId?: string | undefined;
  shards?: string[] | undefined;
}
export interface OAuthPolicyKernel { evalOAuthPolicy(input: OAuthPolicyFrameInput): OAuthPolicyDecision | null; }

let registeredOAuthKernel: OAuthPolicyKernel | null = null;
export function registerOAuthPolicyKernel(kernel: OAuthPolicyKernel | null): void { registeredOAuthKernel = kernel; }
function resolveOAuthKernel(): OAuthPolicyKernel | null { return registeredOAuthKernel ?? getActivePrintedPolicyKernel(); }

interface SignedClientPayload { t: "client"; cid: string; n: string; r: string[]; iat: number; }
interface SignedCodePayload { t: "code"; cid: string; r: string; cc: string; p: string; s: AgentScope; sh?: string[] | undefined; org?: string | undefined; mb: number; iat: number; exp: number; jti: string; }
interface SignedAccessPayload { t: "access"; cid: string; p: string; s: AgentScope; sh?: string[] | undefined; org?: string | undefined; mb: number; iss: string; aud: string; iat: number; exp: number; jti: string; }

const usedOAuthCodeJtis = new Map<string, number>();
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const B64U_RE = /^[A-Za-z0-9_-]+$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{1,128}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const oauthHmacSignCache = new Map<string, Promise<CryptoKey>>();
const oauthHmacVerifyCache = new Map<string, Promise<CryptoKey>>();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(input: string): Uint8Array | null {
  if (!input || !B64U_RE.test(input)) return null;
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (input.length % 4)) % 4);
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    return out;
  } catch { return null; }
}

function randomBase64Url(byteLen: number): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return base64UrlEncode(buf);
}

function getHmacKeyCached(cache: Map<string, Promise<CryptoKey>>, secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  let cached = cache.get(secret);
  if (!cached) {
    cached = crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]);
    if (cache.size >= 16) cache.clear();
    cache.set(secret, cached);
  }
  return cached;
}

async function signEnvelope(prefix: string, payload: object, secret: string): Promise<string> {
  const signingInput = `${prefix}.${base64UrlEncode(encoder.encode(JSON.stringify(payload)))}`;
  const sig = await crypto.subtle.sign("HMAC", await getHmacKeyCached(oauthHmacSignCache, secret, "sign"), encoder.encode(signingInput));
  return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;
}

async function verifyEnvelope<T>(token: string, expectedPrefix: string, secret: string): Promise<T | null> {
  if (!token || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== expectedPrefix || !parts[1] || !parts[2]) return null;
  const sigBytes = base64UrlDecode(parts[2]);
  if (!sigBytes || sigBytes.length !== 32) return null;
  const valid = await crypto.subtle.verify("HMAC", await getHmacKeyCached(oauthHmacVerifyCache, secret, "verify"), sigBytes as BufferSource, encoder.encode(`${expectedPrefix}.${parts[1]}`));
  if (!valid) return null;
  const payloadBytes = base64UrlDecode(parts[1]);
  if (!payloadBytes) return null;
  try { return JSON.parse(decoder.decode(payloadBytes)) as T; } catch { return null; }
}

function constantTimeStrEq(a: string, b: string): boolean {
  const ba = encoder.encode(a);
  const bb = encoder.encode(b);
  const maxLen = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) diff |= (i < ba.length ? ba[i]! : 0) ^ (i < bb.length ? bb[i]! : 0);
  return diff === 0;
}

export async function computePkceS256(codeVerifier: string): Promise<string> {
  return base64UrlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(codeVerifier))));
}

export async function verifyPkceS256(codeVerifier: string, codeChallenge: string): Promise<boolean> {
  if (!codeVerifier || !codeChallenge || !B64U_RE.test(codeChallenge)) return false;
  return constantTimeStrEq(await computePkceS256(codeVerifier), codeChallenge);
}

function isAllowedRedirectUri(raw: string): boolean {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return false;
  let parsed: URL;
  try { parsed = new URL(raw); } catch { return false; }
  if (parsed.hash) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    const h = parsed.hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
  }
  return false;
}

function scopeRank(s: AgentScope): number { return s === "admin" ? 2 : s === "standard" ? 1 : 0; }
function scopeFromRank(rank: number): AgentScope { return rank >= 2 ? "admin" : rank === 1 ? "standard" : "read_only"; }

function maxAllowedScopeRank(allowedSet: Set<string>): number {
  if (allowedSet.size === 0) return 2;
  let maxRank = 0;
  for (const s of allowedSet) {
    if (s === "admin" || s === "drippy:admin") return 2;
    if ((s === "write" || s === "standard" || s === "drippy:write") && maxRank < 1) maxRank = 1;
  }
  return maxRank;
}

function resolveRequestedScope(requestedRaw: string | null, callerScope: AgentScope, allowedScopes: string[]): AgentScope {
  const allowedSet = new Set(allowedScopes.map((s) => s.trim().toLowerCase()).filter(Boolean));
  const effectiveMaxRank = Math.min(scopeRank(callerScope), maxAllowedScopeRank(allowedSet));
  if (!requestedRaw || !requestedRaw.trim()) return scopeFromRank(effectiveMaxRank);
  const allowStandardAlias = allowedSet.has("write") || allowedSet.has("standard") || allowedSet.has("drippy:write");
  let desired: AgentScope = "read_only";
  for (const tok of requestedRaw.trim().toLowerCase().split(/[\s,]+/).filter(Boolean)) {
    const allowedOk =
      allowedSet.size === 0 ||
      allowedSet.has(tok) ||
      tok === "read" ||
      tok === "read_only" ||
      (tok === "standard" && allowStandardAlias);
    if (!allowedOk) continue;
    if (tok === "admin" || tok === "drippy:admin") desired = "admin";
    else if ((tok === "write" || tok === "standard" || tok === "drippy:write") && scopeRank(desired) < 1) desired = "standard";
  }
  return scopeFromRank(Math.min(scopeRank(desired), effectiveMaxRank));
}

function jsonRawResponse(bodyJson: string, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(bodyJson, { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", Pragma: "no-cache", ...extraHeaders } });
}
function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return jsonRawResponse(JSON.stringify(body), status, extraHeaders);
}

function isOAuthLocalDev(request: Request, env: McpOAuthEnv | Record<string, unknown>): boolean {
  const e = env as McpOAuthEnv;
  const devMode = e.BLOODWORKER_DEV_MODE ?? e.DRIPPY_DEV_MODE;
  if (devMode !== "true") return false;
  return isLocalDevAllowed(request, {
    ...e,
    BLOODWORKER_DEV_MODE: devMode,
    DRIPPY_DEV_MODE: devMode,
  } as AuthEnv);
}

async function resolveOAuthSecret(request: Request, env: McpOAuthEnv | Record<string, unknown>): Promise<string> {
  const envRec = env as Record<string, unknown>;
  return (
    (await resolveSecret(envRec, "DRIPPY_OAUTH_SECRET")) ||
    (await resolveSecret(envRec, "BLOODWORKER_APPROVAL_SECRET")) ||
    (await resolveSecret(envRec, "DRIPPY_APPROVAL_SECRET")) ||
    (isOAuthLocalDev(request, env) ? DEV_APPROVAL_SECRET : "")
  );
}

export async function verifyMcpOAuthBearer(token: string, secret: string): Promise<VerifiedMcpBearer | null> {
  const payload = await verifyEnvelope<SignedAccessPayload>(token, "dat1", secret);
  if (
    !payload ||
    payload.t !== "access" ||
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    Math.floor(Date.now() / 1000) >= payload.exp
  ) {
    return null;
  }
  if (
    typeof payload.p !== "string" ||
    !payload.p ||
    CONTROL_CHAR_RE.test(payload.p) ||
    typeof payload.cid !== "string" ||
    !payload.cid ||
    (payload.s !== "read_only" && payload.s !== "standard" && payload.s !== "admin")
  ) {
    return null;
  }
  let orgId: string | undefined;
  if (payload.org !== undefined && payload.org !== null) {
    if (typeof payload.org !== "string") return null;
    if (payload.org.length > 0) {
      if (payload.org === "*" || CONTROL_CHAR_RE.test(payload.org) || !isValidShardId(payload.org)) return null;
      orgId = payload.org;
    }
  }
  if (payload.sh !== undefined && payload.sh !== null && !Array.isArray(payload.sh)) {
    return null;
  }
  const rawShards = Array.isArray(payload.sh)
    ? payload.sh.filter((s): s is string => typeof s === "string" && (s === "*" || isValidShardId(s)))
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
    if (onlyShard && onlyShard !== "*" && isValidShardId(onlyShard)) {
      orgId = onlyShard;
    }
  }
  return {
    principal: payload.p,
    scope: payload.s,
    clientId: payload.cid,
    ...(orgId !== undefined ? { orgId } : {}),
    ...(shards !== undefined ? { shards } : {}),
  };
}

export async function handleMcpOAuthRoute(request: Request, env: McpOAuthEnv | Record<string, unknown>, pathname: string, cfg: McpOAuthConfig): Promise<Response | null> {
  if (!cfg.enabled) return null;
  const normalizedPath = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  const url = new URL(request.url);
  const issuer = (cfg.issuer || url.origin).replace(/\/+$/, "");
  const resource = (cfg.resource || `${url.origin}/mcp`).replace(/\/+$/, "");
  const scopes = Array.isArray(cfg.scopes) && cfg.scopes.length > 0 ? cfg.scopes : ["read", "write"];
  const nowSec = Math.floor(Date.now() / 1000);

  const oauthKernel = resolveOAuthKernel();
  if (request.method === "GET" && (normalizedPath === "/.well-known/oauth-authorization-server" || normalizedPath === "/.well-known/oauth-protected-resource")) {
    const isProtected = normalizedPath === "/.well-known/oauth-protected-resource";
    const decision: OAuthPolicyDecision =
      oauthKernel?.evalOAuthPolicy({ op: 1, flags: isProtected ? 1 : 0, nowSec, expSec: nowSec + 300, strings: [issuer, resource, scopes.join(",")] }) ??
      {
        kind: "allow_metadata", status: 200,
        bodyJson: JSON.stringify(isProtected
          ? { resource, authorization_servers: [issuer], bearer_methods_supported: ["header"], scopes_supported: scopes }
          : { issuer, authorization_endpoint: `${issuer}/oauth/authorize`, token_endpoint: `${issuer}/oauth/token`, registration_endpoint: `${issuer}/oauth/register`, response_types_supported: ["code"], grant_types_supported: ["authorization_code"], code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"], scopes_supported: scopes }),
      };
    switch (decision.kind) {
      case "allow_metadata": return jsonRawResponse(decision.bodyJson, decision.status, { "Cache-Control": "public, max-age=300" });
      case "deny": return jsonResponse({ error: decision.error, error_description: decision.errorDescription }, decision.status);
      case "allow_client": case "allow_authorize": case "allow_token": return jsonResponse({ error: "server_error" }, PROTOCOL.INTERNAL_ERROR);
      default: return assertExhaustive(decision, "OAuthPolicyDecision");
    }
  }

  if (request.method === "POST" && normalizedPath === "/oauth/register") {
    const secret = await resolveOAuthSecret(request, env);
    if (!secret) return jsonResponse({ error: "server_error", error_description: "OAuth signing secret is not configured" }, PROTOCOL.SERVICE_UNAVAILABLE);
    let body: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return jsonResponse({ error: "invalid_client_metadata", error_description: "Expected JSON object" }, PROTOCOL.BAD_REQUEST);
      body = parsed as Record<string, unknown>;
    } catch { return jsonResponse({ error: "invalid_client_metadata", error_description: "Malformed JSON body" }, PROTOCOL.BAD_REQUEST); }

    const rawUris = body.redirect_uris;
    const clientName = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 120) : "mcp-client";
    const decision: OAuthPolicyDecision = (() => {
      if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 10) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_redirect_uri", errorDescription: "redirect_uris must be a non-empty array (max 10)" };
      if (oauthKernel && rawUris.every((u) => typeof u === "string" && u.length > 0 && !u.includes("\n"))) {
        const w = oauthKernel.evalOAuthPolicy({ op: 2, flags: 0, nowSec, expSec: nowSec, strings: [clientName, (rawUris as string[]).join("\n")] });
        if (w) return w;
      }
      const redirectUris: string[] = [];
      for (const u of rawUris) {
        if (typeof u !== "string" || !isAllowedRedirectUri(u)) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_redirect_uri", errorDescription: `Disallowed redirect_uri '${String(u)}' (HTTPS or loopback HTTP without fragment required)` };
        if (!redirectUris.includes(u)) redirectUris.push(u);
      }
      return { kind: "allow_client", status: 201, clientName, redirectUris };
    })();

    switch (decision.kind) {
      case "allow_client": {
        const redirectUris = [...decision.redirectUris];
        const clientId = await signEnvelope("dcl1", { t: "client", cid: `cid_${randomBase64Url(12)}`, n: decision.clientName, r: redirectUris, iat: nowSec } satisfies SignedClientPayload, secret);
        return jsonResponse({ client_id: clientId, client_name: decision.clientName, redirect_uris: redirectUris, grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none", client_id_issued_at: nowSec }, decision.status);
      }
      case "deny": return jsonResponse({ error: decision.error, error_description: decision.errorDescription }, decision.status);
      case "allow_metadata": case "allow_authorize": case "allow_token": return jsonResponse({ error: "server_error" }, PROTOCOL.INTERNAL_ERROR);
      default: return assertExhaustive(decision, "OAuthPolicyDecision");
    }
  }

  if (request.method === "GET" && normalizedPath === "/oauth/authorize") {
    const secret = await resolveOAuthSecret(request, env);
    if (!secret) return jsonResponse({ error: "server_error", error_description: "OAuth signing secret is not configured" }, PROTOCOL.SERVICE_UNAVAILABLE);
    const responseType = url.searchParams.get("response_type");
    const clientId = url.searchParams.get("client_id") || "";
    const redirectUri = url.searchParams.get("redirect_uri") || "";
    const codeChallenge = url.searchParams.get("code_challenge") || "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "";
    const state = url.searchParams.get("state");
    const requestedScope = url.searchParams.get("scope");
    const [client, auth] = await Promise.all([verifyEnvelope<SignedClientPayload>(clientId, "dcl1", secret), authenticateRequest(request, env as AuthEnv)]);

    const decision: OAuthPolicyDecision = (() => {
      if (oauthKernel) {
        const w = oauthKernel.evalOAuthPolicy({
          op: 3, flags: (auth.authenticated ? 1 : 0) | ((scopeRank(auth.scope) & 3) << 1), nowSec, expSec: nowSec + 120,
          strings: [responseType ?? "", redirectUri, client && client.t === "client" ? client.r.join("\n") : "", codeChallenge, codeChallengeMethod, requestedScope ?? "", scopes.join(",")],
        });
        if (w) return w;
      }
      if (!client || client.t !== "client") return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_client", errorDescription: "Invalid or unrecognized client_id" };
      if (!redirectUri || !client.r.includes(redirectUri)) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_request", errorDescription: "redirect_uri does not match registered client redirect_uris" };
      if (responseType !== "code") return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "unsupported_response_type", errorDescription: "Only response_type=code is supported" };
      if (codeChallengeMethod !== "S256") return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_request", errorDescription: "PKCE code_challenge_method=S256 is required" };
      if (!codeChallenge || !B64U_RE.test(codeChallenge) || codeChallenge.length < 32 || codeChallenge.length > 128) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_request", errorDescription: "Missing or malformed PKCE code_challenge" };
      if (!auth.authenticated) return { kind: "deny", status: PROTOCOL.UNAUTHORIZED, error: "login_required", errorDescription: "Caller authentication required to issue an authorization code" };
      return { kind: "allow_authorize", grantedScope: resolveRequestedScope(requestedScope, auth.scope, scopes) };
    })();

    switch (decision.kind) {
      case "allow_authorize": {
        const rawOrg = typeof auth.orgId === "string" && auth.orgId.trim() ? auth.orgId.trim() : undefined;
        const org = rawOrg && isValidShardId(rawOrg) ? rawOrg : undefined;
        const code = await signEnvelope("dac1", {
          t: "code", cid: clientId, r: redirectUri, cc: codeChallenge, p: auth.principal, s: decision.grantedScope,
          ...(Array.isArray(auth.shards) ? { sh: auth.shards } : {}),
          ...(org ? { org } : {}),
          mb: auth.maxBudget, iat: nowSec, exp: nowSec + 120, jti: randomBase64Url(12),
        } satisfies SignedCodePayload, secret);
        const target = new URL(redirectUri);
        target.searchParams.set("code", code);
        if (state) target.searchParams.set("state", state);
        return new Response(null, { status: PROTOCOL.FOUND, headers: { Location: target.toString(), "Cache-Control": "no-store", Pragma: "no-cache" } });
      }
      case "deny":
        if (decision.status === PROTOCOL.UNAUTHORIZED) {
          return jsonResponse({ error: decision.error, error_description: decision.errorDescription, resource_metadata: `${issuer}/.well-known/oauth-protected-resource` }, PROTOCOL.UNAUTHORIZED, { "WWW-Authenticate": `Bearer realm="drippy-mcp", resource_metadata="${issuer}/.well-known/oauth-protected-resource"` });
        }
        return jsonResponse({ error: decision.error, error_description: decision.errorDescription }, decision.status);
      case "allow_metadata": case "allow_client": case "allow_token": return jsonResponse({ error: "server_error" }, PROTOCOL.INTERNAL_ERROR);
      default: return assertExhaustive(decision, "OAuthPolicyDecision");
    }
  }

  if (request.method === "POST" && normalizedPath === "/oauth/token") {
    const secret = await resolveOAuthSecret(request, env);
    if (!secret) return jsonResponse({ error: "server_error", error_description: "OAuth signing secret is not configured" }, PROTOCOL.SERVICE_UNAVAILABLE);

    const svcDoNs = env.SERVICE_DO as { idFromName(name: string): unknown; get(id: unknown): { consumeNonce(nonce: string, expMs: number): Promise<boolean> | boolean } } | undefined;
    const hasServiceDo = Boolean(svcDoNs && typeof svcDoNs.idFromName === "function" && typeof svcDoNs.get === "function");
    const localDev = isOAuthLocalDev(request, env);

    // CRITICAL HARDENING FIX (Spec Section 1 #7): Fail closed in production when SERVICE_DO is absent!
    if (!hasServiceDo && !localDev) {
      return jsonResponse({ error: "server_error", code: PROTOCOL.ERRORS.OAUTH_NONCE_STORE_UNAVAILABLE, error_description: "Durable nonce store (SERVICE_DO) is required in production" }, PROTOCOL.SERVICE_UNAVAILABLE);
    }

    const params: Record<string, string> = {};
    try {
      if ((request.headers.get("Content-Type") || "").toLowerCase().includes("application/json")) {
        const parsed = await request.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return jsonResponse({ error: "invalid_request", error_description: "Expected JSON object" }, PROTOCOL.BAD_REQUEST);
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) if (typeof v === "string") params[k] = v;
      } else {
        for (const [k, v] of new URLSearchParams(await request.text()).entries()) params[k] = v;
      }
    } catch { return jsonResponse({ error: "invalid_request", error_description: "Malformed token request body" }, PROTOCOL.BAD_REQUEST); }

    const grantType = params.grant_type || "";
    const code = params.code || "";
    const codeVerifier = params.code_verifier || "";
    const clientId = params.client_id || "";
    const redirectUri = params.redirect_uri || "";

    const codePayload = code ? await verifyEnvelope<SignedCodePayload>(code, "dac1", secret) : null;
    const cidMatches = Boolean(codePayload && constantTimeStrEq(codePayload.cid, clientId));
    const pkceOk = codePayload && PKCE_VERIFIER_RE.test(codeVerifier) ? await verifyPkceS256(codeVerifier, codePayload.cc) : false;

    let jtiFresh = false;
    if (grantType === "authorization_code" && codePayload && codePayload.t === "code" && nowSec < codePayload.exp && cidMatches && codePayload.r === redirectUri && pkceOk) {
      const nonceKey = `oauth_code:${codePayload.jti}`;
      const expMs = codePayload.exp * 1000;
      if (hasServiceDo && svcDoNs) {
        jtiFresh = await svcDoNs.get(svcDoNs.idFromName("global")).consumeNonce(nonceKey, expMs);
      } else if (localDev) {
        const nowMs = Date.now();
        for (const [k, exp] of usedOAuthCodeJtis) if (exp <= nowMs) usedOAuthCodeJtis.delete(k);
        if (!usedOAuthCodeJtis.has(nonceKey)) { usedOAuthCodeJtis.set(nonceKey, expMs); jtiFresh = true; }
      }
    }

    const decision: OAuthPolicyDecision = (() => {
      if (oauthKernel && code) {
        const w = oauthKernel.evalOAuthPolicy({
          op: 4, flags: (!jtiFresh ? 1 : 0) | (pkceOk ? 2 : 0), nowSec, expSec: codePayload?.exp ?? 0,
          strings: [grantType, codeVerifier, clientId, codePayload && codePayload.t === "code" ? codePayload.cid : "", redirectUri, codePayload?.r ?? ""],
        });
        if (w) return w;
      }
      if (grantType !== "authorization_code") return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "unsupported_grant_type", errorDescription: "Only grant_type=authorization_code is supported" };
      if (!code || !codeVerifier || !clientId || !redirectUri) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_request", errorDescription: "code, code_verifier, client_id, and redirect_uri are required" };
      if (!PKCE_VERIFIER_RE.test(codeVerifier)) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_grant", errorDescription: "Invalid PKCE code_verifier format" };
      if (!codePayload || codePayload.t !== "code") return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_grant", errorDescription: "Invalid authorization code" };
      if (nowSec >= codePayload.exp) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_grant", errorDescription: "Authorization code expired" };
      if (!cidMatches) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_grant", errorDescription: "client_id mismatch" };
      if (codePayload.r !== redirectUri) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_grant", errorDescription: "redirect_uri mismatch" };
      if (!pkceOk) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_grant", errorDescription: "PKCE code_verifier verification failed" };
      if (!jtiFresh) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, error: "invalid_grant", errorDescription: "Authorization code has already been used" };
      return { kind: "allow_token", expiresInSec: 3600 };
    })();

    switch (decision.kind) {
      case "allow_token": {
        const c = codePayload!;
        const org = typeof c.org === "string" && isValidShardId(c.org) ? c.org : undefined;
        const accessToken = await signEnvelope("dat1", {
          t: "access", cid: c.cid, p: c.p, s: c.s,
          ...(Array.isArray(c.sh) ? { sh: c.sh } : {}),
          ...(org ? { org } : {}),
          mb: c.mb, iss: issuer, aud: resource, iat: nowSec, exp: nowSec + decision.expiresInSec, jti: randomBase64Url(12),
        } satisfies SignedAccessPayload, secret);
        return jsonResponse({ access_token: accessToken, token_type: "Bearer", expires_in: decision.expiresInSec, scope: c.s, resource }, PROTOCOL.OK);
      }
      case "deny":
        return jsonResponse({ error: decision.error, ...(decision.errorDescription === "Authorization code has already been used" ? { code: PROTOCOL.ERRORS.OAUTH_CODE_REPLAYED } : {}), error_description: decision.errorDescription }, decision.status);
      case "allow_metadata": case "allow_client": case "allow_authorize": return jsonResponse({ error: "server_error" }, PROTOCOL.INTERNAL_ERROR);
      default: return assertExhaustive(decision, "OAuthPolicyDecision");
    }
  }
  return null;
}
