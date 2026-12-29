/**
 * Materializes contracts directly from the compiled Blood WASM binary (single source of truth)
 * and generates zero-dependency typed TypeScript and Python SDK clients.
 */

import fs from "node:fs";
import { DRIPPY_VERSION } from "./version.mjs";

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

function tsTypeForRule(rule) {
  if (rule.kind === "str") return "string";
  if (rule.kind === "int") return "number";
  if (rule.kind === "bool") return "boolean";
  if (rule.kind === "array") return "unknown[]";
  if (rule.kind === "enum") return rule.values.map((v) => JSON.stringify(v)).join(" | ");
  return "unknown";
}

function pyTypeForRule(rule) {
  if (rule.kind === "str") return "str";
  if (rule.kind === "int") return "int";
  if (rule.kind === "bool") return "bool";
  if (rule.kind === "array") return "list[Any]";
  if (rule.kind === "enum") return `Literal[${rule.values.map((v) => JSON.stringify(v)).join(", ")}]`;
  return "Any";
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
 * Instantiates the freshly compiled `.drippy/<svc>/drippy.wasm` in Node WebAssembly,
 * verifies every required ABI export and arity against `runtime/protocol.json`,
 * and reads its exact single-source contracts (proving zero host imports!).
 */
export function extractWasmContracts(wasmBytes, requiredFeatureSets = ["base"]) {
  const mod = new WebAssembly.Module(wasmBytes);
  const inst = new WebAssembly.Instance(mod, {});
  const ex = inst.exports;
  verifyWasmExports(ex, requiredFeatureSets);
  if (Array.isArray(requiredFeatureSets) && requiredFeatureSets.includes("base")) {
    if (typeof ex.drippy_mcp_manifest !== "function" || ex.drippy_mcp_manifest.length !== 2) {
      throw new Error(
        `[WASM_ABI_MISMATCH] WASM export 'drippy_mcp_manifest' must be a function with arity 2`
      );
    }
  }
  if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();

  const decoder = new TextDecoder();
  function readExport(fnName, initCap = 16384) {
    let cap = initCap;
    for (let attempt = 0; attempt < 2; attempt++) {
      const allocCap = cap;
      const ptr = ex.blood_alloc(allocCap, 16) >>> 0;
      if (ptr === 0) throw new Error(`blood_alloc(${allocCap}) failed during contract extraction`);
      try {
        const w = ex[fnName](ptr, allocCap);
        if (w >= 0) {
          return decoder.decode(new Uint8Array(ex.memory.buffer, ptr, w));
        }
        const needed = -w;
        if (needed <= allocCap || needed > 4 * 1024 * 1024) {
          throw new Error(`Unexpected WASM export size from ${fnName}: ${needed}`);
        }
        cap = needed + 64;
      } finally {
        ex.blood_free(ptr, allocCap);
      }
    }
    throw new Error(`Retry limit exceeded reading ${fnName}`);
  }

  return {
    openapiJson: readExport("drippy_openapi", 16384),
    llmsTxt: readExport("drippy_llms_txt", 8192),
    agentCardJson: readExport("drippy_agent_card", 4096),
    mcpManifestJson: readExport("drippy_mcp_manifest", 8192),
  };
}

export function generateTypeScriptClient(spec) {
  const clientName = `${toPascal(spec.name)}Client`;
  const interfaces = [];
  const methods = [];

  for (const r of spec.routes) {
    const pascal = toPascal(r.id);
    const camel = safeTsMethod(toCamel(r.id));
    const hasBody = r.validates.length > 0 || r.method === "POST" || r.method === "PUT" || r.method === "PATCH";
    const bodyType = r.validates.length > 0 ? `${pascal}Input` : "Record<string, unknown>";

    if (r.validates.length > 0) {
      const fields = r.validates
        .map((v) => `  ${JSON.stringify(v.field)}${v.optional ? "?" : ""}: ${tsTypeForRule(v)};`)
        .join("\n");
      interfaces.push(`export interface ${pascal}Input {\n${fields}\n}`);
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
      headers: opts.headers,
      body: ${hasBody ? "opts.body" : "undefined"},
    });
  }`);
  }

  return `// Auto-generated typed TypeScript SDK for ${spec.name} (${spec.version})
// Generated by drippy build (v${DRIPPY_VERSION})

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
    const hdrs = new Headers(opts.headers || {});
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

${methods.join("\n\n")}
}
`;
}

export function generatePythonClient(spec) {
  const clientName = `${toPascal(spec.name)}Client`;
  const typedDicts = [];
  const methods = [];

  for (const r of spec.routes) {
    const pascal = toPascal(r.id);
    const fnName = safePyMethod(r.id.replace(/[^a-zA-Z0-9_]/g, "_").toLowerCase());
    const hasBody = r.validates.length > 0 || r.method === "POST" || r.method === "PUT" || r.method === "PATCH";

    if (r.validates.length > 0) {
      const fields = r.validates
        .map((v) => `    ${v.field}: ${pyTypeForRule(v)}`)
        .join("\n");
      typedDicts.push(`class ${pascal}Input(TypedDict, total=False):\n${fields}`);
    }

    const args = ["self"];
    for (const p of r.params) args.push(`${p}: str`);
    if (hasBody) {
      args.push(`body: ${r.validates.length > 0 ? `${pascal}Input` : "dict[str, Any]"}`);
    }
    args.push("query: Optional[dict[str, str]] = None");
    args.push("dry_run: bool = False");
    args.push("headers: Optional[dict[str, str]] = None");

    const pathExpr =
      r.params.length === 0
        ? JSON.stringify(r.pattern)
        : `f"${r.segments.map((s) => (s.kind === "literal" ? `/${s.value.replace(/[{}\\]/g, (c) => c + c)}` : `/{quote(${s.name}, safe='')}`)).join("")}"`;

    methods.push(`    def ${fnName}(${args.join(", ")}) -> tuple[int, str]:
        """${safePyDoc(r.summary)} (${r.method} ${safePyDoc(r.pattern)}, tier=${r.tier}, cost=${r.cost})"""
        return self._request("${r.method}", ${pathExpr}, body=${hasBody ? "body" : "None"}, query=query, dry_run=dry_run, headers=headers)`);
  }

  return `# Auto-generated typed Python SDK for ${spec.name} (${spec.version})
