/**
 * Single source of truth for BloodWorker (bloodworker.dev) + Blood 0.0.30 AI-agent documentation.
 * Imported directly by BOTH `bloodworker guide` CLI (Node.js) and the hosted Cloudflare Worker
 * (`/`, `/llms-full.txt`, `/guide`, `/guide/:topic`, `/skill.md`, `/install.sh`).
 */

export { BLOOD_VERSION, BLOODWORKER_ORIGIN, BLOODWORKER_VERSION } from "./version.mjs";
import { BLOOD_VERSION, BLOODWORKER_ORIGIN, BLOODWORKER_VERSION } from "./version.mjs";
export const BLOODWORKER_REPO = "JamesFincher/bloodworker";

export const GUIDE_TOPICS = {
  overview: {
    summary: "Quickstart: install Blood + BloodWorker, doctor/init, 5 Blood laws, persisted service.blood, CLI verbs & .mcp.json",
    body: `# BloodWorker (${BLOODWORKER_VERSION}) + Blood (${BLOOD_VERSION}) Overview

**BloodWorker** (${BLOODWORKER_ORIGIN}) is a **Cloudflare-first, formally verified, AI-native edge backend framework** compiled from **Blood ${BLOOD_VERSION}** to zero-import WebAssembly (\`48.9-78.9 KiB\` / \`50.1-80.8 kB\` gzip-9 for lean blueprints, \`114.8 KiB\` / \`117.6 kB\` for sharded \`ledger\`, \`998,284 B\` raw / \`346,232 B\` gzip-9 for the full core reference app; \`4.73x\` batch at \`11 ns/match\` and \`3.25x\` per-call at \`16 ns/match\` faster route matching than Hono 5.0.6 on the v1.2.0 / Blood 0.0.25 baseline; \`37-65 ms\` live Cloudflare \`edge-ro\` read p50; \`100/100\` live Cloudflare Workers verification checks).

**Why AI Agents Excel on BloodWorker (Clean-Slate Advantage):** Because Blood ${BLOOD_VERSION} and BloodWorker have zero legacy training-data drift, models never hallucinate deprecated v1/v2 APIs — one compact offline guide (\`SKILL.md\` / \`bloodworker guide\`) gives complete mastery, while every route, schema validator, auth policy, and Cloudflare binding is co-located in a single verifiable \`service.blood\` file.

> **Naming & ABI note:** BloodWorker accepts \`@bloodworker.*\` and short \`@bw.*\` directives in \`service.blood\` / \`fabric.blood\`, ships \`bloodworker\` (alias \`bw\`) CLI commands, uses \`BLOODWORKER_API_KEYS\` / \`BLOODWORKER_APPROVAL_SECRET\` env vars, and exposes canonical \`BwCtx\`/\`BwResp\`/\`BwEffect\`/\`BwTenant\` Blood SDK types with \`bw_json\`, \`bw_error\`, \`bw_await\`, and \`bw_await_all\` helpers.

## 1. Install Both Blood and BloodWorker (One Command, Pinned + Atomic)
\`\`\`sh
curl -fsSL ${BLOODWORKER_ORIGIN}/install.sh | sh
export PATH="$HOME/.bloodworker/bin:$HOME/.blood/bin:$PATH"
bloodworker doctor                     # Check Node >= 20, Blood, wrangler, cf, Docker & pkg/verify cache (--json / --fix)
\`\`\`

## 2. Init, Print, Verify, and Deploy a Single-File Service (or Multi-Service Fabric)
\`\`\`sh
bloodworker init my-notes              # Guided starter (supports --blueprint, --devcontainer) or \`bloodworker print api my-notes\`
bloodworker verify my-notes --e2e --strict  # Blood check + lint + @budget 0-alloc + pkg/verify + live E2E + WASM gate
BLOOD_TEST_ENGINE=vm bloodworker verify my-notes  # Pure-Blood \`blood test --engine vm\` fallback (also automatic when Clang is absent)
bloodworker verify my-notes --docker   # Zero-local-Blood containerized compile/verify fallback via Docker
bloodworker dev my-notes               # Local Cloudflare workerd on http://127.0.0.1:8787 (--fast inner loop)
bloodworker login                      # Authenticate Cloudflare \`cf\` CLI (\`npm i -g cf\`)
bloodworker secrets push my-notes --env prod --generate-approval-secret
bloodworker deploy my-notes --env prod --dry-run --canary
\`\`\`

Multi-service workspace (\`fabric.blood\` & Verified Fabric):
\`\`\`sh
bloodworker print verified-fabric acme-mesh
bloodworker design lock acme-mesh --json
bloodworker plan acme-mesh --fabric --json
bloodworker verify acme-mesh --fabric --profile verified --strict --e2e --mutations --json
bloodworker release check --run <RUN_ID> --target prod --simulate-prod --dir acme-mesh --json
bloodworker deploy acme-mesh --fabric --env prod --verified-run <RUN_ID>
\`\`\`

## 3. Minimal Single-File \`service.blood\` with Live Persistence (100% Valid Blood ${BLOOD_VERSION})
\`\`\`blood
namespace my_notes

// @bloodworker.service name="my-notes" version="1.0.0" assets="./public" cors="*"
// @bloodworker.domain "api.example.com"
// @bloodworker.middleware cors, timing, request_id, compress
// @bloodworker.binding kind="sql" name="NOTES_DB"
// @bloodworker.binding kind="blob" name="ATTACHMENTS"
// @bloodworker.table name="notes" scope="global" fields="id:str,title:str,priority:u8"

/// @bloodworker.route GET /health summary="Health check" tier="read_only" cost=1
/// @bloodworker.returns status=200 description="Service health status"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @bloodworker.route POST /v1/notes summary="Create persisted note" tier="mutating" cost=3 idempotent=true
/// @bloodworker.needs cf.Db
/// @bloodworker.validate title:str(3..120) priority:int(1..5)
/// @bloodworker.example {"title":"Ship BloodWorker edge API","priority":1}
pub fn handle_create_note(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let title_v = bw_json_str(ctx.body, "title") ?? ""
        let prio_v = bw_json_i64(ctx.body, "priority") ?? 1i64
        let row = "{\\"title\\":\\"\${bw_json_escape(title_v)}\\",\\"priority\\":\${prio_v}}"
        return bw_await(bw_db_insert("notes", row))
    }
    let saved = ctx.effect_result(0u64) ?? "{}"
    bw_json(201u16, "{\\"created\\":true,\\"note\\":\${saved}}")
}
\`\`\`

## 4. Blood ${BLOOD_VERSION} Five Core Laws (Memorize Before Writing Code)
1. **Ownership:** Params borrow by default; mark mutations \`mut\` and moves \`move\` at BOTH signature and call sites (\`f(mut x)\`, \`f(move y)\`). \`let\` is mutable by default — NEVER write \`let mut\`.
2. **Methods & Lengths:** Call \`.len()\` (not \`.len\`), use \`s.byte(i)\` (not \`s.as_bytes()\`), dot paths \`std.json.Value\` (NEVER \`::\`), and \`x.to_u64()\` (NEVER \`as\`).
3. **Enums & Option/Result:** Always dot-prefix variants: \`.Some(v)\`, \`.None\`, \`.Ok(v)\`, \`.Err(e)\`, \`if x is .Some(v) { ... }\`. Never write bare \`Some(x)\`.
4. **Errors & Effects:** \`fn f() -> T needs { S } fails { E }\`; propagate with \`?\`, default with \`??\`, catch with \`try expr\` returning \`Result<T, E>\`.
5. **Comments & Strings:** \`//\` and \`///\` only (no \`/* */\`). \`///\` MUST attach directly above a declaration (no blank line). Interpolate with \`"$x"\` or \`"\${expr}"\`; escape literal dollar as \`$$\`.

## 5. CLI Verbs & IDE MCP Registration (\`.mcp.json\`)
- \`bloodworker doctor [--json] [--fix] [--smoke]\` — verify Node \`>= 20\`, Blood ${BLOOD_VERSION}, Clang/wasm-ld, \`wrangler\`, \`cf\`, Docker fallback, and \`pkg/verify\` cache
- \`bloodworker init [dir] [--blueprint api] [--devcontainer]\` | \`bloodworker print <api|ledger|webhook-hub|realtime-room|rag-agent|fabric> [dir] [--name NAME]\`
- \`bloodworker build [service.blood|dir] [--fast] [--docker] [--fabric]\` — compiles \`.bw/<svc>/\` (WASM, Worker, \`cloudflare.config.ts\`, \`wrangler.jsonc\` + Wrangler v4 \`wrangler.local.jsonc\`, SQL + user \`./migrations/*.sql\`, OpenAPI/MCP/TS+Py SDKs)
- \`bloodworker verify [service.blood|dir] [--e2e] [--docker] [--ui] [--strict] [--fabric]\` — runs \`blood check\`, \`blood lint\`, \`blood test\` (with automatic \`--engine vm\` / \`BLOOD_TEST_ENGINE=vm\` fallback when Clang is absent), \`@budget\`, \`pkg/verify\`, live \`workerd\` E2E (+ Playwright UI smoke), tiered WASM size gate
- \`bloodworker diff <old.blood> <new.blood>\` / \`bloodworker diff [dir] --infra [--env prod]\` — contract/schema safety diff or Cloudflare infra provisioning diff
- \`bloodworker login\` | \`bloodworker secrets push [dir] [--env prod] [--generate-approval-secret]\` | \`bloodworker dev [dir] [--port 8787] [--fabric]\`
- \`bloodworker deploy [dir] [--env dev|staging|prod] [--dry-run] [--canary] [--fabric]\` | \`bloodworker preview --fabric\` | \`bloodworker destroy [dir] --env preview\`
- \`bloodworker replay <trace_id>\` | \`bloodworker guide [topic|list|full] [--json]\` | \`bloodworker mcp\`

Register \`bloodworker mcp\` in your IDE or AI coding agent (\`.mcp.json\` — exposes \`bloodworker.*\` tools/prompts and \`bloodworker://\` guide resources):
\`\`\`json
{
  "mcpServers": {
    "bloodworker": { "command": "bloodworker", "args": ["mcp"] }
  }
}
\`\`\`
`,
  },

  blood: {
    summary: "Complete Blood 0.0.30 language, types, ownership, stdlib, JSON, pkg/verify & @budget reference",
    body: `# Blood ${BLOOD_VERSION} Language & Verification Reference for AI Agents

Blood is a statically typed, memory-safe systems language with algebraic effects (\`needs\`/\`provide\`), refinement types (\`where self\`), built-in finite-state model checking (\`pkg/verify\`), and zero-allocation traps (\`@budget\`). It compiles cleanly to native binaries AND zero-import WebAssembly (\`wasm32-unknown-unknown\`).

## Package & Namespaces
- Every package has \`package.blood\`: \`Package { name: "app", version: "0.1.0", entry: "app.main" }\`.
- Each \`.blood\` file starts with \`namespace app\` (no \`import\` statements — use full paths like \`std.text.damerau_levenshtein\`, \`std.bytes.Bytes\`, \`std.json.Value\`, or prelude types \`Vec\`, \`Option\`, \`Result\`, \`Map\`, \`Eq\`).
- Visibility: \`pub\` exports items/fields; \`priv\` scopes to package/namespace (sibling files in the same namespace call \`priv\` free functions by bare name).

## Primitive Types, Refinement Types & Structs/Enums
- Integers & floats: \`u8\`, \`u16\`, \`u32\`, \`u64\`, \`i8\`, \`i16\`, \`i32\`, \`i64\`, \`f32\`, \`f64\`, \`bool\`, \`str\`.
- Suffix ambiguous literals: \`0u8\`, \`200u16\`, \`1u32\`, \`0u64\`, \`-1i32\`, \`0i64\`.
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
- Index bytes with \`s.byte(i)\` (or coerce \`let b: [u8] = s; b[i]\`) — NEVER call Rust's \`.as_bytes()\`.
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
- \`blood --all-errors --json check\` — fast incremental type/ownership check surfacing ALL errors in one run (target: \`0\` diagnostics)
- \`blood lint --json\` / \`blood lint --fix\` / \`blood lint --dead\` — soundness, auto-fixable copy/clone lints & dead-code checks (target: \`0\` findings)
- \`blood test [--fuzz N|Ns] [--replay bt1_TOKEN] [--guard]\` — tests, \`pkg/verify\` proofs, \`@budget\` traps, property fuzzing & guard-page sanitizer
- \`blood bench --samples 15 [--save REF | --compare REF]\` — statistical \`-O3\` microbenchmarks with peak RSS & baseline comparison
- \`blood build <pkg> --target wasm32-unknown-unknown --emit cdylib --opt 3 --lto full -o out.wasm\`
- \`blood show <sym> --sig\` / \`blood map --outline --sig\` / \`blood guide <topic>\`
`,
  },

  spec: {
    summary: "BloodWorker BloodSpec directives (@bloodworker.service/table/binding/route/validate/guard/mcp) & built-in endpoints",
    body: `# BloodWorker BloodSpec Reference (\`service.blood\`)

A BloodWorker microservice is a **single valid Blood ${BLOOD_VERSION} file** (\`service.blood\`). Because Blood ${BLOOD_VERSION} reserves \`@\` for compiler attributes (\`@derive\`, \`@export\`, \`@budget\`, \`@inline\`, \`@overflow\`), BloodWorker uses Blood comments (\`// @bloodworker.*\` at file top, \`/// @bloodworker.*\` above route handlers) so \`blood check\`, \`blood lint\`, \`blood test\`, and \`blood lsp\` work natively.

## 1. Service-Level Directives (Top of \`service.blood\`, using \`// @bloodworker.*\`)
- \`// @bloodworker.service name="my-api" version="1.0.0" description="..." assets="./public" cors="*" placement="smart" auth="required|public|optional"\`
  - \`name\`: lowercase kebab-case (\`^[a-z][a-z0-9-]{1,62}$\`). \`assets\`: optional relative directory (no \`..\`) mounted via Workers Static Assets (\`runWorkerFirst: false\`).
  - \`cors\`: \`Access-Control-Allow-Origin\` (default \`"*"\`); \`placement\`: optional \`"smart"\`.
  - \`auth\`: default auth mode — \`"required"\` (Bearer/JWT/OAuth), \`"public"\`, or \`"optional"\` (default; unauthenticated gets \`read_only\`). \`"hmac"\` is **route-only** (\`verify_hmac="<SECRET>"\`).
- \`// @bloodworker.middleware cors, timing, request_id, compress\`
  - \`cors\`: CORS + \`OPTIONS 204\`; \`timing\`: \`Server-Timing\` + \`X-Response-Time-Us\`; \`request_id\`: \`X-Request-Id\`; \`compress\`: gzip \`>= 1024 B\` (skips SSE).
- \`// @bloodworker.table name="items" scope="global|shard|do" shard="tenant_id" fields="id:str,tenant_id:str,title:str,priority:u8"\`
  - Emits SQLite/D1 DDL in \`.bw/<svc>/migrations/0001_init.sql\`; user \`./migrations/*.sql\` files are auto-copied.
  - \`scope="global"\` uses D1; \`scope="shard"\` uses per-tenant \`BwShardDO\` SQLite (keep \`shard\` distinct from PK \`id\`); \`scope="do"\` uses \`BwServiceDO\` SQLite (**no D1 needed**).
  - Column types: \`str\`, \`u8\`, \`u16\`, \`u32\`, \`u64\`, \`i32\`, \`i64\`, \`f64\`, \`bool\`, \`json\`.
- \`// @bloodworker.shard key="tenant_id" [jurisdiction="eu|fedramp"]\` — per-tenant Sharded SQLite DO isolation + optional data-residency jurisdiction.
- \`// @bloodworker.upcast table="items" from=1 to=2\` — lazy Blood WASM entity schema evolution (\`bw_upcast_entity\`).
- \`// @bloodworker.secret STRIPE_WEBHOOK_SECRET [store="worker_secret|secrets_store" store_id="..."]\` — declares required Cloudflare secret by name (never commit secret values).
- **Pure-Intent Storage & Platform Bindings (\`// @bloodworker.binding\`):** Cloud-agnostic pure-intent names map to Cloudflare bindings: \`sql\`/\`d1\`, \`blob\`/\`r2\`, \`postgres\`/\`hyperdrive\`, \`vector\`/\`vectorize\`, \`kv\`, \`queue\`, \`ai\`, \`email\`, \`workflow\` (\`class_name="..."\` \`[workflow_name="..."]\` \`[handler="./ext/workflows.ts"]\`), \`image\`/\`images\`, \`analytics\`/\`analytics_engine\` (\`[dataset="..."]\`), plus \`state\` (\`@bloodworker.state\`) & \`pubsub\` (\`@bloodworker.pubsub\`). Pin existing prod resource names via \`bucket="..."\`, \`database="..."\`, \`namespace="..."\`, \`queue="..."\`, \`index="..."\`, \`resource_name="..."\`, or \`id="..."\` (exact on \`prod\`, env-prefixed elsewhere).
- **Domains & DNS (\`// @bloodworker.domain\`):** \`// @bloodworker.domain "api.example.com" [zone="example.com"] [saas=true]\` — custom domains, preview subdomains, and SaaS custom hostnames.
- **OIDC / JWKS & Native Clerk Auth (\`// @bloodworker.auth\`):** \`// @bloodworker.auth jwks="https://issuer.example.com/.well-known/jwks.json" issuer="..." audience="my-api"\` — RS256/ES256 Web Crypto JWT verification. Native Clerk (\`CLERK_JWKS_URL\`/\`CLERK_ISSUER\`/\`CLERK_AUDIENCE\`) verifies Bearer & \`Cookie: __session\`, auto-binds \`org_id\` to \`allowed_shards\`, maps \`org_role\` (\`admin\`/\`standard\`/\`read_only\`), and permits loopback \`127.0.0.1\` JWKS in dev.
- **OAuth 2.1 MCP Server (\`// @bloodworker.mcp\`):** \`// @bloodworker.mcp oauth=true scopes="read,write"\` — RFC 9728/8414 metadata, DCR, and PKCE \`S256\` OAuth 2.1 for \`POST /mcp\`.
- **Edge Security & Perimeter:**
  - \`// @bloodworker.waf rate="100/min" action="block|managed_challenge|log"\` (service or route)
  - \`// @bloodworker.guard countries="US,CA" deny_countries="KP" min_bot_score=30 mtls=true asns="13335"\` (runtime \`request.cf\` enforcement; service or route)
  - \`// @bloodworker.access group="eng@example.com" policy="allow|block"\` (Zero Trust Access)
  - \`// @bloodworker.ai_security pii=true prompt_injection=true\` (AI Gateway guardrails)
- **Event Triggers, Escape Hatch, Containers & Multi-Service Mesh:**
  - \`// @bloodworker.on_r2_upload bucket="UPLOADS" queue="UPLOADS_EVENTS" prefix="incoming/" suffix=".pdf"\`
  - \`// @bloodworker.on_queue queue="JOBS_Q" max_batch_size=10 max_batch_timeout=5 max_retries=3 dlq="JOBS_DLQ" handler="./ext/queue.ts"\` (Cloudflare Queues consumer; \`handler\` exports \`handleQueueBatch(batch, env, ctx)\`)
  - \`// @bloodworker.on_email domain="example.com" address="support@example.com"\`
  - \`ext/middleware.ts\` & \`ext/jobs.ts\` — optional project-local TypeScript escape hatches (\`onRequest(request, env, ctx, next)\` and \`registerBackgroundJob\` / \`streamHttpToR2\`) alongside compiled Blood WASM handlers
- \`// @bloodworker.redact fields="llmApiKey,webhookSecret"\` — service- or route-level Blood WASM response redaction replacing matching JSON keys recursively with \`"[REDACTED]"\` on \`2xx\` JSON responses.
  - \`// @bloodworker.container "./Dockerfile" port=8080 max_instances=10 instance_type="lite"\`
  - \`// @bloodworker.use service="billing-ledger" binding="BILLING_LEDGER_SVC"\` — zero-latency Service Binding RPC in \`fabric.blood\`

## 2. Route-Level Directives (Directly above \`pub fn handle_*(ctx: BwCtx) -> BwResp\`)
- \`/// @bloodworker.route METHOD /path/{param} summary="..." tier="read_only|mutating|requires_approval" cost=1 idempotent=true sse=true cache_ttl=60 auth="required|public|optional|hmac" verify_hmac="WEBHOOK_SIGNING_SECRET" hmac_header="X-Webhook-Signature"\`
  - Methods: \`GET\`, \`POST\`, \`PUT\`, \`PATCH\`, \`DELETE\`, \`OPTIONS\`. Static segments always beat \`{param}\`; \`..\` traversal rejects with zero heap allocs.
  - \`auth\`: overrides service auth mode (\`"required"\`, \`"public"\`, \`"optional"\`, or route-only \`"hmac"\` paired with \`verify_hmac\`).
  - \`verify_hmac\` & \`hmac_header\`: enforces Web Crypto HMAC-SHA256 (\`v1=<hex>\` or \`sha256=<hex>\`) over raw body bytes BEFORE entering the DO (fail-closed \`401 INVALID_WEBHOOK_SIGNATURE\`). Accepts valid HMAC-only webhooks without Bearer auth unless \`auth="required"\`.
  - \`?dry_run=true\`: runs routing + \`@bloodworker.validate\` and returns a kernel-synthesized \`200\` preview WITHOUT invoking mutating handlers or touching SQLite DO state.
  - \`?simulate=true\` (\`X-BloodWorker-Simulate: 1\`): auth matching route tier, sets \`ctx.simulate = true\`, enforces read-only caps (\`bw_simulate_cap_mask\` = \`0x55145\`; writes \`403 CAP_DENIED\`), emits \`X-BloodWorker-Simulated: true\`.
  - \`BwServiceDO\` enforces atomic budgets & \`Idempotency-Key\` replay/\`409\` conflict. Eligible \`tier="read_only"\` routes take the edge-isolate fast path. \`POST /mcp\` forwards headers, cookies & query args.
- \`/// @bloodworker.extract path:id pattern="slug|uuid|alnum|int|safe_key" query:fields header:X-Agent-Format cookie:session_id\` — documents extractors in OpenAPI/MCP, validates \`path:<name>\`, and enforces \`pattern\` (or inline \`path:id:slug\`) in Blood WASM before handler entry (\`422 INVALID_PATH_PARAM\`).
- \`/// @bloodworker.validate title:str(3..120) priority:int(1..5) status:enum(open|done)? tags:array? active:bool? meta:json?\` — strict RFC 8259 JSON validation + Damerau-Levenshtein key/enum typo healing + \`repair_patch\` \`422\` responses in Blood WASM (\`?\` marks optional).
- \`/// @bloodworker.example {"title":"Ship edge service","priority":1}\` — embedded in OpenAPI 3.1, \`422\` hints, and tested by \`bloodworker verify --e2e --strict\`.
- \`/// @bloodworker.returns status=201 description="Created item"\` — documents explicit response status/schema in OpenAPI 3.1 & generated clients (supports \`content_type\`, \`extra="allow|deny"\`, \`|null\`, \`array<T>\`, closed \`outcome="ok"\` / \`outcome:enum(ok|denied)\` workflow discriminants, and multiple branches per route).
- \`// @bloodworker.workflow\` \`id="allocation" service="coordinator" max_mutating_attempts=3 max_lookup_attempts=2 initial="pending" key="tenant_id,request_id" terminal="committed,released,rejected" recovery="review"\` & \`// @bloodworker.transition\` \`id="commit" from="held" call="resource.commit" outcomes="ok:committed,denied:releasing,unknown:reconciling"\` — verified multi-Worker state machine (\`unknown\` required).
- \`/// @bloodworker.ungrounded_ok reason="..."\` (opts out of step-0 local-intent check in \`verified\` profile); \`// @bloodworker.obligation id="INV-..." subject="..." oracle="..." evidence="bounded_model,workerd,persisted_state,mutation"\`; \`// @bloodworker.design_ref path="./design.json"\`.
- \`/// @bloodworker.needs cf.Tenant cf.Db cf.Workflow cf.Images cf.Analytics service.billing-ledger ext.CustomSdk\` — declares Cloudflare effects, mesh peers & external adapters.
- Route-level \`/// @bloodworker.waf\`, \`guard\`, \`access\`, \`cache\`, \`mutation\`, \`deprecated\`, \`redact\` attach directly above the route handler.

## 3. Built-In Endpoints Generated for Every Printed Service
- \`GET /openapi.json\` (OpenAPI 3.1.0), \`GET /llms.txt\`, \`GET /.well-known/agent.json\`, \`GET /docs\`
- \`POST /mcp\` (JSON-RPC 2.0 MCP server exposing every \`@bloodworker.route\` as a typed MCP tool; optional OAuth 2.1 PKCE via \`@bloodworker.mcp oauth=true\`)
- \`POST /v1/auth/realtime-ticket\` (alias \`POST /_auth/ws-ticket\` — mints short-lived \`<= 300s\` signed \`rtk1.\` tickets / \`HttpOnly\` \`bw_session\` cookies for browser \`EventSource\` & \`WebSocket\`; raw API keys in query strings always fail closed with \`401\`)
- \`GET /_bench/router\` (loopback \`BLOODWORKER_DEV_MODE=true\` only)

> Next: run \`bloodworker guide sdk\` for the complete Blood SDK (\`BwCtx\`, \`bw_await\`, DB/KV/R2/Queue/AI/Vectorize/RPC signatures & multi-step examples), or \`bloodworker guide fullstack\` for Vite SPA + \`.dev.vars\` + realtime browser auth + client SDK wiring.
`,
  },

  sdk: {
    summary: "Complete Blood SDK: BwCtx, bw_await/await_all, DB/State/KV/R2/Queue/AI/Vectorize/RPC, scratch & multi-step examples",
    body: `# BloodWorker Blood SDK Reference (\`runtime/blood/bw_sdk.blood\`)

Every printed \`service.blood\` receives the BloodWorker Blood SDK inside its namespace with zero host WASM imports. All host I/O uses pure Blood suspension (\`bw_await\` / \`bw_await_all\`) verified by \`bw_cap_step\`.

## 1. \`BwCtx\` Fields & Accessor Methods
- **Fields:** \`ctx.method: str\`, \`ctx.path: str\`, \`ctx.principal: str\`, \`ctx.scope: BwScope\` (\`.ReadOnly | .Standard | .Admin\`), \`ctx.dry_run: bool\`, \`ctx.simulate: bool\`, \`ctx.approval_verified: bool\`, \`ctx.webhook_verified: bool\`, \`ctx.body: str\`, \`ctx.step: u8\` (**compare against \`0u8\`, \`1u8\`, \`2u8\`!**), \`ctx.effect_results: Vec<str>\` (**per-step reset**: holds only the immediately preceding \`bw_await\`/\`bw_await_all\` results, indexed \`0u64..N-1\`).
- **Methods:**
  - \`ctx.path_param("id") -> Option<str>\` | \`ctx.query_param("fields") -> Option<str>\` (WHATWG \`URLSearchParams\` parity)
  - \`ctx.header("x-agent-format") -> Option<str>\` (lowercase; \`authorization\`/\`cookie\` stripped) | \`ctx.cookie("session_id") -> Option<str>\`
  - \`ctx.org_id() -> Option<str>\` (\`x-bloodworker-org-id\`) | \`ctx.org_role() -> Option<str>\` (\`x-bloodworker-org-role\`, e.g. \`"org:admin"\`) | \`ctx.auth_source() -> str\` (\`"bearer" | "cookie" | "api_key" | "ticket" | "webhook" | "anonymous"\`)
  - \`ctx.body_byte_len() -> u64\` (exact raw HTTP body bytes from \`x-bloodworker-body-bytes\`, fallback \`ctx.body.len()\`)
  - \`ctx.scratch() -> Option<str>\` (reads \`x-bloodworker-scratch\` from \`bw_scratch_set\`) | \`ctx.has_effects() -> bool\` | \`ctx.effect_result(idx: u64) -> Option<str>\`
  - **Opaque tenant:** \`bw_verified_tenant(req: BwCtx) -> Option<BwTenant>\`, \`tenant_id(t)\`, \`tenant_principal(t)\`, \`tenant_scope(t)\`.

## 2. Suspension & Exact Host Binding Signatures (Check Exact \`u32\` / \`i64\` Widths!)
- **Suspension:** \`bw_await(eff: BwEffect) -> BwResp\` | \`bw_await_all(effs: [BwEffect]) -> BwResp\` (multi-effect \`@bloodworker.table\` batches run atomically in one SQLite/D1 transaction)
- **\`@bloodworker.table\` & SQL (column whitelist, \`<= 100\` params, read-only \`SELECT\`/\`WITH\` on \`sql_query\`):**
  - \`bw_db_insert(table: str, row_json: str)\` | \`bw_db_upsert(table: str, row_json: str)\` -> flat row JSON \`{"id":"...","col":...}\`
  - \`bw_db_select(table: str, filter_json: str, order_by: str, limit: u32)\` -> \`{"rows":[...],"count":N}\`
  - \`bw_db_get(table: str, id_val: str)\` -> \`{"found":bool,"row":{...}|null}\` | \`bw_db_update(table: str, id_val: str, patch_json: str)\` -> \`{"updated":bool,"row":{...}|null}\`
  - \`bw_db_delete(table: str, id_val: str)\` -> \`{"deleted":bool,"id":"..."}\` | \`bw_sql_query(binding: str, sql: str, params_json: str)\` | \`bw_sql_exec(binding: str, sql: str, params_json: str)\` | \`bw_sql_batch(binding: str, statements_json: str)\` (op \`10\`, atomic tx) | \`bw_outbox_enqueue(binding: str, event_name: str, payload_json: str)\` (op \`11\`, atomic outbox)
- **\`cf.State\` (Domain \`2\`, binding \`"BW_STATE"\`):**
  - \`bw_state_kv_get(ns: str, key: str)\` (op \`1\`, \`CAP_STATE_READ\`, read-only; allowed in \`dry_run\`/\`simulate\`)
  - \`bw_state_kv_put(ns: str, key: str, value_json: str, ex_ms: i64)\` (op \`2\`, \`CAP_STATE_WRITE\`; blocked in \`ReadOnly\`/\`dry_run\`/\`simulate\`)
  - \`bw_state_lock_acquire(ns: str, key: str, owner: str, ttl_ms: i64)\` (op \`3\`) | \`bw_state_lock_renew(ns: str, key: str, owner: str, fencing_token: i64, ttl_ms: i64)\` (op \`4\`) | \`bw_state_lock_release(ns: str, key: str, owner: str, fencing_token: i64)\` (op \`5\`) — all require \`CAP_STATE_WRITE\`
  - \`bw_state_ratelimit(ns: str, key: str, limit: i64, window_ms: i64)\` (op \`6\`, requires \`CAP_STATE_READ\` or \`CAP_STATE_WRITE\`, works in \`ReadOnly\`/\`Standard\`/\`Admin\` live, strictly blocked in \`dry_run\`/\`simulate\` with \`403 DRY_RUN_WRITE_FORBIDDEN\`)
- **Workers KV (Domain \`4\`):**
  - \`bw_kv_get(binding: str, key: str)\` -> \`{"key":"...","found":bool,"value":"..."|null}\`
  - \`bw_kv_put(binding: str, key: str, value: str, ttl_sec: u32)\` (\`0u32\` = no expiry; \`1..59\` clamps to \`60u32\`) | \`bw_kv_delete(binding: str, key: str)\`
  - \`bw_kv_cache_fill(binding: str, key: str, value: str, ttl_sec: i64)\` (op \`4\`, scoped read-through cache warm requiring ONLY \`CAP_KV_READ\` so \`tier="read_only"\` routes can warm KV without \`CAP_KV_WRITE\`; strictly blocked in \`dry_run\`/\`simulate\` with \`403 DRY_RUN_WRITE_FORBIDDEN\`)
- **Cloudflare R2 (Domain \`5\`):**
  - \`bw_r2_get(b, k)\` | \`bw_r2_get_b64(b, k)\` | \`bw_r2_put(b, k, body)\` | \`bw_r2_put_typed(BwR2Put)\` | \`bw_r2_delete(b, k)\` | \`bw_r2_put_b64(b, k, b64, ct)\` | \`bw_r2_put_req_body(b, k, ct)\`
  - \`bw_r2_presign_get(b: str, k: str, exp: u32)\` | \`bw_r2_presign_put(b: str, k: str, ct: str, exp: u32)\` (SigV4 \`60..3600s\`, needs \`R2_ACCOUNT_ID\`/\`R2_ACCESS_KEY_ID\`/\`R2_SECRET_ACCESS_KEY\`)
  - \`bw_r2_get_range(b: str, k: str, off: u64, len: u32)\` (\`1..65536\` B -> \`hex\`/\`base64\`/\`size\`), \`bw_r2_list(b: str, prefix: str, lim: u32, cur: str)\`, \`bw_r2_delete_many(b: str, keys_json: str)\` (\`<=1000\`), \`bw_r2_delete_prefix(b: str, prefix: str, max: u32)\`.
- **Cloudflare Workflows (Domain \`11\`), Images (Domain \`12\`) & Analytics Engine (Domain \`13\`):**
  - \`bw_workflow_create(b, id, params_json)\` | \`bw_workflow_status(b, id)\` | \`bw_workflow_send_event(BwWorkflowEvent)\` | \`bw_workflow_terminate(b, id)\` (durable multi-step \`WorkflowEntrypoint\` classes auto-re-exported from \`ext/workflows.ts\`).
  - \`bw_images_transform_r2(spec: BwImageTransform)\` | \`bw_images_info_r2(images_b, r2_b, key)\` | \`bw_images_stream_r2_resp(spec: BwImageTransform, headers_json)\` (zero-buffering \`251u8\` R2 -> CF Images edge transform stream).
  - \`bw_analytics_write(binding: str, point_json: str)\` (\`{"indexes":[...],"blobs":[...],"doubles":[...]}\`; non-blocking CF Analytics Engine datapoint).
- **PubSub, Host Web Crypto, Clock & Scratch:**
  - \`bw_pubsub_publish(room_id, topic, payload_json)\` (Domain \`3\`, blocked in \`ReadOnly\`/\`dry_run\`/\`simulate\`).
  - Domain \`10\` \`HOST_UTILS\` (all scopes): \`bw_sha256(s)\`, \`bw_sha256_b64(b64)\`, \`bw_uuid()\`, \`bw_now_iso()\`, \`bw_scratch_set(v)\` (\`ctx.scratch()\`); extractors \`bw_now_iso_str\`, \`bw_now_ms_i64\`, \`bw_uuid_str\`, \`bw_sha256_hex\`, \`bw_ratelimit_allowed\`.
- **Queues, Workers AI, Vectorize & Mesh RPC:**
  - \`bw_queue_send(b, msg_json)\` | \`bw_ai_run(b, model, in_json)\` | \`bw_vector_query(b, vec_json, top_k: u32)\` | \`bw_vector_upsert(b, vecs_json)\`
  - \`bw_rpc_query(b, action, args_json)\` | \`bw_rpc_mutate(b, action, args_json)\` | \`bw_rpc_call(b, method, action, args_json)\` | \`bw_service_call(BwRpcCall)\` (bare path \`action\`, e.g. \`"/v1/seats/reserve"\`; \`MAX_CAP_STEPS = 8\`).

## 3. JSON, Row Extractors, Responses, Simulation & Test Helpers
- **JSON & builder:** \`bw_json_str\`, \`bw_json_i64\`, \`bw_json_bool\`, \`bw_json_raw\`, \`bw_json_escape\`; \`BwJsonObj\` (\`bw_json_obj\`, \`bw_obj_str\`, \`bw_obj_i64\`, \`bw_obj_bool\`, \`bw_obj_null\`, \`bw_obj_raw\`, \`bw_obj_finish(mut b)\`).
- **Rows:** \`bw_row_found\`, \`bw_row_str\`, \`bw_row_i64\`, \`bw_row_bool\` (unwrap \`db_get\`/\`update\` wrappers & flat rows).
- **Responses:** \`bw_json\`, \`bw_error\`, \`bw_text\`, \`bw_html\`, \`bw_sse\`, \`bw_binary_b64\`, \`bw_r2_stream_resp(b, k, ct, hdrs)\` (\`251u8\`: \`ct=""\` inherits R2 \`httpMetadata.contentType\`; \`Range\` \`206\`/\`416\`), \`bw_images_stream_r2_resp\`.
- **Simulation (\`?simulate=true\`):** \`bw_simulate_cap_mask(caps)\` (\`0x55145\` read-only bits), \`bw_should_invoke_handler_ext\`.
- **Unit tests:** \`bw_test_ctx\`, \`bw_test_ctx_params(m, p, b, move params: Vec<BwKv>)\` (\`BwKv { key, value }\`), \`bw_test_ctx_effects\`, \`bw_test_ctx_simulate\`.

## 4. Copy-Paste 2-Step & 3-Step Read-Modify-Write Pattern (\`ctx.step == 0u8 / 1u8\`)
\`\`\`blood
namespace counter_sdk

// @bloodworker.service name="counter-sdk" version="1.0.0" cors="*"
// @bloodworker.table name="counters" scope="do" fields="id:str,label:str,value:i64"

/// @bloodworker.route POST /v1/counters summary="2-step create counter" tier="mutating" cost=2 idempotent=true
/// @bloodworker.needs cf.Db
/// @bloodworker.validate id:str(1..64) label:str(1..80)
/// @bloodworker.example {"id":"hits","label":"Page Views"}
pub fn handle_create_counter(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let cid = bw_json_str(ctx.body, "id") ?? "hits"
        let lbl = bw_json_str(ctx.body, "label") ?? "Counter"
        let row = "{\\"id\\":\\"\${bw_json_escape(cid)}\\",\\"label\\":\\"\${bw_json_escape(lbl)}\\",\\"value\\":0}"
        return bw_await(bw_db_insert("counters", row))
    }
    let saved = ctx.effect_result(0u64) ?? "{}"
    let cid = bw_row_str(saved, "id") ?? ""
    bw_json(201u16, "{\\"id\\":\\"\${bw_json_escape(cid)}\\",\\"counter\\":\${saved}}")
}

/// @bloodworker.route POST /v1/counters/{id}/bump summary="3-step read-modify-write increment" tier="mutating" cost=2 idempotent=false
/// @bloodworker.needs cf.Db
/// @bloodworker.extract path:id
/// @bloodworker.validate delta:int(1..1000)
/// @bloodworker.example {"delta":5}
pub fn handle_bump_counter(ctx: BwCtx) -> BwResp {
    let cid = ctx.path_param("id") ?? ""
    if ctx.step == 0u8 {
        return bw_await(bw_db_get("counters", cid))
    }
    if ctx.step == 1u8 {
        let got = ctx.effect_result(0u64) ?? "{\\"found\\":false,\\"row\\":null}"
        if !bw_row_found(got) {
            return bw_json(404u16, "{\\"error\\":\\"counter not found\\"}")
        }
        let cur = bw_row_i64(got, "value") ?? 0i64
        let delta = bw_json_i64(ctx.body, "delta") ?? 1i64
        let next = cur + delta
        if ctx.simulate {
            return bw_json(200u16, "{\\"simulated\\":true,\\"current\\":\${cur},\\"projected\\":\${next}}")
        }
        return bw_await(bw_db_update("counters", cid, "{\\"value\\":\${next}}"))
    }
    let upd = ctx.effect_result(0u64) ?? "{}"
    bw_json(200u16, upd)
}
\`\`\`
`,
  },

  fullstack: {
    summary: "Full-stack recipe: Vite SPA static assets, .dev.vars formatting, browser realtime WS/SSE auth, X-Approval-Token v2 & client.ts",
    body: `# Full-Stack Edge Recipe (Vite SPA + \`.dev.vars\` + Realtime Auth + Typed Client)

## 1. Wire a Vite SPA via \`assets="./dist"\` (\`runWorkerFirst: false\`)
Point \`@bloodworker.service assets="./dist"\` at your Vite build output. BloodWorker mounts Cloudflare Workers Static Assets with \`runWorkerFirst: false\` so static HTML/JS/CSS serve directly from CDN while API (\`/v1/*\`), \`/health\`, \`/mcp\`, and \`/_auth/*\` invoke your Blood WASM Worker:

\`\`\`blood
namespace team_board

// @bloodworker.service name="team-board" version="1.0.0" assets="./dist" auth="required" cors="*"
// @bloodworker.middleware cors, timing, request_id, compress
// @bloodworker.pubsub key="room_id" resumable=true
// @bloodworker.table name="cards" scope="do" fields="id:str,title:str,status:str"

/// @bloodworker.route GET /health summary="Public health check" tier="read_only" cost=1 auth="public"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @bloodworker.route GET /v1/cards summary="List board cards" tier="read_only" cost=1
/// @bloodworker.needs cf.Db
pub fn handle_list_cards(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        return bw_await(bw_db_select("cards", "{}", "id ASC", 100u32))
    }
    bw_json(200u16, ctx.effect_result(0u64) ?? "{\\"rows\\":[],\\"count\\":0}")
}
\`\`\`

Build & verify full-stack (including Playwright headless browser smoke via \`--ui\`):
\`\`\`sh
npm run build                        # outputs Vite bundle to ./dist
bloodworker verify . --e2e --ui --strict  # verifies Blood WASM + live CRUD + cold DO restart + headless browser UI
bloodworker dev . --port 8787
\`\`\`

## 2. Exact \`.dev.vars\` Formatting (NO Outer Single Quotes — Never \`source .dev.vars\` in \`zsh\`!)
Wrangler loads \`.dev.vars\` directly without shell quote stripping — **NEVER wrap JSON values in outer single quotes**, always use exact snake_case scopes (\`read_only\`, \`standard\`, \`admin\`), and **always upload secrets via \`bloodworker secrets push\`** (never \`source .dev.vars\` in \`zsh\`, where unquoted \`[...]\` triggers glob expansion and corrupts \`BLOODWORKER_API_KEYS\`):

\`\`\`ini
# Array form (recommended):
BLOODWORKER_API_KEYS=[{"token":"tok_dev_admin","principal":"alice","scope":"admin","maxBudget":5000,"shards":["*"]}]
# Or object-map form:
# BLOODWORKER_API_KEYS={"tok_dev_admin":{"principal":"alice","scope":"admin","maxBudget":5000,"shards":["*"]}}
BLOODWORKER_APPROVAL_SECRET=replace-with-32-byte-random-hex-secret

# Native Clerk JWT auth (verifies Authorization: Bearer AND Cookie: __session; loopback http://127.0.0.1 allowed in BLOODWORKER_DEV_MODE=true):
# CLERK_JWKS_URL=https://<your-clerk-domain>/.well-known/jwks.json
# CLERK_ISSUER=https://<your-clerk-domain>
# CLERK_AUDIENCE=my-api
\`\`\`
- Clerk JWT claims map automatically into Blood handlers: \`org_id\` auto-binds \`allowed_shards\` to \`[org_id]\` (enforced in Blood WASM even for \`admin\` scope) and injects trusted \`x-bloodworker-org-id\` (\`ctx.org_id()\`), \`org_role\` maps \`org:admin\`->\`admin\`, \`org:member\`->\`standard\`, \`org:viewer\`->\`read_only\` (\`ctx.org_role()\`), and \`ctx.auth_source()\` reports \`"bearer" | "cookie" | "api_key" | "ticket" | "webhook" | "anonymous"\`.
- **Custom Edge Escape Hatch (\`ext/middleware.ts\`):** Drop an optional \`ext/middleware.ts\` next to \`service.blood\` exporting \`onRequest(request, env, ctx, next)\` to run custom TypeScript pre/post request middleware (or custom \`handler="./ext/queue.ts"\` exporting \`handleQueueBatch(batch, env, ctx)\` for \`@bloodworker.on_queue\`) while keeping core routing, authz, and storage policy in Blood WASM.

## 3. Resilient HTTP/3-Safe Browser Realtime Auth Recipe (WS + \`?follow=true\` SSE Fallback)
Raw API keys in query strings ALWAYS fail closed with \`401\`. Mint a short-lived (\`<= 300s\`) HMAC-signed \`rtk1.\` ticket via \`POST /_auth/ws-ticket\`, connect with \`?live_only=true\` (avoiding historical replay bursts on refresh), and **circuit-break \`new WebSocket()\` after 2 failed-to-open attempts** into long-lived HTTP/2 & HTTP/3 streaming SSE (\`/v1/rooms/<id>/stream?follow=true&live_only=true\`, honoring \`Last-Event-ID\` on reconnect so browsers behind TCP/WebSocket-blocking firewalls stay realtime over QUIC):

\`\`\`ts
import { TeamBoardClient } from "./.bw/team-board/contracts/client";

// Generated client.connectRoom() handles ticket minting, ?live_only=true,
// 2-attempt WS handshake circuit-breaker -> HTTP/3 ?follow=true SSE, and 401 ticket refresh:
const api = new TeamBoardClient(location.origin);
const conn = await api.connectRoom("lobby", {
  liveOnly: true,
  onTransport: (t) => console.log("connected via", t), // "ws" or "sse" (HTTP/3-safe)
  onEvent: (ev) => console.log("room event", ev),
});
// Later: conn.close();
\`\`\`

## 4. Client-Side \`X-Approval-Token\` (\`v2\`) Signing & Generated \`contracts/client.ts\`
For \`tier="requires_approval"\` routes, sign \`v2\\n<principal>\\n<METHOD>\\n<pathname>\\n<sha256_hex(body)>\\n<exp_ms>\\n<nonce>\` with \`BLOODWORKER_APPROVAL_SECRET\` (server-side BFF or trusted operator client) and pass it via the auto-generated typed client. Nonces are single-use on live execution — replaying a consumed nonce fails closed with \`403 APPROVAL_NONCE_REPLAYED\` (never consumed on \`dry_run\` or \`simulate\`):

\`\`\`ts
import { TeamBoardClient } from "./.bw/team-board/contracts/client";

async function signApprovalV2(secret: string, principal: string, method: string, pathname: string, body: string) {
  const enc = new TextEncoder();
  const toHex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const expMs = Date.now() + 60_000;
  const nonce = toHex(crypto.getRandomValues(new Uint8Array(8)).buffer);
  const bodyHash = toHex(await crypto.subtle.digest("SHA-256", enc.encode(body)));
  const canonical = \`v2\\n\${principal}\\n\${method.toUpperCase()}\\n\${pathname}\\n\${bodyHash}\\n\${expMs}\\n\${nonce}\`;
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = toHex(await crypto.subtle.sign("HMAC", key, enc.encode(canonical)));
  return \`v2.\${expMs}.\${nonce}.\${sig}\`;
}

const api = new TeamBoardClient("http://127.0.0.1:8787", "bw_dev_admin_key");
const cards = await (await api.listCards()).json();
\`\`\`

## 5. Browser Session Cookie Auth (\`/_auth/session\`), R2 \`Range\` Streaming & Background Jobs (\`ext/jobs.ts\`)
- **First-Class Browser Cookie Auth (\`bws1.\`):** Set \`BLOODWORKER_SESSION_SECRET\` (and optionally \`BLOODWORKER_SESSION_PASSCODE\` + \`BLOODWORKER_SESSION_SCOPE=standard|read_only\`) to enable built-in \`POST /_auth/session\` (mints \`HttpOnly; SameSite=Lax\` \`bw_session\` cookie after constant-time SHA-256 passcode check or valid Bearer token), \`GET /_auth/session\` (inspect session status), and \`DELETE /_auth/session\` (clear cookie). \`bw_session\` authenticates ALL routes (not just realtime), with automatic CSRF \`Origin\`/\`Sec-Fetch-Site\` enforcement on mutating browser requests.
- **Native R2 Byte-Range Streaming (\`251u8\`):** \`bw_r2_stream_resp(binding, key, contentType, headersJson)\` rejects path traversal (\`..\`, leading \`/\`, \`\\\`, \`%2e%2e\`) with \`400 INVALID_OBJECT_KEY\` and natively handles HTTP \`Range: bytes=...\` requests with \`206 Partial Content\`, \`Content-Range\`, \`Accept-Ranges: bytes\`, and \`416 Range Not Satisfiable\` for HTML5 \`<audio>\`/\`<video>\` scrubbing.
- **Zero-Buffering Outbound HTTP-to-R2 & Async Jobs (\`ext/jobs.ts\`):** Drop an optional \`ext/jobs.ts\` next to \`service.blood\` (auto-imported by the generated Worker) and import \`streamHttpToR2\` (SSRF-guarded, R2-key-guarded, \`maxBytes\`-capped \`FixedLengthStream\` pipe to R2), \`registerBackgroundJob\`, \`dispatchBackgroundJob\`, and \`verifySignedJobCallback\` from \`../runtime/jobs\`. **30s ceiling:** \`dispatchBackgroundJob\` uses \`ctx.waitUntil\` (Cloudflare terminates ~30s after response); for >30s AI/GPU jobs, use \`@bloodworker.on_queue\` or signed async webhook callbacks (\`verifySignedJobCallback\`). \`bloodworker verify --strict\` runs static security & TypeScript checks on \`ext/*.ts\`.
- **Live-Only PubSub WebSocket & HTTP/3 Streaming SSE (\`BwRoomDO\`):** Connect with \`?after_seq=latest\` or \`?live_only=true\` after REST hydration to skip historical replay; add \`?follow=true\` on \`/v1/rooms/{id}/stream\` for long-lived HTTP/2 & HTTP/3 push SSE (\`retry: 3000\`, \`X-Accel-Buffering: no\`, \`welcome\` with \`head_seq\`, \`Last-Event-ID\` reconnect replay over \`live_only=true\`, accepting both \`?ticket=rtk1...\` and \`bw_session\` \`bws1.\` cookies).
`,
  },

  blueprints: {
    summary: "All 5 live-wired `bloodworker print` microservice blueprints + `fabric` multi-service mesh",
    body: `# BloodWorker Microservice Blueprints (\`bloodworker print\`)

ALL 5 starter blueprints print standalone, valid Blood ${BLOOD_VERSION} \`service.blood\` microservices wired with **real persistence and Cloudflare bindings**, passing \`bloodworker verify --e2e --strict\` (\`0\` check diagnostics, \`0\` lint findings, \`@budget\` zero-alloc, \`pkg/verify\` proofs, live \`workerd\` E2E + cold DO restart persistence) under tiered gzipped WASM gates (\`<100 KB\` lean \`api\`, \`<150 KB\` standard blueprints, \`<250 KB\` kitchen-sink multi-domain services):

1. **\`api\` — Full CRUD REST + MCP + SSE + Static Assets (\`<100 KB\` gzipped WASM)**
   - Wires live D1/SQLite \`@bloodworker.table\` full CRUD (\`POST\` insert, \`GET\` list/get, \`PATCH\` update, \`DELETE\` delete) using \`bw_db_*\` and \`bw_row_*\` helpers, SSE stream, and Static Assets.
   \`\`\`sh
   bloodworker print api my-api --name my-api
   \`\`\`
2. **\`ledger\` — Sharded SQLite DO Ledger & Mutation Engine (\`<150 KB\` gzipped WASM)**
   - Wires live \`BwShardDO\` double-entry mutations (\`simulate\`/\`stage\`/\`commit\`/\`abort\`/\`undo\`), reactive \`/stream\` patches, approval gating, idempotency, and atomic outbox.
   \`\`\`sh
   bloodworker print ledger billing-ledger --name billing-ledger --shard tenant_id
   \`\`\`
3. **\`webhook-hub\` — HMAC-SHA256 Verified Webhook Ingress + DB + Queue (\`<150 KB\` gzipped WASM)**
   - Wires live Web Crypto \`verify_hmac\` ingress, SQLite \`deliveries\` persistence, and \`WEBHOOK_INGRESS_Q\` Cloudflare Queue dispatch.
   \`\`\`sh
   bloodworker print webhook-hub hooks --name webhook-hub --providers stripe,github
   \`\`\`
4. **\`realtime-room\` — Live \`cf.PubSub\` WebSocket Hibernation + Resumable SSE (\`<150 KB\` gzipped WASM)**
   - Wires live \`BwRoomDO\` WebSocket Hibernation (\`/ws\`), \`Last-Event-ID\` resumable SSE (\`/stream\`), and SQLite-backed room message broadcast (\`/messages\`).
   \`\`\`sh
   bloodworker print realtime-room chat --name chat-room --resumable
   \`\`\`
5. **\`rag-agent\` — Live Vectorize + Workers AI + Sharded SQLite Memories (\`<150 KB\` gzipped WASM)**
   - Wires live Vectorize retrieval (\`KNOWLEDGE_INDEX\`), Workers AI synthesis (\`AI\`), and approval-gated agent plans persisted in sharded SQLite DO \`memories\`.
   \`\`\`sh
   bloodworker print rag-agent agent-svc --name rag-agent --vectorize --ai-search --memory
   \`\`\`
6. **\`fabric\` — Whole-Project Multi-Service Mesh (\`fabric.blood\`)**
   - Scaffolds linked microservices connected via zero-hop Cloudflare Service Bindings (\`@bloodworker.use\`) and attenuated RPC tokens.
   \`\`\`sh
   bloodworker print fabric acme-mesh
   \`\`\`

Pass \`--force\` to overwrite an existing \`service.blood\` or \`fabric.blood\`.
`,
  },

  verify: {
    summary: "Verification gates (`bloodworker verify --e2e --ui --strict`), @budget 0-alloc, pkg/verify, CRUD/restart E2E & WASM budgets",
    body: `# Verification & Auto-Testing Gates (\`bloodworker verify\`)

Running \`bloodworker verify [service.blood|dir] [--e2e] [--ui] [--strict]\` compiles \`.bw/<svc>/\` (\`--opt z --lto full\`) and enforces deterministic external gates before writing \`.bw/verify-report.json\`:

1. **Blood Type & Ownership Check:** \`blood --json check\` must exit \`0\` with \`0\` diagnostics.
2. **Blood Soundness & Style Lint:** \`blood lint --json\` must report \`0\` fatal errors/warnings (\`0\` total findings under \`--strict\`).
3. **Blood Tests & Formal Proofs (\`blood test\`):**
   - Runs all inline \`test "..." { ... }\` blocks in \`service.blood\`.
   - Enforces \`@budget(max_heap_allocs: 0, max_buffer_copies: 0)\` on the service's specialized O(1) prefix router.
   - Runs \`pkg/verify\` finite-state model checking + \`verify.breaks\` mutant checks proving \`ReadOnly\` isolation, \`RequiresApproval\` gating, and \`dry_run\` purity.
4. **Zero-Import WASM Contract Extraction:** Instantiates \`.bw/<svc>/bloodworker.wasm\` in WebAssembly with \`{}\` (zero host imports) to verify ABI exports/arities and emit \`contracts/{openapi.json,llms.txt,agent.json,mcp-manifest.json,client.ts,client.py}\`.
5. **Tiered Binary Footprint Gate:** Enforces gzip-9 \`bloodworker.wasm\` budgets:
   - \`< 100 KB\` (\`102,400 B\`) lean \`api\` profile
   - \`< 150 KB\` (\`153,600 B\`) standard blueprints (\`ledger\`, \`webhook-hub\`, \`realtime-room\`, \`rag-agent\`)
   - \`< 250 KB\` (\`256,000 B\`) kitchen-sink multi-domain services
   - Printed verbatim gzip-9 sizes on Blood ${BLOOD_VERSION}: \`48.9-78.9 KiB\` / \`50.1-80.8 kB\` (\`realtime-room\` \`50.1 kB\`, \`rag-agent\` \`76.2 kB\`, \`webhook-hub\` \`76.8 kB\`, \`api\` full CRUD \`80.8 kB < 100 kB\`), sharded \`ledger\` \`117.6 kB < 150 kB\`, and core reference \`worker/dist/bloodworker.wasm\` \`998,284 B\` (\`974.9 KiB\`) raw / \`346,232 B\` (\`338.1 KiB\`) gzip-9 (\`-14.3%\` raw / \`-10.8%\` gzip-9 vs Blood \`0.0.25\`).
6. **Strict Examples, Fuzzing, Sanitizers, Auto-Fix, Live \`workerd\` E2E & UI Smoke (\`--strict\`, \`--fuzz\`, \`--replay\`, \`--guard\`, \`--fix\`, \`--dead\`, \`--e2e\`, \`--ui\`):**
   - \`bloodworker build\` runs \`blood --all-errors --json check\` + \`blood lint --json\` upfront (add \`--dead\` for dead-code checking on \`service.blood\`) before linking WASM so multi-error type/borrow/lint issues fail immediately.
   - \`bloodworker lint [dir] [--fix] [--dry-run] [--dead] [--strict] [--json]\` (or \`bloodworker verify --fix\`) auto-repairs safe Blood ${BLOOD_VERSION} copy/clone lints (\`redundant_self_copy\`, \`needless_clone\`, \`dead_provide_arena\`, \`needless_get_cloned\`) directly in \`service.blood\`.
   - \`bloodworker verify --fuzz 5s\` (or \`--fuzz 100\`), \`--replay bt1_...\`, and \`--guard\` fuzz every auto-generated \`@bloodworker.validate\` \`verify.property\` test under guard-page sanitization and emit deterministic \`bt1_\` replay tokens on failure.
   - \`bloodworker doctor --fix\` auto-runs \`blood toolchain install ${BLOOD_VERSION} && blood toolchain default ${BLOOD_VERSION}\` on version drift and caches \`pkg/verify\`.
   - \`--strict\`: fails verification if any \`@bloodworker.validate\` route omits a valid \`@bloodworker.example\` or has lint findings.
   - \`--e2e\`: boots real local Cloudflare \`workerd\` and executes \`.bw/<svc>/generated.e2e.test.mjs\` covering:
     - **SQLite migration safety** (\`_bw_migrations\` tracking + baseline \`0001_init.sql\` and auto-copied user \`./migrations/*.sql\` idempotent re-execution preserving live rows)
     - **Auto-seeded CRUD lifecycle** (\`POST -> GET -> PATCH -> DELETE -> post-DELETE GET 404\`)
     - **Cold Durable Object restart persistence** (reboots \`workerd\` against the same \`--persist-to\` SQLite dir and verifies rows + \`Idempotency-Key\` replays survive)
     - **Concurrency burst** (5 parallel requests asserting 2xx-3xx, \`X-BloodWorker-Budget-Remaining\` on all 5 responses, and zero lost atomic SQLite budget decrements), HMAC triple-probe, \`422\` self-healing \`repair_patch\`, dry-run isolation, and static assets check.
   - \`--ui\`: implies \`--e2e\` and launches headless Playwright browser smoke checks for services with \`assets="./..."\` (verifying DOM render, in-page \`/health\` or \`/openapi.json\` fallback, zero console/page errors, and zero failed network responses).
   - **\`--strict\` vs \`--profile verified\` (Verified Fabric):** \`--strict\` enforces zero lint findings and valid \`@bloodworker.example\` payloads on single-service or standard builds without requiring a signed design lock. Adding \`--profile verified\` on a \`fabric.blood\` workspace (\`bloodworker design lock && bloodworker verify --fabric --profile verified --strict --e2e --mutations --json\`) enforces Ed25519-signed \`.bloodworker/design.lock\` baseline protection, closed \`@bloodworker.workflow\` / \`@bloodworker.transition\` \`unknown\` outcome completeness, dual Blood \`pkg/verify\` + BFS fault-schedule exploration, live \`workerd\` crash/lost-reply/duplicate-delivery replay, mutation verification (\`--mutations\`), and signs \`.bw/runs/<RUN_ID>/release-manifest.json\`.
   - \`bloodworker replay <trace_id>\`: converts a production Flight Recorder trace into a deterministic, PII-redacted Blood ${BLOOD_VERSION} regression test.
`,
  },

  deploy: {
    summary: "Cloudflare `cf` CLI control plane: login, secrets, infra diff, canary deploy, destroy, replay & `bloodworker mcp`",
    body: `# Local Development & Cloudflare \`cf\` CLI Control Plane

## 1. Local Development on Cloudflare \`workerd\`
\`\`\`sh
bloodworker dev my-notes --port 8787
bloodworker dev --fabric                # Multi-service local mesh
\`\`\`
Starts \`wrangler dev -c .bw/my-notes/wrangler.local.jsonc --var BLOODWORKER_DEV_MODE:true\` bound to \`127.0.0.1\`. \`bloodworker build\` emits both production \`wrangler.jsonc\` and a Wrangler v4-compatible \`wrangler.local.jsonc\` (avoiding remote-only binding conflicts during local \`workerd\` dev & E2E) and auto-copies user \`./migrations/*.sql\` next to \`0001_init.sql\`. Eligible \`tier="read_only"\` routes run directly on the **edge-isolate \`read_only\` fast path** without a single-writer \`BwServiceDO\` hop. Loopback dev keys (\`bw_dev_ro_key\`, \`bw_dev_std_key\`, \`bw_dev_admin_key\`) are active ONLY when \`BLOODWORKER_DEV_MODE="true"\` AND hostname is \`127.0.0.1\` / \`localhost\` / \`[::1]\`.

## 2. Zero-Manual-Setup Cloudflare Control Plane (\`cf\` CLI)
Install the Cloudflare \`cf\` CLI (\`npm i -g cf\`) and authenticate once:
\`\`\`sh
bloodworker login
\`\`\`
BloodWorker generates typed \`cloudflare.config.ts\` (with append-only Durable Object migrations \`v1 -> v2\`) and orchestrates the full lifecycle via \`cf\`:
\`\`\`sh
# Inspect contract/schema evolution AND Cloudflare infra diff before touching prod
bloodworker diff old/service.blood new/service.blood
bloodworker diff my-notes --infra --env prod

# Check & push required secrets (ALWAYS use \`bloodworker secrets push\` — never \`source .dev.vars\` in zsh, where unquoted \`[...]\` glob-expands BLOODWORKER_API_KEYS)
bloodworker secrets push my-notes --env prod --generate-approval-secret

# Verify -> provision D1/R2/KV/Queues/DNS/perimeter -> D1 Time Travel bookmark -> deploy -> canary
bloodworker deploy my-notes --env dev --dry-run
bloodworker deploy my-notes --env staging --canary
bloodworker deploy my-notes --env prod --canary

# Tear down ephemeral preview environments (refuses \`prod\` without explicit confirmation)
bloodworker destroy my-notes --env preview
\`\`\`
- Every deploy writes idempotent resource IDs to \`.bw/deploy-state.<env>.json\`, snapshots a D1 Time Travel bookmark before \`cf d1 migrations apply\`, and automatically rolls back if post-deploy canary verification fails.
- **Adopting Existing Cloudflare Resources & DO Migrations:** Pin exact prod bucket/database/KV/queue/index names via \`@bloodworker.binding kind="blob" name="MEDIA" bucket="my-existing-bucket"\`. When adopting a Worker with pre-existing Durable Object migrations, pass \`--adopt-existing-migrations --existing-migration-tag v1 --adopt-do-classes LegacyDO\` on \`bloodworker deploy\` so incremental tags (\`v1 -> v2\`) reconcile without re-creating existing classes.
- \`bloodworker deploy\` always executes \`bloodworker verify\` first and refuses deployment if any proof, test, lint, or WASM size gate fails.
- **Zero-Rebuild Artifact-Bound Promotion (\`--verified-run <RUN_ID>\`):** For \`profile="verified"\` multi-Worker fabrics, check target policy offline with \`bloodworker release check --run <RUN_ID> --target prod --simulate-prod --json\` (or live \`--target prod\`), then promote the exact SHA-256-verified ESM + WASM upload parts with zero rebuilds (\`wrangler deploy --no-bundle\`, \`buildCalls === 0\`) via \`bloodworker deploy --fabric --env prod --verified-run <RUN_ID>\`.

## 3. Flight Recorder Replay & Control-Plane MCP Server
- \`bloodworker replay <trace_id>\` — turns a production Flight Recorder trace into a deterministic, PII-redacted Blood ${BLOOD_VERSION} unit test.
- \`bloodworker mcp\` — starts the local Control-Plane MCP Server (JSON-RPC 2.0 over stdio) exposing \`bloodworker.print\`, \`bloodworker.build\` (with \`fast: true\` inner loop), \`bloodworker.verify\` (with \`e2e\`, \`ui\`, \`strict\`), \`bloodworker.diff\`, \`bloodworker.deploy\` (safe \`dry_run: true\` default), \`bloodworker.secrets\`, \`bloodworker.dlq_triage\`, \`bloodworker.replay\`, onboarding prompts (\`prompts/list\`, \`prompts/get\`), and \`bloodworker://guide/*\` + \`bloodworker://llms-full\` resources.
- Register in \`.mcp.json\`:
\`\`\`json
{
  "mcpServers": {
    "bloodworker": { "command": "bloodworker", "args": ["mcp"] }
  }
}
\`\`\`

## 4. Security Invariant, \`BLOODWORKER_API_KEYS\` & \`X-Approval-Token\` Schemas
- **Crypto Boundary:** Never use pre-alpha Blood \`std.crypto\` or \`pkg/tls\` in production. All TLS, Bearer SHA-256 pre-hashed constant-time verification, RS256/ES256 JWKS JWT validation, OAuth 2.1 PKCE \`S256\` MCP auth, HMAC-SHA256 action-bound \`X-Approval-Token\` / \`X-Webhook-Signature\` checks, and \`request.cf\` edge guards run strictly in Cloudflare's audited Web Crypto (\`crypto.subtle\`) runtime.
- **\`BLOODWORKER_API_KEYS\` JSON Schemas (both forms accepted; merged with \`bw_dev_*\` in loopback \`BLOODWORKER_DEV_MODE=true\`):**
  - Array format: \`[{"token":"tok_live_...","principal":"ops","scope":"read_only|standard|admin","maxBudget":5000,"shards":["*"]}]\`
  - Object-map format: \`{"<token>":{"principal":"ops","scope":"read_only|standard|admin","maxBudget":5000,"shards":["*"]}}\`
- **\`X-Approval-Token\` (\`tier="requires_approval"\`) Format & Canonical Signing String:**
  - Header format: \`v2.<exp_ms>.<nonce_16_hex>.<sig_hex>\`
  - \`sig_hex\` is \`HMAC-SHA256(BLOODWORKER_APPROVAL_SECRET, canonical)\` (lowercase hex) where \`canonical\` is:
    \`v2\\n<principal>\\n<METHOD>\\n<pathname>\\n<sha256_hex(body)>\\n<exp_ms>\\n<nonce>\`
  - Single-use nonces are durably tracked in \`bw_used_nonces\`; replaying a consumed nonce returns \`403 APPROVAL_NONCE_REPLAYED\` (\`dry_run\`/\`simulate\` never burn nonces).
`,
  },

  mutations: {
    summary: "Verified Mutation Engine: simulate/stage/commit/undo, sharded SQLite DOs & atomic outbox",
    body: `# Verified Mutation Engine & Sharded SQLite Durable Objects (v${BLOODWORKER_VERSION})

Every mutation executes as a pure deterministic Blood WASM transition (\`runtime/blood/bw_mutation.blood\`):
\`\`\`text
(ShardState, DeltaOp, VerifiedClaims) -> Result<(NextState, Patch, Effects[], Compensation), Repair422 | Conflict409>
\`\`\`

## 1. Three-Mode Mutation Contract (\`X-BloodWorker-Mode\` / \`?mode=\`)
- \`simulate\`: Zero state/stage/outbox writes; returns projected patch, effects, and inverse undo patch (allowed for \`read_only\`).
- \`stage\`: Acquires an exclusive time-bounded lease (\`X-BloodWorker-Stage-Ttl-Ms: 1000..300000\`), checks lock conflicts (\`409 STAGE_LEASE_CONFLICT\`), returns an HMAC-SHA256 \`commit_token\` (\`stgv1.<hex>\`), and auto-expires via Durable Object \`alarm()\`.
- \`commit\`: Applies state + immutable \`bw_mutation_log\` + \`bw_outbox\` + budgets + \`Idempotency-Key\` inside **one synchronous \`transactionSync\`** (zero split-brain).

## 2. Core Reference Endpoints
- \`GET /v1/shards/{shard_id}/state\` — Inspect shard state, seq, active stage leases, and pending outbox count.
- \`POST /v1/shards/{shard_id}/mutate\` — Execute \`transfer\`, \`increment\`, \`decrement_bounded\`, \`set_add\`, \`set_remove\`, \`put_entity\`, \`patch_entity\`, or \`delete_entity\`.
- \`POST /v1/shards/{shard_id}/transfers\` — Shortcut for \`requires_approval\` double-entry transfer.
- \`POST /_mutations/{stage_id}/commit\` & \`POST /_mutations/{stage_id}/abort\` — Commit (with \`X-Commit-Token\` + approval) or abort a staged lease.
- \`POST /_mutations/{mutation_id}/undo\` — Compensating undo restoring exact prior balances/entities.
- \`GET /v1/shards/{shard_id}/_mutations/log\` | \`GET .../outbox\` | \`POST .../outbox/drain\`.

## 3. Causal Concurrency & Self-Healing \`409 Conflict\`
Pass \`If-Match: "<version>"\` (or \`expected_version\`). On version mismatch, BloodWorker returns \`409 VERSION_CONFLICT\` with \`conflicting_fields\`, latest entity state, and an RFC 6902 \`rebase_patch\`.

## 4. BloodSpec Sharding & Mutation Directives
\`\`\`blood
// @bloodworker.shard key="tenant_id"
/// @bloodworker.route POST /v1/tenants/{tenant_id}/transfers tier="requires_approval" idempotent=true shard="tenant_id"
/// @bloodworker.mutation kind="transfer|delta|entity" reversible=true max_stage_ttl_ms=60000
\`\`\`
- Supported \`@bloodworker.mutation\` kinds: \`transfer\` (double-entry balance transfers), \`delta\` (bounded counter/set deltas), and \`entity\` (versioned entity put/patch/delete).
`,
  },

  fabric: {
    summary: "Stateful Fabric & Multi-Service Mesh (`fabric.blood`): cf.Db, cf.State, cf.PubSub, @bloodworker.use & --fabric commands",
    body: `# Stateful Fabric & Multi-Service Mesh (\`fabric.blood\`)

## 1. Binary Capability ABI (\`bw_cap_step\`)
Multi-step host capability batching (\`cf.Db\`, \`cf.State\`, \`cf.PubSub\`, \`cf.Kv\`, \`cf.R2\`, \`cf.Queue\`, \`cf.Ai\`, \`cf.Vectorize\`, \`cf.Email\`, \`ext.CustomSdk\`) via a versioned little-endian binary frame completely isolated from the zero-alloc \`bw_fast_exec\` hot path. \`dry_run=true\` and \`ReadOnly\` scope NEVER emit mutating opcodes (verified in \`blood-core/model_tests.blood\`).

## 2. \`cf.Db\` — D1 (\`sql\`), Hyperdrive (\`postgres\`), \`bloodworker diff\` & \`@upcast\`
- Declare \`// @bloodworker.table name="items" scope="global" replication="first-unconstrained" fields="id:str,title:str"\`, \`// @bloodworker.binding kind="sql" name="DB"\` (alias for \`d1\`), or \`// @bloodworker.binding kind="postgres" name="PG_DB"\` (alias for \`hyperdrive\`) + \`engine="postgres"\`.
- Secrets Store: \`// @bloodworker.secret API_KEY store="secrets_store" store_id="my-store"\`.
- Check schema/contract evolution and Cloudflare infra diff before deploy:
  \`\`\`sh
  bloodworker diff old/service.blood new/service.blood --json
  bloodworker diff my-svc --infra --env prod
  \`\`\`
  Rejects breaking removals, narrowed bounds/enums, shard key changes, or untagged column type changes (exit \`1\`). Mark safe removals with \`/// @bloodworker.deprecated reason="..."\` and migrations with \`// @bloodworker.upcast table="items" from=1 to=2\`.
- \`BwShardDO\` lazily upcasts \`schema_version < 2\` entities on read and during \`alarm()\` compaction via Blood WASM \`bw_upcast_entity\`.

## 3. \`cf.State\` — Sharded SQLite Redis-Style Primitives & Edge Cache
- Declare \`// @bloodworker.state key="tenant_id" adapter="do|upstash"\` in a single \`service.blood\` file.
- \`GET|PUT|DELETE /v1/state/{ns}/kv/{key}\` (\`ex_ms\`, \`nx\`, \`xx\`) & \`POST /v1/state/{ns}/kv/{key}/incr\`
- \`POST /v1/state/{ns}/locks/{key}/acquire|renew|release\` — monotonic \`fencing_token\` & DO \`alarm()\` TTL expiry
- \`POST /v1/state/{ns}/zset/{key}/add\`, \`GET .../range\`, \`DELETE .../{member}\`
- \`POST /v1/state/{ns}/ratelimit/{bucket}\` — sliding-window rate limits (\`200\` / \`429\` + \`Retry-After\`)
- \`/// @bloodworker.cache ttl=60 scope="public"\` on \`GET\` \`read_only\` routes for Cloudflare Cache API (\`caches.default\`).

## 4. \`cf.PubSub\` — WebSocket Hibernation & Reactive Shard Sync
- Declare \`// @bloodworker.pubsub key="room_id" resumable=true\` in a single \`service.blood\` file.
- \`GET /v1/rooms/{room_id}/ws\` — Cloudflare WebSocket Hibernation (\`ctx.acceptWebSocket\`, \`serializeAttachment\`, \`webSocketMessage\`) with SQLite \`Last-Event-ID\` replay.
- \`GET /v1/rooms/{room_id}/stream\` — Resumable SSE (\`Last-Event-ID\`).
- \`POST /v1/rooms/{room_id}/messages\` — Persists in SQLite & broadcasts to all hibernated WebSockets (returns HTTP \`202\`).
- \`GET /v1/shards/{shard_id}/stream\` — Live reactive mutation sync patches (WS Hibernation or SSE).

## 5. Whole-Project \`fabric.blood\` Multi-Service Mesh & Verified Fabric Workflows (v3.0.0)
Print and orchestrate a coordinated workspace of microservices wired together via zero-latency Cloudflare Service Bindings (\`// @bloodworker.use service="ledger"\` / \`// @bloodworker.edge from="coordinator" to="resource" via="rpc" scopes="read_only,mutating"\`):
\`\`\`text
// fabric.blood (BloodWorker 3.0.0 Verified Fabric)
// @bloodworker.fabric name="verified-allocation" version="3.0.0" profile="verified" tenant_key="tenant_id"
// @bloodworker.service_ref name="resource" path="./services/resource"
// @bloodworker.service_ref name="coordinator" path="./services/coordinator" public_prefix="/v1/allocations"
// @bloodworker.edge from="coordinator" to="resource" via="rpc" scopes="read_only,mutating"
// @bloodworker.workflow id="allocation" service="coordinator" max_mutating_attempts=3 max_lookup_attempts=2 initial="pending" key="tenant_id,request_id" terminal="committed,released,rejected" recovery="review"
// @bloodworker.transition id="reserve" from="pending" call="resource.reserve" outcomes="ok:held,denied:rejected,unknown:reconciling"
// @bloodworker.transition id="commit" from="held" call="resource.commit" outcomes="ok:committed,denied:releasing,unknown:reconciling"
// @bloodworker.transition id="release" from="releasing" call="resource.release" outcomes="ok:released,unknown:reconciling"
// @bloodworker.transition id="lookup" from="reconciling" call="resource.lookup" outcomes="committed:committed,held:releasing,released:released,rejected:rejected,unknown:review"
// @bloodworker.obligation id="ALLOC-01" subject="allocation" oracle="single_commit" evidence="bounded_model,workerd,persisted_state,mutation"
\`\`\`
- Every remote \`@bloodworker.transition\` MUST map \`unknown:<next_state>\` and match callee closed \`@bloodworker.returns\` discriminants (write \`/// @bloodworker.returns status=200 outcome="ok|denied"\`, \`outcome:enum(ok|denied)\`, or repeated \`/// @bloodworker.returns status=200 outcome="ok"\` lines). Unrecognized 2xx discriminants or transport timeouts coerce fail-closed to \`unknown\` in \`BwServiceDO\`, while pre-dispatch attempt counters persist durably in reserved SQLite tables (\`bw_workflow_{instances,attempts,reviews}\`) with bounded TTL/4096-row pruning across restarts.
- **Self-Serve Verified Fabric Flow:**
  1. Scaffold a runnable Verified Fabric: \`bloodworker print verified-fabric my-mesh\` (or \`bloodworker print fabric my-mesh --profile verified\`)
  2. Sign \`.bloodworker/design.lock\` with an out-of-workspace Ed25519 Design Authority key: \`bloodworker design lock my-mesh --json\` (or \`bloodworker authority init --json\` to inspect \`BLOODWORKER_DESIGN_PUBLIC_KEY\` & \`BLOODWORKER_RELEASE_PUBLIC_KEY\`)
  3. Plan & check contracts upfront: \`bloodworker plan my-mesh --fabric --json\` (or \`--migrate-scan\` on existing fabrics)
  4. Verify end-to-end with proofs + live Miniflare mesh + mutations: \`bloodworker verify my-mesh --fabric --profile verified --strict --e2e --mutations --env prod --json\`
  5. Check prod release gate & promote exact verified bytes with zero rebuilds: \`bloodworker release check --run <RUN_ID> --target prod --simulate-prod --dir my-mesh --json\` then \`bloodworker deploy my-mesh --fabric --env prod --verified-run <RUN_ID>\`.

## 6. Compiler-Enforced Multi-Tenancy (\`needs { cf.Tenant }\`) & External Capabilities
- Any route with \`shard="..."\` or \`tenant_required=true\` MUST declare \`/// @bloodworker.needs cf.Tenant\` (or Blood \`needs { cf.Tenant }\`). Omitting it fails \`bloodworker verify\` with \`MISSING_TENANT_EFFECT\`.
- Declare custom external SDK adapters with \`/// @bloodworker.needs ext.CustomSdk\` so side effects remain explicit and verifiable.
`,
  },

  migration: {
    summary: "v2.x to v3.0.0 hard-cut migration checklist, canonical renames, SQL/DO hardening & Cloudflare DO cutover",
    body: `# Migrating to BloodWorker v${BLOODWORKER_VERSION} (${BLOODWORKER_ORIGIN})

BloodWorker \`v${BLOODWORKER_VERSION}\` is a **zero-legacy hard-cut release** launching **${BLOODWORKER_ORIGIN}** and **github.com/${BLOODWORKER_REPO}**.

## 1. Canonical v3.0.0 Renames
- **CLI:** \`bloodworker\` (short alias: \`bw\`). Install via \`curl -fsSL ${BLOODWORKER_ORIGIN}/install.sh | sh -s -- --install-skill\`.
- **Directives:** \`@bloodworker.*\` and short alias \`@bw.*\` (both supported in parser, \`sql-verify\`, and signed \`design_ref\` inventories).
- **Blood SDK:** \`BwCtx\`, \`BwResp\`, \`BwEffect\`, \`BwTenant\`, \`BwKv\`, \`BwR2Put\`, \`BwRpcCall\`; helpers \`bw_json\`, \`bw_error\`, \`bw_await\`, \`bw_await_all\`, \`bw_db_*\`, \`bw_sql_*\`, \`bw_state_*\`, \`bw_kv_*\`, \`bw_r2_*\`, \`bw_pubsub_*\`, \`bw_rpc_*\`, \`bw_row_*\`.
- **Env Vars & Headers:** \`BLOODWORKER_API_KEYS\`, \`BLOODWORKER_APPROVAL_SECRET\`, \`BLOODWORKER_DEV_MODE\`, \`BLOODWORKER_EDGE_READ_FAST_PATH\`; headers \`X-BloodWorker-*\` (trusted \`x-bloodworker-*\` ingress headers stripped externally).
- **Workspace & DOs:** Generated build/evidence dir \`.bw/\` (tracked \`.bloodworker/design.lock\` unchanged); DO classes \`BwServiceDO\`, \`BwShardDO\`, \`BwStateDO\`, \`BwRoomDO\`, \`BwLedgerDO\` (bindings \`BW_SERVICE\`, \`BW_SHARD\`, \`BW_STATE\`, \`BW_ROOM\`, \`BW_LEDGER\`).
- **MCP & Container:** 14 deduplicated \`bloodworker.*\` tools, 3 \`bloodworker.*\` prompts, \`bloodworker://{llms-full,spec,skill,guide/*}\` resources; DevContainer image \`ghcr.io/jamesfincher/bloodworker:v${BLOODWORKER_VERSION}\`.

## 2. Security & Durability Hardening
- **Reserved \`bw_*\` / \`_bw_*\` SQLite tables & SQLite \`nm ::= STRING\` guard:** User tables cannot start with \`bw_\` or \`_bw_\`. Raw SQL referencing \`bw_*\` tables, single-quoted table identifiers (\`SELECT * FROM 'orders'\`), or runtime DDL (\`DROP\`/\`ALTER\`/\`CREATE\`/\`PRAGMA\`/\`ATTACH\`/\`DETACH\`) is rejected \`403\` across build-time \`sql-verify\`, Blood WASM \`bw_service_policy\`, and the host SQLite driver.
- **Production Rate Budgets:** \`canUseEdgeReadFastPath\` and \`PERF-01\` \`isStatelessPublic\` require \`cost === 0\` or \`/health\` in production (explicit \`BLOODWORKER_EDGE_READ_FAST_PATH="true"\` opt-in for isolate-local read budgets).
- **Bounded DO SQLite Retention:** \`BwLedgerDO\` and \`BwServiceDO\` automatically prune expired budgets, \`'committed'\` effect-journal rows, terminal non-recovery workflow instances/attempts, and 7-day workflow reviews (\`4096\`-row caps).

## 3. Cloudflare Durable Objects Cutover
- **Stateless/docs/staging Workers at legacy \`migration_tag = "v3"\`:** Delete the pre-3.0 Worker once (\`npx wrangler delete --name <worker> --force\`), then run \`npm run deploy\` so fresh \`v1..v3\` SQLite DO tags provision cleanly.
- **Stateful production Workers:** Add an explicit \`v4\` \`renamed_classes\` migration in \`wrangler.toml\` mapping old DO classes to \`Bw*DO\` before deploying.
`,
  },

  traps: {
    summary: "Common Blood 0.0.30, BloodSpec, .dev.vars & Cloudflare binding pitfalls (avoid Rust/JS habits!)",
    body: `# Blood ${BLOOD_VERSION} & BloodWorker Traps for AI Agents

| Common Mistake (Rust/JS habit) | Exact Blood ${BLOOD_VERSION} / BloodWorker Fix |
|---|---|
| \`@route("GET", "/x")\` custom attribute | Blood rejects unknown \`@\` attributes. Use \`/// @bloodworker.route GET /x\` directly above \`pub fn handle_*(ctx: BwCtx) -> BwResp\`. |
| Blank line between \`///\` doc comment and \`pub fn\` | Blood requires \`///\` to attach directly to an item. Use \`// @bloodworker.*\` (two slashes) at top of file, and no blank line after \`/// @bloodworker.route\`. |
| \`let mut x = 0\` | \`let\` is mutable by default in Blood — write \`let x: u64 = 0u64\`. |
| \`Some(x)\`, \`None\`, \`Ok(x)\`, \`Err(e)\` | Always dot-prefix variants: \`.Some(x)\`, \`.None\`, \`.Ok(x)\`, \`.Err(e)\`. |
| \`std::json::parse(s)\` | Use dot paths: \`try std.json.Value.parse(s)\` or \`try std.json.decode<MyType>(s)\`. |
| \`x as u64\` or \`xs.len\` | No \`as\` casts or field lengths: write \`x.to_u64()\` and \`xs.len()\`. |
| \`ctx.step == 0u32\` or \`ctx.step == 1u64\` | **\`ctx.step\` is \`u8\`!** Always compare against \`0u8\`, \`1u8\`, \`2u8\` (NEVER \`u32\`/\`u64\`). |
| \`s.as_bytes()\` for string byte indexing | Blood \`str\` has no \`.as_bytes()\`. Use \`s.byte(i)\` (or coerce \`let b: [u8] = s; b[i]\`). |
| \`@bloodworker.table ... shard="id" fields="id:str,..."\` | **\`shard="..."\` column must NOT collide with primary key \`id\`.** Declare distinct columns: \`fields="id:str,shard_id:str,..."\` with \`shard="shard_id"\`. |
| \`.dev.vars\` with \`BLOODWORKER_API_KEYS='[...]'\` or \`scope:"readOnly"\` | **Do NOT wrap \`.dev.vars\` JSON in outer single quotes** (\`BLOODWORKER_API_KEYS=[...]\`), and \`scope\` MUST be exact snake_case: \`read_only\`, \`standard\`, or \`admin\`. |
| Assuming \`db_insert\` & \`db_get\` return the same JSON shape | \`bw_db_insert\` / \`bw_db_upsert\` return flat row JSON (\`{"id":...}\`), whereas \`bw_db_get\` returns \`{"found":bool,"row":{...}}\` and \`bw_db_update\` returns \`{"updated":bool,"row":{...}}\` — use \`bw_row_str\`/\`i64\`/\`bool\` for both, and \`bw_row_found(res)\` ONLY on \`bw_db_get\` (\`"found"\`) or \`bw_db_update\` (\`"updated"\`)! |
| \`bw_kv_put(..., 30u32)\` expecting 30s expiry | Cloudflare Workers KV minimum TTL is 60s: values \`1..59\` clamp to \`60u32\` (\`0u32\` = no expiration). Also suffix \`u32\` for \`bw_kv_put\` TTL / \`bw_db_select\` limit and \`i64\` for \`bw_json_i64\` / \`bw_row_i64\`. |
| Provisioning D1 when single-DO SQLite suffices | Use \`scope="do"\` on \`@bloodworker.table\` to store rows directly in \`BwServiceDO\` SQLite with **zero D1 provisioning required**. |
| \`"price: $10"\` or \`/* comment */\` | Unescaped \`$\` interpolates in Blood strings (escape as \`"price: $$10"\`). Blood only supports \`//\` and \`///\` comments. |
| \`view_escapes\` when storing borrowed \`view\` | Call \`.clone()\` or \`.to_owned()\` when storing a borrowed \`view\` in an owned struct or \`Vec\`. |
| Guessing \`BwPair\` in \`bw_test_ctx_params\` | Parameter type is \`Vec<BwKv>\` — construct elements as \`BwKv { key: "id", value: "1" }\`. |
| \`blood lint\` \`swappable_str_params\` on helper fns | Functions with 4+ consecutive \`str\` params fail \`--strict\` lint; group related strings into a struct or use distinct param types. |
| \`std.crypto\` / \`pkg/tls\` in Blood | Pre-alpha Blood crypto is unaudited — use \`bw_sha256\`/\`bw_sha256_b64\`/\`bw_uuid\`/\`bw_now_iso\` (Web Crypto \`HOST_UTILS\`) and keep JWT/HMAC/TLS in Cloudflare Web Crypto (\`worker.ts\`). |
`,
  },
};

