import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bootSingleWorker, findFreePort } from "./helpers/miniflare-harness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const PORT = Number(process.env.BLOODWORKER_TEST_PORT || (await findFreePort()));
const BASE = `http://127.0.0.1:${PORT}`;

const STD_KEY_A = "Bearer bw_dev_std_key";
const STD_KEY_B = "Bearer bw_dev_std_key_b";
const ADMIN_KEY = "Bearer bw_dev_admin_key";
const LOWBUDGET_KEY = "Bearer bw_dev_lowbudget_key";
const EXACTBUDGET_STD_KEY = "Bearer bw_dev_exactbudget_std_key";
const DEV_APPROVAL_SECRET = "bw_local_dev_hmac_secret_do_not_use_in_prod";

function sha256Hex(text) {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function signApproval(principal, method, reqPath, body) {
  const payloadHash = sha256Hex(body);
  const message = `${principal}\n${method.toUpperCase()}\n${reqPath}\n${payloadHash}`;
  const sig = crypto
    .createHmac("sha256", DEV_APPROVAL_SECRET)
    .update(message, "utf8")
    .digest("hex");
  return `v1.${sig}`;
}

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

function startWorker(persistDir, port, extraVars = []) {
  const logs = [];
  const bootPromise = bootSingleWorker({
    cwd: rootDir,
    configPath: path.join(rootDir, "wrangler.toml"),
    persistDir,
    port,
    extraVars: ["BLOODWORKER_DEV_MODE:true", "BLOODWORKER_BUDGET_WINDOW_MS:350", ...extraVars],
  }).then((handle) => {
    for (const l of handle.logs) logs.push(l);
    return handle;
  });
  return { proc: { __mfBoot: bootPromise, exitCode: null }, logs };
}

async function stopWorker(proc) {
  if (!proc) return;
  if (proc.__mfBoot) {
    const handle = await proc.__mfBoot.catch(() => null);
    if (handle) await handle.close();
  }
}

const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-do-e2e-"));
let worker = startWorker(persistDir, PORT);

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

  await test("1. GET /health runs inside Blood WASM + Durable Object on Cloudflare workerd", async () => {
    const res = await fetch(`${BASE}/health`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("x-bloodworker-engine"), "blood-wasm-0.0.30");
    assert.match(res.headers.get("x-bloodworker-principal") || "", /^anon_[0-9a-f]{12}$/);
    assert.equal(res.headers.get("x-bloodworker-scope"), "read_only");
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
    assert.equal(spec.paths["/v1/agents/execute"].post["x-bloodworker-safety-tier"], "requires_approval");

    assert.equal(llmsRes.status, 200);
    const llms = await llmsRes.text();
    assert.match(llms, /Authorization/);
    assert.match(llms, /POST \/mcp/);

    assert.equal(cardRes.status, 200);
    const card = await cardRes.json();
    assert.equal(card.protocols.mcp.endpoint, "/mcp");
    assert.equal(card.capabilities.self_healing_validation, true);

    assert.equal(docsRes.status, 200);
    assert.match(await docsRes.text(), /BloodWorker — AI-Native Edge API/);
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
    assert.equal(compactRes.headers.get("x-bloodworker-truncated"), "true");
    assert.match(await compactRes.text(), /truncated=true/);

    const ndjsonRes = await fetch(`${BASE}/v1/tasks?fields=id,priority`, {
      headers: { "X-Agent-Format": "ndjson" },
    });
    assert.equal(ndjsonRes.status, 200);
    const lines = (await ndjsonRes.text()).trim().split("\n");
    assert.equal(lines.length, 3);
    assert.equal(JSON.parse(lines[0]).id, "task_1");
  });

  await test("4. Security: forged X-Agent-Scope/X-Approval-Token/X-Agent-Budget-Override headers are ignored", async () => {
    const body = JSON.stringify({
      title: "Escalation attempt",
      priority: 1,
      owner: "attacker",
      tags: ["sec"],
      max_tokens: 512,
    });

    // Unauthenticated caller spoofing X-Agent-Scope: admin must be blocked with 403
    const spoofMut = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Agent-Scope": "admin",
        "X-Agent-Id": "dev_admin",
      },
      body,
    });
    assert.equal(spoofMut.status, 403);
    assert.equal(spoofMut.headers.get("x-bloodworker-scope"), "read_only");
    assert.equal((await spoofMut.json()).code, "SCOPE_READ_ONLY");

    // Unauthenticated caller can still preview with ?dry_run=true without mutating
    const preview = await fetch(`${BASE}/v1/tasks?dry_run=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
    });
    assert.equal(preview.status, 200);
    assert.equal((await preview.json()).dry_run, true);
    assert.equal((await (await fetch(`${BASE}/v1/tasks`)).json()).total, 3);

    // Real low-budget key (maxBudget=1) exhausts budget on 2nd call; X-Agent-Budget-Override cannot bypass 429;
    // then replenishes automatically after the configured budget window (350ms)!
    const firstOk = await fetch(`${BASE}/health`, {
      headers: { Authorization: LOWBUDGET_KEY },
    });
    assert.equal(firstOk.status, 200);
    const secondDenied = await fetch(`${BASE}/health`, {
      headers: {
        Authorization: LOWBUDGET_KEY,
        "X-Agent-Budget-Override": "999999",
      },
    });
    assert.equal(secondDenied.status, 429);
    assert.ok(Number(secondDenied.headers.get("retry-after")) >= 1);
    assert.equal((await secondDenied.json()).code, "AGENT_BUDGET_EXHAUSTED");

    await new Promise((r) => setTimeout(r, 420));
    const replenished = await fetch(`${BASE}/health`, {
      headers: { Authorization: LOWBUDGET_KEY },
    });
    assert.equal(replenished.status, 200);

    // Distinct Cloudflare CF-Connecting-IP headers get isolated principals, while spoofed X-Forwarded-For is ignored
    const anon1 = await fetch(`${BASE}/health`, { headers: { "CF-Connecting-IP": "203.0.113.10" } });
    const anon2 = await fetch(`${BASE}/health`, { headers: { "CF-Connecting-IP": "203.0.113.11" } });
    assert.notEqual(anon1.headers.get("x-bloodworker-principal"), anon2.headers.get("x-bloodworker-principal"));
    const xffSpoof1 = await fetch(`${BASE}/health`, { headers: { "X-Forwarded-For": "198.51.100.1" } });
    const xffSpoof2 = await fetch(`${BASE}/health`, { headers: { "X-Forwarded-For": "198.51.100.2" } });
    assert.equal(xffSpoof1.headers.get("x-bloodworker-principal"), xffSpoof2.headers.get("x-bloodworker-principal"));

    // Checked-in wrangler.toml defaults to fail-closed BLOODWORKER_DEV_MODE = "false"
    const toml = fs.readFileSync(path.join(rootDir, "wrangler.toml"), "utf8");
    assert.match(toml, /BLOODWORKER_DEV_MODE\s*=\s*"false"/);
  });

  await test("5. Self-healing 422 repair_patch succeeds on retry #1 + principal/path/payload idempotency conflict (409)", async () => {
    const broken = { title: "x", priority: 99, owner: "", tags: ["heal"], max_tokens: 8 };
    const res1 = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body: JSON.stringify(broken),
    });
    assert.equal(res1.status, 422);
    const err = await res1.json();
    assert.equal(err.code, "VALIDATION_ERROR");

    const repaired = { ...broken, ...JSON.parse(err.repair_patch) };
    const res2 = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: STD_KEY_A,
        "Idempotency-Key": "idem-heal-1",
      },
      body: JSON.stringify(repaired),
    });
    assert.equal(res2.status, 201);
    assert.equal(res2.headers.get("x-bloodworker-idempotency"), "stored");
    const createdA = await res2.json();

    // Same principal + same key + same payload -> replayed
    const replay = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: STD_KEY_A,
        "Idempotency-Key": "idem-heal-1",
      },
      body: JSON.stringify(repaired),
    });
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get("x-bloodworker-idempotency"), "replayed");
    assert.equal((await replay.json()).id, createdA.id);

    // Same principal + same key + DIFFERENT payload -> 409 Conflict
    const conflict = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: STD_KEY_A,
        "Idempotency-Key": "idem-heal-1",
      },
      body: JSON.stringify({ ...repaired, title: "Different task body" }),
    });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json()).code, "IDEMPOTENCY_KEY_CONFLICT");

    // DIFFERENT principal (STD_KEY_B) reusing same Idempotency-Key -> isolated, creates new task (no cross-caller leak!)
    const otherPrincipal = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: STD_KEY_B,
        "Idempotency-Key": "idem-heal-1",
      },
      body: JSON.stringify({ ...repaired, title: "Principal B independent task" }),
    });
    assert.equal(otherPrincipal.status, 201);
    assert.equal(otherPrincipal.headers.get("x-bloodworker-idempotency"), "stored");
    const createdB = await otherPrincipal.json();
    assert.notEqual(createdB.id, createdA.id);
  });

  await test("6. JSON field typo ('priorty'), route typo (/v1/taks), 405, and RFC 8259 control-byte escaping", async () => {
    const keyTypo = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body: JSON.stringify({ title: "Typo key", priorty: 2, owner: "codex", tags: [], max_tokens: 512 }),
    });
    assert.equal(keyTypo.status, 422);
    assert.ok((await keyTypo.json()).issues.some((i) => i.code === "unknown_field_typo" && i.expected === "priority"));

    const routeTypo = await fetch(`${BASE}/v1/taks`);
    assert.equal(routeTypo.status, 404);
    assert.match((await routeTypo.json()).repair_patch, /\/v1\/tasks/);

    const badMethod = await fetch(`${BASE}/health`, { method: "DELETE" });
    assert.equal(badMethod.status, 405);

    // Store control bytes U+0001 and U+001F -> list JSON, NDJSON, and MCP must still parse cleanly
    const ctrlTitle = "Ctrl\u0001Byte\u001fSafe";
    const ctrlCreate = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body: JSON.stringify({ title: ctrlTitle, priority: 3, owner: "codex", tags: ["ctrl"], max_tokens: 512 }),
    });
    assert.equal(ctrlCreate.status, 201);

    const listJson = await (await fetch(`${BASE}/v1/tasks?fields=id,title`)).json();
    assert.ok(listJson.items.some((t) => t.title === ctrlTitle));

    const ndLines = (
      await (await fetch(`${BASE}/v1/tasks?fields=id,title`, { headers: { "X-Agent-Format": "ndjson" } })).text()
    )
      .trim()
      .split("\n");
    assert.ok(ndLines.map((l) => JSON.parse(l)).some((t) => t.title === ctrlTitle));
  });

  await test("7. PATCH path-scoped idempotency conflict (409), enum typo healing, and DELETE", async () => {
    const p1 = await fetch(`${BASE}/v1/tasks/task_1`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: STD_KEY_A,
        "Idempotency-Key": "patch-key-1",
      },
      body: JSON.stringify({ status: "done" }),
    });
    assert.equal(p1.status, 200);
    assert.equal((await p1.json()).status, "done");

    // Reusing same Idempotency-Key on DIFFERENT task_2 must return 409 Conflict, NOT task_1's cached body!
    const p2Conflict = await fetch(`${BASE}/v1/tasks/task_2`, {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: STD_KEY_A,
        "Idempotency-Key": "patch-key-1",
      },
      body: JSON.stringify({ status: "done" }),
    });
    assert.equal(p2Conflict.status, 409);
    assert.equal((await p2Conflict.json()).code, "IDEMPOTENCY_KEY_CONFLICT");

    // Enum typo healing
    const badStatus = await fetch(`${BASE}/v1/tasks/task_2`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body: JSON.stringify({ status: "in_progres" }),
    });
    assert.equal(badStatus.status, 422);
    assert.match((await badStatus.json()).repair_patch, /in_progress/);

    const del = await fetch(`${BASE}/v1/tasks/task_3`, {
      method: "DELETE",
      headers: { Authorization: STD_KEY_A },
    });
    assert.equal(del.status, 200);
    assert.equal((await del.json()).deleted, true);
  });

  await test("8. RequiresApproval enforces Admin Bearer + action-bound HMAC-SHA256 X-Approval-Token", async () => {
    const body = JSON.stringify({
      goal: "Run edge latency benchmark suite",
      tool: "run_benchmark",
      max_steps: 4,
      cost_cap_cents: 50,
    });

    // Standard principal blocked with 403
    const stdDenied = await fetch(`${BASE}/v1/agents/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body,
    });
    assert.equal(stdDenied.status, 403);
    assert.equal((await stdDenied.json()).code, "APPROVAL_TIER_REQUIRED");

    // Admin with arbitrary non-HMAC token MUST be blocked
    const forgedTok = await fetch(`${BASE}/v1/agents/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: ADMIN_KEY,
        "X-Approval-Token": "forged_anything",
      },
      body,
    });
    assert.equal(forgedTok.status, 403);
    assert.equal((await forgedTok.json()).code, "MISSING_APPROVAL_TOKEN");

    // Admin with HMAC signed for a DIFFERENT body MUST be blocked
    const wrongBodySig = signApproval("dev_admin", "POST", "/v1/agents/execute", "{\"different\":true}");
    const mismatchedSig = await fetch(`${BASE}/v1/agents/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: ADMIN_KEY,
        "X-Approval-Token": wrongBodySig,
      },
      body,
    });
    assert.equal(mismatchedSig.status, 403);

    // Admin with valid HMAC bound to exact (principal, POST, /v1/agents/execute, sha256(body)) succeeds!
    const validSig = signApproval("dev_admin", "POST", "/v1/agents/execute", body);
    const adminOk = await fetch(`${BASE}/v1/agents/execute`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: ADMIN_KEY,
        "X-Approval-Token": validSig,
      },
      body,
    });
    assert.equal(adminOk.status, 200);
    assert.equal((await adminOk.json()).approval_verified, true);
  });

  await test("9. Standard MCP JSON-RPC 2.0 (numeric id, params.arguments object) + monotonic outer dry_run", async () => {
    const init = await (
      await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 101, method: "initialize" }),
      })
    ).json();
    assert.strictEqual(init.id, 101);
    assert.equal(init.result.protocolVersion, "2025-03-26");

    // Adversarial: outer ?dry_run=true with inner arguments.dry_run=false MUST NOT mutate!
    const beforeCount = (await (await fetch(`${BASE}/v1/tasks`)).json()).total;
    const monoRes = await (
      await fetch(`${BASE}/mcp?dry_run=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 42,
          method: "tools/call",
          params: {
            name: "bw_create_task",
            dry_run: false,
            arguments: {
              title: "Must NOT persist when outer dry_run is true",
              priority: 1,
              owner: "codex",
              tags: ["monotonic"],
              max_tokens: 512,
              dry_run: false,
            },
          },
        }),
      })
    ).json();
    assert.strictEqual(monoRes.id, 42);
    assert.equal(monoRes.result.status, 200);
    assert.equal(JSON.parse(monoRes.result.content[0].text).dry_run, true);
    assert.equal((await (await fetch(`${BASE}/v1/tasks`)).json()).total, beforeCount);

    // Standard MCP tools/call with params.arguments object (including task_id inside arguments)
    const mcpCreate = await (
      await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 77,
          method: "tools/call",
          params: {
            name: "bw_create_task",
            arguments: {
              title: "Created via standard MCP params.arguments",
              priority: 1,
              owner: "codex",
              tags: ["mcp"],
              max_tokens: 1024,
            },
          },
        }),
      })
    ).json();
    assert.strictEqual(mcpCreate.id, 77);
    assert.equal(mcpCreate.result.status, 201);
    const created = JSON.parse(mcpCreate.result.content[0].text);

    const mcpPatchResp = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 78,
        method: "tools/call",
        params: {
          name: "bw_patch_task",
          arguments: { task_id: created.id, status: "in_progress" },
        },
      }),
    });
    assert.equal(mcpPatchResp.headers.get("cache-control"), "no-store");
    const mcpPatch = await mcpPatchResp.json();
    assert.strictEqual(mcpPatch.id, 78);
    assert.equal(mcpPatch.result.status, 200);
    assert.equal(JSON.parse(mcpPatch.result.content[0].text).status, "in_progress");

    // Standard MCP notification (absent `id`) -> 202 Accepted with empty body & no-store
    const notifResp = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(notifResp.status, 202);
    assert.equal(notifResp.headers.get("cache-control"), "no-store");
    assert.equal(await notifResp.text(), "");

    // Malformed notification (empty method, no id) -> 400 Invalid Request (-32600)
    const badNotifResp = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "" }),
    });
    assert.equal(badNotifResp.status, 400);
    assert.equal((await badNotifResp.json()).error.code, -32600);

    // tools/call notification (absent id) actually executes and returns 202 empty body
    const beforeNotifCount = (await (await fetch(`${BASE}/v1/tasks`)).json()).total;
    const toolNotifResp = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "tools/call",
        params: {
          name: "bw_create_task",
          arguments: {
            title: "Created via MCP notification",
            priority: 3,
            owner: "codex",
            tags: ["notif"],
            max_tokens: 512,
          },
        },
      }),
    });
    assert.equal(toolNotifResp.status, 202);
    assert.equal(await toolNotifResp.text(), "");
    assert.equal((await (await fetch(`${BASE}/v1/tasks`)).json()).total, beforeNotifCount + 1);

    // Prototype-property tool name ("constructor" / "toString") must return clean MCP error, NEVER 500
    const protoResp = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 88,
        method: "tools/call",
        params: { name: "constructor", arguments: {} },
      }),
    });
    assert.equal(protoResp.status, 200);
    assert.equal((await protoResp.json()).error.code, -32602);

    // Missing or non-string jsonrpc version must return 400 Invalid Request (-32600) for both requests and notifications
    const missingVerReq = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: 91, method: "tools/list" }),
    });
    assert.equal(missingVerReq.status, 400);
    assert.equal((await missingVerReq.json()).error.code, -32600);

    const numVerNotif = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: 2, method: "notifications/initialized" }),
    });
    assert.equal(numVerNotif.status, 400);
    assert.equal((await numVerNotif.json()).error.code, -32600);

    // Scalar or array params in MCP request must return 400 Invalid params (-32602)
    const scalarParams = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 92, method: "tools/list", params: 42 }),
    });
    assert.equal(scalarParams.status, 400);
    assert.equal((await scalarParams.json()).error.code, -32602);

    const arrayParams = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 93, method: "tools/list", params: [1, 2] }),
    });
    assert.equal(arrayParams.status, 400);
    assert.equal((await arrayParams.json()).error.code, -32602);

    // Notification with invalid params suppresses JSON-RPC error body (202 empty)
    const notifBadParams = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: 42 }),
    });
    assert.equal(notifBadParams.status, 202);
    assert.equal(await notifBadParams.text(), "");

    // Non-object tools/call params.arguments (e.g., array or null) must return 400 -32602 without executing
    const badArgs = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 94,
        method: "tools/call",
        params: { name: "bw_delete_task", task_id: "task_1", arguments: ["bad"] },
      }),
    });
    assert.equal(badArgs.status, 400);
    assert.equal((await badArgs.json()).error.code, -32602);

    // Invalid JSON-RPC id type (boolean) -> 400 Invalid Request (-32600)
    const badIdResp = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: true, method: "tools/list" }),
    });
    assert.equal(badIdResp.status, 400);
    assert.equal((await badIdResp.json()).error.code, -32600);
  });

  await test("10. Idempotency replay succeeds even at exhausted budget boundary (remaining=0)", async () => {
    const body = JSON.stringify({
      title: "Boundary replay survives exhausted budget",
      priority: 2,
      owner: "codex",
      tags: ["boundary"],
      max_tokens: 512,
    });
    // Exact budget=3 == create_task cost=3 -> after creation, remaining becomes 0
    const first = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: EXACTBUDGET_STD_KEY,
        "Idempotency-Key": "boundary-replay-key",
      },
      body,
    });
    assert.equal(first.status, 201);
    assert.equal(first.headers.get("x-bloodworker-budget-remaining"), "0");
    const created = await first.json();

    // Exact replay at remaining=0 MUST succeed so caller recovers lost response
    const replay = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: EXACTBUDGET_STD_KEY,
        "Idempotency-Key": "boundary-replay-key",
      },
      body,
    });
    assert.equal(replay.status, 201);
    assert.equal(replay.headers.get("x-bloodworker-idempotency"), "replayed");
    assert.equal((await replay.json()).id, created.id);

    // Exact replay via POST /mcp tools/call at remaining=0 MUST also succeed with 0 extra budget spent
    const mcpReplay = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: EXACTBUDGET_STD_KEY,
        "Idempotency-Key": "boundary-replay-key",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 909,
        method: "tools/call",
        params: {
          name: "bw_create_task",
          arguments: JSON.parse(body),
        },
      }),
    });
    assert.equal(mcpReplay.status, 200);
    assert.equal(mcpReplay.headers.get("x-bloodworker-idempotency"), "replayed");
    assert.equal(mcpReplay.headers.get("x-bloodworker-budget-remaining"), "0");
    const mcpReplayJson = await mcpReplay.json();
    assert.strictEqual(mcpReplayJson.id, 909);
    assert.equal(JSON.parse(mcpReplayJson.result.content[0].text).id, created.id);

    // Fresh mutation with a DIFFERENT key at remaining=0 MUST still get 429
    const blocked = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: EXACTBUDGET_STD_KEY,
        "Idempotency-Key": "brand-new-key-over-budget",
      },
      body,
    });
    assert.equal(blocked.status, 429);
    assert.equal((await blocked.json()).code, "AGENT_BUDGET_EXHAUSTED");
  });

  await test("11. Durable Object persistence: tasks and Idempotency-Key replay survive full workerd restart", async () => {
    const durablePayload = JSON.stringify({
      title: "Survives workerd restart",
      priority: 1,
      owner: "james",
      tags: ["durable"],
      max_tokens: 1024,
    });
    const before = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: STD_KEY_A,
        "Idempotency-Key": "durable-restart-key-1",
      },
      body: durablePayload,
    });
    assert.equal(before.status, 201);
    const created = await before.json();

    // Restart wrangler dev cleanly with the same Durable Object persistence directory
    await stopWorker(worker.proc);
    worker = startWorker(persistDir, PORT);
    await waitForReady(`${BASE}/health`);

    // 1. Task still exists after restart and does NOT emit public Cache-Control
    const fetched = await fetch(`${BASE}/v1/tasks/${created.id}`);
    assert.equal(fetched.status, 200);
    assert.equal(fetched.headers.get("cache-control"), "private, no-cache");
    assert.equal((await fetched.json()).title, "Survives workerd restart");

    // 2. Replaying Idempotency-Key after restart returns cached replay (no duplicate!)
    const replayed = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: STD_KEY_A,
        "Idempotency-Key": "durable-restart-key-1",
      },
      body: durablePayload,
    });
    assert.equal(replayed.status, 201);
    assert.equal(replayed.headers.get("x-bloodworker-idempotency"), "replayed");
    assert.equal((await replayed.json()).id, created.id);
  });

  await test("12. Expired Idempotency-Key reuse persists replacement cleanly and replays without duplicate mutation", async () => {
    // Restart worker briefly with a 250ms idempotency TTL to verify expired-key replacement ordering
    await stopWorker(worker.proc);
    worker = startWorker(persistDir, PORT, ["--var", "BLOODWORKER_IDEMPOTENCY_TTL_MS:250"]);
    await waitForReady(`${BASE}/health`);

    const p1 = JSON.stringify({
      title: "First task before TTL expiry",
      priority: 2,
      owner: "codex",
      tags: ["ttl"],
      max_tokens: 512,
    });
    const r1 = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: STD_KEY_A,
        "Idempotency-Key": "expiring-key-1",
      },
      body: p1,
    });
    assert.equal(r1.status, 201);
    const firstTask = await r1.json();

    // Wait past the 250ms TTL so "expiring-key-1" expires
    await new Promise((r) => setTimeout(r, 320));

    // Reuse the expired key with a new payload -> must store replacement WITHOUT deleting it!
    const p2 = JSON.stringify({
      title: "Replacement task after TTL expiry",
      priority: 1,
      owner: "codex",
      tags: ["ttl"],
      max_tokens: 512,
    });
    const r2 = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: STD_KEY_A,
        "Idempotency-Key": "expiring-key-1",
      },
      body: p2,
    });
    assert.equal(r2.status, 201);
    assert.equal(r2.headers.get("x-bloodworker-idempotency"), "stored");
    const replacementTask = await r2.json();
    assert.notEqual(replacementTask.id, firstTask.id);

    // Immediate retry with same key & replacement payload MUST replay replacementTask (no 3rd duplicate!)
    const r3 = await fetch(`${BASE}/v1/tasks`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: STD_KEY_A,
        "Idempotency-Key": "expiring-key-1",
      },
      body: p2,
    });
    assert.equal(r3.status, 201);
    assert.equal(r3.headers.get("x-bloodworker-idempotency"), "replayed");
    assert.equal((await r3.json()).id, replacementTask.id);
  });

  await test("13. Direct Blood WASM zero-alloc route benchmark endpoint succeeds on workerd", async () => {
    const res = await fetch(`${BASE}/_bench/router?n=5000&path=/v1/tasks/task_42&method_code=0`);
    assert.equal(res.status, 200);
    const json = await res.json();
    assert.equal(json.engine, "blood-wasm-0.0.30");
    assert.equal(json.matchedRouteId, 7);
    assert.equal(json.iterations, 5000);
  });

  await test("14. Fast-path malformed JSON (trailing comma / unclosed brace) falls back to strict 422, and concurrent reads + mutations stay consistent", async () => {
    // Trailing comma on dry_run MUST return 422 (never 200 preview!)
    const trailingComma = await fetch(`${BASE}/v1/tasks?dry_run=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body: '{"title":"Valid title","priority":2,"owner":"gemini","tags":[],"max_tokens":512,}',
    });
    assert.equal(trailingComma.status, 422);

    // Unclosed JSON object on dry_run MUST return 422 (never 200 preview!)
    const unclosed = await fetch(`${BASE}/v1/tasks?dry_run=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body: '{"title":"Valid title","priority":2,"owner":"gemini","tags":[],"max_tokens":512',
    });
    assert.equal(unclosed.status, 422);

    // Leading-zero numeric literals (RFC 8259 invalid) on dry_run MUST return 422 (never 200 preview!)
    const leadingZeroPrio = await fetch(`${BASE}/v1/tasks?dry_run=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body: '{"title":"Valid title","priority":01,"owner":"gemini","tags":[],"max_tokens":512}',
    });
    assert.equal(leadingZeroPrio.status, 422);

    const leadingZeroTok = await fetch(`${BASE}/v1/tasks?dry_run=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body: '{"title":"Valid title","priority":2,"owner":"gemini","tags":[],"max_tokens":0512}',
    });
    assert.equal(leadingZeroTok.status, 422);

    // Percent-encoded dry_run parameter name (?%64ry_run=true) MUST stay dry-run and NOT mutate!
    const countBeforeEnc = (await (await fetch(`${BASE}/v1/tasks`, { headers: { Authorization: STD_KEY_A } })).json()).total;
    const encDry = await fetch(`${BASE}/v1/tasks?%64ry_run=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
      body: JSON.stringify({ title: "Encoded dry run check", priority: 2, owner: "gemini", tags: ["enc"], max_tokens: 512 }),
    });
    assert.equal(encDry.status, 200);
    assert.equal((await encDry.json()).dry_run, true);
    assert.equal((await (await fetch(`${BASE}/v1/tasks`, { headers: { Authorization: STD_KEY_A } })).json()).total, countBeforeEnc);

    // Plus-encoded whitespace (?fields=id,+title) and malformed percent escape (?fields=%) must match URLSearchParams safely
    const plusFields = await fetch(`${BASE}/v1/tasks?fields=id,+title`, { headers: { Authorization: STD_KEY_A } });
    assert.equal(plusFields.status, 200);
    assert.deepEqual(Object.keys((await plusFields.json()).items[0]).sort(), ["id", "title"]);

    const badPct = await fetch(`${BASE}/v1/tasks?fields=%`, { headers: { Authorization: STD_KEY_A } });
    assert.equal(badPct.status, 200);

    // Bare duplicate param (?fields&fields=id) matches URLSearchParams first-occurrence empty value (all fields)
    const bareDup = await fetch(`${BASE}/v1/tasks?fields&fields=id`, { headers: { Authorization: STD_KEY_A } });
    assert.equal(bareDup.status, 200);
    assert.ok("title" in (await bareDup.json()).items[0]);

    // Concurrent reads interleaved with live mutations must all succeed cleanly without stale errors
    const beforeTotal = (await (await fetch(`${BASE}/v1/tasks`, { headers: { Authorization: STD_KEY_A } })).json()).total;
    const ops = [
      fetch(`${BASE}/v1/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
        body: JSON.stringify({ title: "Concurrent create A", priority: 2, owner: "codex", tags: ["conc"], max_tokens: 512 }),
      }),
      fetch(`${BASE}/v1/tasks?fields=id,title`, { headers: { Authorization: STD_KEY_A } }),
      fetch(`${BASE}/v1/tasks`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: STD_KEY_A },
        body: JSON.stringify({ title: "Concurrent create B", priority: 1, owner: "gemini", tags: ["conc"], max_tokens: 512 }),
      }),
      fetch(`${BASE}/v1/tasks/task_1`, { headers: { Authorization: STD_KEY_A } }),
    ];
    const results = await Promise.all(ops);
    assert.equal(results[0].status, 201);
    assert.equal(results[1].status, 200);
    assert.equal(results[2].status, 201);
    assert.equal(results[3].status, 200);
    const afterTotal = (await (await fetch(`${BASE}/v1/tasks`, { headers: { Authorization: STD_KEY_A } })).json()).total;
    assert.equal(afterTotal, beforeTotal + 2);
  });

  await test("15. Hosted bloodworker.dev AI website teaches both Blood 0.0.30 and BloodWorker (/, /spec.md, /migration.md, /llms-full.txt, /guide, /install.sh, /skill.md)", async () => {
    const [homeRes, homeMdRes, specRes, specJsonRes, migrationRes, llmsRes, fullRes, guideBloodRes, guideSpecJsonRes, installRes, skillRes, cardRes] =
      await Promise.all([
        fetch(`${BASE}/`),
        fetch(`${BASE}/`, { headers: { Accept: "text/markdown" } }),
        fetch(`${BASE}/spec.md`),
        fetch(`${BASE}/spec.md?format=json`),
        fetch(`${BASE}/migration.md`),
        fetch(`${BASE}/llms.txt`),
        fetch(`${BASE}/llms-full.txt`),
        fetch(`${BASE}/guide/blood`),
        fetch(`${BASE}/guide/spec?format=json`),
        fetch(`${BASE}/install.sh`),
        fetch(`${BASE}/skill.md`),
        fetch(`${BASE}/.well-known/agent.json`),
      ]);

    assert.equal(homeRes.status, 200);
    assert.match(homeRes.headers.get("link") || "", /<\/spec\.md>; rel="describedby"/);
    assert.match(homeRes.headers.get("vary") || "", /Accept/i);
    const homeHtml = await homeRes.text();
    assert.match(homeHtml, /BloodWorker/);
    assert.match(homeHtml, /bloodworker\.dev/);
    assert.match(homeHtml, /curl -fsSL/);
    assert.match(homeHtml, /\/llms-full\.txt/);
    assert.match(homeHtml, /\/spec\.md/);
    assert.match(homeHtml, /Blood 0\.0\.30/);

    assert.equal(homeMdRes.status, 200);
    assert.match(homeMdRes.headers.get("content-type") || "", /text\/markdown/);
    assert.match(await homeMdRes.text(), /Complete AI Agent Reference/);

    assert.equal(specRes.status, 200);
    assert.match(await specRes.text(), /BloodWorker v3\.\d+\.\d+ .* Canonical Specification/);
    assert.equal(specJsonRes.status, 200);
    assert.equal((await specJsonRes.json()).url, "/spec.md");

    assert.equal(migrationRes.status, 200);
    assert.match(await migrationRes.text(), /Migrating to BloodWorker v3\.\d+\.\d+/);

    assert.equal(llmsRes.status, 200);
    const llms = await llmsRes.text();
    assert.match(llms, /\/llms-full\.txt/);
    assert.match(llms, /\/spec\.md/);
    assert.match(llms, /\/migration\.md/);
    assert.match(llms, /\/guide\/blood/);
    assert.match(llms, /\/install\.sh/);

    assert.equal(fullRes.status, 200);
    const fullTxt = await fullRes.text();
    assert.match(fullTxt, /Blood 0\.0\.30/);
    assert.match(fullTxt, /std\.json\.Value\.parse/);
    assert.match(fullTxt, /@bloodworker\.route/);
    assert.match(fullTxt, /bloodworker print/);

    assert.equal(guideBloodRes.status, 200);
    assert.match(await guideBloodRes.text(), /Refinement types/);

    assert.equal(guideSpecJsonRes.status, 200);
    const specJson = await guideSpecJsonRes.json();
    assert.equal(specJson.topic, "spec");
    assert.match(specJson.content, /BwCtx/);

    assert.equal(installRes.status, 200);
    assert.equal(await installRes.text(), fs.readFileSync(path.join(rootDir, "install.sh"), "utf8"));

    assert.equal(skillRes.status, 200);
    assert.equal(await skillRes.text(), fs.readFileSync(path.join(rootDir, "skills/bloodworker/SKILL.md"), "utf8"));

    const card = await cardRes.json();
    assert.equal(card.name, "BloodWorker");
    assert.equal(card.homepage, "https://bloodworker.dev");
    assert.equal(card.version, "3.1.1");
    assert.deepEqual(card.teaches, ["blood-0.0.30", "bloodworker-bloodspec-3.1.1"]);
    assert.equal(card.protocols.llms_full_txt, "/llms-full.txt");
    assert.equal(card.protocols.spec_md, "/spec.md");
    assert.equal(card.protocols.migration_md, "/migration.md");
    assert.equal(card.protocols.markdown_negotiation, true);
    assert.equal(card.protocols.install_sh, "/install.sh");
  });
} catch (err) {
  failed++;
  console.error("E2E harness error:", err.message);
  console.error("Wrangler logs:\n" + worker.logs.join("").slice(-2000));
} finally {
  await stopWorker(worker.proc);
  fs.rmSync(persistDir, { recursive: true, force: true });
}

console.log(`\nWorker E2E Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
