export interface TaskItem {
  id: string;
  title: string;
  priority: number;
  status: string;
  owner: string;
  tags: string[];
  max_tokens: number;
}

export interface IdempotencyRecord {
  principal: string;
  key: string;
  route_id: string;
  path: string;
  payload_hash: string;
  status: number;
  body: string;
}

export interface HttpRequestEnvelope {
  method: string;
  path: string;
  query: string;
  body: string;
  principal: string;
  agent_scope: string;
  idempotency_key: string;
  payload_hash: string;
  token_budget: number;
  format: string;
  dry_run: boolean;
  approval_verified: boolean;
  fields: string;
  remaining_budget: number;
}

export interface HttpResponseEnvelope {
  status: number;
  content_type: string;
  body: string;
  route_id: string;
  safety_tier: string;
  tokens_est: number;
  truncated: boolean;
  dry_run: boolean;
  idempotency_status: string;
  self_healing: boolean;
  cache_control: string;
}

export interface EngineInput {
  request: HttpRequestEnvelope;
  tasks: TaskItem[];
  idempotency: IdempotencyRecord[];
  next_id: number;
}

export interface EngineOutput {
  response: HttpResponseEnvelope;
  tasks: TaskItem[];
  new_idempotency: IdempotencyRecord | null;
  next_id: number;
  budget_spent: number;
}

export interface FastDispatchInput {
  methodCode: number;
  scopeCode: number;
  formatCode: number;
  dryRun: boolean;
  approvalVerified: boolean;
  tokenBudget: number;
  remainingBudget: number;
  tasksCount: number;
  nextId: number;
  path: string;
  fields: string;
  tasksBin: Uint8Array;
  bodyBytes: Uint8Array;
}

export interface FastDispatchResult {
  status: number;
  contentType: string;
  routeId: string;
  safetyTier: string;
  budgetSpent: number;
  cacheControl: string;
  tokensEst: number;
  truncated: boolean;
  dryRun: boolean;
  selfHealing: boolean;
  bodyBytes: Uint8Array;
}

export interface ShardAccount {
  id: string;
  balance_cents: number;
  version: number;
}

export interface ShardEntity {
  id: string;
  title: string;
  status: string;
  count: number;
  tags: string[];
  version: number;
  deleted: boolean;
}

export interface ShardState {
  shard_id: string;
  seq: number;
  accounts: ShardAccount[];
  entities: ShardEntity[];
}

export interface DeltaOp {
  kind: string;
  account_id: string;
  from_account: string;
  to_account: string;
  entity_id: string;
  delta: number;
  min_value: number;
  member: string;
  title: string;
  status: string;
  memo: string;
  expected_version: number | null;
  prev_title: string;
  prev_status: string;
  prev_count: number;
  prev_tags: string[];
  existed: boolean;
}

export interface MutationEffect {
  effect_key: string;
  kind: string;
  topic: string;
  payload_json: string;
}

export interface MutationEvalInput {
  state: ShardState;
  mode: string;
  principal: string;
  scope: string;
  approval_verified: boolean;
  route_tier: string;
  intent_id: string;
  op: DeltaOp;
}

export interface MutationUndoInput {
  state: ShardState;
  principal: string;
  scope: string;
  approval_verified: boolean;
  route_tier: string;
  orig_mutation_id: string;
  undo_op: DeltaOp;
}

export interface MutationEvalOutput {
  ok: boolean;
  status: number;
  code: string;
  mode: string;
  next_state: ShardState;
  patch_json: string;
  undo_op: DeltaOp | null;
  undo_patch_json: string;
  effects: MutationEffect[];
  lock_keys: string[];
  error_body_json: string;
  next_version: number;
  budget_cost: number;
}

export interface ShardRouteCheckInput {
  method: string;
  path: string;
  query: string;
  authenticated: boolean;
  principal: string;
  scope: string;
  allowed_shards: string[];
  has_allowed_shards: boolean;
  dry_run_header: string;
  mode_header: string;
  has_stage_ttl_header: boolean;
  stage_ttl_header: string;
  has_if_match: boolean;
  if_match_header: string;
  idempotency_key: string;
  raw_body: string;
}

export interface ShardRouteCheckOutput {
  matched: boolean;
  ok: boolean;
  status: number;
  error_body_json: string;
  action: string;
  shard_id: string;
  target_id: string;
  mode: string;
  stage_ttl_ms: number;
  route_tier: "read_only" | "mutating" | "requires_approval";
  route_id: string;
  op: DeltaOp | null;
  after_seq: number;
  limit: number;
  is_transfer_shortcut: boolean;
}

interface BloodWasmExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (ptr: number, size: number) => void;
  drippy_handle: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_fast_dispatch: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_fast_exec: (
    packedMeta: number,
    tokenBudget: number,
    remainingBudget: number,
    nextId: number,
    tasksCount: number,
    pathPtr: number,
    pathLen: number,
    fieldsPtr: number,
    fieldsLen: number,
    tasksPtr: number,
    tasksLen: number,
    bodyPtr: number,
    bodyLen: number,
    outPtr: number,
    outCap: number
  ) => number;
  drippy_openapi: (outPtr: number, outCap: number) => number;
  drippy_llms_txt: (outPtr: number, outCap: number) => number;
  drippy_agent_card: (outPtr: number, outCap: number) => number;
  drippy_route_match_bench: (methodCode: number, pathPtr: number, pathLen: number) => number;
  drippy_bench_router_batch: (
    methodCode: number,
    pathPtr: number,
    pathLen: number,
    iters: number
  ) => number;
  drippy_mutate_eval: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_mutate_undo: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_shard_route_check: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_shard_mutate_plan: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_shard_commit_plan: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_shard_abort_plan: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_shard_undo_plan: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_outbox_policy: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_upcast_entity: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_cap_step: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
}

export interface PolicyBudgetRow {
  principal: string;
  window_start: number;
  reset_at: number;
  remaining: number;
}

export interface PolicyIdempRow {
  principal: string;
  idemp_key: string;
  scope_key: string;
  payload_hash: string;
  status: number;
  body: string;
  expires_at: number;
}

