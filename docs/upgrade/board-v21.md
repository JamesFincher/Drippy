# BloodWorker 2.1 · Hardened Fabric & Zero-Drift Kernel — Execution Board

- **Base branch**: `v2/verified-fabric` (`185670c233ade6c593fb633328b1ec25a0928f2d`)
- **Working branch**: `v2.1/hardened-fabric`
- **Spec**: `upgradespec-v2.1.md` (items `#1–#15`, controls `HF-01..HF-15`)
- **Review series**: `series_20261230122015_8128a8107b67` (Round 1 synthesized; Round 2 at P4)

## Phase Status

| Phase | Status | Notes |
|---|---|---|
| Step 0 | DONE | Round 1 `panel_synthesize`, killed stale reviewers, cleaned `/tmp`, committed `185670c` (removed mismatched root `.bloodworker/design.lock`, added `verify-release.mjs` stdout guards) |
| P0 | IN_PROGRESS | Item `#2` (`capOpcodes` + `emit-ts-abi.mjs`), shared `BindingEffectResult`/`PrintedServiceConfig` freeze, compact `eval_service_policy` `op == 3u8` outbox arm, `@drippy.ungrounded_ok`, lock hardening |
| P1/P2 | PENDING | 6 isolated worktrees: `K`, `C`, `D`, `S`, `R`, `Q` |
| P3 | PENDING | Merge `Q -> S -> R -> K -> C -> D`, wire `verifyServiceSql`, apply JSDoc patches, Round 1 CLI/MCP/test fixes, `verify.sh` + `verify-release.mjs` |
| P4 | PENDING | `emit-ts-abi --check`, `test:v21`, `verify.sh`, `verify:release`, tarball smoke, Round 2 blind Helium + Carbon Anchor panel, docs |

## Item & Control Matrix (#1–#15)

| # | Queue | Control | Status | Evidence |
|---|---|---|---|---|
| #1 | K | `HF-01` | PENDING | Closed Blood `Route<Idx>Response` + smart constructors |
| #2 | P0 | `HF-02` | IN_PROGRESS | Single-source `capOpcodes` in `protocol.json` + bidirectional `emit-ts-abi.mjs --check` |
| #3 | Q | `HF-03` | PENDING | `tsconfig.cli.json` (`checkJs: true`) + `scripts/check-floating-promises.mjs` |
| #4 | S | `HF-04` | PENDING | `cli/sql-verify.mjs` (`DatabaseSync(":memory:")`) + logical `SELECT changes()` |
| #5 | K | `HF-05` | PENDING | Unforgeable sub-namespace `TenantSeal` + `DrippyTenant` |
| #6 | Q | `HF-06` | PENDING | `scripts/check-package-boundaries.mjs` + decoupled `cli/scenarios/builtins.mjs` |
| #7 | K | `HF-07` | PENDING | Intent before external mutation (`TRAMPOLINE_UNGROUNDED_MUTATION`) |
| #8 | D | `HF-08` | PENDING | Durable `IN_FLIGHT` idempotency lease + `pkg/verify` mutant |
| #9 | D | `HF-09` | PENDING | `DrippyServiceDO.alarm()` outbox & reconciliation pump |
| #10 | C | `HF-10` | PENDING | Caller-bound `allowedCallers` + auto `rpc:<op>:<span_id>` idempotency |
| #11 | D | `HF-11` | PENDING | Pre-async SQLite write staging / rollback atomicity |
| #12 | D | `HF-12` | PENDING | Tenant-scoped `edgeReadBudgets` + verified DO routing |
| #13 | C+D | `HF-13` | PENDING | Transitive callee `actualBudgetSpent` settlement |
| #14 | R | `HF-14` | PENDING | `O_CREAT|O_EXCL` lockfiles + out-of-repo Ed25519 signed evidence |
| #15 | C+D | `HF-15` | PENDING | Public-route lineage fix + 32 MB WASM recycle |
