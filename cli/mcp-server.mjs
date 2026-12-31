import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { diffServiceFiles } from "./diff.mjs";
import { checkReleasePreflight } from "./evidence/preflight.mjs";
import { GUIDE_TOPIC_NAMES, renderGuideTopic, renderLlmsFullTxt } from "./guides.mjs";
import { parseBloodSpec, resolveServiceEntry } from "./parser.mjs";
import { BLOODWORKER_VERSION, DRIPPY_VERSION } from "./version.mjs";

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
    name: "drippy.build",
    description:
      "Compile a Drippy BloodSpec service (or fabric.blood multi-service workspace) into .drippy/<svc>/ artifacts. Set fast=true (--opt 0 --lto thin) for a rapid inner edit-verify loop.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Path to service.blood, fabric.blood, or service/fabric directory",
        },
        fast: {
          type: "boolean",
          description: "Use fast dev compile profile (--opt 0 --lto thin) for rapid iteration",
        },
        fabric: {
          type: "boolean",
          description: "Build an entire fabric.blood multi-service workspace in topological order",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "drippy.verify",
    description:
      "Compile a Drippy BloodSpec service (or fabric.blood multi-service workspace) and run blood check, blood lint, blood test, @budget 0-alloc, pkg/verify proofs, tiered WASM size gate, optional live workerd E2E tests, and optional Playwright UI smoke.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Path to service.blood, fabric.blood, or service/fabric directory",
        },
        e2e: {
          type: "boolean",
          description: "Also execute auto-generated E2E tests against compiled WASM contracts on local workerd",
        },
        ui: {
          type: "boolean",
          description: "Run headless Playwright browser UI smoke checks (implies e2e) for services with static assets",
        },
        strict: {
          type: "boolean",
          description: "Fail verification if any @drippy.validate route omits a valid @drippy.example or has lint findings",
        },
        fabric: {
          type: "boolean",
          description: "Verify an entire fabric.blood multi-service workspace in topological order (auto-detected when target points to fabric.blood)",
        },
        profile: {
          type: "string",
          description: "Optional verification profile (e.g. 'verified' for BW-022 full bounded-model + workerd + mutation verification)",
        },
        mutations: {
          type: "boolean",
          description: "Execute BW-022 workflow obligation mutation suite during live E2E verification",
        },
        env: {
          type: "string",
          description: "Optional target environment to bind signed release-manifest.json (e.g. local, staging, prod, or disp-*)",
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
      "Formally verify and deploy a Drippy service (or fabric.blood multi-service workspace) via Cloudflare cf CLI. Defaults dry_run=true for AI safety unless explicitly set to false.",
    inputSchema: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description: "Path to service.blood, fabric.blood, or service/fabric directory",
        },
        env: {
          type: "string",
          description: "Deployment environment (e.g. dev, staging, prod, preview, or disp-*)",
        },
        dry_run: {
          type: "boolean",
          description: "Plan and validate without mutating Cloudflare resources (defaults to true for safety)",
        },
        canary: {
          type: "boolean",
          description: "Run post-deploy canary verification with automatic rollback on mismatch",
        },
        fabric: {
          type: "boolean",
          description: "Deploy an entire fabric.blood multi-service workspace in topological order (auto-detected when target points to fabric.blood)",
        },
        verified_run: {
          type: "string",
          description: "Optional BW-022 verified run ID for zero-rebuild artifact-bound promotion",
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

export const BLOODWORKER_DOCTOR_TOOL = {
  name: "bloodworker.doctor",
  description:
    "Diagnose local BloodWorker toolchain readiness (Node.js >= 20, Blood 0.0.25, Clang/wasm-ld, wrangler, cf, Docker fallback, pkg/verify cache) with actionable remediation steps.",
  inputSchema: {
    type: "object",
    properties: {
      target: {
        type: "string",
        description: "Optional service directory to inspect alongside global toolchain readiness",
      },
      fix: {
        type: "boolean",
        description: "Attempt safe automatic fixes (e.g., warming pkg/verify cache) when supported",
      },
      smoke: {
        type: "boolean",
        description: "Run an end-to-end Blood check + compile/VM test smoke probe",
      },
    },
    additionalProperties: false,
  },
};

export const BLOODWORKER_CONTROL_PLANE_TOOLS = [
  ...CONTROL_PLANE_TOOLS.map((t) => ({
    ...t,
    name: t.name.replace(/^drippy\./, "bloodworker."),
  })),
  BLOODWORKER_DOCTOR_TOOL,
];

export const BLOODWORKER_V2_TOOLS = [
  {
    name: "bloodworker.plan",
    description: "Compile canonical Design IR v1, obligation map, and design lock status (read-only, offline).",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", description: "Service or fabric path" },
        strict: { type: "boolean", description: "Enforce strict obligation binding checks" },
        fabric: { type: "boolean", description: "Plan an entire fabric.blood workspace" },
        migrate_scan: { type: "boolean", description: "Run opt-in BW-022 migration scan preview (read-only)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloodworker.capabilities",
    description: "List the versioned BloodWorker Capability Adapter Registry matrix and lifecycle support flags.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "bloodworker.diagnose",
    description: "Inspect run-isolated verification evidence and return redacted structured diagnostics.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "Verification run ID" },
        target: { type: "string", description: "Service or fabric root directory" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "bloodworker.scenario_run",
    description: "Run a named BloodWorker verification scenario (e.g. SL-HISTORY, GC-01, FAB-01) against local workerd.",
    inputSchema: {
      type: "object",
      properties: {
        scenario_id: { type: "string", description: "Scenario identifier" },
        seed: { type: "number", description: "Optional deterministic PRNG seed" },
        target: { type: "string", description: "Optional project root directory" },
        run_id: { type: "string", description: "Optional verification run ID" },
        e2e: { type: "boolean", description: "Replay scenario on live local workerd" },
      },
      required: ["scenario_id"],
      additionalProperties: false,
    },
  },
  {
    name: "bloodworker.release_check",
    description: "Run the unified artifact-bound release preflight gate for a verification run and target environment.",
    inputSchema: {
      type: "object",
      properties: {
        run_id: { type: "string", description: "Verification run ID" },
        dir: { type: "string", description: "Service or fabric root directory" },
        target: { type: "string", description: "Release target (local, staging, prod, or disp-*)" },
        simulate_prod: { type: "boolean", description: "Run simulated production release policy check without live credentials" },
      },
      additionalProperties: false,
    },
  },
];

const V2_TOOL_NAMES = new Set(BLOODWORKER_V2_TOOLS.map((t) => t.name));

const CORE_TOOL_SUFFIXES = new Set([
  "print",
  "build",
  "verify",
  "diff",
  "deploy",
  "secrets",
  "dlq_triage",
  "replay",
]);

function normalizeToolName(rawName) {
  if (typeof rawName !== "string") return "";
  if (rawName === "bloodworker.doctor" || rawName === "drippy.doctor") {
    return "bloodworker.doctor";
  }
  if (rawName.startsWith("bloodworker.")) {
    const suffix = rawName.slice("bloodworker.".length);
    if (CORE_TOOL_SUFFIXES.has(suffix)) return `drippy.${suffix}`;
  }
  return rawName;
}

function isKnownControlPlaneTool(rawName) {
  const canonical = normalizeToolName(rawName);
  if (canonical === "bloodworker.doctor") return true;
  if (V2_TOOL_NAMES.has(canonical)) return true;
  return CONTROL_PLANE_TOOLS.some((t) => t.name === canonical);
}

export const CONTROL_PLANE_RESOURCES = [
  {
    uri: "bloodworker://llms-full",
    name: "BloodWorker & Blood 0.0.25 Complete AI Manual",
    description:
      "Complete offline manual (llms-full.txt) covering Blood 0.0.25, BloodSpec directives, Blood SDK, fullstack recipes, Cloudflare cf control plane, and multi-service fabrics.",
    mimeType: "text/markdown",
  },
  ...GUIDE_TOPIC_NAMES.map((topic) => ({
    uri: `bloodworker://guide/${topic}`,
    name: `BloodWorker Guide: ${topic}`,
    description: `Offline BloodWorker & Blood 0.0.25 guide section '${topic}'`,
    mimeType: "text/markdown",
  })),
  {
    uri: "drippy://llms-full",
    name: "Drippy & Blood 0.0.25 Complete AI Manual",
    description:
      "Complete offline manual (llms-full.txt) covering Blood 0.0.25, BloodSpec directives, Blood SDK, fullstack recipes, Cloudflare cf control plane, and multi-service fabrics.",
    mimeType: "text/markdown",
  },
  ...GUIDE_TOPIC_NAMES.map((topic) => ({
    uri: `drippy://guide/${topic}`,
    name: `Drippy Guide: ${topic}`,
    description: `Offline Drippy & Blood 0.0.25 guide section '${topic}'`,
    mimeType: "text/markdown",
  })),
];

export const CONTROL_PLANE_PROMPTS = [
  {
    name: "drippy.onboard",
    description:
      "Concise step-by-step Blood 0.0.25 + Drippy onboarding brief pointing to drippy://guide/overview, drippy://guide/sdk, and drippy://guide/traps.",
    arguments: [],
  },
  {
    name: "drippy.new-fullstack-service",
    description:
      "Complete checklist for scaffolding a Blood + Vite + .dev.vars full-stack Drippy service and verifying with --e2e --strict.",
    arguments: [
      {
        name: "name",
        description: "Lowercase kebab-case service name (e.g. team-board)",
        required: true,
      },
      {
        name: "blueprint",
        description: "Optional starter blueprint: api | ledger | webhook-hub | realtime-room | rag-agent | fabric (default: api)",
        required: false,
      },
    ],
  },
  {
    name: "drippy.debug-verify-failure",
    description:
      "Structured triage prompt mapping Blood 0.0.25 and BloodSpec verification failures to drippy://guide/traps and drippy://guide/sdk.",
    arguments: [
      {
        name: "error_output",
        description: "Raw error output from drippy build, drippy verify, or blood check/lint/test",
        required: true,
      },
    ],
  },
];

export const BLOODWORKER_CONTROL_PLANE_PROMPTS = CONTROL_PLANE_PROMPTS.map((p) => ({
  ...p,
  name: p.name.replace(/^drippy\./, "bloodworker."),
  description: p.description
    .replaceAll("drippy://", "bloodworker://")
    .replace(/\bDrippy\b/g, "BloodWorker")
    .replace(/\bdrippy\b/g, "bloodworker"),
}));

function renderPromptMessages(rawName, args = {}) {
  const isBwBrand = typeof rawName === "string" && rawName.startsWith("bloodworker.");
  const name = isBwBrand ? `drippy.${rawName.slice("bloodworker.".length)}` : rawName;
  const brandify = (rendered) => {
    if (!isBwBrand || !rendered) return rendered;
    return {
      ...rendered,
      description:
        typeof rendered.description === "string"
          ? rendered.description
              .replaceAll("drippy://", "bloodworker://")
              .replace(/\bDrippy\b/g, "BloodWorker")
              .replace(/\bdrippy\b/g, "bloodworker")
          : rendered.description,
      messages: rendered.messages.map((m) => ({
        ...m,
        content:
          m.content && m.content.type === "text"
            ? {
                ...m.content,
                text: m.content.text
                  .replaceAll("drippy://", "bloodworker://")
                  .replace(/\bdrippy\.(print|build|verify|diff|deploy|secrets|dlq_triage|replay|doctor)\b/g, "bloodworker.$1"),
              }
            : m.content,
      })),
    };
  };

  if (name === "drippy.onboard") {
    return brandify({
      description: CONTROL_PLANE_PROMPTS[0].description,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `# Drippy v${DRIPPY_VERSION} + Blood 0.0.25 Onboarding Brief`,
              "",
              "Follow this exact sequence before writing code:",
              "1. Read `drippy://guide/overview` for Blood 0.0.25's 5 Core Laws and CLI verbs.",
              "2. Read `drippy://guide/sdk` for `DrippyCtx` (`ctx.step: u8`, `ctx.simulate: bool`), `drippy_await` / `drippy_await_all`, exact DB/KV/R2/Queue/AI/Vectorize/RPC `u32`/`i64` widths, and `drippy_row_*` helpers.",
              "3. Read `drippy://guide/traps` before editing `service.blood` or `.dev.vars` (avoid `let mut`, `s.as_bytes()`, `ctx.step == 0u32`, PK/shard `id` collision, and outer single quotes in `.dev.vars`).",
              "4. Start from a live-wired blueprint via `drippy.print` (`api`, `ledger`, `webhook-hub`, `realtime-room`, `rag-agent`, or `fabric`).",
              "5. Iterate rapidly with `drippy.build` (`fast: true`), then finish with `drippy.verify` (`e2e: true`, `strict: true`).",
            ].join("\n"),
          },
        },
      ],
    });
  }

  if (name === "drippy.new-fullstack-service") {
    const svcName = typeof args.name === "string" ? args.name.trim() : "";
    if (!svcName) {
      throw new Error(`Prompt '${rawName}' requires non-empty argument 'name'`);
    }
    const blueprint = typeof args.blueprint === "string" && args.blueprint.trim() ? args.blueprint.trim() : "api";
    return brandify({
      description: CONTROL_PLANE_PROMPTS[1].description,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              `# Full-Stack Drippy Service Checklist: \`${svcName}\` (blueprint: \`${blueprint}\`)`,
              "",
              "1. Read `drippy://guide/fullstack` and `drippy://guide/sdk`.",
              `2. Call \`drippy.print\` with \`{ "blueprint": "${blueprint}", "dir": "./${svcName}", "name": "${svcName}" }\`.`,
              `3. In \`./${svcName}/service.blood\`:`,
              '   - Point `// @drippy.service assets="./dist"` at your Vite build output (`runWorkerFirst: false`).',
              '   - Use `scope="do"` on `@drippy.table` when single-DO SQLite suffices (zero D1 provisioning) or `scope="global"` for D1; never collide `shard="..."` with PK `id`.',
              '   - Ensure `@drippy.service auth="..."` uses `"required" | "public" | "optional"` (`"hmac"` is route-only with `verify_hmac`).',
              '   - Attach `/// @drippy.example` to every `/// @drippy.validate` route so `--strict` passes.',
              `4. Create \`./${svcName}/.dev.vars\` with plain single-line JSON (NO outer single quotes, snake_case \`read_only|standard|admin\`):`,
              '   `DRIPPY_API_KEYS=[{"token":"tok_dev_1","principal":"dev","scope":"admin","maxBudget":5000,"shards":["*"]}]`',
              "5. For browser SSE/WebSocket auth, mint `rtk1.` tickets via `POST /_auth/ws-ticket` (never pass raw API keys in URLs).",
              "6. Iterate with `drippy.build` (`fast: true`), build Vite into `./dist`, and run `drippy.verify` (`e2e: true`, `strict: true`, and `ui: true` for Playwright UI smoke).",
            ].join("\n"),
          },
        },
      ],
    });
  }

  if (name === "drippy.debug-verify-failure") {
    const errOut = typeof args.error_output === "string" ? args.error_output.trim() : "";
    if (!errOut) {
      throw new Error(`Prompt '${rawName}' requires non-empty argument 'error_output'`);
    }
    const lower = errOut.toLowerCase();
    const matchedHints = [];
    if (lower.includes("let mut") || lower.includes("expected") || lower.includes("as_bytes") || lower.includes("u8")) {
      matchedHints.push("- Blood syntax/type check: `let` is mutable by default (no `let mut`), `ctx.step` is `u8` (`0u8`/`1u8`), use `s.byte(i)` (not `s.as_bytes()`), dot-prefix `.Some`/`.None`/`.Ok`/`.Err`.");
    }
    if (lower.includes("drippy_db_") || lower.includes("drippy_kv_") || lower.includes("drippy_row_") || lower.includes("u32") || lower.includes("i64")) {
      matchedHints.push("- SDK width/shape check: `drippy_db_select` limit & `drippy_kv_put` TTL take `u32` (KV TTL `1..59` clamps to `60u32`); `drippy_json_i64`/`drippy_row_i64` return `Option<i64>`; use `drippy_row_*` for both `db_get` wrappers and flat `db_insert` rows.");
    }
    if (lower.includes("missing_tenant_effect") || lower.includes("@drippy.") || lower.includes("shard")) {
      matchedHints.push("- BloodSpec directive check: sharded routes require `/// @drippy.needs cf.Tenant`; `@drippy.service auth` only allows `required|public|optional`; `@drippy.table shard` column must not collide with PK `id`.");
    }
    if (lower.includes("dev.vars") || lower.includes("drippy_api_keys") || lower.includes("401") || lower.includes("403")) {
      matchedHints.push("- Auth/env check: `.dev.vars` JSON must NOT be wrapped in outer single quotes and `scope` must be exact snake_case (`read_only|standard|admin`).");
    }
    if (matchedHints.length === 0) {
      matchedHints.push("- Compare the failing line against `drippy://guide/traps` and `drippy://guide/sdk`, then re-run `drippy.build` (`fast: true`) followed by `drippy.verify` (`e2e: true`, `strict: true`).");
    }
    return brandify({
      description: CONTROL_PLANE_PROMPTS[2].description,
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: [
              "# Triage Drippy Build / Verify Failure",
              "",
              "## Raw Error Output",
              "```text",
              errOut.slice(0, 4000),
              "```",
              "",
              "## Targeted Checks",
              ...matchedHints,
              "",
              "## Authoritative References",
              "- Read `drippy://guide/traps` for Blood 0.0.25, BloodSpec, `.dev.vars`, and KV/DO pitfalls.",
              "- Read `drippy://guide/sdk` for exact `DrippyCtx`, `drippy_await`, and `drippy_db_*`/`drippy_row_*` signatures.",
              "- Read `drippy://guide/spec` for `@drippy.*` service/route directive grammar.",
            ].join("\n"),
          },
        },
      ],
    });
  }

  return null;
}