export interface PolicyStageRow {
  stage_id: string;
  principal: string;
  route_tier: string;
  op_json: string;
  patch_json: string;
  diff_hash: string;
  lock_keys: string[];
  created_at: number;
  expires_at: number;
}

export interface PolicyMutationLogRow {
  mutation_id: string;
  seq: number;
  principal: string;
  route_tier: string;
  op_kind: string;
  reversible: boolean;
  undone: boolean;
  undo_op_json: string;
  created_at: number;
}

export interface PolicyOutboxRow {
  seq: number;
  status: string;
  attempts: number;
  max_attempts: number;
  lease_expires_at: number;
  next_attempt_at: number;
}

export interface CapEffectReq {
  reqId: number;
  domain: number;
  opcode: number;
  flags: number;
  binding: string;
  payload: Uint8Array;
}

export interface CapStepResult {
  outcome: "done" | "need_effects" | "denied";
  status?: number;
  bodyBytes?: Uint8Array;
  stepIdx?: number;
  effects?: CapEffectReq[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SCRATCH_IN_CAP = 65536;
const SCRATCH_OUT_CAP = 131072;
const INITIAL_TASKS_CAP = 65536;

const CONTENT_TYPES = [
  "application/json; charset=utf-8",
  "text/plain; charset=utf-8",
  "text/markdown; charset=utf-8",
  "application/x-ndjson; charset=utf-8",
] as const;
const ROUTE_NAMES = [
  "health",
  "openapi",
  "llms_txt",
  "agent_card",
  "mcp_rpc",
  "list_tasks",
  "create_task",
  "get_task",
  "patch_task",
  "delete_task",
  "agent_execute",
] as const;
const TIER_NAMES = ["read_only", "mutating", "requires_approval"] as const;
const CACHE_HEADERS = ["private, no-cache", "no-store", "public, max-age=300"] as const;

export function methodToCode(method: string): number {
  switch (method) {
    case "GET":
      return 0;
    case "POST":
      return 1;
    case "PATCH":
      return 2;
    case "DELETE":
      return 3;
    case "OPTIONS":
      return 4;
    case "PUT":
      return 5;
    default:
      return 255;
  }
}

export function scopeToCode(scope: string): number {
  if (scope === "admin") return 2;
  if (scope === "standard") return 1;
  return 0;
}

export function formatToCode(fmt: string): number {
  if (fmt === "compact" || fmt === "toon") return 1;
  if (fmt === "ndjson" || fmt === "jsonl") return 2;
  return 0;
}

/**
 * Pre-escaped JSON-KV binary task encoder v2 (re-computed ONLY on mutations, kept resident in WASM).
 * Layout per task:
 *   u16 id_raw_len | id_raw
 *   u32 record_body_len (O(1) skip distance for GET /v1/tasks/{task_id}!)
 *   u16 full_json_len | full_json (single bulk copy for default fields_mask == 127)
 *   u16 kv0_len | "\"id\":..." .. u16 kv6_len | "\"max_tokens\":..."
 * Returns `null` if any encoded field or task JSON exceeds 65,535 bytes so caller safely falls back
 * to the full JSON Blood engine with zero silent truncation.
 */
export function encodeTasksBinary(tasks: TaskItem[]): Uint8Array | null {
  const parts: Uint8Array[] = [];
  let total = 0;
  for (let i = 0; i < tasks.length; i++) {
    const t = tasks[i];
    const idRawB = encoder.encode(t.id);
    const kv0 = encoder.encode(`"id":${JSON.stringify(t.id)}`);
    const kv1 = encoder.encode(`"title":${JSON.stringify(t.title)}`);
    const kv2 = encoder.encode(`"priority":${t.priority}`);
    const kv3 = encoder.encode(`"status":${JSON.stringify(t.status)}`);
    const kv4 = encoder.encode(`"owner":${JSON.stringify(t.owner)}`);
    const kv5 = encoder.encode(`"tags":${JSON.stringify(t.tags)}`);
    const kv6 = encoder.encode(`"max_tokens":${t.max_tokens}`);
    const fullB = encoder.encode(
      `{"id":${JSON.stringify(t.id)},"title":${JSON.stringify(t.title)},"priority":${t.priority},"status":${JSON.stringify(t.status)},"owner":${JSON.stringify(t.owner)},"tags":${JSON.stringify(t.tags)},"max_tokens":${t.max_tokens}}`
    );

    const kvs = [kv0, kv1, kv2, kv3, kv4, kv5, kv6];
    if (idRawB.length > 65535 || fullB.length > 65535) {
      return null;
    }
    let bodyLen = 2 + fullB.length;
    for (let k = 0; k < 7; k++) {
      if (kvs[k].length > 65535) return null;
      bodyLen += 2 + kvs[k].length;
    }

    const recLen = 2 + idRawB.length + 4 + bodyLen;
    const buf = new Uint8Array(recLen);
    const dv = new DataView(buf.buffer);
    let o = 0;

    dv.setUint16(o, idRawB.length, true);
    o += 2;
    buf.set(idRawB, o);
    o += idRawB.length;

    dv.setUint32(o, bodyLen >>> 0, true);
    o += 4;

    dv.setUint16(o, fullB.length, true);
    o += 2;
    buf.set(fullB, o);
    o += fullB.length;

    for (let k = 0; k < 7; k++) {
      dv.setUint16(o, kvs[k].length, true);
      o += 2;
      buf.set(kvs[k], o);
      o += kvs[k].length;
    }

    parts.push(buf);
    total += recLen;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export class DrippyWasmKernel {
  private readonly exports: BloodWasmExports;
  private readonly scratchInPtr: number;
  private readonly scratchOutPtr: number;
  private tasksPtr: number;
  private tasksCap: number;
  private tasksLen = 0;
  private tasksCount = 0;
  private residentTasksRef: Uint8Array | null = null;

  // Cached linear memory view — auto-refreshed whenever memory.buffer changes (after any memory.grow!)
  private cachedBuf: ArrayBuffer;
  private memU8: Uint8Array;

  private cachedOpenapiBytes: Uint8Array | null = null;
  private cachedLlmsBytes: Uint8Array | null = null;
  private cachedAgentCardBytes: Uint8Array | null = null;
  private poisoned = false;

  get isPoisoned(): boolean {
    return this.poisoned;
  }

  /** Marks this WASM instance as poisoned (used by dev-only chaos E2E recovery tests). */
  _testMarkPoisoned(): void {
    this.poisoned = true;
  }

  constructor(wasmModule: WebAssembly.Module) {
    const instance = new WebAssembly.Instance(wasmModule, {});
    this.exports = instance.exports as unknown as BloodWasmExports;
    if (typeof this.exports.__wasm_call_ctors === "function") {
      this.exports.__wasm_call_ctors();
    }
    this.scratchInPtr = this.alloc(SCRATCH_IN_CAP);
    this.scratchOutPtr = this.alloc(SCRATCH_OUT_CAP);
    this.tasksCap = INITIAL_TASKS_CAP;
    this.tasksPtr = this.alloc(this.tasksCap);
    this.cachedBuf = this.exports.memory.buffer;
    this.memU8 = new Uint8Array(this.cachedBuf);
  }

  private mem(): Uint8Array {
    const buf = this.exports.memory.buffer;
    if (buf !== this.cachedBuf) {
      this.cachedBuf = buf;
      this.memU8 = new Uint8Array(buf);
    }
    return this.memU8;
  }

  private alloc(size: number): number {
    if (!Number.isSafeInteger(size) || size < 0 || size > 64 * 1024 * 1024) {
      throw new Error(`Invalid WASM alloc size: ${size}`);
    }
    const allocSize = Math.max(1, size);
    const ptr = this.exports.blood_alloc(allocSize, 16) >>> 0;
    if (ptr === 0) {
      throw new Error(`Blood WASM blood_alloc(${allocSize}) failed`);
    }
    return ptr;
  }

  private free(ptr: number, size: number): void {
    if (this.poisoned) return;
    const allocSize = Math.max(1, size);
    this.exports.blood_free(ptr, allocSize);
  }

  private runGuarded<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        this.poisoned = true;
      }
      throw err;
    }
  }

  /** Fast inline ASCII encoder into WASM linear memory (falls back to TextEncoder on any char >= 128). */
  private writeStrFast(str: string, mem: Uint8Array, offset: number, maxCap: number): number {
    const len = str.length;
    if (len === 0) return 0;
    if (len <= maxCap) {
      for (let i = 0; i < len; i++) {
        const c = str.charCodeAt(i);
        if (c >= 128) {
          return encoder.encodeInto(str, mem.subarray(offset, offset + maxCap)).written;
        }
        mem[offset + i] = c;
      }
      return len;
    }
    return encoder.encodeInto(str, mem.subarray(offset, offset + maxCap)).written;
  }

  /**
   * Synchronizes the binary-encoded tasks buffer into resident WASM linear memory ONCE per mutation.
   * Subsequent reads pass the resident pointer directly with ZERO byte copying!
   */
  syncTasksBinary(tasksBin: Uint8Array, count: number): void {
    if (this.residentTasksRef === tasksBin && this.tasksCount === count) {
      return;
    }
    if (tasksBin.length > this.tasksCap) {
      const oldPtr = this.tasksPtr;
      const oldCap = this.tasksCap;
      const nextCap = Math.max(tasksBin.length + 4096, oldCap * 2);
      const nextPtr = this.alloc(nextCap);
      this.free(oldPtr, oldCap);
      this.tasksPtr = nextPtr;
      this.tasksCap = nextCap;
    }
    this.mem().set(tasksBin, this.tasksPtr);
    this.tasksLen = tasksBin.length;
    this.tasksCount = count;
    this.residentTasksRef = tasksBin;
  }

  private readDynamicBytes(
    invoke: (outPtr: number, outCap: number) => number,
    initialCap = 16384
  ): Uint8Array {
    let cap = initialCap;
    for (let attempt = 0; attempt < 2; attempt++) {
      const allocCap = cap;
      const outPtr = this.alloc(allocCap);
      try {
        const written = invoke(outPtr, allocCap);
        if (written >= 0) {
          const m = this.mem();
          return m.slice(outPtr, outPtr + written);
        }
        const needed = -written;
        if (needed <= allocCap || needed > 4 * 1024 * 1024) {
          throw new Error(`Unexpected WASM output length requirement: ${needed}`);
        }
        cap = needed + 64;
      } catch (err) {
        if (err instanceof WebAssembly.RuntimeError) {
          this.poisoned = true;
        }
        throw err;
      } finally {
        this.free(outPtr, allocCap);
      }
    }
    throw new Error("Blood WASM output buffer retry limit exceeded");
  }

  /**
   * Zero-copy register-ABI direct execution returning raw view + status directly for Response creation.
   * Caller MUST synchronously pass `bodyView` to `new Response(bodyView, ...)` or `.slice()` before the next WASM call.
   */
  fastDispatchRaw(
    methodCode: number,
    scopeCode: number,
    formatCode: number,
    dryRun: boolean,
    approvalVerified: boolean,
    tokenBudget: number,
    remainingBudget: number,
    nextId: number,
    path: string,
    fields: string,
    bodyBytes: Uint8Array
  ): {
    status: number;
    ctCode: number;
    flags: number;
    routeCode: number;
    tierCode: number;
    budgetSpent: number;
    cacheCode: number;
    tokensEst: number;
    bodyStart: number;
    bodyLen: number;
    mem: Uint8Array;
  } | null {
    if (nextId > 0xffffffff || nextId < 0) return null;
    const safeTokenBudget = Math.min(0xffffffff, Math.max(0, Math.floor(tokenBudget)));
    const safeRemainingBudget = Math.min(0xffffffff, Math.max(0, Math.floor(remainingBudget)));
    const estIn = path.length * 3 + fields.length * 3 + bodyBytes.length;
    if (estIn > SCRATCH_IN_CAP) return null;

    const mem = this.mem();
    const inBase = this.scratchInPtr;
    let off = inBase;

    const pathPtr = off;
    const pathLen = this.writeStrFast(path, mem, off, SCRATCH_IN_CAP);
    off += pathLen;

    const fieldsPtr = off;
    const fieldsLen =
      fields.length === 0 ? 0 : this.writeStrFast(fields, mem, off, SCRATCH_IN_CAP - pathLen);
    off += fieldsLen;

    const bodyPtr = off;
    const bodyLen = bodyBytes.length;
    if (bodyLen > 0) {
      mem.set(bodyBytes, off);
    }

    const flagsByte = (dryRun ? 1 : 0) | (approvalVerified ? 2 : 0);
    const packedMeta =
      (methodCode & 0xff) |
      ((scopeCode & 0xff) << 8) |
      ((formatCode & 0xff) << 16) |
      ((flagsByte & 0xff) << 24);

    const written = this.runGuarded(() =>
      this.exports.drippy_fast_exec(
        packedMeta >>> 0,
        safeTokenBudget >>> 0,
        safeRemainingBudget >>> 0,
        nextId >>> 0,
        this.tasksCount >>> 0,
        pathPtr,
        pathLen,
        fieldsPtr,
        fieldsLen,
        this.tasksPtr,
        this.tasksLen,
        bodyPtr,
        bodyLen,
        this.scratchOutPtr,
        SCRATCH_OUT_CAP
      )
    );

    if (written < 16 || written > SCRATCH_OUT_CAP) {
      return null;
    }

    const outMem = this.mem();
    const o = this.scratchOutPtr;
    const status = outMem[o] | (outMem[o + 1] << 8);
    const ctCode = outMem[o + 2];
    const flags = outMem[o + 3];
    const routeCode = outMem[o + 4];
    const tierCode = outMem[o + 5];
    const budgetSpent = outMem[o + 6];
    const cacheCode = outMem[o + 7];
    const tokensEst =
      (outMem[o + 8] | (outMem[o + 9] << 8) | (outMem[o + 10] << 16) | (outMem[o + 11] << 24)) >>> 0;
    const resBodyLen =
      (outMem[o + 12] | (outMem[o + 13] << 8) | (outMem[o + 14] << 16) | (outMem[o + 15] << 24)) >>> 0;

    if (16 + resBodyLen > written || 16 + resBodyLen > SCRATCH_OUT_CAP) {
      return null;
    }

    return {
      status,
      ctCode,
      flags,
      routeCode,
      tierCode,
      budgetSpent,
      cacheCode,
      tokensEst,
      bodyStart: o + 16,
      bodyLen: resBodyLen,
      mem: outMem,
    };
  }

  /**
   * Zero-JS-JSON Binary Wire ABI hot path (returns owned `Uint8Array` safe to pass across DO RPC).
   */
  fastDispatch(req: FastDispatchInput): FastDispatchResult | null {
    this.syncTasksBinary(req.tasksBin, req.tasksCount);
    const raw = this.fastDispatchRaw(
      req.methodCode,
      req.scopeCode,
      req.formatCode,
      req.dryRun,
      req.approvalVerified,
      req.tokenBudget,
      req.remainingBudget,
      req.nextId,
      req.path,
      req.fields,
      req.bodyBytes
    );
    if (!raw) return null;
    return {
      status: raw.status,
      contentType: CONTENT_TYPES[raw.ctCode] ?? CONTENT_TYPES[0],
      routeId: ROUTE_NAMES[raw.routeCode] ?? "unknown",
      safetyTier: TIER_NAMES[raw.tierCode] ?? "read_only",
      budgetSpent: raw.budgetSpent,
      cacheControl: CACHE_HEADERS[raw.cacheCode] ?? "no-store",
      tokensEst: raw.tokensEst,
      truncated: (raw.flags & 1) !== 0,
      dryRun: (raw.flags & 2) !== 0,
      selfHealing: (raw.flags & 4) !== 0,
      bodyBytes: raw.mem.slice(raw.bodyStart, raw.bodyStart + raw.bodyLen),
    };
  }

  private callJson<TOut>(
    fn: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number,
    payload: unknown,
    initialCap = 32768
  ): TOut {
    return this.runGuarded(() => {
      const inBytes = encoder.encode(JSON.stringify(payload));
      const inPtr = this.alloc(inBytes.length);
      try {
        this.mem().set(inBytes, inPtr);
        const outBytes = this.readDynamicBytes(
          (outPtr, outCap) => fn(inPtr, inBytes.length, outPtr, outCap),
          initialCap
        );
        return JSON.parse(decoder.decode(outBytes)) as TOut;
      } catch (err) {
        if (err instanceof WebAssembly.RuntimeError) {
          this.poisoned = true;
        }
        throw err;
      } finally {
        this.free(inPtr, inBytes.length);
      }
    });
  }

  handle(input: EngineInput): EngineOutput {
    return this.callJson<EngineOutput>(this.exports.drippy_handle, input, 32768);
  }

  mutateEval(input: MutationEvalInput): MutationEvalOutput {
    return this.callJson<MutationEvalOutput>(this.exports.drippy_mutate_eval, input, 32768);
  }

  mutateUndo(input: MutationUndoInput): MutationEvalOutput {
    return this.callJson<MutationEvalOutput>(this.exports.drippy_mutate_undo, input, 32768);
  }

  shardRouteCheck(input: ShardRouteCheckInput): ShardRouteCheckOutput {
    return this.callJson<ShardRouteCheckOutput>(this.exports.drippy_shard_route_check, input, 16384);
  }

  shardMutatePlan(input: Record<string, unknown>): Record<string, unknown> {
    return this.callJson<Record<string, unknown>>(this.exports.drippy_shard_mutate_plan, input, 32768);
  }

  shardCommitPlan(input: Record<string, unknown>): Record<string, unknown> {
    return this.callJson<Record<string, unknown>>(this.exports.drippy_shard_commit_plan, input, 32768);
  }

  shardAbortPlan(input: Record<string, unknown>): Record<string, unknown> {
    return this.callJson<Record<string, unknown>>(this.exports.drippy_shard_abort_plan, input, 8192);
  }

  shardUndoPlan(input: Record<string, unknown>): Record<string, unknown> {
    return this.callJson<Record<string, unknown>>(this.exports.drippy_shard_undo_plan, input, 32768);
  }

  outboxPolicy(input: {
    now_ms: number;
    row: PolicyOutboxRow;
    expected_attempt: number;
    delivery_ok: boolean;
    base_backoff_ms: number;
    max_backoff_ms: number;
  }): {
    apply: boolean;
    next_status: string;
    next_attempt_at: number;
    dead_lettered: boolean;
    reclaim_expired_lease: boolean;
  } {
    return this.callJson(this.exports.drippy_outbox_policy, input, 4096);
  }

  upcastEntity(input: {
    entity: Record<string, unknown>;
    from_version: number;
    to_version: number;
    status_default: string;
    add_tag: string;
  }): { upcasted: boolean; schema_version: number; entity: Record<string, unknown> } {
    return this.callJson(this.exports.drippy_upcast_entity, input, 8192);
  }

  /**
   * Executes one step of the v0.5.0 Binary Capability ABI trampoline (`drippy_cap_step`).
   */
  capStep(opts: {
    stepIdx: number;
    scopeCode: number;
    dryRun: boolean;
    approvalVerified: boolean;
    allowedCaps: number;
    domain: number;
    opcode: number;
    reqFlags?: number;
    binding: string;
    payload: Uint8Array;
  }): CapStepResult {
    const bindingBytes = encoder.encode(opts.binding);
    if (opts.stepIdx < 0 || opts.stepIdx > 255) {
      throw new RangeError(`capStep stepIdx out of u8 range: ${opts.stepIdx}`);
    }
    if (bindingBytes.length > 0xffff) {
      throw new RangeError(`capStep binding exceeds 65535 bytes: ${bindingBytes.length}`);
    }
    if (opts.payload.length > 0xffffffff) {
      throw new RangeError(`capStep payload exceeds u32 max: ${opts.payload.length}`);
    }
    const frame = new Uint8Array(18 + bindingBytes.length + opts.payload.length);
    const dv = new DataView(frame.buffer);
    frame[0] = 1; // version 1
    frame[1] = opts.stepIdx & 0xff;
    frame[2] = opts.scopeCode & 0xff;
    frame[3] = (opts.dryRun ? 1 : 0) | (opts.approvalVerified ? 2 : 0);
    dv.setUint32(4, opts.allowedCaps >>> 0, true);
    const hint = (opts.domain & 0xff) | ((opts.opcode & 0xff) << 8) | (((opts.reqFlags ?? 0) & 0xff) << 16);
    dv.setUint32(8, hint >>> 0, true);
    dv.setUint16(12, bindingBytes.length, true);
    dv.setUint32(14, opts.payload.length >>> 0, true);
    frame.set(bindingBytes, 18);
    frame.set(opts.payload, 18 + bindingBytes.length);

    return this.runGuarded(() => {
      const inPtr = this.alloc(frame.length);
      try {
        this.mem().set(frame, inPtr);
        const outBytes = this.readDynamicBytes(
          (outPtr, outCap) => this.exports.drippy_cap_step(inPtr, frame.length, outPtr, outCap),
          4096
        );
        if (outBytes.length < 8 || outBytes[0] !== 1) {
          throw new Error("Malformed capability ABI output frame");
        }
        const odv = new DataView(outBytes.buffer, outBytes.byteOffset, outBytes.byteLength);
        const outcome = outBytes[1];
        if (outcome === 0 || outcome === 2) {
          const status = odv.getUint16(2, true);
          const blen = odv.getUint32(4, true);
          if (8 + blen > outBytes.length) {
            throw new Error(`Malformed capability ABI bodyLen overflow: ${blen}`);
          }
          return {
            outcome: outcome === 0 ? "done" : "denied",
            status,
            bodyBytes: outBytes.slice(8, 8 + blen),
          };
        }
        if (outcome !== 1) {
          throw new Error(`Unknown capability ABI outcome byte: ${outcome}`);
        }
        if (outBytes.length < 14) {
          throw new Error(`Malformed capability ABI need_effects header length: ${outBytes.length}`);
        }
        const stepIdx = odv.getUint16(2, true);
        const effCount = odv.getUint16(4, true);
        const contLen = odv.getUint32(6, true);
        let pos = 14 + contLen;
        if (pos > outBytes.length) {
          throw new Error("Malformed capability ABI contLen overflow");
        }
        const effects: CapEffectReq[] = [];
        for (let i = 0; i < effCount; i++) {
          if (pos + 12 > outBytes.length) {
            throw new Error("Malformed capability ABI effect header overflow");
          }
          const reqId = odv.getUint16(pos, true);
          const domain = outBytes[pos + 2];
          const opcode = outBytes[pos + 3];
          const flags = outBytes[pos + 4];
          const bLen = odv.getUint16(pos + 6, true);
          const pLen = odv.getUint32(pos + 8, true);
          const bStart = pos + 12;
          const pStart = bStart + bLen;
          if (pStart + pLen > outBytes.length) {
            throw new Error("Malformed capability ABI effect slice overflow");
          }
          effects.push({
            reqId,
            domain,
            opcode,
            flags,
            binding: decoder.decode(outBytes.subarray(bStart, pStart)),
            payload: outBytes.slice(pStart, pStart + pLen),
          });
          pos = pStart + pLen;
        }
        return { outcome: "need_effects", stepIdx, effects };
      } catch (err) {
        if (err instanceof WebAssembly.RuntimeError) {
          this.poisoned = true;
        }
        throw err;
      } finally {
        this.free(inPtr, frame.length);
      }
    });
  }

  /**
   * Defense-in-depth host trampoline executing batched NeedEffects requests concurrently
   * with hard binding allowlist checks, dry_run immutability, and maxSteps loop guard.
   */
  async runCapabilityTrampoline(opts: {
    scopeCode: number;
    dryRun: boolean;
    approvalVerified: boolean;
    allowedCaps: number;
    allowedBindings: Set<string>;
    domain: number;
    opcode: number;
    binding: string;
    payload: Uint8Array;
    maxSteps?: number;
    executor: (eff: CapEffectReq) => Promise<Uint8Array>;
  }): Promise<CapStepResult> {
    const maxSteps = Math.min(16, Math.max(1, opts.maxSteps ?? 4));
    let stepIdx = 0;
    let payload = opts.payload;
    while (stepIdx < maxSteps) {
      const step = this.capStep({
        stepIdx,
        scopeCode: opts.scopeCode,
        dryRun: opts.dryRun,
        approvalVerified: opts.approvalVerified,
        allowedCaps: opts.allowedCaps,
        domain: opts.domain,
        opcode: opts.opcode,
        binding: opts.binding,
        payload,
      });
      if (step.outcome !== "need_effects" || !step.effects) {
        return step;
      }
      for (const eff of step.effects) {
        const isReadOnly = (eff.flags & 1) === 1;
        if (opts.dryRun && !isReadOnly) {
          return {
            outcome: "denied",
            status: 403,
            bodyBytes: encoder.encode('{"error":"Mutating capability blocked during dry_run","code":"CAP_DRY_RUN_BLOCKED"}'),
          };
        }
        if (!opts.allowedBindings.has(eff.binding) && !opts.allowedBindings.has("*")) {
          return {
            outcome: "denied",
            status: 403,
            bodyBytes: encoder.encode('{"error":"Capability binding not declared","code":"CAP_BINDING_DENIED"}'),
          };
        }
      }
      const results = await Promise.all(step.effects.map((eff) => opts.executor(eff)));
      payload = results[0] ?? new Uint8Array(0);
      stepIdx = step.stepIdx ?? stepIdx + 1;
    }
    return {
      outcome: "denied",
      status: 500,
      bodyBytes: encoder.encode('{"error":"Capability trampoline maxSteps exceeded","code":"CAP_MAX_STEPS"}'),
    };
  }

  openapiBytes(): Uint8Array {
    if (!this.cachedOpenapiBytes) {
      this.cachedOpenapiBytes = this.readDynamicBytes(
        (p, c) => this.exports.drippy_openapi(p, c),
        16384
      );
    }
    return this.cachedOpenapiBytes;
  }

  llmsTxtBytes(): Uint8Array {
    if (!this.cachedLlmsBytes) {
      this.cachedLlmsBytes = this.readDynamicBytes(
        (p, c) => this.exports.drippy_llms_txt(p, c),
        8192
      );
    }
    return this.cachedLlmsBytes;
  }

  agentCardBytes(): Uint8Array {
    if (!this.cachedAgentCardBytes) {
      this.cachedAgentCardBytes = this.readDynamicBytes(
        (p, c) => this.exports.drippy_agent_card(p, c),
        4096
      );
    }
    return this.cachedAgentCardBytes;
  }

  openapi(): string {
    return decoder.decode(this.openapiBytes());
  }

  llmsTxt(): string {
    return decoder.decode(this.llmsTxtBytes());
  }

  agentCard(): string {
    return decoder.decode(this.agentCardBytes());
  }

  hasShardPolicyExports(): boolean {
    return typeof this.exports.drippy_shard_mutate_plan === "function";
  }

  benchRouteMatch(
    methodCode: number,
    pathStr: string,
    iterations: number,
    batched = true
  ): {
    matchedRouteId: number;
    iterations: number;
    elapsedUs: number;
    mode: "in-wasm-batch" | "js-per-call";
  } {
    const mem = this.mem();
    const encRes = encoder.encodeInto(pathStr, mem.subarray(this.scratchInPtr, this.scratchInPtr + 4096));
    if (encRes.read !== pathStr.length) {
      throw new Error(`benchRouteMatch path exceeds 4096 bytes (${pathStr.length})`);
    }
    const pathLen = encRes.written;
    const t0 = performance.now();
    let last = -1;
    if (batched) {
      last = this.exports.drippy_bench_router_batch(
        methodCode,
        this.scratchInPtr,
        pathLen,
        iterations >>> 0
      );
    } else {
      for (let i = 0; i < iterations; i++) {
        last = this.exports.drippy_route_match_bench(methodCode, this.scratchInPtr, pathLen);
      }
    }
    const elapsedUs = Math.round((performance.now() - t0) * 1000);
    return {
      matchedRouteId: last,
      iterations,
      elapsedUs,
      mode: batched ? "in-wasm-batch" : "js-per-call",
    };
  }
}

// ---------------------------------------------------------------------------
// Printed-Service Single-Execution WASM Kernel (shared by runtime/worker/service-do.ts)
// ---------------------------------------------------------------------------

interface PrintedBloodExports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (ptr: number, size: number) => void;
  drippy_exec: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_route_meta: (methodCode: number, pathPtr: number, pathLen: number) => number;
  drippy_openapi: (outPtr: number, outCap: number) => number;
  drippy_llms_txt: (outPtr: number, outCap: number) => number;
  drippy_agent_card: (outPtr: number, outCap: number) => number;
  drippy_mcp_manifest?: (outPtr: number, outCap: number) => number;
  drippy_cap_step?: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_route_match_bench: (methodCode: number, pathPtr: number, pathLen: number) => number;
  drippy_bench_router_batch: (methodCode: number, pathPtr: number, pathLen: number, iters: number) => number;
}

