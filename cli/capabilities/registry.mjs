/**
 * BloodWorker 2.0 Versioned Capability Adapter Registry (`schemaVersion: "1.0.0"`).
 *
 * Maps reference runtime primitives (`do-sqlite`, `service-binding-rpc`, `cloudflare-queue`)
 * and platform bindings (`d1`, `kv`, `r2`, `state`, `pubsub`, `ai`, `vectorize`) with
 * explicit identity, effect, cost, failure, retry, recovery, and independent lifecycle
 * support flags (`stagingVerification: false` unless verified against live staging).
 */

export const REGISTRY_SCHEMA_VERSION = "1.0.0";

const COMMON_VERSION_CONSTRAINTS = Object.freeze({
  blood: ">=0.0.30",
  wrangler: ">=4.152.0",
  miniflare: ">=5.0.0",
  compatibilityDate: ">=2025-12-01",
});

function freezeAdapter(adapter) {
  return Object.freeze({
    ...adapter,
    declaration: Object.freeze({ ...adapter.declaration }),
    generatedSdk: Object.freeze({ ...adapter.generatedSdk }),
    requiredBindings: Object.freeze({ ...adapter.requiredBindings }),
    identityModel: Object.freeze({ ...adapter.identityModel }),
    effectModel: Object.freeze({ ...adapter.effectModel }),
    costModel: Object.freeze({ ...adapter.costModel }),
    localRunner: Object.freeze({ ...adapter.localRunner }),
    failureModes: Object.freeze(adapter.failureModes.map((m) => Object.freeze({ ...m }))),
    retrySemantics: Object.freeze({ ...adapter.retrySemantics }),
    recovery: Object.freeze({ ...adapter.recovery }),
    versionConstraints: Object.freeze({ ...COMMON_VERSION_CONSTRAINTS, ...(adapter.versionConstraints || {}) }),
    telemetry: Object.freeze({ ...adapter.telemetry }),
    evidenceLinks: Object.freeze([...adapter.evidenceLinks]),
    support: Object.freeze({
      declaration: Boolean(adapter.support.declaration),
      provisioning: Boolean(adapter.support.provisioning),
      localExecution: Boolean(adapter.support.localExecution),
      localVerification: Boolean(adapter.support.localVerification),
      stagingVerification: Boolean(adapter.support.stagingVerification),
    }),
  });
}

