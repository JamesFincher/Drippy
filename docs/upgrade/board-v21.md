# BloodWorker 2.1 · Hardened Fabric & Zero-Drift Kernel — Execution Board

- **Base branch**: `v2/verified-fabric` (`185670c233ade6c593fb633328b1ec25a0928f2d`)
- **Working branch**: `v2.1/hardened-fabric`
- **Final code commit**: `d6505d6328bf24c6853b68044c0ac6948f23b114` (`d6505d6`; full `verify:release` 31/31 certified on `ea1f624` + Round 5 2-line residual fixes in `d6505d6` verified via `tsc`, `do-v21` 17/17, `state-v2` 13/13)
- **Spec**: `upgradespec-v2.1.md` (items `#1–#15`, controls `HF-01..HF-15`)
- **Review series**: `series_20261230122015_8128a8107b67` (Round 1 -> Round 4 -> Round 5 `release_gate: "pass"`, calibrated score `9/10`, `0` High findings, blind AI grade `grade_20261230195846_df08e56cbd6b`)
- **Release Journal**: [CHANGE_JOURNAL.md](../CHANGE_JOURNAL.md)

## Phase Status

| Phase | Status | Notes |
|---|---|---|
| Step 0 | DONE | Round 1 `panel_synthesize`, cleaned `/tmp`, removed mismatched root `.bloodworker/design.lock`, added `verify-release.mjs` stdout guards (`185670c`) |
| P0 | DONE | Single-source `capOpcodes` + bidirectional `emit-ts-abi.mjs --check`, `BindingEffectResult`/`PrintedServiceConfig` freeze, compact `eval_service_policy` `op == 3u8` outbox arm, `@drippy.ungrounded_ok`, lock hardening (`3b1cc5f`, `18e736c`) |
| P1/P2 | DONE | 6 isolated worktrees (`Q`, `S`, `R`, `K`, `C`, `D`) implemented & merged cleanly with 0 conflicts (`01d1aa7`..`2d7965b`) |
| P3 | DONE | `tsc-cli` (`checkJs: true`) 0 errors, HF-07 runtime flag wiring, RPC mixed-batch `sliceBudget` fix, commerce/live-mutant parity, `verify.sh` + `verify-release.mjs` integration (`0a2093d`, `9154d09`) |
| P4 | DONE | `emit-ts-abi --check` 0 drift, `test:v21` 79/79, `verify.sh` 15/15 (`compound audit 100/100`), `verify:release` 31/31 (incl. unpacked tarball smoke & Final Acceptance Question), `bench-workerd.mjs` 52× router speedup, Round 4 remediation (`ea1f624`), Round 5 convergence review `pass` (`9/10`, `0` High), Round 5 residual fixes (`d6505d6`) |

## Item & Control Matrix (#1–#15)

