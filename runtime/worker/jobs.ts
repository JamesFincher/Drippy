/**
 * BloodWorker v3.1.0 Typed Async Background Jobs & Outbound HTTP-to-R2 Streaming Helper.
 *
 * Keeps `ext/middleware.ts` / `ext/jobs.ts` thin by providing:
 *   1. `streamHttpToR2(env, opts)` — zero-buffering outbound HTTP fetch streamed directly
 *      into a declared Cloudflare R2 bucket with SSRF host validation, R2 key traversal guards,
 *      byte-size enforcement, and optional `BwRoomDO` progress broadcasts.
 *   2. `registerBackgroundJob(name, handler)` & `dispatchBackgroundJob(ctx, env, name, payload)` —
 *      typed `ctx.waitUntil(...)` background job execution with structured error reporting.
 */

export interface R2PutBucketLike {
  put(
    key: string,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob,
    options?: { httpMetadata?: { contentType?: string } }
  ): Promise<{ key: string; size?: number; etag?: string } | null>;
}

export interface StreamHttpToR2Options {
  url: string;
  method?: string | undefined;
  headers?: Record<string, string> | undefined;
  body?: BodyInit | null | undefined;
  r2Binding: string;
  r2Key: string;
  contentType?: string | undefined;
  maxBytes?: number | undefined;
  allowLocalDev?: boolean | undefined;
  onProgress?: ((event: { stage: "fetching" | "streaming" | "stored" | "error"; bytes?: number; detail?: string }) => Promise<void> | void) | undefined;
}

export interface StreamHttpToR2Result {
  ok: boolean;
  status: number;
  r2Key: string;
  contentType: string;
  bytes: number;
  etag?: string | undefined;
  error?: string | undefined;
  code?: string | undefined;
}

const SAFE_R2_KEY_TRAVERSAL_RE = /(?:^|\/)\.\.(?:\/|$)/;
const ENCODED_TRAVERSAL_RE = /%2e%2e|%2f|%5c|%00/i;

export function isSafeJobR2Key(key: string): boolean {
  if (!key || key.length > 1024) return false;
  if (key.startsWith("/") || key.includes("\\")) return false;
  for (let i = 0; i < key.length; i++) {
    const c = key.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  if (SAFE_R2_KEY_TRAVERSAL_RE.test(key)) return false;
  if (ENCODED_TRAVERSAL_RE.test(key)) return false;
  return true;
}

function isPrivateIpv4(host: string): boolean {
  // Reject decimal/octal/hex single-integer IPv4 obfuscation (e.g. 2130706433, 0x7f000001)
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(host)) return true;
  const parts = host.split(".");
  if (parts.length !== 4) return false;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return false;
    const n = Number.parseInt(p, 10);
    if (n < 0 || n > 255) return false;
    nums.push(n);
  }
  const [a, b] = [nums[0]!, nums[1]!];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / IMDS
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateIpv6(rawHost: string): boolean {
  const h = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (!h.includes(":")) return false;
  const low = h.toLowerCase();
  if (low === "::" || low === "::1" || low === "0:0:0:0:0:0:0:0" || low === "0:0:0:0:0:0:0:1") return true;
  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or URL-normalized ::ffff:a9fe:a9fe)
  if (low.startsWith("::ffff:") || low.startsWith("0:0:0:0:0:ffff:")) return true;
  // ULA fc00::/7 (includes AWS IMDSv2 fd00:ec2::254), link-local fe80::/10, multicast ff00::/8
  const firstHextet = low.split(":")[0] || "";
  if (/^(?:fc|fd)[0-9a-f]{2}$/.test(firstHextet)) return true;
  if (/^fe[89ab][0-9a-f]$/.test(firstHextet)) return true;
  if (/^ff[0-9a-f]{2}$/.test(firstHextet)) return true;
  return false;
}

