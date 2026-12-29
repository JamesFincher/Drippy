# Drippy

**Formally verified Blood WASM microservice printer & AI-native edge API framework for Cloudflare Workers — packaged like [blood-lang.org](https://blood-lang.org) so any AI agent pointed at Drippy learns both Blood (`0.0.25`) and Drippy (`v0.3.0`) in one fetch.**

Write a **single** 100% valid Blood `0.0.25` `service.blood` file. Run `drippy verify` (offline `blood check` + `blood lint` + `@budget(max_heap_allocs: 0)` trap + `pkg/verify` finite-state proof + `verify.breaks` mutation checks + `<150 KB` gzip WASM gate). Deploy a zero-import Blood WebAssembly Cloudflare Worker (`~65–68 KB` gzipped per printed service) with OpenAPI 3.1, `/llms.txt`, `/.well-known/agent.json`, MCP JSON-RPC 2.0, self-healing `422` validation, Server-Sent Events, Cloudflare Workers Static Assets, SQL migrations, and typed TypeScript + Python SDKs — **`3.33×–5.24×`** faster than Hono `5.0.6` on stateless Cloudflare `workerd` CPU benchmarks.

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

## Point Any AI Agent at Drippy (Teaches Both Blood `0.0.25` & Drippy `v0.3.0`)

Every hosted Drippy Worker (and `drippy guide` offline) serves a single-source documentation surface modeled after `blood-lang.org`:

| Endpoint / CLI Command | What the AI Agent Gets |
|---|---|
| `GET /` | `blood-lang.org`-style landing page with copy-paste agent prompt & install command |
| `GET /llms.txt` | Compact routing & documentation index for LLMs |
| `GET /llms-full.txt` / `drippy guide full` | **Complete single-fetch manual** teaching Blood `0.0.25` syntax/stdlib/proofs AND Drippy BloodSpec |
| `GET /skill.md` | Drop-in [`skills/drippy/SKILL.md`](skills/drippy/SKILL.md) agent skill |
| `GET /guide/:topic` / `drippy guide <topic>` | Focused topics: `overview`, `blood`, `spec`, `blueprints`, `verify`, `deploy`, `traps` (supports `?format=json` & `--json`) |
| `GET /install.sh` | Same POSIX installer script as root [`install.sh`](install.sh) |
| `GET /.well-known/agent.json` | Machine-readable agent capability card (`teaches: ["blood-0.0.25", "drippy-bloodspec-0.3.0"]`) |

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
    let org_id = drippy_json_escape(ctx.param("org_id") ?? "")
    let note_id = drippy_json_escape(ctx.param("note_id") ?? "")
    let fields = drippy_json_escape(ctx.query("fields") ?? "all")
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
    let topic = drippy_json_escape(ctx.query("topic") ?? "notes")
    drippy_sse("event: connected\ndata: {\"service\":\"notes-service\",\"topic\":\"${topic}\"}\n\n")
}
```

### What `drippy build` / `drippy verify` Emits into `.drippy/<service>/`

- `drippy.wasm` — Zero-import Blood WebAssembly (`--opt 3 --lto full`, **`~65–68 KB` gzipped** across all 5 starter blueprints, hard `<150 KB` CI gate) with a specialized O(1) prefix-byte router, kernel-enforced dry-run isolation (mutating/approval user handlers are never invoked on `?dry_run=true`), `@drippy.validate` self-healing `422` + Damerau-Levenshtein typo healer, and JSON-RPC 2.0 MCP server (`initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/read`).
- `worker.ts` & `wrangler.jsonc` — Thin Cloudflare Workers edge shell + atomic SQLite Durable Object (`DrippyServiceDO`) enforcing serialized per-principal budgets (zero unexpired eviction; `503` fail-closed at capacity), durable principal+method+path+length-delimited-request-bound `Idempotency-Key` replay/`409` conflict detection with current-authorization revalidation, single-execution `2 MiB` WASM output buffer (zero handler retries), `DRIPPY_DEV_MODE: "false"` fail-closed default, pre-hashed Web Crypto Bearer + HMAC-SHA256 approval & `verify_hmac` webhook verification (HTTP & MCP), `cors`/`timing`/`request_id`/`compress` middleware, SSE `ReadableStream`, and Workers Static Assets.
- *Roadmap honesty note:* The 5 `drippy print` blueprints (`api`, `ledger`, `webhook-hub`, `realtime-room`, `rag-agent`) are **verified starter blueprints** with live routing, validation, safety tiers, HMAC webhook verification (`webhook-hub`), and SQLite DO budgets/idempotency; domain-table SQL mutations, Queue dispatch, WebSockets Hibernation, and Vectorize RAG retrieval wire in Milestones `v0.4.0–v0.6.0`.
- `migrations/0001_init.sql` — Deterministic SQLite/D1 schema generated from `@drippy.table`.
- `contracts/{openapi.json,llms.txt,agent.json,mcp-manifest.json}` — Extracted directly from the compiled WASM binary (single source of truth), plus zero-dependency typed `contracts/client.ts` and `contracts/client.py` SDKs.
- `.drippy/verify-report.json` — Machine-readable certificate of `blood check`, `blood lint`, `@budget(max_heap_allocs: 0)`, `pkg/verify` + `verify.breaks` proofs, and WASM gzip size.

---

## Benchmark Highlights (`v0.3.0` vs. Hono `5.0.6` on Cloudflare `workerd`)

Full reproducible harness (`npm run bench:hono` / [`scripts/bench-vs-hono.mjs`](scripts/bench-vs-hono.mjs)), printed-blueprint WASM sizes, and production Durable Object SQLite vs. stateless JS comparisons: [`docs/BENCHMARK_REPORT.md`](docs/BENCHMARK_REPORT.md).

> **Scope note:** The table below compares **stateless Drippy Blood WASM** against **stateless Hono `5.0.6`** inside Cloudflare `workerd` isolates (apples-to-apples without Durable Object RPC). Production stateful Durable Object deployments add a DO hop + confirmed SQLite writes (`2.82–3.20 ms` p50 over local `wrangler dev` HTTP) in exchange for restart-safe durability and atomic idempotency.

| Stateless Microbenchmark (Apple Silicon, Cloudflare `workerd`) | Hono `5.0.6` | **Drippy `v0.3.0` Blood WASM** | Speedup | Latency Cut |
|---|---:|---:|---:|---:|
| **Pure Route Matching (`1M` matches, in-WASM)** | `50 ns/match` | **`11 ns/match`** | **`4.55×`** | **`-78.0%`** |
| **Pure Route Matching (`1M` matches, JS→WASM per call)** | `50 ns/match` | **`15 ns/match`** | **`3.33×`** | **`-70.0%`** |
| **`GET /v1/tasks` (50 items, identical 9.6 KB dynamic JSON)** | `19.70 µs` | **`3.80 µs`** | **`5.18×`** | **`-80.7%`** |
| **`GET /v1/tasks?fields=id,title` (50 items, identical 3.9 KB projection)** | `20.27 µs` | **`3.87 µs`** | **`5.24×`** | **`-80.9%`** |
| **`GET /openapi.json` (Drippy cached WASM vs Hono `c.json`)** | `13.15 µs` | **`2.50 µs`** | **`5.26×`** | **`-81.0%`** |
| **`GET /v1/tasks/task_42` (50-item lookup, identical 187 B)** | `4.60 µs` | **`2.50 µs`** | **`1.84×`** | **`-45.7%`** |
| **`GET /health` — Worker CPU** | `3.27 µs` | **`2.60 µs`** | **`1.26×`** | **`-20.4%`** |
| **`POST /v1/tasks` (`422` self-healing + `repair_patch`)** | `18.60 µs` | **`16.30 µs`** | **`1.14×`** | **`-12.4%`** |
| **Full `Request` + `fetch()` + `arrayBuffer()` (`GET /v1/tasks`)** | `34.80 µs` | **`17.20 µs`** | **`2.02×`** | **`-50.6%`** |
| **Printed Blueprint WASM (`api`, `ledger`, `webhook-hub`, `realtime-room`, `rag-agent`)** | — | **65.2–68.1 KB gzip** | — | `<150 KB` CI gate |
| **Core Reference WASM (`worker/dist/drippy.wasm`)** | — | **368.3 KB raw / 127.3 KB gzip** | — | 12.4% of CF 1 MB free limit |

---

## Architecture & Security Boundary

```text
Single-file BloodSpec (service.blood)             Reference Stateful App (blood-core/ + worker/)
         │  drippy build / drippy verify                     │  npm run build:wasm && npm run verify
         ▼                                                   ▼
.drippy/<svc>/drippy.wasm (~66 KB gzip)           worker/dist/drippy.wasm (~128 KB gzip)
  ├── O(1) prefix-byte zero-alloc router            ├── fast_path.blood (Register ABI + bitmask projector)
  ├── @drippy.validate + Levenshtein 422 healer     ├── guard.blood + validator.blood + ai_native.blood
  ├── OpenAPI 3.1 / llms.txt / agent.json / MCP     └── worker/src/{index,site,auth,ledger-do}.ts
  └── worker.ts + wrangler.jsonc + SQL + TS/Py SDK       (Cloudflare Durable Object SQLite + hosted AI docs)
```

> **Pre-alpha Blood safety note:** All cryptographic operations (Bearer SHA-256 digest comparison, payload hashing, HMAC-SHA256 approval verification) run exclusively in Cloudflare's audited Web Crypto (`crypto.subtle`) runtime. Drippy never ships pre-alpha Blood `std.crypto` or `pkg/tls` in production.

---

## Repository Verification & Development

```sh
# Run all 6 verification stages (Blood check/lint/test + WASM build + Core Worker E2E + CLI/Blueprint/Printed-Service E2E + Unhobbling audit)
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