# Generated by drippy build (v${DRIPPY_VERSION})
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
        headers: Optional[dict[str, str]] = None,
    ) -> tuple[int, str]:
        params = dict(query or {})
        if dry_run:
            params["dry_run"] = "true"
        qs = f"?{urlencode(params)}" if params else ""
        url = f"{self.base_url}{req_path}{qs}"
        req_headers: dict[str, str] = dict(headers or {})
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
 * Generates an executable per-service `workerd` E2E test suite (`.drippy/<svc>/generated.e2e.test.mjs`)
 * from the BloodSpec AST. Run via `drippy verify --e2e` or directly with `node`.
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
    shardParam: r.shardParam || null,
    validates: r.validates,
    exampleJson: r.exampleJson,
    returns: r.returns || [],
    mutation: r.mutation || null,
  }));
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
// Generated by drippy build (v${DRIPPY_VERSION}) — run via \`drippy verify --e2e\`
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const WRANGLER_CFG = path.join(DIR, "wrangler.jsonc");
const SERVICE_NAME = ${JSON.stringify(spec.name)};
const SHARD_KEY = ${JSON.stringify(spec.shardKey || null)};
const CREDIT_ROUTE = ${JSON.stringify(creditRouteMeta)};
const ROUTES = ${JSON.stringify(routesMeta, null, 2)};
const FEATURES = ${JSON.stringify(features)};

