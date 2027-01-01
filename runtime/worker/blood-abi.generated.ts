// Auto-generated from runtime/protocol.json & runtime/blood/emit_ts_abi.blood — DO NOT EDIT MANUALLY.
// Re-generate via: node scripts/emit-ts-abi.mjs

export const PROTOCOL = {
  "VERSION": "1.0.1",
  "BLOOD_VERSION": "0.0.30",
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
  "DEFAULT_IDEMPOTENCY_LEASE_MS": 30000,
  "WASM_INSTANCE_RECYCLE_BYTES": 33554432,
  "DOMAINS": {
    "DB": 1,
    "STATE": 2,
    "PUBSUB": 3,
    "KV": 4,
    "R2": 5,
    "QUEUE": 6,
    "AI": 7,
    "VECTORIZE": 8,
    "RPC": 9,
    "HOST_UTILS": 10,
    "WORKFLOW": 11,
    "IMAGES": 12,
    "ANALYTICS": 13
  },
  "OPCODES": {
    "DB_SELECT": 1,
    "DB_INSERT": 2,
    "DB_UPDATE": 3,
    "DB_DELETE": 4,
    "DB_GET": 5,
    "DB_COUNT": 6,
    "DB_CAS": 7,
    "DB_SQL_QUERY": 8,
    "DB_SQL_EXEC": 9,
    "DB_SQL_BATCH": 10,
    "DB_OUTBOX_ENQUEUE": 11,
    "STATE_KV_GET": 1,
    "STATE_KV_PUT": 2,
    "STATE_LOCK_ACQUIRE": 3,
    "STATE_LOCK_RENEW": 4,
    "STATE_LOCK_RELEASE": 5,
    "STATE_RATELIMIT": 6,
    "PUBSUB_PUBLISH": 1,
    "PUBSUB_BROADCAST": 2,
    "KV_GET": 1,
    "KV_PUT": 2,
    "KV_DELETE": 3,
    "KV_CACHE_FILL": 4,
    "R2_GET": 1,
    "R2_PUT": 2,
    "R2_DELETE": 3,
    "R2_PRESIGN_GET": 4,
    "R2_PRESIGN_PUT": 5,
    "R2_GET_RANGE": 6,
    "R2_LIST": 7,
    "R2_DELETE_MANY": 8,
    "R2_DELETE_PREFIX": 9,
    "QUEUE_SEND": 2,
    "AI_RUN": 1,
    "VECTOR_QUERY": 1,
    "VECTOR_UPSERT": 2,
    "VECTOR_DELETE": 3,
    "RPC_CALL_READ": 1,
    "RPC_CALL_WRITE": 2,
    "HOST_UTIL_EXEC": 1,
    "WORKFLOW_CREATE": 1,
    "WORKFLOW_STATUS": 2,
    "WORKFLOW_SEND_EVENT": 3,
    "WORKFLOW_TERMINATE": 4,
    "IMAGES_TRANSFORM_R2": 1,
    "IMAGES_INFO_R2": 2,
    "ANALYTICS_WRITE": 1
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
    "CAP_WORKFLOW_READ": 65536,
    "CAP_WORKFLOW_WRITE": 131072,
    "CAP_IMAGES_READ": 262144,
    "CAP_ANALYTICS_WRITE": 524288,
    "CAP_READ_ONLY_MASK": 350533,
    "CAP_WRITE_MASK": 698042,
    "CAP_ALL_MASK": 1048575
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
    "RECONCILIATION_REQUIRED": "RECONCILIATION_REQUIRED",
    "IDEMPOTENCY_IN_PROGRESS": "IDEMPOTENCY_IN_PROGRESS",
    "RPC_CALLER_UNAUTHORIZED": "RPC_CALLER_UNAUTHORIZED",
    "EVIDENCE_SIGNATURE_INVALID": "EVIDENCE_SIGNATURE_INVALID",
    "EVIDENCE_LOCK_TIMEOUT": "EVIDENCE_LOCK_TIMEOUT",
    "TRAMPOLINE_UNGROUNDED_MUTATION": "TRAMPOLINE_UNGROUNDED_MUTATION",
    "SQL_PREPARE_INVALID": "SQL_PREPARE_INVALID"
  },
  "DEV_KEYS": {
    "READ_ONLY": "bw_dev_ro_key",
    "STANDARD": "bw_dev_std_key",
    "ADMIN": "bw_dev_admin_key"
  }
} as const;

