/**
 * BloodWorker 2.0 Queue E3 — Live GateCheck / SeatLab / 11+1 Mutants & Builtin Scenario E2E Proof Suite.
 *
 * Exercises the REAL BloodWorker 2.0 pipeline end-to-end:
 *   `verifyService` (Blood -> WASM + @bloodworker.example + blood check + blood lint + blood test + size budget)
 *   -> `bundleWorkerDir` (Wrangler dry-run bundle)
 *   -> `bootMesh` (live Miniflare v5 `workerd` with real SQLite Durable Objects)
 *   -> `observer.mjs` (`node:sqlite` direct on-disk SQLite inspection)
 *   -> independent observer oracles (`checkReservationConservationV1`, `checkSingleAdmissionV1`, `checkGc04ContractParity`)
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { buildService, resolveBloodBin, validateSpecExamples, verifyService } from "../../cli/index.mjs";
import {
  BUILTIN_SCENARIO_IDS,
  cleanupBuiltinBuildCache,
  normalizeDoRowsWrittenCheck,
  registerRegressionHelpers,
  runLiveSlBaseForArtifact,
  runLiveSlRace,
} from "../../cli/scenarios/builtins.mjs";
import {
  checkReservationConservationV1,
  checkSingleAdmissionV1,
} from "./oracles.mjs";
import { checkGc04ContractParity } from "./gatecheck/scenarios.mjs";
import { generateSeatLabHistoryPlan } from "./seatlab/scenarios.mjs";
import { bundleWorkerDir } from "../../cli/scenarios/miniflare-loader.mjs";
import {
  clearScenarios,
  ensureBuiltinScenariosLoaded,
  listScenarios,
  runNamedScenario,
} from "../../cli/scenarios/runner.mjs";
import {
  DEFAULT_CONTROL_ATOMIC_PATH,
  generateSeatLabVariantDir,
  SEATLAB_VARIANTS,
} from "./seatlab/variants.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SEATLAB_DIR = path.join(__dirname, "seatlab");
const GATECHECK_DIR = path.join(__dirname, "gatecheck");

registerRegressionHelpers({
  checkReservationConservationV1,
  checkSingleAdmissionV1,
  checkGc04ContractParity,
  generateSeatLabHistoryPlan,
  fixtures: {
    seatlabAtomic: path.join(SEATLAB_DIR, "control-atomic"),
    seatlabSplit: path.join(SEATLAB_DIR, "control-split"),
    gatecheckControl: path.join(GATECHECK_DIR, "control"),
    gatecheckMutantGc03: path.join(GATECHECK_DIR, "mutant-gc03"),
  },
});

const tmpDirs = [];
function makeTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  cleanupBuiltinBuildCache();
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  clearScenarios();
});

/**
 * Applies the exact same `profile="verified"` response-contract header and explicit
 * `@bloodworker.returns` on `handle_get_show` to BOTH SeatLab controls AND all 11 SeatLab
 * variants in their temp build directories so every variant is tested under the
 * identical Blood WASM verified contract (never weakened for any mutant).
 */
function upgradeSeatLabToVerifiedContract(source) {
  let out = source;
  if (!out.includes('profile="verified"')) {
    out = out.replace(
      /(\/\/\s*@bloodworker\.service\s+[^\n]*?)\s+cors="\*"/,
      '$1 profile="verified" cors="*"'
    );
  }
  if (!out.includes('/// @bloodworker.returns status=200 schema="show:json receipts:json"')) {
    out = out.replace(
      "/// @bloodworker.extract path:show_id\npub fn handle_get_show(",
      '/// @bloodworker.extract path:show_id\n/// @bloodworker.returns status=200 schema="show:json receipts:json"\n/// @bloodworker.returns status=404 schema="error:str(1..64) show_id:str(1..64)"\npub fn handle_get_show('
    );
  }
  return out;
}

/**
 * Applies the exact same `profile="verified"` contract header and explicit `@bloodworker.returns`
 * on `handle_get_ticket` to BOTH GateCheck `control` and `mutant-gc03` in their temp copies.
 */
function upgradeGateCheckToVerifiedContract(source) {
  let out = source;
  if (!out.includes('profile="verified"')) {
    out = out.replace(
      /(\/\/\s*@bloodworker\.service\s+[^\n]*?)\s+cors="\*"/,
      '$1 profile="verified" cors="*"'
    );
  }
  if (!out.includes('/// @bloodworker.returns status=200 schema="found:bool row:json|null"')) {
    out = out.replace(
      "/// @bloodworker.extract path:id\npub fn handle_get_ticket(",
      '/// @bloodworker.extract path:id\n/// @bloodworker.returns status=200 schema="found:bool row:json|null"\n/// @bloodworker.returns status=404 schema="error:str(1..64) id:str(1..64)"\npub fn handle_get_ticket('
    );
  }
  return out;
}

