import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renderInstallSh, renderSkillMd } from "../cli/guides.mjs";
import { buildService, resolveBloodBin } from "../cli/index.mjs";
import { DRIPPY_VERSION } from "../cli/version.mjs";
import { parseBloodSpec } from "../cli/parser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const DRIPPY_BIN = path.join(rootDir, "bin/drippy.mjs");
const PORT = Number(process.env.DRIPPY_CLI_TEST_PORT || 18799);
const PORT2 = PORT + 1;
const BASE = `http://127.0.0.1:${PORT}`;
const BASE2 = `http://127.0.0.1:${PORT2}`;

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

async function waitForReady(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for printed worker at ${url}`);
}

function startPrintedWorker(outDir, port, persistDir, extraVars = []) {
  const args = [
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
    "--var",
    "DRIPPY_DEV_MODE:true",
  ];
  for (const v of extraVars) args.push("--var", v);
  const proc = spawn("wrangler", args, { cwd: outDir, stdio: ["ignore", "pipe", "pipe"] });
  const logs = [];
  proc.stdout.on("data", (d) => logs.push(d.toString("utf8")));
  proc.stderr.on("data", (d) => logs.push(d.toString("utf8")));
  return { proc, logs };
}

async function stopProc(proc) {
  if (!proc || proc.exitCode !== null) return;
  proc.kill("SIGTERM");
  await new Promise((resolve) => {
    const t = setTimeout(resolve, 4000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "drippy-cli-e2e-"));
let proc1 = null;
let proc2 = null;

try {
  await test("1. drippy guide (list, blood, spec, full, --json) teaches both Blood 0.0.25 and Drippy", async () => {
    const listOut = execFileSync("node", [DRIPPY_BIN, "guide", "list"], { encoding: "utf8" });
    assert.match(listOut, /blood/);
    assert.match(listOut, /spec/);
    assert.match(listOut, /traps/);

    const bloodGuide = execFileSync("node", [DRIPPY_BIN, "guide", "blood"], { encoding: "utf8" });
    assert.match(bloodGuide, /std\.json\.Value\.parse/);
    assert.match(bloodGuide, /@budget/);
    assert.match(bloodGuide, /pkg\/verify/);

    const fullJson = JSON.parse(
      execFileSync("node", [DRIPPY_BIN, "guide", "full", "--json"], { encoding: "utf8" })
    );
    assert.equal(fullJson.ok, true);
    assert.match(fullJson.content, /@drippy\.route/);
    assert.match(fullJson.content, /Five Core Laws/);

    // Verify boolean flag before positional arg works (never swallows topic)
    const flagBeforePos = JSON.parse(
      execFileSync("node", [DRIPPY_BIN, "guide", "--json", "blood"], { encoding: "utf8" })
    );
    assert.equal(flagBeforePos.topic, "blood");
    assert.match(flagBeforePos.content, /std\.json\.Value\.parse/);

    // Verify repo install.sh and skills/bloodworker/SKILL.md stay byte-for-byte synced with cli/guides.mjs
    assert.equal(fs.readFileSync(path.join(rootDir, "install.sh"), "utf8"), renderInstallSh());
    assert.equal(fs.readFileSync(path.join(rootDir, "skills/bloodworker/SKILL.md"), "utf8"), renderSkillMd());
    assert.equal(fs.readFileSync(path.join(rootDir, "skills/drippy/SKILL.md"), "utf8"), renderSkillMd());
  });

  await test("2. install.sh --local --skip-blood --install-skill installs standalone bloodworker binary (+ bw/drippy aliases) & Agent Skill", async () => {
    const fakeHome = path.join(tmpRoot, "fake-home");
    fs.mkdirSync(fakeHome, { recursive: true });
    execFileSync("sh", [path.join(rootDir, "install.sh"), "--local", rootDir, "--skip-blood", "--install-skill"], {
      env: { ...process.env, HOME: fakeHome },
      encoding: "utf8",
    });
    const installedBin = path.join(fakeHome, ".bloodworker/bin/bloodworker");
    const installedBw = path.join(fakeHome, ".bloodworker/bin/bw");
    const installedLegacy = path.join(fakeHome, ".bloodworker/bin/drippy");
    const installedSkill = path.join(fakeHome, ".agents/skills/bloodworker/SKILL.md");
    assert.ok(fs.existsSync(installedBin), "installed ~/.bloodworker/bin/bloodworker missing");
    assert.ok(fs.existsSync(installedBw), "installed ~/.bloodworker/bin/bw missing");
    assert.ok(fs.existsSync(installedLegacy), "installed ~/.bloodworker/bin/drippy compatibility shim missing");
    assert.ok(fs.existsSync(installedSkill), "installed ~/.agents/skills/bloodworker/SKILL.md missing");
    const helpOut = execFileSync(installedBin, ["guide", "list"], {
      env: { ...process.env, HOME: fakeHome },
      encoding: "utf8",
    });
    assert.ok(helpOut.includes(`BloodWorker v${DRIPPY_VERSION}`));

    // Verify @bloodworker.* and @bw.* directives parse identically to @drippy.*
    const bwParsed = parseBloodSpec(
      'namespace bw_smoke\n// @bloodworker.service name="bw-smoke" version="1.0.0"\n// @bw.middleware cors\n/// @bloodworker.route GET /health tier="read_only"\npub fn handle_health(_c: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{\\"ok\\":true}") }\n',
      "service.blood",
      tmpRoot
    );
    assert.equal(bwParsed.name, "bw-smoke");
    assert.equal(bwParsed.routes.length, 1);
    assert.equal(bwParsed.routes[0].pattern, "/health");
  });

  await test("3. BloodSpec parser rejects path traversal assets, invalid directives, duplicate routes/IDs, and bad SQL identifiers", async () => {
    assert.throws(
      () =>
        parseBloodSpec(
          'namespace bad\n// @drippy.service name="bad" assets="../../etc"\n/// @drippy.route GET /h\npub fn h(_c: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }\n',
          "service.blood",
          tmpRoot
        ),
      /escapes service root/
    );
    assert.throws(
      () =>
        parseBloodSpec(
          'namespace bad\n// @drippy.bogus x=1\n/// @drippy.route GET /h\npub fn h(_c: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }\n',
          "service.blood",
          tmpRoot
        ),
      /Unknown directive/
    );
    assert.throws(
      () =>
        parseBloodSpec(
          'namespace bad\n// @drippy.table name="bad;DROP" fields="id:str"\n/// @drippy.route GET /h\npub fn h(_c: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }\n',
          "service.blood",
          tmpRoot
        ),
      /Invalid @drippy\.table name/
    );
    assert.throws(
      () =>
        parseBloodSpec(
          'namespace bad\n/// @drippy.route GET /h\npub fn h1(_c: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }\n/// @drippy.route GET /h\npub fn h2(_c: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }\n',
          "service.blood",
          tmpRoot
        ),
      /Duplicate route/
    );
    assert.throws(
      () =>
        parseBloodSpec(
          'namespace bad\n/// @drippy.route GET /a\npub fn handle_ping(_c: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }\n/// @drippy.route GET /b\npub fn ping(_c: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }\n',
          "service.blood",
          tmpRoot
        ),
      /Duplicate normalized route id/
    );
    assert.throws(
      () =>
        parseBloodSpec(
          'namespace bad\n/// @drippy.route GET /a\n/// @drippy.extract header:Authorization\npub fn a(_c: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }\n',
          "service.blood",
          tmpRoot
        ),
      /header:authorization is forbidden/
    );
    assert.throws(
      () =>
        parseBloodSpec(
          'namespace bad\n/// @drippy.route GET /a\n/// @drippy.extract header:Cookie\npub fn a(_c: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }\n',
          "service.blood",
          tmpRoot
        ),
      /header:cookie is forbidden/
    );

    // Explicit invalid BLOOD_BIN MUST fail fast instead of silently falling back to PATH
    const prevBloodBin = process.env.BLOOD_BIN;
    try {
      process.env.BLOOD_BIN = path.join(tmpRoot, "nonexistent-blood-bin");
      assert.throws(() => resolveBloodBin(), /BLOOD_BIN=.*is not an executable file/);
    } finally {
      if (prevBloodBin === undefined) delete process.env.BLOOD_BIN;
      else process.env.BLOOD_BIN = prevBloodBin;
    }

    // syncServiceMigrations MUST refuse to overwrite auto-generated @drippy.table 0001_init.sql
    const clashSvcDir = path.join(tmpRoot, "mig-clash");
    fs.mkdirSync(path.join(clashSvcDir, "migrations"), { recursive: true });
    fs.writeFileSync(
      path.join(clashSvcDir, "service.blood"),
      'namespace mig_clash\n// @drippy.service name="mig-clash" version="0.1.0"\n// @drippy.table name="items" scope="global" fields="id:str,title:str"\n/// @drippy.route GET /health\npub fn handle_health(_c: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }\n'
    );
    fs.writeFileSync(
      path.join(clashSvcDir, "migrations/0001_init.sql"),
      "CREATE TABLE custom_clobber (id TEXT PRIMARY KEY);\n"
    );
    assert.throws(
      () => buildService(clashSvcDir, { fast: true, quiet: true }),
      /Refusing to overwrite auto-generated 0001_init\.sql with migrations\/0001_init\.sql; put additive migrations in 0002_\*\.sql or later/
    );

    // Services with NO @drippy.table MUST allow user migrations/0001_init.sql cleanly
    const noTblSvcDir = path.join(tmpRoot, "mig-no-table");
    fs.mkdirSync(path.join(noTblSvcDir, "migrations"), { recursive: true });
    fs.writeFileSync(
      path.join(noTblSvcDir, "service.blood"),
      'namespace mig_no_table\n// @drippy.service name="mig-no-table" version="0.1.0"\n/// @drippy.route GET /health\npub fn handle_health(_c: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }\n'
    );
    fs.writeFileSync(
      path.join(noTblSvcDir, "migrations/0001_init.sql"),
      "CREATE TABLE IF NOT EXISTS manual_items (id TEXT PRIMARY KEY);\n"
    );
    const noTblBuilt = buildService(noTblSvcDir, { fast: true, quiet: true });
    const copiedInitSql = fs.readFileSync(path.join(noTblBuilt.outDir, "migrations/0001_init.sql"), "utf8");
    assert.match(copiedInitSql, /CREATE TABLE IF NOT EXISTS manual_items/);
  });

  await test("4. All 5 starter blueprints (api, ledger, webhook-hub, realtime-room, rag-agent) print, verify <150KB gzip WASM, and make honest claims", async () => {
    for (const bp of ["api", "ledger", "webhook-hub", "realtime-room", "rag-agent"]) {
      const dir = path.join(tmpRoot, `bp-${bp}`);
      execFileSync("node", [DRIPPY_BIN, "print", bp, dir, "--name", `test-${bp}`], { encoding: "utf8" });
      const src = fs.readFileSync(path.join(dir, "service.blood"), "utf8");
      if (bp === "api") {
        assert.doesNotMatch(src, /starter_blueprint/);
        assert.match(src, /drippy_db_insert\("items"/);
      }
      if (bp === "ledger") assert.doesNotMatch(src, /"committed":true/);
      if (bp === "webhook-hub") {
        assert.match(src, /verify_hmac="WEBHOOK_SIGNING_SECRET"/);
        assert.doesNotMatch(src, /starter_blueprint/);
        assert.match(src, /drippy_queue_send\("WEBHOOK_INGRESS_Q"/);
      }
      if (bp === "rag-agent") {
        assert.doesNotMatch(src, /starter_blueprint/);
        assert.doesNotMatch(src, /"grounded":true/);
        assert.match(src, /drippy_ai_run\("AI"/);
      }

      const verifyOut = JSON.parse(execFileSync("node", [DRIPPY_BIN, "verify", dir], { encoding: "utf8" }));
      assert.equal(verifyOut.ok, true, `${bp} verify failed`);
      assert.equal(verifyOut.bloodCheck.diagnostics, 0);
      assert.equal(verifyOut.bloodLint.count, 0);
      assert.equal(verifyOut.bloodTest.failed, 0);
      assert.ok(verifyOut.bloodTest.passed >= 3);
      assert.equal(verifyOut.wasm.withinBudget, true);
      assert.ok(verifyOut.wasm.gzipBytes < 150 * 1024);
    }
  });

  // 5. Build, verify, and boot examples/notes-service on REAL Cloudflare workerd (with SQLite DO!)
  const svcCopyDir = path.join(tmpRoot, "notes-service");
  fs.cpSync(path.join(rootDir, "examples/notes-service"), svcCopyDir, { recursive: true });
  const verifyNotes = JSON.parse(execFileSync("node", [DRIPPY_BIN, "verify", svcCopyDir], { encoding: "utf8" }));
  assert.equal(verifyNotes.ok, true);

  const outDir = path.join(svcCopyDir, ".drippy/notes-service");
  const persistDir = path.join(tmpRoot, "persist-notes");
  fs.mkdirSync(persistDir, { recursive: true });

  await test("5. Printed service emits SQLite DO config, SQL migrations, OpenAPI/MCP contracts, and typed TS + Python SDKs", async () => {
    const sql = fs.readFileSync(path.join(outDir, "migrations/0001_init.sql"), "utf8");
    assert.match(sql, /CREATE TABLE IF NOT EXISTS notes/);
    const wranglerCfg = fs.readFileSync(path.join(outDir, "wrangler.jsonc"), "utf8");
    assert.match(wranglerCfg, /DrippyServiceDO/);
    assert.match(wranglerCfg, /new_sqlite_classes/);
    const oa = JSON.parse(fs.readFileSync(path.join(outDir, "contracts/openapi.json"), "utf8"));
    assert.equal(oa.openapi, "3.1.0");
    assert.ok(oa.paths["/v1/orgs/{org_id}/notes/{note_id}"].get);
    const tsSdk = fs.readFileSync(path.join(outDir, "contracts/client.ts"), "utf8");
    assert.match(tsSdk, /export interface CreateNoteInput/);
    assert.match(tsSdk, /export class NotesServiceClient/);
    const pySdk = fs.readFileSync(path.join(outDir, "contracts/client.py"), "utf8");
    assert.match(pySdk, /class _?CreateNoteInput(?:Required)?\(TypedDict/);
    assert.match(pySdk, /class CreateNoteInput\(/);
    assert.match(pySdk, /class NotesServiceClient:/);
  });

  ({ proc: proc1 } = startPrintedWorker(outDir, PORT, persistDir));
  await waitForReady(`${BASE}/health`);

  await test("6. Printed service on workerd: Static Assets, middleware, extractors, 422, SSE, MCP, atomic SQLite DO budgets & durable Idempotency-Key across restart", async () => {
    // A. Static Assets & middleware
    const assetRes = await fetch(`${BASE}/`);
    assert.equal(assetRes.status, 200);
    assert.match(await assetRes.text(), /notes-service \(Drippy Static Asset\)/);

    const healthRes = await fetch(`${BASE}/health`);
    assert.equal(healthRes.status, 200);
    assert.ok(healthRes.headers.get("x-request-id"));
    assert.match(healthRes.headers.get("server-timing") || "", /^drippy;dur=/);
    assert.equal(healthRes.headers.get("access-control-allow-origin"), "*");

    // B. Multi-param path + query (+ space) + header + cookie extractors
    const extRes = await fetch(`${BASE}/v1/orgs/acme/notes/n42?fields=id,+title`, {
      headers: {
        "X-Agent-Format": "compact",
        Cookie: "theme=dark; drippy_session=sess_99",
        "X-Request-Id": "req-custom-123",
      },
    });
    assert.equal(extRes.status, 200);
    assert.equal(extRes.headers.get("x-request-id"), "req-custom-123");
    const extJson = await extRes.json();
    assert.equal(extJson.org_id, "acme");
    assert.equal(extJson.note_id, "n42");
    assert.equal(extJson.fields, "id, title");
    assert.equal(extJson.format, "compact");
    assert.equal(extJson.session, "sess_99");

    // B2. Percent-decoded path parameters (%3A -> :, literal + preserved untouched)
    const pctRes = await fetch(`${BASE}/v1/orgs/org_acme/notes/org_acme%3Adesign+v1`);
    assert.equal(pctRes.status, 200);
    const pctJson = await pctRes.json();
    assert.equal(pctJson.org_id, "org_acme");
    assert.equal(pctJson.note_id, "org_acme:design+v1");

    // C. Safety tier & kernel-intercepted dry_run (handler_invoked: false!)
    const denied = await fetch(`${BASE}/v1/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Blocked", priority: 2 }),
    });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json()).code, "SCOPE_READ_ONLY");

    const encDry = await fetch(`${BASE}/v1/notes?%64ry_run=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Dry run preview", priority: 2 }),
    });
    assert.equal(encDry.status, 200);
    const encDryJson = await encDry.json();
    assert.equal(encDryJson.dry_run, true);
    assert.equal(encDryJson.would_execute, true);
    assert.equal(encDryJson.handler_invoked, false);

    // D. Self-healing 422 with Damerau-Levenshtein key & enum typo healing
    const badVal = await fetch(`${BASE}/v1/notes`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer drippy_dev_std_key" },
      body: JSON.stringify({ title: "x", priority: 99, priorty: 2, status: "in_progres" }),
    });
    assert.equal(badVal.status, 422);
    const badJson = await badVal.json();
    assert.equal(badJson.code, "VALIDATION_ERROR");
    assert.ok(badJson.issues.some((i) => i.code === "unknown_field_typo" && i.message.includes("priority")));
    assert.ok(badJson.issues.some((i) => i.code === "enum_mismatch"));
    assert.match(badJson.repair_patch, /in_progress/);

    // E. Durable SQLite DO Idempotency-Key (stored -> replayed w/ 0 budget -> 409 conflict)
    const idemPayload = JSON.stringify({ title: "Printed service works", priority: 1, status: "open" });
    const okPost = await fetch(`${BASE}/v1/notes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "Idempotency-Key": "note-create-idem-1",
      },
      body: idemPayload,
    });
    assert.equal(okPost.status, 201);
    assert.equal(okPost.headers.get("x-drippy-idempotency"), "stored");
    const budgetAfterFirst = Number(okPost.headers.get("x-drippy-budget-remaining"));
    assert.equal((await okPost.json()).created, true);

    const replayPost = await fetch(`${BASE}/v1/notes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "Idempotency-Key": "note-create-idem-1",
      },
      body: idemPayload,
    });
    assert.equal(replayPost.status, 201);
    assert.equal(replayPost.headers.get("x-drippy-idempotency-replayed"), "true");
    assert.equal(Number(replayPost.headers.get("x-drippy-budget-remaining")), budgetAfterFirst);

    const conflictPost = await fetch(`${BASE}/v1/notes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "Idempotency-Key": "note-create-idem-1",
      },
      body: JSON.stringify({ title: "Different payload!", priority: 2, status: "open" }),
    });
    assert.equal(conflictPost.status, 409);
    assert.equal((await conflictPost.json()).code, "IDEMPOTENCY_KEY_CONFLICT");

    // F. Concurrent bursts:
    //    (1) 8 concurrent edge-ro GET requests verifying in-isolate fast-path decrements (beforeBurst - 9)
    //    (2) 6 concurrent mutating POST /v1/notes hitting DrippyServiceDO SQLite directly, verifying atomic zero-race
    //        SQLite DO budget decrements (budgetAfterDoBurst === budgetAfterFirst - 6 * 3)
    const beforeBurst = Number((await fetch(`${BASE}/v1/orgs/acme/notes/n42`, { headers: { Authorization: "Bearer drippy_dev_std_key" } })).headers.get("x-drippy-budget-remaining"));
    const burstResponses = await Promise.all(
      Array.from({ length: 8 }, () =>
        fetch(`${BASE}/v1/orgs/acme/notes/n42`, { headers: { Authorization: "Bearer drippy_dev_std_key" } })
      )
    );
    assert.ok(burstResponses.every((r) => r.status === 200));
    assert.ok(burstResponses.every((r) => r.headers.get("x-drippy-exec") === "edge-ro"));
    const afterBurst = Number((await fetch(`${BASE}/v1/orgs/acme/notes/n42`, { headers: { Authorization: "Bearer drippy_dev_std_key" } })).headers.get("x-drippy-budget-remaining"));
    assert.equal(afterBurst, beforeBurst - 9, "Concurrent edge-ro burst lost budget decrements!");

    const postNoteCost = 3;
    const doBurstCount = 6;
    const doBurstResponses = await Promise.all(
      Array.from({ length: doBurstCount }, (_, i) =>
        fetch(`${BASE}/v1/notes`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer drippy_dev_std_key",
          },
          body: JSON.stringify({
            title: `Concurrent DO burst note ${i + 1}`,
            priority: (i % 5) + 1,
            status: "open",
          }),
        })
      )
    );
    assert.ok(doBurstResponses.every((r) => r.status === 201), "Concurrent DO burst POST /v1/notes failed!");
    assert.ok(
      doBurstResponses.every((r) => r.headers.get("x-drippy-exec") !== "edge-ro"),
      "Mutating POST /v1/notes must execute on DrippyServiceDO SQLite, not edge-ro!"
    );
    const doBurstBodies = await Promise.all(doBurstResponses.map((r) => r.json()));
    assert.ok(doBurstBodies.every((b) => b.created === true && b.persisted === true));
    const doBurstBudgets = doBurstResponses.map((r) => Number(r.headers.get("x-drippy-budget-remaining")));
    const expectedBudgetAfterDoBurst = budgetAfterFirst - doBurstCount * postNoteCost;
    assert.ok(
      doBurstBudgets.every((b) => b >= expectedBudgetAfterDoBurst && b <= budgetAfterFirst - postNoteCost),
      `Concurrent DO burst budgets out of expected atomic range [${expectedBudgetAfterDoBurst}..${budgetAfterFirst - postNoteCost}]: ${JSON.stringify(doBurstBudgets)}`
    );
    assert.equal(
      Math.min(...doBurstBudgets),
      expectedBudgetAfterDoBurst,
      "Concurrent SQLite DO burst lost atomic budget decrements!"
    );
    // Read settled SQLite DO budget via zero-cost idempotent replay (confirms exact persisted DO balance before restart)
    const afterDoBurstProbe = await fetch(`${BASE}/v1/notes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "Idempotency-Key": "note-create-idem-1",
      },
      body: idemPayload,
    });
    assert.equal(afterDoBurstProbe.status, 201);
    assert.equal(afterDoBurstProbe.headers.get("x-drippy-idempotency-replayed"), "true");
    const budgetAfterDoBurst = Number(afterDoBurstProbe.headers.get("x-drippy-budget-remaining"));
    assert.equal(
      budgetAfterDoBurst,
      expectedBudgetAfterDoBurst,
      "SQLite DO budget after concurrent burst mismatch!"
    );

    // G. SSE, typo-healing 404, 405, MCP (202 notif, tools/call, resources/read, traversal rejection), router bench
    const sseRes = await fetch(`${BASE}/v1/events/stream?topic=alerts`);
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get("content-type") || "", /^text\/event-stream/);
    assert.equal(sseRes.headers.get("x-accel-buffering"), "no");
    assert.match(await sseRes.text(), /"topic":"alerts"/);

    assert.equal((await fetch(`${BASE}/v1/nots`)).status, 404);
    assert.equal((await fetch(`${BASE}/health`, { method: "DELETE" })).status, 405);

    const mcpNotif = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    assert.equal(mcpNotif.status, 202);
    assert.equal(await mcpNotif.text(), "");

    const mcpCall = await (
      await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Agent-Format": "compact",
          Cookie: "drippy_session=mcp_sess_42",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 7,
          method: "tools/call",
          params: {
            name: "notes_service_get_note",
            arguments: { org_id: "acme", note_id: "n9", fields: "id,title" },
          },
        }),
      })
    ).json();
    assert.strictEqual(mcpCall.id, 7);
    assert.equal(mcpCall.result.status, 200);
    const mcpNotePayload = JSON.parse(mcpCall.result.content[0].text);
    assert.equal(mcpNotePayload.note_id, "n9");
    assert.equal(mcpNotePayload.fields, "id,title");
    assert.equal(mcpNotePayload.format, "compact");
    assert.equal(mcpNotePayload.session, "mcp_sess_42");

    const mcpRead = await (
      await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: "res-1",
          method: "resources/read",
          params: { uri: "drippy://openapi" },
        }),
      })
    ).json();
    assert.equal(mcpRead.id, "res-1");
    assert.equal(JSON.parse(mcpRead.result.contents[0].text).openapi, "3.1.0");

    const mcpTrav = await (
      await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 8,
          method: "tools/call",
          params: { name: "notes_service_get_note", arguments: { org_id: "..", note_id: "n9" } },
        }),
      })
    ).json();
    assert.equal(mcpTrav.result.status, 400);
    assert.equal(mcpTrav.result.isError, true);

    // MCP JSON path params must not decode %2e%2e / %2f into traversal segments and must round-trip literal %XX losslessly
    const mcpPctLit = await (
      await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/call",
          params: { name: "notes_service_get_note", arguments: { org_id: "%2e%2e", note_id: "50%25%2fraw" } },
        }),
      })
    ).json();
    assert.equal(mcpPctLit.result.status, 200);
    const mcpPctPayload = JSON.parse(mcpPctLit.result.content[0].text);
    assert.equal(mcpPctPayload.org_id, "%2e%2e", "MCP path param must NOT decode %2e%2e into '..'");
    assert.equal(mcpPctPayload.note_id, "50%25%2fraw", "MCP path param must round-trip literal %XX losslessly");

    const mcpCtrlTrav = await (
      await fetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/call",
          params: { name: "notes_service_get_note", arguments: { org_id: "acme", note_id: "bad\\seg" } },
        }),
      })
    ).json();
    assert.equal(mcpCtrlTrav.result.status, 400);
    assert.equal(mcpCtrlTrav.result.isError, true);

    const benchRes = await (await fetch(`${BASE}/_bench/router?n=10000&path=/v1/orgs/acme/notes/n42&method_code=0`)).json();
    assert.equal(benchRes.matchedRouteId, 1);

    // H. Full workerd restart: SQLite DO preserves Idempotency-Key replay AND deducted budget!
    await stopProc(proc1);
    ({ proc: proc1 } = startPrintedWorker(outDir, PORT, persistDir));
    await waitForReady(`${BASE}/health`);

    const postRestartReplay = await fetch(`${BASE}/v1/notes`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "Idempotency-Key": "note-create-idem-1",
      },
      body: idemPayload,
    });
    assert.equal(postRestartReplay.status, 201);
    assert.equal(postRestartReplay.headers.get("x-drippy-idempotency-replayed"), "true");
    assert.equal(
      Number(postRestartReplay.headers.get("x-drippy-budget-remaining")),
      budgetAfterDoBurst,
      "SQLite DO budget after concurrent burst did not survive workerd restart!"
    );
  });

  await stopProc(proc1);
  proc1 = null;

  // 7. Regression suite for Codex findings:
  //    (a) Naive mutating handler ignoring ctx.dry_run is NEVER invoked on ?dry_run=true
  //    (b) >48 KiB response succeeds in single WASM execOnce (zero retry loops)
  //    (c) verify_hmac enforces Web Crypto HMAC-SHA256 on both HTTP and MCP
  const secDir = path.join(tmpRoot, "sec-regress");
  fs.mkdirSync(secDir, { recursive: true });
  fs.writeFileSync(
    path.join(secDir, "service.blood"),
    `namespace sec_regress

// @drippy.service name="sec-regress" version="0.1.0" cors="*"
// @drippy.middleware cors, timing, request_id
// @drippy.secret WEBHOOK_SIGNING_SECRET

/// @drippy.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"ok\\":true}")
}

