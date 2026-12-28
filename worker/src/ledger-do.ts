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

interface StoredIdempotencyRecord extends IdempotencyRecord {
  expires_at: number;
}

interface BudgetBucket {
  remaining: number;
  reset_at: number;
}

interface PersistedLedger {
  tasks: TaskItem[];
  idempotency: StoredIdempotencyRecord[];
  nextId: number;
  budgets: Record<string, BudgetBucket>;
}

export interface LedgerDispatchRequest {
  envelope: Omit<HttpRequestEnvelope, "remaining_budget">;
  maxBudget: number;
  windowMs?: number;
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
 * Single-writer Cloudflare Durable Object providing atomic persistence for Drippy's
 * tasks, windowed replenishing principal budgets, and 24-hour TTL idempotency ledger.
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

  private async loadLedger(): Promise<PersistedLedger> {
    const stored = await this.ctx.storage.get<PersistedLedger>("ledger_v2");
    if (stored) {
      return stored;
    }
    const initial: PersistedLedger = {
      tasks: seedTasks(),
      idempotency: [],
      nextId: 4,
      budgets: {},
    };
    await this.ctx.storage.put("ledger_v2", initial);
    return initial;
  }

  private async dispatchAtomic(req: LedgerDispatchRequest): Promise<LedgerDispatchResult> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const windowMs =
        typeof req.windowMs === "number" && req.windowMs >= 50
          ? req.windowMs
          : DEFAULT_BUDGET_WINDOW_MS;
      const ledger = await this.loadLedger();

      // Prune only records past their 24h TTL retention window
      const activeIdemp = ledger.idempotency.filter((r) => r.expires_at > now);

      // Fixed-window budget replenishment (never permanently exhausts principals)
      const principal = req.envelope.principal;
      const existingBucket = ledger.budgets[principal];
      const bucketExpired = !existingBucket || now >= existingBucket.reset_at;
      const currentBudget = bucketExpired ? req.maxBudget : existingBucket.remaining;
      const resetAt = bucketExpired ? now + windowMs : existingBucket.reset_at;

      const kernel = getKernel();
      const out = kernel.handle({
        request: {
          ...req.envelope,
          remaining_budget: currentBudget,
        },
        tasks: ledger.tasks,
        idempotency: activeIdemp.map(({ expires_at: _exp, ...rec }) => rec),
        next_id: ledger.nextId,
      });

      const nextBudget = Math.max(0, currentBudget - out.budget_spent);
      const nextIdemp = [...activeIdemp];
      if (out.new_idempotency) {
        nextIdemp.push({
          ...out.new_idempotency,
          expires_at: now + IDEMPOTENCY_TTL_MS,
        });
      }

      // Prune expired budget buckets for idle anonymous callers to bound storage growth
      const nextBudgets: Record<string, BudgetBucket> = {};
      for (const [k, v] of Object.entries(ledger.budgets)) {
        if (v.reset_at > now) {
          nextBudgets[k] = v;
        }
      }
      nextBudgets[principal] = { remaining: nextBudget, reset_at: resetAt };

      const mutated =
        bucketExpired ||
        out.budget_spent > 0 ||
        out.new_idempotency !== null ||
        out.next_id !== ledger.nextId ||
        activeIdemp.length !== ledger.idempotency.length ||
        out.tasks.length !== ledger.tasks.length ||
        req.envelope.method === "PATCH";

      if (mutated) {
        const nextLedger: PersistedLedger = {
          tasks: out.tasks,
          idempotency: nextIdemp,
          nextId: out.next_id,
          budgets: nextBudgets,
        };
        await this.ctx.storage.put("ledger_v2", nextLedger);
      }

      return {
        response: out.response,
        remainingBudget: nextBudget,
        budgetResetAtMs: resetAt,
      };
    });
  }
}
