import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseBloodSpec } from "../cli/parser.mjs";
import { allocateFreePorts, bootSingleWorker } from "./helpers/miniflare-harness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const BLOODWORKER_BIN = path.join(rootDir, "bin/bloodworker.mjs");

const [fabPort0, fabPort1, fabPort2, fabPort3] = await allocateFreePorts(4);
const REF_PORT = Number(process.env.BLOODWORKER_FABRIC_TEST_PORT || fabPort0);
const PRINTED_PORT = process.env.BLOODWORKER_FABRIC_TEST_PORT ? REF_PORT + 1 : fabPort1;
const STANDALONE_PORT = process.env.BLOODWORKER_FABRIC_TEST_PORT ? REF_PORT + 2 : fabPort2;
const LEDGER_PORT = process.env.BLOODWORKER_FABRIC_TEST_PORT ? REF_PORT + 3 : fabPort3;

const REF_BASE = `http://127.0.0.1:${REF_PORT}`;
const PRINTED_BASE = `http://127.0.0.1:${PRINTED_PORT}`;
const STANDALONE_BASE = `http://127.0.0.1:${STANDALONE_PORT}`;
const LEDGER_BASE = `http://127.0.0.1:${LEDGER_PORT}`;

const DEV_APPROVAL_SECRET = "bw_local_dev_hmac_secret_do_not_use_in_prod";
const RO_HDR = { Authorization: "Bearer bw_dev_ro_key", "Content-Type": "application/json" };
const STD_HDR = { Authorization: "Bearer bw_dev_std_key", "Content-Type": "application/json" };
const STD_B_HDR = { Authorization: "Bearer bw_dev_std_key_b", "Content-Type": "application/json" };
const ADMIN_HDR = { Authorization: "Bearer bw_dev_admin_key", "Content-Type": "application/json" };
const LOW_HDR = { Authorization: "Bearer bw_dev_lowbudget_key", "Content-Type": "application/json" };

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

function signApprovalV1(principal, method, reqPath, bodyStr) {
  const payloadHash = crypto.createHash("sha256").update(bodyStr).digest("hex");
  const sig = crypto
    .createHmac("sha256", DEV_APPROVAL_SECRET)
    .update(`${principal}\n${method.toUpperCase()}\n${reqPath}\n${payloadHash}`)
    .digest("hex");
  return `v1.${sig}`;
}

function signApprovalV2(principal, method, reqPath, bodyStr, expMs, nonce) {
  const payloadHash = crypto.createHash("sha256").update(bodyStr).digest("hex");
  const msg = `v2\n${principal}\n${method.toUpperCase()}\n${reqPath}\n${payloadHash}\n${expMs}\n${nonce}`;
  const sig = crypto.createHmac("sha256", DEV_APPROVAL_SECRET).update(msg).digest("hex");
  return `v2.${expMs}.${nonce}.${sig}`;
}

function rawGetStatus(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: "127.0.0.1", port, method: "GET", path: rawPath }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}

