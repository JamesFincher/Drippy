/**
 * Materializes contracts directly from the compiled Blood WASM binary (single source of truth)
 * and generates zero-dependency typed TypeScript and Python SDK clients.
 */

import { DRIPPY_VERSION } from "./version.mjs";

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
 * Instantiates the freshly compiled `.drippy/<svc>/drippy.wasm` in Node WebAssembly
 * and reads its exact single-source contracts (proving zero host imports!).
 */
export function extractWasmContracts(wasmBytes) {
  const mod = new WebAssembly.Module(wasmBytes);
  const inst = new WebAssembly.Instance(mod, {});
  const ex = inst.exports;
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
    opts: { query?: Record<string, string>; dryRun?: boolean; headers?: Record<string, string>; body?: unknown }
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
    let bodyStr: string | undefined;
    if (opts.body !== undefined) {
      if (!hdrs.has("Content-Type")) hdrs.set("Content-Type", "application/json");
      bodyStr = JSON.stringify(opts.body);
    }
    return fetch(url.toString(), { method, headers: hdrs, body: bodyStr });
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
