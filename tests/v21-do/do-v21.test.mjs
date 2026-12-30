import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const encoder = new TextEncoder();
const decoder = new TextDecoder();

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "cloudflare:workers") {
      return { url: "virtual:cloudflare-workers", shortCircuit: true };
    }
    if (
      (specifier.startsWith("./") || specifier.startsWith("../")) &&
      !/\.(?:ts|mts|cts|js|mjs|cjs|json)(?:\?.*)?$/.test(specifier) &&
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
            constructor(ctx, env) { this.ctx = ctx; this.env = env; }
          }
          export class WorkerEntrypoint {
            constructor(ctx, env) { this.ctx = ctx; this.env = env; }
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
              this.instanceId = ++globalThis.__DRIPPY_KERNEL_INST_SEQ__;
            }
            get memoryByteLength() {
              return globalThis.__DRIPPY_MOCK_WASM_MEM_BYTES__ ?? 65536;
            }
            hasServicePolicy() { return false; }
            callServicePolicyRaw() { return null; }
            serviceOutboxPolicyStep(input) {
              const fn = globalThis.__DRIPPY_MOCK_OUTBOX_POLICY__;
              if (typeof fn === "function") return fn(input);
              const r = input.row;
              if (r.status === "in_flight" && input.expected_attempt === 0) {
                const expired = input.now_ms >= r.lease_expires_at;
                const exhaust = r.attempts >= r.max_attempts;
                return {
                  apply: expired,
                  next_status: expired ? (exhaust ? "dead_letter" : "pending") : "in_flight",
                  next_attempt_at: input.now_ms,
                  dead_lettered: expired && exhaust,
                  reclaim_expired_lease: expired,
                };
              }
              if (r.status !== "in_flight" || r.attempts !== input.expected_attempt) {
                return { apply: false, next_status: r.status, next_attempt_at: r.next_attempt_at, dead_lettered: false, reclaim_expired_lease: false };
              }
              if (input.delivery_ok) {
                return { apply: true, next_status: "delivered", next_attempt_at: input.now_ms, dead_lettered: false, reclaim_expired_lease: false };
              }
              if (r.attempts >= r.max_attempts) {
                return { apply: true, next_status: "dead_letter", next_attempt_at: input.now_ms, dead_lettered: true, reclaim_expired_lease: false };
              }
              const exp = Math.max(0, r.attempts - 1);
              const delay = Math.min(input.max_backoff_ms || 60000, (input.base_backoff_ms || 1000) * (2 ** exp));
              return { apply: true, next_status: "pending", next_attempt_at: input.now_ms + delay, dead_lettered: false, reclaim_expired_lease: false };
            }
            openapiBytes() { return encoder.encode("{}"); }
            llmsBytes() { return encoder.encode("# llms"); }
            agentCardBytes() { return encoder.encode("{}"); }
            docsHtmlBytes() { return encoder.encode("<html></html>"); }
            benchRouter() { return { ops_per_sec: 1 }; }
            routeMeta(methodCode, pathBytes) {
              const pathname = decoder.decode(pathBytes);
              const driver = globalThis.__DRIPPY_V21_MOCK_DRIVER__;
              if (driver && typeof driver.routeMeta === "function") {
                return driver.routeMeta(methodCode, pathname);
              }
              return { routeIdx: 0, tier: 1, isIdempotent: true, hmacSecretIdx: -1 };
            }
            capOutcome(input) {
              const driver = globalThis.__DRIPPY_V21_MOCK_DRIVER__;
              if (driver && typeof driver.capOutcome === "function") {
                return driver.capOutcome(input);
              }
              return { kind: "done", status: 200, bodyBytes: new Uint8Array(0) };
            }
            execOnce(frame) {
              const decoded = decodeExecFrame(frame);
              const driver = globalThis.__DRIPPY_V21_MOCK_DRIVER__;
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

globalThis.__DRIPPY_KERNEL_INST_SEQ__ = 0;

const serviceDoMod = await import("../../runtime/worker/service-do.ts");
const sqlDriverMod = await import("../../runtime/worker/service-sql-driver.ts");
const realWasmBridge = await import("../../runtime/worker/wasm-bridge-core.ts?real=1");

const {
  DrippyServiceDO,
  FLAG_CONTRACT_ROLLBACK,
  deriveTrustedTenantId,
  getActiveKernelForTest,
  handlePrintedServiceRequest,
  recycleKernelIfOverLimit,
  registerBindingDriver,
  registerServiceConfig,
  registerServiceWasm,
  registerSqlDriver,
  setWasmRecycleThresholdForTest,
} = serviceDoMod;
const { defaultServiceSqlDriver } = sqlDriverMod;
registerSqlDriver(defaultServiceSqlDriver);

function createSqliteDoHarness(env = {}, opts = {}) {
  const db = new DatabaseSync(":memory:");
  if (typeof opts.preSeed === "function") {
    opts.preSeed(db);
  }
  let spSeq = 0;
  let txCount = 0;
  const alarmCalls = [];
  let currentAlarm = opts.initialAlarm ?? null;

  const sql = {
    exec(query, ...params) {
      const trimmed = query.trim();
      const isSelect = /^(SELECT|PRAGMA|WITH|EXPLAIN)\b/i.test(trimmed);
      if (isSelect || /\bRETURNING\b/i.test(trimmed)) {
        const stmt = db.prepare(query);
        const rows = params.length > 0 ? stmt.all(...params) : stmt.all();
        return { toArray: () => rows, one: () => rows[0], rowsRead: rows.length, rowsWritten: 0 };
      }
      if (params.length === 0) {
        db.exec(query);
        return { toArray: () => [], one: () => undefined, rowsRead: 0, rowsWritten: 0 };
      }
      const res = db.prepare(query).run(...params);
      return {
        toArray: () => [],
        one: () => undefined,
        rowsRead: 0,
        rowsWritten: Number(res.changes ?? 0),
      };
    },
    get databaseSize() { return 0; },
  };

  const storage = {
    sql,
    transactionSync(fn) {
      txCount += 1;
      const name = `sp_${++spSeq}`;
      db.exec(`SAVEPOINT ${name}`);
      try {
        const out = fn();
        db.exec(`RELEASE SAVEPOINT ${name}`);
        return out;
      } catch (err) {
        db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
        db.exec(`RELEASE SAVEPOINT ${name}`);
        throw err;
      }
    },
  };

  if (!opts.omitAlarmApi) {
    storage.getAlarm = async () => currentAlarm;
    storage.setAlarm = async (ts) => {
      currentAlarm = Number(ts);
      alarmCalls.push(Number(ts));
    };
  }

  const ctx = { storage, id: { toString: () => "do-v21-test" } };
  const doInst = new DrippyServiceDO(ctx, env);
  return {
    db,
    doInst,
    alarmCalls,
    getCurrentAlarm: () => currentAlarm,
    getTxCount: () => txCount,
  };
}

function makeDoNamespace(env, opts = {}) {
  const instances = new Map();
  return {
    idFromName(name) { return { name, toString: () => name }; },
    get(id) {
      let h = instances.get(id.name);
      if (!h) {
        h = createSqliteDoHarness(env, opts);
        instances.set(id.name, h);
      }
      return h.doInst;
    },
    _instances: instances,
  };
}

function makeBaseConfig(overrides = {}) {
  return {
    serviceName: "svc-v21-test",
    serviceVersion: "2.1.0",
    useCors: true,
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
        name: "shows",
        scope: "do",
        shardKey: null,
        columns: [
          { name: "id", type: "TEXT" },
          { name: "remaining", type: "INTEGER" },
        ],
      },
      {
        name: "order_intents",
        scope: "do",
        shardKey: null,
        columns: [
          { name: "id", type: "TEXT" },
          { name: "status", type: "TEXT" },
        ],
      },
    ],
    bindings: [
      { kind: "kv", name: "CACHE_KV" },
      { kind: "queue", name: "OUTBOX_Q" },
    ],
    serviceDeps: [
      { service: "peer-a", binding: "PEER_A" },
      { service: "peer-b", binding: "PEER_B" },
    ],
    routeCaps: [0xffff, 0xffff, 0xffff],
    routeCosts: [1, 1, 1],
    routeAuth: [],
    ...overrides,
  };
}

