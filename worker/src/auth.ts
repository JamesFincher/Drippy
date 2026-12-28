export type AgentScope = "read_only" | "standard" | "admin";

export interface AuthPrincipal {
  principal: string;
  scope: AgentScope;
  maxBudget: number;
  authenticated: boolean;
}

export interface ApiKeyEntry {
  token: string;
  principal: string;
  scope: AgentScope;
  maxBudget: number;
}

export interface AuthEnv {
  DRIPPY_DEV_MODE?: string;
  DRIPPY_API_KEYS?: string;
  DRIPPY_APPROVAL_SECRET?: string;
  DRIPPY_BUDGET_WINDOW_MS?: string;
  DRIPPY_IDEMPOTENCY_TTL_MS?: string;
}

// Local development keys active ONLY when DRIPPY_DEV_MODE === "true" AND request hostname is loopback.
const DEV_KEYS: ApiKeyEntry[] = [
  { token: "drippy_dev_ro_key", principal: "dev_readonly", scope: "read_only", maxBudget: 500 },
  { token: "drippy_dev_std_key", principal: "dev_standard", scope: "standard", maxBudget: 2000 },
  { token: "drippy_dev_std_key_b", principal: "dev_standard_b", scope: "standard", maxBudget: 2000 },
  { token: "drippy_dev_admin_key", principal: "dev_admin", scope: "admin", maxBudget: 5000 },
  { token: "drippy_dev_lowbudget_key", principal: "dev_lowbudget", scope: "read_only", maxBudget: 1 },
  { token: "drippy_dev_exactbudget_std_key", principal: "dev_exactbudget_std", scope: "standard", maxBudget: 3 },
  { token: "drippy_dev_bench_key", principal: "dev_bench", scope: "standard", maxBudget: 1_000_000 },
];

export const DEV_APPROVAL_SECRET = "drippy_local_dev_hmac_secret_do_not_use_in_prod";

const encoder = new TextEncoder();

function toHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(text));
  return toHex(digest);
}

/**
 * Dev credentials/secrets are permitted ONLY when DRIPPY_DEV_MODE === "true"
 * AND the incoming request targets a local loopback hostname.
 */
export function isLocalDevAllowed(request: Request, env: AuthEnv): boolean {
  if (env.DRIPPY_DEV_MODE !== "true") return false;
  try {
    const host = new URL(request.url).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

async function timingSafeStringEqual(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  const ba = new Uint8Array(da);
  const bb = new Uint8Array(db);
  let diff = 0;
  for (let i = 0; i < ba.length; i++) {
    diff |= ba[i] ^ bb[i];
  }
  return diff === 0;
}

function loadApiKeys(request: Request, env: AuthEnv): ApiKeyEntry[] {
  if (env.DRIPPY_API_KEYS) {
    try {
      const parsed = JSON.parse(env.DRIPPY_API_KEYS);
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (k): k is ApiKeyEntry =>
            typeof k?.token === "string" &&
            typeof k?.principal === "string" &&
            (k.scope === "read_only" || k.scope === "standard" || k.scope === "admin") &&
            typeof k?.maxBudget === "number" &&
            Number.isFinite(k.maxBudget) &&
            k.maxBudget >= 0
        );
      }
    } catch {
      return [];
    }
  }
  if (isLocalDevAllowed(request, env)) {
    return DEV_KEYS;
  }
  return [];
}

/**
 * Isolates unauthenticated callers per platform-supplied Cloudflare CF-Connecting-IP hash.
 * Ignores client-spoofable X-Forwarded-For; falls back to conservative shared bucket when absent.
 */
async function anonymousPrincipalFor(request: Request): Promise<AuthPrincipal> {
  const cfIp = request.headers.get("CF-Connecting-IP")?.trim();
  if (!cfIp) {
    return {
      principal: "anon_shared",
      scope: "read_only",
      maxBudget: 120,
      authenticated: false,
    };
  }
  const digest = await sha256Hex(`drippy-anon:${cfIp}`);
  return {
    principal: `anon_${digest.slice(0, 12)}`,
    scope: "read_only",
    maxBudget: 120,
    authenticated: false,
  };
}

/**
 * Authenticates the caller strictly from server-side Bearer credentials.
 * Never trusts client-supplied X-Agent-Scope, X-Agent-Id, or budget override headers.
 */
export async function authenticateRequest(
  request: Request,
  env: AuthEnv
): Promise<AuthPrincipal> {
  const auth = request.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) {
    return anonymousPrincipalFor(request);
  }

  const presented = auth.slice("Bearer ".length).trim();
  if (!presented) {
    return anonymousPrincipalFor(request);
  }

  const keys = loadApiKeys(request, env);
  for (const entry of keys) {
    if (await timingSafeStringEqual(presented, entry.token)) {
      return {
        principal: entry.principal,
        scope: entry.scope,
        maxBudget: entry.maxBudget,
        authenticated: true,
      };
    }
  }

  // Invalid bearer token -> separate low-budget unauthenticated principal (no bucket collision with headerless requests)
  const anon = await anonymousPrincipalFor(request);
  return {
    ...anon,
    principal: `invalid_${anon.principal}`,
    maxBudget: 50,
  };
}

/**
 * Verifies an X-Approval-Token cryptographically bound to the exact principal, method, path, and SHA-256 payload digest.
 */
export async function verifyApprovalToken(
  request: Request,
  env: AuthEnv,
  token: string | null,
  principal: string,
  method: string,
  path: string,
  payloadHash: string
): Promise<boolean> {
  if (!token || !token.startsWith("v1.")) return false;
  const secret =
    env.DRIPPY_APPROVAL_SECRET ||
    (isLocalDevAllowed(request, env) ? DEV_APPROVAL_SECRET : "");
  if (!secret) return false;

  const sigBytes = fromHex(token.slice(3));
  if (!sigBytes) return false;

  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"]
  );
  const message = `${principal}\n${method.toUpperCase()}\n${path}\n${payloadHash}`;
  return crypto.subtle.verify("HMAC", key, sigBytes, encoder.encode(message));
}
