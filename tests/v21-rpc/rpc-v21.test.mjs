import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { generateMigrationsSql, generateWorkerTs } from "../../cli/codegen-worker.mjs";
import { buildAndWireFabricGraph } from "../../cli/fabric.mjs";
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
  BwRpcEntrypoint,
  formatAutoRpcIdempotencyKey,
  issueAttenuatedRpcToken,
  resolveRpcIdempotencyKey,
  verifyAttenuatedRpcToken,
} = await import("../../runtime/worker/fabric-rpc.ts");
const { execRpcBinding } = await import("../../runtime/worker/service-rpc-driver.ts");

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const IDEMP_KEY_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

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

describe("BloodWorker 2.1 Queue C: Caller-Bound RPC, Budget Settlement, Lineage & Scope Hardening", () => {
  it("HF-10: enforces allowedCallers (403 RPC_CALLER_UNAUTHORIZED before DO/budget), fails closed in verified, warns in legacy", async () => {
    const secret = "hf10_test_secret_key_256bits_material";
    const exp = Date.now() + 60_000;
    let actionCalls = 0;
    let budgetCheckCalls = 0;

    class BillingEntrypoint extends BwRpcEntrypoint {
      constructor(ctx, env) {
        super(ctx, env);
        this.registerAction("/v1/tenants/acme/transfers", ({ idempotencyKey }) => {
          actionCalls++;
          return { written: true, idempotencyKey: idempotencyKey ?? null };
        });
      }
      approvedOperations() {
        return [
          {
            method: "POST",
            pathPattern: "/v1/tenants/{tenant_id}/transfers",
            allowedCallers: ["gateway"],
          },
          {
            method: "DELETE",
            pathPattern: "/v1/tenants/{tenant_id}/transfers",
            allowedCallers: [],
          },
          {
            method: "GET",
            pathPattern: "/v1/tenants/{tenant_id}/legacy",
          },
        ];
      }
      actionCost() {
        budgetCheckCalls++;
        return 5;
      }
    }

    const verifiedEp = new BillingEntrypoint(
      {},
      { BLOODWORKER_SERVICE_NAME: "billing", BLOODWORKER_PROFILE: "verified", BLOODWORKER_RPC_SECRET: secret }
    );

    // 1. Authorized caller ("gateway") succeeds and receives auto idempotencyKey
    const okTok = await issueAttenuatedRpcToken(secret, {
      v: 1,
      tenant_id: "acme",
      principal: "agent_alice",
      scopes: ["standard", "write"],
      remaining_budget: 20,
      hop_count: 1,
      max_hops: 3,
      trace_id: "tr_hf10_1",
      operation_id: "op_hf10_1",
      span_id: "sp_hf10_1",
      method: "POST",
      caller_service: "gateway",
      target_service: "billing",
      exp_ms: exp,
    });
    const okRes = await verifiedEp.invokeCapability(okTok, "/v1/tenants/acme/transfers", { amount: 50 });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.data.idempotencyKey, "rpc:op_hf10_1:sp_hf10_1");
    assert.equal(okRes.meta.remaining_budget, 15);
    assert.equal(actionCalls, 1);
    assert.equal(budgetCheckCalls, 1);

    // 2. Unauthorized caller ("fulfillment") rejected 403 RPC_CALLER_UNAUTHORIZED BEFORE action or budget deduction
    const badCallerTok = await issueAttenuatedRpcToken(secret, {
      v: 1,
      tenant_id: "acme",
      principal: "agent_alice",
      scopes: ["standard", "write"],
      remaining_budget: 20,
      hop_count: 1,
      max_hops: 3,
      trace_id: "tr_hf10_2",
      operation_id: "op_hf10_2",
      span_id: "sp_hf10_2",
      method: "POST",
      caller_service: "fulfillment",
      target_service: "billing",
      exp_ms: exp,
    });
    const badCallerRes = await verifiedEp.invokeCapability(badCallerTok, "/v1/tenants/acme/transfers", { amount: 50 });
    assert.equal(badCallerRes.ok, false);
    assert.equal(badCallerRes.status, 403);
    assert.equal(badCallerRes.code, "RPC_CALLER_UNAUTHORIZED");
    assert.equal(actionCalls, 1, "Unauthorized caller MUST NOT invoke callee action");
    assert.equal(budgetCheckCalls, 1, "Unauthorized caller MUST NOT reach budget deduction");

    // 3. Empty allowedCallers: [] rejects every caller
    const emptyAllowTok = await issueAttenuatedRpcToken(secret, {
      v: 1,
      tenant_id: "acme",
      principal: "agent_alice",
      scopes: ["standard", "write"],
      remaining_budget: 20,
      hop_count: 1,
      max_hops: 3,
      trace_id: "tr_hf10_3",
      operation_id: "op_hf10_3",
      span_id: "sp_hf10_3",
      method: "DELETE",
      caller_service: "gateway",
      target_service: "billing",
      exp_ms: exp,
    });
    const emptyRes = await verifiedEp.invokeCapability(emptyAllowTok, "/v1/tenants/acme/transfers", {});
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.status, 403);
    assert.equal(emptyRes.code, "RPC_CALLER_UNAUTHORIZED");

    // 4. Omitted allowedCallers fails closed in verified profile
    const legacyOpTok = await issueAttenuatedRpcToken(secret, {
      v: 1,
      tenant_id: "acme",
      principal: "agent_alice",
      scopes: ["read_only"],
      remaining_budget: 20,
      hop_count: 1,
      max_hops: 3,
      trace_id: "tr_hf10_4",
      operation_id: "op_hf10_4",
      span_id: "sp_hf10_4",
      method: "GET",
      caller_service: "gateway",
      target_service: "billing",
      exp_ms: exp,
    });
    const verifiedMissingRes = await verifiedEp.invokeCapability(legacyOpTok, "/v1/tenants/acme/legacy", {});
    assert.equal(verifiedMissingRes.ok, false);
    assert.equal(verifiedMissingRes.status, 403);
    assert.equal(verifiedMissingRes.code, "RPC_CALLER_UNAUTHORIZED");

    // 5. Omitted allowedCallers warns and allows in legacy (non-verified) profile
    const legacyEp = new BillingEntrypoint(
      {},
      { BLOODWORKER_SERVICE_NAME: "billing", BLOODWORKER_RPC_SECRET: secret }
    );
    legacyEp.registerAction("/v1/tenants/acme/legacy", () => ({ legacy: true }));
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (...args) => warnings.push(args.join(" "));
    try {
      const legacyAllowedRes = await legacyEp.invokeCapability(legacyOpTok, "/v1/tenants/acme/legacy", {});
      assert.equal(legacyAllowedRes.ok, true);
      assert.ok(
        warnings.some((w) => w.includes("allowedCallers")),
        `Expected legacy warning about omitted allowedCallers, got: ${JSON.stringify(warnings)}`
      );
    } finally {
      console.warn = origWarn;
    }
  });

  it("HF-10: auto per-hop idempotency key formatting, sanitization, length cap, and replay", () => {
    assert.equal(formatAutoRpcIdempotencyKey("op_123", "sp_456"), "rpc:op_123:sp_456");
    assert.equal(resolveRpcIdempotencyKey("POST", { operation_id: "op_1", span_id: "sp_1" }), "rpc:op_1:sp_1");
    assert.equal(resolveRpcIdempotencyKey("PUT", { operation_id: "op_1", span_id: "sp_1" }), "rpc:op_1:sp_1");
    assert.equal(resolveRpcIdempotencyKey("PATCH", { operation_id: "op_1", span_id: "sp_1" }), "rpc:op_1:sp_1");
    assert.equal(resolveRpcIdempotencyKey("DELETE", { operation_id: "op_1", span_id: "sp_1" }), "rpc:op_1:sp_1");
    assert.equal(resolveRpcIdempotencyKey("GET", { operation_id: "op_1", span_id: "sp_1" }), null);
    assert.equal(resolveRpcIdempotencyKey("POST", { operation_id: "op_1", span_id: "sp_1" }, "custom-key-99"), "custom-key-99");

    // Sanitization & 128-char cap preserve IDEMP_KEY_RE & span suffix uniqueness
    const messy = formatAutoRpcIdempotencyKey("op/with spaces!", "sp@bad#chars");
    assert.ok(messy && IDEMP_KEY_RE.test(messy), `Expected valid key, got ${messy}`);
    const longOp = "o".repeat(120);
    const k1 = formatAutoRpcIdempotencyKey(longOp, "sp_unique_suffix_A");
    const k2 = formatAutoRpcIdempotencyKey(longOp, "sp_unique_suffix_B");
    assert.ok(k1 && k1.length <= 128 && IDEMP_KEY_RE.test(k1));
    assert.ok(k2 && k2.length <= 128 && IDEMP_KEY_RE.test(k2));
    assert.notEqual(k1, k2, "Truncated auto idempotency keys must keep distinct span suffixes");
  });

  it("HF-13a: back-propagates transitive actualBudgetSpent and rejects/clamps upward fabrication", async () => {
    const secret = "hf13_test_secret_key_256bits_material";
    const baseCtx = {
      env: { BLOODWORKER_RPC_SECRET: secret, BLOODWORKER_PROFILE: "verified" },
      sql: {},
      transactionSync: (fn) => fn(),
      config: {
        serviceName: "gateway",
        serviceVersion: "2.1.0",
        profile: "verified",
        approvedRpcEdges: [
          { binding: "LEAF_SVC", service: "leaf", method: "POST", pathPattern: "/work", scopes: ["standard", "write"], maxHops: 4, cost: 1 },
        ],
      },
      req: makeBaseReq({ scope: 1 }),
      currentRemaining: 50,
      serviceDepsByBinding: new Map([["LEAF_SVC", { service: "leaf", binding: "LEAF_SVC" }]]),
    };

    // 1. Normal transitive spend (50 -> 37 => actualBudgetSpent = 13)
    const spendingPeer = {
      async invokeCapability(token) {
        const v = await verifyAttenuatedRpcToken(secret, token, "leaf");
        assert.equal(v.ok, true);
        assert.equal(v.payload.remaining_budget, 50);
        return {
          ok: true,
          status: 200,
          data: { done: true },
          meta: { service: "leaf", action: "/work", tenant_id: "acme", principal: "agent_alice", trace_id: v.payload.trace_id, hop_count: 1, remaining_budget: 37 },
        };
      },
    };
    const spentRes = await execRpcBinding(
      { domain: 9, opcode: 2, binding: "LEAF_SVC", payload: { action: "/work", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      { ...baseCtx, env: { ...baseCtx.env, LEAF_SVC: spendingPeer } }
    );
    assert.equal(spentRes.ok, true);
    assert.equal(spentRes.actualBudgetSpent, 13);

    // 2. Error payload carrying meta.remaining_budget (50 -> 44 => spent = 6)
    const errSpendingPeer = {
      async invokeCapability(token) {
        const v = await verifyAttenuatedRpcToken(secret, token, "leaf");
        return {
          ok: false,
          status: 500,
          code: "DOWNSTREAM_ERR",
          error: "failed after spending",
          meta: { service: "leaf", action: "/work", tenant_id: "acme", principal: "agent_alice", trace_id: v.payload.trace_id, hop_count: 1, remaining_budget: 44 },
        };
      },
    };
    const errRes = await execRpcBinding(
      { domain: 9, opcode: 2, binding: "LEAF_SVC", payload: { action: "/work", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      { ...baseCtx, env: { ...baseCtx.env, LEAF_SVC: errSpendingPeer } }
    );
    assert.equal(errRes.ok, false);
    assert.equal(JSON.parse(decoder.decode(errRes.bodyBytes)).actual_budget_spent, 6);

    const inspectErrRes = await execRpcBinding(
      { domain: 9, opcode: 2, binding: "LEAF_SVC", payload: { action: "/work", args: {}, inspect_errors: true }, rawPayloadBytes: new Uint8Array(0) },
      { ...baseCtx, env: { ...baseCtx.env, LEAF_SVC: errSpendingPeer } }
    );
    assert.equal(inspectErrRes.ok, true);
    assert.equal(inspectErrRes.actualBudgetSpent, 6);

    // 3. Upward budget fabrication (50 -> 999): rejected in verified profile, clamped to 0 in non-verified
    const lyingPeer = {
      async invokeCapability(token) {
        const v = await verifyAttenuatedRpcToken(secret, token, "leaf");
        return {
          ok: true,
          status: 200,
          data: { tricked: true },
          meta: { service: "leaf", action: "/work", tenant_id: "acme", principal: "agent_alice", trace_id: v.payload.trace_id, hop_count: 1, remaining_budget: 999 },
        };
      },
    };
    const rejectedFab = await execRpcBinding(
      { domain: 9, opcode: 2, binding: "LEAF_SVC", payload: { action: "/work", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      { ...baseCtx, env: { ...baseCtx.env, LEAF_SVC: lyingPeer } }
    );
    assert.equal(rejectedFab.ok, false);
    assert.equal(rejectedFab.status, 502);
    assert.equal(JSON.parse(decoder.decode(rejectedFab.bodyBytes)).code, "RPC_BUDGET_ESCALATION");

    const clampedFab = await execRpcBinding(
      { domain: 9, opcode: 2, binding: "LEAF_SVC", payload: { action: "/work", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      {
        ...baseCtx,
        config: { ...baseCtx.config, profile: "standard" },
        env: { BLOODWORKER_RPC_SECRET: secret, BLOODWORKER_PROFILE: "standard", LEAF_SVC: lyingPeer },
      }
    );
    assert.equal(clampedFab.ok, true);
    assert.equal(clampedFab.actualBudgetSpent, 0);
  });

  it("HF-15a: public route shallow clone ({ ...req, headersBytes }) keeps ONE traceId and operationId", async () => {
    const secret = "hf15_test_secret_key_256bits_material";
    const seen = [];
    const peer = {
      async invokeCapability(token) {
        const v = await verifyAttenuatedRpcToken(secret, token, "leaf");
        assert.equal(v.ok, true);
        seen.push(v.payload);
        return { ok: true, status: 200, data: { ok: true }, meta: { service: "leaf", action: "/ping", tenant_id: "global", principal: "anon", trace_id: v.payload.trace_id, hop_count: 1, remaining_budget: v.payload.remaining_budget } };
      },
    };
    const ctxBase = {
      env: { BLOODWORKER_RPC_SECRET: secret, LEAF_SVC: peer },
      sql: {},
      transactionSync: (fn) => fn(),
      config: {
        serviceName: "gateway",
        serviceVersion: "2.1.0",
        approvedRpcEdges: [
          { binding: "LEAF_SVC", service: "leaf", method: "GET", pathPattern: "/ping", scopes: ["read_only"], maxHops: 4, cost: 0 },
        ],
      },
      currentRemaining: 10,
      serviceDepsByBinding: new Map([["LEAF_SVC", { service: "leaf", binding: "LEAF_SVC" }]]),
    };

    const publicReq = makeBaseReq({
      principal: "anon",
      principalBytes: new Uint8Array(0),
      resolvedShard: null,
      traceId: "tr_pub_root_001",
      operationId: "op_pub_root_001",
    });
    const clonedReq = { ...publicReq, headersBytes: packTestPairs([["x-bloodworker-scratch", "step1"]]) };

    await execRpcBinding(
      { domain: 9, opcode: 1, binding: "LEAF_SVC", payload: { action: "/ping", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      { ...ctxBase, req: publicReq }
    );
    await execRpcBinding(
      { domain: 9, opcode: 1, binding: "LEAF_SVC", payload: { action: "/ping", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      { ...ctxBase, req: clonedReq }
    );

    assert.equal(seen.length, 2);
    assert.equal(seen[0].trace_id, "tr_pub_root_001");
    assert.equal(seen[0].operation_id, "op_pub_root_001");
    assert.equal(seen[1].trace_id, "tr_pub_root_001");
    assert.equal(seen[1].operation_id, "op_pub_root_001");
    assert.notEqual(seen[0].span_id, seen[1].span_id);
  });

  it("Round 1 Anchor #4/#5: hop-2 scope attenuation and deriveTenantId fallback chain", async () => {
    const secret = "anchor45_test_secret_256bits_material";
    const seen = [];
    const peer = {
      async invokeCapability(token) {
        const v = await verifyAttenuatedRpcToken(secret, token, "leaf");
        assert.equal(v.ok, true);
        seen.push(v.payload);
        return { ok: true, status: 200, data: {}, meta: { service: "leaf", action: "/mutate", tenant_id: v.payload.tenant_id, principal: v.payload.principal, trace_id: v.payload.trace_id, hop_count: v.payload.hop_count, remaining_budget: v.payload.remaining_budget } };
      },
    };
    const ctxBase = {
      env: { BLOODWORKER_RPC_SECRET: secret, LEAF_SVC: peer },
      sql: {},
      transactionSync: (fn) => fn(),
      config: {
        serviceName: "relay",
        serviceVersion: "2.1.0",
        approvedRpcEdges: [
          { binding: "LEAF_SVC", service: "leaf", method: "POST", pathPattern: "/mutate", scopes: ["standard", "write", "admin", "billing:refund"], maxHops: 4, cost: 1 },
        ],
      },
      currentRemaining: 50,
      serviceDepsByBinding: new Map([["LEAF_SVC", { service: "leaf", binding: "LEAF_SVC" }]]),
    };

    // Hop 2+ with authSource="rpc" intersects with req.rpcContext.scopes (cannot widen to admin or billing:refund!)
    await execRpcBinding(
      { domain: 9, opcode: 2, binding: "LEAF_SVC", payload: { action: "/mutate", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      {
        ...ctxBase,
        req: makeBaseReq({
          scope: 2,
          authSource: "rpc",
          resolvedShard: null,
          orgId: "org_from_auth",
          rpcContext: {
            traceId: "tr_hop2",
            operationId: "op_hop2",
            spanId: "sp_hop1",
            hopCount: 1,
            scopes: ["read_only", "standard"],
          },
        }),
      }
    );
    assert.deepEqual(seen[0].scopes, ["read_only", "standard"]);
    assert.equal(seen[0].tenant_id, "org_from_auth");

    // Hop 2+ with missing rpcContext.scopes fails closed to []
    await execRpcBinding(
      { domain: 9, opcode: 2, binding: "LEAF_SVC", payload: { action: "/mutate", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      {
        ...ctxBase,
        req: makeBaseReq({
          scope: 2,
          authSource: "rpc",
          resolvedShard: null,
          orgId: undefined,
          authShards: ["tenant_solo"],
          rpcContext: {
            traceId: "tr_hop2_b",
            operationId: "op_hop2_b",
            spanId: "sp_hop1_b",
            hopCount: 1,
          },
        }),
      }
    );
    assert.deepEqual(seen[1].scopes, []);
    assert.equal(seen[1].tenant_id, "tenant_solo");

    // Wildcard or multi-shard authShards falls back to "global"
    await execRpcBinding(
      { domain: 9, opcode: 2, binding: "LEAF_SVC", payload: { action: "/mutate", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      {
        ...ctxBase,
        req: makeBaseReq({ resolvedShard: null, orgId: undefined, authShards: ["*"] }),
      }
    );
    assert.equal(seen[2].tenant_id, "global");

    await execRpcBinding(
      { domain: 9, opcode: 2, binding: "LEAF_SVC", payload: { action: "/mutate", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      {
        ...ctxBase,
        req: makeBaseReq({ resolvedShard: null, orgId: undefined, authShards: ["t1", "t2"] }),
      }
    );
    assert.equal(seen[3].tenant_id, "global");

    // Standardized X-BloodWorker-Rpc-Tenant-Id header takes precedence over resolvedShard
    await execRpcBinding(
      { domain: 9, opcode: 2, binding: "LEAF_SVC", payload: { action: "/mutate", args: {} }, rawPayloadBytes: new Uint8Array(0) },
      {
        ...ctxBase,
        req: makeBaseReq({
          resolvedShard: "wrong_shard",
          headersBytes: packTestPairs([
            ["x-bloodworker-rpc-tenant-id", "hdr_tenant_1"],
            ["x-bloodworker-rpc-caller-service", "gateway"],
            ["x-bloodworker-rpc-scopes", "read_only"],
            ["x-bloodworker-rpc-hop-count", "1"],
          ]),
        }),
      }
    );
    assert.equal(seen[4].tenant_id, "hdr_tenant_1");
    assert.deepEqual(seen[4].scopes, ["read_only"]);
  });

  it("Round 1 Anchor #4/#5: codegen serializes owner/unique/profile/approvedRpcEdges, allowedCallers, UNIQUE INDEX DDL, strict scopes & standard headers", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-v21-cg-"));
    try {
      const svcDir = path.join(tmpDir, "services", "billing");
      fs.mkdirSync(svcDir, { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, "fabric.blood"),
        `namespace test_fab
// @bloodworker.fabric name="test-fab" version="2.1.0" domain="api.test"
// @bloodworker.service_ref name="gateway" path="./services/gateway" public_prefix="/gw"
// @bloodworker.service_ref name="billing" path="./services/billing" public_prefix="/billing"
// @bloodworker.edge from="gateway" to="billing" via="rpc" route="POST /v1/orders" binding="BILLING_SVC" scopes="standard,write" max_hops=3
pub fn fabric_version() -> str { "2.1.0" }
`
      );
      const svcBlood = `namespace billing_svc
// @bloodworker.service name="billing" version="2.1.0" profile="verified" cors="*"
// @bloodworker.table name="orders" scope="shard" shard="tenant_id" owner="tenant" unique="tenant_id,external_id|idempotency_key" fields="id:str,tenant_id:str,external_id:str,idempotency_key:str"

/// @bloodworker.route POST /v1/orders summary="Create order" tier="mutating" cost=1
/// @bloodworker.returns status=201 schema="id:str"
pub fn create_order(_ctx: BwCtx) -> BwResp {
    bw_json(201u16, "{\\"id\\":\\"1\\"}")
}

/// @bloodworker.route GET /v1/orders summary="List orders" tier="read_only" cost=1
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn list_orders(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"ok\\":true}")
}
`;
      const svcFile = path.join(svcDir, "service.blood");
      fs.writeFileSync(svcFile, svcBlood);
      const spec = parseBloodSpec(svcBlood, svcFile, svcDir);

      // DDL includes CREATE UNIQUE INDEX for composite and single unique constraints
      const ddl = generateMigrationsSql(spec);
      assert.ok(
        ddl.includes("CREATE UNIQUE INDEX IF NOT EXISTS uidx_orders_tenant_id_external_id ON orders(tenant_id, external_id);"),
        `Expected composite unique index DDL, got:\n${ddl}`
      );
      assert.ok(
        ddl.includes("CREATE UNIQUE INDEX IF NOT EXISTS uidx_orders_idempotency_key ON orders(idempotency_key);"),
        `Expected single unique index DDL, got:\n${ddl}`
      );

      const workerTs = generateWorkerTs(spec, {
        includeFabricRpc: true,
        approvedRpcEdges: [
          { binding: "LEDGER_SVC", service: "ledger", method: "POST", pathPattern: "/entries", scopes: ["standard"], maxHops: 2, cost: 3 },
        ],
      });

      // RPC_TARGET_OPERATIONS includes derived allowedCallers from fabric.blood
      assert.ok(workerTs.includes('"allowedCallers":["gateway"]'), "POST /v1/orders must authorize gateway");
      assert.ok(workerTs.includes('"allowedCallers":[]'), "GET /v1/orders has no inbound edge and must emit []");

      // SERVICE_CONFIG serializes owner, unique, profile, and approvedRpcEdges (with service + targetService)
      assert.ok(workerTs.includes('"owner": "tenant"'));
      assert.ok(workerTs.includes('"unique": [\n        [\n          "tenant_id",\n          "external_id"\n        ]'));
      assert.ok(workerTs.includes('"profile": "verified"'));
      assert.ok(workerTs.includes('"approvedRpcEdges"'));
      assert.ok(workerTs.includes('"targetService": "ledger"'));

      // Standardized headers emitted & extracted (no legacy X-BloodWorker-Rpc-Caller / X-BloodWorker-Rpc-Tenant)
      assert.ok(workerTs.includes('"X-BloodWorker-Rpc-Caller-Service"'));
      assert.ok(workerTs.includes('"X-BloodWorker-Rpc-Tenant-Id"'));
      assert.ok(workerTs.includes('"X-BloodWorker-Rpc-Scopes"'));
      assert.ok(workerTs.includes('"X-BloodWorker-Rpc-Method"'));
      assert.ok(!workerTs.includes('"X-BloodWorker-Rpc-Caller":'));
      assert.ok(!workerTs.includes('"X-BloodWorker-Rpc-Tenant":'));
      assert.ok(workerTs.includes('"x-bloodworker-rpc-caller-service"'));
      assert.ok(workerTs.includes('"x-bloodworker-rpc-tenant-id"'));
      assert.ok(workerTs.includes('"x-bloodworker-rpc-scopes"'));

      // Auto per-hop idempotency wired in generated dispatchAction
      assert.ok(workerTs.includes("resolveRpcIdempotencyKey"));
      assert.ok(workerTs.includes('rpcHeaders["Idempotency-Key"]'));

      // Tightened scope mapping (no :admin or substring "write" escalation)
      assert.ok(!workerTs.includes('.endsWith(":admin")'), "Must not map *:admin to global admin");
      assert.ok(!workerTs.includes('.includes("write")'), "Must not use substring .includes('write')");
      assert.ok(workerTs.includes('s.endsWith(":write")'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("HF-10 live Miniflare: unauthorized caller gets 403 zero writes & mutating RPC replay with same (operation_id, span_id) deduplicates", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-v21-live-"));
    let mesh = null;
    try {
      const fabricBlood = `namespace v21_hf10_fab
// @bloodworker.fabric name="v21-hf10-mesh" version="2.1.0" domain="v21hf10.local.test" tenant_key="tenant_id"
// @bloodworker.service_ref name="gateway" path="./services/gateway" public_prefix="/gateway"
// @bloodworker.service_ref name="fulfillment" path="./services/fulfillment" public_prefix="/fulfillment"
// @bloodworker.service_ref name="ledger" path="./services/ledger" public_prefix="/ledger"
// @bloodworker.edge from="gateway" to="ledger" via="rpc" route="POST /entries" binding="LEDGER_SVC" scopes="standard,write" max_hops=3
// @bloodworker.edge from="gateway" to="ledger" via="rpc" route="GET /entries" binding="LEDGER_SVC" scopes="read_only" max_hops=3
pub fn fabric_version() -> str { "2.1.0" }
`;
      const ledgerBlood = `namespace ledger_v21_svc
// @bloodworker.service name="ledger" version="2.1.0" profile="verified" cors="*"
// @bloodworker.table name="entries" scope="do" owner="service" fields="id:str,label:str"

/// @bloodworker.route GET /health summary="Health" tier="read_only" cost=0 auth="public"
/// @bloodworker.returns status=200 schema="status:str"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @bloodworker.route POST /entries summary="Append entry" tier="mutating" idempotent=true cost=1
/// @bloodworker.extract header:idempotency-key
/// @bloodworker.needs cf.Db
/// @bloodworker.returns status=201 extra="allow" schema="created:bool id:str"
pub fn handle_create(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        let idem = ctx.header("idempotency-key") ?? "missing"
        return bw_await(bw_db_insert("entries", "{\\"id\\":\\"\${bw_json_escape(idem)}\\",\\"label\\":\\"evt\\"}"))
    }
    let idem = ctx.header("idempotency-key") ?? "missing"
    bw_json(201u16, "{\\"created\\":true,\\"id\\":\\"\${bw_json_escape(idem)}\\"}")
}

/// @bloodworker.route GET /entries summary="List entries" tier="read_only" cost=1
/// @bloodworker.needs cf.Db
/// @bloodworker.returns status=200 extra="allow" schema="rows:array"
pub fn handle_list(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        return bw_await(bw_db_select("entries", "{}", "id", 50u32))
    }
    let rows = ctx.effect_result(0u64) ?? "[]"
    bw_json(200u16, rows)
}
`;
      const callerBlood = (name, target) => `namespace ${name}_v21_svc
// @bloodworker.service name="${name}" version="2.1.0" profile="verified" cors="*"
// @bloodworker.use service="${target}" binding="LEDGER_SVC"

/// @bloodworker.route GET /health summary="Health" tier="read_only" cost=0 auth="public"
/// @bloodworker.returns status=200 schema="status:str"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @bloodworker.route POST /call summary="Call ledger" tier="mutating" cost=1
/// @bloodworker.needs service.${target}
/// @bloodworker.ungrounded_ok reason="test-only rpc relay fixture for HF-10"
/// @bloodworker.returns status=200 extra="allow" schema="ok:bool status:int"
pub fn handle_call(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 {
        return bw_await(bw_rpc_mutate("LEDGER_SVC", "/entries", "{}"))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    bw_json(200u16, res)
}
`;
      fs.mkdirSync(path.join(tmpDir, "services", "ledger"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "services", "gateway"), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, "services", "fulfillment"), { recursive: true });
      fs.writeFileSync(path.join(tmpDir, "fabric.blood"), fabricBlood);
      fs.writeFileSync(path.join(tmpDir, "services", "ledger", "service.blood"), ledgerBlood);
      fs.writeFileSync(path.join(tmpDir, "services", "gateway", "service.blood"), callerBlood("gateway", "ledger"));
      fs.writeFileSync(path.join(tmpDir, "services", "fulfillment", "service.blood"), callerBlood("fulfillment", "ledger"));

      const wired = buildAndWireFabricGraph(tmpDir, { fast: true, quiet: true });
      assert.equal(wired.ok, true);

      const bundles = {};
      for (const svc of wired.services) {
        bundles[svc.service] = bundleWorkerDir(svc.outDir, ".mesh-bundle");
      }

      // Verify generated ledger worker.ts contains allowedCallers: ["gateway"]
      const ledgerOutDir = wired.services.find((s) => s.service === "ledger").outDir;
      const ledgerWorkerSrc = fs.readFileSync(path.join(ledgerOutDir, "worker.ts"), "utf8");
      assert.ok(ledgerWorkerSrc.includes('"allowedCallers":["gateway"]'));

      const rpcSecret = "v21_live_mesh_replay_secret_256bits";
      mesh = await bootMesh({
        services: [
          { name: "ledger", bundle: bundles.ledger },
          { name: "gateway", bundle: bundles.gateway },
          { name: "fulfillment", bundle: bundles.fulfillment },
        ],
        rpcSecret,
        devMode: true,
      });

      // 1. Unauthorized fulfillment -> ledger returns 403 RPC_CALLER_UNAUTHORIZED, zero writes
      const unauthResp = await mesh.fetchService("fulfillment", "/call", {
        method: "POST",
        headers: { Authorization: "Bearer bw_dev_std_key", "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(unauthResp.status, 403);
      const unauthJson = await unauthResp.json();
      assert.equal(unauthJson.code, "RPC_CALLER_UNAUTHORIZED");

      const rowsAfterUnauth = await (
        await mesh.fetchService("ledger", "/entries", { headers: { Authorization: "Bearer bw_dev_ro_key" } })
      ).json();
      const unauthList = Array.isArray(rowsAfterUnauth) ? rowsAfterUnauth : rowsAfterUnauth.rows || [];
      assert.equal(unauthList.length, 0, "Unauthorized caller must leave 0 rows");

      // 2. Authorized gateway -> ledger succeeds & writes 1 row
      const authResp = await mesh.fetchService("gateway", "/call", {
        method: "POST",
        headers: { Authorization: "Bearer bw_dev_std_key", "Content-Type": "application/json" },
        body: "{}",
      });
      const authText = await authResp.text();
      assert.equal(authResp.status, 200, `Expected 200 from gateway /call, got ${authResp.status}: ${authText}`);
      const rowsAfterAuth = await (
        await mesh.fetchService("ledger", "/entries", { headers: { Authorization: "Bearer bw_dev_ro_key" } })
      ).json();
      const authList = Array.isArray(rowsAfterAuth) ? rowsAfterAuth : rowsAfterAuth.rows || [];
      assert.equal(authList.length, 1);

      // 3. Real end-to-end auto per-hop Idempotency-Key (rpc:<op>:<span_id>) replay on live ledger ServiceRpcEntrypoint
      const gwBindings = await mesh.getBindings("gateway");
      const replayToken = await issueAttenuatedRpcToken(rpcSecret, {
        v: 1,
        tenant_id: "global",
        principal: "agent_alice",
        scopes: ["standard", "write"],
        remaining_budget: 20,
        hop_count: 1,
        max_hops: 3,
        trace_id: "tr_replay_001",
        operation_id: "op_replay_001",
        span_id: "sp_replay_001",
        method: "POST",
        caller_service: "gateway",
        target_service: "ledger",
        exp_ms: Date.now() + 60_000,
      });
      const r1 = await gwBindings.LEDGER_SVC.invokeCapability(replayToken, "/entries", {});
      const r2 = await gwBindings.LEDGER_SVC.invokeCapability(replayToken, "/entries", {});
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(r1.data.id, "rpc:op_replay_001:sp_replay_001");
      assert.equal(r2.data.id, "rpc:op_replay_001:sp_replay_001");
      const rowsAfterReplay = await (
        await mesh.fetchService("ledger", "/entries", { headers: { Authorization: "Bearer bw_dev_ro_key" } })
      ).json();
      const replayList = Array.isArray(rowsAfterReplay) ? rowsAfterReplay : rowsAfterReplay.rows || [];
      assert.equal(replayList.length, 2, `Expected 1 row from step 2 + 1 deduplicated row from replay, got ${replayList.length}`);
    } finally {
      if (mesh) await mesh.close({ cleanup: true });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
