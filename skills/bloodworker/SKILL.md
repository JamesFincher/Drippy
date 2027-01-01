---
name: bloodworker
description: Build, formally verify, provision, and deploy Cloudflare Workers edge backends and multi-service fabrics in Blood 0.0.30 using BloodWorker (bloodworker.dev — single-file BloodSpec service.blood or fabric.blood -> zero-import Blood WASM + Cloudflare Worker + cf CLI control plane + OpenAPI/MCP/SDKs). Use whenever writing Blood 0.0.30 services, printing BloodWorker blueprints or fabrics, configuring Cloudflare bindings/security/DNS, or running bloodworker mcp.
---

# BloodWorker (bloodworker.dev) + Blood 0.0.30 Agent Skill

**Clean-Slate AI Advantage:** Blood 0.0.30 + BloodWorker carry zero outdated legacy-framework training baggage, and every route, validator, auth tier, and Cloudflare binding lives co-located in one verifiable `service.blood` file.

When building, verifying, or deploying Cloudflare Workers edge APIs and backends with BloodWorker:

1. **Check environment & fetch focused offline docs:**
   - Run `bloodworker doctor [--json] [--fix]` (or `bloodworker.doctor` over MCP) to verify Node `>= 20`, Blood 0.0.30, `wrangler`, `cf`, Docker fallback, and `pkg/verify` cache.
   - Read offline docs via `bloodworker guide <topic>` (`overview`, `blood`, `spec`, `sdk`, `fullstack`, `blueprints`, `verify`, `deploy`, `mutations`, `fabric`, `migration`, `traps`), `blood guide <topic>`, `https://bloodworker.dev/llms-full.txt`, `https://bloodworker.dev/spec.md`, `https://bloodworker.dev/migration.md` (or `curl -H "Accept: text/markdown" https://bloodworker.dev/`), or `bloodworker://llms-full`, `bloodworker://spec`, `bloodworker://skill`, `bloodworker://guide/<topic>` via `bloodworker mcp`.
2. **Start from `init`, a live-wired blueprint, or a fabric** rather than hand-writing boilerplate:
   - Guided starter: `bloodworker init <dir>`
   - Single service: `bloodworker print <api|ledger|webhook-hub|realtime-room|rag-agent> <dir> --name <svc>` (all 5 wire real DB/DO/Queue/PubSub/Vectorize+AI bindings)
   - Multi-service mesh: `bloodworker print fabric <dir>` (scaffolds `fabric.blood` + linked services using `@bloodworker.use service="..."`)