const ADAPTER_LIST = [
  // -------------------------------------------------------------------------
  // Reference Primitives
  // -------------------------------------------------------------------------
  freezeAdapter({
    id: "do-sqlite",
    version: "1.0.0",
    kind: "durable-object-sqlite",
    declaration: {
      directives: ["@bloodworker.service", "@bloodworker.shard", "@bloodworker.table"],
      scopes: ["do", "shard"],
      attributes: ["key", "jurisdiction", "location", "name", "fields", "shard"],
    },
    generatedSdk: {
      bloodFunctions: [
        "bw_db_insert",
        "bw_db_upsert",
        "bw_db_get",
        "bw_db_select",
        "bw_db_update",
        "bw_db_delete",
        "bw_sql_query",
      ],
      workerDrivers: ["runtime/worker/service-do.ts", "runtime/worker/shard-do.ts", "runtime/worker/service-sql-driver.ts"],
      doClasses: ["BwServiceDO", "BwShardDO"],
    },
    requiredBindings: {
      wrangler: ["durable_objects.bindings", "migrations[].new_sqlite_classes"],
      miniflareV5: { exportType: "durable-object", storage: "sqlite", envType: "durable-object" },
    },
    identityModel: {
      isolation: "per-object-sqlite-instance",
      tenantRouting: "deterministic idFromName(shardKey) enforced by Blood bw_shard_route_check",
      authEnforcement: "API key / JWT / trustedRpcPrincipal checked before DO stub dispatch",
    },
    effectModel: {
      capDomain: 1,
      capDomainName: "DB",
      capBits: ["CAP_DB_READ", "CAP_DB_WRITE"],
      transactional: true,
      storageEngine: "SQLite (WAL) inside Cloudflare Durable Object",
    },
    costModel: {
      defaultRouteCost: 1,
      mutationCost: 2,
      maxSqlBoundParams: 100,
      billingUnit: "DO requests + duration + SQLite rows read/written",
    },
    localRunner: {
      engine: "miniflare-v5-workerd",
      persistenceOption: "resourcePersistencePath",
      sqlitePathPattern: "do/<worker>-<ClassName>/<hex>.sqlite",
      coldRestartDurable: true,
      independentObserverSupported: true,
    },
    failureModes: [
      { code: "SHARD_ACCESS_DENIED", httpStatus: 403, cause: "Caller principal lacks access to target shard" },
      { code: "SHARD_UNAVAILABLE", httpStatus: 503, cause: "Durable Object namespace binding missing or unreachable" },
      { code: "STAGE_LEASE_CONFLICT", httpStatus: 409, cause: "Concurrent staged mutation lease contention" },
      { code: "CAP_TABLE_UNDECLARED", httpStatus: 403, cause: "SQL effect references undeclared @bloodworker.table" },
      { code: "SQL_PARAM_LIMIT_EXCEEDED", httpStatus: 400, cause: "SQL bound parameters exceed MAX_SQLITE_BOUND_PARAMS (100)" },
      { code: "SQL_READ_ONLY_VIOLATION", httpStatus: 403, cause: "Write SQL attempted on read_only or simulate route" },
    ],
    retrySemantics: {
      idempotency: "Idempotency-Key persisted in bw_idempotency SQLite table",
      safeRetry: "Safe for read_only and idempotent=true mutating routes with matching Idempotency-Key",
      conflictBehavior: "Returns IDEMPOTENCY_KEY_CONFLICT (409) on payload mismatch",
    },
    recovery: {
      coldRestart: "All committed SQLite transactions persist in resourcePersistencePath across Miniflare dispose/re-boot",
      stagedMutations: "BwShardDO reversible mutations support commit/abort/undo and TTL expiry",
      verification: "Direct node:sqlite inspection of DO .sqlite files via cli/scenarios/observer.mjs",
    },
    telemetry: {
      headers: ["X-Request-Id", "Server-Timing"],
      persistedTables: ["bw_budgets", "bw_idempotency", "bw_used_nonces"],
      observerSupported: true,
    },
    evidenceLinks: [
      "runtime/worker/service-do.ts",
      "runtime/worker/shard-do.ts",
      "tests/mesh-runtime/hops/hops.test.mjs",
      "tests/persistence-bindings.e2e.test.mjs",
    ],
    support: {
      declaration: true,
      provisioning: true,
      localExecution: true,
      localVerification: true,
      stagingVerification: false,
    },
  }),

  freezeAdapter({
    id: "service-binding-rpc",
    version: "1.0.0",
    kind: "worker-entrypoint-rpc",
    declaration: {
      directives: ["@bloodworker.use", "@bloodworker.edge", "@bloodworker.needs"],
      attributes: ["service", "binding", "from", "to", "via=rpc", "route", "scopes", "max_hops"],
    },
    generatedSdk: {
      bloodFunctions: ["bw_rpc_query", "bw_rpc_mutate", "bw_service_call"],
      workerDrivers: ["runtime/worker/fabric-rpc.ts", "runtime/worker/service-rpc-driver.ts"],
      entrypointClass: "BwRpcEntrypoint",
      rpcMethod: "invokeCapability(token, action, args)",
    },
    requiredBindings: {
      wrangler: ["services[].{binding,service,entrypoint}"],
      miniflareV5: { envType: "worker", worker: "<targetService>", exportName: "BwRpcEntrypoint" },
      secrets: ["BLOODWORKER_RPC_SECRET"],
    },
    identityModel: {
      envelope: "HMAC-SHA256 signed drpc1.<payloadB64>.<sigB64> attenuated capability token",
      claims: ["v", "tenant_id", "principal", "scopes", "remaining_budget", "hop_count", "max_hops", "trace_id", "caller_service", "target_service", "exp_ms"],
      policyKernel: "Blood WASM bw_rpc_policy",
      zeroHopInvariant: "Strictly Service Bindings / WorkerEntrypoint RPC; public HTTP/DNS internal edges forbidden",
    },
    effectModel: {
      capDomain: 9,
      capDomainName: "RPC",
      capBits: ["CAP_RPC_READ", "CAP_RPC_MUTATE"],
      opcodes: { query: 1, mutate: 2 },
      transactional: false,
    },
    costModel: {
      defaultRouteCost: 1,
      hopAccounting: "Remaining budget attenuated per hop; callee deducts actionCost",
      transportOverhead: "Zero public network hops (in-process workerd WorkerEntrypoint dispatch)",
    },
    localRunner: {
      engine: "miniflare-v5-workerd",
      multiWorkerSupported: true,
      sharedEphemeralSecret: "Generated per mesh run unless omitRpcSecret=true",
      missingPeerGate: "Mesh runner fails readiness with PEER_MISSING unless allowMissingPeers=true",
    },
    failureModes: [
      { code: "PEER_MISSING", httpStatus: 503, cause: "Required peer service absent from mesh boot configuration" },
      { code: "SERVICE_BINDING_UNAVAILABLE", httpStatus: 503, cause: "Peer binding missing or lacks invokeCapability" },
      { code: "RPC_SECRET_MISSING", httpStatus: 500, cause: "BLOODWORKER_RPC_SECRET not configured on caller or callee" },
      { code: "RPC_HOP_LIMIT_EXCEEDED", httpStatus: 403, cause: "hop_count exceeds max_hops" },
      { code: "RPC_SCOPE_ESCALATION", httpStatus: 403, cause: "Attempted attenuation outside parent token scopes" },
      { code: "RPC_BUDGET_ESCALATION", httpStatus: 403, cause: "Requested budget exceeds parent remaining_budget" },
      { code: "RPC_TARGET_MISMATCH", httpStatus: 403, cause: "Token target_service does not match callee BLOODWORKER_SERVICE_NAME" },
      { code: "RPC_OPERATION_UNDECLARED", httpStatus: 403, cause: "Callee action not declared on fabric edge contract" },
      { code: "RPC_METHOD_MISMATCH", httpStatus: 405, cause: "RPC read/mutate opcode mismatches callee HTTP method" },
    ],
    retrySemantics: {
      idempotency: "Caller-controlled; read queries safely retryable, mutating RPCs require idempotent callee design",
      automaticRetry: "None at RPC transport layer; caller or saga coordinator retries",
    },
    recovery: {
      peerRestart: "Miniflare restart re-wires all Service Bindings deterministically",
      compensation: "Multi-service mutating workflows declare @bloodworker.saga steps + compensate actions",
    },
    telemetry: {
      envelopeMeta: ["meta.service", "meta.action", "meta.tenant_id", "meta.principal", "meta.trace_id", "meta.hop_count", "meta.remaining_budget"],
      tracePropagation: "v1.4.0 baseline mints per-hop trace_id/hop_count=1; Queue C upgrades multi-hop propagation",
    },
    evidenceLinks: [
      "runtime/worker/fabric-rpc.ts",
      "runtime/worker/service-rpc-driver.ts",
      "tests/fabric-mesh.e2e.test.mjs",
      "tests/mesh-runtime/hops/hops.test.mjs",
    ],
    support: {
      declaration: true,
      provisioning: true,
      localExecution: true,
      localVerification: true,
      stagingVerification: false,
    },
  }),

  freezeAdapter({
    id: "cloudflare-queue",
    version: "1.0.0",
    kind: "async-queue-messaging",
    declaration: {
      directives: ["@bloodworker.binding kind=\"queue\"", "@bloodworker.on_queue", "@bloodworker.edge via=\"queue\"", "@bloodworker.event"],
      attributes: ["name", "queue", "max_batch_size", "max_batch_timeout", "max_retries", "dlq", "dead_letter_queue", "handler"],
    },
    generatedSdk: {
      bloodFunctions: ["bw_queue_send"],
      workerDrivers: ["runtime/worker/service-bindings.ts"],
      consumerHook: "export default { async queue(batch, env, ctx) }",
    },
    requiredBindings: {
      wrangler: ["queues.producers[]", "queues.consumers[]"],
      miniflareV5: { envType: "queue", triggerType: "queue" },
    },
    identityModel: {
      isolation: "Queue producer binding scoped to declaring service; consumer bound to explicit queue names",
      tenantPropagation: "Tenant metadata carried inside explicit event payload fields",
    },
    effectModel: {
      capDomain: 6,
      capDomainName: "QUEUE",
      capBits: ["CAP_QUEUE_SEND"],
      opcodes: { send: 2 },
      transactional: false,
      deliveryGuarantee: "at-least-once",
    },
    costModel: {
      defaultRouteCost: 1,
      batching: "Configurable max_batch_size (1..100) and max_batch_timeout",
      billingUnit: "Queue operations (write + read + delete per 64 KB chunk)",
    },
    localRunner: {
      engine: "miniflare-v5-workerd",
      producerSupported: true,
      consumerSupported: true,
      dlqSupported: true,
      notes: "Local Miniflare v5 delivers queue batches asynchronously to configured worker triggers",
    },
    failureModes: [
      { code: "CAP_DENIED", httpStatus: 403, cause: "Queue send attempted on read_only or simulate route" },
      { code: "CAP_BINDING_DENIED", httpStatus: 403, cause: "Undeclared queue producer binding" },
      { code: "QUEUE_CONSUMER_UNHANDLED", httpStatus: 500, cause: "Batch received for unregistered queue name" },
      { code: "RECONCILIATION_REQUIRED", httpStatus: 500, cause: "Message exhausted max_retries and routed to DLQ" },
    ],
    retrySemantics: {
      idempotency: "Consumers MUST handle at-least-once redelivery idempotently",
      maxRetries: "Configurable via @bloodworker.on_queue max_retries",
      deadLetterQueue: "Configurable via dlq / dead_letter_queue attribute",
    },
    recovery: {
      dlqReplay: "Inspect or replay dead-lettered messages after fixing consumer defect",
      outboxPattern: "Pair with do-sqlite outbox for crash-safe publish guarantees",
    },
    telemetry: {
      batchMetadata: ["batch.queue", "batch.messages.length", "msg.id", "msg.timestamp", "msg.attempts"],
    },
    evidenceLinks: [
      "cli/codegen-worker.mjs",
      "cli/cloudflare-config.mjs",
      "runtime/worker/service-bindings.ts",
      "examples/verified-commerce-fabric/services/fulfillment/ext/queue_handler.ts",
      "tests/mesh-runtime/commerce-fabric.e2e.test.mjs",
    ],
    support: {
      declaration: true,
      provisioning: true,
      localExecution: true,
      localVerification: true,
      stagingVerification: false,
    },
  }),

  // -------------------------------------------------------------------------
  // Platform Bindings
  // -------------------------------------------------------------------------
  freezeAdapter({
    id: "d1",
    version: "1.0.0",
    kind: "relational-sqlite-d1",
    declaration: {
      directives: ["@bloodworker.binding kind=\"d1\"", "@bloodworker.table scope=\"global\""],
      attributes: ["name", "fields", "replication"],
    },
    generatedSdk: {
      bloodFunctions: [
        "bw_db_insert",
        "bw_db_upsert",
        "bw_db_get",
        "bw_db_select",
        "bw_db_update",
        "bw_db_delete",
        "bw_sql_query",
      ],
      workerDrivers: ["runtime/worker/service-sql-driver.ts"],
    },
    requiredBindings: {
      wrangler: ["d1_databases[]"],
      miniflareV5: { envType: "d1" },
    },
    identityModel: {
      isolation: "Strict single-service ownership enforced by fabric verifyFabricContracts Gate 4",
      tenantIsolation: "Explicit tenant column scoping required for multi-tenant tables",
    },
    effectModel: {
      capDomain: 1,
      capDomainName: "DB",
      capBits: ["CAP_DB_READ", "CAP_DB_WRITE"],
      transactional: true,
      storageEngine: "Cloudflare D1 (SQLite)",
    },
    costModel: {
      defaultRouteCost: 1,
      maxSqlBoundParams: 100,
      billingUnit: "D1 rows read, rows written, and storage GB",
    },
    localRunner: {
      engine: "miniflare-v5-workerd",
      persistenceOption: "resourcePersistencePath",
      sqlitePathPattern: "d1/miniflare-D1DatabaseObject/<hex>.sqlite",
      coldRestartDurable: true,
      independentObserverSupported: true,
    },
    failureModes: [
      { code: "SQL_PARAM_LIMIT_EXCEEDED", httpStatus: 400, cause: "More than 100 bound parameters" },
      { code: "SQL_COLUMN_INVALID", httpStatus: 400, cause: "Query references invalid column identifier" },
      { code: "SQL_READ_ONLY_VIOLATION", httpStatus: 403, cause: "Write query attempted under read_only cap" },
      { code: "FABRIC_BINDING_ISOLATION", httpStatus: 400, cause: "Shared private D1 binding across two fabric services" },
    ],
    retrySemantics: {
      idempotency: "Read queries safe to retry; write queries require Idempotency-Key or UPSERT semantics",
    },
    recovery: {
      migrations: "Deterministic SQL migrations in .bw/<svc>/migrations/0001_init.sql",
      coldRestart: "Persisted in resourcePersistencePath/d1 across Miniflare restarts",
    },
    telemetry: {
      observerSupported: true,
      sqliteFiles: "d1/miniflare-D1DatabaseObject/*.sqlite",
    },
    evidenceLinks: ["runtime/worker/service-sql-driver.ts", "tests/persistence-bindings.e2e.test.mjs"],
    support: {
      declaration: true,
      provisioning: true,
      localExecution: true,
      localVerification: true,
      stagingVerification: false,
    },
  }),

  freezeAdapter({
    id: "kv",
    version: "1.0.0",
    kind: "key-value-store",
    declaration: {
      directives: ["@bloodworker.binding kind=\"kv\""],
      attributes: ["name"],
    },
    generatedSdk: {
      bloodFunctions: ["bw_kv_get", "bw_kv_put", "bw_kv_delete", "bw_kv_cache_fill"],
      workerDrivers: ["runtime/worker/service-bindings.ts"],
    },
    requiredBindings: {
      wrangler: ["kv_namespaces[]"],
      miniflareV5: { envType: "kv" },
    },
    identityModel: {
      isolation: "Strict single-service ownership in fabric; tenant prefixing recommended for multi-tenant keys",
    },
    effectModel: {
      capDomain: 4,
      capDomainName: "KV",
      capBits: ["CAP_KV_READ", "CAP_KV_WRITE"],
      opcodes: { get: 1, put: 2, delete: 3, cacheFill: 4 },
      transactional: false,
      consistency: "eventually-consistent globally (strongly consistent in local Miniflare)",
    },
    costModel: {
      defaultRouteCost: 1,
      billingUnit: "KV reads, writes, deletes, lists, and stored GB",
    },
    localRunner: {
      engine: "miniflare-v5-workerd",
      persistenceOption: "resourcePersistencePath",
      sqlitePathPattern: "kv/miniflare-KVNamespaceObject/<hex>.sqlite",
      coldRestartDurable: true,
    },
    failureModes: [
      { code: "CAP_DENIED", httpStatus: 403, cause: "KV write attempted on read_only or simulate route" },
      { code: "CAP_BINDING_DENIED", httpStatus: 403, cause: "Undeclared KV namespace binding" },
    ],
    retrySemantics: {
      idempotency: "GET/PUT/DELETE are naturally idempotent per key",
    },
    recovery: {
      coldRestart: "Persisted in resourcePersistencePath/kv across Miniflare restarts",
    },
    telemetry: {
      observerSupported: true,
      sqliteFiles: "kv/miniflare-KVNamespaceObject/*.sqlite",
    },
    evidenceLinks: ["runtime/worker/service-bindings.ts", "tests/persistence-bindings.e2e.test.mjs"],
    support: {
      declaration: true,
      provisioning: true,
      localExecution: true,
      localVerification: true,
      stagingVerification: false,
    },
  }),

  freezeAdapter({
    id: "r2",
    version: "1.0.0",
    kind: "object-storage",
    declaration: {
      directives: ["@bloodworker.binding kind=\"r2\"", "@bloodworker.on_r2_upload"],
      attributes: ["name", "bucket", "queue", "prefix", "suffix"],
    },
    generatedSdk: {
      bloodFunctions: [
        "bw_r2_get",
        "bw_r2_put",
        "bw_r2_put_typed",
        "bw_r2_delete",
        "bw_r2_get_b64",
        "bw_r2_put_b64",
        "bw_r2_put_req_body",
        "bw_r2_presign_get",
        "bw_r2_presign_put",
        "bw_r2_get_range",
        "bw_r2_list",
        "bw_r2_delete_many",
        "bw_r2_delete_prefix",
      ],
      workerDrivers: ["runtime/worker/service-bindings.ts"],
    },
    requiredBindings: {
      wrangler: ["r2_buckets[]"],
      miniflareV5: { envType: "r2" },
    },
    identityModel: {
      isolation: "Strict single-service bucket ownership in fabric; tenant key prefixing enforced by handler logic",
    },
    effectModel: {
      capDomain: 5,
      capDomainName: "R2",
      capBits: ["CAP_R2_READ", "CAP_R2_WRITE"],
      opcodes: { get: 1, put: 2, delete: 3, presign_get: 4, presign_put: 5, get_range: 6, list: 7, delete_many: 8, delete_prefix: 9 },
      transactional: false,
    },
    costModel: {
      defaultRouteCost: 1,
      billingUnit: "Class A (write/list) and Class B (read) operations + GB-month storage (zero egress)",
    },
    localRunner: {
      engine: "miniflare-v5-workerd",
      persistenceOption: "resourcePersistencePath",
      sqlitePathPattern: "r2/miniflare-R2BucketObject/<hex>.sqlite",
      coldRestartDurable: true,
    },
    failureModes: [
      { code: "CAP_DENIED", httpStatus: 403, cause: "R2 write/delete attempted on read_only or simulate route" },
      { code: "CAP_BINDING_DENIED", httpStatus: 403, cause: "Undeclared R2 bucket binding" },
    ],
    retrySemantics: {
      idempotency: "GET/PUT/DELETE idempotent by object key; binary uploads use base64 or request body streaming",
    },
    recovery: {
      coldRestart: "Blobs and metadata persisted in resourcePersistencePath/r2 across Miniflare restarts",
    },
    telemetry: {
      observerSupported: true,
      sqliteFiles: "r2/miniflare-R2BucketObject/*.sqlite",
    },
    evidenceLinks: ["runtime/worker/service-bindings.ts", "tests/hardening.e2e.test.mjs"],
    support: {
      declaration: true,
      provisioning: true,
      localExecution: true,
      localVerification: true,
      stagingVerification: false,
    },
  }),

  freezeAdapter({
    id: "state",
    version: "1.0.0",
    kind: "coordinated-state-locks-ratelimit",
    declaration: {
      directives: ["@bloodworker.state"],
      attributes: ["key", "adapter"],
    },
    generatedSdk: {
      bloodFunctions: [
        "bw_state_kv_get",
        "bw_state_kv_put",
        "bw_state_lock_acquire",
        "bw_state_lock_renew",
        "bw_state_lock_release",
        "bw_state_ratelimit",
      ],
      workerDrivers: ["runtime/worker/cf-state.ts", "runtime/worker/service-bindings.ts"],
      doClasses: ["BwStateDO"],
    },
    requiredBindings: {
      wrangler: ["durable_objects.bindings (BW_STATE)", "migrations[].new_sqlite_classes"],
      miniflareV5: { exportType: "durable-object", storage: "sqlite", envType: "durable-object" },
    },
    identityModel: {
      isolation: "Per-namespace Durable Object with fencing tokens on distributed locks",
      policyKernel: "Blood WASM bw_fabric_policy",
    },
    effectModel: {
      capDomain: 2,
      capDomainName: "STATE",
      capBits: ["CAP_STATE_READ", "CAP_STATE_WRITE"],
      opcodes: { kvGet: 1, kvPut: 2, lockAcquire: 3, lockRenew: 4, lockRelease: 5, rateLimit: 6 },
      transactional: true,
    },
    costModel: {
      defaultRouteCost: 1,
      billingUnit: "DO SQLite state requests + storage",
    },
    localRunner: {
      engine: "miniflare-v5-workerd",
      persistenceOption: "resourcePersistencePath",
      sqlitePathPattern: "do/<worker>-BwStateDO/<hex>.sqlite",
      coldRestartDurable: true,
      independentObserverSupported: true,
    },
    failureModes: [
      { code: "NAMESPACE_ACCESS_DENIED", httpStatus: 403, cause: "Caller unauthorized for target state namespace" },
      { code: "STATE_UNAVAILABLE", httpStatus: 503, cause: "BW_STATE binding missing" },
    ],
    retrySemantics: {
      idempotency: "Locks use monotonic fencing tokens + TTL lease renewal; rate-limit checks are atomic per DO",
    },
    recovery: {
      coldRestart: "Leases and KV entries persisted in BwStateDO SQLite; expired locks automatically reclaimable",
    },
    telemetry: {
      observerSupported: true,
      sqliteFiles: "do/*-BwStateDO/*.sqlite",
    },
    evidenceLinks: ["runtime/worker/cf-state.ts", "tests/hardening.e2e.test.mjs"],
    support: {
      declaration: true,
      provisioning: true,
      localExecution: true,
      localVerification: true,
      stagingVerification: false,
    },
  }),

  freezeAdapter({
    id: "pubsub",
    version: "1.0.0",
    kind: "realtime-room-pubsub",
    declaration: {
      directives: ["@bloodworker.pubsub"],
      attributes: ["key", "resumable"],
    },
    generatedSdk: {
      bloodFunctions: ["bw_pubsub_publish"],
      workerDrivers: ["runtime/worker/cf-pubsub.ts", "runtime/worker/service-bindings.ts"],
      doClasses: ["BwRoomDO"],
    },
    requiredBindings: {
      wrangler: ["durable_objects.bindings (BW_ROOM)", "migrations[].new_sqlite_classes"],
      miniflareV5: { exportType: "durable-object", storage: "sqlite", envType: "durable-object" },
    },
    identityModel: {
      isolation: "Per-room Durable Object with signed short-lived WebSocket/SSE tickets (<=300s)",
      policyKernel: "Blood WASM bw_fabric_policy",
    },
    effectModel: {
      capDomain: 3,
      capDomainName: "PUBSUB",
      capBits: ["CAP_PUBSUB_PUB", "CAP_PUBSUB_BROADCAST"],
      opcodes: { publish: 1 },
      transactional: true,
    },
    costModel: {
      defaultRouteCost: 1,
      billingUnit: "DO WebSocket Hibernation connections + SQLite replay log",
    },
    localRunner: {
      engine: "miniflare-v5-workerd",
      persistenceOption: "resourcePersistencePath",
      sqlitePathPattern: "do/<worker>-BwRoomDO/<hex>.sqlite",
      coldRestartDurable: true,
      independentObserverSupported: true,
    },
    failureModes: [
      { code: "ROOM_ACCESS_DENIED", httpStatus: 403, cause: "Caller unauthorized for target pubsub room" },
      { code: "PUBSUB_UNAVAILABLE", httpStatus: 503, cause: "BW_ROOM binding missing" },
    ],
    retrySemantics: {
      idempotency: "Resumable SSE/WS replay via monotonic sequence IDs and Last-Event-ID",
    },
    recovery: {
      coldRestart: "Room event history persisted in BwRoomDO SQLite for replay after reconnect/restart",
    },
    telemetry: {
      observerSupported: true,
      sqliteFiles: "do/*-BwRoomDO/*.sqlite",
    },
    evidenceLinks: ["runtime/worker/cf-pubsub.ts", "tests/fabric-mesh.e2e.test.mjs"],
    support: {
      declaration: true,
      provisioning: true,
      localExecution: true,
      localVerification: true,
      stagingVerification: false,
    },
  }),

  freezeAdapter({
    id: "ai",
    version: "1.0.0",
    kind: "workers-ai-inference",
    declaration: {
      directives: ["@bloodworker.binding kind=\"ai\"", "@bloodworker.ai_security"],
      attributes: ["name", "pii", "prompt_injection"],
    },
    generatedSdk: {
      bloodFunctions: ["bw_ai_run"],
      workerDrivers: ["runtime/worker/service-bindings.ts"],
    },
    requiredBindings: {
      wrangler: ["ai.{binding}"],
      miniflareV5: { envType: "ai", notes: "Requires remote Cloudflare account proxy for live inference" },
    },
    identityModel: {
      isolation: "Binding-scoped Worker AI access; optional @bloodworker.ai_security PII/prompt-injection guard",
    },
    effectModel: {
      capDomain: 7,
      capDomainName: "AI",
      capBits: ["CAP_AI_RUN"],
      opcodes: { run: 1 },
      transactional: false,
    },
    costModel: {
      defaultRouteCost: 2,
      billingUnit: "Workers AI Neurons per model invocation",
    },
    localRunner: {
      engine: "remote-only-or-mocked",
      offlineFallback: "wrangler.local.jsonc omits top-level ai binding for offline local dev",
      coldRestartDurable: false,
    },
    failureModes: [
      { code: "CAP_DENIED", httpStatus: 403, cause: "AI invocation attempted in simulate mode or without CAP_AI_RUN" },
      { code: "AI_BINDING_UNAVAILABLE", httpStatus: 503, cause: "Workers AI binding unavailable offline" },
    ],
    retrySemantics: {
      idempotency: "Inference calls are non-deterministic; caller controls retry budget",
    },
    recovery: {
      fallback: "Use wrangler.local.jsonc or mock binding in offline tests",
    },
    telemetry: {
      metrics: ["model", "latency_ms", "route_cost"],
    },
    evidenceLinks: ["cli/codegen-worker.mjs", "runtime/worker/service-bindings.ts", "tests/hardening.e2e.test.mjs"],
    support: {
      declaration: true,
      provisioning: true,
      localExecution: false,
      localVerification: false,
      stagingVerification: false,
    },
  }),

  freezeAdapter({
    id: "vectorize",
    version: "1.0.0",
    kind: "vector-index",
    declaration: {
      directives: ["@bloodworker.binding kind=\"vectorize\""],
      attributes: ["name"],
    },
    generatedSdk: {
      bloodFunctions: ["bw_vector_query", "bw_vector_upsert"],
      workerDrivers: ["runtime/worker/service-bindings.ts", "runtime/worker/service-do.ts"],
    },
    requiredBindings: {
      wrangler: ["vectorize[]"],
      miniflareV5: { envType: "vectorize", notes: "Local dev vector fallback uses BwServiceDO bw_dev_vectors SQLite table when remote Vectorize is absent" },
    },
    identityModel: {
      isolation: "Strict single-service ownership in fabric; namespace/metadata filtering for multi-tenant isolation",
    },
    effectModel: {
      capDomain: 8,
      capDomainName: "VECTORIZE",
      capBits: ["CAP_VECTOR_READ", "CAP_VECTOR_WRITE"],
      opcodes: { query: 1, upsert: 2 },
      transactional: false,
    },
    costModel: {
      defaultRouteCost: 1,
      billingUnit: "Queried vector dimensions + stored vector dimensions",
    },
    localRunner: {
      engine: "miniflare-v5-workerd-or-remote",
      localFallback: "BwServiceDO bw_dev_vectors SQLite table for offline dev",
      coldRestartDurable: true,
    },
    failureModes: [
      { code: "CAP_DENIED", httpStatus: 403, cause: "Vector upsert attempted on read_only or simulate route" },
      { code: "CAP_BINDING_DENIED", httpStatus: 403, cause: "Undeclared Vectorize index binding" },
    ],
    retrySemantics: {
      idempotency: "Vector upsert is idempotent by vector ID; queries are pure reads",
    },
    recovery: {
      rebuild: "Re-index embeddings from source of truth (D1 / DO SQLite / R2)",
    },
    telemetry: {
      observerSupported: true,
      devTable: "bw_dev_vectors",
    },
    evidenceLinks: ["runtime/worker/service-bindings.ts", "runtime/worker/service-do.ts"],
    support: {
      declaration: true,
      provisioning: true,
      localExecution: true,
      localVerification: false,
      stagingVerification: false,
    },
  }),
];

