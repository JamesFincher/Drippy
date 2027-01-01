/**
 * Tree-shakeable SQLite/D1 capability driver for `BwServiceDO` (domain 1: `cf.Db`).
 * Copied and registered ONLY for services declaring `@bloodworker.table`, `d1`/`sql`, or `hyperdrive` bindings.
 */
import { PROTOCOL, assertExhaustive, type SqlPlanPhase } from "./blood-abi.generated";
import {
  deriveTrustedTenantId,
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
const RUNTIME_DDL_FORBIDDEN_RE =
  /\b(DROP|ALTER|CREATE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX)\b/i;
// Reserve the entire bw_* / _bw_* namespace for internal runtime SQLite tables
// (bw_budgets, bw_idempotency, bw_used_nonces, bw_dev_vectors, bw_effect_journal,
// bw_outbox, bw_workflow_instances, bw_workflow_attempts, bw_workflow_reviews, etc.).
const INTERNAL_BW_TABLE_RE = /\b_?bw_[a-z0-9_]+\b/i;
const MAX_SQLITE_BOUND_PARAMS = PROTOCOL.MAX_SQLITE_BOUND_PARAMS;
const MAX_SQL_BATCH_STATEMENTS = 64;
const SQL_BATCH_SENTINEL = "__bw_sql_batch__";
const OUTBOX_ENQUEUE_SENTINEL = "__bw_outbox_enqueue__";
const OUTBOX_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

interface PlannedSqlBatchItem {
  sql: string;
  params: Array<string | number | null>;
  isQuery: boolean;
  requireChanges: boolean;
}

const bootstrappedLocalSql = new WeakMap<object, PrintedServiceConfig | null>();
const bootstrappedD1 = new WeakMap<object, Promise<void>>();

interface CompiledTableTenantRegex {
  readonly tbl: PrintedTableSpec;
  readonly isTenantOwned: boolean;
  readonly tblRe: RegExp;
  readonly shardKeyRe: RegExp | null;
}

const compiledTableTenantRegexCache = new WeakMap<readonly PrintedTableSpec[], CompiledTableTenantRegex[]>();

function getCompiledTableTenantRegexes(tables: readonly PrintedTableSpec[]): CompiledTableTenantRegex[] {
  let cached = compiledTableTenantRegexCache.get(tables);
  if (cached) return cached;
  cached = [];
  for (const tbl of tables) {
    if (!SQL_IDENT_SAFE_RE.test(tbl.name)) continue;
    const isTenantOwned = tbl.owner === "tenant";
    const isSharded = tbl.scope === "shard" && Boolean(tbl.shardKey);
    if (!isTenantOwned && !isSharded) continue;
    cached.push({
      tbl,
      isTenantOwned,
      tblRe: new RegExp(`\\b${tbl.name}\\b`, "i"),
      shardKeyRe:
        tbl.shardKey && SQL_IDENT_SAFE_RE.test(tbl.shardKey)
          ? new RegExp(`\\b${tbl.shardKey}\\b`, "i")
          : null,
    });
  }
  compiledTableTenantRegexCache.set(tables, cached);
  return cached;
}

function skipSqlWhitespace(sql: string, pos: number): number {
  while (pos < sql.length && /\s/.test(sql[pos]!)) pos++;
  return pos;
}

function findMatchingParen(sql: string, openIdx: number): number {
  let depth = 0;
  let i = openIdx;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) i += 2;
          else {
            i++;
            break;
          }
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === "[") {
      i++;
      while (i < sql.length && sql[i] !== "]") i++;
      if (i < sql.length) i++;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function splitWithCteQuery(strippedSql: string): {
  isWith: boolean;
  valid: boolean;
  ctes: Array<{ name: string; body: string }>;
  mainQuery: string;
} {
  const headMatch = /^WITH(?:\s+RECURSIVE)?\s+/i.exec(strippedSql);
  if (!headMatch) {
    return { isWith: false, valid: true, ctes: [], mainQuery: strippedSql };
  }
  let pos = headMatch[0].length;
  const ctes: Array<{ name: string; body: string }> = [];
  while (pos < strippedSql.length) {
    pos = skipSqlWhitespace(strippedSql, pos);
    const nameMatch = /^([a-zA-Z_][a-zA-Z0-9_]*|"(?:[^"]|"")+"|\[[^\]]+\]|`(?:[^`]|``)+`)/.exec(strippedSql.slice(pos));
    if (!nameMatch) {
      return { isWith: true, valid: false, ctes, mainQuery: "" };
    }
    const name = nameMatch[1]!;
    pos += name.length;
    pos = skipSqlWhitespace(strippedSql, pos);
    if (strippedSql[pos] === "(") {
      const colClose = findMatchingParen(strippedSql, pos);
      if (colClose < 0) return { isWith: true, valid: false, ctes, mainQuery: "" };
      pos = skipSqlWhitespace(strippedSql, colClose + 1);
    }
    const asMatch = /^AS\b/i.exec(strippedSql.slice(pos));
    if (!asMatch) {
      return { isWith: true, valid: false, ctes, mainQuery: "" };
    }
    pos = skipSqlWhitespace(strippedSql, pos + asMatch[0].length);
    const matMatch = /^(?:NOT\s+)?MATERIALIZED\b/i.exec(strippedSql.slice(pos));
    if (matMatch) {
      pos = skipSqlWhitespace(strippedSql, pos + matMatch[0].length);
    }
    if (strippedSql[pos] !== "(") {
      return { isWith: true, valid: false, ctes, mainQuery: "" };
    }
    const bodyClose = findMatchingParen(strippedSql, pos);
    if (bodyClose < 0) {
      return { isWith: true, valid: false, ctes, mainQuery: "" };
    }
    const body = strippedSql.slice(pos + 1, bodyClose).trim();
    ctes.push({ name, body });
    pos = skipSqlWhitespace(strippedSql, bodyClose + 1);
    if (strippedSql[pos] === ",") {
      pos++;
      continue;
    }
    break;
  }
  const mainQuery = strippedSql.slice(pos).trim();
  return { isWith: true, valid: mainQuery.length > 0, ctes, mainQuery };
}

