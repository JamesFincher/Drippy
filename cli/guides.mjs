/**
 * Single source of truth for Drippy + Blood 0.0.25 AI-agent documentation.
 * Imported directly by BOTH `drippy guide` CLI (Node.js) and the hosted Cloudflare Worker
 * (`/`, `/llms-full.txt`, `/guide`, `/guide/:topic`, `/skill.md`, `/install.sh`).
 */

export { BLOOD_VERSION, DRIPPY_VERSION } from "./version.mjs";
import { BLOOD_VERSION, DRIPPY_VERSION } from "./version.mjs";
export const DRIPPY_REPO = "JamesFincher/Drippy";

export const GUIDE_TOPICS = {
  overview: {
    summary: "Quickstart: install Blood + Drippy, 5 Blood laws, single-file service.blood, CLI verbs",
    body: `# Drippy (${DRIPPY_VERSION}) + Blood (${BLOOD_VERSION}) Overview

Drippy is a **Cloudflare-first, formally verified, AI-native microservice printer** compiled from **Blood ${BLOOD_VERSION}** to zero-import WebAssembly (\`<70 KB\` gzipped per printed microservice; \`3.19x-5.10x\` faster than Hono 5.0.6 on stateless \`workerd\` routing & dynamic JSON CPU).

## 1. Install Both Blood and Drippy (One Command)
\`\`\`sh
curl -fsSL https://raw.githubusercontent.com/${DRIPPY_REPO}/main/install.sh | sh
export PATH="$HOME/.drippy/bin:$HOME/.blood/bin:$PATH"
\`\`\`

## 2. Print, Verify, and Deploy a Single-File Microservice (or Multi-Service Fabric)
\`\`\`sh
drippy print api my-notes --name my-notes
drippy verify my-notes --e2e --strict  # Blood check + lint + @budget 0-alloc + pkg/verify + auto E2E + <150KB WASM gate
drippy dev my-notes                    # Local Cloudflare workerd on http://127.0.0.1:8787
drippy login                           # Authenticate Cloudflare \`cf\` CLI (\`npm i -g cf\`)
drippy secrets push my-notes --env prod --generate-approval-secret
drippy deploy my-notes --env prod --dry-run --canary
\`\`\`

Multi-service workspace (\`fabric.blood\`):
\`\`\`sh
drippy print fabric acme-mesh
drippy build --fabric && drippy verify --fabric && drippy dev --fabric
drippy deploy --fabric --env staging && drippy preview --fabric
\`\`\`

## 3. Minimal Single-File \`service.blood\` (100% Valid Blood ${BLOOD_VERSION})
\`\`\`blood
namespace my_notes

// @drippy.service name="my-notes" version="0.1.0" assets="./public" cors="*"
// @drippy.domain "api.example.com"
// @drippy.middleware cors, timing, request_id, compress
// @drippy.binding kind="sql" name="NOTES_DB"
// @drippy.binding kind="blob" name="ATTACHMENTS"
// @drippy.table name="notes" scope="global" fields="id:str,title:str,priority:u8"

/// @drippy.route GET /health summary="Health check" tier="read_only" cost=1
/// @drippy.returns status=200 description="Service health status"
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route POST /v1/notes summary="Create note" tier="mutating" cost=3 idempotent=true
/// @drippy.validate title:str(3..120) priority:int(1..5)
/// @drippy.example {"title":"Ship v0.6.0","priority":1}
pub fn handle_create_note(ctx: DrippyCtx) -> DrippyResp {
    if ctx.dry_run { return drippy_json(200u16, "{\\"dry_run\\":true,\\"body\\":\${ctx.body}}") }
    drippy_json(201u16, "{\\"created\\":true,\\"note\\":\${ctx.body}}")
}
\`\`\`

## 4. Blood ${BLOOD_VERSION} Five Core Laws (Memorize Before Writing Code)
1. **Ownership:** Params borrow by default; mark mutations \`mut\` and moves \`move\` at BOTH signature and call sites (\`f(mut x)\`, \`f(move y)\`). \`let\` is mutable by default — NEVER write \`let mut\`.
2. **Methods & Lengths:** Call \`.len()\` (not \`.len\`), use dot paths \`std.json.Value\` (NEVER \`::\`), and \`x.to_u64()\` (NEVER \`as\`).
3. **Enums & Option/Result:** Always dot-prefix variants: \`.Some(v)\`, \`.None\`, \`.Ok(v)\`, \`.Err(e)\`, \`if x is .Some(v) { ... }\`. Never write bare \`Some(x)\`.
4. **Errors & Effects:** \`fn f() -> T needs { S } fails { E }\`; propagate with \`?\`, default with \`??\`, catch with \`try expr\` returning \`Result<T, E>\`.
5. **Comments & Strings:** \`//\` and \`///\` only (no \`/* */\`). \`///\` MUST attach directly above a declaration (no blank line). Interpolate with \`"$x"\` or \`"\${expr}"\`; escape literal dollar as \`$$\`.

## 5. CLI Verbs & Control-Plane MCP
- \`drippy print <api|ledger|webhook-hub|realtime-room|rag-agent|fabric> [dir] [--name NAME]\`
- \`drippy build [service.blood|dir] [--fabric]\` — compiles \`.drippy/<svc>/\` (WASM, Worker, \`cloudflare.config.ts\`, \`wrangler.jsonc\`, SQL, OpenAPI/MCP/TS+Py SDKs)
- \`drippy verify [service.blood|dir] [--e2e] [--strict] [--fabric]\` — runs \`blood check\`, \`blood lint\`, \`blood test\`, \`@budget\`, \`pkg/verify\`, auto-generated E2E tests, WASM size gate
- \`drippy diff <old.blood> <new.blood>\` / \`drippy diff [dir] --infra [--env prod]\` — contract/schema safety diff or Cloudflare infra provisioning diff
- \`drippy login\` — authenticate Cloudflare \`cf\` CLI for control-plane deploys
- \`drippy secrets push [dir] [--env dev|staging|prod] [--dry-run] [--generate-approval-secret]\` — validate & push Cloudflare secrets
- \`drippy dev [dir] [--port 8787] [--fabric]\` — runs locally on Cloudflare \`workerd\`
- \`drippy deploy [dir] [--env dev|staging|prod] [--dry-run] [--canary] [--fabric]\` — verifies, provisions via \`cf\`, takes D1 Time Travel backup, deploys, and runs canary with auto-rollback
- \`drippy preview --fabric\` / \`drippy destroy [dir] --env preview\` — ephemeral branch previews and safe teardown
- \`drippy replay <trace_id>\` — generates a deterministic, PII-redacted Blood ${BLOOD_VERSION} regression test from a Flight Recorder trace
- \`drippy mcp\` — starts the Drippy Control-Plane MCP Server (JSON-RPC 2.0 over stdio) for AI agents
- \`drippy guide [topic|list|full] [--json]\` — offline manual for both Blood ${BLOOD_VERSION} and Drippy ${DRIPPY_VERSION}
`,
  },

  blood: {
    summary: "Complete Blood 0.0.25 language, types, ownership, stdlib, JSON, pkg/verify & @budget reference",
    body: `# Blood ${BLOOD_VERSION} Language & Verification Reference for AI Agents

Blood is a statically typed, memory-safe systems language with algebraic effects (\`needs\`/\`provide\`), refinement types (\`where self\`), built-in finite-state model checking (\`pkg/verify\`), and zero-allocation traps (\`@budget\`). It compiles cleanly to native binaries AND zero-import WebAssembly (\`wasm32-unknown-unknown\`).

## Package & Namespaces
- Every package has \`package.blood\`: \`Package { name: "app", version: "0.1.0", entry: "app.main" }\`.
- Each \`.blood\` file starts with \`namespace app\` (no \`import\` statements — use full paths like \`std.text.damerau_levenshtein\`, \`std.bytes.Bytes\`, \`std.json.Value\`, or prelude types \`Vec\`, \`Option\`, \`Result\`, \`Map\`, \`Eq\`).
- Visibility: \`pub\` exports items/fields; \`priv\` scopes to package/namespace (sibling files in the same namespace call \`priv\` free functions by bare name).

## Primitive Types, Refinement Types & Structs/Enums
- Integers & floats: \`u8\`, \`u16\`, \`u32\`, \`u64\`, \`i8\`, \`i16\`, \`i32\`, \`i64\`, \`f32\`, \`f64\`, \`bool\`, \`str\`.
- Suffix ambiguous literals: \`0u8\`, \`200u16\`, \`1u32\`, \`0u64\`, \`-1i32\`.
- No \`as\` casts: use \`.to_u8()\`, \`.to_u16()\`, \`.to_u32()\`, \`.to_u64()\`, \`.to_i32()\`, \`.to_i64()\`.
- Slices & collections: \`[u8]\` (borrowed byte slice), \`[u8; 64]\` (fixed stack array), \`Vec<T>\`, \`Option<T>\`, \`Result<T, E>\`, \`std.bytes.Bytes\`.
- Refinement types: \`pub type Priority = u8 where self >= 1u8 && self <= 5u8\` (\`Priority.check(n)\` returns \`Option<Priority>\`).
- Structs & enums:
\`\`\`blood
@derive(Copy, Eq, Hash, Show)
pub enum Status { Open, InProgress, Done }

@derive(Eq, Show)
pub struct Task {
    pub id: str
    pub title: str
    pub priority: u8 = 2u8
    pub status: Status = .Open
}
\`\`\`
- Struct update syntax: \`Task { priority: 1u8, ..old }\`.
- Methods: \`pub fn Task.is_done(t: Task) -> bool { t.status == .Done }\`.

## Control Flow, Pattern Matching & Loops
- \`if x is .Some(v) { ... }\` and \`let .Some(v) = x else { return ... }\`.
- \`match x { .Open => 0u8, .InProgress => 1u8, .Done => 2u8 }\` (exhaustive).
- Loops: \`while i < n { i = i + 1u64 }\`, \`for i in 0u64..n { ... }\`, \`for x in xs { ... }\`, \`for x in mut xs { ... }\`, \`for x in move xs { ... }\`.
- Omit semicolons; last expression is the return value.

## Ownership & Borrowing
- \`let\` bindings are mutable by default (never \`let mut\`).
- Function parameters are read-only borrows unless annotated \`mut\` or \`move\`; repeat \`mut\`/\`move\` at call sites.
- \`@derive(Copy)\` makes small structs/enums copyable; affine types (like \`str\`, \`Vec<T>\`) move or \`.clone()\`.
- Views (\`view T\`) cannot escape their borrowed owner; call \`.to_owned()\` or \`.clone()\` when storing.

## Strings, Bytes & JSON (\`std.bytes\`, \`std.text\`, \`std.json\`)
- String interpolation: \`"hello $name"\` or \`"count=\${xs.len()}"\`. Escape literal dollar as \`$$\`.
- Build strings efficiently with \`std.bytes.Bytes\`:
\`\`\`blood
let b = std.bytes.Bytes.with_capacity(128u64)
b.push_str("hello ")
b.push_byte(33u8)
let s = std.text.from_utf8_lossy(b.view_of())
\`\`\`
- Dynamic JSON DOM (\`std.json.Value\`):
  - Parse: \`let res: Result<std.json.Value, std.json.Bad> = try std.json.Value.parse(text)\`
  - Inspect: \`val.is_object()\`, \`val.is_array()\`, \`val.is_bool()\`, \`val.is_null()\`, \`val.get_view("key")\` -> \`Option<view Value>\`, \`v.as_str()\`, \`v.as_i64()\`, \`v.as_bool()\`, \`v.encode()\`.
  - Struct JSON: \`@derive(std.Json)\` + \`std.json.decode<MyStruct>(text)\` + \`std.json.encode(val)\`.
- Fuzzy typo matching: \`std.text.damerau_levenshtein(a, b, max_dist)\` -> \`Option<u64>\`.

## Built-In Formal Verification & Performance Traps
- **Unit tests:** \`test "description" { assert 1u64 + 1u64 == 2u64 }\`.
- **Zero-allocation trap:** Put \`@budget(max_heap_allocs: 0, max_buffer_copies: 0)\` on a test wrapper function calling your hot-path function.
- **Finite-state model checking (\`pkg/verify\`):** Implement \`verify.Model<State, Action>\` and assert \`verify.spec<M, S, A>(model).try_explore(.{ name: "..." }).verdict.assert_proved()\`. Prove the checker catches bugs with \`verify.breaks("mutant_name", res.verdict, .{}).assert_caught()\`.
- **Shrinking property tests:** \`verify.property(.{ name: "...", seed: 42, trials: 200 }) { mut t => ... }\`.
- **Fault injection:** \`provide { std.sim.SimDisk, std.sys.SimFs, std.sys.Clock.Fixed } { std.sim.Disk.faults(.{ eio_at: 2, space: 0 }); ... }\`.

## Blood CLI Quick Reference
- \`blood --json check\` — fast incremental type/ownership check (target: \`0\` diagnostics)
- \`blood lint --json\` — soundness, dead-code & style linter (target: \`0\` findings)
- \`blood test\` — runs tests, \`pkg/verify\` proofs, \`@budget\` traps, and property tests
- \`blood bench --samples 15\` — statistical \`-O3\` microbenchmarks with peak RSS
- \`blood build <pkg> --target wasm32-unknown-unknown --emit cdylib --opt 3 --lto full -o out.wasm\`
- \`blood show <sym> --sig\` / \`blood map --outline --sig\` / \`blood guide <topic>\`
`,
  },

  spec: {
    summary: "Drippy BloodSpec directives, pure-intent aliases, auth/MCP OAuth/WAF/guard/events, DrippyCtx & validation",
    body: `# Drippy BloodSpec Reference (\`service.blood\`)

A Drippy microservice is a **single valid Blood ${BLOOD_VERSION} file** (\`service.blood\`). Because Blood ${BLOOD_VERSION} reserves \`@\` for compiler-builtin attributes (\`@derive\`, \`@export\`, \`@budget\`, \`@inline\`, \`@overflow\`), Drippy uses structured Blood comments (\`// @drippy.*\` at file top, \`/// @drippy.*\` directly attached to route handler functions) so \`blood check\`, \`blood lint\`, \`blood test\`, and \`blood lsp\` all work natively with zero custom syntax hacks.

## 1. Service-Level Directives (Top of \`service.blood\`, using \`// @drippy.*\`)
- \`// @drippy.service name="my-api" version="0.1.0" description="..." assets="./public" cors="*" placement="smart" auth="required|public|optional"\`
  - \`name\`: lowercase kebab-case (\`^[a-z][a-z0-9-]{1,62}$\`)
  - \`assets\`: optional relative directory (no \`..\` traversal) mounted via Cloudflare Workers Static Assets (\`runWorkerFirst: false\` by default so static CDN assets serve directly)
  - \`cors\`: CORS \`Access-Control-Allow-Origin\` value (default \`"*"\`)
  - \`placement\`: optional \`"smart"\` for Cloudflare Smart Placement
  - \`auth\`: default route authentication mode — \`"required"\` (Bearer/JWT/OAuth required), \`"public"\` (unauthenticated access allowed), or \`"hmac"\` (HMAC-SHA256 webhook signature without Bearer token). Can be overridden per route.
- \`// @drippy.middleware cors, timing, request_id, compress\`
  - \`cors\`: automatic CORS headers + \`OPTIONS 204\`
  - \`timing\`: \`Server-Timing: drippy;dur=...\` + \`X-Response-Time-Us\`
  - \`request_id\`: propagates valid \`X-Request-Id\` or generates UUIDv4
  - \`compress\`: gzip \`CompressionStream\` when \`Accept-Encoding: gzip\` and body >= 1024 B (skips SSE)
- \`// @drippy.table name="items" scope="global|shard|do" shard="tenant_id" fields="id:str,title:str,priority:u8"\`
  - Generates deterministic SQLite/D1 DDL (with automatic \`CREATE INDEX IF NOT EXISTS\` on shard/filter keys) in \`.drippy/<svc>/migrations/0001_init.sql\`.
  - \`scope="global"\` provisions a Cloudflare D1 database; \`scope="shard"\` stores per-tenant rows in \`DrippyShardDO\` SQLite; \`scope="do"\` stores rows purely in \`DrippyServiceDO\` SQLite with **no D1 database required**.
  - Allowed column types: \`str\`, \`u8\`, \`u16\`, \`u32\`, \`u64\`, \`i32\`, \`i64\`, \`f64\`, \`bool\`, \`json\`.
- \`// @drippy.shard key="tenant_id" [jurisdiction="eu|fedramp"]\` — configures per-tenant Sharded SQLite Durable Object isolation and optional data-residency jurisdiction.
- \`// @drippy.upcast table="items" from=1 to=2\` — declares lazy Blood WASM schema evolution (\`drippy_upcast_entity\`) across entity versions.
- \`// @drippy.secret STRIPE_WEBHOOK_SECRET [store="worker_secret|secrets_store" store_id="..."]\` — declares required Cloudflare secret by name (never commit secret values!).
- **Pure-Intent Storage & Platform Bindings (\`// @drippy.binding\`):** Write cloud-agnostic pure-intent names OR Cloudflare names — Drippy maps them automatically:
  - \`sql\` <-> \`d1\` (Cloudflare D1 SQLite)
  - \`blob\` <-> \`r2\` (Cloudflare R2 object storage)
  - \`postgres\` <-> \`hyperdrive\` (Cloudflare Hyperdrive pooled PostgreSQL)
  - \`vector\` <-> \`vectorize\` (Cloudflare Vectorize embeddings)
  - Plus \`kv\` (Workers KV), \`queue\` (Cloudflare Queues), \`ai\` (Workers AI), \`email\` (Cloudflare Email Routing/Sending), and stateful \`state\` (\`// @drippy.state key="tenant_id"\`) & \`pubsub\` (\`// @drippy.pubsub key="room_id" resumable=true\`).
  - Example: \`// @drippy.binding kind="sql" name="APP_DB"\`, \`// @drippy.binding kind="blob" name="UPLOADS"\`, \`// @drippy.binding kind="postgres" name="PG_DB"\`, \`// @drippy.binding kind="vector" name="EMBEDDINGS"\`.
- **Domains & DNS (\`// @drippy.domain\`):** \`// @drippy.domain "api.example.com" [zone="example.com"] [saas=true]\` — auto-configures custom domains, preview branch subdomains (\`<branch>.preview.<domain>\`), and Cloudflare for SaaS custom hostnames.
- **OIDC / JWKS Auth (\`// @drippy.auth\`):** \`// @drippy.auth jwks="https://issuer.example.com/.well-known/jwks.json" issuer="https://issuer.example.com" audience="my-api"\` — verifies RS256/ES256 JWTs in Cloudflare Web Crypto (rejecting \`alg: "none"\`, expired tokens, and audience mismatches).
- **OAuth 2.1 MCP Server (\`// @drippy.mcp\`):** \`// @drippy.mcp oauth=true scopes="read,write"\` — enables RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, Dynamic Client Registration (DCR), and PKCE \`S256\` OAuth 2.1 for \`POST /mcp\`.
- **Edge Security & Perimeter Directives:**
  - \`// @drippy.waf rate="100/min" action="block|managed_challenge|log"\` (service-wide or per-route)
  - \`// @drippy.guard countries="US,CA" deny_countries="KP" min_bot_score=30 mtls=true asns="13335"\` — runtime \`request.cf\` geo/ASN/bot-score/mTLS enforcement (service-wide or per-route)
  - \`// @drippy.access group="eng@example.com" policy="allow|block"\` — Cloudflare Zero Trust Access policy
  - \`// @drippy.ai_security pii=true prompt_injection=true\` — Cloudflare AI Security / AI Gateway guardrails
- **Event Triggers, Containers & Multi-Service Mesh:**
  - \`// @drippy.on_r2_upload bucket="UPLOADS" queue="UPLOADS_EVENTS" prefix="incoming/" suffix=".pdf"\` — R2 Event Notification -> Queue consumer
  - \`// @drippy.on_email domain="example.com" address="support@example.com"\` — Cloudflare Email Routing worker trigger + MX/SPF/DKIM/DMARC DNS planning
  - \`// @drippy.container "./Dockerfile" port=8080 max_instances=10 instance_type="lite"\` — Cloudflare Containers sidecar
  - \`// @drippy.use service="billing-ledger" binding="BILLING_LEDGER_SVC"\` — zero-latency Cloudflare Service Binding RPC to another service in a \`fabric.blood\` mesh

## 2. Route-Level Directives (Directly above \`pub fn handle_*(ctx: DrippyCtx) -> DrippyResp\`)
- \`/// @drippy.route METHOD /path/{param} summary="..." tier="read_only|mutating|requires_approval" cost=1 idempotent=true sse=true cache_ttl=60 auth="required|public|hmac" verify_hmac="WEBHOOK_SIGNING_SECRET" hmac_header="X-Webhook-Signature"\`
  - Methods: \`GET\`, \`POST\`, \`PUT\`, \`PATCH\`, \`DELETE\`, \`OPTIONS\`.
  - Precedence: exact static segments always match before \`{param}\` segments; \`..\` traversal is rejected with zero heap allocations.
  - \`auth\`: overrides service auth mode (\`"required"\`, \`"public"\`, or \`"hmac"\`).
  - \`verify_hmac\` & \`hmac_header\`: enforces Web Crypto HMAC-SHA256 verification of the configured signature header (default \`X-Webhook-Signature\`, or custom e.g. \`hmac_header="X-Hub-Signature-256"\` / \`Stripe-Signature\`) with \`v1=<hex>\` or \`sha256=<hex>\` over raw request bytes against the named secret BEFORE entering the Durable Object or invoking the handler (fail-closed \`401 INVALID_WEBHOOK_SIGNATURE\`). Routes with \`verify_hmac\` (or \`auth="hmac"\`) accept valid HMAC-only webhooks without requiring an \`Authorization: Bearer\` token.
  - Dry-run isolation: \`?dry_run=true\` on any \`mutating\` or \`requires_approval\` route runs routing + \`@drippy.validate\`, then returns a kernel-synthesized \`200\` preview WITHOUT invoking the user handler or writing to SQLite Durable Object state.
  - Idempotency & budgets: generated services include \`DrippyServiceDO\` (atomic Cloudflare SQLite Durable Object) enforcing serialized per-principal budgets and principal+method+path+canonical-request-bound \`Idempotency-Key\` replay / \`409\` conflict detection with zero unexpired eviction (\`503\` fail-closed under capacity saturation).
  - MCP extractor propagation: \`POST /mcp\` \`tools/call\` forwards outer HTTP query params, headers (including \`X-Webhook-Signature\`), cookies, and declared \`@drippy.extract query:*\` JSON arguments into the tool handler's \`DrippyCtx\`.
- \`/// @drippy.extract path:id query:fields header:X-Agent-Format cookie:session_id\`
  - Documents parameters in OpenAPI 3.1 + MCP schemas and verifies \`path:<name>\` matches the route pattern.
- \`/// @drippy.validate title:str(3..120) priority:int(1..5) status:enum(open|done)? tags:array? active:bool?\`
  - Auto-generates strict RFC 8259 JSON validation + Damerau-Levenshtein key & enum typo suggestions + \`repair_patch\` \`422\` responses in Blood WASM!
  - Append \`?\` to mark any field optional.
- \`/// @drippy.example {"title":"Ship edge service","priority":1}\` — embedded in OpenAPI 3.1, \`422\` recovery hints, and auto-tested by \`drippy verify --e2e --strict\`.
- \`/// @drippy.returns status=201 description="Created item response"\` — documents explicit response status/schema in OpenAPI 3.1 & generated TS/Python clients.
- \`/// @drippy.needs cf.Tenant cf.Db service.billing-ledger ext.CustomSdk\` — declares required Cloudflare effects, mesh service dependencies, and typed external SDK capabilities (\`ext.<Name>\`).
- Route-level \`/// @drippy.waf\`, \`/// @drippy.guard\`, \`/// @drippy.access\`, \`/// @drippy.cache\`, \`/// @drippy.mutation\`, \`/// @drippy.deprecated\` attach directly to individual routes.

## 3. Built-In Blood SDK Inside Every Printed Service
- **Request context (\`ctx: DrippyCtx\`):**
  - \`ctx.method\`, \`ctx.path\`, \`ctx.principal\`, \`ctx.scope\`, \`ctx.dry_run\`, \`ctx.approval_verified\`, \`ctx.body\`, \`ctx.step\`
  - \`ctx.path_param("id")\` -> \`Option<str>\`
  - \`ctx.query_param("fields")\` -> \`Option<str>\` (full WHATWG \`URLSearchParams\` parity for \`%\`, \`+\`, and bare params)
  - \`ctx.header("x-agent-format")\` -> \`Option<str>\` (lowercase header names; \`authorization\`/\`cookie\` stripped from raw header map)
  - \`ctx.cookie("session_id")\` -> \`Option<str>\`
  - \`ctx.has_effects()\` -> \`bool\` (\`true\` on capability resumption step) & \`ctx.effect_result(0u64)\` -> \`Option<str>\` (**per-step reset**: each \`drippy_await\` / \`drippy_await_all\` resumption increments \`ctx.step\` and resets \`ctx.effect_results\` to contain ONLY the results from the immediately preceding step, indexed \`0u64..N-1\`)
- **Typed \`@drippy.table\` & Host Binding Helpers (Zero Host WASM Imports, Verified by \`drippy_cap_step\`):**
  - Suspension: \`drippy_await(eff)\` / \`drippy_await_all([eff1, eff2])\` (multi-effect table batches run atomically in a single SQLite/D1 transaction)
  - \`@drippy.table\` & SQL: \`drippy_db_insert(table, row_json)\`, \`drippy_db_upsert(table, row_json)\`, \`drippy_db_select(table, filter_json, order_by, limit)\`, \`drippy_db_get(table, id)\`, \`drippy_db_update(table, id, patch_json)\`, \`drippy_db_delete(table, id)\`, \`drippy_sql_query(binding, sql, params_json)\`, \`drippy_sql_exec(binding, sql, params_json)\` (enforces \`@drippy.table\` column whitelist, \`<= 100\` bound SQLite parameters per query, read-only \`SELECT\`/\`WITH\` on \`drippy_sql_query\`, and strict separation of sync DO SQLite \`transactionSync\` vs async external I/O)
  - Exact JSON return shapes in \`ctx.effect_result(i)\`:
    - \`drippy_db_get\`: \`{"found":true|false,"row":{...}|null}\`
    - \`drippy_db_select\`: \`{"rows":[...],"count":N}\`
    - \`drippy_db_insert\` / \`drippy_db_upsert\`: flat hydrated row JSON \`{"id":"...","col":...}\`
    - \`drippy_db_update\`: \`{"updated":true|false,"row":{...}|null}\`
    - \`drippy_db_delete\`: \`{"deleted":true|false,"id":"..."}\`
    - \`drippy_kv_get\`: \`{"key":"...","found":true|false,"value":"..."|null}\`
  - Bindings & Peer RPC: \`drippy_kv_get\` / \`drippy_kv_put\` / \`drippy_kv_delete\`, \`drippy_r2_get\` / \`drippy_r2_put\` / \`drippy_r2_put_typed\` / \`drippy_r2_delete\`, \`drippy_queue_send\`, \`drippy_ai_run\`, \`drippy_vector_query\` / \`drippy_vector_upsert\`, \`drippy_rpc_query\` / \`drippy_rpc_mutate\` / \`drippy_service_call\`
  - JSON getters: \`drippy_json_str(json_src, key)\`, \`drippy_json_i64(json_src, key)\`, \`drippy_json_bool(json_src, key)\`, \`drippy_json_raw(json_src, key)\` (extracts raw JSON substring for nested objects/arrays/scalars)
- **Response constructors (\`-> DrippyResp\`):**
  - \`drippy_json(200u16, "{\\"ok\\":true}")\`
  - \`drippy_text(200u16, "hello")\`
  - \`drippy_html(200u16, "<h1>Hi</h1>")\`
  - \`drippy_sse("event: ready\\nid: 1\\ndata: {\\"ok\\":true}\\n\\n")\`
  - \`drippy_json_escape(s)\` — RFC 8259 escaper covering \`U+0000..=U+001F\`.
- **Testing helpers:** \`drippy_test_ctx("GET", "/health", "")\` and \`drippy_test_ctx_effects("POST", "/v1/items", "{}", ["{\\"id\\":\\"i1\\"}"])\` for inline \`test "..." { ... }\` blocks in \`service.blood\`.

## 4. Built-In Endpoints Automatically Generated for Every Printed Service
- \`GET /openapi.json\` (OpenAPI 3.1.0), \`GET /llms.txt\`, \`GET /.well-known/agent.json\`, \`GET /docs\`
- \`POST /mcp\` (JSON-RPC 2.0 MCP server exposing every \`@drippy.route\` as a typed MCP tool, with optional OAuth 2.1 PKCE via \`@drippy.mcp oauth=true\`)
- \`POST /v1/auth/realtime-ticket\` (alias \`POST /_auth/ws-ticket\` — mints short-lived \`<= 300s\` HMAC-signed \`rtk1.\` tickets / \`HttpOnly\` \`drippy_session\` cookies for browser \`EventSource\` \`?ticket=rtk1...\` and \`WebSocket\` \`Sec-WebSocket-Protocol: drippy-realtime, drippy-ticket.rtk1...\`; raw API keys in query strings always fail closed with \`401\`)
- \`GET /_bench/router\` (loopback \`DRIPPY_DEV_MODE=true\` only — benchmarks the service's specialized O(1) Blood WASM router!)
`,
  },

  blueprints: {
    summary: "All 5 `drippy print` verified starter microservice blueprints and flags",
    body: `# Drippy Microservice Starter Blueprints (\`drippy print\`)

Every blueprint prints a standalone, valid Blood ${BLOOD_VERSION} \`service.blood\` starter template that compiles to \`<70 KB\` gzipped WASM, passes \`drippy verify\` (\`0\` check diagnostics, \`0\` lint findings, \`@budget\` zero-alloc, \`pkg/verify\` proofs), and runs on Cloudflare \`workerd\` with real O(1) WASM routing, \`@drippy.validate\` self-healing \`422\`, Web Crypto Bearer/HMAC auth, and atomic SQLite Durable Object budgets & idempotency. The \`ledger\` blueprint executes live sharded SQLite DO double-entry transfers, \`simulate\`/\`stage\`/\`commit\`/\`abort\`/\`undo\`, and atomic outbox in \`v0.4.0\`. Queue dispatch, WebSockets Hibernation, and Vectorize RAG retrieval wire in \`v0.5.0-v0.6.0\`.

1. **REST + MCP + SSE + Static Assets Starter API**
   \`\`\`sh
   drippy print api my-api --name my-api
   \`\`\`
2. **Sharded Ledger Starter Blueprint (approval + idempotency enforced)**
   \`\`\`sh
   drippy print ledger billing-ledger --name billing-ledger --shard tenant_id
   \`\`\`
3. **HMAC-SHA256 Signature-Verified Webhook Hub Starter**
   \`\`\`sh
   drippy print webhook-hub hooks --name webhook-hub --providers stripe,github
   \`\`\`
4. **SSE Room Starter Blueprint**
   \`\`\`sh
   drippy print realtime-room chat --name chat-room --resumable
   \`\`\`
5. **Edge RAG & Approval-Gated Agent Starter Blueprint**
   \`\`\`sh
   drippy print rag-agent agent-svc --name rag-agent --vectorize --ai-search --memory
   \`\`\`

Pass \`--force\` to overwrite an existing \`service.blood\`.
`,
  },

  verify: {
    summary: "Formal verification (`drippy verify --e2e --strict`), @budget zero-alloc traps, pkg/verify & WASM size gate",
    body: `# Verification & Auto-Testing Gates (\`drippy verify\`)

Running \`drippy verify [service.blood|dir] [--e2e] [--strict]\` compiles \`.drippy/<svc>/\` and enforces automated external gates before writing \`.drippy/verify-report.json\`:
1. **Blood Type & Ownership Check:** \`blood --json check\` must exit \`0\` with \`0\` diagnostics.
2. **Blood Soundness & Style Lint:** \`blood lint --json\` must report \`0\` findings.
3. **Blood Tests & Formal Proofs (\`blood test\`):**
   - Runs all inline \`test "..." { ... }\` blocks in \`service.blood\`.
   - Enforces \`@budget(max_heap_allocs: 0, max_buffer_copies: 0)\` on the service's dynamically generated O(1) prefix router.
   - Runs \`pkg/verify\` finite-state model checking + \`verify.breaks\` mutant checks proving \`ReadOnly\` isolation, \`RequiresApproval\` gating, and \`dry_run\` purity.
4. **Zero-Import WASM Contract Extraction:** Instantiates \`.drippy/<svc>/drippy.wasm\` in WebAssembly with \`{}\` (zero host imports) to materialize \`contracts/{openapi.json,llms.txt,agent.json,mcp-manifest.json,client.ts,client.py}\`.
5. **Binary Footprint Gate:** Enforces Workers Paid tiered gzip-9 \`drippy.wasm\` budgets (\`< 100 KB\` / \`102,400 B\` lean \`api\`, \`< 150 KB\` / \`153,600 B\` standard blueprints, \`< 250 KB\` / \`256,000 B\` full kitchen-sink service). Standard printed services compile to \`~64-85 KB\` gzipped.
6. **Auto-Generated E2E & Strict Examples (\`--e2e\`, \`--strict\`):**
   - \`--strict\` fails verification if any \`@drippy.validate\` route omits a valid \`@drippy.example\`.
   - \`--e2e\` executes the auto-generated \`.drippy/<svc>/generated.e2e.test.mjs\` suite against the compiled WASM and contracts (including \`422\` self-healing repair checks and dry-run isolation).
   - \`drippy replay <trace_id>\` converts a production Flight Recorder trace into a deterministic, PII-redacted Blood ${BLOOD_VERSION} regression test you can commit directly into \`service.blood\`.
`,
  },

  deploy: {
    summary: "Cloudflare `cf` CLI control plane: login, secrets, infra diff, canary deploy, destroy, replay & `drippy mcp`",
    body: `# Local Development & Cloudflare \`cf\` CLI Control Plane

## 1. Local Development on Cloudflare \`workerd\`
\`\`\`sh
drippy dev my-notes --port 8787
drippy dev --fabric                # Multi-service local mesh
\`\`\`
Starts \`wrangler dev -c .drippy/my-notes/wrangler.jsonc --var DRIPPY_DEV_MODE:true\` bound to \`127.0.0.1\`. Loopback dev keys (\`drippy_dev_ro_key\`, \`drippy_dev_std_key\`, \`drippy_dev_admin_key\`) are active ONLY when \`DRIPPY_DEV_MODE="true"\` AND hostname is \`127.0.0.1\` / \`localhost\` / \`[::1]\`.

## 2. Zero-Manual-Setup Cloudflare Control Plane (\`cf\` CLI)
Install the Cloudflare \`cf\` CLI (\`npm i -g cf\`) and authenticate once:
\`\`\`sh
drippy login
\`\`\`
Drippy generates typed \`cloudflare.config.ts\` (with append-only Durable Object migrations \`v1 -> v2\`) and orchestrates the full lifecycle via \`cf\`:
\`\`\`sh
# Inspect contract/schema evolution AND Cloudflare infra diff before touching prod
drippy diff old/service.blood new/service.blood
drippy diff my-notes --infra --env prod

# Check & push required secrets (or auto-generate DRIPPY_APPROVAL_SECRET)
drippy secrets push my-notes --env prod --generate-approval-secret

# Verify -> provision D1/R2/KV/Queues/DNS/perimeter -> D1 Time Travel bookmark -> deploy -> canary
drippy deploy my-notes --env dev --dry-run
drippy deploy my-notes --env staging --canary
drippy deploy my-notes --env prod --canary

# Tear down ephemeral preview environments (refuses \`prod\` without explicit confirmation)
drippy destroy my-notes --env preview
\`\`\`
- Every deploy writes idempotent resource IDs to \`.drippy/deploy-state.<env>.json\`, snapshots a D1 Time Travel bookmark before \`cf d1 migrations apply\`, and automatically rolls back if post-deploy canary verification fails.
- \`drippy deploy\` always executes \`drippy verify\` first and refuses deployment if any proof, test, lint, or WASM size gate fails.

## 3. Flight Recorder Replay & Control-Plane MCP Server
- \`drippy replay <trace_id>\` — turns a production Flight Recorder trace into a deterministic, PII-redacted Blood ${BLOOD_VERSION} unit test.
- \`drippy mcp\` — starts the local Control-Plane MCP Server (JSON-RPC 2.0 over stdio) exposing \`drippy.print\`, \`drippy.verify\`, \`drippy.diff\`, \`drippy.deploy\` (safe \`dry_run: true\` default), \`drippy.secrets\`, \`drippy.dlq_triage\`, \`drippy.replay\`, and resource \`drippy://llms-full\`.

## 4. Security Invariant, \`DRIPPY_API_KEYS\` & \`X-Approval-Token\` Schemas
- **Crypto Boundary:** Never use pre-alpha Blood \`std.crypto\` or \`pkg/tls\` in production. All TLS, Bearer SHA-256 pre-hashed constant-time verification, RS256/ES256 JWKS JWT validation, OAuth 2.1 PKCE \`S256\` MCP auth, HMAC-SHA256 action-bound \`X-Approval-Token\` / \`X-Webhook-Signature\` checks, and \`request.cf\` edge guards run strictly in Cloudflare's audited Web Crypto (\`crypto.subtle\`) runtime.
- **\`DRIPPY_API_KEYS\` JSON Schemas (both forms accepted; merged with \`drippy_dev_*\` in loopback \`DRIPPY_DEV_MODE=true\`):**
  - Array format: \`[{"token":"tok_live_...","principal":"ops","scope":"read_only|standard|admin","maxBudget":5000,"shards":["*"]}]\`
  - Object-map format: \`{"<token>":{"principal":"ops","scope":"read_only|standard|admin","maxBudget":5000,"shards":["*"]}}\`
- **\`X-Approval-Token\` (\`tier="requires_approval"\`) Format & Canonical Signing String:**
  - Header format: \`v2.<exp_ms>.<nonce_16_hex>.<sig_hex>\`
  - \`sig_hex\` is \`HMAC-SHA256(DRIPPY_APPROVAL_SECRET, canonical)\` (lowercase hex) where \`canonical\` is:
    \`v2\\n<principal>\\n<METHOD>\\n<pathname>\\n<sha256_hex(body)>\\n<exp_ms>\\n<nonce>\`
`,
  },

  mutations: {
    summary: "Verified Mutation Engine (v0.4.0+): simulate/stage/commit/undo, sharded SQLite DOs & atomic outbox",
    body: `# Verified Mutation Engine & Sharded SQLite Durable Objects (\`v0.4.0\`)

Every mutation executes as a pure deterministic Blood WASM transition (\`blood-core/mutation.blood\`):
\`\`\`text
(ShardState, DeltaOp, VerifiedClaims) -> Result<(NextState, Patch, Effects[], Compensation), Repair422 | Conflict409>
\`\`\`

## 1. Three-Mode Mutation Contract (\`X-Drippy-Mode\` / \`?mode=\`)
- \`simulate\`: Zero state/stage/outbox writes; returns projected patch, effects, and inverse undo patch (allowed for \`read_only\`).
- \`stage\`: Acquires an exclusive time-bounded lease (\`X-Drippy-Stage-Ttl-Ms: 1000..300000\`), checks lock conflicts (\`409 STAGE_LEASE_CONFLICT\`), returns an HMAC-SHA256 \`commit_token\` (\`stgv1.<hex>\`), and auto-expires via Durable Object \`alarm()\`.
- \`commit\`: Applies state + immutable \`drippy_mutation_log\` + \`drippy_outbox\` + budgets + \`Idempotency-Key\` inside **one synchronous \`transactionSync\`** (zero split-brain).

## 2. Core Reference Endpoints
- \`GET /v1/shards/{shard_id}/state\` — Inspect shard state, seq, active stage leases, and pending outbox count.
- \`POST /v1/shards/{shard_id}/mutate\` — Execute \`transfer\`, \`increment\`, \`decrement_bounded\`, \`set_add\`, \`set_remove\`, \`put_entity\`, \`patch_entity\`, or \`delete_entity\`.
- \`POST /v1/shards/{shard_id}/transfers\` — Shortcut for \`requires_approval\` double-entry transfer.
- \`POST /_mutations/{stage_id}/commit\` & \`POST /_mutations/{stage_id}/abort\` — Commit (with \`X-Commit-Token\` + approval) or abort a staged lease.
- \`POST /_mutations/{mutation_id}/undo\` — Compensating undo restoring exact prior balances/entities.
- \`GET /v1/shards/{shard_id}/_mutations/log\` | \`GET .../outbox\` | \`POST .../outbox/drain\`.

## 3. Causal Concurrency & Self-Healing \`409 Conflict\`
Pass \`If-Match: "<version>"\` (or \`expected_version\`). On version mismatch, Drippy returns \`409 VERSION_CONFLICT\` with \`conflicting_fields\`, latest entity state, and an RFC 6902 \`rebase_patch\`.

## 4. BloodSpec Sharding & Mutation Directives
\`\`\`blood
// @drippy.shard key="tenant_id"
/// @drippy.route POST /v1/tenants/{tenant_id}/transfers tier="requires_approval" idempotent=true shard="tenant_id"
/// @drippy.mutation kind="transfer|delta|entity" reversible=true max_stage_ttl_ms=60000
\`\`\`
- Supported \`@drippy.mutation\` kinds: \`transfer\` (double-entry balance transfers), \`delta\` (bounded counter/set deltas), and \`entity\` (versioned entity put/patch/delete).
`,
  },

  fabric: {
    summary: "Stateful Fabric & Multi-Service Mesh (`fabric.blood`): cf.Db, cf.State, cf.PubSub, @drippy.use & --fabric commands",
    body: `# Stateful Fabric & Multi-Service Mesh (\`fabric.blood\`)

## 1. Binary Capability ABI (\`drippy_cap_step\`)
Multi-step host capability batching (\`cf.Db\`, \`cf.State\`, \`cf.PubSub\`, \`cf.Kv\`, \`cf.R2\`, \`cf.Queue\`, \`cf.Ai\`, \`cf.Vectorize\`, \`cf.Email\`, \`ext.CustomSdk\`) via a versioned little-endian binary frame completely isolated from the zero-alloc \`drippy_fast_exec\` hot path. \`dry_run=true\` and \`ReadOnly\` scope NEVER emit mutating opcodes (verified in \`blood-core/model_tests.blood\`).

## 2. \`cf.Db\` — D1 (\`sql\`), Hyperdrive (\`postgres\`), \`drippy diff\` & \`@upcast\`
- Declare \`// @drippy.table name="items" scope="global" replication="first-unconstrained" fields="id:str,title:str"\`, \`// @drippy.binding kind="sql" name="DB"\` (alias for \`d1\`), or \`// @drippy.binding kind="postgres" name="PG_DB"\` (alias for \`hyperdrive\`) + \`engine="postgres"\`.
- Secrets Store: \`// @drippy.secret API_KEY store="secrets_store" store_id="my-store"\`.
- Check schema/contract evolution and Cloudflare infra diff before deploy:
  \`\`\`sh
  drippy diff old/service.blood new/service.blood --json
  drippy diff my-svc --infra --env prod
  \`\`\`
  Rejects breaking removals, narrowed bounds/enums, shard key changes, or untagged column type changes (exit \`1\`). Mark safe removals with \`/// @drippy.deprecated reason="..."\` and migrations with \`// @drippy.upcast table="items" from=1 to=2\`.
- \`DrippyShardDO\` lazily upcasts \`schema_version < 2\` entities on read and during \`alarm()\` compaction via Blood WASM \`drippy_upcast_entity\`.

## 3. \`cf.State\` — Sharded SQLite Redis-Style Primitives & Edge Cache
- Declare \`// @drippy.state key="tenant_id" adapter="do|upstash"\` in a single \`service.blood\` file.
- \`GET|PUT|DELETE /v1/state/{ns}/kv/{key}\` (\`ex_ms\`, \`nx\`, \`xx\`) & \`POST /v1/state/{ns}/kv/{key}/incr\`
- \`POST /v1/state/{ns}/locks/{key}/acquire|renew|release\` — monotonic \`fencing_token\` & DO \`alarm()\` TTL expiry
- \`POST /v1/state/{ns}/zset/{key}/add\`, \`GET .../range\`, \`DELETE .../{member}\`
- \`POST /v1/state/{ns}/ratelimit/{bucket}\` — sliding-window rate limits (\`200\` / \`429\` + \`Retry-After\`)
- \`/// @drippy.cache ttl=60 scope="public"\` on \`GET\` \`read_only\` routes for Cloudflare Cache API (\`caches.default\`).

## 4. \`cf.PubSub\` — WebSocket Hibernation & Reactive Shard Sync
- Declare \`// @drippy.pubsub key="room_id" resumable=true\` in a single \`service.blood\` file.
- \`GET /v1/rooms/{room_id}/ws\` — Cloudflare WebSocket Hibernation (\`ctx.acceptWebSocket\`, \`serializeAttachment\`, \`webSocketMessage\`) with SQLite \`Last-Event-ID\` replay.
- \`GET /v1/rooms/{room_id}/stream\` — Resumable SSE (\`Last-Event-ID\`).
- \`POST /v1/rooms/{room_id}/messages\` — Persists in SQLite & broadcasts to all hibernated WebSockets (returns HTTP \`202\`).
- \`GET /v1/shards/{shard_id}/stream\` — Live reactive mutation sync patches (WS Hibernation or SSE).

## 5. Whole-Project \`fabric.blood\` Multi-Service Mesh
Print and orchestrate a coordinated workspace of microservices wired together via zero-latency Cloudflare Service Bindings (\`// @drippy.use service="ledger"\`):
\`\`\`sh
drippy print fabric acme-mesh
drippy build --fabric
drippy verify --fabric --e2e --strict
drippy dev --fabric
drippy deploy --fabric --env staging --canary
drippy preview --fabric
\`\`\`
Drippy topologically orders service builds/deploys from \`@drippy.use service="..."\` edges, rejects circular dependencies, and generates cross-service RPC bindings automatically.

## 6. Compiler-Enforced Multi-Tenancy (\`needs { cf.Tenant }\`) & External Capabilities
- Any route with \`shard="..."\` or \`tenant_required=true\` MUST declare \`/// @drippy.needs cf.Tenant\` (or Blood \`needs { cf.Tenant }\`). Omitting it fails \`drippy verify\` with \`MISSING_TENANT_EFFECT\`.
- Declare custom external SDK adapters with \`/// @drippy.needs ext.CustomSdk\` so side effects remain explicit and verifiable.
`,
  },
  traps: {
    summary: "Common Blood 0.0.25 & Drippy WASM pitfalls (avoid Rust habits!)",
    body: `# Blood ${BLOOD_VERSION} & Drippy Traps for AI Agents

| Common Mistake (Rust/JS habit) | Exact Blood ${BLOOD_VERSION} / Drippy Fix |
|---|---|
| \`@route("GET", "/x")\` custom attribute | Blood rejects unknown \`@\` attributes at load time. Use \`/// @drippy.route GET /x\` directly above \`pub fn handle_*(ctx: DrippyCtx) -> DrippyResp\`. |
| Blank line between \`///\` doc comment and \`pub fn\` | Blood requires \`///\` to attach directly to an item. Use \`// @drippy.service ...\` (two slashes) for top-of-file directives, and no blank line after \`/// @drippy.route\`. |
| \`let mut x = 0\` | \`let\` is mutable by default in Blood — write \`let x: u64 = 0u64\`. |
| \`Some(x)\`, \`None\`, \`Ok(x)\`, \`Err(e)\` | Always dot-prefix variants: \`.Some(x)\`, \`.None\`, \`.Ok(x)\`, \`.Err(e)\`. |
| \`std::json::parse(s)\` | Use dot paths and Blood's exact API: \`try std.json.Value.parse(s)\` or \`try std.json.decode<MyType>(s)\`. |
| \`x as u64\` or \`xs.len\` | No \`as\` casts or field lengths: write \`x.to_u64()\` and \`xs.len()\`. |
| \`"price: $10"\` | Unescaped \`$\` interpolates in Blood strings! Escape literal dollar as \`"price: $$10"\`. |
| \`/* comment */\` | Blood only supports \`//\` and \`///\`. |
| \`view_escapes\` when storing \`keys[i]\` in a struct | Call \`.clone()\` or \`.to_owned()\` when moving a borrowed \`view\` into an owned struct field. |
| \`std.crypto\` / \`pkg/tls\` in Blood | Pre-alpha Blood crypto is unaudited — keep all JWT/HMAC/TLS in Cloudflare Web Crypto (\`worker.ts\`). |
`,
  },
};

