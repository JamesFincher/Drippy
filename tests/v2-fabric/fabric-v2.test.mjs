import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { generateWorkerTs, generateWranglerJsonc } from "../../cli/codegen-worker.mjs";
import {
  buildAndWireFabricGraph,
  FabricSpecError,
  parseFabricBlood,
  printFabricWorkspace,
  verifyFabricContracts,
} from "../../cli/fabric.mjs";
import { parseBloodSpec } from "../../cli/parser.mjs";
import { bootMesh } from "../../cli/scenarios/mesh-runner.mjs";
import { bundleWorkerDir } from "../../cli/scenarios/miniflare-loader.mjs";

// Lightweight `cloudflare:workers` shim for importing runtime TS modules directly in Node tests.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "virtual:cloudflare-workers", shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.(?:ts|mts|cts|js|mjs|cjs|json)$/.test(specifier) &&
      context.parentURL?.startsWith("file://") &&
      context.parentURL.includes("/runtime/worker/")
    ) {
      const parentPath = fileURLToPath(context.parentURL);
      const candidateTs = path.resolve(path.dirname(parentPath), `${specifier}.ts`);
      if (fs.existsSync(candidateTs)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      const candidateDts = path.resolve(path.dirname(parentPath), `${specifier}.d.ts`);
      if (fs.existsSync(candidateDts)) {
        return nextResolve(`${specifier}.d.ts`, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:cloudflare-workers") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export class WorkerEntrypoint {
            constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          }
          export class DurableObject {
            constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const {
  issueAttenuatedRpcToken,
  attenuateRpcToken,
  verifyAttenuatedRpcToken,
  BwRpcEntrypoint,
  matchRpcPathPattern,
} = await import("../../runtime/worker/fabric-rpc.ts");
const { execRpcBinding, unpackHeaderPairs } = await import("../../runtime/worker/service-rpc-driver.ts");

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function packTestPairs(entries) {
  let total = 0;
  const encoded = entries.map(([k, v]) => {
    const kb = encoder.encode(k);
    const vb = encoder.encode(v);
    total += 4 + kb.length + vb.length;
    return [kb, vb];
  });
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let off = 0;
  for (const [kb, vb] of encoded) {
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

function makeBaseReq(overrides = {}) {
  return {
    method: "GET",
    methodCode: 0,
    pathname: "/test",
    principal: "agent_alice",
    scope: 1,
    maxBudget: 100,
    dryRun: false,
    simulate: false,
    approvalVerified: false,
    webhookVerified: false,
    idempotencyKey: "",
    routeIsIdempotent: false,
    routeTier: 0,
    routeRequiresHmac: false,
    canonicalRequestHash: "",
    allowedCaps: 0xffff,
    isLocalDev: true,
    resolvedShard: "acme",
    windowMs: 60_000,
    idempTtlMs: 86_400_000,
    maxIdempRows: 100,
    maxBudgetPrincipals: 100,
    pathBytes: encoder.encode("/test"),
    queryBytes: new Uint8Array(0),
    headersBytes: new Uint8Array(0),
    cookiesBytes: new Uint8Array(0),
    principalBytes: encoder.encode("agent_alice"),
    bodyBytes: new Uint8Array(0),
    ...overrides,
  };
}

describe("BloodWorker 2.0 Queue C: Multi-Op Bindings, Lineage, Verified Enforcement & HOP-03", () => {
  it("1. Multi-op shared bindings (FAB-13): deduplicates wrangler services while preserving all edges in serviceEdgesMap", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-v2-fab13-"));
    try {
      printFabricWorkspace(tmpDir, { name: "multi-op-mesh", version: "2.0.0", domain: "api.multi.test" });

      // Add a second & third distinct operation on the SAME BILLING_SVC binding (GET + POST)
      const fabricFile = path.join(tmpDir, "fabric.blood");
      const fabricSrc = `namespace multi_op_fabric

// @bloodworker.fabric name="multi-op-mesh" version="2.0.0" domain="api.multi.test" tenant_key="tenant_id"
// @bloodworker.service_ref name="auth" path="./services/auth" public_prefix="/auth"
// @bloodworker.service_ref name="billing" path="./services/billing" public_prefix="/billing"
// @bloodworker.service_ref name="realtime" path="./services/realtime" public_prefix="/realtime"
// @bloodworker.edge from="auth" to="billing" via="rpc" route="GET /v1/tenants/{tenant_id}/accounts/{account_id}" binding="BILLING_SVC" scopes="billing:read" max_hops=4
// @bloodworker.edge from="auth" to="billing" via="rpc" route="POST /v1/tenants/{tenant_id}/transfers" binding="BILLING_SVC" scopes="billing:transfer" max_hops=3 cost=5
// @bloodworker.edge from="billing" to="realtime" via="queue" event="invoice.paid" binding="REALTIME_EVENTS_Q"
// @bloodworker.event name="invoice.paid" producer="billing" consumers="realtime" payload="tenant_id:str amount_cents:int"
// @bloodworker.saga name="checkout" steps="billing:charge,realtime:notify" compensate="billing:refund,realtime:revoke_notify"

pub fn fabric_version() -> str { "2.0.0" }
`;
      fs.writeFileSync(fabricFile, fabricSrc);

      const parsed = parseFabricBlood(fabricSrc, fabricFile, tmpDir);
      const specs = new Map();
      for (const svc of parsed.services) {
        const f = path.join(svc.absPath, "service.blood");
        specs.set(svc.name, parseBloodSpec(fs.readFileSync(f, "utf8"), f, svc.absPath));
      }

      const verified = verifyFabricContracts(parsed, specs, { strict: true });
      assert.equal(verified.ok, true);
      assert.equal(verified.checks.queueAlignment.ok, true);
      assert.deepEqual(verified.checks.queueAlignment.warnings, []);

      // Wrangler services array deduplicated to 1 binding for BILLING_SVC
      assert.equal(verified.serviceBindingsMap.auth.length, 1);
      assert.equal(verified.serviceBindingsMap.auth[0].binding, "BILLING_SVC");
      assert.equal(verified.serviceBindingsMap.auth[0].service, "billing");
      assert.equal(verified.serviceBindingsMap.auth[0].routes.length, 2);

      // serviceEdgesMap preserves BOTH operations on BILLING_SVC
      assert.equal(verified.serviceEdgesMap.auth.length, 2);
      const getOp = verified.serviceEdgesMap.auth.find((e) => e.method === "GET");
      const postOp = verified.serviceEdgesMap.auth.find((e) => e.method === "POST");
      assert.ok(getOp, "Expected GET operation preserved on BILLING_SVC");
      assert.ok(postOp, "Expected POST operation preserved on BILLING_SVC");
      assert.equal(getOp.pathPattern, "/v1/tenants/{tenant_id}/accounts/{account_id}");
      assert.equal(postOp.pathPattern, "/v1/tenants/{tenant_id}/transfers");
      assert.equal(postOp.maxHops, 3);
      assert.equal(postOp.cost, 5);

      // Codegen emits approvedRpcEdges & BLOODWORKER_PROFILE when profile="verified" and NEVER emits class BloodWorker*DO
      const authSpec = { ...specs.get("auth"), profile: "verified" };
      const workerTs = generateWorkerTs(authSpec, {
        includeFabricRpc: true,
        approvedRpcEdges: verified.serviceEdgesMap.auth,
      });
      assert.ok(workerTs.includes('"approvedRpcEdges"'));
      assert.ok(workerTs.includes('"/v1/tenants/{tenant_id}/accounts/{account_id}"'));
      assert.ok(workerTs.includes('"/v1/tenants/{tenant_id}/transfers"'));
      assert.ok(workerTs.includes('"X-BloodWorker-Rpc-Operation-Id"'));
      assert.ok(workerTs.includes('"X-BloodWorker-Rpc-Span-Id"'));
      assert.ok(!/class\s+BloodWorker(?:Service|Shard|State|Room)DO\b/.test(workerTs));

      const wrangler = generateWranglerJsonc(authSpec, path.join(tmpDir, "out"));
      assert.ok(wrangler.includes('"BLOODWORKER_PROFILE": "verified"'));

      // Scope/tier mismatch: read_only scope targeting mutating/requires_approval route MUST fail
      const badScopeFabric = fabricSrc.replace('scopes="billing:transfer"', 'scopes="read_only"');
      const parsedBadScope = parseFabricBlood(badScopeFabric, fabricFile, tmpDir);
      assert.throws(
        () => verifyFabricContracts(parsedBadScope, specs),
        (err) => err instanceof FabricSpecError && err.code === "FABRIC_SCOPE_TIER_MISMATCH"
      );

      // Queue alignment mismatch: missing @bloodworker.on_queue on realtime triggers warning & strict error
      const specsBadQueue = new Map(specs);
      specsBadQueue.set("realtime", { ...specs.get("realtime"), queueConsumers: [] });
      const softQueue = verifyFabricContracts(parsed, specsBadQueue, { strict: false });
      assert.equal(softQueue.checks.queueAlignment.ok, false);
      assert.ok(softQueue.checks.queueAlignment.warnings.length >= 1);
      assert.throws(
        () => verifyFabricContracts(parsed, specsBadQueue, { strict: true }),
        (err) => err instanceof FabricSpecError && err.code === "FABRIC_QUEUE_ALIGNMENT"
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("2. Verified-mode BwRpcEntrypoint rejects legacy tokens, dev-secret fallback, bad hops, undeclared ops & wrong methods", async () => {
    const secret = "v2_verified_test_secret_material_256bits";
    const exp = Date.now() + 60_000;

    class VerifiedBillingEntrypoint extends BwRpcEntrypoint {
      constructor(ctx, env) {
        super(ctx, env);
        this.registerAction("/v1/tenants/acme/transfers", ({ token, args }) => ({
          ok: true,
          method: token.method,
          mode: token.mode,
          operation_id: token.operation_id,
          span_id: token.span_id,
          parent_span_id: token.parent_span_id,
          args,
        }));
      }
      approvedOperations() {
        return [
          { method: "GET", pathPattern: "/v1/tenants/{tenant_id}/accounts/{account_id}", allowedCallers: ["auth"] },
          { method: "POST", pathPattern: "/v1/tenants/{tenant_id}/transfers", allowedCallers: ["auth"] },
        ];
      }
    }

    assert.equal(matchRpcPathPattern("/v1/tenants/{tenant_id}/transfers", "/v1/tenants/acme/transfers"), true);
    assert.equal(matchRpcPathPattern("/v1/tenants/{tenant_id}/transfers", "v1/tenants/acme/transfers?dry_run=true"), true);
    assert.equal(matchRpcPathPattern("/v1/tenants/{tenant_id}/transfers", "/v1/tenants/acme/other"), false);

    // 2a. Legacy v1 token (no operation_id/span_id/method) rejected in verified profile
    const legacyToken = await issueAttenuatedRpcToken(secret, {
      v: 1,
      tenant_id: "acme",
      principal: "agent_alice",
      scopes: ["standard", "write"],
      remaining_budget: 50,
      hop_count: 1,
      max_hops: 4,
      trace_id: "tr_legacy_001",
      caller_service: "auth",
      target_service: "billing",
      exp_ms: exp,
    });

    const verifiedEp = new VerifiedBillingEntrypoint(
      {},
      { BLOODWORKER_SERVICE_NAME: "billing", BLOODWORKER_PROFILE: "verified", BLOODWORKER_RPC_SECRET: secret }
    );
    const legacyRes = await verifiedEp.invokeCapability(legacyToken, "/v1/tenants/acme/transfers", { amount: 10 });
    assert.equal(legacyRes.ok, false);
    assert.equal(legacyRes.status, 403);
    assert.equal(legacyRes.code, "RPC_LEGACY_PEER_UNSUPPORTED");

    // Same legacy token succeeds on a non-verified entrypoint
    const nonVerifiedEp = new VerifiedBillingEntrypoint(
      {},
      { BLOODWORKER_SERVICE_NAME: "billing", BLOODWORKER_RPC_SECRET: secret }
    );
    const legacyAllowed = await nonVerifiedEp.invokeCapability(legacyToken, "/v1/tenants/acme/transfers", { amount: 10 });
    assert.equal(legacyAllowed.ok, true);

    // 2b. Verified profile disables dev-mode fallback secret
    const verifiedNoSecretEp = new VerifiedBillingEntrypoint(
      {},
      { BLOODWORKER_SERVICE_NAME: "billing", BLOODWORKER_PROFILE: "verified", BLOODWORKER_DEV_MODE: "true" }
    );
    const noSecretRes = await verifiedNoSecretEp.invokeCapability(legacyToken, "/v1/tenants/acme/transfers", {});
    assert.equal(noSecretRes.ok, false);
    assert.equal(noSecretRes.code, "RPC_SECRET_MISSING");

    // 2c. Valid v2 lineage token succeeds on verified entrypoint & returns full meta
    const v2Token = await issueAttenuatedRpcToken(secret, {
      v: 1,
      tenant_id: "acme",
      principal: "agent_alice",
      scopes: ["standard", "write"],
      remaining_budget: 50,
      hop_count: 1,
      max_hops: 3,
      trace_id: "tr_v2_root_001",
      operation_id: "op_v2_root_001",
      span_id: "sp_hop1_abc",
      parent_span_id: null,
      mode: "preview",
      method: "POST",
      verified_profile: true,
      caller_service: "auth",
      target_service: "billing",
      exp_ms: exp,
    });
    const v2Ok = await verifiedEp.invokeCapability(v2Token, "/v1/tenants/acme/transfers", { amount: 25 });
    assert.equal(v2Ok.ok, true);
    assert.equal(v2Ok.meta?.operation_id, "op_v2_root_001");
    assert.equal(v2Ok.meta?.span_id, "sp_hop1_abc");
    assert.equal(v2Ok.meta?.parent_span_id, null);
    assert.equal(v2Ok.meta?.mode, "preview");
    assert.equal(v2Ok.meta?.method, "POST");

    // 2d. Undeclared operation -> 403 RPC_OPERATION_UNDECLARED
    const undeclared = await verifiedEp.invokeCapability(v2Token, "/v1/tenants/acme/secret-admin", {});
    assert.equal(undeclared.ok, false);
    assert.equal(undeclared.status, 403);
    assert.equal(undeclared.code, "RPC_OPERATION_UNDECLARED");

    // 2e. Method mismatch -> 405 RPC_METHOD_MISMATCH
    const wrongMethodToken = await issueAttenuatedRpcToken(secret, {
      v: 1,
      tenant_id: "acme",
      principal: "agent_alice",
      scopes: ["read_only"],
      remaining_budget: 50,
      hop_count: 1,
      max_hops: 3,
      trace_id: "tr_v2_root_001",
      operation_id: "op_v2_root_001",
      span_id: "sp_hop1_wrong",
      parent_span_id: null,
      mode: "execute",
      method: "GET",
      caller_service: "auth",
      target_service: "billing",
      exp_ms: exp,
    });
    const wrongMethod = await verifiedEp.invokeCapability(wrongMethodToken, "/v1/tenants/acme/transfers", {});
    assert.equal(wrongMethod.ok, false);
    assert.equal(wrongMethod.status, 405);
    assert.equal(wrongMethod.code, "RPC_METHOD_MISMATCH");

    // 2f. hop_count=0 rejected by invokeCapability with 403 RPC_HOP_LIMIT_EXCEEDED
    const zeroHopToken = await issueAttenuatedRpcToken(secret, {
      v: 1,
      tenant_id: "acme",
      principal: "agent_alice",
      scopes: ["standard"],
      remaining_budget: 50,
      hop_count: 0,
      max_hops: 3,
      trace_id: "tr_v2_root_001",
      operation_id: "op_v2_root_001",
      span_id: "sp_hop0",
      method: "POST",
      caller_service: "auth",
      target_service: "billing",
      exp_ms: exp,
    });
    const zeroHopRes = await verifiedEp.invokeCapability(zeroHopToken, "/v1/tenants/acme/transfers", {});
    assert.equal(zeroHopRes.ok, false);
    assert.equal(zeroHopRes.status, 403);
    assert.equal(zeroHopRes.code, "RPC_HOP_LIMIT_EXCEEDED");

    // 2g. attenuateRpcToken preserves operation_id, clamps maxHops, rejects mode escalation
    const childToken = await attenuateRpcToken(secret, v2Token, {
      targetService: "realtime",
      narrowedScopes: ["standard"],
      maxBudget: 20,
      maxHops: 2,
      method: "POST",
    });
    const verifiedChild = await verifyAttenuatedRpcToken(secret, childToken, "realtime");
    assert.equal(verifiedChild.ok, true);
    assert.equal(verifiedChild.payload.trace_id, "tr_v2_root_001");
    assert.equal(verifiedChild.payload.operation_id, "op_v2_root_001");
    assert.equal(verifiedChild.payload.parent_span_id, "sp_hop1_abc");
    assert.ok(verifiedChild.payload.span_id && verifiedChild.payload.span_id !== "sp_hop1_abc");
    assert.equal(verifiedChild.payload.hop_count, 2);
    assert.equal(verifiedChild.payload.max_hops, 2);
    assert.equal(verifiedChild.payload.mode, "preview");

    await assert.rejects(
      () =>
        attenuateRpcToken(secret, v2Token, {
          targetService: "realtime",
          narrowedScopes: ["standard"],
          mode: "execute",
        }),
      /RPC_MODE_ESCALATION/
    );
  });

  it("3. execRpcBinding propagates 3-hop lineage, enforces max_hops=1, multi-op methods, budget & HOP-03 errors", async () => {
    const secret = "driver_test_secret_key_256bit_material";
    const capturedTokens = [];

    const relayPeer = {
      async invokeCapability(token, action, args) {
        const v = await verifyAttenuatedRpcToken(secret, token, "relay");
        assert.equal(v.ok, true);
        capturedTokens.push({ hop: "relay", payload: v.payload, action, args });
        return {
          ok: true,
          status: 200,
          data: { relay: true },
          meta: {
            service: "relay",
            action,
            tenant_id: v.payload.tenant_id,
            principal: v.payload.principal,
            trace_id: v.payload.trace_id,
            operation_id: v.payload.operation_id,
            span_id: v.payload.span_id,
            parent_span_id: v.payload.parent_span_id,
            hop_count: v.payload.hop_count,
            remaining_budget: v.payload.remaining_budget - 1,
            mode: v.payload.mode,
            method: v.payload.method,
          },
        };
      },
    };

    let leafCalls = 0;
    const leafPeer = {
      async invokeCapability(token, action, args) {
        leafCalls++;
        const v = await verifyAttenuatedRpcToken(secret, token, "leaf");
        assert.equal(v.ok, true);
        capturedTokens.push({ hop: "leaf", payload: v.payload, action, args });
        return {
          ok: true,
          status: 200,
          data: { leaf: 42 },
          meta: {
            service: "leaf",
            action,
            tenant_id: v.payload.tenant_id,
            principal: v.payload.principal,
            trace_id: v.payload.trace_id,
            operation_id: v.payload.operation_id,
            span_id: v.payload.span_id,
            parent_span_id: v.payload.parent_span_id,
            hop_count: v.payload.hop_count,
            remaining_budget: v.payload.remaining_budget - 1,
            mode: v.payload.mode,
            method: v.payload.method,
          },
        };
      },
    };

    const gatewayConfig = {
      serviceName: "gateway",
      serviceVersion: "2.0.0",
      profile: "verified",
      approvedRpcEdges: [
        { binding: "RELAY_SVC", service: "relay", method: "GET", pathPattern: "/v1/items/{id}", scopes: ["read_only"], maxHops: 4, cost: 2 },
        { binding: "RELAY_SVC", service: "relay", method: "DELETE", pathPattern: "/v1/items/{id}", scopes: ["standard", "write"], maxHops: 4, cost: 3 },
      ],
    };

    // 3a. Hop 1 (gateway -> relay): DELETE on shared binding selects exact DELETE method & mints root lineage
    const gwReq = makeBaseReq({ dryRun: true });
    const gwCtx = {
      env: { BLOODWORKER_RPC_SECRET: secret, BLOODWORKER_PROFILE: "verified", RELAY_SVC: relayPeer },
      sql: {},
      transactionSync: (fn) => fn(),
      config: gatewayConfig,
      req: gwReq,
      currentRemaining: 50,
      serviceDepsByBinding: new Map([["RELAY_SVC", { service: "relay", binding: "RELAY_SVC" }]]),
    };

    const hop1Res = await execRpcBinding(
      { domain: 9, opcode: 2, binding: "RELAY_SVC", payload: { action: "/v1/items/it_9", method: "DELETE", args: { hard: true } }, rawPayloadBytes: new Uint8Array(0) },
      gwCtx
    );
    assert.equal(hop1Res.ok, true);
    const hop1Tok = capturedTokens[0].payload;
    assert.equal(hop1Tok.hop_count, 1);
    assert.equal(hop1Tok.parent_span_id, null);
    assert.equal(hop1Tok.method, "DELETE");
    assert.equal(hop1Tok.mode, "preview");
    assert.ok(hop1Tok.trace_id.startsWith("tr_"));
    assert.ok(hop1Tok.operation_id.startsWith("op_"));
    assert.ok(hop1Tok.span_id.startsWith("sp_"));

    // Sibling call on SAME gateway request shares root trace_id & operation_id, fresh span_id
    const hop1Sibling = await execRpcBinding(
      { domain: 9, opcode: 1, binding: "RELAY_SVC", payload: { action: "/v1/items/it_9", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      gwCtx
    );
    assert.equal(hop1Sibling.ok, true);
    const sibTok = capturedTokens[1].payload;
    assert.equal(sibTok.trace_id, hop1Tok.trace_id);
    assert.equal(sibTok.operation_id, hop1Tok.operation_id);
    assert.notEqual(sibTok.span_id, hop1Tok.span_id);
    assert.equal(sibTok.method, "GET");

    // Independent ingress request gets distinct trace_id & operation_id
    const otherReq = makeBaseReq();
    const otherRes = await execRpcBinding(
      { domain: 9, opcode: 1, binding: "RELAY_SVC", payload: { action: "/v1/items/it_9", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      { ...gwCtx, req: otherReq }
    );
    assert.equal(otherRes.ok, true);
    const otherTok = capturedTokens[2].payload;
    assert.notEqual(otherTok.trace_id, hop1Tok.trace_id);
    assert.notEqual(otherTok.operation_id, hop1Tok.operation_id);

    // 3b. Hop 2 (relay -> leaf) reading packed headersBytes preserves exact trace_id, operation_id, chains span_id & clamps exp_ms
    const parentExpMs = Date.now() + 10_000;
    const relayHeaders = packTestPairs([
      ["x-bloodworker-rpc-trace-id", hop1Tok.trace_id],
      ["x-bloodworker-rpc-operation-id", hop1Tok.operation_id],
      ["x-bloodworker-rpc-span-id", hop1Tok.span_id],
      ["x-bloodworker-rpc-hop-count", "1"],
      ["x-bloodworker-rpc-max-hops", "3"],
      ["x-bloodworker-rpc-exp-ms", String(parentExpMs)],
      ["x-bloodworker-rpc-mode", "simulate"],
      ["x-bloodworker-rpc-tenant", "acme"],
    ]);
    const unpacked = unpackHeaderPairs(relayHeaders);
    assert.equal(unpacked.get("x-bloodworker-rpc-trace-id"), hop1Tok.trace_id);

    const relayCtx = {
      env: { BLOODWORKER_RPC_SECRET: secret, BLOODWORKER_PROFILE: "verified", LEAF_SVC: leafPeer },
      sql: {},
      transactionSync: (fn) => fn(),
      config: {
        serviceName: "relay",
        serviceVersion: "2.0.0",
        profile: "verified",
        approvedRpcEdges: [
          { binding: "LEAF_SVC", service: "leaf", method: "GET", pathPattern: "/leaf", scopes: ["read_only"], maxHops: 4, cost: 1 },
        ],
      },
      req: makeBaseReq({ headersBytes: relayHeaders }),
      currentRemaining: 40,
      serviceDepsByBinding: new Map([["LEAF_SVC", { service: "leaf", binding: "LEAF_SVC" }]]),
    };
    const hop2Res = await execRpcBinding(
      { domain: 9, opcode: 1, binding: "LEAF_SVC", payload: { action: "/leaf", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      relayCtx
    );
    assert.equal(hop2Res.ok, true);
    assert.equal(leafCalls, 1);
    const hop2Tok = capturedTokens[3].payload;
    assert.equal(hop2Tok.trace_id, hop1Tok.trace_id);
    assert.equal(hop2Tok.operation_id, hop1Tok.operation_id);
    assert.equal(hop2Tok.parent_span_id, hop1Tok.span_id);
    assert.notEqual(hop2Tok.span_id, hop1Tok.span_id);
    assert.equal(hop2Tok.hop_count, 2);
    assert.equal(hop2Tok.max_hops, 3);
    assert.ok(hop2Tok.exp_ms <= parentExpMs);
    assert.equal(hop2Tok.mode, "simulate");

    // 3c. max_hops=1 on relay blocks leaf with 403 RPC_HOP_LIMIT_EXCEEDED and ZERO leaf invocation!
    const hopLimitHeaders = packTestPairs([
      ["x-bloodworker-rpc-trace-id", hop1Tok.trace_id],
      ["x-bloodworker-rpc-operation-id", hop1Tok.operation_id],
      ["x-bloodworker-rpc-span-id", hop1Tok.span_id],
      ["x-bloodworker-rpc-hop-count", "1"],
      ["x-bloodworker-rpc-max-hops", "1"],
    ]);
    const blockedHop = await execRpcBinding(
      { domain: 9, opcode: 1, binding: "LEAF_SVC", payload: { action: "/leaf", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      { ...relayCtx, req: makeBaseReq({ headersBytes: hopLimitHeaders }) }
    );
    assert.equal(blockedHop.ok, false);
    assert.equal(blockedHop.status, 403);
    assert.equal(JSON.parse(decoder.decode(blockedHop.bodyBytes)).code, "RPC_HOP_LIMIT_EXCEEDED");
    assert.equal(leafCalls, 1, "Leaf MUST NOT be invoked when hop_count exceeds max_hops");

    // 3d. Undeclared operation & method mismatch rejected caller-side before peer invocation
    const undeclaredCaller = await execRpcBinding(
      { domain: 9, opcode: 1, binding: "LEAF_SVC", payload: { action: "/secret", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      relayCtx
    );
    assert.equal(undeclaredCaller.ok, false);
    assert.equal(undeclaredCaller.status, 403);
    assert.equal(JSON.parse(decoder.decode(undeclaredCaller.bodyBytes)).code, "RPC_OPERATION_UNDECLARED");
    assert.equal(leafCalls, 1);

    const wrongMethodCaller = await execRpcBinding(
      { domain: 9, opcode: 2, binding: "LEAF_SVC", payload: { action: "/leaf", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      relayCtx
    );
    assert.equal(wrongMethodCaller.ok, false);
    assert.equal(wrongMethodCaller.status, 405);
    assert.equal(JSON.parse(decoder.decode(wrongMethodCaller.bodyBytes)).code, "RPC_METHOD_MISMATCH");
    assert.equal(leafCalls, 1);

    // 3e. Budget exhausted rejected with 429 AGENT_BUDGET_EXHAUSTED before peer invocation
    const lowBudgetRes = await execRpcBinding(
      { domain: 9, opcode: 1, binding: "RELAY_SVC", payload: { action: "/v1/items/it_9", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      { ...gwCtx, currentRemaining: 1 }
    );
    assert.equal(lowBudgetRes.ok, false);
    assert.equal(lowBudgetRes.status, 429);
    assert.equal(JSON.parse(decoder.decode(lowBudgetRes.bodyBytes)).code, "AGENT_BUDGET_EXHAUSTED");

    // 3f. Verified profile disables DEV_APPROVAL_SECRET fallback
    const noSecretDriver = await execRpcBinding(
      { domain: 9, opcode: 1, binding: "RELAY_SVC", payload: { action: "/v1/items/it_9", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      { ...gwCtx, env: { BLOODWORKER_PROFILE: "verified", BLOODWORKER_DEV_MODE: "true", RELAY_SVC: relayPeer } }
    );
    assert.equal(noSecretDriver.ok, false);
    assert.equal(noSecretDriver.status, 503);
    assert.equal(JSON.parse(decoder.decode(noSecretDriver.bodyBytes)).code, "RPC_SECRET_MISSING");

    // 3g. HOP-03: !rpcRes.ok fails with structured error envelope (and inspect_errors=true allows inspection)
    const failingPeer = {
      async invokeCapability() {
        return { ok: false, status: 503, code: "UPSTREAM_OVERLOADED", error: "Leaf overloaded" };
      },
    };
    const hop03Res = await execRpcBinding(
      { domain: 9, opcode: 1, binding: "LEAF_SVC", payload: { action: "/leaf", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      { ...relayCtx, env: { BLOODWORKER_RPC_SECRET: secret, LEAF_SVC: failingPeer } }
    );
    assert.equal(hop03Res.ok, false);
    assert.equal(hop03Res.status, 503);
    const hop03Body = JSON.parse(decoder.decode(hop03Res.bodyBytes));
    assert.equal(hop03Body.code, "UPSTREAM_OVERLOADED");
    assert.equal(hop03Body.stage, "rpc_call");
    assert.equal(hop03Body.affected_service, "leaf");
    assert.equal(hop03Body.retryable, true);
    assert.equal(hop03Body.outcome, "failed");
    assert.equal(hop03Body.trace_id, hop1Tok.trace_id);
    assert.equal(hop03Body.operation_id, hop1Tok.operation_id);

    const inspectRes = await execRpcBinding(
      { domain: 9, opcode: 1, binding: "LEAF_SVC", payload: { action: "/leaf", args: {}, inspect_errors: true }, rawPayloadBytes: new Uint8Array(0) },
      { ...relayCtx, env: { BLOODWORKER_RPC_SECRET: secret, LEAF_SVC: failingPeer } }
    );
    assert.equal(inspectRes.ok, true);
    assert.equal(JSON.parse(inspectRes.result).code, "UPSTREAM_OVERLOADED");
  });

  it("4. Live 3-Worker Miniflare mesh (gateway -> relay -> leaf) verifies 3-hop lineage, max_hops=1 block, preview/simulate & HOP-03", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-v2-live-mesh-"));
    let mesh = null;
    try {
      const fabricBlood = `namespace v2_hops_fabric

// @bloodworker.fabric name="v2-hops-mesh" version="2.0.0" domain="v2hops.local.test" tenant_key="tenant_id"
// @bloodworker.service_ref name="gateway" path="./services/gateway" public_prefix="/gateway"
// @bloodworker.service_ref name="relay" path="./services/relay" public_prefix="/relay"
// @bloodworker.service_ref name="leaf" path="./services/leaf" public_prefix="/leaf"
// @bloodworker.edge from="gateway" to="relay" via="rpc" route="GET /relay" binding="RELAY_SVC" scopes="read_only" max_hops=4
// @bloodworker.edge from="gateway" to="relay" via="rpc" route="GET /relay-tight" binding="RELAY_SVC" scopes="read_only" max_hops=1
// @bloodworker.edge from="gateway" to="relay" via="rpc" route="GET /relay-fail" binding="RELAY_SVC" scopes="read_only" max_hops=4
// @bloodworker.edge from="gateway" to="relay" via="rpc" route="POST /relay-write" binding="RELAY_SVC" scopes="standard,write" max_hops=4
// @bloodworker.edge from="gateway" to="relay" via="rpc" route="DELETE /relay-items/{item_id}" binding="RELAY_SVC" scopes="standard,write" max_hops=4
// @bloodworker.edge from="relay" to="leaf" via="rpc" route="GET /leaf" binding="LEAF_SVC" scopes="read_only" max_hops=4
// @bloodworker.edge from="relay" to="leaf" via="rpc" route="GET /leaf-fail" binding="LEAF_SVC" scopes="read_only" max_hops=4
// @bloodworker.edge from="relay" to="leaf" via="rpc" route="POST /leaf-write" binding="LEAF_SVC" scopes="standard,write" max_hops=4
// @bloodworker.edge from="relay" to="leaf" via="rpc" route="DELETE /leaf-items/{item_id}" binding="LEAF_SVC" scopes="standard,write" max_hops=4

pub fn fabric_version() -> str { "2.0.0" }
`;

      const leafBlood = `namespace leaf_v2_svc

// @bloodworker.service name="leaf" version="2.0.0" profile="verified" cors="*"
// @bloodworker.middleware cors, timing, request_id
// @bloodworker.table name="leaf_audit" scope="do" fields="id:str,msg:str"

/// @bloodworker.route GET /health summary="Leaf health" tier="read_only" cost=0 auth="public"
/// @bloodworker.returns status=200 schema="status:str node:str"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\",\\"node\\":\\"leaf\\"}")
}

/// @bloodworker.route GET /leaf summary="Leaf value" tier="read_only" cost=1
/// @bloodworker.returns status=200 schema="node:str value:int seen_mode:str"
pub fn handle_leaf(ctx: BwCtx) -> BwResp {
    let mode = ctx.header("x-bloodworker-rpc-mode") ?? "execute"
    bw_json(200u16, "{\\"node\\":\\"leaf\\",\\"value\\":42,\\"seen_mode\\":\\"\${bw_json_escape(mode)}\\"}")
}

/// @bloodworker.route GET /leaf-fail summary="Leaf failure" tier="read_only" cost=1
/// @bloodworker.returns status=503 schema="error:str code:str"
pub fn handle_leaf_fail(_ctx: BwCtx) -> BwResp {
    bw_json(503u16, "{\\"error\\":\\"leaf down\\",\\"code\\":\\"LEAF_DOWN\\"}")
}

/// @bloodworker.route POST /leaf-write summary="Write audit row to leaf DO SQLite" tier="mutating" cost=1
/// @bloodworker.needs cf.Db
/// @bloodworker.returns status=201 schema="written:bool id:str"
pub fn handle_leaf_write(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        return bw_await(bw_db_insert("leaf_audit", "{\\"id\\":\\"row-1\\",\\"msg\\":\\"written\\"}"))
    }
    bw_json(201u16, "{\\"written\\":true,\\"id\\":\\"row-1\\"}")
}

/// @bloodworker.route GET /leaf-rows summary="List leaf DO SQLite rows" tier="read_only" cost=1
/// @bloodworker.needs cf.Db
/// @bloodworker.returns status=200 extra="allow" schema="rows:array count:int"
pub fn handle_leaf_rows(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        return bw_await(bw_db_select("leaf_audit", "{}", "id", 50u32))
    }
    let rows = ctx.effect_result(0u64) ?? "[]"
    bw_json(200u16, rows)
}

/// @bloodworker.route DELETE /leaf-items/{item_id} summary="Delete leaf item verifying exact HTTP method" tier="mutating" cost=1
/// @bloodworker.extract path:item_id
/// @bloodworker.returns status=200 schema="deleted:str method:str"
pub fn handle_leaf_delete(ctx: BwCtx) -> BwResp {
    let item_id = ctx.path_param("item_id") ?? ""
    bw_json(200u16, "{\\"deleted\\":\\"\${bw_json_escape(item_id)}\\",\\"method\\":\\"\${bw_json_escape(ctx.method)}\\"}")
}
`;

      const relayBlood = `namespace relay_v2_svc

// @bloodworker.service name="relay" version="2.0.0" profile="verified" cors="*"
// @bloodworker.middleware cors, timing, request_id
// @bloodworker.use service="leaf" binding="LEAF_SVC"

/// @bloodworker.route GET /health summary="Relay health" tier="read_only" cost=0 auth="public"
/// @bloodworker.returns status=200 schema="status:str node:str"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\",\\"node\\":\\"relay\\"}")
}

/// @bloodworker.route GET /relay summary="Relay to leaf" tier="read_only" cost=1
/// @bloodworker.needs service.leaf
/// @bloodworker.returns status=200 extra="allow" schema="ok:bool status:int"
pub fn handle_relay(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        return bw_await(bw_rpc_query("LEAF_SVC", "/leaf", "{}"))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    bw_json(200u16, res)
}

/// @bloodworker.route GET /relay-tight summary="Relay with tight hop limit" tier="read_only" cost=1
/// @bloodworker.needs service.leaf
/// @bloodworker.returns status=200 extra="allow" schema="ok:bool status:int"
pub fn handle_relay_tight(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        return bw_await(bw_rpc_query("LEAF_SVC", "/leaf", "{}"))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    bw_json(200u16, res)
}

/// @bloodworker.route GET /relay-fail summary="Relay calling failing leaf" tier="read_only" cost=1
/// @bloodworker.needs service.leaf
/// @bloodworker.returns status=200 extra="allow" schema="ok:bool status:int"
pub fn handle_relay_fail(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        return bw_await(bw_rpc_query("LEAF_SVC", "/leaf-fail", "{}"))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    bw_json(200u16, res)
}

/// @bloodworker.route POST /relay-write summary="Relay mutating write to leaf" tier="mutating" cost=1
/// @bloodworker.needs service.leaf
/// @bloodworker.ungrounded_ok reason="stateless relay forwarding mutating RPC in test fixture"
/// @bloodworker.returns status=200 extra="allow" schema="ok:bool status:int"
pub fn handle_relay_write(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        return bw_await(bw_rpc_mutate("LEAF_SVC", "/leaf-write", "{}"))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    bw_json(200u16, res)
}

/// @bloodworker.route DELETE /relay-items/{item_id} summary="Relay DELETE to leaf" tier="mutating" cost=1
/// @bloodworker.needs service.leaf
/// @bloodworker.extract path:item_id
/// @bloodworker.ungrounded_ok reason="stateless relay forwarding DELETE RPC in test fixture"
/// @bloodworker.returns status=200 extra="allow" schema="ok:bool status:int"
pub fn handle_relay_delete(ctx: BwCtx) -> BwResp {
    let item_id = ctx.path_param("item_id") ?? ""
    if ctx.step == 0u8 {
        return bw_await(bw_rpc_mutate("LEAF_SVC", "/leaf-items/\${item_id}", "{}"))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    bw_json(200u16, res)
}
`;

      const gatewayBlood = `namespace gateway_v2_svc

// @bloodworker.service name="gateway" version="2.0.0" profile="verified" cors="*"
// @bloodworker.middleware cors, timing, request_id
// @bloodworker.use service="relay" binding="RELAY_SVC"

/// @bloodworker.route GET /health summary="Gateway health" tier="read_only" cost=0 auth="public"
/// @bloodworker.returns status=200 schema="status:str node:str"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\",\\"node\\":\\"gateway\\"}")
}

/// @bloodworker.route GET /ping summary="2-hop RPC via relay to leaf" tier="read_only" cost=1
/// @bloodworker.needs service.relay
/// @bloodworker.returns status=200 extra="allow" schema="ok:bool status:int"
pub fn handle_ping(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        return bw_await(bw_rpc_query("RELAY_SVC", "/relay", "{}"))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    bw_json(200u16, res)
}

/// @bloodworker.route GET /ping-tight summary="2-hop RPC blocked at hop 2 by max_hops=1" tier="read_only" cost=1
/// @bloodworker.needs service.relay
/// @bloodworker.returns status=200 extra="allow" schema="ok:bool status:int"
pub fn handle_ping_tight(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        return bw_await(bw_rpc_query("RELAY_SVC", "/relay-tight", "{}"))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    bw_json(200u16, res)
}

/// @bloodworker.route GET /ping-fail summary="2-hop RPC propagating leaf 503 failure" tier="read_only" cost=1
/// @bloodworker.needs service.relay
/// @bloodworker.returns status=200 extra="allow" schema="ok:bool status:int"
pub fn handle_ping_fail(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        return bw_await(bw_rpc_query("RELAY_SVC", "/relay-fail", "{}"))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    bw_json(200u16, res)
}

/// @bloodworker.route POST /write summary="2-hop mutating RPC to leaf" tier="mutating" cost=1
/// @bloodworker.needs service.relay
/// @bloodworker.ungrounded_ok reason="stateless gateway forwarding mutating RPC in test fixture"
/// @bloodworker.returns status=200 extra="allow" schema="ok:bool status:int"
pub fn handle_write(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        return bw_await(bw_rpc_mutate("RELAY_SVC", "/relay-write", "{}"))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    bw_json(200u16, res)
}

/// @bloodworker.route DELETE /items/{item_id} summary="2-hop DELETE RPC preserving HTTP method" tier="mutating" cost=1
/// @bloodworker.needs service.relay
/// @bloodworker.extract path:item_id
/// @bloodworker.ungrounded_ok reason="stateless gateway forwarding DELETE RPC in test fixture"
/// @bloodworker.returns status=200 extra="allow" schema="ok:bool status:int"
pub fn handle_delete_item(ctx: BwCtx) -> BwResp {
    let item_id = ctx.path_param("item_id") ?? ""
    if ctx.step == 0u8 {
        return bw_await(bw_rpc_mutate("RELAY_SVC", "/relay-items/\${item_id}", "{}"))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    bw_json(200u16, res)
}
`;

      fs.mkdirSync(path.join(tmpDir, "services", "leaf"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "services", "relay"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "services", "gateway"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, "fabric.blood"), fabricBlood);
      fs.writeFileSync(path.join(tmpDir, "services", "leaf", "service.blood"), leafBlood);
      fs.writeFileSync(path.join(tmpDir, "services", "relay", "service.blood"), relayBlood);
      fs.writeFileSync(path.join(tmpDir, "services", "gateway", "service.blood"), gatewayBlood);

      const wired = buildAndWireFabricGraph(tmpDir, { fast: true, quiet: true });
      assert.equal(wired.ok, true);
      assert.deepEqual(wired.deployOrder, ["leaf", "relay", "gateway"]);
      assert.equal(wired.serviceBindingsMap.gateway.length, 1);
      assert.equal(wired.serviceEdgesMap.gateway.length, 5);
      assert.equal(wired.serviceEdgesMap.relay.length, 4);

      const bundles = {};
      for (const svc of wired.services) {
        bundles[svc.service] = bundleWorkerDir(svc.outDir, ".mesh-bundle");
      }

      mesh = await bootMesh({
        services: [
          { name: "leaf", bundle: bundles.leaf },
          { name: "relay", bundle: bundles.relay },
          { name: "gateway", bundle: bundles.gateway },
        ],
        devMode: true,
      });

      // 4a. Normal 2-hop RPC: ONE root trace_id & operation_id across gateway -> relay -> leaf; hop 1 -> hop 2; parent_span_id chained!
      const resp1 = await mesh.fetchService("gateway", "/ping", {
        headers: { Authorization: "Bearer bw_dev_ro_key" },
      });
      assert.equal(resp1.status, 200);
      const outer1 = await resp1.json();
      const inner1 = outer1.data;

      assert.equal(outer1.ok, true);
      assert.equal(inner1.ok, true);
      assert.equal(inner1.data.value, 42);
      assert.equal(outer1.meta.trace_id, inner1.meta.trace_id, "trace_id must be identical across hops");
      assert.equal(outer1.meta.operation_id, inner1.meta.operation_id, "operation_id must be identical across hops");
      assert.equal(outer1.meta.hop_count, 1);
      assert.equal(inner1.meta.hop_count, 2);
      assert.equal(outer1.meta.parent_span_id, null);
      assert.equal(inner1.meta.parent_span_id, outer1.meta.span_id);
      assert.notEqual(outer1.meta.span_id, inner1.meta.span_id);
      assert.equal(outer1.meta.mode, "execute");
      assert.equal(inner1.meta.mode, "execute");
      assert.equal(outer1.meta.method, "GET");
      assert.equal(inner1.meta.method, "GET");

      // Independent second request gets distinct trace_id & operation_id
      const resp2 = await mesh.fetchService("gateway", "/ping", {
        headers: { Authorization: "Bearer bw_dev_ro_key" },
      });
      assert.equal(resp2.status, 200);
      const outer2 = await resp2.json();
      assert.notEqual(outer2.meta.trace_id, outer1.meta.trace_id);
      assert.notEqual(outer2.meta.operation_id, outer1.meta.operation_id);

      // 4b. Preview (?dry_run=true) and Simulate (?simulate=true) mode propagation across all 3 Workers
      const previewResp = await mesh.fetchService("gateway", "/ping?dry_run=true", {
        headers: { Authorization: "Bearer bw_dev_ro_key" },
      });
      assert.equal(previewResp.status, 200);
      const previewJson = await previewResp.json();
      assert.equal(previewJson.meta.mode, "preview");
      assert.equal(previewJson.data.meta.mode, "preview");
      assert.equal(previewJson.data.data.seen_mode, "preview");

      const simResp = await mesh.fetchService("gateway", "/ping?simulate=true", {
        headers: { Authorization: "Bearer bw_dev_ro_key" },
      });
      assert.equal(simResp.status, 200);
      const simJson = await simResp.json();
      assert.equal(simJson.meta.mode, "simulate");
      assert.equal(simJson.data.meta.mode, "simulate");
      assert.equal(simJson.data.data.seen_mode, "simulate");

      // 4c. max_hops=1 on gateway -> relay-tight blocks relay -> leaf with 403 RPC_HOP_LIMIT_EXCEEDED (HOP-03 propagates!)
      const tightResp = await mesh.fetchService("gateway", "/ping-tight", {
        headers: { Authorization: "Bearer bw_dev_ro_key" },
      });
      assert.equal(tightResp.status, 403);
      const tightJson = await tightResp.json();
      assert.equal(tightJson.code, "RPC_HOP_LIMIT_EXCEEDED");
      assert.equal(tightJson.stage, "rpc_call");
      assert.equal(tightJson.outcome, "failed");

      // 4d. HOP-03: Leaf 503 failure propagates through relay back to gateway as HTTP 503 (never 200!)
      const failResp = await mesh.fetchService("gateway", "/ping-fail", {
        headers: { Authorization: "Bearer bw_dev_ro_key" },
      });
      assert.equal(failResp.status, 503);
      const failJson = await failResp.json();
      assert.equal(failJson.code, "LEAF_DOWN");
      assert.equal(failJson.stage, "rpc_call");
      assert.equal(failJson.retryable, true);
      assert.equal(failJson.outcome, "failed");

      // 4e. FAB-05: preview (?dry_run=true) and simulate (?simulate=true) perform ZERO durable writes across 3 Workers
      const dryWriteResp = await mesh.fetchService("gateway", "/write?dry_run=true", {
        method: "POST",
        headers: { Authorization: "Bearer bw_dev_std_key", "Content-Type": "application/json" },
        body: "{}",
      });
      assert.ok(dryWriteResp.status < 500, `Expected clean dry_run response, got ${dryWriteResp.status}`);

      const simWriteResp = await mesh.fetchService("gateway", "/write?simulate=true", {
        method: "POST",
        headers: { Authorization: "Bearer bw_dev_std_key", "Content-Type": "application/json" },
        body: "{}",
      });
      assert.ok(simWriteResp.status < 500, `Expected clean simulate response, got ${simWriteResp.status}`);

      const rowsBefore = await (
        await mesh.fetchService("leaf", "/leaf-rows", {
          headers: { Authorization: "Bearer bw_dev_ro_key" },
        })
      ).json();
      const beforeList = Array.isArray(rowsBefore) ? rowsBefore : rowsBefore.rows || [];
      assert.equal(beforeList.length, 0, `Expected 0 leaf_audit rows after preview+simulate, got ${JSON.stringify(rowsBefore)}`);

      // Live execute mode writes durably to leaf DO SQLite
      const liveWriteResp = await mesh.fetchService("gateway", "/write", {
        method: "POST",
        headers: { Authorization: "Bearer bw_dev_std_key", "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(liveWriteResp.status, 200);
      const rowsAfter = await (
        await mesh.fetchService("leaf", "/leaf-rows", {
          headers: { Authorization: "Bearer bw_dev_ro_key" },
        })
      ).json();
      const afterList = Array.isArray(rowsAfter) ? rowsAfter : rowsAfter.rows || [];
      assert.equal(afterList.length, 1);

      // 4f. Multi-op shared binding DELETE method propagates accurately across all 3 Workers (never guessed as POST!)
      const delResp = await mesh.fetchService("gateway", "/items/item-77", {
        method: "DELETE",
        headers: { Authorization: "Bearer bw_dev_std_key" },
      });
      assert.equal(delResp.status, 200);
      const delJson = await delResp.json();
      assert.equal(delJson.meta.method, "DELETE");
      assert.equal(delJson.data.meta.method, "DELETE");
      assert.equal(delJson.data.data.deleted, "item-77");
      assert.equal(delJson.data.data.method, "DELETE");
    } finally {
      if (mesh) await mesh.close({ cleanup: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
