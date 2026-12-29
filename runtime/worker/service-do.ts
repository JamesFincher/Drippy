/**
 * Unified single-writer SQLite Durable Object & edge request dispatcher for printed
 * Drippy BloodSpec services. Single source of truth copied into `.drippy/<svc>/runtime/`.
 */
import { DurableObject } from "cloudflare:workers";
import {
  authenticateRequest,
  authorizeShardAccess,
  DEV_WEBHOOK_SECRET,
  isLocalDevAllowed,
  resolveSecret,
  sha256Hex,
  verifyApprovalTokenDetailed,
  verifyWebhookHmac,
  type AuthEnv,
  type AuthPrincipal,
} from "./auth";
import {
  applyMiddlewareHeaders,
  hasUnsafePath,
  isDryRunMonotonic,
  normalizePath,
  parsePosInt,
  splitUrlFast,
  withEdgeCache,
  type EdgeCacheConfig,
} from "./http";
import {
  methodToCode,
  PRINTED_CONTENT_TYPES,
  PrintedWasmKernel,
} from "./wasm-bridge-core";

export interface PrintedServiceEnv extends AuthEnv {
  SERVICE_DO: DurableObjectNamespace<DrippyServiceDO>;
  DRIPPY_MAX_IDEMPOTENCY_KEYS?: string;
  DRIPPY_MAX_BUDGET_PRINCIPALS?: string;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  [secretName: string]: unknown;
}

export interface PrintedMcpToolMeta {
  idempotent: boolean;
  tier: number;
  hmacSecret: string | null;
}

export interface PrintedCacheRoute {
  pathPattern: string;
  regex: string;
  ttl: number;
  scope: "public" | "private";
}

export interface PrintedShardRouteSpec {
  method: string;
  regex: string;
}

export interface PrintedServiceConfig {
  serviceName: string;
  serviceVersion: string;
  useCors: boolean;
  corsOrigin: string;
  useTiming: boolean;
  useReqId: boolean;
  useCompress: boolean;
  hasAssets: boolean;
  hmacSecrets: string[];
  mcpToolMeta: Record<string, PrintedMcpToolMeta>;
  extractedHeaders: string[];
  shardRoutes: PrintedShardRouteSpec[];
  cacheRoutes?: PrintedCacheRoute[];
}

export interface ServiceDoRequest {
  method: string;
  methodCode: number;
  pathname: string;
  principal: string;
  scope: number;
  maxBudget: number;
  dryRun: boolean;
  approvalVerified: boolean;
  approvalNonce?: string;
  approvalExpMs?: number;
  webhookVerified: boolean;
  idempotencyKey: string;
  routeIsIdempotent: boolean;
  routeTier: number;
  routeRequiresHmac: boolean;
  canonicalRequestHash: string;
  windowMs: number;
  idempTtlMs: number;
  maxIdempRows: number;
  maxBudgetPrincipals: number;
  pathBytes: Uint8Array;
  queryBytes: Uint8Array;
  headersBytes: Uint8Array;
  cookiesBytes: Uint8Array;
  principalBytes: Uint8Array;
  bodyBytes: Uint8Array;
}

export interface ServiceDoReply {
  status: number;
  contentType: string;
  cacheControl: string;
  flags: number;
  routeIndex: number;
  budgetRemaining: number;
  retryAfter?: string;
  idempotencyStatus: "none" | "stored" | "replayed" | "conflict";
  bodyBytes: Uint8Array;
}

const DEFAULT_BUDGET_WINDOW_MS = 60_000;
const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STORED_BUDGET_PRINCIPALS = 4096;
const MAX_STORED_IDEMPOTENCY_ROWS = 4096;
const IDEMP_KEY_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

const TRANSPORT_HEADERS = new Set([
  "x-request-id",
  "cf-ray",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-visitor",
  "x-forwarded-for",
  "x-forwarded-proto",
  "x-real-ip",
  "traceparent",
  "tracestate",
  "baggage",
  "connection",
  "content-length",
  "host",
  "date",
  "accept-encoding",
]);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let registeredServiceWasm: WebAssembly.Module | null = null;
const configRegexCache = new WeakMap<
  PrintedServiceConfig,
  {
    cacheEntries: Array<{ re: RegExp; ttl: number; scope: "public" | "private" }>;
    shardEntries: Array<{ method: string; re: RegExp }>;
  }
>();

function getCompiledConfigRegexes(cfg: PrintedServiceConfig) {
  let cached = configRegexCache.get(cfg);
  if (!cached) {
    cached = {
      cacheEntries: (cfg.cacheRoutes || []).map((cr) => ({
        re: new RegExp(cr.regex),
        ttl: cr.ttl,
        scope: cr.scope,
      })),
      shardEntries: (cfg.shardRoutes || []).map((sr) => ({
        method: sr.method,
        re: new RegExp(sr.regex),
      })),
    };
    configRegexCache.set(cfg, cached);
  }
  return cached;
}
let kernelInstance: PrintedWasmKernel | null = null;

