export const BLUEPRINT_NAMES = [
  "api",
  "ledger",
  "webhook-hub",
  "realtime-room",
  "rag-agent",
];

function toNamespace(serviceName) {
  return serviceName.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^[0-9]/, "s_$&");
}

function renderApiBlueprint(name) {
  const ns = toNamespace(name);
  return {
    serviceBlood: `namespace ${ns}

// @drippy.service name="${name}" version="0.1.0" description="Verified starter Blood WASM edge API blueprint" assets="./public" cors="*"
// @drippy.middleware cors, timing, request_id, compress
// @drippy.table name="items" scope="global" fields="id:str,title:str,priority:u8,status:str"

/// @drippy.route GET /health summary="Health check" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"${name}\\",\\"runtime\\":\\"drippy-blood-wasm\\"}")
}

/// @drippy.route GET /v1/items/{item_id} summary="Inspect item route extractors" tier="read_only" cost=1
/// @drippy.extract path:item_id query:fields header:X-Agent-Format cookie:drippy_session
pub fn handle_get_item(ctx: DrippyCtx) -> DrippyResp {
    let item_id = ctx.path_param("item_id") ?? "unknown"
    let fields = ctx.query_param("fields") ?? ""
    let fmt = ctx.header("x-agent-format") ?? "json"
    let sess = ctx.cookie("drippy_session") ?? "none"
    drippy_json(
        200u16,
        "{\\"mode\\":\\"starter_blueprint\\",\\"id\\":\\"\${drippy_json_escape(item_id)}\\",\\"fields\\":\\"\${drippy_json_escape(fields)}\\",\\"format\\":\\"\${drippy_json_escape(fmt)}\\",\\"session\\":\\"\${drippy_json_escape(sess)}\\"}",
    )
}

/// @drippy.route POST /v1/items summary="Validate and accept item payload (starter blueprint)" tier="mutating" cost=3 idempotent=true
/// @drippy.validate title:str(3..120) priority:int(1..5) status:enum(open|in_progress|done)?
/// @drippy.example {"title":"Ship printed microservice","priority":1,"status":"open"}
pub fn handle_create_item(ctx: DrippyCtx) -> DrippyResp {
    drippy_json(201u16, "{\\"mode\\":\\"starter_blueprint\\",\\"validated\\":true,\\"item\\":\${ctx.body}}")
}

/// @drippy.route GET /v1/events/stream summary="Server-Sent Events live stream" tier="read_only" cost=1 sse=true
/// @drippy.extract query:topic
pub fn handle_events_stream(ctx: DrippyCtx) -> DrippyResp {
    let topic = ctx.query_param("topic") ?? "updates"
    drippy_sse(
        "event: connected\\nid: 1\\ndata: {\\"service\\":\\"${name}\\",\\"topic\\":\\"\${drippy_json_escape(topic)}\\"}\\n\\nevent: heartbeat\\nid: 2\\ndata: {\\"status\\":\\"live\\"}\\n\\n",
    )
}

test "printed api health handler returns 200 ok" {
    let ctx = drippy_test_ctx("GET", "/health", "")
    let resp = handle_health(ctx)
    assert resp.status == 200u16
    assert resp.body.contains("\\"status\\":\\"ok\\"")
}
`,
    extraFiles: {
      "public/index.html": `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${name} — Drippy Microservice</title>
  <style>body{font-family:system-ui,sans-serif;max-width:720px;margin:48px auto;padding:0 16px;line-height:1.5}</style>
</head>
<body>
  <h1>${name}</h1>
  <p>Printed from a single <code>service.blood</code> file into Blood WASM + Cloudflare Workers Static Assets.</p>
  <ul>
    <li><a href="/health">/health</a></li>
    <li><a href="/openapi.json">/openapi.json</a></li>
    <li><a href="/llms.txt">/llms.txt</a></li>
    <li><a href="/.well-known/agent.json">/.well-known/agent.json</a></li>
    <li><a href="/docs">/docs</a></li>
  </ul>
</body>
</html>
`,
    },
  };
}

