#!/usr/bin/env node
/**
 * Tier 1 — Sub-4-Second Zero-Daemon Parallel Inner-Loop Verification (`npm run verify:fast` / `BW-FAST`).
 *
 * Runs ALL deterministic compiler, type, ABI, manual, boundary, and direct V8 WebAssembly
 * contract/policy checks IN PARALLEL with `0` spawned daemons:
 *   1. Blood workspace `blood test` + `blood --json check` + `blood lint --json`
 *   2. Blood `pkg/verify` bounded models (`tests/regression/models/` & `tests/v21-do/models/`)
 *   3. Max-strict TypeScript (`tsc -p tsconfig.json` & `tsc -p tsconfig.cli.json`)
 *   4. ABI parity (`emit-ts-abi.mjs --check`), `check-floating-promises.mjs`, `check-package-boundaries.mjs`
 *   5. Zero-context AI agent manual parity (`eval-zero-context.mjs`) & zero-legacy-brand grep
 *   6. Direct V8 `WebAssembly.Instance` contract & policy smoke check against `worker/dist/bloodworker.wasm`
 *   7. Unhobbling harness audit (`compound audit . --json`)
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BLOOD_BIN = process.env.BLOOD_BIN || path.join(os.homedir(), ".blood", "bin", "blood");
const TSC_BIN = path.join(ROOT_DIR, "node_modules", ".bin", "tsc");

registerHooks({
  resolve(specifier, ctx, next) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.(?:ts|mts|cts|js|mjs|cjs|json)$/.test(specifier) &&
      ctx.parentURL?.startsWith("file://")
    ) {
      const parentPath = fileURLToPath(ctx.parentURL);
      const candidateTs = path.resolve(path.dirname(parentPath), `${specifier}.ts`);
      if (fs.existsSync(candidateTs)) return next(`${specifier}.ts`, ctx);
      const candidateDts = path.resolve(path.dirname(parentPath), `${specifier}.d.ts`);
      if (fs.existsSync(candidateDts)) return next(`${specifier}.d.ts`, ctx);
    }
    return next(specifier, ctx);
  },
});

function spawnAsync(label, cmd, args, opts = {}) {
  const t0 = performance.now();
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
        durationMs: Math.round(performance.now() - t0),
        stdout,
        stderr: `${stderr}\n${err.message}`.trim(),
      });
    });
    child.on("close", (code) => {
      resolve({
        label,
        ok: (code ?? 1) === 0,
        exitCode: code ?? 1,
        durationMs: Math.round(performance.now() - t0),
        stdout,
        stderr,
      });
    });
  });
}

async function runDirectV8WasmSmoke() {
  const t0 = performance.now();
  const wasmPath = path.join(ROOT_DIR, "worker", "dist", "bloodworker.wasm");
  assert.ok(fs.existsSync(wasmPath), "worker/dist/bloodworker.wasm missing — run `npm run build:wasm`");
  const wasmBytes = fs.readFileSync(wasmPath);
  const wasmModule = await WebAssembly.compile(wasmBytes);
  assert.equal(WebAssembly.Module.imports(wasmModule).length, 0, "bloodworker.wasm must remain zero-import");

  const { BwWasmKernel } = await import("../runtime/worker/wasm-bridge-core.ts");
  const kernel = new BwWasmKernel(wasmModule);

  const openapi = JSON.parse(kernel.openapi());
  assert.equal(openapi.openapi, "3.1.0");
  assert.equal(openapi.info.version, "3.2.1");
  assert.ok(openapi["x-bloodworker"], "Expected x-bloodworker OpenAPI extension");

  const card = JSON.parse(kernel.agentCard());
  assert.equal(card.name, "BloodWorker");
  assert.equal(card.version, "3.2.1");

  const llms = kernel.llmsTxt();
  assert.ok(llms.includes("https://bloodworker.dev"));
  const legacyBrand = String.fromCharCode(100, 114, 105, 112, 112, 121);
  assert.ok(!new RegExp(legacyBrand, "i").test(llms), "llms.txt must contain zero legacy brand references");

  const routerMatch = kernel.benchRouteMatch(0, "/v1/tasks/task_42", 64, true);
  assert.equal(routerMatch.matchedRouteId, 7, "Zero-alloc router must match GET /v1/tasks/{task_id} -> route 7");

  const fastHealth = kernel.fastDispatch({
    methodCode: 0,
    scopeCode: 0,
    formatCode: 0,
    dryRun: false,
    approvalVerified: false,
    tokenBudget: 0,
    remainingBudget: 100,
    nextId: 1,
    path: "/health",
    fields: "",
    tasksBin: new Uint8Array(0),
    tasksCount: 0,
    bodyBytes: new Uint8Array(0),
  });
  assert.ok(fastHealth, "Expected fastDispatch result for GET /health");
  assert.equal(fastHealth.status, 200);
  assert.equal(JSON.parse(new TextDecoder().decode(fastHealth.bodyBytes)).status, "ok");

  return {
    label: "v8-direct-wasm-smoke",
    ok: true,
    exitCode: 0,
    durationMs: Math.round(performance.now() - t0),
    stdout: `0-import WASM (${wasmBytes.length} B), OpenAPI 3.1 + router + /health verified in V8`,
    stderr: "",
  };
}

async function runBloodWorkspaceWave() {
  const t0 = performance.now();
  const testRes = await spawnAsync("blood-workspace-test", BLOOD_BIN, ["test"]);
  if (!testRes.ok) return testRes;
  const chkRes = await spawnAsync("blood-workspace-check", BLOOD_BIN, ["--all-errors", "--json", "check"]);
  if (!chkRes.ok) return chkRes;
  const chkJson = JSON.parse(chkRes.stdout);
  if (!chkJson.ok || (chkJson.diagnostics && chkJson.diagnostics.length > 0)) {
    return { ...chkRes, ok: false, exitCode: 1, stderr: JSON.stringify(chkJson.diagnostics) };
  }
  const lintRes = await spawnAsync("blood-workspace-lint", BLOOD_BIN, ["lint", "--json"]);
  if (!lintRes.ok) return lintRes;
  const lintJson = JSON.parse(lintRes.stdout);
  if ((lintJson.count || 0) !== 0) {
    return { ...lintRes, ok: false, exitCode: 1, stderr: lintRes.stdout };
  }
  const deadRes = await spawnAsync("blood-core-dead-code", BLOOD_BIN, ["lint", "--dead", "--json", "blood-core/"]);
  if (!deadRes.ok) return deadRes;
  const deadJson = JSON.parse(deadRes.stdout);
  const deadCount = deadJson?.dead?.dead_count ?? 0;
  if (deadCount !== 0) {
    return { ...deadRes, ok: false, exitCode: 1, stderr: deadRes.stdout };
  }
  return {
    label: "blood-workspace (test + check --all-errors + lint + dead)",
    ok: true,
    exitCode: 0,
    durationMs: Math.round(performance.now() - t0),
    stdout: testRes.stdout.trim(),
    stderr: "",
  };
}

async function main() {
  const t0 = performance.now();

  const tasks = [
    runBloodWorkspaceWave(),
    spawnAsync("blood-models-regression", BLOOD_BIN, ["test"], {
      cwd: path.join(ROOT_DIR, "tests", "regression", "models"),
    }),
    spawnAsync("blood-models-v21-do", BLOOD_BIN, ["test"], {
      cwd: path.join(ROOT_DIR, "tests", "v21-do", "models"),
    }),
    spawnAsync("tsc-strict-worker", TSC_BIN, ["-p", path.join(ROOT_DIR, "tsconfig.json")]),
    spawnAsync("tsc-checkjs-cli", TSC_BIN, ["-p", path.join(ROOT_DIR, "tsconfig.cli.json")]),
    spawnAsync("abi-parity", process.execPath, [path.join(ROOT_DIR, "scripts", "emit-ts-abi.mjs"), "--check"]),
    spawnAsync("floating-promises", process.execPath, [path.join(ROOT_DIR, "scripts", "check-floating-promises.mjs")]),
    spawnAsync("package-boundaries", process.execPath, [path.join(ROOT_DIR, "scripts", "check-package-boundaries.mjs")]),
    spawnAsync("zero-context-eval", process.execPath, [path.join(ROOT_DIR, "scripts", "eval-zero-context.mjs")]),
    spawnAsync("zero-legacy-grep", "bash", [
      "-c",
      `git grep -in "${String.fromCharCode(100, 114, 105, 112, 112, 121)}" && exit 1 || exit 0`,
    ]),
    spawnAsync("compound-audit", "bash", [
      "-c",
      'if command -v compound >/dev/null 2>&1; then compound audit . --json | node -e \'const r=JSON.parse(require("fs").readFileSync(0,"utf8")); if(r.score<100||r.findingsCount>0) process.exit(1);\'; fi',
    ]),
    runDirectV8WasmSmoke().catch((err) => ({
      label: "v8-direct-wasm-smoke",
      ok: false,
      exitCode: 1,
      durationMs: Math.round(performance.now() - t0),
      stdout: "",
      stderr: err.stack || err.message,
    })),
  ];

  const results = await Promise.all(tasks);
  const totalMs = Math.round(performance.now() - t0);
  const failures = results.filter((r) => !r.ok);

  for (const r of results) {
    console.log(`${r.ok ? "PASS" : "FAIL"} [${r.label}] (${r.durationMs}ms)`);
    if (!r.ok) {
      if (r.stdout) console.error(r.stdout.trim().slice(-1200));
      if (r.stderr) console.error(r.stderr.trim().slice(-1200));
    }
  }

  if (failures.length > 0) {
    console.error(`\nverify:fast FAILED (${failures.length}/${results.length} failed in ${totalMs}ms)`);
    process.exit(1);
  }

  console.log(`\nverify:fast PASS (${results.length}/${results.length} checks, 0 daemons, ${totalMs}ms)`);
}

main().catch((err) => {
  console.error(err.stack || err.message);
  process.exit(1);
});
