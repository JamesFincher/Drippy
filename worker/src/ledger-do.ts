import { DurableObject } from "cloudflare:workers";
import bwWasm from "../dist/bloodworker.wasm";
import {
  BwWasmKernel,
  encodeTasksBinary,
  formatToCode,
  methodToCode,
  scopeToCode,
  type HttpRequestEnvelope,
  type IdempotencyRecord,
  type TaskItem,
} from "../../runtime/worker/wasm-bridge-core";

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BUDGET_WINDOW_MS = 60_000;
const MAX_ANON_BUDGET_BUCKETS = 1024;
const MAX_INVALID_ANON_BUCKETS = 512;
const MAX_BUDGET_PRINCIPALS = 4096;
const MAX_IDEMP_ROWS = 4096;

interface BudgetBucket {
  remaining: number;
  reset_at: number;
}

interface CoreState {
  tasks: TaskItem[];
  nextId: number;
}

interface LegacyLedgerV1 {
  tasks?: TaskItem[];
  idempotency?: Array<IdempotencyRecord & { expires_at: number }>;
  nextId?: number;
  budgets?: Record<string, number | BudgetBucket>;
}

export interface DoDispatchRequest {
  method: string;
  path: string;
  query: string;
  bodyBytes: Uint8Array;
  principal: string;
  agent_scope: string;
  idempotency_key: string;
  payload_hash: string;
  token_budget: number;
  format: string;
  dry_run: boolean;
  approval_verified: boolean;
  fields: string;
  maxBudget: number;
  windowMs: number;
  idempTtlMs: number;
  approvalNonce?: string | undefined;
  approvalExpMs?: number | undefined;
}

export interface DoDispatchReply {
  status: number;
  bodyBytes: Uint8Array | null;
  contentType: string | null;
  cacheControl: string;
  retryAfter: string | null;
  abi: "binary-zero-alloc" | "json-full";
  principal: string;
  scope: string;
  routeId: string;
  safetyTier: string;
  tokensEst: number;
  truncated: boolean;
  dryRun: boolean;
  idempotencyStatus: string;
  selfHealing: boolean;
  budgetRemaining: number;
  budgetResetMs: number;
  latencyUs: number;
}

function seedTasks(): TaskItem[] {
  return [
    {
      id: "task_1",
      title: "Verify zero-alloc Blood WASM router on Cloudflare edge",
      priority: 1,
      status: "in_progress",
      owner: "gemini",
      tags: ["blood", "wasm", "cloudflare"],
      max_tokens: 1024,
    },
    {
      id: "task_2",
      title: "Run independent Codex cross-model completion review",
      priority: 2,
      status: "open",
      owner: "codex",
      tags: ["compound", "review"],
      max_tokens: 2048,
    },
    {
      id: "task_3",
      title: "Benchmark Blood WASM vs pure-JS Worker dispatch latency",
      priority: 2,
      status: "open",
      owner: "james",
      tags: ["benchmark", "workerd"],
      max_tokens: 1536,
    },
  ];
}

