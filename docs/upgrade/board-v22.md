# BloodWorker 2.2 · Verified Fabric (`BW-022` Draft 3) — Parallel Execution Board

- **Base branch / SHA**: `main` @ `8de6fb8cf73a0086c628cc2bdb315e9cc396640c` (`v2.1.0`)
- **Integration branch**: `v2.2/verified-fabric`
- **Spec**: [BloodWorker-2.2-Verified-Fabric-Draft-3.md](../specs/BloodWorker-2.2-Verified-Fabric-Draft-3.md)
- **Contract schema version**: `1` (`cli/bw22/contracts.mjs`, `cli/design/schemas/bw22-contracts.v1.schema.json`)
- **Preserved untracked directories**: `bakeoff/`, `gauntlet/` (never touch or clean)

## G0 Baseline Inventory Confirmation (`8de6fb8`)

| Inspected Baseline Area | Confirmed Symbols & Reuse Decision |
|---|---|
| `cli/design/{ir,lock}.mjs`, `design-ir.v1.schema.json` | Confirmed `canonicalJson`, `sha256Hex`, `compileDesignIr`, `verifyDesignLock`, `detectWeakening` (`OBLIGATION_REMOVED`, bounds, assumptions, reviewPolicy). Reused directly by `@compiler` and `@rules`. |
| `cli/evidence/{signing,store,preflight}.mjs` | Confirmed `O_CREAT|O_EXCL` lockfiles, `fsyncSync` atomic writes, out-of-workspace Ed25519 keys, `computeCandidateInventory()` hashing `services/*/.bw`. Extended by `@release` with target-pinned release public keys, 24h expiry, target lock, and zero-rebuild upload verification. |
| `runtime/worker/{service-do,fabric-rpc,service-rpc-driver,service-sql-driver}.ts` | Confirmed `BwTenant` seals, closed `Route<Idx>Response`, `TRAMPOLINE_UNGROUNDED_MUTATION`, `status = -1` `IN_FLIGHT` leases, `alarm()` pump, and auto `rpc:<op>:<span_id>` idempotency. Frozen `PrintedWorkflowSpec` at G0; `@runtime` adds SQLite `bw_workflow_{instances,attempts,reviews}` pre-dispatch counter persistence & outcome discriminant validation. |
| `cli/scenarios/mesh-runner.mjs`, `cli/{index,mcp-server}.mjs` | Confirmed persistent DO SQLite across `mesh.restart()` and existing `plan`, `verify`, `diagnose`, `scenario run`, `release check`, `deploy` envelope (`ok`, `status`, `runId`, `gates`, `localCandidate`). Reused by `@runtime` and `@interfaces`. |
| `cli/{fabric,parser}.mjs` | Confirmed `handle_<id>` -> `<id>` route normalization, `@bloodworker.saga` parsing, and `deployFabricWorkspace` rebuild path (`cli/fabric.mjs:2197`) to bypass under `--verified-run`. |

## Exclusive Write Map (G1 Parallel Worktrees)

| Role | Branch / Worktree | Exclusive Write Paths | Acceptance Targets |
|---|---|---|---|
| `@compiler` | `bw22/compiler` (`/tmp/bloodworker-bw22-wt/compiler`) | `cli/bw22/compiler.mjs`, additive hooks in `cli/parser.mjs`, `tests/v22-compiler/` | `T01` (graph/saga), `T02`, `T03`, `T11` |
| `@rules` | `bw22/rules` (`/tmp/bloodworker-bw22-wt/rules`) | `cli/bw22/rules.mjs`, `tests/v22-rules/` | `T01` (rules), `T08`, `--migrate-scan` |
| `@model` | `bw22/model` (`/tmp/bloodworker-bw22-wt/model`) | `cli/bw22/model.mjs`, `tests/v22-model/` | Dual Blood `pkg/verify` + BFS schedule explorer, `T07` (model) |
| `@runtime` | `bw22/runtime` (`/tmp/bloodworker-bw22-wt/runtime`) | `cli/bw22/runtime.mjs`, `runtime/worker/service-do.ts` (workflow SQLite/RPC hooks), `examples/verified-allocation-fabric/services/**`, `examples/verified-allocation-fabric/scenarios.mjs`, `tests/v22-runtime/` | `T04`, `T05`, `T06` (all 6 `ALLOC-01..06` mutants), `T07` (host-model) |
| `@release` | `bw22/release` (`/tmp/bloodworker-bw22-wt/release`) | `cli/bw22/release.mjs`, `tests/v22-release/` | `T07` (evidence), `T09`, `T10`, `T12` |
| `@interfaces` | `bw22/interfaces` (`/tmp/bloodworker-bw22-wt/interfaces`) | `cli/bw22/interfaces.mjs`, `cli/bw22/repair-bench.mjs`, `docs/MIGRATION-v2.2.md`, `tests/v22-interfaces/` (+ G3-only wiring of `cli/{fabric,index,mcp-server,codegen-worker}.mjs`) | `T13`, `T14` harness |
| `@verifier` | `bw22/verifier` (`/tmp/bloodworker-bw22-wt/verifier`) | `tests/v22-acceptance/` ONLY (strictly zero edits to `cli/`, `runtime/`, `examples/`, or lockfiles) | Independent `T01–T14` acceptance suite & oracles |