async function waitForReady(url, timeoutMs = 25_000, logs = []) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for worker at ${url}\n${logs.join("")}`);
}

function startWorker(cwd, configPath, port, persistDir, extraVars = []) {
  const logs = [];
  const bootPromise = bootSingleWorker({
    cwd,
    configPath,
    port,
    persistDir,
    extraVars: ["BLOODWORKER_DEV_MODE:true", ...extraVars],
  }).then((handle) => {
    for (const l of handle.logs) logs.push(l);
    return handle;
  });
  return { proc: { __mfBoot: bootPromise, exitCode: null }, logs };
}

async function stopProc(proc) {
  if (!proc) return;
  if (proc.__mfBoot) {
    const handle = await proc.__mfBoot.catch(() => null);
    if (handle) await handle.close();
  }
}

/**
 * Minimal RFC 6455 WebSocket client over Node `http.request` supporting custom
 * `Authorization` and `Last-Event-ID` headers without external dependencies.
 */
function openWs(urlStr, headers = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const key = crypto.randomBytes(16).toString("base64");
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      headers: {
        Connection: "Upgrade",
        Upgrade: "websocket",
        "Sec-WebSocket-Version": "13",
        "Sec-WebSocket-Key": key,
        ...headers,
      },
    });
    req.on("upgrade", (res, socket, head) => {
      if (res.statusCode !== 101) {
        socket.destroy();
        reject(new Error(`Expected 101 Switching Protocols, got ${res.statusCode}`));
        return;
      }
      const messages = [];
      const waiters = [];
      let buf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
      let closed = false;

      const emitMsg = (txt) => {
        if (waiters.length > 0) {
          const w = waiters.shift();
          clearTimeout(w.timer);
          w.resolve(txt);
        } else {
          messages.push(txt);
        }
      };

      const parseFrames = () => {
        while (buf.length >= 2) {
          const opcode = buf[0] & 0x0f;
          const masked = (buf[1] & 0x80) !== 0;
          let len = buf[1] & 0x7f;
          let off = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            off = 10;
          }
          const maskLen = masked ? 4 : 0;
          if (buf.length < off + maskLen + len) return;
          const mask = masked ? buf.subarray(off, off + 4) : null;
          off += maskLen;
          const payload = Buffer.from(buf.subarray(off, off + len));
          if (mask) {
            for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
          }
          buf = buf.subarray(off + len);
          if (opcode === 0x1) {
            emitMsg(payload.toString("utf8"));
          } else if (opcode === 0x8) {
            closed = true;
            socket.end();
          } else if (opcode === 0x9) {
            // Pong
            const pong = Buffer.alloc(6 + payload.length);
            pong[0] = 0x8a;
            pong[1] = 0x80 | payload.length;
            const pm = crypto.randomBytes(4);
            pm.copy(pong, 2);
            for (let i = 0; i < payload.length; i++) pong[6 + i] = payload[i] ^ pm[i & 3];
            socket.write(pong);
          }
        }
      };

      socket.on("data", (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        parseFrames();
      });
      socket.on("close", () => {
        closed = true;
        while (waiters.length > 0) {
          const w = waiters.shift();
          clearTimeout(w.timer);
          w.reject(new Error("WebSocket closed before message arrived"));
        }
      });
      parseFrames();

      const sendText = (text) => {
        const data = Buffer.from(text, "utf8");
        const mask = crypto.randomBytes(4);
        let hdr;
        if (data.length < 126) {
          hdr = Buffer.alloc(2);
          hdr[0] = 0x81;
          hdr[1] = 0x80 | data.length;
        } else if (data.length < 65536) {
          hdr = Buffer.alloc(4);
          hdr[0] = 0x81;
          hdr[1] = 0x80 | 126;
          hdr.writeUInt16BE(data.length, 2);
        } else {
          hdr = Buffer.alloc(10);
          hdr[0] = 0x81;
          hdr[1] = 0x80 | 127;
          hdr.writeBigUInt64BE(BigInt(data.length), 2);
        }
        const masked = Buffer.alloc(data.length);
        for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
        socket.write(Buffer.concat([hdr, mask, masked]));
      };

      const nextJson = (timeoutMs = 5000) => {
        if (messages.length > 0) {
          return Promise.resolve(JSON.parse(messages.shift()));
        }
        return new Promise((res2, rej2) => {
          const timer = setTimeout(() => {
            const idx = waiters.findIndex((w) => w.timer === timer);
            if (idx >= 0) waiters.splice(idx, 1);
            rej2(new Error(`Timed out waiting for WS message (${timeoutMs}ms)`));
          }, timeoutMs);
          waiters.push({
            timer,
            resolve: (t) => res2(JSON.parse(t)),
            reject: rej2,
          });
        });
      };

      const close = () =>
        new Promise((res2) => {
          if (closed) return res2();
          const t = setTimeout(() => {
            socket.destroy();
            res2();
          }, 1000);
          socket.once("close", () => {
            clearTimeout(t);
            res2();
          });
          const frame = Buffer.alloc(6);
          frame[0] = 0x88;
          frame[1] = 0x80;
          socket.write(frame);
          socket.end();
        });

      resolve({ sendText, nextJson, close });
    });
    req.on("response", (res) => {
      let body = "";
      res.on("data", (d) => (body += d.toString("utf8")));
      res.on("end", () => reject(new Error(`WS upgrade failed HTTP ${res.statusCode}: ${body}`)));
    });
    req.on("error", reject);
    req.end();
  });
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-fabric-e2e-"));
let refProc = null;
let printedProc = null;
let standaloneProc = null;
let ledgerProc = null;

try {
  // Boot reference worker for Groups A & B
  const refPersist = path.join(tmpRoot, "persist-ref");
  fs.mkdirSync(refPersist, { recursive: true });
  let refLogs = [];
  ({ proc: refProc, logs: refLogs } = startWorker(
    rootDir,
    path.join(rootDir, "wrangler.toml"),
    REF_PORT,
    refPersist
  ));
  await waitForReady(`${REF_BASE}/health`, 25_000, refLogs);

  // =========================================================================
  // Group A — v0.4.0 Critical/High/Medium Bug Regressions
  // =========================================================================
  await test("A1. ?token_budget=5000000000 clamps safely without abi_error or wiping tasks", async () => {
    const beforeTasks = await (await fetch(`${REF_BASE}/v1/tasks`, { headers: STD_HDR })).json();
    const res = await fetch(`${REF_BASE}/v1/tasks?token_budget=5000000000`, { headers: STD_HDR });
    assert.equal(res.status, 200);
    assert.notEqual(res.headers.get("x-bloodworker-route"), "abi_error");
    const afterTasks = await (await fetch(`${REF_BASE}/v1/tasks`, { headers: STD_HDR })).json();
    assert.equal(afterTasks.items.length, beforeTasks.items.length);
  });

  await test("A2. 8-parallel burst against maxBudget=1 yields strictly 1x 200 + 7x 429", async () => {
    const res = await Promise.all(
      Array.from({ length: 8 }, () => fetch(`${REF_BASE}/health`, { headers: LOW_HDR }))
    );
    const statuses = res.map((r) => r.status).sort();
    const okCount = statuses.filter((s) => s === 200).length;
    const rlCount = statuses.filter((s) => s === 429).length;
    assert.equal(okCount, 1, `Expected 1x 200, got ${statuses.join(",")}`);
    assert.equal(rlCount, 7, `Expected 7x 429, got ${statuses.join(",")}`);
  });

  await test("A3. POST /mcp/ trailing slash works and batch JSON-RPC array returns -32600", async () => {
    const r1 = await fetch(`${REF_BASE}/mcp/`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    assert.equal(r1.status, 200);
    const j1 = await r1.json();
    assert.ok(Array.isArray(j1.result.tools));

    const r2 = await fetch(`${REF_BASE}/mcp`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]),
    });
    const j2 = await r2.json();
    assert.equal(j2.error?.code, -32600);
  });

  await test("A4. Monotonic dry_run resists ?dry_run=true&dry_run=false and X-BloodWorker-Dry-Run override", async () => {
    const taskBody = JSON.stringify({ title: "Must not persist", priority: 1, owner: "tester", tags: ["dry"], max_tokens: 128 });
    const r1 = await fetch(`${REF_BASE}/v1/tasks?dry_run=true&dry_run=false`, {
      method: "POST",
      headers: STD_HDR,
      body: taskBody,
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers.get("x-bloodworker-dry-run"), "true");

    const r2 = await fetch(`${REF_BASE}/v1/tasks?dry_run=false`, {
      method: "POST",
      headers: { ...STD_HDR, "X-BloodWorker-Dry-Run": "1" },
      body: taskBody,
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers.get("x-bloodworker-dry-run"), "true");
  });

  await test("A5. Checked i64 overflow returns 422 INTEGER_OVERFLOW and truncated JSON returns 422", async () => {
    const maxSafe = 9007199254740991;
    const ok1 = await fetch(`${REF_BASE}/v1/shards/ovf1/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "increment", account_id: "big", delta: maxSafe }),
    });
    assert.equal(ok1.status, 200);
    const ovf = await fetch(`${REF_BASE}/v1/shards/ovf1/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "increment", account_id: "big", delta: 1 }),
    });
    assert.equal(ovf.status, 422);
    assert.equal((await ovf.json()).code, "INTEGER_OVERFLOW");

    const trunc = await fetch(`${REF_BASE}/v1/shards/ovf1/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: '{"kind":"increment"',
    });
    assert.equal(trunc.status, 422);
    const wrongType = await fetch(`${REF_BASE}/v1/shards/ovf1/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "increment", account_id: "big", delta: "not_a_number" }),
    });
    assert.equal(wrongType.status, 422);
  });

  await test("A6. v2 approval token rejects expired, accepts fresh once, rejects single-use nonce replay", async () => {
    const body = JSON.stringify({ goal: "Test v2 approval nonce replay", tool: "run_benchmark", max_steps: 2, cost_cap_cents: 50 });
    const expiredTok = signApprovalV2("dev_admin", "POST", "/v1/agents/execute", body, Date.now() - 5000, "nonce_expired_01");
    const rExp = await fetch(`${REF_BASE}/v1/agents/execute`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Approval-Token": expiredTok },
      body,
    });
    assert.equal(rExp.status, 403);

    const freshTok = signApprovalV2("dev_admin", "POST", "/v1/agents/execute", body, Date.now() + 60_000, "nonce_singleuse_01");
    const r1 = await fetch(`${REF_BASE}/v1/agents/execute`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Approval-Token": freshTok },
      body,
    });
    assert.equal(r1.status, 200);

    const rReplay = await fetch(`${REF_BASE}/v1/agents/execute`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Approval-Token": freshTok },
      body,
    });
    assert.equal(rReplay.status, 403);

    // Regression (Anchor Judge #5): dry_run MUST NOT burn a single-use v2 nonce!
    const dryNonceTok = signApprovalV2("dev_admin", "POST", "/v1/agents/execute", body, Date.now() + 60_000, "nonce_dryrun_keep_01");
    assert.equal(
      (await fetch(`${REF_BASE}/v1/agents/execute?dry_run=true`, {
        method: "POST",
        headers: { ...ADMIN_HDR, "X-Approval-Token": dryNonceTok },
        body,
      })).status,
      200
    );
    assert.equal(
      (await fetch(`${REF_BASE}/v1/agents/execute`, {
        method: "POST",
        headers: { ...ADMIN_HDR, "X-Approval-Token": dryNonceTok },
        body,
      })).status,
      200
    );

    // Regression (Anchor Judge #5): v2 nonce replay MUST be rejected on BwShardDO transfers!
    await fetch(`${REF_BASE}/v1/shards/nonce_sh/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "increment", account_id: "src", delta: 1000 }),
    });
    const txBody = JSON.stringify({ from_account: "src", to_account: "dst", amount_cents: 100 });
    const shNonceTok = signApprovalV2("dev_admin", "POST", "/v1/shards/nonce_sh/transfers", txBody, Date.now() + 60_000, "nonce_shard_tx_01");
    assert.equal(
      (await fetch(`${REF_BASE}/v1/shards/nonce_sh/transfers`, {
        method: "POST",
        headers: { ...ADMIN_HDR, "X-Approval-Token": shNonceTok },
        body: txBody,
      })).status,
      200
    );
    assert.equal(
      (await fetch(`${REF_BASE}/v1/shards/nonce_sh/transfers`, {
        method: "POST",
        headers: { ...ADMIN_HDR, "X-Approval-Token": shNonceTok },
        body: txBody,
      })).status,
      403
    );

    // Regression (TB-04): wire-level traversal & NUL MUST return 400 from Worker (or 404 if proxy strips single-encoded ..)
    const travDot = await rawGetStatus(REF_PORT, "/%2e%2e/secret");
    assert.ok(travDot === 400 || travDot === 404, `expected 400/404, got ${travDot}`);
    assert.equal(await rawGetStatus(REF_PORT, "/v1/%252e%252e/secret"), 400);
    assert.equal(await rawGetStatus(REF_PORT, "/v1/%00tasks"), 400);
  });

  await test("A7. /docs has zero hardcoded dev key, zero innerHTML, and strict CSP/X-Frame-Options", async () => {
    const r = await fetch(`${REF_BASE}/docs`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.match(r.headers.get("content-security-policy") || "", /default-src 'self'/);
    const html = await r.text();
    assert.doesNotMatch(html, /bw_dev_std_key/);
    assert.doesNotMatch(html, /innerHTML/);
  });

  await test("A8. /guide/blood sends Vary: Accept and negotiates Markdown vs JSON", async () => {
    const md = await fetch(`${REF_BASE}/guide/blood`, { headers: { Accept: "text/markdown" } });
    assert.equal(md.status, 200);
    assert.match(md.headers.get("vary") || "", /Accept/i);
    assert.match(md.headers.get("content-type") || "", /text\/markdown/);

    const js = await fetch(`${REF_BASE}/guide/blood`, { headers: { Accept: "application/json" } });
    assert.equal(js.status, 200);
    assert.match(js.headers.get("vary") || "", /Accept/i);
    assert.match(js.headers.get("content-type") || "", /application\/json/);
  });

  await test("A9. Delayed acquirePreArm race test (Codex Pass 9 Note #2) preserves Write-Ahead Alarm safety", async () => {
    const sh = "prearm_race";
    await fetch(`${REF_BASE}/v1/shards/${sh}/_test/prearm-delay`, {
      method: "POST",
      headers: ADMIN_HDR,
      body: JSON.stringify({ delay_ms: 150 }),
    });
    await fetch(`${REF_BASE}/v1/shards/${sh}/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "increment", account_id: "ops", delta: 500 }),
    });

    const [stgRes, incRes] = await Promise.all([
      fetch(`${REF_BASE}/v1/shards/${sh}/mutate`, {
        method: "POST",
        headers: { ...ADMIN_HDR, "X-BloodWorker-Mode": "stage", "X-BloodWorker-Stage-Ttl-Ms": "2000" },
        body: JSON.stringify({ kind: "transfer", from_account: "ops", to_account: "escrow", delta: 100, memo: "race" }),
      }),
      fetch(`${REF_BASE}/v1/shards/${sh}/mutate`, {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ kind: "increment", account_id: "other", delta: 10 }),
      }),
    ]);
    assert.equal(stgRes.status, 202);
    assert.equal(incRes.status, 200);
    const stg = await stgRes.json();
    assert.ok(stg.commit_token?.startsWith("stgv1."));

    const alarmBefore = await (await fetch(`${REF_BASE}/v1/shards/${sh}/_test/alarm`, { headers: ADMIN_HDR })).json();
    assert.equal(alarmBefore.activePreArmCount, 0);
    assert.ok(alarmBefore.alarmMs !== null);

    // Advance clock past stage TTL and trigger alarm -> stage expires cleanly
    await fetch(`${REF_BASE}/v1/shards/${sh}/_test/clock`, {
      method: "POST",
      headers: ADMIN_HDR,
      body: JSON.stringify({ offset_ms: 5000 }),
    });
    const fired = await (await fetch(`${REF_BASE}/v1/shards/${sh}/_test/alarm`, { method: "POST", headers: ADMIN_HDR })).json();
    assert.equal(fired.ok, true);

    const lateCommit = await fetch(`${REF_BASE}/_mutations/${stg.stage_id}/commit`, {
      method: "POST",
      headers: {
        ...ADMIN_HDR,
        "X-Commit-Token": stg.commit_token,
        "X-Approval-Token": signApprovalV1("dev_admin", "POST", `/_mutations/${stg.stage_id}/commit`, "{}"),
      },
      body: "{}",
    });
    assert.equal(lateCommit.status, 410);
  });

  // =========================================================================
  // Group B — v0.5.0 Core Stateful & Real-Time Fabric Primitives
  // =========================================================================
  await test("B1. cf.State: KV (EX/NX/XX/DELETE/INCR), fenced locks + clock expiry, ZSET, sliding-window ratelimit, 403", async () => {
    // Cross-tenant 403
    assert.equal((await fetch(`${REF_BASE}/v1/state/acme/kv/k1`, { headers: STD_B_HDR })).status, 403);

    // KV PUT / NX / XX / GET / INCR / DELETE
    assert.equal(
      (await fetch(`${REF_BASE}/v1/state/acme/kv/item1`, {
        method: "PUT",
        headers: STD_HDR,
        body: JSON.stringify({ value: { hello: "world" }, ex_ms: 1000, nx: true }),
      })).status,
      200
    );
    assert.equal(
      (await fetch(`${REF_BASE}/v1/state/acme/kv/item1`, {
        method: "PUT",
        headers: STD_HDR,
        body: JSON.stringify({ value: { dup: true }, nx: true }),
      })).status,
      409
    );
    assert.equal(
      (await fetch(`${REF_BASE}/v1/state/acme/kv/missing_xx`, {
        method: "PUT",
        headers: STD_HDR,
        body: JSON.stringify({ value: 1, xx: true }),
      })).status,
      404
    );
    const g1 = await (await fetch(`${REF_BASE}/v1/state/acme/kv/item1`, { headers: STD_HDR })).json();
    assert.equal(g1.value.hello, "world");

    const inc1 = await (await fetch(`${REF_BASE}/v1/state/acme/kv/cnt/incr`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ delta: 5 }),
    })).json();
    assert.equal(inc1.value, 5);
    assert.equal((await fetch(`${REF_BASE}/v1/state/acme/kv/item1`, { method: "DELETE", headers: STD_HDR })).status, 200);

    // Fenced locks: acquire -> conflict 409 -> renew -> wrong fencing_token 409 -> clock expire -> re-acquire higher token
    const lk1 = await (await fetch(`${REF_BASE}/v1/state/acme/locks/job1/acquire`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ owner: "worker_a", ttl_ms: 500 }),
    })).json();
    assert.equal(lk1.acquired, true);
    assert.equal(
      (await fetch(`${REF_BASE}/v1/state/acme/locks/job1/acquire`, {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ owner: "worker_b", ttl_ms: 500 }),
      })).status,
      409
    );
    assert.equal(
      (await fetch(`${REF_BASE}/v1/state/acme/locks/job1/renew`, {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ owner: "worker_a", fencing_token: lk1.fencing_token + 99, ttl_ms: 500 }),
      })).status,
      409
    );
    assert.equal(
      (await fetch(`${REF_BASE}/v1/state/acme/locks/job1/renew`, {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ owner: "worker_a", fencing_token: lk1.fencing_token, ttl_ms: 500 }),
      })).status,
      200
    );
    await fetch(`${REF_BASE}/v1/state/acme/_test/clock`, {
      method: "POST",
      headers: ADMIN_HDR,
      body: JSON.stringify({ offset_ms: 2000 }),
    });
    const lk2 = await (await fetch(`${REF_BASE}/v1/state/acme/locks/job1/acquire`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ owner: "worker_b", ttl_ms: 5000 }),
    })).json();
    assert.equal(lk2.acquired, true);
    assert.ok(lk2.fencing_token > lk1.fencing_token);
    assert.equal(
      (await fetch(`${REF_BASE}/v1/state/acme/locks/job1/release`, {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ owner: "worker_b", fencing_token: lk2.fencing_token }),
      })).status,
      200
    );

    // ZSET
    await fetch(`${REF_BASE}/v1/state/acme/zset/lb/add`, { method: "POST", headers: STD_HDR, body: JSON.stringify({ member: "alice", score: 10 }) });
    await fetch(`${REF_BASE}/v1/state/acme/zset/lb/add`, { method: "POST", headers: STD_HDR, body: JSON.stringify({ member: "bob", score: 30 }) });
    const zr = await (await fetch(`${REF_BASE}/v1/state/acme/zset/lb/range?desc=true`, { headers: STD_HDR })).json();
    assert.equal(zr.items[0].member, "bob");
    // Regression (Anchor Judge #2): DELETE zset ?dry_run=true as read_only MUST NOT delete live row!
    assert.equal((await fetch(`${REF_BASE}/v1/state/acme/zset/lb/bob?dry_run=true`, { method: "DELETE", headers: RO_HDR })).status, 200);
    const zrStill = await (await fetch(`${REF_BASE}/v1/state/acme/zset/lb/range?desc=true`, { headers: STD_HDR })).json();
    assert.equal(zrStill.items[0].member, "bob");
    // Malformed percent encoding returns 400
    assert.equal((await fetch(`${REF_BASE}/v1/state/acme/zset/lb/%zz`, { method: "DELETE", headers: STD_HDR })).status, 400);
    assert.equal((await fetch(`${REF_BASE}/v1/state/acme/zset/lb/bob`, { method: "DELETE", headers: STD_HDR })).status, 200);

    // Regression (Anchor Judge #3): same-owner lockAcquire MUST return 409 LOCK_HELD while unexpired!
    const lka1 = await fetch(`${REF_BASE}/v1/state/acme/locks/mutex1/acquire`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ owner: "same_worker", ttl_ms: 5000 }),
    });
    assert.equal(lka1.status, 200);
    const lka2 = await fetch(`${REF_BASE}/v1/state/acme/locks/mutex1/acquire`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ owner: "same_worker", ttl_ms: 5000 }),
    });
    assert.equal(lka2.status, 409);

    // Sliding-window rate limit
    assert.equal((await fetch(`${REF_BASE}/v1/state/acme/ratelimit/b1`, { method: "POST", headers: STD_HDR, body: JSON.stringify({ limit: 2, window_ms: 10_000 }) })).status, 200);
    assert.equal((await fetch(`${REF_BASE}/v1/state/acme/ratelimit/b1`, { method: "POST", headers: STD_HDR, body: JSON.stringify({ limit: 2, window_ms: 10_000 }) })).status, 200);
    const rl3 = await fetch(`${REF_BASE}/v1/state/acme/ratelimit/b1`, { method: "POST", headers: STD_HDR, body: JSON.stringify({ limit: 2, window_ms: 10_000 }) });
    assert.equal(rl3.status, 429);
    assert.ok(rl3.headers.get("retry-after"));

    // Adversarial fuzz regressions: NaN lock ttl & malformed JSON MUST return 422
    assert.equal(
      (await fetch(`${REF_BASE}/v1/state/acme/locks/lk_nan/acquire`, {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ owner: "fuzz", ttl_ms: "NaN" }),
      })).status,
      422
    );
    assert.equal(
      (await fetch(`${REF_BASE}/v1/state/acme/kv/badjson`, { method: "PUT", headers: STD_HDR, body: "{bad" })).status,
      422
    );
    assert.equal(
      (await fetch(`${REF_BASE}/v1/rooms/alpha/messages`, { method: "POST", headers: STD_HDR, body: "{bad" })).status,
      422
    );
  });

  await test("B2. cf.PubSub: WS Hibernation broadcast, disconnect + Last-Event-ID replay, SSE, 403 authz", async () => {
    assert.equal((await fetch(`${REF_BASE}/v1/rooms/alpha/messages`, { method: "POST", headers: RO_HDR, body: JSON.stringify({ text: "nope" }) })).status, 403);
    assert.equal((await fetch(`${REF_BASE}/v1/rooms/alpha/messages`, { method: "POST", headers: STD_B_HDR, body: JSON.stringify({ text: "cross" }) })).status, 403);

    const ws1 = await openWs(`${REF_BASE.replace("http", "ws")}/v1/rooms/alpha/ws`, { Authorization: STD_HDR.Authorization });
    const ws2 = await openWs(`${REF_BASE.replace("http", "ws")}/v1/rooms/alpha/ws`, { Authorization: STD_HDR.Authorization });
    const w1 = await ws1.nextJson();
    const w2 = await ws2.nextJson();
    assert.equal(w1.type, "welcome");
    assert.equal(w1.hibernation, true);
    assert.equal(w2.type, "welcome");

    const p1 = await (await fetch(`${REF_BASE}/v1/rooms/alpha/messages`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ topic: "chat", payload: { text: "msg-1" } }),
    })).json();
    assert.equal(p1.delivered_sockets, 2);

    const e1a = await ws1.nextJson();
    const e1b = await ws2.nextJson();
    assert.equal(e1a.payload.text, "msg-1");
    assert.equal(e1b.payload.text, "msg-1");

    // Disconnect socket #2, publish while offline, reconnect with Last-Event-ID -> gap-free replay
    await ws2.close();
    await fetch(`${REF_BASE}/v1/rooms/alpha/messages`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ topic: "chat", payload: { text: "missed-2" } }),
    });
    const e2a = await ws1.nextJson();
    assert.equal(e2a.payload.text, "missed-2");

    const ws2Re = await openWs(`${REF_BASE.replace("http", "ws")}/v1/rooms/alpha/ws?last_event_id=${e1b.seq}`, {
      Authorization: STD_HDR.Authorization,
    });
    const w2Re = await ws2Re.nextJson();
    assert.equal(w2Re.replay_count, 1);
    const replay = await ws2Re.nextJson();
    assert.equal(replay.payload.text, "missed-2");

    // SSE /stream with Last-Event-ID
    const sse = await (await fetch(`${REF_BASE}/v1/rooms/alpha/stream`, {
      headers: { ...STD_HDR, "Last-Event-ID": String(e1b.seq) },
    })).text();
    assert.match(sse, /missed-2/);

    await ws1.close();
    await ws2Re.close();
  });

  await test("B3. Reactive Shard /v1/shards/{id}/stream emits live patches on commit and undo", async () => {
    const sh = "reactive1";
    const ws = await openWs(`${REF_BASE.replace("http", "ws")}/v1/shards/${sh}/stream`, { Authorization: STD_HDR.Authorization });
    const welcome = await ws.nextJson();
    assert.equal(welcome.type, "welcome");

    const mutRes = await (await fetch(`${REF_BASE}/v1/shards/${sh}/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "increment", account_id: "r1", delta: 77 }),
    })).json();
    const patch1 = await ws.nextJson();
    assert.equal(patch1.type, "patch");
    assert.equal(patch1.mutation_id, mutRes.mutation_id);

    const undoRes = await fetch(`${REF_BASE}${mutRes.undo_url}`, {
      method: "POST",
      headers: STD_HDR,
      body: "{}",
    });
    assert.equal(undoRes.status, 200);
    const patch2 = await ws.nextJson();
    assert.equal(patch2.type, "patch");
    assert.match(patch2.op_kind, /^undo:/);

    const sseText = await (await fetch(`${REF_BASE}/v1/shards/${sh}/stream?after_seq=0`, { headers: STD_HDR })).text();
    assert.match(sseText, /event: patch/);
    await ws.close();
  });

  await test("B4. Lazy @upcast migrates legacy v1 entity to v2 via Blood WASM bw_upcast_entity", async () => {
    const sh = "upcast1";
    assert.equal(
      (await fetch(`${REF_BASE}/v1/shards/${sh}/_test/seed-v1`, {
        method: "POST",
        headers: ADMIN_HDR,
        body: JSON.stringify({ entity_id: "leg_1", title: "Old v1 task" }),
      })).status,
      200
    );
    const state = await (await fetch(`${REF_BASE}/v1/shards/${sh}/state`, { headers: STD_HDR })).json();
    const ent = state.entities.find((e) => e.id === "leg_1");
    assert.ok(ent, "seeded v1 entity missing");
    assert.equal(ent.status, "open");
    assert.ok(Array.isArray(ent.tags) && ent.tags.includes("upcast_v2"));
  });

  await stopProc(refProc);
  refProc = null;

  // =========================================================================
  // Group C — bloodworker diff, MISSING_TENANT_EFFECT, Param-First Route & Python SDK
  // =========================================================================
  await test("C1. bloodworker diff returns exit 1 on breaking changes and exit 0 on additive/deprecated/upcast", async () => {
    const oldF = path.join(tmpRoot, "old.blood");
    const safeF = path.join(tmpRoot, "safe.blood");
    const brkF = path.join(tmpRoot, "brk.blood");
    fs.writeFileSync(
      oldF,
      `namespace diff_svc
// @bloodworker.service name="diff-svc" version="1.0.0"
// @bloodworker.table name="items" scope="global" fields="id:str,title:str"
/// @bloodworker.route GET /v1/items summary="List" tier="read_only" cost=1
pub fn handle_list(_c: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`
    );
    fs.writeFileSync(
      safeF,
      `namespace diff_svc
// @bloodworker.service name="diff-svc" version="1.1.0"
// @bloodworker.table name="items" scope="global" fields="id:str,title:str,notes:str"
// @bloodworker.upcast table="items" from=1 to=2 default=""
/// @bloodworker.route GET /v1/items summary="List" tier="read_only" cost=1
/// @bloodworker.deprecated reason="use /v2/items"
pub fn handle_list(_c: BwCtx) -> BwResp { bw_json(200u16, "{}") }
/// @bloodworker.route GET /v2/items summary="List v2" tier="read_only" cost=1
pub fn handle_list_v2(_c: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`
    );
    fs.writeFileSync(
      brkF,
      `namespace diff_svc
// @bloodworker.service name="diff-svc" version="2.0.0"
// @bloodworker.table name="items" scope="global" fields="id:str"
/// @bloodworker.route GET /v2/items summary="Only v2" tier="read_only" cost=1
pub fn handle_list_v2(_c: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`
    );
    const safeOut = JSON.parse(execFileSync("node", [BLOODWORKER_BIN, "diff", oldF, safeF, "--json"], { encoding: "utf8" }));
    assert.equal(safeOut.ok, true);
    let brkCode = 0;
    try {
      execFileSync("node", [BLOODWORKER_BIN, "diff", oldF, brkF, "--json"], { encoding: "utf8" });
    } catch (e) {
      brkCode = e.status;
    }
    assert.equal(brkCode, 1);
  });

  await test("C2. MISSING_TENANT_EFFECT fails parseBloodSpec when shard route omits @bloodworker.needs cf.Tenant", async () => {
    assert.throws(
      () =>
        parseBloodSpec(
          `namespace bad_tenant
// @bloodworker.service name="bad-tenant" version="0.1.0"
// @bloodworker.shard key="tenant_id"
/// @bloodworker.route GET /v1/tenants/{tenant_id}/info shard="tenant_id"
pub fn handle_info(_c: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`,
          "service.blood",
          tmpRoot
        ),
      /MISSING_TENANT_EFFECT/
    );
  });

  await test("C3. Printed /{org}/ping param-first route matches live and client.py passes py_compile + handles HTTPError", async () => {
    const pfDir = path.join(tmpRoot, "param-first-svc");
    fs.mkdirSync(pfDir, { recursive: true });
    fs.writeFileSync(
      path.join(pfDir, "service.blood"),
      `namespace param_first_svc
// @bloodworker.service name="param-first-svc" version="0.1.0"
/// @bloodworker.route GET /{org}/ping summary="Org ping" tier="read_only" cost=1
/// @bloodworker.extract path:org
pub fn handle_ping(ctx: BwCtx) -> BwResp {
    let org = ctx.path_param("org") ?? "none"
    bw_json(200u16, "{\\"org\\":\\"\${bw_json_escape(org)}\\"}")
}
`
    );
    const ver = JSON.parse(execFileSync("node", [BLOODWORKER_BIN, "verify", pfDir], { encoding: "utf8" }));
    assert.equal(ver.ok, true);
    const pfOut = path.join(pfDir, ".bw/param-first-svc");
    const pyPath = path.join(pfOut, "contracts/client.py");
    execFileSync("python3", ["-m", "py_compile", pyPath], { encoding: "utf8" });
    const pySrc = fs.readFileSync(pyPath, "utf8");
    assert.match(pySrc, /HTTPError/);

    const pPers = path.join(tmpRoot, "persist-pf");
    fs.mkdirSync(pPers, { recursive: true });
    let pLogs = [];
    ({ proc: printedProc, logs: pLogs } = startWorker(pfOut, path.join(pfOut, "wrangler.jsonc"), PRINTED_PORT, pPers));
    await waitForReady(`${PRINTED_BASE}/acme/ping`, 25_000, pLogs);
    const pj = await (await fetch(`${PRINTED_BASE}/acme/ping`)).json();
    assert.equal(pj.org, "acme");
    await stopProc(printedProc);
    printedProc = null;
  });

  // =========================================================================
  // Group D — Standalone Installed CLI Single-File Unification E2E (Outside Repo)
  // =========================================================================
  await test("D1. Standalone installed ~/.bw/bin/bloodworker prints & runs single-file service with @bloodworker.state, @bloodworker.pubsub, @bloodworker.cache", async () => {
    const fakeHome = path.join(tmpRoot, "standalone-home");
    const fakeInstall = path.join(fakeHome, ".bw");
    const workOutside = path.join(tmpRoot, "outside-repo-svc");
    const bloodBin = process.env.BLOOD_BIN || path.join(os.homedir(), ".blood/bin/blood");
    const saEnv = { ...process.env, BLOODWORKER_INSTALL_DIR: fakeInstall, BLOOD_BIN: bloodBin };
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(workOutside, { recursive: true });

    execFileSync("sh", [path.join(rootDir, "install.sh"), "--local", rootDir, "--skip-blood", "--dir", fakeInstall], {
      env: saEnv,
      encoding: "utf8",
    });
    const standaloneBin = path.join(fakeInstall, "bin/bloodworker");
    assert.ok(fs.existsSync(path.join(fakeInstall, "current/runtime/worker/cf-state.ts")));
    assert.ok(fs.existsSync(path.join(fakeInstall, "current/runtime/blood/bw_sdk.blood")));

    fs.writeFileSync(
      path.join(workOutside, "service.blood"),
      `namespace unified_svc
// @bloodworker.service name="unified-svc" version="0.5.0" description="Single-file unified fabric service"
// @bloodworker.middleware cors, timing, request_id
// @bloodworker.state key="tenant_id" adapter="do"
// @bloodworker.pubsub key="room_id" resumable=true

/// @bloodworker.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\",\\"unified\\":true}")
}

/// @bloodworker.route GET /v1/cached summary="Cached route" tier="read_only" cost=1
/// @bloodworker.cache ttl=30 scope="public"
pub fn handle_cached(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"cached\\":true}")
}

/// @bloodworker.route PUT /v1/items/{item_id} summary="PUT route regression" tier="mutating" cost=2 idempotent=true
/// @bloodworker.extract path:item_id
pub fn handle_put_item(ctx: BwCtx) -> BwResp {
    let iid = ctx.path_param("item_id") ?? "none"
    bw_json(200u16, "{\\"updated\\":true,\\"id\\":\\"\${bw_json_escape(iid)}\\"}")
}

/// @bloodworker.route GET /v1/rooms/{room_id}/stream summary="Room SSE" tier="read_only" cost=1 sse=true shard="room_id"
/// @bloodworker.needs cf.Tenant cf.PubSub
/// @bloodworker.extract path:room_id
pub fn handle_room_stream(ctx: BwCtx) -> BwResp {
    let rid = ctx.path_param("room_id") ?? "lobby"
    bw_sse("event: synced\\ndata: {\\"room\\":\\"\${bw_json_escape(rid)}\\"}\\n\\n")
}
`
    );

    const ver = JSON.parse(
      execFileSync(standaloneBin, ["verify", workOutside], {
        cwd: workOutside,
        env: saEnv,
        encoding: "utf8",
      })
    );
    assert.equal(ver.ok, true);
    assert.equal(ver.wasm.withinBudget, true);
    assert.ok(ver.wasm.gzipBytes < 150 * 1024);

    const outDir = path.join(workOutside, ".bw/unified-svc");
    const wSrc = fs.readFileSync(path.join(outDir, "worker.ts"), "utf8");
    assert.doesNotMatch(wSrc, /class BloodWorker(Service|Shard|State|Room)DO/);
    assert.ok(fs.existsSync(path.join(outDir, "runtime/cf-state.ts")));
    assert.ok(fs.existsSync(path.join(outDir, "runtime/cf-pubsub.ts")));

    const sPers = path.join(tmpRoot, "persist-standalone");
    fs.mkdirSync(sPers, { recursive: true });
    let sLogs = [];
    ({ proc: standaloneProc, logs: sLogs } = startWorker(outDir, path.join(outDir, "wrangler.jsonc"), STANDALONE_PORT, sPers));
    await waitForReady(`${STANDALONE_BASE}/health`, 25_000, sLogs);

  // Verify @bloodworker.cache
    const cRes = await fetch(`${STANDALONE_BASE}/v1/cached`);
    assert.equal(cRes.status, 200);
    assert.match(cRes.headers.get("cache-control") || "", /public, max-age=30/);

    // Regression (Anchor Judge #1): printed HTTP PUT route MUST return 200 (not 405!)
    const putRes = await fetch(`${STANDALONE_BASE}/v1/items/it1`, {
      method: "PUT",
      headers: STD_HDR,
      body: JSON.stringify({ title: "put ok" }),
    });
    assert.equal(putRes.status, 200);
    assert.equal((await putRes.json()).updated, true);

    // Regression (TB-04): wire-level traversal & NUL MUST return 400 from Worker (or 404 if proxy strips single-encoded ..)
    const saTravDot = await rawGetStatus(STANDALONE_PORT, "/%2e%2e/etc/passwd");
    assert.ok(saTravDot === 400 || saTravDot === 404, `expected 400/404, got ${saTravDot}`);
    assert.equal(await rawGetStatus(STANDALONE_PORT, "/v1/%252e%252e/etc/passwd"), 400);
    assert.equal(await rawGetStatus(STANDALONE_PORT, "/v1/%00bad"), 400);

    // Regression (TB-03): cross-path Idempotency-Key reuse MUST return 409 Conflict
    const idem1 = await fetch(`${STANDALONE_BASE}/v1/items/it1`, {
      method: "PUT",
      headers: { ...STD_HDR, "Idempotency-Key": "cross-path-k1" },
      body: JSON.stringify({ ok: 1 }),
    });
    assert.equal(idem1.status, 200);
    const idem2 = await fetch(`${STANDALONE_BASE}/v1/items/it2`, {
      method: "PUT",
      headers: { ...STD_HDR, "Idempotency-Key": "cross-path-k1" },
      body: JSON.stringify({ ok: 1 }),
    });
    assert.equal(idem2.status, 409);
    assert.equal((await idem2.json()).code, "IDEMPOTENCY_KEY_CONFLICT");

    // Verify live cf.State on printed worker
    assert.equal(
      (await fetch(`${STANDALONE_BASE}/v1/state/acme/kv/hello`, {
        method: "PUT",
        headers: STD_HDR,
        body: JSON.stringify({ value: "from-single-file" }),
      })).status,
      200
    );
    const kvGot = await (await fetch(`${STANDALONE_BASE}/v1/state/acme/kv/hello`, { headers: STD_HDR })).json();
    assert.equal(kvGot.value, "from-single-file");

    // Verify live cf.PubSub WS Hibernation + Last-Event-ID replay on printed worker
    const pws = await openWs(`${STANDALONE_BASE.replace("http", "ws")}/v1/rooms/lobby/ws`, { Authorization: STD_HDR.Authorization });
    const pw = await pws.nextJson();
    assert.equal(pw.type, "welcome");
    const pub = await (await fetch(`${STANDALONE_BASE}/v1/rooms/lobby/messages`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ topic: "news", payload: { msg: "live-standalone" } }),
    })).json();
    assert.equal(pub.delivered_sockets, 1);
    const ev = await pws.nextJson();
    assert.equal(ev.payload.msg, "live-standalone");
    await pws.close();

    await stopProc(standaloneProc);
    standaloneProc = null;

    // Also print & verify `realtime-room` and `ledger` from standalone installed CLI + live ledger reactive /stream
    const rrDir = path.join(tmpRoot, "standalone-room");
    execFileSync(standaloneBin, ["print", "realtime-room", rrDir, "--name", "sa-room"], { cwd: tmpRoot, env: saEnv });
    const rrVer = JSON.parse(execFileSync(standaloneBin, ["verify", rrDir], { cwd: tmpRoot, env: saEnv, encoding: "utf8" }));
    assert.equal(rrVer.ok, true);
    assert.ok(rrVer.wasm.gzipBytes < 150 * 1024);

    const ldDir = path.join(tmpRoot, "standalone-ledger");
    execFileSync(standaloneBin, ["print", "ledger", ldDir, "--name", "sa-ledger"], { cwd: tmpRoot, env: saEnv });
    const ldVer = JSON.parse(execFileSync(standaloneBin, ["verify", ldDir], { cwd: tmpRoot, env: saEnv, encoding: "utf8" }));
    assert.equal(ldVer.ok, true);
    assert.ok(ldVer.wasm.gzipBytes < 150 * 1024);

    const ldOut = path.join(ldDir, ".bw/sa-ledger");
    const ldPers = path.join(tmpRoot, "persist-sa-ledger");
    fs.mkdirSync(ldPers, { recursive: true });
    let ldLogs = [];
    ({ proc: ledgerProc, logs: ldLogs } = startWorker(ldOut, path.join(ldOut, "wrangler.jsonc"), LEDGER_PORT, ldPers));
    await waitForReady(`${LEDGER_BASE}/health`, 25_000, ldLogs);

    const lws = await openWs(`${LEDGER_BASE.replace("http", "ws")}/v1/tenants/acme/stream`, { Authorization: STD_HDR.Authorization });
    await lws.nextJson(); // welcome
    assert.equal(
      (await fetch(`${LEDGER_BASE}/v1/tenants/acme/accounts/ops/credit`, {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ amount_cents: 500 }),
      })).status,
      200
    );
    const lPatch = await lws.nextJson();
    assert.equal(lPatch.type, "patch");
    await lws.close();

    // Verify truthful self-documentation: mounted Fabric routes, @bloodworker.returns, securitySchemes, and shared interactive /docs
    const ldOa = await (await fetch(`${LEDGER_BASE}/openapi.json`)).json();
    assert.ok(ldOa.components?.securitySchemes?.BearerAuth, "printed ledger OpenAPI must include BearerAuth");
    assert.ok(ldOa.paths["/_mutations/{mutation_id}/commit"], "printed ledger OpenAPI must advertise mounted commit route");
    assert.ok(ldOa.paths["/v1/tenants/{tenant_id}/_mutations/outbox"], "printed ledger OpenAPI must advertise mounted outbox route");
    assert.ok(ldOa.paths["/v1/tenants/{tenant_id}/stream"], "printed ledger OpenAPI must advertise mounted stream route");
    const ldDocsHtml = await (await fetch(`${LEDGER_BASE}/docs`)).text();
    assert.ok(ldDocsHtml.includes("AI-Native Edge Playground"), "printed /docs must serve shared interactive playground");

    await stopProc(ledgerProc);
    ledgerProc = null;

    // Verify `bloodworker verify --e2e` + `@bloodworker.returns` from standalone installed CLI outside the repo
    const apiDir = path.join(tmpRoot, "standalone-api");
    execFileSync(standaloneBin, ["print", "api", apiDir, "--name", "sa-api"], { cwd: tmpRoot, env: saEnv });
    const apiSpecPath = path.join(apiDir, "service.blood");
    // Attach @bloodworker.returns AFTER @bloodworker.route (valid directive order)
    const apiSpec = fs.readFileSync(apiSpecPath, "utf8").replace(
      /(\/\/\/ @bloodworker\.route GET \/health[^\n]*\n)/,
      '$1/// @bloodworker.returns status=200 schema="status:str service:str"\n'
    );
    fs.writeFileSync(apiSpecPath, apiSpec);
    const apiVerE2e = JSON.parse(
      execFileSync(standaloneBin, ["verify", apiDir, "--e2e"], {
        cwd: tmpRoot,
        env: saEnv,
        encoding: "utf8",
      })
    );
    assert.equal(apiVerE2e.ok, true);
    assert.equal(apiVerE2e.e2e?.ok, true);
    assert.ok(apiVerE2e.bloodTest.passed >= 3, "expected property + example + model tests to pass");
    const apiOa = JSON.parse(fs.readFileSync(path.join(apiDir, ".bw/sa-api/contracts/openapi.json"), "utf8"));
    assert.ok(
      apiOa.paths["/health"]?.get?.responses?.["200"]?.content?.["application/json"]?.schema?.properties?.status,
      "OpenAPI 200 response must emit @bloodworker.returns schema"
    );
  });

  await test("Host-Boundary Chaos E2E: DO restart mid-stage/mid-WS-hibernation, concurrent Idempotency-Key storm & WASM poison recovery", async () => {
    // Boot reference worker against persistent SQLite dir for chaos test
    let chaosBootLogs = [];
    ({ proc: refProc, logs: chaosBootLogs } = startWorker(rootDir, path.join(rootDir, "wrangler.toml"), REF_PORT, refPersist));
    await waitForReady(`${REF_BASE}/health`, 25_000, chaosBootLogs);

    // 1. Stage a mutation on refProc, hard-restart refProc on same SQLite persist dir, then commit!
    const chaosShard = "chaos_tenant";
    const creditRes = await fetch(`${REF_BASE}/v1/shards/${chaosShard}/mutate`, {
      method: "POST",
      headers: ADMIN_HDR,
      body: JSON.stringify({ kind: "increment", account_id: "vault", delta: 1000 }),
    });
    assert.equal(creditRes.status, 200);

    const stagedRes = await fetch(`${REF_BASE}/v1/shards/${chaosShard}/mutate`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-BloodWorker-Mode": "stage", "X-BloodWorker-Stage-Ttl-Ms": "120000" },
      body: JSON.stringify({ kind: "increment", account_id: "vault", delta: 250 }),
    });
    assert.equal(stagedRes.status, 202);
    const stagedJson = await stagedRes.json();
    assert.ok(stagedJson.stage_id);

    // Also publish a PubSub message before restart to test mid-hibernation durability
    const pubBefore = await fetch(`${REF_BASE}/v1/rooms/chaos_room/messages`, {
      method: "POST",
      headers: ADMIN_HDR,
      body: JSON.stringify({ topic: "alerts", payload: { seq_tag: "pre_restart" } }),
    });
    assert.equal(pubBefore.status, 202);

    // Hard restart refProc against the exact same --persist-to directory!
    await stopProc(refProc);
    let restartLogs = [];
    ({ proc: refProc, logs: restartLogs } = startWorker(rootDir, path.join(rootDir, "wrangler.toml"), REF_PORT, refPersist));
    await waitForReady(`${REF_BASE}/health`, 25_000, restartLogs);

    // Commit the pre-restart stage after DO eviction/restart (requires X-Commit-Token)
    const commitAfter = await fetch(`${REF_BASE}/_mutations/${stagedJson.stage_id}/commit`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Commit-Token": stagedJson.commit_token },
      body: "{}",
    });
    assert.equal(commitAfter.status, 200, `commit after DO restart failed: ${commitAfter.status}`);
    const stateAfter = await (await fetch(`${REF_BASE}/v1/shards/${chaosShard}/state`, { headers: ADMIN_HDR })).json();
    const vaultAcct = stateAfter.accounts.find((a) => a.id === "vault");
    assert.equal(vaultAcct?.balance_cents, 1250, "staged balance must survive DO restart and commit cleanly");

    // Verify PubSub SSE replay survived DO eviction/restart with zero lost events
    const sseAfter = await fetch(`${REF_BASE}/v1/rooms/chaos_room/stream`, {
      headers: { ...ADMIN_HDR, "Last-Event-ID": "0" },
    });
    assert.equal(sseAfter.status, 200);
    assert.ok((await sseAfter.text()).includes("pre_restart"), "PubSub room event must survive DO restart");

    // 2. Concurrent Idempotency-Key conflict storm (12 parallel conflicting requests, same key)
    const stormKey = `chaos_storm_${Date.now()}`;
    const stormResults = await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        fetch(`${REF_BASE}/v1/shards/${chaosShard}/mutate`, {
          method: "POST",
          headers: { ...ADMIN_HDR, "Idempotency-Key": stormKey },
          body: JSON.stringify({ kind: "increment", account_id: "vault", delta: i % 2 === 0 ? 10 : 99 }),
        }).then(async (r) => ({ status: r.status, idem: r.headers.get("X-BloodWorker-Idempotency"), body: await r.json() }))
      )
    );
    const statuses = stormResults.map((x) => x.status);
    assert.ok(statuses.every((s) => s === 200 || s === 409), `unexpected storm statuses: ${JSON.stringify(statuses)}`);
    assert.ok(statuses.includes(200), "storm must have a winning 200");
    assert.ok(statuses.includes(409), "storm must reject conflicting payloads with 409");
    const postStormState = await (await fetch(`${REF_BASE}/v1/shards/${chaosShard}/state`, { headers: ADMIN_HDR })).json();
    const postStormBal = postStormState.accounts.find((a) => a.id === "vault")?.balance_cents;
    assert.ok(postStormBal === 1260 || postStormBal === 1349, `expected exact single winner (+10 or +99), got ${postStormBal}`);

    // 3. Induced WebAssembly.RuntimeError (isPoisoned) recovery with ZERO partial SQLite commits
    const poisonRes = await fetch(`${REF_BASE}/v1/shards/${chaosShard}/_test/poison-wasm`, {
      method: "POST",
      headers: ADMIN_HDR,
    });
    assert.equal(poisonRes.status, 200);
    const poisonJson = await poisonRes.json();
    assert.equal(poisonJson.caught_trap, true);
    assert.equal(poisonJson.prev_poisoned, true);
    assert.equal(poisonJson.recovered_fresh_kernel, true);
    assert.equal(poisonJson.partial_commit_rows, 0, "transactionSync must roll back on WebAssembly.RuntimeError");

    // Verify shard continues working seamlessly after WASM kernel recovery
    const postPoisonMut = await fetch(`${REF_BASE}/v1/shards/${chaosShard}/mutate`, {
      method: "POST",
      headers: ADMIN_HDR,
      body: JSON.stringify({ kind: "increment", account_id: "vault", delta: 1 }),
    });
    assert.equal(postPoisonMut.status, 200);
    const finalState = await (await fetch(`${REF_BASE}/v1/shards/${chaosShard}/state`, { headers: ADMIN_HDR })).json();
    assert.equal(finalState.accounts.find((a) => a.id === "__poison_canary__"), undefined);
    assert.equal(finalState.accounts.find((a) => a.id === "vault")?.balance_cents, postStormBal + 1);
  });
} finally {
  await Promise.all([stopProc(refProc), stopProc(printedProc), stopProc(standaloneProc), stopProc(ledgerProc)]);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nFabric & Unification E2E Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