function makeBaseDoReq(overrides = {}) {
  const bodyStr = overrides.bodyStr ?? "{}";
  return {
    method: "POST",
    methodCode: 1,
    pathname: "/v1/orders",
    principal: "agent_v21",
    scope: 2,
    maxBudget: 100,
    dryRun: false,
    simulate: false,
    approvalVerified: true,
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
    idempTtlMs: 3_600_000,
    maxIdempRows: 100,
    maxBudgetPrincipals: 100,
    pathBytes: encoder.encode(overrides.pathname ?? "/v1/orders"),
    queryBytes: new Uint8Array(0),
    headersBytes: new Uint8Array(0),
    cookiesBytes: new Uint8Array(0),
    principalBytes: encoder.encode(overrides.principal ?? "agent_v21"),
    bodyBytes: encoder.encode(bodyStr),
    ...overrides,
  };
}

function makeJsonOutcome(status, body, opts = {}) {
  return {
    status,
    ctCode: 0,
    contentType: "application/json; charset=utf-8",
    cacheControl: "no-store",
    flags: opts.flags ?? 8,
    routeIndex: opts.routeIndex ?? 0,
    budgetSpent: opts.budgetSpent ?? 1,
    bodyBytes: encoder.encode(JSON.stringify(body)),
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

// ---------------------------------------------------------------------------
// 1. #8 (HF-08) Durable IN_FLIGHT idempotency lease & v2.0 schema upgrade
// ---------------------------------------------------------------------------
describe("1. #8 (HF-08) Durable IN_FLIGHT idempotency lease & keyedLocks zero-leak", () => {
  test("upgrades legacy v2.0 drippy_idempotency schema cleanly via PRAGMA table_info + ALTER TABLE", () => {
    registerServiceWasm({});
    const { db } = createSqliteDoHarness({}, {
      preSeed(seedDb) {
        seedDb.exec(`
          CREATE TABLE drippy_idempotency (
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
            expires_at INTEGER NOT NULL
          );
        `);
      },
    });
    const cols = db.prepare("PRAGMA table_info(drippy_idempotency)").all().map((r) => r.name);
    assert.ok(cols.includes("operation_id"));
    assert.ok(cols.includes("lease_expires_at"));
  });

  test("inserts IN_FLIGHT status=-1 lease before async I/O, fences live/mismatch/expired callers, overwrites on commit, and deletes on pre-IO abort", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    const { db, doInst, alarmCalls } = createSqliteDoHarness({});

    let sawInFlightDuringAsync = false;
    let liveConflictStatus = 0;
    let liveConflictBody = null;
    let hashMismatchStatus = 0;
    let hashMismatchBody = null;

    // A separate DO instance sharing the SAME SQLite db simulates a restarted/concurrent isolate hitting the persisted lease!
    const peerStorage = {
      sql: doInst.ctx.storage.sql,
      transactionSync: (fn) => doInst.ctx.storage.transactionSync(fn),
      getAlarm: async () => null,
      setAlarm: async (ts) => { alarmCalls.push(Number(ts)); },
    };
    const peerDo = new DrippyServiceDO({ storage: peerStorage, id: { toString: () => "peer" } }, {});

    registerBindingDriver(4, async () => {
      const row = db
        .prepare("SELECT status, operation_id, lease_expires_at FROM drippy_idempotency WHERE scope_key LIKE '%idem-live-1'")
        .get();
      assert.ok(row, "Expected IN_FLIGHT row persisted before Phase B async I/O");
      assert.equal(row.status, -1);
      assert.equal(row.operation_id, "op_live_owner");
      assert.ok(row.lease_expires_at > Date.now());
      sawInFlightDuringAsync = true;

      // Same hash, live lease -> 409 IDEMPOTENCY_IN_PROGRESS
      const liveRes = await peerDo.execute(
        makeBaseDoReq({
          idempotencyKey: "idem-live-1",
          canonicalRequestHash: "hash_live_1",
          operationId: "op_live_intruder",
        })
      );
      liveConflictStatus = liveRes.status;
      liveConflictBody = JSON.parse(decoder.decode(liveRes.bodyBytes));

      // Different hash, live lease -> 409 IDEMPOTENCY_KEY_CONFLICT
      const mismatchRes = await peerDo.execute(
        makeBaseDoReq({
          idempotencyKey: "idem-live-1",
          canonicalRequestHash: "hash_different",
          operationId: "op_mismatch_intruder",
        })
      );
      hashMismatchStatus = mismatchRes.status;
      hashMismatchBody = JSON.parse(decoder.decode(mismatchRes.bodyBytes));

      return { ok: true, result: JSON.stringify({ value: "ok" }) };
    });

    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([{ domain: 4, opcode: 1, binding: "CACHE_KV", payload: { key: "k1" } }]);
        }
        return makeJsonOutcome(201, { created: true });
      },
    };

    const res = await doInst.execute(
      makeBaseDoReq({
        idempotencyKey: "idem-live-1",
        canonicalRequestHash: "hash_live_1",
        operationId: "op_live_owner",
      })
    );
    assert.equal(sawInFlightDuringAsync, true);
    assert.equal(liveConflictStatus, 409);
    assert.equal(liveConflictBody.code, "IDEMPOTENCY_IN_PROGRESS");
    assert.equal(liveConflictBody.outcome, "in_flight");
    assert.equal(liveConflictBody.operation_id, "op_live_owner");
    assert.ok(liveConflictBody.retry_after >= 1);
    assert.equal(hashMismatchStatus, 409);
    assert.equal(hashMismatchBody.code, "IDEMPOTENCY_KEY_CONFLICT");

    assert.equal(res.status, 201);
    assert.equal(res.idempotencyStatus, "stored");
    const finalized = db
      .prepare("SELECT status, operation_id, lease_expires_at FROM drippy_idempotency WHERE scope_key LIKE '%idem-live-1'")
      .get();
    assert.equal(finalized.status, 201);
    assert.equal(finalized.operation_id, "op_live_owner");
    assert.equal(finalized.lease_expires_at, null);

    // Expired lease -> transitions to pending_reconciliation & returns 503 RECONCILIATION_REQUIRED
    db.prepare(
      `INSERT INTO drippy_idempotency
       (scope_key, request_hash, required_tier, requires_hmac, status, content_type, cache_control, flags, route_index, body, expires_at, operation_id, lease_expires_at)
       VALUES (?, ?, 1, 0, -1, '', 'no-store', 0, 0, X'', ?, ?, ?)`
    ).run("global\nagent_v21\n0\nPOST\nidem-expired", "hash_exp", Date.now() + 60_000, "op_expired_1", Date.now() - 1000);

    const expRes = await doInst.execute(
      makeBaseDoReq({
        idempotencyKey: "idem-expired",
        canonicalRequestHash: "hash_exp",
        operationId: "op_expired_retry",
      })
    );
    assert.equal(expRes.status, 503);
    const expBody = JSON.parse(decoder.decode(expRes.bodyBytes));
    assert.equal(expBody.code, "RECONCILIATION_REQUIRED");
    assert.equal(expBody.operation_id, "op_expired_1");
    const journalRow = db.prepare("SELECT status FROM drippy_effect_journal WHERE operation_id = ?").get("op_expired_1");
    assert.equal(journalRow.status, "pending_reconciliation");
    assert.ok(alarmCalls.length >= 1, "Expected alarm scheduled for pending_reconciliation");

    // Pre-IO abort (Phase B fails on host util before any external effect) deletes IN_FLIGHT lease row
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([{ domain: 10, opcode: 1, binding: "HOST_UTILS", payload: { op: "sha256_b64", input_base64: "!!!bad!!!" } }]);
        }
        return makeJsonOutcome(200, { ok: true });
      },
    };
    const abortRes = await doInst.execute(
      makeBaseDoReq({
        idempotencyKey: "idem-abort-clean",
        canonicalRequestHash: "hash_abort",
        operationId: "op_abort_1",
      })
    );
    assert.equal(abortRes.status, 422);
    const leftRow = db
      .prepare("SELECT COUNT(*) AS c FROM drippy_idempotency WHERE scope_key LIKE '%idem-abort-clean'")
      .get();
    assert.equal(leftRow.c, 0);

    // keyedLocks zero-leak check after concurrent + failing requests
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce() {
        return makeJsonOutcome(200, { ok: true });
      },
    };
    await Promise.all([
      doInst.execute(makeBaseDoReq({ idempotencyKey: "k-conc-1", canonicalRequestHash: "h1", approvalNonce: "n1" })),
      doInst.execute(makeBaseDoReq({ idempotencyKey: "k-conc-1", canonicalRequestHash: "h1", approvalNonce: "n2" })),
      doInst.execute(makeBaseDoReq({ idempotencyKey: "k-conc-2", canonicalRequestHash: "h2", approvalNonce: "n3" })),
    ]);
    assert.equal(doInst.keyedLocks.size, 0);
    assert.equal(peerDo.keyedLocks.size, 0);
  });
});