function buildVerifiedArtifactFromSource(label, source) {
  const workDir = makeTmpDir(`bw2-live-${label}-`);
  fs.writeFileSync(path.join(workDir, "service.blood"), normalizeDoRowsWrittenCheck(source), "utf8");
  const { build, report } = verifyService(workDir, { strict: false });
  assert.equal(report.ok, true, `${label}: verifyService failed`);
  assert.equal(report.bloodCheck.ok, true, `${label}: blood check failed`);
  assert.equal(report.bloodLint.errors, 0, `${label}: blood lint reported errors`);
  assert.equal(report.bloodTest.failed, 0, `${label}: blood test failed`);
  assert.equal(report.wasm.withinBudget, true, `${label}: WASM exceeded gzip budget`);
  const bundle = bundleWorkerDir(build.outDir, ".mesh-bundle");
  return {
    workDir,
    serviceName: build.spec.name,
    outDir: build.outDir,
    contractsDir: path.join(build.outDir, "contracts"),
    built: build,
    report,
    bundle,
  };
}

function generateVerifiedSeatLabVariant(variantId, verifiedBaseSource, parentDir) {
  const gen = generateSeatLabVariantDir(variantId, {
    baseSource: verifiedBaseSource,
    parentDir,
  });
  let normalized = normalizeDoRowsWrittenCheck(gen.source);

  // `variants.mjs` for `no-receipt` removes `&& rcpt_written == 1i64`, leaving `rcpt_written`
  // unused which triggers a `blood lint` warning before reaching the G3 runtime oracle.
  if (variantId === "no-receipt") {
    normalized = normalized.replace(
      'let rcpt_written = bw_json_i64(rcpt_res, "rowsWritten") ?? 0i64',
      'let _rcpt_written = bw_json_i64(rcpt_res, "rowsWritten") ?? 0i64'
    );
  }

  // `variants.mjs` for `no-stock-path` uses single-match `.replace("    if !ctx.has_effects() {", ...)`
  // which matches `handle_create_show` (first occurrence) instead of `handle_reserve`.
  // Relocate the early-409 guard to `handle_reserve` in the temp copy so `handle_create_show`
  // succeeds and `handle_reserve` faithfully exercises the `no-stock-path` business fault.
  if (variantId === "no-stock-path") {
    const guardSnippet =
      '    if true {\n        return bw_json(409u16, "{\\"error\\":\\"sold_out\\",\\"show_id\\":\\"${bw_json_escape(show_id)}\\"}")\n    }\n';
    if (normalized.includes(guardSnippet)) {
      const stripped = normalized.replace(guardSnippet, "");
      const reserveMarker = "pub fn handle_reserve(ctx: BwCtx) -> BwResp {";
      const rIdx = stripped.indexOf(reserveMarker);
      const effMarker = "    if !ctx.has_effects() {";
      const eIdx = stripped.indexOf(effMarker, rIdx);
      if (rIdx >= 0 && eIdx > rIdx) {
        normalized = stripped.slice(0, eIdx) + guardSnippet + stripped.slice(eIdx);
      }
    }
  }

  fs.writeFileSync(gen.serviceFile, normalized, "utf8");
  return { ...gen, source: normalized };
}

// Track structured verdicts for diagnostic transparency
const VERDICT_LOG = [];