export interface CapOpcodeSpec {
  readonly domain: number;
  readonly opcode: number;
  readonly name: string;
  readonly capBit: string | null;
  readonly capMask: number;
  readonly mutating: boolean;
}

export const CAP_OPCODE_TABLE: readonly CapOpcodeSpec[] = [
  {
    "domain": 1,
    "opcode": 1,
    "name": "DB_SELECT",
    "capBit": "CAP_DB_READ",
    "capMask": 1,
    "mutating": false
  },
  {
    "domain": 1,
    "opcode": 2,
    "name": "DB_INSERT",
    "capBit": "CAP_DB_WRITE",
    "capMask": 2,
    "mutating": true
  },
  {
    "domain": 1,
    "opcode": 3,
    "name": "DB_UPDATE",
    "capBit": "CAP_DB_WRITE",
    "capMask": 2,
    "mutating": true
  },
  {
    "domain": 1,
    "opcode": 4,
    "name": "DB_DELETE",
    "capBit": "CAP_DB_WRITE",
    "capMask": 2,
    "mutating": true
  },
  {
    "domain": 1,
    "opcode": 5,
    "name": "DB_GET",
    "capBit": "CAP_DB_READ",
    "capMask": 1,
    "mutating": false
  },
  {
    "domain": 1,
    "opcode": 6,
    "name": "DB_COUNT",
    "capBit": "CAP_DB_READ",
    "capMask": 1,
    "mutating": false
  },
  {
    "domain": 1,
    "opcode": 7,
    "name": "DB_CAS",
    "capBit": "CAP_DB_WRITE",
    "capMask": 2,
    "mutating": true
  },
  {
    "domain": 1,
    "opcode": 8,
    "name": "DB_SQL_QUERY",
    "capBit": "CAP_DB_READ",
    "capMask": 1,
    "mutating": false
  },
  {
    "domain": 1,
    "opcode": 9,
    "name": "DB_SQL_EXEC",
    "capBit": "CAP_DB_WRITE",
    "capMask": 2,
    "mutating": true
  },
  {
    "domain": 1,
    "opcode": 10,
    "name": "DB_SQL_BATCH",
    "capBit": "CAP_DB_WRITE",
    "capMask": 2,
    "mutating": true
  },
  {
    "domain": 1,
    "opcode": 11,
    "name": "DB_OUTBOX_ENQUEUE",
    "capBit": "CAP_DB_WRITE",
    "capMask": 2,
    "mutating": true
  },
  {
    "domain": 2,
    "opcode": 1,
    "name": "STATE_KV_GET",
    "capBit": "CAP_STATE_READ",
    "capMask": 4,
    "mutating": false
  },
  {
    "domain": 2,
    "opcode": 2,
    "name": "STATE_KV_PUT",
    "capBit": "CAP_STATE_WRITE",
    "capMask": 8,
    "mutating": true
  },
  {
    "domain": 2,
    "opcode": 3,
    "name": "STATE_LOCK_ACQUIRE",
    "capBit": "CAP_STATE_WRITE",
    "capMask": 8,
    "mutating": true
  },
  {
    "domain": 2,
    "opcode": 4,
    "name": "STATE_LOCK_RENEW",
    "capBit": "CAP_STATE_WRITE",
    "capMask": 8,
    "mutating": true
  },
  {
    "domain": 2,
    "opcode": 5,
    "name": "STATE_LOCK_RELEASE",
    "capBit": "CAP_STATE_WRITE",
    "capMask": 8,
    "mutating": true
  },
  {
    "domain": 2,
    "opcode": 6,
    "name": "STATE_RATELIMIT",
    "capBit": "CAP_STATE_READ",
    "capMask": 4,
    "mutating": true
  },
  {
    "domain": 3,
    "opcode": 1,
    "name": "PUBSUB_PUBLISH",
    "capBit": "CAP_PUBSUB_PUB",
    "capMask": 16,
    "mutating": true
  },
  {
    "domain": 3,
    "opcode": 2,
    "name": "PUBSUB_BROADCAST",
    "capBit": "CAP_PUBSUB_BROADCAST",
    "capMask": 32,
    "mutating": true
  },
  {
    "domain": 4,
    "opcode": 1,
    "name": "KV_GET",
    "capBit": "CAP_KV_READ",
    "capMask": 64,
    "mutating": false
  },
  {
    "domain": 4,
    "opcode": 2,
    "name": "KV_PUT",
    "capBit": "CAP_KV_WRITE",
    "capMask": 128,
    "mutating": true
  },
  {
    "domain": 4,
    "opcode": 3,
    "name": "KV_DELETE",
    "capBit": "CAP_KV_WRITE",
    "capMask": 128,
    "mutating": true
  },
  {
    "domain": 4,
    "opcode": 4,
    "name": "KV_CACHE_FILL",
    "capBit": "CAP_KV_READ",
    "capMask": 64,
    "mutating": true
  },
  {
    "domain": 5,
    "opcode": 1,
    "name": "R2_GET",
    "capBit": "CAP_R2_READ",
    "capMask": 256,
    "mutating": false
  },
  {
    "domain": 5,
    "opcode": 2,
    "name": "R2_PUT",
    "capBit": "CAP_R2_WRITE",
    "capMask": 512,
    "mutating": true
  },
  {
    "domain": 5,
    "opcode": 3,
    "name": "R2_DELETE",
    "capBit": "CAP_R2_WRITE",
    "capMask": 512,
    "mutating": true
  },
  {
    "domain": 5,
    "opcode": 4,
    "name": "R2_PRESIGN_GET",
    "capBit": "CAP_R2_READ",
    "capMask": 256,
    "mutating": false
  },
  {
    "domain": 5,
    "opcode": 5,
    "name": "R2_PRESIGN_PUT",
    "capBit": "CAP_R2_WRITE",
    "capMask": 512,
    "mutating": true
  },
  {
    "domain": 5,
    "opcode": 6,
    "name": "R2_GET_RANGE",
    "capBit": "CAP_R2_READ",
    "capMask": 256,
    "mutating": false
  },
  {
    "domain": 5,
    "opcode": 7,
    "name": "R2_LIST",
    "capBit": "CAP_R2_READ",
    "capMask": 256,
    "mutating": false
  },
  {
    "domain": 5,
    "opcode": 8,
    "name": "R2_DELETE_MANY",
    "capBit": "CAP_R2_WRITE",
    "capMask": 512,
    "mutating": true
  },
  {
    "domain": 5,
    "opcode": 9,
    "name": "R2_DELETE_PREFIX",
    "capBit": "CAP_R2_WRITE",
    "capMask": 512,
    "mutating": true
  },
  {
    "domain": 6,
    "opcode": 2,
    "name": "QUEUE_SEND",
    "capBit": "CAP_QUEUE_SEND",
    "capMask": 1024,
    "mutating": true
  },
  {
    "domain": 7,
    "opcode": 1,
    "name": "AI_RUN",
    "capBit": "CAP_AI_RUN",
    "capMask": 2048,
    "mutating": false
  },
  {
    "domain": 8,
    "opcode": 1,
    "name": "VECTOR_QUERY",
    "capBit": "CAP_VECTOR_READ",
    "capMask": 4096,
    "mutating": false
  },
  {
    "domain": 8,
    "opcode": 2,
    "name": "VECTOR_UPSERT",
    "capBit": "CAP_VECTOR_WRITE",
    "capMask": 8192,
    "mutating": true
  },
  {
    "domain": 8,
    "opcode": 3,
    "name": "VECTOR_DELETE",
    "capBit": "CAP_VECTOR_WRITE",
    "capMask": 8192,
    "mutating": true
  },
  {
    "domain": 9,
    "opcode": 1,
    "name": "RPC_CALL_READ",
    "capBit": "CAP_RPC_READ",
    "capMask": 16384,
    "mutating": false
  },
  {
    "domain": 9,
    "opcode": 2,
    "name": "RPC_CALL_WRITE",
    "capBit": "CAP_RPC_MUTATE",
    "capMask": 32768,
    "mutating": true
  },
  {
    "domain": 10,
    "opcode": 1,
    "name": "HOST_UTIL_EXEC",
    "capBit": null,
    "capMask": 0,
    "mutating": false
  },
  {
    "domain": 11,
    "opcode": 1,
    "name": "WORKFLOW_CREATE",
    "capBit": "CAP_WORKFLOW_WRITE",
    "capMask": 131072,
    "mutating": true
  },
  {
    "domain": 11,
    "opcode": 2,
    "name": "WORKFLOW_STATUS",
    "capBit": "CAP_WORKFLOW_READ",
    "capMask": 65536,
    "mutating": false
  },
  {
    "domain": 11,
    "opcode": 3,
    "name": "WORKFLOW_SEND_EVENT",
    "capBit": "CAP_WORKFLOW_WRITE",
    "capMask": 131072,
    "mutating": true
  },
  {
    "domain": 11,
    "opcode": 4,
    "name": "WORKFLOW_TERMINATE",
    "capBit": "CAP_WORKFLOW_WRITE",
    "capMask": 131072,
    "mutating": true
  },
  {
    "domain": 12,
    "opcode": 1,
    "name": "IMAGES_TRANSFORM_R2",
    "capBit": "CAP_IMAGES_READ",
    "capMask": 262144,
    "mutating": false
  },
  {
    "domain": 12,
    "opcode": 2,
    "name": "IMAGES_INFO_R2",
    "capBit": "CAP_IMAGES_READ",
    "capMask": 262144,
    "mutating": false
  },
  {
    "domain": 13,
    "opcode": 1,
    "name": "ANALYTICS_WRITE",
    "capBit": "CAP_ANALYTICS_WRITE",
    "capMask": 524288,
    "mutating": true
  }
] as const;

