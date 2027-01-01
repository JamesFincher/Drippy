/**
 * Unified single-writer SQLite Durable Object & edge request dispatcher for printed
 * BloodWorker BloodSpec services. Single source of truth copied into `.bw/<svc>/runtime/`.
 */
import { DurableObject } from "cloudflare:workers";
import {
  authenticateRequest,
  authorizeShardAccess,
  DEV_WEBHOOK_SECRET,
  handleRealtimeTicketRoute,
  handleSessionAuthRoute,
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
  lookupCapOpcode,
  type ServicePlanDecision,
  type SqlPlanPhase,
} from "./blood-abi.generated";
import {
  applyMiddlewareHeaders,
  hasUnsafePath,
  isDryRunMonotonic,
  isSimulateRequest,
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
  type OutboxPolicyInput,
  type OutboxPolicyOutput,
} from "./wasm-bridge-core";

export interface PrintedServiceEnv extends AuthEnv {
  SERVICE_DO: DurableObjectNamespace<BwServiceDO>;
  BLOODWORKER_MAX_IDEMPOTENCY_KEYS?: string | undefined;
  BLOODWORKER_MAX_BUDGET_PRINCIPALS?: string | undefined;
  BLOODWORKER_MAX_BODY_BYTES?: string | undefined;
  BLOODWORKER_EDGE_READ_FAST_PATH?: string | undefined;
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
  scope: "global" | "shard" | "do";
  owner?: "tenant" | "global" | "service" | undefined;
  shardKey: string | null;
  columns: PrintedTableColumn[];
  unique?: string[][] | undefined;
}

export interface TrustedRpcContext {
  traceId?: string | undefined;
  operationId?: string | undefined;
  spanId?: string | undefined;
  parentSpanId?: string | undefined;
  hopCount?: number | undefined;
  maxHops?: number | undefined;
  expMs?: number | undefined;
  mode?: "execute" | "preview" | "simulate" | undefined;
  tenantId?: string | undefined;
  callerService?: string | undefined;
  scopes?: string[] | undefined;
}

export interface ServiceJournalSnapshot {
  effectJournal: Array<Record<string, unknown>>;
  outbox: Array<Record<string, unknown>>;
  idempotencyCount: number;
  budgets: Array<Record<string, unknown>>;
  workflowInstances?: Array<Record<string, unknown>> | undefined;
  workflowAttempts?: Array<Record<string, unknown>> | undefined;
  workflowReviews?: Array<Record<string, unknown>> | undefined;
  tables?: Record<string, Array<Record<string, unknown>>> | undefined;
}

export const FLAG_CONTRACT_ROLLBACK = 32;

export interface PrintedBindingSpec {
  kind: string;
  name: string;
  resourceName?: string | null | undefined;
}

export interface PrintedServiceDepSpec {
  service: string;
  binding: string;
}

export interface PrintedRouteAuthSpec {
  routeIndex?: number | undefined;
  method: string;
  regex: string;
  auth: "public" | "required" | "hmac" | "optional";
  cost: number;
  stateless: boolean;
  hmacSecret?: string | null | undefined;
  hmacHeader?: string | null | undefined;
  ungroundedOk?: boolean | undefined;
}

export interface PrintedApprovedRpcEdgeSpec {
  readonly binding: string;
  readonly service?: string | undefined;
  readonly targetService: string;
  readonly method: string;
  readonly pathPattern: string;
  readonly regex?: string | undefined;
  readonly cost?: number | undefined;
  readonly scopes?: readonly string[] | undefined;
  readonly maxHops?: number | undefined;
  readonly deadlineMs?: number | undefined;
}

export interface PrintedWorkflowTransitionSpec {
  readonly id: string;
  readonly from: string;
  readonly call: string;
  readonly targetService: string;
  readonly targetRouteId: string;
  readonly binding?: string | undefined;
  readonly method?: string | undefined;
  readonly pathPattern?: string | undefined;
  readonly kind: "mutating" | "lookup";
  readonly outcomes: Readonly<Record<string, string>>;
}

export interface PrintedWorkflowSpec {
  readonly id: string;
  readonly service: string;
  readonly initial: string;
  readonly keyFields: readonly string[];
  readonly terminal: readonly string[];
  readonly recovery: string;
  readonly maxMutatingAttempts: number;
  readonly maxLookupAttempts: number;
  readonly transitions: ReadonlyArray<PrintedWorkflowTransitionSpec>;
}

export interface PrintedServiceConfig {
  serviceName: string;
  serviceVersion: string;
  profile?: "standard" | "verified" | "legacy" | undefined;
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
  approvedRpcEdges?: ReadonlyArray<PrintedApprovedRpcEdgeSpec> | undefined;
  workflows?: ReadonlyArray<PrintedWorkflowSpec> | undefined;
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
  simulate?: boolean | undefined;
  approvalVerified: boolean;
  approvalNonce?: string | undefined;
  approvalExpMs?: number | undefined;
  webhookVerified: boolean;
  idempotencyKey: string;
  routeIsIdempotent: boolean;
  routeIndex?: number | undefined;
  routeTier: number;
  routeCost?: number | undefined;
  routeRequiresHmac: boolean;
  canonicalRequestHash: string;
  allowedCaps: number;
  isLocalDev: boolean;
  resolvedShard: string | null;
  traceId?: string | undefined;
  operationId?: string | undefined;
  executionMode?: "execute" | "preview" | "simulate" | undefined;
  rpcContext?: TrustedRpcContext | undefined;
  rpcTraceId?: string | undefined;
  rpcOperationId?: string | undefined;
  rpcSpanId?: string | undefined;
  rpcHopCount?: number | undefined;
  rpcMaxHops?: number | undefined;
  rpcExpMs?: number | undefined;
  rpcMode?: "execute" | "preview" | "simulate" | undefined;
  rpcTenantId?: string | undefined;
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
  isBinaryBody?: boolean | undefined;
  authenticated?: boolean | undefined;
  authShards?: string[] | undefined;
  orgId?: string | undefined;
  orgRole?: string | undefined;
  authSource?: AuthPrincipal["authSource"];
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
  isBinaryEnvelope?: boolean | undefined;
  traceId?: string | undefined;
  operationId?: string | undefined;
  executionMode?: "execute" | "preview" | "simulate" | undefined;
  bodyBytes: Uint8Array;
}

const DEFAULT_BUDGET_WINDOW_MS = 60_000;
const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_STORED_BUDGET_PRINCIPALS = 4096;
const MAX_STORED_IDEMPOTENCY_ROWS = 4096;
const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const MAX_EDGE_READ_BUDGET_PRINCIPALS = 4096;
const IDEMP_KEY_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const STATE_NS_RE = /^[a-zA-Z0-9_:-]{1,64}$/;
const STATE_KEY_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;

/** Per-isolate bounded sliding-window budget map for edge read-only fast path. */
const edgeReadBudgets = new Map<string, { remaining: number; resetAt: number }>();

class EdgeNeedsDoFallbackError extends Error {
  constructor() {
    super("edge_needs_do_fallback");
  }
}

const EDGE_FALLBACK_SQL = {
  exec(): never {
    throw new EdgeNeedsDoFallbackError();
  },
  get databaseSize(): number {
    throw new EdgeNeedsDoFallbackError();
  },
  Cursor: undefined,
  Statement: undefined,
} as unknown as SqlStorage;

interface StateDoStubLike {
  kvGet(key: string): Promise<{ status: number; body: Record<string, unknown> }>;
  kvSet(
    key: string,
    opts: {
      value: string | number | boolean | null | object;
      ex_ms?: number | undefined;
      nx?: boolean | undefined;
      xx?: boolean | undefined;
      dry_run?: boolean | undefined;
    }
  ): Promise<{ status: number; body: Record<string, unknown> }>;
  lockAcquire(lockKey: string, owner: string, ttlMs: number, dryRun?: boolean): Promise<{ status: number; body: Record<string, unknown> }>;
  lockRenew(lockKey: string, owner: string, fencingToken: number, ttlMs: number): Promise<{ status: number; body: Record<string, unknown> }>;
  lockRelease(lockKey: string, owner: string, fencingToken: number): Promise<{ status: number; body: Record<string, unknown> }>;
  rateLimitCheck(bucket: string, limit: number, windowMs: number): Promise<{ status: number; body: Record<string, unknown>; retryAfter?: string | undefined }>;
}

interface StateDoNamespaceLike {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): StateDoStubLike;
}

/** Read-only capability mask for `?simulate=true`: DB/State/KV/R2/Vector/RPC/Workflow/Images read ONLY (zero write/send/delete/AI/Analytics bits). */
export const SIMULATE_RO_CAP_MASK = 0x55145;

const TRANSPORT_HEADERS = new Set([
  "x-request-id",
  "x-approval-token",
  "idempotency-key",
  "x-commit-token",
  "x-bloodworker-dry-run",
  "x-bloodworker-simulate",
  "x-bloodworker-mode",
  "x-bloodworker-stage-ttl-ms",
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
const EMPTY_BYTES = new Uint8Array(0);
const EMPTY_SCHEMA_BYTES = encoder.encode('{"tables":[],"bindings":[],"serviceDeps":[]}');
const BINARY_ENVELOPE_CONTENT_TYPE = "application/x-bloodworker-binary-envelope";
const BASE64_STRICT_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ROOM_ID_RE = /^[a-zA-Z0-9_:-]{1,64}$/;

const STRIPPED_TRUSTED_HEADERS = new Set([
  "x-bloodworker-org-id",
  "x-bloodworker-org-role",
  "x-bloodworker-auth-source",
  "x-bloodworker-body-bytes",
  "x-bloodworker-scratch",
  "x-bloodworker-verified-tenant",
  "x-bloodworker-rpc-tenant-id",
  "x-bloodworker-rpc-caller-service",
  "x-bloodworker-rpc-scopes",
  "x-bloodworker-rpc-method",
  "x-bw22-fault",
  "x-bw22-retry-span",
]);

const SAFE_BINARY_RESPONSE_HEADERS = new Set([
  "content-disposition",
  "x-content-sha256",
  "etag",
  "cache-control",
]);

const RESERVED_BW_RESPONSE_HEADERS = new Set([
  "x-bloodworker-principal",
  "x-bloodworker-budget-remaining",
  "x-bloodworker-dry-run",
  "x-bloodworker-self-healing",
  "x-bloodworker-idempotency",
  "x-bloodworker-idempotency-replayed",
  "x-bloodworker-simulated",
  "x-bloodworker-engine",
  "x-bloodworker-service",
  "x-bloodworker-execution-mode",
  "x-bloodworker-trace-id",
  "x-bloodworker-operation-id",
]);

const SAFE_TRACE_IDENT_RE = /^[a-zA-Z0-9_.:/@-]{1,128}$/;

export function deriveTrustedTenantId(req: ServiceDoRequest): string {
  const fromRpc = req.rpcContext?.tenantId?.trim() || req.rpcTenantId?.trim();
  if (fromRpc) return fromRpc;
  if (req.resolvedShard && req.resolvedShard.trim()) return req.resolvedShard.trim();
  if (req.orgId && req.orgId.trim()) return req.orgId.trim();
  if (req.authShards && req.authShards.length === 1 && req.authShards[0]) {
    const only = req.authShards[0].trim();
    if (only && only !== "*") return only;
  }
  return "global";
}

function resolveExecutionMode(req: ServiceDoRequest): "execute" | "preview" | "simulate" {
  if (req.dryRun) return "preview";
  if (req.simulate) return "simulate";
  if (req.executionMode === "preview" || req.executionMode === "simulate") return req.executionMode;
  return "execute";
}

function resolveTraceId(req: ServiceDoRequest): string {
  const fromRpc = req.rpcContext?.traceId?.trim() || req.rpcTraceId?.trim();
  if (fromRpc && SAFE_TRACE_IDENT_RE.test(fromRpc)) return fromRpc;
  if (req.traceId && SAFE_TRACE_IDENT_RE.test(req.traceId)) return req.traceId;
  return `tr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function resolveOperationId(req: ServiceDoRequest): string {
  const fromRpc = req.rpcContext?.operationId?.trim() || req.rpcOperationId?.trim();
  if (fromRpc && SAFE_TRACE_IDENT_RE.test(fromRpc)) return fromRpc;
  if (req.operationId && SAFE_TRACE_IDENT_RE.test(req.operationId)) return req.operationId;
  return `op_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function buildTrustedRpcHeaders(
  req: ServiceDoRequest,
  traceId: string,
  operationId: string,
  executionMode: "execute" | "preview" | "simulate"
): Record<string, string> {
  const out: Record<string, string> = {
    "X-BloodWorker-Rpc-Trace-Id": req.rpcContext?.traceId || req.rpcTraceId || traceId,
    "X-BloodWorker-Rpc-Operation-Id": req.rpcContext?.operationId || req.rpcOperationId || operationId,
    "X-BloodWorker-Rpc-Mode": req.rpcContext?.mode || req.rpcMode || executionMode,
    "X-BloodWorker-Rpc-Tenant-Id": deriveTrustedTenantId(req),
    "X-BloodWorker-Rpc-Principal": req.principal,
    "X-BloodWorker-Rpc-Method": req.method,
    "X-BloodWorker-Rpc-Hop-Count": String(req.rpcContext?.hopCount ?? req.rpcHopCount ?? 0),
  };
  const spanId = req.rpcContext?.spanId || req.rpcSpanId;
  if (spanId) out["X-BloodWorker-Rpc-Span-Id"] = spanId;
  const maxHops = req.rpcContext?.maxHops ?? req.rpcMaxHops;
  if (typeof maxHops === "number" && Number.isSafeInteger(maxHops) && maxHops >= 0) {
    out["X-BloodWorker-Rpc-Max-Hops"] = String(maxHops);
  }
  const expMs = req.rpcContext?.expMs ?? req.rpcExpMs;
  if (typeof expMs === "number" && Number.isSafeInteger(expMs) && expMs > 0) {
    out["X-BloodWorker-Rpc-Exp-Ms"] = String(expMs);
  }
  if (req.rpcContext?.callerService) {
    out["X-BloodWorker-Rpc-Caller-Service"] = req.rpcContext.callerService;
  }
  if (req.rpcContext?.scopes && req.rpcContext.scopes.length > 0) {
    out["X-BloodWorker-Rpc-Scopes"] = req.rpcContext.scopes.join(",");
  }
  return out;
}

function parseOptionalNonNegSafeInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
}

function parseRpcModeHeader(raw: string | null): "execute" | "preview" | "simulate" | undefined {
  if (!raw) return undefined;
  const low = raw.trim().toLowerCase();
  if (low === "execute" || low === "preview" || low === "simulate") return low;
  return undefined;
}

function extractTrustedRpcContextFromRequest(
  request: Request,
  trustedRpcPrincipal: AuthPrincipal
): { rpcContext: TrustedRpcContext; trustedHeaderEntries: Array<[string, string]> } {
  const getSafe = (name: string): string | undefined => {
    const raw = request.headers.get(name)?.trim();
    return raw && SAFE_TRACE_IDENT_RE.test(raw) ? raw : undefined;
  };
  const traceId = getSafe("X-BloodWorker-Rpc-Trace-Id");
  const operationId = getSafe("X-BloodWorker-Rpc-Operation-Id");
  const spanId = getSafe("X-BloodWorker-Rpc-Span-Id");
  const parentSpanId = getSafe("X-BloodWorker-Rpc-Parent-Span-Id");
  const hopCount =
    parseOptionalNonNegSafeInt(request.headers.get("X-BloodWorker-Rpc-Hop-Count")) ??
    parseOptionalNonNegSafeInt(request.headers.get("X-BloodWorker-Rpc-Hop"));
  const maxHops = parseOptionalNonNegSafeInt(request.headers.get("X-BloodWorker-Rpc-Max-Hops"));
  const expMsRaw = parseOptionalNonNegSafeInt(request.headers.get("X-BloodWorker-Rpc-Exp-Ms"));
  const expMs = expMsRaw !== undefined && expMsRaw > 0 ? expMsRaw : undefined;
  const mode = parseRpcModeHeader(request.headers.get("X-BloodWorker-Rpc-Mode"));
  const headerTenant = getSafe("X-BloodWorker-Rpc-Tenant-Id");
  const fallbackShardTenant =
    trustedRpcPrincipal.shards &&
    trustedRpcPrincipal.shards.length === 1 &&
    trustedRpcPrincipal.shards[0] &&
    trustedRpcPrincipal.shards[0] !== "*"
      ? trustedRpcPrincipal.shards[0]
      : undefined;
  const tenantId = headerTenant ?? fallbackShardTenant;
  const callerService = getSafe("X-BloodWorker-Rpc-Caller-Service");
  const scopesRaw = request.headers.get("X-BloodWorker-Rpc-Scopes")?.trim();
  const scopes = scopesRaw
    ? scopesRaw
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && SAFE_TRACE_IDENT_RE.test(s))
    : undefined;

  const rpcContext: TrustedRpcContext = {
    ...(traceId !== undefined ? { traceId } : {}),
    ...(operationId !== undefined ? { operationId } : {}),
    ...(spanId !== undefined ? { spanId } : {}),
    ...(parentSpanId !== undefined ? { parentSpanId } : {}),
    ...(hopCount !== undefined ? { hopCount } : {}),
    ...(maxHops !== undefined ? { maxHops } : {}),
    ...(expMs !== undefined ? { expMs } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(tenantId !== undefined ? { tenantId } : {}),
    ...(callerService !== undefined ? { callerService } : {}),
    ...(scopes !== undefined && scopes.length > 0 ? { scopes } : {}),
  };

  const trustedHeaderEntries: Array<[string, string]> = [];
  if (traceId !== undefined) trustedHeaderEntries.push(["x-bloodworker-rpc-trace-id", traceId]);
  if (operationId !== undefined) trustedHeaderEntries.push(["x-bloodworker-rpc-operation-id", operationId]);
  if (spanId !== undefined) trustedHeaderEntries.push(["x-bloodworker-rpc-span-id", spanId]);
  if (parentSpanId !== undefined) trustedHeaderEntries.push(["x-bloodworker-rpc-parent-span-id", parentSpanId]);
  if (hopCount !== undefined) trustedHeaderEntries.push(["x-bloodworker-rpc-hop-count", String(hopCount)]);
  if (maxHops !== undefined) trustedHeaderEntries.push(["x-bloodworker-rpc-max-hops", String(maxHops)]);
  if (expMs !== undefined) trustedHeaderEntries.push(["x-bloodworker-rpc-exp-ms", String(expMs)]);
  if (mode !== undefined) trustedHeaderEntries.push(["x-bloodworker-rpc-mode", mode]);
  if (tenantId !== undefined) trustedHeaderEntries.push(["x-bloodworker-rpc-tenant-id", tenantId]);
  if (callerService !== undefined) trustedHeaderEntries.push(["x-bloodworker-rpc-caller-service", callerService]);
  if (scopes !== undefined && scopes.length > 0) trustedHeaderEntries.push(["x-bloodworker-rpc-scopes", scopes.join(",")]);
  const rpcMethod = getSafe("X-BloodWorker-Rpc-Method");
  if (rpcMethod !== undefined) trustedHeaderEntries.push(["x-bloodworker-rpc-method", rpcMethod.toUpperCase()]);
  return { rpcContext, trustedHeaderEntries };
}

function normalizeEdgeActionPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const qIdx = trimmed.indexOf("?");
  const noQuery = qIdx >= 0 ? trimmed.slice(0, qIdx) : trimmed;
  const withSlash = noQuery.startsWith("/") ? noQuery : `/${noQuery}`;
  return withSlash.length > 1 && withSlash.endsWith("/") ? withSlash.slice(0, -1) : withSlash;
}

const COMPILED_EDGE_REGEX_CACHE = new Map<string, RegExp | null>();
const MAX_COMPILED_EDGE_REGEX_CACHE_ENTRIES = 512;

function getCachedEdgeRegExp(pattern: string): RegExp | null {
  if (COMPILED_EDGE_REGEX_CACHE.has(pattern)) {
    return COMPILED_EDGE_REGEX_CACHE.get(pattern) ?? null;
  }
  let compiled: RegExp | null = null;
  try {
    compiled = new RegExp(pattern);
  } catch {
    compiled = null;
  }
  if (COMPILED_EDGE_REGEX_CACHE.size >= MAX_COMPILED_EDGE_REGEX_CACHE_ENTRIES) {
    const oldestKey = COMPILED_EDGE_REGEX_CACHE.keys().next().value;
    if (oldestKey !== undefined) {
      COMPILED_EDGE_REGEX_CACHE.delete(oldestKey);
    }
  }
  COMPILED_EDGE_REGEX_CACHE.set(pattern, compiled);
  return compiled;
}

function matchApprovedEdgePath(edge: PrintedApprovedRpcEdgeSpec, action: string): boolean {
  if (edge.regex) {
    const cachedRe = getCachedEdgeRegExp(edge.regex);
    if (cachedRe && cachedRe.test(action)) return true;
  }
  const normPat = normalizeEdgeActionPath(edge.pathPattern);
  const normAct = normalizeEdgeActionPath(action);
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

function resolveRpcEffectCost(
  eff: ParsedEffectItem,
  approvedRpcEdges?: ReadonlyArray<PrintedApprovedRpcEdgeSpec> | undefined
): number {
  const rawCost = Number(eff.payload.cost);
  if (Number.isSafeInteger(rawCost) && rawCost > 0) return rawCost;
  if (Array.isArray(approvedRpcEdges) && approvedRpcEdges.length > 0) {
    const action = typeof eff.payload.action === "string" && eff.payload.action.trim() ? eff.payload.action : "health";
    const matched = approvedRpcEdges.find((e) => e.binding === eff.binding && matchApprovedEdgePath(e, action));
    if (matched && typeof matched.cost === "number" && Number.isSafeInteger(matched.cost) && matched.cost > 0) {
      return matched.cost;
    }
  }
  return 1;
}

function settleRpcBudgetSpent(
  reservedSlice: number,
  actualBudgetSpent: number | undefined,
  maxBudget: number
): number {
  const safeReserved = Number.isFinite(reservedSlice) ? Math.max(0, Math.trunc(reservedSlice)) : 0;
  const safeActual =
    actualBudgetSpent !== undefined && Number.isFinite(actualBudgetSpent)
      ? Math.max(0, Math.trunc(actualBudgetSpent))
      : safeReserved;
  const settled = Math.max(safeReserved, safeActual);
  const cap = Number.isFinite(maxBudget) ? Math.max(0, Math.trunc(maxBudget)) : settled;
  return Math.min(cap, settled);
}

export interface FanoutBudgetReservation {
  readonly index: number;
  readonly allowed: boolean;
  readonly reservedSlice: number;
  readonly requiredCost: number;
  readonly remainingAfter: number;
}

export function reserveFanoutRpcBudgets(
  effects: readonly ParsedEffectItem[],
  availableBudget: number,
  approvedRpcEdges?: ReadonlyArray<PrintedApprovedRpcEdgeSpec> | undefined
): {
  readonly isMultiRpc: boolean;
  readonly allowPartial: boolean;
  readonly reservations: Map<number, FanoutBudgetReservation>;
  readonly totalReserved: number;
  readonly remainingAfterBatch: number;
} {
  const rpcIndices: number[] = [];
  for (let i = 0; i < effects.length; i++) {
    if (effects[i]?.domain === 9) {
      rpcIndices.push(i);
    }
  }
  const isMultiRpc = effects.length > 1 && rpcIndices.length > 1;
  const allowPartial = rpcIndices.some((idx) => {
    const p = effects[idx]?.payload;
    return p?.allow_partial_fanout === true || p?.allow_partial === true;
  });
  let remainingForBatch = Math.max(0, Math.trunc(availableBudget));
  let totalReserved = 0;
  const reservations = new Map<number, FanoutBudgetReservation>();
  if (effects.length > 1 && rpcIndices.length >= 1) {
    for (const idx of rpcIndices) {
      const eff = effects[idx]!;
      const requiredCost = resolveRpcEffectCost(eff, approvedRpcEdges);
      if (requiredCost <= remainingForBatch) {
        remainingForBatch -= requiredCost;
        totalReserved += requiredCost;
        reservations.set(idx, {
          index: idx,
          allowed: true,
          reservedSlice: requiredCost,
          requiredCost,
          remainingAfter: remainingForBatch,
        });
      } else {
        reservations.set(idx, {
          index: idx,
          allowed: false,
          reservedSlice: 0,
          requiredCost,
          remainingAfter: remainingForBatch,
        });
      }
    }
  }
  return {
    isMultiRpc,
    allowPartial,
    reservations,
    totalReserved,
    remainingAfterBatch: remainingForBatch,
  };
}

function makeFanoutBudgetDeniedJson(requiredCost: number, remainingAfter: number): string {
  return JSON.stringify({
    ok: false,
    status: PROTOCOL.RATE_LIMITED,
    code: PROTOCOL.ERRORS.AGENT_BUDGET_EXHAUSTED,
    error: "Fan-out RPC budget exhausted",
    remaining_budget: remainingAfter,
    required_cost: requiredCost,
  });
}

function parseRpcEffectSucceeded(resultJson: string): boolean {
  try {
    const parsed = JSON.parse(resultJson) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const okField = (parsed as Record<string, unknown>).ok;
      if (okField === false) return false;
    }
  } catch {
    // non-JSON result treated as succeeded
  }
  return true;
}

export function isBinaryContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const semi = contentType.indexOf(";");
  const ct = (semi >= 0 ? contentType.slice(0, semi) : contentType).trim().toLowerCase();
  if (!ct) return false;
  if (
    ct.startsWith("text/") ||
    ct === "application/json" ||
    (ct.startsWith("application/") && (ct.endsWith("+json") || ct.endsWith("+xml"))) ||
    ct === "application/x-ndjson" ||
    ct === "application/ndjson" ||
    ct === "application/x-www-form-urlencoded" ||
    ct === "application/xml" ||
    ct === "application/javascript" ||
    ct === "application/graphql"
  ) {
    return false;
  }
  return true;
}

function isCompressibleContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const semi = contentType.indexOf(";");
  const ct = (semi >= 0 ? contentType.slice(0, semi) : contentType).trim().toLowerCase();
  if (!ct || ct === "text/event-stream" || isBinaryContentType(ct)) return false;
  return (
    ct.startsWith("text/") ||
    ct === "application/json" ||
    ct === "application/javascript" ||
    ct === "application/xml" ||
    ct === "application/x-ndjson" ||
    ct === "application/ndjson" ||
    ct.endsWith("+json") ||
    ct.endsWith("+xml")
  );
}

function base64ToBytesLocal(b64: string): Uint8Array | null {
  const cleaned = b64.replace(/\s+/g, "");
  if (cleaned.length === 0) return new Uint8Array(0);
  if (cleaned.length % 4 !== 0 || !BASE64_STRICT_RE.test(cleaned)) return null;
  try {
    const bin = atob(cleaned);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      out[i] = bin.charCodeAt(i);
    }
    return out;
  } catch {
    return null;
  }
}

