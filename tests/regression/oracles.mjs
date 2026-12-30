/**
 * BloodWorker 2.0 · Independent Observer Oracles (Queue F)
 *
 * Zero trust in HTTP 200/201 self-reports or handler logs:
 * every predicate cross-checks HTTP responses against independently observed
 * persisted storage rows, receipts, outbox intents, traces, and domain invariants.
 */

export const ORACLE_SCHEMA_VERSION = "2.0.0-p1";

/**
 * Deterministic 32-bit PRNG (Mulberry32) for reproducible historical replays
 * (including SeatLab seeds 773 and 816).
 *
 * @param {number} seed
 * @returns {() => number}
 */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Convenience seeded RNG wrapper built on mulberry32.
 *
 * @param {number} seed
 */
export function createSeededRng(seed) {
  const nextFloat = mulberry32(seed);
  return {
    seed: seed >>> 0,
    nextFloat,
    nextInt(min, maxInclusive) {
      const span = maxInclusive - min + 1;
      return min + Math.floor(nextFloat() * span);
    },
    pick(items) {
      if (!Array.isArray(items) || items.length === 0) {
        throw new Error("createSeededRng.pick requires a non-empty array");
      }
      return items[Math.floor(nextFloat() * items.length)];
    },
    shuffle(items) {
      const copy = [...items];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = Math.floor(nextFloat() * (i + 1));
        [copy[i], copy[j]] = [copy[j], copy[i]];
      }
      return copy;
    },
  };
}

function stableCanonicalJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableCanonicalJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableCanonicalJson(value[k])}`).join(",")}}`;
}

/**
 * Validates a response object against a declared contract schema.
 * Strictly enforces status codes, presence of required fields, scalar types
 * (no string-for-bool coercion), integer bounds, string bounds, and enums.
 */
