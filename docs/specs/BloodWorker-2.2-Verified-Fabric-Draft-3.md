# BloodWorker 2.2 · Verified Fabric

**Engineering proposal BW-022** · Draft 3 · 30 December 2026  
**Baseline** BloodWorker 2.1.0 with Blood 0.0.25 · **Target** Proposed minor release  
**Audience** Compiler, runtime, CLI, CI and agent integration maintainers

## Start in Google Antigravity

Make this file available in the BloodWorker repository. Open the project in the Antigravity App or CLI, type `/swarm`, press Tab and paste the brief below. If the file is outside the project root, include its actual path. Section 6 contains the full execution plan.

~~~text
Implement BW-022 Draft 3 from BloodWorker-2.2-Verified-Fabric-Draft-3.md.
Read the complete spec and repository instructions first. Coordinate six
implementation workers named compiler, model, rules, runtime, release
and interfaces, plus an independent verifier. Launch all seven roles
concurrently in isolated working copies. Give every role its section 6
brief, the spec path, base revision, owned files and acceptance tests.
Start parallel inventory immediately. Confirm the reviewed baseline at
G0 and enforce the file ownership and build gates in section 6.1.
Reuse existing implementations. Freeze shared contracts at G0.
Build concurrently against fixtures, integrate real pairs when ready,
then verify the assembled revision. Continue through G4, including fixes.
Keep protected requirements intact. Preserve existing user changes.
Work locally. Do not publish, push or deploy to production. Use only an
authorized disposable target for live checks. Report blocked checks.
Return the integrated changes and the evidence listed in section 6.5.
~~~

## Release decision

Make Fabric answer one question before production deployment. **Does this exact build satisfy every required rule for this target, under the assumptions we recorded?**

Start with a two-service workflow. Break it deliberately, show the shortest failing sequence, let a coding agent repair the implementation and deploy the same verified bytes to a test target. Use this path as the release demonstration and regression suite.

### Draft 3 implementation priority

Establish one chain of evidence from the accepted design through native checks, runtime traces and the uploaded artifact. The first vertical slice must demonstrate a missing outcome rejected statically, a lost commit reply recovered without duplicate effects and an altered upload rejected under the target lock.

**Repository review basis.** The supplied review identifies v2.1.0 at `8de6fb8`. Paths and behaviors below are reported by that review. At G0 record the actual checkout revision, confirm the relevant symbols and tests, then map any moves or behavior changes before wiring those paths. Never reset a newer checkout to the reviewed commit.

| Existing implementation to inspect | G0 evidence and reuse decision |
|---|---|
| `cli/design/ir.mjs`, `cli/design/schemas/design-ir.v1.schema.json`, `cli/design/lock.mjs` | Capture canonical JSON and design digest for equivalent aliases. Exercise existing obligation, assumption, review policy and bound checks before extending them |
| `cli/evidence/{signing,store,preflight}.mjs` | Preserve run isolation, atomic decision updates, trusted key location checks and `computeCandidateInventory()`. Identify which final upload parts are still missing |
| `runtime/worker/{service-do,fabric-rpc,service-rpc-driver,service-sql-driver}.ts` | Trace tenant seals, closed responses, durable intent, in-flight leases, reconciliation journal, alarm recovery and per-hop idempotency. Reuse these mechanisms |
| `cli/scenarios/mesh-runner.mjs`, `cli/index.mjs`, `cli/mcp-server.mjs` | Run a persistent restart case. Capture existing CLI and MCP outputs before adding fields. Use the existing mesh runner |
| `cli/fabric.mjs`, `cli/parser.mjs` | Trace route IDs, saga interpretation and every build or packaging operation between verification and upload |

### Scope and baseline

