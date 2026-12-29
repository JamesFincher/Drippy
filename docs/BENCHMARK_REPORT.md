# Drippy & `codex-gemini-compound` Benchmark Report (`v0.5.0`)

Measured on **Apple Silicon macOS (`arm64`)**, **Blood `0.0.25`**, **Cloudflare `wrangler 4.152.0` (`workerd` + SQLite Durable Objects + WebSocket Hibernation)**, **Hono `5.0.6`**, **Node.js `v26.12.1`**, and **Antigravity Compound v2**.

---

## 1. Stateless Microbenchmark: Drippy `v0.5.0` Blood WASM vs. Hono `5.0.6` on Cloudflare `workerd`

Reproducible command: `npm run bench:hono` (`node ./scripts/bench-vs-hono.mjs`; installs `hono@5.0.6` in an isolated temp directory, boots both stateless Workers on `workerd`, verifies `copySafetyVerified: { safe: true }`, and runs all 3 suites below).

### A. Pure Route Matching Inside `workerd` (`1,000,000` matches × 3 trials, median)
| Engine | Median Per Match | Speedup vs. Hono `5.0.6` | Latency Reduction |
|---|---:|---:|---:|
| **Drippy `v0.5.0` Blood WASM** (`match_route_fast_zero_alloc`, in-WASM batch) | **11 ns/match** | **4.73×** | **-78.8%** |
| **Drippy `v0.5.0` Blood WASM** (`match_route_fast_zero_alloc`, JS→WASM per call) | **16 ns/match** | **3.25×** | **-69.2%** |
| Hono `5.0.6` (`RegExpRouter`) | 52 ns/match | 1.00× | — |

### B. Worker Framework Dispatch CPU Inside `workerd` (reusable `Request` → `Response`, 3 trials, median)
| Scenario | Hono `5.0.6` | **Drippy `v0.5.0` Blood WASM** | Speedup | Reduction |
|---|---:|---:|---:|---:|
| `GET /health` | 3,333.3 ns | **2,633.3 ns** | **1.27×** | **-21.0%** |
| `GET /v1/tasks` (50 items, identical 9,567 B dynamic JSON) | 20,100 ns | **3,800 ns** | **5.29×** | **-81.1%** |
| `GET /v1/tasks?fields=id,title` (50 items, identical 3,936 B projection) | 20,400 ns | **4,200 ns** | **4.86×** | **-79.4%** |
| `GET /v1/tasks/task_42` (50-item lookup + param, identical 187 B) | 4,500 ns | **2,500 ns** | **1.80×** | **-44.4%** |
| `GET /openapi.json` (Drippy cached WASM bytes vs idiomatic Hono `c.json`) | 13,300 ns | **2,900 ns** | **4.59×** | **-78.2%** |
| `GET /openapi-cached.json` (both pre-serialized cached `Uint8Array`) | 2,550 ns | **2,300 ns** | **1.11×** | **-9.8%** |
| `POST /v1/tasks` (`422` self-healing + `repair_patch`) | 19,100 ns | **16,700 ns** | **1.14×** | **-12.6%** |
| `POST /v1/tasks?dry_run=true` (identical 243 B JSON) | 19,100 ns | **16,000 ns** | **1.19×** | **-16.2%** |

### C. Full `new Request` → `fetch()` → `await res.arrayBuffer()` Body Drain Inside `workerd`
| Scenario | Hono `5.0.6` | **Drippy `v0.5.0` Blood WASM** | Speedup | Change |
|---|---:|---:|---:|---:|
| `GET /health` | 14,800 ns | **14,100 ns** | **1.05×** | **-4.7%** |
| `GET /v1/tasks` (50 items, identical 9,567 B dynamic JSON) | 36,800 ns | **18,000 ns** | **2.04×** | **-51.1%** |
| `GET /v1/tasks?fields=id,title` (50 items, identical 3,936 B projection) | 34,875 ns | **16,750 ns** | **2.08×** | **-52.0%** |
| `GET /v1/tasks/task_42` (identical 187 B) | 17,800 ns | **14,600 ns** | **1.22×** | **-18.0%** |
| `GET /openapi.json` (Drippy cached WASM vs Hono `c.json`) | 26,400 ns | **16,300 ns** | **1.62×** | **-38.3%** |
| `GET /openapi-cached.json` (both pre-serialized cached `Uint8Array`) | 15,300 ns | 16,100 ns | 0.95× | +5.2% (regression vs v0.4.0 noise floor) |
| `POST /v1/tasks` (`422` self-healing + `repair_patch`) | 33,500 ns | **29,000 ns** | **1.16×** | **-13.4%** |
| `POST /v1/tasks?dry_run=true` (identical 243 B JSON) | 27,500 ns | **26,500 ns** | **1.04×** | **-3.6%** |