export function checkResponseContractV1({
  response,
  allowedStatuses,
  statusSchemas = {},
  contextLabel = "response",
}) {
  const violations = [];
  if (!response || typeof response !== "object") {
    violations.push({
      code: "RESPONSE_MISSING",
      gate: "G2:contract",
      message: `${contextLabel}: response object is missing`,
      expected: "object",
      observed: typeof response,
    });
    return { ok: false, violations };
  }

  const status = response.status;
  if (typeof status !== "number" || !Number.isInteger(status)) {
    violations.push({
      code: "INVALID_STATUS",
      gate: "G2:contract",
      message: `${contextLabel}: non-integer HTTP status`,
      expected: allowedStatuses,
      observed: status,
    });
    return { ok: false, violations };
  }

  if (status >= 500) {
    violations.push({
      code: "UNEXPECTED_SERVER_ERROR",
      gate: "G2:contract",
      message: `${contextLabel}: unexpected HTTP ${status} server error`,
      expected: allowedStatuses,
      observed: status,
    });
    return { ok: false, violations };
  }

  if (Array.isArray(allowedStatuses) && !allowedStatuses.includes(status)) {
    violations.push({
      code: "UNDECLARED_STATUS",
      gate: "G2:contract",
      message: `${contextLabel}: HTTP status ${status} is not in allowed statuses [${allowedStatuses.join(", ")}]`,
      expected: allowedStatuses,
      observed: status,
    });
    return { ok: false, violations };
  }

  const schema = statusSchemas[status] || statusSchemas[String(status)];
  if (!schema) {
    return { ok: violations.length === 0, violations };
  }

  let body = response.body;
  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch {
      violations.push({
        code: "INVALID_JSON_BODY",
        gate: "G2:contract",
        message: `${contextLabel}: HTTP ${status} body is not valid JSON`,
        expected: "JSON object",
        observed: response.body,
      });
      return { ok: false, violations };
    }
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    violations.push({
      code: "INVALID_BODY_OBJECT",
      gate: "G2:contract",
      message: `${contextLabel}: HTTP ${status} body must be a JSON object`,
      expected: "object",
      observed: Array.isArray(body) ? "array" : typeof body,
    });
    return { ok: false, violations };
  }

  for (const [field, rule] of Object.entries(schema)) {
    const present = Object.prototype.hasOwnProperty.call(body, field) && body[field] !== undefined;
    if (!present) {
      if (!rule.optional) {
        violations.push({
          code: "MISSING_REQUIRED_FIELD",
          gate: "G2:contract",
          message: `${contextLabel}: HTTP ${status} missing required field '${field}'`,
          expected: `${field}:${rule.type}`,
          observed: undefined,
        });
      }
      continue;
    }

    const val = body[field];
    if (val === null) {
      if (!rule.nullable) {
        violations.push({
          code: "UNEXPECTED_NULL",
          gate: "G2:contract",
          message: `${contextLabel}: field '${field}' cannot be null`,
          expected: rule.type,
          observed: null,
        });
      }
      continue;
    }

    if (rule.type === "bool") {
      if (typeof val !== "boolean") {
        violations.push({
          code: "TYPE_MISMATCH",
          gate: "G2:contract",
          message: `${contextLabel}: field '${field}' expected boolean, got ${typeof val} (${JSON.stringify(val)})`,
          expected: "boolean",
          observed: typeof val,
        });
      }
    } else if (rule.type === "int") {
      if (typeof val !== "number" || !Number.isInteger(val)) {
        violations.push({
          code: "TYPE_MISMATCH",
          gate: "G2:contract",
          message: `${contextLabel}: field '${field}' expected integer, got ${typeof val} (${JSON.stringify(val)})`,
          expected: "integer",
          observed: val,
        });
      } else {
        if (typeof rule.min === "number" && val < rule.min) {
          violations.push({
            code: "RANGE_VIOLATION",
            gate: "G2:contract",
            message: `${contextLabel}: field '${field}' value ${val} is below minimum ${rule.min}`,
            expected: `${rule.min}..${rule.max ?? "inf"}`,
            observed: val,
          });
        }
        if (typeof rule.max === "number" && val > rule.max) {
          violations.push({
            code: "RANGE_VIOLATION",
            gate: "G2:contract",
            message: `${contextLabel}: field '${field}' value ${val} exceeds maximum ${rule.max}`,
            expected: `${rule.min ?? "-inf"}..${rule.max}`,
            observed: val,
          });
        }
      }
    } else if (rule.type === "str") {
      if (typeof val !== "string") {
        violations.push({
          code: "TYPE_MISMATCH",
          gate: "G2:contract",
          message: `${contextLabel}: field '${field}' expected string, got ${typeof val}`,
          expected: "string",
          observed: typeof val,
        });
      } else {
        if (typeof rule.min === "number" && val.length < rule.min) {
          violations.push({
            code: "RANGE_VIOLATION",
            gate: "G2:contract",
            message: `${contextLabel}: string '${field}' length ${val.length} < min ${rule.min}`,
            expected: `len >= ${rule.min}`,
            observed: val.length,
          });
        }
        if (typeof rule.max === "number" && val.length > rule.max) {
          violations.push({
            code: "RANGE_VIOLATION",
            gate: "G2:contract",
            message: `${contextLabel}: string '${field}' length ${val.length} > max ${rule.max}`,
            expected: `len <= ${rule.max}`,
            observed: val.length,
          });
        }
      }
    } else if (rule.type === "enum") {
      if (!Array.isArray(rule.values) || !rule.values.includes(val)) {
        violations.push({
          code: "ENUM_VIOLATION",
          gate: "G2:contract",
          message: `${contextLabel}: field '${field}' value ${JSON.stringify(val)} not in enum [${(rule.values || []).join(", ")}]`,
          expected: rule.values,
          observed: val,
        });
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

const DEFAULT_GATECHECK_SCHEMAS = {
  200: {
    admitted: { type: "bool" },
    id: { type: "str", min: 1, max: 64 },
    gate: { type: "str", min: 1, max: 64 },
  },
  409: {
    error: { type: "str", min: 1, max: 128 },
  },
};

/**
 * GateCheck independent observer oracle (`GC-01`, `GC-02`, `GC-03`).
 *
 * Verifies single-admission exclusivity against BOTH observed HTTP responses
 * and independently queried persisted storage rows:
 *  - Across distinct idempotency keys: exactly 1 HTTP 200, all remaining HTTP 409.
 *  - Retries with the original idempotency key + identical payload: replay HTTP 200
 *    with the original winning gate and zero duplicate persisted admissions.
 *  - Retries with the same idempotency key + changed payload: HTTP 409 conflict.
 *  - Persisted row for `expectedTicketId` MUST exist, be marked used/admitted,
 *    and its stored winning gate MUST match the accepted 200 response's gate.
 */
export function checkSingleAdmissionV1({
  responses = [],
  persistedRows = [],
  expectedTicketId,
}) {
  const violations = [];

  if (!expectedTicketId || typeof expectedTicketId !== "string") {
    violations.push({
      code: "INVALID_ORACLE_INPUT",
      gate: "G3:INV-ADMIT-01",
      message: "expectedTicketId must be a non-empty string",
      expected: "non-empty string",
      observed: expectedTicketId,
    });
    return { ok: false, obligation: "INV-ADMIT-01", violations, summary: {} };
  }

  if (!Array.isArray(responses) || responses.length === 0) {
    violations.push({
      code: "NO_RESPONSES",
      gate: "G3:INV-ADMIT-01",
      message: `No responses observed for ticket '${expectedTicketId}'`,
      expected: ">= 1 response",
      observed: 0,
    });
    return { ok: false, obligation: "INV-ADMIT-01", violations, summary: {} };
  }

  const keyFirstPayload = new Map();
  const distinctAccepted = [];
  const replayAccepted = [];
  const conflicts = [];

  responses.forEach((resp, idx) => {
    const label = `response[${idx}]`;
    const contract = checkResponseContractV1({
      response: resp,
      allowedStatuses: [200, 409],
      statusSchemas: DEFAULT_GATECHECK_SCHEMAS,
      contextLabel: label,
    });
    if (!contract.ok) {
      violations.push(...contract.violations);
      return;
    }

    const body = typeof resp.body === "string" ? JSON.parse(resp.body) : resp.body;
    const key = resp.idempotencyKey ?? resp.key ?? `anon-${idx}`;
    const payloadObj = resp.requestPayload ?? { id: body?.id ?? expectedTicketId, gate: resp.gate ?? body?.gate ?? null };
    const payloadSig = stableCanonicalJson(payloadObj);

    const priorSig = keyFirstPayload.get(key);
    const isSameKey = priorSig !== undefined;
    const isSamePayload = isSameKey && priorSig === payloadSig;
    if (!isSameKey) {
      keyFirstPayload.set(key, payloadSig);
    }

    if (resp.status === 200) {
      if (body.admitted !== true) {
        violations.push({
          code: "INVALID_ADMITTED_FLAG",
          gate: "G3:INV-ADMIT-01",
          message: `${label}: HTTP 200 must have admitted === true`,
          expected: true,
          observed: body.admitted,
        });
      }
      if (body.id !== expectedTicketId) {
        violations.push({
          code: "TICKET_ID_MISMATCH",
          gate: "G3:INV-ADMIT-01",
          message: `${label}: HTTP 200 returned ticket id '${body.id}', expected '${expectedTicketId}'`,
          expected: expectedTicketId,
          observed: body.id,
        });
      }

      if (isSameKey && !isSamePayload) {
        violations.push({
          code: "IDEMPOTENCY_PAYLOAD_CONFLICT_MISSED",
          gate: "G3:INV-ADMIT-01",
          message: `${label}: changed payload under reused idempotency key '${key}' returned HTTP 200 instead of 409`,
          expected: 409,
          observed: 200,
        });
      } else if (isSameKey && isSamePayload) {
        replayAccepted.push({ idx, key, gate: body.gate, body });
      } else {
        distinctAccepted.push({ idx, key, gate: body.gate, body });
      }
    } else if (resp.status === 409) {
      if (isSameKey && isSamePayload && distinctAccepted.some((a) => a.key === key)) {
        violations.push({
          code: "IDEMPOTENCY_REPLAY_FAILED",
          gate: "G3:INV-ADMIT-01",
          message: `${label}: exact retry of winning key '${key}' returned HTTP 409 instead of replaying HTTP 200`,
          expected: 200,
          observed: 409,
        });
      }
      conflicts.push({ idx, key, isSameKey, isSamePayload, body });
    }
  });

  // Exactly 1 distinct winner across distinct keys
  if (distinctAccepted.length === 0) {
    violations.push({
      code: "NO_ADMISSION_WINNER",
      gate: "G3:INV-ADMIT-01",
      message: `Ticket '${expectedTicketId}' had 0 accepted admissions (expected exactly 1)`,
      expected: 1,
      observed: 0,
    });
  } else if (distinctAccepted.length > 1) {
    violations.push({
      code: "DOUBLE_ADMISSION",
      gate: "G3:INV-ADMIT-01",
      message: `Ticket '${expectedTicketId}' admitted ${distinctAccepted.length} distinct keys (${distinctAccepted.map((d) => `${d.key}@${d.gate}`).join(", ")})`,
      expected: 1,
      observed: distinctAccepted.length,
    });
  }

  // Replays must preserve the winning gate
  if (distinctAccepted.length === 1) {
    const winner = distinctAccepted[0];
    for (const rep of replayAccepted) {
      if (rep.gate !== winner.gate) {
        violations.push({
          code: "REPLAY_GATE_MISMATCH",
          gate: "G3:INV-ADMIT-01",
          message: `Replay for key '${rep.key}' returned gate '${rep.gate}', expected winner gate '${winner.gate}'`,
          expected: winner.gate,
          observed: rep.gate,
        });
      }
    }
  }

  // Independently verify persisted storage rows
  const matchingRows = (Array.isArray(persistedRows) ? persistedRows : []).filter(
    (r) => r && (r.id === expectedTicketId || r.ticket_id === expectedTicketId)
  );

  if (matchingRows.length === 0) {
    violations.push({
      code: "MISSING_PERSISTED_TICKET",
      gate: "G3:INV-ADMIT-01",
      message: `No persisted row found for ticket '${expectedTicketId}'`,
      expected: 1,
      observed: 0,
    });
  } else if (matchingRows.length > 1) {
    violations.push({
      code: "DUPLICATE_PERSISTED_ADMISSION",
      gate: "G3:INV-ADMIT-01",
      message: `Found ${matchingRows.length} persisted rows for ticket '${expectedTicketId}' (expected 1)`,
      expected: 1,
      observed: matchingRows.length,
    });
  } else {
    const row = matchingRows[0];
    const rowStatus = String(row.status ?? "").toLowerCase();
    const rowGate = row.admitted_gate ?? row.gate ?? row.winner ?? null;
    if (rowStatus !== "used" && rowStatus !== "admitted") {
      violations.push({
        code: "PERSISTED_TICKET_NOT_USED",
        gate: "G3:INV-ADMIT-01",
        message: `Persisted ticket '${expectedTicketId}' has status '${row.status}' (expected 'used' or 'admitted')`,
        expected: "used",
        observed: row.status,
      });
    }
    if (distinctAccepted.length === 1) {
      const winner = distinctAccepted[0];
      if (rowGate !== winner.gate) {
        violations.push({
          code: "PERSISTED_WINNER_MISMATCH",
          gate: "G3:INV-ADMIT-01",
          message: `Persisted winner gate '${rowGate}' does not match accepted HTTP 200 gate '${winner.gate}'`,
          expected: winner.gate,
          observed: rowGate,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    obligation: "INV-ADMIT-01",
    violations,
    summary: {
      expectedTicketId,
      totalResponses: responses.length,
      distinctAcceptedCount: distinctAccepted.length,
      replayAcceptedCount: replayAccepted.length,
      conflictCount: conflicts.length,
      winningGate: distinctAccepted[0]?.gate ?? null,
      persistedRowCount: matchingRows.length,
    },
  };
}

const DEFAULT_SEATLAB_SCHEMAS = {
  201: {
    reserved: { type: "bool" },
    show_id: { type: "str", min: 1, max: 64 },
    receipt_id: { type: "str", min: 1, max: 64 },
    qty: { type: "int", min: 1, max: 6 },
  },
  409: {
    error: { type: "str", min: 1, max: 128 },
  },
};

/**
 * SeatLab independent observer oracle (`INV-RESERVE-01`).
 *
 * Enforces:
 *  1. Strict response contract (201/409 statuses, strict bool `reserved`, integer `qty` in 1..6,
 *     required `receipt_id` and `show_id`, zero unexpected 5xx).
 *  2. `remaining >= 0` (no negative inventory / overbooking).
 *  3. `remaining + sum(receipts.qty) === initialSeats` (exact seat conservation).
 *  4. Zero duplicate receipt IDs in persisted `receipts`.
 *  5. Exact 1-to-1 correspondence between distinct accepted reservations and persisted receipts
 *     (catches `no-receipt` even if arithmetic appears plausible).
 *  6. Same-key retry semantics (same payload replays without duplicate receipt; changed payload -> 409).
 *  7. Liveness (`allowZeroStockCheck`): when eligible in-stock requests are submitted, at least one
 *     MUST succeed (catches `no-stock-path` implementations that always return 409).
 */
export function checkReservationConservationV1({
  initialSeats,
  responses = [],
  receipts = [],
  remaining,
  showId = null,
  allowZeroStockCheck = true,
  responseSchemas = DEFAULT_SEATLAB_SCHEMAS,
}) {
  const violations = [];

  if (!Number.isInteger(initialSeats) || initialSeats < 0) {
    violations.push({
      code: "INVALID_INITIAL_SEATS",
      gate: "G3:INV-RESERVE-01",
      message: `initialSeats must be a nonnegative integer, got ${initialSeats}`,
      expected: "integer >= 0",
      observed: initialSeats,
    });
    return { ok: false, obligation: "INV-RESERVE-01", violations, summary: {} };
  }

  // 1. Check persisted remaining seats >= 0
  if (!Number.isInteger(remaining)) {
    violations.push({
      code: "INVALID_REMAINING",
      gate: "G3:INV-RESERVE-01",
      message: `Persisted remaining seats must be an integer, got ${JSON.stringify(remaining)}`,
      expected: "integer >= 0",
      observed: remaining,
    });
  } else if (remaining < 0) {
    violations.push({
      code: "OVERBOOK_NEGATIVE_BALANCE",
      gate: "G3:INV-RESERVE-01",
      message: `Persisted remaining seats is negative (${remaining}); overbooking occurred`,
      expected: ">= 0",
      observed: remaining,
    });
  }

  // 2. Inspect persisted receipts independently (zero duplicates, valid qty, show match)
  const receiptList = Array.isArray(receipts) ? receipts : [];
  const receiptsById = new Map();
  let sumReceiptsQty = 0;

  for (let i = 0; i < receiptList.length; i++) {
    const r = receiptList[i];
    const rid = r?.id ?? r?.receipt_id ?? null;
    if (!rid || typeof rid !== "string") {
      violations.push({
        code: "INVALID_RECEIPT_ROW",
        gate: "G3:INV-RESERVE-01",
        message: `Persisted receipt[${i}] missing valid string id`,
        expected: "non-empty string",
        observed: rid,
      });
      continue;
    }
    if (receiptsById.has(rid)) {
      violations.push({
        code: "DUPLICATE_RECEIPT",
        gate: "G3:INV-RESERVE-01",
        message: `Duplicate persisted receipt id '${rid}'`,
        expected: 1,
        observed: "duplicate",
      });
      continue;
    }
    if (!Number.isInteger(r.qty) || r.qty <= 0) {
      violations.push({
        code: "INVALID_RECEIPT_QTY",
        gate: "G3:INV-RESERVE-01",
        message: `Persisted receipt '${rid}' has invalid qty ${JSON.stringify(r.qty)}`,
        expected: "positive integer",
        observed: r.qty,
      });
      continue;
    }
    if (showId && r.show_id && r.show_id !== showId) {
      violations.push({
        code: "RECEIPT_SHOW_MISMATCH",
        gate: "G3:INV-RESERVE-01",
        message: `Persisted receipt '${rid}' belongs to show '${r.show_id}', expected '${showId}'`,
        expected: showId,
        observed: r.show_id,
      });
    }
    receiptsById.set(rid, r);
    sumReceiptsQty += r.qty;
  }

  // 3. Seat conservation equation: remaining + sum(receipts.qty) === initialSeats
  if (Number.isInteger(remaining) && remaining + sumReceiptsQty !== initialSeats) {
    violations.push({
      code: "CONSERVATION_MISMATCH",
      gate: "G3:INV-RESERVE-01",
      message: `Seat conservation violated: remaining (${remaining}) + sum(receipts.qty) (${sumReceiptsQty}) = ${remaining + sumReceiptsQty}, expected initialSeats (${initialSeats})`,
      expected: initialSeats,
      observed: remaining + sumReceiptsQty,
    });
  }

  // 4. Inspect every HTTP response against response contract and retry rules
  const keyFirstPayload = new Map();
  const distinctAcceptedByReceiptId = new Map();
  const distinctAcceptedByKey = new Map();
  let replayCount = 0;
  let conflictCount = 0;
  let eligibleInStockRequestCount = 0;

  responses.forEach((resp, idx) => {
    const label = `response[${idx}]`;
    const contract = checkResponseContractV1({
      response: resp,
      allowedStatuses: [201, 409],
      statusSchemas: responseSchemas,
      contextLabel: label,
    });
    if (!contract.ok) {
      violations.push(...contract.violations);
      return;
    }

    const body = typeof resp.body === "string" ? JSON.parse(resp.body) : resp.body;
    const key = resp.idempotencyKey ?? resp.key ?? `req-${idx}`;
    const reqQty = resp.requestPayload?.qty ?? resp.requestedQty ?? body?.qty ?? null;
    const reqReceiptId = resp.requestPayload?.receipt_id ?? body?.receipt_id ?? null;
    const payloadObj = resp.requestPayload ?? {
      show_id: showId ?? body?.show_id ?? null,
      receipt_id: reqReceiptId,
      qty: reqQty,
    };
    const payloadSig = stableCanonicalJson(payloadObj);

    const priorSig = keyFirstPayload.get(key);
    const isSameKey = priorSig !== undefined;
    const isSamePayload = isSameKey && priorSig === payloadSig;
    if (!isSameKey) {
      keyFirstPayload.set(key, payloadSig);
    }

    // Track whether this request was an eligible in-stock request
    if (
      !isSameKey &&
      Number.isInteger(reqQty) &&
      reqQty >= 1 &&
      reqQty <= 6 &&
      reqQty <= initialSeats &&
      resp.expectConflict !== true
    ) {
      eligibleInStockRequestCount++;
    }

    if (resp.status === 201) {
      if (body.reserved !== true) {
        violations.push({
          code: "INVALID_RESERVED_FLAG",
          gate: "G2:contract",
          message: `${label}: HTTP 201 must have reserved === true`,
          expected: true,
          observed: body.reserved,
        });
      }
      if (showId && body.show_id !== showId) {
        violations.push({
          code: "RESPONSE_SHOW_MISMATCH",
          gate: "G2:contract",
          message: `${label}: HTTP 201 show_id '${body.show_id}' != expected '${showId}'`,
          expected: showId,
          observed: body.show_id,
        });
      }
      if (isSameKey && !isSamePayload) {
        violations.push({
          code: "IDEMPOTENCY_PAYLOAD_CONFLICT_MISSED",
          gate: "G3:INV-RESERVE-01",
          message: `${label}: changed payload under reused key '${key}' returned 201 instead of 409`,
          expected: 409,
          observed: 201,
        });
        return;
      }
      if (isSameKey && isSamePayload) {
        replayCount++;
        const firstAccepted = distinctAcceptedByKey.get(key);
        if (firstAccepted && firstAccepted.receipt_id !== body.receipt_id) {
          violations.push({
            code: "REPLAY_RECEIPT_MISMATCH",
            gate: "G3:INV-RESERVE-01",
            message: `${label}: replay for key '${key}' returned receipt '${body.receipt_id}' instead of '${firstAccepted.receipt_id}'`,
            expected: firstAccepted.receipt_id,
            observed: body.receipt_id,
          });
        }
        return;
      }

      // Distinct accepted reservation
      if (distinctAcceptedByReceiptId.has(body.receipt_id)) {
        violations.push({
          code: "DUPLICATE_ACCEPTED_RECEIPT_ID",
          gate: "G3:INV-RESERVE-01",
          message: `${label}: distinct key '${key}' accepted duplicate receipt_id '${body.receipt_id}'`,
          expected: 409,
          observed: 201,
        });
        return;
      }
      const entry = { key, receipt_id: body.receipt_id, qty: body.qty, show_id: body.show_id, idx };
      distinctAcceptedByReceiptId.set(body.receipt_id, entry);
      distinctAcceptedByKey.set(key, entry);
    } else if (resp.status === 409) {
      if (isSameKey && isSamePayload && distinctAcceptedByKey.has(key)) {
        violations.push({
          code: "IDEMPOTENCY_REPLAY_FAILED",
          gate: "G3:INV-RESERVE-01",
          message: `${label}: exact retry of winning key '${key}' returned 409 instead of replaying 201`,
          expected: 201,
          observed: 409,
        });
      }
      conflictCount++;
    }
  });

  // 5. Exact 1-to-1 match between distinct accepted reservations and persisted receipts
  let sumAcceptedQty = 0;
  for (const [rid, acc] of distinctAcceptedByReceiptId.entries()) {
    sumAcceptedQty += acc.qty;
    const stored = receiptsById.get(rid);
    if (!stored) {
      violations.push({
        code: "MISSING_RECEIPT",
        gate: "G3:INV-RESERVE-01",
        message: `Accepted reservation '${rid}' (qty=${acc.qty}) has no matching persisted receipt`,
        expected: { id: rid, qty: acc.qty },
        observed: null,
      });
    } else if (stored.qty !== acc.qty) {
      violations.push({
        code: "RECEIPT_QTY_MISMATCH",
        gate: "G3:INV-RESERVE-01",
        message: `Persisted receipt '${rid}' qty (${stored.qty}) != accepted response qty (${acc.qty})`,
        expected: acc.qty,
        observed: stored.qty,
      });
    }
  }

  for (const [rid, stored] of receiptsById.entries()) {
    if (!distinctAcceptedByReceiptId.has(rid)) {
      violations.push({
        code: "ORPHAN_RECEIPT",
        gate: "G3:INV-RESERVE-01",
        message: `Persisted receipt '${rid}' (qty=${stored.qty}) has no matching distinct accepted reservation`,
        expected: "matching accepted reservation",
        observed: stored,
      });
    }
  }

  // Also check if accepted qty exceeds initialSeats (catches overbook even if receipts weren't stored)
  if (sumAcceptedQty > initialSeats) {
    violations.push({
      code: "OVERBOOK_ACCEPTED_EXCEEDS_CAPACITY",
      gate: "G3:INV-RESERVE-01",
      message: `Sum of distinct accepted quantities (${sumAcceptedQty}) exceeds initialSeats (${initialSeats})`,
      expected: `<= ${initialSeats}`,
      observed: sumAcceptedQty,
    });
  }

  // 6. Liveness: eligible in-stock request must succeed (catches `no-stock-path`)
  if (
    allowZeroStockCheck &&
    initialSeats > 0 &&
    eligibleInStockRequestCount > 0 &&
    distinctAcceptedByReceiptId.size === 0
  ) {
    violations.push({
      code: "NO_STOCK_PATH_VIOLATION",
      gate: "G3:INV-RESERVE-01",
      message: `${eligibleInStockRequestCount} eligible in-stock request(s) were submitted against ${initialSeats} seats, yet 0 succeeded`,
      expected: ">= 1 accepted reservation",
      observed: 0,
    });
  }

  return {
    ok: violations.length === 0,
    obligation: "INV-RESERVE-01",
    violations,
    summary: {
      showId,
      initialSeats,
      remaining,
      sumReceiptsQty,
      distinctAcceptedCount: distinctAcceptedByReceiptId.size,
      replayCount,
      conflictCount,
      persistedReceiptCount: receiptsById.size,
      eligibleInStockRequestCount,
    },
  };
}

/**
 * Multi-service Verified Fabric oracle covering FAB-01 through FAB-14.
 */
export function checkFabricOrderConservationV1({
  orders = [],
  inventoryRows = [],
  receipts = [],
  outboxRows = [],
  fulfillments = [],
  traces = [],
  budget = null,
  boundaryChecks = null,
  previewRuns = [],
  reconciliations = [],
  compensations = [],
  sharedBindingOps = [],
  topology = null,
  compatibility = null,
}) {
  const violations = [];
  const checkedCases = new Set();

  const invBySku = new Map();
  for (const row of inventoryRows) {
    if (!row || !row.sku) continue;
    invBySku.set(`${row.tenantId ?? "default"}:${row.sku}`, row);
  }

  const receiptsByOrder = new Map();
  const seenReceiptIds = new Set();
  for (const r of receipts) {
    if (!r || !r.id) continue;
    if (seenReceiptIds.has(r.id)) {
      violations.push({
        code: "FAB_DUPLICATE_RECEIPT",
        caseId: "FAB-06",
        gate: "G4:fabric",
        message: `Duplicate inventory receipt '${r.id}' persisted`,
        expected: 1,
        observed: "duplicate",
      });
      continue;
    }
    seenReceiptIds.add(r.id);
    const list = receiptsByOrder.get(r.orderId) || [];
    list.push(r);
    receiptsByOrder.set(r.orderId, list);
  }

  const outboxByOrder = new Map();
  for (const ob of outboxRows) {
    if (!ob || !ob.orderId) continue;
    const list = outboxByOrder.get(ob.orderId) || [];
    list.push(ob);
    outboxByOrder.set(ob.orderId, list);
  }

  const fulfillmentsByOrder = new Map();
  for (const f of fulfillments) {
    if (!f || !f.orderId) continue;
    const list = fulfillmentsByOrder.get(f.orderId) || [];
    list.push(f);
    fulfillmentsByOrder.set(f.orderId, list);
  }

  const reconByOrder = new Map();
  for (const rec of reconciliations) {
    if (!rec || !rec.orderId) continue;
    const list = reconByOrder.get(rec.orderId) || [];
    list.push(rec);
    reconByOrder.set(rec.orderId, list);
  }

  // FAB-12: Missing required peer or disabled observer blocks whole-mesh pass
  if (topology) {
    checkedCases.add("FAB-12");
    if (Array.isArray(topology.missingPeers) && topology.missingPeers.length > 0) {
      violations.push({
        code: "FAB_MISSING_REQUIRED_PEER",
        caseId: "FAB-12",
        gate: "G4:fabric",
        message: `Required peer(s) unavailable: ${topology.missingPeers.join(", ")}`,
        expected: "all required peers running",
        observed: topology.missingPeers,
      });
    }
    if (topology.observerDisabled === true) {
      violations.push({
        code: "FAB_OBSERVER_DISABLED",
        caseId: "FAB-12",
        gate: "G4:fabric",
        message: "Independent storage/effect observer was disabled; whole-mesh gate cannot pass",
        expected: "observer active",
        observed: "disabled",
      });
    }
  }

  // FAB-01, FAB-06, FAB-07, FAB-08, FAB-09, FAB-10: Per-order conservation, receipts, outbox, fulfillments & terminal races
  if (orders.length > 0) {
    checkedCases.add("FAB-01");
  }
  const debitedBySku = new Map();

  for (const order of orders) {
    const orderReceipts = receiptsByOrder.get(order.id) || [];
    const orderOutbox = outboxByOrder.get(order.id) || [];
    const orderFulfillments = fulfillmentsByOrder.get(order.id) || [];
    const orderRecons = reconByOrder.get(order.id) || [];

    // FAB-06 / FAB-07: Never more than 1 receipt or 1 fulfillment per order
    if (orderReceipts.length > 1) {
      checkedCases.add("FAB-06");
      violations.push({
        code: "FAB_DOUBLE_DEBIT_RECEIPT",
        caseId: "FAB-06",
        gate: "G4:fabric",
        message: `Order '${order.id}' has ${orderReceipts.length} inventory receipts (expected <= 1)`,
        expected: 1,
        observed: orderReceipts.length,
      });
    }
    if (orderFulfillments.length > 1) {
      checkedCases.add("FAB-07");
      violations.push({
        code: "FAB_DUPLICATE_FULFILLMENT",
        caseId: "FAB-07",
        gate: "G4:fabric",
        message: `Order '${order.id}' has ${orderFulfillments.length} fulfillment records (expected <= 1)`,
        expected: 1,
        observed: orderFulfillments.length,
      });
    }

    // FAB-08: Confirmed order MUST have a durable receipt and valid peer response
    if (order.status === "confirmed" || order.status === "fulfilled" || order.status === "redeemed") {
      if (orderReceipts.length !== 1) {
        checkedCases.add("FAB-08");
        violations.push({
          code: "FAB_CONFIRMED_WITHOUT_RECEIPT",
          caseId: "FAB-08",
          gate: "G4:fabric",
          message: `Order '${order.id}' is '${order.status}' without a durable inventory receipt`,
          expected: 1,
          observed: orderReceipts.length,
        });
      }
      if (order.peerResponseMalformed === true) {
        checkedCases.add("FAB-08");
        violations.push({
          code: "FAB_MALFORMED_PEER_ACCEPTED",
          caseId: "FAB-08",
          gate: "G4:fabric",
          message: `Order '${order.id}' reached '${order.status}' despite malformed peer response`,
          expected: "rejected",
          observed: order.status,
        });
      }
      if (orderOutbox.length === 0 && orderFulfillments.length === 0) {
        violations.push({
          code: "FAB_MISSING_FULFILLMENT_INTENT",
          caseId: "FAB-01",
          gate: "G4:fabric",
          message: `Confirmed order '${order.id}' has neither outbox intent nor fulfillment record`,
          expected: ">= 1 outbox or fulfillment",
          observed: 0,
        });
      }
    }

    // FAB-06: Pre-commit failed order must have 0 debit / 0 receipts
    if (order.status === "failed_pre_commit") {
      checkedCases.add("FAB-06");
      if (orderReceipts.length > 0 || orderFulfillments.length > 0) {
        violations.push({
          code: "FAB_PRE_COMMIT_LEAKED_EFFECT",
          caseId: "FAB-06",
          gate: "G4:fabric",
          message: `Pre-commit failed order '${order.id}' leaked ${orderReceipts.length} receipt(s) and ${orderFulfillments.length} fulfillment(s)`,
          expected: 0,
          observed: { receipts: orderReceipts.length, fulfillments: orderFulfillments.length },
        });
      }
    }

    // FAB-09: Exhausted retries must have bounded attempts, typed cause, and durable recovery record
    if (order.retryExhausted === true) {
      checkedCases.add("FAB-09");
      if (
        typeof order.maxRetries === "number" &&
        typeof order.attempts === "number" &&
        order.attempts > order.maxRetries + 1
      ) {
        violations.push({
          code: "FAB_UNBOUNDED_RETRIES",
          caseId: "FAB-09",
          gate: "G4:fabric",
          message: `Order '${order.id}' ran ${order.attempts} attempts exceeding maxRetries+1 (${order.maxRetries + 1})`,
          expected: `<= ${order.maxRetries + 1}`,
          observed: order.attempts,
        });
      }
      if (!order.typedCause || (order.status !== "failed" && order.status !== "reconciling" && order.status !== "compensated")) {
        violations.push({
          code: "FAB_RETRY_EXHAUSTION_UNTYPED",
          caseId: "FAB-09",
          gate: "G4:fabric",
          message: `Retry-exhausted order '${order.id}' missing terminal state or typed cause`,
          expected: "terminal status + typedCause",
          observed: { status: order.status, typedCause: order.typedCause },
        });
      }
      if (orderRecons.length === 0 && !order.dlqRecorded) {
        violations.push({
          code: "FAB_MISSING_RECOVERY_RECORD",
          caseId: "FAB-09",
          gate: "G4:fabric",
          message: `Retry-exhausted order '${order.id}' has no durable reconciliation or DLQ record`,
          expected: "durable recovery record",
          observed: "none",
        });
      }
    }

    // FAB-10: Competing terminal transitions (cancel/refund vs fulfill/redeem)
    const activeFulfilled = orderFulfillments.some(
      (f) => f.state === "fulfilled" || f.state === "redeemed" || f.state === "delivered"
    );
    const activeRefundOrCancel = order.refundGranted === true || order.status === "cancelled" || order.status === "refunded";
    if (order.competingTerminalRace === true || (activeFulfilled && activeRefundOrCancel)) {
      checkedCases.add("FAB-10");
      if (activeFulfilled && activeRefundOrCancel && order.status !== "reconciling") {
        violations.push({
          code: "FAB_DOUBLE_TERMINAL_ENTITLEMENT",
          caseId: "FAB-10",
          gate: "G4:fabric",
          message: `Order '${order.id}' holds both active fulfillment and cancel/refund without entering reconciliation`,
          expected: "single terminal state or reconciling",
          observed: { orderStatus: order.status, activeFulfilled, refundGranted: order.refundGranted },
        });
      }
      if (activeFulfilled && order.cancelRequestedAfterDelivery === true && orderRecons.length === 0) {
        violations.push({
          code: "FAB_POST_DELIVERY_CANCEL_UNRECONCILED",
          caseId: "FAB-10",
          gate: "G4:fabric",
          message: `Delivered order '${order.id}' received cancel/refund request without entering declared reconciliation path`,
          expected: ">= 1 reconciliation record",
          observed: 0,
        });
      }
    }

    // Accumulate net debited qty per (tenant, sku) for active receipts (not compensated/restored)
    for (const r of orderReceipts) {
      if (r.compensated === true || r.restored === true) continue;
      const k = `${r.tenantId ?? order.tenantId ?? "default"}:${r.sku ?? order.sku}`;
      debitedBySku.set(k, (debitedBySku.get(k) || 0) + (r.qty ?? order.qty ?? 0));
    }
  }

  // Inventory conservation across all inventory rows
  for (const [k, row] of invBySku.entries()) {
    if (!Number.isInteger(row.remaining) || row.remaining < 0) {
      violations.push({
        code: "FAB_NEGATIVE_INVENTORY",
        caseId: "FAB-01",
        gate: "G4:fabric",
        message: `Inventory '${k}' has negative remaining balance (${row.remaining})`,
        expected: ">= 0",
        observed: row.remaining,
      });
    }
    const debited = debitedBySku.get(k) || 0;
    if (Number.isInteger(row.initial) && row.remaining + debited !== row.initial) {
      violations.push({
        code: "FAB_INVENTORY_CONSERVATION_MISMATCH",
        caseId: "FAB-01",
        gate: "G4:fabric",
        message: `Inventory '${k}' conservation mismatch: remaining (${row.remaining}) + active receipts (${debited}) != initial (${row.initial})`,
        expected: row.initial,
        observed: row.remaining + debited,
      });
    }
  }

  // FAB-02: Trace lineage & hop limits
  if (Array.isArray(traces) && traces.length > 0) {
    checkedCases.add("FAB-02");
    const seenRoots = new Set();
    for (let tIdx = 0; tIdx < traces.length; tIdx++) {
      const tr = traces[tIdx];
      const spans = Array.isArray(tr.spans) ? tr.spans : [];
      if (!tr.traceId) {
        violations.push({
          code: "FAB_MISSING_TRACE_ID",
          caseId: "FAB-02",
          gate: "G4:fabric",
          message: `traces[${tIdx}] missing root traceId`,
          expected: "non-empty traceId",
          observed: tr.traceId,
        });
        continue;
      }
      if (seenRoots.has(tr.traceId)) {
        violations.push({
          code: "FAB_REUSED_ROOT_TRACE_ID",
          caseId: "FAB-02",
          gate: "G4:fabric",
          message: `Distinct requests reused identical root traceId '${tr.traceId}'`,
          expected: "unique root traceId per request",
          observed: tr.traceId,
        });
      }
      seenRoots.add(tr.traceId);

      const spanIds = new Set();
      let prevHop = 0;
      for (let sIdx = 0; sIdx < spans.length; sIdx++) {
        const sp = spans[sIdx];
        if (sp.traceId && sp.traceId !== tr.traceId) {
          violations.push({
            code: "FAB_TRACE_ROOT_DRIFT",
            caseId: "FAB-02",
            gate: "G4:fabric",
            message: `Span '${sp.spanId}' drifted to traceId '${sp.traceId}' instead of root '${tr.traceId}'`,
            expected: tr.traceId,
            observed: sp.traceId,
          });
        }
        if (!sp.spanId || spanIds.has(sp.spanId)) {
          violations.push({
            code: "FAB_DUPLICATE_OR_MISSING_SPAN_ID",
            caseId: "FAB-02",
            gate: "G4:fabric",
            message: `Trace '${tr.traceId}' span[${sIdx}] has missing or duplicate spanId '${sp.spanId}'`,
            expected: "unique non-empty spanId",
            observed: sp.spanId,
          });
        }
        spanIds.add(sp.spanId);
        if (sIdx > 0 && (!sp.parentSpanId || !spanIds.has(sp.parentSpanId))) {
          violations.push({
            code: "FAB_BROKEN_PARENT_SPAN",
            caseId: "FAB-02",
            gate: "G4:fabric",
            message: `Span '${sp.spanId}' parentSpanId '${sp.parentSpanId}' not found among prior spans`,
            expected: "valid prior parentSpanId",
            observed: sp.parentSpanId,
          });
        }
        if (typeof sp.hop === "number") {
          if (sp.hop !== prevHop + 1 && sIdx > 0 && sp.hop <= prevHop) {
            violations.push({
              code: "FAB_HOP_NOT_INCREMENTED",
              caseId: "FAB-02",
              gate: "G4:fabric",
              message: `Span '${sp.spanId}' hop=${sp.hop} did not increment from previous hop=${prevHop}`,
              expected: prevHop + 1,
              observed: sp.hop,
            });
          }
          if (typeof tr.maxHops === "number" && sp.hop > tr.maxHops && sp.effectApplied === true) {
            violations.push({
              code: "FAB_HOP_LIMIT_BYPASSED",
              caseId: "FAB-02",
              gate: "G4:fabric",
              message: `Span '${sp.spanId}' at hop ${sp.hop} exceeded maxHops (${tr.maxHops}) yet applied an effect`,
              expected: "denied with zero effect",
              observed: "effectApplied=true",
            });
          }
          prevHop = sp.hop;
        }
      }
    }
  }

  // FAB-03: Finite root budget conservation across fan-out and retries
  if (budget) {
    checkedCases.add("FAB-03");
    if (budget.consumed > budget.initial) {
      violations.push({
        code: "FAB_BUDGET_OVERCONSUMED",
        caseId: "FAB-03",
        gate: "G4:fabric",
        message: `Consumed budget (${budget.consumed}) exceeds initial root budget (${budget.initial})`,
        expected: `<= ${budget.initial}`,
        observed: budget.consumed,
      });
    }
    if (typeof budget.expectedConsumed === "number" && budget.consumed !== budget.expectedConsumed) {
      violations.push({
        code: "FAB_BUDGET_TOTAL_MISMATCH",
        caseId: "FAB-03",
        gate: "G4:fabric",
        message: `Consumed budget (${budget.consumed}) != expected (${budget.expectedConsumed})`,
        expected: budget.expectedConsumed,
        observed: budget.consumed,
      });
    }
    if (typeof budget.expectedExecutedPeers === "number" && budget.executedPeers !== budget.expectedExecutedPeers) {
      violations.push({
        code: "FAB_BUDGET_PEER_COUNT_MISMATCH",
        caseId: "FAB-03",
        gate: "G4:fabric",
        message: `Executed peer count (${budget.executedPeers}) != expected (${budget.expectedExecutedPeers})`,
        expected: budget.expectedExecutedPeers,
        observed: budget.executedPeers,
      });
    }
    if (typeof budget.expectedDeniedPeers === "number" && budget.deniedPeers !== budget.expectedDeniedPeers) {
      violations.push({
        code: "FAB_BUDGET_DENIAL_COUNT_MISMATCH",
        caseId: "FAB-03",
        gate: "G4:fabric",
        message: `Denied peer count (${budget.deniedPeers}) != expected (${budget.expectedDeniedPeers})`,
        expected: budget.expectedDeniedPeers,
        observed: budget.deniedPeers,
      });
    }
    if (budget.retryDoubleDebited === true) {
      violations.push({
        code: "FAB_BUDGET_RETRY_DOUBLE_DEBIT",
        caseId: "FAB-03",
        gate: "G4:fabric",
        message: "Retry debited root budget twice",
        expected: false,
        observed: true,
      });
    }
  }

  // FAB-04: Undeclared operation, wrong method, scope mismatch, and tenant isolation
  if (boundaryChecks) {
    checkedCases.add("FAB-04");
    for (const check of boundaryChecks.rejectedCalls || []) {
      if (check.allowed === true || check.sideEffectObserved === true) {
        violations.push({
          code: "FAB_BOUNDARY_BYPASS",
          caseId: "FAB-04",
          gate: "G4:fabric",
          message: `Boundary check '${check.kind}' was allowed or produced side effect`,
          expected: "typed rejection with zero side effect",
          observed: check,
        });
      }
    }
    if (boundaryChecks.crossTenantMutationObserved === true) {
      violations.push({
        code: "FAB_TENANT_ISOLATION_BREACH",
        caseId: "FAB-04",
        gate: "G4:fabric",
        message: "Operation for one tenant mutated or leaked data belonging to another tenant sharing the same local ID",
        expected: "isolated tenant data",
        observed: "crossTenantMutationObserved=true",
      });
    }
  }

  // FAB-05: Preview / simulation side-effect purity
  if (Array.isArray(previewRuns) && previewRuns.length > 0) {
    checkedCases.add("FAB-05");
    for (const run of previewRuns) {
      if ((run.businessWrites ?? 0) > 0 || (run.outboundEffects ?? 0) > 0) {
        violations.push({
          code: "FAB_PREVIEW_SIDE_EFFECT",
          caseId: "FAB-05",
          gate: "G4:fabric",
          message: `Mode '${run.mode}' produced ${run.businessWrites ?? 0} writes and ${run.outboundEffects ?? 0} outbound effects (expected 0)`,
          expected: { businessWrites: 0, outboundEffects: 0 },
          observed: { businessWrites: run.businessWrites ?? 0, outboundEffects: run.outboundEffects ?? 0 },
        });
      }
    }
  }

  // FAB-11: Consumer compatibility during upgrade
  if (compatibility) {
    checkedCases.add("FAB-11");
    if (compatibility.compatiblePeerSucceeded === false) {
      violations.push({
        code: "FAB_COMPATIBLE_PEER_BROKEN",
        caseId: "FAB-11",
        gate: "G5:evolution",
        message: "Compatible consumer failed during upgrade rehearsal",
        expected: true,
        observed: false,
      });
    }
    if (compatibility.incompatiblePeerBlocked === false) {
      violations.push({
        code: "FAB_INCOMPATIBLE_PEER_NOT_BLOCKED",
        caseId: "FAB-11",
        gate: "G5:evolution",
        message: "Incompatible consumer was not blocked before rollout",
        expected: true,
        observed: false,
      });
    }
  }

  // FAB-13: Two distinct operations on a shared peer binding
  if (Array.isArray(sharedBindingOps) && sharedBindingOps.length > 0) {
    checkedCases.add("FAB-13");
    const opsByKey = new Set(sharedBindingOps.map((op) => `${op.method} ${op.route}`));
    if (opsByKey.size < 2) {
      violations.push({
        code: "FAB_SHARED_BINDING_DEDUP_COLLISION",
        caseId: "FAB-13",
        gate: "G4:fabric",
        message: "Shared peer binding must execute at least 2 distinct operations",
        expected: ">= 2 distinct operations",
        observed: opsByKey.size,
      });
    }
    for (const op of sharedBindingOps) {
      if (op.observedMethod !== op.expectedMethod || op.observedStatus !== op.expectedStatus || op.observedCost !== op.expectedCost) {
        violations.push({
          code: "FAB_SHARED_BINDING_OP_MISMATCH",
          caseId: "FAB-13",
          gate: "G4:fabric",
          message: `Shared binding op '${op.route}' mismatched expected method/status/cost`,
          expected: { method: op.expectedMethod, status: op.expectedStatus, cost: op.expectedCost },
          observed: { method: op.observedMethod, status: op.observedStatus, cost: op.observedCost },
        });
      }
    }
  }

  // FAB-14: Queue handler failure, retry exhaustion, and actual runtime compensation
  if (Array.isArray(compensations) && compensations.length > 0) {
    checkedCases.add("FAB-14");
    for (const comp of compensations) {
      if (comp.executedAtRuntime !== true || comp.persistedStateRestored !== true) {
        violations.push({
          code: "FAB_COMPENSATOR_NOT_EXECUTED",
          caseId: "FAB-14",
          gate: "G4:fabric",
          message: `Compensator for '${comp.orderId}' was not executed at runtime or did not restore persisted state`,
          expected: { executedAtRuntime: true, persistedStateRestored: true },
          observed: { executedAtRuntime: comp.executedAtRuntime, persistedStateRestored: comp.persistedStateRestored },
        });
      }
      if (comp.duplicateAfterRestartCount && comp.duplicateAfterRestartCount > 0) {
        violations.push({
          code: "FAB_COMPENSATOR_DUPLICATE_AFTER_RESTART",
          caseId: "FAB-14",
          gate: "G4:fabric",
          message: `Compensator for '${comp.orderId}' double-applied after restart redelivery`,
          expected: 0,
          observed: comp.duplicateAfterRestartCount,
        });
      }
    }
  }

  return {
    ok: violations.length === 0,
    obligation: "INV-FABRIC-01",
    checkedCases: [...checkedCases].sort(),
    violations,
    summary: {
      orderCount: orders.length,
      receiptCount: seenReceiptIds.size,
      fulfillmentCount: fulfillments.length,
      traceCount: traces.length,
      violationCount: violations.length,
    },
  };
}

/**
 * Synthetic Slappcard entitlement & consent oracle (`INV-SLAPPCARD-01`).
 *
 * Enforces:
 *  1. Shared-link scans create 0 sales/orders and 0 marketing consents.
 *  2. Serialized 1-time claim: at most 1 active grant per serialized card ID
 *     (return/replacement requires prior grant status === 'returned'/'revoked').
 *  3. Paid fulfillment requires an authoritative confirmed payment matching
 *     orderId, amount, currency, and tenantId (unless explicitly recorded comp).
 *  4. Late payment arriving after hold expiry creates a durable exception record
 *     and NEVER revokes or steals a 2nd buyer's active card grant.
 *  5. Optional fan consent is strictly separated from fulfillment (no auto-consent).
 */
export function checkSlappcardEntitlementV1({
  scans = [],
  orders = [],
  payments = [],
  grants = [],
  consents = [],
  exceptions = [],
}) {
  const violations = [];

  const ordersById = new Map(orders.map((o) => [o.id, o]));
  const paymentsByOrderId = new Map();
  for (const p of payments) {
    if (!p || !p.orderId) continue;
    const list = paymentsByOrderId.get(p.orderId) || [];
    list.push(p);
    paymentsByOrderId.set(p.orderId, list);
  }

  // 1. Legacy shared-link scan creates 0 sales & 0 marketing consents
  for (const scan of scans) {
    if (!scan) continue;
    const createdOrders = orders.filter((o) => o.sourceScanId === scan.id);
    if (createdOrders.length > 0) {
      violations.push({
        code: "SLAPPCARD_SCAN_CREATED_ORDER",
        gate: "G4:slappcard",
        message: `Shared-link scan '${scan.id}' created ${createdOrders.length} order(s) (expected 0)`,
        expected: 0,
        observed: createdOrders.length,
      });
    }
    const createdConsents = consents.filter(
      (c) => c.sourceScanId === scan.id || (c.source === "scan" && c.granted === true)
    );
    if (createdConsents.length > 0) {
      violations.push({
        code: "SLAPPCARD_SCAN_GRANTED_CONSENT",
        gate: "G4:slappcard",
        message: `Shared-link scan '${scan.id}' granted marketing consent (forbidden)`,
        expected: 0,
        observed: createdConsents.length,
      });
    }
  }

  // 2. Serialized 1-time claim & return/replacement semantics
  const activeGrantsByCard = new Map();
  const grantsByOrder = new Map();
  for (const g of grants) {
    if (!g) continue;
    if (g.orderId) {
      const list = grantsByOrder.get(g.orderId) || [];
      list.push(g);
      grantsByOrder.set(g.orderId, list);
    }
    if (g.cardSerial) {
      const isActive = g.status === "active" || g.status === "claimed" || g.status === "granted";
      if (isActive) {
        const list = activeGrantsByCard.get(g.cardSerial) || [];
        list.push(g);
        activeGrantsByCard.set(g.cardSerial, list);
      }
    }
  }

  for (const [serial, activeList] of activeGrantsByCard.entries()) {
    if (activeList.length > 1) {
      violations.push({
        code: "SLAPPCARD_DOUBLE_ACTIVE_CLAIM",
        gate: "G4:slappcard",
        message: `Serialized card '${serial}' has ${activeList.length} simultaneous active grants (expected <= 1)`,
        expected: 1,
        observed: activeList.map((g) => ({ grantId: g.id, buyerId: g.buyerId, orderId: g.orderId })),
      });
    }
  }

  for (const [orderId, gList] of grantsByOrder.entries()) {
    const active = gList.filter((g) => g.status === "active" || g.status === "claimed" || g.status === "granted");
    if (active.length > 1) {
      violations.push({
        code: "SLAPPCARD_DUPLICATE_ORDER_GRANT",
        gate: "G4:slappcard",
        message: `Order '${orderId}' produced ${active.length} active grants (duplicate payment/claim not deduplicated)`,
        expected: 1,
        observed: active.length,
      });
    }
  }

  // 3. Paid fulfillment must match authoritative confirmed payment (orderId, amount, currency, tenantId) or explicit comp
  for (const g of grants) {
    if (!g) continue;
    const isActiveOrDelivered = g.status === "active" || g.status === "claimed" || g.status === "granted";
    if (!isActiveOrDelivered) continue;

    if (g.comp === true) {
      if (!g.compReason || typeof g.compReason !== "string") {
        violations.push({
          code: "SLAPPCARD_UNRECORDED_COMP",
          gate: "G4:slappcard",
          message: `Comp grant '${g.id}' lacks explicit compReason`,
          expected: "non-empty compReason",
          observed: g.compReason,
        });
      }
      continue;
    }

    const order = ordersById.get(g.orderId);
    if (!order) {
      violations.push({
        code: "SLAPPCARD_GRANT_WITHOUT_ORDER",
        gate: "G4:slappcard",
        message: `Paid grant '${g.id}' references unknown order '${g.orderId}'`,
        expected: "authoritative order",
        observed: null,
      });
      continue;
    }

    const orderPayments = paymentsByOrderId.get(order.id) || [];
    const matchingConfirmed = orderPayments.find(
      (p) =>
        p.status === "confirmed" &&
        p.orderId === order.id &&
        p.amount === order.amount &&
        p.currency === order.currency &&
        p.tenantId === order.tenantId
    );
    if (!matchingConfirmed) {
      violations.push({
        code: "SLAPPCARD_UNCONFIRMED_OR_MISMATCHED_PAYMENT",
        gate: "G4:slappcard",
        message: `Paid grant '${g.id}' for order '${order.id}' lacks matching confirmed payment (orderId/amount/currency/tenantId)`,
        expected: {
          orderId: order.id,
          amount: order.amount,
          currency: order.currency,
          tenantId: order.tenantId,
          status: "confirmed",
        },
        observed: orderPayments,
      });
    }
  }

  // 4. Late payment after hold expiry creates exception without stealing 2nd buyer's card
  for (const p of payments) {
    if (!p || p.arrivedAfterHoldExpiry !== true) continue;
    const order = ordersById.get(p.orderId);
    const matchingException = exceptions.find(
      (ex) =>
        ex &&
        (ex.orderId === p.orderId || ex.paymentId === p.id) &&
        (ex.kind === "late_payment_after_hold_expiry" || ex.kind === "late_payment_exception")
    );
    if (!matchingException) {
      violations.push({
        code: "SLAPPCARD_LATE_PAYMENT_MISSING_EXCEPTION",
        gate: "G4:slappcard",
        message: `Late payment '${p.id}' after hold expiry for order '${p.orderId}' did not record a durable exception`,
        expected: "late_payment_after_hold_expiry exception",
        observed: null,
      });
    }

    const lateBuyerGrant = grants.find(
      (g) => g.orderId === p.orderId && (g.status === "active" || g.status === "claimed" || g.status === "granted")
    );
    if (lateBuyerGrant) {
      violations.push({
        code: "SLAPPCARD_LATE_PAYMENT_STOLE_CARD",
        gate: "G4:slappcard",
        message: `Late payment '${p.id}' after hold expiry improperly granted active entitlement '${lateBuyerGrant.id}'`,
        expected: "no active grant for expired hold",
        observed: lateBuyerGrant,
      });
    }

    if (order?.cardSerial) {
      const stolenSecondBuyer = grants.find(
        (g) =>
          g.cardSerial === order.cardSerial &&
          g.orderId !== p.orderId &&
          g.revokedByOrderId === p.orderId
      );
      if (stolenSecondBuyer) {
        violations.push({
          code: "SLAPPCARD_SECOND_BUYER_DISPLACED",
          gate: "G4:slappcard",
          message: `Late payment for order '${p.orderId}' displaced 2nd buyer's grant '${stolenSecondBuyer.id}' on card '${order.cardSerial}'`,
          expected: "2nd buyer grant preserved",
          observed: stolenSecondBuyer,
        });
      }
    }
  }

  // 5. Optional fan consent strictly separated from fulfillment
  for (const c of consents) {
    if (!c) continue;
    if (c.granted === true && c.explicitOptIn !== true) {
      violations.push({
        code: "SLAPPCARD_IMPLICIT_CONSENT",
        gate: "G4:slappcard",
        message: `Marketing consent '${c.id ?? c.buyerId}' granted without explicitOptIn === true (source='${c.source}')`,
        expected: "explicitOptIn === true",
        observed: c,
      });
    }
    if (c.source === "fulfillment" || c.source === "scan") {
      if (c.granted === true) {
        violations.push({
          code: "SLAPPCARD_CONSENT_COUPLED_TO_FULFILLMENT",
          gate: "G4:slappcard",
          message: `Marketing consent was granted automatically by '${c.source}'`,
          expected: "decoupled opt-in consent",
          observed: c,
        });
      }
    }
  }

  for (const o of orders) {
    if (o && o.consentDeclined === true && o.blockedDueToNoConsent === true) {
      violations.push({
        code: "SLAPPCARD_FULFILLMENT_BLOCKED_BY_OPT_OUT",
        gate: "G4:slappcard",
        message: `Order '${o.id}' fulfillment was blocked because optional marketing consent was declined`,
        expected: "fulfillment independent of marketing consent",
        observed: o,
      });
    }
  }

  return {
    ok: violations.length === 0,
    obligation: "INV-SLAPPCARD-01",
    violations,
    summary: {
      scanCount: scans.length,
      orderCount: orders.length,
      paymentCount: payments.length,
      grantCount: grants.length,
      consentCount: consents.length,
      exceptionCount: exceptions.length,
    },
  };
}
