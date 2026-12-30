import { DurableObject } from "cloudflare:workers";
import { authenticateRequest, isLocalDevAllowed, resolveSecret, type AuthEnv, type AuthPrincipal } from "./auth";
import { PROTOCOL, assertExhaustive, type StatePolicyDecision } from "./blood-abi.generated";
import { hasUnsafePath, isDryRunMonotonic, isSimulateRequest } from "./http";
import { getActivePrintedPolicyKernel } from "./wasm-bridge-core";

export type StateJsonValue = string | number | boolean | null | object;
export type StateJsonBody = Record<string, StateJsonValue>;

export interface StateEnv extends AuthEnv {
  DRIPPY_STATE: DurableObjectNamespace<DrippyStateDO>;
  UPSTASH_REDIS_REST_URL?: string | undefined;
  UPSTASH_REDIS_REST_TOKEN?: string | undefined;
}

export interface StateFabricPolicyKernel {
  callFabricPolicyRaw(frame: Uint8Array, initialCap?: number): Uint8Array | null;
}

let registeredStatePolicyKernel: StateFabricPolicyKernel | null = null;
export function registerStatePolicyKernel(kernel: StateFabricPolicyKernel | null): void { registeredStatePolicyKernel = kernel; }
function resolveStatePolicyKernel(): StateFabricPolicyKernel | null { return registeredStatePolicyKernel ?? getActivePrintedPolicyKernel(); }

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Drippy-Dry-Run, X-Drippy-Simulate, Idempotency-Key",
};

const NS_RE = /^[a-zA-Z0-9_:-]{1,64}$/;
const KEY_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function jsonResp(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...CORS_HEADERS, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-Drippy-Engine": `blood-wasm-${PROTOCOL.BLOOD_VERSION}`, ...extra } });
}

function isTruthy(raw: string | null): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

function evaluateStateNamespacePolicy(auth: AuthPrincipal, ns: string, isWrite: boolean, dryRun: boolean): StatePolicyDecision {
  const pk = resolveStatePolicyKernel();
  if (pk) {
    const pB = encoder.encode(auth.principal);
    const nB = encoder.encode(ns);
    const hasShards = Array.isArray(auth.shards);
    const shB = encoder.encode(hasShards ? auth.shards!.join(",") : "");
    if (pB.length <= 0xffff && nB.length <= 0xffff && shB.length <= 0xffff) {
      const authFrame = new Uint8Array(10 + pB.length + nB.length + shB.length);
      const dv = new DataView(authFrame.buffer);
      authFrame[0] = PROTOCOL.POLICY_ABI_VERSION;
      authFrame[1] = 1;
      authFrame[2] = (auth.authenticated ? 1 : 0) | (hasShards ? 4 : 0);
      authFrame[3] = auth.scope === "admin" ? 2 : auth.scope === "standard" ? 1 : 0;
      let off = 4;
      for (const b of [pB, nB, shB]) { dv.setUint16(off, b.length, true); off += 2; authFrame.set(b, off); off += b.length; }
      const authOut = pk.callFabricPolicyRaw(authFrame, 512);
      if (authOut && authOut.length >= 8 && authOut[0] === PROTOCOL.POLICY_ABI_VERSION && authOut[1] !== 0) {
        const odv = new DataView(authOut.buffer, authOut.byteOffset, authOut.byteLength);
        const parsed = JSON.parse(decoder.decode(authOut.subarray(8, 8 + odv.getUint32(4, true)))) as { code?: string; error?: string };
        return { kind: "deny", status: odv.getUint16(2, true), code: parsed.code || PROTOCOL.ERRORS.NAMESPACE_ACCESS_DENIED, error: parsed.error || "Namespace access denied" };
      }
    }
  }
  if (!auth.authenticated) return { kind: "deny", status: PROTOCOL.UNAUTHORIZED, code: PROTOCOL.ERRORS.UNAUTHENTICATED, error: "Bearer authentication required for cf.State" };
  const authorized = auth.scope === "admin" || (Array.isArray(auth.shards) && (auth.shards.includes("*") || auth.shards.includes(ns))) || ns === auth.principal || ns.startsWith(`${auth.principal}:`);
  if (!authorized) return { kind: "deny", status: PROTOCOL.FORBIDDEN, code: PROTOCOL.ERRORS.NAMESPACE_ACCESS_DENIED, error: `Principal '${auth.principal}' is not authorized to access state namespace '${ns}'` };
  if (isWrite && !dryRun && auth.scope === "read_only") return { kind: "deny", status: PROTOCOL.FORBIDDEN, code: PROTOCOL.ERRORS.SCOPE_READ_ONLY, error: "ReadOnly scope cannot mutate cf.State" };
  return { kind: "allow_kv", writeAllowed: isWrite && !dryRun, nextVersion: 1, expiresAtMs: null };
}

function evaluateKvSetPolicy(now: number, exMs: number | null, nx: boolean, xx: boolean, existingVersion: number | null): StatePolicyDecision {
  const pk = resolveStatePolicyKernel();
  if (pk) {
    const frame = new Uint8Array(27);
    const dv = new DataView(frame.buffer);
    frame[0] = PROTOCOL.POLICY_ABI_VERSION;
    frame[1] = 2;
    frame[2] = (nx ? 1 : 0) | (xx ? 2 : 0) | (existingVersion !== null ? 4 : 0);
    dv.setBigUint64(3, BigInt(existingVersion !== null ? Math.max(0, Math.trunc(existingVersion)) : 0), true);
    dv.setBigUint64(11, BigInt(Math.max(0, Math.trunc(now))), true);
    dv.setBigInt64(19, BigInt(exMs !== null ? Math.trunc(exMs) : 0), true);
    const out = pk.callFabricPolicyRaw(frame, 64);
    if (out && out.length >= 20 && out[0] === PROTOCOL.POLICY_ABI_VERSION && out[1] === 0) {
      const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
      if (out[2] === 0) return nx ? { kind: "deny", status: PROTOCOL.CONFLICT, code: "KEY_EXISTS", error: "Key exists" } : { kind: "deny", status: PROTOCOL.NOT_FOUND, code: "KEY_NOT_FOUND", error: "Key missing" };
      return { kind: "allow_kv", writeAllowed: true, nextVersion: Number(odv.getBigUint64(4, true)), expiresAtMs: out[3] !== 0 ? Number(odv.getBigUint64(12, true)) : null };
    }
  }
  if (nx && existingVersion !== null) return { kind: "deny", status: PROTOCOL.CONFLICT, code: "KEY_EXISTS", error: "Key already exists" };
  if (xx && existingVersion === null) return { kind: "deny", status: PROTOCOL.NOT_FOUND, code: "KEY_NOT_FOUND", error: "Key does not exist" };
  return { kind: "allow_kv", writeAllowed: true, nextVersion: existingVersion !== null ? existingVersion + 1 : 1, expiresAtMs: exMs !== null ? now + exMs : null };
}

