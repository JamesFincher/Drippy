/**
 * SeatLab Independent Regression Scenarios (`SL-BASE`, `SL-RACE`, `SL-RETRY`, `SL-RESTART`, `SL-HISTORY`).
 * Provenance: reconstructed_from_upgradespec_v2 (historicalArchivePresent: false).
 */
import { DatabaseSync } from "node:sqlite";
import { checkReservationConservationV1, createSeededRng } from "../oracles.mjs";

export const SEATLAB_PROVENANCE = Object.freeze({
  suite: "seatlab",
  provenance: "reconstructed_from_upgradespec_v2",
  historicalArchivePresent: false,
  expectedArchiveSha256: "6daa2aef4d03c5006a46aeeeecc75284bb662bfe655549cae99feb668717da8d",
  seeds: [773, 816],
});

export const SEATLAB_SCENARIOS = Object.freeze({
  "SL-BASE": {
    id: "SL-BASE",
    obligation: "INV-RESERVE-01",
    description:
      "Start at 10, reserve 2 -> 8 remaining + 1 matching receipt. Duplicate receipt under a new key leaves 8. Test atomic batch and synchronous split-step control separately.",
    initialSeats: 10,
    reserveQty: 2,
    expectedRemaining: 8,
  },
  "SL-RACE": {
    id: "SL-RACE",
    obligation: "INV-RESERVE-01",
    description:
      "12 distinct 1-seat reservations for 5 seats -> 5 confirmations, 7 conflicts, 5 matching receipts, 0 remaining.",
    initialSeats: 5,
    callers: 12,
    qtyPerCaller: 1,
    expectedConfirmations: 5,
    expectedConflicts: 7,
    expectedRemaining: 0,
  },
  "SL-RETRY": {
    id: "SL-RETRY",
    obligation: "INV-RESERVE-01",
    description:
      "6 concurrent identical 3-seat requests against 10 -> 7 remaining, 1 stored, 5 replays; different payload under same key -> 409 conflict.",
    initialSeats: 10,
    identicalCallers: 6,
    qty: 3,
    expectedRemaining: 7,
    expectedStored: 1,
    expectedReplays: 5,
  },
  "SL-RESTART": {
    id: "SL-RESTART",
    obligation: "INV-RESERVE-01",
    description:
      "Stop, inspect persisted SQLite rows independently, restart, retry, compare both tables; plus controlled SIGKILL interruption boundary helper.",
  },
  "SL-HISTORY": {
    id: "SL-HISTORY",
    obligation: "INV-RESERVE-01",
    description:
      "Deterministic seeds 773 and 816: 12 shows/run, 7 unique mixed-size requests + 2 same-key retries/show, restart halfway, verify balances & receipt identities/quantities.",
    seeds: [773, 816],
    showsPerRun: 12,
    uniqueRequestsPerShow: 7,
    sameKeyRetriesPerShow: 2,
    restartAfterShowIndex: 6,
  },
});

function canonicalReservePayload(showId, payload) {
  return JSON.stringify({
    show_id: showId,
    receipt_id: payload.receipt_id ?? null,
    qty: payload.qty ?? null,
    buyer: payload.buyer ?? "guest",
  });
}

/**
 * Deterministic SQLite-backed SeatLab store supporting both control modes
 * (`atomic` and `split`) AND all runtime faulty variant behaviors so every
 * scenario and negative mutant can be exercised against real SQLite tables.
 */