export const MAX_SINGLE_EXEC_RESPONSE_BYTES = 2 * 1024 * 1024;
export const PRINTED_CONTENT_TYPES = [
  "application/json; charset=utf-8",
  "text/plain; charset=utf-8",
  "text/markdown; charset=utf-8",
  "application/x-ndjson; charset=utf-8",
  "text/event-stream; charset=utf-8",
  "text/html; charset=utf-8",
] as const;
export const PRINTED_CACHE_HEADERS = [
  "private, no-cache",
  "no-store",
  "public, max-age=300",
  "no-cache, no-transform",
] as const;

export class PrintedWasmKernel {
  private readonly ex: PrintedBloodExports;
  private cachedBuf: ArrayBuffer;
  private memU8: Uint8Array;
  private scratchOutPtr = 0;
  private openapiCache: Uint8Array | null = null;
  private llmsCache: Uint8Array | null = null;
  private cardCache: Uint8Array | null = null;
  private poisoned = false;

  constructor(mod: WebAssembly.Module) {
    const inst = new WebAssembly.Instance(mod, {});
    this.ex = inst.exports as unknown as PrintedBloodExports;
    if (typeof this.ex.__wasm_call_ctors === "function") this.ex.__wasm_call_ctors();
    this.cachedBuf = this.ex.memory.buffer;
    this.memU8 = new Uint8Array(this.cachedBuf);
  }

