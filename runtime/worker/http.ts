/**
 * Shared Cloudflare Workers edge HTTP utilities for BloodWorker v1.0.1.
 * Single source of truth imported by both `worker/src/` and printed `.bw/<svc>/runtime/`.
 */
import { PROTOCOL, assertExhaustive, type EdgeGuardDecision } from "./blood-abi.generated";
import { evaluateHttpGuardPolicy, getActivePrintedPolicyKernel, type HttpGuardCheckParams } from "./wasm-bridge-core";

export const CORS_ALLOW_HEADERS =
  "Content-Type, Authorization, Range, If-Range, X-Token-Budget, X-Agent-Format, X-BloodWorker-Dry-Run, X-BloodWorker-Simulate, X-BloodWorker-Mode, X-BloodWorker-Stage-Ttl-Ms, X-Commit-Token, If-Match, Last-Event-ID, Idempotency-Key, X-Approval-Token, X-Webhook-Signature, X-Request-Id";

export const CORS_BASE: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": CORS_ALLOW_HEADERS,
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
    if (s === undefined) continue;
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

export function isSimulateRequest(query: string, headerVal: string | null): boolean {
  if (headerVal) {
    const hv = headerVal.trim().toLowerCase();
    if (hv === "1" || hv === "true") return true;
  }
  if (!query) return false;
  if (query.indexOf("%") >= 0 || query.indexOf("+") >= 0) {
    const params = new URLSearchParams(query);
    for (const [k, v] of params.entries()) {
      if (k.trim().toLowerCase() === "simulate" && parseBoolParam(v)) {
        return true;
      }
    }
    return false;
  }
  let start = 0;
  while (start <= query.length) {
    const amp = query.indexOf("&", start);
    const end = amp < 0 ? query.length : amp;
    if (end > start) {
      const eq = query.indexOf("=", start);
      if (eq > start && eq < end) {
        const k = query.slice(start, eq).trim().toLowerCase();
        if (k === "simulate" && parseBoolParam(query.slice(eq + 1, end))) {
          return true;
        }
      }
    }
    if (amp < 0) break;
    start = amp + 1;
  }
  return false;
}

export interface MiddlewareHeaderOpts {
  useCors: boolean;
  corsOrigin: string;
  useTiming: boolean;
  useReqId: boolean;
  serviceName?: string | undefined;
  requestId: string | null;
  startedMs: number;
}

