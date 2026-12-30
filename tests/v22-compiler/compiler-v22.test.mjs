import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkRolloutCompatibility,
  compileFabricGraph,
  toPrintedWorkflowSpecs,
} from "../../cli/bw22/compiler.mjs";
import {
  canonicalJson,
  computeContractDigest,
  validateFabricGraph,
} from "../../cli/bw22/contracts.mjs";
import { parseBloodSpec } from "../../cli/parser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const ALLOC_EXAMPLE_DIR = path.join(REPO_ROOT, "examples", "verified-allocation-fabric");
const ALLOC_FABRIC_PATH = path.join(ALLOC_EXAMPLE_DIR, "fabric.blood");
const ALLOC_NEG_MISSING_OUTCOME_PATH = path.join(
  ALLOC_EXAMPLE_DIR,
  "negatives",
  "missing-outcome.fabric.blood"
);

/** @type {string[]} */
const tmpDirs = [];

/**
 * @param {string} prefix
 * @returns {string}
 */
function makeTmpDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

after(() => {
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const COORDINATOR_SERVICE_SRC = `namespace coordinator_service

// @bloodworker.service name="coordinator" version="2.2.0" profile="verified" description="Allocation workflow coordinator"
// @bloodworker.use service="resource" binding="RESOURCE_SVC"
// @bloodworker.shard key="tenant_id"

/// @bloodworker.route POST /v1/allocations summary="Run verified allocation workflow" tier="mutating" cost=3 idempotent=true tenant_required=true
/// @bloodworker.needs cf.Tenant cf.State service.resource
/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64)
/// @bloodworker.returns status=200 outcome="committed" schema="outcome:enum(committed) request_id:str(1..64)"
/// @bloodworker.returns status=409 outcome="rejected" schema="outcome:enum(rejected|released) request_id:str(1..64)"
/// @bloodworker.returns status=202 outcome="review" schema="outcome:enum(review) request_id:str(1..64)"
pub fn handle_allocate(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"outcome\\":\\"committed\\",\\"request_id\\":\\"r1\\"}")
}
`;

const RESOURCE_SERVICE_SRC = `namespace resource_service

// @bloodworker.service name="resource" version="2.2.0" profile="verified" description="Single-unit capacity resource service"
// @bloodworker.shard key="tenant_id"
// @bloodworker.table name="allocations" scope="shard" shard="tenant_id" owner="tenant" fields="tenant_id:str,request_id:str,payload_hash:str,state:str" unique="tenant_id,request_id"
// @bloodworker.table name="capacity_ledger" scope="do" fields="slot_id:str,available:i64"

/// @bloodworker.route POST /reserve summary="Reserve one unit of capacity" tier="mutating" cost=2 idempotent=true tenant_required=true
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64)
/// @bloodworker.returns status=200 outcome="ok" schema="outcome:enum(ok) request_id:str(1..64)"
/// @bloodworker.returns status=409 outcome="denied" schema="outcome:enum(denied) request_id:str(1..64)"
pub fn handle_reserve(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"outcome\\":\\"ok\\",\\"request_id\\":\\"r1\\"}")
}

/// @bloodworker.route POST /commit summary="Commit held reservation" tier="mutating" cost=2 idempotent=true tenant_required=true
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64)
/// @bloodworker.returns status=200 outcome="ok" schema="outcome:enum(ok) request_id:str(1..64)"
/// @bloodworker.returns status=409 outcome="denied" schema="outcome:enum(denied) request_id:str(1..64)"
pub fn handle_commit(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"outcome\\":\\"ok\\",\\"request_id\\":\\"r1\\"}")
}

/// @bloodworker.route POST /release summary="Release held reservation" tier="mutating" cost=2 idempotent=true tenant_required=true
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64)
/// @bloodworker.returns status=200 outcome="ok" schema="outcome:enum(ok) request_id:str(1..64)"
pub fn handle_release(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"outcome\\":\\"ok\\",\\"request_id\\":\\"r1\\"}")
}

/// @bloodworker.route GET /lookup summary="Read authoritative reservation state" tier="read_only" cost=1 tenant_required=true
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.extract query:tenant_id query:request_id
/// @bloodworker.returns status=200 schema="outcome:enum(committed|held|released|rejected) request_id:str(1..64)"
pub fn handle_lookup(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"outcome\\":\\"committed\\",\\"request_id\\":\\"r1\\"}")
}
`;

function baseServiceSources() {
  return {
    coordinator: {
      source: COORDINATOR_SERVICE_SRC,
      filePath: "services/coordinator/service.blood",
    },
    resource: {
      source: RESOURCE_SERVICE_SRC,
      filePath: "services/resource/service.blood",
    },
  };
}

/**
 * Materializes a full on-disk Fabric workspace in a fresh temporary directory.
 * @param {string} fabricSource
 * @param {Record<string, string>} [services]
 * @returns {string}
 */
function writeWorkspaceToDisk(
  fabricSource,
  services = { coordinator: COORDINATOR_SERVICE_SRC, resource: RESOURCE_SERVICE_SRC }
) {
  const root = makeTmpDir("bw22-compiler-ws-");
  fs.writeFileSync(path.join(root, "fabric.blood"), fabricSource, "utf8");
  for (const [svcName, src] of Object.entries(services)) {
    const dir = path.join(root, "services", svcName);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "service.blood"), src, "utf8");
  }
  return root;
}

