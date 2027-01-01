/**
 * BloodWorker 2.2 · Bounded Workflow Model Explorer, Blood `pkg/verify` Proof Generator,
 * and Deterministic Schedule Replay Oracle (`BW-022` Draft 3 §§2, 3.3, 6.1, 6.3, 7 T04–T07).
 *
 * Emits two synchronized outputs from one normalized `FabricGraph`:
 *   1. Generated native Blood v0.0.30 `pkg/verify` formal model & `verify.breaks` mutation proof,
 *      compiled and executed offline via `blood test`.
 *   2. Deterministic breadth-first search (BFS) state explorer with stable lexicographic
 *      successor ordering, shortest counterexample extraction, budget completeness detection
 *      (`T07`), canonical `Scenario` schedule serialization, `Evidence` generation, and
 *      deterministic reference replay (`replayModelScenario`) for host-model comparison.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generatePackageLockBlood } from "../codegen-blood.mjs";
import { injectHermeticToolchainEnv, isExecutableFile, resolveBloodBin } from "../doctor.mjs";
import { BLOOD_VERSION } from "../version.mjs";
import {
  BW22_SCHEMA_VERSION,
  Bw22ContractError,
  canonicalJson,
  sortBw22Diagnostics,
  validateDiagnostic,
  validateEvidence,
  validateFabricGraph,
  validateObligationPlan,
  validateScenario,
} from "./contracts.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

export const DEFAULT_MODEL_BOUNDS = Object.freeze({
  callers: 2,
  tenants: 2,
  max_deliveries: 2,
  restarts: 1,
  lost_responses: 1,
  max_transitions: 16,
  capacity: 1,
  max_states: 25000,
});

export const ALLOC_FAULT_MUTANTS = Object.freeze([
  "ALLOC-01",
  "ALLOC-02",
  "ALLOC-03",
  "ALLOC-04",
  "ALLOC-05",
  "ALLOC-06",
]);

const DEFAULT_ALLOCATION_OBLIGATIONS = Object.freeze([
  { rule_id: "ALLOC-01", oracle: "single_commit", evidence_types: ["bounded_model"] },
  { rule_id: "ALLOC-02", oracle: "commit_release_exclusivity", evidence_types: ["bounded_model"] },
  { rule_id: "ALLOC-03", oracle: "committed_reply_persisted", evidence_types: ["bounded_model"] },
  { rule_id: "ALLOC-04", oracle: "tenant_key_isolation", evidence_types: ["bounded_model"] },
  { rule_id: "ALLOC-05", oracle: "exhausted_uncertain_reaches_review", evidence_types: ["bounded_model"] },
  { rule_id: "ALLOC-06", oracle: "atomic_capacity_reservation", evidence_types: ["bounded_model"] },
]);

/**
 * Sanitizes an arbitrary identifier into a snake_case Blood v0.0.30 identifier.
 * @param {string} raw
 * @returns {string}
 */
function sanitizeBloodIdent(raw) {
  const cleaned = String(raw || "item")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "item";
  return /^[0-9]/.test(cleaned) ? `s_${cleaned}` : cleaned;
}

/**
 * Sanitizes an arbitrary identifier into a PascalCase Blood v0.0.30 type/variant identifier.
 * @param {string} raw
 * @returns {string}
 */
function toPascalIdent(raw) {
  const parts = sanitizeBloodIdent(raw).split("_").filter(Boolean);
  const joined = parts.map((p) => p[0].toUpperCase() + p.slice(1)).join("");
  if (!joined) return "Item";
  return /^[0-9]/.test(joined) ? `V${joined}` : joined;
}

/**
 * Normalizes model exploration bounds against `DEFAULT_MODEL_BOUNDS`.
 * @param {Record<string, any> | null | undefined} rawBounds
 * @returns {{
 *   callers: number,
 *   tenants: number,
 *   max_deliveries: number,
 *   restarts: number,
 *   lost_responses: number,
 *   max_transitions: number,
 *   capacity: number,
 *   max_states: number
 * }}
 */
export function normalizeModelBounds(rawBounds) {
  const b = rawBounds && typeof rawBounds === "object" ? rawBounds : {};
  /**
   * @param {any} val
   * @param {number} fallback
   * @param {number} min
   */
  const pickInt = (val, fallback, min) => {
    if (val === undefined || val === null) return fallback;
    const n = Number(val);
    if (!Number.isInteger(n) || n < min) {
      throw new Bw22ContractError("BW_MODEL_BOUNDS_INVALID", `Model bound must be an integer >= ${min} (got ${String(val)})`);
    }
    return n;
  };
  return {
    callers: pickInt(b.callers, DEFAULT_MODEL_BOUNDS.callers, 1),
    tenants: pickInt(b.tenants, DEFAULT_MODEL_BOUNDS.tenants, 1),
    max_deliveries: pickInt(b.max_deliveries, DEFAULT_MODEL_BOUNDS.max_deliveries, 1),
    restarts: pickInt(b.restarts, DEFAULT_MODEL_BOUNDS.restarts, 0),
    lost_responses: pickInt(b.lost_responses, DEFAULT_MODEL_BOUNDS.lost_responses, 0),
    max_transitions: pickInt(b.max_transitions, DEFAULT_MODEL_BOUNDS.max_transitions, 0),
    capacity: pickInt(b.capacity, DEFAULT_MODEL_BOUNDS.capacity, 1),
    max_states: pickInt(b.max_states, DEFAULT_MODEL_BOUNDS.max_states, 1),
  };
}

/**
 * Resolves a default diagnostic source location from a workflow or graph.
 * @param {Record<string, any>} wf
 * @returns {{ file: string, line: number }}
 */
function resolveWorkflowLocation(wf) {
  const loc = wf && typeof wf.location === "object" && wf.location ? wf.location : null;
  if (loc && typeof loc.file === "string" && loc.file.trim() && Number.isInteger(loc.line) && loc.line >= 1) {
    return { file: loc.file.trim(), line: loc.line };
  }
  return { file: "fabric.blood", line: 1 };
}

/**
 * Builds an index of declared operations keyed by `"<service>.<route_id>"`.
 * @param {Record<string, any>} graph
 * @returns {Map<string, Record<string, any>>}
 */
function buildOperationMap(graph) {
  const map = new Map();
  for (const op of graph.operations || []) {
    if (op && typeof op.service === "string" && typeof op.route_id === "string") {
      map.set(`${op.service}.${op.route_id}`, op);
    }
  }
  return map;
}

/**
 * Extracts normalized workflow descriptor metadata from a `FabricGraph` workflow entry.
 * @param {Record<string, any>} wf
 * @param {Map<string, Record<string, any>>} opByCall
 */
function extractWorkflowSpec(wf, opByCall) {
  const initial = typeof wf.initial === "string" && wf.initial.trim() ? wf.initial.trim() : "pending";
  const terminalList = Array.isArray(wf.terminal)
    ? wf.terminal.filter((s) => typeof s === "string" && s.trim()).map((s) => s.trim())
    : ["committed", "released", "rejected"];
  const recovery = typeof wf.recovery === "string" && wf.recovery.trim() ? wf.recovery.trim() : "review";
  const maxMutating =
    Number.isInteger(wf.max_mutating_attempts) && wf.max_mutating_attempts >= 1 ? wf.max_mutating_attempts : 3;
  const maxLookup =
    Number.isInteger(wf.max_lookup_attempts) && wf.max_lookup_attempts >= 1 ? wf.max_lookup_attempts : 2;

  const stateOrder = [];
  /** @param {string} st */
  const addState = (st) => {
    if (st && !stateOrder.includes(st)) stateOrder.push(st);
  };
  addState(initial);
  const rawTransitions = Array.isArray(wf.transitions) ? wf.transitions : [];
  for (const tr of rawTransitions) {
    if (typeof tr.from === "string") addState(tr.from.trim());
    for (const target of Object.values(tr.outcomes || {})) {
      if (typeof target === "string") addState(target.trim());
    }
  }
  for (const term of terminalList) addState(term);
  addState(recovery);

  const transitions = rawTransitions.map((tr, idx) => {
    const op = opByCall.get(tr.call);
    const tier = op && typeof op.tier === "string" ? op.tier : "mutating";
    const isLookup = tier === "read_only" || tr.id === "lookup";
    const routeId = op && typeof op.route_id === "string" ? op.route_id : String(tr.call || "").split(".")[1] || tr.id;
    /** @type {Record<string, string>} */
    const outcomes = {};
    for (const k of Object.keys(tr.outcomes || {}).sort()) {
      outcomes[k] = String(tr.outcomes[k]);
    }
    return {
      index: idx,
      id: String(tr.id || `tr_${idx}`),
      from: String(tr.from),
      call: String(tr.call),
      route_id: routeId,
      tier,
      is_lookup: isLookup,
      outcomes,
    };
  });

  return {
    id: String(wf.id || "workflow"),
    service: String(wf.service || "coordinator"),
    initial,
    terminal: terminalList,
    terminalSet: new Set(terminalList),
    recovery,
    max_mutating_attempts: maxMutating,
    max_lookup_attempts: maxLookup,
    states: stateOrder,
    transitions,
    location: resolveWorkflowLocation(wf),
  };
}

/**
 * Generates a complete, self-contained Blood v0.0.30 `pkg/verify` formal model test module
 * directly from `graph.workflows` (§3.3 "Two outputs from one graph").
 *
 * Uses `verify.Model` + `verify.spec(...).try_explore(...)`, `verify.check(...)`, and
 * pinned `verify.breaks(..., .{ op: .Some(...) }).assert_caught()` mutation gates for:
 *   - Legal workflow transition steps and state encoding
 *   - Terminal-state immutability and `committed` / `released` mutual exclusion
 *   - Decreasing persisted mutating & lookup attempt budgets routing overflow to `review` (never `committed`)
 *   - Single-commit idempotency
 *
 * @param {Record<string, any>} graph
 * @returns {string}
 */