| # | Queue | Control | Status | Implementation & Verification Evidence |
|---|---|---|---|---|
| #1 | K | `HF-01` | DONE | Closed Blood `Route<Idx>Response` + `@derive(Copy, Show)` + refinement constructors (`cli/codegen-blood.mjs`, `cli/codegen-contracts.mjs`); `tests/v21-kernel/kernel-v21.test.mjs` |
| #2 | P0 | `HF-02` | DONE | Single-source `capOpcodes` across domains `1..10` in `runtime/protocol.json` + bidirectional brace-parsed `scripts/emit-ts-abi.mjs --check` (`0` drift); `tests/v21-integration/integration-v21.test.mjs` |
| #3 | Q | `HF-03` | DONE | `tsconfig.cli.json` (`checkJs: true`, `0` errors) + `scripts/check-floating-promises.mjs` (`0` findings across 35 files); `tests/v21-hygiene/hygiene-v21.test.mjs` |
| #4 | S | `HF-04` | DONE | `cli/sql-verify.mjs` (`verifyServiceSqlSync` via `node:sqlite`, additive `migrationsDir` discovery, runs before `finalizeVerificationRun`) + logical `SELECT changes()` separation; `tests/v21-sql/sql-v21.test.mjs`, `tests/v21-integration/integration-v21.test.mjs` |
| #5 | K | `HF-05` | DONE | Sub-namespace `TenantSeal` + opaque `DrippyTenant` + sentinel `"global"`/`"*"` rejection + `x-drippy-verified-tenant` injection (`runtime/blood/drippy_sdk.blood`, `cli/codegen-blood.mjs`, `runtime/worker/service-do.ts`); `tests/v21-kernel/kernel-v21.test.mjs` |
| #6 | Q | `HF-06` | DONE | `scripts/check-package-boundaries.mjs` (`0` violations across 53 shipped files) + decoupled `cli/scenarios/builtins.mjs` + unpacked `npm pack` tarball smoke outside repo; `tests/v21-hygiene/hygiene-v21.test.mjs` |
| #7 | K | `HF-07` | DONE | Static `assertGroundedExternalMutations` + dynamic `op == 2u8` flags (`16`/`32`/`64`) + `DrippyServiceDO.planEffectPhase` non-SQL guard + `Result<bool, PlanErr>` `sql_batch` (`TRAMPOLINE_UNGROUNDED_MUTATION`); `tests/v21-kernel/kernel-v21.test.mjs`, `tests/v21-do/do-v21.test.mjs`, `tests/v21-integration/integration-v21.test.mjs` |
| #8 | D | `HF-08` | DONE | Durable `IN_FLIGHT` (`status = -1`) idempotency lease (`409 IDEMPOTENCY_IN_PROGRESS` / `503 RECONCILIATION_REQUIRED`) + partial-failure lease expiration (incl. `kv_delete` opcode 3 & full `settled` scan) + Blood `pkg/verify` model (`3` `verify.breaks` mutants caught); `tests/v21-do/do-v21.test.mjs`, `tests/v21-do/models/lease_model_test.blood` |
| #9 | D | `HF-09` | DONE | `DrippyServiceDO.alarm()` outbox & reconciliation pump via binary `op == 3u8` + retention pruning of expired `delivered` outbox & `committed` journal rows; `tests/v21-do/do-v21.test.mjs`, `runtime/blood/drippy_service_policy.blood` |
| #10 | C | `HF-10` | DONE | Caller-bound `allowedCallers` (`403 RPC_CALLER_UNAUTHORIZED`) + auto `rpc:<op>:<span_id>` per-hop idempotency + live Miniflare replay dedup; `tests/v21-rpc/rpc-v21.test.mjs` |
| #11 | D | `HF-11` | DONE | Pre-async SQLite write staging / rollback atomicity + `read-after-write` guard in `profile="verified"` + `sawAnyAsyncEffect` journaling distinction; `tests/v21-do/do-v21.test.mjs`, `tests/v2-state/state-v2.test.mjs` |
| #12 | D | `HF-12` | DONE | Tenant-scoped `edgeReadBudgets` + `profile="verified"` DO routing (`DRIPPY_EDGE_READ_FAST_PATH !== "false"` preserved on `standard` for v1.4.0 Test 11); `tests/v21-do/do-v21.test.mjs` |
| #13 | C+D | `HF-13` | DONE | Transitive callee `actualBudgetSpent` settlement + upward fabrication clamp + non-`isMultiRpc` mixed-batch `sliceBudget` fix; `tests/v21-rpc/rpc-v21.test.mjs`, `tests/v21-do/do-v21.test.mjs`, `tests/mesh-runtime/commerce-fabric.e2e.test.mjs` |
| #14 | R | `HF-14` | DONE | `O_CREAT|O_EXCL` lockfiles + out-of-workspace `node:crypto` Ed25519 signed evidence + `fsyncSync` before `renameSync` + `services/*/.drippy` inventory hashing + governed deploy preflight ordering & verified `--skip-preflight` block; `tests/v21-evidence/evidence-v21.test.mjs`, `tests/v21-integration/integration-v21.test.mjs` |
| #15 | C+D | `HF-15` | DONE | Public-route lineage preservation (`traceId`/`operationId`) + 32 MB WASM linear-memory recycling between requests; `tests/v21-rpc/rpc-v21.test.mjs`, `tests/v21-do/do-v21.test.mjs` |
