import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { allocateFreePorts, bootSingleWorker } from "./helpers/miniflare-harness.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const BLOODWORKER_BIN = path.join(rootDir, "bin/bloodworker.mjs");
const [allocPort0, allocPort1, allocPort2] = await allocateFreePorts(3);
const PORT = Number(process.env.BLOODWORKER_MUT_TEST_PORT || allocPort0);
const LEDGER_PORT = process.env.BLOODWORKER_MUT_TEST_PORT ? PORT + 1 : allocPort1;
const WEBHOOK_TEST_PORT = process.env.BLOODWORKER_MUT_TEST_PORT ? PORT + 2 : allocPort2;
const BASE = `http://127.0.0.1:${PORT}`;
const LEDGER_BASE = `http://127.0.0.1:${LEDGER_PORT}`;
const DEV_APPROVAL_SECRET = "bw_local_dev_hmac_secret_do_not_use_in_prod";
const ADMIN_HDR = { Authorization: "Bearer bw_dev_admin_key", "Content-Type": "application/json" };
const STD_HDR = { Authorization: "Bearer bw_dev_std_key", "Content-Type": "application/json" };
const STD_B_HDR = { Authorization: "Bearer bw_dev_std_key_b", "Content-Type": "application/json" };
const RO_HDR = { Authorization: "Bearer bw_dev_ro_key", "Content-Type": "application/json" };

let passed = 0;
let failed = 0;

function signApproval(principal, method, reqPath, bodyStr) {
  const payloadHash = crypto.createHash("sha256").update(bodyStr).digest("hex");
  const sig = crypto
    .createHmac("sha256", DEV_APPROVAL_SECRET)
    .update(`${principal}\n${method.toUpperCase()}\n${reqPath}\n${payloadHash}`)
    .digest("hex");
  return `v1.${sig}`;
}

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

async function waitForReady(url, timeoutMs = 25_000, logs = null) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  const tail = logs && logs.length ? `\n--- worker logs tail ---\n${logs.join("").slice(-1500)}` : "";
  throw new Error(`Timed out waiting for worker at ${url}${tail}`);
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-mut-e2e-"));
const corePersist = path.join(tmpRoot, "persist-core");
const ledgerPersist = path.join(tmpRoot, "persist-ledger");
fs.mkdirSync(corePersist, { recursive: true });
fs.mkdirSync(ledgerPersist, { recursive: true });

let coreProc = null;
let coreLogs = [];
let ledgerProc = null;
let ledgerLogs = [];