  get isPoisoned(): boolean {
    return this.poisoned;
  }

  /** Marks this WASM instance as poisoned (used by dev-only chaos E2E recovery tests). */
  _testMarkPoisoned(): void {
    this.poisoned = true;
  }

  private mem(): Uint8Array {
    const buf = this.ex.memory.buffer;
    if (buf !== this.cachedBuf) {
      this.cachedBuf = buf;
      this.memU8 = new Uint8Array(buf);
    }
    return this.memU8;
  }

  private alloc(size: number): number {
    const sz = Math.max(1, size);
    const ptr = this.ex.blood_alloc(sz, 16) >>> 0;
    if (ptr === 0) throw new Error(`blood_alloc(${sz}) failed`);
    return ptr;
  }

  private free(ptr: number, size: number): void {
    if (this.poisoned) return;
    this.ex.blood_free(ptr, Math.max(1, size));
  }

  private ensureOutScratch(): number {
    if (this.scratchOutPtr === 0) {
      this.scratchOutPtr = this.alloc(MAX_SINGLE_EXEC_RESPONSE_BYTES);
    }
    return this.scratchOutPtr;
  }

  private readStatic(fn: (p: number, c: number) => number, initial = 16384): Uint8Array {
    let cap = initial;
    for (let attempt = 0; attempt < 2; attempt++) {
      const allocCap = cap;
      const outPtr = this.alloc(allocCap);
      try {
        const w = fn(outPtr, allocCap);
        if (w >= 0) return this.mem().slice(outPtr, outPtr + w);
        const needed = -w;
        if (needed <= allocCap || needed > 4 * 1024 * 1024) throw new Error("Unexpected WASM output length");
        cap = needed + 64;
      } catch (err) {
        if (err instanceof WebAssembly.RuntimeError) this.poisoned = true;
        throw err;
      } finally {
        this.free(outPtr, allocCap);
      }
    }
    throw new Error("WASM static output retry limit exceeded");
  }

