/**
 * Generic Scenario Registration and Execution Harness for BloodWorker 2.0.
 */
import { validateCapabilityRequirements } from "../capabilities/registry.mjs";
import { registerBuiltinScenarios } from "./builtins.mjs";
import { bootMesh } from "./mesh-runner.mjs";
import * as observer from "./observer.mjs";

const SCENARIOS = new Map();
let builtinsLoaded = false;

export class ScenarioError extends Error {
  constructor(code, message, details = {}) {
    super(`[${code}] ${message}`);
    this.name = "ScenarioError";
    this.code = code;
    Object.assign(this, details);
  }
}

/**
 * Lazily registers all built-in BloodWorker 2.0 scenarios (SL-*, GC-*, FAB-*)
 * without clobbering any custom scenarios registered by callers or unit tests.
 */
export function ensureBuiltinScenariosLoaded({ force = false } = {}) {
  if (force) {
    builtinsLoaded = false;
  }
  if (builtinsLoaded) {
    return false;
  }
  builtinsLoaded = true;
  registerBuiltinScenarios((id, def) => {
    if (!force && SCENARIOS.has(id)) {
      return getScenario(id);
    }
    return registerScenario(id, { ...def, overwrite: force });
  });
  return true;
}

/**
 * Register a named verification scenario.
 *
 * @param {string} id - Unique scenario identifier (e.g. "hops-p0")
 * @param {{ title?: string, description?: string, capabilities?: string[], tags?: string[], overwrite?: boolean, run: (ctx: object) => Promise<object> | object }} def
 */
export function registerScenario(id, def) {
  if (typeof id !== "string" || !id.trim()) {
    throw new ScenarioError("INVALID_SCENARIO_ID", "Scenario id must be a non-empty string");
  }
  const key = id.trim();
  if (!def || typeof def !== "object" || typeof def.run !== "function") {
    throw new ScenarioError("INVALID_SCENARIO_DEF", `Scenario '${key}' must provide a run(ctx) function`);
  }
  if (SCENARIOS.has(key) && !def.overwrite) {
    throw new ScenarioError(
      "DUPLICATE_SCENARIO",
      `Scenario '${key}' is already registered (pass overwrite: true to replace)`
    );
  }

  const record = {
    id: key,
    title: typeof def.title === "string" && def.title.trim() ? def.title.trim() : key,
    description: typeof def.description === "string" ? def.description.trim() : "",
    capabilities: Array.isArray(def.capabilities) ? [...def.capabilities] : [],
    tags: Array.isArray(def.tags) ? [...def.tags] : [],
    run: def.run,
  };
  SCENARIOS.set(key, record);
  return {
    id: record.id,
    title: record.title,
    description: record.description,
    capabilities: [...record.capabilities],
    tags: [...record.tags],
  };
}

export function unregisterScenario(id) {
  if (typeof id !== "string") return false;
  return SCENARIOS.delete(id.trim());
}

export function clearScenarios() {
  SCENARIOS.clear();
  builtinsLoaded = false;
}

export function getScenario(id) {
  if (typeof id !== "string" || !id.trim()) return null;
  return SCENARIOS.get(id.trim()) || null;
}

/**
 * List metadata for all registered scenarios in deterministic ID order.
 */
export function listScenarios() {
  if (SCENARIOS.size === 0) {
    ensureBuiltinScenariosLoaded();
  }
  return [...SCENARIOS.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, title, description, capabilities, tags }) => ({
      id,
      title,
      description,
      capabilities: [...capabilities],
      tags: [...tags],
    }));
}

/**
 * Execute a registered scenario by ID with capability validation, timing,
 * and structured pass/fail reporting.
 */
export async function runNamedScenario(scenarioId, opts = {}) {
  if (SCENARIOS.size === 0) {
    ensureBuiltinScenariosLoaded();
  }
  const scenario = getScenario(scenarioId);
  if (!scenario) {
    throw new ScenarioError(
      "SCENARIO_NOT_FOUND",
      `Unknown scenario '${scenarioId}'. Registered: ${listScenarios().map((s) => s.id).join(", ") || "none"}`,
      { scenarioId }
    );
  }

  const startedAt = new Date().toISOString();
  const t0 = Date.now();

  const capCheck = validateCapabilityRequirements(scenario.capabilities, {
    requireLocalExecution: opts.requireLocalExecution === true,
    requireLocalVerification: opts.requireLocalVerification === true,
    requireStagingVerification: opts.requireStagingVerification === true,
  });

  if (!capCheck.ok) {
    return {
      ok: false,
      scenarioId: scenario.id,
      title: scenario.title,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - t0,
      capabilities: capCheck,
      error: {
        code: "CAPABILITY_REQUIREMENT_FAILED",
        message: `Capability requirements failed for scenario '${scenario.id}'`,
        unknown: capCheck.unknown,
        unsupportedLocal: capCheck.unsupportedLocal,
        unsupportedLocalVerification: capCheck.unsupportedLocalVerification,
        unsupportedStaging: capCheck.unsupportedStaging,
      },
    };
  }

  const ctx = {
    scenarioId: scenario.id,
    opts,
    capabilities: capCheck,
    bootMesh,
    observer,
  };

  try {
    const result = await scenario.run(ctx);
    const finishedAt = new Date().toISOString();
    const ok = result && typeof result === "object" && "ok" in result ? Boolean(result.ok) : true;
    return {
      ok,
      scenarioId: scenario.id,
      title: scenario.title,
      startedAt,
      finishedAt,
      durationMs: Date.now() - t0,
      capabilities: capCheck,
      result: result ?? null,
    };
  } catch (err) {
    return {
      ok: false,
      scenarioId: scenario.id,
      title: scenario.title,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - t0,
      capabilities: capCheck,
      error: {
        code: typeof err?.code === "string" ? err.code : "SCENARIO_EXECUTION_ERROR",
        message: err?.message || String(err),
      },
    };
  }
}
