/**
 * Generates a complete, self-contained, lint-clean Blood 0.0.30 package inside
 * `.bw/<service>/blood-pkg/` from a parsed BloodSpec AST:
 *   - package.blood
 *   - bw_runtime.blood    (SDK: BwCtx, BwResp, extractors, JSON escaper, guards)
 *   - generated_engine.blood  (O(1) prefix router, @bloodworker.validate, OpenAPI/llms/MCP, WASM ABI)
 *   - generated_tests.blood   (@budget zero-alloc trap, verify.property, pkg/verify + verify.breaks, main())
 */

import fs from "node:fs";
import path from "node:path";
import { BLOODWORKER_VERSION } from "./version.mjs";

const METHOD_CODES = {
  GET: 0,
  POST: 1,
  PATCH: 2,
  DELETE: 3,
  OPTIONS: 4,
  PUT: 5,
};

const TIER_CODES = {
  read_only: 0,
  mutating: 1,
  requires_approval: 2,
};

export function escapeBloodStr(str) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === "\\") out += "\\\\";
    else if (c === '"') out += '\\"';
    else if (c === "$") out += "$$";
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (c === "\t") out += "\\t";
    else out += c;
  }
  return out;
}

export function generatePackageLockBlood() {
  return `Lock {
  deps: [
    LockedDep {
      name: "verify"
      url: "https://github.com/anomalyco/blood.git"
      version: "0.1.0"
      ref: "refs/tags/v0.0.30"
      commit: "c28f09053cb2fdabfd3bd6ee6aa8222ad3614309"
      hash: "blake3:1d51e4a7b07146efa5da59b147a654fb5365c3b8f05d533f193259522ed531b1"
      path: "pkg/verify"
      test_only: true
    }
  ]
}
`;
}

const CAP_HELPER_CALL_RE =
  /\b(?:bw_await(?:_all)?|bw_(?:await(?:_all)?|db_[a-z0-9_]+|sql_[a-z0-9_]+|state_(?:kv_get|kv_put|lock_acquire|lock_renew|lock_release|ratelimit)|kv_(?:cache_fill|[a-z0-9_]+)|r2_(?:get|put|delete|get_b64|put_b64|put_req_body|put_typed|presign_get|presign_put|get_range|list|delete_many|delete_prefix|stream_resp)|queue_[a-z0-9_]+|ai_[a-z0-9_]+|vector_[a-z0-9_]+|workflow_[a-z0-9_]+|images_(?:transform_r2|info_r2|stream_r2_resp)|analytics_[a-z0-9_]+|rpc_[a-z0-9_]+|service_call|pubsub_publish|scratch_set|sha256(?:_b64)?|uuid|now_iso))\b/;
const STATE_EFFECT_RE = /\bbw_state_(?:kv_get|kv_put|lock_acquire|lock_renew|lock_release|ratelimit)\b/;
const PUBSUB_EFFECT_RE = /\bbw_pubsub_publish\b/;

export function getSpecFeatures(spec, opts = {}) {
  const routes = Array.isArray(spec.routes) ? spec.routes : [];
  const tables = Array.isArray(spec.tables) ? spec.tables : [];
  const bindings = Array.isArray(spec.bindings) ? spec.bindings : [];
  const needsShard = routes.some((r) => Boolean(r.mutation));
  const needsState =
    Boolean(spec.stateConfig) ||
    Boolean(spec.usesStateEffect) ||
    (typeof spec.source === "string" && STATE_EFFECT_RE.test(spec.source)) ||
    routes.some((r) => Array.isArray(r.needs) && r.needs.includes("cf.State"));
  const needsPubSub =
    Boolean(spec.pubsubConfig) ||
    Boolean(spec.usesPubSubEffect) ||
    (typeof spec.source === "string" && PUBSUB_EFFECT_RE.test(spec.source)) ||
    routes.some((r) => Array.isArray(r.needs) && r.needs.includes("cf.PubSub"));
  const needsCapAbi =
    spec.usesCapTrampoline !== undefined
      ? Boolean(spec.usesCapTrampoline)
      : (typeof spec.source === "string" && CAP_HELPER_CALL_RE.test(spec.source)) ||
        tables.length > 0 ||
        bindings.length > 0 ||
        (Array.isArray(spec.serviceDeps) && spec.serviceDeps.length > 0) ||
        routes.some((r) => Array.isArray(r.needs) && r.needs.length > 0);
  const needsDocsUi = true;
  const needsHttpGuard =
    Boolean(spec.edgeGuard) || routes.some((r) => Boolean(r.edgeGuard));
  const needsOauth = Boolean(spec.mcpConfig?.oauth);
  const needsRpc =
    Boolean(opts.includeFabricRpc) ||
    (Array.isArray(spec.serviceDeps) && spec.serviceDeps.length > 0);
  const needsFabricPolicy = needsState || needsPubSub;
  return {
    needsShard,
    needsState,
    needsPubSub,
    needsCapAbi,
    needsDocsUi,
    needsHttpGuard,
    needsOauth,
    needsRpc,
    needsFabricPolicy,
  };
}

export function generatePackageBlood(spec, opts = {}) {
  const pkgName = spec.namespace.split(".")[0];
  const feat = getSpecFeatures(spec, opts);
  const symbols = [
    "bw_exec",
    "bw_route_meta",
    "bw_openapi",
    "bw_llms_txt",
    "bw_agent_card",
    "bw_mcp_manifest",
    "bw_route_match_bench",
    "bw_bench_router_batch",
    "bw_docs_html",
  ];
  if (feat.needsShard) {
    symbols.push(
      "bw_shard_route_check",
      "bw_mutate_eval",
      "bw_mutate_undo",
      "bw_shard_mutate_plan",
      "bw_shard_commit_plan",
      "bw_shard_abort_plan",
      "bw_shard_undo_plan",
      "bw_outbox_policy",
      "bw_upcast_entity"
    );
  }
  if (feat.needsCapAbi) {
    symbols.push("bw_cap_step", "bw_service_policy");
  }
  if (feat.needsFabricPolicy) {
    symbols.push("bw_fabric_policy");
  }
  if (feat.needsHttpGuard) {
    symbols.push("bw_http_guard");
  }
  if (feat.needsOauth) {
    symbols.push("bw_oauth_policy");
  }
  if (feat.needsRpc) {
    symbols.push("bw_rpc_policy");
  }
  const symList = symbols.map((s) => `            "${s}"`).join(",\n");
  return `Package {
    name: "${escapeBloodStr(pkgName)}"
    version: "${escapeBloodStr(spec.version)}"
    entry: "${escapeBloodStr(spec.namespace)}.main"
    test_deps: [Dep { name: "verify", source: .Blood }]
    ffi: Ffi {
        symbols: [
${symList}
        ]
    }
}
`;
}

function buildRulesSchemaJson(rules, opts = {}) {
  const props = {};
  const required = [];
  const elemSchemaMap = {
    str: { type: "string" },
    int: { type: "integer" },
    f64: { type: "number" },
    bool: { type: "boolean" },
    json: { type: "object" },
  };
  for (const r of rules) {
    if (!r.optional) required.push(r.field);
    let prop;
    if (r.kind === "str") {
      prop = r.bounded === false ? { type: "string" } : { type: "string", minLength: r.min, maxLength: r.max };
    } else if (r.kind === "int") {
      prop = r.bounded === false ? { type: "integer" } : { type: "integer", minimum: r.min, maximum: r.max };
    } else if (r.kind === "f64") {
      prop = { type: "number" };
    } else if (r.kind === "enum") {
      prop = { type: "string", enum: r.nullable ? [...r.values, null] : r.values };
    } else if (r.kind === "bool") {
      prop = { type: "boolean" };
    } else if (r.kind === "array") {
      prop = r.itemType && elemSchemaMap[r.itemType]
        ? { type: "array", items: elemSchemaMap[r.itemType] }
        : { type: "array" };
    } else if (r.kind === "json") {
      prop = { type: "object" };
    } else {
      prop = {};
    }
    /** @type {any} */
    const anyProp = prop;
    if (r.nullable && typeof anyProp.type === "string") {
      anyProp.type = [anyProp.type, "null"];
      anyProp.nullable = true;
    }
    props[r.field] = prop;
  }
  const schema = { type: "object", required, properties: props };
  if (opts.extra === "deny") {
    schema.additionalProperties = false;
  }
  return schema;
}

function buildRouteSchemaJson(route) {
  return buildRulesSchemaJson(route.validates || []);
}

export function getMountedFabricRoutes(spec) {
  const feat = getSpecFeatures(spec);
  const existing = new Set(spec.routes.map((r) => `${r.method} ${r.pattern}`));
  const mounted = [];
  const pushIfNew = (item) => {
    const key = `${item.method} ${item.pattern}`;
    if (!existing.has(key)) {
      existing.add(key);
      mounted.push(item);
    }
  };
  if (feat.needsShard) {
    pushIfNew({
      id: "fabric_mutation_commit",
      method: "POST",
      pattern: "/_mutations/{mutation_id}/commit",
      params: ["mutation_id"],
      summary: "Commit a staged shard mutation",
      tier: "mutating",
      cost: 1,
      idempotent: true,
      sse: false,
    });
    pushIfNew({
      id: "fabric_mutation_abort",
      method: "POST",
      pattern: "/_mutations/{mutation_id}/abort",
      params: ["mutation_id"],
      summary: "Abort a staged shard mutation",
      tier: "mutating",
      cost: 1,
      idempotent: true,
      sse: false,
    });
    pushIfNew({
      id: "fabric_mutation_undo",
      method: "POST",
      pattern: "/_mutations/{mutation_id}/undo",
      params: ["mutation_id"],
      summary: "Execute compensating undo for a committed shard mutation",
      tier: "requires_approval",
      cost: 2,
      idempotent: true,
      sse: false,
    });
    pushIfNew({
      id: "fabric_tenant_outbox",
      method: "GET",
      pattern: "/v1/tenants/{tenant_id}/_mutations/outbox",
      params: ["tenant_id"],
      summary: "Inspect tenant shard transactional outbox",
      tier: "read_only",
      cost: 1,
      idempotent: false,
      sse: false,
    });
    pushIfNew({
      id: "fabric_tenant_stream",
      method: "GET",
      pattern: "/v1/tenants/{tenant_id}/stream",
      params: ["tenant_id"],
      summary: "Reactive tenant shard SSE/WebSocket commit stream",
      tier: "read_only",
      cost: 1,
      idempotent: false,
      sse: true,
    });
  }
  if (feat.needsState) {
    pushIfNew({
      id: "fabric_state_kv_get",
      method: "GET",
      pattern: "/v1/state/{ns}/kv/{key}",
      params: ["ns", "key"],
      summary: "Read cf.State KV key",
      tier: "read_only",
      cost: 1,
      idempotent: false,
      sse: false,
    });
    pushIfNew({
      id: "fabric_state_kv_put",
      method: "PUT",
      pattern: "/v1/state/{ns}/kv/{key}",
      params: ["ns", "key"],
      summary: "Write cf.State KV key (supports ex_ms, nx, xx)",
      tier: "mutating",
      cost: 1,
      idempotent: false,
      sse: false,
    });
    pushIfNew({
      id: "fabric_state_kv_delete",
      method: "DELETE",
      pattern: "/v1/state/{ns}/kv/{key}",
      params: ["ns", "key"],
      summary: "Delete cf.State KV key",
      tier: "mutating",
      cost: 1,
      idempotent: false,
      sse: false,
    });
    pushIfNew({
      id: "fabric_state_kv_incr",
      method: "POST",
      pattern: "/v1/state/{ns}/kv/{key}/incr",
      params: ["ns", "key"],
      summary: "Atomically increment cf.State KV counter",
      tier: "mutating",
      cost: 1,
      idempotent: false,
      sse: false,
    });
    pushIfNew({
      id: "fabric_state_lock_acquire",
      method: "POST",
      pattern: "/v1/state/{ns}/locks/{key}/acquire",
      params: ["ns", "key"],
      summary: "Acquire cf.State fenced distributed lock",
      tier: "mutating",
      cost: 1,
      idempotent: false,
      sse: false,
    });
    pushIfNew({
      id: "fabric_state_lock_renew",
      method: "POST",
      pattern: "/v1/state/{ns}/locks/{key}/renew",
      params: ["ns", "key"],
      summary: "Renew cf.State fenced distributed lock",
      tier: "mutating",
      cost: 1,
      idempotent: false,
      sse: false,
    });
    pushIfNew({
      id: "fabric_state_lock_release",
      method: "POST",
      pattern: "/v1/state/{ns}/locks/{key}/release",
      params: ["ns", "key"],
      summary: "Release cf.State fenced distributed lock",
      tier: "mutating",
      cost: 1,
      idempotent: false,
      sse: false,
    });
    pushIfNew({
      id: "fabric_state_zset_add",
      method: "POST",
      pattern: "/v1/state/{ns}/zset/{key}/add",
      params: ["ns", "key"],
      summary: "Add scored member to cf.State sorted set",
      tier: "mutating",
      cost: 1,
      idempotent: false,
      sse: false,
    });
    pushIfNew({
      id: "fabric_state_zset_range",
      method: "GET",
      pattern: "/v1/state/{ns}/zset/{key}/range",
      params: ["ns", "key"],
      summary: "Query cf.State sorted set range",
      tier: "read_only",
      cost: 1,
      idempotent: false,
      sse: false,
    });
    pushIfNew({
      id: "fabric_state_zset_rem",
      method: "DELETE",
      pattern: "/v1/state/{ns}/zset/{key}/{member}",
      params: ["ns", "key", "member"],
      summary: "Remove member from cf.State sorted set",
      tier: "mutating",
      cost: 1,
      idempotent: false,
      sse: false,
    });
    pushIfNew({
      id: "fabric_state_ratelimit",
      method: "POST",
      pattern: "/v1/state/{ns}/ratelimit/{key}",
      params: ["ns", "key"],
      summary: "Evaluate cf.State sliding-window rate limit",
      tier: "mutating",
      cost: 1,
      idempotent: false,
      sse: false,
    });
  }
  if (feat.needsPubSub) {
    pushIfNew({
      id: "fabric_room_ws",
      method: "GET",
      pattern: "/v1/rooms/{room_id}/ws",
      params: ["room_id"],
      summary: "Upgrade to Hibernating WebSocket room stream",
      tier: "read_only",
      cost: 1,
      idempotent: false,
      sse: false,
    });
    pushIfNew({
      id: "fabric_room_stream",
      method: "GET",
      pattern: "/v1/rooms/{room_id}/stream",
      params: ["room_id"],
      summary: "Resumable SSE room event stream (Last-Event-ID)",
      tier: "read_only",
      cost: 1,
      idempotent: false,
      sse: true,
    });
    pushIfNew({
      id: "fabric_room_publish",
      method: "POST",
      pattern: "/v1/rooms/{room_id}/messages",
      params: ["room_id"],
      summary: "Publish event to cf.PubSub room and fan out to WebSockets",
      tier: "mutating",
      cost: 1,
      idempotent: false,
      sse: false,
    });
  }
  if (feat.needsPubSub || feat.needsShard) {
    pushIfNew({
      id: "fabric_ws_ticket",
      method: "POST",
      pattern: "/_auth/ws-ticket",
      params: [],
      summary: "Mint short-lived single-use WebSocket/SSE realtime auth ticket",
      tier: "read_only",
      cost: 1,
      idempotent: false,
      sse: false,
    });
  }
  return mounted;
}

function assertVerifiedResponseContracts(spec) {
  if (spec?.profile !== "verified") return;
  for (const r of spec.routes || []) {
    if (!Array.isArray(r.returns) || r.returns.length === 0) {
      throw new Error(
        `[MISSING_RESPONSE_CONTRACT] Route '${r.method} ${r.pattern}' (${r.id}) in profile="verified" service '${spec.name}' must declare at least one @bloodworker.returns directive`
      );
    }
  }
}

function normalizeBaseMime(contentType) {
  return String(contentType || "application/json").split(";")[0].trim().toLowerCase();
}

function isJsonMediaType(contentType) {
  const base = normalizeBaseMime(contentType);
  return base === "application/json" || base.endsWith("+json");
}

function contentTypeToCode(contentType) {
  const base = normalizeBaseMime(contentType);
  if (base === "application/json" || base.endsWith("+json")) return 0;
  if (base === "text/plain") return 1;
  if (base === "text/markdown") return 2;
  if (base === "application/x-ndjson") return 3;
  if (base === "text/event-stream") return 4;
  if (base === "text/html") return 5;
  return 251;
}

/** @param {any} r @param {any} [spec] */
function buildRouteResponses(r, spec = null) {
  const isVerified = spec?.profile === "verified";
  const declaredReturns = Array.isArray(r.returns) ? r.returns : [];
  const responses = {};
  if (!isVerified && declaredReturns.length === 0) {
    responses["200"] = { description: r.sse ? "Server-Sent Events stream" : "Success" };
  }
  responses["401"] = {
    description: "Authentication required or webhook HMAC signature invalid",
    content: { "application/json": { schema: { type: "object", properties: { error: { type: "string" }, code: { type: "string" } } } } },
  };
  responses["403"] = {
    description: "Safety-tier capability guard denied request",
    content: { "application/json": { schema: { type: "object", properties: { error: { type: "string" }, code: { type: "string" }, repair_patch: { type: "string" } } } } },
  };
  responses["429"] = {
    description: "Principal call budget exhausted",
    content: { "application/json": { schema: { type: "object", properties: { error: { type: "string" }, code: { type: "string" }, remaining_budget: { type: "integer" } } } } },
  };
  if (r.idempotent || r.mutation) {
    responses["409"] = {
      description: "Idempotency-Key conflict or optimistic concurrency version mismatch",
      content: { "application/json": { schema: { type: "object", properties: { error: { type: "string" }, code: { type: "string" } } } } },
    };
  }
  if ((r.validates && r.validates.length > 0) || r.mutation || r.method === "POST" || r.method === "PUT" || r.method === "PATCH") {
    responses["422"] = {
      description: "Self-healing validation error with repair_patch",
      content: {
        "application/json": {
          schema: {
            type: "object",
            properties: {
              error: { type: "string" },
              code: { type: "string" },
              issues: { type: "array" },
              repair_patch: { type: "string" },
            },
          },
        },
      },
    };
  }
  for (const ret of declaredReturns) {
    const key = String(ret.status);
    const ct = ret.contentType || "application/json";
    const denyExtra = ret.extra === "deny" || (isVerified && ret.extra !== "allow");
    const entry = {
      description: ret.description || (ret.status === 200 ? (r.sse ? "Server-Sent Events stream" : "Success") : `HTTP ${ret.status}`),
    };
    if (ret.fields && ret.fields.length > 0) {
      entry.content = {
        [ct]: {
          schema: buildRulesSchemaJson(ret.fields, { extra: denyExtra ? "deny" : "allow" }),
        },
      };
    } else if (ret.contentType && !isJsonMediaType(ret.contentType)) {
      const base = normalizeBaseMime(ret.contentType);
      const isTextLike = base.startsWith("text/") || base.includes("xml");
      entry.content = {
        [ct]: {
          schema: isTextLike ? { type: "string" } : { type: "string", format: "binary" },
        },
      };
    }
    responses[key] = entry;
  }
  return responses;
}

export function buildOpenApiObject(spec) {
  assertVerifiedResponseContracts(spec);
  const paths = {};
  for (const r of spec.routes) {
    if (!paths[r.pattern]) paths[r.pattern] = {};
    const isPublic = r.auth === "public" || (r.method === "GET" && r.pattern === "/health" && r.auth !== "required");
    /** @type {Array<Record<string, any>>} */
    const security = isPublic || r.auth === "hmac" ? [] : [{ BearerAuth: [] }];
    if (r.tier === "requires_approval") security.push({ ApprovalToken: [] });
    if (r.verifyHmac) security.push({ WebhookSignature: [] });
    /** @type {Record<string, any>} */
    const op = {
      operationId: r.id,
      summary: r.summary,
      description: r.description,
      "x-bloodworker-safety-tier": r.tier,
      "x-bloodworker-idempotent": r.idempotent,
      "x-bloodworker-budget-cost": r.cost,
      "x-bloodworker-sse": r.sse,
      ...(r.verifyHmac ? { "x-bloodworker-verify-hmac": r.verifyHmac } : {}),
      ...(r.shardParam ? { "x-bloodworker-shard": r.shardParam } : {}),
      ...(r.mutation ? { "x-bloodworker-mutation": r.mutation } : {}),
      ...(r.deprecated ? { deprecated: true, "x-bloodworker-deprecated-reason": r.deprecated } : {}),
      ...(security.length > 0 ? { security } : {}),
      responses: buildRouteResponses(r, spec),
    };
    const params = [];
    for (const p of r.params) {
      params.push({ name: p, in: "path", required: true, schema: { type: "string" } });
    }
    for (const ex of r.extracts) {
      if (ex.kind === "path") continue;
      params.push({
        name: ex.name,
        in: ex.kind,
        required: false,
        schema: { type: "string" },
      });
    }
    if (params.length > 0) op.parameters = params;
    if (r.validates.length > 0 || r.method === "POST" || r.method === "PUT" || r.method === "PATCH") {
      const media = { schema: buildRouteSchemaJson(r) };
      if (r.exampleJson) {
        media.example = JSON.parse(r.exampleJson);
      }
      op.requestBody = {
        required: r.validates.some((v) => !v.optional),
        content: { "application/json": media },
      };
    }
    paths[r.pattern][r.method.toLowerCase()] = op;
  }

  for (const mr of getMountedFabricRoutes(spec)) {
    if (!paths[mr.pattern]) paths[mr.pattern] = {};
    /** @type {Array<Record<string, any>>} */
    const security = [{ BearerAuth: [] }];
    if (mr.tier === "requires_approval") security.push({ ApprovalToken: [] });
    paths[mr.pattern][mr.method.toLowerCase()] = {
      operationId: mr.id,
      summary: mr.summary,
      "x-bloodworker-mounted": true,
      "x-bloodworker-safety-tier": mr.tier,
      "x-bloodworker-idempotent": mr.idempotent,
      "x-bloodworker-budget-cost": mr.cost,
      "x-bloodworker-sse": mr.sse,
      security,
      ...(mr.params.length > 0
        ? { parameters: mr.params.map((p) => ({ name: p, in: "path", required: true, schema: { type: "string" } })) }
        : {}),
      responses: buildRouteResponses(mr),
    };
  }

  return {
    openapi: "3.1.0",
    info: {
      title: `${spec.name} — BloodWorker Blood WASM Microservice`,
      version: spec.version,
      description: spec.description,
    },
    components: {
      securitySchemes: {
        BearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Server-verified Bearer token deriving principal & scope (read_only | standard | admin)",
        },
        ApprovalToken: {
          type: "apiKey",
          in: "header",
          name: "X-Approval-Token",
          description: "Action-bound HMAC-SHA256 approval token required for requires_approval routes",
        },
        WebhookSignature: {
          type: "apiKey",
          in: "header",
          name: "X-Webhook-Signature",
          description: "HMAC-SHA256 webhook signature verified via Web Crypto",
        },
      },
    },
    "x-bloodworker": {
      engine: "blood-wasm",
      blood_version: "0.0.30",
      bloodworker_version: BLOODWORKER_VERSION,
      mcp_endpoint: "/mcp",
      llms_txt: "/llms.txt",
      agent_card: "/.well-known/agent.json",
      middlewares: spec.middlewares,
      assets: spec.assets,
    },
    paths,
  };
}

