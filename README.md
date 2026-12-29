# Drippy

**Formally verified Blood WASM microservice printer, `cf` CLI control plane, multi-service `fabric.blood` mesh, verified mutation engine, stateful/realtime Cloudflare Fabric & AI-native edge API framework — packaged like [blood-lang.org](https://blood-lang.org) so any AI agent pointed at Drippy learns both Blood (`0.0.25`) and Drippy (`v1.0.0`) in one fetch.**

Write a **single** 100% valid Blood `0.0.25` `service.blood` file (or a root `fabric.blood` for multi-service meshes) using pure-intent aliases (`sql`/`d1`, `blob`/`r2`, `postgres`/`hyperdrive`, `vector`/`vectorize`, `state`, `pubsub`, `queue`, `kv`, `ai`, `email`). Run `drippy verify` (offline `blood check` + `blood lint` + `@budget(max_heap_allocs: 0)` trap + `pkg/verify` finite-state proof + `verify.breaks` mutation checks + auto-synthesized `verify.property` & `@drippy.example` tests + `<150 KB` gzip WASM gate, plus opt-in `drippy verify --e2e`). Deploy via Cloudflare **`cf` CLI (`>= 1.3.0`)** with generated `cloudflare.config.ts` (and `wrangler.jsonc` fallback), idempotent `.drippy/deploy-state.<env>.json` reconciliation, D1 Time Travel pre-migration bookmarks, canary rollouts & OpenAPI SHA-256 parity auto-rollback, DNS/API Shield/WAF/Zero Trust Access perimeter sync, Web Crypto OIDC/JWKS (`@drippy.auth`) + OAuth 2.1 PKCE Remote MCP (`@drippy.mcp oauth=true`), `drippy mcp` Control-Plane MCP Server, a **Verified Mutation Engine** (`simulate` | `stage` | `commit` | `abort` | `undo`) over **Sharded SQLite Durable Objects**, **`cf.State`**, **`cf.PubSub`**, and zero-hop Service Bindings + `WorkerEntrypoint` RPC — **`3.25×–5.29×`** faster than Hono `5.0.6` on stateless Cloudflare `workerd` CPU benchmarks.

---

## Install Like `blood-lang.org` (1 Command)

```sh
# Installs Blood toolchain + Drippy CLI into ~/.drippy/bin/drippy
curl -fsSL https://raw.githubusercontent.com/JamesFincher/Drippy/main/install.sh | sh
export PATH="$HOME/.drippy/bin:$HOME/.blood/bin:$PATH"

# Optional: also install the drop-in AI Agent Skill (~/.agents/skills/drippy/SKILL.md)
curl -fsSL https://raw.githubusercontent.com/JamesFincher/Drippy/main/install.sh | sh -s -- --install-skill
```

---

## Point Any AI Agent at Drippy (Teaches Both Blood `0.0.25` & Drippy `v0.5.0`)

Every hosted Drippy Worker (and `drippy guide` offline) serves a single-source documentation surface modeled after `blood-lang.org`:

| Endpoint / CLI Command | What the AI Agent Gets |
|---|---|
| `GET /` | `blood-lang.org`-style landing page with copy-paste agent prompt & install command |
| `GET /llms.txt` | Compact routing & documentation index for LLMs |
| `GET /llms-full.txt` / `drippy guide full` | **Complete single-fetch manual** teaching Blood `0.0.25` syntax/stdlib/proofs AND Drippy BloodSpec |
| `GET /skill.md` | Drop-in [`skills/drippy/SKILL.md`](skills/drippy/SKILL.md) agent skill |
| `GET /guide/:topic` / `drippy guide <topic>` | Focused topics: `overview`, `blood`, `spec`, `blueprints`, `verify`, `deploy`, `mutations`, `traps` (supports `?format=json` & `--json`) |
| `GET /install.sh` | Same POSIX installer script as root [`install.sh`](install.sh) |
| `GET /.well-known/agent.json` | Machine-readable agent capability card (`teaches: ["blood-0.0.25", "drippy-bloodspec-0.5.0"]`) |

---

## Print, Verify & Run a Microservice in 3 Commands

```sh
# 1. Print one of 5 verified starter blueprints: api | ledger | webhook-hub | realtime-room | rag-agent
drippy print api my-notes --name my-notes

# 2. Formally verify offline (blood check + lint + @budget 0-alloc + pkg/verify + <150 KB gzip WASM)
drippy verify my-notes

# 3. Run locally on Cloudflare workerd (OpenAPI 3.1 + /llms.txt + /mcp + SSE + Static Assets)
drippy dev my-notes

# 4. Verify-gated deploy to Cloudflare Workers
drippy deploy my-notes --dry-run
```

### Single-File BloodSpec (`examples/notes-service/service.blood`)

Every `service.blood` file uses `// @drippy.*` and `/// @drippy.*` directives so it remains **100% valid Blood `0.0.25`** compatible with `blood check`, `blood lint`, `blood test`, `blood map`, and `blood lsp`:

```blood
namespace notes_service

// @drippy.service name="notes-service" version="0.3.0" assets="./public" cors="*"
// @drippy.middleware cors, timing, request_id, compress
// @drippy.table name="notes" scope="global" fields="id:str,org_id:str,title:str,priority:u8,status:str"

/// @drippy.route GET /health summary="Health check" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -> DrippyResp {
    drippy_json(200u16, "{\"status\":\"ok\",\"service\":\"notes-service\"}")
}

/// @drippy.route GET /v1/orgs/{org_id}/notes/{note_id} summary="Fetch org note" tier="read_only" cost=1
/// @drippy.extract path:org_id path:note_id query:fields header:x-agent-format cookie:drippy_session
pub fn handle_get_note(ctx: DrippyCtx) -> DrippyResp {
    let org_id = drippy_json_escape(ctx.path_param("org_id") ?? "")
    let note_id = drippy_json_escape(ctx.path_param("note_id") ?? "")
    let fields = drippy_json_escape(ctx.query_param("fields") ?? "all")
    let fmt = drippy_json_escape(ctx.header("x-agent-format") ?? "json")
    let sess = drippy_json_escape(ctx.cookie("drippy_session") ?? "none")
    drippy_json(200u16, "{\"org_id\":\"${org_id}\",\"note_id\":\"${note_id}\",\"fields\":\"${fields}\",\"format\":\"${fmt}\",\"session\":\"${sess}\"}")
}

/// @drippy.route POST /v1/notes summary="Create note" tier="mutating" cost=3 idempotent=true
/// @drippy.validate title:str(3..120) priority:int(1..5) status:enum(open|in_progress|done)?
/// @drippy.example {"title":"Ship v0.3.0","priority":1,"status":"open"}
pub fn handle_create_note(ctx: DrippyCtx) -> DrippyResp {
    if ctx.dry_run {
        return drippy_json(200u16, "{\"dry_run\":true,\"principal\":\"${drippy_json_escape(ctx.principal)}\",\"body\":${ctx.body}}")
    }
    drippy_json(201u16, "{\"created\":true,\"principal\":\"${drippy_json_escape(ctx.principal)}\",\"note\":${ctx.body}}")
}

/// @drippy.route GET /v1/events/stream summary="Live SSE note events" tier="read_only" cost=2 sse=true
pub fn handle_stream(ctx: DrippyCtx) -> DrippyResp {
    let topic = drippy_json_escape(ctx.query_param("topic") ?? "notes")
    drippy_sse("event: connected\ndata: {\"service\":\"notes-service\",\"topic\":\"${topic}\"}\n\n")
}
```

### What `drippy build` / `drippy verify` Emits into `.drippy/<service>/`

- `drippy.wasm` — Zero-import Blood WebAssembly (**`69.1–109.9 KB` gzipped** across all 5 starter blueprints, hard `<150 KB` CI gate; sharded `ledger` uses `--opt z --lto full` with the full Blood WASM `drippy_mutation` + `drippy_do_policy` + `drippy_cap_abi` runtime) with a specialized O(1) prefix-byte router, kernel-enforced dry-run isolation, `@drippy.validate` self-healing `422` + Damerau-Levenshtein typo healer, and JSON-RPC 2.0 MCP server.
- `runtime/*.ts` + thin `worker.ts`, `cloudflare.config.ts` & `wrangler.jsonc` — Unified single-source runtime (`runtime/worker/{auth,http,docs-ui,wasm-bridge-core,service-do,shard-do,mutations-router,cf-state,cf-pubsub,mcp-oauth,fabric-rpc}.ts` and `runtime/blood/{drippy_sdk,drippy_mutation,drippy_do_policy,drippy_cap_abi}.blood` shared via `workspace.blood` `.Path` dependency) selectively copied per spec into `.drippy/<svc>/` with **zero duplicated DO classes or Blood policy modules**. Both the reference app (`worker/src/`) and standalone installed CLI (`~/.drippy/bin/drippy`) execute the exact same audited code.
- *Blueprint & Multi-Service Mesh status:* `api`, `ledger` (`DrippyShardDO` + reactive `/stream`), `webhook-hub` (Web Crypto HMAC-SHA256 ingress), `realtime-room` (live `DrippyRoomDO` WebSocket Hibernation + `Last-Event-ID`), `rag-agent`, and whole-project `drippy print fabric` (`fabric.blood` + `services/{auth,billing,realtime}/service.blood` with zero-hop Service Bindings + `DrippyRpcEntrypoint` attenuated Web Crypto capability tokens) all compile and verify under `<150 KB` gzipped WASM.
- `migrations/0001_init.sql` — Deterministic SQLite/D1 schema generated from `@drippy.table`.
- `contracts/{openapi.json,llms.txt,agent.json,mcp-manifest.json}` + `generated.e2e.test.mjs` — Truthful single-source contracts (including `@drippy.returns`, `securitySchemes`, and mounted Fabric routes) extracted directly from the compiled WASM binary, zero-dependency typed `contracts/client.ts` and `contracts/client.py` SDKs, and an executable per-service `workerd` E2E suite (`drippy verify --e2e`).
- `.drippy/verify-report.json` — Machine-readable certificate of `blood check`, `blood lint`, `@budget(max_heap_allocs: 0)`, `pkg/verify` + `verify.breaks` proofs, and WASM gzip size.

---

## Verified Mutation Engine & Sharded SQLite Durable Objects (`v0.4.0`)

Drippy `v0.4.0` introduces a pure Blood WASM mutation kernel (`blood-core/mutation.blood`, exported via `drippy_mutate_eval` / `drippy_mutate_undo`) paired with **sharded single-writer SQLite Durable Objects** (`DrippyShardDO`):

- **8 Verified Delta Operations:** `transfer`, `increment`, `decrement_bounded`, `set_add`, `set_remove`, `put_entity`, `patch_entity`, and `delete_entity`.
- **3-Mode Execution Contract + Compensating Undo:** `simulate` (read-only preview with zero writes; `dry_run=true` monotonically overrides `X-Drippy-Mode`), `stage` (exclusive time-bounded lease with Web Crypto HMAC-SHA256 `stgv1.*` `commit_token`, conflict locking, and `410 STAGE_LEASE_EXPIRED` tombstones), `commit` (single synchronous `transactionSync` committing state + `drippy_mutation_log` + `drippy_outbox` + budgets + idempotency atomically), `abort` (`commit_token` / admin gated), and `undo` (single-use compensating inverse within `undo_expires_at`).
- **Self-Healing `409 VERSION_CONFLICT`:** Causal concurrency via `If-Match` / `expected_version` returns an RFC 6902 `rebase_patch` targeting `/expected_version` so agents rebase on retry #1.
- **Transactional Outbox & DO `alarm()`:** Zero split-brain between state and side effects (formally verified with `SimDisk` `eio_at: 2` crash injection + `pkg/verify` + `verify.breaks` + 200-trial `verify.property` commutativity test). Set `DRIPPY_OUTBOX_WEBHOOK_URL` (+ optional `DRIPPY_OUTBOX_WEBHOOK_SECRET`) for HMAC-SHA256-signed external delivery with exponential backoff and `2xx` ack; when unset, effects record in the idempotent local SQLite delivery sink stub (`delivery_mode: "local_sink_stub"`).
- **Zero-Trust Shard Auth:** Every shard read, audit log, outbox, and mutation endpoint enforces Bearer authentication (`401 UNAUTHENTICATED`) and principal-to-shard authorization (`403 SHARD_ACCESS_DENIED`; `admin` or explicit `shards` claim required) — with route matching, authz, `If-Match`/`Idempotency-Key`/`stage_ttl_ms` validation, and `DeltaOp` normalization all running inside Blood WASM (`drippy_shard_route_check`).
- **BloodSpec Sharding:** Declare `// @drippy.shard key="tenant_id"` and `/// @drippy.mutation kind="transfer"` in `service.blood`; `drippy print ledger billing --name billing --shard tenant_id` emits a live sharded SQLite DO microservice (**109.9 KB gzipped WASM**, `--opt z`, full Blood WASM `do_policy` + `cap_abi`). See `drippy guide mutations` for the full reference.

| Mutation / Shard Route | Purpose |
|---|---|
| `GET /v1/shards/{shard_id}/state` | Current shard balances, entities, sequence number, active stage leases & pending outbox count |
| `POST /v1/shards/{shard_id}/mutate` | Execute any of the 8 delta ops in `simulate` / `stage` / `commit` mode |
| `POST /v1/shards/{shard_id}/transfers` | Approval-gated double-entry transfer shortcut (`requires_approval`) |
| `POST /_mutations/{stage_id}/commit` \| `/abort` | Finalize or release a staged lease (Web Crypto `X-Commit-Token` + approval binding) |
| `POST /_mutations/{mutation_id}/undo` | Execute compensating inverse within the undo window |
| `GET /v1/shards/{shard_id}/_mutations/log` \| `/outbox` | Audit log & transactional outbox (`POST .../outbox/drain` delivers idempotently) |

---

## Benchmark Highlights (`v0.5.0` vs. Hono `5.0.6` on Cloudflare `workerd`)

Full reproducible harness (`npm run bench:hono` / [`scripts/bench-vs-hono.mjs`](scripts/bench-vs-hono.mjs)), printed-blueprint WASM sizes, and production Durable Object SQLite vs. stateless JS comparisons: [`docs/BENCHMARK_REPORT.md`](docs/BENCHMARK_REPORT.md).

> **Scope note:** The table below compares **stateless Drippy Blood WASM** against **stateless Hono `5.0.6`** inside Cloudflare `workerd` isolates (apples-to-apples without Durable Object RPC). Production stateful Durable Object deployments add a DO hop + confirmed SQLite writes (`2.82–3.20 ms` p50 over local `wrangler dev` HTTP) in exchange for restart-safe durability and atomic idempotency.

| Stateless Microbenchmark (Apple Silicon, Cloudflare `workerd`) | Hono `5.0.6` | **Drippy `v0.5.0` Blood WASM** | Speedup | Latency Cut |
|---|---:|---:|---:|---:|
| **Pure Route Matching (`1M` matches, in-WASM)** | `52 ns/match` | **`11 ns/match`** | **`4.73×`** | **`-78.8%`** |
| **Pure Route Matching (`1M` matches, JS→WASM per call)** | `52 ns/match` | **`16 ns/match`** | **`3.25×`** | **`-69.2%`** |
| **`GET /v1/tasks` (50 items, identical 9.6 KB dynamic JSON)** | `20.10 µs` | **`3.80 µs`** | **`5.29×`** | **`-81.1%`** |
| **`GET /v1/tasks?fields=id,title` (50 items, identical 3.9 KB projection)** | `20.40 µs` | **`4.20 µs`** | **`4.86×`** | **`-79.4%`** |
| **`GET /openapi.json` (Drippy cached WASM vs Hono `c.json`)** | `13.30 µs` | **`2.90 µs`** | **`4.59×`** | **`-78.2%`** |
| **`GET /v1/tasks/task_42` (50-item lookup, identical 187 B)** | `4.50 µs` | **`2.50 µs`** | **`1.80×`** | **`-44.4%`** |
| **`GET /health` — Worker CPU** | `3.33 µs` | **`2.63 µs`** | **`1.27×`** | **`-21.0%`** |
| **`POST /v1/tasks` (`422` self-healing + `repair_patch`)** | `19.10 µs` | **`16.70 µs`** | **`1.14×`** | **`-12.6%`** |
| **Full `Request` + `fetch()` + `arrayBuffer()` (`GET /v1/tasks?fields=id,title`)** | `34.88 µs` | **`16.75 µs`** | **`2.08×`** | **`-52.0%`** |
| **Printed Sharded `ledger` Blueprint WASM (`--opt z`)** | — | **302.1 KB raw / 109.9 KB gzip** | — | `73.2%` of `<150 KB` CI gate |
| **Core Reference WASM (`worker/dist/drippy.wasm`)** | — | **783.4 KB raw / 262.3 KB gzip** | — | `25.6%` of CF 1 MB free limit |

---

## Architecture & Security Boundary

```text
Single-file BloodSpec (service.blood)             Reference Stateful App (blood-core/ + worker/)
         │  drippy build / drippy verify                     │  npm run build:wasm && npm run verify
         ▼                                                   ▼
.drippy/<svc>/drippy.wasm (69–110 KB gzip)        worker/dist/drippy.wasm (262.3 KB gzip)
  ├── O(1) prefix-byte zero-alloc router            ├── fast_path.blood (Register ABI + bitmask projector)
  ├── @drippy.validate + Levenshtein 422 healer     ├── guard.blood + validator.blood + ai_native.blood
  ├── OpenAPI 3.1 / llms.txt / agent.json / MCP     ├── mutation.blood + do_policy.blood + capability_abi.blood
  └── runtime/*.ts (shared single source of truth)  └── worker/src/{index,site,ledger-do}.ts + runtime/worker/*.ts
      + thin worker.ts + wrangler.jsonc + SQL + SDK     (Cloudflare DO SQLite, cf.State, cf.PubSub & AI docs)
```

> **Pre-alpha Blood safety note:** All cryptographic operations (Bearer SHA-256 digest comparison, payload hashing, HMAC-SHA256 approval verification) run exclusively in Cloudflare's audited Web Crypto (`crypto.subtle`) runtime. Drippy never ships pre-alpha Blood `std.crypto` or `pkg/tls` in production.

---

## Repository Verification & Development

```sh
# Run all 12 verification stages (Blood workspace check/lint/test [34/34] + anti-drift + strict tsc --noEmit + WASM build + Core Worker E2E [15/15] + Mutations E2E [11/11] + CLI/Blueprint E2E [7/7] + Fabric/Auto-E2E/Chaos E2E [18/18] + cf Control Plane/OAuth/JWKS/MCP E2E [10/10] + Multi-Service Fabric Mesh E2E [9/9] + Unhobbling audit [100/100])
npm run verify

# Run stateless Drippy Blood WASM vs Hono 5.0.6 benchmark on Cloudflare workerd
npm run bench:hono

# Start reference Drippy Worker locally (includes hosted /, /llms-full.txt, /guide/*, /install.sh, /skill.md, /docs, /v1/tasks, /mcp)
npm run dev
```

### Production Configuration
Set `DRIPPY_DEV_MODE = "false"` (default in `wrangler.toml` and generated `wrangler.jsonc`) and provision Cloudflare secrets:
- `wrangler secret put DRIPPY_API_KEYS` (JSON array of `{ "token", "principal", "scope", "maxBudget" }`)
- `wrangler secret put DRIPPY_APPROVAL_SECRET` (high-entropy HMAC-SHA256 secret for `requires_approval` routes)

---

## License

MIT — see [LICENSE](LICENSE).