  openapiBytes(): Uint8Array {
    if (!this.openapiCache) this.openapiCache = this.readStatic((p, c) => this.ex.drippy_openapi(p, c), 16384);
    return this.openapiCache;
  }

  llmsBytes(): Uint8Array {
    if (!this.llmsCache) this.llmsCache = this.readStatic((p, c) => this.ex.drippy_llms_txt(p, c), 8192);
    return this.llmsCache;
  }

  agentCardBytes(): Uint8Array {
    if (!this.cardCache) this.cardCache = this.readStatic((p, c) => this.ex.drippy_agent_card(p, c), 4096);
    return this.cardCache;
  }

  routeMeta(methodCode: number, pathBytes: Uint8Array): { routeIdx: number; isIdempotent: boolean; tier: number; hmacSecretIdx: number } {
    const ptr = this.alloc(pathBytes.length);
    try {
      this.mem().set(pathBytes, ptr);
      const packed = this.ex.drippy_route_meta(methodCode, ptr, pathBytes.length);
      if (packed < 0) return { routeIdx: -1, isIdempotent: false, tier: 0, hmacSecretIdx: -1 };
      return {
        routeIdx: packed & 0xffff,
        isIdempotent: ((packed >>> 16) & 1) !== 0,
        tier: (packed >>> 17) & 3,
        hmacSecretIdx: (packed >>> 19) - 1,
      };
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) this.poisoned = true;
      throw err;
    } finally {
      this.free(ptr, pathBytes.length);
    }
  }

  benchRouter(methodCode: number, pathStr: string, iterations: number, batched: boolean) {
    const pb = encoder.encode(pathStr);
    const ptr = this.alloc(pb.length);
    try {
      this.mem().set(pb, ptr);
      const t0 = performance.now();
      let last = -1;
      if (batched) {
        last = this.ex.drippy_bench_router_batch(methodCode, ptr, pb.length, iterations >>> 0);
      } else {
        for (let i = 0; i < iterations; i++) last = this.ex.drippy_route_match_bench(methodCode, ptr, pb.length);
      }
      const elapsedUs = Math.round((performance.now() - t0) * 1000);
      return { matchedRouteId: last, iterations, elapsedUs, mode: batched ? "in-wasm-batch" : "js-per-call" };
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) this.poisoned = true;
      throw err;
    } finally {
      this.free(ptr, pb.length);
    }
  }

  hasCapStep(): boolean {
    return typeof this.ex.drippy_cap_step === "function";
  }

  /**
   * Executes one step of the Binary Capability ABI trampoline (`drippy_cap_step`) on a printed WASM service.
   */
  capStep(opts: {
    stepIdx: number;
    scopeCode: number;
    dryRun: boolean;
    approvalVerified: boolean;
    allowedCaps: number;
    domain: number;
    opcode: number;
    reqFlags?: number;
    binding: string;
    payload: Uint8Array;
  }): CapStepResult {
    const fn = this.ex.drippy_cap_step;
    if (typeof fn !== "function") {
      return {
        outcome: "denied",
        status: 403,
        bodyBytes: encoder.encode('{"error":"Service WASM was not compiled with drippy_cap_step capability support","code":"CAP_ABI_UNAVAILABLE"}'),
      };
    }
    const bindingBytes = encoder.encode(opts.binding);
    const frame = new Uint8Array(18 + bindingBytes.length + opts.payload.length);
    const dv = new DataView(frame.buffer);
    frame[0] = 1;
    frame[1] = opts.stepIdx & 0xff;
    frame[2] = opts.scopeCode & 0xff;
    frame[3] = (opts.dryRun ? 1 : 0) | (opts.approvalVerified ? 2 : 0);
    dv.setUint32(4, opts.allowedCaps >>> 0, true);
    const hint = (opts.domain & 0xff) | ((opts.opcode & 0xff) << 8) | (((opts.reqFlags ?? 0) & 0xff) << 16);
    dv.setUint32(8, hint >>> 0, true);
    dv.setUint16(12, bindingBytes.length, true);
    dv.setUint32(14, opts.payload.length >>> 0, true);
    frame.set(bindingBytes, 18);
    frame.set(opts.payload, 18 + bindingBytes.length);

    const inPtr = this.alloc(frame.length);
    try {
      this.mem().set(frame, inPtr);
      const outBytes = this.readStatic((outPtr, outCap) => fn(inPtr, frame.length, outPtr, outCap), 4096);
      if (outBytes.length < 8 || outBytes[0] !== 1) {
        throw new Error("Malformed capability ABI output frame");
      }
      const odv = new DataView(outBytes.buffer, outBytes.byteOffset, outBytes.byteLength);
      const outcome = outBytes[1];
      if (outcome === 0 || outcome === 2) {
        const status = odv.getUint16(2, true);
        const blen = odv.getUint32(4, true);
        if (8 + blen > outBytes.length) throw new Error(`Malformed capability ABI bodyLen overflow: ${blen}`);
        return {
          outcome: outcome === 0 ? "done" : "denied",
          status,
          bodyBytes: outBytes.slice(8, 8 + blen),
        };
      }
      if (outcome !== 1 || outBytes.length < 14) {
        throw new Error(`Malformed capability ABI need_effects frame`);
      }
      const stepIdx = odv.getUint16(2, true);
      const effCount = odv.getUint16(4, true);
      const contLen = odv.getUint32(6, true);
      let pos = 14 + contLen;
      const effects: CapEffectReq[] = [];
      for (let i = 0; i < effCount; i++) {
        if (pos + 12 > outBytes.length) throw new Error("Malformed capability ABI effect header overflow");
        const reqId = odv.getUint16(pos, true);
        const domain = outBytes[pos + 2];
        const opcode = outBytes[pos + 3];
        const flags = outBytes[pos + 4];
        const bLen = odv.getUint16(pos + 6, true);
        const pLen = odv.getUint32(pos + 8, true);
        const bStart = pos + 12;
        const pStart = bStart + bLen;
        if (pStart + pLen > outBytes.length) throw new Error("Malformed capability ABI effect slice overflow");
        effects.push({
          reqId,
          domain,
          opcode,
          flags,
          binding: decoder.decode(outBytes.subarray(bStart, pStart)),
          payload: outBytes.slice(pStart, pStart + pLen),
        });
        pos = pStart + pLen;
      }
      return { outcome: "need_effects", stepIdx, effects };
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) this.poisoned = true;
      throw err;
    } finally {
      this.free(inPtr, frame.length);
    }
  }

  /**
   * Executes drippy_exec AT MOST ONCE against a pre-allocated 2 MiB reusable WASM buffer.
   * Never retries drippy_exec on overflow, eliminating double handler execution.
   */
  execOnce(frame: Uint8Array): {
    status: number;
    ctCode: number;
    contentType: string;
    cacheControl: string;
    flags: number;
    routeIndex: number;
    budgetSpent: number;
    bodyBytes: Uint8Array;
  } {
    const outPtr = this.ensureOutScratch();
    const inPtr = this.alloc(frame.length);
    try {
      this.mem().set(frame, inPtr);
      const written = this.ex.drippy_exec(inPtr, frame.length, outPtr, MAX_SINGLE_EXEC_RESPONSE_BYTES);
      if (written >= 16) {
        const m = this.mem();
        const status = m[outPtr] | (m[outPtr + 1] << 8);
        const ctCode = m[outPtr + 2];
        const flags = m[outPtr + 3];
        const routeIndex = m[outPtr + 4] | (m[outPtr + 5] << 8);
        const cacheCode = m[outPtr + 7];
        const budgetSpent = (m[outPtr + 8] | (m[outPtr + 9] << 8) | (m[outPtr + 10] << 16) | (m[outPtr + 11] << 24)) >>> 0;
        const bodyLen = (m[outPtr + 12] | (m[outPtr + 13] << 8) | (m[outPtr + 14] << 16) | (m[outPtr + 15] << 24)) >>> 0;
        if (bodyLen > MAX_SINGLE_EXEC_RESPONSE_BYTES - 16 || outPtr + 16 + bodyLen > m.length) {
          throw new Error(`Invalid WASM response bodyLen ${bodyLen}`);
        }
        return {
          status,
          ctCode,
          contentType: PRINTED_CONTENT_TYPES[ctCode] ?? PRINTED_CONTENT_TYPES[0],
          cacheControl: PRINTED_CACHE_HEADERS[cacheCode] ?? "no-store",
          flags,
          routeIndex,
          budgetSpent,
          bodyBytes: m.slice(outPtr + 16, outPtr + 16 + bodyLen),
        };
      }
      if (written < -16) {
        return {
          status: 500,
          ctCode: 0,
          contentType: PRINTED_CONTENT_TYPES[0],
          cacheControl: "no-store",
          flags: 0,
          routeIndex: 65535,
          budgetSpent: 1,
          bodyBytes: encoder.encode(
            JSON.stringify({
              error: "Handler response exceeded 2 MiB single-execution buffer limit",
              code: "RESPONSE_TOO_LARGE",
              required_bytes: -written,
            })
          ),
        };
      }
      throw new Error(`drippy_exec returned error code ${written}`);
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) this.poisoned = true;
      throw err;
    } finally {
      this.free(inPtr, frame.length);
    }
  }
}