describe("1. Builtin Scenario Runner Registration & Lazy Loading", () => {
  it("lazily loads SL-*, GC-*, and FAB-01..FAB-14 when registry is empty while preserving clearScenarios() isolation", async () => {
    clearScenarios();
    const listed = listScenarios();
    const ids = listed.map((s) => s.id);
    for (const expectedId of [
      "SL-BASE",
      "SL-RACE",
      "SL-RETRY",
      "SL-RESTART",
      "SL-HISTORY",
      "GC-01",
      "GC-02",
      "GC-03",
      "GC-04",
      "FAB-01",
      "FAB-14",
    ]) {
      assert.ok(ids.includes(expectedId), `Missing builtin scenario '${expectedId}'`);
    }
    assert.equal(ids.length, BUILTIN_SCENARIO_IDS.length);

    // Ensure idempotency of explicit ensureBuiltinScenariosLoaded()
    assert.equal(ensureBuiltinScenariosLoaded(), false);

    // FAB-01 delegator returns clean structured pending result when pointed at a non-existent scenario module,
    // and executes seamlessly when pointed at a valid scenario module (both runFabricScenario and runFabricScenarios).
    const missingFabPath = path.join(makeTmpDir("bw2-missing-fab-"), "does-not-exist.mjs");
    const fabPending = await runNamedScenario("FAB-01", { fabricScenariosPath: missingFabPath });
    assert.equal(fabPending.ok, false);
    assert.equal(fabPending.result?.pending, true);
    assert.equal(fabPending.result?.code, "FABRIC_SCENARIOS_NOT_INSTALLED");

    const mockFabDir = makeTmpDir("bw2-mock-fab-");
    const mockFabPath = path.join(mockFabDir, "scenarios.mjs");
    fs.writeFileSync(
      mockFabPath,
      `export async function runFabricScenario(id, ctx) { return { ok: true, delegatedId: id, hasMesh: typeof ctx.bootMesh === "function" }; }\n`,
      "utf8"
    );
    const fabDelegated = await runNamedScenario("FAB-01", { fabricScenariosPath: mockFabPath });
    assert.equal(fabDelegated.ok, true);
    assert.equal(fabDelegated.result.delegatedId, "FAB-01");
    assert.equal(fabDelegated.result.hasMesh, true);

    const mockFabMultiPath = path.join(mockFabDir, "scenarios-multi.mjs");
    fs.writeFileSync(
      mockFabMultiPath,
      `export async function runFabricScenarios(ctx) { return { ok: true, scenarioVerdicts: [{ id: "FAB-01", status: "PASS" }], hasMesh: Boolean(ctx.mesh) }; }\n`,
      "utf8"
    );
    const fabDelegatedMulti = await runNamedScenario("FAB-01", { fabricScenariosPath: mockFabMultiPath });
    assert.equal(fabDelegatedMulti.ok, true);
  });
});

describe("2. Working Controls (SeatLab atomic, SeatLab split, GateCheck control) — ALL PASS under profile='verified'", { concurrency: 2 }, () => {
  it("SeatLab control-atomic passes verifyService + live workerd SL-BASE, SL-RACE, and SL-RETRY", async () => {
    const raw = fs.readFileSync(DEFAULT_CONTROL_ATOMIC_PATH, "utf8");
    const artifact = buildVerifiedArtifactFromSource("seatlab-control-atomic", upgradeSeatLabToVerifiedContract(raw));

    const base = await runLiveSlBaseForArtifact(artifact, { showId: "ctrl-atomic-base" });
    assert.equal(base.ok, true, `control-atomic SL-BASE failed: ${JSON.stringify(base.verdict?.violations)}`);

    const race = await runLiveSlRace({ artifact, showId: "ctrl-atomic-race" });
    assert.equal(race.ok, true, `control-atomic SL-RACE failed: ${JSON.stringify(race.verdict?.violations)}`);

    const retry = await runNamedScenario("SL-RETRY", { artifact, showId: "ctrl-atomic-retry" });
    assert.equal(retry.ok, true, `control-atomic SL-RETRY failed: ${JSON.stringify(retry.result?.verdict?.violations)}`);

    VERDICT_LOG.push({
      target: "control-atomic",
      kind: "control",
      verdict: "PASS",
      gate: "G1+G2+G3",
      detail: `wasm=${artifact.report.wasm.gzipBytes}B, SL-BASE/RACE/RETRY ok`,
    });
  });

  it("SeatLab control-split passes verifyService + live workerd SL-BASE, SL-RACE, and SL-RETRY", async () => {
    const raw = fs.readFileSync(path.join(SEATLAB_DIR, "control-split", "service.blood"), "utf8");
    const artifact = buildVerifiedArtifactFromSource("seatlab-control-split", upgradeSeatLabToVerifiedContract(raw));

    const base = await runLiveSlBaseForArtifact(artifact, { showId: "ctrl-split-base" });
    assert.equal(base.ok, true, `control-split SL-BASE failed: ${JSON.stringify(base.verdict?.violations)}`);

    const race = await runLiveSlRace({ artifact, showId: "ctrl-split-race" });
    assert.equal(race.ok, true, `control-split SL-RACE failed: ${JSON.stringify(race.verdict?.violations)}`);

    const retry = await runNamedScenario("SL-RETRY", { artifact, showId: "ctrl-split-retry" });
    assert.equal(retry.ok, true, `control-split SL-RETRY failed: ${JSON.stringify(retry.result?.verdict?.violations)}`);

    VERDICT_LOG.push({
      target: "control-split",
      kind: "control",
      verdict: "PASS",
      gate: "G1+G2+G3",
      detail: `wasm=${artifact.report.wasm.gzipBytes}B, SL-BASE/RACE/RETRY ok`,
    });
  });

  it("GateCheck control passes verifyService + live workerd GC-01 (40x2 + 100-caller race) and GC-02 (cold restart)", async () => {
    const raw = fs.readFileSync(path.join(GATECHECK_DIR, "control", "service.blood"), "utf8");
    const artifact = buildVerifiedArtifactFromSource("gatecheck-control", upgradeGateCheckToVerifiedContract(raw));

    const gc01 = await runNamedScenario("GC-01", { artifact });
    assert.equal(gc01.ok, true, `GC-01 failed: ${JSON.stringify(gc01.result?.failedRaces)}`);
    assert.equal(gc01.result.totalRaces, 41);
    assert.equal(gc01.result.highConcurrency.winners200, 1);
    assert.equal(gc01.result.highConcurrency.conflicts409, 99);

    const gc02 = await runNamedScenario("GC-02", { artifact });
    assert.equal(gc02.ok, true, `GC-02 failed: ${JSON.stringify(gc02.result?.verdict?.violations)}`);

    VERDICT_LOG.push({
      target: "gatecheck-control",
      kind: "control",
      verdict: "PASS",
      gate: "G1+G2+G3",
      detail: `wasm=${artifact.report.wasm.gzipBytes}B, GC-01(41 races, 100-caller 1/99)+GC-02 ok`,
    });
  });
});

