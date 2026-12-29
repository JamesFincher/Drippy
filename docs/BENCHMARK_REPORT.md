# Drippy & `codex-gemini-compound` Benchmark Report (`v0.4.0`)

Measured on **Apple Silicon macOS (`arm64`)**, **Blood `0.0.25`**, **Cloudflare `wrangler 4.152.0` (`workerd` + SQLite Durable Objects)**, **Hono `5.0.6`**, **Node.js `v26.12.1`**, and **OpenAI `codex-cli 0.164.0`**.

---

## 1. Stateless Microbenchmark: Drippy `v0.4.0` Blood WASM vs. Hono `5.0.6` on Cloudflare `workerd`

Reproducible command: `node ./scripts/bench-vs-hono.mjs` (installs `hono@5.0.6` in an isolated temp directory, boots both stateless Workers on `workerd`, verifies `new Response(subarray)` copy safety, and runs all 3 suites below).

Apples-to-apples **stateless** Cloudflare Workers isolate comparison (identical 11 routes, identical 50-task dataset, identical OpenAPI 3.1 schemas, identical validation rules — isolating pure framework + WASM CPU without Durable Object RPC or auth). See Section 3 for the full **production Durable Object + Web Crypto Auth** HTTP comparison.

### A. Pure Route Matching Inside `workerd` (`1,000,000` matches × 3 trials, median)
| Engine | Median Per Match | Speedup vs. Hono `5.0.6` | Latency Reduction |
|---|---:|---:|---:|
| **Drippy `v0.4.0` Blood WASM** (`match_route_fast_zero_alloc`, in-WASM batch) | **10.0 ns/match** | **5.10×** | **-80.4%** |
| **Drippy `v0.4.0` Blood WASM** (`match_route_fast_zero_alloc`, JS→WASM per call) | **16.0 ns/match** | **3.19×** | **-68.6%** |
| Hono `5.0.6` (`RegExpRouter`) | 51.0 ns/match | 1.00× | — |
| Drippy `v0.1.0` Blood WASM (linear scan, legacy baseline) | 100.0–120.0 ns/match | 0.43–0.51× | — |

### B. Worker Framework Dispatch CPU Inside `workerd` (reusable `Request` → `Response`, 3 trials, median)
| Scenario | Hono `5.0.6` | **Drippy `v0.4.0` Blood WASM** | Speedup | Latency Reduction |
|---|---:|---:|---:|---:|
| `GET /v1/tasks` (50 items, exact identical 9,567 B dynamic JSON) | 20,300 ns (20.30 µs) | **4,000 ns (4.00 µs)** | **5.08×** | **-80.3%** |
| `GET /v1/tasks?fields=id,title` (50 items, exact identical 3,936 B projection) | 20,200 ns (20.20 µs) | **4,000 ns (4.00 µs)** | **5.05×** | **-80.2%** |
| `GET /openapi.json` (Drippy cached WASM bytes vs idiomatic Hono `c.json`) | 13,600 ns (13.60 µs) | **2,400 ns (2.40 µs)** | **5.67×** | **-82.4%** |
| `GET /openapi-cached.json` (both pre-serialized cached `Uint8Array`) | 2,200 ns (2.20 µs) | 2,350 ns (2.35 µs) | 0.94× | +6.8% (within noise) |
| `GET /v1/tasks/task_42` (50-item lookup + param, exact identical 187 B) | 4,533 ns (4.53 µs) | **2,800 ns (2.80 µs)** | **1.62×** | **-38.2%** |
| `GET /health` (276 B Drippy vs 243 B Hono) | 3,233 ns (3.23 µs) | **2,600 ns (2.60 µs)** | **1.24×** | **-19.6%** |
| `POST /v1/tasks` (`422` self-healing: 1,351 B Drippy vs 588 B Hono) | 18,800 ns (18.80 µs) | **16,600 ns (16.60 µs)** | **1.13×** | **-11.7%** |
| `POST /v1/tasks?dry_run=true` (exact identical 243 B JSON) | 18,000 ns (18.00 µs) | **16,200 ns (16.20 µs)** | **1.11×** | **-10.0%** |

