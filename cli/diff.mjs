import fs from "node:fs";
import path from "node:path";
import { parseBloodSpec, resolveServiceEntry } from "./parser.mjs";

function sqlTypeFor(colType) {
  switch (colType) {
    case "i64":
    case "u64":
    case "i32":
    case "u32":
    case "u16":
    case "u8":
    case "bool":
      return "INTEGER";
    case "f64":
      return "REAL";
    default:
      return "TEXT";
  }
}

/**
 * Compares two BloodSpec `service.blood` files for zero-downtime schema & contract evolution.
 * Classifies every change as SAFE or BREAKING:
 * - SAFE: added route/optional field/table/nullable column, widened bounds/enum,
 *   removed `@drippy.deprecated` route, type/version change covered by `@drippy.upcast`.
 * - BREAKING: removed non-deprecated route/table/column, narrowed bounds/enum,
 *   changed shard key, changed column type without matching `@drippy.upcast`.
 */
export function diffBloodSpecs(oldSpec, newSpec) {
  const safe = [];
  const breaking = [];
  const sql = [];

  const oldRoutes = new Map(oldSpec.routes.map((r) => [`${r.method} ${r.pattern}`, r]));
  const newRoutes = new Map(newSpec.routes.map((r) => [`${r.method} ${r.pattern}`, r]));

  // Routes diff
  for (const [key, oldR] of oldRoutes.entries()) {
    if (!newRoutes.has(key)) {
      if (oldR.deprecated) {
        safe.push({ kind: "route_removed_deprecated", target: key, detail: `Removed deprecated route (${oldR.deprecated})` });
      } else {
        breaking.push({ kind: "route_removed", target: key, detail: "Removed non-deprecated route (mark with @drippy.deprecated first)" });
      }
      continue;
    }
    const newR = newRoutes.get(key);
    const tierRank = { read_only: 0, mutating: 1, requires_approval: 2 };
    if ((tierRank[newR.tier] ?? 0) > (tierRank[oldR.tier] ?? 0)) {
      breaking.push({
        kind: "route_tier_escalated",
        target: key,
        detail: `Safety tier escalated ${oldR.tier} -> ${newR.tier}`,
      });
    }
    if (!oldR.verifyHmac && newR.verifyHmac) {
      breaking.push({
        kind: "route_hmac_added",
        target: key,
        detail: `Added mandatory verify_hmac='${newR.verifyHmac}'`,
      });
    }
    if (oldR.idempotent && !newR.idempotent) {
      breaking.push({
        kind: "route_idempotency_removed",
        target: key,
        detail: "Route changed from idempotent=true to idempotent=false",
      });
    }
    const oldRules = new Map(oldR.validates.map((v) => [v.field, v]));
    const newRules = new Map(newR.validates.map((v) => [v.field, v]));

    for (const [f, nr] of newRules.entries()) {
      if (!oldRules.has(f)) {
        if (nr.optional) {
          safe.push({ kind: "field_added_optional", target: `${key}.${f}`, detail: `Added optional field '${f}'` });
        } else {
          breaking.push({ kind: "field_added_required", target: `${key}.${f}`, detail: `Added required field '${f}'` });
        }
        continue;
      }
      const or = oldRules.get(f);
      if (or.kind !== nr.kind) {
        breaking.push({ kind: "field_type_changed", target: `${key}.${f}`, detail: `Type changed ${or.kind} -> ${nr.kind}` });
        continue;
      }
      if (or.optional && !nr.optional) {
        breaking.push({ kind: "field_made_required", target: `${key}.${f}`, detail: `Field '${f}' changed from optional to required` });
      }
      if ((nr.kind === "str" || nr.kind === "int") && (nr.min > or.min || nr.max < or.max)) {
        breaking.push({
          kind: "field_bounds_narrowed",
          target: `${key}.${f}`,
          detail: `Bounds narrowed from (${or.min}..${or.max}) to (${nr.min}..${nr.max})`,
        });
      } else if ((nr.kind === "str" || nr.kind === "int") && (nr.min < or.min || nr.max > or.max)) {
        safe.push({
          kind: "field_bounds_widened",
          target: `${key}.${f}`,
          detail: `Bounds widened from (${or.min}..${or.max}) to (${nr.min}..${nr.max})`,
        });
      }
      if (nr.kind === "enum") {
        const removed = or.values.filter((v) => !nr.values.includes(v));
        const added = nr.values.filter((v) => !or.values.includes(v));
        if (removed.length > 0) {
          breaking.push({ kind: "enum_narrowed", target: `${key}.${f}`, detail: `Removed enum value(s): ${removed.join(", ")}` });
        }
        if (added.length > 0) {
          safe.push({ kind: "enum_widened", target: `${key}.${f}`, detail: `Added enum value(s): ${added.join(", ")}` });
        }
      }
    }
    for (const [f] of oldRules.entries()) {
      if (!newRules.has(f)) {
        safe.push({ kind: "field_removed_input", target: `${key}.${f}`, detail: `Stopped requiring input field '${f}'` });
      }
    }
  }

  for (const [key] of newRoutes.entries()) {
    if (!oldRoutes.has(key)) {
      safe.push({ kind: "route_added", target: key, detail: `Added route ${key}` });
    }
  }

  // Service-level shard key check
  if (oldSpec.shardKey && oldSpec.shardKey !== newSpec.shardKey) {
    breaking.push({
      kind: "service_shard_key_changed",
      target: oldSpec.name,
      detail: `Service shardKey changed '${oldSpec.shardKey}' -> '${newSpec.shardKey}'`,
    });
  }

  // Tables & schema evolution diff
  const oldTables = new Map(oldSpec.tables.map((t) => [t.name, t]));
  const newTables = new Map(newSpec.tables.map((t) => [t.name, t]));
  const oldUpcasts = oldSpec.upcasts || [];
  const upcasts = newSpec.upcasts || [];

  for (const [tname, nt] of newTables.entries()) {
    if (!oldTables.has(tname)) {
      safe.push({ kind: "table_added", target: tname, detail: `Added table '${tname}' (${nt.columns.length} columns)` });
      const colDefs = nt.columns.map((c) => `  ${c.name} ${sqlTypeFor(c.type)}`).join(",\n");
      sql.push(`CREATE TABLE IF NOT EXISTS ${tname} (\n${colDefs}\n);`);
    }
  }

  for (const [tname, ot] of oldTables.entries()) {
    if (!newTables.has(tname)) {
      if (ot.deprecated) {
        safe.push({ kind: "table_removed_deprecated", target: tname, detail: `Removed deprecated table '${tname}'` });
      } else {
        breaking.push({ kind: "table_removed", target: tname, detail: `Removed non-deprecated table '${tname}'` });
      }
      continue;
    }
    const nt = newTables.get(tname);
    if (ot.shardKey !== nt.shardKey) {
      breaking.push({ kind: "shard_key_changed", target: tname, detail: `Shard key changed '${ot.shardKey}' -> '${nt.shardKey}'` });
    }
    const oldCols = new Map(ot.columns.map((c) => [c.name, c]));
    const newCols = new Map(nt.columns.map((c) => [c.name, c]));
    const maxOldTo = oldUpcasts
      .filter((u) => u.table === tname)
      .reduce((acc, u) => Math.max(acc, u.to), 0);
    const matchingUpcast = upcasts.find((u) => u.table === tname && u.to > u.from && u.to > maxOldTo);

    for (const [cname, nc] of newCols.entries()) {
      if (!oldCols.has(cname)) {
        safe.push({ kind: "column_added", target: `${tname}.${cname}`, detail: `Added column '${cname}:${nc.type}'` });
        sql.push(`ALTER TABLE ${tname} ADD COLUMN ${cname} ${sqlTypeFor(nc.type)};`);
      } else {
        const oc = oldCols.get(cname);
        if (oc.type !== nc.type) {
          if (matchingUpcast) {
            safe.push({
              kind: "column_type_upcasted",
              target: `${tname}.${cname}`,
              detail: `Type changed ${oc.type} -> ${nc.type} covered by @drippy.upcast(${tname} v${matchingUpcast.from}->v${matchingUpcast.to})`,
            });
          } else {
            breaking.push({
              kind: "column_type_changed",
              target: `${tname}.${cname}`,
              detail: `Type changed ${oc.type} -> ${nc.type} without @drippy.upcast`,
            });
          }
        }
      }
    }
    for (const [cname] of oldCols.entries()) {
      if (!newCols.has(cname)) {
        if (matchingUpcast) {
          safe.push({
            kind: "column_migrated_upcast",
            target: `${tname}.${cname}`,
            detail: `Column '${cname}' dropped/renamed with @drippy.upcast(${tname} v${matchingUpcast.from}->v${matchingUpcast.to})`,
          });
        } else {
          breaking.push({
            kind: "column_removed",
            target: `${tname}.${cname}`,
            detail: `Removed column '${cname}' without @drippy.upcast`,
          });
        }
      }
    }
  }

  return {
    ok: breaking.length === 0,
    oldService: oldSpec.name,
    newService: newSpec.name,
    safe,
    breaking,
    sqlMigration: sql.join("\n\n"),
  };
}

