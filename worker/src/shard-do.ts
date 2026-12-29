import { DurableObject } from "cloudflare:workers";
import drippyWasm from "../dist/drippy.wasm";
import {
  DrippyWasmKernel,
  type DeltaOp,
  type MutationEffect,
  type ShardAccount,
  type ShardEntity,
  type ShardState,
} from "./wasm-bridge";

export interface ShardEnv {
  DRIPPY_OUTBOX_WEBHOOK_URL?: string;
  DRIPPY_OUTBOX_WEBHOOK_SECRET?: string;
  DRIPPY_OUTBOX_CLAIM_TIMEOUT_MS?: string;
}

const DEFAULT_BUDGET_WINDOW_MS = 60_000;
const DEFAULT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_UNDO_WINDOW_MS = 60 * 60 * 1000;
const DEFAULT_MAX_STAGES = 256;
const DEFAULT_MAX_BUDGET_PRINCIPALS = 4096;
const DEFAULT_MAX_IDEMPOTENCY_ROWS = 4096;
const MIN_STAGE_TTL_MS = 1_000;
const MAX_STAGE_TTL_MS = 300_000;
const MAX_OUTBOX_ATTEMPTS = 5;
const DEFAULT_OUTBOX_CLAIM_TIMEOUT_MS = 30_000;
const outboxEncoder = new TextEncoder();

async function signOutboxPayload(secret: string, effectId: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    outboxEncoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, outboxEncoder.encode(`${effectId}\n${payload}`));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `v1=${hex}`;
}

let sharedShardKernel: DrippyWasmKernel | null = null;
function getKernel(): DrippyWasmKernel {
  if (!sharedShardKernel) {
    sharedShardKernel = new DrippyWasmKernel(drippyWasm);
  }
  return sharedShardKernel;
}

export interface ShardMutateRpcReq {
  shardId: string;
  mode: "simulate" | "stage" | "commit";
  principal: string;
  scope: string;
  approvalVerified: boolean;
  routeTier: "read_only" | "mutating" | "requires_approval";
  routeId: string;
  op: DeltaOp;
  intentId: string;
  stageId?: string;
  mutationId?: string;
  stageTtlMs?: number;
  undoWindowMs?: number;
  maxBudget: number;
  windowMs: number;
  idempTtlMs: number;
  idempotencyKey?: string;
  canonicalRequestHash?: string;
  maxStages?: number;
  maxBudgetPrincipals?: number;
  maxIdempRows?: number;
}

export interface ShardStageLookupReply {
  found: boolean;
  expired: boolean;
  stage_id?: string;
  principal?: string;
  required_tier?: number;
  route_id?: string;
  diff_sha256?: string;
  expires_at?: number;
}

export interface ShardCommitStageReq {
  shardId: string;
  stageId: string;
  mutationId: string;
  principal: string;
  scope: string;
  approvalVerified: boolean;
  expectedDiffSha256: string;
  undoWindowMs?: number;
  maxBudget: number;
  windowMs: number;
  maxBudgetPrincipals?: number;
}

export interface ShardUndoLookupReply {
  found: boolean;
  already_undone: boolean;
  expired: boolean;
  mutation_id?: string;
  principal?: string;
  required_tier?: number;
  route_id?: string;
}

export interface ShardUndoReq {
  shardId: string;
  mutationId: string;
  undoMutationId: string;
  principal: string;
  scope: string;
  approvalVerified: boolean;
  maxBudget: number;
  windowMs: number;
  maxBudgetPrincipals?: number;
}

export interface ShardRpcReply {
  status: number;
  body: string;
  budgetRemaining: number;
  idempotencyStatus?: "none" | "stored" | "replayed" | "conflict";
  retryAfter?: string;
  diffSha256?: string;
  stageId?: string;
  expiresAt?: number;
}

function tierToCode(tier: string): number {
  if (tier === "requires_approval") return 2;
  if (tier === "mutating") return 1;
  return 0;
}

function codeToTier(code: number): "read_only" | "mutating" | "requires_approval" {
  if (code === 2) return "requires_approval";
  if (code === 1) return "mutating";
  return "read_only";
}

function scopeToCode(scope: string): number {
  if (scope === "admin") return 2;
  if (scope === "standard") return 1;
  return 0;
}

function hasLockOverlap(a: string[], b: string[]): boolean {
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      if (a[i] === b[j]) return true;
    }
  }
  return false;
}

/**
 * Sharded single-writer SQLite Durable Object powering Drippy v0.4.0's
 * Verified Mutation Engine:
 *  - Pure Blood WASM state transitions (`simulate` | `stage` | `commit` | `undo`)
 *  - Single synchronous `transactionSync` committing state + mutation_log + outbox atomically
 *  - Time-bounded stage leases with DO alarm expiry & conflict locking
 *  - Zero-eviction SQLite budgets and durable idempotency replay with auth revalidation
 */
