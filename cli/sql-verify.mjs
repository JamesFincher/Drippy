/**
 * Build-time SQLite SQL verifier (`#4a / HF-04`).
 *
 * Boots an in-memory `node:sqlite` `DatabaseSync(":memory:")` database, loads
 * declared `@bloodworker.table` DDLs (PRIMARY KEY, NOT NULL, UNIQUE indexes),
 * system schemas matching `BwServiceDO` (`service-do.ts`), and optional
 * ordered migration SQL files, then validates every static SQL query with
 * `db.prepare(sql)` plus placeholder/bound-parameter arity checks.
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const _require = createRequire(import.meta.url);

function loadDatabaseSync() {
  const sqliteMod = _require("node:sqlite");
  if (typeof sqliteMod?.DatabaseSync !== "function") {
    throw new Error("DatabaseSync export not found in node:sqlite");
  }
  return sqliteMod.DatabaseSync;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROTOCOL_PATH = path.resolve(__dirname, "..", "runtime", "protocol.json");

function loadProtocol() {
  try {
    return JSON.parse(fs.readFileSync(PROTOCOL_PATH, "utf8"));
  } catch {
    return {
      limits: { MAX_SQLITE_BOUND_PARAMS: 100 },
      errorCodes: { SQL_PREPARE_INVALID: "SQL_PREPARE_INVALID" },
    };
  }
}

const PROTOCOL = loadProtocol();
const MAX_SQLITE_BOUND_PARAMS =
  Number(PROTOCOL?.limits?.MAX_SQLITE_BOUND_PARAMS) || 100;
const SQL_PREPARE_INVALID =
  PROTOCOL?.errorCodes?.SQL_PREPARE_INVALID || "SQL_PREPARE_INVALID";

const SQL_IDENT_SAFE_RE = /^[a-z][a-z0-9_]{0,62}$/;

/**
 * Exact system schemas matching `BwServiceDO` (`runtime/worker/service-do.ts`).
 */
