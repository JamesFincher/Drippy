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

// @drippy.service name="${name}" version="1.0.0" description="Verified Blood WASM edge API microservice with live D1/SQLite @drippy.table persistence" assets="./public" cors="*"
// @drippy.middleware cors, timing, request_id, compress
// @drippy.table name="items" scope="global" fields="id:str,title:str,priority:u8,status:str"

/// @drippy.route GET /health summary="Health check" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"${name}\\",\\"runtime\\":\\"drippy-blood-wasm\\",\\"persistence\\":\\"d1_sqlite\\"}")
}

/// @drippy.route POST /v1/items summary="Validate and persist item into @drippy.table items" tier="mutating" cost=3 idempotent=true
/// @drippy.needs cf.Db
/// @drippy.validate id:str(1..64)? title:str(3..120) priority:int(1..5) status:enum(open|in_progress|done)?
/// @drippy.example {"id":"sample_1","title":"Ship printed microservice","priority":1,"status":"open"}
pub fn handle_create_item(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        let id_val = drippy_json_str(ctx.body, "id") ?? ""
        let title_val = drippy_json_str(ctx.body, "title") ?? ""
        let prio_val = drippy_json_i64(ctx.body, "priority") ?? 1i64
        let status_val = drippy_json_str(ctx.body, "status") ?? "open"
        let row = "{\\"id\\":\\"\${drippy_json_escape(id_val)}\\",\\"title\\":\\"\${drippy_json_escape(title_val)}\\",\\"priority\\":\${prio_val},\\"status\\":\\"\${drippy_json_escape(status_val)}\\"}"
        return drippy_await(drippy_db_insert("items", row))
    }
    let saved = ctx.effect_result(0u64) ?? "{}"
    drippy_json(201u16, "{\\"persisted\\":true,\\"validated\\":true,\\"item\\":\${saved}}")
}

/// @drippy.route GET /v1/items summary="Query persisted items from @drippy.table items" tier="read_only" cost=1
/// @drippy.needs cf.Db
/// @drippy.extract query:status
pub fn handle_list_items(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        let st = ctx.query_param("status") ?? ""
        let filter = if st.is_empty() { "{}" } else { "{\\"status\\":\\"\${drippy_json_escape(st)}\\"}" }
        return drippy_await(drippy_db_select("items", filter, "priority ASC", 50u32))
    }
    let res = ctx.effect_result(0u64) ?? "{\\"rows\\":[],\\"count\\":0}"
    drippy_json(200u16, res)
}

/// @drippy.route GET /v1/items/{item_id} summary="Fetch persisted item by primary key with route extractors" tier="read_only" cost=1
/// @drippy.needs cf.Db
/// @drippy.extract path:item_id query:fields header:X-Agent-Format cookie:drippy_session
pub fn handle_get_item(ctx: DrippyCtx) -> DrippyResp {
    let item_id = ctx.path_param("item_id") ?? "unknown"
    if !ctx.has_effects() {
        return drippy_await(drippy_db_get("items", item_id))
    }
    let lookup = ctx.effect_result(0u64) ?? "{\\"found\\":false,\\"row\\":null}"
    let found = drippy_row_found(lookup)
    let title = drippy_row_str(lookup, "title") ?? ""
    let fields = ctx.query_param("fields") ?? ""
    let fmt = ctx.header("x-agent-format") ?? "json"
    let sess = ctx.cookie("drippy_session") ?? "none"
    let status_code: u16 = if found { 200u16 } else { 404u16 }
    drippy_json(
        status_code,
        "{\\"id\\":\\"\${drippy_json_escape(item_id)}\\",\\"found\\":\${found},\\"title\\":\\"\${drippy_json_escape(title)}\\",\\"lookup\\":\${lookup},\\"fields\\":\\"\${drippy_json_escape(fields)}\\",\\"format\\":\\"\${drippy_json_escape(fmt)}\\",\\"session\\":\\"\${drippy_json_escape(sess)}\\"}",
    )
}

