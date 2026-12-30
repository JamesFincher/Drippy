/**
 * Tree-shakeable zero-hop Fabric RPC capability driver for `DrippyServiceDO`.
 * Only copied and imported when a service declares `@drippy.use` or lives in a `fabric.blood` mesh.
 */
import { DEV_APPROVAL_SECRET, resolveSecret } from "./auth";
import { PROTOCOL } from "./blood-abi.generated";
import {
  generateRpcSpanId,
  issueAttenuatedRpcToken,
  matchRpcPathPattern,
  type RpcActionResult,
  type RpcArgs,
  type RpcExecutionMode,
} from "./fabric-rpc";
import type {
  BindingDriverContext,
  BindingEffectResult,
  ParsedEffectItem,
  PrintedServiceConfig,
  ServiceDoRequest,
} from "./service-do";

export interface ApprovedRpcEdgeSpec {
  readonly binding: string;
  readonly service: string;
  readonly method: string;
  readonly pathPattern: string;
  readonly scopes?: readonly string[] | undefined;
  readonly maxHops?: number | undefined;
  readonly cost?: number | undefined;
  readonly deadlineMs?: number | undefined;
}

export interface ParentRpcLineageContext {
  readonly traceId?: string | undefined;
  readonly trace_id?: string | undefined;
  readonly operationId?: string | undefined;
  readonly operation_id?: string | undefined;
  readonly spanId?: string | undefined;
  readonly span_id?: string | undefined;
  readonly parentSpanId?: string | null | undefined;
  readonly parent_span_id?: string | null | undefined;
  readonly hopCount?: number | undefined;
  readonly hop_count?: number | undefined;
  readonly maxHops?: number | undefined;
  readonly max_hops?: number | undefined;
  readonly expMs?: number | undefined;
  readonly exp_ms?: number | undefined;
  readonly mode?: RpcExecutionMode | undefined;
  readonly tenantId?: string | undefined;
  readonly tenant_id?: string | undefined;
  readonly callerService?: string | undefined;
  readonly caller_service?: string | undefined;
}

export interface ServiceRpcDriverEnv {
  DRIPPY_PROFILE?: string | undefined;
  DRIPPY_RPC_SECRET?: string | undefined;
  DRIPPY_FABRIC_RPC_SECRET?: string | undefined;
  BLOODWORKER_APPROVAL_SECRET?: string | undefined;
  DRIPPY_APPROVAL_SECRET?: string | undefined;
  BLOODWORKER_DEV_MODE?: string | undefined;
  DRIPPY_DEV_MODE?: string | undefined;
  [key: string]: unknown;
}

type RpcExtendedConfig = PrintedServiceConfig & {
  readonly profile?: string | undefined;
  readonly approvedRpcEdges?: readonly ApprovedRpcEdgeSpec[] | undefined;
};