function buildLlmsTxt(spec) {
  const lines = [
    `# ${spec.name} (${spec.version}) — BloodWorker Blood WASM Microservice`,
    "",
    `> ${spec.description}`,
    "> Discovery: GET /openapi.json | GET /.well-known/agent.json | POST /mcp | GET /docs",
    "",
    "## AI-Native Headers & Query Params",
    "- `Authorization`: `Bearer <token>` (derives server-verified principal & scope: `read_only` | `standard` | `admin`)",
    "- `X-Approval-Token`: HMAC-SHA256 signature bound to `(principal, method, path, payload_sha256)` for `requires_approval` routes",
    "- `?dry_run=true` or `X-BloodWorker-Dry-Run: 1`: zero-side-effect simulation",
    "- `?simulate=true` or `X-BloodWorker-Simulate: 1`: state-aware read-only handler simulation (writes blocked by Blood WASM capability guard)",
    "",
    "## Routes",
  ];
  for (const r of spec.routes) {
    lines.push(
      `- \`${r.method} ${r.pattern}\` [${r.tier}, cost=${r.cost}${r.sse ? ", sse" : ""}] — ${r.summary}`
    );
  }
  const mounted = getMountedFabricRoutes(spec);
  if (mounted.length > 0) {
    lines.push("", "## Mounted Fabric & Durable Object Routes");
    for (const mr of mounted) {
      lines.push(
        `- \`${mr.method} ${mr.pattern}\` [${mr.tier}, cost=${mr.cost}${mr.sse ? ", sse" : ""}] — ${mr.summary}`
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

function buildAgentCardObject(spec) {
  return {
    name: spec.name,
    version: spec.version,
    runtime: "cloudflare-workers-blood-wasm",
    blood_version: "0.0.30",
    bloodworker_version: BLOODWORKER_VERSION,
    protocols: {
      openapi: "/openapi.json",
      llms_txt: "/llms.txt",
      mcp: { endpoint: "/mcp", transport: "jsonrpc-http", protocol_version: "2025-03-26" },
      docs: "/docs",
    },
    capabilities: {
      self_healing_validation: true,
      typo_healing_routes: true,
      universal_dry_run: true,
      sse_streaming: spec.routes.some((r) => r.sse),
      ws_hibernation: spec.routes.some((r) => Array.isArray(r.needs) && r.needs.includes("cf.PubSub")),
      tenant_effects_enforced: spec.routes.some((r) => Array.isArray(r.needs) && r.needs.includes("cf.Tenant")),
      static_assets: Boolean(spec.assets),
      formal_safety_tiers: ["read_only", "mutating", "requires_approval"],
    },
  };
}

export function buildMcpToolsObject(spec) {
  const prefix = spec.name.replace(/[^a-z0-9]/gi, "_");
  const isVerified = spec.profile === "verified";
  const tools = spec.routes.map((r) => {
    const schema = buildRouteSchemaJson(r);
    for (const p of r.params) {
      schema.properties[p] = { type: "string", description: `Path parameter {${p}}` };
      if (!schema.required.includes(p)) schema.required.push(p);
    }
    for (const ex of r.extracts || []) {
      if (ex.kind === "query" && !schema.properties[ex.name]) {
        schema.properties[ex.name] = { type: "string", description: `Query parameter ?${ex.name}=` };
      } else if (ex.kind === "header" && !schema.properties[ex.name]) {
        schema.properties[ex.name] = { type: "string", description: `Header parameter ${ex.name}` };
      }
    }
    const primary2xx = (r.returns || []).find(
      (ret) => ret.status >= 200 && ret.status < 300 && Array.isArray(ret.fields) && ret.fields.length > 0
    );
    const tool = {
      name: `${prefix}_${r.id}`,
      description: `${r.summary} (${r.method} ${r.pattern}, tier=${r.tier}, cost=${r.cost})`,
      inputSchema: schema,
      annotations: {
        readOnlyHint: r.tier === "read_only",
        idempotentHint: Boolean(r.idempotent) || r.tier === "read_only",
        destructiveHint: r.tier === "requires_approval" || r.method === "DELETE",
        supportsDryRun: true,
        supportsSimulate: true,
      },
    };
    if (primary2xx) {
      const denyExtra = primary2xx.extra === "deny" || (isVerified && primary2xx.extra !== "allow");
      tool.outputSchema = buildRulesSchemaJson(primary2xx.fields, { extra: denyExtra ? "deny" : "allow" });
    }
    return tool;
  });
  return { tools };
}

function stripBloodComments(src, stripStrings = false) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '"') {
      if (stripStrings) {
        out += '""';
        i++;
        while (i < n) {
          if (src[i] === "\\" && i + 1 < n) {
            i += 2;
            continue;
          }
          if (src[i] === '"') {
            i++;
            break;
          }
          if (src[i] === "\n") out += "\n";
          i++;
        }
        continue;
      } else {
        out += ch;
        i++;
        while (i < n) {
          out += src[i];
          if (src[i] === "\\" && i + 1 < n) {
            out += src[i + 1];
            i += 2;
            continue;
          }
          if (src[i] === '"') {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function extractHandlerBody(cleanSrc, handlerName) {
  const sigRe = new RegExp(`\\bpub\\s+fn\\s+${handlerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\(`);
  const m = sigRe.exec(cleanSrc);
  if (!m) return null;
  let i = m.index + m[0].length;
  let parenDepth = 1;
  while (i < cleanSrc.length && parenDepth > 0) {
    if (cleanSrc[i] === "(") parenDepth++;
    else if (cleanSrc[i] === ")") parenDepth--;
    i++;
  }
  // Skip return type / needs { ... } / fails { ... } clauses to find function body '{'
  let braceStart = -1;
  while (i < cleanSrc.length) {
    const ch = cleanSrc[i];
    if (ch === "{") {
      // Distinguish `needs { ... }` / `fails { ... }` from the function body
      const before = cleanSrc.slice(Math.max(0, i - 16), i).trim();
      if (/\b(?:needs|fails)$/.test(before)) {
        let nd = 1;
        i++;
        while (i < cleanSrc.length && nd > 0) {
          if (cleanSrc[i] === "{") nd++;
          else if (cleanSrc[i] === "}") nd--;
          i++;
        }
        continue;
      }
      braceStart = i;
      break;
    }
    i++;
  }
  if (braceStart < 0) return null;
  let depth = 1;
  let j = braceStart + 1;
  while (j < cleanSrc.length && depth > 0) {
    const ch = cleanSrc[j];
    if (ch === '"') {
      j++;
      while (j < cleanSrc.length) {
        if (cleanSrc[j] === "\\" && j + 1 < cleanSrc.length) {
          j += 2;
          continue;
        }
        if (cleanSrc[j] === '"') {
          j++;
          break;
        }
        j++;
      }
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") depth--;
    j++;
  }
  return cleanSrc.slice(braceStart + 1, j - 1);
}

/**
 * Generates a separate sub-namespace capability seal file (`bw_tenant_seal.blood`).
 * Blood 0.0.30 seals `priv` struct fields at package+namespace boundaries, so placing
 * `TenantSeal` inside `<ns>.__bw_tenant_cap` makes forging `TenantSeal { ... }`
 * from `<ns>` a compile-time `privacy_violation`.
 */
export function generateTenantSealBlood(spec) {
  return `namespace ${spec.namespace}.__bw_tenant_cap

// Auto-generated sub-namespace tenant capability seal for ${spec.name} (HF-05).
// Because Blood 0.0.30 seals \`priv\` struct fields per namespace, user handlers in
// \`namespace ${spec.namespace}\` cannot construct \`TenantSeal { ... }\` directly.

@derive(Copy, Eq, Show)
pub struct TenantSeal {
    priv _sealed: u8
}

pub fn __bw_mint_seal() -> TenantSeal {
    TenantSeal { _sealed: 1u8 }
}

pub fn is_sealed(s: TenantSeal) -> bool {
    s._sealed == 1u8
}
`;
}

const FORGED_TENANT_PATTERNS = [
  { re: /\bBwTenant\s*\{/, msg: "Direct struct literal construction of BwTenant is forbidden; use bw_verified_tenant(ctx)" },
  { re: /\bTenantSeal\s*\{/, msg: "Direct struct literal construction of TenantSeal is forbidden" },
  { re: /\b__bw_tenant_cap\b/, msg: "Direct reference to internal __bw_tenant_cap namespace is forbidden" },
  { re: /\b__bw_mint_seal\b/, msg: "Direct call to internal __bw_mint_seal is forbidden" },
];

function resolveSpecSource(spec, sourceOverride) {
  if (typeof sourceOverride === "string") return sourceOverride;
  if (typeof spec?.source === "string") return spec.source;
  const parts = [];
  if (spec?.filePath) {
    try {
      if (fs.existsSync(spec.filePath) && fs.statSync(spec.filePath).isFile()) {
        parts.push(fs.readFileSync(spec.filePath, "utf8"));
      }
    } catch {
      // ignore unreadable file
    }
  }
  if (spec?.serviceDir) {
    const extraDir = path.join(spec.serviceDir, "src");
    try {
      if (fs.existsSync(extraDir) && fs.statSync(extraDir).isDirectory()) {
        for (const entry of fs.readdirSync(extraDir).sort()) {
          if (entry.endsWith(".blood")) {
            parts.push(fs.readFileSync(path.join(extraDir, entry), "utf8"));
          }
        }
      }
    } catch {
      // ignore unreadable extra src dir
    }
  }
  return parts.join("\n");
}

/**
 * Pre-compile scan rejecting forged `BwTenant`/`TenantSeal` constructs in user source
 * and (in `profile="verified"`) raw `query_param`/`body` strings passed as tenant keys to
 * `@bloodworker.table owner="tenant"` helpers.
 */
export function assertNoForgedTenantConstructs(spec, sourceOverride) {
  const source = resolveSpecSource(spec, sourceOverride);
  if (!spec || !source.trim()) return;
  const noCommentsNoStrings = stripBloodComments(source, true);
  for (const pat of FORGED_TENANT_PATTERNS) {
    if (pat.re.test(noCommentsNoStrings)) {
      throw new Error(`[TENANT_TOKEN_FORGED] ${pat.msg} (service '${spec.name}')`);
    }
  }

  if (spec.profile !== "verified") return;
  const tenantTables = (spec.tables || []).filter((t) => t.owner === "tenant");
  if (tenantTables.length === 0) return;

  const noComments = stripBloodComments(source, false);
  const rawUntrustedKeyRe = /\b(?:ctx\.query_param|req\.query_param|query_param|bw_json_str|bw_json_raw)\s*\(/;
  for (const r of spec.routes || []) {
    const body = extractHandlerBody(noComments, r.handlerName);
    if (!body) continue;
    for (const tbl of tenantTables) {
      const tblEsc = tbl.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const helperRe = new RegExp(`\\bbw_tenant_${tblEsc}_(?:select|get|insert|upsert|update|delete)\\s*\\(([^,\\n)]+)`);
      const hm = helperRe.exec(body);
      if (hm && rawUntrustedKeyRe.test(hm[1])) {
        throw new Error(
          `[UNVERIFIED_TENANT_KEY] Route '${r.method} ${r.pattern}' passes raw query/body value '${hm[1].trim()}' as tenant key to tenant-owned table '${tbl.name}'; use bw_verified_tenant(ctx)`
        );
      }
      if (tbl.shardKey) {
        const skEsc = tbl.shardKey.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const directDbRe = new RegExp(`\\bbw_db_(?:insert|upsert|select|update)\\s*\\(\\s*"${tblEsc}"[^;\\n]*?\\\\?"${skEsc}\\\\?"\\s*:\\s*[^,;\\n]*?\\$\\{[^}]*(?:query_param|bw_json_str\\s*\\(\\s*[a-zA-Z0-9_]+\\.body|bw_json_raw\\s*\\(\\s*[a-zA-Z0-9_]+\\.body)`);
        if (directDbRe.test(body)) {
          throw new Error(
            `[UNVERIFIED_TENANT_KEY] Route '${r.method} ${r.pattern}' interpolates raw query/body value into tenant shard key '${tbl.shardKey}' for table '${tbl.name}'; use bw_verified_tenant(ctx) and bw_tenant_${tbl.name}_*`
          );
        }
      }
    }
  }
}

const LOCAL_DOMAIN1_WRITE_RE =
  /\b(?:bw_db_insert|bw_db_upsert|bw_db_update|bw_db_delete|bw_sql_exec|bw_sql_batch|bw_outbox_enqueue)\s*\(/;

function findExternalMutationCall(snippet) {
  if (/\bbw_queue_send\s*\(/.test(snippet)) return "bw_queue_send";
  if (/\bbw_rpc_mutate\s*\(/.test(snippet)) return "bw_rpc_mutate";
  if (/\bbw_workflow_create\s*\(/.test(snippet)) return "bw_workflow_create";
  if (/\bbw_workflow_send_event\s*\(/.test(snippet)) return "bw_workflow_send_event";
  if (/\bbw_workflow_terminate\s*\(/.test(snippet)) return "bw_workflow_terminate";
  const rpcCallRe = /\bbw_rpc_call\s*\([^,]+,\s*"([^"]+)"/g;
  let rm;
  while ((rm = rpcCallRe.exec(snippet)) !== null) {
    const m = rm[1].trim().toUpperCase();
    if (m && m !== "GET" && m !== "HEAD" && m !== "OPTIONS") {
      return `bw_rpc_call(${m})`;
    }
  }
  const svcCallRe = /\bbw_service_call\s*\(([\s\S]*?)\)/g;
  let sm;
  while ((sm = svcCallRe.exec(snippet)) !== null) {
    if (/\bmutating\s*:\s*true\b/.test(sm[1])) {
      return "bw_service_call(mutating: true)";
    }
  }
  return null;
}

function splitTopLevelCommas(argList) {
  const items = [];
  let cur = "";
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  for (let i = 0; i < argList.length; i++) {
    const ch = argList[i];
    if (ch === '"') {
      cur += ch;
      i++;
      while (i < argList.length) {
        cur += argList[i];
        if (argList[i] === "\\" && i + 1 < argList.length) {
          cur += argList[i + 1];
          i += 2;
          continue;
        }
        if (argList[i] === '"') break;
        i++;
      }
      continue;
    }
    if (ch === "(") paren++;
    else if (ch === ")") paren--;
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket--;
    else if (ch === "{") brace++;
    else if (ch === "}") brace--;
    if (ch === "," && paren === 0 && bracket === 0 && brace === 0) {
      if (cur.trim()) items.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) items.push(cur.trim());
  return items;
}

function extractMatchingDelim(src, startIdx, openCh, closeCh) {
  let depth = 0;
  for (let i = startIdx; i < src.length; i++) {
    const ch = src[i];
    if (ch === '"') {
      i++;
      while (i < src.length) {
        if (src[i] === "\\" && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (src[i] === '"') break;
        i++;
      }
      continue;
    }
    if (ch === openCh) depth++;
    else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Static HF-07 Intent-Before-External-Mutation check for `profile="verified"`.
 * Rejects step-0 `cf.Queue` or mutating `service.*` calls without a preceding local
 * domain-1 write step (or `@bloodworker.ungrounded_ok reason="..."`).
 */
export function assertGroundedExternalMutations(spec, sourceOverride) {
  const source = resolveSpecSource(spec, sourceOverride);
  if (!spec || spec.profile !== "verified" || !source.trim()) {
    return;
  }
  const noComments = stripBloodComments(source, false);
  for (const r of spec.routes || []) {
    if (r.ungroundedOk) continue;
    const body = extractHandlerBody(noComments, r.handlerName);
    if (!body) continue;

    // Mask out `if ctx.has_effects() { ... }` / `if ctx.step > 0 { ... }` blocks (those run at step >= 1)
    let masked = "";
    let step0WriteBeforeReturn = false;
    let i = 0;
    while (i < body.length) {
      const rest = body.slice(i);
      const stepGt0 = /^if\s+(?:[a-zA-Z0-9_]+\.has_effects\(\)|[a-zA-Z0-9_]+\.step\s*(?:>\s*0u8|>=\s*1u8|!=\s*0u8))\s*\{/.exec(rest);
      if (stepGt0) {
        const bStart = i + stepGt0[0].length - 1;
        const bEnd = extractMatchingDelim(body, bStart, "{", "}");
        if (bEnd > bStart) {
          i = bEnd + 1;
          continue;
        }
      }
      const step0Guard = /^if\s+(?:![a-zA-Z0-9_]+\.has_effects\(\)|[a-zA-Z0-9_]+\.step\s*==\s*0u8)\s*\{/.exec(rest);
      if (step0Guard) {
        const bStart = i + step0Guard[0].length - 1;
        const bEnd = extractMatchingDelim(body, bStart, "{", "}");
        if (bEnd > bStart) {
          const inner = body.slice(bStart + 1, bEnd);
          // Inspect the step-0 guard body itself for ungrounded external mutations
          checkSnippetGrounded(inner, r);
          if (LOCAL_DOMAIN1_WRITE_RE.test(inner) && /\breturn\b/.test(inner)) {
            step0WriteBeforeReturn = true;
          }
          i = bEnd + 1;
          continue;
        }
      }
      masked += body[i];
      i++;
    }
    if (!step0WriteBeforeReturn) {
      checkSnippetGrounded(masked, r);
    }
  }
}

function checkSnippetGrounded(snippet, route) {
  let hasLocalWrite = false;
  let i = 0;
  while (i < snippet.length) {
    const rest = snippet.slice(i);
    const awaitAllM = /^bw_await_all\s*\(\s*\[/.exec(rest);
    if (awaitAllM) {
      const bracketStart = i + awaitAllM[0].length - 1;
      const bracketEnd = extractMatchingDelim(snippet, bracketStart, "[", "]");
      if (bracketEnd > bracketStart) {
        const elems = splitTopLevelCommas(snippet.slice(bracketStart + 1, bracketEnd));
        for (const el of elems) {
          const ext = findExternalMutationCall(el);
          if (ext && !hasLocalWrite) {
            throw new Error(
              `[TRAMPOLINE_UNGROUNDED_MUTATION] Route '${route.method} ${route.pattern}' invokes '${ext}' at step 0 without a preceding local domain-1 write step (or @bloodworker.ungrounded_ok reason="...")`
            );
          }
          if (LOCAL_DOMAIN1_WRITE_RE.test(el)) {
            hasLocalWrite = true;
          }
        }
        i = bracketEnd + 1;
        continue;
      }
    }
    const lineEnd = snippet.indexOf("\n", i);
    const line = lineEnd < 0 ? snippet.slice(i) : snippet.slice(i, lineEnd);
    const ext = findExternalMutationCall(line);
    if (ext && !hasLocalWrite) {
      throw new Error(
        `[TRAMPOLINE_UNGROUNDED_MUTATION] Route '${route.method} ${route.pattern}' invokes '${ext}' at step 0 without a preceding local domain-1 write step (or @bloodworker.ungrounded_ok reason="...")`
      );
    }
    if (LOCAL_DOMAIN1_WRITE_RE.test(line)) {
      hasLocalWrite = true;
    }
    if (lineEnd < 0) break;
    i = lineEnd + 1;
  }
}

/**
 * Generates an O(1) zero-allocation Blood segment matcher expression for a single parsed route.
 */
function emitFastRouteMatchCode(route, idx) {
  if (route.pattern === "/") {
    return `        if raw_len == 1u64 && path[0u64] == 47u8 { return ${idx}i32 }`;
  }
  // Static route -> exact length + bytes_eq_at!
  if (route.params.length === 0) {
    const patLit = escapeBloodStr(route.pattern);
    const patLen = Buffer.byteLength(route.pattern, "utf8");
    return `        if end == ${patLen}u64 && bw_bytes_eq_at(path, 0u64, "${patLit}") { return ${idx}i32 }`;
  }
  // Parameterized route -> zero-alloc exact segment walker!
  return `        if bw_match_pattern_zero_alloc("${escapeBloodStr(route.pattern)}", path[0u64..end]) { return ${idx}i32 }`;
}

function generateFastRouterFn(spec) {
  const byMethod = new Map();
  spec.routes.forEach((r, idx) => {
    const mc = METHOD_CODES[r.method];
    if (!byMethod.has(mc)) byMethod.set(mc, []);
    byMethod.get(mc).push({ r, idx });
  });

  const blocks = [];
  for (const [mc, list] of byMethod.entries()) {
    // Group by first byte after '/' for O(1) prefix dispatch; keep param-first routes separate!
    const byFirstByte = new Map();
    const rootRoutes = [];
    const paramFirstRoutes = [];
    for (const entry of list) {
      if (entry.r.pattern === "/") {
        rootRoutes.push(entry);
      } else if (entry.r.segments[0]?.kind === "param") {
        paramFirstRoutes.push(entry);
      } else {
        const b1 = Buffer.from(entry.r.pattern, "utf8")[1];
        if (!byFirstByte.has(b1)) byFirstByte.set(b1, []);
        byFirstByte.get(b1).push(entry);
      }
    }

    const inner = [];
    for (const { r, idx } of rootRoutes) {
      inner.push(emitFastRouteMatchCode(r, idx));
    }
    if (byFirstByte.size > 0) {
      inner.push(`        if end >= 2u64 {`);
      inner.push(`            let b1 = path[1u64]`);
      for (const [b1, entries] of byFirstByte.entries()) {
        // Static routes MUST precede parameterized routes (left-to-right literal before param)
        entries.sort((a, b) => a.r.params.length - b.r.params.length || b.r.segments.length - a.r.segments.length);
        inner.push(`            if b1 == ${b1}u8 {`);
        for (const { r, idx } of entries) {
          inner.push(`        ${emitFastRouteMatchCode(r, idx)}`);
        }
        inner.push(`            }`);
      }
      inner.push(`        }`);
    }
    if (paramFirstRoutes.length > 0) {
      paramFirstRoutes.sort((a, b) => a.r.params.length - b.r.params.length || b.r.segments.length - a.r.segments.length);
      for (const { r, idx } of paramFirstRoutes) {
        inner.push(emitFastRouteMatchCode(r, idx));
      }
    }

    blocks.push(`    if method_code == ${mc}u8 {\n${inner.join("\n")}\n        return -1i32\n    }`);
  }

  return `/// Auto-generated O(1) prefix-byte zero-allocation router specialized for ${spec.name}.
pub fn match_route_fast_zero_alloc(method_code: u8, path: [u8]) -> i32 {
    let raw_len = path.len()
    if raw_len == 0u64 || path[0u64] != 47u8 {
        return -1i32
    }
    let end = if raw_len > 1u64 && path[raw_len - 1u64] == 47u8 { raw_len - 1u64 } else { raw_len }
${blocks.join("\n")}
    -1i32
}`;
}

function generateRouteValidatorFn(route, idx) {
  if (route.validates.length === 0) return "";

  const ruleChecks = [];
  const allowedList = route.validates.map((r) => `"${escapeBloodStr(r.field)}"`).join(", ");

  for (const r of route.validates) {
    const fLit = escapeBloodStr(r.field);
    if (r.kind === "str") {
      const sampleStr = escapeBloodStr("x".repeat(Math.max(1, Math.min(r.min, r.max, 32))));
      ruleChecks.push(`
    if val.get_view("${fLit}") is .Some(v) {
        if v.as_str() is .Some(s) {
            let trimmed = s.trim()
            if trimmed.len() < ${r.min}u64 || trimmed.len() > ${r.max}u64 {
                bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "string_length", msg: "Expected length ${r.min}..=${r.max}", patch_kv: "\\"${fLit}\\":\\"${sampleStr}\\"" })
            }
        } else {
            bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "type_mismatch", msg: "Expected string", patch_kv: "\\"${fLit}\\":\\"${sampleStr}\\"" })
        }
    }${
      r.optional
        ? ""
        : ` else {
        bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "required", msg: "Missing required string field '${fLit}'", patch_kv: "\\"${fLit}\\":\\"${sampleStr}\\"" })
    }`
    }`);
    } else if (r.kind === "int") {
      ruleChecks.push(`
    if val.get_view("${fLit}") is .Some(v) {
        if v.as_i64() is .Some(n) {
            if n < ${r.min}i64 || n > ${r.max}i64 {
                let clamped: i64 = if n < ${r.min}i64 { ${r.min}i64 } else { ${r.max}i64 }
                bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "refinement_bounds", msg: "Expected integer in ${r.min}..=${r.max}", patch_kv: "\\"${fLit}\\":\${clamped}" })
            }
        } else {
            bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "type_mismatch", msg: "Expected integer in ${r.min}..=${r.max}", patch_kv: "\\"${fLit}\\":${r.min}" })
        }
    }${
      r.optional
        ? ""
        : ` else {
        bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "required", msg: "Missing required integer field '${fLit}'", patch_kv: "\\"${fLit}\\":${r.min}" })
    }`
    }`);
    } else if (r.kind === "enum") {
      const allowedCond = r.values.map((v) => `s == "${escapeBloodStr(v)}"`).join(" || ");
      const allowedText = escapeBloodStr(r.values.join(" | "));
      const firstVal = escapeBloodStr(r.values[0]);
      const enumArr = r.values.map((v) => `"${escapeBloodStr(v)}"`).join(", ");
      ruleChecks.push(`
    if val.get_view("${fLit}") is .Some(v) {
        if v.as_str() is .Some(s) {
            if !(${allowedCond}) {
                let choices: [str; ${r.values.length}] = [${enumArr}]
                let best = bw_closest_word(s, choices) ?? "${firstVal}"
                bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "enum_mismatch", msg: "Expected one of: ${allowedText}", patch_kv: "\\"${fLit}\\":\\"\${bw_json_escape(best)}\\"" })
            }
        } else {
            bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "type_mismatch", msg: "Expected string enum (${allowedText})", patch_kv: "\\"${fLit}\\":\\"${firstVal}\\"" })
        }
    }${
      r.optional
        ? ""
        : ` else {
        bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "required", msg: "Missing required enum field '${fLit}'", patch_kv: "\\"${fLit}\\":\\"${firstVal}\\"" })
    }`
    }`);
    } else if (r.kind === "bool") {
      ruleChecks.push(`
    if val.get_view("${fLit}") is .Some(v) {
        if !v.is_bool() {
            bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "type_mismatch", msg: "Expected boolean", patch_kv: "\\"${fLit}\\":true" })
        }
    }${
      r.optional
        ? ""
        : ` else {
        bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "required", msg: "Missing required boolean field '${fLit}'", patch_kv: "\\"${fLit}\\":true" })
    }`
    }`);
    } else if (r.kind === "array") {
      ruleChecks.push(`
    if val.get_view("${fLit}") is .Some(v) {
        if !v.is_array() {
            bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "type_mismatch", msg: "Expected JSON array", patch_kv: "\\"${fLit}\\":[]" })
        }
    }${
      r.optional
        ? ""
        : ` else {
        bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "required", msg: "Missing required array field '${fLit}'", patch_kv: "\\"${fLit}\\":[]" })
    }`
    }`);
    } else if (r.kind === "f64") {
      ruleChecks.push(`
    if val.get_view("${fLit}") is .Some(v) {
        if v.as_f64() is .None && v.as_i64() is .None {
            bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "type_mismatch", msg: "Expected number", patch_kv: "\\"${fLit}\\":0.0" })
        }
    }${
      r.optional
        ? ""
        : ` else {
        bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "required", msg: "Missing required number field '${fLit}'", patch_kv: "\\"${fLit}\\":0.0" })
    }`
    }`);
    } else if (r.kind === "json") {
      ruleChecks.push(`
    if val.get_view("${fLit}") is .Some(v) {
        if !v.is_object() {
            bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "type_mismatch", msg: "Expected JSON object", patch_kv: "\\"${fLit}\\":{}" })
        }
    }${
      r.optional
        ? ""
        : ` else {
        bw_push_issue(mut issues, mut patch, BwIssueSpec { field: "${fLit}", code: "required", msg: "Missing required object field '${fLit}'", patch_kv: "\\"${fLit}\\":{}" })
    }`
    }`);
    }
  }

  const exampleEsc = escapeBloodStr(JSON.stringify(route.exampleJson || "{}").slice(1, -1));

  return `
priv fn bw_validate_route_${idx}(body: str) -> Option<str> {
    let parsed: Result<std.json.Value, std.json.Bad> = try std.json.Value.parse(body)
    match parsed {
        .Err(bad) => {
            let msg = bw_json_escape(bad.format())
            return .Some("{\\"error\\":\\"Invalid JSON payload\\",\\"code\\":\\"JSON_DECODE_ERROR\\",\\"route\\":\\"${route.method} ${escapeBloodStr(route.pattern)}\\",\\"issues\\":[{\\"field\\":\\"body\\",\\"code\\":\\"invalid_json\\",\\"message\\":\\"\${msg}\\"}],\\"repair_patch\\":\\"${exampleEsc}\\",\\"docs_url\\":\\"/openapi.json\\"}")
        }
        .Ok(val) => {
            if !val.is_object() {
                return .Some("{\\"error\\":\\"Expected JSON object body\\",\\"code\\":\\"VALIDATION_ERROR\\",\\"route\\":\\"${route.method} ${escapeBloodStr(route.pattern)}\\",\\"issues\\":[{\\"field\\":\\"body\\",\\"code\\":\\"type_mismatch\\",\\"message\\":\\"Body must be a JSON object\\"}],\\"repair_patch\\":\\"${exampleEsc}\\",\\"docs_url\\":\\"/openapi.json\\"}")
            }
            let issues = std.bytes.Bytes.with_capacity(256u64)
            let patch = std.bytes.Bytes.with_capacity(128u64)
            let allowed: [str; ${route.validates.length}] = [${allowedList}]
            if val is .Object { keys, .. } {
                let ki: u64 = 0u64
                while ki < keys.len() {
                    let k = keys[ki]
                    if !bw_str_in(k, allowed) {
                        if bw_closest_word(k, allowed) is .Some(sugg) {
                            bw_push_issue(mut issues, mut patch, BwIssueSpec { field: k.clone(), code: "unknown_field_typo", msg: "Unknown field '\${k}'; did you mean '\${sugg}'?", patch_kv: "\\"\${bw_json_escape(sugg)}\\":null" })
                        }
                    }
                    ki = ki + 1u64
                }
            }
${ruleChecks.join("\n")}
            if issues.len() > 0u64 {
                let iss_s = std.text.from_utf8_lossy(issues.view_of())
                let pat_s = bw_json_escape("{\${std.text.from_utf8_lossy(patch.view_of())}}")
                return .Some("{\\"error\\":\\"Validation failed for ${escapeBloodStr(route.id)}\\",\\"code\\":\\"VALIDATION_ERROR\\",\\"route\\":\\"${route.method} ${escapeBloodStr(route.pattern)}\\",\\"issues\\":[\${iss_s}],\\"repair_patch\\":\\"\${pat_s}\\",\\"valid_example\\":\\"${exampleEsc}\\",\\"docs_url\\":\\"/openapi.json\\"}")
            }
            .None
        }
    }
}`;
}

function emitRespFieldTypeCheckBlood(f) {
  const fLit = escapeBloodStr(f.field);
  if (f.kind === "bool") {
    return `                    if !v.is_bool() {
                        bw_push_resp_issue(mut issues, "${fLit}", "type_mismatch", "Expected boolean")
                    }`;
  }
  if (f.kind === "int") {
    if (f.bounded !== false) {
      return `                    if v.as_i64() is .Some(n) {
                        if n < ${f.min}i64 || n > ${f.max}i64 {
                            bw_push_resp_issue(mut issues, "${fLit}", "range_violation", "Expected integer in ${f.min}..=${f.max}")
                        }
                    } else {
                        bw_push_resp_issue(mut issues, "${fLit}", "type_mismatch", "Expected integer in ${f.min}..=${f.max}")
                    }`;
    }
    return `                    if v.as_i64() is .None {
                        bw_push_resp_issue(mut issues, "${fLit}", "type_mismatch", "Expected integer")
                    }`;
  }
  if (f.kind === "f64") {
    return `                    if v.as_f64() is .None && v.as_i64() is .None {
                        bw_push_resp_issue(mut issues, "${fLit}", "type_mismatch", "Expected number")
                    }`;
  }
  if (f.kind === "str") {
    if (f.bounded !== false) {
      const lenCond = f.min > 0 ? `s.len() < ${f.min}u64 || s.len() > ${f.max}u64` : `s.len() > ${f.max}u64`;
      return `                    if v.as_str() is .Some(s) {
                        if ${lenCond} {
                            bw_push_resp_issue(mut issues, "${fLit}", "range_violation", "Expected string length ${f.min}..=${f.max}")
                        }
                    } else {
                        bw_push_resp_issue(mut issues, "${fLit}", "type_mismatch", "Expected string")
                    }`;
    }
    return `                    if v.as_str() is .None {
                        bw_push_resp_issue(mut issues, "${fLit}", "type_mismatch", "Expected string")
                    }`;
  }
  if (f.kind === "enum") {
    const allowedCond = f.values.map((val) => `s == "${escapeBloodStr(val)}"`).join(" || ");
    const allowedText = escapeBloodStr(f.values.join(" | "));
    return `                    if v.as_str() is .Some(s) {
                        if !(${allowedCond}) {
                            bw_push_resp_issue(mut issues, "${fLit}", "enum_mismatch", "Expected one of: ${allowedText}")
                        }
                    } else {
                        bw_push_resp_issue(mut issues, "${fLit}", "type_mismatch", "Expected string enum (${allowedText})")
                    }`;
  }
  if (f.kind === "json") {
    return `                    if !v.is_object() {
                        bw_push_resp_issue(mut issues, "${fLit}", "type_mismatch", "Expected JSON object")
                    }`;
  }
  if (f.kind === "array") {
    if (!f.itemType) {
      return `                    if !v.is_array() {
                        bw_push_resp_issue(mut issues, "${fLit}", "type_mismatch", "Expected JSON array")
                    }`;
    }
    let elemBadCond = "false";
    if (f.itemType === "str") elemBadCond = "el.as_str() is .None";
    else if (f.itemType === "int") elemBadCond = "el.as_i64() is .None";
    else if (f.itemType === "bool") elemBadCond = "!el.is_bool()";
    else if (f.itemType === "f64") elemBadCond = "el.as_f64() is .None && el.as_i64() is .None";
    else if (f.itemType === "json") elemBadCond = "!el.is_object()";
    return `                    if !v.is_array() {
                        bw_push_resp_issue(mut issues, "${fLit}", "type_mismatch", "Expected JSON array")
                    } else {
                        let ai: u64 = 0u64
                        let alen = v.len()
                        while ai < alen {
                            if v.at_view(ai) is .Some(el) {
                                if ${elemBadCond} {
                                    bw_push_resp_issue(mut issues, "${fLit}", "type_mismatch", "Expected array<${escapeBloodStr(f.itemType)}> element at index \${ai}")
                                    break
                                }
                            }
                            ai = ai + 1u64
                        }
                    }`;
  }
  return "";
}

function sanitizeBloodIdent(raw) {
  const clean = String(raw || "").replace(/[^a-zA-Z0-9_]/g, "_");
  if (!clean) return "field";
  return /^[0-9]/.test(clean) ? `f_${clean}` : clean;
}

function toBloodEnumVariant(raw, idx) {
  const words = String(raw || "")
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1));
  const base = words.join("");
  if (!base) return `Val${idx}`;
  return /^[0-9]/.test(base) ? `Val${base}` : base;
}

function generateRouteResponseTypesBlood(route, idx, spec) {
  if (spec?.profile !== "verified") return "";
  const returns = Array.isArray(route.returns) ? route.returns : [];
  if (returns.length === 0) return "";

  const statusCounts = new Map();
  for (const ret of returns) statusCounts.set(ret.status, (statusCounts.get(ret.status) || 0) + 1);
  const statusSeen = new Map();

  const helperDecls = [];
  const variantDecls = [];
  const emitterFns = [];
  const matchArms = [];
  let allVariantsCopy = returns.length > 0;

  for (const ret of returns) {
    const isDup = statusCounts.get(ret.status) > 1;
    const dupIdx = statusSeen.get(ret.status) || 0;
    statusSeen.set(ret.status, dupIdx + 1);
    const suffix = isDup ? `_${dupIdx}` : "";
    const variantName = `Status${ret.status}${suffix}`;
    const ctCode = contentTypeToCode(ret.contentType);
    const fields = Array.isArray(ret.fields) ? ret.fields : [];

    if (fields.length === 0 || !isJsonMediaType(ret.contentType)) {
      allVariantsCopy = false;
      const emitFn = `__bw_emit_route_${idx}_${ret.status}${suffix}`;
      variantDecls.push(`    ${variantName}(str)`);
      emitterFns.push(`
pub fn ${emitFn}(body: str) -> BwResp {
    BwResp {
        status: ${ret.status}u16,
        content_type_code: ${ctCode}u8,
        body: body.clone(),
        cache_code: 0u8,
        self_healing: false,
    }
}`);
      matchArms.push(`        .${variantName}(body) => ${emitFn}(body)`);
      continue;
    }

    const bodyStructName = `Route${idx}${variantName}Body`;
    const structFields = [];
    const jsonFieldLines = [];
    const seenVariantNames = new Set();

    for (const f of fields) {
      const fSan = sanitizeBloodIdent(f.field);
      const fEsc = escapeBloodStr(f.field);
      let baseType = "str";
      let emitExpr = `bw_json_escape(fv)`;

      if (f.kind === "bool") {
        baseType = "bool";
        emitExpr = `"\${fv}"`;
      } else if (f.kind === "f64") {
        baseType = "f64";
        emitExpr = `"\${fv}"`;
      } else if (f.kind === "json") {
        baseType = "str";
        emitExpr = `(if fv.trim().is_empty() { "{}" } else { fv })`;
      } else if (f.kind === "int") {
        if (f.bounded !== false && Number.isInteger(f.min) && Number.isInteger(f.max)) {
          const intTypeName = `Route${idx}S${ret.status}${suffix}_${fSan}_Int`;
          const ctorName = `route_${idx}_s${ret.status}${suffix}_${fSan}_int`;
          helperDecls.push(`
@derive(Copy, Eq, Show)
pub struct ${intTypeName} {
    priv value: i64
}

pub fn ${ctorName}(v: i64) -> Option<${intTypeName}> {
    if v < ${f.min}i64 || v > ${f.max}i64 {
        return .None
    }
    .Some(${intTypeName} { value: v })
}`);
          baseType = intTypeName;
          emitExpr = `"\${fv.value}"`;
        } else {
          baseType = "i64";
          emitExpr = `"\${fv}"`;
        }
      } else if (f.kind === "str") {
        if (f.bounded !== false && Number.isInteger(f.min) && Number.isInteger(f.max)) {
          const strTypeName = `Route${idx}S${ret.status}${suffix}_${fSan}_Str`;
          const ctorName = `route_${idx}_s${ret.status}${suffix}_${fSan}_str`;
          const lenCond = f.min > 0 ? `v.len() < ${f.min}u64 || v.len() > ${f.max}u64` : `v.len() > ${f.max}u64`;
          helperDecls.push(`
@derive(Eq, Show)
pub struct ${strTypeName} {
    priv value: str
}

pub fn ${ctorName}(v: str) -> Option<${strTypeName}> {
    if ${lenCond} {
        return .None
    }
    .Some(${strTypeName} { value: v.clone() })
}`);
          baseType = strTypeName;
          emitExpr = `"\\"\${bw_json_escape(fv.value)}\\""`;
        } else {
          baseType = "str";
          emitExpr = `"\\"\${bw_json_escape(fv)}\\""`;
        }
      } else if (f.kind === "enum") {
        const enumTypeName = `Route${idx}S${ret.status}${suffix}_${fSan}_Enum`;
        const enumStrFn = `route_${idx}_s${ret.status}${suffix}_${fSan}_enum_str`;
        const enumVariants = [];
        const enumArms = [];
        f.values.forEach((ev, evIdx) => {
          let vn = toBloodEnumVariant(ev, evIdx);
          if (seenVariantNames.has(`${fSan}:${vn}`)) vn = `${vn}_${evIdx}`;
          seenVariantNames.add(`${fSan}:${vn}`);
          enumVariants.push(`    ${vn}`);
          enumArms.push(`        .${vn} => "${escapeBloodStr(ev)}"`);
        });
        helperDecls.push(`
@derive(Copy, Eq, Hash, Show)
pub enum ${enumTypeName} {
${enumVariants.join("\n")}
}

pub fn ${enumStrFn}(v: ${enumTypeName}) -> str {
    match v {
${enumArms.join("\n")}
    }
}`);
        baseType = enumTypeName;
        emitExpr = `"\\"\${bw_json_escape(${enumStrFn}(fv))}\\""`;
      } else if (f.kind === "array") {
        if (f.itemType === "int") {
          baseType = "Vec<i64>";
          emitExpr = `__bw_fmt_arr_i64`;
        } else if (f.itemType === "bool") {
          baseType = "Vec<bool>";
          emitExpr = `__bw_fmt_arr_bool`;
        } else if (f.itemType === "f64") {
          baseType = "Vec<f64>";
          emitExpr = `__bw_fmt_arr_f64`;
        } else if (f.itemType === "json") {
          baseType = "Vec<str>";
          emitExpr = `__bw_fmt_arr_raw`;
        } else if (f.itemType === "str") {
          baseType = "Vec<str>";
          emitExpr = `__bw_fmt_arr_str`;
        } else {
          baseType = "Vec<str>";
          emitExpr = `__bw_fmt_arr_raw`;
        }
      }

      const fieldType = f.optional || f.nullable ? `Option<${baseType}>` : baseType;
      structFields.push(`    pub ${fSan}: ${fieldType}`);

      const writeValCode = (valVar) => {
        if (f.kind === "array") {
          const idxVar = `ai_${fSan}`;
          if (f.itemType === "int" || f.itemType === "bool" || f.itemType === "f64") {
            return `out.push_byte(91u8); let ${idxVar}: u64 = 0u64; while ${idxVar} < ${valVar}.len() { if ${idxVar} > 0u64 { out.push_byte(44u8) }; out.push_str("\${${valVar}[${idxVar}]}"); ${idxVar} = ${idxVar} + 1u64 }; out.push_byte(93u8)`;
          }
          if (f.itemType === "str") {
            return `out.push_byte(91u8); let ${idxVar}: u64 = 0u64; while ${idxVar} < ${valVar}.len() { if ${idxVar} > 0u64 { out.push_byte(44u8) }; out.push_byte(34u8); out.push_str(bw_json_escape(${valVar}[${idxVar}])); out.push_byte(34u8); ${idxVar} = ${idxVar} + 1u64 }; out.push_byte(93u8)`;
          }
          return `out.push_byte(91u8); let ${idxVar}: u64 = 0u64; while ${idxVar} < ${valVar}.len() { if ${idxVar} > 0u64 { out.push_byte(44u8) }; out.push_str(${valVar}[${idxVar}]); ${idxVar} = ${idxVar} + 1u64 }; out.push_byte(93u8)`;
        }
        return `out.push_str(${emitExpr.replace(/\bfv\b/g, valVar)})`;
      };

      if (f.optional) {
        jsonFieldLines.push(`    match body.${fSan} {
        .Some(fv_${fSan}) => {
            if !first { out.push_byte(44u8) }
            out.push_str("\\"${fEsc}\\":")
            ${writeValCode(`fv_${fSan}`)}
            first = false
        }
        .None => {}
    }`);
      } else if (f.nullable) {
        jsonFieldLines.push(`    if !first { out.push_byte(44u8) }
    out.push_str("\\"${fEsc}\\":")
    match body.${fSan} {
        .Some(fv_${fSan}) => { ${writeValCode(`fv_${fSan}`)} }
        .None => { out.push_str("null") }
    }
    first = false`);
      } else {
        jsonFieldLines.push(`    if !first { out.push_byte(44u8) }
    out.push_str("\\"${fEsc}\\":")
    ${writeValCode(`body.${fSan}`)}
    first = false`);
      }
    }

    const allFieldsCopy =
      fields.length > 0 &&
      fields.every((f) => f.kind === "bool" || f.kind === "int" || f.kind === "f64" || f.kind === "enum");
    if (!allFieldsCopy) allVariantsCopy = false;
    const structDerive = allFieldsCopy ? "@derive(Copy, Show)" : "@derive(Show)";
    const emitFn = `__bw_emit_route_${idx}_${ret.status}${suffix}`;
    variantDecls.push(`    ${variantName}(${bodyStructName})`);
    helperDecls.push(`
${structDerive}
pub struct ${bodyStructName} {
${structFields.join("\n")}
}`);
    emitterFns.push(`
pub fn ${emitFn}(body: ${bodyStructName}) -> BwResp {
    let out = std.bytes.Bytes.with_capacity(128u64)
    out.push_byte(123u8)
    let first = true
${jsonFieldLines.join("\n")}
    out.push_byte(125u8)
    BwResp {
        status: ${ret.status}u16,
        content_type_code: ${ctCode}u8,
        body: std.text.from_utf8_lossy(out.view_of()),
        cache_code: 0u8,
        self_healing: false,
    }
}`);
    matchArms.push(`        .${variantName}(body) => ${emitFn}(body)`);
  }

  const enumDerive = allVariantsCopy ? "@derive(Copy, Show)" : "@derive(Show)";
  return `${helperDecls.join("\n")}

${enumDerive}
pub enum Route${idx}Response {
${variantDecls.join("\n")}
}
${emitterFns.join("\n")}

pub fn bw_emit_route_${idx}_response(resp: Route${idx}Response) -> BwResp {
    match resp {
${matchArms.join("\n")}
    }
}`;
}

function generateTenantTableHelpersBlood(spec) {
  if (spec?.profile !== "verified") return "";
  const tenantTables = (spec.tables || []).filter((t) => t.owner === "tenant");
  if (tenantTables.length === 0) return "";
  const blocks = tenantTables.map((t) => {
    const tName = t.name;
    const tEsc = escapeBloodStr(tName);
    return `
pub fn bw_tenant_${tName}_select(tenant: BwTenant, filter_json: str, order_by: str, limit: u32) -> BwEffect {
    let _tid = tenant_id(tenant)
    bw_db_select("${tEsc}", filter_json, order_by, limit)
}

pub fn bw_tenant_${tName}_get(tenant: BwTenant, id_val: str) -> BwEffect {
    let _tid = tenant_id(tenant)
    bw_db_get("${tEsc}", id_val)
}

pub fn bw_tenant_${tName}_insert(tenant: BwTenant, row_json: str) -> BwEffect {
    let _tid = tenant_id(tenant)
    bw_db_insert("${tEsc}", row_json)
}

pub fn bw_tenant_${tName}_upsert(tenant: BwTenant, row_json: str) -> BwEffect {
    let _tid = tenant_id(tenant)
    bw_db_upsert("${tEsc}", row_json)
}

pub fn bw_tenant_${tName}_update(tenant: BwTenant, id_val: str, patch_json: str) -> BwEffect {
    let _tid = tenant_id(tenant)
    bw_db_update("${tEsc}", id_val, patch_json)
}

pub fn bw_tenant_${tName}_delete(tenant: BwTenant, id_val: str) -> BwEffect {
    let _tid = tenant_id(tenant)
    bw_db_delete("${tEsc}", id_val)
}`;
  });
  return blocks.join("\n");
}

function generateRouteResponseValidatorFn(route, idx, spec) {
  const returns = Array.isArray(route.returns) ? route.returns : [];
  if (returns.length === 0) return "";

  const isVerified = spec?.profile === "verified";
  const routeIdEsc = escapeBloodStr(route.id);
  const routeLabel = `${route.method} ${escapeBloodStr(route.pattern)}`;
  const uniqueStatuses = [...new Set(returns.map((ret) => Number(ret.status)))];
  const declaredStatusesJson = `[${uniqueStatuses.join(",")}]`;
  const returnsByStatus = new Map();
  for (const ret of returns) {
    const st = Number(ret.status);
    if (!returnsByStatus.has(st)) returnsByStatus.set(st, []);
    returnsByStatus.get(st).push(ret);
  }
  const needsBody = returns.some(
    (ret) =>
      isJsonMediaType(ret.contentType) &&
      ((Array.isArray(ret.fields) && ret.fields.length > 0) ||
        Boolean(ret.outcome) ||
        (isVerified && ret.status !== 204 && ret.status !== 304))
  );
  const bodyParam = needsBody ? "body: str" : "_body: str";

  const statusArms = [...returnsByStatus.entries()].map(([statusCode, group]) => {
    const primary = group[0];
    const expectedCtCode = contentTypeToCode(primary.contentType);
    const ctLabel = escapeBloodStr(normalizeBaseMime(primary.contentType));
    const ctCheck = `        if ct_code != ${expectedCtCode}u8 {
            return .Some("{\\"error\\":\\"Response contract violation for ${routeIdEsc}\\",\\"code\\":\\"RESPONSE_CONTRACT_VIOLATION\\",\\"route\\":\\"${routeLabel}\\",\\"expected_status\\":${declaredStatusesJson},\\"actual_status\\":\${status},\\"issues\\":[{\\"field\\":\\"content_type\\",\\"code\\":\\"content_type_mismatch\\",\\"message\\":\\"Expected ${ctLabel} (code ${expectedCtCode}), got code \${ct_code}\\"}]}")
        }`;

    const hasAnyFieldsOrOutcome = group.some(
      (r) => (Array.isArray(r.fields) && r.fields.length > 0) || Boolean(r.outcome)
    );
    if (!hasAnyFieldsOrOutcome || !isJsonMediaType(primary.contentType)) {
      if (isVerified && isJsonMediaType(primary.contentType) && statusCode !== 204 && statusCode !== 304) {
        return `    if status == ${statusCode}u16 {
${ctCheck}
        let parsed: Result<std.json.Value, std.json.Bad> = try std.json.Value.parse(body)
        if parsed is .Err(bad) {
            let msg = bw_json_escape(bad.format())
            return .Some("{\\"error\\":\\"Response contract violation for ${routeIdEsc}\\",\\"code\\":\\"RESPONSE_CONTRACT_VIOLATION\\",\\"route\\":\\"${routeLabel}\\",\\"expected_status\\":${declaredStatusesJson},\\"actual_status\\":\${status},\\"issues\\":[{\\"field\\":\\"body\\",\\"code\\":\\"invalid_json\\",\\"message\\":\\"\${msg}\\"}]}")
        }
        return .None
    }`;
      }
      return `    if status == ${statusCode}u16 {
${ctCheck}
        return .None
    }`;
    }

    const branchBlocks = group.map((ret, bIdx) => {
      const baseFields = Array.isArray(ret.fields) ? ret.fields : [];
      const hasOutcomeField = baseFields.some((f) => f.field === "outcome");
      const effFields =
        ret.outcome && !hasOutcomeField
          ? [...baseFields, { field: "outcome", kind: "enum", values: [String(ret.outcome)], optional: false, nullable: false }]
          : baseFields;
      const denyExtra =
        baseFields.length > 0 &&
        (ret.extra === "deny" || (spec?.profile === "verified" && ret.extra !== "allow"));
      const allowedList = effFields.map((f) => `"${escapeBloodStr(f.field)}"`).join(", ");
      const extraCheck = denyExtra
        ? `                    let allowed_${bIdx}: [str; ${effFields.length}] = [${allowedList}]
                    if val is .Object { keys, .. } {
                        let ki_${bIdx}: u64 = 0u64
                        while ki_${bIdx} < keys.len() {
                            let k = keys[ki_${bIdx}]
                            if !bw_str_in(k, allowed_${bIdx}) {
                                bw_push_resp_issue(mut b_issues_${bIdx}, k.clone(), "extra_field", "Undeclared extra field '\${k}'")
                            }
                            ki_${bIdx} = ki_${bIdx} + 1u64
                        }
                    }`
        : "";
      const fieldChecks = effFields.map((f) => {
        const fLit = escapeBloodStr(f.field);
        const innerTypeCheck = emitRespFieldTypeCheckBlood(f).replaceAll("mut issues", `mut b_issues_${bIdx}`);
        const bodyWithNull = f.nullable
          ? `                        if !v.is_null() {\n${innerTypeCheck}\n                        }`
          : innerTypeCheck;
        const missingElse = f.optional
          ? ""
          : ` else {
                        bw_push_resp_issue(mut b_issues_${bIdx}, "${fLit}", "missing_required_field", "Missing required field '${fLit}'")
                    }`;
        return `                    if val.get_view("${fLit}") is .Some(v) {\n${bodyWithNull}\n                    }${missingElse}`;
      });
      return `                let b_issues_${bIdx} = std.bytes.Bytes.with_capacity(256u64)
${extraCheck}
${fieldChecks.join("\n")}
                if b_issues_${bIdx}.len() == 0u64 {
                    return .None
                }
                if first_issues.len() == 0u64 {
                    first_issues = b_issues_${bIdx}
                }`;
    });

    return `    if status == ${statusCode}u16 {
${ctCheck}
        let parsed: Result<std.json.Value, std.json.Bad> = try std.json.Value.parse(body)
        match parsed {
            .Err(bad) => {
                let msg = bw_json_escape(bad.format())
                return .Some("{\\"error\\":\\"Response contract violation for ${routeIdEsc}\\",\\"code\\":\\"RESPONSE_CONTRACT_VIOLATION\\",\\"route\\":\\"${routeLabel}\\",\\"expected_status\\":${declaredStatusesJson},\\"actual_status\\":\${status},\\"issues\\":[{\\"field\\":\\"body\\",\\"code\\":\\"invalid_json\\",\\"message\\":\\"\${msg}\\"}]}")
            }
            .Ok(val) => {
                if !val.is_object() {
                    return .Some("{\\"error\\":\\"Response contract violation for ${routeIdEsc}\\",\\"code\\":\\"RESPONSE_CONTRACT_VIOLATION\\",\\"route\\":\\"${routeLabel}\\",\\"expected_status\\":${declaredStatusesJson},\\"actual_status\\":\${status},\\"issues\\":[{\\"field\\":\\"body\\",\\"code\\":\\"type_mismatch\\",\\"message\\":\\"Response body must be a JSON object\\"}]}")
                }
                let first_issues = std.bytes.Bytes.with_capacity(0u64)
${branchBlocks.join("\n")}
                let iss_s = std.text.from_utf8_lossy(first_issues.view_of())
                return .Some("{\\"error\\":\\"Response contract violation for ${routeIdEsc}\\",\\"code\\":\\"RESPONSE_CONTRACT_VIOLATION\\",\\"route\\":\\"${routeLabel}\\",\\"expected_status\\":${declaredStatusesJson},\\"actual_status\\":\${status},\\"issues\\":[\${iss_s}]}")
            }
        }
    }`;
  });

  return `
priv fn bw_validate_resp_route_${idx}(status: u16, ct_code: u8, ${bodyParam}) -> Option<str> {
${statusArms.join("\n")}
    .Some("{\\"error\\":\\"Response contract violation for ${routeIdEsc}\\",\\"code\\":\\"RESPONSE_CONTRACT_VIOLATION\\",\\"route\\":\\"${routeLabel}\\",\\"expected_status\\":${declaredStatusesJson},\\"actual_status\\":\${status},\\"issues\\":[{\\"field\\":\\"status\\",\\"code\\":\\"undeclared_status\\",\\"message\\":\\"Status \${status} not in declared @bloodworker.returns statuses ${declaredStatusesJson}\\"}]}")
}`;
}

export function generateEngineBlood(spec, opts = {}) {
  assertVerifiedResponseContracts(spec);
  assertNoForgedTenantConstructs(spec, opts.source);
  assertGroundedExternalMutations(spec, opts.source);
  const openapiStr = escapeBloodStr(JSON.stringify(buildOpenApiObject(spec)));
  const llmsStr = escapeBloodStr(buildLlmsTxt(spec));
  const agentCardStr = escapeBloodStr(JSON.stringify(buildAgentCardObject(spec)));
  const mcpToolsStr = escapeBloodStr(JSON.stringify(buildMcpToolsObject(spec)));

  const validators = spec.routes.map((r, idx) => generateRouteValidatorFn(r, idx)).filter(Boolean).join("\n");
  const respTypes = spec.routes
    .map((r, idx) => generateRouteResponseTypesBlood(r, idx, spec))
    .filter(Boolean)
    .join("\n");
  const tenantTableHelpers = generateTenantTableHelpersBlood(spec);
  const hasAnyRespFieldValidators = spec.routes.some((r) =>
    (r.returns || []).some(
      (ret) => ((Array.isArray(ret.fields) && ret.fields.length > 0) || Boolean(ret.outcome)) && isJsonMediaType(ret.contentType)
    )
  );
  const hasAnyPathPatterns = spec.routes.some((r) =>
    (r.extracts || []).some((ex) => ex.kind === "path" && Boolean(ex.pattern))
  );
  const pathPatternHelper = hasAnyPathPatterns
    ? `
priv fn bw_check_path_pattern(val: str, pat: str) -> bool {
    let n = val.len()
    if n == 0u64 || n > 128u64 { return false }
    if pat == "uuid" {
        if n != 36u64 { return false }
        let i: u64 = 0u64
        while i < n {
            let b = val.byte(i)
            if i == 8u64 || i == 13u64 || i == 18u64 || i == 23u64 {
                if b != 45u8 { return false }
            } else {
                let is_hex = (b >= 48u8 && b <= 57u8) || (b >= 65u8 && b <= 70u8) || (b >= 97u8 && b <= 102u8)
                if !is_hex { return false }
            }
            i = i + 1u64
        }
        return true
    }
    if pat == "int" {
        if n > 20u64 { return false }
        let i: u64 = 0u64
        while i < n {
            let b = val.byte(i)
            if b < 48u8 || b > 57u8 { return false }
            i = i + 1u64
        }
        return true
    }
    if pat == "alnum" {
        let i: u64 = 0u64
        while i < n {
            let b = val.byte(i)
            let ok = (b >= 48u8 && b <= 57u8) || (b >= 65u8 && b <= 90u8) || (b >= 97u8 && b <= 122u8)
            if !ok { return false }
            i = i + 1u64
        }
        return true
    }
    if pat == "slug" {
        let i: u64 = 0u64
        while i < n {
            let b = val.byte(i)
            let ok = (b >= 48u8 && b <= 57u8) || (b >= 65u8 && b <= 90u8) || (b >= 97u8 && b <= 122u8) || b == 45u8 || b == 95u8
            if !ok { return false }
            i = i + 1u64
        }
        return true
    }
    // safe_key: reject path separators, percent-encoding, backslash, control bytes, and ".."
    if val.contains("..") { return false }
    let i: u64 = 0u64
    while i < n {
        let b = val.byte(i)
        if b < 32u8 || b == 127u8 || b == 47u8 || b == 92u8 || b == 37u8 { return false }
        i = i + 1u64
    }
    true
}
`
    : "";

  const hasAnyRedactFields = spec.routes.some(
    (r) => Array.isArray(r.redactFields) && r.redactFields.length > 0
  );
  const redactHelper = hasAnyRedactFields
    ? `
priv fn bw_redact_json_val(val: std.json.Value, redact_keys: [str], mut out: std.bytes.Bytes) {
    match val {
        .Object { keys, values } => {
            out.push_byte(123u8)
            let ki: u64 = 0u64
            while ki < keys.len() {
                if ki > 0u64 { out.push_byte(44u8) }
                let k = keys[ki]
                out.push_byte(34u8)
                out.push_str(bw_json_escape(k))
                out.push_str("\\":")
                if bw_str_in(k, redact_keys) {
                    out.push_str("\\"[REDACTED]\\"")
                } else {
                    bw_redact_json_val(values[ki], redact_keys, mut out)
                }
                ki = ki + 1u64
            }
            out.push_byte(125u8)
        }
        .List { items } => {
            out.push_byte(91u8)
            let ai: u64 = 0u64
            while ai < items.len() {
                if ai > 0u64 { out.push_byte(44u8) }
                bw_redact_json_val(items[ai], redact_keys, mut out)
                ai = ai + 1u64
            }
            out.push_byte(93u8)
        }
        _ => {
            out.push_str(val.encode())
        }
    }
}

priv fn bw_redact_json_body(body: str, redact_keys: [str]) -> str {
    let parsed: Result<std.json.Value, std.json.Bad> = try std.json.Value.parse(body)
    if parsed is .Ok(val) {
        let out = std.bytes.Bytes.with_capacity(body.len() + 32u64)
        bw_redact_json_val(val, redact_keys, mut out)
        return std.text.from_utf8_lossy(out.view_of())
    }
    body.clone()
}
`
    : "";

  const respValidatorHelper = hasAnyRespFieldValidators
    ? `
priv fn bw_push_resp_issue(
    mut issues: std.bytes.Bytes,
    field: str,
    code: str,
    msg: str,
) {
    if issues.len() > 0u64 { issues.push_byte(44u8) }
    issues.push_str("{\\"field\\":\\"")
    issues.push_str(bw_json_escape(field))
    issues.push_str("\\",\\"code\\":\\"")
    issues.push_str(bw_json_escape(code))
    issues.push_str("\\",\\"message\\":\\"")
    issues.push_str(bw_json_escape(msg))
    issues.push_str("\\"}")
}`
    : "";
  const respValidators = spec.routes
    .map((r, idx) => generateRouteResponseValidatorFn(r, idx, spec))
    .filter(Boolean)
    .join("\n");
  const hmacSecrets = [...new Set(spec.routes.map((r) => r.verifyHmac).filter(Boolean))];
  const routeMetaArms = spec.routes
    .map((r, idx) => {
      const idemBit = r.idempotent ? 1 << 16 : 0;
      const tierBits = (TIER_CODES[r.tier] & 3) << 17;
      const hmacIdx = r.verifyHmac ? hmacSecrets.indexOf(r.verifyHmac) + 1 : 0;
      const packed = idx | idemBit | tierBits | (hmacIdx << 19);
      return `    if idx == ${idx}i32 { return ${packed}i32 }`;
    })
    .join("\n");

  // Dispatch arms for each declared route
  const dispatchArms = spec.routes
    .map((r, idx) => {
      const tierEnum =
        r.tier === "requires_approval"
          ? ".RequiresApproval"
          : r.tier === "mutating"
            ? ".Mutating"
            : ".ReadOnly";
      const tierCode = TIER_CODES[r.tier];
      const idemBitExpr = r.idempotent ? " | (if eff_simulate { 0u8 } else { 8u8 })" : "";
      const hasVal = r.validates.length > 0;
      const hmacCheck = r.verifyHmac
        ? `        if !ctx.webhook_verified {
            return bw_write_resp(mut out, 401u16, 0u8, 1u8, ${idx}u16, ${tierCode}u8, 1u8, 0u32, "{\\"error\\":\\"Invalid or missing webhook HMAC-SHA256 signature\\",\\"code\\":\\"INVALID_WEBHOOK_SIGNATURE\\",\\"route\\":\\"${r.method} ${escapeBloodStr(r.pattern)}\\",\\"secret_binding\\":\\"${escapeBloodStr(r.verifyHmac)}\\"}")
        }\n`
        : "";
      const extractLine =
        r.params.length > 0
          ? `        bw_extract_params("${escapeBloodStr(r.pattern)}", path_str, mut ctx.path_params)\n`
          : "";
      const pathPatternChecks = (r.extracts || [])
        .filter((ex) => ex.kind === "path" && Boolean(ex.pattern))
        .map((ex) => {
          const pName = escapeBloodStr(ex.name);
          const pPat = escapeBloodStr(ex.pattern);
          return `        if !bw_check_path_pattern(ctx.path_param("${pName}") ?? "", "${pPat}") {
            return bw_write_resp(mut out, 422u16, 0u8, 1u8, ${idx}u16, ${tierCode}u8, 1u8, 1u32, "{\\"error\\":\\"Invalid path parameter '${pName}'\\",\\"code\\":\\"INVALID_PATH_PARAM\\",\\"route\\":\\"${r.method} ${escapeBloodStr(r.pattern)}\\",\\"issues\\":[{\\"field\\":\\"${pName}\\",\\"code\\":\\"invalid_path_param\\",\\"expected\\":\\"${pPat}\\"}]}")
        }\n`;
        })
        .join("");
      const valBlock = pathPatternChecks + (hasVal
        ? `        if bw_validate_route_${idx}(ctx.body) is .Some(err_json) {
            return bw_write_resp(mut out, 422u16, 0u8, 1u8, ${idx}u16, ${tierCode}u8, 1u8, 1u32, err_json)
        }\n`
        : "");
      const hasRedact = Array.isArray(r.redactFields) && r.redactFields.length > 0;
      const dryRunGate = hasRedact
        ? `        if !bw_should_invoke_handler_ext(${tierEnum}, verdict, eff_simulate) {
            let dr_rkeys: [str; ${r.redactFields.length}] = [${r.redactFields.map((f) => `"${escapeBloodStr(f)}"`).join(", ")}]
            let safe_preview = bw_redact_json_body(ctx.body, dr_rkeys)
            return bw_write_dry_run_preview_body(mut out, ${idx}u16, ${tierCode}u8, "${escapeBloodStr(r.id)}", "${r.method} ${escapeBloodStr(r.pattern)}", ctx, safe_preview)
        }\n`
        : `        if !bw_should_invoke_handler_ext(${tierEnum}, verdict, eff_simulate) {
            return bw_write_dry_run_preview(mut out, ${idx}u16, ${tierCode}u8, "${escapeBloodStr(r.id)}", "${r.method} ${escapeBloodStr(r.pattern)}", ctx)
        }\n`;
      const cacheLine =
        r.method === "GET"
          ? "        let rcache: u8 = if eff_simulate { 1u8 } else { resp.cache_code }\n"
          : "";
      const cacheArg = r.method === "GET" ? "rcache" : "1u8";
      const spentExpr =
        r.cost === 1 ? "1u32" : `if dry_run || eff_simulate { 1u32 } else { ${r.cost}u32 }`;
      const redactBlock = hasRedact
        ? `        let final_body = if resp.content_type_code == 0u8 {
            let rkeys: [str; ${r.redactFields.length}] = [${r.redactFields.map((f) => `"${escapeBloodStr(f)}"`).join(", ")}]
            bw_redact_json_body(resp.body, rkeys)
        } else {
            resp.body
        }\n`
        : "";
      const finalBodyExpr = hasRedact ? "final_body" : "resp.body";
      const hasRespVal = Array.isArray(r.returns) && r.returns.length > 0;
      const respValBlock = hasRespVal
        ? `        if bw_validate_resp_route_${idx}(resp.status, resp.content_type_code, ${finalBodyExpr}) is .Some(contract_err) {
            return bw_write_resp(mut out, 500u16, 0u8, 33u8, ${idx}u16, ${tierCode}u8, 1u8, ${spentExpr}, contract_err)
        }\n`
        : "";
      return `    if route_idx == ${idx}i32 {
${hmacCheck}        let verdict = if eff_simulate {
            bw_evaluate_simulate_guard(scope, ${tierEnum}, remaining_budget)
        } else {
            bw_evaluate_guard(BwGuardInput {
                scope,
                tier: ${tierEnum},
                dry_run,
                has_approval_token: approval_verified,
                budget_cost: ${r.cost}u32,
                remaining_budget,
            })
        }
        if verdict != .AllowLive && verdict != .AllowDryRun {
            return bw_write_guard_denial(mut out, verdict, "${escapeBloodStr(r.id)}", ${tierCode}u8, ${r.cost}u32, remaining_budget)
        }
${extractLine}${valBlock}${dryRunGate}        let resp = ${r.handlerName}(ctx)
        if resp.content_type_code == 250u8 {
            return bw_write_resp(mut out, 200u16, 250u8, 0u8, ${idx}u16, ${tierCode}u8, 1u8, 0u32, resp.body)
        }
${redactBlock}${respValBlock}        let rflags: u8 = (if resp.self_healing { 1u8 } else { 0u8 }) | (if dry_run { 2u8 } else { 0u8 }) | (if resp.content_type_code == 4u8 { 4u8 } else { 0u8 })${idemBitExpr} | (if eff_simulate { 16u8 } else { 0u8 })
        let spent: u32 = ${spentExpr}
${cacheLine}        return bw_write_resp(mut out, resp.status, resp.content_type_code, rflags, ${idx}u16, ${tierCode}u8, ${cacheArg}, spent, ${finalBodyExpr})
    }`;
    })
    .join("\n");

  // MCP tool dispatch arms
  const prefix = spec.name.replace(/[^a-z0-9]/gi, "_");
  const getStripKeys = (r) => {
    const validatedFields = new Set((r.validates || []).map((v) => v.field));
    const keys = [];
    const seen = new Set();
    for (const p of r.params || []) {
      if (!validatedFields.has(p) && !seen.has(p)) {
        seen.add(p);
        keys.push(p);
      }
    }
    for (const ex of r.extracts || []) {
      if ((ex.kind === "query" || ex.kind === "header") && !validatedFields.has(ex.name) && !seen.has(ex.name)) {
        seen.add(ex.name);
        keys.push(ex.name);
      }
    }
    return keys;
  };
  const needsStripHelper = spec.routes.some((r) => getStripKeys(r).length > 0);
  const stripHelperFn = needsStripHelper
    ? `
priv fn bw_strip_json_keys(val: std.json.Value, strip_keys: [str]) -> str {
    let out = std.bytes.Bytes.with_capacity(64u64)
    out.push_byte(123u8)
    if val is .Object { keys, .. } {
        let ki: u64 = 0u64
        while ki < keys.len() {
            let k = keys[ki]
            if !bw_str_in(k, strip_keys) {
                if val.get_view(k) is .Some(v) {
                    if out.len() > 1u64 { out.push_byte(44u8) }
                    out.push_byte(34u8)
                    out.push_str(bw_json_escape(k))
                    out.push_str("\\":")
                    out.push_str(v.to_owned().encode())
                }
            }
            ki = ki + 1u64
        }
    }
    out.push_byte(125u8)
    std.text.from_utf8_lossy(out.view_of())
}`
    : "";
  const mcpToolArms = spec.routes
    .map((r, idx) => {
      const toolName = escapeBloodStr(`${prefix}_${r.id}`);
      const mCode = METHOD_CODES[r.method];
      const patEsc = escapeBloodStr(r.pattern);
      const stripKeys = getStripKeys(r);
      const bodyExpr = stripKeys.length > 0 ? "inner_body" : "args_json";
      const bodyStripLine =
        stripKeys.length > 0
          ? `        let strip_keys: [str; ${stripKeys.length}] = [${stripKeys.map((k) => `"${escapeBloodStr(k)}"`).join(", ")}]\n        let inner_body = bw_strip_json_keys(args_val, strip_keys)\n`
          : "";
      const queryExtracts = r.extracts
        .filter((e) => e.kind === "query")
        .map((e) => {
          const qEsc = escapeBloodStr(e.name);
          return `        if bw_json_obj_str(args_val, "${qEsc}") is .Some(qv_${e.name.replace(/[^a-zA-Z0-9_]/g, "_")}) {
            inner_q.push(BwKv { key: "${qEsc}", value: qv_${e.name.replace(/[^a-zA-Z0-9_]/g, "_")} })
        }`;
        })
        .join("\n");
      const headerExtracts = r.extracts
        .filter((e) => e.kind === "header")
        .map((e) => {
          const hEsc = escapeBloodStr(e.name);
          const hLowEsc = escapeBloodStr(e.name.toLowerCase());
          return `        if bw_json_obj_str(args_val, "${hEsc}") is .Some(hv_${e.name.replace(/[^a-zA-Z0-9_]/g, "_")}) {
            inner_h.push(BwKv { key: "${hLowEsc}", value: hv_${e.name.replace(/[^a-zA-Z0-9_]/g, "_")} })
        }`;
        })
        .join("\n");
      const queryMerge = queryExtracts
        ? `        let inner_q = bw_clone_kvs(outer_q)\n${queryExtracts}\n`
        : `        let inner_q = bw_clone_kvs(outer_q)\n`;
      const headerMerge = headerExtracts
        ? `        let inner_h = bw_clone_kvs(outer_h)\n${headerExtracts}\n`
        : `        let inner_h = bw_clone_kvs(outer_h)\n`;
      if (r.params.length > 0) {
        const paramChecks = r.params
          .map((p) => {
            const pEsc = escapeBloodStr(p);
            return `        let p_${p} = bw_json_obj_str(args_val, "${pEsc}") ?? ""
        if !__bw_mcp_path_seg_ok(p_${p}) {
            return BwInternalResult { resp: bw_json(400u16, "{\\"error\\":\\"Invalid or missing path parameter '${pEsc}'\\",\\"code\\":\\"INVALID_PATH_PARAM\\"}"), budget_spent: 1u32, idempotent_ok: false, simulated: false, contract_rollback: false }
        }`;
          })
          .join("\n");
        const parts = r.segments.map((seg) =>
          seg.kind === "literal" ? `/${escapeBloodStr(seg.value)}` : `/\${__bw_pct_encode_pct(p_${seg.name})}`
        );
        return `    if tool_name == "${toolName}" {
${paramChecks}
        let sub_path = "${parts.join("")}"
        let pat_b: [u8] = "${patEsc}"
        let sub_b: [u8] = sub_path
        if !bw_match_pattern_zero_alloc(pat_b, sub_b) {
            return BwInternalResult { resp: bw_json(400u16, "{\\"error\\":\\"Path parameters failed route validation\\",\\"code\\":\\"INVALID_PATH_PARAM\\"}"), budget_spent: 1u32, idempotent_ok: false, simulated: false, contract_rollback: false }
        }
${queryMerge}${headerMerge}${bodyStripLine}        return bw_invoke_route_internal(${idx}i32, ${mCode}u8, scope, call_dry_run, call_simulate, approval_verified, webhook_verified, remaining_budget, principal, sub_path, ${bodyExpr}, move inner_q, move inner_h, bw_clone_kvs(outer_c), step, bw_clone_strs(effect_results))
    }`;
      }
      return `    if tool_name == "${toolName}" {
${queryMerge}${headerMerge}${bodyStripLine}        return bw_invoke_route_internal(${idx}i32, ${mCode}u8, scope, call_dry_run, call_simulate, approval_verified, webhook_verified, remaining_budget, principal, "${patEsc}", ${bodyExpr}, move inner_q, move inner_h, bw_clone_kvs(outer_c), step, bw_clone_strs(effect_results))
    }`;
    })
    .join("\n");

  // Route metadata table for 404 typo healing & 405 allowed methods
  const routePatternEntries = spec.routes
    .map((r) => `    ("${r.method}", "${escapeBloodStr(r.pattern)}")`)
    .join(",\n");

  return `namespace ${spec.namespace}

// ---------------------------------------------------------------------------
// Auto-Generated O(1) Zero-Alloc Router, Self-Healing Validator, OpenAPI/MCP & WASM ABI
// ---------------------------------------------------------------------------

@inline(always)
priv fn bw_bytes_eq_at(buf: [u8], start: u64, lit: [u8]) -> bool {
    let n = lit.len()
    if start + n > buf.len() {
        return false
    }
    let i: u64 = 0u64
    while i < n {
        if buf[start + i] != lit[i] {
            return false
        }
        i = i + 1u64
    }
    true
}

/// Zero-allocation byte-slice segment pattern matcher rejecting '..' traversal and empty segments.
pub fn bw_match_pattern_zero_alloc(pattern: [u8], path: [u8]) -> bool {
    let p_len = pattern.len()
    let s_len = path.len()
    if p_len == 0u64 || s_len == 0u64 || pattern[0u64] != 47u8 || path[0u64] != 47u8 {
        return false
    }
    let p_end = if p_len > 1u64 && pattern[p_len - 1u64] == 47u8 { p_len - 1u64 } else { p_len }
    let s_end = if s_len > 1u64 && path[s_len - 1u64] == 47u8 { s_len - 1u64 } else { s_len }
    if p_end == 1u64 && s_end == 1u64 {
        return true
    }
    let pi: u64 = 1u64
    let si: u64 = 1u64
    while pi < p_end && si < s_end {
        let p_seg_start = pi
        while pi < p_end && pattern[pi] != 47u8 { pi = pi + 1u64 }
        let p_seg_end = pi
        let s_seg_start = si
        while si < s_end && path[si] != 47u8 { si = si + 1u64 }
        let s_seg_end = si

        let p_seg_len = p_seg_end - p_seg_start
        let s_seg_len = s_seg_end - s_seg_start
        if p_seg_len == 0u64 || s_seg_len == 0u64 {
            return false
        }
        if p_seg_len >= 3u64 && pattern[p_seg_start] == 123u8 && pattern[p_seg_end - 1u64] == 125u8 {
            // Parameter segment: reject ".."
            if s_seg_len == 2u64 && path[s_seg_start] == 46u8 && path[s_seg_start + 1u64] == 46u8 {
                return false
            }
        } else {
            if p_seg_len != s_seg_len {
                return false
            }
            let k: u64 = 0u64
            while k < p_seg_len {
                if pattern[p_seg_start + k] != path[s_seg_start + k] {
                    return false
                }
                k = k + 1u64
            }
        }
        if pi < p_end { pi = pi + 1u64 }
        if si < s_end { si = si + 1u64 }
    }
    pi == p_end && si == s_end
}

${generateFastRouterFn(spec)}

priv fn __bw_hex_val(ch: u8) -> u8 {
    if ch >= 48u8 && ch <= 57u8 { return ch - 48u8 }
    if ch >= 65u8 && ch <= 70u8 { return ch - 55u8 }
    if ch >= 97u8 && ch <= 102u8 { return ch - 87u8 }
    255u8
}

priv fn __bw_pct_decode(raw: str) -> str {
    let b: [u8] = raw
    let n = b.len()
    let has_pct = false
    let scan: u64 = 0u64
    while scan < n {
        if b[scan] == 37u8 {
            has_pct = true
            break
        }
        scan = scan + 1u64
    }
    if !has_pct {
        return raw.clone()
    }
    let out = std.bytes.Bytes.with_capacity(n)
    let i: u64 = 0u64
    while i < n {
        if b[i] == 37u8 && i + 2u64 < n {
            let hi = __bw_hex_val(b[i + 1u64])
            let lo = __bw_hex_val(b[i + 2u64])
            if hi < 16u8 && lo < 16u8 {
                out.push_byte((hi << 4u8) | lo)
                i = i + 3u64
            } else {
                out.push_byte(b[i])
                i = i + 1u64
            }
        } else {
            out.push_byte(b[i])
            i = i + 1u64
        }
    }
    std.text.from_utf8_lossy(out.view_of())
}
${spec.routes.some((r) => r.params.length > 0) ? `
priv fn __bw_mcp_path_seg_ok(raw: str) -> bool {
    let b: [u8] = raw
    let n = b.len()
    if n == 0u64 { return false }
    if (n == 1u64 && b[0u64] == 46u8) || (n == 2u64 && b[0u64] == 46u8 && b[1u64] == 46u8) {
        return false
    }
    let i: u64 = 0u64
    while i < n {
        let ch = b[i]
        if ch == 47u8 || ch == 92u8 || ch <= 31u8 || ch == 127u8 {
            return false
        }
        i = i + 1u64
    }
    true
}

priv fn __bw_pct_encode_pct(raw: str) -> str {
    let b: [u8] = raw
    let n = b.len()
    let has_pct = false
    let scan: u64 = 0u64
    while scan < n {
        if b[scan] == 37u8 {
            has_pct = true
            break
        }
        scan = scan + 1u64
    }
    if !has_pct {
        return raw.clone()
    }
    let out = std.bytes.Bytes.with_capacity(n + 8u64)
    let i: u64 = 0u64
    while i < n {
        if b[i] == 37u8 {
            out.push_byte(37u8)
            out.push_byte(50u8)
            out.push_byte(53u8)
        } else {
            out.push_byte(b[i])
        }
        i = i + 1u64
    }
    std.text.from_utf8_lossy(out.view_of())
}
` : ""}
priv fn bw_extract_params(pattern: str, path: str, mut out: Vec<BwKv>) {
    let pb: [u8] = pattern
    let sb: [u8] = path
    let p_end = if pb.len() > 1u64 && pb[pb.len() - 1u64] == 47u8 { pb.len() - 1u64 } else { pb.len() }
    let s_end = if sb.len() > 1u64 && sb[sb.len() - 1u64] == 47u8 { sb.len() - 1u64 } else { sb.len() }
    let pi: u64 = 1u64
    let si: u64 = 1u64
    while pi < p_end && si < s_end {
        let ps = pi
        while pi < p_end && pb[pi] != 47u8 { pi = pi + 1u64 }
        let pe = pi
        let ss = si
        while si < s_end && sb[si] != 47u8 { si = si + 1u64 }
        let se = si
        if pe >= ps + 3u64 && pb[ps] == 123u8 && pb[pe - 1u64] == 125u8 {
            let k = std.text.from_utf8_lossy(pb[(ps + 1u64)..(pe - 1u64)])
            let v = __bw_pct_decode(std.text.from_utf8_lossy(sb[ss..se]))
            out.push(BwKv { key: k, value: v })
        }
        if pi < p_end { pi = pi + 1u64 }
        if si < s_end { si = si + 1u64 }
    }
}

priv fn bw_str_in(needle: str, hay: [str]) -> bool {
    let i: u64 = 0u64
    while i < hay.len() {
        if hay[i] == needle { return true }
        i = i + 1u64
    }
    false
}

priv fn bw_closest_word(word: str, choices: [str]) -> Option<str> {
    let best: Option<str> = .None
    let best_dist: u64 = 3u64
    let i: u64 = 0u64
    while i < choices.len() {
        if std.text.damerau_levenshtein(word, choices[i], 2u64) is .Some(d) {
            if d < best_dist {
                best_dist = d
                best = .Some(choices[i].clone())
            }
        }
        i = i + 1u64
    }
    best
}

@derive(Eq, Show)
priv struct BwIssueSpec {
    field: str
    code: str
    msg: str
    patch_kv: str
}

priv fn bw_push_issue(
    mut issues: std.bytes.Bytes,
    mut patch: std.bytes.Bytes,
    spec: BwIssueSpec,
) {
    if issues.len() > 0u64 { issues.push_byte(44u8) }
    issues.push_str("{\\"field\\":\\"")
    issues.push_str(bw_json_escape(spec.field))
    issues.push_str("\\",\\"code\\":\\"")
    issues.push_str(bw_json_escape(spec.code))
    issues.push_str("\\",\\"message\\":\\"")
    issues.push_str(bw_json_escape(spec.msg))
    issues.push_str("\\"}")
    if !spec.patch_kv.is_empty() {
        if patch.len() > 0u64 { patch.push_byte(44u8) }
        patch.push_str(spec.patch_kv)
    }
}
${validators}${respValidatorHelper}
${pathPatternHelper}
${redactHelper}${respValidators}${respTypes}${tenantTableHelpers}${stripHelperFn}

pub fn build_openapi_json() -> str {
    "${openapiStr}"
}

pub fn build_llms_txt() -> str {
    "${llmsStr}"
}

pub fn build_agent_card_json() -> str {
    "${agentCardStr}"
}

pub fn build_mcp_manifest_json() -> str {
    "${mcpToolsStr}"
}

priv fn bw_put_u16_le(mut out: [u8], pos: u64, v: u16) {
    out[pos] = (v & 255u16).to_u8()
    out[pos + 1u64] = ((v >> 8u16) & 255u16).to_u8()
}

priv fn bw_put_u32_le(mut out: [u8], pos: u64, v: u32) {
    out[pos] = (v & 255u32).to_u8()
    out[pos + 1u64] = ((v >> 8u32) & 255u32).to_u8()
    out[pos + 2u64] = ((v >> 16u32) & 255u32).to_u8()
    out[pos + 3u64] = ((v >> 24u32) & 255u32).to_u8()
}

priv fn bw_get_u16_le(buf: [u8], pos: u64) -> u64 {
    buf[pos].to_u64() | (buf[pos + 1u64].to_u64() << 8u64)
}

priv fn bw_get_u32_le(buf: [u8], pos: u64) -> u32 {
    buf[pos].to_u32()
        | (buf[pos + 1u64].to_u32() << 8u32)
        | (buf[pos + 2u64].to_u32() << 16u32)
        | (buf[pos + 3u64].to_u32() << 24u32)
}

priv fn bw_decode_pairs(buf: [u8], mut out: Vec<BwKv>) {
    let off: u64 = 0u64
    let n = buf.len()
    while off + 2u64 <= n {
        let klen = bw_get_u16_le(buf, off)
        off = off + 2u64
        if off + klen + 2u64 > n { break }
        let k = std.text.from_utf8_lossy(buf[off..(off + klen)])
        off = off + klen
        let vlen = bw_get_u16_le(buf, off)
        off = off + 2u64
        if off + vlen > n { break }
        let v = std.text.from_utf8_lossy(buf[off..(off + vlen)])
        off = off + vlen
        out.push(BwKv { key: k, value: v })
    }
}

priv fn bw_decode_effect_results(buf: [u8], mut out: Vec<str>) {
    let n = buf.len()
    if n < 2u64 {
        return
    }
    let count = bw_get_u16_le(buf, 0u64)
    let off: u64 = 2u64
    let i: u64 = 0u64
    while i < count && off + 4u64 <= n {
        let slen = bw_get_u32_le(buf, off).to_u64()
        off = off + 4u64
        if off + slen > n {
            break
        }
        out.push(std.text.from_utf8_lossy(buf[off..(off + slen)]))
        off = off + slen
        i = i + 1u64
    }
}

priv fn bw_clone_strs(src: Vec<str>) -> Vec<str> {
    let out: Vec<str> = Vec.new<str>()
    let i: u64 = 0u64
    while i < src.len() {
        out.push(src[i].clone())
        i = i + 1u64
    }
    out
}

priv fn bw_write_str_raw(text: str, mut out: [u8]) -> i32 {
    let src: [u8] = text
    let n = src.len()
    if n > out.len() {
        return 0i32 - n.to_i32()
    }
    let i: u64 = 0u64
    while i < n {
        out[i] = src[i]
        i = i + 1u64
    }
    n.to_i32()
}

priv fn bw_write_resp(
    mut out: [u8],
    status: u16,
    ct_code: u8,
    flags: u8,
    route_idx: u16,
    tier_code: u8,
    cache_code: u8,
    budget_spent: u32,
    body: str,
) -> i32 {
    let src: [u8] = body
    let blen = src.len()
    let total = 16u64 + blen
    if total > out.len() {
        return 0i32 - total.to_i32()
    }
    bw_put_u16_le(mut out, 0u64, status)
    out[2u64] = ct_code
    out[3u64] = flags
    bw_put_u16_le(mut out, 4u64, route_idx)
    out[6u64] = tier_code
    out[7u64] = cache_code
    bw_put_u32_le(mut out, 8u64, budget_spent)
    bw_put_u32_le(mut out, 12u64, blen.to_u32())
    let i: u64 = 0u64
    while i < blen {
        out[16u64 + i] = src[i]
        i = i + 1u64
    }
    total.to_i32()
}

priv fn bw_write_guard_denial(
    mut out: [u8],
    verdict: BwVerdict,
    route_id: str,
    tier_code: u8,
    cost: u32,
    remaining: u32,
) -> i32 {
    let status: u16 = if verdict == .DenyBudgetExhausted { 429u16 } else { 403u16 }
    let code = match verdict {
        .DenyReadOnlyScope => "SCOPE_READ_ONLY"
        .DenyNeedsAdminApproval => "APPROVAL_TIER_REQUIRED"
        .DenyMissingApprovalToken => "MISSING_APPROVAL_TOKEN"
        .DenyBudgetExhausted => "AGENT_BUDGET_EXHAUSTED"
        .AllowLive | .AllowDryRun => "OK"
    }
    let body = "{\\"error\\":\\"Capability guard blocked request\\",\\"code\\":\\"\${code}\\",\\"route\\":\\"\${bw_json_escape(route_id)}\\",\\"budget_cost\\":\${cost},\\"remaining_budget\\":\${remaining},\\"repair_patch\\":\\"{\\\\\\"query\\\\\\":\\\\\\"?dry_run=true\\\\\\"}\\",\\"docs_url\\":\\"/llms.txt\\"}"
    bw_write_resp(mut out, status, 0u8, 1u8, 65535u16, tier_code, 1u8, 0u32, body)
}

priv fn bw_method_str(code: u8) -> str {
    if code == 0u8 { return "GET" }
    if code == 1u8 { return "POST" }
    if code == 2u8 { return "PATCH" }
    if code == 3u8 { return "DELETE" }
    if code == 4u8 { return "OPTIONS" }
    if code == 5u8 { return "PUT" }
    "UNKNOWN"
}

priv fn bw_scope_from_code(code: u8) -> BwScope {
    if code == 2u8 { return .Admin }
    if code == 1u8 { return .Standard }
    .ReadOnly
}

priv fn bw_json_obj_str(val: std.json.Value, key: str) -> Option<str> {
    if val.get_view(key) is .Some(v) {
        return v.as_str()
    }
    .None
}

priv struct BwInternalResult {
    resp: BwResp
    budget_spent: u32
    idempotent_ok: bool
    simulated: bool
    contract_rollback: bool
}

priv fn bw_write_dry_run_preview_body(
    mut out: [u8],
    route_idx: u16,
    tier_code: u8,
    route_id: str,
    route_label: str,
    ctx: BwCtx,
    preview_body: str,
) -> i32 {
    let body = "{\\"dry_run\\":true,\\"would_execute\\":true,\\"handler_invoked\\":false,\\"validated\\":true,\\"route_id\\":\\"\${bw_json_escape(route_id)}\\",\\"route\\":\\"\${bw_json_escape(route_label)}\\",\\"principal\\":\\"\${bw_json_escape(ctx.principal)}\\",\\"body_preview\\":\\"\${bw_json_escape(preview_body)}\\"}"
    bw_write_resp(mut out, 200u16, 0u8, 2u8, route_idx, tier_code, 1u8, 1u32, body)
}

priv fn bw_write_dry_run_preview(
    mut out: [u8],
    route_idx: u16,
    tier_code: u8,
    route_id: str,
    route_label: str,
    ctx: BwCtx,
) -> i32 {
    bw_write_dry_run_preview_body(mut out, route_idx, tier_code, route_id, route_label, ctx, ctx.body)
}

priv fn bw_clone_kvs(src: Vec<BwKv>) -> Vec<BwKv> {
    let out: Vec<BwKv> = Vec.new<BwKv>()
    let i: u64 = 0u64
    while i < src.len() {
        out.push(BwKv { key: src[i].key.clone(), value: src[i].value.clone() })
        i = i + 1u64
    }
    out
}

priv fn bw_invoke_route_internal(
    route_idx: i32,
    method_code: u8,
    scope: BwScope,
    dry_run: bool,
    simulate: bool,
    approval_verified: bool,
    webhook_verified: bool,
    remaining_budget: u32,
    principal: str,
    path_str: str,
    body_str: str,
    move query_params: Vec<BwKv>,
    move headers: Vec<BwKv>,
    move cookies: Vec<BwKv>,
    step: u8,
    move effect_results: Vec<str>,
) -> BwInternalResult {
    let eff_simulate = simulate && !dry_run
    let ctx = BwCtx {
        method: bw_method_str(method_code),
        path: path_str.clone(),
        principal: principal.clone(),
        scope,
        dry_run,
        simulate: eff_simulate,
        approval_verified,
        webhook_verified,
        body: body_str.clone(),
        path_params: Vec.new<BwKv>(),
        query_params,
        headers,
        cookies,
        step,
        effect_results,
    }
    let scratch: [u8; 32768] = [0u8; 32768]
    let n = bw_dispatch_matched(route_idx, scope, dry_run, eff_simulate, approval_verified, remaining_budget, path_str, mut ctx, mut scratch)
    if n < 16i32 {
        return BwInternalResult {
            resp: bw_json(500u16, "{\\"error\\":\\"Internal MCP dispatch overflow\\"}"),
            budget_spent: 1u32,
            idempotent_ok: false,
            simulated: false,
            contract_rollback: false,
        }
    }
    let status = bw_get_u16_le(scratch, 0u64).to_u16()
    let spent = bw_get_u32_le(scratch, 8u64)
    let blen = bw_get_u32_le(scratch, 12u64).to_u64()
    let resp_body = std.text.from_utf8_lossy(scratch[16u64..(16u64 + blen)])
    let idem_ok = !eff_simulate && status >= 200u16 && status < 300u16 && ((scratch[3u64] & 8u8) != 0u8)
    let sim_ok = (scratch[3u64] & 16u8) != 0u8
    let rollback_ok = (scratch[3u64] & 32u8) != 0u8
    BwInternalResult {
        resp: BwResp {
            status,
            content_type_code: scratch[2u64],
            body: resp_body,
            cache_code: 1u8,
            self_healing: (scratch[3u64] & 1u8) != 0u8,
        },
        budget_spent: spent,
        idempotent_ok: idem_ok,
        simulated: sim_ok,
        contract_rollback: rollback_ok,
    }
}

priv fn bw_handle_mcp(
    scope: BwScope,
    outer_dry_run: bool,
    outer_simulate: bool,
    approval_verified: bool,
    webhook_verified: bool,
    remaining_budget: u32,
    principal: str,
    body_str: str,
    outer_q: Vec<BwKv>,
    outer_h: Vec<BwKv>,
    outer_c: Vec<BwKv>,
    step: u8,
    effect_results: Vec<str>,
    mut out: [u8],
) -> i32 {
    let parsed: Result<std.json.Value, std.json.Bad> = try std.json.Value.parse(body_str)
    match parsed {
        .Err(bad) => {
            let msg = bw_json_escape(bad.format())
            let err = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":null,\\"error\\":{\\"code\\":-32700,\\"message\\":\\"Parse error: \${msg}\\"}}"
            return bw_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 1u32, err)
        }
        .Ok(val) => {
            if !val.is_object() {
                return bw_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 0u32, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":null,\\"error\\":{\\"code\\":-32600,\\"message\\":\\"Invalid Request\\"}}")
            }
            let ver = bw_json_obj_str(val, "jsonrpc") ?? ""
            let rpc_method = bw_json_obj_str(val, "method") ?? ""
            if ver != "2.0" || rpc_method.trim().is_empty() {
                return bw_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 0u32, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":null,\\"error\\":{\\"code\\":-32600,\\"message\\":\\"Require jsonrpc=2.0 and non-empty method\\"}}")
            }

            let is_notif = val.get_view("id") is .None
            let id_json: str = "null"
            if val.get_view("id") is .Some(idv) {
                if idv.as_str() is .Some(s) {
                    id_json = "\\"\${bw_json_escape(s)}\\""
                } else if idv.as_i64() is .Some(n) {
                    id_json = "\${n}"
                } else if idv.is_null() {
                    id_json = "null"
                } else {
                    return bw_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 0u32, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":null,\\"error\\":{\\"code\\":-32600,\\"message\\":\\"Invalid id type\\"}}")
                }
            }

            if is_notif && rpc_method != "tools/call" {
                return bw_write_resp(mut out, 202u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 0u32, "")
            }

            if rpc_method == "initialize" {
                let b = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"result\\":{\\"protocolVersion\\":\\"2025-03-26\\",\\"serverInfo\\":{\\"name\\":\\"${escapeBloodStr(spec.name)}\\",\\"version\\":\\"${escapeBloodStr(spec.version)}\\"},\\"capabilities\\":{\\"tools\\":{\\"listChanged\\":false},\\"resources\\":{\\"subscribe\\":false}}}}"
                return bw_write_resp(mut out, 200u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 1u32, b)
            }
            if rpc_method == "tools/list" {
                let b = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"result\\":\${build_mcp_manifest_json()}}"
                return bw_write_resp(mut out, 200u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 1u32, b)
            }
            if rpc_method == "resources/list" {
                let b = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"result\\":{\\"resources\\":[{\\"uri\\":\\"bloodworker://openapi\\",\\"name\\":\\"OpenAPI 3.1\\",\\"mimeType\\":\\"application/json\\"},{\\"uri\\":\\"bloodworker://llms\\",\\"name\\":\\"LLMs Manifest\\",\\"mimeType\\":\\"text/markdown\\"}]}}"
                return bw_write_resp(mut out, 200u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 1u32, b)
            }
            if rpc_method == "resources/read" {
                let uri: str = ""
                if val.get_view("params") is .Some(pv) {
                    if !pv.is_object() {
                        return bw_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 0u32, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"error\\":{\\"code\\":-32602,\\"message\\":\\"Invalid params: must be object\\"}}")
                    }
                    if pv.get_view("uri") is .Some(uv) {
                        if uv.as_str() is .Some(s) { uri = s }
                    }
                }
                if uri == "bloodworker://openapi" {
                    let b = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"result\\":{\\"contents\\":[{\\"uri\\":\\"bloodworker://openapi\\",\\"mimeType\\":\\"application/json\\",\\"text\\":\\"\${bw_json_escape(build_openapi_json())}\\"}]}}"
                    return bw_write_resp(mut out, 200u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 1u32, b)
                }
                if uri == "bloodworker://llms" {
                    let b = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"result\\":{\\"contents\\":[{\\"uri\\":\\"bloodworker://llms\\",\\"mimeType\\":\\"text/markdown\\",\\"text\\":\\"\${bw_json_escape(build_llms_txt())}\\"}]}}"
                    return bw_write_resp(mut out, 200u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 1u32, b)
                }
                let err = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"error\\":{\\"code\\":-32602,\\"message\\":\\"Unknown resource uri '\${bw_json_escape(uri)}'; available: bloodworker://openapi, bloodworker://llms\\"}}"
                return bw_write_resp(mut out, 200u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 1u32, err)
            }
            if rpc_method == "tools/call" {
                let tool_name: str = ""
                let args_val: std.json.Value = .Null
                let args_json: str = "{}"
                let inner_dry = false
                if val.get_view("params") is .Some(pv) {
                    if !pv.is_object() {
                        if is_notif {
                            return bw_write_resp(mut out, 202u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 0u32, "")
                        }
                        return bw_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 0u32, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"error\\":{\\"code\\":-32602,\\"message\\":\\"Invalid params: must be object\\"}}")
                    }
                    if pv.get_view("name") is .Some(nv) {
                        if nv.as_str() is .Some(s) { tool_name = s }
                    }
                    if pv.get_view("dry_run") is .Some(dv) {
                        if dv.as_bool() is .Some(b) { inner_dry = b }
                    }
                    if pv.get_view("arguments") is .Some(av) {
                        if !av.is_object() {
                            if is_notif {
                                return bw_write_resp(mut out, 202u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 0u32, "")
                            }
                            return bw_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 0u32, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"error\\":{\\"code\\":-32602,\\"message\\":\\"Invalid arguments: must be object\\"}}")
                        }
                        args_val = av.to_owned()
                        args_json = av.encode()
                    }
                }
                let call_dry_run = outer_dry_run || inner_dry
                let call_simulate = outer_simulate && !call_dry_run
                let inner_res = bw_dispatch_mcp_tool(tool_name, args_val, args_json, scope, call_dry_run, call_simulate, approval_verified, webhook_verified, remaining_budget, principal, outer_q, outer_h, outer_c, step, effect_results)
                let inner_resp = inner_res.resp
                if inner_resp.content_type_code == 250u8 {
                    return bw_write_resp(mut out, 200u16, 250u8, 0u8, 65535u16, 0u8, 1u8, 0u32, inner_resp.body)
                }
                let out_flags: u8 = (if call_dry_run { 2u8 } else { 0u8 }) | (if inner_res.idempotent_ok { 8u8 } else { 0u8 }) | (if inner_res.simulated { 16u8 } else { 0u8 }) | (if inner_res.contract_rollback { 32u8 } else { 0u8 })
                if is_notif {
                    return bw_write_resp(mut out, 202u16, 0u8, out_flags, 65535u16, 0u8, 1u8, inner_res.budget_spent, "")
                }
                let is_err = inner_resp.status >= 400u16
                let wrapped = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"result\\":{\\"isError\\":\${is_err},\\"status\\":\${inner_resp.status},\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"\${bw_json_escape(inner_resp.body)}\\"}]}}"
                return bw_write_resp(mut out, 200u16, 0u8, out_flags, 65535u16, 0u8, 1u8, inner_res.budget_spent, wrapped)
            }
            let err = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"error\\":{\\"code\\":-32601,\\"message\\":\\"Unsupported MCP method '\${bw_json_escape(rpc_method)}'\\"}}"
            bw_write_resp(mut out, 200u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 1u32, err)
        }
    }
}

priv fn bw_dispatch_mcp_tool(
    tool_name: str,
    args_val: std.json.Value,
    args_json: str,
    scope: BwScope,
    call_dry_run: bool,
    call_simulate: bool,
    approval_verified: bool,
    webhook_verified: bool,
    remaining_budget: u32,
    principal: str,
    outer_q: Vec<BwKv>,
    outer_h: Vec<BwKv>,
    outer_c: Vec<BwKv>,
    step: u8,
    effect_results: Vec<str>,
) -> BwInternalResult {
${mcpToolArms}
    BwInternalResult {
        resp: bw_json(404u16, "{\\"error\\":\\"Unknown MCP tool '\${bw_json_escape(tool_name)}'. Call tools/list for exact tool names.\\"}"),
        budget_spent: 1u32,
        idempotent_ok: false,
        simulated: false,
        contract_rollback: false,
    }
}

priv fn bw_dispatch_matched(
    route_idx: i32,
    scope: BwScope,
    dry_run: bool,
    simulate: bool,
    approval_verified: bool,
    remaining_budget: u32,
    path_str: str,
    mut ctx: BwCtx,
    mut out: [u8],
) -> i32 {
    let eff_simulate = simulate && !dry_run
${dispatchArms}
    bw_write_resp(mut out, 500u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 0u32, "{\\"error\\":\\"Unhandled route index\\"}")
}

priv fn bw_handle_not_found(method_code: u8, path_str: str, mut out: [u8]) -> i32 {
    let table: [(str, str); ${spec.routes.length}] = [
${routePatternEntries}
    ]
    let pb: [u8] = path_str
    // Check 405 Method Not Allowed first
    let allowed = std.bytes.Bytes.with_capacity(32u64)
    let seen_methods: Vec<str> = Vec.new<str>()
    let i: u64 = 0u64
    while i < table.len() {
        let pat_b: [u8] = table[i].1
        if bw_match_pattern_zero_alloc(pat_b, pb) {
            let dup = false
            let si: u64 = 0u64
            while si < seen_methods.len() {
                if seen_methods[si] == table[i].0 {
                    dup = true
                    break
                }
                si = si + 1u64
            }
            if !dup {
                seen_methods.push(table[i].0.clone())
                if allowed.len() > 0u64 { allowed.push_str(", ") }
                allowed.push_str(table[i].0)
            }
        }
        i = i + 1u64
    }
    if allowed.len() > 0u64 {
        let allow_s = std.text.from_utf8_lossy(allowed.view_of())
        let m_s = bw_method_str(method_code)
        let body = "{\\"error\\":\\"Method not allowed\\",\\"code\\":\\"METHOD_NOT_ALLOWED\\",\\"route\\":\\"\${bw_json_escape(path_str)}\\",\\"allow\\":\\"\${bw_json_escape(allow_s)}\\",\\"headers\\":{\\"Allow\\":\\"\${bw_json_escape(allow_s)}\\"},\\"issues\\":[{\\"field\\":\\"method\\",\\"code\\":\\"method_not_allowed\\",\\"message\\":\\"Method \${m_s} not allowed; use \${allow_s}\\"}],\\"repair_patch\\":\\"{\\\\\\"allow\\\\\\":\\\\\\"\${bw_json_escape(allow_s)}\\\\\\"}\\",\\"docs_url\\":\\"/llms.txt\\"}"
        return bw_write_resp(mut out, 405u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 1u32, body)
    }

    // Damerau-Levenshtein typo-healing 404
    let best_dist: u64 = 4u64
    let best_method: str = ""
    let best_pat: str = ""
    let j: u64 = 0u64
    while j < table.len() {
        if std.text.damerau_levenshtein(path_str, table[j].1, 3u64) is .Some(d) {
            if d < best_dist {
                best_dist = d
                best_method = table[j].0.clone()
                best_pat = table[j].1.clone()
            }
        }
        j = j + 1u64
    }
    let repair = if !best_pat.is_empty() {
        "{\\\\\\"method\\\\\\":\\\\\\"\${best_method}\\\\\\",\\\\\\"path\\\\\\":\\\\\\"\${bw_json_escape(best_pat)}\\\\\\"}"
    } else {
        "{\\\\\\"discovery\\\\\\":\\\\\\"GET /llms.txt\\\\\\"}"
    }
    let body = "{\\"error\\":\\"Route not found\\",\\"code\\":\\"ROUTE_NOT_FOUND\\",\\"route\\":\\"\${bw_json_escape(path_str)}\\",\\"repair_patch\\":\\"\${repair}\\",\\"docs_url\\":\\"/llms.txt\\"}"
    bw_write_resp(mut out, 404u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 1u32, body)
}

/// Plain Blood request dispatcher shared by bw_exec and generated tests.
pub fn bw_exec_inner(in_buf: [u8], mut out: [u8]) -> i32 {
    if in_buf.len() < 24u64 || out.len() < 32u64 {
        return -1i32
    }
    let method_code = in_buf[0u64]
    let scope = bw_scope_from_code(in_buf[1u64])
    let flags = in_buf[2u64]
    let step = in_buf[3u64]
    let dry_run = (flags & 1u8) != 0u8
    let approval_verified = (flags & 2u8) != 0u8
    let webhook_verified = (flags & 4u8) != 0u8
    let simulate = (flags & 8u8) != 0u8
    let eff_simulate = simulate && !dry_run
    let remaining_budget = bw_get_u32_le(in_buf, 4u64)

    let path_len = bw_get_u16_le(in_buf, 8u64)
    let query_len = bw_get_u16_le(in_buf, 10u64)
    let headers_len = bw_get_u16_le(in_buf, 12u64)
    let cookies_len = bw_get_u16_le(in_buf, 14u64)
    let principal_len = bw_get_u32_le(in_buf, 16u64).to_u64()
    let body_len = bw_get_u32_le(in_buf, 20u64).to_u64()

    let p_s: u64 = 24u64
    let q_s = p_s + path_len
    let h_s = q_s + query_len
    let c_s = h_s + headers_len
    let pr_s = c_s + cookies_len
    let b_s = pr_s + principal_len
    let e_s = b_s + body_len
    if e_s > in_buf.len() {
        return -1i32
    }

    let path_slice = in_buf[p_s..q_s]
    let path_str = std.text.from_utf8_lossy(path_slice)
    let principal = std.text.from_utf8_lossy(in_buf[pr_s..b_s])
    let body_str = std.text.from_utf8_lossy(in_buf[b_s..e_s])

    let q_vec: Vec<BwKv> = Vec.new<BwKv>()
    if query_len > 0u64 { bw_decode_pairs(in_buf[q_s..h_s], mut q_vec) }
    let h_vec: Vec<BwKv> = Vec.new<BwKv>()
    if headers_len > 0u64 { bw_decode_pairs(in_buf[h_s..c_s], mut h_vec) }
    let c_vec: Vec<BwKv> = Vec.new<BwKv>()
    if cookies_len > 0u64 { bw_decode_pairs(in_buf[c_s..pr_s], mut c_vec) }
    let eff_vec: Vec<str> = Vec.new<str>()
    if step > 0u8 && e_s + 2u64 <= in_buf.len() {
        bw_decode_effect_results(in_buf[e_s..in_buf.len()], mut eff_vec)
    }

    // Built-in MCP JSON-RPC 2.0 endpoint (propagates outer query, headers & cookies into tool handlers)
    if method_code == 1u8 && path_slice.len() == 4u64 && bw_bytes_eq_at(path_slice, 0u64, "/mcp") {
        return bw_handle_mcp(scope, dry_run, eff_simulate, approval_verified, webhook_verified, remaining_budget, principal, body_str, q_vec, h_vec, c_vec, step, eff_vec, mut out)
    }

    let route_idx = match_route_fast_zero_alloc(method_code, path_slice)
    if route_idx < 0i32 {
        return bw_handle_not_found(method_code, path_str, mut out)
    }

    let ctx = BwCtx {
        method: bw_method_str(method_code),
        path: path_str.clone(),
        principal,
        scope,
        dry_run,
        simulate: eff_simulate,
        approval_verified,
        webhook_verified,
        body: body_str,
        path_params: Vec.new<BwKv>(),
        query_params: q_vec,
        headers: h_vec,
        cookies: c_vec,
        step,
        effect_results: eff_vec,
    }
    bw_dispatch_matched(route_idx, scope, dry_run, eff_simulate, approval_verified, remaining_budget, path_str, mut ctx, mut out)
}

/// Primary Binary Wire ABI entrypoint for the printed service.
@export("bw_exec")
pub fn bw_exec(in_buf: [u8], mut out: [u8]) -> i32 {
    bw_exec_inner(in_buf, mut out)
}

@export("bw_route_meta")
pub fn bw_route_meta(method_code: u8, path: [u8]) -> i32 {
    let idx = match_route_fast_zero_alloc(method_code, path)
    if idx < 0i32 {
        return -1i32
    }
${routeMetaArms}
    -1i32
}

@export("bw_openapi")
pub fn bw_openapi(mut out: [u8]) -> i32 {
    bw_write_str_raw(build_openapi_json(), mut out)
}

@export("bw_llms_txt")
pub fn bw_llms_txt(mut out: [u8]) -> i32 {
    bw_write_str_raw(build_llms_txt(), mut out)
}

@export("bw_agent_card")
pub fn bw_agent_card(mut out: [u8]) -> i32 {
    bw_write_str_raw(build_agent_card_json(), mut out)
}

@export("bw_mcp_manifest")
pub fn bw_mcp_manifest(mut out: [u8]) -> i32 {
    bw_write_str_raw(build_mcp_manifest_json(), mut out)
}

@export("bw_route_match_bench")
pub fn bw_route_match_bench(method_code: u8, path: [u8]) -> i32 {
    match_route_fast_zero_alloc(method_code, path)
}

@export("bw_bench_router_batch")
pub fn bw_bench_router_batch(method_code: u8, path: [u8], iters: u32) -> i32 {
    let acc: i32 = 0i32
    let i: u32 = 0u32
    while i < iters {
        acc = match_route_fast_zero_alloc(method_code, path)
        i = i + 1u32
    }
    acc
}
${generateOptionalRuntimeExports(spec, opts)}
`;
}

function generateOptionalRuntimeExports(spec, opts = {}) {
  const feat = getSpecFeatures(spec, opts);
  const parts = [
    `
@export("bw_docs_html")
pub fn bw_docs_html(in_frame: [u8], mut out: [u8]) -> i32 {
    render_docs_html(in_frame, mut out)
}`,
  ];
  if (feat.needsShard) {
    parts.push(`
@export("bw_shard_route_check")
pub fn bw_shard_route_check(req_bytes: [u8], mut out: [u8]) -> i32 {
    eval_shard_route_check(req_bytes, mut out)
}

@export("bw_mutate_eval")
pub fn bw_mutate_eval(req_bytes: [u8], mut out: [u8]) -> i32 {
    let decoded: Result<MutationEvalInput, std.json.Bad> = try std.json.decode_bytes<MutationEvalInput>(req_bytes)
    match decoded {
        .Err(bad) => {
            let inner = "{\\"error\\":\\"Invalid MutationEvalInput\\",\\"code\\":\\"JSON_DECODE_ERROR\\",\\"detail\\":\\"\${bw_json_escape(bad.format())}\\"}"
            bw_write_str_to_buf("{\\"ok\\":false,\\"status\\":422,\\"code\\":\\"JSON_DECODE_ERROR\\",\\"mode\\":\\"unknown\\",\\"error_body_json\\":\\"\${bw_json_escape(inner)}\\"}", mut out)
        }
        .Ok(input) => bw_write_str_to_buf(std.json.encode(eval_mutation(input)), mut out)
    }
}

@export("bw_mutate_undo")
pub fn bw_mutate_undo(req_bytes: [u8], mut out: [u8]) -> i32 {
    let decoded: Result<MutationUndoInput, std.json.Bad> = try std.json.decode_bytes<MutationUndoInput>(req_bytes)
    match decoded {
        .Err(bad) => {
            let inner = "{\\"error\\":\\"Invalid MutationUndoInput\\",\\"code\\":\\"JSON_DECODE_ERROR\\",\\"detail\\":\\"\${bw_json_escape(bad.format())}\\"}"
            bw_write_str_to_buf("{\\"ok\\":false,\\"status\\":422,\\"code\\":\\"JSON_DECODE_ERROR\\",\\"mode\\":\\"undo\\",\\"error_body_json\\":\\"\${bw_json_escape(inner)}\\"}", mut out)
        }
        .Ok(input) => bw_write_str_to_buf(std.json.encode(eval_mutation_undo(input)), mut out)
    }
}

@export("bw_shard_mutate_plan")
pub fn bw_shard_mutate_plan(req_bytes: [u8], mut out: [u8]) -> i32 {
    let decoded: Result<ShardMutatePlanInput, std.json.Bad> = try std.json.decode_bytes<ShardMutatePlanInput>(req_bytes)
    match decoded {
        .Err(bad) => {
            let inner = "{\\"error\\":\\"Invalid ShardMutatePlanInput\\",\\"code\\":\\"JSON_DECODE_ERROR\\",\\"detail\\":\\"\${bw_json_escape(bad.format())}\\"}"
            bw_write_str_to_buf("{\\"ok\\":false,\\"status\\":422,\\"code\\":\\"JSON_DECODE_ERROR\\",\\"error_body_json\\":\\"\${bw_json_escape(inner)}\\"}", mut out)
        }
        .Ok(input) => bw_write_str_to_buf(std.json.encode(eval_shard_mutate_plan(input)), mut out)
    }
}

@export("bw_shard_commit_plan")
pub fn bw_shard_commit_plan(req_bytes: [u8], mut out: [u8]) -> i32 {
    let decoded: Result<StageCommitPlanInput, std.json.Bad> = try std.json.decode_bytes<StageCommitPlanInput>(req_bytes)
    match decoded {
        .Err(bad) => {
            let inner = "{\\"error\\":\\"Invalid StageCommitPlanInput\\",\\"code\\":\\"JSON_DECODE_ERROR\\",\\"detail\\":\\"\${bw_json_escape(bad.format())}\\"}"
            bw_write_str_to_buf("{\\"ok\\":false,\\"status\\":422,\\"code\\":\\"JSON_DECODE_ERROR\\",\\"error_body_json\\":\\"\${bw_json_escape(inner)}\\"}", mut out)
        }
        .Ok(input) => bw_write_str_to_buf(std.json.encode(eval_stage_commit_plan(input)), mut out)
    }
}

@export("bw_shard_abort_plan")
pub fn bw_shard_abort_plan(req_bytes: [u8], mut out: [u8]) -> i32 {
    let decoded: Result<StageAbortPlanInput, std.json.Bad> = try std.json.decode_bytes<StageAbortPlanInput>(req_bytes)
    match decoded {
        .Err(bad) => {
            let inner = "{\\"error\\":\\"Invalid StageAbortPlanInput\\",\\"code\\":\\"JSON_DECODE_ERROR\\",\\"detail\\":\\"\${bw_json_escape(bad.format())}\\"}"
            bw_write_str_to_buf("{\\"ok\\":false,\\"status\\":422,\\"code\\":\\"JSON_DECODE_ERROR\\",\\"error_body_json\\":\\"\${bw_json_escape(inner)}\\"}", mut out)
        }
        .Ok(input) => bw_write_str_to_buf(std.json.encode(eval_stage_abort_plan(input)), mut out)
    }
}

@export("bw_shard_undo_plan")
pub fn bw_shard_undo_plan(req_bytes: [u8], mut out: [u8]) -> i32 {
    let decoded: Result<UndoPlanInput, std.json.Bad> = try std.json.decode_bytes<UndoPlanInput>(req_bytes)
    match decoded {
        .Err(bad) => {
            let inner = "{\\"error\\":\\"Invalid UndoPlanInput\\",\\"code\\":\\"JSON_DECODE_ERROR\\",\\"detail\\":\\"\${bw_json_escape(bad.format())}\\"}"
            bw_write_str_to_buf("{\\"ok\\":false,\\"status\\":422,\\"code\\":\\"JSON_DECODE_ERROR\\",\\"error_body_json\\":\\"\${bw_json_escape(inner)}\\"}", mut out)
        }
        .Ok(input) => bw_write_str_to_buf(std.json.encode(eval_shard_undo_plan(input)), mut out)
    }
}

@export("bw_outbox_policy")
pub fn bw_outbox_policy(req_bytes: [u8], mut out: [u8]) -> i32 {
    let decoded: Result<OutboxPolicyInput, std.json.Bad> = try std.json.decode_bytes<OutboxPolicyInput>(req_bytes)
    match decoded {
        .Err(bad) => bw_write_str_to_buf("{\\"action\\":\\"fail\\",\\"code\\":\\"JSON_DECODE_ERROR\\",\\"detail\\":\\"\${bw_json_escape(bad.format())}\\"}", mut out)
        .Ok(input) => bw_write_str_to_buf(std.json.encode(eval_outbox_policy(input)), mut out)
    }
}

@export("bw_upcast_entity")
pub fn bw_upcast_entity(req_bytes: [u8], mut out: [u8]) -> i32 {
    let decoded: Result<EntityUpcastInput, std.json.Bad> = try std.json.decode_bytes<EntityUpcastInput>(req_bytes)
    match decoded {
        .Err(bad) => bw_write_str_to_buf("{\\"upcasted\\":false,\\"code\\":\\"JSON_DECODE_ERROR\\",\\"detail\\":\\"\${bw_json_escape(bad.format())}\\"}", mut out)
        .Ok(input) => bw_write_str_to_buf(std.json.encode(eval_entity_upcast(input)), mut out)
    }
}`);
  }
  if (feat.needsCapAbi) {
    parts.push(`
@export("bw_cap_step")
pub fn bw_cap_step(in_frame: [u8], mut out: [u8]) -> i32 {
    eval_cap_step(in_frame, mut out)
}

@export("bw_service_policy")
pub fn bw_service_policy(in_frame: [u8], mut out: [u8]) -> i32 {
    eval_service_policy(in_frame, mut out)
}`);
  }
  if (feat.needsFabricPolicy) {
    parts.push(`
@export("bw_fabric_policy")
pub fn bw_fabric_policy(in_frame: [u8], mut out: [u8]) -> i32 {
    eval_fabric_policy(in_frame, mut out)
}`);
  }
  if (feat.needsHttpGuard) {
    parts.push(`
@export("bw_http_guard")
pub fn bw_http_guard(in_frame: [u8], mut out: [u8]) -> i32 {
    eval_http_guard(in_frame, mut out)
}`);
  }
  if (feat.needsOauth) {
    parts.push(`
@export("bw_oauth_policy")
pub fn bw_oauth_policy(in_frame: [u8], mut out: [u8]) -> i32 {
    eval_oauth_policy(in_frame, mut out)
}`);
  }
  if (feat.needsRpc) {
    parts.push(`
@export("bw_rpc_policy")
pub fn bw_rpc_policy(in_frame: [u8], mut out: [u8]) -> i32 {
    eval_rpc_policy(in_frame, mut out)
}`);
  }
  return parts.join("\n");
}

function buildValidBloodPayloadExpr(rules) {
  const parts = [];
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    const fEsc = escapeBloodStr(r.field);
    if (r.kind === "str") {
      const targetLen = Math.max(1, Math.min(r.min + 1, r.max, 12));
      const base = "a".repeat(Math.max(0, targetLen - 1));
      parts.push(`\\"${fEsc}\\":\\"${base}\${(t.pick(9u64) + 1u64)}\\"`);
    } else if (r.kind === "int") {
      const span = Math.max(1, Math.min(r.max - r.min + 1, 1000));
      parts.push(`\\"${fEsc}\\":\${(${r.min}i64 + t.pick(${span}u64).to_i64())}`);
    } else if (r.kind === "enum") {
      const vEsc = escapeBloodStr(r.values[0]);
      parts.push(`\\"${fEsc}\\":\\"${vEsc}\\"`);
    } else if (r.kind === "bool") {
      parts.push(`\\"${fEsc}\\":\${(t.pick(2u64) == 0u64)}`);
    } else if (r.kind === "array") {
      parts.push(`\\"${fEsc}\\":[\\"v1\\"]`);
    } else if (r.kind === "f64") {
      parts.push(`\\"${fEsc}\\":1.5`);
    } else if (r.kind === "json") {
      parts.push(`\\"${fEsc}\\":{\\"k\\":\\"v\\"}`);
    }
  }
  return `"{${parts.join(",")}}"`;
}

function buildInvalidBloodPayloadExpr(rules) {
  // Produce a guaranteed-invalid payload for the first rule (out-of-range or wrong type)
  const r = rules[0];
  const fEsc = escapeBloodStr(r.field);
  if (r.kind === "int") {
    const bad = r.max < 9007199254740000 ? `${r.max + 1}i64` : `${r.min - 1}i64`;
    return `"{\\"${fEsc}\\":\${(${bad})}}"`;
  }
  if (r.kind === "str") {
    if (r.min > 0) {
      return `"{\\"${fEsc}\\":\\"\\"}"`;
    }
    return `"{\\"${fEsc}\\":12345}"`;
  }
  if (r.kind === "enum") {
    return `"{\\"${fEsc}\\":\\"__invalid_enum_zzz__\\"}"`;
  }
  if (r.kind === "bool") {
    return `"{\\"${fEsc}\\":\\"not_a_bool\\"}"`;
  }
  if (r.kind === "array") {
    return `"{\\"${fEsc}\\":\\"not_an_array\\"}"`;
  }
  if (r.kind === "f64") {
    return `"{\\"${fEsc}\\":\\"not_a_number\\"}"`;
  }
  return `"{\\"${fEsc}\\":123}"`;
}

export function generateTestsAndMainBlood(spec) {
  const feat = getSpecFeatures(spec);
  const sampleSegForParam = (route, paramName, fallback) => {
    const ex = (route.extracts || []).find((e) => e.kind === "path" && e.name === paramName);
    if (ex?.example) return `/${ex.example}`;
    if (ex?.pattern === "uuid") return "/550e8400-e29b-41d4-a716-446655440000";
    if (ex?.pattern === "int") return "/42";
    if (ex?.pattern === "alnum") return "/sample42";
    if (ex?.pattern === "slug") return "/sample-42";
    if (ex?.pattern === "safe_key") return "/sample-42";
    return fallback;
  };
  const buildSamplePathForRoute = (route, fallback) =>
    route.segments
      .map((s) => (s.kind === "literal" ? `/${s.value}` : sampleSegForParam(route, s.name, fallback)))
      .join("") || "/";

  const firstRoute = spec.routes[0];
  const firstMethod = METHOD_CODES[firstRoute.method];
  const samplePath = buildSamplePathForRoute(firstRoute, "/sample_42");
  const sampleEsc = escapeBloodStr(samplePath);

  const routeAssertions = spec.routes
    .map((r, idx) => {
      const m = METHOD_CODES[r.method];
      const sp = buildSamplePathForRoute(r, "/id_123");
      return `    assert match_route_fast_zero_alloc(${m}u8, "${escapeBloodStr(sp)}") == ${idx}i32`;
    })
    .join("\n");

  const traversalTests = spec.routes
    .filter((r) => r.params.length > 0)
    .map((r) => {
      const m = METHOD_CODES[r.method];
      const bad = r.segments
        .map((s) => (s.kind === "literal" ? `/${s.value}` : "/.."))
        .join("");
      return `    assert match_route_fast_zero_alloc(${m}u8, "${escapeBloodStr(bad)}") == -1i32`;
    })
    .join("\n");

  // Auto-generated verify.property tests for every route with @bloodworker.validate
  const propTests = spec.routes
    .map((r, idx) => {
      if (!r.validates || r.validates.length === 0) return "";
      const isStatefulRoute =
        (r.needs && r.needs.length > 0) ||
        (r.params && r.params.length > 0) ||
        Boolean(r.mutation);
      const m = METHOD_CODES[r.method];
      const sp = escapeBloodStr(buildSamplePathForRoute(r, "/prop_id"));
      const validExpr = buildValidBloodPayloadExpr(r.validates);
      const invalidExpr = buildInvalidBloodPayloadExpr(r.validates);
      const usesTrialParam = /\bt\./.test(validExpr) || /\bt\./.test(invalidExpr);
      const closureParam = usesTrialParam ? "mut t" : "_t";
      const bodyCheck = r.sse
        ? `ok_body.len() > 0u64`
        : `ok_body.starts_with("{") || ok_body.starts_with("[")`;
      const okStatusCheck = isStatefulRoute
        ? `(ok_status < 400u16 || ok_status == 404u16 || ok_status == 409u16)`
        : `ok_status < 400u16`;
      const fuzzTarget = usesTrialParam
        ? `
test "fuzz_validate_${escapeBloodStr(r.id)}" (seed: u64, mut t: std.Tape) {
    let _s = seed
    let valid_body = ${validExpr}
    let (ok_status, ok_body) = bw_test_exec(${m}u8, 2u8, 6u8, 100u32, "${sp}", valid_body)
    let bad_body = ${invalidExpr}
    let (bad_status, err_body) = bw_test_exec(${m}u8, 2u8, 6u8, 100u32, "${sp}", bad_body)
    assert (${okStatusCheck}) && (${bodyCheck}) && bad_status == 422u16 && err_body.contains("repair_patch")
}`
        : `
test "fuzz_validate_${escapeBloodStr(r.id)}" (seed: u64, mut t: std.Tape) {
    let _s = seed
    let _draw = t.uint_span(0u64, 1u64)
    let valid_body = ${validExpr}
    let (ok_status, ok_body) = bw_test_exec(${m}u8, 2u8, 6u8, 100u32, "${sp}", valid_body)
    let bad_body = ${invalidExpr}
    let (bad_status, err_body) = bw_test_exec(${m}u8, 2u8, 6u8, 100u32, "${sp}", bad_body)
    assert (${okStatusCheck}) && (${bodyCheck}) && bad_status == 422u16 && err_body.contains("repair_patch")
}`;
      return `
test "property: auto-generated @bloodworker.validate fuzzing for ${escapeBloodStr(r.id)}" {
    verify.property(.{ name: "prop_${escapeBloodStr(r.id)}", seed: ${2026 + idx}, trials: 32 }) { ${closureParam} =>
        let valid_body = ${validExpr}
        let (ok_status, ok_body) = bw_test_exec(${m}u8, 2u8, 6u8, 100u32, "${sp}", valid_body)
        let bad_body = ${invalidExpr}
        let (bad_status, err_body) = bw_test_exec(${m}u8, 2u8, 6u8, 100u32, "${sp}", bad_body)
        ${okStatusCheck} && (${bodyCheck}) && bad_status == 422u16 && err_body.contains("repair_patch")
    }
}${fuzzTarget}`;
    })
    .filter(Boolean)
    .join("\n");

  // Auto-generated example safety-tier matrix tests for routes with @bloodworker.example
  const exampleChecks = spec.routes
    .map((r) => {
      if (!r.exampleJson) return "";
      const isStatefulRoute =
        (r.needs && r.needs.length > 0) ||
        (r.params && r.params.length > 0) ||
        Boolean(r.mutation);
      const m = METHOD_CODES[r.method];
      const sp = escapeBloodStr(buildSamplePathForRoute(r, "/ex_1"));
      const exEsc = escapeBloodStr(r.exampleJson);
      const lines = [];
      // 1. Admin + approval + webhook verified -> succeeds (< 400; or 404/409 for stateful routes)
      lines.push(`    let (st_admin_${r.id}, _) = bw_test_exec(${m}u8, 2u8, 6u8, 100u32, "${sp}", "${exEsc}")`);
      if (isStatefulRoute) {
        lines.push(`    assert st_admin_${r.id} < 400u16 || st_admin_${r.id} == 404u16 || st_admin_${r.id} == 409u16`);
      } else {
        lines.push(`    assert st_admin_${r.id} < 400u16`);
      }
      // 2. dry_run=true -> succeeds (200) even for ReadOnly (or 403 DRY_RUN_WRITE_FORBIDDEN if a read_only route invokes cf.Ai/ratelimit/kv_cache_fill)
      const mayDenyDryRunCap =
        r.tier === "read_only" &&
        Array.isArray(r.needs) &&
        r.needs.some((n) => n === "cf.Ai" || n === "cf.State" || n === "cf.Kv");
      if (mayDenyDryRunCap) {
        lines.push(`    let (st_dry_${r.id}, body_dry_${r.id}) = bw_test_exec(${m}u8, 0u8, 5u8, 100u32, "${sp}", "${exEsc}")`);
        lines.push(`    assert st_dry_${r.id} == 200u16 || (st_dry_${r.id} == 403u16 && body_dry_${r.id}.contains("DRY_RUN_WRITE_FORBIDDEN"))`);
      } else {
        lines.push(`    let (st_dry_${r.id}, _) = bw_test_exec(${m}u8, 0u8, 5u8, 100u32, "${sp}", "${exEsc}")`);
        lines.push(`    assert st_dry_${r.id} == 200u16`);
      }
      // 3. Scope isolation check
      if (r.tier === "mutating") {
        lines.push(`    let (st_ro_${r.id}, _) = bw_test_exec(${m}u8, 0u8, 4u8, 100u32, "${sp}", "${exEsc}")`);
        lines.push(`    assert st_ro_${r.id} == 403u16`);
        lines.push(`    let (st_std_${r.id}, _) = bw_test_exec(${m}u8, 1u8, 4u8, 100u32, "${sp}", "${exEsc}")`);
        if (isStatefulRoute) {
          lines.push(`    assert st_std_${r.id} < 400u16 || st_std_${r.id} == 404u16 || st_std_${r.id} == 409u16`);
        } else {
          lines.push(`    assert st_std_${r.id} < 400u16`);
        }
      } else if (r.tier === "requires_approval") {
        lines.push(`    let (st_std_${r.id}, _) = bw_test_exec(${m}u8, 1u8, 4u8, 100u32, "${sp}", "${exEsc}")`);
        lines.push(`    assert st_std_${r.id} == 403u16`);
        lines.push(`    let (st_noap_${r.id}, _) = bw_test_exec(${m}u8, 2u8, 4u8, 100u32, "${sp}", "${exEsc}")`);
        lines.push(`    assert st_noap_${r.id} == 403u16`);
      }
      // 4. Budget exhaustion check (if cost > 0)
      if (r.cost > 0) {
        lines.push(`    let (st_bud_${r.id}, _) = bw_test_exec(${m}u8, 2u8, 6u8, 0u32, "${sp}", "${exEsc}")`);
        lines.push(`    assert st_bud_${r.id} == 429u16`);
      }
      return lines.join("\n");
    })
    .filter(Boolean)
    .join("\n");

  const exampleTestBlock = exampleChecks
    ? `
test "auto-generated @bloodworker.example matrix verifies scopes, dry_run, and budget exhaustion" {
${exampleChecks}
}`
    : `
test "auto-generated smoke exec verifies first route responds cleanly" {
    let (st, _) = bw_test_exec(${firstMethod}u8, 2u8, 6u8, 100u32, "${sampleEsc}", "{}")
    assert st < 500u16
}`;

  const shardTestBlock = feat.needsShard
    ? `
test "auto-generated mutation engine eval_mutation and eval_mutation_undo roundtrip" {
    let accs: Vec<ShardAccount> = Vec.new<ShardAccount>()
    accs.push(ShardAccount { id: "a", balance_cents: 1000i64, version: 1u64 })
    accs.push(ShardAccount { id: "b", balance_cents: 200i64, version: 1u64 })
    let st = ShardState { shard_id: "test_shard", seq: 0u64, accounts: accs, entities: Vec.new<ShardEntity>() }
    let tx_op = DeltaOp {
        kind: "transfer",
        from_account: "a",
        to_account: "b",
        delta: 250i64,
        ..bw_empty_delta_op("transfer")
    }
    let committed = eval_mutation(MutationEvalInput {
        state: st,
        mode: "commit",
        principal: "admin",
        scope: "admin",
        approval_verified: true,
        route_tier: "requires_approval",
        intent_id: "auto_mut_1",
        op: tx_op,
    })
    assert committed.ok && committed.next_state.accounts[0u64].balance_cents == 750i64
    assert committed.undo_op is .Some(_)
    if committed.undo_op is .Some(uop) {
        let undone = eval_mutation_undo(MutationUndoInput {
            state: committed.next_state,
            principal: "admin",
            scope: "admin",
            approval_verified: true,
            route_tier: "requires_approval",
            orig_mutation_id: "auto_mut_1",
            undo_op: uop,
        })
        assert undone.ok && undone.next_state.accounts[0u64].balance_cents == 1000i64
    }
}`
    : "";

  const capAbiTestBlock = feat.needsCapAbi
    ? `
test "auto-generated capability ABI eval_cap_step denies writes under dry_run and ReadOnly" {
    let dry_write: [u8; 20] = [
        1u8, 0u8, 2u8, 1u8,
        63u8, 0u8, 0u8, 0u8,
        2u8, 2u8, 0u8, 0u8,
        2u8, 0u8,
        0u8, 0u8, 0u8, 0u8,
        107u8, 49u8
    ]
    let out: [u8; 256] = [0u8; 256]
    let n = eval_cap_step(dry_write, mut out)
    assert n > 0i32 && out[1u64] == 2u8

    let ro_write: [u8; 20] = [
        1u8, 0u8, 0u8, 0u8,
        63u8, 0u8, 0u8, 0u8,
        1u8, 2u8, 0u8, 0u8,
        2u8, 0u8,
        0u8, 0u8, 0u8, 0u8,
        100u8, 98u8
    ]
    let n2 = eval_cap_step(ro_write, mut out)
    assert n2 > 0i32 && out[1u64] == 2u8
}`
    : "";

  return `namespace ${spec.namespace}

// ---------------------------------------------------------------------------
// Auto-Generated Formal Verification Suite (pkg/verify, verify.breaks, @budget, verify.property)
// ---------------------------------------------------------------------------

@derive(std.Json)
priv struct BwMockEffectEntry {
    domain: u8
    opcode: u8
    binding: str
    payload: std.json.Value
}

priv fn bw_mock_effect_json(entry: BwMockEffectEntry) -> str {
    let domain = entry.domain
    let opcode = entry.opcode
    let pv = entry.payload
    if domain == 1u8 {
        let op: str = if pv.get_view("op") is .Some(opv) { opv.as_str() ?? "" } else { "" }
        let row_enc: str = ""
        if pv.get_view("row") is .Some(rv) {
            if rv.is_object() {
                let enc = rv.to_owned().encode()
                if rv.get_view("id") is .Some(idv) {
                    let id_s = idv.as_str() ?? ""
                    if !id_s.is_empty() {
                        row_enc = enc
                    } else if enc.len() > 2u64 {
                        row_enc = enc.replace("\\"id\\":\\"\\"", "\\"id\\":\\"mock_1\\"").replace("\\"id\\":null", "\\"id\\":\\"mock_1\\"")
                    }
                } else if enc.len() > 2u64 {
                    let rb: [u8] = enc
                    row_enc = "{\\"id\\":\\"mock_1\\",\${std.text.from_utf8_lossy(rb[1u64..rb.len()])}"
                }
            }
        }
        if op == "insert" || op == "upsert" {
            if !row_enc.is_empty() { return row_enc }
            return "{\\"id\\":\\"mock_1\\",\\"ok\\":true}"
        }
        if op == "get" {
            return "{\\"found\\":true,\\"row\\":{\\"id\\":\\"sample_1\\",\\"title\\":\\"mock\\",\\"status\\":\\"open\\"}}"
        }
        if op == "select" {
            return "{\\"rows\\":[{\\"id\\":\\"sample_1\\",\\"title\\":\\"mock\\",\\"status\\":\\"open\\"}],\\"count\\":1}"
        }
        if op == "update" {
            return "{\\"updated\\":true,\\"row\\":{\\"id\\":\\"sample_1\\",\\"status\\":\\"done\\"}}"
        }
        if op == "delete" {
            return "{\\"deleted\\":true,\\"id\\":\\"sample_1\\"}"
        }
        if op == "sql_exec" {
            return "{\\"ok\\":true,\\"rowsWritten\\":1,\\"changes\\":1}"
        }
        return "{\\"rows\\":[],\\"count\\":0,\\"changes\\":1}"
    }
    if domain == 2u8 {
        if opcode == 1u8 { return "{\\"found\\":false}" }
        if opcode == 2u8 { return "{\\"ok\\":true}" }
        if opcode == 3u8 { return "{\\"acquired\\":true,\\"fencing_token\\":1}" }
        if opcode == 4u8 { return "{\\"renewed\\":true,\\"fencing_token\\":1}" }
        if opcode == 5u8 { return "{\\"released\\":true}" }
        if opcode == 6u8 { return "{\\"allowed\\":true,\\"remaining\\":9}" }
        return "{\\"ok\\":true}"
    }
    if domain == 3u8 {
        return "{\\"ok\\":true,\\"room_id\\":\\"lobby\\",\\"seq\\":1,\\"event_id\\":\\"evt_mock_1\\"}"
    }
    if domain == 4u8 {
        if opcode == 1u8 { return "{\\"key\\":\\"mock\\",\\"found\\":true,\\"value\\":\\"mock_val\\"}" }
        if opcode == 4u8 { return "{\\"ok\\":true,\\"cached\\":true}" }
        return "{\\"ok\\":true}"
    }
    if domain == 5u8 {
        if opcode == 1u8 {
            let enc: str = if pv.get_view("encoding") is .Some(ev) { ev.as_str() ?? "" } else { "" }
            if enc == "base64" {
                return "{\\"key\\":\\"mock\\",\\"found\\":true,\\"body_base64\\":\\"AA==\\",\\"content_type\\":\\"application/octet-stream\\",\\"size\\":1,\\"sha256\\":\\"6e340b9cffb37a989ca544e6bb780a2c78901d3fb33738768511a30617afa01d\\"}"
            }
            return "{\\"key\\":\\"mock\\",\\"found\\":true,\\"body\\":\\"mock_blob\\",\\"size\\":9}"
        }
        if opcode == 2u8 {
            return "{\\"ok\\":true,\\"key\\":\\"mock\\",\\"size\\":9,\\"sha256\\":\\"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\\"}"
        }
        if opcode == 4u8 {
            return "{\\"ok\\":true,\\"url\\":\\"https://00000000000000000000000000000000.r2.cloudflarestorage.com/mock/mock?X-Amz-Algorithm=AWS4-HMAC-SHA256\\",\\"method\\":\\"GET\\",\\"bucket\\":\\"mock\\",\\"key\\":\\"mock\\",\\"expires_in\\":900,\\"expires_at\\":\\"2026-01-01T00:15:00.000Z\\"}"
        }
        if opcode == 5u8 {
            return "{\\"ok\\":true,\\"url\\":\\"https://00000000000000000000000000000000.r2.cloudflarestorage.com/mock/mock?X-Amz-Algorithm=AWS4-HMAC-SHA256\\",\\"method\\":\\"PUT\\",\\"bucket\\":\\"mock\\",\\"key\\":\\"mock\\",\\"expires_in\\":900,\\"expires_at\\":\\"2026-01-01T00:15:00.000Z\\"}"
        }
        if opcode == 6u8 {
            return "{\\"key\\":\\"mock\\",\\"found\\":true,\\"size\\":16,\\"offset\\":0,\\"length\\":16,\\"bytes_read\\":16,\\"content_type\\":\\"audio/wav\\",\\"etag\\":\\"mock-etag\\",\\"hex\\":\\"524946462400000057415645666d7420\\",\\"base64\\":\\"UklGRiQAAABXQVZFZm10IA==\\"}"
        }
        if opcode == 7u8 {
            return "{\\"prefix\\":\\"\\",\\"objects\\":[{\\"key\\":\\"mock\\",\\"size\\":16,\\"etag\\":\\"mock-etag\\",\\"uploaded\\":\\"2026-01-01T00:00:00.000Z\\"}],\\"truncated\\":false,\\"cursor\\":null,\\"count\\":1}"
        }
        if opcode == 8u8 {
            return "{\\"ok\\":true,\\"deleted_count\\":1,\\"keys\\":[\\"mock\\"]}"
        }
        if opcode == 9u8 {
            return "{\\"ok\\":true,\\"prefix\\":\\"mock/\\",\\"deleted_count\\":1,\\"truncated\\":false,\\"cursor\\":null}"
        }
        return "{\\"ok\\":true,\\"key\\":\\"mock\\"}"
    }
    if domain == 6u8 { return "{\\"queued\\":true}" }
    if domain == 7u8 { return "{\\"ok\\":true,\\"response\\":\\"mock_ai_answer\\"}" }
    if domain == 8u8 {
        if opcode == 1u8 { return "{\\"matches\\":[{\\"id\\":\\"doc_1\\",\\"score\\":0.98}],\\"count\\":1}" }
        return "{\\"ok\\":true,\\"upserted\\":1}"
    }
    if domain == 9u8 { return "{\\"ok\\":true,\\"status\\":200,\\"data\\":{}}" }
    if domain == 10u8 {
        let op: str = if pv.get_view("op") is .Some(opv) { opv.as_str() ?? "" } else { "" }
        if op == "sha256" || op == "sha256_b64" {
            return "{\\"sha256\\":\\"e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\\",\\"size\\":0}"
        }
        if op == "uuid" {
            return "{\\"uuid\\":\\"00000000-0000-4000-8000-000000000001\\"}"
        }
        if op == "now_iso" {
            return "{\\"now_iso\\":\\"2026-01-01T00:00:00.000Z\\",\\"now_ms\\":1767225600000}"
        }
        if op == "scratch_set" {
            return "{\\"ok\\":true}"
        }
        return "{\\"ok\\":true}"
    }
    if domain == 11u8 {
        if opcode == 1u8 { return "{\\"ok\\":true,\\"id\\":\\"wf_mock_1\\",\\"status\\":\\"queued\\"}" }
        if opcode == 2u8 { return "{\\"ok\\":true,\\"id\\":\\"wf_mock_1\\",\\"status\\":\\"running\\",\\"output\\":null,\\"error\\":null}" }
        if opcode == 3u8 { return "{\\"ok\\":true,\\"id\\":\\"wf_mock_1\\",\\"event_type\\":\\"mock\\",\\"delivered\\":true}" }
        if opcode == 4u8 { return "{\\"ok\\":true,\\"id\\":\\"wf_mock_1\\",\\"terminated\\":true}" }
        return "{\\"ok\\":true}"
    }
    if domain == 12u8 {
        if opcode == 1u8 { return "{\\"ok\\":true,\\"key\\":\\"mock\\",\\"content_type\\":\\"image/webp\\",\\"size\\":4,\\"body_base64\\":\\"AAAA\\"}" }
        if opcode == 2u8 { return "{\\"ok\\":true,\\"key\\":\\"mock\\",\\"format\\":\\"image/png\\",\\"width\\":640,\\"height\\":480,\\"file_size\\":1024}" }
        return "{\\"ok\\":true}"
    }
    if domain == 13u8 {
        return "{\\"ok\\":true,\\"written\\":true}"
    }
    "{\\"ok\\":true}"
}

priv fn bw_test_exec(
    method_code: u8,
    scope_code: u8,
    flags: u8,
    remaining_budget: u32,
    path: str,
    body: str,
) -> (u16, str) {
    let pb: [u8] = path
    let pr: [u8] = "test_principal"
    let bb: [u8] = body
    let step: u8 = 0u8
    let eff_results: Vec<str> = Vec.new<str>()
    while step < 5u8 {
        let eff_bytes = std.bytes.Bytes.with_capacity(64u64)
        if step > 0u8 {
            let cnt = eff_results.len().to_u16()
            eff_bytes.push_byte((cnt & 255u16).to_u8())
            eff_bytes.push_byte(((cnt >> 8u16) & 255u16).to_u8())
            let ei: u64 = 0u64
            while ei < eff_results.len() {
                let eb: [u8] = eff_results[ei]
                let elen = eb.len().to_u32()
                eff_bytes.push_byte((elen & 255u32).to_u8())
                eff_bytes.push_byte(((elen >> 8u32) & 255u32).to_u8())
                eff_bytes.push_byte(((elen >> 16u32) & 255u32).to_u8())
                eff_bytes.push_byte(((elen >> 24u32) & 255u32).to_u8())
                eff_bytes.push_str(eff_results[ei])
                ei = ei + 1u64
            }
        }
        let total = 24u64 + pb.len() + pr.len() + bb.len() + eff_bytes.len()
        let frame = std.bytes.Bytes.with_capacity(total)
        frame.push_byte(method_code)
        frame.push_byte(scope_code)
        frame.push_byte(flags)
        frame.push_byte(step)
        frame.push_byte((remaining_budget & 255u32).to_u8())
        frame.push_byte(((remaining_budget >> 8u32) & 255u32).to_u8())
        frame.push_byte(((remaining_budget >> 16u32) & 255u32).to_u8())
        frame.push_byte(((remaining_budget >> 24u32) & 255u32).to_u8())
        let plen = pb.len().to_u16()
        frame.push_byte((plen & 255u16).to_u8())
        frame.push_byte(((plen >> 8u16) & 255u16).to_u8())
        frame.push_byte(0u8)
        frame.push_byte(0u8)
        frame.push_byte(0u8)
        frame.push_byte(0u8)
        frame.push_byte(0u8)
        frame.push_byte(0u8)
        let prlen = pr.len().to_u32()
        frame.push_byte((prlen & 255u32).to_u8())
        frame.push_byte(((prlen >> 8u32) & 255u32).to_u8())
        frame.push_byte(((prlen >> 16u32) & 255u32).to_u8())
        frame.push_byte(((prlen >> 24u32) & 255u32).to_u8())
        let blen = bb.len().to_u32()
        frame.push_byte((blen & 255u32).to_u8())
        frame.push_byte(((blen >> 8u32) & 255u32).to_u8())
        frame.push_byte(((blen >> 16u32) & 255u32).to_u8())
        frame.push_byte(((blen >> 24u32) & 255u32).to_u8())
        frame.push_str(path)
        frame.push_str("test_principal")
        frame.push_str(body)
        if step > 0u8 {
            let ev = eff_bytes.view_of()
            let k: u64 = 0u64
            while k < ev.len() {
                frame.push_byte(ev[k])
                k = k + 1u64
            }
        }
        let out: [u8; 32768] = [0u8; 32768]
        let n = bw_exec_inner(frame.view_of(), mut out)
        if n < 16i32 {
            return (500u16, "")
        }
        let st = (out[0u64].to_u16()) | ((out[1u64].to_u16()) << 8u16)
        let ct = out[2u64]
        let rblen = (out[12u64].to_u64()) | ((out[13u64].to_u64()) << 8u64) | ((out[14u64].to_u64()) << 16u64) | ((out[15u64].to_u64()) << 24u64)
        let rbody = std.text.from_utf8_lossy(out[16u64..(16u64 + rblen)])
        if ct != 250u8 {
            return (st, rbody)
        }
        let next_res: Vec<str> = Vec.new<str>()
        let parsed: Result<Vec<BwMockEffectEntry>, std.json.Bad> = try std.json.decode<Vec<BwMockEffectEntry>>(rbody)
        if parsed is .Ok(items) {
            let ii: u64 = 0u64
            while ii < items.len() {
                let it = items[ii]
${
  feat.needsCapAbi
    ? `                let dom_u8 = it.domain
                let op_u8 = it.opcode
                let b_str = it.binding
                let b_bytes: [u8] = b_str
                let is_sim = (flags & 8u8) != 0u8 && (flags & 1u8) == 0u8
                let cap_flags: u8 = (flags & 3u8) | (if is_sim { 9u8 } else { 0u8 })
                let cap_in = std.bytes.Bytes.with_capacity(18u64 + b_bytes.len())
                cap_in.push_byte(1u8)
                cap_in.push_byte(0u8)
                cap_in.push_byte(scope_code)
                cap_in.push_byte(cap_flags)
                if is_sim {
                    cap_in.push_byte(69u8)
                    cap_in.push_byte(81u8)
                    cap_in.push_byte(5u8)
                    cap_in.push_byte(0u8)
                } else {
                    cap_in.push_byte(255u8)
                    cap_in.push_byte(255u8)
                    cap_in.push_byte(15u8)
                    cap_in.push_byte(0u8)
                }
                cap_in.push_byte(dom_u8)
                cap_in.push_byte(op_u8)
                cap_in.push_byte(0u8)
                cap_in.push_byte(0u8)
                let bl16 = b_bytes.len().to_u16()
                cap_in.push_byte((bl16 & 255u16).to_u8())
                cap_in.push_byte(((bl16 >> 8u16) & 255u16).to_u8())
                cap_in.push_byte(0u8)
                cap_in.push_byte(0u8)
                cap_in.push_byte(0u8)
                cap_in.push_byte(0u8)
                cap_in.push_str(b_str)
                let cap_out: [u8; 256] = [0u8; 256]
                let cn = eval_cap_step(cap_in.view_of(), mut cap_out)
                if cn >= 8i32 && cap_out[1u64] == 2u8 {
                    let dst = (cap_out[2u64].to_u16()) | ((cap_out[3u64].to_u16()) << 8u16)
                    let dlen = (cap_out[4u64].to_u64()) | ((cap_out[5u64].to_u64()) << 8u64) | ((cap_out[6u64].to_u64()) << 16u64) | ((cap_out[7u64].to_u64()) << 24u64)
                    return (dst, std.text.from_utf8_lossy(cap_out[8u64..(8u64 + dlen)]))
                }`
    : ""
}
                next_res.push(bw_mock_effect_json(it))
                ii = ii + 1u64
            }
        }
        eff_results = next_res
        step = step + 1u8
    }
    (500u16, "{\\"error\\":\\"CAP_MAX_STEPS\\"}")
}

@derive(Copy, Eq, Hash)
priv struct PrintedSafetyState {
    scope: BwScope
    has_approval: bool
    readonly_mutated: bool
    unapproved_high_priv: bool
    dry_run_mutated: bool
}

@derive(Copy, Eq, Hash)
priv enum PrintedAction {
    ToStandard
    ToAdmin
    GrantApproval
    MutateLive
    MutateDry
    ApproveLive
}

@derive(Copy)
priv struct PrintedSafetyModel {
    enforce_readonly: bool
    enforce_approval: bool
    enforce_dry_run: bool
}

priv fn step_printed_safety(m: PrintedSafetyModel, s: PrintedSafetyState, a: PrintedAction) -> Option<PrintedSafetyState> {
    match a {
        .ToStandard => if s.scope == .Standard { .None } else { .Some(PrintedSafetyState { scope: .Standard, ..s }) }
        .ToAdmin => if s.scope == .Admin { .None } else { .Some(PrintedSafetyState { scope: .Admin, ..s }) }
        .GrantApproval => if s.has_approval { .None } else { .Some(PrintedSafetyState { has_approval: true, ..s }) }
        .MutateDry => {
            let v = bw_evaluate_guard(BwGuardInput { scope: s.scope, tier: .Mutating, dry_run: true, has_approval_token: s.has_approval, budget_cost: 3u32, remaining_budget: 10u32 })
            let invokes_handler = if m.enforce_dry_run { bw_should_invoke_handler(.Mutating, v) } else { v == .AllowDryRun }
            if invokes_handler {
                return .Some(PrintedSafetyState { dry_run_mutated: true, ..s })
            }
            .None
        }
        .MutateLive => {
            let v = bw_evaluate_guard(BwGuardInput { scope: s.scope, tier: .Mutating, dry_run: false, has_approval_token: s.has_approval, budget_cost: 3u32, remaining_budget: 10u32 })
            let invokes_handler = if m.enforce_readonly { bw_should_invoke_handler(.Mutating, v) } else { true }
            if !invokes_handler { return .None }
            if s.scope == .ReadOnly {
                return .Some(PrintedSafetyState { readonly_mutated: true, ..s })
            }
            .None
        }
        .ApproveLive => {
            let v = bw_evaluate_guard(BwGuardInput { scope: s.scope, tier: .RequiresApproval, dry_run: false, has_approval_token: s.has_approval, budget_cost: 5u32, remaining_budget: 10u32 })
            let invokes_handler = if m.enforce_approval { bw_should_invoke_handler(.RequiresApproval, v) } else { s.scope != .ReadOnly }
            if !invokes_handler { return .None }
            if s.scope != .Admin || !s.has_approval {
                return .Some(PrintedSafetyState { unapproved_high_priv: true, ..s })
            }
            .None
        }
    }
}

impl verify.Model<PrintedSafetyState, PrintedAction> for PrintedSafetyModel {
    fn init(_m: Self, mut out: Vec<PrintedSafetyState>) {
        out.push(PrintedSafetyState {
            scope: .ReadOnly,
            has_approval: false,
            readonly_mutated: false,
            unapproved_high_priv: false,
            dry_run_mutated: false,
        })
    }

    fn actions(m: Self, s: PrintedSafetyState, mut out: Vec<PrintedAction>) {
        let all: [PrintedAction; 6] = [.ToStandard, .ToAdmin, .GrantApproval, .MutateLive, .MutateDry, .ApproveLive]
        for act in all {
            if step_printed_safety(m, s, act) is .Some(_) {
                out.push(act)
            }
        }
    }

    fn step(m: Self, s: PrintedSafetyState, a: PrintedAction) -> Option<PrintedSafetyState> {
        step_printed_safety(m, s, a)
    }

    fn check(_m: Self, s: PrintedSafetyState, mut broken: Vec<verify.FailureId>) {
        if s.readonly_mutated {
            broken.push(verify.FailureId.invariant("readonly_isolation", verify.FailureKind.Custom("ReadOnly mutated")))
        }
        if s.unapproved_high_priv {
            broken.push(verify.FailureId.invariant("approval_enforced", verify.FailureKind.Custom("RequiresApproval bypassed")))
        }
        if s.dry_run_mutated {
            broken.push(verify.FailureId.invariant("dry_run_pure", verify.FailureKind.Custom("dry_run mutated")))
        }
    }
}

@budget(max_heap_allocs: 0, max_buffer_copies: 0)
priv fn bw_generated_router_zero_alloc_trap() -> i32 {
    let acc: i32 = 0i32
    for _i in 0u64..100u64 {
        let r = match_route_fast_zero_alloc(${firstMethod}u8, "${sampleEsc}")
        let miss = match_route_fast_zero_alloc(0u8, "/__nonexistent__/..")
        acc = acc + r - miss
    }
    acc
}

test "generated O(1) prefix router runs with zero heap allocations and matches all declared routes" {
    assert bw_generated_router_zero_alloc_trap() == 100i32
${routeAssertions}
${traversalTests}
}

test "generated path parameter percent-decoding decodes %XX without converting +" {
    assert __bw_pct_decode("plain_id") == "plain_id"
    assert __bw_pct_decode("a+b") == "a+b"
    assert __bw_pct_decode("org_acme%3Adesign") == "org_acme:design"
    assert __bw_pct_decode("org_acme%3adesign%20v1+2") == "org_acme:design v1+2"
    assert __bw_pct_decode("bad%2G%2") == "bad%2G%2"
    let kvs: Vec<BwKv> = Vec.new<BwKv>()
    bw_extract_params("/v1/orgs/{org_id}/rooms/{room_id}/attachments", "/v1/orgs/org_acme/rooms/org_acme%3Adesign/attachments", mut kvs)
    assert kvs.len() == 2u64
    assert kvs[0u64].key == "org_id" && kvs[0u64].value == "org_acme"
    assert kvs[1u64].key == "room_id" && kvs[1u64].value == "org_acme:design"
}

test "generated pkg/verify model check and verify.breaks mutants prove safety tiers" {
    let clean = PrintedSafetyModel { enforce_readonly: true, enforce_approval: true, enforce_dry_run: true }
    verify.spec<PrintedSafetyModel, PrintedSafetyState, PrintedAction>(clean).try_explore(.{ name: "printed_safety" }).verdict.assert_proved()

    let m_ro = PrintedSafetyModel { enforce_readonly: false, enforce_approval: true, enforce_dry_run: true }
    let m_ap = PrintedSafetyModel { enforce_readonly: true, enforce_approval: false, enforce_dry_run: true }
    let m_dr = PrintedSafetyModel { enforce_readonly: true, enforce_approval: true, enforce_dry_run: false }
    verify.breaks("readonly_bypass", verify.spec<PrintedSafetyModel, PrintedSafetyState, PrintedAction>(m_ro).try_explore(.{ name: "m_ro" }).verdict, .{}).assert_caught()
    verify.breaks("approval_bypass", verify.spec<PrintedSafetyModel, PrintedSafetyState, PrintedAction>(m_ap).try_explore(.{ name: "m_ap" }).verdict, .{}).assert_caught()
    verify.breaks("dry_run_leak", verify.spec<PrintedSafetyModel, PrintedSafetyState, PrintedAction>(m_dr).try_explore(.{ name: "m_dr" }).verdict, .{}).assert_caught()
    assert !bw_should_invoke_handler_ext(.Mutating, .AllowDryRun, false)
    assert bw_should_invoke_handler_ext(.Mutating, .AllowDryRun, true)
    assert !bw_should_invoke_handler_ext(.Mutating, .DenyReadOnlyScope, true)
    assert !bw_should_invoke_handler_ext(.RequiresApproval, .AllowDryRun, false)
    assert bw_should_invoke_handler_ext(.RequiresApproval, .AllowDryRun, true)
    assert !bw_should_invoke_handler_ext(.RequiresApproval, .DenyNeedsAdminApproval, true)
    assert !bw_should_invoke_handler_ext(.RequiresApproval, .DenyMissingApprovalToken, true)
    assert bw_evaluate_simulate_guard(.ReadOnly, .Mutating, 10u32) == .DenyReadOnlyScope
    assert bw_evaluate_simulate_guard(.Standard, .RequiresApproval, 10u32) == .DenyNeedsAdminApproval
    assert bw_evaluate_simulate_guard(.Standard, .Mutating, 10u32) == .AllowDryRun
    assert bw_evaluate_simulate_guard(.Admin, .RequiresApproval, 10u32) == .AllowDryRun
    assert bw_evaluate_simulate_guard(.Admin, .Mutating, 0u32) == .DenyBudgetExhausted
}
${propTests}
${exampleTestBlock}
${shardTestBlock}
${capAbiTestBlock}

pub fn main() needs { std.sys.Stdio } fails { std.sys.IoError } {
    let ok_router = match_route_fast_zero_alloc(${firstMethod}u8, "${sampleEsc}") == 0i32
    let report = "{\\"service\\":\\"${escapeBloodStr(spec.name)}\\",\\"version\\":\\"${escapeBloodStr(spec.version)}\\",\\"routes_count\\":${spec.routes.length},\\"zero_alloc_router_ok\\":\${ok_router},\\"blood_version\\":\\"0.0.30\\",\\"bloodworker_version\\":\\"${escapeBloodStr(BLOODWORKER_VERSION)}\\"}\\n"
    std.sys.Stdio.write_out(report)?
}
`;
}
