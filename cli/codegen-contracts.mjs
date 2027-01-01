/**
 * Materializes contracts directly from the compiled Blood WASM binary (single source of truth)
 * and generates zero-dependency typed TypeScript and Python SDK clients.
 */

import fs from "node:fs";
import { BLOODWORKER_VERSION } from "./version.mjs";

const SINGLE_WORKER_RUNNER_URL = new URL("./scenarios/single-worker-runner.mjs", import.meta.url).href;

const PROTOCOL = JSON.parse(
  fs.readFileSync(new URL("../runtime/protocol.json", import.meta.url), "utf8")
);

const TS_RESERVED = new Set(["default", "class", "function", "return", "delete", "new", "var", "let", "const"]);
const PY_RESERVED = new Set(["def", "class", "return", "del", "from", "import", "pass", "global", "lambda"]);

function safeTsMethod(name) {
  return TS_RESERVED.has(name) ? `${name}Req` : name;
}

function safePyMethod(name) {
  return PY_RESERVED.has(name) ? `${name}_req` : name;
}

function safeJsDoc(text) {
  return String(text || "").replace(/\*\//g, "* /").replace(/\r?\n/g, " ");
}

function safePyDoc(text) {
  return String(text || "").replace(/\\/g, "\\\\").replace(/"""/g, '\\"\\"\\"').replace(/\r?\n/g, " ");
}

function toPascal(id) {
  return id
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((s) => s[0].toUpperCase() + s.slice(1))
    .join("");
}

function toCamel(id) {
  const p = toPascal(id);
  return p ? p[0].toLowerCase() + p.slice(1) : "call";
}

function tsPropKey(name) {
  return /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(name) ? name : JSON.stringify(name);
}

function tsTypeForRule(rule) {
  let base = "unknown";
  if (rule.kind === "str") base = "string";
  else if (rule.kind === "int" || rule.kind === "f64") base = "number";
  else if (rule.kind === "bool") base = "boolean";
  else if (rule.kind === "json") base = "Record<string, unknown>";
  else if (rule.kind === "enum") base = rule.values.map((v) => JSON.stringify(v)).join(" | ");
  else if (rule.kind === "array") {
    const elemMap = {
      str: "string",
      int: "number",
      f64: "number",
      bool: "boolean",
      json: "Record<string, unknown>",
    };
    const elem = rule.itemType && elemMap[rule.itemType] ? elemMap[rule.itemType] : "unknown";
    base = elem.includes(" ") ? `Array<${elem}>` : `${elem}[]`;
  }
  return rule.nullable ? `${base} | null` : base;
}

function pyTypeForRule(rule) {
  let base = "Any";
  if (rule.kind === "str") base = "str";
  else if (rule.kind === "int") base = "int";
  else if (rule.kind === "f64") base = "float";
  else if (rule.kind === "bool") base = "bool";
  else if (rule.kind === "json") base = "dict[str, Any]";
  else if (rule.kind === "enum") base = `Literal[${rule.values.map((v) => JSON.stringify(v)).join(", ")}]`;
  else if (rule.kind === "array") {
    const elemMap = {
      str: "str",
      int: "int",
      f64: "float",
      bool: "bool",
      json: "dict[str, Any]",
    };
    const elem = rule.itemType && elemMap[rule.itemType] ? elemMap[rule.itemType] : "Any";
    base = `list[${elem}]`;
  }
  return rule.nullable ? `Optional[${base}]` : base;
}

function emitPyTypedDict(className, rules) {
  const reqFields = rules.filter((v) => !v.optional);
  const optFields = rules.filter((v) => v.optional);
  if (optFields.length === 0) {
    const lines = reqFields.map((v) => `    ${v.field}: ${pyTypeForRule(v)}`).join("\n");
    return `class ${className}(TypedDict):\n${lines}`;
  }
  if (reqFields.length === 0) {
    const lines = optFields.map((v) => `    ${v.field}: ${pyTypeForRule(v)}`).join("\n");
    return `class ${className}(TypedDict, total=False):\n${lines}`;
  }
  const reqLines = reqFields.map((v) => `    ${v.field}: ${pyTypeForRule(v)}`).join("\n");
  const optLines = optFields.map((v) => `    ${v.field}: ${pyTypeForRule(v)}`).join("\n");
  return `class _${className}Required(TypedDict):\n${reqLines}\n\n\nclass ${className}(_${className}Required, total=False):\n${optLines}`;
}

function normalizeBaseMime(contentType) {
  return String(contentType || "").split(";")[0].trim().toLowerCase();
}

function isJsonMime(contentType) {
  const base = normalizeBaseMime(contentType);
  return base === "application/json" || base.endsWith("+json");
}

/**
 * Pure callable JS response contract validator with 1:1 parity against the Blood WASM
 * `bw_validate_resp_route_<idx>` validator.
 */
export function validateHttpResponseAgainstSpec(routeSpec, status, contentType, bodyText, opts = {}) {
  const returns = Array.isArray(routeSpec?.returns) ? routeSpec.returns : [];
  const profile = opts.profile || routeSpec?.profile || "legacy";
  const actualStatus = Number(status);

  if (returns.length === 0) {
    if (profile === "verified") {
      return {
        ok: false,
        code: "RESPONSE_CONTRACT_VIOLATION",
        issues: [
          {
            field: "returns",
            code: "missing_response_contract",
            message: "No @bloodworker.returns declared for route in verified profile",
          },
        ],
      };
    }
    return { ok: true, matchedStatus: actualStatus };
  }

  const matchingReturns = returns.filter((r) => Number(r.status) === actualStatus);
  if (matchingReturns.length === 0) {
    const expected = [...new Set(returns.map((r) => Number(r.status)))];
    return {
      ok: false,
      code: "RESPONSE_CONTRACT_VIOLATION",
      issues: [
        {
          field: "status",
          code: "undeclared_status",
          message: `Status ${actualStatus} not in declared @bloodworker.returns statuses [${expected.join(", ")}]`,
        },
      ],
    };
  }

  const validateSingleReturn = (ret) => {
    const issues = [];
    const expectedCt = normalizeBaseMime(ret.contentType || "application/json");
    const actualCt = normalizeBaseMime(contentType);
    if (ret.contentType && expectedCt && actualCt !== expectedCt) {
      issues.push({
        field: "content_type",
        code: "content_type_mismatch",
        message: `Expected content-type '${expectedCt}', got '${actualCt || "(missing)"}'`,
      });
    }

    const baseFields = Array.isArray(ret.fields) ? ret.fields : [];
    const hasOutcomeField = baseFields.some((f) => f.field === "outcome");
    const fields =
      ret.outcome && !hasOutcomeField
        ? [...baseFields, { field: "outcome", kind: "enum", values: [String(ret.outcome)], optional: false, nullable: false }]
        : baseFields;
    if (
      fields.length === 0 &&
      profile === "verified" &&
      actualStatus !== 204 &&
      actualStatus !== 304 &&
      isJsonMime(expectedCt || "application/json")
    ) {
      if (typeof bodyText === "string") {
        try {
          JSON.parse(bodyText);
        } catch (err) {
          issues.push({
            field: "body",
            code: "invalid_json",
            message: `Invalid JSON response body: ${err?.message || err}`,
          });
          return { ok: false, code: "RESPONSE_CONTRACT_VIOLATION", issues };
        }
      }
    }
    if (fields.length > 0 && isJsonMime(expectedCt || "application/json")) {
      let parsed;
      if (typeof bodyText === "string") {
        try {
          parsed = JSON.parse(bodyText);
        } catch (err) {
          issues.push({
            field: "body",
            code: "invalid_json",
            message: `Invalid JSON response body: ${err?.message || err}`,
          });
          return { ok: false, code: "RESPONSE_CONTRACT_VIOLATION", issues };
        }
      } else {
        parsed = bodyText;
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        issues.push({
          field: "body",
          code: "type_mismatch",
          message: "Response body must be a JSON object",
        });
        return { ok: false, code: "RESPONSE_CONTRACT_VIOLATION", issues };
      }

      const denyExtra =
        baseFields.length > 0 &&
        (opts.extra === "deny" ||
          ret.extra === "deny" ||
          (profile === "verified" && ret.extra !== "allow"));
    if (denyExtra) {
      const allowed = new Set(fields.map((f) => f.field));
      for (const key of Object.keys(parsed)) {
        if (!allowed.has(key)) {
          issues.push({
            field: key,
            code: "extra_field",
            message: `Undeclared extra field '${key}'`,
          });
        }
      }
    }

    for (const f of fields) {
      if (!Object.prototype.hasOwnProperty.call(parsed, f.field)) {
        if (!f.optional) {
          issues.push({
            field: f.field,
            code: "missing_required_field",
            message: `Missing required field '${f.field}'`,
          });
        }
        continue;
      }

      const v = parsed[f.field];
      if (v === null) {
        if (f.nullable === true) continue;
        issues.push({
          field: f.field,
          code: "type_mismatch",
          message: `Field '${f.field}' cannot be null`,
        });
        continue;
      }

      if (f.kind === "bool") {
        if (typeof v !== "boolean") {
          issues.push({ field: f.field, code: "type_mismatch", message: "Expected boolean" });
        }
      } else if (f.kind === "int") {
        if (typeof v !== "number" || !Number.isInteger(v)) {
          issues.push({
            field: f.field,
            code: "type_mismatch",
            message: f.bounded !== false ? `Expected integer in ${f.min}..=${f.max}` : "Expected integer",
          });
        } else if (f.bounded !== false && (v < f.min || v > f.max)) {
          issues.push({
            field: f.field,
            code: "range_violation",
            message: `Expected integer in ${f.min}..=${f.max}`,
          });
        }
      } else if (f.kind === "f64") {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          issues.push({ field: f.field, code: "type_mismatch", message: "Expected number" });
        }
      } else if (f.kind === "str") {
        if (typeof v !== "string") {
          issues.push({ field: f.field, code: "type_mismatch", message: "Expected string" });
        } else if (f.bounded !== false && (v.length < f.min || v.length > f.max)) {
          issues.push({
            field: f.field,
            code: "range_violation",
            message: `Expected string length ${f.min}..=${f.max}`,
          });
        }
      } else if (f.kind === "enum") {
        if (typeof v !== "string") {
          issues.push({
            field: f.field,
            code: "type_mismatch",
            message: `Expected string enum (${f.values.join(" | ")})`,
          });
        } else if (!f.values.includes(v)) {
          issues.push({
            field: f.field,
            code: "enum_mismatch",
            message: `Expected one of: ${f.values.join(" | ")}`,
          });
        }
      } else if (f.kind === "json") {
        if (!v || typeof v !== "object" || Array.isArray(v)) {
          issues.push({ field: f.field, code: "type_mismatch", message: "Expected JSON object" });
        }
      } else if (f.kind === "array") {
        if (!Array.isArray(v)) {
          issues.push({ field: f.field, code: "type_mismatch", message: "Expected JSON array" });
        } else if (f.itemType) {
          for (let i = 0; i < v.length; i++) {
            const el = v[i];
            let bad = false;
            if (f.itemType === "str") bad = typeof el !== "string";
            else if (f.itemType === "int") bad = typeof el !== "number" || !Number.isInteger(el);
            else if (f.itemType === "bool") bad = typeof el !== "boolean";
            else if (f.itemType === "f64") bad = typeof el !== "number" || !Number.isFinite(el);
            else if (f.itemType === "json") bad = !el || typeof el !== "object" || Array.isArray(el);
            if (bad) {
              issues.push({
                field: f.field,
                code: "type_mismatch",
                message: `Expected array<${f.itemType}> element at index ${i}`,
              });
              break;
            }
          }
        }
      }
    }
  }

    if (issues.length > 0) {
      return { ok: false, code: "RESPONSE_CONTRACT_VIOLATION", issues };
    }
    return { ok: true, matchedStatus: Number(ret.status) };
  };

  let firstFailure = null;
  for (const ret of matchingReturns) {
    const res = validateSingleReturn(ret);
    if (res.ok) return res;
    if (!firstFailure) firstFailure = res;
  }
  return firstFailure;
}

/**
 * Verifies a WebAssembly instance exports object against `PROTOCOL.wasmExports`
 * feature sets (`memory instanceof WebAssembly.Memory`, `typeof fn === "function"`,
 * and `fn.length === spec.arity`).
 */
export function verifyWasmExports(exportsObj, requiredFeatureSets = ["base"]) {
  if (!exportsObj || typeof exportsObj !== "object") {
    throw new Error("[WASM_ABI_MISMATCH] Missing WebAssembly instance exports object");
  }
  if (!(exportsObj.memory instanceof WebAssembly.Memory)) {
    throw new Error("[WASM_ABI_MISMATCH] Export 'memory' must be an instance of WebAssembly.Memory");
  }

  const sets = Array.isArray(requiredFeatureSets) ? requiredFeatureSets : ["base"];
  for (const setName of sets) {
    const manifest = PROTOCOL.wasmExports?.[setName];
    if (!Array.isArray(manifest)) {
      throw new Error(`[WASM_ABI_MISMATCH] Unknown WASM export feature set '${setName}'`);
    }
    for (const spec of manifest) {
      if (spec.kind === "memory") {
        if (!(exportsObj[spec.name] instanceof WebAssembly.Memory)) {
          throw new Error(
            `[WASM_ABI_MISMATCH] Export '${spec.name}' (feature set '${setName}') must be a WebAssembly.Memory`
          );
        }
      } else {
        const fn = exportsObj[spec.name];
        if (typeof fn !== "function") {
          throw new Error(
            `[WASM_ABI_MISMATCH] Missing required WASM function export '${spec.name}' (feature set '${setName}')`
          );
        }
        if (fn.length !== spec.arity) {
          throw new Error(
            `[WASM_ABI_MISMATCH] WASM export '${spec.name}' (feature set '${setName}') has arity ${fn.length}, expected ${spec.arity}`
          );
        }
      }
    }
  }
  return true;
}

/**
 * Instantiates the freshly compiled `.bw/<svc>/bloodworker.wasm` in Node WebAssembly,
 * verifies every required ABI export and arity against `runtime/protocol.json`,
 * and reads its exact single-source contracts (proving zero host imports!).
 */
export function extractWasmContracts(wasmBytes, requiredFeatureSets = ["base"]) {
  const mod = new WebAssembly.Module(wasmBytes);
  const inst = new WebAssembly.Instance(mod, {});
  const ex = inst.exports;
  verifyWasmExports(ex, requiredFeatureSets);
  if (Array.isArray(requiredFeatureSets) && requiredFeatureSets.includes("base")) {
    if (typeof ex.bw_mcp_manifest !== "function" || ex.bw_mcp_manifest.length !== 2) {
      throw new Error(
        `[WASM_ABI_MISMATCH] WASM export 'bw_mcp_manifest' must be a function with arity 2`
      );
    }
  }
  if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();

  const wasmEx = /** @type {Record<string, any>} */ (ex);
  const decoder = new TextDecoder();
  /** @param {string} fnName @param {number} [initCap] */
  function readExport(fnName, initCap = 16384) {
    let cap = initCap;
    for (let attempt = 0; attempt < 2; attempt++) {
      const allocCap = cap;
      const ptr = wasmEx.blood_alloc(allocCap, 16) >>> 0;
      if (ptr === 0) throw new Error(`blood_alloc(${allocCap}) failed during contract extraction`);
      try {
        const w = wasmEx[fnName](ptr, allocCap);
        if (w >= 0) {
          return decoder.decode(new Uint8Array(wasmEx.memory.buffer, ptr, w));
        }
        const needed = -w;
        if (needed <= allocCap || needed > 4 * 1024 * 1024) {
          throw new Error(`Unexpected WASM export size from ${fnName}: ${needed}`);
        }
        cap = needed + 64;
      } finally {
        wasmEx.blood_free(ptr, allocCap);
      }
    }
    throw new Error(`Retry limit exceeded reading ${fnName}`);
  }

  return {
    openapiJson: readExport("bw_openapi", 16384),
    llmsTxt: readExport("bw_llms_txt", 8192),
    agentCardJson: readExport("bw_agent_card", 4096),
    mcpManifestJson: readExport("bw_mcp_manifest", 8192),
  };
}

export function generateTypeScriptClient(spec) {
  const rawBase = toPascal(spec.name);
  const clientName = `${/^[0-9]/.test(rawBase) ? "Svc" : ""}${rawBase || "BloodWorker"}Client`;
  const interfaces = [];
  const methods = [];

  for (const r of spec.routes) {
    const pascal = toPascal(r.id);
    const camel = safeTsMethod(toCamel(r.id));
    const hasBody = r.validates.length > 0 || r.method === "POST" || r.method === "PUT" || r.method === "PATCH";
    const bodyType = r.validates.length > 0 ? `${pascal}Input` : "Record<string, unknown>";

    if (r.validates.length > 0) {
      const fields = r.validates
        .map((v) => `  ${tsPropKey(v.field)}${v.optional ? "?" : ""}: ${tsTypeForRule(v)};`)
        .join("\n");
      interfaces.push(`export interface ${pascal}Input {\n${fields}\n}`);
    }

    const returnsWithFields = (r.returns || []).filter((ret) => Array.isArray(ret.fields) && ret.fields.length > 0);
    if (returnsWithFields.length === 1) {
      const ret = returnsWithFields[0];
      const fields = ret.fields
        .map((f) => `  ${tsPropKey(f.field)}${f.optional ? "?" : ""}: ${tsTypeForRule(f)};`)
        .join("\n");
      interfaces.push(`export interface ${pascal}Output {\n${fields}\n}`);
      interfaces.push(`export type ${pascal}Status${ret.status}Output = ${pascal}Output;`);
    } else if (returnsWithFields.length > 1) {
      const statusTypeNames = [];
      const statusCounts = new Map();
      for (const ret of returnsWithFields) statusCounts.set(ret.status, (statusCounts.get(ret.status) || 0) + 1);
      const statusSeen = new Map();
      for (const ret of returnsWithFields) {
        const dup = statusCounts.get(ret.status) > 1;
        const n = statusSeen.get(ret.status) || 0;
        statusSeen.set(ret.status, n + 1);
        const typeName = `${pascal}Status${ret.status}${dup ? `_${n}` : ""}Output`;
        statusTypeNames.push(typeName);
        const fields = ret.fields
          .map((f) => `  ${tsPropKey(f.field)}${f.optional ? "?" : ""}: ${tsTypeForRule(f)};`)
          .join("\n");
        interfaces.push(`export interface ${typeName} {\n${fields}\n}`);
      }
      interfaces.push(`export type ${pascal}Output = ${statusTypeNames.join(" | ")};`);
    }

    const optParts = [];
    if (r.params.length > 0) {
      optParts.push(`params: { ${r.params.map((p) => `${p}: string`).join("; ")} }`);
    }
    if (hasBody) {
      optParts.push(`body: ${bodyType}`);
    }
    optParts.push("query?: Record<string, string>");
    optParts.push("dryRun?: boolean");
    optParts.push("simulate?: boolean");
    optParts.push("idempotencyKey?: string");
    optParts.push("headers?: Record<string, string>");

    const pathExpr =
      r.params.length === 0
        ? JSON.stringify(r.pattern)
        : "`" +
          r.segments
            .map((s) =>
              s.kind === "literal"
                ? `/${s.value.replace(/[`$\\]/g, "\\$&")}`
                : `/\${encodeURIComponent(opts.params.${s.name})}`
            )
            .join("") +
          "`";

    const paramSig = r.params.length > 0 || hasBody ? `opts: { ${optParts.join("; ")} }` : `opts: { ${optParts.join("; ")} } = {}`;

    methods.push(`  /** ${safeJsDoc(r.summary)} (${r.method} ${safeJsDoc(r.pattern)}, tier=${r.tier}, cost=${r.cost}) */
  async ${camel}(${paramSig}): Promise<Response> {
    return this.request("${r.method}", ${pathExpr}, {
      query: opts.query,
      dryRun: opts.dryRun,
      simulate: opts.simulate,
      idempotencyKey: opts.idempotencyKey,
      headers: opts.headers,
      body: ${hasBody ? "opts.body" : "undefined"},
    });
  }`);
  }

  return `// Auto-generated typed TypeScript SDK for ${spec.name} (${spec.version})
// Generated by bloodworker build (v${BLOODWORKER_VERSION})

${interfaces.join("\n\n")}

export class ${clientName} {
  constructor(
    private readonly baseUrl: string,
    private readonly bearerToken?: string
  ) {}

  private async request(
    method: string,
    reqPath: string,
    opts: {
      query?: Record<string, string> | undefined;
      dryRun?: boolean | undefined;
      simulate?: boolean | undefined;
      idempotencyKey?: string | undefined;
      headers?: Record<string, string> | undefined;
      body?: unknown;
    }
  ): Promise<Response> {
    const base = this.baseUrl.replace(/\\/+$/, "");
    const rel = reqPath.startsWith("/") ? reqPath : "/" + reqPath;
    const url = new URL(base + rel);
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) url.searchParams.set(k, v);
    }
    if (opts.dryRun) url.searchParams.set("dry_run", "true");
    if (opts.simulate) url.searchParams.set("simulate", "true");
    const hdrs = new Headers(opts.headers || {});
    if (opts.idempotencyKey && !hdrs.has("Idempotency-Key")) {
      hdrs.set("Idempotency-Key", opts.idempotencyKey);
    }
    if (this.bearerToken && !hdrs.has("Authorization")) {
      hdrs.set("Authorization", \`Bearer \${this.bearerToken}\`);
    }
    const init: RequestInit = { method, headers: hdrs };
    if (opts.body !== undefined) {
      if (!hdrs.has("Content-Type")) hdrs.set("Content-Type", "application/json");
      init.body = JSON.stringify(opts.body);
    }
    return fetch(url.toString(), init);
  }
${spec.pubsubConfig ? `
  /**
   * Resilient browser realtime room connector (HTTP/3-safe):
   * Defaults to \`liveOnly: true\` (skipping historical replay burst on refresh),
   * circuit-breaks WebSocket after \`maxWsFailures\` (default 2) failed-to-open attempts
   * (with per-attempt handshake timeout), and falls back automatically to long-lived
   * HTTP/2 & HTTP/3 SSE (\`?follow=true\`) with automatic ticket refresh on HTTP 401 expiry.
   */
  async connectRoom(
    roomId: string,
    opts: {
      liveOnly?: boolean | undefined;
      afterSeq?: number | undefined;
      topic?: string | undefined;
      maxWsFailures?: number | undefined;
      wsTimeoutMs?: number | undefined;
      withCredentials?: boolean | undefined;
      onEvent?: ((event: { seq?: number; event_id?: string; topic?: string; sender?: string; payload?: unknown; type?: string; head_seq?: number }) => void) | undefined;
      onTransport?: ((transport: "ws" | "sse") => void) | undefined;
    } = {}
  ): Promise<{ transport: "ws" | "sse"; close: () => void }> {
    const base = this.baseUrl.replace(/\\/+$/, "");
    const liveOnly = opts.liveOnly ?? (opts.afterSeq === undefined);
    const maxWsFailures = Math.max(1, opts.maxWsFailures ?? 2);
    const wsTimeoutMs = Math.max(500, opts.wsTimeoutMs ?? 4000);
    const topic = opts.topic && opts.topic !== "*" ? opts.topic : "";
    const useCreds = Boolean(opts.withCredentials);

    const mintTicket = async (): Promise<string | null> => {
      try {
        const hdrs: Record<string, string> = { "Content-Type": "application/json" };
        if (this.bearerToken) hdrs["Authorization"] = \`Bearer \${this.bearerToken}\`;
        const init: RequestInit = {
          method: "POST",
          headers: hdrs,
          body: JSON.stringify({ room_id: roomId, ttl_sec: 120 }),
        };
        if (useCreds && !this.bearerToken) {
          Object.assign(init, { credentials: "include" });
        }
        const res = await fetch(\`\${base}/_auth/ws-ticket\`, init);
        if (!res.ok) return null;
        const data = (await res.json()) as { ticket?: string };
        return data.ticket || null;
      } catch {
        return null;
      }
    };

    let currentTicket = await mintTicket();
    let closed = false;
    let lastSeenSeq: number | undefined = opts.afterSeq;
    let activeWs: WebSocket | null = null;
    let activeEs: { close: () => void; readyState: number; addEventListener: (type: string, fn: (ev: { data?: string }) => void) => void } | null = null;
    let sseRecoveryAttempts = 0;

    const handleIncoming = (raw: string): void => {
      try {
        const parsed = JSON.parse(raw) as { seq?: number; head_seq?: number; event_id?: string; topic?: string; sender?: string; payload?: unknown; type?: string };
        if (typeof parsed.seq === "number") lastSeenSeq = parsed.seq;
        else if (typeof parsed.head_seq === "number" && lastSeenSeq === undefined) lastSeenSeq = parsed.head_seq;
        opts.onEvent?.(parsed);
      } catch {
        // ignore non-JSON frame
      }
    };

    const closeAll = (): void => {
      closed = true;
      if (activeWs) {
        try { activeWs.close(); } catch { /* ignore */ }
        activeWs = null;
      }
      if (activeEs) {
        try { activeEs.close(); } catch { /* ignore */ }
        activeEs = null;
      }
    };

    const openSse = (): { transport: "sse"; close: () => void } | null => {
      const EventSourceCtor = (globalThis as unknown as {
        EventSource?: new (
          url: string,
          init?: { withCredentials?: boolean }
        ) => { close: () => void; readyState: number; addEventListener: (type: string, fn: (ev: { data?: string }) => void) => void };
      }).EventSource;
      if (typeof EventSourceCtor !== "function") return null;

      const attachEs = (ticketVal: string | null): void => {
        if (closed) return;
        const qs = new URLSearchParams({ follow: "true" });
        if (lastSeenSeq !== undefined) qs.set("after_seq", String(lastSeenSeq));
        else if (liveOnly) qs.set("live_only", "true");
        if (topic) qs.set("topic", topic);
        const sendTicket = Boolean(ticketVal && !(useCreds && !this.bearerToken));
        if (sendTicket && ticketVal) qs.set("ticket", ticketVal);
        const es = new EventSourceCtor(
          \`\${base}/v1/rooms/\${encodeURIComponent(roomId)}/stream?\${qs.toString()}\`,
          { withCredentials: Boolean(useCreds && !sendTicket) }
        );
        activeEs = es;
        es.addEventListener("welcome", (ev) => {
          sseRecoveryAttempts = 0;
          if (typeof ev.data === "string") handleIncoming(ev.data);
        });
        es.addEventListener("message", (ev) => {
          sseRecoveryAttempts = 0;
          if (typeof ev.data === "string") handleIncoming(ev.data);
        });
        es.addEventListener("error", () => {
          // If HTTP 401 (expired rtk1 ticket) permanently CLOSED EventSource, mint a fresh ticket & resume
          if (closed || es.readyState !== 2 || sseRecoveryAttempts >= 5) return;
          sseRecoveryAttempts++;
          es.close();
          void mintTicket().then((fresh) => {
            if (closed) return;
            currentTicket = fresh;
            attachEs(fresh);
          });
        });
      };

      opts.onTransport?.("sse");
      attachEs(currentTicket);
      return { transport: "sse", close: closeAll };
    };

    if (typeof WebSocket === "undefined") {
      const sseHandle = openSse();
      if (!sseHandle) throw new Error("Neither WebSocket nor EventSource is available in this runtime");
      return sseHandle;
    }

    let wsFailures = 0;
    return new Promise((resolve, reject) => {
      const tryWs = () => {
        if (closed) return;
        const wsBase = base.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
        const qs = new URLSearchParams();
        if (lastSeenSeq !== undefined) qs.set("after_seq", String(lastSeenSeq));
        else if (liveOnly) qs.set("live_only", "true");
        if (topic) qs.set("topic", topic);
        const protos = currentTicket ? ["bw-realtime", \`bw-ticket.\${currentTicket}\`] : ["bw-realtime"];
        let opened = false;
        let settledAttempt = false;
        const ws = new WebSocket(\`\${wsBase}/v1/rooms/\${encodeURIComponent(roomId)}/ws?\${qs.toString()}\`, protos);
        activeWs = ws;
        const timer = setTimeout(() => {
          if (!opened && !settledAttempt) {
            try { ws.close(); } catch { /* ignore */ }
          }
        }, wsTimeoutMs);
        ws.addEventListener("open", () => {
          opened = true;
          settledAttempt = true;
          clearTimeout(timer);
          opts.onTransport?.("ws");
          resolve({ transport: "ws", close: closeAll });
        });
        ws.addEventListener("message", (ev) => {
          handleIncoming(String(ev.data));
        });
        ws.addEventListener("close", () => {
          clearTimeout(timer);
          if (closed || opened || settledAttempt) return;
          settledAttempt = true;
          wsFailures++;
          if (wsFailures >= maxWsFailures) {
            activeWs = null;
            const sseHandle = openSse();
            if (sseHandle) resolve(sseHandle);
            else reject(new Error("WebSocket failed to open and EventSource is unavailable"));
          } else {
            tryWs();
          }
        });
      };
      tryWs();
    });
  }
` : ""}

${methods.join("\n\n")}
}
`;
}

export function generatePythonClient(spec) {
  const rawBase = toPascal(spec.name);
  const clientName = `${/^[0-9]/.test(rawBase) ? "Svc" : ""}${rawBase || "BloodWorker"}Client`;
  const typedDicts = [];
  const methods = [];

  for (const r of spec.routes) {
    const pascal = toPascal(r.id);
    const fnName = safePyMethod(r.id.replace(/[^a-zA-Z0-9_]/g, "_").toLowerCase());
    const hasBody = r.validates.length > 0 || r.method === "POST" || r.method === "PUT" || r.method === "PATCH";

    if (r.validates.length > 0) {
      typedDicts.push(emitPyTypedDict(`${pascal}Input`, r.validates));
    }

    const returnsWithFields = (r.returns || []).filter((ret) => Array.isArray(ret.fields) && ret.fields.length > 0);
    if (returnsWithFields.length === 1) {
      const ret = returnsWithFields[0];
      typedDicts.push(emitPyTypedDict(`${pascal}Output`, ret.fields));
      typedDicts.push(`${pascal}Status${ret.status}Output = ${pascal}Output`);
    } else if (returnsWithFields.length > 1) {
      const statusTypeNames = [];
      const statusCounts = new Map();
      for (const ret of returnsWithFields) statusCounts.set(ret.status, (statusCounts.get(ret.status) || 0) + 1);
      const statusSeen = new Map();
      for (const ret of returnsWithFields) {
        const dup = statusCounts.get(ret.status) > 1;
        const n = statusSeen.get(ret.status) || 0;
        statusSeen.set(ret.status, n + 1);
        const typeName = `${pascal}Status${ret.status}${dup ? `_${n}` : ""}Output`;
        statusTypeNames.push(typeName);
        typedDicts.push(emitPyTypedDict(typeName, ret.fields));
      }
      typedDicts.push(`${pascal}Output = ${statusTypeNames.join(" | ")}`);
    }

    const args = ["self"];
    for (const p of r.params) args.push(`${p}: str`);
    if (hasBody) {
      args.push(`body: ${r.validates.length > 0 ? `${pascal}Input` : "dict[str, Any]"}`);
    }
    args.push("query: Optional[dict[str, str]] = None");
    args.push("dry_run: bool = False");
    args.push("simulate: bool = False");
    args.push("idempotency_key: Optional[str] = None");
    args.push("headers: Optional[dict[str, str]] = None");

    const pathExpr =
      r.params.length === 0
        ? JSON.stringify(r.pattern)
        : `f"${r.segments.map((s) => (s.kind === "literal" ? `/${s.value.replace(/[{}\\]/g, (c) => c + c)}` : `/{quote(${s.name}, safe='')}`)).join("")}"`;

    methods.push(`    def ${fnName}(${args.join(", ")}) -> tuple[int, str]:
        """${safePyDoc(r.summary)} (${r.method} ${safePyDoc(r.pattern)}, tier=${r.tier}, cost=${r.cost})"""
        return self._request("${r.method}", ${pathExpr}, body=${hasBody ? "body" : "None"}, query=query, dry_run=dry_run, simulate=simulate, idempotency_key=idempotency_key, headers=headers)`);
  }

  return `# Auto-generated typed Python SDK for ${spec.name} (${spec.version})
# Generated by bloodworker build (v${BLOODWORKER_VERSION})
from __future__ import annotations

import json
from typing import Any, Literal, Optional, TypedDict
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen

${typedDicts.join("\n\n")}


class ${clientName}:
    def __init__(self, base_url: str, bearer_token: Optional[str] = None) -> None:
        self.base_url = base_url.rstrip("/")
        self.bearer_token = bearer_token

    def _request(
        self,
        method: str,
        req_path: str,
        body: Optional[dict[str, Any]] = None,
        query: Optional[dict[str, str]] = None,
        dry_run: bool = False,
        simulate: bool = False,
        idempotency_key: Optional[str] = None,
        headers: Optional[dict[str, str]] = None,
    ) -> tuple[int, str]:
        params = dict(query or {})
        if dry_run:
            params["dry_run"] = "true"
        if simulate:
            params["simulate"] = "true"
        qs = f"?{urlencode(params)}" if params else ""
        url = f"{self.base_url}{req_path}{qs}"
        req_headers: dict[str, str] = dict(headers or {})
        if idempotency_key and not any(k.lower() == "idempotency-key" for k in req_headers):
            req_headers["Idempotency-Key"] = idempotency_key
        if self.bearer_token and not any(k.lower() == "authorization" for k in req_headers):
            req_headers["Authorization"] = f"Bearer {self.bearer_token}"
        data = None
        if body is not None:
            if not any(k.lower() == "content-type" for k in req_headers):
                req_headers["Content-Type"] = "application/json"
            data = json.dumps(body).encode("utf-8")
        req = Request(url, data=data, headers=req_headers, method=method)
        try:
            with urlopen(req) as resp:
                return resp.status, resp.read().decode("utf-8")
        except HTTPError as err:
            return err.code, err.read().decode("utf-8")

${methods.join("\n\n")}
`;
}

/**
 * Generates an executable per-service `workerd` E2E test suite (`.bw/<svc>/generated.e2e.test.mjs`)
 * from the BloodSpec AST. Run via `bloodworker verify --e2e` or directly with `node`.
 */
export function generateE2eTestMjs(spec, features) {
  const routesMeta = spec.routes.map((r) => ({
    id: r.id,
    method: r.method,
    pattern: r.pattern,
    params: r.params,
    tier: r.tier,
    cost: r.cost,
    idempotent: r.idempotent,
    sse: r.sse,
    verifyHmac: r.verifyHmac,
    hmacHeader: r.hmacHeader || null,
    auth: r.auth || "optional",
    hasNeeds: (r.needs || []).length > 0,
    hasR2Need: (r.needs || []).includes("cf.R2"),
    redactFields: r.redactFields || [],
    pathExtracts: (r.extracts || [])
      .filter((e) => e.kind === "path")
      .map((e) => ({
        name: e.name,
        ...(e.pattern ? { pattern: e.pattern } : {}),
        ...(e.example ? { example: e.example } : {}),
      })),
    hasParams: r.params.length > 0,
    hasCache: Boolean(r.cache),
    shardParam: r.shardParam || null,
    validates: r.validates,
    exampleJson: r.exampleJson,
    returns: (r.returns || []).map((ret) => ({
      status: ret.status,
      contentType: ret.contentType || "application/json",
      extra: ret.extra || (spec.profile === "verified" ? "deny" : "allow"),
      description: ret.description || null,
      outcome: ret.outcome || null,
      fields: ret.fields || [],
    })),
    mutation: r.mutation || null,
  }));
  const tablesMeta = (spec.tables || []).map((t) => ({
    name: t.name,
    scope: t.scope,
    shardKey: t.shardKey || null,
    columns: (t.columns || []).map((c) => ({ name: c.name, type: c.type })),
  }));
  const hasAssets = Boolean(spec.assets);
  const creditRoute =
    spec.routes.find(
      (r) =>
        r.method === "POST" &&
        (/\/accounts\/\{[^}]+\}\/credit$/.test(r.pattern) || (r.id && r.id.includes("credit")))
    ) || null;
  const creditRouteMeta = creditRoute
    ? { pattern: creditRoute.pattern, shardParam: creditRoute.shardParam || spec.shardKey || null }
    : null;

  return `// Auto-generated per-service workerd E2E suite for ${spec.name} (${spec.version})
// Generated by bloodworker build (v${BLOODWORKER_VERSION}) — run via \`bloodworker verify --e2e\`
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const WRANGLER_LOCAL_CFG = path.join(DIR, "wrangler.local.jsonc");
const WRANGLER_CFG = fs.existsSync(WRANGLER_LOCAL_CFG)
  ? WRANGLER_LOCAL_CFG
  : path.join(DIR, "wrangler.jsonc");
const SERVICE_NAME = ${JSON.stringify(spec.name)};
const PROFILE = ${JSON.stringify(spec.profile || "legacy")};
const SHARD_KEY = ${JSON.stringify(spec.shardKey || null)};
const CREDIT_ROUTE = ${JSON.stringify(creditRouteMeta)};
const ROUTES = ${JSON.stringify(routesMeta, null, 2)};
const TABLES = ${JSON.stringify(tablesMeta, null, 2)};
const HAS_ASSETS = ${JSON.stringify(hasAssets)};
const FEATURES = ${JSON.stringify(features)};
const USES_R2_PRESIGN = ${JSON.stringify(Boolean((spec.bindings || []).some((b) => b.kind === "r2")))};

const DEV_KEYS = {
  read: ${JSON.stringify(PROTOCOL.devKeys.READ_ONLY)},
  standard: ${JSON.stringify(PROTOCOL.devKeys.STANDARD)},
  admin: ${JSON.stringify(PROTOCOL.devKeys.ADMIN)},
};
const DEV_APPROVAL_SECRET = "bw_local_dev_hmac_secret_do_not_use_in_prod";
const DEV_WEBHOOK_SECRET = "bw_local_dev_webhook_secret_do_not_use_in_prod";

function loadLocalDevVars() {
  const vars = {};
  const devVarsPath = path.join(DIR, ".dev.vars");
  if (!fs.existsSync(devVarsPath)) return vars;
  for (const rawLine of fs.readFileSync(devVarsPath, "utf8").split(/\\r?\\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    if (key) vars[key] = val;
  }
  return vars;
}

const LOCAL_DEV_VARS = loadLocalDevVars();
const EFFECTIVE_APPROVAL_SECRET =
  LOCAL_DEV_VARS.BLOODWORKER_APPROVAL_SECRET ||
  LOCAL_DEV_VARS.BLOODWORKER_APPROVAL_SECRET ||
  DEV_APPROVAL_SECRET;

async function findFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
  });
}

function sha256Hex(str) {
  return crypto.createHash("sha256").update(str).digest("hex");
}

function signApproval(principal, method, pathname, bodyStr) {
  const exp = Date.now() + 300_000;
  const nonce = crypto.randomBytes(8).toString("hex");
  const payloadHash = sha256Hex(bodyStr || "");
  const msg = \`v2\\n\${principal}\\n\${method.toUpperCase()}\\n\${pathname}\\n\${payloadHash}\\n\${exp}\\n\${nonce}\`;
  const sig = crypto.createHmac("sha256", EFFECTIVE_APPROVAL_SECRET).update(msg).digest("hex");
  return \`v2.\${exp}.\${nonce}.\${sig}\`;
}

function signWebhook(bodyStr, secretBindingName = "") {
  const secret = (secretBindingName && LOCAL_DEV_VARS[secretBindingName]) || DEV_WEBHOOK_SECRET;
  const hex = crypto.createHmac("sha256", secret).update(bodyStr).digest("hex");
  return \`sha256=\${hex}\`;
}

function materializePath(pattern, shardParam = null, routeObj = null) {
  const effectiveShard = shardParam || SHARD_KEY;
  const hasOrgOrTenant = pattern.includes("{org_id}") || pattern.includes("{tenant_id}");
  const extracts = Array.isArray(routeObj?.pathExtracts) ? routeObj.pathExtracts : [];
  return pattern.replace(/\\{([^}]+)\\}/g, (_, name) => {
    const ex = extracts.find((e) => e.name === name);
    if (ex?.example) return ex.example;
    if (ex?.pattern === "uuid") return "550e8400-e29b-41d4-a716-446655440000";
    if (ex?.pattern === "int") return "1";
    if (ex?.pattern === "slug") return "sample-1";
    if (ex?.pattern === "alnum") return "sample1";
    if (name === "room_id") return hasOrgOrTenant ? "acme:lobby" : "lobby";
    if (name === "org_id" || name === "tenant_id" || name === "ns" || (effectiveShard && name === effectiveShard)) {
      return "acme";
    }
    if (/^(?:idx|index|chunk|chunk_idx|page|seq|step|num|number|pos|offset|slot|take|pass)$/i.test(name)) {
      return "1";
    }
    return "sample_1";
  });
}

function findUnredactedSecretFields(val, prefix = "", out = []) {
  if (!val || typeof val !== "object") return out;
  if (Array.isArray(val)) {
    for (let i = 0; i < Math.min(val.length, 20); i++) {
      findUnredactedSecretFields(val[i], \`\${prefix}[\${i}]\`, out);
    }
    return out;
  }
  const secretKeyRe = /(?:api[_-]?key|secret|private[_-]?key|password|access[_-]?token)/i;
  for (const [k, v] of Object.entries(val)) {
    const p = prefix ? \`\${prefix}.\${k}\` : k;
    if (secretKeyRe.test(k) && typeof v === "string" && v.trim().length > 0 && v !== "[REDACTED]") {
      out.push(p);
    } else if (v && typeof v === "object") {
      findUnredactedSecretFields(v, p, out);
    }
  }
  return out;
}

function splitTrailingParam(pattern) {
  const m = /^(.*)\\/\\{([^}]+)\\}$/.exec(pattern);
  if (!m) return null;
  return { basePattern: m[1] || "/", paramName: m[2] };
}

function normalizeBaseMime(contentType) {
  return String(contentType || "").split(";")[0].trim().toLowerCase();
}

function isJsonMime(contentType) {
  const base = normalizeBaseMime(contentType);
  return base === "application/json" || base.endsWith("+json");
}

function validateResponseContract(route, status, contentType, bodyText) {
  const returns = Array.isArray(route.returns) ? route.returns : [];
  const actualStatus = Number(status);
  if (returns.length === 0) {
    if (PROFILE === "verified") {
      return {
        ok: false,
        code: "RESPONSE_CONTRACT_VIOLATION",
        issues: [{ field: "returns", code: "missing_response_contract", message: "No @bloodworker.returns declared in verified profile" }],
      };
    }
    return { ok: true, matchedStatus: actualStatus };
  }
  const matchingReturns = returns.filter((item) => Number(item.status) === actualStatus);
  if (matchingReturns.length === 0) {
    const expected = [...new Set(returns.map((item) => Number(item.status)))];
    return {
      ok: false,
      code: "RESPONSE_CONTRACT_VIOLATION",
      issues: [{ field: "status", code: "undeclared_status", message: \`Status \${actualStatus} not in declared @bloodworker.returns statuses [\${expected.join(", ")}]\` }],
    };
  }
  const validateSingle = (ret) => {
  const issues = [];
  const expectedCt = normalizeBaseMime(ret.contentType || "application/json");
  const actualCt = normalizeBaseMime(contentType);
  if (ret.contentType && expectedCt && actualCt !== expectedCt) {
    issues.push({
      field: "content_type",
      code: "content_type_mismatch",
      message: \`Expected content-type '\${expectedCt}', got '\${actualCt || "(missing)"}'\`,
    });
  }
  const baseFields = Array.isArray(ret.fields) ? ret.fields : [];
  const hasOutcomeField = baseFields.some((f) => f.field === "outcome");
  const fields =
    ret.outcome && !hasOutcomeField
      ? [...baseFields, { field: "outcome", kind: "enum", values: [String(ret.outcome)], optional: false, nullable: false }]
      : baseFields;
  if (
    fields.length === 0 &&
    PROFILE === "verified" &&
    actualStatus !== 204 &&
    actualStatus !== 304 &&
    isJsonMime(expectedCt || "application/json")
  ) {
    try {
      JSON.parse(bodyText);
    } catch (err) {
      issues.push({
        field: "body",
        code: "invalid_json",
        message: \`Invalid JSON body: \${err?.message || err}\`,
      });
      return { ok: false, code: "RESPONSE_CONTRACT_VIOLATION", issues };
    }
  }
  if (fields.length > 0 && isJsonMime(expectedCt || "application/json")) {
    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch (err) {
      issues.push({ field: "body", code: "invalid_json", message: \`Invalid JSON body: \${err?.message || err}\` });
      return { ok: false, code: "RESPONSE_CONTRACT_VIOLATION", issues };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      issues.push({ field: "body", code: "type_mismatch", message: "Response body must be a JSON object" });
      return { ok: false, code: "RESPONSE_CONTRACT_VIOLATION", issues };
    }
    const denyExtra = baseFields.length > 0 && (ret.extra === "deny" || (PROFILE === "verified" && ret.extra !== "allow"));
    if (denyExtra) {
      const allowed = new Set(fields.map((f) => f.field));
      for (const key of Object.keys(parsed)) {
        if (!allowed.has(key)) {
          issues.push({ field: key, code: "extra_field", message: \`Undeclared extra field '\${key}'\` });
        }
      }
    }
    for (const f of fields) {
      if (!Object.prototype.hasOwnProperty.call(parsed, f.field)) {
        if (!f.optional) {
          issues.push({ field: f.field, code: "missing_required_field", message: \`Missing required field '\${f.field}'\` });
        }
        continue;
      }
      const v = parsed[f.field];
      if (v === null) {
        if (f.nullable === true) continue;
        issues.push({ field: f.field, code: "type_mismatch", message: \`Field '\${f.field}' cannot be null\` });
        continue;
      }
      if (f.kind === "bool") {
        if (typeof v !== "boolean") issues.push({ field: f.field, code: "type_mismatch", message: "Expected boolean" });
      } else if (f.kind === "int") {
        if (typeof v !== "number" || !Number.isInteger(v)) {
          issues.push({ field: f.field, code: "type_mismatch", message: "Expected integer" });
        } else if (f.bounded !== false && (v < f.min || v > f.max)) {
          issues.push({ field: f.field, code: "range_violation", message: \`Expected integer in \${f.min}..=\${f.max}\` });
        }
      } else if (f.kind === "f64") {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          issues.push({ field: f.field, code: "type_mismatch", message: "Expected number" });
        }
      } else if (f.kind === "str") {
        if (typeof v !== "string") {
          issues.push({ field: f.field, code: "type_mismatch", message: "Expected string" });
        } else if (f.bounded !== false && (v.length < f.min || v.length > f.max)) {
          issues.push({ field: f.field, code: "range_violation", message: \`Expected string length \${f.min}..=\${f.max}\` });
        }
      } else if (f.kind === "enum") {
        if (typeof v !== "string") {
          issues.push({ field: f.field, code: "type_mismatch", message: "Expected string enum" });
        } else if (!f.values.includes(v)) {
          issues.push({ field: f.field, code: "enum_mismatch", message: \`Expected one of: \${f.values.join(" | ")}\` });
        }
      } else if (f.kind === "json") {
        if (!v || typeof v !== "object" || Array.isArray(v)) {
          issues.push({ field: f.field, code: "type_mismatch", message: "Expected JSON object" });
        }
      } else if (f.kind === "array") {
        if (!Array.isArray(v)) {
          issues.push({ field: f.field, code: "type_mismatch", message: "Expected JSON array" });
        } else if (f.itemType) {
          for (let i = 0; i < v.length; i++) {
            const el = v[i];
            let bad = false;
            if (f.itemType === "str") bad = typeof el !== "string";
            else if (f.itemType === "int") bad = typeof el !== "number" || !Number.isInteger(el);
            else if (f.itemType === "bool") bad = typeof el !== "boolean";
            else if (f.itemType === "f64") bad = typeof el !== "number" || !Number.isFinite(el);
            else if (f.itemType === "json") bad = !el || typeof el !== "object" || Array.isArray(el);
            if (bad) {
              issues.push({ field: f.field, code: "type_mismatch", message: \`Expected array<\${f.itemType}> element at index \${i}\` });
              break;
            }
          }
        }
      }
    }
  }
  return issues.length === 0
    ? { ok: true, matchedStatus: Number(ret.status) }
    : { ok: false, code: "RESPONSE_CONTRACT_VIOLATION", issues };
  };
  let firstFailure = null;
  for (const ret of matchingReturns) {
    const res = validateSingle(ret);
    if (res.ok) return res;
    if (!firstFailure) firstFailure = res;
  }
  return firstFailure;
}

function extractCreatedId(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const direct =
    data.id ??
    data.row?.id ??
    data.item?.id ??
    data.task?.id ??
    data.delivery?.id ??
    data.event?.id ??
    data.event_id ??
    data.memory?.id ??
    data.project?.id ??
    data.note?.id ??
    data.record?.id ??
    data.entity?.id ??
    data.data?.id;
  if (typeof direct === "string" && direct.length > 0) return direct;
  if (typeof direct === "number" && Number.isFinite(direct)) return String(direct);
  for (const [k, val] of Object.entries(data)) {
    if (k === "request" || k === "plan" || k === "dispatch_intent" || k === "synthesis" || k === "retrieval") {
      continue;
    }
    if (val && typeof val === "object" && !Array.isArray(val)) {
      if (typeof val.id === "string" && val.id.length > 0) return val.id;
      if (typeof val.id === "number" && Number.isFinite(val.id)) return String(val.id);
    }
  }
  return null;
}

function mutateUniqueIdFields(exBody, validates, suffix) {
  try {
    const obj = JSON.parse(exBody);
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return exBody;
    let changed = false;
    for (const key of ["id", "event_id", "delivery_id", "external_id"]) {
      if (typeof obj[key] === "string") {
        const rule = (validates || []).find((v) => v.field === key && v.kind === "str");
        const minLen = rule ? rule.min : 1;
        const maxLen = rule ? rule.max : 128;
        const suf = \`_\${suffix}\`;
        let candidate = \`\${obj[key]}\${suf}\`;
        if (candidate.length > maxLen) {
          const headLen = Math.max(0, maxLen - suf.length);
          candidate = \`\${obj[key].slice(0, headLen)}\${suf}\`.slice(0, maxLen);
        }
        if (candidate.length < minLen) {
          candidate = candidate.padEnd(minLen, "x");
        }
        if (candidate !== obj[key]) {
          obj[key] = candidate;
          changed = true;
        }
      }
    }
    return changed ? JSON.stringify(obj) : exBody;
  } catch {
    return exBody;
  }
}

function routePhase(r) {
  const trailing = splitTrailingParam(r.pattern);
  if (r.method === "POST") return trailing ? 1 : 0;
  if (r.method === "GET" || r.method === "HEAD") return trailing ? 3 : 2;
  if (r.method === "PUT" || r.method === "PATCH") return 4;
  if (r.method === "DELETE") return 5;
  return 6;
}

function buildAdminHeaders(r, reqPath, reqBody, idemKey = null) {
  const hasBody = r.method !== "GET" && r.method !== "HEAD";
  const hmacHdrName = r.hmacHeader || "X-Webhook-Signature";
  const hdrs = { Authorization: \`Bearer \${DEV_KEYS.admin}\` };
  if (hasBody) hdrs["Content-Type"] = "application/json";
  if (r.verifyHmac) hdrs[hmacHdrName] = signWebhook(reqBody, r.verifyHmac);
  if (r.tier === "requires_approval") {
    hdrs["X-Approval-Token"] = signApproval("dev_admin", r.method, reqPath, hasBody ? reqBody : "");
  }
  if (idemKey && r.idempotent && hasBody && !r.mutation) {
    hdrs["Idempotency-Key"] = idemKey;
  }
  return hdrs;
}

function syntheticSqlValue(col) {
  switch (col.type) {
    case "u8":
    case "u16":
    case "u32":
    case "u64":
    case "i32":
    case "i64":
    case "bool":
      return 1;
    case "f64":
      return 1.5;
    case "json":
      return "{}";
    default:
      return \`e2e_\${col.name}_1\`;
  }
}

async function verifyMigrationsSafety() {
  const migrationsDir = path.join(DIR, "migrations");
  if (!fs.existsSync(migrationsDir) || !fs.statSync(migrationsDir).isDirectory()) {
    return false;
  }
  const sqlFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  if (sqlFiles.length === 0) return false;

  let DatabaseSync;
  try {
    const sqliteMod = await import("node:sqlite");
    DatabaseSync = sqliteMod.DatabaseSync;
  } catch (err) {
    if (err?.code === "ERR_UNKNOWN_BUILTIN_MODULE" || /node:sqlite/.test(String(err?.message || ""))) {
      return false;
    }
    throw err;
  }
  if (typeof DatabaseSync !== "function") return false;

  const migrations = sqlFiles.map((name) => ({
    name,
    sqlText: fs.readFileSync(path.join(migrationsDir, name), "utf8"),
  }));
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS _bw_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)"
    );
    const recordMigration = db.prepare(
      "INSERT INTO _bw_migrations (name, applied_at) VALUES (?, datetime('now'))"
    );
    const checkMigration = db.prepare(
      "SELECT 1 AS applied FROM _bw_migrations WHERE name = ?"
    );
    for (const mig of migrations) {
      if (mig.sqlText.trim()) db.exec(mig.sqlText);
      recordMigration.run(mig.name);
    }
    for (const tbl of TABLES) {
      if (!Array.isArray(tbl.columns) || tbl.columns.length === 0) continue;
      const colNames = tbl.columns.map((c) => c.name);
      const placeholders = colNames.map(() => "?").join(", ");
      const values = tbl.columns.map((c) => syntheticSqlValue(c));
      db.prepare(\`INSERT INTO \${tbl.name} (\${colNames.join(", ")}) VALUES (\${placeholders})\`).run(...values);
    }
    for (const mig of migrations) {
      const alreadyApplied = Boolean(checkMigration.get(mig.name));
      if (mig.name === "0001_init.sql") {
        if (mig.sqlText.trim()) db.exec(mig.sqlText);
      } else if (!alreadyApplied) {
        if (mig.sqlText.trim()) db.exec(mig.sqlText);
        recordMigration.run(mig.name);
      }
    }
    for (const tbl of TABLES) {
      if (!Array.isArray(tbl.columns) || tbl.columns.length === 0) continue;
      const row = db.prepare(\`SELECT COUNT(*) AS cnt FROM \${tbl.name}\`).get();
      assert.equal(
        Number(row?.cnt),
        1,
        \`Migration re-apply failed or wiped live row in table '\${tbl.name}' (expected 1, got \${row?.cnt})\`
      );
    }
    return true;
  } finally {
    db.close();
  }
}

async function verifyAssetsAndUi(baseUrl) {
  if (!HAS_ASSETS) return { assetsChecked: false, uiSmokeChecked: false };
  const rootRes = await fetch(\`\${baseUrl}/\`);
  assert.equal(rootRes.status, 200, \`GET / must return 200 when assets are configured (got \${rootRes.status})\`);
  const rootCt = (rootRes.headers.get("content-type") || "").toLowerCase();
  assert.ok(rootCt.includes("text/html"), \`GET / must return text/html (got '\${rootCt}')\`);
  const rootHtml = await rootRes.text();
  assert.ok(rootHtml.trim().length > 0, "GET / must return non-empty HTML");

  const assetPaths = new Set();
  const assetRe = /["'](\\.?\\/assets\\/[^"'?#\\s]+\\.js(?:\\?[^"'#\\s]*)?)["']/g;
  let m;
  while ((m = assetRe.exec(rootHtml)) !== null) {
    const normalized = m[1].startsWith("./") ? m[1].slice(1) : m[1];
    assetPaths.add(normalized);
  }
  for (const assetPath of assetPaths) {
    const assetRes = await fetch(\`\${baseUrl}\${assetPath}\`);
    assert.equal(assetRes.status, 200, \`Referenced asset GET \${assetPath} must return 200 (got \${assetRes.status})\`);
    const assetCt = (assetRes.headers.get("content-type") || "").toLowerCase();
    assert.ok(
      !assetCt.includes("text/html"),
      \`Referenced JS asset \${assetPath} returned text/html instead of JavaScript\`
    );
    const assetJs = await assetRes.text();
    assert.ok(assetJs.trim().length > 0, \`Referenced asset \${assetPath} must be non-empty JS\`);
  }

  let uiSmokeChecked = false;
  if (process.env.BLOODWORKER_E2E_UI === "1") {
    let pw;
    try {
      pw = await import("playwright");
    } catch (err) {
      throw new Error(
        \`BLOODWORKER_E2E_UI=1 (--ui) requested, but 'playwright' is not installed. Install with: npm install -D playwright && npx playwright install chromium (\${err?.message || err})\`
      );
    }
    const browser = await pw.chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const pageErrors = [];
      const consoleErrors = [];
      page.on("pageerror", (e) => pageErrors.push(e?.stack || e?.message || String(e)));
      page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
      });
      const navRes = await page.goto(\`\${baseUrl}/\`, { waitUntil: "networkidle", timeout: 20_000 });
      assert.ok(navRes && navRes.status() === 200, \`Playwright navigation to / failed with status \${navRes?.status()}\`);
      const bodyText = await page.evaluate(() => (document.body?.innerText || "").trim());
      assert.ok(bodyText.length > 0, "Playwright UI smoke expected non-empty document.body.innerText");
      const healthProbePath = ROUTES.some((r) => r.method === "GET" && r.pattern === "/health")
        ? "/health"
        : "/openapi.json";
      const healthStatus = await page.evaluate(async (probePath) => {
        const r = await fetch(probePath);
        return r.status;
      }, healthProbePath);
      assert.equal(
        healthStatus,
        200,
        \`Playwright in-page fetch('\${healthProbePath}') expected 200, got \${healthStatus}\`
      );
      assert.equal(pageErrors.length, 0, \`Playwright UI smoke found pageerror(s): \${pageErrors.join("; ")}\`);
      assert.equal(consoleErrors.length, 0, \`Playwright UI smoke found console.error(s): \${consoleErrors.join("; ")}\`);
      uiSmokeChecked = true;
    } finally {
      await browser.close();
    }
  }
  return { assetsChecked: true, uiSmokeChecked };
}

async function waitForReady(baseUrl, proc, logs) {
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null) {
      throw new Error(\`wrangler dev exited early (code \${proc.exitCode}):\\n\${logs.join("")}\`);
    }
    try {
      const r = await fetch(\`\${baseUrl}/openapi.json\`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(\`Timed out waiting for workerd at \${baseUrl}:\\n\${logs.join("")}\`);
}

async function bootWorker(devMode, existingPersistDir = null) {
  const persistDir = existingPersistDir || fs.mkdtempSync(path.join(os.tmpdir(), \`bloodworker-e2e-\${SERVICE_NAME}-\`));
  const ownsPersistDir = !existingPersistDir;
  const extraVars = {};
  if (USES_R2_PRESIGN) {
    if (!LOCAL_DEV_VARS.R2_ACCOUNT_ID && !LOCAL_DEV_VARS.CLOUDFLARE_ACCOUNT_ID) {
      extraVars.R2_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
    }
    if (!LOCAL_DEV_VARS.R2_ACCESS_KEY_ID) {
      extraVars.R2_ACCESS_KEY_ID = "bw_local_e2e_r2_access_key_id";
    }
    if (!LOCAL_DEV_VARS.R2_SECRET_ACCESS_KEY) {
      extraVars.R2_SECRET_ACCESS_KEY = "bw_local_e2e_r2_secret_access_key_do_not_use_in_prod";
    }
  }
  if (!process.env.BLOODWORKER_E2E_UI) {
    try {
      const { bootSingleWorker } = await import(${JSON.stringify(SINGLE_WORKER_RUNNER_URL)});
      const handle = await bootSingleWorker({
        cwd: DIR,
        persistDir,
        devMode: Boolean(devMode),
        extraVars,
      });
      return {
        baseUrl: handle.baseUrl,
        persistDir,
        async close() {
          await handle.close();
          if (ownsPersistDir) {
            try { fs.rmSync(persistDir, { recursive: true, force: true }); } catch {}
          }
        },
      };
    } catch {
      // Fall back to wrangler dev CLI below if runner cannot be imported
    }
  }
  const port = await findFreePort();
  const baseUrl = \`http://127.0.0.1:\${port}\`;
  const logs = [];
  const wranglerCfg = fs.existsSync(WRANGLER_LOCAL_CFG) ? WRANGLER_LOCAL_CFG : WRANGLER_CFG;
  const args = [
    "dev",
    "--local",
    "-c",
    wranglerCfg,
    "--port",
    String(port),
    "--ip",
    "127.0.0.1",
    "--inspector-port",
    "0",
    "--persist-to",
    persistDir,
    "--show-interactive-dev-session=false",
    "--var",
    devMode ? "BLOODWORKER_DEV_MODE:true" : "BLOODWORKER_DEV_MODE:false",
    ...Object.entries(extraVars).flatMap(([k, v]) => ["--var", \`\${k}:\${v}\`]),
  ];
  const proc = spawn("wrangler", args, { cwd: DIR, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout.on("data", (d) => logs.push(d.toString()));
  proc.stderr.on("data", (d) => logs.push(d.toString()));
  try {
    await waitForReady(baseUrl, proc, logs);
  } catch (err) {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    if (ownsPersistDir) {
      try { fs.rmSync(persistDir, { recursive: true, force: true }); } catch {}
    }
    throw err;
  }
  return {
    baseUrl,
    persistDir,
    async close() {
      if (proc.exitCode === null) {
        proc.kill("SIGTERM");
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 3000);
          proc.once("exit", () => {
            clearTimeout(t);
            resolve();
          });
        });
        if (proc.exitCode === null) {
          proc.kill("SIGKILL");
          await new Promise((resolve) => {
            const t = setTimeout(resolve, 1000);
            proc.once("exit", () => {
              clearTimeout(t);
              resolve();
            });
          });
        }
      }
      if (ownsPersistDir) {
        try { fs.rmSync(persistDir, { recursive: true, force: true }); } catch {}
      }
    },
  };
}

async function runSuite() {
  // 0. Deterministic SQLite schema migration idempotency safety check
  const migrationChecked = await verifyMigrationsSafety();

  let crudLifecycleChecked = false;
  let deleteVerified = false;
  let hmacTripleProbeChecked = false;
  let concurrencyBurstChecked = false;
  let restartPersistenceChecked = false;
  let assetsChecked = false;
  let uiSmokeChecked = false;

  // 1. Fail-closed production default check (BLOODWORKER_DEV_MODE="false")
  const prod = await bootWorker(false);
  try {
    const benchRes = await fetch(\`\${prod.baseUrl}/_bench/router\`);
    await benchRes.text();
    assert.equal(benchRes.status, 404, "prod mode must return 404 on /_bench/router");
    const testRes = await fetch(\`\${prod.baseUrl}/v1/shards/acme/_test/clock\`, { method: "POST" });
    await testRes.text();
    assert.equal(testRes.status, 404, "prod mode must return 404 on /_test/*");
    const docsRes = await fetch(\`\${prod.baseUrl}/docs\`);
    assert.equal(docsRes.status, 200, "/docs must serve 200");
    const docsHtml = await docsRes.text();
    assert.ok(docsHtml.includes("AI-Native Edge Playground"), "/docs must render shared interactive playground");
  } finally {
    await prod.close();
  }

  // 2. Full dev-mode route, CRUD lifecycle, HMAC triple-probe, concurrency burst, assets/UI & cold-DO restart persistence
  const devPersistDir = fs.mkdtempSync(path.join(os.tmpdir(), \`bloodworker-e2e-persist-\${SERVICE_NAME}-\`));
  try {
    let persistenceProbe = null;
    const dev = await bootWorker(true, devPersistDir);
    try {
      const oaRes = await fetch(\`\${dev.baseUrl}/openapi.json\`);
      assert.equal(oaRes.status, 200);
      const oa = await oaRes.json();
      assert.ok(oa.components?.securitySchemes?.BearerAuth, "OpenAPI must declare BearerAuth securityScheme");

      const llmsRes = await fetch(\`\${dev.baseUrl}/llms.txt\`);
      assert.equal(llmsRes.status, 200);
      const llmsTxt = await llmsRes.text();

      const mcpRes = await fetch(\`\${dev.baseUrl}/mcp\`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: \`Bearer \${DEV_KEYS.admin}\` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(mcpRes.status, 200);
      const mcpJson = await mcpRes.json();
      assert.ok(Array.isArray(mcpJson.result?.tools) && mcpJson.result.tools.length >= ROUTES.length);

      // Static assets + optional Playwright headless UI smoke check
      const uiRes = await verifyAssetsAndUi(dev.baseUrl);
      assetsChecked = uiRes.assetsChecked;
      uiSmokeChecked = uiRes.uiSmokeChecked;

      // Verify every route advertised in OpenAPI routes non-404 (not ROUTE_NOT_FOUND)
      for (const [pat, methodsObj] of Object.entries(oa.paths || {})) {
        for (const m of Object.keys(methodsObj)) {
          const method = m.toUpperCase();
          const matchedRoute = ROUTES.find((rr) => rr.method === method && rr.pattern === pat) || null;
          const urlPath = materializePath(pat, methodsObj[m]?.["x-bloodworker-shard"] || null, matchedRoute);
          if (pat.endsWith("/ws")) continue; // WebSocket upgrade endpoint
          if (pat.startsWith("/_mutations/")) continue; // requires valid encoded shard_id
          const hdrs = { Authorization: \`Bearer \${DEV_KEYS.admin}\` };
          let body;
          if (method !== "GET" && method !== "HEAD" && method !== "DELETE") {
            hdrs["Content-Type"] = "application/json";
            body = "{}";
          }
          const r = await fetch(\`\${dev.baseUrl}\${urlPath}\`, { method, headers: hdrs, body });
          const txt = await r.text();
          let parsed = null;
          try { parsed = JSON.parse(txt); } catch {}
          assert.notEqual(
            parsed?.code,
            "ROUTE_NOT_FOUND",
            \`Advertised OpenAPI route \${method} \${pat} (\${urlPath}) returned ROUTE_NOT_FOUND\`
          );
          assert.ok(llmsTxt.includes(pat), \`/llms.txt must advertise \${pat}\`);
        }
      }

      // Exercise declared user routes in lifecycle order (collection POST -> GET -> item GET -> PATCH/PUT -> DELETE)
      const orderedRoutes = [...ROUTES].sort((a, b) => routePhase(a) - routePhase(b));
      const seededIdsByBasePath = new Map();
      const seededPostRecords = [];
      const deletedBaseIds = new Set();
      let persistentSeed = null;

      for (const r of orderedRoutes) {
        const trailing = splitTrailingParam(r.pattern);
        const trailingBasePath = trailing ? materializePath(trailing.basePattern, r.shardParam, r) : null;
        let p = materializePath(r.pattern, r.shardParam, r);
        let usedSeededId = null;
        if (
          trailing &&
          (r.method === "GET" || r.method === "PATCH" || r.method === "PUT" || r.method === "DELETE") &&
          seededIdsByBasePath.has(trailingBasePath)
        ) {
          usedSeededId = seededIdsByBasePath.get(trailingBasePath);
          p = \`\${trailingBasePath === "/" ? "" : trailingBasePath}/\${encodeURIComponent(usedSeededId)}\`;
        }

        const exBody = r.exampleJson || "{}";
        const hasBody = r.method !== "GET" && r.method !== "HEAD";
        const hmacHdrName = r.hmacHeader || "X-Webhook-Signature";

        // HMAC Probe 1: missing and invalid HMAC signatures must fail closed with 401
        if (r.verifyHmac) {
          const missingSig = await fetch(\`\${dev.baseUrl}\${p}\`, {
            method: r.method,
            headers: {
              Authorization: \`Bearer \${DEV_KEYS.admin}\`,
              ...(hasBody ? { "Content-Type": "application/json" } : {}),
            },
            ...(hasBody ? { body: exBody } : {}),
          });
          await missingSig.text();
          assert.equal(missingSig.status, 401, \`\${r.id} must reject missing HMAC with 401\`);

          const badSig = await fetch(\`\${dev.baseUrl}\${p}\`, {
            method: r.method,
            headers: {
              Authorization: \`Bearer \${DEV_KEYS.admin}\`,
              ...(hasBody ? { "Content-Type": "application/json" } : {}),
              [hmacHdrName]: "sha256=deadbeef",
            },
            ...(hasBody ? { body: exBody } : {}),
          });
          await badSig.text();
          assert.equal(badSig.status, 401, \`\${r.id} must reject invalid HMAC with 401\`);
        }

        // Tier enforcement + HMAC Probe 2 (valid HMAC + ReadOnly Bearer -> 403 on mutating routes)
        if (r.tier === "requires_approval") {
          const noAp = await fetch(\`\${dev.baseUrl}\${p}\`, {
            method: r.method,
            headers: {
              Authorization: \`Bearer \${DEV_KEYS.admin}\`,
              ...(hasBody ? { "Content-Type": "application/json" } : {}),
              ...(r.verifyHmac ? { [hmacHdrName]: signWebhook(exBody, r.verifyHmac) } : {}),
            },
            ...(hasBody ? { body: exBody } : {}),
          });
          await noAp.text();
          assert.equal(noAp.status, 403, \`\${r.id} requires_approval must fail closed without X-Approval-Token\`);
        } else if (r.tier === "mutating") {
          const roRes = await fetch(\`\${dev.baseUrl}\${p}\`, {
            method: r.method,
            headers: {
              Authorization: \`Bearer \${DEV_KEYS.read}\`,
              ...(hasBody ? { "Content-Type": "application/json" } : {}),
              ...(r.verifyHmac ? { [hmacHdrName]: signWebhook(exBody, r.verifyHmac) } : {}),
            },
            ...(hasBody ? { body: exBody } : {}),
          });
          await roRes.text();
          assert.equal(roRes.status, 403, \`\${r.id} mutating must reject ReadOnly with 403\`);
        }

        // Self-healing 422 validation check
        if (r.validates.length > 0 && hasBody && !r.mutation) {
          const badRes = await fetch(\`\${dev.baseUrl}\${p}?dry_run=true\`, {
            method: r.method,
            headers: {
              Authorization: \`Bearer \${DEV_KEYS.admin}\`,
              "Content-Type": "application/json",
              ...(r.verifyHmac ? { [hmacHdrName]: signWebhook("{}", r.verifyHmac) } : {}),
            },
            body: "{}",
          });
          if (r.validates.some((v) => !v.optional)) {
            assert.equal(badRes.status, 422, \`\${r.id} must return 422 on missing required fields\`);
            const errJson = await badRes.json();
            assert.ok(errJson.repair_patch, \`\${r.id} 422 must include repair_patch\`);
          } else {
            await badRes.text();
          }
        }

        // Live call with full auth + example (using real seeded ID for CRUD item routes)
        const idemKey = r.idempotent && hasBody && !r.mutation ? \`e2e_idem_\${r.id}_1\` : null;
        const liveHdrs = buildAdminHeaders(r, p, exBody, idemKey);
        if (r.mutation && r.mutation.kind === "transfer" && hasBody) {
          try {
            const exObj = JSON.parse(exBody);
            if (typeof exObj?.from_account === "string" && exObj.from_account) {
              let creditPath = \`/v1/tenants/acme/accounts/\${encodeURIComponent(exObj.from_account)}/credit\`;
              if (CREDIT_ROUTE) {
                const effShard = CREDIT_ROUTE.shardParam || SHARD_KEY;
                creditPath = CREDIT_ROUTE.pattern.replace(/\\{([^}]+)\\}/g, (_, name) => {
                  if (name === "org_id" || name === "tenant_id" || name === "ns" || (effShard && name === effShard)) {
                    return "acme";
                  }
                  return encodeURIComponent(exObj.from_account);
                });
              }
              const credRes = await fetch(\`\${dev.baseUrl}\${creditPath}\`, {
                method: "POST",
                headers: { Authorization: \`Bearer \${DEV_KEYS.admin}\`, "Content-Type": "application/json" },
                body: JSON.stringify({ amount_cents: 100_000_000 }),
              });
              await credRes.text();
            }
          } catch {}
        }

        const liveUrl = r.mutation ? \`\${dev.baseUrl}\${p}?dry_run=true\` : \`\${dev.baseUrl}\${p}\`;
        const liveRes = await fetch(liveUrl, {
          method: r.method,
          headers: liveHdrs,
          ...(hasBody ? { body: exBody } : {}),
        });
        const liveText = await liveRes.text();
        let liveData = null;
        try { liveData = JSON.parse(liveText); } catch {}
        assert.notEqual(
          liveData?.code,
          "ROUTE_NOT_FOUND",
          \`\${r.id} live call on \${p} returned ROUTE_NOT_FOUND\`
        );
        assert.ok(
          liveRes.status < 500,
          \`\${r.id} live call on \${p} returned 5xx status \${liveRes.status}: \${liveText.slice(0, 200)}\`
        );

        const isUnseededParam = r.hasParams && !usedSeededId;
        const isStatefulMutating = (r.hasNeeds && r.tier !== "read_only") || Boolean(r.mutation);
        const isEmptyBodyProbe = hasBody && !r.exampleJson;
        const strictContractEnforced = !r.mutation && (PROFILE === "verified" || r.returns.length > 0);
        if (strictContractEnforced) {
          if (isEmptyBodyProbe && liveRes.status === 422) {
            // Unprovided @bloodworker.example on POST/PUT/PATCH hit framework @bloodworker.validate 422 before handler execution
          } else {
            const verdict = validateResponseContract(
              r,
              liveRes.status,
              liveRes.headers.get("content-type") || "",
              liveText
            );
            assert.equal(
              verdict.ok,
              true,
              \`\${r.id} response violated @bloodworker.returns contract (status=\${liveRes.status}): \${JSON.stringify(verdict.issues)} body=\${liveText.slice(0, 200)}\`
            );
          }
          if (usedSeededId && liveRes.status >= 200 && liveRes.status < 300) {
            crudLifecycleChecked = true;
          }
        } else if (usedSeededId) {
          assert.ok(
            liveRes.status >= 200 && liveRes.status < 300,
            \`\${r.id} live call on seeded path \${p} expected 2xx, got \${liveRes.status}: \${liveText.slice(0, 200)}\`
          );
          crudLifecycleChecked = true;
        } else if (isEmptyBodyProbe) {
          assert.ok(
            (liveRes.status >= 200 && liveRes.status < 300) ||
              liveRes.status === 400 ||
              liveRes.status === 404 ||
              liveRes.status === 409 ||
              liveRes.status === 422,
            \`\${r.id} live call on \${p} returned unexpected status \${liveRes.status}: \${liveText.slice(0, 200)}\`
          );
        } else if (isUnseededParam || isStatefulMutating) {
          assert.ok(
            (liveRes.status >= 200 && liveRes.status < 300) || liveRes.status === 404 || liveRes.status === 409,
            \`\${r.id} live call on \${p} returned unexpected status \${liveRes.status}: \${liveText.slice(0, 200)}\`
          );
        } else {
          assert.ok(
            liveRes.status >= 200 && liveRes.status < 300,
            \`\${r.id} live call on \${p} failed with non-2xx status \${liveRes.status}: \${liveText.slice(0, 200)}\`
          );
        }

        // Capture created entity IDs from POST collection routes and keep a persistent row before any DELETE wipes it
        if (r.method === "GET" && liveRes.status >= 200 && liveRes.status < 300 && liveData) {
          const leaked = findUnredactedSecretFields(liveData);
          if (leaked.length > 0) {
            if (Array.isArray(r.redactFields) && r.redactFields.length > 0) {
              assert.fail(
                \`\${r.id} GET response leaked unredacted secret field(s): \${leaked.join(", ")}\`
              );
            } else {
              console.warn(
                \`[WARN] \${r.id} GET response contains non-empty secret-named field(s) (\${leaked.join(", ")}); consider @bloodworker.redact\`
              );
            }
          }
        }
        // Automatic negative R2 path traversal probe on GET routes declaring cf.R2 with path params
        if (r.method === "GET" && r.hasR2Need && r.hasParams) {
          const travPath = r.pattern.replace(/\\{([^}]+)\\}/g, () => "..%2fsecret");
          const travRes = await fetch(\`\${dev.baseUrl}\${travPath}\`, {
            method: "GET",
            headers: { Authorization: \`Bearer \${DEV_KEYS.admin}\` },
          });
          await travRes.text();
          assert.ok(
            travRes.status === 400 || travRes.status === 403 || travRes.status === 404 || travRes.status === 422,
            \`\${r.id} cf.R2 negative traversal probe on \${travPath} must return 400/403/404/422, got \${travRes.status}\`
          );
        }

        if (r.method === "POST" && !r.mutation && liveRes.status >= 200 && liveRes.status < 300 && liveData) {
          const createdId = extractCreatedId(liveData);
          if (createdId) {
            if (!trailing && !seededIdsByBasePath.has(p)) {
              seededIdsByBasePath.set(p, createdId);
            }
            const rec = { route: r, basePath: p, path: p, body: exBody, idemKey, createdId };
            seededPostRecords.push(rec);

            const hasMatchingDelete = ROUTES.some((dr) => {
              if (dr.method !== "DELETE") return false;
              const dt = splitTrailingParam(dr.pattern);
              return Boolean(dt && materializePath(dt.basePattern, dr.shardParam, dr) === p);
            });
            if (!trailing && !persistentSeed) {
              if (hasMatchingDelete) {
                const persistBody = mutateUniqueIdFields(exBody, r.validates, "persist");
                const persistIdemKey = r.idempotent ? \`e2e_persist_\${r.id}_1\` : null;
                const pHdrs = buildAdminHeaders(r, p, persistBody, persistIdemKey);
                const pRes = await fetch(\`\${dev.baseUrl}\${p}\`, {
                  method: "POST",
                  headers: pHdrs,
                  body: persistBody,
                });
                const pText = await pRes.text();
                let pData = null;
                try { pData = JSON.parse(pText); } catch {}
                if (pRes.status >= 200 && pRes.status < 300) {
                  const persistId = extractCreatedId(pData);
                  if (persistId && persistId !== createdId) {
                    persistentSeed = {
                      route: r,
                      basePath: p,
                      path: p,
                      body: persistBody,
                      idemKey: persistIdemKey,
                      createdId: persistId,
                    };
                  }
                }
              } else {
                persistentSeed = rec;
              }
            }
          }
        }

        // Collection GET route confirming previously seeded entities
        if (r.method === "GET" && !usedSeededId && liveRes.status >= 200 && liveRes.status < 300) {
          if (seededPostRecords.some((rec) => liveText.includes(rec.createdId))) {
            crudLifecycleChecked = true;
          }
        }

        // Post-DELETE probe: matching GET /{real_id} must return 404 or found:false
        if (r.method === "DELETE" && usedSeededId && (liveRes.status === 200 || liveRes.status === 204)) {
          deletedBaseIds.add(\`\${trailingBasePath}:\${usedSeededId}\`);
          const matchingGet = ROUTES.find((gr) => {
            if (gr.method !== "GET" || gr.sse) return false;
            const gt = splitTrailingParam(gr.pattern);
            return Boolean(gt && materializePath(gt.basePattern, gr.shardParam, gr) === trailingBasePath);
          });
          if (matchingGet) {
            const afterDelRes = await fetch(\`\${dev.baseUrl}\${p}\`, {
              headers: { Authorization: \`Bearer \${DEV_KEYS.admin}\` },
            });
            const afterDelText = await afterDelRes.text();
            let afterDelJson = null;
            try { afterDelJson = JSON.parse(afterDelText); } catch {}
            assert.ok(
              afterDelRes.status === 404 || afterDelJson?.found === false,
              \`\${r.id} post-DELETE GET \${p} expected 404 or found:false, got \${afterDelRes.status}: \${afterDelText.slice(0, 200)}\`
            );
            crudLifecycleChecked = true;
            deleteVerified = true;
          }
        }

        // Idempotency replay + 409 conflict on non-mutation idempotent routes
        if (r.idempotent && hasBody && !r.mutation && liveRes.status >= 200 && liveRes.status < 300) {
          const repHdrs = buildAdminHeaders(r, p, exBody, idemKey);
          const rep = await fetch(\`\${dev.baseUrl}\${p}\`, { method: r.method, headers: repHdrs, body: exBody });
          await rep.text();
          assert.equal(rep.headers.get("X-BloodWorker-Idempotency"), "replayed");

          const diffBody = JSON.stringify({ ...JSON.parse(exBody), __conflict_probe: true });
          const confHdrs = buildAdminHeaders(r, p, diffBody, idemKey);
          const conf = await fetch(\`\${dev.baseUrl}\${p}\`, { method: r.method, headers: confHdrs, body: diffBody });
          await conf.text();
          assert.equal(conf.status, 409, \`\${r.id} must return 409 on Idempotency-Key payload conflict\`);
        }

        // HMAC Probe 3: valid HMAC-only (NO Authorization header!) when auth !== "required" and !mutation
        if (r.verifyHmac && !r.mutation) {
          const hmacOnlyBody = hasBody ? mutateUniqueIdFields(exBody, r.validates, "hmac") : "";
          const hmacOnlyHdrs = {
            ...(hasBody ? { "Content-Type": "application/json" } : {}),
            [hmacHdrName]: signWebhook(hmacOnlyBody, r.verifyHmac),
          };
          const hmacOnlyRes = await fetch(\`\${dev.baseUrl}\${p}\`, {
            method: r.method,
            headers: hmacOnlyHdrs,
            ...(hasBody ? { body: hmacOnlyBody } : {}),
          });
          const hmacOnlyText = await hmacOnlyRes.text();
          if (r.auth === "required") {
            assert.equal(
              hmacOnlyRes.status,
              401,
              \`\${r.id} with auth="required" must reject HMAC-only without Authorization (got \${hmacOnlyRes.status})\`
            );
            hmacTripleProbeChecked = true;
          } else if (r.tier !== "requires_approval") {
            assert.ok(
              (hmacOnlyRes.status >= 200 && hmacOnlyRes.status < 300) || hmacOnlyRes.status === 409,
              \`\${r.id} valid HMAC-only (no Authorization) expected 2xx or 409, got \${hmacOnlyRes.status}: \${hmacOnlyText.slice(0, 200)}\`
            );
            hmacTripleProbeChecked = true;
          }
        }
      }

      if (FEATURES.needsState) {
        const putR = await fetch(\`\${dev.baseUrl}/v1/state/acme/kv/e2e_k\`, {
          method: "PUT",
          headers: { Authorization: \`Bearer \${DEV_KEYS.admin}\`, "Content-Type": "application/json" },
          body: JSON.stringify({ value: { ok: true }, ex_ms: 30000 }),
        });
        await putR.text();
        assert.equal(putR.status, 200);
        const getR = await fetch(\`\${dev.baseUrl}/v1/state/acme/kv/e2e_k\`, {
          headers: { Authorization: \`Bearer \${DEV_KEYS.admin}\` },
        });
        assert.equal(getR.status, 200);
        const got = await getR.json();
        assert.equal(got.value?.ok, true);
      }

      if (FEATURES.needsPubSub) {
        const pubR = await fetch(\`\${dev.baseUrl}/v1/rooms/lobby/messages\`, {
          method: "POST",
          headers: { Authorization: \`Bearer \${DEV_KEYS.admin}\`, "Content-Type": "application/json" },
          body: JSON.stringify({ topic: "chat", payload: { text: "hello e2e" } }),
        });
        await pubR.text();
        assert.equal(pubR.status, ${PROTOCOL.httpStatus.PUBSUB_PUBLISH_STATUS});
        const sseR = await fetch(\`\${dev.baseUrl}/v1/rooms/lobby/stream\`, {
          headers: { Authorization: \`Bearer \${DEV_KEYS.admin}\`, "Last-Event-ID": "0" },
        });
        assert.equal(sseR.status, 200);
        const sseText = await sseR.text();
        assert.ok(sseText.includes("hello e2e"), "cf.PubSub SSE stream must replay published message");
      }

      // If DELETE wiped the only seeded row (e.g. second pre-delete seed hit a unique constraint), re-seed right before restart
      if (!persistentSeed && seededPostRecords.length > 0) {
        const surviving = seededPostRecords.find((rec) => !deletedBaseIds.has(\`\${rec.basePath}:\${rec.createdId}\`));
        if (surviving) {
          persistentSeed = surviving;
        } else {
          const baseRec = seededPostRecords[0];
          const retryIdemKey = baseRec.route.idempotent ? \`e2e_persist_\${baseRec.route.id}_2\` : null;
          const retryHdrs = buildAdminHeaders(baseRec.route, baseRec.path, baseRec.body, retryIdemKey);
          const retryRes = await fetch(\`\${dev.baseUrl}\${baseRec.path}\`, {
            method: "POST",
            headers: retryHdrs,
            body: baseRec.body,
          });
          const retryText = await retryRes.text();
          let retryData = null;
          try { retryData = JSON.parse(retryText); } catch {}
          if (retryRes.status >= 200 && retryRes.status < 300) {
            const retryId = extractCreatedId(retryData);
            if (retryId) {
              persistentSeed = {
                route: baseRec.route,
                basePath: baseRec.basePath,
                path: baseRec.path,
                body: baseRec.body,
                idemKey: retryIdemKey,
                createdId: retryId,
              };
            }
          }
        }
      }

      // Concurrency burst test: 5 parallel GET requests asserting <500 and atomic budget decrements (zero lost updates)
      if (TABLES.length > 0) {
        let burstTarget = null;
        const collectionGet = ROUTES.find(
          (r) => r.method === "GET" && r.pattern !== "/health" && !r.sse && !r.hasCache && !splitTrailingParam(r.pattern)
        );
        if (collectionGet) {
          burstTarget = {
            urlPath: materializePath(collectionGet.pattern, collectionGet.shardParam, collectionGet),
            cost: collectionGet.cost,
            budgeted: collectionGet.cost > 0 && (collectionGet.hasNeeds || collectionGet.auth !== "public"),
          };
        } else if (persistentSeed) {
          const itemGet = ROUTES.find((gr) => {
            if (gr.method !== "GET" || gr.sse) return false;
            const gt = splitTrailingParam(gr.pattern);
            return Boolean(gt && materializePath(gt.basePattern, gr.shardParam, gr) === persistentSeed.basePath);
          });
          if (itemGet) {
            burstTarget = {
              urlPath: \`\${persistentSeed.basePath === "/" ? "" : persistentSeed.basePath}/\${encodeURIComponent(persistentSeed.createdId)}\`,
              cost: itemGet.cost,
              budgeted: itemGet.cost > 0 && !itemGet.hasCache && (itemGet.hasNeeds || itemGet.auth !== "public"),
            };
          }
        }
        if (!burstTarget) {
          const anyNonHealthGet =
            ROUTES.find((r) => r.method === "GET" && r.pattern !== "/health" && !r.sse) ||
            ROUTES.find((r) => r.method === "GET" && r.pattern !== "/health");
          if (anyNonHealthGet) {
            burstTarget = {
              urlPath: materializePath(anyNonHealthGet.pattern, anyNonHealthGet.shardParam, anyNonHealthGet),
              cost: anyNonHealthGet.cost,
              budgeted:
                anyNonHealthGet.cost > 0 &&
                !anyNonHealthGet.hasCache &&
                (anyNonHealthGet.hasNeeds || anyNonHealthGet.auth !== "public"),
            };
          } else if (FEATURES.needsState) {
            burstTarget = { urlPath: "/v1/state/acme/kv/e2e_k", cost: 0, budgeted: false };
          }
        }

        if (burstTarget) {
          const burstUrl = \`\${dev.baseUrl}\${burstTarget.urlPath}\`;
          const burstHdrs = { Authorization: \`Bearer \${DEV_KEYS.admin}\` };
          let beforeRemaining = null;
          if (burstTarget.budgeted) {
            const pre = await fetch(burstUrl, { headers: burstHdrs });
            await pre.text();
            assert.ok(pre.status < 500, \`Pre-burst GET \${burstTarget.urlPath} returned \${pre.status}\`);
            const remHdr = pre.headers.get("X-BloodWorker-Budget-Remaining");
            if (remHdr !== null && /^\\d+$/.test(remHdr)) {
              beforeRemaining = Number.parseInt(remHdr, 10);
            }
          }
          const burstResponses = await Promise.all(
            Array.from({ length: 5 }, async () => {
              const res = await fetch(burstUrl, { headers: burstHdrs });
              await res.text();
              const remHdr = res.headers.get("X-BloodWorker-Budget-Remaining");
              const remaining = remHdr !== null && /^\\d+$/.test(remHdr) ? Number.parseInt(remHdr, 10) : null;
              return { status: res.status, remaining };
            })
          );
          for (const br of burstResponses) {
            assert.ok(br.status < 500, \`Concurrent burst GET \${burstTarget.urlPath} returned \${br.status}\`);
          }
          const remainings = burstResponses.map((br) => br.remaining).filter((v) => v !== null);
          if (
            burstTarget.budgeted &&
            beforeRemaining !== null &&
            beforeRemaining >= 5 * burstTarget.cost
          ) {
            assert.ok(
              burstResponses.every((br) => br.status >= 200 && br.status < 400),
              \`Concurrent burst GET \${burstTarget.urlPath} expected 2xx-3xx on all 5 responses, got \${JSON.stringify(burstResponses.map((br) => br.status))}\`
            );
            assert.equal(
              remainings.length,
              5,
              "Expected X-BloodWorker-Budget-Remaining on all 5 concurrent responses"
            );
            const expectedMin = beforeRemaining - 5 * burstTarget.cost;
            const maxObserved = Math.max(...remainings);
            const minObserved = Math.min(...remainings);
            assert.ok(
              maxObserved <= beforeRemaining - burstTarget.cost,
              \`Concurrent burst budget did not decrement monotonically on \${burstTarget.urlPath} (before=\${beforeRemaining}, max=\${maxObserved}, cost=\${burstTarget.cost})\`
            );
            assert.equal(
              minObserved,
              expectedMin,
              \`Concurrent burst lost budget update on \${burstTarget.urlPath}: before=\${beforeRemaining}, cost=\${burstTarget.cost}, observed=\${JSON.stringify(remainings)}, expectedMin=\${expectedMin}\`
            );
          }
          concurrencyBurstChecked = true;
        }
      }

      // Build verified persistenceProbe before closing dev for cold-DO restart check
      if (TABLES.length > 0 && persistentSeed) {
        const candidateGets = [];
        const seenGetPaths = new Set();
        const addGetCandidate = (urlPath, isSse) => {
          if (!urlPath || seenGetPaths.has(urlPath)) return;
          seenGetPaths.add(urlPath);
          candidateGets.push({ urlPath, isSse });
        };

        for (const gr of ROUTES) {
          if (gr.method !== "GET" || gr.sse) continue;
          const gt = splitTrailingParam(gr.pattern);
          if (gt && materializePath(gt.basePattern, gr.shardParam, gr) === persistentSeed.basePath) {
            const itemPath = \`\${persistentSeed.basePath === "/" ? "" : persistentSeed.basePath}/\${encodeURIComponent(persistentSeed.createdId)}\`;
            addGetCandidate(itemPath, false);
          }
        }
        for (const gr of ROUTES) {
          if (gr.method !== "GET" || gr.sse || splitTrailingParam(gr.pattern)) continue;
          const colPath = materializePath(gr.pattern, gr.shardParam, gr);
          if (colPath === persistentSeed.basePath) addGetCandidate(colPath, false);
        }
        for (const gr of ROUTES) {
          if (gr.method !== "GET" || gr.pattern === "/health" || gr.sse || splitTrailingParam(gr.pattern)) continue;
          addGetCandidate(materializePath(gr.pattern, gr.shardParam, gr), false);
        }
        for (const gr of ROUTES) {
          if (gr.method !== "GET" || gr.pattern === "/health" || !gr.sse) continue;
          addGetCandidate(materializePath(gr.pattern, gr.shardParam, gr), true);
        }

        let verifiedGet = null;
        for (const cand of candidateGets) {
          const probeRes = await fetch(\`\${dev.baseUrl}\${cand.urlPath}\`, {
            headers: {
              Authorization: \`Bearer \${DEV_KEYS.admin}\`,
              ...(cand.isSse ? { "Last-Event-ID": "0" } : {}),
            },
          });
          const probeText = await probeRes.text();
          if (probeRes.status === 200 && probeText.includes(persistentSeed.createdId)) {
            verifiedGet = cand;
            break;
          }
        }

        if (verifiedGet || persistentSeed.idemKey) {
          persistenceProbe = {
            getPath: verifiedGet ? verifiedGet.urlPath : null,
            isSse: verifiedGet ? verifiedGet.isSse : false,
            expectedId: persistentSeed.createdId,
            replay: persistentSeed.idemKey
              ? {
                  route: persistentSeed.route,
                  path: persistentSeed.path,
                  body: persistentSeed.body,
                  idemKey: persistentSeed.idemKey,
                }
              : null,
          };
        }
      }
    } finally {
      await dev.close();
    }

    // 3. Cold DO restart persistence verification on the SAME persistDir
    if (TABLES.length > 0 && persistenceProbe) {
      const devAfter = await bootWorker(true, devPersistDir);
      try {
        if (persistenceProbe.getPath) {
          const afterGet = await fetch(\`\${devAfter.baseUrl}\${persistenceProbe.getPath}\`, {
            headers: {
              Authorization: \`Bearer \${DEV_KEYS.admin}\`,
              ...(persistenceProbe.isSse ? { "Last-Event-ID": "0" } : {}),
            },
          });
          const afterGetText = await afterGet.text();
          assert.equal(
            afterGet.status,
            200,
            \`Post-restart GET \${persistenceProbe.getPath} expected 200, got \${afterGet.status}: \${afterGetText.slice(0, 200)}\`
          );
          assert.ok(
            afterGetText.includes(persistenceProbe.expectedId),
            \`Post-restart GET \${persistenceProbe.getPath} did not contain persisted id '\${persistenceProbe.expectedId}'\`
          );
        }
        if (persistenceProbe.replay) {
          const rp = persistenceProbe.replay;
          const replayHdrs = buildAdminHeaders(rp.route, rp.path, rp.body, rp.idemKey);
          const replayRes = await fetch(\`\${devAfter.baseUrl}\${rp.path}\`, {
            method: rp.route.method,
            headers: replayHdrs,
            body: rp.body,
          });
          await replayRes.text();
          assert.equal(
            replayRes.headers.get("X-BloodWorker-Idempotency"),
            "replayed",
            \`Post-restart Idempotency-Key replay on \${rp.route.id} expected 'replayed', got '\${replayRes.headers.get("X-BloodWorker-Idempotency")}'\`
          );
        }
        if (FEATURES.needsState) {
          const stAfter = await fetch(\`\${devAfter.baseUrl}/v1/state/acme/kv/e2e_k\`, {
            headers: { Authorization: \`Bearer \${DEV_KEYS.admin}\` },
          });
          assert.equal(stAfter.status, 200, "Post-restart cf.State key must survive reboot");
          const stJson = await stAfter.json();
          assert.equal(stJson.value?.ok, true, "Post-restart cf.State value mismatch");
        }
        if (FEATURES.needsPubSub) {
          const sseAfter = await fetch(\`\${devAfter.baseUrl}/v1/rooms/lobby/stream\`, {
            headers: { Authorization: \`Bearer \${DEV_KEYS.admin}\`, "Last-Event-ID": "0" },
          });
          assert.equal(sseAfter.status, 200, "Post-restart cf.PubSub stream must return 200");
          const sseAfterText = await sseAfter.text();
          assert.ok(sseAfterText.includes("hello e2e"), "Post-restart cf.PubSub must replay persisted message");
        }
        restartPersistenceChecked = true;
      } finally {
        await devAfter.close();
      }
    }

    console.log(
      JSON.stringify({
        ok: true,
        e2e: true,
        service: SERVICE_NAME,
        routesChecked: ROUTES.length,
        crudLifecycleChecked,
        deleteVerified,
        hmacTripleProbeChecked,
        concurrencyBurstChecked,
        restartPersistenceChecked,
        migrationChecked,
        assetsChecked,
        uiSmokeChecked,
      })
    );
  } finally {
    fs.rmSync(devPersistDir, { recursive: true, force: true });
  }
}

runSuite().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
}
