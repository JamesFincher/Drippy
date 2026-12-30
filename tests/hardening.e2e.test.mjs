/**
 * Drippy v1.0.1 Hardening, Two-Compiler ABI & Paid-Plan Guardrails E2E Verification Suite:
 *   1. Per-Profile WASM Gzip Size Table & Tiered Budgets (`PROTOCOL`: api < 100 KB, standard < 150 KB, kitchen-sink < 250 KB)
 *   2. Kitchen-Sink Live `workerd` E2E (`drippy verify --e2e`), dedicated `@drippy.guard` enforcement, and Generated Code Max-Strict `tsc`
 *   3. OAuth 2.1 Single-Use `jti` Replay (`400 invalid_grant`) & Prod Missing-`SERVICE_DO` Fail-Closed (`503`)
 *   4. Browser Realtime Ticket Flow (`POST /_auth/ws-ticket` -> SSE `?ticket=rtk1...` & WS `Sec-WebSocket-Protocol` vs `401` raw API key)
 *   5. Two-Phase SQL Planner Guardrails (`> 100` bound params -> `422 SQL_PARAM_LIMIT_EXCEEDED`, unknown column -> `400 SQL_COLUMN_INVALID`, read-only `sql_query` write -> `403 SQL_READ_ONLY_VIOLATION`)
 *   6. Deploy & Secrets Hardening (zero `argv` secret/password leaks, `@drippy.mcp` / `@drippy.use` secret readiness, staged `--canary` `5%` abort + rollback, destructive `DROP COLUMN` canary lock, and live `cf` resource adoption)
 */
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { parseBloodSpec } from "../cli/parser.mjs";
import { deployServiceWithCf, loadDeployState } from "../cli/provision.mjs";
import { checkSecretReadiness, pushSecrets } from "../cli/secrets.mjs";

// Resolve extensionless TypeScript relative imports inside runtime/worker/*.ts under Node ESM
registerHooks({
  resolve(specifier, ctx, next) {
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.(?:ts|mts|cts|js|mjs|cjs|json)$/.test(specifier) &&
      ctx.parentURL?.startsWith("file://")
    ) {
      const parentPath = fileURLToPath(ctx.parentURL);
      const candidateTs = path.resolve(path.dirname(parentPath), `${specifier}.ts`);
      if (fs.existsSync(candidateTs)) {
        return next(`${specifier}.ts`, ctx);
      }
      const candidateDts = path.resolve(path.dirname(parentPath), `${specifier}.d.ts`);
      if (fs.existsSync(candidateDts)) {
        return next(`${specifier}.d.ts`, ctx);
      }
    }
    return next(specifier, ctx);
  },
});

