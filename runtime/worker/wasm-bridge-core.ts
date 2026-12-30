import {
  PROTOCOL,
  assertExhaustive,
  assertWasmExports,
  callWasmFrame,
  type CapEffectFrame,
  type CapOutcome,
  type EdgeGuardDecision,
  type OAuthPolicyDecision,
  type PubSubPolicyDecision,
  type RpcAttenuationResult,
  type ServicePlanDecision,
  type SqlPlanPhase,
  type StatePolicyDecision,
  type WasmMemoryHost,
} from "./blood-abi.generated";

export interface TaskItem { id: string; title: string; priority: number; status: string; owner: string; tags: string[]; max_tokens: number; }
export interface IdempotencyRecord { principal: string; key: string; route_id: string; path: string; payload_hash: string; status: number; body: string; }
export interface HttpRequestEnvelope {
  method: string; path: string; query: string; body: string; principal: string; agent_scope: string;
  idempotency_key: string; payload_hash: string; token_budget: number; format: string;
  dry_run: boolean; approval_verified: boolean; fields: string; remaining_budget: number;
}
export interface HttpResponseEnvelope {
  status: number; content_type: string; body: string; route_id: string; safety_tier: string;
  tokens_est: number; truncated: boolean; dry_run: boolean; idempotency_status: string;
  self_healing: boolean; cache_control: string;
}
export interface EngineInput { request: HttpRequestEnvelope; tasks: TaskItem[]; idempotency: IdempotencyRecord[]; next_id: number; }
export interface EngineOutput { response: HttpResponseEnvelope; tasks: TaskItem[]; new_idempotency: IdempotencyRecord | null; next_id: number; budget_spent: number; }
export interface FastDispatchInput {
  methodCode: number; scopeCode: number; formatCode: number; dryRun: boolean; approvalVerified: boolean;
  tokenBudget: number; remainingBudget: number; tasksCount: number; nextId: number;
  path: string; fields: string; tasksBin: Uint8Array; bodyBytes: Uint8Array;
}
export interface FastDispatchResult {
  status: number; contentType: string; routeId: string; safetyTier: string; budgetSpent: number;
  cacheControl: string; tokensEst: number; truncated: boolean; dryRun: boolean; selfHealing: boolean; bodyBytes: Uint8Array;
}
export interface NormalizedMcpEnvelope {
  normalizedBody: string; innerMethod: string | null; innerPath: string | null; innerPayload: string | null; effectiveDryRun: boolean;
}
export interface ShardAccount { id: string; balance_cents: number; version: number; }
export interface ShardEntity { id: string; title: string; status: string; count: number; tags: string[]; version: number; deleted: boolean; }
export interface ShardState { shard_id: string; seq: number; accounts: ShardAccount[]; entities: ShardEntity[]; }
export interface DeltaOp {
  kind: string; account_id: string; from_account: string; to_account: string; entity_id: string;
  delta: number; min_value: number; member: string; title: string; status: string; memo: string;
  expected_version: number | null; prev_title: string; prev_status: string; prev_count: number; prev_tags: string[]; existed: boolean;
}
export interface MutationEffect { effect_key: string; kind: string; topic: string; payload_json: string; }
export interface MutationEvalInput {
  state: ShardState; mode: string; principal: string; scope: string;
  approval_verified: boolean; route_tier: string; intent_id: string; op: DeltaOp;
}
export interface MutationUndoInput {
  state: ShardState; principal: string; scope: string;
  approval_verified: boolean; route_tier: string; orig_mutation_id: string; undo_op: DeltaOp;
}
export interface MutationEvalOutput {
  ok: boolean; status: number; code: string; mode: string; next_state: ShardState;
  patch_json: string; undo_op: DeltaOp | null; undo_patch_json: string; effects: MutationEffect[];
  lock_keys: string[]; error_body_json: string; next_version: number; budget_cost: number;
}
export interface ShardRouteCheckInput {
  method: string; path: string; query: string; authenticated: boolean; principal: string; scope: string;
  allowed_shards: string[]; has_allowed_shards: boolean; dry_run_header: string; mode_header: string;
  has_stage_ttl_header: boolean; stage_ttl_header: string; has_if_match: boolean; if_match_header: string;
  idempotency_key: string; raw_body: string;
}
export interface ShardRouteCheckOutput {
  matched: boolean; ok: boolean; status: number; error_body_json: string; action: string;
  shard_id: string; target_id: string; mode: string; stage_ttl_ms: number;
  route_tier: "read_only" | "mutating" | "requires_approval"; route_id: string;
  op: DeltaOp | null; after_seq: number; limit: number; is_transfer_shortcut: boolean;
}
export interface PolicyBudgetRow { principal: string; window_start: number; reset_at: number; remaining: number; }
export interface PolicyIdempRow { principal: string; idemp_key: string; scope_key: string; payload_hash: string; status: number; body: string; expires_at: number; }
export interface PolicyStageRow {
  stage_id: string; principal: string; route_tier: string; op_json: string;
  patch_json: string; diff_hash: string; lock_keys: string[]; created_at: number; expires_at: number;
}
export interface PolicyMutationLogRow {
  mutation_id: string; seq: number; principal: string; route_tier: string;
  op_kind: string; reversible: boolean; undone: boolean; undo_op_json: string; created_at: number;
}
export interface PolicyOutboxRow { seq: number; status: string; attempts: number; max_attempts: number; lease_expires_at: number; next_attempt_at: number; }
export type CapEffectReq = CapEffectFrame;
export interface CapStepResult {
  outcome: "done" | "need_effects" | "denied";
  status?: number | undefined;
  bodyBytes?: Uint8Array | undefined;
  stepIdx?: number | undefined;
  effects?: readonly CapEffectFrame[] | undefined;
}

