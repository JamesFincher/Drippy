/**
 * BloodWorker 2.2 · Canonical Reference Workflow Scenarios (`verified-allocation-fabric`, BW-022 §§2, 7 T04–T07).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ALLOCATION_FABRIC_DIR = __dirname;

const localBw22Dir = path.resolve(__dirname, "..", "..", "cli", "bw22");
const cwdBw22Dir = path.resolve(process.cwd(), "cli", "bw22");
const resolvedBw22Dir = fs.existsSync(path.join(localBw22Dir, "contracts.mjs"))
  ? localBw22Dir
  : cwdBw22Dir;

const { BW22_SCHEMA_VERSION, validateScenario } = await import(
  pathToFileURL(path.join(resolvedBw22Dir, "contracts.mjs")).href
);
const {
  ALLOC_ORACLE_BY_RULE,
  ALLOC_RULE_IDS,
  buildDefaultAllocationControlScenarios,
  loadAllocationFabricWorkspace,
  runAllocationScenarioOnWorkerd,
  runWorkflowMutationSuite,
} = await import(pathToFileURL(path.join(resolvedBw22Dir, "runtime.mjs")).href);

export {
  ALLOC_ORACLE_BY_RULE,
  ALLOC_RULE_IDS,
  buildDefaultAllocationControlScenarios,
  loadAllocationFabricWorkspace,
  runAllocationScenarioOnWorkerd,
  runWorkflowMutationSuite,
};

/**
 * Live `verifyFabricWorkspaceLive` hook (`bloodworker verify examples/verified-allocation-fabric --fabric --e2e`).
 * Executes the reference fault, restart, replay, conflict, tenant-isolation, and single-unit capacity scenarios
 * on `workerd`, records RPC edge executions, and returns passing/failing obligation records.
 *
 * @param {{ fabric: any, recordEdgeCall?: (from: string, to: string, via: string, binding: string, route?: string | null, delta?: number) => void, opts?: Record<string, any> }} ctx
 */
export async function runFabricScenarios(ctx) {
  const rootDir = ctx?.fabric?.rootDir || ALLOCATION_FABRIC_DIR;
  const loaded = loadAllocationFabricWorkspace(rootDir);
  const controlScenarios = buildDefaultAllocationControlScenarios(loaded.graph.graph_digest);
  const scenarioVerdicts = [];
  /** @type {Record<string, boolean>} */
  const rulePassMap = Object.fromEntries(ALLOC_RULE_IDS.map((id) => [id, true]));
  let totalCalls = 0;

  for (const sc of controlScenarios) {
    const res = await runAllocationScenarioOnWorkerd(rootDir, sc, {
      graph: loaded.graph,
      fastBuild: true,
      noBuildCache: true,
    });
    totalCalls += Math.max(1, (res.workflowAttempts || []).length);
    scenarioVerdicts.push({
      scenarioId: sc.scenario_id,
      ok: res.ok,
      restarts: res.restarts,
    });
    for (const rId of ALLOC_RULE_IDS) {
      if (!res.oracles?.[rId]?.ok) {
        rulePassMap[rId] = false;
      }
    }
  }

  if (typeof ctx?.recordEdgeCall === "function") {
    ctx.recordEdgeCall("coordinator", "resource", "rpc", "RESOURCE_SVC", null, Math.max(1, totalCalls));
  }

  const allOk = Object.values(rulePassMap).every(Boolean);
  const obligations = ALLOC_RULE_IDS.map((id) => ({
    id,
    status: rulePassMap[id] ? "PASS" : "FAIL",
    digest: loaded.graph.graph_digest,
  }));

  return {
    ok: allOk,
    g3Status: allOk ? "PASS" : "FAIL",
    g5Status: allOk ? "PASS" : "FAIL",
    scenarioVerdicts,
    obligations,
    ...(allOk ? {} : { error: `Failed allocation obligation(s): ${ALLOC_RULE_IDS.filter((id) => !rulePassMap[id]).join(", ")}` }),
  };
}

/**
 * Builds the canonical T04–T05 scenario schedules bound to the active `graph_digest` of `verified-allocation-fabric`.
 * @param {string} [graphDigest]
 */
