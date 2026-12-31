import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const WASM_PORT = 18791;
const JS_PORT = 18792;
const REQUESTS = Number(process.env.BENCH_REQUESTS || 300);
const WARMUP = 30;
const BENCH_AUTH = "Bearer bw_dev_bench_key";

const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-bench-do-"));

function startWrangler(configFile, port, extraArgs = []) {
  return spawn(
    "wrangler",
    [
      "dev",
      "-c",
      configFile,
      "--port",
      String(port),
      "--ip",
      "127.0.0.1",
      "--inspector-port",
      "0",
      ...extraArgs,
    ],
    { cwd: rootDir, stdio: ["ignore", "pipe", "pipe"] }
  );
}

async function waitReady(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function summarize(samplesMs) {
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const at = (p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  return {
    n: sorted.length,
    meanMs: Number((sum / sorted.length).toFixed(3)),
    p50Ms: Number(at(0.5).toFixed(3)),
    p95Ms: Number(at(0.95).toFixed(3)),
    p99Ms: Number(at(0.99).toFixed(3)),
    rps: Math.round(sorted.length / (sum / 1000)),
  };
}

async function benchHttp(url, opts, expectedStatus, verifyBody) {
  for (let i = 0; i < WARMUP; i++) {
    const res = await fetch(url, opts);
    assert.equal(res.status, expectedStatus, `Warmup status mismatch on ${url}: ${res.status}`);
    await res.text();
  }
  const times = [];
  for (let i = 0; i < REQUESTS; i++) {
    const t0 = performance.now();
    const res = await fetch(url, opts);
    const body = await res.text();
    const elapsed = performance.now() - t0;
    assert.equal(
      res.status,
      expectedStatus,
      `Sample ${i} status mismatch on ${url}: got ${res.status}, expected ${expectedStatus}, body=${body.slice(0, 160)}`
    );
    if (i === 0 || i === REQUESTS - 1) {
      verifyBody(JSON.parse(body));
    }
    times.push(elapsed);
  }
  return { ...summarize(times), verifiedStatus: expectedStatus };
}

const wasmPath = path.join(rootDir, "worker/dist/bloodworker.wasm");
const wasmBytes = fs.readFileSync(wasmPath);
const wasmGzipBytes = zlib.gzipSync(wasmBytes, { level: 9 });

const wasmProc = startWrangler("wrangler.toml", WASM_PORT, [
  "--persist-to",
  persistDir,
  "--var",
  "BLOODWORKER_DEV_MODE:true",
]);
const jsProc = startWrangler("wrangler.baseline.toml", JS_PORT, [
  "--var",
  "BLOODWORKER_DEV_MODE:true",
]);

try {
  await Promise.all([
    waitReady(`http://127.0.0.1:${WASM_PORT}/health`),
    waitReady(`http://127.0.0.1:${JS_PORT}/health`),
  ]);

  const scenarios = [
    {
      name: "GET /health",
      path: "/health",
      expectedStatus: 200,
      opts: { method: "GET", headers: { Authorization: BENCH_AUTH } },
      verifyBody: (j) => assert.equal(j.status, "ok"),
    },
    {
      name: "GET /v1/tasks?fields=id,title",
      path: "/v1/tasks?fields=id,title",
      expectedStatus: 200,
      opts: { method: "GET", headers: { Authorization: BENCH_AUTH } },
      verifyBody: (j) => assert.ok(Array.isArray(j.items) && j.items.length >= 3),
    },
    {
      name: "POST /v1/tasks (422 self-healing validation + repair_patch)",
      path: "/v1/tasks",
      expectedStatus: 422,
      opts: {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: BENCH_AUTH },
        body: JSON.stringify({ title: "x", priority: 99, owner: "", tags: [], max_tokens: 4 }),
      },
      verifyBody: (j) => {
        assert.equal(j.code, "VALIDATION_ERROR");
        assert.ok(typeof j.repair_patch === "string" && j.repair_patch.includes("priority"));
      },
    },
    {
      name: "POST /v1/tasks?dry_run=true (valid simulation)",
      path: "/v1/tasks?dry_run=true",
      expectedStatus: 200,
      opts: {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: BENCH_AUTH },
        body: JSON.stringify({
          title: "Benchmark dry-run task",
          priority: 2,
          owner: "gemini",
          tags: ["bench"],
          max_tokens: 1024,
        }),
      },
      verifyBody: (j) => assert.equal(j.dry_run, true),
    },
  ];

  const httpResults = [];
  for (const sc of scenarios) {
    const wasmStat = await benchHttp(
      `http://127.0.0.1:${WASM_PORT}${sc.path}`,
      sc.opts,
      sc.expectedStatus,
      sc.verifyBody
    );
    const jsStat = await benchHttp(
      `http://127.0.0.1:${JS_PORT}${sc.path}`,
      sc.opts,
      sc.expectedStatus,
      sc.verifyBody
    );
    httpResults.push({ scenario: sc.name, wasmDurableObject: wasmStat, jsStatelessBaseline: jsStat });
  }

  // In-isolate hot-path route matching benchmark (50,000 iterations x 5 trials, measuring BOTH in-wasm-batch and js-per-call)
  await fetch(`http://127.0.0.1:${WASM_PORT}/_bench/router?n=5000&path=/v1/tasks/task_42&method_code=0&mode=in-wasm-batch`);
  await fetch(`http://127.0.0.1:${WASM_PORT}/_bench/router?n=5000&path=/v1/tasks/task_42&method_code=0&mode=js-per-call`);
  await fetch(`http://127.0.0.1:${JS_PORT}/_bench/router?n=5000&path=/v1/tasks/task_42&method_code=0`);

  const routerTrials = 5;
  const routerIters = 50_000;
  const wasmRouterBatchUs = [];
  const wasmRouterPerCallUs = [];
  const jsRouterUs = [];
  for (let i = 0; i < routerTrials; i++) {
    const wb = await (
      await fetch(`http://127.0.0.1:${WASM_PORT}/_bench/router?n=${routerIters}&path=/v1/tasks/task_42&method_code=0&mode=in-wasm-batch`)
    ).json();
    const wp = await (
      await fetch(`http://127.0.0.1:${WASM_PORT}/_bench/router?n=${routerIters}&path=/v1/tasks/task_42&method_code=0&mode=js-per-call`)
    ).json();
    const j = await (
      await fetch(`http://127.0.0.1:${JS_PORT}/_bench/router?n=${routerIters}&path=/v1/tasks/task_42&method_code=0`)
    ).json();
    assert.equal(wb.matchedRouteId, 7);
    assert.equal(wp.matchedRouteId, 7);
    assert.equal(j.matchedRouteId, 7);
    wasmRouterBatchUs.push(wb.elapsedUs);
    wasmRouterPerCallUs.push(wp.elapsedUs);
    jsRouterUs.push(j.elapsedUs);
  }
  wasmRouterBatchUs.sort((a, b) => a - b);
  wasmRouterPerCallUs.sort((a, b) => a - b);
  jsRouterUs.sort((a, b) => a - b);
  const wasmBatchMedUs = wasmRouterBatchUs[Math.floor(routerTrials / 2)];
  const wasmPerCallMedUs = wasmRouterPerCallUs[Math.floor(routerTrials / 2)];
  const jsMedUs = jsRouterUs[Math.floor(routerTrials / 2)];

  const report = {
    timestamp: new Date().toISOString(),
    methodologyNote:
      "BloodWorker WASM Worker routes HTTP requests through a single-writer Cloudflare Durable Object (atomic storage + HMAC auth + WASM kernel); JS baseline is stateless in-isolate with equivalent auth/validation/typo logic. In-isolate /_bench/router reports BOTH mode=in-wasm-batch (1 JS->WASM boundary crossing for N matches) and mode=js-per-call (N individual JS->WASM boundary crossings) against N JS matchRouteCodeJs calls.",
    requestsPerScenario: REQUESTS,
    allSamplesStatusVerified: true,
    wasmBinaryBytes: wasmBytes.length,
    wasmBinaryGzipBytes: wasmGzipBytes.length,
    inIsolateRouterBench: {
      iterations: routerIters,
      bloodWasmBatchMedianUs: wasmBatchMedUs,
      bloodWasmBatchNsPerMatch: Number(((wasmBatchMedUs * 1000) / routerIters).toFixed(1)),
      bloodWasmJsPerCallMedianUs: wasmPerCallMedUs,
      bloodWasmJsPerCallNsPerMatch: Number(((wasmPerCallMedUs * 1000) / routerIters).toFixed(1)),
      jsBaselineMedianUs: jsMedUs,
      jsBaselineNsPerMatch: Number(((jsMedUs * 1000) / routerIters).toFixed(1)),
      batchSpeedupRatio: wasmBatchMedUs > 0 ? Number((jsMedUs / wasmBatchMedUs).toFixed(2)) : null,
      perCallSpeedupRatio: wasmPerCallMedUs > 0 ? Number((jsMedUs / wasmPerCallMedUs).toFixed(2)) : null,
    },
    httpBenchmarks: httpResults,
  };

  console.log(JSON.stringify(report, null, 2));
} finally {
  wasmProc.kill("SIGTERM");
  jsProc.kill("SIGTERM");
  fs.rmSync(persistDir, { recursive: true, force: true });
}
