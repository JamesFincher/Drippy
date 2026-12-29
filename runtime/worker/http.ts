/**
 * Shared Cloudflare Workers edge HTTP utilities for Drippy v0.5.0.
 * Single source of truth imported by both `worker/src/` and printed `.drippy/<svc>/runtime/`.
 */

export const CORS_BASE: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Token-Budget, X-Agent-Format, X-Drippy-Dry-Run, X-Drippy-Mode, X-Drippy-Stage-Ttl-Ms, X-Commit-Token, If-Match, Last-Event-ID, Idempotency-Key, X-Approval-Token, X-Webhook-Signature, X-Request-Id",
};

export const SEC_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

/** Fast zero-URL-object path & query extractor (strips optional #fragment). */
export function splitUrlFast(rawUrl: string): { pathname: string; query: string } {
  const schemeEnd = rawUrl.indexOf("://");
  const pathStart = rawUrl.indexOf("/", schemeEnd >= 0 ? schemeEnd + 3 : 0);
  if (pathStart < 0) return { pathname: "/", query: "" };
  const hashIdx = rawUrl.indexOf("#", pathStart);
  const end = hashIdx >= 0 ? hashIdx : rawUrl.length;
  const qIdx = rawUrl.indexOf("?", pathStart);
  if (qIdx < 0 || qIdx > end) return { pathname: rawUrl.slice(pathStart, end), query: "" };
  return { pathname: rawUrl.slice(pathStart, qIdx), query: rawUrl.slice(qIdx + 1, end) };
}

export function getQueryParamFast(query: string, key: string): string | null {
  if (!query) return null;
  if (query.indexOf("%") >= 0 || query.indexOf("+") >= 0) {
    return new URLSearchParams(query).get(key);
  }
  const keyLen = key.length;
  let start = 0;
  while (start <= query.length) {
    const amp = query.indexOf("&", start);
    const end = amp < 0 ? query.length : amp;
    if (query.startsWith(key, start)) {
      const nextIdx = start + keyLen;
      if (nextIdx === end) return "";
      if (query.charCodeAt(nextIdx) === 61) return query.slice(nextIdx + 1, end);
    }
    if (amp < 0) break;
    start = amp + 1;
  }
  return null;
}

export function normalizePath(rawPath: string): string {
  if (rawPath.length > 1 && rawPath.endsWith("/")) {
    return rawPath.slice(0, -1);
  }
  return rawPath;
}

/**
 * Rejects raw or percent-encoded path traversal (`..`, `%2e%2e`, `.%2e`, `%2e.`, `%252e`),
 * NUL bytes (`\0`, `%00`), and backslashes (`\\`, `%5c`) before routing or asset lookup.
 */
export function hasUnsafePath(rawPath: string): boolean {
  if (rawPath.indexOf("\0") >= 0 || rawPath.indexOf("\\") >= 0) return true;
  const low = rawPath.toLowerCase();
  if (low.includes("%00") || low.includes("%5c") || low.includes("%252e")) return true;
  if (low.includes("%2e%2e") || low.includes(".%2e") || low.includes("%2e.")) return true;
  const segs = rawPath.split("/");
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    if (s === "..") return true;
    if (s.includes("%")) {
      try {
        const dec = decodeURIComponent(s);
        if (dec === ".." || dec.includes("/") || dec.includes("\\") || dec.includes("\0")) return true;
      } catch {
        return true;
      }
    }
  }
  return false;
}

export function parseNonNegInt(raw: string | null | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(0xffffffff, n);
}

