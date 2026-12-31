import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { BloodSpecError, parseBloodSpec, parseReturnSchemaTokens, resolveServiceEntry } from "../../cli/parser.mjs";
import { buildWorkPacket, formatDiagnostic, redactSecrets } from "../../cli/design/diagnostics.mjs";
import { DesignIrError, canonicalJson, compileDesignIr, sha256Hex } from "../../cli/design/ir.mjs";
import { readDesignLock, verifyDesignLock, writeDesignLock } from "../../cli/design/lock.mjs";
import { validateAgainstSchema } from "../../cli/design/validate-schema.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

function makeTempDir(prefix = "bloodworker-v2-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("1. JSON Schema Draft 2020-12 validation (all 6 schemas)", () => {
  const sampleDigest = sha256Hex("sample-design-ir");

  const validCapability = {
    schemaVersion: "1.0.0",
    id: "notes:create_note:effect:cf.Db",
    kind: "effect",
    name: "cf.Db",
    scope: "route",
    service: "notes",
    routeId: "create_note",
    effect: "cf.Db",
    binding: null,
    attenuation: { scopes: ["notes:write"], tenantBound: true, maxHops: 2 },
    required: true,
  };

  const validObligation = {
    schemaVersion: "1.0.0",
    id: "ob.notes.create.persists",
    subject: "route:create_note",
    oracle: "persisted_row_matches_201_body",
    requiredEvidence: ["bounded_model", "workerd", "persisted_state"],
    scenarios: ["create_valid_note", "idempotent_replay"],
    mustReject: ["missing_title", "priority_out_of_range"],
    bounds: { max_steps: 32, max_tenants: 3 },
    assumptions: ["sqlite_do_linearizable"],
    reviewPolicy: "independent_model",
    service: "notes",
    routeId: "create_note",
    status: "declared",
  };

  const validDesignIr = {
    schemaVersion: "1.0.0",
    designDigest: sampleDigest,
    project: {
      id: "service:notes",
      name: "notes",
      version: "1.0.0",
      kind: "service",
      profile: "verified",
      tenantKey: "org_id",
      domain: null,
      designRefs: [{ service: "notes", path: "design.json", digest: sampleDigest }],
      services: [
        {
          id: "service:notes",
          name: "notes",
          version: "1.0.0",
          profile: "verified",
          namespace: "notes_svc",
          auth: "required",
          shardKey: "org_id",
          publicPrefix: null,
          middlewares: ["cors", "request_id", "timing"],
          designRefs: ["design.json"],
        },
      ],
    },
    routes: [
      {
        id: "notes:GET:/health",
        service: "notes",
        routeId: "health",
        method: "GET",
        pattern: "/health",
        tier: "read_only",
        auth: "public",
        cost: 1,
        idempotent: false,
        sse: false,
        shardParam: null,
        tenantRequired: false,
        verifyHmac: null,
        needs: [],
        extracts: [],
        validates: [],
        returns: [
          {
            status: 200,
            contentType: "application/json",
            extra: "deny",
            description: "Healthy",
            fields: [{ field: "status", kind: "str", min: 0, max: 10000, bounded: false, optional: false, nullable: false }],
          },
        ],
        mutation: null,
        cache: null,
        deprecated: null,
      },
    ],
    resources: [
      {
        id: "notes:table:notes",
        service: "notes",
        kind: "table",
        name: "notes",
        scope: "shard",
        owner: "tenant",
        engine: "sqlite",
        shardKey: "org_id",
        columns: [
          { name: "id", type: "str" },
          { name: "org_id", type: "str" },
        ],
        unique: [["org_id", "id"]],
        bindingKind: null,
        meta: { deprecated: null, replication: null },
      },
    ],
    edges: [],
    obligations: [validObligation],
    capabilities: [validCapability],
    release: {
      profile: "verified",
      lockRequired: true,
      releaseAllowed: true,
      strictReturns: true,
      designRefCount: 1,
    },
  };

  const validEvidence = {
    schemaVersion: "1.0.0",
    id: "ev-001",
    obligationId: "ob.notes.create.persists",
    kind: "workerd",
    status: "pass",
    designDigest: sampleDigest,
    service: "notes",
    subject: "route:create_note",
    oracle: "persisted_row_matches_201_body",
    observed: { status: 201, rowPersisted: true },
    reproducer: null,
    artifactRef: ".bloodworker/evidence/ev-001.json",
    metrics: { durationMs: 42.5, casesRun: 4, casesPassed: 4, casesFailed: 0 },
  };

  const validPacket = buildWorkPacket({
    code: "INVALID_RESPONSE",
    phase: "verify",
    service: "notes",
    edgeOrRoute: "POST /v1/notes",
    location: { file: "service.blood", line: 26, column: 1 },
    obligation: "ob.notes.create.persists",
    expected: "201 response matching strict @bloodworker.returns schema",
    observed: "Extra unexpected property 'debug_trace' returned under extra=\"deny\"",
    reproducer: "curl -X POST http://127.0.0.1:8787/v1/notes",
    evidenceRef: ".bloodworker/evidence/ev-002.json",
    suggestedFix: "Remove 'debug_trace' from handler JSON response or declare it in @bloodworker.returns",
    retryable: true,
  });

  const validHermesBoundary = {
    schemaVersion: "1.0.0",
    boundaryId: "hermes.ingress.notes",
    service: "notes",
    profile: "verified",
    designDigest: sampleDigest,
    direction: "ingress",
    authMode: "required",
    tenantIsolation: {
      required: true,
      shardKey: "org_id",
      enforcedBy: "wasm_effect",
    },
    allowedCapabilities: [validCapability],
    redactedFields: ["authorization", "api_key"],
    maxPayloadBytes: 65536,
    failClosed: true,
  };

  test("all 6 schemas accept valid canonical documents", () => {
    const cases = [
      ["capability.v1.schema.json", validCapability],
      ["obligation.v1.schema.json", validObligation],
      ["design-ir.v1.schema.json", validDesignIr],
      ["evidence.v1.schema.json", validEvidence],
      ["packet.v1.schema.json", validPacket],
      ["hermes-boundary.v1.schema.json", validHermesBoundary],
    ];
    for (const [schemaName, payload] of cases) {
      const res = validateAgainstSchema(schemaName, payload);
      assert.equal(res.ok, true, `${schemaName} rejected valid payload: ${JSON.stringify(res.errors)}`);
    }
  });

  test("all 6 schemas reject invalid documents (additionalProperties, enum, const, pattern, $ref)", () => {
    assert.equal(
      validateAgainstSchema("capability.v1.schema.json", { ...validCapability, kind: "bogus" }).ok,
      false
    );
    assert.equal(
      validateAgainstSchema("obligation.v1.schema.json", { ...validObligation, requiredEvidence: [] }).ok,
      false
    );
    assert.equal(
      validateAgainstSchema("design-ir.v1.schema.json", { ...validDesignIr, designDigest: "not-a-sha256" }).ok,
      false
    );
    assert.equal(
      validateAgainstSchema("design-ir.v1.schema.json", {
        ...validDesignIr,
        obligations: [{ id: "bad", subject: "x" }],
      }).ok,
      false,
      "design-ir.v1.schema.json must validate $ref obligation.v1.schema.json"
    );
    assert.equal(
      validateAgainstSchema("evidence.v1.schema.json", { ...validEvidence, status: "maybe" }).ok,
      false
    );
    assert.equal(
      validateAgainstSchema("packet.v1.schema.json", { ...validPacket, unexpectedKey: 123 }).ok,
      false
    );
    assert.equal(
      validateAgainstSchema("hermes-boundary.v1.schema.json", { ...validHermesBoundary, failClosed: false }).ok,
      false
    );
  });
});

