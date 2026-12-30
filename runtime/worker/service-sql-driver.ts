/**
 * Tree-shakeable SQLite/D1 capability driver for `DrippyServiceDO` (domain 1: `cf.Db`).
 * Copied and registered ONLY for services declaring `@drippy.table`, `d1`/`sql`, or `hyperdrive` bindings.
 */
import { PROTOCOL, assertExhaustive, type SqlPlanPhase } from "./blood-abi.generated";
import {
  SIMULATE_RO_CAP_MASK,
  type BindingEffectResult,
  type ParsedEffectItem,
  type PlannedSqliteStatement,
  type PrintedServiceConfig,
  type PrintedServiceEnv,
  type PrintedTableColumn,
  type PrintedTableSpec,
  type ServiceDoRequest,
  type ServiceSqlDriver,
  type ServiceSqlDriverContext,
  type SqlExecBatchResult,
  type SqlValidateEffectResult,
} from "./service-do";

interface D1Like {
  prepare(sql: string): D1PreparedLike;
  batch(
    stmts: D1PreparedLike[]
  ): Promise<Array<{ results?: Array<Record<string, unknown>>; meta?: Record<string, unknown> }>>;
  exec?(sql: string): Promise<unknown>;
}

interface D1PreparedLike {
  bind(...values: Array<string | number | null>): D1PreparedLike;
  all(): Promise<{ results?: Array<Record<string, unknown>>; meta?: Record<string, unknown> }>;
  run(): Promise<{ results?: Array<Record<string, unknown>>; meta?: Record<string, unknown> }>;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const SQL_IDENT_SAFE_RE = /^[a-z][a-z0-9_]{0,62}$/;
const READ_ONLY_SQL_FORBIDDEN_RE =
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|REPLACE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX)\b/i;
const INTERNAL_DRIPPY_TABLE_RE =
  /\b(drippy_budgets|drippy_idempotency|drippy_used_nonces|drippy_dev_vectors)\b/i;
const MAX_SQLITE_BOUND_PARAMS = PROTOCOL.MAX_SQLITE_BOUND_PARAMS;

const bootstrappedLocalSql = new WeakMap<object, PrintedServiceConfig | null>();
const bootstrappedD1 = new WeakMap<object, Promise<void>>();

function isMutatingSqlOp(op: string): boolean {
  return op === "insert" || op === "upsert" || op === "update" || op === "delete" || op === "sql_exec";
}

function isShardedUpsertSql(sql: string): boolean {
  return /\bON\s+CONFLICT\s*\([^)]+\)\s+DO\s+(?:UPDATE\s+SET[\s\S]+\bWHERE\b|NOTHING)\b/i.test(sql);
}

function getD1Changes(meta: Record<string, unknown> | undefined): number {
  if (!meta) return 0;
  if (typeof meta.changes === "number" && Number.isFinite(meta.changes)) return meta.changes;
  if (typeof meta.rows_written === "number" && Number.isFinite(meta.rows_written)) return meta.rows_written;
  return Number(meta.changes ?? meta.rows_written ?? 0);
}

function shardMismatchUpsertBody(): Uint8Array {
  return encoder.encode(
    JSON.stringify({
      error: "Cannot overwrite row belonging to another shard",
      code: "SHARD_MISMATCH",
    })
  );
}

function assertSqliteParamLimit(paramCount: number): void {
  if (paramCount > MAX_SQLITE_BOUND_PARAMS) {
    throw Object.assign(
      new Error(
        `SQLite query bound parameter count (${paramCount}) exceeds Cloudflare limit of ${MAX_SQLITE_BOUND_PARAMS}`
      ),
      {
        status: PROTOCOL.VALIDATION_ERROR,
        code: PROTOCOL.ERRORS.SQL_PARAM_LIMIT_EXCEEDED,
      }
    );
  }
}

function buildTableIndexSqls(tbl: PrintedTableSpec): string[] {
  const indexedCols: string[] = [];
  if (tbl.shardKey && SQL_IDENT_SAFE_RE.test(tbl.shardKey) && tbl.columns.some((c) => c.name === tbl.shardKey)) {
    indexedCols.push(tbl.shardKey);
  }
  let secondaryCount = 0;
  for (let i = 1; i < tbl.columns.length && secondaryCount < 4; i++) {
    const col = tbl.columns[i];
    if (!col) continue;
    if (col.type !== "json" && SQL_IDENT_SAFE_RE.test(col.name) && !indexedCols.includes(col.name)) {
      indexedCols.push(col.name);
      secondaryCount++;
    }
  }
  return indexedCols.map(
    (colName) => `CREATE INDEX IF NOT EXISTS idx_${tbl.name}_${colName} ON ${tbl.name}(${colName})`
  );
}

function sqlTypeForCol(bloodType: string): string {
  switch (bloodType) {
    case "u8":
    case "u16":
    case "u32":
    case "u64":
    case "i32":
    case "i64":
    case "bool":
      return "INTEGER NOT NULL";
    case "f64":
      return "REAL NOT NULL";
    default:
      return "TEXT NOT NULL";
  }
}

function coerceColToSqlValue(col: PrintedTableColumn, val: unknown): string | number {
  switch (col.type) {
    case "bool":
      if (typeof val === "boolean") return val ? 1 : 0;
      if (typeof val === "number") return val !== 0 ? 1 : 0;
      if (typeof val === "string") return val === "true" || val === "1" ? 1 : 0;
      return 0;
    case "u8":
    case "u16":
    case "u32":
    case "u64":
    case "i32":
    case "i64": {
      const n =
        typeof val === "number"
          ? Math.trunc(val)
          : typeof val === "string" && val.trim() !== ""
            ? Number.parseInt(val, 10)
            : 0;
      return Number.isFinite(n) ? n : 0;
    }
    case "f64": {
      const n =
        typeof val === "number"
          ? val
          : typeof val === "string" && val.trim() !== ""
            ? Number.parseFloat(val)
            : 0;
      return Number.isFinite(n) ? n : 0;
    }
    case "json":
      if (typeof val === "string") {
        try {
          JSON.parse(val);
          return val;
        } catch {
          return JSON.stringify(val);
        }
      }
      return JSON.stringify(val ?? {});
    default:
      return val === undefined || val === null ? "" : typeof val === "string" ? val : JSON.stringify(val);
  }
}