export const SYSTEM_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS bw_budgets (
    principal TEXT PRIMARY KEY,
    remaining INTEGER NOT NULL,
    reset_at INTEGER NOT NULL,
    last_seen INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bw_budgets_last_seen ON bw_budgets(last_seen);

  CREATE TABLE IF NOT EXISTS bw_idempotency (
    scope_key TEXT PRIMARY KEY,
    request_hash TEXT NOT NULL,
    required_tier INTEGER NOT NULL DEFAULT 0,
    requires_hmac INTEGER NOT NULL DEFAULT 0,
    status INTEGER NOT NULL,
    content_type TEXT NOT NULL,
    cache_control TEXT NOT NULL,
    flags INTEGER NOT NULL,
    route_index INTEGER NOT NULL,
    body BLOB NOT NULL,
    expires_at INTEGER NOT NULL,
    operation_id TEXT,
    lease_expires_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_bw_idemp_expires ON bw_idempotency(expires_at);

  CREATE TABLE IF NOT EXISTS bw_used_nonces (
    nonce TEXT PRIMARY KEY,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bw_nonces_exp ON bw_used_nonces(expires_at);

  CREATE TABLE IF NOT EXISTS bw_dev_vectors (
    binding TEXT NOT NULL,
    vec_id TEXT NOT NULL,
    vec_json TEXT NOT NULL,
    metadata_json TEXT NOT NULL,
    PRIMARY KEY (binding, vec_id)
  );

  CREATE TABLE IF NOT EXISTS bw_effect_journal (
    operation_id TEXT PRIMARY KEY,
    trace_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    route_index INTEGER NOT NULL,
    mode TEXT NOT NULL,
    status TEXT NOT NULL,
    effects_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_bw_effect_journal_trace ON bw_effect_journal(trace_id);
  CREATE INDEX IF NOT EXISTS idx_bw_effect_journal_status ON bw_effect_journal(status, updated_at);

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
    delivered_at INTEGER,
    next_attempt_at INTEGER NOT NULL DEFAULT 0,
    lease_expires_at INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    max_attempts INTEGER NOT NULL DEFAULT 5
  );
  CREATE INDEX IF NOT EXISTS idx_bw_outbox_status ON bw_outbox(status, created_at);
  CREATE INDEX IF NOT EXISTS idx_bw_outbox_op ON bw_outbox(operation_id);
  CREATE INDEX IF NOT EXISTS idx_bw_outbox_due ON bw_outbox(status, next_attempt_at);

  CREATE TABLE IF NOT EXISTS bw_workflow_instances (
    workflow_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    state TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    mutating_attempts INTEGER NOT NULL DEFAULT 0,
    lookup_attempts INTEGER NOT NULL DEFAULT 0,
    result_json TEXT,
    last_transition_id TEXT,
    last_outcome TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (workflow_id, tenant_id, request_id)
  );
  CREATE INDEX IF NOT EXISTS idx_bw_wf_state ON bw_workflow_instances(workflow_id, state, updated_at);

  CREATE TABLE IF NOT EXISTS bw_workflow_attempts (
    id TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    transition_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    attempt_no INTEGER NOT NULL,
    from_state TEXT NOT NULL,
    to_state TEXT,
    outcome TEXT,
    span_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    trace_id TEXT NOT NULL,
    contract_error TEXT,
    created_at INTEGER NOT NULL,
    completed_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS idx_bw_wf_attempts_key ON bw_workflow_attempts(workflow_id, tenant_id, request_id, attempt_no);

  CREATE TABLE IF NOT EXISTS bw_workflow_reviews (
    correlation_key TEXT PRIMARY KEY,
    workflow_id TEXT NOT NULL,
    tenant_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    owner TEXT NOT NULL,
    reason TEXT NOT NULL,
    prior_state TEXT NOT NULL,
    mutating_attempts INTEGER NOT NULL,
    lookup_attempts INTEGER NOT NULL,
    created_at INTEGER NOT NULL
  );
`;

function sqlTypeForCol(col) {
  const bloodType = String(col?.type || "str");
  const isNullable = col?.nullable === true || col?.notnull === false;
  const nullability = isNullable ? "" : " NOT NULL";
  switch (bloodType) {
    case "u8":
    case "u16":
    case "u32":
    case "u64":
    case "i32":
    case "i64":
    case "int":
    case "bool":
      return `INTEGER${nullability}`;
    case "f64":
    case "float":
      return `REAL${nullability}`;
    case "INTEGER":
    case "INT":
    case "REAL":
    case "TEXT":
    case "BLOB":
      return `${bloodType}${nullability}`;
    default:
      return `TEXT${nullability}`;
  }
}

function buildCreateTableSql(tbl) {
  const cols = tbl.columns || [];
  const hasExplicitPk = cols.some((c) => c?.primaryKey === true || c?.pk === true);
  const defs = cols.map((c, idx) => {
    const isPk = hasExplicitPk ? Boolean(c?.primaryKey || c?.pk) : idx === 0;
    const base = `${c.name} ${sqlTypeForCol(c)}${isPk ? " PRIMARY KEY" : ""}`;
    if (c?.defaultValue !== undefined && c?.defaultValue !== null) {
      return `${base} DEFAULT ${c.defaultValue}`;
    }
    return base;
  });
  return `CREATE TABLE IF NOT EXISTS ${tbl.name} (${defs.join(", ")})`;
}

function buildTableIndexSqls(tbl) {
  const cols = tbl.columns || [];
  const colSet = new Set(cols.map((c) => c.name));
  const indexedCols = [];
  if (tbl.shardKey && SQL_IDENT_SAFE_RE.test(tbl.shardKey) && colSet.has(tbl.shardKey)) {
    indexedCols.push(tbl.shardKey);
  }
  let secondaryCount = 0;
  for (let i = 1; i < cols.length && secondaryCount < 4; i++) {
    const col = cols[i];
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
    for (let uIdx = 0; uIdx < tbl.unique.length; uIdx++) {
      const tuple = tbl.unique[uIdx];
      const normalized = Array.isArray(tuple)
        ? tuple
        : typeof tuple === "string"
          ? tuple.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
      if (normalized.length === 0) continue;
      if (normalized.every((c) => typeof c === "string" && SQL_IDENT_SAFE_RE.test(c) && colSet.has(c))) {
        sqls.push(
          `CREATE UNIQUE INDEX IF NOT EXISTS uidx_${tbl.name}_${uIdx}_${normalized.join("_")} ON ${tbl.name}(${normalized.join(", ")})`
        );
      }
    }
  }
  return sqls;
}

function sqlSnippet(sql, maxLen = 140) {
  const flat = String(sql ?? "").replace(/\s+/g, " ").trim();
  return flat.length > maxLen ? `${flat.slice(0, maxLen - 3)}...` : flat;
}

/**
 * Counts SQL `?` positional placeholders while ignoring single-quoted strings,
 * double-quoted identifiers, `--` line comments, and block comments.
 */
function countSqlPlaceholders(sql) {
  const s = String(sql ?? "");
  let count = 0;
  let inSq = false;
  let inDq = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    const next = s[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSq) {
      if (ch === "'") {
        if (next === "'") i++;
        else inSq = false;
      }
      continue;
    }
    if (inDq) {
      if (ch === '"') {
        if (next === '"') i++;
        else inDq = false;
      }
      continue;
    }
    if (ch === "-" && next === "-") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSq = true;
      continue;
    }
    if (ch === '"') {
      inDq = true;
      continue;
    }
    if (ch === "`") {
      i++;
      while (i < s.length) {
        if (s[i] === "`") {
          if (s[i + 1] === "`") i += 2;
          else break;
        } else {
          i++;
        }
      }
      continue;
    }
    if (ch === "[") {
      i++;
      while (i < s.length && s[i] !== "]") i++;
      continue;
    }
    if (ch === "?") count++;
  }
  return count;
}

const CLI_QUOTED_IDENT_SPOOF_KEYWORDS = new Set([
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

function sanitizeCliQuotedIdent(rawInner) {
  if (CLI_QUOTED_IDENT_SPOOF_KEYWORDS.has(rawInner.toLowerCase())) return '"__ident__"';
  const safe = rawInner.replace(/[^A-Za-z0-9_]/g, "_");
  return `"${safe || "_"}"`;
}

function stripSqlCommentsAndLiterals(sql) {
  const s = String(sql ?? "");
  let out = "";
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < s.length && s[i] !== "\n") i++;
      if (i < s.length) {
        out += "\n";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < s.length && !(s[i] === "*" && s[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "'") {
      i++;
      while (i < s.length) {
        if (s[i] === "'") {
          if (s[i + 1] === "'") i += 2;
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
      while (i < s.length) {
        if (s[i] === qch) {
          if (s[i + 1] === qch) {
            inner += qch;
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          inner += s[i];
          i++;
        }
      }
      out += sanitizeCliQuotedIdent(inner);
      continue;
    }
    if (ch === "[") {
      i++;
      let inner = "";
      while (i < s.length && s[i] !== "]") {
        inner += s[i];
        i++;
      }
      if (i < s.length) i++;
      out += sanitizeCliQuotedIdent(inner);
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function unescapeBloodStringLiteral(raw) {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch !== "\\" || i + 1 >= raw.length) {
      out += ch;
      continue;
    }
    const next = raw[i + 1];
    i++;
    if (next === "n") out += "\n";
    else if (next === "r") out += "\r";
    else if (next === "t") out += "\t";
    else if (next === '"') out += '"';
    else if (next === "\\") out += "\\";
    else if (next === "0") out += "\0";
    else out += next;
  }
  return out;
}

function readBalancedStringLiteral(src, openQuoteIdx) {
  let i = openQuoteIdx + 1;
  let raw = "";
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\" && i + 1 < src.length) {
      raw += ch + src[i + 1];
      i += 2;
      continue;
    }
    if (ch === '"') {
      return { value: unescapeBloodStringLiteral(raw), endIdx: i + 1 };
    }
    raw += ch;
    i++;
  }
  return null;
}

function readCallArgs(src, openParenIdx) {
  const args = [];
  let i = openParenIdx + 1;
  let start = i;
  let depth = 0;
  let inStr = false;
  while (i < src.length) {
    const ch = src[i];
    if (inStr) {
      if (ch === "\\" && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      i++;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
    } else if (ch === ")" || ch === "]" || ch === "}") {
      if (ch === ")" && depth === 0) {
        const tail = src.slice(start, i).trim();
        if (tail) args.push({ text: tail, offset: start });
        return { args, endIdx: i + 1 };
      }
      depth--;
    } else if (ch === "," && depth === 0) {
      args.push({ text: src.slice(start, i).trim(), offset: start });
      start = i + 1;
    }
    i++;
  }
  return null;
}

function countJsonArrayElementsLoose(rawJsonStr) {
  if (typeof rawJsonStr !== "string") return null;
  // Replace `${...}` interpolations with a neutral token so JSON array arity can be counted statically
  const sanitized = rawJsonStr.replace(/\$\{[^{}]*\}/g, "0").trim();
  if (!sanitized.startsWith("[") || !sanitized.endsWith("]")) return null;
  const inner = sanitized.slice(1, -1).trim();
  if (!inner) return 0;
  try {
    const parsed = JSON.parse(sanitized);
    return Array.isArray(parsed) ? parsed.length : null;
  } catch {
    // Fallback token scan for top-level commas when unquoted interpolation produced non-JSON
    let count = 1;
    let depth = 0;
    let inStr = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (inStr) {
        if (ch === "\\" && i + 1 < inner.length) {
          i++;
          continue;
        }
        if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "[" || ch === "{") depth++;
      else if (ch === "]" || ch === "}") depth--;
      else if (ch === "," && depth === 0) count++;
    }
    return count;
  }
}

function resolveStringExpr(exprText, localsResolver) {
  if (!exprText) return null;
  const trimmed = exprText.trim();
  if (trimmed.startsWith('"')) {
    const lit = readBalancedStringLiteral(trimmed, 0);
    if (lit && lit.endIdx === trimmed.length) return lit.value;
    return null;
  }
  if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(trimmed) && typeof localsResolver === "function") {
    return localsResolver(trimmed);
  }
  return null;
}

/**
 * Extracts `@bloodworker.table` definitions from raw Blood source text when a parsed IR
 * doesn't already provide `tables`.
 */
function extractTablesFromSource(source) {
  const tables = [];
  const lineRe = /^\s*\/\/\s*@(?:bloodworker|bw)\.table\s+(.+)$/gm;
  let m;
  while ((m = lineRe.exec(source)) !== null) {
    const attrsText = m[1];
    const attrs = {};
    const attrRe = /([a-z_]+)="([^"]*)"/g;
    let am;
    while ((am = attrRe.exec(attrsText)) !== null) {
      attrs[am[1]] = am[2];
    }
    if (!attrs.name || !SQL_IDENT_SAFE_RE.test(attrs.name) || !attrs.fields) continue;
    const columns = [];
    for (const part of attrs.fields.split(",")) {
      const [colName, colType] = part.trim().split(":").map((s) => s.trim());
      if (colName && SQL_IDENT_SAFE_RE.test(colName)) {
        columns.push({ name: colName, type: colType || "str" });
      }
    }
    if (columns.length === 0) continue;
    const unique = [];
    if (attrs.unique) {
      for (const tup of attrs.unique.split("|")) {
        const cols = tup.split(",").map((s) => s.trim()).filter(Boolean);
        if (cols.length > 0) unique.push(cols);
      }
    }
    tables.push({
      name: attrs.name,
      scope: attrs.scope || (attrs.shard ? "shard" : "global"),
      owner: attrs.owner,
      shardKey: attrs.shard || null,
      columns,
      unique,
    });
  }
  return tables;
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

function braceDepthAt(text, offset) {
  let depth = 0;
  let inStr = false;
  let inLineComment = false;
  for (let i = 0; i < offset && i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }
    if (inStr) {
      if (ch === "\\" && i + 1 < text.length) {
        i++;
        continue;
      }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      continue;
    }
    if (ch === "{") depth++;
    else if (ch === "}") depth = Math.max(0, depth - 1);
  }
  return depth;
}

/**
 * Scans Blood source for static `bw_sql_query`, `bw_sql_exec`, and `bw_sql_batch` calls.
 */
function extractQueriesFromBloodSource(source) {
  const queries = [];
  const lines = source.split("\n");
  const routeByLine = [];
  let activeRoute = null;
  let activeFn = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const rMatch = /^\s*\/\/\/\s*@(?:bloodworker|bw)\.route\s+([A-Z]+)\s+(\S+)/.exec(line);
    if (rMatch) {
      activeRoute = `${rMatch[1]} ${rMatch[2]}`;
    }
    const fnMatch = /^\s*(?:pub\s+|priv\s+)?fn\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/.exec(line);
    if (fnMatch) {
      activeFn = fnMatch[1];
    }
    routeByLine.push({ route: activeRoute, fnName: activeFn });
  }

  // Track local `let var = "..."` assignments with offset & brace depth so shadowed
  // variables (e.g. multiple `let params = "..."` branches) resolve to the nearest
  // preceding visible binding.
  const localsByFn = new Map();
  const letRe = /\blet\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*"/g;
  let lm;
  while ((lm = letRe.exec(source)) !== null) {
    const varName = lm[1];
    const quoteIdx = lm.index + lm[0].length - 1;
    const lit = readBalancedStringLiteral(source, quoteIdx);
    if (!lit) continue;
    const lineNo = lineNumberAt(source, lm.index);
    const fnName = routeByLine[lineNo - 1]?.fnName || "__top__";
    let fnMap = localsByFn.get(fnName);
    if (!fnMap) {
      fnMap = new Map();
      localsByFn.set(fnName, fnMap);
    }
    let list = fnMap.get(varName);
    if (!list) {
      list = [];
      fnMap.set(varName, list);
    }
    list.push({ offset: lm.index, depth: braceDepthAt(source, lm.index), value: lit.value });
  }

  const callRe = /\b(bw_sql_query|bw_sql_exec|bw_sql_batch)\s*\(/g;
  let cm;
  while ((cm = callRe.exec(source)) !== null) {
    const fn = cm[1];
    const openParen = cm.index + cm[0].length - 1;
    const parsed = readCallArgs(source, openParen);
    if (!parsed) continue;
    const lineNo = lineNumberAt(source, cm.index);
    const meta = routeByLine[lineNo - 1] || {};
    const fnMap = localsByFn.get(meta.fnName || "__top__");
    const callOffset = cm.index;
    const callDepth = braceDepthAt(source, callOffset);
    const resolveLocal = (varName) => {
      const list = fnMap?.get(varName);
      if (!list) return null;
      for (let i = list.length - 1; i >= 0; i--) {
        const entry = list[i];
        if (entry.offset < callOffset && entry.depth <= callDepth) {
          return entry.value;
        }
      }
      return null;
    };

    const binding = resolveStringExpr(parsed.args[0]?.text, resolveLocal) || null;
    if (fn === "bw_sql_query" || fn === "bw_sql_exec") {
      const sql = resolveStringExpr(parsed.args[1]?.text, resolveLocal);
      if (!sql || sql.includes("${")) continue;
      const paramsRaw = resolveStringExpr(parsed.args[2]?.text, resolveLocal);
      const paramCount = paramsRaw !== null ? countJsonArrayElementsLoose(paramsRaw) : null;
      queries.push({
        kind: fn === "bw_sql_query" ? "sql_query" : "sql_exec",
        binding,
        route: meta.route || null,
        queryName: meta.fnName ? `${meta.fnName}:L${lineNo}` : `${fn}:L${lineNo}`,
        sql,
        ...(paramCount !== null ? { paramCount } : {}),
        line: lineNo,
      });
    } else if (fn === "bw_sql_batch") {
      const stmtsRaw = resolveStringExpr(parsed.args[1]?.text, resolveLocal);
      if (!stmtsRaw) continue;
      // Extract static JSON statement objects from literal or interpolated batch JSON
      const sqlFieldRe = /"sql"\s*:\s*"((?:\\.|[^"\\])*)"/g;
      let sm;
      let idx = 0;
      while ((sm = sqlFieldRe.exec(stmtsRaw)) !== null) {
        const sql = unescapeBloodStringLiteral(sm[1]);
        if (sql.includes("${")) continue;
        // Peek forward for optional `"params": [...]` within the same object
        const afterSql = stmtsRaw.slice(sm.index + sm[0].length, sm.index + sm[0].length + 512);
        const objEnd = afterSql.indexOf("}");
        const withinObj = objEnd >= 0 ? afterSql.slice(0, objEnd) : afterSql;
        let paramCount = null;
        const pMatch = /"params"\s*:\s*(\[[\s\S]*?\])/.exec(withinObj);
        if (pMatch) {
          paramCount = countJsonArrayElementsLoose(pMatch[1]);
        }
        queries.push({
          kind: "sql_batch",
          binding,
          route: meta.route || null,
          queryName: meta.fnName ? `${meta.fnName}[${idx}]:L${lineNo}` : `sql_batch[${idx}]:L${lineNo}`,
          sql,
          ...(paramCount !== null ? { paramCount } : {}),
          line: lineNo,
        });
        idx++;
      }
    }
  }
  return queries;
}