## Gate & Board Log

- **G0 (`2026-12-30T21:14Z`)**: Frozen `cli/bw22/contracts.mjs`, `cli/design/schemas/bw22-contracts.v1.schema.json`, `cli/bw22/fixtures/samples.json`, `PrintedWorkflowSpec` in `runtime/worker/service-do.ts`, workflow system DDL in `cli/sql-verify.mjs`, and `examples/verified-allocation-fabric/{fabric.blood,negatives/missing-outcome.fabric.blood}`.

### G1 Parallel Claims (`2026-12-30T21:17Z`, base=`4771aa5`)
- `CLAIM @compiler | base=4771aa5 | writes=cli/bw22/compiler.mjs,cli/parser.mjs,tests/v22-compiler/ | reads=cli/bw22/contracts.mjs | tests=node --test tests/v22-compiler/compiler-v22.test.mjs`
- `CLAIM @rules | base=4771aa5 | writes=cli/bw22/rules.mjs,tests/v22-rules/ | reads=cli/bw22/contracts.mjs | tests=node --test tests/v22-rules/rules-v22.test.mjs`
- `CLAIM @model | base=4771aa5 | writes=cli/bw22/model.mjs,tests/v22-model/ | reads=cli/bw22/contracts.mjs | tests=node --test tests/v22-model/model-v22.test.mjs`
- `CLAIM @runtime | base=4771aa5 | writes=cli/bw22/runtime.mjs,runtime/worker/service-do.ts,examples/verified-allocation-fabric/{services,scenarios.mjs},tests/v22-runtime/ | reads=cli/bw22/contracts.mjs | tests=node --test tests/v22-runtime/runtime-v22.test.mjs`
- `CLAIM @release | base=4771aa5 | writes=cli/bw22/release.mjs,tests/v22-release/ | reads=cli/bw22/contracts.mjs | tests=node --test tests/v22-release/release-v22.test.mjs`
- `CLAIM @interfaces | base=4771aa5 | writes=cli/bw22/interfaces.mjs,cli/bw22/repair-bench.mjs,docs/MIGRATION-v2.2.md,tests/v22-interfaces/ | reads=cli/bw22/contracts.mjs | tests=node --test tests/v22-interfaces/interfaces-v22.test.mjs`
- `CLAIM @verifier | base=4771aa5 | writes=tests/v22-acceptance/ | reads=docs/specs/BloodWorker-2.2-Verified-Fabric-Draft-3.md,cli/bw22/contracts.mjs | tests=node --test tests/v22-acceptance/t01-t14.acceptance.test.mjs`

