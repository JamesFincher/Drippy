# Drippy

**FastAPI-inspired, AI-native edge API framework compiled from [Blood](https://blood-lang.org) (`v0.0.25`) to WebAssembly, running natively on Cloudflare Workers + Durable Objects (`workerd`).**

Drippy combines FastAPI's declarative typed developer experience with compiler-verified Blood safety guarantees, a zero-allocation register-ABI Blood WASM fast path (**`3.19×–5.10×`** faster than Hono `5.0.6` on routing & dynamic JSON projection in stateless Cloudflare `workerd` CPU microbenchmarks), Web Crypto HMAC authentication, Cloudflare Durable Object atomic persistence, and first-class primitives designed for autonomous AI agents.

---

## Why Drippy (AI-Native & Blood-Verified)

Define every route **once** in [`blood-core/router.blood`](blood-core/router.blood) — Drippy compiles it into a zero-import WebAssembly binary (`worker/dist/drippy.wasm`, **126.8 KB gzipped** with `--opt 3 --lto full`) and automatically powers:

1. **Single-Source Agent & Human Discovery**
   - `GET /openapi.json` — FastAPI-style OpenAPI 3.1.0 schema augmented with `x-drippy-safety-tier`, `x-drippy-idempotent`, and `x-drippy-budget-cost` (served straight from cached Blood WASM bytes at **`2.40 µs`**, **5.67×** faster than idiomatic Hono `c.json`, and **1.15×** faster even when Hono pre-serializes bytes).
   - `GET /llms.txt` — compact, token-efficient Markdown manifest for coding agents.
   - `GET /.well-known/agent.json` — autonomous agent capability discovery card.
   - `POST /mcp` — built-in **JSON-RPC 2.0 MCP server** (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`, `resources/list`, `resources/read`) with standard `params.arguments` objects, numeric/string `id` support, `202` empty notification handling, and `Cache-Control: no-store`.
   - `GET /docs` — interactive FastAPI-inspired API & AI-Native Edge Playground UI.
2. **Self-Healing `422` & Typo-Healing `404` for AI Agents**
   - Blood compile-time refinement types (`TaskPriority = u8 where self >= 1 && self <= 5`, `TokenBudget = u32 where self >= 32 && self <= 128000`, `MaxSteps = u8 where self >= 1 && self <= 32`) catch invalid payloads in a single-pass zero-allocation `[u8]` JSON scanner (**`107.4 ns`** native `-O3`) and emit a machine-actionable **`repair_patch`** JSON object so LLM callers self-correct on retry #1.
   - Built-in **Damerau-Levenshtein** matching (`std.text.damerau_levenshtein`) catches misspelled JSON field keys (`"priorty"` -> `"priority"`), mistyped enums (`"in_progres"` -> `"in_progress"`), and route typos (`/v1/taks` -> `GET /v1/tasks`).
   - Full RFC 8259 control-byte JSON escaping (`U+0000..=U+001F`) across JSON, NDJSON, and MCP responses.
3. **Token-Budgeted & Field-Projected Responses**
   - `?fields=id,title,priority` — deterministic 7-bit bitmask field projection directly from resident binary-encoded KV records in Blood WASM linear memory (**`4.87×` faster than Hono `5.0.6`** on 50-item projection).
   - `X-Token-Budget: <N>` — deterministic token budget shaping with `X-Drippy-Tokens-Est` and `X-Drippy-Truncated` headers.
   - `X-Agent-Format: json | compact | ndjson` — human JSON or compact token-saving formats.
4. **Authenticated Capability Tiers, Action-Bound Approvals & Durable Idempotency**
   - **Server-derived identity & scope (`worker/src/auth.ts`):** `Authorization: Bearer <token>` verified via a single Web Crypto SHA-256 digest + constant-time 32-byte XOR scan across pre-hashed isolate key digests derives principal, scope (`read_only` | `standard` | `admin`), and per-principal replenishing windowed budget server-side (`DRIPPY_DEV_MODE = "false"` fail-closed default in `wrangler.toml`; anonymous callers isolated per `CF-Connecting-IP` hash). Client-supplied `X-Agent-Scope`, `X-Agent-Id`, or budget override headers are ignored.
   - **Action-bound approvals:** `RequiresApproval` routes require an `admin` principal **and** a Web Crypto HMAC-SHA256 `X-Approval-Token` signed over `(principal, method, path, sha256(body))`.
   - **Monotonic `?dry_run=true`:** Outer `?dry_run=true` / `X-Drippy-Dry-Run: 1` can never be overridden by nested MCP `params.dry_run=false`.
   - **Atomic Durable Object ledger (`worker/src/ledger-do.ts`):** Single-writer `DrippyLedgerDO` over native Cloudflare Workers Durable Object JS RPC commits every mutation, task update, budget deduction, and 24-hour TTL idempotency record via confirmed ACID SQLite writes BEFORE publishing in-memory caches (returning `409 IDEMPOTENCY_KEY_CONFLICT` on mismatched path/payload reuse and isolating keys across principals).
   - **Formally proved in Blood (`pkg/verify`):** Finite-state model checking + 4 `verify.breaks` mutation tests prove `ReadOnly` isolation, `RequiresApproval` enforcement, `dry_run` purity, and exactly-once idempotency across all reachable states.
5. **Zero-Allocation Hot-Path Register ABI & O(1) Prefix Router (`@budget`)**
   - `match_route_fast_zero_alloc` (proved equivalent to `match_route_code_zero_alloc` across all methods + 200 property trials) and `fast_dispatch_binary`/`fast_dispatch_exec` operate directly on raw `[u8]` slices with `@budget(max_heap_allocs: 0, max_buffer_copies: 0)`.

---

## Architecture

```text
Cloudflare Edge Request
   │
   ▼
worker/src/index.ts (Pre-hashed Web Crypto SHA-256/HMAC + Cached Discovery Bytes + MCP Normalizer)
   │  Native Cloudflare Durable Object JS RPC (zero internal HTTP framing)
   ▼
worker/src/ledger-do.ts (DrippyLedgerDO: warm binary task cache + ACID SQLite mutations & 24h TTL idempotency)
   │  Zero-copy Register ABI (`drippy_fast_exec`, resident WASM task memory, memory.grow-safe cached views)
   ▼
worker/dist/drippy.wasm (compiled from blood-core/*.blood via --target wasm32-unknown-unknown --emit cdylib --opt 3 --lto full)
   ├── fast_path.blood   O(1) prefix router + bitmask field projector + zero-alloc JSON validator + Binary/Register ABI
   ├── router.blood      Zero-alloc [u8] segment matcher + Damerau-Levenshtein typo healer
   ├── guard.blood       SafetyTier + AgentScope + Principal/Path/Payload Idempotency + Budget guard
   ├── validator.blood   Refinement-type validator + JSON key typo detector + repair_patch builder
   ├── ai_native.blood   OpenAPI 3.1 + /llms.txt + /.well-known/agent.json + MCP + RFC 8259 escaper + shaper
   ├── engine.blood      Pure-functional request dispatcher (monotonic dry_run, zero global mutable WASM state)
   └── wasm_abi.blood    @export("drippy_fast_exec" | "drippy_fast_dispatch" | "drippy_handle" | "drippy_openapi" | ...)
```

> **Pre-alpha Blood safety note:** All cryptographic operations (Bearer digest comparison, SHA-256 payload hashing, HMAC-SHA256 approval verification) run in Cloudflare's audited Web Crypto (`crypto.subtle`) runtime. Drippy never uses pre-alpha Blood `std.crypto` or `pkg/tls`.

---

## Benchmark Highlights (`v0.2.0` vs. Hono `5.0.6` on Cloudflare `workerd`)

Reproducible stateless Hono `5.0.6` harness (`npm run bench:hono` / `scripts/bench-vs-hono.mjs`, with exact JSON equivalence assertions), full `new Request` + body-drain results, production Durable Object (`2.82–3.20 ms` p50 with confirmed SQLite writes on every mutation and budget deduction) vs. stateless JS comparisons, and honest tradeoff notes: [`docs/BENCHMARK_REPORT.md`](docs/BENCHMARK_REPORT.md).

> **Scope note:** The table below compares **stateless Drippy Blood WASM** against **stateless Hono `5.0.6`** inside Cloudflare `workerd` isolates (apples-to-apples without Durable Object RPC). The production `wrangler.toml` Worker adds a Cloudflare Durable Object hop + confirmed SQLite writes (`2.82–3.20 ms` p50 vs `1.61–2.21 ms` stateless JS over local `wrangler dev` HTTP) in exchange for restart-safe durability and atomic idempotency.

| Stateless Microbenchmark (Apple Silicon, Cloudflare `workerd`) | Hono `5.0.6` | **Drippy `v0.2.0` Blood WASM** | Speedup | Latency Cut |
|---|---:|---:|---:|---:|
| **Pure Route Matching (`1M` matches, in-WASM)** | `51 ns/match` | **`10 ns/match`** | **`5.10×`** | **`-80.4%`** |
| **Pure Route Matching (`1M` matches, JS→WASM per call)** | `51 ns/match` | **`16 ns/match`** | **`3.19×`** | **`-68.6%`** |
| **`GET /v1/tasks` (50 items, identical 9.6 KB dynamic JSON)** | `20.10 µs` | **`4.10 µs`** | **`4.90×`** | **`-79.6%`** |
| **`GET /v1/tasks?fields=id,title` (50 items, identical 3.9 KB projection)** | `21.00 µs` | **`4.33 µs`** | **`4.85×`** | **`-79.4%`** |
| **`GET /openapi.json` (Drippy cached WASM vs Hono `c.json`)** | `13.60 µs` | **`2.40 µs`** | **`5.67×`** | **`-82.4%`** |
| **`GET /openapi-cached.json` (both pre-serialized bytes)** | `2.65 µs` | **`2.30 µs`** | **`1.15×`** | **`-13.2%`** |
| **`GET /v1/tasks/task_42` (50-item lookup, identical 187 B)** | `4.70 µs` | **`2.70 µs`** | **`1.74×`** | **`-42.6%`** |
| **`GET /health` — Worker CPU** | `3.40 µs` | **`2.53 µs`** | **`1.34×`** | **`-25.5%`** |
| **`POST /v1/tasks?dry_run=true` (identical 243 B JSON)** | `18.70 µs` | **`16.10 µs`** | **`1.16×`** | **`-13.9%`** |
| **`POST /v1/tasks` (`422` self-healing + `repair_patch`)** | `18.90 µs` | **`16.90 µs`** | **`1.12×`** | **`-10.6%`** |
| **Full `Request` + `fetch()` + `arrayBuffer()` (`?fields=id,title`)** | `35.00 µs` | **`17.63 µs`** | **`1.99×`** | **`-49.6%`** |
| **Full `Request` + `fetch()` + `arrayBuffer()` (`GET /v1/tasks`)** | `35.40 µs` | **`18.40 µs`** | **`1.92×`** | **`-48.0%`** |
| **Native Blood `-O3` O(1) router (`blood bench`)** | — | **`7.29 ns/match`** (`21.87 ns / 3`) | — | `1.8 MiB` RSS |
| **Native Blood `-O3` zero-alloc 422 + `repair_patch`** | — | **`107.4 ns/iter`** | — | `0` heap allocs |
| **Compiled WASM bundle (`worker/dist/drippy.wasm`)** | — | **365.2 KB raw / 126.8 KB gzip** | — | 12.4% of CF 1 MB free limit |

---

## Quick Start

### Prerequisites
- [Blood `v0.0.25`](https://blood-lang.org) (`~/.blood/bin/blood`)
- `wasm-ld` (`brew install lld` on macOS, or `apt install lld` on Linux)
- Node.js `>= 20` and Cloudflare `wrangler` (`npm i -g wrangler`)

### Build, Verify, and Run Locally on Cloudflare `workerd`

```bash
# Build Blood core -> worker/dist/drippy.wasm (--opt 3 --lto full)
npm run build:wasm

# Run full verification gate (18 Blood tests + check + lint + WASM + 13 workerd DO E2E tests + audit)
npm run verify

# Start local Cloudflare Worker on http://127.0.0.1:8787 (open /docs for interactive playground)
npm run dev

# Run Blood WASM vs feature-equivalent pure-JS Cloudflare workerd benchmark
npm run bench
```

### Production Configuration
In production deployments, set `DRIPPY_DEV_MODE = "false"` in `wrangler.toml` and provision Cloudflare secrets:
- `wrangler secret put DRIPPY_API_KEYS` (JSON array of `{ "token", "principal", "scope", "maxBudget" }`)
- `wrangler secret put DRIPPY_APPROVAL_SECRET` (high-entropy HMAC-SHA256 secret for `RequiresApproval` routes)

### Example AI-Agent Requests (Local `wrangler dev`)

```bash
# 1. Discover capabilities in compact Markdown
curl -s http://127.0.0.1:8787/llms.txt

# 2. Field-projected, token-budgeted compact task list
curl -i -H "X-Agent-Format: compact" -H "X-Token-Budget: 48" \
  "http://127.0.0.1:8787/v1/tasks?fields=id,title"

# 3. Preview a mutation with zero side effects (no auth required for dry_run)
curl -s -X POST "http://127.0.0.1:8787/v1/tasks?dry_run=true" \
  -H "Content-Type: application/json" \
  -d '{"title":"Check edge speed","priority":2,"owner":"agent","tags":["wasm"],"max_tokens":1024}'

# 4. Trigger self-healing 422 (returns exact repair_patch JSON)
curl -s -X POST "http://127.0.0.1:8787/v1/tasks" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer drippy_dev_std_key" \
  -d '{"title":"x","priority":99,"owner":"","tags":[],"max_tokens":8}'

# 5. Call any Drippy endpoint via standard MCP JSON-RPC 2.0 (numeric id + params.arguments)
curl -s -X POST "http://127.0.0.1:8787/mcp" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer drippy_dev_std_key" \
  -d '{"jsonrpc":"2.0","id":42,"method":"tools/call","params":{"name":"drippy_create_task","arguments":{"title":"Created via MCP","priority":1,"owner":"codex","tags":["mcp"],"max_tokens":1024}}}'
```

---

## License

MIT — see [LICENSE](LICENSE).