export const GUIDE_TOPIC_NAMES = Object.keys(GUIDE_TOPICS);

export function renderGuideList() {
  const lines = [
    `Drippy v${DRIPPY_VERSION} + Blood v${BLOOD_VERSION} guide topics (run \`drippy guide <topic>\`, \`drippy guide list\`, or add \`--json\`):`,
  ];
  for (const name of GUIDE_TOPIC_NAMES) {
    lines.push(`  ${name.padEnd(13)} ${GUIDE_TOPICS[name].summary}`);
  }
  return `${lines.join("\n")}\n`;
}

export function renderGuideTopic(topic = "overview") {
  if (topic === "list") return renderGuideList();
  const entry = GUIDE_TOPICS[topic];
  if (!entry) {
    throw new Error(`Unknown guide topic '${topic}'. Available: ${GUIDE_TOPIC_NAMES.join(", ")}`);
  }
  return entry.body;
}

export function renderLlmsFullTxt() {
  const sections = GUIDE_TOPIC_NAMES.map((name) => GUIDE_TOPICS[name].body.trim());
  return [
    `# Drippy v${DRIPPY_VERSION} & Blood v${BLOOD_VERSION} — Complete AI Agent Reference (llms-full.txt)`,
    "",
    "> Single-fetch complete manual teaching AI agents BOTH how to write idiomatic Blood 0.0.25 AND how to print, verify, and deploy Cloudflare Workers microservices with Drippy.",
    "",
    ...sections.flatMap((s) => ["---", "", s, ""]),
  ].join("\n");
}

