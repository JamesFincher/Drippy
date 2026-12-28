import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const PORT = Number(process.env.DRIPPY_TEST_PORT || 18787);
const BASE = `http://127.0.0.1:${PORT}`;

async function waitForReady(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // still starting
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for wrangler dev at ${url}`);
}

const logs = [];
const child = spawn(
  "wrangler",
  ["dev", "--port", String(PORT), "--ip", "127.0.0.1", "--inspector-port", "0"],
  { cwd: rootDir, stdio: ["ignore", "pipe", "pipe"] }
);
child.stdout.on("data", (d) => logs.push(d.toString("utf8")));
child.stderr.on("data", (d) => logs.push(d.toString("utf8")));

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}: ${err.stack || err.message}`);
  }
}

try {
  await waitForReady(`${BASE}/health`);

  await test("1. GET /health runs inside Blood WASM on Cloudflare workerd", async () => {
    const res = await fetch(`${BASE}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-drippy-engine"), "blood-wasm-0.0.25");
    assert.equal(res.headers.get("x-drippy-safety-tier"), "read_only");
    const json = await res.json();
    assert.equal(json.status, "ok");
    assert.equal(json.runtime, "cloudflare-workers-blood-wasm");
    assert.equal(json.routes, 11);
  });

  await test("2. Single-source discovery: /openapi.json, /llms.txt, /.well-known/agent.json, /docs", async () => {
    const [oaRes, llmsRes, cardRes, docsRes] = await Promise.all([
      fetch(`${BASE}/openapi.json`),
      fetch(`${BASE}/llms.txt`),
      fetch(`${BASE}/.well-known/agent.json`),
      fetch(`${BASE}/docs`),
    ]);
    assert.equal(oaRes.status, 200);
    const spec = await oaRes.json();
    assert.equal(spec.openapi, "3.1.0");
    assert.equal(spec.paths["/v1/agents/execute"].post["x-drippy-safety-tier"], "requires_approval");

    assert.equal(llmsRes.status, 200);
    const llms = await llmsRes.text();
    assert.match(llms, /X-Token-Budget/);
    assert.match(llms, /POST \/mcp/);

    assert.equal(cardRes.status, 200);
    const card = await cardRes.json();
    assert.equal(card.protocols.mcp.endpoint, "/mcp");
    assert.equal(card.capabilities.self_healing_validation, true);

    assert.equal(docsRes.status, 200);
    const html = await docsRes.text();
    assert.match(html, /Drippy — AI-Native Edge API/);
  });

  await test("3. Field projection (?fields=), X-Agent-Format (compact/ndjson), and X-Token-Budget truncation", async () => {
    const projRes = await fetch(`${BASE}/v1/tasks?fields=id,title`);
    const proj = await projRes.json();
    assert.equal(proj.items.length, 3);
    assert.deepEqual(Object.keys(proj.items[0]).sort(), ["id", "title"]);

    const compactRes = await fetch(`${BASE}/v1/tasks`, {
      headers: { "X-Agent-Format": "compact", "X-Token-Budget": "38" },
    });
    assert.equal(compactRes.status, 200);
    assert.equal(compactRes.headers.get("x-drippy-truncated"), "true");
    const compactText = await compactRes.text();
    assert.match(compactText, /truncated=true/);

    const ndjsonRes = await fetch(`${BASE}/v1/tasks?fields=id,priority`, {
      headers: { "X-Agent-Format": "ndjson" },
    });
    assert.equal(ndjsonRes.status, 200);
    const lines = (await ndjsonRes.text()).trim().split("\n");
    assert.equal(lines.length, 3);
    assert.equal(JSON.parse(lines[0]).id, "task_1");
  });

  await test("4. SafetyTier.Mutating blocks ReadOnly live writes but allows ?dry_run=true preview", async () => {
    const body = JSON.stringify({
      title: "Readonly blocked test",
      priority: 2,
      owner: "agent-ro",
      tags: ["ro"],
      max_tokens: 512,
    });

    const denied = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-Scope": "read_only" },
      body,
    });
    assert.equal(denied.status, 403);
    const err = await denied.json();
    assert.equal(err.code, "SCOPE_READ_ONLY");
    assert.equal(denied.headers.get("x-drippy-self-healing"), "true");

    const preview = await fetch(`${BASE}/v1/tasks?dry_run=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-Scope": "read_only" },
      body,
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.headers.get("x-drippy-dry-run"), "true");
    const pJson = await preview.json();
    assert.equal(pJson.dry_run, true);
    assert.equal(pJson.would_mutate, true);

    // Confirm state was NOT mutated
    const listAfter = await (await fetch(`${BASE}/v1/tasks`)).json();
    assert.equal(listAfter.total, 3);
  });

  await test("5. Self-healing 422 repair_patch lets an AI agent fix an invalid payload and succeed on retry #1", async () => {
    const broken = {
      title: "x",
      priority: 99,
      owner: "",
      tags: ["heal"],
      max_tokens: 8,
    };
    const res1 = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-Scope": "standard" },
      body: JSON.stringify(broken),
    });
    assert.equal(res1.status, 422);
    const err = await res1.json();
    assert.equal(err.code, "VALIDATION_ERROR");
    assert.ok(err.issues.length >= 4);

    // Apply machine-generated repair_patch directly and retry
    const patch = JSON.parse(err.repair_patch);
    const repaired = { ...broken, ...patch };
    const res2 = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-Scope": "standard",
        "Idempotency-Key": "e2e-heal-retry-1",
      },
      body: JSON.stringify(repaired),
    });
    assert.equal(res2.status, 201);
    assert.equal(res2.headers.get("x-drippy-idempotency"), "stored");
    const created = await res2.json();
    assert.equal(created.priority, 5);
    assert.equal(created.max_tokens, 256);

    // Replay same Idempotency-Key -> cached response, zero duplicate task
    const res3 = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-Scope": "standard",
        "Idempotency-Key": "e2e-heal-retry-1",
      },
      body: JSON.stringify(repaired),
    });
    assert.equal(res3.status, 201);
    assert.equal(res3.headers.get("x-drippy-idempotency"), "replayed");
    const replayed = await res3.json();
    assert.equal(replayed.id, created.id);
  });

  await test("6. JSON field typo detection ('priorty' -> 'priority') & route typo-healing (/v1/taks -> /v1/tasks) + 405", async () => {
    const keyTypo = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-Scope": "standard" },
      body: JSON.stringify({ title: "Typo key", priorty: 2, owner: "codex", tags: [], max_tokens: 512 }),
    });
    assert.equal(keyTypo.status, 422);
    const kJson = await keyTypo.json();
    assert.ok(kJson.issues.some((i) => i.code === "unknown_field_typo" && i.expected === "priority"));

    const routeTypo = await fetch(`${BASE}/v1/taks`);
    assert.equal(routeTypo.status, 404);
    const rJson = await routeTypo.json();
    assert.equal(rJson.code, "ROUTE_NOT_FOUND");
    assert.match(rJson.repair_patch, /\/v1\/tasks/);

    const badMethod = await fetch(`${BASE}/health`, { method: "DELETE" });
    assert.equal(badMethod.status, 405);
    const mJson = await badMethod.json();
    assert.equal(mJson.code, "METHOD_NOT_ALLOWED");
  });

  await test("7. PATCH (dry-run diff, enum typo healing, live update) & DELETE lifecycle", async () => {
    const badStatus = await fetch(`${BASE}/v1/tasks/task_1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Agent-Scope": "standard" },
      body: JSON.stringify({ status: "in_progres" }),
    });
    assert.equal(badStatus.status, 422);
    const bs = await badStatus.json();
    assert.match(bs.repair_patch, /in_progress/);

    const dryPatch = await fetch(`${BASE}/v1/tasks/task_1?dry_run=true`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Agent-Scope": "standard" },
      body: JSON.stringify({ status: "done", priority: 1 }),
    });
    assert.equal(dryPatch.status, 200);
    const dp = await dryPatch.json();
    assert.equal(dp.dry_run, true);
    assert.equal(dp.before.status, "in_progress");
    assert.equal(dp.after.status, "done");

    const livePatch = await fetch(`${BASE}/v1/tasks/task_1`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", "X-Agent-Scope": "standard" },
      body: JSON.stringify({ status: "done" }),
    });
    assert.equal(livePatch.status, 200);
    assert.equal((await livePatch.json()).status, "done");

    const del = await fetch(`${BASE}/v1/tasks/task_3`, {
      method: "DELETE",
      headers: { "X-Agent-Scope": "standard" },
    });
    assert.equal(del.status, 200);
    assert.equal((await del.json()).deleted, true);
  });

  await test("8. RequiresApproval safety tier enforces Admin + X-Approval-Token and budget guard returns 429", async () => {
    const body = JSON.stringify({
      goal: "Run edge latency benchmark suite",
      tool: "run_benchmark",
      max_steps: 4,
      cost_cap_cents: 50,
    });

    const stdDenied = await fetch(`${BASE}/v1/agents/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-Scope": "standard" },
      body,
    });
    assert.equal(stdDenied.status, 403);
    assert.equal((await stdDenied.json()).code, "APPROVAL_TIER_REQUIRED");

    const adminNoTok = await fetch(`${BASE}/v1/agents/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Agent-Scope": "admin" },
      body,
    });
    assert.equal(adminNoTok.status, 403);
    assert.equal((await adminNoTok.json()).code, "MISSING_APPROVAL_TOKEN");

    const adminOk = await fetch(`${BASE}/v1/agents/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-Scope": "admin",
        "X-Approval-Token": "approve_james_e2e",
      },
      body,
    });
    assert.equal(adminOk.status, 200);
    assert.equal((await adminOk.json()).approval_verified, true);

    const budget429 = await fetch(`${BASE}/v1/tasks`, {
      headers: { "X-Agent-Budget-Override": "0" },
    });
    assert.equal(budget429.status, 429);
    assert.equal((await budget429.json()).code, "AGENT_BUDGET_EXHAUSTED");
  });

  await test("9. Built-in POST /mcp JSON-RPC 2.0 server exposes tools/list, resources/read, and live tools/call", async () => {
    const init = await (
      await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "1", method: "initialize" }),
      })
    ).json();
    assert.equal(init.result.protocolVersion, "2025-03-26");

    const list = await (
      await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "2", method: "tools/list" }),
      })
    ).json();
    const names = list.result.tools.map((t) => t.name);
    assert.ok(names.includes("drippy_create_task"));
    assert.ok(names.includes("drippy_agent_execute"));

    const resRead = await (
      await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "3",
          method: "resources/read",
          params: { uri: "drippy://llms" },
        }),
      })
    ).json();
    assert.match(resRead.result.contents[0].text, /Drippy/);

    const call = await (
      await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Agent-Scope": "standard" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "4",
          method: "tools/call",
          params: {
            name: "drippy_create_task",
            arguments_json: JSON.stringify({
              title: "Created via edge MCP tool",
              priority: 1,
              owner: "codex",
              tags: ["mcp"],
              max_tokens: 1024,
            }),
          },
        }),
      })
    ).json();
    assert.equal(call.result.isError, false);
    assert.equal(call.result.status, 201);
    const created = JSON.parse(call.result.content[0].text);
    assert.equal(created.title, "Created via edge MCP tool");
  });

  await test("10. Direct Blood WASM zero-alloc route benchmark endpoint succeeds on workerd", async () => {
    const res = await fetch(`${BASE}/_bench/router?n=5000&path=/v1/tasks/task_42&method_code=0`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.engine, "blood-wasm-0.0.25");
    assert.equal(json.matchedRouteId, 7);
    assert.equal(json.iterations, 5000);
  });
} catch (err) {
  failed++;
  console.error("E2E harness error:", err.message);
  console.error("Wrangler logs:\n" + logs.join("").slice(-2000));
} finally {
  child.kill("SIGTERM");
}

console.log(`\nWorker E2E Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
