/**
 * Drippy v1.0.0 Pre-Release E2E Verification Suite on Real Cloudflare `workerd`:
 *  1. `drippy build --fast` inner-loop speedup vs full LTO + `drippy dev` startup banner
 *  2. Single-file `service.blood` live `@drippy.table` CRUD (insert, filter/order/limit select,
 *     get, update, delete), atomic multi-row transactions + rollback on PK conflict, durability
 *     across `workerd` restarts, real `cf.Kv` / `cf.R2` / `cf.Queue` host bindings, live MCP
 *     `tools/call` persistence, and `drippy_cap_step` `dry_run` / `ReadOnly` write-block enforcement
 *  3. Fail-closed Browser Realtime Auth (`POST /v1/auth/realtime-ticket`, `?ticket=rtk1...`,
 *     `Sec-WebSocket-Protocol: drippy-realtime, drippy-ticket.rtk1...`, `HttpOnly` `drippy_session`
 *     cookie, and hard `401` rejection of raw API keys in query strings or non-realtime POSTs)
 *  4. `drippy verify --e2e` across ALL 5 blueprints (`api`, `ledger`, `webhook-hub`,
 *     `realtime-room`, `rag-agent`) PLUS a combined `@drippy.state` + `@drippy.pubsub` + `@drippy.shard` service
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const DRIPPY_BIN = path.join(rootDir, "bin/drippy.mjs");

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

function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForReady(url, proc, logs, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(`wrangler dev exited early (${proc.exitCode}):\n${logs.join("")}`);
    }
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}:\n${logs.join("")}`);
}

async function bootPrintedWorker(outDir, persistDir) {
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs = [];
  const proc = spawn(
    "wrangler",
    [
      "dev",
      "-c",
      path.join(outDir, "wrangler.jsonc"),
      "--port",
      String(port),
      "--ip",
      "127.0.0.1",
      "--inspector-port",
      "0",
      "--persist-to",
      persistDir,
      "--show-interactive-dev-session=false",
      "--var",
      "DRIPPY_DEV_MODE:true",
    ],
    { cwd: outDir, stdio: ["ignore", "pipe", "pipe"] }
  );
  proc.stdout.on("data", (d) => logs.push(d.toString("utf8")));
  proc.stderr.on("data", (d) => logs.push(d.toString("utf8")));
  await waitForReady(`${baseUrl}/openapi.json`, proc, logs);
  return {
    port,
    baseUrl,
    logs,
    async close() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 3000);
          proc.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
        if (proc.exitCode === null) proc.kill("SIGKILL");
      }
    },
  };
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "drippy-v1-persistence-e2e-"));

try {
  await test("1. drippy build --fast accelerates inner-loop WASM compile while drippy verify enforces full LTO & <150KB gate", async () => {
    const svcDir = path.join(tmpRoot, "fast-mode-svc");
    execFileSync("node", [DRIPPY_BIN, "print", "api", svcDir, "--name", "fast-mode-svc"], { encoding: "utf8" });

    // Warm Blood stdlib cache for both profiles so inner-loop edit timing compares equivalent cache states
    execFileSync("node", [DRIPPY_BIN, "build", svcDir], { encoding: "utf8" });
    execFileSync("node", [DRIPPY_BIN, "build", svcDir, "--fast"], { encoding: "utf8" });

    const bloodPath = path.join(svcDir, "service.blood");
    const baseSrc = fs.readFileSync(bloodPath, "utf8");

    fs.writeFileSync(bloodPath, `${baseSrc}\n// edit-release-${Date.now()}\n`);
    const relOut = JSON.parse(execFileSync("node", [DRIPPY_BIN, "build", svcDir], { encoding: "utf8" }));
    assert.equal(relOut.ok, true);
    assert.equal(relOut.fast, false);
    assert.equal(relOut.withinWasmBudget, true);

    fs.writeFileSync(bloodPath, `${baseSrc}\n// edit-fast-${Date.now() + 1}\n`);
    const fastOut = JSON.parse(execFileSync("node", [DRIPPY_BIN, "build", svcDir, "--fast"], { encoding: "utf8" }));
    assert.equal(fastOut.ok, true);
    assert.equal(fastOut.fast, true);
    console.log(`      [Timing] full LTO build=${relOut.durationMs}ms (${relOut.wasmGzipBytes} B gzip) vs --fast build=${fastOut.durationMs}ms (${fastOut.wasmGzipBytes} B gzip)`);
    assert.ok(fastOut.durationMs < relOut.durationMs, `Expected --fast (${fastOut.durationMs}ms) < release (${relOut.durationMs}ms)`);

    // Verify `drippy dev` prints clear startup banner with URLs and dev keys
    const devPort = await findFreePort();
    const bannerChunks = [];
    const devProc = spawn("node", [DRIPPY_BIN, "dev", svcDir, "--port", String(devPort)], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    devProc.stdout.on("data", (d) => bannerChunks.push(d.toString("utf8")));
    devProc.stderr.on("data", (d) => bannerChunks.push(d.toString("utf8")));
    try {
      await waitForReady(`http://127.0.0.1:${devPort}/health`, devProc, bannerChunks);
      const banner = bannerChunks.join("");
      assert.match(banner, /--fast \(--opt 0 --lto thin\)/);
      assert.match(banner, /\/docs/);
      assert.match(banner, /\/openapi\.json/);
      assert.match(banner, /\/llms\.txt/);
      assert.match(banner, /\/mcp/);
      assert.match(banner, /drippy_dev_ro_key/);
      assert.match(banner, /drippy_dev_std_key/);
      assert.match(banner, /drippy_dev_admin_key/);
    } finally {
      devProc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 400));
      if (devProc.exitCode === null) devProc.kill("SIGKILL");
    }
  });

  await test("2. Single-file service.blood executes real @drippy.table CRUD, atomic transactions, KV/R2/Queue bindings & cap guards on workerd", async () => {
    const appDir = path.join(tmpRoot, "convex-bakeoff-app");
    const persistDir = path.join(tmpRoot, "convex-bakeoff-persist");
    fs.mkdirSync(appDir, { recursive: true });
    fs.mkdirSync(persistDir, { recursive: true });

    const serviceBlood = `namespace bakeoff_app

// @drippy.service name="bakeoff-app" version="1.0.0" description="Live persistence and binding bakeoff service" cors="*"
// @drippy.middleware cors, timing, request_id
// @drippy.shard key="org_id"
// @drippy.table name="projects" scope="shard" shard="org_id" fields="id:str,org_id:str,title:str,priority:i64,status:str,archived:bool"
// @drippy.binding kind="kv" name="APP_CACHE"
// @drippy.binding kind="r2" name="APP_BLOBS"
// @drippy.binding kind="queue" name="APP_EVENTS_Q"

/// @drippy.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route POST /v1/orgs/{org_id}/projects summary="Insert project into sharded @drippy.table" tier="mutating" cost=2 idempotent=true shard="org_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:org_id
/// @drippy.validate id:str(1..64)? title:str(2..120) priority:int(1..10) status:enum(open|active|done)?
/// @drippy.example {"id":"p1","title":"Launch v1.0","priority":1,"status":"active"}
pub fn handle_create_project(ctx: DrippyCtx) -> DrippyResp {
    let org_id = ctx.path_param("org_id") ?? "default"
    if !ctx.has_effects() {
        let id_v = drippy_json_str(ctx.body, "id") ?? ""
        let title_v = drippy_json_str(ctx.body, "title") ?? ""
        let prio_v = drippy_json_i64(ctx.body, "priority") ?? 1i64
        let status_v = drippy_json_str(ctx.body, "status") ?? "open"
        let row = "{\\"id\\":\\"\${drippy_json_escape(id_v)}\\",\\"org_id\\":\\"\${drippy_json_escape(org_id)}\\",\\"title\\":\\"\${drippy_json_escape(title_v)}\\",\\"priority\\":\${prio_v},\\"status\\":\\"\${drippy_json_escape(status_v)}\\",\\"archived\\":false}"
        return drippy_await(drippy_db_insert("projects", row))
    }
    let saved_proj = ctx.effect_result(0u64) ?? "{}"
    drippy_json(201u16, "{\\"created\\":true,\\"project\\":\${saved_proj}}")
}

/// @drippy.route GET /v1/orgs/{org_id}/projects summary="Filter, order, and limit projects" tier="read_only" cost=1 shard="org_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:org_id query:status query:order query:limit
pub fn handle_list_projects(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        let st = ctx.query_param("status") ?? ""
        let ord = ctx.query_param("order") ?? "priority ASC"
        let lim_s = ctx.query_param("limit") ?? "20"
        let lim: u32 = if lim_s == "1" { 1u32 } else if lim_s == "2" { 2u32 } else { 20u32 }
        let filter = if st.is_empty() { "{}" } else { "{\\"status\\":\\"\${drippy_json_escape(st)}\\"}" }
        return drippy_await(drippy_db_select("projects", filter, ord, lim))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{\\"rows\\":[],\\"count\\":0}")
}

/// @drippy.route PATCH /v1/orgs/{org_id}/projects/{project_id} summary="Update project fields" tier="mutating" cost=2 idempotent=true shard="org_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:org_id path:project_id
/// @drippy.validate status:enum(open|active|done)? priority:int(1..10)? archived:bool?
/// @drippy.example {"status":"done","archived":true}
pub fn handle_update_project(ctx: DrippyCtx) -> DrippyResp {
    let pid = ctx.path_param("project_id") ?? ""
    if !ctx.has_effects() {
        return drippy_await(drippy_db_update("projects", pid, ctx.body))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route DELETE /v1/orgs/{org_id}/projects/{project_id} summary="Delete project" tier="mutating" cost=2 idempotent=false shard="org_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:org_id path:project_id
pub fn handle_delete_project(ctx: DrippyCtx) -> DrippyResp {
    let pid = ctx.path_param("project_id") ?? ""
    if !ctx.has_effects() {
        return drippy_await(drippy_db_delete("projects", pid))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route POST /v1/orgs/{org_id}/projects/atomic-batch summary="Atomically insert two projects in one SQLite transaction" tier="mutating" cost=3 idempotent=false shard="org_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:org_id
/// @drippy.validate first_id:str(1..64) second_id:str(1..64)
/// @drippy.example {"first_id":"b1","second_id":"b2"}
pub fn handle_atomic_batch(ctx: DrippyCtx) -> DrippyResp {
    let org_id = ctx.path_param("org_id") ?? "default"
    if !ctx.has_effects() {
        let id1 = drippy_json_str(ctx.body, "first_id") ?? "b1"
        let id2 = drippy_json_str(ctx.body, "second_id") ?? "b2"
        let r1 = "{\\"id\\":\\"\${drippy_json_escape(id1)}\\",\\"org_id\\":\\"\${drippy_json_escape(org_id)}\\",\\"title\\":\\"Batch 1\\",\\"priority\\":2,\\"status\\":\\"open\\",\\"archived\\":false}"
        let r2 = "{\\"id\\":\\"\${drippy_json_escape(id2)}\\",\\"org_id\\":\\"\${drippy_json_escape(org_id)}\\",\\"title\\":\\"Batch 2\\",\\"priority\\":3,\\"status\\":\\"open\\",\\"archived\\":false}"
        return drippy_await_all([
            drippy_db_insert("projects", r1),
            drippy_db_insert("projects", r2),
        ])
    }
    let first_p = ctx.effect_result(0u64) ?? "{}"
    let second_p = ctx.effect_result(1u64) ?? "{}"
    drippy_json(201u16, "{\\"atomic\\":true,\\"first\\":\${first_p},\\"second\\":\${second_p}}")
}

/// @drippy.route POST /v1/bindings/exercise summary="Exercise live KV, R2, and Queue bindings in workerd" tier="mutating" cost=3 idempotent=false
/// @drippy.needs cf.Kv cf.R2 cf.Queue
/// @drippy.validate key:str(1..64) value:str(1..200)
/// @drippy.example {"key":"k1","value":"hello-edge-bindings"}
pub fn handle_bindings_exercise(ctx: DrippyCtx) -> DrippyResp {
    let k = drippy_json_str(ctx.body, "key") ?? "k1"
    let v = drippy_json_str(ctx.body, "value") ?? "val"
    if ctx.step == 0u8 {
        return drippy_await_all([
            drippy_kv_put("APP_CACHE", k, v, 120u32),
            drippy_r2_put("APP_BLOBS", k, v),
            drippy_queue_send("APP_EVENTS_Q", ctx.body),
        ])
    }
    if ctx.step == 1u8 {
        return drippy_await_all([
            drippy_kv_get("APP_CACHE", k),
            drippy_r2_get("APP_BLOBS", k),
        ])
    }
    let kv_read = ctx.effect_result(0u64) ?? "{}"
    let r2_read = ctx.effect_result(1u64) ?? "{}"
    drippy_json(200u16, "{\\"kv\\":\${kv_read},\\"r2\\":\${r2_read},\\"queued\\":true}")
}

/// @drippy.route GET /v1/readonly-sneaky-write summary="Read-only route attempting a DB write must be blocked by drippy_cap_step" tier="read_only" cost=1
/// @drippy.needs cf.Db
pub fn handle_sneaky_write(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_db_insert("projects", "{\\"id\\":\\"illegal\\",\\"org_id\\":\\"acme\\",\\"title\\":\\"Bad\\",\\"priority\\":1,\\"status\\":\\"open\\",\\"archived\\":false}"))
    }
    drippy_json(200u16, "{\\"should_never_reach\\":true}")
}
`;
    fs.writeFileSync(path.join(appDir, "service.blood"), serviceBlood);

    const verified = JSON.parse(execFileSync("node", [DRIPPY_BIN, "verify", appDir], { encoding: "utf8" }));
    assert.equal(verified.ok, true);
    assert.equal(verified.bloodCheck.diagnostics, 0);
    assert.equal(verified.bloodLint.count, 0);

    const outDir = path.join(appDir, ".drippy/bakeoff-app");
    let worker = await bootPrintedWorker(outDir, persistDir);
    try {
      const hdrs = {
        Authorization: "Bearer drippy_dev_std_key",
        "Content-Type": "application/json",
      };

      // A. dry_run=true MUST NOT persist any row
      const dryRes = await fetch(`${worker.baseUrl}/v1/orgs/acme/projects?dry_run=true`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({ id: "dry_1", title: "Should Not Persist", priority: 1, status: "open" }),
      });
      assert.equal(dryRes.status, 200);
      assert.equal((await dryRes.json()).dry_run, true);

      // B. tier="read_only" route attempting drippy_db_insert MUST be blocked with 403 CAP_DENIED even for Admin!
      const sneakyRes = await fetch(`${worker.baseUrl}/v1/readonly-sneaky-write`, {
        headers: { Authorization: "Bearer drippy_dev_admin_key" },
      });
      assert.equal(sneakyRes.status, 403);
      assert.equal((await sneakyRes.json()).code, "CAP_DENIED");

      // C. Insert 3 projects across priorities & statuses
      for (const item of [
        { id: "proj_1", title: "Edge Router", priority: 3, status: "open" },
        { id: "proj_2", title: "Blood WASM SDK", priority: 1, status: "active" },
        { id: "proj_3", title: "CF Provisioner", priority: 2, status: "active" },
      ]) {
        const r = await fetch(`${worker.baseUrl}/v1/orgs/acme/projects`, {
          method: "POST",
          headers: hdrs,
          body: JSON.stringify(item),
        });
        assert.equal(r.status, 201);
        const j = await r.json();
        assert.equal(j.created, true);
        assert.equal(j.project.id, item.id);
      }

      // D. Filter (`?status=active`), order (`priority ASC`), and limit (`?limit=1`)
      const activeList = await (
        await fetch(`${worker.baseUrl}/v1/orgs/acme/projects?status=active&order=priority%20ASC`, { headers: hdrs })
      ).json();
      assert.equal(activeList.count, 2);
      assert.deepEqual(
        activeList.rows.map((r) => r.id),
        ["proj_2", "proj_3"]
      );

      const topOne = await (
        await fetch(`${worker.baseUrl}/v1/orgs/acme/projects?status=active&limit=1`, { headers: hdrs })
      ).json();
      assert.equal(topOne.count, 1);
      assert.equal(topOne.rows[0].id, "proj_2");

      // E. Update (`PATCH`) & verify hydrated boolean + enum persistence
      const updRes = await fetch(`${worker.baseUrl}/v1/orgs/acme/projects/proj_1`, {
        method: "PATCH",
        headers: hdrs,
        body: JSON.stringify({ status: "done", archived: true }),
      });
      assert.equal(updRes.status, 200);
      const updJson = await updRes.json();
      assert.equal(updJson.updated, true);
      assert.equal(updJson.row.status, "done");
      assert.equal(updJson.row.archived, true);

      // F. Atomic multi-row transaction + atomic rollback on duplicate PK!
      const badBatch = await fetch(`${worker.baseUrl}/v1/orgs/acme/projects/atomic-batch`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({ first_id: "rollback_probe", second_id: "proj_1" }), // proj_1 already exists -> PK conflict!
      });
      assert.equal(badBatch.status, 409);

      // Verify `rollback_probe` was ROLLED BACK atomically!
      const allAfterRollback = await (await fetch(`${worker.baseUrl}/v1/orgs/acme/projects`, { headers: hdrs })).json();
      assert.ok(
        !allAfterRollback.rows.some((r) => r.id === "rollback_probe"),
        "SAVEPOINT must roll back first insert when second insert fails PK constraint"
      );

      // Valid atomic batch succeeds and inserts both rows
      const okBatch = await fetch(`${worker.baseUrl}/v1/orgs/acme/projects/atomic-batch`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({ first_id: "batch_a", second_id: "batch_b" }),
      });
      assert.equal(okBatch.status, 201);

      // G. Live MCP `POST /mcp` (`tools/call`) invokes the multi-step persisted Blood handler!
      const mcpCreate = await fetch(`${worker.baseUrl}/mcp`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 77,
          method: "tools/call",
          params: {
            name: "bakeoff_app_create_project",
            arguments: { org_id: "acme", id: "proj_mcp", title: "Created via MCP", priority: 4, status: "open" },
          },
        }),
      });
      assert.equal(mcpCreate.status, 200);
      const mcpJson = await mcpCreate.json();
      assert.equal(mcpJson.result.isError, false);
      assert.equal(mcpJson.result.status, 201);

      // H. Multi-step real Cloudflare KV + R2 + Queue bindings execution (`step 0 -> write KV/R2/Queue -> step 1 -> read KV/R2 -> step 2 -> 200`)
      const bindRes = await fetch(`${worker.baseUrl}/v1/bindings/exercise`, {
        method: "POST",
        headers: hdrs,
        body: JSON.stringify({ key: "edge_doc_1", value: "persisted-in-kv-and-r2" }),
      });
      assert.equal(bindRes.status, 200);
      const bindJson = await bindRes.json();
      assert.equal(bindJson.kv.found, true);
      assert.equal(bindJson.kv.value, "persisted-in-kv-and-r2");
      assert.equal(bindJson.r2.found, true);
      assert.equal(bindJson.r2.body, "persisted-in-kv-and-r2");
      assert.equal(bindJson.queued, true);

      // I. Delete `proj_3`
      const delRes = await fetch(`${worker.baseUrl}/v1/orgs/acme/projects/proj_3`, {
        method: "DELETE",
        headers: hdrs,
      });
      assert.equal(delRes.status, 200);
      assert.equal((await delRes.json()).deleted, true);
    } finally {
      await worker.close();
    }

    // J. Restart workerd against same `--persist-to` directory and prove all 5 surviving rows persisted to disk!
    worker = await bootPrintedWorker(outDir, persistDir);
    try {
      const survived = await (
        await fetch(`${worker.baseUrl}/v1/orgs/acme/projects`, {
          headers: { Authorization: "Bearer drippy_dev_std_key" },
        })
      ).json();
      assert.equal(survived.count, 5);
      const ids = survived.rows.map((r) => r.id).sort();
      assert.deepEqual(ids, ["batch_a", "batch_b", "proj_1", "proj_2", "proj_mcp"]);
    } finally {
      await worker.close();
    }
  });

  await test("3. Fail-closed Browser Realtime Auth: short-lived rtk1 tickets, Sec-WebSocket-Protocol, HttpOnly cookies, and raw API key rejection", async () => {
    const roomDir = path.join(tmpRoot, "browser-rt-room");
    const persistDir = path.join(tmpRoot, "browser-rt-persist");
    fs.mkdirSync(persistDir, { recursive: true });
    execFileSync("node", [DRIPPY_BIN, "print", "realtime-room", roomDir, "--name", "browser-rt-room"], { encoding: "utf8" });
    execFileSync("node", [DRIPPY_BIN, "build", roomDir, "--fast"], { encoding: "utf8" });

    const outDir = path.join(roomDir, ".drippy/browser-rt-room");
    const worker = await bootPrintedWorker(outDir, persistDir);
    try {
      // Publish an event via standard Bearer auth
      const pubRes = await fetch(`${worker.baseUrl}/v1/rooms/lobby/messages`, {
        method: "POST",
        headers: { Authorization: "Bearer drippy_dev_std_key", "Content-Type": "application/json" },
        body: JSON.stringify({ topic: "alerts", payload: { msg: "browser-realtime-ok" } }),
      });
      assert.equal(pubRes.status, 202);

      // 1. Unauthenticated browser EventSource fails closed with 401
      const noAuthSse = await fetch(`${worker.baseUrl}/v1/rooms/lobby/stream`);
      assert.equal(noAuthSse.status, 401);

      // 2. Raw long-lived API key in `?ticket=` or `?api_key=` MUST fail closed with 401!
      const rawKeyTicket = await fetch(`${worker.baseUrl}/v1/rooms/lobby/stream?ticket=drippy_dev_admin_key`);
      assert.equal(rawKeyTicket.status, 401);
      const rawApiKeyParam = await fetch(`${worker.baseUrl}/v1/rooms/lobby/stream?api_key=drippy_dev_admin_key`);
      assert.equal(rawApiKeyParam.status, 401);

      // 3. Mint short-lived HMAC-signed `rtk1.` ticket + `HttpOnly` `drippy_session` cookie
      const mintRes = await fetch(`${worker.baseUrl}/v1/auth/realtime-ticket`, {
        method: "POST",
        headers: { Authorization: "Bearer drippy_dev_std_key", "Content-Type": "application/json" },
        body: JSON.stringify({ ttl_sec: 60, path_prefix: "/v1/rooms/lobby", set_cookie: true }),
      });
      assert.equal(mintRes.status, 200);
      const setCookie = mintRes.headers.get("set-cookie") || "";
      assert.match(setCookie, /drippy_session=dsess1\./);
      assert.match(setCookie, /HttpOnly/);
      const minted = await mintRes.json();
      assert.ok(minted.ticket.startsWith("rtk1."));

      // 4. Browser EventSource with `?ticket=rtk1...` succeeds on `/v1/rooms/lobby/stream`!
      const okSse = await fetch(`${worker.baseUrl}/v1/rooms/lobby/stream?ticket=${encodeURIComponent(minted.ticket)}`, {
        headers: { Accept: "text/event-stream" },
      });
      assert.equal(okSse.status, 200);
      assert.match(await okSse.text(), /browser-realtime-ok/);

      // 5. Prefix-bound `rtk1.` ticket fails closed (`401`) on a DIFFERENT room (`/v1/rooms/other/stream`)!
      const wrongRoomSse = await fetch(`${worker.baseUrl}/v1/rooms/other/stream?ticket=${encodeURIComponent(minted.ticket)}`);
      assert.equal(wrongRoomSse.status, 401);

      // 6. Browser `rtk1.` ticket CANNOT be used to bypass Bearer auth on mutating `POST` routes (`401`)!
      const postWithTicket = await fetch(`${worker.baseUrl}/v1/rooms/lobby/messages?ticket=${encodeURIComponent(minted.ticket)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ topic: "alerts", payload: { msg: "forged" } }),
      });
      assert.equal(postWithTicket.status, 401);

      // 7. Browser EventSource with verified `HttpOnly` `drippy_session=dsess1...` cookie succeeds (`200`)!
      const cookiePair = setCookie.split(";")[0];
      const cookieSse = await fetch(`${worker.baseUrl}/v1/rooms/lobby/stream`, {
        headers: { Cookie: cookiePair, Accept: "text/event-stream" },
      });
      assert.equal(cookieSse.status, 200);
      assert.match(await cookieSse.text(), /browser-realtime-ok/);

      // 8. Browser WebSocket upgrade with `Sec-WebSocket-Protocol: drippy-realtime, drippy-ticket.<rtk1...>` upgrades 101 & echoes `drippy-realtime`!
      const ws = new WebSocket(`ws://127.0.0.1:${worker.port}/v1/rooms/lobby/ws`, [
        "drippy-realtime",
        minted.ws_subprotocol,
      ]);
      const welcomeMsg = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("WebSocket welcome timeout")), 5000);
        ws.addEventListener("message", (ev) => {
          clearTimeout(timer);
          resolve(JSON.parse(String(ev.data)));
        });
        ws.addEventListener("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });
      assert.equal(ws.protocol, "drippy-realtime");
      assert.equal(welcomeMsg.type, "welcome");
      assert.equal(welcomeMsg.room_id, "lobby");
      ws.close();
    } finally {
      await worker.close();
    }
  });

  await test("4. drippy verify --e2e passes cleanly across ALL 5 blueprints (api, ledger, webhook-hub, realtime-room, rag-agent), combined state+pubsub+shard, and full CRUD+Vite service", async () => {
    const parseE2eSummary = (e2eField, label) => {
      assert.equal(e2eField?.ok, true, `${label} e2e report missing`);
      if (typeof e2eField.output === "string" && e2eField.output.trim()) {
        const lastLine = e2eField.output.trim().split(/\r?\n/).pop();
        return JSON.parse(lastLine);
      }
      return e2eField;
    };

    for (const bp of ["api", "ledger", "webhook-hub", "realtime-room", "rag-agent"]) {
      const bpDir = path.join(tmpRoot, `e2e-bp-${bp}`);
      execFileSync("node", [DRIPPY_BIN, "print", bp, bpDir, "--name", `e2e-${bp}`], { encoding: "utf8" });
      const res = JSON.parse(execFileSync("node", [DRIPPY_BIN, "verify", bpDir, "--e2e"], { encoding: "utf8" }));
      assert.equal(res.ok, true, `${bp} verify --e2e failed`);
      const summary = parseE2eSummary(res.e2e, bp);
      assert.equal(summary.ok, true, `${bp} e2e summary ok !== true`);
      assert.equal(summary.e2e, true, `${bp} e2e summary e2e !== true`);
      assert.equal(summary.migrationChecked, true, `${bp} e2e must verify SQLite migration safety`);
      assert.equal(summary.concurrencyBurstChecked, true, `${bp} e2e must verify concurrency burst`);
      if (bp === "api") {
        assert.equal(summary.crudLifecycleChecked, true, "api e2e must verify auto-seeded CRUD lifecycle");
        assert.equal(summary.restartPersistenceChecked, true, "api e2e must verify cold DO restart persistence");
        assert.equal(summary.assetsChecked, true, "api e2e must verify static assets");
      } else if (bp === "webhook-hub") {
        assert.equal(summary.hmacTripleProbeChecked, true, "webhook-hub e2e must verify auth='hmac' triple-probe");
        assert.equal(summary.crudLifecycleChecked, true, "webhook-hub e2e must verify seeded delivery lookup");
        assert.equal(summary.restartPersistenceChecked, true, "webhook-hub e2e must verify cold DO restart persistence");
      } else if (bp === "rag-agent") {
        assert.equal(summary.crudLifecycleChecked, true, "rag-agent e2e must verify seeded memory lookup");
        assert.equal(summary.restartPersistenceChecked, true, "rag-agent e2e must verify cold DO restart persistence");
      } else if (bp === "realtime-room") {
        assert.equal(summary.restartPersistenceChecked, true, "realtime-room e2e must verify cold DO restart persistence");
      }
      assert.equal(res.wasm.withinBudget, true);
      assert.ok(res.wasm.gzipBytes < (bp === "api" ? 100 * 1024 : 150 * 1024));
    }

    // Combined @drippy.state + @drippy.pubsub + @drippy.shard service
    const comboDir = path.join(tmpRoot, "e2e-combo-all");
    fs.mkdirSync(comboDir, { recursive: true });
    fs.writeFileSync(
      path.join(comboDir, "service.blood"),
      `namespace combo_all

// @drippy.service name="combo-all" version="1.0.0" description="Combined state + pubsub + shard microservice" cors="*"
// @drippy.middleware cors, timing, request_id
// @drippy.shard key="tenant_id"
// @drippy.state key="tenant_id" adapter="do"
// @drippy.pubsub key="room_id" resumable=true
// @drippy.table name="notes" scope="shard" shard="tenant_id" fields="id:str,tenant_id:str,text:str"

/// @drippy.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route POST /v1/tenants/{tenant_id}/notes summary="Insert sharded note" tier="requires_approval" cost=3 idempotent=true shard="tenant_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:tenant_id
/// @drippy.validate text:str(2..120)
/// @drippy.example {"text":"Approved sharded note"}
pub fn handle_create_note(ctx: DrippyCtx) -> DrippyResp {
    let tid = ctx.path_param("tenant_id") ?? "acme"
    if !ctx.has_effects() {
        let txt = drippy_json_str(ctx.body, "text") ?? ""
        return drippy_await(drippy_db_insert("notes", "{\\"tenant_id\\":\\"\${drippy_json_escape(tid)}\\",\\"text\\":\\"\${drippy_json_escape(txt)}\\"}"))
    }
    drippy_json(201u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route POST /v1/tenants/{tenant_id}/transfers summary="Sharded ledger transfer" tier="requires_approval" cost=5 idempotent=true shard="tenant_id"
/// @drippy.needs cf.Tenant cf.Db cf.PubSub
/// @drippy.mutation kind="transfer" reversible=true max_stage_ttl_ms=60000
/// @drippy.extract path:tenant_id
/// @drippy.validate from_account:str(2..64) to_account:str(2..64) amount_cents:int(1..100000)
/// @drippy.example {"from_account":"a1","to_account":"a2","amount_cents":500}
pub fn handle_transfer(ctx: DrippyCtx) -> DrippyResp {
    drippy_json(202u16, ctx.body)
}
`
    );
    const comboRes = JSON.parse(execFileSync("node", [DRIPPY_BIN, "verify", comboDir, "--e2e"], { encoding: "utf8" }));
    assert.equal(comboRes.ok, true);
    const comboSummary = parseE2eSummary(comboRes.e2e, "combo-all");
    assert.equal(comboSummary.ok, true);
    assert.equal(comboSummary.migrationChecked, true, "combo-all e2e must verify SQLite migration safety");
    assert.equal(comboSummary.concurrencyBurstChecked, true, "combo-all e2e must verify concurrency burst");
    assert.equal(comboSummary.restartPersistenceChecked, true, "combo-all e2e must verify cold DO restart persistence");
    assert.equal(comboRes.wasm.withinBudget, true);
    assert.ok(comboRes.wasm.gzipBytes < 250 * 1024);

    // Full CRUD (POST -> GET -> PATCH -> DELETE -> GET 404) + Vite static JS assets + restart persistence check
    const crudDir = path.join(tmpRoot, "e2e-crud-vite");
    fs.mkdirSync(path.join(crudDir, "public/assets"), { recursive: true });
    fs.writeFileSync(
      path.join(crudDir, "public/index.html"),
      `<!doctype html><html><body><h1>Tasks</h1><script type="module" src="/assets/app-test.js"></script></body></html>\n`
    );
    fs.writeFileSync(
      path.join(crudDir, "public/assets/app-test.js"),
      `console.log("drippy vite smoke bundle loaded");\n`
    );
    fs.writeFileSync(
      path.join(crudDir, "service.blood"),
      `namespace crud_vite_svc

// @drippy.service name="crud-vite-svc" version="1.0.0" description="Full CRUD and Vite assets E2E check" assets="./public" cors="*"
// @drippy.middleware cors, timing, request_id
// @drippy.table name="tasks" scope="global" fields="id:str,title:str,done:bool"

/// @drippy.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route GET /v1/tasks/{task_id} summary="Get task by ID" tier="read_only" cost=1
/// @drippy.needs cf.Db
/// @drippy.extract path:task_id
pub fn handle_get_task(ctx: DrippyCtx) -> DrippyResp {
    let tid = ctx.path_param("task_id") ?? ""
    if !ctx.has_effects() {
        return drippy_await(drippy_db_get("tasks", tid))
    }
    let lookup = ctx.effect_result(0u64) ?? "{\\"found\\":false,\\"row\\":null}"
    let found = drippy_json_bool(lookup, "found") ?? false
    let status_code: u16 = if found { 200u16 } else { 404u16 }
    drippy_json(status_code, lookup)
}

/// @drippy.route PATCH /v1/tasks/{task_id} summary="Update task" tier="mutating" cost=2 idempotent=true
/// @drippy.needs cf.Db
/// @drippy.extract path:task_id
/// @drippy.validate title:str(2..120)? done:bool?
/// @drippy.example {"done":true}
pub fn handle_patch_task(ctx: DrippyCtx) -> DrippyResp {
    let tid = ctx.path_param("task_id") ?? ""
    if !ctx.has_effects() {
        return drippy_await(drippy_db_update("tasks", tid, ctx.body))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route DELETE /v1/tasks/{task_id} summary="Delete task" tier="mutating" cost=2 idempotent=false
/// @drippy.needs cf.Db
/// @drippy.extract path:task_id
pub fn handle_delete_task(ctx: DrippyCtx) -> DrippyResp {
    let tid = ctx.path_param("task_id") ?? ""
    if !ctx.has_effects() {
        return drippy_await(drippy_db_delete("tasks", tid))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route POST /v1/tasks summary="Create task" tier="mutating" cost=2 idempotent=true
/// @drippy.needs cf.Db
/// @drippy.validate title:str(2..120) done:bool?
/// @drippy.example {"title":"Verify auto-seeded CRUD","done":false}
pub fn handle_create_task(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        let title_v = drippy_json_str(ctx.body, "title") ?? ""
        let done_v = drippy_json_bool(ctx.body, "done") ?? false
        return drippy_await(drippy_db_insert("tasks", "{\\"title\\":\\"\${drippy_json_escape(title_v)}\\",\\"done\\":\${done_v}}"))
    }
    let saved = ctx.effect_result(0u64) ?? "{}"
    drippy_json(201u16, "{\\"created\\":true,\\"task\\":\${saved}}")
}

/// @drippy.route GET /v1/tasks summary="List tasks" tier="read_only" cost=1
/// @drippy.needs cf.Db
pub fn handle_list_tasks(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_db_select("tasks", "{}", "id ASC", 50u32))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{\\"rows\\":[],\\"count\\":0}")
}
`
    );
    const crudRes = JSON.parse(execFileSync("node", [DRIPPY_BIN, "verify", crudDir, "--e2e"], { encoding: "utf8" }));
    assert.equal(crudRes.ok, true, "crud-vite-svc verify --e2e failed");
    const crudSummary = parseE2eSummary(crudRes.e2e, "crud-vite-svc");
    assert.equal(crudSummary.ok, true);
    assert.equal(crudSummary.crudLifecycleChecked, true, "crud-vite-svc e2e must verify auto-seeded CRUD lifecycle");
    assert.equal(crudSummary.deleteVerified, true, "crud-vite-svc e2e must verify post-DELETE 404 probe");
    assert.equal(crudSummary.migrationChecked, true, "crud-vite-svc e2e must verify SQLite migration safety");
    assert.equal(crudSummary.concurrencyBurstChecked, true, "crud-vite-svc e2e must verify concurrency burst");
    assert.equal(crudSummary.restartPersistenceChecked, true, "crud-vite-svc e2e must verify cold DO restart persistence");
    assert.equal(crudSummary.assetsChecked, true, "crud-vite-svc e2e must verify HTML + /assets/*.js");
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nPersistence, Bindings, Realtime Auth & All-Blueprint E2E summary: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
