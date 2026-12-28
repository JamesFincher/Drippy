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

interface StoredIdempotencyRecord extends IdempotencyRecord {
  expires_at: number;
}

interface PersistedLedger {
  tasks: TaskItem[];
  idempotency: StoredIdempotencyRecord[];
  nextId: number;
  budgets: Record<string, number>;
}

export interface LedgerDispatchRequest {
  envelope: Omit<HttpRequestEnvelope, "remaining_budget">;
  maxBudget: number;
}

export interface LedgerDispatchResult {
  response: HttpResponseEnvelope;
  remainingBudget: number;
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
 * tasks, principal budgets, and TTL-retained idempotency ledger across isolates and restarts.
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
    const stored = await this.ctx.storage.get<PersistedLedger>("ledger_v1");
    if (stored) {
      return stored;
    }
    const initial: PersistedLedger = {
      tasks: seedTasks(),
      idempotency: [],
      nextId: 4,
      budgets: {},
    };
    await this.ctx.storage.put("ledger_v1", initial);
    return initial;
  }

  private async dispatchAtomic(req: LedgerDispatchRequest): Promise<LedgerDispatchResult> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const now = Date.now();
      const ledger = await this.loadLedger();

      // Prune only records past their 24h TTL retention window
      const activeIdemp = ledger.idempotency.filter((r) => r.expires_at > now);
      const principal = req.envelope.principal;
      const currentBudget =
        typeof ledger.budgets[principal] === "number"
          ? ledger.budgets[principal]
          : req.maxBudget;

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

      const mutated =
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
          budgets: {
            ...ledger.budgets,
            [principal]: nextBudget,
          },
        };
        await this.ctx.storage.put("ledger_v1", nextLedger);
      }

      return {
        response: out.response,
        remainingBudget: nextBudget,
      };
    });
  }
}
