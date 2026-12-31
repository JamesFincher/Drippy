---
name: bloodworker
description: Build, formally verify, provision, and deploy Cloudflare Workers edge backends and multi-service fabrics in Blood 0.0.25 using BloodWorker (bloodworker.dev — single-file BloodSpec service.blood or fabric.blood -> zero-import Blood WASM + Cloudflare Worker + cf CLI control plane + OpenAPI/MCP/SDKs). Use whenever writing Blood 0.0.25 services, printing BloodWorker blueprints or fabrics, configuring Cloudflare bindings/security/DNS, or running bloodworker mcp.
---

# BloodWorker (bloodworker.dev) + Blood 0.0.25 Agent Skill

**Clean-Slate AI Advantage:** Blood 0.0.25 + BloodWorker carry zero outdated legacy-framework training baggage, and every route, validator, auth tier, and Cloudflare binding lives co-located in one verifiable `service.blood` file.

When building, verifying, or deploying Cloudflare Workers edge APIs and backends with BloodWorker:

1. **Check environment & fetch focused offline docs:**
   - Run `bloodworker doctor [--json] [--fix]` (or `bloodworker.doctor` over MCP) to verify Node `>= 20`, Blood 0.0.25, `wrangler`, `cf`, Docker fallback, and `pkg/verify` cache.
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
4. **Keep `service.blood` 100% valid Blood 0.0.25:**
   - Top-of-file `// @bloodworker.*` (or `// @bw.*`): `service` (`auth="required|public|optional"`; `"hmac"` is route-only with `verify_hmac`), `middleware`, `table` (`scope="global|shard|do"`; never collide `shard` with PK `id`), `secret`, `shard`, `state`, `pubsub`, `upcast`, `binding` (`sql`/`d1`, `blob`/`r2`, `postgres`/`hyperdrive`, `vector`/`vectorize`, `kv`, `queue`, `ai`, `email`), `domain`, `auth` (incl. native Clerk `CLERK_JWKS_URL`/`CLERK_ISSUER`/`CLERK_AUDIENCE`, `Cookie: __session`, `org_id` shard binding, `org_role` `org:admin|member|viewer`, loopback `http://127.0.0.1` JWKS in dev), `mcp`, `waf`, `guard`, `access`, `ai_security`, `on_r2_upload`, `on_queue`, `on_email`, `container`, `use` (plus optional `ext/middleware.ts` escape hatch).
   - Route `/// @bloodworker.*` (no blank line before `pub fn`): `route`, `extract`, `validate`, `example`, `returns`, `needs` (`cf.Tenant`, `cf.Db`, `cf.State`, `cf.PubSub`, `cf.Kv`, `cf.R2`, `cf.Queue`, `cf.Ai`, `cf.Vectorize`, `cf.Email`, `service.<name>`, `ext.CustomSdk`), `cache`, `mutation`, `deprecated`, `waf`, `guard`, `access`.
   - Blood SDK & Traps: `ctx.step` is `u8` (`0u8`, `1u8`); `ctx.effect_results` resets each step; trusted getters `ctx.org_id()`, `ctx.org_role()`, `ctx.auth_source()`, `ctx.body_byte_len()`, `ctx.scratch()`; `cf.State` helpers `bw_state_kv_get`, `bw_state_kv_put`, `bw_state_lock_acquire`, `bw_state_lock_renew`, `bw_state_lock_release`, `bw_state_ratelimit` (Domain 2 `BW_STATE`; `ratelimit` works in `ReadOnly` live, blocked in `dry_run`/`simulate` with `403 DRY_RUN_WRITE_FORBIDDEN`); read-through KV warm `bw_kv_cache_fill` (Domain 4 op 4, requires only `CAP_KV_READ`, blocked in `dry_run`/`simulate`); binary R2 & streaming helpers `bw_r2_get_b64`, `bw_r2_put_b64`, `bw_r2_put_req_body`, `bw_binary_b64`, `bw_r2_stream_resp`; PubSub `bw_pubsub_publish`; read-only Web Crypto/clock/scratch `bw_sha256`, `bw_sha256_b64`, `bw_uuid`, `bw_now_iso`, `bw_scratch_set` (Domain 10 `HOST_UTILS`, allowed in `ReadOnly`/`dry_run`/`simulate`); `bw_test_ctx_params` takes `Vec<BwKv>` (`BwKv { key, value }`, NEVER `BwPair`); `bw_row_str`/`i64`/`bool` unwrap both `db_get`/`db_update` wrappers and flat `db_insert`/`upsert` rows while `bw_row_found(res)` checks `"found"` (`db_get`) or `"updated"` (`db_update`); `?simulate=true` requires caller auth matching route tier (`Standard`/`Admin` for `mutating`, `Admin` for `requires_approval`, waiving only `X-Approval-Token` while blocking writes via `0x5145`); `bw_kv_put` TTL `1..59` clamps to `60u32` (`u32` for `kv_put` TTL/limit/top_k, `i64` for `*_i64`, `bw_state_*`, `bw_kv_cache_fill`); `s.byte(i)` not `s.as_bytes()`; no `let mut`; repeat `mut`/`move` at call sites; `.len()`; dot-prefix `.Some(v)`/`.None`/`.Ok(v)`/`.Err(e)`; `x.to_u64()` not `as`; `//` comments only; escape `$` as `$$`.
