# Migrating to BloodWorker 2.2 · Verified Fabric

BloodWorker 2.2 (`BW-022`) extends the 2.1.0 compiler, bounded-model explorer, `workerd` scenario mesh, and release gate so multi-service Fabrics answer a single pre-deployment question:

> **Does this exact build satisfy every required rule for this target, under the assumptions we recorded?**

Existing v1, v2.0, and v2.1 projects remain compatible without mandatory production changes. Enforcement applies immediately only to targets explicitly enrolled in verified production.

---

## 1. `--strict` Verification vs `profile="verified"`

Use `--strict` during incremental development and CI lint checks; declare `profile="verified"` when enrolling a service or multi-service Fabric in contract-governed release gating.

| Dimension | `--strict` (Command Flag) | `profile="verified"` (Contract Policy) |
|---|---|---|
| **Where configured** | CLI / MCP invocation (`bloodworker verify --strict`) | Declared in `fabric.blood` / `service.blood` (`@bloodworker.fabric ... profile="verified"`) |
| **Design lock** | Validates `.bloodworker/design.lock` if present; permits unlocked legacy projects | Requires an `approved`, Design-Authority-signed `.bloodworker/design.lock` |
| **Workflow transitions** | Reports static type, scope, and outcome warnings as errors | Requires closed callee outcome coverage, mandatory `unknown` reconciliation branch, and bounded persisted attempt budgets |
| **Evidence requirements** | Fast static + optional `--e2e` runtime checks | Every mandatory rule must pass all declared evidence types (`bounded_model`, `workerd`, `persisted_state`, `mutation`) with zero waivers and zero fixture evidence |
| **Deployment path** | Standard build-and-deploy on non-governed targets | Requires `--verified-run <RUN_ID>` uploading the exact verified SHA-256 bytes with zero rebuilds |

---

## 2. Canonical `@bloodworker.*` Directives, Legacy Aliases, and `@bloodworker.saga` Lowering

BloodWorker 2.2 keeps legacy `@bloodworker.*` and `@bw.*` directive prefixes readable and produces identical normalized `designDigest` / `graph_digest` hashes across equivalent aliases. Emit canonical `@bloodworker.*` names in new specs, generated templates, and agent prompts.

| Legacy Alias (`<= 2.1`) | Canonical `2.2` Directive | Notes |
|---|---|---|
| `@bloodworker.fabric` / `@bw.fabric` | `@bloodworker.fabric` | Supports `profile="verified"` and `tenant_key="tenant_id"` |
| `@bloodworker.service_ref` / `@bw.service_ref` | `@bloodworker.service_ref` | Binds named service directory into Fabric graph |
| `@bloodworker.edge` / `@bw.edge` | `@bloodworker.edge` | Requires explicit `scopes="read_only,mutating"` for mutating RPC hops |
| `@bloodworker.obligation` / `@bw.obligation` | `@bloodworker.obligation` | Protected against removal or bound reduction by coding agents |
| *(new in 2.2)* | `@bloodworker.workflow` | Declares initial/terminal/recovery states and `max_mutating_attempts` / `max_lookup_attempts` |
| *(new in 2.2)* | `@bloodworker.transition` | Binds `<service>.<route_id>` outcomes including mandatory `unknown` branch |

### Lowering `@bloodworker.saga` to `@bloodworker.workflow`

Representable linear `@bloodworker.saga` declarations automatically lower to the same normalized workflow graph during compilation. Non-equivalent branching sagas emit a migration diagnostic while retaining legacy behavior outside `profile="verified"`.

**Legacy linear saga (`2.0` / `2.1`):**

```blood
// @bloodworker.saga name="allocation" steps="resource:reserve,resource:commit" compensate="resource:release"
```

**Canonical Verified Fabric workflow (`2.2`):**

```blood
// @bloodworker.workflow id="allocation" service="coordinator" max_mutating_attempts=3 max_lookup_attempts=2 initial="pending" key="tenant_id,request_id" terminal="committed,released,rejected" recovery="review"
// @bloodworker.transition id="reserve" from="pending" call="resource.reserve" outcomes="ok:held,denied:rejected,unknown:reconciling"
// @bloodworker.transition id="commit" from="held" call="resource.commit" outcomes="ok:committed,denied:releasing,unknown:reconciling"
// @bloodworker.transition id="release" from="releasing" call="resource.release" outcomes="ok:released,unknown:reconciling"
// @bloodworker.transition id="lookup" from="reconciling" call="resource.lookup" outcomes="committed:committed,held:releasing,released:released,rejected:rejected,unknown:review"
```