function normalizeQueryEntry(entry, defaults = {}) {
  if (!entry) return [];
  if (typeof entry === "string") {
    return [{
      kind: defaults.kind || "sql_query",
      binding: defaults.binding || null,
      route: defaults.route || null,
      queryName: defaults.queryName || null,
      sql: entry,
    }];
  }
  if (typeof entry !== "object") return [];
  if (Array.isArray(entry.statements)) {
    const out = [];
    for (let i = 0; i < entry.statements.length; i++) {
      const sub = entry.statements[i];
      if (!sub || typeof sub.sql !== "string") continue;
      out.push({
        kind: "sql_batch",
        binding: entry.binding || defaults.binding || null,
        route: entry.route || defaults.route || null,
        queryName: sub.name || sub.queryName || `${entry.name || entry.queryName || defaults.queryName || "sql_batch"}[${i}]`,
        sql: sub.sql,
        ...(Array.isArray(sub.params)
          ? { paramCount: sub.params.length }
          : typeof sub.paramCount === "number"
            ? { paramCount: sub.paramCount }
            : {}),
      });
    }
    return out;
  }
  if (typeof entry.sql !== "string") return [];
  const paramCount = Array.isArray(entry.params)
    ? entry.params.length
    : typeof entry.paramCount === "number"
      ? entry.paramCount
      : typeof entry.expectedParams === "number"
        ? entry.expectedParams
        : undefined;
  return [{
    kind: entry.kind || entry.op || defaults.kind || "sql_query",
    binding: entry.binding || defaults.binding || null,
    route: entry.route || defaults.route || null,
    queryName: entry.queryName || entry.name || defaults.queryName || null,
    sql: entry.sql,
    ...(paramCount !== undefined ? { paramCount } : {}),
    ...(entry.line !== undefined ? { line: entry.line } : {}),
  }];
}