function classifyToolErrorHint(rawToolName, errorMessage) {
  const toolName = normalizeToolName(rawToolName);
  const scheme = String(rawToolName || "").startsWith("bloodworker.") ? "bloodworker" : "drippy";
  const msg = String(errorMessage || "");
  const lower = msg.toLowerCase();

  if (toolName === "bloodworker.doctor") {
    return {
      hint: "Install missing toolchain components (Node.js >= 20, Blood 0.0.25, wrangler, or Docker fallback) and re-run bloodworker doctor.",
      guide_uri: `${scheme}://guide/overview`,
    };
  }
  if (
    lower.includes("unknown blueprint") ||
    lower.includes("already exists (pass --force")
  ) {
    return {
      hint: "Choose one of the 5 live-wired blueprints (api, ledger, webhook-hub, realtime-room, rag-agent) or fabric, or pass force=true.",
      guide_uri: `${scheme}://guide/blueprints`,
    };
  }
  if (
    lower.includes("drippy_db_") ||
    lower.includes("drippy_kv_") ||
    lower.includes("drippy_r2_") ||
    lower.includes("drippy_row_") ||
    lower.includes("drippy_await") ||
    lower.includes("cap_denied") ||
    lower.includes("sql_")
  ) {
    return {
      hint: "Check exact Blood SDK signatures, u32/i64 integer widths, per-step ctx.effect_results reset, and drippy_row_* helpers.",
      guide_uri: `${scheme}://guide/sdk`,
    };
  }
  if (
    lower.includes("@drippy.") ||
    lower.includes("@bloodworker.") ||
    lower.includes("unknown directive") ||
    lower.includes("invalid @drippy") ||
    lower.includes("duplicate route") ||
    lower.includes("missing_tenant_effect") ||
    lower.includes("escapes service root")
  ) {
    return {
      hint: "Check BloodSpec directive syntax: @drippy.service auth allows required|public|optional (hmac is route-only with verify_hmac), and sharded routes require /// @drippy.needs cf.Tenant.",
      guide_uri: `${scheme}://guide/spec`,
    };
  }
  if (
    lower.includes("blood check") ||
    lower.includes("blood lint") ||
    lower.includes("blood test") ||
    lower.includes("let mut") ||
    lower.includes("as_bytes") ||
    lower.includes("wasm gzip size")
  ) {
    return {
      hint: "Inspect Blood 0.0.25 pitfalls (no let mut, ctx.step is u8, s.byte(i), dot-prefixed .Some/.None/.Ok/.Err, explicit u32/i64 widths).",
      guide_uri: `${scheme}://guide/traps`,
    };
  }
  if (
    toolName === "drippy.deploy" ||
    toolName === "drippy.secrets" ||
    lower.includes("secret") ||
    lower.includes("drippy_api_keys") ||
    lower.includes("bloodworker_api_keys") ||
    lower.includes("prod_destroy_refused")
  ) {
    return {
      hint: "Review Cloudflare cf CLI deploy flow, DRIPPY_API_KEYS / BLOODWORKER_API_KEYS JSON schema (plain JSON without outer single quotes in .dev.vars), and secret readiness.",
      guide_uri: `${scheme}://guide/deploy`,
    };
  }
  if (toolName === "drippy.verify" || toolName === "drippy.build") {
    return {
      hint: "Check Blood 0.0.25 & BloodSpec traps and verify all @drippy.validate routes have valid @drippy.example payloads.",
      guide_uri: `${scheme}://guide/traps`,
    };
  }
  return {
    hint: "Consult the BloodWorker BloodSpec guide for valid arguments, directives, and schemas.",
    guide_uri: `${scheme}://guide/spec`,
  };
}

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

    /** @type {Record<string, any>} */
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

