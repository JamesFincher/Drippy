/**
 * BloodWorker 2.1 · Cross-Queue Integration Tests (`tests/v21-integration/integration-v21.test.mjs`)
 *
 * Verifies end-to-end seams across P0 ABI parity, CLI SQL verification, runtime
 * `eval_service_policy` `op == 2u8` ungrounded-mutation rejection, and Ed25519
 * signed evidence tampering rejection via `bloodworker release check`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..", "..");
const CLI_BIN = path.join(ROOT_DIR, "bin", "bloodworker.mjs");

const tmpDirs = [];
function makeTmp(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("BloodWorker 2.1 Integration Seams", () => {
  it("HF-02 negative: mutating drippy_cap_abi.blood fails emit-ts-abi.mjs --check exit 1", () => {
    const tmp = makeTmp("bw21-abi-neg-");
    fs.mkdirSync(path.join(tmp, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "runtime", "blood"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "runtime", "worker"), { recursive: true });

    fs.copyFileSync(path.join(ROOT_DIR, "scripts", "emit-ts-abi.mjs"), path.join(tmp, "scripts", "emit-ts-abi.mjs"));
    fs.copyFileSync(path.join(ROOT_DIR, "runtime", "protocol.json"), path.join(tmp, "runtime", "protocol.json"));
    fs.copyFileSync(
      path.join(ROOT_DIR, "runtime", "blood", "emit_ts_abi.blood"),
      path.join(tmp, "runtime", "blood", "emit_ts_abi.blood")
    );
    fs.copyFileSync(
      path.join(ROOT_DIR, "runtime", "worker", "blood-abi.generated.ts"),
      path.join(tmp, "runtime", "worker", "blood-abi.generated.ts")
    );

    const capPath = path.join(tmp, "runtime", "blood", "drippy_cap_abi.blood");
    fs.copyFileSync(path.join(ROOT_DIR, "runtime", "blood", "drippy_cap_abi.blood"), capPath);
    const origCap = fs.readFileSync(capPath, "utf8");
    // Remove opcode 11 (DB_OUTBOX_ENQUEUE) from domain 1
    const mutatedCap = origCap.replace(" || opcode == 11u8", "");
    assert.notEqual(mutatedCap, origCap, "Expected opcode 11u8 in drippy_cap_abi.blood");
    fs.writeFileSync(capPath, mutatedCap, "utf8");

    const res = spawnSync(process.execPath, [path.join(tmp, "scripts", "emit-ts-abi.mjs"), "--check"], {
      cwd: tmp,
      encoding: "utf8",
    });
    assert.equal(res.status, 1, `Expected exit 1 on opcode drift, got ${res.status}: ${res.stderr}`);
    assert.match(res.stderr, /ABI_PARITY_FAIL/);
  });

  it("HF-04 integration: CLI verify exits 1 with SQL_PREPARE_INVALID on bad SQL column", () => {
    const tmp = makeTmp("bw21-sql-cli-");
    const svcDir = path.join(tmp, "bad-sql-svc");
    const trustDir = path.join(tmp, "trust");
    fs.mkdirSync(svcDir, { recursive: true });
    fs.writeFileSync(
      path.join(svcDir, "service.blood"),
      `namespace bad_sql_svc

// @drippy.service name="bad-sql-svc" version="1.0.0" cors="*"
// @drippy.table name="widgets" scope="do" fields="id:str,label:str"

/// @drippy.route GET /health summary="Health" tier="read_only" cost=0 auth="public"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route GET /widgets summary="Bad column query" tier="read_only" cost=1
/// @drippy.needs cf.Db
pub fn handle_widgets(ctx: DrippyCtx) -> DrippyResp {
    if ctx.step == 0u8 {
        return drippy_await(drippy_sql_query("LOCAL_SQL", "SELECT nonexistent_col FROM widgets LIMIT 1", "[]"))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{}")
}
`,
      "utf8"
    );

    const res = spawnSync(process.execPath, [CLI_BIN, "verify", svcDir, "--json"], {
      cwd: ROOT_DIR,
      env: { ...process.env, BLOODWORKER_TRUST_DIR: trustDir },
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.equal(res.status, 1, `Expected exit 1 on SQL_PREPARE_INVALID, got ${res.status}: ${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.sqlVerify?.ok, false);
    assert.ok(
      parsed.sqlVerify?.diagnostics?.some((d) => d.code === "SQL_PREPARE_INVALID"),
      `Expected SQL_PREPARE_INVALID diagnostic, got: ${JSON.stringify(parsed.sqlVerify)}`
    );
  });

  it("HF-07 runtime seam: service-sql-driver wires op=2 flags (verified=16, ungrounded_ok=32, prior_write=64) to block raw domain 9/opcode 2", async () => {
    const tmp = makeTmp("bw21-hf07-rt-");
    const { buildService } = await import("../../cli/index.mjs");
    const svcDir = path.join(tmp, "hf07-rt-svc");
    fs.mkdirSync(svcDir, { recursive: true });
    // Construct a verified service with a route that calls a raw helper constructing domain 9 opcode 2
    // (using an explicit @drippy.ungrounded_ok on one route and none on the runtime flag check test)
    fs.writeFileSync(
      path.join(svcDir, "service.blood"),
      `namespace hf07_rt_svc

// @drippy.service name="hf07-rt-svc" version="2.1.0" profile="verified" cors="*"
// @drippy.use service="peer-svc" binding="PEER_SVC"

/// @drippy.route GET /health summary="Health" tier="read_only" cost=0 auth="public"
/// @drippy.returns status=200 schema="status:str"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route POST /raw-mutate summary="Raw mutating RPC" tier="mutating" cost=1
/// @drippy.needs service.peer-svc
/// @drippy.returns status=200 extra="allow" schema="ok:bool"
pub fn handle_raw_mutate(ctx: DrippyCtx) -> DrippyResp {
    if ctx.step == 0u8 {
        let eff = DrippyEffect { domain: 9u8, opcode: 2u8, binding: "PEER_SVC", payload_json: "{\\"method\\":\\"POST\\",\\"action\\":\\"/do\\",\\"args\\":{}}" }
        return drippy_await(eff)
    }
    drippy_json(200u16, "{\\"ok\\":true}")
}
`,
      "utf8"
    );

    const build = buildService(svcDir, { fast: true, quiet: true, includeFabricRpc: true });
    const wasmBytes = fs.readFileSync(build.wasmOutPath);
    const { instance } = await WebAssembly.instantiate(wasmBytes, {});
    const ex = /** @type {any} */ (instance.exports);

    const callOp2 = (flags) => {
      const enc = new TextEncoder();
      const shardBytes = enc.encode("");
      const schemaBytes = enc.encode('{"tables":[],"bindings":[],"serviceDeps":[{"service":"peer-svc","binding":"PEER_SVC"}]}');
      const batchBytes = enc.encode('[{"domain":9,"opcode":2,"binding":"PEER_SVC","payload":{"method":"POST","action":"/do","args":{}}}]');
      const bin = new Uint8Array(27 + shardBytes.length + schemaBytes.length + batchBytes.length);
      const dv = new DataView(bin.buffer);
      bin[0] = 1;
      bin[1] = 2;
      bin[2] = 0; // step 0
      bin[3] = 1; // Standard scope
      bin[4] = flags;
      dv.setUint32(5, 0xffff, true);
      dv.setUint16(17, shardBytes.length, true);
      const schemaOff = 19 + shardBytes.length;
      dv.setUint32(schemaOff, schemaBytes.length, true);
      bin.set(schemaBytes, schemaOff + 4);
      const batchOff = schemaOff + 4 + schemaBytes.length;
      dv.setUint32(batchOff, batchBytes.length, true);
      bin.set(batchBytes, batchOff + 4);

      const inPtr = ex.blood_alloc(bin.length, 16) >>> 0;
      const outCap = 8192;
      const outPtr = ex.blood_alloc(outCap, 16) >>> 0;
      try {
        new Uint8Array(ex.memory.buffer).set(bin, inPtr);
        const written = ex.drippy_service_policy(inPtr, bin.length, outPtr, outCap);
        assert.ok(written >= 8, `Expected >=8 bytes from drippy_service_policy, got ${written}`);
        const out = new Uint8Array(ex.memory.buffer).slice(outPtr, outPtr + written);
        const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
        const plen = odv.getUint32(4, true);
        return {
          outcome: out[1],
          status: odv.getUint16(2, true),
          body: new TextDecoder().decode(out.subarray(8, 8 + plen)),
        };
      } finally {
        ex.blood_free(outPtr, outCap);
        ex.blood_free(inPtr, bin.length);
      }
    };

    // verified (16) without ungrounded_ok (32) or prior_write (64) -> 403 TRAMPOLINE_UNGROUNDED_MUTATION
    const denied = callOp2(16);
    assert.equal(denied.outcome, 2);
    assert.equal(denied.status, 403);
    assert.match(denied.body, /TRAMPOLINE_UNGROUNDED_MUTATION/);

    // verified + ungrounded_ok (48) -> allowed (outcome != 2)
    const optedOut = callOp2(16 | 32);
    assert.notEqual(optedOut.outcome, 2, `Expected ungrounded_ok to allow, got: ${optedOut.body}`);

    // verified + prior_write (80) -> allowed (outcome != 2)
    const grounded = callOp2(16 | 64);
    assert.notEqual(grounded.outcome, 2, `Expected hasPriorLocalWrite to allow, got: ${grounded.body}`);
  });

  it("HF-14 integration: CLI release check rejects tampered evidence.json with EVIDENCE_SIGNATURE_INVALID", () => {
    const tmp = makeTmp("bw21-sign-cli-");
    const svcDir = path.join(tmp, "signed-svc");
    const trustDir = path.join(tmp, "trust");
    fs.mkdirSync(svcDir, { recursive: true });
    fs.writeFileSync(
      path.join(svcDir, "service.blood"),
      `namespace signed_svc

// @drippy.service name="signed-svc" version="1.0.0" cors="*"

/// @drippy.route GET /health summary="Health" tier="read_only" cost=0 auth="public"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}
`,
      "utf8"
    );

    const env = { ...process.env, BLOODWORKER_TRUST_DIR: trustDir };
    const vRes = spawnSync(process.execPath, [CLI_BIN, "verify", svcDir, "--json"], {
      cwd: ROOT_DIR,
      env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.equal(vRes.status, 0, `Expected verify exit 0, got ${vRes.status}: ${vRes.stderr}`);
    const vJson = JSON.parse(vRes.stdout);
    assert.ok(vJson.runId);

    const evPath = path.join(svcDir, ".drippy", "runs", vJson.runId, "evidence.json");
    const ev = JSON.parse(fs.readFileSync(evPath, "utf8"));
    ev.gates.G3.reason = "tampered_after_signing";
    fs.writeFileSync(evPath, JSON.stringify(ev, null, 2), "utf8");

    const rRes = spawnSync(
      process.execPath,
      [CLI_BIN, "release", "check", "--run", vJson.runId, "--dir", svcDir, "--target", "local", "--json"],
      {
        cwd: ROOT_DIR,
        env,
        encoding: "utf8",
      }
    );
    assert.equal(rRes.status, 1, `Expected release check exit 1 on tampered evidence, got ${rRes.status}`);
    const rJson = JSON.parse(rRes.stdout);
    assert.equal(rJson.ok, false);
    assert.equal(rJson.code, "EVIDENCE_SIGNATURE_INVALID");
  });
});