function collectQueries(irOrSpec, opts) {
  const out = [];

  const pushCollection = (col, defaults = {}) => {
    if (!col) return;
    if (Array.isArray(col)) {
      for (const item of col) {
        out.push(...normalizeQueryEntry(item, defaults));
      }
    } else if (typeof col === "object") {
      for (const [k, v] of Object.entries(col)) {
        out.push(...normalizeQueryEntry(v, { ...defaults, queryName: k }));
      }
    }
  };

  if (irOrSpec && typeof irOrSpec === "object") {
    pushCollection(irOrSpec.queries);
    pushCollection(irOrSpec.sqlQueries);
    pushCollection(irOrSpec.namedQueries);
    pushCollection(irOrSpec.statements);
    pushCollection(irOrSpec.effects);

    if (Array.isArray(irOrSpec.routes)) {
      for (const route of irOrSpec.routes) {
        if (!route || typeof route !== "object") continue;
        const routeLabel =
          route.method && route.path
            ? `${String(route.method).toUpperCase()} ${route.path}`
            : route.route || route.path || route.name || null;
        const defaults = { route: routeLabel };
        if (typeof route.sql === "string") {
          out.push(...normalizeQueryEntry(route, defaults));
        }
        pushCollection(route.queries, defaults);
        pushCollection(route.sqlQueries, defaults);
        pushCollection(route.statements, defaults);
        pushCollection(route.effects, defaults);
        if (Array.isArray(route.steps)) {
          for (const step of route.steps) {
            if (!step || typeof step !== "object") continue;
            if (typeof step.sql === "string") out.push(...normalizeQueryEntry(step, defaults));
            pushCollection(step.effects, defaults);
            pushCollection(step.queries, defaults);
          }
        }
      }
    }
  }

  pushCollection(opts.extraQueries);

  let source = typeof irOrSpec?.source === "string" ? irOrSpec.source : null;
  const sourcePath = opts.sourcePath || irOrSpec?.sourcePath || irOrSpec?.filePath || null;
  if (!source && typeof sourcePath === "string" && sourcePath.trim()) {
    try {
      source = fs.readFileSync(sourcePath, "utf8");
    } catch {
      source = null;
    }
  }
  if (source) {
    out.push(...extractQueriesFromBloodSource(source));
  }

  return { queries: out, source };
}

