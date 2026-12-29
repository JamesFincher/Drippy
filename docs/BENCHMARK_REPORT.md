# Drippy & `codex-gemini-compound` Benchmark Report (`v0.2.0`)

Measured on **Apple Silicon macOS (`arm64`)**, **Blood `0.0.25`**, **Cloudflare `wrangler 4.152.0` (`workerd` + SQLite Durable Objects)**, **Hono `5.0.6`**, **Node.js `v26.12.1`**, and **OpenAI `codex-cli 0.164.0`**.

---

## 1. Stateless Microbenchmark: Drippy `v0.2.0` Blood WASM vs. Hono `5.0.6` on Cloudflare `workerd`

Reproducible command: `node ./scripts/bench-vs-hono.mjs` (installs `hono@5.0.6` in an isolated temp directory, boots both stateless Workers on `workerd`, verifies `new Response(subarray)` copy safety, and runs all 3 suites below).

Apples-to-apples **stateless** Cloudflare Workers isolate comparison (identical 11 routes, identical 50-task dataset, identical OpenAPI 3.1 schemas, identical validation rules — isolating pure framework + WASM CPU without Durable Object RPC or auth). See Section 2 for the full **production Durable Object + Web Crypto Auth** HTTP comparison.

### A. Pure Route Matching Inside `workerd` (`1,000,000` matches × 3 trials, median)
| Engine | Median Per Match | Speedup vs. Hono `5.0.6` | Latency Reduction |
|---|---:|---:|---:|
| **Drippy `v0.2.0` Blood WASM** (`match_route_fast_zero_alloc`, in-WASM batch) | **10.0 ns/match** | **5.10×** | **-80.4%** |
| **Drippy `v0.2.0` Blood WASM** (`match_route_fast_zero_alloc`, JS→WASM per call) | **16.0 ns/match** | **3.19×** | **-68.6%** |
| Hono `5.0.6` (`RegExpRouter`) | 51.0 ns/match | 1.00× | — |
| Drippy `v0.1.0` Blood WASM (linear scan, prior release) | 100.0–120.0 ns/match | 0.43–0.51× | — |

### B. Worker Framework Dispatch CPU Inside `workerd` (reusable `Request` → `Response`, 3 trials, median)
| Scenario | Hono `5.0.6` | **Drippy `v0.2.0` Blood WASM** | Speedup | Latency Reduction |
|---|---:|---:|---:|---:|
| `GET /v1/tasks` (50 items, exact identical 9,567 B dynamic JSON) | 20,100 ns (20.10 µs) | **4,100 ns (4.10 µs)** | **4.90×** | **-79.6%** |
| `GET /v1/tasks?fields=id,title` (50 items, exact identical 3,936 B projection) | 21,000 ns (21.00 µs) | **4,333 ns (4.33 µs)** | **4.85×** | **-79.4%** |
| `GET /openapi.json` (Drippy cached WASM bytes vs idiomatic Hono `c.json`) | 13,600 ns (13.60 µs) | **2,400 ns (2.40 µs)** | **5.67×** | **-82.4%** |
| `GET /openapi-cached.json` (both pre-serialized cached `Uint8Array`) | 2,650 ns (2.65 µs) | **2,300 ns (2.30 µs)** | **1.15×** | **-13.2%** |
| `GET /v1/tasks/task_42` (50-item lookup + param, exact identical 187 B) | 4,700 ns (4.70 µs) | **2,700 ns (2.70 µs)** | **1.74×** | **-42.6%** |
| `GET /health` (276 B Drippy vs 243 B Hono) | 3,400 ns (3.40 µs) | **2,533 ns (2.53 µs)** | **1.34×** | **-25.5%** |
| `POST /v1/tasks?dry_run=true` (exact identical 243 B JSON) | 18,700 ns (18.70 µs) | **16,100 ns (16.10 µs)** | **1.16×** | **-13.9%** |
| `POST /v1/tasks` (`422` self-healing: 1,351 B Drippy vs 588 B Hono) | 18,900 ns (18.90 µs) | **16,900 ns (16.90 µs)** | **1.12×** | **-10.6%** |

