/**
 * Generates a complete, self-contained, lint-clean Blood 0.0.25 package inside
 * `.drippy/<service>/blood-pkg/` from a parsed BloodSpec AST:
 *   - package.blood
 *   - drippy_runtime.blood    (SDK: DrippyCtx, DrippyResp, extractors, JSON escaper, guards)
 *   - generated_engine.blood  (O(1) prefix router, @drippy.validate, OpenAPI/llms/MCP, WASM ABI)
 *   - generated_tests.blood   (@budget zero-alloc trap, verify.property, pkg/verify + verify.breaks, main())
 */

const METHOD_CODES = {
  GET: 0,
  POST: 1,
  PATCH: 2,
  DELETE: 3,
  OPTIONS: 4,
  PUT: 5,
};

const TIER_CODES = {
  read_only: 0,
  mutating: 1,
  requires_approval: 2,
};

export function escapeBloodStr(str) {
  let out = "";
  for (let i = 0; i < str.length; i++) {
    const c = str[i];
    if (c === "\\") out += "\\\\";
    else if (c === '"') out += '\\"';
    else if (c === "$") out += "$$";
    else if (c === "\n") out += "\\n";
    else if (c === "\r") out += "\\r";
    else if (c === "\t") out += "\\t";
    else out += c;
  }
  return out;
}

export function generatePackageLockBlood() {
  return `Lock {
  deps: [
    LockedDep {
      name: "verify"
      url: "https://github.com/anomalyco/blood.git"
      version: "0.1.0"
      ref: "refs/tags/v0.0.25"
      commit: "427981f4d5a53da52eaa1f70b75170bd23c2de46"
      hash: "blake3:aba798d9b2015ce8b0b00bd7c4b261c4eb4dce4e5ebe5681493b44d6226e4b0a"
      path: "pkg/verify"
      test_only: true
    }
  ]
}
`;
}

export function generatePackageBlood(spec) {
  const pkgName = spec.namespace.split(".")[0];
  return `Package {
    name: "${escapeBloodStr(pkgName)}"
    version: "${escapeBloodStr(spec.version)}"
    entry: "${escapeBloodStr(spec.namespace)}.main"
    test_deps: [Dep { name: "verify", source: .Blood }]
    ffi: Ffi {
        symbols: [
            "drippy_exec",
            "drippy_route_meta",
            "drippy_openapi",
            "drippy_llms_txt",
            "drippy_agent_card",
            "drippy_mcp_manifest",
            "drippy_route_match_bench",
            "drippy_bench_router_batch"
        ]
    }
}
`;
}

export function generateRuntimeBlood(spec) {
  return `namespace ${spec.namespace}

// ---------------------------------------------------------------------------
// Drippy v0.4.0 Printed Service Blood SDK (Auto-Generated — Do Not Edit)
// ---------------------------------------------------------------------------

@derive(Copy, Eq, Hash, Show)
pub enum DrippyTier {
    ReadOnly
    Mutating
    RequiresApproval
}

@derive(Copy, Eq, Hash, Show)
pub enum DrippyScope {
    ReadOnly
    Standard
    Admin
}

@derive(Copy, Eq, Hash, Show)
pub enum DrippyVerdict {
    AllowLive
    AllowDryRun
    DenyReadOnlyScope
    DenyNeedsAdminApproval
    DenyMissingApprovalToken
    DenyBudgetExhausted
}

@derive(Copy, Eq, Show)
pub struct DrippyGuardInput {
    pub scope: DrippyScope
    pub tier: DrippyTier
    pub dry_run: bool
    pub has_approval_token: bool
    pub budget_cost: u32
    pub remaining_budget: u32
}

@derive(Eq, Show)
pub struct DrippyKv {
    pub key: str
    pub value: str
}

@derive(Eq, Show)
pub struct DrippyCtx {
    pub method: str
    pub path: str
    pub principal: str
    pub scope: DrippyScope
    pub dry_run: bool
    pub approval_verified: bool
    pub webhook_verified: bool
    pub body: str
    pub path_params: Vec<DrippyKv>
    pub query_params: Vec<DrippyKv>
    pub headers: Vec<DrippyKv>
    pub cookies: Vec<DrippyKv>
}

@derive(Eq, Show)
pub struct DrippyResp {
    pub status: u16
    pub content_type_code: u8
    pub body: str
    pub cache_code: u8
    pub self_healing: bool
}

pub fn DrippyCtx.path_param(ctx: DrippyCtx, name: str) -> Option<str> {
    let i: u64 = 0u64
    while i < ctx.path_params.len() {
        if ctx.path_params[i].key == name {
            return .Some(ctx.path_params[i].value.clone())
        }
        i = i + 1u64
    }
    .None
}

pub fn DrippyCtx.query_param(ctx: DrippyCtx, name: str) -> Option<str> {
    let i: u64 = 0u64
    while i < ctx.query_params.len() {
        if ctx.query_params[i].key == name {
            return .Some(ctx.query_params[i].value.clone())
        }
        i = i + 1u64
    }
    .None
}

pub fn DrippyCtx.header(ctx: DrippyCtx, name_lower: str) -> Option<str> {
    let i: u64 = 0u64
    while i < ctx.headers.len() {
        if ctx.headers[i].key == name_lower {
            return .Some(ctx.headers[i].value.clone())
        }
        i = i + 1u64
    }
    .None
}

pub fn DrippyCtx.cookie(ctx: DrippyCtx, name: str) -> Option<str> {
    let i: u64 = 0u64
    while i < ctx.cookies.len() {
        if ctx.cookies[i].key == name {
            return .Some(ctx.cookies[i].value.clone())
        }
        i = i + 1u64
    }
    .None
}

priv fn drippy_json(status: u16, body: str) -> DrippyResp {
    DrippyResp {
        status,
        content_type_code: 0u8,
        body: body.clone(),
        cache_code: 0u8,
        self_healing: false,
    }
}

priv fn drippy_text(status: u16, body: str) -> DrippyResp {
    DrippyResp {
        status,
        content_type_code: 1u8,
        body: body.clone(),
        cache_code: 0u8,
        self_healing: false,
    }
}

priv fn drippy_sse(frames: str) -> DrippyResp {
    DrippyResp {
        status: 200u16,
        content_type_code: 4u8,
        body: frames.clone(),
        cache_code: 3u8,
        self_healing: false,
    }
}

priv fn drippy_html(status: u16, body: str) -> DrippyResp {
    DrippyResp {
        status,
        content_type_code: 5u8,
        body: body.clone(),
        cache_code: 0u8,
        self_healing: false,
    }
}

priv fn drippy_test_ctx(method: str, path: str, body: str) -> DrippyCtx {
    DrippyCtx {
        method: method.clone(),
        path: path.clone(),
        principal: "test_caller",
        scope: .Admin,
        dry_run: false,
        approval_verified: true,
        webhook_verified: true,
        body: body.clone(),
        path_params: Vec.new<DrippyKv>(),
        query_params: Vec.new<DrippyKv>(),
        headers: Vec.new<DrippyKv>(),
        cookies: Vec.new<DrippyKv>(),
    }
}

priv fn drippy_hex_nib(n: u8) -> u8 {
    if n < 10u8 { 48u8 + n } else { 87u8 + n }
}

/// RFC 8259 JSON string escaper covering quotes, backslashes, and all control bytes U+0000..=U+001F.
pub fn drippy_json_escape(s: str) -> str {
    let out = std.bytes.Bytes.with_capacity(s.len() + 8u64)
    let b: [u8] = s
    let i: u64 = 0u64
    while i < b.len() {
        let ch = b[i]
        if ch >= 32u8 && ch != 34u8 && ch != 92u8 {
            out.push_byte(ch)
        } else if ch == 34u8 {
            out.push_str("\\\\\\"")
        } else if ch == 92u8 {
            out.push_str("\\\\\\\\")
        } else if ch == 8u8 {
            out.push_str("\\\\b")
        } else if ch == 12u8 {
            out.push_str("\\\\f")
        } else if ch == 10u8 {
            out.push_str("\\\\n")
        } else if ch == 13u8 {
            out.push_str("\\\\r")
        } else if ch == 9u8 {
            out.push_str("\\\\t")
        } else {
            out.push_str("\\\\u00")
            out.push_byte(drippy_hex_nib(ch / 16u8))
            out.push_byte(drippy_hex_nib(ch % 16u8))
        }
        i = i + 1u64
    }
    std.text.from_utf8_lossy(out.view_of())
}

pub fn drippy_evaluate_guard(g: DrippyGuardInput) -> DrippyVerdict {
    let needed: u32 = if g.dry_run { 1u32 } else { g.budget_cost }
    if g.remaining_budget < needed {
        return .DenyBudgetExhausted
    }
    if g.dry_run {
        return .AllowDryRun
    }
    match g.tier {
        .ReadOnly => .AllowLive
        .Mutating => {
            match g.scope {
                .ReadOnly => .DenyReadOnlyScope
                .Standard | .Admin => .AllowLive
            }
        }
        .RequiresApproval => {
            match g.scope {
                .Admin => {
                    if g.has_approval_token { .AllowLive } else { .DenyMissingApprovalToken }
                }
                .ReadOnly | .Standard => .DenyNeedsAdminApproval
            }
        }
    }
}

/// Dispatch-level dry-run isolation invariant:
/// Mutating and RequiresApproval user handlers are ONLY invoked when verdict == .AllowLive.
/// Dry-run requests on non-read-only routes are intercepted by the Drippy kernel after routing
/// and schema validation, preventing any handler side effects regardless of handler implementation.
pub fn drippy_should_invoke_handler(tier: DrippyTier, verdict: DrippyVerdict) -> bool {
    match tier {
        .ReadOnly => verdict == .AllowLive || verdict == .AllowDryRun
        .Mutating | .RequiresApproval => verdict == .AllowLive
    }
}
`;
}