function evaluateLockPolicy(op: "acquire" | "renew" | "release", now: number, ttlMs: number, owner: string, fencingToken: number, heldOwner: string | null, heldToken: number, heldExpiresAt: number, lastSeqToken: number): StatePolicyDecision {
  if (op !== "release" && (!owner || !Number.isFinite(ttlMs))) return { kind: "deny", status: PROTOCOL.VALIDATION_ERROR, code: PROTOCOL.ERRORS.VALIDATION_ERROR, error: op === "acquire" ? "Require owner and finite ttl_ms in 50..300000" : "ttl_ms must be between 50 and 300000" };
  const pk = resolveStatePolicyKernel();
  if (pk) {
    const validFencingToken = Number.isSafeInteger(fencingToken) && fencingToken > 0;
    const validHeldToken = Number.isSafeInteger(heldToken) && heldToken >= 0;
    const validLastSeq = Number.isSafeInteger(lastSeqToken) && lastSeqToken >= 0;
    const validHeldExp = Number.isFinite(heldExpiresAt) && heldExpiresAt >= 0;
    const frame = new Uint8Array(52);
    const dv = new DataView(frame.buffer);
    frame[0] = PROTOCOL.POLICY_ABI_VERSION;
    frame[1] = 3;
    frame[2] = op === "acquire" ? 1 : op === "renew" ? 2 : 3;
    frame[3] = (heldOwner !== null ? 1 : 0) | (heldOwner !== null && heldOwner === owner ? 2 : 0) | (validFencingToken ? 4 : 0);
    dv.setBigUint64(4, BigInt(Math.max(0, Math.trunc(now))), true);
    dv.setBigInt64(12, BigInt(Number.isFinite(ttlMs) ? Math.trunc(ttlMs) : 0), true);
    dv.setBigUint64(20, validHeldExp ? BigInt(Math.trunc(heldExpiresAt)) : 0n, true);
    dv.setBigUint64(28, validHeldToken ? BigInt(heldToken) : 0n, true);
    dv.setBigUint64(36, validLastSeq ? BigInt(lastSeqToken) : 0n, true);
    dv.setBigUint64(44, validFencingToken ? BigInt(fencingToken) : 0n, true);
    const out = pk.callFabricPolicyRaw(frame, 64);
    if (out && out.length >= 21 && out[0] === PROTOCOL.POLICY_ABI_VERSION) {
      const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const status = odv.getUint16(3, true);
      const tok = Number(odv.getBigUint64(5, true));
      const exp = Number(odv.getBigUint64(13, true));
      if (out[1] !== 0) {
        if (op === "acquire" && status === PROTOCOL.CONFLICT) return { kind: "allow_lock", acquired: false, fencingToken: tok, expiresAtMs: exp };
        return { kind: "deny", status, code: status === PROTOCOL.CONFLICT ? "LOCK_FENCING_MISMATCH" : PROTOCOL.ERRORS.VALIDATION_ERROR, error: status === PROTOCOL.CONFLICT ? "Lock owner or fencing token mismatch" : "Invalid lock parameters" };
      }
      return { kind: "allow_lock", acquired: out[2] !== 0, fencingToken: tok, expiresAtMs: exp };
    }
  }
  if (op !== "release" && (ttlMs < 50 || ttlMs > 300_000)) return { kind: "deny", status: PROTOCOL.VALIDATION_ERROR, code: PROTOCOL.ERRORS.VALIDATION_ERROR, error: op === "acquire" ? "Require owner and finite ttl_ms in 50..300000" : "ttl_ms must be between 50 and 300000" };
  const expiresAtMs = now + Math.floor(ttlMs || 0);
  if (op === "acquire") return heldOwner !== null ? { kind: "allow_lock", acquired: false, fencingToken: heldToken, expiresAtMs: heldExpiresAt } : { kind: "allow_lock", acquired: true, fencingToken: lastSeqToken + 1, expiresAtMs };
  if (op === "renew") return heldOwner === null || heldOwner !== owner || heldToken !== fencingToken ? { kind: "deny", status: PROTOCOL.CONFLICT, code: "LOCK_FENCING_MISMATCH", error: "Lock owner or fencing token mismatch" } : { kind: "allow_lock", acquired: true, fencingToken, expiresAtMs };
  if (heldOwner === null) return { kind: "allow_lock", acquired: false, fencingToken, expiresAtMs: 0 };
  if (heldOwner !== owner || heldToken !== fencingToken) return { kind: "deny", status: PROTOCOL.CONFLICT, code: "LOCK_FENCING_MISMATCH", error: "Lock owner or fencing token mismatch" };
  return { kind: "allow_lock", acquired: true, fencingToken, expiresAtMs: 0 };
}

