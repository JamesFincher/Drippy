/**
 * v2.1 Queue S (`v2.1/q-sql`) verification suite:
 *   1. `#4a / HF-04`: `cli/sql-verify.mjs` (`verifyServiceSql`)
 *   2. `#4b / HF-04`: Logical `rowsAffected` (`SELECT changes() AS n`) vs billing `rowsWritten`
 *   3. Round 1 fixes: `WA-05` WeakMap regex cache reuse, `CREATE UNIQUE INDEX`, `WITH` CTE tenant guard
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { verifyServiceSql } from "../../cli/sql-verify.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

// Register lightweight ESM hook matching tests/v2-state/state-v2.test.mjs so we can
// import TypeScript `runtime/worker/service-do.ts` and `service-sql-driver.ts` directly.
module.registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "virtual:cloudflare-workers", shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.(?:ts|mts|cts|js|mjs|cjs|json)$/.test(specifier) &&
      context.parentURL?.startsWith("file://")
    ) {
      const parentPath = fileURLToPath(context.parentURL);
      const candidateTs = path.resolve(path.dirname(parentPath), `${specifier}.ts`);
      if (fs.existsSync(candidateTs)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      const candidateDts = path.resolve(path.dirname(parentPath), `${specifier}.d.ts`);
      if (fs.existsSync(candidateDts)) {
        return nextResolve(`${specifier}.d.ts`, context);
      }
    }
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual:cloudflare-workers") {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          export class DurableObject {
            constructor(ctx, env) {
              this.ctx = ctx;
              this.env = env;
            }
          }
        `,
      };
    }
    if (url.endsWith("/runtime/worker/wasm-bridge-core.ts")) {
      return {
        format: "module",
        shortCircuit: true,
        source: `
          const encoder = new TextEncoder();
          export const PRINTED_CONTENT_TYPES = ["application/json", "text/plain"];
          export function methodToCode(m) {
            const u = String(m || "GET").toUpperCase();
            if (u === "GET") return 1;
            if (u === "POST") return 2;
            if (u === "PUT") return 3;
            if (u === "DELETE") return 4;
            if (u === "PATCH") return 5;
            return 0;
          }
          let activePolicyKernel = null;
          export function setRegisteredPrintedWasmModule() {}
          export function setActivePrintedPolicyKernel(k) { activePolicyKernel = k; }
          export function getActivePrintedPolicyKernel() { return activePolicyKernel; }
          export function evaluateHttpGuardPolicy() { return null; }
          export class PrintedWasmKernel {
            constructor(mod) { this.mod = mod; this.isPoisoned = false; }
            hasServicePolicy() { return false; }
            callServicePolicyRaw() { return null; }
            openapiBytes() { return encoder.encode("{}"); }
            llmsBytes() { return encoder.encode("# llms"); }
            agentCardBytes() { return encoder.encode("{}"); }
            docsHtmlBytes() { return encoder.encode("<html></html>"); }
            benchRouter() { return { ops_per_sec: 1 }; }
            routeMeta() { return { routeIdx: 0, tier: 1, isIdempotent: true, hmacSecretIdx: -1 }; }
            capOutcome() { return { kind: "done", status: 200, bodyBytes: new Uint8Array(0) }; }
            execOnce(frame) {
              const driver = globalThis.__DRIPPY_SQL_V21_DRIVER__;
              if (!driver || typeof driver.execOnce !== "function") {
                throw new Error("No mock driver registered for execOnce");
              }
              return driver.execOnce(frame);
            }
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const { DrippyServiceDO, registerServiceConfig, registerServiceWasm, registerSqlDriver } = await import(
  "../../runtime/worker/service-do.ts"
);
const { defaultServiceSqlDriver } = await import("../../runtime/worker/service-sql-driver.ts");
registerSqlDriver(defaultServiceSqlDriver);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeBaseConfig(overrides = {}) {
  return {
    serviceName: "sql-v21-test",
    serviceVersion: "2.1.0",
    profile: "verified",
    useCors: false,
    corsOrigin: "*",
    useTiming: false,
    useReqId: false,
    useCompress: false,
    hasAssets: false,
    hmacSecrets: [],
    mcpToolMeta: {},
    extractedHeaders: [],
    shardRoutes: [],
    tables: [
      {
        name: "items",
        scope: "do",
        owner: "service",
        shardKey: null,
        columns: [
          { name: "id", type: "str" },
          { name: "sku", type: "str" },
          { name: "tenant_id", type: "str" },
          { name: "qty", type: "i64" },
        ],
        unique: [["tenant_id", "sku"]],
      },
      {
        name: "tenant_orders",
        scope: "shard",
        owner: "tenant",
        shardKey: "tenant_id",
        columns: [
          { name: "id", type: "str" },
          { name: "tenant_id", type: "str" },
          { name: "amount", type: "i64" },
        ],
      },
    ],
    bindings: [{ kind: "sqlite", name: "LOCAL_SQL" }],
    ...overrides,
  };
}

function makeBaseDoReq(overrides = {}) {
  return {
    method: "POST",
    methodCode: 2,
    pathname: "/v1/sql-test",
    principal: "agent_1",
    scope: 2,
    maxBudget: 100,
    dryRun: false,
    simulate: false,
    approvalVerified: false,
    webhookVerified: false,
    idempotencyKey: "",
    routeIsIdempotent: true,
    routeTier: 1,
    routeRequiresHmac: false,
    canonicalRequestHash: "hash_sql_v21",
    allowedCaps: 0xffff,
    isLocalDev: true,
    resolvedShard: null,
    windowMs: 60_000,
    idempTtlMs: 60_000,
    maxIdempRows: 100,
    maxBudgetPrincipals: 100,
    pathBytes: encoder.encode("/v1/sql-test"),
    queryBytes: new Uint8Array(0),
    headersBytes: new Uint8Array(0),
    cookiesBytes: new Uint8Array(0),
    principalBytes: encoder.encode("agent_1"),
    bodyBytes: encoder.encode("{}"),
    ...overrides,
  };
}

function createSqliteDoHarness(env = {}, options = {}) {
  const db = new DatabaseSync(":memory:");
  let txDepth = 0;

  const sql = {
    exec(query, ...params) {
      const trimmed = query.trim();
      if (options.disableChangesFn && /^SELECT\s+changes\(\)/i.test(trimmed)) {
        throw new Error("no such function: changes");
      }
      const looksMultiStmt =
        /;\s*\S/.test(trimmed) &&
        /^(CREATE|DROP|ALTER|PRAGMA)\b/i.test(trimmed) &&
        params.length === 0;
      if (looksMultiStmt) {
        db.exec(trimmed);
        return { rowsWritten: 0, toArray: () => [] };
      }
      const stmt = db.prepare(trimmed);
      const isSelect = /^(SELECT|PRAGMA|WITH)\b/i.test(trimmed) && !/\b(INSERT|UPDATE|DELETE)\b/i.test(trimmed);
      if (isSelect) {
        const rows = stmt.all(...params).map((r) => ({ ...r }));
        return { rowsWritten: 0, toArray: () => rows };
      }
      const res = stmt.run(...params);
      const actualChanges = Number(res.changes ?? 0);
      const overrideWritten =
        typeof options.rowsWrittenFor === "function" ? options.rowsWrittenFor(trimmed, actualChanges) : undefined;
      const rowsWritten = overrideWritten !== undefined ? overrideWritten : actualChanges;
      const cursor = {
        rowsWritten,
        ...(options.omitCursorChanges ? {} : { changes: actualChanges }),
        toArray: () => [],
      };
      return cursor;
    },
    get databaseSize() {
      return 0;
    },
  };

  const storage = {
    sql,
    transactionSync(fn) {
      const sp = `sp_${++txDepth}`;
      db.exec(`SAVEPOINT ${sp}`);
      try {
        const result = fn();
        db.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        try {
          db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
          db.exec(`RELEASE SAVEPOINT ${sp}`);
        } catch {
          // ignore
        }
        throw err;
      }
    },
  };

  const doInst = new DrippyServiceDO({ storage }, env);
  return { db, sql, storage, doInst };
}

function makeSqlDriverCtx(sql, config, env = {}) {
  return {
    env,
    sql,
    config,
    kernel: {
      hasServicePolicy: () => false,
      callServicePolicyRaw: () => null,
    },
    schemaBytes: encoder.encode("{}"),
    transactionSync(fn) {
      return fn();
    },
  };
}

// ---------------------------------------------------------------------------
// 1. `#4a / HF-04`: Build-time node:sqlite DatabaseSync(":memory:") verifier
// ---------------------------------------------------------------------------
describe("1. cli/sql-verify.mjs (#4a / HF-04)", () => {
  test("valid tables, system schemas, migrations, and static queries prepare cleanly", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "drippy-sql-verify-"));
    const migPath = path.join(tmpDir, "001_add_notes.sql");
    fs.writeFileSync(
      migPath,
      "ALTER TABLE orders ADD COLUMN notes TEXT NOT NULL DEFAULT '';\n",
      "utf8"
    );
    try {
      const res = await verifyServiceSql(
        {
          profile: "verified",
          tables: [
            {
              name: "orders",
              scope: "shard",
              owner: "tenant",
              shardKey: "tenant_id",
              columns: [
                { name: "id", type: "str" },
                { name: "tenant_id", type: "str" },
                { name: "sku", type: "str" },
                { name: "amount", type: "i64" },
              ],
              unique: [["tenant_id", "sku"]],
            },
          ],
          routes: [
            {
              method: "GET",
              path: "/v1/orders",
              queries: [
                {
                  name: "list_orders",
                  sql: "SELECT id, sku, amount, notes FROM orders WHERE tenant_id = ? AND sku != '?' ORDER BY id ASC",
                  params: ["tenant-a"],
                },
              ],
            },
            {
              method: "POST",
              path: "/v1/orders",
              effects: [
                {
                  op: "sql_batch",
                  binding: "LOCAL_SQL",
                  statements: [
                    {
                      sql: "INSERT INTO orders (id, tenant_id, sku, amount) VALUES (?, ?, ?, ?)",
                      params: ["o1", "tenant-a", "sku-1", 100],
                    },
                    {
                      sql: "SELECT id, operation_id, event_name FROM drippy_outbox WHERE status = ? -- ignore ?",
                      params: ["pending"],
                    },
                  ],
                },
              ],
            },
          ],
          queries: {
            check_journal: "SELECT operation_id, trace_id FROM drippy_effect_journal WHERE tenant_id = ?",
            check_idemp: "SELECT scope_key, request_hash FROM drippy_idempotency WHERE scope_key = ?",
            check_budgets: "SELECT principal, remaining FROM drippy_budgets WHERE principal = ?",
          },
        },
        { migrations: [migPath] }
      );
      assert.equal(res.ok, true, JSON.stringify(res.diagnostics, null, 2));
      assert.equal(res.diagnostics.length, 0);
      assert.equal(res.preparedCount, 6);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("bad column emits SQL_PREPARE_INVALID with route, queryName, sqlSnippet, and sqliteError", async () => {
    const res = await verifyServiceSql({
      tables: [
        {
          name: "orders",
          scope: "global",
          columns: [
            { name: "id", type: "str" },
            { name: "amount", type: "i64" },
          ],
        },
      ],
      routes: [
        {
          method: "GET",
          path: "/v1/orders/{id}",
          queries: [
            {
              name: "get_order",
              sql: "SELECT id, nonexistent_col FROM orders WHERE id = ?",
              params: ["ord-1"],
            },
          ],
        },
      ],
    });
    assert.equal(res.ok, false);
    assert.equal(res.diagnostics.length, 1);
    const d = res.diagnostics[0];
    assert.equal(d.code, "SQL_PREPARE_INVALID");
    assert.equal(d.route, "GET /v1/orders/{id}");
    assert.equal(d.queryName, "get_order");
    assert.ok(d.sqlSnippet.includes("nonexistent_col"));
    assert.match(d.sqliteError, /no such column/i);
  });

  test("wrong '?' param arity and >100 bound params emit SQL_PREPARE_INVALID", async () => {
    const manyPlaceholders = Array.from({ length: 101 }, () => "?").join(", ");
    const res = await verifyServiceSql(
      {
        tables: [
          {
            name: "orders",
            scope: "global",
            columns: [
              { name: "id", type: "str" },
              { name: "tenant_id", type: "str" },
              { name: "amount", type: "i64" },
            ],
          },
        ],
      },
      {
        extraQueries: [
          {
            route: "POST /v1/orders",
            queryName: "arity_mismatch",
            sql: "SELECT id FROM orders WHERE tenant_id = ? AND amount = ?",
            params: ["tenant-a"],
          },
          {
            route: "POST /v1/orders",
            queryName: "too_many_params",
            sql: `SELECT id FROM orders WHERE id IN (${manyPlaceholders})`,
            params: Array.from({ length: 101 }, (_, i) => `id_${i}`),
          },
        ],
      }
    );
    assert.equal(res.ok, false);
    assert.equal(res.diagnostics.length, 2);
    assert.equal(res.diagnostics[0].code, "SQL_PREPARE_INVALID");
    assert.equal(res.diagnostics[0].queryName, "arity_mismatch");
    assert.match(res.diagnostics[0].sqliteError, /Placeholder count \(2\).*bound param count \(1\)/i);

    assert.equal(res.diagnostics[1].code, "SQL_PREPARE_INVALID");
    assert.equal(res.diagnostics[1].queryName, "too_many_params");
    assert.match(res.diagnostics[1].sqliteError, /exceeds limit of 100/i);
  });

  test("explicit INSERT missing NOT NULL column without default emits SQL_PREPARE_INVALID", async () => {
    const res = await verifyServiceSql(
      {
        tables: [
          {
            name: "orders",
            scope: "global",
            columns: [
              { name: "id", type: "str" },
              { name: "tenant_id", type: "str" },
              { name: "amount", type: "i64" },
            ],
          },
        ],
      },
      {
        extraQueries: [
          {
            route: "POST /v1/orders",
            queryName: "insert_missing_notnull",
            sql: "INSERT INTO orders (id, amount) VALUES (?, ?)",
            params: ["o1", 42],
          },
        ],
      }
    );
    assert.equal(res.ok, false);
    assert.equal(res.diagnostics.length, 1);
    assert.equal(res.diagnostics[0].code, "SQL_PREPARE_INVALID");
    assert.match(res.diagnostics[0].sqliteError, /NOT NULL column 'orders\.tenant_id'/i);
  });

  test("scans Blood source file for static SQL queries and verifies fulfillment example", async () => {
    const fulfillmentPath = path.join(
      REPO_ROOT,
      "examples",
      "verified-commerce-fabric",
      "services",
      "fulfillment",
      "service.blood"
    );
    const okRes = await verifyServiceSql({}, { sourcePath: fulfillmentPath });
    assert.equal(okRes.ok, true, JSON.stringify(okRes.diagnostics, null, 2));
    assert.ok(okRes.preparedCount >= 5, `expected >= 5 prepared queries, got ${okRes.preparedCount}`);

    // Bad Blood source snippet catches bad column + arity error
    const badRes = await verifyServiceSql({
      source: `
        // @drippy.table name="widgets" scope="global" fields="id:str,name:str,qty:i64"
        /// @drippy.route GET /v1/widgets/{id}
        pub fn handle_get(ctx: DrippyCtx) -> DrippyResp {
            let params = "[\\"\${id}\\"]"
            return drippy_await(
                drippy_sql_query("DB", "SELECT id, missing_col FROM widgets WHERE id = ? AND qty = ?", params)
            )
        }
      `,
    });
    assert.equal(badRes.ok, false);
    assert.ok(badRes.diagnostics.some((d) => d.code === "SQL_PREPARE_INVALID" && d.route === "GET /v1/widgets/{id}"));
    assert.ok(badRes.diagnostics.some((d) => /Placeholder count \(2\)/.test(d.sqliteError)));
    assert.ok(badRes.diagnostics.some((d) => /no such column/i.test(d.sqliteError)));
  });
});

// ---------------------------------------------------------------------------
// 2. `#4b / HF-04`: Separate logical rowsAffected from billing rowsWritten
// ---------------------------------------------------------------------------
describe("2. Separate logical rowsAffected from billing rowsWritten (#4b / HF-04)", () => {
  test("indexed INSERT returns rowsAffected === 1 even when DO billing rowsWritten === 3", () => {
    const cfg = makeBaseConfig();
    const { sql, db } = createSqliteDoHarness(
      {},
      {
        // Simulate Cloudflare DO billing counter charging 1 row + 2 secondary index writes
        rowsWrittenFor: (q) => (/^INSERT\b/i.test(q) ? 3 : 0),
        omitCursorChanges: true,
      }
    );
    const ctx = makeSqlDriverCtx(sql, cfg);
    const req = makeBaseDoReq();

    // 2a. sql_exec
    const execRes = defaultServiceSqlDriver.execPlannedSync(
      [
        {
          op: "sql_exec",
          table: "LOCAL_SQL",
          sql: "INSERT INTO items (id, sku, tenant_id, qty) VALUES (?, ?, ?, ?)",
          paramsJson: JSON.stringify(["i-1", "sku-a", "t-1", 5]),
          paramCount: 4,
        },
      ],
      null,
      req,
      ctx
    );
    assert.equal(execRes.ok, true);
    const execJson = JSON.parse(execRes.results[0]);
    assert.equal(execJson.ok, true);
    assert.equal(execJson.rowsAffected, 1);
    assert.equal(execJson.rowsWritten, 3);

    // 2b. sql_batch
    const batchRes = defaultServiceSqlDriver.execPlannedSync(
      [
        {
          op: "sql_exec",
          table: "__drippy_sql_batch__",
          sql: "LOCAL_SQL",
          paramsJson: JSON.stringify([
            {
              sql: "INSERT INTO items (id, sku, tenant_id, qty) VALUES (?, ?, ?, ?)",
              params: ["i-2", "sku-b", "t-1", 10],
              isQuery: false,
              requireChanges: true,
            },
          ]),
          paramCount: 4,
        },
      ],
      null,
      req,
      ctx
    );
    assert.equal(batchRes.ok, true);
    const batchJson = JSON.parse(batchRes.results[0]);
    assert.equal(batchJson.results[0].rowsAffected, 1);
    assert.equal(batchJson.results[0].rowsWritten, 3);
    assert.equal(batchJson.results[0].changes, 1);

    // 2c. outbox_enqueue
    const outboxRes = defaultServiceSqlDriver.execPlannedSync(
      [
        {
          op: "sql_exec",
          table: "__drippy_outbox_enqueue__",
          sql: "INSERT INTO drippy_outbox",
          paramsJson: JSON.stringify(["item.created", '{"id":"i-2"}']),
          paramCount: 2,
          targetId: "item.created",
        },
      ],
      null,
      req,
      ctx
    );
    assert.equal(outboxRes.ok, true);
    const outboxJson = JSON.parse(outboxRes.results[0]);
    assert.equal(outboxJson.rowsAffected, 1);
    assert.equal(outboxJson.rowsWritten, 3);

    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM items").get().c, 2);
  });

  test("require_changes checks logical rowsAffected (0), NOT billing rowsWritten (>0)", () => {
    const cfg = makeBaseConfig();
    const { sql, db } = createSqliteDoHarness(
      {},
      {
        // Simulate non-zero billing rowsWritten on a 0-row UPDATE
        rowsWrittenFor: (q) => (/^UPDATE\b/i.test(q) ? 2 : 1),
        omitCursorChanges: true,
      }
    );
    const ctx = makeSqlDriverCtx(sql, cfg);
    const req = makeBaseDoReq();

    const failRes = defaultServiceSqlDriver.execPlannedSync(
      [
        {
          op: "sql_exec",
          table: "__drippy_sql_batch__",
          sql: "LOCAL_SQL",
          paramsJson: JSON.stringify([
            {
              sql: "UPDATE items SET qty = ? WHERE id = ?",
              params: [99, "does-not-exist"],
              isQuery: false,
              requireChanges: true,
            },
          ]),
          paramCount: 2,
        },
      ],
      null,
      req,
      ctx
    );
    assert.equal(failRes.ok, false);
    assert.equal(failRes.status, 409);
    assert.equal(JSON.parse(decoder.decode(failRes.bodyBytes)).code, "SQL_CONDITION_UNMET");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM items").get().c, 0);
  });

  test("falls back to cursor.rowsWritten when mock shim lacks SELECT changes()", () => {
    const cfg = makeBaseConfig();
    const { sql } = createSqliteDoHarness(
      {},
      {
        disableChangesFn: true,
        rowsWrittenFor: (q) => (/^INSERT\b/i.test(q) ? 1 : 0),
        omitCursorChanges: true,
      }
    );
    const ctx = makeSqlDriverCtx(sql, cfg);
    const res = defaultServiceSqlDriver.execPlannedSync(
      [
        {
          op: "sql_exec",
          table: "LOCAL_SQL",
          sql: "INSERT INTO items (id, sku, tenant_id, qty) VALUES (?, ?, ?, ?)",
          paramsJson: JSON.stringify(["i-fb", "sku-fb", "t-1", 1]),
          paramCount: 4,
        },
      ],
      null,
      makeBaseDoReq(),
      ctx
    );
    assert.equal(res.ok, true);
    const json = JSON.parse(res.results[0]);
    assert.equal(json.rowsAffected, 1);
    assert.equal(json.rowsWritten, 1);
  });
});

// ---------------------------------------------------------------------------
// 3. Round 1 fixes: UNIQUE index, WITH CTE tenant guard, WA-05 WeakMap cache
// ---------------------------------------------------------------------------
describe("3. Round 1 fixes (UNIQUE index, WITH CTE tenant guard, WA-05 WeakMap cache)", () => {
  test("buildTableIndexSqls creates UNIQUE INDEX enforcing uniqueness in SQLite", () => {
    const cfg = makeBaseConfig();
    const { sql, db } = createSqliteDoHarness({});
    const ctx = makeSqlDriverCtx(sql, cfg);
    const req = makeBaseDoReq();

    const first = defaultServiceSqlDriver.execPlannedSync(
      [
        {
          op: "sql_exec",
          table: "LOCAL_SQL",
          sql: "INSERT INTO items (id, sku, tenant_id, qty) VALUES (?, ?, ?, ?)",
          paramsJson: JSON.stringify(["i-1", "dup-sku", "tenant-a", 1]),
          paramCount: 4,
        },
      ],
      null,
      req,
      ctx
    );
    assert.equal(first.ok, true);

    const idxList = db.prepare("PRAGMA index_list('items')").all();
    const uniqueIdx = idxList.find((idx) => Number(idx.unique) === 1 && String(idx.name).startsWith("uidx_items_"));
    assert.ok(uniqueIdx, `expected uidx_items_* unique index, got ${JSON.stringify(idxList)}`);

    // Duplicate (tenant_id, sku) must fail with UNIQUE constraint error
    const dup = defaultServiceSqlDriver.execPlannedSync(
      [
        {
          op: "sql_exec",
          table: "LOCAL_SQL",
          sql: "INSERT INTO items (id, sku, tenant_id, qty) VALUES (?, ?, ?, ?)",
          paramsJson: JSON.stringify(["i-2", "dup-sku", "tenant-a", 2]),
          paramCount: 4,
        },
      ],
      null,
      req,
      ctx
    );
    assert.equal(dup.ok, false);
    assert.match(decoder.decode(dup.bodyBytes), /UNIQUE constraint failed/i);
  });

  test("WITH CTE tenant guard blocks bypassing CTEs and allows tenant-filtered CTEs", () => {
    const cfg = makeBaseConfig();
    const { sql, db } = createSqliteDoHarness({});
    const ctx = makeSqlDriverCtx(sql, cfg);
    const tenantAReq = makeBaseDoReq({
      rpcContext: { tenantId: "tenant-a" },
      rpcTenantId: "tenant-a",
      resolvedShard: "tenant-a",
    });

    // Seed two tenants' orders
    const seed = defaultServiceSqlDriver.execPlannedSync(
      [
        {
          op: "sql_exec",
          table: "__drippy_sql_batch__",
          sql: "LOCAL_SQL",
          paramsJson: JSON.stringify([
            {
              sql: "INSERT INTO tenant_orders (id, tenant_id, amount) VALUES (?, ?, ?)",
              params: ["oa-1", "tenant-a", 100],
              isQuery: false,
              requireChanges: false,
            },
          ]),
          paramCount: 3,
        },
      ],
      "tenant-a",
      tenantAReq,
      ctx
    );
    assert.equal(seed.ok, true);
    db.prepare("INSERT INTO tenant_orders (id, tenant_id, amount) VALUES (?, ?, ?)").run("ob-1", "tenant-b", 999);

    // 3a. Bypass attempt: unfiltered CTE reading tenant_orders
    const bypass1 = defaultServiceSqlDriver.validateEffect(
      {
        domain: 1,
        opcode: 8,
        binding: "LOCAL_SQL",
        payload: {
          op: "sql_query",
          sql: "WITH t AS (SELECT * FROM tenant_orders) SELECT * FROM t",
          params: [],
        },
      },
      tenantAReq,
      ctx
    );
    assert.equal(bypass1.ok, false);
    assert.equal(bypass1.status, 403);
    assert.equal(JSON.parse(decoder.decode(bypass1.bodyBytes)).code, "TENANT_OWNERSHIP_VIOLATION");

    // 3b. Bypass attempt: unfiltered CTE even if outer query adds WHERE tenant_id = ?
    const bypass2 = defaultServiceSqlDriver.validateEffect(
      {
        domain: 1,
        opcode: 8,
        binding: "LOCAL_SQL",
        payload: {
          op: "sql_query",
          sql: "WITH t AS (SELECT id, tenant_id, amount FROM tenant_orders) SELECT * FROM t WHERE tenant_id = ?",
          params: ["tenant-a"],
        },
      },
      tenantAReq,
      ctx
    );
    assert.equal(bypass2.ok, false);
    assert.equal(bypass2.status, 403);
    assert.equal(JSON.parse(decoder.decode(bypass2.bodyBytes)).code, "TENANT_OWNERSHIP_VIOLATION");

    // 3c. Bypass attempt: filtered CTE joined with unfiltered main query referencing tenant_orders
    const bypass3 = defaultServiceSqlDriver.validateEffect(
      {
        domain: 1,
        opcode: 8,
        binding: "LOCAL_SQL",
        payload: {
          op: "sql_query",
          sql: "WITH t AS (SELECT id FROM tenant_orders WHERE tenant_id = ?) SELECT * FROM tenant_orders JOIN t ON tenant_orders.id = t.id",
          params: ["tenant-a"],
        },
      },
      tenantAReq,
      ctx
    );
    assert.equal(bypass3.ok, false);
    assert.equal(bypass3.status, 403);

    // 3d. Allowed: properly tenant-filtered CTE
    const allowedEffect = {
      domain: 1,
      opcode: 8,
      binding: "LOCAL_SQL",
      payload: {
        op: "sql_query",
        sql: "WITH t AS (SELECT id, amount FROM tenant_orders WHERE tenant_id = ?) SELECT id, amount FROM t",
        params: ["tenant-a"],
      },
    };
    const allowedCheck = defaultServiceSqlDriver.validateEffect(allowedEffect, tenantAReq, ctx);
    assert.equal(allowedCheck.ok, true);

    const execAllowed = defaultServiceSqlDriver.execPlannedSync(
      [
        {
          op: "sql_query",
          table: "LOCAL_SQL",
          sql: allowedEffect.payload.sql,
          paramsJson: JSON.stringify(allowedEffect.payload.params),
          paramCount: 1,
        },
      ],
      "tenant-a",
      tenantAReq,
      ctx
    );
    assert.equal(execAllowed.ok, true);
    const rowsPayload = JSON.parse(execAllowed.results[0]);
    assert.equal(rowsPayload.count, 1);
    assert.equal(rowsPayload.rows[0].id, "oa-1");
    assert.equal(rowsPayload.rows[0].amount, 100);
  });

  test("WA-05: WeakMap caches compiled table/shardKey RegExp pairs across repeated calls", () => {
    const cfg = makeBaseConfig();
    const { sql } = createSqliteDoHarness({});
    const ctx = makeSqlDriverCtx(sql, cfg);
    const tenantAReq = makeBaseDoReq({
      rpcContext: { tenantId: "tenant-a" },
      rpcTenantId: "tenant-a",
      resolvedShard: "tenant-a",
    });
    const eff = {
      domain: 1,
      opcode: 8,
      binding: "LOCAL_SQL",
      payload: {
        op: "sql_query",
        sql: "SELECT id FROM tenant_orders WHERE tenant_id = ?",
        params: ["tenant-a"],
      },
    };

    const OriginalRegExp = globalThis.RegExp;
    const compiledPatterns = [];
    const SpyRegExp = new Proxy(OriginalRegExp, {
      construct(target, args, newTarget) {
        compiledPatterns.push(String(args[0] ?? ""));
        return Reflect.construct(target, args, newTarget);
      },
    });

    globalThis.RegExp = SpyRegExp;
    try {
      const first = defaultServiceSqlDriver.validateEffect(eff, tenantAReq, ctx);
      assert.equal(first.ok, true);
      const afterFirst = compiledPatterns.filter((p) => p.includes("tenant_orders") || p.includes("tenant_id"));
      assert.equal(afterFirst.length, 2, `expected 2 compiled regexes on cold call, got ${JSON.stringify(afterFirst)}`);

      compiledPatterns.length = 0;
      for (let i = 0; i < 10; i++) {
        const next = defaultServiceSqlDriver.validateEffect(eff, tenantAReq, ctx);
        assert.equal(next.ok, true);
      }
      const afterWarm = compiledPatterns.filter((p) => p.includes("tenant_orders") || p.includes("tenant_id"));
      assert.equal(afterWarm.length, 0, `expected 0 table/shardKey regex recompilations on warm calls, got ${JSON.stringify(afterWarm)}`);
    } finally {
      globalThis.RegExp = OriginalRegExp;
    }

    // Smoke-check registerServiceWasm / registerServiceConfig imports remain clean
    registerServiceWasm({});
    registerServiceConfig(cfg);
  });
});