export type WasmFrameFn = (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
type WasmStaticFn = (outPtr: number, outCap: number) => number;

type CoreRequiredExports = {
  memory: WebAssembly.Memory;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (ptr: number, size: number) => void;
  drippy_handle: WasmFrameFn;
  drippy_fast_dispatch: WasmFrameFn;
  drippy_fast_exec: (
    packedMeta: number, tokenBudget: number, remainingBudget: number, nextId: number, tasksCount: number,
    pathPtr: number, pathLen: number, fieldsPtr: number, fieldsLen: number,
    tasksPtr: number, tasksLen: number, bodyPtr: number, bodyLen: number, outPtr: number, outCap: number
  ) => number;
  drippy_openapi: WasmStaticFn;
  drippy_llms_txt: WasmStaticFn;
  drippy_agent_card: WasmStaticFn;
  drippy_route_match_bench: (methodCode: number, pathPtr: number, pathLen: number) => number;
  drippy_bench_router_batch: (methodCode: number, pathPtr: number, pathLen: number, iters: number) => number;
  drippy_mutate_eval: WasmFrameFn;
  drippy_mutate_undo: WasmFrameFn;
  drippy_shard_route_check: WasmFrameFn;
  drippy_shard_mutate_plan: WasmFrameFn;
  drippy_shard_commit_plan: WasmFrameFn;
  drippy_shard_abort_plan: WasmFrameFn;
  drippy_shard_undo_plan: WasmFrameFn;
  drippy_outbox_policy: WasmFrameFn;
  drippy_upcast_entity: WasmFrameFn;
  drippy_cap_step: WasmFrameFn;
  drippy_docs_html: WasmFrameFn;
  drippy_rpc_policy: WasmFrameFn;
  drippy_oauth_policy: WasmFrameFn;
  drippy_http_guard: WasmFrameFn;
  drippy_service_policy: WasmFrameFn;
  drippy_fabric_policy: WasmFrameFn;
};

type PrintedRequiredExports = {
  memory: WebAssembly.Memory;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (ptr: number, size: number) => void;
  drippy_exec: WasmFrameFn;
  drippy_route_meta: (methodCode: number, pathPtr: number, pathLen: number) => number;
  drippy_openapi: WasmStaticFn;
  drippy_llms_txt: WasmStaticFn;
  drippy_agent_card: WasmStaticFn;
  drippy_route_match_bench: (methodCode: number, pathPtr: number, pathLen: number) => number;
  drippy_bench_router_batch: (methodCode: number, pathPtr: number, pathLen: number, iters: number) => number;
};

interface OptionalPolicyExports {
  readonly drippy_docs_html: WasmFrameFn | null;
  readonly drippy_rpc_policy: WasmFrameFn | null;
  readonly drippy_oauth_policy: WasmFrameFn | null;
  readonly drippy_http_guard: WasmFrameFn | null;
  readonly drippy_service_policy: WasmFrameFn | null;
  readonly drippy_fabric_policy: WasmFrameFn | null;
  readonly drippy_shard_route_check: WasmFrameFn | null;
}

export interface OutboxPolicyInput {
  now_ms: number; row: PolicyOutboxRow; expected_attempt: number;
  delivery_ok: boolean; base_backoff_ms: number; max_backoff_ms: number;
}
export interface OutboxPolicyOutput {
  apply: boolean; next_status: string; next_attempt_at: number; dead_lettered: boolean; reclaim_expired_lease: boolean;
}
export interface UpcastEntityInput {
  entity: Record<string, unknown>; from_version: number; to_version: number; status_default: string; add_tag: string;
}
export interface UpcastEntityOutput { upcasted: boolean; schema_version: number; entity: Record<string, unknown>; }

export interface ShardKernelHost {
  readonly isPoisoned: boolean;
  _testMarkPoisoned(): void;
  hasShardPolicyExports(): boolean;
  hasShardRouteCheck(): boolean;
  shardRouteCheck(input: ShardRouteCheckInput): ShardRouteCheckOutput;
  shardMutatePlan(input: Record<string, unknown>): Record<string, unknown>;
  shardCommitPlan(input: Record<string, unknown>): Record<string, unknown>;
  shardAbortPlan(input: Record<string, unknown>): Record<string, unknown>;
  shardUndoPlan(input: Record<string, unknown>): Record<string, unknown>;
  outboxPolicy(input: OutboxPolicyInput): OutboxPolicyOutput;
  upcastEntity(input: UpcastEntityInput): UpcastEntityOutput;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const SCRATCH_IN_CAP = 65536;
const SCRATCH_OUT_CAP = 131072;
const INITIAL_TASKS_CAP = 65536;
export const MAX_SINGLE_EXEC_RESPONSE_BYTES = PROTOCOL.MAX_SINGLE_EXEC_RESPONSE_BYTES;

const CONTENT_TYPES = ["application/json; charset=utf-8", "text/plain; charset=utf-8", "text/markdown; charset=utf-8", "application/x-ndjson; charset=utf-8"] as const;
export const PRINTED_CONTENT_TYPES = [...CONTENT_TYPES, "text/event-stream; charset=utf-8", "text/html; charset=utf-8"] as const;
export const PRINTED_CACHE_HEADERS = ["private, no-cache", "no-store", "public, max-age=300", "no-cache, no-transform"] as const;
const ROUTE_NAMES = ["health", "openapi", "llms_txt", "agent_card", "mcp_rpc", "list_tasks", "create_task", "get_task", "patch_task", "delete_task", "agent_execute"] as const;
const TIER_NAMES = ["read_only", "mutating", "requires_approval"] as const;
const CACHE_HEADERS = ["private, no-cache", "no-store", "public, max-age=300"] as const;

const CORE_MCP_TOOL_ROUTES = new Map<string, { method: string; pathTemplate: string }>([
  ["drippy_health", { method: "GET", pathTemplate: "/health" }],
  ["drippy_openapi", { method: "GET", pathTemplate: "/openapi.json" }],
  ["drippy_llms_txt", { method: "GET", pathTemplate: "/llms.txt" }],
  ["drippy_agent_card", { method: "GET", pathTemplate: "/.well-known/agent.json" }],
  ["drippy_list_tasks", { method: "GET", pathTemplate: "/v1/tasks" }],
  ["drippy_create_task", { method: "POST", pathTemplate: "/v1/tasks" }],
  ["drippy_get_task", { method: "GET", pathTemplate: "/v1/tasks/{task_id}" }],
  ["drippy_patch_task", { method: "PATCH", pathTemplate: "/v1/tasks/{task_id}" }],
  ["drippy_delete_task", { method: "DELETE", pathTemplate: "/v1/tasks/{task_id}" }],
  ["drippy_agent_execute", { method: "POST", pathTemplate: "/v1/agents/execute" }],
]);

function getOptFrameExport(ex: WebAssembly.Exports, name: string): WasmFrameFn | null {
  const fn = ex[name];
  if (typeof fn === "function" && fn.length === 4) return fn as WasmFrameFn;
  if (fn !== undefined) throw new TypeError(`[WASM_ABI_MISMATCH] Optional WASM export '${name}' must have arity 4`);
  return null;
}

function resolveOptionalPolicies(ex: WebAssembly.Exports): OptionalPolicyExports {
  return {
    drippy_docs_html: getOptFrameExport(ex, "drippy_docs_html"),
    drippy_rpc_policy: getOptFrameExport(ex, "drippy_rpc_policy"),
    drippy_oauth_policy: getOptFrameExport(ex, "drippy_oauth_policy"),
    drippy_http_guard: getOptFrameExport(ex, "drippy_http_guard"),
    drippy_service_policy: getOptFrameExport(ex, "drippy_service_policy"),
    drippy_fabric_policy: getOptFrameExport(ex, "drippy_fabric_policy"),
    drippy_shard_route_check: getOptFrameExport(ex, "drippy_shard_route_check"),
  };
}

function callCtorsIfPresent(ex: WebAssembly.Exports): void {
  const ctor = ex.__wasm_call_ctors;
  if (typeof ctor === "function" && ctor.length === 0) (ctor as () => void)();
}

function allocHost(host: WasmMemoryHost, size: number): number {
  const sz = Math.max(1, size);
  const ptr = host.blood_alloc(sz, 16) >>> 0;
  if (ptr === 0) throw new Error(`[WASM_OOM] blood_alloc(${sz}) failed`);
  return ptr;
}

function readStaticWasmBytes(host: WasmMemoryHost, fn: WasmStaticFn, initialCap: number, onPoison: () => void): Uint8Array {
  let cap = initialCap;
  let poisoned = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    const allocCap = cap;
    const outPtr = allocHost(host, allocCap);
    try {
      const written = fn(outPtr, allocCap);
      if (written >= 0) return new Uint8Array(host.memory.buffer).slice(outPtr, outPtr + written);
      const needed = -written;
      if (needed <= allocCap || needed > 4 * 1024 * 1024) throw new Error(`Unexpected WASM output length: ${needed}`);
      cap = needed + 64;
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) { poisoned = true; onPoison(); }
      throw err;
    } finally {
      if (!poisoned) host.blood_free(outPtr, allocCap);
    }
  }
  throw new Error("Blood WASM static buffer retry limit exceeded");
}

function callJsonFrame<TOut>(host: WasmMemoryHost, fn: WasmFrameFn, payload: unknown, initialCap: number, onPoison: () => void): TOut {
  const outBytes = callWasmFrame(host, fn, encoder.encode(JSON.stringify(payload)), initialCap, onPoison);
  return JSON.parse(decoder.decode(outBytes)) as TOut;
}

function packU16Strings(headerLen: number, strs: readonly string[]): { buf: Uint8Array; dv: DataView } {
  const parts: Uint8Array[] = [];
  let total = headerLen;
  for (let i = 0; i < strs.length; i++) {
    const b = encoder.encode(strs[i] ?? "");
    if (b.length > 0xffff) throw new RangeError(`Binary policy string[${i}] exceeds 65535 bytes`);
    parts.push(b);
    total += 2 + b.length;
  }
  const buf = new Uint8Array(total);
  const dv = new DataView(buf.buffer);
  let off = headerLen;
  for (const p of parts) {
    dv.setUint16(off, p.length, true);
    off += 2;
    buf.set(p, off);
    off += p.length;
  }
  return { buf, dv };
}