describe("BW-022 @compiler · Additive cli/parser.mjs hooks", () => {
  test("parses outcome=\"...\" attribute, outcome:enum(a|b) schema, and single-file @bloodworker.workflow directives", () => {
    const singleFileSrc = `namespace single_svc
// @bloodworker.service name="single-svc" version="2.2.0" profile="verified"
// @bloodworker.workflow id="local_flow" initial="pending" key="tenant_id,req_id" terminal="done,failed" recovery="review"
// @bloodworker.transition id="step1" from="pending" call="peer.apply" outcomes="ok:done,denied:failed,unknown:review"

/// @bloodworker.route POST /apply tier="mutating" tenant_required=true
/// @bloodworker.needs cf.Tenant
/// @bloodworker.returns status=200 outcome="ok" schema="outcome:enum(ok)"
/// @bloodworker.returns status=409 outcome="denied" schema="outcome:enum(denied)"
pub fn handle_apply(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }

/// @bloodworker.route GET /inspect tier="read_only" tenant_required=true
/// @bloodworker.needs cf.Tenant
/// @bloodworker.returns status=200 schema="outcome:enum(ready|busy|void)"
pub fn handle_inspect(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`;
    const spec = parseBloodSpec(singleFileSrc, "service.blood", "/tmp");
    assert.equal(spec.workflows.length, 1);
    assert.equal(spec.workflows[0].id, "local_flow");
    assert.equal(spec.workflows[0].transitions.length, 1);
    assert.deepEqual(spec.workflows[0].transitions[0].outcomes, {
      ok: "done",
      denied: "failed",
      unknown: "review",
    });

    const applyRoute = spec.routes.find((/** @type {any} */ r) => r.id === "apply");
    assert.equal(applyRoute.returns[0].outcome, "ok");
    assert.equal(applyRoute.returns[1].outcome, "denied");
    assert.deepEqual(applyRoute.outcomes, ["ok", "denied"]);

    const inspectRoute = spec.routes.find((/** @type {any} */ r) => r.id === "inspect");
    assert.equal(inspectRoute.returns[0].outcome, null);
    assert.deepEqual(inspectRoute.outcomes, ["ready", "busy", "void"]);
  });

  test("preserves duplicate @drippy.returns status rejection when outcome is omitted or duplicated", () => {
    const dupNoOutcome = `namespace dup_s
// @drippy.service name="dup-s" version="1.0.0"
/// @drippy.route GET /health tier="read_only"
/// @drippy.returns status=200 schema="ok:bool"
/// @drippy.returns status=200 schema="status:str"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`;
    assert.throws(
      () => parseBloodSpec(dupNoOutcome, "service.blood", "/tmp"),
      /Duplicate @drippy\.returns status '200'/
    );

    const distinctOutcomesSameStatus = `namespace multi_out
// @bloodworker.service name="multi-out" version="2.2.0"
/// @bloodworker.route GET /lookup tier="read_only"
/// @bloodworker.returns status=200 outcome="committed" schema="outcome:enum(committed)"
/// @bloodworker.returns status=200 outcome="held" schema="outcome:enum(held)"
pub fn handle_lookup(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`;
    const multiSpec = parseBloodSpec(distinctOutcomesSameStatus, "service.blood", "/tmp");
    assert.deepEqual(multiSpec.routes[0].outcomes, ["committed", "held"]);
  });
});

