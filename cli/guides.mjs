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

## 2. Print, Verify, and Run a Single-File Microservice
\`\`\`sh
drippy print api my-notes --name my-notes
drippy verify my-notes   # Blood check + lint + @budget 0-alloc + pkg/verify proofs + <150KB WASM gate
drippy dev my-notes      # Local Cloudflare workerd on http://127.0.0.1:8787
drippy deploy my-notes   # Deploys only after formal verification passes
\`\`\`

## 3. Minimal Single-File \`service.blood\` (100% Valid Blood ${BLOOD_VERSION})
\`\`\`blood
namespace my_notes

// @drippy.service name="my-notes" version="0.1.0" assets="./public" cors="*"
// @drippy.middleware cors, timing, request_id, compress
// @drippy.table name="notes" scope="global" fields="id:str,title:str,priority:u8"

/// @drippy.route GET /health summary="Health check" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route POST /v1/notes summary="Create note" tier="mutating" cost=3 idempotent=true
/// @drippy.validate title:str(3..120) priority:int(1..5)
/// @drippy.example {"title":"Ship v0.3.0","priority":1}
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

## 5. CLI Verbs
- \`drippy print <api|ledger|webhook-hub|realtime-room|rag-agent> [dir] [--name NAME]\`
- \`drippy build [service.blood|dir]\`  — compiles \`.drippy/<svc>/\` (WASM, Worker, wrangler.jsonc, SQL, OpenAPI/MCP/TS+Py SDKs)
- \`drippy verify [service.blood|dir]\` — runs \`blood check\`, \`blood lint\`, \`blood test\`, \`@budget\`, \`pkg/verify\`, WASM size gate
- \`drippy dev [service.blood|dir] [--port 8787]\` — builds and runs on Cloudflare \`workerd\`
- \`drippy deploy [service.blood|dir] [--dry-run]\` — verifies first, then runs \`wrangler deploy\`
- \`drippy guide [topic|list] [--json]\` — offline manual for both Blood ${BLOOD_VERSION} and Drippy ${DRIPPY_VERSION}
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
    summary: "Drippy BloodSpec v0.3.0 directives, DrippyCtx extractors, DrippyResp, validation, SSE & assets",
    body: `# Drippy BloodSpec Reference (\`service.blood\`)