3. **Golden Pattern (Single-File `service.blood` + `.dev.vars` — `@bloodworker.*` and `@bw.*` directives, `BLOODWORKER_API_KEYS`/`BLOODWORKER_APPROVAL_SECRET` env vars, and `BwCtx`/`BwResp`/`bw_*` Blood SDK):**
```blood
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
        return bw_await(bw_db_insert("notes", "{\"title\":\"${bw_json_escape(title)}\"}"))
    }
    let saved = ctx.effect_result(0u64) ?? "{}"
    let nid = bw_row_str(saved, "id") ?? ""
    bw_json(201u16, "{\"id\":\"${bw_json_escape(nid)}\",\"note\":${saved}}")
}
```
```ini
# .dev.vars (plain JSON, NO outer single quotes; scope: read_only | standard | admin)
BLOODWORKER_API_KEYS=[{"token":"tok_dev_1","principal":"dev","scope":"admin","maxBudget":5000,"shards":["*"]}]
BLOODWORKER_APPROVAL_SECRET=replace-with-32-byte-random-hex
```
4. **Keep `service.blood` 100% valid Blood 0.0.30:**
   - Top-of-file `// @bloodworker.*` (or `// @bw.*`): `service` (`auth="required|public|optional"`; `"hmac"` is route-only with `verify_hmac`), `middleware`, `table` (`scope="global|shard|do"`; never collide `shard` with PK `id`), `secret`, `shard`, `state`, `pubsub`, `upcast`, `redact` (`fields="llmApiKey,..."` strips sensitive JSON keys in Blood WASM), `binding` (`sql`/`d1`, `blob`/`r2`, `postgres`/`hyperdrive`, `vector`/`vectorize`, `kv`, `queue`, `ai`, `email`, `workflow` `class_name="..."` `handler="./ext/workflows.ts"`, `image`/`images`, `analytics`/`analytics_engine` `dataset="..."`; supports explicit `bucket="..."`/`database="..."`/`namespace="..."`/`queue="..."`/`id="..."`), `domain`, `auth` (Clerk `CLERK_JWKS_URL`/`__session` + browser cookie `/_auth/session` via `BLOODWORKER_SESSION_*`), `mcp`, `waf`, `guard`, `access`, `ai_security`, `on_r2_upload`, `on_queue`, `on_email`, `container`, `use` (plus optional `ext/middleware.ts`, `ext/jobs.ts`, & `ext/workflows.ts` escape hatches).
   - Route `/// @bloodworker.*` (no blank line before `pub fn`): `route`, `extract` (supports `path:id pattern="slug|uuid|alnum|int|safe_key"`), `validate`, `example`, `returns`, `redact`, `needs` (`cf.Tenant`, `cf.Db`, `cf.State`, `cf.PubSub`, `cf.Kv`, `cf.R2`, `cf.Queue`, `cf.Ai`, `cf.Vectorize`, `cf.Email`, `cf.Workflow`, `cf.Images`, `cf.Analytics`, `service.<name>`, `ext.CustomSdk`), `cache`, `mutation`, `deprecated`, `waf`, `guard`, `access`.
   - Blood SDK & Traps: `ctx.step` is `u8` (`0u8`, `1u8`); `ctx.effect_results` resets each step; `BwJsonObj` (`bw_json_obj`, `bw_obj_*`, `bw_obj_finish`); `ctx.org_id()`, `ctx.org_role()`, `ctx.auth_source()`, `ctx.body_byte_len()`, `ctx.scratch()`; `cf.State` `bw_state_*` + `bw_ratelimit_allowed`; `bw_kv_cache_fill`; R2 `bw_r2_get_b64`, `bw_r2_put_b64`, `bw_r2_put_req_body`, `bw_r2_presign_get`/`put` (SigV4), `bw_r2_get_range`, `bw_r2_list`, `bw_r2_delete_many`/`prefix`, `bw_binary_b64`, `bw_r2_stream_resp` (`251u8`: `Range` `206`/`416`); Workflows `bw_workflow_create`/`status`/`send_event`/`terminate`; Images `bw_images_transform_r2`/`info_r2`/`stream_r2_resp` (`BwImageTransform`); Analytics `bw_analytics_write`; `bw_pubsub_publish` (WS/SSE `?follow=true&live_only=true`); `HOST_UTILS` `bw_sha256`, `bw_sha256_b64`, `bw_uuid`, `bw_now_iso`, `bw_scratch_set` + extractors `bw_now_iso_str`, `bw_now_ms_i64`, `bw_uuid_str`, `bw_sha256_hex`; `bw_test_ctx_params` takes `Vec<BwKv>`; `bw_row_str`/`i64`/`bool` & `bw_row_found`; `?simulate=true` (`0x55145`); `bw_kv_put` TTL `1..59` clamps to `60u32`; `s.byte(i)`; no `let mut`; repeat `mut`/`move`; `.len()`; `.Some(v)`/`.None`/`.Ok(v)`/`.Err(e)`; `x.to_u64()`; `//` comments; escape `$` as `$$`.
