import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { diffServiceFiles } from "./diff.mjs";
import { GUIDE_TOPIC_NAMES, renderGuideTopic, renderLlmsFullTxt } from "./guides.mjs";
import { parseBloodSpec, resolveServiceEntry } from "./parser.mjs";
import { DRIPPY_VERSION } from "./version.mjs";

export const MCP_PROTOCOL_VERSION = "2025-03-26";

export const CONTROL_PLANE_TOOLS = [
  {
    name: "drippy.print",
    description:
      "Print a verified Blood 0.0.25 microservice blueprint (api, ledger, webhook-hub, realtime-room, rag-agent) or whole-project multi-service workspace (fabric).",
    inputSchema: {
      type: "object",
      properties: {
        blueprint: {
          type: "string",
          description: "Blueprint name: api | ledger | webhook-hub | realtime-room | rag-agent | fabric",
        },
        dir: {
          type: "string",
          description: "Target output directory",
        },
        name: {
          type: "string",
          description: "Optional lowercase kebab-case service or fabric name",
        },
        shard: {
          type: "string",
          description: "Optional shard key column name (for sharded blueprints such as ledger)",
        },
        force: {
          type: "boolean",
          description: "Overwrite existing service.blood / fabric.blood if present",
        },
      },
      required: ["blueprint", "dir"],
      additionalProperties: false,
    },
  },
  {
    name: "drippy.verify",
    description:
      "Compile a Drippy BloodSpec service and run blood check, blood lint, blood test, @budget 0-alloc, pkg/verify proofs, WASM size gate, and optional auto-generated E2E tests.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Path to service.blood or service directory",
        },
        e2e: {
          type: "boolean",
          description: "Also execute auto-generated E2E tests against compiled WASM contracts",
        },
        strict: {
          type: "boolean",
          description: "Fail verification if any @drippy.validate route omits a valid @drippy.example",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "drippy.diff",
    description:
      "Compare two service.blood files for safe vs breaking schema/contract evolution, OR compute a Cloudflare infrastructure provisioning diff plan when infra=true.",
    inputSchema: {
      type: "object",
      properties: {
        old_file: {
          type: "string",
          description: "Baseline service.blood path (or service directory when infra=true)",
        },
        new_file: {
          type: "string",
          description: "Updated service.blood path (or target service directory when infra=true)",
        },
        infra: {
          type: "boolean",
          description: "When true, compute Cloudflare infrastructure diff plan instead of BloodSpec contract diff",
        },
        env: {
          type: "string",
          enum: ["dev", "staging", "prod", "preview"],
          description: "Target environment for infra diff (default: dev)",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "drippy.deploy",
    description:
      "Formally verify and deploy a Drippy service via Cloudflare cf CLI. Defaults dry_run=true for AI safety unless explicitly set to false.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Path to service.blood or service directory",
        },
        env: {
          type: "string",
          enum: ["dev", "staging", "prod", "preview"],
          description: "Deployment environment (default: dev)",
        },
        dry_run: {
          type: "boolean",
          description: "Plan and validate without mutating Cloudflare resources (defaults to true for safety)",
        },
        canary: {
          type: "boolean",
          description: "Run post-deploy canary verification with automatic rollback on mismatch",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "drippy.secrets",
    description:
      "Check secret readiness or push required Cloudflare Worker secrets (optionally generating DRIPPY_APPROVAL_SECRET).",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Path to service.blood or service directory",
        },
        action: {
          type: "string",
          enum: ["check", "push"],
          description: "Whether to check readiness (default) or push secrets to Cloudflare",
        },
        env: {
          type: "string",
          enum: ["dev", "staging", "prod", "preview"],
          description: "Target Cloudflare environment (default: dev)",
        },
        dry_run: {
          type: "boolean",
          description: "When pushing, preview commands without mutating Cloudflare (defaults to true)",
        },
        generate_approval_secret: {
          type: "boolean",
          description: "Auto-generate a cryptographically secure DRIPPY_APPROVAL_SECRET if missing",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "drippy.dlq_triage",
    description:
      "Inspect and classify failed or dead-lettered transactional outbox events and produce an actionable retry/remediation plan (offline via outbox_rows or live via base_url).",
    inputSchema: {
      type: "object",
      properties: {
        base_url: {
          type: "string",
          description: "Optional live service base URL (e.g. http://127.0.0.1:8787)",
        },
        shard_id: {
          type: "string",
          description: "Shard identifier for live outbox inspection (default: default)",
        },
        outbox_rows: {
          type: "array",
          description: "Offline array of outbox event rows to triage",
          items: { type: "object" },
        },
        auth_token: {
          type: "string",
          description: "Optional Bearer token for live outbox fetch",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "drippy.replay",
    description:
      "Materialize a deterministic, PII-redacted Blood 0.0.25 unit test from a Flight Recorder trace.",
    inputSchema: {
      type: "object",
      properties: {
        trace_id: {
          type: "string",
          description: "Flight Recorder trace identifier",
        },
        trace: {
          type: "object",
          description: "Inline Flight Recorder trace payload (method, path, headers, body, expected_status, etc.)",
        },
        namespace: {
          type: "string",
          description: "Optional Blood namespace for the generated regression test",
        },
        base_url: {
          type: "string",
          description: "Optional live service base URL to fetch trace metadata when trace is omitted",
        },
        auth_token: {
          type: "string",
          description: "Optional Bearer token for live trace fetch",
        },
      },
      required: ["trace_id"],
      additionalProperties: false,
    },
  },
];

export const CONTROL_PLANE_RESOURCES = [
  {
    uri: "drippy://llms-full",
    name: "Drippy & Blood 0.0.25 Complete AI Manual",
    description:
      "Complete offline manual (llms-full.txt) covering Blood 0.0.25, BloodSpec directives, Cloudflare cf control plane, and multi-service fabrics.",
    mimeType: "text/markdown",
  },
  ...GUIDE_TOPIC_NAMES.map((topic) => ({
    uri: `drippy://guide/${topic}`,
    name: `Drippy Guide: ${topic}`,
    description: `Offline Drippy & Blood 0.0.25 guide section '${topic}'`,
    mimeType: "text/markdown",
  })),
];

function jsonRpcOk(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function jsonRpcErr(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: "2.0", id, error: err };
}

function loadSpecFromTarget(targetArg) {
  const { serviceFile, serviceDir } = resolveServiceEntry(targetArg || ".");
  const source = fs.readFileSync(serviceFile, "utf8");
  const spec = parseBloodSpec(source, serviceFile, serviceDir);
  return { spec, serviceFile, serviceDir };
}

function redactInlineSecrets(text) {
  return String(text || "")
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]")
    .replace(/\b(?:sk|pk|rk|whsec)_(?:live|test)_[A-Za-z0-9]+\b/g, "[REDACTED_KEY]");
}

function classifyOutboxError(errorText) {
  const msg = String(errorText || "").toLowerCase();
  if (!msg) return { category: "unknown", retryable: true, action: "drain_outbox" };
  if (
    msg.includes("401") ||
    msg.includes("403") ||
    msg.includes("unauthorized") ||
    msg.includes("hmac") ||
    msg.includes("signature") ||
    msg.includes("secret")
  ) {
    return {
      category: "auth_or_secret",
      retryable: false,
      action: "run drippy.secrets (check/push) to rotate or provision credentials before draining",
    };
  }
  if (
    msg.includes("422") ||
    msg.includes("400") ||
    msg.includes("schema") ||
    msg.includes("validation") ||
    msg.includes("parse") ||
    msg.includes("invalid")
  ) {
    return {
      category: "payload_or_schema",
      retryable: false,
      action: "capture trace with drippy.replay, fix schema/upcast, and compensate poison mutation via /_mutations/{mutation_id}/undo if needed",
    };
  }
  if (
    msg.includes("429") ||
    msg.includes("500") ||
    msg.includes("502") ||
    msg.includes("503") ||
    msg.includes("504") ||
    msg.includes("timeout") ||
    msg.includes("network") ||
    msg.includes("econn") ||
    msg.includes("rate")
  ) {
    return {
      category: "transient_upstream",
      retryable: true,
      action: "retry with exponential backoff via POST /v1/shards/{shard_id}/_mutations/outbox/drain",
    };
  }
  return {
    category: "unclassified",
    retryable: true,
    action: "inspect event payload and replay deterministically with drippy.replay before draining",
  };
}

/**
 * Classifies transactional outbox rows (dead-lettered, retrying, pending, delivered)
 * and synthesizes a deterministic remediation plan.
 */
export function triageDlqOutbox(outboxRows, ctx = {}) {
  const rows = Array.isArray(outboxRows) ? outboxRows : [];
  const shardId = ctx.shardId || "default";
  const deadLettered = [];
  const retrying = [];
  const pending = [];
  const delivered = [];
  const clusterMap = new Map();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i] && typeof rows[i] === "object" ? rows[i] : {};
    const status = String(row.status || "pending").toLowerCase();
    const attempts = Number.isFinite(Number(row.attempts)) ? Number(row.attempts) : 0;
    const maxAttempts = Number.isFinite(Number(row.max_attempts)) ? Number(row.max_attempts) : 5;
    const eventId = String(row.id ?? row.event_id ?? row.outbox_id ?? `row_${i + 1}`);
    const topic = String(row.topic ?? row.event_type ?? row.kind ?? "default");
    const mutationId = row.mutation_id ? String(row.mutation_id) : null;
    const rawError = row.last_error ?? row.error ?? row.failure_reason ?? "";
    const redactedError = redactInlineSecrets(rawError);

    const isDead =
      status === "dead_letter" ||
      status === "dlq" ||
      status === "failed" ||
      status === "exhausted" ||
      (status !== "delivered" && status !== "sent" && status !== "acked" && attempts >= maxAttempts);

    if (status === "delivered" || status === "sent" || status === "acked") {
      delivered.push(eventId);
      continue;
    }

    const entry = {
      id: eventId,
      topic,
      status,
      attempts,
      max_attempts: maxAttempts,
      ...(mutationId ? { mutation_id: mutationId } : {}),
      ...(redactedError ? { last_error: redactedError } : {}),
    };

    if (isDead) {
      const cls = classifyOutboxError(redactedError);
      entry.category = cls.category;
      entry.retryable = cls.retryable;
      deadLettered.push(entry);
      const clusterKey = `${cls.category}::${topic}`;
      if (!clusterMap.has(clusterKey)) {
        clusterMap.set(clusterKey, {
          category: cls.category,
          topic,
          retryable: cls.retryable,
          count: 0,
          sample_error: redactedError || null,
          event_ids: [],
          recommended_action: cls.action.replace("{shard_id}", shardId),
        });
      }
      const c = clusterMap.get(clusterKey);
      c.count++;
      if (c.event_ids.length < 20) c.event_ids.push(eventId);
    } else if (attempts > 0 || redactedError) {
      const cls = classifyOutboxError(redactedError);
      entry.category = cls.category;
      entry.retryable = cls.retryable;
      retrying.push(entry);
    } else {
      pending.push(entry);
    }
  }

  const clusters = [...clusterMap.values()].sort((a, b) => b.count - a.count);
  const remediationPlan = [];

  if (deadLettered.length === 0 && retrying.length === 0) {
    remediationPlan.push({
      priority: "info",
      step: pending.length > 0 ? "drain_pending" : "healthy",
      detail:
        pending.length > 0
          ? `${pending.length} pending event(s) ready; trigger POST /v1/shards/${shardId}/_mutations/outbox/drain if delivery lags.`
          : "No failed or dead-lettered outbox events detected.",
    });
  } else {
    for (const c of clusters) {
      remediationPlan.push({
        priority: c.retryable ? "medium" : "high",
        category: c.category,
        topic: c.topic,
        affected_count: c.count,
        recommended_action: c.recommended_action,
        ...(c.retryable
          ? {
              drain_endpoint: `POST /v1/shards/${shardId}/_mutations/outbox/drain`,
            }
          : {
              follow_up_tool: c.category === "auth_or_secret" ? "drippy.secrets" : "drippy.replay",
            }),
      });
    }
    if (retrying.length > 0) {
      remediationPlan.push({
        priority: "medium",
        category: "retrying",
        affected_count: retrying.length,
        recommended_action: `Monitor ${retrying.length} in-flight retrying event(s) or invoke POST /v1/shards/${shardId}/_mutations/outbox/drain once upstream stabilizes.`,
      });
    }
  }

  return {
    ok: true,
    shard_id: shardId,
    source: ctx.source || "offline",
    summary: {
      total: rows.length,
      dead_lettered: deadLettered.length,
      retrying: retrying.length,
      pending: pending.length,
      delivered: delivered.length,
    },
    clusters,
    dead_letter_events: deadLettered,
    retrying_events: retrying,
    remediation_plan: remediationPlan,
  };
}

async function dispatchTool(name, args, opts = {}) {
  const deps = opts.deps || {};

  if (name === "drippy.print") {
    if (!args.blueprint || typeof args.blueprint !== "string") {
      throw new Error("drippy.print requires string argument 'blueprint'");
    }
    if (!args.dir || typeof args.dir !== "string") {
      throw new Error("drippy.print requires string argument 'dir'");
    }
    if (args.blueprint === "fabric") {
      const mod = deps.fabric || (await import("./fabric.mjs"));
      if (typeof mod.printFabricWorkspace !== "function") {
        throw new Error("cli/fabric.mjs does not export printFabricWorkspace");
      }
      return await mod.printFabricWorkspace(args.dir, {
        name: args.name,
        force: Boolean(args.force),
      });
    }
    const idx = deps.index || (await import("./index.mjs"));
    return idx.printBlueprint(args.blueprint, args.dir, {
      name: args.name,
      shard: args.shard,
      force: Boolean(args.force),
    });
  }

  if (name === "drippy.verify") {
    if (!args.target || typeof args.target !== "string") {
      throw new Error("drippy.verify requires string argument 'target'");
    }
    const idx = deps.index || (await import("./index.mjs"));
    const { report, reportPath } = idx.verifyService(args.target, {
      quiet: true,
      e2e: Boolean(args.e2e),
      strict: Boolean(args.strict),
    });
    return { ...report, reportPath };
  }

  if (name === "drippy.diff") {
    if (args.infra) {
      const target = args.new_file || args.old_file || ".";
      const { spec, serviceDir } = loadSpecFromTarget(target);
      const prov = deps.provision || (await import("./provision.mjs"));
      if (typeof prov.planInfraDiff !== "function") {
        throw new Error("cli/provision.mjs does not export planInfraDiff");
      }
      const env = args.env || "dev";
      const drippyRoot = path.join(serviceDir, ".drippy");
      const deployState =
        typeof prov.loadDeployState === "function" ? prov.loadDeployState(drippyRoot, env) : null;
      return await prov.planInfraDiff(spec, deployState, { env });
    }
    if (!args.old_file || !args.new_file) {
      throw new Error("drippy.diff requires 'old_file' and 'new_file' (or set infra=true)");
    }
    const diffFn = deps.diffServiceFiles || diffServiceFiles;
    return diffFn(args.old_file, args.new_file);
  }

  if (name === "drippy.deploy") {
    if (!args.target || typeof args.target !== "string") {
      throw new Error("drippy.deploy requires string argument 'target'");
    }
    // Safety invariant: AI-invoked deploys ALWAYS default to dry_run: true unless explicitly false.
    const dryRun = args.dry_run !== false;
    const env = args.env || "dev";
    const canary = Boolean(args.canary);
    const idx = deps.index || (await import("./index.mjs"));
    const verified = idx.verifyService(args.target, { quiet: true });
    const prov = deps.provision || (await import("./provision.mjs"));
    if (typeof prov.deployServiceWithCf !== "function") {
      throw new Error("cli/provision.mjs does not export deployServiceWithCf");
    }
    const deployResult = await prov.deployServiceWithCf(verified.build, {
      env,
      dryRun,
      canary,
      target: args.target,
    });
    return {
      ok: true,
      dry_run: dryRun,
      env,
      canary,
      verified: verified.report,
      deploy: deployResult,
    };
  }

  if (name === "drippy.secrets") {
    if (!args.target || typeof args.target !== "string") {
      throw new Error("drippy.secrets requires string argument 'target'");
    }
    const action = args.action || "check";
    const env = args.env || "dev";
    const { spec, serviceDir } = loadSpecFromTarget(args.target);
    const sec = deps.secrets || (await import("./secrets.mjs"));
    if (action === "push") {
      if (typeof sec.pushSecrets !== "function") {
        throw new Error("cli/secrets.mjs does not export pushSecrets");
      }
      return await sec.pushSecrets(spec, serviceDir, {
        env,
        dryRun: args.dry_run !== false,
        generateApprovalSecret: Boolean(args.generate_approval_secret),
      });
    }
    if (action === "check") {
      if (typeof sec.checkSecretReadiness !== "function") {
        throw new Error("cli/secrets.mjs does not export checkSecretReadiness");
      }
      return await sec.checkSecretReadiness(spec, { env, serviceDir });
    }
    throw new Error(`Invalid drippy.secrets action '${action}' (expected 'check' or 'push')`);
  }

  if (name === "drippy.dlq_triage") {
    const shardId = args.shard_id || "default";
    if (Array.isArray(args.outbox_rows)) {
      return triageDlqOutbox(args.outbox_rows, { shardId, source: "offline" });
    }
    if (args.base_url && typeof args.base_url === "string") {
      const baseUrl = args.base_url.replace(/\/+$/, "");
      const url = `${baseUrl}/v1/shards/${encodeURIComponent(shardId)}/_mutations/outbox`;
      const fetchImpl = opts.fetch || globalThis.fetch;
      const headers = { Accept: "application/json" };
      if (args.auth_token) headers.Authorization = `Bearer ${args.auth_token}`;
      const res = await fetchImpl(url, { headers });
      if (!res.ok) {
        throw new Error(`Failed to fetch outbox from ${url}: HTTP ${res.status}`);
      }
      const data = await res.json();
      const rows = Array.isArray(data) ? data : Array.isArray(data.outbox) ? data.outbox : Array.isArray(data.events) ? data.events : [];
      return triageDlqOutbox(rows, { shardId, source: url });
    }
    return triageDlqOutbox([], { shardId, source: "offline" });
  }

  if (name === "drippy.replay") {
    if (!args.trace_id || typeof args.trace_id !== "string") {
      throw new Error("drippy.replay requires string argument 'trace_id'");
    }
    let traceObj = args.trace && typeof args.trace === "object" ? { trace_id: args.trace_id, ...args.trace } : null;
    if (!traceObj && args.base_url && typeof args.base_url === "string") {
      const baseUrl = args.base_url.replace(/\/+$/, "");
      const url = `${baseUrl}/_traces/${encodeURIComponent(args.trace_id)}`;
      const fetchImpl = opts.fetch || globalThis.fetch;
      const headers = { Accept: "application/json" };
      if (args.auth_token) headers.Authorization = `Bearer ${args.auth_token}`;
      const res = await fetchImpl(url, { headers });
      if (!res.ok) {
        throw new Error(`Failed to fetch trace '${args.trace_id}' from ${url}: HTTP ${res.status}`);
      }
      traceObj = await res.json();
    }
    if (!traceObj) {
      traceObj = { trace_id: args.trace_id, method: "GET", path: "/health", status: 200 };
    }
    const perim = deps.perimeter || (await import("./perimeter.mjs"));
    if (typeof perim.generateReplayBloodTest !== "function") {
      throw new Error("cli/perimeter.mjs does not export generateReplayBloodTest");
    }
    const generated = await perim.generateReplayBloodTest(traceObj, args.namespace || null);
    if (typeof generated === "string") {
      return { ok: true, trace_id: args.trace_id, blood_test: generated };
    }
    return { ok: true, trace_id: args.trace_id, ...generated };
  }

  throw new Error(`Unknown control-plane tool '${name}'`);
}

/**
 * Programmatic JSON-RPC 2.0 handler for the Drippy Control-Plane MCP Server.
 * Returns `null` for JSON-RPC notifications (no response should be emitted).
 */
export async function handleControlPlaneRpc(rpcReq, opts = {}) {
  if (!rpcReq || typeof rpcReq !== "object" || Array.isArray(rpcReq)) {
    return jsonRpcErr(null, -32600, "Invalid Request");
  }

  const hasId = Object.prototype.hasOwnProperty.call(rpcReq, "id") && rpcReq.id !== undefined;
  const id = hasId ? rpcReq.id : null;
  const method = rpcReq.method;
  const params = rpcReq.params && typeof rpcReq.params === "object" ? rpcReq.params : {};

  if (typeof method !== "string" || !method) {
    return jsonRpcErr(id, -32600, "Invalid Request: missing method");
  }

  // JSON-RPC notifications (e.g. notifications/initialized) must not receive a response.
  if (method.startsWith("notifications/") || (!hasId && method === "initialized")) {
    return null;
  }

  if (method === "initialize") {
    return jsonRpcOk(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
      },
      serverInfo: {
        name: "drippy-control-plane",
        version: DRIPPY_VERSION,
      },
    });
  }

  if (method === "ping") {
    return jsonRpcOk(id, {});
  }

  if (method === "tools/list") {
    return jsonRpcOk(id, { tools: CONTROL_PLANE_TOOLS });
  }

  if (method === "resources/list") {
    return jsonRpcOk(id, { resources: CONTROL_PLANE_RESOURCES });
  }

  if (method === "resources/read") {
    const uri = params.uri;
    if (typeof uri !== "string" || !uri) {
      return jsonRpcErr(id, -32602, "resources/read requires params.uri");
    }
    if (uri === "drippy://llms-full") {
      return jsonRpcOk(id, {
        contents: [
          {
            uri,
            mimeType: "text/markdown",
            text: renderLlmsFullTxt(),
          },
        ],
      });
    }
    if (uri.startsWith("drippy://guide/")) {
      const topic = uri.slice("drippy://guide/".length);
      try {
        const text = renderGuideTopic(topic);
        return jsonRpcOk(id, {
          contents: [{ uri, mimeType: "text/markdown", text }],
        });
      } catch (err) {
        return jsonRpcErr(id, -32602, err.message);
      }
    }
    return jsonRpcErr(id, -32602, `Unknown resource URI: ${uri}`);
  }

  if (method === "tools/call") {
    const toolName = params.name;
    if (typeof toolName !== "string" || !toolName) {
      return jsonRpcErr(id, -32602, "tools/call requires params.name");
    }
    const known = CONTROL_PLANE_TOOLS.some((t) => t.name === toolName);
    if (!known) {
      return jsonRpcErr(id, -32601, `Unknown tool: ${toolName}`);
    }
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    try {
      const result = await dispatchTool(toolName, args, opts);
      return jsonRpcOk(id, {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: false,
      });
    } catch (err) {
      return jsonRpcOk(id, {
        content: [{ type: "text", text: err?.message || String(err) }],
        structuredContent: { ok: false, error: err?.message || String(err) },
        isError: true,
      });
    }
  }

  return jsonRpcErr(id, -32601, `Method not found: ${method}`);
}

/**
 * Starts the newline-delimited JSON-RPC 2.0 Control-Plane MCP Server over stdio.
 */
export function startMcpStdioServer(opts = {}) {
  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  const rl = readline.createInterface({ input, crlfDelay: Infinity });

  let queue = Promise.resolve();

  rl.on("line", (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;
    queue = queue.then(async () => {
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        output.write(`${JSON.stringify(jsonRpcErr(null, -32700, `Parse error: ${err.message}`))}\n`);
        return;
      }
      const resp = await handleControlPlaneRpc(parsed, opts);
      if (resp !== null) {
        output.write(`${JSON.stringify(resp)}\n`);
      }
    });
  });

  const done = new Promise((resolve) => {
    rl.once("close", () => {
      queue.then(() => resolve());
    });
  });

  return {
    rl,
    done,
    close: () => rl.close(),
  };
}