describe("BW-022 @compiler · T01 Deterministic graph_digest, alias equivalence, and linear saga lowering", () => {
  const canonicalFabricSrc = fs.readFileSync(ALLOC_FABRIC_PATH, "utf8");

  test("T01: compiling valid allocation fixture twice produces identical graph_digest, effects, and authored obligations", () => {
    const wsA = writeWorkspaceToDisk(canonicalFabricSrc);
    const wsB = writeWorkspaceToDisk(canonicalFabricSrc);

    const resA = compileFabricGraph(wsA);
    const resB = compileFabricGraph(wsB);

    assert.equal(resA.ok, true, `Expected valid graph, got: ${JSON.stringify(resA.diagnostics)}`);
    assert.equal(resB.ok, true);
    assert.equal(resA.diagnostics.length, 0);
    assert.deepEqual(resA.blockers, []);
    assert.equal(resA.graph.graph_digest, resB.graph.graph_digest);
    assert.equal(canonicalJson(resA.graph), canonicalJson(resB.graph));
    assert.equal(computeContractDigest(resA.graph), resA.graph.graph_digest);
    assert.doesNotThrow(() => validateFabricGraph(resA.graph));

    // Verify all 6 authored obligations ALLOC-01..ALLOC-06 are preserved for @rules
    assert.deepEqual(
      resA.graph.authored_obligations.map((/** @type {any} */ o) => o.rule_id),
      ["ALLOC-01", "ALLOC-02", "ALLOC-03", "ALLOC-04", "ALLOC-05", "ALLOC-06"]
    );

    // Verify effect classification includes state_transition, external_mutation, mutating_with_retries, tenant_scoped, read_only_or_simulate
    const effectKinds = new Set(resA.graph.effects.map((/** @type {any} */ e) => e.kind));
    assert.ok(effectKinds.has("state_transition"));
    assert.ok(effectKinds.has("external_mutation"));
    assert.ok(effectKinds.has("mutating_with_retries"));
    assert.ok(effectKinds.has("tenant_scoped"));
    assert.ok(effectKinds.has("read_only_or_simulate"));
    assert.deepEqual(resA.graph.deploy_order, ["resource", "coordinator"]);

    // Verify non-enumerable spans are preserved on graph.spans
    assert.equal(resA.graph.spans.workflows.allocation.file, "fabric.blood");
    assert.ok(resA.graph.spans.operations["resource.commit"].line >= 1);
  });

  test("T01: @bloodworker.*, @bw.*, and @drippy.* aliases + comment/whitespace/order variations yield identical graph_digest", () => {
    const baseRes = compileFabricGraph({
      fabricSource: canonicalFabricSrc,
      serviceSources: baseServiceSources(),
    });
    assert.equal(baseRes.ok, true);

    // Swap directives across @drippy.* and @bw.*, add extra comments/blank lines, reorder service_refs, obligations, transitions, and scope order
    const aliasedFabricSrc = `namespace verified_allocation_aliased

// Extra top-of-file formatting banner comment
// Another comment line shifting every line number by +5


/// @drippy.fabric   version="2.2.0"   tenant_key="tenant_id"   name="verified-allocation"
// @bw.service_ref path="./services/coordinator" public_prefix="/v1/allocations" name="coordinator"
/// @drippy.service_ref name="resource" path="services/resource/"
// @bw.edge scopes="mutating, read_only" via="rpc" to="resource" from="coordinator"

// @drippy.obligation id="ALLOC-06" subject="allocation" oracle="atomic_single_unit_capacity" evidence="mutation,persisted_state,workerd,bounded_model"
// @bw.obligation id="ALLOC-01" subject="allocation" oracle="single_commit" evidence="bounded_model,workerd,persisted_state,mutation"
// @drippy.obligation id="ALLOC-04" subject="allocation" oracle="tenant_key_independence" evidence="bounded_model,workerd,persisted_state,mutation"
// @bw.obligation id="ALLOC-02" subject="allocation" oracle="mutually_exclusive_commit_release" evidence="bounded_model,workerd,persisted_state,mutation"
// @drippy.obligation id="ALLOC-05" subject="allocation" oracle="exhausted_uncertain_reaches_review" evidence="bounded_model,workerd,persisted_state,mutation"
// @bw.obligation id="ALLOC-03" subject="allocation" oracle="response_backed_by_commit" evidence="bounded_model,workerd,persisted_state,mutation"

/// @drippy.workflow service="coordinator" id="allocation" initial="pending" max_lookup_attempts=2 max_mutating_attempts=3 key="tenant_id, request_id" terminal="committed, released, rejected" recovery="review"
// Shuffled transition order: lookup -> release -> commit -> reserve
/// @bw.transition id="lookup" workflow="allocation" from="reconciling" call="resource.lookup" outcomes="unknown:review, rejected:rejected, released:released, held:releasing, committed:committed"
// @drippy.transition id="release" from="releasing" call="resource.release" outcomes="unknown:reconciling, ok:released"
/// @bw.transition id="commit" from="held" call="resource.commit" outcomes="denied:releasing, unknown:reconciling, ok:committed"
// @drippy.transition id="reserve" from="pending" call="resource.reserve" outcomes="ok:held, unknown:reconciling, denied:rejected"

pub fn fabric_version() -> str { "2.2.0" }
`;

    const aliasedResourceSrc = RESOURCE_SERVICE_SRC.replace(/@bloodworker\./g, "@drippy.");
    const aliasedCoordSrc = COORDINATOR_SERVICE_SRC.replace(/@bloodworker\./g, "@bw.");

    const aliasedRes = compileFabricGraph({
      fabricSource: aliasedFabricSrc,
      fabricFilePath: "/another/dir/fabric.blood",
      serviceSources: {
        coordinator: { source: aliasedCoordSrc, filePath: "/another/dir/services/coordinator/service.blood" },
        resource: { source: aliasedResourceSrc, filePath: "/another/dir/services/resource/service.blood" },
      },
    });

    assert.equal(aliasedRes.ok, true, `Expected aliased graph ok, got: ${JSON.stringify(aliasedRes.diagnostics)}`);
    assert.equal(
      aliasedRes.graph.graph_digest,
      baseRes.graph.graph_digest,
      "Alias, comment, line-offset, and ordering variations MUST produce identical graph_digest"
    );
  });

  test("T01: representable linear @drippy.saga lowers to identical workflow and graph_digest; non-equivalent saga emits BW_FABRIC_SAGA_NON_EQUIVALENT in verified profile only", () => {
    const baseRes = compileFabricGraph({
      fabricSource: canonicalFabricSrc,
      serviceSources: baseServiceSources(),
    });
    assert.equal(baseRes.ok, true);

    const sagaFabricSrc = `namespace verified_allocation_saga
// @drippy.fabric name="verified-allocation" version="2.2.0" profile="verified" tenant_key="tenant_id"
// @drippy.service_ref name="resource" path="./services/resource"
// @drippy.service_ref name="coordinator" path="./services/coordinator" public_prefix="/v1/allocations"
// @drippy.edge from="coordinator" to="resource" via="rpc" scopes="read_only,mutating"
// @drippy.saga name="allocation" steps="resource:reserve,resource:commit" compensate="resource:release"
// @drippy.obligation id="ALLOC-01" subject="allocation" oracle="single_commit" evidence="bounded_model,workerd,persisted_state,mutation"
// @drippy.obligation id="ALLOC-02" subject="allocation" oracle="mutually_exclusive_commit_release" evidence="bounded_model,workerd,persisted_state,mutation"
// @drippy.obligation id="ALLOC-03" subject="allocation" oracle="response_backed_by_commit" evidence="bounded_model,workerd,persisted_state,mutation"
// @drippy.obligation id="ALLOC-04" subject="allocation" oracle="tenant_key_independence" evidence="bounded_model,workerd,persisted_state,mutation"
// @drippy.obligation id="ALLOC-05" subject="allocation" oracle="exhausted_uncertain_reaches_review" evidence="bounded_model,workerd,persisted_state,mutation"
// @drippy.obligation id="ALLOC-06" subject="allocation" oracle="atomic_single_unit_capacity" evidence="bounded_model,workerd,persisted_state,mutation"

pub fn fabric_version() -> str { "2.2.0" }
`;

    const sagaRes = compileFabricGraph({
      fabricSource: sagaFabricSrc,
      serviceSources: baseServiceSources(),
    });
    assert.equal(sagaRes.ok, true, `Expected linear saga lowering ok, got: ${JSON.stringify(sagaRes.diagnostics)}`);
    assert.deepEqual(sagaRes.graph.workflows, baseRes.graph.workflows);
    assert.equal(sagaRes.graph.graph_digest, baseRes.graph.graph_digest);

    // Non-equivalent saga (2 mutating steps with ZERO compensation) fails in verified profile, passes in legacy profile
    const nonEquivSagaFabric = `namespace non_equiv_saga
// @drippy.fabric name="non-equiv-saga" version="1.0.0" tenant_key="tenant_id"
// @drippy.service_ref name="resource" path="./services/resource"
// @drippy.service_ref name="coordinator" path="./services/coordinator"
// @drippy.edge from="coordinator" to="resource" via="rpc" scopes="read_only,mutating"
// @drippy.saga name="broken_alloc" steps="resource:reserve,resource:commit"
pub fn fabric_version() -> str { "1.0.0" }
`;
    const verifiedNonEquiv = compileFabricGraph(
      { fabricSource: nonEquivSagaFabric, serviceSources: baseServiceSources() },
      { profile: "verified" }
    );
    assert.equal(verifiedNonEquiv.ok, false);
    assert.ok(verifiedNonEquiv.blockers.includes("BW_FABRIC_SAGA_NON_EQUIVALENT"));

    const legacySvcCoord = COORDINATOR_SERVICE_SRC.replace('profile="verified"', 'profile="legacy"');
    const legacySvcRes = RESOURCE_SERVICE_SRC.replace('profile="verified"', 'profile="legacy"');
    const legacyNonEquiv = compileFabricGraph({
      fabricSource: nonEquivSagaFabric,
      serviceSources: { coordinator: legacySvcCoord, resource: legacySvcRes },
    });
    assert.equal(legacyNonEquiv.ok, true, "Legacy profile must retain legacy saga tolerance outside verified profile");
  });
});