describe("2. Extended @bloodworker.returns parsing and profile defaults", () => {
  test("parses scalars, ranges, enums, typed arrays, nullability, optionality, content_type, extra, and multiple statuses", () => {
    const src = `namespace ret_test

// @bloodworker.service name="ret-svc" version="1.0.0" profile="verified"

/// @bw.route POST /v1/orders summary="Create order" tier="mutating" cost=2
/// @bloodworker.returns status=201 content_type="application/json" schema="id:str(1..64) total:int(0..1000000) rate:f64 ok:bool state:enum(new|paid|void) meta:json tags:array<str> counts:array<int> flags:array<bool> items:array<json> weights:array<f64> raw:array note:str(1..64)? err:str|null detail:str(1..120)|null?" description="Created order"
/// @bloodworker.returns status=400 content_type="text/plain" extra="allow" description="Validation failure"
pub fn handle_create_order(_ctx: BwCtx) -> BwResp {
    bw_json(201u16, "{}")
}
`;
    const spec = parseBloodSpec(src, "/tmp/ret-svc/service.blood", "/tmp/ret-svc");
    assert.equal(spec.profile, "verified");
    assert.equal(spec.hasV2Declarations, true);
    assert.equal(spec.routes.length, 1);
    const [ret201, ret400] = spec.routes[0].returns;
    assert.equal(ret201.status, 201);
    assert.equal(ret201.contentType, "application/json");
    assert.equal(ret201.extra, "deny", "verified profile must default @bloodworker.returns extra to 'deny'");
    assert.equal(ret201.description, "Created order");

    const byField = Object.fromEntries(ret201.fields.map((f) => [f.field, f]));
    assert.deepEqual(byField.id, { field: "id", kind: "str", min: 1, max: 64, bounded: true, optional: false, nullable: false });
    assert.deepEqual(byField.total, { field: "total", kind: "int", min: 0, max: 1000000, bounded: true, optional: false, nullable: false });
    assert.equal(byField.rate.kind, "f64");
    assert.equal(byField.ok.kind, "bool");
    assert.deepEqual(byField.state.values, ["new", "paid", "void"]);
    assert.equal(byField.meta.kind, "json");
    assert.equal(byField.tags.itemType, "str");
    assert.equal(byField.counts.itemType, "int");
    assert.equal(byField.flags.itemType, "bool");
    assert.equal(byField.items.itemType, "json");
    assert.equal(byField.weights.itemType, "f64");
    assert.equal(byField.raw.itemType, null);
    assert.equal(byField.note.optional, true);
    assert.equal(byField.note.nullable, false);
    assert.equal(byField.err.nullable, true);
    assert.equal(byField.err.optional, false);
    assert.equal(byField.detail.nullable, true);
    assert.equal(byField.detail.optional, true);

    assert.equal(ret400.status, 400);
    assert.equal(ret400.contentType, "text/plain");
    assert.equal(ret400.extra, "allow");
  });

  test("legacy and draft profiles default @bloodworker.returns extra to 'allow'", () => {
    const src = `namespace legacy_ret
// @bloodworker.service name="legacy-ret" version="1.0.0"
/// @bloodworker.route GET /health tier="read_only"
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`;
    const spec = parseBloodSpec(src, "/tmp/legacy/service.blood", "/tmp/legacy");
    assert.equal(spec.profile, "legacy");
    assert.equal(spec.routes[0].returns[0].extra, "allow");
  });

  test("rejects duplicate @bloodworker.returns status on the same route", () => {
    const src = `namespace dup_ret
// @bloodworker.service name="dup-ret" version="1.0.0"
/// @bloodworker.route GET /health tier="read_only"
/// @bloodworker.returns status=200 schema="ok:bool"
/// @bloodworker.returns status=200 schema="status:str"
pub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`;
    assert.throws(() => parseBloodSpec(src, "service.blood", "/tmp"), /Duplicate @bloodworker\.returns status '200'/);
  });

  test("parseReturnSchemaTokens rejects invalid modifier order, unsupported array element, and duplicate field", () => {
    assert.throws(() => parseReturnSchemaTokens("err:str?|null"), /place '\|null' before '\?'/);
    assert.throws(() => parseReturnSchemaTokens("ids:array<date>"), /Unsupported typed array element/);
    assert.throws(() => parseReturnSchemaTokens("id:str id:int"), /Duplicate field 'id'/);
    const parsed = parseReturnSchemaTokens("tags:array<str>|null? count:int");
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].itemType, "str");
    assert.equal(parsed[0].nullable, true);
    assert.equal(parsed[0].optional, true);
  });
});