export const GUIDE_TOPIC_NAMES = Object.keys(GUIDE_TOPICS);

export function renderGuideList() {
  const lines = [
    `BloodWorker v${BLOODWORKER_VERSION} (${BLOODWORKER_ORIGIN}) + Blood v${BLOOD_VERSION} guide topics (run \`bloodworker guide <topic>\`, \`bloodworker guide list\`, or add \`--json\`):`,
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
    `# BloodWorker v${BLOODWORKER_VERSION} (${BLOODWORKER_ORIGIN}) & Blood v${BLOOD_VERSION} — Complete AI Agent Reference (llms-full.txt)`,
    "",
    `> Single-fetch complete manual teaching AI agents BOTH how to write idiomatic Blood ${BLOOD_VERSION} AND how to print, verify, and deploy Cloudflare Workers backends with BloodWorker (${BLOODWORKER_ORIGIN}).`,
    "",
    ...sections.flatMap((s) => ["---", "", s, ""]),
  ].join("\n");
}

export function renderSpecMd() {
  return [
    `# BloodWorker v${BLOODWORKER_VERSION} (${BLOODWORKER_ORIGIN}) — Canonical Specification`,
    "",
    `> **Release:** v${BLOODWORKER_VERSION} · **Blood Toolchain:** ${BLOOD_VERSION} · **Origin:** ${BLOODWORKER_ORIGIN} · **Repo:** https://github.com/${BLOODWORKER_REPO}`,
    "> **Single-Source Sharing:** Served live at `/spec.md` (and `/spec`, `?format=json`), `GET /` with `Accept: text/markdown`, `bloodworker guide spec-md` (or `bloodworker guide spec` for BloodSpec directives), and MCP resource `bloodworker://spec`.",
    "",
    "## 1. Architecture & Verbatim Binary Footprint",
    `- **Zero-Import Blood WASM Core:** Routing (\`@budget(max_heap_allocs: 0, max_buffer_copies: 0)\`), validation, self-healing \`422\` repair patches, capability/SQL/RPC/OAuth/HTTP policy, OpenAPI 3.1, \`/llms.txt\`, \`/.well-known/agent.json\`, and MCP emission compile from Blood ${BLOOD_VERSION} to \`wasm32-unknown-unknown\`.`,
    `- **Core Reference WASM (\`worker/dist/bloodworker.wasm\`):** \`998,284 B\` (\`974.9 KiB\`) raw / \`346,232 B\` (\`338.1 KiB\`) gzip-9 on Blood ${BLOOD_VERSION} (\`0\` host imports, \`33.0%\` of \`1 MiB\`, \`-14.3%\` raw / \`-10.8%\` gzip-9 vs Blood \`0.0.25\`).`,
    `- **Printed Blueprint WASM (\`--opt z --lto full\` on Blood ${BLOOD_VERSION}):** \`realtime-room\` \`48.9 KiB\` (\`50.1 kB\`), \`rag-agent\` \`74.4 KiB\` (\`76.2 kB\`), \`webhook-hub\` \`75.0 KiB\` (\`76.8 kB\`), \`api\` \`78.9 KiB\` (\`80.8 kB < 100 kB\`), \`ledger\` \`114.8 KiB\` (\`117.6 kB < 150 kB\`).`,
    `- **Cloudflare Edge Shell & Crypto Boundary:** All TLS, Clerk/OIDC RS256 JWKS, OAuth 2.1 PKCE, HMAC-SHA256 \`X-Approval-Token\` v2, and webhook signatures run strictly in Cloudflare Web Crypto (never pre-alpha Blood \`std.crypto\` or \`pkg/tls\`).`,
    "",
    "## 2. Security, Isolation & Durability Invariants",
    "- **Reserved `bw_*` / `_bw_*` Namespace & SQLite `nm ::= STRING` Guard:** User `@bloodworker.table` names cannot begin with `bw_` or `_bw_`. Build-time `cli/sql-verify.mjs`, Blood WASM `bw_service_policy`, and host `service-sql-driver.ts` all reject `bw_*` table access, single-quoted SQLite table identifiers (`FROM '...'`, `FROM a, '...'`, `JOIN '...'`, `INTO '...'`, `UPDATE [OR ...] '...'`, `TABLE [IF [NOT] EXISTS] '...'`, `schema.'...'`), and runtime DDL/PRAGMA/ATTACH statements (`403`).",
    "- **Production Rate-Budget Enforcement:** `canUseEdgeReadFastPath` and `PERF-01` `isStatelessPublic` only bypass DO accounting for `GET|HEAD /health` or `cost === 0` pure reads in production (explicit `BLOODWORKER_EDGE_READ_FAST_PATH=\"true\"` opt-in required for isolate-local read budgets).",
    "- **Bounded DO SQLite Retention & Atomic Checkpoints:** `BwLedgerDO` and `BwServiceDO` prune expired buckets, `'committed'` effect-journal rows, terminal non-recovery workflow instances/attempts, and 7-day workflow reviews (`4096`-row caps); local `.bloodworker/design.lock`, `release-manifest.json`, and deploy state write via temp-file + `fsyncSync` + atomic `renameSync`.",
    "- **Signed Candidate Inventories:** Both `@bloodworker.design_ref` and `@bw.design_ref` targets are hashed into release evidence and abort on post-verify drift.",
    "",
    "## 3. Two-Tier `BW-FAST` Verification",
    "- **Tier 1 (`npm run verify:fast`):** `12/12` parallel zero-daemon checks in `~2.1s` (Blood workspace + formal models, Max-Strict `tsc` + `checkJs`, ABI parity, floating-promises, package boundaries, zero-context eval, zero-legacy grep, `compound audit .`, direct V8 zero-import WASM smoke).",
    "- **Tier 2 (`npm run verify:release`):** `52` total steps (`40` Stage 2 parallel tasks) via Miniflare v5 + in-process `esbuild` + toolchain-hashed WASM/proof cache + POSIX process-group daemon-leak guard (`leakedDaemons: 0`).",
    "",
    "## 4. Docs & Spec Sharing Protocol",
    `- **HTTP Endpoints (${BLOODWORKER_ORIGIN}):** \`GET /\` (\`Accept: text/markdown\` supported + RFC 8288 \`Link\` headers), \`GET /spec.md\`, \`GET /migration.md\`, \`GET /llms.txt\`, \`GET /llms-full.txt\`, \`GET /skill.md\`, \`GET /guide/:topic\` (\`?format=json\`), \`GET /openapi.json\`, \`GET /.well-known/agent.json\`, \`POST /mcp\`, \`GET /docs\`.`,
    "- **CLI & MCP:** `bloodworker guide [topic|list|full|spec-md|skill|migration] [--json]` and `bloodworker mcp` (`bloodworker://llms-full`, `bloodworker://spec`, `bloodworker://skill`, `bloodworker://guide/<topic>`).",
    "",
    "---",
    "",
    GUIDE_TOPICS.spec.body.trim(),
    "",
    "---",
    "",
    GUIDE_TOPICS.fabric.body.trim(),
    "",
  ].join("\n");
}

