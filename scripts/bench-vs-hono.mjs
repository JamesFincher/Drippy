#!/usr/bin/env node
/**
 * Reproducible apples-to-apples stateless benchmark:
 * BloodWorker v0.2.0 (Blood WASM register-ABI) vs. Hono 5.0.6 on Cloudflare workerd.
 *
 * Installs hono@5.0.6 inside an isolated temporary directory (keeping BloodWorker's repo
 * zero-dependency), boots both Workers on workerd, verifies Response(subarray) copy safety,
 * and measures:
 *   1. Pure route matching (1,000,000 matches x 3 trials)
 *   2. Framework dispatch CPU (reusable Request -> Response, 3 trials)
 *   3. Full new Request -> fetch() -> await res.arrayBuffer() (3 trials)
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

const HONO_PORT = Number(process.env.HONO_BENCH_PORT || 18831);
const BLOODWORKER_PORT = Number(process.env.BLOODWORKER_BENCH_PORT || 18832);
const HONO_VERSION = process.env.HONO_VERSION || "5.0.6";

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bloodworker-vs-hono-"));
const persistHono = path.join(workDir, "persist-hono");
const persistBw = path.join(workDir, "persist-bw");
fs.mkdirSync(persistHono, { recursive: true });
fs.mkdirSync(persistBw, { recursive: true });

fs.writeFileSync(
  path.join(workDir, "package.json"),
  JSON.stringify({ name: "bloodworker-hono-bench", private: true, type: "module" })
);
execFileSync("npm", ["install", "--silent", `hono@${HONO_VERSION}`], {
  cwd: workDir,
  stdio: "inherit",
});

const honoWorkerSource = `import { Hono } from "hono";

interface TaskItem {
  id: string;
  title: string;
  priority: number;
  status: string;
  owner: string;
  tags: string[];
  max_tokens: number;
}

function makeTasks(count: number): TaskItem[] {
  const out: TaskItem[] = [];
  for (let i = 1; i <= count; i++) {
    out.push({
      id: \`task_\${i}\`,
      title: \`Verify zero-alloc Blood WASM edge pipeline item \${i}\`,
      priority: ((i - 1) % 5) + 1,
      status: i % 3 === 0 ? "done" : i % 2 === 0 ? "in_progress" : "open",
      owner: i % 2 === 0 ? "codex" : "gemini",
      tags: ["blood", "wasm", "cloudflare", \`batch_\${i % 4}\`],
      max_tokens: 512 + (i % 8) * 256,
    });
  }
  return out;
}

const TASKS = makeTasks(50);

const OPENAPI_OBJ = {
  openapi: "3.1.0",
  info: {
    title: "Hono Edge API",
    version: "${HONO_VERSION}",
    description: "Idiomatic Hono ${HONO_VERSION} edge API with identical 11 routes and JSON schemas.",
  },
  paths: Object.fromEntries(
    [
      ["/health", "get", "health", "Health check"],
      ["/openapi.json", "get", "openapi", "OpenAPI 3.1 spec"],
      ["/llms.txt", "get", "llms_txt", "LLMs discovery manifest"],
      ["/.well-known/agent.json", "get", "agent_card", "Agent discovery card"],
      ["/mcp", "post", "mcp_rpc", "MCP JSON-RPC 2.0 endpoint"],
      ["/v1/tasks", "get", "list_tasks", "List tasks with field projection"],
      ["/v1/tasks", "post", "create_task", "Create task with refinement validation"],
      ["/v1/tasks/{task_id}", "get", "get_task", "Get single task by ID"],
      ["/v1/tasks/{task_id}", "patch", "patch_task", "Patch task"],
      ["/v1/tasks/{task_id}", "delete", "delete_task", "Delete task"],
      ["/v1/agents/execute", "post", "agent_execute", "Execute approval-gated agent action"],
    ].reduce((acc, [p, m, op, summary]) => {
      const entry = acc.get(p) || {};
      entry[m] = {
        operationId: op,
        summary,
        description: \`Route \${m.toUpperCase()} \${p} with structured validation and JSON response.\`,
        requestBody:
          m === "post" || m === "patch"
            ? {
                required: true,
                content: {
                  "application/json": {
                    schema: {
                      type: "object",
                      required: ["title", "priority", "owner", "tags", "max_tokens"],
                      properties: {
                        title: { type: "string", minLength: 3, maxLength: 120 },
                        priority: { type: "integer", minimum: 1, maximum: 5 },
                        owner: { type: "string", minLength: 1 },
                        tags: { type: "array", items: { type: "string" } },
                        max_tokens: { type: "integer", minimum: 32, maximum: 128000 },
                      },
                    },
                  },
                },
              }
            : undefined,
        responses: {
          "200": { description: "Success" },
          "422": { description: "Self-healing validation error with repair_patch" },
        },
      };
      acc.set(p, entry);
      return acc;
    }, new Map<string, Record<string, unknown>>())
  ),
};

const app = new Hono();

app.get("/health", (c) =>
  c.json({
    status: "ok",
    framework: "hono",
    version: "${HONO_VERSION}",
    runtime: "cloudflare-workers-hono",
    routes: 11,
    tasks_count: TASKS.length,
    discovery: {
      openapi: "/openapi.json",
      llms: "/llms.txt",
      agent_card: "/.well-known/agent.json",
      mcp: "/mcp",
      docs: "/docs",
    },
  })
);
app.get("/openapi.json", (c) => c.json(OPENAPI_OBJ));
const PRE_SERIALIZED_OPENAPI = new TextEncoder().encode(JSON.stringify(OPENAPI_OBJ));
const PRE_SERIALIZED_HDR = new Headers([["content-type", "application/json; charset=utf-8"]]);
app.get("/openapi-cached.json", () => new Response(PRE_SERIALIZED_OPENAPI, { status: 200, headers: PRE_SERIALIZED_HDR }));
app.get("/llms.txt", (c) => c.text("# Hono Benchmark API\\n"));
app.get("/.well-known/agent.json", (c) => c.json({ name: "Hono", version: "${HONO_VERSION}" }));
app.post("/mcp", (c) => c.json({ jsonrpc: "2.0", result: {} }));

function projectTask(t: TaskItem, fieldsParam: string | undefined): Record<string, unknown> {
  if (!fieldsParam) return t as unknown as Record<string, unknown>;
  const wanted = fieldsParam.split(",").map((s) => s.trim()).filter(Boolean);
  if (wanted.length === 0) return t as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const f of wanted) {
    if (f in t) out[f] = t[f as keyof TaskItem];
  }
  return out;
}

app.get("/v1/tasks", (c) => {
  const fields = c.req.query("fields");
  const items = fields ? TASKS.map((t) => projectTask(t, fields)) : TASKS;
  return c.json({ total: TASKS.length, returned: items.length, truncated: false, items });
});

app.get("/v1/tasks/:task_id", (c) => {
  const id = c.req.param("task_id");
  const task = TASKS.find((t) => t.id === id);
  if (!task) return c.json({ error: "Task not found", code: "TASK_NOT_FOUND" }, 404);
  return c.json(projectTask(task, c.req.query("fields")));
});

app.post("/v1/tasks", async (c) => {
  const body = (await c.req.json()) as Partial<TaskItem>;
  const issues: Array<Record<string, string>> = [];
  const patch: Record<string, unknown> = {};
  const title = typeof body.title === "string" ? body.title.trim() : "";
  if (title.length < 3 || title.length > 120) {
    issues.push({ field: "title", code: "string_length", message: "title length must be 3..=120" });
    patch.title = "Describe concrete outcome";
  }
  const priority = body.priority;
  if (typeof priority !== "number" || !Number.isInteger(priority) || priority < 1 || priority > 5) {
    issues.push({ field: "priority", code: "refinement_bounds", message: "priority must be 1..=5" });
    patch.priority = typeof priority === "number" && priority < 1 ? 1 : 5;
  }
  const owner = typeof body.owner === "string" ? body.owner.trim() : "";
  if (owner.length === 0) {
    issues.push({ field: "owner", code: "required_non_empty", message: "owner required" });
    patch.owner = "agent";
  }
  const maxTokens = body.max_tokens;
  if (typeof maxTokens !== "number" || !Number.isInteger(maxTokens) || maxTokens < 32 || maxTokens > 128000) {
    issues.push({ field: "max_tokens", code: "refinement_bounds", message: "max_tokens must be 32..=128000" });
    patch.max_tokens = typeof maxTokens === "number" && maxTokens < 32 ? 256 : 128000;
  }
  if (issues.length > 0) {
    return c.json({ error: "Validation failed for create_task", code: "VALIDATION_ERROR", route: "POST /v1/tasks", issues, repair_patch: JSON.stringify(patch) }, 422);
  }
  if (c.req.query("dry_run") === "true" || c.req.query("dry_run") === "1") {
    return c.json({ dry_run: true, would_mutate: true, action: "create_task", planned_resource: { id: "task_51", title, priority, status: "open", owner, tags: Array.isArray(body.tags) ? body.tags : [], max_tokens: maxTokens }, side_effects: ["insert task_51"] });
  }
  return c.json({ id: "task_51", title, priority, status: "open", owner }, 201);
});

app.patch("/v1/tasks/:task_id", (c) => c.json({ id: c.req.param("task_id"), status: "updated" }));
app.delete("/v1/tasks/:task_id", (c) => c.json({ deleted: true, id: c.req.param("task_id") }));
app.post("/v1/agents/execute", (c) => c.json({ executed: true }));

app.get("/_bench/router", (c) => {
  const n = Math.min(2_000_000, Math.max(1, Number(c.req.query("n") || 1_000_000)));
  const targetPath = c.req.query("path") || "/v1/tasks/task_42";
  for (let i = 0; i < 1000; i++) app.router.match("GET", targetPath);
  const t0 = performance.now();
  let matched = 0;
  for (let i = 0; i < n; i++) {
    if (app.router.match("GET", targetPath)[0].length > 0) matched++;
  }
  const elapsedMs = performance.now() - t0;
  return c.json({ engine: "hono-${HONO_VERSION}", router: app.router.name, iterations: n, matched, nsPerMatch: Number(((elapsedMs * 1e6) / n).toFixed(2)) });
});

app.get("/_bench/dispatch", async (c) => {
  const n = Math.min(100_000, Math.max(1, Number(c.req.query("n") || 20_000)));
  const method = (c.req.query("m") || "GET").toUpperCase();
  const targetPath = c.req.query("p") || "/health";
  const bodyStr = c.req.query("b") || "";
  const expectedStatus = Number(c.req.query("es") || 0);
  const url = \`http://127.0.0.1\${targetPath}\`;
  const isPost = method === "POST";
  const sharedGetReq = new Request(url, { method: "GET" });
  for (let i = 0; i < 300; i++) {
    const wRes = await app.fetch(isPost ? new Request(url, { method, headers: { "Content-Type": "application/json" }, body: bodyStr }) : sharedGetReq);
    if (expectedStatus > 0 && wRes.status !== expectedStatus) {
      return c.json({ error: "warmup_status_mismatch", got: wRes.status, expected: expectedStatus }, 500);
    }
  }
  let lastStatus = 0;
  let statusMismatches = 0;
  const t0 = performance.now();
  for (let i = 0; i < n; i++) {
    const res = await app.fetch(isPost ? new Request(url, { method, headers: { "Content-Type": "application/json" }, body: bodyStr }) : sharedGetReq);
    lastStatus = res.status;
    if (expectedStatus > 0 && res.status !== expectedStatus) statusMismatches++;
  }
  const elapsedMs = performance.now() - t0;
  if (statusMismatches > 0) {
    return c.json({ error: "sample_status_mismatch", statusMismatches, lastStatus, expected: expectedStatus }, 500);
  }
  return c.json({ engine: "hono-${HONO_VERSION}", status: lastStatus, verifiedSamples: n, nsPerReq: Number(((elapsedMs * 1e6) / n).toFixed(1)) });
});

app.get("/_bench/fetch", async (c) => {
  const n = Math.min(100_000, Math.max(1, Number(c.req.query("n") || 10_000)));
  const method = (c.req.query("m") || "GET").toUpperCase();
  const targetPath = c.req.query("p") || "/health";
  const bodyStr = c.req.query("b") || "";
  const expectedStatus = Number(c.req.query("es") || 0);
  const url = \`http://127.0.0.1\${targetPath}\`;
  const isPost = method === "POST";
  for (let i = 0; i < 200; i++) {
    const res = await app.fetch(isPost ? new Request(url, { method, headers: { "Content-Type": "application/json" }, body: bodyStr }) : new Request(url, { method }));
    if (expectedStatus > 0 && res.status !== expectedStatus) {
      return c.json({ error: "warmup_status_mismatch", got: res.status, expected: expectedStatus }, 500);
    }
    await res.arrayBuffer();
  }
  let lastStatus = 0;
  let lastBytes = 0;
  let statusMismatches = 0;
  const t0 = performance.now();
  for (let i = 0; i < n; i++) {
    const res = await app.fetch(isPost ? new Request(url, { method, headers: { "Content-Type": "application/json" }, body: bodyStr }) : new Request(url, { method }));
    const buf = await res.arrayBuffer();
    lastStatus = res.status;
    lastBytes = buf.byteLength;
    if (expectedStatus > 0 && (res.status !== expectedStatus || buf.byteLength === 0)) statusMismatches++;
  }
  const elapsedMs = performance.now() - t0;
  if (statusMismatches > 0) {
    return c.json({ error: "sample_status_mismatch", statusMismatches, lastStatus, expected: expectedStatus }, 500);
  }
  return c.json({ engine: "hono-${HONO_VERSION}", status: lastStatus, verifiedSamples: n, bodyBytes: lastBytes, nsPerReq: Number(((elapsedMs * 1e6) / n).toFixed(1)) });
});

export default app;
`;

const bloodworkerWorkerSource = `import bwWasm from ${JSON.stringify(path.join(rootDir, "worker/dist/bloodworker.wasm"))};
import {
  BwWasmKernel,
  encodeTasksBinary,
  methodToCode,
  type TaskItem,
} from ${JSON.stringify(path.join(rootDir, "runtime/worker/wasm-bridge-core"))};

function makeTasks(count: number): TaskItem[] {
  const out: TaskItem[] = [];
  for (let i = 1; i <= count; i++) {
    out.push({
      id: \`task_\${i}\`,
      title: \`Verify zero-alloc Blood WASM edge pipeline item \${i}\`,
      priority: ((i - 1) % 5) + 1,
      status: i % 3 === 0 ? "done" : i % 2 === 0 ? "in_progress" : "open",
      owner: i % 2 === 0 ? "codex" : "gemini",
      tags: ["blood", "wasm", "cloudflare", \`batch_\${i % 4}\`],
      max_tokens: 512 + (i % 8) * 256,
    });
  }
  return out;
}

const TASKS = makeTasks(50);
let cachedKernel: BwWasmKernel | null = null;
const EMPTY_BYTES = new Uint8Array(0);
const JSON_HDR = new Headers([["content-type", "application/json; charset=utf-8"]]);
const INIT_200_JSON: ResponseInit = { status: 200, headers: JSON_HDR };
const INIT_422_JSON: ResponseInit = { status: 422, headers: JSON_HDR };
const INIT_404_JSON: ResponseInit = { status: 404, headers: JSON_HDR };

function getKernel(): BwWasmKernel {
  if (!cachedKernel) {
    cachedKernel = new BwWasmKernel(bwWasm);
    const bin = encodeTasksBinary(TASKS);
    if (!bin) throw new Error("Failed to encode benchmark tasks");
    cachedKernel.syncTasksBinary(bin, TASKS.length);
  }
  return cachedKernel;
}

function getQueryParamFast(query: string, key: string): string | null {
  if (!query) return null;
  if (query.indexOf("%") >= 0 || query.indexOf("+") >= 0) {
    return new URLSearchParams(query).get(key);
  }
  const keyLen = key.length;
  let start = 0;
  while (start <= query.length) {
    const amp = query.indexOf("&", start);
    const end = amp < 0 ? query.length : amp;
    if (query.startsWith(key, start)) {
      const nextIdx = start + keyLen;
      if (nextIdx === end) return "";
      if (query.charCodeAt(nextIdx) === 61) return query.slice(nextIdx + 1, end);
    }
    if (amp < 0) break;
    start = amp + 1;
  }
  return null;
}

function handleBwStateless(request: Request): Response | Promise<Response> {
  const method = request.method;
  const rawUrl = request.url;
  const schemeEnd = rawUrl.indexOf("://");
  const pathStart = rawUrl.indexOf("/", schemeEnd >= 0 ? schemeEnd + 3 : 0);
  const qIdx = pathStart >= 0 ? rawUrl.indexOf("?", pathStart) : -1;
  const pathname = pathStart < 0 ? "/" : qIdx < 0 ? rawUrl.slice(pathStart) : rawUrl.slice(pathStart, qIdx);
  const query = qIdx < 0 ? "" : rawUrl.slice(qIdx + 1);
  const kernel = getKernel();

  if (method === "GET") {
    if (pathname === "/openapi.json" || pathname === "/openapi-cached.json") {
      return new Response(kernel.openapiBytes(), INIT_200_JSON);
    }
    let fields = "";
    if (query.length > 0) {
      if (query.startsWith("fields=") && query.indexOf("%") < 0 && query.indexOf("+") < 0) {
        const amp = query.indexOf("&", 7);
        fields = amp < 0 ? query.slice(7) : query.slice(7, amp);
      } else {
        fields = getQueryParamFast(query, "fields") || "";
      }
    }
    const raw = kernel.fastDispatchRaw(0, 1, 0, false, false, 0, 1_000_000, 51, pathname, fields, EMPTY_BYTES);
    if (raw !== null) {
      const init = raw.status === 200 ? INIT_200_JSON : raw.status === 404 ? INIT_404_JSON : { status: raw.status, headers: JSON_HDR };
      return new Response(raw.mem.subarray(raw.bodyStart, raw.bodyStart + raw.bodyLen), init);
    }
    return new Response('{"error":"Not Found"}', INIT_404_JSON);
  }

  return request.arrayBuffer().then((buf) => {
    const dryParam = query.length === 0 ? null : getQueryParamFast(query, "dry_run");
    const raw = kernel.fastDispatchRaw(methodToCode(method), 1, 0, dryParam === "true" || dryParam === "1", false, 0, 1_000_000, 51, pathname, "", new Uint8Array(buf));
    if (raw !== null) {
      const init = raw.status === 200 ? INIT_200_JSON : raw.status === 422 ? INIT_422_JSON : { status: raw.status, headers: JSON_HDR };
      return new Response(raw.mem.subarray(raw.bodyStart, raw.bodyStart + raw.bodyLen), init);
    }
    return new Response('{"error":"Fallback"}', { status: 500, headers: JSON_HDR });
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    const rawUrl = request.url;
    const schemeEnd = rawUrl.indexOf("://");
    const pathStart = rawUrl.indexOf("/", schemeEnd >= 0 ? schemeEnd + 3 : 0);
    const qIdx = pathStart >= 0 ? rawUrl.indexOf("?", pathStart) : -1;
    const pathname = pathStart < 0 ? "/" : qIdx < 0 ? rawUrl.slice(pathStart) : rawUrl.slice(pathStart, qIdx);
    const query = qIdx < 0 ? "" : rawUrl.slice(qIdx + 1);

    if (request.method === "GET" && pathname === "/_bench/verify-copy-safety") {
      const r1 = await handleBwStateless(new Request("http://127.0.0.1/v1/tasks/task_1"));
      const r2 = await handleBwStateless(new Request("http://127.0.0.1/v1/tasks/task_42"));
      const [b1, b2] = await Promise.all([r1.json(), r2.json()]);
      return Response.json({ safe: (b1 as TaskItem).id === "task_1" && (b2 as TaskItem).id === "task_42" });
    }

    if (request.method === "GET" && pathname === "/_bench/router") {
      const n = Math.min(2_000_000, Math.max(1, Number(getQueryParamFast(query, "n") || 1_000_000)));
      const targetPath = getQueryParamFast(query, "path") || "/v1/tasks/task_42";
      const batched = (getQueryParamFast(query, "mode") || "in-wasm-batch") !== "js-per-call";
      getKernel().benchRouteMatch(0, targetPath, 1000, batched);
      const t0 = performance.now();
      const res = getKernel().benchRouteMatch(0, targetPath, n, batched);
      const elapsedMs = performance.now() - t0;
      return Response.json({ matchedRouteId: res.matchedRouteId, nsPerMatch: Number(((elapsedMs * 1e6) / n).toFixed(2)) });
    }

    if (request.method === "GET" && pathname === "/_bench/dispatch") {
      const n = Math.min(100_000, Math.max(1, Number(getQueryParamFast(query, "n") || 20_000)));
      const method = (getQueryParamFast(query, "m") || "GET").toUpperCase();
      const targetPath = getQueryParamFast(query, "p") || "/health";
      const bodyStr = getQueryParamFast(query, "b") || "";
      const expectedStatus = Number(getQueryParamFast(query, "es") || 0);
      const url = \`http://127.0.0.1\${targetPath}\`;
      const isPost = method === "POST";
      const sharedGetReq = new Request(url, { method: "GET" });
      for (let i = 0; i < 300; i++) {
        const wRes = await handleBwStateless(isPost ? new Request(url, { method, headers: { "Content-Type": "application/json" }, body: bodyStr }) : sharedGetReq);
        if (expectedStatus > 0 && wRes.status !== expectedStatus) {
          return Response.json({ error: "warmup_status_mismatch", got: wRes.status, expected: expectedStatus }, { status: 500 });
        }
      }
      let lastStatus = 0;
      let statusMismatches = 0;
      const t0 = performance.now();
      for (let i = 0; i < n; i++) {
        const res = await handleBwStateless(isPost ? new Request(url, { method, headers: { "Content-Type": "application/json" }, body: bodyStr }) : sharedGetReq);
        lastStatus = res.status;
        if (expectedStatus > 0 && res.status !== expectedStatus) statusMismatches++;
      }
      const elapsedMs = performance.now() - t0;
      if (statusMismatches > 0) {
        return Response.json({ error: "sample_status_mismatch", statusMismatches, lastStatus, expected: expectedStatus }, { status: 500 });
      }
      return Response.json({ status: lastStatus, verifiedSamples: n, nsPerReq: Number(((elapsedMs * 1e6) / n).toFixed(1)) });
    }

    if (request.method === "GET" && pathname === "/_bench/fetch") {
      const n = Math.min(100_000, Math.max(1, Number(getQueryParamFast(query, "n") || 10_000)));
      const method = (getQueryParamFast(query, "m") || "GET").toUpperCase();
      const targetPath = getQueryParamFast(query, "p") || "/health";
      const bodyStr = getQueryParamFast(query, "b") || "";
      const expectedStatus = Number(getQueryParamFast(query, "es") || 0);
      const url = \`http://127.0.0.1\${targetPath}\`;
      const isPost = method === "POST";
      for (let i = 0; i < 200; i++) {
        const res = await handleBwStateless(isPost ? new Request(url, { method, headers: { "Content-Type": "application/json" }, body: bodyStr }) : new Request(url, { method }));
        if (expectedStatus > 0 && res.status !== expectedStatus) {
          return Response.json({ error: "warmup_status_mismatch", got: res.status, expected: expectedStatus }, { status: 500 });
        }
        await res.arrayBuffer();
      }
      let lastStatus = 0;
      let lastBytes = 0;
      let statusMismatches = 0;
      const t0 = performance.now();
      for (let i = 0; i < n; i++) {
        const res = await handleBwStateless(isPost ? new Request(url, { method, headers: { "Content-Type": "application/json" }, body: bodyStr }) : new Request(url, { method }));
        const buf = await res.arrayBuffer();
        lastStatus = res.status;
        lastBytes = buf.byteLength;
        if (expectedStatus > 0 && (res.status !== expectedStatus || buf.byteLength === 0)) statusMismatches++;
      }
      const elapsedMs = performance.now() - t0;
      if (statusMismatches > 0) {
        return Response.json({ error: "sample_status_mismatch", statusMismatches, lastStatus, expected: expectedStatus }, { status: 500 });
      }
      return Response.json({ status: lastStatus, verifiedSamples: n, bodyBytes: lastBytes, nsPerReq: Number(((elapsedMs * 1e6) / n).toFixed(1)) });
    }

    return handleBwStateless(request);
  },
};
`;

fs.writeFileSync(path.join(workDir, "hono-worker.ts"), honoWorkerSource);
fs.writeFileSync(
  path.join(workDir, "wrangler.hono.toml"),
  'name = "hono-bench"\nmain = "hono-worker.ts"\ncompatibility_date = "2025-12-01"\n'
);
fs.writeFileSync(path.join(workDir, "bloodworker-stateless-worker.ts"), bloodworkerWorkerSource);
fs.writeFileSync(
  path.join(workDir, "wrangler.bw.toml"),
  'name = "bloodworker-stateless-bench"\nmain = "bloodworker-stateless-worker.ts"\ncompatibility_date = "2025-12-01"\n\n[[rules]]\ntype = "CompiledWasm"\nglobs = ["**/*.wasm"]\nfallthrough = true\n'
);

