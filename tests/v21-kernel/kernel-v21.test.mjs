import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  assertGroundedExternalMutations,
  assertNoForgedTenantConstructs,
  buildMcpToolsObject,
  buildOpenApiObject,
  generateEngineBlood,
  generateTenantSealBlood,
  getMountedFabricRoutes,
} from "../../cli/codegen-blood.mjs";
import {
  generatePythonClient,
  generateTypeScriptClient,
  validateHttpResponseAgainstSpec,
} from "../../cli/codegen-contracts.mjs";
import { buildService, resolveBloodBin } from "../../cli/index.mjs";
import { parseBloodSpec } from "../../cli/parser.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const tmpDirs = [];

function makeTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tmpDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

const METHOD_CODES = { GET: 0, POST: 1, PATCH: 2, DELETE: 3, OPTIONS: 4, PUT: 5 };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodePairs(pairs) {
  if (!pairs || pairs.length === 0) return new Uint8Array(0);
  const chunks = pairs.map(([k, v]) => [encoder.encode(k), encoder.encode(v)]);
  const total = chunks.reduce((acc, [kb, vb]) => acc + 2 + kb.length + 2 + vb.length, 0);
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  let off = 0;
  for (const [kb, vb] of chunks) {
    dv.setUint16(off, kb.length, true);
    off += 2;
    out.set(kb, off);
    off += kb.length;
    dv.setUint16(off, vb.length, true);
    off += 2;
    out.set(vb, off);
    off += vb.length;
  }
  return out;
}

function execWasmRequest(wasmBytes, {
  method = "GET",
  scope = 2,
  flags = 0,
  step = 0,
  remainingBudget = 100,
  reqPath = "/health",
  principal = "test_admin",
  body = "",
  query = [],
  headers = [],
  cookies = [],
} = {}) {
  const mod = new WebAssembly.Module(wasmBytes);
  const inst = new WebAssembly.Instance(mod, {});
  const ex = inst.exports;
  if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();

  const pathBytes = encoder.encode(reqPath);
  const qBytes = encodePairs(query);
  const hBytes = encodePairs(headers);
  const cBytes = encodePairs(cookies);
  const prBytes = encoder.encode(principal);
  const bBytes = encoder.encode(body);

  const totalIn =
    24 + pathBytes.length + qBytes.length + hBytes.length + cBytes.length + prBytes.length + bBytes.length;
  const inBuf = new Uint8Array(totalIn);
  const dv = new DataView(inBuf.buffer);
  inBuf[0] = METHOD_CODES[method] ?? 0;
  inBuf[1] = scope;
  inBuf[2] = flags;
  inBuf[3] = step;
  dv.setUint32(4, remainingBudget, true);
  dv.setUint16(8, pathBytes.length, true);
  dv.setUint16(10, qBytes.length, true);
  dv.setUint16(12, hBytes.length, true);
  dv.setUint16(14, cBytes.length, true);
  dv.setUint32(16, prBytes.length, true);
  dv.setUint32(20, bBytes.length, true);

  let off = 24;
  for (const seg of [pathBytes, qBytes, hBytes, cBytes, prBytes, bBytes]) {
    inBuf.set(seg, off);
    off += seg.length;
  }

  const outCap = 65536;
  const inPtr = ex.blood_alloc(totalIn, 16) >>> 0;
  const outPtr = ex.blood_alloc(outCap, 16) >>> 0;
  try {
    new Uint8Array(ex.memory.buffer, inPtr, totalIn).set(inBuf);
    const written = ex.bw_exec(inPtr, totalIn, outPtr, outCap);
    assert.ok(written >= 16, `bw_exec returned ${written}, expected >= 16`);
    const outView = new Uint8Array(ex.memory.buffer, outPtr, written);
    const odv = new DataView(outView.buffer, outView.byteOffset, outView.byteLength);
    const status = odv.getUint16(0, true);
    const ctCode = outView[2];
    const respFlags = outView[3];
    const bodyLen = odv.getUint32(12, true);
    const respBody = decoder.decode(outView.slice(16, 16 + bodyLen));
    let json = null;
    try {
      json = JSON.parse(respBody);
    } catch {}
    return { status, ctCode, flags: respFlags, body: respBody, json };
  } finally {
    ex.blood_free(inPtr, totalIn);
    ex.blood_free(outPtr, outCap);
  }
}

