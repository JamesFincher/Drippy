/**
 * BloodWorker v3.2.2 — R2 Media Vault Primitives End-to-End Verification Suite
 *
 * Covers:
 *   1. Auto-bundling of `.bw/<svc>/runtime/r2-presign.ts` when `@bloodworker.binding kind="blob"` is used
 *   2. `bw_r2_get_range` (Domain 5 opcode 6): magic-byte inspection (`RIFF`/`WAVE`, `fLaC`),
 *      non-zero offset, past-EOF offset, missing key, out-of-bounds length rejection (`422 INVALID_RANGE`),
 *      transient read-failure fail-closed (`502 R2_RANGE_READ_FAILED`), and ReadOnly scope access
 *   3. `bw_r2_list` (Domain 5 opcode 7): prefix filtering, pagination (`limit`, `cursor`, `truncated`),
 *      traversal prefix rejection (`400 INVALID_OBJECT_KEY`), and malformed cursor (`400 INVALID_CURSOR`)
 *   4. `bw_r2_delete_many` (Domain 5 opcode 8): single-call batch delete, effect-batch JSON breakout injection
 *      blocking (`422 INVALID_KEYS`), fail-closed traversal rejection preserving valid keys, and ReadOnly/simulate denial
 *   5. `bw_r2_delete_prefix` (Domain 5 opcode 9): paginated prefix wipe bounded by `max_keys`,
 *      empty/traversal prefix rejection (`400 INVALID_OBJECT_KEY`), partial-failure `anyMutatingSucceeded: true`,
 *      direct-S3 `//` key non-livelock cleanup, and ReadOnly/simulate denial
 *   6. `verifyService` with `@bloodworker.validate` + `@bloodworker.example` on a `bw_r2_get_range` route
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildService, verifyService } from "../cli/index.mjs";
import { loadEsbuild } from "../cli/scenarios/miniflare-loader.mjs";
import { bootSingleWorker } from "../cli/scenarios/single-worker-runner.mjs";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function loadServiceBindingsModule() {
  const esbuild = loadEsbuild();
  const res = await esbuild.build({
    entryPoints: [path.join(ROOT_DIR, "runtime/worker/service-bindings.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    write: false,
  });
  const code = res.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`);
}

const ADMIN_KEY = "bw-test-admin-v322";
const RO_KEY = "bw-test-ro-v322";
const API_KEYS_JSON = JSON.stringify({
  [ADMIN_KEY]: { principal: "studio-admin", scope: "admin", tier: "pro" },
  [RO_KEY]: { principal: "studio-viewer", scope: "read_only", tier: "free" },
});

const SERVICE_BLOOD = `namespace media_vault_test

// @bloodworker.service name="media-vault-test" version="1.0.0" description="v3.2.2 R2 range/list/batch-delete E2E" auth="required"
// @bloodworker.binding kind="blob" name="STUDIO_MEDIA"

/// @bloodworker.route PUT /v1/objects/{key} tier="mutating" cost=1 summary="Upload base64 object to R2"
pub fn put_object(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let key = bw_json_str(ctx.body, "key") ?? ""
        let data_b64 = bw_json_str(ctx.body, "data_b64") ?? ""
        let ct = bw_json_str(ctx.body, "content_type") ?? "application/octet-stream"
        return bw_await(bw_r2_put_b64("STUDIO_MEDIA", key, data_b64, ct))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route POST /v1/range tier="read_only" cost=0 summary="Read byte range for magic-byte inspection"
/// @bloodworker.validate key:str(1..1024) offset:int(0..100000000) length:int(0..100000)
/// @bloodworker.example {"key":"uploads/master.wav","offset":0,"length":16}
pub fn read_range(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let key = bw_json_str(ctx.body, "key") ?? ""
        let offset = bw_json_i64(ctx.body, "offset") ?? 0i64
        let length = bw_json_i64(ctx.body, "length") ?? 16i64
        let off_u64 = if offset < 0i64 { 0u64 } else { offset.to_u64() }
        let len_u32 = if length < 0i64 { 0u32 } else { length.to_u32() }
        return bw_await(bw_r2_get_range("STUDIO_MEDIA", key, off_u64, len_u32))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    let found = bw_json_bool(res, "found") ?? false
    if !found {
        return bw_json(200u16, res)
    }
    bw_json(200u16, res)
}

/// @bloodworker.route POST /v1/check-wav tier="read_only" cost=0 summary="Fail-closed WAV RIFF magic-byte validator"
/// @bloodworker.validate key:str(1..1024)
/// @bloodworker.example {"key":"uploads/master.wav"}
/// @bloodworker.returns status=200
/// @bloodworker.returns status=404
/// @bloodworker.returns status=422
pub fn check_wav(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let key = bw_json_str(ctx.body, "key") ?? ""
        return bw_await(bw_r2_get_range("STUDIO_MEDIA", key, 0u64, 16u32))
    }
    let res = ctx.effect_result(0u64) ?? "{}"
    let found = bw_json_bool(res, "found") ?? false
    if !found {
        return bw_json(404u16, "{\\"code\\":\\"R2_OBJECT_NOT_FOUND\\",\\"error\\":\\"Object not found\\"}")
    }
    let hex = bw_json_str(res, "hex") ?? ""
    if !hex.starts_with("52494646") {
        return bw_json(422u16, "{\\"code\\":\\"INVALID_WAV_HEADER\\",\\"error\\":\\"Expected RIFF WAV magic bytes\\"}")
    }
    bw_json(200u16, res)
}

/// @bloodworker.route POST /v1/uploads/{id}/presign tier="mutating" cost=1 summary="Mint SigV4 presigned PUT URL"
/// @bloodworker.validate content_type:str(1..120)
/// @bloodworker.example {"content_type":"audio/wav"}
pub fn presign_upload(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let id = ctx.path_param("id") ?? "sample_1"
        let ct = bw_json_str(ctx.body, "content_type") ?? "audio/wav"
        return bw_await(bw_r2_presign_put("STUDIO_MEDIA", "uploads/\${id}.wav", ct, 600u32))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route POST /v1/list tier="read_only" cost=0 summary="List objects under prefix"
pub fn list_objects(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let prefix = bw_json_str(ctx.body, "prefix") ?? ""
        let limit = bw_json_i64(ctx.body, "limit") ?? 100i64
        let cursor = bw_json_str(ctx.body, "cursor") ?? ""
        let lim_u32 = if limit < 0i64 { 0u32 } else { limit.to_u32() }
        return bw_await(bw_r2_list("STUDIO_MEDIA", prefix, lim_u32, cursor))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route POST /v1/delete-many tier="mutating" cost=1 summary="Batch delete explicit R2 keys"
pub fn delete_many(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let keys_json = bw_json_str(ctx.body, "keys_json") ?? "[]"
        return bw_await(bw_r2_delete_many("STUDIO_MEDIA", keys_json))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route POST /v1/delete-prefix tier="mutating" cost=1 summary="Delete all R2 keys under prefix"
pub fn delete_prefix(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let prefix = bw_json_str(ctx.body, "prefix") ?? ""
        let max_keys = bw_json_i64(ctx.body, "max_keys") ?? 1000i64
        let mk_u32 = if max_keys < 0i64 { 0u32 } else { max_keys.to_u32() }
        return bw_await(bw_r2_delete_prefix("STUDIO_MEDIA", prefix, mk_u32))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}
`;

test("v3.2.2 R2 media vault: auto-bundled r2-presign.ts + live workerd get_range, list, delete_many, and delete_prefix", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v322-r2-vault-"));
  let booted = null;
  try {
    fs.writeFileSync(path.join(tmpDir, "service.blood"), SERVICE_BLOOD);
    const build = buildService(tmpDir, { opt: "z", lto: "full", skipBloodCheck: false });

    // 1. Confirm `kind="blob"` automatically bundles `r2-presign.ts` alongside `service-bindings.ts`
    const runtimeDir = path.join(build.outDir, "runtime");
    assert.equal(fs.existsSync(path.join(runtimeDir, "r2-presign.ts")), true, "r2-presign.ts must be auto-bundled");
    assert.equal(fs.existsSync(path.join(runtimeDir, "service-bindings.ts")), true, "service-bindings.ts must be auto-bundled");

    booted = await bootSingleWorker({
      cwd: build.outDir,
      devMode: false,
      extraVars: {
        BLOODWORKER_API_KEYS: API_KEYS_JSON,
      },
    });

    const post = async (urlPath, body, { key = ADMIN_KEY, method = "POST", simulate = false } = {}) => {
      const headers = {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      };
      const url = simulate ? `${booted.baseUrl}${urlPath}?simulate=true` : `${booted.baseUrl}${urlPath}`;
      const res = await fetch(url, {
        method,
        headers,
        body: JSON.stringify(body),
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text };
      }
      return { status: res.status, json };
    };

    // Seed fake WAV (RIFF....WAVEfmt ), FLAC (fLaC....), and multi-file track tree
    const wavBytes = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.from([0x24, 0x00, 0x00, 0x00]),
      Buffer.from("WAVEfmt ", "ascii"),
      Buffer.alloc(64, 0x55),
    ]);
    const flacBytes = Buffer.concat([Buffer.from("fLaC", "ascii"), Buffer.alloc(32, 0xaa)]);

    const seedFiles = [
      { key: "uploads/master.wav", data: wavBytes, ct: "audio/wav" },
      { key: "stems/trk_1/vocals.flac", data: flacBytes, ct: "audio/flac" },
      { key: "stems/trk_1/drums.flac", data: flacBytes, ct: "audio/flac" },
      { key: "stems/trk_1/bass.flac", data: flacBytes, ct: "audio/flac" },
      { key: "stems/trk_1/other.flac", data: flacBytes, ct: "audio/flac" },
      { key: "audio/trk_1.wav", data: wavBytes, ct: "audio/wav" },
      { key: "covers/trk_1.webp", data: Buffer.from("RIFF\x00\x00\x00\x00WEBP"), ct: "image/webp" },
      { key: "audio/trk_2.wav", data: wavBytes, ct: "audio/wav" },
    ];
    for (const f of seedFiles) {
      const up = await post("/v1/objects/seed", { key: f.key, data_b64: f.data.toString("base64"), content_type: f.ct }, { method: "PUT" });
      assert.equal(up.status, 200, `seed ${f.key} failed: ${JSON.stringify(up.json)}`);
      assert.equal(up.json.ok, true);
    }

    // 2. `bw_r2_get_range`: magic-byte check under ReadOnly scope
    const wavHead = await post("/v1/range", { key: "uploads/master.wav", offset: 0, length: 16 }, { key: RO_KEY });
    assert.equal(wavHead.status, 200);
    assert.equal(wavHead.json.found, true);
    assert.equal(wavHead.json.size, wavBytes.length);
    assert.equal(wavHead.json.bytes_read, 16);
    assert.equal(wavHead.json.content_type, "audio/wav");
    assert.ok(wavHead.json.hex.startsWith("52494646"), `expected RIFF hex prefix, got ${wavHead.json.hex}`);
    assert.equal(wavHead.json.hex.slice(16, 24), "57415645", "expected WAVE at bytes 8..12");

    // Non-zero offset read + fLaC magic-byte check + fail-closed /v1/check-wav check
    const checkWavOk = await post("/v1/check-wav", { key: "uploads/master.wav" }, { key: RO_KEY });
    assert.equal(checkWavOk.status, 200);
    const checkWavRejectFlac = await post("/v1/check-wav", { key: "stems/trk_1/vocals.flac" }, { key: RO_KEY });
    assert.equal(checkWavRejectFlac.status, 422);
    assert.equal(checkWavRejectFlac.json.code, "INVALID_WAV_HEADER");

    const flacHead = await post("/v1/range", { key: "stems/trk_1/vocals.flac", offset: 0, length: 4 }, { key: RO_KEY });
    assert.equal(flacHead.status, 200);
    assert.equal(flacHead.json.found, true);
    assert.equal(flacHead.json.hex, "664c6143");

    const waveSlice = await post("/v1/range", { key: "uploads/master.wav", offset: 8, length: 4 }, { key: RO_KEY });
    assert.equal(waveSlice.status, 200);
    assert.equal(waveSlice.json.bytes_read, 4);
    assert.equal(waveSlice.json.hex, "57415645");
    assert.equal(Buffer.from(waveSlice.json.base64, "base64").toString("ascii"), "WAVE");

    // Past-EOF offset returns found=true, bytes_read=0 without throwing
    const pastEof = await post("/v1/range", { key: "uploads/master.wav", offset: 99999, length: 16 }, { key: RO_KEY });
    assert.equal(pastEof.status, 200);
    assert.equal(pastEof.json.found, true);
    assert.equal(pastEof.json.bytes_read, 0);
    assert.equal(pastEof.json.hex, "");

    // Missing object returns found=false
    const missingRange = await post("/v1/range", { key: "uploads/does-not-exist.wav", offset: 0, length: 16 }, { key: RO_KEY });
    assert.equal(missingRange.status, 200);
    assert.equal(missingRange.json.found, false);

    // Invalid range length rejected with 422 INVALID_RANGE
    const badLenZero = await post("/v1/range", { key: "uploads/master.wav", offset: 0, length: 0 }, { key: RO_KEY });
    assert.equal(badLenZero.status, 422);
    assert.equal(badLenZero.json.code, "INVALID_RANGE");
    const badLenBig = await post("/v1/range", { key: "uploads/master.wav", offset: 0, length: 70000 }, { key: RO_KEY });
    assert.equal(badLenBig.status, 422);
    assert.equal(badLenBig.json.code, "INVALID_RANGE");

    // 3. `bw_r2_list`: prefix pagination + traversal rejection under ReadOnly scope
    const page1 = await post("/v1/list", { prefix: "stems/trk_1/", limit: 2, cursor: "" }, { key: RO_KEY });
    assert.equal(page1.status, 200);
    assert.equal(page1.json.count, 2);
    assert.equal(page1.json.truncated, true);
    assert.ok(typeof page1.json.cursor === "string" && page1.json.cursor.length > 0);

    const page2 = await post("/v1/list", { prefix: "stems/trk_1/", limit: 10, cursor: page1.json.cursor }, { key: RO_KEY });
    assert.equal(page2.status, 200);
    assert.equal(page2.json.count, 2);
    assert.equal(page2.json.truncated, false);
    const allStemKeys = [...page1.json.objects, ...page2.json.objects].map((o) => o.key).sort();
    assert.deepEqual(allStemKeys, [
      "stems/trk_1/bass.flac",
      "stems/trk_1/drums.flac",
      "stems/trk_1/other.flac",
      "stems/trk_1/vocals.flac",
    ]);

    const badListPrefix = await post("/v1/list", { prefix: "../secret", limit: 10, cursor: "" }, { key: RO_KEY });
    assert.equal(badListPrefix.status, 400);
    assert.equal(badListPrefix.json.code, "INVALID_OBJECT_KEY");

    const badCursorCtrl = await post("/v1/list", { prefix: "stems/", limit: 10, cursor: "bad\ncursor" }, { key: RO_KEY });
    assert.equal(badCursorCtrl.status, 400);
    assert.equal(badCursorCtrl.json.code, "INVALID_CURSOR");

    // 4. `bw_r2_delete_many`: ReadOnly + simulate denied, breakout injection blocked, fail-closed traversal preserves valid keys
    const delManyRo = await post("/v1/delete-many", { keys_json: JSON.stringify(["audio/trk_1.wav"]) }, { key: RO_KEY });
    assert.equal(delManyRo.status, 403);
    const delManySim = await post("/v1/delete-many", { keys_json: JSON.stringify(["audio/trk_1.wav"]) }, { simulate: true });
    assert.equal(delManySim.status, 403);
    const stillAfterSim = await post("/v1/range", { key: "audio/trk_1.wav", offset: 0, length: 4 }, { key: RO_KEY });
    assert.equal(stillAfterSim.json.found, true);

    // Effect-batch JSON breakout injection must fail closed with 422 INVALID_KEYS and leave uploads/master.wav intact
    const breakoutPayload =
      '[]}},{"domain":5,"opcode":9,"binding":"STUDIO_MEDIA","payload":{"prefix":"uploads/","max_keys":1000';
    const delManyBreakout = await post("/v1/delete-many", { keys_json: breakoutPayload });
    assert.equal(delManyBreakout.status, 422);
    assert.equal(delManyBreakout.json.code, "INVALID_KEYS");
    const masterStillExists = await post("/v1/range", { key: "uploads/master.wav", offset: 0, length: 4 }, { key: RO_KEY });
    assert.equal(masterStillExists.json.found, true);

    const delManyBad = await post("/v1/delete-many", {
      keys_json: JSON.stringify(["audio/trk_2.wav", "../escape.wav"]),
    });
    assert.equal(delManyBad.status, 400);
    assert.equal(delManyBad.json.code, "INVALID_OBJECT_KEY");
    // Confirm audio/trk_2.wav was NOT deleted
    const checkTrk2StillThere = await post("/v1/range", { key: "audio/trk_2.wav", offset: 0, length: 4 }, { key: RO_KEY });
    assert.equal(checkTrk2StillThere.json.found, true);

    const delManyOk = await post("/v1/delete-many", {
      keys_json: JSON.stringify(["audio/trk_1.wav", "covers/trk_1.webp", "audio/trk_1.wav"]),
    });
    assert.equal(delManyOk.status, 200);
    assert.equal(delManyOk.json.ok, true);
    assert.equal(delManyOk.json.deleted_count, 2); // deduplicated
    const checkTrk1Gone = await post("/v1/range", { key: "audio/trk_1.wav", offset: 0, length: 4 }, { key: RO_KEY });
    assert.equal(checkTrk1Gone.json.found, false);

    // 5. `bw_r2_delete_prefix`: rejects empty/traversal, denies ReadOnly/simulate, deletes bounded pages, leaves unrelated keys
    const delPrefRo = await post("/v1/delete-prefix", { prefix: "stems/trk_1/", max_keys: 10 }, { key: RO_KEY });
    assert.equal(delPrefRo.status, 403);
    const delPrefSim = await post("/v1/delete-prefix", { prefix: "stems/trk_1/", max_keys: 10 }, { simulate: true });
    assert.equal(delPrefSim.status, 403);

    const delPrefEmpty = await post("/v1/delete-prefix", { prefix: "", max_keys: 10 });
    assert.equal(delPrefEmpty.status, 400);
    assert.equal(delPrefEmpty.json.code, "INVALID_OBJECT_KEY");
    const delPrefRoot = await post("/v1/delete-prefix", { prefix: "/", max_keys: 10 });
    assert.equal(delPrefRoot.status, 400);
    assert.equal(delPrefRoot.json.code, "INVALID_OBJECT_KEY");

    // Bounded delete (max_keys=2 deletes first 2 stems, leaving 2)
    const delPrefPart1 = await post("/v1/delete-prefix", { prefix: "stems/trk_1/", max_keys: 2 });
    assert.equal(delPrefPart1.status, 200);
    assert.equal(delPrefPart1.json.ok, true);
    assert.equal(delPrefPart1.json.deleted_count, 2);
    assert.equal(delPrefPart1.json.truncated, true);

    // Second call finishes wiping stems/trk_1/
    const delPrefPart2 = await post("/v1/delete-prefix", { prefix: "stems/trk_1/", max_keys: 100 });
    assert.equal(delPrefPart2.status, 200);
    assert.equal(delPrefPart2.json.deleted_count, 2);
    assert.equal(delPrefPart2.json.truncated, false);

    // Verify stems/trk_1/ is now empty while audio/trk_2.wav and uploads/master.wav remain intact
    const listAfter = await post("/v1/list", { prefix: "stems/trk_1/", limit: 10, cursor: "" }, { key: RO_KEY });
    assert.equal(listAfter.json.count, 0);
    const trk2Final = await post("/v1/range", { key: "audio/trk_2.wav", offset: 0, length: 4 }, { key: RO_KEY });
    assert.equal(trk2Final.json.found, true);
    assert.equal(trk2Final.json.hex, "52494646");

    // 6. Verify `verifyService` passes cleanly WITH `--e2e` (proving R2 presign synthetic local stubs + opcodes 6..9 mocks)
    const verifyRes = verifyService(tmpDir, { strict: false, e2e: true, recordEvidence: false });
    assert.equal(verifyRes.report.ok, true, "verifyService --e2e must pass with bw_r2_presign_put and bw_r2_get_range");
    assert.ok(verifyRes.report.bloodTest.passed > 0, "bloodTest must execute and pass mocked route tests");
  } finally {
    if (booted) await booted.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v3.2.2 execR2Binding fail-closed durability: transient range error, partial delete_prefix fencing, direct-S3 // keys & invalid cursor", async () => {
  const { execR2Binding } = await loadServiceBindingsModule();
  const baseCtx = {
    env: {},
    req: { principal: "studio-admin", scope: "admin", dryRun: false, simulate: false, isLocalDev: false, bodyBytes: new Uint8Array(0) },
  };

  // A. Transient r2.get() error when offset < head.size MUST fail closed (502 R2_RANGE_READ_FAILED), NOT bytes_read=0
  const transientR2 = {
    async get() {
      throw new Error("transient R2 storage timeout");
    },
    async head() {
      return { size: 4096, etag: "e1", httpMetadata: { contentType: "audio/wav" } };
    },
    async put() { return null; },
    async delete() {},
  };
  const rangeFail = await execR2Binding(
    { domain: 5, opcode: 6, binding: "MEDIA", payload: { key: "uploads/song.wav", offset: 0, length: 16 } },
    { ...baseCtx, env: { MEDIA: transientR2 } }
  );
  assert.equal(rangeFail.ok, false);
  assert.equal(rangeFail.status, 502);
  assert.equal(JSON.parse(new TextDecoder().decode(rangeFail.bodyBytes)).code, "R2_RANGE_READ_FAILED");

  // Past-EOF error when offset >= head.size returns clean found=true, bytes_read=0
  const rangeEof = await execR2Binding(
    { domain: 5, opcode: 6, binding: "MEDIA", payload: { key: "uploads/song.wav", offset: 4096, length: 16 } },
    { ...baseCtx, env: { MEDIA: transientR2 } }
  );
  assert.equal(rangeEof.ok, true);
  assert.equal(JSON.parse(rangeEof.result).bytes_read, 0);

  // B. Multi-page delete_prefix partial failure after page 1 returns 502 + anyMutatingSucceeded: true
  let pageCalls = 0;
  const partialFailR2 = {
    async get() { return null; },
    async put() { return null; },
    async list() {
      pageCalls++;
      if (pageCalls === 1) {
        return { objects: [{ key: "stems/trk_9/a.flac", size: 10 }], truncated: true, cursor: "c2" };
      }
      throw new Error("R2 list timeout on page 2");
    },
    async delete() {},
  };
  const partialRes = await execR2Binding(
    { domain: 5, opcode: 9, binding: "MEDIA", payload: { prefix: "stems/trk_9/", max_keys: 100 } },
    { ...baseCtx, env: { MEDIA: partialFailR2 } }
  );
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.status, 502);
  assert.equal(partialRes.anyMutatingSucceeded, true);
  assert.equal(JSON.parse(new TextDecoder().decode(partialRes.bodyBytes)).code, "R2_PARTIAL_DELETE_FAILED");

  // C. Direct-S3 keys containing `//` under prefix are deleted cleanly without livelocking pagination
  const deletedBatches = [];
  let s3Page = 0;
  const s3DoubleSlashR2 = {
    async get() { return null; },
    async put() { return null; },
    async list() {
      s3Page++;
      if (s3Page === 1) {
        return { objects: [{ key: "stems/trk_9//00.flac", size: 10 }], truncated: true, cursor: "next" };
      }
      return { objects: [{ key: "stems/trk_9/vocals.flac", size: 10 }], truncated: false };
    },
    async delete(keys) {
      deletedBatches.push(keys);
    },
  };
  const s3Res = await execR2Binding(
    { domain: 5, opcode: 9, binding: "MEDIA", payload: { prefix: "stems/trk_9/", max_keys: 100 } },
    { ...baseCtx, env: { MEDIA: s3DoubleSlashR2 } }
  );
  assert.equal(s3Res.ok, true);
  assert.equal(JSON.parse(s3Res.result).deleted_count, 2);
  assert.deepEqual(deletedBatches, [["stems/trk_9//00.flac"], ["stems/trk_9/vocals.flac"]]);

  // D. R2 list invalid cursor throw (10023) maps to 400 INVALID_CURSOR (not 500)
  const badCursorR2 = {
    async get() { return null; },
    async put() { return null; },
    async delete() {},
    async list() {
      throw new Error("list: Invalid cursor (10023)");
    },
  };
  const listErr = await execR2Binding(
    { domain: 5, opcode: 7, binding: "MEDIA", payload: { prefix: "stems/", limit: 10, cursor: "tampered_cursor" } },
    { ...baseCtx, env: { MEDIA: badCursorR2 } }
  );
  assert.equal(listErr.ok, false);
  assert.equal(listErr.status, 400);
  assert.equal(JSON.parse(new TextDecoder().decode(listErr.bodyBytes)).code, "INVALID_CURSOR");
});