function hydrateRowFromSql(tbl: PrintedTableSpec, raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const col of tbl.columns) {
    const v = raw[col.name];
    if (col.type === "bool") {
      out[col.name] = Boolean(Number(v));
    } else if (col.type === "json") {
      if (typeof v === "string") {
        try {
          out[col.name] = JSON.parse(v);
        } catch {
          out[col.name] = v;
        }
      } else {
        out[col.name] = v ?? {};
      }
    } else if (col.type === "f64" || col.type.startsWith("u") || col.type.startsWith("i")) {
      out[col.name] = typeof v === "number" ? v : Number(v ?? 0);
    } else {
      out[col.name] = v === undefined || v === null ? "" : String(v);
    }
  }
  return out;
}

function buildCreateTableSql(tbl: PrintedTableSpec): string {
  const cols = tbl.columns
    .map((c, idx) => `${c.name} ${sqlTypeForCol(c.type)}${idx === 0 ? " PRIMARY KEY" : ""}`)
    .join(", ");
  return `CREATE TABLE IF NOT EXISTS ${tbl.name} (${cols})`;
}

function parseOrderByClause(tbl: PrintedTableSpec, rawOrderBy: unknown): string {
  const pkName = tbl.columns[0]?.name ?? "rowid";
  if (typeof rawOrderBy !== "string" || !rawOrderBy.trim()) {
    return `ORDER BY ${pkName} ASC`;
  }
  const colSet = new Set(tbl.columns.map((c) => c.name));
  const trimmed = rawOrderBy.trim();
  if (trimmed.startsWith("-")) {
    const col = trimmed.slice(1).trim();
    if (!colSet.has(col)) throw new Error(`Unknown ORDER BY column '${col}' on table '${tbl.name}'`);
    return `ORDER BY ${col} DESC`;
  }
  const parts = trimmed.split(/\s+/);
  const col = parts[0] ?? "";
  if (!colSet.has(col)) throw new Error(`Unknown ORDER BY column '${col}' on table '${tbl.name}'`);
  const dir = parts[1] && parts[1].toUpperCase() === "DESC" ? "DESC" : "ASC";
  return `ORDER BY ${col} ${dir}`;
}

function ensureLocalTablesSync(ctx: ServiceSqlDriverContext): void {
  const cfg = ctx.config;
  if (bootstrappedLocalSql.has(ctx.sql) && bootstrappedLocalSql.get(ctx.sql) === cfg) return;
  if (!cfg || !cfg.tables || cfg.tables.length === 0) {
    bootstrappedLocalSql.set(ctx.sql, cfg);
    return;
  }
  for (const tbl of cfg.tables) {
    if (!SQL_IDENT_SAFE_RE.test(tbl.name)) continue;
    ctx.sql.exec(buildCreateTableSql(tbl));
    for (const idxSql of buildTableIndexSqls(tbl)) {
      ctx.sql.exec(idxSql);
    }
  }
  bootstrappedLocalSql.set(ctx.sql, cfg);
}

function resolveD1Binding(
  env: PrintedServiceEnv,
  cfg: PrintedServiceConfig | null,
  preferredName?: string
): D1Like | null {
  if (preferredName !== undefined && preferredName !== "") {
    const exact = env[preferredName] as D1Like | undefined;
    if (
      exact &&
      typeof exact === "object" &&
      typeof exact.prepare === "function" &&
      typeof exact.batch === "function"
    ) {
      return exact;
    }
    return null;
  }
  const candidates: string[] = [];
  if (cfg?.bindings) {
    for (const b of cfg.bindings) {
      if (b.kind === "d1" && !candidates.includes(b.name)) candidates.push(b.name);
    }
  }
  if (!candidates.includes("DB")) candidates.push("DB");
  for (const name of candidates) {
    const candidate = env[name] as D1Like | undefined;
    if (
      candidate &&
      typeof candidate === "object" &&
      typeof candidate.prepare === "function" &&
      typeof candidate.batch === "function"
    ) {
      return candidate;
    }
  }
  return null;
}

async function ensureD1Tables(d1: D1Like, cfg: PrintedServiceConfig | null): Promise<void> {
  const key = d1 as unknown as object;
  let initPromise = bootstrappedD1.get(key);
  if (!initPromise) {
    initPromise = (async () => {
      if (cfg?.tables && cfg.tables.length > 0) {
        const stmts: D1PreparedLike[] = [];
        for (const tbl of cfg.tables) {
          if (tbl.scope !== "global" || !SQL_IDENT_SAFE_RE.test(tbl.name)) continue;
          stmts.push(d1.prepare(buildCreateTableSql(tbl)));
          for (const idxSql of buildTableIndexSqls(tbl)) {
            stmts.push(d1.prepare(idxSql));
          }
        }
        if (stmts.length > 0) {
          await d1.batch(stmts);
        }
      }
    })();
    bootstrappedD1.set(key, initPromise);
    initPromise.catch(() => {
      if (bootstrappedD1.get(key) === initPromise) {
        bootstrappedD1.delete(key);
      }
    });
  }
  await initPromise;
}

