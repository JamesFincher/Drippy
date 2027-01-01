/**
 * BloodWorker 2.2 · `@model` Unit & Integration Verification Suite (`BW-022` Draft 3 §§2, 3.3, 6.3, 7 T04–T07).
 *
 * Covers:
 *   1. Real Blood v0.0.30 `pkg/verify` formal model generation & execution (`blood test` + `verify.breaks` caught).
 *   2. Exhaustive deterministic BFS over the `allocation` workflow across no-fault + all 5 fault families,
 *      verifying `ALLOC-01..ALLOC-06`, 100% transition coverage, and canonical `Scenario` + `Evidence` emission.
 *   3. Guaranteed shortest-trace BFS counterexample extraction when each of `ALLOC-01..ALLOC-06` is broken.
 *   4. Deterministic `Scenario` schedule serialization & `replayModelScenario` oracle parity +
 *      `BW_SCENARIO_GRAPH_MISMATCH` rejection when `graph_digest` is stale (`T07`).
 *   5. `T07` completeness gates: reduced `max_transitions` / `max_states` with pending nonterminal paths ->
 *      `verdict: "inconclusive"` (`BW_MODEL_INCONCLUSIVE`), and `skipNativeProof: true` / missing Blood binary ->
 *      `BW_MODEL_NATIVE_PROOF_MISSING` blocking release evidence.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  Bw22ContractError,
  canonicalJson,
  computeContractDigest,
  validateEvidence,
  validateFabricGraph,
  validateObligationPlan,
  validateScenario,
} from "../../cli/bw22/contracts.mjs";
import {
  ALLOC_FAULT_MUTANTS,
  DEFAULT_MODEL_BOUNDS,
  exploreWorkflowModel,
  generateAndRunBloodWorkflowProof,
  generateBloodWorkflowProofSource,
  replayModelScenario,
} from "../../cli/bw22/model.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES_PATH = path.resolve(__dirname, "..", "..", "cli", "bw22", "fixtures", "samples.json");
const samples = JSON.parse(fs.readFileSync(SAMPLES_PATH, "utf8"));

function buildFullAllocationPlan(graphDigest) {
  const evidenceTypes = ["bounded_model", "workerd", "persisted_state", "mutation"];
  const rules = [
    ["ALLOC-01", "single_commit"],
    ["ALLOC-02", "commit_release_exclusivity"],
    ["ALLOC-03", "committed_reply_persisted"],
    ["ALLOC-04", "tenant_key_isolation"],
    ["ALLOC-05", "exhausted_uncertain_reaches_review"],
    ["ALLOC-06", "atomic_capacity_reservation"],
  ];
  return validateObligationPlan({
    schema_version: 1,
    kind: "ObligationPlan",
    plan_id: "plan_alloc_all_six",
    policy_revision: "bw22-policy-v1",
    graph_digest: graphDigest,
    obligations: rules.map(([rule_id, oracle]) => ({
      rule_id,
      version: 1,
      origin: "authored",
      subject: "allocation",
      oracle,
      evidence_types: evidenceTypes,
      protected: true,
    })),
    assumptions: [],
    unrecognized_effects: [],
  });
}

describe("BW-022 @model · Dual Blood pkg/verify Generator, BFS Explorer & Deterministic Schedule Replay", () => {
  it("1. generates valid Blood v0.0.30 pkg/verify source from FabricGraph and passes `blood test` with verify.breaks caught", () => {
    const graph = validateFabricGraph(samples.FabricGraph.valid);
    const source = generateBloodWorkflowProofSource(graph);

    assert.match(source, /^namespace bw22_workflow_model/m);
    assert.match(source, /impl verify\.Model</);
    assert.match(source, /verify\.check\(/);
    assert.match(source, /verify\.breaks\("terminal_immutability_and_exclusivity"/);
    assert.match(source, /verify\.breaks\("mutating_budget_enforced"/);
    assert.match(source, /verify\.breaks\("lookup_budget_enforced"/);
    assert.match(source, /verify\.breaks\("single_commit_enforced"/);
    // Ensure no forbidden Rust-isms in generated Blood v0.0.30 code
    assert.equal(/\buse\s+verify/.test(source), false);

    const proof = generateAndRunBloodWorkflowProof(graph);
    assert.equal(proof.executed, true, `Expected blood test to execute, got: ${proof.rawOutput}`);
    assert.equal(proof.ok, true, `Expected blood test to pass, got: ${proof.rawOutput}`);
    assert.ok(proof.passed >= 1, `Expected passed >= 1, got ${proof.passed}`);
    assert.equal(proof.failed, 0);
    assert.equal(proof.breaksCaught, 4);
    assert.equal(proof.diagnostics.length, 0);
  });

  it("2. rejects invalid FabricGraph sample (`BW_FABRIC_OUTCOME_UNKNOWN`) before exploration or proof generation", () => {
    const badGraph = samples.FabricGraph.invalid.payload;
    assert.throws(
      () => generateBloodWorkflowProofSource(badGraph),
      (err) => err instanceof Bw22ContractError && err.code === samples.FabricGraph.invalid.expectedError
    );
    assert.throws(
      () => exploreWorkflowModel(badGraph, null, { skipNativeProof: true }),
      (err) => err instanceof Bw22ContractError && err.code === samples.FabricGraph.invalid.expectedError
    );
  });

  it("3. exhaustively explores `allocation` across no-fault + all 5 fault families, passing ALLOC-01..06 with 100% transition coverage", () => {
    const graph = validateFabricGraph(samples.FabricGraph.valid);
    const plan = buildFullAllocationPlan(graph.graph_digest);

    const res = exploreWorkflowModel(graph, plan, { runId: "run_bw22_alloc_full" });

    assert.equal(res.ok, true, `Expected pass verdict, got ${res.verdict} (${res.stop_reason}): ${JSON.stringify(res.diagnostics)}`);
    assert.equal(res.verdict, "pass");
    assert.equal(res.stop_reason, "complete");
    assert.deepEqual(res.bounds, DEFAULT_MODEL_BOUNDS);
    assert.ok(res.explored_states > 50, `Expected substantial BFS state exploration, got ${res.explored_states}`);
    assert.equal(res.pending_nonterminal_paths, 0);
    assert.equal(res.transition_coverage, res.total_transitions);
    assert.equal(res.total_transitions, 4);
    assert.deepEqual(res.covered_transition_ids, ["commit", "lookup", "release", "reserve"]);
    // All 13 declared outcome branches across reserve(3) + commit(3) + release(2) + lookup(5) are covered!
    assert.equal(res.outcome_branch_coverage.covered, 13);
    assert.equal(res.outcome_branch_coverage.total, 13);

    assert.deepEqual(res.fault_families_explored, [
      "no_fault",
      "capacity_race",
      "tenant_isolation",
      "duplicate_and_conflict_delivery",
      "lost_response_and_restart",
      "uncertain_write_exhausted_lookup",
    ]);

    assert.equal(res.native_proof.ok, true);
    assert.equal(res.native_proof.breaksCaught, 4);
    assert.equal(res.counterexample, null);
    assert.equal(res.diagnostics.length, 0);

    // Every ALLOC-01..06 rule gets a validated trusted_verifier bounded_model Evidence record
    assert.equal(res.evidence.length, 6);
    for (const ev of res.evidence) {
      validateEvidence(ev, { requireTrusted: true, expectedGraphDigest: graph.graph_digest });
      assert.equal(ev.evidence_type, "bounded_model");
      assert.equal(ev.verdict, "pass");
      assert.equal(ev.origin, "trusted_verifier");
    }

    // All 6 canonical Scenario schedules validate cleanly
    assert.equal(res.scenarios.length, 6);
    for (const sc of res.scenarios) {
      validateScenario(sc, { expectedGraphDigest: graph.graph_digest });
    }
  });

  it("4. extracts minimal shortest-trace BFS counterexamples and replay commands for every §2 mutant (ALLOC-01..ALLOC-06)", () => {
    const graph = validateFabricGraph(samples.FabricGraph.valid);
    const plan = buildFullAllocationPlan(graph.graph_digest);

    assert.equal(ALLOC_FAULT_MUTANTS.length, 6);

    for (const mutantId of ALLOC_FAULT_MUTANTS) {
      const res = exploreWorkflowModel(graph, plan, {
        faultMutant: mutantId,
        skipNativeProof: false,
        runId: `run_mutant_${mutantId}`,
      });

      assert.equal(res.ok, false, `Mutant ${mutantId} must fail model exploration`);
      assert.equal(res.verdict, "fail");
      assert.equal(res.stop_reason, "invariant_violation");
      assert.ok(res.counterexample !== null, `Expected counterexample for ${mutantId}`);
      assert.equal(res.counterexample.rule_id, mutantId);
      assert.ok(
        res.counterexample.depth >= 2 && res.counterexample.depth <= 4,
        `Expected minimal shortest BFS trace (2..4 steps) for ${mutantId}, got depth=${res.counterexample.depth}`
      );
      assert.equal(res.counterexample.events.length, res.counterexample.depth);

      // Diagnostic carries BW_MODEL_INVARIANT_VIOLATION and exact scenario replay command
      const violationDiag = res.diagnostics.find((d) => d.code === "BW_MODEL_INVARIANT_VIOLATION");
      assert.ok(violationDiag, `Expected BW_MODEL_INVARIANT_VIOLATION diagnostic for ${mutantId}`);
      assert.equal(violationDiag.rule_id, mutantId);
      assert.match(
        violationDiag.replay_cmd,
        /^bloodworker scenario run ALLOC-CX-ALLOC-0[1-6] --seed 42 --json$/
      );

      // Evidence for the violated rule is marked "fail"
      const ruleEv = res.evidence.find((e) => e.rule_id === mutantId);
      assert.ok(ruleEv);
      assert.equal(ruleEv.verdict, "fail");

      // Replaying the counterexample schedule under the mutant reproduces predicate_ok === false,
      // while replaying the same events under the sound reference model preserves all invariants!
      const mutantReplay = replayModelScenario(graph, res.counterexample.scenario, { faultMutant: mutantId });
      assert.equal(mutantReplay.ok, false);
      assert.equal(mutantReplay.predicate_ok, false);

      const soundReplay = replayModelScenario(graph, res.counterexample.scenario);
      assert.equal(soundReplay.ok, true);
    }
  });

  it("5. deterministically replays canonical T04, T05, tenant isolation, capacity race, exhausted lookup, and G0 fixture scenarios", () => {
    const graph = validateFabricGraph(samples.FabricGraph.valid);
    const plan = buildFullAllocationPlan(graph.graph_digest);
    const explored = exploreWorkflowModel(graph, plan, { runId: "run_bw22_replay_check" });

    // Verify byte-for-byte deterministic scenario serialization & replay parity across repeated runs
    for (const sc of explored.scenarios) {
      const r1 = replayModelScenario(graph, sc);
      const r2 = replayModelScenario(graph, sc);
      assert.equal(canonicalJson(r1), canonicalJson(r2));
      assert.equal(r1.ok, true, `Expected scenario ${sc.scenario_id} to pass reference oracle`);
      assert.equal(r1.predicate_ok, true);
    }

    // T04: Lost reply after durable commit + coordinator restart -> 1 commit, 0 release, recovered result
    const t04SampleReplay = replayModelScenario(graph, samples.Scenario.valid);
    assert.equal(t04SampleReplay.ok, true);
    assert.equal(t04SampleReplay.predicate_ok, true);
    assert.deepEqual(t04SampleReplay.transition_ids, ["reserve", "commit", "lookup"]);
    assert.deepEqual(t04SampleReplay.terminal_states, { "t1:r1": "committed" });
    assert.deepEqual(t04SampleReplay.counters, {
      "t1:r1": { mutating_attempts: 2, lookup_attempts: 1 },
    });
    assert.equal(t04SampleReplay.capacity_remaining, 0);
    assert.deepEqual(t04SampleReplay.reviews, []);

    // T05: Duplicate identical replay returns committed result; changed payload rejects with conflict & no mutation
    const t05Scenario = explored.scenarios.find((s) => s.scenario_id === "ALLOC-DUPLICATE-CONFLICT-01");
    assert.ok(t05Scenario);
    const t05Replay = replayModelScenario(graph, t05Scenario);
    assert.equal(t05Replay.ok, true);
    assert.deepEqual(t05Replay.transition_ids, ["reserve", "commit"]);
    assert.deepEqual(t05Replay.terminal_states, { "t1:r1": "committed" });
    assert.deepEqual(t05Replay.counters["t1:r1"], { mutating_attempts: 2, lookup_attempts: 0 });
    assert.equal(t05Replay.capacity_remaining, 0);

    // ALLOC-04: Equal request_id across t1 and t2 -> t1 releases capacity on commit denial, t2 succeeds independently
    const tenantScenario = explored.scenarios.find((s) => s.scenario_id === "ALLOC-TENANT-ISOLATION-01");
    assert.ok(tenantScenario);
    const tenantReplay = replayModelScenario(graph, tenantScenario);
    assert.equal(tenantReplay.ok, true);
    assert.deepEqual(tenantReplay.terminal_states, {
      "t1:r1": "released",
      "t2:r1": "committed",
    });
    assert.equal(tenantReplay.capacity_remaining, 0);

    // ALLOC-06: Two callers racing for 1 capacity unit -> caller_1 commits, caller_2 rejected cleanly
    const raceScenario = explored.scenarios.find((s) => s.scenario_id === "ALLOC-CAPACITY-RACE-01");
    assert.ok(raceScenario);
    const raceReplay = replayModelScenario(graph, raceScenario);
    assert.equal(raceReplay.ok, true);
    assert.deepEqual(raceReplay.terminal_states, {
      "t1:r1": "committed",
      "t1:r2": "rejected",
    });
    assert.equal(raceReplay.capacity_remaining, 0);

    // ALLOC-05: Uncertain write + restart during lookup exhausting lookup budget (2/2) -> durable review (never committed)
    const reviewScenario = explored.scenarios.find((s) => s.scenario_id === "ALLOC-EXHAUSTED-LOOKUP-REVIEW-01");
    assert.ok(reviewScenario);
    const reviewReplay = replayModelScenario(graph, reviewScenario);
    assert.equal(reviewReplay.ok, true);
    assert.deepEqual(reviewReplay.terminal_states, { "t1:r1": "review" });
    assert.deepEqual(reviewReplay.counters["t1:r1"], { mutating_attempts: 3, lookup_attempts: 2 });
    assert.deepEqual(reviewReplay.reviews, ["t1:r1"]);

    // T07: Stale / mismatched Scenario graph_digest throws BW_SCENARIO_GRAPH_MISMATCH
    assert.throws(
      () => replayModelScenario(graph, samples.Scenario.invalid.payload),
      (err) => err instanceof Bw22ContractError && err.code === "BW_SCENARIO_GRAPH_MISMATCH"
    );
  });

  it("6. enforces T07 completeness: reduced max_transitions / max_states yields inconclusive, and skipNativeProof yields BW_MODEL_NATIVE_PROOF_MISSING", () => {
    const graph = validateFabricGraph(samples.FabricGraph.valid);
    const plan = buildFullAllocationPlan(graph.graph_digest);

    // Case A: max_transitions = 2 leaves nonterminal paths pending -> inconclusive
    const depthLimited = exploreWorkflowModel(graph, plan, {
      bounds: { max_transitions: 2 },
    });
    assert.equal(depthLimited.ok, false);
    assert.equal(depthLimited.verdict, "inconclusive");
    assert.equal(depthLimited.stop_reason, "budget_exhausted_pending_nonterminal");
    assert.ok(depthLimited.pending_nonterminal_paths > 0);
    assert.ok(depthLimited.diagnostics.some((d) => d.code === "BW_MODEL_INCONCLUSIVE"));
    assert.ok(depthLimited.evidence.every((ev) => ev.verdict === "inconclusive"));

    // Case B: max_states = 5 exhausts state budget with pending nonterminal queue -> inconclusive
    const stateLimited = exploreWorkflowModel(graph, plan, {
      bounds: { max_states: 5 },
    });
    assert.equal(stateLimited.ok, false);
    assert.equal(stateLimited.verdict, "inconclusive");
    assert.equal(stateLimited.stop_reason, "budget_exhausted_pending_nonterminal");
    assert.equal(stateLimited.explored_states, 5);
    assert.ok(stateLimited.diagnostics.some((d) => d.code === "BW_MODEL_INCONCLUSIVE"));
    assert.ok(stateLimited.evidence.every((ev) => ev.verdict === "inconclusive"));

    // Case C: skipNativeProof = true blocks bounded_model evidence with BW_MODEL_NATIVE_PROOF_MISSING
    const skippedProof = exploreWorkflowModel(graph, plan, {
      skipNativeProof: true,
    });
    assert.equal(skippedProof.ok, false);
    assert.equal(skippedProof.verdict, "missing");
    assert.equal(skippedProof.stop_reason, "native_proof_missing");
    assert.equal(skippedProof.native_proof.executed, false);
    assert.ok(skippedProof.diagnostics.some((d) => d.code === "BW_MODEL_NATIVE_PROOF_MISSING"));
    assert.ok(skippedProof.evidence.every((ev) => ev.verdict === "missing"));

    // Case D: missing blood binary path also emits BW_MODEL_NATIVE_PROOF_MISSING
    const missingBin = generateAndRunBloodWorkflowProof(graph, {
      bloodBin: "/nonexistent/path/to/blood-v0.0.30",
    });
    assert.equal(missingBin.ok, false);
    assert.equal(missingBin.executed, false);
    assert.ok(missingBin.diagnostics.some((d) => d.code === "BW_MODEL_NATIVE_PROOF_MISSING"));
  });

  it("7. supports custom hand-authored generic workflows with ambiguous outcomes alongside the reference allocation fixture", () => {
    const baseCustom = {
      schema_version: 1,
      kind: "FabricGraph",
      graph_id: "tiny-escrow-capture",
      fabric: { name: "tiny-escrow", version: "2.2.0", profile: "verified", tenant_key: "tenant_id" },
      services: [{ name: "escrow_coord" }, { name: "ledger_svc" }],
      edges: [{ from: "escrow_coord", to: "ledger_svc", via: "rpc", scopes: ["read_only", "mutating"] }],
      operations: [
        { service: "ledger_svc", route_id: "capture", tier: "mutating", outcomes: ["captured", "declined"] },
        { service: "ledger_svc", route_id: "status", tier: "read_only", outcomes: ["captured", "declined"] },
      ],
      workflows: [
        {
          id: "capture_flow",
          service: "escrow_coord",
          initial: "init",
          key: ["tenant_id", "request_id"],
          terminal: ["captured", "declined"],
          recovery: "manual_review",
          max_mutating_attempts: 2,
          max_lookup_attempts: 2,
          transitions: [
            {
              id: "capture",
              from: "init",
              call: "ledger_svc.capture",
              outcomes: { captured: "captured", declined: "declined", unknown: "checking" },
            },
            {
              id: "check_status",
              from: "checking",
              call: "ledger_svc.status",
              outcomes: { captured: "captured", declined: "declined", unknown: "manual_review" },
            },
          ],
        },
      ],
      effects: [],
    };
    const customGraph = validateFabricGraph({
      ...baseCustom,
      graph_digest: computeContractDigest(baseCustom),
    });

    const res = exploreWorkflowModel(customGraph, null, { runId: "run_custom_escrow" });
    assert.equal(res.ok, true, `Custom workflow failed: ${JSON.stringify(res.diagnostics)}`);
    assert.equal(res.verdict, "pass");
    assert.equal(res.transition_coverage, 2);
    assert.equal(res.total_transitions, 2);
    assert.equal(res.native_proof.ok, true);
    assert.ok(res.native_proof.breaksCaught >= 3);
  });

  it("8. guarantees byte-for-byte deterministic BFS outputs and catches broken workflow transition tables (outgoing terminal edge & unsafe uncertain lookup)", () => {
    const graph = validateFabricGraph(samples.FabricGraph.valid);
    const plan = buildFullAllocationPlan(graph.graph_digest);

    const runA = exploreWorkflowModel(graph, plan, { runId: "run_det_01" });
    const runB = exploreWorkflowModel(graph, plan, { runId: "run_det_01" });
    assert.equal(canonicalJson(runA), canonicalJson(runB));

    // Broken workflow graph A: lookup maps unknown -> rejected during uncertain write (violates ALLOC-05)
    const unsafeLookupRaw = structuredClone(samples.FabricGraph.valid);
    unsafeLookupRaw.workflows[0].transitions[3].outcomes.unknown = "rejected";
    unsafeLookupRaw.graph_digest = computeContractDigest(unsafeLookupRaw);
    const unsafeLookupRes = exploreWorkflowModel(unsafeLookupRaw, null, { skipNativeProof: true });
    assert.equal(unsafeLookupRes.verdict, "fail");
    assert.equal(unsafeLookupRes.counterexample?.rule_id, "ALLOC-05");
    assert.equal(unsafeLookupRes.counterexample?.depth, 2);

    // Broken workflow graph B: illegal outgoing transition declared from terminal `committed` -> `released` (violates ALLOC-02)
    const leakyTerminalRaw = structuredClone(samples.FabricGraph.valid);
    leakyTerminalRaw.workflows[0].transitions.push({
      id: "illegal_post_commit_release",
      from: "committed",
      call: "resource.release",
      outcomes: { ok: "released", unknown: "reconciling" },
    });
    leakyTerminalRaw.graph_digest = computeContractDigest(leakyTerminalRaw);
    const leakyTerminalRes = exploreWorkflowModel(leakyTerminalRaw, null, { skipNativeProof: true });
    assert.equal(leakyTerminalRes.verdict, "fail");
    assert.equal(leakyTerminalRes.counterexample?.rule_id, "ALLOC-02");
    assert.equal(leakyTerminalRes.counterexample?.depth, 3);
  });
});