function buildRouteSchemaJson(route) {
  const props = {};
  const required = [];
  for (const r of route.validates) {
    if (!r.optional) required.push(r.field);
    if (r.kind === "str") {
      props[r.field] = { type: "string", minLength: r.min, maxLength: r.max };
    } else if (r.kind === "int") {
      props[r.field] = { type: "integer", minimum: r.min, maximum: r.max };
    } else if (r.kind === "enum") {
      props[r.field] = { type: "string", enum: r.values };
    } else if (r.kind === "bool") {
      props[r.field] = { type: "boolean" };
    } else if (r.kind === "array") {
      props[r.field] = { type: "array" };
    }
  }
  return { type: "object", required, properties: props };
}

function buildOpenApiObject(spec) {
  const paths = {};
  for (const r of spec.routes) {
    if (!paths[r.pattern]) paths[r.pattern] = {};
    const op = {
      operationId: r.id,
      summary: r.summary,
      description: r.description,
      "x-drippy-safety-tier": r.tier,
      "x-drippy-idempotent": r.idempotent,
      "x-drippy-budget-cost": r.cost,
      "x-drippy-sse": r.sse,
      ...(r.verifyHmac ? { "x-drippy-verify-hmac": r.verifyHmac } : {}),
      ...(r.shardParam ? { "x-drippy-shard": r.shardParam } : {}),
      ...(r.mutation ? { "x-drippy-mutation": r.mutation } : {}),
      responses: {
        "200": { description: r.sse ? "Server-Sent Events stream" : "Success" },
        "422": { description: "Self-healing validation error with repair_patch" },
      },
    };
    const params = [];
    for (const p of r.params) {
      params.push({ name: p, in: "path", required: true, schema: { type: "string" } });
    }
    for (const ex of r.extracts) {
      if (ex.kind === "path") continue;
      params.push({
        name: ex.name,
        in: ex.kind,
        required: false,
        schema: { type: "string" },
      });
    }
    if (params.length > 0) op.parameters = params;
    if (r.validates.length > 0 || r.method === "POST" || r.method === "PUT" || r.method === "PATCH") {
      const media = { schema: buildRouteSchemaJson(r) };
      if (r.exampleJson) {
        media.example = JSON.parse(r.exampleJson);
      }
      op.requestBody = {
        required: r.validates.some((v) => !v.optional),
        content: { "application/json": media },
      };
    }
    paths[r.pattern][r.method.toLowerCase()] = op;
  }

  return {
    openapi: "3.1.0",
    info: {
      title: `${spec.name} — Drippy Blood WASM Microservice`,
      version: spec.version,
      description: spec.description,
    },
    "x-drippy": {
      engine: "blood-wasm",
      blood_version: "0.0.25",
      drippy_version: "0.4.0",
      mcp_endpoint: "/mcp",
      llms_txt: "/llms.txt",
      agent_card: "/.well-known/agent.json",
      middlewares: spec.middlewares,
      assets: spec.assets,
    },
    paths,
  };
}

function buildLlmsTxt(spec) {
  const lines = [
    `# ${spec.name} (${spec.version}) — Drippy Blood WASM Microservice`,
    "",
    `> ${spec.description}`,
    "> Discovery: GET /openapi.json | GET /.well-known/agent.json | POST /mcp | GET /docs",
    "",
    "## AI-Native Headers & Query Params",
    "- `Authorization`: `Bearer <token>` (derives server-verified principal & scope: `read_only` | `standard` | `admin`)",
    "- `X-Approval-Token`: HMAC-SHA256 signature bound to `(principal, method, path, payload_sha256)` for `requires_approval` routes",
    "- `?dry_run=true` or `X-Drippy-Dry-Run: 1`: zero-side-effect simulation",
    "",
    "## Routes",
  ];
  for (const r of spec.routes) {
    lines.push(
      `- \`${r.method} ${r.pattern}\` [${r.tier}, cost=${r.cost}${r.sse ? ", sse" : ""}] — ${r.summary}`
    );
  }
  lines.push("");
  return lines.join("\n");
}

function buildAgentCardObject(spec) {
  return {
    name: spec.name,
    version: spec.version,
    runtime: "cloudflare-workers-blood-wasm",
    blood_version: "0.0.25",
    drippy_version: "0.3.0",
    protocols: {
      openapi: "/openapi.json",
      llms_txt: "/llms.txt",
      mcp: { endpoint: "/mcp", transport: "jsonrpc-http", protocol_version: "2025-03-26" },
      docs: "/docs",
    },
    capabilities: {
      self_healing_validation: true,
      typo_healing_routes: true,
      universal_dry_run: true,
      sse_streaming: spec.routes.some((r) => r.sse),
      static_assets: Boolean(spec.assets),
      formal_safety_tiers: ["read_only", "mutating", "requires_approval"],
    },
  };
}

function buildMcpToolsObject(spec) {
  const prefix = spec.name.replace(/[^a-z0-9]/gi, "_");
  const tools = spec.routes.map((r) => {
    const schema = buildRouteSchemaJson(r);
    for (const p of r.params) {
      schema.properties[p] = { type: "string", description: `Path parameter {${p}}` };
      if (!schema.required.includes(p)) schema.required.push(p);
    }
    return {
      name: `${prefix}_${r.id}`,
      description: `${r.summary} (${r.method} ${r.pattern}, tier=${r.tier}, cost=${r.cost})`,
      inputSchema: schema,
    };
  });
  return { tools };
}

/**
 * Generates an O(1) zero-allocation Blood segment matcher expression for a single parsed route.
 */
function emitFastRouteMatchCode(route, idx) {
  if (route.pattern === "/") {
    return `        if raw_len == 1u64 && path[0u64] == 47u8 { return ${idx}i32 }`;
  }
  // Static route -> exact length + bytes_eq_at!
  if (route.params.length === 0) {
    const patLit = escapeBloodStr(route.pattern);
    const patLen = Buffer.byteLength(route.pattern, "utf8");
    return `        if end == ${patLen}u64 && drippy_bytes_eq_at(path, 0u64, "${patLit}") { return ${idx}i32 }`;
  }
  // Parameterized route -> zero-alloc exact segment walker!
  return `        if drippy_match_pattern_zero_alloc("${escapeBloodStr(route.pattern)}", path[0u64..end]) { return ${idx}i32 }`;
}

function generateFastRouterFn(spec) {
  const byMethod = new Map();
  spec.routes.forEach((r, idx) => {
    const mc = METHOD_CODES[r.method];
    if (!byMethod.has(mc)) byMethod.set(mc, []);
    byMethod.get(mc).push({ r, idx });
  });

  const blocks = [];
  for (const [mc, list] of byMethod.entries()) {
    // Group by first byte after '/' for O(1) prefix dispatch
    const byFirstByte = new Map();
    const rootRoutes = [];
    for (const entry of list) {
      if (entry.r.pattern === "/") {
        rootRoutes.push(entry);
      } else {
        const b1 = Buffer.from(entry.r.pattern, "utf8")[1];
        if (!byFirstByte.has(b1)) byFirstByte.set(b1, []);
        byFirstByte.get(b1).push(entry);
      }
    }

    const inner = [];
    for (const { r, idx } of rootRoutes) {
      inner.push(emitFastRouteMatchCode(r, idx));
    }
    if (byFirstByte.size > 0) {
      inner.push(`        if end >= 2u64 {`);
      inner.push(`            let b1 = path[1u64]`);
      for (const [b1, entries] of byFirstByte.entries()) {
        // Static routes MUST precede parameterized routes (FastAPI / Hono precedence: exact > fewer params)
        entries.sort((a, b) => a.r.params.length - b.r.params.length || b.r.segments.length - a.r.segments.length);
        inner.push(`            if b1 == ${b1}u8 {`);
        for (const { r, idx } of entries) {
          inner.push(`        ${emitFastRouteMatchCode(r, idx)}`);
        }
        inner.push(`            }`);
      }
      inner.push(`        }`);
    }

    blocks.push(`    if method_code == ${mc}u8 {\n${inner.join("\n")}\n        return -1i32\n    }`);
  }

  return `/// Auto-generated O(1) prefix-byte zero-allocation router specialized for ${spec.name}.
pub fn match_route_fast_zero_alloc(method_code: u8, path: [u8]) -> i32 {
    let raw_len = path.len()
    if raw_len == 0u64 || path[0u64] != 47u8 {
        return -1i32
    }
    let end = if raw_len > 1u64 && path[raw_len - 1u64] == 47u8 { raw_len - 1u64 } else { raw_len }
${blocks.join("\n")}
    -1i32
}`;
}

