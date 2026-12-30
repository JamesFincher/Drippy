// Auto-generated from runtime/protocol.json & runtime/blood/emit_ts_abi.blood — DO NOT EDIT MANUALLY.
// Re-generate via: node scripts/emit-ts-abi.mjs

export const PROTOCOL = {
  "VERSION": "1.0.1",
  "BLOOD_VERSION": "0.0.25",
  "CAP_ABI_VERSION": 1,
  "EXEC_ABI_VERSION": 1,
  "POLICY_ABI_VERSION": 1,
  "OK": 200,
  "CREATED": 201,
  "ACCEPTED": 202,
  "PUBSUB_PUBLISH_STATUS": 202,
  "STATE_OK": 200,
  "NO_CONTENT": 204,
  "FOUND": 302,
  "BAD_REQUEST": 400,
  "UNAUTHORIZED": 401,
  "FORBIDDEN": 403,
  "NOT_FOUND": 404,
  "METHOD_NOT_ALLOWED": 405,
  "CONFLICT": 409,
  "GONE": 410,
  "URI_TOO_LONG": 414,
  "VALIDATION_ERROR": 422,
  "UPGRADE_REQUIRED": 426,
  "RATE_LIMITED": 429,
  "HEADER_FIELDS_TOO_LARGE": 431,
  "INTERNAL_ERROR": 500,
  "BAD_GATEWAY": 502,
  "SERVICE_UNAVAILABLE": 503,
  "MAX_SQLITE_BOUND_PARAMS": 100,
  "MAX_CAP_STEPS": 8,
  "MAX_EFFECTS_PER_STEP": 32,
  "MAX_SINGLE_EXEC_RESPONSE_BYTES": 2097152,
  "MAX_REALTIME_TICKET_TTL_SEC": 300,
  "WASM_GZIP_BUDGET_LEAN_API": 102400,
  "WASM_GZIP_BUDGET_STANDARD": 153600,
  "WASM_GZIP_BUDGET_KITCHEN_SINK": 256000,
  "DOMAINS": {
    "DB": 1,
    "STATE": 2,
    "PUBSUB": 3,
    "KV": 4,
    "R2": 5,
    "QUEUE": 6,
    "AI": 7,
    "VECTORIZE": 8,
    "RPC": 9
  },
  "CAPS": {
    "CAP_DB_READ": 1,
    "CAP_DB_WRITE": 2,
    "CAP_STATE_READ": 4,
    "CAP_STATE_WRITE": 8,
    "CAP_PUBSUB_PUB": 16,
    "CAP_PUBSUB_BROADCAST": 32,
    "CAP_KV_READ": 64,
    "CAP_KV_WRITE": 128,
    "CAP_R2_READ": 256,
    "CAP_R2_WRITE": 512,
    "CAP_QUEUE_SEND": 1024,
    "CAP_AI_RUN": 2048,
    "CAP_VECTOR_READ": 4096,
    "CAP_VECTOR_WRITE": 8192,
    "CAP_RPC_READ": 16384,
    "CAP_RPC_MUTATE": 32768,
    "CAP_READ_ONLY_MASK": 22853,
    "CAP_WRITE_MASK": 42682,
    "CAP_ALL_MASK": 65535
  },
  "ERRORS": {
    "ROUTE_NOT_FOUND": "ROUTE_NOT_FOUND",
    "INVALID_PATH": "INVALID_PATH",
    "UNAUTHENTICATED": "UNAUTHENTICATED",
    "SCOPE_READ_ONLY": "SCOPE_READ_ONLY",
    "APPROVAL_TIER_REQUIRED": "APPROVAL_TIER_REQUIRED",
    "MISSING_APPROVAL_TOKEN": "MISSING_APPROVAL_TOKEN",
    "AGENT_BUDGET_EXHAUSTED": "AGENT_BUDGET_EXHAUSTED",
    "IDEMPOTENCY_KEY_CONFLICT": "IDEMPOTENCY_KEY_CONFLICT",
    "VALIDATION_ERROR": "VALIDATION_ERROR",
    "JSON_DECODE_ERROR": "JSON_DECODE_ERROR",
    "CAP_DENIED": "CAP_DENIED",
    "CAP_BINDING_DENIED": "CAP_BINDING_DENIED",
    "CAP_TABLE_UNDECLARED": "CAP_TABLE_UNDECLARED",
    "CAP_MAX_STEPS": "CAP_MAX_STEPS",
    "SQL_PARAM_LIMIT_EXCEEDED": "SQL_PARAM_LIMIT_EXCEEDED",
    "SQL_COLUMN_INVALID": "SQL_COLUMN_INVALID",
    "SQL_READ_ONLY_VIOLATION": "SQL_READ_ONLY_VIOLATION",
    "OAUTH_CODE_REPLAYED": "OAUTH_CODE_REPLAYED",
    "OAUTH_NONCE_STORE_UNAVAILABLE": "OAUTH_NONCE_STORE_UNAVAILABLE",
    "RPC_HOP_EXCEEDED": "RPC_HOP_LIMIT_EXCEEDED",
    "RPC_SCOPE_ESCALATION": "RPC_SCOPE_ESCALATION",
    "RPC_BUDGET_ESCALATION": "RPC_BUDGET_ESCALATION",
    "RPC_TARGET_MISMATCH": "RPC_TARGET_MISMATCH",
    "SHARD_ACCESS_DENIED": "SHARD_ACCESS_DENIED",
    "SHARD_UNAVAILABLE": "SHARD_UNAVAILABLE",
    "STAGE_LEASE_CONFLICT": "STAGE_LEASE_CONFLICT",
    "NAMESPACE_ACCESS_DENIED": "NAMESPACE_ACCESS_DENIED",
    "ROOM_ACCESS_DENIED": "ROOM_ACCESS_DENIED",
    "RESPONSE_CONTRACT_VIOLATION": "RESPONSE_CONTRACT_VIOLATION",
    "RPC_OPERATION_UNDECLARED": "RPC_OPERATION_UNDECLARED",
    "RPC_METHOD_MISMATCH": "RPC_METHOD_MISMATCH",
    "TENANT_OWNERSHIP_VIOLATION": "TENANT_OWNERSHIP_VIOLATION",
    "RECONCILIATION_REQUIRED": "RECONCILIATION_REQUIRED"
  },
  "DEV_KEYS": {
    "READ_ONLY": "drippy_dev_ro_key",
    "STANDARD": "drippy_dev_std_key",
    "ADMIN": "drippy_dev_admin_key"
  }
} as const;

