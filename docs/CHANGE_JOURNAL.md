# BloodWorker 2.1 · Change Journal (`v2.1/hardened-fabric`)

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
| `#2` | `HF-02` | Single-source `capOpcodes` across domains `1..10`, 6 new error codes, 2 limits in `runtime/protocol.json`; brace-parsed bidirectional `emit-ts-abi.mjs --check` | `runtime/protocol.json`, `runtime/blood/drippy_cap_abi.blood`, `scripts/emit-ts-abi.mjs`, `runtime/worker/blood-abi.generated.ts` | `node scripts/emit-ts-abi.mjs --check` (`0` drift), `tests/v21-integration/integration-v21.test.mjs` |
| `#3` | `HF-03` | `tsconfig.cli.json` (`checkJs: true`, `cli/node-builtins.d.mts`, `0` errors) + TS-compiler-API floating-promise gate (`0` findings / 35 files) | `tsconfig.cli.json`, `cli/node-builtins.d.mts`, `scripts/check-floating-promises.mjs` | `tests/v21-hygiene/hygiene-v21.test.mjs` |
| `#4` | `HF-04` | Synchronous `verifyServiceSqlSync` (`node:sqlite` `DatabaseSync(":memory:")`) executed inside `verifyService()` before E2E and evidence signing, with additive `migrationsDir` discovery + logical `SELECT changes()` separation from billing `rowsWritten` | `cli/sql-verify.mjs`, `cli/index.mjs`, `runtime/worker/service-sql-driver.ts` | `tests/v21-sql/sql-v21.test.mjs`, `tests/v21-integration/integration-v21.test.mjs` |
| `#5` | `HF-05` | Sub-namespace `TenantSeal` + opaque `DrippyTenant` + pre-compile forgery scan + sentinel `"global"`/`"*"` rejection + stripped-on-ingress `x-drippy-verified-tenant` injection | `runtime/blood/drippy_sdk.blood`, `cli/codegen-blood.mjs`, `runtime/worker/service-do.ts` | `tests/v21-kernel/kernel-v21.test.mjs` |
| `#6` | `HF-06` | Package-boundary scanner (`0` violations / 53 shipped files) + decoupled `cli/scenarios/builtins.mjs` (zero `../../tests` imports) + unpacked `npm pack` tarball smoke test | `scripts/check-package-boundaries.mjs`, `cli/scenarios/builtins.mjs` | `tests/v21-hygiene/hygiene-v21.test.mjs`, `verify:release` unpacked tarball steps |
| `#7` | `HF-07` | Intent-before-external-mutation: static `assertGroundedExternalMutations` + dynamic `op == 2u8` flags (`16`/`32`/`64`) + `DrippyServiceDO.planEffectPhase` non-SQL guard + `sql_batch` `Result<bool, PlanErr>` + `@drippy.ungrounded_ok` preserving `auth="optional"` | `cli/codegen-blood.mjs`, `runtime/blood/drippy_service_policy.blood`, `runtime/worker/service-do.ts`, `runtime/worker/service-sql-driver.ts`, `cli/codegen-worker.mjs` | `tests/v21-kernel/kernel-v21.test.mjs`, `tests/v21-do/do-v21.test.mjs`, `tests/v21-integration/integration-v21.test.mjs` |
| `#8` | `HF-08` | Durable Phase A `IN_FLIGHT` (`status = -1`) idempotency lease (`409 IDEMPOTENCY_IN_PROGRESS` / `503 RECONCILIATION_REQUIRED`) + partial-failure lease expiration (`kv_delete` opcode 3 + full `settled` scan) + standalone Blood `pkg/verify` model (`3` `verify.breaks` mutants caught) | `runtime/worker/service-do.ts`, `tests/v21-do/models/lease_model_test.blood` | `tests/v21-do/do-v21.test.mjs`, `tests/v21-do/models` (`1/1`) |
| `#9` | `HF-09` | Built-in `DrippyServiceDO.alarm()` outbox & reconciliation pump driven by zero-`std.Json` binary `op == 3u8` (`__drippy_rt_svc_plan_outbox_step`) + retention pruning of expired `delivered` outbox & `committed` journal rows | `runtime/worker/service-do.ts`, `runtime/worker/wasm-bridge-core.ts`, `runtime/blood/drippy_service_policy.blood` | `tests/v21-do/do-v21.test.mjs`, `runtime/blood/runtime_tests.blood` |
| `#10` | `HF-10` | Caller-bound `allowedCallers` (`403 RPC_CALLER_UNAUTHORIZED`) + automatic per-hop `Idempotency-Key: rpc:<op>:<span_id>` + live Miniflare replay deduplication | `cli/codegen-worker.mjs`, `runtime/worker/fabric-rpc.ts`, `runtime/worker/service-rpc-driver.ts` | `tests/v21-rpc/rpc-v21.test.mjs` |
| `#11` | `HF-11` | Pre-async SQLite write staging & atomic commit/rollback + `read-after-write` guard in `profile="verified"` + `sawAnyAsyncEffect` journaling distinction | `runtime/worker/service-do.ts` | `tests/v21-do/do-v21.test.mjs`, `tests/v2-state/state-v2.test.mjs` |
| `#12` | `HF-12` | Tenant-scoped `edgeReadBudgets` + `profile="verified"` DO routing (while preserving `DRIPPY_EDGE_READ_FAST_PATH !== "false"` on `profile="standard"` per v1.4.0 `hardening.e2e.test.mjs` Test 11) | `runtime/worker/service-do.ts` | `tests/v21-do/do-v21.test.mjs`, `tests/hardening.e2e.test.mjs` |
| `#13` | `HF-13` | Transitive callee `actualBudgetSpent` settlement + upward fabrication clamp + non-`isMultiRpc` mixed-batch `sliceBudget` fix | `runtime/worker/service-rpc-driver.ts`, `runtime/worker/service-do.ts` | `tests/v21-rpc/rpc-v21.test.mjs`, `tests/v21-do/do-v21.test.mjs`, `tests/mesh-runtime/commerce-fabric.e2e.test.mjs` |
| `#14` | `HF-14` | `O_CREAT|O_EXCL` lockfiles (`EVIDENCE_LOCK_TIMEOUT` + stale/dead-PID reclamation), out-of-workspace `node:crypto` Ed25519 signing, `fsyncSync` before `renameSync`, `services/*/.drippy` + `runtime/*.ts` + `cloudflare.config*.ts` inventory hashing, governed deploy preflight ordering & verified `--skip-preflight` block | `cli/evidence/signing.mjs`, `cli/evidence/store.mjs`, `cli/evidence/preflight.mjs`, `cli/index.mjs`, `cli/mcp-server.mjs` | `tests/v21-evidence/evidence-v21.test.mjs`, `tests/v21-integration/integration-v21.test.mjs` |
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