/**
 * Registers the compiled Blood WASM module for `DrippyServiceDO` and `handlePrintedServiceRequest`.
 * Called synchronously at top level by generated `.drippy/<svc>/worker.ts`.
 */
export function registerServiceWasm(mod: WebAssembly.Module): void {
  registeredServiceWasm = mod;
  kernelInstance = null;
}

function getKernel(): PrintedWasmKernel {
  if (!registeredServiceWasm) {
    throw new Error("Service WASM module not registered: call registerServiceWasm(drippyWasm) at module top level");
  }
  if (!kernelInstance || kernelInstance.isPoisoned) {
    kernelInstance = new PrintedWasmKernel(registeredServiceWasm);
  }
  return kernelInstance;
}

function scopeToNum(scope: string): number {
  if (scope === "admin") return 2;
  if (scope === "standard") return 1;
  return 0;
}

function packPairs(entries: Array<[string, string]>): Uint8Array | null {
  if (entries.length === 0) return new Uint8Array(0);
  const encoded: Array<[Uint8Array, Uint8Array]> = [];
  let total = 0;
  for (let i = 0; i < entries.length; i++) {
    const kb = encoder.encode(entries[i][0]);
    const vb = encoder.encode(entries[i][1]);
    if (kb.length > 65535 || vb.length > 65535) return null;
    encoded.push([kb, vb]);
    total += 4 + kb.length + vb.length;
    if (total > 65535) return null;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let off = 0;
  for (let i = 0; i < encoded.length; i++) {
    const [kb, vb] = encoded[i];
    dv.setUint16(off, kb.length, true);
    off += 2;
    out.set(kb, off);
    off += kb.length;
    dv.setUint16(off, vb.length, true);
    off += 2;
    out.set(vb, off);
    off += vb.length;
  }
  return out;
}

function parseQueryPairs(query: string): Uint8Array | null {
  if (!query) return new Uint8Array(0);
  const entries: Array<[string, string]> = [];
  if (query.indexOf("%") >= 0 || query.indexOf("+") >= 0) {
    const sp = new URLSearchParams(query);
    sp.forEach((v, k) => entries.push([k, v]));
  } else {
    let start = 0;
    while (start <= query.length) {
      const amp = query.indexOf("&", start);
      const end = amp < 0 ? query.length : amp;
      if (end > start) {
        const eq = query.indexOf("=", start);
        if (eq < 0 || eq > end) {
          entries.push([query.slice(start, end), ""]);
        } else {
          entries.push([query.slice(start, eq), query.slice(eq + 1, end)]);
        }
      }
      if (amp < 0) break;
      start = amp + 1;
    }
  }
  return packPairs(entries);
}

function parseHeaderPairs(headers: Headers, extractedSet: Set<string>): Uint8Array | null {
  const entries: Array<[string, string]> = [];
  headers.forEach((v, k) => {
    const low = k.toLowerCase();
    if (low === "authorization" || low === "cookie") return;
    if (extractedSet.has(low) || !TRANSPORT_HEADERS.has(low)) {
      entries.push([low, v]);
    }
  });
  return packPairs(entries);
}

function parseCookiePairs(cookieHeader: string | null): Uint8Array | null {
  if (!cookieHeader) return new Uint8Array(0);
  const entries: Array<[string, string]> = [];
  const parts = cookieHeader.split(";");
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i].trim();
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq > 0) {
      entries.push([part.slice(0, eq).trim(), part.slice(eq + 1).trim()]);
    }
  }
  return packPairs(entries);
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderDocsPage(cfg: PrintedServiceConfig): string {
  const n = escapeHtml(cfg.serviceName);
  const v = escapeHtml(cfg.serviceVersion);
  return `<!doctype html><html><head><meta charset="utf-8"><title>${n} — Drippy Docs</title></head><body style="font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 16px"><h1>${n} (${v})</h1><p>Printed Blood WASM AI-Native Microservice</p><ul><li><a href="/openapi.json">/openapi.json</a></li><li><a href="/llms.txt">/llms.txt</a></li><li><a href="/.well-known/agent.json">/.well-known/agent.json</a></li></ul></body></html>`;
}

/**
 * Atomic single-writer Cloudflare SQLite Durable Object enforcing:
 *  - Serialized per-principal replenishing rate-limit budgets (survives restarts; zero unexpired eviction)
 *  - Durable principal + method + path + canonical-request-hash bound Idempotency-Key replay & 409 conflict
 *  - Single-use v2 approval nonce replay tracking inside `transactionSync`
 *  - Zero-await synchronous SQLite + at-most-once Blood WASM execution
 */
