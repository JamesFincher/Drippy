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

const SQL_IDENT_SAFE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function buildCreateTableSql(table) {
  const columns = Array.isArray(table.columns) ? table.columns : [];
  const hasExplicitPk = columns.some((c) => c.primaryKey === true);
  const colDefs = columns
    .map((c, idx) => {
      const nullable = c.optional === true || c.nullable === true;
      const notNull = nullable ? "" : " NOT NULL";
      const pk = hasExplicitPk ? (c.primaryKey === true ? " PRIMARY KEY" : "") : idx === 0 ? " PRIMARY KEY" : "";
      return `  ${c.name} ${sqlTypeFor(c.type)}${notNull}${pk}`;
    })
    .join(",\n");
  const stmts = [`CREATE TABLE IF NOT EXISTS ${table.name} (\n${colDefs}\n);`];
  if (Array.isArray(table.unique)) {
    const colSet = new Set(columns.map((c) => c.name));
    for (let uIdx = 0; uIdx < table.unique.length; uIdx++) {
      const rawTuple = table.unique[uIdx];
      const tuple = Array.isArray(rawTuple)
        ? rawTuple
        : typeof rawTuple === "string"
          ? rawTuple
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      if (tuple.length === 0) continue;
      if (tuple.every((c) => typeof c === "string" && SQL_IDENT_SAFE_RE.test(c) && colSet.has(c))) {
        stmts.push(
          `CREATE UNIQUE INDEX IF NOT EXISTS uidx_${table.name}_${uIdx}_${tuple.join("_")} ON ${table.name}(${tuple.join(", ")});`
        );
      }
    }
  }
  return stmts.join("\n");
}

function extractRouteParams(route) {
  if (Array.isArray(route?.params)) return route.params;
  const pattern = String(route?.pattern || "");
  const out = [];
  for (const m of pattern.matchAll(/\{([^}]+)\}/g)) {
    out.push(m[1]);
  }
  return out;
}

function structuralRouteKey(route) {
  const method = String(route?.method || "").toUpperCase();
  if (Array.isArray(route?.segments) && route.segments.length > 0) {
    return `${method} /${route.segments.map((s) => (s.kind === "param" ? "{*}" : s.value)).join("/")}`;
  }
  const pattern = String(route?.pattern || "/");
  const normalized = pattern.length > 1 && pattern.endsWith("/") ? pattern.slice(0, -1) : pattern;
  if (normalized === "/") return `${method} /`;
  const segs = normalized
    .slice(1)
    .split("/")
    .map((seg) => (seg.startsWith("{") && seg.endsWith("}") ? "{*}" : seg));
  return `${method} /${segs.join("/")}`;
}

function normalizeApprovedSet(approved) {
  if (!approved) return new Set();
  if (approved instanceof Set) return approved;
  if (Array.isArray(approved)) return new Set(approved.map(String));
  return new Set([String(approved)]);
}

function isApprovedUnresolved(item, approvedSet, allowUnresolved) {
  if (allowUnresolved === true) return true;
  if (approvedSet.size === 0) return false;
  return (
    approvedSet.has("*") ||
    approvedSet.has(item.kind) ||
    approvedSet.has(item.target) ||
    approvedSet.has(`${item.kind}:${item.target}`)
  );
}

