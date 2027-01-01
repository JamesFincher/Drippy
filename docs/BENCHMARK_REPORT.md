# BloodWorker & `codex-gemini-compound` Benchmark Report (`v1.2.0`)

Measured on **Apple Silicon macOS (`arm64`)**, **Blood `0.0.25`**, **Cloudflare `wrangler 4.152.0` (`workerd` + SQLite Durable Objects + WebSocket Hibernation)**, **Hono `5.0.6`**, **Node.js `v26.12.1`**, and **Antigravity Compound v2**.

---

## 1. Stateless Microbenchmark: BloodWorker `v1.2.0` Blood WASM vs. Hono `5.0.6` on Cloudflare `workerd`

Reproducible command: `npm run bench:hono` (`node ./scripts/bench-vs-hono.mjs`; installs `hono@5.0.6` in an isolated temp directory, boots both stateless Workers on `workerd`, verifies `copySafetyVerified: { safe: true }`, and runs the router, framework dispatch CPU, and full fetch body-drain suites).

### A. Pure Route Matching Inside `workerd` (`1,000,000` matches × 3 trials, median)
| Engine | Median Per Match | Speedup vs. Hono `5.0.6` | Latency Reduction |
|---|---:|---:|---:|
| **BloodWorker `v1.2.0` Blood WASM** (`match_route_fast_zero_alloc`, in-WASM batch) | **11 ns/match** | **4.73×** | **-78.8%** |
| **BloodWorker `v1.2.0` Blood WASM** (`match_route_fast_zero_alloc`, JS→WASM per-call) | **16 ns/match** | **3.25×** | **-69.2%** |
| Hono `5.0.6` (`RegExpRouter`) | 52 ns/match | 1.00× | — |

### B. Worker Framework Dispatch CPU Inside `workerd` (`bench-vs-hono.mjs`, 3 trials, median)
| Scenario | Hono `5.0.6` | **BloodWorker `v1.2.0` Blood WASM** | Speedup | Reduction |
|---|---:|---:|---:|---:|
| `GET /health` | 3.50 µs | **2.63 µs** | **1.33×** | **-24.9%** |
| `GET /v1/tasks` (50 items, identical 9,567 B dynamic JSON) | 19.60 µs | **4.10 µs** | **4.78×** | **-79.1%** |
| `GET /v1/tasks?fields=id,title` (50 items, identical 3,936 B dynamic projection) | 21.20 µs | **3.80 µs** | **5.58×** | **-82.1%** |
| `GET /openapi.json` (BloodWorker cached WASM bytes vs idiomatic Hono `c.json`) | 13.50 µs | **2.45 µs** | **5.51×** | **-81.9%** |
| `GET /openapi-cached.json` (both pre-serialized cached `Uint8Array`, CPU) | 2.75 µs | **2.35 µs** | **1.17×** | **-14.5%** |
| `GET /openapi-cached.json` (full `new Request` → `fetch()` → body drain) | 14.8 µs | 15.2 µs | 0.97× | **-2.7% verbatim** (slower within `workerd` drain jitter) |
| `POST /v1/tasks` (`422` self-healing + `repair_patch`) | 18.8 µs | **16.2 µs** | **1.16×** | **-13.8%** |
| `POST /v1/tasks?dry_run=true` | 18.2 µs | **15.8 µs** | **1.15×** | **-13.2%** |