type RpcExtendedRequest = ServiceDoRequest & {
  readonly rpcContext?: ParentRpcLineageContext | undefined;
  readonly rpcTraceId?: string | undefined;
  readonly rpcOperationId?: string | undefined;
  readonly rpcSpanId?: string | undefined;
  readonly rpcParentSpanId?: string | null | undefined;
  readonly rpcHopCount?: number | undefined;
  readonly rpcMaxHops?: number | undefined;
  readonly rpcExpMs?: number | undefined;
  readonly rpcMode?: RpcExecutionMode | undefined;
  readonly rpcTenantId?: string | undefined;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const IDENT_VALUE_RE = /^[a-zA-Z0-9_.:/@-]{1,128}$/;
const VALID_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const VALID_MODES = new Set<RpcExecutionMode>(["execute", "preview", "simulate"]);

/**
 * Memoizes root `(trace_id, operation_id)` per ingress request so multiple sibling or
 * multi-step RPC calls within the same ingress request share ONE root trace/operation ID,
 * while independent ingress requests receive distinct IDs.
 */
const rootLineageByReqKey = new WeakMap<object, { traceId: string; operationId: string }>();

function getOrCreateRootLineage(req: ServiceDoRequest): { traceId: string; operationId: string } {
  const keyObj: object = req.principalBytes && req.principalBytes.byteLength > 0 ? req.principalBytes : req;
  let existing = rootLineageByReqKey.get(keyObj);
  if (!existing) {
    existing = {
      traceId: `tr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      operationId: `op_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    };
    rootLineageByReqKey.set(keyObj, existing);
  }
  return existing;
}

/**
 * Unpacks `[u16_le klen][key][u16_le vlen][val]...` packed by `service-do.ts`'s `packPairs`.
 */
export function unpackHeaderPairs(bytes: Uint8Array | undefined): Map<string, string> {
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

function validIdent(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return IDENT_VALUE_RE.test(trimmed) ? trimmed : undefined;
}

function parseNonNegInt(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    const n = Number.parseInt(raw.trim(), 10);
    return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  }
  return undefined;
}

function parseMode(raw: unknown): RpcExecutionMode | undefined {
  if (typeof raw !== "string") return undefined;
  const low = raw.trim().toLowerCase() as RpcExecutionMode;
  return VALID_MODES.has(low) ? low : undefined;
}

interface ResolvedParentLineage {
  readonly traceId?: string | undefined;
  readonly operationId?: string | undefined;
  readonly spanId?: string | undefined;
  readonly hopCount: number;
  readonly maxHops?: number | undefined;
  readonly expMs?: number | undefined;
  readonly mode?: RpcExecutionMode | undefined;
  readonly tenantId?: string | undefined;
}

function readParentLineage(req: ServiceDoRequest): ResolvedParentLineage {
  const ext = req as RpcExtendedRequest;
  const rc = ext.rpcContext;
  const hdrs = unpackHeaderPairs(req.headersBytes);

  const traceId =
    validIdent(rc?.traceId) ??
    validIdent(rc?.trace_id) ??
    validIdent(ext.rpcTraceId) ??
    validIdent(hdrs.get("x-drippy-rpc-trace-id"));

  const operationId =
    validIdent(rc?.operationId) ??
    validIdent(rc?.operation_id) ??
    validIdent(ext.rpcOperationId) ??
    validIdent(hdrs.get("x-drippy-rpc-operation-id"));

  const spanId =
    validIdent(rc?.spanId) ??
    validIdent(rc?.span_id) ??
    validIdent(ext.rpcSpanId) ??
    validIdent(hdrs.get("x-drippy-rpc-span-id"));

  const hopCount =
    parseNonNegInt(rc?.hopCount) ??
    parseNonNegInt(rc?.hop_count) ??
    parseNonNegInt(ext.rpcHopCount) ??
    parseNonNegInt(hdrs.get("x-drippy-rpc-hop-count")) ??
    0;

  const maxHops =
    parseNonNegInt(rc?.maxHops) ??
    parseNonNegInt(rc?.max_hops) ??
    parseNonNegInt(ext.rpcMaxHops) ??
    parseNonNegInt(hdrs.get("x-drippy-rpc-max-hops"));

  const expMs =
    parseNonNegInt(rc?.expMs) ??
    parseNonNegInt(rc?.exp_ms) ??
    parseNonNegInt(ext.rpcExpMs) ??
    parseNonNegInt(hdrs.get("x-drippy-rpc-exp-ms"));

  const mode =
    parseMode(rc?.mode) ??
    parseMode(ext.rpcMode) ??
    parseMode(hdrs.get("x-drippy-rpc-mode"));

  const tenantId =
    validIdent(rc?.tenantId) ??
    validIdent(rc?.tenant_id) ??
    validIdent(ext.rpcTenantId) ??
    validIdent(hdrs.get("x-drippy-rpc-tenant"));

  return {
    ...(traceId !== undefined ? { traceId } : {}),
    ...(operationId !== undefined ? { operationId } : {}),
    ...(spanId !== undefined ? { spanId } : {}),
    hopCount,
    ...(maxHops !== undefined ? { maxHops } : {}),
    ...(expMs !== undefined ? { expMs } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(tenantId !== undefined ? { tenantId } : {}),
  };
}

function encodeErrorJson(obj: Record<string, unknown>): Uint8Array {
  return encoder.encode(JSON.stringify(obj));
}

export async function execRpcBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const dep = ctx.serviceDepsByBinding.get(eff.binding);
  const peer = ctx.env[eff.binding] as
    | { invokeCapability?: (token: string, action: string, args: RpcArgs) => Promise<RpcActionResult> }
    | undefined;
  if (!dep || !peer || typeof peer.invokeCapability !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encodeErrorJson({
        error: `Service RPC binding '${eff.binding}' unavailable`,
        code: "SERVICE_BINDING_UNAVAILABLE",
      }),
    };
  }

  const env = ctx.env as unknown as ServiceRpcDriverEnv;
  const envRec = env as Record<string, unknown>;
  const extCfg = ctx.config as RpcExtendedConfig | null;
  const envProfile = typeof env.DRIPPY_PROFILE === "string" ? env.DRIPPY_PROFILE.trim().toLowerCase() : "";
  const cfgProfile = typeof extCfg?.profile === "string" ? extCfg.profile.trim().toLowerCase() : "";
  const isVerifiedProfile = envProfile === "verified" || cfgProfile === "verified";

  const devMode = env.BLOODWORKER_DEV_MODE ?? env.DRIPPY_DEV_MODE;
  const allowLocalDevFallback = !isVerifiedProfile && ctx.req.isLocalDev && (devMode === undefined || devMode === "true");
  const secret =
    (await resolveSecret(envRec, "DRIPPY_RPC_SECRET")) ||
    (await resolveSecret(envRec, "DRIPPY_FABRIC_RPC_SECRET")) ||
    (await resolveSecret(envRec, "BLOODWORKER_APPROVAL_SECRET")) ||
    (await resolveSecret(envRec, "DRIPPY_APPROVAL_SECRET")) ||
    (allowLocalDevFallback ? DEV_APPROVAL_SECRET : "");
  if (!secret) {
    return {
      ok: false,
      status: 503,
      bodyBytes: encodeErrorJson({
        error: "DRIPPY_RPC_SECRET is required for zero-hop peer service calls",
        code: "RPC_SECRET_MISSING",
      }),
    };
  }

  // 1. Resolve root/parent lineage (ONE root trace_id & operation_id across all hops)
  const parent = readParentLineage(ctx.req);
  const root = parent.traceId && parent.operationId ? null : getOrCreateRootLineage(ctx.req);
  const traceId = parent.traceId ?? root!.traceId;
  const operationId = parent.operationId ?? root!.operationId;
  const parentSpanId: string | null = parent.spanId ?? null;
  const spanId = generateRpcSpanId();

  // 2. Resolve action, HTTP method, and enforce caller-side approvedRpcEdges contract
  const action = String(eff.payload.action || "health");
  const rawExplicitMethod =
    typeof eff.payload.method === "string" && eff.payload.method.trim().length > 0
      ? eff.payload.method.trim().toUpperCase()
      : undefined;
  if (rawExplicitMethod !== undefined && !VALID_METHODS.has(rawExplicitMethod)) {
    return {
      ok: false,
      status: 400,
      bodyBytes: encodeErrorJson({
        error: `Unsupported HTTP method '${rawExplicitMethod}' in RPC call`,
        code: "RPC_INVALID_METHOD",
        trace_id: traceId,
        operation_id: operationId,
        span_id: spanId,
        parent_span_id: parentSpanId,
      }),
    };
  }

  const approvedEdges = extCfg?.approvedRpcEdges;
  let matchedEdge: ApprovedRpcEdgeSpec | undefined;
  let resolvedMethod: string;

  if (Array.isArray(approvedEdges) && approvedEdges.length > 0) {
    const pathMatches = approvedEdges.filter(
      (edge) => edge.binding === eff.binding && matchRpcPathPattern(edge.pathPattern, action)
    );
    if (pathMatches.length === 0) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        bodyBytes: encodeErrorJson({
          error: `RPC operation '${action}' on binding '${eff.binding}' is not declared in approvedRpcEdges`,
          code: PROTOCOL.ERRORS.RPC_OPERATION_UNDECLARED,
          trace_id: traceId,
          operation_id: operationId,
          span_id: spanId,
          parent_span_id: parentSpanId,
        }),
      };
    }

    if (rawExplicitMethod !== undefined) {
      matchedEdge = pathMatches.find((e) => e.method.toUpperCase() === rawExplicitMethod);
      if (!matchedEdge) {
        const allowed = [...new Set(pathMatches.map((e) => e.method.toUpperCase()))].join(", ");
        return {
          ok: false,
          status: PROTOCOL.METHOD_NOT_ALLOWED,
          bodyBytes: encodeErrorJson({
            error: `RPC method '${rawExplicitMethod}' does not match approved method(s) [${allowed}] for '${action}' on '${eff.binding}'`,
            code: PROTOCOL.ERRORS.RPC_METHOD_MISMATCH,
            trace_id: traceId,
            operation_id: operationId,
            span_id: spanId,
            parent_span_id: parentSpanId,
          }),
        };
      }
      resolvedMethod = matchedEdge.method.toUpperCase();
    } else if (eff.opcode === 1) {
      matchedEdge = pathMatches.find((e) => READ_ONLY_METHODS.has(e.method.toUpperCase()));
      if (!matchedEdge) {
        const allowed = [...new Set(pathMatches.map((e) => e.method.toUpperCase()))].join(", ");
        return {
          ok: false,
          status: PROTOCOL.METHOD_NOT_ALLOWED,
          bodyBytes: encodeErrorJson({
            error: `Read RPC opcode cannot invoke non-read approved method(s) [${allowed}] for '${action}' on '${eff.binding}'`,
            code: PROTOCOL.ERRORS.RPC_METHOD_MISMATCH,
            trace_id: traceId,
            operation_id: operationId,
            span_id: spanId,
            parent_span_id: parentSpanId,
          }),
        };
      }
      resolvedMethod = matchedEdge.method.toUpperCase();
    } else {
      matchedEdge = pathMatches.find((e) => !READ_ONLY_METHODS.has(e.method.toUpperCase()));
      if (!matchedEdge) {
        const allowed = [...new Set(pathMatches.map((e) => e.method.toUpperCase()))].join(", ");
        return {
          ok: false,
          status: PROTOCOL.METHOD_NOT_ALLOWED,
          bodyBytes: encodeErrorJson({
            error: `Mutating RPC opcode cannot invoke read-only approved method(s) [${allowed}] for '${action}' on '${eff.binding}'`,
            code: PROTOCOL.ERRORS.RPC_METHOD_MISMATCH,
            trace_id: traceId,
            operation_id: operationId,
            span_id: spanId,
            parent_span_id: parentSpanId,
          }),
        };
      }
      resolvedMethod = matchedEdge.method.toUpperCase();
    }
  } else {
    resolvedMethod = rawExplicitMethod ?? (eff.opcode === 1 ? "GET" : "POST");
  }

  // 3. Enforce hop count & max_hops BEFORE invoking peer (zero peer invocation on breach)
  const payloadMaxHops = parseNonNegInt(eff.payload.max_hops);
  const edgeMaxHops = matchedEdge?.maxHops ?? payloadMaxHops ?? 4;
  const effectiveMaxHops = parent.maxHops !== undefined ? Math.min(parent.maxHops, edgeMaxHops) : edgeMaxHops;
  const nextHop = parent.hopCount + 1;
  if (nextHop > effectiveMaxHops) {
    return {
      ok: false,
      status: PROTOCOL.FORBIDDEN,
      bodyBytes: encodeErrorJson({
        error: `RPC hop limit exceeded: hop_count (${nextHop}) exceeds max_hops (${effectiveMaxHops})`,
        code: PROTOCOL.ERRORS.RPC_HOP_EXCEEDED,
        trace_id: traceId,
        operation_id: operationId,
        span_id: spanId,
        parent_span_id: parentSpanId,
        hop_count: nextHop,
        max_hops: effectiveMaxHops,
      }),
    };
  }

  // 4. Enforce monotonic deadline clamping (exp_ms = min(parentExpMs, now + edgeDeadlineMs))
  const now = Date.now();
  const payloadDeadlineMs = parseNonNegInt(eff.payload.deadline_ms);
  const edgeDeadlineMs =
    matchedEdge?.deadlineMs && matchedEdge.deadlineMs > 0
      ? matchedEdge.deadlineMs
      : payloadDeadlineMs && payloadDeadlineMs > 0
        ? payloadDeadlineMs
        : 30_000;
  const candidateExpMs = now + edgeDeadlineMs;
  const effectiveExpMs = parent.expMs !== undefined ? Math.min(parent.expMs, candidateExpMs) : candidateExpMs;
  if (now >= effectiveExpMs) {
    return {
      ok: false,
      status: PROTOCOL.UNAUTHORIZED,
      bodyBytes: encodeErrorJson({
        error: `RPC deadline expired before peer invocation (exp_ms=${effectiveExpMs}, now=${now})`,
        code: "RPC_TOKEN_EXPIRED",
        trace_id: traceId,
        operation_id: operationId,
        span_id: spanId,
        parent_span_id: parentSpanId,
      }),
    };
  }

  // 5. Enforce caller-side budget check against eff.payload.cost / edge.cost
  const rawCost =
    typeof eff.payload.cost === "number" && Number.isFinite(eff.payload.cost)
      ? eff.payload.cost
      : matchedEdge?.cost;
  if (typeof rawCost === "number" && Number.isFinite(rawCost) && rawCost > 0 && ctx.currentRemaining < rawCost) {
    return {
      ok: false,
      status: PROTOCOL.RATE_LIMITED,
      bodyBytes: encodeErrorJson({
        error: `Agent rate budget exhausted before RPC call (remaining=${ctx.currentRemaining}, required=${rawCost})`,
        code: PROTOCOL.ERRORS.AGENT_BUDGET_EXHAUSTED,
        remaining_budget: ctx.currentRemaining,
        required_cost: rawCost,
        trace_id: traceId,
        operation_id: operationId,
        span_id: spanId,
        parent_span_id: parentSpanId,
      }),
    };
  }

  // 6. Monotonic execution mode propagation (preview > simulate > execute)
  const effectiveMode: RpcExecutionMode =
    parent.mode === "preview" || ctx.req.dryRun
      ? "preview"
      : parent.mode === "simulate" || Boolean(ctx.req.simulate)
        ? "simulate"
        : "execute";

  // 7. Compute attenuated scopes
  const scopes: string[] = ["read_only"];
  if (eff.opcode === 2 && ctx.req.scope >= 1) scopes.push("standard", "write");
  if (eff.opcode === 2 && ctx.req.scope >= 2) scopes.push("admin");
  if (matchedEdge?.scopes) {
    for (const sc of matchedEdge.scopes) {
      if (!scopes.includes(sc)) {
        const isReadScope = sc === "read_only" || sc === "read" || sc.endsWith(":read") || sc.endsWith(".read");
        if (ctx.req.scope >= 1 || isReadScope) {
          scopes.push(sc);
        }
      }
    }
  }

  const targetService =
    typeof eff.payload.target_service === "string" && eff.payload.target_service
      ? eff.payload.target_service
      : matchedEdge?.service || dep.service;

  const tenantId = parent.tenantId || ctx.req.resolvedShard || "global";

  const token = await issueAttenuatedRpcToken(secret, {
    v: 1,
    tenant_id: tenantId,
    principal: ctx.req.principal,
    scopes,
    remaining_budget: ctx.currentRemaining,
    hop_count: nextHop,
    max_hops: effectiveMaxHops,
    trace_id: traceId,
    operation_id: operationId,
    span_id: spanId,
    parent_span_id: parentSpanId,
    mode: effectiveMode,
    method: resolvedMethod,
    ...(isVerifiedProfile ? { verified_profile: true } : {}),
    caller_service: ctx.config?.serviceName || "drippy-caller",
    target_service: targetService,
    exp_ms: effectiveExpMs,
  });

  const args =
    eff.payload.args && typeof eff.payload.args === "object" && !Array.isArray(eff.payload.args)
      ? (eff.payload.args as RpcArgs)
      : {};

  const rpcRes = await peer.invokeCapability(token, action, args);

  // HOP-03: Propagate peer RPC failures unless caller explicitly requests error inspection
  if (!rpcRes || !rpcRes.ok) {
    if (eff.payload.inspect_errors === true) {
      return { ok: true, result: JSON.stringify(rpcRes ?? { ok: false, status: 502, code: "RPC_PEER_FAILED" }) };
    }
    const status =
      typeof rpcRes?.status === "number" && rpcRes.status >= 400 && rpcRes.status <= 599 ? rpcRes.status : 502;
    return {
      ok: false,
      status,
      bodyBytes: encodeErrorJson({
        error: rpcRes?.error || "Peer RPC failed",
        code: rpcRes?.code || "RPC_PEER_FAILED",
        trace_id: traceId,
        operation_id: operationId,
        span_id: spanId,
        parent_span_id: parentSpanId,
        stage: "rpc_call",
        affected_service: targetService,
        retryable: status === 503 || status === 504 || status === 429,
        outcome: "failed",
      }),
    };
  }

  return { ok: true, result: JSON.stringify(rpcRes) };
}