export type DrippyErrorCode = (typeof PROTOCOL.ERRORS)[keyof typeof PROTOCOL.ERRORS];

export interface WasmExportSpec {
  readonly name: string;
  readonly kind: "function" | "memory";
  readonly arity: number;
}

export const REQUIRED_WASM_EXPORTS = {
  "core": [
    {
      "name": "memory",
      "kind": "memory",
      "arity": 0
    },
    {
      "name": "blood_alloc",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "blood_free",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "drippy_handle",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_fast_dispatch",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_fast_exec",
      "kind": "function",
      "arity": 15
    },
    {
      "name": "drippy_openapi",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "drippy_llms_txt",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "drippy_agent_card",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "drippy_route_match_bench",
      "kind": "function",
      "arity": 3
    },
    {
      "name": "drippy_bench_router_batch",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_mutate_eval",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_mutate_undo",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_shard_route_check",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_shard_mutate_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_shard_commit_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_shard_abort_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_shard_undo_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_outbox_policy",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_upcast_entity",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_cap_step",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_docs_html",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_rpc_policy",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_oauth_policy",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_http_guard",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_service_policy",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_fabric_policy",
      "kind": "function",
      "arity": 4
    }
  ],
  "base": [
    {
      "name": "memory",
      "kind": "memory",
      "arity": 0
    },
    {
      "name": "blood_alloc",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "blood_free",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "drippy_exec",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_route_meta",
      "kind": "function",
      "arity": 3
    },
    {
      "name": "drippy_openapi",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "drippy_llms_txt",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "drippy_agent_card",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "drippy_route_match_bench",
      "kind": "function",
      "arity": 3
    },
    {
      "name": "drippy_bench_router_batch",
      "kind": "function",
      "arity": 4
    }
  ],
  "docsUi": [
    {
      "name": "drippy_docs_html",
      "kind": "function",
      "arity": 4
    }
  ],
  "shard": [
    {
      "name": "drippy_shard_route_check",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_mutate_eval",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_mutate_undo",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_shard_mutate_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_shard_commit_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_shard_abort_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_shard_undo_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_outbox_policy",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_upcast_entity",
      "kind": "function",
      "arity": 4
    }
  ],
  "capAbi": [
    {
      "name": "drippy_cap_step",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "drippy_service_policy",
      "kind": "function",
      "arity": 4
    }
  ],
  "rpc": [
    {
      "name": "drippy_rpc_policy",
      "kind": "function",
      "arity": 4
    }
  ],
  "oauth": [
    {
      "name": "drippy_oauth_policy",
      "kind": "function",
      "arity": 4
    }
  ],
  "httpGuard": [
    {
      "name": "drippy_http_guard",
      "kind": "function",
      "arity": 4
    }
  ],
  "state": [
    {
      "name": "drippy_fabric_policy",
      "kind": "function",
      "arity": 4
    }
  ],
  "pubsub": [
    {
      "name": "drippy_fabric_policy",
      "kind": "function",
      "arity": 4
    }
  ]
} as const satisfies Record<
  string,
  readonly WasmExportSpec[]
