import { DurableObject } from "cloudflare:workers";
import drippyWasm from "../dist/drippy.wasm";
import {
  DrippyWasmKernel,
  encodeTasksBinary,
  formatToCode,
  methodToCode,
  scopeToCode,
  type HttpRequestEnvelope,
  type IdempotencyRecord,
  type TaskItem,
} from "./wasm-bridge";

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BUDGET_WINDOW_MS = 60_000;
const MAX_ANON_BUDGET_BUCKETS = 1024;

interface StoredIdempotencyRecord extends IdempotencyRecord {
  expires_at: number;
}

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
  idempotency?: StoredIdempotencyRecord[];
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

let sharedKernel: DrippyWasmKernel | null = null;
function getKernel(): DrippyWasmKernel {
  if (!sharedKernel) {
    sharedKernel = new DrippyWasmKernel(drippyWasm);
  }
  return sharedKernel;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Single-writer Cloudflare Durable Object using native Workers JS RPC, warm
 * in-memory binary task caching, synchronous zero-await fast-path reads with
 * non-blocking (`allowUnconfirmed: true`) read-budget persistence, and strictly
 * serialized ACID-confirmed SQLite persistence for every mutation & idempotency key.
 */
export class DrippyLedgerDO extends DurableObject {
  private coreCache: CoreState | null = null;
  private tasksBinCache: Uint8Array | null = null;
  private tasksBinOverflow = false;
  private budgetCache = new Map<string, BudgetBucket>();
  private initPromise: Promise<CoreState> | null = null;
  private mutationQueue: Promise<unknown> = Promise.resolve();
  private activeMutations = 0;

  private updateTasksBinCache(tasks: TaskItem[]): void {
    const encoded = encodeTasksBinary(tasks);
    this.tasksBinCache = encoded;
    this.tasksBinOverflow = encoded === null;
  }

  /**
   * Native Cloudflare Workers Durable Object RPC entrypoint.
   * Zero internal HTTP framing overhead; returns structured-cloned raw UTF-8 body bytes.
   */
  async dispatch(req: DoDispatchRequest): Promise<DoDispatchReply> {
    const windowMs = req.windowMs >= 50 ? req.windowMs : DEFAULT_BUDGET_WINDOW_MS;
    const idempTtlMs = req.idempTtlMs >= 50 ? req.idempTtlMs : IDEMPOTENCY_TTL_MS;

    // Ultra-hot synchronous path: warm core + idle mutation queue + warm budget + no idempotency key.
    // ZERO awaits, ZERO JSON.parse / JSON.stringify / blood_alloc!
    if (
      this.coreCache !== null &&
      this.tasksBinCache !== null &&
      !this.tasksBinOverflow &&
      this.activeMutations === 0 &&
      !req.idempotency_key
    ) {
      const existingBucket = this.budgetCache.get(req.principal);
      if (existingBucket !== undefined) {
        const fastReply = await this.tryFastPath(
          req,
          this.coreCache,
          this.tasksBinCache,
          existingBucket,
          windowMs
        );
        if (fastReply !== null) {
          return fastReply;
        }
      }
    }

    // Drain any in-flight mutation, hydrate cold state/budget, and re-verify mutation serialization
    // across every await boundary before touching fast-path caches.
    while (this.activeMutations > 0) {
      await this.mutationQueue;
    }

    const now = Date.now();
    if (this.coreCache === null) {
      await this.ensureCoreState(now, windowMs);
    }
    if (!this.budgetCache.has(req.principal)) {
      await this.getBudgetBucket(req.principal);
    }

    // Re-check mutation queue AFTER all awaits so a mutation started mid-await never races with tryFastPath
    while (this.activeMutations > 0) {
      await this.mutationQueue;
    }

    const core = this.coreCache;
    const tasksBin = this.tasksBinCache;
    if (core !== null && tasksBin !== null && !this.tasksBinOverflow && !req.idempotency_key) {
      const freshBucket = this.budgetCache.get(req.principal);
      const fastReply = await this.tryFastPath(req, core, tasksBin, freshBucket, windowMs);
      if (fastReply !== null) {
        return fastReply;
      }
    }

    // Full serialized ACID path for mutations, MCP JSON-RPC, idempotency, typo healing, oversized records, and 403/429s
    return this.runSerializedMutation({ ...req, windowMs, idempTtlMs });
  }

  private async tryFastPath(
    req: DoDispatchRequest,
    core: CoreState,
    tasksBin: Uint8Array,
    existingBucket: BudgetBucket | undefined,
    windowMs: number
  ): Promise<DoDispatchReply | null> {
    const started = performance.now();
    const now = Date.now();
    const bucketExpired = !existingBucket || now >= existingBucket.reset_at;
    const currentBudget = bucketExpired
      ? req.maxBudget
      : Math.min(existingBucket.remaining, req.maxBudget);
    const resetAt = bucketExpired ? now + windowMs : existingBucket.reset_at;

    const fastRes = getKernel().fastDispatch({
      methodCode: methodToCode(req.method),
      scopeCode: scopeToCode(req.agent_scope),
      formatCode: formatToCode(req.format),
      dryRun: req.dry_run,
      approvalVerified: req.approval_verified,
      tokenBudget: req.token_budget,
      remainingBudget: currentBudget,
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

    const nextBudget = Math.max(0, currentBudget - fastRes.budgetSpent);
    if (fastRes.budgetSpent > 0) {
      const nextBucket: BudgetBucket = { remaining: nextBudget, reset_at: resetAt };
      // Confirm budget deduction durably in SQLite BEFORE updating cache & acknowledging request
      await this.ctx.storage.put(`budget:${req.principal}`, nextBucket);
      this.budgetCache.set(req.principal, nextBucket);
    }

    return {
      status: fastRes.status,
      bodyBytes: fastRes.bodyBytes,
      contentType: fastRes.contentType,
      cacheControl: fastRes.cacheControl,
      retryAfter: null,
      abi: "binary-zero-alloc",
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
      budgetResetMs: resetAt,
      latencyUs: Math.round((performance.now() - started) * 1000),
    };
  }

  private runSerializedMutation(req: DoDispatchRequest): Promise<DoDispatchReply> {
    this.activeMutations++;
    const task = this.mutationQueue.then(
      () => this.executeFullEngine(req),
      () => this.executeFullEngine(req)
    );
    this.mutationQueue = task.then(
      () => {
        this.activeMutations--;
      },
      () => {
        this.activeMutations--;
      }
    );
    return task;
  }

  private ensureCoreState(now: number, windowMs: number): Promise<CoreState> {
    if (this.coreCache) return Promise.resolve(this.coreCache);
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      const core = await this.ctx.storage.get<CoreState>("core_v3");
      if (core) {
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
        const writes: Record<string, unknown> = { core_v3: migratedCore };
        const migratedBudgets: Array<[string, BudgetBucket]> = [];
        for (const rec of legacy.idempotency || []) {
          if (rec.expires_at > now) {
            writes[`idemp:${rec.principal}:${rec.route_id}:${rec.key}`] = rec;
          }
        }
        for (const [p, b] of Object.entries(legacy.budgets || {})) {
          const bucket: BudgetBucket =
            typeof b === "number" ? { remaining: b, reset_at: now + windowMs } : b;
          if (bucket.reset_at > now) {
            writes[`budget:${p}`] = bucket;
            migratedBudgets.push([p, bucket]);
          }
        }
        await this.ctx.storage.put(writes);
        await this.ctx.storage.delete(["ledger_v1", "ledger_v2"]);
        this.coreCache = migratedCore;
        this.updateTasksBinCache(migratedCore.tasks);
        for (const [p, bucket] of migratedBudgets) {
          this.budgetCache.set(p, bucket);
        }
        return migratedCore;
      }

      const initial: CoreState = { tasks: seedTasks(), nextId: 4 };
      await this.ctx.storage.put("core_v3", initial);
      this.coreCache = initial;
      this.updateTasksBinCache(initial.tasks);
      return initial;
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
  }

  private async getBudgetBucket(principal: string): Promise<BudgetBucket | undefined> {
    const cached = this.budgetCache.get(principal);
    if (cached !== undefined) return cached;
    const stored = await this.ctx.storage.get<BudgetBucket>(`budget:${principal}`);
    if (stored) {
      this.budgetCache.set(principal, stored);
    }
    return stored;
  }

  private async executeFullEngine(req: DoDispatchRequest): Promise<DoDispatchReply> {
    const started = performance.now();
    const now = Date.now();
    const core = await this.ensureCoreState(now, req.windowMs);
    const principal = req.principal;
    const budgetKey = `budget:${principal}`;
    const existingBucket = await this.getBudgetBucket(principal);
    const bucketExpired = !existingBucket || now >= existingBucket.reset_at;
    const currentBudget = bucketExpired
      ? req.maxBudget
      : Math.min(existingBucket.remaining, req.maxBudget);
    const resetAt = bucketExpired ? now + req.windowMs : existingBucket.reset_at;

    const activeIdemp: IdempotencyRecord[] = [];
    const expiredKeys: string[] = [];
    if (req.idempotency_key) {
      const prefix = `idemp:${principal}:`;
      const entries = await this.ctx.storage.list<StoredIdempotencyRecord>({ prefix });
      for (const [storageKey, rec] of entries.entries()) {
        if (rec.expires_at > now) {
          const { expires_at: _exp, ...plain } = rec;
          activeIdemp.push(plain);
        } else {
          expiredKeys.push(storageKey);
        }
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
      approval_verified: req.approval_verified,
      fields: req.fields,
      remaining_budget: currentBudget,
    };

    const out = getKernel().handle({
      request: envelope,
      tasks: core.tasks,
      idempotency: activeIdemp,
      next_id: core.nextId,
    });

    const nextBudget = Math.max(0, currentBudget - out.budget_spent);
    const writes: Record<string, unknown> = {};
    let nextCore: CoreState | null = null;
    let nextBucket: BudgetBucket | null = null;

    const tasksChanged =
      out.next_id !== core.nextId ||
      out.tasks.length !== core.tasks.length ||
      JSON.stringify(out.tasks) !== prevTasksJson;
    if (tasksChanged) {
      nextCore = { tasks: out.tasks, nextId: out.next_id };
      writes["core_v3"] = nextCore;
    }

    if (out.new_idempotency) {
      const rec = out.new_idempotency;
      writes[`idemp:${rec.principal}:${rec.route_id}:${rec.key}`] = {
        ...rec,
        expires_at: now + req.idempTtlMs,
      } satisfies StoredIdempotencyRecord;
    }

    if (out.budget_spent > 0) {
      nextBucket = { remaining: nextBudget, reset_at: resetAt };
      writes[budgetKey] = nextBucket;
    }

    const keysToDelete = expiredKeys.filter(
      (k) => !Object.prototype.hasOwnProperty.call(writes, k)
    );
    if (keysToDelete.length > 0) {
      await this.ctx.storage.delete(keysToDelete);
    }
    if (Object.keys(writes).length > 0) {
      await this.ctx.storage.put(writes);
    }

    // Publish in-memory caches ONLY AFTER durable SQLite writes succeed (never expose uncommitted state on 503!)
    if (nextCore !== null) {
      this.coreCache = nextCore;
      this.updateTasksBinCache(nextCore.tasks);
    }
    if (nextBucket !== null) {
      this.budgetCache.set(principal, nextBucket);
    }

    if (principal.startsWith("anon_") && out.budget_spent > 0 && bucketExpired) {
      const anonBuckets = await this.ctx.storage.list<BudgetBucket>({
        prefix: "budget:anon_",
        limit: MAX_ANON_BUDGET_BUCKETS + 32,
      });
      const staleAnon: string[] = [];
      for (const [k, b] of anonBuckets.entries()) {
        if (b.reset_at <= now) staleAnon.push(k);
      }
      if (staleAnon.length > 0) {
        await this.ctx.storage.delete(staleAnon);
        for (const k of staleAnon) this.budgetCache.delete(k.slice(7));
      }
    }

    const resp = out.response;
    const emptyBody = resp.status === 204 || (resp.status === 202 && resp.body === "");
    const retryAfterSec =
      resp.status === 429
        ? String(Math.max(1, Math.ceil((resetAt - Date.now()) / 1000)))
        : null;

    return {
      status: resp.status,
      bodyBytes: emptyBody ? null : encoder.encode(resp.body),
      contentType: emptyBody ? null : resp.content_type,
      cacheControl: resp.cache_control,
      retryAfter: retryAfterSec,
      abi: "json-full",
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
      budgetResetMs: resetAt,
      latencyUs: Math.round((performance.now() - started) * 1000),
    };
  }
}
