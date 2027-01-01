# BloodWorker 3.2.2 — Canonical Specification (`bloodworker.dev`)

> **Status:** Active Production Release (`v3.2.2`) · **Blood Toolchain:** `0.0.30` · **Domain:** `https://bloodworker.dev` · **Repository:** `https://github.com/JamesFincher/bloodworker`
>
> **Supersedes:** [BloodWorker-2.2-Verified-Fabric-Draft-3.md](BloodWorker-2.2-Verified-Fabric-Draft-3.md) (retained as historical design archive). For upgrades from `v2.x`, see [MIGRATION-v3.0.md](../MIGRATION-v3.0.md).

---

## 1. Executive Architecture

BloodWorker compiles single-file **Blood `0.0.30`** service definitions (`service.blood`) and multi-service **Verified Fabric** topologies (`fabric.blood`) into **zero-import WebAssembly (`wasm32-unknown-unknown`)** backed by a thin **Cloudflare Workers** edge shell (`worker/src/`, `runtime/worker/`).

1. **Zero-Import Blood WASM Core (`blood-core/`, `runtime/blood/`)**:
   - Routing (`match_pattern_zero_alloc` under `@budget(max_heap_allocs: 0, max_buffer_copies: 0)`), FastAPI-style input validation, self-healing `422` repair synthesis, capability/safety-tier policy (`bw_service_policy`, `bw_fabric_policy`, `bw_http_guard`, `bw_oauth_policy`, `bw_rpc_policy`), OpenAPI 3.1, `/llms.txt`, `/.well-known/agent.json`, MCP manifest emission, and token-budget shaping live in compiled Blood WASM.
   - Core reference binary (`worker/dist/bloodworker.wasm`): **`998,284 B` (`974.9 KiB`) raw / `346,232 B` (`338.1 KiB`) gzip-9** on Blood `0.0.30` (`0` host imports, `33.0%` of `1 MiB` — down `-14.3%` raw / `-10.8%` gzip-9 vs Blood `0.0.25`).
   - Specialized printed services (`bloodworker build --opt z --lto full` on Blood `0.0.30`): **`48.9–78.9 KiB` (`50.1–80.8 kB`) gzip-9** (`realtime-room` `50.1 kB`, `rag-agent` `76.2 kB`, `webhook-hub` `76.8 kB`, `api` `80.8 kB < 100 kB`) and sharded `ledger` at **`114.8 KiB` (`117.6 kB < 150 kB`)**.
2. **Thin Cloudflare Edge Shell (`worker/src/`, `runtime/worker/`)**:
   - All cryptography (RS256/ES256 Clerk/OIDC JWKS, OAuth 2.1 PKCE Remote MCP, HMAC-SHA256 `X-Approval-Token` `v2`, webhook signatures, realtime tickets) and TLS stay strictly in Cloudflare **Web Crypto** / Node OpenSSL — never pre-alpha Blood `std.crypto` or `pkg/tls`.
   - Durable transactional state executes in SQLite-backed Cloudflare Durable Objects (`BwServiceDO`, `BwShardDO`, `BwStateDO`, `BwRoomDO`, `BwLedgerDO`).

---

## 2. Canonical v3.0.0 Surface (Hard-Cut Zero-Legacy Contract)

`v3.0.0` removes all pre-3.0 legacy aliases and establishes one uniform vocabulary across compiler, runtime, CLI, MCP, headers, and docs:

| Surface | Canonical `v3.0.0` Contract |
|---|---|
| **Directives** | `// @bloodworker.*` / `/// @bloodworker.*` and short aliases `// @bw.*` / `/// @bw.*` |
| **Blood SDK Types & Helpers** | `BwCtx`, `BwResp`, `BwEffect`, `BwTenant`, `BwKv`, `BwR2Put`, `BwImageTransform`, `BwRpcCall`, `BwJsonObj`, `bw_json`, `bw_json_obj`, `bw_obj_*`, `bw_error`, `bw_await`, `bw_await_all`, `bw_db_*`, `bw_sql_*`, `bw_state_*`, `bw_kv_*`, `bw_r2_*` (incl. SigV4 `bw_r2_presign_get`/`put`, `bw_r2_get_range`, `bw_r2_list`, `bw_r2_delete_many`/`prefix`), `bw_workflow_*`, `bw_images_*`, `bw_analytics_write`, `bw_pubsub_*`, `bw_rpc_*`, `bw_row_*` |
| **WASM Exports** | `bw_handle`, `bw_cap_step`, `bw_service_policy`, `bw_fabric_policy`, `bw_http_guard`, `bw_oauth_policy`, `bw_rpc_policy`, `bw_docs_html`, `blood_alloc`, `blood_free` |
| **Durable Object Classes & Bindings** | `BwServiceDO` (`BW_SERVICE`), `BwShardDO` (`BW_SHARD`), `BwStateDO` (`BW_STATE`), `BwRoomDO` (`BW_ROOM`), `BwLedgerDO` (`BW_LEDGER`) |
| **Internal Runtime SQLite Tables** | Reserved `bw_*` / `_bw_*` namespace (`bw_budgets`, `bw_idempotency`, `bw_used_nonces`, `bw_dev_vectors`, `bw_effect_journal`, `bw_outbox`, `bw_workflow_instances`, `bw_workflow_attempts`, `bw_workflow_reviews`) |
| **HTTP Headers** | `X-BloodWorker-Engine`, `X-BloodWorker-Route`, `X-BloodWorker-Dry-Run`, `X-BloodWorker-Simulate`, `X-BloodWorker-Truncated`, `X-BloodWorker-Rpc-*` (trusted `x-bloodworker-*` ingress headers stripped unconditionally on external requests) |
| **Environment Variables** | `BLOODWORKER_API_KEYS`, `BLOODWORKER_APPROVAL_SECRET`, `BLOODWORKER_SESSION_SECRET`, `BLOODWORKER_SESSION_PASSCODE`, `BLOODWORKER_SESSION_SCOPE`, `BLOODWORKER_DEV_MODE`, `BLOODWORKER_EDGE_READ_FAST_PATH`, `BLOODWORKER_BUILD_CACHE_DIR` |
| **Workspace Directories** | `.bw/` (generated build, evidence, and deploy-state artifacts) · `.bloodworker/design.lock` (tracked Ed25519-signed design authority lock) |
| **CLI Binaries** | `bloodworker` (alias `bw`) |
| **MCP Control Plane (`bloodworker mcp`)** | 14 `bloodworker.*` tools, 3 `bloodworker.*` prompts, and `bloodworker://` resources (`bloodworker://llms-full`, `bloodworker://spec`, `bloodworker://skill`, `bloodworker://guide/<topic>`) |

---

## 3. Single-File BloodSpec & Multi-Service Verified Fabric

### 3.1 Single-File `service.blood`
Every `service.blood` file is 100% valid Blood `0.0.30`. Top-of-file `// @bloodworker.*` (or `// @bw.*`) directives declare `service`, `middleware`, `table` (`scope="global|shard|do"`), `binding` (`sql`/`d1`, `blob`/`r2`, `postgres`/`hyperdrive`, `vector`/`vectorize`, `kv`, `queue`, `ai`, `email` — with explicit prod resource pinning via `bucket="..."`, `database="..."`, `namespace="..."`, `queue="..."`, `index="..."`, `resource_name="..."`, `id="..."`), `redact` (`fields="..."` Blood WASM response redaction), `auth`, `mcp`, `state`, `pubsub`, `shard`, `upcast`, `domain`, `waf`, `guard`, `access`, `ai_security`, `secret`, `design_ref`, and `use`. Route `/// @bloodworker.*` doc directives declare `route`, `extract` (including Blood WASM `path:<name> pattern="slug|uuid|alnum|int|safe_key"` enforcement), `validate`, `example`, `returns`, `redact`, `needs`, `cache`, `mutation`, and `deprecated`. First-class browser cookie auth (`/_auth/session`, `bws1.` CSRF-protected cookie), R2 byte-range streaming (`251u8` `Range` `206`/`416` + path-traversal rejection), optional `ext/jobs.ts` (`streamHttpToR2`, `registerBackgroundJob`, `dispatchBackgroundJob`), and `--adopt-existing-migrations` on `deploy` are built in.

### 3.2 Multi-Service Verified Fabric (`fabric.blood`)
Multi-Worker workspaces declare `@bloodworker.fabric`, `@bloodworker.service_ref`, `@bloodworker.edge`, `@bloodworker.workflow`, `@bloodworker.transition`, and `@bloodworker.obligation`:

- **Closed Outcome Discriminants**: Every remote `@bloodworker.transition` MUST map `unknown:<next_state>` and match callee closed `@bloodworker.returns` discriminants (`outcome="ok|denied"`, `outcome:enum(ok|denied)`, or repeated `outcome="ok"` lines). Unrecognized 2xx payloads or transport timeouts coerce fail-closed to `unknown` inside `BwServiceDO`.
- **Upfront Build-Time Checking**: `bloodworker build` and `bloodworker plan --fabric` validate SQLite schemas, reserved `bw_*` / `_bw_*` table blocks, single-quoted table identifiers (`nm ::= STRING`), runtime DDL, RPC bare-path action syntax (`bw_rpc_mutate`/`bw_rpc_query`), and wildcard RPC edge scope tiers (`mutating`/`standard`/`write`) **before** WASM compilation or runtime execution.
- **Self-Serve Design Authority & Release Signing**: `bloodworker design lock [dir]` signs `.bloodworker/design.lock` with an out-of-workspace Ed25519 key (`~/.bloodworker/authority/<name>` or `--authority-dir`), and `bloodworker authority init` prints `BLOODWORKER_DESIGN_PUBLIC_KEY` and `BLOODWORKER_RELEASE_PUBLIC_KEY` exports for `bloodworker release check --target prod --simulate-prod`.
- **Durable Pre-Dispatch Workflow Accounting**: Attempt counters persist atomically in `bw_workflow_instances` / `bw_workflow_attempts` / `bw_workflow_reviews` before remote RPC dispatch, with single-flight locking, state-aware transition disambiguation across shared callee routes, chronological deferred-sync replay before post-RPC SQLite updates, and crash-recovery finalization.
- **Dual Formal + Live Verification**: `bloodworker verify --fabric --profile verified --strict --e2e --mutations` executes synchronized generated Blood `pkg/verify` + `verify.breaks` proofs, a deterministic BFS fault-schedule explorer, real `workerd` multi-Worker RPC mesh & crash/timeout/lost-reply replay, workflow mutation suites, and signed candidate inventories (hashing both `@bloodworker.design_ref` and `@bw.design_ref` targets).
- **Zero-Rebuild Promotion**: `bloodworker release check --run <RUN_ID> --target prod` verifies Ed25519 signatures, `<= 24h` expiry, and candidate inventory drift before `bloodworker deploy --fabric --env prod --verified-run <RUN_ID>` promotes exact verified bytes (`buildCalls === 0`).

---

## 4. Security, Isolation & Durability Invariants

1. **Reserved System Table & SQLite `nm ::= STRING` Isolation**:
   - The `bw_*` and `_bw_*` table prefixes are reserved in `cli/parser.mjs` (`parseTableDirective`), `cli/sql-verify.mjs`, `runtime/blood/bw_service_policy.blood` (WASM), and `runtime/worker/service-sql-driver.ts`.
   - All three SQL validators reject single-quoted SQLite table identifiers (`FROM '...'`, `FROM a, '...'`, `JOIN '...'`, `INTO '...'`, `UPDATE [OR ...] '...'`, `TABLE [IF [NOT] EXISTS] '...'`, `schema.'...'`) so SQLite's `nm ::= STRING` grammar cannot bypass reserved table blocking or tenant-table `WHERE` scoping.
   - Runtime `sql_exec` / `sql_batch` unconditionally forbid DDL/admin statements (`DROP`, `ALTER`, `CREATE`, `PRAGMA`, `ATTACH`, `DETACH`, `VACUUM`, `REINDEX`).
2. **Production Rate-Budget Enforcement**:
   - In production, `canUseEdgeReadFastPath` is disabled by default for rate-budgeted routes (`cost > 0`) unless explicitly opted in via `BLOODWORKER_EDGE_READ_FAST_PATH="true"`; `PERF-01` stateless fast-path executes only for `GET|HEAD /health` or `cost === 0` pure reads. All `cost > 0` routes serialize budgets transactionally inside SQLite Durable Objects.
3. **Bounded Durable Object Storage**:
   - `BwLedgerDO.pruneExpiredBucketsSync` deletes expired buckets across all principals (`DELETE FROM ledger_budgets WHERE reset_at <= ?`) and enforces `MAX_BUDGET_PRINCIPALS = 4096`.
   - `BwServiceDO` prunes expired `'committed'` `bw_effect_journal` rows (4096-row cap), expired terminal non-recovery `bw_workflow_instances` + matching `bw_workflow_attempts` (4096-row cap per workflow), and historical `bw_workflow_reviews` (7-day TTL + 4096-row cap) in both `alarm()` and workflow transition transactions while never deleting active or recovery-state instances.
4. **Atomic Local Checkpoints**:
   - `.bloodworker/design.lock`, `release-manifest.json`, evidence stores, and `.bw/deploy-state.<env>.json` write via temp-file + `fs.fsyncSync` + atomic `fs.renameSync`.
