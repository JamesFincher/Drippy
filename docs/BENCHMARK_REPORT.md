# Drippy & `codex-gemini-compound` Benchmark Report (`v0.3.0`)

Measured on **Apple Silicon macOS (`arm64`)**, **Blood `0.0.25`**, **Cloudflare `wrangler 4.152.0` (`workerd` + SQLite Durable Objects)**, **Hono `5.0.6`**, **Node.js `v26.12.1`**, and **OpenAI `codex-cli 0.164.0`**.

---

## 1. Stateless Microbenchmark: Drippy `v0.3.0` Blood WASM vs. Hono `5.0.6` on Cloudflare `workerd`

Reproducible command: `node ./scripts/bench-vs-hono.mjs` (installs `hono@5.0.6` in an isolated temp directory, boots both stateless Workers on `workerd`, verifies `new Response(subarray)` copy safety, and runs all 3 suites below).

Apples-to-apples **stateless** Cloudflare Workers isolate comparison (identical 11 routes, identical 50-task dataset, identical OpenAPI 3.1 schemas, identical validation rules — isolating pure framework + WASM CPU without Durable Object RPC or auth). See Section 3 for the full **production Durable Object + Web Crypto Auth** HTTP comparison.

### A. Pure Route Matching Inside `workerd` (`1,000,000` matches × 3 trials, median)
| Engine | Median Per Match | Speedup vs. Hono `5.0.6` | Latency Reduction |
|---|---:|---:|---:|
| **Drippy `v0.3.0` Blood WASM** (`match_route_fast_zero_alloc`, in-WASM batch) | **11.0 ns/match** | **4.55×** | **-78.0%** |
| **Drippy `v0.3.0` Blood WASM** (`match_route_fast_zero_alloc`, JS→WASM per call) | **15.0 ns/match** | **3.33×** | **-70.0%** |
| Hono `5.0.6` (`RegExpRouter`) | 50.0 ns/match | 1.00× | — |
| Drippy `v0.1.0` Blood WASM (linear scan, legacy baseline) | 100.0–120.0 ns/match | 0.43–0.51× | — |

### B. Worker Framework Dispatch CPU Inside `workerd` (reusable `Request` → `Response`, 3 trials, median)
| Scenario | Hono `5.0.6` | **Drippy `v0.3.0` Blood WASM** | Speedup | Latency Reduction |
|---|---:|---:|---:|---:|
| `GET /v1/tasks` (50 items, exact identical 9,567 B dynamic JSON) | 19,700 ns (19.70 µs) | **3,800 ns (3.80 µs)** | **5.18×** | **-80.7%** |
| `GET /v1/tasks?fields=id,title` (50 items, exact identical 3,936 B projection) | 20,267 ns (20.27 µs) | **3,867 ns (3.87 µs)** | **5.24×** | **-80.9%** |
| `GET /openapi.json` (Drippy cached WASM bytes vs idiomatic Hono `c.json`) | 13,150 ns (13.15 µs) | **2,500 ns (2.50 µs)** | **5.26×** | **-81.0%** |
| `GET /openapi-cached.json` (both pre-serialized cached `Uint8Array`) | 2,200 ns (2.20 µs) | 2,250 ns (2.25 µs) | 0.98× | +2.3% (within noise) |
| `GET /v1/tasks/task_42` (50-item lookup + param, exact identical 187 B) | 4,600 ns (4.60 µs) | **2,500 ns (2.50 µs)** | **1.84×** | **-45.7%** |
| `GET /health` (276 B Drippy vs 243 B Hono) | 3,267 ns (3.27 µs) | **2,600 ns (2.60 µs)** | **1.26×** | **-20.4%** |
| `POST /v1/tasks` (`422` self-healing: 1,351 B Drippy vs 588 B Hono) | 18,600 ns (18.60 µs) | **16,300 ns (16.30 µs)** | **1.14×** | **-12.4%** |
| `POST /v1/tasks?dry_run=true` (exact identical 243 B JSON) | 17,400 ns (17.40 µs) | **15,500 ns (15.50 µs)** | **1.12×** | **-10.9%** |