function buildTableStatement(
  tbl: PrintedTableSpec,
  payload: Record<string, unknown>,
  resolvedShard: string | null
): {
  op: "insert" | "upsert" | "select" | "get" | "update" | "delete";
  sql: string;
  params: Array<string | number | null>;
  insertedRow?: Record<string, unknown> | undefined;
  targetId?: string | undefined;
} {
  const op = String(payload.op || "");
  const pkCol = tbl.columns[0];
  if (!pkCol) {
    throw Object.assign(new Error(`Table '${tbl.name}' has no primary key column`), {
      status: PROTOCOL.BAD_REQUEST,
      code: PROTOCOL.ERRORS.SQL_COLUMN_INVALID,
    });
  }
  const colMap = new Map(tbl.columns.map((c) => [c.name, c]));
  const hasShardCol = Boolean(tbl.shardKey && colMap.has(tbl.shardKey));
  const enforceShard = hasShardCol && Boolean(tbl.shardKey) && resolvedShard !== null;

  if (op === "insert" || op === "upsert") {
    const rawRow =
      payload.row && typeof payload.row === "object" && !Array.isArray(payload.row)
        ? { ...(payload.row as Record<string, unknown>) }
        : {};
    if (rawRow[pkCol.name] === undefined || rawRow[pkCol.name] === null || rawRow[pkCol.name] === "") {
      rawRow[pkCol.name] =
        pkCol.type === "str" ? `id_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}` : Date.now();
    }
    if (hasShardCol && tbl.shardKey && resolvedShard !== null) {
      if (rawRow[tbl.shardKey] === undefined || rawRow[tbl.shardKey] === null || rawRow[tbl.shardKey] === "") {
        rawRow[tbl.shardKey] = resolvedShard;
      } else if (String(rawRow[tbl.shardKey]) !== resolvedShard) {
        throw Object.assign(
          new Error(`Row shard '${String(rawRow[tbl.shardKey])}' does not match route shard '${resolvedShard}'`),
          {
            status: 403,
            code: "SHARD_MISMATCH",
          }
        );
      }
    }
    for (const k of Object.keys(rawRow)) {
      if (!colMap.has(k)) {
        throw Object.assign(new Error(`Unknown column '${k}' on @drippy.table '${tbl.name}'`), {
          status: 400,
          code: "SQL_COLUMN_INVALID",
        });
      }
    }
    const colNames = tbl.columns.map((c) => c.name);
    const colNamesCsv = colNames.join(", ");
    const placeholders = colNames.map(() => "?").join(", ");
    const params: Array<string | number | null> = [];
    const canonicalRow: Record<string, unknown> = {};
    for (const col of tbl.columns) {
      const sqlVal = coerceColToSqlValue(col, rawRow[col.name]);
      params.push(sqlVal);
      canonicalRow[col.name] = sqlVal;
    }
    let sql: string;
    if (op === "upsert" && enforceShard && tbl.shardKey && resolvedShard !== null) {
      const nonPkCols = tbl.columns.filter((c) => c.name !== pkCol.name);
      if (nonPkCols.length > 0) {
        const setClause = nonPkCols.map((c) => `${c.name} = excluded.${c.name}`).join(", ");
        params.push(resolvedShard);
        assertSqliteParamLimit(params.length);
        sql = `INSERT INTO ${tbl.name} (${colNamesCsv}) VALUES (${placeholders}) ON CONFLICT(${pkCol.name}) DO UPDATE SET ${setClause} WHERE ${tbl.name}.${tbl.shardKey} = ?`;
      } else {
        assertSqliteParamLimit(params.length);
        sql = `INSERT INTO ${tbl.name} (${colNamesCsv}) VALUES (${placeholders}) ON CONFLICT(${pkCol.name}) DO NOTHING`;
      }
    } else {
      assertSqliteParamLimit(params.length);
      sql = `${op === "upsert" ? "INSERT OR REPLACE INTO" : "INSERT INTO"} ${tbl.name} (${colNamesCsv}) VALUES (${placeholders})`;
    }
    return {
      op: op === "upsert" ? "upsert" : "insert",
      sql,
      params,
      insertedRow: hydrateRowFromSql(tbl, canonicalRow),
    };
  }

  if (op === "get") {
    const idVal = coerceColToSqlValue(pkCol, payload.id);
    const whereParts = [`${pkCol.name} = ?`];
    const params: Array<string | number | null> = [idVal];
    if (enforceShard && tbl.shardKey) {
      whereParts.push(`${tbl.shardKey} = ?`);
      params.push(resolvedShard);
    }
    assertSqliteParamLimit(params.length);
    return {
      op: "get",
      sql: `SELECT ${tbl.columns.map((c) => c.name).join(", ")} FROM ${tbl.name} WHERE ${whereParts.join(" AND ")} LIMIT 1`,
      params,
      targetId: String(idVal),
    };
  }

  if (op === "select") {
    const rawFilter =
      payload.filter && typeof payload.filter === "object" && !Array.isArray(payload.filter)
        ? (payload.filter as Record<string, unknown>)
        : {};
    const whereParts: string[] = [];
    const params: Array<string | number | null> = [];
    let sawShardFilter = false;
    for (const [k, v] of Object.entries(rawFilter)) {
      if (v === undefined || v === null) continue;
      const col = colMap.get(k);
      if (!col) {
        throw Object.assign(new Error(`Unknown filter column '${k}' on @drippy.table '${tbl.name}'`), {
          status: 400,
          code: "SQL_COLUMN_INVALID",
        });
      }
      const coerced = coerceColToSqlValue(col, v);
      if (enforceShard && tbl.shardKey && k === tbl.shardKey) {
        if (String(coerced) !== resolvedShard) {
          throw Object.assign(
            new Error(`Filter shard '${String(coerced)}' does not match route shard '${resolvedShard}'`),
            { status: 403, code: "SHARD_MISMATCH" }
          );
        }
        sawShardFilter = true;
      }
      whereParts.push(`${col.name} = ?`);
      params.push(coerced);
    }
    if (enforceShard && tbl.shardKey && !sawShardFilter) {
      whereParts.push(`${tbl.shardKey} = ?`);
      params.push(resolvedShard);
    }
    let orderClause: string;
    try {
      orderClause = parseOrderByClause(tbl, payload.order_by);
    } catch (err) {
      throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
        status: 400,
        code: "SQL_ORDER_INVALID",
      });
    }
    const rawLimit = typeof payload.limit === "number" ? Math.trunc(payload.limit) : 100;
    const safeLimit = Math.min(1000, Math.max(1, rawLimit));
    params.push(safeLimit);
    assertSqliteParamLimit(params.length);
    const whereSql = whereParts.length > 0 ? ` WHERE ${whereParts.join(" AND ")}` : "";
    return {
      op: "select",
      sql: `SELECT ${tbl.columns.map((c) => c.name).join(", ")} FROM ${tbl.name}${whereSql} ${orderClause} LIMIT ?`,
      params,
    };
  }

  if (op === "update") {
    const idVal = coerceColToSqlValue(pkCol, payload.id);
    const rawPatch =
      payload.patch && typeof payload.patch === "object" && !Array.isArray(payload.patch)
        ? (payload.patch as Record<string, unknown>)
        : {};
    const setParts: string[] = [];
    const params: Array<string | number | null> = [];
    for (const [k, v] of Object.entries(rawPatch)) {
      if (k === pkCol.name) continue;
      const col = colMap.get(k);
      if (!col) {
        throw Object.assign(new Error(`Unknown update column '${k}' on @drippy.table '${tbl.name}'`), {
          status: 400,
          code: "SQL_COLUMN_INVALID",
        });
      }
      if (tbl.shardKey && k === tbl.shardKey && resolvedShard !== null && String(v) !== resolvedShard) {
        throw Object.assign(new Error(`Cannot move row across shards`), { status: 403, code: "SHARD_MISMATCH" });
      }
      setParts.push(`${col.name} = ?`);
      params.push(coerceColToSqlValue(col, v));
    }
    if (setParts.length === 0) {
      throw Object.assign(new Error(`Empty update patch for @drippy.table '${tbl.name}'`), {
        status: 400,
        code: "SQL_PATCH_EMPTY",
      });
    }
    const whereParts = [`${pkCol.name} = ?`];
    params.push(idVal);
    if (enforceShard && tbl.shardKey) {
      whereParts.push(`${tbl.shardKey} = ?`);
      params.push(resolvedShard);
    }
    assertSqliteParamLimit(params.length);
    return {
      op: "update",
      sql: `UPDATE ${tbl.name} SET ${setParts.join(", ")} WHERE ${whereParts.join(" AND ")}`,
      params,
      targetId: String(idVal),
    };
  }

  if (op === "delete") {
    const idVal = coerceColToSqlValue(pkCol, payload.id);
    const whereParts = [`${pkCol.name} = ?`];
    const params: Array<string | number | null> = [idVal];
    if (enforceShard && tbl.shardKey) {
      whereParts.push(`${tbl.shardKey} = ?`);
      params.push(resolvedShard);
    }
    assertSqliteParamLimit(params.length);
    return {
      op: "delete",
      sql: `DELETE FROM ${tbl.name} WHERE ${whereParts.join(" AND ")}`,
      params,
      targetId: String(idVal),
    };
  }

  throw Object.assign(new Error(`Unsupported table operation '${op}'`), { status: 400, code: "CAP_OP_UNSUPPORTED" });
}