// ---------------------------------------------------------------------------
// 2. #9 (HF-09) Built-in DrippyServiceDO.alarm() outbox pump & op=3 ABI helper
// ---------------------------------------------------------------------------
describe("2. #9 (HF-09) DrippyServiceDO.alarm() outbox pump & op=3 binary ABI", () => {
  test("real wasm-bridge-core serviceOutboxPolicyStep encodes 48-byte LE request & decodes 12-byte LE response", () => {
    let capturedFrame = null;
    const fakeMem = new WebAssembly.Memory({ initial: 1 });
    let bump = 1024;
    const fakeMod = {};
    const origInstance = WebAssembly.Instance;
    // Construct a mock WebAssembly instance via PrintedWasmKernel's preInstantiated parameter
    const fakeInst = {
      exports: {
        memory: fakeMem,
        blood_alloc: (size, _align) => {
          const p = bump;
          bump += Math.max(16, (size + 15) & ~15);
          return p;
        },
        blood_free: (_ptr, _size) => {},
        drippy_exec: (_a, _b, _c, _d) => 0,
        drippy_route_meta: (_a, _b, _c) => -1,
        drippy_openapi: (_a, _b) => 0,
        drippy_llms_txt: (_a, _b) => 0,
        drippy_agent_card: (_a, _b) => 0,
        drippy_route_match_bench: (_a, _b, _c) => -1,
        drippy_bench_router_batch: (_a, _b, _c, _d) => -1,
        drippy_service_policy: (inPtr, inLen, outPtr, outCap) => {
          capturedFrame = new Uint8Array(fakeMem.buffer).slice(inPtr, inPtr + inLen);
          assert.equal(inLen, 48);
          assert.ok(outCap >= 12);
          const dv = new DataView(fakeMem.buffer, outPtr, 12);
          dv.setUint8(0, 1); // POLICY_ABI_VERSION
          dv.setUint8(1, 1); // apply = true
          dv.setUint8(2, 3); // next_status = dead_letter
          dv.setUint8(3, 1); // flags bit0 = dead_lettered
          dv.setBigUint64(4, 999999n, true);
          return 12;
        },
      },
    };
    const kernel = new realWasmBridge.PrintedWasmKernel(fakeMod, fakeInst);
    const out = realWasmBridge.serviceOutboxPolicyStep(kernel, {
      now_ms: 50_000,
      row: { seq: 1, status: "in_flight", attempts: 3, max_attempts: 3, lease_expires_at: 60_000, next_attempt_at: 55_000 },
      expected_attempt: 3,
      delivery_ok: false,
      base_backoff_ms: 1000,
      max_backoff_ms: 60_000,
    });
    assert.ok(origInstance);
    assert.equal(capturedFrame[0], 1); // ver
    assert.equal(capturedFrame[1], 3); // op=3
    assert.equal(capturedFrame[2], 1); // in_flight
    assert.equal(capturedFrame[3], 0); // delivery_ok=false
    const fdv = new DataView(capturedFrame.buffer);
    assert.equal(fdv.getUint32(4, true), 3);
    assert.equal(fdv.getUint32(8, true), 3);
    assert.equal(fdv.getUint32(12, true), 3);
    assert.equal(Number(fdv.getBigUint64(16, true)), 50_000);
    assert.equal(Number(fdv.getBigUint64(24, true)), 60_000);
    assert.equal(Number(fdv.getBigUint64(32, true)), 55_000);
    assert.equal(fdv.getUint32(40, true), 1000);
    assert.equal(fdv.getUint32(44, true), 60_000);
    assert.deepEqual(out, {
      apply: true,
      next_status: "dead_letter",
      dead_lettered: true,
      reclaim_expired_lease: false,
      next_attempt_at: 999999,
    });
  });

  test("alarm() delivers via Queue binding with deterministic dedup key, retries with backoff, dead-letters after max_attempts, and handles missing alarm API", async () => {
    registerServiceWasm({});
    const sentMessages = [];
    let shouldFail = false;
    const env = {
      OUTBOX_Q: {
        async send(msg) {
          if (shouldFail) throw new Error("queue_temp_error");
          sentMessages.push(msg);
        },
      },
    };
    registerServiceConfig(makeBaseConfig());

    // Upgrade legacy v2.0 drippy_outbox table
    const { db, doInst, alarmCalls } = createSqliteDoHarness(env, {
      preSeed(seedDb) {
        seedDb.exec(`
          CREATE TABLE drippy_outbox (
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
          );
        `);
      },
    });
    const outCols = db.prepare("PRAGMA table_info(drippy_outbox)").all().map((r) => r.name);
    assert.ok(outCols.includes("next_attempt_at"));
    assert.ok(outCols.includes("lease_expires_at"));
    assert.ok(outCols.includes("last_error"));
    assert.ok(outCols.includes("max_attempts"));

    // 2a. Successful delivery with deterministic dedup key outbox:${id}
    const now = Date.now();
    db.prepare(
      `INSERT INTO drippy_outbox (id, operation_id, trace_id, tenant_id, event_name, payload_json, status, attempts, created_at, delivered_at, next_attempt_at, lease_expires_at, max_attempts)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, 0, 3)`
    ).run("evt-ok-1", "op1", "tr1", "t1", "order.created", '{"n":1}', now, now - 10);

    await doInst.alarm();
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].dedup_key, "outbox:evt-ok-1");
    assert.equal(sentMessages[0].id, "outbox:evt-ok-1");
    const deliveredRow = db.prepare("SELECT status, delivered_at FROM drippy_outbox WHERE id = ?").get("evt-ok-1");
    assert.equal(deliveredRow.status, "delivered");
    assert.ok(deliveredRow.delivered_at > 0);

    // 2b. Retry backoff -> dead_letter when max_attempts=2 exhausted
    shouldFail = true;
    db.prepare(
      `INSERT INTO drippy_outbox (id, operation_id, trace_id, tenant_id, event_name, payload_json, status, attempts, created_at, delivered_at, next_attempt_at, lease_expires_at, max_attempts)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, NULL, ?, 0, 2)`
    ).run("evt-dlq-1", "op2", "tr2", "t1", "order.failed", '{"n":2}', now, now - 10);

    await doInst.alarm();
    const retryRow = db.prepare("SELECT status, attempts, next_attempt_at, last_error FROM drippy_outbox WHERE id = ?").get("evt-dlq-1");
    assert.equal(retryRow.status, "pending");
    assert.equal(retryRow.attempts, 1);
    assert.ok(retryRow.next_attempt_at > Date.now());
    assert.match(retryRow.last_error, /queue_temp_error/);
    assert.ok(alarmCalls.length >= 1, "Expected alarm re-armed for retryable row");

    // Force retry due and run 2nd alarm -> dead_letter
    db.prepare("UPDATE drippy_outbox SET next_attempt_at = ? WHERE id = ?").run(Date.now() - 10, "evt-dlq-1");
    await doInst.alarm();
    const dlqRow = db.prepare("SELECT status, attempts FROM drippy_outbox WHERE id = ?").get("evt-dlq-1");
    assert.equal(dlqRow.status, "dead_letter");
    assert.equal(dlqRow.attempts, 2);

    // 2c. Reclaim expired in_flight lease
    shouldFail = false;
    db.prepare(
      `INSERT INTO drippy_outbox (id, operation_id, trace_id, tenant_id, event_name, payload_json, status, attempts, created_at, delivered_at, next_attempt_at, lease_expires_at, max_attempts)
       VALUES (?, ?, ?, ?, ?, ?, 'in_flight', 1, ?, NULL, ?, ?, 3)`
    ).run("evt-reclaim-1", "op3", "tr3", "t1", "order.reclaim", '{}', now, now - 1000, now - 500);
    await doInst.alarm();
    const reclaimedRow = db.prepare("SELECT status, attempts FROM drippy_outbox WHERE id = ?").get("evt-reclaim-1");
    assert.equal(reclaimedRow.status, "delivered");
    assert.equal(reclaimedRow.attempts, 2);

    // 2d. Missing alarm API in Node unit shims never throws
    const noAlarm = createSqliteDoHarness(env, { omitAlarmApi: true });
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 11, binding: "LOCAL_SQL", payload: { op: "outbox_enqueue", event_name: "no.alarm", payload: {} } },
          ]);
        }
        return makeJsonOutcome(201, { ok: true });
      },
    };
    const noAlarmRes = await noAlarm.doInst.execute(makeBaseDoReq());
    assert.equal(noAlarmRes.status, 201);
  });
});

