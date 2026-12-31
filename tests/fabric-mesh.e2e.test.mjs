import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildFabricWorkspace,
  computeTopologicalOrder,
  deployFabricWorkspace,
  FabricSpecError,
  getFabricDevPlan,
  parseFabricBlood,
  previewFabricWorkspace,
  printFabricWorkspace,
  verifyFabricContracts,
  verifyFabricWorkspace,
} from "../cli/fabric.mjs";
import { parseBloodSpec } from "../cli/parser.mjs";

// Provide a lightweight `cloudflare:workers` shim so Node can import and execute
// the real `runtime/worker/fabric-rpc.ts` module directly in E2E tests.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "virtual:cloudflare-workers", shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.(?:ts|mts|cts|js|mjs|cjs|json)$/.test(specifier) &&
      context.parentURL?.startsWith("file://")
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
            constructor(ctx, env) {
              this.ctx = ctx;
              this.env = env;
            }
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
} = await import("../runtime/worker/fabric-rpc.ts");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}: ${err.stack || err.message}`);
  }
}

function loadServiceSpecsFromWorkspace(workspaceDir, fabric) {
  const map = new Map();
  for (const svc of fabric.services) {
    const file = path.join(svc.absPath, "service.blood");
    const src = fs.readFileSync(file, "utf8");
    map.set(svc.name, parseBloodSpec(src, file, svc.absPath));
  }
  return map;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-fabric-mesh-"));
const workspaceDir = path.join(tmpRoot, "my-platform");

try {
  // -------------------------------------------------------------------------
  // 1. Scaffold valid 3-service workspace (auth, billing, realtime)
  // -------------------------------------------------------------------------
  let scaffoldRes;
  await test("1. printFabricWorkspace scaffolds valid 3-service workspace (auth, billing, realtime)", async () => {
    scaffoldRes = printFabricWorkspace(workspaceDir, {
      name: "my-platform",
      version: "0.6.0",
      domain: "api.myapp.com",
    });
    assert.equal(scaffoldRes.ok, true);
    assert.deepEqual(scaffoldRes.services, ["auth", "billing", "realtime"]);
    assert.equal(fs.existsSync(scaffoldRes.fabricFile), true);
    for (const svc of ["auth", "billing", "realtime"]) {
      assert.equal(fs.existsSync(path.join(workspaceDir, "services", svc, "service.blood")), true);
    }

    const parsed = parseFabricBlood(
      fs.readFileSync(scaffoldRes.fabricFile, "utf8"),
      scaffoldRes.fabricFile,
      workspaceDir
    );
    assert.equal(parsed.name, "my-platform");
    assert.equal(parsed.version, "0.6.0");
    assert.equal(parsed.domain, "api.myapp.com");
    assert.equal(parsed.tenantKey, "tenant_id");
    assert.equal(parsed.services.length, 3);
    assert.equal(parsed.edges.length, 2);
    assert.equal(parsed.events.length, 1);
    assert.equal(parsed.sagas.length, 1);

    const specsMap = loadServiceSpecsFromWorkspace(workspaceDir, parsed);
    const verifiedContracts = verifyFabricContracts(parsed, specsMap);
    assert.equal(verifiedContracts.ok, true);
    assert.deepEqual(verifiedContracts.deployOrder, ["realtime", "billing", "auth"]);
    assert.equal(verifiedContracts.serviceBindingsMap.auth.length, 1);
    assert.equal(verifiedContracts.serviceBindingsMap.auth[0].binding, "BILLING_SVC");
    assert.equal(verifiedContracts.serviceBindingsMap.auth[0].service, "billing");
    assert.equal(verifiedContracts.serviceBindingsMap.auth[0].entrypoint, "BwRpcEntrypoint");
  });

  // -------------------------------------------------------------------------
  // 2. Full Blood verification across all 3 services + topological order + <150 KB gzip WASM
  // -------------------------------------------------------------------------
  await test("2. verifyFabricWorkspace compiles & verifies all 3 services (<150 KB gzip WASM) callees-first", async () => {
    const res = verifyFabricWorkspace(workspaceDir, { quiet: true, strict: true });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(res.reportPath), true);

    // Callees (realtime, billing) MUST strictly precede callers (auth)
    const idxRealtime = res.deployOrder.indexOf("realtime");
    const idxBilling = res.deployOrder.indexOf("billing");
    const idxAuth = res.deployOrder.indexOf("auth");
    assert.ok(idxRealtime >= 0 && idxBilling >= 0 && idxAuth >= 0);
    assert.ok(idxRealtime < idxBilling, `Expected realtime before billing, got ${res.deployOrder.join(" -> ")}`);
    assert.ok(idxBilling < idxAuth, `Expected billing before auth, got ${res.deployOrder.join(" -> ")}`);
    assert.deepEqual(res.deployOrder, ["realtime", "billing", "auth"]);

    assert.equal(res.services.length, 3);
    for (const svc of res.services) {
      assert.equal(svc.report.ok, true, `${svc.service} failed verify`);
      assert.equal(svc.report.bloodCheck.ok, true);
      assert.equal(svc.report.bloodCheck.diagnostics, 0);
      assert.equal(svc.report.bloodLint.count, 0);
      assert.ok(svc.report.bloodTest.passed >= 1, `${svc.service} expected >=1 passed Blood test`);
      assert.equal(svc.report.bloodTest.failed, 0);
      assert.equal(
        svc.report.wasm.withinBudget,
        true,
        `${svc.service} gzip WASM (${svc.report.wasm.gzipBytes} B) exceeded 150 KB budget`
      );
      assert.ok(svc.report.wasm.gzipBytes < 150 * 1024);
    }

    // Confirm zero-hop Service Bindings were injected into auth's wrangler.jsonc
    const authWrangler = fs.readFileSync(
      path.join(workspaceDir, "services", "auth", ".bw", "auth", "wrangler.jsonc"),
      "utf8"
    );
    assert.ok(authWrangler.includes('"BILLING_SVC"'));
    assert.ok(authWrangler.includes('"BwRpcEntrypoint"'));
    assert.ok(!authWrangler.includes("http://"));

    // Also verify buildFabricWorkspace + getFabricDevPlan produce manifest & multi-config dev args
    const built = buildFabricWorkspace(workspaceDir, { quiet: true });
    assert.equal(built.ok, true);
    assert.equal(fs.existsSync(built.manifestPath), true);

    const devPlan = getFabricDevPlan(workspaceDir, { port: 9100, quiet: true });
    assert.equal(devPlan.ok, true);
    assert.equal(devPlan.command, "wrangler");
    assert.deepEqual(devPlan.deployOrder, ["realtime", "billing", "auth"]);
    assert.equal(devPlan.args.filter((a) => a === "-c").length, 3);
  });

  // -------------------------------------------------------------------------
  // 3. deployFabricWorkspace (--dry-run --env staging)
  // -------------------------------------------------------------------------
  await test("3. deployFabricWorkspace (--dry-run --env staging) deploys callees-first with isolated bindings", async () => {
    const plan = deployFabricWorkspace(workspaceDir, {
      env: "staging",
      dryRun: true,
      skipVerify: true, // Already verified in test 2
    });
    assert.equal(plan.ok, true);
    assert.equal(plan.dryRun, true);
    assert.equal(plan.env, "staging");
    assert.equal(plan.domain, "staging.api.myapp.com");
    assert.deepEqual(plan.deployOrder, ["realtime", "billing", "auth"]);
    assert.equal(plan.steps.length, 3);
    assert.deepEqual(
      plan.steps.map((s) => s.workerName),
      ["staging-realtime", "staging-billing", "staging-auth"]
    );

    const authStep = plan.steps.find((s) => s.service === "auth");
    assert.ok(authStep);
    assert.equal(authStep.publicRoute, "staging.api.myapp.com/auth/*");
    assert.equal(authStep.transport, "service_binding_rpc");
    assert.equal(authStep.serviceBindings.length, 1);
    assert.equal(authStep.serviceBindings[0].binding, "BILLING_SVC");
    assert.equal(authStep.serviceBindings[0].service, "staging-billing");
    assert.equal(authStep.serviceBindings[0].entrypoint, "BwRpcEntrypoint");
    assert.equal(authStep.serviceBindings[0].via, "rpc");
    assert.ok(authStep.command.includes("--dry-run"));
    assert.equal(fs.existsSync(plan.planPath), true);
  });

  // -------------------------------------------------------------------------
  // 4. previewFabricWorkspace (--branch feat-42 --dry-run)
  // -------------------------------------------------------------------------
  await test("4. previewFabricWorkspace (--branch feat-42 --dry-run) isolates preview bindings & teardown plan", async () => {
    const prev = previewFabricWorkspace(workspaceDir, {
      branch: "feat-42",
      dryRun: true,
    });
    assert.equal(prev.ok, true);
    assert.equal(prev.dryRun, true);
    assert.equal(prev.branch, "feat-42");
    assert.equal(prev.previewDomain, "feat-42.preview.api.myapp.com");
    assert.deepEqual(prev.deployOrder, ["realtime", "billing", "auth"]);
    assert.deepEqual(
      prev.workers.map((w) => w.workerName),
      ["feat-42-realtime", "feat-42-billing", "feat-42-auth"]
    );

    // Preview auth MUST bind to feat-42-billing, NEVER production 'billing'!
    const authBindings = prev.serviceBindingsMap.auth;
    assert.equal(authBindings.length, 1);
    assert.equal(authBindings[0].binding, "BILLING_SVC");
    assert.equal(authBindings[0].service, "feat-42-billing");
    assert.notEqual(authBindings[0].service, "billing");
    assert.equal(authBindings[0].isolatedFromProd, true);

    const authWorker = prev.workers.find((w) => w.service === "auth");
    assert.equal(authWorker.publicRoute, "feat-42.preview.api.myapp.com/auth/*");

    // Teardown order MUST be reverse topological (callers deleted before callees)
    assert.deepEqual(prev.teardownPlan.teardownOrder, ["auth", "billing", "realtime"]);
    assert.deepEqual(
      prev.teardownPlan.steps.map((s) => s.workerName),
      ["feat-42-auth", "feat-42-billing", "feat-42-realtime"]
    );
    assert.equal(prev.teardownPlan.dnsCleanup.hostname, "feat-42.preview.api.myapp.com");
    assert.equal(fs.existsSync(prev.planPath), true);

    // Teardown dry-run flag succeeds cleanly
    const td = previewFabricWorkspace(workspaceDir, {
      branch: "feat-42",
      dryRun: true,
      teardown: true,
    });
    assert.equal(td.ok, true);
    assert.equal(td.teardown, true);
  });

  // -------------------------------------------------------------------------
  // 5. Negative: cyclic RPC/Queue graph FAILS with FABRIC_CYCLE_DETECTED
  // -------------------------------------------------------------------------
  await test("5. Negative: cyclic RPC/Queue graph (auth -> billing -> auth) fails with FABRIC_CYCLE_DETECTED", async () => {
    const cyclicFabricBlood = `namespace cyclic_fabric
