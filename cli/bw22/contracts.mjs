/**
 * BloodWorker 2.2 · Frozen Shared Contracts & Canonical Validators (`BW-022` §6.3, Frozen at G0).
 *
 * Producer -> Consumer contracts (`schema_version: 1`):
 *   1. FabricGraph     (@compiler -> @rules, @model, @runtime)
 *   2. ObligationPlan  (@rules -> @model, @runtime, @release)
 *   3. Scenario        (@model -> @runtime, @interfaces)
 *   4. Evidence        (@model, @runtime -> @release)
 *   5. ReleaseDecision (@release -> @interfaces, CI)
 *   6. Diagnostic      (all producers -> @interfaces)
 *
 * Every test double MUST carry `isFixture: true` or `origin: "fixture"`, and release
 * evaluation strictly rejects any fixture payload even when all assertions pass.
 */
import { canonicalJson, sha256Hex } from "../design/ir.mjs";
import { redactSecrets } from "../design/diagnostics.mjs";

export const BW22_SCHEMA_VERSION = 1;
export const BW22_EVIDENCE_TYPES = Object.freeze(["bounded_model", "workerd", "persisted_state", "mutation"]);
export const BW22_EVIDENCE_VERDICTS = Object.freeze([
  "pass",
  "fail",
  "inconclusive",
  "missing",
  "skipped",
  "stale",
  "unsupported",
]);
export const BW22_RELEASE_VERDICTS = Object.freeze(["pass", "failed", "blocked", "infra_error"]);
export const BW22_OWNERS = Object.freeze(["design", "implementation", "release", "infra"]);
export const BW22_ORIGINS = Object.freeze(["trusted_verifier", "local_diagnostic", "fixture"]);

const DIGEST_64_RE = /^[a-f0-9]{64}$/;
const BW_CODE_RE = /^BW_[A-Z0-9_]{3,60}$/;

export class Bw22ContractError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, any> | null} [details]
   */
  constructor(code, message, details = null) {
    super(`[${code}] ${message}`);
    this.name = "Bw22ContractError";
    this.code = code;
    this.details = details;
  }
}

export { canonicalJson, sha256Hex };

/**
 * Computes a canonical SHA-256 digest of a payload while omitting volatile digest self-fields.
 * @param {Record<string, any>} obj
 * @param {string[]} [omitKeys]
 * @returns {string}
 */
export function computeContractDigest(obj, omitKeys = ["graph_digest", "manifest_digest", "signature"]) {
  const omit = new Set(omitKeys);
  const clone = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (omit.has(k) || v === undefined) continue;
    clone[k] = v;
  }
  return sha256Hex(canonicalJson(clone));
}

/**
 * Maps a BW-022 verdict (`pass` | `failed` | `blocked` | `infra_error`) to its CLI exit code.
 * Precedence for mixed verdicts: `infra_error` (3) > `blocked` (2) > `failed` (1) > `pass` (0).
 * @param {string | string[]} verdictOrList
 * @returns {{ verdict: "pass" | "failed" | "blocked" | "infra_error", exitCode: 0 | 1 | 2 | 3 }}
 */
export function resolveVerdictExitCode(verdictOrList) {
  const list = Array.isArray(verdictOrList) ? verdictOrList : [verdictOrList];
  let bestRank = 0;
  for (const item of list) {
    const v = String(item || "pass").toLowerCase();
    const rank = v === "infra_error" ? 3 : v === "blocked" ? 2 : v === "failed" || v === "fail" ? 1 : 0;
    if (rank > bestRank) bestRank = rank;
  }
  if (bestRank === 3) return { verdict: "infra_error", exitCode: 3 };
  if (bestRank === 2) return { verdict: "blocked", exitCode: 2 };
  if (bestRank === 1) return { verdict: "failed", exitCode: 1 };
  return { verdict: "pass", exitCode: 0 };
}

/**
 * Normalizes and validates a BW-022 Diagnostic (§5).
 * @param {Record<string, any>} raw
 * @returns {Record<string, any>}
 */