let sharedKernel: BwWasmKernel | null = null;
function getKernel(): BwWasmKernel {
  if (!sharedKernel || sharedKernel.isPoisoned) {
    sharedKernel = new BwWasmKernel(bwWasm);
  }
  return sharedKernel;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Single-writer Cloudflare Durable Object backed by synchronous SQLite `transactionSync`.
 * Zero async budget race windows, zero 128-key KV delete crashes, targeted idempotency
 * lookups, single-use v2 approval nonce tracking, and fail-safe mutation persistence.
 */
export class BwLedgerDO extends DurableObject {
  private coreCache: CoreState | null = null;
  private tasksBinCache: Uint8Array | null = null;
  private tasksBinOverflow = false;
  private schemaReady = false;
  private initPromise: Promise<CoreState> | null = null;

  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ensureSqlSchema();
      await this.ensureCoreState(Date.now(), DEFAULT_BUDGET_WINDOW_MS);
    });
  }

  private ensureSqlSchema(): void {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS ledger_core (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        tasks_json TEXT NOT NULL,
        next_id INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ledger_budgets (
        principal TEXT PRIMARY KEY,
        remaining INTEGER NOT NULL,
        reset_at INTEGER NOT NULL,
        is_invalid_anon INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_budgets_reset ON ledger_budgets(reset_at);
      CREATE TABLE IF NOT EXISTS ledger_idempotency (
        principal TEXT NOT NULL,
        route_id TEXT NOT NULL,
        idemp_key TEXT NOT NULL,
        path TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        status INTEGER NOT NULL,
        body TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (principal, route_id, idemp_key)
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_idemp_exp ON ledger_idempotency(expires_at);
      CREATE TABLE IF NOT EXISTS ledger_used_nonces (
        nonce TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_nonces_exp ON ledger_used_nonces(expires_at);
    `);
    this.schemaReady = true;
  }

  private updateTasksBinCache(tasks: TaskItem[]): void {
    const encoded = encodeTasksBinary(tasks);
    this.tasksBinCache = encoded;
    this.tasksBinOverflow = encoded === null;
  }

  private readBudgetSync(principal: string, maxBudget: number, now: number, windowMs: number): BudgetBucket {
    const rows = this.ctx.storage.sql
      .exec<{ remaining: number; reset_at: number }>(
        "SELECT remaining, reset_at FROM ledger_budgets WHERE principal = ?",
        principal
      )
      .toArray();
    const first = rows[0];
    if (!first || now >= first.reset_at) {
      return { remaining: maxBudget, reset_at: now + windowMs };
    }
    return {
      remaining: Math.max(0, Math.min(first.remaining, maxBudget)),
      reset_at: first.reset_at,
    };
  }

  private pruneExpiredBucketsSync(principal: string, now: number): void {
    this.ctx.storage.sql.exec("DELETE FROM ledger_budgets WHERE reset_at <= ?", now);
    if (principal.startsWith("invalid_anon_")) {
      const cnt = this.ctx.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM ledger_budgets WHERE is_invalid_anon = 1")
        .one().c;
      if (cnt >= MAX_INVALID_ANON_BUCKETS) {
        this.ctx.storage.sql.exec(
          "DELETE FROM ledger_budgets WHERE principal IN (SELECT principal FROM ledger_budgets WHERE is_invalid_anon = 1 ORDER BY reset_at ASC LIMIT 64)"
        );
      }
    } else if (principal.startsWith("anon_")) {
      const cnt = this.ctx.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM ledger_budgets WHERE principal LIKE 'anon_%'")
        .one().c;
      if (cnt >= MAX_ANON_BUDGET_BUCKETS) {
        this.ctx.storage.sql.exec(
          "DELETE FROM ledger_budgets WHERE principal IN (SELECT principal FROM ledger_budgets WHERE principal LIKE 'anon_%' ORDER BY reset_at ASC LIMIT 64)"
        );
      }
    }
    const totalCnt = this.ctx.storage.sql
      .exec<{ c: number }>("SELECT COUNT(*) AS c FROM ledger_budgets")
      .one().c;
    if (totalCnt >= MAX_BUDGET_PRINCIPALS) {
      this.ctx.storage.sql.exec(
        "DELETE FROM ledger_budgets WHERE principal IN (SELECT principal FROM ledger_budgets ORDER BY reset_at ASC LIMIT 128)"
      );
    }
  }

  private writeBudgetSync(principal: string, remaining: number, resetAt: number): void {
    const isInvalid = principal.startsWith("invalid_anon_") ? 1 : 0;
    this.ctx.storage.sql.exec(
      "INSERT INTO ledger_budgets(principal, remaining, reset_at, is_invalid_anon) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(principal) DO UPDATE SET remaining = excluded.remaining, reset_at = excluded.reset_at",
      principal,
      Math.max(0, remaining),
      resetAt,
      isInvalid
    );
  }

  private checkAndRecordNonceSync(nonce: string | undefined, expMs: number | undefined, now: number): boolean {
    if (!nonce || !expMs) return true;
    this.ctx.storage.sql.exec("DELETE FROM ledger_used_nonces WHERE expires_at <= ?", now);
    const existing = this.ctx.storage.sql
      .exec<{ nonce: string }>("SELECT nonce FROM ledger_used_nonces WHERE nonce = ?", nonce)
      .toArray();
    if (existing.length > 0) return false;
    this.ctx.storage.sql.exec(
      "INSERT INTO ledger_used_nonces(nonce, expires_at) VALUES (?, ?)",
      nonce,
      expMs
    );
    return true;
  }

  /**
   * Native Cloudflare Workers Durable Object RPC entrypoint.
   * All budget & idempotency checks/updates execute atomically inside synchronous `transactionSync`.
   */
  async dispatch(req: DoDispatchRequest): Promise<DoDispatchReply> {
    this.ensureSqlSchema();
    const windowMs = req.windowMs >= 50 ? req.windowMs : DEFAULT_BUDGET_WINDOW_MS;
    const idempTtlMs = req.idempTtlMs >= 50 ? req.idempTtlMs : IDEMPOTENCY_TTL_MS;
    const safeTokenBudget = Math.min(0xffffffff, Math.max(0, Math.floor(req.token_budget || 0)));
    const safeReq: DoDispatchRequest = { ...req, token_budget: safeTokenBudget, windowMs, idempTtlMs };

    const core = this.coreCache ?? (await this.ensureCoreState(Date.now(), windowMs));
    const tasksBin = this.tasksBinCache;

    // Ultra-fast synchronous SQLite transaction path (zero awaits -> strictly atomic under concurrent bursts!)
    if (tasksBin !== null && !this.tasksBinOverflow && !safeReq.idempotency_key && !safeReq.approvalNonce) {
      const fastReply = this.tryFastPathSync(safeReq, core, tasksBin, windowMs);
      if (fastReply !== null) {
        return fastReply;
      }
    }

    // Full ACID SQLite transaction for mutations, MCP JSON-RPC, idempotency, typo healing, and 403/429s
    return this.executeFullEngineSync(safeReq, core);
  }

  private tryFastPathSync(
    req: DoDispatchRequest,
    core: CoreState,
    tasksBin: Uint8Array,
    windowMs: number
  ): DoDispatchReply | null {
    const started = performance.now();
    const now = Date.now();

    return this.ctx.storage.transactionSync(() => {
      const bucket = this.readBudgetSync(req.principal, req.maxBudget, now, windowMs);
      const fastRes = getKernel().fastDispatch({
        methodCode: methodToCode(req.method),
        scopeCode: scopeToCode(req.agent_scope),
        formatCode: formatToCode(req.format),
        dryRun: req.dry_run,
        approvalVerified: req.approval_verified,
        tokenBudget: req.token_budget,
        remainingBudget: bucket.remaining,
        tasksCount: core.tasks.length,
        nextId: core.nextId,
        path: req.path,
        fields: req.fields,
        tasksBin,
        bodyBytes: req.bodyBytes,
      });

      if (fastRes === null) {
        return null;
      }

      const nextBudget = Math.max(0, bucket.remaining - fastRes.budgetSpent);
      if (fastRes.budgetSpent > 0) {
        this.pruneExpiredBucketsSync(req.principal, now);
        this.writeBudgetSync(req.principal, nextBudget, bucket.reset_at);
      }

      return {
        status: fastRes.status,
        bodyBytes: fastRes.bodyBytes,
        contentType: fastRes.contentType,
        cacheControl: fastRes.cacheControl,
        retryAfter: null,
        abi: "binary-zero-alloc" as const,
        principal: req.principal,
        scope: req.agent_scope,
        routeId: fastRes.routeId,
        safetyTier: fastRes.safetyTier,
        tokensEst: fastRes.tokensEst,
        truncated: fastRes.truncated,
        dryRun: fastRes.dryRun,
        idempotencyStatus: fastRes.dryRun ? "dry_run" : "none",
        selfHealing: fastRes.selfHealing,
        budgetRemaining: nextBudget,
        budgetResetMs: bucket.reset_at,
        latencyUs: Math.round((performance.now() - started) * 1000),
      };
    });
  }

  private ensureCoreState(now: number, windowMs: number): Promise<CoreState> {
    if (this.coreCache) return Promise.resolve(this.coreCache);
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const sqlRows = this.ctx.storage.sql
        .exec<{ tasks_json: string; next_id: number }>("SELECT tasks_json, next_id FROM ledger_core WHERE id = 1")
        .toArray();
      const firstRow = sqlRows[0];
      if (firstRow) {
        const core: CoreState = {
          tasks: JSON.parse(firstRow.tasks_json) as TaskItem[],
          nextId: Number(firstRow.next_id),
        };
        this.coreCache = core;
        this.updateTasksBinCache(core.tasks);
        return core;
      }

      const core = await this.ctx.storage.get<CoreState>("core_v3");
      if (core) {
        // One-time migration of legacy KV core_v3, budgets, and idempotency into SQLite tables
        const legacyBudgets = await this.ctx.storage.list<BudgetBucket>({ prefix: "budget:", limit: 512 });
        const legacyIdemp = await this.ctx.storage.list<IdempotencyRecord & { expires_at: number }>({
          prefix: "idemp:",
          limit: 512,
        });
        const delKeys: string[] = ["core_v3"];
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO ledger_core(id, tasks_json, next_id) VALUES (1, ?, ?)",
            JSON.stringify(core.tasks),
            core.nextId
          );
          for (const [k, b] of legacyBudgets.entries()) {
            if (b && b.reset_at > now) {
              this.writeBudgetSync(k.slice(7), b.remaining, b.reset_at);
            }
            delKeys.push(k);
          }
          for (const [k, rec] of legacyIdemp.entries()) {
            if (rec && rec.expires_at > now) {
              this.ctx.storage.sql.exec(
                "INSERT OR IGNORE INTO ledger_idempotency(principal, route_id, idemp_key, path, payload_hash, status, body, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                rec.principal,
                rec.route_id,
                rec.key,
                rec.path,
                rec.payload_hash,
                rec.status,
                rec.body,
                rec.expires_at
              );
            }
            delKeys.push(k);
          }
        });
        for (let i = 0; i < delKeys.length; i += 100) {
          await this.ctx.storage.delete(delKeys.slice(i, i + 100));
        }
        this.coreCache = core;
        this.updateTasksBinCache(core.tasks);
        return core;
      }

      const legacy =
        (await this.ctx.storage.get<LegacyLedgerV1>("ledger_v2")) ||
        (await this.ctx.storage.get<LegacyLedgerV1>("ledger_v1"));

      if (legacy && Array.isArray(legacy.tasks)) {
        const migratedCore: CoreState = {
          tasks: legacy.tasks,
          nextId: typeof legacy.nextId === "number" ? legacy.nextId : legacy.tasks.length + 1,
        };
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.sql.exec(
            "INSERT OR REPLACE INTO ledger_core(id, tasks_json, next_id) VALUES (1, ?, ?)",
            JSON.stringify(migratedCore.tasks),
            migratedCore.nextId
          );
          for (const rec of legacy.idempotency || []) {
            if (rec.expires_at > now) {
              this.ctx.storage.sql.exec(
                "INSERT OR IGNORE INTO ledger_idempotency(principal, route_id, idemp_key, path, payload_hash, status, body, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                rec.principal,
                rec.route_id,
                rec.key,
                rec.path,
                rec.payload_hash,
                rec.status,
                rec.body,
                rec.expires_at
              );
            }
          }
          for (const [p, b] of Object.entries(legacy.budgets || {})) {
            const bucket: BudgetBucket =
              typeof b === "number" ? { remaining: b, reset_at: now + windowMs } : b;
            if (bucket.reset_at > now) {
              this.writeBudgetSync(p, bucket.remaining, bucket.reset_at);
            }
          }
        });
        await this.ctx.storage.delete(["ledger_v1", "ledger_v2"]);
        this.coreCache = migratedCore;
        this.updateTasksBinCache(migratedCore.tasks);
        return migratedCore;
      }

      const initial: CoreState = { tasks: seedTasks(), nextId: 4 };
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO ledger_core(id, tasks_json, next_id) VALUES (1, ?, ?)",
        JSON.stringify(initial.tasks),
        initial.nextId
      );
      this.coreCache = initial;
      this.updateTasksBinCache(initial.tasks);
      return initial;
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  private executeFullEngineSync(req: DoDispatchRequest, core: CoreState): DoDispatchReply {
    const started = performance.now();
    const now = Date.now();
    const principal = req.principal;

    let committedCore: CoreState | null = null;
    const reply = this.ctx.storage.transactionSync(() => {
      const bucket = this.readBudgetSync(principal, req.maxBudget, now, req.windowMs);

      // Targeted idempotency lookup (never loads all keys into WASM!)
      const activeIdemp: IdempotencyRecord[] = [];
      if (req.idempotency_key) {
        this.ctx.storage.sql.exec("DELETE FROM ledger_idempotency WHERE expires_at <= ?", now);
        const rows = this.ctx.storage.sql
          .exec<{
            principal: string;
            idemp_key: string;
            route_id: string;
            path: string;
            payload_hash: string;
            status: number;
            body: string;
          }>(
            "SELECT principal, idemp_key, route_id, path, payload_hash, status, body " +
              "FROM ledger_idempotency WHERE principal = ? AND idemp_key = ? AND expires_at > ?",
            principal,
            req.idempotency_key,
            now
          )
          .toArray();
        for (const r of rows) {
          activeIdemp.push({
            principal: r.principal,
            key: r.idemp_key,
            route_id: r.route_id,
            path: r.path,
            payload_hash: r.payload_hash,
            status: r.status,
            body: r.body,
          });
        }
      }

      // Single-use v2 approval nonce replay protection:
      // - Skip on matching unexpired Idempotency-Key replay so retries return cached 2xx instead of 403.
      // - Check freshness BEFORE kernel.handle, and burn ONLY on committed non-dry-run non-replay writes.
      const hasMatchingReplay = Boolean(
        req.idempotency_key &&
          activeIdemp.some(
            (r) => (r.path === req.path || req.path === "/mcp") && r.payload_hash === req.payload_hash
          )
      );
      let approvalVerified = req.approval_verified;
      let shouldCheckNonce = false;
      if (!req.dry_run && !hasMatchingReplay && approvalVerified && req.approvalNonce) {
        const seen = this.ctx.storage.sql
          .exec<{ nonce: string }>(
            "SELECT nonce FROM ledger_used_nonces WHERE nonce = ? AND expires_at > ?",
            req.approvalNonce,
            now
          )
          .toArray();
        if (seen.length > 0) {
          approvalVerified = false;
        } else {
          shouldCheckNonce = true;
        }
      }

      const prevTasksJson = JSON.stringify(core.tasks);
      const envelope: HttpRequestEnvelope = {
        method: req.method,
        path: req.path,
        query: req.query,
        body: req.bodyBytes.length > 0 ? decoder.decode(req.bodyBytes) : "",
        principal,
        agent_scope: req.agent_scope,
        idempotency_key: req.idempotency_key,
        payload_hash: req.payload_hash,
        token_budget: req.token_budget,
        format: req.format,
        dry_run: req.dry_run,
        approval_verified: approvalVerified,
        fields: req.fields,
        remaining_budget: bucket.remaining,
      };

      const out = getKernel().handle({
        request: envelope,
        tasks: core.tasks,
        idempotency: activeIdemp,
        next_id: core.nextId,
      });

      const resp = out.response;
      const nextBudget = Math.max(0, bucket.remaining - out.budget_spent);

      // CRITICAL BUG FIX: NEVER persist tasks/next_id on abi_error, 4xx/5xx errors, or dry_run!
      const canPersistState =
        resp.route_id !== "abi_error" &&
        resp.status >= 200 &&
        resp.status < 400 &&
        !req.dry_run &&
        !resp.dry_run;
      if (canPersistState && shouldCheckNonce && req.approvalNonce && resp.idempotency_status !== "replayed") {
        this.checkAndRecordNonceSync(req.approvalNonce, req.approvalExpMs, now);
      }
      const tasksChanged =
        canPersistState &&
        (out.next_id !== core.nextId ||
          out.tasks.length !== core.tasks.length ||
          JSON.stringify(out.tasks) !== prevTasksJson);
      if (tasksChanged) {
        const nextCore: CoreState = { tasks: out.tasks, nextId: out.next_id };
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO ledger_core(id, tasks_json, next_id) VALUES (1, ?, ?)",
          JSON.stringify(nextCore.tasks),
          nextCore.nextId
        );
        committedCore = nextCore;
      }

      if (canPersistState && out.new_idempotency) {
        const rec = out.new_idempotency;
        const cnt = this.ctx.storage.sql
          .exec<{ c: number }>("SELECT COUNT(*) AS c FROM ledger_idempotency")
          .one().c;
        if (cnt >= MAX_IDEMP_ROWS) {
          this.ctx.storage.sql.exec(
            "DELETE FROM ledger_idempotency WHERE rowid IN (SELECT rowid FROM ledger_idempotency ORDER BY expires_at ASC LIMIT 64)"
          );
        }
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO ledger_idempotency(principal, route_id, idemp_key, path, payload_hash, status, body, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          rec.principal,
          rec.route_id,
          rec.key,
          rec.path,
          rec.payload_hash,
          rec.status,
          rec.body,
          now + req.idempTtlMs
        );
      }

      if (out.budget_spent > 0) {
        this.pruneExpiredBucketsSync(principal, now);
        this.writeBudgetSync(principal, nextBudget, bucket.reset_at);
      }

      const emptyBody = resp.status === 204 || (resp.status === 202 && resp.body === "");
      const retryAfterSec =
        resp.status === 429
          ? String(Math.max(1, Math.ceil((bucket.reset_at - Date.now()) / 1000)))
          : null;

      return {
        status: resp.status,
        bodyBytes: emptyBody ? null : encoder.encode(resp.body),
        contentType: emptyBody ? null : resp.content_type,
        cacheControl: resp.cache_control,
        retryAfter: retryAfterSec,
        abi: "json-full" as const,
        principal,
        scope: req.agent_scope,
        routeId: resp.route_id,
        safetyTier: resp.safety_tier,
        tokensEst: resp.tokens_est,
        truncated: resp.truncated,
        dryRun: resp.dry_run,
        idempotencyStatus: resp.idempotency_status,
        selfHealing: resp.self_healing,
        budgetRemaining: nextBudget,
        budgetResetMs: bucket.reset_at,
        latencyUs: Math.round((performance.now() - started) * 1000),
      };
    });

    // Publish caches synchronously right after transactionSync commits (zero await race window!)
    if (committedCore !== null) {
      this.coreCache = committedCore;
      this.updateTasksBinCache((committedCore as CoreState).tasks);
    }

    return reply;
  }
}
