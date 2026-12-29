import drippyWasm from "../dist/drippy.wasm";
import {
  authenticateRequest,
  handleRealtimeTicketRoute,
  isLocalDevAllowed,
  sha256Hex,
  verifyApprovalTokenDetailed,
  type AuthEnv,
} from "../../runtime/worker/auth";
import { handleRoomRoute, DrippyRoomDO, type PubSubEnv } from "../../runtime/worker/cf-pubsub";
import { handleStateRoute, DrippyStateDO, type StateEnv } from "../../runtime/worker/cf-state";
import {
  CORS_BASE,
  getQueryParamFast,
  hasUnsafePath,
  isDryRunMonotonic,
  normalizePath,
  parseBoolParam,
  parseNonNegInt,
  SEC_HEADERS,
  splitUrlFast,
} from "../../runtime/worker/http";
import { handleShardMutationRoute, type MutationEnv } from "../../runtime/worker/mutations-router";
import { DrippyShardDO, registerShardWasm } from "../../runtime/worker/shard-do";
import {
  DrippyWasmKernel,
  encodeTasksBinary,
  formatToCode,
  methodToCode,
  scopeToCode,
  type TaskItem,
} from "../../runtime/worker/wasm-bridge-core";
import { renderDocsHtml } from "../../runtime/worker/docs-ui";
import { DrippyLedgerDO, type DoDispatchReply } from "./ledger-do";
import { normalizeMcpRequest } from "./mcp-normalizer";
import { handleSiteRoute } from "./site";

registerShardWasm(drippyWasm);

export { DrippyLedgerDO, DrippyShardDO, DrippyStateDO, DrippyRoomDO };

export interface Env extends AuthEnv, MutationEnv, StateEnv, PubSubEnv {
  DRIPPY_LEDGER: DurableObjectNamespace<DrippyLedgerDO>;
  DRIPPY_PUBLIC_ORIGIN?: string;
  AI?: {
    run(model: string, input: Record<string, unknown>): Promise<unknown>;
  };
}

let cachedKernel: DrippyWasmKernel | null = null;
function getKernel(): DrippyWasmKernel {
  if (!cachedKernel || cachedKernel.isPoisoned) {
    cachedKernel = new DrippyWasmKernel(drippyWasm);
  }
  return cachedKernel;
}

const CORS_INIT: ResponseInit = { status: 204, headers: new Headers(CORS_BASE) };

const OPENAPI_INIT: ResponseInit = {
  status: 200,
  headers: new Headers({
    ...CORS_BASE,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "public, max-age=300",
    "X-Drippy-Engine": "blood-wasm-0.0.25",
    "X-Drippy-Route": "openapi",
    "X-Drippy-Safety-Tier": "read_only",
  }),
};

const LLMS_INIT: ResponseInit = {
  status: 200,
  headers: new Headers({
    ...CORS_BASE,
    "Content-Type": "text/markdown; charset=utf-8",
    "Cache-Control": "public, max-age=300",
    "X-Drippy-Engine": "blood-wasm-0.0.25",
    "X-Drippy-Route": "llms_txt",
    "X-Drippy-Safety-Tier": "read_only",
  }),
};

const AGENT_CARD_INIT: ResponseInit = {
  status: 200,
  headers: new Headers({
    ...CORS_BASE,
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "public, max-age=300",
    "X-Drippy-Engine": "blood-wasm-0.0.25",
    "X-Drippy-Route": "agent_card",
    "X-Drippy-Safety-Tier": "read_only",
  }),
};

const DOCS_INIT: ResponseInit = {
  status: 200,
  headers: new Headers({
    ...CORS_BASE,
    ...SEC_HEADERS,
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    "Content-Type": "text/html; charset=utf-8",
    "X-Drippy-Engine": "blood-wasm-0.0.25",
    "X-Drippy-Route": "docs_ui",
  }),
};

const BENCH_JSON_HDR = new Headers([["content-type", "application/json; charset=utf-8"]]);
const BENCH_200_INIT: ResponseInit = { status: 200, headers: BENCH_JSON_HDR };
const BENCH_422_INIT: ResponseInit = { status: 422, headers: BENCH_JSON_HDR };

const EMPTY_BYTES = new Uint8Array(0);
const encoder = new TextEncoder();