export function validateDiagnostic(raw) {
  if (!raw || typeof raw !== "object") {
    throw new Bw22ContractError("BW_DIAGNOSTIC_SCHEMA_INVALID", "Diagnostic must be an object");
  }
  const code = typeof raw.code === "string" ? raw.code.trim() : "";
  if (!BW_CODE_RE.test(code)) {
    throw new Bw22ContractError(
      "BW_DIAGNOSTIC_SCHEMA_INVALID",
      `Diagnostic code '${code}' must match ^BW_[A-Z0-9_]{3,60}$`
    );
  }
  const owner = typeof raw.owner === "string" ? raw.owner.trim() : "";
  if (!BW22_OWNERS.includes(/** @type {any} */ (owner))) {
    throw new Bw22ContractError(
      "BW_DIAGNOSTIC_SCHEMA_INVALID",
      `Diagnostic owner '${owner}' must be one of ${BW22_OWNERS.join(", ")}`
    );
  }
  const loc = raw.location;
  if (!loc || typeof loc !== "object" || typeof loc.file !== "string" || !loc.file.trim() || !Number.isInteger(loc.line) || loc.line < 1) {
    throw new Bw22ContractError(
      "BW_DIAGNOSTIC_SCHEMA_INVALID",
      "Diagnostic requires location: { file: non-empty string, line: integer >= 1 }"
    );
  }
  const repair = typeof raw.repair === "string" ? redactSecrets(raw.repair).trim() : "";
  if (!repair) {
    throw new Bw22ContractError("BW_DIAGNOSTIC_SCHEMA_INVALID", "Diagnostic requires non-empty repair guidance");
  }
  if (/remove\s+assertion|delete\s+obligation|reduce\s+bound|lower\s+max_/i.test(repair)) {
    throw new Bw22ContractError(
      "BW_DIAGNOSTIC_UNSAFE_REPAIR",
      "Diagnostic repair must never suggest removing an assertion or reducing verification bounds"
    );
  }
  if (raw.expected === undefined || raw.observed === undefined) {
    throw new Bw22ContractError("BW_DIAGNOSTIC_SCHEMA_INVALID", "Diagnostic requires both expected and observed fields");
  }
  const peerLoc =
    raw.peer_location &&
    typeof raw.peer_location === "object" &&
    typeof raw.peer_location.file === "string" &&
    Number.isInteger(raw.peer_location.line)
      ? {
          file: redactSecrets(raw.peer_location.file.trim()),
          line: raw.peer_location.line,
          ...(Number.isInteger(raw.peer_location.column) ? { column: raw.peer_location.column } : {}),
        }
      : undefined;

  return {
    code,
    rule_id: typeof raw.rule_id === "string" && raw.rule_id.trim() ? raw.rule_id.trim() : null,
    service: typeof raw.service === "string" && raw.service.trim() ? raw.service.trim() : null,
    operation: typeof raw.operation === "string" && raw.operation.trim() ? raw.operation.trim() : null,
    location: {
      file: redactSecrets(loc.file.trim()),
      line: loc.line,
      ...(Number.isInteger(loc.column) ? { column: loc.column } : {}),
    },
    ...(peerLoc ? { peer_location: peerLoc } : {}),
    expected: redactSecrets(raw.expected),
    observed: redactSecrets(raw.observed),
    repair,
    ...(typeof raw.replay_cmd === "string" && raw.replay_cmd.trim() ? { replay_cmd: redactSecrets(raw.replay_cmd.trim()) } : {}),
    ...(typeof raw.trace_ref === "string" && raw.trace_ref.trim() ? { trace_ref: redactSecrets(raw.trace_ref.trim()) } : {}),
    owner,
    retryable: Boolean(raw.retryable),
  };
}

/**
 * Deterministically sorts BW-022 diagnostics by `(rule_id, service, location.file, location.line, code)` (§5).
 * @param {Array<Record<string, any>>} diagnostics
 * @returns {Array<Record<string, any>>}
 */
export function sortBw22Diagnostics(diagnostics) {
  const validated = (diagnostics || []).map((d) => validateDiagnostic(d));
  return validated.sort((a, b) => {
    const rA = a.rule_id ?? "~";
    const rB = b.rule_id ?? "~";
    if (rA !== rB) return rA < rB ? -1 : 1;
    const sA = a.service ?? "~";
    const sB = b.service ?? "~";
    if (sA !== sB) return sA < sB ? -1 : 1;
    if (a.location.file !== b.location.file) return a.location.file < b.location.file ? -1 : 1;
    if (a.location.line !== b.location.line) return a.location.line - b.location.line;
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  });
}

/**
 * Validates a `FabricGraph` contract (§6.3), checking operation outcome coverage and mandatory `unknown` branch.
 * @param {Record<string, any>} graph
 * @returns {Record<string, any>}
 */
