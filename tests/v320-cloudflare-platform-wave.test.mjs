/**
 * BloodWorker v3.2.0 — Cloudflare Platform Wave End-to-End Verification Suite
 *
 * Covers all 4 v3.2.0 Cloudflare Platform Wave capabilities in real Blood 0.0.30 + workerd (Miniflare v5):
 *   1. R2 Presigned PUT/GET URLs (pure Web Crypto AWS SigV4: deterministic vector, RFC 3986 encoding,
 *      signed content-type header, TTL bounds, key traversal fail-closed, ReadOnly/dry_run/simulate isolation)
 *   2. Native Cloudflare Workflows (@bloodworker.binding kind="workflow", auto-re-exported WorkflowEntrypoint,
 *      wrangler.jsonc + env.generated.d.ts, live create -> status -> send_event -> complete & terminate)
 *   3. Cloudflare Images (@bloodworker.binding kind="image|images", bw_images_info_r2, bw_images_transform_r2,
 *      and zero-buffering 251u8 bw_images_stream_r2_resp edge stream)
 *   4. Workers Analytics Engine (@bloodworker.binding kind="analytics|analytics_engine", bw_analytics_write,
 *      CF point limits validation, ReadOnly/simulate write blocking)
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { generateCloudflareConfigTs, generateWranglerJsoncForEnv } from "../cli/cloudflare-config.mjs";
import { generateEnvDts, generateWorkerTs, generateWranglerJsonc } from "../cli/codegen-worker.mjs";
import { buildService, verifyService } from "../cli/index.mjs";
import { parseBloodSpec } from "../cli/parser.mjs";
import { bootSingleWorker } from "../cli/scenarios/single-worker-runner.mjs";
import { createR2PresignedUrl, isSafePresignR2Key } from "../runtime/worker/r2-presign.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

// Valid 1x1 RGBA PNG (68 bytes)
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

test("v3.2.0 Web Crypto AWS SigV4 R2 presigner: deterministic signature, RFC 3986 encoding, and fail-closed bounds", async () => {
  assert.equal(isSafePresignR2Key("stems/track_01/drums.wav"), true);
  assert.equal(isSafePresignR2Key("tracks/take 1 (final) + mix.wav"), true);
  assert.equal(isSafePresignR2Key("../secrets.txt"), false);
  assert.equal(isSafePresignR2Key("a/../b.wav"), false);
  assert.equal(isSafePresignR2Key("a/./b.wav"), false);
  assert.equal(isSafePresignR2Key("./b.wav"), false);
  assert.equal(isSafePresignR2Key("a//b.wav"), false);
  assert.equal(isSafePresignR2Key("a/%2e./b.wav"), false);
  assert.equal(isSafePresignR2Key("/leading.wav"), false);
  assert.equal(isSafePresignR2Key("bad\\slash.wav"), false);
  assert.equal(isSafePresignR2Key("a".repeat(1025)), false);
  assert.equal(isSafePresignR2Key("é".repeat(513)), false);
  assert.equal(isSafePresignR2Key(""), false);

  // Independent Node node:crypto AWS SigV4 reference verifier (proves exact key derivation, canonical request, and signature)
  const hmacRef = (key, data) => crypto.createHmac("sha256", key).update(data).digest();
  const sha256Ref = (data) => crypto.createHash("sha256").update(data).digest("hex");
  const computeExpectedSigV4 = ({ method, host, canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, amzDate, dateStamp, secretAccessKey }) => {
    const canonicalRequest = [method, canonicalUri, canonicalQuery, canonicalHeaders, signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
    const scope = `${dateStamp}/auto/s3/aws4_request`;
    const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Ref(canonicalRequest)].join("\n");
    const kDate = hmacRef(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmacRef(kDate, "auto");
    const kService = hmacRef(kRegion, "s3");
    const kSigning = hmacRef(kService, "aws4_request");
    return crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  };

  const fixedNow = new Date("2027-01-01T12:00:00.000Z");
  const get1 = await createR2PresignedUrl({
    accountId: "0123456789abcdef0123456789abcdef",
    bucket: "studio-media",
    key: "tracks/take 1 (final) + mix.wav",
    method: "GET",
    accessKeyId: "AKIA_TEST_KEY_ID",
    secretAccessKey: "TEST_SECRET_ACCESS_KEY_0123456789abcdef",
    expiresInSec: 600,
    now: fixedNow,
  });
  const get2 = await createR2PresignedUrl({
    accountId: "0123456789abcdef0123456789abcdef",
    bucket: "studio-media",
    key: "tracks/take 1 (final) + mix.wav",
    method: "GET",
    accessKeyId: "AKIA_TEST_KEY_ID",
    secretAccessKey: "TEST_SECRET_ACCESS_KEY_0123456789abcdef",
    expiresInSec: 600,
    now: fixedNow,
  });

  assert.equal(get1.url, get2.url, "SigV4 presigned URL must be deterministic for fixed timestamp");
  assert.equal(get1.method, "GET");
  assert.equal(get1.bucket, "studio-media");
  assert.equal(get1.expires_in, 600);
  assert.equal(get1.expires_at_ms, fixedNow.getTime() + 600_000);
  assert.deepEqual(get1.signed_headers, ["host"]);
  assert.ok(
    get1.url.startsWith(
      "https://0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com/studio-media/tracks/take%201%20%28final%29%20%2B%20mix.wav?"
    ),
    `Unexpected RFC 3986 path encoding: ${get1.url}`
  );
  const parsedGet = new URL(get1.url);
  assert.equal(parsedGet.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
  assert.equal(parsedGet.searchParams.get("X-Amz-Credential"), "AKIA_TEST_KEY_ID/20270101/auto/s3/aws4_request");
  assert.equal(parsedGet.searchParams.get("X-Amz-Date"), "20270101T120000Z");
  assert.equal(parsedGet.searchParams.get("X-Amz-Expires"), "600");
  assert.equal(parsedGet.searchParams.get("X-Amz-SignedHeaders"), "host");
  const expectedGetSig = computeExpectedSigV4({
    method: "GET",
    host: "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
    canonicalUri: "/studio-media/tracks/take%201%20%28final%29%20%2B%20mix.wav",
    canonicalQuery:
      "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA_TEST_KEY_ID%2F20270101%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20270101T120000Z&X-Amz-Expires=600&X-Amz-SignedHeaders=host",
    canonicalHeaders: "host:0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com\n",
    signedHeaders: "host",
    amzDate: "20270101T120000Z",
    dateStamp: "20270101",
    secretAccessKey: "TEST_SECRET_ACCESS_KEY_0123456789abcdef",
  });
  assert.equal(parsedGet.searchParams.get("X-Amz-Signature"), expectedGetSig);

  const put1 = await createR2PresignedUrl({
    accountId: "0123456789abcdef0123456789abcdef",
    bucket: "studio-media",
    key: "stems/bass.wav",
    method: "PUT",
    accessKeyId: "AKIA_TEST_KEY_ID",
    secretAccessKey: "TEST_SECRET_ACCESS_KEY_0123456789abcdef",
    expiresInSec: 900,
    contentType: "audio/wav;   rate=44100",
    now: fixedNow,
  });
  const parsedPut = new URL(put1.url);
  assert.equal(parsedPut.searchParams.get("X-Amz-SignedHeaders"), "content-type;host");
  assert.deepEqual(put1.signed_headers, ["content-type", "host"]);
  assert.equal(put1.content_type, "audio/wav; rate=44100");
  const expectedPutSig = computeExpectedSigV4({
    method: "PUT",
    host: "0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com",
    canonicalUri: "/studio-media/stems/bass.wav",
    canonicalQuery:
      "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIA_TEST_KEY_ID%2F20270101%2Fauto%2Fs3%2Faws4_request&X-Amz-Date=20270101T120000Z&X-Amz-Expires=900&X-Amz-SignedHeaders=content-type%3Bhost",
    canonicalHeaders:
      "content-type:audio/wav; rate=44100\nhost:0123456789abcdef0123456789abcdef.r2.cloudflarestorage.com\n",
    signedHeaders: "content-type;host",
    amzDate: "20270101T120000Z",
    dateStamp: "20270101",
    secretAccessKey: "TEST_SECRET_ACCESS_KEY_0123456789abcdef",
  });
  assert.equal(parsedPut.searchParams.get("X-Amz-Signature"), expectedPutSig);

  // Fail-closed validation checks & TTL clamping (60..3600s)
  const badAcct = await createR2PresignedUrl({
    accountId: "not-hex!",
    bucket: "studio-media",
    key: "a.wav",
    method: "GET",
    accessKeyId: "k",
    secretAccessKey: "s",
    expiresInSec: 300,
  });
  assert.equal(badAcct.ok, false);
  assert.equal(badAcct.code, "R2_PRESIGN_CONFIG_MISSING");

  const badKey = await createR2PresignedUrl({
    accountId: "0123456789abcdef0123456789abcdef",
    bucket: "studio-media",
    key: "../escape.wav",
    method: "GET",
    accessKeyId: "k",
    secretAccessKey: "s",
    expiresInSec: 300,
  });
  assert.equal(badKey.ok, false);
  assert.equal(badKey.code, "INVALID_OBJECT_KEY");

  const clampedLow = await createR2PresignedUrl({
    accountId: "0123456789abcdef0123456789abcdef",
    bucket: "studio-media",
    key: "ok.wav",
    method: "GET",
    accessKeyId: "k",
    secretAccessKey: "s",
    expiresInSec: 10,
    now: fixedNow,
  });
  assert.equal(clampedLow.ok, true);
  assert.equal(clampedLow.expires_in, 60);

  const clampedHigh = await createR2PresignedUrl({
    accountId: "0123456789abcdef0123456789abcdef",
    bucket: "studio-media",
    key: "ok.wav",
    method: "GET",
    accessKeyId: "k",
    secretAccessKey: "s",
    expiresInSec: 99999,
    now: fixedNow,
  });
  assert.equal(clampedHigh.ok, true);
  assert.equal(clampedHigh.expires_in, 3600);
});

test("v3.2.0 parser & codegen: workflow, images, analytics_engine directives, aliases, and fail-closed guards", () => {
  const validSource = `namespace studio_wave
// @bloodworker.service name="studio-wave" version="1.0.0" cors="*"
// @bloodworker.binding kind="r2" name="MEDIA" bucket="studio-media"
// @bloodworker.binding kind="workflow" name="MEDIA_WF" class_name="MediaJobWorkflow" workflow_name="studio-media-wf" handler="./ext/workflows.ts"
// @bloodworker.binding kind="image" name="IMAGES"
// @bloodworker.binding kind="analytics" name="METRICS" dataset="studio_jobs"

/// @bloodworker.route GET /health summary="Health" tier="read_only" cost=0 auth="public"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"ok\\":true}")
}
`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v320-parse-"));
  try {
    const svcPath = path.join(tmpDir, "service.blood");
    const spec = parseBloodSpec(validSource, svcPath, tmpDir);

    const wfB = spec.bindings.find((b) => b.name === "MEDIA_WF");
    assert.deepEqual(
      { kind: wfB?.kind, className: wfB?.className, resourceName: wfB?.resourceName, handler: wfB?.handler },
      { kind: "workflow", className: "MediaJobWorkflow", resourceName: "studio-media-wf", handler: "ext/workflows.ts" }
    );
    const imgB = spec.bindings.find((b) => b.name === "IMAGES");
    assert.equal(imgB?.kind, "images");
    const aeB = spec.bindings.find((b) => b.name === "METRICS");
    assert.equal(aeB?.kind, "analytics_engine");
    assert.equal(aeB?.resourceName, "studio_jobs");

    // Check wrangler.jsonc (both default & env-aware), cloudflare.config.ts, env.generated.d.ts, and worker.ts
    const wDefault = JSON.parse(generateWranglerJsonc(spec, tmpDir).replace(/^\/\/.*\n/, ""));
    assert.deepEqual(wDefault.workflows, [
      { name: "studio-media-wf", binding: "MEDIA_WF", class_name: "MediaJobWorkflow" },
    ]);
    assert.deepEqual(wDefault.images, { binding: "IMAGES" });
    assert.deepEqual(wDefault.analytics_engine_datasets, [{ binding: "METRICS", dataset: "studio_jobs" }]);

    const wStaging = JSON.parse(generateWranglerJsoncForEnv(spec, tmpDir, { env: "staging" }).replace(/^\/\/.*\n/, ""));
    assert.deepEqual(wStaging.workflows, [
      { name: "staging-studio-media-wf", binding: "MEDIA_WF", class_name: "MediaJobWorkflow" },
    ]);
    assert.deepEqual(wStaging.images, { binding: "IMAGES" });
    assert.deepEqual(wStaging.analytics_engine_datasets, [{ binding: "METRICS", dataset: "staging-studio_jobs" }]);

    const cfTs = generateCloudflareConfigTs(spec, tmpDir, { env: "prod" });
    assert.ok(cfTs.includes("MediaJobWorkflow: exports.workerEntrypoint()"));
    assert.ok(cfTs.includes("studio-media-wf"));
    assert.ok(cfTs.includes("studio_jobs"));

    const envDts = generateEnvDts(spec);
    assert.ok(envDts.includes("readonly MEDIA_WF: Workflow;"));
    assert.ok(envDts.includes("readonly IMAGES: ImagesBinding;"));
    assert.ok(envDts.includes("readonly METRICS: AnalyticsEngineDataset;"));
    assert.ok(envDts.includes("R2_ACCOUNT_ID?: string | undefined;"));
    assert.ok(envDts.includes("R2_ACCESS_KEY_ID?: string | undefined;"));
    assert.ok(envDts.includes("R2_SECRET_ACCESS_KEY?: string | undefined;"));

    const workerTs = generateWorkerTs(spec);
    assert.ok(workerTs.includes('import { MediaJobWorkflow } from "./ext/workflows";'));
    assert.ok(workerTs.includes("export { BwServiceDO, MediaJobWorkflow };"));
    assert.ok(workerTs.includes("registerBindingDriver(11, execWorkflowBinding);"));
    assert.ok(workerTs.includes("registerBindingDriver(12, execImagesBinding);"));
    assert.ok(workerTs.includes("registerBindingDriver(13, execAnalyticsBinding);"));
    assert.ok(workerTs.includes('"resourceName": "studio-media"'));

    // Fail-closed negative parser checks
    assert.throws(
      () =>
        parseBloodSpec(
          validSource.replace('class_name="MediaJobWorkflow"', 'class_name="BwServiceDO"'),
          svcPath,
          tmpDir
        ),
      /Invalid or missing @bloodworker\.binding class_name/
    );
    assert.throws(
      () =>
        parseBloodSpec(
          validSource.replace('handler="./ext/workflows.ts"', 'handler="../escape.ts"'),
          svcPath,
          tmpDir
        ),
      /Invalid @bloodworker\.binding workflow handler/
    );
    assert.throws(
      () =>
        parseBloodSpec(
          `${validSource.replace("/// @bloodworker.route", '// @bloodworker.binding kind="images" name="IMAGES_2"\n/// @bloodworker.route')}`,
          svcPath,
          tmpDir
        ),
      /at most one Images binding/
    );
    // Build-time missing workflow handler file check
    fs.writeFileSync(svcPath, validSource, "utf8");
    assert.throws(() => buildService(tmpDir, { fast: true }), /handler "ext\/workflows\.ts" not found/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("v3.2.0 live workerd E2E: R2 SigV4 presign, Cloudflare Workflows, Cloudflare Images, and Analytics Engine", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-v320-e2e-"));
  let server = null;
  try {
    fs.mkdirSync(path.join(tmpDir, "ext"), { recursive: true });

    const workflowsTs = `import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { GeneratedServiceEnv } from "../env.generated";

export interface MediaJobParams {
  prompt: string;
  key?: string;
}

export class MediaJobWorkflow extends WorkflowEntrypoint<GeneratedServiceEnv, MediaJobParams> {
  override async run(event: WorkflowEvent<MediaJobParams>, step: WorkflowStep): Promise<Record<string, unknown>> {
    const staged = await step.do("stage-job", async () => {
      return { prompt: event.payload.prompt, staged: true };
    });
    const callback = await step.waitForEvent<{ stem_url?: string }>("wait-modal-callback", {
      type: "modal-complete",
      timeout: "30 seconds",
    });
    return {
      ok: true,
      prompt: staged.prompt,
      stem_url: callback.payload?.stem_url ?? null,
    };
  }
}
`;
    fs.writeFileSync(path.join(tmpDir, "ext", "workflows.ts"), workflowsTs, "utf8");

    const serviceBlood = `namespace platform_wave_e2e

// @bloodworker.service name="platform-wave-e2e" version="1.0.0" auth="required" cors="*"
// @bloodworker.middleware cors, request_id
// @bloodworker.binding kind="r2" name="MEDIA" bucket="studio-media"
// @bloodworker.binding kind="workflow" name="MEDIA_WF" class_name="MediaJobWorkflow" workflow_name="studio-media-wf" handler="./ext/workflows.ts"
// @bloodworker.binding kind="images" name="IMAGES"
// @bloodworker.binding kind="analytics_engine" name="METRICS" dataset="studio_jobs"

/// @bloodworker.route GET /health summary="Health check" tier="read_only" cost=0 auth="public"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @bloodworker.route POST /v1/media/presign-put summary="Presign direct R2 PUT URL" tier="mutating" cost=1
/// @bloodworker.needs cf.R2
/// @bloodworker.validate key:str(1..180) content_type:str(3..120) expires_sec:int(60..3600)?
/// @bloodworker.example {"key":"stems/track1.wav","content_type":"audio/wav","expires_sec":600}
pub fn handle_presign_put(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let key = bw_json_str(ctx.body, "key") ?? ""
        let ct = bw_json_str(ctx.body, "content_type") ?? "application/octet-stream"
        let exp = (bw_json_i64(ctx.body, "expires_sec") ?? 600i64).to_u32()
        return bw_await(bw_r2_presign_put("MEDIA", key, ct, exp))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route GET /v1/media/presign-get summary="Presign direct R2 GET URL" tier="read_only" cost=1
/// @bloodworker.needs cf.R2
/// @bloodworker.extract query:key
pub fn handle_presign_get(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let key = ctx.query_param("key") ?? "stems/track1.wav"
        return bw_await(bw_r2_presign_get("MEDIA", key, 300u32))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route POST /v1/covers/{id} summary="Upload cover PNG to R2" tier="mutating" cost=1
/// @bloodworker.needs cf.R2
/// @bloodworker.extract path:id pattern="slug"
/// @bloodworker.validate data_b64:str(4..10000)
/// @bloodworker.example {"data_b64":"${TINY_PNG_B64}"}
pub fn handle_upload_cover(ctx: BwCtx) -> BwResp {
    let cid = ctx.path_param("id") ?? "cover"
    if !ctx.has_effects() {
        let b64 = bw_json_str(ctx.body, "data_b64") ?? ""
        return bw_await(bw_r2_put_b64("MEDIA", "covers/\${cid}.png", b64, "image/png"))
    }
    bw_json(201u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route GET /v1/covers/{id}/info summary="Inspect R2 image dimensions via CF Images" tier="read_only" cost=1
/// @bloodworker.needs cf.R2 cf.Images
/// @bloodworker.extract path:id pattern="slug"
pub fn handle_cover_info(ctx: BwCtx) -> BwResp {
    let cid = ctx.path_param("id") ?? "cover"
    if !ctx.has_effects() {
        return bw_await(bw_images_info_r2("IMAGES", "MEDIA", "covers/\${cid}.png"))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route GET /v1/covers/{id}/thumb summary="Transform R2 image to WebP base64 via CF Images" tier="read_only" cost=1
/// @bloodworker.needs cf.R2 cf.Images
/// @bloodworker.extract path:id pattern="slug"
pub fn handle_cover_thumb(ctx: BwCtx) -> BwResp {
    let cid = ctx.path_param("id") ?? "cover"
    if !ctx.has_effects() {
        return bw_await(bw_images_transform_r2(BwImageTransform {
            images_binding: "IMAGES",
            r2_binding: "MEDIA",
            r2_key: "covers/\${cid}.png",
            width: 32u32,
            height: 32u32,
            format: "image/webp",
            quality: 80u8,
        }))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route GET /v1/covers/{id}/stream summary="Zero-buffering R2 -> CF Images stream" tier="read_only" cost=1
/// @bloodworker.needs cf.R2 cf.Images
/// @bloodworker.extract path:id pattern="slug"
pub fn handle_cover_stream(ctx: BwCtx) -> BwResp {
    let cid = ctx.path_param("id") ?? "cover"
    bw_images_stream_r2_resp(
        BwImageTransform {
            images_binding: "IMAGES",
            r2_binding: "MEDIA",
            r2_key: "covers/\${cid}.png",
            width: 32u32,
            height: 32u32,
            format: "image/webp",
            quality: 80u8,
        },
        "{\\"Cache-Control\\":\\"public, max-age=3600\\"}",
    )
}

/// @bloodworker.route POST /v1/jobs summary="Start durable Cloudflare Workflow instance" tier="mutating" cost=1
/// @bloodworker.needs cf.Workflow
/// @bloodworker.validate id:str(1..64) prompt:str(1..120)
/// @bloodworker.example {"id":"job-1","prompt":"neon bassline"}
pub fn handle_create_job(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let jid = bw_json_str(ctx.body, "id") ?? ""
        let prompt = bw_json_str(ctx.body, "prompt") ?? ""
        let b = bw_json_obj()
        bw_obj_str(mut b, "prompt", prompt)
        return bw_await(bw_workflow_create("MEDIA_WF", jid, bw_obj_finish(mut b)))
    }
    bw_json(201u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route GET /v1/jobs/{id} summary="Read Cloudflare Workflow instance status" tier="read_only" cost=1
/// @bloodworker.needs cf.Workflow
/// @bloodworker.extract path:id pattern="slug"
pub fn handle_job_status(ctx: BwCtx) -> BwResp {
    let jid = ctx.path_param("id") ?? ""
    if !ctx.has_effects() {
        return bw_await(bw_workflow_status("MEDIA_WF", jid))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route POST /v1/jobs/{id}/event summary="Send event to waiting Cloudflare Workflow" tier="mutating" cost=1
/// @bloodworker.needs cf.Workflow
/// @bloodworker.extract path:id pattern="slug"
/// @bloodworker.validate stem_url:str(1..180)
/// @bloodworker.example {"stem_url":"r2://stems/mix.wav"}
pub fn handle_job_event(ctx: BwCtx) -> BwResp {
    let jid = ctx.path_param("id") ?? ""
    if !ctx.has_effects() {
        let url = bw_json_str(ctx.body, "stem_url") ?? ""
        let b = bw_json_obj()
        bw_obj_str(mut b, "stem_url", url)
        return bw_await(bw_workflow_send_event(BwWorkflowEvent {
            binding: "MEDIA_WF",
            instance_id: jid,
            event_type: "modal-complete",
            payload_json: bw_obj_finish(mut b),
        }))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route POST /v1/jobs/{id}/terminate summary="Terminate Cloudflare Workflow instance" tier="mutating" cost=1
/// @bloodworker.needs cf.Workflow
/// @bloodworker.extract path:id pattern="slug"
pub fn handle_job_terminate(ctx: BwCtx) -> BwResp {
    let jid = ctx.path_param("id") ?? ""
    if !ctx.has_effects() {
        return bw_await(bw_workflow_terminate("MEDIA_WF", jid))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}

/// @bloodworker.route POST /v1/metrics summary="Write Workers Analytics Engine datapoint" tier="mutating" cost=1
/// @bloodworker.needs cf.Analytics
/// @bloodworker.validate point:json
/// @bloodworker.example {"point":{"indexes":["gpu-l4"],"blobs":["ace-step","ok"],"doubles":[1420.5]}}
pub fn handle_write_metric(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let pt = bw_json_raw(ctx.body, "point") ?? "{}"
        return bw_await(bw_analytics_write("METRICS", pt))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{}")
}
`;
    fs.writeFileSync(path.join(tmpDir, "service.blood"), serviceBlood, "utf8");

    // 1. Build + verifyService --strict (Blood check, lint, test, @budget, ext/ tsc audit, WASM size)
    const ver = await verifyService(tmpDir, { strict: true, e2e: false, fast: true });
    assert.equal(ver.report.ok, true, `verifyService failed: ${JSON.stringify(ver.report)}`);

    const outDir = path.join(tmpDir, ".bw", "platform-wave-e2e");

    // 2. Max-strict tsc check on generated worker.ts + env.generated.d.ts + ext/workflows.ts
    const tscBin = path.join(ROOT_DIR, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
    const cfTypesDir = path.join(ROOT_DIR, "node_modules", "@cloudflare", "workers-types");
    const tmpTsCfg = path.join(outDir, "tsconfig.strict.test.json");
    fs.writeFileSync(
      tmpTsCfg,
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            lib: ["ES2022"],
            module: "ESNext",
            moduleResolution: "bundler",
            noEmit: true,
            strict: true,
            exactOptionalPropertyTypes: true,
            noUnusedLocals: true,
            skipLibCheck: true,
            types: [cfTypesDir],
          },
          files: ["runtime/wasm-modules.d.ts", "worker.ts", "env.generated.d.ts", "ext/workflows.ts"],
        },
        null,
        2
      ),
      "utf8"
    );
    const tscRes = spawnSync(tscBin, ["-p", tmpTsCfg, "--noEmit"], { cwd: outDir, encoding: "utf8" });
    fs.rmSync(tmpTsCfg, { force: true });
    assert.equal(
      tscRes.status,
      0,
      `Max-strict tsc failed on generated v3.2.0 Worker:\n${tscRes.stdout}\n${tscRes.stderr}`
    );

    // 3. Boot real workerd (Miniflare v5) with R2 SigV4 creds + Workflows + Images + Analytics Engine
    const apiKeys = JSON.stringify([
      { token: "tok_admin_v320", principal: "alice", scope: "admin", maxBudget: 5000, shards: ["*"] },
      { token: "tok_ro_v320", principal: "viewer", scope: "read_only", maxBudget: 5000, shards: ["*"] },
    ]);
    server = await bootSingleWorker({
      cwd: outDir,
      devMode: false,
      extraVars: {
        BLOODWORKER_API_KEYS: apiKeys,
        R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
        R2_ACCESS_KEY_ID: "AKIA_LIVE_WORKERD_TEST",
        R2_SECRET_ACCESS_KEY: "SECRET_LIVE_WORKERD_TEST_KEY_0123456789",
      },
    });
    const adminHdr = { Authorization: "Bearer tok_admin_v320", "Content-Type": "application/json" };
    const roHdr = { Authorization: "Bearer tok_ro_v320", "Content-Type": "application/json" };

    // --- 3A. R2 SigV4 Presigned PUT & GET ---
    const putPresign = await fetch(`${server.baseUrl}/v1/media/presign-put`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({ key: "stems/bass 01.wav", content_type: "audio/wav", expires_sec: 600 }),
    });
    assert.equal(putPresign.status, 200, `presign-put failed: ${await putPresign.clone().text()}`);
    const putJson = await putPresign.json();
    assert.equal(putJson.ok, true);
    assert.equal(putJson.method, "PUT");
    assert.equal(putJson.bucket, "studio-media");
    assert.equal(putJson.expires_in, 600);
    assert.ok(putJson.url.includes("/studio-media/stems/bass%2001.wav?"));
    assert.ok(putJson.url.includes("X-Amz-Algorithm=AWS4-HMAC-SHA256"));
    assert.ok(putJson.url.includes("content-type%3Bhost"));

    // ReadOnly can presign GET, cannot presign PUT
    const getPresignRo = await fetch(`${server.baseUrl}/v1/media/presign-get?key=stems/bass%2001.wav`, {
      headers: roHdr,
    });
    assert.equal(getPresignRo.status, 200);
    const getJson = await getPresignRo.json();
    assert.equal(getJson.ok, true);
    assert.equal(getJson.method, "GET");
    assert.equal(getJson.bucket, "studio-media");
    assert.ok(getJson.url.includes("X-Amz-Signature="));

    const putPresignRo = await fetch(`${server.baseUrl}/v1/media/presign-put`, {
      method: "POST",
      headers: roHdr,
      body: JSON.stringify({ key: "stems/hack.wav", content_type: "audio/wav" }),
    });
    assert.equal(putPresignRo.status, 403, "ReadOnly must be blocked from R2 presign PUT");

    // Simulate blocks presign PUT (CAP_DENIED), allows presign GET
    const putPresignSim = await fetch(`${server.baseUrl}/v1/media/presign-put?simulate=true`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({ key: "stems/sim.wav", content_type: "audio/wav" }),
    });
    assert.equal(putPresignSim.status, 403, "Simulate must block R2 presign PUT");

    // Traversal key fails closed
    const badKeyPresign = await fetch(`${server.baseUrl}/v1/media/presign-put`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({ key: "../escape.wav", content_type: "audio/wav" }),
    });
    assert.equal(badKeyPresign.status, 400);
    const badKeyJson = await badKeyPresign.json();
    assert.equal(badKeyJson.code, "INVALID_OBJECT_KEY");

    // --- 3B. Native Cloudflare Workflows (create -> status -> send_event -> complete & terminate) ---
    const createJob = await fetch(`${server.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({ id: "job-alpha", prompt: "analog synth arp" }),
    });
    assert.equal(createJob.status, 201, `workflow create failed: ${await createJob.clone().text()}`);
    const createJobJson = await createJob.json();
    assert.equal(createJobJson.ok, true);
    assert.equal(createJobJson.id, "job-alpha");

    // ReadOnly can inspect workflow status
    const statusRo = await fetch(`${server.baseUrl}/v1/jobs/job-alpha`, { headers: roHdr });
    assert.equal(statusRo.status, 200, `workflow status failed: ${await statusRo.clone().text()}`);
    const statusRoJson = await statusRo.json();
    assert.equal(statusRoJson.ok, true);
    assert.equal(statusRoJson.id, "job-alpha");

    // ReadOnly cannot send events or terminate
    const evRo = await fetch(`${server.baseUrl}/v1/jobs/job-alpha/event`, {
      method: "POST",
      headers: roHdr,
      body: JSON.stringify({ stem_url: "r2://denied" }),
    });
    assert.equal(evRo.status, 403);

    // Wait briefly until workflow reaches waiting state, then send modal-complete event
    const sendEv = await fetch(`${server.baseUrl}/v1/jobs/job-alpha/event`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({ stem_url: "r2://studio-media/stems/alpha.wav" }),
    });
    assert.equal(sendEv.status, 200, `workflow send_event failed: ${await sendEv.clone().text()}`);
    const sendEvJson = await sendEv.json();
    assert.equal(sendEvJson.ok, true);
    assert.equal(sendEvJson.delivered, true);

    // Poll workflow until complete (usually <300ms in Miniflare v5)
    let completed = null;
    for (let attempt = 0; attempt < 30; attempt++) {
      const stRes = await fetch(`${server.baseUrl}/v1/jobs/job-alpha`, { headers: roHdr });
      const stBody = await stRes.json();
      if (stBody.status === "complete") {
        completed = stBody;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(completed, "Workflow job-alpha should reach complete status after receiving modal-complete event");
    assert.equal(completed.output?.ok, true);
    assert.equal(completed.output?.prompt, "analog synth arp");
    assert.equal(completed.output?.stem_url, "r2://studio-media/stems/alpha.wav");

    // Terminate a second workflow instance
    const createJob2 = await fetch(`${server.baseUrl}/v1/jobs`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({ id: "job-beta", prompt: "cancel me" }),
    });
    assert.equal(createJob2.status, 201);
    const termRes = await fetch(`${server.baseUrl}/v1/jobs/job-beta/terminate`, {
      method: "POST",
      headers: adminHdr,
      body: "{}",
    });
    assert.equal(termRes.status, 200, `workflow terminate failed: ${await termRes.clone().text()}`);
    const termJson = await termRes.json();
    assert.equal(termJson.ok, true);
    assert.equal(termJson.terminated, true);

    // Missing workflow instance returns structured 404 WORKFLOW_NOT_FOUND (not uncaught 500)
    const missingWf = await fetch(`${server.baseUrl}/v1/jobs/does-not-exist`, { headers: roHdr });
    assert.equal(missingWf.status, 404, `Expected 404 for unknown workflow instance, got ${missingWf.status}: ${await missingWf.clone().text()}`);
    const missingWfJson = await missingWf.json();
    assert.equal(missingWfJson.code, "WORKFLOW_NOT_FOUND");

    // --- 3C. Cloudflare Images (info + transform_r2 + zero-buffering 251u8 stream + HEAD) ---
    const upCover = await fetch(`${server.baseUrl}/v1/covers/album-1`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({ data_b64: TINY_PNG_B64 }),
    });
    assert.equal(upCover.status, 201, `cover upload failed: ${await upCover.clone().text()}`);

    const infoRes = await fetch(`${server.baseUrl}/v1/covers/album-1/info`, { headers: roHdr });
    assert.equal(infoRes.status, 200, `images info failed: ${await infoRes.clone().text()}`);
    const infoJson = await infoRes.json();
    assert.equal(infoJson.ok, true);
    assert.equal(infoJson.format, "image/png");
    assert.equal(infoJson.width, 1);
    assert.equal(infoJson.height, 1);

    const thumbRes = await fetch(`${server.baseUrl}/v1/covers/album-1/thumb`, { headers: roHdr });
    assert.equal(thumbRes.status, 200, `images transform failed: ${await thumbRes.clone().text()}`);
    const thumbJson = await thumbRes.json();
    assert.equal(thumbJson.ok, true);
    assert.equal(thumbJson.content_type, "image/webp");
    assert.ok(thumbJson.size > 0 && typeof thumbJson.body_base64 === "string" && thumbJson.body_base64.length > 0);

    const streamRes = await fetch(`${server.baseUrl}/v1/covers/album-1/stream`, { headers: roHdr });
    assert.equal(streamRes.status, 200, `images stream failed: ${streamRes.status}`);
    assert.equal(streamRes.headers.get("content-type"), "image/webp");
    assert.equal(streamRes.headers.get("x-content-type-options"), "nosniff");
    assert.equal(streamRes.headers.get("cache-control"), "public, max-age=3600");
    const streamBytes = new Uint8Array(await streamRes.arrayBuffer());
    assert.ok(streamBytes.byteLength > 0, "Transformed image stream must return non-empty WebP bytes");

    // HEAD on 251u8 Images stream returns 200 with Content-Type and empty body (uses r2.head, skips billable transform)
    const headStream = await fetch(`${server.baseUrl}/v1/covers/album-1/stream`, { method: "HEAD", headers: roHdr });
    assert.equal(headStream.status, 200);
    assert.equal(headStream.headers.get("content-type"), "image/webp");
    assert.equal((await headStream.arrayBuffer()).byteLength, 0);

    // --- 3D. Workers Analytics Engine (writeDataPoint + validation + ReadOnly/simulate isolation) ---
    const metricOk = await fetch(`${server.baseUrl}/v1/metrics`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({
        point: { indexes: ["gpu-l4"], blobs: ["ace-step", "ok"], doubles: [1420.5, 1] },
      }),
    });
    assert.equal(metricOk.status, 200, `analytics write failed: ${await metricOk.clone().text()}`);
    const metricOkJson = await metricOk.json();
    assert.equal(metricOkJson.ok, true);
    assert.equal(metricOkJson.written, true);

    // Reject >1 index (Cloudflare Analytics Engine hard limit)
    const metricBadIdx = await fetch(`${server.baseUrl}/v1/metrics`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({
        point: { indexes: ["idx1", "idx2"], blobs: ["a"] },
      }),
    });
    assert.equal(metricBadIdx.status, 422);
    const metricBadIdxJson = await metricBadIdx.json();
    assert.equal(metricBadIdxJson.code, "INVALID_ANALYTICS_POINT");

    // Reject >16384 total blob bytes and non-primitive blob elements
    const metricHugeBlob = await fetch(`${server.baseUrl}/v1/metrics`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({
        point: { indexes: ["gpu-l4"], blobs: ["x".repeat(16385)] },
      }),
    });
    assert.equal(metricHugeBlob.status, 422);
    assert.equal((await metricHugeBlob.json()).code, "INVALID_ANALYTICS_POINT");

    const metricObjBlob = await fetch(`${server.baseUrl}/v1/metrics`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({
        point: { indexes: ["gpu-l4"], blobs: [{ nested: true }] },
      }),
    });
    assert.equal(metricObjBlob.status, 422);
    assert.equal((await metricObjBlob.json()).code, "INVALID_ANALYTICS_POINT");

    // Reject ReadOnly & simulate
    const metricRo = await fetch(`${server.baseUrl}/v1/metrics`, {
      method: "POST",
      headers: roHdr,
      body: JSON.stringify({ point: { indexes: ["gpu-l4"], blobs: ["denied"] } }),
    });
    assert.equal(metricRo.status, 403);

    const metricSim = await fetch(`${server.baseUrl}/v1/metrics?simulate=true`, {
      method: "POST",
      headers: adminHdr,
      body: JSON.stringify({ point: { indexes: ["gpu-l4"], blobs: ["sim"] } }),
    });
    assert.equal(metricSim.status, 403);

    // --- 3E. Non-prod BLOODWORKER_ENV=staging R2 presign bucket isolation ---
    await server.close();
    server = await bootSingleWorker({
      cwd: outDir,
      devMode: false,
      extraVars: {
        BLOODWORKER_ENV: "staging",
        BLOODWORKER_API_KEYS: apiKeys,
        R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef",
        R2_ACCESS_KEY_ID: "AKIA_LIVE_WORKERD_TEST",
        R2_SECRET_ACCESS_KEY: "SECRET_LIVE_WORKERD_TEST_KEY_0123456789",
      },
    });
    const stagingPresign = await fetch(`${server.baseUrl}/v1/media/presign-get?key=stems/test.wav`, {
      headers: roHdr,
    });
    assert.equal(stagingPresign.status, 200);
    const stagingJson = await stagingPresign.json();
    assert.equal(stagingJson.bucket, "staging-studio-media", "BLOODWORKER_ENV=staging must isolate presigned R2 bucket");
    assert.ok(stagingJson.url.includes("/staging-studio-media/stems/test.wav?"));
  } finally {
    if (server) await server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