function callServicePolicyPlan(wasmBytes, {
  step = 0,
  scope = 2,
  flags = 0,
  allowedCaps = 0xffff,
  shard = "acme",
  schemaObj,
  effects,
}) {
  const mod = new WebAssembly.Module(wasmBytes);
  const inst = new WebAssembly.Instance(mod, {});
  const ex = inst.exports;
  if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();

  const shardBytes = encoder.encode(shard);
  const schemaBytes = encoder.encode(JSON.stringify(schemaObj));
  const batchBytes = encoder.encode(JSON.stringify(effects));
  const frame = new Uint8Array(27 + shardBytes.length + schemaBytes.length + batchBytes.length);
  const dv = new DataView(frame.buffer);
  frame[0] = 1; // POLICY_ABI_VERSION
  frame[1] = 2; // plan_sql_and_caps
  frame[2] = step & 0xff;
  frame[3] = scope & 0xff;
  frame[4] = flags & 0xff;
  dv.setUint32(5, allowedCaps >>> 0, true);
  dv.setUint32(9, 12345, true);
  dv.setUint32(13, 67890, true);
  dv.setUint16(17, shardBytes.length, true);
  frame.set(shardBytes, 19);
  const schemaOff = 19 + shardBytes.length;
  dv.setUint32(schemaOff, schemaBytes.length, true);
  frame.set(schemaBytes, schemaOff + 4);
  const batchOff = schemaOff + 4 + schemaBytes.length;
  dv.setUint32(batchOff, batchBytes.length, true);
  frame.set(batchBytes, batchOff + 4);

  const outCap = 32768;
  const inPtr = ex.blood_alloc(frame.length, 16) >>> 0;
  const outPtr = ex.blood_alloc(outCap, 16) >>> 0;
  try {
    new Uint8Array(ex.memory.buffer, inPtr, frame.length).set(frame);
    const written = ex.bw_service_policy(inPtr, frame.length, outPtr, outCap);
    assert.ok(written >= 8, `bw_service_policy returned ${written}, expected >= 8`);
    const outView = new Uint8Array(ex.memory.buffer, outPtr, written);
    const odv = new DataView(outView.buffer, outView.byteOffset, outView.byteLength);
    const outcome = outView[1];
    const status = odv.getUint16(2, true);
    const plen = odv.getUint32(4, true);
    const payload = decoder.decode(outView.slice(8, 8 + plen));
    let json = null;
    try {
      json = JSON.parse(payload);
    } catch {}
    return { outcome, status, payload, json };
  } finally {
    ex.blood_free(inPtr, frame.length);
    ex.blood_free(outPtr, outCap);
  }
}

function runBloodCheck(bloodPkgDir) {
  const bloodBin = resolveBloodBin();
  const res = spawnSync(bloodBin, ["--json", "check"], { cwd: bloodPkgDir, encoding: "utf8" });
  const parsed = JSON.parse(res.stdout || "{}");
  return { status: res.status, parsed };
}

const HF01_SERVICE_SRC = `namespace hf01_typed_resp

// @bloodworker.service name="hf01-typed-resp" version="2.1.0" description="Closed Blood response enum test" profile="verified" cors="*"

/// @bloodworker.route POST /v1/orders summary="Create order using closed typed response enum" tier="mutating" cost=1
/// @bloodworker.validate title:str(1..64)
/// @bloodworker.example {"title":"widget"}
/// @bloodworker.returns status=201 schema="qty:int(1..6) title:str(1..64) state:enum(confirmed|pending) ok:bool note:str(1..32)|null" description="Created"
/// @bloodworker.returns status=409 schema="error:str(1..64)" description="Conflict"
pub fn handle_create_order(ctx: BwCtx) -> BwResp {
    let title_raw = bw_json_str(ctx.body, "title") ?? "widget"
    if title_raw == "conflict" {
        let .Some(err_s) = route_0_s409_error_str("out_of_stock") else {
            return bw_json(500u16, "{\\"error\\":\\"ctor\\"}")
        }
        return bw_emit_route_0_response(.Status409(Route0Status409Body { error: err_s }))
    }
    let .Some(qty_r) = route_0_s201_qty_int(2i64) else {
        return bw_json(500u16, "{\\"error\\":\\"qty\\"}")
    }
    let .Some(title_r) = route_0_s201_title_str(title_raw) else {
        return bw_json(500u16, "{\\"error\\":\\"title\\"}")
    }
    let note_opt: Option<Route0S201_note_Str> = if title_raw == "with-note" {
        route_0_s201_note_str("line1\\n\\"quoted\\"")
    } else {
        .None
    }
    bw_emit_route_0_response(.Status201(Route0Status201Body {
        qty: qty_r,
        title: title_r,
        state: .Confirmed,
        ok: true,
        note: note_opt,
    }))
}

/// @bloodworker.route GET /v1/empty-json summary="Verified JSON route with no fields" tier="read_only" cost=1
/// @bloodworker.returns status=200 content_type="application/json" description="Arbitrary valid JSON"
pub fn handle_empty_json(ctx: BwCtx) -> BwResp {
    let mode = ctx.query_param("mode") ?? "ok"
    if mode == "bad-json" {
        return bw_json(200u16, "{broken")
    }
    if mode == "bypass-251" {
        return BwResp {
            status: 200u16,
            content_type_code: 251u8,
            body: "raw-binary-attempt",
            cache_code: 0u8,
            self_healing: false,
        }
    }
    bw_json(200u16, "{\\"ok\\":true}")
}

/// @bloodworker.route GET /v1/no-content summary="Verified 204 route" tier="read_only" cost=1
/// @bloodworker.returns status=204 content_type="application/json" description="No content"
pub fn handle_no_content(_ctx: BwCtx) -> BwResp {
    bw_json(204u16, "")
}

/// @bloodworker.route POST /v1/items/{id} summary="MCP arg stripping test" tier="mutating" cost=1
/// @bloodworker.extract path:id query:fmt header:X-Mode
/// @bloodworker.validate title:str(1..64)
/// @bloodworker.example {"title":"hello"}
/// @bloodworker.returns status=200 schema="id:str(1..64) fmt:str(0..16) mode:str(0..16) title:str(1..64)"
pub fn handle_item(ctx: BwCtx) -> BwResp {
    let id = ctx.path_param("id") ?? ""
    let fmt = ctx.query_param("fmt") ?? ""
    let mode = ctx.header("x-mode") ?? ""
    let title = bw_json_str(ctx.body, "title") ?? ""
    bw_json(200u16, "{\\"id\\":\\"\${bw_json_escape(id)}\\",\\"fmt\\":\\"\${bw_json_escape(fmt)}\\",\\"mode\\":\\"\${bw_json_escape(mode)}\\",\\"title\\":\\"\${bw_json_escape(title)}\\"}")
}
`;