>;

export type WasmFeatureSet = keyof typeof REQUIRED_WASM_EXPORTS;

// ---------------------------------------------------------------------------
// Blood-Derived Discriminated Unions (Enforce Exhaustive `never` Switches in TS)
// ---------------------------------------------------------------------------

export interface CapEffectFrame {
  readonly reqId: number;
  readonly domain: number;
  readonly opcode: number;
  readonly flags: number;
  readonly binding: string;
  readonly payload: Uint8Array;
}

export type CapOutcome =
  | { readonly kind: "done"; readonly status: number; readonly bodyBytes: Uint8Array }
  | { readonly kind: "need_effects"; readonly stepIdx: number; readonly effects: readonly CapEffectFrame[] }
  | { readonly kind: "denied"; readonly status: number; readonly bodyBytes: Uint8Array };

export type MutationAction =
  | "mutate"
  | "commit"
  | "abort"
  | "undo"
  | "state"
  | "stream"
  | "log"
  | "outbox"
  | "outbox_drain"
  | "account_get"
  | "account_credit";

export type RpcAttenuationResult =
  | {
      readonly kind: "allow";
      readonly scopes: readonly string[];
      readonly remainingBudget: number;
      readonly nextHopCount: number;
      readonly expMs: number;
    }
  | {
      readonly kind: "deny";
      readonly status: number;
      readonly code: string;
      readonly error: string;
    };

export type OAuthPolicyDecision =
  | { readonly kind: "allow_metadata"; readonly status: 200; readonly bodyJson: string }
  | { readonly kind: "allow_client"; readonly status: 201; readonly clientName: string; readonly redirectUris: readonly string[] }
  | { readonly kind: "allow_authorize"; readonly grantedScope: "read_only" | "standard" | "admin" }
  | { readonly kind: "allow_token"; readonly expiresInSec: number }
  | { readonly kind: "deny"; readonly status: number; readonly error: string; readonly errorDescription: string };

export type EdgeGuardDecision =
  | { readonly kind: "allow"; readonly dryRun: boolean; readonly normalizedMcpBody?: string }
  | { readonly kind: "deny"; readonly status: number; readonly code: string; readonly error: string };

export type SqlPlanPhase =
  | {
      readonly kind: "sync_sqlite";
      readonly statements: readonly {
        readonly op: "insert" | "select" | "get" | "update" | "delete" | "sql_query" | "sql_exec";
        readonly table: string;
        readonly sql: string;
        readonly paramsJson: string;
        readonly paramCount: number;
        readonly insertedRowJson?: string;
        readonly targetId?: string;
      }[];
    }
  | {
      readonly kind: "async_io";
      readonly effectsCount: number;
    }
  | {
      readonly kind: "deny";
      readonly status: number;
      readonly code: string;
      readonly errorBodyJson: string;
    };

export type ServicePlanDecision =
  | { readonly kind: "admit"; readonly currentRemaining: number; readonly resetAtMs: number }
  | { readonly kind: "replay"; readonly status: number }
  | { readonly kind: "deny"; readonly status: number; readonly code: string; readonly errorBodyJson: string; readonly retryAfterSec?: number };

export type StatePolicyDecision =
  | { readonly kind: "allow_kv"; readonly writeAllowed: boolean; readonly nextVersion: number; readonly expiresAtMs: number | null }
  | { readonly kind: "allow_lock"; readonly acquired: boolean; readonly fencingToken: number; readonly expiresAtMs: number }
  | { readonly kind: "allow_ratelimit"; readonly allowed: boolean; readonly remaining: number; readonly resetAtMs: number; readonly retryAfterSec: number }
  | { readonly kind: "deny"; readonly status: number; readonly code: string; readonly error: string };

export type PubSubPolicyDecision =
  | { readonly kind: "allow_publish"; readonly status: typeof PROTOCOL.PUBSUB_PUBLISH_STATUS; readonly topic: string }
  | { readonly kind: "allow_stream"; readonly afterSeq: number; readonly sseFrame?: string }
  | { readonly kind: "deny"; readonly status: number; readonly code: string; readonly error: string };