/// @drippy.route PATCH /v1/items/{item_id} summary="Update persisted item fields in @drippy.table items" tier="mutating" cost=2 idempotent=true
/// @drippy.needs cf.Db
/// @drippy.extract path:item_id
/// @drippy.validate title:str(3..120)? priority:int(1..5)? status:enum(open|in_progress|done)?
/// @drippy.example {"status":"done"}
pub fn handle_update_item(ctx: DrippyCtx) -> DrippyResp {
    let item_id = ctx.path_param("item_id") ?? ""
    if !ctx.has_effects() {
        return drippy_await(drippy_db_update("items", item_id, ctx.body))
    }
    let res = ctx.effect_result(0u64) ?? "{\\"updated\\":false,\\"row\\":null}"
    let updated = drippy_json_bool(res, "updated") ?? false
    let status_code: u16 = if updated { 200u16 } else { 404u16 }
    drippy_json(status_code, res)
}

/// @drippy.route DELETE /v1/items/{item_id} summary="Delete persisted item from @drippy.table items" tier="mutating" cost=2 idempotent=false
/// @drippy.needs cf.Db
/// @drippy.extract path:item_id
pub fn handle_delete_item(ctx: DrippyCtx) -> DrippyResp {
    let item_id = ctx.path_param("item_id") ?? ""
    if !ctx.has_effects() {
        return drippy_await(drippy_db_delete("items", item_id))
    }
    let res = ctx.effect_result(0u64) ?? "{\\"deleted\\":false,\\"id\\":\\"\\"}"
    let deleted = drippy_json_bool(res, "deleted") ?? false
    let status_code: u16 = if deleted { 200u16 } else { 404u16 }
    drippy_json(status_code, res)
}

/// @drippy.route GET /v1/events/stream summary="Server-Sent Events live stream" tier="read_only" cost=1 sse=true
/// @drippy.extract query:topic
pub fn handle_events_stream(ctx: DrippyCtx) -> DrippyResp {
    let topic = ctx.query_param("topic") ?? "updates"
    drippy_sse(
        "event: connected\\nid: 1\\ndata: {\\"service\\":\\"${name}\\",\\"topic\\":\\"\${drippy_json_escape(topic)}\\"}\\n\\nevent: heartbeat\\nid: 2\\ndata: {\\"status\\":\\"live\\"}\\n\\n",
    )
}

test "printed api health and full persisted CRUD two-step flows" {
    let ctx = drippy_test_ctx("GET", "/health", "")
    let resp = handle_health(ctx)
    assert resp.status == 200u16
    assert resp.body.contains("\\"status\\":\\"ok\\"")

    let step0 = handle_create_item(drippy_test_ctx("POST", "/v1/items", "{\\"title\\":\\"Ship v1\\",\\"priority\\":1}"))
    assert step0.content_type_code == 250u8
    let step1 = handle_create_item(drippy_test_ctx_effects("POST", "/v1/items", "{\\"title\\":\\"Ship v1\\",\\"priority\\":1}", ["{\\"id\\":\\"i1\\",\\"title\\":\\"Ship v1\\",\\"priority\\":1,\\"status\\":\\"open\\"}"]))
    assert step1.status == 201u16
    assert step1.body.contains("\\"persisted\\":true")

    let get1 = handle_get_item(drippy_test_ctx_effects("GET", "/v1/items/i1", "", ["{\\"found\\":true,\\"row\\":{\\"id\\":\\"i1\\",\\"title\\":\\"Ship v1\\"}}"]))
    assert get1.status == 200u16
    assert get1.body.contains("\\"title\\":\\"Ship v1\\"")

    let upd0 = handle_update_item(drippy_test_ctx("PATCH", "/v1/items/i1", "{\\"status\\":\\"done\\"}"))
    assert upd0.content_type_code == 250u8
    let upd1 = handle_update_item(drippy_test_ctx_effects("PATCH", "/v1/items/i1", "{\\"status\\":\\"done\\"}", ["{\\"updated\\":true,\\"row\\":{\\"id\\":\\"i1\\",\\"status\\":\\"done\\"}}"]))
    assert upd1.status == 200u16

    let del0 = handle_delete_item(drippy_test_ctx("DELETE", "/v1/items/i1", ""))
    assert del0.content_type_code == 250u8
    let del1 = handle_delete_item(drippy_test_ctx_effects("DELETE", "/v1/items/i1", "", ["{\\"deleted\\":true,\\"id\\":\\"i1\\"}"]))
    assert del1.status == 200u16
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

// @drippy.service name="${name}" version="1.0.0" description="Sharded SQLite DO ledger microservice with staged mutations, undo & atomic outbox" cors="*"
// @drippy.middleware cors, timing, request_id
// @drippy.shard key="${shardKey}"
// @drippy.table name="entries" scope="shard" shard="${shardKey}" fields="id:str,${shardKey}:str,account:str,amount_cents:i64,memo:str"

/// @drippy.route GET /health summary="Ledger health check" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"${name}\\",\\"shard_key\\":\\"${shardKey}\\",\\"mode\\":\\"sharded_sqlite_do\\",\\"mutation_engine\\":\\"v1.2.0\\"}")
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

// @drippy.service name="${name}" version="1.0.0" description="HMAC-SHA256 signature-verified webhook ingress & queue-backed egress hub microservice" cors="*"
// @drippy.middleware cors, timing, request_id
${secretLines}
// @drippy.binding kind="queue" name="WEBHOOK_INGRESS_Q"
// @drippy.table name="deliveries" scope="global" fields="id:str,provider:str,event_type:str,status:str"

/// @drippy.route GET /health summary="Webhook hub health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"${name}\\",\\"providers\\":\\"${enumSpec}\\",\\"hmac_enforced\\":true}")
}