function isAllowedOutboundUrl(rawUrl: string, allowLocalDev: boolean): boolean {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" && !(allowLocalDev && u.protocol === "http:")) {
    return false;
  }
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host) return false;
  if (!allowLocalDev) {
    if (
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      isPrivateIpv4(host) ||
      isPrivateIpv6(host)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Streams an outbound HTTP response directly into a declared Cloudflare R2 bucket
 * without buffering the full payload into Worker isolate memory.
 */
export async function streamHttpToR2(
  env: Record<string, unknown>,
  opts: StreamHttpToR2Options
): Promise<StreamHttpToR2Result> {
  if (!isSafeJobR2Key(opts.r2Key)) {
    return {
      ok: false,
      status: 400,
      r2Key: opts.r2Key,
      contentType: opts.contentType || "application/octet-stream",
      bytes: 0,
      code: "INVALID_OBJECT_KEY",
      error: `Invalid R2 object key '${opts.r2Key}'`,
    };
  }
  const allowLocalDev = opts.allowLocalDev === true;
  if (!isAllowedOutboundUrl(opts.url, allowLocalDev)) {
    return {
      ok: false,
      status: 403,
      r2Key: opts.r2Key,
      contentType: opts.contentType || "application/octet-stream",
      bytes: 0,
      code: "OUTBOUND_URL_DENIED",
      error: `Outbound URL '${opts.url}' blocked by SSRF guard`,
    };
  }
  const r2 = env[opts.r2Binding] as R2PutBucketLike | undefined;
  if (!r2 || typeof r2.put !== "function") {
    return {
      ok: false,
      status: 503,
      r2Key: opts.r2Key,
      contentType: opts.contentType || "application/octet-stream",
      bytes: 0,
      code: "BINDING_UNAVAILABLE",
      error: `R2 binding '${opts.r2Binding}' unavailable`,
    };
  }

  await opts.onProgress?.({ stage: "fetching" });
  const resp = await fetch(opts.url, {
    method: opts.method || "GET",
    ...(opts.headers ? { headers: opts.headers } : {}),
    ...(opts.body !== undefined ? { body: opts.body } : {}),
    redirect: "manual",
  });
  if (!resp.ok || !resp.body) {
    const errText = await resp.text().catch(() => "");
    void opts.onProgress?.({ stage: "error", detail: `Upstream HTTP ${resp.status}` });
    return {
      ok: false,
      status: resp.status,
      r2Key: opts.r2Key,
      contentType: opts.contentType || "application/octet-stream",
      bytes: 0,
      code: "UPSTREAM_FETCH_FAILED",
      error: errText.slice(0, 256) || `Upstream returned HTTP ${resp.status}`,
    };
  }

  const contentLengthRaw = resp.headers.get("Content-Length");
  const declaredLen = contentLengthRaw ? Number.parseInt(contentLengthRaw, 10) : NaN;
  const maxBytes = typeof opts.maxBytes === "number" && opts.maxBytes > 0 ? opts.maxBytes : 100 * 1024 * 1024;
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    void resp.body.cancel();
    return {
      ok: false,
      status: 413,
      r2Key: opts.r2Key,
      contentType: opts.contentType || "application/octet-stream",
      bytes: 0,
      code: "PAYLOAD_TOO_LARGE",
      error: `Upstream payload ${declaredLen} bytes exceeds maxBytes (${maxBytes})`,
    };
  }

  const finalCt = opts.contentType || resp.headers.get("Content-Type") || "application/octet-stream";
  await opts.onProgress?.({ stage: "streaming" });

  let totalBytes = 0;
  let stored: { key: string; size?: number; etag?: string } | null = null;
  const FixedLenCtor = (globalThis as unknown as {
    FixedLengthStream?: new (expectedLength: number) => TransformStream<Uint8Array, Uint8Array>;
  }).FixedLengthStream;

  if (Number.isFinite(declaredLen) && declaredLen >= 0 && typeof FixedLenCtor === "function") {
    // True zero-buffering streaming into Cloudflare R2 via FixedLengthStream
    const fls = new FixedLenCtor(declaredLen);
    let exceededMax = false;
    const pumpPromise = (async () => {
      const reader = resp.body!.getReader();
      const writer = fls.writable.getWriter();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              exceededMax = true;
              await reader.cancel().catch(() => {});
              throw new Error(`Stream exceeded maxBytes (${maxBytes})`);
            }
            await writer.write(value);
          }
        }
        await writer.close();
      } catch (err) {
        await reader.cancel().catch(() => {});
        await writer.abort(err).catch(() => {});
        throw err;
      } finally {
        reader.releaseLock();
      }
    })();
    try {
      const [putRes] = await Promise.all([
        r2.put(opts.r2Key, fls.readable, { httpMetadata: { contentType: finalCt } }),
        pumpPromise,
      ]);
      stored = putRes;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      void opts.onProgress?.({ stage: "error", detail });
      return {
        ok: false,
        status: exceededMax ? 413 : 502,
        r2Key: opts.r2Key,
        contentType: finalCt,
        bytes: totalBytes,
        code: exceededMax ? "PAYLOAD_TOO_LARGE" : "UPSTREAM_STREAM_ERROR",
        error: detail,
      };
    }
  } else {
    // Chunked upstream (no Content-Length): enforce maxBytes incrementally before R2 put
    const reader = resp.body.getReader();
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch(() => {});
            void opts.onProgress?.({ stage: "error", detail: `Exceeded maxBytes (${maxBytes})` });
            return {
              ok: false,
              status: 413,
              r2Key: opts.r2Key,
              contentType: finalCt,
              bytes: totalBytes,
              code: "PAYLOAD_TOO_LARGE",
              error: `Stream exceeded maxBytes (${maxBytes})`,
            };
          }
          chunks.push(value);
        }
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }
    stored = await r2.put(opts.r2Key, merged, { httpMetadata: { contentType: finalCt } });
  }
  const finalBytes = stored?.size ?? totalBytes;
  await opts.onProgress?.({ stage: "stored", bytes: finalBytes });

  return {
    ok: true,
    status: 200,
    r2Key: opts.r2Key,
    contentType: finalCt,
    bytes: finalBytes,
    ...(stored?.etag ? { etag: stored.etag } : {}),
  };
}

