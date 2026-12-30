import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildMcpToolsObject, buildOpenApiObject, generateEngineBlood } from "../../cli/codegen-blood.mjs";
import {
  generateE2eTestMjs,
  generatePythonClient,
  generateTypeScriptClient,
  validateHttpResponseAgainstSpec,
} from "../../cli/codegen-contracts.mjs";
import { buildService, resolveBloodBin } from "../../cli/index.mjs";
import { parseBloodSpec } from "../../cli/parser.mjs";
import { checkGc04ContractParity } from "../regression/gatecheck/scenarios.mjs";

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

/**
 * Invokes `drippy_exec` directly on a compiled Blood WASM instance in Node.
 */
function execWasmRequest(wasmBytes, {
  method = "GET",
  scope = 2, // 0=ReadOnly, 1=Standard, 2=Admin
  flags = 0, // bit0=dry_run, bit1=approval_verified, bit2=webhook_verified, bit3=simulate
  step = 0,
  remainingBudget = 100,
  reqPath = "/health",
  principal = "test_admin",
  body = "",
  effectResults = [],
} = {}) {
  const mod = new WebAssembly.Module(wasmBytes);
  const inst = new WebAssembly.Instance(mod, {});
  const ex = inst.exports;
  if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();

  const pathBytes = encoder.encode(reqPath);
  const principalBytes = encoder.encode(principal);
  const bodyBytes = encoder.encode(body);

  let effBytes = new Uint8Array(0);
  if (step > 0 && effectResults.length > 0) {
    const encoded = effectResults.map((s) => encoder.encode(s));
    const effLen = 2 + encoded.reduce((acc, b) => acc + 4 + b.length, 0);
    effBytes = new Uint8Array(effLen);
    const edv = new DataView(effBytes.buffer);
    edv.setUint16(0, encoded.length, true);
    let eo = 2;
    for (const eb of encoded) {
      edv.setUint32(eo, eb.length, true);
      eo += 4;
      effBytes.set(eb, eo);
      eo += eb.length;
    }
  }

  const totalIn = 24 + pathBytes.length + principalBytes.length + bodyBytes.length + effBytes.length;
  const inBuf = new Uint8Array(totalIn);
  const dv = new DataView(inBuf.buffer);
  inBuf[0] = METHOD_CODES[method] ?? 0;
  inBuf[1] = scope;
  inBuf[2] = flags;
  inBuf[3] = step;
  dv.setUint32(4, remainingBudget, true);
  dv.setUint16(8, pathBytes.length, true);
  dv.setUint16(10, 0, true); // query_len
  dv.setUint16(12, 0, true); // headers_len
  dv.setUint16(14, 0, true); // cookies_len
  dv.setUint32(16, principalBytes.length, true);
  dv.setUint32(20, bodyBytes.length, true);

  let off = 24;
  inBuf.set(pathBytes, off);
  off += pathBytes.length;
  inBuf.set(principalBytes, off);
  off += principalBytes.length;
  inBuf.set(bodyBytes, off);
  off += bodyBytes.length;
  if (effBytes.length > 0) inBuf.set(effBytes, off);

  const outCap = 65536;
  const inPtr = ex.blood_alloc(totalIn, 16) >>> 0;
  const outPtr = ex.blood_alloc(outCap, 16) >>> 0;
  try {
    new Uint8Array(ex.memory.buffer, inPtr, totalIn).set(inBuf);
    const written = ex.drippy_exec(inPtr, totalIn, outPtr, outCap);
    assert.ok(written >= 16, `drippy_exec returned ${written}, expected >= 16`);
    const outView = new Uint8Array(ex.memory.buffer, outPtr, written);
    const odv = new DataView(outView.buffer, outView.byteOffset, outView.byteLength);
    const status = odv.getUint16(0, true);
    const ctCode = outView[2];
    const respFlags = outView[3];
    const routeIdx = odv.getUint16(4, true);
    const tierCode = outView[6];
    const cacheCode = outView[7];
    const budgetSpent = odv.getUint32(8, true);
    const bodyLen = odv.getUint32(12, true);
    const respBody = decoder.decode(outView.slice(16, 16 + bodyLen));
    let json = null;
    try {
      json = JSON.parse(respBody);
    } catch {}
    return {
      status,
      ctCode,
      flags: respFlags,
      rollbackFlag: (respFlags & 32) !== 0,
      routeIdx,
      tierCode,
      cacheCode,
      budgetSpent,
      body: respBody,
      json,
    };
  } finally {
    ex.blood_free(inPtr, totalIn);
    ex.blood_free(outPtr, outCap);
  }
}