function renderLedgerBlueprint(name, opts) {
  const ns = toNamespace(name);
  const shardKey = opts.shard || "tenant_id";
  return {
    serviceBlood: `namespace ${ns}

// @drippy.service name="${name}" version="0.4.0" description="Sharded SQLite DO ledger microservice with staged mutations, undo & atomic outbox" cors="*"
// @drippy.middleware cors, timing, request_id
// @drippy.shard key="${shardKey}"
// @drippy.table name="entries" scope="shard" shard="${shardKey}" fields="id:str,${shardKey}:str,account:str,amount_cents:i64,memo:str"

/// @drippy.route GET /health summary="Ledger health check" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"${name}\\",\\"shard_key\\":\\"${shardKey}\\",\\"mode\\":\\"sharded_sqlite_do\\",\\"mutation_engine\\":\\"v0.4.0\\"}")
}

/// @drippy.route GET /v1/tenants/{${shardKey}}/accounts/{account_id} summary="Inspect tenant shard ledger account balance" tier="read_only" cost=1 shard="${shardKey}"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:${shardKey} path:account_id
pub fn handle_get_account(ctx: DrippyCtx) -> DrippyResp {
    let shard = ctx.path_param("${shardKey}") ?? "default"
    let acct = ctx.path_param("account_id") ?? "main"
    drippy_json(
        200u16,
        "{\\"shard\\":\\"\${drippy_json_escape(shard)}\\",\\"account_id\\":\\"\${drippy_json_escape(acct)}\\",\\"currency\\":\\"USD\\"}",
    )
}

/// @drippy.route POST /v1/tenants/{${shardKey}}/transfers summary="Verified double-entry transfer (simulate | stage | commit | undo + atomic outbox)" tier="requires_approval" cost=5 idempotent=true shard="${shardKey}"
/// @drippy.needs cf.Tenant cf.Db cf.PubSub
/// @drippy.mutation kind="transfer" reversible=true max_stage_ttl_ms=60000
/// @drippy.extract path:${shardKey}
/// @drippy.validate from_account:str(2..64) to_account:str(2..64) amount_cents:int(1..100000000) memo:str(1..240)?
/// @drippy.example {"from_account":"acct_ops","to_account":"acct_escrow","amount_cents":2500,"memo":"Invoice #42"}
pub fn handle_post_transfer(ctx: DrippyCtx) -> DrippyResp {
    let shard = ctx.path_param("${shardKey}") ?? "default"
    drippy_json(
        202u16,
        "{\\"shard\\":\\"\${drippy_json_escape(shard)}\\",\\"approval_verified\\":\${ctx.approval_verified},\\"transfer\\":\${ctx.body}}",
    )
}

test "ledger transfer handler returns 202 envelope" {
    let ctx = drippy_test_ctx("POST", "/v1/tenants/acme/transfers", "{\\"from_account\\":\\"a1\\",\\"to_account\\":\\"a2\\",\\"amount_cents\\":100}")
    let resp = handle_post_transfer(ctx)
    assert resp.status == 202u16
    assert resp.body.contains("\\"transfer\\"")
}
`,
    extraFiles: {},
  };
}

