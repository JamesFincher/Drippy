import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";

import { parseJsonStdout, runCfJson } from "../cli/cf-driver.mjs";
import {
  computeIncrementalDoMigrations,
  envDomainName,
  envResourceName,
  generateCloudflareConfigTs,
} from "../cli/cloudflare-config.mjs";
import { planDnsRecords, syncDnsRecords, teardownPreviewDns } from "../cli/dns.mjs";
import { renderInstallSh, renderLlmsFullTxt, renderSkillMd } from "../cli/guides.mjs";
import {
  BLOODWORKER_CONTROL_PLANE_PROMPTS,
  BLOODWORKER_CONTROL_PLANE_TOOLS,
  BLOODWORKER_V2_TOOLS,
  CONTROL_PLANE_PROMPTS,
  CONTROL_PLANE_TOOLS,
  handleControlPlaneRpc,
  startMcpStdioServer,
} from "../cli/mcp-server.mjs";
import { parseBloodSpec } from "../cli/parser.mjs";
import { generateReplayBloodTest, planPerimeterResources } from "../cli/perimeter.mjs";
import {
  deployServiceWithCf,
  destroyEnvResources,
  loadDeployState,
  planInfraDiff,
  verifyPostDeployCanary,
} from "../cli/provision.mjs";
import {
  checkSecretReadiness,
  collectRequiredSecrets,
  pushSecrets,
} from "../cli/secrets.mjs";

// Resolve extensionless TypeScript relative imports inside runtime/worker/*.ts under Node ESM
registerHooks({
  resolve(specifier, ctx, next) {
    if (specifier === "cloudflare:workers") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }",
      };
    }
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

const {
  authenticateJwtJwks,
  authenticateRequest,
  authorizeShardAccess,
  encodeMutationId,
  handleRealtimeTicketRoute,
  isAllowedJwksUrl,
  issueRealtimeTicket,
  issueSessionCookie,
  verifyJwtWithJwk,
  verifyRealtimeTicket,
  verifySessionCookie,
} = await import("../runtime/worker/auth.ts");
const { handleRoomRoute } = await import("../runtime/worker/cf-pubsub.ts");
const { handleStateRoute } = await import("../runtime/worker/cf-state.ts");
const { handlePrintedLedgerRoute, handleShardMutationRoute } = await import("../runtime/worker/mutations-router.ts");
const { evaluateEdgeGuard } = await import("../runtime/worker/http.ts");
const {
  computePkceS256,
  handleMcpOAuthRoute,
  verifyMcpOAuthBearer,
  verifyPkceS256,
} = await import("../runtime/worker/mcp-oauth.ts");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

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

function makeRichServiceSource(name = "acme-edge") {
  return `namespace acme_edge

// @bloodworker.service name="${name}" version="1.0.0" description="Control-plane E2E fixture" cors="*"
// @bloodworker.domain "api.acme.example" zone="acme.example"
// @bloodworker.domain "tenants.acme.example" zone="acme.example" saas=true
// @bloodworker.auth jwks="https://auth.acme.example/.well-known/jwks.json" issuer="https://auth.acme.example" audience="${name}"
// @bloodworker.mcp oauth=true scopes="read,write"
// @bloodworker.waf rate="100/min" action="block"
// @bloodworker.guard countries="US,CA" deny_countries="KP" min_bot_score=30 mtls=true asns="13335"
// @bloodworker.access group="eng@acme.example" policy="allow"
// @bloodworker.ai_security pii=true prompt_injection=true
// @bloodworker.binding kind="sql" name="APP_DB"
// @bloodworker.binding kind="blob" name="UPLOADS"
// @bloodworker.binding kind="kv" name="CACHE_KV"
// @bloodworker.binding kind="queue" name="JOBS"
// @bloodworker.on_r2_upload bucket="UPLOADS" queue="UPLOAD_EVENTS" prefix="incoming/" suffix=".pdf"
// @bloodworker.on_email domain="acme.example" address="support@acme.example"
// @bloodworker.secret STRIPE_WEBHOOK_SECRET
// @bloodworker.secret OPENAI_API_KEY store="secrets_store" store_id="acme-store"
// @bloodworker.table name="orders" scope="global" fields="id:str,total_cents:i64"
// @bloodworker.table name="entries" scope="shard" shard="tenant_id" fields="id:str,tenant_id:str,amount_cents:i64"
// @bloodworker.shard key="tenant_id"
// @bloodworker.state key="tenant_id" adapter="do"
// @bloodworker.pubsub key="room_id" resumable=true

/// @bloodworker.route GET /health summary="Health check" tier="read_only" cost=1
/// @bloodworker.returns status=200 description="Healthy"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @bloodworker.route POST /v1/tenants/{tenant_id}/charge summary="Approve charge" tier="requires_approval" cost=5 idempotent=true shard="tenant_id" verify_hmac="STRIPE_WEBHOOK_SECRET"
/// @bloodworker.needs cf.Tenant cf.Db cf.Email
/// @bloodworker.mutation kind="transfer" reversible=true max_stage_ttl_ms=60000
/// @bloodworker.waf rate="20/min" action="managed_challenge"
/// @bloodworker.access group="finance@acme.example" policy="allow"
/// @bloodworker.extract path:tenant_id
/// @bloodworker.validate amount_cents:int(1..1000000) memo:str(2..120)?
/// @bloodworker.example {"amount_cents":500,"memo":"Invoice 42"}
pub fn handle_charge(ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"charged\\":true,\\"body\\":\${ctx.body}}")
}
`;
}