function splitCompoundSelectArms(strippedSql: string): string[] {
  const arms: string[] = [];
  let depth = 0;
  let armStart = 0;
  let i = 0;
  while (i < strippedSql.length) {
    const ch = strippedSql[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i++;
      while (i < strippedSql.length) {
        if (strippedSql[i] === ch) {
          if (strippedSql[i + 1] === ch) i += 2;
          else {
            i++;
            break;
          }
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === "[") {
      i++;
      while (i < strippedSql.length && strippedSql[i] !== "]") i++;
      if (i < strippedSql.length) i++;
      continue;
    }
    if (ch === "(") {
      depth++;
      i++;
      continue;
    }
    if (ch === ")") {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (depth === 0 && /[A-Za-z_]/.test(ch)) {
      const start = i;
      while (i < strippedSql.length && /[A-Za-z0-9_]/.test(strippedSql[i]!)) i++;
      const kw = strippedSql.slice(start, i).toLowerCase();
      if (kw === "union" || kw === "except" || kw === "intersect") {
        const piece = strippedSql.slice(armStart, start).trim();
        if (piece) arms.push(piece);
        let nextPos = skipSqlWhitespace(strippedSql, i);
        if (kw === "union" && /^ALL\b/i.test(strippedSql.slice(nextPos))) {
          nextPos = skipSqlWhitespace(strippedSql, nextPos + 3);
        }
        armStart = nextPos;
        i = nextPos;
        continue;
      }
      continue;
    }
    i++;
  }
  const tail = strippedSql.slice(armStart).trim();
  if (tail) arms.push(tail);
  return arms.length > 0 ? arms : [strippedSql.trim()];
}

function checkStatementTenantFilter(
  segmentSql: string,
  tbl: PrintedTableSpec,
  tblRe: RegExp,
  shardKeyRe: RegExp,
  bindsTenant: boolean,
  isCteBody: boolean
): { ok: true } | { ok: false; status: number; code: string; error: string } {
  const trimmed = segmentSql.trim();
  const split = splitWithCteQuery(trimmed);
  if (split.isWith) {
    if (!split.valid) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        code: PROTOCOL.ERRORS.TENANT_OWNERSHIP_VIOLATION,
        error: `Malformed WITH CTE query referencing tenant table '${tbl.name}' rejected`,
      };
    }
    for (const cte of split.ctes) {
      if (tblRe.test(cte.body)) {
        const cteCheck = checkStatementTenantFilter(cte.body, tbl, tblRe, shardKeyRe, bindsTenant, true);
        if (!cteCheck.ok) return cteCheck;
      }
    }
    if (tblRe.test(split.mainQuery)) {
      return checkStatementTenantFilter(split.mainQuery, tbl, tblRe, shardKeyRe, bindsTenant, false);
    }
    return { ok: true };
  }

  const compoundArms = splitCompoundSelectArms(trimmed);
  if (compoundArms.length > 1) {
    for (const arm of compoundArms) {
      if (tblRe.test(arm)) {
        const armCheck = checkStatementTenantFilter(arm, tbl, tblRe, shardKeyRe, bindsTenant, isCteBody);
        if (!armCheck.ok) return armCheck;
      }
    }
    return { ok: true };
  }

  if (/^(SELECT|UPDATE|DELETE)\b/i.test(trimmed)) {
    const whereMatch = /\bWHERE\b([\s\S]*)$/i.exec(trimmed);
    const whereTail = whereMatch?.[1] ?? "";
    if (!whereMatch || !shardKeyRe.test(whereTail) || !bindsTenant) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        code: PROTOCOL.ERRORS.TENANT_OWNERSHIP_VIOLATION,
        error: isCteBody
          ? `CTE referencing tenant table '${tbl.name}' must filter by '${tbl.shardKey}' for trusted tenant`
          : `SQL query on tenant table '${tbl.name}' must filter by '${tbl.shardKey}' for trusted tenant`,
      };
    }
    return { ok: true };
  }

  if (/^(INSERT|REPLACE)\b/i.test(trimmed)) {
    if (!bindsTenant) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        code: PROTOCOL.ERRORS.TENANT_OWNERSHIP_VIOLATION,
        error: `SQL insert on tenant table '${tbl.name}' must bind trusted tenant for '${tbl.shardKey}'`,
      };
    }
    return { ok: true };
  }

  // Fail closed on unrecognized statement forms (e.g., VALUES ((SELECT ... FROM tbl))) referencing a tenant table
  return {
    ok: false,
    status: PROTOCOL.FORBIDDEN,
    code: PROTOCOL.ERRORS.TENANT_OWNERSHIP_VIOLATION,
    error: `Unsupported SQL statement form referencing tenant table '${tbl.name}' rejected`,
  };
}

function isMutatingSqlOp(op: string): boolean {
  return (
    op === "insert" ||
    op === "upsert" ||
    op === "update" ||
    op === "delete" ||
    op === "sql_exec" ||
    op === "outbox_enqueue"
  );
}

function resolveTrustedTenantForSql(req: ServiceDoRequest): string | null {
  const fromRpc = req.rpcContext?.tenantId?.trim() || req.rpcTenantId?.trim();
  if (fromRpc && fromRpc !== "global" && fromRpc !== "*") return fromRpc;
  if (req.resolvedShard && req.resolvedShard.trim() && req.resolvedShard.trim() !== "global" && req.resolvedShard.trim() !== "*") {
    return req.resolvedShard.trim();
  }
  if (req.orgId && req.orgId.trim() && req.orgId.trim() !== "global" && req.orgId.trim() !== "*") {
    return req.orgId.trim();
  }
  if (req.authShards && req.authShards.length === 1 && req.authShards[0]) {
    const only = req.authShards[0].trim();
    if (only && only !== "global" && only !== "*") return only;
  }
  return null;
}

const routeAuthMapCache = new WeakMap<
  NonNullable<PrintedServiceConfig["routeAuth"]>,
  Map<number, NonNullable<PrintedServiceConfig["routeAuth"]>[number]>
>();

function getRouteAuthEntry(
  cfg: PrintedServiceConfig | null | undefined,
  routeIndex: number | undefined
): NonNullable<PrintedServiceConfig["routeAuth"]>[number] | undefined {
  if (typeof routeIndex !== "number" || !cfg?.routeAuth) return undefined;
  let map = routeAuthMapCache.get(cfg.routeAuth);
  if (!map) {
    map = new Map();
    for (const ra of cfg.routeAuth) {
      if (typeof ra.routeIndex === "number") map.set(ra.routeIndex, ra);
    }
    routeAuthMapCache.set(cfg.routeAuth, map);
  }
  return map.get(routeIndex);
}

function isSqlBatchMutatingEffect(eff: ParsedEffectItem): boolean {
  const stmts = eff.payload.statements;
  if (!Array.isArray(stmts)) return false;
  for (const item of stmts) {
    if (!item || typeof item !== "object") continue;
    const rawSql = String((item as Record<string, unknown>).sql ?? "").trim().replace(/;+\s*$/, "");
    if (!rawSql) continue;
    if (!validateRawSqlSyntax(rawSql, true).ok) return true;
  }
  return false;
}