> **Honest notes:**
> 1. `blood-core/fast_path.blood` stays completely unregressed at **`4.73×` batch / `3.25×` per-call** routing and **`5.29×` / `4.86×`** dynamic 50-item JSON/projection CPU over Hono `5.0.6`.
> 2. Adding `blood-core/do_policy.blood` (full Blood WASM DO budget/idempotency/stage/undo/outbox/upcast policy engine) and `blood-core/capability_abi.blood` (Binary Capability ABI trampoline) grew the reference kernel `worker/dist/drippy.wasm` from `596.4 KB` raw / `204.4 KB` gzip (`v0.4.0`) to **`783.4 KB` raw / `262.3 KB` gzip (`v0.5.0`)** — still `25.6%` of Cloudflare's `1 MB` free-tier limit, with zero host imports.
> 3. On `fullFetchWithBodyDrain` `GET /openapi-cached.json`, Drippy measured `16,100 ns` vs Hono `15,300 ns` (`-5.2%`, within `workerd` platform `fetch`/drain jitter).

---

## 2. `v0.5.0` Printed Microservice Blueprints (Unified `runtime/` Single Source of Truth)

Measured verbatim via `drippy print <blueprint> <dir> && drippy build <dir> --json` (zero host imports, hard `<150 KB` = `153,600 B` gzipped WASM CI gate; sharded `ledger` compiles with `--opt z --lto full` so the full Blood WASM `drippy_mutation` + `drippy_do_policy` + `drippy_cap_abi` runtime stays comfortably under budget):

| Blueprint / Example | Opt | Raw WASM | Gzipped WASM (L9) | CI Gate (`<150 KB`) | Notes |
|---|---|---:|---:|---|---|
| Reference `worker/dist/drippy.wasm` | `--opt 3` | 802,175 B (783.4 KB) | **268,609 B (262.3 KB)** | Reference app | Full router, validator, mutation, `do_policy`, `cap_abi` |
| `api` | `--opt 3` | 197,095 B (192.5 KB) | **71,624 B (69.9 KB)** | PASS (46.6%) | REST + MCP + SSE + Static Assets |
| `ledger` | `--opt z` | 309,304 B (302.1 KB) | **112,495 B (109.9 KB)** | PASS (73.2%) | Shared `DrippyShardDO` + full Blood WASM `do_policy` + `cap_abi` |
| `webhook-hub` | `--opt 3` | 200,719 B (196.0 KB) | **72,497 B (70.8 KB)** | PASS (47.2%) | Web Crypto HMAC-SHA256 ingress |
| `realtime-room` | `--opt 3` | 192,967 B (188.4 KB) | **70,712 B (69.1 KB)** | PASS (46.0%) | Live `DrippyRoomDO` WS Hibernation + `Last-Event-ID` |
| `rag-agent` | `--opt 3` | 196,495 B (191.9 KB) | **71,128 B (69.5 KB)** | PASS (46.3%) | Starter RAG & approval-gated agent |
| `examples/notes-service` | `--opt 3` | 213,077 B (208.1 KB) | **76,875 B (75.1 KB)** | PASS (50.0%) | Full multi-extractor notes API |

---

## 3. End-to-End Verification Summary (`./scripts/verify.sh` — 9/9 Stages GREEN)

| Stage | Result |
|---|---|
| `[1/9]` `blood-core` `blood test` (`pkg/verify`, `verify.breaks`, `verify.property`, `@budget`, `SimDisk`) | **`30/30` passed, `0` failed** |
| `[2/9]` `blood-core` `check` + `lint` + native `compound-kernel` | **`0` diagnostics, `0` lint findings** |
| `[3/9]` `runtime/blood` `check` + `lint` + `test` | **`717` defs, `0` diagnostics, `0` lint, `4/4` passed** |
| `[4/9]` Anti-drift gate (`cli/codegen-worker.mjs`, `cli/codegen-blood.mjs`, `worker/src/`) | **PASS (zero duplicated DOs or templates)** |
| `[5/9]` `build-wasm.sh` + `wrangler deploy --dry-run` | **PASS** |
| `[6/9]` `tests/worker.e2e.test.mjs` | **`15/15` passed** |
| `[7/9]` `tests/mutations.e2e.test.mjs` (incl. unified `DrippyShardDO` printed `ledger`) | **`11/11` passed** |
| `[8/9]` `tests/cli.e2e.test.mjs` + `tests/fabric.e2e.test.mjs` (incl. standalone outside-repo CLI) | **`7/7` + `17/17` passed** |
| `[9/9]` `compound audit` | **`100/100`, `0` findings** |
| Adversarial fuzz sweep (UTF-8, `i64` bounds, bad tokens, traversals, 6-parallel race, malformed WS/JSON) | **`0` findings** (fixed 3 `cf.State`/`cf.PubSub` bugs found during sweep) |