// ---------------------------------------------------------------------------
// 3. #11 (HF-11) Pre-async SQLite write staging / atomicity
// ---------------------------------------------------------------------------
describe("3. #11 (HF-11) Pre-async SQLite write staging & read-after-write guard", () => {
  test("buffers Phase A writes when no read-after-write occurs: 0 committed rows on Phase B 503 or FLAG_CONTRACT_ROLLBACK, committed atomically on success", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    const { db, doInst } = createSqliteDoHarness({});

    // Seed table once
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 2, binding: "shows", payload: { op: "insert", row: { id: "seed-1", remaining: 10 } } },
          ]);
        }
        return makeJsonOutcome(201, { seeded: true });
      },
    };
    assert.equal((await doInst.execute(makeBaseDoReq())).status, 201);

    // 3a. Phase B fails 503 -> buffered Phase A write NEVER committed!
    registerBindingDriver(4, async () => ({
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: "kv_down", code: "KV_DOWN" })),
    }));
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 2, binding: "shows", payload: { op: "insert", row: { id: "ghost-503", remaining: 5 } } },
          ]);
        }
        if (frame.step === 1) {
          return makeEffectsOutcome([{ domain: 4, opcode: 2, binding: "CACHE_KV", payload: { key: "k", value: "v" } }]);
        }
        return makeJsonOutcome(201, { ok: true });
      },
    };
    const res503 = await doInst.execute(makeBaseDoReq({ idempotencyKey: "stage-503", canonicalRequestHash: "hs503" }));
    assert.equal(res503.status, 503);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM shows WHERE id = ?").get("ghost-503").c, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM drippy_idempotency WHERE scope_key LIKE '%stage-503'").get().c, 0);

    // 3b. Phase B succeeds then step 2 trips FLAG_CONTRACT_ROLLBACK -> ZERO committed business rows!
    registerBindingDriver(4, async () => ({ ok: true, result: JSON.stringify({ ok: true }) }));
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 2, binding: "shows", payload: { op: "insert", row: { id: "ghost-rb", remaining: 5 } } },
          ]);
        }
        if (frame.step === 1) {
          return makeEffectsOutcome([{ domain: 4, opcode: 2, binding: "CACHE_KV", payload: { key: "k", value: "v" } }]);
        }
        return makeJsonOutcome(500, { error: "bad_contract", code: "RESPONSE_CONTRACT_VIOLATION" }, { flags: FLAG_CONTRACT_ROLLBACK });
      },
    };
    const resRb = await doInst.execute(makeBaseDoReq({ operationId: "op_stage_rb" }));
    assert.equal(resRb.status, 500);
    assert.equal(JSON.parse(decoder.decode(resRb.bodyBytes)).code, "RECONCILIATION_REQUIRED");
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM shows WHERE id = ?").get("ghost-rb").c, 0);

    // 3c. Phase B succeeds -> deferred Phase A write replays atomically inside commitFinalOutcomeSync!
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 2, binding: "shows", payload: { op: "insert", row: { id: "real-ok", remaining: 7 } } },
          ]);
        }
        if (frame.step === 1) {
          return makeEffectsOutcome([{ domain: 4, opcode: 2, binding: "CACHE_KV", payload: { key: "k", value: "v" } }]);
        }
        return makeJsonOutcome(201, { ok: true });
      },
    };
    const resOk = await doInst.execute(makeBaseDoReq({ idempotencyKey: "stage-ok", canonicalRequestHash: "hsok" }));
    assert.equal(resOk.status, 201);
    assert.equal(Number(db.prepare("SELECT remaining FROM shows WHERE id = ?").get("real-ok").remaining), 7);
  });

  test("read-after-write before async is blocked in verified profile for business tables, allowed for outbox/intent tables, and preserves reconciliation in standard profile", async () => {
    registerServiceWasm({});
    registerBindingDriver(4, async () => ({ ok: true, result: JSON.stringify({ ok: true }) }));

    // 3d. verified profile blocks non-intent read-after-write before async and rolls back
    registerServiceConfig(makeBaseConfig({ profile: "verified" }));
    const verified = createSqliteDoHarness({});
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 2, binding: "shows", payload: { op: "insert", row: { id: "raw-blocked", remaining: 3 } } },
          ]);
        }
        if (frame.step === 1) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 1, binding: "shows", payload: { op: "get", id: "raw-blocked" } },
          ]);
        }
        if (frame.step === 2) {
          return makeEffectsOutcome([{ domain: 4, opcode: 2, binding: "CACHE_KV", payload: { key: "k", value: "v" } }]);
        }
        return makeJsonOutcome(200, { ok: true });
      },
    };
    const blockedRes = await verified.doInst.execute(makeBaseDoReq());
    assert.equal(blockedRes.status, 409);
    assert.equal(JSON.parse(decoder.decode(blockedRes.bodyBytes)).code, "PRE_ASYNC_READ_AFTER_WRITE_BLOCKED");
    const showsExists = verified.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='shows'").get();
    if (showsExists) {
      assert.equal(verified.db.prepare("SELECT COUNT(*) AS c FROM shows WHERE id = ?").get("raw-blocked").c, 0);
    }

    // 3e. verified profile ALLOWS read-after-write on intent table
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 2, binding: "order_intents", payload: { op: "insert", row: { id: "int-1", status: "open" } } },
          ]);
        }
        if (frame.step === 1) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 1, binding: "order_intents", payload: { op: "get", id: "int-1" } },
          ]);
        }
        if (frame.step === 2) {
          return makeEffectsOutcome([{ domain: 4, opcode: 2, binding: "CACHE_KV", payload: { key: "k", value: "v" } }]);
        }
        return makeJsonOutcome(201, { ok: true });
      },
    };
    const allowedRes = await verified.doInst.execute(makeBaseDoReq());
    assert.equal(allowedRes.status, 201);
    assert.equal(verified.db.prepare("SELECT status FROM order_intents WHERE id = ?").get("int-1").status, "open");

    // 3f. standard profile preserves hadPriorCommittedWrites reconciliation behavior
    registerServiceConfig(makeBaseConfig({ profile: "standard" }));
    const std = createSqliteDoHarness({});
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 2, binding: "shows", payload: { op: "insert", row: { id: "raw-std", remaining: 3 } } },
          ]);
        }
        if (frame.step === 1) {
          return makeEffectsOutcome([
            { domain: 1, opcode: 1, binding: "shows", payload: { op: "get", id: "raw-std" } },
          ]);
        }
        if (frame.step === 2) {
          return makeEffectsOutcome([{ domain: 4, opcode: 2, binding: "CACHE_KV", payload: { key: "k", value: "v" } }]);
        }
        return makeJsonOutcome(500, { error: "bad" }, { flags: FLAG_CONTRACT_ROLLBACK });
      },
    };
    const stdRes = await std.doInst.execute(makeBaseDoReq({ operationId: "op_std_raw" }));
    assert.equal(stdRes.status, 500);
    assert.equal(JSON.parse(decoder.decode(stdRes.bodyBytes)).code, "RECONCILIATION_REQUIRED");
    assert.equal(std.db.prepare("SELECT status FROM drippy_effect_journal WHERE operation_id = ?").get("op_std_raw").status, "pending_reconciliation");
  });
});