export function parsePosInt(raw: string | null | undefined, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function parseBoolParam(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

/**
 * Monotonic dry-run check: if ANY `dry_run` query param OR `X-Drippy-Dry-Run` header is truthy,
 * the request MUST run in dry-run mode (cannot be overridden by a subsequent `dry_run=false`).
 */
export function isDryRunMonotonic(query: string, headerVal: string | null): boolean {
  if (parseBoolParam(headerVal)) return true;
  if (!query) return false;
  const params = new URLSearchParams(query);
  for (const [k, v] of params.entries()) {
    if (k.trim().toLowerCase() === "dry_run" && parseBoolParam(v)) {
      return true;
    }
  }
  return false;
}

export interface MiddlewareHeaderOpts {
  useCors: boolean;
  corsOrigin: string;
  useTiming: boolean;
  useReqId: boolean;
  serviceName?: string;
  requestId: string | null;
  startedMs: number;
}

export function applyMiddlewareHeaders(headers: Headers, opts: MiddlewareHeaderOpts): void {
  if (opts.useCors) {
    headers.set("Access-Control-Allow-Origin", opts.corsOrigin);
    headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    headers.set("Access-Control-Allow-Headers", CORS_BASE["Access-Control-Allow-Headers"]);
  }
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-Drippy-Engine", "blood-wasm-0.0.25");
  if (opts.serviceName) {
    headers.set("X-Drippy-Service", opts.serviceName);
  }
  if (opts.useReqId && opts.requestId) {
    headers.set("X-Request-Id", opts.requestId);
  }
  if (opts.useTiming) {
    const durMs = (performance.now() - opts.startedMs).toFixed(2);
    headers.set("Server-Timing", `drippy;dur=${durMs}`);
    headers.set("X-Response-Time-Us", String(Math.round((performance.now() - opts.startedMs) * 1000)));
  }
}

export interface EdgeCacheConfig {
  ttl: number;
  scope: "public" | "private";
}

/**
 * Wraps GET `read_only` handlers with Cloudflare Edge Cache API (`caches.default`).
 * Bypasses cache on dry_run, on `public` requests carrying `Authorization`, or when Cache API is absent.
 */
export async function withEdgeCache(
  request: Request,
  cacheCfg: EdgeCacheConfig,
  dryRun: boolean,
  handler: () => Promise<Response>,
  varyHeaders: string[] = []
): Promise<Response> {
  const hasCustomVaryHeader =
    cacheCfg.scope === "public" &&
    (request.headers.has("Authorization") ||
      request.headers.has("Cookie") ||
      varyHeaders.some((h) => request.headers.has(h)));

  const canUseEdgeCache =
    request.method === "GET" &&
    !dryRun &&
    cacheCfg.ttl > 0 &&
    !hasCustomVaryHeader;

  const defaultCache =
    typeof caches !== "undefined" ? (caches as unknown as { default?: Cache }).default : undefined;

  if (!canUseEdgeCache || !defaultCache) {
    const resp = await handler();
    if (request.method === "GET" && resp.status === 200 && cacheCfg.ttl > 0 && !dryRun) {
      const h = new Headers(resp.headers);
      if (hasCustomVaryHeader) {
        h.set("Cache-Control", "private, no-cache");
      } else {
        h.set("Cache-Control", `${cacheCfg.scope}, max-age=${cacheCfg.ttl}`);
      }
      h.set("X-Drippy-Cache", "BYPASS");
      return new Response(resp.body, { status: resp.status, headers: h });
    }
    return resp;
  }

  const cacheKey = new Request(request.url, { method: "GET" });
  const hit = await defaultCache.match(cacheKey);
  if (hit) {
    const h = new Headers(hit.headers);
    h.set("X-Drippy-Cache", "HIT");
    return new Response(hit.body, { status: hit.status, headers: h });
  }

  const resp = await handler();
  if (resp.status === 200) {
    const h = new Headers(resp.headers);
    h.set("Cache-Control", `${cacheCfg.scope}, max-age=${cacheCfg.ttl}`);
    h.set("X-Drippy-Cache", "MISS");
    if (cacheCfg.scope === "public") {
      h.delete("X-Drippy-Principal");
      h.delete("X-Drippy-Budget-Remaining");
      h.delete("X-Drippy-Idempotency");
      h.delete("Set-Cookie");
    }
    const wrapped = new Response(resp.body, { status: resp.status, headers: h });
    if (cacheCfg.scope === "public") {
      try {
        await defaultCache.put(cacheKey, wrapped.clone());
      } catch {
        // ignore Cache API write failures in local sandboxes
      }
    }
    return wrapped;
  }
  return resp;
}

export interface EdgeGuardConfig {
  countries?: string[];
  denyCountries?: string[];
  minBotScore?: number | null;
  mtls?: boolean;
  asns?: number[];
}

export interface EdgeGuardResult {
  allowed: boolean;
  status: number;
  code?: string;
  error?: string;
}

/**
 * Evaluates Cloudflare edge request metadata (`request.cf`) against declarative
 * geo, ASN, Bot Management score, and mTLS client certificate policies.
 */
export function evaluateEdgeGuard(request: Request, guard: EdgeGuardConfig): EdgeGuardResult {
  const cf = (request as Request & { cf?: Record<string, unknown> }).cf;
  const rawCountry = typeof cf?.country === "string" ? cf.country.trim().toUpperCase() : "";

  if (Array.isArray(guard.countries) && guard.countries.length > 0) {
    const allowedCountries = new Set(
      guard.countries.map((c) => String(c).trim().toUpperCase()).filter(Boolean)
    );
    if (!rawCountry || !allowedCountries.has(rawCountry)) {
      return {
        allowed: false,
        status: 403,
        code: "GEO_BLOCKED",
        error: `Request country '${rawCountry || "UNKNOWN"}' is not in the allowed region list`,
      };
    }
  }

  if (Array.isArray(guard.denyCountries) && guard.denyCountries.length > 0) {
    const deniedCountries = new Set(
      guard.denyCountries.map((c) => String(c).trim().toUpperCase()).filter(Boolean)
    );
    if (rawCountry && deniedCountries.has(rawCountry)) {
      return {
        allowed: false,
        status: 403,
        code: "GEO_BLOCKED",
        error: `Request country '${rawCountry}' is blocked by geo policy`,
      };
    }
  }

  if (Array.isArray(guard.asns) && guard.asns.length > 0) {
    const rawAsn = cf?.asn;
    const asn =
      typeof rawAsn === "number"
        ? rawAsn
        : typeof rawAsn === "string" && rawAsn.trim() !== ""
          ? Number(rawAsn)
          : NaN;
    if (!Number.isInteger(asn) || !guard.asns.includes(asn)) {
      return {
        allowed: false,
        status: 403,
        code: "ASN_BLOCKED",
        error: `Request ASN '${Number.isInteger(asn) ? asn : "UNKNOWN"}' is not authorized`,
      };
    }
  }

  if (typeof guard.minBotScore === "number" && Number.isFinite(guard.minBotScore)) {
    const botManagement =
      cf?.botManagement && typeof cf.botManagement === "object"
        ? (cf.botManagement as Record<string, unknown>)
        : null;
    const rawScore =
      botManagement?.score !== undefined ? botManagement.score : cf?.botScore;
    const botScore =
      typeof rawScore === "number"
        ? rawScore
        : typeof rawScore === "string" && rawScore.trim() !== ""
          ? Number(rawScore)
          : NaN;
    if (!Number.isFinite(botScore) || botScore < guard.minBotScore) {
      return {
        allowed: false,
        status: 403,
        code: "BOT_SCORE_LOW",
        error: `Bot management score below minimum threshold (${guard.minBotScore})`,
      };
    }
  }

  if (guard.mtls === true) {
    const tlsClientAuth =
      cf?.tlsClientAuth && typeof cf.tlsClientAuth === "object"
        ? (cf.tlsClientAuth as Record<string, unknown>)
        : null;
    if (tlsClientAuth?.certVerified !== "SUCCESS") {
      return {
        allowed: false,
        status: 403,
        code: "MTLS_CERT_REQUIRED",
        error: "Valid mTLS client certificate is required",
      };
    }
  }

  return { allowed: true, status: 200 };
}
