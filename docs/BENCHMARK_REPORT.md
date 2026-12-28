# Drippy & `codex-gemini-compound` Benchmark Report

Measured on **Apple Silicon macOS (`arm64`)**, **Blood `0.0.25`**, **Cloudflare `wrangler 4.152.0` (`workerd` + SQLite Durable Objects)**, **Node.js `v26.12.1`**, and **OpenAI `codex-cli 0.164.0`**.

---

## 1. Blood WASM vs. Pure-JS Cloudflare Worker (`workerd`)

Command: `node ./scripts/bench-workerd.mjs` (30 warmup + 300 measured HTTP requests per scenario, every sample asserted for exact HTTP status + JSON body semantics; plus 5 trials × 50,000 iterations of in-isolate route matching).

### Binary Footprint
| Artifact | Raw Bytes | Gzipped Bytes (Level 9) | Cloudflare Free Tier (1 MB) |
|---|---:|---:|---:|
| `worker/dist/drippy.wasm` (`--opt 3`, zero host imports) | 370,233 B (361.6 KB) | **121,530 B (118.7 KB)** | 11.6% |

### In-Isolate Hot-Path Route Matching (`/_bench/router`, 50,000 matches × 5 trials)
| Engine | Median Total (µs) | Per Match (ns) | Speedup |
|---|---:|---:|---:|
| **Drippy Blood v0.0.25 WASM** (`match_route_code_zero_alloc`) | **6,000 µs** | **120.0 ns** | **8.83×** |
| Pure-JS Worker Baseline (`matchRouteCodeJs`) | 53,000 µs | 1,060.0 ns | 1.00× |

### End-to-End Local HTTP on Cloudflare `workerd` (300 status-verified requests/scenario)
| Scenario | Drippy WASM + Durable Object p50 / p95 / p99 (ms) | WASM + DO RPS | Stateless JS Baseline p50 / p95 / p99 (ms) | JS RPS | Verified Status |
|---|---|---:|---|---:|---:|
| `GET /health` | 2.924 / 4.112 / 7.668 | 317 | 1.765 / 2.651 / 3.288 | 540 | `200` |
| `GET /v1/tasks?fields=id,title` | 2.562 / 3.998 / 4.447 | 361 | 1.540 / 2.455 / 3.694 | 598 | `200` |
| `POST /v1/tasks` (`422` self-healing + `repair_patch`) | 2.688 / 4.453 / 5.697 | 339 | 1.762 / 2.644 / 3.748 | 529 | `422` |
| `POST /v1/tasks?dry_run=true` | 3.018 / 4.500 / 6.412 | 320 | 1.837 / 2.763 / 4.792 | 504 | `200` |

> **Honest measurement notes:**
> 1. Before introducing Cloudflare Durable Objects (`DrippyLedgerDO`), the stateless in-isolate Blood WASM Worker ran at `1.62–1.81 ms` p50 (matching or beating JS on `POST ?dry_run=true` at `1.705 ms` vs `1.797 ms`). Adding single-writer Durable Object RPC + SQLite-backed atomic persistence adds ~`1.0 ms` per request over the stateless JS baseline in exchange for restart-safe durability and atomic idempotency.
> 2. Pure read-only discovery endpoints (`/openapi.json`, `/llms.txt`, `/.well-known/agent.json`) can bypass the Durable Object in a future optimization (`v0.2.0`) and use binary `bind.Pack` framing to cut both DO hops and JSON boundary serialization overhead.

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

- **`blood --json check`:** `ok: true`, `0` diagnostics (`674` definitions checked, `14 ms` incremental).
- **`blood lint --json`:** `0` errors, `0` warnings, `0` advice (`10 ms`).
- **`blood test` (`15/15` passed, `0` failed):**
  - `pkg/verify` finite-state model check **Proved** `readonly_never_mutates`, `approval_tier_enforced`, `dry_run_side_effect_free`, and `idempotency_exactly_once` across all reachable states.
  - `verify.breaks` mutation check **Caught** all 4 injected security mutants (`readonly_bypass`, `approval_bypass`, `dry_run_leak`, `idempotency_double_exec`).
  - `@budget(max_heap_allocs: 0, max_buffer_copies: 0)` **Verified** zero heap allocations and zero buffer copies across 400 hot-path route matches.
  - `verify.property` shrinking tests **Passed** 470 randomized trials.
  - `SimDisk` `eio_at: 2` fault injection **Verified** atomic OpenAPI snapshot preservation on mid-write I/O failure.
  - Adversarial tests **Verified** monotonic nested MCP `dry_run`, principal/path/payload-scoped idempotency `409 Conflict` & cross-principal isolation, RFC 8259 control-byte JSON escaping (`U+0000..=U+001F`), MCP `202` empty notification handling + `Cache-Control: no-store`, and lost-response idempotency replay at `remaining_budget == 0`.
- **Cloudflare `workerd` E2E suite (`tests/worker.e2e.test.mjs`):** **12/12 passed** (`0` failed), including budget window replenishment, per-IP anonymous isolation, fail-closed `wrangler.toml` default, and full `wrangler dev` restart verifying Durable Object persistence.
- **Unhobbling Harness Audit (`compound audit .`):** **100/100**, `0` findings.

---

## 4. `codex-gemini-compound` Benchmark (Dual-Agent Value Proven)

| Compound Capability Exercised | Real Measured Outcome |
|---|---|
| `compound_status` (MCP) | Confirmed shared `/Users/james/.gemini/config/compound-data` ledger across Antigravity, Codex, CLI, and Studio |
| `blood_verify` (MCP) | Verified `15/15` Blood tests, `0` check diagnostics, `0` lint findings, and native kernel binary JSON report |
| `audit_harness` (MCP) | Confirmed `100/100` Unhobbling score (`0` findings, lean `AGENTS.md`) |
| `propose_upgrade` (MCP) | Promoted SHA-256 snapshotted `AGENTS.md` WASM memory ABI rule (`upg_20261228230522_890ca1`, baseline `100/100` -> candidate `100/100`, `./scripts/verify-fast.sh` pass in `360 ms`) |
| `cross_review` Pass 1 (Gemini → OpenAI Codex) | **Caught 7 real bugs (`4 high, 3 medium`)** that passed initial `11/11` Blood + `10/10` E2E tests (`fail`, `1/10`, 47.1s): caller-spoofed auth/scope/budget/approval, nested MCP `dry_run=false` bypass, isolate-local storage vs Durable Objects, unscoped idempotency replays, unescaped control bytes, non-standard MCP `params.arguments` + numeric `id`, and unverified benchmark samples |
| `cross_review` Pass 2 (Gemini → OpenAI Codex) | Confirmed all 7 Pass-1 fixes and **caught 5 deeper production issues (`2 high, 3 medium`)** (`needs_fixes`, `2.7/10`, 42.7s): fail-open `DRIPPY_DEV_MODE="true"` default in `wrangler.toml`, shared non-replenishing anonymous budget, MCP notification handling (`202`), `Cache-Control: no-store` on MCP, and replay-before-budget at exhausted boundary |
| Final Hardening + `cross_review` Pass 3 & `independent-judge` | Fixed all 5 Pass-2 issues (`15/15` Blood tests, `12/12` `workerd` E2E tests), verified end-to-end with final Codex `cross_review` and read-only `independent-judge` |
| `record_story` & `blind_grade` (MCP) | Logged measured session story + blind AI calibration grades into Compound Studio (`http://127.0.0.1:4173`) |