const VERIFIED_SERVICE_SRC = `namespace verified_contracts

// @drippy.service name="verified-contracts" version="2.0.0" description="Verified response contract test service" profile="verified" cors="*"
// @drippy.middleware cors, timing, request_id

/// @drippy.route GET /health summary="Health check" tier="read_only" cost=1
/// @drippy.returns status=200 schema="status:str(1..16) service:str(1..64)"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"verified-contracts\\"}")
}

/// @drippy.route POST /v1/reserve summary="Reserve seats with multi-branch verified response contract" tier="mutating" cost=2 idempotent=true
/// @drippy.validate mode:str(1..32)
/// @drippy.example {"mode":"ok"}
/// @drippy.returns status=201 schema="reserved:bool show_id:str(1..32) qty:int(1..6) score:f64 state:enum(confirmed|pending) meta:json tags:array<str> counts:array<int> note:str(1..32)|null opt_flag:bool?" description="Reservation confirmed"
/// @drippy.returns status=409 schema="error:str(1..64) show_id:str(1..32)" description="Sold out conflict"
pub fn handle_reserve(ctx: DrippyCtx) -> DrippyResp {
    let mode = drippy_json_str(ctx.body, "mode") ?? "ok"
    if mode == "ok" {
        return drippy_json(201u16, "{\\"reserved\\":true,\\"show_id\\":\\"s1\\",\\"qty\\":2,\\"score\\":9.5,\\"state\\":\\"confirmed\\",\\"meta\\":{\\"k\\":\\"v\\"},\\"tags\\":[\\"vip\\"],\\"counts\\":[1,2],\\"note\\":null}")
    }
    if mode == "conflict" {
        return drippy_json(409u16, "{\\"error\\":\\"sold_out\\",\\"show_id\\":\\"s1\\"}")
    }
    if mode == "wrong-type" {
        return drippy_json(201u16, "{\\"reserved\\":\\"true\\",\\"show_id\\":\\"s1\\",\\"qty\\":2,\\"score\\":9.5,\\"state\\":\\"confirmed\\",\\"meta\\":{\\"k\\":\\"v\\"},\\"tags\\":[\\"vip\\"],\\"counts\\":[1,2],\\"note\\":null}")
    }
    if mode == "wrong-range" {
        return drippy_json(201u16, "{\\"reserved\\":true,\\"show_id\\":\\"s1\\",\\"qty\\":99,\\"score\\":9.5,\\"state\\":\\"confirmed\\",\\"meta\\":{\\"k\\":\\"v\\"},\\"tags\\":[\\"vip\\"],\\"counts\\":[1,2],\\"note\\":null}")
    }
    if mode == "wrong-status" {
        return drippy_json(202u16, "{\\"reserved\\":true,\\"show_id\\":\\"s1\\",\\"qty\\":2,\\"score\\":9.5,\\"state\\":\\"confirmed\\",\\"meta\\":{\\"k\\":\\"v\\"},\\"tags\\":[\\"vip\\"],\\"counts\\":[1,2],\\"note\\":null}")
    }
    if mode == "missing-field" {
        return drippy_json(201u16, "{\\"reserved\\":true,\\"show_id\\":\\"s1\\",\\"score\\":9.5,\\"state\\":\\"confirmed\\",\\"meta\\":{\\"k\\":\\"v\\"},\\"tags\\":[\\"vip\\"],\\"counts\\":[1,2],\\"note\\":null}")
    }
    if mode == "extra-field" {
        return drippy_json(201u16, "{\\"reserved\\":true,\\"show_id\\":\\"s1\\",\\"qty\\":2,\\"score\\":9.5,\\"state\\":\\"confirmed\\",\\"meta\\":{\\"k\\":\\"v\\"},\\"tags\\":[\\"vip\\"],\\"counts\\":[1,2],\\"note\\":null,\\"debug_trace\\":\\"leak\\"}")
    }
    if mode == "null-non-nullable" {
        return drippy_json(201u16, "{\\"reserved\\":true,\\"show_id\\":null,\\"qty\\":2,\\"score\\":9.5,\\"state\\":\\"confirmed\\",\\"meta\\":{\\"k\\":\\"v\\"},\\"tags\\":[\\"vip\\"],\\"counts\\":[1,2],\\"note\\":null}")
    }
    if mode == "bad-array-elem" {
        return drippy_json(201u16, "{\\"reserved\\":true,\\"show_id\\":\\"s1\\",\\"qty\\":2,\\"score\\":9.5,\\"state\\":\\"confirmed\\",\\"meta\\":{\\"k\\":\\"v\\"},\\"tags\\":[\\"vip\\"],\\"counts\\":[1,\\"bad\\"],\\"note\\":null}")
    }
    if mode == "bad-enum" {
        return drippy_json(201u16, "{\\"reserved\\":true,\\"show_id\\":\\"s1\\",\\"qty\\":2,\\"score\\":9.5,\\"state\\":\\"cancelled\\",\\"meta\\":{\\"k\\":\\"v\\"},\\"tags\\":[\\"vip\\"],\\"counts\\":[1,2],\\"note\\":null}")
    }
    if mode == "wrong-ct" {
        return drippy_text(201u16, "reserved")
    }
    if mode == "int-as-float" {
        return drippy_json(201u16, "{\\"reserved\\":true,\\"show_id\\":\\"s1\\",\\"qty\\":2.5,\\"score\\":9.5,\\"state\\":\\"confirmed\\",\\"meta\\":{\\"k\\":\\"v\\"},\\"tags\\":[\\"vip\\"],\\"counts\\":[1,2],\\"note\\":null}")
    }
    if mode == "str-too-short" {
        return drippy_json(201u16, "{\\"reserved\\":true,\\"show_id\\":\\"\\",\\"qty\\":2,\\"score\\":9.5,\\"state\\":\\"confirmed\\",\\"meta\\":{\\"k\\":\\"v\\"},\\"tags\\":[\\"vip\\"],\\"counts\\":[1,2],\\"note\\":null}")
    }
    if mode == "effect-yield" {
        return DrippyResp {
            status: 200u16,
            content_type_code: 250u8,
            body: "[{\\"domain\\":1,\\"opcode\\":1,\\"binding\\":\\"LOCAL_SQL\\",\\"payload\\":{}}]",
            cache_code: 1u8,
            self_healing: false,
        }
    }
    drippy_json(201u16, "{\\"reserved\\":true,\\"show_id\\":\\"s1\\",\\"qty\\":2,\\"score\\":9.5,\\"state\\":\\"confirmed\\",\\"meta\\":{\\"k\\":\\"v\\"},\\"tags\\":[\\"vip\\"],\\"counts\\":[1,2],\\"note\\":\\"ok\\",\\"opt_flag\\":true}")
}

/// @drippy.route GET /v1/plain summary="Plain text endpoint" tier="read_only" cost=1
/// @drippy.returns status=200 content_type="text/plain" description="Plain text pong"
pub fn handle_plain(_ctx: DrippyCtx) -> DrippyResp {
    drippy_text(200u16, "pong")
}

/// @drippy.route DELETE /v1/items/{id} summary="Delete an item" tier="requires_approval" cost=5
/// @drippy.extract path:id
/// @drippy.returns status=200 schema="deleted:bool id:str(1..64)" extra="allow"
pub fn handle_delete_item(ctx: DrippyCtx) -> DrippyResp {
    let id = ctx.path_param("id") ?? "x"
    drippy_json(200u16, "{\\"deleted\\":true,\\"id\\":\\"\${drippy_json_escape(id)}\\",\\"audit_extra\\":1}")
}
`;