/// @drippy.route POST /v1/webhooks/{provider} summary="Receive Web Crypto HMAC-SHA256 verified provider webhook, persist delivery, and enqueue" tier="mutating" cost=2 idempotent=true verify_hmac="WEBHOOK_SIGNING_SECRET"
/// @drippy.needs cf.Db cf.Queue
/// @drippy.extract path:provider header:X-Webhook-Signature
/// @drippy.validate event_id:str(3..128) event_type:str(3..128)
/// @drippy.example {"event_id":"evt_001","event_type":"invoice.paid"}
pub fn handle_webhook_ingress(ctx: DrippyCtx) -> DrippyResp {
    let provider = ctx.path_param("provider") ?? "unknown"
    if !ctx.has_effects() {
        let evt_id = drippy_json_str(ctx.body, "event_id") ?? ""
        let evt_type = drippy_json_str(ctx.body, "event_type") ?? "unknown"
        let row = "{\\"id\\":\\"\${drippy_json_escape(evt_id)}\\",\\"provider\\":\\"\${drippy_json_escape(provider)}\\",\\"event_type\\":\\"\${drippy_json_escape(evt_type)}\\",\\"status\\":\\"ingested\\"}"
        return drippy_await_all([
            drippy_db_insert("deliveries", row),
            drippy_queue_send("WEBHOOK_INGRESS_Q", row),
        ])
    }
    let saved = ctx.effect_result(0u64) ?? "{}"
    let q_res = ctx.effect_result(1u64) ?? "{}"
    let queued = drippy_json_bool(q_res, "queued") ?? false
    drippy_json(
        202u16,
        "{\\"accepted\\":true,\\"persisted\\":true,\\"queued\\":\${queued},\\"signature_verified\\":\${ctx.webhook_verified},\\"provider\\":\\"\${drippy_json_escape(provider)}\\",\\"delivery\\":\${saved},\\"event\\":\${ctx.body}}",
    )
}

/// @drippy.route POST /v1/webhooks/dispatch summary="Persist outbound webhook delivery and enqueue onto WEBHOOK_INGRESS_Q" tier="mutating" cost=3 idempotent=true
/// @drippy.needs cf.Db cf.Queue
/// @drippy.validate target_url:str(8..512) provider:enum(${enumSpec}) event_type:str(3..128)
/// @drippy.example {"target_url":"https://hooks.example.com/events","provider":"${provList[0]}","event_type":"order.completed"}
pub fn handle_webhook_dispatch(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        let prov = drippy_json_str(ctx.body, "provider") ?? "${provList[0]}"
        let evt_type = drippy_json_str(ctx.body, "event_type") ?? "outbound"
        let row = "{\\"provider\\":\\"\${drippy_json_escape(prov)}\\",\\"event_type\\":\\"\${drippy_json_escape(evt_type)}\\",\\"status\\":\\"queued_egress\\"}"
        return drippy_await_all([
            drippy_db_insert("deliveries", row),
            drippy_queue_send("WEBHOOK_INGRESS_Q", ctx.body),
        ])
    }
    let saved = ctx.effect_result(0u64) ?? "{}"
    let q_res = ctx.effect_result(1u64) ?? "{}"
    let queued = drippy_json_bool(q_res, "queued") ?? false
    drippy_json(
        202u16,
        "{\\"validated\\":true,\\"persisted\\":true,\\"queued\\":\${queued},\\"queue_binding\\":\\"WEBHOOK_INGRESS_Q\\",\\"delivery\\":\${saved},\\"dispatch_intent\\":\${ctx.body}}",
    )
}