async function sha256BytesHexLocal(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
  const out = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < out.length; i++) {
    hex += out[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

function isSafeBinaryHeaderName(rawName: string): string | null {
  const low = rawName.trim().toLowerCase();
  if (!low || /[\r\n:]/.test(low)) return null;
  if (SAFE_BINARY_RESPONSE_HEADERS.has(low)) return low;
  if (low.startsWith("x-bloodworker-") && /^[a-z0-9-]+$/.test(low) && !RESERVED_BW_RESPONSE_HEADERS.has(low)) {
    return low;
  }
  return null;
}

function buildTrustedHeaderEntries(auth: AuthPrincipal, bodyByteLength: number): Array<[string, string]> {
  const orgId = typeof auth.orgId === "string" ? auth.orgId : "";
  const orgRole = typeof auth.orgRole === "string" ? auth.orgRole : "";
  const authSource =
    typeof auth.authSource === "string" && auth.authSource.length > 0
      ? auth.authSource
      : auth.authenticated
        ? "bearer"
        : "anonymous";
  return [
    ["x-bloodworker-org-id", orgId],
    ["x-bloodworker-org-role", orgRole],
    ["x-bloodworker-auth-source", authSource],
    ["x-bloodworker-body-bytes", String(bodyByteLength)],
  ];
}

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
      auth: "public" | "required" | "hmac" | "optional";
      cost: number;
      stateless: boolean;
      hmacSecret?: string | null | undefined;
      hmacHeader?: string | null | undefined;
      ungroundedOk?: boolean | undefined;
    }>;
    routeAuthByIndex: Map<
      number,
      {
        routeIndex?: number | undefined;
        method: string;
        re: RegExp;
        auth: "public" | "required" | "hmac" | "optional";
        cost: number;
        stateless: boolean;
        hmacSecret?: string | null | undefined;
        hmacHeader?: string | null | undefined;
        ungroundedOk?: boolean | undefined;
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
      ungroundedOk: ra.ungroundedOk,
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
let activeWasmFrames = 0;
let wasmRecycleThresholdBytes: number = PROTOCOL.WASM_INSTANCE_RECYCLE_BYTES;

/**
 * Recycles the active WASM kernel instance strictly between requests when its
 * linear memory exceeds `limitBytes` (defaults to `PROTOCOL.WASM_INSTANCE_RECYCLE_BYTES`).
 * The next `getKernel()` call lazily re-instantiates a fresh instance.
 */
export function recycleKernelIfOverLimit(limitBytes: number = wasmRecycleThresholdBytes): boolean {
  if (activeWasmFrames > 0 || !kernelInstance) return false;
  const memBytes =
    typeof (kernelInstance as { memoryByteLength?: number }).memoryByteLength === "number"
      ? kernelInstance.memoryByteLength
      : 0;
  if (memBytes > limitBytes) {
    kernelInstance = null;
    setActivePrintedPolicyKernel(null);
    return true;
  }
  return false;
}

/** Test-only hook to lower/reset the WASM linear-memory recycling threshold without allocating 32 MB. */
export function setWasmRecycleThresholdForTest(limitBytes: number | null): void {
  wasmRecycleThresholdBytes =
    limitBytes !== null && Number.isFinite(limitBytes) && limitBytes >= 0
      ? Math.trunc(limitBytes)
      : PROTOCOL.WASM_INSTANCE_RECYCLE_BYTES;
}

/** Test-only hook returning the active kernel instance identity (or null when recycled). */
export function getActiveKernelForTest(): PrintedWasmKernel | null {
  return kernelInstance;
}

/**
 * Registers the compiled Blood WASM module for `BwServiceDO` and `handlePrintedServiceRequest`.
 * Called synchronously at top level by generated `.bw/<svc>/worker.ts`.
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
    throw new Error("Service WASM module not registered: call registerServiceWasm(bwWasm) at module top level");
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
  readonly rpcContext?: TrustedRpcContext | undefined;
  readonly rpcHeaders?: Readonly<Record<string, string>> | undefined;
}

export type BindingEffectResult =
  | { ok: true; result: string; readonly actualBudgetSpent?: number | undefined }
  | { ok: false; status: number; bodyBytes: Uint8Array; readonly anyMutatingSucceeded?: boolean | undefined };

export type BindingDriverFn = (eff: ParsedEffectItem, ctx: BindingDriverContext) => Promise<BindingEffectResult>;

const registeredBindingDrivers = new Map<number, BindingDriverFn>();

export function registerBindingDriver(domain: number, fn: BindingDriverFn): void {
  registeredBindingDrivers.set(domain, fn);
}

function isSyncHostUtilEffect(eff: ParsedEffectItem): boolean {
  if (eff.domain !== 10 || eff.opcode !== 1) return false;
  const op = String(eff.payload.op || "");
  return op === "uuid" || op === "now_iso" || op === "scratch_set";
}

function execBuiltInHostUtilsSync(eff: ParsedEffectItem): BindingEffectResult {
  const op = String(eff.payload.op || "");
  if (op === "uuid") {
    return { ok: true, result: JSON.stringify({ uuid: crypto.randomUUID() }) };
  }
  if (op === "now_iso") {
    const nowMs = Date.now();
    return { ok: true, result: JSON.stringify({ now_iso: new Date(nowMs).toISOString(), now_ms: nowMs }) };
  }
  if (op === "scratch_set") {
    const rawVal = eff.payload.value;
    const val =
      typeof rawVal === "string"
        ? rawVal
        : rawVal === undefined || rawVal === null
          ? ""
          : typeof rawVal === "object"
            ? JSON.stringify(rawVal)
            : String(rawVal);
    if (encoder.encode(val).length > 32768) {
      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: "Scratch value exceeds 32768 byte limit", code: "SCRATCH_TOO_LARGE" })),
      };
    }
    return { ok: true, result: JSON.stringify({ ok: true, __bw_scratch: val }) };
  }
  return {
    ok: false,
    status: 400,
    bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported sync host util op '${op}'`, code: "HOST_UTIL_OP_INVALID" })),
  };
}

async function execBuiltInHostUtils(eff: ParsedEffectItem, _ctx: BindingDriverContext): Promise<BindingEffectResult> {
  if (isSyncHostUtilEffect(eff)) {
    return execBuiltInHostUtilsSync(eff);
  }
  const op = String(eff.payload.op || "");
  if (op === "sha256") {
    const input = String(eff.payload.input ?? "");
    const sha256 = await sha256BytesHexLocal(encoder.encode(input));
    return { ok: true, result: JSON.stringify({ sha256 }) };
  }
  if (op === "sha256_b64") {
    const rawB64 = typeof eff.payload.input_base64 === "string" ? eff.payload.input_base64 : null;
    const bytes = rawB64 !== null ? base64ToBytesLocal(rawB64) : null;
    if (bytes === null) {
      return {
        ok: false,
        status: 422,
        bodyBytes: encoder.encode(JSON.stringify({ error: "Invalid input_base64 for sha256_b64", code: "INVALID_BASE64" })),
      };
    }
    const sha256 = await sha256BytesHexLocal(bytes);
    return { ok: true, result: JSON.stringify({ sha256, size: bytes.length }) };
  }
  return {
    ok: false,
    status: 400,
    bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported host util op '${op}'`, code: "HOST_UTIL_OP_INVALID" })),
  };
}

async function execBuiltInState(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const stateBindingName = eff.binding && eff.binding !== "BW_STATE" ? eff.binding : "BW_STATE";
  const stateNs = ctx.env[stateBindingName] as StateDoNamespaceLike | undefined;
  if (!stateNs || typeof stateNs.idFromName !== "function" || typeof stateNs.get !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `${stateBindingName} binding unavailable`, code: "STATE_UNAVAILABLE" })),
    };
  }
  const ns = typeof eff.payload.ns === "string" ? eff.payload.ns.trim() : "";
  const key = typeof eff.payload.key === "string" ? eff.payload.key.trim() : "";
  if (!ns || !key || !STATE_NS_RE.test(ns) || !STATE_KEY_RE.test(key)) {
    return {
      ok: false,
      status: 400,
      bodyBytes: encoder.encode(JSON.stringify({ error: "Invalid cf.State namespace or key", code: "INVALID_STATE_KEY" })),
    };
  }
  const scopeStr = ctx.req.scope >= 2 ? "admin" : ctx.req.scope === 1 ? "standard" : "read_only";
  const authObj: AuthPrincipal = {
    principal: ctx.req.principal,
    scope: scopeStr,
    maxBudget: ctx.req.maxBudget,
    authenticated: ctx.req.authenticated ?? !ctx.req.principal.startsWith("anon"),
    shards: ctx.req.authShards,
    ...(ctx.req.orgId !== undefined ? { orgId: ctx.req.orgId } : {}),
    ...(ctx.req.orgRole !== undefined ? { orgRole: ctx.req.orgRole } : {}),
    ...(ctx.req.authSource !== undefined ? { authSource: ctx.req.authSource } : {}),
  };
  const denied = authorizeShardAccess(authObj, ns);
  if (denied) {
    return {
      ok: false,
      status: denied.status,
      bodyBytes: encoder.encode(
        JSON.stringify({
          error: denied.error,
          code: denied.status === 403 ? PROTOCOL.ERRORS.SHARD_ACCESS_DENIED : denied.code,
        })
      ),
    };
  }
  const isReadOnlyMode = ctx.req.dryRun || Boolean(ctx.req.simulate);
  if (isReadOnlyMode && (eff.opcode === 2 || eff.opcode === 3 || eff.opcode === 4 || eff.opcode === 5)) {
    return {
      ok: false,
      status: 403,
      bodyBytes: encoder.encode(
        JSON.stringify({
          error: "Mutating cf.State operation denied under read-only or simulate guard",
          code: PROTOCOL.ERRORS.CAP_DENIED,
        })
      ),
    };
  }

  const stub = stateNs.get(stateNs.idFromName(`state:${ns}`));
  const rawOwner =
    typeof eff.payload.owner === "string" && eff.payload.owner.trim() ? eff.payload.owner.trim() : "default";
  const principalPrefix = `${ctx.req.principal}:`;
  const scopedOwner = rawOwner.startsWith(principalPrefix) ? rawOwner : `${principalPrefix}${rawOwner}`;

  if (eff.opcode === 1) {
    const res = await stub.kvGet(key);
    if (res.status >= 500) {
      return { ok: false, status: res.status, bodyBytes: encoder.encode(JSON.stringify(res.body)) };
    }
    return { ok: true, result: JSON.stringify(res.body) };
  }
  if (eff.opcode === 2) {
    const rawEx = eff.payload.ex_ms !== undefined ? Number(eff.payload.ex_ms) : 0;
    const exMs = Number.isFinite(rawEx) && rawEx > 0 ? Math.floor(rawEx) : undefined;
    const val = (eff.payload.value === undefined ? null : eff.payload.value) as string | number | boolean | null | object;
    const res = await stub.kvSet(key, {
      value: val,
      ...(exMs !== undefined ? { ex_ms: exMs } : {}),
      nx: eff.payload.nx === true,
      xx: eff.payload.xx === true,
      dry_run: false,
    });
    if (res.status >= 500 || res.status === 422) {
      return { ok: false, status: res.status, bodyBytes: encoder.encode(JSON.stringify(res.body)) };
    }
    return { ok: true, result: JSON.stringify(res.body) };
  }
  if (eff.opcode === 3) {
    const ttlMs = eff.payload.ttl_ms !== undefined ? Number(eff.payload.ttl_ms) : 10_000;
    const res = await stub.lockAcquire(key, scopedOwner, ttlMs, false);
    if (res.status >= 500 || res.status === 422) {
      return { ok: false, status: res.status, bodyBytes: encoder.encode(JSON.stringify(res.body)) };
    }
    return { ok: true, result: JSON.stringify(res.body) };
  }
  if (eff.opcode === 4) {
    const fencingToken = Number(eff.payload.fencing_token ?? 0);
    const ttlMs = eff.payload.ttl_ms !== undefined ? Number(eff.payload.ttl_ms) : 10_000;
    const res = await stub.lockRenew(key, scopedOwner, fencingToken, ttlMs);
    if (res.status >= 500 || res.status === 422) {
      return { ok: false, status: res.status, bodyBytes: encoder.encode(JSON.stringify(res.body)) };
    }
    return { ok: true, result: JSON.stringify(res.body) };
  }
  if (eff.opcode === 5) {
    const fencingToken = Number(eff.payload.fencing_token ?? 0);
    const res = await stub.lockRelease(key, scopedOwner, fencingToken);
    if (res.status >= 500 || res.status === 422) {
      return { ok: false, status: res.status, bodyBytes: encoder.encode(JSON.stringify(res.body)) };
    }
    return { ok: true, result: JSON.stringify(res.body) };
  }
  if (eff.opcode === 6) {
    const limit = eff.payload.limit !== undefined ? Number(eff.payload.limit) : 10;
    const windowMs = eff.payload.window_ms !== undefined ? Number(eff.payload.window_ms) : 60_000;
    if (isReadOnlyMode) {
      return {
        ok: true,
        result: JSON.stringify({
          allowed: true,
          simulated: true,
          bucket: key,
          limit: Number.isFinite(limit) ? Math.floor(limit) : 10,
          window_ms: Number.isFinite(windowMs) ? Math.floor(windowMs) : 60_000,
        }),
      };
    }
    const res = await stub.rateLimitCheck(key, limit, windowMs);
    if (res.status >= 500 || res.status === 422) {
      return { ok: false, status: res.status, bodyBytes: encoder.encode(JSON.stringify(res.body)) };
    }
    return { ok: true, result: JSON.stringify(res.body) };
  }
  return {
    ok: false,
    status: 400,
    bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported cf.State opcode ${eff.opcode}`, code: "CAP_OPCODE_INVALID" })),
  };
}

async function execBuiltInPubSub(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const roomNs = ctx.env.BW_ROOM as
    | {
        idFromName(name: string): DurableObjectId;
        get(id: DurableObjectId): {
          publish(opts: {
            roomId?: string;
            topic: string;
            sender: string;
            payload: unknown;
            dryRun?: boolean;
            idempotencyKey?: string;
            requestHash?: string;
          }): Promise<{ status: number; body: Record<string, unknown> }>;
        };
      }
    | undefined;
  if (!roomNs || typeof roomNs.idFromName !== "function" || typeof roomNs.get !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: "BW_ROOM binding unavailable", code: "PUBSUB_UNAVAILABLE" })),
    };
  }
  const roomId = typeof eff.payload.room_id === "string" ? eff.payload.room_id.trim() : "";
  if (!roomId || !ROOM_ID_RE.test(roomId)) {
    return {
      ok: false,
      status: 400,
      bodyBytes: encoder.encode(JSON.stringify({ error: "Invalid room_id", code: "INVALID_ROOM_ID" })),
    };
  }
  const scopeStr = ctx.req.scope >= 2 ? "admin" : ctx.req.scope === 1 ? "standard" : "read_only";
  const authObj: AuthPrincipal = {
    principal: ctx.req.principal,
    scope: scopeStr,
    maxBudget: ctx.req.maxBudget,
    authenticated: ctx.req.authenticated ?? !ctx.req.principal.startsWith("anon"),
    shards: ctx.req.authShards,
    ...(ctx.req.orgId !== undefined ? { orgId: ctx.req.orgId } : {}),
    ...(ctx.req.orgRole !== undefined ? { orgRole: ctx.req.orgRole } : {}),
    ...(ctx.req.authSource !== undefined ? { authSource: ctx.req.authSource } : {}),
  };
  const denied = authorizeShardAccess(authObj, roomId);
  if (denied) {
    return {
      ok: false,
      status: denied.status,
      bodyBytes: encoder.encode(
        JSON.stringify({
          error: denied.error,
          code: denied.status === 403 ? "ROOM_ACCESS_DENIED" : denied.code,
        })
      ),
    };
  }
  const topic = typeof eff.payload.topic === "string" && eff.payload.topic.trim() ? eff.payload.topic.trim() : "default";
  const payload = eff.payload.payload !== undefined ? eff.payload.payload : {};
  const stub = roomNs.get(roomNs.idFromName(`room:${roomId}`));
  const pubRes = await stub.publish({
    roomId,
    topic,
    sender: ctx.req.principal,
    payload,
    dryRun: false,
    idempotencyKey: "",
    requestHash: "",
  });
  if (pubRes.status >= 400) {
    return {
      ok: false,
      status: pubRes.status,
      bodyBytes: encoder.encode(JSON.stringify(pubRes.body)),
    };
  }
  return {
    ok: true,
    result: JSON.stringify({
      ok: true,
      room_id: roomId,
      seq: pubRes.body.seq ?? 0,
      event_id: pubRes.body.event_id ?? "",
    }),
  };
}

// Register default Web Crypto / clock / UUID host utilities driver for every printed service.
registeredBindingDrivers.set(10, execBuiltInHostUtils);

export type PlannedSqliteStatement = {
  readonly op: "insert" | "upsert" | "select" | "get" | "update" | "delete" | "sql_query" | "sql_exec";
  readonly table: string;
  readonly sql: string;
  readonly paramsJson: string;
  readonly paramCount: number;
  readonly insertedRowJson?: string;
  readonly targetId?: string;
};

export interface ServiceSqlDriverContext {
  readonly env: PrintedServiceEnv;
  readonly sql: SqlStorage;
  readonly transactionSync: <T>(fn: () => T) => T;
  readonly config: PrintedServiceConfig | null;
  readonly schemaBytes: Uint8Array;
  readonly kernel: PrintedWasmKernel;
  readonly hasPriorLocalWrite?: boolean | undefined;
}

export type SqlValidateEffectResult =
  | { readonly ok: true; readonly requiresAsync: boolean }
  | { readonly ok: false; readonly status: number; readonly bodyBytes: Uint8Array };

export type SqlExecBatchResult =
  | { readonly ok: true; readonly results: string[] }
  | { readonly ok: false; readonly status: number; readonly bodyBytes: Uint8Array };

export interface ServiceSqlDriver {
  validateEffect(
    eff: ParsedEffectItem,
    req: ServiceDoRequest,
    ctx: ServiceSqlDriverContext
  ): SqlValidateEffectResult;
  planSqlPhase(
    rawBatchBytes: Uint8Array,
    step: number,
    req: ServiceDoRequest,
    approvalVerified: boolean,
    effects: readonly ParsedEffectItem[],
    requiresAsync: boolean,
    resolvedShard: string | null,
    ctx: ServiceSqlDriverContext
  ): SqlPlanPhase;
  execPlannedSync(
    statements: readonly PlannedSqliteStatement[],
    resolvedShard: string | null,
    req: ServiceDoRequest,
    ctx: ServiceSqlDriverContext
  ): SqlExecBatchResult;
  execAsyncEffect(
    eff: ParsedEffectItem,
    req: ServiceDoRequest,
    ctx: ServiceSqlDriverContext
  ): Promise<BindingEffectResult>;
  execAsyncBatch(
    effects: readonly ParsedEffectItem[],
    req: ServiceDoRequest,
    ctx: ServiceSqlDriverContext
  ): Promise<SqlExecBatchResult | null>;
  onRollback?: (sql: SqlStorage) => void;
}

let registeredSqlDriver: ServiceSqlDriver | null = null;

export function registerSqlDriver(driver: ServiceSqlDriver): void {
  registeredSqlDriver = driver;
}

function sqlDriverDisabledBody(): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      error: "SQL driver not enabled for this service",
      code: PROTOCOL.ERRORS.CAP_BINDING_DENIED,
    })
  );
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

function collectHeaderEntries(headers: Headers, extractedSet: Set<string>): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  headers.forEach((v, k) => {
    const low = k.toLowerCase();
    if (low === "authorization" || low === "cookie") return;
    if (STRIPPED_TRUSTED_HEADERS.has(low) || low.startsWith("x-bloodworker-rpc-")) return;
    if (extractedSet.has(low) || !TRANSPORT_HEADERS.has(low)) {
      entries.push([low, v]);
    }
  });
  return entries;
}

function parseHeaderPairs(
  headers: Headers,
  extractedSet: Set<string>,
  extraEntries?: ReadonlyArray<[string, string]>
): Uint8Array | null {
  const entries = collectHeaderEntries(headers, extractedSet);
  if (extraEntries && extraEntries.length > 0) {
    for (let i = 0; i < extraEntries.length; i++) {
      entries.push(extraEntries[i]!);
    }
  }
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

function isMutatingSqlPayload(eff: ParsedEffectItem): boolean {
  const op = String(eff.payload.op || "");
  if (eff.opcode === 11 || op === "outbox_enqueue") return true;
  if (eff.opcode === 10 || op === "sql_batch") {
    const stmts = eff.payload.statements;
    if (!Array.isArray(stmts)) return false;
    for (const item of stmts) {
      if (!item || typeof item !== "object") continue;
      const rawSql = String((item as Record<string, unknown>).sql ?? "").trim().replace(/;+\s*$/, "");
      if (!rawSql) continue;
      if (!/^(SELECT|PRAGMA|EXPLAIN)\b/i.test(rawSql) || /\b(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i.test(rawSql)) {
        return true;
      }
    }
    return false;
  }
  return op === "insert" || op === "upsert" || op === "update" || op === "delete" || op === "sql_exec";
}

function isMutatingAsyncEffect(eff: ParsedEffectItem): boolean {
  if (eff.domain === 10 || eff.domain === 7) return false;
  if (eff.domain === 1) return isMutatingSqlPayload(eff);
  const spec = lookupCapOpcode(eff.domain, eff.opcode);
  return spec ? spec.mutating : false;
}

function checkUngroundedStep0ExternalMutation(
  step: number,
  effects: readonly ParsedEffectItem[],
  req: ServiceDoRequest,
  cfg: PrintedServiceConfig | null,
  hasPriorLocalWrite: boolean
): Extract<SqlPlanPhase, { kind: "deny" }> | null {
  if (cfg?.profile !== "verified" || req.dryRun || Boolean(req.simulate) || step !== 0) {
    return null;
  }
  const routeEntry =
    typeof req.routeIndex === "number" ? getCompiledConfigRegexes(cfg).routeAuthByIndex.get(req.routeIndex) : undefined;
  if (routeEntry?.ungroundedOk) {
    return null;
  }
  let sawLocalWrite = Boolean(hasPriorLocalWrite);
  for (const eff of effects) {
    if (eff.domain === 1) {
      if (isMutatingSqlPayload(eff)) sawLocalWrite = true;
    } else if (
      (((eff.domain === 6 || eff.domain === 9) && eff.opcode === 2) ||
        (eff.domain === 11 && (eff.opcode === 1 || eff.opcode === 3 || eff.opcode === 4))) &&
      !sawLocalWrite
    ) {
      const kind =
        eff.domain === 6 ? "Queue send" : eff.domain === 9 ? "Mutating service RPC" : "Workflow mutation";
      return {
        kind: "deny",
        status: PROTOCOL.FORBIDDEN,
        code: PROTOCOL.ERRORS.TRAMPOLINE_UNGROUNDED_MUTATION,
        errorBodyJson: JSON.stringify({
          error: `${kind} at step 0 requires a preceding local domain-1 write step or @bloodworker.ungrounded_ok`,
          code: PROTOCOL.ERRORS.TRAMPOLINE_UNGROUNDED_MUTATION,
        }),
      };
    }
  }
  return null;
}

export interface ParsedEffectItem {
  domain: number;
  opcode: number;
  binding: string;
  payload: Record<string, unknown>;
  rawPayloadBytes: Uint8Array;
}

const MAX_CAP_TRAMPOLINE_STEPS = PROTOCOL.MAX_CAP_STEPS;
const MAX_EFFECTS_PER_STEP = PROTOCOL.MAX_EFFECTS_PER_STEP;

function extractScratchFromResults(
  effects: readonly ParsedEffectItem[],
  results: readonly string[]
): string | undefined {
  let latest: string | undefined;
  const len = Math.min(effects.length, results.length);
  for (let i = 0; i < len; i++) {
    const eff = effects[i];
    if (!eff || eff.domain !== 10 || eff.opcode !== 1) continue;
    const raw = results[i];
    if (!raw || !raw.includes("__bw_scratch")) continue;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const val = (parsed as Record<string, unknown>).__bw_scratch;
        if (typeof val === "string") {
          latest = val;
        }
      }
    } catch {
      // ignore non-JSON or malformed effect output
    }
  }
  return latest;
}

function withScratchHeaderBytes(baseHeadersBytes: Uint8Array, scratchValue: string | null): Uint8Array | null {
  if (scratchValue === null) return baseHeadersBytes;
  const kb = encoder.encode("x-bloodworker-scratch");
  const vb = encoder.encode(scratchValue);
  const total = baseHeadersBytes.length + 4 + kb.length + vb.length;
  if (kb.length > 65535 || vb.length > 65535 || total > 65535) return null;
  const out = new Uint8Array(total);
  out.set(baseHeadersBytes, 0);
  const dv = new DataView(out.buffer);
  let off = baseHeadersBytes.length;
  dv.setUint16(off, kb.length, true);
  off += 2;
  out.set(kb, off);
  off += kb.length;
  dv.setUint16(off, vb.length, true);
  off += 2;
  out.set(vb, off);
  return out;
}

async function cancelRequestBodySafely(request: Request): Promise<void> {
  try {
    await request.body?.cancel();
  } catch {
    // ignore already-consumed or locked streams
  }
}

type BoundedBodyResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | { readonly ok: false; readonly status: 413; readonly maxBytes: number };

async function readBoundedRequestBody(request: Request, maxBytes: number): Promise<BoundedBodyResult> {
  if (request.method === "GET" || request.method === "HEAD") {
    return { ok: true, bytes: EMPTY_BYTES };
  }
  const contentLengthHdr = request.headers.get("Content-Length");
  if (contentLengthHdr !== null) {
    const trimmed = contentLengthHdr.trim();
    if (/^\d+$/.test(trimmed)) {
      const declared = Number(trimmed);
      if (Number.isFinite(declared) && declared > maxBytes) {
        await cancelRequestBodySafely(request);
        return { ok: false, status: 413, maxBytes };
      }
    }
  }
  const body = request.body;
  if (!body) {
    return { ok: true, bytes: EMPTY_BYTES };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // ignore stream cancel errors
        }
        return { ok: false, status: 413, maxBytes };
      }
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore lock release errors
    }
  }
  if (chunks.length === 0) return { ok: true, bytes: EMPTY_BYTES };
  if (chunks.length === 1) return { ok: true, bytes: chunks[0]! };
  const merged = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!;
    merged.set(chunk, off);
    off += chunk.byteLength;
  }
  return { ok: true, bytes: merged };
}

function parseAndValidateServiceEffects(
  rawBytes: Uint8Array,
  req: ServiceDoRequest,
  approvalVerified: boolean,
  env: PrintedServiceEnv,
  cfg: PrintedServiceConfig | null,
  sqlCtx: ServiceSqlDriverContext | null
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
  const bindingsByName = new Map((cfg?.bindings || []).map((b) => [b.name, b]));
  const serviceDepsByBinding = new Map((cfg?.serviceDeps || []).map((d) => [d.binding, d]));
  const isReadOnlyMode = req.dryRun || Boolean(req.simulate);
  const effectiveAllowedCaps = isReadOnlyMode ? req.allowedCaps & SIMULATE_RO_CAP_MASK : req.allowedCaps;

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
    const eff: ParsedEffectItem = { domain, opcode, binding, payload, rawPayloadBytes: EMPTY_BYTES };

    // 1. Enforce Blood WASM capability guard (`bw_cap_step`): checks scope, dry_run/simulate immutability, and route capability mask
    let capCheckOpcode = opcode;
    if (domain === 1 && opcode === 10) {
      const rawStmts = Array.isArray(payload.statements) ? payload.statements : [];
      const hasMutating =
        rawStmts.length === 0 ||
        rawStmts.some((st) => {
          if (!st || typeof st !== "object" || Array.isArray(st)) return true;
          const sqlText =
            typeof (st as Record<string, unknown>).sql === "string"
              ? ((st as Record<string, unknown>).sql as string).trim()
              : "";
          return (
            !/^(SELECT|WITH)\b/i.test(sqlText) ||
            /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX)\b/i.test(sqlText)
          );
        });
      capCheckOpcode = hasMutating ? 2 : 1;
    } else if (domain === 1 && opcode === 11) {
      capCheckOpcode = 2;
    }
    const capCheck = kernel.capOutcome({
      stepIdx: 0,
      scopeCode: req.scope,
      dryRun: isReadOnlyMode,
      approvalVerified,
      allowedCaps: effectiveAllowedCaps,
      domain,
      opcode: capCheckOpcode,
      binding,
      payload: EMPTY_BYTES,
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
      if (!registeredSqlDriver || !sqlCtx) {
        return {
          ok: false,
          status: PROTOCOL.FORBIDDEN,
          bodyBytes: sqlDriverDisabledBody(),
        };
      }
      const sqlValidation = registeredSqlDriver.validateEffect(eff, req, sqlCtx);
      if (!sqlValidation.ok) return sqlValidation;
      if (sqlValidation.requiresAsync) requiresAsync = true;
    } else if (domain === 2) {
      if (opcode < 1 || opcode > 6) {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported cf.State opcode ${opcode}`, code: "CAP_OPCODE_INVALID" })),
        };
      }
      if (binding && binding !== "BW_STATE" && bindingsByName.get(binding)?.kind !== "state") {
        return {
          ok: false,
          status: 403,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared state binding '${binding}'`, code: "CAP_BINDING_DENIED" })),
        };
      }
      const stateBindingName = binding && binding !== "BW_STATE" ? binding : "BW_STATE";
      if (env[stateBindingName] === undefined) {
        return {
          ok: false,
          status: 503,
          bodyBytes: encoder.encode(JSON.stringify({ error: `${stateBindingName} binding unavailable`, code: "STATE_UNAVAILABLE" })),
        };
      }
      requiresAsync = true;
    } else if (domain === 3) {
      if (opcode !== 1) {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported cf.PubSub opcode ${opcode}`, code: "CAP_OPCODE_INVALID" })),
        };
      }
      if (binding && binding !== "BW_ROOM" && bindingsByName.get(binding)?.kind !== "pubsub") {
        return {
          ok: false,
          status: 403,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared pubsub binding '${binding}'`, code: "CAP_BINDING_DENIED" })),
        };
      }
      if (env.BW_ROOM === undefined) {
        return {
          ok: false,
          status: 503,
          bodyBytes: encoder.encode(JSON.stringify({ error: "BW_ROOM binding unavailable", code: "PUBSUB_UNAVAILABLE" })),
        };
      }
      requiresAsync = true;
    } else if (domain === 4) {
      if (opcode < 1 || opcode > 4) {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported cf.Kv opcode ${opcode}`, code: "CAP_OPCODE_INVALID" })),
        };
      }
      if (bindingsByName.get(binding)?.kind !== "kv") {
        return { ok: false, status: 403, bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared kv binding '${binding}'`, code: "CAP_BINDING_DENIED" })) };
      }
      requiresAsync = true;
    } else if (domain === 5) {
      if (opcode < 1 || opcode > 9) {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported cf.R2 opcode ${opcode}`, code: "CAP_OPCODE_INVALID" })),
        };
      }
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
    } else if (domain === 10) {
      if (opcode !== 1) {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported HOST_UTILS opcode ${opcode}`, code: "CAP_OPCODE_INVALID" })),
        };
      }
      if (binding && binding !== "HOST_UTILS") {
        return {
          ok: false,
          status: 403,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared host utility binding '${binding}'`, code: "CAP_BINDING_DENIED" })),
        };
      }
      if (!isSyncHostUtilEffect(eff)) {
        requiresAsync = true;
      }
    } else if (domain === 11) {
      if (opcode < 1 || opcode > 4) {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported cf.Workflow opcode ${opcode}`, code: "CAP_OPCODE_INVALID" })),
        };
      }
      if (bindingsByName.get(binding)?.kind !== "workflow") {
        return { ok: false, status: 403, bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared workflow binding '${binding}'`, code: "CAP_BINDING_DENIED" })) };
      }
      requiresAsync = true;
    } else if (domain === 12) {
      if (opcode < 1 || opcode > 2) {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported cf.Images opcode ${opcode}`, code: "CAP_OPCODE_INVALID" })),
        };
      }
      if (bindingsByName.get(binding)?.kind !== "images") {
        return { ok: false, status: 403, bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared images binding '${binding}'`, code: "CAP_BINDING_DENIED" })) };
      }
      const r2B = typeof eff.payload.r2_binding === "string" ? eff.payload.r2_binding.trim() : "";
      if (bindingsByName.get(r2B)?.kind !== "r2") {
        return { ok: false, status: 403, bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared r2 binding '${r2B}' for cf.Images`, code: "CAP_BINDING_DENIED" })) };
      }
      if ((effectiveAllowedCaps & PROTOCOL.CAPS.CAP_R2_READ) === 0) {
        return { ok: false, status: 403, bodyBytes: encoder.encode(JSON.stringify({ error: "cf.Images over R2 requires CAP_R2_READ", code: PROTOCOL.ERRORS.CAP_DENIED })) };
      }
      requiresAsync = true;
    } else if (domain === 13) {
      if (opcode !== 1) {
        return {
          ok: false,
          status: 400,
          bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported cf.Analytics opcode ${opcode}`, code: "CAP_OPCODE_INVALID" })),
        };
      }
      if (bindingsByName.get(binding)?.kind !== "analytics_engine") {
        return { ok: false, status: 403, bodyBytes: encoder.encode(JSON.stringify({ error: `Undeclared analytics_engine binding '${binding}'`, code: "CAP_BINDING_DENIED" })) };
      }
      requiresAsync = true;
    } else {
      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported capability domain ${domain} in service-do`, code: "CAP_DOMAIN_UNSUPPORTED" })),
      };
    }

    effects.push(eff);
  }

  return { ok: true, effects, requiresAsync };
}

async function executeEdgeReadOnly(
  doReq: ServiceDoRequest,
  env: PrintedServiceEnv,
  cfg: PrintedServiceConfig,
  kernel: PrintedWasmKernel
): Promise<ServiceDoReply | null> {
  const now = Date.now();
  const windowMs = doReq.windowMs >= 50 ? doReq.windowMs : DEFAULT_BUDGET_WINDOW_MS;
  const reserveCost = doReq.simulate
    ? 1
    : doReq.dryRun
      ? (doReq.routeTier === 0 ? 1 : 0)
      : Math.max(0, doReq.routeCost ?? 1);

  const edgeBudgetKey = `${deriveTrustedTenantId(doReq)}\n${doReq.principal}`;
  let entry = edgeReadBudgets.get(edgeBudgetKey);
  if (!entry || now >= entry.resetAt) {
    if (!entry && edgeReadBudgets.size >= MAX_EDGE_READ_BUDGET_PRINCIPALS) {
      for (const [k, v] of edgeReadBudgets) {
        if (now >= v.resetAt) edgeReadBudgets.delete(k);
      }
      if (edgeReadBudgets.size >= MAX_EDGE_READ_BUDGET_PRINCIPALS) {
        return null;
      }
    }
    entry = { remaining: doReq.maxBudget, resetAt: now + windowMs };
    edgeReadBudgets.set(edgeBudgetKey, entry);
  }

  const currentRemaining = Math.min(entry.remaining, doReq.maxBudget);
  const resetAt = entry.resetAt;
  if (reserveCost > 0 && currentRemaining < reserveCost) {
    return {
      status: PROTOCOL.RATE_LIMITED,
      contentType: PRINTED_CONTENT_TYPES[0],
      cacheControl: "no-store",
      flags: 1,
      routeIndex: 65535,
      budgetRemaining: currentRemaining,
      retryAfter: String(Math.max(1, Math.ceil((resetAt - now) / 1000))),
      idempotencyStatus: "none",
      bodyBytes: encoder.encode(
        JSON.stringify({
          error: "Agent rate budget exhausted",
          code: PROTOCOL.ERRORS.AGENT_BUDGET_EXHAUSTED,
          remaining_budget: currentRemaining,
        })
      ),
    };
  }

  // Synchronously reserve budget before any await to prevent burst races inside the isolate.
  entry.remaining = currentRemaining - reserveCost;
  let budgetSettled = false;
  let executedSideEffect = false;
  let fanoutBudgetSpent = 0;
  const settlePartialEdgeBudget = () => {
    if (budgetSettled) return;
    budgetSettled = true;
    const fresh = edgeReadBudgets.get(edgeBudgetKey);
    if (!fresh || fresh.resetAt !== resetAt) return;
    if (executedSideEffect || fanoutBudgetSpent > 0) {
      fresh.remaining = Math.min(doReq.maxBudget, Math.max(0, fresh.remaining - fanoutBudgetSpent));
    } else if (reserveCost > 0) {
      fresh.remaining = Math.min(doReq.maxBudget, fresh.remaining + reserveCost);
    }
  };

  const compiled = getCompiledConfigRegexes(cfg);
  const serviceDepsByBinding = new Map((cfg.serviceDeps || []).map((d) => [d.binding, d]));
  const traceId = resolveTraceId(doReq);
  const operationId = resolveOperationId(doReq);
  const executionMode = resolveExecutionMode(doReq);
  const edgeSqlCtx: ServiceSqlDriverContext | null = registeredSqlDriver
    ? {
        env,
        sql: EDGE_FALLBACK_SQL,
        transactionSync: () => {
          throw new EdgeNeedsDoFallbackError();
        },
        config: cfg,
        schemaBytes: compiled.schemaBytes,
        kernel,
      }
    : null;

  const execSingleEdgeEffect = async (
    eff: ParsedEffectItem,
    activeReq: ServiceDoRequest,
    effectRemainingBudget: number
  ): Promise<BindingEffectResult> => {
    try {
      if (eff.domain === 1) {
        if (!registeredSqlDriver || !edgeSqlCtx) {
          return { ok: false, status: PROTOCOL.FORBIDDEN, bodyBytes: sqlDriverDisabledBody() };
        }
        return await registeredSqlDriver.execAsyncEffect(eff, activeReq, edgeSqlCtx);
      }
      const rpcHeaders = buildTrustedRpcHeaders(activeReq, traceId, operationId, executionMode);
      const driverCtx: BindingDriverContext = {
        env,
        sql: EDGE_FALLBACK_SQL,
        transactionSync: () => {
          throw new EdgeNeedsDoFallbackError();
        },
        config: cfg,
        req: activeReq,
        currentRemaining: effectRemainingBudget,
        serviceDepsByBinding,
        ...(activeReq.rpcContext !== undefined ? { rpcContext: activeReq.rpcContext } : {}),
        rpcHeaders,
      };
      const driver = registeredBindingDrivers.get(eff.domain);
      if (driver) {
        return await driver(eff, driverCtx);
      }
      if (eff.domain === 2) {
        return await execBuiltInState(eff, driverCtx);
      }
      if (eff.domain === 3) {
        return await execBuiltInPubSub(eff, driverCtx);
      }
      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported capability domain ${eff.domain} in edge-ro`, code: "CAP_DOMAIN_UNSUPPORTED" })),
      };
    } catch (err) {
      if (err instanceof EdgeNeedsDoFallbackError) throw err;
      const e = err as { status?: number; code?: unknown; message?: string };
      const errCode = typeof e?.code === "string" && e.code.trim().length > 0 ? e.code : "CAP_EXEC_ERROR";
      return {
        ok: false,
        status: typeof e?.status === "number" ? e.status : 500,
        bodyBytes: encoder.encode(JSON.stringify({ error: e?.message || String(err), code: errCode })),
      };
    }
  };

  try {
    let step = 0;
    let effectResults: string[] = [];
    let effectiveReq = doReq;

    const handleEdgeFallback = (routeIndex: number): ServiceDoReply | null => {
      if (executedSideEffect) {
        return {
          status: PROTOCOL.INTERNAL_ERROR,
          contentType: PRINTED_CONTENT_TYPES[0],
          cacheControl: "no-store",
          flags: 0,
          routeIndex,
          budgetRemaining: Math.max(0, currentRemaining - reserveCost - fanoutBudgetSpent),
          idempotencyStatus: "none",
          traceId,
          operationId,
          executionMode,
          bodyBytes: encoder.encode(
            JSON.stringify({
              error: "Cannot fall back to Durable Object after executing a side-effecting read capability",
              code: "EDGE_FALLBACK_AFTER_SIDE_EFFECT",
            })
          ),
        };
      }
      return null;
    };

    while (step <= MAX_CAP_TRAMPOLINE_STEPS) {
      const res = kernel.execOnce(buildExecFrame(effectiveReq, currentRemaining, false, step, effectResults));
      if (res.ctCode !== 250) {
        if ((res.flags & FLAG_CONTRACT_ROLLBACK) !== 0) {
          if (executedSideEffect || fanoutBudgetSpent > 0) {
            settlePartialEdgeBudget();
            const fresh = edgeReadBudgets.get(edgeBudgetKey);
            const remainingAfter =
              fresh && fresh.resetAt === resetAt
                ? fresh.remaining
                : Math.max(0, currentRemaining - reserveCost - fanoutBudgetSpent);
            return {
              status: PROTOCOL.INTERNAL_ERROR,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: res.flags,
              routeIndex: res.routeIndex,
              budgetRemaining: remainingAfter,
              idempotencyStatus: "none",
              traceId,
              operationId,
              executionMode,
              bodyBytes: encoder.encode(
                JSON.stringify({
                  error: "Response contract violation after external effects committed; reconciliation required",
                  code: PROTOCOL.ERRORS.RECONCILIATION_REQUIRED,
                  outcome: "pending_reconciliation",
                  operation_id: operationId,
                  trace_id: traceId,
                  original_status: res.status,
                })
              ),
            };
          }
          settlePartialEdgeBudget();
          return {
            status: res.status >= 400 ? res.status : PROTOCOL.INTERNAL_ERROR,
            contentType: res.contentType || PRINTED_CONTENT_TYPES[0],
            cacheControl: "no-store",
            flags: res.flags,
            routeIndex: res.routeIndex,
            budgetRemaining: currentRemaining,
            idempotencyStatus: "none",
            traceId,
            operationId,
            executionMode,
            bodyBytes: res.bodyBytes,
          };
        }
        const validatedRes = await prevalidateBinaryEnvelope(res, cfg, env, doReq.allowedCaps);
        const totalSpent = validatedRes.budgetSpent + fanoutBudgetSpent;
        const budgetDelta = totalSpent - reserveCost;
        const fresh = edgeReadBudgets.get(edgeBudgetKey);
        let finalRemaining = Math.min(doReq.maxBudget, Math.max(0, currentRemaining - totalSpent));
        if (fresh && fresh.resetAt === resetAt) {
          fresh.remaining = Math.min(doReq.maxBudget, Math.max(0, fresh.remaining - budgetDelta));
          finalRemaining = fresh.remaining;
        }
        budgetSettled = true;
        const retryAfter =
          validatedRes.status === PROTOCOL.RATE_LIMITED
            ? String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)))
            : undefined;
        return {
          status: validatedRes.status,
          contentType: validatedRes.contentType,
          cacheControl: validatedRes.cacheControl,
          flags: validatedRes.flags,
          routeIndex: validatedRes.routeIndex,
          budgetRemaining: finalRemaining,
          ...(retryAfter !== undefined ? { retryAfter } : {}),
          idempotencyStatus: "none",
          ...(validatedRes.ctCode === 251 ? { isBinaryEnvelope: true } : {}),
          traceId,
          operationId,
          executionMode,
          bodyBytes: validatedRes.bodyBytes,
        };
      }

      if (step >= MAX_CAP_TRAMPOLINE_STEPS) {
        return {
          status: PROTOCOL.INTERNAL_ERROR,
          contentType: PRINTED_CONTENT_TYPES[0],
          cacheControl: "no-store",
          flags: 0,
          routeIndex: res.routeIndex,
          budgetRemaining: currentRemaining,
          idempotencyStatus: "none",
          bodyBytes: encoder.encode(JSON.stringify({ error: "Capability trampoline maxSteps exceeded", code: PROTOCOL.ERRORS.CAP_MAX_STEPS })),
        };
      }

      const validated = parseAndValidateServiceEffects(res.bodyBytes, effectiveReq, false, env, cfg, edgeSqlCtx);
      if (!validated.ok) {
        return {
          status: validated.status,
          contentType: PRINTED_CONTENT_TYPES[0],
          cacheControl: "no-store",
          flags: 0,
          routeIndex: res.routeIndex,
          budgetRemaining: currentRemaining,
          idempotencyStatus: "none",
          bodyBytes: validated.bodyBytes,
        };
      }

      if (!validated.requiresAsync) {
        if (validated.effects.every(isSyncHostUtilEffect)) {
          const syncResults: string[] = [];
          for (const eff of validated.effects) {
            const out = execBuiltInHostUtilsSync(eff);
            if (!out.ok) {
              return {
                status: out.status,
                contentType: PRINTED_CONTENT_TYPES[0],
                cacheControl: "no-store",
                flags: 0,
                routeIndex: res.routeIndex,
                budgetRemaining: currentRemaining,
                idempotencyStatus: "none",
                traceId,
                operationId,
                executionMode,
                bodyBytes: out.bodyBytes,
              };
            }
            syncResults.push(out.result);
          }
          const nextScratch = extractScratchFromResults(validated.effects, syncResults);
          if (nextScratch !== undefined) {
            const updatedHeaders = withScratchHeaderBytes(doReq.headersBytes, nextScratch);
            if (updatedHeaders === null) {
              return {
                status: PROTOCOL.BAD_REQUEST,
                contentType: PRINTED_CONTENT_TYPES[0],
                cacheControl: "no-store",
                flags: 0,
                routeIndex: res.routeIndex,
                budgetRemaining: currentRemaining,
                idempotencyStatus: "none",
                bodyBytes: encoder.encode(JSON.stringify({ error: "Scratch value exceeds header frame byte limit", code: "SCRATCH_TOO_LARGE" })),
              };
            }
            effectiveReq = { ...doReq, headersBytes: updatedHeaders };
          }
          effectResults = syncResults;
          step += 1;
          continue;
        }
        return handleEdgeFallback(res.routeIndex);
      }

      for (const eff of validated.effects) {
        if (eff.domain === 8) {
          const vec = env[eff.binding] as { query?: unknown } | undefined;
          if (!vec || typeof vec.query !== "function") {
            return handleEdgeFallback(res.routeIndex);
          }
        }
      }

      if (registeredSqlDriver && edgeSqlCtx && validated.effects.some((e) => e.domain === 1)) {
        const phase = registeredSqlDriver.planSqlPhase(
          res.bodyBytes,
          step,
          effectiveReq,
          false,
          validated.effects,
          validated.requiresAsync,
          effectiveReq.resolvedShard,
          edgeSqlCtx
        );
        switch (phase.kind) {
          case "deny":
            return {
              status: phase.status,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: 0,
              routeIndex: res.routeIndex,
              budgetRemaining: currentRemaining,
              idempotencyStatus: "none",
              bodyBytes: encoder.encode(phase.errorBodyJson),
            };
          case "sync_sqlite":
            return handleEdgeFallback(res.routeIndex);
          case "async_io":
            break;
          default:
            return assertExhaustive(phase, "SqlPlanPhase");
        }
      }

      if (
        validated.effects.some(
          (e) => (e.domain === 2 && e.opcode === 6) || (e.domain === 4 && e.opcode === 4) || e.domain === 7
        )
      ) {
        executedSideEffect = true;
      }

      let stepResults: string[];
      try {
        let d1Batch: SqlExecBatchResult | null = null;
        if (registeredSqlDriver && edgeSqlCtx) {
          d1Batch = await registeredSqlDriver.execAsyncBatch(validated.effects, effectiveReq, edgeSqlCtx);
        }
        if (d1Batch !== null) {
          if (!d1Batch.ok) {
            return {
              status: d1Batch.status,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: 0,
              routeIndex: res.routeIndex,
              budgetRemaining: currentRemaining,
              idempotencyStatus: "none",
              bodyBytes: d1Batch.bodyBytes,
            };
          }
          stepResults = d1Batch.results;
        } else if (validated.effects.length === 1) {
          const availableForAsync = Math.max(0, currentRemaining - reserveCost - fanoutBudgetSpent);
          const singleEff = validated.effects[0]!;
          const singleCost = singleEff.domain === 9 ? resolveRpcEffectCost(singleEff, cfg.approvedRpcEdges) : 0;
          if (singleEff.domain === 9 && singleCost > availableForAsync) {
            return {
              status: PROTOCOL.RATE_LIMITED,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: 1,
              routeIndex: res.routeIndex,
              budgetRemaining: availableForAsync,
              retryAfter: String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))),
              idempotencyStatus: "none",
              traceId,
              operationId,
              executionMode,
              bodyBytes: encoder.encode(makeFanoutBudgetDeniedJson(singleCost, availableForAsync)),
            };
          }
          const single = await execSingleEdgeEffect(singleEff, effectiveReq, availableForAsync);
          if (!single.ok) {
            return {
              status: single.status,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: 0,
              routeIndex: res.routeIndex,
              budgetRemaining: Math.max(0, currentRemaining - reserveCost - fanoutBudgetSpent),
              idempotencyStatus: "none",
              traceId,
              operationId,
              executionMode,
              bodyBytes: single.bodyBytes,
            };
          }
          if (singleEff.domain === 9 && parseRpcEffectSucceeded(single.result)) {
            fanoutBudgetSpent += settleRpcBudgetSpent(singleCost, single.actualBudgetSpent, doReq.maxBudget);
          }
          stepResults = [single.result];
        } else {
          const availableForAsync = Math.max(0, currentRemaining - reserveCost - fanoutBudgetSpent);
          const fanoutPlan = reserveFanoutRpcBudgets(validated.effects, availableForAsync, cfg.approvedRpcEdges);
          if (fanoutPlan.isMultiRpc && !fanoutPlan.allowPartial) {
            for (const resv of fanoutPlan.reservations.values()) {
              if (!resv.allowed) {
                return {
                  status: PROTOCOL.RATE_LIMITED,
                  contentType: PRINTED_CONTENT_TYPES[0],
                  cacheControl: "no-store",
                  flags: 1,
                  routeIndex: res.routeIndex,
                  budgetRemaining: resv.remainingAfter,
                  retryAfter: String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000))),
                  idempotencyStatus: "none",
                  traceId,
                  operationId,
                  executionMode,
                  bodyBytes: encoder.encode(makeFanoutBudgetDeniedJson(resv.requiredCost, resv.remainingAfter)),
                };
              }
            }
          }
          const settled = await Promise.all(
            validated.effects.map(async (eff, idx): Promise<BindingEffectResult> => {
              const resv = fanoutPlan.reservations.get(idx);
              if (resv && !resv.allowed) {
                const deniedJson = makeFanoutBudgetDeniedJson(resv.requiredCost, resv.remainingAfter);
                return fanoutPlan.allowPartial
                  ? { ok: true, result: deniedJson }
                  : { ok: false, status: PROTOCOL.RATE_LIMITED, bodyBytes: encoder.encode(deniedJson) };
              }
              const sliceBudget = resv && fanoutPlan.isMultiRpc ? resv.reservedSlice : availableForAsync;
              const out = await execSingleEdgeEffect(eff, effectiveReq, sliceBudget);
              if (!out.ok && fanoutPlan.allowPartial && resv) {
                let errBody = "";
                try {
                  errBody = decoder.decode(out.bodyBytes);
                  const parsed = JSON.parse(errBody) as Record<string, unknown>;
                  return {
                    ok: true,
                    result: JSON.stringify({ ok: false, status: out.status, ...parsed }),
                  };
                } catch {
                  return {
                    ok: true,
                    result: JSON.stringify({ ok: false, status: out.status, code: "RPC_ERROR", error: errBody || "RPC failed" }),
                  };
                }
              }
              if (out.ok && resv && parseRpcEffectSucceeded(out.result)) {
                fanoutBudgetSpent += settleRpcBudgetSpent(resv.reservedSlice, out.actualBudgetSpent, doReq.maxBudget);
              }
              return out;
            })
          );
          stepResults = [];
          for (const item of settled) {
            if (!item.ok) {
              settlePartialEdgeBudget();
              return {
                status: item.status,
                contentType: PRINTED_CONTENT_TYPES[0],
                cacheControl: "no-store",
                flags: 0,
                routeIndex: res.routeIndex,
                budgetRemaining: Math.max(0, currentRemaining - reserveCost - fanoutBudgetSpent),
                idempotencyStatus: "none",
                traceId,
                operationId,
                executionMode,
                bodyBytes: item.bodyBytes,
              };
            }
            stepResults.push(item.result);
          }
        }
      } catch (err) {
        if (err instanceof EdgeNeedsDoFallbackError) {
          return handleEdgeFallback(res.routeIndex);
        }
        throw err;
      }

      const nextScratch = extractScratchFromResults(validated.effects, stepResults);
      if (nextScratch !== undefined) {
        const updatedHeaders = withScratchHeaderBytes(doReq.headersBytes, nextScratch);
        if (updatedHeaders === null) {
          return {
            status: PROTOCOL.BAD_REQUEST,
            contentType: PRINTED_CONTENT_TYPES[0],
            cacheControl: "no-store",
            flags: 0,
            routeIndex: res.routeIndex,
            budgetRemaining: currentRemaining,
            idempotencyStatus: "none",
            bodyBytes: encoder.encode(JSON.stringify({ error: "Scratch value exceeds header frame byte limit", code: "SCRATCH_TOO_LARGE" })),
          };
        }
        effectiveReq = { ...doReq, headersBytes: updatedHeaders };
      }

      effectResults = stepResults;
      step += 1;
    }

    return {
      status: PROTOCOL.INTERNAL_ERROR,
      contentType: PRINTED_CONTENT_TYPES[0],
      cacheControl: "no-store",
      flags: 0,
      routeIndex: 65535,
      budgetRemaining: currentRemaining,
      idempotencyStatus: "none",
      bodyBytes: encoder.encode(JSON.stringify({ error: "Capability trampoline maxSteps exceeded", code: PROTOCOL.ERRORS.CAP_MAX_STEPS })),
    };
  } finally {
    settlePartialEdgeBudget();
  }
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
  const wasmBodyBytes = req.isBinaryBody ? EMPTY_BYTES : req.bodyBytes;
  const extraLen = effSection ? effSection.length : 0;
  const frame = new Uint8Array(
    24 +
      req.pathBytes.length +
      req.queryBytes.length +
      req.headersBytes.length +
      req.cookiesBytes.length +
      req.principalBytes.length +
      wasmBodyBytes.length +
      extraLen
  );
  const dv = new DataView(frame.buffer);
  dv.setUint8(0, req.methodCode);
  dv.setUint8(1, req.scope);
  dv.setUint8(
    2,
    (req.dryRun ? 1 : 0) | (approvalVerified ? 2 : 0) | (req.webhookVerified ? 4 : 0) | (req.simulate ? 8 : 0)
  );
  dv.setUint8(3, step & 0xff);
  dv.setUint32(4, currentRemaining >>> 0, true);
  dv.setUint16(8, req.pathBytes.length, true);
  dv.setUint16(10, req.queryBytes.length, true);
  dv.setUint16(12, req.headersBytes.length, true);
  dv.setUint16(14, req.cookiesBytes.length, true);
  dv.setUint32(16, req.principalBytes.length >>> 0, true);
  dv.setUint32(20, wasmBodyBytes.length >>> 0, true);

  let off = 24;
  frame.set(req.pathBytes, off); off += req.pathBytes.length;
  frame.set(req.queryBytes, off); off += req.queryBytes.length;
  frame.set(req.headersBytes, off); off += req.headersBytes.length;
  frame.set(req.cookiesBytes, off); off += req.cookiesBytes.length;
  frame.set(req.principalBytes, off); off += req.principalBytes.length;
  frame.set(wasmBodyBytes, off); off += wasmBodyBytes.length;
  if (effSection) frame.set(effSection, off);
  return frame;
}

/**
 * Atomic single-writer Cloudflare SQLite Durable Object enforcing:
 *  - Serialized per-principal replenishing rate-limit budgets (survives restarts; zero unexpired eviction)
 *  - Durable principal + method + path + canonical-request-hash bound Idempotency-Key replay & 409 conflict
 *  - Single-use v2 approval nonce & OAuth authorization code replay tracking inside `transactionSync`
 *  - Blood WASM `bw_cap_step`-verified host capability execution loop (pluggable SQL/D1 + KV/R2/Queue/AI/Vectorize/RPC)
 */
export interface ExecOutcome {
  status: number;
  ctCode: number;
  contentType: string;
  cacheControl: string;
  flags: number;
  routeIndex: number;
  budgetSpent: number;
  bodyBytes: Uint8Array;
}

type R2HeadGetLike = {
  head?(key: string): Promise<unknown | null>;
  get?(key: string): Promise<{
    body: ReadableStream | null;
    size: number;
    etag?: string;
    httpMetadata?: { contentType?: string };
  } | null>;
};

type SyncBinaryPrevalidation =
  | { kind: "ready"; outcome: ExecOutcome }
  | { kind: "needs_r2_check"; outcome: ExecOutcome; r2Binding: string; r2Key: string };

function makeBinaryErrorOutcome(
  outcome: ExecOutcome,
  status: number,
  code: string,
  error: string
): ExecOutcome {
  return {
    status,
    ctCode: 0,
    contentType: PRINTED_CONTENT_TYPES[0],
    cacheControl: "no-store",
    flags: 0,
    routeIndex: outcome.routeIndex,
    budgetSpent: outcome.budgetSpent,
    bodyBytes: encoder.encode(JSON.stringify({ error, code })),
  };
}

function isSafeR2ObjectKey(key: string): boolean {
  if (!key || key.length > 1024) return false;
  if (key.startsWith("/") || key.includes("\\")) return false;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  if (/(?:^|\/)\.\.(?:\/|$)/.test(key)) return false;
  if (/%2e%2e|%2f|%5c|%00/i.test(key)) return false;
  return true;
}

type ParsedByteRange =
  | { kind: "ok"; start: number; end: number; length: number }
  | { kind: "unsatisfiable" }
  | { kind: "ignore" };

function parseSingleByteRangeHeader(rawHeader: string | null, totalSize: number): ParsedByteRange {
  if (!rawHeader) return { kind: "ignore" };
  const trimmed = rawHeader.trim();
  if (!/^bytes=/i.test(trimmed)) return { kind: "ignore" };
  const spec = trimmed.slice(6).trim();
  if (!spec || spec.includes(",")) return { kind: "ignore" };
  const dashIdx = spec.indexOf("-");
  if (dashIdx < 0) return { kind: "unsatisfiable" };
  const startRaw = spec.slice(0, dashIdx).trim();
  const endRaw = spec.slice(dashIdx + 1).trim();
  if (totalSize <= 0) return { kind: "unsatisfiable" };
  if (startRaw === "") {
    if (!/^\d+$/.test(endRaw)) return { kind: "unsatisfiable" };
    const suffixLen = Number.parseInt(endRaw, 10);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return { kind: "unsatisfiable" };
    const start = Math.max(0, totalSize - suffixLen);
    const end = totalSize - 1;
    return { kind: "ok", start, end, length: end - start + 1 };
  }
  if (!/^\d+$/.test(startRaw)) return { kind: "unsatisfiable" };
  const start = Number.parseInt(startRaw, 10);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
    return { kind: "unsatisfiable" };
  }
  let end = totalSize - 1;
  if (endRaw !== "") {
    if (!/^\d+$/.test(endRaw)) return { kind: "unsatisfiable" };
    const parsedEnd = Number.parseInt(endRaw, 10);
    if (!Number.isSafeInteger(parsedEnd) || parsedEnd < start) {
      return { kind: "unsatisfiable" };
    }
    end = Math.min(parsedEnd, totalSize - 1);
  }
  return { kind: "ok", start, end, length: end - start + 1 };
}

function prevalidateBinaryEnvelopeSync(
  outcome: ExecOutcome,
  cfg: PrintedServiceConfig | null,
  env: PrintedServiceEnv,
  allowedCaps?: number
): SyncBinaryPrevalidation {
  if (outcome.ctCode !== 251) {
    return { kind: "ready", outcome };
  }

  let envObj: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(decoder.decode(outcome.bodyBytes));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      envObj = parsed as Record<string, unknown>;
    }
  } catch {
    envObj = null;
  }
  if (!envObj) {
    return {
      kind: "ready",
      outcome: makeBinaryErrorOutcome(
        outcome,
        PROTOCOL.INTERNAL_ERROR,
        "INVALID_BINARY_ENVELOPE",
        "Invalid binary response envelope"
      ),
    };
  }

  const r2Binding = typeof envObj.r2_binding === "string" ? envObj.r2_binding.trim() : "";
  const r2Key = typeof envObj.r2_key === "string" ? envObj.r2_key : "";
  const imagesBinding = typeof envObj.images_binding === "string" ? envObj.images_binding.trim() : "";
  const bodyBase64 = typeof envObj.body_base64 === "string" ? envObj.body_base64 : null;

  if (r2Binding && r2Key) {
    if (typeof allowedCaps === "number" && (allowedCaps & PROTOCOL.CAPS.CAP_R2_READ) === 0) {
      return {
        kind: "ready",
        outcome: makeBinaryErrorOutcome(
          outcome,
          PROTOCOL.FORBIDDEN,
          PROTOCOL.ERRORS.CAP_DENIED,
          "R2 streaming response requires CAP_R2_READ"
        ),
      };
    }
    if (!isSafeR2ObjectKey(r2Key)) {
      return {
        kind: "ready",
        outcome: makeBinaryErrorOutcome(
          outcome,
          PROTOCOL.BAD_REQUEST,
          "INVALID_OBJECT_KEY",
          `Invalid R2 object key '${r2Key}': path traversal, encoded separators, or control bytes are forbidden`
        ),
      };
    }
    const isDeclaredR2 = Boolean(cfg?.bindings?.some((b) => b.kind === "r2" && b.name === r2Binding));
    if (!isDeclaredR2) {
      return {
        kind: "ready",
        outcome: makeBinaryErrorOutcome(
          outcome,
          PROTOCOL.FORBIDDEN,
          PROTOCOL.ERRORS.CAP_BINDING_DENIED,
          `Undeclared r2 binding '${r2Binding}'`
        ),
      };
    }
    const r2 = env[r2Binding] as R2HeadGetLike | undefined;
    if (!r2 || (typeof r2.head !== "function" && typeof r2.get !== "function")) {
      return {
        kind: "ready",
        outcome: makeBinaryErrorOutcome(
          outcome,
          PROTOCOL.SERVICE_UNAVAILABLE,
          "BINDING_UNAVAILABLE",
          `R2 binding '${r2Binding}' unavailable`
        ),
      };
    }
    if (imagesBinding) {
      if (typeof allowedCaps === "number" && (allowedCaps & PROTOCOL.CAPS.CAP_IMAGES_READ) === 0) {
        return {
          kind: "ready",
          outcome: makeBinaryErrorOutcome(
            outcome,
            PROTOCOL.FORBIDDEN,
            PROTOCOL.ERRORS.CAP_DENIED,
            "Cloudflare Images streaming response requires CAP_IMAGES_READ"
          ),
        };
      }
      const isDeclaredImages = Boolean(cfg?.bindings?.some((b) => b.kind === "images" && b.name === imagesBinding));
      if (!isDeclaredImages) {
        return {
          kind: "ready",
          outcome: makeBinaryErrorOutcome(
            outcome,
            PROTOCOL.FORBIDDEN,
            PROTOCOL.ERRORS.CAP_BINDING_DENIED,
            `Undeclared images binding '${imagesBinding}'`
          ),
        };
      }
      const images = env[imagesBinding] as { input?: unknown } | undefined;
      if (!images || typeof images.input !== "function") {
        return {
          kind: "ready",
          outcome: makeBinaryErrorOutcome(
            outcome,
            PROTOCOL.SERVICE_UNAVAILABLE,
            "BINDING_UNAVAILABLE",
            `Images binding '${imagesBinding}' unavailable`
          ),
        };
      }
    }
    return { kind: "needs_r2_check", outcome, r2Binding, r2Key };
  }

  if (bodyBase64 !== null && !r2Binding && !r2Key) {
    if (base64ToBytesLocal(bodyBase64) === null) {
      return {
        kind: "ready",
        outcome: makeBinaryErrorOutcome(
          outcome,
          PROTOCOL.INTERNAL_ERROR,
          "INVALID_BASE64",
          "Invalid base64 payload in binary response envelope"
        ),
      };
    }
    return { kind: "ready", outcome };
  }

  return {
    kind: "ready",
    outcome: makeBinaryErrorOutcome(
      outcome,
      PROTOCOL.INTERNAL_ERROR,
      "INVALID_BINARY_ENVELOPE",
      "Invalid binary response envelope"
    ),
  };
}

