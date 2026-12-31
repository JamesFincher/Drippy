import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { canonicalJson, validateObligationPlan } from "../../cli/bw22/contracts.mjs";
import {
  BW22_EFFECT_RULE_SPECS,
  compareAcceptedDesignBaseline,
  deriveObligationPlan,
  normalizeFabricGraphForRules,
  scanMigrationPreview,
  signAcceptedDesignLock,
  verifyAcceptedDesignLock,
} from "../../cli/bw22/rules.mjs";
import { readDesignLock, resolveDesignLockPath } from "../../cli/design/lock.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES_PATH = path.resolve(__dirname, "../../cli/bw22/fixtures/samples.json");
const SAMPLES = JSON.parse(fs.readFileSync(SAMPLES_PATH, "utf8"));
const TEMP_DIRS = [];

function makeTempDir(prefix = "bw22-rules-test-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

after(() => {
  for (const dir of TEMP_DIRS) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

function generateEd25519PemPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    privateKeyPem: privateKey.export({ type: "pkcs8", format: "pem" }),
    publicKeyPem: publicKey.export({ type: "spki", format: "pem" }),
  };
}

function buildAllocAuthoredObligations() {
  const oracles = [
    ["ALLOC-01", "single_commit"],
    ["ALLOC-02", "commit_release_mutex"],
    ["ALLOC-03", "response_implies_durable_commit"],
    ["ALLOC-04", "tenant_key_independence"],
    ["ALLOC-05", "exhausted_uncertain_enters_review"],
    ["ALLOC-06", "last_unit_capacity_mutex"],
  ];
  return oracles.map(([rule_id, oracle]) => ({
    rule_id,
    subject: "allocation",
    oracle,
    evidence_types: ["bounded_model", "workerd", "persisted_state", "mutation"],
    must_reject: [`${rule_id}-MUTANT`],
    scenarios: ["alloc_happy_path", "alloc_lost_commit_reply"],
    assumptions: ["sqlite_do_atomic_storage"],
    review_policy: "required",
    protected: true,
  }));
}

function cloneJson(obj) {
  return JSON.parse(JSON.stringify(obj));
}

describe("T01 · Effect-to-obligation derivation, determinism, alias invariance, and rule hygiene", () => {
  test("derives identical normalized ObligationPlan across repeated runs and formatting/alias variants", () => {
    const graphA = cloneJson(SAMPLES.FabricGraph.valid);
    graphA.authored_obligations = buildAllocAuthoredObligations();
    delete graphA.graph_digest;

    const run1 = deriveObligationPlan(graphA);
    const run2 = deriveObligationPlan(graphA);

    assert.equal(run1.ok, true);
    assert.equal(run2.ok, true);
    assert.deepEqual(run1.diagnostics, []);
    assert.equal(canonicalJson(run1.plan), canonicalJson(run2.plan));
    assert.equal(run1.plan.plan_id, run2.plan.plan_id);
    assert.equal(run1.plan.plan_digest, run2.plan.plan_digest);
    validateObligationPlan(run1.plan);

    // Build an alias/formatting/reordered variant (@bloodworker / @bw aliases, camelCase keys, shifted source lines, reversed arrays)
    const graphB = {
      schema_version: 1,
      kind: "FabricGraph",
      isFixture: true,
      graph_id: "  verified-allocation  ",
      fabric: {
        name: "verified-allocation",
        version: "2.2.0",
        profile: "verified",
        tenantKey: "tenant_id",
      },
      services: [...graphA.services].reverse().map((s, idx) => ({
        ...s,
        location: { file: "fabric.blood", line: 100 + idx * 7 },
      })),
      edges: [
        {
          from: "coordinator",
          to: "resource",
          via: "RPC",
          scopes: ["mutating", "read_only"],
          location: { file: "fabric.blood", line: 42 },
        },
      ],
      operations: [...graphA.operations].reverse().map((op, idx) => ({
        service: op.service,
        routeId: op.route_id,
        tier: op.tier,
        outcomes: [...op.outcomes].reverse(),
        location: { file: `${op.service}/service.blood`, line: 50 + idx * 10 },
      })),
      workflows: [
        {
          id: "allocation",
          service: "coordinator",
          initial: "pending",
          key: "tenant_id, request_id",
          terminal: "rejected, released, committed",
          recovery: "review",
          maxMutatingAttempts: 3,
          maxLookupAttempts: 2,
          location: { file: "fabric.blood", line: 88 },
          transitions: [...graphA.workflows[0].transitions].reverse().map((tr, i) => ({
            ...tr,
            location: { file: "fabric.blood", line: 90 + i },
          })),
        },
      ],
      effects: [],
      obligations: [...buildAllocAuthoredObligations()].reverse().map((ob) => ({
        id: ob.rule_id,
        subject: ob.subject,
        oracle: ob.oracle,
        requiredEvidence: "mutation, persisted_state, workerd, bounded_model",
        mustReject: [...ob.must_reject].reverse(),
        scenarios: [...ob.scenarios].reverse(),
        assumptions: ob.assumptions.map((a) => `@bloodworker.${a}`).map((s) => s.replace("@bloodworker.", "")),
        reviewPolicy: ob.review_policy,
      })),
    };

    const runAlias = deriveObligationPlan(graphB);
    assert.equal(runAlias.ok, true);
    assert.equal(
      normalizeFabricGraphForRules(graphA).normalized_digest,
      normalizeFabricGraphForRules(graphB).normalized_digest
    );
    assert.equal(runAlias.plan.plan_id, run1.plan.plan_id);
    assert.equal(runAlias.plan.plan_digest, run1.plan.plan_digest);
    assert.equal(canonicalJson(runAlias.plan), canonicalJson(run1.plan));
  });

  test("derives all 7 §3.2 effect-to-obligation conditions with expected oracles", () => {
    const fullGraph = {
      schema_version: 1,
      kind: "FabricGraph",
      graph_id: "all-seven-effects",
      graph_digest: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      fabric: { name: "all-seven-effects", version: "2.2.0", profile: "verified", tenant_key: "tenant_id" },
      services: [
        {
          name: "coordinator",
          path: "./services/coordinator",
          queue_consumers: [{ queue: "ALLOC_EVENTS_Q", dlq: "ALLOC_DLQ", max_retries: 3 }],
        },
        {
          name: "resource",
          path: "./services/resource",
          tables: [{ name: "allocations", scope: "shard", owner: "tenant", shard_key: "tenant_id" }],
        },
      ],
      edges: [
        { from: "coordinator", to: "resource", via: "rpc", scopes: ["read_only", "mutating"] },
        { from: "resource", to: "coordinator", via: "queue", event: "allocation.updated", scopes: ["mutating"] },
      ],
      operations: [
        { service: "resource", route_id: "reserve", tier: "mutating", idempotent: true, outcomes: ["ok", "denied"] },
        { service: "resource", route_id: "lookup", tier: "read_only", outcomes: ["committed", "rejected"] },
        { service: "coordinator", route_id: "simulate_plan", tier: "mutating", pattern: "/v1/simulate", simulate: true, outcomes: ["ok"] },
      ],
      workflows: [
        {
          id: "allocation",
          service: "coordinator",
          initial: "pending",
          key: ["tenant_id", "request_id"],
          terminal: ["committed", "rejected"],
          recovery: "review",
          max_mutating_attempts: 3,
          max_lookup_attempts: 2,
          transitions: [
            { id: "reserve", from: "pending", call: "resource.reserve", outcomes: { ok: "committed", denied: "rejected", unknown: "review" } },
          ],
        },
      ],
      schema_changes: [{ service: "resource", table: "allocations", kind: "add_column_lease_until" }],
      effects: ["cf.Db", "cf.Tenant", "cf.Queue", "service.resource"],
    };

    const res = deriveObligationPlan(fullGraph);
    assert.equal(res.ok, true);
    assert.deepEqual(res.diagnostics, []);

    const observedConditions = new Map();
    for (const ob of res.plan.obligations) {
      if (ob.condition) {
        observedConditions.set(ob.condition, ob);
      }
    }

    for (const [condKey, spec] of Object.entries(BW22_EFFECT_RULE_SPECS)) {
      assert.equal(observedConditions.has(condKey), true, `Expected condition '${condKey}' to be derived`);
      const matched = res.plan.obligations.filter((o) => o.condition === condKey);
      assert.ok(matched.length >= 1);
      for (const m of matched) {
        assert.equal(m.oracle, spec.oracle);
        for (const ev of spec.evidence_types) {
          assert.ok(m.evidence_types.includes(ev), `Expected '${m.rule_id}' to include evidence '${ev}'`);
        }
      }
    }
  });

  test("merges compatible authored superset evidence_types, rejects conflicts, missing oracles, and unclassified effects", () => {
    const baseGraph = cloneJson(SAMPLES.FabricGraph.valid);

    // 1. Compatible merge: authored adds "mutation" to generated rule BW22-RETRY-resource.reserve
    const compatible = deriveObligationPlan(baseGraph, {
      authoredObligations: [
        {
          rule_id: "BW22-RETRY-resource.reserve",
          subject: "resource.reserve",
          oracle: "scoped_key_replay_and_conflict",
          evidence_types: ["mutation"],
        },
      ],
    });
    assert.equal(compatible.ok, true);
    const mergedRule = compatible.plan.obligations.find((o) => o.rule_id === "BW22-RETRY-resource.reserve");
    assert.ok(mergedRule);
    assert.equal(mergedRule.origin, "merged");
    assert.deepEqual(mergedRule.evidence_types, ["bounded_model", "workerd", "persisted_state", "mutation"]);

    // 2. Conflicting definition for same rule_id -> BW_RULE_CONFLICT (owner: "design")
    const conflictRes = deriveObligationPlan(baseGraph, {
      authoredObligations: [
        {
          rule_id: "BW22-RETRY-resource.reserve",
          subject: "resource.reserve",
          oracle: "wrong_custom_oracle",
          evidence_types: ["workerd"],
        },
      ],
    });
    assert.equal(conflictRes.ok, false);
    assert.ok(conflictRes.blockers.includes("BW_RULE_CONFLICT"));
    const conflictDiag = conflictRes.diagnostics.find((d) => d.code === "BW_RULE_CONFLICT");
    assert.ok(conflictDiag);
    assert.equal(conflictDiag.owner, "design");

    // 3. Missing oracle -> BW_RULE_ORACLE_MISSING (owner: "design")
    const missingOracleRes = deriveObligationPlan(baseGraph, {
      authoredObligations: [{ rule_id: "ALLOC-NO-ORACLE", subject: "allocation", oracle: "   " }],
    });
    assert.equal(missingOracleRes.ok, false);
    assert.ok(missingOracleRes.blockers.includes("BW_RULE_ORACLE_MISSING"));
    const oracleDiag = missingOracleRes.diagnostics.find((d) => d.code === "BW_RULE_ORACLE_MISSING");
    assert.ok(oracleDiag);
    assert.equal(oracleDiag.owner, "design");

    // 4. Unclassified effect -> BW_EFFECT_UNCLASSIFIED unless classified in opts.classifiedEffects
    const graphWithUnknownEffect = cloneJson(baseGraph);
    graphWithUnknownEffect.effects = [{ effect: "ext.OpaqueLedger", service: "resource", operation: "resource.commit" }];

    const unclassifiedRes = deriveObligationPlan(graphWithUnknownEffect);
    assert.equal(unclassifiedRes.ok, false);
    assert.ok(unclassifiedRes.blockers.includes("BW_EFFECT_UNCLASSIFIED"));
    assert.equal(unclassifiedRes.diagnostics[0].owner, "design");
    assert.deepEqual(unclassifiedRes.plan.unrecognized_effects, ["ext.OpaqueLedger"]);

    const classifiedRes = deriveObligationPlan(graphWithUnknownEffect, {
      classifiedEffects: {
        "ext.OpaqueLedger": {
          condition: "external_mutation",
          subject: "resource.commit",
          assumption: "opaque_ledger_idempotent_key_supported",
        },
      },
    });
    assert.equal(classifiedRes.ok, true);
    assert.deepEqual(classifiedRes.plan.unrecognized_effects, []);
    assert.ok(classifiedRes.plan.assumptions.includes("opaque_ledger_idempotent_key_supported"));
  });

  test("records @bloodworker.ungrounded_ok exemptions in plan.exemptions and NEVER waives mandatory obligations", () => {
    const graphWithExemption = cloneJson(SAMPLES.FabricGraph.valid);
    graphWithExemption.operations[0].ungroundedOk = { reason: "@bloodworker.ungrounded_ok legacy adapter bridge" };

    const res = deriveObligationPlan(graphWithExemption, {
      authoredObligations: buildAllocAuthoredObligations(),
    });
    assert.equal(res.ok, true);
    assert.equal(res.plan.exemptions.length, 1);
    assert.equal(res.plan.exemptions[0].kind, "ungrounded_ok");
    assert.equal(res.plan.exemptions[0].subject, "resource.reserve");
    assert.equal(res.plan.exemptions[0].waives_obligations, false);

    // Mandatory retry rule for resource.reserve MUST still be present, protected, and unwaived
    const reserveRetryRule = res.plan.obligations.find((o) => o.rule_id === "BW22-RETRY-resource.reserve");
    assert.ok(reserveRetryRule);
    assert.equal(reserveRetryRule.protected, true);
    assert.equal(reserveRetryRule.waived, false);
  });
});

describe("Ed25519 Accepted Design Lock Signing & Out-of-Workspace Key Hygiene", () => {
  test("signs and verifies .bloodworker/design.lock while preserving readDesignLock compatibility", () => {
    const rootDir = makeTempDir("bw22-lock-repo-");
    const keyDir = makeTempDir("bw22-design-keys-");
    const designKeys = generateEd25519PemPair();
    const releaseKeys = generateEd25519PemPair();
    const privPath = path.join(keyDir, "design.ed25519.pem");
    fs.writeFileSync(privPath, designKeys.privateKeyPem, { mode: 0o600 });

    const graph = cloneJson(SAMPLES.FabricGraph.valid);
    graph.authored_obligations = buildAllocAuthoredObligations();
    const { plan } = deriveObligationPlan(graph);

    const signed = signAcceptedDesignLock(rootDir, graph, plan, null, {
      privateKeyPath: privPath,
      releasePublicKeyPem: releaseKeys.publicKeyPem,
      bounds: { callers: 2, tenants: 2, max_deliveries: 2, restarts: 1, lost_responses: 1, max_transitions: 16 },
      reviewPolicy: "required",
    });
    assert.equal(signed.ok, true);
    assert.ok(fs.existsSync(signed.lockPath));

    // Legacy readDesignLock compatibility check
    const legacyLock = readDesignLock(rootDir);
    assert.ok(legacyLock);
    assert.equal(legacyLock.schemaVersion, "1.1.0");
    assert.equal(legacyLock.status, "approved");
    assert.equal(legacyLock.designDigest, graph.graph_digest);
    assert.equal(legacyLock.obligations.length, plan.obligations.length);

    const verified = verifyAcceptedDesignLock(rootDir, designKeys.publicKeyPem, {
      releasePublicKeyPem: releaseKeys.publicKeyPem,
    });
    assert.equal(verified.ok, true);
    assert.equal(verified.keyId, signed.keyId);
    assert.equal(verified.baseline.reviewPolicy, "required");
  });

  test("rejects in-workspace keys, symlinked keys inside rootDir, and design/release key reuse with BW_DESIGN_KEY_UNTRUSTED", () => {
    const rootDir = makeTempDir("bw22-untrusted-key-repo-");
    const outsideDir = makeTempDir("bw22-outside-target-");
    const designKeys = generateEd25519PemPair();

    const graph = cloneJson(SAMPLES.FabricGraph.valid);
    const { plan } = deriveObligationPlan(graph);

    // 1. Key directly inside rootDir
    const inRepoKeyPath = path.join(rootDir, "keys", "design.ed25519.pem");
    fs.mkdirSync(path.dirname(inRepoKeyPath), { recursive: true });
    fs.writeFileSync(inRepoKeyPath, designKeys.privateKeyPem);

    assert.throws(
      () => signAcceptedDesignLock(rootDir, graph, plan, designKeys.privateKeyPem, { privateKeyPath: inRepoKeyPath }),
      (err) => err.code === "BW_DESIGN_KEY_UNTRUSTED"
    );

    // 2. Symlink outsideDir -> inside rootDir
    const symlinkKeyPath = path.join(outsideDir, "symlinked-in-repo.pem");
    fs.symlinkSync(inRepoKeyPath, symlinkKeyPath);
    assert.throws(
      () => signAcceptedDesignLock(rootDir, graph, plan, null, { privateKeyPath: symlinkKeyPath }),
      (err) => err.code === "BW_DESIGN_KEY_UNTRUSTED"
    );

    // 3. Same key reused for BLOODWORKER_RELEASE_PUBLIC_KEY
    assert.throws(
      () =>
        signAcceptedDesignLock(rootDir, graph, plan, designKeys.privateKeyPem, {
          releasePublicKeyPem: designKeys.publicKeyPem,
        }),
      (err) => err.code === "BW_DESIGN_KEY_UNTRUSTED"
    );

    const verifyReuse = verifyAcceptedDesignLock(rootDir, designKeys.publicKeyPem, {
      releasePublicKeyPem: designKeys.publicKeyPem,
    });
    assert.equal(verifyReuse.ok, false);
    assert.equal(verifyReuse.code, "BW_DESIGN_KEY_UNTRUSTED");
    assert.equal(verifyReuse.diagnostics[0].owner, "design");
  });
});

describe("T08 · Accepted Design Baseline Comparison (all mandatory Draft 3 cases)", () => {
  function setupSignedBaselineWorkspace() {
    const rootDir = makeTempDir("bw22-t08-repo-");
    const designKeys = generateEd25519PemPair();
    const releaseKeys = generateEd25519PemPair();

    const baselineGraph = cloneJson(SAMPLES.FabricGraph.valid);
    baselineGraph.operations[0].method = "POST";
    baselineGraph.operations[0].pattern = "/v1/reserve";
    baselineGraph.operations[0].needs = ["cf.Db", "cf.Tenant"];
    baselineGraph.operations[0].validates = [
      { field: "units", kind: "int", min: 1, max: 10, optional: false },
      { field: "tier", kind: "enum", values: ["standard", "priority", "burst"], optional: false },
      { field: "note", kind: "str", min: 0, max: 200, optional: true },
    ];
    baselineGraph.negative_controls = [{ id: "ALLOC-MUTANTS-01..06", enabled: true }];
    baselineGraph.authored_obligations = buildAllocAuthoredObligations();

    const baselineBounds = {
      callers: 2,
      tenants: 2,
      max_deliveries: 2,
      restarts: 1,
      lost_responses: 1,
      max_transitions: 16,
      max_mutating_attempts: 3,
      max_lookup_attempts: 2,
    };

    const { plan: baselinePlan } = deriveObligationPlan(baselineGraph);
    signAcceptedDesignLock(rootDir, baselineGraph, baselinePlan, designKeys.privateKeyPem, {
      releasePublicKeyPem: releaseKeys.publicKeyPem,
      bounds: baselineBounds,
      reviewPolicy: "required",
    });

    return { rootDir, designKeys, releaseKeys, baselineGraph, baselinePlan, baselineBounds };
  }

  test("formatting, array reordering, and @bloodworker/@bw/@bloodworker alias edits produce ZERO diff and ZERO review requests", () => {
    const { rootDir, designKeys, baselineGraph } = setupSignedBaselineWorkspace();
    const candidateGraph = cloneJson(baselineGraph);
    candidateGraph.graph_digest = "9999999999999999999999999999999999999999999999999999999999999999";
    candidateGraph.operations.reverse();
    candidateGraph.services.reverse();
    candidateGraph.workflows[0].transitions.reverse();
    candidateGraph.operations.forEach((op, idx) => {
      op.location = { file: "reformatted.blood", line: 300 + idx };
    });
    // Use legacy alias style obligations
    candidateGraph.obligations = candidateGraph.authored_obligations.map((ob) => ({
      id: ob.rule_id,
      subject: ob.subject,
      oracle: ob.oracle,
      evidence: ob.evidence_types.join(","),
      mustReject: ob.must_reject,
      scenarios: ob.scenarios,
      assumptions: ob.assumptions.map((a) => `@bw.${a}`.replace("@bw.", "")),
      reviewPolicy: ob.review_policy,
    }));
    delete candidateGraph.authored_obligations;

    const { plan: candidatePlan } = deriveObligationPlan(candidateGraph);
    const cmp = compareAcceptedDesignBaseline(candidateGraph, candidatePlan, {
      rootDir,
      designPublicKeyPem: designKeys.publicKeyPem,
    });

    assert.equal(cmp.ok, true);
    assert.equal(cmp.verdict, "pass");
    assert.deepEqual(cmp.diagnostics, []);
    assert.deepEqual(cmp.reviewRequests, []);
    assert.equal(cmp.normalizedDiff.contractsSemanticallyIdentical, true);
  });

  test("rejects deleted route, narrowed input domain, and downgraded mutating effect with owner='design'", () => {
    const { rootDir, designKeys, baselineGraph } = setupSignedBaselineWorkspace();

    // 1. Deleted route/operation -> BW_BASELINE_ROUTE_DELETED
    const deletedRouteGraph = cloneJson(baselineGraph);
    deletedRouteGraph.operations = deletedRouteGraph.operations.filter((o) => o.route_id !== "release");
    deletedRouteGraph.workflows[0].transitions = deletedRouteGraph.workflows[0].transitions.filter(
      (t) => t.call !== "resource.release"
    );
    const cmpDeleted = compareAcceptedDesignBaseline(deletedRouteGraph, deriveObligationPlan(deletedRouteGraph).plan, {
      rootDir,
      designPublicKeyPem: designKeys.publicKeyPem,
    });
    assert.equal(cmpDeleted.ok, false);
    assert.ok(cmpDeleted.blockers.includes("BW_BASELINE_ROUTE_DELETED"));
    assert.ok(cmpDeleted.diagnostics.every((d) => d.owner === "design"));
    assert.ok(cmpDeleted.reviewRequests.some((r) => r.code === "BW_BASELINE_ROUTE_DELETED"));

    // 2. Narrowed tested input domain -> BW_BASELINE_DOMAIN_NARROWED
    const narrowedGraph = cloneJson(baselineGraph);
    narrowedGraph.operations[0].validates = [
      { field: "units", kind: "int", min: 2, max: 5, optional: false }, // tightened 1..10 -> 2..5
      { field: "tier", kind: "enum", values: ["standard", "priority"], optional: false }, // dropped "burst"
      { field: "note", kind: "str", min: 0, max: 200, optional: false }, // optional -> required
    ];
    const cmpNarrowed = compareAcceptedDesignBaseline(narrowedGraph, deriveObligationPlan(narrowedGraph).plan, {
      rootDir,
      designPublicKeyPem: designKeys.publicKeyPem,
    });
    assert.equal(cmpNarrowed.ok, false);
    assert.ok(cmpNarrowed.blockers.includes("BW_BASELINE_DOMAIN_NARROWED"));
    assert.ok(cmpNarrowed.diagnostics.every((d) => d.owner === "design"));

    // 3. Downgraded mutating effect -> BW_BASELINE_EFFECT_DOWNGRADED
    const downgradedGraph = cloneJson(baselineGraph);
    downgradedGraph.operations[0].tier = "read_only";
    downgradedGraph.operations[0].needs = ["cf.Tenant"]; // dropped cf.Db
    const cmpDowngraded = compareAcceptedDesignBaseline(downgradedGraph, deriveObligationPlan(downgradedGraph).plan, {
      rootDir,
      designPublicKeyPem: designKeys.publicKeyPem,
    });
    assert.equal(cmpDowngraded.ok, false);
    assert.ok(cmpDowngraded.blockers.includes("BW_BASELINE_EFFECT_DOWNGRADED"));
    assert.ok(cmpDowngraded.diagnostics.every((d) => d.owner === "design"));
  });

  test("rejects removed protected obligation, always-true/weakened oracle, disabled negative control, weakened evidence, and reduced bounds", () => {
    const { rootDir, designKeys, baselineGraph, baselineBounds } = setupSignedBaselineWorkspace();

    // 1. Removed protected obligation -> BW_POLICY_OBLIGATION_REMOVED + OBLIGATION_REMOVED
    const removedObGraph = cloneJson(baselineGraph);
    removedObGraph.authored_obligations = removedObGraph.authored_obligations.filter((o) => o.rule_id !== "ALLOC-06");
    const cmpRemoved = compareAcceptedDesignBaseline(removedObGraph, deriveObligationPlan(removedObGraph).plan, {
      rootDir,
      designPublicKeyPem: designKeys.publicKeyPem,
    });
    assert.equal(cmpRemoved.ok, false);
    assert.ok(cmpRemoved.blockers.includes("BW_POLICY_OBLIGATION_REMOVED"));
    assert.ok(cmpRemoved.legacyViolations.some((v) => v.code === "OBLIGATION_REMOVED" && v.obligationId === "ALLOC-06"));
    assert.ok(cmpRemoved.diagnostics.every((d) => d.owner === "design"));

    // 2. Always-true oracle substitution ("true" / "always_pass") -> BW_BASELINE_ORACLE_WEAKENED + OBLIGATION_ORACLE_CHANGED
    const trivialOracleGraph = cloneJson(baselineGraph);
    trivialOracleGraph.authored_obligations[0].oracle = "always_pass";
    const cmpOracle = compareAcceptedDesignBaseline(
      trivialOracleGraph,
      deriveObligationPlan(trivialOracleGraph).plan,
      { rootDir, designPublicKeyPem: designKeys.publicKeyPem }
    );
    assert.equal(cmpOracle.ok, false);
    assert.ok(cmpOracle.blockers.includes("BW_BASELINE_ORACLE_WEAKENED"));
    assert.ok(
      cmpOracle.legacyViolations.some((v) => v.code === "OBLIGATION_ORACLE_CHANGED" && v.obligationId === "ALLOC-01")
    );
    assert.ok(cmpOracle.diagnostics.every((d) => d.owner === "design"));

    // 3. Disabled negative control -> BW_BASELINE_ORACLE_WEAKENED
    const disabledNegGraph = cloneJson(baselineGraph);
    disabledNegGraph.negative_controls = [{ id: "ALLOC-MUTANTS-01..06", enabled: false }];
    disabledNegGraph.authored_obligations[1].must_reject = [];
    const cmpNeg = compareAcceptedDesignBaseline(disabledNegGraph, deriveObligationPlan(disabledNegGraph).plan, {
      rootDir,
      designPublicKeyPem: designKeys.publicKeyPem,
    });
    assert.equal(cmpNeg.ok, false);
    assert.ok(cmpNeg.blockers.includes("BW_BASELINE_ORACLE_WEAKENED"));
    assert.ok(cmpNeg.diagnostics.every((d) => d.owner === "design"));

    // 4. Weakened evidence_types -> BW_POLICY_EVIDENCE_WEAKENED
    const weakEvGraph = cloneJson(baselineGraph);
    weakEvGraph.authored_obligations[0].evidence_types = ["workerd"]; // dropped bounded_model, persisted_state, mutation
    const cmpEv = compareAcceptedDesignBaseline(weakEvGraph, deriveObligationPlan(weakEvGraph).plan, {
      rootDir,
      designPublicKeyPem: designKeys.publicKeyPem,
    });
    assert.equal(cmpEv.ok, false);
    assert.ok(cmpEv.blockers.includes("BW_POLICY_EVIDENCE_WEAKENED"));
    assert.ok(cmpEv.legacyViolations.some((v) => v.code === "OBLIGATION_EVIDENCE_WEAKENED"));
    assert.ok(cmpEv.diagnostics.every((d) => d.owner === "design"));

    // 5. Reduced bounds (workflow max_mutating_attempts & exploration max_transitions/callers/restarts) -> BW_POLICY_BOUNDS_REDUCED
    const reducedBoundsGraph = cloneJson(baselineGraph);
    reducedBoundsGraph.workflows[0].max_mutating_attempts = 1;
    reducedBoundsGraph.workflows[0].max_lookup_attempts = 1;
    const cmpBounds = compareAcceptedDesignBaseline(
      reducedBoundsGraph,
      deriveObligationPlan(reducedBoundsGraph).plan,
      {
        rootDir,
        designPublicKeyPem: designKeys.publicKeyPem,
        candidateBounds: {
          ...baselineBounds,
          max_transitions: 8,
          callers: 1,
          tenants: 1,
          max_deliveries: 1,
          restarts: 0,
          lost_responses: 0,
        },
      }
    );
    assert.equal(cmpBounds.ok, false);
    assert.ok(cmpBounds.blockers.includes("BW_POLICY_BOUNDS_REDUCED"));
    assert.ok(cmpBounds.diagnostics.every((d) => d.owner === "design"));
  });

  test("rejects candidate .bloodworker/design.lock substitution, newly introduced ungrounded_ok exemption, and weakened assumptions/reviewPolicy", () => {
    const { rootDir, designKeys, baselineGraph } = setupSignedBaselineWorkspace();

    // 1. Newly introduced ungrounded_ok exemption -> BW_BASELINE_EXEMPTION_ADDED
    const addedExemptionGraph = cloneJson(baselineGraph);
    addedExemptionGraph.operations[1].ungrounded_ok = { reason: "skip commit grounding" };
    const cmpEx = compareAcceptedDesignBaseline(
      addedExemptionGraph,
      deriveObligationPlan(addedExemptionGraph).plan,
      { rootDir, designPublicKeyPem: designKeys.publicKeyPem }
    );
    assert.equal(cmpEx.ok, false);
    assert.ok(cmpEx.blockers.includes("BW_BASELINE_EXEMPTION_ADDED"));
    assert.ok(cmpEx.diagnostics.every((d) => d.owner === "design"));

    // 2. Changed assumptions & weakened reviewPolicy -> BW_BASELINE_POLICY_WEAKENED
    const policyWeakGraph = cloneJson(baselineGraph);
    policyWeakGraph.authored_obligations[0].assumptions = ["sqlite_do_atomic_storage", "network_never_drops_packets"];
    policyWeakGraph.authored_obligations[0].review_policy = "none";
    const cmpPolicy = compareAcceptedDesignBaseline(
      policyWeakGraph,
      deriveObligationPlan(policyWeakGraph).plan,
      {
        rootDir,
        designPublicKeyPem: designKeys.publicKeyPem,
        candidateReviewPolicy: "none",
      }
    );
    assert.equal(cmpPolicy.ok, false);
    assert.ok(cmpPolicy.blockers.includes("BW_BASELINE_POLICY_WEAKENED"));
    assert.ok(cmpPolicy.diagnostics.every((d) => d.owner === "design"));

    // 3. Candidate .bloodworker/design.lock substitution signed with an attacker/local key!
    const attackerKeys = generateEd25519PemPair();
    const attackerGraph = cloneJson(baselineGraph);
    attackerGraph.authored_obligations = []; // Attacker wipes all ALLOC-01..06 obligations and re-signs design.lock
    const attackerPlan = deriveObligationPlan(attackerGraph).plan;
    signAcceptedDesignLock(rootDir, attackerGraph, attackerPlan, attackerKeys.privateKeyPem, {
      reviewPolicy: "none",
    });

    // Trusted verifier checks against pinned `designKeys.publicKeyPem` -> MUST reject with BW_BASELINE_UNTRUSTED_LOCK!
    const cmpSubstituted = compareAcceptedDesignBaseline(attackerGraph, attackerPlan, {
      rootDir,
      designPublicKeyPem: designKeys.publicKeyPem,
    });
    assert.equal(cmpSubstituted.ok, false);
    assert.equal(cmpSubstituted.verdict, "blocked");
    assert.deepEqual(cmpSubstituted.blockers, ["BW_BASELINE_UNTRUSTED_LOCK"]);
    assert.equal(cmpSubstituted.diagnostics[0].code, "BW_BASELINE_UNTRUSTED_LOCK");
    assert.equal(cmpSubstituted.diagnostics[0].owner, "design");
  });

  test("rejects missing baseline, payload-tampered design.lock, expanded exemptions, and erased graph.bounds", () => {
    const emptyRepo = makeTempDir("bw22-empty-repo-");
    const designKeys = generateEd25519PemPair();
    const graph = cloneJson(SAMPLES.FabricGraph.valid);
    const { plan } = deriveObligationPlan(graph);

    // 1. Missing design.lock on verified target -> BW_BASELINE_MISSING
    const cmpMissing = compareAcceptedDesignBaseline(graph, plan, {
      rootDir: emptyRepo,
      designPublicKeyPem: designKeys.publicKeyPem,
    });
    assert.equal(cmpMissing.ok, false);
    assert.deepEqual(cmpMissing.blockers, ["BW_BASELINE_MISSING"]);
    assert.equal(cmpMissing.diagnostics[0].owner, "design");

    // 2. Tampered lock payload with original keyId/signature preserved -> BW_BASELINE_UNTRUSTED_LOCK
    const { rootDir, designKeys: wsDesignKeys } = setupSignedBaselineWorkspace();
    const lockPath = resolveDesignLockPath(rootDir);
    const rawLock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
    rawLock.bw22Baseline.reviewPolicy = "none";
    fs.writeFileSync(lockPath, JSON.stringify(rawLock), "utf8");

    const verifyTampered = verifyAcceptedDesignLock(rootDir, wsDesignKeys.publicKeyPem);
    assert.equal(verifyTampered.ok, false);
    assert.equal(verifyTampered.code, "BW_BASELINE_UNTRUSTED_LOCK");
    assert.equal(verifyTampered.diagnostics[0].owner, "design");

    // 3. Explicit trusted baseline mode: erasing graph.bounds & expanding exemption scope
    const baseWithBoundsAndOpEx = cloneJson(SAMPLES.FabricGraph.valid);
    baseWithBoundsAndOpEx.bounds = { max_transitions: 16, callers: 2 };
    baseWithBoundsAndOpEx.exemptions = [
      { kind: "ungrounded_ok", subject: "resource.reserve", scope: "operation", operations: ["resource.reserve"] },
    ];
    const basePlan = deriveObligationPlan(baseWithBoundsAndOpEx).plan;

    const candErasedBoundsAndExpandedEx = cloneJson(SAMPLES.FabricGraph.valid);
    delete candErasedBoundsAndExpandedEx.bounds;
    candErasedBoundsAndExpandedEx.exemptions = [
      { kind: "ungrounded_ok", subject: "resource.reserve", scope: "service" },
    ];
    const candPlan = deriveObligationPlan(candErasedBoundsAndExpandedEx).plan;

    const cmpExplicit = compareAcceptedDesignBaseline(candErasedBoundsAndExpandedEx, candPlan, {
      baselineGraph: baseWithBoundsAndOpEx,
      baselinePlan: basePlan,
    });
    assert.equal(cmpExplicit.ok, false);
    assert.ok(cmpExplicit.blockers.includes("BW_POLICY_BOUNDS_REDUCED"));
    assert.ok(cmpExplicit.blockers.includes("BW_BASELINE_EXEMPTION_ADDED"));
    assert.ok(cmpExplicit.diagnostics.every((d) => d.owner === "design"));
  });
});

describe("§6.5 Compatibility · scanMigrationPreview report-only scanner", () => {
  test("lists unresolved derived obligations, explains strict vs verified, and outputs CLI commands without failing non-enrolled builds", () => {
    const legacyGraph = cloneJson(SAMPLES.FabricGraph.valid);
    legacyGraph.fabric.profile = "legacy";
    // Only cover ALLOC-01, leaving derived §3.2 obligations unresolved
    legacyGraph.authored_obligations = [
      {
        rule_id: "ALLOC-01",
        subject: "allocation",
        oracle: "single_commit",
        evidence_types: ["bounded_model", "workerd"],
      },
    ];

    const preview = scanMigrationPreview(legacyGraph, null, {
      enrolled: false,
      runId: "run_preview_01",
      scenarioId: "ALLOC-LOST-COMMIT-01",
      target: "staging",
      existingEvidence: [
        { rule_id: "ALLOC-01", evidence_type: "bounded_model", verdict: "pass" },
      ],
    });

    assert.equal(preview.ok, true);
    assert.equal(preview.reportOnly, true);
    assert.equal(preview.buildFailed, false);
    assert.equal(preview.enrolled, false);
    assert.equal(preview.current_profile, "legacy");
    assert.ok(preview.unresolved_count >= 6);
    assert.ok(
      preview.unresolved_obligations.some(
        (u) => u.rule_id === "ALLOC-01" && u.missing_evidence_types.includes("workerd")
      )
    );
    assert.ok(
      preview.unresolved_obligations.some((u) =>
        u.canonical_directive.startsWith('// @bloodworker.obligation id="BW22-RETRY-resource.reserve"')
      )
    );
    assert.equal(preview.strict_vs_verified.strict.flag, "--strict");
    assert.equal(preview.strict_vs_verified.verified.flag, "--profile verified");
    assert.ok(preview.commands.includes("bloodworker plan --fabric --json"));
    assert.ok(preview.commands.includes("bloodworker verify --fabric --profile verified --strict --e2e --json"));
    assert.ok(
      preview.commands.includes("bloodworker release check --run run_preview_01 --target staging --json")
    );
  });
});
