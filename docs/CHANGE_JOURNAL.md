# BloodWorker · Change Journal (`v3.2.2` → `v3.2.1` → `v3.2.0` → `v3.1.1` → `v3.1.0` → `v3.0.1` → `v3.0.0`)

## Part 0.6 — BloodWorker 3.2.2 · R2 Media Vault Primitives (`get_range`, `list`, `delete_many`, `delete_prefix`)

- **R2 Partial Byte-Range Read (`Domain 5` opcode `6`, `CAP_R2_READ`)**:
  - Added `bw_r2_get_range(binding, key, offset, length)` (`length` bounded `1..65536` bytes, returning `{ key, found, size, offset, length, bytes_read, content_type, etag, hex, base64 }` with past-EOF `head()` fallback and safe body stream cancel) for fail-closed magic-byte inspection (`RIFF`/`WAVE`, `fLaC`, `ID3`, `ftyp`, `OggS`) after direct-to-R2 presigned uploads without pulling multi-megabyte media files into Worker RAM.
- **R2 Paginated Prefix Listing & Batch/Prefix Deletion (`Domain 5` opcodes `7..9`)**:
  - Added `bw_r2_list(binding, prefix, limit, cursor)` (`CAP_R2_READ`, `limit` `1..1000`, safe prefix validation), `bw_r2_delete_many(binding, keys_json)` (`CAP_R2_WRITE`, up to `1000` deduplicated keys, fails closed before deleting a single object if any key fails traversal validation), and `bw_r2_delete_prefix(binding, prefix, max_keys)` (`CAP_R2_WRITE`, requires non-empty safe prefix, rejects `""`/`/`/traversal, bounded paginated wipe up to `1000` keys per call).
  - Verified live in Cloudflare `workerd` (Miniflare v5) via `tests/v322-r2-media-vault.test.mjs` (including `.bw/<svc>/runtime/r2-presign.ts` auto-bundling under `@bloodworker.binding kind="blob"`).

---

## Part 0.5 — BloodWorker 3.2.1 · Blood `0.0.30` Pre-Ship Checking, Auto-Fix, Fuzzing & Zero-Drift Doctor

- **Upfront Multi-Error Checking & Dead-Code Detection (`bloodworker build`, `bloodworker lint`)**:
  - Upgraded `buildService` and `verifyService` to run `blood --all-errors --json check` + `blood lint --json` (and optional `--dead` on `service.blood`) upfront before linking WASM, surfacing ALL type/borrow/lint errors in one pass instead of stopping at the first error.
  - Added `bloodworker lint [dir] [--fix] [--dry-run] [--dead] [--strict] [--json]` (and `bloodworker verify --fix`), running `blood lint --fix` and atomically syncing safe Blood `0.0.30` copy/clone auto-repairs (`redundant_self_copy`, `needless_clone`, `dead_provide_arena`, `needless_get_cloned`) back to `service.blood`.
- **Property Fuzzing, Guard-Page Sanitizer & Deterministic `bt1_` Replay (`bloodworker verify`)**:
  - Added `--fuzz <N|Ns>`, `--replay <bt1_TOKEN>`, and `--guard` flags to `bloodworker verify` (validated and bypassing proof caches) to fuzz auto-generated `@bloodworker.validate` `verify.property` tests and surface deterministic `bt1_` replay tokens + exact rerun commands in diagnostics and JSON reports.
- **Zero-Drift Toolchain Auto-Fix (`bloodworker doctor --fix`)**:
  - Upgraded `cli/doctor.mjs` so `bloodworker doctor --fix` automatically runs `blood toolchain install 0.0.30 && blood toolchain default 0.0.30` when local Blood version drift is detected, re-probes `--version`, and records the concrete repair action.
- **Internal CI Hygiene (`blood lint --dead` & `npm run bench:blood`)**:
  - Removed the 2 unused definitions in `blood-core/` (`HttpStatus`, `test_read_u32_le`) and added `blood lint --dead --json blood-core/` (`dead_count === 0`) + `blood --all-errors --json check` into `scripts/verify-fast.mjs`.
  - Added `scripts/bench-blood.mjs` (`npm run bench:blood`) supporting `--samples`, `--save <ref>`, and `--compare <ref>` over `blood-core/`.

---

## Part 0.4 — BloodWorker 3.2.0 · Cloudflare Platform Wave (Workflows, R2 SigV4 Presign, Images & Analytics Engine)

- **Native Cloudflare Workflows (Domain `11`, `cf.Workflow`)**:
  - Added `@bloodworker.binding kind="workflow" name="MEDIA_WF" class_name="MediaJobWorkflow" [workflow_name="..."] [handler="./ext/workflows.ts"]` emitting `workflows[]` in `wrangler.jsonc` / `cloudflare.config.ts`, `Workflow` in `env.generated.d.ts`, build-time concrete named export validation (`validateWorkflowHandlers`), and automatic `WorkflowEntrypoint` re-export in `worker.ts`.
  - Added Blood SDK helpers `bw_workflow_create`, `bw_workflow_status`, `bw_workflow_send_event(BwWorkflowEvent)`, and `bw_workflow_terminate`, with full `isMutatingAsyncEffect` idempotency/reconciliation fencing, `profile="verified"` step-0 `TRAMPOLINE_UNGROUNDED_MUTATION` enforcement, and structured `WorkflowError` mapping (`404 WORKFLOW_NOT_FOUND`, `409 WORKFLOW_CONFLICT` / `WORKFLOW_STATE_CONFLICT`).