export async function prevalidateBinaryEnvelope(
  outcome: ExecOutcome,
  cfg: PrintedServiceConfig | null,
  env: PrintedServiceEnv,
  allowedCaps?: number
): Promise<ExecOutcome> {
  const syncCheck = prevalidateBinaryEnvelopeSync(outcome, cfg, env, allowedCaps);
  if (syncCheck.kind === "ready") {
    return syncCheck.outcome;
  }
  const { r2Binding, r2Key } = syncCheck;
  const r2 = env[r2Binding] as R2HeadGetLike | undefined;
  if (!r2 || (typeof r2.head !== "function" && typeof r2.get !== "function")) {
    return makeBinaryErrorOutcome(
      outcome,
      PROTOCOL.SERVICE_UNAVAILABLE,
      "BINDING_UNAVAILABLE",
      `R2 binding '${r2Binding}' unavailable`
    );
  }
  try {
    let exists: boolean;
    if (typeof r2.head === "function") {
      const meta = await r2.head(r2Key);
      exists = meta !== null && meta !== undefined;
    } else {
      const obj = await r2.get!(r2Key);
      exists = obj !== null && obj !== undefined;
      if (obj) {
        void obj.body?.cancel?.();
      }
    }
    if (!exists) {
      return makeBinaryErrorOutcome(
        outcome,
        PROTOCOL.NOT_FOUND,
        "R2_OBJECT_NOT_FOUND",
        `R2 object '${r2Key}' not found`
      );
    }
    return outcome;
  } catch {
    return makeBinaryErrorOutcome(
      outcome,
      PROTOCOL.SERVICE_UNAVAILABLE,
      "BINDING_UNAVAILABLE",
      `R2 binding '${r2Binding}' lookup failed`
    );
  }
}

class RollbackReplyError extends Error {
  readonly reply: ServiceDoReply;
  constructor(reply: ServiceDoReply) {
    super("rollback");
    this.reply = reply;
  }
}

type MutatingSyncStepRecord = {
  readonly statements: readonly PlannedSqliteStatement[];
  readonly resolvedShard: string | null;
};

type EffectLogEntry = {
  step: number;
  domain: number;
  opcode: number;
  binding: string;
};

type AsyncBinaryContinuation = {
  kind: "async_binary_validate";
  res: ExecOutcome;
  mutatingSyncSteps: MutatingSyncStepRecord[];
  currentRemaining: number;
  resetAt: number;
  useIdempotency: boolean;
  scopeKey: string;
  approvalVerified: boolean;
  reservedBudget: number;
  inFlightLeaseInserted: boolean;
};

type AsyncEffectsContinuation = {
  kind: "async_effects";
  step: number;
  effects: ParsedEffectItem[];
  currentRemaining: number;
  resetAt: number;
  useIdempotency: boolean;
  scopeKey: string;
  approvalVerified: boolean;
  reservedBudget: number;
  hadPriorCommittedWrites: boolean;
  deferredSyncSteps: MutatingSyncStepRecord[];
  priorEffectsLog: EffectLogEntry[];
  inFlightLeaseInserted: boolean;
};

class PendingAsyncBinaryRollbackError extends Error {
  readonly continuation: AsyncBinaryContinuation;
  constructor(continuation: AsyncBinaryContinuation) {
    super("pending_async_binary_rollback");
    this.continuation = continuation;
  }
}

class PendingAsyncEffectsRollbackError extends Error {
  readonly continuation: AsyncEffectsContinuation;
  constructor(continuation: AsyncEffectsContinuation) {
    super("pending_async_effects_rollback");
    this.continuation = continuation;
  }
}

const OUTBOX_SENTINEL_TABLE = "__bw_outbox_enqueue__";
const SQL_WRITE_TABLE_RE =
  /\b(?:INSERT\s+(?:OR\s+(?:REPLACE|IGNORE|ABORT|FAIL|ROLLBACK)\s+)?INTO|REPLACE\s+INTO|UPDATE\s+(?:OR\s+(?:REPLACE|IGNORE|ABORT|FAIL|ROLLBACK)\s+)?|DELETE\s+FROM)\s+[`"[]?([a-zA-Z_][a-zA-Z0-9_]*)[`"\]]?/gi;
const SQL_READ_TABLE_RE =
  /\b(?:FROM|JOIN)\s+[`"[]?([a-zA-Z_][a-zA-Z0-9_]*)[`"\]]?/gi;

function extractTableNamesFromSql(sql: string, kind: "write" | "read"): string[] {
  const names: string[] = [];
  if (!sql) return names;
  const re = kind === "write" ? SQL_WRITE_TABLE_RE : SQL_READ_TABLE_RE;
  re.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const t = m[1]?.trim().toLowerCase();
    if (t && !names.includes(t)) {
      names.push(t);
    }
  }
  return names;
}

function extractMutatedTables(statements: readonly PlannedSqliteStatement[]): Set<string> {
  const tables = new Set<string>();
  for (const st of statements) {
    if (st.op === "select" || st.op === "get" || st.op === "sql_query") continue;
    const rawTable = st.table?.trim().toLowerCase() ?? "";
    if (rawTable === OUTBOX_SENTINEL_TABLE) {
      tables.add("bw_outbox");
    } else if (rawTable) {
      tables.add(rawTable);
    }
    for (const parsed of extractTableNamesFromSql(st.sql, "write")) {
      tables.add(parsed);
    }
  }
  return tables;
}

function extractReadTables(statements: readonly PlannedSqliteStatement[]): Set<string> {
  const tables = new Set<string>();
  for (const st of statements) {
    if (st.op !== "select" && st.op !== "get" && st.op !== "sql_query") continue;
    const rawTable = st.table?.trim().toLowerCase() ?? "";
    if (rawTable && rawTable !== OUTBOX_SENTINEL_TABLE) {
      tables.add(rawTable);
    }
    for (const parsed of extractTableNamesFromSql(st.sql, "read")) {
      tables.add(parsed);
    }
  }
  return tables;
}

function isAllowedPreAsyncCommitTable(tableName: string, cfg: PrintedServiceConfig | null): boolean {
  const low = tableName.trim().toLowerCase();
  if (
    low === "bw_outbox" ||
    low.endsWith("_outbox") ||
    low.endsWith("_intent") ||
    low.endsWith("_intents")
  ) {
    return true;
  }
  const spec = cfg?.tables?.find((t) => t.name.toLowerCase() === low) as
    | (PrintedTableSpec & { compensation?: unknown; compensatable?: boolean })
    | undefined;
  if (!spec) return false;
  return Boolean(spec.compensation) || spec.compensatable === true;
}

function evalOutboxPolicyFallback(input: OutboxPolicyInput): OutboxPolicyOutput {
  const r = input.row;
  if (r.status === "in_flight" && input.expected_attempt === 0) {
    const expired = input.now_ms >= r.lease_expires_at;
    const exhaust = r.attempts >= r.max_attempts;
    return {
      apply: expired,
      next_status: expired ? (exhaust ? "dead_letter" : "pending") : "in_flight",
      next_attempt_at: input.now_ms,
      dead_lettered: expired && exhaust,
      reclaim_expired_lease: expired,
    };
  }
  if (r.status !== "in_flight" || r.attempts !== input.expected_attempt) {
    return {
      apply: false,
      next_status: r.status,
      next_attempt_at: r.next_attempt_at,
      dead_lettered: false,
      reclaim_expired_lease: false,
    };
  }
  if (input.delivery_ok) {
    return {
      apply: true,
      next_status: "delivered",
      next_attempt_at: input.now_ms,
      dead_lettered: false,
      reclaim_expired_lease: false,
    };
  }
  if (r.attempts >= r.max_attempts) {
    return {
      apply: true,
      next_status: "dead_letter",
      next_attempt_at: input.now_ms,
      dead_lettered: true,
      reclaim_expired_lease: false,
    };
  }
  const base = input.base_backoff_ms > 0 ? input.base_backoff_ms : 1000;
  const maxB = input.max_backoff_ms > 0 ? input.max_backoff_ms : 60_000;
  const exp = r.attempts > 1 ? r.attempts - 1 : 0;
  let delay = base;
  for (let k = 0; k < exp && delay < maxB; k++) {
    delay *= 2;
  }
  if (delay > maxB) delay = maxB;
  return {
    apply: true,
    next_status: "pending",
    next_attempt_at: input.now_ms + delay,
    dead_lettered: false,
    reclaim_expired_lease: false,
  };
}

interface TouchedWorkflowKey {
  readonly workflowId: string;
  readonly tenantId: string;
  readonly requestId: string;
  readonly recoveryState: string;
  readonly terminalStates: readonly string[];
}

interface MatchedWorkflowTransition {
  readonly wf: PrintedWorkflowSpec;
  readonly transition: PrintedWorkflowTransitionSpec;
}

interface ResolvedLocalWorkflowFault {
  readonly mode:
    | "crash_after_counter_increment"
    | "lost_response_after_commit"
    | "unrecognized_remote_outcome"
    | "transport_timeout";
  readonly crashAfterFault: boolean;
}

function unpackPackedPairsMap(bytes: Uint8Array | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!bytes || bytes.byteLength < 4) return map;
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let off = 0;
  while (off + 2 <= bytes.byteLength) {
    const klen = dv.getUint16(off, true);
    off += 2;
    if (off + klen + 2 > bytes.byteLength) break;
    const key = decoder.decode(bytes.subarray(off, off + klen)).toLowerCase();
    off += klen;
    const vlen = dv.getUint16(off, true);
    off += 2;
    if (off + vlen > bytes.byteLength) break;
    const val = decoder.decode(bytes.subarray(off, off + vlen));
    off += vlen;
    map.set(key, val);
  }
  return map;
}