function checkUngroundedExternalMutationForSql(
  step: number,
  effects: readonly ParsedEffectItem[],
  req: ServiceDoRequest,
  cfg: PrintedServiceConfig | null | undefined,
  hasPriorLocalWrite: boolean
): { kind: "deny"; status: number; code: string; errorBodyJson: string } | null {
  if (cfg?.profile !== "verified" || req.dryRun || Boolean(req.simulate) || step !== 0) {
    return null;
  }
  if (getRouteAuthEntry(cfg, req.routeIndex)?.ungroundedOk) {
    return null;
  }
  let sawLocalWrite = Boolean(hasPriorLocalWrite);
  for (const eff of effects) {
    if (eff.domain === 1) {
      const op = String(eff.payload.op || "");
      if (eff.opcode === 10 || op === "sql_batch") {
        if (isSqlBatchMutatingEffect(eff)) sawLocalWrite = true;
      } else if (eff.opcode === 11 || op === "outbox_enqueue" || isMutatingSqlOp(op)) {
        sawLocalWrite = true;
      }
    } else if (
      (((eff.domain === 6 || eff.domain === 9) && eff.opcode === 2) ||
        (eff.domain === 11 && (eff.opcode === 1 || eff.opcode === 3 || eff.opcode === 4))) &&
      !sawLocalWrite
    ) {
      const kind =
        eff.domain === 6 ? "Queue send" : eff.domain === 9 ? "Mutating service RPC" : "Workflow mutation";
      return {
        kind: "deny",
        status: PROTOCOL.FORBIDDEN,
        code: PROTOCOL.ERRORS.TRAMPOLINE_UNGROUNDED_MUTATION,
        errorBodyJson: JSON.stringify({
          error: `${kind} at step 0 requires a preceding local domain-1 write step or @bloodworker.ungrounded_ok`,
          code: PROTOCOL.ERRORS.TRAMPOLINE_UNGROUNDED_MUTATION,
        }),
      };
    }
  }
  return null;
}

const QUOTED_IDENT_SPOOF_KEYWORDS = new Set([
  "select",
  "with",
  "from",
  "where",
  "join",
  "into",
  "as",
  "on",
  "using",
  "insert",
  "update",
  "delete",
  "replace",
  "drop",
  "alter",
  "create",
  "pragma",
  "attach",
  "detach",
  "vacuum",
  "reindex",
  "table",
  "materialized",
]);

function sanitizeQuotedIdentForStripped(rawInner: string): string {
  const lower = rawInner.toLowerCase();
  if (QUOTED_IDENT_SPOOF_KEYWORDS.has(lower)) return '"__ident__"';
  const safe = rawInner.replace(/[^A-Za-z0-9_]/g, "_");
  return `"${safe || "_"}"`;
}