const LEAN_LEGACY_SRC = `namespace lean_legacy

// @drippy.service name="lean-legacy" version="1.0.0" description="Lean legacy service without returns" cors="*"

/// @drippy.route GET /health summary="Health check" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}
`;

describe("1. Blood WASM response contract enforcement, lint cleanliness, and size budgets", () => {
  let verifiedBuild;
  let verifiedWasm;
  let leanBuild;

  test("compiles verified service to WASM with 0 blood check/lint diagnostics and passes blood test", () => {
    const verifiedDir = makeTmpDir("drippy-v2-verified-");
    fs.writeFileSync(path.join(verifiedDir, "service.blood"), VERIFIED_SERVICE_SRC);

    verifiedBuild = buildService(verifiedDir, { release: true, fast: false });
    verifiedWasm = fs.readFileSync(verifiedBuild.wasmOutPath);

    assert.equal(verifiedBuild.withinWasmBudget, true, `Verified WASM gzip ${verifiedBuild.wasmGzipBytes} exceeded budget ${verifiedBuild.wasmBudgetBytes}`);

    const bloodBin = resolveBloodBin();
    const checkJson = JSON.parse(
      execFileSync(bloodBin, ["--json", "check"], { cwd: verifiedBuild.bloodPkgDir, encoding: "utf8" })
    );
    assert.equal(checkJson.ok, true, `blood check failed: ${JSON.stringify(checkJson)}`);
    assert.equal((checkJson.diagnostics || []).length, 0, `Expected 0 check diagnostics: ${JSON.stringify(checkJson.diagnostics)}`);

    const lintJson = JSON.parse(
      execFileSync(bloodBin, ["lint", "--json"], { cwd: verifiedBuild.bloodPkgDir, encoding: "utf8" })
    );
    assert.equal(lintJson.count || 0, 0, `Expected 0 lint findings, got: ${JSON.stringify(lintJson)}`);

    const testOut = execFileSync(bloodBin, ["test"], { cwd: verifiedBuild.bloodPkgDir, encoding: "utf8" });
    assert.match(testOut, /failed=0/, `blood test failed:\n${testOut}`);
  });

  test("lean legacy service emits ZERO response validator functions and stays within 102,400 B budget", () => {
    const leanDir = makeTmpDir("drippy-v2-lean-");
    fs.writeFileSync(path.join(leanDir, "service.blood"), LEAN_LEGACY_SRC);

    leanBuild = buildService(leanDir, { release: true, fast: false });
    const engineSrc = fs.readFileSync(path.join(leanBuild.bloodPkgDir, "generated_engine.blood"), "utf8");
    assert.doesNotMatch(engineSrc, /drippy_validate_resp_route_/);
    assert.doesNotMatch(engineSrc, /drippy_push_resp_issue/);
    assert.equal(leanBuild.wasmBudgetBytes, 102400);
    assert.equal(leanBuild.withinWasmBudget, true, `Lean WASM gzip ${leanBuild.wasmGzipBytes} exceeded 102400`);
  });

  test("live WASM drippy_exec accepts valid 201, valid 409, nullable null, text/plain, extra=allow, dry_run, and effect yields", () => {
    // Valid 201 with note: null (nullable!)
    const ok201 = execWasmRequest(verifiedWasm, {
      method: "POST",
      reqPath: "/v1/reserve",
      body: JSON.stringify({ mode: "ok" }),
    });
    assert.equal(ok201.status, 201);
    assert.equal(ok201.rollbackFlag, false);
    assert.equal(ok201.json?.reserved, true);
    assert.equal(ok201.json?.note, null);

    // Valid 201 with optional field present and non-null note
    const okOpt = execWasmRequest(verifiedWasm, {
      method: "POST",
      reqPath: "/v1/reserve",
      body: JSON.stringify({ mode: "with-opt" }),
    });
    assert.equal(okOpt.status, 201);
    assert.equal(okOpt.rollbackFlag, false);
    assert.equal(okOpt.json?.opt_flag, true);

    // Valid declared business error 409
    const ok409 = execWasmRequest(verifiedWasm, {
      method: "POST",
      reqPath: "/v1/reserve",
      body: JSON.stringify({ mode: "conflict" }),
    });
    assert.equal(ok409.status, 409);
    assert.equal(ok409.rollbackFlag, false);
    assert.equal(ok409.json?.error, "sold_out");

    // Valid text/plain endpoint
    const plain = execWasmRequest(verifiedWasm, { method: "GET", reqPath: "/v1/plain" });
    assert.equal(plain.status, 200);
    assert.equal(plain.ctCode, 1);
    assert.equal(plain.body, "pong");
    assert.equal(plain.rollbackFlag, false);

    // Explicit extra="allow" in verified profile allows undeclared audit_extra
    const delOk = execWasmRequest(verifiedWasm, {
      method: "DELETE",
      reqPath: "/v1/items/it-1",
      flags: 2, // approval_verified
    });
    assert.equal(delOk.status, 200);
    assert.equal(delOk.rollbackFlag, false);
    assert.equal(delOk.json?.audit_extra, 1);

    // Dry-run synthesized preview bypasses handler & response validator cleanly
    const dry = execWasmRequest(verifiedWasm, {
      method: "POST",
      reqPath: "/v1/reserve",
      flags: 1, // dry_run
      body: JSON.stringify({ mode: "wrong-type" }),
    });
    assert.equal(dry.status, 200);
    assert.equal(dry.rollbackFlag, false);
    assert.equal(dry.json?.dry_run, true);

    // 250u8 effect yield passes through unblocked
    const eff = execWasmRequest(verifiedWasm, {
      method: "POST",
      reqPath: "/v1/reserve",
      body: JSON.stringify({ mode: "effect-yield" }),
    });
    assert.equal(eff.status, 200);
    assert.equal(eff.ctCode, 250);
    assert.equal(eff.rollbackFlag, false);
  });

  test("live WASM drippy_exec catches every contract violation with HTTP 500 + FLAG_CONTRACT_ROLLBACK (bit 32)", () => {
    const cases = [
      { mode: "wrong-type", field: "reserved", code: "type_mismatch" },
      { mode: "wrong-range", field: "qty", code: "range_violation" },
      { mode: "wrong-status", field: "status", code: "undeclared_status", actualStatus: 202 },
      { mode: "missing-field", field: "qty", code: "missing_required_field" },
      { mode: "extra-field", field: "debug_trace", code: "extra_field" },
      { mode: "null-non-nullable", field: "show_id", code: "type_mismatch" },
      { mode: "bad-array-elem", field: "counts", code: "type_mismatch" },
      { mode: "bad-enum", field: "state", code: "enum_mismatch" },
      { mode: "wrong-ct", field: "content_type", code: "content_type_mismatch" },
      { mode: "int-as-float", field: "qty", code: "type_mismatch" },
      { mode: "str-too-short", field: "show_id", code: "range_violation" },
    ];

    for (const c of cases) {
      const res = execWasmRequest(verifiedWasm, {
        method: "POST",
        reqPath: "/v1/reserve",
        body: JSON.stringify({ mode: c.mode }),
      });
      assert.equal(res.status, 500, `${c.mode}: expected HTTP 500, got ${res.status} (${res.body})`);
      assert.equal(res.ctCode, 0, `${c.mode}: expected JSON ctCode 0`);
      assert.equal(res.flags & 33, 33, `${c.mode}: expected flags bits 1|32 (33), got ${res.flags}`);
      assert.equal(res.rollbackFlag, true, `${c.mode}: expected FLAG_CONTRACT_ROLLBACK bit 32`);
      assert.equal(res.json?.code, "RESPONSE_CONTRACT_VIOLATION", `${c.mode}: wrong error code`);
      assert.equal(res.json?.route, "POST /v1/reserve");
      assert.deepEqual(res.json?.expected_status, [201, 409]);
      assert.equal(res.json?.actual_status, c.actualStatus ?? 201);
      assert.ok(
        Array.isArray(res.json?.issues) && res.json.issues.some((i) => i.field === c.field && i.code === c.code),
        `${c.mode}: expected issue {field:${c.field}, code:${c.code}}, got ${JSON.stringify(res.json?.issues)}`
      );
    }
  });

  test("MCP tools/call propagates FLAG_CONTRACT_ROLLBACK (bit 32) on response contract violation", () => {
    const mcpRes = execWasmRequest(verifiedWasm, {
      method: "POST",
      reqPath: "/mcp",
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "verified_contracts_reserve",
          arguments: { mode: "wrong-range" },
        },
      }),
    });
    assert.equal(mcpRes.rollbackFlag, true, "MCP tools/call must propagate FLAG_CONTRACT_ROLLBACK bit 32");
    assert.equal(mcpRes.json?.result?.isError, true);
    assert.equal(mcpRes.json?.result?.status, 500);
    assert.match(mcpRes.json?.result?.content?.[0]?.text || "", /RESPONSE_CONTRACT_VIOLATION/);
  });

  test("profile='verified' missing @drippy.returns throws MISSING_RESPONSE_CONTRACT", () => {
    const missingSrc = `namespace missing_ret
// @drippy.service name="missing-ret" version="1.0.0" profile="verified"
/// @drippy.route GET /health summary="Health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}
`;
    const spec = parseBloodSpec(missingSrc, "service.blood", "/tmp");
    assert.throws(() => generateEngineBlood(spec), /MISSING_RESPONSE_CONTRACT/);
    assert.throws(() => buildOpenApiObject(spec), /MISSING_RESPONSE_CONTRACT/);
  });

  test("anti-drift invariants hold on cli/codegen-blood.mjs", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "cli", "codegen-blood.mjs"), "utf8");
    assert.doesNotMatch(src, /function\s+generateRuntimeBlood\b/);
    assert.match(src, /@budget\(max_heap_allocs:\s*0,\s*max_buffer_copies:\s*0\)/);
  });
});