const { PROTOCOL } = await import("../runtime/worker/blood-abi.generated.ts");
const { DEV_APPROVAL_SECRET } = await import("../runtime/worker/auth.ts");
const { evaluateEdgeGuard, withEdgeCache } = await import("../runtime/worker/http.ts");
const { computePkceS256, handleMcpOAuthRoute, registerOAuthPolicyKernel } = await import("../runtime/worker/mcp-oauth.ts");
const { PrintedWasmKernel } = await import("../runtime/worker/wasm-bridge-core.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const DRIPPY_BIN = path.join(rootDir, "bin/drippy.mjs");
const TSC_BIN = fs.existsSync(path.join(rootDir, "node_modules/.bin/tsc"))
  ? path.join(rootDir, "node_modules/.bin/tsc")
  : "tsc";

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

async function bootPrintedWorker(outDir, persistDir, extraVars = []) {
  const port = await findFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const logs = [];
  const cfgPath = fs.existsSync(path.join(outDir, "wrangler.local.jsonc"))
    ? path.join(outDir, "wrangler.local.jsonc")
    : path.join(outDir, "wrangler.jsonc");
  const args = [
    "dev",
    "-c",
    cfgPath,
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
  ];
  for (const v of extraVars) args.push("--var", v);
  const proc = spawn("wrangler", args, { cwd: outDir, stdio: ["ignore", "pipe", "pipe"] });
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

function makeKitchenSinkBlood({
  name = "kitchen-sink",
  namespace = "kitchen_sink",
  includeServiceGuard = true,
  includePeerService = true,
} = {}) {
  const guardDirective = includeServiceGuard
    ? `// @drippy.guard countries="US,CA" deny_countries="KP" min_bot_score=20\n`
    : "";
  const peerDirective = includePeerService
    ? `// @drippy.use service="peer-svc" binding="PEER_SVC"\n`
    : "";
  const peerRoute = includePeerService
    ? `
/// @drippy.route GET /v1/peer-ping summary="Query peer mesh service over RPC" tier="read_only" cost=1
/// @drippy.needs service.peer-svc
pub fn handle_peer_ping(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_rpc_query("PEER_SVC", "/health", "{}"))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}
`
    : "";

  return `namespace ${namespace}

// @drippy.service name="${name}" version="1.0.1" description="Kitchen-sink multi-capability Blood microservice" cors="*"
// @drippy.middleware cors, timing, request_id, compress
// @drippy.shard key="tenant_id"
// @drippy.state key="tenant_id" adapter="do"
// @drippy.pubsub key="room_id" resumable=true
// @drippy.mcp oauth=true scopes="read,write"
${guardDirective}${peerDirective}// @drippy.binding kind="kv" name="KS_CACHE"
// @drippy.binding kind="r2" name="KS_BLOBS"
// @drippy.table name="items" scope="shard" shard="tenant_id" fields="id:str,tenant_id:str,title:str,qty:i64"

/// @drippy.route GET /health summary="Health check" tier="read_only" cost=1
/// @drippy.returns status=200 description="Healthy"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route POST /v1/tenants/{tenant_id}/items summary="Insert sharded item" tier="mutating" cost=2 idempotent=true shard="tenant_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:tenant_id
/// @drippy.validate id:str(1..64)? title:str(2..120) qty:int(1..10000)
/// @drippy.example {"id":"sample_1","title":"Kitchen Sink Widget","qty":5}
pub fn handle_create_item(ctx: DrippyCtx) -> DrippyResp {
    let tid = ctx.path_param("tenant_id") ?? "acme"
    if !ctx.has_effects() {
        let id_v = drippy_json_str(ctx.body, "id") ?? "sample_1"
        let title_v = drippy_json_str(ctx.body, "title") ?? "Widget"
        let qty_v = drippy_json_i64(ctx.body, "qty") ?? 1i64
        let row = "{\\"id\\":\\"\${drippy_json_escape(id_v)}\\",\\"tenant_id\\":\\"\${drippy_json_escape(tid)}\\",\\"title\\":\\"\${drippy_json_escape(title_v)}\\",\\"qty\\":\${qty_v}}"
        return drippy_await(drippy_db_insert("items", row))
    }
    drippy_json(201u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route GET /v1/tenants/{tenant_id}/items summary="List sharded items" tier="read_only" cost=1 shard="tenant_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:tenant_id
pub fn handle_list_items(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_db_select("items", "{}", "id ASC", 25u32))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{\\"rows\\":[],\\"count\\":0}")
}

/// @drippy.route GET /v1/tenants/{tenant_id}/items/{item_id} summary="Get sharded item" tier="read_only" cost=1 shard="tenant_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:tenant_id path:item_id
pub fn handle_get_item(ctx: DrippyCtx) -> DrippyResp {
    let item_id = ctx.path_param("item_id") ?? "sample_1"
    if !ctx.has_effects() {
        return drippy_await(drippy_db_get("items", item_id))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route PATCH /v1/tenants/{tenant_id}/items/{item_id} summary="Update sharded item" tier="mutating" cost=2 idempotent=true shard="tenant_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:tenant_id path:item_id
/// @drippy.validate title:str(2..120)? qty:int(1..10000)?
/// @drippy.example {"title":"Kitchen Sink Updated","qty":10}
pub fn handle_update_item(ctx: DrippyCtx) -> DrippyResp {
    let item_id = ctx.path_param("item_id") ?? "sample_1"
    if !ctx.has_effects() {
        return drippy_await(drippy_db_update("items", item_id, ctx.body))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route DELETE /v1/tenants/{tenant_id}/items/{item_id} summary="Delete sharded item" tier="mutating" cost=2 idempotent=false shard="tenant_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:tenant_id path:item_id
pub fn handle_delete_item(ctx: DrippyCtx) -> DrippyResp {
    let item_id = ctx.path_param("item_id") ?? "sample_1"
    if !ctx.has_effects() {
        return drippy_await(drippy_db_delete("items", item_id))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route POST /v1/tenants/{tenant_id}/transfers summary="Approved sharded transfer" tier="requires_approval" cost=5 idempotent=true shard="tenant_id"
/// @drippy.needs cf.Tenant cf.Db cf.PubSub
/// @drippy.mutation kind="transfer" reversible=true max_stage_ttl_ms=60000
/// @drippy.extract path:tenant_id
/// @drippy.validate from_account:str(2..64) to_account:str(2..64) amount_cents:int(1..1000000)
/// @drippy.example {"from_account":"acct_a","to_account":"acct_b","amount_cents":2500}
pub fn handle_transfer(ctx: DrippyCtx) -> DrippyResp {
    drippy_json(202u16, ctx.body)
}
${peerRoute}`;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "drippy-v101-hardening-e2e-"));

try {
  // =========================================================================
  // 1. Per-Profile WASM Gzip Size Table & Tiered Budgets (PROTOCOL)
  // =========================================================================
  await test("1. Per-profile WASM gzip size table & Workers Paid tiered budgets (api < 100 KB, standard < 150 KB, kitchen-sink < 250 KB)", async () => {
    assert.equal(PROTOCOL.WASM_GZIP_BUDGET_LEAN_API, 102_400);
    assert.equal(PROTOCOL.WASM_GZIP_BUDGET_STANDARD, 153_600);
    assert.equal(PROTOCOL.WASM_GZIP_BUDGET_KITCHEN_SINK, 256_000);

    const profiles = [
      { kind: "blueprint", bp: "api", label: "api (lean)", budget: PROTOCOL.WASM_GZIP_BUDGET_LEAN_API },
      { kind: "blueprint", bp: "ledger", label: "ledger", budget: PROTOCOL.WASM_GZIP_BUDGET_STANDARD },
      { kind: "blueprint", bp: "webhook-hub", label: "webhook-hub", budget: PROTOCOL.WASM_GZIP_BUDGET_STANDARD },
      { kind: "blueprint", bp: "realtime-room", label: "realtime-room", budget: PROTOCOL.WASM_GZIP_BUDGET_STANDARD },
      { kind: "blueprint", bp: "rag-agent", label: "rag-agent", budget: PROTOCOL.WASM_GZIP_BUDGET_STANDARD },
      { kind: "kitchen-sink", bp: "kitchen-sink", label: "kitchen-sink (all)", budget: PROTOCOL.WASM_GZIP_BUDGET_KITCHEN_SINK },
    ];

    const rows = [];
    for (const prof of profiles) {
      const dir = path.join(tmpRoot, `size-${prof.bp}`);
      if (prof.kind === "blueprint") {
        execFileSync("node", [DRIPPY_BIN, "print", prof.bp, dir, "--name", `sz-${prof.bp}`], { encoding: "utf8" });
      } else {
        fs.mkdirSync(path.join(dir, "ext"), { recursive: true });
        fs.writeFileSync(
          path.join(dir, "service.blood"),
          makeKitchenSinkBlood({
            name: "sz-kitchen-sink",
            namespace: "sz_kitchen_sink",
            includeServiceGuard: true,
            includePeerService: true,
          })
        );
        fs.writeFileSync(
          path.join(dir, "ext/custom.ts"),
          [
            `import type { GeneratedServiceEnv } from "../env.generated";`,
            `export interface CustomEscapeHatchInfo {`,
            `  readonly pathname: string;`,
            `  readonly serviceName: string;`,
            `  readonly hasServiceDo: boolean;`,
            `  readonly hasKvBinding: boolean;`,
            `}`,
            `export function inspectCustomEscapeHatch(req: Request, env: GeneratedServiceEnv): CustomEscapeHatchInfo {`,
            `  const url = new URL(req.url);`,
            `  const svc = typeof env.DRIPPY_SERVICE_NAME === "string" ? env.DRIPPY_SERVICE_NAME : "sz-kitchen-sink";`,
            `  return {`,
            `    pathname: url.pathname,`,
            `    serviceName: svc,`,
            `    hasServiceDo: typeof env.SERVICE_DO === "object" && env.SERVICE_DO !== null,`,
            `    hasKvBinding: Boolean(env.KS_CACHE),`,
            `  };`,
            `}`,
            "",
          ].join("\n")
        );
      }

      const built = JSON.parse(execFileSync("node", [DRIPPY_BIN, "build", dir], { encoding: "utf8" }));
      assert.equal(built.ok, true, `Build failed for profile ${prof.bp}`);
      rows.push({
        label: prof.label,
        rawBytes: built.wasmBytes,
        gzipBytes: built.wasmGzipBytes,
        budget: prof.budget,
        dir,
        outDir: built.outDir,
      });
    }

    console.log("      +----------------------+------------+------------+------------+----------+");
    console.log("      | Profile              | Raw WASM   | Gzip-9     | Budget     | Usage    |");
    console.log("      +----------------------+------------+------------+------------+----------+");
    for (const r of rows) {
      const pct = ((r.gzipBytes / r.budget) * 100).toFixed(1).padStart(5) + "%";
      console.log(
        `      | ${r.label.padEnd(20)} | ${`${r.rawBytes} B`.padStart(10)} | ${`${r.gzipBytes} B`.padStart(10)} | ${`${r.budget} B`.padStart(10)} | ${pct.padStart(8)} |`
      );
      assert.ok(
        r.gzipBytes < r.budget,
        `Profile '${r.label}' WASM gzip size (${r.gzipBytes} B) exceeded tiered budget (${r.budget} B)`
      );
    }
    console.log("      +----------------------+------------+------------+------------+----------+");
  });

  // =========================================================================
  // 2. Kitchen-Sink Live `workerd` E2E + Dedicated `@drippy.guard` + Generated Code Strict `tsc`
  // =========================================================================
  await test("2. Kitchen-sink live workerd E2E (`drippy verify --e2e`), dedicated @drippy.guard enforcement, and max-strict tsc on generated worker.ts + env.generated.d.ts + client.ts + ext/custom.ts", async () => {
    // 2a. Full kitchen-sink generated TypeScript max-strict typecheck (reuse built `size-kitchen-sink` outDir)
    const ksFullOutDir = path.join(tmpRoot, "size-kitchen-sink", ".drippy", "sz-kitchen-sink");
    assert.ok(fs.existsSync(path.join(ksFullOutDir, "worker.ts")), "Missing generated worker.ts");
    assert.ok(fs.existsSync(path.join(ksFullOutDir, "env.generated.d.ts")), "Missing generated env.generated.d.ts");
    assert.ok(fs.existsSync(path.join(ksFullOutDir, "contracts/client.ts")), "Missing generated contracts/client.ts");
    assert.ok(fs.existsSync(path.join(ksFullOutDir, "ext/custom.ts")), "Missing copied ext/custom.ts");

    const tsconfigGenPath = path.join(tmpRoot, "tsconfig.gen.json");
    fs.writeFileSync(
      tsconfigGenPath,
      JSON.stringify(
        {
          extends: path.join(rootDir, "tsconfig.json"),
          compilerOptions: {
            typeRoots: [
              path.join(rootDir, "node_modules"),
              path.join(rootDir, "node_modules/@cloudflare"),
            ],
            types: ["@cloudflare/workers-types"],
          },
          include: [
            path.join(rootDir, "runtime/worker/wasm-modules.d.ts"),
            path.join(ksFullOutDir, "worker.ts"),
            path.join(ksFullOutDir, "env.generated.d.ts"),
            path.join(ksFullOutDir, "runtime/**/*.ts"),
            path.join(ksFullOutDir, "contracts/client.ts"),
            path.join(ksFullOutDir, "ext/custom.ts"),
          ],
        },
        null,
        2
      )
    );
    execFileSync(TSC_BIN, ["-p", tsconfigGenPath], { encoding: "utf8", stdio: "pipe" });

    // 2b. Live `drippy verify --e2e --strict` on kitchen-sink service (@drippy.table CRUD + @drippy.shard + @drippy.state + @drippy.pubsub + @drippy.mcp oauth=true)
    const ksLiveDir = path.join(tmpRoot, "ks-live-e2e");
    fs.mkdirSync(ksLiveDir, { recursive: true });
    fs.writeFileSync(
      path.join(ksLiveDir, "service.blood"),
      makeKitchenSinkBlood({
        name: "ks-live-e2e",
        namespace: "ks_live_e2e",
        includeServiceGuard: false,
        includePeerService: false,
      })
    );
    const verified = JSON.parse(
      execFileSync("node", [DRIPPY_BIN, "verify", ksLiveDir, "--e2e", "--strict"], { encoding: "utf8" })
    );
    assert.equal(verified.ok, true);
    assert.equal(verified.e2e?.ok, true);
    assert.ok(verified.wasm.gzipBytes < PROTOCOL.WASM_GZIP_BUDGET_KITCHEN_SINK);

    // 2c. Dedicated `@drippy.guard` enforcement assertion (both live route-level guard on loopback workerd AND request.cf policy matrix)
    const guardDir = path.join(tmpRoot, "guard-dedicated");
    const guardPersist = path.join(tmpRoot, "guard-persist");
    fs.mkdirSync(guardDir, { recursive: true });
    fs.mkdirSync(guardPersist, { recursive: true });
    fs.writeFileSync(
      path.join(guardDir, "service.blood"),
      `namespace guard_dedicated

// @drippy.service name="guard-dedicated" version="1.0.1" description="Dedicated edge guard E2E" cors="*"

/// @drippy.route GET /health summary="Unguarded health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route GET /v1/de-only summary="DE-only geo-restricted route" tier="read_only" cost=1
/// @drippy.guard countries="DE"
pub fn handle_de_only(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"allowed\\":true}")
}

/// @drippy.route GET /v1/bot-guarded summary="Bot-score-restricted route" tier="read_only" cost=1
/// @drippy.guard min_bot_score=30
pub fn handle_bot_guarded(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"allowed\\":true}")
}
`
    );
    execFileSync("node", [DRIPPY_BIN, "build", guardDir, "--fast"], { encoding: "utf8" });
    const guardWorker = await bootPrintedWorker(path.join(guardDir, ".drippy/guard-dedicated"), guardPersist);
    try {
      const okHealth = await fetch(`${guardWorker.baseUrl}/health`);
      assert.equal(okHealth.status, 200);
      // On local loopback workerd (default cf.country="US" or empty), countries="DE" fails closed with 403 GEO_BLOCKED
      const blockedGeo = await fetch(`${guardWorker.baseUrl}/v1/de-only`);
      assert.equal(blockedGeo.status, 403);
      assert.equal((await blockedGeo.json()).code, "GEO_BLOCKED");
      // Without Enterprise botManagement.score, min_bot_score=30 fails closed with 403 BOT_SCORE_LOW
      const blockedBot = await fetch(`${guardWorker.baseUrl}/v1/bot-guarded`);
      assert.equal(blockedBot.status, 403);
      assert.equal((await blockedBot.json()).code, "BOT_SCORE_LOW");
    } finally {
      await guardWorker.close();
    }

    const guardWasmBytes = fs.readFileSync(path.join(guardDir, ".drippy/guard-dedicated/drippy.wasm"));
    const guardKernel = new PrintedWasmKernel(new WebAssembly.Module(guardWasmBytes));
    const reqUs = new Request("https://api.acme.example/v1/de-only");
    Object.defineProperty(reqUs, "cf", {
      value: { country: "US", botManagement: { score: 80 } },
      configurable: true,
    });
    assert.equal(evaluateEdgeGuard(reqUs, { countries: ["US"], minBotScore: 30 }, guardKernel).allowed, true);
    const reqKp = new Request("https://api.acme.example/v1/de-only");
    Object.defineProperty(reqKp, "cf", {
      value: { country: "KP", botManagement: { score: 80 } },
      configurable: true,
    });
    const kpRes = evaluateEdgeGuard(reqKp, { countries: ["US"], minBotScore: 30 }, guardKernel);
    assert.equal(kpRes.allowed, false);
    assert.equal(kpRes.code, "GEO_BLOCKED");
    const reqLowBot = new Request("https://api.acme.example/v1/bot-guarded");
    Object.defineProperty(reqLowBot, "cf", {
      value: { country: "US", botManagement: { score: 10 } },
      configurable: true,
    });
    const botRes = evaluateEdgeGuard(reqLowBot, { countries: ["US"], minBotScore: 30 }, guardKernel);
    assert.equal(botRes.allowed, false);
    assert.equal(botRes.code, "BOT_SCORE_LOW");
  });

  // =========================================================================
  // 3. OAuth 2.1 Single-Use `jti` Replay (`400`) & Prod Missing-`SERVICE_DO` Fail-Closed (`503`)
  // =========================================================================
  await test("3. OAuth 2.1 single-use dac1. jti replay rejected with 400 invalid_grant & prod missing SERVICE_DO fails closed with 503", async () => {
    const ksWasmBytes = fs.readFileSync(path.join(tmpRoot, "size-kitchen-sink/.drippy/sz-kitchen-sink/drippy.wasm"));
    const oauthWasmKernel = new PrintedWasmKernel(new WebAssembly.Module(ksWasmBytes));
    registerOAuthPolicyKernel(oauthWasmKernel);

    const verifier = "v101-pkce-verifier-0123456789abcdefghijklmnopqrstuvwxyzABCDE";
    const challenge = await computePkceS256(verifier);
    const redirectUri = "https://client.example.com/oauth/callback";
    const cfg = { enabled: true, scopes: ["read", "write"] };

    // 3a. Dev / SERVICE_DO flow: first /oauth/token -> 200, second /oauth/token replay -> 400 invalid_grant
    const consumedNonces = new Set();
    const mockServiceDo = {
      idFromName: (name) => `id:${name}`,
      get: () => ({
        consumeNonce(nonce) {
          if (consumedNonces.has(nonce)) return false;
          consumedNonces.add(nonce);
          return true;
        },
      }),
    };
    const devEnv = {
      DRIPPY_DEV_MODE: "true",
      DRIPPY_OAUTH_SECRET: "dev-oauth-secret-0123456789abcdef",
      SERVICE_DO: mockServiceDo,
    };

    const regRes = await handleMcpOAuthRoute(
      new Request("http://127.0.0.1:8787/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "hardening-e2e-client", redirect_uris: [redirectUri] }),
      }),
      devEnv,
      "/oauth/register",
      cfg
    );
    assert.equal(regRes.status, 201);
    const { client_id: clientId } = await regRes.json();

    const authzRes = await handleMcpOAuthRoute(
      new Request(
        `http://127.0.0.1:8787/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&scope=write`,
        { headers: { Authorization: `Bearer ${PROTOCOL.DEV_KEYS.STANDARD}` } }
      ),
      devEnv,
      "/oauth/authorize",
      cfg
    );
    assert.equal(authzRes.status, 302);
    const code = new URL(authzRes.headers.get("Location")).searchParams.get("code");
    assert.ok(code && code.startsWith("dac1."));

    const makeTokenReq = (baseUrl, cId, authCode) =>
      new Request(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: authCode,
          code_verifier: verifier,
          client_id: cId,
          redirect_uri: redirectUri,
        }),
      });

    const tok1 = await handleMcpOAuthRoute(
      makeTokenReq("http://127.0.0.1:8787", clientId, code),
      devEnv,
      "/oauth/token",
      cfg
    );
    assert.equal(tok1.status, 200);
    const tok1Json = await tok1.json();
    assert.ok(tok1Json.access_token.startsWith("dat1."));

    const tok2Replay = await handleMcpOAuthRoute(
      makeTokenReq("http://127.0.0.1:8787", clientId, code),
      devEnv,
      "/oauth/token",
      cfg
    );
    assert.equal(tok2Replay.status, 400);
    const replayJson = await tok2Replay.json();
    assert.equal(replayJson.error, "invalid_grant");

    // 3b. Non-loopback production URL with DRIPPY_DEV_MODE="false" and NO SERVICE_DO MUST fail closed with 503!
    const prodEnvForMint = {
      DRIPPY_DEV_MODE: "false",
      DRIPPY_OAUTH_SECRET: "prod-test-sec",
      DRIPPY_API_KEYS: JSON.stringify([
        { token: "tok_prod_hardening_1", principal: "prod_caller", scope: "standard", maxBudget: 1000 },
      ]),
    };
    const prodReg = await handleMcpOAuthRoute(
      new Request("https://api.prod.example.com/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "prod-client", redirect_uris: [redirectUri] }),
      }),
      prodEnvForMint,
      "/oauth/register",
      cfg
    );
    assert.equal(prodReg.status, 201);
    const { client_id: prodClientId } = await prodReg.json();

    const prodAuthz = await handleMcpOAuthRoute(
      new Request(
        `https://api.prod.example.com/oauth/authorize?response_type=code&client_id=${encodeURIComponent(prodClientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&scope=write`,
        { headers: { Authorization: "Bearer tok_prod_hardening_1" } }
      ),
      prodEnvForMint,
      "/oauth/authorize",
      cfg
    );
    assert.equal(prodAuthz.status, 302);
    const prodCode = new URL(prodAuthz.headers.get("Location")).searchParams.get("code");
    assert.ok(prodCode && prodCode.startsWith("dac1."));

    const prodEnvNoDo = {
      DRIPPY_DEV_MODE: "false",
      DRIPPY_OAUTH_SECRET: "prod-test-sec",
    };
    const prodTokNoDo = await handleMcpOAuthRoute(
      makeTokenReq("https://api.prod.example.com", prodClientId, prodCode),
      prodEnvNoDo,
      "/oauth/token",
      cfg
    );
    assert.equal(prodTokNoDo.status, 503, "Prod /oauth/token without SERVICE_DO must fail closed with HTTP 503");

    // 3c. Live workerd HTTP OAuth 2.1 flow + real DrippyServiceDO.consumeNonce dac1. replay block
    const ksOauthWorker = await bootPrintedWorker(
      path.join(tmpRoot, "ks-live-e2e/.drippy/ks-live-e2e"),
      path.join(tmpRoot, "ks-oauth-persist")
    );
    try {
      const wReg = await fetch(`${ksOauthWorker.baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "live-workerd-client", redirect_uris: [redirectUri] }),
      });
      assert.equal(wReg.status, 201);
      const { client_id: wCid } = await wReg.json();
      const wAuthz = await fetch(
        `${ksOauthWorker.baseUrl}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(wCid)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&scope=write`,
        { headers: { Authorization: `Bearer ${PROTOCOL.DEV_KEYS.STANDARD}` }, redirect: "manual" }
      );
      assert.equal(wAuthz.status, 302);
      const wCode = new URL(wAuthz.headers.get("Location")).searchParams.get("code");
      assert.ok(wCode && wCode.startsWith("dac1."));
      const wTok1 = await fetch(makeTokenReq(ksOauthWorker.baseUrl, wCid, wCode));
      assert.equal(wTok1.status, 200);
      const wTok2 = await fetch(makeTokenReq(ksOauthWorker.baseUrl, wCid, wCode));
      assert.equal(wTok2.status, 400);
      assert.equal((await wTok2.json()).code, PROTOCOL.ERRORS.OAUTH_CODE_REPLAYED);
    } finally {
      await ksOauthWorker.close();
    }
  });

  // =========================================================================
  // 4. Browser Realtime Ticket Flow (`POST /_auth/ws-ticket` -> SSE/WS `?ticket=`)
  // =========================================================================
  await test("4. Browser realtime ticket flow via POST /_auth/ws-ticket -> SSE ?ticket=rtk1... (200) & WS subprotocol (drippy-realtime) vs raw API key (401)", async () => {
    const roomDir = path.join(tmpRoot, "ws-ticket-room");
    const persistDir = path.join(tmpRoot, "ws-ticket-persist");
    fs.mkdirSync(persistDir, { recursive: true });
    execFileSync("node", [DRIPPY_BIN, "print", "realtime-room", roomDir, "--name", "ws-ticket-room"], {
      encoding: "utf8",
    });
    execFileSync("node", [DRIPPY_BIN, "build", roomDir, "--fast"], { encoding: "utf8" });

    const worker = await bootPrintedWorker(path.join(roomDir, ".drippy/ws-ticket-room"), persistDir);
    try {
      const pubRes = await fetch(`${worker.baseUrl}/v1/rooms/lobby/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.STANDARD}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ topic: "hardening", payload: { msg: "ws-ticket-route-ok" } }),
      });
      assert.equal(pubRes.status, PROTOCOL.PUBSUB_PUBLISH_STATUS);

      // Raw API key in ?ticket= MUST fail closed with 401
      const rawKeyRes = await fetch(
        `${worker.baseUrl}/v1/rooms/lobby/stream?ticket=${encodeURIComponent(PROTOCOL.DEV_KEYS.ADMIN)}`,
        { headers: { Accept: "text/event-stream" } }
      );
      assert.equal(rawKeyRes.status, 401);

      // Mint short-lived signed rtk1. ticket via POST /_auth/ws-ticket
      const ticketRes = await fetch(`${worker.baseUrl}/_auth/ws-ticket`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.STANDARD}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl_sec: 60, path_prefix: "/v1/rooms/lobby" }),
      });
      assert.equal(ticketRes.status, 200);
      const minted = await ticketRes.json();
      assert.ok(minted.ticket.startsWith("rtk1."));
      assert.equal(minted.ws_subprotocol, `drippy-ticket.${minted.ticket}`);

      // Browser EventSource SSE with ?ticket=rtk1... returns 200
      const sseRes = await fetch(
        `${worker.baseUrl}/v1/rooms/lobby/stream?ticket=${encodeURIComponent(minted.ticket)}`,
        { headers: { Accept: "text/event-stream" } }
      );
      assert.equal(sseRes.status, 200);
      assert.match(await sseRes.text(), /ws-ticket-route-ok/);

      // Browser WebSocket upgrade with Sec-WebSocket-Protocol: drippy-realtime, drippy-ticket.rtk1...
      const ws = new WebSocket(`ws://127.0.0.1:${worker.port}/v1/rooms/lobby/ws`, [
        "drippy-realtime",
        minted.ws_subprotocol,
      ]);
      const welcome = await new Promise((resolve, reject) => {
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
      assert.equal(welcome.type, "welcome");
      assert.equal(welcome.room_id, "lobby");
      ws.close();
    } finally {
      await worker.close();
    }
  });

  // =========================================================================
  // 5. Two-Phase SQL Planner Guardrails (>100 params -> 422, unknown col -> 400, read-only sql_query write -> 403)
  // =========================================================================
  await test("5. Two-phase SQL planner guardrails: unknown column (400 SQL_COLUMN_INVALID), read-only sql_query write (403 SQL_READ_ONLY_VIOLATION), and >100 bound params (422 SQL_PARAM_LIMIT_EXCEEDED)", async () => {
    const sqlDir = path.join(tmpRoot, "sql-planner-svc");
    const sqlPersist = path.join(tmpRoot, "sql-planner-persist");
    fs.mkdirSync(sqlDir, { recursive: true });
    fs.mkdirSync(sqlPersist, { recursive: true });

    const placeholders105 = Array.from({ length: 105 }, () => "?").join(",");
    const paramsJson105 = JSON.stringify(Array.from({ length: 105 }, (_, i) => i + 1));

    fs.writeFileSync(
      path.join(sqlDir, "service.blood"),
      `namespace sql_planner_svc

// @drippy.service name="sql-planner-svc" version="1.0.1" description="Two-phase SQL planner guardrail tests" cors="*"
// @drippy.binding kind="sql" name="DB"
// @drippy.table name="items" scope="global" fields="id:str,title:str,qty:i64"
// @drippy.table name="local_notes" scope="shard" shard="tid" fields="id:str,tid:str,title:str"

/// @drippy.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route GET /v1/guard/unknown-column summary="Filter by undeclared @drippy.table column" tier="read_only" cost=1
/// @drippy.needs cf.Db
pub fn handle_unknown_column(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_db_select("items", "{\\"nonexistent_col\\":\\"x\\"}", "", 10u32))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route GET /v1/guard/readonly-write summary="Attempt DELETE inside read-only drippy_sql_query" tier="read_only" cost=1
/// @drippy.needs cf.Db
pub fn handle_readonly_write(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_sql_query("DB", "DELETE FROM items", "[]"))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route GET /v1/guard/param-limit summary="Exceed 100 SQLite bound parameters" tier="read_only" cost=1
/// @drippy.needs cf.Db
pub fn handle_param_limit(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_sql_query("DB", "SELECT 1 WHERE 1 IN (${placeholders105})", "${paramsJson105}"))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route POST /v1/guard/auto-pk summary="Insert omitted-PK row via LOCAL_SQL" tier="mutating" cost=1
/// @drippy.needs cf.Db
pub fn handle_auto_pk(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_db_insert("local_notes", "{\\"title\\":\\"identical-payload\\"}"))
    }
    drippy_json(201u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route POST /v1/guard/rollback-multistep summary="Step 0 insert followed by Step 1 failure rolls back SQLite" tier="mutating" cost=1
/// @drippy.needs cf.Db
pub fn handle_rollback_multistep(ctx: DrippyCtx) -> DrippyResp {
    if ctx.step == 0u8 {
        return drippy_await(drippy_db_insert("local_notes", "{\\"title\\":\\"rolled-back-note\\"}"))
    }
    if ctx.step == 1u8 {
        return drippy_await(drippy_db_select("local_notes", "{\\"bad_col\\":\\"x\\"}", "", 5u32))
    }
    drippy_json(200u16, ctx.effect_result(1u64) ?? "{}")
}

/// @drippy.route GET /v1/guard/list-notes summary="List local_notes rows" tier="read_only" cost=1
/// @drippy.needs cf.Db
pub fn handle_list_notes(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_db_select("local_notes", "{}", "", 50u32))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}
`
    );

    // In BloodWorker 2.1 (HF-04), build-time `verifyServiceSql` catches the deliberate 105-param query statically
    // with `SQL_PREPARE_INVALID` (exit 1) while still emitting the compiled worker artifact so we can also prove
    // every runtime SQL planner guardrail (400/403/422/rollback) on live workerd.
    const verifyRes = spawnSync("node", [DRIPPY_BIN, "verify", sqlDir], { encoding: "utf8" });
    assert.equal(verifyRes.status, 1, "Expected build-time SQL_PREPARE_INVALID on deliberate 105-param query");
    const verified = JSON.parse(verifyRes.stdout);
    assert.equal(verified.ok, false);
    assert.equal(verified.sqlVerify?.ok, false);
    assert.ok(verified.sqlVerify?.diagnostics?.some((d) => d.code === "SQL_PREPARE_INVALID"));

    const worker = await bootPrintedWorker(path.join(sqlDir, ".drippy/sql-planner-svc"), sqlPersist);
    try {
      const hdrs = { Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}` };

      const colRes = await fetch(`${worker.baseUrl}/v1/guard/unknown-column`, { headers: hdrs });
      assert.equal(colRes.status, 400);
      assert.equal((await colRes.json()).code, PROTOCOL.ERRORS.SQL_COLUMN_INVALID);

      const roWriteRes = await fetch(`${worker.baseUrl}/v1/guard/readonly-write`, { headers: hdrs });
      assert.equal(roWriteRes.status, 403);
      assert.equal((await roWriteRes.json()).code, PROTOCOL.ERRORS.SQL_READ_ONLY_VIOLATION);

      const paramLimitRes = await fetch(`${worker.baseUrl}/v1/guard/param-limit`, { headers: hdrs });
      assert.equal(paramLimitRes.status, 422);
      assert.equal((await paramLimitRes.json()).code, PROTOCOL.ERRORS.SQL_PARAM_LIMIT_EXCEEDED);

      // Two back-to-back non-idempotent omitted-PK inserts with identical JSON payloads generate distinct PKs (no 409 collision)
      const pk1Res = await fetch(`${worker.baseUrl}/v1/guard/auto-pk`, { method: "POST", headers: hdrs });
      const pk2Res = await fetch(`${worker.baseUrl}/v1/guard/auto-pk`, { method: "POST", headers: hdrs });
      assert.equal(pk1Res.status, 201);
      assert.equal(pk2Res.status, 201);
      const pk1 = (await pk1Res.json()).id;
      const pk2 = (await pk2Res.json()).id;
      assert.ok(typeof pk1 === "string" && pk1.startsWith("id_"));
      assert.ok(typeof pk2 === "string" && pk2.startsWith("id_"));
      assert.notEqual(pk1, pk2, "Distinct requests with omitted PK and identical payloads must not collide");

      // Multi-step sync SQLite transactionSync rollback: Step 0 insert must NOT persist if Step 1 fails
      const rbRes = await fetch(`${worker.baseUrl}/v1/guard/rollback-multistep`, { method: "POST", headers: hdrs });
      assert.equal(rbRes.status, 400);
      assert.equal((await rbRes.json()).code, PROTOCOL.ERRORS.SQL_COLUMN_INVALID);
      const notesAfterRb = await (await fetch(`${worker.baseUrl}/v1/guard/list-notes`, { headers: hdrs })).json();
      assert.equal(
        (notesAfterRb.rows || []).some((r) => r.title === "rolled-back-note"),
        false,
        "Step 0 SQLite insert must be rolled back when Step 1 fails inside transactionSync"
      );
    } finally {
      await worker.close();
    }
  });

  // =========================================================================
  // 6. Deploy & Secrets Hardening (`cli/provision.mjs` & `cli/secrets.mjs`)
  // =========================================================================
  await test("6. Deploy & secrets hardening: zero argv secret/password leaks, OAuth/RPC secret readiness, staged 5% canary abort+rollback, DROP COLUMN canary block & live cf resource adoption", async () => {
    // 6a. pushSecrets (Worker Secrets + Secrets Store) NEVER puts plaintext secret values in commands or execFn argv
    const secSvcDir = path.join(tmpRoot, "sec-hardening");
    fs.mkdirSync(secSvcDir, { recursive: true });
    const secSpec = parseBloodSpec(
      `namespace sec_hardening
// @drippy.service name="sec-hardening" version="1.0.1"
// @drippy.secret WORKER_TOKEN
// @drippy.secret STORE_API_KEY store="secrets_store" store_id="store-123"
/// @drippy.route GET /health tier="read_only"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`,
      path.join(secSvcDir, "service.blood"),
      secSvcDir
    );

    const canaryWorkerSec = "wk_SUPER_SECRET_PLAINTEXT_CANARY_887766";
    const canaryStoreSec = "ss_SUPER_SECRET_PLAINTEXT_CANARY_554433";
    const canaryApiKeys = JSON.stringify([
      { token: "ak_SUPER_SECRET_PLAINTEXT_CANARY_221100", principal: "ops", scope: "admin", maxBudget: 1000 },
    ]);
    const capturedSecArgv = [];
    const pushedLive = pushSecrets(secSpec, secSvcDir, {
      env: "prod",
      dryRun: false,
      checkDevVars: false,
      values: {
        DRIPPY_API_KEYS: canaryApiKeys,
        WORKER_TOKEN: canaryWorkerSec,
        STORE_API_KEY: canaryStoreSec,
      },
      execFn: (bin, args) => {
        capturedSecArgv.push([bin, ...args]);
        return { stdout: JSON.stringify({ ok: true }) };
      },
    });
    assert.equal(pushedLive.ok, true);
    const secSerialized = JSON.stringify({ commands: pushedLive.commands, argv: capturedSecArgv });
    assert.equal(secSerialized.includes(canaryWorkerSec), false, "Worker secret plaintext leaked into argv!");
    assert.equal(secSerialized.includes(canaryStoreSec), false, "Secrets Store plaintext leaked into argv!");
    assert.equal(
      secSerialized.includes("ak_SUPER_SECRET_PLAINTEXT_CANARY_221100"),
      false,
      "DRIPPY_API_KEYS plaintext leaked into argv!"
    );

    // 6b. deployServiceWithCf (Hyperdrive origin.password) NEVER puts plaintext password in commands or execFn argv
    const hdDir = path.join(tmpRoot, "hd-hardening");
    const hdDrippy = path.join(hdDir, ".drippy");
    const hdOut = path.join(hdDrippy, "hd-hardening");
    fs.mkdirSync(hdOut, { recursive: true });
    const hdSpec = parseBloodSpec(
      `namespace hd_hardening
// @drippy.service name="hd-hardening" version="1.0.1"
// @drippy.binding kind="postgres" name="PG_DB"
/// @drippy.route GET /health tier="read_only"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`,
      path.join(hdDir, "service.blood"),
      hdDir
    );
    const canaryPgPassword = "pg_SUPER_SECRET_DB_PASSWORD_990011";
    const capturedHdArgv = [];
    const hdDeploy = await deployServiceWithCf(
      { spec: hdSpec, drippyRoot: hdDrippy, outDir: hdOut },
      {
        env: "prod",
        dryRun: false,
        driver: "cf",
        skipSecretCheck: true,
        hyperdriveOrigins: {
          PG_DB: {
            host: "pg.internal.example",
            port: 5432,
            database: "prod",
            user: "drippy",
            password: canaryPgPassword,
            scheme: "postgres",
          },
        },
        execFn: (bin, args) => {
          capturedHdArgv.push([bin, ...args]);
          if (args.join(" ").includes("hyperdrive") && args.join(" ").includes("create")) {
            return { stdout: JSON.stringify({ id: "hd-uuid-001" }) };
          }
          if (args.join(" ").includes("list")) {
            return { stdout: JSON.stringify([]) };
          }
          return { stdout: JSON.stringify({ version_id: "ver-hd-1" }) };
        },
      }
    );
    assert.equal(hdDeploy.ok, true);
    const hdSerialized = JSON.stringify({ commands: hdDeploy.commands, argv: capturedHdArgv });
    assert.equal(hdSerialized.includes(canaryPgPassword), false, "Hyperdrive origin password leaked into argv!");

    // 6c. checkSecretReadiness fails closed for @drippy.mcp oauth=true and @drippy.use
    const oauthOnlySpec = parseBloodSpec(
      `namespace oauth_ready
// @drippy.service name="oauth-ready" version="1.0.1"
// @drippy.mcp oauth=true scopes="read,write"
/// @drippy.route GET /health tier="read_only"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`,
      path.join(tmpRoot, "oauth-ready.blood"),
      tmpRoot
    );
    const oauthMissing = checkSecretReadiness(oauthOnlySpec, {
      checkDevVars: false,
      checkProcessEnv: false,
      existingSecrets: ["DRIPPY_API_KEYS"],
    });
    assert.equal(oauthMissing.ok, false, "@drippy.mcp oauth=true must fail secret readiness without OAuth/approval secret");
    assert.ok(
      oauthMissing.missing.includes("DRIPPY_OAUTH_SECRET") || oauthMissing.missing.includes("DRIPPY_APPROVAL_SECRET")
    );
    const oauthPresent = checkSecretReadiness(oauthOnlySpec, {
      checkDevVars: false,
      checkProcessEnv: false,
      existingSecrets: ["DRIPPY_API_KEYS", "DRIPPY_OAUTH_SECRET"],
    });
    assert.equal(oauthPresent.ok, true);

    const useOnlySpec = parseBloodSpec(
      `namespace rpc_ready
// @drippy.service name="rpc-ready" version="1.0.1"
// @drippy.use service="billing-ledger"
/// @drippy.route GET /health tier="read_only"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`,
      path.join(tmpRoot, "rpc-ready.blood"),
      tmpRoot
    );
    const rpcMissing = checkSecretReadiness(useOnlySpec, {
      checkDevVars: false,
      checkProcessEnv: false,
      existingSecrets: ["DRIPPY_API_KEYS"],
    });
    assert.equal(rpcMissing.ok, false, "@drippy.use must fail secret readiness without DRIPPY_FABRIC_RPC_SECRET");
    assert.ok(rpcMissing.missing.includes("DRIPPY_FABRIC_RPC_SECRET"));

    // 6d. Staged --canary aborts and rolls back at 5% without promoting to 25% or 100%
    const canDir = path.join(tmpRoot, "canary-staged");
    const canDrippy = path.join(canDir, ".drippy");
    const canOut = path.join(canDrippy, "canary-staged");
    fs.mkdirSync(path.join(canOut, "contracts"), { recursive: true });
    fs.mkdirSync(path.join(canOut, "migrations"), { recursive: true });
    const canSpec = parseBloodSpec(
      `namespace canary_staged
// @drippy.service name="canary-staged" version="1.0.1"
/// @drippy.route GET /health tier="read_only"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{\\"status\\":\\"ok\\"}") }
`,
      path.join(canDir, "service.blood"),
      canDir
    );
    const expectedOa = JSON.stringify({ openapi: "3.1.0", info: { title: "canary-staged", version: "1.0.1" }, paths: {} });
    fs.writeFileSync(path.join(canOut, "contracts/openapi.json"), expectedOa);

    // Seed baseline deployment version `ver-baseline-1`
    await deployServiceWithCf(
      { spec: canSpec, drippyRoot: canDrippy, outDir: canOut },
      {
        env: "staging",
        dryRun: false,
        driver: "cf",
        skipSecretCheck: true,
        execFn: (_bin, args) => {
          if (args.join(" ").includes("list")) return { stdout: "[]" };
          return { stdout: JSON.stringify({ version_id: "ver-baseline-1" }) };
        },
      }
    );

    const stagedCalls = [];
    const failedCanary = await deployServiceWithCf(
      { spec: canSpec, drippyRoot: canDrippy, outDir: canOut },
      {
        env: "staging",
        dryRun: false,
        driver: "cf",
        skipSecretCheck: true,
        canary: true,
        canaryUrl: "https://api.example.com",
        execFn: (_bin, args) => {
          stagedCalls.push(args);
          const j = args.join(" ");
          if (j.includes("list")) return { stdout: "[]" };
          if (j.includes("versions upload") || j === "deploy") {
            return { stdout: JSON.stringify({ version_id: "ver-canary-bad-2" }) };
          }
          return { stdout: JSON.stringify({ ok: true }) };
        },
        fetchFn: async () => new Response("Canary 500 failure at 5%", { status: 500 }),
      }
    );
    assert.equal(failedCanary.ok, false);
    assert.equal(failedCanary.rolledBack, true);

    const deploymentCmds = stagedCalls
      .filter((a) => a.join(" ").startsWith("workers deployments create"))
      .map((a) => a.join(" "));
    assert.ok(
      deploymentCmds.some((c) => c.includes("ver-canary-bad-2") && c.includes('"percentage":5')),
      "Expected 5% canary traffic split deployment"
    );
    assert.equal(
      deploymentCmds.some((c) => c.includes("ver-canary-bad-2") && c.includes('"percentage":25')),
      false,
      "Must NOT promote failed 5% canary to 25%"
    );
    assert.equal(
      deploymentCmds.some((c) => c.includes("ver-canary-bad-2") && c.includes('"percentage":100')),
      false,
      "Must NOT promote failed 5% canary to 100%"
    );
    assert.ok(
      deploymentCmds.some((c) => c.includes("ver-baseline-1") && c.includes('"percentage":100')),
      "Expected immediate 100% rollback to ver-baseline-1"
    );

    // 6e. Destructive `DROP COLUMN` SQL is blocked during `--canary`
    const dropDir = path.join(tmpRoot, "canary-drop-lock");
    const dropDrippy = path.join(dropDir, ".drippy");
    const dropOut = path.join(dropDrippy, "canary-drop-lock");
    fs.mkdirSync(path.join(dropOut, "contracts"), { recursive: true });
    fs.mkdirSync(path.join(dropOut, "migrations"), { recursive: true });
    fs.writeFileSync(path.join(dropOut, "contracts/openapi.json"), expectedOa);
    const dropSpecV1 = parseBloodSpec(
      `namespace canary_drop_lock
// @drippy.service name="canary-drop-lock" version="1.0.0"
// @drippy.table name="orders" scope="global" fields="id:str,total_cents:i64,legacy_col:str"
/// @drippy.route GET /health tier="read_only"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`,
      path.join(dropDir, "service.blood"),
      dropDir
    );
    const dropSpecV2 = parseBloodSpec(
      `namespace canary_drop_lock
// @drippy.service name="canary-drop-lock" version="1.0.1"
// @drippy.table name="orders" scope="global" fields="id:str,total_cents:i64"
/// @drippy.route GET /health tier="read_only"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`,
      path.join(dropDir, "service.blood"),
      dropDir
    );
    fs.writeFileSync(path.join(dropOut, "migrations/0002_drop_column.sql"), "ALTER TABLE orders DROP COLUMN legacy_col;\n");

    await assert.rejects(
      () =>
        deployServiceWithCf(
          { spec: dropSpecV2, drippyRoot: dropDrippy, outDir: dropOut },
          {
            env: "staging",
            dryRun: false,
            driver: "cf",
            skipSecretCheck: true,
            canary: true,
            canaryUrl: "https://api.example.com",
            oldSpec: dropSpecV1,
            migrationSql: "ALTER TABLE orders DROP COLUMN legacy_col;",
            execFn: (_bin, args) => {
              if (args.join(" ").startsWith("d1 create")) {
                return { stdout: JSON.stringify({ uuid: "d1-drop-1", name: "staging-canary-drop-lock-db" }) };
              }
              if (args.join(" ").includes("list")) return { stdout: "[]" };
              return { stdout: JSON.stringify({ version_id: "ver-drop-1", bookmark: "bm-1" }) };
            },
            fetchFn: async (url) => {
              if (url.endsWith("/openapi.json")) return new Response(expectedOa, { status: 200 });
              if (url.endsWith("/_bench/router")) return new Response("Not Found", { status: 404 });
              return new Response("{}", { status: 200 });
            },
          }
        ),
      /CANARY_DESTRUCTIVE_MIGRATION_BLOCKED/
    );

    // Also verify AST-only column removal against persisted deploy-state.staging.json (zero raw DROP COLUMN SQL) is blocked!
    fs.unlinkSync(path.join(dropOut, "migrations/0002_drop_column.sql"));
    await deployServiceWithCf(
      { spec: dropSpecV1, drippyRoot: dropDrippy, outDir: dropOut },
      {
        env: "staging",
        dryRun: false,
        driver: "cf",
        skipSecretCheck: true,
        execFn: (_bin, args) => {
          if (args.join(" ").startsWith("d1 create")) {
            return { stdout: JSON.stringify({ uuid: "d1-drop-1", name: "staging-canary-drop-lock-db" }) };
          }
          if (args.join(" ").includes("list")) return { stdout: "[]" };
          return { stdout: JSON.stringify({ version_id: "ver-v1-active", bookmark: "bm-1" }) };
        },
      }
    );
    await assert.rejects(
      () =>
        deployServiceWithCf(
          { spec: dropSpecV2, drippyRoot: dropDrippy, outDir: dropOut },
          {
            env: "staging",
            dryRun: false,
            driver: "cf",
            skipSecretCheck: true,
            canary: true,
            canaryUrl: "https://api.example.com",
            execFn: () => ({ stdout: JSON.stringify({ version_id: "ver-v2-drop" }) }),
          }
        ),
      /CANARY_DESTRUCTIVE_MIGRATION_BLOCKED/
    );

    // 6f. Live `cf` list adoption when `deploy-state.<env>.json` is empty
    const adoptDir = path.join(tmpRoot, "adopt-live");
    const adoptDrippy = path.join(adoptDir, ".drippy");
    const adoptOut = path.join(adoptDrippy, "adopt-live");
    fs.mkdirSync(adoptOut, { recursive: true });
    const adoptSpec = parseBloodSpec(
      `namespace adopt_live
// @drippy.service name="adopt-live" version="1.0.1"
// @drippy.binding kind="sql" name="APP_DB"
// @drippy.binding kind="kv" name="CACHE_KV"
/// @drippy.route GET /health tier="read_only"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`,
      path.join(adoptDir, "service.blood"),
      adoptDir
    );
    assert.equal(fs.existsSync(path.join(adoptDrippy, "deploy-state.staging.json")), false);

    const adoptCreateCalls = [];
    const adoptedDeploy = await deployServiceWithCf(
      { spec: adoptSpec, drippyRoot: adoptDrippy, outDir: adoptOut },
      {
        env: "staging",
        dryRun: false,
        driver: "cf",
        skipSecretCheck: true,
        execFn: (_bin, args) => {
          const joined = args.join(" ");
          if (joined.startsWith("d1 list")) {
            return {
              stdout: JSON.stringify([
                { uuid: "d1-adopted-live-9001", id: "d1-adopted-live-9001", name: "staging-adopt-live-app-db" },
              ]),
            };
          }
          if (joined.startsWith("kv namespaces list") || joined.startsWith("kv list")) {
            return {
              stdout: JSON.stringify([
                {
                  id: "kv-adopted-live-9002",
                  title: "staging-adopt-live-cache-kv",
                  name: "staging-adopt-live-cache-kv",
                },
              ]),
            };
          }
          if (joined.includes("list")) {
            return { stdout: "[]" };
          }
          if (joined.startsWith("d1 create") || joined.startsWith("kv namespaces create")) {
            adoptCreateCalls.push(joined);
            return { stdout: JSON.stringify({ id: "should-not-create" }) };
          }
          if (joined.startsWith("d1 time-travel get-bookmark")) {
            return { stdout: JSON.stringify({ bookmark: "bm-adopted-001" }) };
          }
          return { stdout: JSON.stringify({ version_id: "ver-adopted-1", ok: true }) };
        },
      }
    );
    assert.equal(adoptedDeploy.ok, true);
    assert.deepEqual(adoptCreateCalls, [], "Must adopt existing live D1/KV resources without running create");
    const adoptedState = loadDeployState(adoptDrippy, "staging");
    assert.equal(adoptedState.resources.d1.APP_DB?.id, "d1-adopted-live-9001");
    assert.equal(adoptedState.resources.kv.CACHE_KV?.id, "kv-adopted-live-9002");
  });

  // =========================================================================
  // 7. Stateless /health (>130 calls), 429 Retry-After, DRIPPY_API_KEYS object-map + dev-key merge, & HMAC-only webhooks
  // =========================================================================
  await test("7. Live workerd regressions: stateless GET /health (>130 calls), 429 AGENT_BUDGET_EXHAUSTED Retry-After, DRIPPY_API_KEYS object-map + dev-key merge, and HMAC-only verify_hmac webhook", async () => {
    const regDir = path.join(tmpRoot, "reg-hardening-svc");
    const regPersist = path.join(tmpRoot, "reg-hardening-persist");
    fs.mkdirSync(regDir, { recursive: true });
    fs.mkdirSync(regPersist, { recursive: true });

    const hookSecret = "whsec_live_hardening_regression_secret_98765";
    fs.writeFileSync(
      path.join(regDir, "service.blood"),
      `namespace reg_hardening_svc

// @drippy.service name="reg-hardening-svc" version="1.0.1" description="Hardening regression E2E service" cors="*"
// @drippy.secret HOOK_SECRET

/// @drippy.route GET /health summary="Stateless health check" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route GET /v1/costly summary="Costly read endpoint for budget test" tier="read_only" cost=2
pub fn handle_costly(ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"principal\\":\\"\${drippy_json_escape(ctx.principal)}\\"}")
}

/// @drippy.route POST /v1/hooks/test summary="HMAC-only webhook endpoint" tier="mutating" cost=1 verify_hmac="HOOK_SECRET"
pub fn handle_hook(ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"verified\\":true,\\"bytes\\":\${ctx.body.len()}}")
}
`
    );

    execFileSync("node", [DRIPPY_BIN, "build", regDir, "--fast"], { encoding: "utf8" });
    const regOutDir = path.join(regDir, ".drippy/reg-hardening-svc");
    const apiKeysMap = JSON.stringify({
      tok_obj_map_small: {
        principal: "obj_map_agent",
        scope: "standard",
        maxBudget: 3,
        shards: ["*"],
      },
    });
    fs.writeFileSync(
      path.join(regOutDir, ".dev.vars"),
      `DRIPPY_API_KEYS=${apiKeysMap}\nHOOK_SECRET=${hookSecret}\n`
    );

    const worker = await bootPrintedWorker(regOutDir, regPersist);
    try {
      // 7a. >130 back-to-back unauthenticated GET /health calls ALL return 200 (never 429)
      for (let i = 0; i < 135; i++) {
        const res = await fetch(`${worker.baseUrl}/health`);
        assert.equal(res.status, 200, `GET /health call #${i + 1} returned ${res.status} instead of 200`);
      }

      // 7b. DRIPPY_API_KEYS object-map format works AND merges with drippy_dev_* keys in dev mode
      const devKeyRes = await fetch(`${worker.baseUrl}/v1/costly`, {
        headers: { Authorization: `Bearer ${PROTOCOL.DEV_KEYS.STANDARD}` },
      });
      assert.equal(devKeyRes.status, 200, "drippy_dev_* key must remain merged with DRIPPY_API_KEYS in dev mode");

      const mapKeyRes1 = await fetch(`${worker.baseUrl}/v1/costly`, {
        headers: { Authorization: "Bearer tok_obj_map_small" },
      });
      assert.equal(mapKeyRes1.status, 200, "DRIPPY_API_KEYS object-map token must authenticate");
      const mapBody1 = await mapKeyRes1.json();
      assert.equal(mapBody1.principal, "obj_map_agent");

      // 7c. Second call exhausts maxBudget=3 (cost=2+2=4 > 3) -> 429 AGENT_BUDGET_EXHAUSTED with valid numeric Retry-After
      const mapKeyRes2 = await fetch(`${worker.baseUrl}/v1/costly`, {
        headers: { Authorization: "Bearer tok_obj_map_small" },
      });
      assert.equal(mapKeyRes2.status, 429, "Expected 429 AGENT_BUDGET_EXHAUSTED on budget exhaustion");
      const retryAfter = mapKeyRes2.headers.get("Retry-After");
      assert.ok(retryAfter && /^\d+$/.test(retryAfter) && Number(retryAfter) > 0, `Expected positive numeric Retry-After header, got: ${retryAfter}`);
      const exhaustedJson = await mapKeyRes2.json();
      assert.equal(exhaustedJson.code, "AGENT_BUDGET_EXHAUSTED");

      // 7d. verify_hmac route accepts valid HMAC-only webhooks WITHOUT Bearer token (200/201) and rejects missing/bad HMAC (401)
      const hookPayload = JSON.stringify({ event: "invoice.paid", id: "evt_42" });

      const missingHmacRes = await fetch(`${worker.baseUrl}/v1/hooks/test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: hookPayload,
      });
      assert.equal(missingHmacRes.status, 401, "Missing HMAC signature must return 401");

      const badHmacRes = await fetch(`${worker.baseUrl}/v1/hooks/test`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Webhook-Signature": "v1=0000000000000000000000000000000000000000000000000000000000000000",
        },
        body: hookPayload,
      });
      assert.equal(badHmacRes.status, 401, "Invalid HMAC signature must return 401");

      const validSig = crypto.createHmac("sha256", hookSecret).update(hookPayload).digest("hex");
      const validHmacRes = await fetch(`${worker.baseUrl}/v1/hooks/test`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Webhook-Signature": `v1=${validSig}`,
        },
        body: hookPayload,
      });
      assert.ok(
        validHmacRes.status === 200 || validHmacRes.status === 201,
        `Valid HMAC-only webhook without Bearer token must return 200/201, got ${validHmacRes.status}`
      );
    } finally {
      await worker.close();
    }
  });

  // =========================================================================
  // 8. v1.2.0 Hardening: Multi-Key idemp+nonce Serialization, ?simulate=true Live Read + Write Block, & SQL Driver Tree-Shaking
  // =========================================================================
  await test("8. v1.2.0 hardening: multi-key idemp+nonce serialization on concurrent async requires_approval, ?simulate=true live DO SQLite read + formal write block, and SQL driver tree-shaking", async () => {
    const t8Dir = path.join(tmpRoot, "v12-hardening-svc");
    const t8Persist = path.join(tmpRoot, "v12-hardening-persist");
    fs.mkdirSync(t8Dir, { recursive: true });
    fs.mkdirSync(t8Persist, { recursive: true });

    fs.writeFileSync(
      path.join(t8Dir, "service.blood"),
      `namespace v12_hardening_svc

// @drippy.service name="v12-hardening-svc" version="1.2.0" description="v1.2.0 hardening E2E service" cors="*"
// @drippy.binding kind="kv" name="T8_KV"
// @drippy.table name="sim_items" scope="do" fields="id:str,title:str,qty:i64"

/// @drippy.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route POST /v1/approved-kv summary="Approval-gated async KV write" tier="requires_approval" cost=2 idempotent=true
/// @drippy.needs cf.Kv
pub fn handle_approved_kv(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_kv_put("T8_KV", "approved_key", ctx.body, 60u32))
    }
    drippy_json(201u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route POST /v1/sim/items summary="Insert item into DO SQLite table" tier="mutating" cost=2 idempotent=true
/// @drippy.needs cf.Db
pub fn handle_sim_insert(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        let id_v = drippy_json_str(ctx.body, "id") ?? "item_1"
        let title_v = drippy_json_str(ctx.body, "title") ?? "Seed"
        let qty_v = drippy_json_i64(ctx.body, "qty") ?? 1i64
        let row = "{\\"id\\":\\"\${drippy_json_escape(id_v)}\\",\\"title\\":\\"\${drippy_json_escape(title_v)}\\",\\"qty\\":\${qty_v}}"
        return drippy_await(drippy_db_insert("sim_items", row))
    }
    drippy_json(201u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route POST /v1/sim/write summary="Mutating write route blocked during ?simulate=true" tier="mutating" cost=2 idempotent=true
/// @drippy.needs cf.Db
pub fn handle_sim_write(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        let id_v = drippy_json_str(ctx.body, "id") ?? "blocked_row_1"
        let title_v = drippy_json_str(ctx.body, "title") ?? "Must Not Persist"
        let qty_v = drippy_json_i64(ctx.body, "qty") ?? 99i64
        let row = "{\\"id\\":\\"\${drippy_json_escape(id_v)}\\",\\"title\\":\\"\${drippy_json_escape(title_v)}\\",\\"qty\\":\${qty_v}}"
        return drippy_await(drippy_db_insert("sim_items", row))
    }
    drippy_json(201u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route POST /v1/sim/preview summary="Mutating route reading live DO SQLite state" tier="mutating" cost=2 idempotent=true
/// @drippy.needs cf.Db
pub fn handle_sim_preview(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_db_select("sim_items", "{}", "id ASC", 20u32))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{\\"rows\\":[],\\"count\\":0}")
}

/// @drippy.route GET /v1/sim/items summary="List DO SQLite sim_items" tier="read_only" cost=1
/// @drippy.needs cf.Db
pub fn handle_sim_list(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_db_select("sim_items", "{}", "id ASC", 20u32))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{\\"rows\\":[],\\"count\\":0}")
}
`
    );

    execFileSync("node", [DRIPPY_BIN, "build", t8Dir, "--fast"], { encoding: "utf8" });
    const t8OutDir = path.join(t8Dir, ".drippy/v12-hardening-svc");
    assert.equal(
      fs.existsSync(path.join(t8OutDir, "runtime/service-sql-driver.ts")),
      true,
      "Service with @drippy.table must copy runtime/service-sql-driver.ts"
    );
    const t8WorkerSrc = fs.readFileSync(path.join(t8OutDir, "worker.ts"), "utf8");
    assert.match(t8WorkerSrc, /from "\.\/runtime\/service-sql-driver"/);
    assert.match(t8WorkerSrc, /registerSqlDriver\(defaultServiceSqlDriver\)/);

    const worker = await bootPrintedWorker(t8OutDir, t8Persist);
    try {
      // 8a. Multi-key idemp + nonce serialization: two concurrent admin requests with the SAME single-use v2 nonce
      //     and DISTINCT Idempotency-Key headers hitting async requires_approval KV route -> strictly 1 succeeds, 1 gets 403!
      const approvedBody = JSON.stringify({ action: "rotate_key", target: "prod" });
      const payloadHash = crypto.createHash("sha256").update(approvedBody).digest("hex");
      const expMs = Date.now() + 60_000;
      const sharedNonce = `t8nonce_${crypto.randomBytes(8).toString("hex")}`;
      const signMsg = `v2\ndev_admin\nPOST\n/v1/approved-kv\n${payloadHash}\n${expMs}\n${sharedNonce}`;
      const sigHex = crypto.createHmac("sha256", DEV_APPROVAL_SECRET).update(signMsg).digest("hex");
      const approvalToken = `v2.${expMs}.${sharedNonce}.${sigHex}`;

      const [c1, c2] = await Promise.all([
        fetch(`${worker.baseUrl}/v1/approved-kv`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}`,
            "Content-Type": "application/json",
            "X-Approval-Token": approvalToken,
            "Idempotency-Key": "t8-distinct-idem-1",
          },
          body: approvedBody,
        }),
        fetch(`${worker.baseUrl}/v1/approved-kv`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}`,
            "Content-Type": "application/json",
            "X-Approval-Token": approvalToken,
            "Idempotency-Key": "t8-distinct-idem-2",
          },
          body: approvedBody,
        }),
      ]);
      const pair = [
        { status: c1.status, body: await c1.json() },
        { status: c2.status, body: await c2.json() },
      ];
      const okReplies = pair.filter((r) => r.status === 200 || r.status === 201);
      const deniedReplies = pair.filter((r) => r.status === 403);
      assert.equal(
        okReplies.length,
        1,
        `Expected strictly 1 2xx for concurrent shared-nonce distinct-idemp requests, got: ${JSON.stringify(pair)}`
      );
      assert.equal(
        deniedReplies.length,
        1,
        `Expected strictly 1 403 for concurrent shared-nonce distinct-idemp requests, got: ${JSON.stringify(pair)}`
      );
      assert.equal(deniedReplies[0].body.code, "APPROVAL_NONCE_REPLAYED");

      // 8b. ?simulate=true auth/scope/live-state-read/write-block checks
      const stdHdrs = {
        Authorization: `Bearer ${PROTOCOL.DEV_KEYS.STANDARD}`,
        "Content-Type": "application/json",
      };
      const seedRes = await fetch(`${worker.baseUrl}/v1/sim/items`, {
        method: "POST",
        headers: stdHdrs,
        body: JSON.stringify({ id: "seed_1", title: "Live DO Row", qty: 7 }),
      });
      assert.equal(seedRes.status, 201);
      const budgetAfterSeed = Number(seedRes.headers.get("X-Drippy-Budget-Remaining"));

      // Unauthenticated POST /v1/sim/preview?simulate=true -> 401 UNAUTHENTICATED
      const simUnauthRes = await fetch(`${worker.baseUrl}/v1/sim/preview?simulate=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(simUnauthRes.status, 401, "Unauthenticated ?simulate=true on mutating route must return 401");
      assert.equal((await simUnauthRes.json()).code, PROTOCOL.ERRORS.UNAUTHENTICATED);

      // ReadOnly Bearer POST /v1/sim/preview?simulate=true -> 403 SCOPE_READ_ONLY
      const simRoRes = await fetch(`${worker.baseUrl}/v1/sim/preview?simulate=true`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.READ_ONLY}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(simRoRes.status, 403, "ReadOnly Bearer ?simulate=true on mutating route must return 403 SCOPE_READ_ONLY");
      assert.equal((await simRoRes.json()).code, PROTOCOL.ERRORS.SCOPE_READ_ONLY);

      // Standard Bearer POST /v1/sim/preview?simulate=true -> 200, X-Drippy-Simulated: true, real seeded row visible
      const simReadRes = await fetch(`${worker.baseUrl}/v1/sim/preview?simulate=true`, {
        method: "POST",
        headers: { ...stdHdrs, "Idempotency-Key": "t8-sim-never-store" },
        body: "{}",
      });
      assert.equal(simReadRes.status, 200);
      assert.equal(simReadRes.headers.get("X-Drippy-Simulated"), "true");
      assert.equal(simReadRes.headers.get("X-Drippy-Idempotency"), "none");
      const budgetAfterSim = Number(simReadRes.headers.get("X-Drippy-Budget-Remaining"));
      assert.ok(
        budgetAfterSim < budgetAfterSeed,
        `Expected ?simulate=true to execute inside DO and decrement budget (${budgetAfterSeed} -> ${budgetAfterSim})`
      );
      const simReadJson = await simReadRes.json();
      assert.equal(simReadJson.count, 1);
      assert.equal(simReadJson.rows[0]?.id, "seed_1");
      assert.equal(simReadJson.rows[0]?.title, "Live DO Row");
      assert.equal(simReadJson.rows[0]?.qty, 7);

      // Standard Bearer POST /v1/sim/write?simulate=true -> formally blocked (403), zero rows written
      const simWriteRes = await fetch(`${worker.baseUrl}/v1/sim/write?simulate=true`, {
        method: "POST",
        headers: stdHdrs,
        body: JSON.stringify({ id: "blocked_row_1", title: "Must Not Persist", qty: 99 }),
      });
      assert.equal(simWriteRes.status, 403, "drippy_db_insert during ?simulate=true must be formally blocked with 403");
      assert.equal(simWriteRes.headers.get("X-Drippy-Simulated"), "true");

      const listAfterSim = await (
        await fetch(`${worker.baseUrl}/v1/sim/items`, { headers: { Authorization: `Bearer ${PROTOCOL.DEV_KEYS.STANDARD}` } })
      ).json();
      assert.equal(listAfterSim.count, 1, "Zero new rows may be written during ?simulate=true");
      assert.equal(
        (listAfterSim.rows || []).some((r) => r.id === "blocked_row_1"),
        false,
        "Blocked simulate insert row must not exist in DO SQLite"
      );
    } finally {
      await worker.close();
    }

    // 8c. Second-stage SQL driver tree-shaking: stateless service with 0 tables/D1 omits runtime/service-sql-driver.ts & import
    const statelessDir = path.join(tmpRoot, "stateless-tree-shake");
    fs.mkdirSync(statelessDir, { recursive: true });
    fs.writeFileSync(
      path.join(statelessDir, "service.blood"),
      `namespace stateless_tree_shake

// @drippy.service name="stateless-tree-shake" version="1.2.0" description="Stateless zero-SQL service for tree-shaking check" cors="*"
// @drippy.pubsub key="room_id" resumable=true

/// @drippy.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}
`
    );
    execFileSync("node", [DRIPPY_BIN, "build", statelessDir, "--fast"], { encoding: "utf8" });
    const statelessOutDir = path.join(statelessDir, ".drippy/stateless-tree-shake");
    assert.equal(
      fs.existsSync(path.join(statelessOutDir, "runtime/service-sql-driver.ts")),
      false,
      "Service with 0 tables/D1 must NOT copy runtime/service-sql-driver.ts"
    );
    const statelessWorkerSrc = fs.readFileSync(path.join(statelessOutDir, "worker.ts"), "utf8");
    assert.equal(
      statelessWorkerSrc.includes("service-sql-driver"),
      false,
      "Service with 0 tables/D1 must NOT import service-sql-driver in worker.ts"
    );
    assert.equal(
      statelessWorkerSrc.includes("registerSqlDriver"),
      false,
      "Service with 0 tables/D1 must NOT emit registerSqlDriver in worker.ts"
    );

    // 8d. Sharded drippy_db_upsert tenant isolation (403 SHARD_MISMATCH) + ?simulate=true across cf.PubSub / cf.State / cf.Shard
    const t8dDir = path.join(tmpRoot, "v12-upsert-fabric-sim");
    const t8dPersist = path.join(tmpRoot, "v12-upsert-fabric-sim-persist");
    fs.mkdirSync(t8dDir, { recursive: true });
    fs.mkdirSync(t8dPersist, { recursive: true });
    fs.writeFileSync(
      path.join(t8dDir, "service.blood"),
      `namespace v12_upsert_fabric_sim

// @drippy.service name="v12-upsert-fabric-sim" version="1.2.0" description="v1.2.0 sharded upsert isolation & fabric simulate E2E" cors="*"
// @drippy.shard key="tenant_id"
// @drippy.state key="tenant_id" adapter="do"
// @drippy.pubsub key="room_id" resumable=true
// @drippy.table name="shared_docs" scope="global" shard="tenant_id" fields="id:str,tenant_id:str,body:str"

/// @drippy.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route PUT /v1/tenants/{tenant_id}/docs summary="Upsert sharded doc in shared global D1 table" tier="mutating" cost=2 shard="tenant_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:tenant_id
pub fn handle_upsert_doc(ctx: DrippyCtx) -> DrippyResp {
    let tid = ctx.path_param("tenant_id") ?? "tenant_a"
    if !ctx.has_effects() {
        let id_v = drippy_json_str(ctx.body, "id") ?? "shared_pk"
        let body_v = drippy_json_str(ctx.body, "body") ?? ""
        let row = "{\\"id\\":\\"\${drippy_json_escape(id_v)}\\",\\"tenant_id\\":\\"\${drippy_json_escape(tid)}\\",\\"body\\":\\"\${drippy_json_escape(body_v)}\\"}"
        return drippy_await(drippy_db_upsert("shared_docs", row))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route GET /v1/tenants/{tenant_id}/docs/{doc_id} summary="Get sharded doc" tier="read_only" cost=1 shard="tenant_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:tenant_id path:doc_id
pub fn handle_get_doc(ctx: DrippyCtx) -> DrippyResp {
    let doc_id = ctx.path_param("doc_id") ?? "shared_pk"
    if !ctx.has_effects() {
        return drippy_await(drippy_db_get("shared_docs", doc_id))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route POST /v1/tenants/{tenant_id}/transfers summary="Sharded ledger transfer" tier="mutating" cost=2 shard="tenant_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.mutation kind="transfer" reversible=true max_stage_ttl_ms=60000
/// @drippy.extract path:tenant_id
/// @drippy.validate from_account:str(2..64) to_account:str(2..64) amount_cents:int(1..1000000)
pub fn handle_transfer(ctx: DrippyCtx) -> DrippyResp {
    drippy_json(202u16, ctx.body)
}
`
    );

    execFileSync("node", [DRIPPY_BIN, "build", t8dDir, "--fast"], { encoding: "utf8" });
    const t8dOutDir = path.join(t8dDir, ".drippy/v12-upsert-fabric-sim");
    fs.writeFileSync(
      path.join(t8dOutDir, ".dev.vars"),
      `DRIPPY_API_KEYS=${JSON.stringify([
        { token: "tok_t8d_tenant_a", principal: "tenant_a_agent", scope: "standard", maxBudget: 500, shards: ["tenant_a"] },
        { token: "tok_t8d_tenant_b", principal: "tenant_b_agent", scope: "standard", maxBudget: 500, shards: ["tenant_b"] },
      ])}\n`
    );

    const t8dWorker = await bootPrintedWorker(t8dOutDir, t8dPersist);
    try {
      const tenantAHdrs = { Authorization: "Bearer tok_t8d_tenant_a", "Content-Type": "application/json" };
      const tenantBHdrs = { Authorization: "Bearer tok_t8d_tenant_b", "Content-Type": "application/json" };

      // Tenant A inserts shared_pk via drippy_db_upsert -> 200
      const upA1 = await fetch(`${t8dWorker.baseUrl}/v1/tenants/tenant_a/docs`, {
        method: "PUT",
        headers: tenantAHdrs,
        body: JSON.stringify({ id: "shared_pk", body: "tenant-a-secret-v1" }),
      });
      assert.equal(upA1.status, 200);
      const upA1Json = await upA1.json();
      assert.equal(upA1Json.id, "shared_pk");
      assert.equal(upA1Json.tenant_id, "tenant_a");
      assert.equal(upA1Json.body, "tenant-a-secret-v1");

      // Tenant A updating its OWN shared_pk succeeds -> 200
      const upA2 = await fetch(`${t8dWorker.baseUrl}/v1/tenants/tenant_a/docs`, {
        method: "PUT",
        headers: tenantAHdrs,
        body: JSON.stringify({ id: "shared_pk", body: "tenant-a-secret-v2" }),
      });
      assert.equal(upA2.status, 200);
      assert.equal((await upA2.json()).body, "tenant-a-secret-v2");

      // Tenant B attempting conflicting drippy_db_upsert on shared_pk -> 403 SHARD_MISMATCH
      const upB = await fetch(`${t8dWorker.baseUrl}/v1/tenants/tenant_b/docs`, {
        method: "PUT",
        headers: tenantBHdrs,
        body: JSON.stringify({ id: "shared_pk", body: "tenant-b-overwrite-attempt" }),
      });
      assert.equal(upB.status, 403, "Conflicting cross-tenant drippy_db_upsert must fail closed with 403");
      assert.equal((await upB.json()).code, "SHARD_MISMATCH");

      // Tenant A's row MUST remain completely untouched
      const getA = await fetch(`${t8dWorker.baseUrl}/v1/tenants/tenant_a/docs/shared_pk`, {
        headers: { Authorization: "Bearer tok_t8d_tenant_a" },
      });
      assert.equal(getA.status, 200);
      const getAJson = await getA.json();
      assert.equal(getAJson.found, true);
      assert.equal(getAJson.row?.tenant_id, "tenant_a");
      assert.equal(getAJson.row?.body, "tenant-a-secret-v2");

      // Tenant B cannot see Tenant A's row
      const getB = await fetch(`${t8dWorker.baseUrl}/v1/tenants/tenant_b/docs/shared_pk`, {
        headers: { Authorization: "Bearer tok_t8d_tenant_b" },
      });
      assert.equal(getB.status, 200);
      assert.equal((await getB.json()).found, false);

      // ?simulate=true on cf.PubSub: 401 unauth, 403 ReadOnly, 200 Standard with X-Drippy-Simulated: true & ZERO persisted messages
      const pubSimUnauth = await fetch(`${t8dWorker.baseUrl}/v1/rooms/lobby/messages?simulate=true`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: "unauth-sim" }),
      });
      assert.equal(pubSimUnauth.status, 401);

      const pubSimRo = await fetch(`${t8dWorker.baseUrl}/v1/rooms/lobby/messages?simulate=true`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.READ_ONLY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: "ro-sim" }),
      });
      assert.equal(pubSimRo.status, 403);
      assert.equal((await pubSimRo.json()).code, PROTOCOL.ERRORS.SCOPE_READ_ONLY);

      const pubSimOk = await fetch(`${t8dWorker.baseUrl}/v1/rooms/lobby/messages?simulate=true`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.STANDARD}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ text: "must-not-persist-in-lobby" }),
      });
      assert.equal(pubSimOk.status, 200);
      assert.equal(pubSimOk.headers.get("X-Drippy-Simulated"), "true");
      const pubSimJson = await pubSimOk.json();
      assert.equal(pubSimJson.ok, true);
      assert.equal(pubSimJson.simulated, true);
      assert.equal(pubSimJson.would_publish, true);
      assert.equal(pubSimJson.room, "lobby");
      assert.equal(pubSimJson.room_id, "lobby");

      // Confirm ZERO messages were persisted in lobby
      const lobbySse = await fetch(`${t8dWorker.baseUrl}/v1/rooms/lobby/stream`, {
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.STANDARD}`,
          Accept: "text/event-stream",
        },
      });
      assert.equal(lobbySse.status, 200);
      const sseBody = await lobbySse.text();
      assert.equal(sseBody.includes("must-not-persist-in-lobby"), false, "Simulated PubSub publish must persist zero messages");
      assert.match(sseBody, /"events":0/);

      // ?simulate=true on cf.State: 403 ReadOnly, 200 Standard with X-Drippy-Simulated: true & ZERO writes
      const stateSimRo = await fetch(`${t8dWorker.baseUrl}/v1/state/tenant_a/kv/simkey?simulate=true`, {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.READ_ONLY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ value: "nope" }),
      });
      assert.equal(stateSimRo.status, 403);

      const stateSimOk = await fetch(`${t8dWorker.baseUrl}/v1/state/tenant_a/kv/simkey?simulate=true`, {
        method: "PUT",
        headers: tenantAHdrs,
        body: JSON.stringify({ value: "must-not-persist-state" }),
      });
      assert.equal(stateSimOk.status, 200);
      assert.equal(stateSimOk.headers.get("X-Drippy-Simulated"), "true");
      const stateSimJson = await stateSimOk.json();
      assert.equal(stateSimJson.ok, true);
      assert.equal(stateSimJson.simulated, true);
      assert.equal(stateSimJson.would_mutate, true);
      assert.equal(stateSimJson.namespace, "tenant_a");

      const stateAfterSim = await fetch(`${t8dWorker.baseUrl}/v1/state/tenant_a/kv/simkey`, {
        headers: { Authorization: "Bearer tok_t8d_tenant_a" },
      });
      assert.equal(stateAfterSim.status, 404, "Simulated cf.State PUT must write zero state");

      // ?simulate=true on cf.Shard account_credit fails closed with 409 SIMULATE_UNSUPPORTED + X-Drippy-Simulated: true
      const shardCreditSim = await fetch(`${t8dWorker.baseUrl}/v1/tenants/tenant_a/accounts/acct_1/credit?simulate=true`, {
        method: "POST",
        headers: tenantAHdrs,
        body: JSON.stringify({ amount_cents: 5000 }),
      });
      assert.equal(shardCreditSim.status, 409);
      assert.equal(shardCreditSim.headers.get("X-Drippy-Simulated"), "true");
      assert.equal((await shardCreditSim.json()).code, "SIMULATE_UNSUPPORTED");

      // ?simulate=true on cf.Shard /transfers forces mode=simulate even when caller passes X-Drippy-Mode: commit (zero writes)
      const creditLive = await fetch(`${t8dWorker.baseUrl}/v1/tenants/tenant_a/accounts/acct_1/credit`, {
        method: "POST",
        headers: tenantAHdrs,
        body: JSON.stringify({ amount_cents: 5000 }),
      });
      assert.equal(creditLive.status, 200);
      const txSim = await fetch(`${t8dWorker.baseUrl}/v1/tenants/tenant_a/transfers?simulate=true`, {
        method: "POST",
        headers: { ...tenantAHdrs, "X-Drippy-Mode": "commit" },
        body: JSON.stringify({ from_account: "acct_1", to_account: "acct_2", amount_cents: 1500, mode: "commit" }),
      });
      assert.equal(txSim.status, 200);
      assert.equal(txSim.headers.get("X-Drippy-Mode"), "simulate");
      assert.equal(txSim.headers.get("X-Drippy-Simulated"), "true");
      const acctAfterSim = await (
        await fetch(`${t8dWorker.baseUrl}/v1/tenants/tenant_a/state`, {
          headers: { Authorization: "Bearer tok_t8d_tenant_a" },
        })
      ).json();
      const acct1AfterSim = (acctAfterSim.accounts || []).find((a) => a.id === "acct_1")?.balance_cents;
      const acct2AfterSim = (acctAfterSim.accounts || []).find((a) => a.id === "acct_2")?.balance_cents ?? 0;
      assert.equal(acct1AfterSim, 5000, "Simulated transfer must not debit acct_1");
      assert.equal(acct2AfterSim, 0, "Simulated transfer must not credit acct_2");
    } finally {
      await t8dWorker.close();
    }
  });

  // =========================================================================
  // 9. v1.3.0 Hardening: 130 KB Binary R2 Upload/Streaming Parity, Host Crypto/Clock/UUID, PubSub Effect & Clerk Loopback JWKS + Org Isolation
  // =========================================================================
  await test("9. v1.3.0 hardening: 130 KB raw PNG R2 upload/stream SHA-256 parity, host sha256/uuid/now_iso, PubSub effect, & Clerk loopback JWKS Cookie:__session + org isolation", async () => {
    const t9Dir = path.join(tmpRoot, "v13-hardening-svc");
    const t9Persist = path.join(tmpRoot, "v13-hardening-persist");
    fs.mkdirSync(t9Dir, { recursive: true });
    fs.mkdirSync(t9Persist, { recursive: true });

    // Start loopback HTTP JWKS server with fresh RS256 keypair (Clerk-compatible)
    const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pubJwk = {
      ...publicKey.export({ format: "jwk" }),
      kid: "clerk_e2e_kid_1",
      use: "sig",
      alg: "RS256",
    };
    const jwksServer = http.createServer((req, res) => {
      if (req.url === "/.well-known/jwks.json") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ keys: [pubJwk] }));
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
    const jwksAddr = jwksServer.address();
    const jwksPort = typeof jwksAddr === "object" && jwksAddr ? jwksAddr.port : 0;
    const jwksIssuer = `http://127.0.0.1:${jwksPort}`;
    const jwksUrl = `${jwksIssuer}/.well-known/jwks.json`;
    const jwksAudience = "drippy-v13-e2e";

    const signRs256Jwt = (claims) => {
      const hdrB64u = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid: "clerk_e2e_kid_1" })).toString("base64url");
      const payB64u = Buffer.from(JSON.stringify(claims)).toString("base64url");
      const input = `${hdrB64u}.${payB64u}`;
      const sigB64u = crypto.sign("RSA-SHA256", Buffer.from(input, "utf8"), privateKey).toString("base64url");
      return `${input}.${sigB64u}`;
    };

    try {
      fs.writeFileSync(
        path.join(t9Dir, "service.blood"),
        `namespace v13_hardening_svc

// @drippy.service name="v13-hardening-svc" version="1.3.0" description="v1.3 binary R2 streaming, host utils, PubSub effect, and Clerk org isolation E2E" cors="*"
// @drippy.middleware cors, timing, request_id, compress
// @drippy.shard key="org_id"
// @drippy.pubsub key="room_id" resumable=true
// @drippy.binding kind="r2" name="FILES_R2"
// @drippy.table name="file_meta" scope="shard" shard="org_id" fields="id:str,org_id:str,r2_key:str,sha256:str,size:i64"

/// @drippy.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route GET /v1/whoami summary="Inspect trusted Clerk/org identity headers" tier="read_only" cost=1 auth="required"
pub fn handle_whoami(ctx: DrippyCtx) -> DrippyResp {
    let oid = ctx.org_id() ?? ""
    let role = ctx.org_role() ?? ""
    let src = ctx.auth_source()
    let bbl = ctx.body_byte_len()
    drippy_json(200u16, "{\\"principal\\":\\"\${drippy_json_escape(ctx.principal)}\\",\\"org_id\\":\\"\${drippy_json_escape(oid)}\\",\\"org_role\\":\\"\${drippy_json_escape(role)}\\",\\"auth_source\\":\\"\${drippy_json_escape(src)}\\",\\"body_byte_len\\":\${bbl}}")
}

/// @drippy.route GET /v1/host-utils summary="Exercise host Web Crypto sha256, uuid, and now_iso" tier="read_only" cost=1
pub fn handle_host_utils(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await_all([
            drippy_sha256("drippy-v1.3-host-crypto"),
            drippy_uuid(),
            drippy_now_iso(),
        ])
    }
    let sha_res = ctx.effect_result(0u64) ?? "{}"
    let uuid_res = ctx.effect_result(1u64) ?? "{}"
    let now_res = ctx.effect_result(2u64) ?? "{}"
    let sha = drippy_json_str(sha_res, "sha256") ?? ""
    let u = drippy_json_str(uuid_res, "uuid") ?? ""
    let iso = drippy_json_str(now_res, "now_iso") ?? ""
    let ms = drippy_json_i64(now_res, "now_ms") ?? 0i64
    drippy_json(200u16, "{\\"sha256\\":\\"\${drippy_json_escape(sha)}\\",\\"uuid\\":\\"\${drippy_json_escape(u)}\\",\\"now_iso\\":\\"\${drippy_json_escape(iso)}\\",\\"now_ms\\":\${ms}}")
}

/// @drippy.route POST /v1/orgs/{org_id}/files/{file_id} summary="Upload raw binary PNG directly to R2" tier="mutating" cost=2 shard="org_id"
/// @drippy.needs cf.Tenant cf.R2 cf.Db
/// @drippy.extract path:org_id path:file_id
pub fn handle_upload_file(ctx: DrippyCtx) -> DrippyResp {
    let org_id = ctx.path_param("org_id") ?? "org_acme"
    let file_id = ctx.path_param("file_id") ?? "hero"
    let r2_key = "\${org_id}/\${file_id}.png"
    if ctx.step == 0u8 {
        return drippy_await(drippy_r2_put_req_body("FILES_R2", r2_key, "image/png"))
    }
    if ctx.step == 1u8 {
        let put_res = ctx.effect_result(0u64) ?? "{}"
        let sha = drippy_json_str(put_res, "sha256") ?? ""
        let sz = drippy_json_i64(put_res, "size") ?? 0i64
        let row = "{\\"id\\":\\"\${drippy_json_escape(file_id)}\\",\\"org_id\\":\\"\${drippy_json_escape(org_id)}\\",\\"r2_key\\":\\"\${drippy_json_escape(r2_key)}\\",\\"sha256\\":\\"\${drippy_json_escape(sha)}\\",\\"size\\":\${sz}}"
        return drippy_await(drippy_db_upsert("file_meta", row))
    }
    let db_res = ctx.effect_result(0u64) ?? "{}"
    let sha = drippy_row_str(db_res, "sha256") ?? ""
    let sz = drippy_row_i64(db_res, "size") ?? 0i64
    let bbl = ctx.body_byte_len()
    drippy_json(201u16, "{\\"ok\\":true,\\"id\\":\\"\${drippy_json_escape(file_id)}\\",\\"r2_key\\":\\"\${drippy_json_escape(r2_key)}\\",\\"sha256\\":\\"\${drippy_json_escape(sha)}\\",\\"size\\":\${sz},\\"body_byte_len\\":\${bbl}}")
}

/// @drippy.route GET /v1/orgs/{org_id}/files/{file_id} summary="Stream raw binary PNG directly from R2" tier="read_only" cost=1 shard="org_id"
/// @drippy.needs cf.Tenant cf.R2 cf.Db
/// @drippy.extract path:org_id path:file_id
pub fn handle_download_file(ctx: DrippyCtx) -> DrippyResp {
    let file_id = ctx.path_param("file_id") ?? "hero"
    if !ctx.has_effects() {
        return drippy_await(drippy_db_get("file_meta", file_id))
    }
    let meta = ctx.effect_result(0u64) ?? "{}"
    if !drippy_row_found(meta) {
        return drippy_json(404u16, "{\\"error\\":\\"Not found\\",\\"code\\":\\"NOT_FOUND\\"}")
    }
    let r2_key = drippy_row_str(meta, "r2_key") ?? ""
    let sha = drippy_row_str(meta, "sha256") ?? ""
    let hdrs = "{\\"Content-Disposition\\":\\"attachment; filename=\\\\\\"\${drippy_json_escape(file_id)}.png\\\\\\"\\",\\"X-Content-Sha256\\":\\"\${drippy_json_escape(sha)}\\",\\"Set-Cookie\\":\\"evil=blocked\\"}"
    drippy_r2_stream_resp("FILES_R2", r2_key, "image/png", hdrs)
}

/// @drippy.route GET /v1/orgs/{org_id}/files/{file_id}/b64 summary="Read R2 object as chunked base64 with SHA-256" tier="read_only" cost=1 shard="org_id"
/// @drippy.needs cf.Tenant cf.R2
/// @drippy.extract path:org_id path:file_id
pub fn handle_get_file_b64(ctx: DrippyCtx) -> DrippyResp {
    let org_id = ctx.path_param("org_id") ?? "org_acme"
    let file_id = ctx.path_param("file_id") ?? "hero"
    let r2_key = "\${org_id}/\${file_id}.png"
    if !ctx.has_effects() {
        return drippy_await(drippy_r2_get_b64("FILES_R2", r2_key))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route POST /v1/orgs/{org_id}/notify summary="Publish event to PubSub room from Blood handler" tier="mutating" cost=2 shard="org_id"
/// @drippy.needs cf.Tenant cf.PubSub
/// @drippy.extract path:org_id
pub fn handle_notify(ctx: DrippyCtx) -> DrippyResp {
    let org_id = ctx.path_param("org_id") ?? "org_acme"
    if !ctx.has_effects() {
        let target_room = drippy_json_str(ctx.body, "room_id") ?? org_id
        let topic = drippy_json_str(ctx.body, "topic") ?? "alerts"
        return drippy_await(drippy_pubsub_publish(target_room, topic, "{\\"from_org\\":\\"\${drippy_json_escape(org_id)}\\"}"))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}
`
      );

      execFileSync("node", [DRIPPY_BIN, "build", t9Dir, "--fast"], { encoding: "utf8" });
      const t9OutDir = path.join(t9Dir, ".drippy/v13-hardening-svc");
      fs.writeFileSync(
        path.join(t9OutDir, ".dev.vars"),
        `CLERK_JWKS_URL=${jwksUrl}\nCLERK_ISSUER=${jwksIssuer}\nCLERK_AUDIENCE=${jwksAudience}\n`
      );

      const worker = await bootPrintedWorker(t9OutDir, t9Persist);
      try {
        const nowSec = Math.floor(Date.now() / 1000);
        const acmeAdminJwt = signRs256Jwt({
          sub: "user_acme_admin_1",
          iss: jwksIssuer,
          aud: jwksAudience,
          org_id: "org_acme",
          org_role: "org:admin",
          iat: nowSec - 5,
          exp: nowSec + 300,
        });
        const betaAdminJwt = signRs256Jwt({
          sub: "user_beta_admin_1",
          iss: jwksIssuer,
          aud: jwksAudience,
          org_id: "org_beta",
          org_role: "org:admin",
          iat: nowSec - 5,
          exp: nowSec + 300,
        });

        // 9a. Clerk loopback HTTP JWKS + Cookie: __session + ctx.org_id()/org_role()/auth_source() + spoofed header stripping
        const whoamiRes = await fetch(`${worker.baseUrl}/v1/whoami`, {
          headers: {
            Cookie: `__session=${acmeAdminJwt}`,
            "X-Drippy-Org-Id": "org_spoofed",
            "X-Drippy-Org-Role": "org:spoofed",
            "X-Drippy-Auth-Source": "spoofed",
            "X-Drippy-Body-Bytes": "999999",
          },
        });
        assert.equal(whoamiRes.status, 200);
        const whoami = await whoamiRes.json();
        assert.equal(whoami.principal, "user_acme_admin_1");
        assert.equal(whoami.org_id, "org_acme");
        assert.equal(whoami.org_role, "org:admin");
        assert.equal(whoami.auth_source, "cookie");
        assert.equal(whoami.body_byte_len, 0);

        // 9b. Pure Blood host utils: drippy_sha256, drippy_uuid, drippy_now_iso
        const huRes = await fetch(`${worker.baseUrl}/v1/host-utils`, {
          headers: { Cookie: `__session=${acmeAdminJwt}` },
        });
        assert.equal(huRes.status, 200);
        const hu = await huRes.json();
        const expectedHostSha = crypto.createHash("sha256").update("drippy-v1.3-host-crypto").digest("hex");
        assert.equal(hu.sha256, expectedHostSha);
        assert.match(hu.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        assert.ok(typeof hu.now_iso === "string" && Math.abs(Date.parse(hu.now_iso) - Date.now()) < 60_000);
        assert.ok(typeof hu.now_ms === "number" && Math.abs(hu.now_ms - Date.now()) < 60_000);

        // 9c. Raw 130 KB (133,120 B) binary PNG upload via drippy_r2_put_req_body + streaming download via drippy_r2_stream_resp
        const pngBytes = new Uint8Array(133_120);
        pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
        for (let i = 8; i < pngBytes.length; i++) {
          pngBytes[i] = (i * 131 + 17) & 0xff;
        }
        const expectedPngSha = crypto.createHash("sha256").update(pngBytes).digest("hex");

        const upRes = await fetch(`${worker.baseUrl}/v1/orgs/org_acme/files/hero`, {
          method: "POST",
          headers: {
            Cookie: `__session=${acmeAdminJwt}`,
            "Content-Type": "image/png",
          },
          body: pngBytes,
        });
        assert.equal(upRes.status, 201);
        const upJson = await upRes.json();
        assert.equal(upJson.ok, true);
        assert.equal(upJson.size, 133_120);
        assert.equal(upJson.body_byte_len, 133_120);
        assert.equal(upJson.sha256, expectedPngSha);

        const dlRes = await fetch(`${worker.baseUrl}/v1/orgs/org_acme/files/hero`, {
          headers: {
            Cookie: `__session=${acmeAdminJwt}`,
            "Accept-Encoding": "gzip",
          },
        });
        assert.equal(dlRes.status, 200);
        assert.equal(dlRes.headers.get("Content-Type"), "image/png");
        assert.equal(dlRes.headers.get("Content-Length"), "133120");
        assert.equal(dlRes.headers.get("X-Content-Sha256"), expectedPngSha);
        assert.equal(dlRes.headers.get("Content-Disposition"), 'attachment; filename="hero.png"');
        assert.equal(dlRes.headers.get("Set-Cookie"), null, "Disallowed Set-Cookie header must be stripped from binary envelope");
        const dlBytes = new Uint8Array(await dlRes.arrayBuffer());
        assert.equal(dlBytes.length, 133_120);
        assert.equal(crypto.createHash("sha256").update(dlBytes).digest("hex"), expectedPngSha);
        assert.equal(Buffer.compare(Buffer.from(dlBytes), Buffer.from(pngBytes)), 0);

        // Verify chunked base64 R2 read on 133,120-byte PNG (zero call-stack overflow!)
        const b64Res = await fetch(`${worker.baseUrl}/v1/orgs/org_acme/files/hero/b64`, {
          headers: { Cookie: `__session=${acmeAdminJwt}` },
        });
        assert.equal(b64Res.status, 200);
        const b64Json = await b64Res.json();
        assert.equal(b64Json.found, true);
        assert.equal(b64Json.size, 133_120);
        assert.equal(b64Json.sha256, expectedPngSha);
        assert.equal(b64Json.content_type, "image/png");
        assert.equal(Buffer.compare(Buffer.from(b64Json.body_base64, "base64"), Buffer.from(pngBytes)), 0);

        // 9d. Pure Blood PubSub effect + org_beta admin blocked (403) on org_acme shard & room
        const acmeNotifyRes = await fetch(`${worker.baseUrl}/v1/orgs/org_acme/notify`, {
          method: "POST",
          headers: {
            Cookie: `__session=${acmeAdminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ room_id: "org_acme", topic: "uploads" }),
        });
        assert.equal(acmeNotifyRes.status, 200);
        const acmeNotify = await acmeNotifyRes.json();
        assert.equal(acmeNotify.ok, true);
        assert.equal(acmeNotify.room_id, "org_acme");
        assert.ok(typeof acmeNotify.seq === "number" && acmeNotify.seq >= 1);

        // org_beta admin MUST be blocked (403) accessing org_acme shard route!
        const crossShardRes = await fetch(`${worker.baseUrl}/v1/orgs/org_acme/files/hero`, {
          headers: { Cookie: `__session=${betaAdminJwt}` },
        });
        assert.equal(crossShardRes.status, 403, "org_beta admin must be blocked (403) on org_acme shard");

        // org_beta admin MUST be blocked (403) on org_acme PubSub room directly!
        const crossRoomRes = await fetch(`${worker.baseUrl}/v1/rooms/org_acme/messages`, {
          method: "POST",
          headers: {
            Cookie: `__session=${betaAdminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ topic: "intrusion", text: "must-be-denied" }),
        });
        assert.equal(crossRoomRes.status, 403, "org_beta admin must be blocked (403) on org_acme PubSub room");

        // org_beta admin calling own shard handler attempting drippy_pubsub_publish to org_acme room -> 403 ROOM_ACCESS_DENIED!
        const crossEffectPubRes = await fetch(`${worker.baseUrl}/v1/orgs/org_beta/notify`, {
          method: "POST",
          headers: {
            Cookie: `__session=${betaAdminJwt}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ room_id: "org_acme", topic: "intrusion" }),
        });
        assert.equal(crossEffectPubRes.status, 403, "org_beta admin drippy_pubsub_publish to org_acme room must be blocked (403)");
        assert.equal((await crossEffectPubRes.json()).code, "ROOM_ACCESS_DENIED");
      } finally {
        await worker.close();
      }
    } finally {
      await new Promise((resolve) => jwksServer.close(resolve));
    }
  });

  // =========================================================================
  // 10. v1.3.0 R2 Hardening: ctCode=251 Pre-Commit Atomicity, Broadened Binary Content-Types, @drippy.on_queue & ext/middleware.ts
  // =========================================================================
  await test("10. v1.3.0 R2 hardening: ctCode=251 pre-commit atomicity (nonce/idempotency/SQLite), broadened binary Content-Types, @drippy.on_queue & ext/middleware.ts full pipeline", async () => {
    const t10Dir = path.join(tmpRoot, "v13-r2-atomicity");
    const t10Persist = path.join(tmpRoot, "v13-r2-atomicity-persist");
    fs.mkdirSync(path.join(t10Dir, "ext"), { recursive: true });
    fs.mkdirSync(t10Persist, { recursive: true });

    fs.writeFileSync(
      path.join(t10Dir, "ext/queue.ts"),
      [
        `import type { GeneratedServiceEnv } from "../env.generated";`,
        ``,
        `export async function handleQueueBatch(`,
        `  batch: MessageBatch<unknown>,`,
        `  _env: GeneratedServiceEnv,`,
        `  _ctx: ExecutionContext`,
        `): Promise<void> {`,
        `  for (const msg of batch.messages) {`,
        `    msg.ack();`,
        `  }`,
        `}`,
        ``,
      ].join("\n")
    );

    fs.writeFileSync(
      path.join(t10Dir, "ext/middleware.ts"),
      [
        `import type { GeneratedServiceEnv } from "../env.generated";`,
        ``,
        `export async function onRequest(`,
        `  request: Request,`,
        `  _env: GeneratedServiceEnv,`,
        `  _ctx: ExecutionContext,`,
        `  next: (nextReq?: Request) => Promise<Response>`,
        `): Promise<Response> {`,
        `  const nextHeaders = new Headers(request.headers);`,
        `  nextHeaders.set("X-Middleware-Injected", "rewritten-by-ext-mw");`,
        `  const rewrittenReq = new Request(request, { headers: nextHeaders });`,
        `  const resp = await next(rewrittenReq);`,
        `  const outHeaders = new Headers(resp.headers);`,
        `  outHeaders.set("X-Middleware-Ran", "true");`,
        `  return new Response(resp.body, {`,
        `    status: resp.status,`,
        `    statusText: resp.statusText,`,
        `    headers: outHeaders,`,
        `  });`,
        `}`,
        ``,
      ].join("\n")
    );

    fs.writeFileSync(
      path.join(t10Dir, "service.blood"),
      `namespace v13_r2_atomicity

// @drippy.service name="v13-r2-atomicity" version="1.3.0" description="v1.3 R2 ctCode=251 atomicity, binary detection, on_queue, and ext/middleware E2E" cors="*"
// @drippy.binding kind="r2" name="FILES"
// @drippy.table name="dl_audit" scope="do" fields="id:str,file_id:str"
// @drippy.on_queue queue="JOBS_Q" max_batch_size=5 max_retries=2 dlq="JOBS_DLQ" handler="ext/queue.ts"

/// @drippy.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route GET /v1/echo summary="Echo middleware-injected request header" tier="read_only" cost=1
/// @drippy.extract header:x-middleware-injected
pub fn handle_echo(ctx: DrippyCtx) -> DrippyResp {
    let injected = ctx.header("x-middleware-injected") ?? ""
    drippy_json(200u16, "{\\"injected\\":\\"\${drippy_json_escape(injected)}\\"}")
}

/// @drippy.route POST /v1/text-echo summary="Echo structured text body" tier="mutating" cost=1
pub fn handle_text_echo(ctx: DrippyCtx) -> DrippyResp {
    let msg = drippy_json_str(ctx.body, "msg") ?? ""
    drippy_json(200u16, "{\\"len\\":\${ctx.body.len()},\\"msg\\":\\"\${drippy_json_escape(msg)}\\"}")
}

/// @drippy.route POST /v1/files/{file_id} summary="Upload binary zip directly to R2" tier="mutating" cost=1
/// @drippy.needs cf.R2
/// @drippy.extract path:file_id
pub fn handle_upload_zip(ctx: DrippyCtx) -> DrippyResp {
    let fid = ctx.path_param("file_id") ?? "archive1"
    let key = "blobs/\${fid}.zip"
    if !ctx.has_effects() {
        return drippy_await(drippy_r2_put_req_body("FILES", key, "application/zip"))
    }
    let put_res = ctx.effect_result(0u64) ?? "{}"
    let sha = drippy_json_str(put_res, "sha256") ?? ""
    let sz = drippy_json_i64(put_res, "size") ?? 0i64
    let bbl = ctx.body_byte_len()
    let wbl = ctx.body.len()
    drippy_json(201u16, "{\\"ok\\":true,\\"sha256\\":\\"\${drippy_json_escape(sha)}\\",\\"size\\":\${sz},\\"body_byte_len\\":\${bbl},\\"wasm_body_len\\":\${wbl}}")
}

/// @drippy.route POST /v1/approved-stream/{file_id} summary="Approval-gated R2 stream" tier="requires_approval" cost=2 idempotent=true
/// @drippy.needs cf.R2
/// @drippy.extract path:file_id
pub fn handle_approved_stream(ctx: DrippyCtx) -> DrippyResp {
    let fid = ctx.path_param("file_id") ?? "archive1"
    drippy_r2_stream_resp("FILES", "blobs/\${fid}.zip", "application/zip", "{}")
}

/// @drippy.route POST /v1/approved-audit-stream/{file_id} summary="Approval-gated SQLite audit insert plus R2 stream" tier="requires_approval" cost=2 idempotent=true
/// @drippy.needs cf.Db cf.R2
/// @drippy.extract path:file_id
pub fn handle_approved_audit_stream(ctx: DrippyCtx) -> DrippyResp {
    let fid = ctx.path_param("file_id") ?? "archive1"
    if ctx.step == 0u8 {
        let row = "{\\"id\\":\\"audit_\${drippy_json_escape(fid)}\\",\\"file_id\\":\\"\${drippy_json_escape(fid)}\\"}"
        return drippy_await(drippy_db_insert("dl_audit", row))
    }
    drippy_r2_stream_resp("FILES", "blobs/\${fid}.zip", "application/zip", "{}")
}

/// @drippy.route GET /v1/audit summary="List dl_audit rows" tier="read_only" cost=1
/// @drippy.needs cf.Db
pub fn handle_list_audit(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_db_select("dl_audit", "{}", "id ASC", 50u32))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{\\"rows\\":[],\\"count\\":0}")
}

/// @drippy.route POST /v1/approved-bad-b64 summary="Approval-gated malformed base64 binary envelope" tier="requires_approval" cost=2 idempotent=true
pub fn handle_approved_bad_b64(_ctx: DrippyCtx) -> DrippyResp {
    drippy_binary_b64(200u16, "application/octet-stream", "NOT!!VALID!!BASE64", "{}")
}

/// @drippy.route POST /v1/approved-undeclared-r2 summary="Approval-gated undeclared R2 binding stream" tier="requires_approval" cost=2 idempotent=true
pub fn handle_approved_undeclared_r2(_ctx: DrippyCtx) -> DrippyResp {
    drippy_r2_stream_resp("UNDECLARED_R2", "x.bin", "application/octet-stream", "{}")
}
`
    );

    const builtT10 = JSON.parse(execFileSync("node", [DRIPPY_BIN, "build", t10Dir, "--fast"], { encoding: "utf8" }));
    assert.equal(builtT10.ok, true);
    const t10OutDir = path.join(t10Dir, ".drippy/v13-r2-atomicity");

    // 10a. Verify generated wrangler.jsonc & cloudflare.config.ts contain queues.consumers config
    const wranglerRaw = fs.readFileSync(path.join(t10OutDir, "wrangler.jsonc"), "utf8").replace(/^\/\/.*$/gm, "");
    const wranglerCfg = JSON.parse(wranglerRaw);
    assert.ok(Array.isArray(wranglerCfg.queues?.consumers), "wrangler.jsonc must contain queues.consumers");
    const jobsConsumer = wranglerCfg.queues.consumers.find((c) => c.queue === "v13-r2-atomicity-jobs-q");
    assert.ok(jobsConsumer, `Expected consumer for v13-r2-atomicity-jobs-q in ${JSON.stringify(wranglerCfg.queues.consumers)}`);
    assert.equal(jobsConsumer.max_batch_size, 5);
    assert.equal(jobsConsumer.max_retries, 2);
    assert.equal(jobsConsumer.dead_letter_queue, "v13-r2-atomicity-jobs-dlq");

    const cfCfgSrc = fs.readFileSync(path.join(t10OutDir, "cloudflare.config.ts"), "utf8");
    assert.match(cfCfgSrc, /triggers\.queue\(/);
    assert.match(cfCfgSrc, /max_batch_size:\s*5/);
    assert.match(cfCfgSrc, /max_retries:\s*2/);
    assert.match(cfCfgSrc, /dead_letter_queue:\s*"v13-r2-atomicity-jobs-dlq"/);

    // 10b. Verify generated worker.ts + ext/queue.ts + ext/middleware.ts pass strict tsc --noEmit
    const tsconfigT10Path = path.join(tmpRoot, "tsconfig.t10.json");
    fs.writeFileSync(
      tsconfigT10Path,
      JSON.stringify(
        {
          extends: path.join(rootDir, "tsconfig.json"),
          compilerOptions: {
            typeRoots: [
              path.join(rootDir, "node_modules"),
              path.join(rootDir, "node_modules/@cloudflare"),
            ],
            types: ["@cloudflare/workers-types"],
          },
          include: [
            path.join(rootDir, "runtime/worker/wasm-modules.d.ts"),
            path.join(t10OutDir, "worker.ts"),
            path.join(t10OutDir, "env.generated.d.ts"),
            path.join(t10OutDir, "runtime/**/*.ts"),
            path.join(t10OutDir, "ext/queue.ts"),
            path.join(t10OutDir, "ext/middleware.ts"),
          ],
        },
        null,
        2
      )
    );
    execFileSync(TSC_BIN, ["-p", tsconfigT10Path], { encoding: "utf8", stdio: "pipe" });

    // 10c. Parser & build rejection checks for @drippy.on_queue path traversal & nonexistent handler
    assert.throws(
      () =>
        parseBloodSpec(
          `namespace bad_q_traversal
// @drippy.service name="bad-q-traversal" version="1.0.0"
// @drippy.on_queue queue="JOBS_Q" handler="../escape.ts"
/// @drippy.route GET /health tier="read_only"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`,
          path.join(tmpRoot, "bad-q-traversal.blood"),
          tmpRoot
        ),
      /traversal|ext\//i,
      "Parser must reject @drippy.on_queue handler path traversal"
    );

    const missingHandlerDir = path.join(tmpRoot, "missing-queue-handler");
    fs.mkdirSync(missingHandlerDir, { recursive: true });
    fs.writeFileSync(
      path.join(missingHandlerDir, "service.blood"),
      `namespace missing_queue_handler
// @drippy.service name="missing-queue-handler" version="1.0.0"
// @drippy.on_queue queue="JOBS_Q" handler="ext/missing.ts"
/// @drippy.route GET /health tier="read_only"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`
    );
    assert.throws(
      () => execFileSync("node", [DRIPPY_BIN, "build", missingHandlerDir, "--fast"], { encoding: "utf8", stdio: "pipe" }),
      (err) => {
        const out = `${err?.stderr || ""}${err?.stdout || ""}${err?.message || ""}`;
        return /ext\/missing\.ts|missing|not found|does not exist/i.test(out);
      },
      "Build must reject @drippy.on_queue referencing nonexistent handler ext/missing.ts"
    );

    // 10d. Boot on live workerd: verify ext/middleware.ts, broadened binary detection, & ctCode=251 pre-commit atomicity
    const mintApprovalToken = (method, pathname, bodyStr, nonce) => {
      const payloadHash = crypto.createHash("sha256").update(bodyStr).digest("hex");
      const expMs = Date.now() + 60_000;
      const signMsg = `v2\ndev_admin\n${method}\n${pathname}\n${payloadHash}\n${expMs}\n${nonce}`;
      const sigHex = crypto.createHmac("sha256", DEV_APPROVAL_SECRET).update(signMsg).digest("hex");
      return `v2.${expMs}.${nonce}.${sigHex}`;
    };

    const worker = await bootPrintedWorker(t10OutDir, t10Persist);
    try {
      // Middleware intercepts GET /health & GET /v1/echo and propagates rewritten Request header into Blood WASM
      const healthRes = await fetch(`${worker.baseUrl}/health`);
      assert.equal(healthRes.status, 200);
      assert.equal(healthRes.headers.get("X-Middleware-Ran"), "true");

      const echoRes = await fetch(`${worker.baseUrl}/v1/echo`);
      assert.equal(echoRes.status, 200);
      assert.equal(echoRes.headers.get("X-Middleware-Ran"), "true");
      assert.equal((await echoRes.json()).injected, "rewritten-by-ext-mw");

      // Content-Type: application/json; charset=utf-8 is still recognized as structured text (body enters WASM)
      const textEchoRes = await fetch(`${worker.baseUrl}/v1/text-echo`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.STANDARD}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({ msg: "charset-normalized-json" }),
      });
      assert.equal(textEchoRes.status, 200);
      const textEcho = await textEchoRes.json();
      assert.equal(textEcho.msg, "charset-normalized-json");
      assert.ok(textEcho.len > 0);

      // ctCode=251 missing R2 object on requires_approval route MUST return 404 WITHOUT burning nonce or poisoning idempotency
      const reqBody = "{}";
      const directNonce = `t10_direct_${crypto.randomBytes(8).toString("hex")}`;
      const directToken = mintApprovalToken("POST", "/v1/approved-stream/archive1", reqBody, directNonce);
      const directIdem = "t10-idem-direct-1";

      const missDirect = await fetch(`${worker.baseUrl}/v1/approved-stream/archive1`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}`,
          "Content-Type": "application/json",
          "X-Approval-Token": directToken,
          "Idempotency-Key": directIdem,
        },
        body: reqBody,
      });
      assert.equal(missDirect.status, 404);
      assert.equal(missDirect.headers.get("X-Drippy-Idempotency"), "none");
      assert.equal((await missDirect.json()).code, "R2_OBJECT_NOT_FOUND");

      // Same atomicity test with Phase A DO SQLite mutation before ctCode=251 R2 stream:
      // 404 MUST roll back dl_audit insert, preserve nonce, and NOT cache 200!
      const auditNonce = `t10_audit_${crypto.randomBytes(8).toString("hex")}`;
      const auditToken = mintApprovalToken("POST", "/v1/approved-audit-stream/archive1", reqBody, auditNonce);
      const auditIdem = "t10-idem-audit-1";

      const missAudit = await fetch(`${worker.baseUrl}/v1/approved-audit-stream/archive1`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}`,
          "Content-Type": "application/json",
          "X-Approval-Token": auditToken,
          "Idempotency-Key": auditIdem,
        },
        body: reqBody,
      });
      assert.equal(missAudit.status, 404);
      assert.equal(missAudit.headers.get("X-Drippy-Idempotency"), "none");
      assert.equal((await missAudit.json()).code, "R2_OBJECT_NOT_FOUND");

      const auditBeforeUpload = await (
        await fetch(`${worker.baseUrl}/v1/audit`, {
          headers: { Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}` },
        })
      ).json();
      assert.equal(auditBeforeUpload.count, 0, "Phase A SQLite insert must be rolled back when ctCode=251 R2 object is missing");

      // Invalid base64 & undeclared R2 binding fail BEFORE commit (500 INVALID_BASE64 / 403 CAP_BINDING_DENIED)
      const badB64Token = mintApprovalToken(
        "POST",
        "/v1/approved-bad-b64",
        reqBody,
        `t10_b64_${crypto.randomBytes(6).toString("hex")}`
      );
      const badB64Res = await fetch(`${worker.baseUrl}/v1/approved-bad-b64`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}`,
          "Content-Type": "application/json",
          "X-Approval-Token": badB64Token,
          "Idempotency-Key": "t10-idem-bad-b64",
        },
        body: reqBody,
      });
      assert.equal(badB64Res.status, 500);
      assert.equal((await badB64Res.json()).code, "INVALID_BASE64");

      const undeclToken = mintApprovalToken(
        "POST",
        "/v1/approved-undeclared-r2",
        reqBody,
        `t10_und_${crypto.randomBytes(6).toString("hex")}`
      );
      const undeclRes = await fetch(`${worker.baseUrl}/v1/approved-undeclared-r2`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}`,
          "Content-Type": "application/json",
          "X-Approval-Token": undeclToken,
          "Idempotency-Key": "t10-idem-undeclared",
        },
        body: reqBody,
      });
      assert.equal(undeclRes.status, 403);
      assert.equal((await undeclRes.json()).code, PROTOCOL.ERRORS.CAP_BINDING_DENIED);

      // Upload 16 KB binary ZIP (application/zip with non-UTF-8 bytes) via drippy_r2_put_req_body
      const zipBytes = new Uint8Array(16_384);
      zipBytes.set([0x50, 0x4b, 0x03, 0x04, 0xff, 0xfe, 0x80, 0x00], 0);
      for (let i = 8; i < zipBytes.length; i++) {
        zipBytes[i] = (i * 97 + 251) & 0xff;
      }
      const expectedZipSha = crypto.createHash("sha256").update(zipBytes).digest("hex");

      const uploadZipRes = await fetch(`${worker.baseUrl}/v1/files/archive1`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.STANDARD}`,
          "Content-Type": "application/zip",
        },
        body: zipBytes,
      });
      assert.equal(uploadZipRes.status, 201);
      const uploadZipJson = await uploadZipRes.json();
      assert.equal(uploadZipJson.ok, true);
      assert.equal(uploadZipJson.size, 16_384);
      assert.equal(uploadZipJson.body_byte_len, 16_384);
      assert.equal(uploadZipJson.wasm_body_len, 0, "application/zip must be detected as binary and skip WASM linear memory copy");
      assert.equal(uploadZipJson.sha256, expectedZipSha);

      // Retry direct R2 stream with the EXACT SAME X-Approval-Token nonce & Idempotency-Key -> 200 + exact binary bytes!
      const retryDirect = await fetch(`${worker.baseUrl}/v1/approved-stream/archive1`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}`,
          "Content-Type": "application/json",
          "X-Approval-Token": directToken,
          "Idempotency-Key": directIdem,
        },
        body: reqBody,
      });
      assert.equal(retryDirect.status, 200);
      assert.equal(retryDirect.headers.get("Content-Type"), "application/zip");
      assert.equal(retryDirect.headers.get("X-Drippy-Idempotency"), "stored");
      assert.equal(retryDirect.headers.get("X-Middleware-Ran"), "true");
      const retryDirectBytes = new Uint8Array(await retryDirect.arrayBuffer());
      assert.equal(retryDirectBytes.length, 16_384);
      assert.equal(Buffer.compare(Buffer.from(retryDirectBytes), Buffer.from(zipBytes)), 0);

      // Reusing the SAME nonce with a NEW Idempotency-Key MUST now fail 403 (nonce was burned on the successful 200)
      const burnedNonceRes = await fetch(`${worker.baseUrl}/v1/approved-stream/archive1`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}`,
          "Content-Type": "application/json",
          "X-Approval-Token": directToken,
          "Idempotency-Key": "t10-idem-direct-new-key",
        },
        body: reqBody,
      });
      assert.equal(burnedNonceRes.status, 403);
      assert.equal((await burnedNonceRes.json()).code, "APPROVAL_NONCE_REPLAYED");

      // Retry SQLite-audit + R2 stream with the EXACT SAME X-Approval-Token nonce & Idempotency-Key -> 200 + exact bytes + 1 audit row!
      const retryAudit = await fetch(`${worker.baseUrl}/v1/approved-audit-stream/archive1`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}`,
          "Content-Type": "application/json",
          "X-Approval-Token": auditToken,
          "Idempotency-Key": auditIdem,
        },
        body: reqBody,
      });
      assert.equal(retryAudit.status, 200);
      assert.equal(retryAudit.headers.get("Content-Type"), "application/zip");
      assert.equal(retryAudit.headers.get("X-Drippy-Idempotency"), "stored");
      const retryAuditBytes = new Uint8Array(await retryAudit.arrayBuffer());
      assert.equal(Buffer.compare(Buffer.from(retryAuditBytes), Buffer.from(zipBytes)), 0);

      const auditAfterSuccess = await (
        await fetch(`${worker.baseUrl}/v1/audit`, {
          headers: { Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}` },
        })
      ).json();
      assert.equal(auditAfterSuccess.count, 1, "Phase A SQLite audit row must commit atomically when R2 object exists");
      assert.equal(auditAfterSuccess.rows[0]?.id, "audit_archive1");
    } finally {
      await worker.close();
    }
  });

  // =========================================================================
  // 11. v1.4.0 Hardening: Edge-RO Fast Path, Auth-First Bounded Body Read, RFC 9728 MCP 401, APPROVAL_NONCE_REPLAYED, cf.State Effects, kv_cache_fill, Scratch, & Private Cache Skip
  // =========================================================================
  await test("11. v1.4.0 hardening: edge-ro fast path (D1+KV+kv_cache_fill+429), auth-first 401 vs 413 body cap, RFC 9728 /mcp 401, APPROVAL_NONCE_REPLAYED, cf.State effects & scratch_set/ctx.scratch()", async () => {
    // 11a. Unit-verify withEdgeCache skips caches.default.match() when scope === "private"
    let cacheMatchCalls = 0;
    const prevCaches = globalThis.caches;
    try {
      globalThis.caches = {
        default: {
          async match() {
            cacheMatchCalls++;
            return new Response("stale-cache-hit", { status: 200 });
          },
          async put() {},
        },
      };
      const privResp = await withEdgeCache(
        new Request("https://api.example.com/v1/private-data", { method: "GET" }),
        { ttl: 120, scope: "private" },
        false,
        async () => new Response(JSON.stringify({ fresh: true }), { status: 200, headers: { "Content-Type": "application/json" } })
      );
      assert.equal(cacheMatchCalls, 0, "scope='private' MUST skip caches.default.match()");
      assert.equal(privResp.headers.get("X-Drippy-Cache"), "BYPASS");
      assert.equal(privResp.headers.get("Cache-Control"), "private, max-age=120");
      assert.equal((await privResp.json()).fresh, true);
    } finally {
      globalThis.caches = prevCaches;
    }

    const t11Dir = path.join(tmpRoot, "v14-edge-state-scratch");
    const t11Persist = path.join(tmpRoot, "v14-edge-state-scratch-persist");
    fs.mkdirSync(t11Dir, { recursive: true });
    fs.mkdirSync(t11Persist, { recursive: true });

    fs.writeFileSync(
      path.join(t11Dir, "service.blood"),
      `namespace v14_edge_state_scratch

// @drippy.service name="v14-edge-state-scratch" version="1.4.0" description="v1.4 edge-ro fast path, auth-first body read, RFC 9728, cf.State, kv_cache_fill, and scratch E2E" auth="required" cors="*"
// @drippy.middleware cors, timing, request_id, compress
// @drippy.state key="tenant_id" adapter="do"
// @drippy.pubsub key="room_id" resumable=true
// @drippy.binding kind="sql" name="DB"
// @drippy.binding kind="kv" name="READ_KV"
// @drippy.binding kind="ai" name="AI"
// @drippy.table name="catalog" scope="global" fields="id:str,title:str"

/// @drippy.route GET /health summary="Public health" tier="read_only" auth="public" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route POST /v1/catalog summary="Insert global D1 catalog item" tier="mutating" auth="required" cost=1
/// @drippy.needs cf.Db
pub fn handle_create_catalog(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        let id_v = drippy_json_str(ctx.body, "id") ?? "item_1"
        let title_v = drippy_json_str(ctx.body, "title") ?? "Untitled"
        let row = "{\\"id\\":\\"\${drippy_json_escape(id_v)}\\",\\"title\\":\\"\${drippy_json_escape(title_v)}\\"}"
        return drippy_await(drippy_db_upsert("catalog", row))
    }
    drippy_json(201u16, ctx.effect_result(0u64) ?? "{}")
}

/// @drippy.route GET /v1/catalog/{item_id} summary="Read-through D1+KV cache warm on edge-ro fast path" tier="read_only" auth="required" cost=1
/// @drippy.needs cf.Db cf.Kv
/// @drippy.extract path:item_id
pub fn handle_get_catalog(ctx: DrippyCtx) -> DrippyResp {
    let item_id = ctx.path_param("item_id") ?? "item_1"
    let kv_key = "cat:\${item_id}"
    if ctx.step == 0u8 {
        return drippy_await(drippy_kv_get("READ_KV", kv_key))
    }
    if ctx.step == 1u8 {
        let kv_res = ctx.effect_result(0u64) ?? "{}"
        let found = drippy_json_bool(kv_res, "found") ?? false
        if found {
            let val = drippy_json_str(kv_res, "value") ?? ""
            return drippy_json(200u16, "{\\"source\\":\\"kv\\",\\"id\\":\\"\${drippy_json_escape(item_id)}\\",\\"title\\":\\"\${drippy_json_escape(val)}\\"}")
        }
        return drippy_await(drippy_db_get("catalog", item_id))
    }
    if ctx.step == 2u8 {
        let db_res = ctx.effect_result(0u64) ?? "{}"
        if !drippy_row_found(db_res) {
            return drippy_json(404u16, "{\\"error\\":\\"Not found\\",\\"code\\":\\"NOT_FOUND\\"}")
        }
        let title_v = drippy_row_str(db_res, "title") ?? ""
        return drippy_await_all([
            drippy_kv_cache_fill("READ_KV", kv_key, title_v, 120i64),
            drippy_scratch_set(title_v),
        ])
    }
    let fill_res = ctx.effect_result(0u64) ?? "{}"
    let cached = drippy_json_bool(fill_res, "cached") ?? false
    let title_from_scratch = ctx.scratch() ?? ""
    drippy_json(200u16, "{\\"source\\":\\"d1_filled_kv\\",\\"cached\\":\${cached},\\"id\\":\\"\${drippy_json_escape(item_id)}\\",\\"title\\":\\"\${drippy_json_escape(title_from_scratch)}\\"}")
}

/// @drippy.route GET /v1/edge-costly summary="Costly read-only route on edge-ro fast path for 429 check" tier="read_only" auth="required" cost=25
pub fn handle_edge_costly(ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"principal\\":\\"\${drippy_json_escape(ctx.principal)}\\"}")
}

/// @drippy.route POST /v1/approved-op summary="Approval-gated route for APPROVAL_NONCE_REPLAYED check" tier="requires_approval" auth="required" cost=1 idempotent=true
pub fn handle_approved_op(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"approved\\":true}")
}

/// @drippy.route POST /v1/state-workflow summary="Pure Blood cf.State + scratch multi-step trampoline" tier="mutating" auth="required" cost=1
/// @drippy.needs cf.State
pub fn handle_state_workflow(ctx: DrippyCtx) -> DrippyResp {
    if ctx.step == 0u8 {
        let initial_scratch = ctx.scratch() ?? "clean"
        return drippy_await_all([
            drippy_state_kv_put("acme", "greeting", "\\"hello-v14\\"", 60000i64),
            drippy_state_lock_acquire("acme", "job_lock", "worker_1", 15000i64),
            drippy_scratch_set(initial_scratch),
        ])
    }
    if ctx.step == 1u8 {
        let lock_res = ctx.effect_result(1u64) ?? "{}"
        let acq = drippy_json_bool(lock_res, "acquired") ?? false
        let tok = drippy_json_i64(lock_res, "fencing_token") ?? 0i64
        let prev = ctx.scratch() ?? ""
        return drippy_await_all([
            drippy_scratch_set("init=\${prev}|acq=\${acq}|tok=\${tok}"),
            drippy_state_kv_get("acme", "greeting"),
            drippy_state_lock_renew("acme", "job_lock", "worker_1", tok, 20000i64),
            drippy_state_ratelimit("acme", "rl_key", 2i64, 60000i64),
        ])
    }
    if ctx.step == 2u8 {
        let kv_res = ctx.effect_result(1u64) ?? "{}"
        let kv_val = drippy_json_str(kv_res, "value") ?? ""
        let ren_res = ctx.effect_result(2u64) ?? "{}"
        let renewed = drippy_json_bool(ren_res, "renewed") ?? false
        let tok = drippy_json_i64(ren_res, "fencing_token") ?? 0i64
        let rl1_res = ctx.effect_result(3u64) ?? "{}"
        let rl1_ok = drippy_json_bool(rl1_res, "allowed") ?? false
        let prev = ctx.scratch() ?? ""
        return drippy_await_all([
            drippy_state_lock_release("acme", "job_lock", "worker_1", tok),
            drippy_state_ratelimit("acme", "rl_key", 2i64, 60000i64),
            drippy_scratch_set("\${prev}|kv=\${kv_val}|renew=\${renewed}|rl1=\${rl1_ok}"),
        ])
    }
    if ctx.step == 3u8 {
        let rel_res = ctx.effect_result(0u64) ?? "{}"
        let released = drippy_json_bool(rel_res, "released") ?? false
        let rl2_res = ctx.effect_result(1u64) ?? "{}"
        let rl2_ok = drippy_json_bool(rl2_res, "allowed") ?? false
        let prev = ctx.scratch() ?? ""
        return drippy_await_all([
            drippy_state_ratelimit("acme", "rl_key", 2i64, 60000i64),
            drippy_scratch_set("\${prev}|rel=\${released}|rl2=\${rl2_ok}"),
        ])
    }
    let rl3_res = ctx.effect_result(0u64) ?? "{}"
    let rl3_ok = drippy_json_bool(rl3_res, "allowed") ?? true
    let rl3_code = drippy_json_str(rl3_res, "code") ?? ""
    let summary = ctx.scratch() ?? ""
    drippy_json(200u16, "{\\"ok\\":true,\\"summary\\":\\"\${drippy_json_escape(summary)}\\",\\"rl3_allowed\\":\${rl3_ok},\\"rl3_code\\":\\"\${drippy_json_escape(rl3_code)}\\"}")
}

/// @drippy.route GET /v1/orgs/{org_id}/ping summary="URL-encoded sub-shard authz check" tier="read_only" auth="required" cost=1 shard="org_id"
/// @drippy.needs cf.Tenant
/// @drippy.extract path:org_id
pub fn handle_org_ping(ctx: DrippyCtx) -> DrippyResp {
    let oid = ctx.path_param("org_id") ?? ""
    drippy_json(200u16, "{\\"org_id\\":\\"\${drippy_json_escape(oid)}\\"}")
}

/// @drippy.route GET /v1/ai-ro summary="Read-only Workers AI route blocked under dry_run=true" tier="read_only" auth="required" cost=1
/// @drippy.needs cf.Ai
pub fn handle_ai_ro(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_ai_run("AI", "@cf/meta/llama-3.1-8b-instruct", "{\\"prompt\\":\\"hi\\"}"))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}
`
    );

    const builtT11 = JSON.parse(execFileSync("node", [DRIPPY_BIN, "build", t11Dir, "--fast"], { encoding: "utf8" }));
    assert.equal(builtT11.ok, true);
    const t11OutDir = path.join(t11Dir, ".drippy/v14-edge-state-scratch");
    const t11ApiKeys = JSON.stringify([
      { token: "tok_edge_budget50", principal: "edge_ro_budget50", scope: "read_only", maxBudget: 50, shards: ["*"] },
      { token: "tok_acme_scoped", principal: "acme_agent", scope: "standard", maxBudget: 500, shards: ["org_acme"] },
      { token: "tok_beta_scoped", principal: "beta_agent", scope: "standard", maxBudget: 500, shards: ["beta"] },
    ]);
    fs.writeFileSync(
      path.join(t11OutDir, ".dev.vars"),
      `DRIPPY_API_KEYS=${t11ApiKeys}\nDRIPPY_MAX_BODY_BYTES=4096\n`
    );

    const worker = await bootPrintedWorker(t11OutDir, t11Persist);
    try {
      const stdHdrs = {
        Authorization: `Bearer ${PROTOCOL.DEV_KEYS.STANDARD}`,
        "Content-Type": "application/json",
      };
      const roHdrs = { Authorization: `Bearer ${PROTOCOL.DEV_KEYS.READ_ONLY}` };

      // 11b. Seed catalog row in global D1, then verify Edge-RO fast path (X-Drippy-Exec: edge-ro) executes D1 read + drippy_kv_cache_fill + scratch, and 2nd read hits KV!
      const seedRes = await fetch(`${worker.baseUrl}/v1/catalog`, {
        method: "POST",
        headers: stdHdrs,
        body: JSON.stringify({ id: "sku_42", title: "Edge Cached Widget" }),
      });
      assert.equal(seedRes.status, 201);

      const read1 = await fetch(`${worker.baseUrl}/v1/catalog/sku_42`, { headers: roHdrs });
      assert.equal(read1.status, 200);
      assert.equal(read1.headers.get("X-Drippy-Exec"), "edge-ro", "Global-D1+KV tier=read_only route MUST execute on edge-ro fast path");
      const read1Json = await read1.json();
      assert.equal(read1Json.source, "d1_filled_kv");
      assert.equal(read1Json.cached, true);
      assert.equal(read1Json.id, "sku_42");
      assert.equal(read1Json.title, "Edge Cached Widget");

      const read2 = await fetch(`${worker.baseUrl}/v1/catalog/sku_42`, { headers: roHdrs });
      assert.equal(read2.status, 200);
      assert.equal(read2.headers.get("X-Drippy-Exec"), "edge-ro");
      const read2Json = await read2.json();
      assert.equal(read2Json.source, "kv", "2nd read MUST hit KV warmed by drippy_kv_cache_fill in tier=read_only");
      assert.equal(read2Json.title, "Edge Cached Widget");

      // 11c. Edge-RO per-isolate budget enforcement: maxBudget=50, cost=25 -> 200 (25 rem), 200 (0 rem), 429 AGENT_BUDGET_EXHAUSTED + Retry-After!
      const edgeCostHdrs = { Authorization: "Bearer tok_edge_budget50" };
      const ec1 = await fetch(`${worker.baseUrl}/v1/edge-costly`, { headers: edgeCostHdrs });
      assert.equal(ec1.status, 200);
      assert.equal(ec1.headers.get("X-Drippy-Exec"), "edge-ro");
      assert.equal(ec1.headers.get("X-Drippy-Budget-Remaining"), "25");

      const ec2 = await fetch(`${worker.baseUrl}/v1/edge-costly`, { headers: edgeCostHdrs });
      assert.equal(ec2.status, 200);
      assert.equal(ec2.headers.get("X-Drippy-Exec"), "edge-ro");
      assert.equal(ec2.headers.get("X-Drippy-Budget-Remaining"), "0");

      const ec3 = await fetch(`${worker.baseUrl}/v1/edge-costly`, { headers: edgeCostHdrs });
      assert.equal(ec3.status, 429, "Edge-RO fast path must enforce 429 AGENT_BUDGET_EXHAUSTED");
      assert.equal(ec3.headers.get("X-Drippy-Exec"), "edge-ro");
      assert.ok(Number(ec3.headers.get("Retry-After")) >= 1, "Edge-RO 429 must include positive Retry-After");
      assert.equal((await ec3.json()).code, PROTOCOL.ERRORS.AGENT_BUDGET_EXHAUSTED);

      // 11d. Pre-auth 401 rejects BEFORE reading oversized payload (>4096 B), while authenticated >4096 B returns 413 PAYLOAD_TOO_LARGE!
      const oversizedPayload = JSON.stringify({ id: "too_big", title: "x".repeat(8192) });
      assert.ok(oversizedPayload.length > 4096);

      const unauthOversized = await fetch(`${worker.baseUrl}/v1/catalog`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: oversizedPayload,
      });
      assert.equal(unauthOversized.status, 401, "Unauthenticated oversized request must fail auth-first with 401 (not 413)");
      assert.equal((await unauthOversized.json()).code, PROTOCOL.ERRORS.UNAUTHENTICATED);

      const authOversized = await fetch(`${worker.baseUrl}/v1/catalog`, {
        method: "POST",
        headers: stdHdrs,
        body: oversizedPayload,
      });
      assert.equal(authOversized.status, 413, "Authenticated request exceeding DRIPPY_MAX_BODY_BYTES must return 413");
      assert.equal((await authOversized.json()).code, "PAYLOAD_TOO_LARGE");

      // Also test chunked streaming body without Content-Length exceeding DRIPPY_MAX_BODY_BYTES -> 413 PAYLOAD_TOO_LARGE
      const chunkedBody = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"id":"chunked","title":"'));
          controller.enqueue(new TextEncoder().encode("y".repeat(3000)));
          controller.enqueue(new TextEncoder().encode("z".repeat(3000)));
          controller.enqueue(new TextEncoder().encode('"}'));
          controller.close();
        },
      });
      const authChunkedOversized = await fetch(`${worker.baseUrl}/v1/catalog`, {
        method: "POST",
        headers: stdHdrs,
        body: chunkedBody,
        duplex: "half",
      });
      assert.equal(authChunkedOversized.status, 413, "Chunked body exceeding DRIPPY_MAX_BODY_BYTES must return 413");
      assert.equal((await authChunkedOversized.json()).code, "PAYLOAD_TOO_LARGE");

      // 11e. Unauthenticated POST /mcp returns 401 with RFC 9728 WWW-Authenticate header (even with oversized/unparsed body!)
      const mcpUnauth = await fetch(`${worker.baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: oversizedPayload,
      });
      assert.equal(mcpUnauth.status, 401);
      const wwwAuth = mcpUnauth.headers.get("WWW-Authenticate") || "";
      assert.match(wwwAuth, /^Bearer realm="drippy-mcp", resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"$/);
      assert.equal((await mcpUnauth.json()).code, PROTOCOL.ERRORS.UNAUTHENTICATED);

      // 11f. Replayed X-Approval-Token v2 nonce returns exact 403 APPROVAL_NONCE_REPLAYED
      const opBody = JSON.stringify({ op: "deploy_key" });
      const opHash = crypto.createHash("sha256").update(opBody).digest("hex");
      const opExp = Date.now() + 60_000;
      const opNonce = `t11_nonce_${crypto.randomBytes(8).toString("hex")}`;
      const opSig = crypto
        .createHmac("sha256", DEV_APPROVAL_SECRET)
        .update(`v2\ndev_admin\nPOST\n/v1/approved-op\n${opHash}\n${opExp}\n${opNonce}`)
        .digest("hex");
      const opToken = `v2.${opExp}.${opNonce}.${opSig}`;

      const ap1 = await fetch(`${worker.baseUrl}/v1/approved-op`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}`,
          "Content-Type": "application/json",
          "X-Approval-Token": opToken,
          "Idempotency-Key": "t11-ap-idem-1",
        },
        body: opBody,
      });
      assert.equal(ap1.status, 200);

      const apReplay = await fetch(`${worker.baseUrl}/v1/approved-op`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${PROTOCOL.DEV_KEYS.ADMIN}`,
          "Content-Type": "application/json",
          "X-Approval-Token": opToken,
          "Idempotency-Key": "t11-ap-idem-2",
        },
        body: opBody,
      });
      assert.equal(apReplay.status, 403);
      assert.equal((await apReplay.json()).code, "APPROVAL_NONCE_REPLAYED");

      // 11g. Pure Blood drippy_state_* (kv_put/get, lock_acquire/renew/release, ratelimit) + drippy_scratch_set/ctx.scratch() + spoofed X-Drippy-Scratch stripping!
      const wfRes = await fetch(`${worker.baseUrl}/v1/state-workflow`, {
        method: "POST",
        headers: {
          ...stdHdrs,
          "X-Drippy-Scratch": "client-spoofed-scratch-must-be-stripped",
        },
        body: "{}",
      });
      assert.equal(wfRes.status, 200);
      const wfJson = await wfRes.json();
      assert.equal(wfJson.ok, true);
      assert.match(wfJson.summary, /^init=clean\|acq=true\|tok=[1-9]\d*\|kv=hello-v14\|renew=true\|rl1=true\|rel=true\|rl2=true$/);
      assert.equal(wfJson.rl3_allowed, false, "3rd drippy_state_ratelimit call against limit=2 must return allowed=false");
      assert.equal(wfJson.rl3_code, "RATE_LIMIT_EXCEEDED");

      // Cross-shard cf.State access denied (beta_agent attempting to touch acme namespace -> 403 SHARD_ACCESS_DENIED)
      const crossStateRes = await fetch(`${worker.baseUrl}/v1/state-workflow`, {
        method: "POST",
        headers: {
          Authorization: "Bearer tok_beta_scoped",
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      assert.equal(crossStateRes.status, 403);
      assert.equal((await crossStateRes.json()).code, PROTOCOL.ERRORS.SHARD_ACCESS_DENIED);

      // 11h. URL-encoded sub-shard (`org_acme%3Adesign` -> `org_acme:design`) passes authorizeShardAccess for `shards: ["org_acme"]` on edge-ro
      const subShardRes = await fetch(`${worker.baseUrl}/v1/orgs/org_acme%3Adesign/ping`, {
        headers: { Authorization: "Bearer tok_acme_scoped" },
      });
      assert.equal(subShardRes.status, 200);
      assert.equal(subShardRes.headers.get("X-Drippy-Exec"), "edge-ro");

      // 11i. ?dry_run=true on a tier="read_only" route with cf.Ai MUST block CAP_AI_RUN (403, never live billed AI)
      const dryAiRes = await fetch(`${worker.baseUrl}/v1/ai-ro?dry_run=true`, {
        headers: roHdrs,
      });
      assert.equal(dryAiRes.status, 403, "?dry_run=true on tier='read_only' cf.Ai route must block CAP_AI_RUN with 403");
      const dryAiJson = await dryAiRes.json();
      assert.ok(
        dryAiJson.code === "DRY_RUN_WRITE_FORBIDDEN" || dryAiJson.code === PROTOCOL.ERRORS.CAP_DENIED,
        `Expected DRY_RUN_WRITE_FORBIDDEN or CAP_DENIED for ?dry_run=true cf.Ai block, got: ${JSON.stringify(dryAiJson)}`
      );

      // 11j. Percent-encoded sub-shard segments on cf-pubsub (`/v1/rooms/org_acme%3Adesign/messages`) & cf-state (`/v1/state/org_acme%3Asub/kv/k`)
      const acmeJsonHdrs = { Authorization: "Bearer tok_acme_scoped", "Content-Type": "application/json" };
      const betaJsonHdrs = { Authorization: "Bearer tok_beta_scoped", "Content-Type": "application/json" };

      const encRoomPub = await fetch(`${worker.baseUrl}/v1/rooms/org_acme%3Adesign/messages`, {
        method: "POST",
        headers: acmeJsonHdrs,
        body: JSON.stringify({ topic: "design", text: "percent-encoded-room-ok" }),
      });
      assert.equal(encRoomPub.status, PROTOCOL.PUBSUB_PUBLISH_STATUS);
      assert.equal(encRoomPub.headers.get("X-Drippy-Room"), "org_acme:design");
      const encRoomPubJson = await encRoomPub.json();
      assert.equal(encRoomPubJson.ok, true);
      assert.equal(encRoomPubJson.room_id, "org_acme:design");

      const canonicalRoomStream = await fetch(`${worker.baseUrl}/v1/rooms/org_acme:design/stream`, {
        headers: { Authorization: "Bearer tok_acme_scoped", Accept: "text/event-stream" },
      });
      assert.equal(canonicalRoomStream.status, 200);
      assert.match(await canonicalRoomStream.text(), /percent-encoded-room-ok/);

      const betaRoomDenied = await fetch(`${worker.baseUrl}/v1/rooms/org_acme%3Adesign/messages`, {
        method: "POST",
        headers: betaJsonHdrs,
        body: JSON.stringify({ topic: "design", text: "cross-tenant-denied" }),
      });
      assert.equal(betaRoomDenied.status, 403);

      const doubleEncRoom = await fetch(`${worker.baseUrl}/v1/rooms/org_acme%253Adesign/messages`, {
        method: "POST",
        headers: acmeJsonHdrs,
        body: JSON.stringify({ topic: "design", text: "double-encoded-rejected" }),
      });
      assert.equal(doubleEncRoom.status, 400);
      assert.equal((await doubleEncRoom.json()).code, PROTOCOL.ERRORS.INVALID_PATH);

      const encStatePut = await fetch(`${worker.baseUrl}/v1/state/org_acme%3Asub/kv/k`, {
        method: "PUT",
        headers: acmeJsonHdrs,
        body: JSON.stringify({ value: "percent-encoded-state-ok" }),
      });
      assert.equal(encStatePut.status, 200);
      assert.equal(encStatePut.headers.get("X-Drippy-State-Ns"), "org_acme:sub");
      assert.equal((await encStatePut.json()).ok, true);

      const canonicalStateGet = await fetch(`${worker.baseUrl}/v1/state/org_acme:sub/kv/k`, {
        headers: { Authorization: "Bearer tok_acme_scoped" },
      });
      assert.equal(canonicalStateGet.status, 200);
      const canonicalStateJson = await canonicalStateGet.json();
      assert.equal(canonicalStateJson.found, true);
      assert.equal(canonicalStateJson.value, "percent-encoded-state-ok");

      const betaStateDenied = await fetch(`${worker.baseUrl}/v1/state/org_acme%3Asub/kv/k`, {
        headers: { Authorization: "Bearer tok_beta_scoped" },
      });
      assert.equal(betaStateDenied.status, 403);

      const doubleEncState = await fetch(`${worker.baseUrl}/v1/state/org_acme%253Asub/kv/k`, {
        headers: { Authorization: "Bearer tok_acme_scoped" },
      });
      assert.equal(doubleEncState.status, 400);
      assert.equal((await doubleEncState.json()).code, PROTOCOL.ERRORS.INVALID_PATH);
    } finally {
      await worker.close();
    }

    // 11k. POST /mcp 401 MUST include RFC 9728 WWW-Authenticate honoring DRIPPY_MCP_OAUTH_ISSUER when configured
    const issuerWorker = await bootPrintedWorker(t11OutDir, t11Persist, [
      "DRIPPY_MCP_OAUTH_ISSUER:https://auth.acme.example/",
    ]);
    try {
      const mcpIssuerUnauth = await fetch(`${issuerWorker.baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(mcpIssuerUnauth.status, 401);
      assert.equal(
        mcpIssuerUnauth.headers.get("WWW-Authenticate"),
        'Bearer realm="drippy-mcp", resource_metadata="https://auth.acme.example/.well-known/oauth-protected-resource"'
      );

      // Invalid Bearer token (auth.errorStatus === 401) on POST /mcp MUST also include RFC 9728 WWW-Authenticate
      const mcpIssuerBadTok = await fetch(`${issuerWorker.baseUrl}/mcp`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer invalid_mcp_token_xyz",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      });
      assert.equal(mcpIssuerBadTok.status, 401);
      assert.equal(
        mcpIssuerBadTok.headers.get("WWW-Authenticate"),
        'Bearer realm="drippy-mcp", resource_metadata="https://auth.acme.example/.well-known/oauth-protected-resource"'
      );
    } finally {
      await issuerWorker.close();
    }
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nDrippy v1.0.1 Hardening E2E Summary: ${passed} passed, ${failed} failed`);
process.exit(failed > 0 ? 1 : 0);
