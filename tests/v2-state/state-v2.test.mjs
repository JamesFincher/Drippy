import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

// Programmable mock kernel hook used when tests register a non-WASM scenario driver.
let activeMockDriver = null;

function setMockKernelDriver(driver) {
  activeMockDriver = driver;
}

// Register Node module hooks so we can import the REAL runtime/worker/service-do.ts
// and runtime/worker/service-sql-driver.ts directly in Node with real node:sqlite!
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "virtual:cloudflare-workers", shortCircuit: true };
    }
    if (specifier === "virtual:mock-kernel-bridge") {
      return { url: "virtual:mock-kernel-bridge", shortCircuit: true };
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
          export class WorkerEntrypoint {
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
          const decoder = new TextDecoder();
          const encoder = new TextEncoder();
          export const PRINTED_CONTENT_TYPES = [
            "application/json; charset=utf-8",
            "text/plain; charset=utf-8",
            "text/markdown; charset=utf-8",
            "application/problem+json; charset=utf-8",
            "text/event-stream; charset=utf-8",
            "text/html; charset=utf-8",
          ];
          export function methodToCode(m) {
            switch (String(m).toUpperCase()) {
              case "GET": return 0;
              case "POST": return 1;
              case "PUT": return 2;
              case "PATCH": return 3;
              case "DELETE": return 4;
              case "OPTIONS": return 5;
              default: return 255;
            }
          }
          let activePolicyKernel = null;
          let registeredMod = null;
          export function setActivePrintedPolicyKernel(k) { activePolicyKernel = k; }
          export function getActivePrintedPolicyKernel() { return activePolicyKernel; }
          export function setRegisteredPrintedWasmModule(m) { registeredMod = m; }
          export function evaluateHttpGuardPolicy() { return null; }

          function decodeExecFrame(frame) {
            const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
            const methodCode = dv.getUint8(0);
            const scope = dv.getUint8(1);
            const flags = dv.getUint8(2);
            const step = dv.getUint8(3);
            const remainingBudget = dv.getUint32(4, true);
            const pathLen = dv.getUint16(8, true);
            const queryLen = dv.getUint16(10, true);
            const headersLen = dv.getUint16(12, true);
            const cookiesLen = dv.getUint16(14, true);
            const principalLen = dv.getUint32(16, true);
            const bodyLen = dv.getUint32(20, true);
            let off = 24;
            const pathname = decoder.decode(frame.subarray(off, off + pathLen)); off += pathLen;
            off += queryLen;
            const headersBuf = frame.subarray(off, off + headersLen); off += headersLen;
            const headers = {};
            let hoff = 0;
            const hdv = new DataView(headersBuf.buffer, headersBuf.byteOffset, headersBuf.byteLength);
            while (hoff + 4 <= headersBuf.length) {
              const kl = hdv.getUint16(hoff, true); hoff += 2;
              const k = decoder.decode(headersBuf.subarray(hoff, hoff + kl)); hoff += kl;
              const vl = hdv.getUint16(hoff, true); hoff += 2;
              const v = decoder.decode(headersBuf.subarray(hoff, hoff + vl)); hoff += vl;
              headers[k] = v;
            }
            off += cookiesLen;
            const principal = decoder.decode(frame.subarray(off, off + principalLen)); off += principalLen;
            const body = decoder.decode(frame.subarray(off, off + bodyLen)); off += bodyLen;
            const effectResults = [];
            if (step > 0 && off + 2 <= frame.length) {
              const count = dv.getUint16(off, true); off += 2;
              for (let i = 0; i < count; i++) {
                const len = dv.getUint32(off, true); off += 4;
                effectResults.push(decoder.decode(frame.subarray(off, off + len)));
                off += len;
              }
            }
            return {
              methodCode,
              scope,
              dryRun: (flags & 1) !== 0,
              approvalVerified: (flags & 2) !== 0,
              webhookVerified: (flags & 4) !== 0,
              simulate: (flags & 8) !== 0,
              step,
              remainingBudget,
              pathname,
              headers,
              principal,
              body,
              effectResults,
            };
          }

          export class PrintedWasmKernel {
            constructor(mod) {
              this.mod = mod;
              this.isPoisoned = false;
            }
            hasServicePolicy() { return false; }
            callServicePolicyRaw() { return null; }
            openapiBytes() { return encoder.encode("{}"); }
            llmsBytes() { return encoder.encode("# llms"); }
            agentCardBytes() { return encoder.encode("{}"); }
            docsHtmlBytes() { return encoder.encode("<html></html>"); }
            benchRouter() { return { ops_per_sec: 1 }; }
            routeMeta(methodCode, pathBytes) {
              const pathname = decoder.decode(pathBytes);
              const driver = globalThis.__DRIPPY_V2_MOCK_DRIVER__;
              if (driver && typeof driver.routeMeta === "function") {
                return driver.routeMeta(methodCode, pathname);
              }
              return { routeIdx: 0, tier: 1, isIdempotent: true, hmacSecretIdx: -1 };
            }
            capOutcome(input) {
              const driver = globalThis.__DRIPPY_V2_MOCK_DRIVER__;
              if (driver && typeof driver.capOutcome === "function") {
                return driver.capOutcome(input);
              }
              // Mirror drippy_cap_abi.blood read/write enforcement
              const isWrite =
                (input.domain === 1 && input.opcode === 2) ||
                (input.domain === 2 && input.opcode >= 2 && input.opcode <= 5) ||
                (input.domain === 3) ||
                (input.domain === 4 && (input.opcode === 2 || input.opcode === 3)) ||
                (input.domain === 5 && (input.opcode === 2 || input.opcode === 3)) ||
                (input.domain === 6) ||
                (input.domain === 8 && (input.opcode === 2 || input.opcode === 3)) ||
                (input.domain === 9 && input.opcode === 2);
              if (input.dryRun && isWrite) {
                return {
                  kind: "denied",
                  status: 403,
                  bodyBytes: encoder.encode(JSON.stringify({ error: "Denied in dry_run/simulate", code: "CAP_DENIED" })),
                };
              }
              if (input.scopeCode < 1 && isWrite) {
                return {
                  kind: "denied",
                  status: 403,
                  bodyBytes: encoder.encode(JSON.stringify({ error: "ReadOnly scope cannot write", code: "CAP_DENIED" })),
                };
              }
              return { kind: "done", status: 200, bodyBytes: new Uint8Array(0) };
            }
            execOnce(frame) {
              const decoded = decodeExecFrame(frame);
              const driver = globalThis.__DRIPPY_V2_MOCK_DRIVER__;
              if (!driver || typeof driver.execOnce !== "function") {
                throw new Error("No mock driver registered for execOnce");
              }
              return driver.execOnce(decoded);
            }
          }
        `,
      };
    }
    return nextLoad(url, context);
  },
});

const serviceDoMod = await import("../../runtime/worker/service-do.ts");
const sqlDriverMod = await import("../../runtime/worker/service-sql-driver.ts");

const {
  DrippyServiceDO,
  FLAG_CONTRACT_ROLLBACK,
  deriveTrustedTenantId,
  handlePrintedServiceRequest,
  registerBindingDriver,
  registerServiceConfig,
  registerServiceWasm,
  registerSqlDriver,
  reserveFanoutRpcBudgets,
} = serviceDoMod;
const { defaultServiceSqlDriver } = sqlDriverMod;

registerSqlDriver(defaultServiceSqlDriver);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Real SQLite adapter implementing Cloudflare DO's SqlStorage + nested transactionSync
 * using Node's native `node:sqlite` DatabaseSync with SAVEPOINT / RELEASE / ROLLBACK TO.
 */
function createSqliteDoHarness(env = {}) {
  const db = new DatabaseSync(":memory:");
  let txDepth = 0;

  const sql = {
    exec(query, ...params) {
      const trimmed = query.trim();
      const looksMultiStmt =
        /;\s*\S/.test(trimmed) &&
        /^(CREATE|DROP|ALTER|PRAGMA)\b/i.test(trimmed) &&
        params.length === 0;
      if (looksMultiStmt) {
        db.exec(trimmed);
        return {
          rowsWritten: 0,
          toArray() {
            return [];
          },
        };
      }
      const stmt = db.prepare(trimmed);
      const isSelect = /^(SELECT|PRAGMA|WITH)\b/i.test(trimmed) && !/\b(INSERT|UPDATE|DELETE)\b/i.test(trimmed);
      if (isSelect) {
        const rows = stmt.all(...params).map((r) => ({ ...r }));
        return {
          rowsWritten: 0,
          toArray() {
            return rows;
          },
        };
      }
      const res = stmt.run(...params);
      const changes = Number(res.changes ?? 0);
      return {
        rowsWritten: changes,
        changes,
        toArray() {
          return [];
        },
      };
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
          // ignore if already rolled back
        }
        throw err;
      }
    },
  };

  const ctx = { storage };
  const doInst = new DrippyServiceDO(ctx, env);
  return { db, sql, storage, doInst };
}

function makeDoNamespace(envRef) {
  const instances = new Map();
  return {
    instances,
    idFromName(name) {
      return { name, toString: () => name };
    },
    get(id) {
      const key = typeof id === "string" ? id : id.name;
      let h = instances.get(key);
      if (!h) {
        h = createSqliteDoHarness(envRef);
        instances.set(key, h);
      }
      return h.doInst;
    },
    getHarness(name) {
      return instances.get(name);
    },
  };
}

function makeBaseDoReq(overrides = {}) {
  const bodyStr = overrides.bodyStr ?? "{}";
  const bodyBytes = encoder.encode(bodyStr);
  const method = overrides.method ?? "POST";
  const pathname = overrides.pathname ?? "/v1/action";
  const principal = overrides.principal ?? "dev_standard";
  return {
    method,
    methodCode: method === "GET" ? 0 : 1,
    pathname,
    principal,
    scope: 1,
    maxBudget: 100,
    dryRun: false,
    simulate: false,
    approvalVerified: false,
    webhookVerified: false,
    idempotencyKey: "",
    routeIsIdempotent: true,
    routeIndex: 0,
    routeTier: 1,
    routeCost: 1,
    routeRequiresHmac: false,
    canonicalRequestHash: "hash_default",
    allowedCaps: 0xffff,
    isLocalDev: true,
    resolvedShard: null,
    windowMs: 60_000,
    idempTtlMs: 60_000,
    maxIdempRows: 1000,
    maxBudgetPrincipals: 1000,
    pathBytes: encoder.encode(pathname),
    queryBytes: new Uint8Array(0),
    headersBytes: new Uint8Array(0),
    cookiesBytes: new Uint8Array(0),
    principalBytes: encoder.encode(principal),
    bodyBytes,
    ...overrides,
  };
}

function makeEffectsOutcome(effects, routeIndex = 0) {
  return {
    status: 200,
    ctCode: 250,
    contentType: "application/json; charset=utf-8",
    cacheControl: "no-store",
    flags: 0,
    routeIndex,
    budgetSpent: 0,
    bodyBytes: encoder.encode(JSON.stringify(effects)),
  };
}

function makeJsonOutcome(status, obj, opts = {}) {
  return {
    status,
    ctCode: 0,
    contentType: "application/json; charset=utf-8",
    cacheControl: "no-store",
    flags: opts.flags ?? 8, // bit 3 (8) enables idempotency storage on 2xx
    routeIndex: opts.routeIndex ?? 0,
    budgetSpent: opts.budgetSpent ?? 1,
    bodyBytes: encoder.encode(JSON.stringify(obj)),
  };
}

function makeBaseConfig(overrides = {}) {
  return {
    serviceName: "v2-state-svc",
    serviceVersion: "2.0.0",
    useCors: true,
    corsOrigin: "*",
    useTiming: true,
    useReqId: true,
    useCompress: false,
    hasAssets: false,
    hmacSecrets: [],
    mcpToolMeta: {},
    extractedHeaders: [],
    shardRoutes: [],
    tables: [
      {
        name: "shows",
        scope: "do",
        owner: "service",
        shardKey: null,
        columns: [
          { name: "id", type: "str" },
          { name: "remaining", type: "i64" },
        ],
      },
      {
        name: "receipts",
        scope: "do",
        owner: "service",
        shardKey: null,
        columns: [
          { name: "id", type: "str" },
          { name: "show_id", type: "str" },
          { name: "qty", type: "i64" },
        ],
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
    bindings: [
      { kind: "kv", name: "CACHE_KV" },
    ],
    serviceDeps: [
      { service: "peer-a", binding: "PEER_A" },
      { service: "peer-b", binding: "PEER_B" },
      { service: "peer-c", binding: "PEER_C" },
    ],
    routeCaps: [0xffff, 0xffff, 0xffff],
    routeCosts: [1, 1, 1],
    ...overrides,
  };
}

function resolveBloodBin() {
  const candidates = [
    process.env.BLOOD_BIN,
    path.join(os.homedir(), ".blood/toolchains/v0.0.25/blood"),
    path.join(os.homedir(), ".blood/bin/blood"),
    "blood",
  ].filter(Boolean);
  for (const c of candidates) {
    if (c === "blood" || fs.existsSync(c)) return c;
  }
  return "blood";
}

// ---------------------------------------------------------------------------
// 1. Blood SDK helpers & drippy_service_policy.blood (real Blood 0.0.25 test)
// ---------------------------------------------------------------------------
describe("1. Blood SDK helpers (drippy_rpc_call, drippy_sql_batch, drippy_outbox_enqueue) & service policy", () => {
  test("compiles and executes new Blood SDK helpers and eval_service_policy opcode 10/11 via blood test", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "drippy-v2-blood-sdk-"));
    try {
      const sdkSrc = fs.readFileSync(path.join(REPO_ROOT, "runtime/blood/drippy_sdk.blood"), "utf8");
      const rewrittenSdk = sdkSrc.replace(/^namespace\s+\S+/m, "namespace v2_sdk_probe");
      fs.writeFileSync(
        path.join(tmpDir, "package.blood"),
        `Package {\n    name: "v2_sdk_probe"\n    version: "0.1.0"\n}\n`
      );
      fs.writeFileSync(path.join(tmpDir, "sdk.blood"), rewrittenSdk);
      fs.writeFileSync(
        path.join(tmpDir, "probe_test.blood"),
        `namespace v2_sdk_probe

test "drippy_rpc_call maps GET/HEAD/OPTIONS to opcode 1 and POST/PUT/PATCH/DELETE to opcode 2" {
    let e_get = drippy_rpc_call("SVC_INV", "get", "/v1/stock", "{\\"sku\\":\\"A\\"}")
    assert e_get.domain == 9u8
    assert e_get.opcode == 1u8
    assert e_get.binding == "SVC_INV"
    assert e_get.payload_json.contains("\\"method\\":\\"GET\\"")
    assert e_get.payload_json.contains("\\"action\\":\\"/v1/stock\\"")
    assert e_get.payload_json.contains("\\"target_service\\":\\"\\"")
    assert e_get.payload_json.contains("\\"args\\":{\\"sku\\":\\"A\\"}")

    let e_head = drippy_rpc_call("SVC_INV", "HEAD", "/v1/stock", "")
    assert e_head.opcode == 1u8
    assert e_head.payload_json.contains("\\"method\\":\\"HEAD\\"")

    let e_opt = drippy_rpc_call("SVC_INV", "OPTIONS", "/v1/stock", "")
    assert e_opt.opcode == 1u8

    let e_post = drippy_rpc_call("SVC_INV", "POST", "/v1/reserve", "{\\"qty\\":2}")
    assert e_post.domain == 9u8
    assert e_post.opcode == 2u8
    assert e_post.payload_json.contains("\\"method\\":\\"POST\\"")

    let e_del = drippy_rpc_call("SVC_INV", "delete", "/v1/hold/1", "{}")
    assert e_del.opcode == 2u8
    assert e_del.payload_json.contains("\\"method\\":\\"DELETE\\"")
}

test "drippy_sql_batch and drippy_outbox_enqueue produce domain 1 opcodes 10 and 11" {
    let batch = drippy_sql_batch(
        "LOCAL_SQL",
        "[{\\"sql\\":\\"UPDATE shows SET remaining = remaining - ? WHERE id = ? AND remaining >= ?\\",\\"params\\":[2,\\"s1\\",2],\\"require_changes\\":true}]",
    )
    assert batch.domain == 1u8
    assert batch.opcode == 10u8
    assert batch.binding == "LOCAL_SQL"
    assert batch.payload_json.contains("\\"op\\":\\"sql_batch\\"")
    assert batch.payload_json.contains("\\"statements\\":[")

    let outbox = drippy_outbox_enqueue("LOCAL_SQL", "seat.reserved", "{\\"show_id\\":\\"s1\\",\\"qty\\":2}")
    assert outbox.domain == 1u8
    assert outbox.opcode == 11u8
    assert outbox.binding == "LOCAL_SQL"
    assert outbox.payload_json.contains("\\"op\\":\\"outbox_enqueue\\"")
    assert outbox.payload_json.contains("\\"event_name\\":\\"seat.reserved\\"")
    assert outbox.payload_json.contains("\\"payload\\":{\\"show_id\\":\\"s1\\",\\"qty\\":2}")
}
`
      );
      const bloodBin = resolveBloodBin();
      const out = execFileSync(bloodBin, ["test"], { cwd: tmpDir, encoding: "utf8" });
      assert.match(out, /passed=2\s+failed=0/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------------------
// 2. sql_batch (opcode 10) atomic commit, conditional rollback & safety checks
// ---------------------------------------------------------------------------
describe("2. sql_batch (opcode 10) atomic commit & conditional rollback", () => {
  test("commits multi-statement sql_batch atomically and rolls back entirely when require_changes fails", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    const env = {};
    const { db, doInst } = createSqliteDoHarness(env);

    // Seed show with 3 seats
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 2, binding: "shows", payload: { op: "insert", row: { id: "show-1", remaining: 3 } } },
          ]);
        }
        return makeJsonOutcome(201, { seeded: true });
      },
    };
    const seedRes = await doInst.execute(makeBaseDoReq({ pathname: "/v1/shows", canonicalRequestHash: "seed1" }));
    assert.equal(seedRes.status, 201);

    // 2a. Atomic sql_batch succeeds when remaining >= 2
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            {
              domain: 1,
              opcode: 10,
              binding: "LOCAL_SQL",
              payload: {
                op: "sql_batch",
                statements: [
                  {
                    sql: "UPDATE shows SET remaining = remaining - ? WHERE id = ? AND remaining >= ?",
                    params: [2, "show-1", 2],
                    require_changes: true,
                  },
                  {
                    sql: "INSERT INTO receipts (id, show_id, qty) VALUES (?, ?, ?)",
                    params: ["rcpt-1", "show-1", 2],
                  },
                ],
              },
            },
          ]);
        }
        return makeJsonOutcome(201, { ok: true, batch: JSON.parse(frame.effectResults[0] || "{}") });
      },
    };
    const okRes = await doInst.execute(makeBaseDoReq({ pathname: "/v1/shows/show-1/reserve" }));
    assert.equal(okRes.status, 201);
    const okJson = JSON.parse(decoder.decode(okRes.bodyBytes));
    assert.equal(okJson.batch.ok, true);
    assert.equal(okJson.batch.count, 2);
    assert.equal(db.prepare("SELECT remaining FROM shows WHERE id = ?").get("show-1").remaining, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM receipts").get().c, 1);

    // 2b. Atomic rollback: stmt 1 inserts receipt rcpt-2, stmt 2 fails require_changes (need 2 seats, only 1 left) -> BOTH roll back!
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            {
              domain: 1,
              opcode: 10,
              binding: "LOCAL_SQL",
              payload: {
                op: "sql_batch",
                statements: [
                  {
                    sql: "INSERT INTO receipts (id, show_id, qty) VALUES (?, ?, ?)",
                    params: ["rcpt-2", "show-1", 2],
                  },
                  {
                    sql: "UPDATE shows SET remaining = remaining - ? WHERE id = ? AND remaining >= ?",
                    params: [2, "show-1", 2],
                    require_changes: true,
                  },
                ],
              },
            },
          ]);
        }
        return makeJsonOutcome(201, { shouldNotReach: true });
      },
    };
    const failRes = await doInst.execute(makeBaseDoReq({ pathname: "/v1/shows/show-1/reserve" }));
    assert.equal(failRes.status, 409);
    const failJson = JSON.parse(decoder.decode(failRes.bodyBytes));
    assert.equal(failJson.code, "SQL_CONDITION_UNMET");
    // Verify rcpt-2 was completely rolled back!
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM receipts WHERE id = ?").get("rcpt-2").c, 0);
    assert.equal(db.prepare("SELECT remaining FROM shows WHERE id = ?").get("show-1").remaining, 1);
  });

  test("sql_batch blocks internal Drippy tables, >100 bound params, and mutating writes in dry_run/simulate", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    const { doInst } = createSqliteDoHarness({});

    // Internal table blocked
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            {
              domain: 1,
              opcode: 10,
              binding: "LOCAL_SQL",
              payload: {
                op: "sql_batch",
                statements: [{ sql: "DELETE FROM drippy_budgets", params: [] }],
              },
            },
          ]);
        }
        return makeJsonOutcome(200, { ok: true });
      },
    };
    const internalRes = await doInst.execute(makeBaseDoReq());
    assert.equal(internalRes.status, 403);
    assert.equal(JSON.parse(decoder.decode(internalRes.bodyBytes)).code, "CAP_TABLE_FORBIDDEN");

    // >100 bound params blocked
    const params101 = Array.from({ length: 101 }, (_, i) => i);
    const ph101 = params101.map(() => "?").join(",");
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            {
              domain: 1,
              opcode: 10,
              binding: "LOCAL_SQL",
              payload: {
                op: "sql_batch",
                statements: [{ sql: `SELECT 1 WHERE 1 IN (${ph101})`, params: params101 }],
              },
            },
          ]);
        }
        return makeJsonOutcome(200, { ok: true });
      },
    };
    const paramRes = await doInst.execute(makeBaseDoReq());
    assert.equal(paramRes.status, 422);
    assert.equal(JSON.parse(decoder.decode(paramRes.bodyBytes)).code, "SQL_PARAM_LIMIT_EXCEEDED");

    // Mutating sql_batch blocked in simulate mode
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            {
              domain: 1,
              opcode: 10,
              binding: "LOCAL_SQL",
              payload: {
                op: "sql_batch",
                statements: [{ sql: "INSERT INTO shows (id, remaining) VALUES (?, ?)", params: ["sim-1", 5] }],
              },
            },
          ]);
        }
        return makeJsonOutcome(200, { ok: true });
      },
    };
    const simRes = await doInst.execute(makeBaseDoReq({ simulate: true }));
    assert.equal(simRes.status, 403);
    assert.equal(JSON.parse(decoder.decode(simRes.bodyBytes)).code, "CAP_DENIED");
  });
});

// ---------------------------------------------------------------------------
// 3. outbox_enqueue (opcode 11) atomic persistence & dry_run/simulate blocking
// ---------------------------------------------------------------------------
describe("3. outbox_enqueue (opcode 11) atomic persistence & rollback", () => {
  test("atomically persists outbox row with local state, rolls back on sibling failure, and blocks in dry_run/simulate", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    const { db, doInst } = createSqliteDoHarness({});

    // 3a. Atomic state + outbox_enqueue in one step
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            {
              domain: 1,
              opcode: 10,
              binding: "LOCAL_SQL",
              payload: {
                op: "sql_batch",
                statements: [{ sql: "INSERT INTO shows (id, remaining) VALUES (?, ?)", params: ["show-out-1", 10] }],
              },
            },
            {
              domain: 1,
              opcode: 11,
              binding: "LOCAL_SQL",
              payload: {
                op: "outbox_enqueue",
                event_name: "show.created",
                payload: { show_id: "show-out-1", remaining: 10 },
              },
            },
          ]);
        }
        return makeJsonOutcome(201, {
          ok: true,
          outbox: JSON.parse(frame.effectResults[1] || "{}"),
        });
      },
    };
    const okRes = await doInst.execute(
      makeBaseDoReq({
        traceId: "tr_outbox_1",
        operationId: "op_outbox_1",
        resolvedShard: "tenant-alpha",
      })
    );
    assert.equal(okRes.status, 201);
    const outboxRows = db.prepare("SELECT * FROM drippy_outbox WHERE operation_id = ?").all("op_outbox_1");
    assert.equal(outboxRows.length, 1);
    assert.equal(outboxRows[0].event_name, "show.created");
    assert.equal(outboxRows[0].trace_id, "tr_outbox_1");
    assert.equal(outboxRows[0].tenant_id, "tenant-alpha");
    assert.equal(outboxRows[0].status, "pending");
    assert.equal(outboxRows[0].attempts, 0);
    assert.deepEqual(JSON.parse(outboxRows[0].payload_json), { show_id: "show-out-1", remaining: 10 });

    // 3b. Sibling sql_batch failure rolls back outbox_enqueue atomically!
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            {
              domain: 1,
              opcode: 11,
              binding: "LOCAL_SQL",
              payload: {
                op: "outbox_enqueue",
                event_name: "must.rollback",
                payload: { doomed: true },
              },
            },
            {
              domain: 1,
              opcode: 10,
              binding: "LOCAL_SQL",
              payload: {
                op: "sql_batch",
                statements: [
                  {
                    sql: "UPDATE shows SET remaining = remaining - ? WHERE id = ? AND remaining >= ?",
                    params: [999, "show-out-1", 999],
                    require_changes: true,
                  },
                ],
              },
            },
          ]);
        }
        return makeJsonOutcome(201, { ok: true });
      },
    };
    const rolledRes = await doInst.execute(makeBaseDoReq({ operationId: "op_outbox_rollback" }));
    assert.equal(rolledRes.status, 409);
    assert.equal(
      db.prepare("SELECT COUNT(*) AS c FROM drippy_outbox WHERE event_name = ?").get("must.rollback").c,
      0
    );

    // 3c. Blocked in dry_run and simulate
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            {
              domain: 1,
              opcode: 11,
              binding: "LOCAL_SQL",
              payload: { op: "outbox_enqueue", event_name: "blocked.evt", payload: {} },
            },
          ]);
        }
        return makeJsonOutcome(200, { ok: true });
      },
    };
    const dryRes = await doInst.execute(makeBaseDoReq({ dryRun: true }));
    assert.equal(dryRes.status, 403);
    const simRes = await doInst.execute(makeBaseDoReq({ simulate: true }));
    assert.equal(simRes.status, 403);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM drippy_outbox WHERE event_name = ?").get("blocked.evt").c, 0);
  });
});

// ---------------------------------------------------------------------------
// 4. Tenant ownership enforcement (TENANT_OWNERSHIP_VIOLATION)
// ---------------------------------------------------------------------------
describe("4. Tenant ownership enforcement on owner=tenant tables", () => {
  test("rejects un-scoped reads/writes against owner=tenant tables when trusted tenant context is missing or bypassed", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    const { db, doInst } = createSqliteDoHarness({});

    // 4a. Typed @drippy.table insert without trusted tenant -> 403 TENANT_OWNERSHIP_VIOLATION
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            {
              domain: 1,
              opcode: 2,
              binding: "tenant_orders",
              payload: { op: "insert", row: { id: "ord-1", tenant_id: "tenant-a", amount: 500 } },
            },
          ]);
        }
        return makeJsonOutcome(201, { ok: true });
      },
    };
    const missingTenantRes = await doInst.execute(makeBaseDoReq({ resolvedShard: null }));
    assert.equal(missingTenantRes.status, 403);
    assert.equal(JSON.parse(decoder.decode(missingTenantRes.bodyBytes)).code, "TENANT_OWNERSHIP_VIOLATION");

    // 4b. Un-scoped sql_batch UPDATE against tenant_orders (missing tenant_id in WHERE) -> 403 TENANT_OWNERSHIP_VIOLATION
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            {
              domain: 1,
              opcode: 10,
              binding: "LOCAL_SQL",
              payload: {
                op: "sql_batch",
                statements: [{ sql: "UPDATE tenant_orders SET amount = ? WHERE id = ?", params: [999, "ord-1"] }],
              },
            },
          ]);
        }
        return makeJsonOutcome(200, { ok: true });
      },
    };
    const unscopedRes = await doInst.execute(
      makeBaseDoReq({ rpcContext: { tenantId: "tenant-a" }, rpcTenantId: "tenant-a" })
    );
    assert.equal(unscopedRes.status, 403);
    assert.equal(JSON.parse(decoder.decode(unscopedRes.bodyBytes)).code, "TENANT_OWNERSHIP_VIOLATION");

    // 4c. Properly scoped insert & sql_batch update with trusted tenant context -> succeeds!
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            {
              domain: 1,
              opcode: 2,
              binding: "tenant_orders",
              payload: { op: "insert", row: { id: "ord-1", tenant_id: "tenant-a", amount: 500 } },
            },
          ]);
        }
        return makeJsonOutcome(201, { ok: true });
      },
    };
    const okInsert = await doInst.execute(
      makeBaseDoReq({ rpcContext: { tenantId: "tenant-a" }, rpcTenantId: "tenant-a" })
    );
    assert.equal(okInsert.status, 201);
    assert.equal(db.prepare("SELECT amount FROM tenant_orders WHERE id = ?").get("ord-1").amount, 500);
  });
});

// ---------------------------------------------------------------------------
// 5. Response contract rollback (FLAG_CONTRACT_ROLLBACK = 32)
// ---------------------------------------------------------------------------
describe("5. Response contract rollback (FLAG_CONTRACT_ROLLBACK = 32)", () => {
  test("rolls back local state, receipt, journal, and outbox atomically when only local sync SQLite ran", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    const { db, doInst } = createSqliteDoHarness({});

    // Seed baseline show so table exists before the contract-violating request
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 2, binding: "shows", payload: { op: "insert", row: { id: "keep-show", remaining: 5 } } },
          ]);
        }
        return makeJsonOutcome(201, { seeded: true }, { flags: 0 });
      },
    };
    const seedRes = await doInst.execute(makeBaseDoReq({ operationId: "op_seed_rb" }));
    assert.equal(seedRes.status, 201);
    const journalCountBefore = db.prepare("SELECT COUNT(*) AS c FROM drippy_effect_journal").get().c;

    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            {
              domain: 1,
              opcode: 10,
              binding: "LOCAL_SQL",
              payload: {
                op: "sql_batch",
                statements: [
                  { sql: "UPDATE shows SET remaining = remaining - ? WHERE id = ?", params: [2, "keep-show"] },
                  { sql: "INSERT INTO shows (id, remaining) VALUES (?, ?)", params: ["rolled-show", 5] },
                ],
              },
            },
            {
              domain: 1,
              opcode: 11,
              binding: "LOCAL_SQL",
              payload: {
                op: "outbox_enqueue",
                event_name: "rolled.event",
                payload: { id: "rolled-show" },
              },
            },
          ]);
        }
        // Step 1: Blood response contract validator sets FLAG_CONTRACT_ROLLBACK (32)
        return makeJsonOutcome(
          500,
          { error: "Response schema violation", code: "RESPONSE_CONTRACT_VIOLATION" },
          { flags: FLAG_CONTRACT_ROLLBACK }
        );
      },
    };

    const res = await doInst.execute(
      makeBaseDoReq({
        idempotencyKey: "idem-rollback-1",
        operationId: "op_local_rollback",
        traceId: "tr_local_rollback",
      })
    );
    assert.equal(res.status, 500);
    assert.equal(JSON.parse(decoder.decode(res.bodyBytes)).code, "RESPONSE_CONTRACT_VIOLATION");
    assert.equal(res.idempotencyStatus, "none");

    // ALL local writes MUST have rolled back atomically!
    assert.equal(db.prepare("SELECT remaining FROM shows WHERE id = ?").get("keep-show").remaining, 5);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM shows WHERE id = ?").get("rolled-show").c, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM drippy_outbox").get().c, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM drippy_idempotency").get().c, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM drippy_effect_journal").get().c, journalCountBefore);
  });

  test("records pending_reconciliation in drippy_effect_journal and returns 500 RECONCILIATION_REQUIRED after external async effects", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    let kvPutCalled = 0;
    registerBindingDriver(4, async () => {
      kvPutCalled += 1;
      return { ok: true, result: JSON.stringify({ ok: true }) };
    });
    const { db, doInst } = createSqliteDoHarness({});

    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 4, opcode: 2, binding: "CACHE_KV", payload: { key: "ext-k", value: "v1" } },
          ]);
        }
        return makeJsonOutcome(
          500,
          { error: "Response schema violation", code: "RESPONSE_CONTRACT_VIOLATION" },
          { flags: FLAG_CONTRACT_ROLLBACK, routeIndex: 2 }
        );
      },
    };

    const res = await doInst.execute(
      makeBaseDoReq({
        operationId: "op_recon_1",
        traceId: "tr_recon_1",
        resolvedShard: "tenant-x",
        routeIndex: 2,
      })
    );
    assert.equal(kvPutCalled, 1);
    assert.equal(res.status, 500);
    const body = JSON.parse(decoder.decode(res.bodyBytes));
    assert.equal(body.code, "RECONCILIATION_REQUIRED");
    assert.equal(body.outcome, "pending_reconciliation");
    assert.equal(body.operation_id, "op_recon_1");
    assert.equal(body.trace_id, "tr_recon_1");

    const journalRow = db
      .prepare("SELECT * FROM drippy_effect_journal WHERE operation_id = ?")
      .get("op_recon_1");
    assert.ok(journalRow, "Expected pending_reconciliation row in drippy_effect_journal");
    assert.equal(journalRow.status, "pending_reconciliation");
    assert.equal(journalRow.trace_id, "tr_recon_1");
    assert.equal(journalRow.tenant_id, "tenant-x");
    assert.equal(journalRow.route_index, 2);
  });
});

// ---------------------------------------------------------------------------
// 6. Tenant-scoped idempotency isolating Tenant A vs Tenant B
// ---------------------------------------------------------------------------
describe("6. Tenant-scoped idempotency isolates Tenant A vs Tenant B with same key/ID", () => {
  test("same principal + routeIndex + method + Idempotency-Key across Tenant A and Tenant B never collide or leak", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    const { doInst } = createSqliteDoHarness({});

    let execCalls = 0;
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        execCalls += 1;
        const parsed = JSON.parse(frame.body || "{}");
        return makeJsonOutcome(201, { order_id: parsed.order_id, tenant: parsed.tenant, call: execCalls });
      },
    };

    const reqA = makeBaseDoReq({
      principal: "shared_agent",
      routeIndex: 1,
      method: "POST",
      idempotencyKey: "shared-idem-key-001",
      canonicalRequestHash: "hash_tenant_a_payload",
      bodyStr: JSON.stringify({ order_id: "ord-1", tenant: "tenant-a" }),
      rpcContext: { tenantId: "tenant-a" },
      rpcTenantId: "tenant-a",
    });
    const resA1 = await doInst.execute(reqA);
    assert.equal(resA1.status, 201);
    assert.equal(resA1.idempotencyStatus, "stored");
    assert.equal(JSON.parse(decoder.decode(resA1.bodyBytes)).tenant, "tenant-a");
    assert.equal(execCalls, 1);

    // Tenant B uses the EXACT SAME principal, routeIndex, method, and Idempotency-Key with Tenant B payload -> NO 409, NO Tenant A replay!
    const reqB = makeBaseDoReq({
      principal: "shared_agent",
      routeIndex: 1,
      method: "POST",
      idempotencyKey: "shared-idem-key-001",
      canonicalRequestHash: "hash_tenant_b_payload",
      bodyStr: JSON.stringify({ order_id: "ord-1", tenant: "tenant-b" }),
      rpcContext: { tenantId: "tenant-b" },
      rpcTenantId: "tenant-b",
    });
    const resB1 = await doInst.execute(reqB);
    assert.equal(resB1.status, 201);
    assert.equal(resB1.idempotencyStatus, "stored");
    assert.equal(JSON.parse(decoder.decode(resB1.bodyBytes)).tenant, "tenant-b");
    assert.equal(execCalls, 2);

    // Tenant A replays cleanly with 0 additional executions
    const resA2 = await doInst.execute(reqA);
    assert.equal(resA2.status, 201);
    assert.equal(resA2.idempotencyStatus, "replayed");
    assert.equal(JSON.parse(decoder.decode(resA2.bodyBytes)).tenant, "tenant-a");
    assert.equal(execCalls, 2);

    // Tenant A with different payload on SAME tenant + key -> 409 IDEMPOTENCY_KEY_CONFLICT
    const resAConflict = await doInst.execute({
      ...reqA,
      canonicalRequestHash: "hash_tenant_a_different",
    });
    assert.equal(resAConflict.status, 409);
    assert.equal(resAConflict.idempotencyStatus, "conflict");
    assert.equal(JSON.parse(decoder.decode(resAConflict.bodyBytes)).code, "IDEMPOTENCY_KEY_CONFLICT");

    // Verify deriveTrustedTenantId priority
    assert.equal(deriveTrustedTenantId(reqA), "tenant-a");
    assert.equal(deriveTrustedTenantId(makeBaseDoReq({ resolvedShard: "sh-1" })), "sh-1");
    assert.equal(deriveTrustedTenantId(makeBaseDoReq()), "global");
  });
});

// ---------------------------------------------------------------------------
// 7. FAB-03 Atomic fan-out budget reservation (8 -> 1 + 3 + 3 = 7, 1 denial)
// ---------------------------------------------------------------------------
describe("7. FAB-03 Atomic fan-out budget reservation (8 -> 1 + 3 + 3 = 7 with 1 denial)", () => {
  test("DO executeAsyncEffectBatch reserves slices atomically, denies 3rd peer without invocation, and conserves budget 8 -> 1", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    const invokedPeers = [];
    const seenBudgets = [];
    registerBindingDriver(9, async (eff, driverCtx) => {
      invokedPeers.push(eff.binding);
      seenBudgets.push(driverCtx.currentRemaining);
      assert.ok(driverCtx.rpcHeaders?.["X-Drippy-Rpc-Trace-Id"], "Expected trusted X-Drippy-Rpc-Trace-Id in driverCtx");
      assert.ok(driverCtx.rpcHeaders?.["X-Drippy-Rpc-Operation-Id"], "Expected trusted X-Drippy-Rpc-Operation-Id in driverCtx");
      return {
        ok: true,
        result: JSON.stringify({
          ok: true,
          peer: eff.binding,
          allocated_budget: driverCtx.currentRemaining,
        }),
      };
    });

    const { db, doInst } = createSqliteDoHarness({});

    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 9, opcode: 2, binding: "PEER_A", payload: { action: "/v1/a", cost: 3, allow_partial_fanout: true } },
            { domain: 9, opcode: 2, binding: "PEER_B", payload: { action: "/v1/b", cost: 3, allow_partial_fanout: true } },
            { domain: 9, opcode: 2, binding: "PEER_C", payload: { action: "/v1/c", cost: 3, allow_partial_fanout: true } },
          ]);
        }
        const parsedResults = frame.effectResults.map((s) => JSON.parse(s));
        return makeJsonOutcome(200, { fanout: parsedResults }, { budgetSpent: 1 });
      },
    };

    const res = await doInst.execute(
      makeBaseDoReq({
        principal: "agent_fab03",
        maxBudget: 8,
        routeCost: 1,
        idempotencyKey: "fab03-idem-1",
        canonicalRequestHash: "fab03-hash-1",
      })
    );
    assert.equal(res.status, 200);
    const body = JSON.parse(decoder.decode(res.bodyBytes));
    assert.equal(body.fanout.length, 3);
    assert.equal(body.fanout[0].ok, true);
    assert.equal(body.fanout[0].peer, "PEER_A");
    assert.equal(body.fanout[1].ok, true);
    assert.equal(body.fanout[1].peer, "PEER_B");
    assert.equal(body.fanout[2].ok, false);
    assert.equal(body.fanout[2].status, 429);
    assert.equal(body.fanout[2].code, "AGENT_BUDGET_EXHAUSTED");

    // Exact 2 peers invoked, 3rd peer NEVER invoked!
    assert.deepEqual(invokedPeers, ["PEER_A", "PEER_B"]);
    assert.deepEqual(seenBudgets, [3, 3]);
    // Exact root + fanout budget conservation: 8 - (1 + 3 + 3) = 1!
    assert.equal(res.budgetRemaining, 1);
    const bRow = db.prepare("SELECT remaining FROM drippy_budgets WHERE principal = ?").get("agent_fab03");
    assert.equal(bRow.remaining, 1);

    // Retry with same Idempotency-Key replays without double-debiting!
    const retryRes = await doInst.execute(
      makeBaseDoReq({
        principal: "agent_fab03",
        maxBudget: 8,
        routeCost: 1,
        idempotencyKey: "fab03-idem-1",
        canonicalRequestHash: "fab03-hash-1",
      })
    );
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.idempotencyStatus, "replayed");
    assert.equal(retryRes.budgetRemaining, 1);
    assert.equal(invokedPeers.length, 2);
  });

  test("reserveFanoutRpcBudgets deterministically slices 7 available into 3 + 3 + denied(3)", () => {
    const plan = reserveFanoutRpcBudgets(
      [
        { domain: 9, opcode: 2, binding: "PEER_A", payload: { cost: 3, allow_partial: true }, rawPayloadBytes: new Uint8Array(0) },
        { domain: 9, opcode: 2, binding: "PEER_B", payload: { cost: 3, allow_partial: true }, rawPayloadBytes: new Uint8Array(0) },
        { domain: 9, opcode: 2, binding: "PEER_C", payload: { cost: 3, allow_partial: true }, rawPayloadBytes: new Uint8Array(0) },
      ],
      7
    );
    assert.equal(plan.isMultiRpc, true);
    assert.equal(plan.allowPartial, true);
    assert.equal(plan.totalReserved, 6);
    assert.equal(plan.remainingAfterBatch, 1);
    assert.equal(plan.reservations.get(0).allowed, true);
    assert.equal(plan.reservations.get(0).reservedSlice, 3);
    assert.equal(plan.reservations.get(1).allowed, true);
    assert.equal(plan.reservations.get(1).reservedSlice, 3);
    assert.equal(plan.reservations.get(2).allowed, false);
    assert.equal(plan.reservations.get(2).reservedSlice, 0);
  });

  test("non-partial fan-out fails fast with 429 and invokes 0 peers when total exceeds budget", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    let calls = 0;
    registerBindingDriver(9, async () => {
      calls += 1;
      return { ok: true, result: "{}" };
    });
    const { doInst } = createSqliteDoHarness({});
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 9, opcode: 2, binding: "PEER_A", payload: { action: "/v1/a", cost: 4 } },
            { domain: 9, opcode: 2, binding: "PEER_B", payload: { action: "/v1/b", cost: 4 } },
          ]);
        }
        return makeJsonOutcome(200, { ok: true });
      },
    };
    const res = await doInst.execute(makeBaseDoReq({ principal: "agent_strict", maxBudget: 8, routeCost: 1 }));
    assert.equal(res.status, 429);
    assert.equal(JSON.parse(decoder.decode(res.bodyBytes)).code, "AGENT_BUDGET_EXHAUSTED");
    assert.equal(calls, 0);
  });

  test("edge-ro fast path also enforces FAB-03 atomic fan-out budget reservation", async () => {
    registerServiceWasm({});
    const edgeCfg = makeBaseConfig({
      tables: [],
      routeAuth: [{ routeIndex: 0, method: "GET", regex: "^/v1/fanout$", auth: "required", cost: 1, stateless: false }],
      routeCaps: [0xffff],
      routeCosts: [1],
    });
    registerServiceConfig(edgeCfg);
    const invoked = [];
    registerBindingDriver(9, async (eff, driverCtx) => {
      invoked.push({ binding: eff.binding, budget: driverCtx.currentRemaining });
      return { ok: true, result: JSON.stringify({ ok: true, peer: eff.binding }) };
    });
    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      routeMeta() {
        return { routeIdx: 0, tier: 0, isIdempotent: false, hmacSecretIdx: -1 };
      },
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 9, opcode: 1, binding: "PEER_A", payload: { action: "/v1/a", cost: 20, allow_partial_fanout: true } },
            { domain: 9, opcode: 1, binding: "PEER_B", payload: { action: "/v1/b", cost: 20, allow_partial_fanout: true } },
            { domain: 9, opcode: 1, binding: "PEER_C", payload: { action: "/v1/c", cost: 20, allow_partial_fanout: true } },
          ]);
        }
        return makeJsonOutcome(200, { results: frame.effectResults.map((s) => JSON.parse(s)) }, { budgetSpent: 1 });
      },
    };
    const env = {
      DRIPPY_DEV_MODE: "true",
      DRIPPY_API_KEYS: JSON.stringify([
        { token: "edge_fab03_key", principal: "edge_fab03_user", scope: "standard", maxBudget: 50, shards: ["*"] },
      ]),
    };
    env.SERVICE_DO = makeDoNamespace(env);
    const resp = await handlePrintedServiceRequest(
      new Request("http://127.0.0.1:8787/v1/fanout", {
        method: "GET",
        headers: { Authorization: "Bearer edge_fab03_key" },
      }),
      env,
      edgeCfg
    );
    assert.equal(resp.status, 200);
    assert.equal(resp.headers.get("X-Drippy-Exec"), "edge-ro");
    assert.equal(resp.headers.get("X-Drippy-Execution-Mode"), "execute");
    // 50 - (1 root + 20 peerA + 20 peerB) = 9 remaining; peerC (cost 20 > 9) denied without invoking!
    assert.equal(Number(resp.headers.get("X-Drippy-Budget-Remaining")), 9);
    const body = await resp.json();
    assert.equal(body.results.length, 3);
    assert.equal(body.results[0].ok, true);
    assert.equal(body.results[1].ok, true);
    assert.equal(body.results[2].ok, false);
    assert.equal(body.results[2].status, 429);
    assert.equal(body.results[2].code, "AGENT_BUDGET_EXHAUSTED");
    assert.deepEqual(invoked, [
      { binding: "PEER_A", budget: 20 },
      { binding: "PEER_B", budget: 20 },
    ]);
  });
});

// ---------------------------------------------------------------------------
// 8. Trusted X-Drippy-Rpc-* lineage anti-spoofing, mode/trace headers & GET /__drippy/journal
// ---------------------------------------------------------------------------
describe("8. Trusted X-Drippy-Rpc-* lineage, execution-mode/trace headers, and GET /__drippy/journal", () => {
  test("strips spoofed X-Drippy-Rpc-* from external HTTP, preserves trusted RPC lineage, emits mode/trace headers, and gates /__drippy/journal", async () => {
    registerServiceWasm({});
    const cfg = makeBaseConfig({
      routeAuth: [{ routeIndex: 0, method: "POST", regex: "^/v1/echo$", auth: "public", cost: 1, stateless: false }],
    });
    registerServiceConfig(cfg);

    const env = { DRIPPY_DEV_MODE: "true" };
    const ns = makeDoNamespace(env);
    env.SERVICE_DO = ns;

    let observedRpcHeadersInDriver = null;
    let observedRpcContextInDriver = null;
    registerBindingDriver(9, async (_eff, driverCtx) => {
      observedRpcHeadersInDriver = driverCtx.rpcHeaders ?? null;
      observedRpcContextInDriver = driverCtx.rpcContext ?? null;
      return { ok: true, result: JSON.stringify({ ok: true }) };
    });

    globalThis.__DRIPPY_V2_MOCK_DRIVER__ = {
      routeMeta() {
        return { routeIdx: 0, tier: 1, isIdempotent: true, hmacSecretIdx: -1 };
      },
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([{ domain: 9, opcode: 1, binding: "PEER_A", payload: { action: "/v1/ping" } }]);
        }
        return makeJsonOutcome(200, { headers: frame.headers });
      },
    };

    // 8a. External untrusted HTTP caller tries to spoof X-Drippy-Rpc-* headers
    const spoofReq = new Request("http://127.0.0.1:8787/v1/echo", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer drippy_dev_std_key",
        "X-Drippy-Rpc-Tenant-Id": "tenant-victim",
        "X-Drippy-Rpc-Trace-Id": "tr_spoofed",
        "X-Drippy-Rpc-Operation-Id": "op_spoofed",
        "X-Drippy-Rpc-Hop-Count": "0",
      },
      body: "{}",
    });
    const spoofResp = await handlePrintedServiceRequest(spoofReq, env, cfg);
    assert.equal(spoofResp.status, 200);
    assert.equal(spoofResp.headers.get("X-Drippy-Execution-Mode"), "execute");
    assert.notEqual(spoofResp.headers.get("X-Drippy-Trace-Id"), "tr_spoofed");
    assert.notEqual(spoofResp.headers.get("X-Drippy-Operation-Id"), "op_spoofed");
    assert.ok(spoofResp.headers.get("X-Drippy-Trace-Id")?.startsWith("tr_"));
    assert.ok(spoofResp.headers.get("X-Drippy-Operation-Id")?.startsWith("op_"));
    assert.equal(observedRpcContextInDriver, null);
    assert.equal(observedRpcHeadersInDriver?.["X-Drippy-Rpc-Tenant-Id"], "global");
    const spoofBody = await spoofResp.json();
    assert.equal(spoofBody.headers["x-drippy-rpc-tenant-id"], undefined);

    // 8b. Trusted internal RPC call preserves X-Drippy-Rpc-* lineage into ServiceDoRequest & BindingDriverContext
    const trustedReq = new Request("https://fabric-rpc.internal/v1/echo", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Drippy-Rpc-Trace-Id": "tr_root_99",
        "X-Drippy-Rpc-Operation-Id": "op_root_99",
        "X-Drippy-Rpc-Span-Id": "sp_hop_1",
        "X-Drippy-Rpc-Hop-Count": "1",
        "X-Drippy-Rpc-Max-Hops": "4",
        "X-Drippy-Rpc-Exp-Ms": String(Date.now() + 30_000),
        "X-Drippy-Rpc-Mode": "simulate",
        "X-Drippy-Rpc-Tenant-Id": "tenant-trusted",
      },
      body: "{}",
    });
    const trustedResp = await handlePrintedServiceRequest(trustedReq, env, cfg, {
      trustedRpcPrincipal: {
        principal: "svc:gateway",
        scope: "standard",
        maxBudget: 25,
        authenticated: true,
        shards: ["tenant-trusted"],
      },
    });
    assert.equal(trustedResp.status, 200);
    assert.equal(trustedResp.headers.get("X-Drippy-Execution-Mode"), "simulate");
    assert.equal(trustedResp.headers.get("X-Drippy-Trace-Id"), "tr_root_99");
    assert.equal(trustedResp.headers.get("X-Drippy-Operation-Id"), "op_root_99");
    assert.equal(observedRpcContextInDriver?.traceId, "tr_root_99");
    assert.equal(observedRpcContextInDriver?.operationId, "op_root_99");
    assert.equal(observedRpcContextInDriver?.spanId, "sp_hop_1");
    assert.equal(observedRpcContextInDriver?.hopCount, 1);
    assert.equal(observedRpcContextInDriver?.maxHops, 4);
    assert.equal(observedRpcContextInDriver?.mode, "simulate");
    assert.equal(observedRpcContextInDriver?.tenantId, "tenant-trusted");
    assert.equal(observedRpcHeadersInDriver?.["X-Drippy-Rpc-Tenant-Id"], "tenant-trusted");
    assert.equal(observedRpcHeadersInDriver?.["X-Drippy-Rpc-Hop-Count"], "1");

    // 8c. GET /__drippy/journal works in local dev and returns { effectJournal, outbox, idempotencyCount, budgets }
    const journalLocalResp = await handlePrintedServiceRequest(
      new Request("http://127.0.0.1:8787/__drippy/journal"),
      env,
      cfg
    );
    assert.equal(journalLocalResp.status, 200);
    const journalJson = await journalLocalResp.json();
    assert.ok(Array.isArray(journalJson.effectJournal));
    assert.ok(Array.isArray(journalJson.outbox));
    assert.equal(typeof journalJson.idempotencyCount, "number");
    assert.ok(Array.isArray(journalJson.budgets));
    assert.ok(journalJson.effectJournal.length >= 1, "Expected committed effectJournal entry");

    // 8d. GET /__drippy/journal FAILS CLOSED with 404 when not local dev (non-loopback / prod)!
    const prodEnv = { SERVICE_DO: ns, DRIPPY_DEV_MODE: "false" };
    const journalProdResp = await handlePrintedServiceRequest(
      new Request("https://api.example.com/__drippy/journal"),
      prodEnv,
      cfg
    );
    assert.equal(journalProdResp.status, 404);
    assert.equal((await journalProdResp.json()).code, "ROUTE_NOT_FOUND");
  });
});