function stripSqlStringLiterals(sql: string): string {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'") {
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") i += 2;
          else {
            i++;
            break;
          }
        } else {
          i++;
        }
      }
      out += "''";
      continue;
    }
    if (ch === '"' || ch === "`") {
      const qch = ch;
      i++;
      let inner = "";
      while (i < sql.length) {
        if (sql[i] === qch) {
          if (sql[i + 1] === qch) {
            inner += qch;
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          inner += sql[i]!;
          i++;
        }
      }
      out += sanitizeQuotedIdentForStripped(inner);
      continue;
    }
    if (ch === "[") {
      i++;
      let inner = "";
      while (i < sql.length && sql[i] !== "]") {
        inner += sql[i]!;
        i++;
      }
      if (i < sql.length) i++;
      out += sanitizeQuotedIdentForStripped(inner);
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function countSqlPlaceholders(sql: string): number {
  const stripped = stripSqlStringLiterals(sql);
  let count = 0;
  for (let i = 0; i < stripped.length; i++) {
    if (stripped[i] === "?") count++;
  }
  return count;
}

function coerceRawSqlParams(raw: unknown): Array<string | number | null> {
  const rawParams = Array.isArray(raw) ? raw : [];
  return rawParams.map((p) =>
    p === null || typeof p === "string" || typeof p === "number"
      ? p
      : typeof p === "boolean"
        ? p
          ? 1
          : 0
        : JSON.stringify(p)
  );
}

const FROM_CLAUSE_END_KEYWORDS = new Set([
  "where",
  "group",
  "having",
  "order",
  "limit",
  "union",
  "except",
  "intersect",
  "set",
  "values",
  "select",
  "returning",
]);
const UPDATE_CONFLICT_KEYWORDS = new Set(["rollback", "abort", "replace", "fail", "ignore"]);
const TABLE_PREFIX_KEYWORDS = new Set(["if", "not", "exists"]);

function scanRawSqlSecurity(
  sqlStr: string
): { ok: true } | { ok: false; status: number; code: string; error: string } {
  let expectTableIdent = false;
  let afterUpdate = false;
  let afterUpdateOr = false;
  let afterTable = false;
  let fromDepthMask = 0n;
  let parenDepth = 0;
  let i = 0;
  while (i < sqlStr.length) {
    const ch = sqlStr[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "'") {
      if (expectTableIdent) {
        return {
          ok: false,
          status: PROTOCOL.FORBIDDEN,
          code: "CAP_TABLE_FORBIDDEN",
          error: "Single-quoted SQLite table identifiers are forbidden",
        };
      }
      afterUpdate = false;
      afterUpdateOr = false;
      afterTable = false;
      i++;
      let closed = false;
      while (i < sqlStr.length) {
        if (sqlStr[i] === "'") {
          if (sqlStr[i + 1] === "'") {
            i += 2;
          } else {
            i++;
            closed = true;
            break;
          }
        } else {
          i++;
        }
      }
      if (!closed) {
        return {
          ok: false,
          status: PROTOCOL.BAD_REQUEST,
          code: "SQL_INVALID",
          error: "Unterminated string literal in SQL",
        };
      }
      continue;
    }
    if (ch === '"' || ch === "`") {
      const qch = ch;
      i++;
      let inner = "";
      let closed = false;
      while (i < sqlStr.length) {
        if (sqlStr[i] === qch) {
          if (sqlStr[i + 1] === qch) {
            inner += qch;
            i += 2;
          } else {
            i++;
            closed = true;
            break;
          }
        } else {
          inner += sqlStr[i]!;
          i++;
        }
      }
      if (!closed) {
        return {
          ok: false,
          status: PROTOCOL.BAD_REQUEST,
          code: "SQL_INVALID",
          error: "Unterminated quoted identifier in SQL",
        };
      }
      if (/^_?bw_/i.test(inner)) {
        return {
          ok: false,
          status: PROTOCOL.FORBIDDEN,
          code: "CAP_TABLE_FORBIDDEN",
          error: "Access to internal BloodWorker system tables is forbidden",
        };
      }
      expectTableIdent = false;
      afterUpdate = false;
      afterUpdateOr = false;
      afterTable = false;
      continue;
    }
    if (ch === "[") {
      i++;
      let inner = "";
      let closed = false;
      while (i < sqlStr.length) {
        if (sqlStr[i] === "]") {
          i++;
          closed = true;
          break;
        }
        inner += sqlStr[i]!;
        i++;
      }
      if (!closed) {
        return {
          ok: false,
          status: PROTOCOL.BAD_REQUEST,
          code: "SQL_INVALID",
          error: "Unterminated bracketed identifier in SQL",
        };
      }
      if (/^_?bw_/i.test(inner)) {
        return {
          ok: false,
          status: PROTOCOL.FORBIDDEN,
          code: "CAP_TABLE_FORBIDDEN",
          error: "Access to internal BloodWorker system tables is forbidden",
        };
      }
      expectTableIdent = false;
      afterUpdate = false;
      afterUpdateOr = false;
      afterTable = false;
      continue;
    }
    if (ch === "(") {
      const wasExpecting = expectTableIdent;
      parenDepth++;
      if (parenDepth >= 64) {
        return {
          ok: false,
          status: PROTOCOL.BAD_REQUEST,
          code: "SQL_INVALID",
          error: "SQL parenthesis nesting exceeds limit of 63",
        };
      }
      if (wasExpecting) {
        expectTableIdent = true;
        fromDepthMask |= 1n << BigInt(parenDepth);
      } else {
        expectTableIdent = false;
      }
      afterUpdate = false;
      afterUpdateOr = false;
      afterTable = false;
      i++;
      continue;
    }
    if (ch === ")") {
      fromDepthMask &= ~(1n << BigInt(parenDepth));
      if (parenDepth > 0) parenDepth--;
      expectTableIdent = false;
      afterUpdate = false;
      afterUpdateOr = false;
      afterTable = false;
      i++;
      continue;
    }
    if (ch === ",") {
      expectTableIdent = ((fromDepthMask >> BigInt(parenDepth)) & 1n) !== 0n;
      afterUpdate = false;
      afterUpdateOr = false;
      afterTable = false;
      i++;
      continue;
    }
    if (ch === ".") {
      expectTableIdent = true;
      afterUpdate = false;
      afterUpdateOr = false;
      afterTable = false;
      i++;
      continue;
    }
    if (/[A-Za-z0-9_]/.test(ch)) {
      const start = i;
      while (i < sqlStr.length && /[A-Za-z0-9_]/.test(sqlStr[i]!)) i++;
      const kw = sqlStr.slice(start, i).toLowerCase();
      if (kw === "from") {
        fromDepthMask |= 1n << BigInt(parenDepth);
        expectTableIdent = true;
        afterUpdate = false;
        afterUpdateOr = false;
        afterTable = false;
      } else if (kw === "join" || kw === "into") {
        expectTableIdent = true;
        afterUpdate = false;
        afterUpdateOr = false;
        afterTable = false;
      } else if (kw === "update") {
        expectTableIdent = true;
        afterUpdate = true;
        afterUpdateOr = false;
        afterTable = false;
      } else if (afterUpdate && kw === "or") {
        expectTableIdent = true;
        afterUpdate = false;
        afterUpdateOr = true;
        afterTable = false;
      } else if (afterUpdateOr && UPDATE_CONFLICT_KEYWORDS.has(kw)) {
        expectTableIdent = true;
        afterUpdate = false;
        afterUpdateOr = false;
        afterTable = false;
      } else if (kw === "table") {
        expectTableIdent = true;
        afterUpdate = false;
        afterUpdateOr = false;
        afterTable = true;
      } else if (afterTable && TABLE_PREFIX_KEYWORDS.has(kw)) {
        expectTableIdent = true;
        afterUpdate = false;
        afterUpdateOr = false;
      } else {
        if (FROM_CLAUSE_END_KEYWORDS.has(kw)) {
          fromDepthMask &= ~(1n << BigInt(parenDepth));
        }
        expectTableIdent = false;
        afterUpdate = false;
        afterUpdateOr = false;
        afterTable = false;
      }
      continue;
    }
    i++;
  }
  return { ok: true };
}

function validateRawSqlSyntax(
  rawSql: string,
  readOnly: boolean
): { ok: true; sql: string; isQuery: boolean } | { ok: false; status: number; code: string; error: string } {
  const sqlStr = rawSql.trim().replace(/;+\s*$/, "");
  if (!sqlStr || sqlStr.includes(";") || sqlStr.includes("\0") || sqlStr.includes("--") || sqlStr.includes("/*")) {
    return {
      ok: false,
      status: PROTOCOL.BAD_REQUEST,
      code: "SQL_INVALID",
      error: "Empty, commented, or multi-statement SQL rejected",
    };
  }
  const sec = scanRawSqlSecurity(sqlStr);
  if (!sec.ok) {
    return sec;
  }
  const stripped = stripSqlStringLiterals(sqlStr);
  if (INTERNAL_BW_TABLE_RE.test(stripped)) {
    return {
      ok: false,
      status: PROTOCOL.FORBIDDEN,
      code: "CAP_TABLE_FORBIDDEN",
      error: "Access to internal BloodWorker system tables is forbidden",
    };
  }
  if (!readOnly && RUNTIME_DDL_FORBIDDEN_RE.test(stripped)) {
    return {
      ok: false,
      status: PROTOCOL.FORBIDDEN,
      code: "SQL_DDL_FORBIDDEN",
      error: "Runtime DDL/PRAGMA/ATTACH statements are forbidden in raw SQL",
    };
  }
  if (countSqlPlaceholders(sqlStr) > MAX_SQLITE_BOUND_PARAMS) {
    return {
      ok: false,
      status: PROTOCOL.VALIDATION_ERROR,
      code: PROTOCOL.ERRORS.SQL_PARAM_LIMIT_EXCEEDED,
      error: `SQLite query placeholder count exceeds Cloudflare limit of ${MAX_SQLITE_BOUND_PARAMS}`,
    };
  }
  const isQuery = /^(SELECT|WITH)\b/i.test(stripped) && !READ_ONLY_SQL_FORBIDDEN_RE.test(stripped);
  if (readOnly && !isQuery) {
    return {
      ok: false,
      status: PROTOCOL.FORBIDDEN,
      code: PROTOCOL.ERRORS.SQL_READ_ONLY_VIOLATION,
      error: "sql_query only permits read-only SELECT/WITH statements",
    };
  }
  return { ok: true, sql: sqlStr, isQuery };
}

function validateRawSqlTenantScope(
  sqlStr: string,
  params: ReadonlyArray<string | number | null>,
  req: ServiceDoRequest,
  cfg: PrintedServiceConfig | null
): { ok: true } | { ok: false; status: number; code: string; error: string } {
  const tables = cfg?.tables;
  if (!tables || tables.length === 0) return { ok: true };
  const compiled = getCompiledTableTenantRegexes(tables);
  if (compiled.length === 0) return { ok: true };
  const stripped = stripSqlStringLiterals(sqlStr);
  for (const entry of compiled) {
    if (!entry.tblRe.test(stripped)) continue;
    const { tbl, isTenantOwned, tblRe, shardKeyRe } = entry;

    const trustedTenant = resolveTrustedTenantForSql(req);
    if (isTenantOwned && trustedTenant === null) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        code: PROTOCOL.ERRORS.TENANT_OWNERSHIP_VIOLATION,
        error: `Tenant-owned table '${tbl.name}' requires trusted tenant context`,
      };
    }
    if (shardKeyRe && trustedTenant !== null) {
      const bindsTenant = params.some((p) => p !== null && String(p) === trustedTenant);
      const check = checkStatementTenantFilter(stripped, tbl, tblRe, shardKeyRe, bindsTenant, false);
      if (!check.ok) return check;
    }
  }
  return { ok: true };
}

