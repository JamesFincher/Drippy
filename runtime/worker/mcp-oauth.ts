/**
 * Pure Web Crypto (crypto.subtle) OAuth 2.1 + PKCE (S256) + Dynamic Client Registration
 * handler for Remote MCP (`@drippy.mcp oauth=true`).
 *
 * Security invariants:
 * - Strictly Web Crypto (`crypto.subtle`) — never pre-alpha Blood `std.crypto`.
 * - Enforces PKCE `S256` exclusively (rejects `plain` or missing challenges).
 * - Stateless domain-separated HMAC-SHA256 tokens (`dcl1.`, `dac1.`, `dat1.`) prevent cross-token confusion.
 * - Constant-time PKCE verifier check and Web Crypto HMAC verification.
 */

import {
  authenticateRequest,
  DEV_APPROVAL_SECRET,
  isLocalDevAllowed,
  resolveSecret,
  type AgentScope,
  type AuthEnv,
} from "./auth";

export interface McpOAuthConfig {
  enabled: boolean;
  issuer?: string;
  resource?: string;
  scopes: string[];
}

export interface VerifiedMcpBearer {
  principal: string;
  scope: AgentScope;
  clientId: string;
}

interface SignedClientPayload {
  t: "client";
  cid: string;
  n: string;
  r: string[];
  iat: number;
}

interface SignedCodePayload {
  t: "code";
  cid: string;
  r: string;
  cc: string;
  p: string;
  s: AgentScope;
  sh?: string[];
  mb: number;
  iat: number;
  exp: number;
  jti: string;
}

interface SignedAccessPayload {
  t: "access";
  cid: string;
  p: string;
  s: AgentScope;
  sh?: string[];
  mb: number;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
  jti: string;
}

const usedOAuthCodeJtis = new Map<string, number>();

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const B64U_RE = /^[A-Za-z0-9_-]+$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{1,128}$/;

const oauthHmacSignCache = new Map<string, Promise<CryptoKey>>();
const oauthHmacVerifyCache = new Map<string, Promise<CryptoKey>>();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(input: string): Uint8Array | null {
  if (!input || !B64U_RE.test(input)) return null;
  const padLen = (4 - (input.length % 4)) % 4;
  const b64 = input.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat(padLen);
  try {
    const binary = atob(b64);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

function randomBase64Url(byteLen: number): string {
  const buf = new Uint8Array(byteLen);
  crypto.getRandomValues(buf);
  return base64UrlEncode(buf);
}

function getSignKey(secret: string): Promise<CryptoKey> {
  let cached = oauthHmacSignCache.get(secret);
  if (!cached) {
    cached = crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    if (oauthHmacSignCache.size >= 16) oauthHmacSignCache.clear();
    oauthHmacSignCache.set(secret, cached);
  }
  return cached;
}

function getVerifyKey(secret: string): Promise<CryptoKey> {
  let cached = oauthHmacVerifyCache.get(secret);
  if (!cached) {
    cached = crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"]
    );
    if (oauthHmacVerifyCache.size >= 16) oauthHmacVerifyCache.clear();
    oauthHmacVerifyCache.set(secret, cached);
  }
  return cached;
}

async function signEnvelope(prefix: string, payload: object, secret: string): Promise<string> {
  const payloadB64u = base64UrlEncode(encoder.encode(JSON.stringify(payload)));
  const signingInput = `${prefix}.${payloadB64u}`;
  const key = await getSignKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(signingInput));
  return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;
}

async function verifyEnvelope<T>(token: string, expectedPrefix: string, secret: string): Promise<T | null> {
  if (!token || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== expectedPrefix) return null;
  const payloadB64u = parts[1];
  const sigBytes = base64UrlDecode(parts[2]);
  if (!sigBytes || sigBytes.length !== 32) return null;

  const key = await getVerifyKey(secret);
  const signingInput = `${expectedPrefix}.${payloadB64u}`;
  const valid = await crypto.subtle.verify("HMAC", key, sigBytes as BufferSource, encoder.encode(signingInput));
  if (!valid) return null;

  const payloadBytes = base64UrlDecode(payloadB64u);
  if (!payloadBytes) return null;
  try {
    return JSON.parse(decoder.decode(payloadBytes)) as T;
  } catch {
    return null;
  }
}

