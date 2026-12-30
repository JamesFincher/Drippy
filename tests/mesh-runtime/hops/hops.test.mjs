import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import {
  CAPABILITY_REGISTRY,
  getCapabilityAdapter,
  listCapabilities,
  validateCapabilityRequirements,
} from "../../../cli/capabilities/registry.mjs";
import { parseFabricBlood, verifyFabricContracts } from "../../../cli/fabric.mjs";
import { buildService } from "../../../cli/index.mjs";
import { parseBloodSpec } from "../../../cli/parser.mjs";
import { bootMesh, MeshRunnerError } from "../../../cli/scenarios/mesh-runner.mjs";
import { bundleWorkerDir, loadMiniflare } from "../../../cli/scenarios/miniflare-loader.mjs";
import { findSqliteFiles, queryPersistTables, readAllTables } from "../../../cli/scenarios/observer.mjs";
import {
  clearScenarios,
  listScenarios,
  registerScenario,
  runNamedScenario,
} from "../../../cli/scenarios/runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_ROOT = __dirname;
const DEV_RO_KEY = "drippy_dev_ro_key";
const DEV_STD_KEY = "drippy_dev_std_key";

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === ".drippy" || entry.name === ".wrangler") continue;
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

describe("BloodWorker 2.0 Queue E: Capability Registry, Miniflare Mesh Runner, Observer & Two-Hop RPC", () => {
  let tmpWorkspace;
  let bundles = {};
  let mesh = null;

  before(() => {
    tmpWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), "drippy-v2-hops-"));
    copyDirRecursive(path.join(FIXTURE_ROOT, "services"), path.join(tmpWorkspace, "services"));
    fs.copyFileSync(path.join(FIXTURE_ROOT, "fabric.blood"), path.join(tmpWorkspace, "fabric.blood"));

    // Verify fabric.blood static contract graph
    const fabricPath = path.join(tmpWorkspace, "fabric.blood");
    const fabric = parseFabricBlood(fs.readFileSync(fabricPath, "utf8"), fabricPath, tmpWorkspace);
    const specMap = new Map();
    for (const svc of fabric.services) {
      const svcFile = path.join(svc.absPath, "service.blood");
      specMap.set(svc.name, parseBloodSpec(fs.readFileSync(svcFile, "utf8"), svcFile, svc.absPath));
    }
    const verified = verifyFabricContracts(fabric, specMap);
    assert.equal(verified.ok, true);
    assert.deepEqual(verified.deployOrder, ["leaf", "relay", "gateway"]);

    // Compile all three BloodWorker services and bundle via Wrangler --dry-run
    for (const name of ["leaf", "relay", "gateway"]) {
      const svcDir = path.join(tmpWorkspace, "services", name);
      const built = buildService(svcDir, { fast: true, includeFabricRpc: true });
      assert.equal(built.spec.name, name);
      assert.equal(fs.existsSync(built.wasmOutPath), true);

      const bundled = bundleWorkerDir(built.outDir, ".mesh-bundle");
      assert.equal(bundled.name, name);
      assert.ok(bundled.wasmModules.length >= 1, `Expected bundled .wasm for ${name}`);
      assert.equal(fs.existsSync(bundled.entryPath), true);
      bundles[name] = bundled;
    }
  });

  after(async () => {
    if (mesh) {
      await mesh.close({ cleanup: true });
      mesh = null;
    }
    if (tmpWorkspace) {
      fs.rmSync(tmpWorkspace, { recursive: true, force: true });
    }
    clearScenarios();
  });

  it("1. CAPABILITY_REGISTRY exposes schemaVersion 1.0.0, reference adapters, platform bindings & honest support flags", () => {
    assert.equal(CAPABILITY_REGISTRY.schemaVersion, "1.0.0");

    const all = listCapabilities();
    const ids = all.map((a) => a.id);
    for (const expectedId of [
      "do-sqlite",
      "service-binding-rpc",
      "cloudflare-queue",
      "d1",
      "kv",
      "r2",
      "state",
      "pubsub",
      "ai",
      "vectorize",
    ]) {
      assert.ok(ids.includes(expectedId), `Missing capability adapter '${expectedId}'`);
      const adapter = getCapabilityAdapter(expectedId);
      assert.ok(adapter, `getCapabilityAdapter('${expectedId}') returned null`);
      for (const field of [
        "id",
        "version",
        "kind",
        "declaration",
        "generatedSdk",
        "requiredBindings",
        "identityModel",
        "effectModel",
        "costModel",
        "localRunner",
        "failureModes",
        "retrySemantics",
        "recovery",
        "versionConstraints",
        "telemetry",
        "evidenceLinks",
        "support",
      ]) {
        assert.ok(field in adapter, `Adapter '${expectedId}' missing required field '${field}'`);
      }
      assert.equal(
        adapter.support.stagingVerification,
        false,
        `Adapter '${expectedId}' must report stagingVerification=false until verified against staging`
      );
    }

    const okReq = validateCapabilityRequirements(["do-sqlite", "service-binding-rpc"], {
      requireLocalExecution: true,
      requireLocalVerification: true,
    });
    assert.equal(okReq.ok, true);
    assert.deepEqual(okReq.unknown, []);

    const badReq = validateCapabilityRequirements(["do-sqlite", "nonexistent-cap", "ai"], {
      requireLocalExecution: true,
    });
    assert.equal(badReq.ok, false);
    assert.deepEqual(badReq.unknown, ["nonexistent-cap"]);
    assert.deepEqual(badReq.unsupportedLocal, ["ai"]);
  });

  it("2. Boots gateway -> relay -> leaf in Miniflare workerd and executes real two-hop RPC returning value=42", async () => {
    const mfInfo = loadMiniflare();
    assert.equal(typeof mfInfo.Miniflare, "function");

    mesh = await bootMesh({
      services: [
        { name: "leaf", bundle: bundles.leaf },
        { name: "relay", bundle: bundles.relay },
        { name: "gateway", bundle: bundles.gateway },
      ],
      devMode: true,
    });

    assert.deepEqual(mesh.services, ["leaf", "relay", "gateway"]);
    assert.ok(mesh.rpcSecret && mesh.rpcSecret.length >= 32);

    // Health checks across all three services
    for (const node of ["gateway", "relay", "leaf"]) {
      const hResp = await mesh.fetchService(node, "/health");
      assert.equal(hResp.status, 200);
      const hJson = await hResp.json();
      assert.equal(hJson.status, "ok");
      assert.equal(hJson.node, node);
    }

    // Two-hop RPC: gateway -> relay -> leaf
    const pingResp = await mesh.fetchService("gateway", "/ping", {
      headers: { Authorization: `Bearer ${DEV_RO_KEY}` },
    });
    assert.equal(pingResp.status, 200);
    const outer = await pingResp.json();

    // Outer envelope is relay's DrippyRpcEntrypoint response; inner is leaf's response
    assert.equal(outer.ok, true, `Expected outer RPC ok=true, got ${JSON.stringify(outer)}`);
    assert.equal(outer.status, 200);
    assert.equal(outer.meta?.service, "relay");

    const inner = outer.data;
    assert.equal(inner?.ok, true, `Expected inner RPC ok=true, got ${JSON.stringify(inner)}`);
    assert.equal(inner?.status, 200);
    assert.equal(inner?.meta?.service, "leaf");
    assert.deepEqual(inner?.data, { node: "leaf", value: 42 });

    // Record v1.4.0 baseline honestly: before Queue C lands, each hop mints a fresh trace_id and hop_count=1
    assert.equal(typeof outer.meta?.trace_id, "string");
    assert.equal(typeof inner?.meta?.trace_id, "string");
    assert.notEqual(
      outer.meta.trace_id,
      inner.meta.trace_id,
      "v1.4.0 baseline check: relay and leaf currently receive separate trace_ids before Queue C lands"
    );
    assert.equal(outer.meta.hop_count, 1, "v1.4.0 baseline: relay hop_count is 1");
    assert.equal(inner.meta.hop_count, 1, "v1.4.0 baseline: leaf hop_count is 1");
  });

  it("3. Cold restart on same persistDir preserves DO SQLite state and observer.mjs reads tables directly from disk", async () => {
    assert.ok(mesh, "Expected live mesh from test 2");
    const persistDir = mesh.persistDir;

    // Write a durable record into leaf's SQLite Durable Object (`ping_log` table)
    const writeResp = await mesh.fetchService("leaf", "/notes", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${DEV_STD_KEY}`,
      },
      body: JSON.stringify({ id: "note-1", note: "survives-cold-restart" }),
    });
    assert.equal(writeResp.status, 201, `Expected 201 from POST /notes, got ${writeResp.status}`);

    // Cold restart Miniflare on the EXACT SAME persistDir
    await mesh.restart();

    // Verify two-hop RPC still works post-restart
    const postRestartResp = await mesh.fetchService("gateway", "/ping", {
      headers: { Authorization: `Bearer ${DEV_RO_KEY}` },
    });
    assert.equal(postRestartResp.status, 200);
    const postRestartJson = await postRestartResp.json();
    assert.equal(postRestartJson.ok, true);
    assert.deepEqual(postRestartJson.data?.data, { node: "leaf", value: 42 });

    // Verify persisted DO SQLite row survived restart via Worker HTTP
    const listResp = await mesh.fetchService("leaf", "/notes", {
      headers: { Authorization: `Bearer ${DEV_RO_KEY}` },
    });
    assert.equal(listResp.status, 200);
    const listJson = await listResp.json();
    const listRows = Array.isArray(listJson) ? listJson : listJson.rows || [];
    assert.ok(
      listRows.some((r) => r.id === "note-1" && r.note === "survives-cold-restart"),
      `Expected persisted note-1 after restart via HTTP, got ${JSON.stringify(listJson)}`
    );

    // Independently verify persisted DO SQLite files & tables directly from disk via observer.mjs
    const sqliteFiles = findSqliteFiles(persistDir, { kind: "do" });
    assert.ok(
      sqliteFiles.length >= 1,
      `Expected >=1 DO sqlite file in persistDir, found ${sqliteFiles.length}`
    );

    const leafDoFile = sqliteFiles.find((f) => f.namespace && f.namespace.includes("leaf"));
    assert.ok(
      leafDoFile,
      `Expected leaf DO sqlite file, found: ${sqliteFiles.map((f) => f.relPath).join(", ")}`
    );

    const inspected = readAllTables(leafDoFile.absPath);
    assert.ok(
      inspected.tableNames.includes("ping_log"),
      `Expected ping_log table in leaf DO SQLite, found: ${inspected.tableNames.join(", ")}`
    );
    assert.ok(
      inspected.tableNames.includes("drippy_budgets"),
      `Expected drippy_budgets table in leaf DO SQLite, found: ${inspected.tableNames.join(", ")}`
    );

    // queryPersistTables across persistDir locates our persisted row completely independently of Worker HTTP
    const pingLogMatches = queryPersistTables(persistDir, "ping_log", { kind: "do" });
    assert.equal(pingLogMatches.length, 1);
    assert.equal(pingLogMatches[0].rowCount, 1);
    assert.equal(pingLogMatches[0].rows[0].id, "note-1");
    assert.equal(pingLogMatches[0].rows[0].note, "survives-cold-restart");

    const budgetMatches = queryPersistTables(persistDir, "drippy_budgets", { kind: "do" });
    assert.ok(budgetMatches.length >= 1, "Expected drippy_budgets table via observer");
    const totalBudgetRows = budgetMatches.reduce((sum, m) => sum + m.rowCount, 0);
    assert.ok(totalBudgetRows >= 1, `Expected >=1 drippy_budgets row, found ${totalBudgetRows}`);
  });

  it("4. Negative HOP-01: excluding leaf peer fails boot/readiness with PEER_MISSING (and runtime fails if allowed)", async () => {
    await assert.rejects(
      () =>
        bootMesh({
          services: [
            { name: "leaf", bundle: bundles.leaf },
            { name: "relay", bundle: bundles.relay },
            { name: "gateway", bundle: bundles.gateway },
          ],
          excludeServices: ["leaf"],
          devMode: true,
        }),
      (err) => {
        assert.ok(err instanceof MeshRunnerError);
        assert.equal(err.code, "PEER_MISSING");
        assert.ok(err.message.includes("leaf"));
        return true;
      }
    );

    // Also verify runtime execution fails cleanly when allowMissingPeers=true
    const degradedMesh = await bootMesh({
      services: [
        { name: "leaf", bundle: bundles.leaf },
        { name: "relay", bundle: bundles.relay },
        { name: "gateway", bundle: bundles.gateway },
      ],
      excludeServices: ["leaf"],
      allowMissingPeers: true,
      devMode: true,
    });
    const degradedPersistDir = degradedMesh.persistDir;
    try {
      const resp = await degradedMesh.fetchService("gateway", "/ping", {
        headers: { Authorization: `Bearer ${DEV_RO_KEY}` },
      });
      const body = await resp.json();
      assert.equal(body.ok, false);
      assert.equal(body.code, "SERVICE_BINDING_UNAVAILABLE");
    } finally {
      await degradedMesh.close({ cleanup: true });
    }
    assert.equal(fs.existsSync(degradedPersistDir), false, "close({ cleanup: true }) must remove temp persistDir");
  });

  it("5. Negative HOP-03: omitting DRIPPY_RPC_SECRET produces RPC_SECRET_MISSING (recording v1.4.0 wrapped-200 behavior)", async () => {
    // Under devMode=true (local dev), gateway falls back on localhost -> relay synthesizes https://fabric-rpc.internal
    // (non-local) -> relay returns 503 RPC_SECRET_MISSING -> gateway wraps as HTTP 200 with ok:false, code:RPC_SECRET_MISSING.
    const noSecretDevMesh = await bootMesh({
      services: [
        { name: "leaf", bundle: bundles.leaf },
        { name: "relay", bundle: bundles.relay },
        { name: "gateway", bundle: bundles.gateway },
      ],
      omitRpcSecret: true,
      devMode: true,
    });
    try {
      assert.equal(noSecretDevMesh.rpcSecret, null);
      const resp = await noSecretDevMesh.fetchService("gateway", "/ping", {
        headers: { Authorization: `Bearer ${DEV_RO_KEY}` },
      });
      const body = await resp.json();
      // Honestly record v1.4.0 wrapped-200 behavior
      assert.equal(resp.status, 200, "v1.4.0 baseline: gateway wraps callee RPC error in HTTP 200");
      assert.equal(body.ok, false);
      assert.equal(body.status, 503);
      assert.equal(body.code, "RPC_SECRET_MISSING");
    } finally {
      await noSecretDevMesh.close({ cleanup: true });
    }

    // Under devMode=false (fail-closed production config) with explicit API key, hop 1 fails directly with 503 RPC_SECRET_MISSING.
    const noSecretProdMesh = await bootMesh({
      services: [
        { name: "leaf", bundle: bundles.leaf },
        { name: "relay", bundle: bundles.relay },
        { name: "gateway", bundle: bundles.gateway },
      ],
      omitRpcSecret: true,
      devMode: false,
      apiKeys: [{ token: "prod_ro_key_1234", principal: "probe", scope: "read_only", maxBudget: 100 }],
    });
    try {
      const resp = await noSecretProdMesh.fetchService("gateway", "/ping", {
        headers: { Authorization: "Bearer prod_ro_key_1234" },
      });
      const body = await resp.json();
      assert.equal(resp.status, 503);
      assert.equal(body.code, "RPC_SECRET_MISSING");
    } finally {
      await noSecretProdMesh.close({ cleanup: true });
    }
  });

  it("6. Scenario runner harness registers, lists, validates capabilities, and executes named scenarios", async () => {
    clearScenarios();
    registerScenario("hops-p0-smoke", {
      title: "P0 Two-Hop Smoke Scenario",
      description: "Verifies scenario runner integration with capability registry and live mesh",
      capabilities: ["do-sqlite", "service-binding-rpc"],
      tags: ["p0", "mesh", "rpc"],
      async run(ctx) {
        assert.equal(ctx.capabilities.ok, true);
        const resp = await mesh.fetchService("gateway", "/ping", {
          headers: { Authorization: `Bearer ${DEV_RO_KEY}` },
        });
        const json = await resp.json();
        return {
          ok: json.ok === true && json.data?.data?.value === 42,
          value: json.data?.data?.value,
        };
      },
    });

    const listed = listScenarios();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, "hops-p0-smoke");

    const report = await runNamedScenario("hops-p0-smoke", {
      requireLocalExecution: true,
      requireLocalVerification: true,
    });
    assert.equal(report.ok, true);
    assert.equal(report.scenarioId, "hops-p0-smoke");
    assert.equal(report.result.value, 42);
    assert.equal(typeof report.durationMs, "number");
  });
});