function renderWebhookHubBlueprint(name, opts) {
  const ns = toNamespace(name);
  const providers = (opts.providers || "stripe,github")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s) => /^[a-z0-9_-]+$/.test(s));
  const provList = providers.length > 0 ? providers : ["stripe", "github"];
  const secretLines = [
    "// @drippy.secret WEBHOOK_SIGNING_SECRET",
    ...provList.map((p) => `// @drippy.secret ${p.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_WEBHOOK_SECRET`),
  ].join("\n");
  const enumSpec = provList.join("|");

  return {
    serviceBlood: `namespace ${ns}

// @drippy.service name="${name}" version="0.1.0" description="HMAC-SHA256 signature-verified webhook ingress & starter egress hub blueprint" cors="*"
// @drippy.middleware cors, timing, request_id
${secretLines}
// @drippy.binding kind="queue" name="WEBHOOK_INGRESS_Q"
// @drippy.table name="deliveries" scope="global" fields="id:str,provider:str,event_type:str,status:str"

/// @drippy.route GET /health summary="Webhook hub health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"${name}\\",\\"providers\\":\\"${enumSpec}\\",\\"hmac_enforced\\":true}")
}

/// @drippy.route POST /v1/webhooks/{provider} summary="Receive Web Crypto HMAC-SHA256 verified provider webhook" tier="mutating" cost=2 idempotent=true verify_hmac="WEBHOOK_SIGNING_SECRET"
/// @drippy.extract path:provider header:X-Webhook-Signature
/// @drippy.validate event_id:str(3..128) event_type:str(3..128)
/// @drippy.example {"event_id":"evt_001","event_type":"invoice.paid"}
pub fn handle_webhook_ingress(ctx: DrippyCtx) -> DrippyResp {
    let provider = ctx.path_param("provider") ?? "unknown"
    drippy_json(
        202u16,
        "{\\"accepted\\":true,\\"signature_verified\\":\${ctx.webhook_verified},\\"provider\\":\\"\${drippy_json_escape(provider)}\\",\\"event\\":\${ctx.body}}",
    )
}

/// @drippy.route POST /v1/webhooks/dispatch summary="Validate outbound webhook dispatch request (starter blueprint)" tier="mutating" cost=3 idempotent=true
/// @drippy.validate target_url:str(8..512) provider:enum(${enumSpec}) event_type:str(3..128)
/// @drippy.example {"target_url":"https://hooks.example.com/events","provider":"${provList[0]}","event_type":"order.completed"}
pub fn handle_webhook_dispatch(ctx: DrippyCtx) -> DrippyResp {
    drippy_json(
        202u16,
        "{\\"mode\\":\\"starter_blueprint\\",\\"validated\\":true,\\"queued\\":false,\\"queue_binding\\":\\"WEBHOOK_INGRESS_Q\\",\\"dispatch_intent\\":\${ctx.body}}",
    )
}

test "webhook ingress returns 202 with signature status" {
    let ctx = drippy_test_ctx("POST", "/v1/webhooks/${provList[0]}", "{\\"event_id\\":\\"evt_1\\",\\"event_type\\":\\"charge.ok\\"}")
    let resp = handle_webhook_ingress(ctx)
    assert resp.status == 202u16
}
`,
    extraFiles: {},
  };
}

function renderRealtimeRoomBlueprint(name, opts) {
  const ns = toNamespace(name);
  const resumable = opts.resumable !== false;
  return {
    serviceBlood: `namespace ${ns}

// @drippy.service name="${name}" version="0.5.0" description="Live WebSocket Hibernation & SQLite Last-Event-ID resumable real-time room (cf.PubSub)" cors="*"
// @drippy.middleware cors, timing, request_id
// @drippy.pubsub key="room_id" resumable=${resumable}
// @drippy.table name="room_events" scope="shard" shard="room_id" fields="seq:u64,room_id:str,sender:str,payload:json"

/// @drippy.route GET /health summary="Realtime room health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"${name}\\",\\"resumable\\":${resumable},\\"ws_hibernation\\":true,\\"mode\\":\\"live_cf_pubsub\\"}")
}

/// @drippy.route GET /v1/rooms/{room_id}/stream summary="Subscribe to resumable room SSE stream (Last-Event-ID)" tier="read_only" cost=1 sse=true shard="room_id"
/// @drippy.needs cf.Tenant cf.PubSub
/// @drippy.extract path:room_id header:Last-Event-ID
pub fn handle_room_stream(ctx: DrippyCtx) -> DrippyResp {
    let room_id = ctx.path_param("room_id") ?? "lobby"
    let cursor = ctx.header("last-event-id") ?? "0"
    drippy_sse(
        "event: subscribed\\nid: \${drippy_json_escape(cursor)}\\ndata: {\\"room_id\\":\\"\${drippy_json_escape(room_id)}\\",\\"resumed_from\\":\\"\${drippy_json_escape(cursor)}\\",\\"resumable\\":${resumable}}\\n\\n",
    )
}

/// @drippy.route POST /v1/rooms/{room_id}/messages summary="Publish room message (persisted in SQLite & broadcast to hibernated WebSockets)" tier="mutating" cost=2 idempotent=true shard="room_id"
/// @drippy.needs cf.Tenant cf.PubSub
/// @drippy.extract path:room_id
/// @drippy.validate sender:str(1..64) text:str(1..2000)
/// @drippy.example {"sender":"agent_1","text":"Room sync online"}
pub fn handle_room_publish(ctx: DrippyCtx) -> DrippyResp {
    let room_id = ctx.path_param("room_id") ?? "lobby"
    drippy_json(
        202u16,
        "{\\"mode\\":\\"live_cf_pubsub\\",\\"validated\\":true,\\"room_id\\":\\"\${drippy_json_escape(room_id)}\\",\\"message\\":\${ctx.body}}",
    )
}

test "room stream emits valid SSE frame" {
    let ctx = drippy_test_ctx("GET", "/v1/rooms/alpha/stream", "")
    let resp = handle_room_stream(ctx)
    assert resp.status == 200u16
    assert resp.content_type_code == 4u8
    assert resp.body.contains("event: subscribed")
}
`,
    extraFiles: {},
  };
}

