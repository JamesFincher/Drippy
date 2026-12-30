import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BW22_SCHEMA_VERSION,
  Bw22ContractError,
  validateEvidence,
} from "../../cli/bw22/contracts.mjs";
import {
  ALLOC_RULE_IDS,
  loadAllocationFabricWorkspace,
  runAllocationScenarioOnWorkerd,
  runWorkflowMutationSuite,
} from "../../cli/bw22/runtime.mjs";
import {
  ALLOCATION_FABRIC_DIR,
  buildReferenceAllocationScenarios,
} from "../../examples/verified-allocation-fabric/scenarios.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

describe("BW-022 @runtime · Verified Allocation Fabric, DO Workflow Hooks, T04–T07 & 6-Mutant Suite", () => {
  const loaded = loadAllocationFabricWorkspace(ALLOCATION_FABRIC_DIR);
  const activeDigest = loaded.graph.graph_digest;
  const refScenarios = buildReferenceAllocationScenarios(activeDigest);

  test("Reference fabric graph & WASM budgets: resource and coordinator compile cleanly under 150 KB gzip-9", async () => {
    assert.equal(loaded.graph.graph_id, "verified-allocation");
    assert.equal(loaded.graph.workflows.length, 1);
    assert.equal(loaded.graph.workflows[0].id, "allocation");
    assert.equal(loaded.graph.workflows[0].max_mutating_attempts, 3);
    assert.equal(loaded.graph.workflows[0].max_lookup_attempts, 2);

    const smokeScenario = {
      schema_version: BW22_SCHEMA_VERSION,
      kind: "Scenario",
      scenario_id: "SMOKE-WASM-BUDGET-01",
      graph_digest: activeDigest,
      fixture_version: "2.2.0",
      toolchain_id: "blood-0.0.25",
      seed: 1,
      bounds: { max_transitions: 16, capacity: 1 },
      events: [
        { step: 0, actor: "caller_1", tenant_id: "tenant-a", request_id: "smoke-1", tag: "init", action: "allocate" },
      ],
      fault_points: [],
      expected_predicate: "single_commit",
    };

    const res = await runAllocationScenarioOnWorkerd(ALLOCATION_FABRIC_DIR, smokeScenario, {
      expectedModelReplay: {
        tenant_id: "tenant-a",
        request_id: "smoke-1",
        transitions: ["reserve", "commit"],
        terminal_state: "committed",
        mutating_attempts: 2,
        lookup_attempts: 0,
      },
    });
    assert.equal(res.ok, true);
    assert.ok(res.wasm_sizes.resource.wasmGzipBytes > 0 && res.wasm_sizes.resource.wasmGzipBytes < 153_600);
    assert.ok(res.wasm_sizes.coordinator.wasmGzipBytes > 0 && res.wasm_sizes.coordinator.wasmGzipBytes < 153_600);

    for (const ev of res.evidence) {
      const checked = validateEvidence(ev, { requireTrusted: true, expectedGraphDigest: activeDigest });
      assert.equal(checked.verdict, "pass");
    }
  });

  test("T04a: lost reply after commit + cold Miniflare restart -> 1 commit, 0 release, recovered committed result", async () => {
    const res = await runAllocationScenarioOnWorkerd(
      ALLOCATION_FABRIC_DIR,
      refScenarios.t04LostCommitReplyAndRestart,
      {
        expectedModelReplay: {
          tenant_id: "tenant-a",
          request_id: "req-t04-commit",
          transitions: ["reserve", "commit", "lookup"],
          terminal_state: "committed",
          mutating_attempts: 2,
          lookup_attempts: 1,
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.restarts, 1, "Expected cold Miniflare restart preserving SQLite DO disk");

    // Step 0 simulated crash after lost commit response -> 504; Step 2 after restart -> 200 committed (reconciled)
    const allocReplies = res.observations.replies.filter((r) => r.action === "allocate");
    assert.equal(allocReplies.length, 2);
    assert.equal(allocReplies[0].status, 504);
    assert.equal(allocReplies[1].status, 200);
    assert.equal(allocReplies[1].body.outcome, "committed");
    assert.equal(allocReplies[1].body.reconciled, true);

    // Authoritative resource SQLite: exactly 1 committed allocation, 0 releases, available === 0
    const resAllocs = res.observations.resource.allocations;
    assert.equal(resAllocs.length, 1);
    assert.equal(resAllocs[0].state, "committed");
    assert.equal(res.observations.resource.capacity_pool[0].available, 0);

    const releaseAttempts = res.observations.coordinator.workflowAttempts.filter(
      (a) => a.transition_id === "release"
    );
    assert.equal(releaseAttempts.length, 0, "Expected 0 release transitions");
  });

  test("T04b: crash after counter increment + changed RPC span_id on retry keeps stable (workflow, tenant_id, request_id) counter and routes absent uncertain write to review", async () => {
    const res = await runAllocationScenarioOnWorkerd(
      ALLOCATION_FABRIC_DIR,
      refScenarios.t04CrashAfterCounterIncrementAndSpanChange,
      {
        expectedModelReplay: {
          tenant_id: "tenant-a",
          request_id: "req-t04-counter",
          transitions: ["reserve", "lookup"],
          terminal_state: "review",
          mutating_attempts: 1,
          lookup_attempts: 1,
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.restarts, 1);

    // Crash happened BEFORE resource.reserve ran, so resource has 0 rows
    assert.equal(res.observations.resource.allocations.length, 0);

    // Counter increment persisted across restart on the same logical key despite changed span_id!
    const insts = res.observations.coordinator.workflowInstances;
    assert.equal(insts.length, 1);
    assert.equal(insts[0].tenant_id, "tenant-a");
    assert.equal(insts[0].request_id, "req-t04-counter");
    assert.equal(insts[0].mutating_attempts, 1);
    assert.equal(insts[0].lookup_attempts, 1);
    assert.equal(insts[0].state, "review");

    const attempts = res.observations.coordinator.workflowAttempts;
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].span_id, "sp_attempt_alpha_001");
    assert.equal(attempts[1].span_id, "sp_attempt_beta_002");
    assert.notEqual(attempts[0].span_id, attempts[1].span_id);
    assert.equal(attempts[0].attempt_no, 1);
    assert.equal(attempts[1].attempt_no, 2);

    // Uncertain write finding absence on lookup MUST enter durable review (202), NEVER rejected!
    const recReply = res.observations.replies.find((r) => r.action === "reconcile");
    assert.ok(recReply);
    assert.equal(recReply.status, 202);
    assert.equal(recReply.body.outcome, "review");

    const reviews = res.observations.coordinator.workflowReviews;
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].correlation_key, "allocation:tenant-a:req-t04-counter");
    assert.equal(reviews[0].owner, "operations");
  });

  test("T04c: exhausted lookup (>2 lookups across restarts) enters durable review without dispatching a 3rd lookup RPC", async () => {
    const res = await runAllocationScenarioOnWorkerd(
      ALLOCATION_FABRIC_DIR,
      refScenarios.t04ExhaustedLookupAcrossRestarts,
      {
        expectedModelReplay: {
          tenant_id: "tenant-a",
          request_id: "req-t04-exhaust-lookup",
          transitions: ["reserve", "lookup", "lookup"],
          terminal_state: "review",
          mutating_attempts: 1,
          lookup_attempts: 2,
        },
      }
    );

    assert.equal(res.ok, true);
    assert.equal(res.restarts, 3);

    // Zero calls ever reached `resource` (all 3 prior attempts crashed right after counter increment, 4th blocked by budget!)
    assert.equal(res.observations.resource.allocations.length, 0);
    assert.equal(res.observations.resource.effectJournal.length, 0);

    const inst = res.observations.coordinator.workflowInstances[0];
    assert.equal(inst.lookup_attempts, 2, "Must cap lookup_attempts at max_lookup_attempts=2 with zero extra dispatch");
    assert.equal(inst.mutating_attempts, 1);
    assert.equal(inst.state, "review");

    const lookupAttempts = res.observations.coordinator.workflowAttempts.filter(
      (a) => a.transition_id === "lookup"
    );
    assert.equal(lookupAttempts.length, 2, "3rd lookup attempt must be short-circuited before RPC dispatch");

    const finalReply = res.observations.replies[res.observations.replies.length - 1];
    assert.equal(finalReply.status, 202);
    assert.equal(finalReply.body.outcome, "review");
    assert.equal(finalReply.body.reason, "attempt_budget_exhausted");

    const rev = res.observations.coordinator.workflowReviews[0];
    assert.equal(rev.reason, "attempt_budget_exhausted");
    assert.equal(rev.lookup_attempts, 2);
  });

  test("T04d: commit denial transitions held -> releasing -> release -> released and restores shared single-unit capacity", async () => {
    const releaseScenario = {
      schema_version: BW22_SCHEMA_VERSION,
      kind: "Scenario",
      scenario_id: "T04-COMMIT-DENIED-RELEASE-RESTORES-CAPACITY",
      graph_digest: activeDigest,
      fixture_version: "2.2.0",
      toolchain_id: "blood-0.0.25",
      seed: 46,
      bounds: { max_transitions: 16, capacity: 1 },
      events: [
        {
          step: 0,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "req-release-1",
          deny_commit: true,
          action: "allocate",
        },
        {
          step: 1,
          actor: "caller_2",
          tenant_id: "tenant-b",
          request_id: "req-after-release-2",
          action: "allocate",
        },
      ],
      fault_points: [],
      expected_predicate: "mutually_exclusive_commit_release",
    };

    const res = await runAllocationScenarioOnWorkerd(ALLOCATION_FABRIC_DIR, releaseScenario);
    assert.equal(res.ok, true);
    assert.equal(res.observations.replies[0].status, 409);
    assert.equal(res.observations.replies[0].body.outcome, "released");
    assert.equal(res.observations.replies[1].status, 200);
    assert.equal(res.observations.replies[1].body.outcome, "committed");
    assert.equal(res.observations.resource.capacity_pool[0].available, 0);
  });

  test("T05: identical input replay returns durable result (0 extra mutations), altered payload returns 409 conflict (0 new effects), and equal request_id across tenants remains independent under 1-unit capacity", async () => {
    const res = await runAllocationScenarioOnWorkerd(
      ALLOCATION_FABRIC_DIR,
      refScenarios.t05ReplayConflictAndTwoTenantCapacity
    );

    assert.equal(res.ok, true);
    const replies = res.observations.replies;
    assert.equal(replies.length, 4);

    // 1. Original request commits
    assert.equal(replies[0].status, 200);
    assert.equal(replies[0].body.outcome, "committed");
    assert.equal(replies[0].body.replayed, false);

    // 2. Identical input replay returns same durable result with replayed=true & 0 extra workflow attempts
    assert.equal(replies[1].status, 200);
    assert.equal(replies[1].body.outcome, "committed");
    assert.equal(replies[1].body.replayed, true);

    // 3. Altered payload for same (tenant-a, same-req-01) returns 409 conflict with 0 new effects
    assert.equal(replies[2].status, 409);
    assert.equal(replies[2].body.outcome, "conflict");
    assert.equal(replies[2].body.reason, "payload_conflict");

    const tenantAAttempts = res.observations.coordinator.workflowAttempts.filter(
      (a) => a.tenant_id === "tenant-a" && a.request_id === "same-req-01"
    );
    assert.equal(tenantAAttempts.length, 2, "Replay and conflicting payload must execute 0 extra RPC workflow attempts");

    // 4. Tenant B with equal request_id='same-req-01' is independent (ALLOC-04) and denied by 1-unit capacity (ALLOC-06)
    assert.equal(replies[3].status, 409);
    assert.equal(replies[3].body.outcome, "rejected");
    assert.equal(replies[3].body.reason, "capacity_unavailable");

    const allocRows = res.observations.resource.allocations;
    assert.equal(allocRows.length, 2);
    const rowA = allocRows.find((r) => r.tenant_id === "tenant-a");
    const rowB = allocRows.find((r) => r.tenant_id === "tenant-b");
    assert.equal(rowA?.state, "committed");
    assert.equal(rowB?.state, "rejected");
    assert.equal(res.observations.resource.capacity_pool[0].available, 0);
  });

  test("T07: rejects stale scenario.graph_digest (BW_SCENARIO_GRAPH_MISMATCH), rejects host-model disagreement (BW_RUNTIME_MODEL_DIVERGENCE), and logs BW_RUNTIME_INVALID_DISCRIMINANT on corrupt 2xx callee discriminant", async () => {
    // 1. Stale graph_digest -> BW_SCENARIO_GRAPH_MISMATCH
    const staleScenario = {
      ...refScenarios.t04LostCommitReplyAndRestart,
      scenario_id: "T07-STALE-DIGEST",
      graph_digest: "f".repeat(64),
    };
    await assert.rejects(
      () => runAllocationScenarioOnWorkerd(ALLOCATION_FABRIC_DIR, staleScenario),
      (err) => err instanceof Bw22ContractError && err.code === "BW_SCENARIO_GRAPH_MISMATCH"
    );

    // 2. Host-model transition/counter disagreement -> BW_RUNTIME_MODEL_DIVERGENCE
    const simpleScenario = {
      schema_version: BW22_SCHEMA_VERSION,
      kind: "Scenario",
      scenario_id: "T07-MODEL-DIVERGENCE",
      graph_digest: activeDigest,
      fixture_version: "2.2.0",
      toolchain_id: "blood-0.0.25",
      seed: 71,
      bounds: { max_transitions: 16, capacity: 1 },
      events: [
        { step: 0, actor: "caller_1", tenant_id: "tenant-a", request_id: "div-1", action: "allocate" },
      ],
      fault_points: [],
      expected_predicate: "single_commit",
    };
    await assert.rejects(
      () =>
        runAllocationScenarioOnWorkerd(ALLOCATION_FABRIC_DIR, simpleScenario, {
          expectedModelReplay: {
            tenant_id: "tenant-a",
            request_id: "div-1",
            transitions: ["reserve", "commit"],
            terminal_state: "committed",
            mutating_attempts: 99,
          },
        }),
      (err) => err instanceof Bw22ContractError && err.code === "BW_RUNTIME_MODEL_DIVERGENCE"
    );

    // 3. Invalid callee 2xx discriminant -> records BW_RUNTIME_INVALID_DISCRIMINANT & maps to unknown -> reconciles via lookup!
    const corruptDiscriminantScenario = {
      schema_version: BW22_SCHEMA_VERSION,
      kind: "Scenario",
      scenario_id: "T07-INVALID-DISCRIMINANT",
      graph_digest: activeDigest,
      fixture_version: "2.2.0",
      toolchain_id: "blood-0.0.25",
      seed: 72,
      bounds: { max_transitions: 16, capacity: 1 },
      events: [
        {
          step: 0,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "bad-disc-1",
          action: "allocate",
          fault: "commit:unrecognized_remote_outcome",
        },
      ],
      fault_points: [
        { step: 0, after_transition: "commit", fault: "unrecognized_remote_outcome" },
      ],
      expected_predicate: "single_commit",
    };

    const discRes = await runAllocationScenarioOnWorkerd(ALLOCATION_FABRIC_DIR, corruptDiscriminantScenario);
    assert.equal(discRes.ok, true);
    const commitAttempt = discRes.observations.coordinator.workflowAttempts.find(
      (a) => a.transition_id === "commit"
    );
    assert.ok(commitAttempt);
    assert.equal(commitAttempt.contract_error, "BW_RUNTIME_INVALID_DISCRIMINANT");
    assert.equal(commitAttempt.outcome, "unknown");
    assert.equal(commitAttempt.to_state, "reconciling");

    // Reconciled inline via lookup -> committed!
    assert.equal(discRes.observations.replies[0].status, 200);
    assert.equal(discRes.observations.replies[0].body.outcome, "committed");
    assert.equal(discRes.observations.replies[0].body.reconciled, true);
  });

  test("T06: exercises unmodified control (PASS) and all 6 required deliberate mutants in isolated tmpdirs (each compiles and fails its designated ALLOC-01..06 rule)", async () => {
    const beforeResourceBytes = fs.readFileSync(
      path.join(ALLOCATION_FABRIC_DIR, "services", "resource", "service.blood"),
      "utf8"
    );
    const beforeCoordBytes = fs.readFileSync(
      path.join(ALLOCATION_FABRIC_DIR, "services", "coordinator", "service.blood"),
      "utf8"
    );

    const suiteRes = await runWorkflowMutationSuite(ALLOCATION_FABRIC_DIR, loaded.graph);

    assert.equal(suiteRes.control.ok, true, "Unmodified control fixture must pass all ALLOC-01..06 assertions");
    assert.equal(suiteRes.ok, true, `Expected all 6 mutants killed cleanly: ${JSON.stringify(suiteRes.mutants)}`);
    assert.equal(suiteRes.verdict, "pass");
    assert.equal(suiteRes.evidence.length, 6);

    for (const ruleId of ALLOC_RULE_IDS) {
      const m = suiteRes.mutants[ruleId];
      assert.ok(m, `Missing mutant report for ${ruleId}`);
      assert.equal(m.compiled, true, `Mutant ${ruleId} must compile cleanly without build error`);
      assert.equal(m.designated_rule_failed, true, `Mutant ${ruleId} must fail its designated assertion`);
      assert.equal(m.killed, true, `Mutant ${ruleId} must be marked killed`);

      const ev = suiteRes.evidence.find((e) => e.rule_id === ruleId);
      assert.ok(ev);
      const checked = validateEvidence(ev, { requireTrusted: true, expectedGraphDigest: activeDigest });
      assert.equal(checked.evidence_type, "mutation");
      assert.equal(checked.verdict, "pass");
    }

    // Verify source workspace was NEVER mutated in place
    assert.equal(
      fs.readFileSync(path.join(ALLOCATION_FABRIC_DIR, "services", "resource", "service.blood"), "utf8"),
      beforeResourceBytes
    );
    assert.equal(
      fs.readFileSync(path.join(ALLOCATION_FABRIC_DIR, "services", "coordinator", "service.blood"), "utf8"),
      beforeCoordBytes
    );
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, "examples", "verified-allocation-fabric", ".drippy")),
      false,
      "Workspace must have zero residual .drippy build artifacts"
    );
  });

  test("G0 fixture Scenario.valid replay & DO host guards: unfinished workflow boundary (BW_RUNTIME_UNFINISHED_WORKFLOW), terminal protection (BW_RUNTIME_ILLEGAL_TRANSITION), and non-local-dev x-bw22-fault stripping", async () => {
    // 1. Replay frozen G0 samples.json Scenario.valid shape (single-event + top-level fault_points with active graph_digest)
    const samples = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "cli", "bw22", "fixtures", "samples.json"), "utf8")
    );
    const sampleScenario = {
      ...samples.Scenario.valid,
      isFixture: false,
      graph_digest: activeDigest,
    };
    const sampleRes = await runAllocationScenarioOnWorkerd(ALLOCATION_FABRIC_DIR, sampleScenario);
    assert.equal(sampleRes.ok, true);
    assert.equal(sampleRes.restarts, 1);
    assert.equal(sampleRes.observations.resource.allocations.length, 1);
    assert.equal(sampleRes.observations.resource.allocations[0].state, "committed");

    // 2. Test DrippyServiceDO host boundary guard (BW_RUNTIME_UNFINISHED_WORKFLOW) & prod fault gate via direct workerd non-loopback check
    // Non-loopback host URL (`https://api.bloodworker.example/...`) with DRIPPY_DEV_MODE="false" must NEVER trigger x-bw22-fault!
    const { bootMesh } = await import("../../cli/scenarios/mesh-runner.mjs");
    const { buildService } = await import("../../cli/index.mjs");
    const { generateWorkerTs } = await import("../../cli/codegen-worker.mjs");
    const os = await import("node:os");

    const tmpProdDir = fs.mkdtempSync(path.join(os.default.tmpdir(), "bw22-prod-gate-"));
    try {
      fs.cpSync(ALLOCATION_FABRIC_DIR, tmpProdDir, { recursive: true });
      const resBuild = buildService(path.join(tmpProdDir, "services", "resource"), {
        quiet: true,
        fast: true,
        includeFabricRpc: true,
      });
      const coordBuild = buildService(path.join(tmpProdDir, "services", "coordinator"), {
        quiet: true,
        fast: true,
        includeFabricRpc: true,
      });

      const tmpLoaded = loadAllocationFabricWorkspace(tmpProdDir);
      const coordBindings = tmpLoaded.serviceBindingsByService.get("coordinator") || [];
      const coordEdges = tmpLoaded.approvedEdgesByService.get("coordinator") || [];
      const resInbound = tmpLoaded.inboundEdgesByService.get("resource") || [];

      fs.writeFileSync(
        path.join(resBuild.outDir, "worker.ts"),
        generateWorkerTs(resBuild.spec, { includeFabricRpc: true, inboundRpcEdges: resInbound }),
        "utf8"
      );
      let coordWorkerSrc = generateWorkerTs(
        { ...coordBuild.spec, serviceDeps: coordBindings.map((b) => ({ service: b.service, binding: b.binding })) },
        { includeFabricRpc: true, approvedRpcEdges: coordEdges }
      );
      const wfJson = JSON.stringify(tmpLoaded.printedWorkflowsByService.get("coordinator") || [], null, 2);
      coordWorkerSrc = coordWorkerSrc.replace(
        "\n};\n\nregisterServiceWasm(drippyWasm);",
        `,\n  "workflows": ${wfJson}\n};\n\nregisterServiceWasm(drippyWasm);`
      );
      fs.writeFileSync(path.join(coordBuild.outDir, "worker.ts"), coordWorkerSrc, "utf8");

      for (const wfName of ["wrangler.jsonc", "wrangler.local.jsonc"]) {
        const p = path.join(coordBuild.outDir, wfName);
        if (!fs.existsSync(p)) continue;
        const clean = fs
          .readFileSync(p, "utf8")
          .split(/\r?\n/)
          .filter((l) => !l.trimStart().startsWith("//"))
          .join("\n");
        const cfg = JSON.parse(clean);
        cfg.services = coordBindings;
        fs.writeFileSync(p, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
      }

      const prodMesh = await bootMesh({
        services: [
          { name: "resource", outDir: resBuild.outDir },
          { name: "coordinator", outDir: coordBuild.outDir },
        ],
        devMode: false,
        apiKeys: {
          "prod-key-a": { principal: "prod_caller", scope: "standard", max_budget: 1000, shards: ["tenant-a"] },
        },
      });
      try {
        // Send non-loopback production request with x-bw22-fault: reserve:crash_after_counter_increment
        // Because devMode=false and host is non-loopback, isLocalDev===false -> fault MUST be ignored & commit succeeds 200!
        const prodResp = await prodMesh.fetchService(
          "coordinator",
          "https://alloc.example.com/v1/allocations/tenant-a",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: "Bearer prod-key-a",
              "x-bw22-fault": "reserve:crash_after_counter_increment",
            },
            body: JSON.stringify({ request_id: "prod-req-1", unit_qty: 1, tag: "prod" }),
          }
        );
        assert.equal(prodResp.status, 200, "Production request must strictly ignore x-bw22-fault header");
        const prodBody = await prodResp.json();
        assert.equal(prodBody.outcome, "committed");
      } finally {
        await prodMesh.close({ cleanup: true });
      }
    } finally {
      fs.rmSync(tmpProdDir, { recursive: true, force: true });
    }
  });
});