export function buildReferenceAllocationScenarios(graphDigest) {
  const digest =
    graphDigest || loadAllocationFabricWorkspace(ALLOCATION_FABRIC_DIR).graph.graph_digest;
  const bounds = {
    callers: 2,
    tenants: 2,
    max_deliveries: 2,
    restarts: 1,
    lost_responses: 1,
    max_transitions: 16,
    capacity: 1,
  };

  return {
    t04LostCommitReplyAndRestart: validateScenario({
      schema_version: BW22_SCHEMA_VERSION,
      kind: "Scenario",
      scenario_id: "T04-LOST-COMMIT-REPLY-RESTART",
      graph_digest: digest,
      fixture_version: "2.2.0",
      toolchain_id: "blood-0.0.30",
      seed: 42,
      bounds,
      events: [
        {
          step: 0,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "req-t04-commit",
          tag: "order-1",
          action: "allocate",
          fault: "commit:lost_response_after_commit+crash",
        },
        { step: 1, action: "restart" },
        {
          step: 2,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "req-t04-commit",
          tag: "order-1",
          action: "allocate",
        },
      ],
      fault_points: [
        { step: 0, after_transition: "commit", fault: "lost_response_after_commit+crash" },
      ],
      expected_predicate: "single_commit",
    }),

    t04CrashAfterCounterIncrementAndSpanChange: validateScenario({
      schema_version: BW22_SCHEMA_VERSION,
      kind: "Scenario",
      scenario_id: "T04-CRASH-AFTER-COUNTER-SPAN-RETRY",
      graph_digest: digest,
      fixture_version: "2.2.0",
      toolchain_id: "blood-0.0.30",
      seed: 43,
      bounds,
      events: [
        {
          step: 0,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "req-t04-counter",
          tag: "span-test",
          action: "allocate",
          fault: "reserve:crash_after_counter_increment",
          retry_span: "sp_attempt_alpha_001",
        },
        { step: 1, action: "restart" },
        {
          step: 2,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "req-t04-counter",
          action: "reconcile",
          retry_span: "sp_attempt_beta_002",
        },
      ],
      fault_points: [
        { step: 0, after_transition: "reserve", fault: "crash_after_counter_increment" },
      ],
      expected_predicate: "exhausted_uncertain_reaches_review",
    }),

    t04ExhaustedLookupAcrossRestarts: validateScenario({
      schema_version: BW22_SCHEMA_VERSION,
      kind: "Scenario",
      scenario_id: "T04-EXHAUSTED-LOOKUP-ACROSS-RESTART",
      graph_digest: digest,
      fixture_version: "2.2.0",
      toolchain_id: "blood-0.0.30",
      seed: 44,
      bounds,
      events: [
        {
          step: 0,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "req-t04-exhaust-lookup",
          action: "allocate",
          fault: "reserve:crash_after_counter_increment",
        },
        { step: 1, action: "restart" },
        {
          step: 2,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "req-t04-exhaust-lookup",
          action: "reconcile",
          fault: "lookup:crash_after_counter_increment",
        },
        { step: 3, action: "restart" },
        {
          step: 4,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "req-t04-exhaust-lookup",
          action: "reconcile",
          fault: "lookup:crash_after_counter_increment",
        },
        { step: 5, action: "restart" },
        {
          step: 6,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "req-t04-exhaust-lookup",
          action: "reconcile",
        },
      ],
      fault_points: [],
      expected_predicate: "exhausted_uncertain_reaches_review",
    }),

    t05ReplayConflictAndTwoTenantCapacity: validateScenario({
      schema_version: BW22_SCHEMA_VERSION,
      kind: "Scenario",
      scenario_id: "T05-REPLAY-CONFLICT-TWO-TENANT-CAPACITY",
      graph_digest: digest,
      fixture_version: "2.2.0",
      toolchain_id: "blood-0.0.30",
      seed: 45,
      bounds,
      events: [
        {
          step: 0,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "same-req-01",
          tag: "payload-original",
          action: "allocate",
        },
        {
          step: 1,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "same-req-01",
          tag: "payload-original",
          action: "allocate",
        },
        {
          step: 2,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "same-req-01",
          tag: "payload-mutated",
          action: "allocate",
        },
        {
          step: 3,
          actor: "caller_2",
          tenant_id: "tenant-b",
          request_id: "same-req-01",
          tag: "tenant-b-payload",
          action: "allocate",
        },
      ],
      fault_points: [],
      expected_predicate: "tenant_key_independence",
    }),
  };
}
