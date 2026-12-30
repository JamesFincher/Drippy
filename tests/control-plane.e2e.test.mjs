import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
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

const { authenticateJwtJwks, verifyJwtWithJwk } = await import("../runtime/worker/auth.ts");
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

// @drippy.service name="${name}" version="1.0.0" description="Control-plane E2E fixture" cors="*"
// @drippy.domain "api.acme.example" zone="acme.example"
// @drippy.domain "tenants.acme.example" zone="acme.example" saas=true
// @drippy.auth jwks="https://auth.acme.example/.well-known/jwks.json" issuer="https://auth.acme.example" audience="${name}"
// @drippy.mcp oauth=true scopes="read,write"
// @drippy.waf rate="100/min" action="block"
// @drippy.guard countries="US,CA" deny_countries="KP" min_bot_score=30 mtls=true asns="13335"
// @drippy.access group="eng@acme.example" policy="allow"
// @drippy.ai_security pii=true prompt_injection=true
// @drippy.binding kind="sql" name="APP_DB"
// @drippy.binding kind="blob" name="UPLOADS"
// @drippy.binding kind="kv" name="CACHE_KV"
// @drippy.binding kind="queue" name="JOBS"
// @drippy.on_r2_upload bucket="UPLOADS" queue="UPLOAD_EVENTS" prefix="incoming/" suffix=".pdf"
// @drippy.on_email domain="acme.example" address="support@acme.example"
// @drippy.secret STRIPE_WEBHOOK_SECRET
// @drippy.secret OPENAI_API_KEY store="secrets_store" store_id="acme-store"
// @drippy.table name="orders" scope="global" fields="id:str,total_cents:i64"
// @drippy.table name="entries" scope="shard" shard="tenant_id" fields="id:str,tenant_id:str,amount_cents:i64"
// @drippy.shard key="tenant_id"
// @drippy.state key="tenant_id" adapter="do"
// @drippy.pubsub key="room_id" resumable=true

