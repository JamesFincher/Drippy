import drippyWasm from "../dist/drippy.wasm";
import { renderDocsHtml } from "./docs-ui";
import {
  DrippyWasmKernel,
  type IdempotencyRecord,
  type TaskItem,
} from "./wasm-bridge";

export interface Env {
  AI?: {
    run(model: string, input: Record<string, unknown>): Promise<unknown>;
  };
}

let cachedKernel: DrippyWasmKernel | null = null;

function getKernel(): DrippyWasmKernel {
  if (!cachedKernel) {
    cachedKernel = new DrippyWasmKernel(drippyWasm);
  }
  return cachedKernel;
}

interface IsolateState {
  tasks: TaskItem[];
  idempotency: IdempotencyRecord[];
  nextId: number;
  budgets: Map<string, number>;
}

function initialState(): IsolateState {
  return {
    tasks: [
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
    ],
    idempotency: [],
    nextId: 4,
    budgets: new Map<string, number>(),
  };
}

const state: IsolateState = initialState();

function parseNonNegInt(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

function parseBoolParam(raw: string | null): boolean {
  return raw === "true" || raw === "1" || raw === "yes";
}

function corsHeaders(extra: Record<string, string>): Headers {
  const h = new Headers({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, X-Agent-Scope, X-Agent-Id, X-Token-Budget, X-Agent-Format, X-Drippy-Dry-Run, Idempotency-Key, X-Approval-Token, X-Agent-Budget-Override",
    ...extra,
  });
  return h;
}

export default {
  async fetch(request: Request, _env: Env): Promise<Response> {
    const started = performance.now();
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Interactive FastAPI-inspired docs + AI playground UI
    if (request.method === "GET" && (pathname === "/" || pathname === "/docs")) {
      return new Response(renderDocsHtml(), {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "text/html; charset=utf-8",
          "X-Drippy-Engine": "blood-wasm-0.0.25",
          "X-Drippy-Route": "docs_ui",
        }),
      });
    }

    // Internal benchmark endpoint exercising zero-alloc Blood WASM route matching directly
    if (request.method === "GET" && pathname === "/_bench/router") {
      const n = Math.min(200_000, Math.max(1, parseNonNegInt(url.searchParams.get("n"), 10_000)));
      const targetPath = url.searchParams.get("path") || "/v1/tasks/task_42";
      const methodCode = parseNonNegInt(url.searchParams.get("method_code"), 0);
      const res = getKernel().benchRouteMatch(methodCode, targetPath, n);
      return new Response(JSON.stringify({ engine: "blood-wasm-0.0.25", ...res }), {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "X-Drippy-Engine": "blood-wasm-0.0.25",
        }),
      });
    }

    const agentId = request.headers.get("X-Agent-Id") || "default-agent";
    const budgetOverride = request.headers.get("X-Agent-Budget-Override");
    const currentBudget =
      budgetOverride !== null
        ? parseNonNegInt(budgetOverride, 1000)
        : (state.budgets.get(agentId) ?? 1000);

    const bodyText =
      request.method === "GET" || request.method === "HEAD" || request.method === "OPTIONS"
        ? ""
        : await request.text();

    const dryRun =
      parseBoolParam(url.searchParams.get("dry_run")) ||
      parseBoolParam(request.headers.get("X-Drippy-Dry-Run"));

    const tokenBudget = parseNonNegInt(
      request.headers.get("X-Token-Budget") || url.searchParams.get("token_budget"),
      0
    );

    const format =
      request.headers.get("X-Agent-Format") || url.searchParams.get("format") || "json";

    const fields = url.searchParams.get("fields") || "";

    const kernel = getKernel();
    const out = kernel.handle({
      request: {
        method: request.method,
        path: pathname,
        query: url.search.startsWith("?") ? url.search.slice(1) : url.search,
        body: bodyText,
        agent_scope: request.headers.get("X-Agent-Scope") || "read_only",
        idempotency_key: request.headers.get("Idempotency-Key") || "",
        token_budget: tokenBudget,
        format,
        dry_run: dryRun,
        approval_token: request.headers.get("X-Approval-Token") || "",
        fields,
        remaining_budget: currentBudget,
      },
      tasks: state.tasks,
      idempotency: state.idempotency,
      next_id: state.nextId,
    });

    // Commit pure-functional state updates returned by Blood WASM
    state.tasks = out.tasks;
    state.nextId = out.next_id;
    if (out.new_idempotency) {
      state.idempotency.push(out.new_idempotency);
      if (state.idempotency.length > 256) {
        state.idempotency.shift();
      }
    }
    const nextBudget = Math.max(0, currentBudget - out.budget_spent);
    if (budgetOverride === null) {
      state.budgets.set(agentId, nextBudget);
    }

    const latencyUs = Math.round((performance.now() - started) * 1000);
    const resp = out.response;

    return new Response(resp.status === 204 ? null : resp.body, {
      status: resp.status,
      headers: corsHeaders({
        "Content-Type": resp.content_type,
        "Cache-Control": resp.cache_control,
        "X-Drippy-Engine": "blood-wasm-0.0.25",
        "X-Drippy-Route": resp.route_id,
        "X-Drippy-Safety-Tier": resp.safety_tier,
        "X-Drippy-Tokens-Est": String(resp.tokens_est),
        "X-Drippy-Truncated": String(resp.truncated),
        "X-Drippy-Dry-Run": String(resp.dry_run),
        "X-Drippy-Idempotency": resp.idempotency_status,
        "X-Drippy-Self-Healing": String(resp.self_healing),
        "X-Drippy-Budget-Remaining": String(nextBudget),
        "X-Drippy-Latency-Us": String(latencyUs),
      }),
    });
  },
};
