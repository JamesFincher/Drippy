/**
 * Unified single-writer SQLite Durable Object & edge request dispatcher for printed
 * Drippy BloodSpec services. Single source of truth copied into `.drippy/<svc>/runtime/`.
 */
import { DurableObject } from "cloudflare:workers";
import {
  authenticateRequest,
  authorizeShardAccess,
  DEV_WEBHOOK_SECRET,
  handleRealtimeTicketRoute,
  isLocalDevAllowed,
  resolveSecret,
  sha256Hex,
  verifyApprovalTokenDetailed,
  verifyWebhookHmac,
  type AuthEnv,
  type AuthPrincipal,
} from "./auth";
import {
  PROTOCOL,
  assertExhaustive,
  type ServicePlanDecision,
  type SqlPlanPhase,
} from "./blood-abi.generated";
import {
  applyMiddlewareHeaders,
  hasUnsafePath,
  isDryRunMonotonic,
  normalizePath,
  parsePosInt,
  SEC_HEADERS,
  splitUrlFast,
  withEdgeCache,
  type EdgeCacheConfig,
} from "./http";
import {
  methodToCode,
  PRINTED_CONTENT_TYPES,
  PrintedWasmKernel,
  setActivePrintedPolicyKernel,
  setRegisteredPrintedWasmModule,
} from "./wasm-bridge-core";

export interface PrintedServiceEnv extends AuthEnv {
  SERVICE_DO: DurableObjectNamespace<DrippyServiceDO>;
  DRIPPY_MAX_IDEMPOTENCY_KEYS?: string | undefined;
  DRIPPY_MAX_BUDGET_PRINCIPALS?: string | undefined;
  ASSETS?: { fetch(request: Request): Promise<Response> } | undefined;
  [secretName: string]: unknown;
}