---

## 3. Opt-In Report-Only Migration Scan & Unified JSON Envelope

Run the report-only migration scan on any v1, v2.0, or v2.1 repository to inventory legacy aliases, `@bloodworker.saga` lowering candidates, missing `unknown` transition branches, and unresolved obligations without failing existing pipelines:

```sh
bloodworker plan --fabric --migrate-scan --json
```

### Equivalent Commands & Additive `2.2` Envelope

CLI, MCP, and CI return byte-identical decisions (`schema_version: 1`, `verdict`, deterministically sorted `diagnostics`, ordered deduplicated `blockers`, and `exitCode`) while preserving existing `2.1.0` `ok`, `status`, `runId`, `gates`, and `localCandidate` fields. Operational logs always stream to `stderr`; `stdout` emits a single JSON document.

| Existing Workflow (`v1` / `v2.0` / `v2.1`) | BloodWorker `2.2` Verified Fabric Command |
|---|---|
| `bloodworker plan --json` | `bloodworker plan --fabric --migrate-scan --json` |
| `bloodworker verify --fabric --strict --e2e --json` | `bloodworker verify --fabric --profile verified --strict --e2e --json` |
| `bloodworker diagnose --run RUN_ID` | `bloodworker diagnose --run RUN_ID --json` |
| `bloodworker scenario run SCENARIO_ID --seed 42` | `bloodworker scenario run SCENARIO_ID --run RUN_ID --seed 42 --json` |
| `bloodworker release check --run RUN_ID --target prod` | `bloodworker release check --run RUN_ID --target prod --json` |
| `bloodworker deploy --fabric --env prod` | `bloodworker deploy --fabric --env prod --verified-run RUN_ID` |

| `verdict` | CLI `exitCode` | Precedence | Meaning & Agent Routing |
|---|---|---|---|
| `pass` | `0` | `0` (lowest) | All required rules and evidence types passed for the target policy |
| `failed` | `1` | `1` | Candidate assertion or mutant check failed (`owner: "implementation"`; escalate after 3 unsuccessful repairs or 2 identical failure fingerprints) |
| `blocked` | `2` | `2` | Missing/stale/untrusted evidence, rollout incompatibility, or protected baseline drift (`owner: "design"` returns immediately to Design Authority) |
| `infra_error` | `3` | `3` (highest) | Verifier toolchain or runtime host could not execute (`owner: "infra"`; retried separately) |

---

## 4. Enrolling Production Targets & Sequential Rollout

1. **Separate Design and Release Signing Identities (Out-of-Workspace):**
   - Pin `BLOODWORKER_DESIGN_PUBLIC_KEY` in protected CI configuration to validate `.bloodworker/design.lock`. Keep the Design Authority private key outside implementation agent workspaces so candidate lock replacement fails closed.
   - Pin `BLOODWORKER_RELEASE_PUBLIC_KEY` in protected target configuration to validate CI verification manifests (`issued_at` / `expires_at` lifetime <= 24 hours, `profile="verified"`, zero waivers, zero fixture evidence).
   - Dry-run production policy in pull-request CI without live production credentials using:
     ```sh
     bloodworker release check --run RUN_ID --target prod --simulate-prod --json
     ```
     `--simulate-prod` evaluates full production policy against a pinned test public key while keeping `authorizesLiveProduction: false` (no local flag can authorize a live production deploy).

2. **No-Rebuild Promotion (`--verified-run`):**
   - Package all Worker JS bundles, `.wasm` binaries, SQL migrations, and binding descriptors during verification.
   - Promote with `bloodworker deploy --fabric --env prod --verified-run RUN_ID`. Under the target lock, BloodWorker recomputes every upload artifact's SHA-256 and uploads those exact verified bytes with zero rebuild or rebundling calls.

3. **Sequential Multi-Service Rollout & Maintenance Fencing:**
   - Multi-service promotions assume non-atomic sequential upload (`old caller -> new callee` and `new caller -> old callee` coexist).
   - Incompatible mixed versions block direct promotion with `BW_ROLLOUT_INCOMPATIBLE_PAIR`.
   - Ship an **expand-and-contract bridge** supporting both contract versions until old callers retire, or supply an authorized **maintenance fence plan** with verified ingress fencing and in-flight/queue drain quiescence evidence before sequential promotion.
