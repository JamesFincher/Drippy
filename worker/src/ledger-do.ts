import { DurableObject } from "cloudflare:workers";
import drippyWasm from "../dist/drippy.wasm";
import {
  DrippyWasmKernel,
  type HttpRequestEnvelope,
  type HttpResponseEnvelope,
  type IdempotencyRecord,
  type TaskItem,
} from "./wasm-bridge";

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24-hour retention policy
const DEFAULT_BUDGET_WINDOW_MS = 60_000; // 60-second replenishing budget window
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

export interface LedgerDispatchRequest {
  envelope: Omit<HttpRequestEnvelope, "remaining_budget">;
  maxBudget: number;
  windowMs?: number;
  idempotencyTtlMs?: number;
}

export interface LedgerDispatchResult {
  response: HttpResponseEnvelope;
  remainingBudget: number;
  budgetResetAtMs: number;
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

/**
 * Single-writer Cloudflare Durable Object providing atomic persistence with
 * separated storage keys (`core_v3`, per-principal `budget:<principal>`, and
 * per-key `idemp:<principal>:<route>:<key>`) plus automatic migration from v1/v2.
 */
export class DrippyLedgerDO extends DurableObject {
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    const payload = (await request.json()) as LedgerDispatchRequest;
    const result = await this.dispatchAtomic(payload);
    return Response.json(result);
  }

  private async ensureCoreState(now: number, windowMs: number): Promise<CoreState> {
    const core = await this.ctx.storage.get<CoreState>("core_v3");
    if (core) return core;

    // Seamless one-time migration from legacy ledger_v2 or ledger_v1 without data loss
    const legacy =
      (await this.ctx.storage.get<LegacyLedgerV1>("ledger_v2")) ||
      (await this.ctx.storage.get<LegacyLedgerV1>("ledger_v1"));

    if (legacy && Array.isArray(legacy.tasks)) {
      const migratedCore: CoreState = {
        tasks: legacy.tasks,
        nextId: typeof legacy.nextId === "number" ? legacy.nextId : legacy.tasks.length + 1,
      };
      const writes: Record<string, unknown> = { core_v3: migratedCore };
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
        }
      }
      await this.ctx.storage.put(writes);
      await this.ctx.storage.delete(["ledger_v1", "ledger_v2"]);
      return migratedCore;
    }

    const initial: CoreState = { tasks: seedTasks(), nextId: 4 };
    await this.ctx.storage.put("core_v3", initial);
    return initial;
  }

  private async dispatchAtomic(req: LedgerDispatchRequest): Promise<LedgerDispatchResult> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const windowMs =
        typeof req.windowMs === "number" && req.windowMs >= 50
          ? req.windowMs
          : DEFAULT_BUDGET_WINDOW_MS;
      const idempTtlMs =
        typeof req.idempotencyTtlMs === "number" && req.idempotencyTtlMs >= 50
          ? req.idempotencyTtlMs
          : IDEMPOTENCY_TTL_MS;

      const core = await this.ensureCoreState(now, windowMs);
      const principal = req.envelope.principal;
      const budgetKey = `budget:${principal}`;
      const existingBucket = await this.ctx.storage.get<BudgetBucket>(budgetKey);
      const bucketExpired = !existingBucket || now >= existingBucket.reset_at;
      const currentBudget = bucketExpired
        ? req.maxBudget
        : Math.min(existingBucket.remaining, req.maxBudget);
      const resetAt = bucketExpired ? now + windowMs : existingBucket.reset_at;

      // Load only the relevant principal's active idempotency records when an Idempotency-Key is present
      const activeIdemp: IdempotencyRecord[] = [];
      const expiredKeys: string[] = [];
      if (req.envelope.idempotency_key) {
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
      const kernel = getKernel();
      const out = kernel.handle({
        request: {
          ...req.envelope,
          remaining_budget: currentBudget,
        },
        tasks: core.tasks,
        idempotency: activeIdemp,
        next_id: core.nextId,
      });

      const nextBudget = Math.max(0, currentBudget - out.budget_spent);
      const writes: Record<string, unknown> = {};

      // Only write core_v3 if tasks or nextId actually changed
      const tasksChanged =
        out.next_id !== core.nextId ||
        out.tasks.length !== core.tasks.length ||
        JSON.stringify(out.tasks) !== prevTasksJson;
      if (tasksChanged) {
        writes["core_v3"] = { tasks: out.tasks, nextId: out.next_id } satisfies CoreState;
      }

      // Persist new idempotency record under its own indexed key
      if (out.new_idempotency) {
        const rec = out.new_idempotency;
        writes[`idemp:${rec.principal}:${rec.route_id}:${rec.key}`] = {
          ...rec,
          expires_at: now + idempTtlMs,
        } satisfies StoredIdempotencyRecord;
      }

      // Skip budget write on zero-cost operations (e.g., 202 notifications / cached replays) unless window refreshed with spend
      if (out.budget_spent > 0) {
        writes[budgetKey] = { remaining: nextBudget, reset_at: resetAt } satisfies BudgetBucket;
      }

      // Delete only expired keys that are NOT being replaced in this transaction, and delete BEFORE writing replacements
      const keysToDelete = expiredKeys.filter((k) => !Object.prototype.hasOwnProperty.call(writes, k));
      if (keysToDelete.length > 0) {
        await this.ctx.storage.delete(keysToDelete);
      }
      if (Object.keys(writes).length > 0) {
        await this.ctx.storage.put(writes);
      }

      // Periodically bound anonymous IP budget buckets to prevent unbounded growth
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
        }
      }

      return {
        response: out.response,
        remainingBudget: nextBudget,
        budgetResetAtMs: resetAt,
      };
    });
  }
}
