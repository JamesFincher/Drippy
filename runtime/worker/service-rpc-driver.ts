/**
 * Tree-shakeable zero-hop Fabric RPC capability driver for `DrippyServiceDO`.
 * Only copied and imported when a service declares `@drippy.use` or lives in a `fabric.blood` mesh.
 */
import { DEV_APPROVAL_SECRET, resolveSecret } from "./auth";
import { issueAttenuatedRpcToken, type RpcActionResult, type RpcArgs } from "./fabric-rpc";
import type { BindingDriverContext, BindingEffectResult, ParsedEffectItem } from "./service-do";

export interface ServiceRpcDriverEnv {
  DRIPPY_RPC_SECRET?: string | undefined;
  DRIPPY_FABRIC_RPC_SECRET?: string | undefined;
  BLOODWORKER_APPROVAL_SECRET?: string | undefined;
  DRIPPY_APPROVAL_SECRET?: string | undefined;
  BLOODWORKER_DEV_MODE?: string | undefined;
  DRIPPY_DEV_MODE?: string | undefined;
  [key: string]: unknown;
}

const encoder = new TextEncoder();

export async function execRpcBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const dep = ctx.serviceDepsByBinding.get(eff.binding);
  const peer = ctx.env[eff.binding] as
    | { invokeCapability?: (token: string, action: string, args: RpcArgs) => Promise<RpcActionResult> }
    | undefined;
  if (!dep || !peer || typeof peer.invokeCapability !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `Service RPC binding '${eff.binding}' unavailable`, code: "SERVICE_BINDING_UNAVAILABLE" })),
    };
  }
  const env = ctx.env as unknown as ServiceRpcDriverEnv;
  const envRec = env as Record<string, unknown>;
  const devMode = env.BLOODWORKER_DEV_MODE ?? env.DRIPPY_DEV_MODE;
  const allowLocalDevFallback = ctx.req.isLocalDev && (devMode === undefined || devMode === "true");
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
      bodyBytes: encoder.encode(JSON.stringify({ error: "DRIPPY_RPC_SECRET is required for zero-hop peer service calls", code: "RPC_SECRET_MISSING" })),
    };
  }
  const scopes: string[] = ["read_only"];
  if (eff.opcode === 2 && ctx.req.scope >= 1) scopes.push("standard", "write");
  if (eff.opcode === 2 && ctx.req.scope >= 2) scopes.push("admin");
  const targetService =
    typeof eff.payload.target_service === "string" && eff.payload.target_service
      ? eff.payload.target_service
      : dep.service;
  const token = await issueAttenuatedRpcToken(secret, {
    v: 1,
    tenant_id: ctx.req.resolvedShard || "global",
    principal: ctx.req.principal,
    scopes,
    remaining_budget: ctx.currentRemaining,
    hop_count: 1,
    max_hops: 4,
    trace_id: `tr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
    caller_service: ctx.config?.serviceName || "drippy-caller",
    target_service: targetService,
    exp_ms: Date.now() + 30_000,
  });
  const action = String(eff.payload.action || "health");
  const args =
    eff.payload.args && typeof eff.payload.args === "object" && !Array.isArray(eff.payload.args)
      ? (eff.payload.args as RpcArgs)
      : {};
  const rpcRes = await peer.invokeCapability(token, action, args);
  return { ok: true, result: JSON.stringify(rpcRes) };
}
