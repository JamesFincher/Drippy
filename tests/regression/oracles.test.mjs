/**
 * BloodWorker 2.0 · Queue F Independent Oracle & Regression Test Suite
 *
 * Covers:
 *  - Deterministic PRNG (mulberry32, seeds 773 & 816)
 *  - GateCheck: GC-01, GC-02 (with SQLite restart), GC-03 mutant rejection, GC-04 contract parity
 *  - SeatLab: SL-BASE (atomic & split controls), SL-RACE, SL-RETRY, SL-RESTART (+ SIGKILL plan),
 *             SL-HISTORY (seeds 773 & 816 with mid-run restart), and ALL 11 faulty variants
 *  - Verified Fabric: FAB-01 .. FAB-14 positive & negative oracle checks
 *  - Slappcard: shared-link scan isolation, serialized 1-time claim, payment verification,
 *               late payment after hold expiry exception without displacing 2nd buyer,
 *               and optional fan consent separation
 *  - Blood 0.0.25 parser + `blood --json check` / `blood test` verification of control `service.blood` files
 *  - Learning record `LRN-NO-RECEIPT-01.json` validation & oracle reproduction
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseBloodSpec } from "../../cli/parser.mjs";
import {
  generateEngineBlood,
  generatePackageBlood,
  generatePackageLockBlood,
  generateTestsAndMainBlood,
  getSpecFeatures,
} from "../../cli/codegen-blood.mjs";
import {
  checkFabricOrderConservationV1,
  checkReservationConservationV1,
  checkSingleAdmissionV1,
  checkSlappcardEntitlementV1,
  createSeededRng,
  mulberry32,
} from "./oracles.mjs";
import {
  checkGc04ContractParity,
  runGc01,
  runGc02,
} from "./gatecheck/scenarios.mjs";
import {
  buildSigkillBoundaryPlan,
  createSqliteSeatLabStore,
  generateSeatLabHistoryPlan,
  runSlBase,
  runSlHistory,
  runSlRace,
  runSlRestart,
  runSlRetry,
} from "./seatlab/scenarios.mjs";
import {
  generateAllSeatLabVariants,
  SEATLAB_VARIANT_BY_ID,
  SEATLAB_VARIANTS,
} from "./seatlab/variants.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "..", "..");
const BLOOD_BIN = process.env.BLOOD_BIN || path.join(os.homedir(), ".blood", "bin", "blood");

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function assembleBloodPackage(spec, source, pkgDir) {
  fs.mkdirSync(pkgDir, { recursive: true });
  const features = getSpecFeatures(spec, { includeFabricRpc: false });
  const runtimeDir = path.join(repoRoot, "runtime/blood");
  const copyRt = (filename) => {
    const raw = fs.readFileSync(path.join(runtimeDir, filename), "utf8");
    const rewritten = raw.replace(/^namespace\s+\S+/m, `namespace ${spec.namespace}`);
    fs.writeFileSync(path.join(pkgDir, filename), rewritten, "utf8");
  };

  fs.writeFileSync(path.join(pkgDir, "package.blood"), generatePackageBlood(spec, { includeFabricRpc: false }), "utf8");
  fs.writeFileSync(path.join(pkgDir, "package.lock"), generatePackageLockBlood(), "utf8");
  copyRt("drippy_sdk.blood");
  copyRt("drippy_docs_ui.blood");
  if (features.needsCapAbi || features.needsFabricPolicy) copyRt("emit_ts_abi.blood");
  if (features.needsCapAbi) {
    copyRt("drippy_cap_abi.blood");
    copyRt("drippy_service_policy.blood");
  }
  if (features.needsHttpGuard) copyRt("drippy_http_guard.blood");
  fs.writeFileSync(path.join(pkgDir, "generated_engine.blood"), generateEngineBlood(spec, { includeFabricRpc: false }), "utf8");
  fs.writeFileSync(path.join(pkgDir, "generated_tests.blood"), generateTestsAndMainBlood(spec), "utf8");
  fs.writeFileSync(path.join(pkgDir, "service.blood"), source, "utf8");
}

// ---------------------------------------------------------------------------
// 1. Deterministic Seeded PRNG (mulberry32)
// ---------------------------------------------------------------------------

test("mulberry32 produces identical sequences for seeds 773 and 816 and distinct sequences between seeds", () => {
  const a1 = Array.from({ length: 16 }, mulberry32(773));
  const a2 = Array.from({ length: 16 }, mulberry32(773));
  const b1 = Array.from({ length: 16 }, mulberry32(816));
  const b2 = Array.from({ length: 16 }, mulberry32(816));

  assert.deepEqual(a1, a2);
  assert.deepEqual(b1, b2);
  assert.notDeepEqual(a1, b1);
  for (const v of [...a1, ...b1]) {
    assert.ok(v >= 0 && v < 1);
  }

  const rng = createSeededRng(773);
  const rolled = Array.from({ length: 10 }, () => rng.nextInt(1, 6));
  assert.ok(rolled.every((n) => Number.isInteger(n) && n >= 1 && n <= 6));
});

// ---------------------------------------------------------------------------
// 2. GateCheck Oracle & Scenarios (GC-01 .. GC-04)
// ---------------------------------------------------------------------------

test("GC-01: 20 fresh tickets x 2 runs + 100-caller race pass single-admission oracle on control", () => {
  const res = runGc01({ mutantDropUnusedGuard: false });
  assert.equal(res.ok, true);
  assert.equal(res.totalRaces, 41); // 20*2 + 1 (100-caller race)
  assert.equal(res.failedRaces.length, 0);
  assert.equal(res.highConcurrencySummary.totalResponses, 100);
  assert.equal(res.highConcurrencySummary.distinctAcceptedCount, 1);
  assert.equal(res.highConcurrencySummary.conflictCount, 99);
});

test("GC-02: retry original key+payload before/after restart replays; changed payload conflicts; different key conflicts", () => {
  const tmp = makeTmpDir("gc02-restart-");
  try {
    const res = runGc02({ dbPath: path.join(tmp, "gatecheck.sqlite") });
    assert.equal(res.ok, true, JSON.stringify(res.verdict.violations));
    assert.equal(res.responses.first.status, 200);
    assert.equal(res.responses.replayBefore.status, 200);
    assert.equal(res.responses.replayBefore.replayed, true);
    assert.equal(res.responses.replayAfter.status, 200);
    assert.equal(res.responses.replayAfter.replayed, true);
    assert.equal(res.responses.changedPayload.status, 409);
    assert.equal(res.responses.differentKey.status, 409);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("GC-03: mutant dropping unused-ticket condition is REJECTED by checkSingleAdmissionV1 with DOUBLE_ADMISSION", () => {
  const res = runGc01({ mutantDropUnusedGuard: true });
  assert.equal(res.ok, false);
  assert.equal(res.failedRaces.length, 41);
  const firstViolationCodes = res.failedRaces[0].violations.map((v) => v.code);
  assert.ok(firstViolationCodes.includes("DOUBLE_ADMISSION"), `got: ${firstViolationCodes}`);

  // Direct oracle check: stored winner mismatch is also caught
  const mismatch = checkSingleAdmissionV1({
    expectedTicketId: "t-mismatch",
    responses: [
      { status: 200, idempotencyKey: "k1", body: { admitted: true, id: "t-mismatch", gate: "north" } },
      { status: 409, idempotencyKey: "k2", body: { error: "already_admitted", id: "t-mismatch" } },
    ],
    persistedRows: [{ id: "t-mismatch", status: "used", admitted_gate: "south" }],
  });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.violations.some((v) => v.code === "PERSISTED_WINNER_MISMATCH"));
});

test("GC-04: contract parity enforces both id and gate across OpenAPI, MCP, TS, Python, and runtime validation", () => {
  const validParity = checkGc04ContractParity({
    openapi: {
      paths: {
        "/v1/admit": {
          post: {
            requestBody: {
              content: {
                "application/json": {
                  schema: { type: "object", required: ["id", "gate"] },
                },
              },
            },
          },
        },
      },
    },
    mcpTool: { name: "admit_ticket", inputSchema: { type: "object", required: ["id", "gate"] } },
    tsClientSource: "export interface AdmitInput { id: string; gate: string; }",
    pyClientSource: "class AdmitInput(TypedDict):\n    id: str\n    gate: str\n",
    runtimeMissingGateResponse: { status: 422, body: { error: "validation_error" } },
    runtimeValidResponse: { status: 200, body: { admitted: true, id: "t1", gate: "north" } },
  });
  assert.equal(validParity.ok, true);

  // Legacy v1.4.0 Python TypedDict(total=False) without Required[] must be rejected
  const brokenPyParity = checkGc04ContractParity({
    openapi: {
      paths: {
        "/v1/admit": {
          post: {
            requestBody: {
              content: {
                "application/json": {
                  schema: { type: "object", required: ["id", "gate"] },
                },
              },
            },
          },
        },
      },
    },
    mcpTool: { name: "admit_ticket", inputSchema: { type: "object", required: ["id", "gate"] } },
    tsClientSource: "export interface AdmitInput { id: string; gate?: string; }",
    pyClientSource: "class AdmitInput(TypedDict, total=False):\n    id: str\n    gate: str\n",
    runtimeMissingGateResponse: { status: 200 },
    runtimeValidResponse: { status: 200 },
  });
  assert.equal(brokenPyParity.ok, false);
  const codes = brokenPyParity.violations.map((v) => v.code);
  assert.ok(codes.includes("GC04_TS_CLIENT_REQUIRED_MISSING"));
  assert.ok(codes.includes("GC04_PY_CLIENT_REQUIRED_MISSING"));
  assert.ok(codes.includes("GC04_RUNTIME_MISSING_GATE_NOT_REJECTED"));
});

// ---------------------------------------------------------------------------
// 3. SeatLab Controls & Scenarios (SL-BASE, SL-RACE, SL-RETRY, SL-RESTART, SL-HISTORY)
// ---------------------------------------------------------------------------

test("SL-BASE: both atomic and split controls reserve 2 -> 8 + 1 receipt, and duplicate receipt under new key leaves 8", () => {
  for (const mode of ["atomic", "split"]) {
    const res = runSlBase({ mode });
    assert.equal(res.ok, true, `SL-BASE (${mode}) failed: ${JSON.stringify(res.verdict.violations)}`);
    assert.equal(res.show.remaining, 8);
    assert.equal(res.receipts.length, 1);
    assert.equal(res.responses[1].status, 409);
  }
});

test("SL-RACE: 12 distinct 1-seat reservations for 5 seats -> 5 confirmations, 7 conflicts, 5 receipts, 0 remaining", () => {
  for (const mode of ["atomic", "split"]) {
    const res = runSlRace({ mode });
    assert.equal(res.ok, true, `SL-RACE (${mode}) failed: ${JSON.stringify(res.verdict.violations)}`);
    assert.equal(res.show.remaining, 0);
    assert.equal(res.receipts.length, 5);
  }
});

test("SL-RETRY: 6 identical 3-seat requests against 10 -> 7 remaining, 1 stored, 5 replays; changed payload -> 409", () => {
  for (const mode of ["atomic", "split"]) {
    const res = runSlRetry({ mode });
    assert.equal(res.ok, true, `SL-RETRY (${mode}) failed: ${JSON.stringify(res.verdict.violations)}`);
    assert.equal(res.show.remaining, 7);
    assert.equal(res.receipts.length, 1);
  }
});

test("SL-RESTART: orderly stop/inspect/restart/retry preserves identical SQLite tables; SIGKILL boundary plan defined", () => {
  const tmp = makeTmpDir("sl-restart-");
  try {
    for (const mode of ["atomic", "split"]) {
      const dbPath = path.join(tmp, `seatlab-${mode}.sqlite`);
      const res = runSlRestart({ dbPath, mode });
      assert.equal(res.ok, true, `SL-RESTART (${mode}) failed: ${JSON.stringify(res.verdict.violations)}`);
      assert.equal(res.tablesIdentical, true);
    }
    const sigkillPlan = buildSigkillBoundaryPlan({ dbPath: path.join(tmp, "sigkill.sqlite") });
    assert.equal(sigkillPlan.distinctFromOrderlyRestart, true);
    assert.equal(sigkillPlan.faultKind, "real_process_sigkill");
    assert.equal(sigkillPlan.steps.length, 8);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("SL-HISTORY: deterministic seeds 773 and 816 execute 12 shows/run with mid-run restart and verify all balances & receipts", () => {
  const p773a = generateSeatLabHistoryPlan(773);
  const p773b = generateSeatLabHistoryPlan(773);
  assert.deepEqual(p773a, p773b);
  assert.equal(p773a.shows.length, 12);
  assert.ok(p773a.shows.every((s) => s.uniqueRequestCount === 7 && s.sameKeyRetryCount === 2 && s.operations.length === 9));

  const tmp = makeTmpDir("sl-history-");
  try {
    for (const seed of [773, 816]) {
      const dbPath = path.join(tmp, `history-${seed}.sqlite`);
      const res = runSlHistory({ seed, dbPath, mode: "atomic" });
      assert.equal(res.ok, true, `SL-HISTORY seed ${seed} failed`);
      assert.equal(res.showCount, 12);
      assert.equal(res.postRestartMatches, true);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. All 11 SeatLab Faulty Variants MUST Fail for Their Exact Assigned Reasons
// ---------------------------------------------------------------------------

test("All 11 SeatLab faulty variants generate cleanly in isolated dirs and fail for their exact assigned reasons", () => {
  assert.equal(SEATLAB_VARIANTS.length, 11);
  const tmp = makeTmpDir("sl-variants-");
  try {
    const generated = generateAllSeatLabVariants({ parentDir: tmp });
    assert.equal(generated.length, 11);

    // Every generated variant parses cleanly with cli/parser.mjs
    for (const g of generated) {
      assert.ok(fs.existsSync(g.serviceFile));
      assert.ok(fs.existsSync(path.join(g.dir, "variant-meta.json")));
      const spec = parseBloodSpec(g.source, g.serviceFile, g.dir);
      assert.equal(spec.name, `seatlab-var-${g.meta.id}`);
    }

    // Exercise the 9 runtime/contract variants directly through the SQLite store + checkReservationConservationV1
    const runtimeVariants = [
      { id: "wrong-type", scenario: "SL-BASE" },
      { id: "wrong-range", scenario: "SL-BASE" },
      { id: "wrong-status", scenario: "SL-BASE" },
      { id: "wrong-debit", scenario: "SL-BASE" },
      { id: "overbook", scenario: "SL-RACE" },
      { id: "no-receipt", scenario: "SL-BASE" },
      { id: "no-stock-path", scenario: "SL-BASE" },
      { id: "missing-field", scenario: "SL-BASE" },
      { id: "server-error", scenario: "SL-BASE" },
    ];

    for (const { id, scenario } of runtimeVariants) {
      const meta = SEATLAB_VARIANT_BY_ID[id];
      const runRes = scenario === "SL-RACE" ? runSlRace({ faultVariant: id }) : runSlBase({ faultVariant: id });
      assert.equal(runRes.verdict.ok, false, `Expected variant '${id}' to be REJECTED by oracle`);
      const observedCodes = new Set(runRes.verdict.violations.map((v) => v.code));
      const matchedExpected = meta.expectedViolationCodes.some((c) => observedCodes.has(c));
      assert.ok(
        matchedExpected,
        `Variant '${id}' failed with codes [${[...observedCodes].join(", ")}], expected one of [${meta.expectedViolationCodes.join(", ")}]`
      );
    }

    // Special check for `no-receipt` even when remaining wasn't decremented (arithmetic 10 + 0 === 10 looks plausible!)
    const plausibleArithNoReceipt = checkReservationConservationV1({
      initialSeats: 10,
      remaining: 10,
      receipts: [],
      showId: "show-plausible",
      responses: [
        {
          status: 201,
          idempotencyKey: "k1",
          requestPayload: { receipt_id: "r1", qty: 2 },
          body: { reserved: true, show_id: "show-plausible", receipt_id: "r1", qty: 2 },
        },
      ],
    });
    assert.equal(plausibleArithNoReceipt.ok, false);
    assert.ok(plausibleArithNoReceipt.violations.some((v) => v.code === "MISSING_RECEIPT"));

    // Check `bad-example` variant violates declared @drippy.validate int(1..6)
    const badExGen = generated.find((g) => g.meta.id === "bad-example");
    const badExSpec = parseBloodSpec(badExGen.source, badExGen.serviceFile, badExGen.dir);
    const reserveRoute = badExSpec.routes.find((r) => r.pattern === "/v1/shows/{show_id}/reserve");
    const parsedExample = JSON.parse(reserveRoute.exampleJson);
    const qtyRule = reserveRoute.validates.find((v) => v.field === "qty");
    assert.ok(parsedExample.qty > qtyRule.max, "bad-example must violate qty max bound");

    // Check `failed-test` variant actually fails `blood test` when compiled via generateBloodPackage
    const failedTestGen = generated.find((g) => g.meta.id === "failed-test");
    const failedSpec = parseBloodSpec(failedTestGen.source, failedTestGen.serviceFile, failedTestGen.dir);
    const pkgDir = path.join(failedTestGen.dir, "blood-pkg");
    assembleBloodPackage(failedSpec, failedTestGen.source, pkgDir);
    let failedTestRejected = false;
    try {
      execFileSync(BLOOD_BIN, ["test"], { cwd: pkgDir, encoding: "utf8", stdio: "pipe" });
    } catch {
      failedTestRejected = true;
    }
    assert.equal(failedTestRejected, true, "failed-test variant must fail `blood test`");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. Verified Fabric Oracle (FAB-01 .. FAB-14)
// ---------------------------------------------------------------------------

test("checkFabricOrderConservationV1 passes a valid FAB-01..FAB-14 run and rejects targeted faults", () => {
  const healthy = checkFabricOrderConservationV1({
    orders: [
      { id: "ord-1", tenantId: "t1", sku: "sku-a", qty: 2, status: "confirmed" },
      { id: "ord-2", tenantId: "t1", sku: "sku-a", qty: 1, status: "failed_pre_commit" },
      {
        id: "ord-3",
        tenantId: "t1",
        sku: "sku-b",
        qty: 1,
        status: "reconciling",
        retryExhausted: true,
        maxRetries: 3,
        attempts: 4,
        typedCause: "PEER_TIMEOUT",
        competingTerminalRace: true,
        cancelRequestedAfterDelivery: true,
      },
    ],
    inventoryRows: [
      { tenantId: "t1", sku: "sku-a", initial: 10, remaining: 8 },
      { tenantId: "t1", sku: "sku-b", initial: 5, remaining: 4 },
    ],
    receipts: [
      { id: "rcpt-1", orderId: "ord-1", tenantId: "t1", sku: "sku-a", qty: 2 },
      { id: "rcpt-3", orderId: "ord-3", tenantId: "t1", sku: "sku-b", qty: 1 },
    ],
    outboxRows: [{ id: "ob-1", orderId: "ord-1", delivered: true }],
    fulfillments: [
      { id: "ful-1", orderId: "ord-1", state: "fulfilled" },
      { id: "ful-3", orderId: "ord-3", state: "delivered" },
    ],
    reconciliations: [{ id: "rec-3", orderId: "ord-3", reason: "post_delivery_cancel" }],
    traces: [
      {
        traceId: "tr-001",
        maxHops: 2,
        spans: [
          { traceId: "tr-001", spanId: "sp-1", parentSpanId: null, hop: 1 },
          { traceId: "tr-001", spanId: "sp-2", parentSpanId: "sp-1", hop: 2 },
        ],
      },
    ],
    budget: {
      initial: 8,
      consumed: 7,
      expectedConsumed: 7,
      executedPeers: 2,
      expectedExecutedPeers: 2,
      deniedPeers: 1,
      expectedDeniedPeers: 1,
      retryDoubleDebited: false,
    },
    boundaryChecks: {
      rejectedCalls: [
        { kind: "undeclared_op", allowed: false, sideEffectObserved: false },
        { kind: "wrong_method", allowed: false, sideEffectObserved: false },
        { kind: "scope_mismatch", allowed: false, sideEffectObserved: false },
      ],
      crossTenantMutationObserved: false,
    },
    previewRuns: [
      { mode: "dry_run", businessWrites: 0, outboundEffects: 0 },
      { mode: "simulate", businessWrites: 0, outboundEffects: 0 },
    ],
    compatibility: { compatiblePeerSucceeded: true, incompatiblePeerBlocked: true },
    sharedBindingOps: [
      { method: "GET", route: "/v1/items/{id}", expectedMethod: "GET", observedMethod: "GET", expectedStatus: 200, observedStatus: 200, expectedCost: 1, observedCost: 1 },
      { method: "PATCH", route: "/v1/items/{id}", expectedMethod: "PATCH", observedMethod: "PATCH", expectedStatus: 200, observedStatus: 200, expectedCost: 3, observedCost: 3 },
    ],
    compensations: [{ orderId: "ord-comp", executedAtRuntime: true, persistedStateRestored: true, duplicateAfterRestartCount: 0 }],
    topology: { missingPeers: [], observerDisabled: false },
  });
  assert.equal(healthy.ok, true, JSON.stringify(healthy.violations));
  assert.ok(healthy.checkedCases.includes("FAB-01"));
  assert.ok(healthy.checkedCases.includes("FAB-14"));

  // Negative checks: FAB-02 hop drift, FAB-03 budget overconsumption, FAB-08 confirmed without receipt,
  // FAB-10 double terminal grant, FAB-12 missing peer, FAB-14 static-only compensator
  const broken = checkFabricOrderConservationV1({
    orders: [
      { id: "ord-bad-1", tenantId: "t1", sku: "sku-a", qty: 1, status: "confirmed" },
      { id: "ord-bad-10", tenantId: "t1", sku: "sku-a", qty: 1, status: "refunded", refundGranted: true, competingTerminalRace: true },
    ],
    inventoryRows: [{ tenantId: "t1", sku: "sku-a", initial: 10, remaining: 9 }],
    receipts: [],
    outboxRows: [],
    fulfillments: [{ id: "ful-10", orderId: "ord-bad-10", state: "fulfilled" }],
    traces: [
      {
        traceId: "tr-bad",
        maxHops: 1,
        spans: [
          { traceId: "tr-bad", spanId: "s1", parentSpanId: null, hop: 1 },
          { traceId: "tr-different", spanId: "s2", parentSpanId: "s1", hop: 1, effectApplied: true },
        ],
      },
    ],
    budget: { initial: 8, consumed: 10, retryDoubleDebited: true },
    topology: { missingPeers: ["leaf"], observerDisabled: true },
    compensations: [{ orderId: "ord-c", executedAtRuntime: false, persistedStateRestored: false }],
  });
  assert.equal(broken.ok, false);
  const codes = new Set(broken.violations.map((v) => v.code));
  assert.ok(codes.has("FAB_CONFIRMED_WITHOUT_RECEIPT"));
  assert.ok(codes.has("FAB_DOUBLE_TERMINAL_ENTITLEMENT"));
  assert.ok(codes.has("FAB_TRACE_ROOT_DRIFT"));
  assert.ok(codes.has("FAB_HOP_NOT_INCREMENTED"));
  assert.ok(codes.has("FAB_BUDGET_OVERCONSUMED"));
  assert.ok(codes.has("FAB_BUDGET_RETRY_DOUBLE_DEBIT"));
  assert.ok(codes.has("FAB_MISSING_REQUIRED_PEER"));
  assert.ok(codes.has("FAB_OBSERVER_DISABLED"));
  assert.ok(codes.has("FAB_COMPENSATOR_NOT_EXECUTED"));
});

// ---------------------------------------------------------------------------
// 6. Slappcard Entitlement & Consent Oracle
// ---------------------------------------------------------------------------

test("checkSlappcardEntitlementV1 passes valid flow and rejects scan-created sales/consent, double claims, and stolen late-payment cards", () => {
  const valid = checkSlappcardEntitlementV1({
    scans: [{ id: "scan-1", linkKind: "legacy_shared" }],
    orders: [
      { id: "ord-b1-expired", tenantId: "t1", amount: 2500, currency: "USD", cardSerial: "CARD-001", consentDeclined: true },
      { id: "ord-b2-winner", tenantId: "t1", amount: 2500, currency: "USD", cardSerial: "CARD-001", consentDeclined: true },
    ],
    payments: [
      { id: "pay-b1-late", orderId: "ord-b1-expired", tenantId: "t1", amount: 2500, currency: "USD", status: "confirmed", arrivedAfterHoldExpiry: true },
      { id: "pay-b2-ok", orderId: "ord-b2-winner", tenantId: "t1", amount: 2500, currency: "USD", status: "confirmed" },
    ],
    grants: [
      { id: "grant-b2", orderId: "ord-b2-winner", cardSerial: "CARD-001", buyerId: "buyer-2", status: "active" },
    ],
    consents: [
      { id: "c-opt-in", buyerId: "buyer-2", source: "explicit_checkbox", granted: true, explicitOptIn: true },
    ],
    exceptions: [
      { id: "exc-1", orderId: "ord-b1-expired", paymentId: "pay-b1-late", kind: "late_payment_after_hold_expiry" },
    ],
  });
  assert.equal(valid.ok, true, JSON.stringify(valid.violations));

  const faulty = checkSlappcardEntitlementV1({
    scans: [{ id: "scan-bad", linkKind: "legacy_shared" }],
    orders: [
      { id: "ord-from-scan", sourceScanId: "scan-bad", tenantId: "t1", amount: 2500, currency: "USD", cardSerial: "CARD-002" },
      { id: "ord-late", tenantId: "t1", amount: 2500, currency: "USD", cardSerial: "CARD-003" },
      { id: "ord-buyer2", tenantId: "t1", amount: 2500, currency: "USD", cardSerial: "CARD-003", consentDeclined: true, blockedDueToNoConsent: true },
    ],
    payments: [
      { id: "pay-late", orderId: "ord-late", tenantId: "t1", amount: 2500, currency: "USD", status: "confirmed", arrivedAfterHoldExpiry: true },
      { id: "pay-b2", orderId: "ord-buyer2", tenantId: "t1", amount: 2500, currency: "USD", status: "confirmed" },
    ],
    grants: [
      { id: "g1", orderId: "ord-late", cardSerial: "CARD-003", buyerId: "b1", status: "active" },
      { id: "g2", orderId: "ord-buyer2", cardSerial: "CARD-003", buyerId: "b2", status: "active", revokedByOrderId: "ord-late" },
    ],
    consents: [
      { id: "c-bad-scan", sourceScanId: "scan-bad", source: "scan", granted: true, explicitOptIn: false },
    ],
    exceptions: [],
  });
  assert.equal(faulty.ok, false);
  const codes = new Set(faulty.violations.map((v) => v.code));
  assert.ok(codes.has("SLAPPCARD_SCAN_CREATED_ORDER"));
  assert.ok(codes.has("SLAPPCARD_SCAN_GRANTED_CONSENT"));
  assert.ok(codes.has("SLAPPCARD_DOUBLE_ACTIVE_CLAIM"));
  assert.ok(codes.has("SLAPPCARD_LATE_PAYMENT_MISSING_EXCEPTION"));
  assert.ok(codes.has("SLAPPCARD_LATE_PAYMENT_STOLE_CARD"));
  assert.ok(codes.has("SLAPPCARD_SECOND_BUYER_DISPLACED"));
  assert.ok(codes.has("SLAPPCARD_FULFILLMENT_BLOCKED_BY_OPT_OUT"));
});

// ---------------------------------------------------------------------------
// 7. Blood 0.0.25 Syntax, Parser & `blood --json check` + `blood test` for Controls
// ---------------------------------------------------------------------------

test("GateCheck and SeatLab control service.blood files parse cleanly and pass blood --json check & blood test", () => {
  const services = [
    path.join(__dirname, "gatecheck/control/service.blood"),
    path.join(__dirname, "gatecheck/mutant-gc03/service.blood"),
    path.join(__dirname, "seatlab/control-atomic/service.blood"),
    path.join(__dirname, "seatlab/control-split/service.blood"),
  ];

  const tmp = makeTmpDir("blood-ctrl-check-");
  try {
    for (const svcFile of services) {
      const src = fs.readFileSync(svcFile, "utf8");
      const spec = parseBloodSpec(src, svcFile, path.dirname(svcFile));
      const pkgDir = path.join(tmp, spec.name);
      assembleBloodPackage(spec, src, pkgDir);

      const checkOut = execFileSync(BLOOD_BIN, ["--json", "check"], { cwd: pkgDir, encoding: "utf8" });
      const checkJson = JSON.parse(checkOut);
      assert.equal(checkJson.ok ?? true, true, `blood --json check failed for ${spec.name}: ${checkOut}`);

      const testOut = execFileSync(BLOOD_BIN, ["test"], { cwd: pkgDir, encoding: "utf8" });
      assert.match(testOut, /passed|ok/i, `blood test failed for ${spec.name}: ${testOut}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Sanitized Learning Record LRN-NO-RECEIPT-01 Validation
// ---------------------------------------------------------------------------

test("LRN-NO-RECEIPT-01.json is sanitized, carries explicit provenance, fails oracle on broken state and passes on corrected control", () => {
  const lrnPath = path.join(repoRoot, "examples/verified-commerce-fabric/learning/LRN-NO-RECEIPT-01.json");
  const rec = JSON.parse(fs.readFileSync(lrnPath, "utf8"));

  assert.equal(rec.id, "LRN-NO-RECEIPT-01");
  assert.equal(rec.provenance, "reconstructed_from_upgradespec_v2");
  assert.equal(rec.historicalArchivePresent, false);
  assert.equal(rec.sanitization.sanitized, true);
  assert.equal(rec.sanitization.containsSecrets, false);
  assert.equal(rec.sanitization.containsPii, false);
  assert.equal(rec.sanitization.autoReplaceExpectations, false);
  assert.equal(rec.failingObligation.id, "INV-RESERVE-01");

  // Re-run oracle on the broken observation captured in the learning record -> MUST FAIL
  const brokenCheck = checkReservationConservationV1({
    initialSeats: rec.brokenObservation.initialSeats,
    remaining: rec.brokenObservation.observedDurableStore.shows[0].remaining,
    receipts: rec.brokenObservation.observedDurableStore.receipts,
    showId: rec.brokenObservation.observedDurableStore.shows[0].id,
    responses: [
      {
        status: rec.brokenObservation.originalResponse.status,
        idempotencyKey: rec.brokenObservation.request.idempotencyKey,
        requestPayload: rec.brokenObservation.request.payload,
        body: rec.brokenObservation.originalResponse.body,
      },
    ],
  });
  assert.equal(brokenCheck.ok, false);
  const brokenCodes = new Set(brokenCheck.violations.map((v) => v.code));
  assert.ok(brokenCodes.has("CONSERVATION_MISMATCH"));
  assert.ok(brokenCodes.has("MISSING_RECEIPT"));

  // Re-run oracle on the corrected control captured in the learning record -> MUST PASS
  const fixedCheck = checkReservationConservationV1({
    initialSeats: rec.brokenObservation.initialSeats,
    remaining: rec.correctedControl.expectedDurableStore.shows[0].remaining,
    receipts: rec.correctedControl.expectedDurableStore.receipts,
    showId: rec.correctedControl.expectedDurableStore.shows[0].id,
    responses: [
      {
        status: rec.correctedControl.expectedResponse.status,
        idempotencyKey: rec.brokenObservation.request.idempotencyKey,
        requestPayload: rec.brokenObservation.request.payload,
        body: rec.correctedControl.expectedResponse.body,
      },
    ],
  });
  assert.equal(fixedCheck.ok, true, JSON.stringify(fixedCheck.violations));
});
