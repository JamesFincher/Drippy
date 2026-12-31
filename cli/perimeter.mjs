import { execFileSync } from "node:child_process";

const METHOD_CODES = {
  GET: 0,
  POST: 1,
  PATCH: 2,
  DELETE: 3,
  OPTIONS: 4,
  PUT: 5,
};

const SCOPE_CODES = {
  read_only: 0,
  readonly: 0,
  standard: 1,
  admin: 2,
};

const SENSITIVE_KEY_RE =
  /^(authorization|cookie|set-cookie|password|passwd|secret|token|access_token|refresh_token|api_key|apikey|ssn|social_security|email|credit_card|card_number|cvv|private_key)$/i;

function formatCommand(cmd, args) {
  const escaped = args.map((a) => (/[\s"'$`\\]/.test(a) ? JSON.stringify(a) : a));
  return `${cmd} ${escaped.join(" ")}`;
}

function defaultExecCf(cmd, args) {
  const stdout = execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { ok: true, stdout: stdout || "", stderr: "" };
}

function resolveZone(spec, opts = {}) {
  if (opts.zone) return String(opts.zone).trim().toLowerCase();
  if (Array.isArray(spec?.domains) && spec.domains[0]?.zone) {
    return String(spec.domains[0].zone).trim().toLowerCase();
  }
  if (spec?.domain) {
    const parts = String(spec.domain).trim().toLowerCase().split(".").filter(Boolean);
    if (parts.length >= 2) return parts.slice(-2).join(".");
  }
  return null;
}

function escapeWirefilterStr(val) {
  return String(val).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function buildRouteWafExpression(route, host = null) {
  const parts = [];
  if (host) {
    parts.push(`http.host eq "${escapeWirefilterStr(host)}"`);
  }
  if (route?.method) {
    parts.push(`http.request.method eq "${escapeWirefilterStr(route.method)}"`);
  }
  if (route?.pattern) {
    const hasParams = /\{[^}]+\}/.test(route.pattern);
    if (!hasParams) {
      parts.push(`http.request.uri.path eq "${escapeWirefilterStr(route.pattern)}"`);
    } else {
      const regexPath =
        "^" +
        route.pattern
          .split("/")
          .map((seg) =>
            seg.startsWith("{") && seg.endsWith("}")
              ? "[^/]+"
              : seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
          )
          .join("/") +
        "$";
      parts.push(`http.request.uri.path matches "${escapeWirefilterStr(regexPath)}"`);
    }
  }
  return parts.length > 0 ? `(${parts.join(" and ")})` : '(http.request.uri.path starts_with "/")';
}

/**
 * Computes all Cloudflare edge perimeter operations from a locked BloodWorker AST and OpenAPI 3.1 document:
 * - API Shield OpenAPI 3.1 schema validation upload
 * - Declarative WAF / rate-limiting rulesets (service-level + route-level)
 * - Zero Trust Access applications & policies (service-level + route-level)
 * - AI Perimeter Safety (prompt injection / PII detection)
 * - R2 Event Notifications -> Queues
 */
export function planPerimeterResources(spec, openapiJson = null, opts = {}) {
  const serviceName = spec?.name || "bloodworker-service";
  const zone = resolveZone(spec, opts);
  const operations = [];

  // 1. API Shield OpenAPI 3.1 auto-sync
  if (openapiJson !== null && openapiJson !== undefined && openapiJson !== "") {
    let parsedSchema;
    let schemaStr;
    if (typeof openapiJson === "string") {
      try {
        parsedSchema = JSON.parse(openapiJson);
      } catch (err) {
        throw new Error(`Invalid OpenAPI JSON passed to planPerimeterResources: ${err.message}`);
      }
      schemaStr = JSON.stringify(parsedSchema);
    } else if (typeof openapiJson === "object") {
      parsedSchema = openapiJson;
      schemaStr = JSON.stringify(parsedSchema);
    } else {
      throw new Error("openapiJson must be a JSON string or OpenAPI object");
    }

    if (!parsedSchema || typeof parsedSchema !== "object" || Array.isArray(parsedSchema)) {
      throw new Error("OpenAPI schema must be a JSON object");
    }

    const schemaName = opts.schemaName || `${serviceName}-openapi-v3`;
    const args = [
      "api-security",
      "schema-validation",
      "schemas",
      "create",
      ...(zone ? ["--zone", zone] : []),
      "--kind",
      "openapi_v3",
      "--name",
      schemaName,
      "--source",
      schemaStr,
      "--validation-enabled",
    ];
    operations.push({
      id: `api-shield:schema:${schemaName}`,
      kind: "api_shield_schema",
      action: "create",
      zone,
      schemaName,
      openapiVersion: parsedSchema.openapi || "3.1.0",
      cmd: "cf",
      args,
      command: formatCommand("cf", args),
    });
  }

  // 2. Declarative WAF / Rate-Limit Rulesets
  const wafRules = [];
  const host = spec?.domain || spec?.domains?.[0]?.host || null;

  for (let i = 0; i < (spec?.wafRules || []).length; i++) {
    const w = spec.wafRules[i];
    const expr = host
      ? `(http.host eq "${escapeWirefilterStr(host)}" and http.request.uri.path starts_with "/")`
      : '(http.request.uri.path starts_with "/")';
    wafRules.push({
      description: `BloodWorker service WAF rule #${i + 1} (${w.rate})`,
      enabled: true,
      expression: expr,
      action: w.action || "block",
      ratelimit: {
        characteristics: ["cf.colo.id", "ip.src"],
        period: w.periodSeconds,
        requests_per_period: w.requests,
        mitigation_timeout: Math.max(10, w.periodSeconds),
      },
    });
  }

  for (const r of spec?.routes || []) {
    if (!r?.waf) continue;
    const w = r.waf;
    wafRules.push({
      description: `BloodWorker route WAF ${r.method} ${r.pattern} (${w.rate})`,
      enabled: true,
      expression: buildRouteWafExpression(r, host),
      action: w.action || "block",
      ratelimit: {
        characteristics: ["cf.colo.id", "ip.src"],
        period: w.periodSeconds,
        requests_per_period: w.requests,
        mitigation_timeout: Math.max(10, w.periodSeconds),
      },
    });
  }

  if (wafRules.length > 0) {
    const rulesetAction = opts.rulesetId ? "replace" : "create";
    const rulesetName = `${serviceName}-waf-ratelimit`;
    const args = [
      "rulesets",
      rulesetAction,
      ...(opts.rulesetId ? [String(opts.rulesetId)] : []),
      ...(zone ? ["--zone", zone] : []),
      "--name",
      rulesetName,
      "--kind",
      "zone",
      "--phase",
      "http_ratelimit",
      "--description",
      `BloodWorker declarative WAF & rate-limit ruleset for ${serviceName}`,
      "--rules",
      JSON.stringify(wafRules),
    ];
    operations.push({
      id: `waf:ruleset:${rulesetName}`,
      kind: "waf_ruleset",
      action: rulesetAction,
      zone,
      ruleCount: wafRules.length,
      rules: wafRules,
      cmd: "cf",
      args,
      command: formatCommand("cf", args),
    });
  }

  // 3. Zero Trust Access Policies (service-level + route-level)
  const accessTargets = [];
  for (const pol of spec?.accessPolicies || []) {
    accessTargets.push({
      scope: "service",
      route: null,
      policy: pol,
    });
  }
  for (const r of spec?.routes || []) {
    if (r?.accessPolicy) {
      accessTargets.push({
        scope: "route",
        route: r,
        policy: r.accessPolicy,
      });
    }
  }

  for (let i = 0; i < accessTargets.length; i++) {
    const item = accessTargets[i];
    const pol = item.policy;
    const baseHost = pol.domain || host || `${serviceName}.workers.dev`;
    const routeSuffix =
      item.route && item.route.pattern && item.route.pattern !== "/"
        ? item.route.pattern.replace(/\{[^}]+\}/g, "*")
        : "";
    const appDomain = `${baseHost}${routeSuffix}`;
    const appName = item.route
      ? `${serviceName}-${item.route.id}-access`
      : `${serviceName}-access-${i + 1}`;
    const body = {
      name: appName,
      domain: appDomain,
      type: "self_hosted",
      session_duration: opts.accessSessionDuration || "24h",
      policies: [
        {
          name: `${pol.group}-${pol.policy}`,
          decision: pol.policy === "block" ? "deny" : "allow",
          include: [{ group: { id: pol.group } }],
        },
      ],
    };
    const args = [
      "zero-trust",
      "access",
      "applications",
      "create",
      ...(zone ? ["--zone", zone] : []),
      "--body",
      JSON.stringify(body),
    ];
    operations.push({
      id: `access:app:${appName}`,
      kind: "zero_trust_access",
      action: "create",
      zone,
      appName,
      domain: appDomain,
      group: pol.group,
      decision: pol.policy === "block" ? "deny" : "allow",
      cmd: "cf",
      args,
      command: formatCommand("cf", args),
    });
  }

  // 4. AI Perimeter Safety
  if (spec?.aiSecurity?.enabled) {
    const args = [
      "ai-security",
      "update",
      ...(zone ? ["--zone", zone] : []),
      "--enabled",
      "--force",
    ];
    operations.push({
      id: `ai-security:${zone || serviceName}`,
      kind: "ai_security",
      action: "update",
      zone,
      pii: Boolean(spec.aiSecurity.pii),
      promptInjection: Boolean(spec.aiSecurity.promptInjection),
      cmd: "cf",
      args,
      command: formatCommand("cf", args),
    });
  }

  // 5. R2 Event Notifications -> Queues
  for (const ev of spec?.r2Events || []) {
    const queueId =
      (opts.queueIds && opts.queueIds[ev.queue]) ||
      ev.queue.toLowerCase().replace(/_/g, "-");
    const bucketName =
      (opts.bucketNames && opts.bucketNames[ev.bucket]) ||
      `${serviceName}-${ev.bucket.toLowerCase().replace(/_/g, "-")}`;
    const rule = {
      actions: ["PutObject", "CopyObject", "CompleteMultipartUpload"],
      description: `BloodWorker R2 notification ${ev.bucket} -> ${ev.queue}`,
    };
    if (ev.prefix) rule.prefix = ev.prefix;
    if (ev.suffix) rule.suffix = ev.suffix;
    const args = [
      "r2",
      "buckets",
      "event-notifications",
      "create",
      queueId,
      "--bucket-name",
      bucketName,
      "--rules",
      JSON.stringify([rule]),
    ];
    operations.push({
      id: `r2-event:${ev.bucket}:${ev.queue}`,
      kind: "r2_event_notification",
      action: "create",
      bucket: ev.bucket,
      bucketName,
      queue: ev.queue,
      queueId,
      prefix: ev.prefix || "",
      suffix: ev.suffix || "",
      cmd: "cf",
      args,
      command: formatCommand("cf", args),
    });
  }

  return {
    ok: true,
    service: serviceName,
    zone,
    operations,
    summary: {
      total: operations.length,
      apiShield: operations.filter((o) => o.kind === "api_shield_schema").length,
      wafRulesets: operations.filter((o) => o.kind === "waf_ruleset").length,
      accessPolicies: operations.filter((o) => o.kind === "zero_trust_access").length,
      aiSecurity: operations.filter((o) => o.kind === "ai_security").length,
      r2Events: operations.filter((o) => o.kind === "r2_event_notification").length,
    },
  };
}

/**
 * Executes or dry-runs planned Cloudflare edge perimeter commands.
 */
export async function syncPerimeterResources(spec, openapiJson = null, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const execFn = typeof opts.execFn === "function" ? opts.execFn : defaultExecCf;
  const plan = planPerimeterResources(spec, openapiJson, opts);
  const results = [];
  let allOk = true;

  for (const op of plan.operations) {
    if (dryRun) {
      results.push({
        ...op,
        ok: true,
        dryRun: true,
        executed: false,
        status: "dry_run",
      });
      continue;
    }
    try {
      const out = await execFn(op.cmd, op.args, op);
      const ok = out === undefined ? true : out?.ok !== false;
      if (!ok) allOk = false;
      results.push({
        ...op,
        ok,
        dryRun: false,
        executed: true,
        status: ok ? "applied" : "failed",
        output: out,
      });
    } catch (err) {
      allOk = false;
      results.push({
        ...op,
        ok: false,
        dryRun: false,
        executed: true,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
      if (!opts.continueOnError) break;
    }
  }

  return {
    ok: allOk,
    dryRun,
    service: plan.service,
    zone: plan.zone,
    summary: plan.summary,
    operations: results,
  };
}

/**
 * Builds verified `cf observability tail` arguments for streaming exceptions to Flight Recorder.
 */
export function buildTailStreamCommand(serviceName, opts = {}) {
  const worker = String(serviceName || "").trim();
  if (!worker) {
    throw new Error("buildTailStreamCommand requires a non-empty serviceName");
  }
  const errorsOnly = opts.errorsOnly !== false;
  const filters =
    opts.filters ||
    (errorsOnly
      ? {
          filterCombination: "or",
          filters: [
            {
              key: "$metadata.level",
              type: "string",
              operation: "eq",
              value: "error",
            },
            {
              key: "$workers.outcome",
              type: "string",
              operation: "neq",
              value: "ok",
            },
          ],
        }
      : null);

  const args = ["observability", "tail", "--worker", worker];
  if (opts.zone) {
    args.push("--zone", String(opts.zone));
  }
  if (filters) {
    args.push("--filters", JSON.stringify(filters));
  }
  if (opts.dryRun) {
    args.push("--dry-run");
  }

  return {
    cmd: "cf",
    args,
    command: formatCommand("cf", args),
    worker,
    filters,
  };
}

function redactStringPii(input) {
  let s = String(input ?? "");
  // Redact Authorization headers & Bearer/Basic credentials
  s = s.replace(/\b(Authorization\s*:\s*)(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, "$1[REDACTED]");
  s = s.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g, "$1 [REDACTED]");
  // Redact Cookie / Set-Cookie header lines
  s = s.replace(/\b((?:Set-)?Cookie\s*:\s*)[^\r\n;]+(?:;[^\r\n]*)?/gi, "$1[REDACTED]");
  // Redact inline key=value secret query/cookie parameters
  s = s.replace(
    /\b(token|api_key|apikey|secret|password|passwd|session|session_id|access_token|refresh_token)=([^&\s;"']+)/gi,
    "$1=[REDACTED]"
  );
  // Redact SSNs (NNN-NN-NNNN)
  s = s.replace(/\b\d{3}-\d{2}-\d{4}\b/g, "[REDACTED_SSN]");
  // Redact email addresses
  s = s.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]");
  return s;
}

function redactJsonValue(val) {
  if (val === null || val === undefined) return val;
  if (typeof val === "string") return redactStringPii(val);
  if (Array.isArray(val)) return val.map(redactJsonValue);
  if (typeof val === "object") {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactJsonValue(v);
      }
    }
    return out;
  }
  return val;
}

function sanitizeTraceBody(body) {
  if (body === null || body === undefined || body === "") return "";
  if (typeof body === "object") {
    return JSON.stringify(redactJsonValue(body));
  }
  const raw = String(body);
  const trimmed = raw.trim();
  if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
    try {
      const parsed = JSON.parse(trimmed);
      return JSON.stringify(redactJsonValue(parsed));
    } catch {
      // fall through to string redaction
    }
  }
  return redactStringPii(raw);
}

function escapeBloodStr(str) {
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

/**
 * Flight Recorder (`bloodworker replay <trace_id>`):
 * Defensively redacts PII/secrets from a production trace record and materializes
 * a deterministic, self-contained Blood 0.0.25 `test "replay_<trace_id>"` block
 * calling `bw_exec_inner`.
 */
export function generateReplayBloodTest(traceRecord, namespace = null) {
  if (!traceRecord || typeof traceRecord !== "object") {
    throw new Error("generateReplayBloodTest requires a traceRecord object");
  }

  const rawTraceId = String(traceRecord.trace_id || "unknown");
  const safeTraceId =
    rawTraceId
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 64) || "unknown";

  const method = String(traceRecord.method || "GET").trim().toUpperCase();
  const methodCode = METHOD_CODES[method] ?? 0;

  const scopeKey = String(traceRecord.scope || "standard").trim().toLowerCase();
  const scopeCode = SCOPE_CODES[scopeKey] ?? 1;

  const dryRun = Boolean(traceRecord.dry_run);
  const flags = dryRun ? 1 : 0;

  const budget =
    Number.isInteger(traceRecord.remaining_budget) && traceRecord.remaining_budget >= 0
      ? traceRecord.remaining_budget
      : 1000;

  const rawPath = String(traceRecord.path || "/");
  const redactedPath = redactStringPii(rawPath.split("?")[0] || "/");
  const redactedBody = sanitizeTraceBody(traceRecord.body);

  const expectedStatus = Number.isInteger(traceRecord.expected_status)
    ? traceRecord.expected_status
    : Number.isInteger(traceRecord.status)
      ? traceRecord.status
      : 200;

  const pathEsc = escapeBloodStr(redactedPath);
  const bodyEsc = escapeBloodStr(redactedBody);
  const nsHeader = namespace ? `namespace ${String(namespace).trim()}\n\n` : "";

  return `${nsHeader}// Auto-generated by BloodWorker Flight Recorder (PII-redacted replay test)
// Trace ID: ${safeTraceId} | ${method} ${pathEsc} | scope=${scopeKey} | dry_run=${dryRun}
test "replay_${safeTraceId}" {
    let path_str = "${pathEsc}"
    let principal_str = "replay_principal"
    let body_str = "${bodyEsc}"
    let pb: [u8] = path_str
    let pr: [u8] = principal_str
    let bb: [u8] = body_str
    let total = 24u64 + pb.len() + pr.len() + bb.len()
    let frame = std.bytes.Bytes.with_capacity(total)
    frame.push_byte(${methodCode}u8)
    frame.push_byte(${scopeCode}u8)
    frame.push_byte(${flags}u8)
    frame.push_byte(0u8)
    let budget: u32 = ${budget}u32
    frame.push_byte((budget & 255u32).to_u8())
    frame.push_byte(((budget >> 8u32) & 255u32).to_u8())
    frame.push_byte(((budget >> 16u32) & 255u32).to_u8())
    frame.push_byte(((budget >> 24u32) & 255u32).to_u8())
    let plen = pb.len().to_u16()
    frame.push_byte((plen & 255u16).to_u8())
    frame.push_byte(((plen >> 8u16) & 255u16).to_u8())
    frame.push_byte(0u8)
    frame.push_byte(0u8)
    frame.push_byte(0u8)
    frame.push_byte(0u8)
    frame.push_byte(0u8)
    frame.push_byte(0u8)
    let prlen = pr.len().to_u32()
    frame.push_byte((prlen & 255u32).to_u8())
    frame.push_byte(((prlen >> 8u32) & 255u32).to_u8())
    frame.push_byte(((prlen >> 16u32) & 255u32).to_u8())
    frame.push_byte(((prlen >> 24u32) & 255u32).to_u8())
    let blen = bb.len().to_u32()
    frame.push_byte((blen & 255u32).to_u8())
    frame.push_byte(((blen >> 8u32) & 255u32).to_u8())
    frame.push_byte(((blen >> 16u32) & 255u32).to_u8())
    frame.push_byte(((blen >> 24u32) & 255u32).to_u8())
    frame.push_str(path_str)
    frame.push_str(principal_str)
    frame.push_str(body_str)
    let out: [u8; 32768] = [0u8; 32768]
    let n = bw_exec_inner(frame.view_of(), mut out)
    assert n >= 16i32
    let status = (out[0u64].to_u16()) | ((out[1u64].to_u16()) << 8u16)
    assert status == ${expectedStatus}u16
}
`;
}