/**
 * NOTE ON CLOUDFLARE `ctx.waitUntil` 30-SECOND CEILING:
 * `dispatchBackgroundJob` uses `ctx.waitUntil(...)`, which Cloudflare Workers terminates
 * ~30 seconds after the HTTP response completes. Use it ONLY for short (<25s) post-response
 * work (e.g. cache warm, webhook notification, small R2 ingest).
 *
 * For long-running (>30s) AI/GPU/video jobs (60–300s+), use:
 *   1. `@bloodworker.on_queue` Cloudflare Queue consumers, OR
 *   2. Durable async webhook callbacks verified with `verifySignedJobCallback` / `verify_hmac`
 *      (submit job -> return 202 -> external worker calls back when done -> `streamHttpToR2`).
 */
export type BackgroundJobHandler<TEnv = Record<string, unknown>, TPayload = unknown> = (
  payload: TPayload,
  env: TEnv
) => Promise<void>;

const registeredJobs = new Map<string, BackgroundJobHandler<Record<string, unknown>, unknown>>();

export function registerBackgroundJob<TEnv = Record<string, unknown>, TPayload = unknown>(
  name: string,
  handler: BackgroundJobHandler<TEnv, TPayload>
): void {
  registeredJobs.set(name, handler as BackgroundJobHandler<Record<string, unknown>, unknown>);
}

export function dispatchBackgroundJob<TEnv = Record<string, unknown>, TPayload = unknown>(
  ctx: ExecutionContext,
  env: TEnv,
  name: string,
  payload: TPayload
): boolean {
  const handler = registeredJobs.get(name);
  if (!handler) return false;
  ctx.waitUntil(
    handler(payload, env as Record<string, unknown>).catch((err) => {
      console.error(`[BloodWorker Job '${name}'] failed:`, err instanceof Error ? err.message : String(err));
    })
  );
  return true;
}

/**
 * Verifies an HMAC-SHA256 signed async job callback (`v1=<hex>` or `sha256=<hex>`)
 * using Cloudflare Web Crypto for durable >30s external GPU/AI worker callbacks.
 */
export async function verifySignedJobCallback(
  rawBody: Uint8Array | string,
  signatureHeader: string | null,
  secret: string
): Promise<boolean> {
  if (!signatureHeader || !secret) return false;
  const trimmed = signatureHeader.trim();
  const hex = trimmed.startsWith("v1=")
    ? trimmed.slice(3)
    : trimmed.startsWith("sha256=")
      ? trimmed.slice(7)
      : trimmed;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return false;
  const sigBytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    sigBytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const bodyBytes = typeof rawBody === "string" ? enc.encode(rawBody) : rawBody;
  return crypto.subtle.verify("HMAC", key, sigBytes, bodyBytes as BufferSource);
}
