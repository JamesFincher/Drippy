import { DurableObject } from "cloudflare:workers";
import { authenticateRequest, isLocalDevAllowed, resolveSecret, type AuthEnv, type AuthPrincipal } from "./auth";
import { hasUnsafePath, isDryRunMonotonic } from "./http";

export type StateJsonBody = Record<string, string | number | boolean | null | object | undefined>;

export interface StateEnv extends AuthEnv {
  DRIPPY_STATE: DurableObjectNamespace<DrippyStateDO>;
  UPSTASH_REDIS_REST_URL?: string;
  UPSTASH_REDIS_REST_TOKEN?: string;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Drippy-Dry-Run, Idempotency-Key",
};

const NS_RE = /^[a-zA-Z0-9_:-]{1,64}$/;
const KEY_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;

function jsonResp(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: {
      ...CORS_HEADERS,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Drippy-Engine": "blood-wasm-0.0.25",
      ...extra,
    },
  });
}

function isTruthy(raw: string | null): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

function isDryRun(request: Request, query: string): boolean {
  return isDryRunMonotonic(query, request.headers.get("X-Drippy-Dry-Run"));
}

function authorizeStateNamespace(
  auth: AuthPrincipal,
  ns: string
): { status: number; code: string; error: string } | null {
  if (!auth.authenticated) {
    return { status: 401, code: "UNAUTHENTICATED", error: "Bearer authentication required for cf.State" };
  }
  if (auth.scope === "admin") return null;
  if (Array.isArray(auth.shards) && (auth.shards.includes("*") || auth.shards.includes(ns))) {
    return null;
  }
  if (ns === auth.principal || ns.startsWith(`${auth.principal}:`)) {
    return null;
  }
  return {
    status: 403,
    code: "NAMESPACE_ACCESS_DENIED",
    error: `Principal '${auth.principal}' is not authorized to access state namespace '${ns}'`,
  };
}

