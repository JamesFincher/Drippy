import assert from "node:assert/strict";
import test from "node:test";
import { classifyConsumerCompatibility, diffBloodSpecs } from "../../cli/diff.mjs";
import { applyMigrationSteps, rehearseMigration } from "../../cli/migrations/rehearse.mjs";
import { parseBloodSpec } from "../../cli/parser.mjs";

function parseSpec(source, name = "service.blood") {
  return parseBloodSpec(source, name, "/tmp/seatlab-fixture");
}

const SEATLAB_V1_0_SPEC = `namespace seatlab
// @bloodworker.service name="seatlab" version="1.0.0" profile="verified"
// @bloodworker.table name="shows" scope="global" fields="id:str,title:str,capacity:i64,remaining_seats:i64"
// @bloodworker.table name="reservations" scope="global" fields="id:str,show_id:str,seats:i64,hold_token:str,status:str" unique="show_id,hold_token"

/// @bloodworker.route POST /v1/shows/{show_id}/reserve summary="Reserve seats" tier="mutating" cost=2 idempotent=true
/// @bloodworker.extract path:show_id
/// @bloodworker.validate seats:int(1..8) hold_token:str(4..64)
/// @bloodworker.returns status=200 content_type="application/json" extra="deny" schema="receipt_id:str(4..64) show_id:str seats:int(1..8) remaining_seats:int(0..1000) status:enum(confirmed|pending)"
pub fn handle_reserve(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{}")
}
`;

// SeatLab SQLite fixtures (provenance: reconstructed_from_upgradespec_v2)
const SEATLAB_V1_SCHEMA_SQL = `
CREATE TABLE shows (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity >= 0),
  remaining_seats INTEGER NOT NULL CHECK (remaining_seats >= 0)
);

CREATE TABLE reservations (
  id TEXT PRIMARY KEY,
  show_id TEXT NOT NULL REFERENCES shows(id),
  seats INTEGER NOT NULL CHECK (seats > 0),
  hold_token TEXT NOT NULL,
  status TEXT NOT NULL,
  UNIQUE (show_id, hold_token)
);

CREATE INDEX idx_reservations_show_id ON reservations(show_id);
`;

const SEATLAB_V1_SEED_SQL = `
INSERT INTO shows (id, title, capacity, remaining_seats)
VALUES ('show_1', 'Midnight Jazz', 10, 8);

INSERT INTO reservations (id, show_id, seats, hold_token, status)
VALUES ('rcpt_001', 'show_1', 2, 'tok_001', 'confirmed');
`;

const SEATLAB_V1_1_SCHEMA_SQL = `
CREATE TABLE shows (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  capacity INTEGER NOT NULL CHECK (capacity >= 0),
  remaining_seats INTEGER NOT NULL CHECK (remaining_seats >= 0)
);

CREATE TABLE reservations (
  id TEXT PRIMARY KEY,
  show_id TEXT NOT NULL REFERENCES shows(id),
  seats INTEGER NOT NULL CHECK (seats > 0),
  hold_token TEXT NOT NULL,
  status TEXT NOT NULL,
  zone TEXT NOT NULL,
  UNIQUE (show_id, hold_token)
);

CREATE INDEX idx_reservations_show_id ON reservations(show_id);
`;

const SEATLAB_APPROVED_BACKFILL_STEPS = [
  {
    id: "001_expand_add_nullable_zone",
    description: "Expand reservations with nullable staging column zone",
    sql: `ALTER TABLE reservations ADD COLUMN zone TEXT;`,
  },
  {
    id: "002_backfill_approved_floor_zone",
    description: "Apply domain-approved backfill ('floor') for pre-1.1.0 reservations",
    sql: `UPDATE reservations SET zone = 'floor' WHERE zone IS NULL;`,
  },
  {
    id: "003_contract_rebuild_not_null_and_indexes",
    description: "Rebuild reservations table with zone TEXT NOT NULL, preserving rows, UNIQUE(show_id, hold_token), and indexes",
    sql: `
      CREATE TABLE reservations__v1_1 (
        id TEXT PRIMARY KEY,
        show_id TEXT NOT NULL REFERENCES shows(id),
        seats INTEGER NOT NULL CHECK (seats > 0),
        hold_token TEXT NOT NULL,
        status TEXT NOT NULL,
        zone TEXT NOT NULL,
        UNIQUE (show_id, hold_token)
      );
      INSERT INTO reservations__v1_1 (id, show_id, seats, hold_token, status, zone)
      SELECT id, show_id, seats, hold_token, status, zone FROM reservations;
      DROP TABLE reservations;
      ALTER TABLE reservations__v1_1 RENAME TO reservations;
      CREATE INDEX idx_reservations_show_id ON reservations(show_id);
    `,
  },
];