export function diffServiceFiles(oldArg, newArg) {
  const oldEntry = resolveServiceEntry(oldArg);
  const newEntry = resolveServiceEntry(newArg);
  const oldSpec = parseBloodSpec(fs.readFileSync(oldEntry.serviceFile, "utf8"), oldEntry.serviceFile, oldEntry.serviceDir);
  const newSpec = parseBloodSpec(fs.readFileSync(newEntry.serviceFile, "utf8"), newEntry.serviceFile, newEntry.serviceDir);
  return {
    ...diffBloodSpecs(oldSpec, newSpec),
    oldFile: path.relative(process.cwd(), oldEntry.serviceFile),
    newFile: path.relative(process.cwd(), newEntry.serviceFile),
  };
}

function stripSqlCommentsAndStrings(sqlText) {
  return String(sqlText || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ")
    .replace(/'(?:''|[^'])*'/g, "''");
}

const DESTRUCTIVE_DIFF_KINDS = new Set([
  "table_removed",
  "column_removed",
  "column_type_changed",
  "shard_key_changed",
  "service_shard_key_changed",
]);

/**
 * Detects destructive D1/SQLite DDL or un-upcasted BloodSpec schema changes that violate
 * expand-and-contract rollback safety during progressive `--canary` deployments:
 * - `DROP TABLE`
 * - `ALTER TABLE ... DROP [COLUMN]`
 * - `ALTER TABLE ... ALTER/MODIFY/CHANGE [COLUMN]` (type narrowing / constraint tightening)
 * - `ALTER TABLE ... RENAME ...` (un-upcasted in-place column or table renames)
 * - `TRUNCATE TABLE`
 * - Un-upcasted `table_removed`, `column_removed`, or `column_type_changed` from `diffBloodSpecs`
 */