const DEV_KEYS = {
  read: ${JSON.stringify(PROTOCOL.devKeys.READ_ONLY)},
  standard: ${JSON.stringify(PROTOCOL.devKeys.STANDARD)},
  admin: ${JSON.stringify(PROTOCOL.devKeys.ADMIN)},
};
const DEV_APPROVAL_SECRET = "drippy_local_dev_hmac_secret_do_not_use_in_prod";
const DEV_WEBHOOK_SECRET = "drippy_local_dev_webhook_secret_do_not_use_in_prod";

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
  const sig = crypto.createHmac("sha256", DEV_APPROVAL_SECRET).update(msg).digest("hex");
  return \`v2.\${exp}.\${nonce}.\${sig}\`;
}

function signWebhook(bodyStr) {
  const hex = crypto.createHmac("sha256", DEV_WEBHOOK_SECRET).update(bodyStr).digest("hex");
  return \`sha256=\${hex}\`;
}

function materializePath(pattern, shardParam = null) {
  const effectiveShard = shardParam || SHARD_KEY;
  return pattern.replace(/\\{([^}]+)\\}/g, (_, name) => {
    if (name === "tenant_id" || name === "ns" || (effectiveShard && name === effectiveShard)) {
      return "acme";
    }
    if (name === "room_id") return "lobby";
    return "sample_1";
  });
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

async function bootWorker(devMode) {
  const port = await findFreePort();
  const baseUrl = \`http://127.0.0.1:\${port}\`;
  const logs = [];
  const args = [
    "dev",
    "--local",
    "-c",
    WRANGLER_CFG,
    "--port",
    String(port),
    "--ip",
    "127.0.0.1",
    "--inspector-port",
    "0",
    "--show-interactive-dev-session=false",
  ];
  if (devMode) {
    args.push("--var", "DRIPPY_DEV_MODE:true");
  } else {
    args.push("--var", "DRIPPY_DEV_MODE:false");
  }
  const proc = spawn("wrangler", args, { cwd: DIR, stdio: ["ignore", "pipe", "pipe"] });
  proc.stdout.on("data", (d) => logs.push(d.toString()));
  proc.stderr.on("data", (d) => logs.push(d.toString()));
  await waitForReady(baseUrl, proc, logs);
  return {
    baseUrl,
    async close() {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
      if (proc.exitCode === null) proc.kill("SIGKILL");
    },
  };
}

async function runSuite() {
  // 1. Fail-closed production default check (DRIPPY_DEV_MODE="false")
  const prod = await bootWorker(false);
  try {
    const benchRes = await fetch(\`\${prod.baseUrl}/_bench/router\`);
    assert.equal(benchRes.status, 404, "prod mode must return 404 on /_bench/router");
    const testRes = await fetch(\`\${prod.baseUrl}/v1/shards/acme/_test/clock\`, { method: "POST" });
    assert.equal(testRes.status, 404, "prod mode must return 404 on /_test/*");
    const docsRes = await fetch(\`\${prod.baseUrl}/docs\`);
    assert.equal(docsRes.status, 200, "/docs must serve 200");
    const docsHtml = await docsRes.text();
    assert.ok(docsHtml.includes("AI-Native Edge Playground"), "/docs must render shared interactive playground");
  } finally {
    await prod.close();
  }

  // 2. Full dev-mode route, safety, validation, fabric, and doc-to-runtime parity check
  const dev = await bootWorker(true);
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

    // Verify every route advertised in OpenAPI routes non-404 (not ROUTE_NOT_FOUND)
    for (const [pat, methodsObj] of Object.entries(oa.paths || {})) {
      for (const m of Object.keys(methodsObj)) {
        const method = m.toUpperCase();
        const urlPath = materializePath(pat, methodsObj[m]?.["x-drippy-shard"] || null);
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

    // Exercise declared user routes (examples, 422 healing, authz, HMAC, approval, idempotency, @drippy.returns)
    for (const r of ROUTES) {
      const p = materializePath(r.pattern, r.shardParam);
      const exBody = r.exampleJson || "{}";
      const hasBody = r.method !== "GET" && r.method !== "HEAD";
      const hmacHdrName = r.hmacHeader || "X-Webhook-Signature";

      if (r.verifyHmac) {
        const badSig = await fetch(\`\${dev.baseUrl}\${p}\`, {
          method: r.method,
          headers: {
            Authorization: \`Bearer \${DEV_KEYS.admin}\`,
            "Content-Type": "application/json",
            [hmacHdrName]: "sha256=deadbeef",
          },
          body: exBody,
        });
        assert.equal(badSig.status, 401, \`\${r.id} must reject invalid HMAC with 401\`);
      }

      if (r.tier === "requires_approval") {
        const noAp = await fetch(\`\${dev.baseUrl}\${p}\`, {
          method: r.method,
          headers: {
            Authorization: \`Bearer \${DEV_KEYS.admin}\`,
            ...(hasBody ? { "Content-Type": "application/json" } : {}),
            ...(r.verifyHmac ? { [hmacHdrName]: signWebhook(exBody) } : {}),
          },
          ...(hasBody ? { body: exBody } : {}),
        });
        assert.equal(noAp.status, 403, \`\${r.id} requires_approval must fail closed without X-Approval-Token\`);
      } else if (r.tier === "mutating") {
        const roRes = await fetch(\`\${dev.baseUrl}\${p}\`, {
          method: r.method,
          headers: {
            Authorization: \`Bearer \${DEV_KEYS.read}\`,
            ...(hasBody ? { "Content-Type": "application/json" } : {}),
            ...(r.verifyHmac ? { [hmacHdrName]: signWebhook(exBody) } : {}),
          },
          ...(hasBody ? { body: exBody } : {}),
        });
        assert.equal(roRes.status, 403, \`\${r.id} mutating must reject ReadOnly with 403\`);
      }

      if (r.validates.length > 0 && hasBody && !r.mutation) {
        const badRes = await fetch(\`\${dev.baseUrl}\${p}?dry_run=true\`, {
          method: r.method,
          headers: {
            Authorization: \`Bearer \${DEV_KEYS.admin}\`,
            "Content-Type": "application/json",
            ...(r.verifyHmac ? { [hmacHdrName]: signWebhook("{}") } : {}),
          },
          body: "{}",
        });
        if (r.validates.some((v) => !v.optional)) {
          assert.equal(badRes.status, 422, \`\${r.id} must return 422 on missing required fields\`);
          const errJson = await badRes.json();
          assert.ok(errJson.repair_patch, \`\${r.id} 422 must include repair_patch\`);
        }
      }

      // Live call with full auth + example
      const liveHdrs = { Authorization: \`Bearer \${DEV_KEYS.admin}\` };
      if (hasBody) liveHdrs["Content-Type"] = "application/json";
      if (r.verifyHmac) liveHdrs[hmacHdrName] = signWebhook(exBody);
      if (r.tier === "requires_approval") {
        liveHdrs["X-Approval-Token"] = signApproval("dev_admin", r.method, p, hasBody ? exBody : "");
      }
      if (r.idempotent && hasBody && !r.mutation) {
        liveHdrs["Idempotency-Key"] = \`e2e_idem_\${r.id}_1\`;
      }
      if (r.mutation && r.mutation.kind === "transfer" && hasBody) {
        try {
          const exObj = JSON.parse(exBody);
          if (typeof exObj?.from_account === "string" && exObj.from_account) {
            let creditPath = \`/v1/tenants/acme/accounts/\${encodeURIComponent(exObj.from_account)}/credit\`;
            if (CREDIT_ROUTE) {
              const effShard = CREDIT_ROUTE.shardParam || SHARD_KEY;
              creditPath = CREDIT_ROUTE.pattern.replace(/\\{([^}]+)\\}/g, (_, name) => {
                if (name === "tenant_id" || name === "ns" || (effShard && name === effShard)) {
                  return "acme";
                }
                return encodeURIComponent(exObj.from_account);
              });
            }
            await fetch(\`\${dev.baseUrl}\${creditPath}\`, {
              method: "POST",
              headers: { Authorization: \`Bearer \${DEV_KEYS.admin}\`, "Content-Type": "application/json" },
              body: JSON.stringify({ amount_cents: 100_000_000 }),
            });
          }
        } catch {}
      }
      const liveUrl = r.mutation ? \`\${dev.baseUrl}\${p}?dry_run=true\` : \`\${dev.baseUrl}\${p}\`;
      const liveRes = await fetch(liveUrl, {
        method: r.method,
        headers: liveHdrs,
        ...(hasBody ? { body: exBody } : {}),
      });
      const isParamGetOrDelete = (r.method === "GET" || r.method === "DELETE") && r.pattern.includes("{") && !r.exampleJson;
      if (isParamGetOrDelete) {
        assert.ok(
          (liveRes.status >= 200 && liveRes.status < 300) || liveRes.status === 404,
          \`\${r.id} live lookup returned unexpected status \${liveRes.status}\`
        );
      } else {
        assert.ok(
          liveRes.status >= 200 && liveRes.status < 300,
          \`\${r.id} live call failed with non-2xx status \${liveRes.status}\`
        );
      }
      if (liveRes.status >= 200 && liveRes.status < 300 && !r.sse && r.returns.length > 0) {
        const retSpec = r.returns.find((ret) => ret.status === liveRes.status);
        if (retSpec && retSpec.fields.length > 0) {
          const data = await liveRes.json();
          for (const f of retSpec.fields) {
            if (!f.optional) {
              assert.ok(Object.prototype.hasOwnProperty.call(data, f.field), \`\${r.id} response missing @drippy.returns field '\${f.field}'\`);
            }
          }
        }
      }

      // Idempotency replay + 409 conflict on non-mutation idempotent routes
      if (r.idempotent && hasBody && !r.mutation && liveRes.status >= 200 && liveRes.status < 300) {
        const repHdrs = { ...liveHdrs };
        if (r.tier === "requires_approval") {
          repHdrs["X-Approval-Token"] = signApproval("dev_admin", r.method, p, exBody);
        }
        const rep = await fetch(\`\${dev.baseUrl}\${p}\`, { method: r.method, headers: repHdrs, body: exBody });
        assert.equal(rep.headers.get("X-Drippy-Idempotency"), "replayed");

        const diffBody = JSON.stringify({ ...JSON.parse(exBody), __conflict_probe: true });
        const confHdrs = { ...liveHdrs };
        if (r.verifyHmac) confHdrs[hmacHdrName] = signWebhook(diffBody);
        if (r.tier === "requires_approval") {
          confHdrs["X-Approval-Token"] = signApproval("dev_admin", r.method, p, diffBody);
        }
        const conf = await fetch(\`\${dev.baseUrl}\${p}\`, { method: r.method, headers: confHdrs, body: diffBody });
        assert.equal(conf.status, 409, \`\${r.id} must return 409 on Idempotency-Key payload conflict\`);
      }
    }

    if (FEATURES.needsState) {
      const putR = await fetch(\`\${dev.baseUrl}/v1/state/acme/kv/e2e_k\`, {
        method: "PUT",
        headers: { Authorization: \`Bearer \${DEV_KEYS.admin}\`, "Content-Type": "application/json" },
        body: JSON.stringify({ value: { ok: true }, ex_ms: 30000 }),
      });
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
      assert.equal(pubR.status, ${PROTOCOL.httpStatus.PUBSUB_PUBLISH_STATUS});
      const sseR = await fetch(\`\${dev.baseUrl}/v1/rooms/lobby/stream\`, {
        headers: { Authorization: \`Bearer \${DEV_KEYS.admin}\`, "Last-Event-ID": "0" },
      });
      assert.equal(sseR.status, 200);
      const sseText = await sseR.text();
      assert.ok(sseText.includes("hello e2e"), "cf.PubSub SSE stream must replay published message");
    }

    console.log(JSON.stringify({ ok: true, e2e: true, service: SERVICE_NAME, routesChecked: ROUTES.length }));
  } finally {
    await dev.close();
  }
}

runSuite().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
}
