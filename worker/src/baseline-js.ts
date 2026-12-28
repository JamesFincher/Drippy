/**
 * Pure-JS Cloudflare Worker baseline implementing equivalent Drippy route matching,
 * validation, discovery, and task projection for apples-to-apples workerd benchmarking
 * against the Blood v0.0.25 WebAssembly kernel (`worker/src/index.ts`).
 */

interface TaskItem {
  id: string;
  title: string;
  priority: number;
  status: string;
  owner: string;
  tags: string[];
  max_tokens: number;
}

const TASKS: TaskItem[] = [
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

function matchPatternJs(pattern: string, path: string): boolean {
  if (!pattern.startsWith("/") || !path.startsWith("/")) return false;
  const pTrim = pattern.length > 1 && pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  const tTrim = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
  const pSegs = pTrim.split("/").slice(1);
  const tSegs = tTrim.split("/").slice(1);
  if (pSegs.length !== tSegs.length) return false;
  for (let i = 0; i < pSegs.length; i++) {
    const ps = pSegs[i];
    const ts = tSegs[i];
    if (!ps || !ts || ts === "..") return false;
    if (ps.startsWith("{") && ps.endsWith("}") && ps.length >= 3) continue;
    if (ps !== ts) return false;
  }
  return true;
}

function matchRouteCodeJs(methodCode: number, path: string): number {
  if (methodCode === 0) {
    if (matchPatternJs("/health", path)) return 0;
    if (matchPatternJs("/openapi.json", path)) return 1;
    if (matchPatternJs("/llms.txt", path)) return 2;
    if (matchPatternJs("/.well-known/agent.json", path)) return 3;
    if (matchPatternJs("/v1/tasks", path)) return 5;
    if (matchPatternJs("/v1/tasks/{task_id}", path)) return 7;
    return -1;
  }
  if (methodCode === 1) {
    if (matchPatternJs("/mcp", path)) return 4;
    if (matchPatternJs("/v1/tasks", path)) return 6;
    if (matchPatternJs("/v1/agents/execute", path)) return 10;
    return -1;
  }
  if (methodCode === 2 && matchPatternJs("/v1/tasks/{task_id}", path)) return 8;
  if (methodCode === 3 && matchPatternJs("/v1/tasks/{task_id}", path)) return 9;
  return -1;
}

export default {
  async fetch(request: Request): Promise<Response> {
    const started = performance.now();
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === "GET" && pathname === "/_bench/router") {
      const n = Math.min(200_000, Math.max(1, Number.parseInt(url.searchParams.get("n") || "10000", 10) || 10000));
      const targetPath = url.searchParams.get("path") || "/v1/tasks/task_42";
      const methodCode = Number.parseInt(url.searchParams.get("method_code") || "0", 10) || 0;
      const t0 = performance.now();
      let last = -1;
      for (let i = 0; i < n; i++) {
        last = matchRouteCodeJs(methodCode, targetPath);
      }
      const elapsedUs = Math.round((performance.now() - t0) * 1000);
      return Response.json({ engine: "js-baseline", matchedRouteId: last, iterations: n, elapsedUs });
    }

    if (request.method === "GET" && pathname === "/health") {
      const body = JSON.stringify({ status: "ok", framework: "drippy", runtime: "js-baseline", routes: 11, tasks_count: TASKS.length });
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-Drippy-Engine": "js-baseline",
          "X-Drippy-Latency-Us": String(Math.round((performance.now() - started) * 1000)),
        },
      });
    }

    if (request.method === "GET" && pathname === "/v1/tasks") {
      const fieldsParam = url.searchParams.get("fields") || "";
      const wanted = fieldsParam ? new Set(fieldsParam.split(",")) : null;
      const items = TASKS.map((t) => {
        if (!wanted) return t;
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(t)) {
          if (wanted.has(k)) out[k] = v;
        }
        return out;
      });
      const body = JSON.stringify({ total: TASKS.length, returned: items.length, truncated: false, items });
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-Drippy-Engine": "js-baseline",
          "X-Drippy-Latency-Us": String(Math.round((performance.now() - started) * 1000)),
        },
      });
    }

    if (request.method === "POST" && pathname === "/v1/tasks") {
      const payload = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      const issues: Array<Record<string, string>> = [];
      if (!payload || typeof payload.title !== "string" || payload.title.trim().length < 3) {
        issues.push({ field: "title", code: "string_length" });
      }
      if (!payload || typeof payload.priority !== "number" || payload.priority < 1 || payload.priority > 5) {
        issues.push({ field: "priority", code: "refinement_bounds" });
      }
      if (!payload || typeof payload.owner !== "string" || payload.owner.trim().length === 0) {
        issues.push({ field: "owner", code: "required_non_empty" });
      }
      if (!payload || typeof payload.max_tokens !== "number" || payload.max_tokens < 32 || payload.max_tokens > 128000) {
        issues.push({ field: "max_tokens", code: "refinement_bounds" });
      }
      if (issues.length > 0) {
        return Response.json({ error: "Validation failed", issues }, { status: 422 });
      }
      return Response.json({ dry_run: true, would_mutate: true, planned_resource: payload }, { status: 200 });
    }

    return Response.json({ error: "Route not found" }, { status: 404 });
  },
};