### C. Full `new Request` → `fetch()` → `await res.arrayBuffer()` Body Drain Inside `workerd`
| Scenario | Hono `5.0.6` | **Drippy `v0.3.0` Blood WASM** | Speedup | Latency Reduction |
|---|---:|---:|---:|---:|
| `GET /v1/tasks` (50 items, identical 9,567 B) | 34,800 ns (34.80 µs) | **17,200 ns (17.20 µs)** | **2.02×** | **-50.6%** |
| `GET /v1/tasks?fields=id,title` (50 items, identical 3,936 B) | 35,125 ns (35.13 µs) | **17,750 ns (17.75 µs)** | **1.98×** | **-49.5%** |
| `GET /openapi.json` (Drippy cached WASM vs Hono `c.json`) | 26,600 ns (26.60 µs) | **15,400 ns (15.40 µs)** | **1.73×** | **-42.1%** |
| `GET /openapi-cached.json` (both pre-serialized cached `Uint8Array`) | 15,400 ns (15.40 µs) | **15,400 ns (15.40 µs)** | **1.00×** | 0.0% |
| `GET /v1/tasks/task_42` (identical 187 B) | 17,300 ns (17.30 µs) | **13,200 ns (13.20 µs)** | **1.31×** | **-23.7%** |
| `POST /v1/tasks?dry_run=true` (identical 243 B) | 31,000 ns (31.00 µs) | **24,875 ns (24.88 µs)** | **1.25×** | **-19.8%** |
| `POST /v1/tasks` (`422` self-healing: 1,351 B vs 588 B) | 31,125 ns (31.13 µs) | **25,000 ns (25.00 µs)** | **1.25×** | **-19.7%** |
| `GET /health` (276 B vs 243 B) | 15,000 ns (15.00 µs) | **13,400 ns (13.40 µs)** | **1.12×** | **-10.7%** |

> **Honest measurement notes:**
> 1. **Zero regression from `v0.2.0` → `v0.3.0`:** Core routing (`11 ns` batch / `15 ns` JS→WASM) and dynamic 50-item JSON/projection (`3.80–3.87 µs`, **5.18×–5.24×** faster than Hono `5.0.6`) remain completely unregressed while adding `drippy-cli`, hosted AI documentation routes (`/`, `/llms-full.txt`, `/guide/*`, `/install.sh`, `/skill.md`), and the BloodSpec compiler.
> 2. **Why `POST` deltas look smaller than `GET`:** `new Request(..., { method: "POST", body })` + `await request.arrayBuffer()` + `await response.arrayBuffer()` in `workerd` C++ adds ~`14–22 µs` of fixed platform overhead to **both** frameworks, dominating total wall time on tiny 60-byte POST bodies. Drippy's Blood WASM scanner/validator itself takes `107.4 ns` natively (producing a 2.3× richer `1,351 B` `repair_patch` response than Hono's `588 B` stub).

---

## 2. `v0.3.0` Printed Starter Microservice Blueprints (BloodSpec Compiler)

Measured via `drippy print <blueprint> <dir> && drippy verify <dir>` (`--opt 3 --lto full`, zero host imports, hard `<150 KB` gzipped WASM CI gate; generated workers include atomic SQLite Durable Object `DrippyServiceDO` for serialized budgets & idempotency):

| Blueprint | Routes | Raw WASM | Gzipped WASM (L9) | CI Gate (`<150 KB`) | `blood check` / `lint` | `blood test` (`@budget` + `pkg/verify` + 3 mutants) |
|---|---:|---:|---:|---|---|---|
| `api` | 4 | 183.7 KB | **66.8 KB** | PASS (44.5%) | `0` / `0` | `3/3` passed |
| `ledger` | 4 | 186.1 KB | **67.6 KB** | PASS (45.1%) | `0` / `0` | `3/3` passed |
| `webhook-hub` | 4 | 181.2 KB | **65.8 KB** | PASS (43.9%) | `0` / `0` | `3/3` passed |
| `realtime-room` | 4 | 178.5 KB | **65.2 KB** | PASS (43.5%) | `0` / `0` | `3/3` passed |
| `rag-agent` | 4 | 187.7 KB | **68.1 KB** | PASS (45.4%) | `0` / `0` | `3/3` passed |
| `examples/notes-service` | 5 | 188.9 KB | **68.6 KB** | PASS (45.7%) | `0` / `0` | `3/3` passed |

---

## 3. Production Durable Object Worker vs. Stateless Pure-JS Baseline (`scripts/bench-workerd.mjs`)

Command: `node ./scripts/bench-workerd.mjs` (30 warmup + 300 status-verified HTTP requests/scenario; plus 5 trials × 50,000 in-isolate route matches).

### Binary Footprint
| Artifact | Raw Bytes | Gzipped Bytes (Level 9) | Cloudflare Free Tier (1 MB) |
|---|---:|---:|---:|
| Core reference `worker/dist/drippy.wasm` (`--opt 3 --lto full`, zero imports) | 377,156 B (368.3 KB) | **130,393 B (127.3 KB)** | 12.4% |
| Printed microservice `.drippy/<svc>/drippy.wasm` (all 5 blueprints) | 178.5–187.7 KB | **65.2–68.1 KB** | 6.4–6.7% |