/// @drippy.route GET /health summary="Health check" tier="read_only" cost=1
/// @drippy.returns status=200 description="Healthy"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route POST /v1/tenants/{tenant_id}/charge summary="Approve charge" tier="requires_approval" cost=5 idempotent=true shard="tenant_id" verify_hmac="STRIPE_WEBHOOK_SECRET"
/// @drippy.needs cf.Tenant cf.Db cf.Email
/// @drippy.mutation kind="transfer" reversible=true max_stage_ttl_ms=60000
/// @drippy.waf rate="20/min" action="managed_challenge"
/// @drippy.access group="finance@acme.example" policy="allow"
/// @drippy.extract path:tenant_id
/// @drippy.validate amount_cents:int(1..1000000) memo:str(2..120)?
/// @drippy.example {"amount_cents":500,"memo":"Invoice 42"}
pub fn handle_charge(ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"charged\\":true,\\"body\\":\${ctx.body}}")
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "drippy-cp-e2e-"));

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
    const v1 = computeIncrementalDoMigrations([], ["DrippyServiceDO", "DrippyShardDO"]);
    assert.equal(v1.changed, true);
    assert.equal(v1.latestTag, "v1");
    assert.deepEqual(v1.addedClasses, ["DrippyServiceDO", "DrippyShardDO"]);
    assert.deepEqual(v1.migrations, [
      { tag: "v1", new_sqlite_classes: ["DrippyServiceDO", "DrippyShardDO"] },
    ]);

    // Idempotent no-op when classes unchanged
    const v1Same = computeIncrementalDoMigrations(v1.migrations, ["DrippyServiceDO", "DrippyShardDO"]);
    assert.equal(v1Same.changed, false);
    assert.equal(v1Same.latestTag, "v1");
    assert.equal(v1Same.migrations.length, 1);

    // v1 -> v2 appends ONLY new classes and NEVER mutates v1!
    const v1Snapshot = JSON.stringify(v1.migrations[0]);
    const v2 = computeIncrementalDoMigrations(v1.migrations, [
      "DrippyServiceDO",
      "DrippyShardDO",
      "DrippyStateDO",
      "DrippyRoomDO",
    ]);
    assert.equal(v2.changed, true);
    assert.equal(v2.latestTag, "v2");
    assert.deepEqual(v2.addedClasses, ["DrippyStateDO", "DrippyRoomDO"]);
    assert.equal(v2.migrations.length, 2);
    assert.equal(JSON.stringify(v2.migrations[0]), v1Snapshot, "v1 migration MUST NOT be mutated");
    assert.deepEqual(v2.migrations[1], {
      tag: "v2",
      new_sqlite_classes: ["DrippyStateDO", "DrippyRoomDO"],
    });

    // generateCloudflareConfigTs
    const svcDir = path.join(tmpRoot, "cf-cfg-svc");
    fs.mkdirSync(svcDir, { recursive: true });
    const spec = parseBloodSpec(makeRichServiceSource("acme-edge"), path.join(svcDir, "service.blood"), svcDir);
    const outDir = path.join(svcDir, ".drippy", "acme-edge");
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
    assert.match(ts, /DRIPPY_DEV_MODE:\s*bindings\.text\("false"\)/);
    assert.match(ts, /DrippyServiceDO:\s*exports\.durableObject\(\{\s*storage:\s*"sqlite"\s*\}\)/);
    assert.match(ts, /DrippyShardDO:/);
    assert.match(ts, /DrippyStateDO:/);
    assert.match(ts, /DrippyRoomDO:/);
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
    const doOnlyTs = generateCloudflareConfigTs(doOnlySpec, path.join(doOnlyDir, ".drippy", "do-only-svc"), {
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
    assert.ok(names.includes("DRIPPY_API_KEYS"));
    assert.ok(names.includes("DRIPPY_APPROVAL_SECRET"));
    const openaiMeta = required.find((r) => r.name === "OPENAI_API_KEY");
    assert.equal(openaiMeta.store, "secrets_store");
    assert.equal(openaiMeta.storeId, "acme-store");

    // Check missing before .dev.vars
    const before = checkSecretReadiness(spec, {
      serviceDir: svcDir,
      checkProcessEnv: false,
    });
    assert.equal(before.ok, false);
    assert.ok(before.missing.includes("DRIPPY_API_KEYS"));
    assert.ok(before.missing.includes("DRIPPY_APPROVAL_SECRET"));

    // Populate .dev.vars (intentionally omitting DRIPPY_APPROVAL_SECRET to test auto-generation)
    const secretVal = "whsec_live_super_secret_value_12345";
    fs.writeFileSync(
      path.join(svcDir, ".dev.vars"),
      [
        `DRIPPY_API_KEYS='[{"token":"tok_prod_abc","principal":"ops","scope":"admin","maxBudget":5000}]'`,
        `STRIPE_WEBHOOK_SECRET="${secretVal}"`,
        `OPENAI_API_KEY="sk-live-secret-999"`,
      ].join("\n")
    );

    const partial = checkSecretReadiness(spec, {
      serviceDir: svcDir,
      checkProcessEnv: false,
    });
    assert.equal(partial.ok, false);
    assert.deepEqual(partial.missing, ["DRIPPY_APPROVAL_SECRET"]);
    assert.deepEqual(partial.warnings, [], "Valid JSON array DRIPPY_API_KEYS should produce no warnings");

    // Valid object-map DRIPPY_API_KEYS via envVars produces no warnings
    const mapValid = checkSecretReadiness(spec, {
      serviceDir: svcDir,
      checkDevVars: false,
      envVars: {
        DRIPPY_API_KEYS: '{"tok_map_1":{"principal":"ops","scope":"admin","maxBudget":1000,"shards":["*"]}}',
      },
    });
    assert.deepEqual(mapValid.warnings, [], "Valid JSON object-map DRIPPY_API_KEYS should produce no warnings");

    // Malformed DRIPPY_API_KEYS attaches a warning
    const malformed = checkSecretReadiness(spec, {
      serviceDir: svcDir,
      checkDevVars: false,
      envVars: {
        DRIPPY_API_KEYS: "not-valid-json{{{",
      },
    });
    assert.ok(Array.isArray(malformed.warnings) && malformed.warnings.length >= 1, "Malformed DRIPPY_API_KEYS must attach warnings");
    assert.match(malformed.warnings[0], /DRIPPY_API_KEYS/);

    const primitiveInvalid = checkSecretReadiness(spec, {
      serviceDir: svcDir,
      checkDevVars: false,
      envVars: {
        DRIPPY_API_KEYS: '"just-a-string"',
      },
    });
    assert.ok(Array.isArray(primitiveInvalid.warnings) && primitiveInvalid.warnings.length >= 1, "Non-array/object DRIPPY_API_KEYS must attach warnings");

    // pushSecrets dry-run with generateApprovalSecret: true
    const pushed = pushSecrets(spec, svcDir, {
      env: "staging",
      dryRun: true,
      generateApprovalSecret: true,
    });
    assert.equal(pushed.dryRun, true);
    assert.deepEqual(pushed.generated, ["DRIPPY_APPROVAL_SECRET"]);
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
    const drippyRoot = path.join(svcDir, ".drippy");
    const outDir = path.join(drippyRoot, "prov-svc");
    fs.mkdirSync(path.join(outDir, "contracts"), { recursive: true });
    const spec = parseBloodSpec(makeRichServiceSource("prov-svc"), path.join(svcDir, "service.blood"), svcDir);
    const expectedOpenApi = JSON.stringify({
      openapi: "3.1.0",
      info: { title: "prov-svc", version: "1.0.0" },
      paths: { "/health": { get: { responses: { "200": { description: "Healthy" } } } } },
    });
    fs.writeFileSync(path.join(outDir, "contracts", "openapi.json"), expectedOpenApi);
    const build = { spec, drippyRoot, outDir };

    // 3a. planInfraDiff on empty state
    const initialPlan = planInfraDiff(spec, loadDeployState(drippyRoot, "staging"), { env: "staging" });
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
    assert.equal(fs.existsSync(path.join(drippyRoot, "deploy-state.staging.json")), false);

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
    assert.ok(fs.existsSync(path.join(drippyRoot, "deploy-state.staging.json")));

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
      () => destroyEnvResources(spec, drippyRoot, { env: "prod", dryRun: true }),
      /PROD_DESTROY_REFUSED/
    );
    assert.throws(
      () => destroyEnvResources(spec, drippyRoot, { env: "production", dryRun: true }),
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
    assert.ok(fs.existsSync(path.join(drippyRoot, "deploy-state.preview.json")));
    const destroyed = destroyEnvResources(spec, drippyRoot, {
      env: "preview",
      dryRun: false,
      execFn: () => ({ stdout: JSON.stringify({ ok: true }) }),
    });
    assert.equal(destroyed.ok, true);
    assert.equal(destroyed.stateRemoved, true);
    assert.equal(fs.existsSync(path.join(drippyRoot, "deploy-state.preview.json")), false);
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

    // Valid Blood 0.0.25 syntax invariants
    assert.match(bloodTest, /^namespace acme_edge/);
    assert.match(bloodTest, /test "replay_trc-9001_err"/);
    assert.match(bloodTest, /drippy_exec_inner\(frame\.view_of\(\), mut out\)/);
    assert.match(bloodTest, /assert status == 422u16/);
    assert.match(bloodTest, /\$\$50/, "Literal '$' must be escaped as '$$' in Blood 0.0.25 strings");
    assert.equal(bloodTest.includes("let mut "), false, "Must not emit Rust 'let mut' in Blood 0.0.25");
  });

  // =========================================================================
  // 6. cli/mcp-server.mjs
  // =========================================================================
  await test("6. mcp-server: initialize, notifications, tools/list (all 8 tools incl. drippy.build & verify.ui), prompts/list & get, resources/read (sdk/fullstack), error hints, print, build, diff, secrets, dlq_triage, replay, deploy dry_run & stdio transport", async () => {
    // 6a. initialize & notification
    const initRes = await handleControlPlaneRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
    assert.equal(initRes.jsonrpc, "2.0");
    assert.equal(initRes.id, 1);
    assert.equal(initRes.result.serverInfo.name, "drippy-control-plane");
    assert.deepEqual(initRes.result.capabilities.prompts, { listChanged: false });

    const notifRes = await handleControlPlaneRpc({ jsonrpc: "2.0", method: "notifications/initialized" });
    assert.equal(notifRes, null, "Notifications MUST return null (no response emitted)");

    // 6b. tools/list — exact 8 control-plane tools including drippy.build and drippy.verify.ui
    const listRes = await handleControlPlaneRpc({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const toolNames = listRes.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "drippy.print",
      "drippy.build",
      "drippy.verify",
      "drippy.diff",
      "drippy.deploy",
      "drippy.secrets",
      "drippy.dlq_triage",
      "drippy.replay",
    ]);
    assert.equal(CONTROL_PLANE_TOOLS.length, 8);
    const verifyTool = listRes.result.tools.find((t) => t.name === "drippy.verify");
    assert.equal(verifyTool.inputSchema.properties.ui.type, "boolean");
    assert.equal(verifyTool.inputSchema.properties.fabric.type, "boolean");
    const buildTool = listRes.result.tools.find((t) => t.name === "drippy.build");
    assert.equal(buildTool.inputSchema.properties.fast.type, "boolean");
    assert.equal(buildTool.inputSchema.properties.fabric.type, "boolean");
    const deployTool = listRes.result.tools.find((t) => t.name === "drippy.deploy");
    assert.equal(deployTool.inputSchema.properties.fabric.type, "boolean");

    // 6c. resources/list & resources/read (drippy://llms-full, drippy://guide/sdk, drippy://guide/fullstack)
    const resList = await handleControlPlaneRpc({ jsonrpc: "2.0", id: 3, method: "resources/list" });
    assert.ok(resList.result.resources.some((r) => r.uri === "drippy://llms-full"));
    assert.ok(resList.result.resources.some((r) => r.uri === "drippy://guide/sdk"));
    assert.ok(resList.result.resources.some((r) => r.uri === "drippy://guide/fullstack"));
    const resRead = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "resources/read",
      params: { uri: "drippy://llms-full" },
    });
    const manualText = resRead.result.contents[0].text;
    assert.equal(manualText, renderLlmsFullTxt());
    assert.match(manualText, /@drippy\.domain/);
    assert.match(manualText, /drippy mcp/);
    assert.match(manualText, /drippy print fabric/);

    const sdkRes = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 41,
      method: "resources/read",
      params: { uri: "drippy://guide/sdk" },
    });
    assert.match(sdkRes.result.contents[0].text, /ctx\.step == 0u8/);
    assert.match(sdkRes.result.contents[0].text, /drippy_row_str/);

    const fullstackRes = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 42,
      method: "resources/read",
      params: { uri: "drippy://guide/fullstack" },
    });
    assert.match(fullstackRes.result.contents[0].text, /\/_auth\/ws-ticket/);
    assert.match(fullstackRes.result.contents[0].text, /assets="\.\/dist"/);

    // 6c2. prompts/list & prompts/get (all 3 onboarding prompts + validation errors)
    const promptsList = await handleControlPlaneRpc({ jsonrpc: "2.0", id: 43, method: "prompts/list" });
    assert.deepEqual(
      promptsList.result.prompts.map((p) => p.name),
      ["drippy.onboard", "drippy.new-fullstack-service", "drippy.debug-verify-failure"]
    );
    assert.equal(CONTROL_PLANE_PROMPTS.length, 3);

    const onboardPrompt = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 44,
      method: "prompts/get",
      params: { name: "drippy.onboard" },
    });
    assert.match(onboardPrompt.result.messages[0].content.text, /drippy:\/\/guide\/overview/);
    assert.match(onboardPrompt.result.messages[0].content.text, /drippy:\/\/guide\/sdk/);
    assert.match(onboardPrompt.result.messages[0].content.text, /drippy:\/\/guide\/traps/);

    const newFsPrompt = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 45,
      method: "prompts/get",
      params: { name: "drippy.new-fullstack-service", arguments: { name: "team-board", blueprint: "api" } },
    });
    assert.match(newFsPrompt.result.messages[0].content.text, /team-board/);
    assert.match(newFsPrompt.result.messages[0].content.text, /\.dev\.vars/);

    const debugPrompt = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 46,
      method: "prompts/get",
      params: {
        name: "drippy.debug-verify-failure",
        arguments: { error_output: "error: let mut x = 0; ctx.step == 0u32" },
      },
    });
    assert.match(debugPrompt.result.messages[0].content.text, /drippy:\/\/guide\/traps/);
    assert.match(debugPrompt.result.messages[0].content.text, /drippy:\/\/guide\/sdk/);

    const badPromptMissingArg = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 47,
      method: "prompts/get",
      params: { name: "drippy.new-fullstack-service", arguments: {} },
    });
    assert.equal(badPromptMissingArg.error.code, -32602);

    const unknownPrompt = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 48,
      method: "prompts/get",
      params: { name: "drippy.nonexistent" },
    });
    assert.equal(unknownPrompt.error.code, -32602);

    // 6d. drippy.print (single service AND fabric workspace)
    const apiDir = path.join(tmpRoot, "mcp-printed-api");
    const printApi = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "drippy.print", arguments: { blueprint: "api", dir: apiDir, name: "mcp-api" } },
    });
    assert.equal(printApi.result.isError, false);
    assert.equal(printApi.result.structuredContent.serviceName, "mcp-api");
    assert.ok(fs.existsSync(path.join(apiDir, "service.blood")));

    const fabDir = path.join(tmpRoot, "mcp-printed-fabric");
    const printFab = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "drippy.print", arguments: { blueprint: "fabric", dir: fabDir, name: "acme-mesh" } },
    });
    assert.equal(printFab.result.isError, false);
    assert.ok(fs.existsSync(path.join(fabDir, "fabric.blood")));

    // 6d2. drippy.build (fast single-service + fabric dispatch + structured error hint/guide_uri)
    let capturedBuildArgs = null;
    const fastBuildRes = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 61,
        method: "tools/call",
        params: { name: "drippy.build", arguments: { target: apiDir, fast: true } },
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
                outDir: path.join(apiDir, ".drippy/mcp-api"),
                wasmOutPath: path.join(apiDir, ".drippy/mcp-api/drippy.wasm"),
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
        params: { name: "drippy.build", arguments: { target: fabDir, fast: true, fabric: true } },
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

    // Verify drippy.verify forwards ui: true (and implies e2e: true)
    let capturedVerifyOpts = null;
    const verifyUiRes = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 63,
        method: "tools/call",
        params: { name: "drippy.verify", arguments: { target: apiDir, ui: true, strict: true } },
      },
      {
        deps: {
          index: {
            verifyService: (_target, opts) => {
              capturedVerifyOpts = opts;
              return { report: { ok: true }, reportPath: path.join(apiDir, ".drippy/verify-report.json") };
            },
          },
        },
      }
    );
    assert.equal(verifyUiRes.result.isError, false);
    assert.equal(capturedVerifyOpts.ui, true);
    assert.equal(capturedVerifyOpts.e2e, true);
    assert.equal(capturedVerifyOpts.strict, true);

    // Verify drippy.verify auto-detects a fabric.blood workspace (dir & file path) without explicit fabric=true
    let capturedFabricVerify = null;
    let unexpectedSingleVerify = false;
    const verifyFabricAutoRes = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 631,
        method: "tools/call",
        params: { name: "drippy.verify", arguments: { target: fabDir, strict: true, ui: true } },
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
                reportPath: path.join(fabDir, ".drippy/fabric-verify-report.json"),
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
        params: { name: "drippy.verify", arguments: { target: fabricBloodFile, e2e: false } },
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
      params: { name: "drippy.print", arguments: { blueprint: "nonexistent-bp", dir: apiDir } },
    });
    assert.equal(errCallRes.result.isError, true);
    assert.equal(errCallRes.result.structuredContent.ok, false);
    assert.ok(typeof errCallRes.result.structuredContent.hint === "string" && errCallRes.result.structuredContent.hint.length > 0);
    assert.equal(errCallRes.result.structuredContent.guide_uri, "drippy://guide/blueprints");

    // 6e. drippy.diff (BloodSpec contract diff AND infra=true diff)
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
      params: { name: "drippy.diff", arguments: { old_file: oldFile, new_file: newFile } },
    });
    assert.equal(diffContract.result.isError, false);
    assert.equal(diffContract.result.structuredContent.ok, true);
    assert.ok(diffContract.result.structuredContent.safe.some((s) => s.kind === "enum_widened"));

    const diffInfra = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 8,
      method: "tools/call",
      params: { name: "drippy.diff", arguments: { new_file: apiDir, infra: true, env: "staging" } },
    });
    assert.equal(diffInfra.result.isError, false);
    assert.equal(diffInfra.result.structuredContent.env, "staging");
    assert.equal(diffInfra.result.structuredContent.workerName, "staging-mcp-api");

    // 6f. drippy.secrets (check + push dry_run)
    const secCheck = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "drippy.secrets", arguments: { target: apiDir, action: "check", env: "staging" } },
    });
    assert.equal(secCheck.result.isError, false);
    assert.ok(secCheck.result.structuredContent.required.includes("DRIPPY_API_KEYS"));

    const secPush = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: "drippy.secrets",
        arguments: { target: apiDir, action: "push", env: "staging", dry_run: true, generate_approval_secret: true },
      },
    });
    assert.equal(secPush.result.isError, false);
    assert.equal(secPush.result.structuredContent.dryRun, true);

    // 6g. drippy.dlq_triage (offline rows with mixed error categories + secret redaction)
    const dlqRes = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: {
        name: "drippy.dlq_triage",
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

    // 6h. drippy.replay
    const replayRes = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: {
        name: "drippy.replay",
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

    // 6i. drippy.deploy defaults dry_run=true when omitted!
    let capturedDeployOpts = null;
    const deploySafeRes = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 13,
        method: "tools/call",
        params: { name: "drippy.deploy", arguments: { target: apiDir, env: "prod" } },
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
    assert.equal(capturedDeployOpts.dryRun, true, "drippy.deploy MUST default dry_run=true for AI safety!");
    assert.equal(deploySafeRes.result.structuredContent.dry_run, true);

    // 6i2. drippy.deploy auto-detects fabric.blood workspace and preserves dry_run=true safety default
    let capturedFabricDeploy = null;
    let unexpectedSingleDeploy = false;
    const deployFabricSafeRes = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 131,
        method: "tools/call",
        params: { name: "drippy.deploy", arguments: { target: fabDir, env: "staging" } },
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
    assert.equal(capturedFabricDeploy.opts.dryRun, true, "fabric drippy.deploy MUST default dry_run=true!");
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
    assert.equal(lines[1].result.tools.length, 8);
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
      DRIPPY_DEV_MODE: "true",
      DRIPPY_OAUTH_SECRET: oauthSecret,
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
        { headers: { Authorization: "Bearer drippy_dev_std_key" } }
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
        { headers: { Authorization: "Bearer drippy_dev_std_key" } }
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
    assert.equal(await verifyMcpOAuthBearer(`${tokJson.access_token}x`, oauthSecret), null);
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
  await test("10. install.sh & skills/drippy/SKILL.md byte-for-byte parity with cli/guides.mjs + install.sh syntax", async () => {
    const installSh = fs.readFileSync(path.join(rootDir, "install.sh"), "utf8");
    const skillMd = fs.readFileSync(path.join(rootDir, "skills/drippy/SKILL.md"), "utf8");
    assert.equal(installSh, renderInstallSh(), "install.sh must be byte-for-byte identical to renderInstallSh()");
    assert.equal(skillMd, renderSkillMd(), "skills/drippy/SKILL.md must be byte-for-byte identical to renderSkillMd()");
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
