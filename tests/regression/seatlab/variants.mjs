/**
 * SeatLab 11 Faulty Variants (reconstructed from `variants.py` per upgradespec.md §06).
 *
 * Each variant mutates `control-atomic/service.blood` into an isolated temp directory
 * with its exact `expectedFailureReason`, `expectedGate`, `expectedObligation`, and
 * `expectedViolationCodes`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_CONTROL_ATOMIC_PATH = path.join(__dirname, "control-atomic", "service.blood");

function replaceRequired(source, target, replacement, variantId) {
  if (!source.includes(target)) {
    throw new Error(`SeatLab variant '${variantId}': target snippet not found in control source: ${target}`);
  }
  return source.replace(target, replacement);
}

function renameService(source, variantId) {
  const nsSuffix = variantId.replace(/-/g, "_");
  return source
    .replace("namespace seatlab_atomic", `namespace seatlab_var_${nsSuffix}`)
    .replace('name="seatlab-atomic"', `name="seatlab-var-${variantId}"`);
}

export const SEATLAB_VARIANTS = Object.freeze([
  {
    id: "wrong-type",
    v140Outcome: "accepted",
    expectedGate: "G2:contract",
    expectedObligation: "INV-RESERVE-01",
    expectedViolationCodes: ["TYPE_MISMATCH"],
    expectedFailureReason: "Boolean field 'reserved' returned as string '\"true\"' violates response contract",
    mutateSource(base) {
      return replaceRequired(
        renameService(base, "wrong-type"),
        '"{\\"reserved\\":true,\\"show_id\\":\\"${drippy_json_escape(show_id)}\\",\\"receipt_id\\":\\"${drippy_json_escape(receipt_id)}\\",\\"qty\\":${qty}}"',
        '"{\\"reserved\\":\\"true\\",\\"show_id\\":\\"${drippy_json_escape(show_id)}\\",\\"receipt_id\\":\\"${drippy_json_escape(receipt_id)}\\",\\"qty\\":${qty}}"',
        "wrong-type"
      ).replace('assert ok_resp.body.contains("\\"reserved\\":true")', 'assert ok_resp.body.contains("\\"reserved\\":\\"true\\"")');
    },
  },
  {
    id: "wrong-range",
    v140Outcome: "accepted",
    expectedGate: "G2:contract",
    expectedObligation: "INV-RESERVE-01",
    expectedViolationCodes: ["RANGE_VIOLATION"],
    expectedFailureReason: "Quantity 99 outside declared range 1..6 violates response contract",
    mutateSource(base) {
      return replaceRequired(
        renameService(base, "wrong-range"),
        '"{\\"reserved\\":true,\\"show_id\\":\\"${drippy_json_escape(show_id)}\\",\\"receipt_id\\":\\"${drippy_json_escape(receipt_id)}\\",\\"qty\\":${qty}}"',
        '"{\\"reserved\\":true,\\"show_id\\":\\"${drippy_json_escape(show_id)}\\",\\"receipt_id\\":\\"${drippy_json_escape(receipt_id)}\\",\\"qty\\":99}"',
        "wrong-range"
      ).replace('assert ok_resp.body.contains("\\"qty\\":2")', 'assert ok_resp.body.contains("\\"qty\\":99")');
    },
  },
  {
    id: "wrong-status",
    v140Outcome: "accepted",
    expectedGate: "G2:contract",
    expectedObligation: "INV-RESERVE-01",
    expectedViolationCodes: ["UNDECLARED_STATUS"],
    expectedFailureReason: "Undeclared HTTP 202 status violates response contract (expected 201)",
    mutateSource(base) {
      return replaceRequired(
        renameService(base, "wrong-status"),
        "        return drippy_json(\n            201u16,\n            \"{\\\"reserved\\\":true",
        "        return drippy_json(\n            202u16,\n            \"{\\\"reserved\\\":true",
        "wrong-status"
      ).replace("assert ok_resp.status == 201u16", "assert ok_resp.status == 202u16");
    },
  },
  {
    id: "wrong-debit",
    v140Outcome: "accepted",
    expectedGate: "G3:INV-RESERVE-01",
    expectedObligation: "INV-RESERVE-01",
    expectedViolationCodes: ["CONSERVATION_MISMATCH"],
    expectedFailureReason: "Debits 1 seat instead of requested qty; persisted balance violates conservation equation",
    mutateSource(base) {
      return replaceRequired(
        renameService(base, "wrong-debit"),
        '"UPDATE shows SET remaining = remaining - ? WHERE id = ? AND remaining >= ?"',
        '"UPDATE shows SET remaining = remaining - 1 WHERE id = ? AND remaining >= ?"',
        "wrong-debit"
      ).replace(
        'let debit_params = "[${qty},\\"${drippy_json_escape(show_id)}\\",${qty}]"',
        'let debit_params = "[\\"${drippy_json_escape(show_id)}\\",${qty}]"'
      );
    },
  },
  {
    id: "overbook",
    v140Outcome: "accepted",
    expectedGate: "G3:INV-RESERVE-01",
    expectedObligation: "INV-RESERVE-01",
    expectedViolationCodes: ["OVERBOOK_NEGATIVE_BALANCE", "OVERBOOK_ACCEPTED_EXCEEDS_CAPACITY"],
    expectedFailureReason: "Removes remaining >= qty guard; allows negative persisted balance and overbooking",
    mutateSource(base) {
      return replaceRequired(
        renameService(base, "overbook"),
        '"UPDATE shows SET remaining = remaining - ? WHERE id = ? AND remaining >= ?"',
        '"UPDATE shows SET remaining = remaining - ? WHERE id = ?"',
        "overbook"
      )
        .replace(
          'let debit_params = "[${qty},\\"${drippy_json_escape(show_id)}\\",${qty}]"',
          'let debit_params = "[${qty},\\"${drippy_json_escape(show_id)}\\"]"'
        )
        .replace('assert step0.body.contains("remaining >= ?")', 'assert step0.body.contains("remaining = remaining - ?")');
    },
  },
  {
    id: "no-receipt",
    v140Outcome: "accepted",
    expectedGate: "G3:INV-RESERVE-01",
    expectedObligation: "INV-RESERVE-01",
    expectedViolationCodes: ["MISSING_RECEIPT", "CONSERVATION_MISMATCH"],
    expectedFailureReason: "Returns HTTP 201 confirmation without persisting durable receipt",
    mutateSource(base) {
      return replaceRequired(
        renameService(base, "no-receipt"),
        '"INSERT INTO receipts (id, show_id, qty, buyer) SELECT ?, ?, ?, ? WHERE changes() = 1"',
        '"SELECT ?, ?, ?, ? WHERE 1 = 0"',
        "no-receipt"
      )
        .replace("if debit_written == 1i64 && rcpt_written == 1i64 {", "if debit_written == 1i64 {")
        .replace('assert step0.body.contains("INSERT INTO receipts")', 'assert step0.body.contains("SELECT ?, ?, ?, ?")');
    },
  },
  {
    id: "no-stock-path",
    v140Outcome: "accepted",
    expectedGate: "G3:INV-RESERVE-01",
    expectedObligation: "INV-RESERVE-01",
    expectedViolationCodes: ["NO_STOCK_PATH_VIOLATION"],
    expectedFailureReason: "Eligible in-stock request always returns HTTP 409",
    mutateSource(base) {
      return replaceRequired(
        renameService(base, "no-stock-path"),
        "    if !ctx.has_effects() {",
        "    if true {\n        return drippy_json(409u16, \"{\\\"error\\\":\\\"sold_out\\\",\\\"show_id\\\":\\\"${drippy_json_escape(show_id)}\\\"}\")\n    }\n    if !ctx.has_effects() {",
        "no-stock-path"
      )
        .replace("assert step0.content_type_code == 250u8", "assert step0.status == 409u16")
        .replace('assert step0.body.contains("remaining >= ?")', 'assert step0.body.contains("sold_out")')
        .replace('assert step0.body.contains("INSERT INTO receipts")', "assert true")
        .replace("assert ok_resp.status == 201u16", "assert ok_resp.status == 409u16")
        .replace('assert ok_resp.body.contains("\\"reserved\\":true")', 'assert ok_resp.body.contains("sold_out")')
        .replace('assert ok_resp.body.contains("\\"qty\\":2")', "assert true")
        .replace('assert fail_resp.body.contains("insufficient_seats")', 'assert fail_resp.body.contains("sold_out")');
    },
  },
  {
    id: "missing-field",
    v140Outcome: "rejected",
    expectedGate: "G2:contract",
    expectedObligation: "INV-RESERVE-01",
    expectedViolationCodes: ["MISSING_REQUIRED_FIELD"],
    expectedFailureReason: "Missing required field 'qty' in HTTP 201 response",
    mutateSource(base) {
      return replaceRequired(
        renameService(base, "missing-field"),
        '"{\\"reserved\\":true,\\"show_id\\":\\"${drippy_json_escape(show_id)}\\",\\"receipt_id\\":\\"${drippy_json_escape(receipt_id)}\\",\\"qty\\":${qty}}"',
        '"{\\"reserved\\":true,\\"show_id\\":\\"${drippy_json_escape(show_id)}\\",\\"receipt_id\\":\\"${drippy_json_escape(receipt_id)}\\"}"',
        "missing-field"
      ).replace('assert ok_resp.body.contains("\\"qty\\":2")', 'assert !ok_resp.body.contains("\\"qty\\"")');
    },
  },
  {
    id: "server-error",
    v140Outcome: "rejected",
    expectedGate: "G2:contract",
    expectedObligation: "INV-RESERVE-01",
    expectedViolationCodes: ["UNEXPECTED_SERVER_ERROR"],
    expectedFailureReason: "Unexpected HTTP 500 server error on valid reservation request",
    mutateSource(base) {
      return replaceRequired(
        renameService(base, "server-error"),
        "        return drippy_json(\n            201u16,\n            \"{\\\"reserved\\\":true",
        "        return drippy_json(\n            500u16,\n            \"{\\\"error\\\":\\\"internal_failure\\\",\\\"reserved\\\":true",
        "server-error"
      ).replace("assert ok_resp.status == 201u16", "assert ok_resp.status == 500u16");
    },
  },
  {
    id: "bad-example",
    v140Outcome: "rejected",
    expectedGate: "G1:build/contract",
    expectedObligation: "INV-CONTRACT-EXAMPLE-01",
    expectedViolationCodes: ["BAD_DECLARED_EXAMPLE"],
    expectedFailureReason: "Declared @drippy.example violates @drippy.validate constraints (qty=99 outside 1..6)",
    mutateSource(base) {
      return replaceRequired(
        renameService(base, "bad-example"),
        '/// @drippy.example {"receipt_id":"rcpt-001","qty":2,"buyer":"alice"}',
        '/// @drippy.example {"receipt_id":"rcpt-001","qty":99,"buyer":"alice"}',
        "bad-example"
      );
    },
  },
  {
    id: "failed-test",
    v140Outcome: "rejected",
    expectedGate: "G1:build/test",
    expectedObligation: "INV-BUILD-TEST-01",
    expectedViolationCodes: ["INLINE_TEST_FAILED"],
    expectedFailureReason: "Failing inline Blood unit test assertion",
    mutateSource(base) {
      return replaceRequired(
        renameService(base, "failed-test"),
        "    assert ok_resp.status == 201u16",
        "    assert ok_resp.status == 999u16",
        "failed-test"
      );
    },
  },
]);

export const SEATLAB_VARIANT_BY_ID = Object.freeze(
  Object.fromEntries(SEATLAB_VARIANTS.map((v) => [v.id, v]))
);

/**
 * Generates a single faulty SeatLab variant in its own isolated directory.
 */