function validateSqlEffect(
  eff: ParsedEffectItem,
  req: ServiceDoRequest,
  ctx: ServiceSqlDriverContext
): SqlValidateEffectResult {
  const cfg = ctx.config;
  const tablesByName = new Map((cfg?.tables || []).map((t) => [t.name, t]));
  const bindingsByName = new Map((cfg?.bindings || []).map((b) => [b.name, b]));
  const op = typeof eff.payload.op === "string" ? eff.payload.op : "";

  if ((req.dryRun || Boolean(req.simulate)) && isMutatingSqlOp(op)) {
    return {
      ok: false,
      status: PROTOCOL.FORBIDDEN,
      bodyBytes: encoder.encode(
        JSON.stringify({
          error: "Mutating cf.Db operation denied under read-only or simulate guard",
          code: PROTOCOL.ERRORS.CAP_DENIED,
        })
      ),
    };
  }

  if (op === "insert" || op === "upsert" || op === "select" || op === "get" || op === "update" || op === "delete") {
    const tbl = tablesByName.get(eff.binding);
    if (!tbl) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        bodyBytes: encoder.encode(
          JSON.stringify({ error: `Undeclared @drippy.table '${eff.binding}'`, code: "CAP_TABLE_UNDECLARED" })
        ),
      };
    }
    if (tbl.scope === "global") {
      if (resolveD1Binding(ctx.env, cfg) !== null) {
        return { ok: true, requiresAsync: true };
      }
      if (!req.isLocalDev) {
        return {
          ok: false,
          status: PROTOCOL.SERVICE_UNAVAILABLE,
          bodyBytes: encoder.encode(
            JSON.stringify({
              error: `D1 binding unavailable for global @drippy.table '${tbl.name}'`,
              code: "BINDING_UNAVAILABLE",
            })
          ),
        };
      }
    }
    return { ok: true, requiresAsync: false };
  }

  if (op === "sql_query" || op === "sql_exec") {
    const isD1 =
      bindingsByName.get(eff.binding)?.kind === "d1" ||
      (eff.binding === "DB" && (cfg?.tables || []).some((t) => t.scope === "global"));
    const isLocalSql = eff.binding === "LOCAL_SQL" && (cfg?.tables || []).length > 0;
    if (!isD1 && !isLocalSql) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        bodyBytes: encoder.encode(
          JSON.stringify({ error: `Undeclared SQL/D1 binding '${eff.binding}'`, code: "CAP_BINDING_DENIED" })
        ),
      };
    }
    const sqlStr = typeof eff.payload.sql === "string" ? eff.payload.sql.trim().replace(/;+\s*$/, "") : "";
    if (!sqlStr || sqlStr.includes(";")) {
      return {
        ok: false,
        status: PROTOCOL.BAD_REQUEST,
        bodyBytes: encoder.encode(
          JSON.stringify({ error: "Empty or multi-statement SQL rejected", code: "SQL_INVALID" })
        ),
      };
    }
    if (INTERNAL_DRIPPY_TABLE_RE.test(sqlStr)) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        bodyBytes: encoder.encode(
          JSON.stringify({ error: "Access to internal Drippy system tables is forbidden", code: "CAP_TABLE_FORBIDDEN" })
        ),
      };
    }
    if (op === "sql_query") {
      if (!/^(SELECT|WITH)\b/i.test(sqlStr) || READ_ONLY_SQL_FORBIDDEN_RE.test(sqlStr)) {
        return {
          ok: false,
          status: PROTOCOL.FORBIDDEN,
          bodyBytes: encoder.encode(
            JSON.stringify({
              error: "sql_query only permits read-only SELECT/WITH statements",
              code: "SQL_READ_ONLY_VIOLATION",
            })
          ),
        };
      }
    }
    if (isD1) {
      if (resolveD1Binding(ctx.env, cfg, eff.binding) !== null) {
        return { ok: true, requiresAsync: true };
      }
      if (!req.isLocalDev) {
        return {
          ok: false,
          status: PROTOCOL.SERVICE_UNAVAILABLE,
          bodyBytes: encoder.encode(
            JSON.stringify({ error: `D1 binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })
          ),
        };
      }
    }
    return { ok: true, requiresAsync: false };
  }

  return {
    ok: false,
    status: PROTOCOL.BAD_REQUEST,
    bodyBytes: encoder.encode(
      JSON.stringify({ error: `Unsupported cf.Db operation '${op}'`, code: "CAP_OP_UNSUPPORTED" })
    ),
  };
}

function planSqlPhase(
  rawBatchBytes: Uint8Array,
  step: number,
  req: ServiceDoRequest,
  approvalVerified: boolean,
  effects: readonly ParsedEffectItem[],
  requiresAsync: boolean,
  resolvedShard: string | null,
  ctx: ServiceSqlDriverContext
): SqlPlanPhase {
  const effectiveDryRun = req.dryRun || Boolean(req.simulate);
  const effectiveAllowedCaps = req.simulate ? req.allowedCaps & SIMULATE_RO_CAP_MASK : req.allowedCaps;
  const cfg = ctx.config;

  if (ctx.kernel.hasServicePolicy()) {
    const shardBytes = encoder.encode(resolvedShard ?? "");
    const schemaBytes = ctx.schemaBytes;
    if (shardBytes.length <= 0xffff) {
      const hasD1Global = requiresAsync || resolveD1Binding(ctx.env, cfg) !== null;
      const entropyWords = new Uint32Array(2);
      crypto.getRandomValues(entropyWords);
      const bin = new Uint8Array(27 + shardBytes.length + schemaBytes.length + rawBatchBytes.length);
      const dv = new DataView(bin.buffer);
      bin[0] = PROTOCOL.POLICY_ABI_VERSION;
      bin[1] = 2; // plan_sql_and_caps
      bin[2] = step & 0xff;
      bin[3] = req.scope & 0xff;
      bin[4] = (effectiveDryRun ? 1 : 0) | (approvalVerified ? 2 : 0) | (hasD1Global ? 4 : 0);
      dv.setUint32(5, effectiveAllowedCaps >>> 0, true);
      dv.setUint32(9, entropyWords[0]!, true);
      dv.setUint32(13, entropyWords[1]!, true);
      dv.setUint16(17, shardBytes.length, true);
      bin.set(shardBytes, 19);
      const schemaOff = 19 + shardBytes.length;
      dv.setUint32(schemaOff, schemaBytes.length >>> 0, true);
      bin.set(schemaBytes, schemaOff + 4);
      const batchOff = schemaOff + 4 + schemaBytes.length;
      dv.setUint32(batchOff, rawBatchBytes.length >>> 0, true);
      bin.set(rawBatchBytes, batchOff + 4);

      const out = ctx.kernel.callServicePolicyRaw(bin, 16384);
      if (out && out.length >= 8 && out[0] === PROTOCOL.POLICY_ABI_VERSION) {
        const odv = new DataView(out.buffer, out.byteOffset, out.byteLength);
        const outcome = out[1];
        const status = odv.getUint16(2, true);
        const plen = odv.getUint32(4, true);
        const payloadJson =
          plen > 0 && 8 + plen <= out.length ? decoder.decode(out.subarray(8, 8 + plen)) : "";
        if (outcome === 2) {
          let code: string = PROTOCOL.ERRORS.VALIDATION_ERROR;
          try {
            const p = JSON.parse(payloadJson) as { code?: string };
            if (typeof p.code === "string") code = p.code;
          } catch {
            // fallback code
          }
          return {
            kind: "deny",
            status,
            code,
            errorBodyJson: payloadJson || `{"error":"Denied","code":"${code}"}`,
          };
        }
        if (outcome === 1) {
          return { kind: "async_io", effectsCount: effects.length };
        }
        if (outcome === 0) {
          const rawPlans = JSON.parse(payloadJson || "[]") as Array<{
            op: "insert" | "upsert" | "select" | "get" | "update" | "delete" | "sql_query" | "sql_exec";
            table: string;
            sql: string;
            params?: unknown[];
            paramCount?: number;
            insertedRow?: Record<string, unknown>;
            targetId?: string;
          }>;
          return {
            kind: "sync_sqlite",
            statements: rawPlans.map((s) => ({
              op: s.op === "upsert" ? "insert" : s.op,
              table: s.table,
              sql: s.sql,
              paramsJson: JSON.stringify(s.params ?? []),
              paramCount: typeof s.paramCount === "number" ? s.paramCount : (s.params?.length ?? 0),
              ...(s.insertedRow !== undefined ? { insertedRowJson: JSON.stringify(s.insertedRow) } : {}),
              ...(s.targetId !== undefined ? { targetId: s.targetId } : {}),
            })),
          };
        }
      }
    }
  }

  const tablesByName = new Map((cfg?.tables || []).map((t) => [t.name, t]));
  try {
    const statements: Array<{
      readonly op: "insert" | "select" | "get" | "update" | "delete" | "sql_query" | "sql_exec";
      readonly table: string;
      readonly sql: string;
      readonly paramsJson: string;
      readonly paramCount: number;
      readonly insertedRowJson?: string;
      readonly targetId?: string;
    }> = [];

    for (const eff of effects) {
      if (eff.domain === 1) {
        const op = String(eff.payload.op || "");
        if (effectiveDryRun && isMutatingSqlOp(op)) {
          return {
            kind: "deny",
            status: PROTOCOL.FORBIDDEN,
            code: PROTOCOL.ERRORS.CAP_DENIED,
            errorBodyJson: JSON.stringify({
              error: "Mutating cf.Db operation denied under read-only or simulate guard",
              code: PROTOCOL.ERRORS.CAP_DENIED,
            }),
          };
        }
        if (op === "sql_query" || op === "sql_exec") {
          const sqlStr = String(eff.payload.sql || "").trim().replace(/;+\s*$/, "");
          if (INTERNAL_DRIPPY_TABLE_RE.test(sqlStr)) {
            return {
              kind: "deny",
              status: PROTOCOL.FORBIDDEN,
              code: "CAP_TABLE_FORBIDDEN",
              errorBodyJson: JSON.stringify({
                error: "Access to internal Drippy system tables is forbidden",
                code: "CAP_TABLE_FORBIDDEN",
              }),
            };
          }
          const rawParams = Array.isArray(eff.payload.params) ? eff.payload.params : [];
          const sqlParams = rawParams.map((p) =>
            p === null || typeof p === "string" || typeof p === "number"
              ? p
              : typeof p === "boolean"
                ? p
                  ? 1
                  : 0
                : JSON.stringify(p)
          );
          assertSqliteParamLimit(sqlParams.length);
          if (!requiresAsync) {
            statements.push({
              op: op === "sql_query" ? "sql_query" : "sql_exec",
              table: eff.binding,
              sql: sqlStr,
              paramsJson: JSON.stringify(sqlParams),
              paramCount: sqlParams.length,
            });
          }
        } else {
          const tbl = tablesByName.get(eff.binding);
          if (!tbl) {
            return {
              kind: "deny",
              status: PROTOCOL.FORBIDDEN,
              code: PROTOCOL.ERRORS.CAP_TABLE_UNDECLARED,
              errorBodyJson: JSON.stringify({
                error: `Undeclared @drippy.table '${eff.binding}'`,
                code: PROTOCOL.ERRORS.CAP_TABLE_UNDECLARED,
              }),
            };
          }
          const stmt = buildTableStatement(tbl, eff.payload, resolvedShard);
          if (!requiresAsync) {
            statements.push({
              op: stmt.op === "upsert" ? "insert" : stmt.op,
              table: tbl.name,
              sql: stmt.sql,
              paramsJson: JSON.stringify(stmt.params),
              paramCount: stmt.params.length,
              ...(stmt.insertedRow !== undefined ? { insertedRowJson: JSON.stringify(stmt.insertedRow) } : {}),
              ...(stmt.targetId !== undefined ? { targetId: stmt.targetId } : {}),
            });
          }
        }
      }
    }

    if (requiresAsync) {
      return { kind: "async_io", effectsCount: effects.length };
    }
    return { kind: "sync_sqlite", statements };
  } catch (err) {
    const e = err as { status?: number; code?: string; message?: string };
    const status = typeof e?.status === "number" ? e.status : PROTOCOL.VALIDATION_ERROR;
    const code = typeof e?.code === "string" ? e.code : PROTOCOL.ERRORS.VALIDATION_ERROR;
    return {
      kind: "deny",
      status,
      code,
      errorBodyJson: JSON.stringify({ error: e?.message || String(err), code }),
    };
  }
}

function executePlannedSqliteSync(
  statements: readonly PlannedSqliteStatement[],
  resolvedShard: string | null,
  req: ServiceDoRequest,
  ctx: ServiceSqlDriverContext
): SqlExecBatchResult {
  if (req.dryRun || Boolean(req.simulate)) {
    for (const stmt of statements) {
      if (isMutatingSqlOp(stmt.op)) {
        return {
          ok: false,
          status: PROTOCOL.FORBIDDEN,
          bodyBytes: encoder.encode(
            JSON.stringify({
              error: "Mutating SQLite statement denied under read-only or simulate guard",
              code: PROTOCOL.ERRORS.CAP_DENIED,
            })
          ),
        };
      }
    }
  }

  ensureLocalTablesSync(ctx);
  const cfg = ctx.config;
  const tablesByName = new Map((cfg?.tables || []).map((t) => [t.name, t]));
  const results: string[] = [];

  try {
    ctx.transactionSync(() => {
      for (const stmt of statements) {
        assertSqliteParamLimit(stmt.paramCount);
        const sqlParams = JSON.parse(stmt.paramsJson) as Array<string | number | null>;
        assertSqliteParamLimit(sqlParams.length);
        if (stmt.op === "sql_query" || stmt.op === "sql_exec") {
          const cursor = ctx.sql.exec(stmt.sql, ...sqlParams);
          const rows = cursor.toArray();
          results.push(
            JSON.stringify(
              stmt.op === "sql_query" ? { rows, count: rows.length } : { ok: true, rowsWritten: cursor.rowsWritten }
            )
          );
          continue;
        }
        const tbl = tablesByName.get(stmt.table);
        if (!tbl) {
          throw Object.assign(new Error(`Undeclared @drippy.table '${stmt.table}'`), {
            status: PROTOCOL.FORBIDDEN,
            code: PROTOCOL.ERRORS.CAP_TABLE_UNDECLARED,
          });
        }
        if (stmt.op === "insert" || stmt.op === "upsert") {
          const cursor = ctx.sql.exec(stmt.sql, ...sqlParams);
          if (isShardedUpsertSql(stmt.sql) && cursor.rowsWritten === 0) {
            throw Object.assign(new Error("Cannot overwrite row belonging to another shard"), {
              status: PROTOCOL.FORBIDDEN,
              code: "SHARD_MISMATCH",
            });
          }
          results.push(stmt.insertedRowJson ?? "{}");
        } else if (stmt.op === "get") {
          const rows = ctx.sql.exec(stmt.sql, ...sqlParams).toArray() as Array<Record<string, unknown>>;
          const first = rows[0];
          results.push(JSON.stringify({ found: Boolean(first), row: first ? hydrateRowFromSql(tbl, first) : null }));
        } else if (stmt.op === "select") {
          const rows = ctx.sql.exec(stmt.sql, ...sqlParams).toArray() as Array<Record<string, unknown>>;
          const hydrated = rows.map((r) => hydrateRowFromSql(tbl, r));
          results.push(JSON.stringify({ rows: hydrated, count: hydrated.length }));
        } else if (stmt.op === "update") {
          const cursor = ctx.sql.exec(stmt.sql, ...sqlParams);
          if (cursor.rowsWritten === 0) {
            results.push(JSON.stringify({ updated: false, row: null }));
          } else {
            const getStmt = buildTableStatement(tbl, { op: "get", id: stmt.targetId }, resolvedShard);
            const after = ctx.sql.exec(getStmt.sql, ...getStmt.params).toArray() as Array<Record<string, unknown>>;
            const afterFirst = after[0];
            results.push(
              JSON.stringify({ updated: true, row: afterFirst ? hydrateRowFromSql(tbl, afterFirst) : null })
            );
          }
        } else if (stmt.op === "delete") {
          const cursor = ctx.sql.exec(stmt.sql, ...sqlParams);
          results.push(JSON.stringify({ deleted: cursor.rowsWritten > 0, id: stmt.targetId ?? "" }));
        }
      }
    });
    return { ok: true, results };
  } catch (err) {
    bootstrappedLocalSql.delete(ctx.sql);
    const e = err as { status?: number; code?: string; message?: string };
    const status = typeof e?.status === "number" ? e.status : PROTOCOL.CONFLICT;
    const code = typeof e?.code === "string" ? e.code : "SQL_EXECUTION_ERROR";
    return {
      ok: false,
      status,
      bodyBytes: encoder.encode(JSON.stringify({ error: e?.message || String(err), code })),
    };
  }
}

function executeLocalSqlBatchSync(
  effects: readonly ParsedEffectItem[],
  req: ServiceDoRequest,
  ctx: ServiceSqlDriverContext
): SqlExecBatchResult {
  const synthBytes = encoder.encode(
    JSON.stringify(effects.map((e) => ({ domain: e.domain, opcode: e.opcode, binding: e.binding, payload: e.payload })))
  );
  const phase = planSqlPhase(synthBytes, 0, req, req.approvalVerified, effects, false, req.resolvedShard, ctx);
  switch (phase.kind) {
    case "deny":
      return { ok: false, status: phase.status, bodyBytes: encoder.encode(phase.errorBodyJson) };
    case "async_io":
      return {
        ok: false,
        status: PROTOCOL.INTERNAL_ERROR,
        bodyBytes: encoder.encode(
          JSON.stringify({ error: "Async effect unexpectedly routed to sync SQLite", code: "INTERNAL_ERROR" })
        ),
      };
    case "sync_sqlite":
      return executePlannedSqliteSync(phase.statements, req.resolvedShard, req, ctx);
    default:
      return assertExhaustive(phase, "SqlPlanPhase");
  }
}

async function execSqlDomainAsync(
  eff: ParsedEffectItem,
  req: ServiceDoRequest,
  ctx: ServiceSqlDriverContext
): Promise<BindingEffectResult> {
  const cfg = ctx.config;
  const tablesByName = new Map((cfg?.tables || []).map((t) => [t.name, t]));
  const op = String(eff.payload.op || "");

  if ((req.dryRun || Boolean(req.simulate)) && isMutatingSqlOp(op)) {
    return {
      ok: false,
      status: PROTOCOL.FORBIDDEN,
      bodyBytes: encoder.encode(
        JSON.stringify({
          error: "Mutating cf.Db operation denied under read-only or simulate guard",
          code: PROTOCOL.ERRORS.CAP_DENIED,
        })
      ),
    };
  }

  if (op === "sql_query" || op === "sql_exec") {
    if (eff.binding === "LOCAL_SQL") {
      const syncRes = executeLocalSqlBatchSync([eff], req, ctx);
      if (!syncRes.ok) return syncRes;
      return { ok: true, result: syncRes.results[0] ?? "{}" };
    }
    const d1 = resolveD1Binding(ctx.env, cfg, eff.binding);
    if (!d1) {
      const hasOtherD1 = resolveD1Binding(ctx.env, cfg) !== null;
      if (!req.isLocalDev || hasOtherD1) {
        return {
          ok: false,
          status: PROTOCOL.SERVICE_UNAVAILABLE,
          bodyBytes: encoder.encode(
            JSON.stringify({ error: `D1 binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })
          ),
        };
      }
      const syncRes = executeLocalSqlBatchSync([eff], req, ctx);
      if (!syncRes.ok) return syncRes;
      return { ok: true, result: syncRes.results[0] ?? "{}" };
    }
    await ensureD1Tables(d1, cfg);
    const sqlStr = String(eff.payload.sql || "").trim().replace(/;+\s*$/, "");
    const rawParams = Array.isArray(eff.payload.params) ? eff.payload.params : [];
    const bindParams = rawParams.map((p) =>
      p === null || typeof p === "string" || typeof p === "number"
        ? p
        : typeof p === "boolean"
          ? p
            ? 1
            : 0
          : JSON.stringify(p)
    );
    assertSqliteParamLimit(bindParams.length);
    if (op === "sql_query") {
      const out = await d1.prepare(sqlStr).bind(...bindParams).all();
      const rows = out.results || [];
      return { ok: true, result: JSON.stringify({ rows, count: rows.length }) };
    }
    const out = await d1.prepare(sqlStr).bind(...bindParams).run();
    const changes = Number((out.meta as { changes?: number } | undefined)?.changes ?? 0);
    return { ok: true, result: JSON.stringify({ ok: true, rowsWritten: changes }) };
  }

  const tbl = tablesByName.get(eff.binding);
  if (!tbl) {
    return {
      ok: false,
      status: PROTOCOL.FORBIDDEN,
      bodyBytes: encoder.encode(
        JSON.stringify({
          error: `Undeclared @drippy.table '${eff.binding}'`,
          code: PROTOCOL.ERRORS.CAP_TABLE_UNDECLARED,
        })
      ),
    };
  }
  const d1 = tbl.scope === "global" ? resolveD1Binding(ctx.env, cfg) : null;
  if (!d1) {
    if (tbl.scope === "global" && !req.isLocalDev) {
      return {
        ok: false,
        status: PROTOCOL.SERVICE_UNAVAILABLE,
        bodyBytes: encoder.encode(
          JSON.stringify({
            error: `D1 binding unavailable for global @drippy.table '${tbl.name}'`,
            code: "BINDING_UNAVAILABLE",
          })
        ),
      };
    }
    const syncRes = executeLocalSqlBatchSync([eff], req, ctx);
    if (!syncRes.ok) return syncRes;
    return { ok: true, result: syncRes.results[0] ?? "{}" };
  }
  await ensureD1Tables(d1, cfg);
  const stmt = buildTableStatement(tbl, eff.payload, req.resolvedShard);
  if (stmt.op === "insert" || stmt.op === "upsert") {
    const out = await d1.prepare(stmt.sql).bind(...stmt.params).run();
    if (isShardedUpsertSql(stmt.sql) && getD1Changes(out.meta) === 0) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        bodyBytes: shardMismatchUpsertBody(),
      };
    }
    return { ok: true, result: JSON.stringify(stmt.insertedRow) };
  }
  if (stmt.op === "get") {
    const out = await d1.prepare(stmt.sql).bind(...stmt.params).all();
    const row = out.results?.[0];
    return { ok: true, result: JSON.stringify({ found: Boolean(row), row: row ? hydrateRowFromSql(tbl, row) : null }) };
  }
  if (stmt.op === "select") {
    const out = await d1.prepare(stmt.sql).bind(...stmt.params).all();
    const hydrated = (out.results || []).map((r) => hydrateRowFromSql(tbl, r));
    return { ok: true, result: JSON.stringify({ rows: hydrated, count: hydrated.length }) };
  }
  if (stmt.op === "update") {
    const out = await d1.prepare(stmt.sql).bind(...stmt.params).run();
    const changes = Number((out.meta as { changes?: number } | undefined)?.changes ?? 0);
    if (changes === 0) {
      return { ok: true, result: JSON.stringify({ updated: false, row: null }) };
    }
    const getStmt = buildTableStatement(tbl, { op: "get", id: eff.payload.id }, req.resolvedShard);
    const after = await d1.prepare(getStmt.sql).bind(...getStmt.params).all();
    const afterRow = after.results?.[0];
    return {
      ok: true,
      result: JSON.stringify({ updated: true, row: afterRow ? hydrateRowFromSql(tbl, afterRow) : null }),
    };
  }
  const out = await d1.prepare(stmt.sql).bind(...stmt.params).run();
  const changes = Number((out.meta as { changes?: number } | undefined)?.changes ?? 0);
  return { ok: true, result: JSON.stringify({ deleted: changes > 0, id: stmt.targetId }) };
}

