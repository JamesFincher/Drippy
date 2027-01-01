#!/usr/bin/env node
/**
 * BloodWorker 3.0 · Verified Fabric — Parallel Zero-Daemon Release Verification Gate (`npm run verify:release` / `BW-FAST`).
 *
 * Orchestrates all 52 release verification steps (40 Stage 2 parallel tasks) across bounded parallel workers with:
 *   1. Deliberate child-failure propagation self-test (proves nonzero exits cannot be swallowed)
 *   2. Static, Blood formal verification, ABI parity, WASM build, and Wrangler default+prod dry-run gates
 *   3. Run-scoped content-addressed WASM & compiler proof cache (`BLOODWORKER_BUILD_CACHE_DIR`)
 *      with cross-process file locks (`0` duplicate Blood/LLVM WASM builds across parallel workers)
 *   4. Bounded parallel DAG execution (`os.availableParallelism()`) over all v1 E2E, v2.0, v2.1, v2.2,
 *      isolated `npm pack` tarball smoke, and Final Acceptance Question (`control` PASS vs `no-receipt` FAIL)
 *   5. Pre/post `workerd` / `wrangler` process-leak audit (`leakedDaemons === 0`)
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BLOODWORKER_VERSION } from "../cli/version.mjs";
import { createSessionBuildCache } from "../tests/helpers/build-cache.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BLOOD_BIN = process.env.BLOOD_BIN || path.join(os.homedir(), ".blood", "bin", "blood");
const PARALLELISM = Math.max(2, Math.min(Math.floor((os.availableParallelism ? os.availableParallelism() : 8) / 2), 5));

function countWorkerdProcesses() {
  try {
    const out = execFileSync("ps", ["-axo", "comm="], { encoding: "utf8" });
    return out
      .split(/\r?\n/)
      .filter((line) => /(?:^|\/)(?:workerd|esbuild)$/.test(line.trim())).length;
  } catch {
    return 0;
  }
}

function runStepSync(label, cmd, args, opts = {}) {
  const started = Date.now();
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd || ROOT_DIR,
    env: {
      ...process.env,
      PATH: `${path.join(os.homedir(), ".local", "bin")}:${path.join(os.homedir(), ".blood", "bin")}:${process.env.PATH || ""}`,
      ...(opts.env || {}),
    },
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    stdio: opts.capture ? ["ignore", "pipe", "pipe"] : "inherit",
  });
  const exitCode = res.error ? 1 : res.status ?? 1;
  return {
    label,
    ok: exitCode === 0,
    exitCode,
    durationMs: Date.now() - started,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
    error: res.error ? res.error.message : null,
  };
}

function runStepAsync(label, cmd, args, opts = {}) {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd || ROOT_DIR,
      env: {
        ...process.env,
        PATH: `${path.join(os.homedir(), ".local", "bin")}:${path.join(os.homedir(), ".blood", "bin")}:${process.env.PATH || ""}`,
        ...(opts.env || {}),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    child.on("error", (err) => {
      resolve({
        label,
        ok: false,
        exitCode: 1,
        durationMs: Date.now() - started,
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
        error: err.message,
      });
    });
    child.on("close", (code) => {
      const exitCode = code ?? 1;
      resolve({
        label,
        ok: exitCode === 0,
        exitCode,
        durationMs: Date.now() - started,
        stdout,
        stderr,
        error: null,
      });
    });
  });
}

async function runBoundedPool(tasks, concurrency) {
  /** @type {Array<any>} */
  const out = new Array(tasks.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= tasks.length) return;
      const res = await tasks[idx]();
      out[idx] = res;
      if (res.ok) {
        console.log(`PASS [${res.label}] (${res.durationMs}ms)`);
      } else {
        console.error(`FAIL [${res.label}] exit=${res.exitCode} (${res.durationMs}ms)`);
        if (res.stdout) console.error(res.stdout.slice(-2000));
        if (res.stderr) console.error(res.stderr.slice(-2000));
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, tasks.length) }, () => worker()));
  return out;
}

