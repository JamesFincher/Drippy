/**
 * BloodWorker v3.2.0 Web Crypto AWS Signature Version 4 (SigV4) R2 Presigned URL Helper.
 *
 * Generates short-lived S3-compatible presigned GET / PUT URLs for Cloudflare R2
 * strictly using Cloudflare's audited Web Crypto (`crypto.subtle`) — zero external
 * npm dependencies and zero unaudited Blood crypto.
 *
 * Enables browsers and external GPU workers (e.g. Modal) to upload/download large
 * WAV masters (45 MB+) and multi-stem bundles (180 MB+) directly to/from R2 without
 * buffering through Worker isolate memory.
 */

const encoder = new TextEncoder();
const ACCOUNT_ID_RE = /^[a-f0-9]{16,64}$/i;
const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,62}$/;
const SAFE_KEY_TRAVERSAL_RE = /(?:^|\/)\.\.?(?:\/|$)/;
const ENCODED_TRAVERSAL_RE = /%2e%2e|%2e\.|\.%2e|%2f|%5c|%00/i;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export interface R2PresignOptions {
  accountId: string;
  bucket: string;
  key: string;
  method: "GET" | "PUT";
  accessKeyId: string;
  secretAccessKey: string;
  expiresInSec?: number | undefined;
  contentType?: string | undefined;
  now?: Date | undefined;
  region?: string | undefined;
}

export interface R2PresignResult {
  ok: true;
  method: "GET" | "PUT";
  url: string;
  bucket: string;
  key: string;
  expires_in: number;
  expires_at_ms: number;
  signed_headers: string[];
  content_type?: string | undefined;
}

export interface R2PresignError {
  ok: false;
  status: number;
  code: string;
  error: string;
}

export function isSafePresignR2Key(key: string): boolean {
  if (!key || encoder.encode(key).byteLength > 1024) return false;
  if (key.startsWith("/") || key.includes("\\") || key.includes("//")) return false;
  if (CONTROL_CHAR_RE.test(key)) return false;
  if (SAFE_KEY_TRAVERSAL_RE.test(key)) return false;
  if (ENCODED_TRAVERSAL_RE.test(key)) return false;
  return true;
}

/** RFC 3986 percent-encoding required by AWS SigV4 (encodes !'()* as well). */
function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

function encodeCanonicalPath(bucket: string, key: string): string {
  const segs = [bucket, ...key.split("/")];
  return `/${segs.map(encodeRfc3986).join("/")}`;
}

function toHex(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

async function hmacSha256(keyBytes: Uint8Array, data: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes as BufferSource,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return new Uint8Array(sig);
}

async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(data));
  return toHex(digest);
}

function formatAmzDate(d: Date): { amzDate: string; dateStamp: string } {
  const pad2 = (n: number) => String(n).padStart(2, "0");
  const yyyy = d.getUTCFullYear();
  const mm = pad2(d.getUTCMonth() + 1);
  const dd = pad2(d.getUTCDate());
  const hh = pad2(d.getUTCHours());
  const mi = pad2(d.getUTCMinutes());
  const ss = pad2(d.getUTCSeconds());
  const dateStamp = `${yyyy}${mm}${dd}`;
  return { amzDate: `${dateStamp}T${hh}${mi}${ss}Z`, dateStamp };
}

/**
 * Mints a SigV4 presigned GET or PUT URL for Cloudflare R2 (`https://<accountId>.r2.cloudflarestorage.com/<bucket>/<key>`).
 * Fails closed on invalid keys, account IDs, bucket names, methods, or missing credentials.
 */
export async function createR2PresignedUrl(
  opts: R2PresignOptions
): Promise<R2PresignResult | R2PresignError> {
  const method = opts.method === "PUT" ? "PUT" : opts.method === "GET" ? "GET" : null;
  if (!method) {
    return { ok: false, status: 400, code: "INVALID_PRESIGN_METHOD", error: "Presigned method must be GET or PUT" };
  }
  const accountId = (opts.accountId || "").trim().toLowerCase();
  if (!ACCOUNT_ID_RE.test(accountId)) {
    return {
      ok: false,
      status: 503,
      code: "R2_PRESIGN_CONFIG_MISSING",
      error: "Valid R2_ACCOUNT_ID / CLOUDFLARE_ACCOUNT_ID (hex) is required for R2 presigned URLs",
    };
  }
  const bucket = (opts.bucket || "").trim();
  if (!BUCKET_NAME_RE.test(bucket)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_R2_BUCKET",
      error: `Invalid R2 bucket name '${bucket}'`,
    };
  }
  const key = opts.key || "";
  if (!isSafePresignR2Key(key)) {
    return {
      ok: false,
      status: 400,
      code: "INVALID_OBJECT_KEY",
      error: `Invalid R2 object key '${key}'`,
    };
  }
  const accessKeyId = (opts.accessKeyId || "").trim();
  const secretAccessKey = (opts.secretAccessKey || "").trim();
  if (!accessKeyId || !secretAccessKey) {
    return {
      ok: false,
      status: 503,
      code: "R2_PRESIGN_CONFIG_MISSING",
      error: "R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY are required for R2 presigned URLs",
    };
  }

  const rawExp = typeof opts.expiresInSec === "number" && Number.isFinite(opts.expiresInSec) ? Math.trunc(opts.expiresInSec) : 900;
  // Bound presigned URLs to 60s..3600s (max 1 hour)
  const expiresIn = Math.min(3600, Math.max(60, rawExp));
  const region = (opts.region || "auto").trim() || "auto";
  const service = "s3";
  const now = opts.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);
  const host = `${accountId}.r2.cloudflarestorage.com`;
  const canonicalUri = encodeCanonicalPath(bucket, key);

  const rawCt =
    method === "PUT" && typeof opts.contentType === "string"
      ? opts.contentType.trim().replace(/ +/g, " ")
      : "";
  if (rawCt && CONTROL_CHAR_RE.test(rawCt)) {
    return { ok: false, status: 400, code: "INVALID_CONTENT_TYPE", error: "Invalid Content-Type for presigned PUT" };
  }

  const headerPairs: Array<[string, string]> = [["host", host]];
  if (rawCt) {
    headerPairs.push(["content-type", rawCt]);
  }
  headerPairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const signedHeadersList = headerPairs.map(([k]) => k);
  const signedHeaders = signedHeadersList.join(";");
  const canonicalHeaders = `${headerPairs.map(([k, v]) => `${k}:${v}`).join("\n")}\n`;

  const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
  const queryParams: Array<[string, string]> = [
    ["X-Amz-Algorithm", "AWS4-HMAC-SHA256"],
    ["X-Amz-Credential", `${accessKeyId}/${credentialScope}`],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(expiresIn)],
    ["X-Amz-SignedHeaders", signedHeaders],
  ];
  queryParams.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const canonicalQueryString = queryParams
    .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
    .join("&");

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQueryString,
    canonicalHeaders,
    signedHeaders,
    "UNSIGNED-PAYLOAD",
  ].join("\n");

  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacSha256(encoder.encode(`AWS4${secretAccessKey}`), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = toHex(await hmacSha256(kSigning, stringToSign));

  const url = `https://${host}${canonicalUri}?${canonicalQueryString}&X-Amz-Signature=${signature}`;

  return {
    ok: true,
    method,
    url,
    bucket,
    key,
    expires_in: expiresIn,
    expires_at_ms: now.getTime() + expiresIn * 1000,
    signed_headers: signedHeadersList,
    ...(rawCt ? { content_type: rawCt } : {}),
  };
}