// ---------------------------------------------------------------------------
// 4. #12 (HF-12) Tenant-scoped edgeReadBudgets & verified DO routing
// ---------------------------------------------------------------------------
describe("4. #12 (HF-12) Tenant-scoped edgeReadBudgets & verified profile DO routing", () => {
  test("isolates edgeReadBudgets by tenant + principal and bypasses edge-ro in profile=verified", async () => {
    registerServiceWasm({});
    const edgeCfg = makeBaseConfig({
      profile: "standard",
      tables: [],
      routeAuth: [{ routeIndex: 0, method: "GET", regex: "^/v1/items$", auth: "required", cost: 1, stateless: false }],
      routeCaps: [0xffff],
      routeCosts: [1],
    });
    registerServiceConfig(edgeCfg);
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      routeMeta() { return { routeIdx: 0, tier: 0, isIdempotent: false, hmacSecretIdx: -1 }; },
      execOnce() { return makeJsonOutcome(200, { ok: true }, { budgetSpent: 10 }); },
    };

    const env = {
      DRIPPY_DEV_MODE: "true",
      DRIPPY_API_KEYS: JSON.stringify([
        { token: "tok_ta", principal: "shared_p", scope: "read_only", maxBudget: 50, shards: ["tenant-a"] },
        { token: "tok_tb", principal: "shared_p", scope: "read_only", maxBudget: 50, shards: ["tenant-b"] },
      ]),
    };
    env.SERVICE_DO = makeDoNamespace(env);

    const rA1 = await handlePrintedServiceRequest(
      new Request("http://127.0.0.1:8787/v1/items", { headers: { Authorization: "Bearer tok_ta" } }),
      env,
      edgeCfg
    );
    assert.equal(rA1.status, 200);
    assert.equal(rA1.headers.get("X-Drippy-Exec"), "edge-ro");
    assert.equal(Number(rA1.headers.get("X-Drippy-Budget-Remaining")), 40);

    // Tenant B with SAME principal MUST start with fresh 50 -> 40!
    const rB1 = await handlePrintedServiceRequest(
      new Request("http://127.0.0.1:8787/v1/items", { headers: { Authorization: "Bearer tok_tb" } }),
      env,
      edgeCfg
    );
    assert.equal(rB1.status, 200);
    assert.equal(rB1.headers.get("X-Drippy-Exec"), "edge-ro");
    assert.equal(Number(rB1.headers.get("X-Drippy-Budget-Remaining")), 40);

    // Verified profile bypasses edge-ro straight to DrippyServiceDO!
    const verifiedCfg = { ...edgeCfg, profile: "verified" };
    registerServiceConfig(verifiedCfg);
    const rV = await handlePrintedServiceRequest(
      new Request("http://127.0.0.1:8787/v1/items", { headers: { Authorization: "Bearer tok_ta" } }),
      env,
      verifiedCfg
    );
    assert.equal(rV.status, 200);
    assert.equal(rV.headers.get("X-Drippy-Exec"), null);
    assert.equal(Number(rV.headers.get("X-Drippy-Budget-Remaining")), 40);

    // Also test canonicalRequestHash includes derived tenantId (single authShard tenant-a vs tenant-b)
    let hashA = "";
    let hashB = "";
    const captureNs = {
      idFromName(name) { return { name, toString: () => name }; },
      get() {
        return {
          async execute(doReq) {
            if (doReq.authShards?.[0] === "tenant-a") hashA = doReq.canonicalRequestHash;
            else hashB = doReq.canonicalRequestHash;
            return { status: 200, contentType: "application/json; charset=utf-8", cacheControl: "no-store", flags: 0, routeIndex: 0, budgetRemaining: 49, idempotencyStatus: "none", bodyBytes: encoder.encode("{}") };
          },
        };
      },
    };
    const hashCfg = { ...verifiedCfg, routeAuth: [{ routeIndex: 0, method: "POST", regex: "^/v1/items$", auth: "required", cost: 1, stateless: false }] };
    registerServiceConfig(hashCfg);
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      routeMeta() { return { routeIdx: 0, tier: 1, isIdempotent: true, hmacSecretIdx: -1 }; },
      execOnce() { return makeJsonOutcome(200, { ok: true }); },
    };
    const hashEnv = { ...env, SERVICE_DO: captureNs, DRIPPY_API_KEYS: JSON.stringify([
      { token: "tok_ha", principal: "same_p", scope: "standard", maxBudget: 50, shards: ["tenant-a"] },
      { token: "tok_hb", principal: "same_p", scope: "standard", maxBudget: 50, shards: ["tenant-b"] },
    ]) };
    await handlePrintedServiceRequest(new Request("http://127.0.0.1:8787/v1/items", { method: "POST", headers: { Authorization: "Bearer tok_ha", "Idempotency-Key": "same-k" }, body: "{}" }), hashEnv, hashCfg);
    await handlePrintedServiceRequest(new Request("http://127.0.0.1:8787/v1/items", { method: "POST", headers: { Authorization: "Bearer tok_hb", "Idempotency-Key": "same-k" }, body: "{}" }), hashEnv, hashCfg);
    assert.ok(hashA && hashB);
    assert.notEqual(hashA, hashB, "canonicalRequestHash must bind derived tenantId");
  });
});