### Core Runtime WASM (`worker/dist/drippy.wasm`)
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
- **Round 4** (`rev_20261230134529_74f4ea234105` on `9154d09`, `release_gate: "needs_fixes"`, score `6/10`): Surfaced 5 High, 4 Medium, 5 Low; remediated in `ea1f624` (note: `DRIPPY_EDGE_READ_FAST_PATH !== "false"` on `standard` intentionally kept per v1.4.0 Test 11). *(Round 3 `rev_20261230134517_668bee33ca36` was an accidental placeholder superseded by Round 4.)*
- **Round 5** (`rev_20261230195846_0c86473cca71` on `ea1f624`, `finalRelease: true`, `release_gate: "pass"`, calibrated score **`9/10`**, **`0` High**, **`14/14` prior findings resolved**, blind AI grade `grade_20261230195846_df08e56cbd6b`):
  - `benchmark-test-honesty` (Helium): `pass` (`9/10`, 1 low nit)
  - `wasm-abi-perf` (Helium): `pass` (`10/10`, 0 findings)
  - `edge-ops-durability` (Helium): `pass` (`10/10`, 0 findings)
  - `anchor-judge` (Carbon High): `0` High, 2 Medium residual edge cases (`kv_delete` opcode 3 vs `kv_cache_fill` opcode 4 in `isMutatingAsyncEffect`; scanning full `settled` array before early return in `executeAsyncEffectBatch`)
- **Post-Round-5 polish (`d6505d6`)**: Closed both Medium residual edge cases and the 1 low `registerSqlDriver` `finally` restore nit, with dedicated regression tests in `tests/v21-do/do-v21.test.mjs` (`17/17 PASS`) and `tests/v2-state/state-v2.test.mjs` (`13/13 PASS`).