async function runNpmPackChain(sharedEnv) {
  const tmpPack = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v3-pack-"));
  const packEnv = { ...sharedEnv, BLOODWORKER_TRUST_DIR: path.join(tmpPack, "trust-keys") };
  const chainResults = [];
  try {
    const packRes = await runStepAsync("npm pack tarball", "npm", ["pack", "--pack-destination", tmpPack], {
      cwd: ROOT_DIR,
      env: packEnv,
    });
    chainResults.push(packRes);
    if (!packRes.ok) return chainResults;

    const tgzName = packRes.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    if (!tgzName || !tgzName.endsWith(".tgz")) {
      chainResults.push({
        label: "extract tarball",
        ok: false,
        exitCode: 1,
        durationMs: 0,
        stdout: packRes.stdout,
        stderr: `Unexpected npm pack output: ${packRes.stdout}`,
      });
      return chainResults;
    }

    const extractDir = path.join(tmpPack, "unpacked");
    fs.mkdirSync(extractDir, { recursive: true });
    const extRes = await runStepAsync("extract tarball", "tar", ["-xzf", path.join(tmpPack, tgzName), "-C", extractDir], {
      env: packEnv,
    });
    chainResults.push(extRes);
    if (!extRes.ok) return chainResults;

    const pkgDir = path.join(extractDir, "package");
    const unpackedBin = path.join(pkgDir, "bin", "bloodworker.mjs");
    const isolatedApp = path.join(tmpPack, "isolated-api");

    for (const [label, args] of [
      ["unpacked doctor --json", [unpackedBin, "doctor", "--json"]],
      ["unpacked capabilities --json", [unpackedBin, "capabilities", "--json"]],
      ["unpacked print api", [unpackedBin, "print", "api", isolatedApp]],
      ["unpacked plan --json", [unpackedBin, "plan", isolatedApp, "--json"]],
      ["unpacked verify --json", [unpackedBin, "verify", isolatedApp, "--json"]],
    ]) {
      const r = await runStepAsync(label, process.execPath, args, { cwd: tmpPack, env: packEnv });
      chainResults.push(r);
      if (!r.ok) return chainResults;
    }
    return chainResults;
  } finally {
    fs.rmSync(tmpPack, { recursive: true, force: true });
  }
}