// ---------------------------------------------------------------------------
// 5. #13b (HF-13) Transitive actualBudgetSpent settlement & edge-ro partial settlement
// ---------------------------------------------------------------------------
describe("5. #13b (HF-13) Transitive actualBudgetSpent settlement", () => {
  test("resolves cost from payload -> approvedRpcEdges -> 1 and settles max(reservedSlice, actualBudgetSpent) clamped at maxBudget across single, mixed, and multi-RPC fan-out", async () => {
    registerServiceWasm({});
    const cfg = makeBaseConfig({
      approvedRpcEdges: [
        { binding: "PEER_A", targetService: "peer-a", method: "POST", pathPattern: "/v1/work/{id}", cost: 4 },
        { binding: "PEER_B", targetService: "peer-b", method: "POST", pathPattern: "/v1/work/{id}", cost: 2 },
      ],
    });
    registerServiceConfig(cfg);
    registerBindingDriver(4, async () => ({ ok: true, result: JSON.stringify({ cached: true }) }));

    // 5a. Single-RPC with matchedApprovedEdge.cost=4, peer reports actualBudgetSpent=7
    registerBindingDriver(9, async () => ({ ok: true, result: JSON.stringify({ ok: true }), actualBudgetSpent: 7 }));
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([{ domain: 9, opcode: 2, binding: "PEER_A", payload: { action: "/v1/work/42" } }]);
        }
        return makeJsonOutcome(200, { ok: true }, { budgetSpent: 1 });
      },
    };
    const h1 = createSqliteDoHarness({});
    const rSingle = await h1.doInst.execute(makeBaseDoReq({ maxBudget: 20, routeCost: 1 }));
    assert.equal(rSingle.status, 200);
    // 20 - (1 root + 7 actual) = 12
    assert.equal(rSingle.budgetRemaining, 12);

    // 5b. Mixed batch ([KV_GET, RPC_CALL]) with actualBudgetSpent clamped at maxBudget
    registerBindingDriver(9, async () => ({ ok: true, result: JSON.stringify({ ok: true }), actualBudgetSpent: 50 }));
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 4, opcode: 1, binding: "CACHE_KV", payload: { key: "k" } },
            { domain: 9, opcode: 2, binding: "PEER_A", payload: { action: "/v1/work/9" } },
          ]);
        }
        return makeJsonOutcome(200, { ok: true }, { budgetSpent: 1 });
      },
    };
    const h2 = createSqliteDoHarness({});
    const rMixed = await h2.doInst.execute(makeBaseDoReq({ maxBudget: 15, routeCost: 1 }));
    assert.equal(rMixed.status, 200);
    assert.equal(rMixed.budgetRemaining, 0);

    // 5c. edge-ro settles fanoutBudgetSpent on partial errors before refunding reserveCost
    const edgeCfg = makeBaseConfig({
      tables: [],
      routeAuth: [{ routeIndex: 0, method: "GET", regex: "^/v1/fanout-err$", auth: "required", cost: 1, stateless: false }],
      routeCaps: [0xffff],
      routeCosts: [1],
      approvedRpcEdges: [
        { binding: "PEER_A", targetService: "peer-a", method: "GET", pathPattern: "/v1/ok", cost: 5 },
        { binding: "PEER_B", targetService: "peer-b", method: "GET", pathPattern: "/v1/fail", cost: 5 },
      ],
    });
    registerServiceConfig(edgeCfg);
    registerBindingDriver(9, async (eff) => {
      if (eff.binding === "PEER_A") {
        return { ok: true, result: JSON.stringify({ ok: true }), actualBudgetSpent: 12 };
      }
      return { ok: false, status: 502, bodyBytes: encoder.encode(JSON.stringify({ error: "boom" })) };
    });
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      routeMeta() { return { routeIdx: 0, tier: 0, isIdempotent: false, hmacSecretIdx: -1 }; },
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 9, opcode: 1, binding: "PEER_A", payload: { action: "/v1/ok" } },
            { domain: 9, opcode: 1, binding: "PEER_B", payload: { action: "/v1/fail" } },
          ]);
        }
        return makeJsonOutcome(200, { ok: true }, { budgetSpent: 1 });
      },
    };
    const env = {
      DRIPPY_DEV_MODE: "true",
      DRIPPY_API_KEYS: JSON.stringify([
        { token: "tok_edge_err", principal: "edge_partial_u", scope: "standard", maxBudget: 50, orgId: "t-edge", shards: ["*"] },
      ]),
    };
    env.SERVICE_DO = makeDoNamespace(env);
    const rErr = await handlePrintedServiceRequest(
      new Request("http://127.0.0.1:8787/v1/fanout-err", { headers: { Authorization: "Bearer tok_edge_err" } }),
      env,
      edgeCfg
    );
    assert.equal(rErr.status, 502);
    // 50 - 1 reserve - 12 PEER_A actual = 37 (NOT refunded back to 50!)
    assert.equal(Number(rErr.headers.get("X-Drippy-Budget-Remaining")), 37);

    // Follow-up read confirms persisted edgeReadBudgets reflects 37 -> 36
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      routeMeta() { return { routeIdx: 0, tier: 0, isIdempotent: false, hmacSecretIdx: -1 }; },
      execOnce() { return makeJsonOutcome(200, { ok: true }, { budgetSpent: 1 }); },
    };
    const rAfter = await handlePrintedServiceRequest(
      new Request("http://127.0.0.1:8787/v1/fanout-err", { headers: { Authorization: "Bearer tok_edge_err" } }),
      env,
      edgeCfg
    );
    assert.equal(rAfter.status, 200);
    assert.equal(Number(rAfter.headers.get("X-Drippy-Budget-Remaining")), 36);
  });
});

// ---------------------------------------------------------------------------
// 6. #15b (HF-15) WASM linear-memory high-water recycling
// ---------------------------------------------------------------------------
describe("6. #15b (HF-15) WASM linear-memory high-water recycling", () => {
  test("never recycles while a request frame is active, recycles cleanly between requests, and lazily re-instantiates", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    setWasmRecycleThresholdForTest(100_000);
    globalThis.__DRIPPY_MOCK_WASM_MEM_BYTES__ = 150_000;

    let recycledWhileActive = null;
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce() {
        recycledWhileActive = recycleKernelIfOverLimit(100_000);
        return makeJsonOutcome(200, { ok: true });
      },
    };
    try {
      const h = createSqliteDoHarness({});
      await h.doInst.execute(makeBaseDoReq());
      assert.equal(recycledWhileActive, false, "Must NOT recycle while active frame is pinned");
      assert.equal(getActiveKernelForTest(), null, "Must recycle cleanly in finally after frame exits");

      // Next request lazily re-instantiates a brand-new kernel instance
      let newInstId = 0;
      globalThis.__DRIPPY_MOCK_WASM_MEM_BYTES__ = 65_536;
      globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
        execOnce() {
          newInstId = getActiveKernelForTest()?.instanceId ?? 0;
          return makeJsonOutcome(200, { ok: true });
        },
      };
      await h.doInst.execute(makeBaseDoReq());
      assert.ok(newInstId > 0);
      assert.notEqual(getActiveKernelForTest(), null, "Under limit must keep kernel warm");
    } finally {
      setWasmRecycleThresholdForTest(null);
      delete globalThis.__DRIPPY_MOCK_WASM_MEM_BYTES__;
    }
  });
});

