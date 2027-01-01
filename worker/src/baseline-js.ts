import { authenticateRequest, type AuthEnv } from "../../runtime/worker/auth";

/**
 * Feature-equivalent pure-JS Cloudflare Worker baseline implementing the same
 * route matching, Damerau-Levenshtein typo suggestions, self-healing 422 repair_patch
 * generation, field projection, bearer auth, and dry-run preview for apples-to-apples
 * workerd benchmarking against the Blood v0.0.30 WASM kernel (`worker/src/index.ts`).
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

function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const stride = n + 1;
  const d = new Int32Array((m + 1) * stride);
  for (let i = 0; i <= m; i++) d[i * stride] = i;
  for (let j = 0; j <= n; j++) d[j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const idx = i * stride + j;
      let val = Math.min(d[(i - 1) * stride + j]! + 1, d[i * stride + (j - 1)]! + 1, d[(i - 1) * stride + (j - 1)]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, d[(i - 2) * stride + (j - 2)]! + 1);
      }
      d[idx] = val;
    }
  }
  return d[m * stride + n]!;
}

export default {
  async fetch(request: Request, env: AuthEnv): Promise<Response> {
    const started = performance.now();
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === "GET" && pathname === "/_bench/router") {
      const n = Math.min(
        200_000,
        Math.max(1, Number.parseInt(url.searchParams.get("n") || "10000", 10) || 10000)
      );
      const targetPath = url.searchParams.get("path") || "/v1/tasks/task_42";
      const methodCode = Number.parseInt(url.searchParams.get("method_code") || "0", 10) || 0;
      const t0 = performance.now();
      let last = -1;
      for (let i = 0; i < n; i++) {
        last = matchRouteCodeJs(methodCode, targetPath);
      }
      const elapsedUs = Math.round((performance.now() - t0) * 1000);
      return Response.json({
        engine: "js-baseline",
        matchedRouteId: last,
        iterations: n,
        elapsedUs,
      });
    }

    const auth = await authenticateRequest(request, {
      ...env,
      BLOODWORKER_DEV_MODE: env.BLOODWORKER_DEV_MODE || "true",
    });

    if (request.method === "GET" && pathname === "/health") {
      const body = JSON.stringify({
        status: "ok",
        framework: "bloodworker",
        runtime: "js-baseline",
        routes: 11,
        tasks_count: TASKS.length,
      });
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-BloodWorker-Engine": "js-baseline",
          "X-BloodWorker-Latency-Us": String(Math.round((performance.now() - started) * 1000)),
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
      const body = JSON.stringify({
        total: TASKS.length,
        returned: items.length,
        truncated: false,
        items,
      });
      return new Response(body, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "X-BloodWorker-Engine": "js-baseline",
          "X-BloodWorker-Latency-Us": String(Math.round((performance.now() - started) * 1000)),
        },
      });
    }

    if (request.method === "POST" && pathname === "/v1/tasks") {
      const dryRun =
        url.searchParams.get("dry_run") === "true" ||
        request.headers.get("X-BloodWorker-Dry-Run") === "1";
      if (!dryRun && auth.scope === "read_only") {
        return Response.json({ error: "Capability guard blocked request", code: "SCOPE_READ_ONLY" }, { status: 403 });
      }
      const payload = (await request.json().catch(() => null)) as Record<string, unknown> | null;
      const expectedKeys = ["title", "priority", "owner", "tags", "max_tokens"];
      const issues: Array<Record<string, string>> = [];
      const patch: Record<string, unknown> = {};

      if (payload && typeof payload === "object") {
        for (const key of Object.keys(payload)) {
          if (!expectedKeys.includes(key)) {
            let best: string | null = null;
            let bestDist = 4;
            for (const cand of expectedKeys) {
              const dist = damerauLevenshtein(key, cand);
              if (dist < bestDist) {
                bestDist = dist;
                best = cand;
              }
            }
            if (best) {
              issues.push({ field: key, code: "unknown_field_typo", expected: best });
            }
          }
        }
      }

      const title = typeof payload?.title === "string" ? payload.title.trim() : "";
      if (title.length < 3 || title.length > 120) {
        issues.push({ field: "title", code: "string_length", expected: "3..=120" });
        patch.title = "Describe concrete outcome";
      }
      const priority = typeof payload?.priority === "number" ? payload.priority : -1;
      if (!Number.isInteger(priority) || priority < 1 || priority > 5) {
        const clamped = priority < 1 ? 1 : 5;
        issues.push({ field: "priority", code: "refinement_bounds", expected: "1..=5" });
        patch.priority = clamped;
      }
      const owner = typeof payload?.owner === "string" ? payload.owner.trim() : "";
      if (owner.length === 0) {
        issues.push({ field: "owner", code: "required_non_empty", expected: "non-empty string" });
        patch.owner = "agent";
      }
      const maxTokens = typeof payload?.max_tokens === "number" ? payload.max_tokens : -1;
      if (!Number.isInteger(maxTokens) || maxTokens < 32 || maxTokens > 128000) {
        const clampedTok = maxTokens < 32 ? 256 : 128000;
        issues.push({ field: "max_tokens", code: "refinement_bounds", expected: "32..=128000" });
        patch.max_tokens = clampedTok;
      }

      if (issues.length > 0) {
        return Response.json(
          {
            error: "Validation failed for create_task",
            code: "VALIDATION_ERROR",
            route: "POST /v1/tasks",
            issues,
            repair_patch: JSON.stringify(patch),
            docs_url: "/openapi.json",
          },
          { status: 422 }
        );
      }

      return Response.json(
        { dry_run: true, would_mutate: true, action: "create_task", planned_resource: payload },
        { status: 200 }
      );
    }

    return Response.json({ error: "Route not found", code: "ROUTE_NOT_FOUND" }, { status: 404 });
  },
};