export interface PrintedMcpToolMeta {
  idempotent: boolean;
  tier: number;
  hmacSecret: string | null;
  routeIndex?: number | undefined;
  shardParam?: string | null | undefined;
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

export interface PrintedTableColumn {
  name: string;
  type: string;
}

export interface PrintedTableSpec {
  name: string;
  scope: "global" | "shard";
  shardKey: string | null;
  columns: PrintedTableColumn[];
}

export interface PrintedBindingSpec {
  kind: string;
  name: string;
}

export interface PrintedServiceDepSpec {
  service: string;
  binding: string;
}

export interface PrintedRouteAuthSpec {
  routeIndex?: number | undefined;
  method: string;
  regex: string;
  auth: "public" | "required" | "hmac";
  cost: number;
  stateless: boolean;
  hmacSecret?: string | null | undefined;
  hmacHeader?: string | null | undefined;
}

export interface PrintedServiceConfig {
  serviceName: string;
  serviceVersion: string;
  serviceAuth?: "public" | "required" | "optional" | undefined;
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
  cacheRoutes?: PrintedCacheRoute[] | undefined;
  tables?: PrintedTableSpec[] | undefined;
  bindings?: PrintedBindingSpec[] | undefined;
  serviceDeps?: PrintedServiceDepSpec[] | undefined;
  routeCaps?: number[] | undefined;
  routeCosts?: number[] | undefined;
  routeAuth?: PrintedRouteAuthSpec[] | undefined;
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
  approvalNonce?: string | undefined;
  approvalExpMs?: number | undefined;
  webhookVerified: boolean;
  idempotencyKey: string;
  routeIsIdempotent: boolean;
  routeTier: number;
  routeCost?: number | undefined;
  routeRequiresHmac: boolean;
  canonicalRequestHash: string;
  allowedCaps: number;
  isLocalDev: boolean;
  resolvedShard: string | null;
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
  retryAfter?: string | undefined;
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
  "x-approval-token",
  "idempotency-key",
  "x-commit-token",
  "x-drippy-dry-run",
  "x-drippy-mode",
  "x-drippy-stage-ttl-ms",
  "sec-websocket-protocol",
  "sec-websocket-key",
  "sec-websocket-version",
  "upgrade",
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
let registeredServiceConfig: PrintedServiceConfig | null = null;
const configRegexCache = new WeakMap<
  PrintedServiceConfig,
  {
    cacheEntries: Array<{ re: RegExp; ttl: number; scope: "public" | "private" }>;
    shardEntries: Array<{ method: string; re: RegExp }>;
    routeAuthEntries: Array<{
      routeIndex?: number | undefined;
      method: string;
      re: RegExp;
      auth: "public" | "required" | "hmac";
      cost: number;
      stateless: boolean;
      hmacSecret?: string | null | undefined;
      hmacHeader?: string | null | undefined;
    }>;
    routeAuthByIndex: Map<
      number,
      {
        routeIndex?: number | undefined;
        method: string;
        re: RegExp;
        auth: "public" | "required" | "hmac";
        cost: number;
        stateless: boolean;
        hmacSecret?: string | null | undefined;
        hmacHeader?: string | null | undefined;
      }
    >;
    schemaBytes: Uint8Array;
  }
>();

function getCompiledConfigRegexes(cfg: PrintedServiceConfig) {
  let cached = configRegexCache.get(cfg);
  if (!cached) {
    const routeAuthEntries = (cfg.routeAuth || []).map((ra) => ({
      routeIndex: ra.routeIndex,
      method: ra.method.toUpperCase(),
      re: new RegExp(ra.regex),
      auth: ra.auth,
      cost: ra.cost,
      stateless: ra.stateless,
      hmacSecret: ra.hmacSecret,
      hmacHeader: ra.hmacHeader,
    }));
    const routeAuthByIndex = new Map<number, (typeof routeAuthEntries)[number]>();
    for (const entry of routeAuthEntries) {
      if (typeof entry.routeIndex === "number" && entry.routeIndex >= 0) {
        routeAuthByIndex.set(entry.routeIndex, entry);
      }
    }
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
      routeAuthEntries,
      routeAuthByIndex,
      schemaBytes: encoder.encode(
        JSON.stringify({
          tables: cfg.tables ?? [],
          bindings: cfg.bindings ?? [],
          serviceDeps: cfg.serviceDeps ?? [],
        })
      ),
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
  setRegisteredPrintedWasmModule(mod);
}

export function registerServiceConfig(cfg: PrintedServiceConfig): void {
  registeredServiceConfig = cfg;
}

function getKernel(): PrintedWasmKernel {
  if (!registeredServiceWasm) {
    throw new Error("Service WASM module not registered: call registerServiceWasm(drippyWasm) at module top level");
  }
  if (!kernelInstance || kernelInstance.isPoisoned) {
    kernelInstance = new PrintedWasmKernel(registeredServiceWasm);
    setActivePrintedPolicyKernel(kernelInstance);
  }
  return kernelInstance;
}

export interface BindingDriverContext {
  readonly env: PrintedServiceEnv;
  readonly sql: SqlStorage;
  readonly transactionSync: <T>(fn: () => T) => T;
  readonly config: PrintedServiceConfig | null;
  readonly req: ServiceDoRequest;
  readonly currentRemaining: number;
  readonly serviceDepsByBinding: ReadonlyMap<string, PrintedServiceDepSpec>;
}

export type BindingEffectResult =
  | { ok: true; result: string }
  | { ok: false; status: number; bodyBytes: Uint8Array };

export type BindingDriverFn = (eff: ParsedEffectItem, ctx: BindingDriverContext) => Promise<BindingEffectResult>;

const registeredBindingDrivers = new Map<number, BindingDriverFn>();

export function registerBindingDriver(domain: number, fn: BindingDriverFn): void {
  registeredBindingDrivers.set(domain, fn);
}

export function ensurePrintedServiceKernel(): PrintedWasmKernel {
  return getKernel();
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
    const pair = entries[i];
    if (!pair) continue;
    const kb = encoder.encode(pair[0]);
    const vb = encoder.encode(pair[1]);
    if (kb.length > 65535 || vb.length > 65535) return null;
    encoded.push([kb, vb]);
    total += 4 + kb.length + vb.length;
    if (total > 65535) return null;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let off = 0;
  for (let i = 0; i < encoded.length; i++) {
    const item = encoded[i];
    if (!item) continue;
    const [kb, vb] = item;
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
    const rawPart = parts[i];
    if (!rawPart) continue;
    const part = rawPart.trim();
    if (!part) continue;
    const eq = part.indexOf("=");
    if (eq > 0) {
      entries.push([part.slice(0, eq).trim(), part.slice(eq + 1).trim()]);
    }
  }
  return packPairs(entries);
}

function renderDocsPageBytes(kernel: PrintedWasmKernel, cfg: PrintedServiceConfig): Uint8Array {
  return kernel.docsHtmlBytes(cfg.serviceName, cfg.serviceVersion, false);
}

export interface ParsedEffectItem {
  domain: number;
  opcode: number;
  binding: string;
  payload: Record<string, unknown>;
  rawPayloadBytes: Uint8Array;
}

interface D1Like {
  prepare(sql: string): D1PreparedLike;
  batch(stmts: D1PreparedLike[]): Promise<Array<{ results?: Array<Record<string, unknown>>; meta?: Record<string, unknown> }>>;
  exec?(sql: string): Promise<unknown>;
}

interface D1PreparedLike {
  bind(...values: Array<string | number | null>): D1PreparedLike;
  all(): Promise<{ results?: Array<Record<string, unknown>>; meta?: Record<string, unknown> }>;
  run(): Promise<{ results?: Array<Record<string, unknown>>; meta?: Record<string, unknown> }>;
}

const SQL_IDENT_SAFE_RE = /^[a-z][a-z0-9_]{0,62}$/;
const READ_ONLY_SQL_FORBIDDEN_RE = /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX)\b/i;
const MAX_CAP_TRAMPOLINE_STEPS = PROTOCOL.MAX_CAP_STEPS;
const MAX_EFFECTS_PER_STEP = PROTOCOL.MAX_EFFECTS_PER_STEP;
const MAX_SQLITE_BOUND_PARAMS = PROTOCOL.MAX_SQLITE_BOUND_PARAMS;

function assertSqliteParamLimit(paramCount: number): void {
  if (paramCount > MAX_SQLITE_BOUND_PARAMS) {
    throw Object.assign(
      new Error(
        `SQLite query bound parameter count (${paramCount}) exceeds Cloudflare limit of ${MAX_SQLITE_BOUND_PARAMS}`
      ),
      {
        status: PROTOCOL.VALIDATION_ERROR,
        code: PROTOCOL.ERRORS.SQL_PARAM_LIMIT_EXCEEDED,
      }
    );
  }
}

function buildTableIndexSqls(tbl: PrintedTableSpec): string[] {
  const indexedCols: string[] = [];
  if (tbl.shardKey && SQL_IDENT_SAFE_RE.test(tbl.shardKey) && tbl.columns.some((c) => c.name === tbl.shardKey)) {
    indexedCols.push(tbl.shardKey);
  }
  let secondaryCount = 0;
  for (let i = 1; i < tbl.columns.length && secondaryCount < 4; i++) {
    const col = tbl.columns[i];
    if (!col) continue;
    if (col.type !== "json" && SQL_IDENT_SAFE_RE.test(col.name) && !indexedCols.includes(col.name)) {
      indexedCols.push(col.name);
      secondaryCount++;
    }
  }
  return indexedCols.map((colName) => `CREATE INDEX IF NOT EXISTS idx_${tbl.name}_${colName} ON ${tbl.name}(${colName})`);
}

function sqlTypeForCol(bloodType: string): string {
  switch (bloodType) {
    case "u8":
    case "u16":
    case "u32":
    case "u64":
    case "i32":
    case "i64":
    case "bool":
      return "INTEGER NOT NULL";
    case "f64":
      return "REAL NOT NULL";
    default:
      return "TEXT NOT NULL";
  }
}

function coerceColToSqlValue(col: PrintedTableColumn, val: unknown): string | number {
  switch (col.type) {
    case "bool":
      if (typeof val === "boolean") return val ? 1 : 0;
      if (typeof val === "number") return val !== 0 ? 1 : 0;
      if (typeof val === "string") return val === "true" || val === "1" ? 1 : 0;
      return 0;
    case "u8":
    case "u16":
    case "u32":
    case "u64":
    case "i32":
    case "i64": {
      const n = typeof val === "number" ? Math.trunc(val) : typeof val === "string" && val.trim() !== "" ? Number.parseInt(val, 10) : 0;
      return Number.isFinite(n) ? n : 0;
    }
    case "f64": {
      const n = typeof val === "number" ? val : typeof val === "string" && val.trim() !== "" ? Number.parseFloat(val) : 0;
      return Number.isFinite(n) ? n : 0;
    }
    case "json":
      if (typeof val === "string") {
        try {
          JSON.parse(val);
          return val;
        } catch {
          return JSON.stringify(val);
        }
      }
      return JSON.stringify(val ?? {});
    default:
      return val === undefined || val === null ? "" : typeof val === "string" ? val : JSON.stringify(val);
  }
}

function hydrateRowFromSql(tbl: PrintedTableSpec, raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const col of tbl.columns) {
    const v = raw[col.name];
    if (col.type === "bool") {
      out[col.name] = Boolean(Number(v));
    } else if (col.type === "json") {
      if (typeof v === "string") {
        try {
          out[col.name] = JSON.parse(v);
        } catch {
          out[col.name] = v;
        }
      } else {
        out[col.name] = v ?? {};
      }
    } else if (col.type === "f64" || col.type.startsWith("u") || col.type.startsWith("i")) {
      out[col.name] = typeof v === "number" ? v : Number(v ?? 0);
    } else {
      out[col.name] = v === undefined || v === null ? "" : String(v);
    }
  }
  return out;
}

function buildCreateTableSql(tbl: PrintedTableSpec): string {
  const cols = tbl.columns.map((c, idx) => `${c.name} ${sqlTypeForCol(c.type)}${idx === 0 ? " PRIMARY KEY" : ""}`).join(", ");
  return `CREATE TABLE IF NOT EXISTS ${tbl.name} (${cols})`;
}

function parseOrderByClause(tbl: PrintedTableSpec, rawOrderBy: unknown): string {
  const pkName = tbl.columns[0]?.name ?? "rowid";
  if (typeof rawOrderBy !== "string" || !rawOrderBy.trim()) {
    return `ORDER BY ${pkName} ASC`;
  }
  const colSet = new Set(tbl.columns.map((c) => c.name));
  const trimmed = rawOrderBy.trim();
  if (trimmed.startsWith("-")) {
    const col = trimmed.slice(1).trim();
    if (!colSet.has(col)) throw new Error(`Unknown ORDER BY column '${col}' on table '${tbl.name}'`);
    return `ORDER BY ${col} DESC`;
  }
  const parts = trimmed.split(/\s+/);
  const col = parts[0] ?? "";
  if (!colSet.has(col)) throw new Error(`Unknown ORDER BY column '${col}' on table '${tbl.name}'`);
  const dir = parts[1] && parts[1].toUpperCase() === "DESC" ? "DESC" : "ASC";
  return `ORDER BY ${col} ${dir}`;
}

function buildExecFrame(
  req: ServiceDoRequest,
  currentRemaining: number,
  approvalVerified: boolean,
  step: number,
  effectResults: string[]
): Uint8Array {
  let effSection: Uint8Array | null = null;
  if (step > 0) {
    const encoded = effectResults.map((s) => encoder.encode(s));
    let effLen = 2;
    for (const eb of encoded) effLen += 4 + eb.length;
    effSection = new Uint8Array(effLen);
    const edv = new DataView(effSection.buffer);
    edv.setUint16(0, encoded.length, true);
    let eoff = 2;
    for (const eb of encoded) {
      edv.setUint32(eoff, eb.length >>> 0, true);
      eoff += 4;
      effSection.set(eb, eoff);
      eoff += eb.length;
    }
  }
  const extraLen = effSection ? effSection.length : 0;
  const frame = new Uint8Array(
    24 +
      req.pathBytes.length +
      req.queryBytes.length +
      req.headersBytes.length +
      req.cookiesBytes.length +
      req.principalBytes.length +
      req.bodyBytes.length +
      extraLen
  );
  const dv = new DataView(frame.buffer);
  dv.setUint8(0, req.methodCode);
  dv.setUint8(1, req.scope);
  dv.setUint8(2, (req.dryRun ? 1 : 0) | (approvalVerified ? 2 : 0) | (req.webhookVerified ? 4 : 0));
  dv.setUint8(3, step & 0xff);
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
  frame.set(req.bodyBytes, off); off += req.bodyBytes.length;
  if (effSection) frame.set(effSection, off);
  return frame;
}

/**
 * Atomic single-writer Cloudflare SQLite Durable Object enforcing:
 *  - Serialized per-principal replenishing rate-limit budgets (survives restarts; zero unexpired eviction)
 *  - Durable principal + method + path + canonical-request-hash bound Idempotency-Key replay & 409 conflict
 *  - Single-use v2 approval nonce & OAuth authorization code replay tracking inside `transactionSync`
 *  - Blood WASM `drippy_cap_step`-verified host capability execution loop (`@drippy.table` SQLite/D1 + KV/R2/Queue/AI/Vectorize/RPC)
 */
class RollbackReplyError extends Error {
  readonly reply: ServiceDoReply;
  constructor(reply: ServiceDoReply) {
    super("rollback");
    this.reply = reply;
  }
}

type PlannedSqliteStatement = {
  readonly op: "insert" | "upsert" | "select" | "get" | "update" | "delete" | "sql_query" | "sql_exec";
  readonly table: string;
  readonly sql: string;
  readonly paramsJson: string;
  readonly paramCount: number;
  readonly insertedRowJson?: string;
  readonly targetId?: string;
};

export class DrippyServiceDO extends DurableObject<PrintedServiceEnv> {
  private readonly sql: SqlStorage;
  private localTablesReady = false;
  private readonly bootstrappedD1 = new WeakMap<object, Promise<void>>();
  private readonly keyedLocks = new Map<string, Promise<void>>();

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
      CREATE TABLE IF NOT EXISTS drippy_dev_vectors (
        binding TEXT NOT NULL,
        vec_id TEXT NOT NULL,
        vec_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        PRIMARY KEY (binding, vec_id)
      );
    `);
  }

  /** Atomically consumes a single-use nonce (e.g., OAuth 2.1 `dac1.` authorization code `jti`). */
  consumeNonce(nonce: string, expMs: number): boolean {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => this.checkAndRecordNonceSync(nonce, expMs, now));
  }

  private ensureLocalTablesSync(): void {
    if (this.localTablesReady) return;
    const cfg = registeredServiceConfig;
    if (!cfg || !cfg.tables || cfg.tables.length === 0) {
      this.localTablesReady = true;
      return;
    }
    for (const tbl of cfg.tables) {
      if (!SQL_IDENT_SAFE_RE.test(tbl.name)) continue;
      this.sql.exec(buildCreateTableSql(tbl));
      for (const idxSql of buildTableIndexSqls(tbl)) {
        this.sql.exec(idxSql);
      }
    }
    this.localTablesReady = true;
  }

  private resolveD1Binding(preferredName?: string): D1Like | null {
    if (preferredName !== undefined && preferredName !== "") {
      const exact = this.env[preferredName] as D1Like | undefined;
      if (exact && typeof exact === "object" && typeof exact.prepare === "function" && typeof exact.batch === "function") {
        return exact;
      }
      return null;
    }
    const cfg = registeredServiceConfig;
    const candidates: string[] = [];
    if (cfg?.bindings) {
      for (const b of cfg.bindings) {
        if (b.kind === "d1" && !candidates.includes(b.name)) candidates.push(b.name);
      }
    }
    if (!candidates.includes("DB")) candidates.push("DB");
    for (const name of candidates) {
      const candidate = this.env[name] as D1Like | undefined;
      if (candidate && typeof candidate === "object" && typeof candidate.prepare === "function" && typeof candidate.batch === "function") {
        return candidate;
      }
    }
    return null;
  }

  private async ensureD1Tables(d1: D1Like): Promise<void> {
    const key = d1 as unknown as object;
    let initPromise = this.bootstrappedD1.get(key);
    if (!initPromise) {
      initPromise = (async () => {
        const cfg = registeredServiceConfig;
        if (cfg?.tables && cfg.tables.length > 0) {
          const stmts: D1PreparedLike[] = [];
          for (const tbl of cfg.tables) {
            if (tbl.scope !== "global" || !SQL_IDENT_SAFE_RE.test(tbl.name)) continue;
            stmts.push(d1.prepare(buildCreateTableSql(tbl)));
            for (const idxSql of buildTableIndexSqls(tbl)) {
              stmts.push(d1.prepare(idxSql));
            }
          }
          if (stmts.length > 0) {
            await d1.batch(stmts);
          }
        }
      })();
      this.bootstrappedD1.set(key, initPromise);
      initPromise.catch(() => {
        if (this.bootstrappedD1.get(key) === initPromise) {
          this.bootstrappedD1.delete(key);
        }
      });
    }
    await initPromise;
  }

  private parseAndValidateEffects(
    rawBytes: Uint8Array,
    req: ServiceDoRequest,
    approvalVerified: boolean
  ): { ok: true; effects: ParsedEffectItem[]; requiresAsync: boolean } | { ok: false; status: number; bodyBytes: Uint8Array } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(decoder.decode(rawBytes));
    } catch {
      return {
        ok: false,
        status: 500,
        bodyBytes: encoder.encode(JSON.stringify({ error: "Malformed capability effect batch JSON from WASM handler", code: "CAP_BATCH_MALFORMED" })),
      };
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_EFFECTS_PER_STEP) {
      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: `Invalid capability effect batch count (must be 1..${MAX_EFFECTS_PER_STEP})`, code: "CAP_BATCH_INVALID" })),
      };
    }

    const kernel = getKernel();
    const cfg = registeredServiceConfig;
    const tablesByName = new Map((cfg?.tables || []).map((t) => [t.name, t]));
    const bindingsByName = new Map((cfg?.bindings || []).map((b) => [b.name, b]));
    const serviceDepsByBinding = new Map((cfg?.serviceDeps || []).map((d) => [d.binding, d]));

    const effects: ParsedEffectItem[] = [];
    let requiresAsync = false;

    for (const rawItem of parsed) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: "Capability effect entry must be an object", code: "CAP_EFFECT_MALFORMED" })),
        };
      }
      const item = rawItem as Record<string, unknown>;
      const domain = typeof item.domain === "number" ? item.domain : -1;
      const opcode = typeof item.opcode === "number" ? item.opcode : -1;
      const binding = typeof item.binding === "string" ? item.binding : "";
      const payload =
        item.payload && typeof item.payload === "object" && !Array.isArray(item.payload)
          ? (item.payload as Record<string, unknown>)
          : {};
      const rawPayloadBytes = encoder.encode(JSON.stringify(payload));

      // 1. Enforce Blood WASM capability guard (`drippy_cap_step`): checks scope, dry_run immutability, and route capability mask
      const capCheck = kernel.capOutcome({
        stepIdx: 0,
        scopeCode: req.scope,
        dryRun: req.dryRun,
        approvalVerified,
        allowedCaps: req.allowedCaps,
        domain,
        opcode,
        binding,
        payload: rawPayloadBytes,
      });
      switch (capCheck.kind) {
        case "denied":
          return {
            ok: false,
            status: capCheck.status,
            bodyBytes:
              capCheck.bodyBytes.length > 0
                ? capCheck.bodyBytes
                : encoder.encode(JSON.stringify({ error: "Capability denied by Blood WASM guard", code: PROTOCOL.ERRORS.CAP_DENIED })),
          };
        case "done":
        case "need_effects":
          break;
        default:
          return assertExhaustive(capCheck, "CapOutcome");
      }

      // 2. Enforce host-side declared table & binding allowlist
      if (domain === 1) {
        const op = typeof payload.op === "string" ? payload.op : "";
        if (op === "insert" || op === "upsert" || op === "select" || op === "get" || op === "update" || op === "delete") {
          const tbl = tablesByName.get(binding);
          if (!tbl) {
            return {
              ok: false,
              status: 403,
              bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared @drippy.table '${binding}'`, code: "CAP_TABLE_UNDECLARED" })),
            };
          }
          if (tbl.scope === "global") {
            if (this.resolveD1Binding() !== null) {
              requiresAsync = true;
            } else if (!req.isLocalDev) {
              return {
                ok: false,
                status: 503,
                bodyBytes: encoder.encode(JSON.stringify({ error: `D1 binding unavailable for global @drippy.table '${tbl.name}'`, code: "BINDING_UNAVAILABLE" })),
              };
            }
          }
        } else if (op === "sql_query" || op === "sql_exec") {
          const isD1 = bindingsByName.get(binding)?.kind === "d1" || (binding === "DB" && (cfg?.tables || []).some((t) => t.scope === "global"));
          const isLocalSql = binding === "LOCAL_SQL" && (cfg?.tables || []).length > 0;
          if (!isD1 && !isLocalSql) {
            return {
              ok: false,
              status: 403,
              bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared SQL/D1 binding '${binding}'`, code: "CAP_BINDING_DENIED" })),
            };
          }
          const sqlStr = typeof payload.sql === "string" ? payload.sql.trim().replace(/;+\s*$/, "") : "";
          if (!sqlStr || sqlStr.includes(";")) {
            return {
              ok: false,
              status: 400,
              bodyBytes: encoder.encode(JSON.stringify({ error: "Empty or multi-statement SQL rejected", code: "SQL_INVALID" })),
            };
          }
          if (/\b(drippy_budgets|drippy_idempotency|drippy_used_nonces|drippy_dev_vectors)\b/i.test(sqlStr)) {
            return {
              ok: false,
              status: 403,
              bodyBytes: encoder.encode(JSON.stringify({ error: "Access to internal Drippy system tables is forbidden", code: "CAP_TABLE_FORBIDDEN" })),
            };
          }
          if (op === "sql_query") {
            if (!/^(SELECT|WITH)\b/i.test(sqlStr) || READ_ONLY_SQL_FORBIDDEN_RE.test(sqlStr)) {
              return {
                ok: false,
                status: 403,
                bodyBytes: encoder.encode(JSON.stringify({ error: "sql_query only permits read-only SELECT/WITH statements", code: "SQL_READ_ONLY_VIOLATION" })),
              };
            }
          }
          if (isD1) {
            if (this.resolveD1Binding(binding) !== null) {
              requiresAsync = true;
            } else if (!req.isLocalDev) {
              return {
                ok: false,
                status: 503,
                bodyBytes: encoder.encode(JSON.stringify({ error: `D1 binding '${binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
              };
            }
          }
        } else {
          return {
            ok: false,
            status: 400,
            bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported cf.Db operation '${op}'`, code: "CAP_OP_UNSUPPORTED" })),
          };
        }
      } else if (domain === 4) {
        if (bindingsByName.get(binding)?.kind !== "kv") {
          return { ok: false, status: 403, bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared kv binding '${binding}'`, code: "CAP_BINDING_DENIED" })) };
        }
        requiresAsync = true;
      } else if (domain === 5) {
        if (bindingsByName.get(binding)?.kind !== "r2") {
          return { ok: false, status: 403, bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared r2 binding '${binding}'`, code: "CAP_BINDING_DENIED" })) };
        }
        requiresAsync = true;
      } else if (domain === 6) {
        if (bindingsByName.get(binding)?.kind !== "queue") {
          return { ok: false, status: 403, bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared queue binding '${binding}'`, code: "CAP_BINDING_DENIED" })) };
        }
        requiresAsync = true;
      } else if (domain === 7) {
        if (bindingsByName.get(binding)?.kind !== "ai") {
          return { ok: false, status: 403, bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared ai binding '${binding}'`, code: "CAP_BINDING_DENIED" })) };
        }
        requiresAsync = true;
      } else if (domain === 8) {
        if (bindingsByName.get(binding)?.kind !== "vectorize") {
          return { ok: false, status: 403, bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared vectorize binding '${binding}'`, code: "CAP_BINDING_DENIED" })) };
        }
        requiresAsync = true;
      } else if (domain === 9) {
        if (!serviceDepsByBinding.has(binding)) {
          return { ok: false, status: 403, bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared service dependency binding '${binding}'`, code: "CAP_BINDING_DENIED" })) };
        }
        requiresAsync = true;
      } else {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported capability domain ${domain} in service-do`, code: "CAP_DOMAIN_UNSUPPORTED" })),
        };
      }

      effects.push({ domain, opcode, binding, payload, rawPayloadBytes });
    }

    return { ok: true, effects, requiresAsync };
  }

  private buildTableStatement(
    tbl: PrintedTableSpec,
    payload: Record<string, unknown>,
    resolvedShard: string | null
  ): {
    op: "insert" | "upsert" | "select" | "get" | "update" | "delete";
    sql: string;
    params: Array<string | number | null>;
    insertedRow?: Record<string, unknown> | undefined;
    targetId?: string | undefined;
  } {
    const op = String(payload.op || "");
    const pkCol = tbl.columns[0];
    if (!pkCol) {
      throw Object.assign(new Error(`Table '${tbl.name}' has no primary key column`), {
        status: PROTOCOL.BAD_REQUEST,
        code: PROTOCOL.ERRORS.SQL_COLUMN_INVALID,
      });
    }
    const colMap = new Map(tbl.columns.map((c) => [c.name, c]));
    const hasShardCol = Boolean(tbl.shardKey && colMap.has(tbl.shardKey));

    if (op === "insert" || op === "upsert") {
      const rawRow =
        payload.row && typeof payload.row === "object" && !Array.isArray(payload.row)
          ? { ...(payload.row as Record<string, unknown>) }
          : {};
      if (rawRow[pkCol.name] === undefined || rawRow[pkCol.name] === null || rawRow[pkCol.name] === "") {
        rawRow[pkCol.name] = pkCol.type === "str" ? `id_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}` : Date.now();
      }
      if (hasShardCol && tbl.shardKey && resolvedShard !== null) {
        if (rawRow[tbl.shardKey] === undefined || rawRow[tbl.shardKey] === null || rawRow[tbl.shardKey] === "") {
          rawRow[tbl.shardKey] = resolvedShard;
        } else if (String(rawRow[tbl.shardKey]) !== resolvedShard) {
          throw Object.assign(new Error(`Row shard '${String(rawRow[tbl.shardKey])}' does not match route shard '${resolvedShard}'`), {
            status: 403,
            code: "SHARD_MISMATCH",
          });
        }
      }
      for (const k of Object.keys(rawRow)) {
        if (!colMap.has(k)) {
          throw Object.assign(new Error(`Unknown column '${k}' on @drippy.table '${tbl.name}'`), {
            status: 400,
            code: "SQL_COLUMN_INVALID",
          });
        }
      }
      const colNames = tbl.columns.map((c) => c.name);
      const placeholders = colNames.map(() => "?").join(", ");
      const params: Array<string | number | null> = [];
      const canonicalRow: Record<string, unknown> = {};
      for (const col of tbl.columns) {
        const sqlVal = coerceColToSqlValue(col, rawRow[col.name]);
        params.push(sqlVal);
        canonicalRow[col.name] = sqlVal;
      }
      assertSqliteParamLimit(params.length);
      return {
        op: op === "upsert" ? "upsert" : "insert",
        sql: `${op === "upsert" ? "INSERT OR REPLACE INTO" : "INSERT INTO"} ${tbl.name} (${colNames.join(", ")}) VALUES (${placeholders})`,
        params,
        insertedRow: hydrateRowFromSql(tbl, canonicalRow),
      };
    }

    const enforceShard = hasShardCol && Boolean(tbl.shardKey) && resolvedShard !== null;

    if (op === "get") {
      const idVal = coerceColToSqlValue(pkCol, payload.id);
      const whereParts = [`${pkCol.name} = ?`];
      const params: Array<string | number | null> = [idVal];
      if (enforceShard && tbl.shardKey) {
        whereParts.push(`${tbl.shardKey} = ?`);
        params.push(resolvedShard);
      }
      assertSqliteParamLimit(params.length);
      return {
        op: "get",
        sql: `SELECT ${tbl.columns.map((c) => c.name).join(", ")} FROM ${tbl.name} WHERE ${whereParts.join(" AND ")} LIMIT 1`,
        params,
        targetId: String(idVal),
      };
    }

    if (op === "select") {
      const rawFilter =
        payload.filter && typeof payload.filter === "object" && !Array.isArray(payload.filter)
          ? (payload.filter as Record<string, unknown>)
          : {};
      const whereParts: string[] = [];
      const params: Array<string | number | null> = [];
      let sawShardFilter = false;
      for (const [k, v] of Object.entries(rawFilter)) {
        if (v === undefined || v === null) continue;
        const col = colMap.get(k);
        if (!col) {
          throw Object.assign(new Error(`Unknown filter column '${k}' on @drippy.table '${tbl.name}'`), {
            status: 400,
            code: "SQL_COLUMN_INVALID",
          });
        }
        const coerced = coerceColToSqlValue(col, v);
        if (enforceShard && tbl.shardKey && k === tbl.shardKey) {
          if (String(coerced) !== resolvedShard) {
            throw Object.assign(
              new Error(`Filter shard '${String(coerced)}' does not match route shard '${resolvedShard}'`),
              { status: 403, code: "SHARD_MISMATCH" }
            );
          }
          sawShardFilter = true;
        }
        whereParts.push(`${col.name} = ?`);
        params.push(coerced);
      }
      if (enforceShard && tbl.shardKey && !sawShardFilter) {
        whereParts.push(`${tbl.shardKey} = ?`);
        params.push(resolvedShard);
      }
      let orderClause: string;
      try {
        orderClause = parseOrderByClause(tbl, payload.order_by);
      } catch (err) {
        throw Object.assign(err instanceof Error ? err : new Error(String(err)), { status: 400, code: "SQL_ORDER_INVALID" });
      }
      const rawLimit = typeof payload.limit === "number" ? Math.trunc(payload.limit) : 100;
      const safeLimit = Math.min(1000, Math.max(1, rawLimit));
      params.push(safeLimit);
      assertSqliteParamLimit(params.length);
      const whereSql = whereParts.length > 0 ? ` WHERE ${whereParts.join(" AND ")}` : "";
      return {
        op: "select",
        sql: `SELECT ${tbl.columns.map((c) => c.name).join(", ")} FROM ${tbl.name}${whereSql} ${orderClause} LIMIT ?`,
        params,
      };
    }

    if (op === "update") {
      const idVal = coerceColToSqlValue(pkCol, payload.id);
      const rawPatch =
        payload.patch && typeof payload.patch === "object" && !Array.isArray(payload.patch)
          ? (payload.patch as Record<string, unknown>)
          : {};
      const setParts: string[] = [];
      const params: Array<string | number | null> = [];
      for (const [k, v] of Object.entries(rawPatch)) {
        if (k === pkCol.name) continue;
        const col = colMap.get(k);
        if (!col) {
          throw Object.assign(new Error(`Unknown update column '${k}' on @drippy.table '${tbl.name}'`), {
            status: 400,
            code: "SQL_COLUMN_INVALID",
          });
        }
        if (tbl.shardKey && k === tbl.shardKey && resolvedShard !== null && String(v) !== resolvedShard) {
          throw Object.assign(new Error(`Cannot move row across shards`), { status: 403, code: "SHARD_MISMATCH" });
        }
        setParts.push(`${col.name} = ?`);
        params.push(coerceColToSqlValue(col, v));
      }
      if (setParts.length === 0) {
        throw Object.assign(new Error(`Empty update patch for @drippy.table '${tbl.name}'`), {
          status: 400,
          code: "SQL_PATCH_EMPTY",
        });
      }
      const whereParts = [`${pkCol.name} = ?`];
      params.push(idVal);
      if (enforceShard && tbl.shardKey) {
        whereParts.push(`${tbl.shardKey} = ?`);
        params.push(resolvedShard);
      }
      assertSqliteParamLimit(params.length);
      return {
        op: "update",
        sql: `UPDATE ${tbl.name} SET ${setParts.join(", ")} WHERE ${whereParts.join(" AND ")}`,
        params,
        targetId: String(idVal),
      };
    }

    if (op === "delete") {
      const idVal = coerceColToSqlValue(pkCol, payload.id);
      const whereParts = [`${pkCol.name} = ?`];
      const params: Array<string | number | null> = [idVal];
      if (enforceShard && tbl.shardKey) {
        whereParts.push(`${tbl.shardKey} = ?`);
        params.push(resolvedShard);
      }
      assertSqliteParamLimit(params.length);
      return {
        op: "delete",
        sql: `DELETE FROM ${tbl.name} WHERE ${whereParts.join(" AND ")}`,
        params,
        targetId: String(idVal),
      };
    }

    throw Object.assign(new Error(`Unsupported table operation '${op}'`), { status: 400, code: "CAP_OP_UNSUPPORTED" });
  }

  private planSqlPhase(
    rawBatchBytes: Uint8Array,
    step: number,
    req: ServiceDoRequest,
    effects: ParsedEffectItem[],
    requiresAsync: boolean,
    resolvedShard: string | null
  ): SqlPlanPhase {
    const kernel = getKernel();
    const cfg = registeredServiceConfig;
    if (kernel.hasServicePolicy()) {
      const shardBytes = encoder.encode(resolvedShard ?? "");
      const schemaBytes = cfg
        ? getCompiledConfigRegexes(cfg).schemaBytes
        : encoder.encode('{"tables":[],"bindings":[],"serviceDeps":[]}');
      if (shardBytes.length <= 0xffff) {
        const hasD1Global = requiresAsync || this.resolveD1Binding() !== null;
        const entropyWords = new Uint32Array(2);
        crypto.getRandomValues(entropyWords);
        const bin = new Uint8Array(27 + shardBytes.length + schemaBytes.length + rawBatchBytes.length);
        const dv = new DataView(bin.buffer);
        bin[0] = PROTOCOL.POLICY_ABI_VERSION;
        bin[1] = 2; // plan_sql_and_caps
        bin[2] = step & 0xff;
        bin[3] = req.scope & 0xff;
        bin[4] = (req.dryRun ? 1 : 0) | (req.approvalVerified ? 2 : 0) | (hasD1Global ? 4 : 0);
        dv.setUint32(5, req.allowedCaps >>> 0, true);
        dv.setUint32(9, entropyWords[0]!, true);
        dv.setUint32(13, entropyWords[1]!, true);
        dv.setUint16(17, shardBytes.length, true);
        bin.set(shardBytes, 19);
        const schemaOff = 19 + shardBytes.length;
        dv.setUint32(schemaOff, schemaBytes.length >>> 0, true);
        bin.set(schemaBytes, schemaOff + 4);
        const batchOff = schemaOff + 4 + schemaBytes.length;
        dv.setUint32(batchOff, rawBatchBytes.length >>> 0, true);
        bin.set(rawBatchBytes, batchOff + 4);

        const out = kernel.callServicePolicyRaw(bin, 16384);
        if (out && out.length >= 8 && out[0] === PROTOCOL.POLICY_ABI_VERSION) {
          const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
          const outcome = out[1];
          const status = odv.getUint16(2, true);
          const plen = odv.getUint32(4, true);
          const payloadJson = plen > 0 && 8 + plen <= out.length ? decoder.decode(out.subarray(8, 8 + plen)) : "";
          if (outcome === 2) {
            let code: string = PROTOCOL.ERRORS.VALIDATION_ERROR;
            try {
              const p = JSON.parse(payloadJson) as { code?: string };
              if (typeof p.code === "string") code = p.code;
            } catch {
              // fallback code
            }
            return { kind: "deny", status, code, errorBodyJson: payloadJson || `{"error":"Denied","code":"${code}"}` };
          }
          if (outcome === 1) {
            return { kind: "async_io", effectsCount: effects.length };
          }
          if (outcome === 0) {
            const rawPlans = JSON.parse(payloadJson || "[]") as Array<{
              op: "insert" | "select" | "get" | "update" | "delete" | "sql_query" | "sql_exec";
              table: string;
              sql: string;
              params?: unknown[];
              paramCount?: number;
              insertedRow?: Record<string, unknown>;
              targetId?: string;
            }>;
            return {
              kind: "sync_sqlite",
              statements: rawPlans.map((s) => ({
                op: s.op,
                table: s.table,
                sql: s.sql,
                paramsJson: JSON.stringify(s.params ?? []),
                paramCount: typeof s.paramCount === "number" ? s.paramCount : (s.params?.length ?? 0),
                ...(s.insertedRow !== undefined ? { insertedRowJson: JSON.stringify(s.insertedRow) } : {}),
                ...(s.targetId !== undefined ? { targetId: s.targetId } : {}),
              })),
            };
          }
        }
      }
    }
    const tablesByName = new Map((cfg?.tables || []).map((t) => [t.name, t]));
    try {
      const statements: Array<{
        readonly op: "insert" | "select" | "get" | "update" | "delete" | "sql_query" | "sql_exec";
        readonly table: string;
        readonly sql: string;
        readonly paramsJson: string;
        readonly paramCount: number;
        readonly insertedRowJson?: string;
        readonly targetId?: string;
      }> = [];

      for (const eff of effects) {
        if (eff.domain === 1) {
          const op = String(eff.payload.op || "");
          if (op === "sql_query" || op === "sql_exec") {
            const sqlStr = String(eff.payload.sql || "").trim().replace(/;+\s*$/, "");
            const rawParams = Array.isArray(eff.payload.params) ? eff.payload.params : [];
            const sqlParams = rawParams.map((p) =>
              p === null || typeof p === "string" || typeof p === "number"
                ? p
                : typeof p === "boolean"
                  ? p
                    ? 1
                    : 0
                  : JSON.stringify(p)
            );
            assertSqliteParamLimit(sqlParams.length);
            if (!requiresAsync) {
              statements.push({
                op: op === "sql_query" ? "sql_query" : "sql_exec",
                table: eff.binding,
                sql: sqlStr,
                paramsJson: JSON.stringify(sqlParams),
                paramCount: sqlParams.length,
              });
            }
          } else {
            const tbl = tablesByName.get(eff.binding);
            if (!tbl) {
              return {
                kind: "deny",
                status: PROTOCOL.FORBIDDEN,
                code: PROTOCOL.ERRORS.CAP_TABLE_UNDECLARED,
                errorBodyJson: JSON.stringify({ error: `Undeclared @drippy.table '${eff.binding}'`, code: PROTOCOL.ERRORS.CAP_TABLE_UNDECLARED }),
              };
            }
            const stmt = this.buildTableStatement(tbl, eff.payload, resolvedShard);
            if (!requiresAsync) {
              statements.push({
                op: stmt.op === "upsert" ? "insert" : stmt.op,
                table: tbl.name,
                sql: stmt.sql,
                paramsJson: JSON.stringify(stmt.params),
                paramCount: stmt.params.length,
                ...(stmt.insertedRow !== undefined ? { insertedRowJson: JSON.stringify(stmt.insertedRow) } : {}),
                ...(stmt.targetId !== undefined ? { targetId: stmt.targetId } : {}),
              });
            }
          }
        }
      }

      if (requiresAsync) {
        return { kind: "async_io", effectsCount: effects.length };
      }
      return { kind: "sync_sqlite", statements };
    } catch (err) {
      const e = err as { status?: number; code?: string; message?: string };
      const status = typeof e?.status === "number" ? e.status : PROTOCOL.VALIDATION_ERROR;
      const code = typeof e?.code === "string" ? e.code : PROTOCOL.ERRORS.VALIDATION_ERROR;
      return {
        kind: "deny",
        status,
        code,
        errorBodyJson: JSON.stringify({ error: e?.message || String(err), code }),
      };
    }
  }

  private executePlannedSqliteSync(
    statements: readonly PlannedSqliteStatement[],
    resolvedShard: string | null
  ): { ok: true; results: string[] } | { ok: false; status: number; bodyBytes: Uint8Array } {
    this.ensureLocalTablesSync();
    const cfg = registeredServiceConfig;
    const tablesByName = new Map((cfg?.tables || []).map((t) => [t.name, t]));
    const results: string[] = [];

    try {
      this.ctx.storage.transactionSync(() => {
        for (const stmt of statements) {
          assertSqliteParamLimit(stmt.paramCount);
          const sqlParams = JSON.parse(stmt.paramsJson) as Array<string | number | null>;
          assertSqliteParamLimit(sqlParams.length);
          if (stmt.op === "sql_query" || stmt.op === "sql_exec") {
            const cursor = this.sql.exec(stmt.sql, ...sqlParams);
            const rows = cursor.toArray();
            results.push(
              JSON.stringify(stmt.op === "sql_query" ? { rows, count: rows.length } : { ok: true, rowsWritten: cursor.rowsWritten })
            );
            continue;
          }
          const tbl = tablesByName.get(stmt.table)!;
          if (stmt.op === "insert" || stmt.op === "upsert") {
            this.sql.exec(stmt.sql, ...sqlParams);
            results.push(stmt.insertedRowJson ?? "{}");
          } else if (stmt.op === "get") {
            const rows = this.sql.exec(stmt.sql, ...sqlParams).toArray() as Array<Record<string, unknown>>;
            const first = rows[0];
            results.push(JSON.stringify({ found: Boolean(first), row: first ? hydrateRowFromSql(tbl, first) : null }));
          } else if (stmt.op === "select") {
            const rows = this.sql.exec(stmt.sql, ...sqlParams).toArray() as Array<Record<string, unknown>>;
            const hydrated = rows.map((r) => hydrateRowFromSql(tbl, r));
            results.push(JSON.stringify({ rows: hydrated, count: hydrated.length }));
          } else if (stmt.op === "update") {
            const cursor = this.sql.exec(stmt.sql, ...sqlParams);
            if (cursor.rowsWritten === 0) {
              results.push(JSON.stringify({ updated: false, row: null }));
            } else {
              const getStmt = this.buildTableStatement(tbl, { op: "get", id: stmt.targetId }, resolvedShard);
              const after = this.sql.exec(getStmt.sql, ...getStmt.params).toArray() as Array<Record<string, unknown>>;
              const afterFirst = after[0];
              results.push(JSON.stringify({ updated: true, row: afterFirst ? hydrateRowFromSql(tbl, afterFirst) : null }));
            }
          } else if (stmt.op === "delete") {
            const cursor = this.sql.exec(stmt.sql, ...sqlParams);
            results.push(JSON.stringify({ deleted: cursor.rowsWritten > 0, id: stmt.targetId ?? "" }));
          }
        }
      });
      return { ok: true, results };
    } catch (err) {
      const e = err as { status?: number; code?: string; message?: string };
      const status = typeof e?.status === "number" ? e.status : PROTOCOL.CONFLICT;
      const code = typeof e?.code === "string" ? e.code : "SQL_EXECUTION_ERROR";
      return {
        ok: false,
        status,
        bodyBytes: encoder.encode(JSON.stringify({ error: e?.message || String(err), code })),
      };
    }
  }

  private executeLocalSqlBatchSync(
    effects: ParsedEffectItem[],
    resolvedShard: string | null
  ): { ok: true; results: string[] } | { ok: false; status: number; bodyBytes: Uint8Array } {
    const synthBytes = encoder.encode(
      JSON.stringify(effects.map((e) => ({ domain: e.domain, opcode: e.opcode, binding: e.binding, payload: e.payload })))
    );
    const synthReq = {
      scope: 2,
      dryRun: false,
      approvalVerified: true,
      allowedCaps: PROTOCOL.CAPS.CAP_ALL_MASK,
    } as ServiceDoRequest;
    const phase = this.planSqlPhase(synthBytes, 0, synthReq, effects, false, resolvedShard);
    switch (phase.kind) {
      case "deny":
        return { ok: false, status: phase.status, bodyBytes: encoder.encode(phase.errorBodyJson) };
      case "async_io":
        return {
          ok: false,
          status: PROTOCOL.INTERNAL_ERROR,
          bodyBytes: encoder.encode(JSON.stringify({ error: "Async effect unexpectedly routed to sync SQLite", code: "INTERNAL_ERROR" })),
        };
      case "sync_sqlite":
        return this.executePlannedSqliteSync(phase.statements, resolvedShard);
      default:
        return assertExhaustive(phase, "SqlPlanPhase");
    }
  }

  private async executeSingleAsyncEffect(
    eff: ParsedEffectItem,
    req: ServiceDoRequest,
    currentRemaining: number,
    tablesByName: Map<string, PrintedTableSpec>,
    serviceDepsByBinding: Map<string, PrintedServiceDepSpec>,
    cfg: PrintedServiceConfig | null
  ): Promise<BindingEffectResult> {
    try {
      if (eff.domain === 1) {
        const op = String(eff.payload.op || "");
        if (op === "sql_query" || op === "sql_exec") {
          if (eff.binding === "LOCAL_SQL") {
            const syncRes = this.executeLocalSqlBatchSync([eff], req.resolvedShard);
            if (!syncRes.ok) return syncRes;
            return { ok: true, result: syncRes.results[0] ?? "{}" };
          }
          const d1 = this.resolveD1Binding(eff.binding);
          if (!d1) {
            const hasOtherD1 = this.resolveD1Binding() !== null;
            if (this.env.DRIPPY_DEV_MODE !== "true" || hasOtherD1) {
              return {
                ok: false,
                status: PROTOCOL.SERVICE_UNAVAILABLE,
                bodyBytes: encoder.encode(
                  JSON.stringify({ error: `D1 binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })
                ),
              };
            }
            const syncRes = this.executeLocalSqlBatchSync([eff], req.resolvedShard);
            if (!syncRes.ok) return syncRes;
            return { ok: true, result: syncRes.results[0] ?? "{}" };
          }
          await this.ensureD1Tables(d1);
          const sqlStr = String(eff.payload.sql || "").trim().replace(/;+\s*$/, "");
          const rawParams = Array.isArray(eff.payload.params) ? eff.payload.params : [];
          const bindParams = rawParams.map((p) =>
            p === null || typeof p === "string" || typeof p === "number"
              ? p
              : typeof p === "boolean"
                ? p
                  ? 1
                  : 0
                : JSON.stringify(p)
          );
          assertSqliteParamLimit(bindParams.length);
          if (op === "sql_query") {
            const out = await d1.prepare(sqlStr).bind(...bindParams).all();
            const rows = out.results || [];
            return { ok: true, result: JSON.stringify({ rows, count: rows.length }) };
          }
          const out = await d1.prepare(sqlStr).bind(...bindParams).run();
          const changes = Number((out.meta as { changes?: number } | undefined)?.changes ?? 0);
          return { ok: true, result: JSON.stringify({ ok: true, rowsWritten: changes }) };
        }

        const tbl = tablesByName.get(eff.binding)!;
        const d1 = tbl.scope === "global" ? this.resolveD1Binding() : null;
        if (!d1) {
          if (tbl.scope === "global" && !req.isLocalDev) {
            return {
              ok: false,
              status: 503,
              bodyBytes: encoder.encode(JSON.stringify({ error: `D1 binding unavailable for global @drippy.table '${tbl.name}'`, code: "BINDING_UNAVAILABLE" })),
            };
          }
          const syncRes = this.executeLocalSqlBatchSync([eff], req.resolvedShard);
          if (!syncRes.ok) return syncRes;
          return { ok: true, result: syncRes.results[0] ?? "{}" };
        }
        await this.ensureD1Tables(d1);
        const stmt = this.buildTableStatement(tbl, eff.payload, req.resolvedShard);
        if (stmt.op === "insert" || stmt.op === "upsert") {
          await d1.prepare(stmt.sql).bind(...stmt.params).run();
          return { ok: true, result: JSON.stringify(stmt.insertedRow) };
        }
        if (stmt.op === "get") {
          const out = await d1.prepare(stmt.sql).bind(...stmt.params).all();
          const row = out.results?.[0];
          return { ok: true, result: JSON.stringify({ found: Boolean(row), row: row ? hydrateRowFromSql(tbl, row) : null }) };
        }
        if (stmt.op === "select") {
          const out = await d1.prepare(stmt.sql).bind(...stmt.params).all();
          const hydrated = (out.results || []).map((r) => hydrateRowFromSql(tbl, r));
          return { ok: true, result: JSON.stringify({ rows: hydrated, count: hydrated.length }) };
        }
        if (stmt.op === "update") {
          const out = await d1.prepare(stmt.sql).bind(...stmt.params).run();
          const changes = Number((out.meta as { changes?: number } | undefined)?.changes ?? 0);
          if (changes === 0) {
            return { ok: true, result: JSON.stringify({ updated: false, row: null }) };
          }
          const getStmt = this.buildTableStatement(tbl, { op: "get", id: eff.payload.id }, req.resolvedShard);
          const after = await d1.prepare(getStmt.sql).bind(...getStmt.params).all();
          const afterRow = after.results?.[0];
          return { ok: true, result: JSON.stringify({ updated: true, row: afterRow ? hydrateRowFromSql(tbl, afterRow) : null }) };
        }
        const out = await d1.prepare(stmt.sql).bind(...stmt.params).run();
        const changes = Number((out.meta as { changes?: number } | undefined)?.changes ?? 0);
        return { ok: true, result: JSON.stringify({ deleted: changes > 0, id: stmt.targetId }) };
      }

      const driver = registeredBindingDrivers.get(eff.domain);
      if (driver) {
        return await driver(eff, {
          env: this.env,
          sql: this.sql,
          transactionSync: (fn) => this.ctx.storage.transactionSync(fn),
          config: cfg,
          req,
          currentRemaining,
          serviceDepsByBinding,
        });
      }

      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported capability domain ${eff.domain} in service-do`, code: "CAP_DOMAIN_UNSUPPORTED" })),
      };
    } catch (err) {
      const e = err as { status?: number; code?: string; message?: string };
      return {
        ok: false,
        status: typeof e?.status === "number" ? e.status : 500,
        bodyBytes: encoder.encode(JSON.stringify({ error: e?.message || String(err), code: e?.code || "CAP_EXEC_ERROR" })),
      };
    }
  }

  private async executeAsyncEffectBatch(
    effects: ParsedEffectItem[],
    req: ServiceDoRequest,
    currentRemaining: number
  ): Promise<{ ok: true; results: string[] } | { ok: false; status: number; bodyBytes: Uint8Array }> {
    const cfg = registeredServiceConfig;
    const tablesByName = new Map((cfg?.tables || []).map((t) => [t.name, t]));
    const serviceDepsByBinding = new Map((cfg?.serviceDeps || []).map((d) => [d.binding, d]));

    // Fast path for atomic multi-statement D1 table batches when every effect in the batch is a D1 table mutation/query
    const defaultD1 = this.resolveD1Binding();
    const allGlobalD1Tables =
      defaultD1 !== null &&
      effects.length > 1 &&
      effects.every((e) => {
        if (e.domain !== 1) return false;
        const op = String(e.payload.op || "");
        const tbl = tablesByName.get(e.binding);
        return Boolean(
          tbl &&
            tbl.scope === "global" &&
            (op === "insert" || op === "upsert" || op === "update" || op === "delete" || op === "select" || op === "get")
        );
      });

    if (allGlobalD1Tables && defaultD1) {
      try {
        await this.ensureD1Tables(defaultD1);
        const built = effects.map((eff) => {
          const tbl = tablesByName.get(eff.binding)!;
          return { eff, tbl, stmt: this.buildTableStatement(tbl, eff.payload, req.resolvedShard) };
        });
        const prepared = built.map((b) => defaultD1.prepare(b.stmt.sql).bind(...b.stmt.params));
        const batchOut = await defaultD1.batch(prepared);
        const results: string[] = [];
        for (let i = 0; i < built.length; i++) {
          const item = built[i]!;
          const { eff, tbl, stmt } = item;
          const res = batchOut[i] || {};
          const rows = Array.isArray(res.results) ? res.results : [];
          const firstRow = rows[0];
          const changes = Number((res.meta as { changes?: number } | undefined)?.changes ?? 0);
          if (stmt.op === "insert" || stmt.op === "upsert") {
            results.push(JSON.stringify(stmt.insertedRow));
          } else if (stmt.op === "get") {
            results.push(JSON.stringify({ found: Boolean(firstRow), row: firstRow ? hydrateRowFromSql(tbl, firstRow) : null }));
          } else if (stmt.op === "select") {
            const hydrated = rows.map((r) => hydrateRowFromSql(tbl, r));
            results.push(JSON.stringify({ rows: hydrated, count: hydrated.length }));
          } else if (stmt.op === "update") {
            if (changes === 0) {
              results.push(JSON.stringify({ updated: false, row: null }));
            } else {
              const getStmt = this.buildTableStatement(tbl, { op: "get", id: eff.payload.id }, req.resolvedShard);
              const after = await defaultD1.prepare(getStmt.sql).bind(...getStmt.params).all();
              const afterRow = after.results?.[0];
              results.push(JSON.stringify({ updated: true, row: afterRow ? hydrateRowFromSql(tbl, afterRow) : null }));
            }
          } else {
            results.push(JSON.stringify({ deleted: changes > 0, id: stmt.targetId }));
          }
        }
        return { ok: true, results };
      } catch (err) {
        const e = err as { status?: number; code?: string; message?: string };
        return {
          ok: false,
          status: typeof e?.status === "number" ? e.status : 409,
          bodyBytes: encoder.encode(JSON.stringify({ error: e?.message || String(err), code: e?.code || "D1_BATCH_ERROR" })),
        };
      }
    }

    if (effects.length === 1) {
      const single = await this.executeSingleAsyncEffect(effects[0]!, req, currentRemaining, tablesByName, serviceDepsByBinding, cfg);
      if (!single.ok) return single;
      return { ok: true, results: [single.result] };
    }

    const settled = await Promise.all(
      effects.map((eff) =>
        this.executeSingleAsyncEffect(eff, req, currentRemaining, tablesByName, serviceDepsByBinding, cfg)
      )
    );
    const results: string[] = [];
    for (const item of settled) {
      if (!item.ok) return item;
      results.push(item.result);
    }
    return { ok: true, results };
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

  private isNonceUnusedSync(nonce: string | undefined, now: number): boolean {
    if (!nonce) return true;
    this.sql.exec("DELETE FROM drippy_used_nonces WHERE expires_at <= ?", now);
    const existing = this.sql.exec("SELECT nonce FROM drippy_used_nonces WHERE nonce = ?", nonce).toArray();
    return existing.length === 0;
  }

  private checkAndRecordNonceSync(nonce: string | undefined, expMs: number | undefined, now: number): boolean {
    if (!nonce || !expMs) return true;
    if (!this.isNonceUnusedSync(nonce, now)) return false;
    this.sql.exec("INSERT INTO drippy_used_nonces(nonce, expires_at) VALUES (?, ?)", nonce, expMs);
    return true;
  }

  private commitFinalOutcomeSync(opts: {
    req: ServiceDoRequest;
    res: {
      status: number;
      contentType: string;
      cacheControl: string;
      flags: number;
      routeIndex: number;
      budgetSpent: number;
      bodyBytes: Uint8Array;
    };
    currentRemaining: number;
    resetAt: number;
    now: number;
    useIdempotency: boolean;
    scopeKey: string;
    idempTtlMs: number;
    consumeApprovalNonce: boolean;
    rollbackOnDeny?: boolean;
    refreshBudgetFromSql?: boolean;
    reservedBudget?: number;
    maxIdempRows?: number;
  }): ServiceDoReply {
    const {
      req,
      res,
      currentRemaining,
      resetAt,
      now,
      useIdempotency,
      scopeKey,
      idempTtlMs,
      consumeApprovalNonce,
      rollbackOnDeny,
      refreshBudgetFromSql,
      reservedBudget = 0,
      maxIdempRows,
    } = opts;
    let effectiveRemaining = currentRemaining;
    let effectiveResetAt = resetAt;
    if (refreshBudgetFromSql) {
      const bRows = this.sql
        .exec("SELECT remaining, reset_at FROM drippy_budgets WHERE principal = ?", req.principal)
        .toArray() as Array<{ remaining: number; reset_at: number }>;
      const fresh = bRows[0];
      if (fresh) {
        if (now >= Number(fresh.reset_at)) {
          effectiveRemaining = req.maxBudget;
          effectiveResetAt = now + (req.windowMs >= 50 ? req.windowMs : DEFAULT_BUDGET_WINDOW_MS);
        } else {
          effectiveRemaining = Math.min(Number(fresh.remaining), req.maxBudget);
          effectiveResetAt = Number(fresh.reset_at);
        }
      }
    }
    if (consumeApprovalNonce && !req.dryRun && req.approvalNonce && req.approvalExpMs && res.status < 400) {
      if (!this.isNonceUnusedSync(req.approvalNonce, now)) {
        const denyReply: ServiceDoReply = {
          status: PROTOCOL.FORBIDDEN,
          contentType: PRINTED_CONTENT_TYPES[0],
          cacheControl: "no-store",
          flags: 1,
          routeIndex: res.routeIndex,
          budgetRemaining: effectiveRemaining,
          idempotencyStatus: "none" as const,
          bodyBytes: encoder.encode(
            JSON.stringify({
              error: "Single-use X-Approval-Token nonce has already been consumed",
              code: PROTOCOL.ERRORS.MISSING_APPROVAL_TOKEN,
            })
          ),
        };
        if (rollbackOnDeny) {
          throw new RollbackReplyError(denyReply);
        }
        return denyReply;
      }
      this.sql.exec("INSERT INTO drippy_used_nonces(nonce, expires_at) VALUES (?, ?)", req.approvalNonce, req.approvalExpMs);
    }
    const budgetDelta = res.budgetSpent - reservedBudget;
    const nextRemaining = Math.min(req.maxBudget, Math.max(0, effectiveRemaining - budgetDelta));
    let shouldStoreIdemp =
      useIdempotency && !req.dryRun && res.status >= 200 && res.status < 300 && (res.flags & 8) !== 0;
    if (shouldStoreIdemp && refreshBudgetFromSql && typeof maxIdempRows === "number") {
      if (!this.hasIdempotencyCapacity(now, maxIdempRows)) {
        shouldStoreIdemp = false;
      }
    }

    this.sql.exec(
      "INSERT OR REPLACE INTO drippy_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
      req.principal,
      nextRemaining,
      effectiveResetAt,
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

    const retryAfter =
      res.status === PROTOCOL.RATE_LIMITED
        ? String(Math.max(1, Math.ceil((effectiveResetAt - now) / 1000)))
        : undefined;

    return {
      status: res.status,
      contentType: res.contentType,
      cacheControl: res.cacheControl,
      flags: res.flags,
      routeIndex: res.routeIndex,
      budgetRemaining: nextRemaining,
      ...(retryAfter !== undefined ? { retryAfter } : {}),
      idempotencyStatus: shouldStoreIdemp ? ("stored" as const) : ("none" as const),
      bodyBytes: res.bodyBytes,
    };
  }

  async execute(req: ServiceDoRequest): Promise<ServiceDoReply> {
    const useIdempLock = !req.dryRun && Boolean(req.idempotencyKey) && req.routeIsIdempotent;
    const lockScopeKey = useIdempLock ? `${req.principal}\n${req.idempotencyKey}` : "";
    const lockKey: string | null = useIdempLock
      ? `idemp:${lockScopeKey}`
      : !req.dryRun && req.approvalNonce
        ? `nonce:${req.approvalNonce}`
        : null;

    let releaseKeyLock: () => void = () => {};
    let myKeyLock: Promise<void> | null = null;
    if (lockKey !== null) {
      const prev = this.keyedLocks.get(lockKey);
      myKeyLock = new Promise<void>((resolve) => {
        releaseKeyLock = resolve;
      });
      this.keyedLocks.set(lockKey, myKeyLock);
      if (prev) {
        await prev;
      }
    }

    try {
      const now = Date.now();
      const windowMs = req.windowMs >= 50 ? req.windowMs : DEFAULT_BUDGET_WINDOW_MS;
      const idempTtlMs = req.idempTtlMs >= 50 ? req.idempTtlMs : DEFAULT_IDEMPOTENCY_TTL_MS;
      const maxIdempRows = req.maxIdempRows >= 1 ? req.maxIdempRows : MAX_STORED_IDEMPOTENCY_ROWS;
      const maxBudgetPrincipals = req.maxBudgetPrincipals >= 1 ? req.maxBudgetPrincipals : MAX_STORED_BUDGET_PRINCIPALS;

      type AsyncContinuation = {
        kind: "async_effects";
        step: number;
        effects: ParsedEffectItem[];
        currentRemaining: number;
        resetAt: number;
        useIdempotency: boolean;
        scopeKey: string;
        approvalVerified: boolean;
        reservedBudget: number;
      };

      let initialOutcome: ServiceDoReply | AsyncContinuation;
      try {
        initialOutcome = this.ctx.storage.transactionSync((): ServiceDoReply | AsyncContinuation => {
      const kernel = getKernel();
      const bRows = this.sql
        .exec("SELECT remaining, reset_at FROM drippy_budgets WHERE principal = ?", req.principal)
        .toArray() as Array<{ remaining: number; reset_at: number }>;
      const existingBudget = bRows[0];
      const budgetCapacityOk = existingBudget ? true : this.hasBudgetCapacity(now, maxBudgetPrincipals);
      const expired = !existingBudget || now >= Number(existingBudget.reset_at);
      const candidateRemaining = expired ? req.maxBudget : Math.min(Number(existingBudget.remaining), req.maxBudget);
      const candidateResetAt = expired ? now + windowMs : Number(existingBudget.reset_at);

      const useIdempotency = !req.dryRun && Boolean(req.idempotencyKey) && req.routeIsIdempotent;
      const scopeKey = useIdempotency ? `${req.principal}\n${req.idempotencyKey}` : "";
      type IdempRow = {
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
      };
      let existingIdemp: IdempRow | undefined;
      let idempCapacityOk = true;
      if (useIdempotency) {
        const iRows = this.sql
          .exec(
            "SELECT request_hash, required_tier, requires_hmac, status, content_type, cache_control, flags, route_index, body, expires_at FROM drippy_idempotency WHERE scope_key = ?",
            scopeKey
          )
          .toArray() as IdempRow[];
        existingIdemp = iRows[0];
        if (existingIdemp && Number(existingIdemp.expires_at) <= now) {
          this.sql.exec("DELETE FROM drippy_idempotency WHERE scope_key = ?", scopeKey);
          existingIdemp = undefined;
        }
        if (!existingIdemp) {
          idempCapacityOk = this.hasIdempotencyCapacity(now, maxIdempRows);
        }
      }

      const evaluateAdmission = (): ServicePlanDecision => {
        if (kernel.hasServicePolicy()) {
          const bin = new Uint8Array(45);
          const dv = new DataView(bin.buffer);
          bin[0] = PROTOCOL.POLICY_ABI_VERSION;
          bin[1] = 1; // plan_admission
          bin[2] = req.scope & 0xff;
          bin[3] = req.routeTier & 0xff;
          bin[4] = existingIdemp ? Number(existingIdemp.required_tier) & 0xff : 0;
          const flags =
            (req.dryRun ? 1 : 0) |
            (req.webhookVerified ? 2 : 0) |
            (req.approvalVerified ? 4 : 0) |
            (useIdempotency ? 8 : 0) |
            (existingBudget ? 16 : 0) |
            (!budgetCapacityOk ? 32 : 0) |
            (existingIdemp ? 64 : 0) |
            (!idempCapacityOk ? 128 : 0) |
            (req.routeRequiresHmac ? 256 : 0) |
            (existingIdemp && Number(existingIdemp.requires_hmac) !== 0 ? 512 : 0) |
            (existingIdemp && existingIdemp.request_hash === req.canonicalRequestHash ? 1024 : 0);
          const clampU32 = (n: number): number => Math.min(0xffffffff, Math.max(0, Math.trunc(n))) >>> 0;
          dv.setUint16(5, flags, true);
          dv.setBigUint64(7, BigInt(Math.max(0, Math.trunc(now))), true);
          dv.setUint32(15, clampU32(windowMs), true);
          dv.setUint32(19, clampU32(req.maxBudget), true);
          dv.setUint32(23, existingBudget ? clampU32(Number(existingBudget.remaining)) : 0, true);
          dv.setBigUint64(27, BigInt(existingBudget ? Math.max(0, Math.trunc(Number(existingBudget.reset_at))) : 0), true);
          dv.setBigUint64(35, BigInt(existingIdemp ? Math.max(0, Math.trunc(Number(existingIdemp.expires_at))) : 0), true);
          dv.setUint16(43, existingIdemp ? Number(existingIdemp.status) : 200, true);
          const out = kernel.callServicePolicyRaw(bin, 2048);
          if (out && out.length >= 22 && out[0] === PROTOCOL.POLICY_ABI_VERSION) {
            const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
            const outcome = out[1];
            const status = odv.getUint16(2, true);
            const outFlags = out[4]!;
            const retryAfterSec = out[5]!;
            const currentRem = odv.getUint32(6, true);
            const resetAtMs = Number(odv.getBigUint64(10, true));
            const bodyLen = odv.getUint32(18, true);
            if ((outFlags & 1) !== 0 && useIdempotency) {
              this.sql.exec("DELETE FROM drippy_idempotency WHERE scope_key = ?", scopeKey);
            }
            if (outcome === 0) {
              return { kind: "admit", currentRemaining: currentRem, resetAtMs };
            }
            if (outcome === 1) {
              return { kind: "replay", status };
            }
            const errJson = bodyLen > 0 && 22 + bodyLen <= out.length ? decoder.decode(out.subarray(22, 22 + bodyLen)) : "";
            let code = "ADMISSION_DENIED";
            try {
              const parsed = JSON.parse(errJson) as { code?: string };
              if (typeof parsed.code === "string") code = parsed.code;
            } catch {
              // default code
            }
            return {
              kind: "deny",
              status,
              code,
              errorBodyJson: errJson || JSON.stringify({ error: code, code }),
              ...(retryAfterSec > 0 ? { retryAfterSec } : {}),
            };
          }
        }
        if (!budgetCapacityOk) {
          return {
            kind: "deny",
            status: PROTOCOL.SERVICE_UNAVAILABLE,
            code: "BUDGET_STORE_FULL",
            retryAfterSec: 5,
            errorBodyJson: JSON.stringify({
              error: "Budget store at capacity with active unexpired windows; retry later",
              code: "BUDGET_STORE_FULL",
              max_active_principals: maxBudgetPrincipals,
            }),
          };
        }
        if (existingIdemp) {
          if ((req.routeRequiresHmac || Number(existingIdemp.requires_hmac) !== 0) && !req.webhookVerified) {
            return {
              kind: "deny",
              status: PROTOCOL.UNAUTHORIZED,
              code: "INVALID_WEBHOOK_SIGNATURE",
              errorBodyJson: JSON.stringify({
                error: "Invalid or missing webhook HMAC-SHA256 signature for replay",
                code: "INVALID_WEBHOOK_SIGNATURE",
              }),
            };
          }
          const effectiveTier = Math.max(req.routeTier, Number(existingIdemp.required_tier));
          const denied = this.authorizeTier(effectiveTier, req.scope, req.approvalVerified);
          if (denied) {
            return {
              kind: "deny",
              status: denied.status,
              code: denied.code,
              errorBodyJson: JSON.stringify({
                error: denied.msg,
                code: denied.code,
                route: `${req.method} ${req.pathname}`,
                docs_url: "/llms.txt",
              }),
            };
          }
          if (existingIdemp.request_hash !== req.canonicalRequestHash) {
            return {
              kind: "deny",
              status: PROTOCOL.CONFLICT,
              code: PROTOCOL.ERRORS.IDEMPOTENCY_KEY_CONFLICT,
              errorBodyJson: JSON.stringify({
                error: "Idempotency-Key reused with different request inputs (query, extracted headers, or body)",
                code: PROTOCOL.ERRORS.IDEMPOTENCY_KEY_CONFLICT,
                route: `${req.method} ${req.pathname}`,
                repair_patch: JSON.stringify({ header: "Use a new Idempotency-Key for distinct requests" }),
              }),
            };
          }
          return { kind: "replay", status: Number(existingIdemp.status) };
        }
        if (useIdempotency && !idempCapacityOk) {
          return {
            kind: "deny",
            status: PROTOCOL.SERVICE_UNAVAILABLE,
            code: "IDEMPOTENCY_STORE_FULL",
            retryAfterSec: 5,
            errorBodyJson: JSON.stringify({
              error: "Idempotency store at capacity with active unexpired keys; retry after TTL expiration",
              code: "IDEMPOTENCY_STORE_FULL",
              max_active_keys: maxIdempRows,
            }),
          };
        }
        return { kind: "admit", currentRemaining: candidateRemaining, resetAtMs: candidateResetAt };
      };

      const admission = evaluateAdmission();
      let currentRemaining = candidateRemaining;
      let resetAt = candidateResetAt;
      switch (admission.kind) {
        case "deny":
          return {
            status: admission.status,
            contentType: PRINTED_CONTENT_TYPES[0],
            cacheControl: "no-store",
            flags: 1,
            routeIndex: existingIdemp ? Number(existingIdemp.route_index) : 65535,
            budgetRemaining: admission.code === "BUDGET_STORE_FULL" ? 0 : candidateRemaining,
            ...(admission.retryAfterSec !== undefined ? { retryAfter: String(admission.retryAfterSec) } : {}),
            idempotencyStatus: admission.code === PROTOCOL.ERRORS.IDEMPOTENCY_KEY_CONFLICT ? ("conflict" as const) : ("none" as const),
            bodyBytes: encoder.encode(admission.errorBodyJson),
          };
        case "replay": {
          const hit = existingIdemp!;
          return {
            status: admission.status,
            contentType: hit.content_type,
            cacheControl: hit.cache_control,
            flags: Number(hit.flags),
            routeIndex: Number(hit.route_index),
            budgetRemaining: candidateRemaining,
            idempotencyStatus: "replayed" as const,
            bodyBytes: new Uint8Array(hit.body),
          };
        }
        case "admit":
          currentRemaining = admission.currentRemaining;
          resetAt = admission.resetAtMs;
          break;
        default:
          return assertExhaustive(admission, "ServicePlanDecision");
      }

      // Single-use v2 approval nonce check (only consumed on successful live execution, never burned on guard/cap denial)
      let approvalVerified = req.approvalVerified;
      if (!req.dryRun && approvalVerified && req.approvalNonce) {
        if (!this.isNonceUnusedSync(req.approvalNonce, now)) {
          approvalVerified = false;
        }
      }

      // 3. Synchronous Blood WASM step loop (Phase A Sync SQLite inside transactionSync; Phase B Async External I/O exits transactionSync!)
      let step = 0;
      let effectResults: string[] = [];
      let didMutateSqlite = false;
      const failStep = (reply: ServiceDoReply): ServiceDoReply => {
        if (didMutateSqlite) {
          throw new RollbackReplyError(reply);
        }
        return reply;
      };

      while (step <= MAX_CAP_TRAMPOLINE_STEPS) {
        const frame = buildExecFrame(req, currentRemaining, approvalVerified, step, effectResults);
        const res = kernel.execOnce(frame);
        if (res.ctCode !== 250) {
          const committed = this.commitFinalOutcomeSync({
            req,
            res,
            currentRemaining,
            resetAt,
            now,
            useIdempotency,
            scopeKey,
            idempTtlMs,
            consumeApprovalNonce: approvalVerified,
            rollbackOnDeny: didMutateSqlite,
          });
          if (didMutateSqlite && committed.status >= 400) {
            throw new RollbackReplyError(committed);
          }
          return committed;
        }

        if (step >= MAX_CAP_TRAMPOLINE_STEPS) {
          return failStep({
            status: PROTOCOL.INTERNAL_ERROR,
            contentType: PRINTED_CONTENT_TYPES[0],
            cacheControl: "no-store",
            flags: 0,
            routeIndex: res.routeIndex,
            budgetRemaining: currentRemaining,
            idempotencyStatus: "none" as const,
            bodyBytes: encoder.encode(JSON.stringify({ error: "Capability trampoline maxSteps exceeded", code: PROTOCOL.ERRORS.CAP_MAX_STEPS })),
          });
        }

        const validated = this.parseAndValidateEffects(res.bodyBytes, req, approvalVerified);
        if (!validated.ok) {
          return failStep({
            status: validated.status,
            contentType: PRINTED_CONTENT_TYPES[0],
            cacheControl: "no-store",
            flags: 0,
            routeIndex: res.routeIndex,
            budgetRemaining: currentRemaining,
            idempotencyStatus: "none" as const,
            bodyBytes: validated.bodyBytes,
          });
        }

        const phase = this.planSqlPhase(res.bodyBytes, step, req, validated.effects, validated.requiresAsync, req.resolvedShard);
        switch (phase.kind) {
          case "deny":
            return failStep({
              status: phase.status,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: 0,
              routeIndex: res.routeIndex,
              budgetRemaining: currentRemaining,
              idempotencyStatus: "none" as const,
              bodyBytes: encoder.encode(phase.errorBodyJson),
            });
          case "async_io": {
            // Atomically reserve route budget cost inside transactionSync before releasing for async I/O
            // so concurrent async requests from the same principal cannot bypass per-principal rate limits.
            const reserveCost = req.dryRun ? 0 : Math.max(0, req.routeCost ?? 1);
            if (reserveCost > 0) {
              if (currentRemaining < reserveCost) {
                const retrySec = String(Math.max(1, Math.ceil((resetAt - now) / 1000)));
                return failStep({
                  status: PROTOCOL.RATE_LIMITED,
                  contentType: PRINTED_CONTENT_TYPES[0],
                  cacheControl: "no-store",
                  flags: 1,
                  routeIndex: res.routeIndex,
                  budgetRemaining: currentRemaining,
                  retryAfter: retrySec,
                  idempotencyStatus: "none" as const,
                  bodyBytes: encoder.encode(
                    JSON.stringify({
                      error: "Agent rate budget exhausted",
                      code: PROTOCOL.ERRORS.AGENT_BUDGET_EXHAUSTED,
                      remaining_budget: currentRemaining,
                    })
                  ),
                });
              }
              this.sql.exec(
                "INSERT OR REPLACE INTO drippy_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
                req.principal,
                currentRemaining - reserveCost,
                resetAt,
                now
              );
            }
            return {
              kind: "async_effects",
              step,
              effects: validated.effects,
              currentRemaining,
              resetAt,
              useIdempotency,
              scopeKey,
              approvalVerified,
              reservedBudget: reserveCost,
            };
          }
          case "sync_sqlite": {
            const hasWriteOp = !req.dryRun && phase.statements.some((st) => st.op !== "select" && st.op !== "get" && st.op !== "sql_query");
            const syncExec = this.executePlannedSqliteSync(phase.statements, req.resolvedShard);
            if (!syncExec.ok) {
              if (hasWriteOp) didMutateSqlite = true;
              return failStep({
                status: syncExec.status,
                contentType: PRINTED_CONTENT_TYPES[0],
                cacheControl: "no-store",
                flags: 0,
                routeIndex: res.routeIndex,
                budgetRemaining: currentRemaining,
                idempotencyStatus: "none" as const,
                bodyBytes: syncExec.bodyBytes,
              });
            }
            if (hasWriteOp) didMutateSqlite = true;
            effectResults = syncExec.results;
            step += 1;
            break;
          }
          default:
            return assertExhaustive(phase, "SqlPlanPhase");
        }
      }

      return failStep({
        status: PROTOCOL.INTERNAL_ERROR,
        contentType: PRINTED_CONTENT_TYPES[0],
        cacheControl: "no-store",
        flags: 0,
        routeIndex: 65535,
        budgetRemaining: currentRemaining,
        idempotencyStatus: "none" as const,
        bodyBytes: encoder.encode(JSON.stringify({ error: "Capability trampoline maxSteps exceeded", code: PROTOCOL.ERRORS.CAP_MAX_STEPS })),
      });
    });
    } catch (err) {
      if (err instanceof RollbackReplyError) {
        return err.reply;
      }
      throw err;
    }

    if (!("kind" in initialOutcome)) {
      return initialOutcome;
    }

    // Async binding continuation (parallel across distinct lockKeys; serialized per idempotency/nonce key)
    let step = initialOutcome.step;
    let pendingKind: "async_io" | "sync_sqlite" = "async_io";
    let pendingEffects = initialOutcome.effects;
    let pendingSyncStatements: Extract<SqlPlanPhase, { kind: "sync_sqlite" }>["statements"] = [];
    const { currentRemaining, resetAt, useIdempotency, scopeKey, approvalVerified, reservedBudget } = initialOutcome;
    const kernel = getKernel();
    let budgetSettled = false;
    const refundReservedBudget = () => {
      if (budgetSettled || reservedBudget <= 0) return;
      budgetSettled = true;
      const refundNow = Date.now();
      this.ctx.storage.transactionSync(() => {
        const bRows = this.sql
          .exec("SELECT remaining, reset_at FROM drippy_budgets WHERE principal = ?", req.principal)
          .toArray() as Array<{ remaining: number; reset_at: number }>;
        const fresh = bRows[0];
        if (fresh && refundNow < Number(fresh.reset_at)) {
          const restored = Math.min(req.maxBudget, Number(fresh.remaining) + reservedBudget);
          this.sql.exec(
            "INSERT OR REPLACE INTO drippy_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
            req.principal,
            restored,
            Number(fresh.reset_at),
            refundNow
          );
        }
      });
    };

    try {
    while (step < MAX_CAP_TRAMPOLINE_STEPS) {
      const stepExec =
        pendingKind === "sync_sqlite"
          ? this.executePlannedSqliteSync(pendingSyncStatements, req.resolvedShard)
          : await this.executeAsyncEffectBatch(pendingEffects, req, currentRemaining);
      if (!stepExec.ok) {
        refundReservedBudget();
        return {
          status: stepExec.status,
          contentType: PRINTED_CONTENT_TYPES[0],
          cacheControl: "no-store",
          flags: 0,
          routeIndex: 65535,
          budgetRemaining: currentRemaining,
          idempotencyStatus: "none" as const,
          bodyBytes: stepExec.bodyBytes,
        };
      }

      step += 1;
      const nextFrame = buildExecFrame(req, currentRemaining, approvalVerified, step, stepExec.results);
      const res = kernel.execOnce(nextFrame);
      if (res.ctCode !== 250) {
        budgetSettled = true;
        const commitNow = Date.now();
        return this.ctx.storage.transactionSync(() =>
          this.commitFinalOutcomeSync({
            req,
            res,
            currentRemaining,
            resetAt,
            now: commitNow,
            useIdempotency,
            scopeKey,
            idempTtlMs,
            consumeApprovalNonce: approvalVerified,
            refreshBudgetFromSql: true,
            reservedBudget,
            maxIdempRows,
          })
        );
      }

      if (step >= MAX_CAP_TRAMPOLINE_STEPS) break;
      const nextValidated = this.parseAndValidateEffects(res.bodyBytes, req, approvalVerified);
      if (!nextValidated.ok) {
        return {
          status: nextValidated.status,
          contentType: PRINTED_CONTENT_TYPES[0],
          cacheControl: "no-store",
          flags: 0,
          routeIndex: res.routeIndex,
          budgetRemaining: currentRemaining,
          idempotencyStatus: "none" as const,
          bodyBytes: nextValidated.bodyBytes,
        };
      }
      const nextPhase = this.planSqlPhase(
        res.bodyBytes,
        step,
        req,
        nextValidated.effects,
        nextValidated.requiresAsync,
        req.resolvedShard
      );
      switch (nextPhase.kind) {
        case "deny":
          return {
            status: nextPhase.status,
            contentType: PRINTED_CONTENT_TYPES[0],
            cacheControl: "no-store",
            flags: 0,
            routeIndex: res.routeIndex,
            budgetRemaining: currentRemaining,
            idempotencyStatus: "none" as const,
            bodyBytes: encoder.encode(nextPhase.errorBodyJson),
          };
        case "sync_sqlite":
          pendingKind = "sync_sqlite";
          pendingSyncStatements = nextPhase.statements;
          break;
        case "async_io":
          pendingKind = "async_io";
          pendingEffects = nextValidated.effects;
          break;
        default:
          return assertExhaustive(nextPhase, "SqlPlanPhase");
      }
    }

    return {
      status: 500,
      contentType: PRINTED_CONTENT_TYPES[0],
      cacheControl: "no-store",
      flags: 0,
      routeIndex: 65535,
      budgetRemaining: currentRemaining,
      idempotencyStatus: "none" as const,
      bodyBytes: encoder.encode(JSON.stringify({ error: "Capability trampoline maxSteps exceeded", code: "CAP_MAX_STEPS" })),
    };
    } finally {
      refundReservedBudget();
    }
    } finally {
      if (lockKey !== null && myKeyLock !== null && this.keyedLocks.get(lockKey) === myKeyLock) {
        this.keyedLocks.delete(lockKey);
      }
      releaseKeyLock();
    }
  }
}

export async function handlePrintedServiceRequest(
  request: Request,
  env: PrintedServiceEnv,
  cfg: PrintedServiceConfig,
  opts?: { trustedRpcPrincipal?: AuthPrincipal }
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
    const ticketResp = await handleRealtimeTicketRoute(request, env, pathname);
    if (ticketResp !== null) {
      const th = new Headers(ticketResp.headers);
      applyMiddlewareHeaders(th, mwOpts);
      return new Response(ticketResp.body, { status: ticketResp.status, headers: th });
    }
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
        const h = new Headers({
          ...SEC_HEADERS,
          "X-Frame-Options": "DENY",
          "Content-Security-Policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
          "Content-Type": "text/html; charset=utf-8",
        });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(isHead ? null : renderDocsPageBytes(kernel, cfg), { status: 200, headers: h });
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

      const methodCode = method === "HEAD" ? 0 : methodToCode(method);
      const meta = kernel.routeMeta(methodCode, pathB);
      const isMcp = method === "POST" && pathname === "/mcp";

      const upperMethod = method.toUpperCase();
      let matchedRouteAuth: (typeof compiledRegexes.routeAuthEntries)[number] | null = null;
      if (meta.routeIdx >= 0 && compiledRegexes.routeAuthByIndex.size > 0) {
        matchedRouteAuth = compiledRegexes.routeAuthByIndex.get(meta.routeIdx) ?? null;
      } else {
        for (const ra of compiledRegexes.routeAuthEntries) {
          if (
            (ra.method === upperMethod || ra.method === "*" || (upperMethod === "HEAD" && ra.method === "GET")) &&
            ra.re.test(pathname)
          ) {
            matchedRouteAuth = ra;
            break;
          }
        }
      }

      const buildServiceResponse = async (res: ServiceDoReply, principal: string): Promise<Response> => {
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
          "X-Drippy-Principal": principal,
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
      let hmacSecretName: string | null =
        meta.hmacSecretIdx >= 0
          ? (cfg.hmacSecrets[meta.hmacSecretIdx] ?? null)
          : (matchedRouteAuth?.hmacSecret ?? null);
      let effectiveRouteIdx = meta.routeIdx;
      let mcpResolvedShard: string | null = null;
      let effectiveDryRun = dryRun;
      if (isMcp) {
        routeIsIdempotent = false;
        routeTier = 0;
        hmacSecretName = null;
        effectiveRouteIdx = -1;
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
                if (typeof tm.routeIndex === "number") {
                  effectiveRouteIdx = tm.routeIndex;
                  matchedRouteAuth = compiledRegexes.routeAuthByIndex.get(effectiveRouteIdx) ?? null;
                }
                if (tm.shardParam && rpc.params?.arguments && typeof rpc.params.arguments[tm.shardParam] === "string") {
                  const candidateShard = rpc.params.arguments[tm.shardParam].trim();
                  if (candidateShard) mcpResolvedShard = candidateShard;
                }
              }
            }
          }
        } catch {
          // Malformed JSON falls through to Blood MCP parser (-32700)
        }
      }

      // PERF-01: Edge-isolate stateless fast path for public stateless routes (e.g. GET /health)
      const isStatelessPublic =
        !isMcp &&
        !hmacSecretName &&
        ((matchedRouteAuth?.stateless === true && matchedRouteAuth.auth === "public") ||
          (!matchedRouteAuth && pathname === "/health" && (method === "GET" || method === "HEAD")));
      if (isStatelessPublic) {
        const publicPrincipal = "public";
        const publicBudget = 1_000_000;
        const fastReq: ServiceDoRequest = {
          method,
          methodCode,
          pathname,
          principal: publicPrincipal,
          scope: 0,
          maxBudget: publicBudget,
          dryRun: effectiveDryRun,
          approvalVerified: false,
          webhookVerified: false,
          idempotencyKey: "",
          routeIsIdempotent: false,
          routeTier,
          routeRequiresHmac: false,
          canonicalRequestHash: "",
          allowedCaps: 0,
          isLocalDev: isLocalDevAllowed(request, env),
          resolvedShard: null,
          windowMs: DEFAULT_BUDGET_WINDOW_MS,
          idempTtlMs: DEFAULT_IDEMPOTENCY_TTL_MS,
          maxIdempRows: MAX_STORED_IDEMPOTENCY_ROWS,
          maxBudgetPrincipals: MAX_STORED_BUDGET_PRINCIPALS,
          pathBytes: pathB,
          queryBytes: queryB,
          headersBytes: headersB,
          cookiesBytes: cookiesB,
          principalBytes: encoder.encode(publicPrincipal),
          bodyBytes,
        };
        const fastRes = kernel.execOnce(buildExecFrame(fastReq, publicBudget, false, 0, []));
        if (fastRes.ctCode !== 250 && fastRes.status < 500) {
          return buildServiceResponse(
            {
              status: fastRes.status,
              contentType: fastRes.contentType,
              cacheControl: fastRes.cacheControl,
              flags: fastRes.flags,
              routeIndex: fastRes.routeIndex,
              budgetRemaining: publicBudget,
              idempotencyStatus: "none",
              bodyBytes: fastRes.bodyBytes,
            },
            publicPrincipal
          );
        }
      }

      let webhookVerified = false;
      const routeRequiresHmac = Boolean(hmacSecretName) || matchedRouteAuth?.auth === "hmac";
      if (routeRequiresHmac) {
        const resolvedSecret = hmacSecretName ? await resolveSecret(env, hmacSecretName) : "";
        const secret = resolvedSecret || (isLocalDevAllowed(request, env) ? DEV_WEBHOOK_SECRET : "");
        const customHmacHeader = matchedRouteAuth?.hmacHeader?.trim() || null;
        const sigHeader =
          (customHmacHeader ? request.headers.get(customHmacHeader) : null) ||
          request.headers.get("X-Webhook-Signature") ||
          request.headers.get("X-Drippy-Signature");
        webhookVerified = await verifyWebhookHmac(bodyBytes, sigHeader, secret);
        if (!webhookVerified) {
          const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          applyMiddlewareHeaders(h, mwOpts);
          return new Response(
            JSON.stringify({
              error: "Invalid or missing webhook HMAC-SHA256 signature",
              code: "INVALID_WEBHOOK_SIGNATURE",
              header: customHmacHeader || "X-Webhook-Signature",
              expected_format: "v1=<hmac_sha256_hex>",
              secret_binding: hmacSecretName ?? "",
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

      const [rawAuth, approvalHashBuf, canonicalHashBuf] = await Promise.all([
        opts?.trustedRpcPrincipal ? Promise.resolve(opts.trustedRpcPrincipal) : authenticateRequest(request, env),
        request.headers.has("X-Approval-Token")
          ? crypto.subtle.digest("SHA-256", bodyBytes)
          : Promise.resolve(null),
        canonicalPrefix
          ? crypto.subtle.digest("SHA-256", canonicalPrefix)
          : Promise.resolve(null),
      ]);

      // SEC-02: Real HMAC-only webhooks synthesize an authenticated standard principal keyed by bounded route identity
      // (unless route explicitly requires dual-factor Bearer auth via auth="required")
      const auth: AuthPrincipal =
        webhookVerified && !rawAuth.authenticated && matchedRouteAuth?.auth !== "required"
          ? {
              principal: `webhook:${hmacSecretName ?? `route_${effectiveRouteIdx}`}`,
              scope: "standard",
              maxBudget: 10000,
              shards: ["*"],
              authenticated: true,
            }
          : rawAuth;

      // SEC-01: Explicit auth="required" (route or service-level /mcp) fails closed with 401 before hitting WASM
      if ((matchedRouteAuth?.auth === "required" || (isMcp && cfg.serviceAuth === "required")) && !auth.authenticated) {
        const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(
          JSON.stringify({
            error: "Authentication required",
            code: PROTOCOL.ERRORS.UNAUTHENTICATED,
          }),
          { status: PROTOCOL.UNAUTHORIZED, headers: h }
        );
      }

      let approvalPayloadHash = "";
      if (approvalHashBuf) {
        const b = new Uint8Array(approvalHashBuf);
        for (let i = 0; i < b.length; i++) approvalPayloadHash += b[i]!.toString(16).padStart(2, "0");
      }
      let canonicalRequestHash = "";
      if (canonicalHashBuf) {
        const b = new Uint8Array(canonicalHashBuf);
        for (let i = 0; i < b.length; i++) canonicalRequestHash += b[i]!.toString(16).padStart(2, "0");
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

      let resolvedShard: string | null = mcpResolvedShard;
      if (resolvedShard === null) {
        for (const sr of compiledRegexes.shardEntries) {
          if (sr.method === method || (method === "HEAD" && sr.method === "GET")) {
            const m = sr.re.exec(pathname);
            if (m && m[1]) {
              resolvedShard = m[1];
              break;
            }
          }
        }
      }
      if (resolvedShard !== null) {
        const deniedSh = authorizeShardAccess(auth, resolvedShard);
        if (deniedSh) {
          const dh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          applyMiddlewareHeaders(dh, mwOpts);
          return new Response(JSON.stringify({ error: deniedSh.error, code: deniedSh.code }), {
            status: deniedSh.status,
            headers: dh,
          });
        }
      }

      const routeAllowedCaps =
        effectiveRouteIdx >= 0 && Array.isArray(cfg.routeCaps) && effectiveRouteIdx < cfg.routeCaps.length
          ? (cfg.routeCaps[effectiveRouteIdx] ?? 0xffff)
          : 0xffff;
      const doReq: ServiceDoRequest = {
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
        routeCost:
          effectiveRouteIdx >= 0 && Array.isArray(cfg.routeCosts) && effectiveRouteIdx < cfg.routeCosts.length
            ? cfg.routeCosts[effectiveRouteIdx]
            : matchedRouteAuth?.cost,
        routeRequiresHmac,
        canonicalRequestHash,
        allowedCaps: routeAllowedCaps,
        isLocalDev: isLocalDevAllowed(request, env),
        resolvedShard,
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
      };

      // PERF-01: Pure zero-effect dry_run=true edge-isolate fast path ONLY for mutating/approval routes
      // (where Blood WASM guarantees handler_invoked=false; budgeted read_only routes always hit DrippyServiceDO)
      if (effectiveDryRun && !isMcp && routeTier > 0) {
        const dryRes = kernel.execOnce(buildExecFrame(doReq, auth.maxBudget, approvalVerified, 0, []));
        if (dryRes.ctCode !== 250 && dryRes.status < 500) {
          return buildServiceResponse(
            {
              status: dryRes.status,
              contentType: dryRes.contentType,
              cacheControl: dryRes.cacheControl,
              flags: dryRes.flags,
              routeIndex: dryRes.routeIndex,
              budgetRemaining: Math.max(0, auth.maxBudget - dryRes.budgetSpent),
              ...(dryRes.status === PROTOCOL.RATE_LIMITED ? { retryAfter: "60" } : {}),
              idempotencyStatus: "none",
              bodyBytes: dryRes.bodyBytes,
            },
            auth.principal
          );
        }
      }

      const doName = resolvedShard ? `shard:${resolvedShard}` : "global";
      const stub = env.SERVICE_DO.get(env.SERVICE_DO.idFromName(doName));
      const res = await stub.execute(doReq);

      return buildServiceResponse(res, auth.principal);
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