export function renderSkillMd() {
  return `---
name: bloodworker
description: Build, formally verify, provision, and deploy Cloudflare Workers edge backends and multi-service fabrics in Blood ${BLOOD_VERSION} using BloodWorker (bloodworker.dev — single-file BloodSpec service.blood or fabric.blood -> zero-import Blood WASM + Cloudflare Worker + cf CLI control plane + OpenAPI/MCP/SDKs). Use whenever writing Blood ${BLOOD_VERSION} services, printing BloodWorker blueprints or fabrics, configuring Cloudflare bindings/security/DNS, or running bloodworker mcp.
---

# BloodWorker (bloodworker.dev) + Blood ${BLOOD_VERSION} Agent Skill

**Clean-Slate AI Advantage:** Blood ${BLOOD_VERSION} + BloodWorker carry zero outdated legacy-framework training baggage, and every route, validator, auth tier, and Cloudflare binding lives co-located in one verifiable \`service.blood\` file.

When building, verifying, or deploying Cloudflare Workers edge APIs and backends with BloodWorker:

1. **Check environment & fetch focused offline docs:**
   - Run \`bloodworker doctor [--json] [--fix]\` (or \`bloodworker.doctor\` over MCP) to verify Node \`>= 20\`, Blood ${BLOOD_VERSION}, \`wrangler\`, \`cf\`, Docker fallback, and \`pkg/verify\` cache.
   - Read offline docs via \`bloodworker guide <topic>\` (\`overview\`, \`blood\`, \`spec\`, \`sdk\`, \`fullstack\`, \`blueprints\`, \`verify\`, \`deploy\`, \`mutations\`, \`fabric\`, \`migration\`, \`traps\`), \`blood guide <topic>\`, \`${BLOODWORKER_ORIGIN}/llms-full.txt\`, \`${BLOODWORKER_ORIGIN}/spec.md\`, \`${BLOODWORKER_ORIGIN}/migration.md\` (or \`curl -H "Accept: text/markdown" ${BLOODWORKER_ORIGIN}/\`), or \`bloodworker://llms-full\`, \`bloodworker://spec\`, \`bloodworker://skill\`, \`bloodworker://guide/<topic>\` via \`bloodworker mcp\`.
2. **Start from \`init\`, a live-wired blueprint, or a fabric** rather than hand-writing boilerplate:
   - Guided starter: \`bloodworker init <dir>\`
   - Single service: \`bloodworker print <api|ledger|webhook-hub|realtime-room|rag-agent> <dir> --name <svc>\` (all 5 wire real DB/DO/Queue/PubSub/Vectorize+AI bindings)
   - Multi-service mesh: \`bloodworker print fabric <dir>\` (scaffolds \`fabric.blood\` + linked services using \`@bloodworker.use service="..."\`)
3. **Golden Pattern (Single-File \`service.blood\` + \`.dev.vars\` — \`@bloodworker.*\` and \`@bw.*\` directives, \`BLOODWORKER_API_KEYS\`/\`BLOODWORKER_APPROVAL_SECRET\` env vars, and \`BwCtx\`/\`BwResp\`/\`bw_*\` Blood SDK):**
\`\`\`blood
namespace notes_app

// @bloodworker.service name="notes-app" version="1.0.0" auth="required" cors="*"
// @bloodworker.table name="notes" scope="do" fields="id:str,title:str"

/// @bloodworker.route POST /v1/notes summary="Create note" tier="mutating" cost=2 idempotent=true
/// @bloodworker.needs cf.Db
/// @bloodworker.validate title:str(1..120)
/// @bloodworker.example {"title":"Ship BloodWorker"}
pub fn handle_create_note(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let title = bw_json_str(ctx.body, "title") ?? ""
        return bw_await(bw_db_insert("notes", "{\\"title\\":\\"\${bw_json_escape(title)}\\"}"))
    }
    let saved = ctx.effect_result(0u64) ?? "{}"
    let nid = bw_row_str(saved, "id") ?? ""
    bw_json(201u16, "{\\"id\\":\\"\${bw_json_escape(nid)}\\",\\"note\\":\${saved}}")
}
\`\`\`
\`\`\`ini
# .dev.vars (plain JSON, NO outer single quotes; scope: read_only | standard | admin)
BLOODWORKER_API_KEYS=[{"token":"tok_dev_1","principal":"dev","scope":"admin","maxBudget":5000,"shards":["*"]}]
BLOODWORKER_APPROVAL_SECRET=replace-with-32-byte-random-hex
\`\`\`
4. **Keep \`service.blood\` 100% valid Blood ${BLOOD_VERSION}:**
   - Top-of-file \`// @bloodworker.*\` (or \`// @bw.*\`): \`service\` (\`auth="required|public|optional"\`; \`"hmac"\` is route-only with \`verify_hmac\`), \`middleware\`, \`table\` (\`scope="global|shard|do"\`; never collide \`shard\` with PK \`id\`), \`secret\`, \`shard\`, \`state\`, \`pubsub\`, \`upcast\`, \`redact\` (\`fields="llmApiKey,..."\` strips sensitive JSON keys in Blood WASM), \`binding\` (\`sql\`/\`d1\`, \`blob\`/\`r2\`, \`postgres\`/\`hyperdrive\`, \`vector\`/\`vectorize\`, \`kv\`, \`queue\`, \`ai\`, \`email\`, \`workflow\` \`class_name="..."\` \`handler="./ext/workflows.ts"\`, \`image\`/\`images\`, \`analytics\`/\`analytics_engine\` \`dataset="..."\`; supports explicit \`bucket="..."\`/\`database="..."\`/\`namespace="..."\`/\`queue="..."\`/\`id="..."\`), \`domain\`, \`auth\` (Clerk \`CLERK_JWKS_URL\`/\`__session\` + browser cookie \`/_auth/session\` via \`BLOODWORKER_SESSION_*\`), \`mcp\`, \`waf\`, \`guard\`, \`access\`, \`ai_security\`, \`on_r2_upload\`, \`on_queue\`, \`on_email\`, \`container\`, \`use\` (plus optional \`ext/middleware.ts\`, \`ext/jobs.ts\`, & \`ext/workflows.ts\` escape hatches).
   - Route \`/// @bloodworker.*\` (no blank line before \`pub fn\`): \`route\`, \`extract\` (supports \`path:id pattern="slug|uuid|alnum|int|safe_key"\`), \`validate\`, \`example\`, \`returns\`, \`redact\`, \`needs\` (\`cf.Tenant\`, \`cf.Db\`, \`cf.State\`, \`cf.PubSub\`, \`cf.Kv\`, \`cf.R2\`, \`cf.Queue\`, \`cf.Ai\`, \`cf.Vectorize\`, \`cf.Email\`, \`cf.Workflow\`, \`cf.Images\`, \`cf.Analytics\`, \`service.<name>\`, \`ext.CustomSdk\`), \`cache\`, \`mutation\`, \`deprecated\`, \`waf\`, \`guard\`, \`access\`.
   - Blood SDK & Traps: \`ctx.step\` is \`u8\` (\`0u8\`, \`1u8\`); \`ctx.effect_results\` resets each step; \`BwJsonObj\` (\`bw_json_obj\`, \`bw_obj_*\`, \`bw_obj_finish\`); \`ctx.org_id()\`, \`ctx.org_role()\`, \`ctx.auth_source()\`, \`ctx.body_byte_len()\`, \`ctx.scratch()\`; \`cf.State\` \`bw_state_*\` + \`bw_ratelimit_allowed\`; \`bw_kv_cache_fill\`; R2 \`bw_r2_get_b64\`, \`bw_r2_put_b64\`, \`bw_r2_put_req_body\`, \`bw_r2_presign_get\`/\`put\` (SigV4), \`bw_r2_get_range\`, \`bw_r2_list\`, \`bw_r2_delete_many\`/\`prefix\`, \`bw_binary_b64\`, \`bw_r2_stream_resp\` (\`251u8\`: \`Range\` \`206\`/\`416\`); Workflows \`bw_workflow_create\`/\`status\`/\`send_event\`/\`terminate\`; Images \`bw_images_transform_r2\`/\`info_r2\`/\`stream_r2_resp\` (\`BwImageTransform\`); Analytics \`bw_analytics_write\`; \`bw_pubsub_publish\` (WS/SSE \`?follow=true&live_only=true\`); \`HOST_UTILS\` \`bw_sha256\`, \`bw_sha256_b64\`, \`bw_uuid\`, \`bw_now_iso\`, \`bw_scratch_set\` + extractors \`bw_now_iso_str\`, \`bw_now_ms_i64\`, \`bw_uuid_str\`, \`bw_sha256_hex\`; \`bw_test_ctx_params\` takes \`Vec<BwKv>\`; \`bw_row_str\`/\`i64\`/\`bool\` & \`bw_row_found\`; \`?simulate=true\` (\`0x55145\`); \`bw_kv_put\` TTL \`1..59\` clamps to \`60u32\`; \`s.byte(i)\`; no \`let mut\`; repeat \`mut\`/\`move\`; \`.len()\`; \`.Some(v)\`/\`.None\`/\`.Ok(v)\`/\`.Err(e)\`; \`x.to_u64()\`; \`//\` comments; escape \`$\` as \`$$\`.
5. **Fast Dev Inner Loop, Docker/VM Fallbacks, Migrations & Auto-Testing:**
   - Inner loop: \`bloodworker build <dir> --fast\` (runs \`blood --all-errors --json check\` + \`blood lint --json\` upfront; add \`--dead\` for dead-code checks), \`bloodworker lint <dir> --fix\` (auto-repairs safe Blood ${BLOOD_VERSION} copy/clone lints in \`service.blood\`), or \`bloodworker dev <dir>\` (\`--opt 0 --lto thin\`, Wrangler v4 \`wrangler.local.jsonc\`, auto-copied user \`./migrations/*.sql\`, and edge-isolate \`read_only\` fast path).
   - Full verification: \`bloodworker verify <dir> --e2e --strict\` (add \`--fuzz 5s\`, \`--replay bt1_...\`, \`--guard\`, \`--fix\`, \`--dead\`, \`--ui\` for Playwright browser smoke, \`--docker\` without local Blood; \`bloodworker doctor --fix\` pins Blood ${BLOOD_VERSION} via \`blood toolchain install/default\`) — runs \`blood --all-errors check\`, \`blood lint\`, \`blood test\` + \`@budget\` 0-alloc + \`pkg/verify\`, SQLite migration check, auto-seeded CRUD + cold DO restart E2E, and \`<100/150/250 KB\` tiered gzipped WASM gates.
   - Multi-service Verified Fabric: \`bloodworker print verified-fabric <dir>\`, \`bloodworker design lock <dir> --json\` (out-of-workspace Ed25519 key; run \`bloodworker authority init --json\` to export \`BLOODWORKER_DESIGN_PUBLIC_KEY\` / \`BLOODWORKER_RELEASE_PUBLIC_KEY\`), \`bloodworker plan [dir] --fabric [--migrate-scan] --json\`, \`bloodworker verify [dir] --fabric --profile verified --strict --e2e --mutations --json\` (enforces signed \`.bloodworker/design.lock\`, closed \`@bloodworker.returns status=200 outcome="ok|denied"\` discriminants with mandatory \`unknown\` handling, dual Blood \`pkg/verify\` + BFS explorer, live \`workerd\` RPC/fault replay, mutation suite, and signed \`release-manifest.json\`), \`bloodworker diagnose --run <ID> --json\`, \`bloodworker scenario run <ID> [--seed N] --json\`, \`bloodworker release check --run <ID> --target prod [--simulate-prod] --json\`, and zero-rebuild promotion \`bloodworker deploy --fabric --env prod --verified-run <ID>\`.
6. **Cloudflare \`cf\` CLI Control Plane, MCP & Security Boundary:**
   - \`bloodworker login\`, \`bloodworker secrets push <dir> --env prod --generate-approval-secret\`, \`bloodworker diff old.blood new.blood\`, \`bloodworker diff <dir> --infra --env prod\`, \`bloodworker deploy <dir> --env prod --dry-run --canary\`, \`bloodworker destroy <dir> --env preview\`, \`bloodworker replay <trace_id>\`.
   - \`bloodworker mcp\`: exposes 14 \`bloodworker.*\` tools (\`print\`, \`build\`, \`verify\`, \`diff\`, \`deploy\`, \`secrets\`, \`dlq_triage\`, \`replay\`, \`doctor\`, \`plan\`, \`capabilities\`, \`diagnose\`, \`scenario_run\`, \`release_check\`), 3 onboarding prompts, and \`bloodworker://{llms-full,spec,skill,guide/*}\` resources.
   - Sharded routes MUST declare \`/// @bloodworker.needs cf.Tenant\`. User tables cannot start with reserved \`bw_\` / \`_bw_\` prefixes, and raw SQL rejects \`bw_*\` tables, single-quoted SQLite table identifiers (\`FROM '...'\`), and runtime DDL (\`DROP\`/\`ALTER\`/\`CREATE\`/\`PRAGMA\`/\`ATTACH\`) across build-time, Blood WASM, and host SQL validators. Browser realtime auth uses \`POST /_auth/ws-ticket\` (\`rtk1.\` ticket in \`?ticket=\` or \`Sec-WebSocket-Protocol: bw-realtime, bw-ticket.<rtk1>\`). Single-use \`X-Approval-Token\` \`v2\` nonce replay returns \`403 APPROVAL_NONCE_REPLAYED\`. Never use pre-alpha Blood \`std.crypto\` or \`pkg/tls\`; keep TLS, Bearer/JWT/OAuth/HMAC-SHA256 (\`X-Approval-Token\` \`v2\`, \`X-Webhook-Signature\`) in Cloudflare Web Crypto and fail-closed \`BLOODWORKER_DEV_MODE="false"\`.
`;
}