function seatlabOldClientRead(db) {
  const show = db
    .prepare(`SELECT id, title, capacity, remaining_seats FROM shows WHERE id = 'show_1'`)
    .get();
  const receipt = db
    .prepare(`SELECT id, show_id, seats, hold_token, status FROM reservations WHERE id = 'rcpt_001'`)
    .get();
  if (!show || !receipt) {
    return { ok: false, error: "Missing expected v1.0.0 show or receipt row" };
  }
  if (show.capacity !== 10 || show.remaining_seats !== 8) {
    return { ok: false, error: `Expected 10/8 seat balance, got ${show.capacity}/${show.remaining_seats}` };
  }
  if (receipt.seats !== 2 || receipt.hold_token !== "tok_001" || receipt.status !== "confirmed") {
    return { ok: false, error: `Corrupted v1.0.0 receipt: ${JSON.stringify(receipt)}` };
  }
  return { ok: true, show, receipt };
}

function seatlabNewClientRead(db, { strategy }) {
  const rows = db
    .prepare(`SELECT id, show_id, seats, hold_token, status, zone FROM reservations ORDER BY id`)
    .all();
  if (strategy === "fresh_install") {
    return { ok: true, count: rows.length };
  }
  if (rows.length !== 1) {
    return { ok: false, error: `Expected 1 reservation row, got ${rows.length}` };
  }
  const rcpt = rows[0];
  if (typeof rcpt.zone !== "string" || rcpt.zone.length === 0) {
    return { ok: false, error: `Contract violation: reservations.zone must be non-null string, got ${JSON.stringify(rcpt.zone)}` };
  }
  return { ok: true, receipt: rcpt };
}