### C. Full `new Request` → `fetch()` → `await res.arrayBuffer()` Body Drain Inside `workerd`
| Scenario | Hono `5.0.6` | **Drippy `v0.4.0` Blood WASM** | Speedup | Latency Reduction |
|---|---:|---:|---:|---:|
| `GET /v1/tasks` (50 items, identical 9,567 B) | 36,400 ns (36.40 µs) | **17,600 ns (17.60 µs)** | **2.07×** | **-51.6%** |
| `GET /v1/tasks?fields=id,title` (50 items, identical 3,936 B) | 35,625 ns (35.63 µs) | **18,250 ns (18.25 µs)** | **1.95×** | **-48.8%** |
| `GET /openapi.json` (Drippy cached WASM vs Hono `c.json`) | 27,000 ns (27.00 µs) | **16,000 ns (16.00 µs)** | **1.69×** | **-40.7%** |
| `GET /openapi-cached.json` (both pre-serialized cached `Uint8Array`) | 15,400 ns (15.40 µs) | 15,700 ns (15.70 µs) | 0.98× | +1.9% (within noise) |
| `GET /v1/tasks/task_42` (identical 187 B) | 18,200 ns (18.20 µs) | **13,900 ns (13.90 µs)** | **1.31×** | **-23.6%** |
| `POST /v1/tasks?dry_run=true` (identical 243 B) | 32,000 ns (32.00 µs) | **26,625 ns (26.63 µs)** | **1.20×** | **-16.8%** |
| `POST /v1/tasks` (`422` self-healing: 1,351 B vs 588 B) | 31,000 ns (31.00 µs) | **27,125 ns (27.13 µs)** | **1.14×** | **-12.5%** |
| `GET /health` (276 B vs 243 B) | 15,300 ns (15.30 µs) | **13,700 ns (13.70 µs)** | **1.12×** | **-10.5%** |

> **Honest measurement notes:**
> 1. **Zero regression from `v0.3.0` → `v0.4.0`:** Core routing (`10 ns` batch / `16 ns` JS→WASM) and dynamic 50-item JSON/projection (`4.00 µs`, **5.05×–5.08×** faster than Hono `5.0.6`) remain completely unregressed while adding the Verified Mutation Engine (`blood-core/mutation.blood`), Blood WASM shard router/authz/validator (`drippy_shard_route_check`), sharded SQLite DOs (`DrippyShardDO`), Write-Ahead Alarm outbox delivery, and real sharded `ledger` blueprint.
> 2. **Core WASM binary growth:** Adding `blood-core/mutation.blood` (8 delta ops, `simulate`/`stage`/`commit`/`undo`, RFC 6902 `rebase_patch`, monotonic entity tombstones + ABA-proof undo guards across entity & set ops, commutative CRDT logic, and `drippy_shard_route_check`) grew `worker/dist/drippy.wasm` from `368.3 KB` raw / `127.3 KB` gzip (`v0.3.0`) to **`596.4 KB` raw / `204.4 KB` gzip (`v0.4.0`)** — still `20.0%` of Cloudflare's `1 MB` free-tier limit, with zero host imports.
> 3. **Why `POST` deltas look smaller than `GET`:** `new Request(..., { method: "POST", body })` + `await request.arrayBuffer()` + `await response.arrayBuffer()` in `workerd` C++ adds ~`14–22 µs` of fixed platform overhead to **both** frameworks, dominating total wall time on tiny 60-byte POST bodies. Drippy's Blood WASM scanner/validator itself takes `107.4 ns` natively (producing a 2.3× richer `1,351 B` `repair_patch` response than Hono's `588 B` stub).

---

## 2. `v0.4.0` Printed Microservice Blueprints (BloodSpec Compiler)

Measured via `drippy print <blueprint> <dir> && drippy verify <dir>` (`--opt 3 --lto full`, zero host imports, hard `<150 KB` gzipped WASM CI gate; `ledger` emits live sharded SQLite DO mutation routes & outbox):