function generateRouteValidatorFn(route, idx) {
  if (route.validates.length === 0) return "";

  const ruleChecks = [];
  const allowedList = route.validates.map((r) => `"${escapeBloodStr(r.field)}"`).join(", ");

  for (const r of route.validates) {
    const fLit = escapeBloodStr(r.field);
    if (r.kind === "str") {
      ruleChecks.push(`
    if val.get_view("${fLit}") is .Some(v) {
        if v.as_str() is .Some(s) {
            let trimmed = s.trim()
            if trimmed.len() < ${r.min}u64 || trimmed.len() > ${r.max}u64 {
                drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "string_length", msg: "Expected length ${r.min}..=${r.max}", patch_kv: "\\"${fLit}\\":\\"valid_value\\"" })
            }
        } else {
            drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "type_mismatch", msg: "Expected string", patch_kv: "\\"${fLit}\\":\\"valid_value\\"" })
        }
    }${
      r.optional
        ? ""
        : ` else {
        drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "required", msg: "Missing required string field '${fLit}'", patch_kv: "\\"${fLit}\\":\\"valid_value\\"" })
    }`
    }`);
    } else if (r.kind === "int") {
      ruleChecks.push(`
    if val.get_view("${fLit}") is .Some(v) {
        if v.as_i64() is .Some(n) {
            if n < ${r.min}i64 || n > ${r.max}i64 {
                let clamped: i64 = if n < ${r.min}i64 { ${r.min}i64 } else { ${r.max}i64 }
                drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "refinement_bounds", msg: "Expected integer in ${r.min}..=${r.max}", patch_kv: "\\"${fLit}\\":\${clamped}" })
            }
        } else {
            drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "type_mismatch", msg: "Expected integer in ${r.min}..=${r.max}", patch_kv: "\\"${fLit}\\":${r.min}" })
        }
    }${
      r.optional
        ? ""
        : ` else {
        drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "required", msg: "Missing required integer field '${fLit}'", patch_kv: "\\"${fLit}\\":${r.min}" })
    }`
    }`);
    } else if (r.kind === "enum") {
      const allowedCond = r.values.map((v) => `s == "${escapeBloodStr(v)}"`).join(" || ");
      const allowedText = escapeBloodStr(r.values.join(" | "));
      const firstVal = escapeBloodStr(r.values[0]);
      const enumArr = r.values.map((v) => `"${escapeBloodStr(v)}"`).join(", ");
      ruleChecks.push(`
    if val.get_view("${fLit}") is .Some(v) {
        if v.as_str() is .Some(s) {
            if !(${allowedCond}) {
                let choices: [str; ${r.values.length}] = [${enumArr}]
                let best = drippy_closest_word(s, choices) ?? "${firstVal}"
                drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "enum_mismatch", msg: "Expected one of: ${allowedText}", patch_kv: "\\"${fLit}\\":\\"\${drippy_json_escape(best)}\\"" })
            }
        } else {
            drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "type_mismatch", msg: "Expected string enum (${allowedText})", patch_kv: "\\"${fLit}\\":\\"${firstVal}\\"" })
        }
    }${
      r.optional
        ? ""
        : ` else {
        drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "required", msg: "Missing required enum field '${fLit}'", patch_kv: "\\"${fLit}\\":\\"${firstVal}\\"" })
    }`
    }`);
    } else if (r.kind === "bool") {
      ruleChecks.push(`
    if val.get_view("${fLit}") is .Some(v) {
        if !v.is_bool() {
            drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "type_mismatch", msg: "Expected boolean", patch_kv: "\\"${fLit}\\":true" })
        }
    }${
      r.optional
        ? ""
        : ` else {
        drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "required", msg: "Missing required boolean field '${fLit}'", patch_kv: "\\"${fLit}\\":true" })
    }`
    }`);
    } else if (r.kind === "array") {
      ruleChecks.push(`
    if val.get_view("${fLit}") is .Some(v) {
        if !v.is_array() {
            drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "type_mismatch", msg: "Expected JSON array", patch_kv: "\\"${fLit}\\":[]" })
        }
    }${
      r.optional
        ? ""
        : ` else {
        drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: "${fLit}", code: "required", msg: "Missing required array field '${fLit}'", patch_kv: "\\"${fLit}\\":[]" })
    }`
    }`);
    }
  }

  const exampleEsc = escapeBloodStr(JSON.stringify(route.exampleJson || "{}").slice(1, -1));

  return `
priv fn drippy_validate_route_${idx}(body: str) -> Option<str> {
    let parsed: Result<std.json.Value, std.json.Bad> = try std.json.Value.parse(body)
    match parsed {
        .Err(bad) => {
            let msg = drippy_json_escape(bad.format())
            return .Some("{\\"error\\":\\"Invalid JSON payload\\",\\"code\\":\\"JSON_DECODE_ERROR\\",\\"route\\":\\"${route.method} ${escapeBloodStr(route.pattern)}\\",\\"issues\\":[{\\"field\\":\\"body\\",\\"code\\":\\"invalid_json\\",\\"message\\":\\"\${msg}\\"}],\\"repair_patch\\":\\"${exampleEsc}\\",\\"docs_url\\":\\"/openapi.json\\"}")
        }
        .Ok(val) => {
            if !val.is_object() {
                return .Some("{\\"error\\":\\"Expected JSON object body\\",\\"code\\":\\"VALIDATION_ERROR\\",\\"route\\":\\"${route.method} ${escapeBloodStr(route.pattern)}\\",\\"issues\\":[{\\"field\\":\\"body\\",\\"code\\":\\"type_mismatch\\",\\"message\\":\\"Body must be a JSON object\\"}],\\"repair_patch\\":\\"${exampleEsc}\\",\\"docs_url\\":\\"/openapi.json\\"}")
            }
            let issues = std.bytes.Bytes.with_capacity(256u64)
            let patch = std.bytes.Bytes.with_capacity(128u64)
            let allowed: [str; ${route.validates.length}] = [${allowedList}]
            if val is .Object { keys, .. } {
                let ki: u64 = 0u64
                while ki < keys.len() {
                    let k = keys[ki]
                    if !drippy_str_in(k, allowed) {
                        if drippy_closest_word(k, allowed) is .Some(sugg) {
                            drippy_push_issue(mut issues, mut patch, DrippyIssueSpec { field: k.clone(), code: "unknown_field_typo", msg: "Unknown field '\${k}'; did you mean '\${sugg}'?", patch_kv: "\\"\${drippy_json_escape(sugg)}\\":null" })
                        }
                    }
                    ki = ki + 1u64
                }
            }
${ruleChecks.join("\n")}
            if issues.len() > 0u64 {
                let iss_s = std.text.from_utf8_lossy(issues.view_of())
                let pat_s = drippy_json_escape("{\${std.text.from_utf8_lossy(patch.view_of())}}")
                return .Some("{\\"error\\":\\"Validation failed for ${escapeBloodStr(route.id)}\\",\\"code\\":\\"VALIDATION_ERROR\\",\\"route\\":\\"${route.method} ${escapeBloodStr(route.pattern)}\\",\\"issues\\":[\${iss_s}],\\"repair_patch\\":\\"\${pat_s}\\",\\"valid_example\\":\\"${exampleEsc}\\",\\"docs_url\\":\\"/openapi.json\\"}")
            }
            .None
        }
    }
}`;
}

