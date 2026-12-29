---
name: drippy
description: Build, formally verify, provision, and deploy Cloudflare Workers microservices and multi-service fabrics in Blood 0.0.25 using Drippy (single-file BloodSpec service.blood or fabric.blood -> zero-import Blood WASM + Cloudflare Worker + cf CLI control plane + OpenAPI/MCP/SDKs). Use whenever writing Blood 0.0.25 services, printing Drippy blueprints or fabrics, configuring Cloudflare bindings/security/DNS, or running drippy mcp.
---

# Drippy + Blood 0.0.25 Agent Skill

When building, verifying, or deploying edge APIs and microservices with Drippy:

1. **Always check exact syntax offline** via `drippy guide <topic>` (`overview`, `blood`, `spec`, `blueprints`, `verify`, `deploy`, `mutations`, `fabric`, `traps`) or `blood guide <topic>`, or read `drippy://llms-full` via `drippy mcp`.
2. **Start from a printed blueprint or whole-project fabric** rather than hand-writing boilerplate:
   - Single service: `drippy print <api|ledger|webhook-hub|realtime-room|rag-agent> <dir> --name <svc>`
   - Multi-service mesh: `drippy print fabric <dir>` (scaffolds `fabric.blood` + linked services using `@drippy.use service="..."`)
3. **Keep `service.blood` 100% valid Blood 0.0.25:**
   - Top-of-file directives use `// @drippy.*`:
     - Core: `service` (with `auth="required|public|optional"`), `middleware`, `table` (`scope="global|shard|do"` — `scope="do"` uses pure Durable Object SQLite with no D1 needed), `secret`, `shard`, `state`, `pubsub`, `upcast`
     - Pure-intent bindings (`// @drippy.binding kind="..." name="NAME"`): `sql` (`d1`), `blob` (`r2`), `postgres` (`hyperdrive`), `vector` (`vectorize`), plus `kv`, `queue`, `ai`, `email` (and `state` / `pubsub` via `@drippy.state` / `@drippy.pubsub`)
     - Perimeter, Auth, Events & Mesh: `@drippy.domain`, `@drippy.auth jwks="..."`, `@drippy.mcp oauth=true`, `@drippy.waf`, `@drippy.guard`, `@drippy.access`, `@drippy.ai_security`, `@drippy.on_r2_upload`, `@drippy.on_email`, `@drippy.container`, `@drippy.use service="..."`
   - Route directives attach directly above `pub fn handle_*(ctx: DrippyCtx) -> DrippyResp` with `/// @drippy.*` (no blank line before `pub fn`):
     - `route` (supports `auth="required|public|hmac"`, `verify_hmac="SECRET"`, `hmac_header="X-Webhook-Signature"`), `extract`, `validate`, `example`, `returns`, `needs` (including `cf.Tenant`, `cf.Db`, `cf.State`, `cf.PubSub`, `cf.Kv`, `cf.R2`, `cf.Queue`, `cf.Ai`, `cf.Vectorize`, `cf.Email`, `service.<name>`, `ext.CustomSdk`), `cache`, `mutation` (`kind="transfer|delta|entity"`), `deprecated`, `waf`, `guard`, `access`
   - Blood SDK capabilities & exact effect shapes: `drippy_db_insert`, `drippy_db_upsert(table, row_json)`, `drippy_db_select` (`{"rows","count"}`), `drippy_db_get` (`{"found","row"}`), `drippy_db_update` (`{"updated","row"}`), `drippy_db_delete` (`{"deleted","id"}`), `drippy_kv_get` (`{"key","found","value"}`), and `drippy_json_raw(json_src, key)`. Note: `ctx.effect_results` resets on each `drippy_await` / `drippy_await_all` step to ONLY that step's results.
   - Follow Blood's 5 laws: no `let mut`; repeat `mut`/`move` at call sites; `.len()` not `.len`; dot paths `std.json.Value` not `::`; dot-prefixed variants `.Some(v)`/`.None`/`.Ok(v)`/`.Err(e)`; `x.to_u64()` not `as`; `//` comments only; escape literal `$` as `$$`.
4. **Fast Dev Inner Loop, Verify & Auto-Test before deploying:**
   - Use `drippy build <dir> --fast` or `drippy dev <dir>` (defaults to `--fast`: `--opt 0 --lto off` + startup URL/key banner) for rapid edit-test iterations.
   - Run `drippy verify <dir>` (`--opt z/3 --lto full`, `blood check` 0 diagnostics, `blood lint` 0 findings, `blood test` + `@budget` 0-alloc + `pkg/verify` proofs, `<100/150/250 KB` tiered gzipped WASM).
   - Add `--e2e` to run auto-generated live `workerd` contract/runtime tests and `--strict` to require valid `@drippy.example` on every `@drippy.validate` route.
   - Multi-service mesh: `drippy build|verify|dev|deploy|preview --fabric`.
5. **Cloudflare `cf` CLI Control Plane & Safe Operations:**
   - `drippy login` — authenticate Cloudflare `cf` CLI (`npm i -g cf`)
   - `drippy secrets push <dir> --env dev|staging|prod [--generate-approval-secret]` — verify & push required secrets
   - `drippy diff old.blood new.blood` (contract/schema safety) & `drippy diff <dir> --infra --env prod` (Cloudflare infra diff plan)
   - `drippy deploy <dir> --env dev|staging|prod [--dry-run] [--canary]` — verifies first, provisions D1/R2/KV/Queues/DNS/perimeter via `cf`, takes D1 Time Travel bookmark before migrations, persists `.drippy/deploy-state.<env>.json`, and auto-rolls back on canary failure
   - `drippy destroy <dir> --env preview` — tears down non-prod preview resources (refuses `prod` without explicit confirmation)
   - `drippy replay <trace_id>` — turns a Flight Recorder trace into a deterministic, PII-redacted Blood 0.0.25 regression test
   - `drippy mcp` — starts the local Control-Plane MCP Server (`drippy.print`, `drippy.verify`, `drippy.diff`, `drippy.deploy`, `drippy.secrets`, `drippy.dlq_triage`, `drippy.replay`)
6. **Multi-Tenancy, Auth Schemas & Security Boundary:**
   - Every sharded or `tenant_required=true` route MUST declare `/// @drippy.needs cf.Tenant` (fails `drippy verify` with `MISSING_TENANT_EFFECT` otherwise).
   - `DRIPPY_API_KEYS` accepts either array `[{"token","principal","scope","maxBudget","shards":["*"]}]` or object-map `{"<token>":{"principal","scope","maxBudget","shards":["*"]}}` (and merges with `drippy_dev_*` in loopback dev mode).
   - `X-Approval-Token` uses `v2.<exp_ms>.<nonce_16_hex>.<sig_hex>` with HMAC-SHA256 canonical signing string `v2\n<principal>\n<METHOD>\n<pathname>\n<sha256_hex(body)>\n<exp_ms>\n<nonce>`.
   - Never use pre-alpha Blood `std.crypto` or `pkg/tls`. Keep TLS, Bearer SHA-256 verification, RS256/ES256 JWKS JWT checks, OAuth 2.1 PKCE S256 MCP auth, HMAC-SHA256 `X-Approval-Token` / `X-Webhook-Signature` checks, and `request.cf` edge guards in Cloudflare Web Crypto, atomic budgets & idempotency in `DrippyServiceDO` SQLite, and fail-closed `DRIPPY_DEV_MODE="false"`.