### G1 Parallel Completions (`READY`)
- `2026-12-30T21:31:49Z` · `READY @interfaces | rev=b87507b | schema=1 | tests=7/7 PASS (interfaces-v22.test.mjs)`
- `2026-12-30T21:33:17Z` · `READY @verifier | rev=27148d7 | schema=1 | tests=10/10 Layer A PASS + Layer B T01-T14 suite (t01-t14.acceptance.test.mjs)`
- `2026-12-30T21:33:29Z` · `READY @release | rev=e3b70c7 | schema=1 | tests=9/9 PASS (release-v22.test.mjs)`
- `2026-12-30T21:33:53Z` · `READY @rules | rev=8996a44 | schema=1 | tests=12/12 PASS (rules-v22.test.mjs)`
- `2026-12-30T21:38:23Z` · `READY @model | rev=cabd48d | schema=1 | tests=8/8 PASS (model-v22.test.mjs, blood pkg/verify + 576-state BFS)`
- `2026-12-30T21:38:34Z` · `READY @compiler | rev=7bbe27c | schema=1 | tests=15/15 PASS (compiler-v22.test.mjs)`
- `2026-12-30T22:03:50Z` · `READY @runtime | rev=f6072b5 | schema=1 | tests=9/9 PASS (runtime-v22.test.mjs) + 17/17 do-v21 + 13/13 state-v2`

### G2 & G3 Assembly (`2026-12-30T22:28Z`)
- Merged `bw22/compiler` (`7bbe27c`) -> `bw22/rules` (`8996a44`) -> `bw22/model` (`cabd48d`) -> `bw22/runtime` (`f6072b5`) -> `bw22/release` (`e3b70c7`) -> `bw22/interfaces` (`b87507b`) -> `bw22/verifier` (`27148d7`) onto `v2.2/verified-fabric` with zero merge conflicts and zero edits to `tests/v22-acceptance/**`.
- Reconciled G2 pairwise producer/consumer calling conventions across `cli/bw22/{compiler,rules,model,runtime,release,interfaces,repair-bench}.mjs` and `cli/evidence/preflight.mjs`.
- Wired G3 registration points in `cli/codegen-worker.mjs`, `cli/fabric.mjs`, `cli/index.mjs`, `cli/mcp-server.mjs`, `examples/verified-allocation-fabric/{scenarios.mjs,.bloodworker/design.lock}`, `package.json` (`test:v22`), and `scripts/verify-release.mjs`.
- Static & fast unit gates at G3: `tsc --noEmit` PASS, `tsc -p tsconfig.cli.json --noEmit` PASS, `check-floating-promises` PASS (`0` findings), `check-package-boundaries` PASS (`0` violations), `compound audit .` `100/100`, fast unit suites `51/51` PASS.

### G4 Independent Verification, Live Benchmarks & Release Certification (`2026-12-30T22:40Z` – `2026-12-31T02:41Z`)
- **G4b (`T14` Live Smaller-Model Repair Benchmark — `PASS`)**:
  - Report: [bw22-t14-repair-report.json](../benchmarks/bw22-t14-repair-report.json).
  - Seeded `ALLOC-03` handler defect into isolated workspace with out-of-workspace Ed25519 Design Authority key `b97cdf161c98f3d0`; initial `workerd` run failed (`HTTP 500 BW_RUNTIME_UNFINISHED_WORKFLOW`); live smaller model (`gemini-4-hydrogen-tiered-high`) repaired `services/coordinator/service.blood` on **Attempt 1** (`35,450 ms`, `293,766` tokens, `\$0.018594` est) with `design_intact: true` and `6/6` post-repair `ALLOC-01..06` obligations passing on `workerd`.
- **G4c (Live Disposable Cloudflare Zero-Rebuild Promotion & Teardown — `PASS`)**:
  - Report: [bw22-g4c-disposable-promotion.json](../benchmarks/bw22-g4c-disposable-promotion.json).
  - Rejected run: `run_20261230T224200Z_000001_a48273` (`verdict: "failed"`, `exitCode: 1`, failed `ALLOC-02, ALLOC-03`).
  - Passing run: `run_20261230T224233Z_000001_6c5ca4` (`verdict: "pass"`, `exitCode: 0`), promoted live to Cloudflare account `193c924485dc7e3450dc6f9e921126b7` via `--verified-run` with **`rebuilt: false`**, **`buildCalls: 0`**, **`uploadCalls: 2`**, **`promotedAll: true`**:
    - `disp-bw22-resource`: Version ID `a1be709d-1372-47df-a7c1-c78f112f22a3`
    - `disp-bw22-coordinator`: Version ID `087359d1-3da7-4d24-ba14-ab58e30a68d7`
  - Live HTTPS verification passed (`/health` HTTP `200`, initial allocation HTTP `200` `{"outcome":"committed","replayed":false}`, duplicate replay HTTP `200` `{"outcome":"committed","replayed":true}`), followed by verified worker teardown (`deleted: true`).
