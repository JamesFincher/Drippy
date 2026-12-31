# BloodWorker (`bloodworker.dev`)

**Routes, schema validation, zero-trust auth, and Cloudflare bindings in one verifiable [Blood `0.0.25`](https://blood-lang.org) file compiled to zero-import WebAssembly. Free of conflicting legacy framework versions in AI training corpora, any coding agent learns both Blood `0.0.25` and BloodWorker `v3.0.1` cleanly from a single fetch at [bloodworker.dev](https://bloodworker.dev).**

Co-locate routing, input validation, Clerk/OIDC JWKS or API-key auth, and Cloudflare primitives (`sql`/`d1`, `blob`/`r2`, `postgres`/`hyperdrive`, `vector`/`vectorize`, `state`, `pubsub`, `queue`, `kv`, `ai`, `email`) inside one 100% valid Blood `0.0.25` `service.blood` file (or a root `fabric.blood` for **Verified Fabric** multi-service workflows with `@bloodworker.workflow`, `@bloodworker.transition`, closed `outcome` discriminants, and explicit `unknown` reconciliation) using `@bloodworker.*` (or `@bw.*`) directives. Run `bloodworker doctor --smoke` to verify host prerequisites, then `bloodworker verify --strict` offline (zero `wrangler` dependency on first verify: `blood check`, `blood lint`, `blood test` with automatic `--engine vm` fallback when native `clang` is absent, `@budget(max_heap_allocs: 0)` trap, `pkg/verify` finite-state proofs, `verify.breaks` mutation checks, SQLite schema/migration dry-runs, and tiered `<100/150/250 KB` gzip WASM gates; add `--profile verified --strict --e2e` on a `fabric.blood` workspace for dual Blood `pkg/verify` + `workerd` fault-schedule replay, 6-mutant obligation verification, and signed release manifests). Promote verified artifacts with zero rebuilds (`bloodworker deploy --fabric --env prod --verified-run <RUN_ID>`) or deploy via Cloudflare **`cf` CLI (`>= 1.3.0`)** with generated `cloudflare.config.ts` (and `wrangler.jsonc` fallback), idempotent `.bw/deploy-state.<env>.json` reconciliation, D1 Time Travel pre-migration bookmarks, canary rollouts & OpenAPI SHA-256 parity auto-rollback, DNS/API Shield/WAF/Zero Trust Access perimeter sync, Web Crypto Clerk/OIDC JWKS (`@bloodworker.auth`) + OAuth 2.1 PKCE Remote MCP (`@bloodworker.mcp oauth=true`), `bloodworker mcp` Control-Plane MCP Server (`bloodworker.*` tools & `bloodworker://guide/*` resources), a **Verified Mutation Engine** (`simulate` | `stage` | `commit` | `abort` | `undo`) over **Sharded SQLite Durable Objects**, **`cf.State`**, **`cf.PubSub`**, and zero-hop Service Bindings + `WorkerEntrypoint` RPC.

- **Single-file co-location + clean-slate AI onboarding**: Routes, validation, auth, migrations, and bindings stay together in one compiler-checked file, without legacy framework version drift in LLM weights
- **`4.73×` faster in-WASM route matching** than Hono `5.0.6` (`11 ns/match` batch; `3.25×` per-call at `16 ns/match`) with formal zero-allocation proof
- **`37–65 ms` live Cloudflare `edge-ro` reads** (matching or beating Hono across live Cloudflare Workers deployments)
- **`1.90×–3.02×` less backend code** across 10 full-stack React 19 benchmark applications (`100/100` live Cloudflare verification checks passing)

---

## Zero-Friction Onboarding: Pinned Installer, Doctor, DevContainer & Docker

### 1. Pinned Release Installer (macOS / Linux)

`install.sh` enforces **Node.js `>= 20`**, installs into atomic `$HOME/.bloodworker/releases/<release>/` directories with `current` and `previous` symlinks for safe upgrades/rollbacks, verifies release checksums, and creates `bloodworker` and `bw` shims:

```sh
# Installs Blood 0.0.25 + pinned BloodWorker CLI into ~/.bloodworker/bin/bloodworker (alias: bw)
curl -fsSL https://bloodworker.dev/install.sh | sh
export PATH="$HOME/.bloodworker/bin:$HOME/.blood/bin:$PATH"

# Verify Node >= 20, Blood 0.0.25, wasm-ld (including versioned wasm-ld-18+), pkg/verify, and real WASM compile
bloodworker doctor --smoke

# Optional: also install the drop-in AI Agent Skill (~/.agents/skills/bloodworker/SKILL.md)
curl -fsSL https://bloodworker.dev/install.sh | sh -s -- --install-skill
```

Installer flags: `--ref <tag>` (override pinned release tag), `--local <path>` (install from a local checkout), `--dir <path>` (custom install root), `--skip-blood` (reuse an existing Blood toolchain), and `--install-skill`.

### 2. Zero Host Toolchain: GitHub Codespaces, DevContainer & `bloodworker --docker`

Skip installing Blood or LLVM `wasm-ld` on your host completely:

- **1-click GitHub Codespaces**: [Open BloodWorker in GitHub Codespaces](https://github.com/codespaces/new?hide_repo_select=true&repo=JamesFincher/bloodworker) (uses `.devcontainer/devcontainer.json` with Blood `0.0.25`, `wasm-ld`, Node 22, and `workerd` preinstalled).
- **VS Code / Cursor DevContainer**: Open this repo (or drop `.devcontainer/devcontainer.json` into your project) and choose **Reopen in Container**.
- **Docker Runner (`bloodworker --docker`)**: Prefix any build/verify command with `--docker` to execute inside the prebuilt container image (`docker/Dockerfile`) while mounting your working directory:

```sh
bloodworker --docker doctor --smoke
bloodworker --docker verify my-notes --strict
```

### 3. Host Diagnostics & Guided Init (`doctor` / `init` / `--engine vm`)

```sh
# Structured JSON health report (ok, checks, readyForCheck, readyForWasm, node, blood, wasmLd, bloodVerifyPkg)
bloodworker doctor --json

# Auto-remediate missing or fixable host prerequisites where supported
bloodworker doctor --fix

# Run an end-to-end WASM smoke compile check
bloodworker doctor --smoke

# Interactive or one-shot project scaffold (creates service.blood + starter workspace)
bloodworker init my-notes
```

- **Versioned `wasm-ld` discovery**: BloodWorker automatically discovers `wasm-ld` and versioned binaries (`wasm-ld-20`, `wasm-ld-19`, `wasm-ld-18`, `wasm-ld-17`) on `PATH` as well as Homebrew/system LLVM locations (override with `BLOOD_WASM_LD`).
- **Automatic `--engine vm` test fallback**: When native `clang` (`BLOOD_CC`) is unavailable on minimal Linux/CI hosts (or when `BLOOD_TEST_ENGINE=vm` is set), `bloodworker verify` automatically falls back to `blood test --engine vm` so formal unit/property tests still pass without a host C compiler.

---

## Point Any AI Agent at `bloodworker.dev` (Teaches Blood `0.0.25` + BloodWorker `v3.0.1`)

Every hosted BloodWorker deployment (and `bloodworker guide` / `bloodworker mcp` offline) serves a single-source AI onboarding surface:

| Endpoint / CLI Command | What the AI Agent Gets |
|---|---|
| `GET /` (`Accept: text/markdown` supported) | `bloodworker.dev` launch page + interactive AI agent workbench (or direct full Markdown when requested with `Accept: text/markdown`, plus RFC 8288 `Link` discovery headers) |
| `GET /spec.md` / `GET /spec` (`?format=json`) | Canonical **BloodWorker `v3.0.0` Specification** ([docs/specs/BloodWorker-3.0-Spec.md](docs/specs/BloodWorker-3.0-Spec.md)) |
| `GET /migration.md` / `GET /guide/migration` | `v2.x` → `v3.0.0` hard-cut migration & Cloudflare DO cutover guide ([docs/MIGRATION-v3.0.md](docs/MIGRATION-v3.0.md)) |
| `GET /llms.txt` | Compact routing & documentation index for LLMs |
| `GET /llms-full.txt` / `bloodworker guide full` | **Complete single-fetch manual** teaching Blood `0.0.25` syntax/stdlib/proofs AND BloodWorker `v3.0.1` BloodSpec + SDK + Full-Stack + Verified Fabric |
| `GET /skill.md` | Drop-in [`skills/bloodworker/SKILL.md`](skills/bloodworker/SKILL.md) agent skill with Golden Pattern snippet |
| `GET /guide/:topic` / `bloodworker guide <topic>` | Focused topics (`<= 10 KB` each): `overview`, `blood`, `spec`, `sdk`, `fullstack`, `blueprints`, `verify`, `deploy`, `mutations`, `fabric`, `migration`, `traps` (supports `?format=json` & `--json`) |
| `GET /install.sh` | Same POSIX installer script as root [`install.sh`](install.sh) |
| `GET /.well-known/agent.json` | Machine-readable agent capability card (`teaches: ["blood-0.0.25", "bloodworker-bloodspec-3.0.1"]`) |

Register the local Control-Plane MCP server in `.mcp.json` (exposes 14 `bloodworker.*` tools including `bloodworker.print`, `bloodworker.build`, `bloodworker.verify`, `bloodworker.doctor`, `bloodworker.diff`, `bloodworker.deploy`, `bloodworker.secrets`, `bloodworker.dlq_triage`, `bloodworker.replay`, `bloodworker.plan`, `bloodworker.capabilities`, `bloodworker.diagnose`, `bloodworker.scenario_run`, `bloodworker.release_check` and `bloodworker://llms-full`, `bloodworker://spec`, `bloodworker://skill`, `bloodworker://guide/*` resources):

```json
{
  "mcpServers": {
    "bloodworker": { "command": "bloodworker", "args": ["mcp"] }
  }
}
```

---

## Print, Verify & Run a Service in 3 Commands

```sh
# 1. Print one of 5 live-wired blueprints: api | ledger | webhook-hub | realtime-room | rag-agent (or fabric)
bloodworker print api my-notes --name my-notes

# 2. Formally verify offline (no wrangler required on first verify; <100/150/250 KB tiered gzip WASM gates)
bloodworker verify my-notes --strict

# 2b. Optional: also run live workerd CRUD & restart E2E
bloodworker verify my-notes --e2e --strict

# 3. Run locally on Cloudflare workerd (--fast inner loop; OpenAPI 3.1 + /llms.txt + /mcp + SSE + Static Assets)
bloodworker dev my-notes

# 4. Verify-gated deploy to Cloudflare Workers
bloodworker deploy my-notes --dry-run
```

### Single-File BloodSpec (`examples/notes-service/service.blood`)

Every `service.blood` file uses `// @bloodworker.*` and `/// @bloodworker.*` directives so it remains **100% valid Blood `0.0.25`** compatible with `blood check`, `blood lint`, `blood test`, `blood map`, and `blood lsp`:

```blood
namespace notes_service

// @bloodworker.service name="notes-service" version="3.0.0" assets="./public" cors="*"
// @bloodworker.middleware cors, timing, request_id, compress
// @bloodworker.table name="notes" scope="global" fields="id:str,org_id:str,title:str,priority:u8,status:str"

/// @bloodworker.route GET /health summary="Health check" tier="read_only" cost=1
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{\"status\":\"ok\",\"service\":\"notes-service\",\"runtime\":\"bloodworker-blood-wasm\"}")
}

/// @bloodworker.route GET /v1/orgs/{org_id}/notes/{note_id} summary="Fetch org note" tier="read_only" cost=1
/// @bloodworker.extract path:org_id path:note_id query:fields header:X-Agent-Format cookie:bw_session
pub fn handle_get_note(ctx: BwCtx) -> BwResp {
    let org_id = ctx.path_param("org_id") ?? "unknown"
    let note_id = ctx.path_param("note_id") ?? "unknown"
    let fields = ctx.query_param("fields") ?? ""
    let fmt = ctx.header("x-agent-format") ?? "json"
    let sess = ctx.cookie("bw_session") ?? "anonymous"
    bw_json(200u16, "{\"org_id\":\"${bw_json_escape(org_id)}\",\"note_id\":\"${bw_json_escape(note_id)}\",\"fields\":\"${bw_json_escape(fields)}\",\"format\":\"${bw_json_escape(fmt)}\",\"session\":\"${bw_json_escape(sess)}\"}")
}

/// @bloodworker.route POST /v1/notes summary="Create persisted note with self-healing 422 validation" tier="mutating" cost=3 idempotent=true
/// @bloodworker.needs cf.Db
/// @bloodworker.validate title:str(3..120) priority:int(1..5) status:enum(open|in_progress|done)? tags:array?
/// @bloodworker.example {"title":"Ship BloodWorker v3.0.0","priority":1,"status":"open","tags":["blood","wasm"]}
pub fn handle_create_note(ctx: BwCtx) -> BwResp {
    if !ctx.has_effects() {
        let title_v = bw_json_str(ctx.body, "title") ?? ""
        let prio_v = bw_json_i64(ctx.body, "priority") ?? 1i64
        let status_v = bw_json_str(ctx.body, "status") ?? "open"
        let row = "{\"org_id\":\"default\",\"title\":\"${bw_json_escape(title_v)}\",\"priority\":${prio_v},\"status\":\"${bw_json_escape(status_v)}\"}"
        return bw_await(bw_db_insert("notes", row))
    }
    let saved = ctx.effect_result(0u64) ?? "{}"
    bw_json(201u16, "{\"created\":true,\"persisted\":true,\"note\":${saved}}")
}

/// @bloodworker.route GET /v1/events/stream summary="Server-Sent Events live stream" tier="read_only" cost=1 sse=true
/// @bloodworker.extract query:topic
pub fn handle_events_stream(ctx: BwCtx) -> BwResp {
    let topic = ctx.query_param("topic") ?? "notes"
    bw_sse("event: connected\nid: 1\ndata: {\"service\":\"notes-service\",\"topic\":\"${bw_json_escape(topic)}\"}\n\n")
}
```

### What `bloodworker build` / `bloodworker verify` Emits into `.bw/<service>/`

- `bloodworker.wasm` — Zero-import Blood WebAssembly (**`60.9–98.6 KB` gzip-9** across specialized printed services — `realtime-room` `60.9 KB`, `rag-agent` `88.3 KB`, `webhook-hub` `89.9 KB`, `api` full CRUD `91.2 KB < 100 KB`; sharded `ledger` `140.1 KB < 150 KB` under tiered `<100 KB` lean `api` / `<150 KB` standard / `<250 KB` kitchen-sink CI gates, compiled with `--opt z --lto full` in release and `--opt 0 --lto thin` in `--fast`) with a specialized O(1) prefix-byte router, kernel-enforced dry-run & `?simulate=true` read-only capability isolation (`0x5145`), `@bloodworker.validate` self-healing `422` + Damerau-Levenshtein typo healer, interactive `/docs` (`bw_docs_ui.blood`), and JSON-RPC 2.0 MCP server.
- `runtime/*.ts` + thin `worker.ts`, `env.generated.d.ts`, `cloudflare.config.ts` & `wrangler.jsonc` — Unified single-source runtime (`runtime/worker/{auth,http,blood-abi.generated,wasm-bridge-core,service-do,service-sql-driver,service-bindings,shard-do,mutations-router,cf-state,cf-pubsub,mcp-oauth,fabric-rpc,service-rpc-driver}.ts` and `runtime/blood/{bw_sdk,bw_docs_ui,bw_mutation,bw_do_policy,bw_cap_abi,bw_service_policy,bw_fabric_policy,bw_http_guard,bw_oauth_policy,bw_rpc_policy,bw_shard_routes}.blood`) selectively copied per spec into `.bw/<svc>/` with **zero duplicated DO classes or Blood policy modules**.
- *All 5 blueprints + `fabric` wire live persistence & bindings:* `api` (full D1/SQLite CRUD + SSE + Static Assets, `<100 KB` gzip), `ledger` (`BwShardDO` mutations/undo/outbox + reactive `/stream`, `<150 KB` gzip), `webhook-hub` (Web Crypto HMAC-SHA256 + DB + Queue, `<150 KB` gzip), `realtime-room` (live `BwRoomDO` WebSocket Hibernation + `Last-Event-ID` SSE, `<150 KB` gzip), `rag-agent` (live Vectorize + Workers AI + sharded SQLite memories, `<150 KB` gzip), and `bloodworker print fabric` (`fabric.blood` + zero-hop Service Bindings + `BwRpcEntrypoint`).
- `migrations/0001_init.sql` — Deterministic SQLite/D1 schema generated from `@bloodworker.table`.
- `contracts/{openapi.json,llms.txt,agent.json,mcp-manifest.json}` + `generated.e2e.test.mjs` — Truthful single-source contracts extracted directly from the compiled WASM binary, zero-dependency typed `contracts/client.ts` and `contracts/client.py` SDKs, and an executable per-service `workerd` E2E suite (`bloodworker verify --e2e [--ui]`).
- `.bw/verify-report.json` — Machine-readable certificate of `blood check`, `blood lint`, `@budget(max_heap_allocs: 0)`, `pkg/verify` + `verify.breaks` proofs, live E2E, and WASM gzip size.

---

## Verified Mutation Engine & Sharded SQLite Durable Objects (`v1.2.0`)

BloodWorker executes every mutation as a pure deterministic Blood WASM transition (`runtime/blood/bw_mutation.blood`, exported via `bw_mutate_eval` / `bw_mutate_undo`) paired with **sharded single-writer SQLite Durable Objects** (`BwShardDO`):

- **8 Verified Delta Operations:** `transfer`, `increment`, `decrement_bounded`, `set_add`, `set_remove`, `put_entity`, `patch_entity`, and `delete_entity`.
- **3-Mode Execution Contract + Compensating Undo:** `simulate` (read-only preview with zero writes; `dry_run=true` monotonically overrides `X-BloodWorker-Mode`), `stage` (exclusive time-bounded lease with Web Crypto HMAC-SHA256 `stgv1.*` `commit_token`, conflict locking, and `410 STAGE_LEASE_EXPIRED` tombstones), `commit` (single synchronous `transactionSync` committing state + `bw_mutation_log` + `bw_outbox` + budgets + idempotency atomically), `abort` (`commit_token` / admin gated), and `undo` (single-use compensating inverse within `undo_expires_at`).
- **Self-Healing `409 VERSION_CONFLICT`:** Causal concurrency via `If-Match` / `expected_version` returns an RFC 6902 `rebase_patch` targeting `/expected_version` so agents rebase on retry #1.
- **Transactional Outbox & DO `alarm()`:** Zero split-brain between state and side effects (formally verified with `SimDisk` `eio_at: 2` crash injection + `pkg/verify` + `verify.breaks` + 200-trial `verify.property` commutativity test).
- **Zero-Trust Shard Auth:** Every shard read, audit log, outbox, and mutation endpoint enforces Bearer authentication (`401 UNAUTHENTICATED`) and principal-to-shard authorization (`403 SHARD_ACCESS_DENIED`) via Blood WASM (`bw_shard_route_check`).
- **BloodSpec Sharding:** Declare `// @bloodworker.shard key="tenant_id"` and `/// @bloodworker.mutation kind="transfer"` in `service.blood`; `bloodworker print ledger billing --name billing --shard tenant_id` emits a live sharded SQLite DO microservice under the `<150 KB` gzipped WASM gate. See `bloodworker guide mutations` for the full reference.

| Mutation / Shard Route | Purpose |
|---|---|
| `GET /v1/shards/{shard_id}/state` | Current shard balances, entities, sequence number, active stage leases & pending outbox count |
| `POST /v1/shards/{shard_id}/mutate` | Execute any of the 8 delta ops in `simulate` / `stage` / `commit` mode |
| `POST /v1/shards/{shard_id}/transfers` | Approval-gated double-entry transfer shortcut (`requires_approval`) |
| `POST /_mutations/{stage_id}/commit` \| `/abort` | Finalize or release a staged lease (Web Crypto `X-Commit-Token` + approval binding) |
| `POST /_mutations/{mutation_id}/undo` | Execute compensating inverse within the undo window |
| `GET /v1/shards/{shard_id}/_mutations/log` \| `/outbox` | Audit log & transactional outbox (`POST .../outbox/drain` delivers idempotently) |

---

## Benchmark Highlights (`v1.2.0` vs. Hono `5.0.6` on Cloudflare `workerd` & Live `*.workers.dev`)

Full reproducible harness (`npm run bench:hono` / [`scripts/bench-vs-hono.mjs`](scripts/bench-vs-hono.mjs)) and detailed verbatim report: [`docs/BENCHMARK_REPORT.md`](docs/BENCHMARK_REPORT.md).

> **Scope note:** The stateless microbenchmarks compare **stateless BloodWorker `v1.2.0` Blood WASM** against **stateless Hono `5.0.6`** inside Cloudflare `workerd` isolates (apples-to-apples without Durable Object RPC). Production stateful Durable Object deployments add a DO hop + confirmed SQLite writes in exchange for restart-safe durability and atomic idempotency.

| Benchmark (`v1.2.0`, Apple Silicon `workerd` & Live Cloudflare Edge) | BloodWorker `v1.2.0` | Hono `5.0.6` | Delta / Speedup |
|---|---:|---:|---:|
| **Router (`1M` matches, in-WASM batch)** | **`11 ns/match`** | `52 ns/match` | **`4.73×`** (`-78.8%`) |
| **Router (`1M` matches, JS→WASM per-call)** | **`16 ns/match`** | `52 ns/match` | **`3.25×`** (`-69.2%`) |
| **`GET /health` (framework dispatch CPU)** | **`2.63 µs`** | `3.50 µs` | **`1.33×`** |
| **`GET /v1/tasks` (50 items, 9,567 B dynamic JSON CPU)** | **`4.10 µs`** | `19.60 µs` | **`4.78×`** |
| **`GET /v1/tasks?fields=id,title` (50 items, 3,936 B projection CPU)** | **`3.80 µs`** | `21.20 µs` | **`5.58×`** |
| **`GET /openapi.json` (cached WASM bytes vs `c.json` CPU)** | **`2.45 µs`** | `13.50 µs` | **`5.51×`** |
| **`GET /openapi-cached.json` (both pre-serialized `Uint8Array`)** | **`2.35 µs` CPU** (`15.2 µs` drain) | `2.75 µs` CPU (`14.8 µs` drain) | **`1.17×` CPU** (`-2.7%` full fetch drain verbatim) |
| **`POST /v1/tasks` (`422` self-healing) / `?dry_run=true` CPU** | **`16.2 µs`** / **`15.8 µs`** | `18.8 µs` / `18.2 µs` | **`1.16×`** / **`1.15×`** |
| **Live Cloudflare Workers (`*.workers.dev`, latest `v1.2.0` run)** | **`41/41` parity**, `GET /health` `33.9–37.4 ms` seq (`31.2–37.0 ms` conc), `POST /v1/webhooks/ingest (c=5)` **`311.2 ms (15.3 rps)`** | `39/41` (`41/41` R2, `369.5 ms / 12.6 rps`) | Tree-shaken total upload **`108.05–139.57 KiB` gzip** |

**Verbatim `v1.2.0` WASM Binary Sizes:**
- **Core reference `worker/dist/bloodworker.wasm`**: **`1,122,320 B` (`1,096.0 KB`) raw / `370,359 B` (`361.7 KB`) gzip-9** (honest growth from `783.4 KB` raw / `262.3 KB` gzip in `v0.5.0` due to compiling DO policy, SQL planner, OAuth, and Fabric engines into Blood WASM; zero host imports).
- **Specialized printed services (`bloodworker print`)**: **`60.9–98.6 KB` gzip-9** (`realtime-room` `60.9 KB`, `rag-agent` `88.3 KB`, `webhook-hub` `89.9 KB`, `api` full CRUD `91.2 KB < 100 KB`; sharded `ledger` `140.1 KB < 150 KB`).

---

## Architecture & Security Boundary

```text
Single-file BloodSpec (service.blood)             Reference Stateful App (blood-core/ + worker/)
         │  bloodworker build / bloodworker verify                     │  npm run build:wasm && npm run verify
         ▼                                                   ▼
.bw/<svc>/bloodworker.wasm (60.9–98.6 KB gzip;     worker/dist/bloodworker.wasm (361.7 KB gzip-9)
  sharded ledger 140.1 KB < 150 KB)                 ├── fast_path.blood (Register ABI + bitmask projector)
  ├── O(1) prefix-byte zero-alloc router            ├── guard.blood + validator.blood + ai_native.blood
  ├── @bloodworker.validate + Levenshtein 422 healer     ├── runtime/blood/bw_{mutation,do_policy,cap_abi,docs_ui}.blood
  ├── OpenAPI 3.1 / llms.txt / agent.json / MCP     └── worker/src/{index,site,ledger-do}.ts + runtime/worker/*.ts
  └── runtime/*.ts (shared single source of truth)      (Cloudflare DO SQLite, cf.State, cf.PubSub & AI docs)
      + thin worker.ts + wrangler.jsonc + SQL + SDK
```

> **Pre-alpha Blood safety note:** All cryptographic operations (Bearer SHA-256 digest comparison, payload hashing, JWKS RS256/ES256 verification, OAuth 2.1 PKCE `S256`, HMAC-SHA256 approval & webhook verification) run exclusively in Cloudflare's audited Web Crypto (`crypto.subtle`) runtime. BloodWorker never ships pre-alpha Blood `std.crypto` or `pkg/tls` in production.

---

## Repository Verification & Development

```sh
# Run all 15 verification gates (protocol/ABI parity + Blood workspace check/lint/test + anti-drift + max-strict tsc + zero-context AI docs/snippet eval + WASM build & Wrangler dry-run + Core Worker E2E + Mutations E2E + CLI/Blueprint E2E + Fabric & Multi-Service Mesh E2E + cf Control Plane/OAuth/JWKS/MCP E2E + Persistence/Bindings/Realtime/All-Blueprint E2E + Hardening Matrix E2E + Unhobbling audit)
npm run verify

# Run stateless BloodWorker Blood WASM vs Hono 5.0.6 benchmark on Cloudflare workerd
npm run bench:hono

# Start reference BloodWorker Worker locally (includes hosted /, /llms-full.txt, /guide/*, /install.sh, /skill.md, /docs, /v1/tasks, /mcp)
npm run dev
```

### Production Configuration
Set `BLOODWORKER_DEV_MODE = "false"` (the fail-closed default in `wrangler.toml` and generated `wrangler.jsonc`) and provision Cloudflare secrets:
- `wrangler secret put BLOODWORKER_API_KEYS` (JSON array or object-map of `{ "token", "principal", "scope", "maxBudget", "shards" }`)
- `wrangler secret put BLOODWORKER_APPROVAL_SECRET` (high-entropy HMAC-SHA256 secret for `requires_approval` routes)

---

## License

MIT — see [LICENSE](LICENSE).