// ---------------------------------------------------------------------------
// 7. Round 1 fixes (tenant priority, RPC headers, sync HOST_UTILS, edge-ro rollback, 405 Allow)
// ---------------------------------------------------------------------------
describe("7. Round 1 fixes in service-do.ts", () => {
  test("deriveTrustedTenantId follows full priority chain including orgId and single non-wildcard authShards[0]", () => {
    assert.equal(deriveTrustedTenantId(makeBaseDoReq({ rpcContext: { tenantId: "t-rpc" }, resolvedShard: "s1", orgId: "o1", authShards: ["sh1"] })), "t-rpc");
    assert.equal(deriveTrustedTenantId(makeBaseDoReq({ rpcTenantId: "t-rpc2", resolvedShard: "s1", orgId: "o1" })), "t-rpc2");
    assert.equal(deriveTrustedTenantId(makeBaseDoReq({ resolvedShard: "s1", orgId: "o1", authShards: ["sh1"] })), "s1");
    assert.equal(deriveTrustedTenantId(makeBaseDoReq({ orgId: "o1", authShards: ["sh1"] })), "o1");
    assert.equal(deriveTrustedTenantId(makeBaseDoReq({ authShards: ["only-tenant"] })), "only-tenant");
    assert.equal(deriveTrustedTenantId(makeBaseDoReq({ authShards: ["*"] })), "global");
    assert.equal(deriveTrustedTenantId(makeBaseDoReq({ authShards: ["t1", "t2"] })), "global");
    assert.equal(deriveTrustedTenantId(makeBaseDoReq()), "global");
  });

  test("emits aligned X-Drippy-Rpc-* headers including X-Drippy-Rpc-Method and X-Drippy-Rpc-Scopes", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    let seenHeaders = null;
    registerBindingDriver(9, async (_eff, ctx) => {
      seenHeaders = ctx.rpcHeaders;
      return { ok: true, result: JSON.stringify({ ok: true }) };
    });
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([{ domain: 9, opcode: 1, binding: "PEER_A", payload: { action: "/v1/ping" } }]);
        }
        return makeJsonOutcome(200, { ok: true });
      },
    };
    const h = createSqliteDoHarness({});
    const res = await h.doInst.execute(
      makeBaseDoReq({
        method: "PATCH",
        orgId: "org-aligned",
        rpcContext: { callerService: "svc-gateway", scopes: ["orders:read", "orders:write"] },
      })
    );
    assert.equal(res.status, 200);
    assert.equal(seenHeaders["X-Drippy-Rpc-Caller-Service"], "svc-gateway");
    assert.equal(seenHeaders["X-Drippy-Rpc-Tenant-Id"], "org-aligned");
    assert.equal(seenHeaders["X-Drippy-Rpc-Scopes"], "orders:read,orders:write");
    assert.equal(seenHeaders["X-Drippy-Rpc-Method"], "PATCH");
  });

  test("executes pure sync HOST_UTILS (uuid, now_iso, scratch_set) inline inside a single transactionSync without splitting", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    const h = createSqliteDoHarness({});
    let capturedUuid = "";
    let capturedScratch = "";
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 10, opcode: 1, binding: "HOST_UTILS", payload: { op: "uuid" } },
            { domain: 10, opcode: 1, binding: "HOST_UTILS", payload: { op: "now_iso" } },
            { domain: 10, opcode: 1, binding: "HOST_UTILS", payload: { op: "scratch_set", value: "sync-ok" } },
          ]);
        }
        capturedUuid = JSON.parse(frame.effectResults[0]).uuid;
        capturedScratch = frame.headers["x-drippy-scratch"];
        return makeJsonOutcome(200, { uuid: capturedUuid, scratch: capturedScratch });
      },
    };
    const res = await h.doInst.execute(makeBaseDoReq());
    assert.equal(res.status, 200);
    assert.match(capturedUuid, /^[0-9a-f-]{36}$/i);
    assert.equal(capturedScratch, "sync-ok");
    // Executed in a SINGLE transactionSync (no Phase B split!)
    assert.equal(h.getTxCount(), 1);
  });

  test("honors FLAG_CONTRACT_ROLLBACK in executeEdgeReadOnly and emits RFC 9110 Allow header on HTTP 405", async () => {
    registerServiceWasm({});
    const cfg = makeBaseConfig({
      tables: [],
      routeAuth: [
        { routeIndex: 0, method: "GET", regex: "^/v1/resource$", auth: "required", cost: 1, stateless: false },
        { routeIndex: 1, method: "POST", regex: "^/v1/resource$", auth: "required", cost: 1, stateless: false },
      ],
      routeCaps: [0xffff, 0xffff],
      routeCosts: [1, 1],
    });
    registerServiceConfig(cfg);
    registerBindingDriver(9, async () => ({ ok: true, result: JSON.stringify({ ok: true }), actualBudgetSpent: 3 }));
    const env = {
      DRIPPY_DEV_MODE: "true",
      DRIPPY_API_KEYS: JSON.stringify([
        { token: "tok_r1", principal: "p_r1", scope: "standard", maxBudget: 50, orgId: "t-r1", shards: ["*"] },
      ]),
    };
    env.SERVICE_DO = makeDoNamespace(env);

    // FLAG_CONTRACT_ROLLBACK after external RPC in edge-ro -> 500 RECONCILIATION_REQUIRED
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      routeMeta() { return { routeIdx: 0, tier: 0, isIdempotent: false, hmacSecretIdx: -1 }; },
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([{ domain: 9, opcode: 1, binding: "PEER_A", payload: { action: "/v1/ping" } }]);
        }
        return makeJsonOutcome(500, { error: "contract_bad" }, { flags: FLAG_CONTRACT_ROLLBACK });
      },
    };
    const rbResp = await handlePrintedServiceRequest(
      new Request("http://127.0.0.1:8787/v1/resource", { headers: { Authorization: "Bearer tok_r1" } }),
      env,
      cfg
    );
    assert.equal(rbResp.status, 500);
    assert.equal((await rbResp.json()).code, "RECONCILIATION_REQUIRED");

    // HTTP 405 includes RFC 9110 Allow header
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      routeMeta() { return { routeIdx: 0, tier: 0, isIdempotent: false, hmacSecretIdx: -1 }; },
      execOnce() { return makeJsonOutcome(405, { error: "method not allowed", code: "METHOD_NOT_ALLOWED" }); },
    };
    const mnaResp = await handlePrintedServiceRequest(
      new Request("http://127.0.0.1:8787/v1/resource", {
        method: "DELETE",
        headers: { Authorization: "Bearer tok_r1" },
      }),
      env,
      cfg
    );
    assert.equal(mnaResp.status, 405);
    assert.equal(mnaResp.headers.get("Allow"), "GET, HEAD, OPTIONS, POST");
  });
});