function parseAndValidateSqlBatch(
  eff: ParsedEffectItem,
  req: ServiceDoRequest,
  cfg: PrintedServiceConfig | null
):
  | { ok: true; items: PlannedSqlBatchItem[]; anyMutating: boolean; maxParamCount: number }
  | { ok: false; status: number; code: string; error: string } {
  const rawStmts = eff.payload.statements;
  if (!Array.isArray(rawStmts) || rawStmts.length === 0 || rawStmts.length > MAX_SQL_BATCH_STATEMENTS) {
    return {
      ok: false,
      status: PROTOCOL.BAD_REQUEST,
      code: "SQL_INVALID",
      error: `sql_batch requires 'statements' array of length 1..${MAX_SQL_BATCH_STATEMENTS}`,
    };
  }
  const items: PlannedSqlBatchItem[] = [];
  let anyMutating = false;
  let maxParamCount = 0;
  for (let i = 0; i < rawStmts.length; i++) {
    const rawItem = rawStmts[i];
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
      return {
        ok: false,
        status: PROTOCOL.BAD_REQUEST,
        code: "SQL_INVALID",
        error: `sql_batch statements[${i}] must be an object`,
      };
    }
    const itemObj = rawItem as Record<string, unknown>;
    const rawSql = typeof itemObj.sql === "string" ? itemObj.sql : "";
    const syntax = validateRawSqlSyntax(rawSql, false);
    if (!syntax.ok) return syntax;
    if (!syntax.isQuery) {
      anyMutating = true;
      if (req.dryRun || Boolean(req.simulate) || req.scope < 1) {
        return {
          ok: false,
          status: PROTOCOL.FORBIDDEN,
          code: PROTOCOL.ERRORS.CAP_DENIED,
          error: "Mutating sql_batch statement denied under read-only or simulate guard",
        };
      }
    }
    if (itemObj.params !== undefined && !Array.isArray(itemObj.params)) {
      return {
        ok: false,
        status: PROTOCOL.BAD_REQUEST,
        code: "SQL_INVALID",
        error: `sql_batch statements[${i}].params must be an array`,
      };
    }
    const params = coerceRawSqlParams(itemObj.params);
    if (params.length > MAX_SQLITE_BOUND_PARAMS) {
      return {
        ok: false,
        status: PROTOCOL.VALIDATION_ERROR,
        code: PROTOCOL.ERRORS.SQL_PARAM_LIMIT_EXCEEDED,
        error: `SQLite query bound parameter count (${params.length}) exceeds Cloudflare limit of ${MAX_SQLITE_BOUND_PARAMS}`,
      };
    }
    if (params.length > maxParamCount) maxParamCount = params.length;
    const tenantCheck = validateRawSqlTenantScope(syntax.sql, params, req, cfg);
    if (!tenantCheck.ok) return tenantCheck;
    const requireChanges = itemObj.require_changes === true || itemObj.requireChanges === true;
    items.push({
      sql: syntax.sql,
      params,
      isQuery: syntax.isQuery,
      requireChanges,
    });
  }
  return { ok: true, items, anyMutating, maxParamCount };
}

function parseAndValidateOutboxEnqueue(
  eff: ParsedEffectItem,
  req: ServiceDoRequest
):
  | { ok: true; eventName: string; payloadJson: string; explicitId: string }
  | { ok: false; status: number; code: string; error: string } {
  if (req.dryRun || Boolean(req.simulate) || req.scope < 1) {
    return {
      ok: false,
      status: PROTOCOL.FORBIDDEN,
      code: PROTOCOL.ERRORS.CAP_DENIED,
      error: "outbox_enqueue denied under read-only, dry_run, or simulate guard",
    };
  }
  const eventName = typeof eff.payload.event_name === "string" ? eff.payload.event_name.trim() : "";
  if (!eventName || eventName.length > 128 || /[\x00-\x1f]/.test(eventName)) {
    return {
      ok: false,
      status: PROTOCOL.BAD_REQUEST,
      code: "OUTBOX_EVENT_INVALID",
      error: "outbox_enqueue requires a valid event_name (1..128 chars)",
    };
  }
  let explicitId = "";
  if (typeof eff.payload.id === "string" && eff.payload.id.trim()) {
    const candidate = eff.payload.id.trim();
    if (!OUTBOX_ID_RE.test(candidate)) {
      return {
        ok: false,
        status: PROTOCOL.BAD_REQUEST,
        code: "OUTBOX_ID_INVALID",
        error: "Invalid outbox row id format",
      };
    }
    explicitId = candidate;
  }
  let payloadJson = "{}";
  if (eff.payload.payload !== undefined) {
    if (typeof eff.payload.payload === "string") {
      try {
        JSON.parse(eff.payload.payload);
        payloadJson = eff.payload.payload;
      } catch {
        payloadJson = JSON.stringify(eff.payload.payload);
      }
    } else {
      payloadJson = JSON.stringify(eff.payload.payload);
    }
  }
  return { ok: true, eventName, payloadJson, explicitId };
}

function isShardedUpsertSql(sql: string): boolean {
  return /\bON\s+CONFLICT\s*\([^)]+\)\s+DO\s+(?:UPDATE\s+SET[\s\S]+\bWHERE\b|NOTHING)\b/i.test(sql);
}

function getD1MutationCounts(meta: Record<string, unknown> | undefined): {
  rowsAffected: number;
  rowsWritten: number;
} {
  if (!meta) return { rowsAffected: 0, rowsWritten: 0 };
  const hasChanges = typeof meta.changes === "number" && Number.isFinite(meta.changes);
  const hasWritten = typeof meta.rows_written === "number" && Number.isFinite(meta.rows_written);
  const rowsAffected = hasChanges ? (meta.changes as number) : hasWritten ? (meta.rows_written as number) : Number(meta.changes ?? meta.rows_written ?? 0);
  const rowsWritten = hasWritten ? (meta.rows_written as number) : rowsAffected;
  return {
    rowsAffected: Number.isFinite(rowsAffected) ? rowsAffected : 0,
    rowsWritten: Number.isFinite(rowsWritten) ? rowsWritten : 0,
  };
}

function getD1Changes(meta: Record<string, unknown> | undefined): number {
  return getD1MutationCounts(meta).rowsAffected;
}

/**
 * Separates true logical `rowsAffected` (`SELECT changes() AS n` on the same
 * synchronous DO SQLite connection) from Cloudflare's billing counter `rowsWritten`
 * (which includes secondary index writes). Falls back to `cursor.changes` /
 * `cursor.rowsWritten` only when a mock shim lacks `SELECT changes()`.
 */
