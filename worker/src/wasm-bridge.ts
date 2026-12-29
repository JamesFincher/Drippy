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

interface BloodWasmExports extends WebAssembly.Exports {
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

  constructor(wasmModule: WebAssembly.Module) {
    const instance = new WebAssembly.Instance(wasmModule, {});
    this.exports = instance.exports as BloodWasmExports;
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
    const allocSize = Math.max(1, size);
    const ptr = this.exports.blood_alloc(allocSize, 16) >>> 0;
    if (ptr === 0) {
      throw new Error(`Blood WASM blood_alloc(${allocSize}) failed`);
    }
    return ptr;
  }

  private free(ptr: number, size: number): void {
    const allocSize = Math.max(1, size);
    this.exports.blood_free(ptr, allocSize);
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

    const written = this.exports.drippy_fast_exec(
      packedMeta >>> 0,
      tokenBudget >>> 0,
      remainingBudget >>> 0,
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
    );

    if (written < 16) {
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

  handle(input: EngineInput): EngineOutput {
    const inBytes = encoder.encode(JSON.stringify(input));
    const inPtr = this.alloc(inBytes.length);
    try {
      this.mem().set(inBytes, inPtr);
      const outBytes = this.readDynamicBytes(
        (outPtr, outCap) =>
          this.exports.drippy_handle(inPtr, inBytes.length, outPtr, outCap),
        32768
      );
      return JSON.parse(decoder.decode(outBytes)) as EngineOutput;
    } finally {
      this.free(inPtr, inBytes.length);
    }
  }

  mutateEval(input: MutationEvalInput): MutationEvalOutput {
    const inBytes = encoder.encode(JSON.stringify(input));
    const inPtr = this.alloc(inBytes.length);
    try {
      this.mem().set(inBytes, inPtr);
      const outBytes = this.readDynamicBytes(
        (outPtr, outCap) =>
          this.exports.drippy_mutate_eval(inPtr, inBytes.length, outPtr, outCap),
        32768
      );
      return JSON.parse(decoder.decode(outBytes)) as MutationEvalOutput;
    } finally {
      this.free(inPtr, inBytes.length);
    }
  }

  mutateUndo(input: MutationUndoInput): MutationEvalOutput {
    const inBytes = encoder.encode(JSON.stringify(input));
    const inPtr = this.alloc(inBytes.length);
    try {
      this.mem().set(inBytes, inPtr);
      const outBytes = this.readDynamicBytes(
        (outPtr, outCap) =>
          this.exports.drippy_mutate_undo(inPtr, inBytes.length, outPtr, outCap),
        32768
      );
      return JSON.parse(decoder.decode(outBytes)) as MutationEvalOutput;
    } finally {
      this.free(inPtr, inBytes.length);
    }
  }

  shardRouteCheck(input: ShardRouteCheckInput): ShardRouteCheckOutput {
    const inBytes = encoder.encode(JSON.stringify(input));
    const inPtr = this.alloc(inBytes.length);
    try {
      this.mem().set(inBytes, inPtr);
      const outBytes = this.readDynamicBytes(
        (outPtr, outCap) =>
          this.exports.drippy_shard_route_check(inPtr, inBytes.length, outPtr, outCap),
        16384
      );
      return JSON.parse(decoder.decode(outBytes)) as ShardRouteCheckOutput;
    } finally {
      this.free(inPtr, inBytes.length);
    }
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
    const pathLen = this.writeStrFast(pathStr, mem, this.scratchInPtr, 4096);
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