### C. Full `new Request` → `fetch()` → `await res.arrayBuffer()` Body Drain Inside `workerd`
| Scenario | Hono `5.0.6` | **Drippy `v0.2.0` Blood WASM** | Speedup | Latency Reduction |
|---|---:|---:|---:|---:|
| `GET /v1/tasks?fields=id,title` (50 items, identical 3,936 B) | 35,000 ns (35.00 µs) | **17,625 ns (17.63 µs)** | **1.99×** | **-49.6%** |
| `GET /v1/tasks` (50 items, identical 9,567 B) | 35,400 ns (35.40 µs) | **18,400 ns (18.40 µs)** | **1.92×** | **-48.0%** |
| `GET /openapi.json` (Drippy cached WASM vs Hono `c.json`) | 27,300 ns (27.30 µs) | **16,200 ns (16.20 µs)** | **1.69×** | **-40.7%** |
| `GET /openapi-cached.json` (both pre-serialized cached `Uint8Array`) | 14,800 ns (14.80 µs) | 15,600 ns (15.60 µs) | 0.95× | +5.4% (Drippy body is 6,985 B vs 5,055 B) |
| `GET /v1/tasks/task_42` (identical 187 B) | 18,300 ns (18.30 µs) | **13,400 ns (13.40 µs)** | **1.37×** | **-26.8%** |
| `POST /v1/tasks` (`422` self-healing: 1,351 B vs 588 B) | 33,250 ns (33.25 µs) | **27,250 ns (27.25 µs)** | **1.22×** | **-18.0%** |
| `GET /health` (276 B vs 243 B) | 15,600 ns (15.60 µs) | **13,900 ns (13.90 µs)** | **1.12×** | **-10.9%** |
| `POST /v1/tasks?dry_run=true` (identical 243 B) | 28,875 ns (28.88 µs) | **26,125 ns (26.13 µs)** | **1.11×** | **-9.5%** |