// Cached seed tasks binary for local dev in-isolate /_bench/fetch harness
const BENCH_SEED_TASKS: TaskItem[] = [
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
let cachedBenchTasksBin: Uint8Array | null = null;

function buildHttpResponse(reply: DoDispatchReply): Response {
  const headers: Record<string, string> = {
    ...CORS_BASE,
    ...SEC_HEADERS,
    "Cache-Control": reply.cacheControl,
    "X-Drippy-Engine": "blood-wasm-0.0.25",
    "X-Drippy-Abi": reply.abi,
    "X-Drippy-Principal": reply.principal,
    "X-Drippy-Scope": reply.scope,
    "X-Drippy-Route": reply.routeId,
    "X-Drippy-Safety-Tier": reply.safetyTier,
    "X-Drippy-Tokens-Est": String(reply.tokensEst),
    "X-Drippy-Truncated": String(reply.truncated),
    "X-Drippy-Dry-Run": String(reply.dryRun),
    "X-Drippy-Idempotency": reply.idempotencyStatus,
    "X-Drippy-Self-Healing": String(reply.selfHealing),
    "X-Drippy-Budget-Remaining": String(reply.budgetRemaining),
    "X-Drippy-Budget-Reset-Ms": String(reply.budgetResetMs),
    "X-Drippy-Latency-Us": String(reply.latencyUs),
  };
  if (reply.contentType !== null) {
    headers["Content-Type"] = reply.contentType;
  }
  if (reply.retryAfter !== null) {
    headers["Retry-After"] = reply.retryAfter;
  }
  return new Response(reply.bodyBytes, { status: reply.status, headers });
}

/**
 * Local dev-only in-isolate Worker CPU benchmark harness (stateless Drippy Binary-ABI WASM).
 * Isolates real Cloudflare Worker CPU fetch() cost without wrangler dev Node proxy jitter.
 */
function runInIsolateDispatchBench(
  method: string,
  targetUrl: string,
  bodyStr: string,
  iterations: number
): { status: number; iterations: number; elapsedUs: number; nsPerReq: number; sampleBody: string } {
  const kernel = getKernel();
  if (!cachedBenchTasksBin) {
    cachedBenchTasksBin = encodeTasksBinary(BENCH_SEED_TASKS);
  }
  if (!cachedBenchTasksBin) {
    throw new Error("Benchmark seed tasks exceeded binary task encoding bounds");
  }
  kernel.syncTasksBinary(cachedBenchTasksBin, BENCH_SEED_TASKS.length);
  const bodyBytes = bodyStr ? encoder.encode(bodyStr) : EMPTY_BYTES;
  const mCode = methodToCode(method);

  let lastStatus = 0;
  let lastBody: Uint8Array = EMPTY_BYTES;

  // Warmup
  for (let i = 0; i < 100; i++) {
    const { pathname, query } = splitUrlFast(targetUrl);
    if (method === "GET" && pathname === "/openapi.json") {
      lastBody = kernel.openapiBytes();
      lastStatus = 200;
    } else {
      const raw = kernel.fastDispatchRaw(
        mCode,
        1,
        0,
        parseBoolParam(getQueryParamFast(query, "dry_run")),
        false,
        0,
        1_000_000,
        4,
        pathname,
        getQueryParamFast(query, "fields") || "",
        bodyBytes
      );
      if (raw) {
        lastStatus = raw.status;
        lastBody = raw.mem.slice(raw.bodyStart, raw.bodyStart + raw.bodyLen);
      }
    }
  }

  const t0 = performance.now();
  for (let i = 0; i < iterations; i++) {
    const { pathname, query } = splitUrlFast(targetUrl);
    if (method === "GET" && pathname === "/openapi.json") {
      const resp = new Response(kernel.openapiBytes(), OPENAPI_INIT);
      lastStatus = resp.status;
    } else {
      const raw = kernel.fastDispatchRaw(
        mCode,
        1,
        formatToCode("json"),
        parseBoolParam(getQueryParamFast(query, "dry_run")),
        false,
        0,
        1_000_000,
        4,
        pathname,
        getQueryParamFast(query, "fields") || "",
        bodyBytes
      );
      if (!raw) throw new Error("fastDispatchRaw unexpectedly fell back during bench");
      const view = raw.mem.subarray(raw.bodyStart, raw.bodyStart + raw.bodyLen);
      const resp = new Response(view, raw.status === 200 ? BENCH_200_INIT : BENCH_422_INIT);
      lastStatus = resp.status;
    }
  }
  const elapsedUs = Math.round((performance.now() - t0) * 1000);
  const decoder = new TextDecoder();
  return {
    status: lastStatus,
    iterations,
    elapsedUs,
    nsPerReq: Number(((elapsedUs * 1000) / iterations).toFixed(1)),
    sampleBody: decoder.decode(lastBody).slice(0, 200),
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const method = request.method;
    if (method === "OPTIONS") {
      return new Response(null, CORS_INIT);
    }

    const { pathname: rawPath, query } = splitUrlFast(request.url);
    if (hasUnsafePath(rawPath)) {
      return Response.json(
        { error: "Unsafe path rejected", code: "INVALID_PATH" },
        { status: 400, headers: { ...CORS_BASE, ...SEC_HEADERS, "Cache-Control": "no-store" } }
      );
    }
    const pathname = normalizePath(rawPath);

    // Blood-style hosted website & AI-agent dual manual (/, /llms-full.txt, /guide/:topic, /install.sh, /skill.md)
    const siteResp = handleSiteRoute(request, pathname, query, env.DRIPPY_PUBLIC_ORIGIN);
    if (siteResp !== null) {
      return siteResp;
    }

    // Drippy v1.0.0 Browser Realtime Ticket Minting (POST /v1/auth/realtime-ticket)
    const ticketResp = await handleRealtimeTicketRoute(request, env, pathname);
    if (ticketResp !== null) {
      const th = new Headers(ticketResp.headers);
      for (const [k, v] of Object.entries(CORS_BASE)) th.set(k, v);
      return new Response(ticketResp.body, { status: ticketResp.status, headers: th });
    }

    // Drippy v0.5.0 cf.State & cf.PubSub Fabric routes
    const stateResp = await handleStateRoute(request, env, pathname, query);
    if (stateResp !== null) {
      return stateResp;
    }
    const roomResp = await handleRoomRoute(request, env, pathname, query);
    if (roomResp !== null) {
      return roomResp;
    }

    // Drippy v0.4.0/v0.5.0 Verified Mutation Engine & Sharded SQLite Durable Object routes
    const shardResp = await handleShardMutationRoute(request, env, pathname, query, getKernel);
    if (shardResp !== null) {
      return shardResp;
    }

    // Interactive FastAPI-inspired docs + AI playground UI
    if (method === "GET" && pathname === "/docs") {
      return new Response(renderDocsHtml(), DOCS_INIT);
    }

    // Serve immutable static discovery docs directly from cached Blood WASM bytes (zero DO hop, zero re-encode!)
    if (method === "GET") {
      if (pathname === "/openapi.json") {
        return new Response(getKernel().openapiBytes(), OPENAPI_INIT);
      }
      if (pathname === "/llms.txt") {
        return new Response(getKernel().llmsTxtBytes(), LLMS_INIT);
      }
      if (pathname === "/.well-known/agent.json") {
        return new Response(getKernel().agentCardBytes(), AGENT_CARD_INIT);
      }
      if (pathname === "/_bench/router") {
        if (!isLocalDevAllowed(request, env)) {
          return Response.json(
            { error: "Route not found", code: "ROUTE_NOT_FOUND" },
            { status: 404, headers: { ...CORS_BASE, "Cache-Control": "no-store" } }
          );
        }
        const n = Math.min(200_000, Math.max(1, parseNonNegInt(getQueryParamFast(query, "n"), 50_000)));
        const targetPath = getQueryParamFast(query, "path") || "/v1/tasks/task_42";
        const methodCode = parseNonNegInt(getQueryParamFast(query, "method_code"), 0);
        const batched = getQueryParamFast(query, "mode") !== "js-per-call";
        const res = getKernel().benchRouteMatch(methodCode, targetPath, n, batched);
        return Response.json(
          { engine: "blood-wasm-0.0.25", ...res },
          { status: 200, headers: { ...CORS_BASE, "Cache-Control": "no-store" } }
        );
      }
      if (pathname === "/_bench/dispatch") {
        if (!isLocalDevAllowed(request, env)) {
          return Response.json(
            { error: "Route not found", code: "ROUTE_NOT_FOUND" },
            { status: 404, headers: { ...CORS_BASE, "Cache-Control": "no-store" } }
          );
        }
        const n = Math.min(50_000, Math.max(1, parseNonNegInt(getQueryParamFast(query, "n"), 10_000)));
        const targetMethod = (getQueryParamFast(query, "m") || "GET").toUpperCase();
        const targetPath = getQueryParamFast(query, "p") || "/health";
        const bodyStr = getQueryParamFast(query, "b") || "";
        const res = runInIsolateDispatchBench(
          targetMethod,
          `http://127.0.0.1${targetPath}`,
          bodyStr,
          n
        );
        return Response.json(
          { engine: "blood-wasm-0.0.25", abi: "binary-zero-alloc", ...res },
          { status: 200, headers: { ...CORS_BASE, "Cache-Control": "no-store" } }
        );
      }
    }

    // Server-side credential authentication (never trusts client-supplied scope/id/budget headers)
    const auth = await authenticateRequest(request, env);

    const outerDryRun = isDryRunMonotonic(query, request.headers.get("X-Drippy-Dry-Run"));
    let effectiveDryRun = outerDryRun;

    const idempKey = request.headers.get("Idempotency-Key") || "";
    const approvalHeader = request.headers.get("X-Approval-Token");
    const isMcp = method === "POST" && pathname === "/mcp";
    const needsBody = method !== "GET" && method !== "HEAD";

    let bodyBytes: Uint8Array = EMPTY_BYTES;
    let payloadHash = "";
    let approvalVerified = false;
    let approvalNonce: string | undefined;
    let approvalExpMs: number | undefined;

    if (needsBody) {
      if (isMcp) {
        const rawText = await request.text();
        const norm = normalizeMcpRequest(rawText, outerDryRun);
        effectiveDryRun = norm.effectiveDryRun;
        bodyBytes = encoder.encode(norm.normalizedBody);
        const hashSource = norm.innerMethod && norm.innerPath ? (norm.innerPayload ?? "{}") : rawText;
        payloadHash = await sha256Hex(hashSource);
        if (auth.scope === "admin" && approvalHeader && norm.innerMethod && norm.innerPath) {
          const av = await verifyApprovalTokenDetailed(
            request,
            env,
            approvalHeader,
            auth.principal,
            norm.innerMethod,
            norm.innerPath,
            payloadHash
          );
          approvalVerified = av.valid;
          approvalNonce = av.nonce;
          approvalExpMs = av.expiresAtMs;
        }
      } else {
        const rawBuf = await request.arrayBuffer();
        bodyBytes = new Uint8Array(rawBuf);
        if (idempKey || (auth.scope === "admin" && approvalHeader)) {
          const digest = await crypto.subtle.digest("SHA-256", rawBuf);
          const bytes = new Uint8Array(digest);
          let hex = "";
          for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, "0");
          payloadHash = hex;
          if (auth.scope === "admin" && approvalHeader) {
            const av = await verifyApprovalTokenDetailed(
              request,
              env,
              approvalHeader,
              auth.principal,
              method,
              pathname,
              payloadHash
            );
            approvalVerified = av.valid;
            approvalNonce = av.nonce;
            approvalExpMs = av.expiresAtMs;
          }
        }
      }
    }

    const tokenBudget = parseNonNegInt(
      request.headers.get("X-Token-Budget") || getQueryParamFast(query, "token_budget"),
      0
    );
    const format =
      request.headers.get("X-Agent-Format") || getQueryParamFast(query, "format") || "json";
    const fields = getQueryParamFast(query, "fields") || "";

    // Native Cloudflare Durable Object JS RPC (zero internal HTTP framing or double JSON!)
    try {
      const stub = env.DRIPPY_LEDGER.get(env.DRIPPY_LEDGER.idFromName("primary-ledger"));
      const reply = await stub.dispatch({
        method,
        path: pathname,
        query,
        bodyBytes,
        principal: auth.principal,
        agent_scope: auth.scope,
        idempotency_key: idempKey,
        payload_hash: payloadHash,
        token_budget: tokenBudget,
        format,
        dry_run: effectiveDryRun,
        approval_verified: approvalVerified,
        approvalNonce,
        approvalExpMs,
        fields,
        maxBudget: auth.maxBudget,
        windowMs: parseNonNegInt(env.DRIPPY_BUDGET_WINDOW_MS || null, 60_000),
        idempTtlMs: parseNonNegInt(env.DRIPPY_IDEMPOTENCY_TTL_MS || null, 24 * 60 * 60 * 1000),
      });
      return buildHttpResponse(reply);
    } catch {
      return Response.json(
        { error: "Ledger storage backend error", code: "LEDGER_UNAVAILABLE" },
        { status: 503, headers: { ...CORS_BASE, "Cache-Control": "no-store" } }
      );
    }
  },
};