### End-to-End Local HTTP: Production Durable Object WASM vs. Stateless JS
| Scenario | Drippy DO `v0.1.0` p50 (ms) | **Drippy DO `v0.2.0+` p50 / p95 (ms)** | DO RPS (`v0.1.0`) | Stateless JS p50 (ms) |
|---|---:|---|---:|---:|
| `GET /health` | 3.834 | **2.987** / 4.610 (**-22.1%**) | **316** (252) | 2.209 |
| `GET /v1/tasks?fields=id,title` | 3.021 | **2.955** / 4.113 (**-2.2%**) | **334** (310) | 1.765 |
| `POST /v1/tasks` (`422` self-healing) | 3.313 | **3.204** / 5.118 (**-3.3%**) | **300** (289) | 1.949 |
| `POST /v1/tasks?dry_run=true` | 3.052 | **2.816** / 4.556 (**-7.7%**) | **330** (310) | 1.605 |

> The ~`0.78–1.25 ms` difference between `Drippy DO` and `Stateless JS` is the cross-isolate Durable Object RPC hop + confirmed SQLite writes providing restart-safe durability, durable budget enforcement, and atomic idempotency. Static discovery routes (`/`, `/openapi.json`, `/llms.txt`, `/llms-full.txt`, `/guide/*`, `/install.sh`, `/skill.md`, `/.well-known/agent.json`) execute directly in-isolate with zero DO hop.

---

## 4. Native Blood `-O3` Microbenchmarks (`blood bench --samples 15`)

| Benchmark | Median (ns/iter) | p95 (ns/iter) | Peak RSS | Change vs `v0.1.0` |
|---|---:|---:|---:|---:|
| **`drippy.bench_fast_prefix_router_o1`** (3 matches/iter) | **21.87 ns** (~7.29 ns/match) | 23.58 ns | 1.8 MiB | **9.8× faster** than linear `213.6 ns` |
| **`drippy.bench_fast_binary_422_zero_alloc`** (full ABI + JSON parse + 422 `repair_patch`) | **107.4 ns** | 109.0 ns | 1.8 MiB | **2.78× faster** than `298.2 ns` |
| `drippy.bench_zero_alloc_router` (linear baseline, 3 matches) | 213.6 ns | 220.2 ns | 1.8 MiB | — |
| `drippy.bench_dispatch_health` (full JSON engine) | 231.1 ns | 240.3 ns | 1.9 MiB | — |
| `drippy.bench_validate_self_heal` | 298.2 ns | 305.1 ns | 1.9 MiB | — |
| `drippy.bench_openapi_generation` | 6,051.2 ns (6.05 µs) | 6,667.2 ns | 2.1 MiB | — |

---

## 5. Formal Verification & Deterministic Quality Gates (`v0.3.0`)

- **Core `blood-core/`:** `blood --json check` (`ok: true`, `0` diagnostics), `blood lint --json` (`0` findings), `blood test` (**18/18 passed**, including `pkg/verify` finite-state proof, 4 `verify.breaks` mutants, `@budget(max_heap_allocs: 0, max_buffer_copies: 0)`, 670 shrinking property trials, and `SimDisk` `eio_at: 2`).
- **Core Worker E2E (`tests/worker.e2e.test.mjs`):** **15/15 passed**, including hosted AI-agent website routes (`/`, `/llms.txt`, `/llms-full.txt`, `/guide/blood`, `/guide/spec?format=json`, `/install.sh`, `/skill.md`, `/.well-known/agent.json`), Durable Object restart persistence, HMAC approval binding, and MCP JSON-RPC 2.0 compliance.
- **BloodSpec CLI & Printed Service E2E (`tests/cli.e2e.test.mjs`):** **7/7 passed**, covering `drippy guide`, `install.sh --local --install-skill`, negative BloodSpec parser security checks, all 5 verified starter blueprints (`<150 KB` gzipped WASM, `0` check/lint findings, honest intent responses, `verify_hmac` on `webhook-hub`), deterministic SQL migrations + SQLite DO config + TS/Python SDK generation, live Cloudflare `workerd` E2E on printed `examples/notes-service` (Static Assets, middleware, extractors, `422` typo healing, SSE, MCP `tools/call` + `resources/read` + traversal rejection, atomic SQLite DO budgets under 8-request concurrency, durable `Idempotency-Key` replay/`409` conflict across full `workerd` restart), and Codex safety regressions (naive mutating handler never invoked on `?dry_run=true`, `>48 KiB` single-execution buffer, and Web Crypto HMAC-SHA256 `verify_hmac` on HTTP + MCP).
- **Unhobbling Harness Audit (`compound audit .`):** **100/100**, `0` findings across `AGENTS.md` and `skills/drippy/SKILL.md`.