export class DrippyShardDO extends DurableObject<ShardEnv> {
  private readonly sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: ShardEnv) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS shard_meta (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        shard_id TEXT NOT NULL,
        seq INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shard_accounts (
        id TEXT PRIMARY KEY,
        balance_cents INTEGER NOT NULL,
        version INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS shard_entities (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        count INTEGER NOT NULL,
        tags_json TEXT NOT NULL,
        version INTEGER NOT NULL,
        deleted INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS drippy_mutation_log (
        mutation_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL UNIQUE,
        ts INTEGER NOT NULL,
        principal TEXT NOT NULL,
        required_tier INTEGER NOT NULL,
        route_id TEXT NOT NULL,
        intent_hash TEXT NOT NULL,
        patch_json TEXT NOT NULL,
        undo_op_json TEXT,
        undo_patch_json TEXT NOT NULL,
        undone_at INTEGER,
        undo_expires_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS drippy_stages (
        stage_id TEXT PRIMARY KEY,
        principal TEXT NOT NULL,
        required_tier INTEGER NOT NULL,
        route_id TEXT NOT NULL,
        diff_sha256 TEXT NOT NULL,
        lock_keys_json TEXT NOT NULL,
        op_json TEXT NOT NULL,
        patch_json TEXT NOT NULL,
        undo_op_json TEXT,
        undo_patch_json TEXT NOT NULL,
        effects_json TEXT NOT NULL,
        expected_seq INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_drippy_stages_exp ON drippy_stages(expires_at);
      CREATE TABLE IF NOT EXISTS drippy_expired_stages (
        stage_id TEXT PRIMARY KEY,
        expired_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS drippy_outbox (
        effect_id TEXT PRIMARY KEY,
        mutation_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        kind TEXT NOT NULL,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL,
        next_attempt_at INTEGER NOT NULL,
        delivered_at INTEGER,
        last_error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_drippy_outbox_status ON drippy_outbox(status, next_attempt_at);
      CREATE TABLE IF NOT EXISTS drippy_outbox_deliveries (
        effect_id TEXT PRIMARY KEY,
        delivered_at INTEGER NOT NULL,
        topic TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS drippy_budgets (
        principal TEXT PRIMARY KEY,
        remaining INTEGER NOT NULL,
        reset_at INTEGER NOT NULL,
        last_seen INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS drippy_idempotency (
        scope_key TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        required_tier INTEGER NOT NULL,
        status INTEGER NOT NULL,
        body TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
    `);
    const cols = this.sql.exec("PRAGMA table_info(shard_entities)").toArray() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "deleted")) {
      this.sql.exec("ALTER TABLE shard_entities ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0");
    }
    // Durable startup recovery: immediately reclaim expired in_flight claims and re-arm any pending alarm
    this.ctx.blockConcurrencyWhile(async () => {
      this.reclaimExpiredInFlightSync(Date.now());
      await this.scheduleNextAlarm();
    });
  }

  private alarmQueue: Promise<void> = Promise.resolve();
  private readonly activePreArms = new Map<number, number>();

  private runAlarmSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.alarmQueue.then(fn, fn);
    this.alarmQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  /**
   * Serialized Write-Ahead Alarm helper: durably ensures an alarm is armed at or before
   * `targetMs` BEFORE a `transactionSync` commits outbox rows, stage leases, or `in_flight`
   * claims. Returns a release function to invoke in `finally` after `transactionSync` finishes
   * so concurrent `scheduleNextAlarm()` calls never cancel or push back an in-flight pre-arm.
   */
  private async acquirePreArm(targetMs: number): Promise<() => void> {
    await this.runAlarmSerialized(async () => {
      this.activePreArms.set(targetMs, (this.activePreArms.get(targetMs) ?? 0) + 1);
      const cur = await this.ctx.storage.getAlarm();
      if (cur === null || cur > targetMs) {
        await this.ctx.storage.setAlarm(targetMs);
      }
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cnt = this.activePreArms.get(targetMs) ?? 0;
      if (cnt <= 1) this.activePreArms.delete(targetMs);
      else this.activePreArms.set(targetMs, cnt - 1);
    };
  }

  private getClaimTimeoutMs(): number {
    const raw = this.env?.DRIPPY_OUTBOX_CLAIM_TIMEOUT_MS;
    if (!raw) return DEFAULT_OUTBOX_CLAIM_TIMEOUT_MS;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 250 ? n : DEFAULT_OUTBOX_CLAIM_TIMEOUT_MS;
  }

  private reclaimExpiredInFlightSync(now: number): number {
    const expired = this.sql
      .exec(
        "SELECT effect_id, attempts FROM drippy_outbox WHERE status = 'in_flight' AND next_attempt_at <= ?",
        now
      )
      .toArray() as Array<{ effect_id: string; attempts: number }>;
    for (const row of expired) {
      const att = Number(row.attempts);
      if (att >= MAX_OUTBOX_ATTEMPTS) {
        this.sql.exec(
          "UPDATE drippy_outbox SET status = 'failed', last_error = 'claim_lease_expired_max_attempts' WHERE effect_id = ? AND status = 'in_flight'",
          row.effect_id
        );
      } else {
        this.sql.exec(
          "UPDATE drippy_outbox SET status = 'pending', next_attempt_at = ?, last_error = 'claim_lease_expired_reclaimed' WHERE effect_id = ? AND status = 'in_flight'",
          now,
          row.effect_id
        );
      }
    }
    return expired.length;
  }

  private ensureMeta(shardId: string): number {
    const row = this.sql.exec("SELECT shard_id, seq FROM shard_meta WHERE id = 1").toArray()[0] as
      | { shard_id: string; seq: number }
      | undefined;
    if (row) return Number(row.seq);
    this.sql.exec("INSERT INTO shard_meta (id, shard_id, seq) VALUES (1, ?, 0)", shardId);
    return 0;
  }

  private loadStateReadOnlySync(shardId: string): ShardState {
    const metaRow = this.sql.exec("SELECT seq FROM shard_meta WHERE id = 1").toArray()[0] as
      | { seq: number }
      | undefined;
    const seq = metaRow ? Number(metaRow.seq) : 0;
    const accRows = this.sql
      .exec("SELECT id, balance_cents, version FROM shard_accounts ORDER BY id ASC")
      .toArray() as Array<{ id: string; balance_cents: number; version: number }>;
    const entRows = this.sql
      .exec("SELECT id, title, status, count, tags_json, version, deleted FROM shard_entities ORDER BY id ASC")
      .toArray() as Array<{
      id: string;
      title: string;
      status: string;
      count: number;
      tags_json: string;
      version: number;
      deleted: number;
    }>;
    return {
      shard_id: shardId,
      seq,
      accounts: accRows.map((r) => ({ id: r.id, balance_cents: Number(r.balance_cents), version: Number(r.version) })),
      entities: entRows.map((r) => ({
        id: r.id,
        title: r.title,
        status: r.status,
        count: Number(r.count),
        tags: JSON.parse(r.tags_json) as string[],
        version: Number(r.version),
        deleted: Boolean(r.deleted),
      })),
    };
  }

  private loadStateSync(shardId: string): ShardState {
    this.ensureMeta(shardId);
    return this.loadStateReadOnlySync(shardId);
  }

  private persistStateSync(next: ShardState): void {
    this.sql.exec("INSERT OR REPLACE INTO shard_meta (id, shard_id, seq) VALUES (1, ?, ?)", next.shard_id, next.seq);
    this.sql.exec("DELETE FROM shard_accounts");
    for (const a of next.accounts) {
      this.sql.exec(
        "INSERT INTO shard_accounts (id, balance_cents, version) VALUES (?, ?, ?)",
        a.id,
        a.balance_cents,
        a.version
      );
    }
    this.sql.exec("DELETE FROM shard_entities");
    for (const e of next.entities) {
      this.sql.exec(
        "INSERT INTO shard_entities (id, title, status, count, tags_json, version, deleted) VALUES (?, ?, ?, ?, ?, ?, ?)",
        e.id,
        e.title,
        e.status,
        e.count,
        JSON.stringify(e.tags),
        e.version,
        e.deleted ? 1 : 0
      );
    }
  }

  private hasBudgetCapacity(now: number, maxPrincipals: number): boolean {
    const cnt = this.sql.exec("SELECT COUNT(*) AS cnt FROM drippy_budgets").toArray()[0] as { cnt: number } | undefined;
    if (!cnt || Number(cnt.cnt) < maxPrincipals) return true;
    this.sql.exec("DELETE FROM drippy_budgets WHERE reset_at <= ?", now);
    const after = this.sql.exec("SELECT COUNT(*) AS cnt FROM drippy_budgets").toArray()[0] as { cnt: number } | undefined;
    return !after || Number(after.cnt) < maxPrincipals;
  }

  private hasIdempCapacity(now: number, maxRows: number): boolean {
    const cnt = this.sql.exec("SELECT COUNT(*) AS cnt FROM drippy_idempotency").toArray()[0] as { cnt: number } | undefined;
    if (!cnt || Number(cnt.cnt) < maxRows) return true;
    this.sql.exec("DELETE FROM drippy_idempotency WHERE expires_at <= ?", now);
    const after = this.sql.exec("SELECT COUNT(*) AS cnt FROM drippy_idempotency").toArray()[0] as { cnt: number } | undefined;
    return !after || Number(after.cnt) < maxRows;
  }

  private readBudget(principal: string, maxBudget: number, windowMs: number, now: number) {
    const row = this.sql
      .exec("SELECT remaining, reset_at FROM drippy_budgets WHERE principal = ?", principal)
      .toArray()[0] as { remaining: number; reset_at: number } | undefined;
    const expired = !row || now >= Number(row.reset_at);
    return {
      exists: Boolean(row),
      remaining: expired ? maxBudget : Math.min(Number(row.remaining), maxBudget),
      resetAt: expired ? now + windowMs : Number(row.reset_at),
    };
  }

  private writeBudgetSync(principal: string, remaining: number, resetAt: number, now: number): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO drippy_budgets (principal, remaining, reset_at, last_seen) VALUES (?, ?, ?, ?)",
      principal,
      Math.max(0, remaining),
      resetAt,
      now
    );
  }

  private authorizeTier(tier: number, scope: string, approvalVerified: boolean): { status: number; code: string; msg: string } | null {
    const sc = scopeToCode(scope);
    if (tier === 1 && sc < 1) {
      return { status: 403, code: "SCOPE_READ_ONLY", msg: "ReadOnly scope cannot execute mutating operations" };
    }
    if (tier === 2 && sc < 2) {
      return { status: 403, code: "APPROVAL_TIER_REQUIRED", msg: "Admin scope required for requires_approval route" };
    }
    if (tier === 2 && !approvalVerified) {
      return { status: 403, code: "MISSING_APPROVAL_TOKEN", msg: "Valid action-bound X-Approval-Token required" };
    }
    return null;
  }

  private pruneExpiredStagesSync(now: number): void {
    const expired = this.sql
      .exec("SELECT stage_id FROM drippy_stages WHERE expires_at <= ?", now)
      .toArray() as Array<{ stage_id: string }>;
    for (const row of expired) {
      this.sql.exec("INSERT OR REPLACE INTO drippy_expired_stages (stage_id, expired_at) VALUES (?, ?)", row.stage_id, now);
    }
    if (expired.length > 0) {
      this.sql.exec("DELETE FROM drippy_stages WHERE expires_at <= ?", now);
    }
    this.sql.exec("DELETE FROM drippy_expired_stages WHERE expired_at <= ?", now - 3_600_000);
  }

  private findConflictingStage(now: number, lockKeys: string[], excludeStageId?: string): string | null {
    if (lockKeys.length === 0) return null;
    this.pruneExpiredStagesSync(now);
    const rows = this.sql
      .exec("SELECT stage_id, lock_keys_json FROM drippy_stages WHERE expires_at > ?", now)
      .toArray() as Array<{ stage_id: string; lock_keys_json: string }>;
    for (const row of rows) {
      if (excludeStageId && row.stage_id === excludeStageId) continue;
      const held = JSON.parse(row.lock_keys_json) as string[];
      if (hasLockOverlap(lockKeys, held)) {
        return row.stage_id;
      }
    }
    return null;
  }

  private insertEffectsSync(mutationId: string, seq: number, effects: MutationEffect[], now: number): void {
    for (const eff of effects) {
      this.sql.exec(
        "INSERT OR IGNORE INTO drippy_outbox (effect_id, mutation_id, seq, kind, topic, payload_json, status, attempts, next_attempt_at, delivered_at, last_error) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, NULL)",
        eff.effect_key,
        mutationId,
        seq,
        eff.kind,
        eff.topic,
        eff.payload_json,
        now
      );
    }
  }

  private drainOutboxLocalStubSync(now: number): {
    delivery_mode: "local_sink_stub";
    drained: number;
    failed: number;
    total_deliveries: number;
    note: string;
  } {
    const pending = this.sql
      .exec(
        "SELECT effect_id, topic, payload_json, attempts FROM drippy_outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY seq ASC LIMIT 100",
        now
      )
      .toArray() as Array<{ effect_id: string; topic: string; payload_json: string; attempts: number }>;
    let drained = 0;
    for (const row of pending) {
      // Local SQLite sink stub (idempotent by effect_id) used when DRIPPY_OUTBOX_WEBHOOK_URL is unset
      this.sql.exec(
        "INSERT OR IGNORE INTO drippy_outbox_deliveries (effect_id, delivered_at, topic, payload_json) VALUES (?, ?, ?, ?)",
        row.effect_id,
        now,
        row.topic,
        row.payload_json
      );
      this.sql.exec(
        "UPDATE drippy_outbox SET status = 'local_stub', attempts = ?, delivered_at = ?, last_error = NULL WHERE effect_id = ?",
        Number(row.attempts) + 1,
        now,
        row.effect_id
      );
      drained++;
    }
    const tot = this.sql.exec("SELECT COUNT(*) AS cnt FROM drippy_outbox_deliveries").toArray()[0] as { cnt: number };
    return {
      delivery_mode: "local_sink_stub",
      drained,
      failed: 0,
      total_deliveries: Number(tot?.cnt || 0),
      note: "No DRIPPY_OUTBOX_WEBHOOK_URL configured; recorded in local SQLite delivery sink stub.",
    };
  }

  private async drainOutboxWithMode(): Promise<{
    delivery_mode: "webhook" | "local_sink_stub";
    drained: number;
    failed: number;
    total_deliveries: number;
    note?: string;
  }> {
    const now = Date.now();
    const webhookUrl = this.env?.DRIPPY_OUTBOX_WEBHOOK_URL?.trim();
    // Always prune expired stage leases independently of outbox availability
    this.ctx.storage.transactionSync(() => this.pruneExpiredStagesSync(now));
    if (!webhookUrl) {
      return this.ctx.storage.transactionSync(() => this.drainOutboxLocalStubSync(now));
    }

    // External webhook delivery: claim ONE event immediately before sending it so an earlier
    // slow request can never expire a later queued event's lease before its first fetch() begins.
    // Reclaims expired in_flight rows inside transactionSync (zero awaits), schedules recovery alarm
    // BEFORE fetch(), fences completion updates by monotonic attempt number, and marks 'delivered'
    // ONLY on HTTP 2xx ack (preserving effect_id as consumer idempotency key).
    const claimTimeoutMs = this.getClaimTimeoutMs();
    const secret = this.env?.DRIPPY_OUTBOX_WEBHOOK_SECRET || "";
    let drained = 0;
    let failed = 0;

    for (let iter = 0; iter < 50; iter++) {
      // Peek synchronously first so we only pre-arm a Write-Ahead Alarm when work exists
      const peekAt = Date.now();
      this.reclaimExpiredInFlightSync(peekAt);
      const hasDue = this.sql
        .exec("SELECT effect_id FROM drippy_outbox WHERE status = 'pending' AND next_attempt_at <= ? LIMIT 1", peekAt)
        .toArray().length > 0;
      if (!hasDue) break;

      // Pre-arm serialized recovery alarm BEFORE transactionSync marks the row 'in_flight'
      const leaseDeadline = Date.now() + claimTimeoutMs;
      const releaseClaimAlarm = await this.acquirePreArm(leaseDeadline + 50);

      let row: {
        effect_id: string;
        mutation_id: string;
        seq: number;
        kind: string;
        topic: string;
        payload_json: string;
        attempts: number;
      } | null = null;
      try {
        const claimAt = Date.now();
        row = this.ctx.storage.transactionSync(() => {
          if (iter === 0) this.pruneExpiredStagesSync(claimAt);
          this.reclaimExpiredInFlightSync(claimAt);
          const hit = this.sql
            .exec(
              "SELECT effect_id, mutation_id, seq, kind, topic, payload_json, attempts FROM drippy_outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY seq ASC LIMIT 1",
              claimAt
            )
            .toArray()[0] as
            | {
                effect_id: string;
                mutation_id: string;
                seq: number;
                kind: string;
                topic: string;
                payload_json: string;
                attempts: number;
              }
            | undefined;
          if (!hit) return null;
          this.sql.exec(
            "UPDATE drippy_outbox SET status = 'in_flight', attempts = ?, next_attempt_at = ? WHERE effect_id = ?",
            Number(hit.attempts) + 1,
            leaseDeadline,
            hit.effect_id
          );
          return hit;
        });
      } finally {
        releaseClaimAlarm();
      }
      if (!row) break;

      const attempt = Number(row.attempts) + 1;
      const bodyStr = JSON.stringify({
        effect_id: row.effect_id,
        mutation_id: row.mutation_id,
        seq: Number(row.seq),
        kind: row.kind,
        topic: row.topic,
        payload: JSON.parse(row.payload_json),
      });
      let ok = false;
      let errMsg = "";
      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "Idempotency-Key": row.effect_id,
        };
        if (secret) {
          headers["X-Drippy-Outbox-Signature"] = await signOutboxPayload(secret, row.effect_id, bodyStr);
        }
        const resp = await fetch(webhookUrl, { method: "POST", headers, body: bodyStr });
        ok = resp.ok;
        if (!ok) errMsg = `HTTP ${resp.status}`;
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }

      const doneAt = Date.now();
      this.ctx.storage.transactionSync(() => {
        const cur = this.sql
          .exec("SELECT status, attempts FROM drippy_outbox WHERE effect_id = ?", row.effect_id)
          .toArray()[0] as { status: string; attempts: number } | undefined;
        if (!cur) return;
        if (ok) {
          this.sql.exec(
            "INSERT OR IGNORE INTO drippy_outbox_deliveries (effect_id, delivered_at, topic, payload_json) VALUES (?, ?, ?, ?)",
            row.effect_id,
            doneAt,
            row.topic,
            row.payload_json
          );
          if (String(cur.status) !== "delivered") {
            this.sql.exec(
              "UPDATE drippy_outbox SET status = 'delivered', delivered_at = ?, last_error = NULL WHERE effect_id = ? AND status != 'delivered'",
              doneAt,
              row.effect_id
            );
            drained++;
          }
        } else if (String(cur.status) === "in_flight" && Number(cur.attempts) === attempt) {
          // Fencing token guard: stale attempts whose claim lease was superseded can NEVER overwrite newer claims.
          const nextStatus = attempt >= MAX_OUTBOX_ATTEMPTS ? "failed" : "pending";
          const backoffMs = Math.min(60_000, 500 * Math.pow(2, Math.min(attempt, 7)));
          this.sql.exec(
            "UPDATE drippy_outbox SET status = ?, next_attempt_at = ?, last_error = ? WHERE effect_id = ? AND status = 'in_flight' AND attempts = ?",
            nextStatus,
            doneAt + backoffMs,
            errMsg.slice(0, 256),
            row.effect_id,
            attempt
          );
          failed++;
        }
      });
    }

    const tot = this.sql.exec("SELECT COUNT(*) AS cnt FROM drippy_outbox_deliveries").toArray()[0] as { cnt: number };
    return {
      delivery_mode: "webhook",
      drained,
      failed,
      total_deliveries: Number(tot?.cnt || 0),
    };
  }

  private async scheduleNextAlarm(): Promise<void> {
    await this.runAlarmSerialized(async () => {
      const now = Date.now();
      const expRow = this.sql
        .exec("SELECT MIN(expires_at) AS next_exp FROM drippy_stages WHERE expires_at > ?", now)
        .toArray()[0] as { next_exp: number | null } | undefined;
      const outRow = this.sql
        .exec("SELECT MIN(next_attempt_at) AS next_out FROM drippy_outbox WHERE status IN ('pending', 'in_flight')")
        .toArray()[0] as { next_out: number | null } | undefined;
      const candidates: number[] = [];
      if (expRow?.next_exp !== null && expRow?.next_exp !== undefined) candidates.push(Number(expRow.next_exp));
      if (outRow?.next_out !== null && outRow?.next_out !== undefined) candidates.push(Math.max(now + 250, Number(outRow.next_out)));
      for (const preMs of this.activePreArms.keys()) {
        candidates.push(preMs);
      }
      if (candidates.length > 0) {
        await this.ctx.storage.setAlarm(Math.min(...candidates));
      } else {
        await this.ctx.storage.deleteAlarm();
      }
    });
  }

  async alarm(): Promise<void> {
    this.ctx.storage.transactionSync(() => this.pruneExpiredStagesSync(Date.now()));
    await this.drainOutboxWithMode();
    await this.scheduleNextAlarm();
  }

  getState(shardId: string) {
    const now = Date.now();
    const state = this.loadStateReadOnlySync(shardId);
    const activeStages = this.sql
      .exec("SELECT stage_id, principal, required_tier, route_id, lock_keys_json, expires_at FROM drippy_stages WHERE expires_at > ? ORDER BY created_at ASC", now)
      .toArray() as Array<{
      stage_id: string;
      principal: string;
      required_tier: number;
      route_id: string;
      lock_keys_json: string;
      expires_at: number;
    }>;
    const pendingOutbox = this.sql
      .exec("SELECT effect_id, mutation_id, seq, topic, status FROM drippy_outbox WHERE status IN ('pending', 'in_flight') ORDER BY seq ASC")
      .toArray();
    return {
      ...state,
      entities: state.entities.filter((e) => !e.deleted),
      active_stages: activeStages.map((s) => ({
        stage_id: s.stage_id,
        principal: s.principal,
        required_tier: codeToTier(Number(s.required_tier)),
        route_id: s.route_id,
        lock_keys: JSON.parse(s.lock_keys_json) as string[],
        expires_at: Number(s.expires_at),
      })),
      pending_outbox_count: pendingOutbox.length,
    };
  }

  lookupStage(stageId: string): ShardStageLookupReply {
    const now = Date.now();
    const row = this.sql
      .exec("SELECT stage_id, principal, required_tier, route_id, diff_sha256, expires_at FROM drippy_stages WHERE stage_id = ?", stageId)
      .toArray()[0] as
      | {
          stage_id: string;
          principal: string;
          required_tier: number;
          route_id: string;
          diff_sha256: string;
          expires_at: number;
        }
      | undefined;
    if (!row) {
      const tombstone = this.sql
        .exec("SELECT stage_id FROM drippy_expired_stages WHERE stage_id = ?", stageId)
        .toArray()[0] as { stage_id: string } | undefined;
      if (tombstone) return { found: true, expired: true, stage_id: tombstone.stage_id };
      return { found: false, expired: false };
    }
    if (now >= Number(row.expires_at)) {
      this.sql.exec("INSERT OR REPLACE INTO drippy_expired_stages (stage_id, expired_at) VALUES (?, ?)", stageId, now);
      this.sql.exec("DELETE FROM drippy_stages WHERE stage_id = ?", stageId);
      return { found: true, expired: true, stage_id: row.stage_id };
    }
    return {
      found: true,
      expired: false,
      stage_id: row.stage_id,
      principal: row.principal,
      required_tier: Number(row.required_tier),
      route_id: row.route_id,
      diff_sha256: row.diff_sha256,
      expires_at: Number(row.expires_at),
    };
  }

  lookupMutationForUndo(mutationId: string): ShardUndoLookupReply {
    const now = Date.now();
    const row = this.sql
      .exec(
        "SELECT mutation_id, principal, required_tier, route_id, undone_at, undo_expires_at FROM drippy_mutation_log WHERE mutation_id = ?",
        mutationId
      )
      .toArray()[0] as
      | {
          mutation_id: string;
          principal: string;
          required_tier: number;
          route_id: string;
          undone_at: number | null;
          undo_expires_at: number;
        }
      | undefined;
    if (!row) return { found: false, already_undone: false, expired: false };
    return {
      found: true,
      already_undone: row.undone_at !== null,
      expired: now >= Number(row.undo_expires_at),
      mutation_id: row.mutation_id,
      principal: row.principal,
      required_tier: Number(row.required_tier),
      route_id: row.route_id,
    };
  }

  async mutate(req: ShardMutateRpcReq): Promise<ShardRpcReply> {
    const now = Date.now();
    const windowMs = req.windowMs >= 50 ? req.windowMs : DEFAULT_BUDGET_WINDOW_MS;
    const idempTtlMs = req.idempTtlMs >= 50 ? req.idempTtlMs : DEFAULT_IDEMPOTENCY_TTL_MS;
    const undoWindowMs = req.undoWindowMs && req.undoWindowMs >= 1000 ? req.undoWindowMs : DEFAULT_UNDO_WINDOW_MS;
    const maxStages = req.maxStages && req.maxStages >= 1 ? req.maxStages : DEFAULT_MAX_STAGES;
    const maxBudgetPrincipals = req.maxBudgetPrincipals && req.maxBudgetPrincipals >= 1 ? req.maxBudgetPrincipals : DEFAULT_MAX_BUDGET_PRINCIPALS;
    const maxIdempRows = req.maxIdempRows && req.maxIdempRows >= 1 ? req.maxIdempRows : DEFAULT_MAX_IDEMPOTENCY_ROWS;
    const reqTierCode = tierToCode(req.routeTier);

    // 1. Validate stage TTL bounds before entering transaction
    let stageTtlMs = req.stageTtlMs ?? 60_000;
    if (req.mode === "stage" && (!Number.isFinite(stageTtlMs) || stageTtlMs < MIN_STAGE_TTL_MS || stageTtlMs > MAX_STAGE_TTL_MS)) {
      return {
        status: 422,
        budgetRemaining: req.maxBudget,
        body: JSON.stringify({
          error: `stage_ttl_ms must be between ${MIN_STAGE_TTL_MS} and ${MAX_STAGE_TTL_MS}`,
          code: "INVALID_STAGE_TTL",
        }),
      };
    }

    // TRUE READ-ONLY SIMULATE: zero SQLite writes (no prune, no shard_meta init, no budget write)
    if (req.mode === "simulate") {
      const budget = this.readBudget(req.principal, req.maxBudget, windowMs, now);
      const curState = this.loadStateReadOnlySync(req.shardId);
      const evalRes = getKernel().mutateEval({
        state: curState,
        mode: "simulate",
        principal: req.principal,
        scope: req.scope,
        approval_verified: req.approvalVerified,
        route_tier: req.routeTier,
        intent_id: req.intentId,
        op: req.op,
      });
      if (budget.remaining < evalRes.budget_cost) {
        return {
          status: 429,
          budgetRemaining: budget.remaining,
          retryAfter: String(Math.max(1, Math.ceil((budget.resetAt - now) / 1000))),
          body: JSON.stringify({
            error: "Remaining call budget exhausted",
            code: "AGENT_BUDGET_EXHAUSTED",
            cost: evalRes.budget_cost,
            remaining: budget.remaining,
          }),
        };
      }
      if (!evalRes.ok) {
        return {
          status: evalRes.status,
          budgetRemaining: budget.remaining,
          body: evalRes.error_body_json || JSON.stringify({ error: evalRes.code, code: evalRes.code }),
        };
      }
      return {
        status: 200,
        budgetRemaining: budget.remaining,
        body: JSON.stringify({
          mode: "simulate",
          shard_id: req.shardId,
          version: evalRes.next_version,
          estimated_cost: evalRes.budget_cost,
          patch: JSON.parse(evalRes.patch_json),
          undo_patch: JSON.parse(evalRes.undo_patch_json),
          effects: evalRes.effects.map((e) => ({
            effect_key: e.effect_key,
            kind: e.kind,
            topic: e.topic,
            payload: JSON.parse(e.payload_json),
          })),
          lock_keys: evalRes.lock_keys,
        }),
      };
    }

    // 2. Compute canonical diff hash deterministically for stage mode (zero awaits inside transactionSync)
    let stageDiffDigest = "";
    if (req.mode === "stage") {
      const preBuf = new TextEncoder().encode(JSON.stringify({ shard: req.shardId, route: req.routeId, op: req.op }));
      const digestBuf = await crypto.subtle.digest("SHA-256", preBuf);
      stageDiffDigest = Array.from(new Uint8Array(digestBuf))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }

    // Serialized Write-Ahead Alarm: arm alarm BEFORE transactionSync commits stage lease or outbox row
    const releaseMutPreArm =
      req.mode === "commit"
        ? await this.acquirePreArm(now + 250)
        : req.mode === "stage"
          ? await this.acquirePreArm(now + Math.round(stageTtlMs))
          : () => {};

    let needAlarm = false;
    let reply: ShardRpcReply;
    try {
      reply = this.ctx.storage.transactionSync((): ShardRpcReply => {
      const now = Date.now();
      // Prune expired stages synchronously (recording tombstones for 410 responses)
      this.pruneExpiredStagesSync(now);

      const budget = this.readBudget(req.principal, req.maxBudget, windowMs, now);
      if (!budget.exists && !this.hasBudgetCapacity(now, maxBudgetPrincipals)) {
        return {
          status: 503,
          budgetRemaining: 0,
          retryAfter: "5",
          body: JSON.stringify({ error: "Budget store at capacity", code: "BUDGET_STORE_FULL" }),
        };
      }

      // Idempotency replay/conflict check on commit mode (auth revalidated!)
      const useIdemp = req.mode === "commit" && Boolean(req.idempotencyKey);
      const scopeKey = useIdemp ? `${req.principal}\n${req.shardId}\n${req.routeId}\n${req.idempotencyKey}` : "";
      if (useIdemp) {
        const iRow = this.sql
          .exec(
            "SELECT request_hash, required_tier, status, body, expires_at FROM drippy_idempotency WHERE scope_key = ?",
            scopeKey
          )
          .toArray()[0] as
          | { request_hash: string; required_tier: number; status: number; body: string; expires_at: number }
          | undefined;
        if (iRow) {
          if (Number(iRow.expires_at) > now) {
            const denied = this.authorizeTier(Math.max(reqTierCode, Number(iRow.required_tier)), req.scope, req.approvalVerified);
            if (denied) {
              return {
                status: denied.status,
                budgetRemaining: budget.remaining,
                idempotencyStatus: "none",
                body: JSON.stringify({ error: denied.msg, code: denied.code }),
              };
            }
            if (iRow.request_hash !== (req.canonicalRequestHash || "")) {
              return {
                status: 409,
                budgetRemaining: budget.remaining,
                idempotencyStatus: "conflict",
                body: JSON.stringify({
                  error: "Idempotency-Key reused with different request inputs",
                  code: "IDEMPOTENCY_KEY_CONFLICT",
                }),
              };
            }
            return {
              status: Number(iRow.status),
              budgetRemaining: budget.remaining,
              idempotencyStatus: "replayed",
              body: iRow.body,
            };
          }
          this.sql.exec("DELETE FROM drippy_idempotency WHERE scope_key = ?", scopeKey);
        }
        if (!this.hasIdempCapacity(now, maxIdempRows)) {
          return {
            status: 503,
            budgetRemaining: budget.remaining,
            retryAfter: "5",
            idempotencyStatus: "none",
            body: JSON.stringify({ error: "Idempotency store at capacity", code: "IDEMPOTENCY_STORE_FULL" }),
          };
        }
      }

      const curState = this.loadStateSync(req.shardId);
      const evalRes = getKernel().mutateEval({
        state: curState,
        mode: req.mode,
        principal: req.principal,
        scope: req.scope,
        approval_verified: req.approvalVerified,
        route_tier: req.routeTier,
        intent_id: req.intentId,
        op: req.op,
      });

      if (budget.remaining < evalRes.budget_cost) {
        return {
          status: 429,
          budgetRemaining: budget.remaining,
          retryAfter: String(Math.max(1, Math.ceil((budget.resetAt - now) / 1000))),
          body: JSON.stringify({
            error: "Remaining call budget exhausted",
            code: "AGENT_BUDGET_EXHAUSTED",
            cost: evalRes.budget_cost,
            remaining: budget.remaining,
          }),
        };
      }

      const nextRemaining = Math.max(0, budget.remaining - evalRes.budget_cost);
      if (!evalRes.ok) {
        if (evalRes.budget_cost > 0) this.writeBudgetSync(req.principal, nextRemaining, budget.resetAt, now);
        return {
          status: evalRes.status,
          budgetRemaining: nextRemaining,
          body: evalRes.error_body_json || JSON.stringify({ error: evalRes.code, code: evalRes.code }),
        };
      }

      // STAGE: acquire exclusive time-bounded lease with zero side effects on live state
      if (req.mode === "stage") {
        const cntRow = this.sql.exec("SELECT COUNT(*) AS cnt FROM drippy_stages").toArray()[0] as { cnt: number };
        if (Number(cntRow?.cnt || 0) >= maxStages) {
          return {
            status: 503,
            budgetRemaining: budget.remaining,
            retryAfter: "5",
            body: JSON.stringify({ error: "Active stage lease capacity reached", code: "STAGE_CAPACITY_FULL" }),
          };
        }
        const conflictId = this.findConflictingStage(now, evalRes.lock_keys);
        if (conflictId) {
          return {
            status: 409,
            budgetRemaining: budget.remaining,
            body: JSON.stringify({
              error: `Resource is locked by active stage lease '${conflictId}'`,
              code: "STAGE_LEASE_CONFLICT",
              conflicting_stage_id: conflictId,
              lock_keys: evalRes.lock_keys,
            }),
          };
        }
        const stageId = req.stageId || req.intentId;
        const expiresAt = now + Math.round(stageTtlMs);
        this.sql.exec(
          `INSERT INTO drippy_stages (
            stage_id, principal, required_tier, route_id, diff_sha256,
            lock_keys_json, op_json, patch_json, undo_op_json, undo_patch_json,
            effects_json, expected_seq, created_at, expires_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          stageId,
          req.principal,
          reqTierCode,
          req.routeId,
          stageDiffDigest,
          JSON.stringify(evalRes.lock_keys),
          JSON.stringify(req.op),
          evalRes.patch_json,
          evalRes.undo_op ? JSON.stringify(evalRes.undo_op) : null,
          evalRes.undo_patch_json,
          JSON.stringify(evalRes.effects),
          curState.seq,
          now,
          expiresAt
        );
        this.writeBudgetSync(req.principal, nextRemaining, budget.resetAt, now);
        needAlarm = true;
        return {
          status: 202,
          budgetRemaining: nextRemaining,
          stageId,
          expiresAt,
          diffSha256: stageDiffDigest,
          body: JSON.stringify({
            mode: "stage",
            stage_id: stageId,
            shard_id: req.shardId,
            expires_at: expiresAt,
            diff_sha256: stageDiffDigest,
            lock_keys: evalRes.lock_keys,
            patch: JSON.parse(evalRes.patch_json),
            undo_patch: JSON.parse(evalRes.undo_patch_json),
            effects: evalRes.effects.map((e) => ({ effect_key: e.effect_key, kind: e.kind, topic: e.topic })),
            commit_url: `/_mutations/${stageId}/commit`,
            abort_url: `/_mutations/${stageId}/abort`,
          }),
        };
      }

      // COMMIT: fail closed on active conflicting stage lease, then apply state + log + outbox ATOMICALLY
      const conflictId = this.findConflictingStage(now, evalRes.lock_keys);
      if (conflictId) {
        return {
          status: 409,
          budgetRemaining: budget.remaining,
          body: JSON.stringify({
            error: `Resource is locked by active stage lease '${conflictId}'`,
            code: "STAGE_LEASE_CONFLICT",
            conflicting_stage_id: conflictId,
            lock_keys: evalRes.lock_keys,
          }),
        };
      }

      const mutationId = req.mutationId || req.intentId;
      this.persistStateSync(evalRes.next_state);
      this.sql.exec(
        `INSERT INTO drippy_mutation_log (
          mutation_id, seq, ts, principal, required_tier, route_id, intent_hash,
          patch_json, undo_op_json, undo_patch_json, undone_at, undo_expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        mutationId,
        evalRes.next_state.seq,
        now,
        req.principal,
        reqTierCode,
        req.routeId,
        req.canonicalRequestHash || "",
        evalRes.patch_json,
        evalRes.undo_op ? JSON.stringify(evalRes.undo_op) : null,
        evalRes.undo_patch_json,
        now + undoWindowMs
      );
      this.insertEffectsSync(mutationId, evalRes.next_state.seq, evalRes.effects, now);
      this.writeBudgetSync(req.principal, nextRemaining, budget.resetAt, now);
      needAlarm = true;

      const responseBody = JSON.stringify({
        mode: "commit",
        mutation_id: mutationId,
        shard_id: req.shardId,
        seq: evalRes.next_state.seq,
        version: evalRes.next_version,
        patch: JSON.parse(evalRes.patch_json),
        undo_patch: JSON.parse(evalRes.undo_patch_json),
        effects_queued: evalRes.effects.length,
        undo_url: `/_mutations/${mutationId}/undo`,
      });
      if (useIdemp) {
        this.sql.exec(
          "INSERT OR REPLACE INTO drippy_idempotency (scope_key, request_hash, required_tier, status, body, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
          scopeKey,
          req.canonicalRequestHash || "",
          reqTierCode,
          200,
          responseBody,
          now + idempTtlMs
        );
      }
      return {
        status: 200,
        budgetRemaining: nextRemaining,
        idempotencyStatus: useIdemp ? "stored" : "none",
        body: responseBody,
      };
      });
    } finally {
      releaseMutPreArm();
    }

    if (needAlarm) await this.scheduleNextAlarm();
    return reply;
  }

  async commitStage(req: ShardCommitStageReq): Promise<ShardRpcReply> {
    const now = Date.now();
    const windowMs = req.windowMs >= 50 ? req.windowMs : DEFAULT_BUDGET_WINDOW_MS;
    const undoWindowMs = req.undoWindowMs && req.undoWindowMs >= 1000 ? req.undoWindowMs : DEFAULT_UNDO_WINDOW_MS;
    const maxBudgetPrincipals = req.maxBudgetPrincipals && req.maxBudgetPrincipals >= 1 ? req.maxBudgetPrincipals : DEFAULT_MAX_BUDGET_PRINCIPALS;

    // Serialized Write-Ahead Alarm before committing outbox rows in transactionSync
    const releaseCommitPreArm = await this.acquirePreArm(now + 250);

    let needAlarm = false;
    let reply: ShardRpcReply;
    try {
      reply = this.ctx.storage.transactionSync((): ShardRpcReply => {
      const now = Date.now();
      const stage = this.sql
        .exec("SELECT * FROM drippy_stages WHERE stage_id = ?", req.stageId)
        .toArray()[0] as Record<string, unknown> | undefined;
      if (!stage) {
        const tombstone = this.sql
          .exec("SELECT stage_id FROM drippy_expired_stages WHERE stage_id = ?", req.stageId)
          .toArray()[0] as { stage_id: string } | undefined;
        if (tombstone) {
          return {
            status: 410,
            budgetRemaining: req.maxBudget,
            body: JSON.stringify({ error: `Stage lease '${req.stageId}' expired`, code: "STAGE_LEASE_EXPIRED" }),
          };
        }
        return {
          status: 404,
          budgetRemaining: req.maxBudget,
          body: JSON.stringify({ error: `Stage '${req.stageId}' not found`, code: "STAGE_NOT_FOUND" }),
        };
      }
      const expiresAt = Number(stage.expires_at);
      if (now >= expiresAt) {
        this.sql.exec("INSERT OR REPLACE INTO drippy_expired_stages (stage_id, expired_at) VALUES (?, ?)", req.stageId, now);
        this.sql.exec("DELETE FROM drippy_stages WHERE stage_id = ?", req.stageId);
        return {
          status: 410,
          budgetRemaining: req.maxBudget,
          body: JSON.stringify({ error: `Stage lease '${req.stageId}' expired`, code: "STAGE_LEASE_EXPIRED" }),
        };
      }
      if (String(stage.principal) !== req.principal) {
        return {
          status: 403,
          budgetRemaining: req.maxBudget,
          body: JSON.stringify({ error: "Stage commit principal mismatch", code: "STAGE_PRINCIPAL_MISMATCH" }),
        };
      }
      if (String(stage.diff_sha256) !== req.expectedDiffSha256) {
        return {
          status: 409,
          budgetRemaining: req.maxBudget,
          body: JSON.stringify({ error: "Stage diff digest mismatch", code: "STAGE_DIFF_MISMATCH" }),
        };
      }
      const requiredTier = Number(stage.required_tier);
      const denied = this.authorizeTier(requiredTier, req.scope, req.approvalVerified);
      if (denied) {
        return {
          status: denied.status,
          budgetRemaining: req.maxBudget,
          body: JSON.stringify({ error: denied.msg, code: denied.code }),
        };
      }

      const budget = this.readBudget(req.principal, req.maxBudget, windowMs, now);
      if (!budget.exists && !this.hasBudgetCapacity(now, maxBudgetPrincipals)) {
        return {
          status: 503,
          budgetRemaining: 0,
          retryAfter: "5",
          body: JSON.stringify({ error: "Budget store at capacity", code: "BUDGET_STORE_FULL" }),
        };
      }

      const curState = this.loadStateSync(req.shardId);
      const op = JSON.parse(String(stage.op_json)) as DeltaOp;
      const evalRes = getKernel().mutateEval({
        state: curState,
        mode: "commit",
        principal: req.principal,
        scope: req.scope,
        approval_verified: req.approvalVerified,
        route_tier: codeToTier(requiredTier),
        intent_id: req.stageId,
        op,
      });

      if (budget.remaining < evalRes.budget_cost) {
        return {
          status: 429,
          budgetRemaining: budget.remaining,
          retryAfter: String(Math.max(1, Math.ceil((budget.resetAt - now) / 1000))),
          body: JSON.stringify({ error: "Remaining call budget exhausted", code: "AGENT_BUDGET_EXHAUSTED" }),
        };
      }
      const nextRemaining = Math.max(0, budget.remaining - evalRes.budget_cost);
      if (!evalRes.ok) {
        this.writeBudgetSync(req.principal, nextRemaining, budget.resetAt, now);
        return {
          status: evalRes.status,
          budgetRemaining: nextRemaining,
          body: evalRes.error_body_json || JSON.stringify({ error: evalRes.code, code: evalRes.code }),
        };
      }

      const conflictId = this.findConflictingStage(now, evalRes.lock_keys, req.stageId);
      if (conflictId) {
        return {
          status: 409,
          budgetRemaining: budget.remaining,
          body: JSON.stringify({
            error: `Resource is locked by active stage lease '${conflictId}'`,
            code: "STAGE_LEASE_CONFLICT",
            conflicting_stage_id: conflictId,
            lock_keys: evalRes.lock_keys,
          }),
        };
      }

      this.persistStateSync(evalRes.next_state);
      this.sql.exec(
        `INSERT INTO drippy_mutation_log (
          mutation_id, seq, ts, principal, required_tier, route_id, intent_hash,
          patch_json, undo_op_json, undo_patch_json, undone_at, undo_expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        req.mutationId,
        evalRes.next_state.seq,
        now,
        req.principal,
        requiredTier,
        String(stage.route_id),
        String(stage.diff_sha256),
        evalRes.patch_json,
        evalRes.undo_op ? JSON.stringify(evalRes.undo_op) : null,
        evalRes.undo_patch_json,
        now + undoWindowMs
      );
      this.insertEffectsSync(req.mutationId, evalRes.next_state.seq, evalRes.effects, now);
      this.sql.exec("DELETE FROM drippy_stages WHERE stage_id = ?", req.stageId);
      this.writeBudgetSync(req.principal, nextRemaining, budget.resetAt, now);
      needAlarm = true;

      return {
        status: 200,
        budgetRemaining: nextRemaining,
        body: JSON.stringify({
          mode: "commit",
          stage_id: req.stageId,
          mutation_id: req.mutationId,
          shard_id: req.shardId,
          seq: evalRes.next_state.seq,
          version: evalRes.next_version,
          patch: JSON.parse(evalRes.patch_json),
          undo_patch: JSON.parse(evalRes.undo_patch_json),
          effects_queued: evalRes.effects.length,
          undo_url: `/_mutations/${req.mutationId}/undo`,
        }),
      };
      });
    } finally {
      releaseCommitPreArm();
    }

    if (needAlarm) await this.scheduleNextAlarm();
    return reply;
  }

  async abortStage(stageId: string, principal: string, scope: string, tokenOk: boolean): Promise<ShardRpcReply> {
    const now = Date.now();
    const reply = this.ctx.storage.transactionSync((): ShardRpcReply => {
      this.pruneExpiredStagesSync(now);
      const stage = this.sql
        .exec("SELECT principal FROM drippy_stages WHERE stage_id = ?", stageId)
        .toArray()[0] as { principal: string } | undefined;
      if (!stage) {
        const tombstone = this.sql
          .exec("SELECT stage_id FROM drippy_expired_stages WHERE stage_id = ?", stageId)
          .toArray()[0] as { stage_id: string } | undefined;
        if (tombstone) {
          return {
            status: 410,
            budgetRemaining: 0,
            body: JSON.stringify({ error: `Stage lease '${stageId}' expired`, code: "STAGE_LEASE_EXPIRED" }),
          };
        }
        return {
          status: 404,
          budgetRemaining: 0,
          body: JSON.stringify({ error: `Stage '${stageId}' not found`, code: "STAGE_NOT_FOUND" }),
        };
      }
      if (scope !== "admin" && !(stage.principal === principal && tokenOk)) {
        return {
          status: 403,
          budgetRemaining: 0,
          body: JSON.stringify({ error: "Not authorized to abort this stage lease", code: "STAGE_ABORT_FORBIDDEN" }),
        };
      }
      this.sql.exec("DELETE FROM drippy_stages WHERE stage_id = ?", stageId);
      return {
        status: 200,
        budgetRemaining: 0,
        body: JSON.stringify({ stage_id: stageId, aborted: true }),
      };
    });
    await this.scheduleNextAlarm();
    return reply;
  }

  async undoMutation(req: ShardUndoReq): Promise<ShardRpcReply> {
    const now = Date.now();
    const windowMs = req.windowMs >= 50 ? req.windowMs : DEFAULT_BUDGET_WINDOW_MS;
    const maxBudgetPrincipals = req.maxBudgetPrincipals && req.maxBudgetPrincipals >= 1 ? req.maxBudgetPrincipals : DEFAULT_MAX_BUDGET_PRINCIPALS;

    // Serialized Write-Ahead Alarm before committing undo outbox rows in transactionSync
    const releaseUndoPreArm = await this.acquirePreArm(now + 250);

    let needAlarm = false;
    let reply: ShardRpcReply;
    try {
      reply = this.ctx.storage.transactionSync((): ShardRpcReply => {
      const now = Date.now();
      const row = this.sql
        .exec("SELECT * FROM drippy_mutation_log WHERE mutation_id = ?", req.mutationId)
        .toArray()[0] as Record<string, unknown> | undefined;
      if (!row) {
        return {
          status: 404,
          budgetRemaining: req.maxBudget,
          body: JSON.stringify({ error: `Mutation '${req.mutationId}' not found`, code: "MUTATION_NOT_FOUND" }),
        };
      }
      if (row.undone_at !== null) {
        return {
          status: 409,
          budgetRemaining: req.maxBudget,
          body: JSON.stringify({ error: `Mutation '${req.mutationId}' was already undone`, code: "ALREADY_UNDONE" }),
        };
      }
      if (now >= Number(row.undo_expires_at)) {
        return {
          status: 410,
          budgetRemaining: req.maxBudget,
          body: JSON.stringify({ error: `Undo window expired for '${req.mutationId}'`, code: "UNDO_WINDOW_EXPIRED" }),
        };
      }
      const requiredTier = Number(row.required_tier);
      if (req.scope !== "admin" && String(row.principal) !== req.principal) {
        return {
          status: 403,
          budgetRemaining: req.maxBudget,
          body: JSON.stringify({ error: "Not authorized to undo another principal's mutation", code: "UNDO_FORBIDDEN" }),
        };
      }
      const denied = this.authorizeTier(requiredTier, req.scope, req.approvalVerified);
      if (denied) {
        return {
          status: denied.status,
          budgetRemaining: req.maxBudget,
          body: JSON.stringify({ error: denied.msg, code: denied.code }),
        };
      }
      if (!row.undo_op_json) {
        return {
          status: 409,
          budgetRemaining: req.maxBudget,
          body: JSON.stringify({ error: "Mutation has no compensating undo operation", code: "NON_REVERSIBLE" }),
        };
      }

      const budget = this.readBudget(req.principal, req.maxBudget, windowMs, now);
      if (!budget.exists && !this.hasBudgetCapacity(now, maxBudgetPrincipals)) {
        return {
          status: 503,
          budgetRemaining: 0,
          retryAfter: "5",
          body: JSON.stringify({ error: "Budget store at capacity", code: "BUDGET_STORE_FULL" }),
        };
      }

      const undoOp = JSON.parse(String(row.undo_op_json)) as DeltaOp;
      const curState = this.loadStateSync(req.shardId);
      const evalRes = getKernel().mutateUndo({
        state: curState,
        principal: req.principal,
        scope: req.scope,
        approval_verified: req.approvalVerified,
        route_tier: codeToTier(requiredTier),
        orig_mutation_id: req.mutationId,
        undo_op: undoOp,
      });

      if (budget.remaining < evalRes.budget_cost) {
        return {
          status: 429,
          budgetRemaining: budget.remaining,
          retryAfter: String(Math.max(1, Math.ceil((budget.resetAt - now) / 1000))),
          body: JSON.stringify({ error: "Remaining call budget exhausted", code: "AGENT_BUDGET_EXHAUSTED" }),
        };
      }
      const nextRemaining = Math.max(0, budget.remaining - evalRes.budget_cost);
      if (!evalRes.ok) {
        this.writeBudgetSync(req.principal, nextRemaining, budget.resetAt, now);
        return {
          status: evalRes.status,
          budgetRemaining: nextRemaining,
          body: evalRes.error_body_json || JSON.stringify({ error: evalRes.code, code: evalRes.code }),
        };
      }

      // Prevent undo colliding with active staged lease on same lock keys
      const conflictId = this.findConflictingStage(now, evalRes.lock_keys);
      if (conflictId) {
        return {
          status: 409,
          budgetRemaining: budget.remaining,
          body: JSON.stringify({
            error: `Cannot undo while active stage lease '${conflictId}' holds resource lock`,
            code: "STAGE_LEASE_CONFLICT",
            conflicting_stage_id: conflictId,
          }),
        };
      }

      this.persistStateSync(evalRes.next_state);
      this.sql.exec("UPDATE drippy_mutation_log SET undone_at = ? WHERE mutation_id = ?", now, req.mutationId);
      this.sql.exec(
        `INSERT INTO drippy_mutation_log (
          mutation_id, seq, ts, principal, required_tier, route_id, intent_hash,
          patch_json, undo_op_json, undo_patch_json, undone_at, undo_expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '{}', ?, ?)`,
        req.undoMutationId,
        evalRes.next_state.seq,
        now,
        req.principal,
        requiredTier,
        `undo:${String(row.route_id)}`,
        `undo:${req.mutationId}`,
        evalRes.patch_json,
        now,
        now
      );
      this.insertEffectsSync(req.undoMutationId, evalRes.next_state.seq, evalRes.effects, now);
      this.writeBudgetSync(req.principal, nextRemaining, budget.resetAt, now);
      needAlarm = true;

      return {
        status: 200,
        budgetRemaining: nextRemaining,
        body: JSON.stringify({
          mode: "undo",
          undone_mutation_id: req.mutationId,
          undo_mutation_id: req.undoMutationId,
          shard_id: req.shardId,
          seq: evalRes.next_state.seq,
          patch: JSON.parse(evalRes.patch_json),
          effects_queued: evalRes.effects.length,
        }),
      };
      });
    } finally {
      releaseUndoPreArm();
    }

    if (needAlarm) await this.scheduleNextAlarm();
    return reply;
  }

  getMutationLog(afterSeq = 0, limit = 100) {
    const safeLimit = Math.min(500, Math.max(1, limit));
    const rows = this.sql
      .exec(
        "SELECT mutation_id, seq, ts, principal, required_tier, route_id, patch_json, undo_patch_json, undone_at, undo_expires_at FROM drippy_mutation_log WHERE seq > ? ORDER BY seq ASC LIMIT ?",
        afterSeq,
        safeLimit
      )
      .toArray() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      mutation_id: r.mutation_id,
      seq: Number(r.seq),
      ts: Number(r.ts),
      principal: r.principal,
      required_tier: codeToTier(Number(r.required_tier)),
      route_id: r.route_id,
      patch: JSON.parse(String(r.patch_json)),
      undo_patch: JSON.parse(String(r.undo_patch_json)),
      undone_at: r.undone_at === null ? null : Number(r.undone_at),
      undo_expires_at: Number(r.undo_expires_at),
    }));
  }

  getOutbox() {
    this.reclaimExpiredInFlightSync(Date.now());
    const deliveryMode = this.env?.DRIPPY_OUTBOX_WEBHOOK_URL?.trim() ? "webhook" : "local_sink_stub";
    const rows = this.sql
      .exec("SELECT effect_id, mutation_id, seq, kind, topic, payload_json, status, attempts, delivered_at, last_error FROM drippy_outbox ORDER BY seq ASC LIMIT 200")
      .toArray() as Array<Record<string, unknown>>;
    const deliveries = this.sql
      .exec("SELECT effect_id, delivered_at, topic, payload_json FROM drippy_outbox_deliveries ORDER BY delivered_at ASC LIMIT 200")
      .toArray() as Array<Record<string, unknown>>;
    return {
      delivery_mode: deliveryMode,
      outbox: rows.map((r) => ({
        effect_id: r.effect_id,
        mutation_id: r.mutation_id,
        seq: Number(r.seq),
        kind: r.kind,
        topic: r.topic,
        payload: JSON.parse(String(r.payload_json)),
        status: r.status,
        attempts: Number(r.attempts),
        delivered_at: r.delivered_at === null ? null : Number(r.delivered_at),
        last_error: r.last_error === null ? null : String(r.last_error),
      })),
      deliveries: deliveries.map((d) => ({
        effect_id: d.effect_id,
        delivered_at: Number(d.delivered_at),
        topic: d.topic,
        payload: JSON.parse(String(d.payload_json)),
      })),
    };
  }

  async drainOutbox() {
    const res = await this.drainOutboxWithMode();
    await this.scheduleNextAlarm();
    return res;
  }
}