5. **Fail-Closed Auth & Memory Discipline**:
   - Production defaults to `BLOODWORKER_DEV_MODE="false"`. Debug/benchmark endpoints are gated behind explicit dev-only flags. WASM bridges preserve exact `blood_alloc` sizes on `blood_free` and re-acquire `Uint8Array(memory.buffer)` views after every potentially growing call.

---

## 5. Two-Tier `BW-FAST` Verification Architecture

BloodWorker ships two deterministic verification tiers with zero loosened assertions:

| Tier | Command | Measured Wall-Clock | Mechanism & Coverage |
|---|---|---:|---|
| **Tier 1 (Inner Loop)** | `npm run verify:fast` | **`~2.1s`** (`0` daemons) | Parallel Blood workspace (`test` 61/61 + `check` + `lint`), formal models (`regression`, `v21-do`), Max-Strict `tsc` + `checkJs`, ABI parity, floating-promises, package boundaries, zero-context eval, zero-legacy-brand grep, `compound audit .`, and direct V8 zero-import WASM smoke. |
| **Tier 2 (Full Release Gate)** | `npm run verify:release` | **`~3m 24s`–`5m 30s`** (`leakedDaemons: 0`) | Deliberate failure-propagation probe + Stage 1 (`scripts/verify.sh` static + Blood + WASM + default & `--env prod` Wrangler dry-run + `pkg/verify` models) + Stage 2 (`workers=5` LPT wave across `40` parallel tasks / `52` total steps covering unit, Miniflare v5 programmatic `workerd` E2E, live-mutant `ALLOC-01..06`, `npm pack`, and `T01–T14` acceptance suites) with toolchain-hashed content-addressed WASM/proof cache and POSIX process-group daemon-leak guard. |

---

## 6. How Specs & Documentation Are Shared (Single-Source Architecture)

Every documentation and specification channel is generated from one authoritative source (`cli/guides.mjs` + `blood-core/ai_native.blood` + `docs/`) so humans, IDEs, CLIs, and autonomous AI agents never read drifted versions:

| Channel | Endpoint / Command / URI | Format & Discovery |
|---|---|---|
| **Live Edge Website** | `https://bloodworker.dev/` | Interactive HTML workbench + manual inspector; **`Accept: text/markdown`** on `/` returns complete Markdown directly (`Vary: Accept, Host`); emits RFC 8288 **`Link`** headers pointing to `/llms.txt`, `/llms-full.txt`, `/spec.md`, `/skill.md`, `/openapi.json`, and `/.well-known/agent.json`. |
| **Canonical Spec Endpoint** | `GET /spec` · `GET /spec.md` (`?format=json`) | Full `v3.0.0` specification summary, BloodSpec contract, Verified Fabric rules, security invariants, and sharing map. |
| **Migration Guide Endpoint** | `GET /migration` · `GET /migration.md` · `GET /guide/migration` | `v2.x` → `v3.0.0` hard-cut breaking-change reference and Cloudflare DO cutover checklist. |
| **AI Agent Manuals** | `GET /llms.txt` · `GET /llms-full.txt` · `GET /guide` · `GET /guide/:topic` | Compact routing index (`/llms.txt`), single-fetch full manual (`/llms-full.txt`), and 12 focused topics (`<= 10 KB` each, Markdown or `?format=json`). |
| **Drop-In Agent Skill** | `GET /skill.md` · `skills/bloodworker/SKILL.md` | Installed automatically via `curl -fsSL https://bloodworker.dev/install.sh \| sh -s -- --install-skill`. |
| **Machine Discovery** | `GET /openapi.json` · `GET /.well-known/agent.json` · `POST /mcp` · `GET /docs` | Generated directly from compiled Blood WASM (`blood-core/ai_native.blood`). |
| **Offline CLI** | `bloodworker guide [topic\|list\|full\|spec-md\|skill\|migration] [--json]` | Zero-network local access to the exact same strings served by `bloodworker.dev` (`spec-md` / `spec.md` prints this canonical spec; `spec` prints BloodSpec directives). |
| **Local MCP Server** | `bloodworker mcp` (`bloodworker://llms-full`, `bloodworker://spec`, `bloodworker://skill`, `bloodworker://guide/<topic>`) | Exposes 14 `bloodworker.*` tools, 3 onboarding/triage prompts, and all offline Markdown resources to any MCP-compatible coding agent. |