export function renderSkillMd() {
  return `---
name: drippy
description: Build, formally verify, provision, and deploy Cloudflare Workers microservices and multi-service fabrics in Blood ${BLOOD_VERSION} using Drippy (single-file BloodSpec service.blood or fabric.blood -> zero-import Blood WASM + Cloudflare Worker + cf CLI control plane + OpenAPI/MCP/SDKs). Use whenever writing Blood ${BLOOD_VERSION} services, printing Drippy blueprints or fabrics, configuring Cloudflare bindings/security/DNS, or running drippy mcp.
---

# Drippy + Blood ${BLOOD_VERSION} Agent Skill

When building, verifying, or deploying edge APIs and microservices with Drippy:

1. **Always check exact syntax offline** via \`drippy guide <topic>\` (\`overview\`, \`blood\`, \`spec\`, \`blueprints\`, \`verify\`, \`deploy\`, \`mutations\`, \`fabric\`, \`traps\`) or \`blood guide <topic>\`, or read \`drippy://llms-full\` via \`drippy mcp\`.
2. **Start from a printed blueprint or whole-project fabric** rather than hand-writing boilerplate:
   - Single service: \`drippy print <api|ledger|webhook-hub|realtime-room|rag-agent> <dir> --name <svc>\`
   - Multi-service mesh: \`drippy print fabric <dir>\` (scaffolds \`fabric.blood\` + linked services using \`@drippy.use service="..."\`)
3. **Keep \`service.blood\` 100% valid Blood ${BLOOD_VERSION}:**
   - Top-of-file directives use \`// @drippy.*\`:
     - Core: \`service\` (with \`auth="required|public|optional"\`), \`middleware\`, \`table\` (\`scope="global|shard|do"\` — \`scope="do"\` uses pure Durable Object SQLite with no D1 needed), \`secret\`, \`shard\`, \`state\`, \`pubsub\`, \`upcast\`
     - Pure-intent bindings (\`// @drippy.binding kind="..." name="NAME"\`): \`sql\` (\`d1\`), \`blob\` (\`r2\`), \`postgres\` (\`hyperdrive\`), \`vector\` (\`vectorize\`), plus \`kv\`, \`queue\`, \`ai\`, \`email\` (and \`state\` / \`pubsub\` via \`@drippy.state\` / \`@drippy.pubsub\`)
     - Perimeter, Auth, Events & Mesh: \`@drippy.domain\`, \`@drippy.auth jwks="..."\`, \`@drippy.mcp oauth=true\`, \`@drippy.waf\`, \`@drippy.guard\`, \`@drippy.access\`, \`@drippy.ai_security\`, \`@drippy.on_r2_upload\`, \`@drippy.on_email\`, \`@drippy.container\`, \`@drippy.use service="..."\`
   - Route directives attach directly above \`pub fn handle_*(ctx: DrippyCtx) -> DrippyResp\` with \`/// @drippy.*\` (no blank line before \`pub fn\`):
     - \`route\` (supports \`auth="required|public|hmac"\`, \`verify_hmac="SECRET"\`, \`hmac_header="X-Webhook-Signature"\`), \`extract\`, \`validate\`, \`example\`, \`returns\`, \`needs\` (including \`cf.Tenant\`, \`cf.Db\`, \`cf.State\`, \`cf.PubSub\`, \`cf.Kv\`, \`cf.R2\`, \`cf.Queue\`, \`cf.Ai\`, \`cf.Vectorize\`, \`cf.Email\`, \`service.<name>\`, \`ext.CustomSdk\`), \`cache\`, \`mutation\` (\`kind="transfer|delta|entity"\`), \`deprecated\`, \`waf\`, \`guard\`, \`access\`
   - Blood SDK capabilities & exact effect shapes: \`drippy_db_insert\`, \`drippy_db_upsert(table, row_json)\`, \`drippy_db_select\` (\`{"rows","count"}\`), \`drippy_db_get\` (\`{"found","row"}\`), \`drippy_db_update\` (\`{"updated","row"}\`), \`drippy_db_delete\` (\`{"deleted","id"}\`), \`drippy_kv_get\` (\`{"key","found","value"}\`), and \`drippy_json_raw(json_src, key)\`. Note: \`ctx.effect_results\` resets on each \`drippy_await\` / \`drippy_await_all\` step to ONLY that step's results.
   - Follow Blood's 5 laws: no \`let mut\`; repeat \`mut\`/\`move\` at call sites; \`.len()\` not \`.len\`; dot paths \`std.json.Value\` not \`::\`; dot-prefixed variants \`.Some(v)\`/\`.None\`/\`.Ok(v)\`/\`.Err(e)\`; \`x.to_u64()\` not \`as\`; \`//\` comments only; escape literal \`$\` as \`$$\`.
4. **Fast Dev Inner Loop, Verify & Auto-Test before deploying:**
   - Use \`drippy build <dir> --fast\` or \`drippy dev <dir>\` (defaults to \`--fast\`: \`--opt 0 --lto off\` + startup URL/key banner) for rapid edit-test iterations.
   - Run \`drippy verify <dir>\` (\`--opt z/3 --lto full\`, \`blood check\` 0 diagnostics, \`blood lint\` 0 findings, \`blood test\` + \`@budget\` 0-alloc + \`pkg/verify\` proofs, \`<100/150/250 KB\` tiered gzipped WASM).
   - Add \`--e2e\` to run auto-generated live \`workerd\` contract/runtime tests and \`--strict\` to require valid \`@drippy.example\` on every \`@drippy.validate\` route.
   - Multi-service mesh: \`drippy build|verify|dev|deploy|preview --fabric\`.
5. **Cloudflare \`cf\` CLI Control Plane & Safe Operations:**
   - \`drippy login\` — authenticate Cloudflare \`cf\` CLI (\`npm i -g cf\`)
   - \`drippy secrets push <dir> --env dev|staging|prod [--generate-approval-secret]\` — verify & push required secrets
   - \`drippy diff old.blood new.blood\` (contract/schema safety) & \`drippy diff <dir> --infra --env prod\` (Cloudflare infra diff plan)
   - \`drippy deploy <dir> --env dev|staging|prod [--dry-run] [--canary]\` — verifies first, provisions D1/R2/KV/Queues/DNS/perimeter via \`cf\`, takes D1 Time Travel bookmark before migrations, persists \`.drippy/deploy-state.<env>.json\`, and auto-rolls back on canary failure
   - \`drippy destroy <dir> --env preview\` — tears down non-prod preview resources (refuses \`prod\` without explicit confirmation)
   - \`drippy replay <trace_id>\` — turns a Flight Recorder trace into a deterministic, PII-redacted Blood ${BLOOD_VERSION} regression test
   - \`drippy mcp\` — starts the local Control-Plane MCP Server (\`drippy.print\`, \`drippy.verify\`, \`drippy.diff\`, \`drippy.deploy\`, \`drippy.secrets\`, \`drippy.dlq_triage\`, \`drippy.replay\`)
6. **Multi-Tenancy, Auth Schemas & Security Boundary:**
   - Every sharded or \`tenant_required=true\` route MUST declare \`/// @drippy.needs cf.Tenant\` (fails \`drippy verify\` with \`MISSING_TENANT_EFFECT\` otherwise).
   - \`DRIPPY_API_KEYS\` accepts either array \`[{"token","principal","scope","maxBudget","shards":["*"]}]\` or object-map \`{"<token>":{"principal","scope","maxBudget","shards":["*"]}}\` (and merges with \`drippy_dev_*\` in loopback dev mode).
   - \`X-Approval-Token\` uses \`v2.<exp_ms>.<nonce_16_hex>.<sig_hex>\` with HMAC-SHA256 canonical signing string \`v2\\n<principal>\\n<METHOD>\\n<pathname>\\n<sha256_hex(body)>\\n<exp_ms>\\n<nonce>\`.
   - Never use pre-alpha Blood \`std.crypto\` or \`pkg/tls\`. Keep TLS, Bearer SHA-256 verification, RS256/ES256 JWKS JWT checks, OAuth 2.1 PKCE S256 MCP auth, HMAC-SHA256 \`X-Approval-Token\` / \`X-Webhook-Signature\` checks, and \`request.cf\` edge guards in Cloudflare Web Crypto, atomic budgets & idempotency in \`DrippyServiceDO\` SQLite, and fail-closed \`DRIPPY_DEV_MODE="false"\`.
`;
}

