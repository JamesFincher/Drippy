import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";

const MIGRATION_HISTORY_TABLE = "_drippy_migrations";

function quoteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

function sha256(text) {
  return crypto.createHash("sha256").update(String(text || ""), "utf8").digest("hex");
}

function normalizeSteps(migrationSteps) {
  if (!Array.isArray(migrationSteps)) return [];
  return migrationSteps.map((step, index) => {
    if (typeof step === "string") {
      return {
        id: `step_${index + 1}`,
        description: `Migration step ${index + 1}`,
        sql: step,
        transactional: true,
      };
    }
    if (!step || typeof step !== "object" || typeof step.sql !== "string") {
      throw new Error(`Invalid migration step at index ${index}: expected SQL string or { id, sql } object`);
    }
    return {
      id: step.id || `step_${index + 1}`,
      description: step.description || step.id || `Migration step ${index + 1}`,
      sql: step.sql,
      transactional: step.transactional !== false,
    };
  });
}

function safeInvoke(fn, ...args) {
  if (typeof fn !== "function") return null;
  try {
    const result = fn(...args);
    if (result && typeof result === "object" && typeof result.ok === "boolean") {
      return { ok: result.ok, result, error: result.ok ? null : result.error || "Check returned ok: false" };
    }
    return { ok: true, result, error: null };
  } catch (err) {
    return { ok: false, result: null, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Inspects a live SQLite database (tables, columns, NOT NULL flags, primary keys,
 * indexes, unique constraints, row counts, and per-column NULL counts).
 */
export function inspectSqliteSchema(db, { ignoreTables = [MIGRATION_HISTORY_TABLE] } = {}) {
  const ignore = new Set(ignoreTables);
  const tableRows = db
    .prepare(
      `SELECT name, sql FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
       ORDER BY name`
    )
    .all();

  const tables = {};
  for (const row of tableRows) {
    if (ignore.has(row.name)) continue;
    const qName = quoteIdent(row.name);
    const colRows = db.prepare(`PRAGMA table_info(${qName})`).all();
    const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM ${qName}`).get();
    const rowCount = Number(countRow?.cnt ?? 0);

    const columns = colRows.map((c) => {
      const nullRow = db
        .prepare(`SELECT COUNT(*) AS cnt FROM ${qName} WHERE ${quoteIdent(c.name)} IS NULL`)
        .get();
      return {
        cid: Number(c.cid),
        name: String(c.name),
        type: String(c.type || "").toUpperCase(),
        notnull: Number(c.notnull) === 1,
        defaultValue: c.dflt_value ?? null,
        pk: Number(c.pk),
        nullCount: Number(nullRow?.cnt ?? 0),
      };
    });

    const idxList = db.prepare(`PRAGMA index_list(${qName})`).all();
    const indexes = idxList.map((idx) => {
      const idxCols = db
        .prepare(`PRAGMA index_info(${quoteIdent(idx.name)})`)
        .all()
        .sort((a, b) => Number(a.seqno) - Number(b.seqno))
        .map((ic) => String(ic.name));
      return {
        name: String(idx.name),
        unique: Number(idx.unique) === 1,
        origin: String(idx.origin || ""),
        columns: idxCols,
      };
    });

    const uniqueKeySets = indexes
      .filter((i) => i.unique)
      .map((i) => i.columns.join(","))
      .sort();

    const explicitIndexes = indexes
      .filter((i) => i.origin === "c")
      .map((i) => ({ name: i.name, unique: i.unique, columns: i.columns }))
      .sort((a, b) => a.name.localeCompare(b.name));

    tables[row.name] = {
      name: row.name,
      sql: row.sql,
      rowCount,
      columns,
      indexes,
      uniqueKeySets,
      explicitIndexes,
    };
  }

  return { tables };
}

/**
 * Compares an upgraded SQLite database's schema & on-disk NULL hygiene against a clean fresh install.
 */
export function compareSchemaParity(actualSchema, freshSchema) {
  const diffs = [];
  const actualTables = actualSchema?.tables || {};
  const freshTables = freshSchema?.tables || {};

  for (const tname of Object.keys(freshTables)) {
    if (!actualTables[tname]) {
      diffs.push({
        kind: "missing_table",
        table: tname,
        detail: `Table '${tname}' exists in clean install but is missing in migrated store`,
      });
      continue;
    }

    const ft = freshTables[tname];
    const at = actualTables[tname];
    const actualCols = new Map(at.columns.map((c) => [c.name, c]));
    const freshCols = new Map(ft.columns.map((c) => [c.name, c]));

    for (const [cname, fc] of freshCols.entries()) {
      const ac = actualCols.get(cname);
      if (!ac) {
        diffs.push({
          kind: "missing_column",
          table: tname,
          column: cname,
          detail: `Column '${tname}.${cname}' exists in clean install but is missing in migrated store`,
        });
        continue;
      }
      if (ac.type !== fc.type) {
        diffs.push({
          kind: "column_type_mismatch",
          table: tname,
          column: cname,
          expected: fc.type,
          actual: ac.type,
          detail: `Column '${tname}.${cname}' type '${ac.type}' diverges from clean install '${fc.type}'`,
        });
      }
      if (ac.notnull !== fc.notnull) {
        diffs.push({
          kind: "column_notnull_mismatch",
          table: tname,
          column: cname,
          expected: fc.notnull,
          actual: ac.notnull,
          detail: `Column '${tname}.${cname}' NOT NULL constraint (${ac.notnull}) diverges from clean install (${fc.notnull})`,
        });
      }
      if (fc.notnull && ac.nullCount > 0) {
        diffs.push({
          kind: "column_null_values_on_disk",
          table: tname,
          column: cname,
          expected: 0,
          actual: ac.nullCount,
          detail: `Column '${tname}.${cname}' has ${ac.nullCount} NULL row(s) on disk despite clean install requiring NOT NULL`,
        });
      }
      if (ac.pk !== fc.pk) {
        diffs.push({
          kind: "column_pk_mismatch",
          table: tname,
          column: cname,
          expected: fc.pk,
          actual: ac.pk,
          detail: `Column '${tname}.${cname}' primary key position (${ac.pk}) diverges from clean install (${fc.pk})`,
        });
      }
    }

    for (const [cname] of actualCols.entries()) {
      if (!freshCols.has(cname)) {
        diffs.push({
          kind: "extra_column",
          table: tname,
          column: cname,
          detail: `Column '${tname}.${cname}' remains in migrated store but is absent from clean install`,
        });
      }
    }

    for (const uk of ft.uniqueKeySets) {
      if (!at.uniqueKeySets.includes(uk)) {
        diffs.push({
          kind: "missing_unique_constraint",
          table: tname,
          expected: uk,
          detail: `Unique constraint (${uk}) on '${tname}' is missing in migrated store`,
        });
      }
    }

    for (const fIdx of ft.explicitIndexes) {
      const match = at.explicitIndexes.find(
        (aIdx) =>
          aIdx.name === fIdx.name &&
          aIdx.unique === fIdx.unique &&
          aIdx.columns.join(",") === fIdx.columns.join(",")
      );
      if (!match) {
        diffs.push({
          kind: "missing_index",
          table: tname,
          expected: `${fIdx.name}(${fIdx.columns.join(",")})`,
          detail: `Index '${fIdx.name}' on '${tname}(${fIdx.columns.join(",")})' is missing in migrated store`,
        });
      }
    }
  }

  for (const tname of Object.keys(actualTables)) {
    if (!freshTables[tname]) {
      diffs.push({
        kind: "extra_table",
        table: tname,
        detail: `Table '${tname}' remains in migrated store but is absent from clean install`,
      });
    }
  }

  return {
    ok: diffs.length === 0,
    diffs,
  };
}

/**
 * Auto-derives a naive bare `ALTER TABLE ADD COLUMN` script for any columns present in
 * `freshSchema` on tables shared with `baseSchema`. Used to demonstrate MIG-02 failure.
 */
function deriveNaiveNullableSql(baseSchema, freshSchema) {
  const stmts = [];
  for (const [tname, ft] of Object.entries(freshSchema.tables || {})) {
    const bt = baseSchema.tables?.[tname];
    if (!bt) continue;
    const baseCols = new Set(bt.columns.map((c) => c.name));
    for (const fc of ft.columns) {
      if (!baseCols.has(fc.name)) {
        const sqlType = fc.type || "TEXT";
        stmts.push(`ALTER TABLE ${quoteIdent(tname)} ADD COLUMN ${quoteIdent(fc.name)} ${sqlType};`);
      }
    }
  }
  return stmts.join("\n");
}

function ensureMigrationHistoryTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${MIGRATION_HISTORY_TABLE} (
      step_id TEXT PRIMARY KEY,
      step_index INTEGER NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );
  `);
}

function readMigrationHistory(db) {
  ensureMigrationHistoryTable(db);
  return db
    .prepare(
      `SELECT step_id, step_index, checksum, applied_at
       FROM ${MIGRATION_HISTORY_TABLE}
       ORDER BY step_index ASC`
    )
    .all()
    .map((r) => ({
      stepId: String(r.step_id),
      stepIndex: Number(r.step_index),
      checksum: String(r.checksum),
      appliedAt: String(r.applied_at),
    }));
}

/**
 * Applies staged migration steps with a `_drippy_migrations` ledger, transactional rollback,
 * optional mid-migration fault injection (`interruptAtStep`), and idempotent re-run support.
 */
export function applyMigrationSteps(db, migrationSteps, opts = {}) {
  const steps = normalizeSteps(migrationSteps);
  const interruptAtStep = opts.interruptAtStep ?? null;
  const interruptMode = opts.interruptMode || "mid_transaction";

  ensureMigrationHistoryTable(db);

  const applied = [];
  const skipped = [];

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const checksum = sha256(step.sql.trim());
    const existing = db
      .prepare(`SELECT step_id, checksum FROM ${MIGRATION_HISTORY_TABLE} WHERE step_id = ?`)
      .get(step.id);

    if (existing) {
      if (existing.checksum !== checksum) {
        throw new Error(
          `[MIGRATION_CHECKSUM_MISMATCH] Step '${step.id}' already applied with checksum ${existing.checksum}, cannot re-run with ${checksum}`
        );
      }
      skipped.push(step.id);
      continue;
    }

    const shouldInterrupt = interruptAtStep !== null && (interruptAtStep === i || interruptAtStep === step.id);

    if (shouldInterrupt && interruptMode === "before_step") {
      throw new Error(`[SIMULATED_MIGRATION_INTERRUPT] Interrupted before step ${i} ('${step.id}')`);
    }

    if (step.transactional) {
      db.exec("BEGIN IMMEDIATE;");
      try {
        db.exec(step.sql);
        if (shouldInterrupt) {
          throw new Error(
            `[SIMULATED_MIGRATION_INTERRUPT] Interrupted mid-transaction during step ${i} ('${step.id}')`
          );
        }
        db.prepare(
          `INSERT INTO ${MIGRATION_HISTORY_TABLE} (step_id, step_index, checksum, applied_at)
           VALUES (?, ?, ?, ?)`
        ).run(step.id, i, checksum, new Date().toISOString());
        db.exec("COMMIT;");
      } catch (err) {
        try {
          db.exec("ROLLBACK;");
        } catch {
          // ignore if transaction already rolled back
        }
        throw err;
      }
    } else {
      if (shouldInterrupt) {
        throw new Error(
          `[SIMULATED_MIGRATION_INTERRUPT] Interrupted non-transactional step ${i} ('${step.id}')`
        );
      }
      db.exec(step.sql);
      db.prepare(
        `INSERT INTO ${MIGRATION_HISTORY_TABLE} (step_id, step_index, checksum, applied_at)
         VALUES (?, ?, ?, ?)`
      ).run(step.id, i, checksum, new Date().toISOString());
    }

    applied.push(step.id);
  }

  return {
    ok: true,
    appliedSteps: applied.length,
    skippedSteps: skipped.length,
    applied,
    skipped,
    totalSteps: steps.length,
    history: readMigrationHistory(db),
  };
}

function createPopulatedStore(baseSchemaSql, seedSql) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(baseSchemaSql);
  if (seedSql) {
    db.exec(seedSql);
  }
  return db;
}

/**
 * Executes an offline populated SQLite migration rehearsal comparing 4 strategies on the
 * exact same populated v1.0.0 store:
 *  1. `fresh_install`: clean candidate v1.1.0 schema
 *  2. `no_migration`: candidate code against untouched v1.0.0 store
 *  3. `naive_nullable`: bare `ALTER TABLE ADD COLUMN ...` (exposes NULL-on-disk & NOT NULL drift)
 *  4. `approved_backfill`: staged expand -> domain-approved backfill -> contract rebuild,
 *     with optional `interruptAtStep` crash/rollback/resume, idempotent re-run, schema parity,
 *     invariants, and mixed-version old/new client reads.
 */
export function rehearseMigration({
  baseSchemaSql,
  seedSql = "",
  candidateSchemaSql,
  naiveAlterSql = null,
  migrationSteps = [],
  interruptAtStep = null,
  interruptMode = "mid_transaction",
  invariantsFn = null,
  oldClientReadFn = null,
  newClientReadFn = null,
}) {
  if (typeof baseSchemaSql !== "string" || !baseSchemaSql.trim()) {
    throw new Error("rehearseMigration requires non-empty baseSchemaSql");
  }
  if (typeof candidateSchemaSql !== "string" || !candidateSchemaSql.trim()) {
    throw new Error("rehearseMigration requires non-empty candidateSchemaSql");
  }

  // Strategy 1: fresh_install
  let freshSchema;
  let freshStrategy;
  {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec(candidateSchemaSql);
      freshSchema = inspectSqliteSchema(db);
      const newClientRead = safeInvoke(newClientReadFn, db, { strategy: "fresh_install" });
      freshStrategy = {
        strategy: "fresh_install",
        ok: true,
        schema: freshSchema,
        newClientRead,
      };
    } finally {
      db.close();
    }
  }

  // Strategy 2: no_migration (untouched v1.0.0 populated store)
  let baseSchema;
  let noMigrationStrategy;
  {
    const db = createPopulatedStore(baseSchemaSql, seedSql);
    try {
      baseSchema = inspectSqliteSchema(db);
      const schemaParity = compareSchemaParity(baseSchema, freshSchema);
      const oldClientRead = safeInvoke(oldClientReadFn, db, { strategy: "no_migration" });
      const newClientRead = safeInvoke(newClientReadFn, db, { strategy: "no_migration" });
      const invariants = safeInvoke(invariantsFn, db, { strategy: "no_migration", schema: baseSchema });
      noMigrationStrategy = {
        strategy: "no_migration",
        ok: schemaParity.ok && (newClientRead ? newClientRead.ok : true),
        schema: baseSchema,
        schemaParity,
        oldClientRead,
        newClientRead,
        invariants,
      };
    } finally {
      db.close();
    }
  }

  // Strategy 3: naive_nullable (bare ALTER TABLE ADD COLUMN)
  const resolvedNaiveSql = naiveAlterSql !== null ? naiveAlterSql : deriveNaiveNullableSql(baseSchema, freshSchema);
  let naiveStrategy;
  {
    const db = createPopulatedStore(baseSchemaSql, seedSql);
    try {
      let alterError = null;
      if (resolvedNaiveSql && resolvedNaiveSql.trim()) {
        try {
          db.exec(resolvedNaiveSql);
        } catch (err) {
          alterError = err instanceof Error ? err.message : String(err);
        }
      }
      const naiveSchema = inspectSqliteSchema(db);
      const schemaParity = compareSchemaParity(naiveSchema, freshSchema);
      const oldClientRead = safeInvoke(oldClientReadFn, db, { strategy: "naive_nullable" });
      const newClientRead = safeInvoke(newClientReadFn, db, { strategy: "naive_nullable" });
      const invariants = safeInvoke(invariantsFn, db, { strategy: "naive_nullable", schema: naiveSchema });
      const nullOnDiskDiffs = schemaParity.diffs.filter((d) => d.kind === "column_null_values_on_disk");
      const notNullMismatchDiffs = schemaParity.diffs.filter((d) => d.kind === "column_notnull_mismatch");
      naiveStrategy = {
        strategy: "naive_nullable",
        sql: resolvedNaiveSql,
        alterError,
        ok: alterError === null && schemaParity.ok && (invariants ? invariants.ok : true),
        divergesFromCleanInstall: alterError !== null || !schemaParity.ok,
        hasNullsOnDisk: nullOnDiskDiffs.length > 0,
        hasNotNullDrift: notNullMismatchDiffs.length > 0,
        schema: naiveSchema,
        schemaParity,
        oldClientRead,
        newClientRead,
        invariants,
      };
    } finally {
      db.close();
    }
  }

  // Strategy 4: approved_backfill (staged expand -> backfill -> contract + interrupt/resume + idempotent re-run)
  let approvedStrategy;
  {
    const db = createPopulatedStore(baseSchemaSql, seedSql);
    try {
      const preMigrationOldClientRead = safeInvoke(oldClientReadFn, db, { strategy: "pre_migration" });

      let interruption = null;
      let applyResult = null;
      let applyError = null;

      if (interruptAtStep !== null && interruptAtStep !== undefined) {
        try {
          applyMigrationSteps(db, migrationSteps, { interruptAtStep, interruptMode });
          interruption = {
            triggered: false,
            step: interruptAtStep,
            mode: interruptMode,
            error: "Expected interruption did not fire",
            historyAfterInterrupt: readMigrationHistory(db),
          };
        } catch (err) {
          interruption = {
            triggered: true,
            step: interruptAtStep,
            mode: interruptMode,
            rolledBack: interruptMode === "mid_transaction",
            error: err instanceof Error ? err.message : String(err),
            historyAfterInterrupt: readMigrationHistory(db),
          };
        }
      }

      try {
        applyResult = applyMigrationSteps(db, migrationSteps);
      } catch (err) {
        applyError = err instanceof Error ? err.message : String(err);
      }

      let idempotentRerun = null;
      if (applyError === null) {
        try {
          idempotentRerun = applyMigrationSteps(db, migrationSteps);
        } catch (err) {
          idempotentRerun = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }

      const upgradedSchema = inspectSqliteSchema(db);
      const schemaParity = compareSchemaParity(upgradedSchema, freshSchema);
      const history = readMigrationHistory(db);
      const oldClientRead = safeInvoke(oldClientReadFn, db, { strategy: "approved_backfill", history });
      const newClientRead = safeInvoke(newClientReadFn, db, { strategy: "approved_backfill", history });
      const invariants = safeInvoke(invariantsFn, db, {
        strategy: "approved_backfill",
        schema: upgradedSchema,
        history,
      });

      const interruptOk = interruptAtStep === null || interruptAtStep === undefined ? true : Boolean(interruption?.triggered);
      const idempotentOk = Boolean(
        idempotentRerun &&
          idempotentRerun.ok &&
          idempotentRerun.appliedSteps === 0 &&
          idempotentRerun.skippedSteps === normalizeSteps(migrationSteps).length
      );
      const oldReadOk = oldClientRead ? oldClientRead.ok : true;
      const newReadOk = newClientRead ? newClientRead.ok : true;
      const invariantsOk = invariants ? invariants.ok : true;

      approvedStrategy = {
        strategy: "approved_backfill",
        ok:
          applyError === null &&
          interruptOk &&
          idempotentOk &&
          schemaParity.ok &&
          oldReadOk &&
          newReadOk &&
          invariantsOk,
        applyError,
        preMigrationOldClientRead,
        interruption,
        applyResult,
        idempotentRerun,
        history,
        schema: upgradedSchema,
        schemaParity,
        oldClientRead,
        newClientRead,
        invariants,
      };
    } finally {
      db.close();
    }
  }

  const summary = {
    freshInstallValid: freshStrategy.ok,
    noMigrationRejectedNewClient: noMigrationStrategy.newClientRead
      ? !noMigrationStrategy.newClientRead.ok
      : !noMigrationStrategy.schemaParity.ok,
    naiveNullableDivergedFromCleanInstall: naiveStrategy.divergesFromCleanInstall,
    approvedBackfillPassed: approvedStrategy.ok,
    approvedBackfillMatchesCleanSchema: approvedStrategy.schemaParity.ok,
    interruptAndResumeVerified:
      interruptAtStep === null || interruptAtStep === undefined
        ? null
        : Boolean(approvedStrategy.interruption?.triggered && approvedStrategy.applyResult?.ok),
    idempotentRerunVerified: Boolean(
      approvedStrategy.idempotentRerun?.ok && approvedStrategy.idempotentRerun?.appliedSteps === 0
    ),
    mixedVersionReadsVerified: Boolean(
      (approvedStrategy.oldClientRead ? approvedStrategy.oldClientRead.ok : true) &&
        (approvedStrategy.newClientRead ? approvedStrategy.newClientRead.ok : true)
    ),
  };

  return {
    ok: approvedStrategy.ok,
    strategies: {
      fresh_install: freshStrategy,
      no_migration: noMigrationStrategy,
      naive_nullable: naiveStrategy,
      approved_backfill: approvedStrategy,
    },
    summary,
  };
}