function isFabricTarget(targetArg, explicitFabric = false) {
  if (explicitFabric) return true;
  if (!targetArg || typeof targetArg !== "string") return false;
  const resolved = path.resolve(targetArg);
  if (!fs.existsSync(resolved)) return false;
  const stat = fs.statSync(resolved);
  if (stat.isFile() && path.basename(resolved) === "fabric.blood") return true;
  if (
    stat.isDirectory() &&
    fs.existsSync(path.join(resolved, "fabric.blood")) &&
    !fs.existsSync(path.join(resolved, "service.blood"))
  ) {
    return true;
  }
  return false;
}

function probeBinaryVersion(candidates, args = ["--version"]) {
  for (const bin of candidates) {
    if (!bin) continue;
    try {
      const out = execFileSync(bin, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 3000,
      }).trim();
      return { installed: true, bin, version: out.split("\n")[0] || "detected" };
    } catch {
      // Try next candidate
    }
  }
  return { installed: false, bin: null, version: null };
}

function collectFallbackDoctorDiagnostics() {
  const nodeMajor = Number.parseInt((process.versions.node || "0").split(".")[0], 10);
  const nodeOk = Number.isFinite(nodeMajor) && nodeMajor >= 20;
  const bloodCandidates = [
    process.env.BLOOD_BIN,
    "blood",
    path.join(os.homedir(), ".blood", "bin", "blood"),
  ].filter(Boolean);
  const blood = probeBinaryVersion(bloodCandidates);
  const wrangler = probeBinaryVersion(["wrangler"]);
  const cf = probeBinaryVersion(["cf"]);
  const docker = probeBinaryVersion(["docker"]);
  const git = probeBinaryVersion(["git"]);

  const checks = [
    { name: "node", required: true, ok: nodeOk, version: process.version },
    { name: "blood", required: !docker.installed, ok: blood.installed, version: blood.version, bin: blood.bin },
    { name: "wrangler", required: false, ok: wrangler.installed, version: wrangler.version },
    { name: "cf", required: false, ok: cf.installed, version: cf.version },
    { name: "docker", required: false, ok: docker.installed, version: docker.version },
    { name: "git", required: false, ok: git.installed, version: git.version },
  ];

  const recommendations = [];
  if (!nodeOk) recommendations.push("Upgrade Node.js to >= 20.0.0.");
  if (!blood.installed) {
    recommendations.push(
      docker.installed
        ? "Install Blood 0.0.25 (`curl -fsSL https://blood-lang.org/install.sh | sh`) or pass `--docker` to compile inside the BloodWorker container."
        : "Install Blood 0.0.25 (`curl -fsSL https://blood-lang.org/install.sh | sh`) or install Docker for `--docker` builds."
    );
  }
  if (!wrangler.installed) {
    recommendations.push("Install Wrangler (`npm i -g wrangler`) for local workerd dev/E2E (pure Blood unit tests still run offline via `blood test --engine vm`).");
  }
  if (!cf.installed) {
    recommendations.push("Install Cloudflare `cf` CLI (`npm i -g cf`) for zero-manual-setup deploys.");
  }

  return {
    ok: nodeOk && (blood.installed || docker.installed),
    version: BLOODWORKER_VERSION,
    source: "mcp-fallback",
    platform: os.platform(),
    arch: os.arch(),
    checks,
    recommendations,
  };
}