async function runAcceptanceFinalQuestionChain(sharedEnv) {
  const tmpAccept = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v3-accept-"));
  const acceptEnv = { ...sharedEnv, BLOODWORKER_TRUST_DIR: path.join(tmpAccept, "trust-keys") };
  const chainResults = [];
  try {
    const controlCopy = path.join(tmpAccept, "control");
    const brokenCopy = path.join(tmpAccept, "no-receipt");
    fs.cpSync(path.join(ROOT_DIR, "examples", "verified-commerce-fabric"), controlCopy, {
      recursive: true,
      filter: (src) => !src.includes(`${path.sep}.bw`) && !src.includes(`${path.sep}.wrangler`),
    });
    fs.cpSync(controlCopy, brokenCopy, { recursive: true });
    const invFile = path.join(brokenCopy, "services", "inventory", "service.blood");
    const origInv = fs.readFileSync(invFile, "utf8");
    const receiptInsertNeedle =
      ',{\\"sql\\":\\"INSERT INTO inventory_receipts (id, idem_key, tenant_id, order_id, sku, qty, status, note) VALUES (?, ?, ?, ?, ?, ?, \'reserved\', \'\')\\",\\"params\\":[\\"${bw_json_escape(res_id)}\\",\\"${bw_json_escape(idem_key)}\\",\\"${bw_json_escape(tenant_id)}\\",\\"${bw_json_escape(order_id)}\\",\\"${bw_json_escape(sku)}\\",${qty}]}';
    assert.ok(origInv.includes(receiptInsertNeedle), "Expected inventory_receipts INSERT in inventory/service.blood");
    const mutatedInv = origInv
      .replace(receiptInsertNeedle, "")
      .replace('assert step0.body.contains("inventory_receipts")', 'assert step0.body.contains("inventory_stock")');
    fs.writeFileSync(invFile, mutatedInv, "utf8");

    const cliBin = path.join(ROOT_DIR, "bin", "bloodworker.mjs");
    // Run control and broken verification in parallel!
    const [ctlVerify, brkVerify] = await Promise.all([
      runStepAsync(
        "acceptance control verify --fabric --strict --e2e --json",
        process.execPath,
        [cliBin, "verify", controlCopy, "--fabric", "--strict", "--e2e", "--json"],
        { env: acceptEnv }
      ),
      runStepAsync(
        "acceptance broken verify --fabric --strict --e2e --json",
        process.execPath,
        [cliBin, "verify", brokenCopy, "--fabric", "--strict", "--e2e", "--json"],
        { env: acceptEnv }
      ),
    ]);

    chainResults.push(ctlVerify);
    if (!ctlVerify.ok) return chainResults;
    const ctlJson = JSON.parse(ctlVerify.stdout);
    assert.equal(ctlJson.ok, true);
    assert.equal(ctlJson.localCandidate, true);

    const ctlCheck = await runStepAsync(
      "acceptance control release check --target local (exit=0)",
      process.execPath,
      [cliBin, "release", "check", "--run", ctlJson.runId, "--target", "local", "--json"],
      { cwd: controlCopy, env: acceptEnv }
    );
    chainResults.push(ctlCheck);
    if (!ctlCheck.ok) return chainResults;
    const ctlCheckJson = JSON.parse(ctlCheck.stdout);
    assert.equal(ctlCheckJson.ok, true);

    assert.notEqual(brkVerify.exitCode, 0, "Mutated no-receipt fabric MUST exit non-zero during verify");
    const brkJson = JSON.parse(brkVerify.stdout);
    assert.equal(brkJson.ok, false);
    assert.ok(brkJson.runId, "Failed verify run must still emit runId");

    const brkCheck = await runStepAsync(
      "acceptance broken release check --target local (exit=1)",
      process.execPath,
      [cliBin, "release", "check", "--run", brkJson.runId, "--target", "local", "--json"],
      { cwd: brokenCopy, env: acceptEnv }
    );
    assert.equal(brkCheck.exitCode, 1, `Expected exit 1 on broken release check, got ${brkCheck.exitCode}`);
    const brkCheckJson = JSON.parse(brkCheck.stdout);
    assert.equal(brkCheckJson.ok, false);
    assert.equal(brkCheckJson.wroteExternal, false);

    chainResults.push({
      label: "acceptance-final-question-control-vs-no-receipt",
      ok: true,
      exitCode: 0,
      durationMs: brkVerify.durationMs + brkCheck.durationMs,
      stdout: `control=${ctlJson.runId} PASS, no-receipt=${brkJson.runId} FAIL`,
      stderr: "",
    });
    return chainResults;
  } finally {
    fs.rmSync(tmpAccept, { recursive: true, force: true });
  }
}