describe("BW-022 @compiler · T02 Closed outcome completeness, narrowed receiving enum, and callee discriminants", () => {
  test("T02: negatives/missing-outcome.fabric.blood fails with BW_FABRIC_OUTCOME_MISSING pointing to BOTH caller and callee locations", () => {
    // 1. Direct run on repo negative file with in-memory service specs
    const memRes = compileFabricGraph(ALLOC_NEG_MISSING_OUTCOME_PATH, {
      serviceSources: baseServiceSources(),
    });
    assert.equal(memRes.ok, false);
    assert.deepEqual(memRes.blockers, ["BW_FABRIC_OUTCOME_MISSING"]);
    assert.equal(memRes.diagnostics.length, 1);

    const diag = memRes.diagnostics[0];
    assert.equal(diag.code, "BW_FABRIC_OUTCOME_MISSING");
    assert.equal(diag.rule_id, "ALLOC-03");
    assert.equal(diag.owner, "design");
    assert.equal(diag.operation, "resource.commit");
    assert.deepEqual(diag.expected, ["denied", "ok", "unknown"]);
    assert.deepEqual(diag.observed, ["denied", "ok"]);
    assert.equal(diag.location.file, "negatives/missing-outcome.fabric.blood");
    assert.equal(diag.location.line, 10);
    assert.ok(diag.peer_location, "peer_location MUST be populated pointing to callee route");
    assert.equal(diag.peer_location.file, "services/resource/service.blood");
    assert.ok(diag.peer_location.line >= 1);

    // 2. Full on-disk layout matching `negatives/missing-outcome.fabric.blood` relative `../services/*`
    const diskWs = writeWorkspaceToDisk(fs.readFileSync(ALLOC_FABRIC_PATH, "utf8"));
    const diskNegDir = path.join(diskWs, "negatives");
    fs.mkdirSync(diskNegDir, { recursive: true });
    const diskNegFile = path.join(diskNegDir, "missing-outcome.fabric.blood");
    fs.copyFileSync(ALLOC_NEG_MISSING_OUTCOME_PATH, diskNegFile);

    const diskRes = compileFabricGraph(diskNegFile);
    assert.equal(diskRes.ok, false);
    assert.deepEqual(diskRes.blockers, ["BW_FABRIC_OUTCOME_MISSING"]);
    assert.equal(diskRes.diagnostics[0].location.file, "negatives/missing-outcome.fabric.blood");
    assert.equal(diskRes.diagnostics[0].location.line, 10);
    assert.equal(diskRes.diagnostics[0].peer_location.file, "services/resource/service.blood");
  });

  test("T02: narrowed receiving enum on transition fails with BW_FABRIC_OUTCOME_NARROWED and populates location + peer_location", () => {
    const narrowedFabric = fs
      .readFileSync(ALLOC_FABRIC_PATH, "utf8")
      .replace(
        'outcomes="committed:committed,held:releasing,released:released,rejected:rejected,unknown:review"',
        'outcomes="committed:committed,released:released,unknown:review"'
      );

    const res = compileFabricGraph({
      fabricSource: narrowedFabric,
      fabricFilePath: "fabric.blood",
      serviceSources: baseServiceSources(),
    });
    assert.equal(res.ok, false);
    assert.ok(res.blockers.includes("BW_FABRIC_OUTCOME_NARROWED"));
    const diag = res.diagnostics.find((/** @type {any} */ d) => d.code === "BW_FABRIC_OUTCOME_NARROWED");
    assert.ok(diag);
    assert.equal(diag.operation, "resource.lookup");
    assert.equal(diag.owner, "design");
    assert.equal(diag.location.file, "fabric.blood");
    assert.equal(diag.location.line, 12);
    assert.ok(diag.peer_location);
    assert.equal(diag.peer_location.file, "services/resource/service.blood");
    assert.ok(diag.peer_location.line >= 1);
  });

  test("T02: undeclared or open-string callee discriminant fails with BW_FABRIC_CALLEE_OUTCOME_UNDECLARED and populates location + peer_location", () => {
    // Replace closed `outcome:enum(ok)` + `outcome="ok"` on `handle_release` with an open string `outcome:str`
    const badResourceSrc = RESOURCE_SERVICE_SRC.replace(
      '/// @bloodworker.returns status=200 outcome="ok" schema="outcome:enum(ok) request_id:str(1..64)"\npub fn handle_release',
      '/// @bloodworker.returns status=200 schema="outcome:str request_id:str(1..64)"\npub fn handle_release'
    );

    const res = compileFabricGraph({
      fabricSource: fs.readFileSync(ALLOC_FABRIC_PATH, "utf8"),
      fabricFilePath: "fabric.blood",
      serviceSources: {
        ...baseServiceSources(),
        resource: { source: badResourceSrc, filePath: "services/resource/service.blood" },
      },
    });
    assert.equal(res.ok, false);
    assert.ok(res.blockers.includes("BW_FABRIC_CALLEE_OUTCOME_UNDECLARED"));
    const diag = res.diagnostics.find((/** @type {any} */ d) => d.code === "BW_FABRIC_CALLEE_OUTCOME_UNDECLARED");
    assert.ok(diag);
    assert.equal(diag.operation, "resource.release");
    assert.equal(diag.location.file, "fabric.blood");
    assert.equal(diag.peer_location.file, "services/resource/service.blood");
    assert.ok(diag.peer_location.line >= 1);
  });
});