export function generateEngineBlood(spec) {
  const openapiStr = escapeBloodStr(JSON.stringify(buildOpenApiObject(spec)));
  const llmsStr = escapeBloodStr(buildLlmsTxt(spec));
  const agentCardStr = escapeBloodStr(JSON.stringify(buildAgentCardObject(spec)));
  const mcpToolsStr = escapeBloodStr(JSON.stringify(buildMcpToolsObject(spec)));

  const validators = spec.routes.map((r, idx) => generateRouteValidatorFn(r, idx)).filter(Boolean).join("\n");
  const hmacSecrets = [...new Set(spec.routes.map((r) => r.verifyHmac).filter(Boolean))];
  const routeMetaArms = spec.routes
    .map((r, idx) => {
      const idemBit = r.idempotent ? 1 << 16 : 0;
      const tierBits = (TIER_CODES[r.tier] & 3) << 17;
      const hmacIdx = r.verifyHmac ? hmacSecrets.indexOf(r.verifyHmac) + 1 : 0;
      const packed = idx | idemBit | tierBits | (hmacIdx << 19);
      return `    if idx == ${idx}i32 { return ${packed}i32 }`;
    })
    .join("\n");

  // Dispatch arms for each declared route
  const dispatchArms = spec.routes
    .map((r, idx) => {
      const tierEnum =
        r.tier === "requires_approval"
          ? ".RequiresApproval"
          : r.tier === "mutating"
            ? ".Mutating"
            : ".ReadOnly";
      const tierCode = TIER_CODES[r.tier];
      const idemFlag = r.idempotent ? 8 : 0;
      const hasVal = r.validates.length > 0;
      const hmacCheck = r.verifyHmac
        ? `        if !ctx.webhook_verified {
            return drippy_write_resp(mut out, 401u16, 0u8, 1u8, ${idx}u16, ${tierCode}u8, 1u8, 0u32, "{\\"error\\":\\"Invalid or missing webhook HMAC-SHA256 signature\\",\\"code\\":\\"INVALID_WEBHOOK_SIGNATURE\\",\\"route\\":\\"${r.method} ${escapeBloodStr(r.pattern)}\\",\\"secret_binding\\":\\"${escapeBloodStr(r.verifyHmac)}\\"}")
        }\n`
        : "";
      const extractLine =
        r.params.length > 0
          ? `        drippy_extract_params("${escapeBloodStr(r.pattern)}", path_str, mut ctx.path_params)\n`
          : "";
      const valBlock = hasVal
        ? `        if drippy_validate_route_${idx}(ctx.body) is .Some(err_json) {
            return drippy_write_resp(mut out, 422u16, 0u8, 1u8, ${idx}u16, ${tierCode}u8, 1u8, 1u32, err_json)
        }\n`
        : "";
      const dryRunGate =
        r.tier !== "read_only"
          ? `        if !drippy_should_invoke_handler(${tierEnum}, verdict) {
            return drippy_write_dry_run_preview(mut out, ${idx}u16, ${tierCode}u8, "${escapeBloodStr(r.id)}", "${r.method} ${escapeBloodStr(r.pattern)}", ctx)
        }\n`
          : "";
      const cacheOverride = r.method === "GET" ? "resp.cache_code" : "1u8";
      return `    if route_idx == ${idx}i32 {
${hmacCheck}        let verdict = drippy_evaluate_guard(DrippyGuardInput {
            scope,
            tier: ${tierEnum},
            dry_run,
            has_approval_token: approval_verified,
            budget_cost: ${r.cost}u32,
            remaining_budget,
        })
        if verdict != .AllowLive && verdict != .AllowDryRun {
            return drippy_write_guard_denial(mut out, verdict, "${escapeBloodStr(r.id)}", ${tierCode}u8, ${r.cost}u32, remaining_budget)
        }
${extractLine}${valBlock}${dryRunGate}        let resp = ${r.handlerName}(ctx)
        let rflags: u8 = (if resp.self_healing { 1u8 } else { 0u8 }) | (if dry_run { 2u8 } else { 0u8 }) | (if resp.content_type_code == 4u8 { 4u8 } else { 0u8 }) | ${idemFlag}u8
        let spent: u32 = if dry_run { 1u32 } else { ${r.cost}u32 }
        return drippy_write_resp(mut out, resp.status, resp.content_type_code, rflags, ${idx}u16, ${tierCode}u8, ${cacheOverride}, spent, resp.body)
    }`;
    })
    .join("\n");

  // MCP tool dispatch arms
  const prefix = spec.name.replace(/[^a-z0-9]/gi, "_");
  const mcpToolArms = spec.routes
    .map((r, idx) => {
      const toolName = escapeBloodStr(`${prefix}_${r.id}`);
      const mCode = METHOD_CODES[r.method];
      const patEsc = escapeBloodStr(r.pattern);
      const queryExtracts = r.extracts
        .filter((e) => e.kind === "query")
        .map((e) => {
          const qEsc = escapeBloodStr(e.name);
          return `        if drippy_json_obj_str(args_val, "${qEsc}") is .Some(qv_${e.name.replace(/[^a-zA-Z0-9_]/g, "_")}) {
            inner_q.push(DrippyKv { key: "${qEsc}", value: qv_${e.name.replace(/[^a-zA-Z0-9_]/g, "_")} })
        }`;
        })
        .join("\n");
      const queryMerge = queryExtracts
        ? `        let inner_q = drippy_clone_kvs(outer_q)\n${queryExtracts}\n`
        : `        let inner_q = drippy_clone_kvs(outer_q)\n`;
      if (r.params.length > 0) {
        const paramChecks = r.params
          .map((p) => {
            const pEsc = escapeBloodStr(p);
            return `        let p_${p} = drippy_json_obj_str(args_val, "${pEsc}") ?? ""
        if p_${p}.is_empty() || p_${p} == ".." || p_${p}.contains("/") {
            return DrippyInternalResult { resp: drippy_json(400u16, "{\\"error\\":\\"Invalid or missing path parameter '${pEsc}'\\",\\"code\\":\\"INVALID_PATH_PARAM\\"}"), budget_spent: 1u32, idempotent_ok: false }
        }`;
          })
          .join("\n");
        const parts = r.segments.map((seg) =>
          seg.kind === "literal" ? `/${escapeBloodStr(seg.value)}` : `/\${p_${seg.name}}`
        );
        return `    if tool_name == "${toolName}" {
${paramChecks}
        let sub_path = "${parts.join("")}"
        let pat_b: [u8] = "${patEsc}"
        let sub_b: [u8] = sub_path
        if !drippy_match_pattern_zero_alloc(pat_b, sub_b) {
            return DrippyInternalResult { resp: drippy_json(400u16, "{\\"error\\":\\"Path parameters failed route validation\\",\\"code\\":\\"INVALID_PATH_PARAM\\"}"), budget_spent: 1u32, idempotent_ok: false }
        }
${queryMerge}        return drippy_invoke_route_internal(${idx}i32, ${mCode}u8, scope, call_dry_run, approval_verified, webhook_verified, remaining_budget, principal, sub_path, args_json, move inner_q, drippy_clone_kvs(outer_h), drippy_clone_kvs(outer_c))
    }`;
      }
      return `    if tool_name == "${toolName}" {
${queryMerge}        return drippy_invoke_route_internal(${idx}i32, ${mCode}u8, scope, call_dry_run, approval_verified, webhook_verified, remaining_budget, principal, "${patEsc}", args_json, move inner_q, drippy_clone_kvs(outer_h), drippy_clone_kvs(outer_c))
    }`;
    })
    .join("\n");

  // Route metadata table for 404 typo healing & 405 allowed methods
  const routePatternEntries = spec.routes
    .map((r) => `    ("${r.method}", "${escapeBloodStr(r.pattern)}")`)
    .join(",\n");

  return `namespace ${spec.namespace}

// ---------------------------------------------------------------------------
// Auto-Generated O(1) Zero-Alloc Router, Self-Healing Validator, OpenAPI/MCP & WASM ABI
// ---------------------------------------------------------------------------

@inline(always)
priv fn drippy_bytes_eq_at(buf: [u8], start: u64, lit: [u8]) -> bool {
    let n = lit.len()
    if start + n > buf.len() {
        return false
    }
    let i: u64 = 0u64
    while i < n {
        if buf[start + i] != lit[i] {
            return false
        }
        i = i + 1u64
    }
    true
}

/// Zero-allocation byte-slice segment pattern matcher rejecting '..' traversal and empty segments.
pub fn drippy_match_pattern_zero_alloc(pattern: [u8], path: [u8]) -> bool {
    let p_len = pattern.len()
    let s_len = path.len()
    if p_len == 0u64 || s_len == 0u64 || pattern[0u64] != 47u8 || path[0u64] != 47u8 {
        return false
    }
    let p_end = if p_len > 1u64 && pattern[p_len - 1u64] == 47u8 { p_len - 1u64 } else { p_len }
    let s_end = if s_len > 1u64 && path[s_len - 1u64] == 47u8 { s_len - 1u64 } else { s_len }
    if p_end == 1u64 && s_end == 1u64 {
        return true
    }
    let pi: u64 = 1u64
    let si: u64 = 1u64
    while pi < p_end && si < s_end {
        let p_seg_start = pi
        while pi < p_end && pattern[pi] != 47u8 { pi = pi + 1u64 }
        let p_seg_end = pi
        let s_seg_start = si
        while si < s_end && path[si] != 47u8 { si = si + 1u64 }
        let s_seg_end = si

        let p_seg_len = p_seg_end - p_seg_start
        let s_seg_len = s_seg_end - s_seg_start
        if p_seg_len == 0u64 || s_seg_len == 0u64 {
            return false
        }
        if p_seg_len >= 3u64 && pattern[p_seg_start] == 123u8 && pattern[p_seg_end - 1u64] == 125u8 {
            // Parameter segment: reject ".."
            if s_seg_len == 2u64 && path[s_seg_start] == 46u8 && path[s_seg_start + 1u64] == 46u8 {
                return false
            }
        } else {
            if p_seg_len != s_seg_len {
                return false
            }
            let k: u64 = 0u64
            while k < p_seg_len {
                if pattern[p_seg_start + k] != path[s_seg_start + k] {
                    return false
                }
                k = k + 1u64
            }
        }
        if pi < p_end { pi = pi + 1u64 }
        if si < s_end { si = si + 1u64 }
    }
    pi == p_end && si == s_end
}

${generateFastRouterFn(spec)}

priv fn drippy_extract_params(pattern: str, path: str, mut out: Vec<DrippyKv>) {
    let pb: [u8] = pattern
    let sb: [u8] = path
    let p_end = if pb.len() > 1u64 && pb[pb.len() - 1u64] == 47u8 { pb.len() - 1u64 } else { pb.len() }
    let s_end = if sb.len() > 1u64 && sb[sb.len() - 1u64] == 47u8 { sb.len() - 1u64 } else { sb.len() }
    let pi: u64 = 1u64
    let si: u64 = 1u64
    while pi < p_end && si < s_end {
        let ps = pi
        while pi < p_end && pb[pi] != 47u8 { pi = pi + 1u64 }
        let pe = pi
        let ss = si
        while si < s_end && sb[si] != 47u8 { si = si + 1u64 }
        let se = si
        if pe >= ps + 3u64 && pb[ps] == 123u8 && pb[pe - 1u64] == 125u8 {
            let k = std.text.from_utf8_lossy(pb[(ps + 1u64)..(pe - 1u64)])
            let v = std.text.from_utf8_lossy(sb[ss..se])
            out.push(DrippyKv { key: k, value: v })
        }
        if pi < p_end { pi = pi + 1u64 }
        if si < s_end { si = si + 1u64 }
    }
}

priv fn drippy_str_in(needle: str, hay: [str]) -> bool {
    let i: u64 = 0u64
    while i < hay.len() {
        if hay[i] == needle { return true }
        i = i + 1u64
    }
    false
}

priv fn drippy_closest_word(word: str, choices: [str]) -> Option<str> {
    let best: Option<str> = .None
    let best_dist: u64 = 3u64
    let i: u64 = 0u64
    while i < choices.len() {
        if std.text.damerau_levenshtein(word, choices[i], 2u64) is .Some(d) {
            if d < best_dist {
                best_dist = d
                best = .Some(choices[i].clone())
            }
        }
        i = i + 1u64
    }
    best
}

@derive(Eq, Show)
priv struct DrippyIssueSpec {
    field: str
    code: str
    msg: str
    patch_kv: str
}

priv fn drippy_push_issue(
    mut issues: std.bytes.Bytes,
    mut patch: std.bytes.Bytes,
    spec: DrippyIssueSpec,
) {
    if issues.len() > 0u64 { issues.push_byte(44u8) }
    issues.push_str("{\\"field\\":\\"")
    issues.push_str(drippy_json_escape(spec.field))
    issues.push_str("\\",\\"code\\":\\"")
    issues.push_str(drippy_json_escape(spec.code))
    issues.push_str("\\",\\"message\\":\\"")
    issues.push_str(drippy_json_escape(spec.msg))
    issues.push_str("\\"}")
    if !spec.patch_kv.is_empty() {
        if patch.len() > 0u64 { patch.push_byte(44u8) }
        patch.push_str(spec.patch_kv)
    }
}
${validators}

pub fn build_openapi_json() -> str {
    "${openapiStr}"
}

pub fn build_llms_txt() -> str {
    "${llmsStr}"
}

pub fn build_agent_card_json() -> str {
    "${agentCardStr}"
}

pub fn build_mcp_manifest_json() -> str {
    "${mcpToolsStr}"
}

priv fn drippy_put_u16_le(mut out: [u8], pos: u64, v: u16) {
    out[pos] = (v & 255u16).to_u8()
    out[pos + 1u64] = ((v >> 8u16) & 255u16).to_u8()
}

priv fn drippy_put_u32_le(mut out: [u8], pos: u64, v: u32) {
    out[pos] = (v & 255u32).to_u8()
    out[pos + 1u64] = ((v >> 8u32) & 255u32).to_u8()
    out[pos + 2u64] = ((v >> 16u32) & 255u32).to_u8()
    out[pos + 3u64] = ((v >> 24u32) & 255u32).to_u8()
}

priv fn drippy_get_u16_le(buf: [u8], pos: u64) -> u64 {
    buf[pos].to_u64() | (buf[pos + 1u64].to_u64() << 8u64)
}

priv fn drippy_get_u32_le(buf: [u8], pos: u64) -> u32 {
    buf[pos].to_u32()
        | (buf[pos + 1u64].to_u32() << 8u32)
        | (buf[pos + 2u64].to_u32() << 16u32)
        | (buf[pos + 3u64].to_u32() << 24u32)
}

priv fn drippy_decode_pairs(buf: [u8], mut out: Vec<DrippyKv>) {
    let off: u64 = 0u64
    let n = buf.len()
    while off + 2u64 <= n {
        let klen = drippy_get_u16_le(buf, off)
        off = off + 2u64
        if off + klen + 2u64 > n { break }
        let k = std.text.from_utf8_lossy(buf[off..(off + klen)])
        off = off + klen
        let vlen = drippy_get_u16_le(buf, off)
        off = off + 2u64
        if off + vlen > n { break }
        let v = std.text.from_utf8_lossy(buf[off..(off + vlen)])
        off = off + vlen
        out.push(DrippyKv { key: k, value: v })
    }
}

priv fn drippy_write_str_raw(text: str, mut out: [u8]) -> i32 {
    let src: [u8] = text
    let n = src.len()
    if n > out.len() {
        return 0i32 - n.to_i32()
    }
    let i: u64 = 0u64
    while i < n {
        out[i] = src[i]
        i = i + 1u64
    }
    n.to_i32()
}

priv fn drippy_write_resp(
    mut out: [u8],
    status: u16,
    ct_code: u8,
    flags: u8,
    route_idx: u16,
    tier_code: u8,
    cache_code: u8,
    budget_spent: u32,
    body: str,
) -> i32 {
    let src: [u8] = body
    let blen = src.len()
    let total = 16u64 + blen
    if total > out.len() {
        return 0i32 - total.to_i32()
    }
    drippy_put_u16_le(mut out, 0u64, status)
    out[2u64] = ct_code
    out[3u64] = flags
    drippy_put_u16_le(mut out, 4u64, route_idx)
    out[6u64] = tier_code
    out[7u64] = cache_code
    drippy_put_u32_le(mut out, 8u64, budget_spent)
    drippy_put_u32_le(mut out, 12u64, blen.to_u32())
    let i: u64 = 0u64
    while i < blen {
        out[16u64 + i] = src[i]
        i = i + 1u64
    }
    total.to_i32()
}

priv fn drippy_write_guard_denial(
    mut out: [u8],
    verdict: DrippyVerdict,
    route_id: str,
    tier_code: u8,
    cost: u32,
    remaining: u32,
) -> i32 {
    let status: u16 = if verdict == .DenyBudgetExhausted { 429u16 } else { 403u16 }
    let code = match verdict {
        .DenyReadOnlyScope => "SCOPE_READ_ONLY"
        .DenyNeedsAdminApproval => "APPROVAL_TIER_REQUIRED"
        .DenyMissingApprovalToken => "MISSING_APPROVAL_TOKEN"
        .DenyBudgetExhausted => "AGENT_BUDGET_EXHAUSTED"
        .AllowLive | .AllowDryRun => "OK"
    }
    let body = "{\\"error\\":\\"Capability guard blocked request\\",\\"code\\":\\"\${code}\\",\\"route\\":\\"\${drippy_json_escape(route_id)}\\",\\"budget_cost\\":\${cost},\\"remaining_budget\\":\${remaining},\\"repair_patch\\":\\"{\\\\\\"query\\\\\\":\\\\\\"?dry_run=true\\\\\\"}\\",\\"docs_url\\":\\"/llms.txt\\"}"
    drippy_write_resp(mut out, status, 0u8, 1u8, 65535u16, tier_code, 1u8, 0u32, body)
}

priv fn drippy_method_str(code: u8) -> str {
    if code == 0u8 { return "GET" }
    if code == 1u8 { return "POST" }
    if code == 2u8 { return "PATCH" }
    if code == 3u8 { return "DELETE" }
    if code == 4u8 { return "OPTIONS" }
    if code == 5u8 { return "PUT" }
    "UNKNOWN"
}

priv fn drippy_parse_scope(code: u8) -> DrippyScope {
    if code == 2u8 { return .Admin }
    if code == 1u8 { return .Standard }
    .ReadOnly
}

priv fn drippy_json_obj_str(val: std.json.Value, key: str) -> Option<str> {
    if val.get_view(key) is .Some(v) {
        return v.as_str()
    }
    .None
}

priv struct DrippyInternalResult {
    resp: DrippyResp
    budget_spent: u32
    idempotent_ok: bool
}

priv fn drippy_write_dry_run_preview(
    mut out: [u8],
    route_idx: u16,
    tier_code: u8,
    route_id: str,
    route_label: str,
    ctx: DrippyCtx,
) -> i32 {
    let body = "{\\"dry_run\\":true,\\"would_execute\\":true,\\"handler_invoked\\":false,\\"validated\\":true,\\"route_id\\":\\"\${drippy_json_escape(route_id)}\\",\\"route\\":\\"\${drippy_json_escape(route_label)}\\",\\"principal\\":\\"\${drippy_json_escape(ctx.principal)}\\",\\"body_preview\\":\\"\${drippy_json_escape(ctx.body)}\\"}"
    drippy_write_resp(mut out, 200u16, 0u8, 2u8, route_idx, tier_code, 1u8, 1u32, body)
}

priv fn drippy_clone_kvs(src: Vec<DrippyKv>) -> Vec<DrippyKv> {
    let out: Vec<DrippyKv> = Vec.new<DrippyKv>()
    let i: u64 = 0u64
    while i < src.len() {
        out.push(DrippyKv { key: src[i].key.clone(), value: src[i].value.clone() })
        i = i + 1u64
    }
    out
}

priv fn drippy_invoke_route_internal(
    route_idx: i32,
    method_code: u8,
    scope: DrippyScope,
    dry_run: bool,
    approval_verified: bool,
    webhook_verified: bool,
    remaining_budget: u32,
    principal: str,
    path_str: str,
    body_str: str,
    move query_params: Vec<DrippyKv>,
    move headers: Vec<DrippyKv>,
    move cookies: Vec<DrippyKv>,
) -> DrippyInternalResult {
    let ctx = DrippyCtx {
        method: drippy_method_str(method_code),
        path: path_str.clone(),
        principal: principal.clone(),
        scope,
        dry_run,
        approval_verified,
        webhook_verified,
        body: body_str.clone(),
        path_params: Vec.new<DrippyKv>(),
        query_params,
        headers,
        cookies,
    }
    let scratch: [u8; 32768] = [0u8; 32768]
    let n = drippy_dispatch_matched(route_idx, scope, dry_run, approval_verified, remaining_budget, path_str, mut ctx, mut scratch)
    if n < 16i32 {
        return DrippyInternalResult {
            resp: drippy_json(500u16, "{\\"error\\":\\"Internal MCP dispatch overflow\\"}"),
            budget_spent: 1u32,
            idempotent_ok: false,
        }
    }
    let status = drippy_get_u16_le(scratch, 0u64).to_u16()
    let spent = drippy_get_u32_le(scratch, 8u64)
    let blen = drippy_get_u32_le(scratch, 12u64).to_u64()
    let resp_body = std.text.from_utf8_lossy(scratch[16u64..(16u64 + blen)])
    let idem_ok = status >= 200u16 && status < 300u16 && ((scratch[3u64] & 8u8) != 0u8)
    DrippyInternalResult {
        resp: DrippyResp {
            status,
            content_type_code: scratch[2u64],
            body: resp_body,
            cache_code: 1u8,
            self_healing: (scratch[3u64] & 1u8) != 0u8,
        },
        budget_spent: spent,
        idempotent_ok: idem_ok,
    }
}

priv fn drippy_handle_mcp(
    scope: DrippyScope,
    outer_dry_run: bool,
    approval_verified: bool,
    webhook_verified: bool,
    remaining_budget: u32,
    principal: str,
    body_str: str,
    outer_q: Vec<DrippyKv>,
    outer_h: Vec<DrippyKv>,
    outer_c: Vec<DrippyKv>,
    mut out: [u8],
) -> i32 {
    let parsed: Result<std.json.Value, std.json.Bad> = try std.json.Value.parse(body_str)
    match parsed {
        .Err(bad) => {
            let msg = drippy_json_escape(bad.format())
            let err = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":null,\\"error\\":{\\"code\\":-32700,\\"message\\":\\"Parse error: \${msg}\\"}}"
            return drippy_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 1u32, err)
        }
        .Ok(val) => {
            if !val.is_object() {
                return drippy_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 0u32, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":null,\\"error\\":{\\"code\\":-32600,\\"message\\":\\"Invalid Request\\"}}")
            }
            let ver = drippy_json_obj_str(val, "jsonrpc") ?? ""
            let rpc_method = drippy_json_obj_str(val, "method") ?? ""
            if ver != "2.0" || rpc_method.trim().is_empty() {
                return drippy_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 0u32, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":null,\\"error\\":{\\"code\\":-32600,\\"message\\":\\"Require jsonrpc=2.0 and non-empty method\\"}}")
            }

            let is_notif = val.get_view("id") is .None
            let id_json: str = "null"
            if val.get_view("id") is .Some(idv) {
                if idv.as_str() is .Some(s) {
                    id_json = "\\"\${drippy_json_escape(s)}\\""
                } else if idv.as_i64() is .Some(n) {
                    id_json = "\${n}"
                } else if idv.is_null() {
                    id_json = "null"
                } else {
                    return drippy_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 0u32, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":null,\\"error\\":{\\"code\\":-32600,\\"message\\":\\"Invalid id type\\"}}")
                }
            }

            if is_notif && (rpc_method == "notifications/initialized" || rpc_method == "notifications/cancelled" || rpc_method == "notifications/progress") {
                return drippy_write_resp(mut out, 202u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 0u32, "")
            }

            if rpc_method == "initialize" {
                let b = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"result\\":{\\"protocolVersion\\":\\"2025-03-26\\",\\"serverInfo\\":{\\"name\\":\\"${escapeBloodStr(spec.name)}\\",\\"version\\":\\"${escapeBloodStr(spec.version)}\\"},\\"capabilities\\":{\\"tools\\":{\\"listChanged\\":false},\\"resources\\":{\\"subscribe\\":false}}}}"
                return drippy_write_resp(mut out, 200u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 1u32, b)
            }
            if rpc_method == "tools/list" {
                let b = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"result\\":\${build_mcp_manifest_json()}}"
                return drippy_write_resp(mut out, 200u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 1u32, b)
            }
            if rpc_method == "resources/list" {
                let b = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"result\\":{\\"resources\\":[{\\"uri\\":\\"drippy://openapi\\",\\"name\\":\\"OpenAPI 3.1\\",\\"mimeType\\":\\"application/json\\"},{\\"uri\\":\\"drippy://llms\\",\\"name\\":\\"LLMs Manifest\\",\\"mimeType\\":\\"text/markdown\\"}]}}"
                return drippy_write_resp(mut out, 200u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 1u32, b)
            }
            if rpc_method == "resources/read" {
                let uri: str = ""
                if val.get_view("params") is .Some(pv) {
                    if !pv.is_object() {
                        return drippy_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 0u32, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"error\\":{\\"code\\":-32602,\\"message\\":\\"Invalid params: must be object\\"}}")
                    }
                    if pv.get_view("uri") is .Some(uv) {
                        if uv.as_str() is .Some(s) { uri = s }
                    }
                }
                if uri == "drippy://openapi" {
                    let b = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"result\\":{\\"contents\\":[{\\"uri\\":\\"drippy://openapi\\",\\"mimeType\\":\\"application/json\\",\\"text\\":\\"\${drippy_json_escape(build_openapi_json())}\\"}]}}"
                    return drippy_write_resp(mut out, 200u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 1u32, b)
                }
                if uri == "drippy://llms" {
                    let b = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"result\\":{\\"contents\\":[{\\"uri\\":\\"drippy://llms\\",\\"mimeType\\":\\"text/markdown\\",\\"text\\":\\"\${drippy_json_escape(build_llms_txt())}\\"}]}}"
                    return drippy_write_resp(mut out, 200u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 1u32, b)
                }
                let err = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"error\\":{\\"code\\":-32602,\\"message\\":\\"Unknown resource uri '\${drippy_json_escape(uri)}'; available: drippy://openapi, drippy://llms\\"}}"
                return drippy_write_resp(mut out, 200u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 1u32, err)
            }
            if rpc_method == "tools/call" {
                let tool_name: str = ""
                let args_val: std.json.Value = .Null
                let args_json: str = "{}"
                let inner_dry = false
                if val.get_view("params") is .Some(pv) {
                    if !pv.is_object() {
                        return drippy_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 0u32, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"error\\":{\\"code\\":-32602,\\"message\\":\\"Invalid params: must be object\\"}}")
                    }
                    if pv.get_view("name") is .Some(nv) {
                        if nv.as_str() is .Some(s) { tool_name = s }
                    }
                    if pv.get_view("dry_run") is .Some(dv) {
                        if dv.as_bool() is .Some(b) { inner_dry = b }
                    }
                    if pv.get_view("arguments") is .Some(av) {
                        if !av.is_object() {
                            return drippy_write_resp(mut out, 400u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 0u32, "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"error\\":{\\"code\\":-32602,\\"message\\":\\"Invalid arguments: must be object\\"}}")
                        }
                        args_val = av.to_owned()
                        args_json = av.encode()
                    }
                }
                let call_dry_run = outer_dry_run || inner_dry
                let inner_res = drippy_dispatch_mcp_tool(tool_name, args_val, args_json, scope, call_dry_run, approval_verified, webhook_verified, remaining_budget, principal, outer_q, outer_h, outer_c)
                let inner_resp = inner_res.resp
                let out_flags: u8 = (if call_dry_run { 2u8 } else { 0u8 }) | (if inner_res.idempotent_ok { 8u8 } else { 0u8 })
                if is_notif {
                    return drippy_write_resp(mut out, 202u16, 0u8, out_flags, 65535u16, 0u8, 1u8, inner_res.budget_spent, "")
                }
                let is_err = inner_resp.status >= 400u16
                let wrapped = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"result\\":{\\"isError\\":\${is_err},\\"status\\":\${inner_resp.status},\\"content\\":[{\\"type\\":\\"text\\",\\"text\\":\\"\${drippy_json_escape(inner_resp.body)}\\"}]}}"
                return drippy_write_resp(mut out, 200u16, 0u8, out_flags, 65535u16, 0u8, 1u8, inner_res.budget_spent, wrapped)
            }
            let err = "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":\${id_json},\\"error\\":{\\"code\\":-32601,\\"message\\":\\"Unsupported MCP method '\${drippy_json_escape(rpc_method)}'\\"}}"
            drippy_write_resp(mut out, 200u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 1u32, err)
        }
    }
}

priv fn drippy_dispatch_mcp_tool(
    tool_name: str,
    args_val: std.json.Value,
    args_json: str,
    scope: DrippyScope,
    call_dry_run: bool,
    approval_verified: bool,
    webhook_verified: bool,
    remaining_budget: u32,
    principal: str,
    outer_q: Vec<DrippyKv>,
    outer_h: Vec<DrippyKv>,
    outer_c: Vec<DrippyKv>,
) -> DrippyInternalResult {
${mcpToolArms}
    DrippyInternalResult {
        resp: drippy_json(404u16, "{\\"error\\":\\"Unknown MCP tool '\${drippy_json_escape(tool_name)}'. Call tools/list for exact tool names.\\"}"),
        budget_spent: 1u32,
        idempotent_ok: false,
    }
}

priv fn drippy_dispatch_matched(
    route_idx: i32,
    scope: DrippyScope,
    dry_run: bool,
    approval_verified: bool,
    remaining_budget: u32,
    path_str: str,
    mut ctx: DrippyCtx,
    mut out: [u8],
) -> i32 {
${dispatchArms}
    drippy_write_resp(mut out, 500u16, 0u8, 0u8, 65535u16, 0u8, 1u8, 0u32, "{\\"error\\":\\"Unhandled route index\\"}")
}

priv fn drippy_handle_not_found(method_code: u8, path_str: str, mut out: [u8]) -> i32 {
    let table: [(str, str); ${spec.routes.length}] = [
${routePatternEntries}
    ]
    let pb: [u8] = path_str
    // Check 405 Method Not Allowed first
    let allowed = std.bytes.Bytes.with_capacity(32u64)
    let i: u64 = 0u64
    while i < table.len() {
        let pat_b: [u8] = table[i].1
        if drippy_match_pattern_zero_alloc(pat_b, pb) {
            if allowed.len() > 0u64 { allowed.push_str(", ") }
            allowed.push_str(table[i].0)
        }
        i = i + 1u64
    }
    if allowed.len() > 0u64 {
        let allow_s = std.text.from_utf8_lossy(allowed.view_of())
        let m_s = drippy_method_str(method_code)
        let body = "{\\"error\\":\\"Method not allowed\\",\\"code\\":\\"METHOD_NOT_ALLOWED\\",\\"route\\":\\"\${drippy_json_escape(path_str)}\\",\\"issues\\":[{\\"field\\":\\"method\\",\\"code\\":\\"method_not_allowed\\",\\"message\\":\\"Method \${m_s} not allowed; use \${allow_s}\\"}],\\"repair_patch\\":\\"{\\\\\\"allow\\\\\\":\\\\\\"\${drippy_json_escape(allow_s)}\\\\\\"}\\",\\"docs_url\\":\\"/llms.txt\\"}"
        return drippy_write_resp(mut out, 405u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 1u32, body)
    }

    // Damerau-Levenshtein typo-healing 404
    let best_dist: u64 = 4u64
    let best_method: str = ""
    let best_pat: str = ""
    let j: u64 = 0u64
    while j < table.len() {
        if std.text.damerau_levenshtein(path_str, table[j].1, 3u64) is .Some(d) {
            if d < best_dist {
                best_dist = d
                best_method = table[j].0.clone()
                best_pat = table[j].1.clone()
            }
        }
        j = j + 1u64
    }
    let repair = if !best_pat.is_empty() {
        "{\\\\\\"method\\\\\\":\\\\\\"\${best_method}\\\\\\",\\\\\\"path\\\\\\":\\\\\\"\${drippy_json_escape(best_pat)}\\\\\\"}"
    } else {
        "{\\\\\\"discovery\\\\\\":\\\\\\"GET /llms.txt\\\\\\"}"
    }
    let body = "{\\"error\\":\\"Route not found\\",\\"code\\":\\"ROUTE_NOT_FOUND\\",\\"route\\":\\"\${drippy_json_escape(path_str)}\\",\\"repair_patch\\":\\"\${repair}\\",\\"docs_url\\":\\"/llms.txt\\"}"
    drippy_write_resp(mut out, 404u16, 0u8, 1u8, 65535u16, 0u8, 1u8, 1u32, body)
}

/// Primary Binary Wire ABI entrypoint for the printed service.
@export("drippy_exec")
pub fn drippy_exec(in_buf: [u8], mut out: [u8]) -> i32 {
    if in_buf.len() < 24u64 || out.len() < 32u64 {
        return -1i32
    }
    let method_code = in_buf[0u64]
    let scope = drippy_parse_scope(in_buf[1u64])
    let flags = in_buf[2u64]
    let dry_run = (flags & 1u8) != 0u8
    let approval_verified = (flags & 2u8) != 0u8
    let webhook_verified = (flags & 4u8) != 0u8
    let remaining_budget = drippy_get_u32_le(in_buf, 4u64)

    let path_len = drippy_get_u16_le(in_buf, 8u64)
    let query_len = drippy_get_u16_le(in_buf, 10u64)
    let headers_len = drippy_get_u16_le(in_buf, 12u64)
    let cookies_len = drippy_get_u16_le(in_buf, 14u64)
    let principal_len = drippy_get_u32_le(in_buf, 16u64).to_u64()
    let body_len = drippy_get_u32_le(in_buf, 20u64).to_u64()

    let p_s: u64 = 24u64
    let q_s = p_s + path_len
    let h_s = q_s + query_len
    let c_s = h_s + headers_len
    let pr_s = c_s + cookies_len
    let b_s = pr_s + principal_len
    if b_s + body_len > in_buf.len() {
        return -1i32
    }

    let path_slice = in_buf[p_s..q_s]
    let path_str = std.text.from_utf8_lossy(path_slice)
    let principal = std.text.from_utf8_lossy(in_buf[pr_s..b_s])
    let body_str = std.text.from_utf8_lossy(in_buf[b_s..(b_s + body_len)])

    let q_vec: Vec<DrippyKv> = Vec.new<DrippyKv>()
    if query_len > 0u64 { drippy_decode_pairs(in_buf[q_s..h_s], mut q_vec) }
    let h_vec: Vec<DrippyKv> = Vec.new<DrippyKv>()
    if headers_len > 0u64 { drippy_decode_pairs(in_buf[h_s..c_s], mut h_vec) }
    let c_vec: Vec<DrippyKv> = Vec.new<DrippyKv>()
    if cookies_len > 0u64 { drippy_decode_pairs(in_buf[c_s..pr_s], mut c_vec) }

    // Built-in MCP JSON-RPC 2.0 endpoint (propagates outer query, headers & cookies into tool handlers)
    if method_code == 1u8 && path_slice.len() == 4u64 && drippy_bytes_eq_at(path_slice, 0u64, "/mcp") {
        return drippy_handle_mcp(scope, dry_run, approval_verified, webhook_verified, remaining_budget, principal, body_str, q_vec, h_vec, c_vec, mut out)
    }

    let route_idx = match_route_fast_zero_alloc(method_code, path_slice)
    if route_idx < 0i32 {
        return drippy_handle_not_found(method_code, path_str, mut out)
    }

    let ctx = DrippyCtx {
        method: drippy_method_str(method_code),
        path: path_str.clone(),
        principal,
        scope,
        dry_run,
        approval_verified,
        webhook_verified,
        body: body_str,
        path_params: Vec.new<DrippyKv>(),
        query_params: q_vec,
        headers: h_vec,
        cookies: c_vec,
    }
    drippy_dispatch_matched(route_idx, scope, dry_run, approval_verified, remaining_budget, path_str, mut ctx, mut out)
}

@export("drippy_route_meta")
pub fn drippy_route_meta(method_code: u8, path: [u8]) -> i32 {
    let idx = match_route_fast_zero_alloc(method_code, path)
    if idx < 0i32 {
        return -1i32
    }
${routeMetaArms}
    -1i32
}

@export("drippy_openapi")
pub fn drippy_openapi(mut out: [u8]) -> i32 {
    drippy_write_str_raw(build_openapi_json(), mut out)
}

@export("drippy_llms_txt")
pub fn drippy_llms_txt(mut out: [u8]) -> i32 {
    drippy_write_str_raw(build_llms_txt(), mut out)
}

@export("drippy_agent_card")
pub fn drippy_agent_card(mut out: [u8]) -> i32 {
    drippy_write_str_raw(build_agent_card_json(), mut out)
}

@export("drippy_mcp_manifest")
pub fn drippy_mcp_manifest(mut out: [u8]) -> i32 {
    drippy_write_str_raw(build_mcp_manifest_json(), mut out)
}

@export("drippy_route_match_bench")
pub fn drippy_route_match_bench(method_code: u8, path: [u8]) -> i32 {
    match_route_fast_zero_alloc(method_code, path)
}

@export("drippy_bench_router_batch")
pub fn drippy_bench_router_batch(method_code: u8, path: [u8], iters: u32) -> i32 {
    let acc: i32 = 0i32
    let i: u32 = 0u32
    while i < iters {
        acc = match_route_fast_zero_alloc(method_code, path)
        i = i + 1u32
    }
    acc
}
`;
}