| Blueprint | Routes | Raw WASM | Gzipped WASM (L9) | CI Gate (`<150 KB`) | `blood check` / `lint` | `blood test` (`@budget` + `pkg/verify` + 3 mutants) |
|---|---:|---:|---:|---|---|---|
| `api` | 4 | 183.7 KB | **66.8 KB** | PASS (44.5%) | `0` / `0` | `3/3` passed |
| `ledger` (sharded `@drippy.mutation` `v0.4.0`) | 4 | **201.1 KB** | **72.7 KB** | PASS (48.4%) | `0` / `0` | `3/3` passed |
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
| Core reference `worker/dist/drippy.wasm` (`v0.4.0`, `--opt 3 --lto full`, zero imports) | 610,709 B (596.4 KB) | **209,334 B (204.4 KB)** | 20.0% |
| Printed sharded `ledger` `.drippy/billing-ledger/drippy.wasm` (`v0.4.0`) | 205,933 B (201.1 KB) | **74,417 B (72.7 KB)** | 7.1% |
| Other printed blueprints (`api`, `webhook-hub`, `realtime-room`, `rag-agent`) | 178.5–187.7 KB | **65.2–68.1 KB** | 6.4–6.7% |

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

## 5. Formal Verification & Deterministic Quality Gates (`v0.4.0`)

- **Core `blood-core/`:** `blood --json check` (`ok: true`, `0` diagnostics), `blood lint --json` (`0` findings), `blood test` (**27/27 passed**, including `pkg/verify` finite-state proofs for `outbox_atomicity`, `stage_lease_safety`, `compensate_roundtrip`, `verify.breaks` mutants, 200-trial `verify.property` `commutative_delta_convergence`, monotonic entity tombstones defeating both entity & set-op ABA undo cycles, `check_shard_route` Blood WASM router/authz/validation tests, `@budget(max_heap_allocs: 0, max_buffer_copies: 0)`, and `SimDisk` `eio_at: 2` atomic state+outbox crash injection).
- **Core Worker E2E (`tests/worker.e2e.test.mjs`):** **15/15 passed**, including hosted AI-agent website routes (`/`, `/llms.txt`, `/llms-full.txt`, `/guide/blood`, `/guide/spec?format=json`, `/install.sh`, `/skill.md`, `/.well-known/agent.json`), Durable Object restart persistence, HMAC approval binding, and MCP JSON-RPC 2.0 compliance.
- **Mutations & Sharded SQLite DO E2E (`tests/mutations.e2e.test.mjs`):** **11/11 passed**, covering zero-trust shard auth (`401`/`403`) + multi-shard isolation (`acme` vs `beta`), `simulate` read-only preview + monotonic `dry_run=true` override + `stage_ttl_ms`/`Idempotency-Key` validation, `stage -> commit` HMAC `commit_token` + cross-shard URL rejection + conflict locking + approval gating + atomic outbox, `stage -> abort`, `410 STAGE_LEASE_EXPIRED` tombstones after DO `alarm()` cleanup, compensating `undo` + `409 ALREADY_UNDONE` + `409 UNDO_CONFLICT`, causal `If-Match` strict validation (`400`/`409`) + self-healing `409 VERSION_CONFLICT` RFC 6902 `rebase_patch` + stale entity-undo & both ABA delete+recreate `409 UNDO_CONFLICT` cycles, 10-req concurrent commutative burst + bounded floor `409`, `local_sink_stub` idempotent outbox drain + restart survival, live printed `drippy print ledger` on `workerd` (`72.7 KB` gzipped WASM, honest `local_stub` status), and external `DRIPPY_OUTBOX_WEBHOOK_URL` HMAC-signed delivery with HTTP `500` retry/backoff, `2xx` ack, and mid-flight `in_flight` claim crash recovery across `workerd` restart.
- **BloodSpec CLI & Printed Service E2E (`tests/cli.e2e.test.mjs`):** **7/7 passed**, covering `drippy guide`, `install.sh --local --install-skill`, negative BloodSpec parser security checks, all 5 verified blueprints (`<150 KB` gzipped WASM, `0` check/lint findings), deterministic SQL migrations + SQLite DO config + TS/Python SDK generation, live Cloudflare `workerd` E2E on printed `examples/notes-service`, and Codex safety regressions.
- **Unhobbling Harness Audit (`compound audit .`):** **100/100**, `0` findings across `AGENTS.md` and `skills/drippy/SKILL.md`.