export function detectDestructiveSqlChanges(sqlOrDiff) {
  const issues = [];

  const scanSql = (rawSql) => {
    const cleaned = stripSqlCommentsAndStrings(rawSql);
    const statements = cleaned
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);

    for (const stmt of statements) {
      const dropTableMatch = /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)/i.exec(stmt);
      if (dropTableMatch) {
        issues.push({
          kind: "drop_table",
          target: dropTableMatch[1],
          statement: stmt,
          detail: `DROP TABLE ${dropTableMatch[1]} destroys data needed for canary rollback`,
        });
        continue;
      }

      const truncMatch = /\bTRUNCATE\s+TABLE\s+([A-Za-z0-9_."`[\]]+)/i.exec(stmt);
      if (truncMatch) {
        issues.push({
          kind: "truncate_table",
          target: truncMatch[1],
          statement: stmt,
          detail: `TRUNCATE TABLE ${truncMatch[1]} destroys data needed for canary rollback`,
        });
        continue;
      }

      const dropColMatch =
        /\bALTER\s+TABLE\s+([A-Za-z0-9_."`[\]]+)\s+DROP\s+(?:COLUMN\s+)?(?:IF\s+EXISTS\s+)?([A-Za-z0-9_."`[\]]+)/i.exec(
          stmt
        );
      if (dropColMatch) {
        issues.push({
          kind: "drop_column",
          target: `${dropColMatch[1]}.${dropColMatch[2]}`,
          statement: stmt,
          detail: `DROP COLUMN ${dropColMatch[1]}.${dropColMatch[2]} breaks active previous Worker version during canary rollout`,
        });
        continue;
      }

      const renameMatch =
        /\bALTER\s+TABLE\s+([A-Za-z0-9_."`[\]]+)\s+RENAME\s+(?:(?:COLUMN\s+)?([A-Za-z0-9_."`[\]]+)\s+TO\s+([A-Za-z0-9_."`[\]]+)|TO\s+([A-Za-z0-9_."`[\]]+))/i.exec(
          stmt
        );
      if (renameMatch) {
        const target = renameMatch[2]
          ? `${renameMatch[1]}.${renameMatch[2]} -> ${renameMatch[3]}`
          : `${renameMatch[1]} -> ${renameMatch[4]}`;
        issues.push({
          kind: "rename_in_place",
          target,
          statement: stmt,
          detail: `In-place RENAME (${target}) without expand-and-contract upcast breaks active previous Worker version during canary rollout`,
        });
        continue;
      }

      const alterColMatch =
        /\bALTER\s+TABLE\s+([A-Za-z0-9_."`[\]]+)\s+(?:ALTER|MODIFY|CHANGE)\s+(?:COLUMN\s+)?([A-Za-z0-9_."`[\]]+)/i.exec(
          stmt
        );
      if (alterColMatch) {
        issues.push({
          kind: "alter_column",
          target: `${alterColMatch[1]}.${alterColMatch[2]}`,
          statement: stmt,
          detail: `ALTER COLUMN ${alterColMatch[1]}.${alterColMatch[2]} type narrowing/alteration breaks canary rollback safety`,
        });
      }
    }
  };

  if (typeof sqlOrDiff === "string") {
    scanSql(sqlOrDiff);
  } else if (Array.isArray(sqlOrDiff)) {
    for (const entry of sqlOrDiff) {
      if (typeof entry === "string") scanSql(entry);
    }
  } else if (sqlOrDiff && typeof sqlOrDiff === "object") {
    if (typeof sqlOrDiff.sqlMigration === "string") {
      scanSql(sqlOrDiff.sqlMigration);
    }
    if (typeof sqlOrDiff.sql === "string") {
      scanSql(sqlOrDiff.sql);
    } else if (Array.isArray(sqlOrDiff.sql)) {
      for (const s of sqlOrDiff.sql) {
        if (typeof s === "string") scanSql(s);
      }
    }
    if (Array.isArray(sqlOrDiff.breaking)) {
      for (const b of sqlOrDiff.breaking) {
        if (b && DESTRUCTIVE_DIFF_KINDS.has(b.kind)) {
          issues.push({
            kind: b.kind,
            target: b.target || null,
            detail: b.detail || `Breaking schema change '${b.kind}'`,
          });
        }
      }
    }
  }

  return {
    ok: issues.length === 0,
    destructive: issues.length > 0,
    issues,
  };
}