function constantTimeStrEq(a: string, b: string): boolean {
  const ba = encoder.encode(a);
  const bb = encoder.encode(b);
  const maxLen = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    const ca = i < ba.length ? ba[i] : 0;
    const cb = i < bb.length ? bb[i] : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}

/**
 * Computes RFC 7636 PKCE S256 code challenge: `BASE64URL(SHA-256(ASCII(codeVerifier)))`.
 */
export async function computePkceS256(codeVerifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(codeVerifier));
  return base64UrlEncode(new Uint8Array(digest));
}

/**
 * Constant-time RFC 7636 PKCE S256 verifier check.
 */
export async function verifyPkceS256(codeVerifier: string, codeChallenge: string): Promise<boolean> {
  if (!codeVerifier || !codeChallenge || !B64U_RE.test(codeChallenge)) {
    return false;
  }
  const expected = await computePkceS256(codeVerifier);
  return constantTimeStrEq(expected, codeChallenge);
}

function isAllowedRedirectUri(raw: string): boolean {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 2048) return false;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.hash) return false;
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    const h = parsed.hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
  }
  return false;
}

function scopeRank(s: AgentScope): number {
  if (s === "admin") return 2;
  if (s === "standard") return 1;
  return 0;
}

function resolveRequestedScope(requestedRaw: string | null, callerScope: AgentScope, allowedScopes: string[]): AgentScope {
  const allowedSet = new Set(allowedScopes.map((s) => s.toLowerCase()));
  if (!requestedRaw || !requestedRaw.trim()) {
    return callerScope;
  }
  const tokens = requestedRaw
    .trim()
    .toLowerCase()
    .split(/[\s,]+/)
    .filter(Boolean);
  let desired: AgentScope = "read_only";
  for (const tok of tokens) {
    if (allowedSet.size > 0 && !allowedSet.has(tok) && tok !== "read_only" && tok !== "standard") {
      continue;
    }
    if (tok === "admin" || tok === "drippy:admin") {
      desired = "admin";
    } else if (tok === "write" || tok === "standard" || tok === "drippy:write") {
      if (scopeRank(desired) < 1) desired = "standard";
    }
  }
  // Never escalate beyond caller's authenticated scope
  return scopeRank(desired) <= scopeRank(callerScope) ? desired : callerScope;
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    Pragma: "no-cache",
    ...extraHeaders,
  };
  return new Response(JSON.stringify(body), { status, headers });
}

async function resolveOAuthSecret(request: Request, env: Record<string, unknown>): Promise<string> {
  const dedicated = await resolveSecret(env, "DRIPPY_OAUTH_SECRET");
  if (dedicated) return dedicated;
  const approval = await resolveSecret(env, "DRIPPY_APPROVAL_SECRET");
  if (approval) return approval;
  if (isLocalDevAllowed(request, env as AuthEnv)) {
    return DEV_APPROVAL_SECRET;
  }
  return "";
}

/**
 * Verifies an HMAC-SHA256 OAuth 2.1 MCP bearer access token minted by `/oauth/token`.
 */
export async function verifyMcpOAuthBearer(
  token: string,
  secret: string
): Promise<VerifiedMcpBearer | null> {
  const payload = await verifyEnvelope<SignedAccessPayload>(token, "dat1", secret);
  if (!payload || payload.t !== "access") return null;
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (nowSec >= payload.exp) return null;
  if (typeof payload.p !== "string" || !payload.p) return null;
  if (typeof payload.cid !== "string" || !payload.cid) return null;
  if (payload.s !== "read_only" && payload.s !== "standard" && payload.s !== "admin") {
    return null;
  }
  return {
    principal: payload.p,
    scope: payload.s,
    clientId: payload.cid,
  };
}

