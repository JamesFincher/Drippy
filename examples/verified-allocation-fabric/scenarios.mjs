/**
 * BloodWorker 2.2 · Canonical Reference Workflow Scenarios (`verified-allocation-fabric`, BW-022 §§2, 7 T04–T07).
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BW22_SCHEMA_VERSION, validateScenario } from "../../cli/bw22/contracts.mjs";
import {
  ALLOC_ORACLE_BY_RULE,
  ALLOC_RULE_IDS,
  buildDefaultAllocationControlScenarios,
  loadAllocationFabricWorkspace,
  runAllocationScenarioOnWorkerd,
  runWorkflowMutationSuite,
} from "../../cli/bw22/runtime.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ALLOCATION_FABRIC_DIR = __dirname;

export {
  ALLOC_ORACLE_BY_RULE,
  ALLOC_RULE_IDS,
  buildDefaultAllocationControlScenarios,
  loadAllocationFabricWorkspace,
  runAllocationScenarioOnWorkerd,
  runWorkflowMutationSuite,
};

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
      toolchain_id: "blood-0.0.25",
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
      toolchain_id: "blood-0.0.25",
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
      toolchain_id: "blood-0.0.25",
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
      toolchain_id: "blood-0.0.25",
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