const PATH_SEGMENT_ID_RE = /^[a-zA-Z0-9_.:-]{1,128}$/;

function isBlockedMetadataOrUnsafeHost(rawHostname) {
  const lower = String(rawHostname || "").toLowerCase().replace(/\.+$/, "");
  if (!lower) return true;
  const host = lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
  if (!host) return true;

  // Allow explicit loopback targets for local workerd testing
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") {
    return false;
  }

  // Block cloud metadata hosts and unspecified addresses
  if (
    host === "169.254.169.254" ||
    host === "169.254.170.2" ||
    host === "metadata.google.internal" ||
    host === "metadata.goog" ||
    host === "0.0.0.0" ||
    host === "::" ||
    host === "0:0:0:0:0:0:0:0"
  ) {
    return true;
  }

  // Block link-local IPv4 (169.254.0.0/16) and unspecified IPv4 (0.0.0.0/8)
  if (host.startsWith("169.254.") || host.startsWith("0.")) {
    return true;
  }

  // Block link-local IPv6 (fe80::/10) and ULA IPv6 (fc00::/7, incl. fd00::/8)
  if (/^fe[89ab][0-9a-f]:/.test(host) || /^f[cd][0-9a-f]{2}:/.test(host)) {
    return true;
  }

  // Block IPv4-mapped IPv6 targeting link-local/metadata or unspecified addresses
  if (
    host.startsWith("::ffff:169.254.") ||
    host.startsWith("::ffff:a9fe:") ||
    host === "::ffff:0.0.0.0" ||
    host === "::ffff:0:0" ||
    host.startsWith("::ffff:0.") ||
    /^::ffff:0:[0-9a-f]{1,4}$/.test(host)
  ) {
    return true;
  }

  return false;
}