export function generateBloodWorkflowProofSource(graph) {
  validateFabricGraph(graph);
  if (!Array.isArray(graph.workflows) || graph.workflows.length === 0) {
    throw new Bw22ContractError("BW_GRAPH_SCHEMA_INVALID", "FabricGraph must declare at least one workflow");
  }
  const opByCall = buildOperationMap(graph);
  const blocks = [
    "namespace bw22_workflow_model",
    "",
    "// Auto-generated BloodWorker 2.2 formal workflow model from normalized FabricGraph.",
    `// graph_id: ${String(graph.graph_id)} | graph_digest: ${String(graph.graph_digest)}`,
    "",
  ];

  for (let wIdx = 0; wIdx < graph.workflows.length; wIdx++) {
    const wf = extractWorkflowSpec(graph.workflows[wIdx], opByCall);
    const wfSlug = `${sanitizeBloodIdent(wf.id)}_${wIdx}`;
    const wfPascal = `${toPascalIdent(wf.id)}${wIdx}`;
    const stateIdxMap = new Map();
    wf.states.forEach((st, idx) => {
      stateIdxMap.set(st, idx);
    });

    const initialIdx = stateIdxMap.get(wf.initial) ?? 0;
    const recoveryIdx = stateIdxMap.get(wf.recovery) ?? wf.states.length - 1;
    const committedIdx = stateIdxMap.has("committed")
      ? /** @type {number} */ (stateIdxMap.get("committed"))
      : wf.terminal.length > 0
        ? /** @type {number} */ (stateIdxMap.get(wf.terminal[0]))
        : initialIdx;
    const releasedIdx = stateIdxMap.has("released")
      ? /** @type {number} */ (stateIdxMap.get("released"))
      : wf.terminal.length > 1
        ? /** @type {number} */ (stateIdxMap.get(wf.terminal[1]))
        : -1;

    // Emit state integer constants
    for (const [stName, idx] of stateIdxMap.entries()) {
      const cName = `ST_${wfSlug.toUpperCase()}_${sanitizeBloodIdent(stName).toUpperCase()}`;
      blocks.push(`priv const ${cName}: u8 = ${idx}u8`);
    }
    const maxMutConst = `MAX_MUT_${wfSlug.toUpperCase()}`;
    const maxLookConst = `MAX_LOOK_${wfSlug.toUpperCase()}`;
    blocks.push(`priv const ${maxMutConst}: u8 = ${wf.max_mutating_attempts}u8`);
    blocks.push(`priv const ${maxLookConst}: u8 = ${wf.max_lookup_attempts}u8`);
    blocks.push("");

    const termChecks = wf.terminal.map((t) => `st == ${stateIdxMap.get(t)}u8`);
    blocks.push(`priv fn is_terminal_${wfSlug}(st: u8) -> bool {`);
    blocks.push(`    ${termChecks.length > 0 ? termChecks.join(" || ") : "false"}`);
    blocks.push("}");
    blocks.push("");

    // Collect every declared (transition, outcome -> target) edge
    /** @type {Array<{ variant: string, tr: ReturnType<typeof extractWorkflowSpec>["transitions"][number], outcome: string, fromIdx: number, toIdx: number }>} */
    const edges = [];
    for (const tr of wf.transitions) {
      const fromIdx = stateIdxMap.get(tr.from) ?? 0;
      for (const [outcome, target] of Object.entries(tr.outcomes)) {
        const toIdx = stateIdxMap.get(target) ?? recoveryIdx;
        const variant = `Tr${toPascalIdent(tr.id)}Out${toPascalIdent(outcome)}`;
        edges.push({ variant, tr, outcome, fromIdx, toIdx });
      }
    }

    const stateType = `${wfPascal}State`;
    const actionType = `${wfPascal}Action`;
    const modelType = `${wfPascal}Model`;

    blocks.push("@derive(Copy, Eq, Hash)");
    blocks.push(`priv struct ${stateType} {`);
    blocks.push("    state: u8");
    blocks.push("    mutating_attempts: u8");
    blocks.push("    lookup_attempts: u8");
    blocks.push("    commits: u8");
    blocks.push("    saw_committed: bool");
    blocks.push("    saw_released: bool");
    blocks.push("    terminal_mask: u16");
    blocks.push("    terminal_exit_violation: bool");
    blocks.push("    budget_to_commit_violation: bool");
    blocks.push("}");
    blocks.push("");

    blocks.push("@derive(Copy, Eq, Hash)");
    blocks.push(`priv enum ${actionType} {`);
    for (const e of edges) {
      blocks.push(`    ${e.variant}`);
    }
    blocks.push("    RestartDuringMutating");
    blocks.push("    RestartDuringLookup");
    blocks.push("    DuplicateCommitReplay");
    blocks.push("    LateTerminalMutation");
    blocks.push("}");
    blocks.push("");

    blocks.push("@derive(Copy)");
    blocks.push(`priv struct ${modelType} {`);
    blocks.push("    enforce_terminal_lock: bool");
    blocks.push("    enforce_mutating_budget: bool");
    blocks.push("    enforce_lookup_budget: bool");
    blocks.push("    enforce_single_commit: bool");
    blocks.push("}");
    blocks.push("");

    // Mutating & lookup source states for crash-after-counter-increment actions
    const mutatingFromIndices = [
      ...new Set(wf.transitions.filter((t) => !t.is_lookup).map((t) => stateIdxMap.get(t.from) ?? -1)),
    ].filter((idx) => idx >= 0);
    const mutatingFromCond =
      mutatingFromIndices.length > 0 ? mutatingFromIndices.map((i) => `s.state == ${i}u8`).join(" || ") : "false";

    const lookupFromIndices = [
      ...new Set(wf.transitions.filter((t) => t.is_lookup).map((t) => stateIdxMap.get(t.from) ?? -1)),
    ].filter((idx) => idx >= 0);
    const lookupFromCond =
      lookupFromIndices.length > 0 ? lookupFromIndices.map((i) => `s.state == ${i}u8`).join(" || ") : "false";

    blocks.push(`priv fn step_${wfSlug}(m: ${modelType}, s: ${stateType}, a: ${actionType}) -> Option<${stateType}> {`);
    blocks.push("    match a {");

    for (const e of edges) {
      const targetBit = wf.terminalSet.has(wf.states[e.toIdx]) ? 1 << (e.toIdx & 15) : 0;
      const setsCommitted = e.toIdx === committedIdx && wf.terminalSet.has(wf.states[e.toIdx]);
      const setsReleased = releasedIdx >= 0 && e.toIdx === releasedIdx && wf.terminalSet.has(wf.states[e.toIdx]);

      blocks.push(`        .${e.variant} => {`);
      blocks.push(`            if is_terminal_${wfSlug}(s.state) || s.state == ${recoveryIdx}u8 {`);
      blocks.push("                return .None");
      blocks.push("            }");
      blocks.push(`            if s.state != ${e.fromIdx}u8 {`);
      blocks.push("                return .None");
      blocks.push("            }");
      if (e.tr.is_lookup) {
        blocks.push(`            if s.lookup_attempts >= ${maxLookConst} {`);
        blocks.push("                if m.enforce_lookup_budget {");
        blocks.push(`                    return .Some(${stateType} {`);
        blocks.push(`                        state: ${recoveryIdx}u8,`);
        blocks.push("                        mutating_attempts: s.mutating_attempts,");
        blocks.push("                        lookup_attempts: s.lookup_attempts,");
        blocks.push("                        commits: s.commits,");
        blocks.push("                        saw_committed: s.saw_committed,");
        blocks.push("                        saw_released: s.saw_released,");
        blocks.push("                        terminal_mask: s.terminal_mask,");
        blocks.push("                        terminal_exit_violation: s.terminal_exit_violation,");
        blocks.push("                        budget_to_commit_violation: s.budget_to_commit_violation,");
        blocks.push("                    })");
        blocks.push("                }");
        blocks.push(`                return .Some(${stateType} {`);
        blocks.push(`                    state: ${committedIdx}u8,`);
        blocks.push("                    mutating_attempts: s.mutating_attempts,");
        blocks.push("                    lookup_attempts: s.lookup_attempts + 1u8,");
        blocks.push("                    commits: s.commits + 1u8,");
        blocks.push("                    saw_committed: true,");
        blocks.push("                    saw_released: s.saw_released,");
        blocks.push(`                    terminal_mask: s.terminal_mask | ${1 << (committedIdx & 15)}u16,`);
        blocks.push("                    terminal_exit_violation: s.terminal_exit_violation,");
        blocks.push("                    budget_to_commit_violation: true,");
        blocks.push("                })");
        blocks.push("            }");
        blocks.push(`            let next_commits: u8 = ${setsCommitted ? "if s.commits == 0u8 { 1u8 } else { s.commits }" : "s.commits"}`);
        blocks.push(`            .Some(${stateType} {`);
        blocks.push(`                state: ${e.toIdx}u8,`);
        blocks.push("                mutating_attempts: s.mutating_attempts,");
        blocks.push("                lookup_attempts: s.lookup_attempts + 1u8,");
        blocks.push("                commits: next_commits,");
        blocks.push(`                saw_committed: ${setsCommitted ? "true" : "s.saw_committed"},`);
        blocks.push(`                saw_released: ${setsReleased ? "true" : "s.saw_released"},`);
        blocks.push(`                terminal_mask: s.terminal_mask | ${targetBit}u16,`);
        blocks.push("                terminal_exit_violation: s.terminal_exit_violation,");
        blocks.push("                budget_to_commit_violation: s.budget_to_commit_violation,");
        blocks.push("            })");
      } else {
        blocks.push(`            if s.mutating_attempts >= ${maxMutConst} {`);
        blocks.push("                if m.enforce_mutating_budget {");
        blocks.push(`                    return .Some(${stateType} {`);
        blocks.push(`                        state: ${recoveryIdx}u8,`);
        blocks.push("                        mutating_attempts: s.mutating_attempts,");
        blocks.push("                        lookup_attempts: s.lookup_attempts,");
        blocks.push("                        commits: s.commits,");
        blocks.push("                        saw_committed: s.saw_committed,");
        blocks.push("                        saw_released: s.saw_released,");
        blocks.push("                        terminal_mask: s.terminal_mask,");
        blocks.push("                        terminal_exit_violation: s.terminal_exit_violation,");
        blocks.push("                        budget_to_commit_violation: s.budget_to_commit_violation,");
        blocks.push("                    })");
        blocks.push("                }");
        blocks.push(`                return .Some(${stateType} {`);
        blocks.push(`                    state: ${committedIdx}u8,`);
        blocks.push("                    mutating_attempts: s.mutating_attempts + 1u8,");
        blocks.push("                    lookup_attempts: s.lookup_attempts,");
        blocks.push("                    commits: s.commits + 1u8,");
        blocks.push("                    saw_committed: true,");
        blocks.push("                    saw_released: s.saw_released,");
        blocks.push(`                    terminal_mask: s.terminal_mask | ${1 << (committedIdx & 15)}u16,`);
        blocks.push("                    terminal_exit_violation: s.terminal_exit_violation,");
        blocks.push("                    budget_to_commit_violation: true,");
        blocks.push("                })");
        blocks.push("            }");
        blocks.push(`            let next_commits: u8 = ${setsCommitted ? "if s.commits == 0u8 { 1u8 } else { s.commits }" : "s.commits"}`);
        blocks.push(`            .Some(${stateType} {`);
        blocks.push(`                state: ${e.toIdx}u8,`);
        blocks.push("                mutating_attempts: s.mutating_attempts + 1u8,");
        blocks.push("                lookup_attempts: s.lookup_attempts,");
        blocks.push("                commits: next_commits,");
        blocks.push(`                saw_committed: ${setsCommitted ? "true" : "s.saw_committed"},`);
        blocks.push(`                saw_released: ${setsReleased ? "true" : "s.saw_released"},`);
        blocks.push(`                terminal_mask: s.terminal_mask | ${targetBit}u16,`);
        blocks.push("                terminal_exit_violation: s.terminal_exit_violation,");
        blocks.push("                budget_to_commit_violation: s.budget_to_commit_violation,");
        blocks.push("            })");
      }
      blocks.push("        }");
    }

    // RestartDuringMutating: crash/eviction after durable counter increment consumes mutating attempt
    blocks.push("        .RestartDuringMutating => {");
    blocks.push(`            if !(${mutatingFromCond}) {`);
    blocks.push("                return .None");
    blocks.push("            }");
    blocks.push(`            if s.mutating_attempts >= ${maxMutConst} {`);
    blocks.push("                return .None");
    blocks.push("            }");
    blocks.push(`            .Some(${stateType} {`);
    blocks.push("                state: s.state,");
    blocks.push("                mutating_attempts: s.mutating_attempts + 1u8,");
    blocks.push("                lookup_attempts: s.lookup_attempts,");
    blocks.push("                commits: s.commits,");
    blocks.push("                saw_committed: s.saw_committed,");
    blocks.push("                saw_released: s.saw_released,");
    blocks.push("                terminal_mask: s.terminal_mask,");
    blocks.push("                terminal_exit_violation: s.terminal_exit_violation,");
    blocks.push("                budget_to_commit_violation: s.budget_to_commit_violation,");
    blocks.push("            })");
    blocks.push("        }");

    // RestartDuringLookup: consumes a lookup attempt while remaining in reconciliation state
    blocks.push("        .RestartDuringLookup => {");
    blocks.push(`            if !(${lookupFromCond}) {`);
    blocks.push("                return .None");
    blocks.push("            }");
    blocks.push(`            if s.lookup_attempts >= ${maxLookConst} {`);
    blocks.push("                return .None");
    blocks.push("            }");
    blocks.push(`            .Some(${stateType} {`);
    blocks.push("                state: s.state,");
    blocks.push("                mutating_attempts: s.mutating_attempts,");
    blocks.push("                lookup_attempts: s.lookup_attempts + 1u8,");
    blocks.push("                commits: s.commits,");
    blocks.push("                saw_committed: s.saw_committed,");
    blocks.push("                saw_released: s.saw_released,");
    blocks.push("                terminal_mask: s.terminal_mask,");
    blocks.push("                terminal_exit_violation: s.terminal_exit_violation,");
    blocks.push("                budget_to_commit_violation: s.budget_to_commit_violation,");
    blocks.push("            })");
    blocks.push("        }");

    // DuplicateCommitReplay: tests idempotent single-commit protection
    blocks.push("        .DuplicateCommitReplay => {");
    blocks.push(`            if s.state != ${committedIdx}u8 || s.commits == 0u8 {`);
    blocks.push("                return .None");
    blocks.push("            }");
    blocks.push("            if m.enforce_single_commit {");
    blocks.push("                return .Some(s)");
    blocks.push("            }");
    blocks.push("            if s.commits >= 2u8 {");
    blocks.push("                return .None");
    blocks.push("            }");
    blocks.push(`            .Some(${stateType} {`);
    blocks.push("                state: s.state,");
    blocks.push("                mutating_attempts: s.mutating_attempts,");
    blocks.push("                lookup_attempts: s.lookup_attempts,");
    blocks.push("                commits: s.commits + 1u8,");
    blocks.push("                saw_committed: s.saw_committed,");
    blocks.push("                saw_released: s.saw_released,");
    blocks.push("                terminal_mask: s.terminal_mask,");
    blocks.push("                terminal_exit_violation: s.terminal_exit_violation,");
    blocks.push("                budget_to_commit_violation: s.budget_to_commit_violation,");
    blocks.push("            })");
    blocks.push("        }");

    // LateTerminalMutation: tests terminal immutability & committed/released mutual exclusion
    const lateTargetIdx = releasedIdx >= 0 ? releasedIdx : recoveryIdx;
    const lateTargetBit = releasedIdx >= 0 ? 1 << (releasedIdx & 15) : 0;
    blocks.push("        .LateTerminalMutation => {");
    blocks.push(`            if !is_terminal_${wfSlug}(s.state) {`);
    blocks.push("                return .None");
    blocks.push("            }");
    blocks.push("            if m.enforce_terminal_lock || s.terminal_exit_violation {");
    blocks.push("                return .None");
    blocks.push("            }");
    blocks.push(`            .Some(${stateType} {`);
    blocks.push(`                state: ${lateTargetIdx}u8,`);
    blocks.push("                mutating_attempts: s.mutating_attempts,");
    blocks.push("                lookup_attempts: s.lookup_attempts,");
    blocks.push("                commits: s.commits,");
    blocks.push("                saw_committed: s.saw_committed,");
    blocks.push(`                saw_released: ${releasedIdx >= 0 ? "true" : "s.saw_released"},`);
    blocks.push(`                terminal_mask: s.terminal_mask | ${lateTargetBit}u16,`);
    blocks.push("                terminal_exit_violation: true,");
    blocks.push("                budget_to_commit_violation: s.budget_to_commit_violation,");
    blocks.push("            })");
    blocks.push("        }");

    blocks.push("    }");
    blocks.push("}");
    blocks.push("");

    const allVariants = [
      ...edges.map((e) => `.${e.variant}`),
      ".RestartDuringMutating",
      ".RestartDuringLookup",
      ".DuplicateCommitReplay",
      ".LateTerminalMutation",
    ];
    const totalActions = allVariants.length;

    blocks.push(`priv fn action_at_${wfSlug}(idx: u64) -> ${actionType} {`);
    for (let i = 0; i < allVariants.length - 1; i++) {
      blocks.push(`    if idx == ${i}u64 { return ${allVariants[i]} }`);
    }
    blocks.push(`    ${allVariants[allVariants.length - 1]}`);
    blocks.push("}");
    blocks.push("");

    blocks.push(`impl verify.Model<${stateType}, ${actionType}> for ${modelType} {`);
    blocks.push(`    fn init(_m: Self, mut out: Vec<${stateType}>) {`);
    blocks.push(`        out.push(${stateType} {`);
    blocks.push(`            state: ${initialIdx}u8,`);
    blocks.push("            mutating_attempts: 0u8,");
    blocks.push("            lookup_attempts: 0u8,");
    blocks.push("            commits: 0u8,");
    blocks.push("            saw_committed: false,");
    blocks.push("            saw_released: false,");
    blocks.push("            terminal_mask: 0u16,");
    blocks.push("            terminal_exit_violation: false,");
    blocks.push("            budget_to_commit_violation: false,");
    blocks.push("        })");
    blocks.push("    }");
    blocks.push("");
    blocks.push(`    fn actions(m: Self, s: ${stateType}, mut out: Vec<${actionType}>) {`);
    blocks.push(`        let all: [${actionType}; ${totalActions}] = [`);
    for (const v of allVariants) {
      blocks.push(`            ${v},`);
    }
    blocks.push("        ]");
    blocks.push("        for act in all {");
    blocks.push(`            if step_${wfSlug}(m, s, act) is .Some(_) {`);
    blocks.push("                out.push(act)");
    blocks.push("            }");
    blocks.push("        }");
    blocks.push("    }");
    blocks.push("");
    blocks.push(`    fn step(m: Self, s: ${stateType}, a: ${actionType}) -> Option<${stateType}> {`);
    blocks.push(`        step_${wfSlug}(m, s, a)`);
    blocks.push("    }");
    blocks.push("");
    blocks.push(`    fn check(_m: Self, s: ${stateType}, mut broken: Vec<verify.FailureId>) {`);
    blocks.push(
      "        if s.terminal_exit_violation || (s.saw_committed && s.saw_released) || (s.terminal_mask != 0u16 && (s.terminal_mask & (s.terminal_mask - 1u16)) != 0u16) {"
    );
    blocks.push("            broken.push(verify.FailureId.invariant(");
    blocks.push('                "terminal_immutability_and_exclusivity",');
    blocks.push(
      '                verify.FailureKind.Custom("Outgoing transition from terminal state or conflicting terminal outcomes observed"),'
    );
    blocks.push("            ))");
    blocks.push("        }");
    blocks.push(`        if s.mutating_attempts > ${maxMutConst} {`);
    blocks.push("            broken.push(verify.FailureId.invariant(");
    blocks.push('                "mutating_budget_enforced",');
    blocks.push(
      '                verify.FailureKind.Custom("Mutating attempts exceeded max_mutating_attempts instead of routing to review"),'
    );
    blocks.push("            ))");
    blocks.push("        }");
    blocks.push(`        if s.lookup_attempts > ${maxLookConst} {`);
    blocks.push("            broken.push(verify.FailureId.invariant(");
    blocks.push('                "lookup_budget_enforced",');
    blocks.push(
      '                verify.FailureKind.Custom("Lookup attempts exceeded max_lookup_attempts instead of routing to review"),'
    );
    blocks.push("            ))");
    blocks.push("        }");
    blocks.push("        if s.commits > 1u8 {");
    blocks.push("            broken.push(verify.FailureId.invariant(");
    blocks.push('                "single_commit_enforced",');
    blocks.push('                verify.FailureKind.Custom("Duplicate commit bypassed single-commit invariant"),');
    blocks.push("            ))");
    blocks.push("        }");
    blocks.push("    }");
    blocks.push("}");
    blocks.push("");

    blocks.push(
      `test "bw22 workflow ${wfSlug}: pkg/verify model, verify.check, and verify.breaks prove terminal and budget invariants" {`
    );
    blocks.push(`    let sound = ${modelType} {`);
    blocks.push("        enforce_terminal_lock: true,");
    blocks.push("        enforce_mutating_budget: true,");
    blocks.push("        enforce_lookup_budget: true,");
    blocks.push("        enforce_single_commit: true,");
    blocks.push("    }");
    blocks.push(`    let proved = verify.spec<${modelType}, ${stateType}, ${actionType}>(sound)`);
    blocks.push(`        .try_explore(.{ name: "bw22_${wfSlug}_sound" })`);
    blocks.push("    proved.verdict.assert_proved()");
    blocks.push("");
    blocks.push(`    verify.check(.{ name: "bw22_${wfSlug}_pbt_check", seed: 42u64, trials: 64u64 }) { mut t =>`);
    blocks.push(`        let cur = ${stateType} {`);
    blocks.push(`            state: ${initialIdx}u8,`);
    blocks.push("            mutating_attempts: 0u8,");
    blocks.push("            lookup_attempts: 0u8,");
    blocks.push("            commits: 0u8,");
    blocks.push("            saw_committed: false,");
    blocks.push("            saw_released: false,");
    blocks.push("            terminal_mask: 0u16,");
    blocks.push("            terminal_exit_violation: false,");
    blocks.push("            budget_to_commit_violation: false,");
    blocks.push("        }");
    blocks.push("        let ok: bool = true");
    blocks.push("        for _step in 0u64..12u64 {");
    blocks.push(`            let pick = t.uint_span(0u64, ${totalActions - 1}u64)`);
    blocks.push(`            let act = action_at_${wfSlug}(pick)`);
    blocks.push(`            let was_term = is_terminal_${wfSlug}(cur.state) || cur.state == ${recoveryIdx}u8`);
    blocks.push("            let prev_state = cur.state");
    blocks.push(`            if step_${wfSlug}(sound, cur, act) is .Some(nxt) {`);
    blocks.push("                if was_term && nxt.state != prev_state {");
    blocks.push("                    ok = false");
    blocks.push("                }");
    blocks.push(
      `                if nxt.mutating_attempts > ${maxMutConst} || nxt.lookup_attempts > ${maxLookConst} || nxt.commits > 1u8 || (nxt.saw_committed && nxt.saw_released) {`
    );
    blocks.push("                    ok = false");
    blocks.push("                }");
    blocks.push("                cur = nxt");
    blocks.push("            }");
    blocks.push("        }");
    blocks.push("        ok");
    blocks.push("    }.assert_ok()");
    blocks.push("");
    blocks.push(`    let m_term = ${modelType} {`);
    blocks.push("        enforce_terminal_lock: false,");
    blocks.push("        enforce_mutating_budget: true,");
    blocks.push("        enforce_lookup_budget: true,");
    blocks.push("        enforce_single_commit: true,");
    blocks.push("    }");
    blocks.push(
      `    let r_term = verify.spec<${modelType}, ${stateType}, ${actionType}>(m_term).try_explore(.{ name: "mutant_${wfSlug}_terminal" })`
    );
    blocks.push(
      '    verify.breaks("terminal_immutability_and_exclusivity", r_term.verdict, .{ op: .Some("terminal_immutability_and_exclusivity") }).assert_caught()'
    );
    blocks.push("");

    // Assert mutating/lookup/single-commit mutants when operations exist on the workflow
    const hasMutating = wf.transitions.some((t) => !t.is_lookup);
    const hasLookup = wf.transitions.some((t) => t.is_lookup);
    if (hasMutating) {
      blocks.push(`    let m_mut_budget = ${modelType} {`);
      blocks.push("        enforce_terminal_lock: true,");
      blocks.push("        enforce_mutating_budget: false,");
      blocks.push("        enforce_lookup_budget: true,");
      blocks.push("        enforce_single_commit: true,");
      blocks.push("    }");
      blocks.push(
        `    let r_mut_budget = verify.spec<${modelType}, ${stateType}, ${actionType}>(m_mut_budget).try_explore(.{ name: "mutant_${wfSlug}_mut_budget" })`
      );
      blocks.push(
        '    verify.breaks("mutating_budget_enforced", r_mut_budget.verdict, .{ op: .Some("mutating_budget_enforced") }).assert_caught()'
      );
      blocks.push("");
    }
    if (hasLookup) {
      blocks.push(`    let m_look_budget = ${modelType} {`);
      blocks.push("        enforce_terminal_lock: true,");
      blocks.push("        enforce_mutating_budget: true,");
      blocks.push("        enforce_lookup_budget: false,");
      blocks.push("        enforce_single_commit: true,");
      blocks.push("    }");
      blocks.push(
        `    let r_look_budget = verify.spec<${modelType}, ${stateType}, ${actionType}>(m_look_budget).try_explore(.{ name: "mutant_${wfSlug}_look_budget" })`
      );
      blocks.push(
        '    verify.breaks("lookup_budget_enforced", r_look_budget.verdict, .{ op: .Some("lookup_budget_enforced") }).assert_caught()'
      );
      blocks.push("");
    }
    if (wf.terminal.length > 0) {
      blocks.push(`    let m_dup_commit = ${modelType} {`);
      blocks.push("        enforce_terminal_lock: true,");
      blocks.push("        enforce_mutating_budget: true,");
      blocks.push("        enforce_lookup_budget: true,");
      blocks.push("        enforce_single_commit: false,");
      blocks.push("    }");
      blocks.push(
        `    let r_dup_commit = verify.spec<${modelType}, ${stateType}, ${actionType}>(m_dup_commit).try_explore(.{ name: "mutant_${wfSlug}_dup_commit" })`
      );
      blocks.push(
        '    verify.breaks("single_commit_enforced", r_dup_commit.verdict, .{ op: .Some("single_commit_enforced") }).assert_caught()'
      );
    }
    blocks.push("}");
    blocks.push("");
  }

  return blocks.join("\n");
}