describe("HF-01: Closed Blood response enums & refinement constructors", () => {
  let svcDir;
  let buildRes;
  let wasmBytes;

  test("compiles verified handler using Route0Response + refinement constructors with 0 check/lint diagnostics", () => {
    svcDir = makeTmpDir("bloodworker-v21-hf01-");
    fs.writeFileSync(path.join(svcDir, "service.blood"), HF01_SERVICE_SRC);
    buildRes = buildService(svcDir, { release: true, fast: false });
    wasmBytes = fs.readFileSync(buildRes.wasmOutPath);

    assert.equal(buildRes.withinWasmBudget, true, `WASM gzip ${buildRes.wasmGzipBytes} exceeded ${buildRes.wasmBudgetBytes}`);
    const bloodBin = resolveBloodBin();
    const checkJson = JSON.parse(execFileSync(bloodBin, ["--json", "check"], { cwd: buildRes.bloodPkgDir, encoding: "utf8" }));
    assert.equal(checkJson.ok, true, JSON.stringify(checkJson.diagnostics));
    assert.equal((checkJson.diagnostics || []).length, 0);

    const lintJson = JSON.parse(execFileSync(bloodBin, ["lint", "--json"], { cwd: buildRes.bloodPkgDir, encoding: "utf8" }));
    assert.equal(lintJson.count || 0, 0, JSON.stringify(lintJson));

    // Positive live WASM execution including RFC-8259 JSON escaping
    const ok = execWasmRequest(wasmBytes, {
      method: "POST",
      reqPath: "/v1/orders",
      body: JSON.stringify({ title: "with-note" }),
    });
    assert.equal(ok.status, 201);
    assert.equal(ok.json.qty, 2);
    assert.equal(ok.json.state, "confirmed");
    assert.equal(ok.json.note, 'line1\n"quoted"');

    const conflict = execWasmRequest(wasmBytes, {
      method: "POST",
      reqPath: "/v1/orders",
      body: JSON.stringify({ title: "conflict" }),
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error, "out_of_stock");

    // Refinement constructors reject out-of-range int and empty string via blood test
    const extraTest = `namespace hf01_typed_resp
test "refinement constructors reject out-of-range int and empty str" {
    assert route_0_s201_qty_int(0i64) is .None
    assert route_0_s201_qty_int(7i64) is .None
    assert route_0_s201_qty_int(1i64) is .Some(_)
    assert route_0_s201_qty_int(6i64) is .Some(_)
    assert route_0_s201_title_str("") is .None
    assert route_0_s201_title_str("ok") is .Some(_)
}
`;
    fs.writeFileSync(path.join(buildRes.bloodPkgDir, "hf01_refinement_test.blood"), extraTest);
    const testOut = execFileSync(bloodBin, ["test"], { cwd: buildRes.bloodPkgDir, encoding: "utf8" });
    assert.match(testOut, /failed=0/, testOut);
  });

  test("blood check rejects wrong status, wrong scalar type, wrong enum variant, and missing field", () => {
    const cases = [
      {
        name: "wrong-status",
        fnBody: `bw_emit_route_0_response(.Status202(Route0Status409Body { error: route_0_s409_error_str("x") ?? "" }))`,
      },
      {
        name: "wrong-scalar-type",
        fnBody: `let _bad = route_0_s201_qty_int("2")`,
      },
      {
        name: "raw-unrefined-int",
        fnBody: `Route0Status201Body { qty: 99i64, title: route_0_s201_title_str("a") ?? (return), state: .Confirmed, ok: true, note: .None }`,
      },
      {
        name: "missing-field",
        fnBody: `let _b = Route0Status409Body {}`,
      },
      {
        name: "wrong-enum-variant",
        fnBody: `let _e: Route0S201_state_Enum = .Cancelled`,
      },
    ];

    for (const c of cases) {
      const probeDir = makeTmpDir(`bloodworker-v21-neg-${c.name}-`);
      for (const f of fs.readdirSync(buildRes.bloodPkgDir)) {
        if (f.endsWith(".blood") || f === "package.lock") {
          fs.copyFileSync(path.join(buildRes.bloodPkgDir, f), path.join(probeDir, f));
        }
      }
      fs.writeFileSync(
        path.join(probeDir, "neg_probe.blood"),
        `namespace hf01_typed_resp\npub fn __neg_probe() {\n    ${c.fnBody}\n}\n`
      );
      const { status, parsed } = runBloodCheck(probeDir);
      assert.notEqual(status, 0, `${c.name}: expected blood check failure`);
      assert.equal(parsed.ok, false, `${c.name}: expected parsed.ok === false`);
    }
  });

  test("OpenAPI 3.1, TypeScript, and Python TypedDict stay consistent with Route0Response", () => {
    const spec = parseBloodSpec(HF01_SERVICE_SRC, "service.blood", "/tmp");
    const oa = buildOpenApiObject(spec);
    assert.deepEqual(Object.keys(oa.paths["/v1/orders"].post.responses["201"].content["application/json"].schema.properties).sort(), [
      "note",
      "ok",
      "qty",
      "state",
      "title",
    ]);
    const ts = generateTypeScriptClient(spec);
    assert.match(ts, /export interface CreateOrderStatus201Output/);
    assert.match(ts, /export interface CreateOrderStatus409Output/);
    assert.match(ts, /export type CreateOrderOutput = CreateOrderStatus201Output \| CreateOrderStatus409Output;/);
    const py = generatePythonClient(spec);
    assert.match(py, /class CreateOrderStatus201Output\(TypedDict\):/);
    assert.match(py, /class CreateOrderStatus409Output\(TypedDict\):/);
    assert.match(py, /CreateOrderOutput = CreateOrderStatus201Output \| CreateOrderStatus409Output/);
  });

  test("duplicate status with distinct mediaTypes emits unique variants across Blood, TS, and Python", () => {
    const baseSrc = `namespace dup_status
// @bloodworker.service name="dup-status" version="1.0.0" profile="verified"
/// @bloodworker.route GET /v1/doc summary="Dual representation" tier="read_only" cost=1
/// @bloodworker.returns status=200 content_type="application/json" schema="id:str(1..32)"
pub fn handle_doc(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"id\\":\\"1\\"}")
}
`;
    const spec = parseBloodSpec(baseSrc, "service.blood", "/tmp");
    // Synthesize a second same-status branch to exercise codegen disambiguation directly
    spec.routes[0].returns.push({
      status: 200,
      contentType: "application/vnd.custom+json",
      extra: "deny",
      fields: [
        { field: "id", kind: "str", min: 1, max: 32, bounded: true, optional: false, nullable: false },
        { field: "extra", kind: "bool", optional: false, nullable: false },
      ],
    });
    const engine = generateEngineBlood(spec);
    assert.match(engine, /pub enum Route0Response \{\s*Status200_0\(Route0Status200_0Body\)\s*Status200_1\(Route0Status200_1Body\)/);
    const ts = generateTypeScriptClient(spec);
    assert.match(ts, /DocStatus200_0Output/);
    assert.match(ts, /DocStatus200_1Output/);
    const py = generatePythonClient(spec);
    assert.match(py, /class DocStatus200_0Output/);
    assert.match(py, /class DocStatus200_1Output/);
  });
});

describe("HF-05: Unforgeable opaque BwTenant token & sub-namespace TenantSeal", () => {
  const TENANT_SRC = `namespace hf05_tenant

// @bloodworker.service name="hf05-tenant" version="2.1.0" description="Tenant token test" profile="verified"
// @bloodworker.table name="notes" scope="shard" shard="tenant_id" owner="tenant" fields="id:str,tenant_id:str,body:str"

/// @bloodworker.route GET /v1/tenant-check summary="Verify minted tenant token" tier="read_only" cost=1
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.returns status=200 schema="minted:bool tenant:str(0..128)"
pub fn handle_tenant_check(ctx: BwCtx) -> BwResp {
    match bw_verified_tenant(ctx) {
        .Some(t) => {
            let _eff = bw_tenant_notes_get(t, "n1")
            bw_json(200u16, "{\\"minted\\":true,\\"tenant\\":\\"\${bw_json_escape(tenant_id(t))}\\"}")
        }
        .None => bw_json(200u16, "{\\"minted\\":false,\\"tenant\\":\\"\\"}")
    }
}
`;

  test("mints ONLY from verified org/RPC headers and rejects query_param, body, and anonymous org_id", () => {
    const dir = makeTmpDir("bloodworker-v21-hf05-");
    fs.writeFileSync(path.join(dir, "service.blood"), TENANT_SRC);
    const built = buildService(dir, { release: true, fast: false });
    const wasm = fs.readFileSync(built.wasmOutPath);

    // Control 1: authenticated org_id
    const okOrg = execWasmRequest(wasm, {
      reqPath: "/v1/tenant-check",
      headers: [
        ["x-bloodworker-org-id", "org_acme"],
        ["x-bloodworker-auth-source", "jwt"],
      ],
    });
    assert.deepEqual(okOrg.json, { minted: true, tenant: "org_acme" });

    // Control 2: trusted RPC tenant header
    const okRpc = execWasmRequest(wasm, {
      reqPath: "/v1/tenant-check",
      headers: [["x-bloodworker-rpc-tenant-id", "rpc_tenant_9"]],
    });
    assert.deepEqual(okRpc.json, { minted: true, tenant: "rpc_tenant_9" });

    // Negative 1: query_param never mints
    const negQuery = execWasmRequest(wasm, {
      reqPath: "/v1/tenant-check",
      query: [["tenant_id", "evil_query"]],
    });
    assert.deepEqual(negQuery.json, { minted: false, tenant: "" });

    // Negative 2: body never mints
    const negBody = execWasmRequest(wasm, {
      reqPath: "/v1/tenant-check",
      body: JSON.stringify({ tenant_id: "evil_body" }),
    });
    assert.deepEqual(negBody.json, { minted: false, tenant: "" });

    // Negative 3: org_id with anonymous auth_source never mints
    const negAnon = execWasmRequest(wasm, {
      reqPath: "/v1/tenant-check",
      headers: [
        ["x-bloodworker-org-id", "org_spoof"],
        ["x-bloodworker-auth-source", "anonymous"],
      ],
    });
    assert.deepEqual(negAnon.json, { minted: false, tenant: "" });

    // Negative 4: control char / whitespace rejected
    const negBad = execWasmRequest(wasm, {
      reqPath: "/v1/tenant-check",
      headers: [["x-bloodworker-rpc-tenant-id", "bad tenant"]],
    });
    assert.deepEqual(negBad.json, { minted: false, tenant: "" });

    // Negative 4b (Round 4 anchor-judge_12): sentinel 'global' and '*' rejected
    const negGlobal = execWasmRequest(wasm, {
      reqPath: "/v1/tenant-check",
      headers: [["x-bloodworker-rpc-tenant-id", "global"]],
    });
    assert.deepEqual(negGlobal.json, { minted: false, tenant: "" });
    const negStar = execWasmRequest(wasm, {
      reqPath: "/v1/tenant-check",
      headers: [["x-bloodworker-rpc-tenant-id", "*"]],
    });
    assert.deepEqual(negStar.json, { minted: false, tenant: "" });

    // Control 3 (Round 4 anchor-judge_12): internal host-injected x-bloodworker-verified-tenant accepted
    const okVerifiedHdr = execWasmRequest(wasm, {
      reqPath: "/v1/tenant-check",
      headers: [
        ["x-bloodworker-verified-tenant", "tenant_acme"],
        ["x-bloodworker-auth-source", "api_key"],
      ],
    });
    assert.deepEqual(okVerifiedHdr.json, { minted: true, tenant: "tenant_acme" });

    // Negative 5: raw str passed to bw_tenant_notes_get fails blood check
    const negStrDir = makeTmpDir("bloodworker-v21-hf05-str-");
    for (const f of fs.readdirSync(built.bloodPkgDir)) {
      if (f.endsWith(".blood") || f === "package.lock") {
        fs.copyFileSync(path.join(built.bloodPkgDir, f), path.join(negStrDir, f));
      }
    }
    fs.writeFileSync(
      path.join(negStrDir, "neg_raw_str.blood"),
      `namespace hf05_tenant\npub fn __neg_raw_str() -> BwEffect {\n    bw_tenant_notes_get("evil", "n1")\n}\n`
    );
    const { status, parsed } = runBloodCheck(negStrDir);
    assert.notEqual(status, 0);
    assert.equal(parsed.ok, false);
  });

  test("generateTenantSealBlood enforces sub-namespace priv seal via blood check privacy_violation", () => {
    const spec = parseBloodSpec(TENANT_SRC, "service.blood", "/tmp");
    const sealBlood = generateTenantSealBlood(spec);
    assert.match(sealBlood, /namespace hf05_tenant\.__bw_tenant_cap/);
    assert.match(sealBlood, /priv _sealed: u8/);

    const probeDir = makeTmpDir("bloodworker-v21-seal-");
    fs.writeFileSync(path.join(probeDir, "package.blood"), `Package { name: "hf05_tenant"\n version: "0.1.0" }\n`);
    fs.writeFileSync(path.join(probeDir, "bw_tenant_seal.blood"), sealBlood);
    fs.writeFileSync(
      path.join(probeDir, "main.blood"),
      `namespace hf05_tenant\npub fn forge() -> hf05_tenant.__bw_tenant_cap.TenantSeal {\n    hf05_tenant.__bw_tenant_cap.TenantSeal { _sealed: 1u8 }\n}\n`
    );
    const { status, parsed } = runBloodCheck(probeDir);
    assert.notEqual(status, 0);
    assert.equal(parsed.ok, false);
    assert.match((parsed.diagnostics || []).join("\n"), /privacy_violation/);
  });

  test("pre-compile source scan rejects forged BwTenant / TenantSeal / __bw_mint_seal and raw query/body tenant keys", () => {
    const forgedCases = [
      `BwTenant { id: "evil", principal: "x", scope: .Admin }`,
      `TenantSeal { _sealed: 1u8 }`,
      `__bw_tenant_cap.__bw_mint_seal()`,
      `__bw_mint_seal()`,
    ];
    for (const snippet of forgedCases) {
      const badSrc = `namespace bad_forge
// @bloodworker.service name="bad-forge" version="1.0.0" profile="verified"
/// @bloodworker.route GET /health summary="Health" tier="read_only" cost=1
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    let _x = ${snippet}
    bw_json(200u16, "{\\"ok\\":true}")
}
`;
      const spec = parseBloodSpec(badSrc, "service.blood", "/tmp");
      assert.throws(() => assertNoForgedTenantConstructs(spec, badSrc), /TENANT_TOKEN_FORGED/);
    }

    // Also prove buildService reads real filePath from disk and rejects forged token!
    const forgeDir = makeTmpDir("bloodworker-v21-forge-disk-");
    fs.writeFileSync(
      path.join(forgeDir, "service.blood"),
      `namespace disk_forge
// @bloodworker.service name="disk-forge" version="1.0.0" profile="verified"
/// @bloodworker.route GET /health summary="Health" tier="read_only" cost=1
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    let _x = BwTenant { id: "evil", principal: "x", scope: .Admin }
    bw_json(200u16, "{\\"ok\\":true}")
}
`
    );
    assert.throws(() => buildService(forgeDir, { release: false, fast: true }), /TENANT_TOKEN_FORGED/);

    const rawHelperSrc = `namespace bad_tkey
// @bloodworker.service name="bad-tkey" version="1.0.0" profile="verified"
// @bloodworker.table name="notes" scope="shard" shard="tenant_id" owner="tenant" fields="id:str,tenant_id:str"
/// @bloodworker.route GET /v1/notes summary="List" tier="read_only" cost=1
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_notes(ctx: BwCtx) -> BwResp {
    let _e = bw_tenant_notes_get(ctx.query_param("tenant_id") ?? "", "1")
    bw_json(200u16, "{\\"ok\\":true}")
}
`;
    assert.throws(
      () => assertNoForgedTenantConstructs(parseBloodSpec(rawHelperSrc, "service.blood", "/tmp"), rawHelperSrc),
      /UNVERIFIED_TENANT_KEY/
    );

    const rawDbInterpSrc = `namespace bad_db_interp
// @bloodworker.service name="bad-db-interp" version="1.0.0" profile="verified"
// @bloodworker.table name="notes" scope="shard" shard="tenant_id" owner="tenant" fields="id:str,tenant_id:str"
/// @bloodworker.route POST /v1/notes summary="Insert" tier="mutating" cost=1
/// @bloodworker.needs cf.Tenant cf.Db
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_notes(ctx: BwCtx) -> BwResp {
    let _e = bw_db_insert("notes", "{\\"tenant_id\\":\\"\${bw_json_str(ctx.body, \\"tenant_id\\") ?? \\"\\"}\\"}")
    bw_json(200u16, "{\\"ok\\":true}")
}
`;
    assert.throws(
      () => assertNoForgedTenantConstructs(parseBloodSpec(rawDbInterpSrc, "service.blood", "/tmp"), rawDbInterpSrc),
      /UNVERIFIED_TENANT_KEY/
    );
  });
});

describe("HF-07: Intent Before External Mutation (static + dynamic op=2)", () => {
  const SCHEMA_OBJ = {
    tables: [
      {
        name: "orders",
        scope: "shard",
        shardKey: "tenant_id",
        columns: [
          { name: "id", type: "str" },
          { name: "tenant_id", type: "str" },
          { name: "title", type: "str" },
        ],
      },
    ],
    bindings: [{ kind: "queue", name: "JOBS_Q" }],
    serviceDeps: [{ service: "billing", binding: "BILLING_SVC" }],
  };

  test("static check rejects ungrounded step-0 queue/rpc mutations and allows grounded/opted-out/legacy", () => {
    const ungroundedQueue = `namespace uq
// @bloodworker.service name="uq" version="1.0.0" profile="verified"
// @bloodworker.binding kind="queue" name="JOBS_Q"
/// @bloodworker.route POST /v1/jobs summary="Enqueue" tier="mutating" cost=1
/// @bloodworker.needs cf.Queue
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_job(_ctx: BwCtx) -> BwResp {
    bw_await(bw_queue_send("JOBS_Q", "{\\"a\\":1}"))
}
`;
    assert.throws(
      () => assertGroundedExternalMutations(parseBloodSpec(ungroundedQueue, "service.blood", "/tmp"), ungroundedQueue),
      /TRAMPOLINE_UNGROUNDED_MUTATION/
    );

    const ungroundedRpc = `namespace ur
// @bloodworker.service name="ur" version="1.0.0" profile="verified"
// @bloodworker.use service="billing" binding="BILLING_SVC"
/// @bloodworker.route POST /v1/charge summary="Charge" tier="mutating" cost=1
/// @bloodworker.needs service.billing
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_charge(_ctx: BwCtx) -> BwResp {
    bw_await(bw_rpc_mutate("BILLING_SVC", "/v1/charge", "{}"))
}
`;
    assert.throws(
      () => assertGroundedExternalMutations(parseBloodSpec(ungroundedRpc, "service.blood", "/tmp"), ungroundedRpc),
      /TRAMPOLINE_UNGROUNDED_MUTATION/
    );

    const wrongOrderBatch = `namespace wo
// @bloodworker.service name="wo" version="1.0.0" profile="verified"
// @bloodworker.binding kind="queue" name="JOBS_Q"
// @bloodworker.table name="orders" scope="global" fields="id:str"
/// @bloodworker.route POST /v1/jobs summary="Bad order" tier="mutating" cost=1
/// @bloodworker.needs cf.Db cf.Queue
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_job(_ctx: BwCtx) -> BwResp {
    bw_await_all([
        bw_queue_send("JOBS_Q", "{}"),
        bw_outbox_enqueue("DB", "job.created", "{}"),
    ])
}
`;
    assert.throws(
      () => assertGroundedExternalMutations(parseBloodSpec(wrongOrderBatch, "service.blood", "/tmp"), wrongOrderBatch),
      /TRAMPOLINE_UNGROUNDED_MUTATION/
    );

    // Control 1: local write before external mutation in bw_await_all
    const goodBatch = `namespace gb
// @bloodworker.service name="gb" version="1.0.0" profile="verified"
// @bloodworker.binding kind="queue" name="JOBS_Q"
// @bloodworker.table name="orders" scope="global" fields="id:str"
/// @bloodworker.route POST /v1/jobs summary="Good order" tier="mutating" cost=1
/// @bloodworker.needs cf.Db cf.Queue
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_job(_ctx: BwCtx) -> BwResp {
    bw_await_all([
        bw_outbox_enqueue("DB", "job.created", "{}"),
        bw_queue_send("JOBS_Q", "{}"),
    ])
}
`;
    assert.doesNotThrow(() => assertGroundedExternalMutations(parseBloodSpec(goodBatch, "service.blood", "/tmp"), goodBatch));

    // Control 2: multi-step local write on step 0, queue send on step 1
    const goodTwoStep = `namespace g2
// @bloodworker.service name="g2" version="1.0.0" profile="verified"
// @bloodworker.binding kind="queue" name="JOBS_Q"
// @bloodworker.table name="orders" scope="global" fields="id:str"
/// @bloodworker.route POST /v1/jobs summary="Two step" tier="mutating" cost=1
/// @bloodworker.needs cf.Db cf.Queue
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_job(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        return bw_await(bw_db_insert("orders", "{\\"id\\":\\"1\\"}"))
    }
    bw_await(bw_queue_send("JOBS_Q", "{}"))
}
`;
    assert.doesNotThrow(() => assertGroundedExternalMutations(parseBloodSpec(goodTwoStep, "service.blood", "/tmp"), goodTwoStep));

    // Control 3: @bloodworker.ungrounded_ok opts out cleanly
    const optedOut = `namespace oo
// @bloodworker.service name="oo" version="1.0.0" profile="verified"
// @bloodworker.binding kind="queue" name="JOBS_Q"
/// @bloodworker.route POST /v1/jobs summary="Opt out" tier="mutating" cost=1
/// @bloodworker.ungrounded_ok reason="Idempotent fire-and-forget telemetry ping"
/// @bloodworker.needs cf.Queue
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_job(_ctx: BwCtx) -> BwResp {
    bw_await(bw_queue_send("JOBS_Q", "{}"))
}
`;
    assert.doesNotThrow(() => assertGroundedExternalMutations(parseBloodSpec(optedOut, "service.blood", "/tmp"), optedOut));

    // Control 4: draft/legacy profile not blocked statically
    const legacyQueue = ungroundedQueue.replace('profile="verified"', 'profile="draft"');
    assert.doesNotThrow(() => assertGroundedExternalMutations(parseBloodSpec(legacyQueue, "service.blood", "/tmp"), legacyQueue));
  });

  test("dynamic eval_service_policy op=2 enforces TRAMPOLINE_UNGROUNDED_MUTATION via flag bits 16/32/64", () => {
    const dir = makeTmpDir("bloodworker-v21-hf07-");
    const policySvc = `namespace hf07_policy
// @bloodworker.service name="hf07-policy" version="2.1.0" profile="verified"
// @bloodworker.table name="orders" scope="shard" shard="tenant_id" owner="tenant" fields="id:str,tenant_id:str,title:str"
// @bloodworker.binding kind="queue" name="JOBS_Q"
// @bloodworker.use service="billing" binding="BILLING_SVC"
/// @bloodworker.route POST /v1/orders summary="Create" tier="mutating" cost=1
/// @bloodworker.ungrounded_ok reason="Policy kernel test harness"
/// @bloodworker.needs cf.Db cf.Queue service.billing
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_orders(_ctx: BwCtx) -> BwResp {
    bw_await(bw_queue_send("JOBS_Q", "{}"))
}
`;
    fs.writeFileSync(path.join(dir, "service.blood"), policySvc);
    const built = buildService(dir, { release: true, fast: false });
    const wasm = fs.readFileSync(built.wasmOutPath);

    const queueEff = { domain: 6, opcode: 2, binding: "JOBS_Q", payload: { message: { id: "1" } } };
    const rpcMutEff = { domain: 9, opcode: 2, binding: "BILLING_SVC", payload: { action: "/charge", args: {} } };
    const rpcReadEff = { domain: 9, opcode: 1, binding: "BILLING_SVC", payload: { action: "/status", args: {} } };
    const dbWriteEff = { domain: 1, opcode: 2, binding: "orders", payload: { op: "insert", row: { id: "o1", tenant_id: "acme", title: "hi" } } };

    // Denied: verified, step=0, no ungrounded_ok, no prior local write -> queue send
    const d1 = callServicePolicyPlan(wasm, { step: 0, flags: 16, schemaObj: SCHEMA_OBJ, effects: [queueEff] });
    assert.equal(d1.outcome, 2);
    assert.equal(d1.status, 403);
    assert.equal(d1.json?.code, "TRAMPOLINE_UNGROUNDED_MUTATION");

    // Denied: verified, step=0, no ungrounded_ok, no prior local write -> rpc mutate
    const d2 = callServicePolicyPlan(wasm, { step: 0, flags: 16, schemaObj: SCHEMA_OBJ, effects: [rpcMutEff] });
    assert.equal(d2.outcome, 2);
    assert.equal(d2.status, 403);
    assert.equal(d2.json?.code, "TRAMPOLINE_UNGROUNDED_MUTATION");

    // Denied: verified, step=0, wrong batch order [queue_send, db_insert]
    const d3 = callServicePolicyPlan(wasm, { step: 0, flags: 16, schemaObj: SCHEMA_OBJ, effects: [queueEff, dbWriteEff] });
    assert.equal(d3.outcome, 2);
    assert.equal(d3.status, 403);
    assert.equal(d3.json?.code, "TRAMPOLINE_UNGROUNDED_MUTATION");

    // Allowed: RPC read at step=0 in verified profile
    const aRead = callServicePolicyPlan(wasm, { step: 0, flags: 16, schemaObj: SCHEMA_OBJ, effects: [rpcReadEff] });
    assert.equal(aRead.outcome, 1);

    // Allowed: batch [db_insert, queue_send] at step=0
    const aBatch = callServicePolicyPlan(wasm, { step: 0, flags: 16, schemaObj: SCHEMA_OBJ, effects: [dbWriteEff, queueEff] });
    assert.equal(aBatch.outcome, 1);

    // Allowed: ungrounded_ok (bit 32)
    const aOpt = callServicePolicyPlan(wasm, { step: 0, flags: 16 | 32, schemaObj: SCHEMA_OBJ, effects: [queueEff] });
    assert.equal(aOpt.outcome, 1);

    // Allowed: has_prior_local_write (bit 64)
    const aPrior = callServicePolicyPlan(wasm, { step: 0, flags: 16 | 64, schemaObj: SCHEMA_OBJ, effects: [queueEff] });
    assert.equal(aPrior.outcome, 1);

    // Allowed: step=1 (post-step-0)
    const aStep1 = callServicePolicyPlan(wasm, { step: 1, flags: 16, schemaObj: SCHEMA_OBJ, effects: [queueEff] });
    assert.equal(aStep1.outcome, 1);

    // Allowed: non-verified legacy caller (flags=0)
    const aLegacy = callServicePolicyPlan(wasm, { step: 0, flags: 0, schemaObj: SCHEMA_OBJ, effects: [queueEff] });
    assert.equal(aLegacy.outcome, 1);
  });
});

describe("Round 1 protocol-interop & Anchor #8 fixes", () => {
  test("buildMcpToolsObject excludes un-dispatched mounted fabric routes while OpenAPI keeps them", () => {
    const fabricSrc = `namespace mounted_check
// @bloodworker.service name="mounted-check" version="1.0.0" profile="draft"
// @bloodworker.state key="tenant_id"
// @bloodworker.pubsub key="room_id" resumable=true
/// @bloodworker.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"ok\\":true}")
}
`;
    const spec = parseBloodSpec(fabricSrc, "service.blood", "/tmp");
    const mounted = getMountedFabricRoutes(spec);
    assert.ok(mounted.length > 0, "Expected mounted fabric routes");

    const oa = buildOpenApiObject(spec);
    assert.ok(oa.paths["/v1/state/{ns}/kv/{key}"], "OpenAPI should still include mounted fabric routes");

    const mcp = buildMcpToolsObject(spec);
    assert.deepEqual(
      mcp.tools.map((t) => t.name),
      ["mounted_check_health"],
      "MCP tools/list must exclude un-dispatched mounted fabric routes"
    );
  });

  test("MCP strips path/query/header keys, returns 202 for ALL notifications, 405 emits Allow, and validator blocks 251/invalid-JSON bypasses", () => {
    const dir = makeTmpDir("bloodworker-v21-interop-");
    fs.writeFileSync(path.join(dir, "service.blood"), HF01_SERVICE_SRC);
    const built = buildService(dir, { release: true, fast: false });
    const wasm = fs.readFileSync(built.wasmOutPath);

    // 1. MCP tools/call strips path/query/header args so validator doesn't emit unknown_field_typo
    const mcpCall = execWasmRequest(wasm, {
      method: "POST",
      reqPath: "/mcp",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "hf01_typed_resp_item",
          arguments: { id: "abc", fmt: "compact", "X-Mode": "fast", title: "hello" },
        },
      }),
    });
    assert.equal(mcpCall.status, 200);
    assert.equal(mcpCall.json?.result?.isError, false, mcpCall.body);
    assert.equal(mcpCall.json?.result?.status, 200);
    assert.deepEqual(JSON.parse(mcpCall.json.result.content[0].text), {
      id: "abc",
      fmt: "compact",
      mode: "fast",
      title: "hello",
    });

    // 2. ALL MCP notifications (no id) return HTTP 202 with empty body
    for (const method of [
      "notifications/initialized",
      "notifications/custom",
      "initialize",
      "tools/list",
      "resources/list",
      "resources/read",
      "nonexistent/method",
    ]) {
      const notif = execWasmRequest(wasm, {
        method: "POST",
        reqPath: "/mcp",
        body: JSON.stringify({ jsonrpc: "2.0", method }),
      });
      assert.equal(notif.status, 202, `Expected 202 for notification '${method}', got ${notif.status}`);
      assert.equal(notif.body, "", `Expected empty body for notification '${method}', got '${notif.body}'`);
    }

    // 3. 405 Method Not Allowed emits top-level Allow metadata
    const m405 = execWasmRequest(wasm, {
      method: "DELETE",
      reqPath: "/v1/orders",
    });
    assert.equal(m405.status, 405);
    assert.equal(m405.json?.code, "METHOD_NOT_ALLOWED");
    assert.equal(m405.json?.allow, "POST");
    assert.equal(m405.json?.headers?.Allow, "POST");

    // 4. Response validator ALWAYS runs even when ct_code == 251 on non-binary route
    const bypass251 = execWasmRequest(wasm, {
      method: "GET",
      reqPath: "/v1/empty-json",
      query: [["mode", "bypass-251"]],
    });
    assert.equal(bypass251.status, 500);
    assert.equal(bypass251.flags & 32, 32);
    assert.equal(bypass251.json?.code, "RESPONSE_CONTRACT_VIOLATION");
    assert.equal(bypass251.json?.issues?.[0]?.code, "content_type_mismatch");

    // 5. Verified JSON route with fields.length === 0 rejects invalid JSON syntax
    const badJson = execWasmRequest(wasm, {
      method: "GET",
      reqPath: "/v1/empty-json",
      query: [["mode", "bad-json"]],
    });
    assert.equal(badJson.status, 500);
    assert.equal(badJson.flags & 32, 32);
    assert.equal(badJson.json?.code, "RESPONSE_CONTRACT_VIOLATION");
    assert.equal(badJson.json?.issues?.[0]?.code, "invalid_json");

    // 6. JS validateHttpResponseAgainstSpec matches WASM parity for fields.length === 0 invalid JSON & 204
    const spec = parseBloodSpec(HF01_SERVICE_SRC, "service.blood", "/tmp");
    const emptyRoute = spec.routes.find((r) => r.id === "empty_json");
    const noContentRoute = spec.routes.find((r) => r.id === "no_content");
    assert.equal(
      validateHttpResponseAgainstSpec(emptyRoute, 200, "application/json", "{broken", { profile: "verified" }).ok,
      false
    );
    assert.equal(
      validateHttpResponseAgainstSpec(emptyRoute, 200, "application/json", '{"ok":true}', { profile: "verified" }).ok,
      true
    );
    assert.equal(
      validateHttpResponseAgainstSpec(noContentRoute, 204, "application/json", "", { profile: "verified" }).ok,
      true
    );
    const ncResp = execWasmRequest(wasm, { method: "GET", reqPath: "/v1/no-content" });
    assert.equal(ncResp.status, 204);
  });
});