describe("BW-022 @compiler · T03 Edge scope enforcement, resolution, tenancy, and state-machine invariants", () => {
  const validFabric = fs.readFileSync(ALLOC_FABRIC_PATH, "utf8");

  test("T03: mutating callee operation called over read_only RPC edge fails with BW_FABRIC_EDGE_PERMISSION_DENIED", () => {
    const readOnlyEdgeFabric = validFabric.replace(
      'scopes="read_only,mutating"',
      'scopes="read_only"'
    );
    const res = compileFabricGraph({
      fabricSource: readOnlyEdgeFabric,
      fabricFilePath: "fabric.blood",
      serviceSources: baseServiceSources(),
    });

    assert.equal(res.ok, false);
    assert.ok(res.blockers.includes("BW_FABRIC_EDGE_PERMISSION_DENIED"));
    const permDiags = res.diagnostics.filter(
      (/** @type {any} */ d) => d.code === "BW_FABRIC_EDGE_PERMISSION_DENIED"
    );
    // reserve, commit, release are mutating; lookup is read_only
    assert.equal(permDiags.length, 3);
    for (const d of permDiags) {
      assert.equal(d.owner, "design");
      assert.equal(d.location.file, "fabric.blood");
      assert.equal(d.peer_location.file, "services/resource/service.blood");
    }
  });

  test("detects missing RPC edge, unresolved operation, dynamic dispatch, and missing tenant propagation", () => {
    // 1. Missing edge
    const noEdgeFabric = validFabric.replace(
      '// @bloodworker.edge from="coordinator" to="resource" via="rpc" scopes="read_only,mutating"',
      ""
    );
    const noEdgeRes = compileFabricGraph({
      fabricSource: noEdgeFabric,
      serviceSources: baseServiceSources(),
    });
    assert.equal(noEdgeRes.ok, false);
    assert.ok(noEdgeRes.blockers.includes("BW_FABRIC_EDGE_MISSING"));

    // 2. Unresolved callee route
    const badOpFabric = validFabric.replace('call="resource.release"', 'call="resource.nonexistent"');
    const badOpRes = compileFabricGraph({
      fabricSource: badOpFabric,
      serviceSources: baseServiceSources(),
    });
    assert.equal(badOpRes.ok, false);
    assert.ok(badOpRes.blockers.includes("BW_FABRIC_OPERATION_UNRESOLVED"));

    // 3. Dynamic dispatch forbidden
    const dynFabric = validFabric.replace('call="resource.reserve"', 'call="resource.*"');
    const dynRes = compileFabricGraph({
      fabricSource: dynFabric,
      serviceSources: baseServiceSources(),
    });
    assert.equal(dynRes.ok, false);
    assert.ok(dynRes.blockers.includes("BW_FABRIC_DYNAMIC_DISPATCH_FORBIDDEN"));

    // 4. Tenant key missing on callee
    const untenantResource = `namespace resource_no_tenant
// @bloodworker.service name="resource" version="2.2.0" profile="verified"
/// @bloodworker.route POST /reserve tier="mutating" idempotent=true
/// @bloodworker.validate request_id:str(1..64)
/// @bloodworker.returns status=200 outcome="ok" schema="outcome:enum(ok)"
/// @bloodworker.returns status=409 outcome="denied" schema="outcome:enum(denied)"
pub fn handle_reserve(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
/// @bloodworker.route POST /commit tier="mutating" idempotent=true
/// @bloodworker.validate request_id:str(1..64)
/// @bloodworker.returns status=200 outcome="ok" schema="outcome:enum(ok)"
/// @bloodworker.returns status=409 outcome="denied" schema="outcome:enum(denied)"
pub fn handle_commit(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
/// @bloodworker.route POST /release tier="mutating" idempotent=true
/// @bloodworker.validate request_id:str(1..64)
/// @bloodworker.returns status=200 outcome="ok" schema="outcome:enum(ok)"
pub fn handle_release(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
/// @bloodworker.route GET /lookup tier="read_only"
/// @bloodworker.returns status=200 schema="outcome:enum(committed|held|released|rejected)"
pub fn handle_lookup(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`;
    const tenantRes = compileFabricGraph({
      fabricSource: validFabric,
      serviceSources: {
        ...baseServiceSources(),
        resource: { source: untenantResource, filePath: "services/resource/service.blood" },
      },
    });
    assert.equal(tenantRes.ok, false);
    assert.ok(tenantRes.blockers.includes("BW_FABRIC_TENANT_KEY_MISSING"));

    // 5. Duplicate route operation ID -> BW_FABRIC_OPERATION_DUPLICATE
    const dupRouteResource =
      RESOURCE_SERVICE_SRC +
      `\n/// @bloodworker.route POST /v2/reserve tier="mutating" tenant_required=true\n/// @bloodworker.needs cf.Tenant\n/// @bloodworker.returns status=200 outcome="ok" schema="outcome:enum(ok)"\npub fn reserve(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }\n`;
    const dupRes = compileFabricGraph({
      fabricSource: validFabric,
      serviceSources: {
        ...baseServiceSources(),
        resource: { source: dupRouteResource, filePath: "services/resource/service.blood" },
      },
    });
    assert.equal(dupRes.ok, false);
    assert.ok(dupRes.blockers.includes("BW_FABRIC_OPERATION_DUPLICATE"));
  });

  test("classifies queue_consumer, schema_change, and unrecognized:ext.<Adapter> effects for @rules", () => {
    const extCoord =
      COORDINATOR_SERVICE_SRC.replace(
        "/// @bloodworker.needs cf.Tenant cf.State service.resource",
        "/// @bloodworker.needs cf.Tenant cf.State service.resource ext.OpaqueBillingAdapter"
      ) +
      `\n// @bloodworker.table name="coord_journal" scope="shard" shard="tenant_id" fields="tenant_id:str,req_id:str,v:i64"\n// @bloodworker.upcast table="coord_journal" from=1 to=2 default="0"\n// @bloodworker.on_queue queue="ALLOC_EVENTS_Q"\n`;
    const res = compileFabricGraph({
      fabricSource: validFabric,
      serviceSources: {
        ...baseServiceSources(),
        coordinator: { source: extCoord, filePath: "services/coordinator/service.blood" },
      },
    });
    assert.equal(res.ok, true);
    const kinds = new Set(res.graph.effects.map((/** @type {any} */ e) => e.kind));
    assert.ok(kinds.has("queue_consumer"));
    assert.ok(kinds.has("schema_change"));
    assert.ok(kinds.has("unrecognized:ext.OpaqueBillingAdapter"));
    const unrec = res.graph.effects.find((/** @type {any} */ e) => e.kind === "unrecognized:ext.OpaqueBillingAdapter");
    assert.equal(unrec.recognized, false);
  });

  test("rejects unreachable state, terminal outgoing transition, missing initial, unresolved recovery, unbounded retry, and service DAG cycles", () => {
    // 1. Unreachable state
    const unreachableFabric =
      validFabric +
      '\n// @bloodworker.transition id="ghost_step" workflow="allocation" from="ghost_state" call="resource.release" outcomes="ok:released,unknown:reconciling"\n';
    const unreachableRes = compileFabricGraph({
      fabricSource: unreachableFabric,
      serviceSources: baseServiceSources(),
    });
    assert.equal(unreachableRes.ok, false);
    assert.ok(unreachableRes.blockers.includes("BW_WORKFLOW_STATE_UNREACHABLE"));

    // 2. Outgoing transition from terminal state
    const termOutgoingFabric =
      validFabric +
      '\n// @bloodworker.transition id="undo_commit" workflow="allocation" from="committed" call="resource.release" outcomes="ok:released,unknown:reconciling"\n';
    const termOutgoingRes = compileFabricGraph({
      fabricSource: termOutgoingFabric,
      serviceSources: baseServiceSources(),
    });
    assert.equal(termOutgoingRes.ok, false);
    assert.ok(termOutgoingRes.blockers.includes("BW_WORKFLOW_TERMINAL_OUTGOING"));

    // 3. Missing initial state
    const missingInitialFabric = validFabric.replace('initial="pending"', 'initial="nonexistent_start"');
    const missingInitialRes = compileFabricGraph({
      fabricSource: missingInitialFabric,
      serviceSources: baseServiceSources(),
    });
    assert.equal(missingInitialRes.ok, false);
    assert.ok(missingInitialRes.blockers.includes("BW_WORKFLOW_INITIAL_MISSING"));

    // 4. Unresolved recovery state (dead-end non-terminal 'reconciling' when lookup transition is removed)
    const unresolvedRecoveryFabric = validFabric
      .split("\n")
      .filter((line) => !line.includes('id="lookup"'))
      .join("\n");
    const unresolvedRecoveryRes = compileFabricGraph({
      fabricSource: unresolvedRecoveryFabric,
      serviceSources: baseServiceSources(),
    });
    assert.equal(unresolvedRecoveryRes.ok, false);
    assert.ok(unresolvedRecoveryRes.blockers.includes("BW_WORKFLOW_RECOVERY_UNRESOLVED"));

    // 5. Unbounded retry (zero budget AND pure-ok loop)
    const zeroBudgetFabric = validFabric.replace("max_mutating_attempts=3", "max_mutating_attempts=0");
    const zeroBudgetRes = compileFabricGraph({
      fabricSource: zeroBudgetFabric,
      serviceSources: baseServiceSources(),
    });
    assert.equal(zeroBudgetRes.ok, false);
    assert.ok(zeroBudgetRes.blockers.includes("BW_WORKFLOW_UNBOUNDED_RETRY"));

    const okLoopFabric = validFabric.replace(
      'id="commit" from="held" call="resource.commit" outcomes="ok:committed,denied:releasing,unknown:reconciling"',
      'id="commit" from="held" call="resource.commit" outcomes="ok:pending,denied:releasing,unknown:reconciling"'
    );
    const okLoopRes = compileFabricGraph({
      fabricSource: okLoopFabric,
      serviceSources: baseServiceSources(),
    });
    assert.equal(okLoopRes.ok, false);
    assert.ok(okLoopRes.blockers.includes("BW_WORKFLOW_UNBOUNDED_RETRY"));

    // 6. Service DAG cycle (coordinator -> resource AND resource -> coordinator) vs valid bounded workflow retry cycle
    const serviceCycleFabric =
      validFabric +
      '\n// @bloodworker.edge from="resource" to="coordinator" via="rpc" scopes="read_only"\n';
    const serviceCycleRes = compileFabricGraph({
      fabricSource: serviceCycleFabric,
      serviceSources: baseServiceSources(),
    });
    assert.equal(serviceCycleRes.ok, false);
    assert.ok(serviceCycleRes.blockers.includes("BW_FABRIC_SERVICE_DAG_CYCLE"));
    assert.ok(!serviceCycleRes.blockers.includes("BW_WORKFLOW_UNBOUNDED_RETRY"));
  });
});

