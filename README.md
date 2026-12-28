# Drippy

**FastAPI-inspired, AI-native edge API framework compiled from [Blood](https://blood-lang.org) (`v0.0.25`) to WebAssembly, running natively on Cloudflare Workers (`workerd`).**

Drippy combines FastAPI's declarative typed developer experience with compiler-verified Blood safety guarantees and first-class primitives designed specifically for autonomous AI agents.

---

## Why Drippy (AI-Native & Blood-Verified)

Define every route **once** in [`blood-core/router.blood`](blood-core/router.blood) — Drippy compiles it into a zero-import WebAssembly binary (`worker/dist/drippy.wasm`, **114.9 KB gzipped**) and automatically powers:

1. **Single-Source Agent & Human Discovery**
   - `GET /openapi.json` — FastAPI-style OpenAPI 3.1.0 schema augmented with `x-drippy-safety-tier`, `x-drippy-idempotent`, and `x-drippy-budget-cost`.
   - `GET /llms.txt` — compact, token-efficient Markdown manifest for coding agents.
   - `GET /.well-known/agent.json` — autonomous agent capability discovery card.
   - `POST /mcp` — built-in JSON-RPC 2.0 MCP server (`initialize`, `tools/list`, `tools/call`, `resources/list`, `resources/read`) exposing every Drippy route as a typed MCP tool automatically with zero glue code.
   - `GET /docs` — interactive FastAPI-inspired API & AI-Native Edge Playground UI.
2. **Self-Healing `422` & Typo-Healing `404` for AI Agents**
   - Blood compile-time refinement types (`TaskPriority = u8 where self >= 1 && self <= 5`, `TokenBudget = u32 where self >= 32 && self <= 128000`, `MaxSteps = u8 where self >= 1 && self <= 32`) catch invalid payloads and emit a machine-actionable **`repair_patch`** JSON object so LLM callers self-correct on retry #1.
   - Built-in **Damerau-Levenshtein** matching (`std.text.damerau_levenshtein`) catches misspelled JSON field keys (`"priorty"` -> `"priority"`), mistyped enums (`"in_progres"` -> `"in_progress"`), and route typos (`/v1/taks` -> `GET /v1/tasks`).
3. **Token-Budgeted & Field-Projected Responses**
   - `?fields=id,title,priority` — deterministic field projection inside Blood WASM.
   - `X-Token-Budget: <N>` — deterministic token budget shaping with `X-Drippy-Tokens-Est` and `X-Drippy-Truncated` headers.
   - `X-Agent-Format: json | compact | ndjson` — human JSON or compact token-saving formats.
4. **Formally Verified Safety Tiers & Exactly-Once Idempotency (`pkg/verify`)**
   - Every route declares a `SafetyTier` (`ReadOnly`, `Mutating`, `RequiresApproval`) and budget cost.
   - Blood's finite-state model checker (`pkg/verify`) **proves across all reachable states** that:
     - `ReadOnly` scope can never mutate persisted state,
     - `RequiresApproval` can never execute live without `Admin` scope **and** `X-Approval-Token`,
     - `?dry_run=true` / `X-Drippy-Dry-Run: 1` never mutates state or consumes idempotency slots,
     - `Idempotency-Key` replays never execute a second mutation.
   - Four `verify.breaks(...)` mutation tests prove that weakening any single guard fails verification immediately.
5. **Zero-Allocation Hot-Path Router (`@budget`)**
   - `match_pattern_zero_alloc` / `match_route_code_zero_alloc` operate on raw `[u8]` slices, reject `..` path traversal, and are trapped by `@budget(max_heap_allocs: 0, max_buffer_copies: 0)`.

---

## Architecture

```text
Cloudflare Edge Request
   │
   ▼
worker/src/index.ts (thin Cloudflare Worker isolate shell)
   │  WASM memory ABI (blood_alloc / blood_free / memory.grow-safe views)
   ▼
worker/dist/drippy.wasm (compiled from blood-core/*.blood via --target wasm32-unknown-unknown --emit cdylib --opt 3)
   ├── router.blood      Zero-alloc [u8] segment matcher + Damerau-Levenshtein typo healer
   ├── guard.blood       SafetyTier + AgentScope + Idempotency + Budget enforcer
   ├── validator.blood   Refinement-type validator + JSON key typo detector + repair_patch builder
   ├── ai_native.blood   OpenAPI 3.1 + /llms.txt + /.well-known/agent.json + MCP + token shaper
   ├── engine.blood      Pure-functional request dispatcher (zero global mutable WASM state)
   └── wasm_abi.blood    @export("drippy_handle" | "drippy_openapi" | "drippy_llms_txt" | "drippy_agent_card" | "drippy_route_match_bench")
```

> **Pre-alpha Blood safety note:** Drippy uses Blood `0.0.25` for pure routing, validation, schema generation, and formal verification. It does **not** use Blood's unaudited `std.crypto` or `pkg/tls` modules.

---

## Benchmark Highlights (Real Measured Numbers)

Full methodology and raw output: [`docs/BENCHMARK_REPORT.md`](docs/BENCHMARK_REPORT.md).

| Benchmark | Blood v0.0.25 | Pure-JS Baseline | Notes |
|---|---:|---:|---|
| In-isolate route match (`workerd`, 50k iters) | **120.0 ns/match** | 1,040.0 ns/match | **8.67× faster** inside Cloudflare `workerd` |
| Native Blood `-O3` route match (`blood bench`) | **~72 ns/match** (215.8 ns / 3 matches) | — | **1.9 MiB** peak RSS, 0 heap allocs |
| Native Blood `-O3` self-healing validation | **297.6 ns/iter** | — | Multi-field bounds + `repair_patch` |
| Native Blood `-O3` OpenAPI 3.1 synthesis | **5.98 µs/iter** | — | Full 11-route OpenAPI 3.1.0 JSON |
| `POST /v1/tasks?dry_run=true` on `workerd` (p50) | **1.705 ms** (533 rps) | 1.797 ms (531 rps) | Includes WASM boundary + full validation |
| Compiled WASM bundle (`worker/dist/drippy.wasm`) | **348.6 KB raw / 114.9 KB gzip** | — | 11.2% of Cloudflare Workers 1 MB free limit |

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

# Run full verification gate (Blood tests + formal proofs + check + lint + WASM + workerd E2E + audit)
npm run verify

# Start local Cloudflare Worker on http://127.0.0.1:8787 (open /docs for interactive playground)
npm run dev

# Run Blood WASM vs pure-JS Cloudflare workerd benchmark
npm run bench
```

### Example AI-Agent Requests

```bash
# 1. Discover capabilities in compact Markdown (~300 tokens)
curl -s http://127.0.0.1:8787/llms.txt

# 2. Field-projected, token-budgeted compact task list
curl -i -H "X-Agent-Format: compact" -H "X-Token-Budget: 48" \
  "http://127.0.0.1:8787/v1/tasks?fields=id,title"

# 3. Preview a mutation with zero side effects
curl -s -X POST "http://127.0.0.1:8787/v1/tasks?dry_run=true" \
  -H "Content-Type: application/json" -H "X-Agent-Scope: read_only" \
  -d '{"title":"Check edge speed","priority":2,"owner":"agent","tags":["wasm"],"max_tokens":1024}'

# 4. Trigger self-healing 422 (returns exact repair_patch JSON)
curl -s -X POST "http://127.0.0.1:8787/v1/tasks" \
  -H "Content-Type: application/json" -H "X-Agent-Scope: standard" \
  -d '{"title":"x","priority":99,"owner":"","tags":[],"max_tokens":8}'

# 5. Call any Drippy endpoint over built-in MCP JSON-RPC 2.0
curl -s -X POST "http://127.0.0.1:8787/mcp" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":"1","method":"tools/list"}'
```

---

## License

MIT — see [LICENSE](LICENSE).