/** @type {Map<string, ReturnType<typeof generateAndRunBloodWorkflowProof>>} */
const NATIVE_PROOF_CACHE = new Map();

/**
 * Generates and executes the native Blood v0.0.30 `pkg/verify` workflow proof inside an
 * isolated `os.tmpdir()` workspace using the offline `package.lock` from `tests/v21-do/models/package.lock`.
 *
 * @param {Record<string, any>} graph
 * @param {{
 *   skipNativeProof?: boolean,
 *   noCache?: boolean,
 *   bloodBin?: string,
 *   env?: Record<string, string | undefined>,
 *   timeoutMs?: number,
 *   ruleId?: string | null
 * }} [opts]
 * @returns {{
 *   ok: boolean,
 *   executed: boolean,
 *   passed: number,
 *   failed: number,
 *   breaksCaught: number,
 *   bloodSource: string,
 *   rawOutput: string,
 *   diagnostics: Array<Record<string, any>>
 * }}
 */
export function generateAndRunBloodWorkflowProof(graph, opts = {}) {
  if (
    graph &&
    typeof graph === "object" &&
    !Array.isArray(graph.workflows) &&
    graph.kind !== "FabricGraph" &&
    (graph.graph || graph.fabricGraph)
  ) {
    const bag = graph;
    return generateAndRunBloodWorkflowProof(bag.graph || bag.fabricGraph, { ...bag, ...opts });
  }
  const bloodSource = generateBloodWorkflowProofSource(graph);
  const firstWf = graph.workflows[0] || {};
  const wfLoc = resolveWorkflowLocation(firstWf);
  const wfService = typeof firstWf.service === "string" ? firstWf.service : "coordinator";
  const wfId = typeof firstWf.id === "string" ? firstWf.id : "workflow";
  const ruleId = opts.ruleId !== undefined ? opts.ruleId : "ALLOC-01";
  const expectedBreaksCount = (bloodSource.match(/\.assert_caught\(\)/g) || []).length;

  if (opts.skipNativeProof === true) {
    const diag = validateDiagnostic({
      code: "BW_MODEL_NATIVE_PROOF_MISSING",
      rule_id: ruleId,
      service: wfService,
      operation: wfId,
      location: wfLoc,
      expected: "executed native Blood v0.0.30 pkg/verify workflow proof (passed >= 1, failed === 0)",
      observed: "native Blood pkg/verify proof was skipped (skipNativeProof=true)",
      repair: "Enable native Blood pkg/verify execution and run verification with the pinned blood v0.0.30 compiler.",
      owner: "infra",
      retryable: true,
    });
    return {
      ok: false,
      executed: false,
      passed: 0,
      failed: 0,
      breaksCaught: 0,
      bloodSource,
      rawOutput: "",
      diagnostics: [diag],
    };
  }

  const effectiveEnv = { ...(opts.env || process.env) };
  injectHermeticToolchainEnv(effectiveEnv);

  /** @type {string} */
  let bloodBin = "";
  try {
    bloodBin = opts.bloodBin ? String(opts.bloodBin) : resolveBloodBin(effectiveEnv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const diag = validateDiagnostic({
      code: "BW_MODEL_NATIVE_PROOF_MISSING",
      rule_id: ruleId,
      service: wfService,
      operation: wfId,
      location: wfLoc,
      expected: "installed blood v0.0.30 compiler binary",
      observed: msg,
      repair: "Install the Blood v0.0.30 toolchain (bloodworker doctor --fix) so native pkg/verify proofs can execute.",
      owner: "infra",
      retryable: true,
    });
    return {
      ok: false,
      executed: false,
      passed: 0,
      failed: 0,
      breaksCaught: 0,
      bloodSource,
      rawOutput: msg,
      diagnostics: [diag],
    };
  }

  if (path.isAbsolute(bloodBin) && !isExecutableFile(bloodBin)) {
    const diag = validateDiagnostic({
      code: "BW_MODEL_NATIVE_PROOF_MISSING",
      rule_id: ruleId,
      service: wfService,
      operation: wfId,
      location: wfLoc,
      expected: "executable blood v0.0.30 compiler binary",
      observed: `blood binary not found or not executable at '${bloodBin}'`,
      repair: "Install the Blood v0.0.30 toolchain or configure BLOOD_BIN to point to an executable blood binary.",
      owner: "infra",
      retryable: true,
    });
    return {
      ok: false,
      executed: false,
      passed: 0,
      failed: 0,
      breaksCaught: 0,
      bloodSource,
      rawOutput: "",
      diagnostics: [diag],
    };
  }

  const srcHash = createHash("sha256").update(bloodSource, "utf8").digest("hex");
  const cacheKey = `${String(graph.graph_digest)}::${srcHash}::${bloodBin}`;
  if (!opts.noCache && NATIVE_PROOF_CACHE.has(cacheKey)) {
    const cached = /** @type {ReturnType<typeof generateAndRunBloodWorkflowProof>} */ (NATIVE_PROOF_CACHE.get(cacheKey));
    return {
      ...cached,
      diagnostics: [...cached.diagnostics],
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw22-model-proof-"));
  try {
    const packageBlood = [
      "Package {",
      '    name: "bw22_workflow_model"',
      '    version: "0.1.0"',
      '    test_deps: [Dep { name: "verify", source: .Blood }]',
      "}",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(tmpDir, "package.blood"), packageBlood, "utf8");

    const repoLockCandidate = path.join(REPO_ROOT, "tests", "v21-do", "models", "package.lock");
    if (fs.existsSync(repoLockCandidate)) {
      fs.copyFileSync(repoLockCandidate, path.join(tmpDir, "package.lock"));
    } else {
      fs.writeFileSync(path.join(tmpDir, "package.lock"), generatePackageLockBlood(), "utf8");
    }

    fs.writeFileSync(path.join(tmpDir, "workflow_model_test.blood"), bloodSource, "utf8");

    const res = spawnSync(bloodBin, ["test"], {
      cwd: tmpDir,
      env: effectiveEnv,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: opts.timeoutMs || 30_000,
    });

    const rawOutput = `${res.stdout || ""}\n${res.stderr || ""}`.trim();
    if (res.error) {
      const errCode = /** @type {any} */ (res.error).code;
      const isMissing = errCode === "ENOENT";
      const diag = validateDiagnostic({
        code: isMissing ? "BW_MODEL_NATIVE_PROOF_MISSING" : "BW_MODEL_NATIVE_PROOF_FAILED",
        rule_id: ruleId,
        service: wfService,
        operation: wfId,
        location: wfLoc,
        expected: "blood test exit status 0 with passed >= 1 and failed === 0",
        observed: res.error.message,
        repair: isMissing
          ? "Install the Blood v0.0.30 compiler on PATH or ~/.blood/bin/blood so native pkg/verify proofs run."
          : "Inspect the Blood pkg/verify compiler or test failure output and fix the broken workflow model.",
        owner: isMissing ? "infra" : "implementation",
        retryable: isMissing,
      });
      return {
        ok: false,
        executed: !isMissing,
        passed: 0,
        failed: 0,
        breaksCaught: 0,
        bloodSource,
        rawOutput: rawOutput || res.error.message,
        diagnostics: [diag],
      };
    }

    const passedMatch = /\bpassed=(\d+)/.exec(rawOutput);
    const failedMatch = /\bfailed=(\d+)/.exec(rawOutput);
    const passed = passedMatch ? Number.parseInt(passedMatch[1], 10) : 0;
    const failed = failedMatch ? Number.parseInt(failedMatch[1], 10) : res.status === 0 ? 0 : 1;
    const ok = res.status === 0 && passed >= 1 && failed === 0;

    if (!ok) {
      const diag = validateDiagnostic({
        code: "BW_MODEL_NATIVE_PROOF_FAILED",
        rule_id: ruleId,
        service: wfService,
        operation: wfId,
        location: wfLoc,
        expected: "blood test exit status 0 with passed >= 1 and failed === 0",
        observed: rawOutput.slice(0, 400) || `exit status ${String(res.status)}`,
        repair: "Fix the workflow transition or budget violation reported by Blood pkg/verify and rerun verification.",
        owner: "implementation",
        retryable: false,
      });
      return {
        ok: false,
        executed: true,
        passed,
        failed,
        breaksCaught: 0,
        bloodSource,
        rawOutput,
        diagnostics: [diag],
      };
    }

    const okResult = {
      ok: true,
      executed: true,
      passed,
      failed,
      breaksCaught: expectedBreaksCount,
      bloodSource,
      rawOutput,
      diagnostics: [],
    };
    NATIVE_PROOF_CACHE.set(cacheKey, okResult);
    return okResult;
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Best-effort temp cleanup
    }
  }
}

// ============================================================================
// Shared Workflow Simulation & BFS State Engine
// ============================================================================

/**
 * @typedef {{
 *   tenant_id: string,
 *   request_id: string,
 *   payload_hash: string,
 *   state: string,
 *   result: string,
 *   commits: number,
 *   releases: number,
 *   cross_tenant_collision: boolean
 * }} LedgerRecord
 */

/**
 * @typedef {{
 *   slot_id: string,
 *   tenant_id: string,
 *   request_id: string,
 *   corr_key: string,
 *   primary_payload: string,
 *   deliveries_sent: number,
 *   max_slot_deliveries: number,
 *   allow_conflict_delivery: boolean,
 *   coord_state: string,
 *   mutating_attempts: number,
 *   lookup_attempts: number,
 *   unresolved_intent: string | null,
 *   uncertain_write: boolean,
 *   review_record: { owner: string, reason: string, correlation_key: string } | null,
 *   dropped_review_write: boolean,
 *   unpersisted_success_reply: boolean,
 *   terminal_history: string[],
 *   terminal_mutated_after_final: boolean,
 *   replies: Array<{ delivery: number, payload_hash: string, outcome: string }>
 * }} RequestSlotState
 */

/**
 * @typedef {{
 *   family: string,
 *   capacity_total: number,
 *   capacity_remaining: number,
 *   restarts_used: number,
 *   restarts_budget: number,
 *   lost_responses_used: number,
 *   lost_responses_budget: number,
 *   allow_uncertain_write: boolean,
 *   allow_callee_denied: boolean,
 *   allow_late_release_probe: boolean,
 *   late_release_probed: boolean,
 *   ledger: Record<string, LedgerRecord>,
 *   requests: RequestSlotState[]
 * }} WorkflowSimState
 */

/**
 * Deep-clones a `WorkflowSimState` cleanly without JSON parse overhead.
 * @param {WorkflowSimState} st
 * @returns {WorkflowSimState}
 */
function cloneSimState(st) {
  /** @type {Record<string, LedgerRecord>} */
  const ledger = {};
  for (const k of Object.keys(st.ledger)) {
    const rec = st.ledger[k];
    ledger[k] = { ...rec };
  }
  const requests = st.requests.map((r) => ({
    ...r,
    review_record: r.review_record ? { ...r.review_record } : null,
    terminal_history: [...r.terminal_history],
    replies: r.replies.map((rep) => ({ ...rep })),
  }));
  return {
    ...st,
    ledger,
    requests,
  };
}

/**
 * Computes the resource storage key for `(tenant_id, request_id)` — omitting `tenant_id`
 * when `faultMutant === "ALLOC-04"` to model §2's cross-tenant storage key defect.
 * @param {string} tenantId
 * @param {string} requestId
 * @param {string | null} faultMutant
 * @returns {string}
 */
function resourceStorageKey(tenantId, requestId, faultMutant) {
  if (faultMutant === "ALLOC-04") return requestId;
  return `${tenantId}:${requestId}`;
}

/**
 * Checks whether a single `RequestSlotState` has enabled workflow progress
 * (either nonterminal or an illegal outgoing transition declared from a terminal state).
 * @param {RequestSlotState} req
 * @param {ReturnType<typeof extractWorkflowSpec>} wf
 * @returns {boolean}
 */
function hasDeclaredOutgoingTransition(req, wf) {
  if (req.coord_state === "unstarted" || req.terminal_mutated_after_final) return false;
  return wf.transitions.some((tr) => tr.from === req.coord_state);
}

/**
 * Checks whether a single `RequestSlotState` is currently in a nonterminal active workflow state.
 * @param {RequestSlotState} req
 * @param {ReturnType<typeof extractWorkflowSpec>} wf
 * @returns {boolean}
 */
function isRequestNonterminal(req, wf) {
  if (req.coord_state === "unstarted") return false;
  if (wf.terminalSet.has(req.coord_state)) return false;
  if (req.coord_state === wf.recovery) return false;
  return true;
}

/**
 * Checks whether a `WorkflowSimState` has any active nonterminal workflow request
 * (or an unstarted mandatory primary request).
 * @param {WorkflowSimState} st
 * @param {ReturnType<typeof extractWorkflowSpec>} wf
 * @returns {boolean}
 */
function hasPendingNonterminalPath(st, wf) {
  let anyStarted = false;
  for (const req of st.requests) {
    if (req.coord_state !== "unstarted") anyStarted = true;
    if (isRequestNonterminal(req, wf)) return true;
  }
  return !anyStarted && st.requests.length > 0;
}

/**
 * Produces a deterministic canonical string fingerprint for BFS state deduplication.
 * @param {WorkflowSimState} st
 * @returns {string}
 */
function fingerprintSimState(st) {
  const ledgerKeys = Object.keys(st.ledger).sort();
  const ledgerPart = ledgerKeys
    .map((k) => {
      const e = st.ledger[k];
      return `${k}=[${e.tenant_id},${e.request_id},${e.payload_hash},${e.state},${e.result},${e.commits},${e.releases},${e.cross_tenant_collision ? 1 : 0}]`;
    })
    .join(";");
  const reqPart = st.requests
    .map(
      (r) =>
        `${r.slot_id}:${r.corr_key}:${r.deliveries_sent}:${r.coord_state}:m${r.mutating_attempts}:l${r.lookup_attempts}:i${r.unresolved_intent || "-"}:u${r.uncertain_write ? 1 : 0}:rv${r.review_record ? 1 : 0}:dr${r.dropped_review_write ? 1 : 0}:up${r.unpersisted_success_reply ? 1 : 0}:tm${r.terminal_mutated_after_final ? 1 : 0}:th[${r.terminal_history.join(",")}]:rp[${r.replies.map((x) => `${x.payload_hash}=${x.outcome}`).join(",")}]`
    )
    .join("|");
  return `${st.family}#cap=${st.capacity_remaining}#rst=${st.restarts_used}#lost=${st.lost_responses_used}#lr=${st.late_release_probed ? 1 : 0}#L{${ledgerPart}}#R{${reqPart}}`;
}

/**
 * Records arrival at a terminal or recovery state on a request slot.
 * @param {RequestSlotState} req
 * @param {string} nextState
 * @param {ReturnType<typeof extractWorkflowSpec>} wf
 * @param {string} reviewReason
 * @param {string | null} faultMutant
 */
function finalizeCoordinatorState(req, nextState, wf, reviewReason, faultMutant) {
  const wasTerminal = wf.terminalSet.has(req.coord_state);
  if (wasTerminal && nextState !== req.coord_state) {
    req.terminal_mutated_after_final = true;
  }
  req.coord_state = nextState;
  if (wf.terminalSet.has(nextState) || nextState === wf.recovery) {
    req.unresolved_intent = null;
  }
  if (wf.terminalSet.has(nextState)) {
    if (!req.terminal_history.includes(nextState)) {
      req.terminal_history.push(nextState);
    }
    req.replies.push({
      delivery: req.deliveries_sent,
      payload_hash: req.primary_payload,
      outcome: nextState,
    });
  } else if (nextState === wf.recovery) {
    if (faultMutant === "ALLOC-05") {
      req.dropped_review_write = true;
      req.review_record = null;
    } else if (!req.review_record) {
      req.review_record = {
        owner: "ops_review",
        reason: reviewReason,
        correlation_key: req.corr_key,
      };
    }
    req.replies.push({
      delivery: req.deliveries_sent,
      payload_hash: req.primary_payload,
      outcome: wf.recovery,
    });
  }
}

/**
 * @typedef {{
 *   actionKey: string,
 *   transitionId: string | null,
 *   outcomeBranch: string | null,
 *   event: Record<string, any>,
 *   faultPoint: Record<string, any> | null,
 *   nextState: WorkflowSimState
 * }} BfsSuccessor
 */

/**
 * Applies a single atomic step to a `WorkflowSimState`, returning the new state and transition metadata.
 * Used identically by both BFS exploration and `replayModelScenario`.
 *
 * @param {WorkflowSimState} prevState
 * @param {ReturnType<typeof extractWorkflowSpec>} wf
 * @param {{
 *   kind: "deliver" | "transition" | "restart" | "late_release_probe",
 *   slotIndex: number,
 *   payloadHash?: string,
 *   transitionId?: string,
 *   mode?: "normal" | "callee_denied" | "lost_response" | "uncertain_before_persist" | "restart_during_lookup" | "unpersisted_commit_reply",
 *   explicitOutcome?: string
 * }} cmd
 * @param {string | null} faultMutant
 * @returns {{
 *   nextState: WorkflowSimState,
 *   transitionId: string | null,
 *   outcomeBranch: string | null,
 *   faultPoint: Record<string, any> | null
 * } | null}
 */
function applyAtomicStep(prevState, wf, cmd, faultMutant) {
  const st = cloneSimState(prevState);
  const req = st.requests[cmd.slotIndex];
  if (!req) return null;
  const storageKey = resourceStorageKey(req.tenant_id, req.request_id, faultMutant);

  if (cmd.kind === "deliver") {
    const payload = cmd.payloadHash || req.primary_payload;
    if (req.deliveries_sent >= req.max_slot_deliveries) return null;

    // Initial delivery
    if (req.deliveries_sent === 0) {
      req.deliveries_sent = 1;
      req.coord_state = wf.initial;
      return { nextState: st, transitionId: null, outcomeBranch: null, faultPoint: null };
    }

    // Duplicate or conflicting delivery on same (tenant_id, request_id)
    req.deliveries_sent += 1;
    const existing = st.ledger[storageKey];
    if (payload !== req.primary_payload || (existing && existing.payload_hash !== payload)) {
      // Conflicting input for same key: reject without mutating durable state
      req.replies.push({
        delivery: req.deliveries_sent,
        payload_hash: payload,
        outcome: "conflict",
      });
      return { nextState: st, transitionId: null, outcomeBranch: null, faultPoint: null };
    }

    // Identical payload duplicate delivery
    if (faultMutant === "ALLOC-01" && existing && existing.state === "committed") {
      // Defect ALLOC-01: bypass duplicate suppression and conditional write
      existing.commits += 1;
      req.replies.push({
        delivery: req.deliveries_sent,
        payload_hash: payload,
        outcome: "committed",
      });
      return { nextState: st, transitionId: "commit", outcomeBranch: "commit:ok", faultPoint: null };
    }

    const replayOutcome = existing ? existing.state : req.coord_state;
    req.replies.push({
      delivery: req.deliveries_sent,
      payload_hash: payload,
      outcome: replayOutcome,
    });
    return { nextState: st, transitionId: null, outcomeBranch: null, faultPoint: null };
  }

  if (cmd.kind === "restart") {
    if (st.restarts_used >= st.restarts_budget) return null;
    if (!isRequestNonterminal(req, wf)) return null;
    st.restarts_used += 1;
    // On restart, any unresolved durable intent enters reconciliation if workflow has reconciling state
    if (req.unresolved_intent && wf.states.includes("reconciling")) {
      req.coord_state = "reconciling";
    }
    return {
      nextState: st,
      transitionId: null,
      outcomeBranch: null,
      faultPoint: {
        after_transition: req.unresolved_intent || "restart",
        target_key: req.corr_key,
        fault: "restart",
      },
    };
  }

  if (cmd.kind === "late_release_probe") {
    if (st.late_release_probed) return null;
    const existing = st.ledger[storageKey];
    if (!existing || existing.state !== "committed" || req.coord_state !== "committed") return null;
    st.late_release_probed = true;
    if (faultMutant === "ALLOC-02") {
      // Defect ALLOC-02: permit late release to reverse a final committed decision
      existing.state = "released";
      existing.result = "ok";
      existing.releases += 1;
      st.capacity_remaining = Math.min(st.capacity_total, st.capacity_remaining + 1);
      finalizeCoordinatorState(req, "released", wf, "late_release_after_commit", faultMutant);
      return {
        nextState: st,
        transitionId: "release",
        outcomeBranch: "release:ok",
        faultPoint: { after_transition: "commit", target_key: req.corr_key, fault: "late_release_after_commit" },
      };
    }
    // Sound model: conditional state transition rejects late release on committed key (no-op)
    return { nextState: st, transitionId: null, outcomeBranch: null, faultPoint: null };
  }

  if (cmd.kind === "transition") {
    if (!isRequestNonterminal(req, wf) && !hasDeclaredOutgoingTransition(req, wf)) return null;
    const tr = wf.transitions.find((t) => t.id === cmd.transitionId && t.from === req.coord_state);
    if (!tr) return null;

    // 1. Check decreasing persisted attempt budgets BEFORE dispatch (§2)
    if (tr.is_lookup) {
      if (req.lookup_attempts >= wf.max_lookup_attempts) {
        finalizeCoordinatorState(req, wf.recovery, wf, "max_lookup_attempts_exhausted", faultMutant);
        return { nextState: st, transitionId: null, outcomeBranch: null, faultPoint: null };
      }
    } else if (req.mutating_attempts >= wf.max_mutating_attempts) {
      finalizeCoordinatorState(req, wf.recovery, wf, "max_mutating_attempts_exhausted", faultMutant);
      return { nextState: st, transitionId: null, outcomeBranch: null, faultPoint: null };
    }

    // 2. Persist intent & atomically increment counter BEFORE outbound RPC call
    if (tr.is_lookup) {
      req.lookup_attempts += 1;
    } else {
      req.mutating_attempts += 1;
    }
    req.unresolved_intent = tr.id;

    const mode = cmd.mode || "normal";

    // Restart during lookup consumes the persisted lookup attempt before receiving an outcome
    if (tr.is_lookup && mode === "restart_during_lookup") {
      if (st.restarts_used >= st.restarts_budget) return null;
      st.restarts_used += 1;
      return {
        nextState: st,
        transitionId: tr.id,
        outcomeBranch: null,
        faultPoint: {
          on_transition: tr.id,
          target_key: req.corr_key,
          fault: "restart_during_lookup",
        },
      };
    }

    // Uncertain write before resource persistence (network/timeout drop prior to callee write)
    if (!tr.is_lookup && mode === "uncertain_before_persist") {
      if (!Object.prototype.hasOwnProperty.call(tr.outcomes, "unknown")) return null;
      req.uncertain_write = true;
      const nextCoord = tr.outcomes.unknown;
      finalizeCoordinatorState(req, nextCoord, wf, "uncertain_write", faultMutant);
      return {
        nextState: st,
        transitionId: tr.id,
        outcomeBranch: `${tr.id}:unknown`,
        faultPoint: {
          on_transition: tr.id,
          target_key: req.corr_key,
          fault: "uncertain_write_before_persist",
        },
      };
    }

    // Defect ALLOC-03: respond with success before durable commit persistence
    if (!tr.is_lookup && tr.route_id === "commit" && mode === "unpersisted_commit_reply") {
      if (faultMutant !== "ALLOC-03" || !Object.prototype.hasOwnProperty.call(tr.outcomes, "ok")) return null;
      req.unpersisted_success_reply = true;
      finalizeCoordinatorState(req, tr.outcomes.ok, wf, "unpersisted_commit", faultMutant);
      return {
        nextState: st,
        transitionId: tr.id,
        outcomeBranch: `${tr.id}:ok`,
        faultPoint: {
          on_transition: tr.id,
          target_key: req.corr_key,
          fault: "respond_before_persistence",
        },
      };
    }

    // 3. Execute authoritative callee operation against durable resource ledger
    let calleeOutcome = cmd.explicitOutcome || "ok";
    const existing = st.ledger[storageKey];

    if (existing && existing.tenant_id !== req.tenant_id) {
      // Cross-tenant storage collision (occurs when ALLOC-04 omits tenant_id from storage key)
      existing.cross_tenant_collision = true;
    }

    if (tr.route_id === "reserve") {
      if (existing && existing.tenant_id === req.tenant_id && existing.payload_hash === req.primary_payload) {
        calleeOutcome = existing.result === "ok" ? "ok" : "denied";
      } else if (existing && existing.tenant_id !== req.tenant_id) {
        // Collided with another tenant's entry
        calleeOutcome = Object.prototype.hasOwnProperty.call(tr.outcomes, "denied") ? "denied" : "ok";
      } else {
        const anotherHeld = Object.values(st.ledger).some((rec) => rec.state === "held" || rec.state === "committed");
        const canReserve =
          st.capacity_remaining >= 1 || (faultMutant === "ALLOC-06" && anotherHeld);
        if (canReserve && mode !== "callee_denied") {
          st.capacity_remaining = st.capacity_remaining - 1;
          st.ledger[storageKey] = {
            tenant_id: req.tenant_id,
            request_id: req.request_id,
            payload_hash: req.primary_payload,
            state: "held",
            result: "ok",
            commits: 0,
            releases: 0,
            cross_tenant_collision: Boolean(existing && existing.tenant_id !== req.tenant_id),
          };
          calleeOutcome = "ok";
        } else {
          st.ledger[storageKey] = {
            tenant_id: req.tenant_id,
            request_id: req.request_id,
            payload_hash: req.primary_payload,
            state: "rejected",
            result: "denied",
            commits: 0,
            releases: 0,
            cross_tenant_collision: Boolean(existing && existing.tenant_id !== req.tenant_id),
          };
          calleeOutcome = Object.prototype.hasOwnProperty.call(tr.outcomes, "denied") ? "denied" : "unknown";
        }
      }
    } else if (tr.route_id === "commit") {
      if (mode === "callee_denied" && Object.prototype.hasOwnProperty.call(tr.outcomes, "denied")) {
        calleeOutcome = "denied";
      } else if (!existing) {
        calleeOutcome = Object.prototype.hasOwnProperty.call(tr.outcomes, "denied") ? "denied" : "unknown";
      } else if (existing.state === "committed") {
        if (faultMutant === "ALLOC-01") {
          existing.commits += 1;
        }
        calleeOutcome = "ok";
      } else if (existing.state === "held") {
        existing.state = "committed";
        existing.result = "ok";
        existing.commits += 1;
        calleeOutcome = "ok";
      } else {
        calleeOutcome = Object.prototype.hasOwnProperty.call(tr.outcomes, "denied") ? "denied" : "unknown";
      }
    } else if (tr.route_id === "release") {
      if (!existing) {
        calleeOutcome = "ok";
      } else if (existing.state === "held") {
        existing.state = "released";
        existing.result = "ok";
        existing.releases += 1;
        st.capacity_remaining = Math.min(st.capacity_total, st.capacity_remaining + 1);
        calleeOutcome = "ok";
      } else if (existing.state === "released") {
        calleeOutcome = "ok";
      } else if (existing.state === "committed") {
        if (faultMutant === "ALLOC-02") {
          existing.state = "released";
          existing.result = "ok";
          existing.releases += 1;
          st.capacity_remaining = Math.min(st.capacity_total, st.capacity_remaining + 1);
          calleeOutcome = "ok";
        } else {
          calleeOutcome = "unknown";
        }
      } else {
        calleeOutcome = "ok";
      }
    } else if (tr.is_lookup || tr.route_id === "lookup") {
      if (!existing) {
        // Absence during an uncertain write MUST route to review ("unknown"), never confirmed rejection (§2)
        calleeOutcome = "unknown";
      } else if (Object.prototype.hasOwnProperty.call(tr.outcomes, existing.state)) {
        calleeOutcome = existing.state;
      } else {
        calleeOutcome = "unknown";
      }
    } else {
      // Generic workflow operation (custom non-allocation routes)
      if (!Object.prototype.hasOwnProperty.call(tr.outcomes, calleeOutcome)) {
        const nonUnknown = Object.keys(tr.outcomes).filter((k) => k !== "unknown");
        calleeOutcome = nonUnknown[0] || "unknown";
      }
      const nextTargetPreview = tr.outcomes[calleeOutcome];
      if (!tr.is_lookup) {
        const prevCommits = existing ? existing.commits : 0;
        const prevReleases = existing ? existing.releases : 0;
        const isCommitTarget = nextTargetPreview === "committed";
        const isReleaseTarget = nextTargetPreview === "released";
        st.ledger[storageKey] = {
          tenant_id: req.tenant_id,
          request_id: req.request_id,
          payload_hash: req.primary_payload,
          state: nextTargetPreview,
          result: calleeOutcome,
          commits: isCommitTarget ? (prevCommits === 0 || faultMutant === "ALLOC-01" ? prevCommits + 1 : prevCommits) : prevCommits,
          releases: isReleaseTarget ? prevReleases + 1 : prevReleases,
          cross_tenant_collision: Boolean(existing && existing.tenant_id !== req.tenant_id),
        };
      }
    }

    // 4. Optional lost response fault AFTER callee durable persistence
    let observedOutcome = calleeOutcome;
    /** @type {Record<string, any> | null} */
    let faultPoint = null;
    if (mode === "lost_response") {
      if (st.lost_responses_used >= st.lost_responses_budget) return null;
      if (!Object.prototype.hasOwnProperty.call(tr.outcomes, "unknown")) return null;
      st.lost_responses_used += 1;
      observedOutcome = "unknown";
      faultPoint = {
        after_transition: tr.id,
        target_key: req.corr_key,
        fault: `lost_response_after_${tr.id}`,
      };
    } else if (mode === "callee_denied") {
      faultPoint = {
        on_transition: tr.id,
        target_key: req.corr_key,
        fault: "callee_denied",
      };
    }

    if (!Object.prototype.hasOwnProperty.call(tr.outcomes, observedOutcome)) {
      observedOutcome = "unknown";
    }
    const nextCoordState = tr.outcomes[observedOutcome];
    const reviewReason =
      tr.is_lookup && observedOutcome === "unknown"
        ? "uncertain_write_lookup_unknown"
        : `${tr.id}_${observedOutcome}`;
    finalizeCoordinatorState(req, nextCoordState, wf, reviewReason, faultMutant);

    return {
      nextState: st,
      transitionId: tr.id,
      outcomeBranch: `${tr.id}:${observedOutcome}`,
      faultPoint,
    };
  }

  return null;
}

/**
 * Evaluates all `ALLOC-01..ALLOC-06` and generic workflow transition/terminal/budget invariants
 * against a `WorkflowSimState`. Returns `null` when sound, or the violated rule details.
 *
 * @param {WorkflowSimState} st
 * @param {ReturnType<typeof extractWorkflowSpec>} wf
 * @param {string | null} faultMutant
 * @returns {{ rule_id: string, oracle: string, reason: string } | null}
 */
function checkSimStateInvariants(st, wf, faultMutant) {
  // ALLOC-04: Equal request IDs in different tenants remain independent
  for (const rec of Object.values(st.ledger)) {
    if (rec.cross_tenant_collision) {
      return {
        rule_id: "ALLOC-04",
        oracle: "tenant_key_isolation",
        reason: `Cross-tenant storage collision on request_id '${rec.request_id}' omitted tenant isolation`,
      };
    }
  }

  // ALLOC-01: At most one durable commit per tenant and request
  for (const [k, rec] of Object.entries(st.ledger)) {
    if (rec.commits > 1) {
      return {
        rule_id: "ALLOC-01",
        oracle: "single_commit",
        reason: `Key '${k}' recorded ${rec.commits} durable commits (expected <= 1)`,
      };
    }
  }

  // ALLOC-02: Committed and released never both occur for a key + terminal immutability
  for (const [k, rec] of Object.entries(st.ledger)) {
    if (rec.commits > 0 && rec.releases > 0) {
      return {
        rule_id: "ALLOC-02",
        oracle: "commit_release_exclusivity",
        reason: `Key '${k}' recorded both durable commit (${rec.commits}) and release (${rec.releases})`,
      };
    }
  }
  for (const req of st.requests) {
    if (req.terminal_mutated_after_final || req.terminal_history.length > 1) {
      return {
        rule_id: "ALLOC-02",
        oracle: "commit_release_exclusivity",
        reason: `Coordinator key '${req.corr_key}' mutated after reaching terminal decision (${req.terminal_history.join(" -> ")})`,
      };
    }
  }

  // ALLOC-03: A success ("committed") response has a matching durable commit
  for (const req of st.requests) {
    const sawCommitReply = req.replies.some((r) => r.outcome === "committed");
    if (sawCommitReply || req.unpersisted_success_reply) {
      const storageKey = resourceStorageKey(req.tenant_id, req.request_id, faultMutant);
      const rec = st.ledger[storageKey];
      if (!rec || rec.commits < 1 || rec.state !== "committed" || req.unpersisted_success_reply) {
        return {
          rule_id: "ALLOC-03",
          oracle: "committed_reply_persisted",
          reason: `Key '${req.corr_key}' emitted a committed success response without a matching durable commit`,
        };
      }
    }
  }

  // ALLOC-05: Exhausted / unresolved uncertain request reaches durable review unless resolved, and budgets never exceeded
  for (const req of st.requests) {
    if (req.mutating_attempts > wf.max_mutating_attempts || req.lookup_attempts > wf.max_lookup_attempts) {
      return {
        rule_id: "ALLOC-05",
        oracle: "exhausted_uncertain_reaches_review",
        reason: `Key '${req.corr_key}' exceeded attempt limits (mutating=${req.mutating_attempts}/${wf.max_mutating_attempts}, lookup=${req.lookup_attempts}/${wf.max_lookup_attempts})`,
      };
    }
    if (req.coord_state === wf.recovery && (!req.review_record || req.dropped_review_write)) {
      return {
        rule_id: "ALLOC-05",
        oracle: "exhausted_uncertain_reaches_review",
        reason: `Key '${req.corr_key}' entered '${wf.recovery}' without persisting a durable review handoff record`,
      };
    }
    if (req.uncertain_write && req.coord_state === "rejected") {
      const storageKey = resourceStorageKey(req.tenant_id, req.request_id, faultMutant);
      if (!st.ledger[storageKey]) {
        return {
          rule_id: "ALLOC-05",
          oracle: "exhausted_uncertain_reaches_review",
          reason: `Key '${req.corr_key}' treated absent state during an uncertain write as confirmed rejection instead of review`,
        };
      }
    }
  }

  // ALLOC-06: Two distinct requests cannot consume the same last capacity unit
  const activeAllocatedKeys = Object.entries(st.ledger).filter(
    ([, rec]) => rec.state === "held" || rec.state === "committed"
  );
  if (activeAllocatedKeys.length > st.capacity_total || st.capacity_remaining < 0) {
    return {
      rule_id: "ALLOC-06",
      oracle: "atomic_capacity_reservation",
      reason: `${activeAllocatedKeys.length} distinct keys hold/committed capacity simultaneously (capacity=${st.capacity_total}, remaining=${st.capacity_remaining})`,
    };
  }

  return null;
}

/**
 * Creates a fresh `RequestSlotState`.
 * @param {{
 *   slot_id: string,
 *   tenant_id: string,
 *   request_id: string,
 *   primary_payload: string,
 *   initial_state: string,
 *   started: boolean,
 *   max_slot_deliveries: number,
 *   allow_conflict_delivery: boolean
 * }} cfg
 * @returns {RequestSlotState}
 */
function makeRequestSlot(cfg) {
  return {
    slot_id: cfg.slot_id,
    tenant_id: cfg.tenant_id,
    request_id: cfg.request_id,
    corr_key: `${cfg.tenant_id}:${cfg.request_id}`,
    primary_payload: cfg.primary_payload,
    deliveries_sent: cfg.started ? 1 : 0,
    max_slot_deliveries: cfg.max_slot_deliveries,
    allow_conflict_delivery: cfg.allow_conflict_delivery,
    coord_state: cfg.started ? cfg.initial_state : "unstarted",
    mutating_attempts: 0,
    lookup_attempts: 0,
    unresolved_intent: null,
    uncertain_write: false,
    review_record: null,
    dropped_review_write: false,
    unpersisted_success_reply: false,
    terminal_history: [],
    terminal_mutated_after_final: false,
    replies: [],
  };
}

/**
 * Builds the deterministic ordered initial states for the mandatory no-fault run
 * plus all 5 §2/§3.3 fault families, respecting `bounds`.
 *
 * @param {ReturnType<typeof extractWorkflowSpec>} wf
 * @param {ReturnType<typeof normalizeModelBounds>} bounds
 * @returns {WorkflowSimState[]}
 */
function buildFaultFamilyRoots(wf, bounds) {
  /** @type {WorkflowSimState[]} */
  const roots = [];

  // 1. Mandatory no-fault run (§3.3)
  const noFaultReqs = [
    makeRequestSlot({
      slot_id: "caller_1",
      tenant_id: "t1",
      request_id: "r1",
      primary_payload: "p1",
      initial_state: wf.initial,
      started: true,
      max_slot_deliveries: 1,
      allow_conflict_delivery: false,
    }),
  ];
  if (bounds.callers >= 2) {
    noFaultReqs.push(
      makeRequestSlot({
        slot_id: "caller_2",
        tenant_id: "t1",
        request_id: "r2",
        primary_payload: "p1",
        initial_state: wf.initial,
        started: true,
        max_slot_deliveries: 1,
        allow_conflict_delivery: false,
      })
    );
  }
  roots.push({
    family: "no_fault",
    capacity_total: bounds.capacity,
    capacity_remaining: bounds.capacity,
    restarts_used: 0,
    restarts_budget: 0,
    lost_responses_used: 0,
    lost_responses_budget: 0,
    allow_uncertain_write: false,
    allow_callee_denied: false,
    allow_late_release_probe: false,
    late_release_probed: false,
    ledger: {},
    requests: noFaultReqs,
  });

  // 2. Concurrent capacity race + compensation/late-release/persistence probes (ALLOC-02, ALLOC-03, ALLOC-06)
  const raceReqs = [
    makeRequestSlot({
      slot_id: "caller_1",
      tenant_id: "t1",
      request_id: "r1",
      primary_payload: "p1",
      initial_state: wf.initial,
      started: true,
      max_slot_deliveries: 1,
      allow_conflict_delivery: false,
    }),
  ];
  if (bounds.callers >= 2) {
    raceReqs.push(
      makeRequestSlot({
        slot_id: "caller_2",
        tenant_id: "t1",
        request_id: "r2",
        primary_payload: "p2",
        initial_state: wf.initial,
        started: true,
        max_slot_deliveries: 1,
        allow_conflict_delivery: false,
      })
    );
  }
  roots.push({
    family: "capacity_race",
    capacity_total: bounds.capacity,
    capacity_remaining: bounds.capacity,
    restarts_used: 0,
    restarts_budget: 0,
    lost_responses_used: 0,
    lost_responses_budget: 0,
    allow_uncertain_write: false,
    allow_callee_denied: true,
    allow_late_release_probe: true,
    late_release_probed: false,
    ledger: {},
    requests: raceReqs,
  });

  // 3. Two tenants with equal request_id (ALLOC-04)
  if (bounds.tenants >= 2 && bounds.callers >= 2) {
    roots.push({
      family: "tenant_isolation",
      capacity_total: bounds.capacity,
      capacity_remaining: bounds.capacity,
      restarts_used: 0,
      restarts_budget: 0,
      lost_responses_used: 0,
      lost_responses_budget: 0,
      allow_uncertain_write: false,
      allow_callee_denied: true,
      allow_late_release_probe: false,
      late_release_probed: false,
      ledger: {},
      requests: [
        makeRequestSlot({
          slot_id: "caller_1",
          tenant_id: "t1",
          request_id: "r1",
          primary_payload: "p_t1",
          initial_state: wf.initial,
          started: true,
          max_slot_deliveries: 1,
          allow_conflict_delivery: false,
        }),
        makeRequestSlot({
          slot_id: "caller_2",
          tenant_id: "t2",
          request_id: "r1",
          primary_payload: "p_t2",
          initial_state: wf.initial,
          started: true,
          max_slot_deliveries: 1,
          allow_conflict_delivery: false,
        }),
      ],
    });
  }

  // 4. Duplicate delivery + conflicting payload replay (T05 / ALLOC-01)
  if (bounds.max_deliveries >= 2) {
    roots.push({
      family: "duplicate_and_conflict_delivery",
      capacity_total: bounds.capacity,
      capacity_remaining: bounds.capacity,
      restarts_used: 0,
      restarts_budget: 0,
      lost_responses_used: 0,
      lost_responses_budget: 0,
      allow_uncertain_write: false,
      allow_callee_denied: false,
      allow_late_release_probe: false,
      late_release_probed: false,
      ledger: {},
      requests: [
        makeRequestSlot({
          slot_id: "caller_1",
          tenant_id: "t1",
          request_id: "r1",
          primary_payload: "p1",
          initial_state: wf.initial,
          started: true,
          max_slot_deliveries: bounds.max_deliveries,
          allow_conflict_delivery: true,
        }),
      ],
    });
  }

  // 5. Lost response after durable commit/reserve/release + coordinator restart recovery (T04 / ALLOC-01..03)
  if (bounds.lost_responses >= 1 || bounds.restarts >= 1) {
    const lostReqs = [
      makeRequestSlot({
        slot_id: "caller_1",
        tenant_id: "t1",
        request_id: "r1",
        primary_payload: "p1",
        initial_state: wf.initial,
        started: true,
        max_slot_deliveries: 1,
        allow_conflict_delivery: false,
      }),
    ];
    if (bounds.callers >= 2) {
      lostReqs.push(
        makeRequestSlot({
          slot_id: "caller_2",
          tenant_id: "t1",
          request_id: "r2",
          primary_payload: "p2",
          initial_state: wf.initial,
          started: true,
          max_slot_deliveries: 1,
          allow_conflict_delivery: false,
        })
      );
    }
    roots.push({
      family: "lost_response_and_restart",
      capacity_total: bounds.capacity,
      capacity_remaining: bounds.capacity,
      restarts_used: 0,
      restarts_budget: bounds.restarts,
      lost_responses_used: 0,
      lost_responses_budget: bounds.lost_responses,
      allow_uncertain_write: false,
      allow_callee_denied: true,
      allow_late_release_probe: false,
      late_release_probed: false,
      ledger: {},
      requests: lostReqs,
    });
  }

  // 6. Uncertain write + restart during lookup + exhausted lookup/mutating budgets -> durable review (ALLOC-05)
  roots.push({
    family: "uncertain_write_exhausted_lookup",
    capacity_total: bounds.capacity,
    capacity_remaining: bounds.capacity,
    restarts_used: 0,
    restarts_budget: bounds.restarts,
    lost_responses_used: 0,
    lost_responses_budget: bounds.lost_responses,
    allow_uncertain_write: true,
    allow_callee_denied: true,
    allow_late_release_probe: false,
    late_release_probed: false,
    ledger: {},
    requests: [
      makeRequestSlot({
        slot_id: "caller_1",
        tenant_id: "t1",
        request_id: "r1",
        primary_payload: "p1",
        initial_state: wf.initial,
        started: true,
        max_slot_deliveries: 1,
        allow_conflict_delivery: false,
      }),
    ],
  });

  return roots;
}

/**
 * Generates all enabled successors of `st` in deterministic lexicographic `actionKey` order.
 *
 * @param {WorkflowSimState} st
 * @param {ReturnType<typeof extractWorkflowSpec>} wf
 * @param {string | null} faultMutant
 * @param {number} stepIndex
 * @returns {BfsSuccessor[]}
 */
function enumerateSuccessors(st, wf, faultMutant, stepIndex) {
  /** @type {BfsSuccessor[]} */
  const out = [];

  for (let sIdx = 0; sIdx < st.requests.length; sIdx++) {
    const req = st.requests[sIdx];

    // 1. Enabled workflow transitions from req.coord_state
    if (isRequestNonterminal(req, wf) || hasDeclaredOutgoingTransition(req, wf)) {
      const enabled = wf.transitions
        .filter((tr) => tr.from === req.coord_state)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

      for (const tr of enabled) {
        // Normal transition execution (or generic multi-outcome expansion for non-standard routes)
        const standardRoute =
          tr.route_id === "reserve" || tr.route_id === "commit" || tr.route_id === "release" || tr.is_lookup;
        if (standardRoute) {
          const normalRes = applyAtomicStep(
            st,
            wf,
            { kind: "transition", slotIndex: sIdx, transitionId: tr.id, mode: "normal" },
            faultMutant
          );
          if (normalRes) {
            out.push({
              actionKey: `01_tr:${req.slot_id}:${tr.id}:01_normal`,
              transitionId: normalRes.transitionId,
              outcomeBranch: normalRes.outcomeBranch,
              event: {
                step: stepIndex,
                actor: req.slot_id,
                tenant_id: req.tenant_id,
                request_id: req.request_id,
                payload_hash: req.primary_payload,
                action: "step",
                step_kind: "transition",
                transition_id: tr.id,
                mode: "normal",
              },
              faultPoint: normalRes.faultPoint,
              nextState: normalRes.nextState,
            });
          }
        } else {
          for (const outcomeKey of Object.keys(tr.outcomes).sort()) {
            if (outcomeKey === "unknown") continue;
            const customRes = applyAtomicStep(
              st,
              wf,
              {
                kind: "transition",
                slotIndex: sIdx,
                transitionId: tr.id,
                mode: "normal",
                explicitOutcome: outcomeKey,
              },
              faultMutant
            );
            if (customRes) {
              out.push({
                actionKey: `01_tr:${req.slot_id}:${tr.id}:01_out_${outcomeKey}`,
                transitionId: customRes.transitionId,
                outcomeBranch: customRes.outcomeBranch,
                event: {
                  step: stepIndex,
                  actor: req.slot_id,
                  tenant_id: req.tenant_id,
                  request_id: req.request_id,
                  payload_hash: req.primary_payload,
                  action: "step",
                  step_kind: "transition",
                  transition_id: tr.id,
                  mode: "normal",
                  explicit_outcome: outcomeKey,
                },
                faultPoint: customRes.faultPoint,
                nextState: customRes.nextState,
              });
            }
          }
        }

        // Callee business denial branch (e.g. commit -> denied -> releasing)
        if (
          st.allow_callee_denied &&
          !tr.is_lookup &&
          tr.route_id === "commit" &&
          Object.prototype.hasOwnProperty.call(tr.outcomes, "denied")
        ) {
          const deniedRes = applyAtomicStep(
            st,
            wf,
            { kind: "transition", slotIndex: sIdx, transitionId: tr.id, mode: "callee_denied" },
            faultMutant
          );
          if (deniedRes) {
            out.push({
              actionKey: `01_tr:${req.slot_id}:${tr.id}:02_callee_denied`,
              transitionId: deniedRes.transitionId,
              outcomeBranch: deniedRes.outcomeBranch,
              event: {
                step: stepIndex,
                actor: req.slot_id,
                tenant_id: req.tenant_id,
                request_id: req.request_id,
                payload_hash: req.primary_payload,
                action: "step",
                step_kind: "transition",
                transition_id: tr.id,
                mode: "callee_denied",
              },
              faultPoint: deniedRes.faultPoint,
              nextState: deniedRes.nextState,
            });
          }
        }

        // Defect ALLOC-03 probe: respond before persistence on commit
        if (faultMutant === "ALLOC-03" && !tr.is_lookup && tr.route_id === "commit") {
          const unpersistedRes = applyAtomicStep(
            st,
            wf,
            { kind: "transition", slotIndex: sIdx, transitionId: tr.id, mode: "unpersisted_commit_reply" },
            faultMutant
          );
          if (unpersistedRes) {
            out.push({
              actionKey: `01_tr:${req.slot_id}:${tr.id}:00_unpersisted_reply`,
              transitionId: unpersistedRes.transitionId,
              outcomeBranch: unpersistedRes.outcomeBranch,
              event: {
                step: stepIndex,
                actor: req.slot_id,
                tenant_id: req.tenant_id,
                request_id: req.request_id,
                payload_hash: req.primary_payload,
                action: "step",
                step_kind: "transition",
                transition_id: tr.id,
                mode: "unpersisted_commit_reply",
              },
              faultPoint: unpersistedRes.faultPoint,
              nextState: unpersistedRes.nextState,
            });
          }
        }

        // Lost response after durable callee persistence
        if (
          !tr.is_lookup &&
          st.lost_responses_used < st.lost_responses_budget &&
          Object.prototype.hasOwnProperty.call(tr.outcomes, "unknown")
        ) {
          const lostRes = applyAtomicStep(
            st,
            wf,
            { kind: "transition", slotIndex: sIdx, transitionId: tr.id, mode: "lost_response" },
            faultMutant
          );
          if (lostRes) {
            out.push({
              actionKey: `01_tr:${req.slot_id}:${tr.id}:03_lost_response`,
              transitionId: lostRes.transitionId,
              outcomeBranch: lostRes.outcomeBranch,
              event: {
                step: stepIndex,
                actor: req.slot_id,
                tenant_id: req.tenant_id,
                request_id: req.request_id,
                payload_hash: req.primary_payload,
                action: "step",
                step_kind: "transition",
                transition_id: tr.id,
                mode: "lost_response",
              },
              faultPoint: lostRes.faultPoint,
              nextState: lostRes.nextState,
            });
          }
        }

        // Uncertain write before callee persistence
        if (
          st.allow_uncertain_write &&
          !tr.is_lookup &&
          Object.prototype.hasOwnProperty.call(tr.outcomes, "unknown")
        ) {
          const uncRes = applyAtomicStep(
            st,
            wf,
            { kind: "transition", slotIndex: sIdx, transitionId: tr.id, mode: "uncertain_before_persist" },
            faultMutant
          );
          if (uncRes) {
            out.push({
              actionKey: `01_tr:${req.slot_id}:${tr.id}:04_uncertain_write`,
              transitionId: uncRes.transitionId,
              outcomeBranch: uncRes.outcomeBranch,
              event: {
                step: stepIndex,
                actor: req.slot_id,
                tenant_id: req.tenant_id,
                request_id: req.request_id,
                payload_hash: req.primary_payload,
                action: "step",
                step_kind: "transition",
                transition_id: tr.id,
                mode: "uncertain_before_persist",
              },
              faultPoint: uncRes.faultPoint,
              nextState: uncRes.nextState,
            });
          }
        }

        // Restart during lookup (consumes persisted lookup attempt)
        if (tr.is_lookup && st.restarts_used < st.restarts_budget) {
          const rstLookupRes = applyAtomicStep(
            st,
            wf,
            { kind: "transition", slotIndex: sIdx, transitionId: tr.id, mode: "restart_during_lookup" },
            faultMutant
          );
          if (rstLookupRes) {
            out.push({
              actionKey: `01_tr:${req.slot_id}:${tr.id}:05_restart_during_lookup`,
              transitionId: rstLookupRes.transitionId,
              outcomeBranch: rstLookupRes.outcomeBranch,
              event: {
                step: stepIndex,
                actor: req.slot_id,
                tenant_id: req.tenant_id,
                request_id: req.request_id,
                payload_hash: req.primary_payload,
                action: "step",
                step_kind: "transition",
                transition_id: tr.id,
                mode: "restart_during_lookup",
              },
              faultPoint: rstLookupRes.faultPoint,
              nextState: rstLookupRes.nextState,
            });
          }
        }
      }
    }

    // 2. Duplicate / conflicting request deliveries
    if (req.deliveries_sent > 0 && req.deliveries_sent < req.max_slot_deliveries) {
      const dupSame = applyAtomicStep(
        st,
        wf,
        { kind: "deliver", slotIndex: sIdx, payloadHash: req.primary_payload },
        faultMutant
      );
      if (dupSame) {
        out.push({
          actionKey: `02_deliver:${req.slot_id}:01_same`,
          transitionId: dupSame.transitionId,
          outcomeBranch: dupSame.outcomeBranch,
          event: {
            step: stepIndex,
            actor: req.slot_id,
            tenant_id: req.tenant_id,
            request_id: req.request_id,
            payload_hash: req.primary_payload,
            action: "step",
            step_kind: "deliver",
          },
          faultPoint: null,
          nextState: dupSame.nextState,
        });
      }

      if (req.allow_conflict_delivery) {
        const conflictPayload = `${req.primary_payload}_conflict`;
        const dupConflict = applyAtomicStep(
          st,
          wf,
          { kind: "deliver", slotIndex: sIdx, payloadHash: conflictPayload },
          faultMutant
        );
        if (dupConflict) {
          out.push({
            actionKey: `02_deliver:${req.slot_id}:02_conflict`,
            transitionId: dupConflict.transitionId,
            outcomeBranch: dupConflict.outcomeBranch,
            event: {
              step: stepIndex,
              actor: req.slot_id,
              tenant_id: req.tenant_id,
              request_id: req.request_id,
              payload_hash: conflictPayload,
              action: "step",
              step_kind: "deliver",
            },
            faultPoint: null,
            nextState: dupConflict.nextState,
          });
        }
      }
    }

    // 3. Coordinator restart while request is nonterminal
    if (st.restarts_used < st.restarts_budget && isRequestNonterminal(req, wf)) {
      const rstRes = applyAtomicStep(st, wf, { kind: "restart", slotIndex: sIdx }, faultMutant);
      if (rstRes) {
        out.push({
          actionKey: `03_restart:${req.slot_id}`,
          transitionId: null,
          outcomeBranch: null,
          event: {
            step: stepIndex,
            actor: req.slot_id,
            tenant_id: req.tenant_id,
            request_id: req.request_id,
            payload_hash: req.primary_payload,
            action: "step",
            step_kind: "restart",
          },
          faultPoint: rstRes.faultPoint,
          nextState: rstRes.nextState,
        });
      }
    }

    // 4. Late release probe after final commit (verifies ALLOC-02 terminal protection)
    if (st.allow_late_release_probe && !st.late_release_probed && req.coord_state === "committed") {
      const lateRes = applyAtomicStep(st, wf, { kind: "late_release_probe", slotIndex: sIdx }, faultMutant);
      if (lateRes) {
        out.push({
          actionKey: `04_late_release:${req.slot_id}`,
          transitionId: lateRes.transitionId,
          outcomeBranch: lateRes.outcomeBranch,
          event: {
            step: stepIndex,
            actor: req.slot_id,
            tenant_id: req.tenant_id,
            request_id: req.request_id,
            payload_hash: req.primary_payload,
            action: "step",
            step_kind: "late_release_probe",
          },
          faultPoint: lateRes.faultPoint,
          nextState: lateRes.nextState,
        });
      }
    }
  }

  out.sort((a, b) => (a.actionKey < b.actionKey ? -1 : a.actionKey > b.actionKey ? 1 : 0));
  return out;
}

/**
 * Builds canonical `Scenario` schedules covering:
 *   1. No-fault completion
 *   2. `T04` lost-commit-reply + coordinator restart recovery
 *   3. `T05` duplicate identical payload replay + conflicting payload rejection
 *   4. `ALLOC-04` two tenants with equal `request_id`
 *   5. `ALLOC-06` two concurrent callers racing for last capacity unit
 *   6. `ALLOC-05` uncertain write + restart during lookup + exhausted lookup -> durable `review`
 *
 * @param {Record<string, any>} graph
 * @param {ReturnType<typeof extractWorkflowSpec>} wf
 * @param {ReturnType<typeof normalizeModelBounds>} bounds
 * @param {{ seed: number, isFixture: boolean }} meta
 * @returns {Array<Record<string, any>>}
 */
function buildCanonicalScenarios(graph, wf, bounds, meta) {
  const prefix = wf.id === "allocation" ? "ALLOC" : sanitizeBloodIdent(wf.id).toUpperCase();
  const baseFields = {
    schema_version: BW22_SCHEMA_VERSION,
    kind: "Scenario",
    ...(meta.isFixture ? { isFixture: true } : {}),
    graph_digest: graph.graph_digest,
    fixture_version: "2.2.0",
    toolchain_id: `blood-${BLOOD_VERSION}`,
    seed: meta.seed,
    bounds: {
      callers: bounds.callers,
      tenants: bounds.tenants,
      max_deliveries: bounds.max_deliveries,
      restarts: bounds.restarts,
      lost_responses: bounds.lost_responses,
      max_transitions: bounds.max_transitions,
      capacity: bounds.capacity,
    },
  };

  const hasCommit = wf.transitions.some((t) => t.id === "commit");
  const primaryMutTransition = hasCommit ? "commit" : wf.transitions[0]?.id || "reserve";
  const firstTransition = wf.transitions[0]?.id || "reserve";
  const lookupTransition = wf.transitions.find((t) => t.is_lookup)?.id || "lookup";

  const rawList = [
    {
      ...baseFields,
      scenario_id: `${prefix}-NO-FAULT-01`,
      fault_family: "no_fault",
      events: [{ step: 0, actor: "caller_1", tenant_id: "t1", request_id: "r1", payload_hash: "p1", action: "allocate" }],
      fault_points: [],
      expected_predicate: "single_commit",
    },
    {
      ...baseFields,
      scenario_id: `${prefix}-LOST-COMMIT-01`,
      fault_family: "lost_response_and_restart",
      events: [{ step: 0, actor: "caller_1", tenant_id: "t1", request_id: "r1", payload_hash: "p1", action: "allocate" }],
      fault_points: [
        { after_transition: primaryMutTransition, target_key: "t1:r1", fault: `lost_response_after_${primaryMutTransition}` },
        { after_transition: primaryMutTransition, target_key: "t1:r1", fault: "restart" },
      ],
      expected_predicate: "single_commit",
    },
    {
      ...baseFields,
      scenario_id: `${prefix}-DUPLICATE-CONFLICT-01`,
      fault_family: "duplicate_and_conflict_delivery",
      events: [
        { step: 0, actor: "caller_1", tenant_id: "t1", request_id: "r1", payload_hash: "p1", action: "allocate" },
        { step: 1, actor: "caller_1", tenant_id: "t1", request_id: "r1", payload_hash: "p1", action: "allocate" },
        { step: 2, actor: "caller_1", tenant_id: "t1", request_id: "r1", payload_hash: "p1_conflict", action: "allocate" },
      ],
      fault_points: [],
      expected_predicate: "duplicate_replay_and_conflict_rejection",
    },
    {
      ...baseFields,
      scenario_id: `${prefix}-TENANT-ISOLATION-01`,
      fault_family: "tenant_isolation",
      events: [
        { step: 0, actor: "caller_1", tenant_id: "t1", request_id: "r1", payload_hash: "p_t1", action: "allocate" },
        { step: 1, actor: "caller_2", tenant_id: "t2", request_id: "r1", payload_hash: "p_t2", action: "allocate" },
      ],
      fault_points: hasCommit
        ? [{ on_transition: "commit", target_key: "t1:r1", fault: "callee_denied" }]
        : [],
      expected_predicate: "tenant_key_isolation",
    },
    {
      ...baseFields,
      scenario_id: `${prefix}-CAPACITY-RACE-01`,
      fault_family: "capacity_race",
      events: [
        { step: 0, actor: "caller_1", tenant_id: "t1", request_id: "r1", payload_hash: "p1", action: "allocate" },
        { step: 1, actor: "caller_2", tenant_id: "t1", request_id: "r2", payload_hash: "p2", action: "allocate" },
      ],
      fault_points: [],
      expected_predicate: "atomic_capacity_reservation",
    },
    {
      ...baseFields,
      scenario_id: `${prefix}-EXHAUSTED-LOOKUP-REVIEW-01`,
      fault_family: "uncertain_write_exhausted_lookup",
      events: [{ step: 0, actor: "caller_1", tenant_id: "t1", request_id: "r1", payload_hash: "p1", action: "allocate" }],
      fault_points: hasCommit
        ? [
            { on_transition: "commit", target_key: "t1:r1", fault: "uncertain_write_before_persist" },
            { on_transition: "release", target_key: "t1:r1", fault: "uncertain_write_before_persist" },
            { on_transition: lookupTransition, occurrence: 2, target_key: "t1:r1", fault: "restart_during_lookup" },
          ]
        : [
            { on_transition: firstTransition, target_key: "t1:r1", fault: "uncertain_write_before_persist" },
            { on_transition: lookupTransition, occurrence: 1, target_key: "t1:r1", fault: "restart_during_lookup" },
          ],
      expected_predicate: "exhausted_uncertain_reaches_review",
    },
  ];

  return rawList.map((sc) => validateScenario(sc, { expectedGraphDigest: graph.graph_digest }));
}

/**
 * Evaluates a named `expected_predicate` oracle against a completed `WorkflowSimState`.
 *
 * @param {string} predicate
 * @param {WorkflowSimState} st
 * @param {ReturnType<typeof extractWorkflowSpec>} wf
 * @param {string | null} faultMutant
 * @returns {boolean}
 */
function evaluateScenarioPredicate(predicate, st, wf, faultMutant) {
  const violation = checkSimStateInvariants(st, wf, faultMutant);
  if (violation) return false;

  const pred = String(predicate || "").trim();
  const ledgerValues = Object.values(st.ledger);

  switch (pred) {
    case "single_commit": {
      const totalCommits = ledgerValues.reduce((acc, r) => acc + r.commits, 0);
      const totalReleases = ledgerValues.reduce((acc, r) => acc + r.releases, 0);
      return totalCommits === 1 && totalReleases === 0;
    }
    case "commit_release_exclusivity":
      return ledgerValues.every((r) => !(r.commits > 0 && r.releases > 0));
    case "committed_reply_persisted":
      return st.requests.every((req) => {
        const committedReply = req.replies.some((r) => r.outcome === "committed");
        if (!committedReply) return true;
        const rec = st.ledger[resourceStorageKey(req.tenant_id, req.request_id, faultMutant)];
        return Boolean(rec && rec.commits === 1 && rec.state === "committed");
      });
    case "tenant_key_isolation": {
      const tenantsSeen = new Set(st.requests.map((r) => r.tenant_id));
      if (tenantsSeen.size >= 2) {
        return ledgerValues.every((r) => !r.cross_tenant_collision) && Object.keys(st.ledger).length >= 2;
      }
      return ledgerValues.every((r) => !r.cross_tenant_collision);
    }
    case "exhausted_uncertain_reaches_review":
      return st.requests.some((r) => r.coord_state === wf.recovery && r.review_record !== null) &&
        st.requests.every((r) => r.coord_state !== "committed");
    case "atomic_capacity_reservation": {
      const allocated = ledgerValues.filter((r) => r.state === "held" || r.state === "committed").length;
      return allocated <= st.capacity_total && st.capacity_remaining >= 0;
    }
    case "duplicate_replay_and_conflict_rejection": {
      const primary = st.requests[0];
      if (!primary) return false;
      const sawConflict = primary.replies.some((r) => r.outcome === "conflict");
      const rec = st.ledger[resourceStorageKey(primary.tenant_id, primary.request_id, faultMutant)];
      return sawConflict && Boolean(rec && rec.commits <= 1);
    }
    default:
      return !hasPendingNonterminalPath(st, wf);
  }
}

/**
 * Deterministically explores a normalized `FabricGraph` workflow state space using BFS
 * with stable lexicographic successor ordering, runs the native Blood v0.0.30 `pkg/verify`
 * proof, checks `ALLOC-01..ALLOC-06` and generic workflow invariants, enforces `T07`
 * budget completeness, and emits canonical `Scenario` schedules and `bounded_model` `Evidence`.
 *
 * @param {Record<string, any>} graph
 * @param {Record<string, any> | null} [plan]
 * @param {{
 *   bounds?: Record<string, any>,
 *   faultMutant?: string | null,
 *   skipNativeProof?: boolean,
 *   bloodBin?: string,
 *   env?: Record<string, string | undefined>,
 *   seed?: number,
 *   runId?: string,
 *   origin?: "trusted_verifier" | "local_diagnostic" | "fixture",
 *   isFixture?: boolean,
 *   artifactDigests?: Record<string, string>
 * }} [opts]
 */
export function exploreWorkflowModel(graph, plan = null, opts = {}) {
  if (
    graph &&
    typeof graph === "object" &&
    !Array.isArray(graph.workflows) &&
    graph.kind !== "FabricGraph" &&
    (graph.graph || graph.fabricGraph)
  ) {
    const bag = graph;
    const bagPlan = bag.plan || bag.obligationPlan || null;
    return exploreWorkflowModel(bag.graph || bag.fabricGraph, bagPlan, {
      ...bag,
      ...(plan && typeof plan === "object" ? plan : {}),
      ...opts,
    });
  }
  if (
    plan &&
    typeof plan === "object" &&
    plan.kind !== "ObligationPlan" &&
    !Array.isArray(plan.obligations)
  ) {
    const bagOpts = plan;
    const innerPlan = bagOpts.plan || bagOpts.obligationPlan || null;
    return exploreWorkflowModel(graph, innerPlan, { ...bagOpts, ...opts });
  }
  validateFabricGraph(graph);
  if (!Array.isArray(graph.workflows) || graph.workflows.length === 0) {
    throw new Bw22ContractError("BW_GRAPH_SCHEMA_INVALID", "FabricGraph must declare at least one workflow");
  }
  if (plan !== null && plan !== undefined) {
    validateObligationPlan(plan);
    if (plan.graph_digest !== graph.graph_digest) {
      throw new Bw22ContractError(
        "BW_PLAN_GRAPH_MISMATCH",
        `ObligationPlan graph_digest '${plan.graph_digest}' does not match FabricGraph '${graph.graph_digest}'`
      );
    }
  }

  const bounds = normalizeModelBounds(opts.bounds);
  const faultMutant = typeof opts.faultMutant === "string" && opts.faultMutant.trim() ? opts.faultMutant.trim() : null;
  const seed = Number.isInteger(opts.seed) ? /** @type {number} */ (opts.seed) : 42;
  const runId = typeof opts.runId === "string" && opts.runId.trim() ? opts.runId.trim() : "run_bw22_model_01";
  const origin = opts.origin || "trusted_verifier";
  const isFixture = opts.isFixture === true || origin === "fixture";

  const opByCall = buildOperationMap(graph);
  const workflowSpecs = graph.workflows.map((w) => extractWorkflowSpec(w, opByCall));
  const primaryWf = workflowSpecs[0];

  const totalDeclaredTransitions = workflowSpecs.reduce((acc, w) => acc + w.transitions.length, 0);
  const totalDeclaredOutcomeBranches = workflowSpecs.reduce(
    (acc, w) => acc + w.transitions.reduce((s, t) => s + Object.keys(t.outcomes).length, 0),
    0
  );

  /** @type {Set<string>} */
  const coveredTransitions = new Set();
  /** @type {Set<string>} */
  const coveredOutcomeBranches = new Set();
  /** @type {Set<string>} */
  const familiesExplored = new Set();

  /**
   * @typedef {{
   *   wfIdx: number,
   *   state: WorkflowSimState,
   *   depth: number,
   *   events: Array<Record<string, any>>,
   *   faultPoints: Array<Record<string, any>>
   * }} QueueNode
   */

  /** @type {QueueNode[]} */
  const queue = [];
  /** @type {Set<string>} */
  const visited = new Set();

  for (let wIdx = 0; wIdx < workflowSpecs.length; wIdx++) {
    const wf = workflowSpecs[wIdx];
    const roots = buildFaultFamilyRoots(wf, bounds);
    for (const root of roots) {
      familiesExplored.add(root.family);
      const fp = `wf${wIdx}:${fingerprintSimState(root)}`;
      if (!visited.has(fp)) {
        visited.add(fp);
        queue.push({
          wfIdx: wIdx,
          state: root,
          depth: 0,
          events: [],
          faultPoints: [],
        });
      }
    }
  }

  let qHead = 0;
  let exploredStates = 0;
  let prunedStates = 0;
  let deduplicatedStates = 0;
  let pendingNonterminalAtBudget = 0;
  let hitStateBudgetWithPending = false;

  /** @type {{
   *   rule_id: string,
   *   oracle: string,
   *   reason: string,
   *   fault_family: string,
   *   depth: number,
   *   events: Array<Record<string, any>>,
   *   fault_points: Array<Record<string, any>>,
   *   scenario: Record<string, any>,
   *   diagnostic: Record<string, any>
   * } | null} */
  let counterexample = null;

  while (qHead < queue.length) {
    if (exploredStates >= bounds.max_states) {
      // Check whether any remaining queued states still carry nonterminal paths
      for (let rem = qHead; rem < queue.length; rem++) {
        const node = queue[rem];
        if (hasPendingNonterminalPath(node.state, workflowSpecs[node.wfIdx])) {
          pendingNonterminalAtBudget++;
          hitStateBudgetWithPending = true;
        }
      }
      prunedStates += queue.length - qHead;
      break;
    }

    const node = queue[qHead++];
    exploredStates++;
    const wf = workflowSpecs[node.wfIdx];

    // 1. Check invariants at current state (BFS guarantees first failure is globally shortest)
    const violation = checkSimStateInvariants(node.state, wf, faultMutant);
    if (violation) {
      const cxPrefix = wf.id === "allocation" ? "ALLOC" : sanitizeBloodIdent(wf.id).toUpperCase();
      const cxScenarioId = `${cxPrefix}-CX-${violation.rule_id}`;
      const cxScenario = validateScenario(
        {
          schema_version: BW22_SCHEMA_VERSION,
          kind: "Scenario",
          ...(isFixture ? { isFixture: true } : {}),
          scenario_id: cxScenarioId,
          graph_digest: graph.graph_digest,
          fixture_version: "2.2.0",
          toolchain_id: `blood-${BLOOD_VERSION}`,
          seed,
          bounds: {
            callers: bounds.callers,
            tenants: bounds.tenants,
            max_deliveries: bounds.max_deliveries,
            restarts: bounds.restarts,
            lost_responses: bounds.lost_responses,
            max_transitions: bounds.max_transitions,
            capacity: bounds.capacity,
          },
          fault_family: node.state.family,
          events: node.events,
          fault_points: node.faultPoints,
          expected_predicate: violation.oracle,
        },
        { expectedGraphDigest: graph.graph_digest }
      );
      const replayCmd = `bloodworker scenario run ${cxScenarioId} --seed ${seed} --json`;
      const cxDiag = validateDiagnostic({
        code: "BW_MODEL_INVARIANT_VIOLATION",
        rule_id: violation.rule_id,
        service: wf.service,
        operation: wf.id,
        location: wf.location,
        expected: `invariant '${violation.oracle}' holds across all reachable states`,
        observed: `${violation.reason} (shortest BFS trace depth=${node.depth} in family '${node.state.family}')`,
        repair: "Preserve atomic scoped idempotency, conditional state transitions, durable commit before reply, and durable review records.",
        replay_cmd: replayCmd,
        trace_ref: `scenarios/${cxScenarioId}.json`,
        owner: "implementation",
        retryable: false,
      });
      counterexample = {
        rule_id: violation.rule_id,
        oracle: violation.oracle,
        reason: violation.reason,
        fault_family: node.state.family,
        depth: node.depth,
        events: node.events,
        fault_points: node.faultPoints,
        scenario: cxScenario,
        diagnostic: cxDiag,
      };
      break;
    }

    // 2. Enforce max_transitions depth bound & record pending nonterminal paths (T07)
    if (node.depth >= bounds.max_transitions) {
      if (hasPendingNonterminalPath(node.state, wf)) {
        const probeSuccessors = enumerateSuccessors(node.state, wf, faultMutant, node.depth);
        if (probeSuccessors.length > 0) {
          pendingNonterminalAtBudget++;
          prunedStates += probeSuccessors.length;
        }
      }
      continue;
    }

    // 3. Expand deterministic lexicographically ordered successors
    const successors = enumerateSuccessors(node.state, wf, faultMutant, node.depth);
    for (const succ of successors) {
      if (succ.transitionId) {
        coveredTransitions.add(`${wf.id}:${succ.transitionId}`);
      }
      if (succ.outcomeBranch) {
        coveredOutcomeBranches.add(`${wf.id}:${succ.outcomeBranch}`);
      }
      const nextFp = `wf${node.wfIdx}:${fingerprintSimState(succ.nextState)}`;
      if (visited.has(nextFp)) {
        deduplicatedStates++;
        continue;
      }
      visited.add(nextFp);
      queue.push({
        wfIdx: node.wfIdx,
        state: succ.nextState,
        depth: node.depth + 1,
        events: [...node.events, succ.event],
        faultPoints: succ.faultPoint ? [...node.faultPoints, succ.faultPoint] : node.faultPoints,
      });
    }
  }

  /** @type {Array<Record<string, any>>} */
  const rawDiagnostics = [];
  if (counterexample) {
    rawDiagnostics.push(counterexample.diagnostic);
  }

  const budgetExhaustedInconclusive = !counterexample && (pendingNonterminalAtBudget > 0 || hitStateBudgetWithPending);
  if (budgetExhaustedInconclusive) {
    rawDiagnostics.push(
      validateDiagnostic({
        code: "BW_MODEL_INCONCLUSIVE",
        rule_id: plan?.obligations?.[0]?.rule_id || "ALLOC-01",
        service: primaryWf.service,
        operation: primaryWf.id,
        location: primaryWf.location,
        expected: "0 pending nonterminal workflow paths at exploration boundary",
        observed: `${pendingNonterminalAtBudget} pending nonterminal path(s) remained unexplored at max_transitions=${bounds.max_transitions}, max_states=${bounds.max_states}`,
        repair: "Eliminate unbounded workflow transition loops or verify under sufficient state and transition capacity so all nonterminal paths resolve.",
        owner: "design",
        retryable: false,
      })
    );
  }

  // 4. Execute native Blood v0.0.30 `pkg/verify` proof (unless explicitly skipped -> T07 missing proof!)
  const nativeProof = generateAndRunBloodWorkflowProof(graph, {
    skipNativeProof: opts.skipNativeProof,
    bloodBin: opts.bloodBin,
    env: opts.env,
    ruleId: plan?.obligations?.[0]?.rule_id || "ALLOC-01",
  });
  for (const d of nativeProof.diagnostics) {
    rawDiagnostics.push(d);
  }

  // 5. Determine overall bounded_model verdict and stop_reason
  /** @type {"pass" | "fail" | "inconclusive" | "missing"} */
  let verdict = "pass";
  let stopReason = "complete";

  if (counterexample) {
    verdict = "fail";
    stopReason = "invariant_violation";
  } else if (budgetExhaustedInconclusive) {
    verdict = "inconclusive";
    stopReason = "budget_exhausted_pending_nonterminal";
  } else if (!nativeProof.ok) {
    if (!nativeProof.executed) {
      verdict = "missing";
      stopReason = "native_proof_missing";
    } else {
      verdict = "fail";
      stopReason = "native_proof_failed";
    }
  }

  // 6. Emit canonical Scenario schedules (+ counterexample scenario if any)
  const canonicalScenarios = buildCanonicalScenarios(graph, primaryWf, bounds, { seed, isFixture });
  const scenarios = counterexample ? [counterexample.scenario, ...canonicalScenarios] : canonicalScenarios;

  // 7. Emit validated `bounded_model` Evidence records for all obligations in plan (or default rules)
  const planObligations =
    plan && Array.isArray(plan.obligations) && plan.obligations.length > 0
      ? plan.obligations.filter(
          (ob) => !Array.isArray(ob.evidence_types) || ob.evidence_types.includes("bounded_model")
        )
      : primaryWf.id === "allocation"
        ? DEFAULT_ALLOCATION_OBLIGATIONS
        : [{ rule_id: `${primaryWf.id.toUpperCase()}-01`, oracle: "all_invariants_hold", evidence_types: ["bounded_model"] }];

  const evidence = planObligations.map((ob) => {
    /** @type {"pass" | "fail" | "inconclusive" | "missing"} */
    let ruleVerdict = verdict;
    if (counterexample) {
      ruleVerdict = counterexample.rule_id === ob.rule_id ? "fail" : "inconclusive";
    }
    const traceScenario = counterexample && counterexample.rule_id === ob.rule_id
      ? counterexample.scenario.scenario_id
      : canonicalScenarios[0]?.scenario_id || "model";

    const evRecord = {
      schema_version: BW22_SCHEMA_VERSION,
      kind: "Evidence",
      ...(isFixture ? { isFixture: true } : {}),
      run_id: runId,
      artifact_digests: opts.artifactDigests || {},
      graph_digest: graph.graph_digest,
      rule_id: ob.rule_id,
      evidence_type: "bounded_model",
      verdict: ruleVerdict,
      bounds: { ...bounds },
      trace_ref: `scenarios/${traceScenario}.json`,
      origin,
      details: {
        explored_states: exploredStates,
        pruned_states: prunedStates,
        deduplicated_states: deduplicatedStates,
        pending_nonterminal_paths: pendingNonterminalAtBudget,
        transition_coverage: coveredTransitions.size,
        total_transitions: totalDeclaredTransitions,
        outcome_branches_covered: coveredOutcomeBranches.size,
        total_outcome_branches: totalDeclaredOutcomeBranches,
        stop_reason: stopReason,
        native_proof_executed: nativeProof.executed,
        native_proof_ok: nativeProof.ok,
        native_breaks_caught: nativeProof.breaksCaught,
      },
    };
    return validateEvidence(evRecord, {
      expectedGraphDigest: graph.graph_digest,
      requireTrusted: origin === "trusted_verifier" && !isFixture,
    });
  });

  const sortedDiagnostics = sortBw22Diagnostics(rawDiagnostics);
  const coveredTransitionIds = [...coveredTransitions].map((s) => s.split(":").slice(1).join(":")).sort();

  return {
    schema_version: BW22_SCHEMA_VERSION,
    ok: verdict === "pass",
    verdict,
    stop_reason: stopReason,
    graph_digest: graph.graph_digest,
    bounds,
    explored_states: exploredStates,
    pruned_states: prunedStates,
    deduplicated_states: deduplicatedStates,
    pending_nonterminal_paths: pendingNonterminalAtBudget,
    transition_coverage: coveredTransitions.size,
    total_transitions: totalDeclaredTransitions,
    covered_transition_ids: coveredTransitionIds,
    outcome_branch_coverage: {
      covered: coveredOutcomeBranches.size,
      total: totalDeclaredOutcomeBranches,
    },
    fault_families_explored: [...familiesExplored],
    native_proof: nativeProof,
    counterexample,
    scenarios,
    evidence,
    diagnostics: sortedDiagnostics,
  };
}

/**
 * Replays a serialized `Scenario` schedule deterministically against the normalized `FabricGraph`
 * workflow transition table, validating `graph_digest` alignment (`BW_SCENARIO_GRAPH_MISMATCH`)
 * and serving as `@runtime`'s exact reference oracle for host-model comparison (§3.3).
 *
 * Supports both:
 *   1. High-level request `events` (`action: "allocate"` / `"request"`) paired with declarative
 *      `fault_points` (`lost_response_after_*`, `restart`, `restart_during_lookup`,
 *      `uncertain_write_before_persist`, `callee_denied`, `late_release_after_commit`).
 *   2. Fine-grained BFS trace step `events` (`action: "step"`).
 *
 * @param {Record<string, any>} graph
 * @param {Record<string, any>} scenario
 * @param {{ faultMutant?: string | null }} [opts]
 * @returns {{
 *   ok: boolean,
 *   scenario_id: string,
 *   graph_digest: string,
 *   transition_ids: string[],
 *   terminal_states: Record<string, string>,
 *   counters: Record<string, { mutating_attempts: number, lookup_attempts: number }>,
 *   capacity_remaining: number,
 *   reviews: string[],
 *   predicate_ok: boolean
 * }}
 */
export function replayModelScenario(graph, scenario, opts = {}) {
  if (
    graph &&
    typeof graph === "object" &&
    !Array.isArray(graph.workflows) &&
    graph.kind !== "FabricGraph" &&
    (graph.graph || graph.fabricGraph)
  ) {
    const bag = graph;
    return replayModelScenario(bag.graph || bag.fabricGraph, bag.scenario || scenario, { ...bag, ...opts });
  }
  validateFabricGraph(graph);
  validateScenario(scenario, { expectedGraphDigest: graph.graph_digest });
  if (!Array.isArray(graph.workflows) || graph.workflows.length === 0) {
    throw new Bw22ContractError("BW_GRAPH_SCHEMA_INVALID", "FabricGraph must declare at least one workflow");
  }

  const faultMutant = typeof opts.faultMutant === "string" && opts.faultMutant.trim() ? opts.faultMutant.trim() : null;
  const bounds = normalizeModelBounds(scenario.bounds);
  const opByCall = buildOperationMap(graph);
  const wf = extractWorkflowSpec(graph.workflows[0], opByCall);

  /** @type {string[]} */
  const transitionIds = [];
  const events = Array.isArray(scenario.events) ? scenario.events : [];
  const faultPoints = Array.isArray(scenario.fault_points) ? scenario.fault_points : [];

  const isAtomicStepTrace = events.length > 0 && events.every((ev) => ev && ev.action === "step" && typeof ev.step_kind === "string");

  /** @type {WorkflowSimState} */
  let simState = {
    family: typeof scenario.fault_family === "string" ? scenario.fault_family : "replay",
    capacity_total: bounds.capacity,
    capacity_remaining: bounds.capacity,
    restarts_used: 0,
    restarts_budget: Math.max(bounds.restarts, faultPoints.length + events.length),
    lost_responses_used: 0,
    lost_responses_budget: Math.max(bounds.lost_responses, faultPoints.length + events.length),
    allow_uncertain_write: true,
    allow_callee_denied: true,
    allow_late_release_probe: true,
    late_release_probed: false,
    ledger: {},
    requests: [],
  };

  /** @type {Map<string, number>} */
  const slotByCorrKey = new Map();

  /**
   * Resolves or creates a request slot for `(actor, tenantId, requestId, payloadHash, started)`.
   * @param {string} actor
   * @param {string} tenantId
   * @param {string} requestId
   * @param {string} payloadHash
   * @param {boolean} started
   * @returns {number}
   */
  const ensureSlot = (actor, tenantId, requestId, payloadHash, started) => {
    const corrKey = `${tenantId}:${requestId}`;
    const existingIdx = slotByCorrKey.get(corrKey);
    if (existingIdx !== undefined) return existingIdx;
    const idx = simState.requests.length;
    simState.requests.push(
      makeRequestSlot({
        slot_id: actor || `caller_${idx + 1}`,
        tenant_id: tenantId,
        request_id: requestId,
        primary_payload: payloadHash,
        initial_state: wf.initial,
        started,
        max_slot_deliveries: Math.max(bounds.max_deliveries, events.length + 1),
        allow_conflict_delivery: true,
      })
    );
    slotByCorrKey.set(corrKey, idx);
    return idx;
  };

  if (isAtomicStepTrace) {
    // Pre-seed slots referenced in trace events as started at wf.initial
    for (const ev of events) {
      const tenantId = typeof ev.tenant_id === "string" ? ev.tenant_id : "t1";
      const requestId = typeof ev.request_id === "string" ? ev.request_id : "r1";
      const corrKey = `${tenantId}:${requestId}`;
      if (!slotByCorrKey.has(corrKey)) {
        const payload = typeof ev.payload_hash === "string" ? ev.payload_hash : "p1";
        ensureSlot(String(ev.actor || "caller_1"), tenantId, requestId, payload, true);
      }
    }

    for (const ev of events) {
      const tenantId = typeof ev.tenant_id === "string" ? ev.tenant_id : "t1";
      const requestId = typeof ev.request_id === "string" ? ev.request_id : "r1";
      const slotIdx = /** @type {number} */ (slotByCorrKey.get(`${tenantId}:${requestId}`));
      const stepKind = String(ev.step_kind);
      if (stepKind === "transition") {
        const res = applyAtomicStep(
          simState,
          wf,
          {
            kind: "transition",
            slotIndex: slotIdx,
            transitionId: String(ev.transition_id),
            mode: ev.mode || "normal",
            explicitOutcome: ev.explicit_outcome,
          },
          faultMutant
        );
        if (res) {
          simState = res.nextState;
          if (res.transitionId) transitionIds.push(res.transitionId);
        }
      } else if (stepKind === "deliver") {
        const res = applyAtomicStep(
          simState,
          wf,
          {
            kind: "deliver",
            slotIndex: slotIdx,
            payloadHash: typeof ev.payload_hash === "string" ? ev.payload_hash : "p1",
          },
          faultMutant
        );
        if (res) {
          simState = res.nextState;
          if (res.transitionId) transitionIds.push(res.transitionId);
        }
      } else if (stepKind === "restart") {
        const res = applyAtomicStep(simState, wf, { kind: "restart", slotIndex: slotIdx }, faultMutant);
        if (res) simState = res.nextState;
      } else if (stepKind === "late_release_probe") {
        const res = applyAtomicStep(simState, wf, { kind: "late_release_probe", slotIndex: slotIdx }, faultMutant);
        if (res) {
          simState = res.nextState;
          if (res.transitionId) transitionIds.push(res.transitionId);
        }
      }
    }
  } else {
    // High-level declarative Scenario schedule (events + fault_points)
    /** @type {Set<number>} */
    const consumedFaults = new Set();
    /** @type {Map<string, number>} */
    const transitionOccurrences = new Map();

    /**
     * Checks and consumes a matching fault point for `(hookKind, trId, corrKey, occ)`.
     * @param {"on" | "after"} hookKind
     * @param {string} trId
     * @param {string} corrKey
     * @param {number} occ
     * @param {(faultName: string) => boolean} predicate
     * @returns {Record<string, any> | null}
     */
    const consumeMatchingFault = (hookKind, trId, corrKey, occ, predicate) => {
      for (let i = 0; i < faultPoints.length; i++) {
        if (consumedFaults.has(i)) continue;
        const fp = faultPoints[i];
        if (!fp || typeof fp !== "object") continue;
        const hookMatch =
          hookKind === "on"
            ? fp.on_transition === trId || (fp.after_transition === trId && /^lost_response/.test(String(fp.fault || "")))
            : fp.after_transition === trId;
        if (!hookMatch) continue;
        if (typeof fp.target_key === "string" && fp.target_key !== corrKey) continue;
        if (Number.isInteger(fp.occurrence) && fp.occurrence !== occ) continue;
        const faultName = String(fp.fault || "");
        if (!predicate(faultName)) continue;
        consumedFaults.add(i);
        return fp;
      }
      return null;
    };

    for (const ev of events) {
      const actor = typeof ev.actor === "string" ? ev.actor : "caller_1";
      const tenantId = typeof ev.tenant_id === "string" ? ev.tenant_id : "t1";
      const requestId = typeof ev.request_id === "string" ? ev.request_id : "r1";
      const payloadHash = typeof ev.payload_hash === "string" ? ev.payload_hash : "payload_v1";
      const corrKey = `${tenantId}:${requestId}`;
      const slotIdx = ensureSlot(actor, tenantId, requestId, payloadHash, false);

      // Deliver request
      const delivRes = applyAtomicStep(
        simState,
        wf,
        { kind: "deliver", slotIndex: slotIdx, payloadHash },
        faultMutant
      );
      if (delivRes) {
        simState = delivRes.nextState;
        if (delivRes.transitionId) transitionIds.push(delivRes.transitionId);
      }

      // Drive this request deterministically until terminal, recovery, or transition cap
      let guardSteps = 0;
      while (isRequestNonterminal(simState.requests[slotIdx], wf) && guardSteps < bounds.max_transitions) {
        guardSteps++;
        const curReq = simState.requests[slotIdx];
        const tr = wf.transitions
          .filter((t) => t.from === curReq.coord_state)
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0];
        if (!tr) break;

        const occKey = `${corrKey}:${tr.id}`;
        const occ = (transitionOccurrences.get(occKey) || 0) + 1;
        transitionOccurrences.set(occKey, occ);

        /** @type {"normal" | "callee_denied" | "lost_response" | "uncertain_before_persist" | "restart_during_lookup" | "unpersisted_commit_reply"} */
        let mode = "normal";
        if (
          consumeMatchingFault("on", tr.id, corrKey, occ, (f) =>
            f === "uncertain_write_before_persist" || f === "transport_timeout"
          )
        ) {
          mode = "uncertain_before_persist";
        } else if (
          tr.is_lookup &&
          consumeMatchingFault("on", tr.id, corrKey, occ, (f) => f === "restart_during_lookup")
        ) {
          mode = "restart_during_lookup";
        } else if (
          consumeMatchingFault("on", tr.id, corrKey, occ, (f) => f === "callee_denied")
        ) {
          mode = "callee_denied";
        } else if (
          faultMutant === "ALLOC-03" &&
          tr.route_id === "commit" &&
          consumeMatchingFault("on", tr.id, corrKey, occ, (f) => f === "respond_before_persistence")
        ) {
          mode = "unpersisted_commit_reply";
        } else if (
          consumeMatchingFault("on", tr.id, corrKey, occ, (f) => f.startsWith("lost_response"))
        ) {
          mode = "lost_response";
        }

        const stepRes = applyAtomicStep(
          simState,
          wf,
          { kind: "transition", slotIndex: slotIdx, transitionId: tr.id, mode },
          faultMutant
        );
        if (!stepRes) break;
        simState = stepRes.nextState;
        if (stepRes.transitionId) transitionIds.push(stepRes.transitionId);

        // Post-transition faults (e.g. coordinator restart or late release after commit)
        if (consumeMatchingFault("after", tr.id, corrKey, occ, (f) => f === "restart")) {
          const rstRes = applyAtomicStep(simState, wf, { kind: "restart", slotIndex: slotIdx }, faultMutant);
          if (rstRes) simState = rstRes.nextState;
        }
        if (consumeMatchingFault("after", tr.id, corrKey, occ, (f) => f === "late_release_after_commit")) {
          const lateRes = applyAtomicStep(simState, wf, { kind: "late_release_probe", slotIndex: slotIdx }, faultMutant);
          if (lateRes) {
            simState = lateRes.nextState;
            if (lateRes.transitionId) transitionIds.push(lateRes.transitionId);
          }
        }
      }
    }
  }

  /** @type {Record<string, string>} */
  const terminalStates = {};
  /** @type {Record<string, { mutating_attempts: number, lookup_attempts: number }>} */
  const counters = {};
  /** @type {string[]} */
  const reviews = [];

  const sortedReqs = [...simState.requests].sort((a, b) =>
    a.corr_key < b.corr_key ? -1 : a.corr_key > b.corr_key ? 1 : 0
  );
  for (const req of sortedReqs) {
    terminalStates[req.corr_key] = req.coord_state;
    counters[req.corr_key] = {
      mutating_attempts: req.mutating_attempts,
      lookup_attempts: req.lookup_attempts,
    };
    if (req.coord_state === wf.recovery && req.review_record) {
      reviews.push(req.corr_key);
    }
  }

  const predicateOk = evaluateScenarioPredicate(scenario.expected_predicate, simState, wf, faultMutant);
  const invariantViolation = checkSimStateInvariants(simState, wf, faultMutant);
  const ok = predicateOk && invariantViolation === null;

  // Force canonical ordering stability via canonicalJson check
  void canonicalJson(terminalStates);

  return {
    ok,
    scenario_id: String(scenario.scenario_id),
    graph_digest: String(graph.graph_digest),
    transition_ids: transitionIds,
    terminal_states: terminalStates,
    counters,
    capacity_remaining: simState.capacity_remaining,
    reviews,
    predicate_ok: predicateOk,
  };
}
