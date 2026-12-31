/**
 * BloodWorker v3.0.1 Verified Fabric & Build-Time Validation Regression Suite
 *
 * Covers every Verified Fabric bug exposed by real-world SeatFlow testing plus
 * upfront build-time & CLI-time fail-closed error checks:
 *   1. Pre-RPC + post-RPC SQLite DO writes preserve chronological order (no clobber)
 *   2. Wildcard RPC edge `scopes="read_only,mutating"` grants mutating access + GET query param serialization
 *   3. `bloodworker design lock` & `bloodworker authority init` out-of-workspace Ed25519 keys
 *   4. `bloodworker print verified-fabric` end-to-end: design lock -> plan -> verify (--e2e --mutations) -> release check
 *   5. Contradictory release-manifest.json prevented when G0 fails
 *   6. `plan --fabric --json` exits non-zero on service parse errors
 *   7. `profile="verified"` child services with comma-separated `evidence="..."` obligations
 *   8. Parser `@bloodworker.returns` `outcome="ok|denied"` & `outcome:enum(ok|denied)` shorthand
 *   9. Build-time fail-closed checks: RPC action prefix/URL/undeclared binding/method mismatch/scope mismatch,
 *      invalid `@bloodworker.example`, invalid SQL at `build` time, and unknown CLI flags
 *  10. Per-subcommand `--help`/`-h` and `scenario run ALLOC-CONTROL-01`
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildService } from "../cli/index.mjs";
import { compileDesignIr } from "../cli/design/ir.mjs";
import { loadFabricAndSpecs, verifyFabricContracts } from "../cli/fabric.mjs";
import { parseBloodSpec } from "../cli/parser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const CLI_BIN = path.join(ROOT_DIR, "bin", "bloodworker.mjs");

const TMP_DIRS = [];
function makeTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_DIRS.push(d);
  return d;
}

after(() => {
  for (const d of TMP_DIRS) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function runCliSync(args, opts = {}) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd: opts.cwd || ROOT_DIR,
    env: {
      ...process.env,
      PATH: `${os.homedir()}/.local/bin:${os.homedir()}/.blood/bin:${process.env.PATH || ""}`,
      ...(opts.env || {}),
    },
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
  });
}

describe("BloodWorker v3.0.1 Verified Fabric & Build-Time Validation Regressions", () => {
  it("Parser accepts @bloodworker.returns outcome='ok|denied' and outcome:enum(ok|denied) shorthand", () => {
    const src = `namespace ret_test

// @bloodworker.service name="ret-test" version="1.0.0"

/// @bloodworker.route POST /v1/a summary="A" tier="mutating" cost=1
/// @bloodworker.returns status=200 description="Pipe outcomes" outcome="ok|denied"
pub fn handle_a(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{\\"outcome\\":\\"ok\\"}") }

/// @bloodworker.route POST /v1/b summary="B" tier="mutating" cost=1
/// @bloodworker.returns status=200 description="Enum shorthand" outcome:enum(committed|held|unknown)
pub fn handle_b(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{\\"outcome\\":\\"committed\\"}") }
`;
    const spec = parseBloodSpec(src, "service.blood", ROOT_DIR);
    const routeA = spec.routes.find((r) => r.id === "a");
    const routeB = spec.routes.find((r) => r.id === "b");
    assert.ok(routeA && routeB);
    assert.deepEqual(
      routeA.returns.map((r) => r.outcome).filter(Boolean).sort(),
      ["denied", "ok"]
    );
    assert.deepEqual(
      routeB.returns.map((r) => r.outcome).filter(Boolean).sort(),
      ["committed", "held", "unknown"]
    );
  });

  it("Build-time validation rejects bad RPC actions, bad @bloodworker.example, and invalid SQL upfront", () => {
    const tmp = makeTmp("bw301-build-checks-");

    // 1. Method prefix in bw_rpc_mutate
    const dirMethod = path.join(tmp, "rpc-method-prefix");
    fs.mkdirSync(dirMethod, { recursive: true });
    fs.writeFileSync(
      path.join(dirMethod, "service.blood"),
      `namespace rpc_bad
// @bloodworker.service name="rpc-bad" version="1.0.0"
/// @bloodworker.route POST /v1/go summary="Go" tier="mutating" cost=1
pub fn handle_go(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 { return bw_await(bw_rpc_mutate("PEER_SVC", "POST /v1/peer", "{}")) }
    bw_json(200u16, "{}")
}
`,
      "utf8"
    );
    assert.throws(() => buildService(dirMethod, { quiet: true }), /bare path '\/v1\/peer'/i);

    // 2. Public URL in bw_rpc_query
    const dirUrl = path.join(tmp, "rpc-public-url");
    fs.mkdirSync(dirUrl, { recursive: true });
    fs.writeFileSync(
      path.join(dirUrl, "service.blood"),
      `namespace rpc_url
// @bloodworker.service name="rpc-url" version="1.0.0"
/// @bloodworker.route GET /v1/go summary="Go" tier="read_only" cost=1
pub fn handle_go(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 { return bw_await(bw_rpc_query("PEER_SVC", "https://example.com/v1/peer", "{}")) }
    bw_json(200u16, "{}")
}
`,
      "utf8"
    );
    assert.throws(() => buildService(dirUrl, { quiet: true }), /relative route path/i);

    // 2b. Query string '?' in bw_rpc_query rejected upfront (matches runtime ACTION_RE)
    const dirQs = path.join(tmp, "rpc-query-string");
    fs.mkdirSync(dirQs, { recursive: true });
    fs.writeFileSync(
      path.join(dirQs, "service.blood"),
      `namespace rpc_qs
// @bloodworker.service name="rpc-qs" version="1.0.0"
// @bloodworker.use service="peer" binding="PEER_SVC"
/// @bloodworker.route GET /v1/go summary="Go" tier="read_only" cost=1
pub fn handle_go(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 { return bw_await(bw_rpc_query("PEER_SVC", "/v1/peer?a=1", "{}")) }
    bw_json(200u16, "{}")
}
`,
      "utf8"
    );
    assert.throws(() => buildService(dirQs, { quiet: true }), /query strings \('\?'\) are forbidden/i);

    // 3. Invalid @bloodworker.example violating @bloodworker.validate
    const dirEx = path.join(tmp, "bad-example");
    fs.mkdirSync(dirEx, { recursive: true });
    fs.writeFileSync(
      path.join(dirEx, "service.blood"),
      `namespace bad_ex
// @bloodworker.service name="bad-ex" version="1.0.0"
/// @bloodworker.route POST /v1/pay summary="Pay" tier="mutating" cost=1
/// @bloodworker.validate amount:int(1..100)
/// @bloodworker.example {"amount":9999}
pub fn handle_pay(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`,
      "utf8"
    );
    assert.throws(() => buildService(dirEx, { quiet: true }), /@bloodworker\.example validation failed/i);

    // 4. Invalid SQL column caught directly during `build` (not just `verify`)
    const dirSql = path.join(tmp, "bad-sql");
    fs.mkdirSync(dirSql, { recursive: true });
    fs.writeFileSync(
      path.join(dirSql, "service.blood"),
      `namespace bad_sql
// @bloodworker.service name="bad-sql" version="1.0.0"
// @bloodworker.table name="items" scope="do" fields="id:str,name:str"
/// @bloodworker.route GET /v1/items summary="Items" tier="read_only" cost=1
/// @bloodworker.needs cf.Db
pub fn handle_items(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 { return bw_await(bw_sql_query("LOCAL_SQL", "SELECT missing_col FROM items", "[]")) }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}
`,
      "utf8"
    );
    assert.throws(() => buildService(dirSql, { quiet: true }), /Build-time SQL verification failed|SQL_PREPARE_INVALID/i);
  });

  it("Fabric contract verification catches undeclared RPC bindings, missing target routes, method mismatch, and scope mismatch upfront", () => {
    const mkFabric = (name, edgeScopes, callerRpcLine) => {
      const dir = makeTmp(`bw301-fab-${name}-`);
      fs.mkdirSync(path.join(dir, "services", "callee"), { recursive: true });
      fs.mkdirSync(path.join(dir, "services", "caller"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "fabric.blood"),
        `namespace fab_${name}
// @bloodworker.fabric name="fab-${name}" version="1.0.0"
// @bloodworker.service_ref name="callee" path="./services/callee"
// @bloodworker.service_ref name="caller" path="./services/caller"
// @bloodworker.edge from="caller" to="callee" via="rpc" binding="CALLEE_SVC" scopes="${edgeScopes}"
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(dir, "services", "callee", "service.blood"),
        `namespace callee_svc
// @bloodworker.service name="callee" version="1.0.0"
/// @bloodworker.route POST /v1/write summary="Write" tier="mutating" cost=1
pub fn handle_write(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{\\"ok\\":true}") }
`,
        "utf8"
      );
      fs.writeFileSync(
        path.join(dir, "services", "caller", "service.blood"),
        `namespace caller_svc
// @bloodworker.service name="caller" version="1.0.0"
/// @bloodworker.route POST /v1/go summary="Go" tier="mutating" cost=1
pub fn handle_go(ctx: BwCtx) -> BwResp {
    if ctx.step == 0u8 { return bw_await(${callerRpcLine}) }
    bw_json(200u16, "{}")
}
`,
        "utf8"
      );
      const { fabric, serviceSpecsMap } = loadFabricAndSpecs(dir);
      return () => verifyFabricContracts(fabric, serviceSpecsMap);
    };

    assert.throws(
      mkFabric("undecl", "read_only,mutating", `bw_rpc_mutate("WRONG_SVC", "/v1/write", "{}")`),
      /FABRIC_RPC_BINDING_UNDECLARED/
    );
    assert.throws(
      mkFabric("noroute", "read_only,mutating", `bw_rpc_mutate("CALLEE_SVC", "/v1/missing", "{}")`),
      /FABRIC_CONTRACT_DRIFT/
    );
    assert.throws(
      mkFabric("method", "read_only,mutating", `bw_rpc_query("CALLEE_SVC", "/v1/write", "{}")`),
      /FABRIC_RPC_METHOD_MISMATCH/
    );
    assert.throws(
      mkFabric("scope", "read_only", `bw_rpc_mutate("CALLEE_SVC", "/v1/write", "{}")`),
      /FABRIC_SCOPE_TIER_MISMATCH/
    );
  });

  it("CLI rejects unknown flags, supports per-subcommand --help/-h, and runs authority init & design lock safely", () => {
    const badFlag = runCliSync(["verify", "--mutatoins"]);
    assert.equal(badFlag.status, 1);
    assert.match(badFlag.stderr + badFlag.stdout, /Unknown flag\(s\).*--mutatoins/i);

    const helpDesign = runCliSync(["design", "--help"]);
    assert.equal(helpDesign.status, 0);
    assert.match(helpDesign.stdout, /bloodworker design lock/i);

    const helpVerify = runCliSync(["verify", "-h"]);
    assert.equal(helpVerify.status, 0);
    assert.match(helpVerify.stdout, /bloodworker verify/i);

    // install.sh MUST pin Blood version (0.0.25) and never run unpinned `blood-lang.org/install.sh | sh`
    const installSh = fs.readFileSync(path.join(ROOT_DIR, "install.sh"), "utf8");
    assert.match(installSh, /BLOOD_VERSION="\$\{BLOOD_VERSION:-0\.0\.25\}"/);
    assert.match(installSh, /https:\/\/blood-lang\.org\/install\.sh \| sh -s -- --version "\$BLOOD_VERSION"/);
    assert.doesNotMatch(installSh, /https:\/\/blood-lang\.org\/install\.sh \| sh\s*$/m);

    const tmp = makeTmp("bw301-auth-cli-");
    const authDir = path.join(tmp, "authority");
    const trustDir = path.join(tmp, "trust");
    const authRes = runCliSync(["authority", "init", "--dir", authDir, "--json"], {
      env: { BLOODWORKER_TRUST_DIR: trustDir },
    });
    assert.equal(authRes.status, 0, authRes.stderr);
    const authJson = JSON.parse(authRes.stdout);
    assert.equal(authJson.ok, true);
    assert.ok(fs.existsSync(authJson.designPublicKeyPath));
    assert.ok(fs.existsSync(authJson.verifierPublicKeyPath));
    assert.ok(authJson.verifierPublicKeyPath.endsWith("verifier.ed25519.pub.pem"));

    // design lock must refuse an authority dir inside the candidate workspace (including via symlink!)
    const wsDir = path.join(tmp, "ws");
    assert.equal(runCliSync(["print", "verified-fabric", wsDir]).status, 0);
    const inWsLock = runCliSync(["design", "lock", wsDir, "--authority-dir", path.join(wsDir, ".keys")]);
    assert.equal(inWsLock.status, 1);
    assert.match(inWsLock.stderr + inWsLock.stdout, /MUST live outside/i);

    const insideTarget = path.join(wsDir, ".symlinked-keys");
    fs.mkdirSync(insideTarget, { recursive: true });
    const extLink = path.join(tmp, "ext-link-to-inside");
    fs.symlinkSync(insideTarget, extLink);
    const symLock = runCliSync(["design", "lock", wsDir, "--authority-dir", extLink]);
    assert.equal(symLock.status, 1);
    assert.match(symLock.stderr + symLock.stdout, /MUST live outside/i);

    // Unknown/typoed scenarioId must fail closed (never match release-manifest.json catch-all)
    const badScen = runCliSync(["scenario", "run", "NONEXISTENT-99", "--target", wsDir, "--json"]);
    assert.equal(badScen.status, 1);
    assert.match(badScen.stdout + badScen.stderr, /SCENARIO_NOT_FOUND|BW_SCENARIO_NOT_FOUND/i);
  });

  it("plan --fabric --json exits non-zero on service parse errors and supports comma-separated evidence on verified child services", () => {
    const tmp = makeTmp("bw301-plan-err-");
    const appDir = path.join(tmp, "app");
    assert.equal(runCliSync(["print", "verified-fabric", appDir]).status, 0);

    // Comma-separated evidence="bounded_model,workerd,persisted_state,mutation" compiles cleanly in Design IR
    const ir = compileDesignIr(appDir, { strict: true });
    assert.ok(ir.obligations.some((o) => o.id === "ORD-01" && o.requiredEvidence.includes("mutation")));

    // Break child service syntax -> plan --fabric --json must exit non-zero with verdict != pass
    const svcFile = path.join(appDir, "services", "resource", "service.blood");
    fs.writeFileSync(svcFile, "// broken service without service directive\n/// @bloodworker.route BAD\n", "utf8");
    const planBad = runCliSync(["plan", appDir, "--fabric", "--json"]);
    assert.notEqual(planBad.status, 0, `Expected non-zero exit on broken service, got ${planBad.status}: ${planBad.stdout}`);
    const parsed = JSON.parse(planBad.stdout);
    assert.equal(parsed.ok, false);
    assert.notEqual(parsed.verdict, "pass");
  });

  it("scenario run ALLOC-CONTROL-01 --target <fabric> --json runs cleanly without requiring a custom scenarios.mjs", () => {
    const tmp = makeTmp("bw301-scen-");
    const appDir = path.join(tmp, "app");
    assert.equal(runCliSync(["print", "verified-fabric", appDir]).status, 0);
    const res = runCliSync(["scenario", "run", "ALLOC-CONTROL-01", "--target", appDir, "--json"]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.verdict, "pass");
  });

  it("Full E2E: print verified-fabric -> design lock -> verify (--e2e --mutations) -> release check (--target local) + fail-closed manifest on missing lock", () => {
    const tmp = makeTmp("bw301-vf-e2e-");
    const appDir = path.join(tmp, "app");
    const authDir = path.join(tmp, "authority");
    const trustDir = path.join(tmp, "trust");

    assert.equal(runCliSync(["print", "verified-fabric", appDir]).status, 0);

    // First verify WITHOUT design.lock -> must fail G0 AND release-manifest.json must NOT say verdict:"pass"
    const noLockRes = runCliSync(
      ["verify", appDir, "--fabric", "--profile", "verified", "--strict", "--e2e", "--mutations", "--json"],
      { env: { BLOODWORKER_TRUST_DIR: trustDir } }
    );
    assert.notEqual(noLockRes.status, 0);
    const noLockJson = JSON.parse(noLockRes.stdout);
    assert.equal(noLockJson.ok, false);
    assert.equal(noLockJson.gates?.G0?.status, "FAIL");
    if (noLockJson.releaseManifestPath && fs.existsSync(noLockJson.releaseManifestPath)) {
      const rm = JSON.parse(fs.readFileSync(noLockJson.releaseManifestPath, "utf8"));
      assert.notEqual(rm.decision?.verdict, "pass", "release-manifest.json must never report verdict:'pass' when G0 failed");
    }

    // Now sign .bloodworker/design.lock and re-verify -> ALL gates G0..G6 PASS + release check PASS
    const lockRes = runCliSync(["design", "lock", appDir, "--authority-dir", authDir, "--json"]);
    assert.equal(lockRes.status, 0, lockRes.stderr || lockRes.stdout);
    const lockJson = JSON.parse(lockRes.stdout);
    assert.equal(lockJson.status, "approved");

    const verRes = runCliSync(
      ["verify", appDir, "--fabric", "--profile", "verified", "--strict", "--e2e", "--mutations", "--env", "prod", "--json"],
      {
        env: {
          BLOODWORKER_TRUST_DIR: trustDir,
          BLOODWORKER_DESIGN_PUBLIC_KEY: lockJson.designPublicKeyPath,
        },
      }
    );
    assert.equal(verRes.status, 0, verRes.stderr || verRes.stdout);
    const verJson = JSON.parse(verRes.stdout);
    assert.equal(verJson.ok, true);
    assert.equal(verJson.status, "PASS");
    for (const g of ["G0", "G1", "G2", "G3", "G4", "G5", "G6"]) {
      assert.equal(verJson.gates?.[g]?.status, "PASS", `Expected ${g}=PASS, got ${JSON.stringify(verJson.gates)}`);
    }
    assert.ok(verJson.edgeExecutions.every((e) => e.callCount >= 1));
    assert.ok(verJson.verifierPublicKeyPath && fs.existsSync(verJson.verifierPublicKeyPath));

    const relRes = runCliSync(
      ["release", "check", "--run", verJson.runId, "--target", "local", "--dir", appDir, "--json"],
      {
        env: {
          BLOODWORKER_TRUST_DIR: trustDir,
          BLOODWORKER_DESIGN_PUBLIC_KEY: lockJson.designPublicKeyPath,
          BLOODWORKER_RELEASE_PUBLIC_KEY: verJson.verifierPublicKeyPath,
        },
      }
    );
    assert.equal(relRes.status, 0, relRes.stderr || relRes.stdout);
    const relJson = JSON.parse(relRes.stdout);
    assert.equal(relJson.ok, true);
    assert.equal(relJson.verdict, "pass");
  });

  it("Bug 1 live workerd: pre-RPC SQLite write status='pending' is NOT clobbered over post-RPC status='committed'", async () => {
    const { bootMesh } = await import("../cli/scenarios/mesh-runner.mjs");
    const { bundleWorkerDir } = await import("../cli/scenarios/miniflare-loader.mjs");
    const { buildFabricWorkspace } = await import("../cli/fabric.mjs");

    const tmp = makeTmp("bw301-bug1-order-");
    const appDir = path.join(tmp, "app");
    assert.equal(runCliSync(["print", "verified-fabric", appDir]).status, 0);

    // Add a GET /v1/orders/{request_id} inspection route on coordinator to verify final persisted status
    const coordPath = path.join(appDir, "services", "coordinator", "service.blood");
    const coordSrc = fs.readFileSync(coordPath, "utf8");
    const getRoute = `
/// @bloodworker.route GET /v1/orders/{request_id} summary="Inspect persisted order status" tier="read_only" cost=1 tenant_required=true
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.extract path:request_id query:tenant_id
/// @bloodworker.returns status=200 description="Order row"
pub fn handle_get_order(ctx: BwCtx) -> BwResp {
    let tid = ctx.query_param("tenant_id") ?? "acme"
    let rid = ctx.path_param("request_id") ?? ""
    if ctx.step == 0u8 {
        let p = "[\\"\${bw_json_escape(tid)}\\",\\"\${bw_json_escape(rid)}\\"]"
        return bw_await(bw_sql_query("LOCAL_SQL", "SELECT id, tenant_id, request_id, status FROM order_intents WHERE tenant_id = ? AND request_id = ? LIMIT 1", p))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}
`;
    fs.writeFileSync(coordPath, coordSrc.replace("test \"coordinator health returns 200\"", `${getRoute}\ntest "coordinator health returns 200"`), "utf8");

    const built = buildFabricWorkspace(appDir, { quiet: true, fast: true });
    const bundled = built.services.map((s) => ({
      name: s.service,
      bundle: bundleWorkerDir(s.outDir, ".mesh-bundle"),
    }));
    const mesh = await bootMesh({
      services: bundled,
      devMode: true,
      apiKeys: [{ token: "bw_bug1_key", principal: "bug1-tenant", scope: "admin", shards: ["acme"] }],
    });
    try {
      const postResp = await mesh.fetchService("coordinator", "/v1/orders", {
        method: "POST",
        headers: {
          Authorization: "Bearer bw_bug1_key",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ tenant_id: "acme", request_id: "ord_bug1_001" }),
      });
      assert.equal(postResp.status, 200, await postResp.text());

      // Read back persisted row from SQLite DO: MUST be 'committed', NEVER clobbered back to 'pending'
      const getResp = await mesh.fetchService("coordinator", "/v1/orders/ord_bug1_001?tenant_id=acme", {
        headers: { Authorization: "Bearer bw_bug1_key" },
      });
      assert.equal(getResp.status, 200);
      const getBody = await getResp.json();
      const row = Array.isArray(getBody.rows) ? getBody.rows[0] : getBody.row || getBody;
      assert.equal(row?.status, "committed", `Expected persisted status='committed' (no pre-RPC clobber), got: ${JSON.stringify(getBody)}`);
    } finally {
      await mesh.close();
    }
  });
});