describe("Round 4 remediation regressions (HF-07 non-SQL, HF-08/09/11 partial failure & retention)", () => {
  test("partial async failure after step-0 external mutation expires IN_FLIGHT lease -> 503 RECONCILIATION_REQUIRED on retry", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    const { db, doInst, alarmCalls } = createSqliteDoHarness({});

    registerBindingDriver(6, async () => ({ ok: true, result: JSON.stringify({ sent: true }) }));
    registerBindingDriver(4, async () => ({
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: "kv_down", code: "KV_DOWN" })),
    }));
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([
            { domain: 6, opcode: 2, binding: "OUTBOX_Q", payload: { message: { id: "m1" } } },
          ]);
        }
        if (frame.step === 1) {
          return makeEffectsOutcome([
            { domain: 4, opcode: 2, binding: "CACHE_KV", payload: { key: "k", value: "v" } },
          ]);
        }
        return makeJsonOutcome(201, { ok: true });
      },
    };

    const fail1 = await doInst.execute(
      makeBaseDoReq({
        idempotencyKey: "idem-partial-mut",
        canonicalRequestHash: "hash_pm_1",
        operationId: "op_pm_1",
      })
    );
    assert.equal(fail1.status, 503);
    const idempRow = db
      .prepare("SELECT status, lease_expires_at, operation_id FROM drippy_idempotency WHERE scope_key LIKE '%idem-partial-mut'")
      .get();
    assert.equal(idempRow.status, -1, "Lease must be preserved (expired) instead of deleted after external mutation");
    assert.equal(idempRow.lease_expires_at, 0);
    assert.equal(idempRow.operation_id, "op_pm_1");
    const journalRow = db.prepare("SELECT status FROM drippy_effect_journal WHERE operation_id = ?").get("op_pm_1");
    assert.equal(journalRow.status, "pending_reconciliation");
    assert.ok(alarmCalls.length >= 1);

    // Retry with same Idempotency-Key MUST fail closed with 503 RECONCILIATION_REQUIRED
    const retry = await doInst.execute(
      makeBaseDoReq({
        idempotencyKey: "idem-partial-mut",
        canonicalRequestHash: "hash_pm_1",
        operationId: "op_pm_2",
      })
    );
    assert.equal(retry.status, 503);
    assert.equal(JSON.parse(decoder.decode(retry.bodyBytes)).code, "RECONCILIATION_REQUIRED");
  });

  test("alarm() prunes expired delivered outbox & committed journal rows while keeping pending_reconciliation & dead_letter", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig({ bindings: [{ kind: "queue", name: "OUTBOX_Q" }] }));
    const { db, doInst } = createSqliteDoHarness({});
    const oldTs = Date.now() - 48 * 60 * 60 * 1000;
    const now = Date.now();

    db.prepare(
      `INSERT INTO drippy_outbox (id, operation_id, trace_id, tenant_id, event_name, payload_json, status, attempts, created_at, delivered_at, next_attempt_at, lease_expires_at, max_attempts)
       VALUES (?, ?, ?, ?, ?, ?, 'delivered', 1, ?, ?, 0, 0, 3)`
    ).run("evt-old-del", "op1", "tr1", "t1", "ok", "{}", oldTs, oldTs);
    db.prepare(
      `INSERT INTO drippy_outbox (id, operation_id, trace_id, tenant_id, event_name, payload_json, status, attempts, created_at, delivered_at, next_attempt_at, lease_expires_at, max_attempts)
       VALUES (?, ?, ?, ?, ?, ?, 'dead_letter', 3, ?, NULL, 0, 0, 3)`
    ).run("evt-old-dlq", "op2", "tr2", "t1", "dlq", "{}", oldTs);
    db.prepare(
      `INSERT INTO drippy_effect_journal (operation_id, trace_id, tenant_id, route_index, mode, status, effects_json, created_at, updated_at)
       VALUES (?, ?, ?, 0, 'execute', 'committed', '[]', ?, ?)`
    ).run("j-old-ok", "tr1", "t1", oldTs, oldTs);
    db.prepare(
      `INSERT INTO drippy_effect_journal (operation_id, trace_id, tenant_id, route_index, mode, status, effects_json, created_at, updated_at)
       VALUES (?, ?, ?, 0, 'execute', 'pending_reconciliation', '[]', ?, ?)`
    ).run("j-old-recon", "tr2", "t1", oldTs, oldTs);
    db.prepare(
      `INSERT INTO drippy_effect_journal (operation_id, trace_id, tenant_id, route_index, mode, status, effects_json, created_at, updated_at)
       VALUES (?, ?, ?, 0, 'execute', 'committed', '[]', ?, ?)`
    ).run("j-fresh-ok", "tr3", "t1", now, now);

    await doInst.alarm();

    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM drippy_outbox WHERE id = 'evt-old-del'").get().c, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM drippy_outbox WHERE id = 'evt-old-dlq'").get().c, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM drippy_effect_journal WHERE operation_id = 'j-old-ok'").get().c, 0);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM drippy_effect_journal WHERE operation_id = 'j-old-recon'").get().c, 1);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM drippy_effect_journal WHERE operation_id = 'j-fresh-ok'").get().c, 1);
  });

  test("HF-07 blocks ungrounded step-0 Queue/RPC mutations even when registeredSqlDriver is null", async () => {
    registerServiceWasm({});
    registerSqlDriver(null);
    try {
      registerServiceConfig(
        makeBaseConfig({
          profile: "verified",
          tables: [],
          routeAuth: [
            { routeIndex: 0, method: "POST", regex: "^/v1/orders$", auth: "required", cost: 1, stateless: false },
          ],
        })
      );
      const { doInst } = createSqliteDoHarness({});
      globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
        execOnce() {
          return makeEffectsOutcome([
            { domain: 6, opcode: 2, binding: "OUTBOX_Q", payload: { message: { id: "m1" } } },
          ]);
        },
      };
      const res = await doInst.execute(makeBaseDoReq({ routeIndex: 0 }));
      assert.equal(res.status, 403);
      assert.equal(JSON.parse(decoder.decode(res.bodyBytes)).code, "TRAMPOLINE_UNGROUNDED_MUTATION");
    } finally {
      registerSqlDriver(defaultServiceSqlDriver);
    }
  });

  test("Round 5 residuals: kv_delete (opcode 3) & parallel partial batch (effects[0] fail, effects[1] mutate) trigger RECONCILIATION_REQUIRED", async () => {
    registerServiceWasm({});
    registerServiceConfig(makeBaseConfig());
    const { db, doInst } = createSqliteDoHarness({});

    // (a) step 0 kv_delete (domain 4, opcode 3) -> step 1 failure
    registerBindingDriver(4, async (eff) => {
      if (eff.opcode === 3) return { ok: true, result: JSON.stringify({ deleted: true }) };
      return { ok: false, status: 503, bodyBytes: encoder.encode(JSON.stringify({ error: "kv_down", code: "KV_DOWN" })) };
    });
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce(frame) {
        if (frame.step === 0) {
          return makeEffectsOutcome([{ domain: 4, opcode: 3, binding: "CACHE_KV", payload: { key: "del-k" } }]);
        }
        return makeEffectsOutcome([{ domain: 4, opcode: 2, binding: "CACHE_KV", payload: { key: "fail-k", value: "v" } }]);
      },
    };
    const delFail = await doInst.execute(
      makeBaseDoReq({
        idempotencyKey: "idem-kv-del-r5",
        canonicalRequestHash: "hash_kv_del_r5",
        operationId: "op_kv_del_r5",
      })
    );
    assert.equal(delFail.status, 503);
    assert.equal(
      db.prepare("SELECT status, lease_expires_at FROM drippy_idempotency WHERE scope_key LIKE '%idem-kv-del-r5'").get().lease_expires_at,
      0
    );
    const delRetry = await doInst.execute(
      makeBaseDoReq({
        idempotencyKey: "idem-kv-del-r5",
        canonicalRequestHash: "hash_kv_del_r5",
        operationId: "op_kv_del_r5_retry",
      })
    );
    assert.equal(delRetry.status, 503);
    assert.equal(JSON.parse(decoder.decode(delRetry.bodyBytes)).code, "RECONCILIATION_REQUIRED");

    // (b) 2-effect parallel batch: effects[0] fails (KV get 503) while effects[1] succeeds (Queue send)
    registerBindingDriver(6, async () => ({ ok: true, result: JSON.stringify({ sent: true }) }));
    globalThis.__DRIPPY_V21_MOCK_DRIVER__ = {
      execOnce() {
        return makeEffectsOutcome([
          { domain: 4, opcode: 1, binding: "CACHE_KV", payload: { key: "read-fail" } },
          { domain: 6, opcode: 2, binding: "OUTBOX_Q", payload: { message: { id: "m-par" } } },
        ]);
      },
    };
    const parFail = await doInst.execute(
      makeBaseDoReq({
        idempotencyKey: "idem-par-mut-r5",
        canonicalRequestHash: "hash_par_mut_r5",
        operationId: "op_par_mut_r5",
      })
    );
    assert.equal(parFail.status, 503);
    const parRow = db
      .prepare("SELECT status, lease_expires_at FROM drippy_idempotency WHERE scope_key LIKE '%idem-par-mut-r5'")
      .get();
    assert.equal(parRow.status, -1);
    assert.equal(parRow.lease_expires_at, 0);
    const parRetry = await doInst.execute(
      makeBaseDoReq({
        idempotencyKey: "idem-par-mut-r5",
        canonicalRequestHash: "hash_par_mut_r5",
        operationId: "op_par_mut_r5_retry",
      })
    );
    assert.equal(parRetry.status, 503);
    assert.equal(JSON.parse(decoder.decode(parRetry.bodyBytes)).code, "RECONCILIATION_REQUIRED");
  });
});
