# Drippy

**FastAPI-inspired, AI-native edge API framework compiled from [Blood](https://blood-lang.org) (`v0.0.25`) to WebAssembly, running natively on Cloudflare Workers + Durable Objects (`workerd`).**

Drippy combines FastAPI's declarative typed developer experience with compiler-verified Blood safety guarantees, Web Crypto HMAC authentication, Cloudflare Durable Object atomic persistence, and first-class primitives designed for autonomous AI agents.

---

## Why Drippy (AI-Native & Blood-Verified)

Define every route **once** in [`blood-core/router.blood`](blood-core/router.blood) — Drippy compiles it into a zero-import WebAssembly binary (`worker/dist/drippy.wasm`, **119.1 KB gzipped**) and automatically powers:

1. **Single-Source Agent & Human Discovery**
   - `GET /openapi.json` — FastAPI-style OpenAPI 3.1.0 schema augmented with `x-drippy-safety-tier`, `x-drippy-idempotent`, and `x-drippy-budget-cost`.
   - `GET /llms.txt` — compact, token-efficient Markdown manifest for coding agents.
   - `GET /.well-known/agent.json` — autonomous agent capability discovery card.
   - `POST /mcp` — built-in **JSON-RPC 2.0 MCP server** (`initialize`, `notifications/initialized`, `tools/list`, `tools/call`, `resources/list`, `resources/read`) with standard `params.arguments` objects, numeric/string `id` support, `202` empty notification handling, and `Cache-Control: no-store`.
   - `GET /docs` — interactive FastAPI-inspired API & AI-Native Edge Playground UI.
2. **Self-Healing `422` & Typo-Healing `404` for AI Agents**
   - Blood compile-time refinement types (`TaskPriority = u8 where self >= 1 && self <= 5`, `TokenBudget = u32 where self >= 32 && self <= 128000`, `MaxSteps = u8 where self >= 1 && self <= 32`) catch invalid payloads and emit a machine-actionable **`repair_patch`** JSON object so LLM callers self-correct on retry #1.
   - Built-in **Damerau-Levenshtein** matching (`std.text.damerau_levenshtein`) catches misspelled JSON field keys (`"priorty"` -> `"priority"`), mistyped enums (`"in_progres"` -> `"in_progress"`), and route typos (`/v1/taks` -> `GET /v1/tasks`).
   - Full RFC 8259 control-byte JSON escaping (`U+0000..=U+001F`) across JSON, NDJSON, and MCP responses.
3. **Token-Budgeted & Field-Projected Responses**
   - `?fields=id,title,priority` — deterministic field projection inside Blood WASM.
   - `X-Token-Budget: <N>` — deterministic token budget shaping with `X-Drippy-Tokens-Est` and `X-Drippy-Truncated` headers.
   - `X-Agent-Format: json | compact | ndjson` — human JSON or compact token-saving formats.
4. **Authenticated Capability Tiers, Action-Bound Approvals & Durable Idempotency**
   - **Server-derived identity & scope (`worker/src/auth.ts`):** `Authorization: Bearer <token>` verified via constant-time Web Crypto SHA-256 digest comparison derives principal, scope (`read_only` | `standard` | `admin`), and per-principal replenishing windowed budget server-side (`DRIPPY_DEV_MODE = "false"` fail-closed default in `wrangler.toml`; anonymous callers isolated per client IP hash). Client-supplied `X-Agent-Scope`, `X-Agent-Id`, or budget override headers are ignored.
   - **Action-bound approvals:** `RequiresApproval` routes require an `admin` principal **and** a Web Crypto HMAC-SHA256 `X-Approval-Token` signed over `(principal, method, path, sha256(body))`.
   - **Monotonic `?dry_run=true`:** Outer `?dry_run=true` / `X-Drippy-Dry-Run: 1` can never be overridden by nested MCP `params.dry_run=false`.
   - **Atomic Durable Object ledger (`worker/src/ledger-do.ts`):** Single-writer `DrippyLedgerDO` persists tasks, budgets, and 24-hour TTL idempotency records scoped by `(principal, key, route_id, path, payload_sha256)`, returning `409 IDEMPOTENCY_KEY_CONFLICT` on mismatched path/payload reuse and isolating keys across principals.
   - **Formally proved in Blood (`pkg/verify`):** Finite-state model checking + 4 `verify.breaks` mutation tests prove `ReadOnly` isolation, `RequiresApproval` enforcement, `dry_run` purity, and exactly-once idempotency across all reachable states.
5. **Zero-Allocation Hot-Path Router (`@budget`)**
   - `match_pattern_zero_alloc` / `match_route_code_zero_alloc` operate on raw `[u8]` slices, reject `..` path traversal, and are trapped by `@budget(max_heap_allocs: 0, max_buffer_copies: 0)`.

---

## Architecture

```text
Cloudflare Edge Request
   │
   ▼
worker/src/index.ts (Edge Auth + Web Crypto SHA-256/HMAC + Standard MCP Normalizer)
   │  Single-writer RPC
   ▼
worker/src/ledger-do.ts (Cloudflare Durable Object: atomic storage + 24h TTL idempotency)
   │  WASM memory ABI (blood_alloc / blood_free / memory.grow-safe views)
   ▼
worker/dist/drippy.wasm (compiled from blood-core/*.blood via --target wasm32-unknown-unknown --emit cdylib --opt 3)
   ├── router.blood      Zero-alloc [u8] segment matcher + Damerau-Levenshtein typo healer
   ├── guard.blood       SafetyTier + AgentScope + Principal/Path/Payload Idempotency + Budget guard
   ├── validator.blood   Refinement-type validator + JSON key typo detector + repair_patch builder
   ├── ai_native.blood   OpenAPI 3.1 + /llms.txt + /.well-known/agent.json + MCP + RFC 8259 escaper + shaper
   ├── engine.blood      Pure-functional request dispatcher (monotonic dry_run, zero global mutable WASM state)
   └── wasm_abi.blood    @export("drippy_handle" | "drippy_openapi" | "drippy_llms_txt" | "drippy_agent_card" | "drippy_route_match_bench")
```

> **Pre-alpha Blood safety note:** All cryptographic operations (Bearer digest comparison, SHA-256 payload hashing, HMAC-SHA256 approval verification) run in Cloudflare's audited Web Crypto (`crypto.subtle`) runtime. Drippy never uses pre-alpha Blood `std.crypto` or `pkg/tls`.

---

## Benchmark Highlights (Real Measured Numbers)

Full methodology, honest Durable Object vs. stateless tradeoff notes, and the `codex-gemini-compound` dual-agent benchmark: [`docs/BENCHMARK_REPORT.md`](docs/BENCHMARK_REPORT.md).

| Benchmark | Blood v0.0.25 | Pure-JS Baseline | Notes |
|---|---:|---:|---|
| In-isolate route match (`workerd`, 50k iters × 5) | **100.0 ns/match** | 1,040.0 ns/match | **10.40× faster** inside Cloudflare `workerd` |
| Native Blood `-O3` route match (`blood bench`) | **~72 ns/match** (215.8 ns / 3 matches) | — | **1.9 MiB** peak RSS, 0 heap allocs |
| Native Blood `-O3` self-healing validation | **297.6 ns/iter** | — | Multi-field bounds + `repair_patch` |
| Native Blood `-O3` OpenAPI 3.1 synthesis | **5.98 µs/iter** | — | Full 11-route OpenAPI 3.1.0 JSON |
| Full HTTP (`workerd` DO + WASM vs stateless JS) | 3.02–3.83 ms p50 | 1.83–2.14 ms p50 | ~1.2 ms DO atomic per-key storage + RPC durability cost; static discovery bypasses DO |
| Compiled WASM bundle (`worker/dist/drippy.wasm`) | **362.1 KB raw / 119.1 KB gzip** | — | 11.6% of Cloudflare Workers 1 MB free limit |

---

## Quick Start

### Prerequisites
- [Blood `v0.0.25`](https://blood-lang.org) (`~/.blood/bin/blood`)
- `wasm-ld` (`brew install lld` on macOS, or `apt install lld` on Linux)
- Node.js `>= 20` and Cloudflare `wrangler` (`npm i -g wrangler`)

### Build, Verify, and Run Locally on Cloudflare `workerd`

```bash
# Build Blood core -> worker/dist/drippy.wasm
npm run build:wasm

# Run full verification gate (15 Blood tests + check + lint + WASM + 13 workerd DO E2E tests + audit)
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