function base64UrlEncode(input) {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : Buffer.from(input);
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

async function signJwt({ header, payload, privateKey, signAlg }) {
  const h = base64UrlEncode(JSON.stringify(header));
  const p = base64UrlEncode(JSON.stringify(payload));
  const signingInput = new TextEncoder().encode(`${h}.${p}`);
  const sig = await crypto.subtle.sign(signAlg, privateKey, signingInput);
  return `${h}.${p}.${base64UrlEncode(new Uint8Array(sig))}`;
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-cp-e2e-"));

try {
  // =========================================================================
  // 1. cli/cloudflare-config.mjs
  // =========================================================================
  await test("1. cloudflare-config: envResourceName, envDomainName, incremental DO migrations (v1->v2 immutable), generateCloudflareConfigTs", async () => {
    assert.equal(envResourceName("billing-api", "prod"), "billing-api");
    assert.equal(envResourceName("billing-api", "production"), "billing-api");
    assert.equal(envResourceName("billing-api", "staging"), "staging-billing-api");
    assert.equal(envResourceName("billing-api", "dev"), "dev-billing-api");
    assert.equal(envResourceName("billing-api", "preview"), "preview-billing-api");

    assert.equal(envDomainName("api.acme.example", "prod"), "api.acme.example");
    assert.equal(envDomainName("api.acme.example", "staging"), "staging.api.acme.example");
    assert.equal(envDomainName("api.acme.example", "dev"), "dev.api.acme.example");

    // Incremental DO migrations: v1 initial
    const v1 = computeIncrementalDoMigrations([], ["BwServiceDO", "BwShardDO"]);
    assert.equal(v1.changed, true);
    assert.equal(v1.latestTag, "v1");
    assert.deepEqual(v1.addedClasses, ["BwServiceDO", "BwShardDO"]);
    assert.deepEqual(v1.migrations, [
      { tag: "v1", new_sqlite_classes: ["BwServiceDO", "BwShardDO"] },
    ]);

    // Idempotent no-op when classes unchanged
    const v1Same = computeIncrementalDoMigrations(v1.migrations, ["BwServiceDO", "BwShardDO"]);
    assert.equal(v1Same.changed, false);
    assert.equal(v1Same.latestTag, "v1");
    assert.equal(v1Same.migrations.length, 1);

    // v1 -> v2 appends ONLY new classes and NEVER mutates v1!
    const v1Snapshot = JSON.stringify(v1.migrations[0]);
    const v2 = computeIncrementalDoMigrations(v1.migrations, [
      "BwServiceDO",
      "BwShardDO",
      "BwStateDO",
      "BwRoomDO",
    ]);
    assert.equal(v2.changed, true);
    assert.equal(v2.latestTag, "v2");
    assert.deepEqual(v2.addedClasses, ["BwStateDO", "BwRoomDO"]);
    assert.equal(v2.migrations.length, 2);
    assert.equal(JSON.stringify(v2.migrations[0]), v1Snapshot, "v1 migration MUST NOT be mutated");
    assert.deepEqual(v2.migrations[1], {
      tag: "v2",
      new_sqlite_classes: ["BwStateDO", "BwRoomDO"],
    });

    // generateCloudflareConfigTs
    const svcDir = path.join(tmpRoot, "cf-cfg-svc");
    fs.mkdirSync(svcDir, { recursive: true });
    const spec = parseBloodSpec(makeRichServiceSource("acme-edge"), path.join(svcDir, "service.blood"), svcDir);
    const outDir = path.join(svcDir, ".bw", "acme-edge");
    const ts = generateCloudflareConfigTs(spec, outDir, {
      env: "staging",
      deployState: {
        resources: {
          d1: { APP_DB: { id: "d1-uuid-1234", name: "staging-acme-edge-app-db" } },
          kv: { CACHE_KV: { id: "kv-id-5678", name: "staging-acme-edge-cache-kv" } },
          r2: { UPLOADS: { name: "staging-acme-edge-uploads" } },
        },
      },
    });
    assert.match(ts, /from "cf\/config"/);
    assert.match(ts, /name:\s*"staging-acme-edge"/);
    assert.match(ts, /BLOODWORKER_DEV_MODE:\s*bindings\.text\("false"\)/);
    assert.match(ts, /BwServiceDO:\s*exports\.durableObject\(\{\s*storage:\s*"sqlite"\s*\}\)/);
    assert.match(ts, /BwShardDO:/);
    assert.match(ts, /BwStateDO:/);
    assert.match(ts, /BwRoomDO:/);
    assert.match(ts, /APP_DB:/);
    assert.match(ts, /UPLOADS:/);
    assert.match(ts, /CACHE_KV:/);

    // Assets runWorkerFirst defaults to false & scope="do" tables never provision D1
    const doOnlyDir = path.join(tmpRoot, "do-only-cfg-svc");
    fs.mkdirSync(doOnlyDir, { recursive: true });
    const doOnlySpec = {
      name: "do-only-svc",
      version: "1.0.0",
      serviceDir: doOnlyDir,
      filePath: path.join(doOnlyDir, "service.blood"),
      assets: "./public",
      tables: [{ name: "ephemeral", scope: "do", fields: [{ name: "id", type: "str" }, { name: "val", type: "str" }] }],
      bindings: [],
      routes: [{ method: "GET", pattern: "/health", tier: "read_only" }],
    };
    const doOnlyTs = generateCloudflareConfigTs(doOnlySpec, path.join(doOnlyDir, ".bw", "do-only-svc"), {
      env: "prod",
    });
    assert.match(doOnlyTs, /assets:\s*\{\s*runWorkerFirst:\s*false\s*\}/);
    assert.equal(doOnlyTs.includes("bindings.d1("), false, 'scope="do" table must not provision a D1 binding');
  });

  // =========================================================================
  // 2. cli/secrets.mjs
  // =========================================================================
  await test("2. secrets: collectRequiredSecrets, checkSecretReadiness, pushSecrets dry-run + --generate-approval-secret", async () => {
    const svcDir = path.join(tmpRoot, "secrets-svc");
    fs.mkdirSync(svcDir, { recursive: true });
    const spec = parseBloodSpec(makeRichServiceSource("sec-svc"), path.join(svcDir, "service.blood"), svcDir);

    const required = collectRequiredSecrets(spec);
    const names = required.map((r) => r.name);
    assert.ok(names.includes("STRIPE_WEBHOOK_SECRET"));
    assert.ok(names.includes("OPENAI_API_KEY"));
    assert.ok(names.includes("BLOODWORKER_API_KEYS"));
    assert.ok(names.includes("BLOODWORKER_APPROVAL_SECRET"));
    const openaiMeta = required.find((r) => r.name === "OPENAI_API_KEY");
    assert.equal(openaiMeta.store, "secrets_store");
    assert.equal(openaiMeta.storeId, "acme-store");

    // Check missing before .dev.vars (spec with @bloodworker.auth satisfies BLOODWORKER_API_KEYS via BLOODWORKER_JWKS_URL; spec without @bloodworker.auth requires BLOODWORKER_API_KEYS)
    const before = checkSecretReadiness(spec, {
      serviceDir: svcDir,
      checkProcessEnv: false,
    });
    assert.equal(before.ok, false);
    assert.ok(before.missing.includes("BLOODWORKER_APPROVAL_SECRET"));
    const noAuthSpec = parseBloodSpec(
      makeRichServiceSource("sec-no-auth").replace(/^\/\/ @bloodworker\.auth .*$/m, ""),
      path.join(svcDir, "no-auth.blood"),
      svcDir
    );
    const beforeNoAuth = checkSecretReadiness(noAuthSpec, {
      serviceDir: svcDir,
      checkProcessEnv: false,
    });
    assert.equal(beforeNoAuth.ok, false);
    assert.ok(beforeNoAuth.missing.includes("BLOODWORKER_API_KEYS"));

    // Populate .dev.vars (intentionally omitting BLOODWORKER_APPROVAL_SECRET to test auto-generation)
    const secretVal = "whsec_live_super_secret_value_12345";
    fs.writeFileSync(
      path.join(svcDir, ".dev.vars"),
      [
        `BLOODWORKER_API_KEYS='[{"token":"tok_prod_abc","principal":"ops","scope":"admin","maxBudget":5000}]'`,
        `STRIPE_WEBHOOK_SECRET="${secretVal}"`,
        `OPENAI_API_KEY="sk-live-secret-999"`,
      ].join("\n")
    );

    const partial = checkSecretReadiness(spec, {
      serviceDir: svcDir,
      checkProcessEnv: false,
    });
    assert.equal(partial.ok, false);
    assert.deepEqual(partial.missing, ["BLOODWORKER_APPROVAL_SECRET"]);
    assert.deepEqual(partial.warnings, [], "Valid JSON array BLOODWORKER_API_KEYS should produce no warnings");

    // Valid object-map BLOODWORKER_API_KEYS via envVars produces no warnings
    const mapValid = checkSecretReadiness(spec, {
      serviceDir: svcDir,
      checkDevVars: false,
      envVars: {
        BLOODWORKER_API_KEYS: '{"tok_map_1":{"principal":"ops","scope":"admin","maxBudget":1000,"shards":["*"]}}',
      },
    });
    assert.deepEqual(mapValid.warnings, [], "Valid JSON object-map BLOODWORKER_API_KEYS should produce no warnings");

    // Malformed BLOODWORKER_API_KEYS attaches a warning
    const malformed = checkSecretReadiness(spec, {
      serviceDir: svcDir,
      checkDevVars: false,
      envVars: {
        BLOODWORKER_API_KEYS: "not-valid-json{{{",
      },
    });
    assert.ok(Array.isArray(malformed.warnings) && malformed.warnings.length >= 1, "Malformed BLOODWORKER_API_KEYS must attach warnings");
    assert.match(malformed.warnings[0], /BLOODWORKER_API_KEYS/);

    const primitiveInvalid = checkSecretReadiness(spec, {
      serviceDir: svcDir,
      checkDevVars: false,
      envVars: {
        BLOODWORKER_API_KEYS: '"just-a-string"',
      },
    });
    assert.ok(Array.isArray(primitiveInvalid.warnings) && primitiveInvalid.warnings.length >= 1, "Non-array/object BLOODWORKER_API_KEYS must attach warnings");

    // pushSecrets dry-run with generateApprovalSecret: true
    const pushed = pushSecrets(spec, svcDir, {
      env: "staging",
      dryRun: true,
      generateApprovalSecret: true,
    });
    assert.equal(pushed.dryRun, true);
    assert.deepEqual(pushed.generated, ["BLOODWORKER_APPROVAL_SECRET"]);
    assert.deepEqual(pushed.missing, []);
    assert.ok(pushed.commands.length >= 2, "expected bulk-edit + secrets-store commands");
    // Verify raw secret plaintext is NEVER leaked in command summaries
    const serialized = JSON.stringify(pushed);
    assert.equal(serialized.includes(secretVal), false, "raw secret leaked in pushSecrets output!");
    assert.equal(serialized.includes("sk-live-secret-999"), false, "secrets_store secret leaked!");
    assert.match(serialized, /\[REDACTED\]/);
  });

  // =========================================================================
  // 3. cli/provision.mjs
  // =========================================================================
  await test("3. provision: planInfraDiff, deployServiceWithCf dry-run & idempotent state, D1 Time Travel bookmark before migrations, canary pass/rollback, destroy prod refusal", async () => {
    const svcDir = path.join(tmpRoot, "prov-svc");
    const bloodworkerRoot = path.join(svcDir, ".bw");
    const outDir = path.join(bloodworkerRoot, "prov-svc");
    fs.mkdirSync(path.join(outDir, "contracts"), { recursive: true });
    const spec = parseBloodSpec(makeRichServiceSource("prov-svc"), path.join(svcDir, "service.blood"), svcDir);
    const expectedOpenApi = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "prov-svc", version: "1.0.0" },
      paths: { "/health": { get: { responses: { "200": { description: "Healthy" } } } } },
    });
    fs.writeFileSync(path.join(outDir, "contracts", "openapi.json"), expectedOpenApi);
    const build = { spec, bloodworkerRoot, outDir };

    // 3a. planInfraDiff on empty state
    const initialPlan = planInfraDiff(spec, loadDeployState(bloodworkerRoot, "staging"), { env: "staging" });
    assert.equal(initialPlan.workerName, "staging-prov-svc");
    assert.ok(initialPlan.toCreate.some((x) => x.kind === "d1" && x.binding === "APP_DB"));
    assert.ok(initialPlan.toCreate.some((x) => x.kind === "kv" && x.binding === "CACHE_KV"));
    assert.ok(initialPlan.toCreate.some((x) => x.kind === "r2" && x.binding === "UPLOADS"));
    assert.ok(initialPlan.toCreate.some((x) => x.kind === "queues" && x.binding === "JOBS"));
    assert.ok(initialPlan.toCreate.some((x) => x.kind === "doMigrations" && x.tag === "v1"));

    // 3b. deployServiceWithCf dry-run does NOT create deploy-state file
    const dryRes = await deployServiceWithCf(build, {
      env: "staging",
      dryRun: true,
      driver: "cf",
      skipSecretCheck: true,
    });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.equal(fs.existsSync(path.join(bloodworkerRoot, "deploy-state.staging.json")), false);

    // 3c. Live deploy #1 with mocked execFn -> provisions resources, captures D1 bookmark BEFORE applying migrations with DB ID, persists state
    const cfCallLog = [];
    const realD1Id = "d1-real-uuid-8888-aaaa";
    const mockExecCf = (bin, args) => {
      cfCallLog.push([bin, ...args]);
      const joined = args.join(" ");
      if (joined.startsWith("d1 create")) {
        return { stdout: JSON.stringify({ uuid: realD1Id, name: "staging-prov-svc-app-db" }) };
      }
      if (joined.startsWith("kv namespaces create")) {
        return { stdout: JSON.stringify({ id: "kv-real-id-1111" }) };
      }
      if (joined.startsWith("r2 buckets create")) {
        return { stdout: JSON.stringify({ name: "staging-prov-svc-uploads" }) };
      }
      if (joined.startsWith("queues create")) {
        return { stdout: JSON.stringify({ queue_id: `q-${cfCallLog.length}` }) };
      }
      if (joined.startsWith("d1 time-travel get-bookmark")) {
        return { stdout: JSON.stringify({ bookmark: "bm-2026-12-29-001" }) };
      }
      if (joined.startsWith("d1 migrations apply")) {
        return { stdout: JSON.stringify({ applied: true }) };
      }
      if (joined.startsWith("deploy") || joined.startsWith("workers versions upload")) {
        return { stdout: JSON.stringify({ version_id: "ver-0001" }) };
      }
      if (joined.startsWith("workers deployments create")) {
        return { stdout: JSON.stringify({ ok: true }) };
      }
      return { stdout: JSON.stringify({ ok: true }) };
    };

    const live1 = await deployServiceWithCf(build, {
      env: "staging",
      dryRun: false,
      driver: "cf",
      skipSecretCheck: true,
      execFn: mockExecCf,
    });
    assert.equal(live1.ok, true);
    assert.equal(live1.versionId, "ver-0001");
    assert.ok(fs.existsSync(path.join(bloodworkerRoot, "deploy-state.staging.json")));

    // Verify D1 Time Travel bookmark happened STRICTLY BEFORE `cf d1 migrations apply <real-db-id>`
    const bmIdx = cfCallLog.findIndex((c) => c.slice(1).join(" ").startsWith(`d1 time-travel get-bookmark ${realD1Id}`));
    const migIdx = cfCallLog.findIndex((c) => c.slice(1).join(" ").startsWith(`d1 migrations apply ${realD1Id}`));
    assert.ok(bmIdx >= 0, "Expected cf d1 time-travel get-bookmark <real-db-id>");
    assert.ok(migIdx > bmIdx, "D1 Time Travel bookmark MUST precede cf d1 migrations apply <real-db-id>");
    assert.equal(
      cfCallLog.some((c) => c.slice(1).join(" ").includes("d1 migrations apply staging-prov-svc-app-db")),
      false,
      "MUST NEVER pass D1 database name instead of real DB ID to migrations apply"
    );

    // 3d. Idempotent deploy #2 reuses stored IDs (zero re-creates!)
    cfCallLog.length = 0;
    const live2 = await deployServiceWithCf(build, {
      env: "staging",
      dryRun: false,
      driver: "cf",
      skipSecretCheck: true,
      execFn: mockExecCf,
      canary: true,
      canaryUrl: "https://staging.api.acme.example",
      fetchFn: async (url) => {
        if (url.endsWith("/openapi.json")) return new Response(expectedOpenApi, { status: 200 });
        if (url.endsWith("/_bench/router")) return new Response("Not Found", { status: 404 });
        if (url.endsWith("/health")) return new Response('{"status":"ok"}', { status: 200 });
        return new Response("Not Found", { status: 404 });
      },
    });
    assert.equal(live2.ok, true);
    assert.equal(live2.provisioned.length, 0, "Idempotent second deploy must NOT re-provision existing resources");
    assert.equal(live2.canary.ok, true);
    assert.equal(live2.canary.checks.openapiParity.ok, true);
    assert.equal(live2.canary.checks.devModeDisabled.ok, true);
    assert.equal(live2.canary.checks.health.ok, true);
    assert.equal(live2.rolledBack, false);

    // 3e. Direct verifyPostDeployCanary pass vs mismatch
    const directPass = await verifyPostDeployCanary("https://staging.api.acme.example", expectedOpenApi, {
      spec,
      fetchFn: async (url) => {
        if (url.endsWith("/openapi.json")) return new Response(expectedOpenApi, { status: 200 });
        if (url.endsWith("/_bench/router")) return new Response("Not Found", { status: 404 });
        return new Response('{"status":"ok"}', { status: 200 });
      },
    });
    assert.equal(directPass.ok, true);

    // 3f. Canary mismatch triggers automatic rollback + surfaces D1 Time Travel restore command!
    cfCallLog.length = 0;
    const rollbackDeploy = await deployServiceWithCf(build, {
      env: "staging",
      dryRun: false,
      driver: "cf",
      skipSecretCheck: true,
      execFn: (bin, args) => {
        if (args[0] === "deploy") {
          cfCallLog.push([bin, ...args]);
          return { stdout: JSON.stringify({ version_id: "ver-0002-bad" }) };
        }
        return mockExecCf(bin, args);
      },
      canaryUrl: "https://staging.api.acme.example",
      fetchFn: async (url) => {
        if (url.endsWith("/openapi.json")) return new Response('{"openapi":"3.1.0","drifted":true}', { status: 200 });
        if (url.endsWith("/_bench/router")) return new Response('{"dev":true}', { status: 200 });
        return new Response("Internal Error", { status: 500 });
      },
    });
    assert.equal(rollbackDeploy.ok, false);
    assert.equal(rollbackDeploy.rolledBack, true);
    assert.equal(rollbackDeploy.rollback.triggered, true);
    assert.equal(rollbackDeploy.rollback.previousVersionId, "ver-0001");
    assert.ok(rollbackDeploy.rollback.d1RestoreCommands.length >= 1);
    assert.ok(
      rollbackDeploy.rollback.d1RestoreCommands[0].join(" ").includes(`d1 time-travel restore ${realD1Id} --bookmark bm-2026-12-29-001`)
    );
    const rbCall = cfCallLog.find((c) => c.join(" ").includes("workers deployments create") && c.join(" ").includes("ver-0001"));
    assert.ok(rbCall, "Expected automatic rollback deployment back to ver-0001");

    // 3g. destroyEnvResources HARD-REFUSES env === "prod" without confirmProd: true
    assert.throws(
      () => destroyEnvResources(spec, bloodworkerRoot, { env: "prod", dryRun: true }),
      /PROD_DESTROY_REFUSED/
    );
    assert.throws(
      () => destroyEnvResources(spec, bloodworkerRoot, { env: "production", dryRun: true }),
      /PROD_DESTROY_REFUSED/
    );

    // Allows preview environment teardown cleanly
    await deployServiceWithCf(build, {
      env: "preview",
      dryRun: false,
      driver: "cf",
      skipSecretCheck: true,
      execFn: mockExecCf,
    });
    assert.ok(fs.existsSync(path.join(bloodworkerRoot, "deploy-state.preview.json")));
    const destroyed = destroyEnvResources(spec, bloodworkerRoot, {
      env: "preview",
      dryRun: false,
      execFn: () => ({ stdout: JSON.stringify({ ok: true }) }),
    });
    assert.equal(destroyed.ok, true);
    assert.equal(destroyed.stateRemoved, true);
    assert.equal(fs.existsSync(path.join(bloodworkerRoot, "deploy-state.preview.json")), false);
  });

  // =========================================================================
  // 4. cli/dns.mjs
  // =========================================================================
  await test("4. dns: planDnsRecords, syncDnsRecords (public domain, preview branch, SaaS custom hostnames, Email MX/SPF/DKIM/DMARC) + teardownPreviewDns", async () => {
    const svcDir = path.join(tmpRoot, "dns-svc");
    fs.mkdirSync(svcDir, { recursive: true });
    const spec = parseBloodSpec(makeRichServiceSource("dns-svc"), path.join(svcDir, "service.blood"), svcDir);

    const plan = planDnsRecords(spec, { previewBranch: "feat/Payments_V2" });
    assert.equal(plan.previewHost, "feat-payments-v2.preview.api.acme.example");
    assert.equal(plan.previewUrl, "https://feat-payments-v2.preview.api.acme.example");
    assert.ok(plan.customHostnames.some((h) => h.hostname === "tenants.acme.example"), "expected SaaS custom hostname");
    assert.ok(
      plan.operations.some((op) => op.name === "api.acme.example" || op.command.includes("api.acme.example")),
      "expected public custom domain operation"
    );
    assert.ok(
      plan.records.some((r) => r.name === "feat-payments-v2.preview.api.acme.example" && r.type === "CNAME"),
      "expected preview branch CNAME record"
    );

    // Email MX, SPF, DKIM, DMARC
    const hasMx = plan.records.some((r) => r.type === "MX");
    const hasSpf = plan.records.some((r) => r.type === "TXT" && String(r.content).includes("v=spf1"));
    const hasDkim = plan.records.some(
      (r) => (r.type === "TXT" || r.type === "CNAME") && String(r.name).includes("_domainkey")
    );
    const hasDmarc = plan.records.some((r) => r.type === "TXT" && String(r.name).startsWith("_dmarc."));
    assert.ok(hasMx, "expected MX record for email");
    assert.ok(hasSpf, "expected SPF TXT record for email");
    assert.ok(hasDkim, "expected DKIM record for email");
    assert.ok(hasDmarc, "expected DMARC TXT record for email");

    // syncDnsRecords dry-run
    const syncedDry = await syncDnsRecords(spec, { previewBranch: "feat/Payments_V2", dryRun: true });
    assert.equal(syncedDry.ok, true);
    assert.equal(syncedDry.dryRun, true);
    assert.ok(syncedDry.operations.length > 0);
    assert.ok(syncedDry.operations.every((o) => o.status === "dry_run"));

    // teardownPreviewDns live with mocked execFn
    const teardownCalls = [];
    const torn = await teardownPreviewDns(spec, "feat/Payments_V2", {
      dryRun: false,
      execFn: (cmd, args) => {
        teardownCalls.push([cmd, ...args]);
        if (args.includes("list")) {
          return { ok: true, stdout: JSON.stringify([{ id: "rec-preview-99" }]) };
        }
        return { ok: true, stdout: JSON.stringify({ id: "rec-preview-99", deleted: true }) };
      },
    });
    assert.equal(torn.ok, true);
    assert.equal(torn.previewHost, "feat-payments-v2.preview.api.acme.example");
    assert.deepEqual(torn.deletedIds, ["rec-preview-99"]);
    assert.ok(teardownCalls.some((c) => c.includes("delete") && c.includes("rec-preview-99")));
  });

  // =========================================================================
  // 5. cli/perimeter.mjs
  // =========================================================================
  await test("5. perimeter: planPerimeterResources (API Shield, WAF, Zero Trust Access, AI Security, R2 Events) + generateReplayBloodTest PII redaction", async () => {
    const svcDir = path.join(tmpRoot, "perim-svc");
    fs.mkdirSync(svcDir, { recursive: true });
    const spec = parseBloodSpec(makeRichServiceSource("perim-svc"), path.join(svcDir, "service.blood"), svcDir);
    const openapi = { openapi: "3.1.0", info: { title: "perim-svc", version: "1.0.0" }, paths: {} };

    const plan = planPerimeterResources(spec, openapi);
    assert.equal(plan.ok, true);
    assert.equal(plan.summary.apiShield, 1);
    assert.equal(plan.summary.wafRulesets, 1);
    assert.equal(plan.summary.accessPolicies, 2); // 1 service-level + 1 route-level
    assert.equal(plan.summary.aiSecurity, 1);
    assert.equal(plan.summary.r2Events, 1);

    const wafOp = plan.operations.find((o) => o.kind === "waf_ruleset");
    assert.equal(wafOp.ruleCount, 2);
    const r2Op = plan.operations.find((o) => o.kind === "r2_event_notification");
    assert.equal(r2Op.prefix, "incoming/");
    assert.equal(r2Op.suffix, ".pdf");

    // Flight Recorder replay Blood test + PII redaction
    const bloodTest = generateReplayBloodTest(
      {
        trace_id: "trc-9001/err",
        method: "POST",
        path: "/v1/users?token=supersecret123&email=alice@example.com",
        scope: "standard",
        dry_run: false,
        status: 422,
        body: {
          email: "alice@example.com",
          ssn: "123-45-6789",
          password: "my-secret-password",
          authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.secret.sig",
          note: "Cost is $50 for bob@corp.test SSN 987-65-4321",
        },
      },
      "acme_edge"
    );

    // PII MUST be redacted
    assert.equal(bloodTest.includes("alice@example.com"), false, "email leaked!");
    assert.equal(bloodTest.includes("bob@corp.test"), false, "inline email leaked!");
    assert.equal(bloodTest.includes("123-45-6789"), false, "SSN leaked!");
    assert.equal(bloodTest.includes("987-65-4321"), false, "inline SSN leaked!");
    assert.equal(bloodTest.includes("my-secret-password"), false, "password leaked!");
    assert.equal(bloodTest.includes("eyJhbGciOiJSUzI1NiJ9"), false, "Bearer token leaked!");
    assert.equal(bloodTest.includes("supersecret123"), false, "query token leaked!");

    // Valid Blood 0.0.30 syntax invariants
    assert.match(bloodTest, /^namespace acme_edge/);
    assert.match(bloodTest, /test "replay_trc-9001_err"/);
    assert.match(bloodTest, /bw_exec_inner\(frame\.view_of\(\), mut out\)/);
    assert.match(bloodTest, /assert status == 422u16/);
    assert.match(bloodTest, /\$\$50/, "Literal '$' must be escaped as '$$' in Blood 0.0.30 strings");
    assert.equal(bloodTest.includes("let mut "), false, "Must not emit Rust 'let mut' in Blood 0.0.30");
  });

  // =========================================================================
  // 6. cli/mcp-server.mjs
  // =========================================================================
  await test("6. mcp-server: initialize, notifications, tools/list (all 8 tools incl. bloodworker.build & verify.ui), prompts/list & get, resources/read (sdk/fullstack), error hints, print, build, diff, secrets, dlq_triage, replay, deploy dry_run & stdio transport", async () => {
    // 6a. initialize & notification
    const initRes = await handleControlPlaneRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(initRes.jsonrpc, "2.0");
    assert.equal(initRes.id, 1);
    assert.equal(initRes.result.serverInfo.name, "bloodworker-control-plane");
    assert.deepEqual(initRes.result.capabilities.prompts, { listChanged: false });

    const notifRes = await handleControlPlaneRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notifRes, null, "Notifications MUST return null (no response emitted)");

    // 6b. tools/list — all 9 core bloodworker.* tools + 5 v2 bloodworker.* tools
    const listRes = await handleControlPlaneRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "bloodworker.print",
      "bloodworker.build",
      "bloodworker.verify",
      "bloodworker.diff",
      "bloodworker.deploy",
      "bloodworker.secrets",
      "bloodworker.dlq_triage",
      "bloodworker.replay",
      "bloodworker.doctor",
      "bloodworker.plan",
      "bloodworker.capabilities",
      "bloodworker.diagnose",
      "bloodworker.scenario_run",
      "bloodworker.release_check",
    ]);
    assert.equal(CONTROL_PLANE_TOOLS.length, 8);
    assert.equal(BLOODWORKER_CONTROL_PLANE_TOOLS.length, 9);
    const verifyTool = listRes.result.tools.find((t) => t.name === "bloodworker.verify");
    assert.equal(verifyTool.inputSchema.properties.ui.type, "boolean");
    assert.equal(verifyTool.inputSchema.properties.fabric.type, "boolean");
    const buildTool = listRes.result.tools.find((t) => t.name === "bloodworker.build");
    assert.equal(buildTool.inputSchema.properties.fast.type, "boolean");
    assert.equal(buildTool.inputSchema.properties.fabric.type, "boolean");
    const deployTool = listRes.result.tools.find((t) => t.name === "bloodworker.deploy");
    assert.equal(deployTool.inputSchema.properties.fabric.type, "boolean");
    const doctorTool = listRes.result.tools.find((t) => t.name === "bloodworker.doctor");
    assert.ok(doctorTool, "tools/list must include bloodworker.doctor");
    assert.equal(doctorTool.inputSchema.properties.smoke.type, "boolean");

    // 6c. resources/list & resources/read (bloodworker://llms-full, bloodworker://spec, bloodworker://skill, bloodworker://guide/*)
    const resList = await handleControlPlaneRpc({ jsonrpc: "2.0", id: 3, method: "resources/list" });
    assert.ok(resList.result.resources.some((r) => r.uri === "bloodworker://llms-full"));
    assert.ok(resList.result.resources.some((r) => r.uri === "bloodworker://spec"));
    assert.ok(resList.result.resources.some((r) => r.uri === "bloodworker://skill"));
    assert.ok(resList.result.resources.some((r) => r.uri === "bloodworker://guide/sdk"));
    assert.ok(resList.result.resources.some((r) => r.uri === "bloodworker://guide/fullstack"));
    assert.ok(resList.result.resources.some((r) => r.uri === "bloodworker://guide/migration"));
    const specMcpRes = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 40,
      method: "resources/read",
      params: { uri: "bloodworker://spec" },
    });
    assert.match(specMcpRes.result.contents[0].text, /BloodWorker v3\.\d+\.\d+ .* Canonical Specification/);
    const skillMcpRes = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 401,
      method: "resources/read",
      params: { uri: "bloodworker://skill" },
    });
    assert.match(skillMcpRes.result.contents[0].text, /name: bloodworker/);
    const resRead = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: "bloodworker://llms-full" },
    });
    const manualText = resRead.result.contents[0].text;
    assert.equal(manualText, renderLlmsFullTxt());
    assert.match(manualText, /@bloodworker\.domain/);
    assert.match(manualText, /bloodworker mcp/);
    assert.match(manualText, /bloodworker print fabric/);

    const sdkRes = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 41,
      method: "resources/read",
      params: { uri: "bloodworker://guide/sdk" },
    });
    assert.match(sdkRes.result.contents[0].text, /ctx\.step == 0u8/);
    assert.match(sdkRes.result.contents[0].text, /bw_row_str/);

    const fullstackRes = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 42,
      method: "resources/read",
      params: { uri: "bloodworker://guide/fullstack" },
    });
    assert.match(fullstackRes.result.contents[0].text, /\/_auth\/ws-ticket/);
    assert.match(fullstackRes.result.contents[0].text, /assets="\.\/dist"/);

    // 6c2. prompts/list & prompts/get (all 3 bloodworker.* onboarding prompts + validation errors)
    const promptsList = await handleControlPlaneRpc({ jsonrpc: "2.0", id: 43, method: "prompts/list" });
    assert.deepEqual(
      promptsList.result.prompts.map((p) => p.name),
      [
        "bloodworker.onboard",
        "bloodworker.new-fullstack-service",
        "bloodworker.debug-verify-failure",
      ]
    );
    assert.equal(CONTROL_PLANE_PROMPTS.length, 3);
    assert.equal(BLOODWORKER_CONTROL_PLANE_PROMPTS.length, 3);

    const bwOnboardPrompt = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 431,
      method: "prompts/get",
      params: { name: "bloodworker.onboard" },
    });
    assert.match(bwOnboardPrompt.result.messages[0].content.text, /bloodworker:\/\/guide\/overview/);
    assert.match(bwOnboardPrompt.result.messages[0].content.text, /bloodworker\.print/);

    const onboardPrompt = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 44,
      method: "prompts/get",
      params: { name: "bloodworker.onboard" },
    });
    assert.match(onboardPrompt.result.messages[0].content.text, /bloodworker:\/\/guide\/overview/);
    assert.match(onboardPrompt.result.messages[0].content.text, /bloodworker:\/\/guide\/sdk/);
    assert.match(onboardPrompt.result.messages[0].content.text, /bloodworker:\/\/guide\/traps/);

    const newFsPrompt = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 45,
      method: "prompts/get",
      params: { name: "bloodworker.new-fullstack-service", arguments: { name: "team-board", blueprint: "api" } },
    });
    assert.match(newFsPrompt.result.messages[0].content.text, /team-board/);
    assert.match(newFsPrompt.result.messages[0].content.text, /\.dev\.vars/);

    const debugPrompt = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 46,
      method: "prompts/get",
      params: {
        name: "bloodworker.debug-verify-failure",
        arguments: { error_output: "error: let mut x = 0; ctx.step == 0u32" },
      },
    });
    assert.match(debugPrompt.result.messages[0].content.text, /bloodworker:\/\/guide\/traps/);
    assert.match(debugPrompt.result.messages[0].content.text, /bloodworker:\/\/guide\/sdk/);

    const badPromptMissingArg = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 47,
      method: "prompts/get",
      params: { name: "bloodworker.new-fullstack-service", arguments: {} },
    });
    assert.equal(badPromptMissingArg.error.code, -32602);

    const unknownPrompt = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 48,
      method: "prompts/get",
      params: { name: "bloodworker.nonexistent" },
    });
    assert.equal(unknownPrompt.error.code, -32602);

    // 6d. bloodworker.print (single service AND fabric workspace)
    const apiDir = path.join(tmpRoot, "mcp-printed-api");
    const printApi = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "bloodworker.print", arguments: { blueprint: "api", dir: apiDir, name: "mcp-api" } },
    });
    assert.equal(printApi.result.isError, false);
    assert.equal(printApi.result.structuredContent.serviceName, "mcp-api");
    assert.ok(fs.existsSync(path.join(apiDir, "service.blood")));

    const fabDir = path.join(tmpRoot, "mcp-printed-fabric");
    const printFab = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "bloodworker.print", arguments: { blueprint: "fabric", dir: fabDir, name: "acme-mesh" } },
    });
    assert.equal(printFab.result.isError, false);
    assert.ok(fs.existsSync(path.join(fabDir, "fabric.blood")));

    // 6d2. bloodworker.build (fast single-service + fabric dispatch + structured error hint/guide_uri)
    let capturedBuildArgs = null;
    const fastBuildRes = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 61,
        method: "tools/call",
        params: { name: "bloodworker.build", arguments: { target: apiDir, fast: true } },
      },
      {
        deps: {
          index: {
            buildService: (target, opts) => {
              capturedBuildArgs = { target, opts };
              return {
                spec: { name: "mcp-api", version: "1.0.0", routes: [{}, {}] },
                fastMode: true,
                durationMs: 420,
                outDir: path.join(apiDir, ".bw/mcp-api"),
                wasmOutPath: path.join(apiDir, ".bw/mcp-api/bloodworker.wasm"),
                wasmBytes: 180000,
                wasmGzipBytes: 68000,
                wasmBudgetBytes: 102400,
                withinWasmBudget: true,
              };
            },
          },
        },
      }
    );
    assert.equal(fastBuildRes.result.isError, false);
    assert.equal(capturedBuildArgs.opts.fast, true);
    assert.equal(fastBuildRes.result.structuredContent.ok, true);
    assert.equal(fastBuildRes.result.structuredContent.fast, true);
    assert.equal(fastBuildRes.result.structuredContent.service, "mcp-api");

    let capturedFabricBuild = null;
    const fabricBuildRes = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 62,
        method: "tools/call",
        params: { name: "bloodworker.build", arguments: { target: fabDir, fast: true, fabric: true } },
      },
      {
        deps: {
          fabric: {
            buildFabricWorkspace: (target, opts) => {
              capturedFabricBuild = { target, opts };
              return { ok: true, deployOrder: ["auth", "billing"] };
            },
          },
        },
      }
    );
    assert.equal(fabricBuildRes.result.isError, false);
    assert.equal(capturedFabricBuild.opts.fast, true);
    assert.deepEqual(fabricBuildRes.result.structuredContent.deployOrder, ["auth", "billing"]);

    // Verify bloodworker.verify forwards ui: true (and implies e2e: true)
    let capturedVerifyOpts = null;
    const verifyUiRes = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 63,
        method: "tools/call",
        params: { name: "bloodworker.verify", arguments: { target: apiDir, ui: true, strict: true } },
      },
      {
        deps: {
          index: {
            verifyService: (_target, opts) => {
              capturedVerifyOpts = opts;
              return { report: { ok: true }, reportPath: path.join(apiDir, ".bw/verify-report.json") };
            },
          },
        },
      }
    );
    assert.equal(verifyUiRes.result.isError, false);
    assert.equal(capturedVerifyOpts.ui, true);
    assert.equal(capturedVerifyOpts.e2e, true);
    assert.equal(capturedVerifyOpts.strict, true);

    // Verify bloodworker.verify auto-detects a fabric.blood workspace (dir & file path) without explicit fabric=true
    let capturedFabricVerify = null;
    let unexpectedSingleVerify = false;
    const verifyFabricAutoRes = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 631,
        method: "tools/call",
        params: { name: "bloodworker.verify", arguments: { target: fabDir, strict: true, ui: true } },
      },
      {
        deps: {
          index: {
            verifyService: () => {
              unexpectedSingleVerify = true;
              throw new Error("Should not call single-service verifyService on a fabric.blood workspace");
            },
          },
          fabric: {
            verifyFabricWorkspace: (target, opts) => {
              capturedFabricVerify = { target, opts };
              return {
                ok: true,
                deployOrder: ["realtime", "billing", "auth"],
                reportPath: path.join(fabDir, ".bw/fabric-verify-report.json"),
              };
            },
          },
        },
      }
    );
    assert.equal(verifyFabricAutoRes.result.isError, false);
    assert.equal(unexpectedSingleVerify, false);
    assert.equal(capturedFabricVerify.target, fabDir);
    assert.equal(capturedFabricVerify.opts.e2e, true);
    assert.equal(capturedFabricVerify.opts.ui, true);
    assert.equal(capturedFabricVerify.opts.strict, true);
    assert.deepEqual(verifyFabricAutoRes.result.structuredContent.deployOrder, ["realtime", "billing", "auth"]);

    // Also auto-detect when pointing directly at fabric.blood file
    let capturedFabricFileVerify = null;
    const fabricBloodFile = path.join(fabDir, "fabric.blood");
    const verifyFabricFileRes = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 632,
        method: "tools/call",
        params: { name: "bloodworker.verify", arguments: { target: fabricBloodFile, e2e: false } },
      },
      {
        deps: {
          fabric: {
            verifyFabricWorkspace: (target, opts) => {
              capturedFabricFileVerify = { target, opts };
              return { ok: true, deployOrder: ["realtime", "billing", "auth"] };
            },
          },
        },
      }
    );
    assert.equal(verifyFabricFileRes.result.isError, false);
    assert.equal(capturedFabricFileVerify.target, fabricBloodFile);
    assert.equal(capturedFabricFileVerify.opts.e2e, false);

    // Enriched error response includes structured hint + guide_uri
    const errCallRes = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 64,
      method: "tools/call",
      params: { name: "bloodworker.print", arguments: { blueprint: "nonexistent-bp", dir: apiDir } },
    });
    assert.equal(errCallRes.result.isError, true);
    assert.equal(errCallRes.result.structuredContent.ok, false);
    assert.ok(typeof errCallRes.result.structuredContent.hint === "string" && errCallRes.result.structuredContent.hint.length > 0);
    assert.equal(errCallRes.result.structuredContent.guide_uri, "bloodworker://guide/blueprints");

    // 6e. bloodworker.diff (BloodSpec contract diff AND infra=true diff)
    const oldFile = path.join(apiDir, "service.blood");
    const newFile = path.join(tmpRoot, "mcp-api-v2.blood");
    fs.writeFileSync(
      newFile,
      fs.readFileSync(oldFile, "utf8").replace('status:enum(open|in_progress|done)?', 'status:enum(open|in_progress|done|archived)?')
    );
    const diffContract = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "bloodworker.diff", arguments: { old_file: oldFile, new_file: newFile } },
    });
    assert.equal(diffContract.result.isError, false);
    assert.equal(diffContract.result.structuredContent.ok, true);
    assert.ok(diffContract.result.structuredContent.safe.some((s) => s.kind === "enum_widened"));

    const diffInfra = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "bloodworker.diff", arguments: { new_file: apiDir, infra: true, env: "staging" } },
    });
    assert.equal(diffInfra.result.isError, false);
    assert.equal(diffInfra.result.structuredContent.env, "staging");
    assert.equal(diffInfra.result.structuredContent.workerName, "staging-mcp-api");

    // 6f. bloodworker.secrets (check + push dry_run)
    const secCheck = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "bloodworker.secrets", arguments: { target: apiDir, action: "check", env: "staging" } },
    });
    assert.equal(secCheck.result.isError, false);
    assert.ok(secCheck.result.structuredContent.required.includes("BLOODWORKER_API_KEYS"));

    const secPush = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "bloodworker.secrets",
        arguments: { target: apiDir, action: "push", env: "staging", dry_run: true, generate_approval_secret: true },
      },
    });
    assert.equal(secPush.result.isError, false);
    assert.equal(secPush.result.structuredContent.dryRun, true);

    // 6g. bloodworker.dlq_triage (offline rows with mixed error categories + secret redaction)
    const dlqRes = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "bloodworker.dlq_triage",
        arguments: {
          shard_id: "tenant_acme",
          outbox_rows: [
            { id: "evt_1", topic: "webhooks", status: "dead_letter", attempts: 5, last_error: "503 Service Unavailable upstream timeout" },
            { id: "evt_2", topic: "webhooks", status: "failed", attempts: 5, last_error: "401 Unauthorized Bearer tok_secret_xyz" },
            { id: "evt_3", topic: "ledger", status: "dead_letter", attempts: 6, last_error: "422 schema validation error for alice@acme.example" },
            { id: "evt_4", topic: "ledger", status: "pending", attempts: 2, last_error: "429 rate limited" },
            { id: "evt_5", topic: "ledger", status: "delivered", attempts: 1 },
          ],
        },
      },
    });
    assert.equal(dlqRes.result.isError, false);
    const dlq = dlqRes.result.structuredContent;
    assert.equal(dlq.summary.total, 5);
    assert.equal(dlq.summary.dead_lettered, 3);
    assert.equal(dlq.summary.retrying, 1);
    assert.equal(dlq.summary.delivered, 1);
    assert.ok(dlq.remediation_plan.length >= 3);
    const dlqStr = JSON.stringify(dlq);
    assert.equal(dlqStr.includes("tok_secret_xyz"), false, "Bearer token must be redacted in dlq_triage");
    assert.equal(dlqStr.includes("alice@acme.example"), false, "Email must be redacted in dlq_triage");

    // 6h. bloodworker.replay
    const replayRes = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "bloodworker.replay",
        arguments: {
          trace_id: "trc_mcp_42",
          namespace: "mcp_api",
          trace: {
            method: "POST",
            path: "/v1/items",
            status: 201,
            body: { title: "Replay item", email: "hidden@acme.example" },
          },
        },
      },
    });
    assert.equal(replayRes.result.isError, false);
    const replayBlood = replayRes.result.structuredContent.blood_test;
    assert.match(replayBlood, /namespace mcp_api/);
    assert.match(replayBlood, /test "replay_trc_mcp_42"/);
    assert.equal(replayBlood.includes("hidden@acme.example"), false);

    // 6i. bloodworker.deploy defaults dry_run=true when omitted!
    let capturedDeployOpts = null;
    const deploySafeRes = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "bloodworker.deploy", arguments: { target: apiDir, env: "prod" } },
      },
      {
        deps: {
          index: {
            verifyService: () => ({
              build: { spec: { name: "mcp-api" } },
              report: { ok: true },
            }),
          },
          provision: {
            deployServiceWithCf: async (_build, opts) => {
              capturedDeployOpts = opts;
              return { ok: true, dryRun: opts.dryRun };
            },
          },
        },
      }
    );
    assert.equal(deploySafeRes.result.isError, false);
    assert.equal(capturedDeployOpts.dryRun, true, "bloodworker.deploy MUST default dry_run=true for AI safety!");
    assert.equal(deploySafeRes.result.structuredContent.dry_run, true);

    // 6i2. bloodworker.deploy auto-detects fabric.blood workspace and preserves dry_run=true safety default
    let capturedFabricDeploy = null;
    let unexpectedSingleDeploy = false;
    const deployFabricSafeRes = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 131,
        method: "tools/call",
        params: { name: "bloodworker.deploy", arguments: { target: fabDir, env: "staging" } },
      },
      {
        deps: {
          index: {
            verifyService: () => {
              unexpectedSingleDeploy = true;
              throw new Error("Should not call single-service verifyService for fabric deploy");
            },
          },
          fabric: {
            deployFabricWorkspace: (target, opts) => {
              capturedFabricDeploy = { target, opts };
              return {
                ok: true,
                dryRun: opts.dryRun,
                env: opts.env,
                deployOrder: ["realtime", "billing", "auth"],
              };
            },
          },
        },
      }
    );
    assert.equal(deployFabricSafeRes.result.isError, false);
    assert.equal(unexpectedSingleDeploy, false);
    assert.equal(capturedFabricDeploy.target, fabDir);
    assert.equal(capturedFabricDeploy.opts.env, "staging");
    assert.equal(capturedFabricDeploy.opts.dryRun, true, "fabric bloodworker.deploy MUST default dry_run=true!");
    assert.equal(deployFabricSafeRes.result.structuredContent.fabric, true);
    assert.equal(deployFabricSafeRes.result.structuredContent.dry_run, true);
    assert.deepEqual(deployFabricSafeRes.result.structuredContent.deploy.deployOrder, ["realtime", "billing", "auth"]);

    // 6j. startMcpStdioServer newline-delimited JSON-RPC framing
    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks = [];
    output.on("data", (c) => outChunks.push(c.toString("utf8")));
    const srv = startMcpStdioServer({ input, output });
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: "s1", method: "ping" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: "s2", method: "tools/list" })}\n`);
    input.end();
    await srv.done;
    const lines = outChunks.join("").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 2, "Notification must produce zero output lines");
    assert.equal(lines[0].id, "s1");
    assert.equal(lines[1].id, "s2");
    assert.equal(
      lines[1].result.tools.length,
      BLOODWORKER_CONTROL_PLANE_TOOLS.length + BLOODWORKER_V2_TOOLS.length
    );
  });

  // =========================================================================
  // 7. Web Crypto OAuth 2.1 + PKCE S256 (runtime/worker/mcp-oauth.ts)
  // =========================================================================
  await test("7. Web Crypto MCP OAuth 2.1: PKCE S256, metadata, DCR, authorize, token exchange & Bearer verification", async () => {
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk-verifier-2026";
    const challenge = await computePkceS256(verifier);
    assert.equal(await verifyPkceS256(verifier, challenge), true);
    assert.equal(await verifyPkceS256("wrong-verifier-000000000000000000000", challenge), false);

    const oauthSecret = "test_oauth_hmac_secret_256_bits_0123456789abcdef";
    const env = {
      BLOODWORKER_DEV_MODE: "true",
      BLOODWORKER_OAUTH_SECRET: oauthSecret,
    };
    const cfg = { enabled: true, scopes: ["read", "write"] };

    // RFC 9728 & RFC 8414 metadata
    const prm = await handleMcpOAuthRoute(
      new Request("http://127.0.0.1:8787/.well-known/oauth-protected-resource"),
      env,
      "/.well-known/oauth-protected-resource",
      cfg
    );
    assert.equal(prm.status, 200);
    const prmJson = await prm.json();
    assert.equal(prmJson.resource, "http://127.0.0.1:8787/mcp");

    const asm = await handleMcpOAuthRoute(
      new Request("http://127.0.0.1:8787/.well-known/oauth-authorization-server"),
      env,
      "/.well-known/oauth-authorization-server",
      cfg
    );
    assert.equal(asm.status, 200);
    const asmJson = await asm.json();
    assert.deepEqual(asmJson.code_challenge_methods_supported, ["S256"]);

    // DCR (POST /oauth/register)
    const redirectUri = "http://127.0.0.1:9999/callback";
    const dcr = await handleMcpOAuthRoute(
      new Request("http://127.0.0.1:8787/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "antigravity-test", redirect_uris: [redirectUri] }),
      }),
      env,
      "/oauth/register",
      cfg
    );
    assert.equal(dcr.status, 201);
    const client = await dcr.json();
    assert.ok(client.client_id.startsWith("dcl1."));

    // Authorize rejects PKCE method=plain
    const badPlain = await handleMcpOAuthRoute(
      new Request(
        `http://127.0.0.1:8787/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=plain`,
        { headers: { Authorization: "Bearer bw_dev_std_key" } }
      ),
      env,
      "/oauth/authorize",
      cfg
    );
    assert.equal(badPlain.status, 400);

    // Authorize rejects unauthenticated caller
    const unauth = await handleMcpOAuthRoute(
      new Request(
        `http://127.0.0.1:8787/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256`
      ),
      env,
      "/oauth/authorize",
      cfg
    );
    assert.equal(unauth.status, 401);

    // Authorize succeeds with authenticated caller + PKCE S256
    const authz = await handleMcpOAuthRoute(
      new Request(
        `http://127.0.0.1:8787/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=xyz123&scope=write`,
        { headers: { Authorization: "Bearer bw_dev_std_key" } }
      ),
      env,
      "/oauth/authorize",
      cfg
    );
    assert.equal(authz.status, 302);
    const loc = new URL(authz.headers.get("Location"));
    const code = loc.searchParams.get("code");
    assert.ok(code && code.startsWith("dac1."));
    assert.equal(loc.searchParams.get("state"), "xyz123");

    // Token endpoint rejects wrong PKCE verifier
    const badToken = await handleMcpOAuthRoute(
      new Request("http://127.0.0.1:8787/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: "wrong-verifier-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          client_id: client.client_id,
          redirect_uri: redirectUri,
        }),
      }),
      env,
      "/oauth/token",
      cfg
    );
    assert.equal(badToken.status, 400);

    // Token endpoint succeeds with matching PKCE verifier
    const goodToken = await handleMcpOAuthRoute(
      new Request("http://127.0.0.1:8787/oauth/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code,
          code_verifier: verifier,
          client_id: client.client_id,
          redirect_uri: redirectUri,
        }),
      }),
      env,
      "/oauth/token",
      cfg
    );
    assert.equal(goodToken.status, 200);
    const tokJson = await goodToken.json();
    assert.equal(tokJson.token_type, "Bearer");
    assert.ok(tokJson.access_token.startsWith("dat1."));

    // verifyMcpOAuthBearer validates valid token and rejects tampered token
    const verified = await verifyMcpOAuthBearer(tokJson.access_token, oauthSecret);
    assert.ok(verified);
    assert.equal(verified.principal, "dev_standard");
    assert.equal(verified.scope, "standard");
    assert.deepEqual(verified.shards, ["*"]);
    assert.equal(verified.orgId, undefined, "Wildcard sh:['*'] token must NOT set orgId");
    assert.equal(await verifyMcpOAuthBearer(`${tokJson.access_token}x`, oauthSecret), null);

    // Wildcard sh:['*'] dat1. token via authenticateRequest does NOT set orgId
    const oauthAuthEnv = { ...env, BLOODWORKER_MCP_OAUTH_ENABLED: "true" };
    const wildcardDatAuth = await authenticateRequest(
      new Request("http://127.0.0.1:8787/mcp", {
        headers: { Authorization: `Bearer ${tokJson.access_token}` },
      }),
      oauthAuthEnv
    );
    assert.equal(wildcardDatAuth.authenticated, true);
    assert.equal(wildcardDatAuth.principal, "dev_standard");
    assert.deepEqual(wildcardDatAuth.shards, ["*"]);
    assert.equal(wildcardDatAuth.orgId, undefined, "authenticateRequest must NOT set orgId for sh:['*'] dat1. token");

    // Legacy dat1. token with sh:['org_acme'] and NO org field still populates auth.orgId === 'org_acme'
    const signDat1 = async (payloadObj) => {
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(oauthSecret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );
      const signingInput = `dat1.${base64UrlEncode(JSON.stringify(payloadObj))}`;
      const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
      return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;
    };
    const nowSec = Math.floor(Date.now() / 1000);
    const legacyOrgDat = await signDat1({
      t: "access",
      cid: client.client_id,
      p: "legacy_agent",
      s: "standard",
      sh: ["org_acme"],
      mb: 2000,
      iss: "http://127.0.0.1:8787",
      aud: "http://127.0.0.1:8787/mcp",
      iat: nowSec,
      exp: nowSec + 3600,
      jti: "jti_legacy_org_1",
    });
    const verifiedLegacyOrg = await verifyMcpOAuthBearer(legacyOrgDat, oauthSecret);
    assert.ok(verifiedLegacyOrg);
    assert.equal(verifiedLegacyOrg.orgId, "org_acme");
    assert.deepEqual(verifiedLegacyOrg.shards, ["org_acme"]);

    const legacyOrgAuth = await authenticateRequest(
      new Request("http://127.0.0.1:8787/v1/projects", {
        headers: { Authorization: `Bearer ${legacyOrgDat}` },
      }),
      oauthAuthEnv
    );
    assert.equal(legacyOrgAuth.authenticated, true);
    assert.equal(legacyOrgAuth.principal, "legacy_agent");
    assert.equal(legacyOrgAuth.orgId, "org_acme");
    assert.deepEqual(legacyOrgAuth.shards, ["org_acme"]);
    assert.equal(legacyOrgAuth.authSource, "bearer");

    // Multi-shard dat1. without org must NOT guess orgId; forged org:'*' or control chars fail closed
    const multiShardDat = await signDat1({
      t: "access",
      cid: client.client_id,
      p: "multi_agent",
      s: "standard",
      sh: ["org_acme", "org_beta"],
      mb: 2000,
      iss: "http://127.0.0.1:8787",
      aud: "http://127.0.0.1:8787/mcp",
      iat: nowSec,
      exp: nowSec + 3600,
      jti: "jti_multi_1",
    });
    const multiShardAuth = await authenticateRequest(
      new Request("http://127.0.0.1:8787/v1/projects", {
        headers: { Authorization: `Bearer ${multiShardDat}` },
      }),
      oauthAuthEnv
    );
    assert.equal(multiShardAuth.authenticated, true);
    assert.equal(multiShardAuth.orgId, undefined);
    assert.deepEqual(multiShardAuth.shards, ["org_acme", "org_beta"]);

    for (const badOrg of ["*", "org_acme\nX-Injected: 1", "org_acme%3Alobby"]) {
      const forgedBadOrgDat = await signDat1({
        t: "access",
        cid: client.client_id,
        p: "forged_agent",
        s: "admin",
        org: badOrg,
        sh: ["org_acme"],
        mb: 5000,
        iss: "http://127.0.0.1:8787",
        aud: "http://127.0.0.1:8787/mcp",
        iat: nowSec,
        exp: nowSec + 3600,
        jti: `jti_bad_${badOrg.length}`,
      });
      assert.equal(await verifyMcpOAuthBearer(forgedBadOrgDat, oauthSecret), null, `verifyMcpOAuthBearer must reject org='${badOrg}'`);
      const badOrgAuth = await authenticateRequest(
        new Request("http://127.0.0.1:8787/v1/projects", {
          headers: { Authorization: `Bearer ${forgedBadOrgDat}` },
        }),
        oauthAuthEnv
      );
      assert.equal(badOrgAuth.authenticated, false, `authenticateRequest must reject dat1. org='${badOrg}'`);
    }

    // R2 SECURITY FIX: scopes=["read"] MUST cap omitted ?scope=, ?scope=standard, ?scope=write, and ?scope=admin for an admin caller to read_only!
    const readOnlyCfg = { enabled: true, scopes: ["read"] };
    for (const scopeQuery of ["", "&scope=standard", "&scope=write", "&scope=admin"]) {
      const roAuthz = await handleMcpOAuthRoute(
        new Request(
          `http://127.0.0.1:8787/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256${scopeQuery}`,
          { headers: { Authorization: "Bearer bw_dev_admin_key" } }
        ),
        env,
        "/oauth/authorize",
        readOnlyCfg
      );
      assert.equal(roAuthz.status, 302, `Expected 302 for scopes=['read'] with '${scopeQuery}'`);
      const roCode = new URL(roAuthz.headers.get("Location")).searchParams.get("code");
      assert.ok(roCode && roCode.startsWith("dac1."));
      const roTok = await handleMcpOAuthRoute(
        new Request("http://127.0.0.1:8787/oauth/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: roCode,
            code_verifier: verifier,
            client_id: client.client_id,
            redirect_uri: redirectUri,
          }),
        }),
        env,
        "/oauth/token",
        readOnlyCfg
      );
      assert.equal(roTok.status, 200);
      const roTokJson = await roTok.json();
      assert.equal(roTokJson.scope, "read_only", `scopes=['read'] with '${scopeQuery}' must cap token response scope to read_only`);
      const verifiedRo = await verifyMcpOAuthBearer(roTokJson.access_token, oauthSecret);
      assert.ok(verifiedRo);
      assert.equal(verifiedRo.scope, "read_only", `scopes=['read'] with '${scopeQuery}' must cap verified Bearer scope to read_only`);
    }

    // With scopes=["read", "write"], admin caller omitting ?scope= is capped to standard (NOT admin), and ?scope=standard maps to standard
    for (const [scopeQuery, expectedScope] of [
      ["", "standard"],
      ["&scope=standard", "standard"],
      ["&scope=admin", "read_only"],
    ]) {
      const rwAuthz = await handleMcpOAuthRoute(
        new Request(
          `http://127.0.0.1:8787/oauth/authorize?response_type=code&client_id=${encodeURIComponent(client.client_id)}&redirect_uri=${encodeURIComponent(redirectUri)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256${scopeQuery}`,
          { headers: { Authorization: "Bearer bw_dev_admin_key" } }
        ),
        env,
        "/oauth/authorize",
        cfg
      );
      assert.equal(rwAuthz.status, 302);
      const rwCode = new URL(rwAuthz.headers.get("Location")).searchParams.get("code");
      const rwTok = await handleMcpOAuthRoute(
        new Request("http://127.0.0.1:8787/oauth/token", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: rwCode,
            code_verifier: verifier,
            client_id: client.client_id,
            redirect_uri: redirectUri,
          }),
        }),
        env,
        "/oauth/token",
        cfg
      );
      assert.equal(rwTok.status, 200);
      const rwTokJson = await rwTok.json();
      assert.equal(rwTokJson.scope, expectedScope, `scopes=['read','write'] with '${scopeQuery}' expected '${expectedScope}'`);
    }
  });

  // =========================================================================
  // 8. Web Crypto JWKS RS256 & ES256 JWT Verification (runtime/worker/auth.ts)
  // =========================================================================
  await test("8. Web Crypto JWKS JWT verification: RS256 & ES256 valid, expired, wrong audience, wrong issuer & alg:'none' rejected", async () => {
    const nowSec = Math.floor(Date.now() / 1000);

    // Generate real RSA (RS256) and EC P-256 (ES256) keypairs via Web Crypto
    const rsaPair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"]
    );
    const rsaPubJwk = { ...(await crypto.subtle.exportKey("jwk", rsaPair.publicKey)), kid: "rsa-k1", use: "sig", alg: "RS256" };

    const ecPair = await crypto.subtle.generateKey(
      { name: "ECDSA", namedCurve: "P-256" },
      true,
      ["sign", "verify"]
    );
    const ecPubJwk = { ...(await crypto.subtle.exportKey("jwk", ecPair.publicKey)), kid: "ec-k1", use: "sig", alg: "ES256" };

    const rs256Valid = await signJwt({
      header: { alg: "RS256", typ: "JWT", kid: "rsa-k1" },
      payload: {
        sub: "agent_rsa",
        iss: "https://idp.acme.example",
        aud: "acme-api",
        scope: "read write",
        exp: nowSec + 300,
      },
      privateKey: rsaPair.privateKey,
      signAlg: "RSASSA-PKCS1-v1_5",
    });

    const es256Valid = await signJwt({
      header: { alg: "ES256", typ: "JWT", kid: "ec-k1" },
      payload: {
        sub: "agent_ec",
        iss: "https://idp.acme.example",
        aud: ["acme-api", "other"],
        scope: "admin",
        exp: nowSec + 300,
      },
      privateKey: ecPair.privateKey,
      signAlg: { name: "ECDSA", hash: "SHA-256" },
    });

    const rs256Expired = await signJwt({
      header: { alg: "RS256", typ: "JWT", kid: "rsa-k1" },
      payload: {
        sub: "agent_expired",
        iss: "https://idp.acme.example",
        aud: "acme-api",
        scope: "write",
        exp: nowSec - 10,
      },
      privateKey: rsaPair.privateKey,
      signAlg: "RSASSA-PKCS1-v1_5",
    });

    const rs256WrongAud = await signJwt({
      header: { alg: "RS256", typ: "JWT", kid: "rsa-k1" },
      payload: {
        sub: "agent_wrong_aud",
        iss: "https://idp.acme.example",
        aud: "wrong-service",
        scope: "write",
        exp: nowSec + 300,
      },
      privateKey: rsaPair.privateKey,
      signAlg: "RSASSA-PKCS1-v1_5",
    });

    // Unsigned alg: "none" attack token
    const algNoneToken = `${base64UrlEncode(JSON.stringify({ alg: "none", typ: "JWT" }))}.${base64UrlEncode(
      JSON.stringify({ sub: "attacker", iss: "https://idp.acme.example", aud: "acme-api", scope: "admin", exp: nowSec + 300 })
    )}.`;

    const jwksCfg = {
      jwksUrl: "https://idp.acme.example/.well-known/jwks.json",
      issuer: "https://idp.acme.example",
      audience: "acme-api",
    };
    const mockFetchJwks = async () =>
      new Response(JSON.stringify({ keys: [rsaPubJwk, ecPubJwk] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });

    // Valid RS256
    const pRsa = await authenticateJwtJwks(rs256Valid, jwksCfg, mockFetchJwks);
    assert.ok(pRsa);
    assert.equal(pRsa.principal, "agent_rsa");
    assert.equal(pRsa.scope, "standard");

    // Valid ES256
    const pEc = await authenticateJwtJwks(es256Valid, jwksCfg, mockFetchJwks);
    assert.ok(pEc);
    assert.equal(pEc.principal, "agent_ec");
    assert.equal(pEc.scope, "admin");

    // Reject expired, wrong audience, wrong issuer, and alg: "none"
    assert.equal(await verifyJwtWithJwk(rs256Expired, rsaPubJwk, { issuer: jwksCfg.issuer, audience: jwksCfg.audience }), null);
    assert.equal(await verifyJwtWithJwk(rs256WrongAud, rsaPubJwk, { issuer: jwksCfg.issuer, audience: jwksCfg.audience }), null);
    assert.equal(await verifyJwtWithJwk(rs256Valid, rsaPubJwk, { issuer: "https://evil.example", audience: jwksCfg.audience }), null);
    assert.equal(await verifyJwtWithJwk(algNoneToken, rsaPubJwk, { issuer: jwksCfg.issuer, audience: jwksCfg.audience }), null);
    assert.equal(await authenticateJwtJwks(algNoneToken, jwksCfg, mockFetchJwks), null);

    // Loopback HTTP JWKS gated on allowLoopbackHttp (fail-closed in prod) vs non-loopback HTTP rejection
    assert.equal(isAllowedJwksUrl("https://idp.acme.example/.well-known/jwks.json"), true);
    assert.equal(isAllowedJwksUrl("http://127.0.0.1:8787/.well-known/jwks.json"), false);
    assert.equal(isAllowedJwksUrl("http://localhost:8787/.well-known/jwks.json"), false);
    assert.equal(isAllowedJwksUrl("http://[::1]:8787/.well-known/jwks.json"), false);
    assert.equal(isAllowedJwksUrl("http://127.0.0.1:8787/.well-known/jwks.json", true), true);
    assert.equal(isAllowedJwksUrl("http://localhost:8787/.well-known/jwks.json", true), true);
    assert.equal(isAllowedJwksUrl("http://[::1]:8787/.well-known/jwks.json", true), true);
    assert.equal(isAllowedJwksUrl("http://evil.example.com/.well-known/jwks.json", true), false);
    assert.equal(isAllowedJwksUrl("http://127.0.0.1.evil.com/.well-known/jwks.json", true), false);
    assert.equal(isAllowedJwksUrl("http://localhost@evil.example.com/.well-known/jwks.json", true), false);
    assert.equal(isAllowedJwksUrl("https://user:pass@idp.acme.example/.well-known/jwks.json"), false);

    let evilFetchCalled = false;
    const rejectedEvilHttp = await authenticateJwtJwks(
      rs256Valid,
      { ...jwksCfg, jwksUrl: "http://evil.example.com/.well-known/jwks.json", allowLoopbackHttp: true },
      async () => {
        evilFetchCalled = true;
        return mockFetchJwks();
      }
    );
    assert.equal(rejectedEvilHttp, null);
    assert.equal(evilFetchCalled, false, "Non-loopback HTTP JWKS must be rejected before fetch");

    // Redirect blocking: fetchJwksKeys passes redirect:"error" and re-validates resp.url
    let capturedRedirectInit = null;
    const redirectedRes = await authenticateJwtJwks(
      rs256Valid,
      { ...jwksCfg, jwksUrl: "https://redirect.acme.example/.well-known/jwks.json" },
      async (_url, init) => {
        capturedRedirectInit = init?.redirect;
        const r = new Response(JSON.stringify({ keys: [rsaPubJwk] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
        Object.defineProperty(r, "url", { value: "http://evil.example.com/jwks.json" });
        return r;
      }
    );
    assert.equal(capturedRedirectInit, "manual", "fetchJwksKeys must pass redirect:'manual' (workerd-compatible no-follow)");
    assert.equal(redirectedRes, null, "Redirected JWKS response to disallowed URL must be rejected");

    // Start real loopback HTTP JWKS server to verify loopback HTTP, Clerk org/role claims, __session cookie & key rotation
    let activeKeys = [rsaPubJwk, ecPubJwk];
    let jwksFetchCount = 0;
    const jwksServer = http.createServer((req, res) => {
      if (req.url === "/.well-known/jwks.json") {
        jwksFetchCount++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ keys: activeKeys }));
        return;
      }
      if (req.url === "/redirect-jwks") {
        res.writeHead(302, { Location: "/.well-known/jwks.json" });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });
    await new Promise((resolve) => jwksServer.listen(0, "127.0.0.1", resolve));
    const jwksPort = jwksServer.address().port;
    const loopbackJwksUrl = `http://127.0.0.1:${jwksPort}/.well-known/jwks.json`;

    try {
      const betaAdminJwt = await signJwt({
        header: { alg: "RS256", typ: "JWT", kid: "rsa-k1" },
        payload: {
          sub: "user_beta_admin",
          iss: "https://idp.acme.example",
          aud: "acme-api",
          org_id: "org_beta",
          org_role: "org:admin",
          exp: nowSec + 300,
        },
        privateKey: rsaPair.privateKey,
        signAlg: "RSASSA-PKCS1-v1_5",
      });
      const acmeAdminJwt = await signJwt({
        header: { alg: "RS256", typ: "JWT", kid: "rsa-k1" },
        payload: {
          sub: "user_acme_admin",
          iss: "https://idp.acme.example",
          aud: "acme-api",
          metadata: { org_id: "org_acme", org_role: "org:admin" },
          exp: nowSec + 300,
        },
        privateKey: rsaPair.privateKey,
        signAlg: "RSASSA-PKCS1-v1_5",
      });
      const acmeMemberJwt = await signJwt({
        header: { alg: "RS256", typ: "JWT", kid: "rsa-k1" },
        payload: {
          sub: "user_acme_member",
          iss: "https://idp.acme.example",
          aud: "acme-api",
          org_id: "org_acme",
          org_role: "org:member",
          exp: nowSec + 300,
        },
        privateKey: rsaPair.privateKey,
        signAlg: "RSASSA-PKCS1-v1_5",
      });
      const acmeViewerJwt = await signJwt({
        header: { alg: "RS256", typ: "JWT", kid: "rsa-k1" },
        payload: {
          sub: "user_acme_viewer",
          iss: "https://idp.acme.example",
          aud: "acme-api",
          org_id: "org_acme",
          org_role: "org:viewer",
          exp: nowSec + 300,
        },
        privateKey: rsaPair.privateKey,
        signAlg: "RSASSA-PKCS1-v1_5",
      });
      const wildcardOrgJwt = await signJwt({
        header: { alg: "RS256", typ: "JWT", kid: "rsa-k1" },
        payload: {
          sub: "user_wildcard_org",
          iss: "https://idp.acme.example",
          aud: "acme-api",
          org_id: "*",
          org_role: "org:admin",
          exp: nowSec + 300,
        },
        privateKey: rsaPair.privateKey,
        signAlg: "RSASSA-PKCS1-v1_5",
      });
      const metaWildcardOrgJwt = await signJwt({
        header: { alg: "RS256", typ: "JWT", kid: "rsa-k1" },
        payload: {
          sub: "user_meta_wildcard_org",
          iss: "https://idp.acme.example",
          aud: "acme-api",
          metadata: { org_id: "*", org_role: "org:admin" },
          exp: nowSec + 300,
        },
        privateKey: rsaPair.privateKey,
        signAlg: "RSASSA-PKCS1-v1_5",
      });
      const orglessAdminJwt = await signJwt({
        header: { alg: "RS256", typ: "JWT", kid: "rsa-k1" },
        payload: {
          sub: "user_orgless_admin",
          iss: "https://idp.acme.example",
          aud: "acme-api",
          org_role: "org:admin",
          exp: nowSec + 300,
        },
        privateKey: rsaPair.privateKey,
        signAlg: "RSASSA-PKCS1-v1_5",
      });
      const crlfSubJwt = await signJwt({
        header: { alg: "RS256", typ: "JWT", kid: "rsa-k1" },
        payload: {
          sub: "user_evil\nX-Injected: true",
          iss: "https://idp.acme.example",
          aud: "acme-api",
          org_id: "org_acme",
          org_role: "org:admin",
          exp: nowSec + 300,
        },
        privateKey: rsaPair.privateKey,
        signAlg: "RSASSA-PKCS1-v1_5",
      });

      const loopbackCfg = {
        jwksUrl: loopbackJwksUrl,
        issuer: "https://idp.acme.example",
        audience: "acme-api",
        allowLoopbackHttp: true,
      };

      // Loopback HTTP JWKS rejected when allowLoopbackHttp is false/omitted
      assert.equal(
        await authenticateJwtJwks(betaAdminJwt, {
          jwksUrl: loopbackJwksUrl,
          issuer: "https://idp.acme.example",
          audience: "acme-api",
        }),
        null,
        "Plaintext loopback HTTP JWKS must be rejected when allowLoopbackHttp is false"
      );
      assert.equal(jwksFetchCount, 0, "Disallowed loopback JWKS must not issue a fetch");

      // Live HTTP 302 redirect on JWKS endpoint is rejected fail-closed by redirect:"error"
      assert.equal(
        await authenticateJwtJwks(betaAdminJwt, {
          ...loopbackCfg,
          jwksUrl: `http://127.0.0.1:${jwksPort}/redirect-jwks`,
        }),
        null,
        "HTTP 302 redirect on JWKS URL must be rejected fail-closed"
      );

      // Loopback http://127.0.0.1 JWKS succeeds when allowLoopbackHttp=true and maps Clerk org_id & org_role claims
      const betaAdmin = await authenticateJwtJwks(betaAdminJwt, loopbackCfg);
      assert.ok(betaAdmin);
      assert.equal(betaAdmin.principal, "user_beta_admin");
      assert.equal(betaAdmin.scope, "admin");
      assert.equal(betaAdmin.orgId, "org_beta");
      assert.equal(betaAdmin.orgRole, "org:admin");
      assert.deepEqual(betaAdmin.shards, ["org_beta"]);
      assert.equal(betaAdmin.authSource, "bearer");
      assert.equal(jwksFetchCount, 1);

      const acmeAdmin = await authenticateJwtJwks(acmeAdminJwt, loopbackCfg);
      assert.ok(acmeAdmin);
      assert.equal(acmeAdmin.scope, "admin");
      assert.equal(acmeAdmin.orgId, "org_acme");
      assert.equal(acmeAdmin.orgRole, "org:admin");
      assert.deepEqual(acmeAdmin.shards, ["org_acme"]);

      const acmeMember = await authenticateJwtJwks(acmeMemberJwt, loopbackCfg);
      assert.ok(acmeMember);
      assert.equal(acmeMember.scope, "standard");
      assert.deepEqual(acmeMember.shards, ["org_acme"]);

      const acmeViewer = await authenticateJwtJwks(acmeViewerJwt, loopbackCfg);
      assert.ok(acmeViewer);
      assert.equal(acmeViewer.scope, "read_only");
      assert.deepEqual(acmeViewer.shards, ["org_acme"]);

      // R2 SECURITY FIX #1: JWT org_id:"*", \n in sub, and org-less org:admin escalation
      assert.equal(await verifyJwtWithJwk(wildcardOrgJwt, rsaPubJwk, { issuer: jwksCfg.issuer, audience: jwksCfg.audience }), null);
      assert.equal(await verifyJwtWithJwk(metaWildcardOrgJwt, rsaPubJwk, { issuer: jwksCfg.issuer, audience: jwksCfg.audience }), null);
      assert.equal(await verifyJwtWithJwk(crlfSubJwt, rsaPubJwk, { issuer: jwksCfg.issuer, audience: jwksCfg.audience }), null);

      const orglessAdmin = await authenticateJwtJwks(orglessAdminJwt, loopbackCfg);
      assert.ok(orglessAdmin);
      assert.equal(orglessAdmin.scope, "read_only", "org_role:'org:admin' without org_id must downgrade to read_only");
      assert.deepEqual(orglessAdmin.shards, [], "org_role:'org:admin' without org_id must have empty shards []");
      const orglessShardDenied = authorizeShardAccess(orglessAdmin, "org_acme");
      assert.ok(orglessShardDenied);
      assert.equal(orglessShardDenied.status, 403);
      assert.equal(orglessShardDenied.code, "SHARD_ACCESS_DENIED");

      // CRITICAL SECURITY FIX #1: org-scoped admin MUST NOT bypass auth.shards!
      const crossShardDenied = authorizeShardAccess(betaAdmin, "org_acme");
      assert.ok(crossShardDenied);
      assert.equal(crossShardDenied.status, 403);
      assert.equal(crossShardDenied.code, "SHARD_ACCESS_DENIED");
      assert.equal(authorizeShardAccess(betaAdmin, "org_beta"), null);
      assert.equal(authorizeShardAccess(acmeAdmin, "org_acme:design"), null);
      const crossSubShardDenied = authorizeShardAccess(betaAdmin, "org_acme:design");
      assert.ok(crossSubShardDenied);
      assert.equal(crossSubShardDenied.status, 403);
      assert.equal(crossSubShardDenied.code, "SHARD_ACCESS_DENIED");
      const prefixCollisionDenied = authorizeShardAccess(acmeAdmin, "org_acme2");
      assert.ok(prefixCollisionDenied);
      assert.equal(prefixCollisionDenied.status, 403);
      // Unscoped global admin (shards: undefined) is allowed; unscoped standard is denied
      assert.equal(
        authorizeShardAccess({ principal: "global_admin", scope: "admin", maxBudget: 5000, authenticated: true }, "org_acme"),
        null
      );
      const unscopedStdDenied = authorizeShardAccess(
        { principal: "unscoped_std", scope: "standard", maxBudget: 2000, authenticated: true },
        "org_acme"
      );
      assert.ok(unscopedStdDenied);
      assert.equal(unscopedStdDenied.status, 403);

      // authorizeShardAccess safely rejects raw '%' or control chars even for wildcard/global admins
      const globalAdminPrincipal = { principal: "global_admin", scope: "admin", maxBudget: 5000, authenticated: true };
      const wildcardAdminPrincipal = { principal: "wildcard_admin", scope: "admin", maxBudget: 5000, authenticated: true, shards: ["*"] };
      for (const badShard of ["org_acme%3Alobby", "org_acme%2e%2e", "org_acme:foo\nbar", "org_acme\x00", "org_acme/sub", "..", ""]) {
        for (const p of [acmeAdmin, globalAdminPrincipal, wildcardAdminPrincipal]) {
          const denied = authorizeShardAccess(p, badShard);
          assert.ok(denied, `Expected authorizeShardAccess to reject shard '${badShard}' for ${p.principal}`);
          assert.equal(denied.status, 400);
          assert.equal(denied.code, "INVALID_SHARD_ID");
        }
      }

      // Clerk Cookie: __session=<clerk_jwt> transport + fail-closed Authorization precedence + query cred rejection
      const localOrigin = "http://127.0.0.1:8787";
      const clerkEnv = {
        BLOODWORKER_DEV_MODE: "true",
        CLERK_JWKS_URL: loopbackJwksUrl,
        CLERK_ISSUER: "https://idp.acme.example",
        CLERK_AUDIENCE: "acme-api",
        WS_TICKET_SECRET: "ws-ticket-test-secret-0123456789abcdef",
        BLOODWORKER_API_KEYS: JSON.stringify([{ token: "tok_org_key_1", principal: "svc_key", scope: "standard", shards: ["org_acme"] }]),
      };

      // Plaintext http://127.0.0.1 JWKS rejected when BLOODWORKER_DEV_MODE: "false" (production) or non-loopback host
      const prodLoopbackRejected = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects`, {
          headers: { Authorization: `Bearer ${betaAdminJwt}` },
        }),
        { ...clerkEnv, BLOODWORKER_DEV_MODE: "false" }
      );
      assert.equal(prodLoopbackRejected.authenticated, false, "Plaintext loopback JWKS must fail closed when BLOODWORKER_DEV_MODE='false'");

      const nonLoopbackReqRejected = await authenticateRequest(
        new Request("https://app.acme.example/v1/projects", {
          headers: { Authorization: `Bearer ${betaAdminJwt}` },
        }),
        clerkEnv
      );
      assert.equal(nonLoopbackReqRejected.authenticated, false, "Plaintext loopback JWKS must fail closed on non-loopback request host");

      // JWT org_id: "*" and \n in sub fail closed with 401 INVALID_ORG_CLAIM / INVALID_TOKEN_CLAIMS
      const wildcardOrgAuth = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects`, {
          headers: { Authorization: `Bearer ${wildcardOrgJwt}` },
        }),
        clerkEnv
      );
      assert.equal(wildcardOrgAuth.authenticated, false);
      assert.equal(wildcardOrgAuth.errorStatus, 401);
      assert.equal(wildcardOrgAuth.errorCode, "INVALID_ORG_CLAIM");

      const crlfSubAuth = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects`, {
          headers: { Authorization: `Bearer ${crlfSubJwt}` },
        }),
        clerkEnv
      );
      assert.equal(crlfSubAuth.authenticated, false);
      assert.equal(crlfSubAuth.errorStatus, 401);
      assert.equal(crlfSubAuth.errorCode, "INVALID_TOKEN_CLAIMS");

      const cookieAuth = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects`, {
          headers: { Cookie: `foo=bar; __session=${betaAdminJwt}` },
        }),
        clerkEnv
      );
      assert.equal(cookieAuth.authenticated, true);
      assert.equal(cookieAuth.principal, "user_beta_admin");
      assert.equal(cookieAuth.scope, "admin");
      assert.equal(cookieAuth.orgId, "org_beta");
      assert.deepEqual(cookieAuth.shards, ["org_beta"]);
      assert.equal(cookieAuth.authSource, "cookie");

      // Cookie CSRF protection on state-changing methods (POST/PUT/PATCH/DELETE)
      const csrfEvilOrigin = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects`, {
          method: "POST",
          headers: {
            Cookie: `__session=${acmeAdminJwt}`,
            Origin: "https://evil.example",
          },
        }),
        clerkEnv
      );
      assert.equal(csrfEvilOrigin.authenticated, false);
      assert.equal(csrfEvilOrigin.errorStatus, 403);
      assert.equal(csrfEvilOrigin.errorCode, "CSRF_REJECTED");

      const csrfNullOrigin = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects`, {
          method: "POST",
          headers: {
            Cookie: `__session=${acmeAdminJwt}`,
            Origin: "null",
          },
        }),
        clerkEnv
      );
      assert.equal(csrfNullOrigin.authenticated, false);
      assert.equal(csrfNullOrigin.errorStatus, 403);
      assert.equal(csrfNullOrigin.errorCode, "CSRF_REJECTED");

      const csrfCrossSiteFetch = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects`, {
          method: "DELETE",
          headers: {
            Cookie: `__session=${acmeAdminJwt}`,
            "Sec-Fetch-Site": "Cross-Site",
          },
        }),
        clerkEnv
      );
      assert.equal(csrfCrossSiteFetch.authenticated, false);
      assert.equal(csrfCrossSiteFetch.errorStatus, 403);
      assert.equal(csrfCrossSiteFetch.errorCode, "CSRF_REJECTED");

      const csrfSameOriginOk = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects`, {
          method: "POST",
          headers: {
            Cookie: `__session=${acmeAdminJwt}`,
            Origin: localOrigin,
            "Sec-Fetch-Site": "same-origin",
          },
        }),
        clerkEnv
      );
      assert.equal(csrfSameOriginOk.authenticated, true);
      assert.equal(csrfSameOriginOk.authSource, "cookie");

      // Safe GET request with cross-site Origin still passes
      const csrfSafeGetOk = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects`, {
          method: "GET",
          headers: {
            Cookie: `__session=${acmeAdminJwt}`,
            Origin: "https://evil.example",
            "Sec-Fetch-Site": "cross-site",
          },
        }),
        clerkEnv
      );
      assert.equal(csrfSafeGetOk.authenticated, true);

      // Cookie CSRF rejected 403 CSRF_REJECTED on POST /_auth/ws-ticket too!
      const csrfTicketReject = await handleRealtimeTicketRoute(
        new Request(`${localOrigin}/_auth/ws-ticket`, {
          method: "POST",
          headers: {
            Cookie: `__session=${acmeAdminJwt}`,
            Origin: "https://evil.example",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ room_id: "org_acme:design", ttl_sec: 60 }),
        }),
        clerkEnv,
        "/_auth/ws-ticket"
      );
      assert.equal(csrfTicketReject.status, 403);
      assert.equal((await csrfTicketReject.json()).code, "CSRF_REJECTED");

      // Invalid Authorization: Bearer MUST NOT fall back to a valid Cookie: __session
      const noFallback = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects`, {
          headers: {
            Authorization: "Bearer bad",
            Cookie: `__session=${betaAdminJwt}`,
          },
        }),
        clerkEnv
      );
      assert.equal(noFallback.authenticated, false);
      assert.equal(noFallback.authSource, "anonymous");

      // Query credential (?token= / ?jwt=) fails closed even with valid Bearer header
      const queryTokenRejected = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects?token=leaked`, {
          headers: { Authorization: `Bearer ${betaAdminJwt}` },
        }),
        clerkEnv
      );
      assert.equal(queryTokenRejected.authenticated, false);
      const queryJwtRejected = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects?jwt=leaked`, {
          headers: { Cookie: `__session=${betaAdminJwt}` },
        }),
        clerkEnv
      );
      assert.equal(queryJwtRejected.authenticated, false);

      // BLOODWORKER_API_KEYS sets authSource: "api_key"
      const apiKeyAuth = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects`, {
          headers: { Authorization: "Bearer tok_org_key_1" },
        }),
        clerkEnv
      );
      assert.equal(apiKeyAuth.authenticated, true);
      assert.equal(apiKeyAuth.authSource, "api_key");

      // verifyRealtimeTicket & verifySessionCookie preserve narrowed payload.sh without widening to [orgId]
      const narrowedPrincipal = {
        principal: "user_narrow",
        scope: "standard",
        maxBudget: 2000,
        authenticated: true,
        orgId: "org_acme",
        shards: ["org_acme:sub1"],
      };
      const narrowedTicket = await issueRealtimeTicket(
        new Request(`${localOrigin}/_auth/ws-ticket`),
        clerkEnv,
        narrowedPrincipal,
        { roomId: "org_acme:sub1", ttlSec: 60 }
      );
      const verifiedNarrowedTicket = await verifyRealtimeTicket(
        new Request(`${localOrigin}/v1/rooms/org_acme:sub1/ws`),
        clerkEnv,
        narrowedTicket.ticket,
        "/v1/rooms/org_acme:sub1/ws"
      );
      assert.ok(verifiedNarrowedTicket);
      assert.equal(verifiedNarrowedTicket.orgId, "org_acme");
      assert.deepEqual(verifiedNarrowedTicket.shards, ["org_acme:sub1"], "verifyRealtimeTicket must NOT widen narrowed sh back to [orgId]");

      const narrowedCookie = await issueSessionCookie(
        new Request(`${localOrigin}/_auth/ws-ticket`),
        clerkEnv,
        narrowedPrincipal,
        { ttlSec: 300 }
      );
      const verifiedNarrowedCookie = await verifySessionCookie(
        new Request(`${localOrigin}/v1/rooms/org_acme:sub1/stream`),
        clerkEnv,
        narrowedCookie.cookieValue
      );
      assert.ok(verifiedNarrowedCookie);
      assert.equal(verifiedNarrowedCookie.orgId, "org_acme");
      assert.deepEqual(verifiedNarrowedCookie.shards, ["org_acme:sub1"], "verifySessionCookie must NOT widen narrowed sh back to [orgId]");

      // Forged rtk1./dsess1. payloads with org:"*" or rm:"*" are rejected fail-closed
      const signHmacToken = async (prefix, payloadObj) => {
        const key = await crypto.subtle.importKey(
          "raw",
          new TextEncoder().encode(clerkEnv.WS_TICKET_SECRET),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["sign"]
        );
        const signingInput = `${prefix}.${base64UrlEncode(JSON.stringify(payloadObj))}`;
        const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(signingInput));
        return `${signingInput}.${base64UrlEncode(new Uint8Array(sig))}`;
      };
      const forgedWildcardOrgTicket = await signHmacToken("rtk1", {
        t: "rtk",
        p: "user_x",
        s: "admin",
        org: "*",
        rm: "org_acme:lobby",
        exp: Date.now() + 60_000,
      });
      assert.equal(
        await verifyRealtimeTicket(new Request(`${localOrigin}/v1/rooms/org_acme:lobby/ws`), clerkEnv, forgedWildcardOrgTicket, "/v1/rooms/org_acme:lobby/ws"),
        null,
        "verifyRealtimeTicket must reject org:'*'"
      );
      const forgedWildcardRoomTicket = await signHmacToken("rtk1", {
        t: "rtk",
        p: "user_x",
        s: "admin",
        org: "org_acme",
        rm: "*",
        exp: Date.now() + 60_000,
      });
      assert.equal(
        await verifyRealtimeTicket(new Request(`${localOrigin}/v1/rooms/org_acme/ws`), clerkEnv, forgedWildcardRoomTicket, "/v1/rooms/org_acme/ws"),
        null,
        "verifyRealtimeTicket must reject rm:'*'"
      );
      const forgedWildcardOrgCookie = await signHmacToken("dsess1", {
        t: "dsess",
        p: "user_x",
        s: "admin",
        org: "*",
        exp: Date.now() + 60_000,
      });
      assert.equal(
        await verifySessionCookie(new Request(`${localOrigin}/v1/rooms/org_acme/stream`), clerkEnv, forgedWildcardOrgCookie),
        null,
        "verifySessionCookie must reject org:'*'"
      );

      // Realtime ticket route with room_id isolation, org_id/room_id claims, WS_TICKET_SECRET & GET .../download?ticket=
      const crossOrgTicketResp = await handleRealtimeTicketRoute(
        new Request(`${localOrigin}/_auth/ws-ticket`, {
          method: "POST",
          headers: { Authorization: `Bearer ${betaAdminJwt}`, "Content-Type": "application/json" },
          body: JSON.stringify({ room_id: "org_acme:design", ttl_sec: 60 }),
        }),
        clerkEnv,
        "/_auth/ws-ticket"
      );
      assert.equal(crossOrgTicketResp.status, 403);
      assert.equal((await crossOrgTicketResp.json()).code, "ROOM_ACCESS_DENIED");

      const okTicketResp = await handleRealtimeTicketRoute(
        new Request(`${localOrigin}/_auth/ws-ticket`, {
          method: "POST",
          headers: { Cookie: `__session=${acmeAdminJwt}`, Origin: localOrigin, "Content-Type": "application/json" },
          body: JSON.stringify({ room_id: "org_acme:design", ttl_sec: 60 }),
        }),
        clerkEnv,
        "/_auth/ws-ticket"
      );
      assert.equal(okTicketResp.status, 200);
      const ticketJson = await okTicketResp.json();
      assert.equal(ticketJson.org_id, "org_acme");
      assert.equal(ticketJson.room_id, "org_acme:design");
      assert.ok(ticketJson.ticket.startsWith("rtk1."));

      const verifiedTicket = await verifyRealtimeTicket(
        new Request(`${localOrigin}/v1/rooms/org_acme:design/ws`),
        clerkEnv,
        ticketJson.ticket,
        "/v1/rooms/org_acme:design/ws"
      );
      assert.ok(verifiedTicket);
      assert.equal(verifiedTicket.orgId, "org_acme");
      assert.deepEqual(verifiedTicket.shards, ["org_acme"]);
      assert.equal(verifiedTicket.ticketRoomId, "org_acme:design");
      assert.equal(verifiedTicket.authSource, "ticket");

      // Unbound download ticket (no room_id) works on GET .../download?ticket= and fails on POST .../download?ticket=
      const dlTicketResp = await handleRealtimeTicketRoute(
        new Request(`${localOrigin}/_auth/ws-ticket`, {
          method: "POST",
          headers: { Cookie: `__session=${acmeAdminJwt}`, Origin: localOrigin, "Content-Type": "application/json" },
          body: JSON.stringify({ path_prefix: "/v1/orgs/org_acme/files/", ttl_sec: 60 }),
        }),
        clerkEnv,
        "/_auth/ws-ticket"
      );
      assert.equal(dlTicketResp.status, 200);
      const dlTicketJson = await dlTicketResp.json();
      assert.equal(dlTicketJson.room_id, null);

      const downloadAuth = await authenticateRequest(
        new Request(`${localOrigin}/v1/orgs/org_acme/files/logo/download?ticket=${encodeURIComponent(dlTicketJson.ticket)}`),
        clerkEnv
      );
      assert.equal(downloadAuth.authenticated, true);
      assert.equal(downloadAuth.authSource, "ticket");
      assert.equal(downloadAuth.orgId, "org_acme");

      const downloadPostAuth = await authenticateRequest(
        new Request(`${localOrigin}/v1/orgs/org_acme/files/logo/download?ticket=${encodeURIComponent(dlTicketJson.ticket)}`, {
          method: "POST",
        }),
        clerkEnv
      );
      assert.equal(downloadPostAuth.authenticated, false);

      // R2 SECURITY FIX: verifyRealtimeTicket enforces segment-bounded path_prefix matching
      const segTicket = await issueRealtimeTicket(
        new Request(`${localOrigin}/_auth/ws-ticket`),
        clerkEnv,
        acmeAdmin,
        { pathPrefix: "/v1/rooms/room_1", ttlSec: 60 }
      );
      const segMatchSub = await verifyRealtimeTicket(
        new Request(`${localOrigin}/v1/rooms/room_1/ws`),
        clerkEnv,
        segTicket.ticket,
        "/v1/rooms/room_1/ws"
      );
      assert.ok(segMatchSub, "path_prefix '/v1/rooms/room_1' must allow '/v1/rooms/room_1/ws'");
      const segMatchExact = await verifyRealtimeTicket(
        new Request(`${localOrigin}/v1/rooms/room_1`),
        clerkEnv,
        segTicket.ticket,
        "/v1/rooms/room_1"
      );
      assert.ok(segMatchExact, "path_prefix '/v1/rooms/room_1' must allow exact '/v1/rooms/room_1'");
      const segSiblingRejected = await verifyRealtimeTicket(
        new Request(`${localOrigin}/v1/rooms/room_10/ws`),
        clerkEnv,
        segTicket.ticket,
        "/v1/rooms/room_10/ws"
      );
      assert.equal(segSiblingRejected, null, "path_prefix '/v1/rooms/room_1' must REJECT '/v1/rooms/room_10/ws'");
      const segSiblingExactRejected = await verifyRealtimeTicket(
        new Request(`${localOrigin}/v1/rooms/room_10`),
        clerkEnv,
        segTicket.ticket,
        "/v1/rooms/room_10"
      );
      assert.equal(segSiblingExactRejected, null, "path_prefix '/v1/rooms/room_1' must REJECT '/v1/rooms/room_10'");
      const segSuffixRejected = await verifyRealtimeTicket(
        new Request(`${localOrigin}/v1/rooms/room_1_evil/ws`),
        clerkEnv,
        segTicket.ticket,
        "/v1/rooms/room_1_evil/ws"
      );
      assert.equal(segSuffixRejected, null, "path_prefix '/v1/rooms/room_1' must REJECT '/v1/rooms/room_1_evil/ws'");

      // Trailing-slash path_prefix still matches strictly under that prefix and rejects sibling/other org paths
      const trailingSlashDenied = await verifyRealtimeTicket(
        new Request(`${localOrigin}/v1/orgs/org_beta/files/logo/download`),
        clerkEnv,
        dlTicketJson.ticket,
        "/v1/orgs/org_beta/files/logo/download"
      );
      assert.equal(trailingSlashDenied, null, "trailing-slash path_prefix '/v1/orgs/org_acme/files/' must REJECT '/v1/orgs/org_beta/files/logo/download'");
      const trailingSlashSiblingDenied = await verifyRealtimeTicket(
        new Request(`${localOrigin}/v1/orgs/org_acme/files_evil/logo/download`),
        clerkEnv,
        dlTicketJson.ticket,
        "/v1/orgs/org_acme/files_evil/logo/download"
      );
      assert.equal(trailingSlashSiblingDenied, null, "trailing-slash path_prefix '/v1/orgs/org_acme/files/' must REJECT '/v1/orgs/org_acme/files_evil/logo/download'");

      // R2 SECURITY FIX #2: Room-bound rtk1. ticket (room_id:"org_acme:lobby") rejected (403 ROOM_ACCESS_DENIED) on non-room routes!
      const lobbyTicketResp = await handleRealtimeTicketRoute(
        new Request(`${localOrigin}/_auth/ws-ticket`, {
          method: "POST",
          headers: { Authorization: `Bearer ${acmeAdminJwt}`, "Content-Type": "application/json" },
          body: JSON.stringify({ room_id: "org_acme:lobby", ttl_sec: 60 }),
        }),
        clerkEnv,
        "/_auth/ws-ticket"
      );
      assert.equal(lobbyTicketResp.status, 200);
      const lobbyTicket = (await lobbyTicketResp.json()).ticket;

      // Full OAuth 2.1 flow with Clerk org_acme JWT bridges orgId across dac1. -> dat1. -> authenticateRequest
      const clerkOAuthSecret = "clerk_oauth_e2e_secret_0123456789abcdef0123456789";
      const clerkOAuthEnv = {
        ...clerkEnv,
        BLOODWORKER_MCP_OAUTH_ENABLED: "true",
        BLOODWORKER_OAUTH_SECRET: clerkOAuthSecret,
      };
      const clerkOAuthCfg = { enabled: true, scopes: ["read", "write", "admin"] };
      const clerkRedirectUri = "http://127.0.0.1:9998/oauth/cb";
      const clerkVerifier = "clerk_org_acme_pkce_verifier_0123456789_abcdef_xyz";
      const clerkChallenge = await computePkceS256(clerkVerifier);

      const clerkDcrResp = await handleMcpOAuthRoute(
        new Request(`${localOrigin}/oauth/register`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ client_name: "clerk-org-mcp-client", redirect_uris: [clerkRedirectUri] }),
        }),
        clerkOAuthEnv,
        "/oauth/register",
        clerkOAuthCfg
      );
      assert.equal(clerkDcrResp.status, 201);
      const clerkClient = await clerkDcrResp.json();

      const clerkAuthzResp = await handleMcpOAuthRoute(
        new Request(
          `${localOrigin}/oauth/authorize?response_type=code&client_id=${encodeURIComponent(clerkClient.client_id)}&redirect_uri=${encodeURIComponent(clerkRedirectUri)}&code_challenge=${encodeURIComponent(clerkChallenge)}&code_challenge_method=S256&scope=write`,
          { headers: { Authorization: `Bearer ${acmeAdminJwt}` } }
        ),
        clerkOAuthEnv,
        "/oauth/authorize",
        clerkOAuthCfg
      );
      assert.equal(clerkAuthzResp.status, 302);
      const clerkCode = new URL(clerkAuthzResp.headers.get("Location")).searchParams.get("code");
      assert.ok(clerkCode && clerkCode.startsWith("dac1."));

      const clerkTokResp = await handleMcpOAuthRoute(
        new Request(`${localOrigin}/oauth/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "authorization_code",
            code: clerkCode,
            code_verifier: clerkVerifier,
            client_id: clerkClient.client_id,
            redirect_uri: clerkRedirectUri,
          }),
        }),
        clerkOAuthEnv,
        "/oauth/token",
        clerkOAuthCfg
      );
      assert.equal(clerkTokResp.status, 200);
      const clerkTokJson = await clerkTokResp.json();
      assert.ok(clerkTokJson.access_token.startsWith("dat1."));

      const verifiedClerkDat = await verifyMcpOAuthBearer(clerkTokJson.access_token, clerkOAuthSecret);
      assert.ok(verifiedClerkDat);
      assert.equal(verifiedClerkDat.principal, "user_acme_admin");
      assert.equal(verifiedClerkDat.orgId, "org_acme");
      assert.deepEqual(verifiedClerkDat.shards, ["org_acme"]);

      const clerkDatAuth = await authenticateRequest(
        new Request(`${localOrigin}/v1/projects`, {
          headers: { Authorization: `Bearer ${clerkTokJson.access_token}` },
        }),
        clerkOAuthEnv
      );
      assert.equal(clerkDatAuth.authenticated, true);
      assert.equal(clerkDatAuth.principal, "user_acme_admin");
      assert.equal(clerkDatAuth.scope, "standard");
      assert.equal(clerkDatAuth.orgId, "org_acme");
      assert.deepEqual(clerkDatAuth.shards, ["org_acme"]);
      assert.equal(clerkDatAuth.authSource, "bearer");
      assert.equal(authorizeShardAccess(clerkDatAuth, "org_acme"), null);
      assert.equal(authorizeShardAccess(clerkDatAuth, "org_beta")?.status, 403);

      // Allowed on matching room paths (/v1/rooms/<id>/..., encoded colon, /v1/orgs/<org>/rooms/<id>/...)
      for (const okRoomPath of [
        `/v1/rooms/org_acme:lobby/stream?ticket=${encodeURIComponent(lobbyTicket)}`,
        `/v1/rooms/org_acme%3Alobby/stream?ticket=${encodeURIComponent(lobbyTicket)}`,
        `/v1/rooms/org_acme%3Alobby/ws?ticket=${encodeURIComponent(lobbyTicket)}`,
        `/v1/orgs/org_acme/rooms/org_acme:lobby/stream?ticket=${encodeURIComponent(lobbyTicket)}`,
        `/v1/orgs/org_acme/rooms/org_acme%3Alobby/attachments/1/download?ticket=${encodeURIComponent(lobbyTicket)}`,
      ]) {
        const okAuth = await authenticateRequest(new Request(`${localOrigin}${okRoomPath}`), clerkEnv);
        assert.equal(okAuth.authenticated, true, `Expected room-bound ticket allowed on ${okRoomPath}`);
        assert.equal(okAuth.ticketRoomId, "org_acme:lobby");
      }

      // Rejected (403 ROOM_ACCESS_DENIED) on cross-room encoded segments, %2f/%5c/%00, %2e%2e & double-encoding traversal!
      for (const badRoomPath of [
        `/v1/rooms/org_acme%3Aother/stream?ticket=${encodeURIComponent(lobbyTicket)}`,
        `/v1/orgs/org_acme/rooms/org_acme%3Aother/attachments/1/download?ticket=${encodeURIComponent(lobbyTicket)}`,
        `/v1/rooms/org_acme%3Alobby/%2e%2e/stream?ticket=${encodeURIComponent(lobbyTicket)}`,
        `/v1/rooms/org_acme%3Alobby/%252e%252e/stream?ticket=${encodeURIComponent(lobbyTicket)}`,
        `/v1/rooms/org_acme%253Alobby/stream?ticket=${encodeURIComponent(lobbyTicket)}`,
        `/v1/rooms/org_acme%3Alobby/a%2fb/stream?ticket=${encodeURIComponent(lobbyTicket)}`,
        `/v1/rooms/org_acme%3Alobby/a%5cb/stream?ticket=${encodeURIComponent(lobbyTicket)}`,
        `/v1/rooms/org_acme%3Alobby/a%00b/stream?ticket=${encodeURIComponent(lobbyTicket)}`,
        `/v1/rooms/org_acme%3Alobby/a%252fb/stream?ticket=${encodeURIComponent(lobbyTicket)}`,
      ]) {
        const badAuth = await authenticateRequest(new Request(`${localOrigin}${badRoomPath}`), clerkEnv);
        assert.equal(badAuth.authenticated, false, `Expected room-bound ticket rejected on ${badRoomPath}`);
        assert.equal(badAuth.errorStatus, 403, `Expected 403 on ${badRoomPath}`);
        assert.equal(badAuth.errorCode, "ROOM_ACCESS_DENIED", `Expected ROOM_ACCESS_DENIED on ${badRoomPath}`);
      }

      // Rejected (403 ROOM_ACCESS_DENIED) on /v1/orgs/org_acme/files/x/download and path traversal!
      const roomTicketDownloadAuth = await authenticateRequest(
        new Request(`${localOrigin}/v1/orgs/org_acme/files/x/download?ticket=${encodeURIComponent(lobbyTicket)}`),
        clerkEnv
      );
      assert.equal(roomTicketDownloadAuth.authenticated, false);
      assert.equal(roomTicketDownloadAuth.errorStatus, 403);
      assert.equal(roomTicketDownloadAuth.errorCode, "ROOM_ACCESS_DENIED");
      const roomTicketDownloadShardDenied = authorizeShardAccess(roomTicketDownloadAuth, "org_acme");
      assert.ok(roomTicketDownloadShardDenied);
      assert.equal(roomTicketDownloadShardDenied.status, 403);
      assert.equal(roomTicketDownloadShardDenied.code, "ROOM_ACCESS_DENIED");

      const roomTicketTraversal = await authenticateRequest(
        new Request(`${localOrigin}/v1/rooms/org_acme:lobby/%2e%2e/%2e%2e/state/org_acme/kv/k?ticket=${encodeURIComponent(lobbyTicket)}`, {
          headers: { Accept: "text/event-stream" },
        }),
        clerkEnv
      );
      assert.equal(roomTicketTraversal.authenticated, false);
      assert.equal(roomTicketTraversal.errorStatus, 403);
      assert.equal(roomTicketTraversal.errorCode, "ROOM_ACCESS_DENIED");

      // CRITICAL SECURITY FIX #2a: cf-pubsub handleRoomRoute enforces tenant + ticketRoomId isolation on ws, stream & messages
      const roomEnv = {
        ...clerkEnv,
        BW_ROOM: {
          idFromName: (name) => name,
          get: () => ({
            readSse: async () => "id: 0\nevent: synced\ndata: {}\n\n",
            publish: async ({ roomId, topic, sender }) => ({
              status: 202,
              idempotencyStatus: "none",
              body: { ok: true, room_id: roomId, topic, sender, seq: 1 },
            }),
            fetch: async () => new Response("ws-stub", { status: 200 }),
          }),
        },
      };
      const unauthRoom = await handleRoomRoute(
        new Request(`${localOrigin}/v1/rooms/org_acme:design/stream`),
        roomEnv,
        "/v1/rooms/org_acme:design/stream",
        ""
      );
      assert.equal(unauthRoom.status, 401);
      for (const [method, roomPath, body] of [
        ["GET", "/v1/rooms/org_acme/stream", undefined],
        ["GET", "/v1/rooms/org_acme:design/ws", undefined],
        ["POST", "/v1/rooms/org_acme:design/messages", JSON.stringify({ text: "cross-org" })],
      ]) {
        const crossRoom = await handleRoomRoute(
          new Request(`${localOrigin}${roomPath}`, {
            method,
            headers: { Authorization: `Bearer ${betaAdminJwt}`, "Content-Type": "application/json" },
            ...(body ? { body } : {}),
          }),
          roomEnv,
          roomPath,
          ""
        );
        assert.equal(crossRoom.status, 403, `Expected 403 for org_beta admin on ${method} ${roomPath}`);
        assert.equal((await crossRoom.json()).code, "ROOM_ACCESS_DENIED");
      }
      // Ticket bound to room_id="org_acme:design" succeeds on org_acme:design and fails 403 on org_acme:other
      const boundRoomOk = await handleRoomRoute(
        new Request(`${localOrigin}/v1/rooms/org_acme:design/stream?ticket=${encodeURIComponent(ticketJson.ticket)}`),
        roomEnv,
        "/v1/rooms/org_acme:design/stream",
        `ticket=${encodeURIComponent(ticketJson.ticket)}`
      );
      assert.equal(boundRoomOk.status, 200);
      const boundRoomMismatch = await handleRoomRoute(
        new Request(`${localOrigin}/v1/rooms/org_acme:other/stream?ticket=${encodeURIComponent(ticketJson.ticket)}`),
        roomEnv,
        "/v1/rooms/org_acme:other/stream",
        `ticket=${encodeURIComponent(ticketJson.ticket)}`
      );
      assert.equal(boundRoomMismatch.status, 403);
      assert.equal((await boundRoomMismatch.json()).code, "ROOM_ACCESS_DENIED");
      const sameOrgSubRoomPub = await handleRoomRoute(
        new Request(`${localOrigin}/v1/rooms/org_acme:design/messages`, {
          method: "POST",
          headers: { Authorization: `Bearer ${acmeMemberJwt}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text: "hello org_acme" }),
        }),
        roomEnv,
        "/v1/rooms/org_acme:design/messages",
        ""
      );
      assert.equal(sameOrgSubRoomPub.status, 202);

      // CRITICAL SECURITY FIX #2b: cf-state handleStateRoute enforces authorizeShardAccess returning 403 SHARD_ACCESS_DENIED
      const stateEnv = {
        ...clerkEnv,
        BW_STATE: {
          idFromName: (name) => name,
          get: () => ({
            kvGet: async (k) => ({ status: 200, body: { found: true, key: k, value: "ok" } }),
            kvSet: async (k) => ({ status: 200, body: { ok: true, key: k, version: 1 } }),
          }),
        },
      };
      // Room-bound ticket on /v1/state/org_acme/kv/k with Accept: text/event-stream -> 403 ROOM_ACCESS_DENIED!
      const roomTicketStateDenied = await handleStateRoute(
        new Request(`${localOrigin}/v1/state/org_acme/kv/k?ticket=${encodeURIComponent(lobbyTicket)}`, {
          headers: { Accept: "text/event-stream" },
        }),
        stateEnv,
        "/v1/state/org_acme/kv/k",
        `ticket=${encodeURIComponent(lobbyTicket)}`
      );
      assert.equal(roomTicketStateDenied.status, 403);
      assert.equal((await roomTicketStateDenied.json()).code, "ROOM_ACCESS_DENIED");

      // Cookie CSRF on PUT /v1/state/org_acme/kv/k with cross-site Origin -> 403 CSRF_REJECTED!
      const csrfStateDenied = await handleStateRoute(
        new Request(`${localOrigin}/v1/state/org_acme/kv/k`, {
          method: "PUT",
          headers: {
            Cookie: `__session=${acmeAdminJwt}`,
            Origin: "https://evil.example",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ value: "pwned" }),
        }),
        stateEnv,
        "/v1/state/org_acme/kv/k",
        ""
      );
      assert.equal(csrfStateDenied.status, 403);
      assert.equal((await csrfStateDenied.json()).code, "CSRF_REJECTED");

      // Org-less org:admin JWT on /v1/state/org_acme/kv/k -> 403 SHARD_ACCESS_DENIED!
      const orglessStateDenied = await handleStateRoute(
        new Request(`${localOrigin}/v1/state/org_acme/kv/k`, {
          headers: { Authorization: `Bearer ${orglessAdminJwt}` },
        }),
        stateEnv,
        "/v1/state/org_acme/kv/k",
        ""
      );
      assert.equal(orglessStateDenied.status, 403);
      assert.equal((await orglessStateDenied.json()).code, "SHARD_ACCESS_DENIED");

      // Wildcard org_id:"*" JWT on /v1/state/org_acme/kv/k -> 401 INVALID_ORG_CLAIM!
      const wildcardStateDenied = await handleStateRoute(
        new Request(`${localOrigin}/v1/state/org_acme/kv/k`, {
          headers: { Authorization: `Bearer ${wildcardOrgJwt}` },
        }),
        stateEnv,
        "/v1/state/org_acme/kv/k",
        ""
      );
      assert.equal(wildcardStateDenied.status, 401);
      assert.equal((await wildcardStateDenied.json()).code, "INVALID_ORG_CLAIM");

      const crossStateDenied = await handleStateRoute(
        new Request(`${localOrigin}/v1/state/org_acme/kv/secret`, {
          headers: { Authorization: `Bearer ${betaAdminJwt}` },
        }),
        stateEnv,
        "/v1/state/org_acme/kv/secret",
        ""
      );
      assert.equal(crossStateDenied.status, 403);
      assert.equal((await crossStateDenied.json()).code, "SHARD_ACCESS_DENIED");
      const sameOrgStateOk = await handleStateRoute(
        new Request(`${localOrigin}/v1/state/org_acme:cache/kv/k1`, {
          headers: { Cookie: `__session=${acmeAdminJwt}` },
        }),
        stateEnv,
        "/v1/state/org_acme:cache/kv/k1",
        ""
      );
      assert.equal(sameOrgStateOk.status, 200);
      const viewerStateWriteDenied = await handleStateRoute(
        new Request(`${localOrigin}/v1/state/org_acme/kv/k1`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${acmeViewerJwt}`, "Content-Type": "application/json" },
          body: JSON.stringify({ value: 1 }),
        }),
        stateEnv,
        "/v1/state/org_acme/kv/k1",
        ""
      );
      assert.equal(viewerStateWriteDenied.status, 403);
      assert.equal((await viewerStateWriteDenied.json()).code, "SCOPE_READ_ONLY");

      // CRITICAL SECURITY FIX #1 (Router Enforcement): mutations-router blocks org_beta admin across ALL shard actions even if WASM kernel allows admin
      const shardEnv = {
        ...clerkEnv,
        BW_SHARD: {
          idFromName: (name) => name,
          get: () => ({
            getState: async (sid) => ({ shard_id: sid, version: 1 }),
            getAccount: async (sid, acct) => ({ shard_id: sid, account_id: acct, balance_cents: 0 }),
            creditAccount: async () => ({ status: 200, ok: true }),
            getMutationLog: async () => [],
            getOutbox: async () => ({ items: [] }),
            drainOutbox: async () => ({ drained: 0 }),
            mutate: async () => ({ status: 200, body: '{"ok":true}', budgetRemaining: 100 }),
            undoMutation: async () => ({ status: 200, body: '{"ok":true}', budgetRemaining: 100 }),
          }),
        },
      };
      const permissiveLegacyKernel = () => ({
        shardRouteCheck: (inp) => {
          const m = /^\/v1\/(?:shards|tenants)\/([^/]+)\/(.+)$/.exec(inp.path);
          if (m) {
            const sub = m[2];
            const action =
              sub === "state" ? "state"
                : sub === "stream" ? "stream"
                : sub === "_mutations/log" ? "log"
                : sub === "_mutations/outbox" ? "outbox"
                : sub === "_mutations/outbox/drain" ? "outbox_drain"
                : sub === "transfers" ? "mutate"
                : sub.endsWith("/credit") ? "account_credit"
                : "account_get";
            return {
              matched: true, ok: true, status: 200, error_body_json: "", action, shard_id: m[1], target_id: "acc1",
              mode: "commit", stage_ttl_ms: 60000, route_tier: "mutating", route_id: action,
              op: action === "mutate" ? { kind: "transfer", account_id: "", from_account: "a", to_account: "b", entity_id: "", delta: 10, min_value: 0, member: "", title: "", status: "", memo: "", expected_version: null, prev_title: "", prev_status: "", prev_count: 0, prev_tags: [], existed: false } : null,
              after_seq: 0, limit: 100, is_transfer_shortcut: action === "mutate",
            };
          }
          if (inp.path.startsWith("/_mutations/")) {
            return {
              matched: true, ok: true, status: 200, error_body_json: "", action: "undo", shard_id: "org_acme", target_id: "mut_1",
              mode: "undo", stage_ttl_ms: 60000, route_tier: "requires_approval", route_id: "undo",
              op: null, after_seq: 0, limit: 100, is_transfer_shortcut: false,
            };
          }
          return { matched: false, ok: false, status: 404, error_body_json: "", action: "", shard_id: "", target_id: "", mode: "", stage_ttl_ms: 60000, route_tier: "", route_id: "", op: null, after_seq: 0, limit: 100, is_transfer_shortcut: false };
        },
      });
      const acmeMutId = encodeMutationId("org_acme", 1);
      for (const [method, shardPath, body] of [
        ["GET", "/v1/shards/org_acme/state", undefined],
        ["GET", "/v1/shards/org_acme/_mutations/log", undefined],
        ["GET", "/v1/shards/org_acme/_mutations/outbox", undefined],
        ["POST", "/v1/shards/org_acme/_mutations/outbox/drain", "{}"],
        ["POST", "/v1/shards/org_acme/transfers", JSON.stringify({ from_account: "a", to_account: "b", amount_cents: 10 })],
        ["POST", `/_mutations/${acmeMutId}/undo`, "{}"],
      ]) {
        const res = await handleShardMutationRoute(
          new Request(`${localOrigin}${shardPath}`, {
            method,
            headers: { Authorization: `Bearer ${betaAdminJwt}`, "Content-Type": "application/json" },
            ...(body ? { body } : {}),
          }),
          shardEnv,
          shardPath,
          "",
          permissiveLegacyKernel
        );
        assert.equal(res.status, 403, `Expected 403 for org_beta admin on ${method} ${shardPath}`);
        assert.equal((await res.json()).code, "SHARD_ACCESS_DENIED");
      }
      // Room-bound ticket on /v1/shards/org_acme/stream -> 403 ROOM_ACCESS_DENIED!
      const roomTicketShardDenied = await handleShardMutationRoute(
        new Request(`${localOrigin}/v1/shards/org_acme/stream?ticket=${encodeURIComponent(lobbyTicket)}`),
        shardEnv,
        "/v1/shards/org_acme/stream",
        `ticket=${encodeURIComponent(lobbyTicket)}`,
        permissiveLegacyKernel
      );
      assert.equal(roomTicketShardDenied.status, 403);
      assert.equal((await roomTicketShardDenied.json()).code, "ROOM_ACCESS_DENIED");

      // Cookie CSRF on POST /v1/shards/org_acme/transfers -> 403 CSRF_REJECTED!
      const csrfShardDenied = await handleShardMutationRoute(
        new Request(`${localOrigin}/v1/shards/org_acme/transfers`, {
          method: "POST",
          headers: {
            Cookie: `__session=${acmeAdminJwt}`,
            "Sec-Fetch-Site": "cross-site",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ from_account: "a", to_account: "b", amount_cents: 10 }),
        }),
        shardEnv,
        "/v1/shards/org_acme/transfers",
        "",
        permissiveLegacyKernel
      );
      assert.equal(csrfShardDenied.status, 403);
      assert.equal((await csrfShardDenied.json()).code, "CSRF_REJECTED");

      for (const [method, printedPath, body] of [
        ["GET", "/v1/tenants/org_acme/state", undefined],
        ["GET", "/v1/tenants/org_acme/accounts/acc1", undefined],
        ["POST", "/v1/tenants/org_acme/accounts/acc1/credit", JSON.stringify({ amount_cents: 100 })],
        ["GET", "/v1/tenants/org_acme/_mutations/log", undefined],
        ["GET", "/v1/tenants/org_acme/_mutations/outbox", undefined],
        ["POST", "/v1/tenants/org_acme/_mutations/outbox/drain", "{}"],
        ["POST", "/v1/tenants/org_acme/transfers", JSON.stringify({ from_account: "a", to_account: "b", amount_cents: 10 })],
        ["POST", `/_mutations/${acmeMutId}/undo`, "{}"],
      ]) {
        const res = await handlePrintedLedgerRoute(
          new Request(`${localOrigin}${printedPath}`, {
            method,
            headers: { Authorization: `Bearer ${betaAdminJwt}`, "Content-Type": "application/json" },
            ...(body ? { body } : {}),
          }),
          shardEnv,
          printedPath,
          "",
          {
            accountRouteRegex: "^/v1/tenants/([^/]+)/accounts/([^/]+)$",
            transferRouteRegex: "^/v1/tenants/([^/]+)/transfers$",
          }
        );
        assert.equal(res.status, 403, `Expected 403 for org_beta admin on printed ${method} ${printedPath}`);
        assert.equal((await res.json()).code, "SHARD_ACCESS_DENIED");
      }
      const acmeOwnState = await handleShardMutationRoute(
        new Request(`${localOrigin}/v1/shards/org_acme/state`, {
          headers: { Authorization: `Bearer ${acmeAdminJwt}` },
        }),
        shardEnv,
        "/v1/shards/org_acme/state",
        "",
        permissiveLegacyKernel
      );
      assert.equal(acmeOwnState.status, 200);

      // JWKS key rotation single-refresh: rotate to a new kid "rsa-k2" and verify single forced refresh succeeds
      const rsaPair2 = await crypto.subtle.generateKey(
        {
          name: "RSASSA-PKCS1-v1_5",
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: "SHA-256",
        },
        true,
        ["sign", "verify"]
      );
      const rsaPubJwk2 = { ...(await crypto.subtle.exportKey("jwk", rsaPair2.publicKey)), kid: "rsa-k2", use: "sig", alg: "RS256" };
      activeKeys = [rsaPubJwk, ecPubJwk, rsaPubJwk2];

      const rotatedJwt = await signJwt({
        header: { alg: "RS256", typ: "JWT", kid: "rsa-k2" },
        payload: {
          sub: "user_rotated",
          iss: "https://idp.acme.example",
          aud: "acme-api",
          org_id: "org_acme",
          org_role: "org:member",
          exp: nowSec + 300,
        },
        privateKey: rsaPair2.privateKey,
        signAlg: "RSASSA-PKCS1-v1_5",
      });
      const fetchesBeforeRotation = jwksFetchCount;
      const rotatedPrincipal = await authenticateJwtJwks(rotatedJwt, loopbackCfg);
      assert.ok(rotatedPrincipal, "JWKS key rotation single-refresh must succeed on new kid");
      assert.equal(rotatedPrincipal.principal, "user_rotated");
      assert.equal(rotatedPrincipal.orgId, "org_acme");
      assert.equal(rotatedPrincipal.scope, "standard");
      assert.equal(jwksFetchCount, fetchesBeforeRotation + 1, "Expected exactly 1 forced refresh on kid miss");

      // Immediate unknown kid right after rotation refresh must NOT trigger another fetch (cooldown)
      const unknownKidJwt = await signJwt({
        header: { alg: "RS256", typ: "JWT", kid: "rsa-k-nonexistent" },
        payload: {
          sub: "user_missing",
          iss: "https://idp.acme.example",
          aud: "acme-api",
          exp: nowSec + 300,
        },
        privateKey: rsaPair2.privateKey,
        signAlg: "RSASSA-PKCS1-v1_5",
      });
      assert.equal(await authenticateJwtJwks(unknownKidJwt, loopbackCfg), null);
      assert.equal(jwksFetchCount, fetchesBeforeRotation + 1, "Cooldown must prevent repeated miss refreshes");
    } finally {
      await new Promise((resolve) => jwksServer.close(resolve));
    }
  });

  // =========================================================================
  // 9. Edge Guards on request.cf (runtime/worker/http.ts)
  // =========================================================================
  await test("9. Edge guards (request.cf): geo allow/deny, ASN, bot score & mTLS enforcement", async () => {
    const mkReq = (cf) => {
      const req = new Request("https://api.acme.example/v1/protected");
      Object.defineProperty(req, "cf", { value: cf, configurable: true });
      return req;
    };

    const guard = {
      countries: ["US", "CA"],
      denyCountries: ["KP"],
      asns: [13335, 15169],
      minBotScore: 30,
      mtls: true,
    };

    // Fully compliant request passes
    const ok = evaluateEdgeGuard(
      mkReq({
        country: "US",
        asn: 13335,
        botManagement: { score: 85 },
        tlsClientAuth: { certVerified: "SUCCESS" },
      }),
      guard
    );
    assert.equal(ok.allowed, true);
    assert.equal(ok.status, 200);

    // Geo allowlist rejection
    const geoBlocked = evaluateEdgeGuard(
      mkReq({ country: "DE", asn: 13335, botManagement: { score: 85 }, tlsClientAuth: { certVerified: "SUCCESS" } }),
      guard
    );
    assert.equal(geoBlocked.allowed, false);
    assert.equal(geoBlocked.status, 403);
    assert.equal(geoBlocked.code, "GEO_BLOCKED");

    // Geo denylist rejection
    const geoDenied = evaluateEdgeGuard(mkReq({ country: "KP" }), { denyCountries: ["KP"] });
    assert.equal(geoDenied.allowed, false);
    assert.equal(geoDenied.code, "GEO_BLOCKED");

    // ASN rejection
    const asnBlocked = evaluateEdgeGuard(
      mkReq({ country: "US", asn: 64512, botManagement: { score: 85 }, tlsClientAuth: { certVerified: "SUCCESS" } }),
      guard
    );
    assert.equal(asnBlocked.allowed, false);
    assert.equal(asnBlocked.code, "ASN_BLOCKED");

    // Low bot score rejection
    const botBlocked = evaluateEdgeGuard(
      mkReq({ country: "US", asn: 13335, botManagement: { score: 12 }, tlsClientAuth: { certVerified: "SUCCESS" } }),
      guard
    );
    assert.equal(botBlocked.allowed, false);
    assert.equal(botBlocked.code, "BOT_SCORE_LOW");

    // Missing / unverified mTLS client cert rejection
    const mtlsBlocked = evaluateEdgeGuard(
      mkReq({ country: "US", asn: 13335, botManagement: { score: 85 }, tlsClientAuth: { certVerified: "NONE" } }),
      guard
    );
    assert.equal(mtlsBlocked.allowed, false);
    assert.equal(mtlsBlocked.code, "MTLS_CERT_REQUIRED");
  });

  // =========================================================================
  // 10. Installer & Skill byte-for-byte parity + non-blocking cf check
  // =========================================================================
  await test("10. install.sh & skills/bloodworker/SKILL.md byte-for-byte parity with cli/guides.mjs + install.sh syntax", async () => {
    const installSh = fs.readFileSync(path.join(rootDir, "install.sh"), "utf8");
    const skillMd = fs.readFileSync(path.join(rootDir, "skills/bloodworker/SKILL.md"), "utf8");
    assert.equal(installSh, renderInstallSh(), "install.sh must be byte-for-byte identical to renderInstallSh()");
    assert.equal(skillMd, renderSkillMd(), "skills/bloodworker/SKILL.md must be byte-for-byte identical to renderSkillMd()");
    assert.match(installSh, /command -v cf/);
    assert.match(installSh, /npm i -g cf/);
    execFileSync("sh", ["-n", path.join(rootDir, "install.sh")], { stdio: "pipe" });
  });

  // =========================================================================
  // 11. Golden live `cf v1.3.0` `result_info:` stdout parsing (`cli/cf-driver.mjs`)
  // =========================================================================
  await test("11. cf-driver: parses live cf v1.3.0 result_info: prefix + JSON array cleanly via parseJsonStdout & runCfJson", async () => {
    const goldenStdout =
      'result_info: {"page":1,"per_page":10,"count":10,"total_count":56}\n[\n  {"id":"abc","name":"my-db"}\n]\n';
    const parsedDirect = parseJsonStdout(goldenStdout);
    assert.deepEqual(parsedDirect, [{ id: "abc", name: "my-db" }]);

    const cfRes = runCfJson(["d1", "list"], {
      execFn: () => ({ stdout: goldenStdout, stderr: "", status: 0 }),
    });
    assert.equal(cfRes.ok, true);
    assert.deepEqual(cfRes.data, [{ id: "abc", name: "my-db" }]);

    // Also verify single-line compact array & object after result_info:
    const compactStdout = 'result_info: {"page":1,"per_page":10,"count":1,"total_count":1}\n[{"id":"xyz","name":"kv-1"}]';
    assert.deepEqual(parseJsonStdout(compactStdout), [{ id: "xyz", name: "kv-1" }]);
    const objStdout = 'result_info: {"page":1}\n{"id":"obj-1","ok":true}\n';
    assert.deepEqual(parseJsonStdout(objStdout), { id: "obj-1", ok: true });
  });
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log(`\nControl-Plane E2E Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