describe("2. JS validateHttpResponseAgainstSpec parity across all @drippy.returns features", () => {
  const spec = parseBloodSpec(VERIFIED_SERVICE_SRC, "service.blood", "/tmp");
  const reserveRoute = spec.routes.find((r) => r.id === "reserve");
  const plainRoute = spec.routes.find((r) => r.id === "plain");
  const deleteRoute = spec.routes.find((r) => r.id === "delete_item");

  test("accepts valid 201, valid 409, nullable null, text/plain, and explicit extra=allow", () => {
    const ok201 = validateHttpResponseAgainstSpec(
      reserveRoute,
      201,
      "application/json; charset=utf-8",
      JSON.stringify({
        reserved: true,
        show_id: "s1",
        qty: 2,
        score: 9.5,
        state: "confirmed",
        meta: { k: "v" },
        tags: ["vip"],
        counts: [1, 2],
        note: null,
      }),
      { profile: "verified" }
    );
    assert.deepEqual(ok201, { ok: true, matchedStatus: 201 });

    const ok409 = validateHttpResponseAgainstSpec(
      reserveRoute,
      409,
      "application/json",
      JSON.stringify({ error: "sold_out", show_id: "s1" }),
      { profile: "verified" }
    );
    assert.deepEqual(ok409, { ok: true, matchedStatus: 409 });

    const okPlain = validateHttpResponseAgainstSpec(plainRoute, 200, "text/plain; charset=utf-8", "pong", {
      profile: "verified",
    });
    assert.deepEqual(okPlain, { ok: true, matchedStatus: 200 });

    const okExtraAllow = validateHttpResponseAgainstSpec(
      deleteRoute,
      200,
      "application/json",
      JSON.stringify({ deleted: true, id: "i1", extra_ok: 123 }),
      { profile: "verified" }
    );
    assert.deepEqual(okExtraAllow, { ok: true, matchedStatus: 200 });
  });

  test("rejects wrong-type, wrong-range, wrong-status, missing-field, extra-field, nullability, typed arrays, enum, and content-type", () => {
    const baseValid = {
      reserved: true,
      show_id: "s1",
      qty: 2,
      score: 9.5,
      state: "confirmed",
      meta: { k: "v" },
      tags: ["vip"],
      counts: [1, 2],
      note: null,
    };

    const badCases = [
      { name: "wrong-type", status: 201, ct: "application/json", body: { ...baseValid, reserved: "true" }, field: "reserved", code: "type_mismatch" },
      { name: "wrong-range", status: 201, ct: "application/json", body: { ...baseValid, qty: 99 }, field: "qty", code: "range_violation" },
      { name: "wrong-status", status: 202, ct: "application/json", body: baseValid, field: "status", code: "undeclared_status" },
      { name: "missing-field", status: 201, ct: "application/json", body: { ...baseValid, qty: undefined }, field: "qty", code: "missing_required_field" },
      { name: "extra-field", status: 201, ct: "application/json", body: { ...baseValid, leak: 1 }, field: "leak", code: "extra_field" },
      { name: "non-nullable-null", status: 201, ct: "application/json", body: { ...baseValid, show_id: null }, field: "show_id", code: "type_mismatch" },
      { name: "typed-array-int", status: 201, ct: "application/json", body: { ...baseValid, counts: [1, "bad"] }, field: "counts", code: "type_mismatch" },
      { name: "typed-array-str", status: 201, ct: "application/json", body: { ...baseValid, tags: ["ok", 42] }, field: "tags", code: "type_mismatch" },
      { name: "bad-enum", status: 201, ct: "application/json", body: { ...baseValid, state: "bogus" }, field: "state", code: "enum_mismatch" },
      { name: "bad-f64", status: 201, ct: "application/json", body: { ...baseValid, score: "9.5" }, field: "score", code: "type_mismatch" },
      { name: "bad-json-obj", status: 201, ct: "application/json", body: { ...baseValid, meta: [1, 2] }, field: "meta", code: "type_mismatch" },
      { name: "wrong-ct", status: 201, ct: "text/plain", body: baseValid, field: "content_type", code: "content_type_mismatch" },
      { name: "int-float", status: 201, ct: "application/json", body: { ...baseValid, qty: 2.5 }, field: "qty", code: "type_mismatch" },
    ];

    for (const c of badCases) {
      const cleanObj = JSON.parse(JSON.stringify(c.body));
      const res = validateHttpResponseAgainstSpec(reserveRoute, c.status, c.ct, JSON.stringify(cleanObj), {
        profile: "verified",
      });
      assert.equal(res.ok, false, `${c.name}: expected failure`);
      assert.equal(res.code, "RESPONSE_CONTRACT_VIOLATION");
      assert.ok(
        res.issues.some((i) => i.field === c.field && i.code === c.code),
        `${c.name}: expected {field:${c.field}, code:${c.code}}, got ${JSON.stringify(res.issues)}`
      );
    }

    const noReturnsVerified = validateHttpResponseAgainstSpec({ returns: [] }, 200, "application/json", "{}", {
      profile: "verified",
    });
    assert.equal(noReturnsVerified.ok, false);
    assert.equal(noReturnsVerified.issues[0].code, "missing_response_contract");
  });
});