export function validateFabricGraph(graph) {
  if (!graph || typeof graph !== "object" || graph.schema_version !== BW22_SCHEMA_VERSION) {
    throw new Bw22ContractError("BW_GRAPH_SCHEMA_INVALID", "FabricGraph requires schema_version: 1");
  }
  if (typeof graph.graph_id !== "string" || !graph.graph_id.trim()) {
    throw new Bw22ContractError("BW_GRAPH_SCHEMA_INVALID", "FabricGraph requires non-empty graph_id");
  }
  if (typeof graph.graph_digest !== "string" || !DIGEST_64_RE.test(graph.graph_digest)) {
    throw new Bw22ContractError("BW_GRAPH_SCHEMA_INVALID", "FabricGraph requires 64-char hex graph_digest");
  }
  if (!Array.isArray(graph.services) || !Array.isArray(graph.edges) || !Array.isArray(graph.operations) || !Array.isArray(graph.workflows)) {
    throw new Bw22ContractError("BW_GRAPH_SCHEMA_INVALID", "FabricGraph requires services, edges, operations, and workflows arrays");
  }
  const opByCall = new Map();
  for (const op of graph.operations) {
    if (op && typeof op.service === "string" && typeof op.route_id === "string") {
      opByCall.set(`${op.service}.${op.route_id}`, op);
    }
  }
  for (const wf of graph.workflows) {
    const validStates = new Set([
      wf.initial,
      ...(Array.isArray(wf.terminal) ? wf.terminal : []),
      ...(wf.recovery ? [wf.recovery] : []),
    ]);
    for (const tr of wf.transitions || []) {
      if (tr?.from) validStates.add(tr.from);
      for (const nxt of Object.values(tr?.outcomes || {})) {
        if (typeof nxt === "string") validStates.add(nxt);
      }
    }
    for (const tr of wf.transitions || []) {
      const op = opByCall.get(tr.call);
      if (!op) {
        throw new Bw22ContractError(
          "BW_FABRIC_OPERATION_UNRESOLVED",
          `Workflow '${wf.id}' transition '${tr.id}' references unresolved operation '${tr.call}'`,
          { workflow: wf.id, transition: tr.id, call: tr.call }
        );
      }
      const declaredOutcomes = Array.isArray(op.outcomes) ? op.outcomes : [];
      const requiredOutcomes = new Set([...declaredOutcomes, "unknown"]);
      const handled = tr.outcomes && typeof tr.outcomes === "object" ? Object.keys(tr.outcomes) : [];
      for (const reqOut of requiredOutcomes) {
        if (!handled.includes(reqOut)) {
          throw new Bw22ContractError(
            "BW_FABRIC_OUTCOME_MISSING",
            `Transition '${tr.id}' on '${tr.call}' omits required outcome '${reqOut}'`,
            {
              workflow: wf.id,
              transition: tr.id,
              operation: tr.call,
              expected: [...requiredOutcomes].sort(),
              observed: [...handled].sort(),
            }
          );
        }
      }
      for (const h of handled) {
        if (!requiredOutcomes.has(h)) {
          throw new Bw22ContractError(
            "BW_FABRIC_OUTCOME_UNKNOWN",
            `Transition '${tr.id}' on '${tr.call}' names undeclared outcome '${h}'`,
            {
              workflow: wf.id,
              transition: tr.id,
              operation: tr.call,
              expected: [...requiredOutcomes].sort(),
              observed: [...handled].sort(),
            }
          );
        }
      }
    }
  }
  return graph;
}

/**
 * Validates an `ObligationPlan` contract (§6.3).
 * @param {Record<string, any>} plan
 * @param {{ requiredRuleIds?: string[] }} [opts]
 * @returns {Record<string, any>}
 */
export function validateObligationPlan(plan, opts = {}) {
  if (!plan || typeof plan !== "object" || plan.schema_version !== BW22_SCHEMA_VERSION) {
    throw new Bw22ContractError("BW_PLAN_SCHEMA_INVALID", "ObligationPlan requires schema_version: 1");
  }
  if (typeof plan.plan_id !== "string" || !plan.plan_id.trim() || typeof plan.policy_revision !== "string" || !plan.policy_revision.trim()) {
    throw new Bw22ContractError("BW_PLAN_SCHEMA_INVALID", "ObligationPlan requires plan_id and policy_revision");
  }
  if (typeof plan.graph_digest !== "string" || !DIGEST_64_RE.test(plan.graph_digest)) {
    throw new Bw22ContractError("BW_PLAN_SCHEMA_INVALID", "ObligationPlan requires 64-char hex graph_digest");
  }
  if (!Array.isArray(plan.obligations)) {
    throw new Bw22ContractError("BW_PLAN_SCHEMA_INVALID", "ObligationPlan requires obligations array");
  }
  const presentIds = new Set();
  for (const ob of plan.obligations) {
    if (!ob || typeof ob.rule_id !== "string" || !ob.rule_id.trim()) {
      throw new Bw22ContractError("BW_PLAN_SCHEMA_INVALID", "Each obligation requires rule_id");
    }
    if (typeof ob.oracle !== "string" || !ob.oracle.trim()) {
      throw new Bw22ContractError("BW_RULE_ORACLE_MISSING", `Obligation '${ob.rule_id}' is missing required oracle`);
    }
    if (!Array.isArray(ob.evidence_types) || ob.evidence_types.length === 0) {
      throw new Bw22ContractError("BW_PLAN_SCHEMA_INVALID", `Obligation '${ob.rule_id}' requires non-empty evidence_types`);
    }
    presentIds.add(ob.rule_id);
  }
  for (const reqId of opts.requiredRuleIds || []) {
    if (!presentIds.has(reqId)) {
      throw new Bw22ContractError(
        "BW_POLICY_OBLIGATION_REMOVED",
        `Protected required rule '${reqId}' is absent from ObligationPlan`,
        { rule_id: reqId }
      );
    }
  }
  return plan;
}