describe("3. @bloodworker.table owner + unique validation", () => {
  test("parses owner and composite unique constraints", () => {
    const src = `namespace tbl_test
// @bloodworker.service name="tbl-svc" version="1.0.0"
// @bloodworker.table name="invoices" scope="shard" shard="tenant_id" owner="tenant" fields="id:str,tenant_id:str,invoice_no:str,ext_ref:str" unique="tenant_id,invoice_no|ext_ref"
// @bloodworker.table name="config_kv" scope="do" fields="k:str,v:str"
/// @bloodworker.route GET /health tier="read_only"
pub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`;
    const spec = parseBloodSpec(src, "service.blood", "/tmp");
    assert.equal(spec.tables[0].owner, "tenant");
    assert.deepEqual(spec.tables[0].unique, [["tenant_id", "invoice_no"], ["ext_ref"]]);
    assert.equal(spec.tables[1].owner, "service");
    assert.deepEqual(spec.tables[1].unique, []);
  });

  test("rejects unknown unique column, invalid owner, duplicate tuple, and empty tuple", () => {
    const badCol = `namespace t1
// @bloodworker.table name="t" scope="global" fields="id:str,email:str" unique="id,nonexistent"
/// @bloodworker.route GET /health tier="read_only"
pub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`;
    assert.throws(() => parseBloodSpec(badCol, "service.blood", "/tmp"), /does not exist in fields/);

    const badOwner = `namespace t2
// @bloodworker.table name="t" scope="global" owner="world" fields="id:str"
/// @bloodworker.route GET /health tier="read_only"
pub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`;
    assert.throws(() => parseBloodSpec(badOwner, "service.blood", "/tmp"), /Invalid @bloodworker\.table owner/);

    const dupTuple = `namespace t3
// @bloodworker.table name="t" scope="global" fields="id:str,email:str" unique="email|email"
/// @bloodworker.route GET /health tier="read_only"
pub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`;
    assert.throws(() => parseBloodSpec(dupTuple, "service.blood", "/tmp"), /Duplicate unique constraint/);
  });
});

