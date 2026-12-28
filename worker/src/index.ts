import drippyWasm from "../dist/drippy.wasm";
import {
  authenticateRequest,
  isLocalDevAllowed,
  sha256Hex,
  verifyApprovalToken,
  type AuthEnv,
} from "./auth";
import { renderDocsHtml } from "./docs-ui";
import {
  DrippyLedgerDO,
  type LedgerDispatchResult,
} from "./ledger-do";
import { normalizeMcpRequest } from "./mcp-normalizer";
import { DrippyWasmKernel } from "./wasm-bridge";

export { DrippyLedgerDO };

export interface Env extends AuthEnv {
  DRIPPY_LEDGER: DurableObjectNamespace;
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
  return new Headers({
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-Token-Budget, X-Agent-Format, X-Drippy-Dry-Run, Idempotency-Key, X-Approval-Token",
    ...extra,
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const started = performance.now();
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders({}) });
    }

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

    // Serve immutable static discovery docs directly from Blood WASM in-isolate (zero Durable Object hop)
    if (request.method === "GET" && pathname === "/openapi.json") {
      const body = getKernel().openapi();
      return new Response(body, {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=300",
          "X-Drippy-Engine": "blood-wasm-0.0.25",
          "X-Drippy-Route": "openapi",
          "X-Drippy-Safety-Tier": "read_only",
        }),
      });
    }
    if (request.method === "GET" && pathname === "/llms.txt") {
      const body = getKernel().llmsTxt();
      return new Response(body, {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "text/markdown; charset=utf-8",
          "Cache-Control": "public, max-age=300",
          "X-Drippy-Engine": "blood-wasm-0.0.25",
          "X-Drippy-Route": "llms_txt",
          "X-Drippy-Safety-Tier": "read_only",
        }),
      });
    }
    if (request.method === "GET" && pathname === "/.well-known/agent.json") {
      const body = getKernel().agentCard();
      return new Response(body, {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "public, max-age=300",
          "X-Drippy-Engine": "blood-wasm-0.0.25",
          "X-Drippy-Route": "agent_card",
          "X-Drippy-Safety-Tier": "read_only",
        }),
      });
    }

    // Direct zero-alloc Blood WASM router microbenchmark endpoint (local dev loopback only)
    if (request.method === "GET" && pathname === "/_bench/router") {
      if (!isLocalDevAllowed(request, env)) {
        return Response.json(
          { error: "Route not found", code: "ROUTE_NOT_FOUND" },
          { status: 404, headers: corsHeaders({ "Cache-Control": "no-store" }) }
        );
      }
      const n = Math.min(200_000, Math.max(1, parseNonNegInt(url.searchParams.get("n"), 10_000)));
      const targetPath = url.searchParams.get("path") || "/v1/tasks/task_42";
      const methodCode = parseNonNegInt(url.searchParams.get("method_code"), 0);
      const res = getKernel().benchRouteMatch(methodCode, targetPath, n);
      return new Response(JSON.stringify({ engine: "blood-wasm-0.0.25", ...res }), {
        status: 200,
        headers: corsHeaders({
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Drippy-Engine": "blood-wasm-0.0.25",
        }),
      });
    }

    // Server-side credential authentication (never trusts client-supplied scope/id/budget headers)
    const auth = await authenticateRequest(request, env);

    const rawBody =
      request.method === "GET" || request.method === "HEAD"
        ? ""
        : await request.text();

    const outerDryRun =
      parseBoolParam(url.searchParams.get("dry_run")) ||
      parseBoolParam(request.headers.get("X-Drippy-Dry-Run"));

    let engineBody = rawBody;
    let approvalMethod = request.method;
    let approvalPath = pathname;
    let hashSource = rawBody;

    if (request.method === "POST" && pathname === "/mcp") {
      const norm = normalizeMcpRequest(rawBody, outerDryRun);
      engineBody = norm.normalizedBody;
      if (norm.innerMethod && norm.innerPath) {
        approvalMethod = norm.innerMethod;
        approvalPath = norm.innerPath;
        hashSource = norm.innerPayload ?? "{}";
      }
    }

    const payloadHash = await sha256Hex(hashSource);
    const approvalVerified =
      auth.scope === "admin"
        ? await verifyApprovalToken(
            request,
            env,
            request.headers.get("X-Approval-Token"),
            auth.principal,
            approvalMethod,
            approvalPath,
            payloadHash
          )
        : false;

    const tokenBudget = parseNonNegInt(
      request.headers.get("X-Token-Budget") || url.searchParams.get("token_budget"),
      0
    );
    const format =
      request.headers.get("X-Agent-Format") || url.searchParams.get("format") || "json";
    const fields = url.searchParams.get("fields") || "";
    const windowMs = parseNonNegInt(env.DRIPPY_BUDGET_WINDOW_MS || null, 60_000);
    const idempotencyTtlMs = parseNonNegInt(
      env.DRIPPY_IDEMPOTENCY_TTL_MS || null,
      24 * 60 * 60 * 1000
    );

    // Route through the single-writer Cloudflare Durable Object for atomic state & idempotency
    const stub = env.DRIPPY_LEDGER.get(env.DRIPPY_LEDGER.idFromName("primary-ledger"));
    const doResp = await stub.fetch("https://drippy.internal/dispatch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        envelope: {
          method: request.method,
          path: pathname,
          query: url.search.startsWith("?") ? url.search.slice(1) : url.search,
          body: engineBody,
          principal: auth.principal,
          agent_scope: auth.scope,
          idempotency_key: request.headers.get("Idempotency-Key") || "",
          payload_hash: payloadHash,
          token_budget: tokenBudget,
          format,
          dry_run: outerDryRun,
          approval_verified: approvalVerified,
          fields,
        },
        maxBudget: auth.maxBudget,
        windowMs,
        idempotencyTtlMs,
      }),
    });

    if (!doResp.ok) {
      return Response.json(
        { error: "Ledger storage backend error", code: "LEDGER_UNAVAILABLE" },
        { status: 503, headers: corsHeaders({ "Cache-Control": "no-store" }) }
      );
    }

    const result = (await doResp.json()) as LedgerDispatchResult;
    const latencyUs = Math.round((performance.now() - started) * 1000);
    const resp = result.response;

    const emptyBody = resp.status === 204 || (resp.status === 202 && resp.body === "");
    const retryAfterSec =
      resp.status === 429
        ? String(Math.max(1, Math.ceil((result.budgetResetAtMs - Date.now()) / 1000)))
        : null;
    return new Response(emptyBody ? null : resp.body, {
      status: resp.status,
      headers: corsHeaders({
        ...(emptyBody ? {} : { "Content-Type": resp.content_type }),
        ...(retryAfterSec ? { "Retry-After": retryAfterSec } : {}),
        "Cache-Control": resp.cache_control,
        "X-Drippy-Engine": "blood-wasm-0.0.25",
        "X-Drippy-Principal": auth.principal,
        "X-Drippy-Scope": auth.scope,
        "X-Drippy-Route": resp.route_id,
        "X-Drippy-Safety-Tier": resp.safety_tier,
        "X-Drippy-Tokens-Est": String(resp.tokens_est),
        "X-Drippy-Truncated": String(resp.truncated),
        "X-Drippy-Dry-Run": String(resp.dry_run),
        "X-Drippy-Idempotency": resp.idempotency_status,
        "X-Drippy-Self-Healing": String(resp.self_healing),
        "X-Drippy-Budget-Remaining": String(result.remainingBudget),
        "X-Drippy-Budget-Reset-Ms": String(result.budgetResetAtMs),
        "X-Drippy-Latency-Us": String(latencyUs),
      }),
    });
  },
};