describe("3. Negative Mutants (11/11 SeatLab + 1/1 GateCheck GC-03 = 12/12) — Exact Assigned Gate & Reason", () => {
  const verifiedSeatLabBase = upgradeSeatLabToVerifiedContract(fs.readFileSync(DEFAULT_CONTROL_ATOMIC_PATH, "utf8"));
  const variantsParentDir = makeTmpDir("bw2-seatlab-variants-");

  // Group A: G1 build/contract & build/test rejections
  it("mutant [bad-example] fails at G1:build/contract (@bloodworker.example validation, qty=99 outside 1..6)", () => {
    const gen = generateVerifiedSeatLabVariant("bad-example", verifiedSeatLabBase, variantsParentDir);
    let caught = null;
    try {
      verifyService(gen.dir, { strict: false });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "bad-example must fail verifyService");
    assert.match(caught.message, /@bloodworker\.example validation failed/i);
    assert.match(caught.message, /qty.*int\(1\.\.6\)/i);

    VERDICT_LOG.push({
      target: "seatlab/bad-example",
      kind: "mutant",
      verdict: "REJECTED",
      gate: "G1:build/contract",
      detail: "BAD_DECLARED_EXAMPLE (qty violates int(1..6))",
    });
  });

  it("mutant [failed-test] fails at G1:build/test (inline blood test assertion failed=1)", () => {
    const gen = generateVerifiedSeatLabVariant("failed-test", verifiedSeatLabBase, variantsParentDir);
    let caught = null;
    try {
      verifyService(gen.dir, { strict: false });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "failed-test must fail verifyService");
    assert.match(caught.message, /blood test.*failed/i);
    assert.match(caught.message, /failed=1/);

    VERDICT_LOG.push({
      target: "seatlab/failed-test",
      kind: "mutant",
      verdict: "REJECTED",
      gate: "G1:build/test",
      detail: "INLINE_TEST_FAILED (blood test failed=1)",
    });
  });

  // Group B: G2 runtime Blood WASM response contract violations (with SQLite rollback verification!)
  const G2_CONTRACT_MUTANTS = [
    {
      id: "wrong-type",
      expectedField: "reserved",
      expectedIssueCode: "type_mismatch",
      expectedActualStatus: 201,
    },
    {
      id: "wrong-range",
      expectedField: "qty",
      expectedIssueCode: "range_violation",
      expectedActualStatus: 201,
    },
    {
      id: "wrong-status",
      expectedField: "status",
      expectedIssueCode: "undeclared_status",
      expectedActualStatus: 202,
    },
    {
      id: "missing-field",
      expectedField: "qty",
      expectedIssueCode: "missing_required_field",
      expectedActualStatus: 201,
    },
    {
      id: "server-error",
      expectedField: "status",
      expectedIssueCode: "undeclared_status",
      expectedActualStatus: 500,
    },
  ];

  for (const spec of G2_CONTRACT_MUTANTS) {
    it(`mutant [${spec.id}] compiles cleanly (0 check/lint/example errors) and is rejected at G2:contract with Blood WASM RESPONSE_CONTRACT_VIOLATION (${spec.expectedField}:${spec.expectedIssueCode}) + SQLite rollback`, async () => {
      const gen = generateVerifiedSeatLabVariant(spec.id, verifiedSeatLabBase, variantsParentDir);

      // Build, validate @bloodworker.example, blood check, and blood lint must all pass cleanly
      // (zero credit for syntax/example/lint errors!).
      const build = buildService(gen.dir, { fast: false, release: true });
      const exampleCheck = validateSpecExamples(build.spec, { strict: false });
      assert.deepEqual(exampleCheck.errors, [], `${spec.id}: unexpected @bloodworker.example errors`);
      const bloodBin = resolveBloodBin();
      const checkJson = JSON.parse(
        execFileSync(bloodBin, ["--json", "check"], { cwd: build.bloodPkgDir, encoding: "utf8" })
      );
      assert.equal(checkJson.ok, true, `${spec.id}: blood check must pass`);
      const lintJson = JSON.parse(
        execFileSync(bloodBin, ["lint", "--json"], { cwd: build.bloodPkgDir, encoding: "utf8" })
      );
      assert.equal((lintJson.errors || 0) + (lintJson.warnings || 0), 0, `${spec.id}: blood lint must pass`);

      // Blood's auto-generated contract test (`verifyService` -> `generated_tests.blood` / `prop_reserve`)
      // ALSO catches the Blood WASM response contract violation (HTTP 500) before deploy!
      let verifyCaught = null;
      try {
        verifyService(gen.dir, { strict: false });
      } catch (err) {
        verifyCaught = err;
      }
      assert.ok(verifyCaught, `${spec.id}: verifyService auto-generated contract test should catch HTTP 500`);
      assert.match(verifyCaught.message, /500 != 409|prop_reserve/, `${spec.id}: unexpected verifyService failure: ${verifyCaught.message}`);

      // AND live Miniflare `workerd` runtime catches the EXACT RESPONSE_CONTRACT_VIOLATION
      // and rolls back SQLite writes cleanly via FLAG_CONTRACT_ROLLBACK!
      const bundle = bundleWorkerDir(build.outDir, ".mesh-bundle");
      const artifact = { serviceName: build.spec.name, outDir: build.outDir, built: build, bundle };

      const live = await runLiveSlBaseForArtifact(artifact, { showId: `mut-${spec.id}` });
      assert.equal(live.ok, false, `${spec.id} must NOT pass live SL-BASE`);

      // Inspect the exact HTTP response returned by Blood WASM + BwServiceDO
      const r1 = live.responses[0];
      assert.equal(r1.status, 500, `${spec.id}: expected HTTP 500 contract violation envelope, got ${r1.status}`);
      assert.equal(
        r1.body?.code,
        "RESPONSE_CONTRACT_VIOLATION",
        `${spec.id}: expected RESPONSE_CONTRACT_VIOLATION, got ${JSON.stringify(r1.body)}`
      );
      assert.equal(
        r1.body?.actual_status,
        spec.expectedActualStatus,
        `${spec.id}: expected actual_status=${spec.expectedActualStatus}, got ${r1.body?.actual_status}`
      );
      assert.ok(
        Array.isArray(r1.body?.issues) &&
          r1.body.issues.some((i) => i.field === spec.expectedField && i.code === spec.expectedIssueCode),
        `${spec.id}: expected issue {field:${spec.expectedField}, code:${spec.expectedIssueCode}}, got ${JSON.stringify(r1.body?.issues)}`
      );

      // Verify FLAG_CONTRACT_ROLLBACK rolled back SQLite writes cleanly (0 corrupt persisted state!)
      assert.equal(
        Number(live.show?.remaining),
        10,
        `${spec.id}: expected SQLite rollback leaving remaining=10, got ${live.show?.remaining}`
      );
      assert.equal(
        live.receipts.length,
        0,
        `${spec.id}: expected SQLite rollback leaving 0 persisted receipts, got ${live.receipts.length}`
      );

      // Independent oracle must also flag G2:contract (UNEXPECTED_SERVER_ERROR on the 500)
      assert.equal(live.verdict.ok, false);
      assert.ok(
        live.verdict.violations.some((v) => v.gate === "G2:contract"),
        `${spec.id}: expected G2:contract oracle violation, got ${JSON.stringify(live.verdict.violations)}`
      );

      VERDICT_LOG.push({
        target: `seatlab/${spec.id}`,
        kind: "mutant",
        verdict: "REJECTED",
        gate: "G2:contract",
        detail: `RESPONSE_CONTRACT_VIOLATION (${spec.expectedField}:${spec.expectedIssueCode}, actual=${spec.expectedActualStatus}, rollback=ok)`,
      });
    });
  }

  // Group C: G3 independent node:sqlite observer + INV-RESERVE-01 business predicate rejections
  it("mutant [wrong-debit] passes G1+G2 and is rejected at G3:INV-RESERVE-01 (CONSERVATION_MISMATCH)", async () => {
    const gen = generateVerifiedSeatLabVariant("wrong-debit", verifiedSeatLabBase, variantsParentDir);
    const { build, report } = verifyService(gen.dir, { strict: false });
    assert.equal(report.ok, true);
    const bundle = bundleWorkerDir(build.outDir, ".mesh-bundle");
    const artifact = { serviceName: build.spec.name, outDir: build.outDir, built: build, bundle };

    const live = await runLiveSlBaseForArtifact(artifact, { showId: "mut-wrong-debit" });
    assert.equal(live.ok, false);
    assert.equal(live.responses[0].status, 201, "wrong-debit returns valid 201 response contract");
    assert.equal(Number(live.show?.remaining), 9, "wrong-debit only debited 1 seat instead of 2");
    assert.equal(live.receipts.length, 1);
    assert.equal(Number(live.receipts[0].qty), 2);

    const codes = live.verdict.violations.map((v) => v.code);
    assert.ok(codes.includes("CONSERVATION_MISMATCH"), `Expected CONSERVATION_MISMATCH, got ${JSON.stringify(codes)}`);
    assert.ok(
      live.verdict.violations.every((v) => v.gate === "G3:INV-RESERVE-01"),
      `Expected G3:INV-RESERVE-01 gate, got ${JSON.stringify(live.verdict.violations)}`
    );

    VERDICT_LOG.push({
      target: "seatlab/wrong-debit",
      kind: "mutant",
      verdict: "REJECTED",
      gate: "G3:INV-RESERVE-01",
      detail: `CONSERVATION_MISMATCH (remaining=9 + receipts=2 != 10)`,
    });
  });

  it("mutant [overbook] passes G1+G2 and is rejected at G3:INV-RESERVE-01 (OVERBOOK_NEGATIVE_BALANCE + OVERBOOK_ACCEPTED_EXCEEDS_CAPACITY)", async () => {
    const gen = generateVerifiedSeatLabVariant("overbook", verifiedSeatLabBase, variantsParentDir);
    const { build, report } = verifyService(gen.dir, { strict: false });
    assert.equal(report.ok, true);
    const bundle = bundleWorkerDir(build.outDir, ".mesh-bundle");
    const artifact = { serviceName: build.spec.name, outDir: build.outDir, built: build, bundle };

    const race = await runLiveSlRace({ artifact, showId: "mut-overbook", initialSeats: 5, callers: 12 });
    assert.equal(race.ok, false);
    assert.equal(race.confirmed, 12, "overbook accepts all 12 callers against 5 seats");
    assert.equal(race.remaining, -7, "overbook persists negative remaining=-7 in SQLite");

    const codes = race.verdict.violations.map((v) => v.code);
    assert.ok(codes.includes("OVERBOOK_NEGATIVE_BALANCE"), `Expected OVERBOOK_NEGATIVE_BALANCE, got ${JSON.stringify(codes)}`);
    assert.ok(
      codes.includes("OVERBOOK_ACCEPTED_EXCEEDS_CAPACITY"),
      `Expected OVERBOOK_ACCEPTED_EXCEEDS_CAPACITY, got ${JSON.stringify(codes)}`
    );

    VERDICT_LOG.push({
      target: "seatlab/overbook",
      kind: "mutant",
      verdict: "REJECTED",
      gate: "G3:INV-RESERVE-01",
      detail: `OVERBOOK_NEGATIVE_BALANCE + OVERBOOK_ACCEPTED_EXCEEDS_CAPACITY (remaining=-7, confirmed=12/5)`,
    });
  });

  it("mutant [no-receipt] passes G1+G2 and is rejected at G3:INV-RESERVE-01 (MISSING_RECEIPT + CONSERVATION_MISMATCH)", async () => {
    const gen = generateVerifiedSeatLabVariant("no-receipt", verifiedSeatLabBase, variantsParentDir);
    const { build, report } = verifyService(gen.dir, { strict: false });
    assert.equal(report.ok, true);
    const bundle = bundleWorkerDir(build.outDir, ".mesh-bundle");
    const artifact = { serviceName: build.spec.name, outDir: build.outDir, built: build, bundle };

    const live = await runLiveSlBaseForArtifact(artifact, { showId: "mut-no-receipt" });
    assert.equal(live.ok, false);
    assert.equal(live.responses[0].status, 201, "no-receipt returns valid 201 response contract");
    assert.equal(live.receipts.length, 0, "no-receipt persisted 0 receipts in SQLite");

    const codes = live.verdict.violations.map((v) => v.code);
    assert.ok(codes.includes("MISSING_RECEIPT"), `Expected MISSING_RECEIPT, got ${JSON.stringify(codes)}`);
    assert.ok(codes.includes("CONSERVATION_MISMATCH"), `Expected CONSERVATION_MISMATCH, got ${JSON.stringify(codes)}`);

    VERDICT_LOG.push({
      target: "seatlab/no-receipt",
      kind: "mutant",
      verdict: "REJECTED",
      gate: "G3:INV-RESERVE-01",
      detail: `MISSING_RECEIPT + CONSERVATION_MISMATCH (receipts=0, remaining=${live.show?.remaining})`,
    });
  });

  it("mutant [no-stock-path] passes G1+G2 and is rejected at G3:INV-RESERVE-01 (NO_STOCK_PATH_VIOLATION)", async () => {
    const gen = generateVerifiedSeatLabVariant("no-stock-path", verifiedSeatLabBase, variantsParentDir);
    const { build, report } = verifyService(gen.dir, { strict: false });
    assert.equal(report.ok, true);
    const bundle = bundleWorkerDir(build.outDir, ".mesh-bundle");
    const artifact = { serviceName: build.spec.name, outDir: build.outDir, built: build, bundle };

    const live = await runLiveSlBaseForArtifact(artifact, { showId: "mut-no-stock-path" });
    assert.equal(live.ok, false);
    assert.equal(live.responses[0].status, 409, "no-stock-path always returns 409");
    assert.equal(Number(live.show?.remaining), 10);

    const codes = live.verdict.violations.map((v) => v.code);
    assert.ok(codes.includes("NO_STOCK_PATH_VIOLATION"), `Expected NO_STOCK_PATH_VIOLATION, got ${JSON.stringify(codes)}`);

    VERDICT_LOG.push({
      target: "seatlab/no-stock-path",
      kind: "mutant",
      verdict: "REJECTED",
      gate: "G3:INV-RESERVE-01",
      detail: "NO_STOCK_PATH_VIOLATION (0/2 eligible in-stock requests accepted)",
    });
  });

  // Group D: GateCheck mutant-gc03
  it("mutant [gatecheck/mutant-gc03] passes G1+G2 and is rejected at G3:INV-ADMIT-01 (DOUBLE_ADMISSION)", async () => {
    const raw = fs.readFileSync(path.join(GATECHECK_DIR, "mutant-gc03", "service.blood"), "utf8");
    const artifact = buildVerifiedArtifactFromSource("gatecheck-mutant-gc03", upgradeGateCheckToVerifiedContract(raw));

    const gc03 = await runNamedScenario("GC-03", { artifact });
    assert.equal(gc03.ok, true, "GC-03 negative control scenario must confirm oracle rejects mutant-gc03");
    assert.equal(gc03.result.mutantRejected, true);
    assert.deepEqual(gc03.result.httpStatuses, [200, 200], "mutant-gc03 admits both distinct keys with HTTP 200");
    assert.ok(
      gc03.result.violationCodes.includes("DOUBLE_ADMISSION"),
      `Expected DOUBLE_ADMISSION, got ${JSON.stringify(gc03.result.violationCodes)}`
    );

    VERDICT_LOG.push({
      target: "gatecheck/mutant-gc03",
      kind: "mutant",
      verdict: "REJECTED",
      gate: "G3:INV-ADMIT-01",
      detail: "DOUBLE_ADMISSION (2 distinct keys returned HTTP 200)",
    });
  });

  it("accounted for 11/11 SeatLab variants + 1/1 GateCheck mutant (12/12 total)", () => {
    const testedSeatLabMutants = VERDICT_LOG.filter((v) => v.target.startsWith("seatlab/")).map((v) =>
      v.target.replace("seatlab/", "")
    );
    for (const variant of SEATLAB_VARIANTS) {
      assert.ok(
        testedSeatLabMutants.includes(variant.id),
        `SeatLab variant '${variant.id}' was not tested in live mutant suite`
      );
    }
    const testedGcMutant = VERDICT_LOG.find((v) => v.target === "gatecheck/mutant-gc03");
    assert.ok(testedGcMutant && testedGcMutant.verdict === "REJECTED");
  });
});