function splitCodeAndError(raw: string, fallbackCode: string): { code: string; error: string } {
  const nl = raw.indexOf("\n");
  return nl < 0 ? { code: fallbackCode, error: raw || fallbackCode } : { code: raw.slice(0, nl) || fallbackCode, error: raw.slice(nl + 1) || fallbackCode };
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function invokeDocsHtmlBytes(host: WasmMemoryHost, optFn: WasmFrameFn | null, onPoison: () => void, serviceName: string, serviceVersion: string, showCoreDemos: boolean): Uint8Array {
  if (optFn) {
    const { buf } = packU16Strings(1, [serviceName, serviceVersion]);
    buf[0] = showCoreDemos ? 1 : 0;
    const out = callWasmFrame(host, optFn, buf, 16384, onPoison);
    if (out.length > 0 && out[0] === 0x3c) return out;
  }
  const heading = serviceName ? `${escapeHtml(serviceName)}${serviceVersion ? ` (${escapeHtml(serviceVersion)})` : ""} — Drippy Edge API` : "Drippy — AI-Native Edge API";
  const pageTitle = serviceName ? `${escapeHtml(serviceName)} — Drippy Docs` : "Drippy — AI-Native Blood WASM Edge API Docs";
  const demos = showCoreDemos
    ? `<button data-demo="tasks">GET /v1/tasks?fields=id,title</button><button data-demo="dryrun">POST ?dry_run=true</button><button data-demo="heal422">Self-Healing 422</button><button data-demo="mcp">POST /mcp tools/list</button>`
    : `<button data-demo="openapi">GET /openapi.json</button><button data-demo="llms">GET /llms.txt</button><button data-demo="mcp">POST /mcp tools/list</button>`;
  return encoder.encode(`<!doctype html><html lang="en"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${pageTitle}</title><style>body{margin:0;font-family:system-ui,sans-serif;background:#f6f7f9;color:#0f172a}header{background:#fff;border-bottom:1px solid #e2e8f0;padding:18px 24px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px}main{max-width:1080px;margin:20px auto;padding:0 18px;display:grid;grid-template-columns:1fr 1fr;gap:16px}.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:16px}a.pill,button{font-family:ui-monospace,monospace;font-size:12px;padding:5px 10px;border:1px solid #e2e8f0;border-radius:8px;background:#fff;color:#0f172a;text-decoration:none;cursor:pointer}pre{background:#0f172a;color:#e2e8f0;padding:12px;border-radius:8px;overflow:auto;min-height:220px;font-size:12px}</style></head><body><header><div><h1>${heading}</h1><div>Compiled from Blood v${PROTOCOL.BLOOD_VERSION} to WebAssembly</div></div><div style="display:flex;gap:8px"><a class="pill" href="/openapi.json">/openapi.json</a><a class="pill" href="/llms.txt">/llms.txt</a><a class="pill" href="/.well-known/agent.json">/.well-known/agent.json</a><a class="pill" href="/health">/health</a></div></header><main><section class="card"><h2>Typed Route Registry</h2><div id="routes">Loading OpenAPI 3.1...</div></section><section class="card"><h2>AI-Native Edge Playground</h2><div id="demo-btns" style="display:flex;gap:8px;flex-wrap:wrap;margin-bottom:10px">${demos}</div><div style="margin-bottom:8px"><input id="bearer-token" type="password" placeholder="Optional Bearer token" style="width:100%;padding:6px;border:1px solid #e2e8f0;border-radius:6px"/></div><div id="meta" style="font-size:11px;margin-bottom:8px">Ready</div><pre id="out">// Response output</pre></section></main><script>function hdrs(){const el=document.getElementById('bearer-token');const t=el?el.value.trim():'';return t?{'Authorization':'Bearer '+t}:{};}async function hit(u,o){const t0=performance.now();const r=await fetch(u,o);const tx=await r.text();document.getElementById('meta').textContent=o.method+' '+u+' -> '+r.status+' ('+(performance.now()-t0).toFixed(1)+'ms)';document.getElementById('out').textContent=tx;}fetch('/openapi.json').then(r=>r.json()).then(s=>{const el=document.getElementById('routes');el.replaceChildren();for(const [p,ops] of Object.entries(s.paths||{})){for(const m of Object.keys(ops)){const d=document.createElement('div');d.style.padding='6px 0';d.textContent=m.toUpperCase()+' '+p;el.appendChild(d);}}});document.getElementById('demo-btns').addEventListener('click',ev=>{const b=ev.target&&ev.target.closest?ev.target.closest('button[data-demo]'):null;if(!b)return;const k=b.getAttribute('data-demo');const h=hdrs();if(k==='tasks')hit('/v1/tasks?fields=id,title',{method:'GET',headers:h});else if(k==='llms')hit('/llms.txt',{method:'GET',headers:h});else if(k==='dryrun')hit('/v1/tasks?dry_run=true',{method:'POST',headers:{...h,'Content-Type':'application/json'},body:JSON.stringify({title:'Preview task',priority:2,owner:'agent',tags:['dry-run'],max_tokens:512})});else if(k==='heal422')hit('/v1/tasks?dry_run=true',{method:'POST',headers:{...h,'Content-Type':'application/json'},body:JSON.stringify({title:'x',priority:99,owner:'',tags:[],max_tokens:8})});else if(k==='mcp')hit('/mcp',{method:'POST',headers:{...h,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/list'})});else hit('/openapi.json',{method:'GET',headers:h});});</script></body></html>`);
}

export interface HttpGuardCheckParams {
  rawPath: string; query: string; dryRunHdr: string; country: string;
  allowCountries: readonly string[]; denyCountries: readonly string[]; allowAsns: readonly number[];
  hasActualAsn: boolean; actualAsn: number; hasMinBotScore: boolean; minBotScore: number;
  hasActualBotScore: boolean; actualBotScore: number; mtlsRequired: boolean; mtlsVerified: boolean;
}

function isUnsafePath(rawPath: string): boolean {
  if (rawPath.includes("\0") || rawPath.includes("\\")) return true;
  const low = rawPath.toLowerCase();
  if (low.includes("%00") || low.includes("%5c") || low.includes("%252e") || low.includes("%2e%2e") || low.includes(".%2e") || low.includes("%2e.")) return true;
  for (const s of rawPath.split("/")) {
    if (s === "..") return true;
    if (s.includes("%")) {
      try {
        const dec = decodeURIComponent(s);
        if (dec === ".." || dec.includes("/") || dec.includes("\\") || dec.includes("\0")) return true;
      } catch { return true; }
    }
  }
  return false;
}

function parseBoolTok(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

export function evaluateHttpGuardPolicy(
  params: HttpGuardCheckParams,
  wasmHost?: { host: WasmMemoryHost; fn: WasmFrameFn | null; onPoison: () => void } | null
): EdgeGuardDecision {
  if (wasmHost?.fn) {
    const { buf, dv } = packU16Strings(9, [
      params.rawPath, params.query, params.dryRunHdr, params.country,
      params.allowCountries.map((c) => c.trim().toUpperCase()).filter(Boolean).join(","),
      params.denyCountries.map((c) => c.trim().toUpperCase()).filter(Boolean).join(","),
      params.allowAsns.map((n) => String(Math.trunc(n))).join(","),
    ]);
    buf[0] = PROTOCOL.POLICY_ABI_VERSION;
    buf[1] = 1;
    buf[2] = (params.mtlsRequired ? 1 : 0) | (params.mtlsVerified ? 2 : 0) | (params.hasMinBotScore ? 4 : 0) | (params.hasActualBotScore ? 8 : 0);
    buf[3] = Math.max(0, Math.min(255, Math.trunc(params.minBotScore)));
    buf[4] = Math.max(0, Math.min(255, Math.trunc(params.actualBotScore)));
    dv.setUint32(5, params.hasActualAsn && params.actualAsn >= 0 ? params.actualAsn >>> 0 : 0xffffffff, true);
    const out = callWasmFrame(wasmHost.host, wasmHost.fn, buf, 1024, wasmHost.onPoison);
    if (out.length >= 9 && out[0] === PROTOCOL.POLICY_ABI_VERSION) {
      const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const status = odv.getUint16(2, true);
      const dryRun = out[4] !== 0;
      const len = odv.getUint32(5, true);
      const payloadStr = len > 0 && 9 + len <= out.length ? decoder.decode(out.subarray(9, 9 + len)) : "";
      if (out[1] === 0) return { kind: "allow", dryRun };
      const raw = splitCodeAndError(payloadStr, PROTOCOL.ERRORS.INVALID_PATH);
      const code =
        raw.code === "COUNTRY_DENIED" || raw.code === "COUNTRY_NOT_ALLOWED"
          ? "GEO_BLOCKED"
          : raw.code === "ASN_NOT_ALLOWED"
            ? "ASN_BLOCKED"
            : raw.code === "BOT_SCORE_TOO_LOW"
              ? "BOT_SCORE_LOW"
              : raw.code === "MTLS_REQUIRED"
                ? "MTLS_CERT_REQUIRED"
                : raw.code;
      return { kind: "deny", status: status || PROTOCOL.FORBIDDEN, code, error: raw.error };
    }
  }
  if (isUnsafePath(params.rawPath)) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, code: PROTOCOL.ERRORS.INVALID_PATH, error: "Unsafe path rejected" };
  const rawCountry = params.country.trim().toUpperCase();
  if (params.allowCountries.length > 0) {
    const allowed = new Set(params.allowCountries.map((c) => c.trim().toUpperCase()).filter(Boolean));
    if (!rawCountry || !allowed.has(rawCountry)) return { kind: "deny", status: PROTOCOL.FORBIDDEN, code: "GEO_BLOCKED", error: `Request country '${rawCountry || "UNKNOWN"}' is not in the allowed region list` };
  }
  if (params.denyCountries.length > 0) {
    const denied = new Set(params.denyCountries.map((c) => c.trim().toUpperCase()).filter(Boolean));
    if (rawCountry && denied.has(rawCountry)) return { kind: "deny", status: PROTOCOL.FORBIDDEN, code: "GEO_BLOCKED", error: `Request country '${rawCountry}' is blocked by geo policy` };
  }
  if (params.allowAsns.length > 0 && (!params.hasActualAsn || !Number.isInteger(params.actualAsn) || !params.allowAsns.includes(params.actualAsn))) {
    return { kind: "deny", status: PROTOCOL.FORBIDDEN, code: "ASN_BLOCKED", error: `Request ASN '${params.hasActualAsn && Number.isInteger(params.actualAsn) ? params.actualAsn : "UNKNOWN"}' is not authorized` };
  }
  if (params.hasMinBotScore && (!params.hasActualBotScore || !Number.isFinite(params.actualBotScore) || params.actualBotScore < params.minBotScore)) {
    return { kind: "deny", status: PROTOCOL.FORBIDDEN, code: "BOT_SCORE_LOW", error: `Bot management score below minimum threshold (${params.minBotScore})` };
  }
  if (params.mtlsRequired && !params.mtlsVerified) return { kind: "deny", status: PROTOCOL.FORBIDDEN, code: "MTLS_CERT_REQUIRED", error: "Valid mTLS client certificate is required" };
  let dryRun = parseBoolTok(params.dryRunHdr);
  if (!dryRun && params.query) {
    for (const [k, v] of new URLSearchParams(params.query).entries()) {
      if (k.trim().toLowerCase() === "dry_run" && parseBoolTok(v)) { dryRun = true; break; }
    }
  }
  return { kind: "allow", dryRun };
}

function normalizeMcpFallback(rawBody: string, outerDryRun: boolean): NormalizedMcpEnvelope {
  let parsed: unknown;
  try { parsed = JSON.parse(rawBody); } catch { return { normalizedBody: rawBody, innerMethod: null, innerPath: null, innerPayload: null, effectiveDryRun: outerDryRun }; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { normalizedBody: JSON.stringify({ jsonrpc: "", id: null, id_is_number: false, is_notification: false, id_invalid: true, params_invalid: false, method: "", params: null }), innerMethod: null, innerPath: null, innerPayload: null, effectiveDryRun: outerDryRun };
  }
  const obj = parsed as Record<string, unknown>;
  const hasId = Object.prototype.hasOwnProperty.call(obj, "id");
  const idVal = obj.id;
  let idStr: string | null = null;
  let idIsNumber = false;
  let idInvalid = false;
  if (hasId) {
    if (idVal === null) idStr = null;
    else if (typeof idVal === "number" && Number.isFinite(idVal)) { idStr = String(idVal); idIsNumber = true; }
    else if (typeof idVal === "string") idStr = idVal;
    else idInvalid = true;
  }
  const method = typeof obj.method === "string" ? obj.method : "";
  const hasParams = Object.prototype.hasOwnProperty.call(obj, "params") && obj.params !== undefined;
  const paramsIsObj = hasParams && obj.params !== null && typeof obj.params === "object" && !Array.isArray(obj.params);
  if (!paramsIsObj) {
    return { normalizedBody: JSON.stringify({ jsonrpc: typeof obj.jsonrpc === "string" ? obj.jsonrpc : "", id: idStr, id_is_number: idIsNumber, is_notification: !hasId, id_invalid: idInvalid, params_invalid: hasParams, method, params: null }), innerMethod: null, innerPath: null, innerPayload: null, effectiveDryRun: outerDryRun };
  }
  const rawParams = obj.params as Record<string, unknown>;
  const toolName = typeof rawParams.name === "string" ? rawParams.name : null;
  const uri = typeof rawParams.uri === "string" ? rawParams.uri : null;
  let taskId = typeof rawParams.task_id === "string" ? rawParams.task_id : null;
  let innerDryRun = rawParams.dry_run === true;
  let fields = typeof rawParams.fields === "string" ? rawParams.fields : null;
  let tokenBudget = typeof rawParams.token_budget === "number" && Number.isFinite(rawParams.token_budget) ? Math.min(0xffffffff, Math.max(0, Math.floor(rawParams.token_budget))) : null;
  let argumentsJson = typeof rawParams.arguments_json === "string" ? rawParams.arguments_json : null;
  const hasArgs = Object.prototype.hasOwnProperty.call(rawParams, "arguments") && rawParams.arguments !== undefined;
  let argsInvalid = false;
  if (hasArgs) {
    if (rawParams.arguments === null || typeof rawParams.arguments !== "object" || Array.isArray(rawParams.arguments)) argsInvalid = true;
    else {
      const argsObj = { ...(rawParams.arguments as Record<string, unknown>) };
      if (typeof argsObj.task_id === "string") { taskId = argsObj.task_id; delete argsObj.task_id; }
      if (typeof argsObj.dry_run === "boolean") { if (argsObj.dry_run) innerDryRun = true; delete argsObj.dry_run; }
      if (typeof argsObj.fields === "string") { fields = argsObj.fields; delete argsObj.fields; }
      if (typeof argsObj.token_budget === "number" && Number.isFinite(argsObj.token_budget)) { tokenBudget = Math.min(0xffffffff, Math.max(0, Math.floor(argsObj.token_budget))); delete argsObj.token_budget; }
      argumentsJson = JSON.stringify(argsObj);
    }
  }
  const effectiveDryRun = outerDryRun || innerDryRun;
  const normalizedBody = JSON.stringify({
    jsonrpc: typeof obj.jsonrpc === "string" ? obj.jsonrpc : "", id: idStr, id_is_number: idIsNumber,
    is_notification: !hasId, id_invalid: idInvalid, params_invalid: argsInvalid, method,
    params: { name: toolName, uri, arguments_json: argumentsJson ?? "{}", task_id: taskId, dry_run: effectiveDryRun, fields, token_budget: tokenBudget },
  });
  const rt = method === "tools/call" && toolName ? CORE_MCP_TOOL_ROUTES.get(toolName) : undefined;
  return { normalizedBody, innerMethod: rt ? rt.method : null, innerPath: rt ? rt.pathTemplate.replace("{task_id}", taskId || "") : null, innerPayload: argumentsJson ?? "{}", effectiveDryRun };
}

function invokeNormalizeMcp(host: WasmMemoryHost, optFn: WasmFrameFn | null, onPoison: () => void, rawBody: string, outerDryRun: boolean): NormalizedMcpEnvelope {
  if (optFn) {
    const rawBytes = encoder.encode(rawBody);
    const frame = new Uint8Array(7 + rawBytes.length);
    frame[0] = PROTOCOL.POLICY_ABI_VERSION;
    frame[1] = 2;
    frame[2] = outerDryRun ? 1 : 0;
    new DataView(frame.buffer).setUint32(3, rawBytes.length >>> 0, true);
    frame.set(rawBytes, 7);
    const out = callWasmFrame(host, optFn, frame, Math.max(4096, rawBytes.length * 2 + 256), onPoison);
    if (out.length >= 9 && out[0] === PROTOCOL.POLICY_ABI_VERSION) {
      const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
      const status = odv.getUint16(2, true);
      const effDryRun = out[4] !== 0;
      const len = odv.getUint32(5, true);
      const bodyStr = len > 0 && 9 + len <= out.length ? decoder.decode(out.subarray(9, 9 + len)) : "";
      const decision: EdgeGuardDecision = out[1] === 0
        ? { kind: "allow", dryRun: effDryRun, normalizedMcpBody: bodyStr }
        : { kind: "deny", status: status || PROTOCOL.BAD_REQUEST, ...splitCodeAndError(bodyStr, PROTOCOL.ERRORS.JSON_DECODE_ERROR) };
      switch (decision.kind) {
        case "allow":
          if (decision.normalizedMcpBody) {
            const p = JSON.parse(decision.normalizedMcpBody) as { normalizedBody: string; innerMethod: string | null; innerPath: string | null; innerPayload: string | null };
            return { normalizedBody: p.normalizedBody, innerMethod: p.innerMethod, innerPath: p.innerPath, innerPayload: p.innerPayload, effectiveDryRun: decision.dryRun };
          }
          break;
        case "deny":
          return { normalizedBody: rawBody, innerMethod: null, innerPath: null, innerPayload: null, effectiveDryRun: outerDryRun };
        default:
          return assertExhaustive(decision, "EdgeGuardDecision");
      }
    }
  }
  return normalizeMcpFallback(rawBody, outerDryRun);
}

export interface RpcPolicyFrameInput {
  op: 1 | 2; nowMs: number; parentExpMs: number; parentBudget: number; reqBudget: number; ttlMs: number;
  parentHop: number; maxHops: number; tenantId: string; principal: string; traceId: string;
  callerService: string; targetService: string; expectedAndReqScope: string; scopesPair: string;
}

export function invokeRpcPolicyWasm(host: WasmMemoryHost, fn: WasmFrameFn, onPoison: () => void, input: RpcPolicyFrameInput): RpcAttenuationResult | null {
  if (
    !Number.isFinite(input.nowMs) ||
    !Number.isFinite(input.parentExpMs) ||
    !Number.isFinite(input.parentBudget) ||
    !Number.isFinite(input.reqBudget) ||
    !Number.isFinite(input.ttlMs) ||
    !Number.isFinite(input.parentHop) ||
    !Number.isFinite(input.maxHops)
  ) {
    return null;
  }
  const { buf, dv } = packU16Strings(44, [input.tenantId, input.principal, input.traceId, input.callerService, input.targetService, input.expectedAndReqScope, input.scopesPair]);
  buf[0] = PROTOCOL.POLICY_ABI_VERSION;
  buf[1] = input.op;
  dv.setBigUint64(2, BigInt(Math.max(0, Math.trunc(input.nowMs))), true);
  dv.setBigUint64(10, BigInt(Math.max(0, Math.trunc(input.parentExpMs))), true);
  dv.setBigInt64(18, BigInt(Math.trunc(input.parentBudget)), true);
  dv.setBigInt64(26, BigInt(Math.trunc(input.reqBudget)), true);
  dv.setBigInt64(34, BigInt(Math.trunc(input.ttlMs)), true);
  buf[42] = Math.max(0, Math.min(255, Math.trunc(input.parentHop)));
  buf[43] = Math.max(0, Math.min(255, Math.trunc(input.maxHops)));
  const out = callWasmFrame(host, fn, buf, 2048, onPoison);
  if (out.length < 8 || out[0] !== PROTOCOL.POLICY_ABI_VERSION) return null;
  const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  if (out[1] !== 0) {
    const status = odv.getUint16(2, true);
    const codeLen = odv.getUint16(4, true);
    const errLen = odv.getUint16(6, true);
    const code = 8 + codeLen + errLen <= out.length ? decoder.decode(out.subarray(8, 8 + codeLen)) : PROTOCOL.ERRORS.CAP_DENIED;
    const error = 8 + codeLen + errLen <= out.length ? decoder.decode(out.subarray(8 + codeLen, 8 + codeLen + errLen)) : code;
    return { kind: "deny", status: status || PROTOCOL.FORBIDDEN, code, error };
  }
  if (out.length < 21) return null;
  const expMs = Number(odv.getBigUint64(2, true));
  const remainingBudget = Number(odv.getBigInt64(10, true));
  const nextHopCount = out[18]!;
  const sLen = odv.getUint16(19, true);
  const csv = sLen > 0 && 21 + sLen <= out.length ? decoder.decode(out.subarray(21, 21 + sLen)) : "";
  return { kind: "allow", scopes: csv ? csv.split(",").filter(Boolean) : [], remainingBudget, nextHopCount, expMs };
}

export interface OAuthPolicyFrameInput { op: 1 | 2 | 3 | 4; flags: number; nowSec: number; expSec: number; strings: readonly string[]; }

export function invokeOAuthPolicyWasm(host: WasmMemoryHost, fn: WasmFrameFn, onPoison: () => void, input: OAuthPolicyFrameInput): OAuthPolicyDecision | null {
  const { buf, dv } = packU16Strings(19, input.strings);
  buf[0] = PROTOCOL.POLICY_ABI_VERSION;
  buf[1] = input.op;
  buf[2] = input.flags & 0xff;
  dv.setBigUint64(3, BigInt(Math.max(0, Math.trunc(input.nowSec))), true);
  dv.setBigUint64(11, BigInt(Math.max(0, Math.trunc(input.expSec))), true);
  const out = callWasmFrame(host, fn, buf, 4096, onPoison);
  if (out.length < 9 || out[0] !== PROTOCOL.POLICY_ABI_VERSION) return null;
  const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const kindCode = out[1];
  const status = odv.getUint16(2, true);
  const grantedScopeCode = out[4];
  const len = odv.getUint32(5, true);
  const payload = len > 0 && 9 + len <= out.length ? decoder.decode(out.subarray(9, 9 + len)) : "";
  if (kindCode === 0) return { kind: "allow_metadata", status: 200, bodyJson: payload };
  if (kindCode === 1) {
    const p = JSON.parse(payload) as { client_name?: string; redirect_uris?: string[] };
    return { kind: "allow_client", status: 201, clientName: p.client_name || "mcp-client", redirectUris: Array.isArray(p.redirect_uris) ? p.redirect_uris : [] };
  }
  if (kindCode === 2) return { kind: "allow_authorize", grantedScope: grantedScopeCode === 2 ? "admin" : grantedScopeCode === 1 ? "standard" : "read_only" };
  if (kindCode === 3) {
    const p = JSON.parse(payload || "{}") as { expires_in?: number };
    return { kind: "allow_token", expiresInSec: typeof p.expires_in === "number" && p.expires_in > 0 ? p.expires_in : 3600 };
  }
  const p = JSON.parse(payload || "{}") as { error?: string; error_description?: string };
  return { kind: "deny", status: status || PROTOCOL.BAD_REQUEST, error: p.error || "invalid_request", errorDescription: p.error_description || "OAuth request denied" };
}

function parseCapOutcome(outBytes: Uint8Array): CapOutcome {
  if (outBytes.length < 8 || outBytes[0] !== PROTOCOL.CAP_ABI_VERSION) throw new Error("Malformed capability ABI output frame");
  const odv = new DataView(outBytes.buffer, outBytes.byteOffset, outBytes.byteLength);
  const outcome = outBytes[1];
  if (outcome === 0 || outcome === 2) {
    const status = odv.getUint16(2, true);
    const blen = odv.getUint32(4, true);
    if (8 + blen > outBytes.length) throw new Error(`Malformed capability ABI bodyLen overflow: ${blen}`);
    return { kind: outcome === 0 ? "done" : "denied", status, bodyBytes: outBytes.slice(8, 8 + blen) };
  }
  if (outcome !== 1 || outBytes.length < 14) throw new Error(`Malformed capability ABI need_effects frame`);
  const stepIdx = odv.getUint16(2, true);
  const effCount = odv.getUint16(4, true);
  let pos = 14 + odv.getUint32(6, true);
  if (pos > outBytes.length) throw new Error("Malformed capability ABI contLen overflow");
  const effects: CapEffectFrame[] = [];
  for (let i = 0; i < effCount; i++) {
    if (pos + 12 > outBytes.length) throw new Error("Malformed capability ABI effect header overflow");
    const reqId = odv.getUint16(pos, true);
    const domain = outBytes[pos + 2]!;
    const opcode = outBytes[pos + 3]!;
    const flags = outBytes[pos + 4]!;
    const bLen = odv.getUint16(pos + 6, true);
    const pLen = odv.getUint32(pos + 8, true);
    const bStart = pos + 12;
    const pStart = bStart + bLen;
    if (pStart + pLen > outBytes.length) throw new Error("Malformed capability ABI effect slice overflow");
    effects.push({ reqId, domain, opcode, flags, binding: decoder.decode(outBytes.subarray(bStart, pStart)), payload: outBytes.slice(pStart, pStart + pLen) });
    pos = pStart + pLen;
  }
  return { kind: "need_effects", stepIdx, effects };
}

function capOutcomeToResult(decision: CapOutcome): CapStepResult {
  switch (decision.kind) {
    case "done": return { outcome: "done", status: decision.status, bodyBytes: decision.bodyBytes };
    case "denied": return { outcome: "denied", status: decision.status, bodyBytes: decision.bodyBytes };
    case "need_effects": return { outcome: "need_effects", stepIdx: decision.stepIdx, effects: decision.effects };
    default: return assertExhaustive(decision, "CapOutcome");
  }
}

export interface CapStepOpts {
  stepIdx: number; scopeCode: number; dryRun: boolean; approvalVerified: boolean;
  allowedCaps: number; domain: number; opcode: number; reqFlags?: number | undefined;
  binding: string; payload: Uint8Array;
}

function buildCapStepFrame(opts: CapStepOpts): Uint8Array {
  const bindingBytes = encoder.encode(opts.binding);
  if (opts.stepIdx < 0 || opts.stepIdx > 255) throw new RangeError(`capStep stepIdx out of u8 range: ${opts.stepIdx}`);
  if (bindingBytes.length > 0xffff) throw new RangeError(`capStep binding exceeds 65535 bytes`);
  const frame = new Uint8Array(18 + bindingBytes.length + opts.payload.length);
  const dv = new DataView(frame.buffer);
  frame[0] = PROTOCOL.CAP_ABI_VERSION;
  frame[1] = opts.stepIdx & 0xff;
  frame[2] = opts.scopeCode & 0xff;
  frame[3] = (opts.dryRun ? 1 : 0) | (opts.approvalVerified ? 2 : 0);
  dv.setUint32(4, opts.allowedCaps >>> 0, true);
  dv.setUint32(8, ((opts.domain & 0xff) | ((opts.opcode & 0xff) << 8) | (((opts.reqFlags ?? 0) & 0xff) << 16)) >>> 0, true);
  dv.setUint16(12, bindingBytes.length, true);
  dv.setUint32(14, opts.payload.length >>> 0, true);
  frame.set(bindingBytes, 18);
  frame.set(opts.payload, 18 + bindingBytes.length);
  return frame;
}

export function methodToCode(method: string): number {
  switch (method) {
    case "GET": return 0;
    case "POST": return 1;
    case "PATCH": return 2;
    case "DELETE": return 3;
    case "OPTIONS": return 4;
    case "PUT": return 5;
    default: return 255;
  }
}
export function scopeToCode(scope: string): number { return scope === "admin" ? 2 : scope === "standard" ? 1 : 0; }
export function formatToCode(fmt: string): number { return fmt === "compact" || fmt === "toon" ? 1 : fmt === "ndjson" || fmt === "jsonl" ? 2 : 0; }

export function encodeTasksBinary(tasks: TaskItem[]): Uint8Array | null {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (const t of tasks) {
    const idRawB = encoder.encode(t.id);
    const kvs: readonly Uint8Array[] = [
      encoder.encode(`"id":${JSON.stringify(t.id)}`), encoder.encode(`"title":${JSON.stringify(t.title)}`),
      encoder.encode(`"priority":${t.priority}`), encoder.encode(`"status":${JSON.stringify(t.status)}`),
      encoder.encode(`"owner":${JSON.stringify(t.owner)}`), encoder.encode(`"tags":${JSON.stringify(t.tags)}`),
      encoder.encode(`"max_tokens":${t.max_tokens}`),
    ];
    const fullB = encoder.encode(`{"id":${JSON.stringify(t.id)},"title":${JSON.stringify(t.title)},"priority":${t.priority},"status":${JSON.stringify(t.status)},"owner":${JSON.stringify(t.owner)},"tags":${JSON.stringify(t.tags)},"max_tokens":${t.max_tokens}}`);
    if (idRawB.length > 65535 || fullB.length > 65535) return null;
    let bodyLen = 2 + fullB.length;
    for (const kv of kvs) {
      if (kv.length > 65535) return null;
      bodyLen += 2 + kv.length;
    }
    const recLen = 6 + idRawB.length + bodyLen;
    const buf = new Uint8Array(recLen);
    const dv = new DataView(buf.buffer);
    let o = 0;
    dv.setUint16(o, idRawB.length, true); o += 2; buf.set(idRawB, o); o += idRawB.length;
    dv.setUint32(o, bodyLen >>> 0, true); o += 4;
    dv.setUint16(o, fullB.length, true); o += 2; buf.set(fullB, o); o += fullB.length;
    for (const kv of kvs) { dv.setUint16(o, kv.length, true); o += 2; buf.set(kv, o); o += kv.length; }
    parts.push(buf);
    total += recLen;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export class DrippyWasmKernel implements ShardKernelHost {
  private readonly exports: CoreRequiredExports;
  private readonly opt: OptionalPolicyExports;
  private readonly scratchInPtr: number;
  private readonly scratchOutPtr: number;
  private tasksPtr: number;
  private tasksCap = INITIAL_TASKS_CAP;
  private tasksLen = 0;
  private tasksCount = 0;
  private residentTasksRef: Uint8Array | null = null;
  private cachedBuf: ArrayBuffer;
  private memU8: Uint8Array;
  private cachedOpenapiBytes: Uint8Array | null = null;
  private cachedLlmsBytes: Uint8Array | null = null;
  private cachedAgentCardBytes: Uint8Array | null = null;
  private cachedDocsBytes: Uint8Array | null = null;
  private poisoned = false;

  constructor(wasmModule: WebAssembly.Module, preInstantiated?: WebAssembly.Instance) {
    const instance = preInstantiated ?? new WebAssembly.Instance(wasmModule, {});
    this.exports = assertWasmExports<CoreRequiredExports>(instance.exports, ["core"]);
    this.opt = resolveOptionalPolicies(instance.exports);
    callCtorsIfPresent(instance.exports);
    this.scratchInPtr = allocHost(this.exports, SCRATCH_IN_CAP);
    this.scratchOutPtr = allocHost(this.exports, SCRATCH_OUT_CAP);
    this.tasksPtr = allocHost(this.exports, this.tasksCap);
    this.cachedBuf = this.exports.memory.buffer;
    this.memU8 = new Uint8Array(this.cachedBuf);
  }

  get isPoisoned(): boolean { return this.poisoned; }
  get memoryByteLength(): number { return this.exports.memory.buffer.byteLength; }
  _testMarkPoisoned(): void { this.poisoned = true; }
  private markPoisoned = (): void => { this.poisoned = true; };

  private mem(): Uint8Array {
    const buf = this.exports.memory.buffer;
    if (buf !== this.cachedBuf) { this.cachedBuf = buf; this.memU8 = new Uint8Array(buf); }
    return this.memU8;
  }

  private writeStrFast(str: string, mem: Uint8Array, offset: number, maxCap: number): number {
    const len = str.length;
    if (len === 0) return 0;
    if (len <= maxCap) {
      for (let i = 0; i < len; i++) {
        const c = str.charCodeAt(i);
        if (c >= 128) return encoder.encodeInto(str, mem.subarray(offset, offset + maxCap)).written;
        mem[offset + i] = c;
      }
      return len;
    }
    return encoder.encodeInto(str, mem.subarray(offset, offset + maxCap)).written;
  }

  syncTasksBinary(tasksBin: Uint8Array, count: number): void {
    if (this.residentTasksRef === tasksBin && this.tasksCount === count) return;
    if (tasksBin.length > this.tasksCap) {
      const oldPtr = this.tasksPtr;
      const oldCap = this.tasksCap;
      const nextCap = Math.max(tasksBin.length + 4096, oldCap * 2);
      const nextPtr = allocHost(this.exports, nextCap);
      if (!this.poisoned) this.exports.blood_free(oldPtr, oldCap);
      this.tasksPtr = nextPtr;
      this.tasksCap = nextCap;
    }
    this.mem().set(tasksBin, this.tasksPtr);
    this.tasksLen = tasksBin.length;
    this.tasksCount = count;
    this.residentTasksRef = tasksBin;
  }

  fastDispatchRaw(
    methodCode: number, scopeCode: number, formatCode: number, dryRun: boolean, approvalVerified: boolean,
    tokenBudget: number, remainingBudget: number, nextId: number, path: string, fields: string, bodyBytes: Uint8Array
  ): {
    status: number; ctCode: number; flags: number; routeCode: number; tierCode: number;
    budgetSpent: number; cacheCode: number; tokensEst: number; bodyStart: number; bodyLen: number; mem: Uint8Array;
  } | null {
    if (nextId > 0xffffffff || nextId < 0) return null;
    if (path.length * 3 + fields.length * 3 + bodyBytes.length > SCRATCH_IN_CAP) return null;
    const mem = this.mem();
    let off = this.scratchInPtr;
    const pathPtr = off;
    const pathLen = this.writeStrFast(path, mem, off, SCRATCH_IN_CAP);
    off += pathLen;
    const fieldsPtr = off;
    const fieldsLen = fields.length === 0 ? 0 : this.writeStrFast(fields, mem, off, SCRATCH_IN_CAP - pathLen);
    off += fieldsLen;
    const bodyPtr = off;
    if (bodyBytes.length > 0) mem.set(bodyBytes, off);
    const flagsByte = (dryRun ? 1 : 0) | (approvalVerified ? 2 : 0);
    const packedMeta = (methodCode & 0xff) | ((scopeCode & 0xff) << 8) | ((formatCode & 0xff) << 16) | ((flagsByte & 0xff) << 24);
    let written: number;
    try {
      written = this.exports.drippy_fast_exec(
        packedMeta >>> 0,
        Math.min(0xffffffff, Math.max(0, Math.floor(tokenBudget))) >>> 0,
        Math.min(0xffffffff, Math.max(0, Math.floor(remainingBudget))) >>> 0,
        nextId >>> 0, this.tasksCount >>> 0, pathPtr, pathLen, fieldsPtr, fieldsLen,
        this.tasksPtr, this.tasksLen, bodyPtr, bodyBytes.length, this.scratchOutPtr, SCRATCH_OUT_CAP
      );
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) this.poisoned = true;
      throw err;
    }
    if (written < 16 || written > SCRATCH_OUT_CAP) return null;
    const outMem = this.mem();
    const o = this.scratchOutPtr;
    const resBodyLen = (outMem[o + 12]! | (outMem[o + 13]! << 8) | (outMem[o + 14]! << 16) | (outMem[o + 15]! << 24)) >>> 0;
    if (16 + resBodyLen > written || 16 + resBodyLen > SCRATCH_OUT_CAP) return null;
    return {
      status: outMem[o]! | (outMem[o + 1]! << 8), ctCode: outMem[o + 2]!, flags: outMem[o + 3]!,
      routeCode: outMem[o + 4]!, tierCode: outMem[o + 5]!, budgetSpent: outMem[o + 6]!, cacheCode: outMem[o + 7]!,
      tokensEst: (outMem[o + 8]! | (outMem[o + 9]! << 8) | (outMem[o + 10]! << 16) | (outMem[o + 11]! << 24)) >>> 0,
      bodyStart: o + 16, bodyLen: resBodyLen, mem: outMem,
    };
  }

  fastDispatch(req: FastDispatchInput): FastDispatchResult | null {
    this.syncTasksBinary(req.tasksBin, req.tasksCount);
    const raw = this.fastDispatchRaw(req.methodCode, req.scopeCode, req.formatCode, req.dryRun, req.approvalVerified, req.tokenBudget, req.remainingBudget, req.nextId, req.path, req.fields, req.bodyBytes);
    if (!raw) return null;
    return {
      status: raw.status, contentType: CONTENT_TYPES[raw.ctCode] ?? CONTENT_TYPES[0],
      routeId: ROUTE_NAMES[raw.routeCode] ?? "unknown", safetyTier: TIER_NAMES[raw.tierCode] ?? "read_only",
      budgetSpent: raw.budgetSpent, cacheControl: CACHE_HEADERS[raw.cacheCode] ?? "no-store",
      tokensEst: raw.tokensEst, truncated: (raw.flags & 1) !== 0, dryRun: (raw.flags & 2) !== 0,
      selfHealing: (raw.flags & 4) !== 0, bodyBytes: raw.mem.slice(raw.bodyStart, raw.bodyStart + raw.bodyLen),
    };
  }

  handle(input: EngineInput): EngineOutput { return callJsonFrame(this.exports, this.exports.drippy_handle, input, 32768, this.markPoisoned); }
  mutateEval(input: MutationEvalInput): MutationEvalOutput { return callJsonFrame(this.exports, this.exports.drippy_mutate_eval, input, 32768, this.markPoisoned); }
  mutateUndo(input: MutationUndoInput): MutationEvalOutput { return callJsonFrame(this.exports, this.exports.drippy_mutate_undo, input, 32768, this.markPoisoned); }
  hasShardPolicyExports(): boolean { return true; }
  hasShardRouteCheck(): boolean { return true; }
  shardRouteCheck(input: ShardRouteCheckInput): ShardRouteCheckOutput { return callJsonFrame(this.exports, this.exports.drippy_shard_route_check, input, 16384, this.markPoisoned); }
  shardMutatePlan(input: Record<string, unknown>): Record<string, unknown> { return callJsonFrame(this.exports, this.exports.drippy_shard_mutate_plan, input, 32768, this.markPoisoned); }
  shardCommitPlan(input: Record<string, unknown>): Record<string, unknown> { return callJsonFrame(this.exports, this.exports.drippy_shard_commit_plan, input, 32768, this.markPoisoned); }
  shardAbortPlan(input: Record<string, unknown>): Record<string, unknown> { return callJsonFrame(this.exports, this.exports.drippy_shard_abort_plan, input, 8192, this.markPoisoned); }
  shardUndoPlan(input: Record<string, unknown>): Record<string, unknown> { return callJsonFrame(this.exports, this.exports.drippy_shard_undo_plan, input, 32768, this.markPoisoned); }
  outboxPolicy(input: OutboxPolicyInput): OutboxPolicyOutput { return callJsonFrame(this.exports, this.exports.drippy_outbox_policy, input, 4096, this.markPoisoned); }
  upcastEntity(input: UpcastEntityInput): UpcastEntityOutput { return callJsonFrame(this.exports, this.exports.drippy_upcast_entity, input, 8192, this.markPoisoned); }

  capOutcome(opts: CapStepOpts): CapOutcome {
    return parseCapOutcome(callWasmFrame(this.exports, this.exports.drippy_cap_step, buildCapStepFrame(opts), 4096, this.markPoisoned));
  }
  capStep(opts: CapStepOpts): CapStepResult { return capOutcomeToResult(this.capOutcome(opts)); }

  async runCapabilityTrampoline(opts: {
    scopeCode: number; dryRun: boolean; approvalVerified: boolean; allowedCaps: number;
    allowedBindings: Set<string>; domain: number; opcode: number; binding: string;
    payload: Uint8Array; maxSteps?: number | undefined; executor: (eff: CapEffectReq) => Promise<Uint8Array>;
  }): Promise<CapStepResult> {
    const maxSteps = Math.min(16, Math.max(1, opts.maxSteps ?? PROTOCOL.MAX_CAP_STEPS));
    let stepIdx = 0;
    let payload = opts.payload;
    while (stepIdx < maxSteps) {
      const decision = this.capOutcome({ stepIdx, scopeCode: opts.scopeCode, dryRun: opts.dryRun, approvalVerified: opts.approvalVerified, allowedCaps: opts.allowedCaps, domain: opts.domain, opcode: opts.opcode, binding: opts.binding, payload });
      switch (decision.kind) {
        case "done":
        case "denied":
          return capOutcomeToResult(decision);
        case "need_effects": {
          for (const eff of decision.effects) {
            if (opts.dryRun && (eff.flags & 1) !== 1) return { outcome: "denied", status: PROTOCOL.FORBIDDEN, bodyBytes: encoder.encode('{"error":"Mutating capability blocked during dry_run","code":"CAP_DRY_RUN_BLOCKED"}') };
            if (!opts.allowedBindings.has(eff.binding) && !opts.allowedBindings.has("*")) return { outcome: "denied", status: PROTOCOL.FORBIDDEN, bodyBytes: encoder.encode(`{"error":"Capability binding not declared","code":"${PROTOCOL.ERRORS.CAP_BINDING_DENIED}"}`) };
          }
          const results = await Promise.all(decision.effects.map((eff) => opts.executor(eff)));
          payload = results[0] ?? new Uint8Array(0);
          stepIdx = decision.stepIdx || stepIdx + 1;
          break;
        }
        default:
          return assertExhaustive(decision, "CapOutcome");
      }
    }
    return { outcome: "denied", status: PROTOCOL.INTERNAL_ERROR, bodyBytes: encoder.encode(`{"error":"Capability trampoline maxSteps exceeded","code":"${PROTOCOL.ERRORS.CAP_MAX_STEPS}"}`) };
  }

  docsHtmlBytes(serviceName = "", serviceVersion = "", showCoreDemos = true): Uint8Array {
    if (!serviceName && !serviceVersion && showCoreDemos) {
      if (!this.cachedDocsBytes) this.cachedDocsBytes = invokeDocsHtmlBytes(this.exports, this.opt.drippy_docs_html, this.markPoisoned, "", "", true);
      return this.cachedDocsBytes;
    }
    return invokeDocsHtmlBytes(this.exports, this.opt.drippy_docs_html, this.markPoisoned, serviceName, serviceVersion, showCoreDemos);
  }
  checkHttpGuard(params: HttpGuardCheckParams): EdgeGuardDecision { return evaluateHttpGuardPolicy(params, { host: this.exports, fn: this.opt.drippy_http_guard, onPoison: this.markPoisoned }); }
  normalizeMcp(rawBody: string, outerDryRun: boolean): NormalizedMcpEnvelope { return invokeNormalizeMcp(this.exports, this.opt.drippy_http_guard, this.markPoisoned, rawBody, outerDryRun); }
  evalRpcPolicy(input: RpcPolicyFrameInput): RpcAttenuationResult | null { return this.opt.drippy_rpc_policy ? invokeRpcPolicyWasm(this.exports, this.opt.drippy_rpc_policy, this.markPoisoned, input) : null; }
  evalOAuthPolicy(input: OAuthPolicyFrameInput): OAuthPolicyDecision | null { return this.opt.drippy_oauth_policy ? invokeOAuthPolicyWasm(this.exports, this.opt.drippy_oauth_policy, this.markPoisoned, input) : null; }
  callFabricPolicyRaw(frame: Uint8Array, initialCap = 4096): Uint8Array | null { return this.opt.drippy_fabric_policy ? callWasmFrame(this.exports, this.opt.drippy_fabric_policy, frame, initialCap, this.markPoisoned) : null; }
  openapiBytes(): Uint8Array { return (this.cachedOpenapiBytes ??= readStaticWasmBytes(this.exports, this.exports.drippy_openapi, 16384, this.markPoisoned)); }
  llmsTxtBytes(): Uint8Array { return (this.cachedLlmsBytes ??= readStaticWasmBytes(this.exports, this.exports.drippy_llms_txt, 8192, this.markPoisoned)); }
  agentCardBytes(): Uint8Array { return (this.cachedAgentCardBytes ??= readStaticWasmBytes(this.exports, this.exports.drippy_agent_card, 4096, this.markPoisoned)); }
  openapi(): string { return decoder.decode(this.openapiBytes()); }
  llmsTxt(): string { return decoder.decode(this.llmsTxtBytes()); }
  agentCard(): string { return decoder.decode(this.agentCardBytes()); }

  benchRouteMatch(methodCode: number, pathStr: string, iterations: number, batched = true): { matchedRouteId: number; iterations: number; elapsedUs: number; mode: "in-wasm-batch" | "js-per-call"; } {
    const encRes = encoder.encodeInto(pathStr, this.mem().subarray(this.scratchInPtr, this.scratchInPtr + 4096));
    if (encRes.read !== pathStr.length) throw new Error(`benchRouteMatch path exceeds 4096 bytes`);
    const t0 = performance.now();
    let last = -1;
    if (batched) last = this.exports.drippy_bench_router_batch(methodCode, this.scratchInPtr, encRes.written, iterations >>> 0);
    else for (let i = 0; i < iterations; i++) last = this.exports.drippy_route_match_bench(methodCode, this.scratchInPtr, encRes.written);
    return { matchedRouteId: last, iterations, elapsedUs: Math.round((performance.now() - t0) * 1000), mode: batched ? "in-wasm-batch" : "js-per-call" };
  }
}

export class PrintedWasmKernel implements ShardKernelHost {
  private readonly ex: PrintedRequiredExports;
  private readonly opt: OptionalPolicyExports;
  private readonly optCapStep: WasmFrameFn | null;
  private readonly optMutatePlan: WasmFrameFn | null;
  private readonly optCommitPlan: WasmFrameFn | null;
  private readonly optAbortPlan: WasmFrameFn | null;
  private readonly optUndoPlan: WasmFrameFn | null;
  private readonly optOutboxPolicy: WasmFrameFn | null;
  private readonly optUpcastEntity: WasmFrameFn | null;
  private scratchOutPtr = 0;
  private openapiCache: Uint8Array | null = null;
  private llmsCache: Uint8Array | null = null;
  private cardCache: Uint8Array | null = null;
  private poisoned = false;

  constructor(mod: WebAssembly.Module, preInstantiated?: WebAssembly.Instance) {
    const inst = preInstantiated ?? new WebAssembly.Instance(mod, {});
    this.ex = assertWasmExports<PrintedRequiredExports>(inst.exports, ["base"]);
    this.opt = resolveOptionalPolicies(inst.exports);
    this.optCapStep = getOptFrameExport(inst.exports, "drippy_cap_step");
    this.optMutatePlan = getOptFrameExport(inst.exports, "drippy_shard_mutate_plan");
    this.optCommitPlan = getOptFrameExport(inst.exports, "drippy_shard_commit_plan");
    this.optAbortPlan = getOptFrameExport(inst.exports, "drippy_shard_abort_plan");
    this.optUndoPlan = getOptFrameExport(inst.exports, "drippy_shard_undo_plan");
    this.optOutboxPolicy = getOptFrameExport(inst.exports, "drippy_outbox_policy");
    this.optUpcastEntity = getOptFrameExport(inst.exports, "drippy_upcast_entity");
    callCtorsIfPresent(inst.exports);
  }

  get isPoisoned(): boolean { return this.poisoned; }
  get memoryByteLength(): number { return this.ex.memory.buffer.byteLength; }
  _testMarkPoisoned(): void { this.poisoned = true; }
  private markPoisoned = (): void => { this.poisoned = true; };

  private callOptJson<TOut>(fn: WasmFrameFn | null, name: string, payload: unknown, initialCap = 32768): TOut {
    if (!fn) throw new Error(`[WASM_ABI_MISMATCH] Optional WASM export '${name}' not present`);
    return callJsonFrame(this.ex, fn, payload, initialCap, this.markPoisoned);
  }

  openapiBytes(): Uint8Array { return (this.openapiCache ??= readStaticWasmBytes(this.ex, this.ex.drippy_openapi, 16384, this.markPoisoned)); }
  llmsBytes(): Uint8Array { return (this.llmsCache ??= readStaticWasmBytes(this.ex, this.ex.drippy_llms_txt, 8192, this.markPoisoned)); }
  agentCardBytes(): Uint8Array { return (this.cardCache ??= readStaticWasmBytes(this.ex, this.ex.drippy_agent_card, 4096, this.markPoisoned)); }
  docsHtmlBytes(serviceName: string, serviceVersion: string, showCoreDemos = false): Uint8Array {
    return invokeDocsHtmlBytes(this.ex, this.opt.drippy_docs_html, this.markPoisoned, serviceName, serviceVersion, showCoreDemos);
  }
  checkHttpGuard(params: HttpGuardCheckParams): EdgeGuardDecision { return evaluateHttpGuardPolicy(params, { host: this.ex, fn: this.opt.drippy_http_guard, onPoison: this.markPoisoned }); }
  evalRpcPolicy(input: RpcPolicyFrameInput): RpcAttenuationResult | null { return this.opt.drippy_rpc_policy ? invokeRpcPolicyWasm(this.ex, this.opt.drippy_rpc_policy, this.markPoisoned, input) : null; }
  evalOAuthPolicy(input: OAuthPolicyFrameInput): OAuthPolicyDecision | null { return this.opt.drippy_oauth_policy ? invokeOAuthPolicyWasm(this.ex, this.opt.drippy_oauth_policy, this.markPoisoned, input) : null; }
  hasServicePolicy(): boolean { return this.opt.drippy_service_policy !== null; }
  callServicePolicyRaw(frame: Uint8Array, initialCap = 8192): Uint8Array | null { return this.opt.drippy_service_policy ? callWasmFrame(this.ex, this.opt.drippy_service_policy, frame, initialCap, this.markPoisoned) : null; }
  callFabricPolicyRaw(frame: Uint8Array, initialCap = 4096): Uint8Array | null { return this.opt.drippy_fabric_policy ? callWasmFrame(this.ex, this.opt.drippy_fabric_policy, frame, initialCap, this.markPoisoned) : null; }
  hasShardPolicyExports(): boolean { return this.optMutatePlan !== null; }
  hasShardRouteCheck(): boolean { return this.opt.drippy_shard_route_check !== null; }
  shardRouteCheck(input: ShardRouteCheckInput): ShardRouteCheckOutput { return this.callOptJson(this.opt.drippy_shard_route_check, "drippy_shard_route_check", input, 16384); }
  shardMutatePlan(input: Record<string, unknown>): Record<string, unknown> { return this.callOptJson(this.optMutatePlan, "drippy_shard_mutate_plan", input, 32768); }
  shardCommitPlan(input: Record<string, unknown>): Record<string, unknown> { return this.callOptJson(this.optCommitPlan, "drippy_shard_commit_plan", input, 32768); }
  shardAbortPlan(input: Record<string, unknown>): Record<string, unknown> { return this.callOptJson(this.optAbortPlan, "drippy_shard_abort_plan", input, 8192); }
  shardUndoPlan(input: Record<string, unknown>): Record<string, unknown> { return this.callOptJson(this.optUndoPlan, "drippy_shard_undo_plan", input, 32768); }
  outboxPolicy(input: OutboxPolicyInput): OutboxPolicyOutput { return this.callOptJson(this.optOutboxPolicy, "drippy_outbox_policy", input, 4096); }
  serviceOutboxPolicyStep(input: OutboxPolicyInput): OutboxPolicyOutput {
    if (this.opt.drippy_service_policy) {
      return invokeServiceOutboxPolicyWasm(this.ex, this.opt.drippy_service_policy, this.markPoisoned, input);
    }
    if (this.optOutboxPolicy) {
      return this.outboxPolicy(input);
    }
    throw new Error("[WASM_ABI_MISMATCH] Neither drippy_service_policy nor drippy_outbox_policy is exported");
  }
  upcastEntity(input: UpcastEntityInput): UpcastEntityOutput { return this.callOptJson(this.optUpcastEntity, "drippy_upcast_entity", input, 8192); }
  hasCapStep(): boolean { return this.optCapStep !== null; }

  routeMeta(methodCode: number, pathBytes: Uint8Array): { routeIdx: number; isIdempotent: boolean; tier: number; hmacSecretIdx: number } {
    const allocLen = Math.max(1, pathBytes.length);
    const ptr = allocHost(this.ex, allocLen);
    try {
      if (pathBytes.length > 0) new Uint8Array(this.ex.memory.buffer).set(pathBytes, ptr);
      const packed = this.ex.drippy_route_meta(methodCode, ptr, pathBytes.length);
      if (packed < 0) return { routeIdx: -1, isIdempotent: false, tier: 0, hmacSecretIdx: -1 };
      return { routeIdx: packed & 0xffff, isIdempotent: ((packed >>> 16) & 1) !== 0, tier: (packed >>> 17) & 3, hmacSecretIdx: (packed >>> 19) - 1 };
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) this.poisoned = true;
      throw err;
    } finally {
      if (!this.poisoned) this.ex.blood_free(ptr, allocLen);
    }
  }

  benchRouter(methodCode: number, pathStr: string, iterations: number, batched: boolean): { matchedRouteId: number; iterations: number; elapsedUs: number; mode: "in-wasm-batch" | "js-per-call"; } {
    const pb = encoder.encode(pathStr);
    const allocLen = Math.max(1, pb.length);
    const ptr = allocHost(this.ex, allocLen);
    try {
      if (pb.length > 0) new Uint8Array(this.ex.memory.buffer).set(pb, ptr);
      const t0 = performance.now();
      let last = -1;
      if (batched) last = this.ex.drippy_bench_router_batch(methodCode, ptr, pb.length, iterations >>> 0);
      else for (let i = 0; i < iterations; i++) last = this.ex.drippy_route_match_bench(methodCode, ptr, pb.length);
      return { matchedRouteId: last, iterations, elapsedUs: Math.round((performance.now() - t0) * 1000), mode: batched ? "in-wasm-batch" : "js-per-call" };
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) this.poisoned = true;
      throw err;
    } finally {
      if (!this.poisoned) this.ex.blood_free(ptr, allocLen);
    }
  }

  capOutcome(opts: CapStepOpts): CapOutcome {
    if (!this.optCapStep) return { kind: "denied", status: PROTOCOL.FORBIDDEN, bodyBytes: encoder.encode('{"error":"Service WASM was not compiled with drippy_cap_step capability support","code":"CAP_ABI_UNAVAILABLE"}') };
    return parseCapOutcome(callWasmFrame(this.ex, this.optCapStep, buildCapStepFrame(opts), 4096, this.markPoisoned));
  }
  capStep(opts: CapStepOpts): CapStepResult { return capOutcomeToResult(this.capOutcome(opts)); }

  execOnce(frame: Uint8Array): { status: number; ctCode: number; contentType: string; cacheControl: string; flags: number; routeIndex: number; budgetSpent: number; bodyBytes: Uint8Array; } {
    if (this.scratchOutPtr === 0) this.scratchOutPtr = allocHost(this.ex, MAX_SINGLE_EXEC_RESPONSE_BYTES);
    const outPtr = this.scratchOutPtr;
    const inAlloc = Math.max(1, frame.length);
    const inPtr = allocHost(this.ex, inAlloc);
    try {
      if (frame.length > 0) new Uint8Array(this.ex.memory.buffer).set(frame, inPtr);
      const written = this.ex.drippy_exec(inPtr, frame.length, outPtr, MAX_SINGLE_EXEC_RESPONSE_BYTES);
      if (written >= 16) {
        const m = new Uint8Array(this.ex.memory.buffer);
        const status = m[outPtr]! | (m[outPtr + 1]! << 8);
        const ctCode = m[outPtr + 2]!;
        const flags = m[outPtr + 3]!;
        const routeIndex = m[outPtr + 4]! | (m[outPtr + 5]! << 8);
        const cacheCode = m[outPtr + 7]!;
        const budgetSpent = (m[outPtr + 8]! | (m[outPtr + 9]! << 8) | (m[outPtr + 10]! << 16) | (m[outPtr + 11]! << 24)) >>> 0;
        const bodyLen = (m[outPtr + 12]! | (m[outPtr + 13]! << 8) | (m[outPtr + 14]! << 16) | (m[outPtr + 15]! << 24)) >>> 0;
        if (bodyLen > MAX_SINGLE_EXEC_RESPONSE_BYTES - 16 || outPtr + 16 + bodyLen > m.length) throw new Error(`Invalid WASM response bodyLen ${bodyLen}`);
        return {
          status, ctCode, contentType: PRINTED_CONTENT_TYPES[ctCode] ?? PRINTED_CONTENT_TYPES[0],
          cacheControl: PRINTED_CACHE_HEADERS[cacheCode] ?? "no-store", flags, routeIndex, budgetSpent,
          bodyBytes: m.slice(outPtr + 16, outPtr + 16 + bodyLen),
        };
      }
      if (written < -16) {
        return {
          status: PROTOCOL.INTERNAL_ERROR, ctCode: 0, contentType: PRINTED_CONTENT_TYPES[0], cacheControl: "no-store",
          flags: 0, routeIndex: 65535, budgetSpent: 1,
          bodyBytes: encoder.encode(JSON.stringify({ error: "Handler response exceeded 2 MiB single-execution buffer limit", code: "RESPONSE_TOO_LARGE", required_bytes: -written })),
        };
      }
      throw new Error(`drippy_exec returned error code ${written}`);
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) this.poisoned = true;
      throw err;
    } finally {
      if (!this.poisoned) this.ex.blood_free(inPtr, inAlloc);
    }
  }
}