A Drippy microservice is a **single valid Blood ${BLOOD_VERSION} file** (\`service.blood\`). Because Blood ${BLOOD_VERSION} reserves \`@\` for compiler-builtin attributes (\`@derive\`, \`@export\`, \`@budget\`, \`@inline\`, \`@overflow\`), Drippy uses structured Blood comments (\`// @drippy.*\` at file top, \`/// @drippy.*\` directly attached to route handler functions) so \`blood check\`, \`blood lint\`, \`blood test\`, and \`blood lsp\` all work natively with zero custom syntax hacks.

## 1. Service-Level Directives (Top of \`service.blood\`, using \`// @drippy.*\`)
- \`// @drippy.service name="my-api" version="0.1.0" description="..." assets="./public" cors="*" placement="smart"\`
  - \`name\`: lowercase kebab-case (\`^[a-z][a-z0-9-]{1,62}$\`)
  - \`assets\`: optional relative directory (no \`..\` traversal) mounted via Cloudflare Workers Static Assets
  - \`cors\`: CORS \`Access-Control-Allow-Origin\` value (default \`"*"\`)
  - \`placement\`: optional \`"smart"\` for Cloudflare Smart Placement
- \`// @drippy.middleware cors, timing, request_id, compress\`
  - \`cors\`: automatic CORS headers + \`OPTIONS 204\`
  - \`timing\`: \`Server-Timing: drippy;dur=...\` + \`X-Response-Time-Us\`
  - \`request_id\`: propagates valid \`X-Request-Id\` or generates UUIDv4
  - \`compress\`: gzip \`CompressionStream\` when \`Accept-Encoding: gzip\` and body >= 1024 B (skips SSE)
- \`// @drippy.table name="items" scope="global|shard" shard="tenant_id" fields="id:str,title:str,priority:u8"\`
  - Generates deterministic SQLite/D1 DDL in \`.drippy/<svc>/migrations/0001_init.sql\` and D1 bindings for \`global\` tables.
  - Allowed column types: \`str\`, \`u8\`, \`u16\`, \`u32\`, \`u64\`, \`i32\`, \`i64\`, \`f64\`, \`bool\`, \`json\`.
- \`// @drippy.secret STRIPE_WEBHOOK_SECRET\` — declares required Cloudflare secret by name (never commit secret values!).
- \`// @drippy.binding kind="kv|r2|queue|vectorize|ai" name="BINDING_NAME"\` — emits typed Cloudflare binding in \`wrangler.jsonc\`.

## 2. Route-Level Directives (Directly above \`pub fn handle_*(ctx: DrippyCtx) -> DrippyResp\`)
- \`/// @drippy.route METHOD /path/{param} summary="..." tier="read_only|mutating|requires_approval" cost=1 idempotent=true sse=true cache_ttl=60 verify_hmac="WEBHOOK_SIGNING_SECRET"\`
  - Methods: \`GET\`, \`POST\`, \`PUT\`, \`PATCH\`, \`DELETE\`, \`OPTIONS\`.
  - Precedence: exact static segments always match before \`{param}\` segments; \`..\` traversal is rejected with zero heap allocations.
  - \`verify_hmac\`: enforces Web Crypto HMAC-SHA256 verification of \`X-Webhook-Signature: v1=<hex>\` (or \`sha256=<hex>\`) over raw request bytes against the named secret BEFORE entering the Durable Object or invoking the handler (fail-closed \`401 INVALID_WEBHOOK_SIGNATURE\`).
  - Dry-run isolation: \`?dry_run=true\` on any \`mutating\` or \`requires_approval\` route runs routing + \`@drippy.validate\`, then returns a kernel-synthesized \`200\` preview WITHOUT invoking the user handler or writing to SQLite Durable Object state.
  - Idempotency & budgets: generated services include \`DrippyServiceDO\` (atomic Cloudflare SQLite Durable Object) enforcing serialized per-principal budgets and principal+method+path+canonical-request-bound \`Idempotency-Key\` replay / \`409\` conflict detection with zero unexpired eviction (\`503\` fail-closed under capacity saturation).
  - MCP extractor propagation: \`POST /mcp\` \`tools/call\` forwards outer HTTP query params, headers (including \`X-Webhook-Signature\`), cookies, and declared \`@drippy.extract query:*\` JSON arguments into the tool handler's \`DrippyCtx\`.
- \`/// @drippy.extract path:id query:fields header:X-Agent-Format cookie:session_id\`
  - Documents parameters in OpenAPI 3.1 + MCP schemas and verifies \`path:<name>\` matches the route pattern.
- \`/// @drippy.validate title:str(3..120) priority:int(1..5) status:enum(open|done)? tags:array? active:bool?\`
  - Auto-generates strict RFC 8259 JSON validation + Damerau-Levenshtein key & enum typo suggestions + \`repair_patch\` \`422\` responses in Blood WASM!
  - Append \`?\` to mark any field optional.
- \`/// @drippy.example {"title":"Ship edge service","priority":1}\` — embedded in OpenAPI 3.1 and \`422\` recovery hints.

## 3. Built-In Blood SDK Inside Every Printed Service
- **Request context (\`ctx: DrippyCtx\`):**
  - \`ctx.method\`, \`ctx.path\`, \`ctx.principal\`, \`ctx.scope\`, \`ctx.dry_run\`, \`ctx.approval_verified\`, \`ctx.body\`
  - \`ctx.path_param("id")\` -> \`Option<str>\`
  - \`ctx.query_param("fields")\` -> \`Option<str>\` (full WHATWG \`URLSearchParams\` parity for \`%\`, \`+\`, and bare params)
  - \`ctx.header("x-agent-format")\` -> \`Option<str>\` (lowercase header names; \`authorization\`/\`cookie\` stripped from raw header map)
  - \`ctx.cookie("session_id")\` -> \`Option<str>\`
- **Response constructors (\`-> DrippyResp\`):**
  - \`drippy_json(200u16, "{\\"ok\\":true}")\`
  - \`drippy_text(200u16, "hello")\`
  - \`drippy_html(200u16, "<h1>Hi</h1>")\`
  - \`drippy_sse("event: ready\\nid: 1\\ndata: {\\"ok\\":true}\\n\\n")\`
  - \`drippy_json_escape(s)\` — RFC 8259 escaper covering \`U+0000..=U+001F\`.
- **Testing helper:** \`drippy_test_ctx("GET", "/health", "")\` for inline \`test "..." { ... }\` blocks in \`service.blood\`.

## 4. Built-In Endpoints Automatically Generated for Every Printed Service
- \`GET /openapi.json\` (OpenAPI 3.1.0), \`GET /llms.txt\`, \`GET /.well-known/agent.json\`, \`GET /docs\`
- \`POST /mcp\` (JSON-RPC 2.0 MCP server exposing every \`@drippy.route\` as a typed MCP tool!)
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
    summary: "Formal verification (`drippy verify`), @budget zero-alloc traps, pkg/verify & WASM size gate",
    body: `# Verification & Quality Gates (\`drippy verify\`)

Running \`drippy verify [service.blood|dir]\` compiles \`.drippy/<svc>/\` and enforces five automated external gates before writing \`.drippy/verify-report.json\`:
1. **Blood Type & Ownership Check:** \`blood --json check\` must exit \`0\` with \`0\` diagnostics.
2. **Blood Soundness & Style Lint:** \`blood lint --json\` must report \`0\` findings.
3. **Blood Tests & Formal Proofs (\`blood test\`):**
   - Runs all inline \`test "..." { ... }\` blocks in \`service.blood\`.
   - Enforces \`@budget(max_heap_allocs: 0, max_buffer_copies: 0)\` on the service's dynamically generated O(1) prefix router.
   - Runs \`pkg/verify\` finite-state model checking + \`verify.breaks\` mutant checks proving \`ReadOnly\` isolation, \`RequiresApproval\` gating, and \`dry_run\` purity.
4. **Zero-Import WASM Contract Extraction:** Instantiates \`.drippy/<svc>/drippy.wasm\` in WebAssembly with \`{}\` (zero host imports) to materialize \`contracts/{openapi.json,llms.txt,agent.json,mcp-manifest.json,client.ts,client.py}\`.
5. **Binary Footprint Gate:** Fails if gzip-9 \`drippy.wasm\` exceeds \`150 KB\` (\`153,600 B\`). Standard printed services compile to \`~64-68 KB\` gzipped.
`,
  },

  deploy: {
    summary: "Local `drippy dev`, Cloudflare secrets, fail-closed auth, and `drippy deploy`",
    body: `# Local Development & Cloudflare Deployment

## Local Development on Cloudflare \`workerd\`
\`\`\`sh
drippy dev my-notes --port 8787
\`\`\`
Starts \`wrangler dev -c .drippy/my-notes/wrangler.jsonc --var DRIPPY_DEV_MODE:true\` bound to \`127.0.0.1\`. Loopback dev keys (\`drippy_dev_ro_key\`, \`drippy_dev_std_key\`, \`drippy_dev_admin_key\`) are active ONLY when \`DRIPPY_DEV_MODE="true"\` AND hostname is \`127.0.0.1\` / \`localhost\` / \`[::1]\`.

## Production Deployment (Fail-Closed by Default)
Generated \`wrangler.jsonc\` sets \`DRIPPY_DEV_MODE: "false"\`. Provision secrets in Cloudflare Secrets Store / Wrangler before deploying:
\`\`\`sh
wrangler secret put DRIPPY_API_KEYS -c .drippy/my-notes/wrangler.jsonc
wrangler secret put DRIPPY_APPROVAL_SECRET -c .drippy/my-notes/wrangler.jsonc
drippy deploy my-notes
\`\`\`
\`drippy deploy\` always executes \`drippy verify\` first and refuses deployment if any proof, test, lint, or WASM size gate fails. Use \`drippy deploy --dry-run\` to verify bundling without publishing.

## Security Invariant: Crypto Boundary
Never use pre-alpha Blood \`std.crypto\` or \`pkg/tls\` in production. All TLS, Bearer SHA-256 pre-hashed constant-time verification, and HMAC-SHA256 action-bound \`X-Approval-Token\` checks run strictly in Cloudflare's audited Web Crypto (\`crypto.subtle\`) runtime.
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
/// @drippy.mutation kind="transfer" reversible=true max_stage_ttl_ms=60000
\`\`\`
`,
  },

  fabric: {
    summary: "Core Stateful & Real-Time Fabric (v0.5.0): cf.Db, cf.State, cf.PubSub, drippy diff, @upcast & needs { cf.Tenant }",
    body: `# Core Stateful & Real-Time Cloudflare Fabric (\`v0.5.0\`)

## 1. Binary Capability ABI (\`drippy_cap_step\`)
Multi-step host capability batching (\`cf.Db\`, \`cf.State\`, \`cf.PubSub\`) via a versioned little-endian binary frame completely isolated from the zero-alloc \`drippy_fast_exec\` hot path. \`dry_run=true\` and \`ReadOnly\` scope NEVER emit mutating opcodes (verified in \`blood-core/model_tests.blood\`).

## 2. \`cf.Db\` — D1, Hyperdrive, \`drippy diff\` & \`@upcast\`
- Declare \`// @drippy.table name="items" scope="global" replication="first-unconstrained" fields="id:str,title:str"\`, \`// @drippy.binding kind="d1" name="DB"\`, or \`// @drippy.binding kind="hyperdrive" name="PG_DB"\` + \`engine="postgres"\`.
- Secrets Store: \`// @drippy.secret API_KEY store="secrets_store" store_id="my-store"\`.
- Check schema/contract evolution before deploy:
  \`\`\`sh
  drippy diff old/service.blood new/service.blood --json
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
- \`POST /v1/rooms/{room_id}/messages\` — Persists in SQLite & broadcasts to all hibernated WebSockets.
- \`GET /v1/shards/{shard_id}/stream\` — Live reactive mutation sync patches (WS Hibernation or SSE).

## 5. Unified \`runtime/\` Single Source of Truth
Every directive above prints directly from a single \`service.blood\` file. \`drippy build\` selectively copies only needed modules from \`runtime/worker/*.ts\` into \`.drippy/<svc>/runtime/\` and from \`runtime/blood/*.blood\` into \`.drippy/<svc>/blood-pkg/\`, keeping generated \`worker.ts\` a thin ~100-line glue file.

## 5. Compiler-Enforced Multi-Tenancy (\`needs { cf.Tenant }\`)
Any route with \`shard="..."\` or \`tenant_required=true\` MUST declare \`/// @drippy.needs cf.Tenant\` (or Blood \`needs { cf.Tenant }\`). Omitting it fails \`drippy verify\` with \`MISSING_TENANT_EFFECT\`.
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
description: Build, formally verify, and deploy Cloudflare Workers microservices in Blood 0.0.25 using Drippy (single-file BloodSpec service.blood -> zero-import Blood WASM + Cloudflare Worker + OpenAPI/MCP/SDKs). Use whenever writing Blood 0.0.25 services, printing Drippy blueprints, or targeting Cloudflare Workers with Blood WASM.
---

# Drippy + Blood ${BLOOD_VERSION} Agent Skill

When building edge APIs or microservices with Drippy:

1. **Always check exact syntax offline** via \`drippy guide <topic>\` (\`overview\`, \`blood\`, \`spec\`, \`blueprints\`, \`verify\`, \`deploy\`, \`mutations\`, \`fabric\`, \`traps\`) or \`blood guide <topic>\`.
2. **Start from a printed blueprint** rather than hand-writing boilerplate:
   - \`drippy print api my-svc --name my-svc\`
   - \`drippy print ledger billing --name billing --shard tenant_id\`
   - \`drippy print webhook-hub hooks --name hooks --providers stripe,github\`
   - \`drippy print realtime-room chat --name chat --resumable\`
   - \`drippy print rag-agent agent --name agent --vectorize --ai-search --memory\`
3. **Keep \`service.blood\` 100% valid Blood ${BLOOD_VERSION}:**
   - Top-of-file directives use \`// @drippy.service ...\`, \`// @drippy.middleware ...\`, \`// @drippy.table ...\`, \`// @drippy.secret ...\`, \`// @drippy.binding ...\`.
   - Route directives attach directly above handlers with \`/// @drippy.route ...\`, \`/// @drippy.extract ...\`, \`/// @drippy.validate ...\`, \`/// @drippy.example ...\` (no blank line before \`pub fn\`).
   - Follow Blood's 5 laws: no \`let mut\`; repeat \`mut\`/\`move\` at call sites; \`.len()\` not \`.len\`; dot paths \`std.json.Value\` not \`::\`; dot-prefixed variants \`.Some(v)\`/\`.None\`/\`.Ok(v)\`/\`.Err(e)\`; \`x.to_u64()\` not \`as\`; \`//\` comments only; escape literal \`$\` as \`$$\`.
4. **Verify before deploying:** Always run \`drippy verify <dir>\` (\`blood check\` 0 diagnostics, \`blood lint\` 0 findings, \`blood test\` + \`@budget\` 0-alloc + \`pkg/verify\` proofs, \`<150 KB\` gzipped WASM).
5. **v0.5.0 Fabric & Multi-Tenancy:** Every sharded or \`tenant_required=true\` route MUST declare \`/// @drippy.needs cf.Tenant\` (fails \`drippy verify\` with \`MISSING_TENANT_EFFECT\` otherwise). Run \`drippy diff old.blood new.blood\` for zero-downtime schema/contract evolution (\`@drippy.upcast\`, \`@drippy.deprecated\`). Live \`cf.State\` (\`/v1/state/{ns}/*\`), \`cf.PubSub\` WebSocket Hibernation (\`/v1/rooms/{room_id}/ws|stream|messages\`), and reactive shard mutation sync (\`/v1/shards/{shard_id}/stream\`) are built in.
6. **Security boundary:** Never use pre-alpha Blood \`std.crypto\` or \`pkg/tls\`. Keep TLS, Bearer SHA-256 verification, HMAC-SHA256 \`X-Approval-Token\` / \`X-Webhook-Signature\` checks in Cloudflare Web Crypto, atomic budgets & idempotency in \`DrippyServiceDO\` SQLite, and fail-closed \`DRIPPY_DEV_MODE="false"\`.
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