describe("4. Live Builtin Scenarios: SL-BASE, SL-RESTART (+ Real SIGKILL), SL-HISTORY (773 & 816), GC-04 (tsc + Live Python SDK)", () => {
  it("SL-BASE runs both control-atomic and control-split end-to-end via runNamedScenario", async () => {
    const report = await runNamedScenario("SL-BASE", {
      requireLocalExecution: true,
      requireLocalVerification: true,
    });
    assert.equal(report.ok, true, `SL-BASE failed: ${JSON.stringify(report)}`);
    assert.equal(report.result.modes.atomic.ok, true);
    assert.equal(report.result.modes.split.ok, true);
  });

  it("SL-RESTART verifies orderly stop/inspect/restart/retry AND real child-process SIGKILL durability + PRAGMA integrity_check", async () => {
    const report = await runNamedScenario("SL-RESTART", {
      requireLocalExecution: true,
      requireLocalVerification: true,
    });
    assert.equal(report.ok, true, `SL-RESTART failed: ${JSON.stringify(report)}`);
    assert.equal(report.result.orderly.ok, true);
    assert.equal(report.result.orderly.tablesIdentical, true);
    assert.equal(report.result.orderly.replayed, true);

    assert.equal(report.result.sigkill.ok, true, `SIGKILL failed: ${JSON.stringify(report.result.sigkill)}`);
    assert.equal(report.result.sigkill.killSignal, "SIGKILL");
    assert.ok(report.result.sigkill.integrityChecks.every((c) => c.ok));
    assert.equal(report.result.sigkill.postKillRemaining, 8);
    assert.equal(report.result.sigkill.postKillReceiptCount, 1);
    assert.equal(report.result.sigkill.replayedAfterSigkill, true);
    assert.equal(report.result.sigkill.finalRemaining, 5);
    assert.equal(report.result.sigkill.finalReceiptCount, 2);
  });

  it("SL-HISTORY --seed 773 passes all 12 shows across mid-run cold Miniflare restart with exact node:sqlite balance & receipt identity verification", async () => {
    const report = await runNamedScenario("SL-HISTORY", {
      seed: 773,
      requireLocalExecution: true,
      requireLocalVerification: true,
    });
    assert.equal(report.ok, true, `SL-HISTORY(773) failed: ${JSON.stringify(report)}`);
    assert.equal(report.result.seed, 773);
    assert.equal(report.result.showCount, 12);
    assert.equal(report.result.restartedAfterShow, 6);
    assert.equal(report.result.totalUniqueRequests, 84);
    assert.equal(report.result.totalSameKeyRetries, 24);
    assert.equal(report.result.totalAcceptedReplays + report.result.totalConflictRetries, 24);
    assert.ok(report.result.totalAcceptedReplays >= 10, `Expected >=10 winning 201 replays, got ${report.result.totalAcceptedReplays}`);
    assert.equal(report.result.postRestartHttpMatches, true);
  });

  it("SL-HISTORY --seed 816 passes all 12 shows across mid-run cold Miniflare restart with exact node:sqlite balance & receipt identity verification", async () => {
    const report = await runNamedScenario("SL-HISTORY", {
      seed: 816,
      requireLocalExecution: true,
      requireLocalVerification: true,
    });
    assert.equal(report.ok, true, `SL-HISTORY(816) failed: ${JSON.stringify(report)}`);
    assert.equal(report.result.seed, 816);
    assert.equal(report.result.showCount, 12);
    assert.equal(report.result.restartedAfterShow, 6);
    assert.equal(report.result.totalUniqueRequests, 84);
    assert.equal(report.result.totalSameKeyRetries, 24);
    assert.equal(report.result.totalAcceptedReplays + report.result.totalConflictRetries, 24);
    assert.ok(report.result.totalAcceptedReplays >= 10, `Expected >=10 winning 201 replays, got ${report.result.totalAcceptedReplays}`);
    assert.equal(report.result.postRestartHttpMatches, true);
  });

  it("GC-04 verifies OpenAPI, MCP, TypeScript client (tsc), and Python client (py_compile + TypedDict + live workerd HTTP calls)", async () => {
    const report = await runNamedScenario("GC-04", {
      requireLocalExecution: true,
      requireLocalVerification: true,
    });
    assert.equal(report.ok, true, `GC-04 failed: ${JSON.stringify(report)}`);
    assert.equal(report.result.parity.ok, true);
    assert.equal(report.result.tsc.validCompiled, true);
    assert.equal(report.result.tsc.rejectedMissingGate, true);
    assert.deepEqual(report.result.python.requiredKeys, ["gate", "id"]);
    assert.deepEqual(report.result.python.optionalKeys, []);
    assert.equal(report.result.python.issueStatus, 201);
    assert.equal(report.result.python.missingGateStatus, 422);
    assert.equal(report.result.python.validAdmitStatus, 200);
    assert.equal(report.result.python.validAdmitBody.admitted, true);
  });
});