- **R2 Presigned PUT/GET URLs via Web Crypto AWS SigV4 (Domain `5` opcodes `4`/`5`)**:
  - Added zero-dependency `runtime/worker/r2-presign.ts` (`crypto.subtle` HMAC-SHA256 SigV4, RFC 3986 path encoding, `Content-Type` sequential-space collapsing, UTF-8 1024-byte key & single/double-dot/traversal rejection, 60..3600s TTL clamping, and `BLOODWORKER_ENV` non-prod bucket isolation).
  - Added `bw_r2_presign_get(binding, key, expires_sec)` (`CAP_R2_READ`) and `bw_r2_presign_put(binding, key, content_type, expires_sec)` (`CAP_R2_WRITE`, blocked in `ReadOnly`/`dry_run`/`simulate`) for large 45–180 MB+ direct uploads/downloads bypassing Worker isolate memory.
- **Cloudflare Images (Domain `12`, `cf.Images`, alias `image`)**:
  - Added `@bloodworker.binding kind="images" name="IMAGES"` (`images: { binding }`, `ImagesBinding`) + `BwImageTransform`, `bw_images_info_r2`, `bw_images_transform_r2`, and zero-buffering `251u8` edge stream `bw_images_stream_r2_resp` (with pre-commit `CAP_R2_READ | CAP_IMAGES_READ` & binding validation, `HEAD` `r2.head()` short-circuit avoiding billable transforms, and `ImagesError` stream cancellation + `422 IMAGES_EXEC_ERROR`).
- **Workers Analytics Engine (Domain `13`, `cf.Analytics`, alias `analytics`)**:
  - Added `@bloodworker.binding kind="analytics_engine" name="METRICS" [dataset="..."]` (`analytics_engine_datasets[]`, `AnalyticsEngineDataset`) + `bw_analytics_write(binding, point_json)` enforcing Cloudflare limits (`<= 1` index `<= 96 B`, `<= 20` primitive blobs `<= 16,384 B` total, `<= 20` finite doubles) and `ReadOnly`/`simulate` isolation.
- **20-Bit Formal Capability ABI (`0x0FFFFF` / `0x055145`) & Live `workerd` E2E**:
  - Expanded `runtime/protocol.json`, `bw_cap_abi.blood`, `bw_service_policy.blood`, `scripts/emit-ts-abi.mjs`, and `__bw_rt_tst_SimCapModel` (`pkg/verify` + `verify.breaks`) to 20 bits; added `workflows`, `images`, and `analytics_engine_datasets` to Miniflare v5 runners (`single-worker-runner.mjs`, `mesh-runner.mjs`) and `tests/v320-cloudflare-platform-wave.test.mjs` (`verify:release` `50/50 PASS`, `leakedDaemons: 0`).

---

## Part 0.3 — BloodWorker 3.1.1 · HTTP/3 Live Streaming SSE (`?follow=true`) & Resilient Browser Realtime

- **Long-Lived HTTP/2 & HTTP/3 Streaming SSE (`runtime/worker/cf-pubsub.ts`)**:
  - Added `GET /v1/rooms/{id}/stream?follow=true` (preserving one-shot `readSse` backward-compatibly when `follow` is omitted): streams `retry: 3000`, `X-Accel-Buffering: no`, `welcome` (with `head_seq` & `transport: "sse"`), live pushed `message` events from `BwRoomDO.broadcast()`, and 25s `: keepalive` heartbeats with `MAX_SSE_SUBSCRIBERS = 256` cap and abort/close cleanup.
  - Accepts both `?ticket=rtk1...` and `bw_session` (`bws1.`) cookies for Safari `EventSource` over HTTP/3 (QUIC), honors `?live_only=true` / `?after_seq=latest` on initial connect, and gives numeric `Last-Event-ID` header precedence on auto-reconnect so missed events replay cleanly even when the URL carries `?live_only=true`.
- **Resilient `connectRoom()` Client Helper & Docs (`cli/codegen-contracts.mjs`, `cli/guides.mjs`)**:
  - Generated TypeScript clients for `@bloodworker.pubsub` services now include `client.connectRoom(roomId, opts)` defaulting to `liveOnly: true` and circuit-breaking `new WebSocket()` after 2 failed-to-open attempts into `?follow=true` HTTP/3 SSE (preventing TCP:443 SNI-RST disconnect storms on Safari).
  - Documented `bw_r2_stream_resp("BUCKET", key, "", ...)` inheriting R2's stored `httpMetadata.contentType` under `nosniff`, and warned against `source .dev.vars` in `zsh` (always use `bloodworker secrets push`).

---

## Part 0.2 — BloodWorker 3.1.0 · Bleeding-Edge Blood `0.0.30` Port & Full-Stack Media/Auth Platform

