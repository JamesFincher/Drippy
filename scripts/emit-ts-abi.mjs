/**
 * Deterministic Two-Compiler ABI Generator & Parity Verifier (`Blood -> Max-Strict TypeScript`).
 *
 * 1. Verifies `runtime/protocol.json` constants match `runtime/blood/emit_ts_abi.blood` and
 *    `runtime/blood/bw_cap_abi.blood` bit-for-bit.
 * 2. Emits `runtime/worker/blood-abi.generated.ts` containing:
 *    - `PROTOCOL` immutable cross-language constants
 *    - Exact Blood-derived discriminated unions for every policy/ABI output
 *    - `REQUIRED_WASM_EXPORTS` manifests per feature set
 *    - `assertWasmExports` runtime type guard (eliminating `as unknown as` blind casts)
 *    - `callWasmFrame` audited binary frame helper
 *
 * Usage:
 *   node scripts/emit-ts-abi.mjs           # Generates runtime/worker/blood-abi.generated.ts
 *   node scripts/emit-ts-abi.mjs --check   # Verifies zero drift (exits 1 on mismatch)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const PROTOCOL_PATH = path.join(ROOT_DIR, "runtime/protocol.json");
const BLOOD_EMIT_PATH = path.join(ROOT_DIR, "runtime/blood/emit_ts_abi.blood");
const BLOOD_CAP_PATH = path.join(ROOT_DIR, "runtime/blood/bw_cap_abi.blood");
const OUT_TS_PATH = path.join(ROOT_DIR, "runtime/worker/blood-abi.generated.ts");

const protocol = JSON.parse(fs.readFileSync(PROTOCOL_PATH, "utf8"));
const bloodEmitSrc = fs.readFileSync(BLOOD_EMIT_PATH, "utf8");
const bloodCapSrc = fs.readFileSync(BLOOD_CAP_PATH, "utf8");

function assertBloodFnValue(src, fnName, expectedLiteral, label) {
  const re = new RegExp(`pub fn ${fnName}\\(\\)\\s*->\\s*\\S+\\s*\\{\\s*([^}\\s]+)\\s*\\}`);
  const m = re.exec(src);
  if (!m) {
    throw new Error(`[ABI_PARITY_FAIL] Missing 'pub fn ${fnName}()' in ${label}`);
  }
  if (m[1] !== expectedLiteral) {
    throw new Error(
      `[ABI_PARITY_FAIL] ${label}::${fnName}() returned ${m[1]}, expected ${expectedLiteral} from runtime/protocol.json`
    );
  }
}

// 1. Verify exact parity between runtime/protocol.json and runtime/blood/*.blood
assertBloodFnValue(bloodEmitSrc, "protocol_version", JSON.stringify(protocol.version), "emit_ts_abi.blood");
assertBloodFnValue(bloodEmitSrc, "protocol_blood_version", JSON.stringify(protocol.bloodVersion), "emit_ts_abi.blood");
assertBloodFnValue(bloodEmitSrc, "protocol_cap_abi_version", `${protocol.abiVersions.CAP_ABI_VERSION}u8`, "emit_ts_abi.blood");
assertBloodFnValue(bloodEmitSrc, "protocol_exec_abi_version", `${protocol.abiVersions.EXEC_ABI_VERSION}u8`, "emit_ts_abi.blood");
assertBloodFnValue(bloodEmitSrc, "protocol_policy_abi_version", `${protocol.abiVersions.POLICY_ABI_VERSION}u8`, "emit_ts_abi.blood");
assertBloodFnValue(bloodEmitSrc, "protocol_pubsub_publish_status", `${protocol.httpStatus.PUBSUB_PUBLISH_STATUS}u16`, "emit_ts_abi.blood");
assertBloodFnValue(bloodEmitSrc, "protocol_max_sqlite_bound_params", `${protocol.limits.MAX_SQLITE_BOUND_PARAMS}u32`, "emit_ts_abi.blood");
assertBloodFnValue(bloodEmitSrc, "protocol_max_cap_steps", `${protocol.limits.MAX_CAP_STEPS}u8`, "emit_ts_abi.blood");
assertBloodFnValue(bloodEmitSrc, "protocol_max_effects_per_step", `${protocol.limits.MAX_EFFECTS_PER_STEP}u8`, "emit_ts_abi.blood");
assertBloodFnValue(bloodEmitSrc, "protocol_max_realtime_ticket_ttl_sec", `${protocol.limits.MAX_REALTIME_TICKET_TTL_SEC}u32`, "emit_ts_abi.blood");

const capFnPairs = [
  ["cap_db_read", protocol.capBits.CAP_DB_READ],
  ["cap_db_write", protocol.capBits.CAP_DB_WRITE],
  ["cap_state_read", protocol.capBits.CAP_STATE_READ],
  ["cap_state_write", protocol.capBits.CAP_STATE_WRITE],
  ["cap_pubsub_pub", protocol.capBits.CAP_PUBSUB_PUB],
  ["cap_pubsub_broadcast", protocol.capBits.CAP_PUBSUB_BROADCAST],
  ["cap_kv_read", protocol.capBits.CAP_KV_READ],
  ["cap_kv_write", protocol.capBits.CAP_KV_WRITE],
  ["cap_r2_read", protocol.capBits.CAP_R2_READ],
  ["cap_r2_write", protocol.capBits.CAP_R2_WRITE],
  ["cap_queue_send", protocol.capBits.CAP_QUEUE_SEND],
  ["cap_ai_run", protocol.capBits.CAP_AI_RUN],
  ["cap_vector_read", protocol.capBits.CAP_VECTOR_READ],
  ["cap_vector_write", protocol.capBits.CAP_VECTOR_WRITE],
  ["cap_rpc_read", protocol.capBits.CAP_RPC_READ],
  ["cap_rpc_write", protocol.capBits.CAP_RPC_MUTATE],
  ["cap_workflow_read", protocol.capBits.CAP_WORKFLOW_READ],
  ["cap_workflow_write", protocol.capBits.CAP_WORKFLOW_WRITE],
  ["cap_images_read", protocol.capBits.CAP_IMAGES_READ],
  ["cap_analytics_write", protocol.capBits.CAP_ANALYTICS_WRITE],
];
for (const [fn, bit] of capFnPairs) {
  assertBloodFnValue(bloodCapSrc, fn, `${bit}u32`, "bw_cap_abi.blood");
}

// 1b. Bidirectional parity check between runtime/protocol.json capOpcodes and bw_cap_abi.blood
const capBitNameToFn = new Map([
  ["CAP_DB_READ", "cap_db_read"],
  ["CAP_DB_WRITE", "cap_db_write"],
  ["CAP_STATE_READ", "cap_state_read"],
  ["CAP_STATE_WRITE", "cap_state_write"],
  ["CAP_PUBSUB_PUB", "cap_pubsub_pub"],
  ["CAP_PUBSUB_BROADCAST", "cap_pubsub_broadcast"],
  ["CAP_KV_READ", "cap_kv_read"],
  ["CAP_KV_WRITE", "cap_kv_write"],
  ["CAP_R2_READ", "cap_r2_read"],
  ["CAP_R2_WRITE", "cap_r2_write"],
  ["CAP_QUEUE_SEND", "cap_queue_send"],
  ["CAP_AI_RUN", "cap_ai_run"],
  ["CAP_VECTOR_READ", "cap_vector_read"],
  ["CAP_VECTOR_WRITE", "cap_vector_write"],
  ["CAP_RPC_READ", "cap_rpc_read"],
  ["CAP_RPC_MUTATE", "cap_rpc_write"],
  ["CAP_WORKFLOW_READ", "cap_workflow_read"],
  ["CAP_WORKFLOW_WRITE", "cap_workflow_write"],
  ["CAP_IMAGES_READ", "cap_images_read"],
  ["CAP_ANALYTICS_WRITE", "cap_analytics_write"],
]);
const capFnToBitName = new Map([...capBitNameToFn.entries()].map(([k, v]) => [v, k]));

function parseBloodCapReqBitTable(src) {
  const fnMatch = /priv fn __bw_rt_cap_req_bit\([^)]*\)\s*->\s*u32\s*\{([\s\S]*?)\n\}/.exec(src);
  if (!fnMatch) {
    throw new Error("[ABI_PARITY_FAIL] Missing 'priv fn __bw_rt_cap_req_bit' in bw_cap_abi.blood");
  }
  const body = fnMatch[1];
  const table = new Map();
  const domainHeaderRe = /if\s+domain\s*==\s*(\d+)u8\s*\{/g;
  let dm;
  while ((dm = domainHeaderRe.exec(body)) !== null) {
    const domain = Number(dm[1]);
    let depth = 1;
    let cursor = domainHeaderRe.lastIndex;
    const blockStart = cursor;
    while (cursor < body.length && depth > 0) {
      if (body[cursor] === "{") depth++;
      else if (body[cursor] === "}") depth--;
      cursor++;
    }
    const block = body.slice(blockStart, cursor - 1);
    const armRe = /if\s+([^{]+)\{\s*return\s+([a-z0-9_]+)\(\)\s*\}/g;
    let am;
    while ((am = armRe.exec(block)) !== null) {
      const cond = am[1];
      const capFn = am[2];
      const bitName = capFnToBitName.get(capFn);
      if (!bitName) {
        throw new Error(`[ABI_PARITY_FAIL] Unknown cap bit fn '${capFn}()' in __bw_rt_cap_req_bit for domain ${domain}`);
      }
      const opRe = /opcode\s*==\s*(\d+)u8/g;
      let om;
      while ((om = opRe.exec(cond)) !== null) {
        const opcode = Number(om[1]);
        table.set(`${domain}:${opcode}`, bitName);
      }
    }
  }
  // Domain 10 (HOST_UTILS) opcode 1 is validated directly in eval_cap_step with capBit=null.
  const d10Match = /if\s+domain\s*==\s*10u8\s*\{\s*if\s+opcode\s*!=\s*1u8\s*\{/.exec(src);
  if (d10Match) {
    table.set("10:1", null);
  }
  return table;
}

if (!Array.isArray(protocol.capOpcodes) || protocol.capOpcodes.length === 0) {
  throw new Error("[ABI_PARITY_FAIL] runtime/protocol.json must define a non-empty capOpcodes array");
}
const bloodOpcodeTable = parseBloodCapReqBitTable(bloodCapSrc);
const jsonOpcodeKeys = new Set();
const opcodeNameMap = {};
for (const entry of protocol.capOpcodes) {
  const key = `${entry.domain}:${entry.opcode}`;
  if (jsonOpcodeKeys.has(key)) {
    throw new Error(`[ABI_PARITY_FAIL] Duplicate capOpcodes entry in protocol.json for (${key})`);
  }
  jsonOpcodeKeys.add(key);
  if (!bloodOpcodeTable.has(key)) {
    throw new Error(
      `[ABI_PARITY_FAIL] protocol.json capOpcodes entry ${entry.name} (${key}) is missing from bw_cap_abi.blood`
    );
  }
  const bloodBitName = bloodOpcodeTable.get(key);
  const jsonBitName = entry.capBit ?? null;
  if (bloodBitName !== jsonBitName) {
    throw new Error(
      `[ABI_PARITY_FAIL] capBit mismatch for ${entry.name} (${key}): protocol.json=${jsonBitName}, bw_cap_abi.blood=${bloodBitName}`
    );
  }
  if (jsonBitName !== null && !(jsonBitName in protocol.capBits)) {
    throw new Error(`[ABI_PARITY_FAIL] capOpcodes entry ${entry.name} references unknown capBit '${jsonBitName}'`);
  }
  opcodeNameMap[entry.name] = entry.opcode;
}
for (const key of bloodOpcodeTable.keys()) {
  if (!jsonOpcodeKeys.has(key)) {
    throw new Error(
      `[ABI_PARITY_FAIL] bw_cap_abi.blood defines opcode (${key}) missing from runtime/protocol.json capOpcodes`
    );
  }
}

const capOpcodeRows = protocol.capOpcodes.map((entry) => ({
  domain: entry.domain,
  opcode: entry.opcode,
  name: entry.name,
  capBit: entry.capBit ?? null,
  capMask: entry.capBit ? protocol.capBits[entry.capBit] : 0,
  mutating: Boolean(entry.mutating),
}));

const generatedTs = `// Auto-generated from runtime/protocol.json & runtime/blood/emit_ts_abi.blood — DO NOT EDIT MANUALLY.
// Re-generate via: node scripts/emit-ts-abi.mjs

export const PROTOCOL = ${JSON.stringify(
  {
    VERSION: protocol.version,
    BLOOD_VERSION: protocol.bloodVersion,
    ...protocol.abiVersions,
    ...protocol.httpStatus,
    ...protocol.limits,
    DOMAINS: protocol.capDomains,
    OPCODES: opcodeNameMap,
    CAPS: protocol.capBits,
    ERRORS: protocol.errorCodes,
    DEV_KEYS: protocol.devKeys,
  },
  null,
  2
)} as const;

export interface CapOpcodeSpec {
  readonly domain: number;
  readonly opcode: number;
  readonly name: string;
  readonly capBit: string | null;
  readonly capMask: number;
  readonly mutating: boolean;
}

export const CAP_OPCODE_TABLE: readonly CapOpcodeSpec[] = ${JSON.stringify(capOpcodeRows, null, 2)} as const;

const CAP_OPCODE_INDEX = new Map<number, CapOpcodeSpec>(
  CAP_OPCODE_TABLE.map((entry) => [(entry.domain << 8) | entry.opcode, entry])
);

export function lookupCapOpcode(domain: number, opcode: number): CapOpcodeSpec | undefined {
  return CAP_OPCODE_INDEX.get(((domain & 0xff) << 8) | (opcode & 0xff));
}

export type BwErrorCode = (typeof PROTOCOL.ERRORS)[keyof typeof PROTOCOL.ERRORS];

export interface WasmExportSpec {
  readonly name: string;
  readonly kind: "function" | "memory";
  readonly arity: number;
}

export const REQUIRED_WASM_EXPORTS = ${JSON.stringify(protocol.wasmExports, null, 2)} as const satisfies Record<
  string,
  readonly WasmExportSpec[]
>;

export type WasmFeatureSet = keyof typeof REQUIRED_WASM_EXPORTS;

// ---------------------------------------------------------------------------
// Blood-Derived Discriminated Unions (Enforce Exhaustive \`never\` Switches in TS)
// ---------------------------------------------------------------------------

export interface CapEffectFrame {
  readonly reqId: number;
  readonly domain: number;
  readonly opcode: number;
  readonly flags: number;
  readonly binding: string;
  readonly payload: Uint8Array;
}

export type CapOutcome =
  | { readonly kind: "done"; readonly status: number; readonly bodyBytes: Uint8Array }
  | { readonly kind: "need_effects"; readonly stepIdx: number; readonly effects: readonly CapEffectFrame[] }
  | { readonly kind: "denied"; readonly status: number; readonly bodyBytes: Uint8Array };

export type MutationAction =
  | "mutate"
  | "commit"
  | "abort"
  | "undo"
  | "state"
  | "stream"
  | "log"
  | "outbox"
  | "outbox_drain"
  | "account_get"
  | "account_credit";

export type RpcAttenuationResult =
  | {
      readonly kind: "allow";
      readonly scopes: readonly string[];
      readonly remainingBudget: number;
      readonly nextHopCount: number;
      readonly expMs: number;
    }
  | {
      readonly kind: "deny";
      readonly status: number;
      readonly code: string;
      readonly error: string;
    };

export type OAuthPolicyDecision =
  | { readonly kind: "allow_metadata"; readonly status: 200; readonly bodyJson: string }
  | { readonly kind: "allow_client"; readonly status: 201; readonly clientName: string; readonly redirectUris: readonly string[] }
  | { readonly kind: "allow_authorize"; readonly grantedScope: "read_only" | "standard" | "admin" }
  | { readonly kind: "allow_token"; readonly expiresInSec: number }
  | { readonly kind: "deny"; readonly status: number; readonly error: string; readonly errorDescription: string };

export type EdgeGuardDecision =
  | { readonly kind: "allow"; readonly dryRun: boolean; readonly normalizedMcpBody?: string }
  | { readonly kind: "deny"; readonly status: number; readonly code: string; readonly error: string };

export type SqlPlanPhase =
  | {
      readonly kind: "sync_sqlite";
      readonly statements: readonly {
        readonly op: "insert" | "select" | "get" | "update" | "delete" | "sql_query" | "sql_exec";
        readonly table: string;
        readonly sql: string;
        readonly paramsJson: string;
        readonly paramCount: number;
        readonly insertedRowJson?: string;
        readonly targetId?: string;
      }[];
    }
  | {
      readonly kind: "async_io";
      readonly effectsCount: number;
    }
  | {
      readonly kind: "deny";
      readonly status: number;
      readonly code: string;
      readonly errorBodyJson: string;
    };

export type ServicePlanDecision =
  | { readonly kind: "admit"; readonly currentRemaining: number; readonly resetAtMs: number }
  | { readonly kind: "replay"; readonly status: number }
  | { readonly kind: "deny"; readonly status: number; readonly code: string; readonly errorBodyJson: string; readonly retryAfterSec?: number };

export type StatePolicyDecision =
  | { readonly kind: "allow_kv"; readonly writeAllowed: boolean; readonly nextVersion: number; readonly expiresAtMs: number | null }
  | { readonly kind: "allow_lock"; readonly acquired: boolean; readonly fencingToken: number; readonly expiresAtMs: number }
  | { readonly kind: "allow_ratelimit"; readonly allowed: boolean; readonly remaining: number; readonly resetAtMs: number; readonly retryAfterSec: number }
  | { readonly kind: "deny"; readonly status: number; readonly code: string; readonly error: string };

export type PubSubPolicyDecision =
  | { readonly kind: "allow_publish"; readonly status: typeof PROTOCOL.PUBSUB_PUBLISH_STATUS; readonly topic: string }
  | { readonly kind: "allow_stream"; readonly afterSeq: number; readonly sseFrame?: string }
  | { readonly kind: "deny"; readonly status: number; readonly code: string; readonly error: string };

export type ShardPlanDecision =
  | { readonly kind: "replay"; readonly status: number; readonly budgetRemaining: number; readonly body: string }
  | { readonly kind: "stage"; readonly budgetRemaining: number; readonly expiresAt: number }
  | { readonly kind: "commit"; readonly budgetRemaining: number }
  | { readonly kind: "deny"; readonly status: number; readonly budgetRemaining: number; readonly idempotencyStatus: "conflict" | "none"; readonly retryAfter?: string; readonly body: string };

export function assertExhaustive(value: never, context = "Blood policy decision"): never {
  throw new Error(\`Unhandled \${context}: \${JSON.stringify(value)}\`);
}

// ---------------------------------------------------------------------------
// Runtime WASM Export & Arity Verifier (Replaces \`as unknown as\` Blind Casts)
// ---------------------------------------------------------------------------

export function assertWasmExports<T extends Record<string, WebAssembly.ExportValue>>(
  exportsObj: WebAssembly.Exports,
  featureSets: readonly WasmFeatureSet[]
): T {
  if (!exportsObj || typeof exportsObj !== "object") {
    throw new TypeError("[WASM_ABI_MISMATCH] WebAssembly instance exports is not an object");
  }
  const seen = new Set<string>();
  for (const setName of featureSets) {
    const specs = REQUIRED_WASM_EXPORTS[setName];
    for (const spec of specs) {
      if (seen.has(spec.name)) continue;
      seen.add(spec.name);
      const val = exportsObj[spec.name];
      if (spec.kind === "memory") {
        if (!(val instanceof WebAssembly.Memory)) {
          throw new TypeError(\`[WASM_ABI_MISMATCH] Export '\${spec.name}' must be a WebAssembly.Memory\`);
        }
      } else {
        if (typeof val !== "function") {
          throw new TypeError(\`[WASM_ABI_MISMATCH] Missing required WASM function export '\${spec.name}' (feature=\${setName})\`);
        }
        if (val.length !== spec.arity) {
          throw new TypeError(
            \`[WASM_ABI_MISMATCH] WASM export '\${spec.name}' arity mismatch: expected \${spec.arity}, got \${val.length}\`
          );
        }
      }
    }
  }
  return exportsObj as T;
}

// ---------------------------------------------------------------------------
// Audited Binary Frame Trampoline Helper (Preserves blood_alloc / blood_free Sizes)
// ---------------------------------------------------------------------------

export interface WasmMemoryHost {
  readonly memory: WebAssembly.Memory;
  readonly blood_alloc: (size: number, align: number) => number;
  readonly blood_free: (ptr: number, size: number) => void;
}

export function callWasmFrame(
  host: WasmMemoryHost,
  fn: (inPtr: number, inLen: number, outPtr: number, outCap: number) => number,
  inBytes: Uint8Array,
  initialOutCap = 4096,
  onPoison?: () => void
): Uint8Array {
  const inAllocSize = Math.max(1, inBytes.length);
  const inPtr = host.blood_alloc(inAllocSize, 16) >>> 0;
  if (inPtr === 0) {
    throw new Error(\`[WASM_OOM] blood_alloc(\${inAllocSize}) returned null\`);
  }
  let poisoned = false;
  try {
    if (inBytes.length > 0) {
      new Uint8Array(host.memory.buffer).set(inBytes, inPtr);
    }
    let cap = Math.max(64, initialOutCap);
    for (let attempt = 0; attempt < 2; attempt++) {
      const allocCap = cap;
      const outPtr = host.blood_alloc(allocCap, 16) >>> 0;
      if (outPtr === 0) {
        throw new Error(\`[WASM_OOM] blood_alloc(\${allocCap}) returned null\`);
      }
      try {
        const written = fn(inPtr, inBytes.length, outPtr, allocCap);
        if (written >= 0) {
          // Always re-acquire Uint8Array(host.memory.buffer) AFTER the WASM call in case memory.grow fired!
          const freshMem = new Uint8Array(host.memory.buffer);
          return freshMem.slice(outPtr, outPtr + written);
        }
        const needed = -written;
        if (needed <= allocCap || needed > PROTOCOL.MAX_SINGLE_EXEC_RESPONSE_BYTES * 2) {
          throw new Error(\`[WASM_FRAME_OVERFLOW] Invalid requested output size \${needed}\`);
        }
        cap = needed + 64;
      } catch (err) {
        if (err instanceof WebAssembly.RuntimeError) {
          poisoned = true;
          onPoison?.();
        }
        throw err;
      } finally {
        if (!poisoned) {
          host.blood_free(outPtr, allocCap);
        }
      }
    }
    throw new Error("[WASM_FRAME_OVERFLOW] Exceeded 2-attempt dynamic buffer growth limit");
  } finally {
    if (!poisoned) {
      host.blood_free(inPtr, inAllocSize);
    }
  }
}
`;

if (process.argv.includes("--check")) {
  if (!fs.existsSync(OUT_TS_PATH)) {
    console.error(`[ABI_PARITY_FAIL] ${OUT_TS_PATH} does not exist. Run 'node scripts/emit-ts-abi.mjs'.`);
    process.exit(1);
  }
  const existing = fs.readFileSync(OUT_TS_PATH, "utf8");
  if (existing !== generatedTs) {
    console.error(`[ABI_PARITY_FAIL] ${OUT_TS_PATH} is out of sync with runtime/protocol.json. Run 'node scripts/emit-ts-abi.mjs'.`);
    process.exit(1);
  }
  console.log("blood-abi.generated.ts parity: ok (0 drift)");
} else {
  fs.writeFileSync(OUT_TS_PATH, generatedTs);
  console.log(`Generated ${path.relative(ROOT_DIR, OUT_TS_PATH)} (${Buffer.byteLength(generatedTs)} bytes)`);
}
