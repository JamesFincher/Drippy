/**
 * Independent SQLite State Observer using Node's built-in `node:sqlite` (`DatabaseSync`).
 *
 * Inspects Miniflare persistence directories directly on disk (supporting both
 * Miniflare v5 `do/...`, `d1/...`, `kv/...`, `r2/...` and legacy `v3/do/...`, `v3/d1/...`
 * layouts) completely independently of Worker HTTP responses.
 */
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

function classifySqliteRelPath(relPath) {
  const normalized = relPath.split(path.sep).join("/");
  const stripped = normalized.startsWith("v3/") ? normalized.slice(3) : normalized;
  const parts = stripped.split("/");
  const top = parts[0] || "";
  const fileName = parts[parts.length - 1] || "";
  const isMetadata = fileName === "metadata.sqlite";

  let kind = "other";
  if (top === "do") kind = "do";
  else if (top === "d1") kind = "d1";
  else if (top === "kv") kind = "kv";
  else if (top === "r2") kind = "r2";
  else if (top === "cache") kind = "cache";

  const namespace = parts.length >= 3 ? parts[1] : null;
  return { kind, namespace, isMetadata, normalized };
}

function quoteIdent(ident) {
  return `"${String(ident).replace(/"/g, '""')}"`;
}

function toPlainObject(row) {
  if (!row || typeof row !== "object") return row;
  const out = {};
  for (const key of Object.keys(row)) {
    out[key] = row[key];
  }
  return out;
}

/**
 * Recursively locates persisted `.sqlite` files under `persistDir`.
 *
 * @param {string} persistDir
 * @param {{ kind?: string | string[], includeMetadata?: boolean, includeCache?: boolean, namespace?: string }} [opts]
 */
export function findSqliteFiles(persistDir, opts = {}) {
  const resolved = path.resolve(persistDir);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return [];
  }

  const includeMetadata = opts.includeMetadata === true;
  const includeCache = opts.includeCache === true;
  const kindFilter = opts.kind
    ? new Set(Array.isArray(opts.kind) ? opts.kind : [opts.kind])
    : null;
  const nsFilter = typeof opts.namespace === "string" && opts.namespace ? opts.namespace : null;

  const results = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absPath);
      } else if (entry.isFile() && entry.name.endsWith(".sqlite")) {
        const relPath = path.relative(resolved, absPath).split(path.sep).join("/");
        const meta = classifySqliteRelPath(relPath);
        if (!includeMetadata && meta.isMetadata) continue;
        if (!includeCache && meta.kind === "cache") continue;
        if (kindFilter && !kindFilter.has(meta.kind)) continue;
        if (nsFilter && meta.namespace !== nsFilter) continue;

        const stat = fs.statSync(absPath);
        results.push({
          absPath,
          relPath: meta.normalized,
          kind: meta.kind,
          namespace: meta.namespace,
          isMetadata: meta.isMetadata,
          sizeBytes: stat.size,
        });
      }
    }
  };

  walk(resolved);
  results.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return results;
}

/**
 * Opens a SQLite file read-only via `node:sqlite` (`DatabaseSync`) and reads
 * all tables, their columns, and their rows.
 *
 * @param {string} sqlitePath
 * @param {{ includeInternal?: boolean }} [opts]
 */
export function readAllTables(sqlitePath, opts = {}) {
  const resolved = path.resolve(sqlitePath);
  const includeInternal = opts.includeInternal === true;
  const db = new DatabaseSync(resolved, { readOnly: true });
  try {
    const rawTables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name ASC")
      .all();

    const tables = {};
    for (const row of rawTables) {
      const tableName = String(row.name || "");
      if (!tableName) continue;
      if (!includeInternal && (tableName.startsWith("sqlite_") || tableName.startsWith("_cf_"))) {
        continue;
      }

      const quoted = quoteIdent(tableName);
      const colInfo = db.prepare(`PRAGMA table_info(${quoted})`).all();
      const columns = colInfo.map((c) => String(c.name));
      const rows = db.prepare(`SELECT * FROM ${quoted}`).all().map(toPlainObject);

      tables[tableName] = {
        columns,
        rows,
        rowCount: rows.length,
      };
    }

    return {
      sqlitePath: resolved,
      tableNames: Object.keys(tables),
      tables,
    };
  } finally {
    db.close();
  }
}

/**
 * Searches persisted SQLite databases under `persistDir` (defaulting to `do` and `d1`
 * non-metadata files) for all tables matching `tableName` and returns their rows.
 *
 * @param {string} persistDir
 * @param {string} tableName
 * @param {{ kind?: string | string[], namespace?: string, includeMetadata?: boolean, includeInternal?: boolean }} [opts]
 */
export function queryPersistTables(persistDir, tableName, opts = {}) {
  if (typeof tableName !== "string" || !tableName.trim()) {
    throw new Error("queryPersistTables requires a non-empty tableName");
  }
  const target = tableName.trim();
  const files = findSqliteFiles(persistDir, {
    kind: opts.kind || ["do", "d1"],
    namespace: opts.namespace,
    includeMetadata: opts.includeMetadata === true,
    includeCache: false,
  });

  const matches = [];
  for (const file of files) {
    const inspected = readAllTables(file.absPath, {
      includeInternal: opts.includeInternal === true || target.startsWith("_cf_"),
    });
    const tbl = inspected.tables[target];
    if (!tbl) continue;
    matches.push({
      sqlitePath: file.absPath,
      relPath: file.relPath,
      kind: file.kind,
      namespace: file.namespace,
      tableName: target,
      columns: tbl.columns,
      rows: tbl.rows,
      rowCount: tbl.rowCount,
    });
  }

  return matches;
}