/**
 * Validates a serialized `Scenario` schedule (§6.3), checking graph_digest alignment.
 * @param {Record<string, any>} scenario
 * @param {{ expectedGraphDigest?: string }} [opts]
 * @returns {Record<string, any>}
 */
export function validateScenario(scenario, opts = {}) {
  if (!scenario || typeof scenario !== "object" || scenario.schema_version !== BW22_SCHEMA_VERSION) {
    throw new Bw22ContractError("BW_SCENARIO_SCHEMA_INVALID", "Scenario requires schema_version: 1");
  }
  if (typeof scenario.scenario_id !== "string" || !scenario.scenario_id.trim()) {
    throw new Bw22ContractError("BW_SCENARIO_SCHEMA_INVALID", "Scenario requires scenario_id");
  }
  if (typeof scenario.graph_digest !== "string" || !DIGEST_64_RE.test(scenario.graph_digest)) {
    throw new Bw22ContractError("BW_SCENARIO_SCHEMA_INVALID", "Scenario requires 64-char hex graph_digest");
  }
  if (opts.expectedGraphDigest && scenario.graph_digest !== opts.expectedGraphDigest) {
    throw new Bw22ContractError(
      "BW_SCENARIO_GRAPH_MISMATCH",
      `Scenario '${scenario.scenario_id}' graph_digest '${scenario.graph_digest}' mismatches active graph '${opts.expectedGraphDigest}'`
    );
  }
  if (!Number.isInteger(scenario.seed) || !Array.isArray(scenario.events) || !Array.isArray(scenario.fault_points)) {
    throw new Bw22ContractError("BW_SCENARIO_SCHEMA_INVALID", "Scenario requires integer seed, events[], and fault_points[]");
  }
  if (typeof scenario.expected_predicate !== "string" || !scenario.expected_predicate.trim()) {
    throw new Bw22ContractError("BW_SCENARIO_SCHEMA_INVALID", "Scenario requires non-empty expected_predicate");
  }
  return scenario;
}

/**
 * Validates an `Evidence` record (§6.3). When `requireTrusted: true`, strictly rejects
 * any fixture or local-diagnostic record (`BW_EVIDENCE_UNTRUSTED_FIXTURE`).
 * @param {Record<string, any>} ev
 * @param {{ requireTrusted?: boolean, expectedGraphDigest?: string }} [opts]
 * @returns {Record<string, any>}
 */
export function validateEvidence(ev, opts = {}) {
  if (!ev || typeof ev !== "object" || ev.schema_version !== BW22_SCHEMA_VERSION) {
    throw new Bw22ContractError("BW_EVIDENCE_SCHEMA_INVALID", "Evidence requires schema_version: 1");
  }
  if (!BW22_EVIDENCE_TYPES.includes(ev.evidence_type)) {
    throw new Bw22ContractError("BW_EVIDENCE_SCHEMA_INVALID", `Unsupported evidence_type '${ev.evidence_type}'`);
  }
  if (!BW22_EVIDENCE_VERDICTS.includes(ev.verdict)) {
    throw new Bw22ContractError("BW_EVIDENCE_SCHEMA_INVALID", `Unsupported evidence verdict '${ev.verdict}'`);
  }
  if (!BW22_ORIGINS.includes(ev.origin)) {
    throw new Bw22ContractError("BW_EVIDENCE_SCHEMA_INVALID", `Unsupported evidence origin '${ev.origin}'`);
  }
  if (typeof ev.graph_digest !== "string" || !DIGEST_64_RE.test(ev.graph_digest)) {
    throw new Bw22ContractError("BW_EVIDENCE_SCHEMA_INVALID", "Evidence requires 64-char hex graph_digest");
  }
  if (opts.expectedGraphDigest && ev.graph_digest !== opts.expectedGraphDigest) {
    throw new Bw22ContractError("BW_EVIDENCE_GRAPH_MISMATCH", "Evidence graph_digest does not match active FabricGraph");
  }
  if (opts.requireTrusted && (ev.isFixture === true || ev.origin === "fixture" || ev.origin !== "trusted_verifier")) {
    throw new Bw22ContractError(
      "BW_EVIDENCE_UNTRUSTED_FIXTURE",
      `Fixture or untrusted evidence (origin='${ev.origin}', isFixture=${Boolean(ev.isFixture)}) cannot authorize release`
    );
  }
  return ev;
}