// @bloodworker.fabric name="cyclic-mesh" version="0.6.0" domain="api.cyclic.test"
// @bloodworker.service_ref name="auth" path="./services/auth"
// @bloodworker.service_ref name="billing" path="./services/billing"
// @bloodworker.edge from="auth" to="billing" via="rpc" route="POST /v1/tenants/{tenant_id}/transfers"
// @bloodworker.edge from="billing" to="auth" via="rpc" route="POST /v1/auth/verify"
`;
    const parsed = parseFabricBlood(cyclicFabricBlood, path.join(workspaceDir, "fabric.blood"), workspaceDir);
    assert.throws(
      () => computeTopologicalOrder(parsed),
      (err) => {
        assert.ok(err instanceof FabricSpecError);
        assert.equal(err.code, "FABRIC_CYCLE_DETECTED");
        assert.ok(err.message.includes("auth") && err.message.includes("billing"));
        return true;
      }
    );

    // Also test a 3-node mixed RPC + Queue event-storm cycle: auth -> billing --event--> realtime --rpc--> auth
    const eventCycleBlood = `namespace event_cycle_fabric
// @bloodworker.fabric name="storm-mesh" version="0.6.0" domain="api.storm.test"
// @bloodworker.service_ref name="auth" path="./services/auth"
// @bloodworker.service_ref name="billing" path="./services/billing"
// @bloodworker.service_ref name="realtime" path="./services/realtime"
// @bloodworker.edge from="auth" to="billing" via="rpc" route="POST /v1/tenants/{tenant_id}/transfers"
// @bloodworker.event name="invoice.paid" producer="billing" consumers="realtime" payload="tenant_id:str"
// @bloodworker.edge from="realtime" to="auth" via="queue" event="session.refresh"
`;
    const parsedStorm = parseFabricBlood(eventCycleBlood, path.join(workspaceDir, "fabric.blood"), workspaceDir);
    const specs = loadServiceSpecsFromWorkspace(workspaceDir, parsedStorm);
    assert.throws(
      () => verifyFabricContracts(parsedStorm, specs),
      (err) => err instanceof FabricSpecError && err.code === "FABRIC_CYCLE_DETECTED"
    );
  });

  // -------------------------------------------------------------------------
  // 6. Negative: cross-service contract drift FAILS with FABRIC_CONTRACT_DRIFT
  // -------------------------------------------------------------------------
  await test("6. Negative: cross-service contract drift (missing callee route & unknown dep) fails with FABRIC_CONTRACT_DRIFT", async () => {
    const driftFabricBlood = `namespace drift_fabric