function seatlabVerifyInvariants(db, { strategy }) {
  const show = db.prepare(`SELECT capacity, remaining_seats FROM shows WHERE id = 'show_1'`).get();
  const agg = db.prepare(`SELECT COUNT(*) AS cnt, COALESCE(SUM(seats), 0) AS total_seats FROM reservations WHERE show_id = 'show_1'`).get();
  if (!show || Number(show.remaining_seats) + Number(agg.total_seats) !== Number(show.capacity)) {
    return { ok: false, error: "Seat conservation invariant violated (remaining_seats + SUM(seats) != capacity)" };
  }
  if (Number(agg.cnt) !== 1 || Number(show.remaining_seats) !== 8) {
    return { ok: false, error: `Unexpected counts: reservations=${agg.cnt}, remaining=${show.remaining_seats}` };
  }

  // Verify UNIQUE(show_id, hold_token) is actively enforced
  let uniqueEnforced = false;
  try {
    db.exec("SAVEPOINT inv_unique;");
    db.prepare(
      `INSERT INTO reservations (id, show_id, seats, hold_token, status${strategy === "no_migration" ? "" : ", zone"})
       VALUES ('rcpt_dup', 'show_1', 1, 'tok_001', 'confirmed'${strategy === "no_migration" ? "" : ", 'floor'"})`
    ).run();
    db.exec("ROLLBACK TO inv_unique; RELEASE inv_unique;");
  } catch (err) {
    uniqueEnforced = /UNIQUE constraint failed/i.test(String(err.message));
    try {
      db.exec("ROLLBACK TO inv_unique; RELEASE inv_unique;");
    } catch {}
  }
  if (!uniqueEnforced) {
    return { ok: false, error: "UNIQUE(show_id, hold_token) constraint is NOT enforced" };
  }

  // Verify NOT NULL on reservations.zone is actively enforced on upgraded schema
  let notNullEnforced = false;
  if (strategy !== "no_migration") {
    try {
      db.exec("SAVEPOINT inv_notnull;");
      db.prepare(
        `INSERT INTO reservations (id, show_id, seats, hold_token, status, zone)
         VALUES ('rcpt_null_zone', 'show_1', 1, 'tok_null_check', 'confirmed', NULL)`
      ).run();
      db.exec("ROLLBACK TO inv_notnull; RELEASE inv_notnull;");
    } catch (err) {
      notNullEnforced = /NOT NULL constraint failed/i.test(String(err.message));
      try {
        db.exec("ROLLBACK TO inv_notnull; RELEASE inv_notnull;");
      } catch {}
    }
    if (!notNullEnforced) {
      return { ok: false, error: "NOT NULL constraint on reservations.zone is NOT enforced" };
    }
  }

  // Verify old-client replay insert/read works cleanly via query compatibility
  const idx = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'reservations' AND name = 'idx_reservations_show_id'`)
    .get();
  if (!idx) {
    return { ok: false, error: "Index idx_reservations_show_id missing" };
  }

  return { ok: true, uniqueEnforced, notNullEnforced, indexPreserved: true, remainingSeats: show.remaining_seats };
}

// ============================================================================
// COMP-01: Directional Compatibility (Inputs, 6 SeatLab Output Changes, Open/Closed, Unresolved)
// ============================================================================
test("COMP-01: narrowed input bounds, new mandatory input field, and route param rename are breaking", () => {
  const oldSpec = parseSpec(SEATLAB_V1_0_SPEC);
  const candidateSpec = parseSpec(`namespace seatlab
// @bloodworker.service name="seatlab" version="1.1.0" profile="verified"
// @bloodworker.table name="shows" scope="global" fields="id:str,title:str,capacity:i64,remaining_seats:i64"
// @bloodworker.table name="reservations" scope="global" fields="id:str,show_id:str,seats:i64,hold_token:str,status:str" unique="show_id,hold_token"

/// @bloodworker.route POST /v1/shows/{event_id}/reserve summary="Reserve seats" tier="mutating" cost=2 idempotent=true
/// @bloodworker.extract path:event_id
/// @bloodworker.validate seats:int(1..4) hold_token:str(8..32) zone:str(2..16)
/// @bloodworker.returns status=200 content_type="application/json" extra="deny" schema="receipt_id:str(4..64) show_id:str seats:int(1..8) remaining_seats:int(0..1000) status:enum(confirmed|pending)"
pub fn handle_reserve(_ctx: BwCtx) -> BwResp {
    bw_json(200u16, "{}")
}
`);

  const diff = diffBloodSpecs(oldSpec, candidateSpec);
  assert.equal(diff.ok, false);
  const kinds = new Set(diff.breaking.map((b) => b.kind));
  assert.ok(kinds.has("route_params_changed"), `expected route_params_changed, got ${[...kinds]}`);
  assert.ok(kinds.has("field_bounds_narrowed"), `expected field_bounds_narrowed, got ${[...kinds]}`);
  assert.ok(kinds.has("field_added_required"), `expected field_added_required, got ${[...kinds]}`);
});

test("COMP-01: all 6 SeatLab response declaration changes + content_type + extra_relaxed are breaking", () => {
  const oldSpec = parseSpec(SEATLAB_V1_0_SPEC);

  // 1a. Response status removed + 1b. undeclared 2xx success status added
  const statusChanged = parseSpec(
    SEATLAB_V1_0_SPEC.replace(
      '/// @bloodworker.returns status=200 content_type="application/json" extra="deny" schema="receipt_id:str(4..64) show_id:str seats:int(1..8) remaining_seats:int(0..1000) status:enum(confirmed|pending)"',
      '/// @bloodworker.returns status=201 content_type="application/json" extra="deny" schema="receipt_id:str(4..64) show_id:str seats:int(1..8) remaining_seats:int(0..1000) status:enum(confirmed|pending)"'
    )
  );
  const dStatus = diffBloodSpecs(oldSpec, statusChanged);
  assert.equal(dStatus.ok, false);
  assert.ok(dStatus.breaking.some((b) => b.kind === "response_status_removed"));
  assert.ok(dStatus.breaking.some((b) => b.kind === "response_status_added_breaking"));

  // 2. Required response field removed (`receipt_id` removed)
  const fieldRemoved = parseSpec(
    SEATLAB_V1_0_SPEC.replace(
      'schema="receipt_id:str(4..64) show_id:str seats:int(1..8) remaining_seats:int(0..1000) status:enum(confirmed|pending)"',
      'schema="show_id:str seats:int(1..8) remaining_seats:int(0..1000) status:enum(confirmed|pending)"'
    )
  );
  const dRemoved = diffBloodSpecs(oldSpec, fieldRemoved);
  assert.equal(dRemoved.ok, false);
  assert.ok(dRemoved.breaking.some((b) => b.kind === "response_field_removed" && b.target.endsWith(".receipt_id")));

  // 3. Response field type changed (`seats:int(1..8)` -> `seats:str`)
  const typeChanged = parseSpec(
    SEATLAB_V1_0_SPEC.replace("seats:int(1..8) remaining_seats", "seats:str remaining_seats")
  );
  const dType = diffBloodSpecs(oldSpec, typeChanged);
  assert.equal(dType.ok, false);
  assert.ok(dType.breaking.some((b) => b.kind === "response_field_type_changed" && b.target.endsWith(".seats")));

  // 4. Response field optionality changed (required -> optional) AND non-nullable -> nullable
  const optAndNullable = parseSpec(
    SEATLAB_V1_0_SPEC.replace("receipt_id:str(4..64) show_id:str", "receipt_id:str(4..64)? show_id:str|null")
  );
  const dOpt = diffBloodSpecs(oldSpec, optAndNullable);
  assert.equal(dOpt.ok, false);
  assert.ok(dOpt.breaking.some((b) => b.kind === "response_field_made_optional" && b.target.endsWith(".receipt_id")));
  assert.ok(dOpt.breaking.some((b) => b.kind === "response_field_made_nullable" && b.target.endsWith(".show_id")));

  // 5. Response field range widened (`int(1..8)` -> `int(1..16)` and `str(4..64)` -> `str(2..128)`)
  const boundsWidened = parseSpec(
    SEATLAB_V1_0_SPEC.replace(
      "receipt_id:str(4..64) show_id:str seats:int(1..8)",
      "receipt_id:str(2..128) show_id:str seats:int(1..16)"
    )
  );
  const dBounds = diffBloodSpecs(oldSpec, boundsWidened);
  assert.equal(dBounds.ok, false);
  const widenedTargets = dBounds.breaking.filter((b) => b.kind === "response_bounds_widened").map((b) => b.target);
  assert.equal(widenedTargets.length, 2);
  assert.ok(widenedTargets.some((t) => t.endsWith(".receipt_id")));
  assert.ok(widenedTargets.some((t) => t.endsWith(".seats")));

  // 6. Response enum widened (`confirmed|pending` -> `confirmed|pending|waitlisted`)
  const enumWidened = parseSpec(
    SEATLAB_V1_0_SPEC.replace("status:enum(confirmed|pending)", "status:enum(confirmed|pending|waitlisted)")
  );
  const dEnum = diffBloodSpecs(oldSpec, enumWidened);
  assert.equal(dEnum.ok, false);
  assert.ok(dEnum.breaking.some((b) => b.kind === "response_enum_widened" && b.target.endsWith(".status")));

  // Bonus: content_type changed & extra relaxed (`deny` -> `allow`)
  const ctAndExtra = parseSpec(
    SEATLAB_V1_0_SPEC.replace('content_type="application/json" extra="deny"', 'content_type="text/plain" extra="allow"')
  );
  const dCt = diffBloodSpecs(oldSpec, ctAndExtra);
  assert.equal(dCt.ok, false);
  assert.ok(dCt.breaking.some((b) => b.kind === "response_content_type_changed"));
  assert.ok(dCt.breaking.some((b) => b.kind === "response_extra_relaxed"));

  // Covariant SAFE outputs: narrowing response bounds + removing response enum value is SAFE
  const narrowedSafe = parseSpec(
    SEATLAB_V1_0_SPEC.replace(
      "seats:int(1..8) remaining_seats:int(0..1000) status:enum(confirmed|pending)",
      "seats:int(1..4) remaining_seats:int(0..500) status:enum(confirmed)"
    )
  );
  const dSafe = diffBloodSpecs(oldSpec, narrowedSafe);
  assert.equal(dSafe.ok, true);
  assert.equal(dSafe.breaking.length, 0);
  assert.ok(dSafe.safe.some((s) => s.kind === "response_bounds_narrowed"));
  assert.ok(dSafe.safe.some((s) => s.kind === "response_enum_narrowed"));
});

test("COMP-01: open vs closed consumer classification on additive response fields", () => {
  const oldSpec = parseSpec(SEATLAB_V1_0_SPEC);
  const additiveSpec = parseSpec(
    SEATLAB_V1_0_SPEC.replace(
      'status:enum(confirmed|pending)"',
      'status:enum(confirmed|pending) zone:str(1..32)"'
    )
  );

  const diff = diffBloodSpecs(oldSpec, additiveSpec);
  assert.equal(diff.ok, true);
  assert.equal(diff.breaking.length, 0);
  assert.equal(diff.additive.length, 1);
  assert.equal(diff.additive[0].kind, "response_field_added_open_safe");
  assert.equal(diff.additive[0].closedConsumerBreaking, true);

  const openResult = classifyConsumerCompatibility(diff, { consumerMode: "open" });
  assert.equal(openResult.ok, true);
  assert.equal(openResult.compatible, true);
  assert.equal(openResult.breaking.length, 0);
  assert.equal(openResult.additive.length, 1);

  const closedResult = classifyConsumerCompatibility(diff, { consumerMode: "closed" });
  assert.equal(closedResult.ok, false);
  assert.equal(closedResult.compatible, false);
  assert.equal(closedResult.additive.length, 0);
  assert.equal(closedResult.breaking.length, 1);
  assert.equal(closedResult.breaking[0].kind, "response_field_added_open_safe");
  assert.equal(closedResult.breaking[0].promotedFromAdditive, true);
});

test("COMP-01: unmodeled changes emit unresolved and block verified mode unless explicitly approved", () => {
  const oldSpec = parseSpec(SEATLAB_V1_0_SPEC);
  // Adding an unmodeled @bloodworker.extract header on a verified route
  const withUnmodeledExtract = parseSpec(
    SEATLAB_V1_0_SPEC.replace(
      "/// @bloodworker.extract path:show_id",
      "/// @bloodworker.extract path:show_id header:x-client-region"
    )
  );

  const blockedDiff = diffBloodSpecs(oldSpec, withUnmodeledExtract);
  assert.equal(blockedDiff.breaking.length, 0);
  assert.equal(blockedDiff.unresolved.length, 1);
  assert.equal(blockedDiff.unresolved[0].kind, "route_extract_changed_unmodeled");
  assert.equal(blockedDiff.unresolved[0].approved, false);
  assert.equal(blockedDiff.ok, false, "unapproved unresolved change must block verified mode");

  const openBlocked = classifyConsumerCompatibility(blockedDiff, { consumerMode: "open" });
  assert.equal(openBlocked.ok, false);
  assert.equal(openBlocked.blockingUnresolved.length, 1);

  const approvedDiff = diffBloodSpecs(oldSpec, withUnmodeledExtract, {
    approvedUnresolved: ["route_extract_changed_unmodeled"],
  });
  assert.equal(approvedDiff.unresolved[0].approved, true);
  assert.equal(approvedDiff.ok, true, "explicitly approved unresolved change should unblock verified mode");

  // Also test caller-provided unmodeled behavioral/SQL drift
  const driftDiff = diffBloodSpecs(oldSpec, oldSpec, {
    unmodeledChanges: [{ target: "handle_reserve", detail: "Changed seat hold expiration semantics in handler body" }],
  });
  assert.equal(driftDiff.ok, false);
  assert.equal(driftDiff.unresolved.length, 1);
  assert.equal(driftDiff.unresolved[0].kind, "unmodeled_change");
});

// ============================================================================
// MIG-01 & MIG-02: SeatLab 1.0.0 -> 1.1.0 (zone TEXT NOT NULL) 4-Strategy Rehearsal & Diff Guard
// ============================================================================
test("MIG-01 & MIG-02: SeatLab 1.0.0 -> 1.1.0 compares all 4 strategies and rejects naive nullable ALTER", () => {
  // 1. Verify diffBloodSpecs NEVER classifies adding non-null column `zone:str` as SAFE
  const oldSpec = parseSpec(SEATLAB_V1_0_SPEC);
  const v11Spec = parseSpec(
    SEATLAB_V1_0_SPEC
      .replace('version="1.0.0"', 'version="1.1.0"')
      .replace(
        'fields="id:str,show_id:str,seats:i64,hold_token:str,status:str"',
        'fields="id:str,show_id:str,seats:i64,hold_token:str,status:str,zone:str"'
      )
  );

  const schemaDiff = diffBloodSpecs(oldSpec, v11Spec);
  assert.equal(schemaDiff.ok, false, "MIG-02: adding non-null column must be breaking");
  assert.ok(
    schemaDiff.breaking.some(
      (b) => b.kind === "column_added_not_null_requires_backfill" && b.target === "reservations.zone"
    ),
    `Expected column_added_not_null_requires_backfill for reservations.zone, got ${JSON.stringify(schemaDiff.breaking)}`
  );
  assert.equal(
    schemaDiff.safe.some((s) => s.target === "reservations.zone"),
    false,
    "MIG-02: non-null column addition must NEVER be in safe[]"
  );
  // Ensure sqlMigration does not contain an uncommented bare ALTER TABLE reservations ADD COLUMN zone
  const uncommentedSql = schemaDiff.sqlMigration
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  assert.doesNotMatch(uncommentedSql, /ALTER\s+TABLE\s+reservations\s+ADD\s+COLUMN\s+zone/i);
  assert.match(schemaDiff.sqlMigration, /REQUIRES BACKFILL \/ EXPAND-CONTRACT PLAN/i);

  // Verify even @bloodworker.upcast with default in verified profile cannot bypass MIG-02
  const v11WithUpcast = parseSpec(
    SEATLAB_V1_0_SPEC
      .replace('version="1.0.0"', 'version="1.1.0"')
      .replace(
        'fields="id:str,show_id:str,seats:i64,hold_token:str,status:str" unique="show_id,hold_token"',
        'fields="id:str,show_id:str,seats:i64,hold_token:str,status:str,zone:str" unique="show_id,hold_token"\n// @bloodworker.upcast table="reservations" from=1 to=2 default="floor"'
      )
  );
  const upcastVerifiedDiff = diffBloodSpecs(oldSpec, v11WithUpcast);
  assert.equal(upcastVerifiedDiff.ok, false, "MIG-02: verified profile must reject non-null column even with @bloodworker.upcast");
  assert.ok(
    upcastVerifiedDiff.breaking.some(
      (b) => b.kind === "column_added_not_null_requires_backfill" && b.target === "reservations.zone"
    )
  );

  // Verify legacy profile WITHOUT @bloodworker.upcast also rejects non-null column addition
  const legacyOld = parseSpec(SEATLAB_V1_0_SPEC.replace(' profile="verified"', ""));
  const legacyNew = parseSpec(
    SEATLAB_V1_0_SPEC
      .replace(' profile="verified"', "")
      .replace('version="1.0.0"', 'version="1.1.0"')
      .replace(
        'fields="id:str,show_id:str,seats:i64,hold_token:str,status:str"',
        'fields="id:str,show_id:str,seats:i64,hold_token:str,status:str,zone:str"'
      )
  );
  const legacyNoUpcastDiff = diffBloodSpecs(legacyOld, legacyNew);
  assert.equal(legacyNoUpcastDiff.ok, false, "MIG-02: legacy profile without @bloodworker.upcast must reject non-null column");
  assert.ok(
    legacyNoUpcastDiff.breaking.some(
      (b) => b.kind === "column_added_not_null_requires_backfill" && b.target === "reservations.zone"
    )
  );

  // Verify explicitly nullable/optional column IS safe and emits ALTER TABLE ADD COLUMN
  const nullableCandidate = structuredClone(v11Spec);
  const resTbl = nullableCandidate.tables.find((t) => t.name === "reservations");
  resTbl.columns.find((c) => c.name === "zone").optional = true;
  const nullableDiff = diffBloodSpecs(oldSpec, nullableCandidate);
  assert.equal(nullableDiff.ok, true);
  assert.ok(nullableDiff.safe.some((s) => s.kind === "column_added" && s.target === "reservations.zone"));
  assert.match(nullableDiff.sqlMigration, /ALTER TABLE reservations ADD COLUMN zone TEXT;/);

  // 2. Run 4-strategy SQLite populated migration rehearsal
  const report = rehearseMigration({
    baseSchemaSql: SEATLAB_V1_SCHEMA_SQL,
    seedSql: SEATLAB_V1_SEED_SQL,
    candidateSchemaSql: SEATLAB_V1_1_SCHEMA_SQL,
    migrationSteps: SEATLAB_APPROVED_BACKFILL_STEPS,
    invariantsFn: seatlabVerifyInvariants,
    oldClientReadFn: seatlabOldClientRead,
    newClientReadFn: seatlabNewClientRead,
  });

  assert.equal(report.ok, true);
  assert.equal(report.summary.freshInstallValid, true);
  assert.equal(report.summary.noMigrationRejectedNewClient, true);
  assert.equal(report.summary.naiveNullableDivergedFromCleanInstall, true);
  assert.equal(report.summary.approvedBackfillPassed, true);
  assert.equal(report.summary.approvedBackfillMatchesCleanSchema, true);
  assert.equal(report.summary.idempotentRerunVerified, true);
  assert.equal(report.summary.mixedVersionReadsVerified, true);

  // Strategy 1: fresh_install has zone NOT NULL
  const freshZoneCol = report.strategies.fresh_install.schema.tables.reservations.columns.find((c) => c.name === "zone");
  assert.equal(freshZoneCol.notnull, true);

  // Strategy 2: no_migration fails new client read (`no such column: zone`) while old client still works
  assert.equal(report.strategies.no_migration.oldClientRead.ok, true);
  assert.equal(report.strategies.no_migration.newClientRead.ok, false);
  assert.match(report.strategies.no_migration.newClientRead.error, /no such column: zone/i);

  // Strategy 3: naive_nullable diverges from clean install (notnull=false AND NULL row on disk!)
  const naive = report.strategies.naive_nullable;
  assert.equal(naive.divergesFromCleanInstall, true);
  assert.equal(naive.hasNotNullDrift, true);
  assert.equal(naive.hasNullsOnDisk, true);
  assert.equal(naive.newClientRead.ok, false, "new client must reject NULL zone on disk");
  assert.equal(naive.invariants.ok, false, "naive nullable fails NOT NULL enforcement invariant");
  const naiveZoneCol = naive.schema.tables.reservations.columns.find((c) => c.name === "zone");
  assert.equal(naiveZoneCol.notnull, false);
  assert.equal(naiveZoneCol.nullCount, 1);

  // Strategy 4: approved_backfill matches fresh_install 100%, preserves old receipt, 8-seat balance, UNIQUE, index, NOT NULL
  const approved = report.strategies.approved_backfill;
  assert.equal(approved.ok, true);
  assert.equal(approved.schemaParity.ok, true);
  assert.deepEqual(approved.schemaParity.diffs, []);
  assert.equal(approved.oldClientRead.ok, true);
  assert.equal(approved.oldClientRead.result.show.remaining_seats, 8);
  assert.equal(approved.oldClientRead.result.receipt.id, "rcpt_001");
  assert.equal(approved.oldClientRead.result.receipt.seats, 2);
  assert.equal(approved.newClientRead.ok, true);
  assert.equal(approved.newClientRead.result.receipt.zone, "floor");
  assert.equal(approved.invariants.ok, true);
  assert.equal(approved.invariants.result.uniqueEnforced, true);
  assert.equal(approved.invariants.result.notNullEnforced, true);
  assert.equal(approved.invariants.result.indexPreserved, true);
  assert.equal(approved.history.length, 3);
});

// ============================================================================
// MIG-03: Mid-Migration Interruption, Rollback/Resume, Idempotency & Mixed-Version Replay
// ============================================================================
test("MIG-03: mid-transaction interruption rolls back cleanly, resumes, repeats idempotently, and preserves mixed-version reads", () => {
  // Interrupt mid-transaction during step 3 (contract/rebuild table swap)
  const midTxReport = rehearseMigration({
    baseSchemaSql: SEATLAB_V1_SCHEMA_SQL,
    seedSql: SEATLAB_V1_SEED_SQL,
    candidateSchemaSql: SEATLAB_V1_1_SCHEMA_SQL,
    migrationSteps: SEATLAB_APPROVED_BACKFILL_STEPS,
    interruptAtStep: "003_contract_rebuild_not_null_and_indexes",
    interruptMode: "mid_transaction",
    invariantsFn: seatlabVerifyInvariants,
    oldClientReadFn: seatlabOldClientRead,
    newClientReadFn: seatlabNewClientRead,
  });

  assert.equal(midTxReport.ok, true);
  assert.equal(midTxReport.summary.interruptAndResumeVerified, true);
  assert.equal(midTxReport.summary.idempotentRerunVerified, true);
  assert.equal(midTxReport.summary.approvedBackfillMatchesCleanSchema, true);
  assert.equal(midTxReport.summary.mixedVersionReadsVerified, true);

  const approved = midTxReport.strategies.approved_backfill;
  assert.equal(approved.interruption.triggered, true);
  assert.equal(approved.interruption.rolledBack, true);
  assert.match(approved.interruption.error, /SIMULATED_MIGRATION_INTERRUPT/);
  // Steps 1 and 2 committed before step 3 rolled back
  assert.equal(approved.interruption.historyAfterInterrupt.length, 2);
  // Resume skipped steps 1 & 2 and applied only step 3!
  assert.equal(approved.applyResult.skippedSteps, 2);
  assert.equal(approved.applyResult.appliedSteps, 1);
  assert.deepEqual(approved.applyResult.applied, ["003_contract_rebuild_not_null_and_indexes"]);
  // Idempotent 3rd run skipped all 3 steps with zero mutations
  assert.equal(approved.idempotentRerun.ok, true);
  assert.equal(approved.idempotentRerun.appliedSteps, 0);
  assert.equal(approved.idempotentRerun.skippedSteps, 3);
  // Final history ledger has all 3 steps with SHA-256 checksums
  assert.equal(approved.history.length, 3);
  for (const entry of approved.history) {
    assert.match(entry.checksum, /^[a-f0-9]{64}$/);
  }
  // Row counts and mixed-version old-client + new-client reads intact
  assert.equal(approved.schema.tables.shows.rowCount, 1);
  assert.equal(approved.schema.tables.reservations.rowCount, 1);
  assert.equal(approved.oldClientRead.ok, true);
  assert.equal(approved.oldClientRead.result.show.remaining_seats, 8);
  assert.equal(approved.newClientRead.ok, true);
  assert.equal(approved.newClientRead.result.receipt.zone, "floor");

  // Also verify interruption BEFORE step 2 (between expand and backfill steps)
  const beforeStepReport = rehearseMigration({
    baseSchemaSql: SEATLAB_V1_SCHEMA_SQL,
    seedSql: SEATLAB_V1_SEED_SQL,
    candidateSchemaSql: SEATLAB_V1_1_SCHEMA_SQL,
    migrationSteps: SEATLAB_APPROVED_BACKFILL_STEPS,
    interruptAtStep: 1,
    interruptMode: "before_step",
    invariantsFn: seatlabVerifyInvariants,
    oldClientReadFn: seatlabOldClientRead,
    newClientReadFn: seatlabNewClientRead,
  });

  assert.equal(beforeStepReport.ok, true);
  assert.equal(beforeStepReport.strategies.approved_backfill.interruption.historyAfterInterrupt.length, 1);
  assert.equal(beforeStepReport.strategies.approved_backfill.applyResult.skippedSteps, 1);
  assert.equal(beforeStepReport.strategies.approved_backfill.applyResult.appliedSteps, 2);
  assert.equal(beforeStepReport.strategies.approved_backfill.idempotentRerun.appliedSteps, 0);
});

test("MIG-03: migration ledger rejects tampered step SQL with MIGRATION_CHECKSUM_MISMATCH", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(SEATLAB_V1_SCHEMA_SQL);
    db.exec(SEATLAB_V1_SEED_SQL);
    applyMigrationSteps(db, SEATLAB_APPROVED_BACKFILL_STEPS);

    const tampered = [
      ...SEATLAB_APPROVED_BACKFILL_STEPS.slice(0, 1),
      {
        id: "002_backfill_approved_floor_zone",
        sql: `UPDATE reservations SET zone = 'balcony' WHERE zone IS NULL;`,
      },
      SEATLAB_APPROVED_BACKFILL_STEPS[2],
    ];

    assert.throws(() => applyMigrationSteps(db, tampered), /MIGRATION_CHECKSUM_MISMATCH/);
  } finally {
    db.close();
  }
});
