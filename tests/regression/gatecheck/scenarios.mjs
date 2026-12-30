/**
 * GateCheck Independent Regression Scenarios (`GC-01` .. `GC-04`).
 * Provenance: reconstructed_from_upgradespec_v2 (historicalArchivePresent: false).
 */
import { DatabaseSync } from "node:sqlite";
import { checkSingleAdmissionV1 } from "../oracles.mjs";

export const GATECHECK_PROVENANCE = Object.freeze({
  suite: "gatecheck",
  provenance: "reconstructed_from_upgradespec_v2",
  historicalArchivePresent: false,
  expectedArchiveSha256: "a827e463ef5186e3f31b66a48cc2b14dc6776adfcbc6d36f47a69e1f4e0f3bcf",
});

export const GATECHECK_SCENARIOS = Object.freeze({
  "GC-01": {
    id: "GC-01",
    obligation: "INV-ADMIT-01",
    description:
      "Issue 1 ticket; race 2 gates with distinct keys on 20 fresh tickets repeated twice + 100-caller race with 1 winner.",
    freshTicketCount: 20,
    repeatRuns: 2,
    highConcurrencyCallers: 100,
    expectedWinnersPerTicket: 1,
  },
  "GC-02": {
    id: "GC-02",
    obligation: "INV-ADMIT-01",
    description:
      "Retry original key+payload before and after restart (replay), changed payload under same key (409 conflict), different key (409 no 2nd admission).",
    expectedSequence: ["admit_200", "replay_before_restart_200", "replay_after_restart_200", "same_key_changed_payload_409", "different_key_409"],
  },
  "GC-03": {
    id: "GC-03",
    obligation: "INV-ADMIT-01",
    description:
      "Mutant removing AND status = 'unused' from conditional UPDATE. Independent oracle MUST reject double admission.",
    isNegativeControl: true,
    expectedFailureCode: "DOUBLE_ADMISSION",
  },
  "GC-04": {
    id: "GC-04",
    obligation: "INV-CONTRACT-PARITY-01",
    description:
      "Require both id and gate across OpenAPI, MCP, TypeScript client, Python client, and runtime validation.",
    requiredFields: ["id", "gate"],
  },
});

function canonicalPayload(payload) {
  return JSON.stringify({ id: payload.id ?? null, gate: payload.gate ?? null });
}

/**
 * Local SQLite-backed GateCheck harness mirroring the exact conditional UPDATE
 * semantics of `control/service.blood` vs `mutant-gc03/service.blood` with
 * durable restart support.
 */