- **Bleeding-Edge Blood `0.0.30` Compiler & Toolchain Port**:
  - Upgraded `BLOOD_VERSION` to **`0.0.30`** across `cli/version.mjs`, `runtime/protocol.json`, `install.sh` (pinned `--version 0.0.30`), `.github/workflows/verify.yml`, `docker/Dockerfile` (`debian:trixie-slim` / `node:22-trixie-slim` for native Clang 19 + lld 19 satisfying Blood `0.0.30`'s Clang 18+ Linux AArch64 requirement), and all 5 `package.lock` manifests + `cli/codegen-blood.mjs` (`pkg/verify` `v0.0.30` commit `c28f09053cb2fdabfd3bd6ee6aa8222ad3614309`).
  - **Measured WASM size win on Blood `0.0.30`**: Core `worker/dist/bloodworker.wasm` (`--opt 3 --lto full`) shrank from `1,164,790 B` (`1,137.5 KiB`) raw / `388,005 B` (`378.9 KiB`) gzip-9 (`Blood 0.0.25`) to **`995,055 B` (`971.7 KiB`) raw / `348,258 B` (`340.1 KiB`) gzip-9** (**`-14.6%` raw, `-10.2%` gzip-9**, `33.2%` of Cloudflare's `1 MiB` free-tier limit) with `0` diagnostics and `0` lint findings.
- **6 Full-Stack Platform Features (Driven by SlappGroova Studio v2 Production Deployment)**:
  1. **R2 Key Traversal Hardening + Blood WASM Path Parameter Patterns**: `isSafeR2ObjectKey` rejects empty, `>1024`, leading `/`, `\`, control bytes, `..` segments, and `%2e%2e`/`%2f`/`%5c`/`%00` across `prevalidateBinaryEnvelopeSync` and the `251u8` R2 streaming handler (`400 INVALID_OBJECT_KEY`); `@bloodworker.extract path:<name> pattern="slug|uuid|alnum|int|safe_key"` (or `path:id:slug`) validates path params in Blood WASM before handler entry (`422 INVALID_PATH_PARAM`).
  2. **Native HTTP `Range` (`206 Partial Content` / `416`) in `251u8` (`bw_r2_stream_resp`)**: Supports `bytes=start-end`, `bytes=start-`, and `bytes=-suffix` via `r2.get(key, { range: { offset, length } })`, emitting `Content-Range`, `Accept-Ranges: bytes`, `Content-Length`, `ETag`, and `416 Range Not Satisfiable` for HTML5 `<audio>`/`<video>` scrubbing.
  3. **Explicit Cloudflare Resource Naming + `--adopt-existing-migrations`**: `@bloodworker.binding` supports `bucket="..."`, `database="..."`, `namespace="..."`, `queue="..."`, `index="..."`, `resource_name="..."`, and `id="..."` (preserving exact names on `prod`, env-prefixing on non-prod); `bloodworker deploy` adds `--adopt-existing-migrations`, `--existing-migration-tag TAG`, and `--adopt-do-classes ClassA,ClassB` to seed `state.doMigrations` cleanly before `planInfraDiff`.
  4. **First-Class Browser Session Cookie Auth (`/_auth/session`) + `@bloodworker.redact`**: Promoted `bw_session` (`bws1.`, CSRF-guarded via `Origin`/`Sec-Fetch-Site`) outside realtime-only routes, added `GET|POST|DELETE /_auth/session` with constant-time SHA-256 `BLOODWORKER_SESSION_PASSCODE` / Bearer minting and least-privilege `standard` default scope, and added service/route `@bloodworker.redact fields="llmApiKey,..."` recursive Blood WASM response redaction (`"[REDACTED]"`).
  5. **Typed Async Background Jobs & Zero-Buffering Outbound HTTP-to-R2 (`runtime/worker/jobs.ts`)**: Added `streamHttpToR2` (SSRF-guarded, R2-key-guarded, `maxBytes`-capped `TransformStream` straight into `r2.put`), `registerBackgroundJob`, and `dispatchBackgroundJob` (`ctx.waitUntil`), with automatic project-local `ext/jobs.ts` import.
  6. **Ergonomic Blood SDK JSON Object Builder (`BwJsonObj`)**: Added `bw_json_obj`, `bw_obj_str`, `bw_obj_i64`, `bw_obj_bool`, `bw_obj_null`, `bw_obj_raw`, and `bw_obj_finish` to `runtime/blood/bw_sdk.blood` with native Blood `0.0.30` unit test coverage.

---

## Part 0.1 — BloodWorker 3.0.1 · Verified Fabric Hardening & Upfront Build-Time Error Checking

- **Real-World Verified Fabric Fixes (Exposed by Zero-Context 3-Service SeatFlow Evaluation)**:
  - **Chronological Pre-RPC / Post-RPC SQLite DO Ordering (`runtime/worker/service-do.ts`)**: Replays buffered pre-RPC `deferredSyncSteps` immediately BEFORE post-RPC SQLite statements inside the same `transactionSync` block (clearing `deferredSyncSteps` on commit), eliminating post-RPC state clobber (`status="committed"` overwritten back to `"pending"`) while preserving rollback on failure.
  - **Wildcard RPC Edge Scopes & `GET` Query Serialization (`cli/codegen-worker.mjs`)**: Maps `mutating`/`mutate` edge scopes to `mutating` tier in `ServiceRpcEntrypoint` and automatically serializes scalar `context.args` fields onto `GET`/`HEAD`/`OPTIONS` RPC URLs.
  - **Self-Serve Signing Authority CLI (`cli/index.mjs`, `cli/fabric.mjs`)**: Added `bloodworker design lock [dir] [--authority-dir OUTSIDE_DIR] [--json]` (alias `bloodworker lock`) and `bloodworker authority init [--dir OUTSIDE_DIR] [--json]`, plus `trustDir` and `verifierPublicKeyPath` (`verifier.ed25519.pub.pem`) in `verify --fabric --json`.
  - **Complete Verified Fabric Verification Pipeline (`cli/fabric.mjs`, `cli/bw22/runtime.mjs`, `cli/bw22/interfaces.mjs`, `cli/design/ir.mjs`)**: Fixed wildcard `edgeExecutions` accounting, tenant-scoped built-in live edge probes, `G5` obligation gate transitions, fail-closed `release-manifest.json` verdict alignment, multi-`@bloodworker.returns` + generic user-fabric `--mutations` suite, non-zero `plan --fabric --json` exits on parse errors, comma-separated `evidence="..."` + workflow subjects in `compileDesignIr`, shared callee route transition disambiguation in `BwServiceDO`, and `bloodworker print verified-fabric` / `scenario run ALLOC-CONTROL-01`.
- **Upfront Build-Time & CLI Fail-Closed Error Checks**:
  - `bloodworker build` now runs build-time SQL verification (`verifyServiceSqlSync`), `@bloodworker.example` schema validation, and static RPC action validation (rejecting HTTP method prefixes, public URLs, non-slash paths, and undeclared bindings) before WASM emission.
  - `verifyFabricContracts` cross-checks literal `bw_rpc_mutate`/`bw_rpc_query` calls across services for undeclared bindings (`FABRIC_RPC_BINDING_UNDECLARED`), missing target routes (`FABRIC_CONTRACT_DRIFT`), method mismatches (`FABRIC_RPC_METHOD_MISMATCH`), and scope-tier mismatches (`FABRIC_SCOPE_TIER_MISMATCH`).
  - CLI rejects unknown/mistyped flags per subcommand (`assertKnownFlags`), supports per-subcommand `--help`/`-h`, and accepts `@bloodworker.returns outcome="ok|denied"` & `outcome:enum(ok|denied)` shorthand.

---

## Part 0 — BloodWorker 3.0.0 · `bloodworker.dev`, Zero-Legacy Hard Cut, `BW-FAST` & SQL/DO Hardening

- **Spec & Migration Guide**: [BloodWorker-3.0-Spec.md](specs/BloodWorker-3.0-Spec.md) · [MIGRATION-v3.0.md](MIGRATION-v3.0.md) · [BENCHMARK_REPORT.md](BENCHMARK_REPORT.md)
- **Live Domain & Repository**: `https://bloodworker.dev` (`www.bloodworker.dev`) · `https://github.com/JamesFincher/bloodworker`

### 1. Major Changes in `v3.0.0`
- **Total Hard-Cut Naming Consolidation (`0` legacy branding matches across tracked files)**: Removed all pre-3.0 legacy binaries, skills, directives, env vars, headers, DO classes, SQL prefixes, and duplicate MCP aliases. Standardized on `@bloodworker.*` / `@bw.*`, `Bw*` / `bw_*` Blood SDK, `BLOODWORKER_*`, `X-BloodWorker-*`, `.bw/`, `Bw{Service,Shard,State,Room,Ledger}DO`, 14 deduplicated `bloodworker.*` MCP tools, and pinned `v3.0.0` release assets + DevContainer image.
- **`bloodworker.dev` Production Edge Site & Upgraded Spec/Docs Sharing**:
  - Attached custom domains `bloodworker.dev` and `www.bloodworker.dev` under `[env.prod]` in `wrangler.toml` (keeping top-level route-free for loopback `wrangler dev`).
  - Added `GET /spec` / `GET /spec.md`, `GET /migration` / `GET /migration.md`, `GET /guide/migration`, `Accept: text/markdown` content negotiation on `GET /`, RFC 8288 `Link` discovery headers, and MCP resources `bloodworker://spec` and `bloodworker://skill` — all generated from the single-source `cli/guides.mjs` + `blood-core/ai_native.blood` pipeline.
- **`BW-FAST` Two-Tier Verification Harness (`4.33×` Full-Suite Speedup, `0` Leaked Daemons)**:
  - **Tier 1 (`npm run verify:fast`)**: `12/12` zero-daemon parallel checks in **`2.1s`** (`blood test` + `check` + `lint`, formal models, Max-Strict `tsc` + `checkJs`, ABI parity, floating-promises, package boundaries, zero-context eval, zero-legacy grep, `compound audit .`, and direct V8 zero-import WASM smoke).
  - **Tier 2 (`npm run verify:release`)**: Programmatic Miniflare v5 (`~180ms` boot) + cached in-process `esbuild` (`~10ms`), toolchain-hashed content-addressed WASM/proof cache, POSIX negative-PID process-group daemon guard, and `workers=5` LPT parallel wave — **`47/47` steps `PASS` in `3m 24s` (`204.5s`) vs `14m 45s` (`885s`) baseline (`4.33×` faster, `leakedDaemons: 0`)**.
- **Security & Durability Hardening (Caught by Independent Multi-Round Cross-Model Review)**:
  - **SQLite `nm ::= STRING` + Reserved `bw_*` / `_bw_*` + Runtime DDL Guard**: Reserved `bw_*` / `_bw_*` system table prefixes across parser, build-time `sql-verify`, Blood WASM `bw_service_policy`, and host `service-sql-driver.ts`; blocked single-quoted SQLite table identifiers (`FROM '...'`, `FROM a, '...'`, `JOIN '...'`, `INTO '...'`, `UPDATE [OR ...] '...'`, `TABLE [IF [NOT] EXISTS] '...'`, `schema.'...'`) and runtime DDL/PRAGMA/ATTACH across all 3 SQL validators.
  - **Production Rate-Budget & Candidate Inventory Integrity**: Gated `canUseEdgeReadFastPath` and `PERF-01` `isStatelessPublic` so production `cost > 0` routes always enforce transactional Durable Object budgets; fixed `@bw.design_ref` in `collectDesignRefTargets` and `@bw.table`/`@bw.route` in `cli/sql-verify.mjs`.
  - **Bounded DO SQLite Retention & Atomic Checkpoints**: Added global principal pruning + 4096-row cap in `BwLedgerDO`, inline + alarm pruning/caps for `'committed'` `bw_effect_journal` and terminal `bw_workflow_{instances,attempts,reviews}` in `BwServiceDO`, and atomic temp-file + `fsyncSync` + `renameSync` writes for `.bloodworker/design.lock`, `release-manifest.json`, and deploy state.

### 2. Verbatim `v3.0.0` Binary Sizes
- Core reference `worker/dist/bloodworker.wasm`: **`1,163,340 B` (`1,136.1 KiB`) raw / `387,643 B` (`378.6 KiB`) gzip-9** (`0` host imports, `37.0%` of `1 MiB`)
- Printed blueprints (`--opt z --lto full`): `realtime-room` **`59,392 B` (`58.0 KiB`)**, `rag-agent` **`92,254 B` (`90.1 KiB`)**, `webhook-hub` **`94,354 B` (`92.1 KiB`)**, `api` **`98,153 B` (`95.9 KiB` / `98.2 kB < 100 kB`)**, `ledger` **`144,120 B` (`140.7 KiB` / `144.1 kB < 150 kB`)**.

---

## Part A — BloodWorker 2.2.0 · Verified Fabric (`BW-022` Draft 3)

- **Base v2.1.0 branch / SHA**: `main` @ `8de6fb8cf73a0086c628cc2bdb315e9cc396640c` (`v2.1.0`)
- **Integration branch**: `v2.2/verified-fabric` (fast-forwarded to `main` & tagged `v2.2.0`)
- **G4 `@verifier` signed-off SHA**: `2922fc9a51ec233cf6077a3dcec9b867b0312afb` (`14/14` `T01–T14` `PASS`, `0` bytes diff on `tests/v22-acceptance/**`)
- **Full `verify:release` & Compound `10/10` certified SHA**: `caa34dd8debdc39ac756c55a81c28ac8cfc163b4` (`38/38` release steps `PASS`, Compound `rev_20261231024117_da4490ad0e0e` **`10/10`** `release_gate: "pass"`)
- **Spec & Migration Guide**: [BloodWorker-2.2-Verified-Fabric-Draft-3.md](specs/BloodWorker-2.2-Verified-Fabric-Draft-3.md) · [MIGRATION-v2.2.md](MIGRATION-v2.2.md) · [board-v22.md](upgrade/board-v22.md)

### 1. Architecture & Acceptance Matrix (`T01–T14`)

| Gate / Module | Key Files | Capabilities & Acceptance Coverage |
|---|---|---|
| **G0 Contracts** | `cli/bw22/contracts.mjs`, `cli/design/schemas/bw22-contracts.v1.schema.json`, `cli/bw22/fixtures/samples.json` | Frozen schema v1 (`FabricGraph`, `ObligationPlan`, `Scenario`, `Evidence`, `ReleaseDecision`, `Diagnostic`), deterministic sorting, safe-repair validator, exit precedence (`3 > 2 > 1 > 0`). |
| **`@compiler`** | `cli/bw22/compiler.mjs`, `cli/parser.mjs`, `tests/v22-compiler/` | `@bloodworker.workflow` / `@bloodworker.transition`, closed `outcome="..."` & `outcome:enum(...)`, static `unknown` completeness (`BW_FABRIC_OUTCOME_MISSING` / `NARROWED` / `UNDECLARED`), edge scope checks, linear `@bloodworker.saga` lowering, `checkRolloutCompatibility` (`T01–T03`, `T11`). |
| **`@rules`** | `cli/bw22/rules.mjs`, `tests/v22-rules/` | Deterministic 7-rule effect-to-obligation derivation, out-of-workspace Ed25519 `.bloodworker/design.lock` signing (`signAcceptedDesignLock`, `verifyAcceptedDesignLock`), semantic `compareAcceptedDesignBaseline`, `--migrate-scan` (`T01`, `T08`). |
| **`@model`** | `cli/bw22/model.mjs`, `tests/v22-model/` | Dual synchronized generated Blood v0.0.25 `pkg/verify` + `verify.breaks` proof and 576-state deterministic BFS fault-schedule explorer + shortest counterexample replay (`T04–T07`). |
| **`@runtime`** | `runtime/worker/service-do.ts`, `cli/bw22/runtime.mjs`, `examples/verified-allocation-fabric/`, `tests/v22-runtime/` | Durable pre-dispatch SQLite workflow counters (`bw_workflow_{instances,attempts,reviews}`), per-workflow single-flight lock + active in-flight attempt guard, fail-closed `unknown` coercion, 6-mutant suite (`ALLOC-01..06`) (`T04–T07`). |
| **`@release`** | `cli/bw22/release.mjs`, `cli/evidence/preflight.mjs`, `tests/v22-release/` | Target-pinned Ed25519 `release-manifest.json` (`<= 24h` expiry, zero waivers, secret scrubbing), under-lock drift detection (`BW_RELEASE_TARGET_DRIFT_ABORT`), drain/rollback/frozen-fence recovery, `createWranglerNoRebuildAdapter` (`--no-bundle`, `buildCalls === 0`) (`T07–T12`). |
| **`@interfaces`** | `cli/bw22/interfaces.mjs`, `cli/bw22/repair-bench.mjs`, `cli/{fabric,index,mcp-server}.mjs`, `tests/v22-interfaces/` | Byte-aligned CLI/MCP/CI `buildBw22Envelope` decisions, `--simulate-prod`, `--verified-run`, and reproducible `T14` smaller-model repair benchmark (`T13`, `T14`). |
| **`@verifier`** | `tests/v22-acceptance/{independent-oracles.mjs,t01-t14.acceptance.test.mjs}` | Zero-internal-import independent `ALLOC-01..06` SQLite/trace oracles + black-box `T01–T14` acceptance suite (`25/25` `PASS`). |

### 2. Verbatim Benchmarks, Live Promotion & Binary Footprint (`v2.2.0`)

- **Core Runtime WASM (`worker/dist/bloodworker.wasm`)**:
  - `v2.1.0` (`8de6fb8`): `1,165,142 B` raw / `386,212 B` gzip-9
  - `v2.2.0` (`caa34dd`): `1,165,222 B` raw / `386,227 B` gzip-9 (**`+80 B` raw / `+15 B` gzip-9**, `+0.004%`)
- **Verified Allocation Fabric Service WASM (`< 150 KB` standard tier budget)**:
  - `resource` (`examples/verified-allocation-fabric/services/resource/service.blood`): **`126.5 KB`** gzip-9 (`< 150.0 KB`)
  - `coordinator` (`examples/verified-allocation-fabric/services/coordinator/service.blood`): **`131.2 KB`** gzip-9 (`< 150.0 KB`)
- **`T14` Live Smaller-Model Repair Benchmark ([bw22-t14-repair-report.json](benchmarks/bw22-t14-repair-report.json))**:
  - Model: `gemini-4-hydrogen-tiered-high` (`flash` tier) on seeded `ALLOC-03` defect with out-of-workspace Design Authority key `b97cdf161c98f3d0`.
  - Repaired in **`1` attempt** (`35,450 ms` wall-clock, `293,766` total tokens, `\$0.018594` est), `design_intact: true`, `6/6` `ALLOC-01..06` post-repair `workerd` scenarios `PASS`.
- **Live Disposable Cloudflare Zero-Rebuild Promotion ([bw22-g4c-disposable-promotion.json](benchmarks/bw22-g4c-disposable-promotion.json))**:
  - Rejected run `run_20261230T224200Z_000001_a48273`: `verdict: "failed"`, `exitCode: 1` (`ALLOC-02, ALLOC-03`).
  - Passing run `run_20261230T224233Z_000001_6c5ca4`: `verdict: "pass"`, `exitCode: 0`, promoted to Cloudflare (`disp-bw22-resource` Version `a1be709d-1372-47df-a7c1-c78f112f22a3`, `disp-bw22-coordinator` Version `087359d1-3da7-4d24-ba14-ab58e30a68d7`) with **`rebuilt: false`**, **`buildCalls: 0`**, **`uploadCalls: 2`**, verified over live HTTPS, and torn down cleanly (`deleted: true`).
- **Aggregate Release Verification (`npm run verify:release`)**:
  - **`38/38` steps `PASS` (`0` failed)** across all 15 `scripts/verify.sh` gates (`61/61` workspace Blood tests + `4/4` v2 models + `1/1` v2.1 lease model + `1/1` v2.2 generated workflow `pkg/verify` model), all v1/v2.0/v2.1/v2.2 suites (`84/84` v2.2 tests), unpacked `npm pack` smoke, and Final Acceptance Question.
- **Independent Cross-Model Review (`series_20261231015505_84ba29c065c0`)**:
  - Round 1 (`2922fc9`, 13 findings) -> Round 2 (`94796cc`, `13/13` resolved, 4 residual path/env checks) -> Round 3 (`caa34dd`, `rev_20261231024117_da4490ad0e0e`, `finalRelease: true`): **`release_gate: "pass"`**, calibrated score **`10/10`**, **`0` High**, **`0` Medium**, **`17/17` findings resolved** (`Gemini Carbon (High)` Anchor Judge `10/10`, `trust-boundary` `9/10`, `protocol-interop` `9/10`).

---

## Part B — BloodWorker 2.1 · Change Journal (`v2.1/hardened-fabric`)

- **Base v2.0 branch / SHA**: `v2/verified-fabric` @ `185670c233ade6c593fb633328b1ec25a0928f2d` (`185670c`)
- **Working branch**: `v2.1/hardened-fabric`
- **Full `verify:release` certified SHA**: `ea1f62445f2110ff8dbd838441d63d17e6119869` (`ea1f624`, 31/31 steps passed)
- **Final code SHA (Round 5 residual fixes)**: `d6505d6328bf24c6853b68044c0ac6948f23b114` (`d6505d6`, `tsc` 0 errors, `do-v21` 17/17, `state-v2` 13/13)
- **Authority boundary**: Local only — no remote pushes, git tags, `npm publish`, external npm installs, or live Cloudflare mutations. Untracked `bakeoff/` and `gauntlet/` preserved untouched.
- **Provenance notice**: Companion archives `GateCheck-BloodWorker.zip` and `SeatLab-BloodWorker.zip` are not present on local disk (`historicalArchivePresent: false`). Regression fixtures (`slappcard_*`, `GC-*`, `SL-*`) in `tests/regression/` are explicitly labeled `provenance: "reconstructed_from_upgradespec_v2"`.

---

## 1. Hardening Items & Negative Controls (`#1–#15` / `HF-01..HF-15`)

| # | Control | Summary | Key Files | Verification |
|---|---|---|---|---|
| `#1` | `HF-01` | Closed Blood `Route<Idx>Response` sum types (`@derive(Copy, Show)` when all fields/variants are `Copy`), refinement smart constructors, closed enums, OpenAPI/TS/Python parity | `cli/codegen-blood.mjs`, `cli/codegen-contracts.mjs` | `tests/v21-kernel/kernel-v21.test.mjs` |
| `#2` | `HF-02` | Single-source `capOpcodes` across domains `1..10`, 6 new error codes, 2 limits in `runtime/protocol.json`; brace-parsed bidirectional `emit-ts-abi.mjs --check` | `runtime/protocol.json`, `runtime/blood/bw_cap_abi.blood`, `scripts/emit-ts-abi.mjs`, `runtime/worker/blood-abi.generated.ts` | `node scripts/emit-ts-abi.mjs --check` (`0` drift), `tests/v21-integration/integration-v21.test.mjs` |
| `#3` | `HF-03` | `tsconfig.cli.json` (`checkJs: true`, `cli/node-builtins.d.mts`, `0` errors) + TS-compiler-API floating-promise gate (`0` findings / 35 files) | `tsconfig.cli.json`, `cli/node-builtins.d.mts`, `scripts/check-floating-promises.mjs` | `tests/v21-hygiene/hygiene-v21.test.mjs` |
| `#4` | `HF-04` | Synchronous `verifyServiceSqlSync` (`node:sqlite` `DatabaseSync(":memory:")`) executed inside `verifyService()` before E2E and evidence signing, with additive `migrationsDir` discovery + logical `SELECT changes()` separation from billing `rowsWritten` | `cli/sql-verify.mjs`, `cli/index.mjs`, `runtime/worker/service-sql-driver.ts` | `tests/v21-sql/sql-v21.test.mjs`, `tests/v21-integration/integration-v21.test.mjs` |
| `#5` | `HF-05` | Sub-namespace `TenantSeal` + opaque `BwTenant` + pre-compile forgery scan + sentinel `"global"`/`"*"` rejection + stripped-on-ingress `x-bloodworker-verified-tenant` injection | `runtime/blood/bw_sdk.blood`, `cli/codegen-blood.mjs`, `runtime/worker/service-do.ts` | `tests/v21-kernel/kernel-v21.test.mjs` |
| `#6` | `HF-06` | Package-boundary scanner (`0` violations / 53 shipped files) + decoupled `cli/scenarios/builtins.mjs` (zero `../../tests` imports) + unpacked `npm pack` tarball smoke test | `scripts/check-package-boundaries.mjs`, `cli/scenarios/builtins.mjs` | `tests/v21-hygiene/hygiene-v21.test.mjs`, `verify:release` unpacked tarball steps |
| `#7` | `HF-07` | Intent-before-external-mutation: static `assertGroundedExternalMutations` + dynamic `op == 2u8` flags (`16`/`32`/`64`) + `BwServiceDO.planEffectPhase` non-SQL guard + `sql_batch` `Result<bool, PlanErr>` + `@bloodworker.ungrounded_ok` preserving `auth="optional"` | `cli/codegen-blood.mjs`, `runtime/blood/bw_service_policy.blood`, `runtime/worker/service-do.ts`, `runtime/worker/service-sql-driver.ts`, `cli/codegen-worker.mjs` | `tests/v21-kernel/kernel-v21.test.mjs`, `tests/v21-do/do-v21.test.mjs`, `tests/v21-integration/integration-v21.test.mjs` |
| `#8` | `HF-08` | Durable Phase A `IN_FLIGHT` (`status = -1`) idempotency lease (`409 IDEMPOTENCY_IN_PROGRESS` / `503 RECONCILIATION_REQUIRED`) + partial-failure lease expiration (`kv_delete` opcode 3 + full `settled` scan) + standalone Blood `pkg/verify` model (`3` `verify.breaks` mutants caught) | `runtime/worker/service-do.ts`, `tests/v21-do/models/lease_model_test.blood` | `tests/v21-do/do-v21.test.mjs`, `tests/v21-do/models` (`1/1`) |
| `#9` | `HF-09` | Built-in `BwServiceDO.alarm()` outbox & reconciliation pump driven by zero-`std.Json` binary `op == 3u8` (`__bw_rt_svc_plan_outbox_step`) + retention pruning of expired `delivered` outbox & `committed` journal rows | `runtime/worker/service-do.ts`, `runtime/worker/wasm-bridge-core.ts`, `runtime/blood/bw_service_policy.blood` | `tests/v21-do/do-v21.test.mjs`, `runtime/blood/runtime_tests.blood` |
| `#10` | `HF-10` | Caller-bound `allowedCallers` (`403 RPC_CALLER_UNAUTHORIZED`) + automatic per-hop `Idempotency-Key: rpc:<op>:<span_id>` + live Miniflare replay deduplication | `cli/codegen-worker.mjs`, `runtime/worker/fabric-rpc.ts`, `runtime/worker/service-rpc-driver.ts` | `tests/v21-rpc/rpc-v21.test.mjs` |
| `#11` | `HF-11` | Pre-async SQLite write staging & atomic commit/rollback + `read-after-write` guard in `profile="verified"` + `sawAnyAsyncEffect` journaling distinction | `runtime/worker/service-do.ts` | `tests/v21-do/do-v21.test.mjs`, `tests/v2-state/state-v2.test.mjs` |
| `#12` | `HF-12` | Tenant-scoped `edgeReadBudgets` + `profile="verified"` DO routing (while preserving `BLOODWORKER_EDGE_READ_FAST_PATH !== "false"` on `profile="standard"` per v1.4.0 `hardening.e2e.test.mjs` Test 11) | `runtime/worker/service-do.ts` | `tests/v21-do/do-v21.test.mjs`, `tests/hardening.e2e.test.mjs` |
| `#13` | `HF-13` | Transitive callee `actualBudgetSpent` settlement + upward fabrication clamp + non-`isMultiRpc` mixed-batch `sliceBudget` fix | `runtime/worker/service-rpc-driver.ts`, `runtime/worker/service-do.ts` | `tests/v21-rpc/rpc-v21.test.mjs`, `tests/v21-do/do-v21.test.mjs`, `tests/mesh-runtime/commerce-fabric.e2e.test.mjs` |
| `#14` | `HF-14` | `O_CREAT|O_EXCL` lockfiles (`EVIDENCE_LOCK_TIMEOUT` + stale/dead-PID reclamation), out-of-workspace `node:crypto` Ed25519 signing, `fsyncSync` before `renameSync`, `services/*/.bw` + `runtime/*.ts` + `cloudflare.config*.ts` inventory hashing, governed deploy preflight ordering & verified `--skip-preflight` block | `cli/evidence/signing.mjs`, `cli/evidence/store.mjs`, `cli/evidence/preflight.mjs`, `cli/index.mjs`, `cli/mcp-server.mjs` | `tests/v21-evidence/evidence-v21.test.mjs`, `tests/v21-integration/integration-v21.test.mjs` |
| `#15` | `HF-15` | Public-route `traceId`/`operationId` lineage preservation + 32 MB WASM linear-memory recycling between requests | `runtime/worker/service-rpc-driver.ts`, `runtime/worker/service-do.ts` | `tests/v21-rpc/rpc-v21.test.mjs`, `tests/v21-do/do-v21.test.mjs` |

Also preserved v1 backward compatibility in commit `9154d09` (`ownerExplicit` in `cli/parser.mjs` & `cli/codegen-worker.mjs`): `profile="verified"` and explicit `owner="tenant"` always emit `owner` and enforce tenant ownership; legacy `profile="standard"` implicit `scope="shard"` tables retain `SHARD_MISMATCH` guards without breaking non-tenant DO-local SQLite tables.

---

## 2. Verification Summary

| Gate / Command | Result | Details |
|---|---|---|
| `node scripts/emit-ts-abi.mjs --check` | PASS (`0`) | `blood-abi.generated.ts parity: ok (0 drift)` |
| `npm run test:v21` | PASS (`0`) | `79/79` passed on `ea1f624` (`do-v21` later expanded to `17/17` on `d6505d6`) |
| `./scripts/verify.sh` (15 gates) | PASS (`0`) | `blood test 61/61`, `check 0`, `lint 0`, `tsc 0`, `tsc-cli 0`, `floating-promises 0/35`, `package-boundaries 0/53`, `eval-zero-context ok`, `worker 15/15`, `mutations`, `cli`, `onboarding`, `fabric`, `fabric-mesh`, `control-plane 11/11`, `persistence 4/4`, `hardening 11/11`, `compound audit 100/100` |
| `npm run verify:release` (31 steps) | PASS (`0`) | Deliberate failure probe + `verify.sh` + `tests/regression/models` (`4/4`) + `tests/v21-do/models` (`1/1`) + all 10 v2 suites (incl. `commerce-fabric 2/2`, `live-mutants 22/22`) + all 7 v2.1 suites + unpacked tarball smoke (`doctor`, `capabilities`, `print api`, `plan`, `verify`) + Final Acceptance Question |
| Total Blood Tests | `66` passed | `61` workspace (`blood-core` + `runtime/blood`) + `4` v2 regression models + `1` v2.1 lease model |

### Final Acceptance Question (Empirical Proof)
- **Control** (`verify --fabric --strict --e2e` + `release check --target local`): `run_20261230T170712Z_000001_24906a` — `exit=0`, `PASS`, `localCandidate: true`, Ed25519 signed.
- **No-receipt broken build**: `run_20261230T170857Z_000001_64da85` — `exit=1`, `FAIL`, `localCandidate: false`, `persistedReceipts: 0`.

---

## 3. Verbatim WASM Sizes & Performance Benchmarks (`ea1f624`)

### Core Runtime WASM (`worker/dist/bloodworker.wasm`)
- **v2.0 base (`185670c`)**: `1,129,731 B` raw / `376,110 B` gzip-9
- **v2.1 (`ea1f624`)**: `1,165,142 B` raw / `386,212 B` gzip-9
- **Delta**: `+35,411 B` raw (`+3.1%`) / `+10,102 B` gzip-9 (`+2.7%`)

### Per-Profile Printed WASM Tiered Gzip-9 Budgets
| Profile | Raw WASM | Gzip-9 | Budget | Usage |
|---|---:|---:|---:|---:|
| `api (lean)` | `269,494 B` | `97,885 B` | `102,400 B` | `95.6%` |
| `ledger` | `414,109 B` | `143,917 B` | `153,600 B` | `93.7%` |
| `webhook-hub` | `253,520 B` | `93,294 B` | `153,600 B` | `60.7%` |
| `realtime-room` | `155,154 B` | `59,530 B` | `153,600 B` | `38.8%` |
| `rag-agent` | `250,724 B` | `92,766 B` | `153,600 B` | `60.4%` |
| `kitchen-sink (all)` | `642,601 B` | `213,309 B` | `256,000 B` | `83.3%` |

### `node scripts/bench-workerd.mjs` (`requestsPerScenario: 300`, `allSamplesStatusVerified: true`)
- **In-isolate zero-alloc router (`50,000` iterations)**: Blood WASM median `1000 us` (`20 ns/match`) vs JS baseline `52000 us` (`1040 ns/match`) -> **`52×` speedup**.
- **HTTP end-to-end (`wasmDurableObject` vs stateless `jsStatelessBaseline`)**:
  - `GET /health` (`200`): DO p50 `2.89 ms` / p95 `4.135 ms` / p99 `4.891 ms` (`328 rps`) vs JS p50 `1.892 ms` / p95 `2.978 ms` (`488 rps`).
  - `GET /v1/tasks?fields=id,title` (`200`): DO p50 `2.632 ms` / p95 `4.281 ms` / p99 `5.531 ms` (`351 rps`) vs JS p50 `1.582 ms` / p95 `2.694 ms` (`586 rps`).
  - `POST /v1/tasks` (`422` self-healing + `repair_patch`): DO p50 `2.724 ms` / p95 `4.714 ms` / p99 `5.331 ms` (`341 rps`) vs JS p50 `1.679 ms` / p95 `2.516 ms` (`550 rps`).
  - `POST /v1/tasks?dry_run=true` (`200`): DO p50 `2.651 ms` / p95 `4.773 ms` / p99 `5.707 ms` (`352 rps`) vs JS p50 `1.665 ms` / p95 `2.714 ms` (`556 rps`).

---

## 4. Independent Cross-Model Review History (`series_20261230122015_8128a8107b67`)

- **Round 1** (v2.0 base audit): Surfaced 20 findings across Helium lenses + `Gemini Carbon (High)` Anchor Judge; closed across P0–P3 (`3b1cc5f`..`9154d09`).
- **Round 4** (`rev_20261230134529_74f4ea234105` on `9154d09`, `release_gate: "needs_fixes"`, score `6/10`): Surfaced 5 High, 4 Medium, 5 Low; remediated in `ea1f624` (note: `BLOODWORKER_EDGE_READ_FAST_PATH !== "false"` on `standard` intentionally kept per v1.4.0 Test 11). *(Round 3 `rev_20261230134517_668bee33ca36` was an accidental placeholder superseded by Round 4.)*
- **Round 5** (`rev_20261230195846_0c86473cca71` on `ea1f624`, `finalRelease: true`, `release_gate: "pass"`, calibrated score **`9/10`**, **`0` High**, **`14/14` prior findings resolved**, blind AI grade `grade_20261230195846_df08e56cbd6b`):
  - `benchmark-test-honesty` (Helium): `pass` (`9/10`, 1 low nit)
  - `wasm-abi-perf` (Helium): `pass` (`10/10`, 0 findings)
  - `edge-ops-durability` (Helium): `pass` (`10/10`, 0 findings)
  - `anchor-judge` (Carbon High): `0` High, 2 Medium residual edge cases (`kv_delete` opcode 3 vs `kv_cache_fill` opcode 4 in `isMutatingAsyncEffect`; scanning full `settled` array before early return in `executeAsyncEffectBatch`)
- **Post-Round-5 polish (`d6505d6`)**: Closed both Medium residual edge cases and the 1 low `registerSqlDriver` `finally` restore nit, with dedicated regression tests in `tests/v21-do/do-v21.test.mjs` (`17/17 PASS`) and `tests/v2-state/state-v2.test.mjs` (`13/13 PASS`).