function matchWorkflowActionPath(pattern: string, action: string): boolean {
  const normPat = normalizeEdgeActionPath(pattern);
  const normAct = normalizeEdgeActionPath(action);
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

function matchDeclaredWorkflowTransition(
  eff: ParsedEffectItem,
  workflows: ReadonlyArray<PrintedWorkflowSpec>,
  serviceDepsByBinding: Map<string, PrintedServiceDepSpec>,
  lookupCurState?: (wf: PrintedWorkflowSpec, transition: PrintedWorkflowTransitionSpec) => { state: string; exists: boolean } | null
): MatchedWorkflowTransition | null {
  const explicitWfId = typeof eff.payload.workflow_id === "string" ? eff.payload.workflow_id.trim() : "";
  const explicitTrId = typeof eff.payload.transition_id === "string" ? eff.payload.transition_id.trim() : "";
  if (explicitWfId && explicitTrId) {
    for (const wf of workflows) {
      if (wf.id !== explicitWfId) continue;
      const tr = wf.transitions.find((t) => t.id === explicitTrId);
      if (tr) return { wf, transition: tr };
    }
  }

  const dep = serviceDepsByBinding.get(eff.binding);
  const resolvedTargetService =
    typeof eff.payload.target_service === "string" && eff.payload.target_service.trim()
      ? eff.payload.target_service.trim()
      : dep?.service ?? "";
  const rawAction = typeof eff.payload.action === "string" ? eff.payload.action.trim() : "";
  const normAction = normalizeEdgeActionPath(rawAction) ?? rawAction;
  const effMethod =
    typeof eff.payload.method === "string" && eff.payload.method.trim()
      ? eff.payload.method.trim().toUpperCase()
      : eff.opcode === 1
        ? "GET"
        : "POST";

  const matches: MatchedWorkflowTransition[] = [];
  for (const wf of workflows) {
    for (const tr of wf.transitions) {
      if (tr.binding && tr.binding !== eff.binding) continue;
      if (tr.targetService && resolvedTargetService && tr.targetService !== resolvedTargetService) continue;
      if (tr.method && tr.method.toUpperCase() !== effMethod) continue;
      if (tr.pathPattern && matchWorkflowActionPath(tr.pathPattern, rawAction)) {
        matches.push({ wf, transition: tr });
        continue;
      }
      if (
        tr.targetRouteId &&
        (rawAction === tr.targetRouteId ||
          normAction === `/${tr.targetRouteId}` ||
          normAction.endsWith(`/${tr.targetRouteId}`) ||
          normAction.includes(`/${tr.targetRouteId}/`))
      ) {
        matches.push({ wf, transition: tr });
      }
    }
  }
  if (matches.length === 0) return null;
  if (matches.length === 1 || !lookupCurState) return matches[0]!;
  // Disambiguate multiple transitions sharing a callee route (e.g. lookup_seat vs lookup_commit)
  // using the effective post-crash persisted bw_workflow_instances state for (workflow_id, tenant_id, request_id).
  let fallbackInitialMatch: MatchedWorkflowTransition | null = null;
  let uncertainLookupMatch: MatchedWorkflowTransition | null = null;
  let activeInstanceCandidate: MatchedWorkflowTransition | null = null;
  for (const cand of matches) {
    const info = lookupCurState(cand.wf, cand.transition);
    if (!info) continue;
    if (info.exists) {
      if (!activeInstanceCandidate) activeInstanceCandidate = cand;
      if (cand.transition.from === info.state) {
        return cand;
      }
      if (
        !uncertainLookupMatch &&
        cand.transition.kind === "lookup" &&
        cand.wf.transitions.some(
          (t) => t.kind === "mutating" && t.from === info.state && t.outcomes["unknown"] === cand.transition.from
        )
      ) {
        uncertainLookupMatch = cand;
      }
    } else if (!fallbackInitialMatch && cand.transition.from === info.state) {
      fallbackInitialMatch = cand;
    }
  }
  if (uncertainLookupMatch) return uncertainLookupMatch;
  if (fallbackInitialMatch) return fallbackInitialMatch;
  // Never blindly execute an unrelated transition: route to the active instance (or first candidate)
  // so executeWorkflowTransitionRpc enforces curState === transition.from and fails closed with BW_RUNTIME_ILLEGAL_TRANSITION.
  return activeInstanceCandidate ?? matches[0]!;
}

function parseJsonObjectSafe(rawText: string): Record<string, unknown> | null {
  if (!rawText) return null;
  try {
    const parsed = JSON.parse(rawText);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // ignore malformed json
  }
  return null;
}

function resolveWorkflowRequestId(
  eff: ParsedEffectItem,
  req: ServiceDoRequest,
  transition: PrintedWorkflowTransitionSpec
): string {
  if (typeof eff.payload.request_id === "string" && eff.payload.request_id.trim()) {
    return eff.payload.request_id.trim();
  }
  const args =
    eff.payload.args && typeof eff.payload.args === "object" && !Array.isArray(eff.payload.args)
      ? (eff.payload.args as Record<string, unknown>)
      : null;
  if (args && typeof args.request_id === "string" && args.request_id.trim()) {
    return args.request_id.trim();
  }
  if (!req.isBinaryBody && req.bodyBytes.byteLength > 0) {
    const bodyObj = parseJsonObjectSafe(decoder.decode(req.bodyBytes));
    if (bodyObj && typeof bodyObj.request_id === "string" && bodyObj.request_id.trim()) {
      return bodyObj.request_id.trim();
    }
  }
  if (req.queryBytes.byteLength > 0) {
    const qMap = unpackPackedPairsMap(req.queryBytes);
    const qReq = qMap.get("request_id")?.trim();
    if (qReq) return qReq;
  }
  const rawAction = typeof eff.payload.action === "string" ? eff.payload.action.trim() : "";
  if (transition.pathPattern && rawAction) {
    const normPat = normalizeEdgeActionPath(transition.pathPattern);
    const normAct = normalizeEdgeActionPath(rawAction);
    if (normPat && normAct) {
      const pSegs = normPat.slice(1).split("/");
      const aSegs = normAct.slice(1).split("/");
      if (pSegs.length === aSegs.length) {
        const idx = pSegs.indexOf("{request_id}");
        if (idx >= 0 && aSegs[idx]) {
          try {
            return decodeURIComponent(aSegs[idx]!);
          } catch {
            return aSegs[idx]!;
          }
        }
      }
    }
  }
  if (req.idempotencyKey && req.idempotencyKey.trim()) {
    return req.idempotencyKey.trim();
  }
  return req.operationId || "default_req";
}

function resolveLocalDevWorkflowFault(
  req: ServiceDoRequest,
  env: PrintedServiceEnv,
  eff: ParsedEffectItem,
  transition: PrintedWorkflowTransitionSpec
): ResolvedLocalWorkflowFault | null {
  if (req.isLocalDev !== true) return null;
  const unpackedHeaders = unpackPackedPairsMap(req.headersBytes);
  const rawSources: string[] = [];
  if (typeof eff.payload.__bw22_fault === "string" && eff.payload.__bw22_fault.trim()) {
    rawSources.push(eff.payload.__bw22_fault.trim());
  }
  const hdrFault = unpackedHeaders.get("x-bw22-fault")?.trim();
  if (hdrFault) rawSources.push(hdrFault);
  if (typeof env["BW22_FAULT_MODE"] === "string" && env["BW22_FAULT_MODE"].trim()) {
    rawSources.push((env["BW22_FAULT_MODE"] as string).trim());
  }
  if (rawSources.length === 0) return null;

  const tokens = rawSources
    .join(",")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  let matchedMode: ResolvedLocalWorkflowFault["mode"] | null = null;
  let matchedCrash = false;

  for (const tok of tokens) {
    let targetTr: string | null = null;
    let rest = tok;
    const colonIdx = tok.indexOf(":");
    if (colonIdx > 0) {
      targetTr = tok.slice(0, colonIdx).trim();
      rest = tok.slice(colonIdx + 1).trim();
    }
    if (targetTr !== null && targetTr !== "*" && targetTr !== transition.id) {
      continue;
    }
    let crashAfterFault = false;
    if (rest.endsWith("+crash")) {
      crashAfterFault = true;
      rest = rest.slice(0, -"+crash".length).trim();
    } else if (rest === "lost_response_after_commit_and_crash") {
      crashAfterFault = true;
      rest = "lost_response_after_commit";
    }
    if (rest === "lost_response_after_commit") {
      if (targetTr === null && transition.id !== "commit") continue;
      matchedMode = "lost_response_after_commit";
      matchedCrash = matchedCrash || crashAfterFault;
    } else if (rest === "crash_after_counter_increment") {
      matchedMode = "crash_after_counter_increment";
      matchedCrash = true;
    } else if (rest === "unrecognized_remote_outcome") {
      matchedMode = "unrecognized_remote_outcome";
      matchedCrash = matchedCrash || crashAfterFault;
    } else if (rest === "transport_timeout") {
      matchedMode = "transport_timeout";
      matchedCrash = matchedCrash || crashAfterFault;
    }
  }
  return matchedMode ? { mode: matchedMode, crashAfterFault: matchedCrash } : null;
}

function unwrapWorkflowRpcResponse(
  out: BindingEffectResult
): {
  readonly isTransportFailure: boolean;
  readonly status: number;
  readonly payload: Record<string, unknown> | null;
  readonly envelope: Record<string, unknown> | null;
  readonly spanId?: string | undefined;
} {
  if (!out.ok) {
    const errText = decoder.decode(out.bodyBytes);
    const errObj = parseJsonObjectSafe(errText);
    const errSpan = typeof errObj?.span_id === "string" ? errObj.span_id : undefined;
    if (out.status >= 500 || out.status <= 0) {
      return {
        isTransportFailure: true,
        status: out.status > 0 ? out.status : 504,
        payload: null,
        envelope: errObj,
        ...(errSpan !== undefined ? { spanId: errSpan } : {}),
      };
    }
    let nestedPayload: Record<string, unknown> | null = null;
    if (errObj?.data && typeof errObj.data === "object" && !Array.isArray(errObj.data)) {
      nestedPayload = errObj.data as Record<string, unknown>;
    } else if (typeof errObj?.error === "string" && errObj.error.trim().startsWith("{")) {
      nestedPayload = parseJsonObjectSafe(errObj.error.trim());
    }
    return {
      isTransportFailure: false,
      status: out.status,
      payload: nestedPayload ?? errObj,
      envelope: errObj,
      ...(errSpan !== undefined ? { spanId: errSpan } : {}),
    };
  }

  const envObj = parseJsonObjectSafe(out.result);
  if (!envObj) {
    return { isTransportFailure: false, status: 200, payload: null, envelope: null };
  }
  const metaObj =
    envObj.meta && typeof envObj.meta === "object" && !Array.isArray(envObj.meta)
      ? (envObj.meta as Record<string, unknown>)
      : null;
  const spanId =
    typeof metaObj?.span_id === "string"
      ? metaObj.span_id
      : typeof envObj.span_id === "string"
        ? envObj.span_id
        : undefined;
  const rawStatus =
    typeof envObj.status === "number" && Number.isFinite(envObj.status) ? Math.trunc(envObj.status) : 200;
  if (rawStatus >= 500) {
    return {
      isTransportFailure: true,
      status: rawStatus,
      payload: null,
      envelope: envObj,
      ...(spanId !== undefined ? { spanId } : {}),
    };
  }
  if (envObj.data && typeof envObj.data === "object" && !Array.isArray(envObj.data)) {
    return {
      isTransportFailure: false,
      status: rawStatus,
      payload: envObj.data as Record<string, unknown>,
      envelope: envObj,
      ...(spanId !== undefined ? { spanId } : {}),
    };
  }
  if (envObj.ok === false && typeof envObj.error === "string" && envObj.error.trim().startsWith("{")) {
    const parsedErrPayload = parseJsonObjectSafe(envObj.error.trim());
    if (parsedErrPayload) {
      return {
        isTransportFailure: false,
        status: rawStatus,
        payload: parsedErrPayload,
        envelope: envObj,
        ...(spanId !== undefined ? { spanId } : {}),
      };
    }
  }
  return {
    isTransportFailure: false,
    status: rawStatus,
    payload: envObj,
    envelope: envObj,
    ...(spanId !== undefined ? { spanId } : {}),
  };
}

export class BwServiceDO extends DurableObject<PrintedServiceEnv> {
  private readonly sql: SqlStorage;
  private readonly keyedLocks = new Map<string, Promise<void>>();
  private readonly inFlightWorkflowAttemptIds = new Set<string>();

  constructor(ctx: DurableObjectState, env: PrintedServiceEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS bw_budgets (
        principal TEXT PRIMARY KEY,
        remaining INTEGER NOT NULL,
        reset_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bw_budgets_last_seen ON bw_budgets(last_seen);
      CREATE TABLE IF NOT EXISTS bw_idempotency (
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
        expires_at INTEGER NOT NULL,
        operation_id TEXT,
        lease_expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_bw_idemp_expires ON bw_idempotency(expires_at);
      CREATE TABLE IF NOT EXISTS bw_used_nonces (
        nonce TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bw_nonces_exp ON bw_used_nonces(expires_at);
      CREATE TABLE IF NOT EXISTS bw_dev_vectors (
        binding TEXT NOT NULL,
        vec_id TEXT NOT NULL,
        vec_json TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        PRIMARY KEY (binding, vec_id)
      );
      CREATE TABLE IF NOT EXISTS bw_effect_journal (
        operation_id TEXT PRIMARY KEY,
        trace_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        route_index INTEGER NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        effects_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bw_effect_journal_trace ON bw_effect_journal(trace_id);
      CREATE INDEX IF NOT EXISTS idx_bw_effect_journal_status ON bw_effect_journal(status, updated_at);
      CREATE TABLE IF NOT EXISTS bw_outbox (
        id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        event_name TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        lease_expires_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        max_attempts INTEGER NOT NULL DEFAULT 5
      );
      CREATE INDEX IF NOT EXISTS idx_bw_outbox_status ON bw_outbox(status, created_at);
      CREATE INDEX IF NOT EXISTS idx_bw_outbox_op ON bw_outbox(operation_id);
      CREATE TABLE IF NOT EXISTS bw_workflow_instances (
        workflow_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        state TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        mutating_attempts INTEGER NOT NULL DEFAULT 0,
        lookup_attempts INTEGER NOT NULL DEFAULT 0,
        result_json TEXT,
        last_transition_id TEXT,
        last_outcome TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (workflow_id, tenant_id, request_id)
      );
      CREATE INDEX IF NOT EXISTS idx_bw_wf_state ON bw_workflow_instances(workflow_id, state, updated_at);
      CREATE TABLE IF NOT EXISTS bw_workflow_attempts (
        id TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        transition_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        attempt_no INTEGER NOT NULL,
        from_state TEXT NOT NULL,
        to_state TEXT,
        outcome TEXT,
        span_id TEXT NOT NULL,
        operation_id TEXT NOT NULL,
        trace_id TEXT NOT NULL,
        contract_error TEXT,
        created_at INTEGER NOT NULL,
        completed_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_bw_wf_attempts_key ON bw_workflow_attempts(workflow_id, tenant_id, request_id, attempt_no);
      CREATE TABLE IF NOT EXISTS bw_workflow_reviews (
        correlation_key TEXT PRIMARY KEY,
        workflow_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        owner TEXT NOT NULL,
        reason TEXT NOT NULL,
        prior_state TEXT NOT NULL,
        mutating_attempts INTEGER NOT NULL,
        lookup_attempts INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
    this.ensureColumn("bw_idempotency", "operation_id", "TEXT");
    this.ensureColumn("bw_idempotency", "lease_expires_at", "INTEGER");
    this.ensureColumn("bw_outbox", "next_attempt_at", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("bw_outbox", "lease_expires_at", "INTEGER NOT NULL DEFAULT 0");
    this.ensureColumn("bw_outbox", "last_error", "TEXT");
    this.ensureColumn("bw_outbox", "max_attempts", "INTEGER NOT NULL DEFAULT 5");
    this.sql.exec("CREATE INDEX IF NOT EXISTS idx_bw_outbox_due ON bw_outbox(status, next_attempt_at)");
  }

  private ensureColumn(table: string, column: string, definition: string): void {
    const cols = this.sql.exec(`PRAGMA table_info(${table})`).toArray() as Array<{ name?: string }>;
    if (!cols.some((c) => c.name === column)) {
      this.sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  private evalOutboxPolicyStep(input: OutboxPolicyInput): OutboxPolicyOutput {
    const kernel = getKernel() as PrintedWasmKernel & {
      serviceOutboxPolicyStep?: (inp: OutboxPolicyInput) => OutboxPolicyOutput;
      outboxPolicy?: (inp: OutboxPolicyInput) => OutboxPolicyOutput;
    };
    if (typeof kernel.serviceOutboxPolicyStep === "function") {
      return kernel.serviceOutboxPolicyStep(input);
    }
    if (typeof kernel.outboxPolicy === "function") {
      return kernel.outboxPolicy(input);
    }
    return evalOutboxPolicyFallback(input);
  }

  private async scheduleAlarmIfEarlier(targetAtMs: number): Promise<void> {
    const storage = this.ctx?.storage as
      | {
          getAlarm?: () => Promise<number | null>;
          setAlarm?: (scheduledTime: number | Date) => Promise<void>;
        }
      | undefined;
    if (!storage || typeof storage.setAlarm !== "function") return;
    try {
      const clamped = Math.max(Date.now() + 50, Math.trunc(targetAtMs));
      if (typeof storage.getAlarm === "function") {
        const existing = await storage.getAlarm();
        if (typeof existing === "number" && existing > 0 && existing <= clamped) {
          return;
        }
      }
      await storage.setAlarm(clamped);
    } catch {
      // ignore missing/unsupported alarm API in Node unit shims
    }
  }

  private getNextAlarmCandidateMs(includeReconciliation: boolean): number | null {
    const outPending = this.sql
      .exec("SELECT MIN(next_attempt_at) AS next_at FROM bw_outbox WHERE status = 'pending'")
      .toArray()[0] as { next_at?: number | null } | undefined;
    const outFlight = this.sql
      .exec("SELECT MIN(lease_expires_at) AS next_at FROM bw_outbox WHERE status = 'in_flight' AND lease_expires_at > 0")
      .toArray()[0] as { next_at?: number | null } | undefined;
    const candidates: number[] = [];
    if (outPending?.next_at !== null && outPending?.next_at !== undefined) {
      candidates.push(Number(outPending.next_at));
    }
    if (outFlight?.next_at !== null && outFlight?.next_at !== undefined) {
      candidates.push(Number(outFlight.next_at));
    }
    if (includeReconciliation && candidates.length === 0) {
      const reconRow = this.sql
        .exec("SELECT MIN(updated_at) AS min_ts FROM bw_effect_journal WHERE status = 'pending_reconciliation'")
        .toArray()[0] as { min_ts?: number | null } | undefined;
      if (reconRow?.min_ts !== null && reconRow?.min_ts !== undefined) {
        candidates.push(Date.now() + 60_000);
      }
    }
    return candidates.length > 0 ? Math.min(...candidates) : null;
  }

  private async maybeSchedulePendingAlarm(includeReconciliation = true): Promise<void> {
    const nextAt = this.getNextAlarmCandidateMs(includeReconciliation);
    if (nextAt !== null) {
      await this.scheduleAlarmIfEarlier(nextAt);
    }
  }

  /**
   * Prune expired and excess terminal workflow instances (plus their attempt rows)
   * and bounded historical review records so BwServiceDO SQLite stays bounded.
   * Never deletes active or recovery-state instances.
   */
  private pruneWorkflowTablesSync(now: number, cfg: PrintedServiceConfig | null): void {
    const retentionCutoff = now - DEFAULT_IDEMPOTENCY_TTL_MS;
    const workflows = cfg?.workflows ?? [];
    for (const wf of workflows) {
      const prunableStates = (wf.terminal ?? []).filter((s) => s !== wf.recovery);
      if (prunableStates.length === 0) continue;
      const placeholders = prunableStates.map(() => "?").join(", ");

      // 1. Delete expired terminal non-recovery instances and their attempt rows
      const expired = this.sql
        .exec(
          `SELECT tenant_id, request_id FROM bw_workflow_instances
           WHERE workflow_id = ? AND state IN (${placeholders}) AND updated_at <= ?
           ORDER BY updated_at ASC LIMIT 128`,
          wf.id,
          ...prunableStates,
          retentionCutoff
        )
        .toArray() as Array<{ tenant_id: string; request_id: string }>;
      for (const row of expired) {
        this.sql.exec(
          "DELETE FROM bw_workflow_attempts WHERE workflow_id = ? AND tenant_id = ? AND request_id = ?",
          wf.id,
          row.tenant_id,
          row.request_id
        );
        this.sql.exec(
          "DELETE FROM bw_workflow_instances WHERE workflow_id = ? AND tenant_id = ? AND request_id = ?",
          wf.id,
          row.tenant_id,
          row.request_id
        );
      }

      // 2. Enforce cap (4096) on terminal non-recovery instances per workflow
      const termCnt = (
        this.sql
          .exec(
            `SELECT COUNT(*) AS cnt FROM bw_workflow_instances
             WHERE workflow_id = ? AND state IN (${placeholders})`,
            wf.id,
            ...prunableStates
          )
          .toArray()[0] as { cnt: number } | undefined
      )?.cnt;
      if (typeof termCnt === "number" && termCnt > 4096) {
        const excess = this.sql
          .exec(
            `SELECT tenant_id, request_id FROM bw_workflow_instances
             WHERE workflow_id = ? AND state IN (${placeholders})
             ORDER BY updated_at ASC LIMIT 128`,
            wf.id,
            ...prunableStates
          )
          .toArray() as Array<{ tenant_id: string; request_id: string }>;
        for (const row of excess) {
          this.sql.exec(
            "DELETE FROM bw_workflow_attempts WHERE workflow_id = ? AND tenant_id = ? AND request_id = ?",
            wf.id,
            row.tenant_id,
            row.request_id
          );
          this.sql.exec(
            "DELETE FROM bw_workflow_instances WHERE workflow_id = ? AND tenant_id = ? AND request_id = ?",
            wf.id,
            row.tenant_id,
            row.request_id
          );
        }
      }
    }

    // 3. Bound bw_workflow_reviews (7-day TTL + 4096-row cap)
    const reviewCutoff = now - 7 * 24 * 60 * 60 * 1000;
    this.sql.exec("DELETE FROM bw_workflow_reviews WHERE created_at <= ?", reviewCutoff);
    const reviewCnt = (
      this.sql.exec("SELECT COUNT(*) AS cnt FROM bw_workflow_reviews").toArray()[0] as
        | { cnt: number }
        | undefined
    )?.cnt;
    if (typeof reviewCnt === "number" && reviewCnt > 4096) {
      this.sql.exec(
        "DELETE FROM bw_workflow_reviews WHERE correlation_key IN (SELECT correlation_key FROM bw_workflow_reviews ORDER BY created_at ASC LIMIT 128)"
      );
    }
  }

  /**
   * Built-in durable outbox & reconciliation pump driven by Cloudflare DO alarms.
   * Uses Blood `eval_service_policy` `op == 3u8` for lease fencing, exponential backoff,
   * max_attempts exhaustion, and dead-letter transitions.
   */
  async alarm(): Promise<void> {
    const now = Date.now();
    const outboxLeaseMs = PROTOCOL.DEFAULT_IDEMPOTENCY_LEASE_MS;
    const baseBackoffMs = 1000;
    const maxBackoffMs = 60_000;

    type OutboxClaimRow = {
      id: string;
      operation_id: string;
      trace_id: string;
      tenant_id: string;
      event_name: string;
      payload_json: string;
      status: string;
      attempts: number;
      max_attempts: number;
      next_attempt_at: number;
      lease_expires_at: number;
    };

    const claimed = this.ctx.storage.transactionSync((): Array<{ row: OutboxClaimRow; attempt: number; leaseExpiresAt: number }> => {
      // 1. Reclaim expired in_flight rows via Blood outbox policy
      const inflightRows = this.sql
        .exec(
          "SELECT id, operation_id, trace_id, tenant_id, event_name, payload_json, status, attempts, max_attempts, next_attempt_at, lease_expires_at FROM bw_outbox WHERE status = 'in_flight' AND lease_expires_at <= ?",
          now
        )
        .toArray() as OutboxClaimRow[];
      for (const row of inflightRows) {
        const pol = this.evalOutboxPolicyStep({
          now_ms: now,
          row: {
            seq: 0,
            status: row.status,
            attempts: Number(row.attempts),
            max_attempts: Number(row.max_attempts || 5),
            lease_expires_at: Number(row.lease_expires_at || 0),
            next_attempt_at: Number(row.next_attempt_at || 0),
          },
          expected_attempt: 0,
          delivery_ok: false,
          base_backoff_ms: baseBackoffMs,
          max_backoff_ms: maxBackoffMs,
        });
        if (pol.apply) {
          const nextSt = pol.dead_lettered || pol.next_status === "failed" || pol.next_status === "dead_letter" ? "dead_letter" : "pending";
          this.sql.exec(
            "UPDATE bw_outbox SET status = ?, next_attempt_at = ?, lease_expires_at = 0, last_error = ? WHERE id = ? AND status = 'in_flight'",
            nextSt,
            pol.next_attempt_at,
            nextSt === "dead_letter" ? "lease_expired_max_attempts" : "lease_expired_reclaimed",
            row.id
          );
        }
      }

      // 2. Claim due pending rows
      const dueRows = this.sql
        .exec(
          "SELECT id, operation_id, trace_id, tenant_id, event_name, payload_json, status, attempts, max_attempts, next_attempt_at, lease_expires_at FROM bw_outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY created_at ASC LIMIT 25",
          now
        )
        .toArray() as OutboxClaimRow[];
      const batch: Array<{ row: OutboxClaimRow; attempt: number; leaseExpiresAt: number }> = [];
      for (const row of dueRows) {
        const nextAttempt = Number(row.attempts || 0) + 1;
        const leaseExpiresAt = now + outboxLeaseMs;
        this.sql.exec(
          "UPDATE bw_outbox SET status = 'in_flight', attempts = ?, lease_expires_at = ?, next_attempt_at = ? WHERE id = ? AND status = 'pending'",
          nextAttempt,
          leaseExpiresAt,
          leaseExpiresAt,
          row.id
        );
        batch.push({ row, attempt: nextAttempt, leaseExpiresAt });
      }
      // 3. Prune expired delivered outbox & committed journal rows (keep pending/in_flight/dead_letter/pending_reconciliation)
      const retentionCutoff = now - DEFAULT_IDEMPOTENCY_TTL_MS;
      this.sql.exec(
        "DELETE FROM bw_outbox WHERE status = 'delivered' AND delivered_at IS NOT NULL AND delivered_at <= ?",
        retentionCutoff
      );
      this.sql.exec(
        "DELETE FROM bw_effect_journal WHERE status = 'committed' AND updated_at <= ?",
        retentionCutoff
      );
      this.pruneWorkflowTablesSync(now, registeredServiceConfig);
      return batch;
    });

    const cfg = registeredServiceConfig;
    const queueBindings = (cfg?.bindings ?? []).filter((b) => b.kind === "queue");
    const serviceDeps = cfg?.serviceDeps ?? [];

    for (const item of claimed) {
      const { row, attempt, leaseExpiresAt } = item;
      const dedupKey = `outbox:${row.id}`;
      let parsedPayload: unknown = {};
      try {
        parsedPayload = JSON.parse(row.payload_json || "{}");
      } catch {
        parsedPayload = { raw: row.payload_json };
      }

      let deliveryOk = false;
      let errMsg = "";
      try {
        let dispatched = false;
        // Prefer configured Queue binding
        for (const qb of queueBindings) {
          const bindingObj = this.env[qb.name] as { send?: (msg: unknown) => Promise<void> } | undefined;
          if (bindingObj && typeof bindingObj.send === "function") {
            dispatched = true;
            await bindingObj.send({
              id: dedupKey,
              dedup_key: dedupKey,
              event_name: row.event_name,
              operation_id: row.operation_id,
              trace_id: row.trace_id,
              tenant_id: row.tenant_id,
              payload: parsedPayload,
            });
            deliveryOk = true;
            break;
          }
        }
        // Fallback to configured RPC binding
        if (!dispatched) {
          for (const dep of serviceDeps) {
            const peer = this.env[dep.binding] as
              | {
                  deliverOutbox?: (msg: Record<string, unknown>) => Promise<{ ok?: boolean; error?: string }>;
                  invokeCapability?: (token: string, action: string, args: Record<string, unknown>) => Promise<{ ok?: boolean; error?: string }>;
                }
              | undefined;
            if (peer && typeof peer.deliverOutbox === "function") {
              dispatched = true;
              const r = await peer.deliverOutbox({
                id: dedupKey,
                dedup_key: dedupKey,
                event_name: row.event_name,
                operation_id: row.operation_id,
                trace_id: row.trace_id,
                tenant_id: row.tenant_id,
                payload: parsedPayload,
              });
              deliveryOk = Boolean(r && r.ok !== false);
              if (!deliveryOk) errMsg = r?.error || "outbox_rpc_rejected";
              break;
            }
          }
        }
        if (!dispatched) {
          errMsg = "OUTBOX_DELIVERY_BINDING_UNAVAILABLE";
        }
      } catch (err) {
        deliveryOk = false;
        errMsg = err instanceof Error ? err.message : String(err);
      }

      const doneAt = Date.now();
      this.ctx.storage.transactionSync(() => {
        const cur = this.sql
          .exec("SELECT status, attempts, max_attempts, lease_expires_at, next_attempt_at FROM bw_outbox WHERE id = ?", row.id)
          .toArray()[0] as
          | { status: string; attempts: number; max_attempts: number; lease_expires_at: number; next_attempt_at: number }
          | undefined;
        if (!cur) return;
        const pol = this.evalOutboxPolicyStep({
          now_ms: doneAt,
          row: {
            seq: 0,
            status: String(cur.status),
            attempts: Number(cur.attempts),
            max_attempts: Number(cur.max_attempts || 5),
            lease_expires_at: Number(cur.lease_expires_at || leaseExpiresAt),
            next_attempt_at: Number(cur.next_attempt_at || leaseExpiresAt),
          },
          expected_attempt: attempt,
          delivery_ok: deliveryOk,
          base_backoff_ms: baseBackoffMs,
          max_backoff_ms: maxBackoffMs,
        });
        if (!pol.apply) return;
        if (pol.next_status === "delivered") {
          this.sql.exec(
            "UPDATE bw_outbox SET status = 'delivered', delivered_at = ?, lease_expires_at = 0, last_error = NULL WHERE id = ? AND status = 'in_flight' AND attempts = ?",
            doneAt,
            row.id,
            attempt
          );
        } else if (pol.dead_lettered || pol.next_status === "dead_letter" || pol.next_status === "failed") {
          this.sql.exec(
            "UPDATE bw_outbox SET status = 'dead_letter', next_attempt_at = ?, lease_expires_at = 0, last_error = ? WHERE id = ? AND status = 'in_flight' AND attempts = ?",
            pol.next_attempt_at,
            errMsg.slice(0, 256) || "max_attempts_exceeded",
            row.id,
            attempt
          );
        } else {
          this.sql.exec(
            "UPDATE bw_outbox SET status = 'pending', next_attempt_at = ?, lease_expires_at = 0, last_error = ? WHERE id = ? AND status = 'in_flight' AND attempts = ?",
            pol.next_attempt_at,
            errMsg.slice(0, 256) || "delivery_failed",
            row.id,
            attempt
          );
        }
      });
    }

    // Re-arm alarm if pending or in_flight outbox rows remain (avoid spinning on idle reconciliation rows)
    await this.maybeSchedulePendingAlarm(false);
  }

  /** Local observer inspection endpoint helper (only exposed via GET /__bw/journal in local dev). */
  inspectJournal(): ServiceJournalSnapshot {
    const effectJournal = this.sql
      .exec(
        "SELECT operation_id, trace_id, tenant_id, route_index, mode, status, effects_json, created_at, updated_at FROM bw_effect_journal ORDER BY updated_at DESC LIMIT 200"
      )
      .toArray() as Array<Record<string, unknown>>;
    const outbox = this.sql
      .exec(
        "SELECT id, operation_id, trace_id, tenant_id, event_name, payload_json, status, attempts, created_at, delivered_at FROM bw_outbox ORDER BY created_at DESC LIMIT 200"
      )
      .toArray() as Array<Record<string, unknown>>;
    const idempRow = this.sql
      .exec("SELECT COUNT(*) AS cnt FROM bw_idempotency")
      .toArray()[0] as { cnt?: number } | undefined;
    const budgets = this.sql
      .exec("SELECT principal, remaining, reset_at, last_seen FROM bw_budgets ORDER BY last_seen DESC LIMIT 200")
      .toArray() as Array<Record<string, unknown>>;
    const workflowInstances = this.sql
      .exec(
        "SELECT workflow_id, tenant_id, request_id, state, payload_hash, mutating_attempts, lookup_attempts, result_json, last_transition_id, last_outcome, created_at, updated_at FROM bw_workflow_instances ORDER BY created_at ASC, updated_at ASC LIMIT 500"
      )
      .toArray() as Array<Record<string, unknown>>;
    const workflowAttempts = this.sql
      .exec(
        "SELECT id, workflow_id, tenant_id, request_id, transition_id, kind, attempt_no, from_state, to_state, outcome, span_id, operation_id, trace_id, contract_error, created_at, completed_at FROM bw_workflow_attempts ORDER BY created_at ASC, attempt_no ASC LIMIT 500"
      )
      .toArray() as Array<Record<string, unknown>>;
    const workflowReviews = this.sql
      .exec(
        "SELECT correlation_key, workflow_id, tenant_id, request_id, owner, reason, prior_state, mutating_attempts, lookup_attempts, created_at FROM bw_workflow_reviews ORDER BY created_at ASC LIMIT 500"
      )
      .toArray() as Array<Record<string, unknown>>;
    const tables: Record<string, Array<Record<string, unknown>>> = {};
    const declaredTables = registeredServiceConfig?.tables ?? [];
    for (const tbl of declaredTables) {
      if ((tbl.scope === "do" || tbl.scope === "shard") && /^[a-z][a-z0-9_]{0,62}$/.test(tbl.name)) {
        const exists = this.sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1", tbl.name)
          .toArray();
        tables[tbl.name] =
          exists.length > 0
            ? (this.sql.exec(`SELECT * FROM ${tbl.name} LIMIT 500`).toArray() as Array<Record<string, unknown>>)
            : [];
      }
    }
    return {
      effectJournal,
      outbox,
      idempotencyCount: Number(idempRow?.cnt ?? 0),
      budgets,
      workflowInstances,
      workflowAttempts,
      workflowReviews,
      tables,
    };
  }

  /** Atomically consumes a single-use nonce (e.g., OAuth 2.1 `dac1.` authorization code `jti`). */
  consumeNonce(nonce: string, expMs: number): boolean {
    const now = Date.now();
    return this.ctx.storage.transactionSync(() => this.checkAndRecordNonceSync(nonce, expMs, now));
  }

  private makeSqlDriverContext(hasPriorLocalWrite = false): ServiceSqlDriverContext {
    const cfg = registeredServiceConfig;
    return {
      env: this.env,
      sql: this.sql,
      transactionSync: (fn) => this.ctx.storage.transactionSync(fn),
      config: cfg,
      schemaBytes: cfg ? getCompiledConfigRegexes(cfg).schemaBytes : EMPTY_SCHEMA_BYTES,
      kernel: getKernel(),
      hasPriorLocalWrite,
    };
  }

  private parseAndValidateEffects(
    rawBytes: Uint8Array,
    req: ServiceDoRequest,
    approvalVerified: boolean
  ): { ok: true; effects: ParsedEffectItem[]; requiresAsync: boolean } | { ok: false; status: number; bodyBytes: Uint8Array } {
    const sqlCtx = registeredSqlDriver ? this.makeSqlDriverContext() : null;
    return parseAndValidateServiceEffects(rawBytes, req, approvalVerified, this.env, registeredServiceConfig, sqlCtx);
  }

  private planEffectPhase(
    rawBatchBytes: Uint8Array,
    step: number,
    req: ServiceDoRequest,
    approvalVerified: boolean,
    effects: ParsedEffectItem[],
    requiresAsync: boolean,
    resolvedShard: string | null,
    hasPriorLocalWrite = false
  ): SqlPlanPhase {
    const ungroundedDeny = checkUngroundedStep0ExternalMutation(
      step,
      effects,
      req,
      registeredServiceConfig,
      hasPriorLocalWrite
    );
    if (ungroundedDeny) return ungroundedDeny;
    if (registeredSqlDriver) {
      return registeredSqlDriver.planSqlPhase(
        rawBatchBytes,
        step,
        req,
        approvalVerified,
        effects,
        requiresAsync,
        resolvedShard,
        this.makeSqlDriverContext(hasPriorLocalWrite)
      );
    }
    if (effects.some((e) => e.domain === 1)) {
      return {
        kind: "deny",
        status: PROTOCOL.FORBIDDEN,
        code: PROTOCOL.ERRORS.CAP_BINDING_DENIED,
        errorBodyJson: JSON.stringify({
          error: "SQL driver not enabled for this service",
          code: PROTOCOL.ERRORS.CAP_BINDING_DENIED,
        }),
      };
    }
    return { kind: "async_io", effectsCount: effects.length };
  }

  private verifyWorkflowResponseBoundarySync(
    req: ServiceDoRequest,
    res: { status: number; bodyBytes: Uint8Array; routeIndex: number },
    tenantId: string,
    touchedWorkflowKeys: readonly TouchedWorkflowKey[],
    nowMs: number
  ): { status: number; code: string; errorBodyJson: string } | null {
    const cfg = registeredServiceConfig;
    const workflows = cfg?.workflows;
    if (!workflows || workflows.length === 0 || req.dryRun || Boolean(req.simulate)) {
      return null;
    }

    const bodyText = res.bodyBytes.byteLength > 0 ? decoder.decode(res.bodyBytes) : "";
    const respObj = parseJsonObjectSafe(bodyText);

    if (res.status === 200 || res.status === 201) {
      for (const tk of touchedWorkflowKeys) {
        const rows = this.sql
          .exec(
            "SELECT state FROM bw_workflow_instances WHERE workflow_id = ? AND tenant_id = ? AND request_id = ? LIMIT 1",
            tk.workflowId,
            tk.tenantId,
            tk.requestId
          )
          .toArray() as Array<{ state?: string }>;
        const curState = rows[0]?.state ?? "";
        if (!curState || curState === tk.recoveryState || !tk.terminalStates.includes(curState)) {
          return {
            status: PROTOCOL.INTERNAL_ERROR,
            code: "BW_RUNTIME_UNFINISHED_WORKFLOW",
            errorBodyJson: JSON.stringify({
              error: `Workflow '${tk.workflowId}' key (${tk.tenantId}, ${tk.requestId}) finished with HTTP ${res.status} while durable workflow state is '${curState || "missing"}'`,
              code: "BW_RUNTIME_UNFINISHED_WORKFLOW",
              workflow_id: tk.workflowId,
              tenant_id: tk.tenantId,
              request_id: tk.requestId,
              state: curState || "missing",
            }),
          };
        }
        if (respObj && typeof respObj.outcome === "string" && respObj.outcome !== curState) {
          return {
            status: PROTOCOL.INTERNAL_ERROR,
            code: "BW_RUNTIME_UNFINISHED_WORKFLOW",
            errorBodyJson: JSON.stringify({
              error: `Workflow '${tk.workflowId}' response outcome '${respObj.outcome}' disagrees with durable workflow state '${curState}'`,
              code: "BW_RUNTIME_UNFINISHED_WORKFLOW",
              workflow_id: tk.workflowId,
              tenant_id: tk.tenantId,
              request_id: tk.requestId,
              state: curState,
              reported_outcome: respObj.outcome,
            }),
          };
        }
      }

      if (touchedWorkflowKeys.length === 0 && respObj && respObj.outcome === "committed") {
        const reqBodyObj = !req.isBinaryBody && req.bodyBytes.byteLength > 0 ? parseJsonObjectSafe(decoder.decode(req.bodyBytes)) : null;
        const candidateReqId =
          (typeof respObj.request_id === "string" && respObj.request_id.trim()) ||
          (reqBodyObj && typeof reqBodyObj.request_id === "string" && reqBodyObj.request_id.trim()) ||
          req.idempotencyKey?.trim() ||
          "";
        if (candidateReqId) {
          let hasCommittedRow = false;
          for (const wf of workflows) {
            const rows = this.sql
              .exec(
                "SELECT state FROM bw_workflow_instances WHERE workflow_id = ? AND tenant_id = ? AND request_id = ? LIMIT 1",
                wf.id,
                tenantId,
                candidateReqId
              )
              .toArray() as Array<{ state?: string }>;
            if (rows[0]?.state === "committed") {
              hasCommittedRow = true;
              break;
            }
          }
          if (!hasCommittedRow) {
            return {
              status: PROTOCOL.INTERNAL_ERROR,
              code: "BW_RUNTIME_UNFINISHED_WORKFLOW",
              errorBodyJson: JSON.stringify({
                error: `Handler returned HTTP ${res.status} outcome='committed' for (${tenantId}, ${candidateReqId}) without a durable 'committed' workflow state`,
                code: "BW_RUNTIME_UNFINISHED_WORKFLOW",
                tenant_id: tenantId,
                request_id: candidateReqId,
              }),
            };
          }
        }
      }
    }

    if (res.status < 500 && touchedWorkflowKeys.length > 0 && bodyText) {
      for (const tk of touchedWorkflowKeys) {
        this.sql.exec(
          "UPDATE bw_workflow_instances SET result_json = ?, updated_at = ? WHERE workflow_id = ? AND tenant_id = ? AND request_id = ? AND (state = ? OR state IN (" +
            tk.terminalStates.map(() => "?").join(",") +
            "))",
          bodyText,
          nowMs,
          tk.workflowId,
          tk.tenantId,
          tk.requestId,
          tk.recoveryState,
          ...tk.terminalStates
        );
      }
    }

    return null;
  }

  private async executeWorkflowTransitionRpc(
    matched: MatchedWorkflowTransition,
    eff: ParsedEffectItem,
    driver: BindingDriverFn,
    driverCtx: BindingDriverContext,
    req: ServiceDoRequest,
    traceId: string,
    operationId: string,
    touchedWorkflowKeys?: TouchedWorkflowKey[]
  ): Promise<BindingEffectResult> {
    const { wf, transition } = matched;
    const trustedTenant = deriveTrustedTenantId(req);
    const argsObj =
      eff.payload.args && typeof eff.payload.args === "object" && !Array.isArray(eff.payload.args)
        ? (eff.payload.args as Record<string, unknown>)
        : null;
    const explicitTenant =
      (typeof eff.payload.tenant_id === "string" && eff.payload.tenant_id.trim()) ||
      (argsObj && typeof argsObj.tenant_id === "string" && argsObj.tenant_id.trim()) ||
      "";
    if (explicitTenant && trustedTenant !== "global" && explicitTenant !== trustedTenant) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        bodyBytes: encoder.encode(
          JSON.stringify({
            error: `Workflow transition '${transition.id}' tenant_id '${explicitTenant}' mismatches trusted tenant '${trustedTenant}'`,
            code: PROTOCOL.ERRORS.TENANT_OWNERSHIP_VIOLATION,
          })
        ),
      };
    }
    const tenantId = trustedTenant !== "global" ? trustedTenant : explicitTenant || "global";
    const requestId = resolveWorkflowRequestId(eff, req, transition);
    const explicitHash =
      (typeof eff.payload.payload_hash === "string" && eff.payload.payload_hash.trim()) ||
      (argsObj && typeof argsObj.payload_hash === "string" && argsObj.payload_hash.trim()) ||
      req.canonicalRequestHash ||
      "";
    const payloadHash = explicitHash || (await sha256BytesHexLocal(req.bodyBytes));

    if (
      touchedWorkflowKeys &&
      !touchedWorkflowKeys.some(
        (k) => k.workflowId === wf.id && k.tenantId === tenantId && k.requestId === requestId
      )
    ) {
      touchedWorkflowKeys.push({
        workflowId: wf.id,
        tenantId,
        requestId,
        recoveryState: wf.recovery,
        terminalStates: wf.terminal,
      });
    }

    const unpackedHeaders = req.isLocalDev ? unpackPackedPairsMap(req.headersBytes) : null;
    const localRetrySpan =
      req.isLocalDev && unpackedHeaders ? unpackedHeaders.get("x-bw22-retry-span")?.trim() : undefined;
    const preSpanId =
      (typeof eff.payload.span_id === "string" && eff.payload.span_id.trim() && SAFE_TRACE_IDENT_RE.test(eff.payload.span_id.trim())
        ? eff.payload.span_id.trim()
        : undefined) ??
      (localRetrySpan && SAFE_TRACE_IDENT_RE.test(localRetrySpan) ? localRetrySpan : undefined) ??
      `sp_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

    const maxMutating = wf.maxMutatingAttempts > 0 ? wf.maxMutatingAttempts : 3;
    const maxLookup = wf.maxLookupAttempts > 0 ? wf.maxLookupAttempts : 2;
    const correlationKey = `${wf.id}:${tenantId}:${requestId}`;
    const wfLockKey = `wf:${wf.id}\n${tenantId}\n${requestId}`;
    const attemptId = `att_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

    const prevWfLock = this.keyedLocks.get(wfLockKey);
    let releaseWfLock!: () => void;
    const myWfLock = new Promise<void>((resolve) => {
      releaseWfLock = resolve;
    });
    this.keyedLocks.set(wfLockKey, myWfLock);
    if (prevWfLock) {
      await prevWfLock;
    }

    try {
      const preNow = Date.now();

      type PreDispatchDecision =
        | { kind: "proceed"; attemptNo: number; fromState: string }
        | { kind: "budget_exhausted"; resultJson: string }
        | { kind: "illegal_transition"; status: number; bodyJson: string };

      const preDecision = this.ctx.storage.transactionSync((): PreDispatchDecision => {
        type InstanceRow = {
          state: string;
          payload_hash: string;
          mutating_attempts: number;
          lookup_attempts: number;
        };
        const existingRows = this.sql
          .exec(
            "SELECT state, payload_hash, mutating_attempts, lookup_attempts FROM bw_workflow_instances WHERE workflow_id = ? AND tenant_id = ? AND request_id = ? LIMIT 1",
            wf.id,
            tenantId,
            requestId
          )
          .toArray() as InstanceRow[];

        let curState: string;
        let mutAttempts: number;
        let lookAttempts: number;

        if (existingRows.length === 0) {
          curState = wf.initial;
          mutAttempts = 0;
          lookAttempts = 0;
          this.sql.exec(
            `INSERT INTO bw_workflow_instances
             (workflow_id, tenant_id, request_id, state, payload_hash, mutating_attempts, lookup_attempts, result_json, last_transition_id, last_outcome, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, 0, 0, NULL, NULL, NULL, ?, ?)`,
            wf.id,
            tenantId,
            requestId,
            curState,
            payloadHash,
            preNow,
            preNow
          );
        } else {
          const inst = existingRows[0]!;
          curState = String(inst.state);
          mutAttempts = Number(inst.mutating_attempts || 0);
          lookAttempts = Number(inst.lookup_attempts || 0);

          // Finalize ONLY dangling attempts from a prior isolate crash (never an active in-flight attempt in this isolate)
          const danglingRows = (
            this.sql
              .exec(
                "SELECT id, transition_id, kind, from_state FROM bw_workflow_attempts WHERE workflow_id = ? AND tenant_id = ? AND request_id = ? AND completed_at IS NULL ORDER BY attempt_no ASC",
                wf.id,
                tenantId,
                requestId
              )
              .toArray() as Array<{ id: string; transition_id: string; kind: string; from_state: string }>
          ).filter((d) => !this.inFlightWorkflowAttemptIds.has(d.id));
          if (danglingRows.length > 0 && !wf.terminal.includes(curState) && curState !== wf.recovery) {
            for (const d of danglingRows) {
              const dTr = wf.transitions.find((t) => t.id === d.transition_id);
              const crashNextState =
                d.kind === "lookup"
                  ? d.from_state
                  : (dTr?.outcomes["unknown"] ?? curState);
              this.sql.exec(
                "UPDATE bw_workflow_attempts SET to_state = ?, outcome = 'unknown', completed_at = ? WHERE id = ? AND completed_at IS NULL",
                crashNextState,
                preNow,
                d.id
              );
              curState = crashNextState;
            }
            this.sql.exec(
              "UPDATE bw_workflow_instances SET state = ?, last_outcome = 'unknown', updated_at = ? WHERE workflow_id = ? AND tenant_id = ? AND request_id = ?",
              curState,
              preNow,
              wf.id,
              tenantId,
              requestId
            );
          }
        }

        if (wf.terminal.includes(curState) || curState === wf.recovery) {
          return {
            kind: "illegal_transition",
            status: PROTOCOL.CONFLICT,
            bodyJson: JSON.stringify({
              error: `Illegal outgoing workflow transition '${transition.id}' from terminal/recovery state '${curState}'`,
              code: "BW_RUNTIME_ILLEGAL_TRANSITION",
              workflow_id: wf.id,
              transition_id: transition.id,
              from_state: curState,
              expected_from: transition.from,
            }),
          };
        }

        if (curState !== transition.from) {
          // Only permit entering reconciliation lookup when at least 1 mutating attempt already occurred
          // and a mutating transition FROM `curState` transitions on `unknown` into `transition.from`.
          const canEnterLookupFromUncertainMutation =
            transition.kind === "lookup" &&
            mutAttempts > 0 &&
            wf.transitions.some(
              (t) => t.kind === "mutating" && t.from === curState && t.outcomes["unknown"] === transition.from
            );
          if (canEnterLookupFromUncertainMutation) {
            curState = transition.from;
            this.sql.exec(
              "UPDATE bw_workflow_instances SET state = ?, updated_at = ? WHERE workflow_id = ? AND tenant_id = ? AND request_id = ?",
              curState,
              preNow,
              wf.id,
              tenantId,
              requestId
            );
          } else {
            return {
              kind: "illegal_transition",
              status: PROTOCOL.CONFLICT,
              bodyJson: JSON.stringify({
                error: `Illegal workflow transition '${transition.id}': instance is in state '${curState}', expected '${transition.from}'`,
                code: "BW_RUNTIME_ILLEGAL_TRANSITION",
                workflow_id: wf.id,
                transition_id: transition.id,
                from_state: curState,
                expected_from: transition.from,
              }),
            };
          }
        }

        const wouldExceed =
          transition.kind === "mutating" ? mutAttempts + 1 > maxMutating : lookAttempts + 1 > maxLookup;
        if (wouldExceed) {
          this.sql.exec(
            "UPDATE bw_workflow_instances SET state = ?, last_transition_id = ?, last_outcome = ?, updated_at = ? WHERE workflow_id = ? AND tenant_id = ? AND request_id = ?",
            wf.recovery,
            transition.id,
            wf.recovery,
            preNow,
            wf.id,
            tenantId,
            requestId
          );
          this.sql.exec(
            `INSERT OR REPLACE INTO bw_workflow_reviews
             (correlation_key, workflow_id, tenant_id, request_id, owner, reason, prior_state, mutating_attempts, lookup_attempts, created_at)
             VALUES (?, ?, ?, ?, 'operations', 'attempt_budget_exhausted', ?, ?, ?, ?)`,
            correlationKey,
            wf.id,
            tenantId,
            requestId,
            curState,
            mutAttempts,
            lookAttempts,
            preNow
          );
          this.pruneWorkflowTablesSync(preNow, registeredServiceConfig);
          return {
            kind: "budget_exhausted",
            resultJson: JSON.stringify({
              ok: false,
              status: 202,
              outcome: wf.recovery,
              next_state: wf.recovery,
              state: wf.recovery,
              review_required: true,
              reason: "attempt_budget_exhausted",
              correlation_key: correlationKey,
            }),
          };
        }

        const nextMut = transition.kind === "mutating" ? mutAttempts + 1 : mutAttempts;
        const nextLook = transition.kind === "lookup" ? lookAttempts + 1 : lookAttempts;
        const totalAttemptNo = nextMut + nextLook;

        this.sql.exec(
          "UPDATE bw_workflow_instances SET mutating_attempts = ?, lookup_attempts = ?, last_transition_id = ?, updated_at = ? WHERE workflow_id = ? AND tenant_id = ? AND request_id = ?",
          nextMut,
          nextLook,
          transition.id,
          preNow,
          wf.id,
          tenantId,
          requestId
        );
        this.sql.exec(
          `INSERT INTO bw_workflow_attempts
           (id, workflow_id, tenant_id, request_id, transition_id, kind, attempt_no, from_state, to_state, outcome, span_id, operation_id, trace_id, contract_error, created_at, completed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, NULL, ?, NULL)`,
          attemptId,
          wf.id,
          tenantId,
          requestId,
          transition.id,
          transition.kind,
          totalAttemptNo,
          curState,
          preSpanId,
          operationId,
          traceId,
          preNow
        );

        return { kind: "proceed", attemptNo: totalAttemptNo, fromState: curState };
      });

      if (preDecision.kind === "illegal_transition") {
        return {
          ok: false,
          status: preDecision.status,
          bodyBytes: encoder.encode(preDecision.bodyJson),
        };
      }
      if (preDecision.kind === "budget_exhausted") {
        return {
          ok: true,
          result: preDecision.resultJson,
        };
      }

      this.inFlightWorkflowAttemptIds.add(attemptId);

      const isCurrentInstanceSettled = (): boolean => {
        const curRow = this.sql
          .exec(
            "SELECT state FROM bw_workflow_instances WHERE workflow_id = ? AND tenant_id = ? AND request_id = ? LIMIT 1",
            wf.id,
            tenantId,
            requestId
          )
          .toArray()[0] as { state?: string } | undefined;
        const st = curRow?.state ? String(curRow.state) : "";
        return wf.terminal.includes(st) || st === wf.recovery;
      };

      const fault = resolveLocalDevWorkflowFault(req, this.env, eff, transition);
      if (fault?.mode === "crash_after_counter_increment") {
        // Simulate dead isolate leaving `completed_at IS NULL` (remove in-memory active marker before throwing)
        this.inFlightWorkflowAttemptIds.delete(attemptId);
        throw Object.assign(
          new Error(`Simulated local-dev crash after workflow counter increment on '${transition.id}'`),
          { status: PROTOCOL.SERVICE_UNAVAILABLE, code: "BW_FAULT_CRASH_AFTER_COUNTER_INCREMENT" }
        );
      }

      let rawOut: BindingEffectResult;
      if (fault?.mode === "transport_timeout") {
        rawOut = {
          ok: false,
          status: 504,
          bodyBytes: encoder.encode(
            JSON.stringify({
              error: `Simulated local-dev transport timeout on '${transition.id}'`,
              code: "BW_FAULT_TRANSPORT_TIMEOUT",
            })
          ),
        };
      } else {
        const effForDriver: ParsedEffectItem =
          eff.payload.inspect_errors === true
            ? eff
            : {
                ...eff,
                payload: {
                  ...eff.payload,
                  inspect_errors: true,
                },
              };
        try {
          rawOut = await driver(effForDriver, driverCtx);
        } catch (err) {
          const e = err as { status?: number; code?: string; message?: string };
          rawOut = {
            ok: false,
            status: typeof e?.status === "number" && e.status >= 500 ? e.status : 504,
            bodyBytes: encoder.encode(
              JSON.stringify({
                error: e?.message || String(err),
                code: e?.code || "RPC_TRANSPORT_ERROR",
              })
            ),
          };
        }
      }

      if (fault?.mode === "lost_response_after_commit") {
        rawOut = {
          ok: false,
          status: 504,
          bodyBytes: encoder.encode(
            JSON.stringify({
              error: `Simulated lost response after callee execution on '${transition.id}'`,
              code: "BW_FAULT_LOST_RESPONSE_AFTER_COMMIT",
            })
          ),
        };
      } else if (fault?.mode === "unrecognized_remote_outcome") {
        rawOut = {
          ok: true,
          result: JSON.stringify({
            ok: true,
            status: 200,
            data: { outcome: "corrupt_variant" },
          }),
          ...(rawOut.ok && rawOut.actualBudgetSpent !== undefined ? { actualBudgetSpent: rawOut.actualBudgetSpent } : {}),
        };
      }

      const unwrapped = unwrapWorkflowRpcResponse(rawOut);
      const postNow = Date.now();
      const finalSpanId =
        unwrapped.spanId && SAFE_TRACE_IDENT_RE.test(unwrapped.spanId) && !localRetrySpan
          ? unwrapped.spanId
          : preSpanId;

      if (unwrapped.isTransportFailure) {
        const unknownTarget =
          transition.kind === "lookup"
            ? preDecision.fromState
            : (transition.outcomes["unknown"] ?? wf.recovery);
        this.ctx.storage.transactionSync(() => {
          if (!isCurrentInstanceSettled()) {
            this.sql.exec(
              "UPDATE bw_workflow_instances SET state = ?, last_transition_id = ?, last_outcome = 'unknown', updated_at = ? WHERE workflow_id = ? AND tenant_id = ? AND request_id = ?",
              unknownTarget,
              transition.id,
              postNow,
              wf.id,
              tenantId,
              requestId
            );
          }
          this.sql.exec(
            "UPDATE bw_workflow_attempts SET to_state = ?, outcome = 'unknown', span_id = ?, completed_at = ? WHERE id = ? AND completed_at IS NULL",
            unknownTarget,
            finalSpanId,
            postNow,
            attemptId
          );
          if (unknownTarget === wf.recovery) {
            const curInst = this.sql
              .exec(
                "SELECT mutating_attempts, lookup_attempts FROM bw_workflow_instances WHERE workflow_id = ? AND tenant_id = ? AND request_id = ? LIMIT 1",
                wf.id,
                tenantId,
                requestId
              )
              .toArray()[0] as { mutating_attempts?: number; lookup_attempts?: number } | undefined;
            this.sql.exec(
              `INSERT OR REPLACE INTO bw_workflow_reviews
               (correlation_key, workflow_id, tenant_id, request_id, owner, reason, prior_state, mutating_attempts, lookup_attempts, created_at)
               VALUES (?, ?, ?, ?, 'operations', 'transport_ambiguous_recovery', ?, ?, ?, ?)`,
              correlationKey,
              wf.id,
              tenantId,
              requestId,
              preDecision.fromState,
              Number(curInst?.mutating_attempts ?? 0),
              Number(curInst?.lookup_attempts ?? 0),
              postNow
            );
          }
          if (unknownTarget === wf.recovery || wf.terminal.includes(unknownTarget)) {
            this.pruneWorkflowTablesSync(postNow, registeredServiceConfig);
          }
        });

        if (fault?.crashAfterFault) {
          throw Object.assign(
            new Error(`Simulated crash after lost response on '${transition.id}'`),
            { status: 504, code: "BW_FAULT_CRASH_AFTER_LOST_RESPONSE" }
          );
        }

        return {
          ok: true,
          result: JSON.stringify({
            ok: false,
            status: unwrapped.status,
            outcome: "unknown",
            next_state: unknownTarget,
            transport_ambiguous: true,
          }),
          ...(rawOut.ok && rawOut.actualBudgetSpent !== undefined ? { actualBudgetSpent: rawOut.actualBudgetSpent } : {}),
        };
      }

      const rawOutcome = unwrapped.payload ? unwrapped.payload["outcome"] : undefined;
      const isValidDiscriminant =
        typeof rawOutcome === "string" && Object.prototype.hasOwnProperty.call(transition.outcomes, rawOutcome);

      if (!isValidDiscriminant) {
        const unknownTarget = transition.outcomes["unknown"] ?? wf.recovery;
        this.ctx.storage.transactionSync(() => {
          if (!isCurrentInstanceSettled()) {
            this.sql.exec(
              "UPDATE bw_workflow_instances SET state = ?, last_transition_id = ?, last_outcome = 'unknown', updated_at = ? WHERE workflow_id = ? AND tenant_id = ? AND request_id = ?",
              unknownTarget,
              transition.id,
              postNow,
              wf.id,
              tenantId,
              requestId
            );
          }
          this.sql.exec(
            "UPDATE bw_workflow_attempts SET to_state = ?, outcome = 'unknown', span_id = ?, contract_error = 'BW_RUNTIME_INVALID_DISCRIMINANT', completed_at = ? WHERE id = ? AND completed_at IS NULL",
            unknownTarget,
            finalSpanId,
            postNow,
            attemptId
          );
          if (unknownTarget === wf.recovery) {
            const curInst = this.sql
              .exec(
                "SELECT mutating_attempts, lookup_attempts FROM bw_workflow_instances WHERE workflow_id = ? AND tenant_id = ? AND request_id = ? LIMIT 1",
                wf.id,
                tenantId,
                requestId
              )
              .toArray()[0] as { mutating_attempts?: number; lookup_attempts?: number } | undefined;
            this.sql.exec(
              `INSERT OR REPLACE INTO bw_workflow_reviews
               (correlation_key, workflow_id, tenant_id, request_id, owner, reason, prior_state, mutating_attempts, lookup_attempts, created_at)
               VALUES (?, ?, ?, ?, 'operations', 'invalid_remote_discriminant', ?, ?, ?, ?)`,
              correlationKey,
              wf.id,
              tenantId,
              requestId,
              preDecision.fromState,
              Number(curInst?.mutating_attempts ?? 0),
              Number(curInst?.lookup_attempts ?? 0),
              postNow
            );
          }
          if (unknownTarget === wf.recovery || wf.terminal.includes(unknownTarget)) {
            this.pruneWorkflowTablesSync(postNow, registeredServiceConfig);
          }
        });

        return {
          ok: true,
          result: JSON.stringify({
            ok: false,
            status: unwrapped.status,
            outcome: "unknown",
            next_state: unknownTarget,
            contract_error: "BW_RUNTIME_INVALID_DISCRIMINANT",
          }),
          ...(rawOut.ok && rawOut.actualBudgetSpent !== undefined ? { actualBudgetSpent: rawOut.actualBudgetSpent } : {}),
        };
      }

      const validOutcome = rawOutcome as string;
      const nextState = transition.outcomes[validOutcome]!;
      this.ctx.storage.transactionSync(() => {
        if (!isCurrentInstanceSettled()) {
          this.sql.exec(
            "UPDATE bw_workflow_instances SET state = ?, last_transition_id = ?, last_outcome = ?, updated_at = ? WHERE workflow_id = ? AND tenant_id = ? AND request_id = ?",
            nextState,
            transition.id,
            validOutcome,
            postNow,
            wf.id,
            tenantId,
            requestId
          );
        }
        this.sql.exec(
          "UPDATE bw_workflow_attempts SET to_state = ?, outcome = ?, span_id = ?, completed_at = ? WHERE id = ? AND completed_at IS NULL",
          nextState,
          validOutcome,
          finalSpanId,
          postNow,
          attemptId
        );
        if (nextState === wf.recovery) {
          const curInst = this.sql
            .exec(
              "SELECT mutating_attempts, lookup_attempts FROM bw_workflow_instances WHERE workflow_id = ? AND tenant_id = ? AND request_id = ? LIMIT 1",
              wf.id,
              tenantId,
              requestId
            )
            .toArray()[0] as { mutating_attempts?: number; lookup_attempts?: number } | undefined;
          const reviewReason =
            transition.kind === "lookup" && validOutcome === "unknown"
              ? "uncertain_write_lookup_absent"
              : "workflow_recovery_handoff";
          this.sql.exec(
            `INSERT OR REPLACE INTO bw_workflow_reviews
             (correlation_key, workflow_id, tenant_id, request_id, owner, reason, prior_state, mutating_attempts, lookup_attempts, created_at)
             VALUES (?, ?, ?, ?, 'operations', ?, ?, ?, ?, ?)`,
            correlationKey,
            wf.id,
            tenantId,
            requestId,
            reviewReason,
            preDecision.fromState,
            Number(curInst?.mutating_attempts ?? 0),
            Number(curInst?.lookup_attempts ?? 0),
            postNow
          );
        }
        if (nextState === wf.recovery || wf.terminal.includes(nextState)) {
          this.pruneWorkflowTablesSync(postNow, registeredServiceConfig);
        }
      });

      const payloadReason =
        unwrapped.payload && typeof unwrapped.payload["reason"] === "string"
          ? (unwrapped.payload["reason"] as string)
          : undefined;
      return {
        ok: true,
        result: JSON.stringify({
          ...(unwrapped.envelope ?? {}),
          ok: unwrapped.status >= 200 && unwrapped.status < 300,
          status: unwrapped.status,
          outcome: validOutcome,
          next_state: nextState,
          ...(payloadReason !== undefined ? { reason: payloadReason } : {}),
          ...(nextState === wf.recovery ? { review_required: true, correlation_key: correlationKey } : {}),
          data: unwrapped.payload,
        }),
        ...(rawOut.ok && rawOut.actualBudgetSpent !== undefined ? { actualBudgetSpent: rawOut.actualBudgetSpent } : {}),
      };
    } finally {
      this.inFlightWorkflowAttemptIds.delete(attemptId);
      releaseWfLock();
      if (this.keyedLocks.get(wfLockKey) === myWfLock) {
        this.keyedLocks.delete(wfLockKey);
      }
    }
  }

  private async executeSingleAsyncEffect(
    eff: ParsedEffectItem,
    req: ServiceDoRequest,
    currentRemaining: number,
    serviceDepsByBinding: Map<string, PrintedServiceDepSpec>,
    cfg: PrintedServiceConfig | null,
    traceId: string,
    operationId: string,
    executionMode: "execute" | "preview" | "simulate",
    touchedWorkflowKeys?: TouchedWorkflowKey[]
  ): Promise<BindingEffectResult> {
    try {
      if (eff.domain === 1) {
        if (!registeredSqlDriver) {
          return {
            ok: false,
            status: PROTOCOL.FORBIDDEN,
            bodyBytes: sqlDriverDisabledBody(),
          };
        }
        return await registeredSqlDriver.execAsyncEffect(eff, req, this.makeSqlDriverContext());
      }

      const driver = registeredBindingDrivers.get(eff.domain);
      const rpcHeaders = buildTrustedRpcHeaders(req, traceId, operationId, executionMode);
      const driverCtx: BindingDriverContext = {
        env: this.env,
        sql: this.sql,
        transactionSync: (fn) => this.ctx.storage.transactionSync(fn),
        config: cfg,
        req,
        currentRemaining,
        serviceDepsByBinding,
        ...(req.rpcContext !== undefined ? { rpcContext: req.rpcContext } : {}),
        rpcHeaders,
      };
      if (driver) {
        if (
          eff.domain === 9 &&
          cfg?.workflows &&
          cfg.workflows.length > 0 &&
          executionMode === "execute" &&
          !req.dryRun &&
          !req.simulate
        ) {
          const matchedWf = matchDeclaredWorkflowTransition(eff, cfg.workflows, serviceDepsByBinding, (wf, tr) => {
            const trustedTenant = deriveTrustedTenantId(req);
            const argsObj =
              eff.payload.args && typeof eff.payload.args === "object" && !Array.isArray(eff.payload.args)
                ? (eff.payload.args as Record<string, unknown>)
                : null;
            const explicitTenant =
              (typeof eff.payload.tenant_id === "string" && eff.payload.tenant_id.trim()) ||
              (argsObj && typeof argsObj.tenant_id === "string" && argsObj.tenant_id.trim()) ||
              "";
            const wfTenantId = trustedTenant !== "global" ? trustedTenant : explicitTenant || "global";
            const wfRequestId = resolveWorkflowRequestId(eff, req, tr);
            const row = this.sql
              .exec(
                "SELECT state FROM bw_workflow_instances WHERE workflow_id = ? AND tenant_id = ? AND request_id = ? LIMIT 1",
                wf.id,
                wfTenantId,
                wfRequestId
              )
              .toArray()[0] as { state?: string } | undefined;
            if (!row?.state) {
              return { state: wf.initial, exists: false };
            }
            let effectiveState = String(row.state);
            if (!wf.terminal.includes(effectiveState) && effectiveState !== wf.recovery) {
              const dangling = (
                this.sql
                  .exec(
                    "SELECT id, transition_id, kind, from_state FROM bw_workflow_attempts WHERE workflow_id = ? AND tenant_id = ? AND request_id = ? AND completed_at IS NULL ORDER BY attempt_no ASC",
                    wf.id,
                    wfTenantId,
                    wfRequestId
                  )
                  .toArray() as Array<{ id: string; transition_id: string; kind: string; from_state: string }>
              ).filter((d) => !this.inFlightWorkflowAttemptIds.has(d.id));
              for (const d of dangling) {
                const dTr = wf.transitions.find((t) => t.id === d.transition_id);
                effectiveState =
                  d.kind === "lookup" ? d.from_state : (dTr?.outcomes["unknown"] ?? effectiveState);
              }
            }
            return { state: effectiveState, exists: true };
          });
          if (matchedWf) {
            return await this.executeWorkflowTransitionRpc(
              matchedWf,
              eff,
              driver,
              driverCtx,
              req,
              traceId,
              operationId,
              touchedWorkflowKeys
            );
          }
          const rawAct = typeof eff.payload.action === "string" ? eff.payload.action.trim() : "";
          const normAct = normalizeEdgeActionPath(rawAct);
          if (normAct !== "/health") {
            return {
              ok: false,
              status: PROTOCOL.FORBIDDEN,
              bodyBytes: encoder.encode(
                JSON.stringify({
                  error: `Outbound RPC '${rawAct}' on binding '${eff.binding}' does not match any declared workflow transition`,
                  code: "BW_RUNTIME_UNDECLARED_EFFECT",
                })
              ),
            };
          }
        }
        return await driver(eff, driverCtx);
      }
      if (eff.domain === 2) {
        return await execBuiltInState(eff, driverCtx);
      }
      if (eff.domain === 3) {
        return await execBuiltInPubSub(eff, driverCtx);
      }

      return {
        ok: false,
        status: 400,
        bodyBytes: encoder.encode(JSON.stringify({ error: `Unsupported capability domain ${eff.domain} in service-do`, code: "CAP_DOMAIN_UNSUPPORTED" })),
      };
    } catch (err) {
      const e = err as { status?: number; code?: unknown; message?: string };
      const errCode = typeof e?.code === "string" && e.code.trim().length > 0 ? e.code : "CAP_EXEC_ERROR";
      return {
        ok: false,
        status: typeof e?.status === "number" ? e.status : 500,
        bodyBytes: encoder.encode(JSON.stringify({ error: e?.message || String(err), code: errCode })),
      };
    }
  }

  private async executeAsyncEffectBatch(
    effects: ParsedEffectItem[],
    req: ServiceDoRequest,
    currentRemaining: number,
    traceId: string,
    operationId: string,
    executionMode: "execute" | "preview" | "simulate",
    touchedWorkflowKeys?: TouchedWorkflowKey[]
  ): Promise<
    | { ok: true; results: string[]; fanoutBudgetSpent: number }
    | { ok: false; status: number; bodyBytes: Uint8Array; fanoutBudgetSpent?: number; anyMutatingSucceeded?: boolean }
  > {
    const cfg = registeredServiceConfig;
    const serviceDepsByBinding = new Map((cfg?.serviceDeps || []).map((d) => [d.binding, d]));

    if (registeredSqlDriver) {
      const d1Batch = await registeredSqlDriver.execAsyncBatch(effects, req, this.makeSqlDriverContext());
      if (d1Batch !== null) {
        if (!d1Batch.ok) return d1Batch;
        return { ok: true, results: d1Batch.results, fanoutBudgetSpent: 0 };
      }
    }

    if (effects.length === 1) {
      const singleEff = effects[0]!;
      const singleCost = singleEff.domain === 9 ? resolveRpcEffectCost(singleEff, cfg?.approvedRpcEdges) : 0;
      if (singleEff.domain === 9 && singleCost > currentRemaining) {
        return {
          ok: false,
          status: PROTOCOL.RATE_LIMITED,
          bodyBytes: encoder.encode(makeFanoutBudgetDeniedJson(singleCost, currentRemaining)),
          fanoutBudgetSpent: 0,
        };
      }
      const single = await this.executeSingleAsyncEffect(
        singleEff,
        req,
        currentRemaining,
        serviceDepsByBinding,
        cfg,
        traceId,
        operationId,
        executionMode,
        touchedWorkflowKeys
      );
      if (!single.ok) {
        return {
          ok: false,
          status: single.status,
          bodyBytes: single.bodyBytes,
          fanoutBudgetSpent: 0,
          ...(single.anyMutatingSucceeded ? { anyMutatingSucceeded: true } : {}),
        };
      }
      const singleSpent =
        singleEff.domain === 9 && parseRpcEffectSucceeded(single.result)
          ? settleRpcBudgetSpent(singleCost, single.actualBudgetSpent, req.maxBudget)
          : 0;
      return { ok: true, results: [single.result], fanoutBudgetSpent: singleSpent };
    }

    const fanoutPlan = reserveFanoutRpcBudgets(effects, currentRemaining, cfg?.approvedRpcEdges);
    if (fanoutPlan.isMultiRpc && !fanoutPlan.allowPartial) {
      for (const resv of fanoutPlan.reservations.values()) {
        if (!resv.allowed) {
          return {
            ok: false,
            status: PROTOCOL.RATE_LIMITED,
            bodyBytes: encoder.encode(makeFanoutBudgetDeniedJson(resv.requiredCost, resv.remainingAfter)),
            fanoutBudgetSpent: 0,
          };
        }
      }
    }

    let fanoutBudgetSpent = 0;
    const settled = await Promise.all(
      effects.map(async (eff, idx): Promise<BindingEffectResult> => {
        const resv = fanoutPlan.reservations.get(idx);
        if (resv && !resv.allowed) {
          const deniedJson = makeFanoutBudgetDeniedJson(resv.requiredCost, resv.remainingAfter);
          return fanoutPlan.allowPartial
            ? { ok: true, result: deniedJson }
            : { ok: false, status: PROTOCOL.RATE_LIMITED, bodyBytes: encoder.encode(deniedJson) };
        }
        const sliceBudget = resv && fanoutPlan.isMultiRpc ? resv.reservedSlice : currentRemaining;
        const out = await this.executeSingleAsyncEffect(
          eff,
          req,
          sliceBudget,
          serviceDepsByBinding,
          cfg,
          traceId,
          operationId,
          executionMode,
          touchedWorkflowKeys
        );
        if (!out.ok && fanoutPlan.allowPartial && resv) {
          let errBody = "";
          try {
            errBody = decoder.decode(out.bodyBytes);
            const parsed = JSON.parse(errBody) as Record<string, unknown>;
            return {
              ok: true,
              result: JSON.stringify({ ok: false, status: out.status, ...parsed }),
            };
          } catch {
            return {
              ok: true,
              result: JSON.stringify({ ok: false, status: out.status, code: "RPC_ERROR", error: errBody || "RPC failed" }),
            };
          }
        }
        if (out.ok && resv && parseRpcEffectSucceeded(out.result)) {
          fanoutBudgetSpent += settleRpcBudgetSpent(resv.reservedSlice, out.actualBudgetSpent, req.maxBudget);
        }
        return out;
      })
    );
    const anyMutatingSucceeded = settled.some((s, idx) => {
      if (!s.ok) return Boolean(s.anyMutatingSucceeded);
      const eff = effects[idx];
      return Boolean(eff) && isMutatingAsyncEffect(eff!) && (eff!.domain !== 9 || parseRpcEffectSucceeded(s.result));
    });
    const results: string[] = [];
    for (let i = 0; i < settled.length; i++) {
      const item = settled[i]!;
      if (!item.ok) {
        return {
          ok: false,
          status: item.status,
          bodyBytes: item.bodyBytes,
          fanoutBudgetSpent,
          ...(anyMutatingSucceeded ? { anyMutatingSucceeded: true } : {}),
        };
      }
      results.push(item.result);
    }
    return { ok: true, results, fanoutBudgetSpent };
  }

  private hasBudgetCapacity(now: number, maxPrincipals: number): boolean {
    const countRow = this.sql.exec("SELECT COUNT(*) AS cnt FROM bw_budgets").toArray()[0] as { cnt: number } | undefined;
    if (!countRow || Number(countRow.cnt) < maxPrincipals) return true;
    this.sql.exec("DELETE FROM bw_budgets WHERE reset_at <= ?", now);
    const afterRow = this.sql.exec("SELECT COUNT(*) AS cnt FROM bw_budgets").toArray()[0] as { cnt: number } | undefined;
    return !afterRow || Number(afterRow.cnt) < maxPrincipals;
  }

  private hasIdempotencyCapacity(now: number, maxRows: number): boolean {
    const countRow = this.sql.exec("SELECT COUNT(*) AS cnt FROM bw_idempotency").toArray()[0] as { cnt: number } | undefined;
    if (!countRow || Number(countRow.cnt) < maxRows) return true;
    this.sql.exec("DELETE FROM bw_idempotency WHERE expires_at <= ?", now);
    const afterRow = this.sql.exec("SELECT COUNT(*) AS cnt FROM bw_idempotency").toArray()[0] as { cnt: number } | undefined;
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
    this.sql.exec("DELETE FROM bw_used_nonces WHERE expires_at <= ?", now);
    const existing = this.sql.exec("SELECT nonce FROM bw_used_nonces WHERE nonce = ?", nonce).toArray();
    return existing.length === 0;
  }

  private checkAndRecordNonceSync(nonce: string | undefined, expMs: number | undefined, now: number): boolean {
    if (!nonce || !expMs) return true;
    if (!this.isNonceUnusedSync(nonce, now)) return false;
    this.sql.exec("INSERT INTO bw_used_nonces(nonce, expires_at) VALUES (?, ?)", nonce, expMs);
    return true;
  }

  private commitFinalOutcomeSync(opts: {
    req: ServiceDoRequest;
    res: {
      status: number;
      ctCode?: number | undefined;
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
    extraBudgetSpent?: number;
    maxIdempRows?: number;
    traceId?: string;
    operationId?: string;
    tenantId?: string;
    executionMode?: "execute" | "preview" | "simulate";
    recordJournal?: boolean;
    journalEffectsJson?: string;
    startedAtMs?: number;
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
      extraBudgetSpent = 0,
      maxIdempRows,
      traceId,
      operationId,
      tenantId,
      executionMode,
      recordJournal = false,
      journalEffectsJson = "[]",
      startedAtMs = now,
    } = opts;
    let effectiveRemaining = currentRemaining;
    let effectiveResetAt = resetAt;
    if (refreshBudgetFromSql) {
      const bRows = this.sql
        .exec("SELECT remaining, reset_at FROM bw_budgets WHERE principal = ?", req.principal)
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
    const isReadOnlyMode = req.dryRun || Boolean(req.simulate);
    if (consumeApprovalNonce && !isReadOnlyMode && req.approvalNonce && req.approvalExpMs && res.status < 400) {
      if (!this.isNonceUnusedSync(req.approvalNonce, now)) {
        const denyReply: ServiceDoReply = {
          status: PROTOCOL.FORBIDDEN,
          contentType: PRINTED_CONTENT_TYPES[0],
          cacheControl: "no-store",
          flags: 1,
          routeIndex: res.routeIndex,
          budgetRemaining: effectiveRemaining,
          idempotencyStatus: "none" as const,
          ...(traceId !== undefined ? { traceId } : {}),
          ...(operationId !== undefined ? { operationId } : {}),
          ...(executionMode !== undefined ? { executionMode } : {}),
          bodyBytes: encoder.encode(
            JSON.stringify({
              error: "Approval token nonce has already been used",
              code: "APPROVAL_NONCE_REPLAYED",
            })
          ),
        };
        if (rollbackOnDeny) {
          throw new RollbackReplyError(denyReply);
        }
        return denyReply;
      }
      this.sql.exec("INSERT INTO bw_used_nonces(nonce, expires_at) VALUES (?, ?)", req.approvalNonce, req.approvalExpMs);
    }
    const totalSpent = res.budgetSpent + Math.max(0, extraBudgetSpent);
    const budgetDelta = totalSpent - reservedBudget;
    const nextRemaining = Math.min(req.maxBudget, Math.max(0, effectiveRemaining - budgetDelta));
    let shouldStoreIdemp =
      useIdempotency && !isReadOnlyMode && res.status >= 200 && res.status < 300 && (res.flags & 8) !== 0;
    if (shouldStoreIdemp && refreshBudgetFromSql && typeof maxIdempRows === "number") {
      if (!this.hasIdempotencyCapacity(now, maxIdempRows)) {
        shouldStoreIdemp = false;
      }
    }

    this.sql.exec(
      "INSERT OR REPLACE INTO bw_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
      req.principal,
      nextRemaining,
      effectiveResetAt,
      now
    );
    const isBinaryEnvelope = res.ctCode === 251;
    if (shouldStoreIdemp) {
      this.sql.exec(
        "INSERT OR REPLACE INTO bw_idempotency (scope_key, request_hash, required_tier, requires_hmac, status, content_type, cache_control, flags, route_index, body, expires_at, operation_id, lease_expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        scopeKey,
        req.canonicalRequestHash,
        req.routeTier,
        req.routeRequiresHmac ? 1 : 0,
        res.status,
        isBinaryEnvelope ? BINARY_ENVELOPE_CONTENT_TYPE : res.contentType,
        res.cacheControl,
        res.flags,
        res.routeIndex,
        res.bodyBytes,
        now + idempTtlMs,
        operationId ?? null
      );
    } else if (useIdempotency && !isReadOnlyMode && operationId) {
      this.sql.exec(
        "DELETE FROM bw_idempotency WHERE scope_key = ? AND status = -1 AND operation_id = ?",
        scopeKey,
        operationId
      );
    }
    if (recordJournal && !isReadOnlyMode && res.status < 400 && operationId && traceId) {
      const effectiveRouteIdx =
        res.routeIndex !== 65535
          ? res.routeIndex
          : typeof req.routeIndex === "number" && Number.isFinite(req.routeIndex)
            ? req.routeIndex
            : 0;
      this.sql.exec(
        `INSERT OR REPLACE INTO bw_effect_journal
         (operation_id, trace_id, tenant_id, route_index, mode, status, effects_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        operationId,
        traceId,
        tenantId ?? deriveTrustedTenantId(req),
        effectiveRouteIdx,
        executionMode ?? resolveExecutionMode(req),
        "committed",
        journalEffectsJson,
        startedAtMs,
        now
      );
      const retentionCutoff = now - DEFAULT_IDEMPOTENCY_TTL_MS;
      this.sql.exec(
        "DELETE FROM bw_effect_journal WHERE status = 'committed' AND updated_at <= ?",
        retentionCutoff
      );
      const journalCnt = (
        this.sql.exec("SELECT COUNT(*) AS cnt FROM bw_effect_journal WHERE status = 'committed'").toArray()[0] as
          | { cnt: number }
          | undefined
      )?.cnt;
      if (typeof journalCnt === "number" && journalCnt > 4096) {
        this.sql.exec(
          "DELETE FROM bw_effect_journal WHERE operation_id IN (SELECT operation_id FROM bw_effect_journal WHERE status = 'committed' ORDER BY updated_at ASC LIMIT 128)"
        );
      }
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
      ...(isBinaryEnvelope ? { isBinaryEnvelope: true } : {}),
      ...(traceId !== undefined ? { traceId } : {}),
      ...(operationId !== undefined ? { operationId } : {}),
      ...(executionMode !== undefined ? { executionMode } : {}),
      bodyBytes: res.bodyBytes,
    };
  }

  async execute(rawReq: ServiceDoRequest): Promise<ServiceDoReply> {
    activeWasmFrames += 1;
    try {
      return await this.executeInner(rawReq);
    } finally {
      activeWasmFrames = Math.max(0, activeWasmFrames - 1);
      recycleKernelIfOverLimit();
    }
  }

  private async executeInner(rawReq: ServiceDoRequest): Promise<ServiceDoReply> {
    const traceId = resolveTraceId(rawReq);
    const operationId = resolveOperationId(rawReq);
    const executionMode = resolveExecutionMode(rawReq);
    const tenantId = deriveTrustedTenantId(rawReq);
    const routeIndex =
      typeof rawReq.routeIndex === "number" && Number.isFinite(rawReq.routeIndex) ? rawReq.routeIndex : 0;
    const req: ServiceDoRequest = {
      ...rawReq,
      routeIndex,
      traceId,
      operationId,
      executionMode,
    };
    const isReadOnlyMode = req.dryRun || Boolean(req.simulate);
    const useIdempLock = !isReadOnlyMode && Boolean(req.idempotencyKey) && req.routeIsIdempotent;
    const lockScopeKey = useIdempLock
      ? `${tenantId}\n${req.principal}\n${routeIndex}\n${req.method}\n${req.idempotencyKey}`
      : "";
    const lockKeys: string[] = [];
    if (useIdempLock) {
      lockKeys.push(`idemp:${lockScopeKey}`);
    }
    if (!isReadOnlyMode && req.approvalNonce) {
      lockKeys.push(`nonce:${req.approvalNonce}`);
    }
    lockKeys.sort();

    const acquiredLocks: Array<{ key: string; promise: Promise<void>; release: () => void }> = [];
    try {
      for (const key of lockKeys) {
        const prev = this.keyedLocks.get(key);
        let release!: () => void;
        const myLock = new Promise<void>((resolve) => {
          release = resolve;
        });
        this.keyedLocks.set(key, myLock);
        acquiredLocks.push({ key, promise: myLock, release });
        if (prev) {
          await prev;
        }
      }

      const now = Date.now();
      const windowMs = req.windowMs >= 50 ? req.windowMs : DEFAULT_BUDGET_WINDOW_MS;
      const idempTtlMs = req.idempTtlMs >= 50 ? req.idempTtlMs : DEFAULT_IDEMPOTENCY_TTL_MS;
      const maxIdempRows = req.maxIdempRows >= 1 ? req.maxIdempRows : MAX_STORED_IDEMPOTENCY_ROWS;
      const maxBudgetPrincipals = req.maxBudgetPrincipals >= 1 ? req.maxBudgetPrincipals : MAX_STORED_BUDGET_PRINCIPALS;

      type AsyncContinuation = AsyncEffectsContinuation | AsyncBinaryContinuation;

      const insertInFlightLeaseSync = (
        targetScopeKey: string,
        tsMs: number,
        ttlMs: number
      ): void => {
        const leaseExp = tsMs + PROTOCOL.DEFAULT_IDEMPOTENCY_LEASE_MS;
        this.sql.exec(
          `INSERT INTO bw_idempotency
           (scope_key, request_hash, required_tier, requires_hmac, status, content_type, cache_control, flags, route_index, body, expires_at, operation_id, lease_expires_at)
           VALUES (?, ?, ?, ?, -1, '', 'no-store', 0, ?, ?, ?, ?, ?)`,
          targetScopeKey,
          req.canonicalRequestHash,
          req.routeTier,
          req.routeRequiresHmac ? 1 : 0,
          routeIndex,
          EMPTY_BYTES,
          tsMs + ttlMs,
          operationId,
          leaseExp
        );
      };

      const deleteInFlightLeaseSync = (targetScopeKey: string, opId: string): void => {
        if (!targetScopeKey || !opId) return;
        this.sql.exec(
          "DELETE FROM bw_idempotency WHERE scope_key = ? AND status = -1 AND operation_id = ?",
          targetScopeKey,
          opId
        );
      };

      const replayDeferredSyncSteps = (
        stepsToReplay: readonly MutatingSyncStepRecord[],
        replayNow: number,
        budgetSpentToCheck: number,
        fallbackRouteIndex: number,
        fallbackRemaining: number
      ): void => {
        if (stepsToReplay.length === 0) return;
        if (!req.dryRun && budgetSpentToCheck > 0) {
          const bRows = this.sql
            .exec("SELECT remaining, reset_at FROM bw_budgets WHERE principal = ?", req.principal)
            .toArray() as Array<{ remaining: number; reset_at: number }>;
          const fresh = bRows[0];
          const freshRem =
            !fresh || replayNow >= Number(fresh.reset_at)
              ? req.maxBudget
              : Math.min(Number(fresh.remaining), req.maxBudget);
          const freshReset =
            !fresh || replayNow >= Number(fresh.reset_at) ? replayNow + windowMs : Number(fresh.reset_at);
          if (freshRem < budgetSpentToCheck) {
            const retrySec = String(Math.max(1, Math.ceil((freshReset - replayNow) / 1000)));
            throw new RollbackReplyError({
              status: PROTOCOL.RATE_LIMITED,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: 1,
              routeIndex: fallbackRouteIndex,
              budgetRemaining: freshRem,
              retryAfter: retrySec,
              idempotencyStatus: "none" as const,
              traceId,
              operationId,
              executionMode,
              bodyBytes: encoder.encode(
                JSON.stringify({
                  error: "Agent rate budget exhausted",
                  code: PROTOCOL.ERRORS.AGENT_BUDGET_EXHAUSTED,
                  remaining_budget: freshRem,
                })
              ),
            });
          }
        }
        if (!registeredSqlDriver) {
          throw new RollbackReplyError({
            status: PROTOCOL.FORBIDDEN,
            contentType: PRINTED_CONTENT_TYPES[0],
            cacheControl: "no-store",
            flags: 0,
            routeIndex: fallbackRouteIndex,
            budgetRemaining: fallbackRemaining,
            idempotencyStatus: "none" as const,
            traceId,
            operationId,
            executionMode,
            bodyBytes: sqlDriverDisabledBody(),
          });
        }
        const sqlCtx = this.makeSqlDriverContext();
        for (const st of stepsToReplay) {
          const replayRes = registeredSqlDriver.execPlannedSync(st.statements, st.resolvedShard, req, sqlCtx);
          if (!replayRes.ok) {
            throw new RollbackReplyError({
              status: replayRes.status,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: 0,
              routeIndex: fallbackRouteIndex,
              budgetRemaining: fallbackRemaining,
              idempotencyStatus: "none" as const,
              traceId,
              operationId,
              executionMode,
              bodyBytes: replayRes.bodyBytes,
            });
          }
        }
      };

      let scheduleReconAlarmAfterSync = false;
      let initialOutcome: ServiceDoReply | AsyncContinuation;
      try {
        initialOutcome = this.ctx.storage.transactionSync((): ServiceDoReply | AsyncContinuation => {
      const kernel = getKernel();
      const bRows = this.sql
        .exec("SELECT remaining, reset_at FROM bw_budgets WHERE principal = ?", req.principal)
        .toArray() as Array<{ remaining: number; reset_at: number }>;
      const existingBudget = bRows[0];
      const budgetCapacityOk = existingBudget ? true : this.hasBudgetCapacity(now, maxBudgetPrincipals);
      const expired = !existingBudget || now >= Number(existingBudget.reset_at);
      const candidateRemaining = expired ? req.maxBudget : Math.min(Number(existingBudget.remaining), req.maxBudget);
      const candidateResetAt = expired ? now + windowMs : Number(existingBudget.reset_at);

      const useIdempotency = !isReadOnlyMode && Boolean(req.idempotencyKey) && req.routeIsIdempotent;
      const scopeKey = useIdempotency
        ? `${tenantId}\n${req.principal}\n${routeIndex}\n${req.method}\n${req.idempotencyKey}`
        : "";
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
        operation_id: string | null;
        lease_expires_at: number | null;
      };
      let existingIdemp: IdempRow | undefined;
      let idempCapacityOk = true;
      if (useIdempotency) {
        const iRows = this.sql
          .exec(
            "SELECT request_hash, required_tier, requires_hmac, status, content_type, cache_control, flags, route_index, body, expires_at, operation_id, lease_expires_at FROM bw_idempotency WHERE scope_key = ?",
            scopeKey
          )
          .toArray() as IdempRow[];
        existingIdemp = iRows[0];
        if (existingIdemp && Number(existingIdemp.status) === -1) {
          // Durable IN_FLIGHT idempotency lease fencing (HF-08)
          if (existingIdemp.request_hash !== req.canonicalRequestHash) {
            return {
              status: PROTOCOL.CONFLICT,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: 1,
              routeIndex: Number(existingIdemp.route_index),
              budgetRemaining: candidateRemaining,
              idempotencyStatus: "conflict" as const,
              traceId,
              operationId,
              executionMode,
              bodyBytes: encoder.encode(
                JSON.stringify({
                  error: "Idempotency-Key reused with different request inputs while operation is in flight",
                  code: PROTOCOL.ERRORS.IDEMPOTENCY_KEY_CONFLICT,
                  route: `${req.method} ${req.pathname}`,
                })
              ),
            };
          }
          const existingOpId = existingIdemp.operation_id || operationId;
          const leaseExp = Number(existingIdemp.lease_expires_at ?? 0);
          if (leaseExp > now) {
            const retryAfterSec = Math.max(1, Math.ceil((leaseExp - now) / 1000));
            return {
              status: PROTOCOL.CONFLICT,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: 1,
              routeIndex: Number(existingIdemp.route_index),
              budgetRemaining: candidateRemaining,
              retryAfter: String(retryAfterSec),
              idempotencyStatus: "conflict" as const,
              traceId,
              operationId: existingOpId,
              executionMode,
              bodyBytes: encoder.encode(
                JSON.stringify({
                  error: "Idempotent operation is currently in progress",
                  code: PROTOCOL.ERRORS.IDEMPOTENCY_IN_PROGRESS,
                  outcome: "in_flight",
                  operation_id: existingOpId,
                  retry_after: retryAfterSec,
                })
              ),
            };
          }
          if (registeredServiceConfig?.workflows && registeredServiceConfig.workflows.length > 0) {
            // BW-022 workflow recovery: clear expired in-flight lease so the workflow handler can execute durable lookup/reconciliation
            this.sql.exec("DELETE FROM bw_idempotency WHERE scope_key = ? AND status = -1", scopeKey);
            existingIdemp = undefined;
            idempCapacityOk = this.hasIdempotencyCapacity(now, maxIdempRows);
          } else {
            // Expired lease -> transition to pending_reconciliation and fail closed 503
            this.sql.exec(
              `INSERT INTO bw_effect_journal
               (operation_id, trace_id, tenant_id, route_index, mode, status, effects_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 'pending_reconciliation', '[]', ?, ?)
               ON CONFLICT(operation_id) DO UPDATE SET status = 'pending_reconciliation', updated_at = excluded.updated_at`,
              existingOpId,
              traceId,
              tenantId,
              Number(existingIdemp.route_index),
              executionMode,
              now,
              now
            );
            scheduleReconAlarmAfterSync = true;
            return {
              status: PROTOCOL.SERVICE_UNAVAILABLE,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: 1,
              routeIndex: Number(existingIdemp.route_index),
              budgetRemaining: candidateRemaining,
              idempotencyStatus: "none" as const,
              traceId,
              operationId: existingOpId,
              executionMode,
              bodyBytes: encoder.encode(
                JSON.stringify({
                  error: "Previous idempotent operation lease expired; reconciliation required before retry",
                  code: PROTOCOL.ERRORS.RECONCILIATION_REQUIRED,
                  outcome: "pending_reconciliation",
                  operation_id: existingOpId,
                })
              ),
            };
          }
        }
        if (existingIdemp && Number(existingIdemp.expires_at) <= now) {
          this.sql.exec("DELETE FROM bw_idempotency WHERE scope_key = ?", scopeKey);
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
            (isReadOnlyMode ? 1 : 0) |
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
              this.sql.exec("DELETE FROM bw_idempotency WHERE scope_key = ?", scopeKey);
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
          const replayedBinary = hit.content_type === BINARY_ENVELOPE_CONTENT_TYPE;
          return {
            status: admission.status,
            contentType: replayedBinary ? PRINTED_CONTENT_TYPES[0] : hit.content_type,
            cacheControl: hit.cache_control,
            flags: Number(hit.flags),
            routeIndex: Number(hit.route_index),
            budgetRemaining: candidateRemaining,
            idempotencyStatus: "replayed" as const,
            ...(replayedBinary ? { isBinaryEnvelope: true } : {}),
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

      // Single-use v2 approval nonce check (only consumed on successful live execution, never burned on dry_run/simulate/denial)
      const approvalVerified = req.approvalVerified;
      if (!isReadOnlyMode && approvalVerified && req.approvalNonce) {
        if (!this.isNonceUnusedSync(req.approvalNonce, now)) {
          return {
            status: PROTOCOL.FORBIDDEN,
            contentType: PRINTED_CONTENT_TYPES[0],
            cacheControl: "no-store",
            flags: 1,
            routeIndex: 65535,
            budgetRemaining: currentRemaining,
            idempotencyStatus: "none" as const,
            bodyBytes: encoder.encode(
              JSON.stringify({
                error: "Approval token nonce has already been used",
                code: "APPROVAL_NONCE_REPLAYED",
              })
            ),
          };
        }
      }

      // 3. Synchronous Blood WASM step loop (Phase A Sync SQLite inside transactionSync; Phase B Async External I/O exits transactionSync!)
      let step = 0;
      let effectResults: string[] = [];
      let effectiveSyncReq = req;
      let didMutateSqlite = false;
      let readAfterWriteBeforeAsync = false;
      const mutatedTablesSoFar = new Set<string>();
      const mutatingSyncSteps: MutatingSyncStepRecord[] = [];
      const syncEffectsLog: EffectLogEntry[] = [];
      const failStep = (reply: ServiceDoReply): ServiceDoReply => {
        if (didMutateSqlite) {
          throw new RollbackReplyError(reply);
        }
        return reply;
      };

      while (step <= MAX_CAP_TRAMPOLINE_STEPS) {
        const frame = buildExecFrame(effectiveSyncReq, currentRemaining, approvalVerified, step, effectResults);
        const res = kernel.execOnce(frame);
        if (res.ctCode !== 250) {
          if ((res.flags & FLAG_CONTRACT_ROLLBACK) !== 0) {
            throw new RollbackReplyError({
              status: res.status >= 400 ? res.status : PROTOCOL.INTERNAL_ERROR,
              contentType: res.contentType || PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: res.flags,
              routeIndex: res.routeIndex,
              budgetRemaining: currentRemaining,
              idempotencyStatus: "none" as const,
              traceId,
              operationId,
              executionMode,
              bodyBytes: res.bodyBytes,
            });
          }
          const preSync = prevalidateBinaryEnvelopeSync(res, registeredServiceConfig, this.env, req.allowedCaps);
          if (preSync.kind === "needs_r2_check") {
            const reserveCost = req.simulate
              ? 1
              : req.dryRun
                ? (req.routeTier === 0 ? 1 : 0)
                : Math.max(0, res.budgetSpent);
            if (reserveCost > 0 && currentRemaining < reserveCost) {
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
                traceId,
                operationId,
                executionMode,
                bodyBytes: encoder.encode(
                  JSON.stringify({
                    error: "Agent rate budget exhausted",
                    code: PROTOCOL.ERRORS.AGENT_BUDGET_EXHAUSTED,
                    remaining_budget: currentRemaining,
                  })
                ),
              });
            }
            if (didMutateSqlite) {
              throw new PendingAsyncBinaryRollbackError({
                kind: "async_binary_validate",
                res,
                mutatingSyncSteps,
                currentRemaining,
                resetAt,
                useIdempotency,
                scopeKey,
                approvalVerified,
                reservedBudget: reserveCost,
                inFlightLeaseInserted: useIdempotency,
              });
            }
            if (reserveCost > 0) {
              this.sql.exec(
                "INSERT OR REPLACE INTO bw_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
                req.principal,
                currentRemaining - reserveCost,
                resetAt,
                now
              );
            }
            if (useIdempotency) {
              insertInFlightLeaseSync(scopeKey, now, idempTtlMs);
            }
            return {
              kind: "async_binary_validate",
              res,
              mutatingSyncSteps: [],
              currentRemaining,
              resetAt,
              useIdempotency,
              scopeKey,
              approvalVerified,
              reservedBudget: reserveCost,
              inFlightLeaseInserted: useIdempotency,
            };
          }
          const finalRes = preSync.outcome;
          const wfSyncBoundaryErr = this.verifyWorkflowResponseBoundarySync(
            req,
            finalRes,
            tenantId,
            [],
            now
          );
          if (wfSyncBoundaryErr) {
            return failStep({
              status: wfSyncBoundaryErr.status,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: 0,
              routeIndex: finalRes.routeIndex,
              budgetRemaining: currentRemaining,
              idempotencyStatus: "none" as const,
              traceId,
              operationId,
              executionMode,
              bodyBytes: encoder.encode(wfSyncBoundaryErr.errorBodyJson),
            });
          }
          const committed = this.commitFinalOutcomeSync({
            req,
            res: finalRes,
            currentRemaining,
            resetAt,
            now,
            useIdempotency,
            scopeKey,
            idempTtlMs,
            consumeApprovalNonce: approvalVerified,
            rollbackOnDeny: didMutateSqlite,
            traceId,
            operationId,
            tenantId,
            executionMode,
            recordJournal: didMutateSqlite,
            journalEffectsJson: JSON.stringify(syncEffectsLog),
            startedAtMs: now,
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

        // Pure sync HOST_UTILS (uuid, now_iso, scratch_set) execute inline without splitting transactionSync
        const syncHostUtilResults = new Map<number, string>();
        let hasOnlySyncHostUtils = false;
        if (validated.effects.some(isSyncHostUtilEffect)) {
          hasOnlySyncHostUtils = validated.effects.every(isSyncHostUtilEffect);
          for (let ei = 0; ei < validated.effects.length; ei++) {
            const eff = validated.effects[ei]!;
            if (!isSyncHostUtilEffect(eff)) continue;
            const out = execBuiltInHostUtilsSync(eff);
            if (!out.ok) {
              return failStep({
                status: out.status,
                contentType: PRINTED_CONTENT_TYPES[0],
                cacheControl: "no-store",
                flags: 0,
                routeIndex: res.routeIndex,
                budgetRemaining: currentRemaining,
                idempotencyStatus: "none" as const,
                bodyBytes: out.bodyBytes,
              });
            }
            syncHostUtilResults.set(ei, out.result);
          }
          if (hasOnlySyncHostUtils) {
            const syncResults = validated.effects.map((_, ei) => syncHostUtilResults.get(ei) ?? "");
            for (const eff of validated.effects) {
              syncEffectsLog.push({ step, domain: eff.domain, opcode: eff.opcode, binding: eff.binding });
            }
            const nextScratch = extractScratchFromResults(validated.effects, syncResults);
            if (nextScratch !== undefined) {
              const updatedHeaders = withScratchHeaderBytes(req.headersBytes, nextScratch);
              if (updatedHeaders === null) {
                return failStep({
                  status: PROTOCOL.BAD_REQUEST,
                  contentType: PRINTED_CONTENT_TYPES[0],
                  cacheControl: "no-store",
                  flags: 0,
                  routeIndex: res.routeIndex,
                  budgetRemaining: currentRemaining,
                  idempotencyStatus: "none" as const,
                  bodyBytes: encoder.encode(JSON.stringify({ error: "Scratch value exceeds header frame byte limit", code: "SCRATCH_TOO_LARGE" })),
                });
              }
              effectiveSyncReq = { ...req, headersBytes: updatedHeaders };
            }
            effectResults = syncResults;
            step += 1;
            continue;
          }
        }

        // For mixed batches containing pure sync HOST_UTILS + sync SQLite, filter sync utils before calling Blood SQL planner
        const mixedSyncOnly =
          syncHostUtilResults.size > 0 &&
          !validated.requiresAsync &&
          validated.effects.every((e) => isSyncHostUtilEffect(e) || e.domain === 1);
        const nonSyncEffects = mixedSyncOnly
          ? validated.effects.filter((e) => !isSyncHostUtilEffect(e))
          : validated.effects;
        const planRawBytes = mixedSyncOnly
          ? encoder.encode(
              JSON.stringify(
                nonSyncEffects.map((e) => ({
                  domain: e.domain,
                  opcode: e.opcode,
                  binding: e.binding,
                  payload: e.payload,
                }))
              )
            )
          : res.bodyBytes;

        const phase = this.planEffectPhase(
          planRawBytes,
          step,
          req,
          approvalVerified,
          nonSyncEffects,
          validated.requiresAsync,
          req.resolvedShard,
          didMutateSqlite
        );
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
            const reserveCost = req.simulate
              ? 1
              : req.dryRun
                ? (req.routeTier === 0 ? 1 : 0)
                : Math.max(0, req.routeCost ?? 1);
            if (reserveCost > 0 && currentRemaining < reserveCost) {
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

            // HF-11: Pre-async SQLite write staging / atomicity
            if (mutatingSyncSteps.length > 0) {
              if (!readAfterWriteBeforeAsync) {
                throw new PendingAsyncEffectsRollbackError({
                  kind: "async_effects",
                  step,
                  effects: validated.effects,
                  currentRemaining,
                  resetAt,
                  useIdempotency,
                  scopeKey,
                  approvalVerified,
                  reservedBudget: reserveCost,
                  hadPriorCommittedWrites: false,
                  deferredSyncSteps: mutatingSyncSteps,
                  priorEffectsLog: syncEffectsLog,
                  inFlightLeaseInserted: useIdempotency,
                });
              }
              const allAllowed = [...mutatedTablesSoFar].every((tbl) =>
                isAllowedPreAsyncCommitTable(tbl, registeredServiceConfig)
              );
              if (!allAllowed && registeredServiceConfig?.profile === "verified") {
                throw new RollbackReplyError({
                  status: PROTOCOL.CONFLICT,
                  contentType: PRINTED_CONTENT_TYPES[0],
                  cacheControl: "no-store",
                  flags: 0,
                  routeIndex: res.routeIndex,
                  budgetRemaining: currentRemaining,
                  idempotencyStatus: "none" as const,
                  traceId,
                  operationId,
                  executionMode,
                  bodyBytes: encoder.encode(
                    JSON.stringify({
                      error:
                        "Read-after-write before async I/O requires outbox/intent tables or explicit compensation in verified profile",
                      code: "PRE_ASYNC_READ_AFTER_WRITE_BLOCKED",
                      tables: [...mutatedTablesSoFar],
                    })
                  ),
                });
              }
            }

            if (reserveCost > 0) {
              this.sql.exec(
                "INSERT OR REPLACE INTO bw_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
                req.principal,
                currentRemaining - reserveCost,
                resetAt,
                now
              );
            }
            if (useIdempotency) {
              insertInFlightLeaseSync(scopeKey, now, idempTtlMs);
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
              hadPriorCommittedWrites: didMutateSqlite,
              deferredSyncSteps: [],
              priorEffectsLog: syncEffectsLog,
              inFlightLeaseInserted: useIdempotency,
            };
          }
          case "sync_sqlite": {
            if (!registeredSqlDriver) {
              return failStep({
                status: PROTOCOL.FORBIDDEN,
                contentType: PRINTED_CONTENT_TYPES[0],
                cacheControl: "no-store",
                flags: 0,
                routeIndex: res.routeIndex,
                budgetRemaining: currentRemaining,
                idempotencyStatus: "none" as const,
                bodyBytes: sqlDriverDisabledBody(),
              });
            }
            if (!isReadOnlyMode) {
              for (const st of phase.statements) {
                if (st.op === "select" || st.op === "get" || st.op === "sql_query") {
                  for (const rt of extractReadTables([st])) {
                    if (mutatedTablesSoFar.has(rt)) {
                      readAfterWriteBeforeAsync = true;
                    }
                  }
                } else {
                  for (const wt of extractMutatedTables([st])) {
                    mutatedTablesSoFar.add(wt);
                  }
                }
              }
            }
            const writeStatements = isReadOnlyMode
              ? []
              : phase.statements.filter((st) => st.op !== "select" && st.op !== "get" && st.op !== "sql_query");
            const hasWriteOp = writeStatements.length > 0;
            const syncExec = registeredSqlDriver.execPlannedSync(
              phase.statements,
              req.resolvedShard,
              req,
              this.makeSqlDriverContext()
            );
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
            if (hasWriteOp) {
              didMutateSqlite = true;
              mutatingSyncSteps.push({ statements: writeStatements, resolvedShard: req.resolvedShard });
            }
            for (const eff of validated.effects) {
              syncEffectsLog.push({ step, domain: eff.domain, opcode: eff.opcode, binding: eff.binding });
            }
            const stitchedResults = mixedSyncOnly
              ? (() => {
                  const out: string[] = [];
                  let nonSyncIdx = 0;
                  for (let ei = 0; ei < validated.effects.length; ei++) {
                    if (syncHostUtilResults.has(ei)) {
                      out.push(syncHostUtilResults.get(ei)!);
                    } else {
                      out.push(syncExec.results[nonSyncIdx++] ?? "");
                    }
                  }
                  return out;
                })()
              : syncExec.results;
            const nextScratch = extractScratchFromResults(validated.effects, stitchedResults);
            if (nextScratch !== undefined) {
              const updatedHeaders = withScratchHeaderBytes(req.headersBytes, nextScratch);
              if (updatedHeaders === null) {
                return failStep({
                  status: PROTOCOL.BAD_REQUEST,
                  contentType: PRINTED_CONTENT_TYPES[0],
                  cacheControl: "no-store",
                  flags: 0,
                  routeIndex: res.routeIndex,
                  budgetRemaining: currentRemaining,
                  idempotencyStatus: "none" as const,
                  bodyBytes: encoder.encode(JSON.stringify({ error: "Scratch value exceeds header frame byte limit", code: "SCRATCH_TOO_LARGE" })),
                });
              }
              effectiveSyncReq = { ...req, headersBytes: updatedHeaders };
            }
            effectResults = stitchedResults;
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
        registeredSqlDriver?.onRollback?.(this.sql);
        return err.reply;
      }
      if (err instanceof PendingAsyncBinaryRollbackError) {
        registeredSqlDriver?.onRollback?.(this.sql);
        // After rolling back Phase A business writes, atomically persist budget reservation + IN_FLIGHT lease
        if (err.continuation.reservedBudget > 0 || err.continuation.inFlightLeaseInserted) {
          this.ctx.storage.transactionSync(() => {
            if (err.continuation.reservedBudget > 0) {
              this.sql.exec(
                "INSERT OR REPLACE INTO bw_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
                req.principal,
                Math.max(0, err.continuation.currentRemaining - err.continuation.reservedBudget),
                err.continuation.resetAt,
                now
              );
            }
            if (err.continuation.inFlightLeaseInserted) {
              insertInFlightLeaseSync(err.continuation.scopeKey, now, idempTtlMs);
            }
          });
        }
        initialOutcome = err.continuation;
      } else if (err instanceof PendingAsyncEffectsRollbackError) {
        registeredSqlDriver?.onRollback?.(this.sql);
        // HF-11: Business writes rolled back cleanly; persist ONLY budget reservation + IN_FLIGHT lease
        if (err.continuation.reservedBudget > 0 || err.continuation.inFlightLeaseInserted) {
          this.ctx.storage.transactionSync(() => {
            if (err.continuation.reservedBudget > 0) {
              this.sql.exec(
                "INSERT OR REPLACE INTO bw_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
                req.principal,
                Math.max(0, err.continuation.currentRemaining - err.continuation.reservedBudget),
                err.continuation.resetAt,
                now
              );
            }
            if (err.continuation.inFlightLeaseInserted) {
              insertInFlightLeaseSync(err.continuation.scopeKey, now, idempTtlMs);
            }
          });
        }
        initialOutcome = err.continuation;
      } else {
        throw err;
      }
    }

    if (!("kind" in initialOutcome)) {
      if (scheduleReconAlarmAfterSync || (!isReadOnlyMode && initialOutcome.status < 400)) {
        await this.maybeSchedulePendingAlarm(scheduleReconAlarmAfterSync);
      }
      return initialOutcome;
    }

    if (initialOutcome.kind === "async_binary_validate") {
      const {
        res,
        mutatingSyncSteps: pendingWrites,
        currentRemaining,
        resetAt,
        useIdempotency,
        scopeKey,
        approvalVerified,
        reservedBudget,
        inFlightLeaseInserted,
      } = initialOutcome;
      let budgetSettled = false;
      const refundReservedBudget = () => {
        if (budgetSettled) return;
        budgetSettled = true;
        const refundNow = Date.now();
        this.ctx.storage.transactionSync(() => {
          if (reservedBudget > 0) {
            const bRows = this.sql
              .exec("SELECT remaining, reset_at FROM bw_budgets WHERE principal = ?", req.principal)
              .toArray() as Array<{ remaining: number; reset_at: number }>;
            const fresh = bRows[0];
            if (fresh && refundNow < Number(fresh.reset_at)) {
              const restored = Math.min(req.maxBudget, Number(fresh.remaining) + reservedBudget);
              this.sql.exec(
                "INSERT OR REPLACE INTO bw_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
                req.principal,
                restored,
                Number(fresh.reset_at),
                refundNow
              );
            }
          }
          if (inFlightLeaseInserted) {
            deleteInFlightLeaseSync(scopeKey, operationId);
          }
        });
      };
      try {
        const validatedRes = await prevalidateBinaryEnvelope(res, registeredServiceConfig, this.env, req.allowedCaps);
        const commitNow = Date.now();
        if (validatedRes.status >= 400) {
          if (pendingWrites.length > 0) {
            return {
              status: validatedRes.status,
              contentType: validatedRes.contentType,
              cacheControl: validatedRes.cacheControl,
              flags: validatedRes.flags,
              routeIndex: validatedRes.routeIndex,
              budgetRemaining: currentRemaining,
              idempotencyStatus: "none" as const,
              bodyBytes: validatedRes.bodyBytes,
            };
          }
          const reply = this.ctx.storage.transactionSync(() =>
            this.commitFinalOutcomeSync({
              req,
              res: validatedRes,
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
              operationId,
            })
          );
          budgetSettled = true;
          return reply;
        }

        try {
          const reply = this.ctx.storage.transactionSync(() => {
            replayDeferredSyncSteps(
              pendingWrites,
              commitNow,
              validatedRes.budgetSpent,
              validatedRes.routeIndex,
              currentRemaining
            );
            const committed = this.commitFinalOutcomeSync({
              req,
              res: validatedRes,
              currentRemaining,
              resetAt,
              now: commitNow,
              useIdempotency,
              scopeKey,
              idempTtlMs,
              consumeApprovalNonce: approvalVerified,
              rollbackOnDeny: pendingWrites.length > 0,
              refreshBudgetFromSql: true,
              reservedBudget,
              maxIdempRows,
              operationId,
            });
            if (pendingWrites.length > 0 && committed.status >= 400) {
              throw new RollbackReplyError(committed);
            }
            return committed;
          });
          budgetSettled = true;
          if (!isReadOnlyMode && reply.status < 400) {
            await this.maybeSchedulePendingAlarm(false);
          }
          return reply;
        } catch (err) {
          if (err instanceof RollbackReplyError) {
            registeredSqlDriver?.onRollback?.(this.sql);
            return err.reply;
          }
          throw err;
        }
      } finally {
        refundReservedBudget();
      }
    }

    // Async binding continuation (parallel across distinct lockKeys; serialized per idempotency/nonce key)
    let step = initialOutcome.step;
    let pendingKind: "async_io" | "sync_sqlite" = "async_io";
    let pendingEffects = initialOutcome.effects;
    let pendingSyncStatements: Extract<SqlPlanPhase, { kind: "sync_sqlite" }>["statements"] = [];
    let effectiveAsyncReq = req;
    const {
      currentRemaining,
      resetAt,
      useIdempotency,
      scopeKey,
      approvalVerified,
      reservedBudget,
      deferredSyncSteps,
      inFlightLeaseInserted,
    } = initialOutcome;
    let executedExternalEffect = false;
    let sawAnyAsyncEffect = false;
    let executedPostAsyncWrite = initialOutcome.hadPriorCommittedWrites;
    let scheduleReconAlarm = false;
    let fanoutBudgetSpent = 0;
    const touchedWorkflowKeys: TouchedWorkflowKey[] = [];
    const asyncEffectsLog: EffectLogEntry[] = [...initialOutcome.priorEffectsLog];
    const kernel = getKernel();
    let budgetSettled = false;
    const settlePartialFanoutBudget = () => {
      if (budgetSettled) return;
      const needsReconciliation =
        !isReadOnlyMode && (executedExternalEffect || executedPostAsyncWrite);
      if (needsReconciliation || fanoutBudgetSpent > 0) {
        budgetSettled = true;
        const settleNow = Date.now();
        this.ctx.storage.transactionSync(() => {
          if (needsReconciliation) {
            this.sql.exec(
              `INSERT OR REPLACE INTO bw_effect_journal
               (operation_id, trace_id, tenant_id, route_index, mode, status, effects_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              operationId,
              traceId,
              tenantId,
              routeIndex,
              executionMode,
              "pending_reconciliation",
              JSON.stringify(asyncEffectsLog),
              now,
              settleNow
            );
            scheduleReconAlarm = true;
          }
          if (fanoutBudgetSpent > 0 || reservedBudget > 0) {
            const bRows = this.sql
              .exec("SELECT remaining, reset_at FROM bw_budgets WHERE principal = ?", req.principal)
              .toArray() as Array<{ remaining: number; reset_at: number }>;
            const fresh = bRows[0];
            if (fresh && settleNow < Number(fresh.reset_at)) {
              const nextRem =
                fanoutBudgetSpent > 0
                  ? Math.max(0, Number(fresh.remaining) - fanoutBudgetSpent)
                  : Math.min(req.maxBudget, Number(fresh.remaining) + reservedBudget);
              this.sql.exec(
                "INSERT OR REPLACE INTO bw_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
                req.principal,
                nextRem,
                Number(fresh.reset_at),
                settleNow
              );
            }
          }
          if (inFlightLeaseInserted) {
            if (needsReconciliation) {
              this.sql.exec(
                "UPDATE bw_idempotency SET lease_expires_at = 0 WHERE scope_key = ? AND status = -1 AND operation_id = ?",
                scopeKey,
                operationId
              );
            } else {
              deleteInFlightLeaseSync(scopeKey, operationId);
            }
          }
        });
        return;
      }
      budgetSettled = true;
      if (reservedBudget <= 0 && !inFlightLeaseInserted) return;
      const refundNow = Date.now();
      this.ctx.storage.transactionSync(() => {
        if (reservedBudget > 0) {
          const bRows = this.sql
            .exec("SELECT remaining, reset_at FROM bw_budgets WHERE principal = ?", req.principal)
            .toArray() as Array<{ remaining: number; reset_at: number }>;
          const fresh = bRows[0];
          if (fresh && refundNow < Number(fresh.reset_at)) {
            const restored = Math.min(req.maxBudget, Number(fresh.remaining) + reservedBudget);
            this.sql.exec(
              "INSERT OR REPLACE INTO bw_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
              req.principal,
              restored,
              Number(fresh.reset_at),
              refundNow
            );
          }
        }
        if (inFlightLeaseInserted) {
          deleteInFlightLeaseSync(scopeKey, operationId);
        }
      });
    };

    try {
    while (step < MAX_CAP_TRAMPOLINE_STEPS) {
      const availableForAsync = Math.max(0, currentRemaining - reservedBudget - fanoutBudgetSpent);
      const stepExec =
        pendingKind === "sync_sqlite"
          ? registeredSqlDriver
            ? (() => {
                // Preserve chronological order without prematurely committing pre-async writes on
                // unrelated read-only SQLite steps: replay deferredSyncSteps BEFORE pendingSyncStatements
                // only when pendingSyncStatements mutates SQLite OR reads a table mutated by deferredSyncSteps.
                const sqlDriver = registeredSqlDriver;
                const pendingIsMutating = pendingSyncStatements.some(
                  (st) => st.op !== "select" && st.op !== "get" && st.op !== "sql_query"
                );
                const deferredMutatedTables = new Set<string>();
                let deferredHasRawSql = false;
                for (const dStep of deferredSyncSteps) {
                  for (const st of dStep.statements) {
                    if (st.op === "select" || st.op === "get" || st.op === "sql_query") continue;
                    if (st.op === "sql_exec" || !st.table || st.table === "__bw_sql_batch__") {
                      deferredHasRawSql = true;
                    } else {
                      deferredMutatedTables.add(st.table);
                    }
                  }
                }
                const pendingReadsDeferredTable =
                  deferredHasRawSql ||
                  pendingSyncStatements.some(
                    (st) =>
                      st.op === "sql_query" ||
                      (typeof st.table === "string" && deferredMutatedTables.has(st.table))
                  );
                if (deferredSyncSteps.length > 0 && (pendingIsMutating || pendingReadsDeferredTable)) {
                  try {
                    const syncOut = this.ctx.storage.transactionSync(() => {
                      replayDeferredSyncSteps(
                        deferredSyncSteps,
                        Date.now(),
                        0,
                        65535,
                        currentRemaining
                      );
                      const out = sqlDriver.execPlannedSync(
                        pendingSyncStatements,
                        effectiveAsyncReq.resolvedShard,
                        effectiveAsyncReq,
                        this.makeSqlDriverContext()
                      );
                      if (!out.ok) {
                        throw Object.assign(new Error("__bw_sync_step_failed__"), { syncOut: out });
                      }
                      return out;
                    });
                    deferredSyncSteps.length = 0;
                    if (!isReadOnlyMode && (deferredMutatedTables.size > 0 || deferredHasRawSql)) {
                      executedPostAsyncWrite = true;
                    }
                    return { ...syncOut, fanoutBudgetSpent: 0 };
                  } catch (txErr) {
                    sqlDriver.onRollback?.(this.sql);
                    if (txErr && typeof txErr === "object" && "syncOut" in txErr) {
                      return (txErr as { syncOut: { ok: false; status: number; bodyBytes: Uint8Array } }).syncOut;
                    }
                    if (txErr instanceof RollbackReplyError) {
                      return { ok: false as const, status: txErr.reply.status, bodyBytes: txErr.reply.bodyBytes };
                    }
                    throw txErr;
                  }
                }
                const syncOut = registeredSqlDriver.execPlannedSync(
                  pendingSyncStatements,
                  effectiveAsyncReq.resolvedShard,
                  effectiveAsyncReq,
                  this.makeSqlDriverContext()
                );
                return syncOut.ok ? { ...syncOut, fanoutBudgetSpent: 0 } : syncOut;
              })()
            : { ok: false as const, status: PROTOCOL.FORBIDDEN, bodyBytes: sqlDriverDisabledBody() }
          : await this.executeAsyncEffectBatch(
              pendingEffects,
              effectiveAsyncReq,
              availableForAsync,
              traceId,
              operationId,
              executionMode,
              touchedWorkflowKeys
            );
      if (!stepExec.ok) {
        if ("fanoutBudgetSpent" in stepExec && typeof stepExec.fanoutBudgetSpent === "number" && stepExec.fanoutBudgetSpent > 0) {
          fanoutBudgetSpent += stepExec.fanoutBudgetSpent;
          executedExternalEffect = true;
        }
        if ("anyMutatingSucceeded" in stepExec && stepExec.anyMutatingSucceeded) {
          executedExternalEffect = true;
        }
        settlePartialFanoutBudget();
        return {
          status: stepExec.status,
          contentType: PRINTED_CONTENT_TYPES[0],
          cacheControl: "no-store",
          flags: 0,
          routeIndex: 65535,
          budgetRemaining: Math.max(0, currentRemaining - reservedBudget - fanoutBudgetSpent),
          idempotencyStatus: "none" as const,
          traceId,
          operationId,
          executionMode,
          bodyBytes: stepExec.bodyBytes,
        };
      }

      if (stepExec.fanoutBudgetSpent > 0) {
        fanoutBudgetSpent += stepExec.fanoutBudgetSpent;
      }
      if (pendingKind === "async_io") {
        if (pendingEffects.some((e) => e.domain !== 10)) {
          sawAnyAsyncEffect = true;
        }
        if (!isReadOnlyMode && pendingEffects.some(isMutatingAsyncEffect)) {
          executedExternalEffect = true;
        }
        for (const eff of pendingEffects) {
          asyncEffectsLog.push({ step, domain: eff.domain, opcode: eff.opcode, binding: eff.binding });
        }
      } else {
        if (
          !isReadOnlyMode &&
          pendingSyncStatements.some((st) => st.op !== "select" && st.op !== "get" && st.op !== "sql_query")
        ) {
          executedPostAsyncWrite = true;
        }
        for (const eff of pendingEffects) {
          asyncEffectsLog.push({ step, domain: eff.domain, opcode: eff.opcode, binding: eff.binding });
        }
      }

      const nextScratch = extractScratchFromResults(
        pendingKind === "async_io" ? pendingEffects : [],
        stepExec.results
      );
      if (nextScratch !== undefined) {
        const updatedHeaders = withScratchHeaderBytes(req.headersBytes, nextScratch);
        if (updatedHeaders === null) {
          settlePartialFanoutBudget();
          return {
            status: PROTOCOL.BAD_REQUEST,
            contentType: PRINTED_CONTENT_TYPES[0],
            cacheControl: "no-store",
            flags: 0,
            routeIndex: 65535,
            budgetRemaining: Math.max(0, currentRemaining - reservedBudget - fanoutBudgetSpent),
            idempotencyStatus: "none" as const,
            traceId,
            operationId,
            executionMode,
            bodyBytes: encoder.encode(JSON.stringify({ error: "Scratch value exceeds header frame byte limit", code: "SCRATCH_TOO_LARGE" })),
          };
        }
        effectiveAsyncReq = { ...req, headersBytes: updatedHeaders };
      }

      step += 1;
      const nextFrame = buildExecFrame(effectiveAsyncReq, currentRemaining, approvalVerified, step, stepExec.results);
      const res = kernel.execOnce(nextFrame);
      if (res.ctCode !== 250) {
        if ((res.flags & FLAG_CONTRACT_ROLLBACK) !== 0) {
          if (executedExternalEffect || executedPostAsyncWrite) {
            const reconNow = Date.now();
            const reconRouteIdx = res.routeIndex !== 65535 ? res.routeIndex : routeIndex;
            const remainingAfterRecon = this.ctx.storage.transactionSync(() => {
              this.sql.exec(
                `INSERT OR REPLACE INTO bw_effect_journal
                 (operation_id, trace_id, tenant_id, route_index, mode, status, effects_json, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                operationId,
                traceId,
                tenantId,
                reconRouteIdx,
                executionMode,
                "pending_reconciliation",
                JSON.stringify(asyncEffectsLog),
                now,
                reconNow
              );
              const bRows = this.sql
                .exec("SELECT remaining, reset_at FROM bw_budgets WHERE principal = ?", req.principal)
                .toArray() as Array<{ remaining: number; reset_at: number }>;
              const fresh = bRows[0];
              let rem = Math.max(0, currentRemaining - reservedBudget - fanoutBudgetSpent);
              if (fresh && reconNow < Number(fresh.reset_at)) {
                rem = Math.max(0, Number(fresh.remaining) - fanoutBudgetSpent);
                this.sql.exec(
                  "INSERT OR REPLACE INTO bw_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
                  req.principal,
                  rem,
                  Number(fresh.reset_at),
                  reconNow
                );
              }
              if (inFlightLeaseInserted) {
                this.sql.exec(
                  "UPDATE bw_idempotency SET lease_expires_at = 0 WHERE scope_key = ? AND status = -1 AND operation_id = ?",
                  scopeKey,
                  operationId
                );
              }
              return rem;
            });
            budgetSettled = true;
            await this.maybeSchedulePendingAlarm(true);
            return {
              status: PROTOCOL.INTERNAL_ERROR,
              contentType: PRINTED_CONTENT_TYPES[0],
              cacheControl: "no-store",
              flags: res.flags,
              routeIndex: reconRouteIdx,
              budgetRemaining: remainingAfterRecon,
              idempotencyStatus: "none" as const,
              traceId,
              operationId,
              executionMode,
              bodyBytes: encoder.encode(
                JSON.stringify({
                  error: "Response contract violation after external effects committed; reconciliation required",
                  code: PROTOCOL.ERRORS.RECONCILIATION_REQUIRED,
                  outcome: "pending_reconciliation",
                  operation_id: operationId,
                  trace_id: traceId,
                  original_status: res.status,
                })
              ),
            };
          }
          settlePartialFanoutBudget();
          return {
            status: res.status >= 400 ? res.status : PROTOCOL.INTERNAL_ERROR,
            contentType: res.contentType || PRINTED_CONTENT_TYPES[0],
            cacheControl: "no-store",
            flags: res.flags,
            routeIndex: res.routeIndex,
            budgetRemaining: currentRemaining,
            idempotencyStatus: "none" as const,
            traceId,
            operationId,
            executionMode,
            bodyBytes: res.bodyBytes,
          };
        }
        const validatedRes = await prevalidateBinaryEnvelope(res, registeredServiceConfig, this.env, req.allowedCaps);
        const commitNow = Date.now();
        let reply: ServiceDoReply;
        try {
          reply = this.ctx.storage.transactionSync(() => {
            const wfBoundaryErr = this.verifyWorkflowResponseBoundarySync(
              req,
              validatedRes,
              tenantId,
              touchedWorkflowKeys,
              commitNow
            );
            if (wfBoundaryErr) {
              throw new RollbackReplyError({
                status: wfBoundaryErr.status,
                contentType: PRINTED_CONTENT_TYPES[0],
                cacheControl: "no-store",
                flags: 0,
                routeIndex: validatedRes.routeIndex,
                budgetRemaining: Math.max(0, currentRemaining - reservedBudget - fanoutBudgetSpent),
                idempotencyStatus: "none" as const,
                traceId,
                operationId,
                executionMode,
                bodyBytes: encoder.encode(wfBoundaryErr.errorBodyJson),
              });
            }
            if (deferredSyncSteps.length > 0 && validatedRes.status < 400) {
              replayDeferredSyncSteps(
                deferredSyncSteps,
                commitNow,
                validatedRes.budgetSpent + fanoutBudgetSpent,
                validatedRes.routeIndex,
                currentRemaining
              );
            }
            const committed = this.commitFinalOutcomeSync({
              req,
              res: validatedRes,
              currentRemaining,
              resetAt,
              now: commitNow,
              useIdempotency,
              scopeKey,
              idempTtlMs,
              consumeApprovalNonce: approvalVerified,
              rollbackOnDeny: deferredSyncSteps.length > 0,
              refreshBudgetFromSql: true,
              reservedBudget,
              extraBudgetSpent: fanoutBudgetSpent,
              maxIdempRows,
              traceId,
              operationId,
              tenantId,
              executionMode,
              recordJournal: sawAnyAsyncEffect || executedExternalEffect || executedPostAsyncWrite || deferredSyncSteps.length > 0,
              journalEffectsJson: JSON.stringify(asyncEffectsLog),
              startedAtMs: now,
            });
            if (deferredSyncSteps.length > 0 && committed.status >= 400) {
              throw new RollbackReplyError(committed);
            }
            return committed;
          });
        } catch (err) {
          if (err instanceof RollbackReplyError) {
            registeredSqlDriver?.onRollback?.(this.sql);
            settlePartialFanoutBudget();
            return err.reply;
          }
          throw err;
        }
        budgetSettled = true;
        if (!isReadOnlyMode && reply.status < 400) {
          await this.maybeSchedulePendingAlarm(false);
        }
        return reply;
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
      const nextPhase = this.planEffectPhase(
        res.bodyBytes,
        step,
        req,
        approvalVerified,
        nextValidated.effects,
        nextValidated.requiresAsync,
        req.resolvedShard,
        executedPostAsyncWrite || deferredSyncSteps.length > 0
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
          pendingEffects = nextValidated.effects;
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
      settlePartialFanoutBudget();
      if (scheduleReconAlarm) {
        await this.maybeSchedulePendingAlarm(true);
      }
    }
    } finally {
      for (let i = acquiredLocks.length - 1; i >= 0; i--) {
        const entry = acquiredLocks[i]!;
        if (this.keyedLocks.get(entry.key) === entry.promise) {
          this.keyedLocks.delete(entry.key);
        }
        entry.release();
      }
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

  activeWasmFrames += 1;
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
    const sessionResp = await handleSessionAuthRoute(request, env, pathname);
    if (sessionResp !== null) {
      const sh = new Headers(sessionResp.headers);
      applyMiddlewareHeaders(sh, mwOpts);
      return new Response(sessionResp.body, { status: sessionResp.status, headers: sh });
    }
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
      if (pathname === "/__bw/journal" && !isHead) {
        if (!isLocalDevAllowed(request, env)) {
          const nh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          applyMiddlewareHeaders(nh, mwOpts);
          return new Response(JSON.stringify({ error: "Route not found", code: "ROUTE_NOT_FOUND" }), {
            status: 404,
            headers: nh,
          });
        }
        const sp = new URLSearchParams(query);
        const shardParam = sp.get("shard")?.trim() || "";
        const doName = shardParam ? `shard:${shardParam}` : "global";
        const stub = env.SERVICE_DO.get(env.SERVICE_DO.idFromName(doName));
        const snap = await stub.inspectJournal();
        const jh = new Headers({
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-BloodWorker-Execution-Mode": "execute",
        });
        applyMiddlewareHeaders(jh, mwOpts);
        return new Response(JSON.stringify(snap), { status: 200, headers: jh });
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
        return Response.json({ engine: "blood-wasm-0.0.30", service: cfg.serviceName, ...kernel.benchRouter(mc, targetPath, n, batched) });
      }
    }

    const trustedRpcExtracted = opts?.trustedRpcPrincipal
      ? extractTrustedRpcContextFromRequest(request, opts.trustedRpcPrincipal)
      : null;
    const trustedRpcContext = trustedRpcExtracted?.rpcContext;
    const trustedRpcHeaderEntries = trustedRpcExtracted?.trustedHeaderEntries ?? [];
    const reqModeHeader = parseRpcModeHeader(request.headers.get("X-BloodWorker-Mode"));
    const dryRun =
      isDryRunMonotonic(query, request.headers.get("X-BloodWorker-Dry-Run")) ||
      reqModeHeader === "preview" ||
      trustedRpcContext?.mode === "preview";
    const simulate =
      !dryRun &&
      (isSimulateRequest(query, request.headers.get("X-BloodWorker-Simulate")) ||
        reqModeHeader === "simulate" ||
        trustedRpcContext?.mode === "simulate");
    const requestTraceId =
      trustedRpcContext?.traceId ?? `tr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const requestOperationId =
      trustedRpcContext?.operationId ?? `op_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;

    // Match optional @bloodworker.cache config for GET routes (precompiled regexes)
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
      const clientHeaderEntries = collectHeaderEntries(request.headers, extractedSet);
      const headersB = packPairs(clientHeaderEntries);
      const cookiesB = parseCookiePairs(request.headers.get("Cookie"));
      void parseHeaderPairs;

      if (pathB.length > 65535 || queryB === null) {
        await cancelRequestBodySafely(request);
        const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(JSON.stringify({ error: "URI or query exceeds 65535 byte limit", code: "URI_TOO_LONG" }), { status: 414, headers: h });
      }
      if (headersB === null || cookiesB === null) {
        await cancelRequestBodySafely(request);
        const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(JSON.stringify({ error: "Headers or cookies exceed 65535 byte limit", code: "HEADER_FIELDS_TOO_LARGE" }), { status: 431, headers: h });
      }

      const idemKeyRaw = request.headers.get("Idempotency-Key")?.trim() || "";
      if (idemKeyRaw && !IDEMP_KEY_RE.test(idemKeyRaw)) {
        await cancelRequestBodySafely(request);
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
      const maxBodyBytes = parsePosInt(env.BLOODWORKER_MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES);
      const isBinaryBody = isBinaryContentType(request.headers.get("Content-Type"));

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

      let effectiveDryRun = dryRun;
      let effectiveSimulate = simulate;

      const makePayloadTooLargeResp = (limitBytes: number): Response => {
        const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(
          JSON.stringify({
            error: `Request body exceeds maximum allowed size of ${limitBytes} bytes`,
            code: "PAYLOAD_TOO_LARGE",
            max_body_bytes: limitBytes,
          }),
          { status: 413, headers: h }
        );
      };

      const getMcpWwwAuthHeader = (): string => {
        const configuredIssuer =
          typeof env.BLOODWORKER_MCP_OAUTH_ISSUER === "string"
            ? env.BLOODWORKER_MCP_OAUTH_ISSUER.trim().replace(/\/+$/, "")
            : "";
        const issuerOrigin = configuredIssuer || new URL(request.url).origin;
        return `Bearer realm="bloodworker-mcp", resource_metadata="${issuerOrigin}/.well-known/oauth-protected-resource"`;
      };

      const makeAuthRequiredResp = (includeMcpWwwAuth: boolean): Response => {
        const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        if (includeMcpWwwAuth) {
          h.set("WWW-Authenticate", getMcpWwwAuthHeader());
        }
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(
          JSON.stringify({
            error: "Authentication required",
            code: PROTOCOL.ERRORS.UNAUTHENTICATED,
          }),
          { status: PROTOCOL.UNAUTHORIZED, headers: h }
        );
      };

      let cachedBodyBytes: Uint8Array | null = null;
      const readBodyOnce = async (): Promise<BoundedBodyResult> => {
        if (cachedBodyBytes !== null) return { ok: true, bytes: cachedBodyBytes };
        const res = await readBoundedRequestBody(request, maxBodyBytes);
        if (res.ok) cachedBodyBytes = res.bytes;
        return res;
      };

      const buildServiceResponse = async (
        res: ServiceDoReply,
        principal: string,
        extraHeaders?: Record<string, string>
      ): Promise<Response> => {
        if (cfg.hasAssets && env.ASSETS && res.status === 404 && res.routeIndex === 65535 && (method === "GET" || method === "HEAD")) {
          const assetResp = await env.ASSETS.fetch(request);
          if (assetResp.status !== 404) {
            const outHeaders = new Headers(assetResp.headers);
            applyMiddlewareHeaders(outHeaders, mwOpts);
            return new Response(method === "HEAD" ? null : assetResp.body, { status: assetResp.status, headers: outHeaders });
          }
        }

        const effectiveExecutionMode: "execute" | "preview" | "simulate" =
          res.executionMode ?? (effectiveDryRun ? "preview" : effectiveSimulate ? "simulate" : "execute");
        const respTraceId = res.traceId || requestTraceId;
        const respOperationId = res.operationId || requestOperationId;
        const headers = new Headers({
          "Cache-Control": res.cacheControl,
          "X-BloodWorker-Principal": principal,
          "X-BloodWorker-Budget-Remaining": String(res.budgetRemaining),
          "X-BloodWorker-Dry-Run": String((res.flags & 2) !== 0),
          "X-BloodWorker-Self-Healing": String((res.flags & 1) !== 0),
          "X-BloodWorker-Idempotency": res.idempotencyStatus,
          "X-BloodWorker-Execution-Mode": effectiveExecutionMode,
          "X-BloodWorker-Trace-Id": respTraceId,
          "X-BloodWorker-Operation-Id": respOperationId,
        });
        if (extraHeaders) {
          for (const [k, v] of Object.entries(extraHeaders)) {
            headers.set(k, v);
          }
        }
        if ((res.flags & 16) !== 0 || effectiveSimulate) headers.set("X-BloodWorker-Simulated", "true");
        if (res.idempotencyStatus === "replayed") headers.set("X-BloodWorker-Idempotency-Replayed", "true");
        if (res.retryAfter) headers.set("Retry-After", res.retryAfter);
        if (isMcp && res.status === PROTOCOL.UNAUTHORIZED && !headers.has("WWW-Authenticate")) {
          headers.set("WWW-Authenticate", getMcpWwwAuthHeader());
        }
        if (res.status === PROTOCOL.METHOD_NOT_ALLOWED && !headers.has("Allow")) {
          const allowedMethods = new Set<string>();
          for (const ra of compiledRegexes.routeAuthEntries) {
            if (ra.re.test(pathname) && ra.method && ra.method !== "*") {
              allowedMethods.add(ra.method.toUpperCase());
            }
          }
          if (allowedMethods.has("GET")) allowedMethods.add("HEAD");
          if (allowedMethods.size > 0) {
            if (cfg.useCors) allowedMethods.add("OPTIONS");
            headers.set("Allow", [...allowedMethods].sort().join(", "));
          }
        }

        if (res.isBinaryEnvelope) {
          let envObj: Record<string, unknown> | null = null;
          try {
            const parsed = JSON.parse(decoder.decode(res.bodyBytes));
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
              envObj = parsed as Record<string, unknown>;
            }
          } catch {
            envObj = null;
          }
          if (!envObj) {
            const eh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            applyMiddlewareHeaders(eh, mwOpts);
            return new Response(
              JSON.stringify({
                error: "Invalid binary response envelope",
                code: "INVALID_BINARY_ENVELOPE",
              }),
              { status: 500, headers: eh }
            );
          }

          const customHeaders =
            envObj.headers && typeof envObj.headers === "object" && !Array.isArray(envObj.headers)
              ? (envObj.headers as Record<string, unknown>)
              : null;
          if (customHeaders) {
            for (const [k, v] of Object.entries(customHeaders)) {
              if (typeof v !== "string" || /[\r\n]/.test(v)) continue;
              const safeName = isSafeBinaryHeaderName(k);
              if (!safeName) continue;
              headers.set(safeName, v);
            }
          }

          const rawEnvCt =
            typeof envObj.content_type === "string" && envObj.content_type.trim() && !/[\r\n]/.test(envObj.content_type)
              ? envObj.content_type.trim()
              : "";
          const r2Binding = typeof envObj.r2_binding === "string" ? envObj.r2_binding.trim() : "";
          const r2Key = typeof envObj.r2_key === "string" ? envObj.r2_key : "";
          const bodyBase64 = typeof envObj.body_base64 === "string" ? envObj.body_base64 : null;
          const noBodyStatus = res.status === 204 || res.status === 304;

          if (r2Binding && r2Key) {
            if (!isSafeR2ObjectKey(r2Key)) {
              const bh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              applyMiddlewareHeaders(bh, mwOpts);
              return new Response(
                JSON.stringify({
                  error: `Invalid R2 object key '${r2Key}': path traversal, encoded separators, or control bytes are forbidden`,
                  code: "INVALID_OBJECT_KEY",
                }),
                { status: PROTOCOL.BAD_REQUEST, headers: bh }
              );
            }
            const isDeclaredR2 = Boolean(cfg.bindings?.some((b) => b.kind === "r2" && b.name === r2Binding));
            if (!isDeclaredR2) {
              const dh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              applyMiddlewareHeaders(dh, mwOpts);
              return new Response(
                JSON.stringify({
                  error: `Undeclared r2 binding '${r2Binding}'`,
                  code: PROTOCOL.ERRORS.CAP_BINDING_DENIED,
                }),
                { status: PROTOCOL.FORBIDDEN, headers: dh }
              );
            }
            const r2 = env[r2Binding] as
              | {
                  head?(key: string): Promise<{
                    size: number;
                    etag?: string;
                    httpMetadata?: { contentType?: string };
                  } | null>;
                  get(
                    key: string,
                    options?: { range?: { offset: number; length: number } }
                  ): Promise<{
                    body: ReadableStream | null;
                    size: number;
                    etag?: string;
                    httpMetadata?: { contentType?: string };
                  } | null>;
                }
              | undefined;
            if (!r2 || typeof r2.get !== "function") {
              const uh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              applyMiddlewareHeaders(uh, mwOpts);
              return new Response(
                JSON.stringify({ error: `R2 binding '${r2Binding}' unavailable`, code: "BINDING_UNAVAILABLE" }),
                { status: PROTOCOL.SERVICE_UNAVAILABLE, headers: uh }
              );
            }

            const imagesBinding =
              typeof envObj.images_binding === "string" ? envObj.images_binding.trim() : "";
            if (imagesBinding) {
              const isDeclaredImages = Boolean(cfg.bindings?.some((b) => b.kind === "images" && b.name === imagesBinding));
              if (!isDeclaredImages) {
                const dh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
                applyMiddlewareHeaders(dh, mwOpts);
                return new Response(
                  JSON.stringify({
                    error: `Undeclared images binding '${imagesBinding}'`,
                    code: PROTOCOL.ERRORS.CAP_BINDING_DENIED,
                  }),
                  { status: PROTOCOL.FORBIDDEN, headers: dh }
                );
              }
              const images = env[imagesBinding] as
                | {
                    input(stream: ReadableStream): {
                      transform(opts: { width?: number; height?: number; fit?: string }): {
                        output(opts: { format: string; quality?: number }): Promise<{ response(): Response; contentType?(): string }>;
                      };
                    };
                  }
                | undefined;
              if (!images || typeof images.input !== "function") {
                const uh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
                applyMiddlewareHeaders(uh, mwOpts);
                return new Response(
                  JSON.stringify({ error: `Images binding '${imagesBinding}' unavailable`, code: "BINDING_UNAVAILABLE" }),
                  { status: PROTOCOL.SERVICE_UNAVAILABLE, headers: uh }
                );
              }
              const validFmts = new Set(["image/webp", "image/avif", "image/jpeg", "image/png"]);
              const validFits = new Set(["scale-down", "contain", "cover", "crop", "pad"]);
              const format =
                typeof envObj.format === "string" && validFmts.has(envObj.format.trim())
                  ? envObj.format.trim()
                  : "image/webp";
              const fit =
                typeof envObj.fit === "string" && validFits.has(envObj.fit.trim())
                  ? envObj.fit.trim()
                  : "scale-down";
              const width =
                typeof envObj.width === "number" && Number.isFinite(envObj.width) && envObj.width > 0
                  ? Math.min(4096, Math.trunc(envObj.width))
                  : undefined;
              const height =
                typeof envObj.height === "number" && Number.isFinite(envObj.height) && envObj.height > 0
                  ? Math.min(4096, Math.trunc(envObj.height))
                  : undefined;
              const quality =
                typeof envObj.quality === "number" && Number.isFinite(envObj.quality) && envObj.quality > 0
                  ? Math.min(100, Math.max(1, Math.trunc(envObj.quality)))
                  : 85;
              if (method === "HEAD" || noBodyStatus) {
                const meta =
                  typeof r2.head === "function" ? await r2.head(r2Key) : await r2.get(r2Key);
                if (meta && "body" in meta && meta.body) {
                  void (meta.body as ReadableStream).cancel?.();
                }
                if (!meta) {
                  const nh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
                  applyMiddlewareHeaders(nh, mwOpts);
                  return new Response(
                    JSON.stringify({ error: `R2 object '${r2Key}' not found`, code: "R2_OBJECT_NOT_FOUND" }),
                    { status: 404, headers: nh }
                  );
                }
                headers.set("Content-Type", format);
                applyMiddlewareHeaders(headers, mwOpts);
                return new Response(null, { status: res.status, headers });
              }
              const srcObj = await r2.get(r2Key);
              if (!srcObj || !srcObj.body) {
                const nh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
                applyMiddlewareHeaders(nh, mwOpts);
                return new Response(
                  JSON.stringify({ error: `R2 object '${r2Key}' not found`, code: "R2_OBJECT_NOT_FOUND" }),
                  { status: 404, headers: nh }
                );
              }
              try {
                const transformed = await images
                  .input(srcObj.body)
                  .transform({ ...(width ? { width } : {}), ...(height ? { height } : {}), fit })
                  .output({ format, quality });
                const imgResp = transformed.response();
                headers.set("Content-Type", transformed.contentType?.() || imgResp.headers.get("Content-Type") || format);
                applyMiddlewareHeaders(headers, mwOpts);
                return new Response(imgResp.body, { status: res.status, headers });
              } catch (err) {
                void srcObj.body.cancel?.();
                const eh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
                applyMiddlewareHeaders(eh, mwOpts);
                return new Response(
                  JSON.stringify({
                    error: err instanceof Error ? err.message : String(err),
                    code: "IMAGES_EXEC_ERROR",
                  }),
                  { status: 422, headers: eh }
                );
              }
            }

            const rawRangeHeader =
              res.status === 200 && (method === "GET" || method === "HEAD")
                ? request.headers.get("Range")
                : null;
            if (rawRangeHeader && !noBodyStatus) {
              const meta =
                typeof r2.head === "function" ? await r2.head(r2Key) : await r2.get(r2Key);
              if (meta && "body" in meta && meta.body) {
                void (meta.body as ReadableStream).cancel?.();
              }
              if (!meta) {
                const nh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
                applyMiddlewareHeaders(nh, mwOpts);
                return new Response(
                  JSON.stringify({ error: `R2 object '${r2Key}' not found`, code: "R2_OBJECT_NOT_FOUND" }),
                  { status: 404, headers: nh }
                );
              }
              const parsedRange = parseSingleByteRangeHeader(rawRangeHeader, meta.size);
              if (parsedRange.kind === "unsatisfiable") {
                headers.set("Accept-Ranges", "bytes");
                headers.set("Content-Range", `bytes */${meta.size}`);
                headers.set("Content-Type", "application/json; charset=utf-8");
                applyMiddlewareHeaders(headers, mwOpts);
                return new Response(
                  JSON.stringify({ error: "Requested byte range not satisfiable", code: "RANGE_NOT_SATISFIABLE" }),
                  { status: 416, headers }
                );
              }
              if (parsedRange.kind === "ok") {
                const rangedObj =
                  method === "HEAD"
                    ? null
                    : await r2.get(r2Key, { range: { offset: parsedRange.start, length: parsedRange.length } });
                if (method !== "HEAD" && !rangedObj) {
                  const nh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
                  applyMiddlewareHeaders(nh, mwOpts);
                  return new Response(
                    JSON.stringify({ error: `R2 object '${r2Key}' not found`, code: "R2_OBJECT_NOT_FOUND" }),
                    { status: 404, headers: nh }
                  );
                }
                const finalCt =
                  rawEnvCt ||
                  rangedObj?.httpMetadata?.contentType ||
                  meta.httpMetadata?.contentType ||
                  "application/octet-stream";
                headers.set("Content-Type", finalCt);
                headers.set("Accept-Ranges", "bytes");
                headers.set("Content-Range", `bytes ${parsedRange.start}-${parsedRange.end}/${meta.size}`);
                headers.set("Content-Length", String(parsedRange.length));
                const etag = rangedObj?.etag || meta.etag;
                if (etag && !headers.has("etag")) {
                  headers.set("ETag", etag);
                }
                applyMiddlewareHeaders(headers, mwOpts);
                if (method === "HEAD") {
                  return new Response(null, { status: 206, headers });
                }
                return new Response(rangedObj!.body, { status: 206, headers });
              }
            }

            const obj = await r2.get(r2Key);
            if (!obj) {
              const nh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              applyMiddlewareHeaders(nh, mwOpts);
              return new Response(
                JSON.stringify({ error: `R2 object '${r2Key}' not found`, code: "R2_OBJECT_NOT_FOUND" }),
                { status: 404, headers: nh }
              );
            }
            const finalCt = rawEnvCt || obj.httpMetadata?.contentType || "application/octet-stream";
            headers.set("Content-Type", finalCt);
            headers.set("Accept-Ranges", "bytes");
            headers.set("Content-Length", String(obj.size));
            if (obj.etag && !headers.has("etag")) {
              headers.set("ETag", obj.etag);
            }
            applyMiddlewareHeaders(headers, mwOpts);
            if (method === "HEAD" || noBodyStatus) {
              void obj.body?.cancel?.();
              return new Response(null, { status: res.status, headers });
            }
            return new Response(obj.body, { status: res.status, headers });
          }

          if (bodyBase64 !== null) {
            const bytes = base64ToBytesLocal(bodyBase64);
            if (bytes === null) {
              const eh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              applyMiddlewareHeaders(eh, mwOpts);
              return new Response(
                JSON.stringify({ error: "Invalid base64 payload in binary response envelope", code: "INVALID_BASE64" }),
                { status: 500, headers: eh }
              );
            }
            headers.set("Content-Type", rawEnvCt || "application/octet-stream");
            headers.set("Content-Length", String(bytes.length));
            applyMiddlewareHeaders(headers, mwOpts);
            return new Response(method === "HEAD" || noBodyStatus ? null : bytes, { status: res.status, headers });
          }

          const eh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          applyMiddlewareHeaders(eh, mwOpts);
          return new Response(
            JSON.stringify({
              error: "Invalid binary response envelope",
              code: "INVALID_BINARY_ENVELOPE",
            }),
            { status: 500, headers: eh }
          );
        }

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

      let routeIsIdempotent = isMcp ? false : meta.isIdempotent;
      let routeTier = isMcp ? 0 : meta.tier;
      let hmacSecretName: string | null = isMcp
        ? null
        : meta.hmacSecretIdx >= 0
          ? (cfg.hmacSecrets[meta.hmacSecretIdx] ?? null)
          : (matchedRouteAuth?.hmacSecret ?? null);
      let effectiveRouteIdx = isMcp ? -1 : meta.routeIdx;
      let routeRequiresHmac = !isMcp && (Boolean(hmacSecretName) || matchedRouteAuth?.auth === "hmac");

      // PERF-01: Edge-isolate stateless fast path for zero-cost public stateless routes (e.g. GET /health)
      const isStatelessPublic =
        !isMcp &&
        !routeRequiresHmac &&
        ((matchedRouteAuth?.stateless === true &&
          matchedRouteAuth.auth === "public" &&
          (pathname === "/health" || (matchedRouteAuth.cost ?? 1) === 0)) ||
          (!matchedRouteAuth && pathname === "/health" && (method === "GET" || method === "HEAD")));
      if (isStatelessPublic) {
        const bodyRes = await readBodyOnce();
        if (!bodyRes.ok) return makePayloadTooLargeResp(bodyRes.maxBytes);
        const fastBodyBytes = bodyRes.bytes;
        const publicPrincipal = "public";
        const publicBudget = 1_000_000;
        const publicAuth: AuthPrincipal = {
          principal: publicPrincipal,
          scope: "read_only",
          maxBudget: publicBudget,
          authenticated: false,
          authSource: "anonymous",
        };
        const fastHeadersB = packPairs([
          ...clientHeaderEntries,
          ...buildTrustedHeaderEntries(publicAuth, fastBodyBytes.length),
          ...trustedRpcHeaderEntries,
        ]);
        if (fastHeadersB === null) {
          const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          applyMiddlewareHeaders(h, mwOpts);
          return new Response(
            JSON.stringify({ error: "Headers or cookies exceed 65535 byte limit", code: "HEADER_FIELDS_TOO_LARGE" }),
            { status: 431, headers: h }
          );
        }
        const fastMode: "execute" | "preview" | "simulate" = effectiveDryRun
          ? "preview"
          : effectiveSimulate
            ? "simulate"
            : "execute";
        const fastReq: ServiceDoRequest = {
          method,
          methodCode,
          pathname,
          principal: publicPrincipal,
          scope: 0,
          maxBudget: publicBudget,
          dryRun: effectiveDryRun,
          simulate: effectiveSimulate,
          approvalVerified: false,
          webhookVerified: false,
          idempotencyKey: "",
          routeIsIdempotent: false,
          routeIndex: effectiveRouteIdx >= 0 ? effectiveRouteIdx : 0,
          routeTier,
          routeRequiresHmac: false,
          canonicalRequestHash: "",
          allowedCaps: 0,
          isLocalDev: isLocalDevAllowed(request, env),
          resolvedShard: null,
          traceId: requestTraceId,
          operationId: requestOperationId,
          executionMode: fastMode,
          ...(trustedRpcContext !== undefined
            ? {
                rpcContext: trustedRpcContext,
                ...(trustedRpcContext.traceId !== undefined ? { rpcTraceId: trustedRpcContext.traceId } : {}),
                ...(trustedRpcContext.operationId !== undefined ? { rpcOperationId: trustedRpcContext.operationId } : {}),
                ...(trustedRpcContext.spanId !== undefined ? { rpcSpanId: trustedRpcContext.spanId } : {}),
                ...(trustedRpcContext.hopCount !== undefined ? { rpcHopCount: trustedRpcContext.hopCount } : {}),
                ...(trustedRpcContext.maxHops !== undefined ? { rpcMaxHops: trustedRpcContext.maxHops } : {}),
                ...(trustedRpcContext.expMs !== undefined ? { rpcExpMs: trustedRpcContext.expMs } : {}),
                ...(trustedRpcContext.mode !== undefined ? { rpcMode: trustedRpcContext.mode } : {}),
                ...(trustedRpcContext.tenantId !== undefined ? { rpcTenantId: trustedRpcContext.tenantId } : {}),
              }
            : {}),
          windowMs: DEFAULT_BUDGET_WINDOW_MS,
          idempTtlMs: DEFAULT_IDEMPOTENCY_TTL_MS,
          maxIdempRows: MAX_STORED_IDEMPOTENCY_ROWS,
          maxBudgetPrincipals: MAX_STORED_BUDGET_PRINCIPALS,
          pathBytes: pathB,
          queryBytes: queryB,
          headersBytes: fastHeadersB,
          cookiesBytes: cookiesB,
          principalBytes: encoder.encode(publicPrincipal),
          bodyBytes: fastBodyBytes,
          isBinaryBody,
          authenticated: false,
          authSource: "anonymous",
        };
        const fastRes = kernel.execOnce(buildExecFrame(fastReq, publicBudget, false, 0, []));
        if (fastRes.ctCode !== 250 && fastRes.status < 500) {
          const validatedFast = await prevalidateBinaryEnvelope(fastRes, cfg, env, fastReq.allowedCaps);
          return buildServiceResponse(
            {
              status: validatedFast.status,
              contentType: validatedFast.contentType,
              cacheControl: validatedFast.cacheControl,
              flags: validatedFast.flags,
              routeIndex: validatedFast.routeIndex,
              budgetRemaining: publicBudget,
              idempotencyStatus: "none",
              ...(validatedFast.ctCode === 251 ? { isBinaryEnvelope: true } : {}),
              bodyBytes: validatedFast.bodyBytes,
            },
            publicPrincipal
          );
        }
      }

      // Safely capture & decode path shard before reading request body
      let resolvedShard: string | null = null;
      if (!isMcp) {
        for (const sr of compiledRegexes.shardEntries) {
          if (sr.method === method || (method === "HEAD" && sr.method === "GET")) {
            const m = sr.re.exec(pathname);
            if (m && m[1]) {
              try {
                resolvedShard = decodeURIComponent(m[1]);
              } catch {
                await cancelRequestBodySafely(request);
                const ih = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
                applyMiddlewareHeaders(ih, mwOpts);
                return new Response(
                  JSON.stringify({ error: "Malformed percent-encoding in shard path parameter", code: "INVALID_PATH" }),
                  { status: 400, headers: ih }
                );
              }
              break;
            }
          }
        }
      }

      const verifyRouteHmac = async (bytes: Uint8Array): Promise<Response | null> => {
        const resolvedSecret = hmacSecretName ? await resolveSecret(env, hmacSecretName) : "";
        const secret = resolvedSecret || (isLocalDevAllowed(request, env) ? DEV_WEBHOOK_SECRET : "");
        const customHmacHeader = matchedRouteAuth?.hmacHeader?.trim() || null;
        const sigHeader =
          (customHmacHeader ? request.headers.get(customHmacHeader) : null) ||
          request.headers.get("X-Webhook-Signature") ||
          request.headers.get("X-BloodWorker-Signature");
        const ok = await verifyWebhookHmac(bytes, sigHeader, secret);
        if (!ok) {
          const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          if (isMcp) h.set("WWW-Authenticate", getMcpWwwAuthHeader());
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
        return null;
      };

      let webhookVerified = false;
      let auth: AuthPrincipal;
      let bodyBytes: Uint8Array;

      if (!isMcp && !routeRequiresHmac) {
        // SEC-01 / P0 Auth-First: authenticate and enforce 401/403 + shard authz BEFORE reading request.body
        const rawAuth = opts?.trustedRpcPrincipal
          ? opts.trustedRpcPrincipal
          : await authenticateRequest(request, env);

        if (!rawAuth.authenticated && rawAuth.errorStatus && rawAuth.errorCode) {
          await cancelRequestBodySafely(request);
          const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          applyMiddlewareHeaders(h, mwOpts);
          return new Response(
            JSON.stringify({
              error: rawAuth.errorMessage || "Authentication or authorization check failed",
              code: rawAuth.errorCode,
            }),
            { status: rawAuth.errorStatus, headers: h }
          );
        }

        if (matchedRouteAuth?.auth === "required" && !rawAuth.authenticated) {
          await cancelRequestBodySafely(request);
          return makeAuthRequiredResp(false);
        }

        if (effectiveSimulate && !rawAuth.authenticated && routeTier > 0 && matchedRouteAuth?.auth !== "public") {
          await cancelRequestBodySafely(request);
          const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          applyMiddlewareHeaders(h, mwOpts);
          return new Response(
            JSON.stringify({
              error: "Authentication required to simulate mutating or approval-gated routes",
              code: PROTOCOL.ERRORS.UNAUTHENTICATED,
            }),
            { status: PROTOCOL.UNAUTHORIZED, headers: h }
          );
        }

        if (resolvedShard !== null) {
          const deniedSh = authorizeShardAccess(rawAuth, resolvedShard);
          if (deniedSh) {
            await cancelRequestBodySafely(request);
            const dh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            applyMiddlewareHeaders(dh, mwOpts);
            return new Response(JSON.stringify({ error: deniedSh.error, code: deniedSh.code }), {
              status: deniedSh.status,
              headers: dh,
            });
          }
        }

        if (!effectiveDryRun && routeTier > 0) {
          const scopeNum = scopeToNum(rawAuth.scope);
          if (routeTier === 1 && scopeNum < 1) {
            await cancelRequestBodySafely(request);
            const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            if (effectiveSimulate) h.set("X-BloodWorker-Simulated", "true");
            applyMiddlewareHeaders(h, mwOpts);
            return new Response(
              JSON.stringify({
                error: "Read-only scope cannot invoke mutating routes",
                code: PROTOCOL.ERRORS.SCOPE_READ_ONLY,
                docs_url: "/llms.txt",
              }),
              { status: PROTOCOL.FORBIDDEN, headers: h }
            );
          }
          if (routeTier === 2) {
            if (scopeNum < 2) {
              await cancelRequestBodySafely(request);
              const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              if (effectiveSimulate) h.set("X-BloodWorker-Simulated", "true");
              applyMiddlewareHeaders(h, mwOpts);
              return new Response(
                JSON.stringify({
                  error: "Admin scope required for approval-gated routes",
                  code: PROTOCOL.ERRORS.APPROVAL_TIER_REQUIRED,
                  docs_url: "/llms.txt",
                }),
                { status: PROTOCOL.FORBIDDEN, headers: h }
              );
            }
            if (!effectiveSimulate && !request.headers.get("X-Approval-Token")?.trim()) {
              await cancelRequestBodySafely(request);
              const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
              applyMiddlewareHeaders(h, mwOpts);
              return new Response(
                JSON.stringify({
                  error: "Valid action-bound X-Approval-Token required for approval-gated routes",
                  code: PROTOCOL.ERRORS.MISSING_APPROVAL_TOKEN,
                  docs_url: "/llms.txt",
                }),
                { status: PROTOCOL.FORBIDDEN, headers: h }
              );
            }
          }
        }

        const bodyRes = await readBodyOnce();
        if (!bodyRes.ok) return makePayloadTooLargeResp(bodyRes.maxBytes);
        bodyBytes = bodyRes.bytes;
        auth = rawAuth;
      } else if (isMcp) {
        // SEC-01 / P0 Auth-First for /mcp: check auth & serviceAuth="required" with RFC 9728 WWW-Authenticate BEFORE reading/parsing body
        const rawAuth = opts?.trustedRpcPrincipal
          ? opts.trustedRpcPrincipal
          : await authenticateRequest(request, env);

        if (!rawAuth.authenticated && rawAuth.errorStatus && rawAuth.errorCode) {
          await cancelRequestBodySafely(request);
          const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          if (rawAuth.errorStatus === PROTOCOL.UNAUTHORIZED) {
            h.set("WWW-Authenticate", getMcpWwwAuthHeader());
          }
          applyMiddlewareHeaders(h, mwOpts);
          return new Response(
            JSON.stringify({
              error: rawAuth.errorMessage || "Authentication or authorization check failed",
              code: rawAuth.errorCode,
            }),
            { status: rawAuth.errorStatus, headers: h }
          );
        }

        if (cfg.serviceAuth === "required" && !rawAuth.authenticated) {
          await cancelRequestBodySafely(request);
          return makeAuthRequiredResp(true);
        }

        const bodyRes = await readBodyOnce();
        if (!bodyRes.ok) return makePayloadTooLargeResp(bodyRes.maxBytes);
        bodyBytes = bodyRes.bytes;

        let mcpResolvedShard: string | null = null;
        try {
          const rpc = JSON.parse(decoder.decode(bodyBytes));
          if (
            rpc &&
            rpc.method === "tools/call" &&
            typeof rpc.params?.name === "string"
          ) {
            if (rpc.params?.dry_run === true || rpc.params?.arguments?.dry_run === true) {
              effectiveDryRun = true;
              effectiveSimulate = false;
            } else if (
              !effectiveDryRun &&
              (rpc.params?.simulate === true || rpc.params?.arguments?.simulate === true)
            ) {
              effectiveSimulate = true;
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

        resolvedShard = mcpResolvedShard;
        routeRequiresHmac = Boolean(hmacSecretName) || matchedRouteAuth?.auth === "hmac";
        if (routeRequiresHmac) {
          const hmacErrResp = await verifyRouteHmac(bodyBytes);
          if (hmacErrResp) return hmacErrResp;
          webhookVerified = true;
        }

        auth =
          webhookVerified && !rawAuth.authenticated && matchedRouteAuth?.auth !== "required"
            ? {
                principal: `webhook:${hmacSecretName ?? `route_${effectiveRouteIdx}`}`,
                scope: "standard",
                maxBudget: 10000,
                shards: ["*"],
                authenticated: true,
                authSource: "webhook",
              }
            : rawAuth;

        if (matchedRouteAuth?.auth === "required" && !auth.authenticated) {
          return makeAuthRequiredResp(true);
        }

        if (effectiveSimulate && !auth.authenticated && routeTier > 0 && matchedRouteAuth?.auth !== "public") {
          const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          h.set("WWW-Authenticate", getMcpWwwAuthHeader());
          applyMiddlewareHeaders(h, mwOpts);
          return new Response(
            JSON.stringify({
              error: "Authentication required to simulate mutating or approval-gated routes",
              code: PROTOCOL.ERRORS.UNAUTHENTICATED,
            }),
            { status: PROTOCOL.UNAUTHORIZED, headers: h }
          );
        }

        if (resolvedShard !== null) {
          const deniedSh = authorizeShardAccess(auth, resolvedShard);
          if (deniedSh) {
            const dh = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            if (deniedSh.status === PROTOCOL.UNAUTHORIZED) {
              dh.set("WWW-Authenticate", getMcpWwwAuthHeader());
            }
            applyMiddlewareHeaders(dh, mwOpts);
            return new Response(JSON.stringify({ error: deniedSh.error, code: deniedSh.code }), {
              status: deniedSh.status,
              headers: dh,
            });
          }
        }
      } else {
        // Non-MCP HMAC route: if dual-factor auth="required", verify Bearer BEFORE reading body; always bound body size
        let preAuth: AuthPrincipal | null = null;
        if (matchedRouteAuth?.auth === "required") {
          preAuth = opts?.trustedRpcPrincipal
            ? opts.trustedRpcPrincipal
            : await authenticateRequest(request, env);
          if (!preAuth.authenticated && preAuth.errorStatus && preAuth.errorCode) {
            await cancelRequestBodySafely(request);
            const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
            applyMiddlewareHeaders(h, mwOpts);
            return new Response(
              JSON.stringify({
                error: preAuth.errorMessage || "Authentication or authorization check failed",
                code: preAuth.errorCode,
              }),
              { status: preAuth.errorStatus, headers: h }
            );
          }
          if (!preAuth.authenticated) {
            await cancelRequestBodySafely(request);
            return makeAuthRequiredResp(false);
          }
        }

        const bodyRes = await readBodyOnce();
        if (!bodyRes.ok) return makePayloadTooLargeResp(bodyRes.maxBytes);
        bodyBytes = bodyRes.bytes;

        const hmacErrResp = await verifyRouteHmac(bodyBytes);
        if (hmacErrResp) return hmacErrResp;
        webhookVerified = true;

        const rawAuth =
          preAuth ??
          (opts?.trustedRpcPrincipal ? opts.trustedRpcPrincipal : await authenticateRequest(request, env));

        // SEC-02: Real HMAC-only webhooks synthesize an authenticated standard principal keyed by bounded route identity
        // (unless route explicitly requires dual-factor Bearer auth via auth="required")
        auth =
          webhookVerified && !rawAuth.authenticated && matchedRouteAuth?.auth !== "required"
            ? {
                principal: `webhook:${hmacSecretName ?? `route_${effectiveRouteIdx}`}`,
                scope: "standard",
                maxBudget: 10000,
                shards: ["*"],
                authenticated: true,
                authSource: "webhook",
              }
            : rawAuth;

        if (!auth.authenticated && auth.errorStatus && auth.errorCode) {
          const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          applyMiddlewareHeaders(h, mwOpts);
          return new Response(
            JSON.stringify({
              error: auth.errorMessage || "Authentication or authorization check failed",
              code: auth.errorCode,
            }),
            { status: auth.errorStatus, headers: h }
          );
        }

        if (effectiveSimulate && !auth.authenticated && routeTier > 0 && matchedRouteAuth?.auth !== "public") {
          const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
          applyMiddlewareHeaders(h, mwOpts);
          return new Response(
            JSON.stringify({
              error: "Authentication required to simulate mutating or approval-gated routes",
              code: PROTOCOL.ERRORS.UNAUTHENTICATED,
            }),
            { status: PROTOCOL.UNAUTHORIZED, headers: h }
          );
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
      }

      const derivedTenantForHash = (() => {
        const fromRpc = trustedRpcContext?.tenantId?.trim();
        if (fromRpc) return fromRpc;
        if (resolvedShard && resolvedShard.trim()) return resolvedShard.trim();
        if (auth.orgId && auth.orgId.trim()) return auth.orgId.trim();
        if (auth.shards && auth.shards.length === 1 && auth.shards[0]) {
          const only = auth.shards[0].trim();
          if (only && only !== "*") return only;
        }
        return "global";
      })();

      const canonicalPrefix = (() => {
        if (!idemKeyRaw || !routeIsIdempotent) return null;
        const tBytes = encoder.encode(derivedTenantForHash);
        const mBytes = encoder.encode(method);
        const total =
          28 +
          tBytes.length +
          mBytes.length +
          pathB.length +
          queryB.length +
          headersB.length +
          cookiesB.length +
          bodyBytes.length;
        const combined = new Uint8Array(total);
        const cdv = new DataView(combined.buffer);
        let coff = 0;
        cdv.setUint32(coff, tBytes.length >>> 0, true); coff += 4;
        combined.set(tBytes, coff); coff += tBytes.length;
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

      const [approvalHashBuf, canonicalHashBuf] = await Promise.all([
        request.headers.has("X-Approval-Token")
          ? crypto.subtle.digest("SHA-256", bodyBytes as BufferSource)
          : Promise.resolve(null),
        canonicalPrefix
          ? crypto.subtle.digest("SHA-256", canonicalPrefix as BufferSource)
          : Promise.resolve(null),
      ]);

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

      const verifiedTenantEntries: Array<[string, string]> =
        (Boolean(trustedRpcContext) || auth.authenticated) &&
        derivedTenantForHash &&
        derivedTenantForHash !== "global" &&
        derivedTenantForHash !== "*"
          ? [["x-bloodworker-verified-tenant", derivedTenantForHash]]
          : [];
      const isLocalDevReq = isLocalDevAllowed(request, env);
      const localDevFaultEntries: Array<[string, string]> = [];
      if (isLocalDevReq) {
        const rawFaultHdr = request.headers.get("x-bw22-fault")?.trim();
        if (rawFaultHdr) localDevFaultEntries.push(["x-bw22-fault", rawFaultHdr]);
        const rawRetrySpanHdr = request.headers.get("x-bw22-retry-span")?.trim();
        if (rawRetrySpanHdr && SAFE_TRACE_IDENT_RE.test(rawRetrySpanHdr)) {
          localDevFaultEntries.push(["x-bw22-retry-span", rawRetrySpanHdr]);
        }
      }
      const trustedHeadersB = packPairs([
        ...clientHeaderEntries,
        ...buildTrustedHeaderEntries(auth, bodyBytes.length),
        ...verifiedTenantEntries,
        ...trustedRpcHeaderEntries,
        ...localDevFaultEntries,
      ]);
      if (trustedHeadersB === null) {
        const h = new Headers({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        applyMiddlewareHeaders(h, mwOpts);
        return new Response(
          JSON.stringify({ error: "Headers or cookies exceed 65535 byte limit", code: "HEADER_FIELDS_TOO_LARGE" }),
          { status: 431, headers: h }
        );
      }

      const baseRouteAllowedCaps =
        effectiveRouteIdx >= 0 && Array.isArray(cfg.routeCaps) && effectiveRouteIdx < cfg.routeCaps.length
          ? (cfg.routeCaps[effectiveRouteIdx] ?? 0xfffff)
          : 0xfffff;
      const routeAllowedCaps =
        effectiveSimulate || effectiveDryRun
          ? baseRouteAllowedCaps & SIMULATE_RO_CAP_MASK
          : baseRouteAllowedCaps;
      const doExecutionMode: "execute" | "preview" | "simulate" = effectiveDryRun
        ? "preview"
        : effectiveSimulate
          ? "simulate"
          : "execute";
      const doReq: ServiceDoRequest = {
        method,
        methodCode,
        pathname,
        principal: auth.principal,
        scope: scopeToNum(auth.scope),
        maxBudget: auth.maxBudget,
        dryRun: effectiveDryRun,
        simulate: effectiveSimulate,
        approvalVerified,
        approvalNonce,
        approvalExpMs,
        webhookVerified,
        idempotencyKey: idemKeyRaw,
        routeIsIdempotent,
        routeIndex: effectiveRouteIdx >= 0 ? effectiveRouteIdx : 0,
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
        traceId: requestTraceId,
        operationId: requestOperationId,
        executionMode: doExecutionMode,
        ...(trustedRpcContext !== undefined
          ? {
              rpcContext: trustedRpcContext,
              ...(trustedRpcContext.traceId !== undefined ? { rpcTraceId: trustedRpcContext.traceId } : {}),
              ...(trustedRpcContext.operationId !== undefined ? { rpcOperationId: trustedRpcContext.operationId } : {}),
              ...(trustedRpcContext.spanId !== undefined ? { rpcSpanId: trustedRpcContext.spanId } : {}),
              ...(trustedRpcContext.hopCount !== undefined ? { rpcHopCount: trustedRpcContext.hopCount } : {}),
              ...(trustedRpcContext.maxHops !== undefined ? { rpcMaxHops: trustedRpcContext.maxHops } : {}),
              ...(trustedRpcContext.expMs !== undefined ? { rpcExpMs: trustedRpcContext.expMs } : {}),
              ...(trustedRpcContext.mode !== undefined ? { rpcMode: trustedRpcContext.mode } : {}),
              ...(trustedRpcContext.tenantId !== undefined ? { rpcTenantId: trustedRpcContext.tenantId } : {}),
            }
          : {}),
        windowMs: parsePosInt(env.BLOODWORKER_BUDGET_WINDOW_MS, DEFAULT_BUDGET_WINDOW_MS),
        idempTtlMs: parsePosInt(env.BLOODWORKER_IDEMPOTENCY_TTL_MS, DEFAULT_IDEMPOTENCY_TTL_MS),
        maxIdempRows: parsePosInt(env.BLOODWORKER_MAX_IDEMPOTENCY_KEYS, MAX_STORED_IDEMPOTENCY_ROWS),
        maxBudgetPrincipals: parsePosInt(env.BLOODWORKER_MAX_BUDGET_PRINCIPALS, MAX_STORED_BUDGET_PRINCIPALS),
        pathBytes: pathB,
        queryBytes: queryB,
        headersBytes: trustedHeadersB,
        cookiesBytes: cookiesB,
        principalBytes: encoder.encode(auth.principal),
        bodyBytes,
        isBinaryBody,
        authenticated: auth.authenticated,
        authShards: auth.shards,
        orgId: auth.orgId,
        orgRole: auth.orgRole,
        authSource: auth.authSource,
      };

      // PERF-01: Pure zero-effect dry_run=true edge-isolate fast path ONLY for mutating/approval routes
      // (where Blood WASM guarantees handler_invoked=false; budgeted read_only routes use edge-ro or DO)
      if (effectiveDryRun && !isMcp && routeTier > 0) {
        const dryRes = kernel.execOnce(buildExecFrame(doReq, auth.maxBudget, approvalVerified, 0, []));
        if (dryRes.ctCode !== 250 && dryRes.status < 500) {
          const validatedDry = await prevalidateBinaryEnvelope(dryRes, cfg, env, doReq.allowedCaps);
          return buildServiceResponse(
            {
              status: validatedDry.status,
              contentType: validatedDry.contentType,
              cacheControl: validatedDry.cacheControl,
              flags: validatedDry.flags,
              routeIndex: validatedDry.routeIndex,
              budgetRemaining: Math.max(0, auth.maxBudget - validatedDry.budgetSpent),
              ...(validatedDry.status === PROTOCOL.RATE_LIMITED ? { retryAfter: "60" } : {}),
              idempotencyStatus: "none",
              ...(validatedDry.ctCode === 251 ? { isBinaryEnvelope: true } : {}),
              bodyBytes: validatedDry.bodyBytes,
            },
            auth.principal
          );
        }
      }

      // PERF-02: Edge-isolate read fast path for tier=0 read_only routes without DO-local tables.
      // In production (!isLocalDev), rate-budgeted routes (routeCost > 0) serialize through BwServiceDO
      // unless BLOODWORKER_EDGE_READ_FAST_PATH="true" is explicitly enabled.
      const hasDoLocalTables = Boolean(cfg.tables?.some((t) => t.scope === "do" || t.scope === "shard"));
      const edgeFastPathAllowed =
        env.BLOODWORKER_EDGE_READ_FAST_PATH === "true" ||
        (env.BLOODWORKER_EDGE_READ_FAST_PATH !== "false" && (doReq.isLocalDev || (doReq.routeCost ?? 1) === 0));
      const canUseEdgeReadFastPath =
        cfg.profile !== "verified" &&
        routeTier === 0 &&
        !isMcp &&
        !routeRequiresHmac &&
        !approvalHeader &&
        !(idemKeyRaw && routeIsIdempotent) &&
        !hasDoLocalTables &&
        auth.maxBudget >= 50 &&
        doReq.maxBudgetPrincipals >= 50 &&
        edgeFastPathAllowed;

      if (canUseEdgeReadFastPath) {
        const edgeReply = await executeEdgeReadOnly(doReq, env, cfg, kernel);
        if (edgeReply !== null) {
          return buildServiceResponse(edgeReply, auth.principal, { "X-BloodWorker-Exec": "edge-ro" });
        }
      }

      const doName = resolvedShard ? `shard:${resolvedShard}` : "global";
      const stub = env.SERVICE_DO.get(env.SERVICE_DO.idFromName(doName));
      const res = await stub.execute(doReq);

      return buildServiceResponse(res, auth.principal);
    };

    const rawResp = cacheCfg
      ? await withEdgeCache(request, cacheCfg, dryRun || simulate, execInner, cfg.extractedHeaders)
      : await execInner();
    if (
      cfg.useCompress &&
      method !== "HEAD" &&
      rawResp.status !== 206 &&
      rawResp.body !== null &&
      !rawResp.headers.has("Content-Encoding") &&
      isCompressibleContentType(rawResp.headers.get("Content-Type")) &&
      (request.headers.get("Accept-Encoding") || "").includes("gzip") &&
      typeof CompressionStream === "function"
    ) {
      const buf = new Uint8Array(await rawResp.arrayBuffer());
      if (buf.length >= 1024) {
        try {
          const ch = new Headers(rawResp.headers);
          ch.delete("Content-Length");
          ch.set("Content-Encoding", "gzip");
          ch.set("Vary", "Accept-Encoding");
          const compressed = new Response(buf).body!.pipeThrough(new CompressionStream("gzip"));
          return new Response(compressed, { status: rawResp.status, headers: ch, encodeBody: "manual" } as ResponseInit);
        } catch (compErr) {
          console.error(
            "[bloodworker] response gzip compression failed, falling back to uncompressed:",
            compErr instanceof Error ? compErr.stack || compErr.message : String(compErr)
          );
          return new Response(buf, { status: rawResp.status, headers: rawResp.headers });
        }
      }
      return new Response(buf, { status: rawResp.status, headers: rawResp.headers });
    }
    return rawResp;
  } catch (err) {
    console.error(
      "[bloodworker] handlePrintedServiceRequest error:",
      err instanceof Error ? err.stack || err.message : String(err)
    );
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
  } finally {
    activeWasmFrames = Math.max(0, activeWasmFrames - 1);
    recycleKernelIfOverLimit();
  }
}