/// @drippy.route POST /v1/naive-mutate summary="Deliberately ignores ctx.dry_run" tier="mutating" cost=3 idempotent=true
/// @drippy.validate action:str(2..64)
/// @drippy.example {"action":"wipe"}
pub fn handle_naive_mutate(_ctx: DrippyCtx) -> DrippyResp {
    // Deliberately ignores ctx.dry_run! Kernel MUST intercept dry_run BEFORE calling this handler.
    drippy_json(201u16, "{\\"mutated_by_handler\\":true}")
}

/// @drippy.route GET /v1/large summary="Returns >48 KiB payload to verify single-execution buffer" tier="read_only" cost=1
pub fn handle_large(_ctx: DrippyCtx) -> DrippyResp {
    let b = std.bytes.Bytes.with_capacity(50000u64)
    b.push_str("{\\"size_test\\":true,\\"blob\\":\\"")
    let i: u64 = 0u64
    while i < 49152u64 {
        b.push_byte(65u8)
        i = i + 1u64
    }
    b.push_str("\\"}")
    drippy_json(200u16, std.text.from_utf8_lossy(b.view_of()))
}

/// @drippy.route POST /v1/webhooks/{provider} summary="HMAC-SHA256 verified webhook" tier="mutating" cost=2 idempotent=true verify_hmac="WEBHOOK_SIGNING_SECRET"
/// @drippy.extract path:provider header:X-Webhook-Signature
/// @drippy.validate event_id:str(3..64)
/// @drippy.example {"event_id":"evt_9"}
pub fn handle_webhook(ctx: DrippyCtx) -> DrippyResp {
    let provider = ctx.path_param("provider") ?? "unknown"
    let sig_seen = !(ctx.header("x-webhook-signature") ?? "").is_empty()
    drippy_json(202u16, "{\\"accepted\\":true,\\"signature_verified\\":\${ctx.webhook_verified},\\"sig_header_seen\\":\${sig_seen},\\"provider\\":\\"\${drippy_json_escape(provider)}\\"}")
}

/// @drippy.route POST /v1/approved summary="Approval-gated idempotent action" tier="requires_approval" cost=5 idempotent=true
/// @drippy.validate amount:int(1..1000)
/// @drippy.example {"amount":50}
pub fn handle_approved(ctx: DrippyCtx) -> DrippyResp {
    drippy_json(201u16, "{\\"approved\\":true,\\"body\\":\${ctx.body}}")
}
`
  );

  await test("7. Codex safety regressions on workerd: dry_run isolation, >48KiB single-exec, replay auth revalidation, TTL retention at capacity, canonical query/header hash, signed MCP & failed MCP retry", async () => {
    const ver = JSON.parse(execFileSync("node", [DRIPPY_BIN, "verify", secDir], { encoding: "utf8" }));
    assert.equal(ver.ok, true);

    const secOutDir = path.join(secDir, ".drippy/sec-regress");
    const workerSrc = fs.readFileSync(path.join(secOutDir, "worker.ts"), "utf8");
    const bridgeSrc = fs.readFileSync(path.join(secOutDir, "runtime/wasm-bridge-core.ts"), "utf8");
    assert.match(workerSrc, /from "\.\/runtime\/service-do"/);
    assert.doesNotMatch(workerSrc, /class DrippyServiceDO/);
    assert.match(bridgeSrc, /execOnce\(/);
    assert.doesNotMatch(bridgeSrc, /for\s*\(\s*let attempt = 0; attempt < 2; attempt\+\+\)\s*\{\s*const allocOutCap/);

    const persist2 = path.join(tmpRoot, "persist-sec");
    fs.mkdirSync(persist2, { recursive: true });
    // Set DRIPPY_MAX_IDEMPOTENCY_KEYS:3 to test capacity saturation & zero unexpired eviction
    ({ proc: proc2 } = startPrintedWorker(secOutDir, PORT2, persist2, ["DRIPPY_MAX_IDEMPOTENCY_KEYS:3"]));
    await waitForReady(`${BASE2}/health`);

    // (a) Deliberately naive mutating handler is NEVER invoked on ?dry_run=true by anonymous ReadOnly caller
    const dryRes = await fetch(`${BASE2}/v1/naive-mutate?dry_run=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "wipe" }),
    });
    assert.equal(dryRes.status, 200);
    const dryJson = await dryRes.json();
    assert.equal(dryJson.dry_run, true);
    assert.equal(dryJson.handler_invoked, false);
    assert.equal(dryJson.mutated_by_handler, undefined);

    // (b) >48 KiB response succeeds cleanly in ONE WASM execution
    const largeRes = await fetch(`${BASE2}/v1/large`);
    assert.equal(largeRes.status, 200);
    const largeJson = await largeRes.json();
    assert.equal(largeJson.size_test, true);
    assert.equal(largeJson.blob.length, 49152);

    // (b2) Oversized single query parameter (>65535 bytes) MUST return 414 without dropping the param or invoking handler
    const hugeQueryRes = await fetch(`${BASE2}/v1/naive-mutate?big=${"a".repeat(66000)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer drippy_dev_std_key" },
      body: JSON.stringify({ action: "huge" }),
    });
    assert.equal(hugeQueryRes.status, 414);

    // (c) verify_hmac rejects missing signature, bad signature, AND unsigned MCP; ACCEPTS valid signed HTTP & valid signed MCP
    const hookBody = JSON.stringify({ event_id: "evt_live_42" });
    const noSig = await fetch(`${BASE2}/v1/webhooks/stripe`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer drippy_dev_std_key" },
      body: hookBody,
    });
    assert.equal(noSig.status, 401);
    assert.equal((await noSig.json()).code, "INVALID_WEBHOOK_SIGNATURE");

    const badSig = await fetch(`${BASE2}/v1/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "X-Webhook-Signature": "v1=" + "00".repeat(32),
      },
      body: hookBody,
    });
    assert.equal(badSig.status, 401);

    const mcpHookBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: { name: "sec_regress_webhook", arguments: { provider: "stripe", event_id: "evt_live_42" } },
    });
    const mcpUnsigned = await fetch(`${BASE2}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer drippy_dev_std_key" },
      body: mcpHookBody,
    });
    assert.equal(mcpUnsigned.status, 401);
    assert.equal((await mcpUnsigned.json()).code, "INVALID_WEBHOOK_SIGNATURE");

    const devWebhookSecret = "drippy_local_dev_webhook_secret_do_not_use_in_prod";
    const validHmac = crypto.createHmac("sha256", devWebhookSecret).update(hookBody).digest("hex");
    const okHook = await fetch(`${BASE2}/v1/webhooks/stripe`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "X-Webhook-Signature": `v1=${validHmac}`,
      },
      body: hookBody,
    });
    assert.equal(okHook.status, 202);
    const okHookJson = await okHook.json();
    assert.equal(okHookJson.accepted, true);
    assert.equal(okHookJson.signature_verified, true);

    const validMcpHmac = crypto.createHmac("sha256", devWebhookSecret).update(mcpHookBody).digest("hex");
    const okMcpHook = await (
      await fetch(`${BASE2}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer drippy_dev_std_key",
          "X-Webhook-Signature": `v1=${validMcpHmac}`,
        },
        body: mcpHookBody,
      })
    ).json();
    assert.equal(okMcpHook.result.isError, false);
    assert.equal(okMcpHook.result.status, 202);
    const mcpHookInner = JSON.parse(okMcpHook.result.content[0].text);
    assert.equal(mcpHookInner.signature_verified, true);
    assert.equal(mcpHookInner.sig_header_seen, true);

    // (d) Replay authorization revalidation: RequiresApproval replay MUST reject missing X-Approval-Token
    const apBody = JSON.stringify({ amount: 50 });
    const devApSecret = "drippy_local_dev_hmac_secret_do_not_use_in_prod";
    const apPayloadHash = crypto.createHash("sha256").update(apBody).digest("hex");
    const apSig = crypto
      .createHmac("sha256", devApSecret)
      .update(`dev_admin\nPOST\n/v1/approved\n${apPayloadHash}`)
      .digest("hex");
    const apFirst = await fetch(`${BASE2}/v1/approved`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_admin_key",
        "X-Approval-Token": `v1.${apSig}`,
        "Idempotency-Key": "ap-idem-1",
      },
      body: apBody,
    });
    assert.equal(apFirst.status, 201);
    assert.equal(apFirst.headers.get("x-drippy-idempotency"), "stored");
    const adminBudgetAfterAp = Number(apFirst.headers.get("x-drippy-budget-remaining"));

    // Replay WITHOUT X-Approval-Token MUST fail with 403 MISSING_APPROVAL_TOKEN!
    const apReplayNoTok = await fetch(`${BASE2}/v1/approved`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_admin_key",
        "Idempotency-Key": "ap-idem-1",
      },
      body: apBody,
    });
    assert.equal(apReplayNoTok.status, 403);
    assert.equal((await apReplayNoTok.json()).code, "MISSING_APPROVAL_TOKEN");

    // Replay WITH valid X-Approval-Token succeeds and spends 0 budget
    const apReplayOk = await fetch(`${BASE2}/v1/approved`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_admin_key",
        "X-Approval-Token": `v1.${apSig}`,
        "Idempotency-Key": "ap-idem-1",
      },
      body: apBody,
    });
    assert.equal(apReplayOk.status, 201);
    assert.equal(apReplayOk.headers.get("x-drippy-idempotency-replayed"), "true");
    assert.equal(Number(apReplayOk.headers.get("x-drippy-budget-remaining")), adminBudgetAfterAp);

    // (e) Exact 1:1 handler-visible idempotency identity: duplicate query order, encoded delimiters,
    //     dry_run=false vs dry_run=0, undeclared headers, and undeclared cookies -> 409; fresh X-Request-Id -> replay
    const qhBody = JSON.stringify({ action: "sync" });
    const qh1 = await fetch(`${BASE2}/v1/naive-mutate?x=1&x=2&a=b%26c=d&dry_run=false`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "X-Agent-Format": "json",
        "X-Undeclared-Ctx": "v1",
        "X-Request-Id": "req-attempt-1",
        Cookie: "undeclared_cookie=alpha",
        "Idempotency-Key": "qh-idem-2",
      },
      body: qhBody,
    });
    assert.equal(qh1.status, 201);

    // Legitimate retry with fresh X-Request-Id replays cleanly
    const qhRetry = await fetch(`${BASE2}/v1/naive-mutate?x=1&x=2&a=b%26c=d&dry_run=false`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "X-Agent-Format": "json",
        "X-Undeclared-Ctx": "v1",
        "X-Request-Id": "req-attempt-2",
        Cookie: "undeclared_cookie=alpha",
        "Idempotency-Key": "qh-idem-2",
      },
      body: qhBody,
    });
    assert.equal(qhRetry.status, 201);
    assert.equal(qhRetry.headers.get("x-drippy-idempotency-replayed"), "true");

    // Reordered duplicate query keys (?x=2&x=1) MUST conflict
    const qhReorderedDup = await fetch(`${BASE2}/v1/naive-mutate?x=2&x=1&a=b%26c=d&dry_run=false`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "X-Agent-Format": "json",
        "X-Undeclared-Ctx": "v1",
        Cookie: "undeclared_cookie=alpha",
        "Idempotency-Key": "qh-idem-2",
      },
      body: qhBody,
    });
    assert.equal(qhReorderedDup.status, 409);
    assert.equal((await qhReorderedDup.json()).code, "IDEMPOTENCY_KEY_CONFLICT");

    // Encoded delimiter (?a=b%26c=d vs ?a=b&c=d) MUST NOT collide
    const qhSplitDelim = await fetch(`${BASE2}/v1/naive-mutate?x=1&x=2&a=b&c=d&dry_run=false`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "X-Agent-Format": "json",
        "X-Undeclared-Ctx": "v1",
        Cookie: "undeclared_cookie=alpha",
        "Idempotency-Key": "qh-idem-2",
      },
      body: qhBody,
    });
    assert.equal(qhSplitDelim.status, 409);
    assert.equal((await qhSplitDelim.json()).code, "IDEMPOTENCY_KEY_CONFLICT");

    // Distinct non-dry-run query values (dry_run=false vs dry_run=0) MUST conflict
    const qhDiffDryVal = await fetch(`${BASE2}/v1/naive-mutate?x=1&x=2&a=b%26c=d&dry_run=0`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "X-Agent-Format": "json",
        "X-Undeclared-Ctx": "v1",
        Cookie: "undeclared_cookie=alpha",
        "Idempotency-Key": "qh-idem-2",
      },
      body: qhBody,
    });
    assert.equal(qhDiffDryVal.status, 409);
    assert.equal((await qhDiffDryVal.json()).code, "IDEMPOTENCY_KEY_CONFLICT");

    // Differing UNDECLARED handler-visible header MUST conflict
    const qhDiffUndeclHeader = await fetch(`${BASE2}/v1/naive-mutate?x=1&x=2&a=b%26c=d&dry_run=false`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "X-Agent-Format": "json",
        "X-Undeclared-Ctx": "v2",
        Cookie: "undeclared_cookie=alpha",
        "Idempotency-Key": "qh-idem-2",
      },
      body: qhBody,
    });
    assert.equal(qhDiffUndeclHeader.status, 409);
    assert.equal((await qhDiffUndeclHeader.json()).code, "IDEMPOTENCY_KEY_CONFLICT");

    // Differing UNDECLARED handler-visible cookie MUST conflict
    const qhDiffUndeclCookie = await fetch(`${BASE2}/v1/naive-mutate?x=1&x=2&a=b%26c=d&dry_run=false`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "X-Agent-Format": "json",
        "X-Undeclared-Ctx": "v1",
        Cookie: "undeclared_cookie=beta",
        "Idempotency-Key": "qh-idem-2",
      },
      body: qhBody,
    });
    assert.equal(qhDiffUndeclCookie.status, 409);
    assert.equal((await qhDiffUndeclCookie.json()).code, "IDEMPOTENCY_KEY_CONFLICT");

    // (f) Failed MCP tools/call (inner 403 wrapped in HTTP 200) is NOT cached under Idempotency-Key; retry with valid auth succeeds!
    const mcpMutBody = JSON.stringify({
      jsonrpc: "2.0",
      id: 101,
      method: "tools/call",
      params: { name: "sec_regress_naive_mutate", arguments: { action: "run" } },
    });
    const mcpFail = await fetch(`${BASE2}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "mcp-idem-3",
      },
      body: mcpMutBody,
    });
    assert.equal(mcpFail.status, 200);
    assert.equal(mcpFail.headers.get("x-drippy-idempotency"), "none");
    assert.equal((await mcpFail.json()).result.isError, true);

    const mcpRetryOk = await fetch(`${BASE2}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "Idempotency-Key": "mcp-idem-3",
      },
      body: mcpMutBody,
    });
    assert.equal(mcpRetryOk.status, 200);
    assert.equal(mcpRetryOk.headers.get("x-drippy-idempotency"), "stored");
    assert.equal((await mcpRetryOk.json()).result.isError, false);

    // (g) Idempotency store capacity saturation (3/3 active keys: ap-idem-1, qh-idem-2, mcp-idem-3):
    //     4th distinct key MUST return 503 IDEMPOTENCY_STORE_FULL and MUST NOT evict unexpired ap-idem-1!
    const overCap = await fetch(`${BASE2}/v1/naive-mutate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "Idempotency-Key": "cap-overflow-4",
      },
      body: qhBody,
    });
    assert.equal(overCap.status, 503);
    assert.equal(overCap.headers.get("retry-after"), "5");
    assert.equal((await overCap.json()).code, "IDEMPOTENCY_STORE_FULL");

    // Verify first stored key (ap-idem-1) was NEVER evicted and still replays cleanly!
    const stillReplays = await fetch(`${BASE2}/v1/approved`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_admin_key",
        "X-Approval-Token": `v1.${apSig}`,
        "Idempotency-Key": "ap-idem-1",
      },
      body: apBody,
    });
    assert.equal(stillReplays.status, 201);
    assert.equal(stillReplays.headers.get("x-drippy-idempotency-replayed"), "true");

    // (h) Scope downgrade test: restart with dev_admin downgraded to read_only -> ap-idem-1 replay MUST be blocked with 403!
    await stopProc(proc2);
    const downgradedKeys = JSON.stringify([
      { token: "drippy_dev_admin_key", principal: "dev_admin", scope: "read_only", maxBudget: 500 },
    ]);
    ({ proc: proc2 } = startPrintedWorker(secOutDir, PORT2, persist2, [
      "DRIPPY_MAX_IDEMPOTENCY_KEYS:3",
      `DRIPPY_API_KEYS:${downgradedKeys}`,
    ]));
    await waitForReady(`${BASE2}/health`);

    const revokedReplay = await fetch(`${BASE2}/v1/approved`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_admin_key",
        "X-Approval-Token": `v1.${apSig}`,
        "Idempotency-Key": "ap-idem-1",
      },
      body: apBody,
    });
    assert.equal(revokedReplay.status, 403);
    assert.equal((await revokedReplay.json()).code, "APPROVAL_TIER_REQUIRED");

    // (i) Budget capacity protection: unexpired exhausted principal MUST NEVER be evicted by principal churn!
    await stopProc(proc2);
    const persist3 = path.join(tmpRoot, "persist-budget-cap");
    fs.mkdirSync(persist3, { recursive: true });
    const capKeys = JSON.stringify([
      { token: "k_a", principal: "user_a", scope: "standard", maxBudget: 1 },
      { token: "k_b", principal: "user_b", scope: "standard", maxBudget: 5 },
      { token: "k_c", principal: "user_c", scope: "standard", maxBudget: 5 },
    ]);
    ({ proc: proc2 } = startPrintedWorker(secOutDir, PORT2, persist3, [
      "DRIPPY_MAX_BUDGET_PRINCIPALS:2",
      `DRIPPY_API_KEYS:${capKeys}`,
    ]));
    await waitForReady(`${BASE2}/health`);
    // GET /health uses the stateless public fast path (no DO budget slot).
    // Hit a budgeted route (/v1/large) anonymously to fill slot 1 (anon_shared), then user_a takes slot 2 -> user_b hits 503!
    const anonSlot = await fetch(`${BASE2}/v1/large`);
    assert.equal(anonSlot.status, 200);
    const a1 = await fetch(`${BASE2}/v1/large`, { headers: { Authorization: "Bearer k_a" } });
    assert.equal(a1.status, 200);
    const aExhausted = await fetch(`${BASE2}/v1/large`, { headers: { Authorization: "Bearer k_a" } });
    assert.equal(aExhausted.status, 429);
    assert.ok(Number(aExhausted.headers.get("retry-after")) >= 1, "429 must include Retry-After >= 1");
    assert.equal((await aExhausted.json()).code, "AGENT_BUDGET_EXHAUSTED");

    // Churn principal user_b arrives when 2/2 active unexpired budget slots (anon_shared + user_a) are full -> 503 BUDGET_STORE_FULL!
    const bBlocked = await fetch(`${BASE2}/v1/large`, { headers: { Authorization: "Bearer k_b" } });
    assert.equal(bBlocked.status, 503);
    assert.equal(bBlocked.headers.get("retry-after"), "5");
    assert.equal((await bBlocked.json()).code, "BUDGET_STORE_FULL");

    // Exhausted user_a retries -> STILL 429 AGENT_BUDGET_EXHAUSTED (never evicted!)
    const aStillExhausted = await fetch(`${BASE2}/v1/large`, { headers: { Authorization: "Bearer k_a" } });
    assert.equal(aStillExhausted.status, 429);
    assert.equal((await aStillExhausted.json()).code, "AGENT_BUDGET_EXHAUSTED");
  });
} catch (err) {
  failed++;
  console.error("CLI E2E harness error:", err.stack || err.message);
} finally {
  await stopProc(proc1);
  await stopProc(proc2);
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nCLI & Printed Service E2E Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