function measureSyncMutation(
  sql: SqlStorage,
  cursor: { rowsWritten?: number; changes?: number },
  fallbackDefault = 0
): { rowsAffected: number; rowsWritten: number } {
  const rawWritten =
    typeof cursor.rowsWritten === "number"
      ? cursor.rowsWritten
      : Number(cursor.changes ?? fallbackDefault);
  const rowsWritten = Number.isFinite(rawWritten) ? rawWritten : fallbackDefault;

  let rowsAffected: number | null = null;
  try {
    const chRows = sql.exec("SELECT changes() AS n").toArray() as Array<Record<string, unknown>>;
    const chVal = chRows[0]?.n;
    if (typeof chVal === "number" && Number.isFinite(chVal)) {
      rowsAffected = chVal;
    } else if (typeof chVal === "string" && chVal.trim() !== "" && Number.isFinite(Number(chVal))) {
      rowsAffected = Number(chVal);
    }
  } catch {
    rowsAffected = null;
  }

  if (rowsAffected === null) {
    const rawChanges =
      typeof cursor.changes === "number" && Number.isFinite(cursor.changes)
        ? cursor.changes
        : rowsWritten;
    rowsAffected = Number.isFinite(rawChanges) ? rawChanges : fallbackDefault;
  }

  return { rowsAffected, rowsWritten };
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
  const sqls = indexedCols.map(
    (colName) => `CREATE INDEX IF NOT EXISTS idx_${tbl.name}_${colName} ON ${tbl.name}(${colName})`
  );
  if (Array.isArray(tbl.unique)) {
    const colSet = new Set(tbl.columns.map((c) => c.name));
    for (let uIdx = 0; uIdx < tbl.unique.length; uIdx++) {
      const tuple = tbl.unique[uIdx];
      if (!Array.isArray(tuple) || tuple.length === 0) continue;
      if (tuple.every((c) => typeof c === "string" && SQL_IDENT_SAFE_RE.test(c) && colSet.has(c))) {
        sqls.push(
          `CREATE UNIQUE INDEX IF NOT EXISTS uidx_${tbl.name}_${uIdx}_${tuple.join("_")} ON ${tbl.name}(${tuple.join(", ")})`
        );
      }
    }
  }
  return sqls;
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
  ctx.sql.exec(`
    CREATE TABLE IF NOT EXISTS bw_outbox (
      id TEXT PRIMARY KEY,
      operation_id TEXT NOT NULL,
      trace_id TEXT NOT NULL,
      tenant_id TEXT NOT NULL,
      event_name TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER
    )
  `);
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
        throw Object.assign(new Error(`Unknown column '${k}' on @bloodworker.table '${tbl.name}'`), {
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
        throw Object.assign(new Error(`Unknown filter column '${k}' on @bloodworker.table '${tbl.name}'`), {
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
        throw Object.assign(new Error(`Unknown update column '${k}' on @bloodworker.table '${tbl.name}'`), {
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
      throw Object.assign(new Error(`Empty update patch for @bloodworker.table '${tbl.name}'`), {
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

  if (eff.opcode === 10 || op === "sql_batch") {
    const isD1 =
      bindingsByName.get(eff.binding)?.kind === "d1" ||
      (eff.binding === "DB" && (cfg?.tables || []).some((t) => t.scope === "global"));
    const isLocalSql =
      eff.binding === "LOCAL_SQL" &&
      ((cfg?.tables || []).length > 0 || bindingsByName.get("LOCAL_SQL")?.kind === "sqlite");
    if (!isD1 && !isLocalSql) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        bodyBytes: encoder.encode(
          JSON.stringify({ error: `Undeclared SQL/D1 binding '${eff.binding}'`, code: "CAP_BINDING_DENIED" })
        ),
      };
    }
    const batchCheck = parseAndValidateSqlBatch(eff, req, cfg);
    if (!batchCheck.ok) {
      return {
        ok: false,
        status: batchCheck.status,
        bodyBytes: encoder.encode(JSON.stringify({ error: batchCheck.error, code: batchCheck.code })),
      };
    }
    if (isD1 && eff.binding !== "LOCAL_SQL") {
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

  if (eff.opcode === 11 || op === "outbox_enqueue") {
    const outboxCheck = parseAndValidateOutboxEnqueue(eff, req);
    if (!outboxCheck.ok) {
      return {
        ok: false,
        status: outboxCheck.status,
        bodyBytes: encoder.encode(JSON.stringify({ error: outboxCheck.error, code: outboxCheck.code })),
      };
    }
    return { ok: true, requiresAsync: false };
  }

  if (op === "insert" || op === "upsert" || op === "select" || op === "get" || op === "update" || op === "delete") {
    const tbl = tablesByName.get(eff.binding);
    if (!tbl) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        bodyBytes: encoder.encode(
          JSON.stringify({ error: `Undeclared @bloodworker.table '${eff.binding}'`, code: "CAP_TABLE_UNDECLARED" })
        ),
      };
    }
    if (tbl.owner === "tenant" && resolveTrustedTenantForSql(req) === null) {
      return {
        ok: false,
        status: PROTOCOL.FORBIDDEN,
        bodyBytes: encoder.encode(
          JSON.stringify({
            error: `Tenant-owned @bloodworker.table '${tbl.name}' requires trusted tenant context`,
            code: PROTOCOL.ERRORS.TENANT_OWNERSHIP_VIOLATION,
          })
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
              error: `D1 binding unavailable for global @bloodworker.table '${tbl.name}'`,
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
    const rawSql = typeof eff.payload.sql === "string" ? eff.payload.sql : "";
    const syntax = validateRawSqlSyntax(rawSql, op === "sql_query");
    if (!syntax.ok) {
      return {
        ok: false,
        status: syntax.status,
        bodyBytes: encoder.encode(JSON.stringify({ error: syntax.error, code: syntax.code })),
      };
    }
    const sqlParams = coerceRawSqlParams(eff.payload.params);
    const tenantCheck = validateRawSqlTenantScope(syntax.sql, sqlParams, req, cfg);
    if (!tenantCheck.ok) {
      return {
        ok: false,
        status: tenantCheck.status,
        bodyBytes: encoder.encode(JSON.stringify({ error: tenantCheck.error, code: tenantCheck.code })),
      };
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

  // Enforce tenant ownership and v2 opcode (sql_batch/outbox_enqueue) validation before WASM/TS planning
  let hasV2SqlOpcode = false;
  for (const eff of effects) {
    if (eff.domain === 1) {
      const op = typeof eff.payload.op === "string" ? eff.payload.op : "";
      if (eff.opcode === 10 || eff.opcode === 11 || op === "sql_batch" || op === "outbox_enqueue") {
        hasV2SqlOpcode = true;
      }
      const precheck = validateSqlEffect(eff, req, ctx);
      if (!precheck.ok) {
        const errJson = decoder.decode(precheck.bodyBytes);
        let code: string = PROTOCOL.ERRORS.VALIDATION_ERROR;
        try {
          const parsed = JSON.parse(errJson) as { code?: string };
          if (typeof parsed.code === "string") code = parsed.code;
        } catch {
          // fallback
        }
        return {
          kind: "deny",
          status: precheck.status,
          code,
          errorBodyJson: errJson,
        };
      }
    }
  }

  const ungroundedDeny = checkUngroundedExternalMutationForSql(
    step,
    effects,
    req,
    cfg,
    Boolean(ctx.hasPriorLocalWrite)
  );
  if (ungroundedDeny) return ungroundedDeny;

  const effectiveShard = resolvedShard ?? resolveTrustedTenantForSql(req);

  if (ctx.kernel.hasServicePolicy() && !hasV2SqlOpcode) {
    const shardBytes = encoder.encode(effectiveShard ?? "");
    const schemaBytes = ctx.schemaBytes;
    if (shardBytes.length <= 0xffff) {
      const hasD1Global = requiresAsync || resolveD1Binding(ctx.env, cfg) !== null;
      const isVerifiedProfile = cfg?.profile === "verified";
      const routeEntry = getRouteAuthEntry(cfg, req.routeIndex);
      const isRouteUngroundedOk = Boolean(routeEntry?.ungroundedOk);
      const hasPriorLocalWrite = Boolean(ctx.hasPriorLocalWrite);
      const entropyWords = new Uint32Array(2);
      crypto.getRandomValues(entropyWords);
      const bin = new Uint8Array(27 + shardBytes.length + schemaBytes.length + rawBatchBytes.length);
      const dv = new DataView(bin.buffer);
      bin[0] = PROTOCOL.POLICY_ABI_VERSION;
      bin[1] = 2; // plan_sql_and_caps
      bin[2] = step & 0xff;
      bin[3] = req.scope & 0xff;
      bin[4] =
        (effectiveDryRun ? 1 : 0) |
        (approvalVerified ? 2 : 0) |
        (hasD1Global ? 4 : 0) |
        (isVerifiedProfile ? 16 : 0) |
        (isRouteUngroundedOk ? 32 : 0) |
        (hasPriorLocalWrite ? 64 : 0);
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
        if (eff.opcode === 10 || op === "sql_batch") {
          const batchCheck = parseAndValidateSqlBatch(eff, req, cfg);
          if (!batchCheck.ok) {
            return {
              kind: "deny",
              status: batchCheck.status,
              code: batchCheck.code,
              errorBodyJson: JSON.stringify({ error: batchCheck.error, code: batchCheck.code }),
            };
          }
          if (!requiresAsync) {
            statements.push({
              op: batchCheck.anyMutating ? "sql_exec" : "sql_query",
              table: SQL_BATCH_SENTINEL,
              sql: eff.binding,
              paramsJson: JSON.stringify(batchCheck.items),
              paramCount: batchCheck.maxParamCount,
            });
          }
          continue;
        }
        if (eff.opcode === 11 || op === "outbox_enqueue") {
          const outboxCheck = parseAndValidateOutboxEnqueue(eff, req);
          if (!outboxCheck.ok) {
            return {
              kind: "deny",
              status: outboxCheck.status,
              code: outboxCheck.code,
              errorBodyJson: JSON.stringify({ error: outboxCheck.error, code: outboxCheck.code }),
            };
          }
          if (!requiresAsync) {
            statements.push({
              op: "sql_exec",
              table: OUTBOX_ENQUEUE_SENTINEL,
              sql: "INSERT INTO bw_outbox (id, operation_id, trace_id, tenant_id, event_name, payload_json, status, attempts, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL)",
              paramsJson: JSON.stringify([outboxCheck.eventName, outboxCheck.payloadJson, outboxCheck.explicitId]),
              paramCount: 7,
              targetId: outboxCheck.eventName,
            });
          }
          continue;
        }
        if (op === "sql_query" || op === "sql_exec") {
          const syntax = validateRawSqlSyntax(String(eff.payload.sql || ""), op === "sql_query");
          if (!syntax.ok) {
            return {
              kind: "deny",
              status: syntax.status,
              code: syntax.code,
              errorBodyJson: JSON.stringify({ error: syntax.error, code: syntax.code }),
            };
          }
          const sqlParams = coerceRawSqlParams(eff.payload.params);
          assertSqliteParamLimit(sqlParams.length);
          const tenantCheck = validateRawSqlTenantScope(syntax.sql, sqlParams, req, cfg);
          if (!tenantCheck.ok) {
            return {
              kind: "deny",
              status: tenantCheck.status,
              code: tenantCheck.code,
              errorBodyJson: JSON.stringify({ error: tenantCheck.error, code: tenantCheck.code }),
            };
          }
          if (!requiresAsync) {
            statements.push({
              op: op === "sql_query" ? "sql_query" : "sql_exec",
              table: eff.binding,
              sql: syntax.sql,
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
                error: `Undeclared @bloodworker.table '${eff.binding}'`,
                code: PROTOCOL.ERRORS.CAP_TABLE_UNDECLARED,
              }),
            };
          }
          const stmt = buildTableStatement(tbl, eff.payload, effectiveShard);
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
  const effectiveShard = resolvedShard ?? resolveTrustedTenantForSql(req);
  const results: string[] = [];

  try {
    ctx.transactionSync(() => {
      for (const stmt of statements) {
        if (stmt.table === SQL_BATCH_SENTINEL) {
          const batchItems = JSON.parse(stmt.paramsJson) as PlannedSqlBatchItem[];
          const subResults: Array<Record<string, unknown>> = [];
          for (let idx = 0; idx < batchItems.length; idx++) {
            const sub = batchItems[idx]!;
            assertSqliteParamLimit(sub.params.length);
            const cursor = ctx.sql.exec(sub.sql, ...sub.params);
            const rows = cursor.toArray();
            if (sub.isQuery) {
              subResults.push({ ok: true, rows, count: rows.length });
            } else {
              const { rowsAffected, rowsWritten } = measureSyncMutation(ctx.sql, cursor);
              if (sub.requireChanges && rowsAffected === 0) {
                throw Object.assign(
                  new Error(`sql_batch statement[${idx}] required changes > 0 but affected 0 rows`),
                  { status: PROTOCOL.CONFLICT, code: "SQL_CONDITION_UNMET" }
                );
              }
              subResults.push({ ok: true, rowsAffected, rowsWritten, changes: rowsAffected });
            }
          }
          results.push(JSON.stringify({ ok: true, count: subResults.length, results: subResults }));
          continue;
        }
        if (stmt.table === OUTBOX_ENQUEUE_SENTINEL) {
          if (req.dryRun || Boolean(req.simulate)) {
            throw Object.assign(new Error("outbox_enqueue denied under read-only or simulate guard"), {
              status: PROTOCOL.FORBIDDEN,
              code: PROTOCOL.ERRORS.CAP_DENIED,
            });
          }
          const rawTuple = JSON.parse(stmt.paramsJson) as [string, string, string?];
          const eventName = String(rawTuple[0] || stmt.targetId || "");
          const payloadJson = String(rawTuple[1] || "{}");
          const explicitId = typeof rawTuple[2] === "string" && rawTuple[2].trim() ? rawTuple[2].trim() : "";
          const outboxId = explicitId || `out_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
          const operationId =
            req.operationId || req.rpcContext?.operationId || req.rpcOperationId || `op_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
          const traceId =
            req.traceId || req.rpcContext?.traceId || req.rpcTraceId || `tr_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
          const tenantId = deriveTrustedTenantId(req);
          const createdAt = Date.now();
          const cursor = ctx.sql.exec(
            "INSERT INTO bw_outbox (id, operation_id, trace_id, tenant_id, event_name, payload_json, status, attempts, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL)",
            outboxId,
            operationId,
            traceId,
            tenantId,
            eventName,
            payloadJson,
            createdAt
          );
          cursor.toArray();
          const { rowsAffected, rowsWritten } = measureSyncMutation(ctx.sql, cursor, 1);
          results.push(
            JSON.stringify({
              ok: true,
              id: outboxId,
              operation_id: operationId,
              trace_id: traceId,
              tenant_id: tenantId,
              event_name: eventName,
              status: "pending",
              rowsAffected,
              rowsWritten,
            })
          );
          continue;
        }
        assertSqliteParamLimit(stmt.paramCount);
        const sqlParams = JSON.parse(stmt.paramsJson) as Array<string | number | null>;
        assertSqliteParamLimit(sqlParams.length);
        if (stmt.op === "sql_query" || stmt.op === "sql_exec") {
          const cursor = ctx.sql.exec(stmt.sql, ...sqlParams);
          const rows = cursor.toArray();
          if (stmt.op === "sql_query") {
            results.push(JSON.stringify({ rows, count: rows.length }));
          } else {
            const { rowsAffected, rowsWritten } = measureSyncMutation(ctx.sql, cursor);
            results.push(JSON.stringify({ ok: true, rowsAffected, rowsWritten }));
          }
          continue;
        }
        const tbl = tablesByName.get(stmt.table);
        if (!tbl) {
          throw Object.assign(new Error(`Undeclared @bloodworker.table '${stmt.table}'`), {
            status: PROTOCOL.FORBIDDEN,
            code: PROTOCOL.ERRORS.CAP_TABLE_UNDECLARED,
          });
        }
        if (tbl.owner === "tenant" && effectiveShard === null) {
          throw Object.assign(new Error(`Tenant-owned @bloodworker.table '${tbl.name}' requires trusted tenant context`), {
            status: PROTOCOL.FORBIDDEN,
            code: PROTOCOL.ERRORS.TENANT_OWNERSHIP_VIOLATION,
          });
        }
        if (stmt.op === "insert" || stmt.op === "upsert") {
          const cursor = ctx.sql.exec(stmt.sql, ...sqlParams);
          cursor.toArray();
          if (isShardedUpsertSql(stmt.sql) && measureSyncMutation(ctx.sql, cursor).rowsAffected === 0) {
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
          cursor.toArray();
          if (measureSyncMutation(ctx.sql, cursor).rowsAffected === 0) {
            results.push(JSON.stringify({ updated: false, row: null }));
          } else {
            const getStmt = buildTableStatement(tbl, { op: "get", id: stmt.targetId }, effectiveShard);
            const after = ctx.sql.exec(getStmt.sql, ...getStmt.params).toArray() as Array<Record<string, unknown>>;
            const afterFirst = after[0];
            results.push(
              JSON.stringify({ updated: true, row: afterFirst ? hydrateRowFromSql(tbl, afterFirst) : null })
            );
          }
        } else if (stmt.op === "delete") {
          const cursor = ctx.sql.exec(stmt.sql, ...sqlParams);
          cursor.toArray();
          results.push(
            JSON.stringify({ deleted: measureSyncMutation(ctx.sql, cursor).rowsAffected > 0, id: stmt.targetId ?? "" })
          );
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

  if (eff.opcode === 11 || op === "outbox_enqueue") {
    const syncRes = executeLocalSqlBatchSync([eff], req, ctx);
    if (!syncRes.ok) return syncRes;
    return { ok: true, result: syncRes.results[0] ?? "{}" };
  }

  if (eff.opcode === 10 || op === "sql_batch") {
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
    const batchCheck = parseAndValidateSqlBatch(eff, req, cfg);
    if (!batchCheck.ok) {
      return {
        ok: false,
        status: batchCheck.status,
        bodyBytes: encoder.encode(JSON.stringify({ error: batchCheck.error, code: batchCheck.code })),
      };
    }
    await ensureD1Tables(d1, cfg);
    const prepared = batchCheck.items.map((sub) => d1.prepare(sub.sql).bind(...sub.params));
    const batchOut = await d1.batch(prepared);
    const subResults: Array<Record<string, unknown>> = [];
    for (let i = 0; i < batchCheck.items.length; i++) {
      const sub = batchCheck.items[i]!;
      const res = batchOut[i] || {};
      if (sub.isQuery) {
        const rows = Array.isArray(res.results) ? res.results : [];
        subResults.push({ ok: true, rows, count: rows.length });
      } else {
        const { rowsAffected, rowsWritten } = getD1MutationCounts(res.meta);
        if (sub.requireChanges && rowsAffected === 0) {
          return {
            ok: false,
            status: PROTOCOL.CONFLICT,
            bodyBytes: encoder.encode(
              JSON.stringify({
                error: `sql_batch statement[${i}] required changes > 0 but affected 0 rows`,
                code: "SQL_CONDITION_UNMET",
              })
            ),
          };
        }
        subResults.push({ ok: true, rowsAffected, rowsWritten, changes: rowsAffected });
      }
    }
    return { ok: true, result: JSON.stringify({ ok: true, count: subResults.length, results: subResults }) };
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
    const { rowsAffected, rowsWritten } = getD1MutationCounts(out.meta);
    return { ok: true, result: JSON.stringify({ ok: true, rowsAffected, rowsWritten }) };
  }

  const tbl = tablesByName.get(eff.binding);
  if (!tbl) {
    return {
      ok: false,
      status: PROTOCOL.FORBIDDEN,
      bodyBytes: encoder.encode(
        JSON.stringify({
          error: `Undeclared @bloodworker.table '${eff.binding}'`,
          code: PROTOCOL.ERRORS.CAP_TABLE_UNDECLARED,
        })
      ),
    };
  }
  const effectiveShard = req.resolvedShard ?? resolveTrustedTenantForSql(req);
  if (tbl.owner === "tenant" && effectiveShard === null) {
    return {
      ok: false,
      status: PROTOCOL.FORBIDDEN,
      bodyBytes: encoder.encode(
        JSON.stringify({
          error: `Tenant-owned @bloodworker.table '${tbl.name}' requires trusted tenant context`,
          code: PROTOCOL.ERRORS.TENANT_OWNERSHIP_VIOLATION,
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
            error: `D1 binding unavailable for global @bloodworker.table '${tbl.name}'`,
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
  const stmt = buildTableStatement(tbl, eff.payload, effectiveShard);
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
    const getStmt = buildTableStatement(tbl, { op: "get", id: eff.payload.id }, effectiveShard);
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
    const effectiveShard = req.resolvedShard ?? resolveTrustedTenantForSql(req);
    const built = effects.map((eff) => {
      const tbl = tablesByName.get(eff.binding)!;
      if (tbl.owner === "tenant" && effectiveShard === null) {
        throw Object.assign(new Error(`Tenant-owned @bloodworker.table '${tbl.name}' requires trusted tenant context`), {
          status: PROTOCOL.FORBIDDEN,
          code: PROTOCOL.ERRORS.TENANT_OWNERSHIP_VIOLATION,
        });
      }
      return { eff, tbl, stmt: buildTableStatement(tbl, eff.payload, effectiveShard) };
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
          const getStmt = buildTableStatement(tbl, { op: "get", id: eff.payload.id }, effectiveShard);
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