/**
 * Drippy v0.5.0 `cf.State` SQLite Durable Object.
 * Atomic Redis-style primitives inside `transactionSync`:
 *   - KV (`GET`, `SET` with `ex_ms`/`nx`/`xx`, `DELETE`, `INCR`)
 *   - Distributed locks (`acquire`, `renew`, `release`) with strictly monotonic fencing tokens & alarm expiry
 *   - Sorted sets (`ZADD`, `ZRANGE`, `ZREM`)
 *   - Sliding-window rate limits (`POST /ratelimit/{bucket}`)
 */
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

  private nowMs(): number {
    return Date.now() + this.clockOffsetMs;
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS kv_entries (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL,
        expires_at_ms INTEGER,
        version INTEGER NOT NULL DEFAULT 1,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_kv_expires ON kv_entries(expires_at_ms);

      CREATE TABLE IF NOT EXISTS dist_locks (
        lock_key TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_locks_expires ON dist_locks(expires_at_ms);

      CREATE TABLE IF NOT EXISTS lock_seq (
        lock_key TEXT PRIMARY KEY,
        last_token INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS zset_entries (
        zkey TEXT NOT NULL,
        member TEXT NOT NULL,
        score REAL NOT NULL,
        PRIMARY KEY (zkey, member)
      );
      CREATE INDEX IF NOT EXISTS idx_zset_score ON zset_entries(zkey, score, member);

      CREATE TABLE IF NOT EXISTS rate_limits (
        bucket TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        expires_at_ms INTEGER NOT NULL DEFAULT 0,
        req_id TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_rl_bucket_ts ON rate_limits(bucket, ts_ms);
    `);
    const rlCols = this.ctx.storage.sql.exec<{ name: string }>("PRAGMA table_info(rate_limits)").toArray();
    if (!rlCols.some((c) => c.name === "expires_at_ms")) {
      this.ctx.storage.sql.exec("ALTER TABLE rate_limits ADD COLUMN expires_at_ms INTEGER NOT NULL DEFAULT 0");
    }
    this.ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_rl_expires ON rate_limits(expires_at_ms)");
    this.schemaReady = true;
  }

  private pruneExpiredSync(now: number): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM kv_entries WHERE expires_at_ms IS NOT NULL AND expires_at_ms <= ?",
      now
    );
    this.ctx.storage.sql.exec("DELETE FROM dist_locks WHERE expires_at_ms <= ?", now);
    this.ctx.storage.sql.exec("DELETE FROM rate_limits WHERE expires_at_ms > 0 AND expires_at_ms <= ?", now);
  }

  private async scheduleNextAlarm(): Promise<void> {
    const kvMin = this.ctx.storage.sql
      .exec<{ m: number | null }>("SELECT MIN(expires_at_ms) AS m FROM kv_entries WHERE expires_at_ms IS NOT NULL")
      .one().m;
    const lockMin = this.ctx.storage.sql
      .exec<{ m: number | null }>("SELECT MIN(expires_at_ms) AS m FROM dist_locks")
      .one().m;
    const rlMin = this.ctx.storage.sql
      .exec<{ m: number | null }>("SELECT MIN(expires_at_ms) AS m FROM rate_limits WHERE expires_at_ms > 0")
      .one().m;
    const candidates = [kvMin, lockMin, rlMin].filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    if (candidates.length === 0) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    const nextMs = Math.max(Date.now() + 10, Math.min(...candidates) - this.clockOffsetMs);
    const current = await this.ctx.storage.getAlarm();
    if (current === null || nextMs < current) {
      await this.ctx.storage.setAlarm(nextMs);
    }
  }

  async alarm(): Promise<void> {
    this.ensureSchema();
    this.ctx.storage.transactionSync(() => {
      this.pruneExpiredSync(this.nowMs());
    });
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
      const rows = this.ctx.storage.sql
        .exec<{ v: string; version: number; expires_at_ms: number | null; updated_at_ms: number }>(
          "SELECT v, version, expires_at_ms, updated_at_ms FROM kv_entries WHERE k = ?",
          key
        )
        .toArray();
      if (rows.length === 0) {
        return { status: 404, body: { found: false, key, code: "KEY_NOT_FOUND" } };
      }
      const r = rows[0];
      let value: StateJsonBody[string] = r.v;
      try {
        value = JSON.parse(r.v) as StateJsonBody[string];
      } catch {
        value = r.v;
      }
      return {
        status: 200,
        body: { found: true, key, value, version: r.version, expires_at_ms: r.expires_at_ms, updated_at_ms: r.updated_at_ms },
      };
    });
  }

  async kvSet(
    key: string,
    opts: { value: unknown; ex_ms?: number; nx?: boolean; xx?: boolean; dry_run?: boolean }
  ): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    const now = this.nowMs();
    const exMs =
      typeof opts.ex_ms === "number" && Number.isFinite(opts.ex_ms) && opts.ex_ms > 0
        ? Math.floor(opts.ex_ms)
        : null;
    const expiresAt = exMs !== null ? now + exMs : null;
    const serialized = JSON.stringify(opts.value ?? null);

    if (opts.dry_run) {
      return { status: 200, body: { dry_run: true, would_set: true, key, expires_at_ms: expiresAt } };
    }

    const res = this.ctx.storage.transactionSync(() => {
      this.pruneExpiredSync(now);
      const existing = this.ctx.storage.sql
        .exec<{ version: number }>("SELECT version FROM kv_entries WHERE k = ?", key)
        .toArray();
      if (opts.nx && existing.length > 0) {
        return { status: 409, body: { ok: false, key, code: "KEY_EXISTS" } };
      }
      if (opts.xx && existing.length === 0) {
        return { status: 404, body: { ok: false, key, code: "KEY_NOT_FOUND" } };
      }
      const nextVer = existing.length > 0 ? existing[0].version + 1 : 1;
      this.ctx.storage.sql.exec(
        "INSERT INTO kv_entries(k, v, expires_at_ms, version, updated_at_ms) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(k) DO UPDATE SET v = excluded.v, expires_at_ms = excluded.expires_at_ms, version = excluded.version, updated_at_ms = excluded.updated_at_ms",
        key,
        serialized,
        expiresAt,
        nextVer,
        now
      );
      return { status: 200, body: { ok: true, key, version: nextVer, expires_at_ms: expiresAt } };
    });
    if (res.status === 200 && expiresAt !== null) {
      await this.scheduleNextAlarm();
    }
    return res;
  }

  async kvDelete(key: string, dryRun = false): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    if (dryRun) {
      return { status: 200, body: { dry_run: true, would_delete: true, key } };
    }
    return this.ctx.storage.transactionSync(() => {
      const existing = this.ctx.storage.sql
        .exec<{ k: string }>("SELECT k FROM kv_entries WHERE k = ?", key)
        .toArray();
      if (existing.length === 0) return { status: 200, body: { deleted: false, key } };
      this.ctx.storage.sql.exec("DELETE FROM kv_entries WHERE k = ?", key);
      return { status: 200, body: { deleted: true, key } };
    });
  }

  async kvIncr(key: string, delta = 1, dryRun = false): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    if (!Number.isSafeInteger(delta)) {
      return { status: 422, body: { error: "delta must be a safe integer", code: "VALIDATION_ERROR" } };
    }
    const now = this.nowMs();
    return this.ctx.storage.transactionSync(() => {
      this.pruneExpiredSync(now);
      const rows = this.ctx.storage.sql
        .exec<{ v: string; version: number; expires_at_ms: number | null }>(
          "SELECT v, version, expires_at_ms FROM kv_entries WHERE k = ?",
          key
        )
        .toArray();
      let current = 0;
      let nextVer = 1;
      let exp: number | null = null;
      if (rows.length > 0) {
        const parsed = Number(JSON.parse(rows[0].v));
        if (!Number.isSafeInteger(parsed)) {
          return { status: 422, body: { error: "Existing key is not a safe integer", code: "TYPE_ERROR" } };
        }
        current = parsed;
        nextVer = rows[0].version + 1;
        exp = rows[0].expires_at_ms;
      }
      const next = current + delta;
      if (!Number.isSafeInteger(next)) {
        return { status: 422, body: { error: "Counter overflow", code: "INTEGER_OVERFLOW" } };
      }
      if (dryRun) {
        return { status: 200, body: { dry_run: true, key, current, next } };
      }
      this.ctx.storage.sql.exec(
        "INSERT INTO kv_entries(k, v, expires_at_ms, version, updated_at_ms) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT(k) DO UPDATE SET v = excluded.v, version = excluded.version, updated_at_ms = excluded.updated_at_ms",
        key,
        JSON.stringify(next),
        exp,
        nextVer,
        now
      );
      return { status: 200, body: { ok: true, key, value: next, version: nextVer } };
    });
  }

  async lockAcquire(
    lockKey: string,
    owner: string,
    ttlMs: number,
    dryRun = false
  ): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    if (!owner || !Number.isFinite(ttlMs) || ttlMs < 50 || ttlMs > 300_000) {
      return { status: 422, body: { error: "Require owner and finite ttl_ms in 50..300000", code: "VALIDATION_ERROR" } };
    }
    const now = this.nowMs();
    const expiresAt = now + Math.floor(ttlMs);
    if (dryRun) {
      return { status: 200, body: { dry_run: true, lock_key: lockKey, owner, expires_at_ms: expiresAt } };
    }
    const res = this.ctx.storage.transactionSync(() => {
      this.pruneExpiredSync(now);
      const held = this.ctx.storage.sql
        .exec<{ owner: string; fencing_token: number; expires_at_ms: number }>(
          "SELECT owner, fencing_token, expires_at_ms FROM dist_locks WHERE lock_key = ?",
          lockKey
        )
        .toArray();
      if (held.length > 0) {
        return {
          status: 409,
          body: {
            acquired: false,
            code: "LOCK_HELD",
            lock_key: lockKey,
            expires_at_ms: held[0].expires_at_ms,
          },
        };
      }
      const seqRows = this.ctx.storage.sql
        .exec<{ last_token: number }>("SELECT last_token FROM lock_seq WHERE lock_key = ?", lockKey)
        .toArray();
      const nextToken = (seqRows.length > 0 ? seqRows[0].last_token : 0) + 1;
      this.ctx.storage.sql.exec(
        "INSERT INTO lock_seq(lock_key, last_token) VALUES (?, ?) " +
          "ON CONFLICT(lock_key) DO UPDATE SET last_token = excluded.last_token",
        lockKey,
        nextToken
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO dist_locks(lock_key, owner, fencing_token, expires_at_ms) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(lock_key) DO UPDATE SET owner = excluded.owner, fencing_token = excluded.fencing_token, expires_at_ms = excluded.expires_at_ms",
        lockKey,
        owner,
        nextToken,
        expiresAt
      );
      return {
        status: 200,
        body: { acquired: true, lock_key: lockKey, owner, fencing_token: nextToken, expires_at_ms: expiresAt },
      };
    });
    if (res.status === 200) {
      await this.scheduleNextAlarm();
    }
    return res;
  }

  async lockRenew(
    lockKey: string,
    owner: string,
    fencingToken: number,
    ttlMs: number
  ): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    if (!Number.isFinite(ttlMs) || ttlMs < 50 || ttlMs > 300_000) {
      return { status: 422, body: { error: "ttl_ms must be between 50 and 300000", code: "VALIDATION_ERROR" } };
    }
    const now = this.nowMs();
    const expiresAt = now + Math.floor(ttlMs);
    const res = this.ctx.storage.transactionSync(() => {
      this.pruneExpiredSync(now);
      const held = this.ctx.storage.sql
        .exec<{ owner: string; fencing_token: number }>(
          "SELECT owner, fencing_token FROM dist_locks WHERE lock_key = ?",
          lockKey
        )
        .toArray();
      if (held.length === 0 || held[0].owner !== owner || held[0].fencing_token !== fencingToken) {
        return { status: 409, body: { renewed: false, code: "LOCK_FENCING_MISMATCH", lock_key: lockKey } };
      }
      this.ctx.storage.sql.exec(
        "UPDATE dist_locks SET expires_at_ms = ? WHERE lock_key = ?",
        expiresAt,
        lockKey
      );
      return {
        status: 200,
        body: { renewed: true, lock_key: lockKey, owner, fencing_token: fencingToken, expires_at_ms: expiresAt },
      };
    });
    if (res.status === 200) {
      await this.scheduleNextAlarm();
    }
    return res;
  }

  async lockRelease(
    lockKey: string,
    owner: string,
    fencingToken: number
  ): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    const now = this.nowMs();
    return this.ctx.storage.transactionSync(() => {
      this.pruneExpiredSync(now);
      const held = this.ctx.storage.sql
        .exec<{ owner: string; fencing_token: number }>(
          "SELECT owner, fencing_token FROM dist_locks WHERE lock_key = ?",
          lockKey
        )
        .toArray();
      if (held.length === 0) {
        return { status: 200, body: { released: false, code: "LOCK_NOT_HELD", lock_key: lockKey } };
      }
      if (held[0].owner !== owner || held[0].fencing_token !== fencingToken) {
        return { status: 409, body: { released: false, code: "LOCK_FENCING_MISMATCH", lock_key: lockKey } };
      }
      this.ctx.storage.sql.exec("DELETE FROM dist_locks WHERE lock_key = ?", lockKey);
      return { status: 200, body: { released: true, lock_key: lockKey, fencing_token: fencingToken } };
    });
  }

  async zadd(zkey: string, member: string, score: number, dryRun = false): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    if (!member || !Number.isFinite(score)) {
      return { status: 422, body: { error: "Require non-empty member and finite score", code: "VALIDATION_ERROR" } };
    }
    if (dryRun) {
      return { status: 200, body: { dry_run: true, zkey, member, score } };
    }
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT INTO zset_entries(zkey, member, score) VALUES (?, ?, ?) " +
          "ON CONFLICT(zkey, member) DO UPDATE SET score = excluded.score",
        zkey,
        member,
        score
      );
      return { status: 200, body: { ok: true, zkey, member, score } };
    });
  }

  async zrange(
    zkey: string,
    opts: { min?: number; max?: number; limit?: number; desc?: boolean }
  ): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    const min = typeof opts.min === "number" && Number.isFinite(opts.min) ? opts.min : -Infinity;
    const max = typeof opts.max === "number" && Number.isFinite(opts.max) ? opts.max : Infinity;
    const limit = Math.min(500, Math.max(1, Math.floor(opts.limit ?? 100)));
    const order = opts.desc ? "DESC" : "ASC";
    const rows = this.ctx.storage.sql
      .exec<{ member: string; score: number }>(
        `SELECT member, score FROM zset_entries WHERE zkey = ? AND score >= ? AND score <= ? ORDER BY score ${order}, member ${order} LIMIT ?`,
        zkey,
        min,
        max,
        limit
      )
      .toArray();
    return { status: 200, body: { zkey, items: rows, count: rows.length } };
  }

  async zrem(zkey: string, member: string, dryRun = false): Promise<{ status: number; body: StateJsonBody }> {
    this.ensureSchema();
    if (dryRun) {
      return { status: 200, body: { dry_run: true, would_remove: true, zkey, member } };
    }
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM zset_entries WHERE zkey = ? AND member = ?", zkey, member);
      return { status: 200, body: { ok: true, zkey, member } };
    });
  }

  async rateLimitCheck(
    bucket: string,
    limit: number,
    windowMs: number
  ): Promise<{ status: number; body: StateJsonBody; retryAfter?: string }> {
    this.ensureSchema();
    if (!Number.isFinite(limit) || limit < 1 || limit > 10_000 || !Number.isFinite(windowMs) || windowMs < 100 || windowMs > 86_400_000) {
      return { status: 422, body: { error: "Require limit in 1..10000 and window_ms in 100..86400000", code: "VALIDATION_ERROR" } };
    }
    const effLimit = Math.floor(limit);
    const effWin = Math.floor(windowMs);
    const now = this.nowMs();
    const cutoff = now - effWin;

    const out = this.ctx.storage.transactionSync(() => {
      this.pruneExpiredSync(now);
      this.ctx.storage.sql.exec(
        "DELETE FROM rate_limits WHERE bucket = ? AND ts_ms <= ?",
        bucket,
        cutoff
      );
      const totalCnt = this.ctx.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM rate_limits")
        .one().c;
      if (totalCnt >= 50_000) {
        return {
          status: 503,
          retryAfter: "5",
          body: { allowed: false, code: "RATE_LIMIT_STORE_FULL", bucket },
        };
      }
      const rows = this.ctx.storage.sql
        .exec<{ ts_ms: number }>(
          "SELECT ts_ms FROM rate_limits WHERE bucket = ? ORDER BY ts_ms ASC",
          bucket
        )
        .toArray();
      if (rows.length >= effLimit) {
        const resetAt = rows[0].ts_ms + effWin;
        const retrySec = Math.max(1, Math.ceil((resetAt - now) / 1000));
        return {
          status: 429,
          retryAfter: String(retrySec),
          body: {
            allowed: false,
            code: "RATE_LIMIT_EXCEEDED",
            bucket,
            limit: effLimit,
            remaining: 0,
            reset_at_ms: resetAt,
            retry_after_sec: retrySec,
          },
        };
      }
      const reqId = crypto.randomUUID();
      this.ctx.storage.sql.exec(
        "INSERT INTO rate_limits(bucket, ts_ms, expires_at_ms, req_id) VALUES (?, ?, ?, ?)",
        bucket,
        now,
        now + effWin,
        reqId
      );
      return {
        status: 200,
        body: {
          allowed: true,
          bucket,
          limit: effLimit,
          remaining: Math.max(0, effLimit - rows.length - 1),
          window_ms: effWin,
        },
      };
    });
    if (out.status === 200) {
      await this.scheduleNextAlarm();
    }
    return out;
  }
}

/**
 * Edge HTTP router for Drippy v0.5.0 `cf.State` (`/v1/state/{ns}/...`).
 */
export async function handleStateRoute(
  request: Request,
  env: StateEnv,
  pathname: string,
  query: string,
  opts?: { adapter?: "do" | "upstash"; corsOrigin?: string }
): Promise<Response | null> {
  const resp = await handleStateRouteInner(request, env, pathname, query, opts);
  if (resp && resp.status !== 101 && opts?.corsOrigin) {
    const h = new Headers(resp.headers);
    h.set("Access-Control-Allow-Origin", opts.corsOrigin);
    return new Response(resp.body, { status: resp.status, headers: h });
  }
  return resp;
}

async function handleStateRouteInner(
  request: Request,
  env: StateEnv,
  pathname: string,
  query: string,
  opts?: { adapter?: "do" | "upstash"; corsOrigin?: string }
): Promise<Response | null> {
  if (!pathname.startsWith("/v1/state/")) return null;
  if (hasUnsafePath(pathname)) {
    return jsonResp(400, { error: "Unsafe path rejected", code: "INVALID_PATH" });
  }
  const parts = pathname.slice("/v1/state/".length).split("/");
  if (parts.length < 3) {
    return jsonResp(404, { error: "Invalid state route", code: "ROUTE_NOT_FOUND" });
  }
  const ns = parts[0];
  const resource = parts[1];
  const key = parts[2];
  const sub = parts[3] || "";

  if (!NS_RE.test(ns) || !KEY_RE.test(key)) {
    return jsonResp(400, { error: "Invalid state namespace or key", code: "INVALID_STATE_KEY" });
  }

  const auth = await authenticateRequest(request, env);
  const denied = authorizeStateNamespace(auth, ns);
  if (denied) return jsonResp(denied.status, denied);

  const method = request.method;
  const dryRun = isDryRun(request, query);

  // Optional Upstash Redis REST adapter (`// @drippy.state adapter="upstash"`)
  if (opts?.adapter === "upstash" && resource === "kv") {
    const restUrl = typeof env.UPSTASH_REDIS_REST_URL === "string" ? env.UPSTASH_REDIS_REST_URL.replace(/\/+$/, "") : "";
    const restToken = await resolveSecret(env as unknown as Record<string, unknown>, "UPSTASH_REDIS_REST_TOKEN");
    if (!restUrl || !restToken) {
      return jsonResp(503, { error: "UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN not configured", code: "UPSTASH_NOT_CONFIGURED" });
    }
    const isWrite = method !== "GET" && method !== "HEAD";
    if (isWrite && !dryRun && auth.scope === "read_only") {
      return jsonResp(403, { error: "ReadOnly scope cannot mutate cf.State", code: "SCOPE_READ_ONLY" });
    }
    const rKey = `${ns}:${key}`;
    if (sub === "" && method === "GET") {
      const up = await fetch(`${restUrl}/get/${encodeURIComponent(rKey)}`, { headers: { Authorization: `Bearer ${restToken}` } });
      const data = (await up.json()) as { result: string | null };
      if (data.result === null) return jsonResp(404, { found: false, key, code: "KEY_NOT_FOUND" });
      let value: unknown = data.result;
      try { value = JSON.parse(data.result); } catch {}
      return jsonResp(200, { found: true, key, value, adapter: "upstash" }, { "X-Drippy-State-Ns": ns });
    }
    if (sub === "" && method === "PUT") {
      const body = (await request.json().catch(() => ({}))) as { value?: unknown; ex_ms?: number; nx?: boolean; xx?: boolean };
      if (dryRun) return jsonResp(200, { dry_run: true, would_set: true, key, adapter: "upstash" });
      const cmd: unknown[] = ["SET", rKey, JSON.stringify(body.value ?? null)];
      if (typeof body.ex_ms === "number" && body.ex_ms > 0) cmd.push("PX", Math.floor(body.ex_ms));
      if (body.nx) cmd.push("NX");
      else if (body.xx) cmd.push("XX");
      const up = await fetch(restUrl, {
        method: "POST",
        headers: { Authorization: `Bearer ${restToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(cmd),
      });
      const data = (await up.json()) as { result: string | null };
      if (data.result === null) return jsonResp(body.nx ? 409 : 404, { ok: false, key, adapter: "upstash" });
      return jsonResp(200, { ok: true, key, adapter: "upstash" }, { "X-Drippy-State-Ns": ns });
    }
    if (sub === "" && method === "DELETE") {
      if (dryRun) return jsonResp(200, { dry_run: true, would_delete: true, key, adapter: "upstash" });
      const up = await fetch(`${restUrl}/del/${encodeURIComponent(rKey)}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${restToken}` },
      });
      const data = (await up.json()) as { result: number };
      return jsonResp(200, { deleted: Number(data.result) > 0, key, adapter: "upstash" }, { "X-Drippy-State-Ns": ns });
    }
    if (sub === "incr" && method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { delta?: number };
      const delta = typeof body.delta === "number" ? body.delta : 1;
      if (dryRun) return jsonResp(200, { dry_run: true, key, delta, adapter: "upstash" });
      const up = await fetch(`${restUrl}/incrby/${encodeURIComponent(rKey)}/${Math.trunc(delta)}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${restToken}` },
      });
      const data = (await up.json()) as { result: number };
      return jsonResp(200, { ok: true, key, value: Number(data.result), adapter: "upstash" }, { "X-Drippy-State-Ns": ns });
    }
  }

  if (!env.DRIPPY_STATE) {
    return jsonResp(503, { error: "DRIPPY_STATE binding unavailable", code: "STATE_UNAVAILABLE" });
  }

  const stub = env.DRIPPY_STATE.get(env.DRIPPY_STATE.idFromName(`state:${ns}`));

  // Dev-only controlled-clock test hook
  if (resource === "_test" && key === "clock" && method === "POST") {
    if (!isLocalDevAllowed(request, env)) {
      return jsonResp(404, { error: "Route not found", code: "ROUTE_NOT_FOUND" });
    }
    const body = (await request.json().catch(() => ({}))) as { offset_ms?: number };
    const r = await stub._testSetClockOffset(Number(body.offset_ms ?? 0));
    return jsonResp(200, r);
  }

  const isWrite = method !== "GET" && method !== "HEAD";
  if (isWrite && !dryRun && auth.scope === "read_only") {
    return jsonResp(403, { error: "ReadOnly scope cannot mutate cf.State", code: "SCOPE_READ_ONLY" });
  }

  if (resource === "kv") {
    if (sub === "" && method === "GET") {
      const r = await stub.kvGet(key);
      return jsonResp(r.status, r.body, { "X-Drippy-State-Ns": ns });
    }
    if (sub === "" && method === "PUT") {
      let body: Record<string, unknown>;
      try {
        const raw = await request.text();
        const v = JSON.parse(raw);
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not object");
        body = v as Record<string, unknown>;
      } catch {
        return jsonResp(422, { error: "Expected valid JSON object body", code: "JSON_DECODE_ERROR" });
      }
      const r = await stub.kvSet(key, {
        value: body.value,
        ex_ms: typeof body.ex_ms === "number" ? body.ex_ms : undefined,
        nx: body.nx === true,
        xx: body.xx === true,
        dry_run: dryRun,
      });
      return jsonResp(r.status, r.body, { "X-Drippy-State-Ns": ns });
    }
    if (sub === "" && method === "DELETE") {
      const r = await stub.kvDelete(key, dryRun);
      return jsonResp(r.status, r.body, { "X-Drippy-State-Ns": ns });
    }
    if (sub === "incr" && method === "POST") {
      let body: { delta?: number } = {};
      const raw = await request.text();
      if (raw.trim()) {
        try {
          const v = JSON.parse(raw);
          if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not object");
          body = v as { delta?: number };
        } catch {
          return jsonResp(422, { error: "Expected valid JSON object body", code: "JSON_DECODE_ERROR" });
        }
      }
      const r = await stub.kvIncr(key, body.delta !== undefined ? Number(body.delta) : 1, dryRun);
      return jsonResp(r.status, r.body, { "X-Drippy-State-Ns": ns });
    }
    return jsonResp(405, { error: "Method not allowed", code: "METHOD_NOT_ALLOWED" });
  }

  if (resource === "locks" && method === "POST") {
    if (dryRun && sub !== "acquire") {
      return jsonResp(409, { error: `Action '${sub}' does not support dry_run`, code: "DRY_RUN_UNSUPPORTED" });
    }
    let body: { owner?: string; ttl_ms?: number; fencing_token?: number };
    try {
      const raw = await request.text();
      const v = JSON.parse(raw);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not object");
      body = v as { owner?: string; ttl_ms?: number; fencing_token?: number };
    } catch {
      return jsonResp(422, { error: "Expected valid JSON object body", code: "JSON_DECODE_ERROR" });
    }
    const clientOwner = typeof body.owner === "string" && body.owner ? body.owner : "default";
    const owner = `${auth.principal}:${clientOwner}`;
    if (sub === "acquire") {
      const r = await stub.lockAcquire(key, owner, body.ttl_ms !== undefined ? Number(body.ttl_ms) : 10_000, dryRun);
      return jsonResp(r.status, r.body, { "X-Drippy-State-Ns": ns });
    }
    if (sub === "renew") {
      const r = await stub.lockRenew(key, owner, Number(body.fencing_token ?? 0), body.ttl_ms !== undefined ? Number(body.ttl_ms) : 10_000);
      return jsonResp(r.status, r.body, { "X-Drippy-State-Ns": ns });
    }
    if (sub === "release") {
      const r = await stub.lockRelease(key, owner, Number(body.fencing_token ?? 0));
      return jsonResp(r.status, r.body, { "X-Drippy-State-Ns": ns });
    }
    return jsonResp(404, { error: "Unknown lock action", code: "ROUTE_NOT_FOUND" });
  }

  if (resource === "zset") {
    if (sub === "add" && method === "POST") {
      let body: { member?: string; score?: number };
      try {
        const v = JSON.parse(await request.text());
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not object");
        body = v as { member?: string; score?: number };
      } catch {
        return jsonResp(422, { error: "Expected valid JSON object body", code: "JSON_DECODE_ERROR" });
      }
      const r = await stub.zadd(key, String(body.member ?? ""), Number(body.score), dryRun);
      return jsonResp(r.status, r.body, { "X-Drippy-State-Ns": ns });
    }
    if (sub === "range" && method === "GET") {
      const p = new URLSearchParams(query);
      const minRaw = p.get("min");
      const maxRaw = p.get("max");
      const r = await stub.zrange(key, {
        min: minRaw !== null ? Number(minRaw) : undefined,
        max: maxRaw !== null ? Number(maxRaw) : undefined,
        limit: p.get("limit") ? Number(p.get("limit")) : undefined,
        desc: isTruthy(p.get("desc")),
      });
      return jsonResp(r.status, r.body, { "X-Drippy-State-Ns": ns });
    }
    if (sub !== "" && method === "DELETE") {
      let decodedMember: string;
      try {
        decodedMember = decodeURIComponent(sub);
      } catch {
        return jsonResp(400, { error: "Malformed URL encoding in member key", code: "INVALID_STATE_KEY" });
      }
      const r = await stub.zrem(key, decodedMember, dryRun);
      return jsonResp(r.status, r.body, { "X-Drippy-State-Ns": ns });
    }
    return jsonResp(405, { error: "Method not allowed", code: "METHOD_NOT_ALLOWED" });
  }

  if (resource === "ratelimit" && method === "POST") {
    if (dryRun) {
      return jsonResp(409, { error: "Rate limit check does not support dry_run", code: "DRY_RUN_UNSUPPORTED" });
    }
    let body: { limit?: number; window_ms?: number } = {};
    const raw = await request.text();
    if (raw.trim()) {
      try {
        const v = JSON.parse(raw);
        if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not object");
        body = v as { limit?: number; window_ms?: number };
      } catch {
        return jsonResp(422, { error: "Expected valid JSON object body", code: "JSON_DECODE_ERROR" });
      }
    }
    const r = await stub.rateLimitCheck(
      key,
      body.limit !== undefined ? Number(body.limit) : 10,
      body.window_ms !== undefined ? Number(body.window_ms) : 60_000
    );
    return jsonResp(r.status, r.body, {
      "X-Drippy-State-Ns": ns,
      ...(r.retryAfter ? { "Retry-After": r.retryAfter } : {}),
    });
  }

  return jsonResp(404, { error: "Unknown cf.State resource", code: "ROUTE_NOT_FOUND" });
}