describe("BW-022 @compiler · T11 Mixed-version sequential rollout compatibility & PrintedWorkflowSpec codegen", () => {
  const v1FabricSrc = fs.readFileSync(ALLOC_FABRIC_PATH, "utf8");

  test("T11: rejects old_caller_new_callee when new callee adds unhandled outcome, removes operation, or tightens required request field", () => {
    const v1 = compileFabricGraph({
      fabricSource: v1FabricSrc,
      serviceSources: baseServiceSources(),
    });
    assert.equal(v1.ok, true);

    // V2_breaking: resource.reserve adds new outcome 'throttled', and V2 coordinator handles it,
    // so V2 itself compiles cleanly — but direct V1 -> V2 rollout breaks old_caller_new_callee AND new_caller_old_callee!
    const v2ResourceNewOutcome = RESOURCE_SERVICE_SRC.replace(
      '/// @bloodworker.returns status=409 outcome="denied" schema="outcome:enum(denied) request_id:str(1..64)"\npub fn handle_reserve',
      '/// @bloodworker.returns status=409 outcome="denied" schema="outcome:enum(denied) request_id:str(1..64)"\n/// @bloodworker.returns status=429 outcome="throttled" schema="outcome:enum(throttled) request_id:str(1..64)"\npub fn handle_reserve'
    );
    const v2FabricNewOutcome = v1FabricSrc.replace(
      'outcomes="ok:held,denied:rejected,unknown:reconciling"',
      'outcomes="ok:held,denied:rejected,throttled:rejected,unknown:reconciling"'
    );
    const v2 = compileFabricGraph({
      fabricSource: v2FabricNewOutcome,
      serviceSources: {
        ...baseServiceSources(),
        resource: { source: v2ResourceNewOutcome, filePath: "services/resource/service.blood" },
      },
    });
    assert.equal(v2.ok, true);

    const compat = checkRolloutCompatibility(v1.graph, v2.graph);
    assert.equal(compat.ok, false);
    assert.equal(compat.requiresMaintenanceFence, true);
    assert.deepEqual(compat.blockers, ["BW_ROLLOUT_INCOMPATIBLE_PAIR"]);
    assert.ok(
      compat.incompatiblePairs.some(
        (/** @type {any} */ p) =>
          p.caller === "coordinator" &&
          p.callee === "resource" &&
          p.direction === "old_caller_new_callee" &&
          p.operation === "resource.reserve"
      )
    );
    assert.ok(
      compat.incompatiblePairs.some(
        (/** @type {any} */ p) =>
          p.caller === "coordinator" &&
          p.callee === "resource" &&
          p.direction === "new_caller_old_callee" &&
          p.operation === "resource.reserve"
      )
    );

    // Also test tightened required request field on callee (old_caller_new_callee failure)
    const v2ResourceTightenedField = RESOURCE_SERVICE_SRC.replace(
      "/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64)\n/// @bloodworker.returns status=200 outcome=\"ok\" schema=\"outcome:enum(ok) request_id:str(1..64)\"\n/// @bloodworker.returns status=409 outcome=\"denied\" schema=\"outcome:enum(denied) request_id:str(1..64)\"\npub fn handle_reserve",
      "/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64) region:str(2..16)\n/// @bloodworker.returns status=200 outcome=\"ok\" schema=\"outcome:enum(ok) request_id:str(1..64)\"\n/// @bloodworker.returns status=409 outcome=\"denied\" schema=\"outcome:enum(denied) request_id:str(1..64)\"\npub fn handle_reserve"
    );
    const v2Tightened = compileFabricGraph({
      fabricSource: v1FabricSrc,
      serviceSources: {
        ...baseServiceSources(),
        resource: { source: v2ResourceTightenedField, filePath: "services/resource/service.blood" },
      },
    });
    assert.equal(v2Tightened.ok, true);
    const tightenedCompat = checkRolloutCompatibility(v1.graph, v2Tightened.graph);
    assert.equal(tightenedCompat.ok, false);
    assert.equal(tightenedCompat.requiresMaintenanceFence, true);
    assert.ok(
      tightenedCompat.incompatiblePairs.some(
        (/** @type {any} */ p) => p.direction === "old_caller_new_callee" && p.operation === "resource.reserve"
      )
    );
    // Also test new_caller_old_callee failure when new caller drops a field still required by old callee
    const v2ResourceDroppedReqField = RESOURCE_SERVICE_SRC.replace(
      "/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64)\n/// @bloodworker.returns status=200 outcome=\"ok\" schema=\"outcome:enum(ok) request_id:str(1..64)\"\n/// @bloodworker.returns status=409 outcome=\"denied\" schema=\"outcome:enum(denied) request_id:str(1..64)\"\npub fn handle_reserve",
      "/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64)?\n/// @bloodworker.returns status=200 outcome=\"ok\" schema=\"outcome:enum(ok) request_id:str(1..64)\"\n/// @bloodworker.returns status=409 outcome=\"denied\" schema=\"outcome:enum(denied) request_id:str(1..64)\"\npub fn handle_reserve"
    );
    const v2Dropped = compileFabricGraph({
      fabricSource: v1FabricSrc,
      serviceSources: {
        ...baseServiceSources(),
        resource: { source: v2ResourceDroppedReqField, filePath: "services/resource/service.blood" },
      },
    });
    assert.equal(v2Dropped.ok, true);
    const droppedCompat = checkRolloutCompatibility(v1.graph, v2Dropped.graph);
    assert.equal(droppedCompat.ok, false);
    assert.equal(droppedCompat.requiresMaintenanceFence, true);
    assert.ok(
      droppedCompat.incompatiblePairs.some(
        (/** @type {any} */ p) => p.direction === "new_caller_old_callee" && p.operation === "resource.reserve"
      )
    );
  });

  test("T11: passes expand-and-contract 3-step bridge (V1 -> V2a_expand_callee -> V2b_switch_caller -> V3_contract_callee) while rejecting direct V1 -> V3 jump", () => {
    const reserveV2RouteSnippet = `
/// @bloodworker.route POST /v2/reserve summary="Reserve v2 with throttled outcome" tier="mutating" cost=2 idempotent=true tenant_required=true
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64) priority:int(1..5)?
/// @bloodworker.returns status=200 outcome="ok" schema="outcome:enum(ok) request_id:str(1..64)"
/// @bloodworker.returns status=409 outcome="denied" schema="outcome:enum(denied) request_id:str(1..64)"
/// @bloodworker.returns status=429 outcome="throttled" schema="outcome:enum(throttled) request_id:str(1..64)"
pub fn handle_reserve_v2(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"outcome\\":\\"ok\\",\\"request_id\\":\\"r1\\"}")
}
`;

    // V1: original reserve
    const v1 = compileFabricGraph({
      fabricSource: v1FabricSrc,
      serviceSources: baseServiceSources(),
    });
    assert.equal(v1.ok, true);

    // V2a (Expand callee): resource exports BOTH reserve and reserve_v2 (+ optional priority? on reserve); coordinator still calls resource.reserve
    const v2aResourceSrc =
      RESOURCE_SERVICE_SRC.replace(
        "/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64)\n/// @bloodworker.returns status=200 outcome=\"ok\" schema=\"outcome:enum(ok) request_id:str(1..64)\"\n/// @bloodworker.returns status=409 outcome=\"denied\" schema=\"outcome:enum(denied) request_id:str(1..64)\"\npub fn handle_reserve",
        "/// @bloodworker.validate tenant_id:str(1..64) request_id:str(1..64) priority:int(1..5)?\n/// @bloodworker.returns status=200 outcome=\"ok\" schema=\"outcome:enum(ok) request_id:str(1..64)\"\n/// @bloodworker.returns status=409 outcome=\"denied\" schema=\"outcome:enum(denied) request_id:str(1..64)\"\npub fn handle_reserve"
      ) + reserveV2RouteSnippet;

    const v2a = compileFabricGraph({
      fabricSource: v1FabricSrc,
      serviceSources: {
        ...baseServiceSources(),
        resource: { source: v2aResourceSrc, filePath: "services/resource/service.blood" },
      },
    });
    assert.equal(v2a.ok, true);

    // V2b (Switch caller): resource still exports BOTH reserve and reserve_v2; coordinator switches to resource.reserve_v2
    const v2bFabricSrc = v1FabricSrc.replace(
      'call="resource.reserve" outcomes="ok:held,denied:rejected,unknown:reconciling"',
      'call="resource.reserve_v2" outcomes="ok:held,denied:rejected,throttled:rejected,unknown:reconciling"'
    );
    const v2b = compileFabricGraph({
      fabricSource: v2bFabricSrc,
      serviceSources: {
        ...baseServiceSources(),
        resource: { source: v2aResourceSrc, filePath: "services/resource/service.blood" },
      },
    });
    assert.equal(v2b.ok, true);

    // V3 (Contract callee): resource retires old handle_reserve, keeping reserve_v2
    const v3ResourceSrc =
      RESOURCE_SERVICE_SRC.replace(
        /\/\/\/ @bloodworker\.route POST \/reserve[\s\S]*?pub fn handle_reserve\(_ctx: DrippyCtx\) -> DrippyResp \{[\s\S]*?\n\}\n/,
        ""
      ) + reserveV2RouteSnippet;
    const v3 = compileFabricGraph({
      fabricSource: v2bFabricSrc,
      serviceSources: {
        ...baseServiceSources(),
        resource: { source: v3ResourceSrc, filePath: "services/resource/service.blood" },
      },
    });
    assert.equal(v3.ok, true);

    // Every expand-and-contract bridge step is sequentially compatible in BOTH directions!
    const step1 = checkRolloutCompatibility(v1.graph, v2a.graph);
    assert.equal(step1.ok, true, `Step 1 (V1 -> V2a) failed: ${JSON.stringify(step1.diagnostics)}`);
    assert.equal(step1.requiresMaintenanceFence, false);

    const step2 = checkRolloutCompatibility(v2a.graph, v2b.graph);
    assert.equal(step2.ok, true, `Step 2 (V2a -> V2b) failed: ${JSON.stringify(step2.diagnostics)}`);
    assert.equal(step2.requiresMaintenanceFence, false);

    const step3 = checkRolloutCompatibility(v2b.graph, v3.graph);
    assert.equal(step3.ok, true, `Step 3 (V2b -> V3) failed: ${JSON.stringify(step3.diagnostics)}`);
    assert.equal(step3.requiresMaintenanceFence, false);

    // Direct jump V1 -> V3 without the bridge MUST fail in BOTH directions!
    const directJump = checkRolloutCompatibility(v1.graph, v3.graph);
    assert.equal(directJump.ok, false);
    assert.equal(directJump.requiresMaintenanceFence, true);
    assert.ok(directJump.incompatiblePairs.some((/** @type {any} */ p) => p.direction === "old_caller_new_callee"));
    assert.ok(directJump.incompatiblePairs.some((/** @type {any} */ p) => p.direction === "new_caller_old_callee"));
  });

  test("toPrintedWorkflowSpecs emits runtime/worker/service-do.ts PrintedWorkflowSpec shape", () => {
    const compiled = compileFabricGraph({
      fabricSource: v1FabricSrc,
      serviceSources: baseServiceSources(),
    });
    assert.equal(compiled.ok, true);

    const coordSpecs = toPrintedWorkflowSpecs(compiled.graph, "coordinator");
    assert.equal(coordSpecs.length, 1);
    assert.deepEqual(toPrintedWorkflowSpecs(compiled.graph, "resource"), []);

    const [wf] = coordSpecs;
    assert.equal(wf.id, "allocation");
    assert.equal(wf.service, "coordinator");
    assert.equal(wf.initial, "pending");
    assert.deepEqual(wf.keyFields, ["tenant_id", "request_id"]);
    assert.deepEqual(wf.terminal, ["committed", "released", "rejected"]);
    assert.equal(wf.recovery, "review");
    assert.equal(wf.maxMutatingAttempts, 3);
    assert.equal(wf.maxLookupAttempts, 2);
    assert.equal(wf.transitions.length, 4);

    const reserveTr = wf.transitions.find((t) => t.id === "reserve");
    assert.deepEqual(reserveTr, {
      id: "reserve",
      from: "pending",
      call: "resource.reserve",
      targetService: "resource",
      targetRouteId: "reserve",
      binding: "RESOURCE_SVC",
      method: "POST",
      pathPattern: "/reserve",
      kind: "mutating",
      outcomes: { denied: "rejected", ok: "held", unknown: "reconciling" },
    });

    const lookupTr = wf.transitions.find((t) => t.id === "lookup");
    assert.equal(lookupTr?.kind, "lookup");
    assert.equal(lookupTr?.method, "GET");
    assert.equal(lookupTr?.pathPattern, "/lookup");
  });
});