/**
 * Handles Remote MCP OAuth 2.1 metadata, Dynamic Client Registration, PKCE authorization,
 * and token exchange routes. Returns `null` when the pathname is not an OAuth route or OAuth is disabled.
 */
export async function handleMcpOAuthRoute(
  request: Request,
  env: Record<string, unknown>,
  pathname: string,
  cfg: McpOAuthConfig
): Promise<Response | null> {
  if (!cfg.enabled) return null;

  const normalizedPath = pathname.length > 1 && pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
  const url = new URL(request.url);
  const origin = url.origin;
  const issuer = (cfg.issuer || origin).replace(/\/+$/, "");
  const resource = (cfg.resource || `${origin}/mcp`).replace(/\/+$/, "");
  const scopes = Array.isArray(cfg.scopes) && cfg.scopes.length > 0 ? cfg.scopes : ["read", "write"];

  // 1. RFC 8414 OAuth Authorization Server Metadata
  if (request.method === "GET" && normalizedPath === "/.well-known/oauth-authorization-server") {
    return jsonResponse(
      {
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        registration_endpoint: `${issuer}/oauth/register`,
        response_types_supported: ["code"],
        grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        scopes_supported: scopes,
      },
      200,
      { "Cache-Control": "public, max-age=300" }
    );
  }

  // 2. RFC 9728 OAuth Protected Resource Metadata
  if (request.method === "GET" && normalizedPath === "/.well-known/oauth-protected-resource") {
    return jsonResponse(
      {
        resource,
        authorization_servers: [issuer],
        bearer_methods_supported: ["header"],
        scopes_supported: scopes,
      },
      200,
      { "Cache-Control": "public, max-age=300" }
    );
  }

  // 3. RFC 7591 Dynamic Client Registration
  if (request.method === "POST" && normalizedPath === "/oauth/register") {
    const secret = await resolveOAuthSecret(request, env);
    if (!secret) {
      return jsonResponse(
        { error: "server_error", error_description: "OAuth signing secret is not configured" },
        503
      );
    }

    let body: Record<string, unknown>;
    try {
      const parsed = await request.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return jsonResponse({ error: "invalid_client_metadata", error_description: "Expected JSON object" }, 400);
      }
      body = parsed as Record<string, unknown>;
    } catch {
      return jsonResponse({ error: "invalid_client_metadata", error_description: "Malformed JSON body" }, 400);
    }

    const rawUris = body.redirect_uris;
    if (!Array.isArray(rawUris) || rawUris.length === 0 || rawUris.length > 10) {
      return jsonResponse(
        { error: "invalid_redirect_uri", error_description: "redirect_uris must be a non-empty array (max 10)" },
        400
      );
    }
    const redirectUris: string[] = [];
    for (const u of rawUris) {
      if (typeof u !== "string" || !isAllowedRedirectUri(u)) {
        return jsonResponse(
          {
            error: "invalid_redirect_uri",
            error_description: `Disallowed redirect_uri '${String(u)}' (HTTPS or loopback HTTP without fragment required)`,
          },
          400
        );
      }
      if (!redirectUris.includes(u)) redirectUris.push(u);
    }

    const clientName =
      typeof body.client_name === "string" && body.client_name.trim()
        ? body.client_name.trim().slice(0, 120)
        : "mcp-client";
    const iat = Math.floor(Date.now() / 1000);
    const clientPayload: SignedClientPayload = {
      t: "client",
      cid: `cid_${randomBase64Url(12)}`,
      n: clientName,
      r: redirectUris,
      iat,
    };
    const clientId = await signEnvelope("dcl1", clientPayload, secret);

    return jsonResponse(
      {
        client_id: clientId,
        client_name: clientName,
        redirect_uris: redirectUris,
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        client_id_issued_at: iat,
      },
      201
    );
  }

  // 4. OAuth 2.1 Authorization Endpoint (PKCE S256 required)
  if (request.method === "GET" && normalizedPath === "/oauth/authorize") {
    const secret = await resolveOAuthSecret(request, env);
    if (!secret) {
      return jsonResponse(
        { error: "server_error", error_description: "OAuth signing secret is not configured" },
        503
      );
    }

    const responseType = url.searchParams.get("response_type");
    const clientId = url.searchParams.get("client_id") || "";
    const redirectUri = url.searchParams.get("redirect_uri") || "";
    const codeChallenge = url.searchParams.get("code_challenge") || "";
    const codeChallengeMethod = url.searchParams.get("code_challenge_method") || "";
    const state = url.searchParams.get("state");
    const requestedScope = url.searchParams.get("scope");

    const client = await verifyEnvelope<SignedClientPayload>(clientId, "dcl1", secret);
    if (!client || client.t !== "client") {
      return jsonResponse({ error: "invalid_client", error_description: "Invalid or unrecognized client_id" }, 400);
    }
    if (!redirectUri || !client.r.includes(redirectUri)) {
      return jsonResponse(
        { error: "invalid_request", error_description: "redirect_uri does not match registered client redirect_uris" },
        400
      );
    }
    if (responseType !== "code") {
      return jsonResponse(
        { error: "unsupported_response_type", error_description: "Only response_type=code is supported" },
        400
      );
    }
    if (codeChallengeMethod !== "S256") {
      return jsonResponse(
        { error: "invalid_request", error_description: "PKCE code_challenge_method=S256 is required" },
        400
      );
    }
    if (!codeChallenge || !B64U_RE.test(codeChallenge) || codeChallenge.length < 32 || codeChallenge.length > 128) {
      return jsonResponse(
        { error: "invalid_request", error_description: "Missing or malformed PKCE code_challenge" },
        400
      );
    }

    // Require caller authentication before issuing an authorization code
    const auth = await authenticateRequest(request, env as AuthEnv);
    if (!auth.authenticated) {
      return jsonResponse(
        {
          error: "login_required",
          error_description: "Caller authentication required to issue an authorization code",
          resource_metadata: `${issuer}/.well-known/oauth-protected-resource`,
        },
        401,
        {
          "WWW-Authenticate": `Bearer realm="drippy-mcp", resource_metadata="${issuer}/.well-known/oauth-protected-resource"`,
        }
      );
    }

    const grantedScope = resolveRequestedScope(requestedScope, auth.scope, scopes);
    const nowSec = Math.floor(Date.now() / 1000);
    const codePayload: SignedCodePayload = {
      t: "code",
      cid: clientId,
      r: redirectUri,
      cc: codeChallenge,
      p: auth.principal,
      s: grantedScope,
      ...(Array.isArray(auth.shards) ? { sh: auth.shards } : {}),
      mb: auth.maxBudget,
      iat: nowSec,
      exp: nowSec + 120,
      jti: randomBase64Url(12),
    };
    const code = await signEnvelope("dac1", codePayload, secret);

    const target = new URL(redirectUri);
    target.searchParams.set("code", code);
    if (state !== null && state !== "") {
      target.searchParams.set("state", state);
    }
    return new Response(null, {
      status: 302,
      headers: {
        Location: target.toString(),
        "Cache-Control": "no-store",
        Pragma: "no-cache",
      },
    });
  }

  // 5. OAuth 2.1 Token Endpoint (authorization_code + PKCE S256 verification)
  if (request.method === "POST" && normalizedPath === "/oauth/token") {
    const secret = await resolveOAuthSecret(request, env);
    if (!secret) {
      return jsonResponse(
        { error: "server_error", error_description: "OAuth signing secret is not configured" },
        503
      );
    }

    const contentType = (request.headers.get("Content-Type") || "").toLowerCase();
    let params: Record<string, string> = {};
    try {
      if (contentType.includes("application/json")) {
        const parsed = await request.json();
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return jsonResponse({ error: "invalid_request", error_description: "Expected JSON object" }, 400);
        }
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof v === "string") params[k] = v;
        }
      } else {
        const raw = await request.text();
        const form = new URLSearchParams(raw);
        for (const [k, v] of form.entries()) {
          params[k] = v;
        }
      }
    } catch {
      return jsonResponse({ error: "invalid_request", error_description: "Malformed token request body" }, 400);
    }

    if (params.grant_type !== "authorization_code") {
      return jsonResponse(
        { error: "unsupported_grant_type", error_description: "Only grant_type=authorization_code is supported" },
        400
      );
    }

    const code = params.code || "";
    const codeVerifier = params.code_verifier || "";
    const clientId = params.client_id || "";
    const redirectUri = params.redirect_uri || "";

    if (!code || !codeVerifier || !clientId || !redirectUri) {
      return jsonResponse(
        { error: "invalid_request", error_description: "code, code_verifier, client_id, and redirect_uri are required" },
        400
      );
    }
    if (!PKCE_VERIFIER_RE.test(codeVerifier)) {
      return jsonResponse(
        { error: "invalid_grant", error_description: "Invalid PKCE code_verifier format" },
        400
      );
    }

    const codePayload = await verifyEnvelope<SignedCodePayload>(code, "dac1", secret);
    if (!codePayload || codePayload.t !== "code") {
      return jsonResponse({ error: "invalid_grant", error_description: "Invalid authorization code" }, 400);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (nowSec >= codePayload.exp) {
      return jsonResponse({ error: "invalid_grant", error_description: "Authorization code expired" }, 400);
    }
    if (!constantTimeStrEq(codePayload.cid, clientId)) {
      return jsonResponse({ error: "invalid_grant", error_description: "client_id mismatch" }, 400);
    }
    if (codePayload.r !== redirectUri) {
      return jsonResponse({ error: "invalid_grant", error_description: "redirect_uri mismatch" }, 400);
    }

    const pkceOk = await verifyPkceS256(codeVerifier, codePayload.cc);
    if (!pkceOk) {
      return jsonResponse({ error: "invalid_grant", error_description: "PKCE code_verifier verification failed" }, 400);
    }

    // Enforce single-use authorization code (`dac1.` `jti`) via SERVICE_DO SQLite (with isolate Map fallback)
    const nonceKey = `oauth_code:${codePayload.jti}`;
    const expMs = codePayload.exp * 1000;
    const svcDoNs = env.SERVICE_DO as
      | { idFromName(name: string): unknown; get(id: unknown): { consumeNonce(nonce: string, expMs: number): Promise<boolean> | boolean } }
      | undefined;
    if (svcDoNs && typeof svcDoNs.idFromName === "function" && typeof svcDoNs.get === "function") {
      const stub = svcDoNs.get(svcDoNs.idFromName("global"));
      const fresh = await stub.consumeNonce(nonceKey, expMs);
      if (!fresh) {
        return jsonResponse({ error: "invalid_grant", error_description: "Authorization code has already been used" }, 400);
      }
    } else {
      const nowMs = Date.now();
      for (const [k, exp] of usedOAuthCodeJtis) {
        if (exp <= nowMs) usedOAuthCodeJtis.delete(k);
      }
      if (usedOAuthCodeJtis.has(nonceKey)) {
        return jsonResponse({ error: "invalid_grant", error_description: "Authorization code has already been used" }, 400);
      }
      usedOAuthCodeJtis.set(nonceKey, expMs);
    }

    const expiresIn = 3600;
    const accessPayload: SignedAccessPayload = {
      t: "access",
      cid: codePayload.cid,
      p: codePayload.p,
      s: codePayload.s,
      ...(Array.isArray(codePayload.sh) ? { sh: codePayload.sh } : {}),
      mb: codePayload.mb,
      iss: issuer,
      aud: resource,
      iat: nowSec,
      exp: nowSec + expiresIn,
      jti: randomBase64Url(12),
    };
    const accessToken = await signEnvelope("dat1", accessPayload, secret);

    return jsonResponse(
      {
        access_token: accessToken,
        token_type: "Bearer",
        expires_in: expiresIn,
        scope: codePayload.s,
        resource,
      },
      200
    );
  }

  return null;
}