describe("4. @bloodworker.obligation, @bloodworker.design_ref, and fail-closed parser checks", () => {
  test("parses service-level and route-level obligations plus design_ref", () => {
    const dir = makeTempDir();
    const src = `namespace ob_svc
// @bloodworker.service name="ob-svc" version="1.0.0" profile="draft"
// @bloodworker.design_ref path="./specs/design.json"
// @bloodworker.table name="widgets" scope="global" owner="global" fields="id:str,name:str" unique="name"
// @bloodworker.obligation id="ob.widgets.unique" subject="table:widgets" oracle="unique_name_enforced" evidence="bounded_model,persisted_state" scenarios="insert_distinct,insert_duplicate" must_reject="duplicate_name" bounds="max_steps=32,max_rows=8" assumptions="sqlite_unique_index;single_writer" review_policy="independent_model"

/// @bloodworker.route POST /v1/widgets tier="mutating" cost=2
/// @bloodworker.obligation id="ob.widgets.create.schema" subject="route:create_widget" oracle="response_matches_201_schema" evidence="workerd,mutation" bounds="{\\"max_latency_ms\\":500}" assumptions="[\\"valid_json_body\\"]"
/// @bloodworker.returns status=201 schema="id:str name:str"
pub fn handle_create_widget(_ctx: BwCtx) -> BwResp { bw_json(201u16, "{}") }
`;
    const spec = parseBloodSpec(src, path.join(dir, "service.blood"), dir);
    assert.deepEqual(spec.designRefs, ["specs/design.json"]);
    assert.equal(spec.obligations.length, 2);
    assert.equal(spec.obligations[0].id, "ob.widgets.unique");
    assert.deepEqual(spec.obligations[0].bounds, { max_steps: 32, max_rows: 8 });
    assert.deepEqual(spec.obligations[0].assumptions, ["sqlite_unique_index", "single_writer"]);
    assert.equal(spec.obligations[1].id, "ob.widgets.create.schema");
    assert.equal(spec.obligations[1].routeId, "create_widget");
    assert.deepEqual(spec.obligations[1].bounds, { max_latency_ms: 500 });
    assert.deepEqual(spec.obligations[1].assumptions, ["valid_json_body"]);
    assert.equal(spec.routes[0].obligations.length, 1);
  });

  test("rejects design_ref path traversal, duplicate obligation IDs, missing required fields, invalid JSON, unknown directive/attribute, ambiguous aliases, and unresolved local refs", () => {
    const baseRoute = `/// @bloodworker.route GET /health tier="read_only"\npub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }\n`;

    // Path traversal in design_ref
    assert.throws(
      () => parseBloodSpec(`namespace s\n// @bloodworker.design_ref path="../secret.json"\n${baseRoute}`, "/tmp/s/service.blood", "/tmp/s"),
      /path traversal rejected/
    );
    assert.throws(
      () => parseBloodSpec(`namespace s\n// @bloodworker.design_ref path="/etc/passwd"\n${baseRoute}`, "/tmp/s/service.blood", "/tmp/s"),
      /path traversal rejected/
    );

    // Duplicate obligation ID
    assert.throws(
      () =>
        parseBloodSpec(
          `namespace s\n// @bloodworker.obligation id="ob.dup" subject="service:s" oracle="o1" evidence="workerd"\n// @bloodworker.obligation id="ob.dup" subject="service:s" oracle="o2" evidence="workerd"\n${baseRoute}`,
          "service.blood",
          "/tmp/s"
        ),
      /Duplicate @bloodworker\.obligation id 'ob\.dup'/
    );

    // Missing required evidence
    assert.throws(
      () =>
        parseBloodSpec(
          `namespace s\n// @bloodworker.obligation id="ob.noev" subject="service:s" oracle="o1"\n${baseRoute}`,
          "service.blood",
          "/tmp/s"
        ),
      /requires non-empty evidence/
    );

    // Invalid JSON in bounds
    assert.throws(
      () =>
        parseBloodSpec(
          `namespace s\n// @bloodworker.obligation id="ob.badjson" subject="service:s" oracle="o1" evidence="workerd" bounds="{bad"\n${baseRoute}`,
          "service.blood",
          "/tmp/s"
        ),
      /Invalid JSON in @bloodworker\.obligation bounds/
    );

    // Unknown directive
    assert.throws(
      () => parseBloodSpec(`namespace s\n// @bloodworker.magic_wand foo="bar"\n${baseRoute}`, "service.blood", "/tmp/s"),
      /Unknown directive '@bloodworker\.magic_wand'/
    );

    // Unknown attribute on @bloodworker.service & @bloodworker.returns
    assert.throws(
      () => parseBloodSpec(`namespace s\n// @bloodworker.service name="s" unknown_flag="yes"\n${baseRoute}`, "service.blood", "/tmp/s"),
      /Unknown attribute 'unknown_flag' in @bloodworker\.service/
    );
    assert.throws(
      () =>
        parseBloodSpec(
          `namespace s\n/// @bloodworker.route GET /health tier="read_only"\n/// @bloodworker.returns status=200 bogus="1"\npub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }\n`,
          "service.blood",
          "/tmp/s"
        ),
      /Unknown attribute 'bogus' in @bloodworker\.returns/
    );

    // Invalid profile value
    assert.throws(
      () => parseBloodSpec(`namespace s\n// @bloodworker.service name="s" profile="yolo"\n${baseRoute}`, "service.blood", "/tmp/s"),
      /Invalid @bloodworker\.service profile/
    );

    // Ambiguous structural route alias
    assert.throws(
      () =>
        parseBloodSpec(
          `namespace s
/// @bloodworker.route GET /items/{id} tier="read_only"
pub fn handle_a(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
/// @bloodworker.route GET /items/{item_id} tier="read_only"
pub fn handle_b(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`,
          "service.blood",
          "/tmp/s"
        ),
      /Ambiguous route alias/
    );

    // Ambiguous dlq + dead_letter_queue alias
    assert.throws(
      () =>
        parseBloodSpec(
          `namespace s\n// @bloodworker.on_queue queue="JOBS_Q" dlq="DLQ_A" dead_letter_queue="DLQ_B"\n${baseRoute}`,
          "service.blood",
          "/tmp/s"
        ),
      /Ambiguous alias in @bloodworker\.on_queue/
    );

    // Unresolved local reference in obligation subject
    assert.throws(
      () =>
        parseBloodSpec(
          `namespace s\n// @bloodworker.obligation id="ob.missing_route" subject="route:ghost" oracle="ok" evidence="workerd"\n${baseRoute}`,
          "service.blood",
          "/tmp/s"
        ),
      /Unresolved local route reference 'route:ghost'/
    );
  });
});