function collectTables(irOrSpec, opts, source) {
  const raw =
    (Array.isArray(opts.tables) && opts.tables.length > 0 && opts.tables) ||
    (Array.isArray(irOrSpec?.tables) && irOrSpec.tables.length > 0 && irOrSpec.tables) ||
    (Array.isArray(irOrSpec?.service?.tables) && irOrSpec.service.tables.length > 0 && irOrSpec.service.tables) ||
    (Array.isArray(irOrSpec?.state?.tables) && irOrSpec.state.tables.length > 0 && irOrSpec.state.tables) ||
    null;
  if (raw) return raw;
  if (source) return extractTablesFromSource(source);
  return [];
}

function loadMigrationSql(entry, baseDir) {
  if (typeof entry === "string") {
    const trimmed = entry.trim();
    const looksLikeSql =
      trimmed.includes("\n") ||
      /^(CREATE|ALTER|DROP|INSERT|UPDATE|DELETE|PRAGMA|BEGIN|WITH)\b/i.test(trimmed);
    if (looksLikeSql) {
      return { name: "inline_migration", sql: entry };
    }
    const resolved = baseDir ? path.resolve(baseDir, trimmed) : path.resolve(trimmed);
    return { name: trimmed, sql: fs.readFileSync(resolved, "utf8") };
  }
  if (entry && typeof entry === "object") {
    if (typeof entry.sql === "string") {
      return { name: entry.name || entry.id || entry.path || "inline_migration", sql: entry.sql };
    }
    if (typeof entry.path === "string") {
      const resolved = baseDir ? path.resolve(baseDir, entry.path) : path.resolve(entry.path);
      return { name: entry.name || entry.id || entry.path, sql: fs.readFileSync(resolved, "utf8") };
    }
  }
  throw new Error(`Invalid migration entry: ${String(entry)}`);
}