describe("3. OpenAPI 3.1 response schemas, MCP outputSchema & annotations, SDK parity (TS & Python GC-04), and E2E codegen", () => {
  const verifiedSpec = parseBloodSpec(VERIFIED_SERVICE_SRC, "service.blood", "/tmp");

  test("OpenAPI 3.1 emits full @drippy.returns schemas and never fabricates undeclared 200 in verified profile", () => {
    const oa = buildOpenApiObject(verifiedSpec);
    const reserveOp = oa.paths["/v1/reserve"].post;
    assert.equal(reserveOp.responses["200"], undefined, "verified profile must NOT fabricate undeclared 200");
    assert.ok(reserveOp.responses["201"], "201 response must be emitted");
    assert.ok(reserveOp.responses["409"], "409 response must be emitted");

    const s201 = reserveOp.responses["201"].content["application/json"].schema;
    assert.equal(s201.additionalProperties, false, "extra=deny must set additionalProperties: false");
    assert.deepEqual(s201.properties.qty, { type: "integer", minimum: 1, maximum: 6 });
    assert.deepEqual(s201.properties.show_id, { type: "string", minLength: 1, maxLength: 32 });
    assert.deepEqual(s201.properties.state, { type: "string", enum: ["confirmed", "pending"] });
    assert.deepEqual(s201.properties.tags, { type: "array", items: { type: "string" } });
    assert.deepEqual(s201.properties.counts, { type: "array", items: { type: "integer" } });
    assert.equal(s201.properties.note.nullable, true);
    assert.deepEqual(s201.properties.note.type, ["string", "null"]);
    assert.ok(s201.required.includes("note"));
    assert.ok(!s201.required.includes("opt_flag"));

    const plainOp = oa.paths["/v1/plain"].get;
    assert.ok(plainOp.responses["200"].content["text/plain"]);

    const delOp = oa.paths["/v1/items/{id}"].delete;
    assert.equal(delOp.responses["200"].content["application/json"].schema.additionalProperties, undefined);
  });

  test("MCP manifest emits outputSchema for primary 2xx @drippy.returns and full annotations", () => {
    const mcp = buildMcpToolsObject(verifiedSpec);
    const reserveTool = mcp.tools.find((t) => t.name === "verified_contracts_reserve");
    assert.ok(reserveTool?.outputSchema, "reserve tool must emit outputSchema");
    assert.equal(reserveTool.outputSchema.additionalProperties, false);
    assert.equal(reserveTool.outputSchema.properties.qty.maximum, 6);
    assert.deepEqual(reserveTool.annotations, {
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: false,
      supportsDryRun: true,
      supportsSimulate: true,
    });

    const healthTool = mcp.tools.find((t) => t.name === "verified_contracts_health");
    assert.equal(healthTool.annotations.readOnlyHint, true);
    assert.equal(healthTool.annotations.idempotentHint, true);
    assert.equal(healthTool.annotations.destructiveHint, false);

    const delTool = mcp.tools.find((t) => t.name === "verified_contracts_delete_item");
    assert.equal(delTool.annotations.destructiveHint, true);
    assert.equal(delTool.annotations.supportsSimulate, true);
  });

  test("TypeScript client emits Output interfaces, nullable/typed-array types, simulate, and idempotencyKey", () => {
    const tsCode = generateTypeScriptClient(verifiedSpec);
    assert.match(tsCode, /export interface ReserveStatus201Output \{/);
    assert.match(tsCode, /export interface ReserveStatus409Output \{/);
    assert.match(tsCode, /export type ReserveOutput = ReserveStatus201Output \| ReserveStatus409Output;/);
    assert.match(tsCode, /tags: string\[\];/);
    assert.match(tsCode, /counts: number\[\];/);
    assert.match(tsCode, /note: string \| null;/);
    assert.match(tsCode, /opt_flag\?: boolean;/);
    assert.match(tsCode, /simulate\?: boolean/);
    assert.match(tsCode, /idempotencyKey\?: string/);
    assert.match(tsCode, /url\.searchParams\.set\("simulate", "true"\)/);
    assert.match(tsCode, /hdrs\.set\("Idempotency-Key", opts\.idempotencyKey\)/);
  });

  test("Python client fixes GC-04 total=False bug (all-required, mixed, all-optional), supports simulate & idempotency_key, and passes py_compile", () => {
    const mixedSrc = `namespace py_sdk_test
// @drippy.service name="py-sdk-test" version="1.0.0"

/// @drippy.route POST /v1/admit summary="Admit ticket" tier="mutating" cost=2 idempotent=true
/// @drippy.validate id:str(1..64) gate:str(1..64)
/// @drippy.returns status=200 schema="admitted:bool id:str(1..64) gate:str(1..64)"
pub fn handle_admit(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }

/// @drippy.route POST /v1/mixed summary="Mixed input" tier="mutating" cost=2
/// @drippy.validate title:str(1..64) score:f64 meta:json tags:array? note:str?
/// @drippy.returns status=201 schema="id:str(1..64) counts:array<int> err:str|null opt:bool?"
pub fn handle_mixed(_ctx: DrippyCtx) -> DrippyResp { drippy_json(201u16, "{}") }

/// @drippy.route PATCH /v1/opt summary="All optional" tier="mutating" cost=1
/// @drippy.validate a:str? b:int?
pub fn handle_opt(_ctx: DrippyCtx) -> DrippyResp { drippy_json(200u16, "{}") }
`;
    const spec = parseBloodSpec(mixedSrc, "service.blood", "/tmp");
    const pyCode = generatePythonClient(spec);

    // All-required -> total=True default!
    assert.match(pyCode, /class AdmitInput\(TypedDict\):\n    id: str\n    gate: str/);
    // Mixed required & optional -> _Required base + total=False subclass!
    assert.match(pyCode, /class _MixedInputRequired\(TypedDict\):\n    title: str\n    score: float\n    meta: dict\[str, Any\]/);
    assert.match(pyCode, /class MixedInput\(_MixedInputRequired, total=False\):\n    tags: list\[Any\]\n    note: str/);
    // All-optional -> total=False!
    assert.match(pyCode, /class OptInput\(TypedDict, total=False\):\n    a: str\n    b: int/);
    // Output TypedDicts with nullable + typed arrays
    assert.match(pyCode, /class _MixedOutputRequired\(TypedDict\):\n    id: str\n    counts: list\[int\]\n    err: Optional\[str\]/);
    assert.match(pyCode, /class MixedOutput\(_MixedOutputRequired, total=False\):\n    opt: bool/);
    // simulate & idempotency_key
    assert.match(pyCode, /simulate: bool = False/);
    assert.match(pyCode, /idempotency_key: Optional\[str\] = None/);
    assert.match(pyCode, /params\["simulate"\] = "true"/);
    assert.match(pyCode, /req_headers\["Idempotency-Key"\] = idempotency_key/);

    // Verify Python syntax AND runtime TypedDict __required_keys__ / __optional_keys__
    const pyTmp = makeTmpDir("drippy-v2-py-");
    const pyPath = path.join(pyTmp, "client.py");
    fs.writeFileSync(pyPath, pyCode);
    execFileSync("python3", ["-m", "py_compile", pyPath], { stdio: "pipe" });
    const pyCheckOut = execFileSync(
      "python3",
      [
        "-c",
        `import importlib.util, json
spec = importlib.util.spec_from_file_location("client", ${JSON.stringify(pyPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)
print(json.dumps({
  "admit_req": sorted(mod.AdmitInput.__required_keys__),
  "admit_opt": sorted(mod.AdmitInput.__optional_keys__),
  "mixed_req": sorted(mod.MixedInput.__required_keys__),
  "mixed_opt": sorted(mod.MixedInput.__optional_keys__),
  "opt_req": sorted(mod.OptInput.__required_keys__),
  "opt_opt": sorted(mod.OptInput.__optional_keys__),
  "mixed_out_req": sorted(mod.MixedOutput.__required_keys__),
  "mixed_out_opt": sorted(mod.MixedOutput.__optional_keys__),
}))`,
      ],
      { encoding: "utf8" }
    );
    const pyMeta = JSON.parse(pyCheckOut);
    assert.deepEqual(pyMeta.admit_req, ["gate", "id"]);
    assert.deepEqual(pyMeta.admit_opt, []);
    assert.deepEqual(pyMeta.mixed_req, ["meta", "score", "title"]);
    assert.deepEqual(pyMeta.mixed_opt, ["note", "tags"]);
    assert.deepEqual(pyMeta.opt_req, []);
    assert.deepEqual(pyMeta.opt_opt, ["a", "b"]);
    assert.deepEqual(pyMeta.mixed_out_req, ["counts", "err", "id"]);
    assert.deepEqual(pyMeta.mixed_out_opt, ["opt"]);
  });

  test("GateCheck GC-04 contract parity passes across OpenAPI, MCP, TS client, and Python client", () => {
    const gcSrc = fs.readFileSync(
      path.join(REPO_ROOT, "tests", "regression", "gatecheck", "control", "service.blood"),
      "utf8"
    );
    const gcSpec = parseBloodSpec(gcSrc, "service.blood", "/tmp");
    const oa = buildOpenApiObject(gcSpec);
    const mcp = buildMcpToolsObject(gcSpec);
    const admitTool = mcp.tools.find((t) => t.name === "gatecheck_admit_ticket");
    const tsSrc = generateTypeScriptClient(gcSpec);
    const pySrc = generatePythonClient(gcSpec);

    const parity = checkGc04ContractParity({
      openapi: oa,
      mcpTool: admitTool,
      tsClientSource: tsSrc,
      pyClientSource: pySrc,
      runtimeMissingGateResponse: { status: 422 },
      runtimeValidResponse: { status: 200 },
    });
    assert.equal(parity.ok, true, `GC-04 parity failed: ${JSON.stringify(parity.violations)}`);
  });

  test("generateE2eTestMjs emits valid JS for both verified and legacy services with strict contract validation", () => {
    const e2eTmp = makeTmpDir("drippy-v2-e2e-");
    const verifiedE2e = generateE2eTestMjs(verifiedSpec, { needsState: false, needsPubSub: false });
    const verifiedPath = path.join(e2eTmp, "verified.e2e.test.mjs");
    fs.writeFileSync(verifiedPath, verifiedE2e);
    execFileSync("node", ["--check", verifiedPath], { stdio: "pipe" });
    assert.match(verifiedE2e, /const PROFILE = "verified";/);
    assert.match(verifiedE2e, /function validateResponseContract\(/);
    assert.match(verifiedE2e, /"extra": "deny"/);
    assert.match(verifiedE2e, /"contentType": "text\/plain"/);

    const legacySpec = parseBloodSpec(LEAN_LEGACY_SRC, "service.blood", "/tmp");
    const legacyE2e = generateE2eTestMjs(legacySpec, { needsState: false, needsPubSub: false });
    const legacyPath = path.join(e2eTmp, "legacy.e2e.test.mjs");
    fs.writeFileSync(legacyPath, legacyE2e);
    execFileSync("node", ["--check", legacyPath], { stdio: "pipe" });
    assert.match(legacyE2e, /const PROFILE = "legacy";/);
  });
});