function renderRagAgentBlueprint(name, opts) {
  const ns = toNamespace(name);
  const bindings = ['// @drippy.binding kind="ai" name="AI"'];
  if (opts.vectorize !== false) bindings.push('// @drippy.binding kind="vectorize" name="KNOWLEDGE_INDEX"');
  if (opts.aiSearch) bindings.push('// @drippy.binding kind="r2" name="KNOWLEDGE_BUCKET"');

  return {
    serviceBlood: `namespace ${ns}

// @drippy.service name="${name}" version="0.1.0" description="Starter Edge RAG & approval-gated agent blueprint (Vectorize/Workers AI retrieval lands in v0.6.0)" cors="*"
// @drippy.middleware cors, timing, request_id, compress
${bindings.join("\n")}
// @drippy.table name="memories" scope="shard" shard="agent_id" fields="id:str,agent_id:str,kind:str,content:str"

/// @drippy.route GET /health summary="RAG agent service health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"${name}\\",\\"vectorize\\":${opts.vectorize !== false},\\"memory\\":${opts.memory !== false},\\"mode\\":\\"starter_blueprint\\"}")
}

/// @drippy.route POST /v1/rag/query summary="Validate edge RAG query payload (starter blueprint)" tier="read_only" cost=2
/// @drippy.validate query:str(3..1000) top_k:int(1..20)?
/// @drippy.example {"query":"How does Drippy zero-alloc WASM routing work?","top_k":5}
pub fn handle_rag_query(ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"mode\\":\\"starter_blueprint\\",\\"validated\\":true,\\"retrieval_wired\\":false,\\"service\\":\\"${name}\\",\\"request\\":\${ctx.body}}")
}

/// @drippy.route POST /v1/agents/{agent_id}/execute summary="Approval-gated autonomous tool plan validator (starter blueprint)" tier="requires_approval" cost=5 idempotent=true
/// @drippy.needs cf.Tenant
/// @drippy.extract path:agent_id
/// @drippy.validate goal:str(5..240) max_steps:int(1..32)
/// @drippy.example {"goal":"Synthesize nightly benchmark delta","max_steps":4}
pub fn handle_agent_execute(ctx: DrippyCtx) -> DrippyResp {
    let agent_id = ctx.path_param("agent_id") ?? "default"
    drippy_json(
        202u16,
        "{\\"mode\\":\\"starter_blueprint\\",\\"validated\\":true,\\"approval_verified\\":\${ctx.approval_verified},\\"agent_id\\":\\"\${drippy_json_escape(agent_id)}\\",\\"plan\\":\${ctx.body}}",
    )
}

test "rag query returns validated 200 starter response" {
    let ctx = drippy_test_ctx("POST", "/v1/rag/query", "{\\"query\\":\\"test blood wasm\\"}")
    let resp = handle_rag_query(ctx)
    assert resp.status == 200u16
    assert resp.body.contains("\\"validated\\":true")
}
`,
    extraFiles: {},
  };
}

export function renderBlueprint(blueprint, serviceName, opts = {}) {
  switch (blueprint) {
    case "api":
      return renderApiBlueprint(serviceName);
    case "ledger":
      return renderLedgerBlueprint(serviceName, opts);
    case "webhook-hub":
      return renderWebhookHubBlueprint(serviceName, opts);
    case "realtime-room":
      return renderRealtimeRoomBlueprint(serviceName, opts);
    case "rag-agent":
      return renderRagAgentBlueprint(serviceName, opts);
    default:
      throw new Error(`Unknown blueprint '${blueprint}'. Available: ${BLUEPRINT_NAMES.join(", ")}`);
  }
}