// @bloodworker.fabric name="drift-mesh" version="0.6.0" domain="api.drift.test"
// @bloodworker.service_ref name="auth" path="./services/auth"
// @bloodworker.service_ref name="billing" path="./services/billing"
// @bloodworker.edge from="auth" to="billing" via="rpc" route="POST /v1/tenants/{tenant_id}/does-not-exist"
`;
    const parsed = parseFabricBlood(driftFabricBlood, path.join(workspaceDir, "fabric.blood"), workspaceDir);
    const specs = loadServiceSpecsFromWorkspace(workspaceDir, parsed);
    assert.throws(
      () => verifyFabricContracts(parsed, specs),
      (err) => {
        assert.ok(err instanceof FabricSpecError);
        assert.equal(err.code, "FABRIC_CONTRACT_DRIFT");
        assert.ok(err.message.includes("does-not-exist"));
        return true;
      }
    );

    // Also test unknown service dependency declared in service.blood (@bloodworker.use service="ghost")
    const baseFabric = parseFabricBlood(
      fs.readFileSync(scaffoldRes.fabricFile, "utf8"),
      scaffoldRes.fabricFile,
      workspaceDir
    );
    const specsWithUnknownDep = loadServiceSpecsFromWorkspace(workspaceDir, baseFabric);
    const authSpecClone = {
      ...specsWithUnknownDep.get("auth"),
      serviceDeps: [...specsWithUnknownDep.get("auth").serviceDeps, { service: "ghost", binding: "GHOST_SVC", lineNo: 99 }],
    };
    specsWithUnknownDep.set("auth", authSpecClone);
    assert.throws(
      () => verifyFabricContracts(baseFabric, specsWithUnknownDep),
      (err) => err instanceof FabricSpecError && err.code === "FABRIC_CONTRACT_DRIFT"
    );
  });

  // -------------------------------------------------------------------------
  // 7. Negative: cross-service binding isolation violation FAILS with FABRIC_BINDING_ISOLATION
  // -------------------------------------------------------------------------
  await test("7. Negative: cross-service binding isolation violation fails with FABRIC_BINDING_ISOLATION", async () => {
    const baseFabric = parseFabricBlood(
      fs.readFileSync(scaffoldRes.fabricFile, "utf8"),
      scaffoldRes.fabricFile,
      workspaceDir
    );

    // Case A: auth binds directly to billing's private D1 database BILLING_DB
    const specsA = loadServiceSpecsFromWorkspace(workspaceDir, baseFabric);
    specsA.set("auth", {
      ...specsA.get("auth"),
      bindings: [...specsA.get("auth").bindings, { kind: "d1", rawKind: "d1", name: "BILLING_DB", lineNo: 12 }],
    });
    assert.throws(
      () => verifyFabricContracts(baseFabric, specsA),
      (err) => err instanceof FabricSpecError && err.code === "FABRIC_BINDING_ISOLATION"
    );

    // Case B: two services declare the same private KV namespace SHARED_CACHE_KV
    const specsB = loadServiceSpecsFromWorkspace(workspaceDir, baseFabric);
    specsB.set("auth", {
      ...specsB.get("auth"),
      bindings: [...specsB.get("auth").bindings, { kind: "kv", rawKind: "kv", name: "SHARED_CACHE_KV", lineNo: 14 }],
    });
    specsB.set("realtime", {
      ...specsB.get("realtime"),
      bindings: [...specsB.get("realtime").bindings, { kind: "kv", rawKind: "kv", name: "SHARED_CACHE_KV", lineNo: 14 }],
    });
    assert.throws(
      () => verifyFabricContracts(baseFabric, specsB),
      (err) => err instanceof FabricSpecError && err.code === "FABRIC_BINDING_ISOLATION"
    );

    // Case C: internal edge using public HTTP/DNS is strictly forbidden
    const publicEdgeBlood = `namespace bad_http_fabric