function evaluateRateLimitPolicy(now: number, limit: number, windowMs: number, totalStoreCount: number, bucketCount: number, oldestTsMs: number): StatePolicyDecision {
  if (!Number.isFinite(limit) || !Number.isFinite(windowMs)) return { kind: "deny", status: PROTOCOL.VALIDATION_ERROR, code: PROTOCOL.ERRORS.VALIDATION_ERROR, error: "Require limit in 1..10000 and window_ms in 100..86400000" };
  if (totalStoreCount >= 50_000) return { kind: "deny", status: PROTOCOL.SERVICE_UNAVAILABLE, code: "RATE_LIMIT_STORE_FULL", error: "Rate limit store at capacity" };
  const pk = resolveStatePolicyKernel();
  if (pk) {
    const frame = new Uint8Array(50);
    const dv = new DataView(frame.buffer);
    frame[0] = PROTOCOL.POLICY_ABI_VERSION;
    frame[1] = 4;
    dv.setBigUint64(2, BigInt(Math.max(0, Math.trunc(now))), true);
    dv.setBigInt64(10, BigInt(Math.trunc(windowMs)), true);
    dv.setBigInt64(18, BigInt(Math.trunc(limit)), true);
    dv.setBigInt64(26, 1n, true);
    dv.setBigInt64(34, BigInt(Math.trunc(bucketCount)), true);
    dv.setBigUint64(42, BigInt(Math.max(0, Math.trunc(oldestTsMs))), true);
    const out = pk.callFabricPolicyRaw(frame, 64);
    if (out && out.length >= 29 && out[0] === PROTOCOL.POLICY_ABI_VERSION) {
      const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
      if (out[1] !== 0) return { kind: "deny", status: odv.getUint16(3, true), code: PROTOCOL.ERRORS.VALIDATION_ERROR, error: "Require limit in 1..10000 and window_ms in 100..86400000" };
      return { kind: "allow_ratelimit", allowed: out[2] !== 0, remaining: Number(odv.getBigUint64(5, true)), resetAtMs: Number(odv.getBigUint64(13, true)), retryAfterSec: Number(odv.getBigUint64(21, true)) };
    }
  }
  if (limit < 1 || limit > 10_000 || windowMs < 100 || windowMs > 86_400_000) return { kind: "deny", status: PROTOCOL.VALIDATION_ERROR, code: PROTOCOL.ERRORS.VALIDATION_ERROR, error: "Require limit in 1..10000 and window_ms in 100..86400000" };
  const effLimit = Math.floor(limit);
  const effWin = Math.floor(windowMs);
  if (bucketCount >= effLimit) {
    const resetAtMs = oldestTsMs + effWin;
    return { kind: "allow_ratelimit", allowed: false, remaining: 0, resetAtMs, retryAfterSec: Math.max(1, Math.ceil((resetAtMs - now) / 1000)) };
  }
  return { kind: "allow_ratelimit", allowed: true, remaining: Math.max(0, effLimit - bucketCount - 1), resetAtMs: now + effWin, retryAfterSec: 0 };
}

export class DrippyStateDO extends DurableObject {
  private schemaReady = false;
  private clockOffsetMs = 0;