export function validateRemoteBaseUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("base_url must be a non-empty http(s) URL");
  }
  if (/[\x00-\x1f\x7f\s]/.test(raw)) {
    throw new Error("base_url must not contain whitespace or control characters");
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid base_url '${raw}'`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported base_url protocol '${parsed.protocol}' (only http: and https: are allowed)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("base_url must not contain embedded username or password credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("base_url must not contain query string or fragment");
  }
  if (isBlockedMetadataOrUnsafeHost(parsed.hostname)) {
    throw new Error(`Refusing blocked metadata or unsafe host in base_url: '${parsed.hostname}'`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

export function validatePathSegmentId(val, label = "id") {
  if (typeof val !== "string" || !val) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (/[\x00-\x1f\x7f]/.test(val)) {
    throw new Error(`Invalid ${label}: control or NUL bytes are forbidden`);
  }
  if (val === "." || val === ".." || val.includes("..")) {
    throw new Error(`Invalid ${label}: path traversal '..' or '.' is forbidden`);
  }
  if (val.includes("/") || val.includes("\\") || val.includes("%")) {
    throw new Error(`Invalid ${label}: path separators '/', '\\\\', and '%' are forbidden`);
  }
  if (!PATH_SEGMENT_ID_RE.test(val)) {
    throw new Error(`Invalid ${label} '${val}' (must match /^[a-zA-Z0-9_.:-]{1,128}$/)`);
  }
  return val;
}

async function dispatchTool(rawName, args, opts = {}) {
  const deps = opts.deps || {};
  const name = normalizeToolName(rawName);

  if (name === "bloodworker.doctor") {
    const doctorOpts = {
      fix: Boolean(args.fix),
      smoke: Boolean(args.smoke),
      cwd: typeof args.target === "string" && args.target.trim() ? path.resolve(args.target) : process.cwd(),
      target: typeof args.target === "string" ? args.target : undefined,
      quiet: true,
      json: true,
    };
    if (deps.doctor) {
      if (typeof deps.doctor === "function") return await deps.doctor(doctorOpts);
      const fn =
        deps.doctor.runDoctor ||
        deps.doctor.diagnoseEnvironment ||
        deps.doctor.collectDiagnostics ||
        deps.doctor.doctor;
      if (typeof fn === "function") {
        return await fn(doctorOpts);
      }
    }
    try {
      const doctorMod = /** @type {Record<string, any>} */ (await import("./doctor.mjs"));
      const fn =
        doctorMod.runDoctor ||
        doctorMod.diagnoseEnvironment ||
        doctorMod.collectDiagnostics ||
        doctorMod.doctor ||
        doctorMod.default;
      if (typeof fn === "function") {
        return await fn(doctorOpts);
      }
    } catch (err) {
      if (err?.code !== "ERR_MODULE_NOT_FOUND") {
        throw err;
      }
    }
    return collectFallbackDoctorDiagnostics();
  }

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

  if (name === "drippy.build") {
    if (!args.target || typeof args.target !== "string") {
      throw new Error("drippy.build requires string argument 'target'");
    }
    const fast = Boolean(args.fast);
    const autoFabric = isFabricTarget(args.target, Boolean(args.fabric));
    if (autoFabric) {
      const mod = deps.fabric || (await import("./fabric.mjs"));
      if (typeof mod.buildFabricWorkspace !== "function") {
        throw new Error("cli/fabric.mjs does not export buildFabricWorkspace");
      }
      return await mod.buildFabricWorkspace(args.target, { quiet: true, fast });
    }
    const idx = deps.index || (await import("./index.mjs"));
    const res = idx.buildService(args.target, { quiet: true, fast });
    return {
      ok: true,
      service: res.spec?.name,
      version: res.spec?.version,
      fast: Boolean(res.fastMode),
      durationMs: res.durationMs,
      routes: res.spec?.routes?.length ?? 0,
      outDir: res.outDir,
      wasmOutPath: res.wasmOutPath,
      wasmBytes: res.wasmBytes,
      wasmGzipBytes: res.wasmGzipBytes,
      wasmBudgetBytes: res.wasmBudgetBytes,
      withinWasmBudget: res.withinWasmBudget,
    };
  }

  if (name === "drippy.verify") {
    if (!args.target || typeof args.target !== "string") {
      throw new Error("drippy.verify requires string argument 'target'");
    }
    const { buildBw22Envelope, extractVerifyReportDiagnostics } = await import("./bw22/interfaces.mjs");
    const formatThrownVerifyErr = (err, defaultFile = "fabric.blood") => {
      const msg = err instanceof Error ? err.message : String(err);
      const errCodeRaw = /** @type {any} */ (err)?.code;
      const isBlocked = errCodeRaw === "PEER_MISSING" || errCodeRaw === "MINIFLARE_UNAVAILABLE" || errCodeRaw === "BLOCKED";
      const bwCode =
        typeof errCodeRaw === "string" && /^BW_[A-Z0-9_]{3,60}$/.test(errCodeRaw)
          ? errCodeRaw
          : isBlocked
            ? "BW_VERIFY_BLOCKED"
            : "BW_VERIFY_FAILED";
      return buildBw22Envelope(
        { ok: false, status: isBlocked ? "BLOCKED" : "FAIL", error: msg },
        isBlocked ? "blocked" : "failed",
        [
          {
            code: bwCode,
            rule_id: null,
            service: null,
            operation: null,
            location: { file: defaultFile, line: /** @type {any} */ (err)?.lineNo || 1 },
            expected: "PASS",
            observed: msg,
            repair: "Inspect the failing service spec, Blood unit test, or workflow contract and re-run verify.",
            owner: isBlocked ? "release" : "implementation",
            retryable: false,
          },
        ]
      );
    };
    const autoFabric = isFabricTarget(args.target, Boolean(args.fabric));
    if (autoFabric) {
      const mod = deps.fabric || (await import("./fabric.mjs"));
      const runLive = typeof mod.verifyFabricWorkspaceLive === "function";
      if (runLive) {
        try {
          const liveRes = await mod.verifyFabricWorkspaceLive(args.target, {
            quiet: true,
            e2e: Boolean(args.e2e || args.ui),
            strict: Boolean(args.strict),
            ui: Boolean(args.ui),
            profile: typeof args.profile === "string" ? args.profile : undefined,
            target: typeof args.env === "string" ? args.env : undefined,
            runMutations: typeof args.mutations === "boolean" ? args.mutations : undefined,
          });
          const verdict = liveRes.ok ? "pass" : liveRes.report?.exitCode === 2 ? "blocked" : "failed";
          const diags = extractVerifyReportDiagnostics(liveRes, verdict, "fabric.blood");
          return buildBw22Envelope(
            {
              ...(liveRes.report || {}),
              ...liveRes,
              ok: liveRes.ok,
              status: liveRes.ok ? "PASS" : liveRes.report?.exitCode === 2 ? "BLOCKED" : "FAIL",
            },
            verdict,
            diags
          );
        } catch (err) {
          return formatThrownVerifyErr(err, "fabric.blood");
        }
      }
      if (typeof mod.verifyFabricWorkspace !== "function") {
        throw new Error("cli/fabric.mjs does not export verifyFabricWorkspace");
      }
      try {
        const statRes = await mod.verifyFabricWorkspace(args.target, {
          quiet: true,
          e2e: Boolean(args.e2e || args.ui),
          strict: Boolean(args.strict),
          ui: Boolean(args.ui),
        });
        const statVerdict = statRes.ok === false ? "failed" : "pass";
        const statDiags = extractVerifyReportDiagnostics(statRes, statVerdict, "fabric.blood");
        return buildBw22Envelope(statRes, statVerdict, statDiags);
      } catch (err) {
        return formatThrownVerifyErr(err, "fabric.blood");
      }
    }
    const idx = deps.index || (await import("./index.mjs"));
    const { report, reportPath } = idx.verifyService(args.target, {
      quiet: true,
      e2e: Boolean(args.e2e || args.ui),
      ui: Boolean(args.ui),
      strict: Boolean(args.strict),
      allowSqlFailureReport: true,
    });
    const svcVerdict = report.ok ? "pass" : "failed";
    const svcDiags = extractVerifyReportDiagnostics(report, svcVerdict, "service.blood");
    return buildBw22Envelope({ ...report, reportPath }, svcVerdict, svcDiags);
  }

  if (name === "bloodworker.plan") {
    const target = path.resolve(typeof args.target === "string" ? args.target : ".");
    const fabricCandidate = fs.existsSync(target) && fs.statSync(target).isFile()
      ? target
      : path.join(target, "fabric.blood");
    const hasBw22Workflow =
      fs.existsSync(fabricCandidate) &&
      /@(?:bloodworker|bw|drippy)\.(?:workflow|transition)\b/.test(fs.readFileSync(fabricCandidate, "utf8"));
    if (args.migrate_scan || hasBw22Workflow) {
      const { executeBw22Plan } = await import("./bw22/interfaces.mjs");
      let legacyEnvelope = undefined;
      if (!args.migrate_scan) {
        try {
          const { compileDesignIr } = await import("./design/ir.mjs");
          const { verifyDesignLock } = await import("./design/lock.mjs");
          const designIr = compileDesignIr(target, { strict: Boolean(args.strict) });
          const lock = verifyDesignLock(target, designIr, { requireApproved: false });
          legacyEnvelope = { designDigest: designIr.designDigest, lock, designIr };
        } catch {
          // executeBw22Plan surfaces structured BW-022 diagnostics
        }
      }
      return await executeBw22Plan(target, {
        surface: "mcp",
        fabric: isFabricTarget(target, Boolean(args.fabric)),
        migrateScan: Boolean(args.migrate_scan),
        strict: Boolean(args.strict),
        ...(legacyEnvelope ? { legacyEnvelope } : {}),
      });
    }
    const { compileDesignIr } = await import("./design/ir.mjs");
    const { verifyDesignLock } = await import("./design/lock.mjs");
    const { buildBw22Envelope } = await import("./bw22/interfaces.mjs");
    const designIr = compileDesignIr(target, { strict: Boolean(args.strict) });
    const lock = verifyDesignLock(target, designIr, { requireApproved: false });
    return buildBw22Envelope({ ok: true, designDigest: designIr.designDigest, lock, designIr }, "pass", []);
  }

  if (name === "bloodworker.capabilities") {
    const { listCapabilities } = await import("./capabilities/registry.mjs");
    return { ok: true, schemaVersion: "1.0.0", capabilities: listCapabilities() };
  }

  if (name === "bloodworker.diagnose") {
    const rootDir = path.resolve(typeof args.target === "string" ? args.target : ".");
    const { executeBw22Diagnose } = await import("./bw22/interfaces.mjs");
    return await executeBw22Diagnose(rootDir, typeof args.run_id === "string" ? args.run_id : "", {
      surface: "mcp",
    });
  }

  if (name === "bloodworker.scenario_run") {
    const { executeBw22ScenarioRun, buildBw22Envelope } = await import("./bw22/interfaces.mjs");
    const targetDir = typeof args.target === "string" ? path.resolve(args.target) : process.cwd();
    const scenarioId = String(args.scenario_id || "");
    if (args.run_id || scenarioId.startsWith("ALLOC-") || scenarioId.startsWith("T04-") || scenarioId.startsWith("T05-")) {
      return await executeBw22ScenarioRun(targetDir, scenarioId, {
        surface: "mcp",
        e2e: Boolean(args.e2e),
        ...(typeof args.seed === "number" ? { seed: args.seed } : {}),
        ...(typeof args.run_id === "string" ? { runId: args.run_id } : {}),
      });
    }
    const { runNamedScenario } = await import("./scenarios/runner.mjs");
    const res = await runNamedScenario(scenarioId, {
      ...(typeof args.seed === "number" ? { seed: args.seed } : {}),
      ...(typeof args.target === "string" ? { targetDir } : {}),
      json: true,
    });
    return buildBw22Envelope(res, res.ok ? "pass" : "failed", []);
  }

  if (name === "bloodworker.release_check") {
    const rootDir = path.resolve(typeof args.dir === "string" ? args.dir : ".");
    const runId = typeof args.run_id === "string" ? args.run_id : "";
    const target = typeof args.target === "string" ? args.target : "local";
    const { executeBw22ReleaseCheck } = await import("./bw22/interfaces.mjs");
    return await executeBw22ReleaseCheck(rootDir, runId, target, {
      surface: "mcp",
      simulateProd: Boolean(args.simulate_prod),
    });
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
    const rawMcpEnv = typeof args.env === "string" && args.env.trim() ? args.env.trim().toLowerCase() : "dev";
    const env = rawMcpEnv === "production" ? "prod" : rawMcpEnv;
    const canary = Boolean(args.canary);
    const verifiedRun = typeof args.verified_run === "string" ? args.verified_run.trim() : "";
    const { buildBw22Envelope, extractVerifyReportDiagnostics } = await import("./bw22/interfaces.mjs");
    const formatThrownDeployErr = (err) => {
      const msg = err instanceof Error ? err.message : String(err);
      const rawCode = /** @type {any} */ (err)?.code;
      const bwCode =
        typeof rawCode === "string" && /^BW_[A-Z0-9_]{3,60}$/.test(rawCode)
          ? rawCode
          : typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{2,56}$/.test(rawCode)
            ? `BW_${rawCode}`
            : "BW_DEPLOY_BLOCKED";
      return buildBw22Envelope(
        {
          ok: false,
          status: "BLOCKED",
          fabric: true,
          dry_run: dryRun,
          env,
          canary,
          ...(verifiedRun ? { verifiedRun } : {}),
          error: msg,
        },
        "blocked",
        [
          {
            code: bwCode,
            rule_id: null,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: /** @type {any} */ (err)?.lineNo || 1 },
            expected: "valid release manifest and target environment",
            observed: msg,
            repair: "Verify the fabric workspace and pass a valid env and verified_run ID.",
            owner: "release",
            retryable: false,
          },
        ]
      );
    };
    const autoFabric = isFabricTarget(args.target, Boolean(args.fabric));
    if (autoFabric) {
      const mod = deps.fabric || (await import("./fabric.mjs"));
      if (typeof mod.deployFabricWorkspace !== "function") {
        throw new Error("cli/fabric.mjs does not export deployFabricWorkspace");
      }
      if (verifiedRun) {
        try {
          const promoRes = await mod.deployFabricWorkspace(args.target, {
            env,
            dryRun,
            canary,
            verifiedRun,
            quiet: true,
          });
          const pVerdict = promoRes?.verdict || (promoRes?.ok === false ? "blocked" : "pass");
          const pDiags = Array.isArray(promoRes?.diagnostics)
            ? promoRes.diagnostics
            : extractVerifyReportDiagnostics(promoRes, pVerdict, "fabric.blood");
          return buildBw22Envelope(
            {
              ...(promoRes && typeof promoRes === "object" ? promoRes : {}),
              ok: promoRes?.ok !== false,
              status: promoRes?.ok === false ? (pVerdict === "failed" ? "FAIL" : "BLOCKED") : "PASS",
              fabric: true,
              dry_run: dryRun,
              env,
              canary,
              deploy: promoRes,
            },
            pVerdict,
            pDiags
          );
        } catch (err) {
          return formatThrownDeployErr(err);
        }
      }
      if (!dryRun) {
        const resolvedFabricRoot = path.resolve(args.target);
        const fabricBloodPath = fs.existsSync(resolvedFabricRoot) && fs.statSync(resolvedFabricRoot).isFile()
          ? resolvedFabricRoot
          : path.join(resolvedFabricRoot, "fabric.blood");
        if (
          (env === "prod" || env === "staging") &&
          fs.existsSync(fabricBloodPath) &&
          /@(?:bloodworker|bw|drippy)\.(?:workflow|transition)\b/.test(fs.readFileSync(fabricBloodPath, "utf8"))
        ) {
          return buildBw22Envelope(
            { ok: false, status: "BLOCKED", fabric: true, dry_run: dryRun, env, canary },
            "blocked",
            [
              {
                code: "BW_DEPLOY_VERIFIED_RUN_REQUIRED",
                rule_id: null,
                service: null,
                operation: null,
                location: { file: "fabric.blood", line: 1 },
                expected: "verified_run (<RUN_ID>)",
                observed: "missing",
                repair: "Pass verified_run referencing an immutable, freshly verified release manifest for staging/prod workflow fabrics.",
                owner: "release",
                retryable: false,
              },
            ]
          );
        }
        const pfTarget = env === "prod" ? "prod" : env === "staging" ? "staging" : "local";
        const pf = await checkReleasePreflight({ rootDir: resolvedFabricRoot, target: pfTarget });
        if (!pf.ok) {
          const diags = (pf.reasons || []).map((r) => ({
            code: `BW_${String(r).split(":")[0] || "PREFLIGHT_BLOCKED"}`,
            rule_id: null,
            service: null,
            operation: null,
            location: { file: "fabric.blood", line: 1 },
            expected: "PASS",
            observed: String(r),
            repair: "Run 'bloodworker verify --fabric --e2e' and ensure release preflight gates pass before deploy.",
            owner: pf.status === "FAIL" ? "implementation" : "release",
            retryable: false,
          }));
          return buildBw22Envelope(
            { ok: false, fabric: true, dry_run: dryRun, env, canary, preflight: pf },
            pf.status === "FAIL" ? "failed" : "blocked",
            diags
          );
        }
      }
      try {
        const deployResult = await mod.deployFabricWorkspace(args.target, {
          env,
          dryRun,
          canary,
          quiet: true,
        });
        const depVerdict = deployResult?.ok === false ? "failed" : "pass";
        const depDiags = extractVerifyReportDiagnostics(deployResult, depVerdict, "fabric.blood");
        return buildBw22Envelope(
          {
            ok: deployResult?.ok !== false,
            fabric: true,
            dry_run: dryRun,
            env,
            canary,
            deploy: deployResult,
          },
          depVerdict,
          depDiags
        );
      } catch (err) {
        return formatThrownDeployErr(err);
      }
    }
    const idx = deps.index || (await import("./index.mjs"));
    let preSpec = null;
    let serviceDir = null;
    try {
      const loaded = loadSpecFromTarget(args.target);
      preSpec = loaded.spec;
      serviceDir = loaded.serviceDir;
    } catch {
      // let verifyService surface parse errors cleanly
    }
    const hasLock = serviceDir ? fs.existsSync(path.join(serviceDir, ".bloodworker", "design.lock")) : false;
    const isGoverned = Boolean(preSpec?.profile === "verified" || hasLock);
    if (!dryRun && isGoverned && serviceDir) {
      const pfTarget = env === "prod" ? "prod" : env === "staging" ? "staging" : "local";
      const pf = await checkReleasePreflight({ rootDir: serviceDir, target: pfTarget });
      if (!pf.ok) {
        return { ok: false, dry_run: dryRun, env, canary, preflight: pf };
      }
    }
    const verified = idx.verifyService(args.target, {
      quiet: true,
      ...(isGoverned ? { recordEvidence: false } : {}),
    });
    if (!dryRun && !isGoverned) {
      const postHasLock = fs.existsSync(path.join(verified.build.spec.serviceDir, ".bloodworker", "design.lock"));
      if (verified.build.spec.profile === "verified" || postHasLock) {
        const pfTarget = env === "prod" ? "prod" : env === "staging" ? "staging" : "local";
        const pf = await checkReleasePreflight({
          rootDir: verified.build.spec.serviceDir,
          runId: verified.report?.runId,
          target: pfTarget,
        });
        if (!pf.ok) {
          return { ok: false, dry_run: dryRun, env, canary, preflight: pf };
        }
      }
    }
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
    const rawShardId = args.shard_id === undefined ? "default" : args.shard_id;
    const shardId = validatePathSegmentId(rawShardId, "shard_id");
    if (Array.isArray(args.outbox_rows)) {
      return triageDlqOutbox(args.outbox_rows, { shardId, source: "offline" });
    }
    if (args.base_url !== undefined && args.base_url !== null) {
      const baseUrl = validateRemoteBaseUrl(args.base_url);
      const url = `${baseUrl}/v1/shards/${encodeURIComponent(shardId)}/_mutations/outbox`;
      const fetchImpl = opts.fetch || globalThis.fetch;
      const headers = { Accept: "application/json" };
      if (args.auth_token) headers.Authorization = `Bearer ${args.auth_token}`;
      const res = await fetchImpl(url, { headers, redirect: "manual" });
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
        throw new Error(
          `Refusing HTTP ${res.status || "3xx"} redirect from ${url} (redirects are disabled to prevent Bearer credential forwarding)`
        );
      }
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
    const traceId = validatePathSegmentId(args.trace_id, "trace_id");
    let traceObj = args.trace && typeof args.trace === "object" ? { trace_id: traceId, ...args.trace } : null;
    if (!traceObj && args.base_url !== undefined && args.base_url !== null) {
      const baseUrl = validateRemoteBaseUrl(args.base_url);
      const url = `${baseUrl}/_traces/${encodeURIComponent(traceId)}`;
      const fetchImpl = opts.fetch || globalThis.fetch;
      const headers = { Accept: "application/json" };
      if (args.auth_token) headers.Authorization = `Bearer ${args.auth_token}`;
      const res = await fetchImpl(url, { headers, redirect: "manual" });
      if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
        throw new Error(
          `Refusing HTTP ${res.status || "3xx"} redirect from ${url} (redirects are disabled to prevent Bearer credential forwarding)`
        );
      }
      if (!res.ok) {
        throw new Error(`Failed to fetch trace '${traceId}' from ${url}: HTTP ${res.status}`);
      }
      traceObj = await res.json();
    }
    if (!traceObj) {
      traceObj = { trace_id: traceId, method: "GET", path: "/health", status: 200 };
    }
    const perim = deps.perimeter || (await import("./perimeter.mjs"));
    if (typeof perim.generateReplayBloodTest !== "function") {
      throw new Error("cli/perimeter.mjs does not export generateReplayBloodTest");
    }
    const generated = await perim.generateReplayBloodTest(traceObj, args.namespace || null);
    if (typeof generated === "string") {
      return { ok: true, trace_id: traceId, blood_test: generated };
    }
    return { ok: true, trace_id: traceId, ...generated };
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

  // JSON-RPC 2.0: any request object lacking an own defined `id` property is a notification (silent no-op).
  if (!hasId || method.startsWith("notifications/")) {
    return null;
  }

  if (method === "initialize") {
    return jsonRpcOk(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        prompts: { listChanged: false },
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
    return jsonRpcOk(id, {
      tools: [...CONTROL_PLANE_TOOLS, ...BLOODWORKER_CONTROL_PLANE_TOOLS, ...BLOODWORKER_V2_TOOLS],
    });
  }

  if (method === "resources/list") {
    return jsonRpcOk(id, { resources: CONTROL_PLANE_RESOURCES });
  }

  if (method === "resources/read") {
    const uri = params.uri;
    if (typeof uri !== "string" || !uri) {
      return jsonRpcErr(id, -32602, "resources/read requires params.uri");
    }
    if (uri === "drippy://llms-full" || uri === "bloodworker://llms-full") {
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
    if (uri.startsWith("drippy://guide/") || uri.startsWith("bloodworker://guide/")) {
      const prefix = uri.startsWith("bloodworker://guide/") ? "bloodworker://guide/" : "drippy://guide/";
      const topic = uri.slice(prefix.length);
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

  if (method === "prompts/list") {
    return jsonRpcOk(id, {
      prompts: [...CONTROL_PLANE_PROMPTS, ...BLOODWORKER_CONTROL_PLANE_PROMPTS],
    });
  }

  if (method === "prompts/get") {
    const promptName = params.name;
    if (typeof promptName !== "string" || !promptName) {
      return jsonRpcErr(id, -32602, "prompts/get requires params.name");
    }
    const promptArgs = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
    try {
      const rendered = renderPromptMessages(promptName, promptArgs);
      if (!rendered) {
        return jsonRpcErr(id, -32602, `Unknown prompt: ${promptName}`);
      }
      return jsonRpcOk(id, rendered);
    } catch (err) {
      return jsonRpcErr(id, -32602, err?.message || String(err));
    }
  }

  if (method === "tools/call") {
    const toolName = params.name;
    if (typeof toolName !== "string" || !toolName) {
      return jsonRpcErr(id, -32602, "tools/call requires params.name");
    }
    if (!isKnownControlPlaneTool(toolName)) {
      return jsonRpcErr(id, -32601, `Unknown tool: ${toolName}`);
    }
    const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
    try {
      const result = await dispatchTool(toolName, args, opts);
      const canonicalTool = normalizeToolName(toolName);
      const enforceOkError =
        canonicalTool === "drippy.verify" ||
        canonicalTool === "drippy.deploy" ||
        canonicalTool === "bloodworker.diagnose" ||
        canonicalTool === "bloodworker.scenario_run" ||
        canonicalTool === "bloodworker.release_check";
      const isFailed = enforceOkError && Boolean(result && typeof result === "object" && result.ok === false);
      return jsonRpcOk(id, {
        content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: isFailed,
      });
    } catch (err) {
      const errMsg = err?.message || String(err);
      const { hint, guide_uri } = classifyToolErrorHint(toolName, errMsg);
      return jsonRpcOk(id, {
        content: [{ type: "text", text: `${errMsg}\nHint: ${hint} (read ${guide_uri})` }],
        structuredContent: { ok: false, error: errMsg, hint, guide_uri },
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
      queue.then(() => resolve(undefined));
    });
  });

  return {
    rl,
    done,
    close: () => rl.close(),
  };
}
