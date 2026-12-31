# BloodWorker 2.0 · Verified Fabric — Upgrade Board

- **Base Commit**: `3d53389d1acedd016e65ea335e04dffefb5b0f00` (`main`, tag `v1.4.0`)
- **Integration Branch**: `v2/verified-fabric`
- **Interface Revision**: `v2.0.0-p1` (FROZEN after Wave 1 merge: Design IR v1, Obligation, Packet, Capability, Evidence, Hermes Boundary schemas)
- **Preserved Untracked Directories**: `bakeoff/`, `gauntlet/` (do not modify or clean)
- **Local Authority Boundary**: No remote pushes, tags, npm publish, cloud writes, or paid provider calls.

## Toolchain & Baseline Measurements

| Item | Value |
|---|---|
| OS / Arch | `darwin` / `arm64` |
| Node.js | `v26.12.1` (`/Users/james/.local/share/mise/installs/node/26.12.1/bin/node`, `node:sqlite` supported) |
| Blood | `0.0.25` (`/Users/james/.blood/bin/blood`, store vintage `#e480e909`) |
| `pkg/verify` | `427981f4d5a53da52eaa1f70b75170bd23c2de46` (cached `aba798d9b2015ce8b0b00bd7c4b261c4eb4dce4e5ebe5681493b44d6226e4b0a`) |
| Clang / LLD | Apple clang `21.0.0` (`wasm32` supported) / Homebrew LLD `23.1.8` (`/opt/homebrew/bin/wasm-ld`) |
| Wrangler / Miniflare | `4.152.0` (`miniflare` resolvable via `createRequire` from Wrangler `package.json`) |
| Python | `3.12.15` |
| `cf` CLI | `v1.3.0` |
| `compound` | `/Users/james/.local/bin/compound` |
| Reference `worker/dist/bloodworker.wasm` | Checked-in: `1,129,731` B raw (`376,110` B gzip); Regenerated: `1,129,731` B raw (`376,110` B gzip) (exact match; note `build-wasm.sh` reused cached artifact timestamp `Dec 30 00:29`) |
| Companion Archives | `GateCheck-BloodWorker.zip`, `SeatLab-BloodWorker.zip` **not present on local disk**; fixtures will be reconstructed from `upgradespec.md` §§04–09 and labeled `provenance: "reconstructed_from_upgradespec_v2"` |

## Exclusive Queue Ownership

| Queue | Branch / Worktree | Owned Write Paths | Status |
|---|---|---|---|
| Coordinator | `v2/verified-fabric` (`/Users/james/code/BloodWorker`) | `cli/version.mjs`, `package.json`, `package-lock.json`, `.github/workflows/verify.yml`, `runtime/protocol.json`, `runtime/worker/blood-abi.generated.ts`, `cli/index.mjs`, `cli/mcp-server.mjs`, `cli/provision.mjs`, `cli/guides.mjs`, `skills/**`, `install.sh`, `blood-core/**`, `worker/src/**`, `.bloodworker/design.lock`, `docs/upgrade/board.md`, `docs/CHANGE_JOURNAL.md`, `scripts/verify.sh`, `scripts/verify-release.mjs` | P0 complete |
| A · Design | `v2/queue-a` (merged `ed119ea`) | `cli/parser.mjs`, `cli/design/**`, `tests/v2-design/**` | DONE (17/17) |
| B · Contracts | `v2/queue-b` (`/tmp/bloodworker-v2-wt/b`) | `cli/codegen-blood.mjs`, `cli/codegen-contracts.mjs`, `tests/v2-contracts/**` | Dispatched (Wave 2) |
| C · Fabric | `v2/queue-c` (`/tmp/bloodworker-v2-wt/c`) | `cli/fabric.mjs`, `cli/codegen-worker.mjs`, `runtime/worker/fabric-rpc.ts`, `runtime/worker/service-rpc-driver.ts`, `runtime/blood/bw_rpc_policy.blood`, `tests/v2-fabric/**` | Dispatched (Wave 2) |
| D · State | `v2/queue-d` (`/tmp/bloodworker-v2-wt/d`) | `runtime/worker/service-do.ts`, `runtime/worker/service-sql-driver.ts`, `runtime/worker/shard-do.ts`, `runtime/blood/bw_service_policy.blood`, `runtime/blood/bw_sdk.blood`, `tests/v2-state/**` | Dispatched (Wave 2) |
| E · Runtime | `v2/queue-e` (`a791a00`) + `v2/queue-e3` (`503b959`) | `cli/scenarios/**`, `cli/capabilities/**`, `tests/mesh-runtime/**`, `tests/regression/live-mutants.e2e.test.mjs` | DONE (6/6 hops + 22/22 live mutants, SL-HISTORY 773/816, SIGKILL, GC-01/04) |
| F · Regressions | `v2/queue-f` (merged `5fff95e`) | `tests/regression/**`, `examples/verified-commerce-fabric/**`, `runtime/blood/runtime_tests.blood` | DONE (15/15 + 4/4 models, Wave 3 queued) |
| G · Compatibility | `v2/queue-g` (`/tmp/bloodworker-v2-wt/g`) | `cli/diff.mjs`, `cli/migrations/**`, `tests/v2-migrations/**` | Dispatched (Wave 2) |
| R · Evidence | `v2/queue-r` (merged `82d27ab`) | `cli/doctor.mjs`, `cli/evidence/**`, `tests/v2-evidence/**` | DONE (8/8) |

## Checkpoints

| Checkpoint | Status | Notes |
|---|---|---|
| P0 · Baseline | DONE | `runtime/protocol.json` updated (+5 v2 error codes), ABI regenerated, baseline captured (`tests/v2-evidence/baseline-capture.json`) |
| P1 · Shared contract | DONE | Wave 1 merged (`A`, `E`, `F`, `R`), schemas frozen at `v2.0.0-p1` |
| P2 · Vertical slice | DONE | Wave 2 merged (`B`, `C`, `D`, `G`), 70/70 v2 tests pass, `verifyFabricWorkspaceLive` passes connected `gateway->relay->leaf` & rejects disconnected `leaf` (`PEER_MISSING`) |
| P3 · Coverage | DONE | Full FAB-01..14, Slappcard, GC/SL (22/22 live mutants), migrations, self-hosted intake (`commerce-fabric.e2e.test.mjs` 2/2, `live-mutants.e2e.test.mjs` 22/22) |
| P4 · Candidate | DONE | Upgraded through BloodWorker 2.1 (`v2.1/hardened-fabric`); see [board-v21.md](./board-v21.md) and [CHANGE_JOURNAL.md](../CHANGE_JOURNAL.md) |