export function applyMiddlewareHeaders(headers: Headers, opts: MiddlewareHeaderOpts): void {
  if (opts.useCors) {
    headers.set("Access-Control-Allow-Origin", opts.corsOrigin);
    headers.set("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    headers.set("Access-Control-Allow-Headers", CORS_ALLOW_HEADERS);
    if (!headers.has("Access-Control-Expose-Headers")) {
      headers.set("Access-Control-Expose-Headers", "Accept-Ranges, Content-Range, ETag, X-Request-Id");
    }
  }
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  headers.set("X-BloodWorker-Engine", `blood-wasm-${PROTOCOL.BLOOD_VERSION}`);
  if (opts.serviceName) {
    headers.set("X-BloodWorker-Service", opts.serviceName);
  }
  if (opts.useReqId && opts.requestId) {
    headers.set("X-Request-Id", opts.requestId);
  }
  if (opts.useTiming) {
    const durMs = (performance.now() - opts.startedMs).toFixed(2);
    headers.set("Server-Timing", `bloodworker;dur=${durMs}`);
    headers.set("X-Response-Time-Us", String(Math.round((performance.now() - opts.startedMs) * 1000)));
  }
}

export interface EdgeCacheConfig {
  ttl: number;
  scope: "public" | "private";
}

export async function withEdgeCache(
  request: Request,
  cacheCfg: EdgeCacheConfig,
  dryRun: boolean,
  handler: () => Promise<Response>,
  varyHeaders: string[] = []
): Promise<Response> {
  const hasRangeHeader = request.headers.has("Range");
  const hasCustomVaryHeader =
    cacheCfg.scope === "public" &&
    (request.headers.has("Authorization") ||
      request.headers.has("Cookie") ||
      hasRangeHeader ||
      varyHeaders.some((h) => request.headers.has(h)));

  const canUseEdgeCache =
    request.method === "GET" && !dryRun && cacheCfg.ttl > 0 && cacheCfg.scope === "public" && !hasCustomVaryHeader;
  const defaultCache = typeof caches !== "undefined" ? (caches as unknown as { default?: Cache }).default : undefined;

  if (!canUseEdgeCache || !defaultCache) {
    const resp = await handler();
    if (request.method === "GET" && resp.status === PROTOCOL.OK && cacheCfg.ttl > 0 && !dryRun) {
      const h = new Headers(resp.headers);
      h.set("Cache-Control", hasCustomVaryHeader ? "private, no-cache" : `${cacheCfg.scope}, max-age=${cacheCfg.ttl}`);
      h.set("X-BloodWorker-Cache", "BYPASS");
      return new Response(resp.body, { status: resp.status, headers: h });
    }
    return resp;
  }

  const cacheKey = new Request(request.url, { method: "GET" });
  const hit = await defaultCache.match(cacheKey);
  if (hit) {
    const h = new Headers(hit.headers);
    h.set("X-BloodWorker-Cache", "HIT");
    return new Response(hit.body, { status: hit.status, headers: h });
  }

  const resp = await handler();
  if (resp.status === PROTOCOL.OK) {
    const h = new Headers(resp.headers);
    h.set("Cache-Control", `${cacheCfg.scope}, max-age=${cacheCfg.ttl}`);
    h.set("X-BloodWorker-Cache", "MISS");
    if (cacheCfg.scope === "public") {
      h.delete("X-BloodWorker-Principal");
      h.delete("X-BloodWorker-Budget-Remaining");
      h.delete("X-BloodWorker-Idempotency");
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
  countries?: string[] | undefined;
  denyCountries?: string[] | undefined;
  minBotScore?: number | null | undefined;
  mtls?: boolean | undefined;
  asns?: number[] | undefined;
}

export interface EdgeGuardResult {
  allowed: boolean;
  status: number;
  code?: string | undefined;
  error?: string | undefined;
}

export function buildHttpGuardParams(
  request: Request,
  guard: EdgeGuardConfig,
  rawPath = "/",
  query = ""
): HttpGuardCheckParams {
  const cf = (request as Request & { cf?: Record<string, unknown> }).cf;
  const country = typeof cf?.country === "string" ? cf.country.trim().toUpperCase() : "";
  const rawAsn = cf?.asn;
  const parsedAsn =
    typeof rawAsn === "number"
      ? rawAsn
      : typeof rawAsn === "string" && rawAsn.trim() !== ""
        ? Number(rawAsn)
        : NaN;
  const hasActualAsn = Number.isInteger(parsedAsn) && parsedAsn >= 0;

  const hasMinBotScore = typeof guard.minBotScore === "number" && Number.isFinite(guard.minBotScore);
  const botManagement =
    cf?.botManagement && typeof cf.botManagement === "object" ? (cf.botManagement as Record<string, unknown>) : null;
  const rawScore = botManagement?.score !== undefined ? botManagement.score : cf?.botScore;
  const parsedScore =
    typeof rawScore === "number"
      ? rawScore
      : typeof rawScore === "string" && rawScore.trim() !== ""
        ? Number(rawScore)
        : NaN;
  const hasActualBotScore = Number.isFinite(parsedScore);

  const tlsClientAuth =
    cf?.tlsClientAuth && typeof cf.tlsClientAuth === "object" ? (cf.tlsClientAuth as Record<string, unknown>) : null;

  return {
    rawPath,
    query,
    dryRunHdr: request.headers.get("X-BloodWorker-Dry-Run") || "",
    country,
    allowCountries: Array.isArray(guard.countries) ? guard.countries : [],
    denyCountries: Array.isArray(guard.denyCountries) ? guard.denyCountries : [],
    allowAsns: Array.isArray(guard.asns) ? guard.asns : [],
    hasActualAsn,
    actualAsn: hasActualAsn ? parsedAsn : 0,
    hasMinBotScore,
    minBotScore: hasMinBotScore ? (guard.minBotScore as number) : 0,
    hasActualBotScore,
    actualBotScore: hasActualBotScore ? parsedScore : 0,
    mtlsRequired: guard.mtls === true,
    mtlsVerified: tlsClientAuth?.certVerified === "SUCCESS",
  };
}

export function evaluateEdgeGuardDecision(
  request: Request,
  guard: EdgeGuardConfig,
  rawPath = "/",
  query = "",
  kernel?: { checkHttpGuard(params: HttpGuardCheckParams): EdgeGuardDecision } | null
): EdgeGuardDecision {
  const params = buildHttpGuardParams(request, guard, rawPath, query);
  const active = kernel !== undefined ? kernel : getActivePrintedPolicyKernel();
  return active ? active.checkHttpGuard(params) : evaluateHttpGuardPolicy(params);
}

export function evaluateEdgeGuard(
  request: Request,
  guard: EdgeGuardConfig,
  kernel?: { checkHttpGuard(params: HttpGuardCheckParams): EdgeGuardDecision } | null
): EdgeGuardResult {
  const decision = evaluateEdgeGuardDecision(request, guard, "/", "", kernel);
  switch (decision.kind) {
    case "allow":
      return { allowed: true, status: PROTOCOL.OK };
    case "deny":
      return { allowed: false, status: decision.status, code: decision.code, error: decision.error };
    default:
      return assertExhaustive(decision, "EdgeGuardDecision");
  }
}