function diffReturnDeclaration(routeKey, oldSpec, newSpec, oldRet, newRet, safe, additive, breaking, unresolved) {
  const status = oldRet.status;
  const statusTarget = `${routeKey} [${status}]`;

  const oldCt = String(oldRet.contentType || oldRet.content_type || "application/json")
    .trim()
    .toLowerCase();
  const newCt = String(newRet.contentType || newRet.content_type || "application/json")
    .trim()
    .toLowerCase();
  if (oldCt !== newCt) {
    breaking.push({
      kind: "response_content_type_changed",
      target: statusTarget,
      detail: `Response content_type changed '${oldCt}' -> '${newCt}'`,
    });
  }

  const oldExtra = oldRet.extra || (oldSpec.profile === "verified" ? "deny" : "allow");
  const newExtra = newRet.extra || (newSpec.profile === "verified" ? "deny" : "allow");
  if (oldExtra === "deny" && newExtra === "allow") {
    breaking.push({
      kind: "response_extra_relaxed",
      target: statusTarget,
      detail: "Response extra policy relaxed 'deny' -> 'allow' (undeclared fields may leak to consumers)",
    });
  } else if (oldExtra === "allow" && newExtra === "deny") {
    safe.push({
      kind: "response_extra_tightened",
      target: statusTarget,
      detail: "Response extra policy tightened 'allow' -> 'deny'",
    });
  }

  const oldFieldList = Array.isArray(oldRet.fields) ? oldRet.fields : [];
  const newFieldList = Array.isArray(newRet.fields) ? newRet.fields : [];

  if (oldFieldList.length === 0 && newFieldList.length > 0 && oldCt.includes("json")) {
    unresolved.push({
      kind: "response_schema_unmodeled",
      target: statusTarget,
      detail: `Cannot verify directional response compatibility for status ${status}: prior spec had unmodeled JSON response schema`,
      blocksVerified: true,
    });
    return;
  }
  if (oldFieldList.length > 0 && newFieldList.length === 0 && newCt.includes("json")) {
    unresolved.push({
      kind: "response_schema_unmodeled",
      target: statusTarget,
      detail: `Cannot verify directional response compatibility for status ${status}: candidate spec removed modeled JSON response schema`,
      blocksVerified: true,
    });
    return;
  }

  const oldFields = new Map(oldFieldList.map((f) => [f.field, f]));
  const newFields = new Map(newFieldList.map((f) => [f.field, f]));

  for (const [fname, of] of oldFields.entries()) {
    const fieldTarget = `${statusTarget}.${fname}`;
    if (!newFields.has(fname)) {
      if (!of.optional) {
        breaking.push({
          kind: "response_field_removed",
          target: fieldTarget,
          detail: `Removed required response field '${fname}'`,
        });
      } else {
        safe.push({
          kind: "response_field_removed_optional",
          target: fieldTarget,
          detail: `Removed optional response field '${fname}'`,
        });
      }
      continue;
    }

    const nf = newFields.get(fname);
    if (of.kind !== nf.kind) {
      breaking.push({
        kind: "response_field_type_changed",
        target: fieldTarget,
        detail: `Response field '${fname}' type changed ${of.kind} -> ${nf.kind}`,
      });
      continue;
    }

    if (of.kind === "array" && (of.itemType || null) !== (nf.itemType || null)) {
      if (of.itemType) {
        breaking.push({
          kind: "response_field_type_changed",
          target: fieldTarget,
          detail: `Response array field '${fname}' element type changed ${of.itemType} -> ${nf.itemType || "any"}`,
        });
      } else if (nf.itemType) {
        safe.push({
          kind: "response_field_type_narrowed",
          target: fieldTarget,
          detail: `Response array field '${fname}' element type narrowed any -> ${nf.itemType}`,
        });
      }
    }

    if (!of.optional && nf.optional) {
      breaking.push({
        kind: "response_field_made_optional",
        target: fieldTarget,
        detail: `Response field '${fname}' changed from required to optional`,
      });
    } else if (of.optional && !nf.optional) {
      safe.push({
        kind: "response_field_made_required",
        target: fieldTarget,
        detail: `Response field '${fname}' tightened from optional to required`,
      });
    }

    if (!of.nullable && nf.nullable) {
      breaking.push({
        kind: "response_field_made_nullable",
        target: fieldTarget,
        detail: `Response field '${fname}' changed from non-nullable to nullable`,
      });
    } else if (of.nullable && !nf.nullable) {
      safe.push({
        kind: "response_field_made_non_nullable",
        target: fieldTarget,
        detail: `Response field '${fname}' tightened from nullable to non-nullable`,
      });
    }

    if (nf.kind === "str" || nf.kind === "int") {
      const widened =
        (of.bounded === true && nf.bounded === false) ||
        (typeof nf.min === "number" && typeof of.min === "number" && nf.min < of.min) ||
        (typeof nf.max === "number" && typeof of.max === "number" && nf.max > of.max);
      const narrowed =
        (of.bounded === false && nf.bounded === true) ||
        (typeof nf.min === "number" && typeof of.min === "number" && nf.min > of.min) ||
        (typeof nf.max === "number" && typeof of.max === "number" && nf.max < of.max);
      if (widened) {
        breaking.push({
          kind: "response_bounds_widened",
          target: fieldTarget,
          detail: `Response field '${fname}' bounds widened from (${of.min}..${of.max}) to (${nf.min}..${nf.max}) — prior consumers may reject new values`,
        });
      } else if (narrowed) {
        safe.push({
          kind: "response_bounds_narrowed",
          target: fieldTarget,
          detail: `Response field '${fname}' bounds narrowed from (${of.min}..${of.max}) to (${nf.min}..${nf.max})`,
        });
      }
    }

    if (nf.kind === "enum") {
      const oldVals = Array.isArray(of.values) ? of.values : [];
      const newVals = Array.isArray(nf.values) ? nf.values : [];
      const added = newVals.filter((v) => !oldVals.includes(v));
      const removed = oldVals.filter((v) => !newVals.includes(v));
      if (added.length > 0) {
        breaking.push({
          kind: "response_enum_widened",
          target: fieldTarget,
          detail: `Response enum '${fname}' added value(s): ${added.join(", ")} — prior consumers may reject new variants`,
        });
      }
      if (removed.length > 0) {
        safe.push({
          kind: "response_enum_narrowed",
          target: fieldTarget,
          detail: `Response enum '${fname}' removed value(s): ${removed.join(", ")}`,
        });
      }
    }
  }

  for (const [fname, nf] of newFields.entries()) {
    if (!oldFields.has(fname)) {
      additive.push({
        kind: "response_field_added_open_safe",
        target: `${statusTarget}.${fname}`,
        detail: `Added response field '${fname}:${nf.kind}' (safe for open consumers; breaking for closed consumers)`,
        closedConsumerBreaking: true,
        status,
        field: fname,
      });
    }
  }
}