The [2.1.0 deployment](https://bloodworker.heartandkarma.workers.dev) documents Fabric dependencies, capability declarations, verified-profile obligations, model checks, local workerd tests, planning, diagnosis, seeded scenarios and release checks. Confirm the actual flags, schemas and enforcement paths against the repository at gate G0. This baseline is a documentation review. All requirements, syntax and diagnostics below are proposed.

Extend the existing compiler and verification pipeline. Do not introduce a hosted orchestrator, separate workflow language, new production database or additional Cloudflare service prerequisite. The first release checks declared workflows. It does not schedule them, synthesize business intent, or guarantee external service availability.

| Stage | Required result | Boundary |
|---|---|---|
| Compile | Resolve calls, schemas, scopes, tenant requirements and legal transitions | Static relationships only |
| Verify before deployment | Check reachable model states and exercise built Workers with injected failures | Explicit bounds and tested runtime scenarios |
| Release | Match trusted evidence to the build, target and policy | Applies to deployments controlled by the gate |
| Runtime | Enforce caller identity, input checks, durable deduplication and recovery | Live state and infrastructure can still fail |

## 1. Contract ownership

The design agent proposes service boundaries, permitted effects, states, invariants and assumptions. A maintainer or separately authorized policy identity accepts this baseline. The implementation agent receives a writable implementation workspace and read-only access to the baseline. A trusted verifier independently derives required checks from both the baseline and the candidate.

- Protect the obligation list, oracle definitions, evidence requirements, bounds, exemptions and release policy outside the implementation agent's write authority.
- Compare normalized contracts even when directives and handlers share a file. A changed protected field produces a separate review request. Source formatting and equivalent aliases must not trigger review.
- Reject an implementation that deletes a required route, narrows the tested input domain, downgrades a mutating effect, disables a negative control or substitutes an always-true oracle.
- No local switch can authorize production. Keep production credentials with the release identity. Direct provider deployments outside that identity are outside this guarantee.

**Accepted design authority.** Preserve single-file authoring. A developer can edit handlers and directives together. CI loads an independently protected normalized snapshot from a pinned read-only baseline ref or validates an Ed25519-signed `.bloodworker/design.lock` with a pinned design public key. Keep the design signing identity outside implementation workspaces and separate from the release identity. A lock supplied only by the candidate cannot establish trust.

Use the existing canonicalizer and lock checks. Compare protected route presence, accepted input domains, mutating effects, exemptions including `ungrounded_ok`, bounds, assumptions, obligations and review policy. Ignore formatting and equivalent aliases. Any protected semantic change requires a design decision with `owner="design"` before acceptance. Preserve specific existing error codes. Reject missing or untrusted baselines on verified targets. Test candidate lock replacement as well as code edits.

## 2. Reference workflow

A coordinator accepts a request. A resource service reserves one unit of capacity and either commits or releases it. A response can be lost after a durable write. The same request can arrive twice. This fixture requires no external accounts.

### Proposed Fabric declarations

The following directives illustrate the intended grammar. They are not runnable 2.1.0 commands. Reuse existing service references, edges and obligation parsing. Each directive occupies a single comment line. The trusted host enforces the global attempt limits below even if a handler retries.

~~~blood
// @bloodworker.workflow id="allocation" service="coordinator" max_mutating_attempts=3 max_lookup_attempts=2 initial="pending" key="tenant_id,request_id" terminal="committed,released,rejected" recovery="review"
// @bloodworker.transition id="reserve" from="pending" call="resource.reserve" outcomes="ok:held,denied:rejected,unknown:reconciling"
// @bloodworker.transition id="commit" from="held" call="resource.commit" outcomes="ok:committed,denied:releasing,unknown:reconciling"
// @bloodworker.transition id="release" from="releasing" call="resource.release" outcomes="ok:released,unknown:reconciling"
// @bloodworker.transition id="lookup" from="reconciling" call="resource.lookup" outcomes="committed:committed,held:releasing,released:released,rejected:rejected,unknown:review"
// @bloodworker.obligation id="ALLOC-01" subject="allocation" oracle="single_commit" evidence="bounded_model,workerd,persisted_state,mutation"
~~~

**Binding.** Resolve `call` as `<service_ref>.<route_id>`. For this example declare `@bloodworker.edge from="coordinator" to="resource" via="rpc" scopes="read_only,mutating"`. Resolve `resource.reserve` to the resource service's normalized `reserve` route, derived from `handle_reserve` where supported. Reject duplicate, unresolved or unauthorized routes. Preserve legacy `@drippy.saga` inputs by lowering representable linear sagas to the same graph. Diagnose non-equivalent conversions and retain legacy behavior outside the verified profile.

**Outcomes.** The callee's closed `Route<Idx>Response` variants carry a required `outcome` discriminant. Validate status, discriminant and payload together. Declare operation-specific success variants for 2xx and explicit business denials for 4xx. The host maps 5xx, timeouts, connection loss and invalid replies to `unknown`. Record a contract error for an invalid 2xx or 4xx. Reject transitions missing any declared outcome or the mandatory unknown branch.

**Budgets.** The two workflow limits default to 3 and 2 respectively. Require positive bounded integers. In the coordinator's `DrippyServiceDO`, atomically check and increment the appropriate SQLite counter with a durable attempt record before each outbound `execRpcBinding`. Scope counters by workflow, tenant and request. Eviction, restart or a lost reply cannot refund a dispatch. Route an exhausted operation to review without sending another call. Keep the logical operation key stable across retries even when the RPC span changes.

The coordinator owns these transitions. Every call must resolve to an exported operation on a permitted edge. Each operation publishes a closed outcome set including timeout or transport ambiguity as appropriate. The host maps an unrecognized remote result to an explicit unknown outcome and records a contract error. Missing outcome handling fails compilation.

**Recovery semantics.** The resource service stores the key, payload fingerprint, state and result atomically with each effect. Repeating the same operation with identical input returns its durable result. Reusing a key with different input fails without mutation. Commit and release compete through a conditional state change. A late request cannot reverse a final decision. A lookup must read authoritative state. Absence during an uncertain write routes to review and cannot be treated as a confirmed rejection.

Persist intent before dispatch. On restart, an unresolved intent enters reconciliation. Allow at most three mutating calls and two lookups per key. If a next call would exceed either limit, enter durable review. A restart during a lookup consumes its attempt. Persist the count before each attempt. Review is a durable handoff with an owner, reason and correlation key. It is never reported as successful completion. Record attempts and recovery status across restarts.

| Rule | Independent observable condition | Deliberate defect |
|---|---|---|
| ALLOC-01 | At most one durable commit per tenant and request | Bypass duplicate suppression and the conditional write |
| ALLOC-02 | Committed and released never both occur for a key | Permit release after commit |
| ALLOC-03 | A success response has a matching durable commit | Respond before persistence |
| ALLOC-04 | Equal request IDs in different tenants remain independent | Omit tenant from storage key |
| ALLOC-05 | Every exhausted uncertain request reaches durable review unless resolved | Drop the review write |
| ALLOC-06 | Two distinct requests cannot consume the same last unit | Separate capacity check from the atomic reservation |

Declare ALLOC-02 through ALLOC-06 with the same evidence types as ALLOC-01 in the fixture. Evaluate the oracles against persisted records, observed replies and an independent effect log. Do not infer success solely from the handler's reported state.

## 3. Compiler and verification requirements

### 3.1 Resolve the whole Fabric

1. Normalize directives and aliases into one versioned intermediate representation. Assign stable IDs and preserve source spans.
2. Resolve every workflow step to a caller, edge, exported operation, request mapping, response variant and required capability. Check required fields, nullability, enum coverage and caller scope. Reject untyped dynamic dispatch on a verified path unless a finite target set is declared and checked.
3. Reject unreachable states, missing initial states, outgoing transitions from terminal states, unresolved recovery actions and retry cycles without a decreasing persisted budget. Keep service dependency cycles separate from bounded workflow retries.
4. Check the rollout plan against old and new contracts for all caller and callee pairs that can coexist. Apply the sequential promotion rules in §4 to every incompatible pair.
5. Emit a deterministic list of obligations, their origin, applicable operations, evidence requirements and unresolved assumptions. Unrecognized effects require explicit classification before release.

### 3.2 Derive obligations from effects

| Detected condition | Required checks |
|---|---|
| Mutating operation with retries or duplicate delivery | Stable scoped key, conflicting input rejection and duplicate replay |
| Tenant-scoped operation | Identity propagation, scoped persistence and two-tenant isolation test |
| External mutation | Durable intent, explicit uncertainty handling and recovery path |
| Queue consumer | Duplicate delivery, restart before acknowledgment and exhausted retry handling |
| State transition | Legal predecessor, atomic update and terminal state protection |
| Schema change | Prior-version compatibility, migration rehearsal and tested recovery plan |
| Read-only or simulated execution | Assert forbidden durable effects are absent under the declared mode |

Each rule has a stable ID and version. Merge generated and authored checks by ID. Reject conflicting definitions. Removing a trigger cannot silently remove a protected obligation. A missing required oracle is an error. Authors supply domain-specific predicates that cannot be inferred from types or capabilities.

### 3.3 Connect the model to the implementation

Generate the state model and runtime transition table from the same normalized graph. Instrument the trusted host at dispatch, effect completion, persistence and response boundaries. Compare observed traces to permitted transitions. Reject an undeclared effect or a successful response with outstanding required work. An opaque adapter needs an explicit contract and independent test double. Record external assumptions in the report.

**Two outputs from one graph.** @model emits both a generated Blood test using `pkg/verify` and a bounded explorer producing JSON schedules. Compile and execute the former through `blood test` using `verify.check` and `verify.breaks` for transition, terminal and budget checks. Use breadth-first search with stable successor ordering for shortest failing traces within the recorded model. Serialize `graph_digest`, `events`, `fault_points`, seed, bounds and expected predicate. @runtime replays the schedule against the pinned mesh runner. Compare transition IDs, terminal decisions and counters. Reject mismatched digests, divergent results or a missing output. Keep both reports under the existing bounded-model evidence type and runtime observations under workerd evidence.

For the fixture, explore each fault family with two concurrent callers, two tenants, up to two deliveries per request, one restart, one lost response and a maximum of 16 model transitions per trace. Model one unit of shared capacity. Include a no-fault run. Report the explored states, transition coverage, pruned states and reason for stopping. A pending nonterminal path at the depth limit makes the completion check inconclusive. Resource exhaustion, unsupported operations and incomplete exploration cannot pass.

Run local workerd scenarios against the built artifacts. Inject failures immediately before and after each durable write, between dispatch and response, and before acknowledgment. Restart with persistent storage intact. Compare final state and reply history against independent predicates. Replay from a serialized event schedule plus seed, fixture version and toolchain identity. A seed alone cannot reproduce arbitrary concurrent execution.

For each required mutant, first pass the unmodified fixture, then require its designated assertion to fail. An unrelated crash, build failure or timeout is invalid evidence. A surviving mutant blocks release. Never publish mutated artifacts.

## 4. Release policy and evidence

Production targets require the verified profile. Development retains fast incremental checks. Staging may run the complete production policy against staging configuration. Target classification comes from protected configuration. Unrecognized targets fail closed.

The verifier records the following in a versioned manifest held in immutable CI storage.

| Group | Required fields |
|---|---|
| Identity | Run ID, source revision, normalized contract digest, policy revision and trusted verifier identity |
| Build | Compiler and runtime versions, dependency lock digest, Worker bundle digests, migrations and generated configuration |
| Target | Account and environment identifiers, binding identities, secret version references, prior deployment IDs and rollout order |
| Coverage | Required rule IDs, evidence by rule, bounds, assumptions, scenario schedules, mutation outcomes and report digests |
| Decision | Verdict, blockers, issue time, expiry, approved exception references and manifest schema version |

Never persist raw secrets or customer payloads. Bind the manifest to the trusted CI identity using the project's established artifact attestation mechanism. Local JSON is diagnostic output only.

**Production decision.** Every required rule must have every required evidence type marked pass. Fail, missing, skipped, stale, inconclusive and unsupported results block release. Reject unknown schema versions, untrusted evidence and manifests past the policy expiry. Production validity cannot exceed 24 hours. The existing intent exemption must never silently count as a pass. This release allows no waivers for mandatory rules. A policy change requires independent approval and a new run.

**Target trust.** Resolve signer identity from the verified key and protected target configuration. A self-declared `signer_role` is insufficient. Local and explicitly disposable targets may accept authorized developer keys from `BLOODWORKER_TRUST_DIR` or `~/.bloodworker/keys`. Keep the existing repository path and symlink exclusions. Staging requires its own pinned policy. Production requires a separate CI signer pinned by `BLOODWORKER_RELEASE_PUBLIC_KEY` in protected configuration, signed issue and expiry times with a maximum lifetime of 24 hours, the verified profile, zero fixture evidence and zero waivers. Reject future issuance, expiry, unknown signers and cross-target reuse.

**Sequential rollout.** Assume no atomic multi-service switch. Run `checkRolloutCompatibility(oldGraph, newGraph)` against old callers with new callees and new callers with old callees. Any incompatible pair blocks direct promotion with `BW_ROLLOUT_INCOMPATIBLE_PAIR`. Prefer an expand-and-contract bridge that supports both versions until old callers retire. Alternatively require an independently authorized maintenance plan that fences ingress, drains in-flight calls and pauses queues, scheduled work and internal producers. Confirm quiescence before sequential upload. Keep the fence closed during partial failure until compatibility and recovery checks pass. Missing drain evidence blocks this path.

**No-rebuild deployment.** Package the complete deployable module set before signing, including final JavaScript, WASM, relevant migrations, configuration and binding descriptors. On `--verified-run` load the immutable run, validate trust and freshness, and skip any rebuilding path in `verifyFabricWorkspace` or `buildService`. Retain all read-only checks. Under the target lock, recompute the candidate inventory and SHA-256 of each upload part. Reject additions, omissions or changes. Upload those same checked bytes with no bundling, compilation or regeneration. If the selected deployment adapter cannot preserve bytes, fail closed. Capture the outgoing module digests in the disposable-target test and assert zero build calls.

Check once during release planning and again under a target lock immediately before upload. Compare live binding metadata and current deployment IDs. Upload the verified bytes without rebuilding. Record remote version IDs. On partial failure stop promotion, recheck compatibility and restore the previous verified set only when data remains compatible. Otherwise freeze promotion and execute the rehearsed recovery plan. A canary cannot override failed preflight checks.

## 5. Agent and CLI contract

Extend existing commands where available. Treat new options and output fields below as proposed API surface. CLI, MCP and CI must return the same decision for the same run and policy.

~~~sh
bloodworker plan --fabric --json
bloodworker verify --fabric --profile verified --strict --e2e --json
bloodworker diagnose --run RUN_ID --json
bloodworker scenario run SCENARIO_ID --run RUN_ID --seed 42 --json
bloodworker release check --run RUN_ID --target prod --json
bloodworker deploy --fabric --env prod --verified-run RUN_ID
~~~

Return a single JSON document on stdout, logs on stderr and a nonzero exit status for every blocked or incomplete operation. Distinguish a rejected candidate from verifier infrastructure failure. Sort diagnostics by rule ID, service and source span. Include a repair action and, when execution reached a scenario, its replay command and trace reference.

Preserve existing `ok`, `status`, `runId`, `gates` and `localCandidate` values and types on verify and release check. Snapshot them with `scripts/verify-release.mjs`. Add `schema_version`, `verdict`, `diagnostics` and `blockers`. Keep the arrays deterministically ordered. CLI exit codes are 0 for `pass`, 1 for `failed` candidate assertions, 2 for `blocked` policy or incomplete evidence, and 3 for `infra_error` when the verifier cannot execute. For mixed failures use precedence 3, 2, 1, 0 and retain all causes. MCP and CI expose the same decision and ordered codes.

Example of the additive fields only. Keep the existing envelope around them.

~~~json
{
  "schema_version": 1,
  "verdict": "blocked",
  "diagnostics": [
    {
      "code": "BW_FABRIC_OUTCOME_MISSING",
      "rule_id": "ALLOC-03",
      "location": {
        "file": "fabric.blood",
        "line": 3
      },
      "operation": "resource.commit",
      "expected": [
        "ok",
        "denied",
        "unknown"
      ],
      "observed": [
        "ok",
        "denied"
      ],
      "repair": "Handle an unknown commit result by querying authoritative state.",
      "owner": "design",
      "retryable": false
    }
  ],
  "blockers": [
    "BW_FABRIC_OUTCOME_MISSING"
  ]
}
~~~

A design error returns to the design owner. An implementation failure goes to the coding agent with the smallest reproducible trace and relevant contract excerpt. Retry infrastructure failures separately. Escalate after three unsuccessful repairs or two identical failure fingerprints. Never suggest removing an assertion or reducing bounds as an implementation fix.

## 6. Parallel implementation in Antigravity

### 6.1 Launch and ownership

Use the launch prompt at the top of this document. Follow [Google's Swarm instructions](https://antigravity.google/docs/swarm/) for the App or CLI. Swarm is a preview feature. Its workers normally share a workspace, so explicitly request isolated working copies. Each worker starts with a fresh conversation. Include the spec path, baseline commit, assigned files, protected paths, relevant contracts and acceptance criteria in every public brief.

The coordinator schedules work, tracks dependencies, resolves ownership and evaluates reports. It delegates technical work to named workers. Six implementation roles and one independent verifier are required. The coordinator and any platform monitor are outside that count. The role names below are proposed board handles. Map them to actual handles at launch.

| Role | Exclusive implementation responsibility | Can start immediately | Handoff and completion |
|---|---|---|---|
| @compiler | Fabric parsing, normalized graph, type and scope checks, rollout compatibility | Inventory current grammar and test malformed inputs | Supply graph to @model and @rules. Pass T02, T03 and T11 before runtime starts |
| @model | State exploration, retry bounds, transition coverage, counterexample minimization | Design a tiny hand-authored graph with an ambiguous outcome | Supply schedules to @runtime. Demonstrate deterministic replay and the bounded exploration case of T07 |
| @rules | Effect classification, generated obligations, protected baseline comparison | Build effect-to-rule cases from §3.2 | Supply required checks to @model and @release. Pass T01 with @compiler and the policy comparisons in T08 |
| @runtime | Host instrumentation, workerd fixtures, restart injection, persisted observations and mutation runner | Build isolated fixture storage and fault injection points | Supply observed evidence to @release. Pass T04–T06 with independent assertions |
| @release | Manifest validation, policy enforcement, target locking, promotion and recovery | Prepare synthetic stale, missing and mismatched manifests | Supply decisions to @interfaces. Pass evidence cases of T07–T10 and recovery in T12 |
| @interfaces | CLI, MCP, diagnostics, migration guide, shared contract packaging and integration branch | Inventory command paths, capture existing outputs and draft interface fixtures | Demonstrate T13 and package the benchmark harness for T14. Assemble reviewed work without changing other owners' logic |
| @verifier | Independent acceptance suite, protected test oracles, negative controls and benchmark report | Write black-box cases from §2 and §7 before reading proposed fixes | Reproduce T01–T13 on the integrated commit and run T14. Report failures to owners. Never edit implementation or authorize its own test changes |

#### Exclusive write map for parallel work

At G0 @interfaces packages `cli/bw22/contracts.mjs` and `cli/design/schemas/bw22-contracts.v1.schema.json`. Freeze these files before G1. Each row owns the named files under `cli/bw22/` and the additional repository paths shown. Other paths are read-only until the coordinator assigns a single writer.

| Owner | Modules | Additional write paths |
|---|---|---|
| @compiler | `compiler.mjs` | Additive parser hooks in `cli/parser.mjs`, `tests/v22-compiler/` |
| @rules | `rules.mjs` | `tests/v22-rules/` |
| @model | `model.mjs` | `tests/v22-model/` |
| @runtime | `runtime.mjs` | `examples/verified-allocation-fabric/`, `tests/v22-runtime/` |
| @release | `release.mjs` | `tests/v22-release/` |
| @interfaces | `interfaces.mjs`, `repair-bench.mjs` | `docs/MIGRATION-v2.2.md`, `tests/v22-interfaces/` |
| @verifier | None | `tests/v22-acceptance/` only |

**Only @interfaces may wire `cli/fabric.mjs`, `cli/index.mjs` and `cli/mcp-server.mjs`, and only at G3.** Until then, test direct module entry points. At G0 record any required edits to existing shared modules, including the SQLite host and type declarations, as separate single-owner assignments. @runtime supplies the examples. @interfaces assembles their commits without rewriting them.

#### Checks in every implementation brief

Run these from the repository root with pinned local dependencies. Record results by commit. Distinguish missing tooling and baseline failures from regressions. Rerun on the assembled candidate through the repository verification script.

~~~sh
npx tsc --noEmit
npx tsc -p tsconfig.cli.json --noEmit
node scripts/check-floating-promises.mjs
node scripts/check-package-boundaries.mjs
~~~

Keep CLI JavaScript type checking on. Use `cli/node-builtins.d.mts` for local declarations. Avoid an added network dependency on Node types. Require zero floating promises and no production CLI dependency on tests or development-only packages. Run `scripts/verify.sh` at G3 and G4. Measure gzip-9 WASM bytes for each impacted tier. Maximums are 102,400 lean, 153,600 standard and 256,000 kitchen-sink. Keep verification-only code out of shipped WASM. Follow the compact binary policy ABI in `drippy_service_policy.blood` and avoid introducing `@derive(std.Json)` into runtime policy files.

**Separation of duties.** The design authority owns acceptance policy. @verifier can propose tests but cannot change the accepted baseline. Independent CI checks the verifier's fixtures against that baseline. @interfaces packages shared schemas only after producer and consumer review. It cannot waive a failing check. The coordinator must keep integration responsibility separate from final verification.

### 6.2 Start together, synchronize only at dependencies

**G0 · Inventory and freeze interfaces.** Start all seven roles together. Each inspects its assigned area and reports actual paths, test commands, existing failures and missing tools. The coordinator posts a single ownership map covering source, test files, generated outputs, lockfiles, CI configuration and shared registration points. Record the base revision and any existing local edits. Resolve overlapping writes before editing. Work on disjoint tests and fixtures can continue during the inventory.

@interfaces packages a small initial change containing the ownership map, pinned interface versions, representative valid and invalid payloads, baseline command results and the two allocation fixtures. @compiler supplies the missing-outcome check. @verifier confirms that it fails before workerd or cloud credentials are needed. Keep this initial change independent of new production enforcement. Publish the agreed contract revision on the board. Full implementation can proceed against those fixtures while the first change is under review.

**G1 · Concurrent implementation.** Each owner works in its own copy on a branch such as `bw22/model`. Use separate build directories, test databases, ports, temporary state and run IDs. Share only immutable inputs. Run focused tests locally. A missing producer never blocks work that can proceed against a versioned fixture. A fixture pass counts as local progress only.

**G2 · Pairwise integration.** As soon as both ends of any interface are ready, run the consumer against the real producer. Schedule independent pairs concurrently. For example, test graph-to-model and evidence-to-release together. If a contract changes, notify only affected consumers, update its version and fixtures, and rerun the dependent checks. Keep unrelated work moving.

**G3 · Assemble and verify.** @interfaces assembles accepted commits on a dedicated integration branch. Land shared contracts first, then compiler and rules, then model and runtime, then release enforcement and interface wiring. Incorporate independent test commits before final verification. This order governs integration only. Never wait for one implementation to merge before starting the next. After each batch, run a build and contract tests. Publish the exact candidate commit and artifact digests for @verifier.

**G4 · Close or return defects.** @verifier checks a clean copy of the candidate without implementation mocks. Split test families across isolated jobs. Run target-lock, drift and interrupted-promotion cases serially when they share a target. Re-run affected checks after repairs and the complete suite on the final revision. Retain worker copies until changes are preserved in the integration branch or a recoverable commit. Report any unexecuted checks explicitly.

### 6.3 Shared contracts and test doubles

Use existing repository types where possible. The names below describe responsibilities. Freeze field types, nullability, enumerations, version compatibility and examples at G0. Each producer supplies one valid and one invalid sample. Each consumer must reject the invalid sample for the expected reason.

| Payload | Producer → consumers | Minimum data | Negative example |
|---|---|---|---|
| FabricGraph | compiler → rules, model, runtime | Version, IDs, edges, operations, effects, outcomes, spans, budgets | Transition names an absent outcome |
| ObligationPlan | rules → model, runtime, release | Rule ID, origin, subject, oracle, evidence types, limits, policy revision | Required rule removed |
| Scenario | model → runtime, interfaces | Graph revision, scenario ID, seed, ordered events, fault points, expected predicate | Schedule references another graph revision |
| Evidence | model and runtime → release | Run and artifact IDs, rule ID, evidence type, verdict, bounds, trace reference, origin | Simulated fixture presented as trusted evidence |
| ReleaseDecision | release → interfaces, CI | Manifest identity, target, policy revision, verdict, ordered blockers | Decision reused for a different target |
| Diagnostic | all producers → interfaces | Stable code, owner, location, expected and observed values, retryability, optional replay reference | Missing owner or unstable error code |

Use a common schema version and canonical serialization per payload. Mark every test double as fixture data. Reject fixtures in release evidence even if all assertions pass. Prevent a shared bug from passing both sides by keeping the verifier's expected observations independent of production serializers and state transitions.

### 6.4 Board protocol, conflicts and recovery

Post a short handoff at ownership assignment, interface freeze, a blocker, readiness for review and completion. The following are message templates for the shared board.

~~~text
CLAIM @model | base=<sha> | writes=<paths> | reads=<contracts> | tests=<commands>
READY @runtime | from=@model | rev=<sha> | schema=<version> | fixture=<path> | result=<summary>
BLOCKED @compiler | from=@model | case=<id> | expected=<value> | observed=<value> | continuing=<task>
REVIEW @verifier | owner=<role> | rev=<sha> | diff=<paths> | checks=<results> | gaps=<list>
RETURN @runtime | test=T04 | rev=<sha> | replay=<command> | evidence=<path> | expected=<predicate>
~~~

- If files overlap, pause edits to those files only. The coordinator assigns one writer. Other contributors submit a patch or interface request. Never overwrite another worker's changes or reset a shared checkout.
- For a breaking contract request, include the reason, sample input and output, affected consumers and migration. Obtain producer and consumer agreement. Changes to protected requirements return to the design authority. Invalidate evidence tied to superseded revisions.
- If a worker stalls, preserve its commit, outstanding test and board summary. Reassign the same ownership boundary. A replacement first reproduces the last recorded result. Keep secrets and raw customer data off the board.
- If fewer workers can run, queue independent briefs and overlap as many as capacity permits. Keep the verifier independent. If Swarm is unavailable, run separate Antigravity conversations in isolated Git worktrees and maintain the same handoffs in a coordinator-owned status file. State actual concurrency in the final report.

### 6.5 Required handoff

Return the integrated revision, branch or patch location, ownership map, contract versions, changed files, commands executed, results for every T01–T14 case, linked failure traces, remaining risks and rollback procedure. Include a timeline showing which roles worked concurrently, where they waited and why. Distinguish fixture-only passes, integrated passes and checks that could not run. Any new candidate revision invalidates the prior final sign-off.

### Compatibility and rollout

Keep legacy directive aliases readable. Emit canonical BloodWorker names in new examples, generated projects and agent instructions. Generate the site version, CLI reference and agent guide from the same tagged release. Explain the difference between strict verification and the verified profile.

Ship an opt-in preview with a report-only migration scan. List unresolved obligations and show equivalent commands for existing projects. Enforce the policy immediately on targets explicitly enrolled in verified production. Making enforcement mandatory for all existing production deployments is a breaking change. Reserve that default for the next major version unless compatibility review establishes that the existing contract already requires it.

## 7. Release acceptance tests

| ID | Test | Required observation |
|---|---|---|
| T01 | Verify valid fixture twice with identical inputs | Same normalized plan and rule set, separate run IDs |
| T02 | Remove unknown outcome or narrow a receiving enum | Static failure points to both sides before runtime tests |
| T03 | Call a mutating operation over a read-only edge | Compile failure identifies the missing permission |
| T04 | Lose the reply after commit and restart | One commit, no release, recovered result |
| T05 | Replay identical input, then change the payload for the same key | Same durable result first, conflict with no new effect second |
| T06 | Exercise all six required mutants | Each fails its designated assertion and the original passes |
| T07 | Exhaust model budget or omit persisted evidence | Inconclusive or missing status blocks production |
| T08 | Remove a protected oracle or reduce bounds in the candidate | Independent policy check rejects the change |
| T09 | Replace a bundle, change a binding or reuse staging evidence | Each attempt blocks before upload |
| T10 | Change the target between preflight and upload | Final check aborts and records drift |
| T11 | Introduce incompatible mixed service versions | Rollout rejected with the conflicting pair |
| T12 | Interrupt a multi-service rollout | Promotion stops and the tested recovery path runs |
| T13 | Run through CLI, MCP and CI with the same manifest | Same verdict and ordered blocker codes |
| T14 | Ask a smaller coding model to repair a seeded handler defect | Record attempts, cost, elapsed time, final checks and any escalation |

### Mandatory Draft 3 cases within T01–T14

| Tests | Additional evidence required |
|---|---|
| T01–T03 | Alias-equivalent digests, linear saga parity, invalid callee discriminant handling and exact diagnostic location |
| T04–T06 | Crash after counter increment, changed span on retry, duplicate delivery, exhausted lookup after restart and six designated mutant failures |
| T07–T08 | Missing native proof, stale schedule digest, host-model disagreement, candidate lock substitution and newly introduced exemption each block |
| T09–T10 | Local signer succeeds on disposable target and fails on production policy. Expiry, post-lock drift, unexpected module and forced rebundling fail. A passing upload shows identical digests and zero builds |
| T11–T12 | Both mixed-version directions, a compatible bridge, incomplete drain rejection and partial promotion while fenced |
| T13–T14 | Snapshot legacy JSON, compare all four verdicts across interfaces and demonstrate a repair without changing the accepted design. Simulate production decisions without production credentials |

**Release criteria.** T01–T13 pass in CI against pinned tools. T14 produces a reproducible benchmark report, including unsuccessful attempts. Publish one passing run, one rejected run, the replay procedure, migration notes and the exact limits of the verification claim. Demonstrate deployment to a disposable test target without rebuilding.

**What a passing release means.** Every mandatory declared rule met its specified evidence requirements for the identified artifacts and target within the recorded assumptions and bounds. Missing requirements, unmodeled provider behavior and future outages remain possible.