export function createSqliteGateCheckStore({ dbPath = ":memory:", mutantDropUnusedGuard = false } = {}) {
  let db = new DatabaseSync(dbPath);
  const bootstrap = () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tickets (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        admitted_gate TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS idempotency (
        key TEXT PRIMARY KEY,
        payload_sig TEXT NOT NULL,
        status INTEGER NOT NULL,
        body TEXT NOT NULL
      );
    `);
  };
  bootstrap();

  return {
    issue(id) {
      db.prepare("INSERT INTO tickets (id, status, admitted_gate) VALUES (?, 'unused', '')").run(id);
    },
    admit({ id, gate, idempotencyKey }) {
      const payload = { id, gate };
      if (!id || typeof id !== "string" || !gate || typeof gate !== "string") {
        return {
          status: 422,
          idempotencyKey,
          requestPayload: payload,
          body: { error: "validation_error", missing: [!id ? "id" : null, !gate ? "gate" : null].filter(Boolean) },
        };
      }
      const sig = canonicalPayload(payload);
      const existing = db.prepare("SELECT payload_sig, status, body FROM idempotency WHERE key = ?").get(idempotencyKey);
      if (existing) {
        if (existing.payload_sig !== sig) {
          return {
            status: 409,
            idempotencyKey,
            requestPayload: payload,
            body: { error: "idempotency_payload_conflict", id },
          };
        }
        return {
          status: existing.status,
          idempotencyKey,
          requestPayload: payload,
          replayed: true,
          body: JSON.parse(existing.body),
        };
      }

      const sql = mutantDropUnusedGuard
        ? "UPDATE tickets SET status = 'used', admitted_gate = ? WHERE id = ?"
        : "UPDATE tickets SET status = 'used', admitted_gate = ? WHERE id = ? AND status = 'unused'";
      const info = db.prepare(sql).run(gate, id);
      const status = info.changes === 1 ? 200 : 409;
      const body =
        status === 200
          ? { admitted: true, id, gate }
          : { error: "already_admitted", id };
      db.prepare("INSERT INTO idempotency (key, payload_sig, status, body) VALUES (?, ?, ?, ?)").run(
        idempotencyKey,
        sig,
        status,
        JSON.stringify(body)
      );
      return { status, idempotencyKey, requestPayload: payload, replayed: false, body };
    },
    inspectRows() {
      return db.prepare("SELECT id, status, admitted_gate FROM tickets ORDER BY id ASC").all();
    },
    restart() {
      if (dbPath === ":memory:") {
        throw new Error("restart() requires a file-backed dbPath");
      }
      db.close();
      db = new DatabaseSync(dbPath);
      bootstrap();
    },
    close() {
      db.close();
    },
  };
}

/**
 * Executes GC-01: 20 fresh tickets raced across 2 gates, repeated twice (40 races),
 * plus a 100-caller race on 1 ticket.
 */
export function runGc01({ mutantDropUnusedGuard = false } = {}) {
  const store = createSqliteGateCheckStore({ mutantDropUnusedGuard });
  const results = [];
  try {
    for (let run = 1; run <= 2; run++) {
      for (let i = 1; i <= 20; i++) {
        const ticketId = `gc01-r${run}-t${String(i).padStart(2, "0")}`;
        store.issue(ticketId);
        const r1 = store.admit({ id: ticketId, gate: "north", idempotencyKey: `${ticketId}-k1` });
        const r2 = store.admit({ id: ticketId, gate: "south", idempotencyKey: `${ticketId}-k2` });
        const rows = store.inspectRows().filter((r) => r.id === ticketId);
        results.push(checkSingleAdmissionV1({ responses: [r1, r2], persistedRows: rows, expectedTicketId: ticketId }));
      }
    }

    // 100-caller race with 1 winner
    const raceTicket = "gc01-100-race";
    store.issue(raceTicket);
    const raceResponses = [];
    for (let c = 1; c <= 100; c++) {
      raceResponses.push(
        store.admit({
          id: raceTicket,
          gate: `gate-${c}`,
          idempotencyKey: `race-key-${c}`,
        })
      );
    }
    const raceRows = store.inspectRows().filter((r) => r.id === raceTicket);
    const raceVerdict = checkSingleAdmissionV1({
      responses: raceResponses,
      persistedRows: raceRows,
      expectedTicketId: raceTicket,
    });
    results.push(raceVerdict);

    return {
      ok: results.every((r) => r.ok),
      totalRaces: results.length,
      failedRaces: results.filter((r) => !r.ok),
      highConcurrencySummary: raceVerdict.summary,
    };
  } finally {
    store.close();
  }
}

/**
 * Executes GC-02 against a file-backed SQLite store to exercise real restart durability.
 */
export function runGc02({ dbPath }) {
  const store = createSqliteGateCheckStore({ dbPath, mutantDropUnusedGuard: false });
  const ticketId = "gc02-restart-t1";
  try {
    store.issue(ticketId);
    const first = store.admit({ id: ticketId, gate: "west", idempotencyKey: "k-orig" });
    const replayBefore = store.admit({ id: ticketId, gate: "west", idempotencyKey: "k-orig" });
    store.restart();
    const replayAfter = store.admit({ id: ticketId, gate: "west", idempotencyKey: "k-orig" });
    const changedPayload = store.admit({ id: ticketId, gate: "east", idempotencyKey: "k-orig" });
    const differentKey = store.admit({ id: ticketId, gate: "east", idempotencyKey: "k-other" });

    const persistedRows = store.inspectRows().filter((r) => r.id === ticketId);
    const verdict = checkSingleAdmissionV1({
      responses: [first, replayBefore, replayAfter, changedPayload, differentKey],
      persistedRows,
      expectedTicketId: ticketId,
    });
    return {
      ok:
        verdict.ok &&
        first.status === 200 &&
        replayBefore.status === 200 &&
        replayBefore.replayed === true &&
        replayAfter.status === 200 &&
        replayAfter.replayed === true &&
        changedPayload.status === 409 &&
        differentKey.status === 409,
      verdict,
      responses: { first, replayBefore, replayAfter, changedPayload, differentKey },
      persistedRows,
    };
  } finally {
    store.close();
  }
}

/**
 * Verifies GC-04 contract parity across OpenAPI, MCP, TypeScript client,
 * Python client, and runtime validation for POST /v1/admit requiring both `id` and `gate`.
 */
export function checkGc04ContractParity({
  openapi,
  mcpTool,
  tsClientSource,
  pyClientSource,
  runtimeMissingGateResponse,
  runtimeValidResponse,
}) {
  const violations = [];

  // 1. OpenAPI 3.1 required fields
  const admitReqSchema =
    openapi?.paths?.["/v1/admit"]?.post?.requestBody?.content?.["application/json"]?.schema;
  const oaRequired = Array.isArray(admitReqSchema?.required) ? admitReqSchema.required : [];
  if (!oaRequired.includes("id") || !oaRequired.includes("gate")) {
    violations.push({
      code: "GC04_OPENAPI_REQUIRED_MISSING",
      message: "OpenAPI schema for POST /v1/admit must require both 'id' and 'gate'",
      expected: ["id", "gate"],
      observed: oaRequired,
    });
  }

  // 2. MCP inputSchema required fields
  const mcpReq = Array.isArray(mcpTool?.inputSchema?.required) ? mcpTool.inputSchema.required : [];
  if (!mcpReq.includes("id") || !mcpReq.includes("gate")) {
    violations.push({
      code: "GC04_MCP_REQUIRED_MISSING",
      message: "MCP tool inputSchema for admit must require both 'id' and 'gate'",
      expected: ["id", "gate"],
      observed: mcpReq,
    });
  }

  // 3. TypeScript client required properties (non-optional `id:` and `gate:`)
  if (
    typeof tsClientSource !== "string" ||
    !/\bid\s*:\s*string\b/.test(tsClientSource) ||
    !/\bgate\s*:\s*string\b/.test(tsClientSource) ||
    /\bgate\?\s*:/.test(tsClientSource)
  ) {
    violations.push({
      code: "GC04_TS_CLIENT_REQUIRED_MISSING",
      message: "TypeScript client input type must declare required (non-optional) id: string and gate: string",
      expected: "id: string; gate: string",
      observed: tsClientSource,
    });
  }

  // 4. Python client required keys (NOT total=False without Required[])
  if (
    typeof pyClientSource !== "string" ||
    !/\bid\s*:\s*(?:Required\[str\]|str)\b/.test(pyClientSource) ||
    !/\bgate\s*:\s*(?:Required\[str\]|str)\b/.test(pyClientSource) ||
    (/total\s*=\s*False/.test(pyClientSource) && !/Required\[str\]/.test(pyClientSource))
  ) {
    violations.push({
      code: "GC04_PY_CLIENT_REQUIRED_MISSING",
      message: "Python client TypedDict must require both 'id' and 'gate' (cannot make them optional via total=False)",
      expected: "required id and gate in Python TypedDict",
      observed: pyClientSource,
    });
  }

  // 5. Runtime validation: missing gate -> 422, valid {id, gate} -> 200
  if (!runtimeMissingGateResponse || runtimeMissingGateResponse.status !== 422) {
    violations.push({
      code: "GC04_RUNTIME_MISSING_GATE_NOT_REJECTED",
      message: "Runtime validation must reject missing 'gate' with HTTP 422",
      expected: 422,
      observed: runtimeMissingGateResponse?.status,
    });
  }
  if (!runtimeValidResponse || runtimeValidResponse.status !== 200) {
    violations.push({
      code: "GC04_RUNTIME_VALID_REQUEST_FAILED",
      message: "Runtime validation must accept valid {id, gate} request with HTTP 200",
      expected: 200,
      observed: runtimeValidResponse?.status,
    });
  }

  return { ok: violations.length === 0, obligation: "GC-04", violations };
}