> **Honest measurement notes:**
> 1. **Why `POST` deltas look smaller than `GET`:** `new Request(..., { method: "POST", body })` + `await request.arrayBuffer()` + `await response.arrayBuffer()` in `workerd` C++ adds ~`14–22 µs` of fixed platform overhead to **both** frameworks, dominating total wall time on tiny 60-byte POST bodies. Drippy's Blood WASM scanner/validator itself takes `107.4 ns` natively (producing a 2.3× richer `1,351 B` `repair_patch` response than Hono's `588 B` stub).
> 2. **Local `wrangler dev` loopback HTTP ceiling:** Over local HTTP (`concurrency=32`, 800 requests/scenario through `wrangler dev`'s Node.js proxy), both stateless Drippy and Hono saturate the local Node HTTP proxy at `~1,600–1,825 RPS` (`17–19 ms` p50), where ~97% of wall time is proxy/socket overhead rather than Worker CPU. On Cloudflare's edge, billing and scaling are governed by the Worker CPU times measured in Sections 1A–1C above.
> 3. **What drove the `v0.1.0` → `v0.2.0` leap:**
>    - O(1) prefix-byte zero-alloc router (`match_route_fast_zero_alloc`, **9.8× faster** natively than `v0.1.0`).
>    - Zero-copy register-ABI WASM export (`drippy_fast_exec`) passing scalar metadata in WASM registers and keeping binary-encoded pre-escaped KV task records resident in WASM linear memory (zero per-request task copy, O(1) record-length skip, `rem_mask == 0` early-exit projection, LLVM `LoopIdiomRecognize` `memcpy` lowering).
>    - Cached `memory.buffer`-guarded `Uint8Array` views + fast inline ASCII path encoding + prebuilt native C++ `Headers` instances (`-433 ns` per `new Response`).
>    - Pre-hashed Web Crypto API keys (`1` SHA-256 + constant-time 32-byte XOR scan instead of `14` async SHA-256 calls per authenticated request).
>    - Native Cloudflare Durable Object JS RPC (`stub.dispatch(...)`) with cache publication strictly AFTER confirmed ACID SQLite writes for every mutation, budget deduction, and idempotency key (zero unconfirmed budget drift across restarts).

---

## 2. Production Durable Object Worker vs. Stateless Pure-JS Baseline (`scripts/bench-workerd.mjs`)

Command: `node ./scripts/bench-workerd.mjs` (30 warmup + 300 status-verified HTTP requests/scenario; plus 5 trials × 50,000 in-isolate route matches).

### Binary Footprint
| Artifact | Raw Bytes | Gzipped Bytes (Level 9) | Cloudflare Free Tier (1 MB) |
|---|---:|---:|---:|
| `worker/dist/drippy.wasm` (`--opt 3 --lto full`, zero host imports) | 374,011 B (365.2 KB) | **129,793 B (126.8 KB)** | 12.4% |

### In-Isolate Route Matching (`/_bench/router`, 50,000 matches × 5 trials)
| Engine | Median Total (µs) | Per Match (ns) | Speedup |
|---|---:|---:|---:|
| **Drippy `v0.2.0` Blood WASM** (`match_route_fast_zero_alloc`) | **<500 µs** *(below 1 ms clock floor; 10.0 ns @ 1M)* | **10.0 ns** | **~104×** |
| Pure-JS Worker Baseline (`matchRouteCodeJs`) | 52,000 µs | 1,040.0 ns | 1.00× |

### End-to-End Local HTTP: Production Durable Object WASM (`v0.2.0` confirmed SQLite vs `v0.1.0`) & Stateless JS
| Scenario | Drippy DO `v0.1.0` p50 (ms) | **Drippy DO `v0.2.0` p50 / p95 (ms)** | DO `v0.2.0` RPS (`v0.1.0`) | Stateless JS p50 (ms) |
|---|---:|---|---:|---:|
| `GET /health` | 3.834 | **2.987** / 4.610 (**-22.1%**) | **316** (252) | 2.209 |
| `GET /v1/tasks?fields=id,title` | 3.021 | **2.955** / 4.113 (**-2.2%**) | **334** (310) | 1.765 |
| `POST /v1/tasks` (`422` self-healing) | 3.313 | **3.204** / 5.118 (**-3.3%**) | **300** (289) | 1.949 |
| `POST /v1/tasks?dry_run=true` | 3.052 | **2.816** / 4.556 (**-7.7%**) | **330** (310) | 1.605 |

> The remaining ~`0.78–1.25 ms` difference between `Drippy DO` and `Stateless JS` is the cross-isolate Durable Object RPC hop + confirmed SQLite writes providing restart-safe durability, durable budget enforcement, and atomic idempotency. Static discovery routes (`/openapi.json`, `/llms.txt`, `/.well-known/agent.json`) execute directly in-isolate with zero DO hop.

---

## 3. Native Blood `-O3` Microbenchmarks (`blood bench --samples 15`)

| Benchmark | Median (ns/iter) | p95 (ns/iter) | Peak RSS | Change vs `v0.1.0` |
|---|---:|---:|---:|---|
| **`drippy.bench_fast_prefix_router_o1`** (3 matches/iter) | **21.87 ns** (~7.29 ns/match) | 23.58 ns | 1.8 MiB | **9.8× faster** than linear `213.6 ns` |
| **`drippy.bench_fast_binary_422_zero_alloc`** (full ABI + JSON parse + 422 `repair_patch`) | **107.4 ns** | 109.0 ns | 1.8 MiB | **2.78× faster** than `298.2 ns` |
| `drippy.bench_zero_alloc_router` (linear baseline, 3 matches) | 213.6 ns | 220.2 ns | 1.8 MiB | — |
| `drippy.bench_dispatch_health` (full JSON engine) | 231.1 ns | 240.3 ns | 1.9 MiB | — |
| `drippy.bench_validate_self_heal` | 298.2 ns | 305.1 ns | 1.9 MiB | — |
| `drippy.bench_openapi_generation` | 6,051.2 ns (6.05 µs) | 6,667.2 ns | 2.1 MiB | — |

---

## 4. Formal Verification & Deterministic Quality Gates (`v0.2.0`)

- **`blood --json check`:** `ok: true`, `0` diagnostics (`712` definitions checked).
- **`blood lint --json`:** `0` errors, `0` warnings, `0` advice.
- **`blood test` (`18/18` passed, `0` failed):**
  - `pkg/verify` finite-state model check **Proved** `readonly_never_mutates`, `approval_tier_enforced`, `dry_run_side_effect_free`, and `idempotency_exactly_once`.
  - `verify.breaks` mutation check **Caught** all 4 injected security mutants.
  - `@budget(max_heap_allocs: 0, max_buffer_copies: 0)` **Verified** zero heap allocations & zero copies on BOTH the O(1) prefix router AND the full Binary Wire ABI `422` self-healing dispatcher.
  - `verify.property` shrinking tests **Passed** 670 randomized trials (including 200 trials proving `match_route_fast_zero_alloc == match_route_code_zero_alloc` across all methods & paths).
  - Register-ABI `fast_dispatch_exec` parity tests **Verified** whitespace trimming in `dry_run` and clean `-1` fallback on non-string `tags` or trailing JSON garbage.
  - `SimDisk` `eio_at: 2` fault injection **Verified** atomic OpenAPI snapshot preservation.
- **Cloudflare `workerd` E2E suite (`tests/worker.e2e.test.mjs`):** **14/14 passed** (`0` failed), including restart persistence, budget replenishment, HMAC approval binding, expired idempotency replacement, MCP JSON-RPC 2.0 compliance, malformed JSON trailing-comma/unclosed-brace/leading-zero strict fallback, and concurrent read/mutation consistency.
- **Unhobbling Harness Audit (`compound audit .`):** **100/100**, `0` findings.