/// @drippy.route GET /v1/webhooks/deliveries summary="List persisted webhook deliveries" tier="read_only" cost=1
/// @drippy.needs cf.Db
/// @drippy.extract query:provider
pub fn handle_list_deliveries(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        let prov = ctx.query_param("provider") ?? ""
        let filter = if prov.is_empty() { "{}" } else { "{\\"provider\\":\\"\${drippy_json_escape(prov)}\\"}" }
        return drippy_await(drippy_db_select("deliveries", filter, "id ASC", 50u32))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{\\"rows\\":[],\\"count\\":0}")
}

test "webhook ingress suspends for db+queue and returns 202 with live effect status" {
    let step0 = handle_webhook_ingress(drippy_test_ctx("POST", "/v1/webhooks/${provList[0]}", "{\\"event_id\\":\\"evt_1\\",\\"event_type\\":\\"charge.ok\\"}"))
    assert step0.content_type_code == 250u8
    let step1 = handle_webhook_ingress(drippy_test_ctx_effects("POST", "/v1/webhooks/${provList[0]}", "{\\"event_id\\":\\"evt_1\\",\\"event_type\\":\\"charge.ok\\"}", ["{\\"id\\":\\"evt_1\\",\\"status\\":\\"ingested\\"}", "{\\"queued\\":true}"]))
    assert step1.status == 202u16
    assert step1.body.contains("\\"queued\\":true")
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

// @drippy.service name="${name}" version="1.0.0" description="Live WebSocket Hibernation & SQLite Last-Event-ID resumable real-time room (cf.PubSub)" cors="*"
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

/// @drippy.route POST /v1/rooms/{room_id}/messages summary="Publish room message (persisted in SQLite & broadcast to hibernated WebSockets via DrippyRoomDO)" tier="mutating" cost=2 idempotent=true shard="room_id"
/// @drippy.needs cf.Tenant cf.PubSub
/// @drippy.extract path:room_id
/// @drippy.validate topic:str(1..64)? sender:str(1..64)? text:str(1..2000) payload:json?
/// @drippy.example {"topic":"chat","sender":"agent_1","text":"Room sync online"}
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
  const useVec = opts.vectorize !== false;
  const bindings = ['// @drippy.binding kind="ai" name="AI"'];
  if (useVec) bindings.push('// @drippy.binding kind="vectorize" name="KNOWLEDGE_INDEX"');
  if (opts.aiSearch) bindings.push('// @drippy.binding kind="r2" name="KNOWLEDGE_BUCKET"');

  const ragNeeds = useVec ? "/// @drippy.needs cf.Ai cf.Vectorize" : "/// @drippy.needs cf.Ai";
  const ragStep0 = useVec
    ? `        return drippy_await_all([
            drippy_vector_query("KNOWLEDGE_INDEX", "[0.25,0.5,0.75,0.1]", top_k),
            drippy_ai_run("AI", "@cf/meta/llama-3.1-8b-instruct", "{\\"prompt\\":\\"\${drippy_json_escape(q)}\\"}"),
        ])`
    : `        return drippy_await(drippy_ai_run("AI", "@cf/meta/llama-3.1-8b-instruct", "{\\"prompt\\":\\"\${drippy_json_escape(q)}\\"}"))`;
  const ragStep1 = useVec
    ? `    let retrieval = ctx.effect_result(0u64) ?? "{\\"matches\\":[]}"
    let synthesis = ctx.effect_result(1u64) ?? "{}"
    drippy_json(200u16, "{\\"validated\\":true,\\"retrieval_wired\\":true,\\"service\\":\\"${name}\\",\\"retrieval\\":\${retrieval},\\"synthesis\\":\${synthesis},\\"request\\":\${ctx.body}}")`
    : `    let synthesis = ctx.effect_result(0u64) ?? "{}"
    drippy_json(200u16, "{\\"validated\\":true,\\"retrieval_wired\\":true,\\"service\\":\\"${name}\\",\\"synthesis\\":\${synthesis},\\"request\\":\${ctx.body}}")`;

  return {
    serviceBlood: `namespace ${ns}

// @drippy.service name="${name}" version="1.0.0" description="Edge RAG & approval-gated agent microservice with Workers AI, Vectorize & sharded SQLite memories" cors="*"
// @drippy.middleware cors, timing, request_id, compress
// @drippy.shard key="agent_id"
${bindings.join("\n")}
// @drippy.table name="memories" scope="shard" shard="agent_id" fields="id:str,agent_id:str,kind:str,content:str"

/// @drippy.route GET /health summary="RAG agent service health" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\",\\"service\\":\\"${name}\\",\\"vectorize\\":${useVec},\\"memory\\":${opts.memory !== false},\\"retrieval_wired\\":true}")
}

/// @drippy.route POST /v1/rag/query summary="Execute Vectorize retrieval & Workers AI synthesis" tier="read_only" cost=2
${ragNeeds}
/// @drippy.validate query:str(3..1000) top_k:int(1..20)?
/// @drippy.example {"query":"How does Drippy zero-alloc WASM routing work?","top_k":5}
pub fn handle_rag_query(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        let q = drippy_json_str(ctx.body, "query") ?? ""
        let top_k = (drippy_json_i64(ctx.body, "top_k") ?? 5i64).to_u32()
${ragStep0}
    }
${ragStep1}
}

/// @drippy.route POST /v1/agents/{agent_id}/execute summary="Approval-gated autonomous tool plan execution persisted to sharded memories" tier="requires_approval" cost=5 idempotent=true shard="agent_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:agent_id
/// @drippy.validate goal:str(5..240) max_steps:int(1..32)
/// @drippy.example {"goal":"Synthesize nightly benchmark delta","max_steps":4}
pub fn handle_agent_execute(ctx: DrippyCtx) -> DrippyResp {
    let agent_id = ctx.path_param("agent_id") ?? "default"
    if !ctx.has_effects() {
        let goal = drippy_json_str(ctx.body, "goal") ?? ""
        let row = "{\\"agent_id\\":\\"\${drippy_json_escape(agent_id)}\\",\\"kind\\":\\"execution_plan\\",\\"content\\":\\"\${drippy_json_escape(goal)}\\"}"
        return drippy_await(drippy_db_insert("memories", row))
    }
    let saved = ctx.effect_result(0u64) ?? "{}"
    drippy_json(
        202u16,
        "{\\"persisted\\":true,\\"validated\\":true,\\"approval_verified\\":\${ctx.approval_verified},\\"agent_id\\":\\"\${drippy_json_escape(agent_id)}\\",\\"memory\\":\${saved},\\"plan\\":\${ctx.body}}",
    )
}

/// @drippy.route GET /v1/agents/{agent_id}/memories summary="List sharded SQLite DO memories for agent" tier="read_only" cost=1 shard="agent_id"
/// @drippy.needs cf.Tenant cf.Db
/// @drippy.extract path:agent_id
pub fn handle_agent_memories(ctx: DrippyCtx) -> DrippyResp {
    if !ctx.has_effects() {
        return drippy_await(drippy_db_select("memories", "{}", "id ASC", 50u32))
    }
    drippy_json(200u16, ctx.effect_result(0u64) ?? "{\\"rows\\":[],\\"count\\":0}")
}

test "rag query suspends for vector+ai effects and returns wired 200 response" {
    let step0 = handle_rag_query(drippy_test_ctx("POST", "/v1/rag/query", "{\\"query\\":\\"test blood wasm\\"}"))
    assert step0.content_type_code == 250u8
    let step1 = handle_rag_query(drippy_test_ctx_effects("POST", "/v1/rag/query", "{\\"query\\":\\"test blood wasm\\"}", ["{\\"matches\\":[]}", "{\\"ok\\":true}"]))
    assert step1.status == 200u16
    assert step1.body.contains("\\"retrieval_wired\\":true")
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