// @bloodworker.fabric name="bad-http" version="0.6.0" domain="api.bad.test"
// @bloodworker.service_ref name="auth" path="./services/auth"
// @bloodworker.service_ref name="billing" path="./services/billing"
// @bloodworker.edge from="auth" to="billing" via="http" route="POST /v1/tenants/{tenant_id}/transfers"
`;
    assert.throws(
      () => parseFabricBlood(publicEdgeBlood, path.join(workspaceDir, "fabric.blood"), workspaceDir),
      (err) => err instanceof FabricSpecError && err.code === "FABRIC_PUBLIC_EDGE_FORBIDDEN"
    );
  });

  // -------------------------------------------------------------------------
  // 8. Negative: uncompensated saga step FAILS with FABRIC_SAGA_UNCOMPENSATED
  // -------------------------------------------------------------------------
  await test("8. Negative: uncompensated mutating saga step fails with FABRIC_SAGA_UNCOMPENSATED", async () => {
    const uncompensatedFabricBlood = `namespace saga_fail_fabric
// @bloodworker.fabric name="saga-fail" version="0.6.0" domain="api.saga.test"
// @bloodworker.service_ref name="auth" path="./services/auth"
// @bloodworker.service_ref name="billing" path="./services/billing"
// @bloodworker.service_ref name="realtime" path="./services/realtime"
// @bloodworker.edge from="auth" to="billing" via="rpc" route="POST /v1/tenants/{tenant_id}/transfers"
// @bloodworker.saga name="broken_checkout" steps="billing:charge,realtime:room_publish" compensate="billing:refund"
`;
    const parsed = parseFabricBlood(uncompensatedFabricBlood, path.join(workspaceDir, "fabric.blood"), workspaceDir);
    const specs = loadServiceSpecsFromWorkspace(workspaceDir, parsed);
    assert.throws(
      () => verifyFabricContracts(parsed, specs),
      (err) => {
        assert.ok(err instanceof FabricSpecError);
        assert.equal(err.code, "FABRIC_SAGA_UNCOMPENSATED");
        assert.ok(err.message.includes("realtime:room_publish"));
        return true;
      }
    );

    // Also verify a saga step targeting a service with reversible=true mutation passes even without explicit compensate
    const reversibleSagaBlood = `namespace saga_rev_fabric