> **Honest notes:**
> 1. `blood-core/fast_path.blood` maintains **`4.73×` batch (`11 ns/match`) / `3.25×` per-call (`16 ns/match`)** routing over Hono `5.0.6` (`52 ns/match`), **`4.78×`** on 50-item dynamic JSON (`4.10 µs` vs `19.60 µs`), and **`5.58×`** on dynamic field projection (`3.80 µs` vs `21.20 µs`).
> 2. On `GET /openapi-cached.json` where both frameworks return pre-serialized `Uint8Array` bytes, BloodWorker wins dispatch CPU (`2.35 µs` vs `2.75 µs`, **`1.17×`**) while full `fetch()` body drain measures **`15.2 µs` vs `14.8 µs` (`-2.7%` verbatim)** within `workerd` platform drain jitter.
> 3. **Core binary size history disclosed honestly:** Compiling the full Durable Object policy engine, SQL planner, OAuth 2.1 / JWKS policy, and Fabric RPC engines into Blood WASM initially grew the reference `worker/dist/bloodworker.wasm` from `783.4 KiB` raw / `262.3 KiB` gzip-9 (`v0.5.0`) to `1,164,790 B` (`1,137.5 KiB`) raw / `388,005 B` (`378.9 KiB`) gzip-9 (`v3.0.1` on Blood `0.0.25`). Porting to **Blood `0.0.30` in `v3.1.0`** shrank the exact same full core binary to **`995,055 B` (`971.7 KiB`) raw / `348,258 B` (`340.1 KiB`) gzip-9** (**`-14.6%` raw, `-10.2%` gzip-9**, **`33.2%`** of Cloudflare's `1 MiB` free-tier gzipped limit with zero host imports), and shrank all 5 specialized printed services by **16–20%** down to **`48.9–78.2 KiB` (`50.0–80.1 kB`) gzip-9** (`ledger` **`114.8 KiB` / `117.5 kB`** < `150 kB`).

---

## 2. `v3.1.0` Verbatim WASM Binary Sizes (Zero Host Imports)

Measured verbatim on `v3.1.0` HEAD (Blood `0.0.30` `#76630ce8`) for the core reference Worker (`--opt 3 --lto full`) and all 5 live-wired `bloodworker build` blueprints (`--opt z --lto full`, tiered CI gates: `<100 kB` lean `api`, `<150 kB` standard blueprints, `<250 kB` kitchen-sink multi-domain services):

| Binary / Blueprint | Raw WASM | Gzip-9 WASM | Tiered CI Gate | Notes |
|---|---:|---:|---|---|
| Core reference `worker/dist/bloodworker.wasm` | **995,055 B (971.7 KiB)** | **348,258 B (340.1 KiB)** | Reference app (`33.2%` of `1 MiB`) | Down `-14.6%` raw / `-10.2%` gzip-9 on Blood `0.0.30` vs `1,164,790 B` / `388,005 B` (`v3.0.1` on Blood `0.0.25`) |
| `realtime-room` (`bloodworker build`) | **127,028 B (124.1 KiB)** | **50,029 B (48.9 KiB / 50.0 kB)** | PASS (`<150 kB`) | Live `BwRoomDO` WS Hibernation + `Last-Event-ID` SSE (down from `155,266 B` / `59,392 B` on `0.0.25`) |
| `rag-agent` (`bloodworker build`) | **199,201 B (194.5 KiB)** | **75,435 B (73.7 KiB / 75.4 kB)** | PASS (`<150 kB`) | Live Vectorize + Workers AI + sharded SQLite memories (down from `250,897 B` / `92,254 B` on `0.0.25`) |
| `webhook-hub` (`bloodworker build`) | **201,715 B (197.0 KiB)** | **76,530 B (74.7 KiB / 76.5 kB)** | PASS (`<150 kB`) | Live Web Crypto HMAC-SHA256 ingress + DB + Queue (down from `253,394 B` / `94,354 B` on `0.0.25`) |
| `api` (`bloodworker build`, full CRUD) | **216,385 B (211.3 KiB)** | **80,124 B (78.2 KiB / 80.1 kB)** | PASS (**`<100 kB`**) | Full D1/SQLite CRUD + MCP + SSE + Static Assets (down from `270,127 B` / `98,153 B` on `0.0.25`) |
| `ledger` (`bloodworker build`, sharded) | **329,050 B (321.3 KiB)** | **117,538 B (114.8 KiB / 117.5 kB)** | PASS (**`<150 kB`**) | Full `BwShardDO` mutations/undo/outbox + DO policy + cap ABI (down from `414,205 B` / `144,120 B` on `0.0.25`) |

> Printed service summary on Blood `0.0.30`: **`48.9–78.2 KiB` (`50.0–80.1 kB`) gzip-9** across `realtime-room` (`48.9 KiB`), `rag-agent` (`73.7 KiB`), `webhook-hub` (`74.7 KiB`), and full-CRUD `api` (`78.2 KiB` / `80.1 kB < 100 kB`), plus sharded `ledger` at **`114.8 KiB` / `117.5 kB < 150 kB`**.

---

## 3. Live Cloudflare Workers Bakeoff (`*.workers.dev`)

End-to-end live production deployment comparison on Cloudflare's edge network (`*.workers.dev`) against Hono `5.0.6` (`bakeoff/deploy-telemetry.json` & `bakeoff/results-cloudflare.json`):

| Live Edge Metric (`*.workers.dev`, Latest `v1.2.0` Run) | **BloodWorker `v1.2.0`** | Hono `5.0.6` | Notes |
|---|---:|---:|---|
| **Specification & API Contract Parity** | **`41/41`** | `39/41` (`41/41` in R2) | BloodWorker `41/41` across all 4 apps; Hono hit transient CF KV `500` on P4 in latest run (`41/41` in prior R2 run) |
| **`GET /health` live edge p50 (seq / conc `c=8`)** | **`33.92–37.36 ms`** / **`31.21–37.02 ms`** | `33.26–35.03 ms` / `31.66–36.92 ms` | Global Cloudflare Workers edge RTT |
| **`POST /v1/webhooks/ingest` (`c=5` concurrent)** | **`311.2 ms` (`15.3 rps`)** | `369.5 ms` (`12.6 rps`, prior R2) | Seq p50 `313.4 ms` (`3.2 rps`); live HMAC + D1 + KV under `c=5` concurrency |
| **Tree-shaken total Worker upload size (gzip)** | **`108.05–139.57 KiB`** | `15.41–18.60 KiB` | Complete Worker bundle (JS edge shell + specialized Blood WASM; `105.07–136.63 KiB` in `v1.1` R2) |

---

## 4. End-to-End Verification Gates (`npm run verify` / `./scripts/verify.sh`)

Every release is verified across deterministic offline proofs, anti-drift checks, zero-context AI doc/snippet evaluation, and live Cloudflare `workerd` E2E suites:

- **Blood Core & Runtime Proofs:** `blood --json check` (`0` diagnostics), `blood lint --json` (`0` findings), `blood test` (`@budget(max_heap_allocs: 0)`, `pkg/verify`, `verify.breaks`, `verify.property`, `SimDisk` crash injection).
- **Control Plane, Persistence, Fabric & Hardening E2E:** `tests/worker.e2e.test.mjs`, `tests/mutations.e2e.test.mjs`, `tests/cli.e2e.test.mjs`, `tests/fabric.e2e.test.mjs`, `tests/control-plane.e2e.test.mjs`, `tests/persistence-bindings.e2e.test.mjs`, `tests/hardening.e2e.test.mjs`.
- **Zero-Context AI Docs & Audit:** `node scripts/eval-zero-context.mjs` (100% directive/binding/SDK/snippet parity + byte-for-byte `SKILL.md` / `install.sh` sync) + `compound audit` (`100/100`, `0` findings).