export function generateTestsAndMainBlood(spec) {
  const firstRoute = spec.routes[0];
  const firstMethod = METHOD_CODES[firstRoute.method];
  const samplePath = firstRoute.segments
    .map((s) => (s.kind === "literal" ? `/${s.value}` : "/sample_42"))
    .join("") || "/";
  const sampleEsc = escapeBloodStr(samplePath);

  const routeAssertions = spec.routes
    .map((r, idx) => {
      const m = METHOD_CODES[r.method];
      const sp =
        r.segments
          .map((s) => (s.kind === "literal" ? `/${s.value}` : "/id_123"))
          .join("") || "/";
      return `    assert match_route_fast_zero_alloc(${m}u8, "${escapeBloodStr(sp)}") == ${idx}i32`;
    })
    .join("\n");

  const traversalTests = spec.routes
    .filter((r) => r.params.length > 0)
    .map((r) => {
      const m = METHOD_CODES[r.method];
      const bad = r.segments
        .map((s) => (s.kind === "literal" ? `/${s.value}` : "/.."))
        .join("");
      return `    assert match_route_fast_zero_alloc(${m}u8, "${escapeBloodStr(bad)}") == -1i32`;
    })
    .join("\n");

  return `namespace ${spec.namespace}

// ---------------------------------------------------------------------------
// Auto-Generated Formal Verification Suite (pkg/verify, verify.breaks, @budget)
// ---------------------------------------------------------------------------

@derive(Copy, Eq, Hash)
priv struct PrintedSafetyState {
    scope: DrippyScope
    has_approval: bool
    readonly_mutated: bool
    unapproved_high_priv: bool
    dry_run_mutated: bool
}

@derive(Copy, Eq, Hash)
priv enum PrintedAction {
    ToStandard
    ToAdmin
    GrantApproval
    MutateLive
    MutateDry
    ApproveLive
}

@derive(Copy)
priv struct PrintedSafetyModel {
    enforce_readonly: bool
    enforce_approval: bool
    enforce_dry_run: bool
}

priv fn step_printed_safety(m: PrintedSafetyModel, s: PrintedSafetyState, a: PrintedAction) -> Option<PrintedSafetyState> {
    match a {
        .ToStandard => if s.scope == .Standard { .None } else { .Some(PrintedSafetyState { scope: .Standard, ..s }) }
        .ToAdmin => if s.scope == .Admin { .None } else { .Some(PrintedSafetyState { scope: .Admin, ..s }) }
        .GrantApproval => if s.has_approval { .None } else { .Some(PrintedSafetyState { has_approval: true, ..s }) }
        .MutateDry => {
            let v = drippy_evaluate_guard(DrippyGuardInput { scope: s.scope, tier: .Mutating, dry_run: true, has_approval_token: s.has_approval, budget_cost: 3u32, remaining_budget: 10u32 })
            let invokes_handler = if m.enforce_dry_run { drippy_should_invoke_handler(.Mutating, v) } else { v == .AllowDryRun }
            if invokes_handler {
                return .Some(PrintedSafetyState { dry_run_mutated: true, ..s })
            }
            .None
        }
        .MutateLive => {
            let v = drippy_evaluate_guard(DrippyGuardInput { scope: s.scope, tier: .Mutating, dry_run: false, has_approval_token: s.has_approval, budget_cost: 3u32, remaining_budget: 10u32 })
            let invokes_handler = if m.enforce_readonly { drippy_should_invoke_handler(.Mutating, v) } else { true }
            if !invokes_handler { return .None }
            if s.scope == .ReadOnly {
                return .Some(PrintedSafetyState { readonly_mutated: true, ..s })
            }
            .None
        }
        .ApproveLive => {
            let v = drippy_evaluate_guard(DrippyGuardInput { scope: s.scope, tier: .RequiresApproval, dry_run: false, has_approval_token: s.has_approval, budget_cost: 5u32, remaining_budget: 10u32 })
            let invokes_handler = if m.enforce_approval { drippy_should_invoke_handler(.RequiresApproval, v) } else { s.scope != .ReadOnly }
            if !invokes_handler { return .None }
            if s.scope != .Admin || !s.has_approval {
                return .Some(PrintedSafetyState { unapproved_high_priv: true, ..s })
            }
            .None
        }
    }
}

impl verify.Model<PrintedSafetyState, PrintedAction> for PrintedSafetyModel {
    fn init(_m: Self, mut out: Vec<PrintedSafetyState>) {
        out.push(PrintedSafetyState {
            scope: .ReadOnly,
            has_approval: false,
            readonly_mutated: false,
            unapproved_high_priv: false,
            dry_run_mutated: false,
        })
    }

    fn actions(m: Self, s: PrintedSafetyState, mut out: Vec<PrintedAction>) {
        let all: [PrintedAction; 6] = [.ToStandard, .ToAdmin, .GrantApproval, .MutateLive, .MutateDry, .ApproveLive]
        for act in all {
            if step_printed_safety(m, s, act) is .Some(_) {
                out.push(act)
            }
        }
    }

    fn step(m: Self, s: PrintedSafetyState, a: PrintedAction) -> Option<PrintedSafetyState> {
        step_printed_safety(m, s, a)
    }

    fn check(_m: Self, s: PrintedSafetyState, mut broken: Vec<verify.FailureId>) {
        if s.readonly_mutated {
            broken.push(verify.FailureId.invariant("readonly_isolation", verify.FailureKind.Custom("ReadOnly mutated")))
        }
        if s.unapproved_high_priv {
            broken.push(verify.FailureId.invariant("approval_enforced", verify.FailureKind.Custom("RequiresApproval bypassed")))
        }
        if s.dry_run_mutated {
            broken.push(verify.FailureId.invariant("dry_run_pure", verify.FailureKind.Custom("dry_run mutated")))
        }
    }
}

@budget(max_heap_allocs: 0, max_buffer_copies: 0)
priv fn drippy_generated_router_zero_alloc_trap() -> i32 {
    let acc: i32 = 0i32
    for _i in 0u64..100u64 {
        let r = match_route_fast_zero_alloc(${firstMethod}u8, "${sampleEsc}")
        let miss = match_route_fast_zero_alloc(0u8, "/__nonexistent__/..")
        acc = acc + r - miss
    }
    acc
}

test "generated O(1) prefix router runs with zero heap allocations and matches all declared routes" {
    assert drippy_generated_router_zero_alloc_trap() == 100i32
${routeAssertions}
${traversalTests}
}

test "generated pkg/verify model check and verify.breaks mutants prove safety tiers" {
    let clean = PrintedSafetyModel { enforce_readonly: true, enforce_approval: true, enforce_dry_run: true }
    verify.spec<PrintedSafetyModel, PrintedSafetyState, PrintedAction>(clean).try_explore(.{ name: "printed_safety" }).verdict.assert_proved()

    let m_ro = PrintedSafetyModel { enforce_readonly: false, enforce_approval: true, enforce_dry_run: true }
    let m_ap = PrintedSafetyModel { enforce_readonly: true, enforce_approval: false, enforce_dry_run: true }
    let m_dr = PrintedSafetyModel { enforce_readonly: true, enforce_approval: true, enforce_dry_run: false }
    verify.breaks("readonly_bypass", verify.spec<PrintedSafetyModel, PrintedSafetyState, PrintedAction>(m_ro).try_explore(.{ name: "m_ro" }).verdict, .{}).assert_caught()
    verify.breaks("approval_bypass", verify.spec<PrintedSafetyModel, PrintedSafetyState, PrintedAction>(m_ap).try_explore(.{ name: "m_ap" }).verdict, .{}).assert_caught()
    verify.breaks("dry_run_leak", verify.spec<PrintedSafetyModel, PrintedSafetyState, PrintedAction>(m_dr).try_explore(.{ name: "m_dr" }).verdict, .{}).assert_caught()
}

pub fn main() needs { std.sys.Stdio } fails { std.sys.IoError } {
    let ok_router = match_route_fast_zero_alloc(${firstMethod}u8, "${sampleEsc}") == 0i32
    let report = "{\\"service\\":\\"${escapeBloodStr(spec.name)}\\",\\"version\\":\\"${escapeBloodStr(spec.version)}\\",\\"routes_count\\":${spec.routes.length},\\"zero_alloc_router_ok\\":\${ok_router},\\"blood_version\\":\\"0.0.25\\",\\"drippy_version\\":\\"0.4.0\\"}\\n"
    std.sys.Stdio.write_out(report)?
}
`;
}