/** @param {{ route?: string | null, queryName?: string | null, binding?: string | null, sql?: string, sqliteError: string, line?: number, extra?: Record<string, any> }} args */
function makeDiagnostic({
  route = null,
  queryName = null,
  binding = null,
  sql = "",
  sqliteError,
  line = undefined,
  extra = undefined,
}) {
  const snippet = sqlSnippet(sql);
  const label = [route, queryName].filter(Boolean).join(" ") || "sql";
  return {
    code: SQL_PREPARE_INVALID,
    severity: "error",
    route,
    queryName,
    binding,
    sqlSnippet: snippet,
    sqliteError: String(sqliteError || "Unknown SQLite error"),
    message: `[${SQL_PREPARE_INVALID}] ${label}: ${sqliteError}`,
    ...(line !== undefined ? { line } : {}),
    ...(extra && typeof extra === "object" ? extra : {}),
  };
}

/**
 * Inspects explicit `INSERT INTO tbl (c1, c2, ...) VALUES (...)` statements against
 * the live SQLite schema to catch missing `NOT NULL` columns that have no DEFAULT
 * (which SQLite `prepare()` alone does not reject until `run()`).
 */
function checkInsertNotNullConsistency(db, sql, tableInfoCache) {
  const cleaned = stripSqlCommentsAndLiterals(sql).trim();
  const match =
    /^INSERT(?:\s+OR\s+(?:IGNORE|REPLACE|ABORT|ROLLBACK|FAIL))?\s+INTO\s+(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*))\s*\(([^)]+)\)\s*(?:VALUES|SELECT|WITH)\b/i.exec(
      cleaned
    );
  if (!match) return null;
  const tableName = match[1] || match[2];
  const rawCols = match[3]
    .split(",")
    .map((c) => c.trim().replace(/^"(.*)"$/, "$1").toLowerCase())
    .filter(Boolean);
  const providedCols = new Set(rawCols);

  let info = tableInfoCache.get(tableName.toLowerCase());
  if (!info) {
    try {
      const escaped = `"${tableName.replace(/"/g, '""')}"`;
      info = db.prepare(`PRAGMA table_info(${escaped})`).all();
      tableInfoCache.set(tableName.toLowerCase(), info);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(info) || info.length === 0) return null;

  for (const col of info) {
    const colName = String(col.name || "");
    const isNotNull = Number(col.notnull) === 1;
    const hasDefault = col.dflt_value !== null && col.dflt_value !== undefined;
    const isIntegerRowidPk =
      Number(col.pk) === 1 && String(col.type || "").toUpperCase() === "INTEGER";
    if (isNotNull && !hasDefault && !isIntegerRowidPk && !providedCols.has(colName.toLowerCase())) {
      return `NOT NULL column '${tableName}.${colName}' has no DEFAULT and is omitted from INSERT column list`;
    }
  }
  return null;
}