export function renderInstallSh(repoSlug = BLOODWORKER_REPO) {
  return `#!/usr/bin/env sh
# BloodWorker (https://bloodworker.dev) + Blood installer
# Usage:
#   curl -fsSL ${BLOODWORKER_ORIGIN}/install.sh | sh
# Options (env or args):
#   BLOODWORKER_INSTALL_DIR=$HOME/.bloodworker   Install root
#   BLOODWORKER_VERSION=${BLOODWORKER_VERSION}                     Pinned release version (default: ${BLOODWORKER_VERSION})
#   BLOOD_VERSION=${BLOOD_VERSION}                         Pinned Blood compiler version (default: ${BLOOD_VERSION})
#   BLOODWORKER_REF=<ref>                        Explicit git ref/tag override (e.g. main)
#   BLOODWORKER_ALLOW_UNVERIFIED_TAG=1           Allow fallback to unverified tag archive if release asset/SHA256SUMS is 404
#   BLOODWORKER_SKIP_BLOOD=1 | --skip-blood      Skip installing Blood toolchain
#   BLOODWORKER_LOCAL_SRC=/path | --local        Install from a local BloodWorker checkout
#   --install-skill                              Install SKILL.md to ~/.agents/skills/bloodworker/ (+ ~/.claude/skills/bloodworker/ if ~/.claude exists)

set -eu

INSTALL_DIR="\${BLOODWORKER_INSTALL_DIR:-\$HOME/.bloodworker}"
BLOODWORKER_VERSION="\${BLOODWORKER_VERSION:-${BLOODWORKER_VERSION}}"
BLOOD_VERSION="\${BLOOD_VERSION:-${BLOOD_VERSION}}"
BW_REF="\${BLOODWORKER_REF:-}"
ALLOW_UNVERIFIED_TAG="\${BLOODWORKER_ALLOW_UNVERIFIED_TAG:-0}"
SKIP_BLOOD="\${BLOODWORKER_SKIP_BLOOD:-0}"
LOCAL_SRC="\${BLOODWORKER_LOCAL_SRC:-}"
INSTALL_SKILL=0
REPO="${repoSlug}"

while [ "\$#" -gt 0 ]; do
  case "\$1" in
    --skip-blood) SKIP_BLOOD=1 ;;
    --install-skill) INSTALL_SKILL=1 ;;
    --allow-unverified-tag) ALLOW_UNVERIFIED_TAG=1 ;;
    --local)
      shift
      LOCAL_SRC="\${1:-.}"
      ;;
    --dir)
      shift
      INSTALL_DIR="\${1:?missing dir}"
      ;;
    --version)
      shift
      BLOODWORKER_VERSION="\${1:?missing version}"
      ;;
    --blood-version)
      shift
      BLOOD_VERSION="\${1:?missing blood version}"
      ;;
    --ref)
      shift
      BW_REF="\${1:?missing ref}"
      ;;
    -h|--help)
      echo "BloodWorker installer (bloodworker.dev) — installs Blood + BloodWorker CLI into \$INSTALL_DIR"
      echo "Options: --skip-blood --install-skill --allow-unverified-tag --local PATH --dir PATH --version VER --ref REF"
      exit 0
      ;;
    *)
      echo "Unknown option: \$1" >&2
      exit 1
      ;;
  esac
  shift
done

BW_VER="\${BLOODWORKER_VERSION#v}"

say() { printf '==> %s\\n' "\$1"; }

# 0. Enforce Node.js >= 20 upfront
if ! command -v node >/dev/null 2>&1; then
  echo "error: Node.js (>= 20) is required to run bloodworker." >&2
  exit 1
fi

NODE_VER_RAW="\$(node -v 2>/dev/null || true)"
NODE_VER="\${NODE_VER_RAW#v}"
NODE_MAJOR="\${NODE_VER%%.*}"
case "\$NODE_MAJOR" in
  ''|*[!0-9]*)
    echo "error: unable to parse Node.js version '\${NODE_VER_RAW}' (Node.js >= 20 is required)." >&2
    exit 1
    ;;
esac
if [ "\$NODE_MAJOR" -lt 20 ]; then
  echo "error: Node.js >= 20 is required (found \${NODE_VER_RAW}). Please upgrade Node.js and retry." >&2
  exit 1
fi

validate_tarball() {
  _archive="\$1"
  tar -tvzf "\$_archive" > "\${_archive}.vlist"
  while IFS= read -r _line; do
    case "\$_line" in
      l*|h*|b*|c*|p*|s*|*"->"*)
        echo "error: refusing archive with unsafe non-regular entry (symlink/hardlink/device/fifo): \$_line" >&2
        exit 1
        ;;
      *" /"*|*" .."|*" ../"*|*"/.."|*"/../"*)
        echo "error: refusing archive with unsafe path entry: \$_line" >&2
        exit 1
        ;;
    esac
  done < "\${_archive}.vlist"
  tar -tzf "\$_archive" > "\${_archive}.list"
  while IFS= read -r _entry; do
    case "\$_entry" in
      /*|..|../*|*/..|*/../*)
        echo "error: refusing archive with unsafe path entry: \$_entry" >&2
        exit 1
        ;;
    esac
  done < "\${_archive}.list"
}

atomic_symlink() {
  _target="\$1"
  _link="\$2"
  _tmp="\${_link}.tmp.\$\$"
  rm -f "\$_tmp"
  ln -s "\$_target" "\$_tmp"
  node -e 'const fs = require("node:fs"); fs.renameSync(process.argv[1], process.argv[2]);' "\$_tmp" "\$_link"
}

verify_sha256() {
  _file="\$1"
  _sums="\$2"
  _asset="\$3"
  _expected="\$(awk -v f="\$_asset" '{ fname=\$2; sub(/^\\*/, "", fname); sub(/^.*\\//, "", fname); if (fname == f) { print tolower(\$1); exit } }' "\$_sums")"
  case "\$_expected" in
    ''|*[!0-9a-f]*)
      echo "error: missing or invalid SHA-256 entry for \${_asset} in SHA256SUMS.txt" >&2
      exit 1
      ;;
  esac
  if [ "\${#_expected}" -ne 64 ]; then
    echo "error: unexpected SHA-256 digest length for \${_asset} in SHA256SUMS.txt" >&2
    exit 1
  fi
  if command -v sha256sum >/dev/null 2>&1; then
    _actual="\$(sha256sum "\$_file" | awk '{print tolower(\$1)}')"
  elif command -v shasum >/dev/null 2>&1; then
    _actual="\$(shasum -a 256 "\$_file" | awk '{print tolower(\$1)}')"
  else
    echo "error: neither sha256sum nor shasum found; refusing unverified release download." >&2
    exit 1
  fi
  if [ "\$_actual" != "\$_expected" ]; then
    echo "error: SHA-256 checksum mismatch for \${_asset} (expected \${_expected}, got \${_actual})" >&2
    exit 1
  fi
  say "Verified SHA-256 checksum for \${_asset}"
}

# 1. Ensure exact pinned Blood toolchain (${BLOOD_VERSION}) is installed & active
if [ "\$SKIP_BLOOD" != "1" ]; then
  _blood_bin=""
  if [ -x "\$HOME/.blood/bin/blood" ]; then
    _blood_bin="\$HOME/.blood/bin/blood"
  elif command -v blood >/dev/null 2>&1; then
    _blood_bin="\$(command -v blood)"
  fi
  _blood_cur=""
  if [ -n "\$_blood_bin" ]; then
    _blood_cur="\$("\$_blood_bin" --version 2>/dev/null | awk '{for(i=1;i<=NF;i++) if (\$i ~ /^v?[0-9]+\\.[0-9]+\\.[0-9]+/) { sub(/^v/, "", \$i); print \$i; exit }}' || true)"
  fi
  if [ "\$_blood_cur" = "\$BLOOD_VERSION" ]; then
    say "Pinned Blood v\${BLOOD_VERSION} toolchain already active (\${_blood_bin})"
  else
    if [ -n "\$_blood_cur" ]; then
      say "Found Blood v\${_blood_cur}; installing and pinning Blood v\${BLOOD_VERSION} from https://blood-lang.org/install.sh"
    else
      say "Installing pinned Blood v\${BLOOD_VERSION} toolchain from https://blood-lang.org/install.sh"
    fi
    curl -fsSL https://blood-lang.org/install.sh | sh -s -- --version "\$BLOOD_VERSION"
  fi
fi

# 1b. Non-blocking checks for Cloudflare \`cf\` and \`wrangler\` CLIs
if command -v cf >/dev/null 2>&1; then
  say "cf CLI detected (\$(command -v cf))"
else
  say "Optional: Cloudflare 'cf' CLI not found — install with 'npm i -g cf' for zero-manual-setup deploys"
fi

if command -v wrangler >/dev/null 2>&1; then
  say "wrangler CLI detected (\$(command -v wrangler))"
else
  say "Optional: Cloudflare 'wrangler' CLI not found — install with 'npm i -g wrangler' for local workerd dev & E2E"
fi

# 2. Fetch or copy BloodWorker CLI runtime into staging area
mkdir -p "\$INSTALL_DIR/.staging" "\$INSTALL_DIR/releases"
STAGE_DIR="\$INSTALL_DIR/.staging/\$\$"
rm -rf "\$STAGE_DIR"
mkdir -p "\$STAGE_DIR"
trap 'rm -rf "\$STAGE_DIR"' EXIT

STAMP="\$(date +%Y%m%d%H%M%S)"
if [ -n "\$LOCAL_SRC" ]; then
  SRC_ROOT="\$(cd "\$LOCAL_SRC" && pwd)"
  RELEASE_ID="local-\${BW_VER}-\${STAMP}-\$\$"
  say "Installing BloodWorker from local checkout: \$SRC_ROOT"
else
  if [ -n "\$BW_REF" ]; then
    SAFE_REF="\$(printf '%s' "\$BW_REF" | tr '/:' '--')"
    RELEASE_ID="ref-\${SAFE_REF}-\${STAMP}-\$\$"
    TARBALL_URL="https://github.com/\${REPO}/archive/\${BW_REF}.tar.gz"
    say "Downloading BloodWorker (ref \${BW_REF}) from \${TARBALL_URL}"
    curl -fsSL "\$TARBALL_URL" -o "\$STAGE_DIR/bloodworker.tar.gz"
  else
    RELEASE_ID="v\${BW_VER}-\${STAMP}-\$\$"
    ASSET_NAME="bloodworker-v\${BW_VER}-cli.tar.gz"
    RELEASE_BASE="https://github.com/\${REPO}/releases/download/v\${BW_VER}"
    ASSET_URL="\${RELEASE_BASE}/\${ASSET_NAME}"
    SUMS_URL="\${RELEASE_BASE}/SHA256SUMS.txt"
    say "Downloading pinned BloodWorker v\${BW_VER} from \${ASSET_URL}"
    HTTP_CODE="\$(curl -sSL -w '%{http_code}' -o "\$STAGE_DIR/bloodworker.tar.gz" "\$ASSET_URL" || true)"
    if [ "\$HTTP_CODE" = "200" ]; then
      SUMS_CODE="\$(curl -sSL -w '%{http_code}' -o "\$STAGE_DIR/SHA256SUMS.txt" "\$SUMS_URL" || true)"
      if [ "\$SUMS_CODE" = "200" ]; then
        verify_sha256 "\$STAGE_DIR/bloodworker.tar.gz" "\$STAGE_DIR/SHA256SUMS.txt" "\$ASSET_NAME"
      elif [ "\$SUMS_CODE" = "404" ]; then
        if [ "\$ALLOW_UNVERIFIED_TAG" = "1" ]; then
          say "Warning: SHA256SUMS.txt not found (HTTP 404); continuing because --allow-unverified-tag / BLOODWORKER_ALLOW_UNVERIFIED_TAG=1 is set"
        else
          echo "error: SHA256SUMS.txt not found at \${SUMS_URL} (HTTP 404); refusing unverified release download. Pass --allow-unverified-tag (or BLOODWORKER_ALLOW_UNVERIFIED_TAG=1) or --ref <git-ref> to opt in explicitly." >&2
          exit 1
        fi
      else
        echo "error: failed to download \${SUMS_URL} (HTTP \${SUMS_CODE:-000}); refusing unverified release download." >&2
        exit 1
      fi
    elif [ "\$HTTP_CODE" = "404" ]; then
      if [ "\$ALLOW_UNVERIFIED_TAG" = "1" ]; then
        TAG_URL="https://github.com/\${REPO}/archive/refs/tags/v\${BW_VER}.tar.gz"
        say "Release asset \${ASSET_NAME} not found (HTTP 404); falling back to unverified tag \${TAG_URL} (--allow-unverified-tag)"
        curl -fsSL "\$TAG_URL" -o "\$STAGE_DIR/bloodworker.tar.gz"
      else
        echo "error: pinned release asset \${ASSET_NAME} not found at \${ASSET_URL} (HTTP 404); refusing unverified tag fallback. Pass --allow-unverified-tag (or BLOODWORKER_ALLOW_UNVERIFIED_TAG=1) or --ref <git-ref> to opt in explicitly." >&2
        exit 1
      fi
    else
      echo "error: failed to download \${ASSET_URL} (HTTP \${HTTP_CODE:-000})" >&2
      exit 1
    fi
  fi

  validate_tarball "\$STAGE_DIR/bloodworker.tar.gz"
  EXTRACT_DIR="\$STAGE_DIR/extract"
  mkdir -p "\$EXTRACT_DIR"
  tar -xzf "\$STAGE_DIR/bloodworker.tar.gz" -C "\$EXTRACT_DIR"
  if [ -f "\$EXTRACT_DIR/package.json" ] && [ -d "\$EXTRACT_DIR/bin" ]; then
    SRC_ROOT="\$EXTRACT_DIR"
  else
    SRC_ROOT="\$(find "\$EXTRACT_DIR" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
  fi
  if [ -z "\$SRC_ROOT" ] || [ ! -d "\$SRC_ROOT/bin" ] || [ ! -d "\$SRC_ROOT/cli" ]; then
    echo "error: archive does not contain a valid BloodWorker layout (missing bin/ or cli/)." >&2
    exit 1
  fi
fi

# 3. Stage immutable release, verify BEFORE flipping current/previous or writing bin/ shims
STAGED_RELEASE="\$STAGE_DIR/release"
mkdir -p "\$STAGED_RELEASE"
cp -R "\$SRC_ROOT/bin" "\$STAGED_RELEASE/bin"
cp -R "\$SRC_ROOT/cli" "\$STAGED_RELEASE/cli"
if [ -d "\$SRC_ROOT/runtime" ]; then
  cp -R "\$SRC_ROOT/runtime" "\$STAGED_RELEASE/runtime"
fi
cp "\$SRC_ROOT/package.json" "\$STAGED_RELEASE/package.json"
if [ -d "\$SRC_ROOT/skills" ]; then
  cp -R "\$SRC_ROOT/skills" "\$STAGED_RELEASE/skills"
fi
chmod +x "\$STAGED_RELEASE/bin/bloodworker.mjs"

RELEASE_DIR="\$INSTALL_DIR/releases/\${RELEASE_ID}"
mv "\$STAGED_RELEASE" "\$RELEASE_DIR"

say "Verifying staged BloodWorker release before activation"
if ! node "\$RELEASE_DIR/bin/bloodworker.mjs" guide list >/dev/null; then
  echo "error: pre-activation CLI verification failed; removing staged release and leaving prior installation untouched." >&2
  rm -rf "\$RELEASE_DIR"
  exit 1
fi

PREV_TARGET=""
if [ -L "\$INSTALL_DIR/current" ]; then
  PREV_TARGET="\$(readlink "\$INSTALL_DIR/current")"
  atomic_symlink "\$PREV_TARGET" "\$INSTALL_DIR/previous"
fi
atomic_symlink "releases/\${RELEASE_ID}" "\$INSTALL_DIR/current"

# 4. Install executable shims pointing through current/
mkdir -p "\$INSTALL_DIR/bin"
cat > "\$STAGE_DIR/shim" <<'EOF'
#!/usr/bin/env sh
DIR="\$(CDPATH= cd -- "\$(dirname -- "\$0")/.." && pwd)"
exec node "\$DIR/current/bin/bloodworker.mjs" "\$@"
EOF
chmod +x "\$STAGE_DIR/shim"
cp "\$STAGE_DIR/shim" "\$INSTALL_DIR/bin/bloodworker.tmp.\$\$" && mv "\$INSTALL_DIR/bin/bloodworker.tmp.\$\$" "\$INSTALL_DIR/bin/bloodworker"
cp "\$STAGE_DIR/shim" "\$INSTALL_DIR/bin/bw.tmp.\$\$" && mv "\$INSTALL_DIR/bin/bw.tmp.\$\$" "\$INSTALL_DIR/bin/bw"

# 5. Multi-IDE Agent Skill install
if [ "\$INSTALL_SKILL" = "1" ] && [ -f "\$INSTALL_DIR/current/skills/bloodworker/SKILL.md" ]; then
  SKILL_DEST="\$HOME/.agents/skills/bloodworker"
  mkdir -p "\$SKILL_DEST"
  cp "\$INSTALL_DIR/current/skills/bloodworker/SKILL.md" "\$SKILL_DEST/SKILL.md"
  say "Installed AI agent skill to \$SKILL_DEST/SKILL.md"
  if [ -d "\$HOME/.claude" ]; then
    CLAUDE_SKILL_DEST="\$HOME/.claude/skills/bloodworker"
    mkdir -p "\$CLAUDE_SKILL_DEST"
    cp "\$INSTALL_DIR/current/skills/bloodworker/SKILL.md" "\$CLAUDE_SKILL_DEST/SKILL.md"
    say "Installed Claude Code skill to \$CLAUDE_SKILL_DEST/SKILL.md"
  fi
fi

# 6. Pre-warm Blood pkg/verify cache (best-effort non-fatal if offline)
BLOOD_BIN="\$(command -v blood 2>/dev/null || echo "\$HOME/.blood/bin/blood")"
if [ "\$SKIP_BLOOD" != "1" ] && [ -x "\$BLOOD_BIN" ] && command -v git >/dev/null 2>&1 && [ -f "\$INSTALL_DIR/current/runtime/blood/package.lock" ]; then
  if [ ! -d "\$HOME/.cache/blood/v1/pkgs" ] || ! find "\$HOME/.cache/blood/v1/pkgs" -maxdepth 2 -name "break_gate.blood" 2>/dev/null | grep -q .; then
    say "Pre-warming Blood pkg/verify cache (best-effort)..."
    if (cd "\$INSTALL_DIR/current/runtime/blood" && "\$BLOOD_BIN" pkg fetch >/dev/null 2>&1); then
      say "Pre-warmed Blood pkg/verify cache"
    else
      say "Note: could not pre-warm Blood pkg/verify cache (offline or git unreachable); will fetch on first verify"
    fi
  fi
fi

# 7. Post-install verification with automatic rollback on failure
say "Verifying installed BloodWorker CLI"
if ! "\$INSTALL_DIR/bin/bloodworker" guide list; then
  echo "error: post-install CLI verification failed." >&2
  if [ -n "\$PREV_TARGET" ]; then
    say "Rolling back \$INSTALL_DIR/current -> \$PREV_TARGET"
    atomic_symlink "\$PREV_TARGET" "\$INSTALL_DIR/current"
  fi
  exit 1
fi

if [ -f "\$INSTALL_DIR/current/cli/doctor.mjs" ] && "\$INSTALL_DIR/bin/bloodworker" --help 2>/dev/null | grep -q "doctor"; then
  say "Running bloodworker doctor"
  "\$INSTALL_DIR/bin/bloodworker" doctor || true
fi

echo ""
echo "BloodWorker installed to \$INSTALL_DIR/bin/bloodworker (alias: bw)"
echo "Release: \$INSTALL_DIR/current -> releases/\${RELEASE_ID}"
echo "Add BloodWorker and Blood to your PATH:"
echo "  export PATH=\\"\\$HOME/.bloodworker/bin:\\$HOME/.blood/bin:\\$PATH\\""
echo ""
echo "Quickstart:"
echo "  bloodworker doctor         # Check local toolchain & environment readiness"
echo "  bloodworker print api hello && bloodworker verify hello && bloodworker dev hello"
echo "  bloodworker guide blood    # Blood ${BLOOD_VERSION} language reference"
echo "  bloodworker guide spec     # BloodWorker BloodSpec reference"
echo "  bloodworker guide sdk      # BloodWorker Blood SDK & multi-step capability reference"
`;
}
