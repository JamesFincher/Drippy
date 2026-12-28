# Drippy & `codex-gemini-compound` Benchmark Report

Measured on **Apple Silicon macOS (`arm64`)**, **Blood `0.0.25`**, **Cloudflare `wrangler 4.152.0` (`workerd`)**, **Node.js `v26.12.1`**, and **OpenAI `codex-cli 0.164.0`**.

---

## 1. Blood WASM vs. Pure-JS Cloudflare Worker (`workerd`)

Command: `node ./scripts/bench-workerd.mjs` (30 warmup + 300 measured HTTP requests per scenario, interleaved; plus 5 trials × 50,000 iterations of in-isolate route matching).

### Binary Footprint
| Artifact | Raw Bytes | Gzipped Bytes (Level 9) | Cloudflare Free Tier (1 MB) |
|---|---:|---:|---:|
| `worker/dist/drippy.wasm` (`--opt 3`, zero host imports) | 356,990 B (348.6 KB) | **117,668 B (114.9 KB)** | 11.2% |

### In-Isolate Hot-Path Route Matching (`/_bench/router`, 50,000 matches × 5 trials)
| Engine | Median Total (µs) | Per Match (ns) | Speedup |
|---|---:|---:|---:|
| **Drippy Blood v0.0.25 WASM** (`match_route_code_zero_alloc`) | **6,000 µs** | **120.0 ns** | **8.67×** |
| Pure-JS Worker Baseline (`matchRouteCodeJs`) | 52,000 µs | 1,040.0 ns | 1.00× |

### End-to-End Local HTTP on Cloudflare `workerd` (300 requests/scenario)
| Scenario | Blood WASM p50 / p95 / p99 (ms) | Blood WASM RPS | JS Baseline p50 / p95 / p99 (ms) | JS RPS | Honest Observation |
|---|---|---:|---|---:|---|
| `GET /health` | 1.806 / 2.769 / 3.199 | 517 | 1.568 / 2.275 / 2.660 | 604 | +0.24 ms JSON envelope crossing on trivial GET |
| `GET /v1/tasks?fields=id,title` | 1.618 / 3.024 / **5.561** | 532 | 1.545 / 2.793 / 7.719 | 568 | Near-parity p50; tighter WASM p99 tail (-2.16 ms) |
| `POST /v1/tasks` (`422` self-healing) | 1.770 / 2.746 / 4.178 | 525 | 1.556 / 2.510 / 3.387 | 583 | WASM also runs Damerau-Levenshtein + `repair_patch` |
| `POST /v1/tasks?dry_run=true` | **1.705** / 2.625 / 4.444 | **533** | 1.797 / 2.564 / 4.147 | 531 | Blood WASM beats JS on valid dry-run POST |

> **Honest measurement note:** Inside Cloudflare `workerd`, `performance.now()` is intentionally coarsened to `0` ms for sub-millisecond requests (Spectre timing mitigation), so `X-Drippy-Latency-Us` reports `0` on sub-ms local dispatches while client-side `fetch()` captures the full loopback + `workerd` round trip. On trivial endpoints (`GET /health`), JSON-encoding the `EngineInput`/`EngineOutput` across the JS↔WASM boundary adds ~0.24 ms vs pure JS; binary framing (e.g., `bind.Pack`) is the #1 optimization lever for v0.2.0.

---

## 2. Native Blood `-O3` Microbenchmarks (`blood bench --samples 15`)

| Benchmark | Median (ns/iter) | p95 (ns/iter) | Peak RSS |
|---|---:|---:|---:|
| `drippy.bench_zero_alloc_router` (3 matches/iter) | **215.8 ns** (~71.9 ns/match) | 222.7 ns | 1.9 MiB |
| `drippy.bench_dispatch_health` | **227.6 ns** | 461.0 ns | 1.9 MiB |
| `drippy.bench_validate_self_heal` | **297.6 ns** | 306.7 ns | 1.9 MiB |
| `drippy.bench_openapi_generation` | **5,979.3 ns** (5.98 µs) | 6,284.9 ns | 2.0 MiB |

---

## 3. Formal Verification & Deterministic Quality Gates

- **`blood --json check`:** `ok: true`, `0` diagnostics (`662` definitions checked, `15 ms` incremental).
- **`blood lint --json`:** `0` errors, `0` warnings, `0` advice (`10 ms`).
- **`blood test` (`11/11` passed, `0` failed):**
  - `pkg/verify` finite-state model check **Proved** `readonly_never_mutates`, `approval_tier_enforced`, `dry_run_side_effect_free`, and `idempotency_exactly_once` across all reachable states.
  - `verify.breaks` mutation check **Caught** all 4 injected security mutants (`readonly_bypass`, `approval_bypass`, `dry_run_leak`, `idempotency_double_exec`).
  - `@budget(max_heap_allocs: 0, max_buffer_copies: 0)` **Verified** zero allocations and zero buffer copies across 400 hot-path route matches.
  - `verify.property` shrinking tests **Passed** 470 randomized trials (traversal resistance, refinement bounds, token budget shaping).
  - `SimDisk` `eio_at: 2` fault injection **Verified** atomic OpenAPI snapshot preservation on mid-write I/O failure.
- **Cloudflare `workerd` E2E suite (`tests/worker.e2e.test.mjs`):** **10/10 passed** (`0` failed).
- **Unhobbling Harness Audit (`compound audit .`):** **100/100**, `0` findings, `302` always-on rule tokens.