const SQL_FROM_CLAUSE_END_KEYWORDS = new Set([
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
const SQL_UPDATE_CONFLICT_KEYWORDS = new Set(["rollback", "abort", "replace", "fail", "ignore"]);
const SQL_TABLE_PREFIX_KEYWORDS = new Set(["if", "not", "exists"]);
const HANDLER_DDL_FORBIDDEN_RE = /\b(DROP|ALTER|CREATE|PRAGMA|ATTACH|DETACH|VACUUM|REINDEX)\b/i;

function scanHandlerSqlSecurity(sqlStr) {
  let expectTableIdent = false;
  let afterUpdate = false;
  let afterUpdateOr = false;
  let afterTable = false;
  let fromDepthMask = 0n;
  let parenDepth = 0;
  let i = 0;
  while (i < sqlStr.length) {
    const ch = sqlStr[i];
    const next = sqlStr[i + 1];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < sqlStr.length && sqlStr[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < sqlStr.length && !(sqlStr[i] === "*" && sqlStr[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === "'") {
      if (expectTableIdent) {
        return "Single-quoted SQLite table identifiers are forbidden";
      }
      afterUpdate = false;
      afterUpdateOr = false;
      afterTable = false;
      i++;
      let closed = false;
      while (i < sqlStr.length) {
        if (sqlStr[i] === "'") {
          if (sqlStr[i + 1] === "'") i += 2;
          else {
            i++;
            closed = true;
            break;
          }
        } else {
          i++;
        }
      }
      if (!closed) return "Unterminated string literal in SQL";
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
          inner += sqlStr[i];
          i++;
        }
      }
      if (!closed) return "Unterminated quoted identifier in SQL";
      if (/^_?bw_/i.test(inner)) {
        return "Access to reserved internal runtime SQLite tables (bw_* / _bw_*) is forbidden";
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
        inner += sqlStr[i];
        i++;
      }
      if (!closed) return "Unterminated bracketed identifier in SQL";
      if (/^_?bw_/i.test(inner)) {
        return "Access to reserved internal runtime SQLite tables (bw_* / _bw_*) is forbidden";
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
        return "SQL parenthesis nesting exceeds limit of 63";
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
      while (i < sqlStr.length && /[A-Za-z0-9_]/.test(sqlStr[i])) i++;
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
      } else if (afterUpdateOr && SQL_UPDATE_CONFLICT_KEYWORDS.has(kw)) {
        expectTableIdent = true;
        afterUpdate = false;
        afterUpdateOr = false;
        afterTable = false;
      } else if (kw === "table") {
        expectTableIdent = true;
        afterUpdate = false;
        afterUpdateOr = false;
        afterTable = true;
      } else if (afterTable && SQL_TABLE_PREFIX_KEYWORDS.has(kw)) {
        expectTableIdent = true;
        afterUpdate = false;
        afterUpdateOr = false;
      } else {
        if (SQL_FROM_CLAUSE_END_KEYWORDS.has(kw)) {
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
  return null;
}

/**
 * Verifies all declared tables, system schemas, optional migrations, and static SQL
 * statements against a fresh in-memory `node:sqlite` `DatabaseSync(":memory:")`.
 *
 * @param {object} irOrSpec - Parsed BloodSpec IR, printed service config, or spec object.
 * @param {object} [opts]
 * @param {boolean} [opts.strict] - Fail with `blocked: true` if `node:sqlite` is unavailable.
 * @param {string} [opts.profile] - Service profile override (e.g. `"verified"` implies strict).
 * @param {Array<string|{sql?:string,path?:string,name?:string,id?:string}>} [opts.migrations]
 * @param {string} [opts.migrationsDir] - Base directory for relative migration paths.
 * @param {Array<string|object>} [opts.extraQueries] - Additional static SQL statements to verify.
 * @param {Array<object>} [opts.tables] - Explicit `@bloodworker.table` specs override.
 * @param {string} [opts.sourcePath] - Path to `.blood` source file to scan for static SQL calls.
 * @returns {{ ok: boolean, diagnostics: Array<object>, preparedCount: number, skipped?: boolean, blocked?: boolean, reason?: string }}
 */
export function verifyServiceSqlSync(irOrSpec = {}, opts = {}) {
  const profile = String(opts.profile ?? irOrSpec?.profile ?? irOrSpec?.service?.profile ?? "").toLowerCase();
  const isStrict = Boolean(opts.strict) || profile === "verified";

  let DatabaseSync;
  try {
    DatabaseSync = loadDatabaseSync();
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    if (isStrict) {
      return {
        ok: false,
        blocked: true,
        skipped: false,
        reason: "node_sqlite_unavailable",
        diagnostics: [
          makeDiagnostic({
            sqliteError: `node:sqlite unavailable under strict/verified profile: ${errMsg}`,
          }),
        ],
        preparedCount: 0,
      };
    }
    return {
      ok: true,
      skipped: true,
      reason: "node_sqlite_unavailable",
      diagnostics: [],
      preparedCount: 0,
    };
  }

  const diagnostics = [];
  let preparedCount = 0;
  const db = new DatabaseSync(":memory:");

  try {
    db.exec("PRAGMA foreign_keys = ON;");
    db.exec(SYSTEM_SCHEMA_SQL);

    const { queries, source } = collectQueries(irOrSpec, opts);
    const tables = collectTables(irOrSpec, opts, source);

    // Execute declared @bloodworker.table DDLs and indexes (including UNIQUE indexes)
    for (const tbl of tables) {
      if (!tbl || typeof tbl !== "object" || !tbl.name || !SQL_IDENT_SAFE_RE.test(tbl.name)) {
        continue;
      }
      if (!Array.isArray(tbl.columns) || tbl.columns.length === 0) {
        diagnostics.push(
          makeDiagnostic({
            queryName: `table:${tbl.name}`,
            sql: `CREATE TABLE ${tbl.name}`,
            sqliteError: `Table '${tbl.name}' declares zero columns`,
          })
        );
        continue;
      }
      const createSql = buildCreateTableSql(tbl);
      try {
        db.exec(createSql);
      } catch (err) {
        diagnostics.push(
          makeDiagnostic({
            queryName: `table:${tbl.name}`,
            sql: createSql,
            sqliteError: err instanceof Error ? err.message : String(err),
          })
        );
        continue;
      }
      for (const idxSql of buildTableIndexSqls(tbl)) {
        try {
          db.exec(idxSql);
        } catch (err) {
          diagnostics.push(
            makeDiagnostic({
              queryName: `index:${tbl.name}`,
              sql: idxSql,
              sqliteError: err instanceof Error ? err.message : String(err),
            })
          );
        }
      }
    }

    // Apply ordered migration SQL files / inline SQL
    let migrations = Array.isArray(opts.migrations) ? opts.migrations : [];
    if (
      !Array.isArray(opts.migrations) &&
      typeof opts.migrationsDir === "string" &&
      opts.migrationsDir.trim() &&
      fs.existsSync(opts.migrationsDir) &&
      fs.statSync(opts.migrationsDir).isDirectory()
    ) {
      migrations = fs
        .readdirSync(opts.migrationsDir)
        .filter((name) => name.endsWith(".sql"))
        .sort()
        .filter((name) => !(name === "0001_init.sql" && tables.length > 0))
        .map((name) => path.join(opts.migrationsDir, name));
    }
    for (let i = 0; i < migrations.length; i++) {
      let mig;
      try {
        mig = loadMigrationSql(migrations[i], opts.migrationsDir || null);
      } catch (err) {
        diagnostics.push(
          makeDiagnostic({
            queryName: `migration[${i}]`,
            sql: String(migrations[i] ?? ""),
            sqliteError: err instanceof Error ? err.message : String(err),
          })
        );
        continue;
      }
      try {
        db.exec(mig.sql);
      } catch (err) {
        diagnostics.push(
          makeDiagnostic({
            queryName: `migration:${mig.name}`,
            sql: mig.sql,
            sqliteError: err instanceof Error ? err.message : String(err),
          })
        );
      }
    }

    // Prepare & verify every static SQL query
    const tableInfoCache = new Map();
    for (let i = 0; i < queries.length; i++) {
      const q = queries[i];
      const rawSql = String(q.sql ?? "").trim().replace(/;+\s*$/, "");
      if (!rawSql) {
        diagnostics.push(
          makeDiagnostic({
            route: q.route ?? null,
            queryName: q.queryName ?? `query[${i}]`,
            binding: q.binding ?? null,
            sql: "",
            sqliteError: "Empty SQL statement",
            line: q.line,
          })
        );
        continue;
      }

      const strippedForInternalCheck = stripSqlCommentsAndLiterals(rawSql);
      const secErr = scanHandlerSqlSecurity(rawSql);
      if (secErr) {
        diagnostics.push(
          makeDiagnostic({
            route: q.route ?? null,
            queryName: q.queryName ?? `query[${i}]`,
            binding: q.binding ?? null,
            sql: rawSql,
            sqliteError: secErr,
            line: q.line,
          })
        );
        continue;
      }
      if (/\b_?bw_[a-z0-9_]+\b/i.test(strippedForInternalCheck)) {
        diagnostics.push(
          makeDiagnostic({
            route: q.route ?? null,
            queryName: q.queryName ?? `query[${i}]`,
            binding: q.binding ?? null,
            sql: rawSql,
            sqliteError: "Access to reserved internal runtime SQLite tables (bw_* / _bw_*) is forbidden",
            line: q.line,
          })
        );
        continue;
      }
      if (HANDLER_DDL_FORBIDDEN_RE.test(strippedForInternalCheck)) {
        diagnostics.push(
          makeDiagnostic({
            route: q.route ?? null,
            queryName: q.queryName ?? `query[${i}]`,
            binding: q.binding ?? null,
            sql: rawSql,
            sqliteError: "Runtime DDL/PRAGMA/ATTACH statements are forbidden in handler SQL",
            line: q.line,
          })
        );
        continue;
      }

      const placeholderCount = countSqlPlaceholders(rawSql);
      if (placeholderCount > MAX_SQLITE_BOUND_PARAMS) {
        diagnostics.push(
          makeDiagnostic({
            route: q.route ?? null,
            queryName: q.queryName ?? `query[${i}]`,
            binding: q.binding ?? null,
            sql: rawSql,
            sqliteError: `SQLite placeholder count (${placeholderCount}) exceeds limit of ${MAX_SQLITE_BOUND_PARAMS}`,
            line: q.line,
            extra: { placeholderCount, maxBoundParams: MAX_SQLITE_BOUND_PARAMS },
          })
        );
      }

      if (q.paramCount !== undefined && q.paramCount !== null) {
        if (q.paramCount > MAX_SQLITE_BOUND_PARAMS && q.paramCount !== placeholderCount) {
          diagnostics.push(
            makeDiagnostic({
              route: q.route ?? null,
              queryName: q.queryName ?? `query[${i}]`,
              binding: q.binding ?? null,
              sql: rawSql,
              sqliteError: `Declared bound param count (${q.paramCount}) exceeds limit of ${MAX_SQLITE_BOUND_PARAMS}`,
              line: q.line,
              extra: { actualParams: q.paramCount, maxBoundParams: MAX_SQLITE_BOUND_PARAMS },
            })
          );
        }
        if (placeholderCount !== q.paramCount) {
          diagnostics.push(
            makeDiagnostic({
              route: q.route ?? null,
              queryName: q.queryName ?? `query[${i}]`,
              binding: q.binding ?? null,
              sql: rawSql,
              sqliteError: `Placeholder count (${placeholderCount}) does not match declared bound param count (${q.paramCount})`,
              line: q.line,
              extra: { expectedParams: placeholderCount, actualParams: q.paramCount },
            })
          );
        }
      }

      try {
        db.prepare(rawSql);
        preparedCount++;
      } catch (err) {
        diagnostics.push(
          makeDiagnostic({
            route: q.route ?? null,
            queryName: q.queryName ?? `query[${i}]`,
            binding: q.binding ?? null,
            sql: rawSql,
            sqliteError: err instanceof Error ? err.message : String(err),
            line: q.line,
          })
        );
        continue;
      }

      // Check explicit INSERT NOT NULL column coverage
      const notNullErr = checkInsertNotNullConsistency(db, rawSql, tableInfoCache);
      if (notNullErr) {
        diagnostics.push(
          makeDiagnostic({
            route: q.route ?? null,
            queryName: q.queryName ?? `query[${i}]`,
            binding: q.binding ?? null,
            sql: rawSql,
            sqliteError: notNullErr,
            line: q.line,
          })
        );
      }
    }
  } finally {
    db.close();
  }

  return {
    ok: diagnostics.length === 0,
    diagnostics,
    preparedCount,
  };
}

/**
 * Async wrapper around `verifyServiceSqlSync` for backwards compatibility.
 * @param {object} [irOrSpec]
 * @param {object} [opts]
 * @returns {Promise<{ ok: boolean, diagnostics: Array<object>, preparedCount: number, skipped?: boolean, blocked?: boolean, reason?: string }>}
 */
export async function verifyServiceSql(irOrSpec = {}, opts = {}) {
  return verifyServiceSqlSync(irOrSpec, opts);
}