let registeredPrintedWasmMod: WebAssembly.Module | null = null;
let activePrintedPolicyKernel: PrintedWasmKernel | null = null;

export function setRegisteredPrintedWasmModule(mod: WebAssembly.Module | null): void {
  registeredPrintedWasmMod = mod;
  activePrintedPolicyKernel = null;
}

export function setActivePrintedPolicyKernel(kernel: PrintedWasmKernel | null): void {
  activePrintedPolicyKernel = kernel;
}

export function getActivePrintedPolicyKernel(): PrintedWasmKernel | null {
  if (activePrintedPolicyKernel && !activePrintedPolicyKernel.isPoisoned) {
    return activePrintedPolicyKernel;
  }
  if (registeredPrintedWasmMod) {
    activePrintedPolicyKernel = new PrintedWasmKernel(registeredPrintedWasmMod);
    return activePrintedPolicyKernel;
  }
  return null;
}

function encodeOutboxStatusCode(status: string): number {
  switch (status) {
    case "pending": return 0;
    case "in_flight": return 1;
    case "delivered": return 2;
    case "failed":
    case "dead_letter": return 3;
    default: return 0;
  }
}

function decodeOutboxStatusCode(code: number): string {
  switch (code) {
    case 0: return "pending";
    case 1: return "in_flight";
    case 2: return "delivered";
    case 3: return "dead_letter";
    default: return "dead_letter";
  }
}