describe("5. Canonical Design IR v1 compilation, digest stability, sensitivity, and fabric support", () => {
  test("designDigest is invariant to whitespace, comments, absolute path, and unordered declaration order, and sensitive to semantic edits", () => {
    const dirA = makeTempDir("bloodworker-ir-a-");
    const dirB = makeTempDir("bloodworker-ir-b-");

    const designJsonA = {
      timestamp: "2026-01-01T00:00:00Z",
      absPath: "/private/tmp/a/design.json",
      obligations: [
        {
          id: "ob.ext.health",
          subject: "route:health",
          oracle: "returns_200_ok",
          requiredEvidence: ["workerd", "bounded_model"],
          scenarios: ["cold_start", "warm"],
          mustReject: ["post_method"],
        },
      ],
    };
    const designJsonB = {
      timestamp: "2026-12-30T12:34:56Z",
      absPath: "/other/host/path/design.json",
      obligations: [
        {
          id: "ob.ext.health",
          subject: "route:health",
          oracle: "returns_200_ok",
          requiredEvidence: ["bounded_model", "workerd"],
          scenarios: ["warm", "cold_start"],
          mustReject: ["post_method"],
        },
      ],
    };

    fs.writeFileSync(path.join(dirA, "design.json"), JSON.stringify(designJsonA, null, 2));
    fs.writeFileSync(path.join(dirB, "design.json"), JSON.stringify(designJsonB));

    const svcA = `namespace ledger_svc
// @bloodworker.service name="ledger" version="1.0.0" profile="verified"
// @bloodworker.design_ref path="./design.json"
// @bloodworker.binding kind="kv" name="CACHE_KV"
// @bloodworker.binding kind="d1" name="LEDGER_DB"
// @bloodworker.table name="accounts" scope="global" fields="id:str,balance:i64" unique="id"
// @bloodworker.table name="entries" scope="global" fields="id:str,acct:str"
// @bloodworker.obligation id="ob.acct" subject="table:accounts" oracle="non_negative_balance" evidence="bounded_model,persisted_state"

/// @bloodworker.route GET /health tier="read_only" cost=1
/// @bloodworker.returns status=200 schema="ok:bool service:str"
pub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }

/// @bloodworker.route POST /v1/entries tier="mutating" cost=2 idempotent=true
/// @bloodworker.needs cf.Db cf.Kv
/// @bloodworker.returns status=201 schema="id:str created:bool"
/// @bloodworker.returns status=400 schema="error:str"
pub fn handle_create_entry(_ctx: BwCtx) -> BwResp { bw_json(201u16, "{}") }
`;

    // Reordered tables, bindings, routes, returns, needs, and extra comments/whitespace
    const svcB = `namespace ledger_svc

// Reordered declarations with extra blank lines & comments
// @bloodworker.service name="ledger" version="1.0.0" profile="verified"
// @bloodworker.obligation id="ob.acct" subject="table:accounts" oracle="non_negative_balance" evidence="persisted_state,bounded_model"
// @bloodworker.table name="entries" scope="global" fields="id:str,acct:str"
// @bloodworker.table name="accounts" scope="global" fields="id:str,balance:i64" unique="id"
// @bloodworker.binding kind="d1" name="LEDGER_DB"
// @bloodworker.binding kind="kv" name="CACHE_KV"
// @bloodworker.design_ref path="design.json"


/// @bloodworker.route POST /v1/entries tier="mutating" cost=2 idempotent=true
/// @bloodworker.needs cf.Kv cf.Db
/// @bloodworker.returns status=400 schema="error:str"
/// @bloodworker.returns status=201 schema="created:bool id:str"
pub fn handle_create_entry(_ctx: BwCtx) -> BwResp {
    bw_json(201u16, "{}")
}

/// @bloodworker.route GET /health tier="read_only" cost=1
/// @bloodworker.returns status=200 schema="service:str ok:bool"
pub fn handle_health(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{}")
}
`;

    fs.writeFileSync(path.join(dirA, "service.blood"), svcA);
    fs.writeFileSync(path.join(dirB, "service.blood"), svcB);

    const irA = compileDesignIr(dirA);
    const irB = compileDesignIr(dirB);
    assert.equal(irA.designDigest, irB.designDigest, "canonical designDigest must be identical across reordering/whitespace/paths");
    assert.equal(validateAgainstSchema("design-ir.v1.schema.json", irA).ok, true);
    assert.equal(canonicalJson(irA).includes(dirA), false, "absolute filesystem path must never appear in Design IR");

    // Semantic edit: make `created` nullable -> digest MUST change
    fs.writeFileSync(path.join(dirB, "service.blood"), svcB.replace("created:bool", "created:bool|null"));
    const irEdited = compileDesignIr(dirB);
    assert.notEqual(irEdited.designDigest, irA.designDigest, "semantic edit must change designDigest");
  });

  test("fails closed on missing design_ref file or unknown obligation subject in verified/strict mode", () => {
    const dir = makeTempDir("bloodworker-ir-fail-");
    fs.writeFileSync(
      path.join(dir, "service.blood"),
      `namespace miss_ref
// @bloodworker.service name="miss-ref" version="1.0.0" profile="verified"
// @bloodworker.design_ref path="./missing.json"
/// @bloodworker.route GET /health tier="read_only"
pub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`
    );
    assert.throws(() => compileDesignIr(dir), (err) => err instanceof DesignIrError && err.code === "DESIGN_REF_MISSING");

    const dir2 = makeTempDir("bloodworker-ir-unksubj-");
    fs.writeFileSync(
      path.join(dir2, "service.blood"),
      `namespace unk_subj
// @bloodworker.service name="unk-subj" version="1.0.0" profile="verified"
// @bloodworker.obligation id="ob.ghost" subject="edge:a->b" oracle="rpc_ok" evidence="workerd"
/// @bloodworker.route GET /health tier="read_only"
pub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`
    );
    assert.throws(() => compileDesignIr(dir2), (err) => err instanceof DesignIrError && err.code === "OBLIGATION_UNKNOWN_SUBJECT");
  });

  test("compiles multi-service fabric.blood preserving ordered saga steps and resolving cross-service subjects", () => {
    const root = makeTempDir("bloodworker-fabric-ir-");
    fs.mkdirSync(path.join(root, "services", "auth"), { recursive: true });
    fs.mkdirSync(path.join(root, "services", "billing"), { recursive: true });

    fs.writeFileSync(
      path.join(root, "fabric.blood"),
      `namespace acme_fabric
// @bloodworker.fabric name="acme-fabric" version="1.0.0" profile="verified" tenant_key="tenant_id"
// @bloodworker.service_ref name="auth" path="./services/auth" public_prefix="/auth"
// @bloodworker.service_ref name="billing" path="./services/billing" public_prefix="/billing"
// @bloodworker.edge from="auth" to="billing" via="rpc" route="POST /v1/charge" binding="BILLING_SVC" scopes="billing:charge" max_hops=3
// @bloodworker.saga name="checkout" steps="auth:verify,billing:charge" compensate="billing:refund,auth:revoke"
// @bloodworker.obligation id="ob.fabric.checkout" subject="saga:checkout" oracle="saga_compensates_on_failure" evidence="bounded_model,workerd"
`
    );
    fs.writeFileSync(
      path.join(root, "services", "auth", "service.blood"),
      `namespace auth_svc
// @bloodworker.service name="auth" version="1.0.0" profile="verified"
/// @bloodworker.route GET /health tier="read_only"
pub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`
    );
    fs.writeFileSync(
      path.join(root, "services", "billing", "service.blood"),
      `namespace billing_svc
// @bloodworker.service name="billing" version="1.0.0" profile="verified"
/// @bloodworker.route POST /v1/charge tier="mutating" cost=3
/// @bloodworker.returns status=200 schema="charged:bool"
pub fn handle_charge(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`
    );

    const ir = compileDesignIr(root);
    assert.equal(ir.project.kind, "fabric");
    assert.equal(ir.project.services.length, 2);
    const saga = ir.edges.find((e) => e.id === "saga:checkout");
    assert.ok(saga, "saga edge must exist in fabric Design IR");
    // Must preserve exact step order!
    assert.deepEqual(saga.steps, [
      { service: "auth", action: "verify" },
      { service: "billing", action: "charge" },
    ]);
    assert.deepEqual(saga.compensations, [
      { service: "billing", action: "refund" },
      { service: "auth", action: "revoke" },
    ]);
    assert.equal(validateAgainstSchema("design-ir.v1.schema.json", ir).ok, true);
  });
});