export type ShardPlanDecision =
  | { readonly kind: "replay"; readonly status: number; readonly budgetRemaining: number; readonly body: string }
  | { readonly kind: "stage"; readonly budgetRemaining: number; readonly expiresAt: number }
  | { readonly kind: "commit"; readonly budgetRemaining: number }
  | { readonly kind: "deny"; readonly status: number; readonly budgetRemaining: number; readonly idempotencyStatus: "conflict" | "none"; readonly retryAfter?: string; readonly body: string };

export function assertExhaustive(value: never, context = "Blood policy decision"): never {
  throw new Error(`Unhandled ${context}: ${JSON.stringify(value)}`);
}

// ---------------------------------------------------------------------------
// Runtime WASM Export & Arity Verifier (Replaces `as unknown as` Blind Casts)
// ---------------------------------------------------------------------------

export function assertWasmExports<T extends Record<string, WebAssembly.ExportValue>>(
  exportsObj: WebAssembly.Exports,
  featureSets: readonly WasmFeatureSet[]
): T {
  if (!exportsObj || typeof exportsObj !== "object") {
    throw new TypeError("[WASM_ABI_MISMATCH] WebAssembly instance exports is not an object");
  }
  const seen = new Set<string>();
  for (const setName of featureSets) {
    const specs = REQUIRED_WASM_EXPORTS[setName];
    for (const spec of specs) {
      if (seen.has(spec.name)) continue;
      seen.add(spec.name);
      const val = exportsObj[spec.name];
      if (spec.kind === "memory") {
        if (!(val instanceof WebAssembly.Memory)) {
          throw new TypeError(`[WASM_ABI_MISMATCH] Export '${spec.name}' must be a WebAssembly.Memory`);
        }
      } else {
        if (typeof val !== "function") {
          throw new TypeError(`[WASM_ABI_MISMATCH] Missing required WASM function export '${spec.name}' (feature=${setName})`);
        }
        if (val.length !== spec.arity) {
          throw new TypeError(
            `[WASM_ABI_MISMATCH] WASM export '${spec.name}' arity mismatch: expected ${spec.arity}, got ${val.length}`
          );
        }
      }
    }
  }
  return exportsObj as T;
}

// ---------------------------------------------------------------------------
// Audited Binary Frame Trampoline Helper (Preserves blood_alloc / blood_free Sizes)
// ---------------------------------------------------------------------------

export interface WasmMemoryHost {
  readonly memory: WebAssembly.Memory;
  readonly blood_alloc: (size: number, align: number) => number;
  readonly blood_free: (ptr: number, size: number) => void;
}

export function callWasmFrame(
  host: WasmMemoryHost,
  fn: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number,
  inBytes: Uint8Array,
  initialOutCap = 4096,
  onPoison?: () => void
): Uint8Array {
  const inAllocSize = Math.max(1, inBytes.length);
  const inPtr = host.blood_alloc(inAllocSize, 16) >>> 0;
  if (inPtr === 0) {
    throw new Error(`[WASM_OOM] blood_alloc(${inAllocSize}) returned null`);
  }
  let poisoned = false;
  try {
    if (inBytes.length > 0) {
      new Uint8Array(host.memory.buffer).set(inBytes, inPtr);
    }
    let cap = Math.max(64, initialOutCap);
    for (let attempt = 0; attempt < 2; attempt++) {
      const allocCap = cap;
      const outPtr = host.blood_alloc(allocCap, 16) >>> 0;
      if (outPtr === 0) {
        throw new Error(`[WASM_OOM] blood_alloc(${allocCap}) returned null`);
      }
      try {
        const written = fn(inPtr, inBytes.length, outPtr, allocCap);
        if (written >= 0) {
          // Always re-acquire Uint8Array(host.memory.buffer) AFTER the WASM call in case memory.grow fired!
          const freshMem = new Uint8Array(host.memory.buffer);
          return freshMem.slice(outPtr, outPtr + written);
        }
        const needed = -written;
        if (needed <= allocCap || needed > PROTOCOL.MAX_SINGLE_EXEC_RESPONSE_BYTES * 2) {
          throw new Error(`[WASM_FRAME_OVERFLOW] Invalid requested output size ${needed}`);
        }
        cap = needed + 64;
      } catch (err) {
        if (err instanceof WebAssembly.RuntimeError) {
          poisoned = true;
          onPoison?.();
        }
        throw err;
      } finally {
        if (!poisoned) {
          host.blood_free(outPtr, allocCap);
        }
      }
    }
    throw new Error("[WASM_FRAME_OVERFLOW] Exceeded 2-attempt dynamic buffer growth limit");
  } finally {
    if (!poisoned) {
      host.blood_free(inPtr, inAllocSize);
    }
  }
}
