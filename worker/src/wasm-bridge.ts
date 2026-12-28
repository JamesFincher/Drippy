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

interface BloodWasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  __wasm_call_ctors?: () => void;
  blood_alloc: (size: number, align: number) => number;
  blood_free: (ptr: number, size: number) => void;
  drippy_handle: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number;
  drippy_openapi: (outPtr: number, outCap: number) => number;
  drippy_llms_txt: (outPtr: number, outCap: number) => number;
  drippy_agent_card: (outPtr: number, outCap: number) => number;
  drippy_route_match_bench: (methodCode: number, pathPtr: number, pathLen: number) => number;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class DrippyWasmKernel {
  private readonly exports: BloodWasmExports;

  constructor(wasmModule: WebAssembly.Module) {
    const instance = new WebAssembly.Instance(wasmModule, {});
    this.exports = instance.exports as BloodWasmExports;
    if (typeof this.exports.__wasm_call_ctors === "function") {
      this.exports.__wasm_call_ctors();
    }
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

  private readDynamicString(
    invoke: (outPtr: number, outCap: number) => number,
    initialCap = 16384
  ): string {
    let cap = initialCap;
    for (let attempt = 0; attempt < 2; attempt++) {
      const allocCap = cap;
      const outPtr = this.alloc(allocCap);
      try {
        const written = invoke(outPtr, allocCap);
        if (written >= 0) {
          // Always re-acquire view after WASM call in case memory.grow occurred
          const view = new Uint8Array(this.exports.memory.buffer, outPtr, written);
          return decoder.decode(view);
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

  handle(input: EngineInput): EngineOutput {
    const inBytes = encoder.encode(JSON.stringify(input));
    const inPtr = this.alloc(inBytes.length);
    try {
      new Uint8Array(this.exports.memory.buffer, inPtr, inBytes.length).set(inBytes);
      const outJson = this.readDynamicString(
        (outPtr, outCap) =>
          this.exports.drippy_handle(inPtr, inBytes.length, outPtr, outCap),
        32768
      );
      return JSON.parse(outJson) as EngineOutput;
    } finally {
      this.free(inPtr, inBytes.length);
    }
  }

  openapi(): string {
    return this.readDynamicString((p, c) => this.exports.drippy_openapi(p, c), 16384);
  }

  llmsTxt(): string {
    return this.readDynamicString((p, c) => this.exports.drippy_llms_txt(p, c), 8192);
  }

  agentCard(): string {
    return this.readDynamicString((p, c) => this.exports.drippy_agent_card(p, c), 4096);
  }

  benchRouteMatch(methodCode: number, pathStr: string, iterations: number): {
    matchedRouteId: number;
    iterations: number;
    elapsedUs: number;
  } {
    const pathBytes = encoder.encode(pathStr);
    const pathPtr = this.alloc(pathBytes.length);
    try {
      new Uint8Array(this.exports.memory.buffer, pathPtr, pathBytes.length).set(pathBytes);
      const t0 = performance.now();
      let last = -1;
      for (let i = 0; i < iterations; i++) {
        last = this.exports.drippy_route_match_bench(methodCode, pathPtr, pathBytes.length);
      }
      const elapsedUs = Math.round((performance.now() - t0) * 1000);
      return { matchedRouteId: last, iterations, elapsedUs };
    } finally {
      this.free(pathPtr, pathBytes.length);
    }
  }
}