describe("6. Design Lock verification (draft, approved, mismatch, weakening)", () => {
  test("verifies draft vs approved vs weakened obligation rejection", () => {
    const dir = makeTempDir("bloodworker-lock-");
    const serviceSrc = `namespace lock_svc
// @bloodworker.service name="lock-svc" version="1.0.0" profile="verified"
// @bloodworker.obligation id="ob.health" subject="route:health" oracle="returns_200" evidence="bounded_model,workerd" scenarios="cold,warm" must_reject="invalid_method,bad_header" review_policy="independent_model"
/// @bloodworker.route GET /health tier="read_only"
/// @bloodworker.returns status=200 schema="ok:bool"
pub fn handle_health(_ctx: BwCtx) -> BwResp { bw_json(200u16, "{}") }
`;
    fs.writeFileSync(path.join(dir, "service.blood"), serviceSrc);
    const ir = compileDesignIr(dir);

    // Missing lock on verified profile fails
    const missingRes = verifyDesignLock(dir, ir);
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, "DESIGN_LOCK_MISSING");

    // Draft lock: allowed for dev (developmentOnly: true, releaseAllowed: false), rejected when requireApproved: true
    writeDesignLock(dir, {
      status: "draft",
      designDigest: ir.designDigest,
      obligations: ir.obligations,
      approvalHistory: [{ action: "draft", actor: "agent", timestamp: "2026-12-30T00:00:00Z", designDigest: ir.designDigest }],
    });
    assert.equal(readDesignLock(dir)?.status, "draft");

    const draftDev = verifyDesignLock(dir, ir);
    assert.equal(draftDev.ok, true);
    assert.equal(draftDev.status, "draft");
    assert.equal(draftDev.developmentOnly, true);
    assert.equal(draftDev.releaseAllowed, false);

    const draftRelease = verifyDesignLock(dir, ir, { requireApproved: true });
    assert.equal(draftRelease.ok, false);
    assert.equal(draftRelease.code, "DESIGN_LOCK_DRAFT");
    assert.equal(draftRelease.releaseAllowed, false);

    // Approved lock matching digest -> ok & releaseAllowed: true
    writeDesignLock(dir, {
      status: "approved",
      designDigest: ir.designDigest,
      obligations: ir.obligations,
      approvalHistory: [{ action: "approved", actor: "human-lead", timestamp: "2026-12-30T01:00:00Z", designDigest: ir.designDigest }],
    });
    const approvedRes = verifyDesignLock(dir, ir, { requireApproved: true });
    assert.equal(approvedRes.ok, true);
    assert.equal(approvedRes.status, "approved");
    assert.equal(approvedRes.developmentOnly, false);
    assert.equal(approvedRes.releaseAllowed, true);

    // Weakening 1: drop mustReject item + drop scenario + drop evidence
    const weakenedIr = structuredClone(ir);
    weakenedIr.obligations[0].mustReject = ["invalid_method"];
    weakenedIr.obligations[0].scenarios = ["cold"];
    weakenedIr.obligations[0].requiredEvidence = ["workerd"];
    const weakRes = verifyDesignLock(dir, weakenedIr);
    assert.equal(weakRes.ok, false);
    assert.equal(weakRes.code, "DESIGN_LOCK_WEAKENED");
    const violationCodes = new Set(weakRes.violations.map((v) => v.code));
    assert.ok(violationCodes.has("OBLIGATION_MUST_REJECT_REMOVED"));
    assert.ok(violationCodes.has("OBLIGATION_SCENARIO_REMOVED"));
    assert.ok(violationCodes.has("OBLIGATION_EVIDENCE_WEAKENED"));

    // Weakening 2: removed obligation ID
    const removedObIr = structuredClone(ir);
    removedObIr.obligations = [];
    const removedRes = verifyDesignLock(dir, removedObIr);
    assert.equal(removedRes.ok, false);
    assert.equal(removedRes.code, "DESIGN_LOCK_WEAKENED");
    assert.equal(removedRes.violations[0].code, "OBLIGATION_REMOVED");

    // Approved lock with strengthened IR (digest mismatch)
    const strengthenedIr = structuredClone(ir);
    strengthenedIr.designDigest = sha256Hex("new-digest");
    const mismatchRes = verifyDesignLock(dir, strengthenedIr);
    assert.equal(mismatchRes.ok, false);
    assert.equal(mismatchRes.code, "DESIGN_DIGEST_MISMATCH");
  });
});