const CAP_OPCODE_INDEX = new Map<number, CapOpcodeSpec>(
  CAP_OPCODE_TABLE.map((entry) => [(entry.domain << 8) | entry.opcode, entry])
);

export function lookupCapOpcode(domain: number, opcode: number): CapOpcodeSpec | undefined {
  return CAP_OPCODE_INDEX.get(((domain & 0xff) << 8) | (opcode & 0xff));
}

export type BwErrorCode = (typeof PROTOCOL.ERRORS)[keyof typeof PROTOCOL.ERRORS];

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
      "name": "bw_handle",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_fast_dispatch",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_fast_exec",
      "kind": "function",
      "arity": 15
    },
    {
      "name": "bw_openapi",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "bw_llms_txt",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "bw_agent_card",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "bw_route_match_bench",
      "kind": "function",
      "arity": 3
    },
    {
      "name": "bw_bench_router_batch",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_mutate_eval",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_mutate_undo",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_shard_route_check",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_shard_mutate_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_shard_commit_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_shard_abort_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_shard_undo_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_outbox_policy",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_upcast_entity",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_cap_step",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_docs_html",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_rpc_policy",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_oauth_policy",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_http_guard",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_service_policy",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_fabric_policy",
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
      "name": "bw_exec",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_route_meta",
      "kind": "function",
      "arity": 3
    },
    {
      "name": "bw_openapi",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "bw_llms_txt",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "bw_agent_card",
      "kind": "function",
      "arity": 2
    },
    {
      "name": "bw_route_match_bench",
      "kind": "function",
      "arity": 3
    },
    {
      "name": "bw_bench_router_batch",
      "kind": "function",
      "arity": 4
    }
  ],
  "docsUi": [
    {
      "name": "bw_docs_html",
      "kind": "function",
      "arity": 4
    }
  ],
  "shard": [
    {
      "name": "bw_shard_route_check",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_mutate_eval",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_mutate_undo",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_shard_mutate_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_shard_commit_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_shard_abort_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_shard_undo_plan",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_outbox_policy",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_upcast_entity",
      "kind": "function",
      "arity": 4
    }
  ],
  "capAbi": [
    {
      "name": "bw_cap_step",
      "kind": "function",
      "arity": 4
    },
    {
      "name": "bw_service_policy",
      "kind": "function",
      "arity": 4
    }
  ],
  "rpc": [
    {
      "name": "bw_rpc_policy",
      "kind": "function",
      "arity": 4
    }
  ],
  "oauth": [
    {
      "name": "bw_oauth_policy",
      "kind": "function",
      "arity": 4
    }
  ],
  "httpGuard": [
    {
      "name": "bw_http_guard",
      "kind": "function",
      "arity": 4
    }
  ],
  "state": [
    {
      "name": "bw_fabric_policy",
      "kind": "function",
      "arity": 4
    }
  ],
  "pubsub": [
    {
      "name": "bw_fabric_policy",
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