function invokeServiceOutboxPolicyWasm(
  host: WasmMemoryHost,
  fn: WasmFrameFn,
  onPoison: () => void,
  input: OutboxPolicyInput
): OutboxPolicyOutput {
  const clampU32 = (n: number): number => (Number.isFinite(n) ? Math.min(0xffffffff, Math.max(0, Math.trunc(n))) >>> 0 : 0);
  const clampU64 = (n: number): bigint => BigInt(Number.isFinite(n) ? Math.max(0, Math.trunc(n)) : 0);
  const frame = new Uint8Array(48);
  const dv = new DataView(frame.buffer);
  frame[0] = PROTOCOL.POLICY_ABI_VERSION;
  frame[1] = 3;
  frame[2] = encodeOutboxStatusCode(input.row.status);
  frame[3] = input.delivery_ok ? 1 : 0;
  dv.setUint32(4, clampU32(input.row.attempts), true);
  dv.setUint32(8, clampU32(input.row.max_attempts), true);
  dv.setUint32(12, clampU32(input.expected_attempt), true);
  dv.setBigUint64(16, clampU64(input.now_ms), true);
  dv.setBigUint64(24, clampU64(input.row.lease_expires_at), true);
  dv.setBigUint64(32, clampU64(input.row.next_attempt_at), true);
  dv.setUint32(40, clampU32(input.base_backoff_ms), true);
  dv.setUint32(44, clampU32(input.max_backoff_ms), true);
  const out = callWasmFrame(host, fn, frame, 64, onPoison);
  if (out.length < 12 || out[0] !== PROTOCOL.POLICY_ABI_VERSION) {
    throw new Error("[WASM_ABI_MISMATCH] Malformed drippy_service_policy op=3 outbox response frame");
  }
  const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  const flags = out[3]!;
  return {
    apply: out[1] !== 0,
    next_status: decodeOutboxStatusCode(out[2]!),
    dead_lettered: (flags & 1) !== 0,
    reclaim_expired_lease: (flags & 2) !== 0,
    next_attempt_at: Number(odv.getBigUint64(4, true)),
  };
}

export function serviceOutboxPolicyStep(
  kernel: PrintedWasmKernel,
  input: OutboxPolicyInput
): OutboxPolicyOutput {
  return kernel.serviceOutboxPolicyStep(input);
}

export function createShardKernel(mod: WebAssembly.Module): ShardKernelHost {
  const inst = new WebAssembly.Instance(mod, {});
  const isCore = typeof inst.exports.drippy_handle === "function";
  return isCore ? new DrippyWasmKernel(mod, inst) : new PrintedWasmKernel(mod, inst);
}

export type { ServicePlanDecision, SqlPlanPhase, StatePolicyDecision, PubSubPolicyDecision, EdgeGuardDecision, OAuthPolicyDecision, RpcAttenuationResult, CapOutcome };
