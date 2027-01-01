/**
 * BloodWorker v3.2.1 — Blood 0.0.30 Deep Pre-Ship Checking, Auto-Fix, Fuzzing,
 * Guard-Page Sanitizer, Deterministic bt1_ Replay & Zero-Drift Doctor Verification Suite.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runDoctor } from "../cli/doctor.mjs";
import {
  buildService,
  extractBloodReplayTokens,
  isValidBloodReplayToken,
  lintService,
  validateBloodVerifyFlags,
  verifyService,
} from "../cli/index.mjs";
import { BLOOD_VERSION } from "../cli/version.mjs";

test("v3.2.1 buildService surfaces ALL type errors via blood --all-errors --json check in one pass", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v321-all-errors-"));
  try {
    const multiErrService = `namespace multi_err_svc
// @bloodworker.service name="multi-err-svc" version="1.0.0"

/// @bloodworker.route GET /health summary="Health" tier="read_only" cost=0 auth="public"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    let a: i32 = "not_an_int"
    let b: u32 = true
    bw_json(200u16, "{\\"a\\":\${a},\\"b\\":\${b}}")
}
`;
    fs.writeFileSync(path.join(tmpDir, "service.blood"), multiErrService, "utf8");
    let caught = null;
    try {
      buildService(tmpDir, { fast: true });
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, "Expected buildService to reject multi-error service.blood");
    const msg = caught.message || String(caught);
    assert.match(msg, /blood check \(--all-errors\) found [2-9]\d* error\(s\)/);
    assert.ok(msg.includes("expected `i32`, found `str`"), `Missing first error in:\n${msg}`);
    assert.ok(msg.includes("expected `u32`, found `bool`"), `Missing second error in:\n${msg}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v3.2.1 lintService --fix auto-repairs service.blood and --dead detects unreachable functions", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v321-lintfix-"));
  try {
    const svcPath = path.join(tmpDir, "service.blood");
    const dirtySource = `namespace lint_fix_svc
// @bloodworker.service name="lint-fix-svc" version="1.0.0"

priv fn unused_dead_helper() -> i32 {
    99i32
}

/// @bloodworker.route GET /health summary="Health" tier="read_only" cost=0 auth="public"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    let n: i32 = 42i32
    let m: i32 = n.clone()
    bw_json(200u16, "{\\"n\\":\${m}}")
}
`;
    fs.writeFileSync(svcPath, dirtySource, "utf8");

    // 1. buildService catches fixable lint upfront and prints bloodworker lint --fix hint
    assert.throws(
      () => buildService(tmpDir, { fast: true }),
      /redundant_self_copy[\s\S]*bloodworker lint --fix/
    );

    // 2. lintService --fix --dry-run reports fixable site without modifying source
    const dryRes = lintService(tmpDir, { fix: true, dryRun: true });
    assert.equal(dryRes.fixed, false);
    assert.equal(dryRes.dryRun, true);
    assert.ok(dryRes.sitesFixed >= 1, `Expected sitesFixed >= 1, got ${dryRes.sitesFixed}`);
    assert.equal(fs.readFileSync(svcPath, "utf8"), dirtySource, "--dry-run must not write service.blood");

    // 3. lintService --fix rewrites service.blood atomically and eliminates the lint finding
    const fixRes = lintService(tmpDir, { fix: true, dryRun: false });
    assert.equal(fixRes.fixed, true);
    assert.equal(fixRes.lint.warnings, 0);
    const fixedSource = fs.readFileSync(svcPath, "utf8");
    assert.ok(!fixedSource.includes("n.clone()"), `Expected redundant n.clone() removed:\n${fixedSource}`);

    // 4. lintService --dead flags unused_dead_helper in service.blood
    const deadFail = lintService(tmpDir, { dead: true });
    assert.equal(deadFail.ok, false);
    assert.ok((deadFail.dead?.dead_count ?? 0) >= 1);
    assert.ok(
      deadFail.dead.dead.some((d) => d.name.includes("unused_dead_helper")),
      `Expected unused_dead_helper in dead list: ${JSON.stringify(deadFail.dead)}`
    );

    // 5. Removing unused_dead_helper makes lintService --dead pass cleanly
    const cleanSource = fixedSource.replace(/priv fn unused_dead_helper\(\) -> i32 \{\s*99i32\s*\}\s*/m, "");
    fs.writeFileSync(svcPath, cleanSource, "utf8");
    const deadOk = lintService(tmpDir, { dead: true });
    assert.equal(deadOk.ok, true, `Expected clean dead check: ${JSON.stringify(deadOk)}`);
    assert.equal(deadOk.dead.dead_count, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v3.2.1 verifyService --fuzz, --guard, --dead, flag validation, and deterministic bt1_ replay", () => {
  // Flag validation fail-closed checks
  assert.deepEqual(validateBloodVerifyFlags({ fuzz: "5s", guard: true }), { fuzz: "5s", replay: null, guard: true });
  assert.deepEqual(validateBloodVerifyFlags({ fuzz: "50" }), { fuzz: "50", replay: null, guard: false });
  assert.deepEqual(validateBloodVerifyFlags({ replay: "bt1_10_t.prop_foo_12345_0" }), {
    fuzz: null,
    replay: "bt1_10_t.prop_foo_12345_0",
    guard: false,
  });
  // Structural bt1_ token validation accepts `@`, `:`, spaces (BloodWorker @bloodworker.validate test names)
  const atSuite = "t.property: auto-generated @bloodworker.validate fuzzing for create_note";
  const atTok = `bt1_${Buffer.byteLength(atSuite, "utf8")}_${atSuite}_42_0_z2`;
  assert.equal(isValidBloodReplayToken(atTok), true);
  assert.deepEqual(
    extractBloodReplayTokens(
      `replay token: "bt1_8_prop_foo_1_0"\nrerun: blood test --replay '${atTok}' --engine vm`
    ),
    [atTok, "bt1_8_prop_foo_1_0"],
    "Runner --replay token must take precedence over inner pkg/verify token"
  );
  assert.throws(() => validateBloodVerifyFlags({ fuzz: true }), /requires a value/);
  assert.throws(() => validateBloodVerifyFlags({ replay: true }), /requires a deterministic Blood replay token/);
  assert.throws(() => validateBloodVerifyFlags({ fuzz: "0" }), /Invalid --fuzz/);
  assert.throws(() => validateBloodVerifyFlags({ fuzz: "5s;rm -rf /" }), /Invalid --fuzz/);
  assert.throws(() => validateBloodVerifyFlags({ replay: "bad_token" }), /Invalid --replay/);
  assert.throws(
    () => validateBloodVerifyFlags({ fuzz: "10", replay: "bt1_10_t.prop_foo_12345_0" }),
    /Cannot combine --fuzz and --replay/
  );
  assert.throws(
    () => validateBloodVerifyFlags({ guard: true, replay: "bt1_10_t.prop_foo_12345_0" }),
    /Cannot combine --guard and --replay/
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v321-fuzz-"));
  try {
    const svcPath = path.join(tmpDir, "service.blood");
    const cleanSvc = `namespace fuzz_svc
// @bloodworker.service name="fuzz-svc" version="1.0.0"

/// @bloodworker.route POST /v1/echo summary="Echo validated title" tier="read_only" cost=1
/// @bloodworker.validate title:str(2..40) count:int(1..100)
/// @bloodworker.example {"title":"hello","count":5}
pub fn handle_echo(ctx: BwCtx) -> BwResp {
    let t = bw_json_str(ctx.body, "title") ?? ""
    let c = bw_json_i64(ctx.body, "count") ?? 1i64
    bw_json(200u16, "{\\"title\\":\\"\${bw_json_escape(t)}\\",\\"count\\":\${c}}")
}
`;
    fs.writeFileSync(svcPath, cleanSvc, "utf8");

    // 1. Verify with --fuzz 20 --guard --dead ACTUALLY runs native --guard AND VM --fuzz on fuzz_validate_echo
    const verOk = verifyService(tmpDir, {
      strict: true,
      e2e: false,
      fuzz: "20",
      guard: true,
      dead: true,
      recordEvidence: false,
    });
    assert.equal(verOk.report.ok, true);
    assert.equal(verOk.report.bloodTest.fuzz, "20");
    assert.equal(verOk.report.bloodTest.fuzzExecuted, true);
    assert.equal(verOk.report.bloodTest.guard, true);
    assert.equal(verOk.report.bloodDead.deadCount, 0);
    assert.ok(
      verOk.report.bloodTest.raw.includes("--- fuzz (20) ---"),
      `Expected live VM fuzz output section:\n${verOk.report.bloodTest.raw}`
    );

    // 1b. --guard + VM mode must fail closed (never silently strip --guard)
    assert.throws(
      () => verifyService(tmpDir, { testEngine: "vm", guard: true, e2e: false, recordEvidence: false }),
      /--guard.*requires native execution/
    );

    // 2. Inject a failing seeded property test -> verifyService surfaces bt1_ replay token & --replay reproduces it
    const failingPropSvc = `${cleanSvc}
test "deliberate_fuzz_counterexample" (seed: u64, mut t: std.Tape) {
    let _s = seed
    let x = t.uint_span(0u64, 100u64)
    assert x < 5u64
}
`;
    fs.writeFileSync(svcPath, failingPropSvc, "utf8");
    let failErr = null;
    try {
      verifyService(tmpDir, { strict: false, e2e: false, fuzz: "10", recordEvidence: false });
    } catch (err) {
      failErr = err;
    }
    assert.ok(failErr, "Expected failing seeded property test to fail verifyService");
    const tokens = extractBloodReplayTokens(failErr.message);
    assert.ok(tokens.length >= 1, `Expected bt1_ replay token in failure message:\n${failErr.message}`);
    assert.ok(
      failErr.message.includes(`--replay '${tokens[0]}'`),
      `Expected POSIX-quoted deterministic rerun hint with --replay '${tokens[0]}':\n${failErr.message}`
    );

    // Replay the exact captured bt1_ token and confirm deterministic reproduction
    let replayErr = null;
    try {
      verifyService(tmpDir, { strict: false, e2e: false, replay: tokens[0], recordEvidence: false });
    } catch (err) {
      replayErr = err;
    }
    assert.ok(replayErr, "Expected --replay <bt1_token> to deterministically reproduce the failure");
    assert.ok(
      replayErr.message.includes("deliberate_fuzz_counterexample"),
      `Expected deliberate_fuzz_counterexample failure on replay:\n${replayErr.message}`
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v3.2.1 doctor --fix runs blood toolchain install & default on version drift and re-probes", () => {
  if (process.platform === "win32") return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v321-doctor-fix-"));
  try {
    const stateFile = path.join(tmpDir, "version.txt");
    const logFile = path.join(tmpDir, "calls.log");
    const fakeBlood = path.join(tmpDir, "blood");
    fs.writeFileSync(stateFile, "0.0.28\n", "utf8");
    fs.writeFileSync(
      fakeBlood,
      `#!/usr/bin/env sh
set -eu
echo "$*" >> "${logFile}"
if [ "$1" = "--version" ]; then
  VER="$(cat "${stateFile}")"
  echo "blood $VER (#teststub)"
  exit 0
fi
if [ "$1" = "toolchain" ] && [ "$2" = "install" ]; then
  exit 0
fi
if [ "$1" = "toolchain" ] && [ "$2" = "default" ]; then
  echo "$3" > "${stateFile}"
  exit 0
fi
exit 0
`,
      { mode: 0o755 }
    );

    const res = runDoctor({
      fix: true,
      smoke: false,
      env: {
        ...process.env,
        BLOOD_BIN: fakeBlood,
        BLOOD_OFFLINE: "1",
        BLOODWORKER_OFFLINE: "1",
      },
    });
    const bloodCheck = res.checks.find((c) => c.name === "blood");
    assert.ok(bloodCheck, "Expected blood check in doctor report");
    assert.equal(bloodCheck.version, BLOOD_VERSION);
    assert.equal(bloodCheck.versionMatch, true);
    assert.equal(bloodCheck.status, "pass");

    const bloodFix = res.fixes.find((f) => f.check === "blood");
    assert.ok(bloodFix, `Expected blood toolchain fix record in: ${JSON.stringify(res.fixes)}`);
    assert.equal(bloodFix.ok, true);

    const calls = fs.readFileSync(logFile, "utf8");
    assert.ok(calls.includes(`toolchain install ${BLOOD_VERSION}`), `Missing toolchain install call:\n${calls}`);
    assert.ok(calls.includes(`toolchain default ${BLOOD_VERSION}`), `Missing toolchain default call:\n${calls}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