try {
  ({ proc: coreProc, logs: coreLogs } = startWorker(rootDir, path.join(rootDir, "wrangler.toml"), PORT, corePersist));
  await waitForReady(`${BASE}/health`, 25_000, coreLogs);

  await test("1. Multi-shard isolation & zero-trust auth (401 unauth, 403 cross-tenant)", async () => {
    // Unauthenticated callers cannot read state, mutation log, or outbox
    assert.equal((await fetch(`${BASE}/v1/shards/acme/state`)).status, 401);
    assert.equal((await fetch(`${BASE}/v1/shards/acme/_mutations/log`)).status, 401);
    assert.equal((await fetch(`${BASE}/v1/shards/acme/_mutations/outbox`)).status, 401);
    // dev_standard_b is authorized ONLY for shard 'beta'
    assert.equal((await fetch(`${BASE}/v1/shards/acme/state`, { headers: STD_B_HDR })).status, 403);
    assert.equal((await fetch(`${BASE}/v1/shards/acme/_mutations/log`, { headers: STD_B_HDR })).status, 403);
    assert.equal((await fetch(`${BASE}/v1/shards/acme/_mutations/outbox`, { headers: STD_B_HDR })).status, 403);
    assert.equal((await fetch(`${BASE}/v1/shards/beta/state`, { headers: STD_B_HDR })).status, 200);

    const acmeInc = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "increment", account_id: "ops", delta: 5000 }),
    });
    assert.equal(acmeInc.status, 200);
    assert.equal(acmeInc.headers.get("x-bloodworker-shard"), "acme");

    const betaInc = await fetch(`${BASE}/v1/shards/beta/mutate`, {
      method: "POST",
      headers: STD_B_HDR,
      body: JSON.stringify({ kind: "increment", account_id: "ops", delta: 700 }),
    });
    assert.equal(betaInc.status, 200);

    const acmeState = await (await fetch(`${BASE}/v1/shards/acme/state`, { headers: STD_HDR })).json();
    const betaState = await (await fetch(`${BASE}/v1/shards/beta/state`, { headers: STD_B_HDR })).json();
    assert.equal(acmeState.accounts.find((a) => a.id === "ops").balance_cents, 5000);
    assert.equal(betaState.accounts.find((a) => a.id === "ops").balance_cents, 700);
  });

  await test("2. simulate mode works for authenticated read_only callers with zero state or outbox writes", async () => {
    const simRes = await fetch(`${BASE}/v1/shards/acme/transfers?mode=simulate`, {
      method: "POST",
      headers: RO_HDR,
      body: JSON.stringify({ from_account: "ops", to_account: "escrow", amount_cents: 1200, memo: "preview" }),
    });
    assert.equal(simRes.status, 200);
    const simJson = await simRes.json();
    assert.equal(simJson.mode, "simulate");
    assert.equal(simJson.patch.from_balance_cents, 3800);
    assert.equal(simJson.effects.length, 1);

    const acmeState = await (await fetch(`${BASE}/v1/shards/acme/state`, { headers: STD_HDR })).json();
    assert.equal(acmeState.accounts.find((a) => a.id === "ops").balance_cents, 5000);
    assert.equal(acmeState.pending_outbox_count, 1); // only the prior increment effect

    // Monotonic dry_run=true overrides X-BloodWorker-Mode: commit and body mode: "commit"
    const monoRes = await fetch(`${BASE}/v1/shards/acme/mutate?dry_run=true`, {
      method: "POST",
      headers: { ...STD_HDR, "X-BloodWorker-Mode": "commit" },
      body: JSON.stringify({ kind: "increment", account_id: "ops", delta: 999, mode: "commit" }),
    });
    assert.equal(monoRes.status, 200);
    assert.equal((await monoRes.json()).mode, "simulate");
    const afterMono = await (await fetch(`${BASE}/v1/shards/acme/state`, { headers: STD_HDR })).json();
    assert.equal(afterMono.accounts.find((a) => a.id === "ops").balance_cents, 5000);

    // Duplicate & percent-encoded dry_run query params stay strictly monotonic
    const pctDryRes = await fetch(`${BASE}/v1/shards/acme/mutate?dry_run=false&dry_run=%74rue`, {
      method: "POST",
      headers: { ...STD_HDR, "X-BloodWorker-Mode": "commit" },
      body: JSON.stringify({ kind: "increment", account_id: "ops", delta: 555, mode: "commit" }),
    });
    assert.equal(pctDryRes.status, 200);
    assert.equal((await pctDryRes.json()).mode, "simulate");
    const afterPctDry = await (await fetch(`${BASE}/v1/shards/acme/state`, { headers: STD_HDR })).json();
    assert.equal(afterPctDry.accounts.find((a) => a.id === "ops").balance_cents, 5000);

    // Input validation hardening checks
    const badIdem = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: { ...STD_HDR, "Idempotency-Key": "bad key with spaces!" },
      body: JSON.stringify({ kind: "increment", account_id: "ops", delta: 1 }),
    });
    assert.equal(badIdem.status, 400);
    assert.equal((await badIdem.json()).code, "INVALID_IDEMPOTENCY_KEY");

    const badTtlStr = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: { ...STD_HDR, "X-BloodWorker-Mode": "stage", "X-BloodWorker-Stage-Ttl-Ms": "abc" },
      body: JSON.stringify({ kind: "increment", account_id: "ops", delta: 1 }),
    });
    assert.equal(badTtlStr.status, 422);
    assert.equal((await badTtlStr.json()).code, "INVALID_STAGE_TTL");

    const badTtlRange = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: { ...STD_HDR, "X-BloodWorker-Mode": "stage", "X-BloodWorker-Stage-Ttl-Ms": "50" },
      body: JSON.stringify({ kind: "increment", account_id: "ops", delta: 1 }),
    });
    assert.equal(badTtlRange.status, 422);
    assert.equal((await badTtlRange.json()).code, "INVALID_STAGE_TTL");
  });

  let committedMutId = "";
  await test("3. stage -> commit lifecycle: HMAC commit_token, conflict locking, approval gating, atomic outbox", async () => {
    // Stage transfer as Admin (no approval token required during stage)
    const stageRes = await fetch(`${BASE}/v1/shards/acme/transfers`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-BloodWorker-Mode": "stage", "X-BloodWorker-Stage-Ttl-Ms": "30000" },
      body: JSON.stringify({ from_account: "ops", to_account: "escrow", amount_cents: 2500, memo: "inv-42" }),
    });
    assert.equal(stageRes.status, 202);
    const stage = await stageRes.json();
    assert.ok(stage.stage_id.startsWith("stg_"));
    assert.ok(stage.commit_token.startsWith("stgv1."));

    // Conflicting stage on overlapping account fails with 409 STAGE_LEASE_CONFLICT
    const conflictStage = await fetch(`${BASE}/v1/shards/acme/transfers`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-BloodWorker-Mode": "stage" },
      body: JSON.stringify({ from_account: "ops", to_account: "other", amount_cents: 100 }),
    });
    assert.equal(conflictStage.status, 409);
    assert.equal((await conflictStage.json()).code, "STAGE_LEASE_CONFLICT");

    // Conflicting direct commit on overlapping account fails with 409 STAGE_LEASE_CONFLICT
    const directBody = JSON.stringify({ kind: "decrement_bounded", account_id: "ops", delta: 100, min_value: 0 });
    const conflictDirect = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: directBody,
    });
    assert.equal(conflictDirect.status, 409);
    assert.equal((await conflictDirect.json()).code, "STAGE_LEASE_CONFLICT");

    // Cross-shard URL mismatch fails with 404 INVALID_MUTATION_ID
    const crossShard = await fetch(`${BASE}/v1/shards/beta/_mutations/${stage.stage_id}/commit`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Commit-Token": stage.commit_token },
      body: "{}",
    });
    assert.equal(crossShard.status, 404);
    assert.equal((await crossShard.json()).code, "INVALID_MUTATION_ID");

    // Commit with wrong principal fails 403
    const wrongPrincipal = await fetch(`${BASE}${stage.commit_url}`, {
      method: "POST",
      headers: { ...STD_HDR, "X-Commit-Token": stage.commit_token },
      body: "{}",
    });
    assert.equal(wrongPrincipal.status, 403);

    // Commit with tampered commit_token fails 403
    const badTok = await fetch(`${BASE}${stage.commit_url}`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Commit-Token": "stgv1." + "00".repeat(32) },
      body: "{}",
    });
    assert.equal(badTok.status, 403);

    // Commit with valid commit_token but missing X-Approval-Token fails 403 MISSING_APPROVAL_TOKEN
    const noApproval = await fetch(`${BASE}${stage.commit_url}`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Commit-Token": stage.commit_token },
      body: "{}",
    });
    assert.equal(noApproval.status, 403);
    assert.equal((await noApproval.json()).code, "MISSING_APPROVAL_TOKEN");

    // Commit with valid commit_token + dry_run=true rejected with 409 DRY_RUN_UNSUPPORTED (zero mutation)
    const dryCommit = await fetch(`${BASE}${stage.commit_url}?dry_run=true`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Commit-Token": stage.commit_token },
      body: "{}",
    });
    assert.equal(dryCommit.status, 409);
    assert.equal((await dryCommit.json()).code, "DRY_RUN_UNSUPPORTED");

    // Outbox drain with X-BloodWorker-Dry-Run: 1 rejected with 409 DRY_RUN_UNSUPPORTED
    const dryDrain = await fetch(`${BASE}/v1/shards/acme/_mutations/outbox/drain`, {
      method: "POST",
      headers: { ...STD_HDR, "X-BloodWorker-Dry-Run": "1" },
    });
    assert.equal(dryDrain.status, 409);
    assert.equal((await dryDrain.json()).code, "DRY_RUN_UNSUPPORTED");

    // Commit with valid commit_token + action-bound X-Approval-Token succeeds atomically!
    const commitBody = "{}";
    const apTok = signApproval("dev_admin", "POST", stage.commit_url, commitBody);
    const commitRes = await fetch(`${BASE}${stage.commit_url}`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Commit-Token": stage.commit_token, "X-Approval-Token": apTok },
      body: commitBody,
    });
    assert.equal(commitRes.status, 200);
    const committed = await commitRes.json();
    assert.equal(committed.effects_queued, 1);
    committedMutId = committed.mutation_id;

    const acmeState = await (await fetch(`${BASE}/v1/shards/acme/state`, { headers: STD_HDR })).json();
    assert.equal(acmeState.accounts.find((a) => a.id === "ops").balance_cents, 2500);
    assert.equal(acmeState.accounts.find((a) => a.id === "escrow").balance_cents, 2500);
    assert.equal(acmeState.active_stages.length, 0);
  });

  await test("4. stage -> abort releases lease immediately so subsequent mutation succeeds", async () => {
    const stageRes = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: { ...STD_HDR, "X-BloodWorker-Mode": "stage" },
      body: JSON.stringify({ kind: "increment", account_id: "ops", delta: 100 }),
    });
    assert.equal(stageRes.status, 202);
    const stage = await stageRes.json();

    const abortRes = await fetch(`${BASE}${stage.abort_url}`, {
      method: "POST",
      headers: { ...STD_HDR, "X-Commit-Token": stage.commit_token },
    });
    assert.equal(abortRes.status, 200);
    assert.equal((await abortRes.json()).aborted, true);

    const incAfter = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "increment", account_id: "ops", delta: 100 }),
    });
    assert.equal(incAfter.status, 200);
  });

  await test("5. stage TTL expiry returns 410 STAGE_LEASE_EXPIRED and releases lock", async () => {
    const stageRes = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: { ...STD_HDR, "X-BloodWorker-Mode": "stage", "X-BloodWorker-Stage-Ttl-Ms": "1000" },
      body: JSON.stringify({ kind: "increment", account_id: "temp_lock", delta: 50 }),
    });
    assert.equal(stageRes.status, 202);
    const stage = await stageRes.json();

    await new Promise((r) => setTimeout(r, 1250));

    const lateCommit = await fetch(`${BASE}${stage.commit_url}`, {
      method: "POST",
      headers: { ...STD_HDR, "X-Commit-Token": stage.commit_token },
      body: "{}",
    });
    assert.equal(lateCommit.status, 410);
    assert.equal((await lateCommit.json()).code, "STAGE_LEASE_EXPIRED");

    const nowUnlocked = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "increment", account_id: "temp_lock", delta: 50 }),
    });
    assert.equal(nowUnlocked.status, 200);
  });

  await test("6. POST /_mutations/{id}/undo restores balances, rejects double-undo (409) & enforces auth", async () => {
    const undoPath = `/_mutations/${committedMutId}/undo`;
    const undoBody = "{}";
    // Standard caller cannot undo admin transfer
    const denied = await fetch(`${BASE}${undoPath}`, {
      method: "POST",
      headers: STD_HDR,
      body: undoBody,
    });
    assert.equal(denied.status, 403);

    const apTok = signApproval("dev_admin", "POST", undoPath, undoBody);
    const undoRes = await fetch(`${BASE}${undoPath}`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Approval-Token": apTok },
      body: undoBody,
    });
    assert.equal(undoRes.status, 200);
    const undone = await undoRes.json();
    assert.equal(undone.mode, "undo");

    const acmeState = await (await fetch(`${BASE}/v1/shards/acme/state`, { headers: STD_HDR })).json();
    assert.equal(acmeState.accounts.find((a) => a.id === "ops").balance_cents, 5100);
    assert.equal(acmeState.accounts.find((a) => a.id === "escrow").balance_cents, 0);

    // Double-undo rejected with 409 ALREADY_UNDONE
    const dupUndo = await fetch(`${BASE}${undoPath}`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Approval-Token": apTok },
      body: undoBody,
    });
    assert.equal(dupUndo.status, 409);
    assert.equal((await dupUndo.json()).code, "ALREADY_UNDONE");

    // Undo fails with 409 UNDO_CONFLICT when recipient funds were already spent
    const txBody = JSON.stringify({ from_account: "ops", to_account: "spend_test", amount_cents: 1000 });
    const txAp = signApproval("dev_admin", "POST", "/v1/shards/acme/transfers", txBody);
    const tx1 = await (await fetch(`${BASE}/v1/shards/acme/transfers`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Approval-Token": txAp },
      body: txBody,
    })).json();
    const drainRes = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "decrement_bounded", account_id: "spend_test", delta: 900, min_value: 0 }),
    });
    assert.equal(drainRes.status, 200);
    const undoSpentPath = `/_mutations/${tx1.mutation_id}/undo`;
    const undoSpentAp = signApproval("dev_admin", "POST", undoSpentPath, "{}");
    const undoSpent = await fetch(`${BASE}${undoSpentPath}`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Approval-Token": undoSpentAp },
      body: "{}",
    });
    assert.equal(undoSpent.status, 409);
    assert.equal((await undoSpent.json()).code, "UNDO_CONFLICT");
  });

  await test("7. Causal concurrency (If-Match / expected_version) returns Self-Healing 409 VERSION_CONFLICT with RFC 6902 rebase_patch", async () => {
    const put1 = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "put_entity", entity_id: "doc_1", title: "Spec v1", status: "draft", count: 1 }),
    });
    assert.equal(put1.status, 200);

    // Concurrent patch #1 advances version 1 -> 2
    const p1 = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: { ...STD_HDR, "If-Match": '"1"' },
      body: JSON.stringify({ kind: "patch_entity", entity_id: "doc_1", title: "Spec v2" }),
    });
    assert.equal(p1.status, 200);

    // Stale patch #2 with If-Match: "1" gets Self-Healing 409 VERSION_CONFLICT with rebase_patch
    const stale = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: { ...STD_HDR, "If-Match": '"1"' },
      body: JSON.stringify({ kind: "patch_entity", entity_id: "doc_1", title: "Spec v2-alt" }),
    });
    assert.equal(stale.status, 409);
    const staleJson = await stale.json();
    assert.equal(staleJson.code, "VERSION_CONFLICT");
    assert.equal(staleJson.current_version, 2);
    assert.equal(staleJson.rebase_patch[0].path, "/expected_version");
    assert.equal(staleJson.rebase_patch[0].value, 2);

    // Rebase using suggested version succeeds on retry #1
    const rebased = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: { ...STD_HDR, "If-Match": `"${staleJson.rebase_patch[0].value}"` },
      body: JSON.stringify({ kind: "patch_entity", entity_id: "doc_1", title: "Spec v3-rebased" }),
    });
    assert.equal(rebased.status, 200);

    // Strict If-Match validation & conflict checks
    const badIfMatch = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: { ...STD_HDR, "If-Match": '"not-a-version"' },
      body: JSON.stringify({ kind: "patch_entity", entity_id: "doc_1", title: "Bad" }),
    });
    assert.equal(badIfMatch.status, 400);
    assert.equal((await badIfMatch.json()).code, "INVALID_IF_MATCH");

    const nullOverride = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: { ...STD_HDR, "If-Match": '"3"' },
      body: JSON.stringify({ kind: "patch_entity", entity_id: "doc_1", title: "Null", expected_version: null }),
    });
    assert.equal(nullOverride.status, 409);
    assert.equal((await nullOverride.json()).code, "VERSION_PRECONDITION_CONFLICT");

    const mismatchExp = await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: { ...STD_HDR, "If-Match": '"3"' },
      body: JSON.stringify({ kind: "patch_entity", entity_id: "doc_1", title: "Mismatch", expected_version: 99 }),
    });
    assert.equal(mismatchExp.status, 409);
    assert.equal((await mismatchExp.json()).code, "VERSION_PRECONDITION_CONFLICT");

    // Undoing earlier put_entity (v1) after intervening patches (v3) fails with 409 UNDO_CONFLICT
    const put1Json = await put1.json();
    const staleUndo = await fetch(`${BASE}${put1Json.undo_url}`, {
      method: "POST",
      headers: STD_HDR,
      body: "{}",
    });
    assert.equal(staleUndo.status, 409);
    assert.equal((await staleUndo.json()).code, "UNDO_CONFLICT");

    // Live E2E ABA #1 & #2 via monotonic entity tombstones
    const abaCreate1 = await (await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "put_entity", entity_id: "aba_doc", title: "orig" }),
    })).json();
    assert.equal(abaCreate1.version, 1);

    const abaDel1 = await (await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "delete_entity", entity_id: "aba_doc" }),
    })).json();
    assert.equal(abaDel1.version, 2);

    const abaCreate2 = await (await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "put_entity", entity_id: "aba_doc", title: "replacement" }),
    })).json();
    assert.equal(abaCreate2.version, 3);

    // Undo original create (expects v1, sees v3) -> 409 UNDO_CONFLICT, replacement preserved!
    const abaUndo1 = await fetch(`${BASE}${abaCreate1.undo_url}`, { method: "POST", headers: STD_HDR, body: "{}" });
    assert.equal(abaUndo1.status, 409);
    assert.equal((await abaUndo1.json()).code, "UNDO_CONFLICT");
    let stAfterAba1 = await (await fetch(`${BASE}/v1/shards/acme/state`, { headers: STD_HDR })).json();
    assert.equal(stAfterAba1.entities.find((e) => e.id === "aba_doc")?.title, "replacement");

    // Delete again (v4) -> undo earlier delete (expects tombstone v2, sees v4) -> 409 UNDO_CONFLICT!
    const abaDel2 = await (await fetch(`${BASE}/v1/shards/acme/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "delete_entity", entity_id: "aba_doc" }),
    })).json();
    assert.equal(abaDel2.version, 4);

    const abaUndo2 = await fetch(`${BASE}${abaDel1.undo_url}`, { method: "POST", headers: STD_HDR, body: "{}" });
    assert.equal(abaUndo2.status, 409);
    assert.equal((await abaUndo2.json()).code, "UNDO_CONFLICT");
    const stAfterAba2 = await (await fetch(`${BASE}/v1/shards/acme/state`, { headers: STD_HDR })).json();
    assert.equal(stAfterAba2.entities.find((e) => e.id === "aba_doc"), undefined);
  });

  await test("8. Commutative deltas under 10-req concurrent burst have zero lost updates + enforce bounded floor (409)", async () => {
    const burst = await Promise.all(
      Array.from({ length: 10 }, () =>
        fetch(`${BASE}/v1/shards/gamma/mutate`, {
          method: "POST",
          headers: STD_HDR,
          body: JSON.stringify({ kind: "increment", account_id: "counter", delta: 10 }),
        })
      )
    );
    assert.ok(burst.every((r) => r.status === 200));
    const gState = await (await fetch(`${BASE}/v1/shards/gamma/state`, { headers: STD_HDR })).json();
    assert.equal(gState.accounts.find((a) => a.id === "counter").balance_cents, 100);

    const floorErr = await fetch(`${BASE}/v1/shards/gamma/mutate`, {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ kind: "decrement_bounded", account_id: "counter", delta: 150, min_value: 0 }),
    });
    assert.equal(floorErr.status, 409);
    assert.equal((await floorErr.json()).code, "BOUND_VIOLATION");
  });

  await test("9. Atomic outbox drain (local_sink_stub) is idempotent and full state + mutation log + active stage survive workerd restart", async () => {
    // Stage an active lease on gamma before restart
    const preStage = await (await fetch(`${BASE}/v1/shards/gamma/mutate`, {
      method: "POST",
      headers: { ...STD_HDR, "X-BloodWorker-Mode": "stage", "X-BloodWorker-Stage-Ttl-Ms": "30000" },
      body: JSON.stringify({ kind: "increment", account_id: "held_acct", delta: 77 }),
    })).json();
    assert.ok(preStage.stage_id);

    // Drain outbox twice (second drain must deliver 0 duplicates; DO alarm may already have drained some)
    const drain1 = await (await fetch(`${BASE}/v1/shards/gamma/_mutations/outbox/drain`, { method: "POST", headers: STD_HDR })).json();
    assert.equal(drain1.delivery_mode, "local_sink_stub");
    assert.equal(drain1.total_deliveries, 10);
    const drain2 = await (await fetch(`${BASE}/v1/shards/gamma/_mutations/outbox/drain`, { method: "POST", headers: STD_HDR })).json();
    assert.equal(drain2.drained, 0);
    assert.equal(drain2.total_deliveries, 10);

    // Restart workerd cleanly
    await stopProc(coreProc);
    ({ proc: coreProc, logs: coreLogs } = startWorker(rootDir, path.join(rootDir, "wrangler.toml"), PORT, corePersist));
    await waitForReady(`${BASE}/health`, 25_000, coreLogs);

    const gAfter = await (await fetch(`${BASE}/v1/shards/gamma/state`, { headers: STD_HDR })).json();
    assert.equal(gAfter.accounts.find((a) => a.id === "counter").balance_cents, 100);
    assert.equal(gAfter.active_stages.length, 1);
    assert.equal(gAfter.active_stages[0].stage_id, preStage.stage_id);

    const logAfter = await (await fetch(`${BASE}/v1/shards/gamma/_mutations/log`, { headers: STD_HDR })).json();
    assert.equal(logAfter.entries.length, 10);
    const obAfter = await (await fetch(`${BASE}/v1/shards/gamma/_mutations/outbox`, { headers: STD_HDR })).json();
    assert.equal(obAfter.delivery_mode, "local_sink_stub");
    assert.equal(obAfter.deliveries.length, 10);
  });

  await stopProc(coreProc);
  coreProc = null;

  await test("10. Printed `bloodworker print ledger` runs live sharded SQLite DO simulate -> stage -> commit -> undo on workerd (<150KB gzip WASM)", async () => {
    const ledgerDir = path.join(tmpRoot, "printed-ledger");
    execFileSync("node", [BLOODWORKER_BIN, "print", "ledger", ledgerDir, "--name", "billing-ledger", "--shard", "tenant_id"], {
      encoding: "utf8",
    });
    const verifyLedger = JSON.parse(execFileSync("node", [BLOODWORKER_BIN, "verify", ledgerDir], { encoding: "utf8" }));
    assert.equal(verifyLedger.ok, true);
    assert.equal(verifyLedger.wasm.withinBudget, true);
    assert.ok(verifyLedger.wasm.gzipBytes < 150 * 1024);

    const ledgerOutDir = path.join(ledgerDir, ".bw/billing-ledger");
    ({ proc: ledgerProc, logs: ledgerLogs } = startWorker(ledgerOutDir, path.join(ledgerOutDir, "wrangler.jsonc"), LEDGER_PORT, ledgerPersist));
    await waitForReady(`${LEDGER_BASE}/health`, 25_000, ledgerLogs);

    // Seed two isolated tenant shards: acme & beta
    assert.equal(
      (await fetch(`${LEDGER_BASE}/v1/tenants/acme/accounts/ops/credit`, {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ amount_cents: 4000 }),
      })).status,
      200
    );
    assert.equal(
      (await fetch(`${LEDGER_BASE}/v1/tenants/beta/accounts/ops/credit`, {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ amount_cents: 900 }),
      })).status,
      200
    );

    // Unauthenticated & cross-tenant reads rejected on printed ledger
    assert.equal((await fetch(`${LEDGER_BASE}/v1/tenants/acme/accounts/ops`)).status, 401);
    assert.equal((await fetch(`${LEDGER_BASE}/v1/tenants/acme/accounts/ops`, { headers: STD_B_HDR })).status, 403);

    // Simulate transfer on acme (zero state change)
    const sim = await (await fetch(`${LEDGER_BASE}/v1/tenants/acme/transfers?mode=simulate`, {
      method: "POST",
      headers: RO_HDR,
      body: JSON.stringify({ from_account: "ops", to_account: "escrow", amount_cents: 1500 }),
    })).json();
    assert.equal(sim.projected_from_balance, 2500);

    // Stage -> Commit -> Verify isolation -> Undo
    const stg = await (await fetch(`${LEDGER_BASE}/v1/tenants/acme/transfers`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-BloodWorker-Mode": "stage" },
      body: JSON.stringify({ from_account: "ops", to_account: "escrow", amount_cents: 1500, memo: "ledger-v04" }),
    })).json();
    assert.ok(stg.commit_token.startsWith("stgv1."));

    const commitAp = signApproval("dev_admin", "POST", stg.commit_url, "{}");
    const committed = await (await fetch(`${LEDGER_BASE}${stg.commit_url}`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Commit-Token": stg.commit_token, "X-Approval-Token": commitAp },
      body: "{}",
    })).json();
    assert.equal(committed.from_balance_cents, 2500);
    assert.equal(committed.to_balance_cents, 1500);

    const acmeAcct = await (await fetch(`${LEDGER_BASE}/v1/tenants/acme/accounts/ops`, { headers: STD_HDR })).json();
    const betaAcct = await (await fetch(`${LEDGER_BASE}/v1/tenants/beta/accounts/ops`, { headers: STD_B_HDR })).json();
    assert.equal(acmeAcct.balance_cents, 2500);
    assert.equal(betaAcct.balance_cents, 900);

    const undoAp = signApproval("dev_admin", "POST", committed.undo_url, "{}");
    const undone = await (await fetch(`${LEDGER_BASE}${committed.undo_url}`, {
      method: "POST",
      headers: { ...ADMIN_HDR, "X-Approval-Token": undoAp },
      body: "{}",
    })).json();
    assert.equal(undone.from_balance_cents, 4000);
    assert.equal(undone.to_balance_cents, 0);

    // Drain outbox on acme shard (local_sink_stub, status === 'local_stub', never 'delivered')
    const ob = await (await fetch(`${LEDGER_BASE}/v1/tenants/acme/_mutations/outbox/drain`, { method: "POST", headers: STD_HDR })).json();
    assert.equal(ob.delivery_mode, "local_sink_stub");
    assert.ok(ob.drained >= 1);
    const obState = await (await fetch(`${LEDGER_BASE}/v1/tenants/acme/_mutations/outbox`, { headers: STD_HDR })).json();
    assert.equal(obState.delivery_mode, "local_sink_stub");
    assert.ok(obState.outbox.length >= 1);
    assert.ok(obState.outbox.every((r) => r.status === "local_stub"));
  });

  await stopProc(ledgerProc);
  ledgerProc = null;

  await test("11. External BLOODWORKER_OUTBOX_WEBHOOK_URL delivers HMAC-signed events only on HTTP 2xx, retries failures, claims per-event & reclaims crashed in_flight claims", async () => {
    const received = [];
    let attemptNum = 0;
    let stallCrash = false;
    let slowFirstMulti = false;
    let releaseStall = null;
    const webhookSecret = "outbox_test_hmac_secret";
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        attemptNum++;
        received.push({
          body,
          sig: req.headers["x-bloodworker-outbox-signature"],
          idem: req.headers["idempotency-key"],
        });
        if (stallCrash) {
          stallCrash = false;
          // Hold response open while DO gets killed mid-flight
          releaseStall = () => {
            try {
              res.writeHead(500);
              res.end("stalled");
            } catch {}
          };
          return;
        }
        if (slowFirstMulti) {
          slowFirstMulti = false;
          setTimeout(() => {
            res.writeHead(200);
            res.end("slow-ok");
          }, 550);
          return;
        }
        if (attemptNum === 1) {
          res.writeHead(500);
          res.end("transient error");
        } else {
          res.writeHead(200);
          res.end("ok");
        }
      });
    });
    await new Promise((r) => srv.listen(WEBHOOK_TEST_PORT, "127.0.0.1", r));
    const whPersist = path.join(tmpRoot, "persist-wh");
    fs.mkdirSync(whPersist, { recursive: true });
    let whProc = null;
    try {
      const whVars = [
        `BLOODWORKER_OUTBOX_WEBHOOK_URL:http://127.0.0.1:${WEBHOOK_TEST_PORT}/hook`,
        `BLOODWORKER_OUTBOX_WEBHOOK_SECRET:${webhookSecret}`,
        "BLOODWORKER_OUTBOX_CLAIM_TIMEOUT_MS:400",
      ];
      ({ proc: whProc, logs: coreLogs } = startWorker(
        rootDir,
        path.join(rootDir, "wrangler.toml"),
        PORT,
        whPersist,
        whVars
      ));
      await waitForReady(`${BASE}/health`, 25_000, coreLogs);

      const mutRes = await fetch(`${BASE}/v1/shards/whshard/mutate`, {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ kind: "increment", account_id: "acct1", delta: 42 }),
      });
      assert.equal(mutRes.status, 200);

      // First drain hits HTTP 500 -> stays pending with last_error recorded (NOT delivered)
      const d1 = await (await fetch(`${BASE}/v1/shards/whshard/_mutations/outbox/drain`, { method: "POST", headers: STD_HDR })).json();
      assert.equal(d1.delivery_mode, "webhook");
      assert.equal(d1.drained + d1.failed, 1);

      // Wait briefly for backoff & automatic alarm retry -> succeeds with HTTP 200 and valid HMAC signature
      const deadline = Date.now() + 5000;
      let obJson = null;
      while (Date.now() < deadline) {
        obJson = await (await fetch(`${BASE}/v1/shards/whshard/_mutations/outbox`, { headers: STD_HDR })).json();
        if (obJson.deliveries.length === 1) break;
        await new Promise((r) => setTimeout(r, 200));
        await fetch(`${BASE}/v1/shards/whshard/_mutations/outbox/drain`, { method: "POST", headers: STD_HDR });
      }
      assert.equal(obJson.delivery_mode, "webhook");
      assert.equal(obJson.deliveries.length, 1);
      assert.equal(obJson.outbox[0].status, "delivered");
      assert.ok(received.length >= 2);
      const last = received[received.length - 1];
      const expectedSig =
        "v1=" +
        crypto.createHmac("sha256", webhookSecret).update(`${last.idem}\n${last.body}`).digest("hex");
      assert.equal(last.sig, expectedSig);

      // Mid-flight crash recovery: stall webhook during claim, kill workerd, restart after claim lease expires
      const countBeforeCrash = received.length;
      stallCrash = true;
      const mut2 = await fetch(`${BASE}/v1/shards/whcrash/mutate`, {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ kind: "increment", account_id: "acct2", delta: 7 }),
      });
      assert.equal(mut2.status, 200);
      // Fire drain without awaiting completion so it claims as in_flight and blocks on HTTP
      fetch(`${BASE}/v1/shards/whcrash/_mutations/outbox/drain`, { method: "POST", headers: STD_HDR }).catch(() => {});
      const waitHit = Date.now() + 3000;
      while (received.length === countBeforeCrash && Date.now() < waitHit) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(received.length > countBeforeCrash, "Expected stalled webhook hit");
      const firstCrashIdem = received[received.length - 1].idem;

      // Kill workerd mid-flight, release stalled socket, wait past 400ms claim lease, restart
      await stopProc(whProc);
      whProc = null;
      if (releaseStall) releaseStall();
      await new Promise((r) => setTimeout(r, 550));
      ({ proc: whProc, logs: coreLogs } = startWorker(
        rootDir,
        path.join(rootDir, "wrangler.toml"),
        PORT,
        whPersist,
        whVars
      ));
      await waitForReady(`${BASE}/health`, 25_000, coreLogs);

      // Startup/alarm/drain reclaims expired in_flight row and redelivers with identical Idempotency-Key
      const crashDeadline = Date.now() + 5000;
      let crashOb = null;
      while (Date.now() < crashDeadline) {
        crashOb = await (await fetch(`${BASE}/v1/shards/whcrash/_mutations/outbox`, { headers: STD_HDR })).json();
        if (crashOb.deliveries.length === 1) break;
        await fetch(`${BASE}/v1/shards/whcrash/_mutations/outbox/drain`, { method: "POST", headers: STD_HDR });
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.equal(crashOb.deliveries.length, 1);
      assert.equal(crashOb.outbox[0].status, "delivered");
      assert.equal(received[received.length - 1].idem, firstCrashIdem);

      // Per-event claim regression: slow event #1 (> 400ms claim timeout) must NOT prematurely consume event #2's attempts
      slowFirstMulti = true;
      assert.equal((await fetch(`${BASE}/v1/shards/whmulti/mutate`, { method: "POST", headers: STD_HDR, body: JSON.stringify({ kind: "increment", account_id: "m1", delta: 1 }) })).status, 200);
      assert.equal((await fetch(`${BASE}/v1/shards/whmulti/mutate`, { method: "POST", headers: STD_HDR, body: JSON.stringify({ kind: "increment", account_id: "m2", delta: 2 }) })).status, 200);
      const multiDrain = await (await fetch(`${BASE}/v1/shards/whmulti/_mutations/outbox/drain`, { method: "POST", headers: STD_HDR })).json();
      assert.equal(multiDrain.delivery_mode, "webhook");
      assert.equal(multiDrain.total_deliveries, 2);
      const multiOb = await (await fetch(`${BASE}/v1/shards/whmulti/_mutations/outbox`, { headers: STD_HDR })).json();
      assert.equal(multiOb.outbox.length, 2);
      assert.ok(multiOb.outbox.every((r) => r.status === "delivered"));
      assert.equal(multiOb.outbox[1].attempts, 1);

      // Write-Ahead Alarm automatic delivery: ZERO manual /outbox/drain calls!
      const autoRes = await fetch(`${BASE}/v1/shards/whauto/mutate`, {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ kind: "increment", account_id: "auto_acct", delta: 99 }),
      });
      assert.equal(autoRes.status, 200);
      const autoDeadline = Date.now() + 3000;
      let autoOb = null;
      while (Date.now() < autoDeadline) {
        autoOb = await (await fetch(`${BASE}/v1/shards/whauto/_mutations/outbox`, { headers: STD_HDR })).json();
        if (autoOb.deliveries.length === 1) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.equal(autoOb.deliveries.length, 1);
      assert.equal(autoOb.outbox[0].status, "delivered");

      // Stage-only expiry while BLOODWORKER_OUTBOX_WEBHOOK_URL is configured (no outbox rows)
      const whStg = await (await fetch(`${BASE}/v1/shards/whstage/mutate`, {
        method: "POST",
        headers: { ...STD_HDR, "X-BloodWorker-Mode": "stage", "X-BloodWorker-Stage-Ttl-Ms": "1000" },
        body: JSON.stringify({ kind: "increment", account_id: "st_acct", delta: 11 }),
      })).json();
      assert.ok(whStg.stage_id);
      await new Promise((r) => setTimeout(r, 1250));
      const whLate = await fetch(`${BASE}${whStg.commit_url}`, {
        method: "POST",
        headers: { ...STD_HDR, "X-Commit-Token": whStg.commit_token },
        body: "{}",
      });
      assert.equal(whLate.status, 410);
      assert.equal((await whLate.json()).code, "STAGE_LEASE_EXPIRED");
    } finally {
      if (releaseStall) releaseStall();
      await stopProc(whProc);
      await new Promise((r) => srv.close(r));
    }
  });
} catch (err) {
  failed++;
  console.error("Mutations E2E harness error:", err.stack || err.message);
} finally {
  await stopProc(coreProc);
  await stopProc(ledgerProc);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nMutations & Sharded SQLite DO E2E Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