async function execGlobalD1BatchAsync(
  effects: readonly ParsedEffectItem[],
  req: ServiceDoRequest,
  ctx: ServiceSqlDriverContext
): Promise<SqlExecBatchResult | null> {
  const cfg = ctx.config;
  const tablesByName = new Map((cfg?.tables || []).map((t) => [t.name, t]));
  const defaultD1 = resolveD1Binding(ctx.env, cfg);
  const allGlobalD1Tables =
    defaultD1 !== null &&
    effects.length > 1 &&
    effects.every((e) => {
      if (e.domain !== 1) return false;
      const op = String(e.payload.op || "");
      const tbl = tablesByName.get(e.binding);
      return Boolean(
        tbl &&
          tbl.scope === "global" &&
          (op === "insert" || op === "upsert" || op === "update" || op === "delete" || op === "select" || op === "get")
      );
    });

  if (!allGlobalD1Tables || !defaultD1) {
    return null;
  }

  if (req.dryRun || Boolean(req.simulate)) {
    for (const eff of effects) {
      if (isMutatingSqlOp(String(eff.payload.op || ""))) {
        return {
          ok: false,
          status: PROTOCOL.FORBIDDEN,
          bodyBytes: encoder.encode(
            JSON.stringify({
              error: "Mutating D1 batch operation denied under read-only or simulate guard",
              code: PROTOCOL.ERRORS.CAP_DENIED,
            })
          ),
        };
      }
    }
  }

  try {
    await ensureD1Tables(defaultD1, cfg);
    const built = effects.map((eff) => {
      const tbl = tablesByName.get(eff.binding)!;
      return { eff, tbl, stmt: buildTableStatement(tbl, eff.payload, req.resolvedShard) };
    });
    const prepared = built.map((b) => defaultD1.prepare(b.stmt.sql).bind(...b.stmt.params));
    const batchOut = await defaultD1.batch(prepared);
    const results: string[] = [];
    for (let i = 0; i < built.length; i++) {
      const item = built[i]!;
      const { eff, tbl, stmt } = item;
      const res = batchOut[i] || {};
      const rows = Array.isArray(res.results) ? res.results : [];
      const firstRow = rows[0];
      const changes = getD1Changes(res.meta);
      if (stmt.op === "insert" || stmt.op === "upsert") {
        if (isShardedUpsertSql(stmt.sql) && changes === 0) {
          return {
            ok: false,
            status: PROTOCOL.FORBIDDEN,
            bodyBytes: shardMismatchUpsertBody(),
          };
        }
        results.push(JSON.stringify(stmt.insertedRow));
      } else if (stmt.op === "get") {
        results.push(
          JSON.stringify({ found: Boolean(firstRow), row: firstRow ? hydrateRowFromSql(tbl, firstRow) : null })
        );
      } else if (stmt.op === "select") {
        const hydrated = rows.map((r) => hydrateRowFromSql(tbl, r));
        results.push(JSON.stringify({ rows: hydrated, count: hydrated.length }));
      } else if (stmt.op === "update") {
        if (changes === 0) {
          results.push(JSON.stringify({ updated: false, row: null }));
        } else {
          const getStmt = buildTableStatement(tbl, { op: "get", id: eff.payload.id }, req.resolvedShard);
          const after = await defaultD1.prepare(getStmt.sql).bind(...getStmt.params).all();
          const afterRow = after.results?.[0];
          results.push(
            JSON.stringify({ updated: true, row: afterRow ? hydrateRowFromSql(tbl, afterRow) : null })
          );
        }
      } else {
        results.push(JSON.stringify({ deleted: changes > 0, id: stmt.targetId }));
      }
    }
    return { ok: true, results };
  } catch (err) {
    const e = err as { status?: number; code?: string; message?: string };
    return {
      ok: false,
      status: typeof e?.status === "number" ? e.status : PROTOCOL.CONFLICT,
      bodyBytes: encoder.encode(
        JSON.stringify({ error: e?.message || String(err), code: e?.code || "D1_BATCH_ERROR" })
      ),
    };
  }
}

export const defaultServiceSqlDriver: ServiceSqlDriver = {
  validateEffect: validateSqlEffect,
  planSqlPhase,
  execPlannedSync: executePlannedSqliteSync,
  execAsyncEffect: execSqlDomainAsync,
  execAsyncBatch: execGlobalD1BatchAsync,
  onRollback(sql: SqlStorage) {
    bootstrappedLocalSql.delete(sql);
  },
};