- **G4a (Independent Read-Only `@verifier` Sign-Off — `PASS`)**:
  - Round 1 (`26cbfc8`) -> `RETURN` (`R1–R4`); Round 2 (`e6cb81e`) -> closed `R2`/`R4` (`12/14` `PASS`); Round 3 (`7a443ab`) -> closed `R3` (`13/14` `PASS`); Round 4 (`2922fc9`) -> **`PASS` across all `14/14` (`T01–T14`) and all `R1–R4`**, with `git diff 27148d7 -- tests/v22-acceptance/` == **`0` bytes**.
- **Full Release Gate & Blind Compound Multi-Model Panel (`PASS`)**:
  - Certified code SHA: `caa34dd8debdc39ac756c55a81c28ac8cfc163b4` (`v2.2.0`).
  - `npm run verify:release`: **`38/38` steps `PASS` (`0` failed)** (`873s`, covering all 15 `scripts/verify.sh` gates + Blood `pkg/verify` models + all v2.0, v2.1, and v2.2 suites + unpacked `npm pack` smoke + Final Acceptance Question).
  - Independent Compound Review Series `series_20261231015505_84ba29c065c0` (Helium domain lenses + `Gemini Carbon (High)` Anchor Judge): Round 3 final synthesis `rev_20261231024117_da4490ad0e0e` -> **`release_gate: "pass"`**, calibrated score **`10/10`**, **`0` High**, **`0` Medium**, **`17/17` prior findings resolved** (`grade_20261231024117_e41e5d9ce083`).

## §6.5 Handoff Reference: Replay, Limits & Rollback

### Deterministic Replay Procedure
```sh
# 1. Compile canonical FabricGraph, ObligationPlan, and migration preview
bloodworker plan examples/verified-allocation-fabric --fabric --json
bloodworker plan examples/verified-allocation-fabric --fabric --migrate-scan --json

# 2. Run full Verified Fabric pipeline (Blood pkg/verify + 576-state BFS + workerd + 6-mutant suite + signed manifest)
bloodworker verify examples/verified-allocation-fabric --fabric --profile verified --strict --e2e --json

# 3. Inspect run diagnostics, replay an individual fault schedule, and check simulated prod policy
bloodworker diagnose --run <RUN_ID> --target examples/verified-allocation-fabric --json
bloodworker scenario run ALLOC-CTRL-COMMIT-REPLAY-RELEASE --seed 101 --target examples/verified-allocation-fabric --json
bloodworker release check --run <RUN_ID> --dir examples/verified-allocation-fabric --target prod --simulate-prod --json
```

### Verification Limits
- **Bounded model bounds**: Proofs hold within declared finite bounds (`max_mutating_attempts=3`, `max_lookup_attempts=2`, `callers=2`, `tenants=2`, `max_deliveries=2`, `restarts=1`, `lost_responses=1`, `capacity=1`, `576` reachable states explored exhaustively; unbounded multi-unit pools or >3 mutating retries require raised bounds and re-verification).
- **Cryptographic trust boundary**: Ed25519 signature verification (`node:crypto`) and Cloudflare Web Crypto auth run outside Blood WASM (never using pre-alpha Blood `std.crypto` or `pkg/tls`).

### Rollback Procedure
- **Data-compatible Worker rollback**: Re-promote the prior verified run's immutable signed manifest with zero rebuilds (`bloodworker deploy --fabric --env <target> --verified-run <PRIOR_RUN_ID>`) or roll back individual Workers in reverse topological order (callers before callees) via `npx wrangler rollback --name <worker>`.
- **Interrupted or data-incompatible migration rollback**: `promoteVerifiedRelease` automatically halts mid-rollout on failure; for data-compatible bridges it rolls back updated Workers automatically, and for data-incompatible schema steps it keeps the maintenance/traffic fence closed and emits the rehearsed recovery plan (`BW_ROLLOUT_INTERRUPTED_RECOVERY`) before reopening traffic.