/**
 * Validates a `ReleaseDecision` (§6.3), enforcing target binding.
 * @param {Record<string, any>} decision
 * @param {{ expectedTarget?: string, disallowFixtures?: boolean }} [opts]
 * @returns {Record<string, any>}
 */
export function validateReleaseDecision(decision, opts = {}) {
  if (!decision || typeof decision !== "object" || decision.schema_version !== BW22_SCHEMA_VERSION) {
    throw new Bw22ContractError("BW_DECISION_SCHEMA_INVALID", "ReleaseDecision requires schema_version: 1");
  }
  if (typeof decision.manifest_id !== "string" || !decision.manifest_id.trim() || typeof decision.run_id !== "string" || !decision.run_id.trim()) {
    throw new Bw22ContractError("BW_DECISION_SCHEMA_INVALID", "ReleaseDecision requires manifest_id and run_id");
  }
  if (!BW22_RELEASE_VERDICTS.includes(decision.verdict)) {
    throw new Bw22ContractError("BW_DECISION_SCHEMA_INVALID", `Invalid ReleaseDecision verdict '${decision.verdict}'`);
  }
  if (!Array.isArray(decision.blockers)) {
    throw new Bw22ContractError("BW_DECISION_SCHEMA_INVALID", "ReleaseDecision requires ordered blockers array");
  }
  if (opts.disallowFixtures && decision.isFixture === true) {
    throw new Bw22ContractError("BW_EVIDENCE_UNTRUSTED_FIXTURE", "Fixture ReleaseDecision cannot authorize deployment");
  }
  if (opts.expectedTarget && decision.target !== opts.expectedTarget) {
    throw new Bw22ContractError(
      "BW_RELEASE_TARGET_MISMATCH",
      `ReleaseDecision for target '${decision.target}' cannot be reused for target '${opts.expectedTarget}'`
    );
  }
  return decision;
}

/**
 * G0 lightweight static missing-outcome probe on a raw `fabric.blood` source string
 * (confirms `negatives/missing-outcome.fabric.blood` fails with `BW_FABRIC_OUTCOME_MISSING`
 * before `workerd` or cloud credentials are needed).
 * @param {string} source
 * @param {string} [filePath]
 * @returns {{ ok: boolean, diagnostics: Array<Record<string, any>> }}
 */
export function checkRawWorkflowOutcomeCompleteness(source, filePath = "fabric.blood") {
  const lines = String(source || "").split(/\r?\n/);
  const diagnostics = [];
  for (let i = 0; i < lines.length; i++) {
    const lineNo = i + 1;
    const trimmed = lines[i].trim();
    const m = /^\/\/\/?\s+@(?:bloodworker|bw|drippy)\.transition\s+(.+)$/.exec(trimmed);
    if (!m) continue;
    const rest = m[1];
    const idMatch = /\bid="([^"]+)"/.exec(rest);
    const callMatch = /\bcall="([^"]+)"/.exec(rest);
    const outMatch = /\boutcomes="([^"]*)"/.exec(rest);
    const trId = idMatch ? idMatch[1] : `transition_${lineNo}`;
    const call = callMatch ? callMatch[1] : "unknown.call";
    const pairs = outMatch
      ? outMatch[1]
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
    const labels = pairs.map((p) => p.split(":")[0].trim()).filter(Boolean);
    if (!labels.includes("unknown")) {
      diagnostics.push(
        validateDiagnostic({
          code: "BW_FABRIC_OUTCOME_MISSING",
          rule_id: "ALLOC-03",
          service: call.split(".")[0] || "unknown",
          operation: call,
          location: { file: filePath, line: lineNo },
          expected: [...new Set([...labels, "unknown"])].sort(),
          observed: labels,
          repair: "Handle an unknown remote outcome by transitioning to reconciliation and querying authoritative state.",
          owner: "design",
          retryable: false,
        })
      );
    }
  }
  return { ok: diagnostics.length === 0, diagnostics: sortBw22Diagnostics(diagnostics) };
}
