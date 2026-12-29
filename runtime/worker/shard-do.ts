import { DurableObject } from "cloudflare:workers";
import { PROTOCOL, assertExhaustive, type ShardPlanDecision } from "./blood-abi.generated";
import {
  createShardKernel,
  type DeltaOp,
  type MutationEffect,
  type ShardAccount,
  type ShardEntity,
  type ShardKernelHost,
  type ShardState,
} from "./wasm-bridge-core";

export interface ShardEnv {
  DRIPPY_OUTBOX_WEBHOOK_URL?: string | undefined;
  DRIPPY_OUTBOX_WEBHOOK_SECRET?: string | undefined;
  DRIPPY_OUTBOX_CLAIM_TIMEOUT_MS?: string | undefined;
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

let registeredShardWasm: WebAssembly.Module | null = null;
let sharedShardKernel: ShardKernelHost | null = null;

/**
 * Registers the compiled Blood WASM module for `DrippyShardDO`.
 * Called synchronously at top level by both `worker/src/index.ts` and printed `.drippy/<svc>/worker.ts`.
 */
export function registerShardWasm(mod: WebAssembly.Module): void {
  registeredShardWasm = mod;
  sharedShardKernel = null;
}

export function getRegisteredShardKernel(): ShardKernelHost | null {
  if (!registeredShardWasm) return null;
  if (!sharedShardKernel || sharedShardKernel.isPoisoned) {
    sharedShardKernel = createShardKernel(registeredShardWasm);
  }
  return sharedShardKernel;
}

function getKernel(): ShardKernelHost {
  const k = getRegisteredShardKernel();
  if (!k) {
    throw new Error("Shard WASM module not registered: call registerShardWasm(drippyWasm) at module top level");
  }
  return k;
}

export interface ShardMutateRpcReq {
  shardId: string;
  mode: "simulate" | "stage" | "commit";
  principal: string;
  scope: string;
  approvalVerified: boolean;
  approvalNonce?: string | undefined;
  approvalExpMs?: number | undefined;
  routeTier: "read_only" | "mutating" | "requires_approval";
  routeId: string;
  op: DeltaOp;
  intentId: string;
  stageId?: string | undefined;
  mutationId?: string | undefined;
  stageTtlMs?: number | undefined;
  undoWindowMs?: number | undefined;
  reversible?: boolean | undefined;
  maxBudget: number;
  windowMs: number;
  idempTtlMs: number;
  idempotencyKey?: string | undefined;
  canonicalRequestHash?: string | undefined;
  maxStages?: number | undefined;
  maxBudgetPrincipals?: number | undefined;
  maxIdempRows?: number | undefined;
}

export interface ShardStageLookupReply {
  found: boolean;
  expired: boolean;
  stage_id?: string | undefined;
  principal?: string | undefined;
  required_tier?: number | undefined;
  route_id?: string | undefined;
  diff_sha256?: string | undefined;
  expires_at?: number | undefined;
}

export interface ShardCommitStageReq {
  shardId: string;
  stageId: string;
  mutationId: string;
  principal: string;
  scope: string;
  approvalVerified: boolean;
  approvalNonce?: string | undefined;
  approvalExpMs?: number | undefined;
  expectedDiffSha256: string;
  undoWindowMs?: number | undefined;
  maxBudget: number;
  windowMs: number;
  maxBudgetPrincipals?: number | undefined;
}

export interface ShardUndoLookupReply {
  found: boolean;
  already_undone: boolean;
  expired: boolean;
  mutation_id?: string | undefined;
  principal?: string | undefined;
  required_tier?: number | undefined;
  route_id?: string | undefined;
}

export interface ShardUndoReq {
  shardId: string;
  mutationId: string;
  undoMutationId: string;
  principal: string;
  scope: string;
  approvalVerified: boolean;
  approvalNonce?: string | undefined;
  approvalExpMs?: number | undefined;
  maxBudget: number;
  windowMs: number;
  maxBudgetPrincipals?: number | undefined;
}

export interface ShardRpcReply {
  status: number;
  body: string;
  budgetRemaining: number;
  idempotencyStatus?: "none" | "stored" | "replayed" | "conflict" | undefined;
  retryAfter?: string | undefined;
  diffSha256?: string | undefined;
  stageId?: string | undefined;
  expiresAt?: number | undefined;
}

export type ShardJsonObject = Record<string, string | number | boolean | null | object>;

export interface ShardMutationLogEntry {
  mutation_id: string;
  seq: number;
  ts: number;
  principal: string;
  required_tier: "read_only" | "mutating" | "requires_approval";
  route_id: string;
  patch: ShardJsonObject;
  undo_patch: ShardJsonObject;
  undone_at: number | null;
  undo_expires_at: number;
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
      CREATE INDEX IF NOT EXISTS idx_drippy_outbox_delivered ON drippy_outbox(delivered_at);
      CREATE INDEX IF NOT EXISTS idx_drippy_expired_stages_at ON drippy_expired_stages(expired_at);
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
      CREATE INDEX IF NOT EXISTS idx_drippy_budgets_reset ON drippy_budgets(reset_at);
      CREATE TABLE IF NOT EXISTS drippy_idempotency (
        scope_key TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        required_tier INTEGER NOT NULL,
        status INTEGER NOT NULL,
        body TEXT NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_drippy_idemp_exp ON drippy_idempotency(expires_at);
      CREATE TABLE IF NOT EXISTS drippy_shard_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        mutation_id TEXT NOT NULL,
        op_kind TEXT NOT NULL,
        patch_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS drippy_used_nonces (
        nonce TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_shard_nonces_exp ON drippy_used_nonces(expires_at);
    `);
    const cols = this.sql.exec("PRAGMA table_info(shard_entities)").toArray() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "deleted")) {
      this.sql.exec("ALTER TABLE shard_entities ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0");
    }
    if (!cols.some((c) => c.name === "schema_version")) {
      this.sql.exec("ALTER TABLE shard_entities ADD COLUMN schema_version INTEGER NOT NULL DEFAULT 1");
    }
    // Durable startup recovery: prune expired stages, reclaim expired in_flight claims, and re-arm any pending alarm
    this.ctx.blockConcurrencyWhile(async () => {
      const now = this.nowMs();
      this.pruneExpiredStagesSync(now);
      this.reclaimExpiredInFlightSync(now);
      await this.scheduleNextAlarm();
    });
  }

  private clockOffsetMs = 0;
  private testPreArmDelayMs = 0;
  private alarmQueue: Promise<void> = Promise.resolve();
  private readonly activePreArms = new Map<number, number>();

  private nowMs(): number {
    return Date.now() + this.clockOffsetMs;
  }

  async _testSetClockOffset(offsetMs: number): Promise<{ clockOffsetMs: number; nowMs: number }> {
    this.clockOffsetMs = Math.floor(offsetMs);
    return { clockOffsetMs: this.clockOffsetMs, nowMs: this.nowMs() };
  }

  async _testSetPreArmDelayMs(delayMs: number): Promise<{ delayMs: number }> {
    this.testPreArmDelayMs = Math.max(0, Math.min(2000, Math.floor(delayMs)));
    return { delayMs: this.testPreArmDelayMs };
  }

  async _testGetAlarmStatus(): Promise<{ alarmMs: number | null; activePreArmCount: number; nowMs: number }> {
    const alarmMs = await this.ctx.storage.getAlarm();
    return { alarmMs, activePreArmCount: this.activePreArms.size, nowMs: this.nowMs() };
  }

  async _testRunAlarm(): Promise<{ ok: boolean }> {
    await this.alarm();
    return { ok: true };
  }

  async _testSeedLegacyV1Entity(shardId: string, entityId: string, title: string): Promise<{ ok: boolean }> {
    this.ctx.storage.transactionSync(() => {
      this.ensureMeta(shardId);
      this.sql.exec(
        "INSERT OR REPLACE INTO shard_entities (id, title, status, count, tags_json, version, deleted, schema_version) VALUES (?, ?, '', 1, '[]', 1, 0, 1)",
        entityId,
        title
      );
    });
    return { ok: true };
  }

  private appendShardEventAndBroadcastSync(shardId: string, mutationId: string, opKind: string, patchJson: string, now: number): void {
    this.sql.exec(
      "INSERT INTO drippy_shard_events (mutation_id, op_kind, patch_json, created_at_ms) VALUES (?, ?, ?, ?)",
      mutationId,
      opKind,
      patchJson,
      now
    );
    const ev = this.sql
      .exec("SELECT seq, mutation_id, op_kind, patch_json, created_at_ms FROM drippy_shard_events ORDER BY seq DESC LIMIT 1")
      .toArray()[0] as { seq: number; mutation_id: string; op_kind: string; patch_json: string; created_at_ms: number } | undefined;
    if (!ev) return;
    const cntRow = this.sql.exec("SELECT COUNT(*) AS c FROM drippy_shard_events").toArray()[0] as { c: number };
    if (Number(cntRow?.c || 0) > 2000) {
      this.sql.exec(
        "DELETE FROM drippy_shard_events WHERE seq IN (SELECT seq FROM drippy_shard_events ORDER BY seq ASC LIMIT ?)",
        Number(cntRow.c) - 2000
      );
    }
    const sockets = this.ctx.getWebSockets();
    if (sockets.length === 0) return;
    let parsedPatch: unknown = ev.patch_json;
    try {
      parsedPatch = JSON.parse(ev.patch_json);
    } catch {
      parsedPatch = ev.patch_json;
    }
    const frame = JSON.stringify({
      type: "patch",
      shard_id: shardId,
      seq: Number(ev.seq),
      mutation_id: ev.mutation_id,
      op_kind: ev.op_kind,
      patch: parsedPatch,
      created_at_ms: Number(ev.created_at_ms),
    });
    for (const ws of sockets) {
      try {
        ws.send(frame);
      } catch {
        try {
          ws.close(1011, "Shard broadcast failed");
        } catch {
          // ignore
        }
      }
    }
  }

  private upcastLegacyEntitiesSync(limit = 50): number {
    const legacy = this.sql
      .exec("SELECT id, title, status, count, tags_json, version, deleted, schema_version FROM shard_entities WHERE schema_version < 2 LIMIT ?", limit)
      .toArray() as Array<{
      id: string;
      title: string;
      status: string;
      count: number;
      tags_json: string;
      version: number;
      deleted: number;
      schema_version: number;
    }>;
    let count = 0;
    for (const r of legacy) {
      const up = getKernel().upcastEntity({
        entity: {
          id: r.id,
          title: r.title,
          status: r.status,
          count: Number(r.count),
          tags: JSON.parse(r.tags_json || "[]"),
          version: Number(r.version),
          deleted: Number(r.deleted) !== 0,
        },
        from_version: Number(r.schema_version),
        to_version: 2,
        status_default: "open",
        add_tag: "upcast_v2",
      });
      if (up.upcasted) {
        const e = up.entity as { status: string; tags: string[] };
        this.sql.exec(
          "UPDATE shard_entities SET status = ?, tags_json = ?, schema_version = ? WHERE id = ?",
          e.status,
          JSON.stringify(e.tags),
          up.schema_version,
          r.id
        );
        count++;
      }
    }
    return count;
  }

  async readStreamSse(afterSeq: number): Promise<string> {
    const rows = this.sql
      .exec(
        "SELECT seq, mutation_id, op_kind, patch_json, created_at_ms FROM drippy_shard_events WHERE seq > ? ORDER BY seq ASC LIMIT 200",
        afterSeq
      )
      .toArray() as Array<{ seq: number; mutation_id: string; op_kind: string; patch_json: string; created_at_ms: number }>;
    const chunks: string[] = [];
    for (const r of rows) {
      let patch: unknown = r.patch_json;
      try {
        patch = JSON.parse(r.patch_json);
      } catch {
        patch = r.patch_json;
      }
      chunks.push(
        `id: ${Number(r.seq)}\nevent: patch\ndata: ${JSON.stringify({
          seq: Number(r.seq),
          mutation_id: r.mutation_id,
          op_kind: r.op_kind,
          patch,
          created_at_ms: Number(r.created_at_ms),
        })}\n\n`
      );
    }
    if (chunks.length === 0) {
      return `id: ${afterSeq}\nevent: synced\ndata: ${JSON.stringify({ last_seq: afterSeq, patches: 0 })}\n\n`;
    }
    return chunks.join("");
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ error: "Expected Upgrade: websocket", code: "UPGRADE_REQUIRED" }, { status: 426 });
    }
    const url = new URL(request.url);
    const shardId = url.searchParams.get("shard_id") || "default";
    const lastRaw = url.searchParams.get("last_event_id") || request.headers.get("Last-Event-ID") || "0";
    const afterSeq = Math.max(0, Number.parseInt(lastRaw, 10) || 0);

    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.ctx.acceptWebSocket(server, [`shard:${shardId}`]);
    server.serializeAttachment({ shardId, connectedAt: this.nowMs() });

    const missed = this.sql
      .exec(
        "SELECT seq, mutation_id, op_kind, patch_json, created_at_ms FROM drippy_shard_events WHERE seq > ? ORDER BY seq ASC LIMIT 200",
        afterSeq
      )
      .toArray() as Array<{ seq: number; mutation_id: string; op_kind: string; patch_json: string; created_at_ms: number }>;
    server.send(
      JSON.stringify({
        type: "welcome",
        shard_id: shardId,
        resumed_from: afterSeq,
        replay_count: missed.length,
        hibernation: true,
      })
    );
    for (const r of missed) {
      let patch: unknown = r.patch_json;
      try {
        patch = JSON.parse(r.patch_json);
      } catch {
        patch = r.patch_json;
      }
      server.send(
        JSON.stringify({
          type: "patch",
          shard_id: shardId,
          seq: Number(r.seq),
          mutation_id: r.mutation_id,
          op_kind: r.op_kind,
          patch,
          created_at_ms: Number(r.created_at_ms),
        })
      );
    }
    let negotiatedProto: string | null = null;
    const rawProto = request.headers.get("Sec-WebSocket-Protocol");
    if (rawProto) {
      for (const p of rawProto.split(",")) {
        if (p.trim() === "drippy-realtime") {
          negotiatedProto = "drippy-realtime";
          break;
        }
      }
    }
    return new Response(null, {
      status: 101,
      webSocket: client,
      ...(negotiatedProto ? { headers: { "Sec-WebSocket-Protocol": negotiatedProto } } : {}),
    });
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "Shard WebSocket error");
    } catch {
      // ignore
    }
  }

  private runAlarmSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.alarmQueue.then(fn, fn);
    this.alarmQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  /**
   * Serialized Write-Ahead Alarm helper: computes targetMs inside runAlarmSerialized,
   * supports deterministic delayed pre-arm testing (Codex Pass 9 Note #2), and rolls back
   * activePreArms if storage fails so expired alarms never spin forever.
   */
  private async acquirePreArm(targetMsOrDelay: number, isRelativeDelay = false): Promise<() => void> {
    let recordedTarget = targetMsOrDelay;
    if (this.testPreArmDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.testPreArmDelayMs));
    }
    await this.runAlarmSerialized(async () => {
      const targetMs = isRelativeDelay ? this.nowMs() + targetMsOrDelay : targetMsOrDelay;
      recordedTarget = targetMs;
      const prevCnt = this.activePreArms.get(targetMs) ?? 0;
      this.activePreArms.set(targetMs, prevCnt + 1);
      try {
        const cur = await this.ctx.storage.getAlarm();
        if (cur === null || cur > targetMs) {
          await this.ctx.storage.setAlarm(targetMs);
        }
      } catch (err) {
        if (prevCnt <= 0) this.activePreArms.delete(targetMs);
        else this.activePreArms.set(targetMs, prevCnt);
        throw err;
      }
    });
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const cnt = this.activePreArms.get(recordedTarget) ?? 0;
      if (cnt <= 1) this.activePreArms.delete(recordedTarget);
      else this.activePreArms.set(recordedTarget, cnt - 1);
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
      accounts: accRows.map((r): ShardAccount => ({
        id: r.id,
        balance_cents: Number(r.balance_cents),
        version: Number(r.version),
      })),
      entities: entRows.map((r): ShardEntity => ({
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
    this.upcastLegacyEntitiesSync(50);
    return this.loadStateReadOnlySync(shardId);
  }

  private isNonceUnusedSync(nonce: string | undefined, now: number): boolean {
    if (!nonce) return true;
    this.sql.exec("DELETE FROM drippy_used_nonces WHERE expires_at <= ?", now);
    const existing = this.sql.exec("SELECT nonce FROM drippy_used_nonces WHERE nonce = ?", nonce).toArray();
    return existing.length === 0;
  }

  private recordNonceSync(nonce: string | undefined, expMs: number | undefined): void {
    if (!nonce || !expMs) return;
    this.sql.exec("INSERT OR IGNORE INTO drippy_used_nonces (nonce, expires_at) VALUES (?, ?)", nonce, expMs);
  }

  private persistStateSync(next: ShardState): void {
    this.sql.exec("INSERT OR REPLACE INTO shard_meta (id, shard_id, seq) VALUES (1, ?, ?)", next.shard_id, next.seq);
    const keepAccounts = new Set<string>();
    for (const a of next.accounts) {
      keepAccounts.add(a.id);
      this.sql.exec(
        "INSERT INTO shard_accounts (id, balance_cents, version) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET balance_cents = excluded.balance_cents, version = excluded.version",
        a.id,
        a.balance_cents,
        a.version
      );
    }
    const existingAcctRows = this.sql
      .exec("SELECT id FROM shard_accounts")
      .toArray() as Array<{ id: string }>;
    for (const row of existingAcctRows) {
      if (!keepAccounts.has(row.id)) {
        this.sql.exec("DELETE FROM shard_accounts WHERE id = ?", row.id);
      }
    }

    const keepEntities = new Set<string>();
    for (const e of next.entities) {
      keepEntities.add(e.id);
      this.sql.exec(
        "INSERT INTO shard_entities (id, title, status, count, tags_json, version, deleted, schema_version) VALUES (?, ?, ?, ?, ?, ?, ?, 2) ON CONFLICT(id) DO UPDATE SET title = excluded.title, status = excluded.status, count = excluded.count, tags_json = excluded.tags_json, version = excluded.version, deleted = excluded.deleted",
        e.id,
        e.title,
        e.status,
        e.count,
        JSON.stringify(e.tags),
        e.version,
        e.deleted ? 1 : 0
      );
    }
    const existingEntRows = this.sql
      .exec("SELECT id FROM shard_entities")
      .toArray() as Array<{ id: string }>;
    for (const row of existingEntRows) {
      if (!keepEntities.has(row.id)) {
        this.sql.exec("DELETE FROM shard_entities WHERE id = ?", row.id);
      }
    }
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
    // Cap tombstone table to prevent unbounded SQLite growth
    const tCnt = this.sql.exec("SELECT COUNT(*) AS c FROM drippy_expired_stages").toArray()[0] as { c: number };
    if (Number(tCnt?.c || 0) > 2048) {
      this.sql.exec(
        "DELETE FROM drippy_expired_stages WHERE stage_id IN (SELECT stage_id FROM drippy_expired_stages ORDER BY expired_at ASC LIMIT ?)",
        Number(tCnt.c) - 2048
      );
    }
    // Prune delivered outbox rows older than 24h
    this.sql.exec(
      "DELETE FROM drippy_outbox WHERE status IN ('delivered', 'local_stub') AND delivered_at IS NOT NULL AND delivered_at <= ?",
      now - 86_400_000
    );
    this.sql.exec("DELETE FROM drippy_outbox_deliveries WHERE delivered_at <= ?", now - 86_400_000);
    // Globally prune expired budgets, idempotency entries, and single-use approval nonces (EO-03)
    this.sql.exec("DELETE FROM drippy_budgets WHERE reset_at <= ?", now);
    this.sql.exec("DELETE FROM drippy_idempotency WHERE expires_at <= ?", now);
    this.sql.exec("DELETE FROM drippy_used_nonces WHERE expires_at <= ?", now);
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
    this.reclaimExpiredInFlightSync(now);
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
    note?: string | undefined;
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
      const releaseClaimAlarm = await this.acquirePreArm(claimTimeoutMs + 50, true);

      let leaseDeadline = 0;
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
        row = this.ctx.storage.transactionSync(() => {
          // Recompute leaseDeadline AFTER await acquirePreArm so lease never starts stale
          const claimAt = this.nowMs();
          leaseDeadline = claimAt + claimTimeoutMs;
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
      const claimedRow = row;

      const attempt = Number(claimedRow.attempts) + 1;
      const bodyStr = JSON.stringify({
        effect_id: claimedRow.effect_id,
        mutation_id: claimedRow.mutation_id,
        seq: Number(claimedRow.seq),
        kind: claimedRow.kind,
        topic: claimedRow.topic,
        payload: JSON.parse(claimedRow.payload_json),
      });
      let ok = false;
      let errMsg = "";
      try {
        const headers: Record<string, string> = {
          "Content-Type": "application/json",
          "Idempotency-Key": claimedRow.effect_id,
        };
        if (secret) {
          headers["X-Drippy-Outbox-Signature"] = await signOutboxPayload(secret, claimedRow.effect_id, bodyStr);
        }
        const timeoutMs = Math.max(1000, claimTimeoutMs - 100);
        const parsedHookUrl = new URL(webhookUrl);
        const isLoopback =
          parsedHookUrl.hostname === "127.0.0.1" ||
          parsedHookUrl.hostname === "localhost" ||
          parsedHookUrl.hostname === "[::1]";
        if (parsedHookUrl.protocol !== "https:" && !(parsedHookUrl.protocol === "http:" && isLoopback)) {
          throw new Error("DRIPPY_OUTBOX_WEBHOOK_URL must use https:// outside loopback dev");
        }
        const resp = await fetch(webhookUrl, {
          method: "POST",
          headers,
          body: bodyStr,
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (resp.status >= 300 && resp.status < 400) {
          ok = false;
          errMsg = `HTTP redirect ${resp.status} rejected`;
        } else {
          ok = resp.ok;
          if (!ok) errMsg = `HTTP ${resp.status}`;
        }
        await resp.body?.cancel();
      } catch (err) {
        errMsg = err instanceof Error ? err.message : String(err);
      }

      const doneAt = this.nowMs();
      // Delegate retry/backoff/fencing decision to pure Blood WASM outboxPolicy!
      const prePolicy = getKernel().outboxPolicy({
        now_ms: doneAt,
        row: {
          seq: Number(claimedRow.seq),
          status: "in_flight",
          attempts: attempt,
          max_attempts: MAX_OUTBOX_ATTEMPTS,
          lease_expires_at: leaseDeadline,
          next_attempt_at: leaseDeadline,
        },
        expected_attempt: attempt,
        delivery_ok: ok,
        base_backoff_ms: 1000,
        max_backoff_ms: 60_000,
      });

      // Write-Ahead Alarm before recording retry status
      const releaseRetryPreArm =
        !ok && prePolicy.apply && prePolicy.next_status === "pending"
          ? await this.acquirePreArm(Math.max(this.nowMs() + 250, prePolicy.next_attempt_at))
          : () => {};

      try {
        this.ctx.storage.transactionSync(() => {
          const cur = this.sql
            .exec("SELECT status, attempts FROM drippy_outbox WHERE effect_id = ?", claimedRow.effect_id)
            .toArray()[0] as { status: string; attempts: number } | undefined;
          if (!cur) return;
          if (ok) {
            this.sql.exec(
              "INSERT OR IGNORE INTO drippy_outbox_deliveries (effect_id, delivered_at, topic, payload_json) VALUES (?, ?, ?, ?)",
              claimedRow.effect_id,
              doneAt,
              claimedRow.topic,
              claimedRow.payload_json
            );
            if (String(cur.status) !== "delivered") {
              this.sql.exec(
                "UPDATE drippy_outbox SET status = 'delivered', delivered_at = ?, last_error = NULL WHERE effect_id = ? AND status != 'delivered'",
                doneAt,
                claimedRow.effect_id
              );
              drained++;
            }
          } else {
            const pol = getKernel().outboxPolicy({
              now_ms: doneAt,
              row: {
                seq: Number(claimedRow.seq),
                status: String(cur.status),
                attempts: Number(cur.attempts),
                max_attempts: MAX_OUTBOX_ATTEMPTS,
                lease_expires_at: leaseDeadline,
                next_attempt_at: leaseDeadline,
              },
              expected_attempt: attempt,
              delivery_ok: false,
              base_backoff_ms: 1000,
              max_backoff_ms: 60_000,
            });
            if (pol.apply) {
              this.sql.exec(
                "UPDATE drippy_outbox SET status = ?, next_attempt_at = ?, last_error = ? WHERE effect_id = ? AND status = 'in_flight' AND attempts = ?",
                pol.next_status,
                pol.next_attempt_at,
                errMsg.slice(0, 256),
                claimedRow.effect_id,
                attempt
              );
              failed++;
            }
          }
        });
      } finally {
        releaseRetryPreArm();
      }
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
      const now = this.nowMs();
      this.pruneExpiredStagesSync(now);
      const expRow = this.sql
        .exec("SELECT MIN(expires_at) AS next_exp FROM drippy_stages")
        .toArray()[0] as { next_exp: number | null } | undefined;
      const outRow = this.sql
        .exec("SELECT MIN(next_attempt_at) AS next_out FROM drippy_outbox WHERE status IN ('pending', 'in_flight')")
        .toArray()[0] as { next_out: number | null } | undefined;
      const candidates: number[] = [];
      if (expRow?.next_exp !== null && expRow?.next_exp !== undefined) candidates.push(Math.max(Date.now() + 50, Number(expRow.next_exp) - this.clockOffsetMs));
      if (outRow?.next_out !== null && outRow?.next_out !== undefined) candidates.push(Math.max(Date.now() + 250, Number(outRow.next_out) - this.clockOffsetMs));
      for (const preMs of this.activePreArms.keys()) {
        candidates.push(Math.max(Date.now() + 50, preMs - this.clockOffsetMs));
      }
      if (candidates.length > 0) {
        await this.ctx.storage.setAlarm(Math.min(...candidates));
      } else {
        await this.ctx.storage.deleteAlarm();
      }
    });
  }

  async alarm(): Promise<void> {
    this.ctx.storage.transactionSync(() => {
      this.pruneExpiredStagesSync(this.nowMs());
      this.upcastLegacyEntitiesSync(50);
    });
    await this.drainOutboxWithMode();
    await this.scheduleNextAlarm();
  }

  getState(shardId: string) {
    const now = this.nowMs();
    // Lazy per-shard upcasting on read (v1 -> v2)
    this.ctx.storage.transactionSync(() => {
      this.upcastLegacyEntitiesSync(50);
    });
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
    const schemaVerRows = this.sql
      .exec("SELECT id, schema_version FROM shard_entities WHERE deleted = 0")
      .toArray() as Array<{ id: string; schema_version: number }>;
    const schemaVerMap = new Map(schemaVerRows.map((r) => [r.id, Number(r.schema_version)]));
    return {
      ...state,
      entities: state.entities
        .filter((e) => !e.deleted)
        .map((e) => ({ ...e, schema_version: schemaVerMap.get(e.id) ?? 1 })),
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
    const now = this.nowMs();
    return this.ctx.storage.transactionSync((): ShardStageLookupReply => {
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
    });
  }

  lookupMutationForUndo(mutationId: string): ShardUndoLookupReply {
    const now = this.nowMs();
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
    const windowMs = req.windowMs >= 50 ? req.windowMs : DEFAULT_BUDGET_WINDOW_MS;
    const idempTtlMs = req.idempTtlMs >= 50 ? req.idempTtlMs : DEFAULT_IDEMPOTENCY_TTL_MS;
    const undoWindowMs = req.undoWindowMs && req.undoWindowMs >= 1000 ? req.undoWindowMs : DEFAULT_UNDO_WINDOW_MS;
    const maxStages = req.maxStages && req.maxStages >= 1 ? req.maxStages : DEFAULT_MAX_STAGES;
    const maxBudgetPrincipals = req.maxBudgetPrincipals && req.maxBudgetPrincipals >= 1 ? req.maxBudgetPrincipals : DEFAULT_MAX_BUDGET_PRINCIPALS;
    const maxIdempRows = req.maxIdempRows && req.maxIdempRows >= 1 ? req.maxIdempRows : DEFAULT_MAX_IDEMPOTENCY_ROWS;
    const reqTierCode = tierToCode(req.routeTier);
    const stageTtlMs = req.stageTtlMs ?? 60_000;
    const idempEndpoint = req.routeId === "shard_transfer" ? "/transfers" : "/mutate";

    // TRUE READ-ONLY SIMULATE: zero SQLite writes; policy + eval run inside Blood WASM
    if (req.mode === "simulate") {
      const now = this.nowMs();
      const budgetRow = this.sql
        .exec("SELECT remaining, reset_at FROM drippy_budgets WHERE principal = ?", req.principal)
        .toArray()[0] as { remaining: number; reset_at: number } | undefined;
      const curState = this.loadStateReadOnlySync(req.shardId);
      const plan = getKernel().shardMutatePlan({
        now_ms: now,
        window_ms: windowMs,
        max_budget: req.maxBudget,
        budget_row: budgetRow
          ? { principal: req.principal, window_start: budgetRow.reset_at - windowMs, reset_at: Number(budgetRow.reset_at), remaining: Number(budgetRow.remaining) }
          : null,
        budget_count: 0,
        max_budgets: maxBudgetPrincipals,
        idemp_row: null,
        idemp_count: 0,
        max_idemp: maxIdempRows,
        idemp_ttl_ms: idempTtlMs,
        idemp_key: "",
        idemp_scope_key: idempEndpoint,
        payload_hash: "",
        active_stages: [],
        max_stages: maxStages,
        state: curState,
        mode: "simulate",
        stage_ttl_ms: stageTtlMs,
        principal: req.principal,
        scope: req.scope,
        approval_verified: req.approvalVerified,
        route_tier: req.routeTier,
        intent_id: req.intentId,
        op: req.op,
      }) as Record<string, unknown>;
      if (!plan.ok) {
        return {
          status: Number(plan.status),
          budgetRemaining: Number(plan.budget_remaining),
          retryAfter: Number(plan.retry_after_sec) > 0 ? String(plan.retry_after_sec) : undefined,
          body: String(plan.error_body_json || JSON.stringify({ error: plan.code, code: plan.code })),
        };
      }
      const ev = plan.eval as {
        next_version: number;
        budget_cost: number;
        patch_json: string;
        undo_patch_json: string;
        effects: MutationEffect[];
        lock_keys: string[];
      };
      return {
        status: 200,
        budgetRemaining: Number(plan.budget_remaining),
        body: JSON.stringify({
          mode: "simulate",
          shard_id: req.shardId,
          version: ev.next_version,
          estimated_cost: ev.budget_cost,
          patch: JSON.parse(ev.patch_json),
          undo_patch: JSON.parse(ev.undo_patch_json),
          effects: ev.effects.map((e) => ({
            effect_key: e.effect_key,
            kind: e.kind,
            topic: e.topic,
            payload: JSON.parse(e.payload_json),
          })),
          lock_keys: ev.lock_keys,
        }),
      };
    }

    // Compute canonical diff hash deterministically for stage mode (zero awaits inside transactionSync)
    let stageDiffDigest = "";
    if (req.mode === "stage") {
      const preBuf = new TextEncoder().encode(JSON.stringify({ shard: req.shardId, route: req.routeId, op: req.op }));
      const digestBuf = await crypto.subtle.digest("SHA-256", preBuf);
      stageDiffDigest = Array.from(new Uint8Array(digestBuf))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }

    // Serialized Write-Ahead Alarm (relative delay computed inside runAlarmSerialized!)
    const releaseMutPreArm =
      req.mode === "commit"
        ? await this.acquirePreArm(250, true)
        : req.mode === "stage" && Number.isFinite(stageTtlMs) && stageTtlMs >= MIN_STAGE_TTL_MS && stageTtlMs <= MAX_STAGE_TTL_MS
          ? await this.acquirePreArm(Math.round(stageTtlMs), true)
          : () => {};

    let needAlarm = false;
    let reply: ShardRpcReply;
    try {
      reply = this.ctx.storage.transactionSync((): ShardRpcReply => {
        const now = this.nowMs();
        const budgetRow = this.sql
          .exec("SELECT remaining, reset_at FROM drippy_budgets WHERE principal = ?", req.principal)
          .toArray()[0] as { remaining: number; reset_at: number } | undefined;
        const budgetCnt = Number(
          (this.sql.exec("SELECT COUNT(*) AS c FROM drippy_budgets WHERE reset_at > ?", now).toArray()[0] as { c: number })?.c || 0
        );

        // Cross-endpoint idempotency lookup (same principal + shard + key across /mutate & /transfers -> 409 conflict!)
        const useIdemp = Boolean(req.idempotencyKey);
        const scopeKey = useIdemp ? `${req.principal}\n${req.shardId}\n${req.idempotencyKey}` : "";
        const iRow = useIdemp
          ? (this.sql
              .exec(
                "SELECT request_hash, required_tier, status, body, expires_at FROM drippy_idempotency WHERE scope_key = ?",
                scopeKey
              )
              .toArray()[0] as
              | { request_hash: string; required_tier: number; status: number; body: string; expires_at: number }
              | undefined)
          : undefined;
        const idempCnt = useIdemp
          ? Number(
              (this.sql.exec("SELECT COUNT(*) AS c FROM drippy_idempotency WHERE expires_at > ?", now).toArray()[0] as { c: number })?.c || 0
            )
          : 0;

        const stageRows = this.sql
          .exec("SELECT stage_id, principal, required_tier, op_json, patch_json, diff_sha256, lock_keys_json, created_at, expires_at FROM drippy_stages")
          .toArray() as Array<Record<string, unknown>>;
        const activeStages = stageRows.map((s) => ({
          stage_id: String(s.stage_id),
          principal: String(s.principal),
          route_tier: codeToTier(Number(s.required_tier)),
          op_json: String(s.op_json),
          patch_json: String(s.patch_json),
          diff_hash: String(s.diff_sha256),
          lock_keys: JSON.parse(String(s.lock_keys_json)) as string[],
          created_at: Number(s.created_at),
          expires_at: Number(s.expires_at),
        }));

        const curState = this.loadStateSync(req.shardId);
        // Enforce single-use v2 approval nonce ONLY on live commit (never on simulate, stage, or replay)
        let effApproval = req.approvalVerified;
        const isReplayHit = Boolean(
          iRow &&
            Number(iRow.expires_at) > now &&
            iRow.request_hash === (req.canonicalRequestHash || "")
        );
        if (req.mode === "commit" && !isReplayHit && effApproval && req.approvalNonce) {
          if (!this.isNonceUnusedSync(req.approvalNonce, now)) {
            effApproval = false;
          }
        }
        const plan = getKernel().shardMutatePlan({
          now_ms: now,
          window_ms: windowMs,
          max_budget: req.maxBudget,
          budget_row: budgetRow
            ? { principal: req.principal, window_start: Number(budgetRow.reset_at) - windowMs, reset_at: Number(budgetRow.reset_at), remaining: Number(budgetRow.remaining) }
            : null,
          budget_count: budgetCnt,
          max_budgets: maxBudgetPrincipals,
          idemp_row: iRow
            ? {
                principal: req.principal,
                idemp_key: req.idempotencyKey || "",
                scope_key: idempEndpoint,
                payload_hash: iRow.request_hash,
                status: Number(iRow.status),
                body: iRow.body,
                expires_at: Number(iRow.expires_at),
              }
            : null,
          idemp_count: idempCnt,
          max_idemp: maxIdempRows,
          idemp_ttl_ms: idempTtlMs,
          idemp_key: req.idempotencyKey || "",
          idemp_scope_key: idempEndpoint,
          payload_hash: req.canonicalRequestHash || "",
          active_stages: activeStages,
          max_stages: maxStages,
          state: curState,
          mode: req.mode,
          stage_ttl_ms: stageTtlMs,
          principal: req.principal,
          scope: req.scope,
          approval_verified: effApproval,
          route_tier: req.routeTier,
          intent_id: req.intentId,
          op: req.op,
        }) as Record<string, unknown>;

        // Execute Blood-prescribed persistence commands blindly inside transactionSync
        for (const expId of (plan.expire_stage_ids as string[]) || []) {
          this.sql.exec("INSERT OR REPLACE INTO drippy_expired_stages (stage_id, expired_at) VALUES (?, ?)", expId, now);
          this.sql.exec("DELETE FROM drippy_stages WHERE stage_id = ?", expId);
        }
        if (plan.delete_expired_idemp && useIdemp) {
          this.sql.exec("DELETE FROM drippy_idempotency WHERE scope_key = ?", scopeKey);
        }
        if (plan.write_budget) {
          this.writeBudgetSync(req.principal, Number(plan.budget_remaining), Number(plan.budget_reset_ms), now);
        }

        const decision: ShardPlanDecision = (() => {
          if (plan.idempotency_status === "replayed") {
            return {
              kind: "replay",
              status: Number(plan.status),
              budgetRemaining: Number(plan.budget_remaining),
              body: String(plan.error_body_json),
            };
          }
          if (!plan.ok) {
            const retrySec = Number(plan.retry_after_sec);
            return {
              kind: "deny",
              status: Number(plan.status),
              budgetRemaining: Number(plan.budget_remaining),
              idempotencyStatus: plan.idempotency_status === "conflict" ? "conflict" : "none",
              ...(retrySec > 0 ? { retryAfter: String(retrySec) } : {}),
              body: String(plan.error_body_json || JSON.stringify({ error: plan.code, code: plan.code })),
            };
          }
          if (plan.insert_stage) {
            return {
              kind: "stage",
              budgetRemaining: Number(plan.budget_remaining),
              expiresAt: Number(plan.stage_expires_at),
            };
          }
          return { kind: "commit", budgetRemaining: Number(plan.budget_remaining) };
        })();

        switch (decision.kind) {
          case "replay":
            return {
              status: decision.status,
              budgetRemaining: decision.budgetRemaining,
              idempotencyStatus: "replayed",
              body: decision.body,
            };
          case "deny":
            return {
              status: decision.status,
              budgetRemaining: decision.budgetRemaining,
              idempotencyStatus: decision.idempotencyStatus,
              retryAfter: decision.retryAfter,
              body: decision.body,
            };
          case "stage": {
            const evalRes = plan.eval as {
              patch_json: string;
              undo_op: DeltaOp | null;
              undo_patch_json: string;
              effects: MutationEffect[];
              lock_keys: string[];
            };
            const stageId = req.stageId || req.intentId;
            const expiresAt = decision.expiresAt;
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
              req.reversible === false ? null : (evalRes.undo_op ? JSON.stringify(evalRes.undo_op) : null),
              req.reversible === false ? "{}" : evalRes.undo_patch_json,
              JSON.stringify(evalRes.effects),
              curState.seq,
              now,
              expiresAt
            );
            if (plan.need_alarm) needAlarm = true;
            const stageBody = JSON.stringify({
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
            });
            if (plan.write_idemp && useIdemp) {
              this.sql.exec(
                "INSERT OR REPLACE INTO drippy_idempotency (scope_key, request_hash, required_tier, status, body, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
                scopeKey,
                req.canonicalRequestHash || "",
                reqTierCode,
                PROTOCOL.ACCEPTED,
                stageBody,
                Number(plan.idemp_expires_at)
              );
            }
            return {
              status: PROTOCOL.ACCEPTED,
              budgetRemaining: decision.budgetRemaining,
              idempotencyStatus: plan.write_idemp ? "stored" : "none",
              stageId,
              expiresAt,
              diffSha256: stageDiffDigest,
              body: stageBody,
            };
          }
          case "commit": {
            if (req.mode === "commit" && !isReplayHit && effApproval && req.approvalNonce) {
              this.recordNonceSync(req.approvalNonce, req.approvalExpMs);
            }
            const evalRes = plan.eval as {
              next_state: ShardState;
              patch_json: string;
              undo_op: DeltaOp | null;
              undo_patch_json: string;
              effects: MutationEffect[];
              lock_keys: string[];
              next_version: number;
              budget_cost: number;
            };
            const mutationId = req.mutationId || req.intentId;
            if (plan.write_state) {
              this.persistStateSync(evalRes.next_state);
            }
            if (plan.insert_log) {
              const isRev = req.reversible !== false && Boolean(evalRes.undo_op);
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
                isRev ? JSON.stringify(evalRes.undo_op) : null,
                isRev ? evalRes.undo_patch_json : "{}",
                now + undoWindowMs
              );
            }
            if (plan.insert_effects) {
              this.insertEffectsSync(mutationId, evalRes.next_state.seq, evalRes.effects, now);
            }
            if (plan.write_state) {
              this.appendShardEventAndBroadcastSync(req.shardId, mutationId, req.op.kind, evalRes.patch_json, now);
            }
            if (plan.need_alarm) needAlarm = true;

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
            if (plan.write_idemp && useIdemp) {
              this.sql.exec(
                "INSERT OR REPLACE INTO drippy_idempotency (scope_key, request_hash, required_tier, status, body, expires_at) VALUES (?, ?, ?, ?, ?, ?)",
                scopeKey,
                req.canonicalRequestHash || "",
                reqTierCode,
                PROTOCOL.OK,
                responseBody,
                Number(plan.idemp_expires_at)
              );
            }
            return {
              status: PROTOCOL.OK,
              budgetRemaining: decision.budgetRemaining,
              idempotencyStatus: plan.write_idemp ? "stored" : "none",
              body: responseBody,
            };
          }
          default:
            return assertExhaustive(decision, "ShardPlanDecision");
        }
      });
    } finally {
      releaseMutPreArm();
    }

    if (needAlarm) await this.scheduleNextAlarm();
    return reply;
  }

  async commitStage(req: ShardCommitStageReq): Promise<ShardRpcReply> {
    const windowMs = req.windowMs >= 50 ? req.windowMs : DEFAULT_BUDGET_WINDOW_MS;
    const undoWindowMs = req.undoWindowMs && req.undoWindowMs >= 1000 ? req.undoWindowMs : DEFAULT_UNDO_WINDOW_MS;
    const maxBudgetPrincipals = req.maxBudgetPrincipals && req.maxBudgetPrincipals >= 1 ? req.maxBudgetPrincipals : DEFAULT_MAX_BUDGET_PRINCIPALS;

    const releaseCommitPreArm = await this.acquirePreArm(250, true);

    let needAlarm = false;
    let reply: ShardRpcReply;
    try {
      reply = this.ctx.storage.transactionSync((): ShardRpcReply => {
        const now = this.nowMs();
        const stage = this.sql
          .exec("SELECT * FROM drippy_stages WHERE stage_id = ?", req.stageId)
          .toArray()[0] as Record<string, unknown> | undefined;
        const tombstone = !stage
          ? this.sql.exec("SELECT stage_id FROM drippy_expired_stages WHERE stage_id = ?", req.stageId).toArray().length > 0
          : false;
        const budgetRow = this.sql
          .exec("SELECT remaining, reset_at FROM drippy_budgets WHERE principal = ?", req.principal)
          .toArray()[0] as { remaining: number; reset_at: number } | undefined;
        const budgetCnt = Number(
          (this.sql.exec("SELECT COUNT(*) AS c FROM drippy_budgets WHERE reset_at > ?", now).toArray()[0] as { c: number })?.c || 0
        );
        const curState = this.loadStateSync(req.shardId);
        const op: DeltaOp = stage
          ? (JSON.parse(String(stage.op_json)) as DeltaOp)
          : {
              kind: "noop", account_id: "", from_account: "", to_account: "", entity_id: "",
              delta: 0, min_value: 0, member: "", title: "", status: "", memo: "",
              expected_version: null, prev_title: "", prev_status: "", prev_count: 0, prev_tags: [], existed: false,
            };

        const tokenOk = stage ? String(stage.diff_sha256) === req.expectedDiffSha256 : false;
        let effCommitApproval = req.approvalVerified;
        if (stage && tokenOk && effCommitApproval && req.approvalNonce) {
          if (!this.isNonceUnusedSync(req.approvalNonce, now)) {
            effCommitApproval = false;
          }
        }
        const plan = getKernel().shardCommitPlan({
          now_ms: now,
          stage: stage
            ? {
                stage_id: String(stage.stage_id),
                principal: String(stage.principal),
                route_tier: codeToTier(Number(stage.required_tier)),
                op_json: String(stage.op_json),
                patch_json: String(stage.patch_json),
                diff_hash: String(stage.diff_sha256),
                lock_keys: JSON.parse(String(stage.lock_keys_json)) as string[],
                created_at: Number(stage.created_at),
                expires_at: Number(stage.expires_at),
              }
            : null,
          was_expired_tombstone: tombstone,
          principal: req.principal,
          scope: req.scope,
          token_ok: tokenOk,
          approval_verified: effCommitApproval,
          window_ms: windowMs,
          max_budget: req.maxBudget,
          budget_row: budgetRow
            ? { principal: req.principal, window_start: Number(budgetRow.reset_at) - windowMs, reset_at: Number(budgetRow.reset_at), remaining: Number(budgetRow.remaining) }
            : null,
          budget_count: budgetCnt,
          max_budgets: maxBudgetPrincipals,
          state: curState,
          mutation_id: req.mutationId,
          op,
        }) as Record<string, unknown>;

        if (plan.write_tombstone) {
          this.sql.exec("INSERT OR REPLACE INTO drippy_expired_stages (stage_id, expired_at) VALUES (?, ?)", req.stageId, now);
        }
        if (plan.delete_stage) {
          this.sql.exec("DELETE FROM drippy_stages WHERE stage_id = ?", req.stageId);
        }
        if (plan.write_budget) {
          this.writeBudgetSync(req.principal, Number(plan.budget_remaining), Number(plan.budget_reset_ms), now);
        }
        if (!plan.ok) {
          return {
            status: Number(plan.status),
            budgetRemaining: Number(plan.budget_remaining),
            retryAfter: Number(plan.retry_after_sec) > 0 ? String(plan.retry_after_sec) : undefined,
            body: String(plan.error_body_json || JSON.stringify({ error: plan.code, code: plan.code })),
          };
        }
        if (effCommitApproval && req.approvalNonce) {
          this.recordNonceSync(req.approvalNonce, req.approvalExpMs);
        }

        const evalRes = plan.eval as {
          next_state: ShardState;
          patch_json: string;
          undo_op: DeltaOp | null;
          undo_patch_json: string;
          effects: MutationEffect[];
          next_version: number;
        };
        if (plan.write_state) {
          this.persistStateSync(evalRes.next_state);
        }
        if (plan.insert_log && stage) {
          const stageReversible = stage.undo_op_json !== null && stage.undo_op_json !== undefined;
          this.sql.exec(
            `INSERT INTO drippy_mutation_log (
              mutation_id, seq, ts, principal, required_tier, route_id, intent_hash,
              patch_json, undo_op_json, undo_patch_json, undone_at, undo_expires_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
            req.mutationId,
            evalRes.next_state.seq,
            now,
            req.principal,
            Number(stage.required_tier),
            String(stage.route_id),
            String(stage.diff_sha256),
            evalRes.patch_json,
            stageReversible && evalRes.undo_op ? JSON.stringify(evalRes.undo_op) : null,
            stageReversible ? evalRes.undo_patch_json : "{}",
            now + undoWindowMs
          );
        }
        if (plan.insert_effects) {
          this.insertEffectsSync(req.mutationId, evalRes.next_state.seq, evalRes.effects, now);
        }
        if (plan.write_state && stage) {
          this.appendShardEventAndBroadcastSync(req.shardId, req.mutationId, String(stage.route_id), evalRes.patch_json, now);
        }
        needAlarm = true;

        return {
          status: 200,
          budgetRemaining: Number(plan.budget_remaining),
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
    const reply = this.ctx.storage.transactionSync((): ShardRpcReply => {
      const now = this.nowMs();
      this.pruneExpiredStagesSync(now);
      const stage = this.sql
        .exec("SELECT stage_id, principal, required_tier, op_json, patch_json, diff_sha256, lock_keys_json, created_at, expires_at FROM drippy_stages WHERE stage_id = ?", stageId)
        .toArray()[0] as Record<string, unknown> | undefined;
      const tombstone = !stage
        ? this.sql.exec("SELECT stage_id FROM drippy_expired_stages WHERE stage_id = ?", stageId).toArray().length > 0
        : false;
      // Non-admin callers must also present a valid commit token to abort
      const effectivePrincipal = scope === "admin" || tokenOk ? principal : "__unauthorized_token__";
      const plan = getKernel().shardAbortPlan({
        now_ms: now,
        stage: stage
          ? {
              stage_id: String(stage.stage_id),
              principal: String(stage.principal),
              route_tier: codeToTier(Number(stage.required_tier)),
              op_json: String(stage.op_json),
              patch_json: String(stage.patch_json),
              diff_hash: String(stage.diff_sha256),
              lock_keys: JSON.parse(String(stage.lock_keys_json)) as string[],
              created_at: Number(stage.created_at),
              expires_at: Number(stage.expires_at),
            }
          : null,
        was_expired_tombstone: tombstone,
        principal: effectivePrincipal,
        scope,
      }) as Record<string, unknown>;
      if (plan.write_tombstone) {
        this.sql.exec("INSERT OR REPLACE INTO drippy_expired_stages (stage_id, expired_at) VALUES (?, ?)", stageId, now);
      }
      if (plan.delete_stage) {
        this.sql.exec("DELETE FROM drippy_stages WHERE stage_id = ?", stageId);
      }
      if (!plan.ok) {
        return {
          status: Number(plan.status),
          budgetRemaining: 0,
          body: String(plan.error_body_json || JSON.stringify({ error: plan.code, code: plan.code })),
        };
      }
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
    const windowMs = req.windowMs >= 50 ? req.windowMs : DEFAULT_BUDGET_WINDOW_MS;
    const maxBudgetPrincipals = req.maxBudgetPrincipals && req.maxBudgetPrincipals >= 1 ? req.maxBudgetPrincipals : DEFAULT_MAX_BUDGET_PRINCIPALS;

    const releaseUndoPreArm = await this.acquirePreArm(250, true);

    let needAlarm = false;
    let reply: ShardRpcReply;
    try {
      reply = this.ctx.storage.transactionSync((): ShardRpcReply => {
        const now = this.nowMs();
        const row = this.sql
          .exec("SELECT * FROM drippy_mutation_log WHERE mutation_id = ?", req.mutationId)
          .toArray()[0] as Record<string, unknown> | undefined;
        const budgetRow = this.sql
          .exec("SELECT remaining, reset_at FROM drippy_budgets WHERE principal = ?", req.principal)
          .toArray()[0] as { remaining: number; reset_at: number } | undefined;
        const budgetCnt = Number(
          (this.sql.exec("SELECT COUNT(*) AS c FROM drippy_budgets WHERE reset_at > ?", now).toArray()[0] as { c: number })?.c || 0
        );
        const curState = this.loadStateSync(req.shardId);
        const undoWindowMs = row ? Math.max(1000, Number(row.undo_expires_at) - Number(row.ts)) : DEFAULT_UNDO_WINDOW_MS;

        let effUndoApproval = req.approvalVerified;
        if (row && row.undone_at === null && effUndoApproval && req.approvalNonce) {
          if (!this.isNonceUnusedSync(req.approvalNonce, now)) {
            effUndoApproval = false;
          }
        }
        const plan = getKernel().shardUndoPlan({
          now_ms: now,
          undo_window_ms: undoWindowMs,
          log_entry: row
            ? {
                mutation_id: String(row.mutation_id),
                seq: Number(row.seq),
                principal: String(row.principal),
                route_tier: codeToTier(Number(row.required_tier)),
                op_kind: String(row.route_id),
                reversible: Boolean(row.undo_op_json),
                undone: row.undone_at !== null,
                undo_op_json: row.undo_op_json ? String(row.undo_op_json) : "",
                created_at: Number(row.ts),
              }
            : null,
          principal: req.principal,
          scope: req.scope,
          approval_verified: effUndoApproval,
          window_ms: windowMs,
          max_budget: req.maxBudget,
          budget_row: budgetRow
            ? { principal: req.principal, window_start: Number(budgetRow.reset_at) - windowMs, reset_at: Number(budgetRow.reset_at), remaining: Number(budgetRow.remaining) }
            : null,
          budget_count: budgetCnt,
          max_budgets: maxBudgetPrincipals,
          state: curState,
          undo_op: row && row.undo_op_json ? (JSON.parse(String(row.undo_op_json)) as DeltaOp) : null,
        }) as Record<string, unknown>;

        if (!plan.ok) {
          if (plan.write_budget) {
            this.writeBudgetSync(req.principal, Number(plan.budget_remaining), Number(plan.budget_reset_ms), now);
          }
          return {
            status: Number(plan.status),
            budgetRemaining: Number(plan.budget_remaining),
            retryAfter: Number(plan.retry_after_sec) > 0 ? String(plan.retry_after_sec) : undefined,
            body: String(plan.error_body_json || JSON.stringify({ error: plan.code, code: plan.code })),
          };
        }

        const evalRes = plan.eval as {
          next_state: ShardState;
          patch_json: string;
          effects: MutationEffect[];
          lock_keys: string[];
        };
        const conflictId = this.findConflictingStage(now, evalRes.lock_keys);
        if (conflictId) {
          const currentRem = budgetRow && Number(budgetRow.reset_at) > now ? Number(budgetRow.remaining) : req.maxBudget;
          return {
            status: 409,
            budgetRemaining: currentRem,
            body: JSON.stringify({
              error: `Cannot undo while active stage lease '${conflictId}' holds resource lock`,
              code: "STAGE_LEASE_CONFLICT",
              conflicting_stage_id: conflictId,
            }),
          };
        }
        if (plan.write_budget) {
          this.writeBudgetSync(req.principal, Number(plan.budget_remaining), Number(plan.budget_reset_ms), now);
        }
        if (effUndoApproval && req.approvalNonce) {
          this.recordNonceSync(req.approvalNonce, req.approvalExpMs);
        }

        if (plan.write_state) {
          this.persistStateSync(evalRes.next_state);
        }
        if (plan.mark_undone) {
          this.sql.exec("UPDATE drippy_mutation_log SET undone_at = ? WHERE mutation_id = ?", now, req.mutationId);
        }
        if (plan.insert_log && row) {
          this.sql.exec(
            `INSERT INTO drippy_mutation_log (
              mutation_id, seq, ts, principal, required_tier, route_id, intent_hash,
              patch_json, undo_op_json, undo_patch_json, undone_at, undo_expires_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, '{}', ?, ?)`,
            req.undoMutationId,
            evalRes.next_state.seq,
            now,
            req.principal,
            Number(row.required_tier),
            `undo:${String(row.route_id)}`,
            `undo:${req.mutationId}`,
            evalRes.patch_json,
            now,
            now
          );
        }
        if (plan.insert_effects) {
          this.insertEffectsSync(req.undoMutationId, evalRes.next_state.seq, evalRes.effects, now);
        }
        if (plan.write_state && row) {
          this.appendShardEventAndBroadcastSync(req.shardId, req.undoMutationId, `undo:${String(row.route_id)}`, evalRes.patch_json, now);
        }
        needAlarm = true;

        return {
          status: 200,
          budgetRemaining: Number(plan.budget_remaining),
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

  getMutationLog(afterSeq = 0, limit = 100): ShardMutationLogEntry[] {
    const safeLimit = Math.min(500, Math.max(1, limit));
    const rows = this.sql
      .exec(
        "SELECT mutation_id, seq, ts, principal, required_tier, route_id, patch_json, undo_patch_json, undone_at, undo_expires_at FROM drippy_mutation_log WHERE seq > ? ORDER BY seq ASC LIMIT ?",
        afterSeq,
        safeLimit
      )
      .toArray() as Array<Record<string, SqlStorageValue>>;
    return rows.map((r) => ({
      mutation_id: String(r.mutation_id ?? ""),
      seq: Number(r.seq),
      ts: Number(r.ts),
      principal: String(r.principal ?? ""),
      required_tier: codeToTier(Number(r.required_tier)),
      route_id: String(r.route_id ?? ""),
      patch: JSON.parse(String(r.patch_json)) as ShardJsonObject,
      undo_patch: JSON.parse(String(r.undo_patch_json)) as ShardJsonObject,
      undone_at: r.undone_at === null ? null : Number(r.undone_at),
      undo_expires_at: Number(r.undo_expires_at),
    }));
  }

  getOutbox(afterSeq = 0, limit = 200) {
    const safeLimit = Math.min(500, Math.max(1, limit));
    const deliveryMode = this.env?.DRIPPY_OUTBOX_WEBHOOK_URL?.trim() ? ("webhook" as const) : ("local_sink_stub" as const);
    const rows = this.sql
      .exec(
        "SELECT effect_id, mutation_id, seq, kind, topic, payload_json, status, attempts, delivered_at, last_error FROM drippy_outbox WHERE seq > ? ORDER BY seq ASC LIMIT ?",
        afterSeq,
        safeLimit
      )
      .toArray() as Array<Record<string, SqlStorageValue>>;
    const deliveries = this.sql
      .exec("SELECT effect_id, delivered_at, topic, payload_json FROM drippy_outbox_deliveries ORDER BY delivered_at ASC LIMIT ?", safeLimit)
      .toArray() as Array<Record<string, SqlStorageValue>>;
    return {
      delivery_mode: deliveryMode,
      outbox: rows.map((r) => ({
        effect_id: String(r.effect_id ?? ""),
        mutation_id: String(r.mutation_id ?? ""),
        seq: Number(r.seq),
        kind: String(r.kind ?? ""),
        topic: String(r.topic ?? ""),
        payload: JSON.parse(String(r.payload_json)) as ShardJsonObject,
        status: String(r.status ?? ""),
        attempts: Number(r.attempts),
        delivered_at: r.delivered_at === null ? null : Number(r.delivered_at),
        last_error: r.last_error === null ? null : String(r.last_error),
      })),
      deliveries: deliveries.map((d) => ({
        effect_id: String(d.effect_id ?? ""),
        delivered_at: Number(d.delivered_at),
        topic: String(d.topic ?? ""),
        payload: JSON.parse(String(d.payload_json)) as ShardJsonObject,
      })),
    };
  }

  async drainOutbox() {
    const res = await this.drainOutboxWithMode();
    await this.scheduleNextAlarm();
    return res;
  }

  getAccount(shardId: string, accountId: string) {
    const row = this.sql
      .exec("SELECT id, balance_cents, version FROM shard_accounts WHERE id = ?", accountId)
      .toArray()[0] as { id: string; balance_cents: number; version: number } | undefined;
    return {
      shard: shardId,
      account_id: accountId,
      balance_cents: row ? Number(row.balance_cents) : 0,
      version: row ? Number(row.version) : 0,
      currency: "USD",
    };
  }

  creditAccount(shardId: string, accountId: string, amountCents: number) {
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
      return { ok: false, status: 422, error: "Positive safe integer amount_cents required", code: "VALIDATION_ERROR" };
    }
    const now = this.nowMs();
    return this.ctx.storage.transactionSync(() => {
      const conflictId = this.findConflictingStage(now, [`acct:${accountId}`]);
      if (conflictId) {
        return {
          ok: false,
          status: 409,
          error: `Cannot credit account '${accountId}' while active stage lease '${conflictId}' holds lock`,
          code: "STAGE_LEASE_CONFLICT",
        };
      }
      const prevSeq = this.ensureMeta(shardId);
      const row = this.sql
        .exec("SELECT balance_cents, version FROM shard_accounts WHERE id = ?", accountId)
        .toArray()[0] as { balance_cents: number; version: number } | undefined;
      const curBal = row ? Number(row.balance_cents) : 0;
      const nextBal = curBal + amountCents;
      if (!Number.isSafeInteger(nextBal)) {
        return { ok: false, status: 422, error: "Account balance overflow", code: "INTEGER_OVERFLOW" };
      }
      const nextVer = (row ? Number(row.version) : 0) + 1;
      const nextSeq = prevSeq + 1;
      this.sql.exec("INSERT OR REPLACE INTO shard_meta (id, shard_id, seq) VALUES (1, ?, ?)", shardId, nextSeq);
      this.sql.exec(
        "INSERT OR REPLACE INTO shard_accounts (id, balance_cents, version) VALUES (?, ?, ?)",
        accountId,
        nextBal,
        nextVer
      );
      this.appendShardEventAndBroadcastSync(
        shardId,
        `credit_${nextSeq}`,
        "credit",
        JSON.stringify({ account_id: accountId, amount_cents: amountCents, balance_cents: nextBal }),
        now
      );
      return { ok: true, status: 200, shard: shardId, account_id: accountId, balance_cents: nextBal, version: nextVer, seq: nextSeq };
    });
  }

  /**
   * Dev-only chaos hook: induces a WebAssembly.RuntimeError mid-transactionSync,
   * poisons the cached WASM kernel, verifies SQLite rollback, and proves the next
   * getKernel() call recovers with a fresh non-poisoned WASM instance.
   */
  _testInduceWasmPoison(shardId: string) {
    let caughtTrap = false;
    const prevKernel = getKernel();
    try {
      this.ctx.storage.transactionSync(() => {
        this.ensureMeta(shardId);
        this.sql.exec(
          "INSERT OR REPLACE INTO shard_accounts (id, balance_cents, version) VALUES (?, ?, ?)",
          "__poison_canary__",
          999999,
          1
        );
        prevKernel._testMarkPoisoned();
        throw new WebAssembly.RuntimeError("induced wasm trap inside transactionSync");
      });
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        caughtTrap = true;
      } else {
        throw err;
      }
    }
    const canaryRows = this.sql
      .exec("SELECT id FROM shard_accounts WHERE id = '__poison_canary__'")
      .toArray();
    const freshKernel = getKernel();
    return {
      caught_trap: caughtTrap,
      prev_poisoned: prevKernel.isPoisoned,
      recovered_fresh_kernel: freshKernel !== prevKernel && !freshKernel.isPoisoned,
      partial_commit_rows: canaryRows.length,
    };
  }
}