const ADAPTER_MAP = Object.freeze(
  Object.fromEntries(ADAPTER_LIST.map((adapter) => [adapter.id, adapter]))
);

export const CAPABILITY_REGISTRY = Object.freeze({
  schemaVersion: REGISTRY_SCHEMA_VERSION,
  adapters: ADAPTER_MAP,
});

/**
 * Look up a single capability adapter record by ID.
 * Returns `null` if unknown.
 */
export function getCapabilityAdapter(id) {
  if (typeof id !== "string" || !id.trim()) return null;
  const key = id.trim();
  return Object.prototype.hasOwnProperty.call(ADAPTER_MAP, key) ? ADAPTER_MAP[key] : null;
}

/**
 * Return all registered capability adapter records in deterministic order.
 */
export function listCapabilities() {
  return [...ADAPTER_LIST];
}

/**
 * Validate a list of required capability IDs against the versioned registry.
 * Checks existence and optionally enforces lifecycle support flags (e.g. `requireLocalExecution`).
 */
export function validateCapabilityRequirements(requiredIds, opts = {}) {
  const ids = Array.isArray(requiredIds) ? requiredIds : [];
  const requireLocalExecution = opts.requireLocalExecution === true;
  const requireLocalVerification = opts.requireLocalVerification === true;
  const requireStagingVerification = opts.requireStagingVerification === true;

  const seen = new Set();
  const valid = [];
  const unknown = [];
  const unsupportedLocal = [];
  const unsupportedLocalVerification = [];
  const unsupportedStaging = [];
  const adapters = {};

  for (const rawId of ids) {
    const id = typeof rawId === "string" ? rawId.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const adapter = getCapabilityAdapter(id);
    if (!adapter) {
      unknown.push(id);
      continue;
    }
    valid.push(id);
    adapters[id] = adapter;
    if (requireLocalExecution && !adapter.support.localExecution) {
      unsupportedLocal.push(id);
    }
    if (requireLocalVerification && !adapter.support.localVerification) {
      unsupportedLocalVerification.push(id);
    }
    if (requireStagingVerification && !adapter.support.stagingVerification) {
      unsupportedStaging.push(id);
    }
  }

  const ok =
    unknown.length === 0 &&
    unsupportedLocal.length === 0 &&
    unsupportedLocalVerification.length === 0 &&
    unsupportedStaging.length === 0;

  return {
    ok,
    schemaVersion: REGISTRY_SCHEMA_VERSION,
    valid,
    unknown,
    unsupportedLocal,
    unsupportedLocalVerification,
    unsupportedStaging,
    adapters,
  };
}