// @bloodworker.fabric name="saga-rev" version="0.6.0" domain="api.saga.test"
// @bloodworker.service_ref name="billing" path="./services/billing"
// @bloodworker.saga name="auto_reversible" steps="billing:post_transfer"
`;
    const parsedRev = parseFabricBlood(reversibleSagaBlood, path.join(workspaceDir, "fabric.blood"), workspaceDir);
    const specsRev = loadServiceSpecsFromWorkspace(workspaceDir, parsedRev);
    const okRev = verifyFabricContracts(parsedRev, specsRev);
    assert.equal(okRev.ok, true);
  });

  // -------------------------------------------------------------------------
  // 9. Attenuated Web Crypto HMAC-SHA256 Capability Tokens & WorkerEntrypoint RPC
  // -------------------------------------------------------------------------
  await test("9. Attenuated Web Crypto capability tokens & BwRpcEntrypoint enforce zero escalation", async () => {
    const secret = "bw_test_mesh_hmac_secret_256bit_key_material";
    const now = 1_760_000_000_000;

    // 9a. Issue root capability token
    const rootToken = await issueAttenuatedRpcToken(secret, {
      v: 1,
      tenant_id: "tenant_acme",
      principal: "agent_alice",
      scopes: ["billing:read", "billing:transfer", "realtime:notify"],
      remaining_budget: 100,
      hop_count: 0,
      max_hops: 2,
      trace_id: "trc_9f8e7d6c5b4a",
      caller_service: "gateway",
      target_service: "auth",
      exp_ms: now + 60_000,
    });
    assert.ok(rootToken.startsWith("drpc1."));
    assert.equal(rootToken.split(".").length, 3);

    const verifiedRoot = await verifyAttenuatedRpcToken(secret, rootToken, "auth", now);
    assert.equal(verifiedRoot.ok, true);
    assert.equal(verifiedRoot.payload.tenant_id, "tenant_acme");
    assert.equal(verifiedRoot.payload.hop_count, 0);

    // 9b. Attenuate hop 0 -> hop 1 (narrow scopes, reduce budget, cap TTL, preserve tenant/principal/trace)
    const hop1Token = await attenuateRpcToken(secret, rootToken, {
      targetService: "billing",
      narrowedScopes: ["billing:transfer", "realtime:notify"],
      maxBudget: 40,
      ttlMs: 30_000,
      nowMs: now,
    });
    const verifiedHop1 = await verifyAttenuatedRpcToken(secret, hop1Token, "billing", now);
    assert.equal(verifiedHop1.ok, true);
    assert.equal(verifiedHop1.payload.tenant_id, "tenant_acme");
    assert.equal(verifiedHop1.payload.principal, "agent_alice");
    assert.equal(verifiedHop1.payload.trace_id, "trc_9f8e7d6c5b4a");
    assert.equal(verifiedHop1.payload.caller_service, "auth");
    assert.equal(verifiedHop1.payload.target_service, "billing");
    assert.deepEqual(verifiedHop1.payload.scopes, ["billing:transfer", "realtime:notify"]);
    assert.equal(verifiedHop1.payload.remaining_budget, 40);
    assert.equal(verifiedHop1.payload.hop_count, 1);
    assert.equal(verifiedHop1.payload.max_hops, 2);
    assert.equal(verifiedHop1.payload.exp_ms, now + 30_000);

    // 9c. Reject scope escalation (requesting scope not in parent)
    await assert.rejects(
      () =>
        attenuateRpcToken(secret, hop1Token, {
          targetService: "realtime",
          narrowedScopes: ["realtime:notify", "billing:admin"],
          maxBudget: 10,
          nowMs: now,
        }),
      /RPC_SCOPE_ESCALATION/
    );

    // 9d. Reject budget escalation (maxBudget > parent.remaining_budget)
    await assert.rejects(
      () =>
        attenuateRpcToken(secret, hop1Token, {
          targetService: "realtime",
          narrowedScopes: ["realtime:notify"],
          maxBudget: 41,
          nowMs: now,
        }),
      /RPC_BUDGET_ESCALATION/
    );

    // 9e. Attenuate hop 1 -> hop 2 (at max_hops=2 succeeds), then hop 2 -> hop 3 MUST reject (hop overflow)
    const hop2Token = await attenuateRpcToken(secret, hop1Token, {
      targetService: "realtime",
      narrowedScopes: ["realtime:notify"],
      maxBudget: 10,
      ttlMs: 999_999, // Must be clamped to parent exp_ms!
      nowMs: now,
    });
    const verifiedHop2 = await verifyAttenuatedRpcToken(secret, hop2Token, "realtime", now);
    assert.equal(verifiedHop2.ok, true);
    assert.equal(verifiedHop2.payload.hop_count, 2);
    assert.equal(verifiedHop2.payload.exp_ms, now + 30_000); // Clamped to parent expiry!

    await assert.rejects(
      () =>
        attenuateRpcToken(secret, hop2Token, {
          targetService: "audit",
          narrowedScopes: ["realtime:notify"],
          maxBudget: 5,
          nowMs: now,
        }),
      /RPC_HOP_LIMIT_EXCEEDED/
    );

    // 9f. Reject tampered signature & tampered payload
    const [prefix, payloadB64, sigB64] = hop1Token.split(".");
    const flippedSig = (sigB64[0] === "A" ? "B" : "A") + sigB64.slice(1);
    const badSigRes = await verifyAttenuatedRpcToken(secret, `${prefix}.${payloadB64}.${flippedSig}`, "billing", now);
    assert.equal(badSigRes.ok, false);
    assert.equal(badSigRes.code, "RPC_TOKEN_INVALID_SIGNATURE");

    const tamperedPayload = Buffer.from(
      JSON.stringify({ ...verifiedHop1.payload, remaining_budget: 999999 }),
      "utf8"
    ).toString("base64url");
    const badPayloadRes = await verifyAttenuatedRpcToken(secret, `${prefix}.${tamperedPayload}.${sigB64}`, "billing", now);
    assert.equal(badPayloadRes.ok, false);
    assert.equal(badPayloadRes.code, "RPC_TOKEN_INVALID_SIGNATURE");

    // 9g. Reject wrong target service
    const wrongTargetRes = await verifyAttenuatedRpcToken(secret, hop1Token, "realtime", now);
    assert.equal(wrongTargetRes.ok, false);
    assert.equal(wrongTargetRes.code, "RPC_TARGET_MISMATCH");

    // 9h. Reject expired token
    const expiredRes = await verifyAttenuatedRpcToken(secret, hop1Token, "billing", now + 30_001);
    assert.equal(expiredRes.ok, false);
    assert.equal(expiredRes.code, "RPC_TOKEN_EXPIRED");

    // 9i. BwRpcEntrypoint.invokeCapability end-to-end dispatch & enforcement
    class BillingRpcEntrypoint extends BwRpcEntrypoint {
      constructor(ctx, env) {
        super(ctx, env);
        this.registerAction("transfer", ({ token, args }) => ({
          transferred: true,
          tenant: token.tenant_id,
          traceId: token.trace_id,
          amountCents: args.amount_cents,
        }));
        this.registerAction("/health", () => ({ healthy: true }));
      }
      requiredScopeForAction(action) {
        return action === "transfer" ? "billing:transfer" : null;
      }
      actionCost() {
        return 5;
      }
    }

    const liveExp = Date.now() + 60_000;
    const liveBillingToken = await issueAttenuatedRpcToken(secret, {
      v: 1,
      tenant_id: "tenant_acme",
      principal: "agent_alice",
      scopes: ["billing:transfer"],
      remaining_budget: 25,
      hop_count: 1,
      max_hops: 4,
      trace_id: "trc_live_001",
      caller_service: "auth",
      target_service: "billing",
      exp_ms: liveExp,
    });

    const entrypoint = new BillingRpcEntrypoint(
      {},
      { BLOODWORKER_SERVICE_NAME: "billing", BLOODWORKER_RPC_SECRET: secret }
    );

    const okCall = await entrypoint.invokeCapability(liveBillingToken, "transfer", { amount_cents: 2500 });
    assert.equal(okCall.ok, true);
    assert.equal(okCall.status, 200);
    assert.deepEqual(okCall.data, {
      transferred: true,
      tenant: "tenant_acme",
      traceId: "trc_live_001",
      amountCents: 2500,
    });
    assert.equal(okCall.meta.remaining_budget, 20);
    assert.equal(okCall.meta.hop_count, 1);

    // Wrong target entrypoint rejects with 403 RPC_TARGET_MISMATCH
    const realtimeEntrypoint = new BillingRpcEntrypoint(
      {},
      { BLOODWORKER_SERVICE_NAME: "realtime", BLOODWORKER_RPC_SECRET: secret }
    );
    const mismatchCall = await realtimeEntrypoint.invokeCapability(liveBillingToken, "transfer", { amount_cents: 100 });
    assert.equal(mismatchCall.ok, false);
    assert.equal(mismatchCall.status, 403);
    assert.equal(mismatchCall.code, "RPC_TARGET_MISMATCH");

    // Missing scope rejected with 403 RPC_SCOPE_DENIED
    const roBillingToken = await issueAttenuatedRpcToken(secret, {
      v: 1,
      tenant_id: "tenant_acme",
      principal: "agent_bob",
      scopes: ["billing:read"],
      remaining_budget: 25,
      hop_count: 1,
      max_hops: 4,
      trace_id: "trc_live_002",
      caller_service: "auth",
      target_service: "billing",
      exp_ms: liveExp,
    });
    const scopeDenied = await entrypoint.invokeCapability(roBillingToken, "transfer", { amount_cents: 100 });
    assert.equal(scopeDenied.ok, false);
    assert.equal(scopeDenied.status, 403);
    assert.equal(scopeDenied.code, "RPC_SCOPE_DENIED");

    // Leading-slash route actions (e.g. "/health") succeed while path traversal ("..", "//") fails closed with 400 RPC_INVALID_ACTION
    const slashHealth = await entrypoint.invokeCapability(liveBillingToken, "/health", {});
    assert.equal(slashHealth.ok, true);
    assert.equal(slashHealth.status, 200);
    assert.deepEqual(slashHealth.data, { healthy: true });

    const traversalDenied = await entrypoint.invokeCapability(liveBillingToken, "/v1/../secret", {});
    assert.equal(traversalDenied.ok, false);
    assert.equal(traversalDenied.status, 400);
    assert.equal(traversalDenied.code, "RPC_INVALID_ACTION");

    const doubleSlashDenied = await entrypoint.invokeCapability(liveBillingToken, "//evil", {});
    assert.equal(doubleSlashDenied.ok, false);
    assert.equal(doubleSlashDenied.status, 400);
    assert.equal(doubleSlashDenied.code, "RPC_INVALID_ACTION");
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nfabric-mesh E2E summary: passed=${passed} failed=${failed}`);
if (failed > 0) process.exit(1);