5. **Fast Dev Inner Loop, Docker/VM Fallbacks, Migrations & Auto-Testing:**
   - Inner loop: `bloodworker build <dir> --fast` or `bloodworker dev <dir>` (`--opt 0 --lto thin`, Wrangler v4 `wrangler.local.jsonc`, auto-copied user `./migrations/*.sql` alongside `0001_init.sql`, and edge-isolate `read_only` fast path bypassing the single-writer DO hop).
   - Full verification: `bloodworker verify <dir> --e2e --strict` (add `--ui` for Playwright browser smoke on `assets="./..."`; add `--docker` to compile/verify without local Blood; `blood test --engine vm` / `BLOOD_TEST_ENGINE=vm` runs pure Blood tests offline without Clang) — runs `blood check`, `blood lint`, `blood test` + `@budget` 0-alloc + `pkg/verify`, SQLite migration check, auto-seeded CRUD + cold DO restart E2E, and `<100/150/250 KB` tiered gzipped WASM gates.
   - Multi-service Verified Fabric: `bloodworker print verified-fabric <dir>`, `bloodworker design lock <dir> --json` (out-of-workspace Ed25519 key; run `bloodworker authority init --json` to export `BLOODWORKER_DESIGN_PUBLIC_KEY` / `BLOODWORKER_RELEASE_PUBLIC_KEY`), `bloodworker plan [dir] --fabric [--migrate-scan] --json`, `bloodworker verify [dir] --fabric --profile verified --strict --e2e --mutations --json` (enforces signed `.bloodworker/design.lock`, closed `@bloodworker.returns status=200 outcome="ok|denied"` discriminants with mandatory `unknown` handling, dual Blood `pkg/verify` + BFS explorer, live `workerd` RPC/fault replay, mutation suite, and signed `release-manifest.json`), `bloodworker diagnose --run <ID> --json`, `bloodworker scenario run <ID> [--seed N] --json`, `bloodworker release check --run <ID> --target prod [--simulate-prod] --json`, and zero-rebuild promotion `bloodworker deploy --fabric --env prod --verified-run <ID>`.
6. **Cloudflare `cf` CLI Control Plane, MCP & Security Boundary:**
   - `bloodworker login`, `bloodworker secrets push <dir> --env prod --generate-approval-secret`, `bloodworker diff old.blood new.blood`, `bloodworker diff <dir> --infra --env prod`, `bloodworker deploy <dir> --env prod --dry-run --canary`, `bloodworker destroy <dir> --env preview`, `bloodworker replay <trace_id>`.
   - `bloodworker mcp`: exposes 14 `bloodworker.*` tools (`print`, `build`, `verify`, `diff`, `deploy`, `secrets`, `dlq_triage`, `replay`, `doctor`, `plan`, `capabilities`, `diagnose`, `scenario_run`, `release_check`), 3 onboarding prompts, and `bloodworker://{llms-full,spec,skill,guide/*}` resources.
   - Sharded routes MUST declare `/// @bloodworker.needs cf.Tenant`. User tables cannot start with reserved `bw_` / `_bw_` prefixes, and raw SQL rejects `bw_*` tables, single-quoted SQLite table identifiers (`FROM '...'`), and runtime DDL (`DROP`/`ALTER`/`CREATE`/`PRAGMA`/`ATTACH`) across build-time, Blood WASM, and host SQL validators. Browser realtime auth uses `POST /_auth/ws-ticket` (`rtk1.` ticket in `?ticket=` or `Sec-WebSocket-Protocol: bw-realtime, bw-ticket.<rtk1>`). Single-use `X-Approval-Token` `v2` nonce replay returns `403 APPROVAL_NONCE_REPLAYED`. Never use pre-alpha Blood `std.crypto` or `pkg/tls`; keep TLS, Bearer/JWT/OAuth/HMAC-SHA256 (`X-Approval-Token` `v2`, `X-Webhook-Signature`) in Cloudflare Web Crypto and fail-closed `BLOODWORKER_DEV_MODE="false"`.