function startWrangler(configFile, port, persistDir) {
  return spawn(
    "wrangler",
    ["dev", "-c", configFile, "--port", String(port), "--ip", "127.0.0.1", "--inspector-port", "0", "--persist-to", persistDir],
    { cwd: workDir, stdio: ["ignore", "pipe", "pipe"] }
  );
}

async function waitReady(url, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { if ((await fetch(url)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const med = (arr) => [...arr].sort((a, b) => a - b)[Math.floor(arr.length / 2)];
const hono = startWrangler("wrangler.hono.toml", HONO_PORT, persistHono);
const bloodworker = startWrangler("wrangler.bw.toml", BLOODWORKER_PORT, persistBw);

try {
  await Promise.all([
    waitReady(`http://127.0.0.1:${HONO_PORT}/health`),
    waitReady(`http://127.0.0.1:${BLOODWORKER_PORT}/health`),
  ]);

  const copyCheck = await (await fetch(`http://127.0.0.1:${BLOODWORKER_PORT}/_bench/verify-copy-safety`)).json();
  assert.equal(copyCheck.safe, true);

  const routerIters = 1_000_000;
  const rH = [], rDb = [], rDp = [];
  for (let i = 0; i < 3; i++) {
    rH.push((await (await fetch(`http://127.0.0.1:${HONO_PORT}/_bench/router?n=${routerIters}&path=/v1/tasks/task_42`)).json()).nsPerMatch);
    rDb.push((await (await fetch(`http://127.0.0.1:${BLOODWORKER_PORT}/_bench/router?n=${routerIters}&path=/v1/tasks/task_42&mode=in-wasm-batch`)).json()).nsPerMatch);
    rDp.push((await (await fetch(`http://127.0.0.1:${BLOODWORKER_PORT}/_bench/router?n=${routerIters}&path=/v1/tasks/task_42&mode=js-per-call`)).json()).nsPerMatch);
  }

  const scenarios = [
    { name: "GET /health", m: "GET", p: "/health", b: "", expectedStatus: 200, nDisp: 30000, nFetch: 10000 },
    { name: "GET /v1/tasks (50 items, identical 9,567 B dynamic JSON)", m: "GET", p: "/v1/tasks", b: "", expectedStatus: 200, nDisp: 10000, nFetch: 5000, assertExactBody: true },
    { name: "GET /v1/tasks?fields=id,title (50 items, identical 3,936 B dynamic projection)", m: "GET", p: "/v1/tasks?fields=id,title", b: "", expectedStatus: 200, nDisp: 15000, nFetch: 8000, assertExactBody: true },
    { name: "GET /v1/tasks/task_42 (50-item lookup + param, identical 187 B)", m: "GET", p: "/v1/tasks/task_42", b: "", expectedStatus: 200, nDisp: 30000, nFetch: 10000, assertExactBody: true },
    { name: "GET /openapi.json (BloodWorker cached WASM bytes vs idiomatic Hono c.json)", m: "GET", p: "/openapi.json", b: "", expectedStatus: 200, nDisp: 20000, nFetch: 10000 },
    { name: "GET /openapi-cached.json (both pre-serialized cached Uint8Array)", m: "GET", p: "/openapi-cached.json", b: "", expectedStatus: 200, nDisp: 20000, nFetch: 10000 },
    { name: "POST /v1/tasks (422 self-healing + repair_patch)", m: "POST", p: "/v1/tasks", b: JSON.stringify({ title: "x", priority: 99, owner: "", tags: [], max_tokens: 4 }), expectedStatus: 422, nDisp: 10000, nFetch: 8000 },
    { name: "POST /v1/tasks?dry_run=true (identical 243 B JSON)", m: "POST", p: "/v1/tasks?dry_run=true", b: JSON.stringify({ title: "Benchmark dry-run task", priority: 2, owner: "gemini", tags: ["bench"], max_tokens: 1024 }), expectedStatus: 200, nDisp: 10000, nFetch: 8000, assertExactBody: true },
  ];

  // Verify exact byte-for-byte JSON body equivalence on dynamic endpoints and semantic JSON structure on /health & 422 before timing
  for (const sc of scenarios) {
    const opts = sc.m === "POST" ? { method: "POST", headers: { "Content-Type": "application/json" }, body: sc.b } : { method: "GET" };
    const [hRes, dRes] = await Promise.all([
      fetch(`http://127.0.0.1:${HONO_PORT}${sc.p}`, opts),
      fetch(`http://127.0.0.1:${BLOODWORKER_PORT}${sc.p}`, opts),
    ]);
    assert.equal(hRes.status, sc.expectedStatus, `Hono status mismatch on ${sc.name}`);
    assert.equal(dRes.status, sc.expectedStatus, `BloodWorker status mismatch on ${sc.name}`);
    const [hJson, dJson] = await Promise.all([hRes.json(), dRes.json()]);
    if (sc.assertExactBody) {
      assert.deepEqual(dJson, hJson, `Response JSON mismatch on ${sc.name}`);
    } else if (sc.p === "/health") {
      assert.equal(hJson.status, "ok");
      assert.equal(dJson.status, "ok");
    } else if (sc.expectedStatus === 422) {
      // Note: BloodWorker fast_path.blood additionally performs unknown-key / tags validation and emits richer diagnostic metadata alongside repair_patch
      assert.equal(hJson.code, "VALIDATION_ERROR");
      assert.equal(dJson.code, "VALIDATION_ERROR");
      assert.ok(Array.isArray(hJson.issues) && hJson.issues.length >= 4);
      assert.ok(Array.isArray(dJson.issues) && dJson.issues.length >= 4);
      assert.equal(typeof hJson.repair_patch, "string");
      assert.equal(typeof dJson.repair_patch, "string");
    }
  }

  const frameworkDispatchCpu = [];
  const fullFetchWithBodyDrain = [];
  for (const sc of scenarios) {
    const qsDisp = `n=${sc.nDisp}&m=${encodeURIComponent(sc.m)}&p=${encodeURIComponent(sc.p)}&b=${encodeURIComponent(sc.b)}&es=${sc.expectedStatus}`;
    const qsFetch = `n=${sc.nFetch}&m=${encodeURIComponent(sc.m)}&p=${encodeURIComponent(sc.p)}&b=${encodeURIComponent(sc.b)}&es=${sc.expectedStatus}`;
    const hD = [], dD = [], hF = [], dF = [];
    for (let t = 0; t < 3; t++) {
      const a = await (await fetch(`http://127.0.0.1:${HONO_PORT}/_bench/dispatch?${qsDisp}`)).json();
      const b = await (await fetch(`http://127.0.0.1:${BLOODWORKER_PORT}/_bench/dispatch?${qsDisp}`)).json();
      assert.equal(a.status, sc.expectedStatus);
      assert.equal(b.status, sc.expectedStatus);
      assert.equal(a.verifiedSamples, sc.nDisp);
      assert.equal(b.verifiedSamples, sc.nDisp);
      hD.push(a.nsPerReq);
      dD.push(b.nsPerReq);

      const c = await (await fetch(`http://127.0.0.1:${HONO_PORT}/_bench/fetch?${qsFetch}`)).json();
      const d = await (await fetch(`http://127.0.0.1:${BLOODWORKER_PORT}/_bench/fetch?${qsFetch}`)).json();
      assert.equal(c.status, sc.expectedStatus);
      assert.equal(d.status, sc.expectedStatus);
      assert.equal(c.verifiedSamples, sc.nFetch);
      assert.equal(d.verifiedSamples, sc.nFetch);
      hF.push(c.nsPerReq);
      dF.push(d.nsPerReq);
    }
    const hm = med(hD), dm = med(dD);
    frameworkDispatchCpu.push({ scenario: sc.name, honoNsPerReq: hm, bloodworkerNsPerReq: dm, speedupX: Number((hm / dm).toFixed(2)), pctFaster: Number((((hm - dm) / hm) * 100).toFixed(1)) });
    const hfm = med(hF), dfm = med(dF);
    fullFetchWithBodyDrain.push({ scenario: sc.name, honoNsPerReq: hfm, bloodworkerNsPerReq: dfm, speedupX: Number((hfm / dfm).toFixed(2)), pctFaster: Number((((hfm - dfm) / hfm) * 100).toFixed(1)) });
  }

  const hR = med(rH), dRb = med(rDb), dRp = med(rDp);
  console.log(JSON.stringify({
    honoVersion: HONO_VERSION,
    copySafetyVerified: copyCheck,
    router1M: {
      honoNsPerMatch: hR,
      bloodworkerInWasmBatchNsPerMatch: dRb,
      bloodworkerJsPerCallNsPerMatch: dRp,
      batchSpeedupVsHonoX: Number((hR / dRb).toFixed(2)),
      perCallSpeedupVsHonoX: Number((hR / dRp).toFixed(2)),
    },
    frameworkDispatchCpu,
    fullFetchWithBodyDrain,
  }, null, 2));
} finally {
  hono.kill("SIGTERM");
  bloodworker.kill("SIGTERM");
  fs.rmSync(workDir, { recursive: true, force: true });
}