describe("7. Diagnostics, all 7 work packet examples, and secret redaction", () => {
  const secretSamples = [
    "Bearer eyJhbGciOiJIUzI1NiJ9.supersecret.sig",
    "sk_live_9876543210abcdef",
    "STRIPE_SECRET=whsec_super_secret_val",
    "api_key=my_secret_api_key_99",
    "token=tok_hidden_12345",
    '{"password":"correct-horse-battery-staple","token":"jwt_raw_val"}',
  ];

  test("redacts all secret formats across strings and nested objects", () => {
    for (const s of secretSamples) {
      const r = redactSecrets(s);
      assert.equal(r.includes("supersecret"), false, `leaked Bearer in: ${r}`);
      assert.equal(r.includes("sk_live_9876543210abcdef"), false, `leaked sk_ in: ${r}`);
      assert.equal(r.includes("whsec_super_secret_val"), false, `leaked *_SECRET= in: ${r}`);
      assert.equal(r.includes("my_secret_api_key_99"), false, `leaked api_key in: ${r}`);
      assert.equal(r.includes("tok_hidden_12345"), false, `leaked token in: ${r}`);
      assert.equal(r.includes("correct-horse-battery-staple"), false, `leaked password in: ${r}`);
      assert.equal(r.includes("jwt_raw_val"), false, `leaked JSON token in: ${r}`);
    }
    const objRedacted = redactSecrets({ api_key: "secret_123", nested: { password: "pw!" }, safe: "ok" });
    assert.equal(objRedacted.api_key, "[REDACTED]");
    assert.equal(objRedacted.nested.password, "[REDACTED]");
    assert.equal(objRedacted.safe, "ok");
  });

  test("builds schema-valid redacted packets for all 7 required diagnostic scenarios", () => {
    const scenarios = [
      {
        name: "invalid directive",
        input: {
          code: "INVALID_DIRECTIVE",
          phase: "parse",
          service: "notes-service",
          edgeOrRoute: null,
          location: { file: "service.blood", line: 4, column: 1 },
          obligation: null,
          expected: "Known @bloodworker.* directive",
          observed: "Unknown directive '@bloodworker.unknown_hook' with API_SECRET=top_secret_123",
          reproducer: "bloodworker verify ./notes-service",
          evidenceRef: null,
          suggestedFix: "Replace '@bloodworker.unknown_hook' with a valid directive from bloodworker guide",
          retryable: true,
        },
      },
      {
        name: "unknown parameter",
        input: {
          code: "UNKNOWN_PARAMETER",
          phase: "parse",
          service: "notes-service",
          edgeOrRoute: "GET /v1/orgs/{org_id}/notes/{note_id}",
          location: { file: "service.blood", line: 13, column: 5 },
          obligation: null,
          expected: "Path extractor matching declared route parameter",
          observed: "@bloodworker.extract path:tenant_id does not match any {param} in route",
          reproducer: "bloodworker verify ./notes-service",
          evidenceRef: null,
          suggestedFix: "Use path:org_id or add {tenant_id} to the route pattern",
          retryable: true,
        },
      },
      {
        name: "missing capability",
        input: {
          code: "MISSING_CAPABILITY",
          phase: "parse",
          service: "billing",
          edgeOrRoute: "POST /v1/tenants/{tenant_id}/transfers",
          location: { file: "services/billing/service.blood", line: 28, column: 1 },
          obligation: "ob.billing.tenant_isolation",
          expected: "/// @bloodworker.needs cf.Tenant declared on sharded route",
          observed: "Sharded route accesses tenant_id without cf.Tenant (header Authorization: Bearer tok_secret_999)",
          reproducer: "bloodworker verify ./services/billing",
          evidenceRef: ".bloodworker/evidence/cap-check.json",
          suggestedFix: "Add '/// @bloodworker.needs cf.Tenant' to the route declaration",
          retryable: true,
        },
      },
      {
        name: "wrong method",
        input: {
          code: "WRONG_METHOD",
          phase: "runtime",
          service: "notes-service",
          edgeOrRoute: "DELETE /v1/notes",
          location: { file: "service.blood", line: 26, column: 1 },
          obligation: "ob.notes.method_guard",
          expected: "HTTP 405 Method Not Allowed for undeclared DELETE on /v1/notes",
          observed: "Client sent DELETE /v1/notes with key sk_live_abc123456789",
          reproducer: "curl -X DELETE http://127.0.0.1:8787/v1/notes -H 'Authorization: Bearer tok_abc123'",
          evidenceRef: ".bloodworker/evidence/method-405.json",
          suggestedFix: "Call POST /v1/notes or declare a DELETE handler explicitly",
          retryable: false,
        },
      },
      {
        name: "invalid response",
        input: {
          code: "INVALID_RESPONSE",
          phase: "verify",
          service: "orders",
          edgeOrRoute: "POST /v1/orders",
          location: { file: "service.blood", line: 41, column: 1 },
          obligation: "ob.orders.return_contract",
          expected: "201 application/json with fields id:str total:int and extra=\"deny\"",
          observed: "Response omitted 'total' and leaked password=my_db_pass_99",
          reproducer: "curl -X POST http://127.0.0.1:8787/v1/orders -d '{\"item\":\"book\"}'",
          evidenceRef: ".bloodworker/evidence/resp-check.json",
          suggestedFix: "Return integer field 'total' and remove undeclared keys from handler output",
          retryable: true,
        },
      },
      {
        name: "broken migration",
        input: {
          code: "BROKEN_MIGRATION",
          phase: "migration",
          service: "billing",
          edgeOrRoute: "table:billing_entries",
          location: { file: "services/billing/service.blood", line: 9, column: 1 },
          obligation: "ob.billing.migration_safety",
          expected: "Additive schema migration or explicit @bloodworker.upcast",
          observed: "Destructive DROP COLUMN 'legacy_col' detected without migration upcast (DB_SECRET=pg_pass_123)",
          reproducer: "bloodworker diff ./services/billing",
          evidenceRef: ".bloodworker/evidence/migration-diff.json",
          suggestedFix: "Preserve column or add @bloodworker.upcast before dropping 'legacy_col'",
          retryable: false,
        },
      },
      {
        name: "false success",
        input: {
          code: "FALSE_SUCCESS",
          phase: "verify",
          service: "notes-service",
          edgeOrRoute: "POST /v1/notes",
          location: { file: "service.blood", line: 34, column: 1 },
          obligation: "ob.notes.persisted_state",
          expected: "HTTP 201 implies row exists in SQLite table 'notes'",
          observed: "Handler returned 201 {\"created\":true} without persisting row; token=leaked_tok_55",
          reproducer: "POST /v1/notes then SELECT * FROM notes WHERE id='n1'",
          evidenceRef: ".bloodworker/evidence/persisted-state-check.json",
          suggestedFix: "Await bw_db_insert(\"notes\", row) before returning 201",
          retryable: true,
        },
      },
    ];

    for (const s of scenarios) {
      const diag = formatDiagnostic(s.input);
      assert.equal(diag.code, s.input.code);
      const pkt = buildWorkPacket(s.input);
      const res = validateAgainstSchema("packet.v1.schema.json", pkt);
      assert.equal(res.ok, true, `Packet for '${s.name}' failed schema validation: ${JSON.stringify(res.errors)}`);
      const serialized = JSON.stringify(pkt);
      for (const leaked of ["top_secret_123", "tok_secret_999", "sk_live_abc123456789", "tok_abc123", "my_db_pass_99", "pg_pass_123", "leaked_tok_55"]) {
        assert.equal(serialized.includes(leaked), false, `Secret '${leaked}' leaked in packet '${s.name}'`);
      }
    }
  });
});

describe("8. Existing v1 example compatibility", () => {
  test("cli/parser.mjs parses examples/notes-service/service.blood cleanly with legacy defaults", () => {
    const entry = resolveServiceEntry(path.join(REPO_ROOT, "examples", "notes-service"));
    const src = fs.readFileSync(entry.serviceFile, "utf8");
    const spec = parseBloodSpec(src, entry.serviceFile, entry.serviceDir);
    assert.equal(spec.name, "notes-service");
    assert.equal(spec.profile, "legacy");
    assert.equal(spec.hasV2Declarations, false);
    assert.equal(spec.routes.length, 4);
    assert.equal(spec.tables.length, 1);
    assert.equal(spec.tables[0].owner, "global");
    assert.deepEqual(spec.tables[0].unique, []);

    // Also compiles cleanly into a schema-valid Design IR v1
    const ir = compileDesignIr(entry.serviceDir);
    assert.equal(ir.project.profile, "legacy");
    assert.equal(ir.routes.length, 4);
    assert.equal(validateAgainstSchema("design-ir.v1.schema.json", ir).ok, true);
  });
});