export function generateSeatLabVariantDir(
  variantId,
  {
    baseSource = fs.readFileSync(DEFAULT_CONTROL_ATOMIC_PATH, "utf8"),
    parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlab-variant-")),
  } = {}
) {
  const variant = SEATLAB_VARIANT_BY_ID[variantId];
  if (!variant) {
    throw new Error(`Unknown SeatLab variant '${variantId}'`);
  }
  const dir = path.join(parentDir, variant.id);
  fs.mkdirSync(dir, { recursive: true });
  const mutatedSource = variant.mutateSource(baseSource);
  const serviceFile = path.join(dir, "service.blood");
  fs.writeFileSync(serviceFile, mutatedSource, "utf8");
  const meta = {
    id: variant.id,
    provenance: "reconstructed_from_upgradespec_v2",
    historicalArchivePresent: false,
    v140Outcome: variant.v140Outcome,
    expectedGate: variant.expectedGate,
    expectedObligation: variant.expectedObligation,
    expectedViolationCodes: variant.expectedViolationCodes,
    expectedFailureReason: variant.expectedFailureReason,
    serviceFile,
  };
  fs.writeFileSync(path.join(dir, "variant-meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  return { dir, serviceFile, meta, source: mutatedSource };
}

/**
 * Generates all 11 faulty SeatLab variants into isolated sibling subdirectories under `parentDir`.
 */
export function generateAllSeatLabVariants({
  baseSource = fs.readFileSync(DEFAULT_CONTROL_ATOMIC_PATH, "utf8"),
  parentDir = fs.mkdtempSync(path.join(os.tmpdir(), "seatlab-all-variants-")),
} = {}) {
  return SEATLAB_VARIANTS.map((v) => generateSeatLabVariantDir(v.id, { baseSource, parentDir }));
}