async function main() {
  const startedAll = Date.now();
  const daemonsBefore = countWorkerdProcesses();
  const sessionCache = createSessionBuildCache();
  const sharedEnv = {
    BLOODWORKER_BUILD_CACHE_DIR: sessionCache.cacheDir,
    BW22_REQUIRE_INTEGRATED: "1",
  };
  /** @type {Array<any>} */
  const results = [];

  try {
    // 1. Deliberate child-failure propagation self-test (proves nonzero exits cannot be swallowed)
    const selfProbe = runStepSync("deliberate-failure-probe", process.execPath, ["-e", "process.exit(1)"], {
      capture: true,
    });
    assert.equal(selfProbe.ok, false, "Runner MUST report ok=false when child exits 1");
    assert.equal(selfProbe.exitCode, 1, "Runner MUST preserve child exit code 1");
    results.push({
      label: "deliberate-failure-probe-verified",
      ok: true,
      exitCode: 0,
      durationMs: selfProbe.durationMs,
    });
    console.log(`PASS [deliberate-failure-probe-verified] (exit=1 propagated cleanly)`);

    // 2. Stage 1: Baseline static + Blood workspace + core WASM build + Wrangler default/prod dry-run
    //     PLUS standalone Blood pkg/verify bounded models in parallel
    console.log(`\n==> [verify:release] Stage 1: Static, Blood workspace, WASM build & pkg/verify models`);
    const [staticGate, regModels, doModels] = await Promise.all([
      runStepAsync("scripts/verify.sh (static + Blood + WASM + dry-run)", "bash", [path.join(ROOT_DIR, "scripts", "verify.sh")], {
        env: { ...sharedEnv, BLOODWORKER_VERIFY_STATIC_ONLY: "1" },
      }),
      runStepAsync("tests/regression/models (Blood pkg/verify)", BLOOD_BIN, ["test"], {
        cwd: path.join(ROOT_DIR, "tests", "regression", "models"),
        env: sharedEnv,
      }),
      runStepAsync("tests/v21-do/models (Blood pkg/verify)", BLOOD_BIN, ["test"], {
        cwd: path.join(ROOT_DIR, "tests", "v21-do", "models"),
        env: sharedEnv,
      }),
    ]);

    for (const r of [staticGate, regModels, doModels]) {
      results.push(r);
      if (!r.ok) {
        console.error(`FAIL [${r.label}] exit=${r.exitCode} (${r.durationMs}ms)`);
        if (r.stdout) console.error(r.stdout.slice(-2000));
        if (r.stderr) console.error(r.stderr.slice(-2000));
        throw new Error(`Release gate failed at '${r.label}' (exit=${r.exitCode})`);
      }
      console.log(`PASS [${r.label}] (${r.durationMs}ms)`);
    }

    // 3. Stage 2: Bounded Parallel Suite DAG (ordered longest-pole first so heavy suites start at t=0)
    console.log(`\n==> [verify:release] Stage 2: Parallel E2E + v2.0/v2.1/v2.2 + npm pack + Acceptance DAG (workers=${PARALLELISM})`);

    /** @type {Array<() => Promise<any>>} */
    const parallelTasks = [
      // Longest poles first (LPT scheduling)
      () => runStepAsync("node --test tests/v22-acceptance/t01-t14.acceptance.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v22-acceptance/t01-t14.acceptance.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/regression/live-mutants.e2e.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/regression/live-mutants.e2e.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v22-runtime/runtime-v22.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v22-runtime/runtime-v22.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/mesh-runtime/commerce-fabric.e2e.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/mesh-runtime/commerce-fabric.e2e.test.mjs")], { env: sharedEnv }),
      async () => {
        const t0 = Date.now();
        const chain = await runAcceptanceFinalQuestionChain(sharedEnv);
        const failed = chain.find((c) => !c.ok);
        return {
          label: "acceptance-final-question-chain",
          ok: !failed,
          exitCode: failed ? failed.exitCode : 0,
          durationMs: Date.now() - t0,
          stdout: chain.map((c) => `${c.label}: ${c.ok ? "PASS" : "FAIL"} (${c.durationMs}ms)`).join("\n"),
          stderr: failed ? `${failed.stdout || ""}\n${failed.stderr || ""}` : "",
          chain,
        };
      },
      () => runStepAsync("e2e: tests/persistence-bindings.e2e.test.mjs", process.execPath, [path.join(ROOT_DIR, "tests/persistence-bindings.e2e.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("e2e: tests/hardening.e2e.test.mjs", process.execPath, [path.join(ROOT_DIR, "tests/hardening.e2e.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("e2e: tests/fabric.e2e.test.mjs", process.execPath, [path.join(ROOT_DIR, "tests/fabric.e2e.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("e2e: tests/cli.e2e.test.mjs", process.execPath, [path.join(ROOT_DIR, "tests/cli.e2e.test.mjs")], { env: sharedEnv }),
      async () => {
        const t0 = Date.now();
        const chain = await runNpmPackChain(sharedEnv);
        const failed = chain.find((c) => !c.ok);
        return {
          label: "npm-pack-isolated-smoke-chain",
          ok: !failed,
          exitCode: failed ? failed.exitCode : 0,
          durationMs: Date.now() - t0,
          stdout: chain.map((c) => `${c.label}: ${c.ok ? "PASS" : "FAIL"} (${c.durationMs}ms)`).join("\n"),
          stderr: failed ? `${failed.stdout || ""}\n${failed.stderr || ""}` : "",
          chain,
        };
      },
      () => runStepAsync("node --test tests/v322-r2-media-vault.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v322-r2-media-vault.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v321-blood30-preship-checking.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v321-blood30-preship-checking.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v320-cloudflare-platform-wave.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v320-cloudflare-platform-wave.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v310-fullstack-bleeding-edge.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v310-fullstack-bleeding-edge.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v301-verified-fabric-regressions.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v301-verified-fabric-regressions.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v21-kernel/kernel-v21.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v21-kernel/kernel-v21.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v21-integration/integration-v21.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v21-integration/integration-v21.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/regression/oracles.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/regression/oracles.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v22-interfaces/interfaces-v22.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v22-interfaces/interfaces-v22.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("e2e: tests/fabric-mesh.e2e.test.mjs", process.execPath, [path.join(ROOT_DIR, "tests/fabric-mesh.e2e.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("e2e: tests/mutations.e2e.test.mjs", process.execPath, [path.join(ROOT_DIR, "tests/mutations.e2e.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("e2e: tests/onboarding.e2e.test.mjs", process.execPath, [path.join(ROOT_DIR, "tests/onboarding.e2e.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("e2e: tests/worker.e2e.test.mjs", process.execPath, [path.join(ROOT_DIR, "tests/worker.e2e.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("e2e: tests/control-plane.e2e.test.mjs", process.execPath, [path.join(ROOT_DIR, "tests/control-plane.e2e.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v2-contracts/contracts.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v2-contracts/contracts.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v2-fabric/fabric-v2.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v2-fabric/fabric-v2.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/mesh-runtime/hops/hops.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/mesh-runtime/hops/hops.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v21-rpc/rpc-v21.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v21-rpc/rpc-v21.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v22-model/model-v22.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v22-model/model-v22.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v21-hygiene/hygiene-v21.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v21-hygiene/hygiene-v21.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v2-evidence/evidence-preflight.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v2-evidence/evidence-preflight.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v2-state/state-v2.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v2-state/state-v2.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v21-evidence/evidence-v21.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v21-evidence/evidence-v21.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v22-release/release-v22.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v22-release/release-v22.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v21-do/do-v21.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v21-do/do-v21.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v21-sql/sql-v21.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v21-sql/sql-v21.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v22-compiler/compiler-v22.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v22-compiler/compiler-v22.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v22-rules/rules-v22.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v22-rules/rules-v22.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v2-design/design-ir.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v2-design/design-ir.test.mjs")], { env: sharedEnv }),
      () => runStepAsync("node --test tests/v2-migrations/migration-rehearsal.test.mjs", process.execPath, ["--test", path.join(ROOT_DIR, "tests/v2-migrations/migration-rehearsal.test.mjs")], { env: sharedEnv }),
    ];

    const poolOut = await runBoundedPool(parallelTasks, PARALLELISM);
    for (const item of poolOut) {
      if (Array.isArray(item.chain)) {
        for (const sub of item.chain) results.push(sub);
      } else {
        results.push(item);
      }
    }

    const failedSteps = results.filter((r) => !r.ok);
    if (failedSteps.length > 0) {
      process.exitCode = 1;
      throw new Error(
        `Release gate failed on ${failedSteps.length} step(s): ${failedSteps.map((s) => s.label).join(", ")}`
      );
    }

    // Give closing child descriptors 150ms to reap before checking daemon leak count
    await new Promise((r) => setTimeout(r, 150));
    const daemonsAfter = countWorkerdProcesses();
    const leakedDaemons = Math.max(0, daemonsAfter - daemonsBefore);
    assert.equal(
      leakedDaemons,
      0,
      `Detected ${leakedDaemons} leaked workerd/esbuild daemon process(es) (before=${daemonsBefore}, after=${daemonsAfter})`
    );

    const summary = {
      ok: true,
      version: BLOODWORKER_VERSION,
      parallelWorkers: PARALLELISM,
      leakedDaemons,
      durationMs: Date.now() - startedAll,
      stepsPassed: results.filter((r) => r.ok).length,
      stepsFailed: results.filter((r) => !r.ok).length,
      steps: results.map((r) => ({
        label: r.label,
        ok: r.ok,
        exitCode: r.exitCode,
        durationMs: r.durationMs,
      })),
    };
    console.log(`\n${JSON.stringify(summary, null, 2)}`);
  } finally {
    sessionCache.cleanup();
  }
}

main().catch((err) => {
  console.error(`\nverify:release FAILED: ${err.message}`);
  process.exit(1);
});