  constructor(ctx: DurableObjectState, env: StateEnv) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
      this.pruneExpiredSync(this.nowMs());
      await this.scheduleNextAlarm();
    });
  }

  private nowMs(): number { return Date.now() + this.clockOffsetMs; }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv_entries (k TEXT PRIMARY KEY, v TEXT NOT NULL, expires_at_ms INTEGER, version INTEGER NOT NULL DEFAULT 1, updated_at_ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_kv_expires ON kv_entries(expires_at_ms);
      CREATE TABLE IF NOT EXISTS dist_locks (lock_key TEXT PRIMARY KEY, owner TEXT NOT NULL, fencing_token INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_locks_expires ON dist_locks(expires_at_ms);
      CREATE TABLE IF NOT EXISTS lock_seq (lock_key TEXT PRIMARY KEY, last_token INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS zset_entries (zkey TEXT NOT NULL, member TEXT NOT NULL, score REAL NOT NULL, PRIMARY KEY (zkey, member));
      CREATE INDEX IF NOT EXISTS idx_zset_score ON zset_entries(zkey, score, member);
      CREATE TABLE IF NOT EXISTS rate_limits (bucket TEXT NOT NULL, ts_ms INTEGER NOT NULL, expires_at_ms INTEGER NOT NULL DEFAULT 0, req_id TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_rl_bucket_ts ON rate_limits(bucket, ts_ms);
    `);
    const rlCols = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(rate_limits)").toArray();
    if (!rlCols.some((c) => c.name === "expires_at_ms")) this.ctx.storage.sql.exec("ALTER TABLE rate_limits ADD COLUMN expires_at_ms INTEGER NOT NULL DEFAULT 0");
    this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_rl_expires ON rate_limits(expires_at_ms)");
    this.schemaReady = true;
  }

  private pruneExpiredSync(now: number): void {
    this.ctx.storage.sql.exec("DELETE FROM kv_entries WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?", now);
    this.ctx.storage.sql.exec("DELETE FROM dist_locks WHERE expires_at_ms <= ?", now);
    this.ctx.storage.sql.exec("DELETE FROM rate_limits WHERE expires_at_ms > 0 AND expires_at_ms <= ?", now);
  }

  private async scheduleNextAlarm(): Promise<void> {
    const kvMin = this.ctx.storage.sql.exec<{ m: number | null }>("SELECT MIN(expires_at_ms) AS m FROM kv_entries WHERE expires_at_ms IS NOT NULL").one().m;
    const lockMin = this.ctx.storage.sql.exec<{ m: number | null }>("SELECT MIN(expires_at_ms) AS m FROM dist_locks").one().m;
    const rlMin = this.ctx.storage.sql.exec<{ m: number | null }>("SELECT MIN(expires_at_ms) AS m FROM rate_limits WHERE expires_at_ms > 0").one().m;
    const candidates = [kvMin, lockMin, rlMin].filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    if (candidates.length === 0) { await this.ctx.storage.deleteAlarm(); return; }
    const nextMs = Math.max(Date.now() + 10, Math.min(...candidates) - this.clockOffsetMs);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || nextMs < current) await this.ctx.storage.setAlarm(nextMs);
  }

  async alarm(): Promise<void> {
    this.ensureSchema();
    this.ctx.storage.transactionSync(() => this.pruneExpiredSync(this.nowMs()));
    await this.scheduleNextAlarm();
  }

  async _testSetClockOffset(offsetMs: number): Promise<{ clockOffsetMs: number; nowMs: number }> {
    this.clockOffsetMs = Math.floor(offsetMs);
    return { clockOffsetMs: this.clockOffsetMs, nowMs: this.nowMs() };
  }

  async kvGet(key: string): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    const now = this.nowMs();
    return this.ctx.storage.transactionSync(() => {
      this.pruneExpiredSync(now);
      const r = this.ctx.storage.sql.exec<{ v: string; version: number; expires_at_ms: number | null; updated_at_ms: number }>("SELECT v, version, expires_at_ms, updated_at_ms FROM kv_entries WHERE k = ?", key).toArray()[0];
      if (!r) return { status: PROTOCOL.NOT_FOUND, body: { found: false, key, code: "KEY_NOT_FOUND" } };
      let value: StateJsonValue = r.v;
      try { value = JSON.parse(r.v) as StateJsonValue; } catch { value = r.v; }
      return { status: PROTOCOL.STATE_OK, body: { found: true, key, value, version: r.version, expires_at_ms: r.expires_at_ms, updated_at_ms: r.updated_at_ms } };
    });
  }

  async kvSet(key: string, opts: { value: StateJsonValue; ex_ms?: number | undefined; nx?: boolean | undefined; xx?: boolean | undefined; dry_run?: boolean | undefined }): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    const now = this.nowMs();
    const exMs = typeof opts.ex_ms === "number" && Number.isFinite(opts.ex_ms) && opts.ex_ms > 0 ? Math.floor(opts.ex_ms) : null;
    if (opts.dry_run) return { status: PROTOCOL.STATE_OK, body: { dry_run: true, would_set: true, key, expires_at_ms: exMs !== null ? now + exMs : null } };
    const serialized = JSON.stringify(opts.value ?? null);
    const res = this.ctx.storage.transactionSync((): { status: number; body: StateJsonBody } => {
      this.pruneExpiredSync(now);
      const existing = this.ctx.storage.sql.exec<{ version: number }>("SELECT version FROM kv_entries WHERE k = ?", key).toArray()[0];
      const decision = evaluateKvSetPolicy(now, exMs, opts.nx === true, opts.xx === true, existing ? existing.version : null);
      switch (decision.kind) {
        case "deny": return { status: decision.status, body: { ok: false, key, code: decision.code } };
        case "allow_kv":
          this.ctx.storage.sql.exec(
            "INSERT INTO kv_entries(k, v, expires_at_ms, version, updated_at_ms) VALUES (?, ?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, expires_at_ms = excluded.expires_at_ms, version = excluded.version, updated_at_ms = excluded.updated_at_ms",
            key, serialized, decision.expiresAtMs, decision.nextVersion, now
          );
          return { status: PROTOCOL.STATE_OK, body: { ok: true, key, version: decision.nextVersion, expires_at_ms: decision.expiresAtMs } };
        case "allow_lock": case "allow_ratelimit": return { status: PROTOCOL.INTERNAL_ERROR, body: { ok: false, key, code: "INTERNAL_ERROR" } };
        default: return assertExhaustive(decision, "StatePolicyDecision");
      }
    });
    if (res.status === PROTOCOL.STATE_OK && exMs !== null) await this.scheduleNextAlarm();
    return res;
  }

  async kvDelete(key: string, dryRun = false): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    if (dryRun) return { status: PROTOCOL.STATE_OK, body: { dry_run: true, would_delete: true, key } };
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql.exec<{ k: string }>("SELECT k FROM kv_entries WHERE k = ?", key).toArray();
      if (existing.length === 0) return { status: PROTOCOL.STATE_OK, body: { deleted: false, key } };
      this.ctx.storage.sql.exec("DELETE FROM kv_entries WHERE k = ?", key);
      return { status: PROTOCOL.STATE_OK, body: { deleted: true, key } };
    });
  }

  async kvIncr(key: string, delta = 1, dryRun = false): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    if (!Number.isSafeInteger(delta)) return { status: PROTOCOL.VALIDATION_ERROR, body: { error: "delta must be a safe integer", code: PROTOCOL.ERRORS.VALIDATION_ERROR } };
    const now = this.nowMs();
    return this.ctx.storage.transactionSync(() => {
      this.pruneExpiredSync(now);
      const first = this.ctx.storage.sql.exec<{ v: string; version: number; expires_at_ms: number | null }>("SELECT v, version, expires_at_ms FROM kv_entries WHERE k = ?", key).toArray()[0];
      let current = 0;
      let nextVer = 1;
      let exp: number | null = null;
      if (first) {
        const parsed = Number(JSON.parse(first.v));
        if (!Number.isSafeInteger(parsed)) return { status: PROTOCOL.VALIDATION_ERROR, body: { error: "Existing key is not a safe integer", code: "TYPE_ERROR" } };
        current = parsed;
        nextVer = first.version + 1;
        exp = first.expires_at_ms;
      }
      const next = current + delta;
      if (!Number.isSafeInteger(next)) return { status: PROTOCOL.VALIDATION_ERROR, body: { error: "Counter overflow", code: "INTEGER_OVERFLOW" } };
      if (dryRun) return { status: PROTOCOL.STATE_OK, body: { dry_run: true, key, current, next } };
      this.ctx.storage.sql.exec(
        "INSERT INTO kv_entries(k, v, expires_at_ms, version, updated_at_ms) VALUES (?, ?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, version = excluded.version, updated_at_ms = excluded.updated_at_ms",
        key, JSON.stringify(next), exp, nextVer, now
      );
      return { status: PROTOCOL.STATE_OK, body: { ok: true, key, value: next, version: nextVer } };
    });
  }

  async lockAcquire(lockKey: string, owner: string, ttlMs: number, dryRun = false): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    if (!owner || !Number.isFinite(ttlMs) || ttlMs < 50 || ttlMs > 300_000) return { status: PROTOCOL.VALIDATION_ERROR, body: { error: "Require owner and finite ttl_ms in 50..300000", code: PROTOCOL.ERRORS.VALIDATION_ERROR } };
    const now = this.nowMs();
    if (dryRun) return { status: PROTOCOL.STATE_OK, body: { dry_run: true, lock_key: lockKey, owner, expires_at_ms: now + Math.floor(ttlMs) } };
    const res = this.ctx.storage.transactionSync((): { status: number; body: StateJsonBody } => {
      this.pruneExpiredSync(now);
      const held = this.ctx.storage.sql.exec<{ owner: string; fencing_token: number; expires_at_ms: number }>("SELECT owner, fencing_token, expires_at_ms FROM dist_locks WHERE lock_key = ?", lockKey).toArray()[0];
      const seqRow = this.ctx.storage.sql.exec<{ last_token: number }>("SELECT last_token FROM lock_seq WHERE lock_key = ?", lockKey).toArray()[0];
      const decision = evaluateLockPolicy("acquire", now, ttlMs, owner, 0, held ? held.owner : null, held ? held.fencing_token : 0, held ? held.expires_at_ms : 0, seqRow ? seqRow.last_token : 0);
      switch (decision.kind) {
        case "deny": return { status: decision.status, body: { error: decision.error, code: decision.code } };
        case "allow_lock":
          if (!decision.acquired) return { status: PROTOCOL.CONFLICT, body: { acquired: false, code: "LOCK_HELD", lock_key: lockKey, expires_at_ms: decision.expiresAtMs } };
          this.ctx.storage.sql.exec("INSERT INTO lock_seq(lock_key, last_token) VALUES (?, ?) ON CONFLICT(lock_key) DO UPDATE SET last_token = excluded.last_token", lockKey, decision.fencingToken);
          this.ctx.storage.sql.exec("INSERT INTO dist_locks(lock_key, owner, fencing_token, expires_at_ms) VALUES (?, ?, ?, ?) ON CONFLICT(lock_key) DO UPDATE SET owner = excluded.owner, fencing_token = excluded.fencing_token, expires_at_ms = excluded.expires_at_ms", lockKey, owner, decision.fencingToken, decision.expiresAtMs);
          return { status: PROTOCOL.STATE_OK, body: { acquired: true, lock_key: lockKey, owner, fencing_token: decision.fencingToken, expires_at_ms: decision.expiresAtMs } };
        case "allow_kv": case "allow_ratelimit": return { status: PROTOCOL.INTERNAL_ERROR, body: { error: "Unexpected policy kind", code: "INTERNAL_ERROR" } };
        default: return assertExhaustive(decision, "StatePolicyDecision");
      }
    });
    if (res.status === PROTOCOL.STATE_OK) await this.scheduleNextAlarm();
    return res;
  }

  async lockRenew(lockKey: string, owner: string, fencingToken: number, ttlMs: number): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    const now = this.nowMs();
    const res = this.ctx.storage.transactionSync((): { status: number; body: StateJsonBody } => {
      this.pruneExpiredSync(now);
      const held = this.ctx.storage.sql.exec<{ owner: string; fencing_token: number; expires_at_ms: number }>("SELECT owner, fencing_token, expires_at_ms FROM dist_locks WHERE lock_key = ?", lockKey).toArray()[0];
      const decision = evaluateLockPolicy("renew", now, ttlMs, owner, fencingToken, held ? held.owner : null, held ? held.fencing_token : 0, held ? held.expires_at_ms : 0, 0);
      switch (decision.kind) {
        case "deny":
          return decision.code === "LOCK_FENCING_MISMATCH"
            ? { status: decision.status, body: { renewed: false, code: decision.code, lock_key: lockKey } }
            : { status: decision.status, body: { error: decision.error, code: decision.code } };
        case "allow_lock":
          this.ctx.storage.sql.exec("UPDATE dist_locks SET expires_at_ms = ? WHERE lock_key = ?", decision.expiresAtMs, lockKey);
          return { status: PROTOCOL.STATE_OK, body: { renewed: true, lock_key: lockKey, owner, fencing_token: decision.fencingToken, expires_at_ms: decision.expiresAtMs } };
        case "allow_kv": case "allow_ratelimit": return { status: PROTOCOL.INTERNAL_ERROR, body: { error: "Unexpected policy kind", code: "INTERNAL_ERROR" } };
        default: return assertExhaustive(decision, "StatePolicyDecision");
      }
    });
    if (res.status === PROTOCOL.STATE_OK) await this.scheduleNextAlarm();
    return res;
  }

  async lockRelease(lockKey: string, owner: string, fencingToken: number): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    const now = this.nowMs();
    return this.ctx.storage.transactionSync((): { status: number; body: StateJsonBody } => {
      this.pruneExpiredSync(now);
      const held = this.ctx.storage.sql.exec<{ owner: string; fencing_token: number; expires_at_ms: number }>("SELECT owner, fencing_token, expires_at_ms FROM dist_locks WHERE lock_key = ?", lockKey).toArray()[0];
      const decision = evaluateLockPolicy("release", now, 1000, owner, fencingToken, held ? held.owner : null, held ? held.fencing_token : 0, held ? held.expires_at_ms : 0, 0);
      switch (decision.kind) {
        case "deny": return { status: decision.status, body: { released: false, code: decision.code, lock_key: lockKey } };
        case "allow_lock":
          if (!decision.acquired) return { status: PROTOCOL.STATE_OK, body: { released: false, code: "LOCK_NOT_HELD", lock_key: lockKey } };
          this.ctx.storage.sql.exec("DELETE FROM dist_locks WHERE lock_key = ?", lockKey);
          return { status: PROTOCOL.STATE_OK, body: { released: true, lock_key: lockKey, fencing_token: fencingToken } };
        case "allow_kv": case "allow_ratelimit": return { status: PROTOCOL.INTERNAL_ERROR, body: { error: "Unexpected policy kind", code: "INTERNAL_ERROR" } };
        default: return assertExhaustive(decision, "StatePolicyDecision");
      }
    });
  }

  async zadd(zkey: string, member: string, score: number, dryRun = false): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    if (!member || !Number.isFinite(score)) return { status: PROTOCOL.VALIDATION_ERROR, body: { error: "Require non-empty member and finite score", code: PROTOCOL.ERRORS.VALIDATION_ERROR } };
    if (dryRun) return { status: PROTOCOL.STATE_OK, body: { dry_run: true, zkey, member, score } };
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("INSERT INTO zset_entries(zkey, member, score) VALUES (?, ?, ?) ON CONFLICT(zkey, member) DO UPDATE SET score = excluded.score", zkey, member, score);
      return { status: PROTOCOL.STATE_OK, body: { ok: true, zkey, member, score } };
    });
  }

  async zrange(zkey: string, opts: { min?: number | undefined; max?: number | undefined; limit?: number | undefined; desc?: boolean | undefined }): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    const min = typeof opts.min === "number" && Number.isFinite(opts.min) ? opts.min : -Infinity;
    const max = typeof opts.max === "number" && Number.isFinite(opts.max) ? opts.max : Infinity;
    const limit = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 100)));
    const order = opts.desc ? "DESC" : "ASC";
    const rows = this.ctx.storage.sql.exec<{ member: string; score: number }>(`SELECT member, score FROM zset_entries WHERE zkey = ? AND score >= ? AND score <= ? ORDER BY score ${order}, member ${order} LIMIT ?`, zkey, min, max, limit).toArray();
    return { status: PROTOCOL.STATE_OK, body: { zkey, items: rows, count: rows.length } };
  }

  async zrem(zkey: string, member: string, dryRun = false): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    if (dryRun) return { status: PROTOCOL.STATE_OK, body: { dry_run: true, would_remove: true, zkey, member } };
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM zset_entries WHERE zkey = ? AND member = ?", zkey, member);
      return { status: PROTOCOL.STATE_OK, body: { ok: true, zkey, member } };
    });
  }

  async rateLimitCheck(bucket: string, limit: number, windowMs: number): Promise<{ status: number; body: StateJsonBody; retryAfter?: string | undefined }> {
    this.ensureSchema();
    const now = this.nowMs();
    const out = this.ctx.storage.transactionSync((): { status: number; body: StateJsonBody; retryAfter?: string | undefined } => {
      this.pruneExpiredSync(now);
      const effWin = Number.isFinite(windowMs) ? Math.floor(windowMs) : 0;
      const effLimit = Number.isFinite(limit) ? Math.floor(limit) : 0;
      if (effWin >= 100) this.ctx.storage.sql.exec("DELETE FROM rate_limits WHERE bucket = ? AND ts_ms <= ?", bucket, now - effWin);
      const totalCnt = this.ctx.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM rate_limits").one().c;
      const rows = this.ctx.storage.sql.exec<{ ts_ms: number }>("SELECT ts_ms FROM rate_limits WHERE bucket = ? ORDER BY ts_ms ASC", bucket).toArray();
      const decision = evaluateRateLimitPolicy(now, limit, windowMs, totalCnt, rows.length, rows[0]?.ts_ms ?? now);
      switch (decision.kind) {
        case "deny":
          return {
            status: decision.status,
            ...(decision.status === PROTOCOL.SERVICE_UNAVAILABLE ? { retryAfter: "5" } : {}),
            body: decision.status === PROTOCOL.VALIDATION_ERROR ? { error: decision.error, code: decision.code } : { allowed: false, code: decision.code, bucket },
          };
        case "allow_ratelimit":
          if (!decision.allowed) {
            return { status: PROTOCOL.RATE_LIMITED, retryAfter: String(decision.retryAfterSec), body: { allowed: false, code: "RATE_LIMIT_EXCEEDED", bucket, limit: effLimit, remaining: 0, reset_at_ms: decision.resetAtMs, retry_after_sec: decision.retryAfterSec } };
          }
          this.ctx.storage.sql.exec("INSERT INTO rate_limits(bucket, ts_ms, expires_at_ms, req_id) VALUES (?, ?, ?, ?)", bucket, now, now + effWin, crypto.randomUUID());
          return { status: PROTOCOL.STATE_OK, body: { allowed: true, bucket, limit: effLimit, remaining: decision.remaining, window_ms: effWin } };
        case "allow_kv": case "allow_lock": return { status: PROTOCOL.INTERNAL_ERROR, body: { allowed: false, code: "INTERNAL_ERROR", bucket } };
        default: return assertExhaustive(decision, "StatePolicyDecision");
      }
    });
    if (out.status === PROTOCOL.STATE_OK) await this.scheduleNextAlarm();
    return out;
  }
}

export async function handleStateRoute(request: Request, env: StateEnv, pathname: string, query: string, opts?: { adapter?: "do" | "upstash" | undefined; corsOrigin?: string | undefined }): Promise<Response | null> {
  const resp = await handleStateRouteInner(request, env, pathname, query, opts);
  if (resp && resp.status !== 101 && opts?.corsOrigin) {
    const h = new Headers(resp.headers);
    h.set("Access-Control-Allow-Origin", opts.corsOrigin);
    return new Response(resp.body, { status: resp.status, headers: h });
  }
  return resp;
}

async function parseJsonObject(request: Request, allowEmpty = false): Promise<Record<string, unknown> | null> {
  const raw = await request.text();
  if (allowEmpty && !raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch { return null; }
}

async function handleStateRouteInner(request: Request, env: StateEnv, pathname: string, query: string, opts?: { adapter?: "do" | "upstash" | undefined; corsOrigin?: string | undefined }): Promise<Response | null> {
  if (!pathname.startsWith("/v1/state/")) return null;
  if (hasUnsafePath(pathname)) return jsonResp(PROTOCOL.BAD_REQUEST, { error: "Unsafe path rejected", code: PROTOCOL.ERRORS.INVALID_PATH });
  const parts = pathname.slice("/v1/state/".length).split("/");
  if (parts.length < 3) return jsonResp(PROTOCOL.NOT_FOUND, { error: "Invalid state route", code: PROTOCOL.ERRORS.ROUTE_NOT_FOUND });
  const ns = parts[0];
  const resource = parts[1];
  const key = parts[2];
  const sub = parts[3] || "";
  if (!ns || !resource || !key || !NS_RE.test(ns) || !KEY_RE.test(key)) return jsonResp(PROTOCOL.BAD_REQUEST, { error: "Invalid state namespace or key", code: "INVALID_STATE_KEY" });

  const auth = await authenticateRequest(request, env);
  const method = request.method;
  const dryRun = isDryRunMonotonic(query, request.headers.get("X-Drippy-Dry-Run"));
  const simulate = !dryRun && isSimulateRequest(query, request.headers.get("X-Drippy-Simulate"));
  const isTestClock = resource === "_test" && key === "clock" && method === "POST";
  const isMutatingMethod = method === "PUT" || method === "POST" || method === "DELETE";
  const nsDecision = evaluateStateNamespacePolicy(auth, ns, !isTestClock && method !== "GET" && method !== "HEAD", dryRun);
  switch (nsDecision.kind) {
    case "deny": return jsonResp(nsDecision.status, { status: nsDecision.status, code: nsDecision.code, error: nsDecision.error });
    case "allow_kv": case "allow_lock": case "allow_ratelimit": break;
    default: return assertExhaustive(nsDecision, "StatePolicyDecision");
  }

  if (simulate && isMutatingMethod && !isTestClock) {
    return jsonResp(
      PROTOCOL.STATE_OK,
      { ok: true, simulated: true, would_mutate: true, namespace: ns },
      { "X-Drippy-State-Ns": ns, "X-Drippy-Simulated": "true" }
    );
  }

  if (opts?.adapter === "upstash" && resource === "kv") {
    const restUrl = typeof env.UPSTASH_REDIS_REST_URL === "string" ? env.UPSTASH_REDIS_REST_URL.replace(/\/+$/, "") : "";
    const restToken = await resolveSecret(env as unknown as Record<string, unknown>, "UPSTASH_REDIS_REST_TOKEN");
    if (!restUrl || !restToken) return jsonResp(PROTOCOL.SERVICE_UNAVAILABLE, { error: "UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not configured", code: "UPSTASH_NOT_CONFIGURED" });
    const rKey = `${ns}:${key}`;
    const authHdr = { Authorization: `Bearer ${restToken}` };
    if (sub === "" && method === "GET") {
      const data = (await (await fetch(`${restUrl}/get/${encodeURIComponent(rKey)}`, { headers: authHdr })).json()) as { result: string | null };
      if (data.result === null) return jsonResp(PROTOCOL.NOT_FOUND, { found: false, key, code: "KEY_NOT_FOUND" });
      let value: unknown = data.result;
      try { value = JSON.parse(data.result); } catch { /* raw string */ }
      return jsonResp(PROTOCOL.STATE_OK, { found: true, key, value, adapter: "upstash" }, { "X-Drippy-State-Ns": ns });
    }
    if (sub === "" && method === "PUT") {
      const body = (await request.json().catch(() => ({}))) as { value?: unknown; ex_ms?: number; nx?: boolean; xx?: boolean };
      if (dryRun) return jsonResp(PROTOCOL.STATE_OK, { dry_run: true, would_set: true, key, adapter: "upstash" });
      const cmd: unknown[] = ["SET", rKey, JSON.stringify(body.value ?? null)];
      if (typeof body.ex_ms === "number" && body.ex_ms > 0) cmd.push("PX", Math.floor(body.ex_ms));
      if (body.nx) cmd.push("NX"); else if (body.xx) cmd.push("XX");
      const data = (await (await fetch(restUrl, { method: "POST", headers: { ...authHdr, "Content-Type": "application/json" }, body: JSON.stringify(cmd) })).json()) as { result: string | null };
      return data.result === null ? jsonResp(body.nx ? PROTOCOL.CONFLICT : PROTOCOL.NOT_FOUND, { ok: false, key, adapter: "upstash" }) : jsonResp(PROTOCOL.STATE_OK, { ok: true, key, adapter: "upstash" }, { "X-Drippy-State-Ns": ns });
    }
    if (sub === "" && method === "DELETE") {
      if (dryRun) return jsonResp(PROTOCOL.STATE_OK, { dry_run: true, would_delete: true, key, adapter: "upstash" });
      const data = (await (await fetch(`${restUrl}/del/${encodeURIComponent(rKey)}`, { method: "POST", headers: authHdr })).json()) as { result: number };
      return jsonResp(PROTOCOL.STATE_OK, { deleted: Number(data.result) > 0, key, adapter: "upstash" }, { "X-Drippy-State-Ns": ns });
    }
    if (sub === "incr" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { delta?: number };
      const delta = typeof body.delta === "number" ? body.delta : 1;
      if (dryRun) return jsonResp(PROTOCOL.STATE_OK, { dry_run: true, key, delta, adapter: "upstash" });
      const data = (await (await fetch(`${restUrl}/incrby/${encodeURIComponent(rKey)}/${Math.trunc(delta)}`, { method: "POST", headers: authHdr })).json()) as { result: number };
      return jsonResp(PROTOCOL.STATE_OK, { ok: true, key, value: Number(data.result), adapter: "upstash" }, { "X-Drippy-State-Ns": ns });
    }
  }

  if (!env.DRIPPY_STATE) return jsonResp(PROTOCOL.SERVICE_UNAVAILABLE, { error: "DRIPPY_STATE binding unavailable", code: "STATE_UNAVAILABLE" });
  const stub = env.DRIPPY_STATE.get(env.DRIPPY_STATE.idFromName(`state:${ns}`));
  const nsHdr = { "X-Drippy-State-Ns": ns };

  if (isTestClock) {
    if (!isLocalDevAllowed(request, env)) return jsonResp(PROTOCOL.NOT_FOUND, { error: "Route not found", code: PROTOCOL.ERRORS.ROUTE_NOT_FOUND });
    const body = (await request.json().catch(() => ({}))) as { offset_ms?: number };
    return jsonResp(PROTOCOL.STATE_OK, await stub._testSetClockOffset(Number(body.offset_ms ?? 0)));
  }

  if (resource === "kv") {
    if (sub === "" && method === "GET") { const r = await stub.kvGet(key); return jsonResp(r.status, r.body, nsHdr); }
    if (sub === "" && method === "PUT") {
      const body = await parseJsonObject(request);
      if (!body) return jsonResp(PROTOCOL.VALIDATION_ERROR, { error: "Expected valid JSON object body", code: PROTOCOL.ERRORS.JSON_DECODE_ERROR });
      const r = await stub.kvSet(key, { value: (body.value === undefined ? null : body.value) as StateJsonValue, ex_ms: typeof body.ex_ms === "number" ? body.ex_ms : undefined, nx: body.nx === true, xx: body.xx === true, dry_run: dryRun });
      return jsonResp(r.status, r.body, nsHdr);
    }
    if (sub === "" && method === "DELETE") { const r = await stub.kvDelete(key, dryRun); return jsonResp(r.status, r.body, nsHdr); }
    if (sub === "incr" && method === "POST") {
      const body = await parseJsonObject(request, true);
      if (!body) return jsonResp(PROTOCOL.VALIDATION_ERROR, { error: "Expected valid JSON object body", code: PROTOCOL.ERRORS.JSON_DECODE_ERROR });
      const r = await stub.kvIncr(key, body.delta !== undefined ? Number(body.delta) : 1, dryRun);
      return jsonResp(r.status, r.body, nsHdr);
    }
    return jsonResp(PROTOCOL.METHOD_NOT_ALLOWED, { error: "Method not allowed", code: "METHOD_NOT_ALLOWED" });
  }

  if (resource === "locks" && method === "POST") {
    if (dryRun && sub !== "acquire") return jsonResp(PROTOCOL.CONFLICT, { error: `Action '${sub}' does not support dry_run`, code: "DRY_RUN_UNSUPPORTED" });
    const body = await parseJsonObject(request);
    if (!body) return jsonResp(PROTOCOL.VALIDATION_ERROR, { error: "Expected valid JSON object body", code: PROTOCOL.ERRORS.JSON_DECODE_ERROR });
    const owner = `${auth.principal}:${typeof body.owner === "string" && body.owner ? body.owner : "default"}`;
    const ttl = body.ttl_ms !== undefined ? Number(body.ttl_ms) : 10_000;
    const tok = Number(body.fencing_token ?? 0);
    if (sub === "acquire") { const r = await stub.lockAcquire(key, owner, ttl, dryRun); return jsonResp(r.status, r.body, nsHdr); }
    if (sub === "renew") { const r = await stub.lockRenew(key, owner, tok, ttl); return jsonResp(r.status, r.body, nsHdr); }
    if (sub === "release") { const r = await stub.lockRelease(key, owner, tok); return jsonResp(r.status, r.body, nsHdr); }
    return jsonResp(PROTOCOL.NOT_FOUND, { error: "Unknown lock action", code: PROTOCOL.ERRORS.ROUTE_NOT_FOUND });
  }

  if (resource === "zset") {
    if (sub === "add" && method === "POST") {
      const body = await parseJsonObject(request);
      if (!body) return jsonResp(PROTOCOL.VALIDATION_ERROR, { error: "Expected valid JSON object body", code: PROTOCOL.ERRORS.JSON_DECODE_ERROR });
      const r = await stub.zadd(key, String(body.member ?? ""), Number(body.score), dryRun);
      return jsonResp(r.status, r.body, nsHdr);
    }
    if (sub === "range" && method === "GET") {
      const p = new URLSearchParams(query);
      const minRaw = p.get("min");
      const maxRaw = p.get("max");
      const limitRaw = p.get("limit");
      const r = await stub.zrange(key, { min: minRaw !== null ? Number(minRaw) : undefined, max: maxRaw !== null ? Number(maxRaw) : undefined, limit: limitRaw ? Number(limitRaw) : undefined, desc: isTruthy(p.get("desc")) });
      return jsonResp(r.status, r.body, nsHdr);
    }
    if (sub !== "" && method === "DELETE") {
      let decodedMember: string;
      try { decodedMember = decodeURIComponent(sub); } catch { return jsonResp(PROTOCOL.BAD_REQUEST, { error: "Malformed URL encoding in member key", code: "INVALID_STATE_KEY" }); }
      const r = await stub.zrem(key, decodedMember, dryRun);
      return jsonResp(r.status, r.body, nsHdr);
    }
    return jsonResp(PROTOCOL.METHOD_NOT_ALLOWED, { error: "Method not allowed", code: "METHOD_NOT_ALLOWED" });
  }

  if (resource === "ratelimit" && method === "POST") {
    if (dryRun) return jsonResp(PROTOCOL.CONFLICT, { error: "Rate limit check does not support dry_run", code: "DRY_RUN_UNSUPPORTED" });
    const body = await parseJsonObject(request, true);
    if (!body) return jsonResp(PROTOCOL.VALIDATION_ERROR, { error: "Expected valid JSON object body", code: PROTOCOL.ERRORS.JSON_DECODE_ERROR });
    const r = await stub.rateLimitCheck(key, body.limit !== undefined ? Number(body.limit) : 10, body.window_ms !== undefined ? Number(body.window_ms) : 60_000);
    return jsonResp(r.status, r.body, { ...nsHdr, ...(r.retryAfter ? { "Retry-After": r.retryAfter } : {}) });
  }

  return jsonResp(PROTOCOL.NOT_FOUND, { error: "Unknown cf.State resource", code: PROTOCOL.ERRORS.ROUTE_NOT_FOUND });
}