export class DrippyServiceDO extends DurableObject<PrintedServiceEnv> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: PrintedServiceEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS drippy_budgets (
        principal TEXT PRIMARY KEY,
        remaining INTEGER NOT NULL,
        reset_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_drippy_budgets_last_seen ON drippy_budgets(last_seen);
      CREATE TABLE IF NOT EXISTS drippy_idempotency (
        scope_key TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        required_tier INTEGER NOT NULL DEFAULT 0,
        requires_hmac INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL,
        content_type TEXT NOT NULL,
        cache_control TEXT NOT NULL,
        flags INTEGER NOT NULL,
        route_index INTEGER NOT NULL,
        body BLOB NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_drippy_idemp_expires ON drippy_idempotency(expires_at);
      CREATE TABLE IF NOT EXISTS drippy_used_nonces (
        nonce TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_drippy_nonces_exp ON drippy_used_nonces(expires_at);
    `);
  }

  private hasBudgetCapacity(now: number, maxPrincipals: number): boolean {
    const countRow = this.sql.exec("SELECT COUNT(*) AS cnt FROM drippy_budgets").toArray()[0] as { cnt: number } | undefined;
    if (!countRow || Number(countRow.cnt) < maxPrincipals) return true;
    this.sql.exec("DELETE FROM drippy_budgets WHERE reset_at <= ?", now);
    const afterRow = this.sql.exec("SELECT COUNT(*) AS cnt FROM drippy_budgets").toArray()[0] as { cnt: number } | undefined;
    return !afterRow || Number(afterRow.cnt) < maxPrincipals;
  }

  private hasIdempotencyCapacity(now: number, maxRows: number): boolean {
    const countRow = this.sql.exec("SELECT COUNT(*) AS cnt FROM drippy_idempotency").toArray()[0] as { cnt: number } | undefined;
    if (!countRow || Number(countRow.cnt) < maxRows) return true;
    this.sql.exec("DELETE FROM drippy_idempotency WHERE expires_at <= ?", now);
    const afterRow = this.sql.exec("SELECT COUNT(*) AS cnt FROM drippy_idempotency").toArray()[0] as { cnt: number } | undefined;
    return !afterRow || Number(afterRow.cnt) < maxRows;
  }

  private authorizeTier(tier: number, scope: number, approvalVerified: boolean): { status: number; code: string; msg: string } | null {
    if (tier === 1 && scope < 1) {
      return { status: 403, code: "SCOPE_READ_ONLY", msg: "Capability guard blocked replay: read_only scope cannot access mutating route" };
    }
    if (tier === 2 && scope < 2) {
      return { status: 403, code: "APPROVAL_TIER_REQUIRED", msg: "Capability guard blocked replay: admin scope required" };
    }
    if (tier === 2 && !approvalVerified) {
      return { status: 403, code: "MISSING_APPROVAL_TOKEN", msg: "Capability guard blocked replay: valid action-bound X-Approval-Token required" };
    }
    return null;
  }

  private checkAndRecordNonceSync(nonce: string | undefined, expMs: number | undefined, now: number): boolean {
    if (!nonce || !expMs) return true;
    this.sql.exec("DELETE FROM drippy_used_nonces WHERE expires_at <= ?", now);
    const existing = this.sql.exec("SELECT nonce FROM drippy_used_nonces WHERE nonce = ?", nonce).toArray();
    if (existing.length > 0) return false;
    this.sql.exec("INSERT INTO drippy_used_nonces(nonce, expires_at) VALUES (?, ?)", nonce, expMs);
    return true;
  }

  execute(req: ServiceDoRequest): ServiceDoReply {
    const now = Date.now();
    const windowMs = req.windowMs >= 50 ? req.windowMs : DEFAULT_BUDGET_WINDOW_MS;
    const idempTtlMs = req.idempTtlMs >= 50 ? req.idempTtlMs : DEFAULT_IDEMPOTENCY_TTL_MS;
    const maxIdempRows = req.maxIdempRows >= 1 ? req.maxIdempRows : MAX_STORED_IDEMPOTENCY_ROWS;
    const maxBudgetPrincipals = req.maxBudgetPrincipals >= 1 ? req.maxBudgetPrincipals : MAX_STORED_BUDGET_PRINCIPALS;

    return this.ctx.storage.transactionSync(() => {
      // 1. Read or admit per-principal budget atomically in SQLite (never evict unexpired windows)
      const bRows = this.sql
        .exec("SELECT remaining, reset_at FROM drippy_budgets WHERE principal = ?", req.principal)
        .toArray() as Array<{ remaining: number; reset_at: number }>;
      const existingBudget = bRows[0];
      if (!existingBudget && !this.hasBudgetCapacity(now, maxBudgetPrincipals)) {
        return {
          status: 503,
          contentType: PRINTED_CONTENT_TYPES[0],
          cacheControl: "no-store",
          flags: 1,
          routeIndex: 65535,
          budgetRemaining: 0,
          retryAfter: "5",
          idempotencyStatus: "none" as const,
          bodyBytes: encoder.encode(
            JSON.stringify({
              error: "Budget store at capacity with active unexpired windows; retry later",
              code: "BUDGET_STORE_FULL",
              max_active_principals: maxBudgetPrincipals,
            })
          ),
        };
      }
      const expired = !existingBudget || now >= Number(existingBudget.reset_at);
      const currentRemaining = expired ? req.maxBudget : Math.min(Number(existingBudget.remaining), req.maxBudget);
      const resetAt = expired ? now + windowMs : Number(existingBudget.reset_at);

      // 2. Durable idempotency pre-check with mandatory current-authorization revalidation
      // Keyed by (principal, idempotencyKey) so cross-path / cross-method reuse returns 409 Conflict (TB-03).
      const useIdempotency = !req.dryRun && Boolean(req.idempotencyKey) && req.routeIsIdempotent;
      const scopeKey = useIdempotency ? `${req.principal}\n${req.idempotencyKey}` : "";
      if (useIdempotency) {
        const iRows = this.sql
          .exec(
            "SELECT request_hash, required_tier, requires_hmac, status, content_type, cache_control, flags, route_index, body, expires_at FROM drippy_idempotency WHERE scope_key = ?",
            scopeKey
          )
          .toArray() as Array<{
            request_hash: string;
            required_tier: number;
            requires_hmac: number;
            status: number;
            content_type: string;
            cache_control: string;
            flags: number;
            route_index: number;
            body: ArrayBuffer;
            expires_at: number;
          }>;
        const existing = iRows[0];
        if (existing) {
          if (Number(existing.expires_at) > now) {
            if ((req.routeRequiresHmac || Number(existing.requires_hmac) !== 0) && !req.webhookVerified) {
              return {
                status: 401,
                contentType: PRINTED_CONTENT_TYPES[0],
                cacheControl: "no-store",
                flags: 1,
                routeIndex: Number(existing.route_index),
                budgetRemaining: currentRemaining,
                idempotencyStatus: "none" as const,
                bodyBytes: encoder.encode(
                  JSON.stringify({
                    error: "Invalid or missing webhook HMAC-SHA256 signature for replay",
                    code: "INVALID_WEBHOOK_SIGNATURE",
                  })
                ),
              };
            }
            const effectiveTier = Math.max(req.routeTier, Number(existing.required_tier));
            const denied = this.authorizeTier(effectiveTier, req.scope, req.approvalVerified);
            if (denied) {
              return {
                status: denied.status,
                contentType: PRINTED_CONTENT_TYPES[0],
                cacheControl: "no-store",
                flags: 1,
                routeIndex: Number(existing.route_index),
                budgetRemaining: currentRemaining,
                idempotencyStatus: "none" as const,
                bodyBytes: encoder.encode(
                  JSON.stringify({
                    error: denied.msg,
                    code: denied.code,
                    route: `${req.method} ${req.pathname}`,
                    docs_url: "/llms.txt",
                  })
                ),
              };
            }
            if (existing.request_hash !== req.canonicalRequestHash) {
              return {
                status: 409,
                contentType: PRINTED_CONTENT_TYPES[0],
                cacheControl: "no-store",
                flags: 1,
                routeIndex: Number(existing.route_index),
                budgetRemaining: currentRemaining,
                idempotencyStatus: "conflict" as const,
                bodyBytes: encoder.encode(
                  JSON.stringify({
                    error: "Idempotency-Key reused with different request inputs (query, extracted headers, or body)",
                    code: "IDEMPOTENCY_KEY_CONFLICT",
                    route: `${req.method} ${req.pathname}`,
                    repair_patch: JSON.stringify({ header: "Use a new Idempotency-Key for distinct requests" }),
                  })
                ),
              };
            }
            return {
              status: Number(existing.status),
              contentType: existing.content_type,
              cacheControl: existing.cache_control,
              flags: Number(existing.flags),
              routeIndex: Number(existing.route_index),
              budgetRemaining: currentRemaining,
              idempotencyStatus: "replayed" as const,
              bodyBytes: new Uint8Array(existing.body),
            };
          }
          this.sql.exec("DELETE FROM drippy_idempotency WHERE scope_key = ?", scopeKey);
        }

        if (!this.hasIdempotencyCapacity(now, maxIdempRows)) {
          return {
            status: 503,
            contentType: PRINTED_CONTENT_TYPES[0],
            cacheControl: "no-store",
            flags: 1,
            routeIndex: 65535,
            budgetRemaining: currentRemaining,
            retryAfter: "5",
            idempotencyStatus: "none" as const,
            bodyBytes: encoder.encode(
              JSON.stringify({
                error: "Idempotency store at capacity with active unexpired keys; retry after TTL expiration",
                code: "IDEMPOTENCY_STORE_FULL",
                max_active_keys: maxIdempRows,
              })
            ),
          };
        }
      }

      // Single-use v2 approval nonce replay check (only on live execution, never consumed on dry_run or idempotent replay)
      let approvalVerified = req.approvalVerified;
      if (!req.dryRun && approvalVerified && req.approvalNonce) {
        if (!this.checkAndRecordNonceSync(req.approvalNonce, req.approvalExpMs, now)) {
          approvalVerified = false;
        }
      }

      // 3. Build Binary Wire ABI frame
      const frame = new Uint8Array(
        24 +
          req.pathBytes.length +
          req.queryBytes.length +
          req.headersBytes.length +
          req.cookiesBytes.length +
          req.principalBytes.length +
          req.bodyBytes.length
      );
      const dv = new DataView(frame.buffer);
      dv.setUint8(0, req.methodCode);
      dv.setUint8(1, req.scope);
      dv.setUint8(2, (req.dryRun ? 1 : 0) | (approvalVerified ? 2 : 0) | (req.webhookVerified ? 4 : 0));
      dv.setUint8(3, 0);
      dv.setUint32(4, currentRemaining >>> 0, true);
      dv.setUint16(8, req.pathBytes.length, true);
      dv.setUint16(10, req.queryBytes.length, true);
      dv.setUint16(12, req.headersBytes.length, true);
      dv.setUint16(14, req.cookiesBytes.length, true);
      dv.setUint32(16, req.principalBytes.length >>> 0, true);
      dv.setUint32(20, req.bodyBytes.length >>> 0, true);

      let off = 24;
      frame.set(req.pathBytes, off); off += req.pathBytes.length;
      frame.set(req.queryBytes, off); off += req.queryBytes.length;
      frame.set(req.headersBytes, off); off += req.headersBytes.length;
      frame.set(req.cookiesBytes, off); off += req.cookiesBytes.length;
      frame.set(req.principalBytes, off); off += req.principalBytes.length;
      frame.set(req.bodyBytes, off);

      // 4. Synchronous AT-MOST-ONCE Blood WASM execution
      const res = getKernel().execOnce(frame);
      const nextRemaining = Math.max(0, currentRemaining - res.budgetSpent);
      const shouldStoreIdemp =
        useIdempotency && !req.dryRun && res.status >= 200 && res.status < 300 && (res.flags & 8) !== 0;

      // 5. Commit budget + idempotency atomically
      this.sql.exec(
        "INSERT OR REPLACE INTO drippy_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
        req.principal,
        nextRemaining,
        resetAt,
        now
      );
      if (shouldStoreIdemp) {
        this.sql.exec(
          "INSERT OR REPLACE INTO drippy_idempotency (scope_key, request_hash, required_tier, requires_hmac, status, content_type, cache_control, flags, route_index, body, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          scopeKey,
          req.canonicalRequestHash,
          req.routeTier,
          req.routeRequiresHmac ? 1 : 0,
          res.status,
          res.contentType,
          res.cacheControl,
          res.flags,
          res.routeIndex,
          res.bodyBytes,
          now + idempTtlMs
        );
      }

      return {
        status: res.status,
        contentType: res.contentType,
        cacheControl: res.cacheControl,
        flags: res.flags,
        routeIndex: res.routeIndex,
        budgetRemaining: nextRemaining,
        idempotencyStatus: shouldStoreIdemp ? ("stored" as const) : ("none" as const),
        bodyBytes: res.bodyBytes,
      };
    });
  }
}

export async function handlePrintedServiceRequest(
  request: Request,
  env: PrintedServiceEnv,
  cfg: PrintedServiceConfig
): Promise<Response> {
  const started = performance.now();
  const incomingReqId = request.headers.get("X-Request-Id");
  const requestId = cfg.useReqId
    ? incomingReqId && /^[a-zA-Z0-9._-]{1,64}$/.test(incomingReqId)
      ? incomingReqId
      : crypto.randomUUID()
    : null;
  const mwOpts = {
    useCors: cfg.useCors,
    corsOrigin: cfg.corsOrigin,
    useTiming: cfg.useTiming,
    useReqId: cfg.useReqId,
    serviceName: cfg.serviceName,
    requestId,
    startedMs: started,
  };
  const extractedSet = new Set(cfg.extractedHeaders);

  try {
    const method = request.method;
    if (method === "OPTIONS" && cfg.useCors) {
      const h = new Headers();
      applyMiddlewareHeaders(h, mwOpts);
      return new Response(null, { status: 204, headers: h });
    }

    const { pathname: rawPathname, query } = splitUrlFast(request.url);
    if (hasUnsafePath(rawPathname)) {
      const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      applyMiddlewareHeaders(h, mwOpts);
      return new Response(JSON.stringify({ error: "Unsafe path rejected", code: "INVALID_PATH" }), { status: 400, headers: h });
    }
    const pathname = normalizePath(rawPathname);
    const kernel = getKernel();
    const compiledRegexes = getCompiledConfigRegexes(cfg);

    // Built-in single-source discovery routes served straight from Blood WASM bytes
    if (method === "GET" || method === "HEAD") {
      const isHead = method === "HEAD";
      if (pathname === "/openapi.json") {
        const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(isHead ? null : kernel.openapiBytes(), { status: 200, headers: h });
      }
      if (pathname === "/llms.txt") {
        const h = new Headers({ "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300" });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(isHead ? null : kernel.llmsBytes(), { status: 200, headers: h });
      }
      if (pathname === "/.well-known/agent.json") {
        const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(isHead ? null : kernel.agentCardBytes(), { status: 200, headers: h });
      }
      if (pathname === "/docs") {
        const h = new Headers({ "Content-Type": "text/html; charset=utf-8" });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(isHead ? null : renderDocsPage(cfg), { status: 200, headers: h });
      }
      if (pathname === "/_bench/router" && !isHead) {
        if (!isLocalDevAllowed(request, env)) {
          return Response.json({ error: "Route not found", code: "ROUTE_NOT_FOUND" }, { status: 404 });
        }
        const sp = new URLSearchParams(query);
        const n = Math.min(200_000, Math.max(1, Number(sp.get("n") || 50_000)));
        const targetPath = sp.get("path") || "/health";
        const mc = Number(sp.get("method_code") || 0);
        const batched = sp.get("mode") !== "js-per-call";
        return Response.json({ engine: "blood-wasm-0.0.25", service: cfg.serviceName, ...kernel.benchRouter(mc, targetPath, n, batched) });
      }
    }

    const dryRun = isDryRunMonotonic(query, request.headers.get("X-Drippy-Dry-Run"));

    // Match optional @drippy.cache config for GET routes (precompiled regexes)
    let cacheCfg: EdgeCacheConfig | null = null;
    if (method === "GET" && compiledRegexes.cacheEntries.length > 0) {
      for (const cr of compiledRegexes.cacheEntries) {
        if (cr.re.test(pathname)) {
          cacheCfg = { ttl: cr.ttl, scope: cr.scope };
          break;
        }
      }
    }

    const execInner = async (): Promise<Response> => {
      const pathB = encoder.encode(pathname);
      const queryB = parseQueryPairs(query);
      const headersB = parseHeaderPairs(request.headers, extractedSet);
      const cookiesB = parseCookiePairs(request.headers.get("Cookie"));

      if (pathB.length > 65535 || queryB === null) {
        const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(JSON.stringify({ error: "URI or query exceeds 65535 byte limit", code: "URI_TOO_LONG" }), { status: 414, headers: h });
      }
      if (headersB === null || cookiesB === null) {
        const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(JSON.stringify({ error: "Headers or cookies exceed 65535 byte limit", code: "HEADER_FIELDS_TOO_LARGE" }), { status: 431, headers: h });
      }

      const idemKeyRaw = request.headers.get("Idempotency-Key")?.trim() || "";
      if (idemKeyRaw && !IDEMP_KEY_RE.test(idemKeyRaw)) {
        const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(
          JSON.stringify({
            error: "Invalid Idempotency-Key header (must match ^[a-zA-Z0-9._:-]{1,128}$)",
            code: "INVALID_IDEMPOTENCY_KEY",
          }),
          { status: 400, headers: h }
        );
      }

      const methodCode = methodToCode(method);
      const meta = kernel.routeMeta(methodCode, pathB);
      const isMcp = method === "POST" && pathname === "/mcp";

      if (cfg.hasAssets && env.ASSETS && meta.routeIdx === -1 && !isMcp && (method === "GET" || method === "HEAD")) {
        const assetResp = await env.ASSETS.fetch(request);
        if (assetResp.status !== 404) {
          const outHeaders = new Headers(assetResp.headers);
          applyMiddlewareHeaders(outHeaders, mwOpts);
          return new Response(method === "HEAD" ? null : assetResp.body, { status: assetResp.status, headers: outHeaders });
        }
      }

      const bodyBytes =
        method === "GET" || method === "HEAD"
          ? new Uint8Array(0)
          : new Uint8Array(await request.arrayBuffer());

      let routeIsIdempotent = meta.isIdempotent;
      let routeTier = meta.tier;
      let hmacSecretName: string | null = meta.hmacSecretIdx >= 0 ? cfg.hmacSecrets[meta.hmacSecretIdx] : null;
      let effectiveDryRun = dryRun;
      if (isMcp) {
        routeIsIdempotent = false;
        routeTier = 0;
        hmacSecretName = null;
        try {
          const rpc = JSON.parse(decoder.decode(bodyBytes));
          if (
            rpc &&
            rpc.method === "tools/call" &&
            typeof rpc.params?.name === "string"
          ) {
            if (rpc.params?.dry_run === true || rpc.params?.arguments?.dry_run === true) {
              effectiveDryRun = true;
            }
            if (Object.prototype.hasOwnProperty.call(cfg.mcpToolMeta, rpc.params.name)) {
              const tm = cfg.mcpToolMeta[rpc.params.name];
              if (tm) {
                routeIsIdempotent = tm.idempotent;
                routeTier = tm.tier;
                hmacSecretName = tm.hmacSecret;
              }
            }
          }
        } catch {
          // Malformed JSON falls through to Blood MCP parser (-32700)
        }
      }

      let webhookVerified = false;
      if (hmacSecretName) {
        const resolvedSecret = await resolveSecret(env, hmacSecretName);
        const secret = resolvedSecret || (isLocalDevAllowed(request, env) ? DEV_WEBHOOK_SECRET : "");
        webhookVerified = await verifyWebhookHmac(bodyBytes, request.headers.get("X-Webhook-Signature"), secret);
        if (!webhookVerified) {
          const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          applyMiddlewareHeaders(h, mwOpts);
          return new Response(
            JSON.stringify({
              error: "Invalid or missing webhook HMAC-SHA256 signature",
              code: "INVALID_WEBHOOK_SIGNATURE",
              header: "X-Webhook-Signature",
              expected_format: "v1=<hmac_sha256_hex>",
              secret_binding: hmacSecretName,
            }),
            { status: 401, headers: h }
          );
        }
      }

      const canonicalPrefix = (() => {
        if (!idemKeyRaw || !routeIsIdempotent) return null;
        const mBytes = encoder.encode(method);
        const total = 24 + mBytes.length + pathB.length + queryB.length + headersB.length + cookiesB.length + bodyBytes.length;
        const combined = new Uint8Array(total);
        const cdv = new DataView(combined.buffer);
        let coff = 0;
        cdv.setUint32(coff, mBytes.length >>> 0, true); coff += 4;
        combined.set(mBytes, coff); coff += mBytes.length;
        cdv.setUint32(coff, pathB.length >>> 0, true); coff += 4;
        combined.set(pathB, coff); coff += pathB.length;
        cdv.setUint32(coff, queryB.length >>> 0, true); coff += 4;
        combined.set(queryB, coff); coff += queryB.length;
        cdv.setUint32(coff, headersB.length >>> 0, true); coff += 4;
        combined.set(headersB, coff); coff += headersB.length;
        cdv.setUint32(coff, cookiesB.length >>> 0, true); coff += 4;
        combined.set(cookiesB, coff); coff += cookiesB.length;
        cdv.setUint32(coff, bodyBytes.length >>> 0, true); coff += 4;
        combined.set(bodyBytes, coff);
        return combined;
      })();

      const [auth, approvalHashBuf, canonicalHashBuf] = await Promise.all([
        authenticateRequest(request, env),
        request.headers.has("X-Approval-Token")
          ? crypto.subtle.digest("SHA-256", bodyBytes)
          : Promise.resolve(null),
        canonicalPrefix
          ? crypto.subtle.digest("SHA-256", canonicalPrefix)
          : Promise.resolve(null),
      ]);

      let approvalPayloadHash = "";
      if (approvalHashBuf) {
        const b = new Uint8Array(approvalHashBuf);
        for (let i = 0; i < b.length; i++) approvalPayloadHash += b[i].toString(16).padStart(2, "0");
      }
      let canonicalRequestHash = "";
      if (canonicalHashBuf) {
        const b = new Uint8Array(canonicalHashBuf);
        for (let i = 0; i < b.length; i++) canonicalRequestHash += b[i].toString(16).padStart(2, "0");
      }
      void sha256Hex;

      const approvalHeader = request.headers.get("X-Approval-Token");
      let approvalVerified = false;
      let approvalNonce: string | undefined;
      let approvalExpMs: number | undefined;
      if (auth.scope === "admin" && approvalHeader) {
        const av = await verifyApprovalTokenDetailed(
          request,
          env,
          approvalHeader,
          auth.principal,
          method,
          pathname,
          approvalPayloadHash
        );
        approvalVerified = av.valid;
        approvalNonce = av.nonce;
        approvalExpMs = av.expiresAtMs;
      }

      let resolvedShard: string | null = null;
      for (const sr of compiledRegexes.shardEntries) {
        if (sr.method === method) {
          const m = sr.re.exec(pathname);
          if (m && m[1]) {
            resolvedShard = m[1];
            break;
          }
        }
      }
      if (resolvedShard !== null) {
        const deniedSh = authorizeShardAccess(auth as AuthPrincipal, resolvedShard);
        if (deniedSh) {
          const dh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          applyMiddlewareHeaders(dh, mwOpts);
          return new Response(JSON.stringify({ error: deniedSh.error, code: deniedSh.code }), {
            status: deniedSh.status,
            headers: dh,
          });
        }
      }

      const doName = resolvedShard ? `shard:${resolvedShard}` : "global";
      const stub = env.SERVICE_DO.get(env.SERVICE_DO.idFromName(doName));
      const res = await stub.execute({
        method,
        methodCode,
        pathname,
        principal: auth.principal,
        scope: scopeToNum(auth.scope),
        maxBudget: auth.maxBudget,
        dryRun: effectiveDryRun,
        approvalVerified,
        approvalNonce,
        approvalExpMs,
        webhookVerified,
        idempotencyKey: idemKeyRaw,
        routeIsIdempotent,
        routeTier,
        routeRequiresHmac: Boolean(hmacSecretName),
        canonicalRequestHash,
        windowMs: parsePosInt(env.DRIPPY_BUDGET_WINDOW_MS, DEFAULT_BUDGET_WINDOW_MS),
        idempTtlMs: parsePosInt(env.DRIPPY_IDEMPOTENCY_TTL_MS, DEFAULT_IDEMPOTENCY_TTL_MS),
        maxIdempRows: parsePosInt(env.DRIPPY_MAX_IDEMPOTENCY_KEYS, MAX_STORED_IDEMPOTENCY_ROWS),
        maxBudgetPrincipals: parsePosInt(env.DRIPPY_MAX_BUDGET_PRINCIPALS, MAX_STORED_BUDGET_PRINCIPALS),
        pathBytes: pathB,
        queryBytes: queryB,
        headersBytes: headersB,
        cookiesBytes: cookiesB,
        principalBytes: encoder.encode(auth.principal),
        bodyBytes,
      });

      if (cfg.hasAssets && env.ASSETS && res.status === 404 && res.routeIndex === 65535 && (method === "GET" || method === "HEAD")) {
        const assetResp = await env.ASSETS.fetch(request);
        if (assetResp.status !== 404) {
          const outHeaders = new Headers(assetResp.headers);
          applyMiddlewareHeaders(outHeaders, mwOpts);
          return new Response(method === "HEAD" ? null : assetResp.body, { status: assetResp.status, headers: outHeaders });
        }
      }

      const headers = new Headers({
        "Cache-Control": res.cacheControl,
        "X-Drippy-Principal": auth.principal,
        "X-Drippy-Budget-Remaining": String(res.budgetRemaining),
        "X-Drippy-Dry-Run": String((res.flags & 2) !== 0),
        "X-Drippy-Self-Healing": String((res.flags & 1) !== 0),
        "X-Drippy-Idempotency": res.idempotencyStatus,
      });
      if (res.idempotencyStatus === "replayed") headers.set("X-Drippy-Idempotency-Replayed", "true");
      if (res.retryAfter) headers.set("Retry-After", res.retryAfter);
      const emptyBody = res.status === 204 || (res.status === 202 && res.bodyBytes.length === 0);
      if (!emptyBody) headers.set("Content-Type", res.contentType);
      applyMiddlewareHeaders(headers, mwOpts);

      if (method === "HEAD") {
        return new Response(null, { status: res.status, headers });
      }
      if ((res.flags & 4) !== 0 || res.contentType.startsWith("text/event-stream")) {
        headers.set("X-Accel-Buffering", "no");
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(res.bodyBytes);
            controller.close();
          },
        });
        return new Response(stream, { status: res.status, headers });
      }
      return new Response(emptyBody ? null : res.bodyBytes, { status: res.status, headers });
    };

    const rawResp = cacheCfg
      ? await withEdgeCache(request, cacheCfg, dryRun, execInner, cfg.extractedHeaders)
      : await execInner();
    if (
      cfg.useCompress &&
      method !== "HEAD" &&
      rawResp.body !== null &&
      !rawResp.headers.has("Content-Encoding") &&
      !(rawResp.headers.get("Content-Type") || "").startsWith("text/event-stream") &&
      (request.headers.get("Accept-Encoding") || "").includes("gzip") &&
      typeof CompressionStream === "function"
    ) {
      const buf = new Uint8Array(await rawResp.arrayBuffer());
      if (buf.length >= 1024) {
        const ch = new Headers(rawResp.headers);
        ch.set("Content-Encoding", "gzip");
        ch.set("Vary", "Accept-Encoding");
        const compressed = new Response(buf).body!.pipeThrough(new CompressionStream("gzip"));
        return new Response(compressed, { status: rawResp.status, headers: ch, encodeBody: "manual" } as ResponseInit);
      }
      return new Response(buf, { status: rawResp.status, headers: rawResp.headers });
    }
    return rawResp;
  } catch (err) {
    const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
    applyMiddlewareHeaders(h, mwOpts);
    return new Response(
      JSON.stringify({
        error: "Internal edge runtime error",
        code: "INTERNAL_ERROR",
        ...(isLocalDevAllowed(request, env) ? { detail: err instanceof Error ? err.message : String(err) } : {}),
      }),
      { status: 500, headers: h }
    );
  }
}