export function renderInstallSh(repoSlug = DRIPPY_REPO) {
  return `#!/usr/bin/env sh
# Drippy + Blood installer (modeled after https://blood-lang.org/install.sh)
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/${repoSlug}/main/install.sh | sh
# Options (env or args):
#   DRIPPY_INSTALL_DIR=$HOME/.drippy   Install root
#   DRIPPY_REF=main                    Git ref/tag to download (e.g. v0.5.0)
#   DRIPPY_SKIP_BLOOD=1 | --skip-blood Skip installing Blood toolchain
#   DRIPPY_LOCAL_SRC=/path | --local   Install from a local Drippy checkout
#   --install-skill                    Also install skills/drippy/SKILL.md to ~/.agents/skills/drippy/

set -eu

INSTALL_DIR="\${DRIPPY_INSTALL_DIR:-\$HOME/.drippy}"
DRIPPY_REF="\${DRIPPY_REF:-main}"
SKIP_BLOOD="\${DRIPPY_SKIP_BLOOD:-0}"
LOCAL_SRC="\${DRIPPY_LOCAL_SRC:-}"
INSTALL_SKILL=0
REPO="${repoSlug}"

while [ "\$#" -gt 0 ]; do
  case "\$1" in
    --skip-blood) SKIP_BLOOD=1 ;;
    --install-skill) INSTALL_SKILL=1 ;;
    --local)
      shift
      LOCAL_SRC="\${1:-.}"
      ;;
    --dir)
      shift
      INSTALL_DIR="\${1:?missing dir}"
      ;;
    --ref)
      shift
      DRIPPY_REF="\${1:?missing ref}"
      ;;
    -h|--help)
      echo "Drippy installer — installs Blood + Drippy CLI into \$INSTALL_DIR"
      echo "Options: --skip-blood --install-skill --local PATH --dir PATH --ref TAG"
      exit 0
      ;;
    *)
      echo "Unknown option: \$1" >&2
      exit 1
      ;;
  esac
  shift
done

say() { printf '==> %s\\n' "\$1"; }

if ! command -v node >/dev/null 2>&1; then
  echo "error: Node.js (>= 20) is required to run drippy-cli." >&2
  exit 1
fi

# 1. Ensure Blood toolchain is installed (same official installer as blood-lang.org)
if [ "\$SKIP_BLOOD" != "1" ]; then
  if command -v blood >/dev/null 2>&1 || [ -x "\$HOME/.blood/bin/blood" ]; then
    say "Blood toolchain already installed"
  else
    say "Installing Blood toolchain from https://blood-lang.org/install.sh"
    curl -fsSL https://blood-lang.org/install.sh | sh
  fi
fi

# 1b. Non-blocking check for Cloudflare \`cf\` CLI (control-plane provisioning & deploy)
if command -v cf >/dev/null 2>&1; then
  say "cf CLI detected (\$(command -v cf))"
else
  say "Optional: Cloudflare 'cf' CLI not found — install with 'npm i -g cf' for zero-manual-setup deploys"
fi

# 2. Fetch or copy Drippy CLI runtime
STAGE_DIR="\$(mktemp -d)"
trap 'rm -rf "\$STAGE_DIR"' EXIT

if [ -n "\$LOCAL_SRC" ]; then
  SRC_ROOT="\$(cd "\$LOCAL_SRC" && pwd)"
  say "Installing Drippy from local checkout: \$SRC_ROOT"
else
  TARBALL_URL="https://github.com/\${REPO}/archive/\${DRIPPY_REF}.tar.gz"
  say "Downloading Drippy (\${DRIPPY_REF}) from \${TARBALL_URL}"
  curl -fsSL "\$TARBALL_URL" -o "\$STAGE_DIR/drippy.tar.gz"
  tar -xzf "\$STAGE_DIR/drippy.tar.gz" -C "\$STAGE_DIR"
  SRC_ROOT="\$(find "\$STAGE_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
fi

mkdir -p "\$INSTALL_DIR/bin" "\$INSTALL_DIR/runtime"
rm -rf "\$INSTALL_DIR/runtime/bin" "\$INSTALL_DIR/runtime/cli" "\$INSTALL_DIR/runtime/runtime" "\$INSTALL_DIR/runtime/skills"
cp -R "\$SRC_ROOT/bin" "\$INSTALL_DIR/runtime/bin"
cp -R "\$SRC_ROOT/cli" "\$INSTALL_DIR/runtime/cli"
if [ -d "\$SRC_ROOT/runtime" ]; then
  cp -R "\$SRC_ROOT/runtime" "\$INSTALL_DIR/runtime/runtime"
fi
cp "\$SRC_ROOT/package.json" "\$INSTALL_DIR/runtime/package.json"
if [ -d "\$SRC_ROOT/skills" ]; then
  cp -R "\$SRC_ROOT/skills" "\$INSTALL_DIR/runtime/skills"
fi

cat > "\$INSTALL_DIR/bin/drippy" <<'EOF'
#!/usr/bin/env sh
DIR="\$(CDPATH= cd -- "\$(dirname -- "\$0")/.." && pwd)"
exec node "\$DIR/runtime/bin/drippy.mjs" "\$@"
EOF
chmod +x "\$INSTALL_DIR/bin/drippy" "\$INSTALL_DIR/runtime/bin/drippy.mjs"

if [ "\$INSTALL_SKILL" = "1" ] && [ -f "\$INSTALL_DIR/runtime/skills/drippy/SKILL.md" ]; then
  SKILL_DEST="\$HOME/.agents/skills/drippy"
  mkdir -p "\$SKILL_DEST"
  cp "\$INSTALL_DIR/runtime/skills/drippy/SKILL.md" "\$SKILL_DEST/SKILL.md"
  say "Installed AI agent skill to \$SKILL_DEST/SKILL.md"
fi

say "Verifying installed Drippy CLI"
"\$INSTALL_DIR/bin/drippy" guide list

echo ""
echo "Drippy installed to \$INSTALL_DIR/bin/drippy"
echo "Add Drippy and Blood to your PATH:"
echo "  export PATH=\\"\\$HOME/.drippy/bin:\\$HOME/.blood/bin:\\$PATH\\""
echo ""
echo "Quickstart:"
echo "  drippy print api hello && drippy verify hello && drippy dev hello"
echo "  drippy guide blood    # Blood ${BLOOD_VERSION} language reference"
echo "  drippy guide spec     # Drippy BloodSpec reference"
`;
}