/**
 * Compares two BloodSpec `service.blood` specs for directional contract compatibility
 * (contravariant inputs, covariant outputs) and zero-downtime schema evolution (MIG-02).
 *
 * Classifies every change into:
 * - `safe`: unconditionally backward-compatible changes
 * - `additive`: new response fields safe for open consumers (`closedConsumerBreaking: true`)
 * - `breaking`: changes that break existing clients or violate MIG-02 NOT NULL backfill safety
 * - `unresolved`: unmodeled changes that block `verified` profile unless explicitly approved
 */
export function diffBloodSpecs(oldSpec, newSpec, opts = {}) {
  const safe = [];
  const additive = [];
  const breaking = [];
  /** @type {Array<{ kind: string, target: string, detail: string, blocksVerified: boolean, approved?: boolean }>} */
  const unresolved = [];
  const sql = [];

  const effectiveProfile = opts.profile || newSpec.profile || oldSpec.profile || "legacy";
  const isVerified =
    effectiveProfile === "verified" || oldSpec.profile === "verified" || newSpec.profile === "verified";
  const strictMigrations = Boolean(opts.strictMigrations) || isVerified;
  const approvedSet = normalizeApprovedSet(opts.approvedUnresolved);
  const allowUnresolved = opts.allowUnresolved === true;

  const oldRoutes = new Map((oldSpec.routes || []).map((r) => [`${r.method} ${r.pattern}`, r]));
  const newRoutes = new Map((newSpec.routes || []).map((r) => [`${r.method} ${r.pattern}`, r]));
  const newRoutesByStructure = new Map((newSpec.routes || []).map((r) => [structuralRouteKey(r), r]));
  const matchedNewRouteKeys = new Set();

  // Routes diff
  for (const [key, oldR] of oldRoutes.entries()) {
    let newR = newRoutes.get(key);
    let newKey = key;

    if (!newR) {
      const structKey = structuralRouteKey(oldR);
      const structuralMatch = newRoutesByStructure.get(structKey);
      if (structuralMatch) {
        const candidateKey = `${structuralMatch.method} ${structuralMatch.pattern}`;
        if (!oldRoutes.has(candidateKey) && !matchedNewRouteKeys.has(candidateKey)) {
          newR = structuralMatch;
          newKey = candidateKey;
        }
      }
    }

    if (!newR) {
      if (oldR.deprecated) {
        safe.push({
          kind: "route_removed_deprecated",
          target: key,
          detail: `Removed deprecated route (${oldR.deprecated})`,
        });
      } else {
        breaking.push({
          kind: "route_removed",
          target: key,
          detail: "Removed non-deprecated route (mark with @bloodworker.deprecated first)",
        });
      }
      continue;
    }

    matchedNewRouteKeys.add(newKey);

    const oldParams = extractRouteParams(oldR);
    const newParams = extractRouteParams(newR);
    if (oldParams.length !== newParams.length || oldParams.some((p, i) => p !== newParams[i])) {
      breaking.push({
        kind: "route_params_changed",
        target: key,
        detail: `Route params changed [${oldParams.join(", ")}] -> [${newParams.join(", ")}] (${oldR.pattern} -> ${newR.pattern})`,
      });
    }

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
    const authRank = { public: 0, optional: 0, required: 1, hmac: 2 };
    const oldAuth = String(oldR.auth || oldSpec.auth || "optional").toLowerCase();
    const newAuth = String(newR.auth || newSpec.auth || "optional").toLowerCase();
    if ((authRank[newAuth] ?? 0) > (authRank[oldAuth] ?? 0)) {
      breaking.push({
        kind: "route_auth_tightened",
        target: key,
        detail: `Auth tightened '${oldAuth}' -> '${newAuth}'`,
      });
    }
    if (!oldR.tenantRequired && newR.tenantRequired) {
      breaking.push({
        kind: "route_tenant_required_added",
        target: key,
        detail: "Route tightened tenantRequired false -> true",
      });
    }
    if (oldR.idempotent && !newR.idempotent) {
      breaking.push({
        kind: "route_idempotency_removed",
        target: key,
        detail: "Route changed from idempotent=true to idempotent=false",
      });
    }

    // Non-path @bloodworker.extract changes (unmodeled optionality/type)
    const oldNonPathExtracts = new Set(
      (oldR.extracts || []).filter((e) => e.kind !== "path").map((e) => `${e.kind}:${e.name}`)
    );
    const newNonPathExtracts = new Set(
      (newR.extracts || []).filter((e) => e.kind !== "path").map((e) => `${e.kind}:${e.name}`)
    );
    for (const ext of newNonPathExtracts) {
      if (!oldNonPathExtracts.has(ext)) {
        unresolved.push({
          kind: "route_extract_changed_unmodeled",
          target: `${key} (${ext})`,
          detail: `Added unmodeled @bloodworker.extract '${ext}' (optionality/type not modeled in @bloodworker.validate)`,
          blocksVerified: true,
        });
      }
    }
    for (const ext of oldNonPathExtracts) {
      if (!newNonPathExtracts.has(ext)) {
        unresolved.push({
          kind: "route_extract_changed_unmodeled",
          target: `${key} (${ext})`,
          detail: `Removed @bloodworker.extract '${ext}' (impact on existing callers is unmodeled)`,
          blocksVerified: true,
        });
      }
    }

    // Contravariant input validation diff
    const oldRules = new Map((oldR.validates || []).map((v) => [v.field, v]));
    const newRules = new Map((newR.validates || []).map((v) => [v.field, v]));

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

    // Covariant directional response diff (@bloodworker.returns) — preserve distinct outcome branches per status
    const retKey = (ret) => (ret.outcome ? `${ret.status}:${ret.outcome}` : `${ret.status}`);
    const oldReturns = new Map((oldR.returns || []).map((ret) => [retKey(ret), ret]));
    const newReturns = new Map((newR.returns || []).map((ret) => [retKey(ret), ret]));

    for (const [rKey, oldRet] of oldReturns.entries()) {
      if (!newReturns.has(rKey)) {
        breaking.push({
          kind: "response_status_removed",
          target: `${key} [${rKey}]`,
          detail: `Removed declared response contract ${rKey}`,
        });
        continue;
      }
      diffReturnDeclaration(key, oldSpec, newSpec, oldRet, newReturns.get(rKey), safe, additive, breaking, unresolved);
    }

    for (const [rKey, newRet] of newReturns.entries()) {
      if (oldReturns.has(rKey)) continue;
      const status = Number(newRet.status);
      if (oldReturns.size === 0) {
        unresolved.push({
          kind: "response_contract_unmodeled_baseline",
          target: `${key} [${rKey}]`,
          detail: `Added @bloodworker.returns ${rKey} where prior spec had no modeled response baseline`,
          blocksVerified: true,
        });
      } else if (status >= 200 && status < 300) {
        breaking.push({
          kind: "response_status_added_breaking",
          target: `${key} [${rKey}]`,
          detail: `Added undeclared 2xx success contract ${rKey} (existing consumers may not handle new success contract)`,
        });
      } else {
        unresolved.push({
          kind: "response_status_added_non_2xx",
          target: `${key} [${status}]`,
          detail: `Added undeclared non-2xx response status ${status} (verify existing error handling)`,
          blocksVerified: true,
        });
      }
    }
  }

  for (const [key] of newRoutes.entries()) {
    if (!oldRoutes.has(key) && !matchedNewRouteKeys.has(key)) {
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

  // Tables & schema evolution diff (with MIG-02 NOT NULL guard)
  const oldTables = new Map((oldSpec.tables || []).map((t) => [t.name, t]));
  const newTables = new Map((newSpec.tables || []).map((t) => [t.name, t]));
  const oldUpcasts = oldSpec.upcasts || [];
  const upcasts = newSpec.upcasts || [];

  for (const [tname, nt] of newTables.entries()) {
    if (!oldTables.has(tname)) {
      safe.push({ kind: "table_added", target: tname, detail: `Added table '${tname}' (${nt.columns.length} columns)` });
      sql.push(buildCreateTableSql(nt));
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
    if (ot.scope && nt.scope && ot.scope !== nt.scope) {
      breaking.push({ kind: "table_scope_changed", target: tname, detail: `Table scope changed '${ot.scope}' -> '${nt.scope}'` });
    }
    if (ot.engine && nt.engine && ot.engine !== nt.engine) {
      breaking.push({ kind: "table_engine_changed", target: tname, detail: `Table engine changed '${ot.engine}' -> '${nt.engine}'` });
    }
    if (ot.owner && nt.owner && ot.owner !== nt.owner) {
      unresolved.push({
        kind: "table_owner_changed_unmodeled",
        target: tname,
        detail: `Table owner changed '${ot.owner}' -> '${nt.owner}' (requires tenancy review)`,
        blocksVerified: true,
      });
    }

    const oldUniques = new Set((ot.unique || []).map((u) => (Array.isArray(u) ? u.join(",") : String(u))));
    const newUniques = new Set((nt.unique || []).map((u) => (Array.isArray(u) ? u.join(",") : String(u))));
    for (const u of newUniques) {
      if (!oldUniques.has(u)) {
        unresolved.push({
          kind: "table_unique_constraint_added_unmodeled",
          target: `${tname}(${u})`,
          detail: `Added UNIQUE(${u}) on existing table '${tname}' (must verify no duplicate rows exist in populated store)`,
          blocksVerified: true,
        });
      }
    }
    for (const u of oldUniques) {
      if (!newUniques.has(u)) {
        unresolved.push({
          kind: "table_unique_constraint_removed_unmodeled",
          target: `${tname}(${u})`,
          detail: `Removed UNIQUE(${u}) on existing table '${tname}' (requires invariant review)`,
          blocksVerified: true,
        });
      }
    }

    const oldCols = new Map((ot.columns || []).map((c) => [c.name, c]));
    const newCols = new Map((nt.columns || []).map((c) => [c.name, c]));
    const maxOldTo = oldUpcasts
      .filter((u) => u.table === tname)
      .reduce((acc, u) => Math.max(acc, u.to), 0);
    const matchingUpcast = upcasts.find((u) => u.table === tname && u.to > u.from && u.to > maxOldTo);

    for (const [cname, nc] of newCols.entries()) {
      if (!oldCols.has(cname)) {
        const isExplicitlyNullableOrOptional = nc.optional === true || nc.nullable === true;
        if (isExplicitlyNullableOrOptional) {
          safe.push({
            kind: "column_added",
            target: `${tname}.${cname}`,
            detail: `Added nullable/optional column '${cname}:${nc.type}'`,
          });
          sql.push(`ALTER TABLE ${tname} ADD COLUMN ${cname} ${sqlTypeFor(nc.type)};`);
        } else if (!strictMigrations && matchingUpcast && matchingUpcast.defaultVal !== null && matchingUpcast.defaultVal !== undefined) {
          // Legacy mode compatibility (e.g., tests/fabric.e2e.test.mjs C1) when an explicit @bloodworker.upcast default is declared.
          // Never emits a bare ALTER TABLE ADD COLUMN that leaves silent NULLs; reminds operator to use expand/backfill/contract.
          safe.push({
            kind: "column_added_upcasted",
            target: `${tname}.${cname}`,
            detail: `Added column '${cname}:${nc.type}' covered by legacy @bloodworker.upcast(${tname} v${matchingUpcast.from}->v${matchingUpcast.to}); verified profile requires staged expand/backfill/contract migration`,
          });
          sql.push(
            `-- REQUIRES BACKFILL / EXPAND-CONTRACT PLAN: '${tname}.${cname}' (${sqlTypeFor(nc.type)}) covered only by legacy @bloodworker.upcast v${matchingUpcast.from}->v${matchingUpcast.to}`
          );
        } else {
          // MIG-02: Adding a non-nullable column to an existing table is NEVER safe via bare ALTER TABLE ADD COLUMN.
          breaking.push({
            kind: "column_added_not_null_requires_backfill",
            target: `${tname}.${cname}`,
            detail: `Added non-null column '${cname}:${nc.type}' to existing table '${tname}': requires a domain-approved backfill or staged expand/backfill/contract plan (do not emit bare ALTER TABLE ADD COLUMN or guess a default value)`,
          });
          sql.push(
            `-- REQUIRES BACKFILL / EXPAND-CONTRACT PLAN (MIG-02): '${tname}.${cname}' (${sqlTypeFor(nc.type)} NOT NULL) cannot use bare ALTER TABLE ADD COLUMN; rehearse staged expand -> domain-approved backfill -> contract rebuild`
          );
        }
      } else {
        const oc = oldCols.get(cname);
        if (oc.type !== nc.type) {
          if (matchingUpcast) {
            safe.push({
              kind: "column_type_upcasted",
              target: `${tname}.${cname}`,
              detail: `Type changed ${oc.type} -> ${nc.type} covered by @bloodworker.upcast(${tname} v${matchingUpcast.from}->v${matchingUpcast.to})`,
            });
          } else {
            breaking.push({
              kind: "column_type_changed",
              target: `${tname}.${cname}`,
              detail: `Type changed ${oc.type} -> ${nc.type} without @bloodworker.upcast`,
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
            detail: `Column '${cname}' dropped/renamed with @bloodworker.upcast(${tname} v${matchingUpcast.from}->v${matchingUpcast.to})`,
          });
        } else {
          breaking.push({
            kind: "column_removed",
            target: `${tname}.${cname}`,
            detail: `Removed column '${cname}' without @bloodworker.upcast`,
          });
        }
      }
    }
  }

  // Obligations & design_ref changes (unmodeled semantic verification changes)
  const oldObligations = new Map((oldSpec.obligations || []).map((o) => [o.id, o]));
  const newObligations = new Map((newSpec.obligations || []).map((o) => [o.id, o]));
  for (const [oid, oldOb] of oldObligations.entries()) {
    if (!newObligations.has(oid)) {
      unresolved.push({
        kind: "obligation_removed_unmodeled",
        target: oid,
        detail: `Removed @bloodworker.obligation '${oid}' (requires explicit verification sign-off)`,
        blocksVerified: true,
      });
      continue;
    }
    const newOb = newObligations.get(oid);
    if (
      oldOb.subject !== newOb.subject ||
      oldOb.oracle !== newOb.oracle ||
      JSON.stringify(oldOb.mustReject || []) !== JSON.stringify(newOb.mustReject || [])
    ) {
      unresolved.push({
        kind: "obligation_changed_unmodeled",
        target: oid,
        detail: `Changed @bloodworker.obligation '${oid}' contract (subject/oracle/must_reject modified)`,
        blocksVerified: true,
      });
    }
  }

  // External / caller-supplied unmodeled changes (e.g. opaque handler or raw SQL drift)
  const extraUnmodeled = [
    ...(Array.isArray(newSpec.unmodeledChanges) ? newSpec.unmodeledChanges : []),
    ...(Array.isArray(opts.unmodeledChanges) ? opts.unmodeledChanges : []),
  ];
  for (const u of extraUnmodeled) {
    if (!u || typeof u !== "object") continue;
    unresolved.push({
      kind: u.kind || "unmodeled_change",
      target: u.target || newSpec.name || "service",
      detail: u.detail || "Unmodeled behavioral or schema change requires explicit review",
      blocksVerified: true,
    });
  }

  for (const item of unresolved) {
    item.approved = isApprovedUnresolved(item, approvedSet, allowUnresolved);
  }
  const blockingUnresolved = unresolved.filter((u) => !u.approved);
  const unresolvedBlocks = (isVerified || opts.strictUnresolved === true) && blockingUnresolved.length > 0;

  return {
    ok: breaking.length === 0 && !unresolvedBlocks,
    oldService: oldSpec.name,
    newService: newSpec.name,
    profile: effectiveProfile,
    safe,
    additive,
    breaking,
    unresolved,
    sqlMigration: sql.join("\n\n"),
  };
}

/**
 * Classifies a `diffBloodSpecs` result for a specific consumer contract mode:
 * - `"open"`: consumers ignore unknown additive response fields (`additive` stays non-breaking)
 * - `"closed"`: consumers reject unknown response fields (`closedConsumerBreaking: true` items are promoted to `breaking`)
 *
 * @param {any} diffResult
 * @param {{ consumerMode?: "open" | "closed", strictVerified?: boolean }} [opts]
 */
export function classifyConsumerCompatibility(diffResult, { consumerMode = "open", strictVerified } = {}) {
  if (consumerMode !== "open" && consumerMode !== "closed") {
    throw new Error(`Invalid consumerMode '${consumerMode}' (expected 'open' or 'closed')`);
  }
  if (!diffResult || typeof diffResult !== "object") {
    throw new Error("classifyConsumerCompatibility requires a diffResult object");
  }

  const baseBreaking = Array.isArray(diffResult.breaking) ? diffResult.breaking : [];
  const baseAdditive = Array.isArray(diffResult.additive) ? diffResult.additive : [];
  const baseSafe = Array.isArray(diffResult.safe) ? diffResult.safe : [];
  const baseUnresolved = Array.isArray(diffResult.unresolved) ? diffResult.unresolved : [];

  const effectiveBreaking = [...baseBreaking];
  const remainingAdditive = [];

  for (const item of baseAdditive) {
    if (consumerMode === "closed" && item.closedConsumerBreaking) {
      effectiveBreaking.push({
        ...item,
        promotedFromAdditive: true,
      });
    } else {
      remainingAdditive.push(item);
    }
  }

  const enforceUnresolved =
    strictVerified !== undefined ? Boolean(strictVerified) : diffResult.profile === "verified";
  const blockingUnresolved = enforceUnresolved ? baseUnresolved.filter((u) => !u.approved) : [];
  const compatible = effectiveBreaking.length === 0 && blockingUnresolved.length === 0;

  return {
    ok: compatible,
    compatible,
    consumerMode,
    profile: diffResult.profile || "legacy",
    safe: baseSafe,
    additive: remainingAdditive,
    breaking: effectiveBreaking,
    unresolved: baseUnresolved,
    blockingUnresolved,
  };
}

export function diffServiceFiles(oldArg, newArg, opts = {}) {
  const oldEntry = resolveServiceEntry(oldArg);
  const newEntry = resolveServiceEntry(newArg);
  const oldSpec = parseBloodSpec(fs.readFileSync(oldEntry.serviceFile, "utf8"), oldEntry.serviceFile, oldEntry.serviceDir);
  const newSpec = parseBloodSpec(fs.readFileSync(newEntry.serviceFile, "utf8"), newEntry.serviceFile, newEntry.serviceDir);
  return {
    ...diffBloodSpecs(oldSpec, newSpec, opts),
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