export function createSqliteSeatLabStore({
  dbPath = ":memory:",
  mode = "atomic", // "atomic" | "split"
  faultVariant = null, // null | "wrong-type" | "wrong-range" | "wrong-status" | "wrong-debit" | "overbook" | "no-receipt" | "no-stock-path" | "missing-field" | "server-error"
} = {}) {
  let db = new DatabaseSync(dbPath);
  const bootstrap = () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS shows (
        id TEXT PRIMARY KEY,
        capacity INTEGER NOT NULL,
        remaining INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS receipts (
        id TEXT PRIMARY KEY,
        show_id TEXT NOT NULL,
        qty INTEGER NOT NULL,
        buyer TEXT NOT NULL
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
    createShow(id, capacity) {
      db.prepare("INSERT INTO shows (id, capacity, remaining) VALUES (?, ?, ?)").run(id, capacity, capacity);
    },

    reserve({ showId, receipt_id, qty, buyer = "guest", idempotencyKey }) {
      const payload = { receipt_id, qty, buyer };
      const sig = canonicalReservePayload(showId, payload);

      if (faultVariant === "server-error") {
        return {
          status: 500,
          idempotencyKey,
          requestPayload: payload,
          body: { error: "internal_failure" },
        };
      }

      if (faultVariant === "no-stock-path") {
        return {
          status: 409,
          idempotencyKey,
          requestPayload: payload,
          body: { error: "sold_out", show_id: showId },
        };
      }

      const existing = db.prepare("SELECT payload_sig, status, body FROM idempotency WHERE key = ?").get(idempotencyKey);
      if (existing) {
        if (existing.payload_sig !== sig) {
          return {
            status: 409,
            idempotencyKey,
            requestPayload: payload,
            body: { error: "idempotency_payload_conflict", show_id: showId },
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

      const makeSuccessResp = () => {
        if (faultVariant === "wrong-type") {
          return { status: 201, body: { reserved: "true", show_id: showId, receipt_id, qty } };
        }
        if (faultVariant === "wrong-range") {
          return { status: 201, body: { reserved: true, show_id: showId, receipt_id, qty: 99 } };
        }
        if (faultVariant === "wrong-status") {
          return { status: 202, body: { reserved: true, show_id: showId, receipt_id, qty } };
        }
        if (faultVariant === "missing-field") {
          return { status: 201, body: { reserved: true, show_id: showId, receipt_id } };
        }
        return { status: 201, body: { reserved: true, show_id: showId, receipt_id, qty } };
      };

      const debitAmt = faultVariant === "wrong-debit" ? 1 : qty;
      const updateSql =
        faultVariant === "overbook"
          ? "UPDATE shows SET remaining = remaining - ? WHERE id = ?"
          : "UPDATE shows SET remaining = remaining - ? WHERE id = ? AND remaining >= ?";

      let status = 409;
      let body = { error: "insufficient_seats", show_id: showId };

      if (mode === "atomic") {
        db.exec("BEGIN IMMEDIATE");
        try {
          const upd =
            faultVariant === "overbook"
              ? db.prepare(updateSql).run(debitAmt, showId)
              : db.prepare(updateSql).run(debitAmt, showId, qty);
          if (upd.changes === 1) {
            if (faultVariant !== "no-receipt") {
              db.prepare("INSERT INTO receipts (id, show_id, qty, buyer) VALUES (?, ?, ?, ?)").run(
                receipt_id,
                showId,
                qty,
                buyer
              );
            }
            const ok = makeSuccessResp();
            status = ok.status;
            body = ok.body;
          }
          db.prepare("INSERT INTO idempotency (key, payload_sig, status, body) VALUES (?, ?, ?, ?)").run(
            idempotencyKey,
            sig,
            status,
            JSON.stringify(body)
          );
          db.exec("COMMIT");
        } catch (err) {
          db.exec("ROLLBACK");
          status = 409;
          body = { error: "duplicate_receipt", show_id: showId };
          db.prepare("INSERT OR IGNORE INTO idempotency (key, payload_sig, status, body) VALUES (?, ?, ?, ?)").run(
            idempotencyKey,
            sig,
            status,
            JSON.stringify(body)
          );
        }
      } else {
        // Synchronous split-step control: debit -> insert or ignore -> compensate on duplicate
        const upd =
          faultVariant === "overbook"
            ? db.prepare(updateSql).run(debitAmt, showId)
            : db.prepare(updateSql).run(debitAmt, showId, qty);
        if (upd.changes === 1) {
          if (faultVariant === "no-receipt") {
            const ok = makeSuccessResp();
            status = ok.status;
            body = ok.body;
          } else {
            const ins = db
              .prepare("INSERT OR IGNORE INTO receipts (id, show_id, qty, buyer) VALUES (?, ?, ?, ?)")
              .run(receipt_id, showId, qty, buyer);
            if (ins.changes === 1) {
              const ok = makeSuccessResp();
              status = ok.status;
              body = ok.body;
            } else {
              // Compensate debited seats when receipt already existed
              db.prepare("UPDATE shows SET remaining = remaining + ? WHERE id = ?").run(debitAmt, showId);
              status = 409;
              body = { error: "duplicate_receipt", show_id: showId };
            }
          }
        }
        db.prepare("INSERT INTO idempotency (key, payload_sig, status, body) VALUES (?, ?, ?, ?)").run(
          idempotencyKey,
          sig,
          status,
          JSON.stringify(body)
        );
      }

      return { status, idempotencyKey, requestPayload: payload, replayed: false, body };
    },

    inspectShow(showId) {
      const show = db.prepare("SELECT id, capacity, remaining FROM shows WHERE id = ?").get(showId);
      const receipts = db
        .prepare("SELECT id, show_id, qty, buyer FROM receipts WHERE show_id = ? ORDER BY id ASC")
        .all(showId);
      return { show, receipts };
    },

    inspectAllTables() {
      return {
        shows: db.prepare("SELECT id, capacity, remaining FROM shows ORDER BY id ASC").all(),
        receipts: db.prepare("SELECT id, show_id, qty, buyer FROM receipts ORDER BY show_id ASC, id ASC").all(),
        idempotency: db.prepare("SELECT key, payload_sig, status, body FROM idempotency ORDER BY key ASC").all(),
      };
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
 * Generates deterministic SL-HISTORY plan for a given seed (773 or 816):
 * 12 shows/run, 7 unique mixed-size requests + 2 same-key retries/show, restart halfway.
 */
export function generateSeatLabHistoryPlan(seed) {
  const rng = createSeededRng(seed);
  const shows = [];
  for (let s = 1; s <= 12; s++) {
    const showId = `hist-s${seed}-show-${String(s).padStart(2, "0")}`;
    const capacity = rng.nextInt(8, 16);
    const uniqueRequests = [];
    for (let r = 1; r <= 7; r++) {
      uniqueRequests.push({
        kind: "unique",
        showId,
        idempotencyKey: `${showId}-k${r}`,
        receipt_id: `${showId}-rcpt-${r}`,
        qty: rng.nextInt(1, 5),
        buyer: `buyer-${seed}-${s}-${r}`,
      });
    }
    // Pick 2 distinct indices among the 7 unique requests to retry under the same key
    const retryIndices = rng.shuffle([0, 1, 2, 3, 4, 5, 6]).slice(0, 2).sort((a, b) => a - b);
    const retries = retryIndices.map((idx, n) => ({
      kind: "same_key_retry",
      retryOfIndex: idx,
      retryOrdinal: n + 1,
      showId,
      idempotencyKey: uniqueRequests[idx].idempotencyKey,
      receipt_id: uniqueRequests[idx].receipt_id,
      qty: uniqueRequests[idx].qty,
      buyer: uniqueRequests[idx].buyer,
    }));

    // Interleave retries after their corresponding unique requests
    const operations = [];
    for (let i = 0; i < uniqueRequests.length; i++) {
      operations.push(uniqueRequests[i]);
      const matchingRetry = retries.find((rt) => rt.retryOfIndex === i);
      if (matchingRetry) operations.push(matchingRetry);
    }

    shows.push({
      showIndex: s,
      showId,
      capacity,
      uniqueRequestCount: 7,
      sameKeyRetryCount: 2,
      operations,
    });
  }

  return {
    scenarioId: "SL-HISTORY",
    seed,
    provenance: "reconstructed_from_upgradespec_v2",
    restartAfterShowIndex: 6,
    shows,
  };
}

/**
 * Helper describing a controlled SIGKILL process interruption boundary test
 * (distinct from orderly stop/restart in SL-RESTART).
 */
export function buildSigkillBoundaryPlan({
  dbPath,
  showId = "sl-sigkill-show",
  initialSeats = 10,
  killBoundary = "after_commit_before_http_ack",
} = {}) {
  return {
    scenarioId: "SL-RESTART-SIGKILL",
    obligation: "INV-RESERVE-01",
    faultKind: "real_process_sigkill",
    distinctFromOrderlyRestart: true,
    killBoundary,
    dbPath,
    showId,
    initialSeats,
    steps: [
      { step: 1, action: "boot_worker", persistTo: dbPath },
      { step: 2, action: "create_show", showId, capacity: initialSeats },
      { step: 3, action: "send_reserve", idempotencyKey: "sigkill-k1", receipt_id: "sigkill-r1", qty: 2 },
      { step: 4, action: "inject_sigkill", boundary: killBoundary, signal: "SIGKILL" },
      { step: 5, action: "inspect_sqlite_independently", tables: ["shows", "receipts"] },
      { step: 6, action: "reboot_worker", persistTo: dbPath },
      { step: 7, action: "retry_reserve", idempotencyKey: "sigkill-k1", receipt_id: "sigkill-r1", qty: 2 },
      { step: 8, action: "assert_oracle", oracle: "checkReservationConservationV1", expectSingleDebitAndSingleReceipt: true },
    ],
  };
}

export function runSlBase({ mode = "atomic", faultVariant = null } = {}) {
  const store = createSqliteSeatLabStore({ mode, faultVariant });
  const showId = "sl-base-show";
  try {
    store.createShow(showId, 10);
    const r1 = store.reserve({ showId, receipt_id: "rcpt-base-1", qty: 2, buyer: "alice", idempotencyKey: "k-base-1" });
    const r2 = store.reserve({
      showId,
      receipt_id: "rcpt-base-1",
      qty: 2,
      buyer: "alice",
      idempotencyKey: "k-base-new-dup",
    });
    const { show, receipts } = store.inspectShow(showId);
    const verdict = checkReservationConservationV1({
      initialSeats: 10,
      responses: [r1, r2],
      receipts,
      remaining: show.remaining,
      showId,
    });
    return { ok: verdict.ok && show.remaining === 8 && receipts.length === 1 && r2.status === 409, verdict, show, receipts, responses: [r1, r2] };
  } finally {
    store.close();
  }
}

export function runSlRace({ mode = "atomic", faultVariant = null } = {}) {
  const store = createSqliteSeatLabStore({ mode, faultVariant });
  const showId = "sl-race-show";
  try {
    store.createShow(showId, 5);
    const responses = [];
    for (let i = 1; i <= 12; i++) {
      responses.push(
        store.reserve({
          showId,
          receipt_id: `rcpt-race-${i}`,
          qty: 1,
          buyer: `caller-${i}`,
          idempotencyKey: `k-race-${i}`,
        })
      );
    }
    const { show, receipts } = store.inspectShow(showId);
    const verdict = checkReservationConservationV1({
      initialSeats: 5,
      responses,
      receipts,
      remaining: show.remaining,
      showId,
    });
    const confirmed = responses.filter((r) => r.status === 201).length;
    const conflicts = responses.filter((r) => r.status === 409).length;
    return {
      ok: verdict.ok && confirmed === 5 && conflicts === 7 && receipts.length === 5 && show.remaining === 0,
      verdict,
      show,
      receipts,
      responses,
    };
  } finally {
    store.close();
  }
}

export function runSlRetry({ mode = "atomic", faultVariant = null } = {}) {
  const store = createSqliteSeatLabStore({ mode, faultVariant });
  const showId = "sl-retry-show";
  try {
    store.createShow(showId, 10);
    const responses = [];
    for (let i = 0; i < 6; i++) {
      responses.push(
        store.reserve({
          showId,
          receipt_id: "rcpt-retry-1",
          qty: 3,
          buyer: "bob",
          idempotencyKey: "k-retry-same",
        })
      );
    }
    // Changed payload under same key -> 409 conflict
    const changed = store.reserve({
      showId,
      receipt_id: "rcpt-retry-2",
      qty: 4,
      buyer: "bob",
      idempotencyKey: "k-retry-same",
    });
    responses.push(changed);

    const { show, receipts } = store.inspectShow(showId);
    const verdict = checkReservationConservationV1({
      initialSeats: 10,
      responses,
      receipts,
      remaining: show.remaining,
      showId,
    });
    const stored = responses.filter((r) => r.status === 201 && !r.replayed).length;
    const replays = responses.filter((r) => r.status === 201 && r.replayed).length;
    return {
      ok: verdict.ok && show.remaining === 7 && stored === 1 && replays === 5 && changed.status === 409,
      verdict,
      show,
      receipts,
      responses,
    };
  } finally {
    store.close();
  }
}

export function runSlRestart({ dbPath, mode = "atomic" }) {
  const store = createSqliteSeatLabStore({ dbPath, mode });
  const showId = "sl-restart-show";
  try {
    store.createShow(showId, 10);
    const r1 = store.reserve({
      showId,
      receipt_id: "rcpt-restart-1",
      qty: 3,
      buyer: "carol",
      idempotencyKey: "k-restart-1",
    });
    const beforeSnapshot = store.inspectAllTables();

    // Orderly stop + reopen SQLite independently
    store.restart();
    const afterRestartBeforeRetry = store.inspectAllTables();

    const r2 = store.reserve({
      showId,
      receipt_id: "rcpt-restart-1",
      qty: 3,
      buyer: "carol",
      idempotencyKey: "k-restart-1",
    });
    const afterRetrySnapshot = store.inspectAllTables();
    const { show, receipts } = store.inspectShow(showId);

    const verdict = checkReservationConservationV1({
      initialSeats: 10,
      responses: [r1, r2],
      receipts,
      remaining: show.remaining,
      showId,
    });

    const tablesIdentical =
      JSON.stringify(beforeSnapshot.shows) === JSON.stringify(afterRetrySnapshot.shows) &&
      JSON.stringify(beforeSnapshot.receipts) === JSON.stringify(afterRetrySnapshot.receipts) &&
      JSON.stringify(beforeSnapshot.shows) === JSON.stringify(afterRestartBeforeRetry.shows);

    return {
      ok: verdict.ok && tablesIdentical && r2.status === 201 && r2.replayed === true && show.remaining === 7,
      verdict,
      tablesIdentical,
      beforeSnapshot,
      afterRetrySnapshot,
    };
  } finally {
    store.close();
  }
}

export function runSlHistory({ seed, dbPath, mode = "atomic" }) {
  const plan = generateSeatLabHistoryPlan(seed);
  const store = createSqliteSeatLabStore({ dbPath, mode });
  const showVerdicts = [];
  try {
    for (const showSpec of plan.shows) {
      store.createShow(showSpec.showId, showSpec.capacity);
      const responses = [];
      for (const op of showSpec.operations) {
        responses.push(
          store.reserve({
            showId: op.showId,
            receipt_id: op.receipt_id,
            qty: op.qty,
            buyer: op.buyer,
            idempotencyKey: op.idempotencyKey,
          })
        );
      }
      if (showSpec.showIndex === plan.restartAfterShowIndex) {
        store.restart();
      }
      const { show, receipts } = store.inspectShow(showSpec.showId);
      const verdict = checkReservationConservationV1({
        initialSeats: showSpec.capacity,
        responses,
        receipts,
        remaining: show.remaining,
        showId: showSpec.showId,
      });
      showVerdicts.push({ showId: showSpec.showId, capacity: showSpec.capacity, remaining: show.remaining, receipts, verdict });
    }

    // Re-verify all 12 shows from disk after final restart
    store.restart();
    const postRestartMatches = showVerdicts.every((sv) => {
      const latest = store.inspectShow(sv.showId);
      return (
        latest.show.remaining === sv.remaining &&
        JSON.stringify(latest.receipts) === JSON.stringify(sv.receipts)
      );
    });

    return {
      ok: showVerdicts.every((sv) => sv.verdict.ok) && postRestartMatches,
      seed,
      showCount: showVerdicts.length,
      postRestartMatches,
      showVerdicts,
    };
  } finally {
    store.close();
  }
}