5. **Fast Dev Inner Loop, Docker/VM Fallbacks, Migrations & Auto-Testing:**
   - Inner loop: `bloodworker build <dir> --fast` (runs `blood --all-errors --json check` + `blood lint --json` upfront; add `--dead` for dead-code checks), `bloodworker lint <dir> --fix` (auto-repairs safe Blood 0.0.30 copy/clone lints in `service.blood`), or `bloodworker dev <dir>` (`--opt 0 --lto thin`, Wrangler v4 `wrangler.local.jsonc`, auto-copied user `./migrations/*.sql`, and edge-isolate `read_only` fast path).
   - Full verification: `bloodworker verify <dir> --e2e --strict` (add `--fuzz 5s`, `--replay bt1_...`, `--guard`, `--fix`, `--dead`, `--ui` for Playwright browser smoke, `--docker` without local Blood; `bloodworker doctor --fix` pins Blood 0.0.30 via `blood toolchain install/default`) — runs `blood --all-errors check`, `blood lint`, `blood test` + `@budget` 0-alloc + `pkg/verify`, SQLite migration check, auto-seeded CRUD + cold DO restart E2E, and `<100/150/250 KB` tiered gzipped WASM gates.
   - Multi-service Verified Fabric: `bloodworker print verified-fabric <dir>`, `bloodworker design lock <dir> --json` (out-of-workspace Ed25519 key; run `bloodworker authority init --json` to export `BLOODWORKER_DESIGN_PUBLIC_KEY` / `BLOODWORKER_RELEASE_PUBLIC_KEY`), `bloodworker plan [dir] --fabric [--migrate-scan] --json`, `bloodworker verify [dir] --fabric --profile verified --strict --e2e --mutations --json` (enforces signed `.bloodworker/design.lock`, closed `@bloodworker.returns status=200 outcome="ok|denied"` discriminants with mandatory `unknown` handling, dual Blood `pkg/verify` + BFS explorer, live `workerd` RPC/fault replay, mutation suite, and signed `release-manifest.json`), `bloodworker diagnose --run <ID> --json`, `bloodworker scenario run <ID> [--seed N] --json`, `bloodworker release check --run <ID> --target prod [--simulate-prod] --json`, and zero-rebuild promotion `bloodworker deploy --fabric --env prod --verified-run <ID>`.
6. **Cloudflare `cf` CLI Control Plane, MCP & Security Boundary:**
   - `bloodworker login`, `bloodworker secrets push <dir> --env prod --generate-approval-secret`, `bloodworker diff old.blood new.blood`, `bloodworker diff <dir> --infra --env prod`, `bloodworker deploy <dir> --env prod --dry-run --canary`, `bloodworker destroy <dir> --env preview`, `bloodworker replay <trace_id>`.
   - `bloodworker mcp`: exposes 14 `bloodworker.*` tools (`print`, `build`, `verify`, `diff`, `deploy`, `secrets`, `dlq_triage`, `replay`, `doctor`, `plan`, `capabilities`, `diagnose`, `scenario_run`, `release_check`), 3 onboarding prompts, and `bloodworker://{llms-full,spec,skill,guide/*}` resources.
   - Sharded routes MUST declare `/// @bloodworker.needs cf.Tenant`. User tables cannot start with reserved `bw_` / `_bw_` prefixes, and raw SQL rejects `bw_*` tables, single-quoted SQLite table identifiers (`FROM '...'`), and runtime DDL (`DROP`/`ALTER`/`CREATE`/`PRAGMA`/`ATTACH`) across build-time, Blood WASM, and host SQL validators. Browser realtime auth uses `POST /_auth/ws-ticket` (`rtk1.` ticket in `?ticket=` or `Sec-WebSocket-Protocol: bw-realtime, bw-ticket.<rtk1>`). Single-use `X-Approval-Token` `v2` nonce replay returns `403 APPROVAL_NONCE_REPLAYED`. Never use pre-alpha Blood `std.crypto` or `pkg/tls`; keep TLS, Bearer/JWT/OAuth/HMAC-SHA256 (`X-Approval-Token` `v2`, `X-Webhook-Signature`) in Cloudflare Web Crypto and fail-closed `BLOODWORKER_DEV_MODE="false"`.
