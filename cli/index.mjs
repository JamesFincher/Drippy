import { execFileSync, spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { BLUEPRINT_NAMES, renderBlueprint } from "./blueprints.mjs";
import { compileFabricGraph } from "./bw22/compiler.mjs";
import { resolveVerdictExitCode } from "./bw22/contracts.mjs";
import { deriveObligationPlan, signAcceptedDesignLock } from "./bw22/rules.mjs";
import {
  buildBw22Envelope,
  executeBw22Diagnose,
  executeBw22Plan,
  executeBw22ReleaseCheck,
  executeBw22ScenarioRun,
  extractVerifyReportDiagnostics,
} from "./bw22/interfaces.mjs";
import { listCapabilities } from "./capabilities/registry.mjs";
import { cfLogin, detectCfCli } from "./cf-driver.mjs";
import { generateCloudflareConfigTs } from "./cloudflare-config.mjs";
import { formatDiagnostic } from "./design/diagnostics.mjs";
import { compileDesignIr, sha256Hex as designSha256Hex } from "./design/ir.mjs";
import { verifyDesignLock } from "./design/lock.mjs";
import { getOrCreateSigningKeyPair, isPathInsideRoot, resolveTrustDir } from "./evidence/signing.mjs";
import {
  beginVerificationRun,
  computeCandidateInventory,
  failVerificationRun,
  finalizeVerificationRun,
  loadCurrentDecision,
  loadRunEvidence,
  withFileLock,
} from "./evidence/store.mjs";
import { checkReleasePreflight } from "./evidence/preflight.mjs";
import { runNamedScenario } from "./scenarios/runner.mjs";
import {
  generateEngineBlood,
  generatePackageBlood,
  generatePackageLockBlood,
  generateTenantSealBlood,
  generateTestsAndMainBlood,
  getSpecFeatures,
} from "./codegen-blood.mjs";
import { verifyServiceSqlSync } from "./sql-verify.mjs";
import {
  extractWasmContracts,
  generateE2eTestMjs,
  generatePythonClient,
  generateTypeScriptClient,
} from "./codegen-contracts.mjs";
import {
  generateEnvDts,
  generateLocalWranglerJsonc,
  generateMigrationsSql,
  generateWorkerTs,
  generateWranglerJsonc,
} from "./codegen-worker.mjs";
import { diffServiceFiles } from "./diff.mjs";
import { syncDnsRecords, teardownPreviewDns } from "./dns.mjs";
import { DEFAULT_CACHE_VOLUME, DEFAULT_DOCKER_IMAGE, runInDocker, stripDockerFlags } from "./docker-runner.mjs";
import {
  ensureBloodVerifyPackageCached,
  findWasmLd,
  formatDoctorReport,
  resolveBloodBin,
  runDoctor,
} from "./doctor.mjs";
import {
  buildFabricWorkspace,
  deployFabricWorkspace,
  getFabricDevPlan,
  loadFabricAndSpecs,
  previewFabricWorkspace,
  printFabricWorkspace,
  verifyFabricWorkspace,
  verifyFabricWorkspaceLive,
} from "./fabric.mjs";
import {
  BLOOD_VERSION,
  BLOODWORKER_VERSION,
  GUIDE_TOPICS,
  GUIDE_TOPIC_NAMES,
  renderGuideList,
  renderGuideTopic,
  renderLlmsFullTxt,
  renderSkillMd,
  renderSpecMd,
} from "./guides.mjs";
import { startMcpStdioServer } from "./mcp-server.mjs";
import { parseBloodSpec, resolveServiceEntry } from "./parser.mjs";
import { generateReplayBloodTest, syncPerimeterResources } from "./perimeter.mjs";
import {
  deployServiceWithCf,
  destroyEnvResources,
  loadDeployState,
  planInfraDiff,
} from "./provision.mjs";
import { checkSecretReadiness, pushSecrets } from "./secrets.mjs";

const RUNTIME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "runtime");
const PROTOCOL_JSON = JSON.parse(fs.readFileSync(path.join(RUNTIME_DIR, "protocol.json"), "utf8"));
const WASM_BUDGET_LEAN_API = PROTOCOL_JSON.limits.WASM_GZIP_BUDGET_LEAN_API;
const WASM_BUDGET_STANDARD = PROTOCOL_JSON.limits.WASM_GZIP_BUDGET_STANDARD;
const WASM_BUDGET_KITCHEN_SINK = PROTOCOL_JSON.limits.WASM_GZIP_BUDGET_KITCHEN_SINK;

function computeWasmGzipBudgetBytes(spec, features) {
  const domainModules = [
    features.needsShard,
    features.needsCapAbi,
    features.needsState,
    features.needsPubSub,
    features.needsOauth,
    features.needsRpc,
    features.needsHttpGuard,
  ].filter(Boolean).length;
  if (domainModules >= 2) {
    return WASM_BUDGET_KITCHEN_SINK;
  }
  if (domainModules === 0 && (spec.bindings?.length || 0) === 0 && (spec.routes?.length || 0) <= 6) {
    return WASM_BUDGET_LEAN_API;
  }
  return WASM_BUDGET_STANDARD;
}

function computeRequiredWasmFeatureSets(features) {
  const sets = ["base", "docsUi"];
  if (features.needsShard) sets.push("shard");
  if (features.needsCapAbi) sets.push("capAbi");
  if (features.needsRpc) sets.push("rpc");
  if (features.needsOauth) sets.push("oauth");
  if (features.needsHttpGuard) sets.push("httpGuard");
  if (features.needsState) sets.push("state");
  if (features.needsPubSub) sets.push("pubsub");
  return sets;
}

function copyBloodRuntimeModule(fileName, destDir, namespace) {
  const srcPath = path.join(RUNTIME_DIR, "blood", fileName);
  const src = fs.readFileSync(srcPath, "utf8");
  const rewritten = src.replace(/^namespace\s+\S+/, `namespace ${namespace}`);
  fs.writeFileSync(path.join(destDir, fileName), rewritten);
}

function isInFabricWorkspace(serviceDir) {
  return (
    fs.existsSync(path.join(serviceDir, "fabric.blood")) ||
    fs.existsSync(path.join(serviceDir, "..", "fabric.blood")) ||
    fs.existsSync(path.join(serviceDir, "..", "..", "fabric.blood"))
  );
}

function copyWorkerRuntimeFiles(destDir, features, spec, _opts = {}) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const existing of fs.readdirSync(destDir)) {
    if (existing.endsWith(".ts")) fs.unlinkSync(path.join(destDir, existing));
  }
  const files = [
    "blood-abi.generated.ts",
    "wasm-modules.d.ts",
    "auth.ts",
    "http.ts",
    "wasm-bridge-core.ts",
    "service-do.ts",
  ];
  const hasSqlDriver =
    (spec.tables || []).length > 0 ||
    (spec.bindings || []).some((b) => b.kind === "d1" || b.kind === "hyperdrive");
  if (hasSqlDriver) files.push("service-sql-driver.ts");
  const hasExternalBindings = (spec.bindings || []).some((b) =>
    b.kind === "kv" ||
    b.kind === "r2" ||
    b.kind === "queue" ||
    b.kind === "ai" ||
    b.kind === "vectorize" ||
    b.kind === "workflow" ||
    b.kind === "images" ||
    b.kind === "analytics_engine"
  );
  if (hasExternalBindings || features.needsPubSub || features.needsState) {
    files.push("r2-presign.ts", "service-bindings.ts");
  }
  if (hasExternalBindings || fs.existsSync(path.join(path.dirname(destDir), "ext"))) {
    files.push("jobs.ts");
  }
  if (features.needsRpc) files.push("fabric-rpc.ts", "service-rpc-driver.ts");
  if (features.needsShard) files.push("shard-do.ts", "mutations-router.ts");
  if (features.needsState) files.push("cf-state.ts");
  if (features.needsPubSub) files.push("cf-pubsub.ts");
  if (spec.mcpConfig?.oauth) files.push("mcp-oauth.ts");
  for (const f of files) {
    fs.copyFileSync(path.join(RUNTIME_DIR, "worker", f), path.join(destDir, f));
  }
}

function copyExtEscapeHatches(serviceDir, outDir) {
  const extSrc = path.join(serviceDir, "ext");
  const extDest = path.join(outDir, "ext");
  fs.rmSync(extDest, { recursive: true, force: true });
  if (!fs.existsSync(extSrc) || !fs.statSync(extSrc).isDirectory()) return;
  const extRootReal = fs.realpathSync(extSrc);
  fs.mkdirSync(extDest, { recursive: true });
  const walk = (srcDir, destDir) => {
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      const fullSrc = path.join(srcDir, entry.name);
      const fullDest = path.join(destDir, entry.name);
      const realSrc = fs.realpathSync(fullSrc);
      const rel = path.relative(extRootReal, realSrc);
      if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
      if (entry.isDirectory()) {
        fs.mkdirSync(fullDest, { recursive: true });
        walk(fullSrc, fullDest);
      } else if (entry.isFile() && /\.(?:ts|mts|js|mjs)$/i.test(entry.name)) {
        fs.copyFileSync(fullSrc, fullDest);
      }
    }
  };
  walk(extSrc, extDest);
}

function validateQueueConsumerHandlers(spec, serviceDir) {
  const extRoot = path.resolve(serviceDir, "ext");
  for (const qc of spec.queueConsumers || []) {
    if (!qc?.handler) continue;
    const directPath = path.join(serviceDir, qc.handler);
    const hasExt = /\.(?:ts|mjs|js)$/.test(qc.handler);
    const candidates = hasExt
      ? [directPath]
      : [directPath, `${directPath}.ts`, `${directPath}.mjs`, `${directPath}.js`];
    const existing = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    if (!existing) {
      throw new Error(`@bloodworker.on_queue handler "${qc.handler}" not found at ${directPath}`);
    }
    const extRootReal = fs.realpathSync(extRoot);
    const handlerReal = fs.realpathSync(existing);
    const rel = path.relative(extRootReal, handlerReal);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(
        `@bloodworker.on_queue handler "${qc.handler}" resolves outside ext/ directory (${handlerReal})`
      );
    }
  }
}

function validateWorkflowHandlers(spec, serviceDir) {
  const extRoot = path.resolve(serviceDir, "ext");
  for (const b of spec.bindings || []) {
    if (b?.kind !== "workflow") continue;
    const relHandler = b.handler || "ext/workflows.ts";
    const directPath = path.join(serviceDir, relHandler);
    const hasExt = /\.(?:ts|mts|mjs|js)$/.test(relHandler);
    const candidates = hasExt
      ? [directPath]
      : [directPath, `${directPath}.ts`, `${directPath}.mts`, `${directPath}.mjs`, `${directPath}.js`];
    const existing = candidates.find((p) => fs.existsSync(p) && fs.statSync(p).isFile());
    if (!existing) {
      throw new Error(
        `@bloodworker.binding kind="workflow" name="${b.name}" handler "${relHandler}" not found at ${directPath} (export class ${b.className} extends WorkflowEntrypoint there)`
      );
    }
    const extRootReal = fs.realpathSync(extRoot);
    const handlerReal = fs.realpathSync(existing);
    const rel = path.relative(extRootReal, handlerReal);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(
        `@bloodworker.binding kind="workflow" name="${b.name}" handler "${relHandler}" resolves outside ext/ directory (${handlerReal})`
      );
    }
    const src = stripCommentsPreserveStrings(fs.readFileSync(existing, "utf8"));
    const clsEsc = String(b.className || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const exportRe = new RegExp(
      `\\bexport\\s+(?:class|const|let|var|function)\\s+${clsEsc}\\b|\\bexport\\s*\\{[^}]*\\b(?:[a-zA-Z_$][a-zA-Z0-9_$]*\\s+as\\s+)?${clsEsc}\\b`
    );
    if (clsEsc && !exportRe.test(src)) {
      throw new Error(
        `@bloodworker.binding kind="workflow" name="${b.name}" expects concrete named export "${b.className}" in ${relHandler}`
      );
    }
  }
}

export { findWasmLd, resolveBloodBin };

function syncServiceMigrations(
  serviceDir,
  migrationsDir,
  generatedInitSql,
  hasGeneratedTables = /\bCREATE\s+TABLE\b/i.test(generatedInitSql || "")
) {
  fs.mkdirSync(migrationsDir, { recursive: true });
  fs.writeFileSync(path.join(migrationsDir, "0001_init.sql"), generatedInitSql);

  const keptFiles = new Set(["0001_init.sql"]);
  const userMigrationsDir = path.join(serviceDir, "migrations");
  let dirLstat = null;
  try {
    dirLstat = fs.lstatSync(userMigrationsDir);
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
  }
  if (dirLstat && (dirLstat.isSymbolicLink() || dirLstat.isDirectory())) {
    const serviceDirReal = fs.realpathSync(serviceDir);
    let userMigRootReal;
    try {
      userMigRootReal = fs.realpathSync(userMigrationsDir);
    } catch {
      throw new Error(`User migrations directory '${userMigrationsDir}' is a broken symlink`);
    }
    const rootRel = path.relative(serviceDirReal, userMigRootReal);
    if (rootRel.startsWith("..") || path.isAbsolute(rootRel)) {
      throw new Error(
        `User migrations directory '${userMigrationsDir}' escapes service root (symlink traversal rejected)`
      );
    }
    if (fs.statSync(userMigRootReal).isDirectory()) {
      const sqlFiles = fs
        .readdirSync(userMigRootReal)
        .filter((name) => name.endsWith(".sql"))
        .sort();
      for (const name of sqlFiles) {
        const fullSrc = path.join(userMigRootReal, name);
        const lstat = fs.lstatSync(fullSrc);
        if (lstat.isDirectory()) continue;
        let realSrc;
        try {
          realSrc = fs.realpathSync(fullSrc);
        } catch {
          throw new Error(`Migration '${name}' is a broken symlink outside migrations/ directory`);
        }
        const rel = path.relative(userMigRootReal, realSrc);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
          throw new Error(`Migration '${name}' escapes migrations/ directory (symlink traversal rejected)`);
        }
        if (!fs.statSync(realSrc).isFile()) continue;
        if (name === "0001_init.sql" && hasGeneratedTables) {
          throw new Error(
            "Refusing to overwrite auto-generated 0001_init.sql with migrations/0001_init.sql; put additive migrations in 0002_*.sql or later"
          );
        }
        fs.copyFileSync(realSrc, path.join(migrationsDir, name));
        keptFiles.add(name);
      }
    }
  }

  for (const existing of fs.readdirSync(migrationsDir)) {
    if (existing.endsWith(".sql") && !keptFiles.has(existing)) {
      fs.unlinkSync(path.join(migrationsDir, existing));
    }
  }
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "force",
  "dry-run",
  "ai-search",
  "allow-breaking",
  "e2e",
  "ui",
  "strict",
  "fabric",
  "infra",
  "canary",
  "skip-secret-check",
  "confirm-prod",
  "generate-approval-secret",
  "teardown",
  "fast",
  "release",
  "remote",
  "version",
  "help",
  "fix",
  "smoke",
  "docker",
  "devcontainer",
  "mutations",
  "simulate-prod",
  "migrate-scan",
  "skip-preflight",
  "adopt-existing-migrations",
  "resumable",
  "vectorize",
  "memory",
  "guard",
  "dead",
  "h",
]);

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-h") {
      flags.help = true;
      continue;
    }
    if (a === "-v") {
      flags.version = true;
      continue;
    }
    if (a.startsWith("--no-") && a.length > 5) {
      flags[a.slice(5)] = false;
      continue;
    }
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        const k = a.slice(2, eq);
        const v = a.slice(eq + 1);
        flags[k] = v === "true" ? true : v === "false" ? false : v;
      } else {
        const key = a.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (i + 1 < args.length && !args[i + 1].startsWith("--")) {
          const next = args[++i];
          flags[key] = next === "true" ? true : next === "false" ? false : next;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function copyExtraBloodModules(serviceDir, bloodPkgDir) {
  for (const existing of fs.readdirSync(bloodPkgDir)) {
    if (existing.startsWith("mod_") && existing.endsWith(".blood")) {
      fs.unlinkSync(path.join(bloodPkgDir, existing));
    }
  }
  const stagedModules = [];
  const srcDir = path.join(serviceDir, "src");
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) return stagedModules;
  for (const entry of fs.readdirSync(srcDir).sort()) {
    if (entry.endsWith(".blood")) {
      const stagedName = `mod_${entry}`;
      const srcPath = path.join(srcDir, entry);
      fs.copyFileSync(srcPath, path.join(bloodPkgDir, stagedName));
      stagedModules.push({ stagedName, sourcePath: srcPath });
    }
  }
  return stagedModules;
}

function stripBloodCommentsPreserveStrings(source) {
  let out = "";
  let inStr = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];
    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += "\n";
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      } else if (ch === "\n") {
        out += "\n";
      }
      continue;
    }
    if (inStr) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
}

function validateStaticRpcCalls(spec, source, serviceFile, serviceDir, opts = {}) {
  const filesToScan = [{ file: serviceFile, text: source }];
  const extraSrcDir = path.join(serviceDir, "src");
  if (fs.existsSync(extraSrcDir) && fs.statSync(extraSrcDir).isDirectory()) {
    for (const entry of fs.readdirSync(extraSrcDir).sort()) {
      if (entry.endsWith(".blood")) {
        const p = path.join(extraSrcDir, entry);
        filesToScan.push({ file: p, text: fs.readFileSync(p, "utf8") });
      }
    }
  }
  const declaredBindings = new Set([
    ...(spec.serviceDeps || []).map((d) => d.binding).filter(Boolean),
    ...((opts.allowedRpcBindings && typeof opts.allowedRpcBindings[Symbol.iterator] === "function")
      ? opts.allowedRpcBindings
      : []),
  ]);
  const enforceBindingCheck =
    Boolean(opts.allowedRpcBindings) ||
    (spec.serviceDeps || []).length > 0 ||
    !isInFabricWorkspace(serviceDir);
  const rpcCallRe = /\b(bw_rpc_mutate|bw_rpc_query)\s*\(\s*"([^"]+)"\s*,\s*"([^"]*)"/g;
  for (const item of filesToScan) {
    const stripped = stripBloodCommentsPreserveStrings(item.text);
    rpcCallRe.lastIndex = 0;
    let m;
    while ((m = rpcCallRe.exec(stripped)) !== null) {
      const fnName = m[1];
      const bindingName = m[2];
      const actionStr = m[3];
      if (/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\//i.test(actionStr)) {
        const barePath = actionStr.replace(/^[A-Z]+\s+/i, "");
        throw new Error(
          `Invalid RPC action '${actionStr}' in ${fnName}("${bindingName}", ...) (${item.file}): ` +
            `pass bare path '${barePath}' without an HTTP method prefix (the method is derived from ${fnName} and the target route).`
        );
      }
      if (/^https?:\/\//i.test(actionStr)) {
        throw new Error(
          `Invalid RPC action '${actionStr}' in ${fnName}("${bindingName}", ...) (${item.file}): ` +
            `pass a relative route path (e.g. '/v1/...') over Cloudflare Service Bindings instead of a public URL.`
        );
      }
      if (actionStr.includes("?")) {
        const barePath = actionStr.split("?")[0];
        throw new Error(
          `Invalid RPC action '${actionStr}' in ${fnName}("${bindingName}", ...) (${item.file}): ` +
            `query strings ('?') are forbidden in RPC action paths; pass bare path '${barePath}' and supply query fields in the JSON payload.`
        );
      }
      if (!actionStr || !actionStr.startsWith("/") || /\s/.test(actionStr)) {
        throw new Error(
          `Invalid RPC action '${actionStr}' in ${fnName}("${bindingName}", ...) (${item.file}): ` +
            `expected a non-empty relative path starting with '/' (e.g. '/v1/items') with no whitespace.`
        );
      }
      if (enforceBindingCheck && !declaredBindings.has(bindingName)) {
        throw new Error(
          `Undeclared RPC binding '${bindingName}' in ${fnName}("${bindingName}", "${actionStr}", ...) (${item.file}): ` +
            `declare binding '${bindingName}' via @bloodworker.use or a fabric.blood @bloodworker.edge.`
        );
      }
    }
  }
}

function stripCommentsPreserveStrings(src) {
  let out = "";
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < n) {
        const c = src[i];
        out += c;
        if (c === "\\" && i + 1 < n) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i + 1 < n && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function validateStaticHostUtilUsage(source, serviceFile) {
  // Catch silent bug: bw_now_iso() returns {"now_iso": "...", "now_ms": ...} (NOT "iso").
  // Strip comments first and scope to effect_result / now_iso result variables so unrelated
  // bw_json_str(ctx.body, "iso") calls are never rejected.
  const stripped = stripCommentsPreserveStrings(source);
  if (!/\bbw_now_iso\s*\(/.test(stripped)) return;
  const suspiciousIsoRe =
    /\bbw_json_str\s*\(\s*([^,\n]*(?:effect_result|now_iso|now_r|now_res|time_res|clock_res)[^,\n]*),\s*"iso"\s*\)/;
  if (suspiciousIsoRe.test(stripped)) {
    throw new Error(
      `Build-time HOST_UTILS key mismatch in ${serviceFile}: bw_now_iso() returns {"now_iso":"...","now_ms":...}, not {"iso":"..."}. ` +
        `Use bw_now_iso_str(res) (or bw_json_str(res, "now_iso")) instead of bw_json_str(..., "iso").`
    );
  }
}

function collectExtSourceFilesRecursive(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectExtSourceFilesRecursive(full, out);
    } else if (entry.isFile() && /\.(?:ts|mts|js|mjs)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

export function auditExtEscapeHatches(outDir, { strict = false } = {}) {
  const extDir = path.join(outDir, "ext");
  const errors = [];
  const warnings = [];
  if (!fs.existsSync(extDir) || !fs.statSync(extDir).isDirectory()) {
    return { ok: true, filesChecked: 0, errors, warnings };
  }
  const allFiles = collectExtSourceFilesRecursive(extDir);
  if (allFiles.length === 0) {
    return { ok: true, filesChecked: 0, errors, warnings };
  }

  for (const filePath of allFiles) {
    const rel = path.relative(outDir, filePath);
    const src = fs.readFileSync(filePath, "utf8");
    const stripComments = stripCommentsPreserveStrings(src);

    // 1. Unverified cf-access-authenticated-user-email header trust (spoofable without JWT verification)
    if (
      /cf-access-authenticated-user-email/i.test(stripComments) &&
      !/cf-access-jwt-assertion|verifyJwt|jwks/i.test(stripComments)
    ) {
      const msg = `[EXT_UNVERIFIED_CF_ACCESS_EMAIL] ${rel}: trusting 'cf-access-authenticated-user-email' without verifying 'cf-access-jwt-assertion' JWT is spoofable; use /_auth/session or JWKS verification.`;
      if (strict) errors.push(msg);
      else warnings.push(msg);
    }

    // 2. Bridging BLOODWORKER_API_KEYS admin tokens from browser cookies/headers inside ext middleware
    if (
      /BLOODWORKER_API_KEYS/.test(stripComments) &&
      /Authorization/i.test(stripComments) &&
      /Bearer/i.test(stripComments)
    ) {
      const msg = `[EXT_ADMIN_TOKEN_BRIDGE] ${rel}: injecting BLOODWORKER_API_KEYS Bearer credentials inside ext/ middleware bypasses least-privilege auth; use native /_auth/session (bw_session) instead.`;
      if (strict) errors.push(msg);
      else warnings.push(msg);
    }

    // 3. Returning HTTP 206 Partial Content without Content-Range (breaks Safari/HTML5 media scrubbing)
    if (/\bstatus\s*:\s*206\b/.test(stripComments) && !/Content-Range/i.test(stripComments)) {
      const msg = `[EXT_PARTIAL_CONTENT_MISSING_RANGE] ${rel}: returning HTTP 206 without a 'Content-Range' header breaks browser media scrubbing; use bw_r2_stream_resp() or emit Content-Range.`;
      if (strict) errors.push(msg);
      else warnings.push(msg);
    }

    // 4. External fetch inside ctx.waitUntil (30s Cloudflare cutoff warning)
    if (/\.waitUntil\s*\([\s\S]{0,400}\bfetch\s*\(/.test(stripComments)) {
      warnings.push(
        `[EXT_WAITUNTIL_FETCH_30S_LIMIT] ${rel}: outbound fetch() inside ctx.waitUntil() is hard-killed by Cloudflare ~30s after response completion; use @bloodworker.on_queue or verifySignedJobCallback() for >30s jobs.`
      );
    }
  }

  // Type-check ext/**/*.ts against generated env.generated.d.ts when local tsc is available
  const tsFiles = allFiles.filter((f) => /\.(?:ts|mts)$/i.test(f));
  const pkgRoot = path.resolve(RUNTIME_DIR, "..");
  const tscBin = path.join(pkgRoot, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
  if (tsFiles.length > 0 && fs.existsSync(tscBin)) {
    const tmpTsCfg = path.join(outDir, ".bw-ext-tsconfig.json");
    try {
      const extGlob = tsFiles.map((f) => path.relative(outDir, f));
      const dtsFiles = [];
      if (fs.existsSync(path.join(outDir, "env.generated.d.ts"))) dtsFiles.push("env.generated.d.ts");
      const cfTypesDir = path.join(pkgRoot, "node_modules", "@cloudflare", "workers-types");
      const tscCfg = {
        compilerOptions: {
          target: "ES2022",
          lib: ["ES2022"],
          module: "ESNext",
          moduleResolution: "bundler",
          noEmit: true,
          strict: false,
          strictNullChecks: true,
          skipLibCheck: true,
          ...(fs.existsSync(cfTypesDir) ? { types: [cfTypesDir] } : {}),
        },
        files: [...dtsFiles, ...extGlob],
      };
      fs.writeFileSync(tmpTsCfg, JSON.stringify(tscCfg, null, 2), "utf8");
      const res = spawnSync(tscBin, ["-p", tmpTsCfg, "--noEmit"], {
        cwd: outDir,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
      });
      if (res.status !== 0) {
        const out = `${res.stdout || ""}\n${res.stderr || ""}`.trim().slice(0, 1200);
        const msg = `[EXT_TYPECHECK_FAILED] TypeScript check failed on ext/*.ts:\n${out}`;
        if (strict) errors.push(msg);
        else warnings.push(msg);
      }
    } finally {
      try {
        if (fs.existsSync(tmpTsCfg)) fs.unlinkSync(tmpTsCfg);
      } catch {}
    }
  }

  return { ok: errors.length === 0, filesChecked: allFiles.length, errors, warnings };
}

const BLOOD_FUZZ_ARG_RE = /^(?:[1-9]\d*|[1-9]\d*s)$/;
const MAX_BLOOD_REPLAY_TOKEN_BYTES = 65536;

/**
 * Validates a Blood 0.0.30 deterministic replay token structurally per `std.tape.decode_token`:
 * `bt1_<dec_len>_<len UTF-8 bytes without NUL/CR/LF>_<dec_seed>(?:_(?:[0-9]+|z[1-9][0-9]*))*`
 */
export function isValidBloodReplayToken(raw) {
  if (typeof raw !== "string") return false;
  if (!raw.startsWith("bt1_") || raw.includes("\0") || raw.includes("\r") || raw.includes("\n")) return false;
  const buf = new TextEncoder().encode(raw);
  if (buf.length < 10 || buf.length > MAX_BLOOD_REPLAY_TOKEN_BYTES) return false;
  const lenStart = 4;
  let lenEnd = lenStart;
  while (lenEnd < buf.length && buf[lenEnd] >= 48 && buf[lenEnd] <= 57) lenEnd++;
  if (lenEnd === lenStart || lenEnd >= buf.length || buf[lenEnd] !== 95) return false; // '_'
  const dec = new TextDecoder();
  const suiteByteLen = Number.parseInt(dec.decode(buf.subarray(lenStart, lenEnd)), 10);
  if (!Number.isSafeInteger(suiteByteLen) || suiteByteLen < 1) return false;
  const suiteStart = lenEnd + 1;
  const suiteEnd = suiteStart + suiteByteLen;
  if (suiteEnd >= buf.length || buf[suiteEnd] !== 95) return false;
  const tail = dec.decode(buf.subarray(suiteEnd + 1));
  return /^[0-9]+(?:_(?:[0-9]+|z[1-9][0-9]*))*$/.test(tail);
}

function shellSingleQuote(str) {
  return `'${String(str).replace(/'/g, `'\\''`)}'`;
}

export function extractBloodReplayTokens(output) {
  if (typeof output !== "string" || !output) return [];
  const runnerTokens = [];
  const otherTokens = [];
  const seen = new Set();
  const pushToken = (tok, isRunner) => {
    if (!isValidBloodReplayToken(tok) || seen.has(tok)) return;
    seen.add(tok);
    if (isRunner) runnerTokens.push(tok);
    else otherTokens.push(tok);
  };

  // 1. Prioritize direct `blood test --replay <token>` runner hints (which match seeded test roots)
  const runnerRe = /--replay\s+(?:'([^'\r\n\0]+)'|"([^"\r\n\0]+)"|(bt1_[^\s'"\r\n\0]+))/g;
  let rm;
  while ((rm = runnerRe.exec(output)) !== null) {
    const cand = (rm[1] ?? rm[2] ?? rm[3] ?? "").replace(/[.,;:]+$/, "");
    pushToken(cand, true);
  }

  // 2. Quoted tokens anywhere (supports spaces, `@`, `()`, `/` in test names)
  const quotedRe = /['"](bt1_[^'"\r\n\0]+)['"]/g;
  let qm;
  while ((qm = quotedRe.exec(output)) !== null) {
    pushToken(qm[1], false);
  }

  // 3. Bare whitespace-delimited tokens
  const bareRe = /(?:^|[\s(])(bt1_[^\s'")\]\r\n\0]+)/g;
  let bm;
  while ((bm = bareRe.exec(output)) !== null) {
    const cand = bm[1].replace(/[.,;:]+$/, "");
    pushToken(cand, false);
  }

  return [...runnerTokens, ...otherTokens];
}

export function validateBloodVerifyFlags(opts = {}) {
  if (opts.fuzz !== undefined && opts.fuzz !== false && typeof opts.fuzz !== "string" && typeof opts.fuzz !== "number") {
    throw new Error("Flag '--fuzz' requires a value (e.g. '--fuzz 5s' or '--fuzz 100')");
  }
  if (opts.replay !== undefined && opts.replay !== false && typeof opts.replay !== "string") {
    throw new Error("Flag '--replay' requires a deterministic Blood replay token starting with 'bt1_'");
  }
  const fuzz = typeof opts.fuzz === "string" ? opts.fuzz.trim() : typeof opts.fuzz === "number" ? String(opts.fuzz) : "";
  const replay = typeof opts.replay === "string" ? opts.replay.trim() : "";
  const guard = Boolean(opts.guard);
  if (opts.fuzz !== undefined && opts.fuzz !== false && !BLOOD_FUZZ_ARG_RE.test(fuzz)) {
    throw new Error(
      `Invalid --fuzz value '${opts.fuzz}' (expected positive candidate count like '100' or duration like '5s')`
    );
  }
  if (opts.replay !== undefined && opts.replay !== false && !isValidBloodReplayToken(replay)) {
    throw new Error(
      `Invalid --replay token '${opts.replay}' (expected a valid Blood 0.0.30 'bt1_<len>_<suite>_<seed>...' replay token)`
    );
  }
  if (fuzz && replay) {
    throw new Error("Cannot combine --fuzz and --replay in the same verify run; pass one at a time");
  }
  if (guard && replay) {
    throw new Error("Cannot combine --guard and --replay in the same verify run; run them separately");
  }
  return { fuzz: fuzz || null, replay: replay || null, guard };
}

function parseJsonBestEffort(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function formatBloodCheckError(checkJson, rawOut) {
  if (checkJson && Array.isArray(checkJson.diagnostics) && checkJson.diagnostics.length > 0) {
    const items = checkJson.diagnostics.map((d, idx) => `  [${idx + 1}] ${typeof d === "string" ? d : JSON.stringify(d)}`);
    return `blood check (--all-errors) found ${checkJson.diagnostics.length} error(s):\n${items.join("\n")}`;
  }
  if (checkJson && checkJson.message) {
    return `blood check failed (${checkJson.error || "error"}): ${checkJson.message}`;
  }
  return `blood check failed:\n${String(rawOut || "").trim()}`;
}

function formatBloodLintError(lintJson, rawOut) {
  const findings = Array.isArray(lintJson?.findings) ? lintJson.findings : [];
  const hasFixable = findings.some((f) => Boolean(f?.fixable));
  const lines = findings.map((f) => {
    const loc = f?.span?.file ? `${f.span.file}:${f.span.line ?? 0}` : f?.def_name || "unknown";
    const fixNote = f?.fixable ? " [fixable]" : "";
    return `  - [${f?.severity || "warning"}] ${f?.rule || "lint"} (${loc}): ${f?.message || ""}${fixNote}`;
  });
  const hint = hasFixable ? "\n  Hint: run 'bloodworker lint --fix' (or 'bloodworker verify --fix') to auto-repair fixable copy/clone lints." : "";
  if (lines.length > 0) {
    return `blood lint reported ${lintJson.count ?? lines.length} finding(s):\n${lines.join("\n")}${hint}`;
  }
  return `blood lint failed:\n${String(rawOut || "").trim()}${hint}`;
}

function runBloodCheckAndLint({
  bloodBin,
  bloodPkgDir,
  env = process.env,
  strict = false,
  checkDead = false,
  userFiles = ["service.blood"],
}) {
  const chkRes = spawnSync(bloodBin, ["--all-errors", "--json", "check"], {
    cwd: bloodPkgDir,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const chkRaw = (chkRes.stdout || chkRes.stderr || "").trim();
  const checkJson = parseJsonBestEffort(chkRes.stdout) || parseJsonBestEffort(chkRes.stderr);
  const chkStatus = chkRes.error ? 1 : chkRes.status ?? 1;
  if (chkStatus !== 0 || !checkJson || !checkJson.ok || (Array.isArray(checkJson.diagnostics) && checkJson.diagnostics.length > 0)) {
    throw new Error(formatBloodCheckError(checkJson, chkRaw || chkRes.error?.message || ""));
  }

  const lintRes = spawnSync(bloodBin, ["lint", "--json"], {
    cwd: bloodPkgDir,
    env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const lintRaw = (lintRes.stdout || lintRes.stderr || "").trim();
  const lintJson = parseJsonBestEffort(lintRes.stdout) || parseJsonBestEffort(lintRes.stderr);
  const lintStatus = lintRes.error ? 1 : lintRes.status ?? 1;
  if (!lintJson) {
    if (lintStatus !== 0) throw new Error(`blood lint failed:\n${lintRaw || lintRes.error?.message || ""}`);
  } else {
    const lintFatal = (lintJson.errors || 0) + (lintJson.warnings || 0);
    if (lintStatus !== 0 || lintFatal > 0 || (strict && (lintJson.count || 0) > 0)) {
      throw new Error(formatBloodLintError(lintJson, lintRaw));
    }
  }

  let deadJson = null;
  if (checkDead) {
    const deadTargets = userFiles.length > 0 ? userFiles : ["service.blood"];
    const deadRes = spawnSync(bloodBin, ["lint", "--dead", "--json", ...deadTargets], {
      cwd: bloodPkgDir,
      env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    const deadRaw = (deadRes.stdout || deadRes.stderr || "").trim();
    deadJson = parseJsonBestEffort(deadRes.stdout) || parseJsonBestEffort(deadRes.stderr);
    const deadItems = Array.isArray(deadJson?.dead?.dead) ? deadJson.dead.dead : [];
    const deadCount = deadJson?.dead?.dead_count ?? deadItems.length;
    if (deadRes.error || (deadRes.status ?? 1) !== 0 || !deadJson || deadCount > 0) {
      const formatted = deadItems.map((d) => `  - ${d.name} (${d.file}:${d.line}, ${d.kind})`).join("\n");
      throw new Error(
        deadItems.length > 0
          ? `blood lint --dead found ${deadCount} unreachable definition(s):\n${formatted}`
          : `blood lint --dead failed:\n${deadRaw || deadRes.error?.message || ""}`
      );
    }
  }

  return { checkJson, lintJson: lintJson || { count: 0, errors: 0, warnings: 0, advice: 0, findings: [] }, deadJson };
}

function writeFileAtomicPreservingLinkAndMode(targetPath, content, rootDir) {
  const realRoot = fs.realpathSync(rootDir);
  const resolvedDest = fs.realpathSync(targetPath);
  const rel = path.relative(realRoot, resolvedDest);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refusing to write outside service root: '${targetPath}' -> '${resolvedDest}'`);
  }
  const origMode = fs.statSync(resolvedDest).mode & 0o777;
  const destDir = path.dirname(resolvedDest);
  const tmpFile = path.join(destDir, `.bw-lintfix-${process.pid}-${crypto.randomBytes(4).toString("hex")}`);
  let renamed = false;
  try {
    fs.writeFileSync(tmpFile, content, { encoding: "utf8", mode: origMode });
    fs.renameSync(tmpFile, resolvedDest);
    renamed = true;
  } finally {
    if (!renamed) {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // best-effort cleanup
      }
    }
  }
}

function stageBloodPackageFiles({ spec, source, serviceDir, bloodPkgDir, includeFabricRpc }) {
  const features = getSpecFeatures(spec, { includeFabricRpc });
  fs.mkdirSync(bloodPkgDir, { recursive: true });
  for (const existing of fs.readdirSync(bloodPkgDir)) {
    if ((existing.startsWith("bw_") || existing === "emit_ts_abi.blood") && existing.endsWith(".blood")) {
      fs.unlinkSync(path.join(bloodPkgDir, existing));
    }
  }
  fs.writeFileSync(path.join(bloodPkgDir, "package.blood"), generatePackageBlood(spec, { includeFabricRpc }));
  const lockPath = path.join(bloodPkgDir, "package.lock");
  const nextLock = generatePackageLockBlood();
  if (!fs.existsSync(lockPath) || fs.readFileSync(lockPath, "utf8") !== nextLock) {
    fs.writeFileSync(lockPath, nextLock);
  }
  copyBloodRuntimeModule("bw_sdk.blood", bloodPkgDir, spec.namespace);
  copyBloodRuntimeModule("bw_docs_ui.blood", bloodPkgDir, spec.namespace);
  if (features.needsCapAbi || features.needsFabricPolicy) {
    copyBloodRuntimeModule("emit_ts_abi.blood", bloodPkgDir, spec.namespace);
  }
  if (features.needsShard) {
    copyBloodRuntimeModule("bw_mutation.blood", bloodPkgDir, spec.namespace);
    copyBloodRuntimeModule("bw_do_policy.blood", bloodPkgDir, spec.namespace);
    copyBloodRuntimeModule("bw_shard_routes.blood", bloodPkgDir, spec.namespace);
  }
  if (features.needsCapAbi) {
    copyBloodRuntimeModule("bw_cap_abi.blood", bloodPkgDir, spec.namespace);
    copyBloodRuntimeModule("bw_service_policy.blood", bloodPkgDir, spec.namespace);
  }
  if (features.needsFabricPolicy) {
    copyBloodRuntimeModule("bw_fabric_policy.blood", bloodPkgDir, spec.namespace);
  }
  if (features.needsHttpGuard) {
    copyBloodRuntimeModule("bw_http_guard.blood", bloodPkgDir, spec.namespace);
  }
  if (features.needsOauth) {
    copyBloodRuntimeModule("bw_oauth_policy.blood", bloodPkgDir, spec.namespace);
  }
  if (features.needsRpc) {
    copyBloodRuntimeModule("bw_rpc_policy.blood", bloodPkgDir, spec.namespace);
  }
  fs.writeFileSync(path.join(bloodPkgDir, "generated_engine.blood"), generateEngineBlood(spec, { includeFabricRpc, source }));
  if (spec.profile === "verified" && typeof generateTenantSealBlood === "function") {
    fs.writeFileSync(path.join(bloodPkgDir, "bw_tenant_seal.blood"), generateTenantSealBlood(spec));
  }
  fs.writeFileSync(path.join(bloodPkgDir, "generated_tests.blood"), generateTestsAndMainBlood(spec));
  fs.writeFileSync(path.join(bloodPkgDir, "service.blood"), source);
  const extraModules = copyExtraBloodModules(serviceDir, bloodPkgDir);
  return { features, extraModules };
}

export function lintService(targetArg = ".", opts = {}) {
  const { serviceFile, serviceDir } = resolveServiceEntry(targetArg);
  const originalSource = fs.readFileSync(serviceFile, "utf8");
  const spec = parseBloodSpec(originalSource, serviceFile, serviceDir);
  const bloodworkerRoot = path.join(serviceDir, ".bw");
  const outDir = path.join(bloodworkerRoot, spec.name);
  const bloodPkgDir = path.join(outDir, "blood-pkg");
  const includeFabricRpc = Boolean(opts.includeFabricRpc) || isInFabricWorkspace(serviceDir);

  const { extraModules } = stageBloodPackageFiles({
    spec,
    source: originalSource,
    serviceDir,
    bloodPkgDir,
    includeFabricRpc,
  });
  const stagedUserEntries = [
    { stagedName: "service.blood", sourcePath: serviceFile, original: originalSource },
    ...extraModules.map((m) => ({
      stagedName: m.stagedName,
      sourcePath: m.sourcePath,
      original: fs.readFileSync(m.sourcePath, "utf8"),
    })),
  ];
  const userTargetNames = stagedUserEntries.map((e) => e.stagedName);

  const bloodBin = resolveBloodBin();
  ensureBloodVerifyPackageCached({
    bloodPkgDir,
    bloodBin,
    env: process.env,
    autoFetch: true,
  });

  const chkRes = spawnSync(bloodBin, ["--all-errors", "--json", "check"], {
    cwd: bloodPkgDir,
    env: process.env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const checkJson = parseJsonBestEffort(chkRes.stdout) || parseJsonBestEffort(chkRes.stderr);
  const checkOk =
    !chkRes.error &&
    (chkRes.status ?? 1) === 0 &&
    Boolean(checkJson?.ok) &&
    (!Array.isArray(checkJson?.diagnostics) || checkJson.diagnostics.length === 0);
  if (!checkOk) {
    return {
      ok: false,
      service: spec.name,
      file: serviceFile,
      fixed: false,
      fixedFiles: [],
      sitesFixed: 0,
      dryRun: Boolean(opts.dryRun),
      check: checkJson || { ok: false, diagnostics: [(chkRes.stdout || chkRes.stderr || chkRes.error?.message || "blood check failed").trim()] },
      lint: null,
      dead: null,
    };
  }

  let fixed = false;
  const fixedFiles = [];
  let sitesFixed = 0;
  let fixReport = null;
  let fixOk = true;
  if (opts.fix) {
    const fixArgs = ["lint", "--fix", ...(opts.dryRun ? ["--dry-run"] : []), "--json", ...userTargetNames];
    const fixRes = spawnSync(bloodBin, fixArgs, {
      cwd: bloodPkgDir,
      env: process.env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    fixReport = parseJsonBestEffort(fixRes.stdout) || parseJsonBestEffort(fixRes.stderr);
    sitesFixed = Number(fixReport?.sites || 0);
    if (fixRes.error || ((fixRes.status ?? 1) !== 0 && !fixReport)) {
      fixOk = false;
    }
    if (!opts.dryRun && fixReport?.written) {
      for (const entry of stagedUserEntries) {
        const updatedSource = fs.readFileSync(path.join(bloodPkgDir, entry.stagedName), "utf8");
        if (updatedSource !== entry.original) {
          writeFileAtomicPreservingLinkAndMode(entry.sourcePath, updatedSource, serviceDir);
          fixed = true;
          fixedFiles.push(entry.sourcePath);
        }
      }
    }
  }

  const lintRes = spawnSync(bloodBin, ["lint", "--json"], {
    cwd: bloodPkgDir,
    env: process.env,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  const lintJson =
    parseJsonBestEffort(lintRes.stdout) ||
    parseJsonBestEffort(lintRes.stderr);

  let deadJson = null;
  let deadCount = 0;
  let deadOk = true;
  if (opts.dead || opts.strict) {
    const deadRes = spawnSync(bloodBin, ["lint", "--dead", "--json", ...userTargetNames], {
      cwd: bloodPkgDir,
      env: process.env,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
    deadJson = parseJsonBestEffort(deadRes.stdout) || parseJsonBestEffort(deadRes.stderr);
    deadCount = deadJson?.dead?.dead_count ?? (Array.isArray(deadJson?.dead?.dead) ? deadJson.dead.dead.length : 0);
    deadOk = !deadRes.error && (deadRes.status ?? 1) === 0 && Boolean(deadJson) && deadCount === 0;
  }

  const lintFatal = lintJson ? (lintJson.errors || 0) + (lintJson.warnings || 0) : 1;
  const lintOk =
    !lintRes.error &&
    (lintRes.status ?? 1) === 0 &&
    Boolean(lintJson) &&
    lintFatal === 0 &&
    (!opts.strict || (lintJson.count || 0) === 0);

  return {
    ok: checkOk && fixOk && lintOk && deadOk,
    service: spec.name,
    file: serviceFile,
    fixed,
    fixedFiles,
    sitesFixed,
    dryRun: Boolean(opts.dryRun),
    ...(fixReport ? { fixReport } : {}),
    check: { ok: true, defs: checkJson?.defs ?? 0, diagnostics: 0 },
    lint: lintJson || { count: 1, errors: 1, warnings: 0, advice: 0, findings: [] },
    dead: deadJson?.dead ?? null,
  };
}

export function buildService(targetArg = ".", opts = {}) {
  const buildStarted = Date.now();
  const fastMode = Boolean(opts.fast) && !opts.release;
  const { serviceFile, serviceDir } = resolveServiceEntry(targetArg);
  const source = fs.readFileSync(serviceFile, "utf8");
  const spec = parseBloodSpec(source, serviceFile, serviceDir);
  validateQueueConsumerHandlers(spec, serviceDir);
  validateWorkflowHandlers(spec, serviceDir);
  validateStaticRpcCalls(spec, source, serviceFile, serviceDir, opts);
  validateStaticHostUtilUsage(source, serviceFile);
  if (!opts.skipBuildExampleCheck) {
    const exampleCheck = validateSpecExamples(spec, { strict: Boolean(opts.strict) });
    if (exampleCheck.errors.length > 0) {
      throw new Error(
        `Build-time @bloodworker.example validation failed (${serviceFile}):\n  - ${exampleCheck.errors.join("\n  - ")}`
      );
    }
  }
  if (!opts.skipBuildSqlCheck) {
    const buildSql = verifyServiceSqlSync(spec, {
      strict: Boolean(opts.strict) || spec.profile === "verified",
      profile: spec.profile,
      sourcePath: serviceFile,
      migrationsDir: path.join(serviceDir, "migrations"),
    });
    if (!buildSql.ok) {
      const formatted = (buildSql.diagnostics || [])
        .map((d) => `${d.code || "SQL_PREPARE_INVALID"}${d.queryName ? ` (${d.queryName})` : ""}: ${d.sqliteError}`)
        .join("\n  - ");
      throw new Error(`Build-time SQL verification failed (${serviceFile}):\n  - ${formatted}`);
    }
  }

  const bloodworkerRoot = path.join(serviceDir, ".bw");
  const outDir = path.join(bloodworkerRoot, spec.name);
  const bloodPkgDir = path.join(outDir, "blood-pkg");
  const migrationsDir = path.join(outDir, "migrations");
  const contractsDir = path.join(outDir, "contracts");

  fs.mkdirSync(bloodPkgDir, { recursive: true });
  fs.mkdirSync(migrationsDir, { recursive: true });
  fs.mkdirSync(contractsDir, { recursive: true });

  // 1. Emit Blood package & selectively copy shared runtime/blood/*.blood modules
  const includeFabricRpc = Boolean(opts.includeFabricRpc) || isInFabricWorkspace(serviceDir);
  const { features, extraModules } = stageBloodPackageFiles({
    spec,
    source,
    serviceDir,
    bloodPkgDir,
    includeFabricRpc,
  });
  const userBloodFiles = ["service.blood", ...extraModules.map((m) => m.stagedName)];

  // Copy ext/ escape hatches BEFORE runtime files so copyWorkerRuntimeFiles sees ext/ and includes runtime/jobs.ts
  copyExtEscapeHatches(serviceDir, outDir);
  copyWorkerRuntimeFiles(path.join(outDir, "runtime"), features, spec, { includeFabricRpc });

  // 2. Compile Blood -> zero-import bloodworker.wasm (--opt z --lto full in release; --opt 0 --lto thin in --fast)
  const bloodBin = resolveBloodBin();
  ensureBloodVerifyPackageCached({
    bloodPkgDir,
    bloodBin,
    env: process.env,
    autoFetch: true,
  });
  const wasmLd = findWasmLd();
  const wasmOutPath = path.join(outDir, "bloodworker.wasm");
  const pkgName = spec.namespace.split(".")[0];
  const env = { ...process.env };
  if (wasmLd) env.BLOOD_WASM_LD = wasmLd;

  const optLevel = fastMode ? "0" : "z";
  const ltoMode = fastMode ? "thin" : "full";

  // Optional run-scoped content-addressed WASM build cache (`BLOODWORKER_BUILD_CACHE_DIR`)
  const buildCacheDir = process.env.BLOODWORKER_BUILD_CACHE_DIR || "";
  let pkgDigest = null;
  let cachedWasmPath = null;
  if (buildCacheDir && fs.existsSync(buildCacheDir)) {
    const hash = crypto.createHash("sha256");
    hash.update(`blood=${BLOOD_VERSION}\0opt=${optLevel}\0lto=${ltoMode}\0pkg=${pkgName}\0`);
    const pkgEntries = fs
      .readdirSync(bloodPkgDir, { withFileTypes: true })
      .filter((e) => e.isFile() && (e.name.endsWith(".blood") || e.name === "package.lock"))
      .map((e) => e.name)
      .sort();
    for (const fname of pkgEntries) {
      hash.update(`${fname}\0`);
      hash.update(fs.readFileSync(path.join(bloodPkgDir, fname)));
      hash.update("\0");
    }
    pkgDigest = hash.digest("hex");
    const wasmCacheSubdir = path.join(buildCacheDir, "wasm");
    fs.mkdirSync(wasmCacheSubdir, { recursive: true });
    cachedWasmPath = path.join(wasmCacheSubdir, `${pkgDigest}.wasm`);
  }

  let buildCheckJson = null;
  let buildLintJson = null;
  let buildDeadJson = null;
  const runPreBuildChecks = () => {
    if (opts.skipBloodCheck) return;
    const res = runBloodCheckAndLint({
      bloodBin,
      bloodPkgDir,
      env,
      strict: Boolean(opts.strict),
      checkDead: Boolean(opts.dead),
      userFiles: userBloodFiles,
    });
    buildCheckJson = res.checkJson;
    buildLintJson = res.lintJson;
    buildDeadJson = res.deadJson;
  };

  if (cachedWasmPath && fs.existsSync(cachedWasmPath) && fs.statSync(cachedWasmPath).size > 0) {
    if (opts.dead || opts.strict) runPreBuildChecks();
    fs.copyFileSync(cachedWasmPath, wasmOutPath);
  } else if (cachedWasmPath) {
    withFileLock(
      `${cachedWasmPath}.lock`,
      () => {
        if (fs.existsSync(cachedWasmPath) && fs.statSync(cachedWasmPath).size > 0) {
          if (opts.dead || opts.strict) runPreBuildChecks();
          fs.copyFileSync(cachedWasmPath, wasmOutPath);
          return;
        }
        runPreBuildChecks();
        execFileSync(
          bloodBin,
          [
            "build",
            pkgName,
            "--target",
            "wasm32-unknown-unknown",
            "--emit",
            "cdylib",
            "--opt",
            optLevel,
            "--lto",
            ltoMode,
            "-o",
            wasmOutPath,
          ],
          { cwd: bloodPkgDir, env, stdio: opts.verbose ? "inherit" : "pipe" }
        );
        if (fs.existsSync(wasmOutPath)) {
          const tmpWasm = `${cachedWasmPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
          fs.copyFileSync(wasmOutPath, tmpWasm);
          fs.renameSync(tmpWasm, cachedWasmPath);
        }
      },
      { timeoutMs: 180_000, staleMs: 180_000 }
    );
  } else {
    runPreBuildChecks();
    execFileSync(
      bloodBin,
      [
        "build",
        pkgName,
        "--target",
        "wasm32-unknown-unknown",
        "--emit",
        "cdylib",
        "--opt",
        optLevel,
        "--lto",
        ltoMode,
        "-o",
        wasmOutPath,
      ],
      { cwd: bloodPkgDir, env, stdio: opts.verbose ? "inherit" : "pipe" }
    );
  }

  const wasmBytes = fs.readFileSync(wasmOutPath);
  const wasmGzipBytes = zlib.gzipSync(wasmBytes, { level: 9 }).length;

  // 3. Emit thin Cloudflare Worker, env.generated.d.ts, typed cloudflare.config.ts, wrangler.jsonc fallback, package.json, and SQL migrations
  fs.writeFileSync(
    path.join(outDir, "package.json"),
    `${JSON.stringify({ name: spec.name, private: true, type: "module" }, null, 2)}\n`
  );
  const devVarsSrc = path.join(serviceDir, ".dev.vars");
  if (fs.existsSync(devVarsSrc) && fs.statSync(devVarsSrc).isFile()) {
    fs.copyFileSync(devVarsSrc, path.join(outDir, ".dev.vars"));
  }
  const hasExtMiddleware = fs.existsSync(path.join(outDir, "ext", "middleware.ts"));
  const hasExtJobs = fs.existsSync(path.join(outDir, "ext", "jobs.ts"));
  fs.writeFileSync(path.join(outDir, "env.generated.d.ts"), generateEnvDts(spec, { includeFabricRpc }));
  fs.writeFileSync(path.join(outDir, "worker.ts"), generateWorkerTs(spec, { includeFabricRpc, hasExtMiddleware, hasExtJobs }));
  fs.writeFileSync(path.join(outDir, "cloudflare.config.ts"), generateCloudflareConfigTs(spec, outDir, { env: opts.env || "prod" }));
  fs.writeFileSync(path.join(outDir, "wrangler.jsonc"), generateWranglerJsonc(spec, outDir));
  const localWranglerPath = path.join(outDir, "wrangler.local.jsonc");
  if ((spec.bindings || []).some((b) => b.kind === "ai")) {
    fs.writeFileSync(localWranglerPath, generateLocalWranglerJsonc(spec, outDir));
  } else if (fs.existsSync(localWranglerPath)) {
    fs.unlinkSync(localWranglerPath);
  }
  syncServiceMigrations(serviceDir, migrationsDir, generateMigrationsSql(spec), (spec.tables || []).length > 0);

  // 4. Instantiate compiled bloodworker.wasm in Node to verify exports/arities + extract single-source contracts + emit typed TS/Python SDKs
  const requiredFeatureSets = computeRequiredWasmFeatureSets(features);
  const contracts = extractWasmContracts(wasmBytes, requiredFeatureSets);
  fs.writeFileSync(path.join(contractsDir, "openapi.json"), `${JSON.stringify(JSON.parse(contracts.openapiJson), null, 2)}\n`);
  fs.writeFileSync(path.join(contractsDir, "llms.txt"), contracts.llmsTxt);
  fs.writeFileSync(path.join(contractsDir, "agent.json"), `${JSON.stringify(JSON.parse(contracts.agentCardJson), null, 2)}\n`);
  fs.writeFileSync(path.join(contractsDir, "mcp-manifest.json"), `${JSON.stringify(JSON.parse(contracts.mcpManifestJson), null, 2)}\n`);
  fs.writeFileSync(path.join(contractsDir, "client.ts"), generateTypeScriptClient(spec));
  fs.writeFileSync(path.join(contractsDir, "client.py"), generatePythonClient(spec));
  fs.writeFileSync(path.join(outDir, "generated.e2e.test.mjs"), generateE2eTestMjs(spec, features));

  const wasmBudgetBytes = computeWasmGzipBudgetBytes(spec, features);

  return {
    spec,
    bloodworkerRoot,
    outDir,
    bloodPkgDir,
    wasmOutPath,
    wasmBytes: wasmBytes.length,
    wasmGzipBytes,
    wasmBudgetBytes,
    withinWasmBudget: wasmGzipBytes <= wasmBudgetBytes,
    fastMode,
    pkgDigest,
    userBloodFiles,
    bloodCheck: buildCheckJson,
    bloodLint: buildLintJson,
    bloodDead: buildDeadJson,
    durationMs: Date.now() - buildStarted,
  };
}

export function validateSpecExamples(spec, { strict = false } = {}) {
  const warnings = [];
  const errors = [];
  for (const r of spec.routes) {
    if (!r.validates || r.validates.length === 0) continue;
    if (!r.exampleJson) {
      const msg = `Route '${r.method} ${r.pattern}' (${r.id}) declares @bloodworker.validate without @bloodworker.example`;
      if (strict) errors.push(msg);
      else warnings.push(msg);
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(r.exampleJson);
    } catch (err) {
      errors.push(`Route '${r.id}' @bloodworker.example is invalid JSON: ${err.message}`);
      continue;
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      errors.push(`Route '${r.id}' @bloodworker.example must be a JSON object`);
      continue;
    }
    for (const rule of r.validates) {
      const present = Object.prototype.hasOwnProperty.call(obj, rule.field);
      if (!present) {
        if (!rule.optional) {
          errors.push(`Route '${r.id}' @bloodworker.example missing required field '${rule.field}'`);
        }
        continue;
      }
      const v = obj[rule.field];
      if (rule.kind === "str") {
        if (typeof v !== "string" || v.trim().length < rule.min || v.trim().length > rule.max) {
          errors.push(`Route '${r.id}' @bloodworker.example field '${rule.field}' violates str(${rule.min}..${rule.max})`);
        }
      } else if (rule.kind === "int") {
        if (typeof v !== "number" || !Number.isInteger(v) || v < rule.min || v > rule.max) {
          errors.push(`Route '${r.id}' @bloodworker.example field '${rule.field}' violates int(${rule.min}..${rule.max})`);
        }
      } else if (rule.kind === "f64") {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          errors.push(`Route '${r.id}' @bloodworker.example field '${rule.field}' violates f64`);
        }
      } else if (rule.kind === "enum") {
        if (typeof v !== "string" || !rule.values.includes(v)) {
          errors.push(`Route '${r.id}' @bloodworker.example field '${rule.field}' violates enum(${rule.values.join("|")})`);
        }
      } else if (rule.kind === "bool") {
        if (typeof v !== "boolean") {
          errors.push(`Route '${r.id}' @bloodworker.example field '${rule.field}' violates bool`);
        }
      } else if (rule.kind === "array") {
        if (!Array.isArray(v)) {
          errors.push(`Route '${r.id}' @bloodworker.example field '${rule.field}' violates array`);
        }
      } else if (rule.kind === "json") {
        if (!v || typeof v !== "object" || Array.isArray(v)) {
          errors.push(`Route '${r.id}' @bloodworker.example field '${rule.field}' violates json object`);
        }
      }
    }
  }
  return { warnings, errors };
}

export function verifyService(targetArg = ".", opts = {}) {
  const { serviceFile, serviceDir } = resolveServiceEntry(targetArg);
  const runCtx =
    opts.recordEvidence === false
      ? null
      : beginVerificationRun(serviceDir, {
          kind: "service",
          target: path.basename(serviceFile),
          strict: Boolean(opts.strict),
          e2e: Boolean(opts.e2e || opts.ui),
        });
  const state = { finalized: false };
  try {
    return verifyServiceInner(targetArg, opts, runCtx, state);
  } catch (err) {
    if (runCtx && !state.finalized) {
      failVerificationRun(runCtx, err, "FAIL");
    }
    throw err;
  }
}

/** @param {string} [targetArg] @param {Record<string, any>} [opts] @param {any} [runCtx] @param {{ finalized: boolean }} [state] */
function verifyServiceInner(targetArg = ".", opts = {}, runCtx = null, state = { finalized: false }) {
  const started = Date.now();
  const verifyFlags = validateBloodVerifyFlags(opts);
  const preferVm =
    opts.testEngine === "vm" ||
    process.env.BLOOD_TEST_ENGINE === "vm" ||
    process.env.BLOOD_TEST_VM === "1";
  if (verifyFlags.guard && preferVm) {
    throw new Error(
      "Flag '--guard' requires native execution and cannot be combined with VM mode (BLOOD_TEST_ENGINE=vm / BLOOD_TEST_VM=1)"
    );
  }
  let lintFixResult = null;
  if (opts.fix) {
    lintFixResult = lintService(targetArg, { fix: true, dryRun: false, includeFabricRpc: Boolean(opts.includeFabricRpc) });
    if (lintFixResult && !lintFixResult.check?.ok) {
      throw new Error(formatBloodCheckError(lintFixResult.check, ""));
    }
  }
  // Release verification & deploy ALWAYS enforce full LTO + <150 KB gzipped WASM gate
  const build = buildService(targetArg, {
    ...opts,
    fast: false,
    release: true,
    skipBuildSqlCheck: Boolean(opts.allowSqlFailureReport),
  });
  const exampleCheck = validateSpecExamples(build.spec, { strict: Boolean(opts.strict) });
  if (exampleCheck.errors.length > 0) {
    throw new Error(`@bloodworker.example validation failed:\n  - ${exampleCheck.errors.join("\n  - ")}`);
  }
  const bloodBin = resolveBloodBin();
  const hasCustomTestMode = Boolean(verifyFlags.fuzz || verifyFlags.replay || verifyFlags.guard || opts.dead);
  const buildCacheDir = process.env.BLOODWORKER_BUILD_CACHE_DIR || "";
  let cachedProofPath = null;
  if (!hasCustomTestMode && buildCacheDir && build.pkgDigest && fs.existsSync(buildCacheDir)) {
    const proofDir = path.join(buildCacheDir, "proof");
    fs.mkdirSync(proofDir, { recursive: true });
    const engineKey = preferVm ? "vm" : "auto";
    const strictKey = opts.strict ? "strict" : "std";
    const toolchainHash = crypto
      .createHash("sha256")
      .update(`${bloodBin}\0${process.env.BLOOD_CC || ""}`)
      .digest("hex")
      .slice(0, 12);
    cachedProofPath = path.join(proofDir, `${build.pkgDigest}_${engineKey}_${strictKey}_${toolchainHash}.json`);
  }

  let checkJson;
  let lintJson;
  /** @type {any} */
  let deadJson = build.bloodDead || null;
  let testEngine;
  let testRun;
  let loadedCachedProof = false;
  let guardExecuted = false;
  let fuzzExecuted = false;
  let fuzzSkippedReason = null;

  if (cachedProofPath && fs.existsSync(cachedProofPath)) {
    try {
      const parsedProof = JSON.parse(fs.readFileSync(cachedProofPath, "utf8"));
      if (parsedProof && parsedProof.ok === true && parsedProof.checkJson && parsedProof.lintJson && parsedProof.testRun) {
        checkJson = parsedProof.checkJson;
        lintJson = parsedProof.lintJson;
        testEngine = parsedProof.testEngine;
        testRun = parsedProof.testRun;
        loadedCachedProof = true;
      }
    } catch {
      loadedCachedProof = false;
    }
  }

  if (!loadedCachedProof) {
    if (build.bloodCheck && build.bloodLint && (!opts.dead || build.bloodDead)) {
      checkJson = build.bloodCheck;
      lintJson = build.bloodLint;
      deadJson = build.bloodDead || null;
    } else {
      const cl = runBloodCheckAndLint({
        bloodBin,
        bloodPkgDir: build.bloodPkgDir,
        env: process.env,
        strict: Boolean(opts.strict),
        checkDead: Boolean(opts.dead),
        userFiles: build.userBloodFiles || ["service.blood"],
      });
      checkJson = cl.checkJson;
      lintJson = cl.lintJson;
      deadJson = cl.deadJson;
    }

    const isClangStartFailure = (output) =>
      /could not start .*clang|Blood requires Clang|To run tests without Clang, try [`']blood test --engine vm[`']|\[lower\] rejected emit:.*(?:clang|compiler|cc)/i.test(
        output
      );

    const parseBloodTestCounts = (output) => {
      const m = /passed=(\d+)\s+failed=(\d+)(?:\s+skipped=(\d+))?(?:\s+refused=(\d+))?/.exec(output);
      return {
        passed: m ? Number.parseInt(m[1], 10) : 0,
        failed: m ? Number.parseInt(m[2], 10) : 1,
        skipped: m && m[3] ? Number.parseInt(m[3], 10) : 0,
        refused: m && m[4] ? Number.parseInt(m[4], 10) : 0,
      };
    };

    const runBloodTests = (engine, extraArgs = []) => {
      const args = ["test"];
      if (engine === "vm") args.push("--engine", "vm");
      args.push(...extraArgs);
      const res = spawnSync(bloodBin, args, {
        cwd: build.bloodPkgDir,
        env: process.env,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
      const combined = [res.stdout || "", res.stderr || "", res.error ? res.error.message : ""]
        .filter(Boolean)
        .join("\n")
        .trim();
      return {
        status: res.error ? 1 : res.status ?? 1,
        stdout: res.stdout || "",
        stderr: res.stderr || "",
        combined,
        counts: parseBloodTestCounts(combined),
        replayTokens: extractBloodReplayTokens(combined),
      };
    };

    if (verifyFlags.fuzz) {
      // 1. Run the full standard suite first (native + optional --guard) so @budget, pkg/verify,
      //    example matrix, and user unit tests all execute before VM fuzzing.
      let baseEngine = preferVm ? "vm" : "native";
      const baseArgs = verifyFlags.guard ? ["--guard"] : [];
      if (verifyFlags.guard) guardExecuted = true;
      let baseRun = runBloodTests(baseEngine, baseArgs);
      if (
        baseEngine === "native" &&
        !verifyFlags.guard &&
        (baseRun.status !== 0 || (baseRun.counts.passed === 0 && baseRun.counts.refused > 0)) &&
        baseRun.counts.failed === 0 &&
        isClangStartFailure(baseRun.combined)
      ) {
        baseEngine = "vm";
        baseRun = runBloodTests("vm", []);
      }
      if (baseRun.status !== 0 || baseRun.counts.failed > 0 || baseRun.counts.refused > 0 || baseRun.counts.passed === 0) {
        const tokens = baseRun.replayTokens || [];
        const replayHint =
          tokens.length > 0
            ? `\nDeterministic replay: bloodworker verify ${shellSingleQuote(targetArg)} --replay ${shellSingleQuote(tokens[0])}`
            : "";
        throw new Error(`blood test${verifyFlags.guard ? " --guard" : ""} failed:\n${baseRun.combined}${replayHint}`);
      }
      // 2. Run Blood 0.0.30 VM coverage-guided fuzzer across all `(seed: u64, mut t: std.Tape)` fuzz targets.
      const fuzzRun = runBloodTests("vm", ["--fuzz", verifyFlags.fuzz]);
      const noSeededTests =
        fuzzRun.counts.failed === 0 &&
        fuzzRun.counts.passed === 0 &&
        /no matching tests/i.test(fuzzRun.combined);
      const hasValidateRoutes = (build.spec.routes || []).some((r) => Array.isArray(r.validates) && r.validates.length > 0);
      if (noSeededTests) {
        if (hasValidateRoutes) {
          throw new Error(
            `blood test --engine vm --fuzz ${verifyFlags.fuzz} matched 0 fuzz targets despite declared @bloodworker.validate routes:\n${fuzzRun.combined}`
          );
        }
        fuzzExecuted = false;
        fuzzSkippedReason = "no seeded (seed: u64, mut t: std.Tape) fuzz targets in service";
        testEngine = baseEngine;
        testRun = baseRun;
      } else {
        fuzzExecuted = true;
        testEngine = "vm";
        testRun = {
          ...fuzzRun,
          counts: {
            passed: baseRun.counts.passed + fuzzRun.counts.passed,
            failed: baseRun.counts.failed + fuzzRun.counts.failed,
            skipped: fuzzRun.counts.skipped,
            refused: fuzzRun.counts.refused,
          },
          combined: `${baseRun.combined}\n--- fuzz (${verifyFlags.fuzz}) ---\n${fuzzRun.combined}`.trim(),
        };
      }
    } else {
      const modeArgs = [
        ...(verifyFlags.guard ? ["--guard"] : []),
        ...(verifyFlags.replay ? ["--replay", verifyFlags.replay] : []),
      ];
      if (verifyFlags.guard) guardExecuted = true;
      testEngine = preferVm ? "vm" : "native";
      testRun = runBloodTests(testEngine, modeArgs);

      if (
        testEngine === "native" &&
        !verifyFlags.guard &&
        (testRun.status !== 0 || (testRun.counts.passed === 0 && testRun.counts.refused > 0)) &&
        testRun.counts.failed === 0 &&
        isClangStartFailure(testRun.combined)
      ) {
        testEngine = "vm";
        testRun = runBloodTests("vm", verifyFlags.replay ? ["--replay", verifyFlags.replay] : []);
      }
    }
  }

  const testsPassed = testRun.counts.passed;
  const testsFailed = testRun.counts.failed;
  const testsRefused = testRun.counts.refused;
  const testOut = testRun.combined;
  const replayTokens = Array.isArray(testRun.replayTokens) ? testRun.replayTokens : extractBloodReplayTokens(testOut);

  if (testEngine === "vm" && testsRefused > 0) {
    throw new Error(
      `blood test --engine vm passed ${testsPassed} test(s) but refused ${testsRefused} native-only host-effect test(s). ` +
        `Install Clang 16+ (or run 'bloodworker doctor' / '--docker') to execute native tests:\n${testOut}`
    );
  }
  if (testRun.status !== 0 || testsFailed > 0 || testsRefused > 0 || testsPassed === 0) {
    const replayHint =
      replayTokens.length > 0
        ? `\nDeterministic replay: bloodworker verify ${shellSingleQuote(targetArg)} --replay ${shellSingleQuote(replayTokens[0])}`
        : "";
    throw new Error(`blood test${testEngine === "vm" ? " --engine vm" : ""} failed:\n${testOut}${replayHint}`);
  }

  // Never cache an automatic missing-Clang VM fallback under the native/auto cache key
  const allowProofCacheWrite = preferVm || testEngine === "native";
  if (!loadedCachedProof && cachedProofPath && allowProofCacheWrite) {
    try {
      const tmpProof = `${cachedProofPath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
      fs.writeFileSync(
        tmpProof,
        JSON.stringify({ ok: true, checkJson, lintJson, testEngine, testRun })
      );
      fs.renameSync(tmpProof, cachedProofPath);
    } catch {
      // Non-fatal cache write race
    }
  }

  if (!build.withinWasmBudget) {
    throw new Error(
      `Printed service WASM gzip size (${build.wasmGzipBytes} B) exceeds tiered budget (${build.wasmBudgetBytes} B)`
    );
  }

  const extAudit = auditExtEscapeHatches(build.outDir, {
    strict: Boolean(opts.strict) || build.spec.profile === "verified",
  });
  if (!extAudit.ok) {
    throw new Error(
      `ext/*.ts strict security/type audit failed:\n  - ${extAudit.errors.join("\n  - ")}`
    );
  }

  const sqlVerify = verifyServiceSqlSync(build.spec, {
    strict: Boolean(opts.strict) || build.spec.profile === "verified",
    profile: build.spec.profile,
    sourcePath: build.spec.filePath,
    migrationsDir: path.join(build.outDir, "migrations"),
  });

  let e2eResult = null;
  if (sqlVerify.ok && (opts.e2e || opts.ui)) {
    const e2ePath = path.join(build.outDir, "generated.e2e.test.mjs");
    const e2eOut = execFileSync(process.execPath, [e2ePath], {
      cwd: build.outDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      ...(opts.ui ? { env: { ...process.env, BLOODWORKER_E2E_UI: "1" } } : {}),
    });
    e2eResult = { ok: true, output: e2eOut.trim() };
  }

  let evidenceInfo = null;
  if (runCtx) {
    const profile = build.spec.profile || "legacy";
    let designIr = null;
    let lockRes = { ok: true, status: "missing", releaseAllowed: false };
    try {
      designIr = compileDesignIr(build.spec.serviceDir, { strict: Boolean(opts.strict) });
      lockRes = verifyDesignLock(build.spec.serviceDir, designIr, { requireApproved: false });
    } catch {
      lockRes = { ok: false, status: "invalid", releaseAllowed: false };
    }
    const expectedObligationIds = (designIr?.obligations || []).map((o) => o.id);
    const providedObligations = Array.isArray(opts.obligations) ? opts.obligations : null;
    const obligations = providedObligations
      ? providedObligations
      : expectedObligationIds.map((id) => ({
          id,
          status: "BLOCKED",
          digest: designSha256Hex(`${runCtx.runId}:${id}:BLOCKED`),
        }));
    const inventory = computeCandidateInventory(build.spec.serviceDir, {
      artifacts: [
        build.wasmOutPath,
        path.join(build.outDir, "worker.ts"),
        path.join(build.outDir, "contracts", "openapi.json"),
      ].filter((p) => p && fs.existsSync(p)),
    });
    const g0Status = !lockRes.ok
      ? "FAIL"
      : lockRes.status === "missing" && profile === "verified"
        ? "FAIL"
        : "PASS";
    evidenceInfo = finalizeVerificationRun(runCtx, {
      inventory,
      gateResults: {
        G0: g0Status,
        G1: sqlVerify.ok ? "PASS" : "FAIL",
        G2: "PASS",
        G3: "PASS",
        G4: "NOT_APPLICABLE",
        G5: expectedObligationIds.length === 0 ? "NOT_APPLICABLE" : providedObligations ? "PASS" : "BLOCKED",
        G6: lockRes.ok && (lockRes.status === "approved" || profile !== "verified") ? "PASS" : !lockRes.ok ? "FAIL" : "BLOCKED",
        G7: "SKIP",
        G8: "SKIP",
      },
      obligations,
      expectedObligationIds,
      lockStatus: lockRes.status,
      draftAllowed: profile !== "verified" && lockRes.status !== "approved",
      meta: {
        service: build.spec.name,
        version: build.spec.version,
        profile,
        e2e: Boolean(opts.e2e || opts.ui),
      },
    });
    state.finalized = true;
  }

  const report = {
    ok: sqlVerify.ok,
    ...(runCtx ? { runId: runCtx.runId } : {}),
    ...(evidenceInfo ? {
      evidencePath: evidenceInfo.evidencePath,
      gates: evidenceInfo.evidence.gates,
      localCandidate: evidenceInfo.evidence.localCandidate,
      stagingEligible: evidenceInfo.evidence.stagingEligible,
      productionEligible: evidenceInfo.evidence.productionEligible,
      releaseDecision: evidenceInfo.evidence.releaseDecision,
    } : {}),
    timestamp: new Date().toISOString(),
    service: build.spec.name,
    version: build.spec.version,
    routesCount: build.spec.routes.length,
    durationMs: Date.now() - started,
    warnings: exampleCheck.warnings,
    bloodCheck: { ok: true, defs: checkJson.defs ?? 0, diagnostics: 0 },
    bloodLint: { count: lintJson.count || 0, errors: lintJson.errors || 0, warnings: lintJson.warnings || 0 },
    ...(deadJson ? { bloodDead: { deadCount: deadJson?.dead?.dead_count ?? 0, dead: deadJson?.dead?.dead || [] } } : {}),
    ...(lintFixResult ? { lintFix: { fixed: lintFixResult.fixed, sitesFixed: lintFixResult.sitesFixed } } : {}),
    sqlVerify,
    testEngine,
    bloodTest: {
      engine: testEngine,
      passed: testsPassed,
      failed: testsFailed,
      refused: testsRefused,
      ...(fuzzExecuted ? { fuzz: verifyFlags.fuzz, fuzzExecuted: true } : {}),
      ...(fuzzSkippedReason ? { fuzzExecuted: false, fuzzTargets: 0, fuzzSkipped: fuzzSkippedReason } : {}),
      ...(verifyFlags.replay ? { replay: verifyFlags.replay } : {}),
      ...(guardExecuted ? { guard: true } : {}),
      replayTokens,
      raw: testOut.trim(),
    },
    ...(e2eResult ? { e2e: e2eResult } : {}),
    wasm: {
      path: build.wasmOutPath,
      rawBytes: build.wasmBytes,
      gzipBytes: build.wasmGzipBytes,
      budgetBytes: build.wasmBudgetBytes,
      withinBudget: build.withinWasmBudget,
    },
  };

  const reportPath = path.join(build.bloodworkerRoot, "verify-report.json");
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  if (!sqlVerify.ok && !opts.allowSqlFailureReport) {
    const firstDiag = sqlVerify.diagnostics[0];
    throw new Error(
      `SQL verification failed (${sqlVerify.diagnostics.map((d) => d.code).join(", ")}): ${firstDiag?.sqliteError || "SQL_PREPARE_INVALID"}`
    );
  }
  return { build, report, reportPath };
}

export function printBlueprint(blueprint, targetDirArg, flags) {
  if (!BLUEPRINT_NAMES.includes(blueprint)) {
    throw new Error(`Unknown blueprint '${blueprint}'. Available: ${BLUEPRINT_NAMES.join(", ")}`);
  }
  const targetDir = path.resolve(targetDirArg || blueprint);
  const rawName = String(flags.name || path.basename(targetDir))
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/^[^a-z]+/, "svc-");
  const serviceName = rawName.length >= 2 ? rawName.slice(0, 62) : `svc-${blueprint}`;

  fs.mkdirSync(targetDir, { recursive: true });
  const serviceFile = path.join(targetDir, "service.blood");
  if (fs.existsSync(serviceFile) && !flags.force) {
    throw new Error(`${serviceFile} already exists (pass --force to overwrite)`);
  }

  const rawShard = typeof flags.shard === "string" ? flags.shard : "tenant_id";
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(rawShard) || rawShard === "account_id") {
    throw new Error(`Invalid --shard '${rawShard}' (must match ^[a-z][a-z0-9_]{0,62}$ and cannot be 'account_id')`);
  }

  const rendered = renderBlueprint(blueprint, serviceName, {
    shard: rawShard,
    providers: typeof flags.providers === "string" ? flags.providers : "stripe,github",
    resumable: flags.resumable !== false && flags.resumable !== "false",
    vectorize: flags.vectorize !== false && flags.vectorize !== "false",
    aiSearch: Boolean(flags["ai-search"]),
    memory: flags.memory !== false && flags.memory !== "false",
  });

  fs.writeFileSync(serviceFile, rendered.serviceBlood);
  const written = [serviceFile];
  for (const [rel, content] of Object.entries(rendered.extraFiles || {})) {
    const dest = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
    written.push(dest);
  }
  return { blueprint, serviceName, targetDir, written };
}

function renderProjectAgentsMd(serviceName, blueprint) {
  return `# ${serviceName} — BloodWorker Service Rules

Single-file BloodSpec backend (\`service.blood\`, blueprint: \`${blueprint}\`) compiled from Blood v${BLOOD_VERSION} to zero-import WebAssembly + thin Cloudflare Worker (\`.bw/${serviceName}/\`).

## Core Loop
1. \`bloodworker doctor\` — verify Blood v${BLOOD_VERSION}, Clang/LLD, and Wrangler readiness (add \`--fix\` or \`--smoke\`).
2. Edit \`service.blood\` (or run \`bloodworker guide blood\` / \`bloodworker guide spec\` for syntax & directives).
3. \`bloodworker build --fast\` — fast inner-loop WASM compile (\`--opt 0 --lto thin\`).
4. \`bloodworker verify\` — full release gate (\`blood check\`, \`blood lint\`, \`blood test\`, \`@budget\` zero-alloc, \`pkg/verify\`, tiered WASM gzip size budget).
5. \`bloodworker dev\` — run locally on Cloudflare \`workerd\` (\`http://127.0.0.1:8787\`).
6. \`bloodworker deploy --dry-run\` / \`bloodworker deploy\` — idempotent Cloudflare deploy.

## Invariants
- Keep domain logic, validation, and policy in \`service.blood\`; treat \`.bw/\` as generated build output.
- Never commit \`.dev.vars\` or plaintext secrets; use \`BLOODWORKER_API_KEYS\` / \`BLOODWORKER_APPROVAL_SECRET\`.
- Use \`bloodworker mcp\` for agent tool access, or \`--docker\` for a zero-install container toolchain.
`;
}

function renderDevcontainerJson(serviceName) {
  return `${JSON.stringify(
    {
      name: `${serviceName} (BloodWorker v${BLOODWORKER_VERSION})`,
      image: DEFAULT_DOCKER_IMAGE,
      workspaceFolder: "/work",
      forwardPorts: [8787],
      containerEnv: {
        BLOOD_CACHE_DIR: "/cache/blood",
      },
      mounts: [
        `source=${DEFAULT_CACHE_VOLUME},target=/cache/blood,type=volume`,
      ],
      postCreateCommand: "bloodworker doctor --smoke",
    },
    null,
    2
  )}\n`;
}

export function initProject(dirArg, flags = {}) {
  const blueprint = typeof flags.blueprint === "string" ? flags.blueprint : "api";
  const targetDir = path.resolve(dirArg || ".");
  let base;
  if (blueprint === "fabric") {
    const res = printFabricWorkspace(targetDir, flags);
    base = {
      blueprint: "fabric",
      serviceName: res.fabric || path.basename(targetDir),
      targetDir,
      written: Array.isArray(res.files) ? [...res.files] : [],
    };
  } else {
    base = printBlueprint(blueprint, targetDir, flags);
  }

  const written = [...base.written];
  const agentsPath = path.join(targetDir, "AGENTS.md");
  if (!fs.existsSync(agentsPath) || flags.force) {
    fs.writeFileSync(agentsPath, renderProjectAgentsMd(base.serviceName, blueprint));
    written.push(agentsPath);
  }

  const gitignorePath = path.join(targetDir, ".gitignore");
  if (!fs.existsSync(gitignorePath)) {
    fs.writeFileSync(gitignorePath, ".bw/\n.dev.vars\n");
    written.push(gitignorePath);
  }

  if (flags.devcontainer) {
    const devcontainerPath = path.join(targetDir, ".devcontainer", "devcontainer.json");
    if (!fs.existsSync(devcontainerPath) || flags.force) {
      fs.mkdirSync(path.dirname(devcontainerPath), { recursive: true });
      fs.writeFileSync(devcontainerPath, renderDevcontainerJson(base.serviceName));
      written.push(devcontainerPath);
    }
  }

  return {
    blueprint: base.blueprint,
    serviceName: base.serviceName,
    targetDir,
    written,
  };
}

function printUsage() {
  console.log(`bloodworker v${BLOODWORKER_VERSION} (https://bloodworker.dev) — BloodSpec Cloudflare Edge Backend & cf Control Plane (Blood v${BLOOD_VERSION})

Usage:
  bloodworker doctor [--json] [--fix] [--smoke]
  bloodworker plan [service.blood|fabric.blood|dir] [--fabric] [--migrate-scan] [--strict] [--json]
  bloodworker design lock [dir] [--authority-dir OUTSIDE_DIR] [--json]   (alias: bloodworker lock)
  bloodworker authority init [--dir OUTSIDE_DIR] [--json]
  bloodworker capabilities [--json]
  bloodworker init [dir] [--blueprint api] [--name NAME] [--devcontainer] [--force]
  bloodworker print <blueprint|fabric|verified-fabric> [dir] [--name NAME] [--profile verified] [options]
    Blueprints: ${BLUEPRINT_NAMES.join(", ")}, fabric, verified-fabric
    Options:    --shard KEY | --providers a,b | --resumable | --vectorize | --ai-search | --memory | --force
  bloodworker build [service.blood|dir] [--fabric] [--fast] [--strict] [--dead]
  bloodworker lint [service.blood|dir] [--fix] [--dry-run] [--dead] [--strict] [--json]
  bloodworker verify [service.blood|dir] [--fabric] [--profile verified] [--e2e] [--ui] [--strict] [--mutations] [--fuzz N|Ns] [--replay bt1_TOKEN] [--guard] [--fix] [--dead] [--env local|staging|prod] [--json]
  bloodworker diagnose --run <RUN_ID> [--target dir] [--json]
  bloodworker scenario run <SCENARIO_ID> [--run RUN_ID] [--seed N] [--target dir] [--json]
  bloodworker release check --run <RUN_ID> [--target local|staging|prod] [--simulate-prod] [--dir dir] [--json]
  bloodworker diff <old.blood> <new.blood> [--json] [--allow-breaking]
  bloodworker diff --infra [service.blood|dir] [--env dev|staging|prod] [--json]
  bloodworker dev [service.blood|dir] [--fabric] [--port 8787] [--release]
  bloodworker login
  bloodworker secrets [push|check] [service.blood|dir] [--env dev|staging|prod] [--dry-run] [--generate-approval-secret]
  bloodworker deploy [service.blood|dir] [--fabric] [--env dev|staging|prod] [--verified-run RUN_ID] [--dry-run] [--canary]
  bloodworker preview [service.blood|dir] [--fabric] --branch <name> [--teardown] [--dry-run]
  bloodworker destroy [service.blood|dir] --env <preview|staging> [--confirm-prod] [--dry-run]
  bloodworker replay <trace_id|trace.json> [--namespace NS]
  bloodworker mcp
  bloodworker guide [topic|list|full|spec-md|skill|migration] [--json]
  bloodworker --version
    Global:     --docker (or BLOODWORKER_DOCKER=1) to run inside ${DEFAULT_DOCKER_IMAGE}
    Topics:     ${GUIDE_TOPIC_NAMES.join(", ")}
    Aliases:    bw

New to Blood or BloodWorker? Run \`bloodworker doctor\`, \`bloodworker init my-api\`, or \`bloodworker guide\` (Blood ${BLOOD_VERSION}).
`);
}

function printSubcommandHelp(cmd) {
  const helps = {
    doctor: "Usage: bloodworker doctor [dir] [--json] [--fix] [--smoke]\nChecks Node >= 20, Blood 0.0.30, Clang, wasm-ld, pkg/verify cache, wrangler, miniflare, and cf CLI.",
    plan: "Usage: bloodworker plan [dir|fabric.blood|service.blood] [--fabric] [--migrate-scan] [--strict] [--json]\nCompiles FabricGraph, ObligationPlan, and Design IR, failing non-zero on any parse or workflow error.",
    design: "Usage: bloodworker design lock [dir] [--authority-dir OUTSIDE_DIR] [--json]\nSigns and approves .bloodworker/design.lock using an out-of-workspace Ed25519 Design Authority keypair.",
    lock: "Usage: bloodworker lock [dir] [--authority-dir OUTSIDE_DIR] [--json]\nAlias for 'bloodworker design lock'.",
    authority: "Usage: bloodworker authority init [--dir OUTSIDE_DIR] [--json]\nInitializes out-of-workspace Ed25519 Design Authority & Verifier key paths and prints BLOODWORKER_DESIGN_PUBLIC_KEY / BLOODWORKER_RELEASE_PUBLIC_KEY exports.",
    verify: "Usage: bloodworker verify [dir|service.blood|fabric.blood] [--fabric] [--profile verified] [--strict] [--e2e] [--ui] [--mutations] [--fuzz N|Ns] [--replay bt1_TOKEN] [--guard] [--fix] [--dead] [--env local|staging|prod] [--json]\nRuns Blood check (--all-errors)/lint/test/fuzz/guard, SQLite verification, pkg/verify proofs, live workerd E2E, and workflow mutation checks.",
    build: "Usage: bloodworker build [dir|service.blood|fabric.blood] [--fabric] [--fast] [--strict] [--dead] [--json]\nBuilds zero-import Blood WASM, Worker shell, SQLite migrations, and OpenAPI/MCP/SDK contracts with upfront Blood check (--all-errors), lint, SQL & RPC validation.",
    lint: "Usage: bloodworker lint [dir|service.blood] [--fix] [--dry-run] [--dead] [--strict] [--json]\nRuns Blood check (--all-errors) + blood lint [--fix] [--dead] on service.blood and syncs safe auto-repairs back to source.",
    release: "Usage: bloodworker release check --run <RUN_ID> [--target local|staging|prod] [--simulate-prod] [--dir dir] [--json]\nValidates Ed25519-signed release-manifest.json, candidate inventory drift, obligations, and target gates.",
    deploy: "Usage: bloodworker deploy [dir] [--fabric] [--env dev|staging|prod] [--verified-run <RUN_ID>] [--dry-run] [--canary]\nDeploys a verified service or promotes a verified fabric run with zero rebuilds.",
    print: `Usage: bloodworker print <${BLUEPRINT_NAMES.join("|")}|fabric|verified-fabric> [dir] [--name NAME] [--profile verified] [--force]`,
    scenario: "Usage: bloodworker scenario run <SCENARIO_ID> [--run RUN_ID] [--seed N] [--target dir] [--json]",
    diagnose: "Usage: bloodworker diagnose --run <RUN_ID> [--target dir] [--json]",
    guide: `Usage: bloodworker guide [${GUIDE_TOPIC_NAMES.join("|")}|list|full|spec-md|skill] [--json]`,
  };
  if (helps[cmd]) {
    console.log(helps[cmd]);
  } else {
    printUsage();
  }
}

function isFabricTarget(targetArg, flags) {
  if (flags.fabric) return true;
  const resolved = path.resolve(targetArg || ".");
  if (fs.existsSync(resolved)) {
    const st = fs.statSync(resolved);
    if (st.isFile() && path.basename(resolved) === "fabric.blood") return true;
    if (st.isDirectory() && fs.existsSync(path.join(resolved, "fabric.blood")) && !fs.existsSync(path.join(resolved, "service.blood"))) {
      return true;
    }
  }
  return false;
}

export async function runCli(argv) {
  const hasNoDocker = argv.includes("--no-docker") || argv.includes("--docker=false");
  const hasDockerFlag = argv.includes("--docker") || argv.includes("--docker=true");
  const strippedArgv = stripDockerFlags(argv);
  const firstToken = strippedArgv[0];
  const isMetaQuery =
    !firstToken || firstToken === "-h" || firstToken === "--help" || firstToken === "-v" || firstToken === "--version";
  const shouldUseDocker =
    !hasNoDocker &&
    process.env.BLOODWORKER_IN_CONTAINER !== "1" &&
    (hasDockerFlag || (process.env.BLOODWORKER_DOCKER === "1" && !isMetaQuery));

  if (shouldUseDocker) {
    const dockerRes = await runInDocker(strippedArgv, { cwd: process.cwd() });
    if (!dockerRes.ok) {
      process.exitCode = dockerRes.exitCode || 1;
    }
    return;
  }

  const [cmd, ...rest] = strippedArgv;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printUsage();
    return;
  }
  if (cmd === "-v" || cmd === "--version") {
    console.log(`bloodworker v${BLOODWORKER_VERSION} (blood v${BLOOD_VERSION})`);
    return;
  }

const ALLOWED_FLAGS_BY_CMD = {
  doctor: new Set(["json", "fix", "smoke", "help", "h"]),
  plan: new Set(["fabric", "migrate-scan", "strict", "json", "help", "h"]),
  design: new Set(["authority-dir", "dir", "json", "help", "h"]),
  lock: new Set(["authority-dir", "dir", "json", "help", "h"]),
  authority: new Set(["dir", "json", "help", "h"]),
  capabilities: new Set(["json", "help", "h"]),
  init: new Set(["blueprint", "name", "devcontainer", "force", "shard", "providers", "resumable", "vectorize", "ai-search", "memory", "json", "help", "h"]),
  print: new Set(["name", "profile", "force", "shard", "providers", "resumable", "vectorize", "ai-search", "memory", "json", "help", "h"]),
  build: new Set(["fabric", "fast", "release", "strict", "dead", "env", "json", "help", "h"]),
  lint: new Set(["fix", "dry-run", "dead", "strict", "json", "help", "h"]),
  verify: new Set(["fabric", "profile", "e2e", "ui", "strict", "mutations", "fuzz", "replay", "guard", "fix", "dead", "env", "target", "json", "help", "h"]),
  diagnose: new Set(["run", "target", "dir", "json", "help", "h"]),
  scenario: new Set(["run", "seed", "target", "dir", "json", "help", "h"]),
  release: new Set(["run", "target", "simulate-prod", "dir", "json", "help", "h"]),
  diff: new Set(["json", "allow-breaking", "infra", "env", "help", "h"]),
  dev: new Set(["fabric", "port", "release", "remote", "ip", "dry-run", "json", "help", "h"]),
  login: new Set(["dry-run", "json", "help", "h"]),
  secrets: new Set(["env", "dry-run", "generate-approval-secret", "json", "help", "h"]),
  deploy: new Set(["fabric", "env", "verified-run", "dry-run", "canary", "canary-url", "canary-preview-url", "skip-secret-check", "skip-preflight", "adopt-existing-migrations", "existing-migration-tag", "adopt-do-classes", "json", "help", "h"]),
  preview: new Set(["fabric", "branch", "teardown", "dry-run", "json", "help", "h"]),
  destroy: new Set(["env", "confirm-prod", "dry-run", "json", "help", "h"]),
  replay: new Set(["namespace", "method", "path", "body", "status", "json", "help", "h"]),
  mcp: new Set(["help", "h"]),
  guide: new Set(["json", "help", "h"]),
};

function assertKnownFlags(cmd, flags) {
  const allowed = ALLOWED_FLAGS_BY_CMD[cmd];
  if (!allowed) return;
  const unknown = Object.keys(flags).filter((k) => !allowed.has(k));
  if (unknown.length > 0) {
    const rendered = unknown.map((k) => `--${k}`).join(", ");
    throw new Error(
      `Unknown flag(s) for 'bloodworker ${cmd}': ${rendered}. Run 'bloodworker ${cmd} --help' to see supported options.`
    );
  }
}

  const { positional, flags } = parseFlags(rest);
  if (flags.help || flags.h) {
    printSubcommandHelp(cmd);
    return;
  }
  assertKnownFlags(cmd, flags);

  if (cmd === "authority") {
    const sub = positional[0] || "init";
    if (sub !== "init" && sub !== "keys" && sub !== "status") {
      throw new Error("Usage: bloodworker authority init [--dir OUTSIDE_DIR] [--json]");
    }
    const authDir = path.resolve(
      typeof flags.dir === "string" && flags.dir.trim()
        ? flags.dir.trim()
        : path.join(os.homedir(), ".bloodworker", "authority", "default")
    );
    const cwdRoot = path.resolve(process.cwd());
    if (
      (fs.existsSync(path.join(cwdRoot, "fabric.blood")) || fs.existsSync(path.join(cwdRoot, "service.blood"))) &&
      isPathInsideRoot(authDir, cwdRoot)
    ) {
      throw new Error(
        `Design authority directory '${authDir}' MUST live outside the candidate workspace '${cwdRoot}' (symlinked paths inside workspace are rejected). Pass --dir <outside-path>.`
      );
    }
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const privPath = path.join(authDir, "design-authority.key.pem");
    const pubPath = path.join(authDir, "design-authority.pub.pem");
    let created = false;
    if (!fs.existsSync(privPath) || !fs.existsSync(pubPath)) {
      const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
      fs.writeFileSync(privPath, privateKey.export({ type: "pkcs8", format: "pem" }).toString(), { mode: 0o600 });
      fs.writeFileSync(pubPath, publicKey.export({ type: "spki", format: "pem" }).toString(), { mode: 0o644 });
      created = true;
    }
    const pubPem = fs.readFileSync(pubPath, "utf8");
    const keyId = crypto
      .createHash("sha256")
      .update(crypto.createPublicKey(pubPem).export({ type: "spki", format: "der" }))
      .digest("hex")
      .slice(0, 16);
    const trustDir = resolveTrustDir({});
    const verifierKeyPair = getOrCreateSigningKeyPair({ trustDir });
    const verifierPubPath = verifierKeyPair.publicKeyPath || path.join(trustDir, "verifier.ed25519.pub.pem");
    const out = {
      ok: true,
      command: `authority ${sub}`,
      created,
      authorityDir: authDir,
      designPrivateKeyPath: privPath,
      designPublicKeyPath: pubPath,
      designKeyId: keyId,
      trustDir,
      verifierPublicKeyPath: verifierPubPath,
      exports: {
        BLOODWORKER_DESIGN_PUBLIC_KEY: pubPath,
        BLOODWORKER_RELEASE_PUBLIC_KEY: verifierPubPath,
      },
    };
    if (flags.json) {
      console.log(JSON.stringify(out, null, 2));
    } else {
      console.log(`BloodWorker Design Authority (${created ? "created" : "ready"})`);
      console.log(`  Authority dir : ${authDir}`);
      console.log(`  Design key ID : ${keyId}`);
      console.log(`  Export design : export BLOODWORKER_DESIGN_PUBLIC_KEY="${pubPath}"`);
      console.log(`  Export release: export BLOODWORKER_RELEASE_PUBLIC_KEY="${verifierPubPath}"`);
    }
    return;
  }

  if (cmd === "design" || cmd === "lock") {
    const sub = cmd === "lock" ? "lock" : positional[0];
    const targetArg = cmd === "lock" ? positional[0] || "." : positional[1] || ".";
    if (sub !== "lock") {
      throw new Error("Usage: bloodworker design lock [dir] [--authority-dir OUTSIDE_DIR] [--json]");
    }
    const rootDir = path.resolve(targetArg);
    const slug = path.basename(rootDir).replace(/[^a-zA-Z0-9_-]/g, "_") || "workspace";
    const authDir = path.resolve(
      typeof flags["authority-dir"] === "string" && flags["authority-dir"].trim()
        ? flags["authority-dir"].trim()
        : typeof flags.dir === "string" && flags.dir.trim()
          ? flags.dir.trim()
          : path.join(os.homedir(), ".bloodworker", "authority", slug)
    );
    if (isPathInsideRoot(authDir, rootDir)) {
      throw new Error(
        `Design authority directory '${authDir}' MUST live outside the candidate workspace '${rootDir}' (including symlinks). Pass --authority-dir <outside-path>.`
      );
    }
    fs.mkdirSync(authDir, { recursive: true, mode: 0o700 });
    const privPath = path.join(authDir, "design-authority.key.pem");
    const pubPath = path.join(authDir, "design-authority.pub.pem");
    if (!fs.existsSync(privPath) || !fs.existsSync(pubPath)) {
      const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
      fs.writeFileSync(privPath, privateKey.export({ type: "pkcs8", format: "pem" }).toString(), { mode: 0o600 });
      fs.writeFileSync(pubPath, publicKey.export({ type: "spki", format: "pem" }).toString(), { mode: 0o644 });
    }
    const privPem = fs.readFileSync(privPath, "utf8");
    const pubPem = fs.readFileSync(pubPath, "utf8");
    const comp = compileFabricGraph(rootDir, { strict: true, fabric: true });
    if (!comp.ok || !comp.graph) {
      const msg = (comp.diagnostics || []).map((d) => `${d.code}: ${d.observed || d.repair}`).join("; ") || (comp.blockers || []).join(", ");
      throw new Error(`Cannot sign .bloodworker/design.lock — fabric compilation failed: ${msg}`);
    }
    const { plan } = deriveObligationPlan(comp.graph, { rootDir });
    const signed = signAcceptedDesignLock(rootDir, comp.graph, plan, privPem, {
      status: "approved",
      approvedBy: process.env.USER || "design-authority",
      authorityDir: authDir,
      designKeyDir: authDir,
      privateKeyPath: privPath,
      publicKeyPath: pubPath,
    });
    const out = {
      ok: true,
      command: "design lock",
      rootDir,
      lockPath: signed.lockPath || path.join(rootDir, ".bloodworker", "design.lock"),
      status: signed.lock?.status || "approved",
      keyId: signed.keyId || signed.lock?.designSignature?.keyId || null,
      graphDigest: comp.graph.graph_digest,
      designPublicKeyPath: pubPath,
      authorityDir: authDir,
      nextStep: `export BLOODWORKER_DESIGN_PUBLIC_KEY="${pubPath}"`,
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "doctor") {
    const targetCwd = positional[0] ? path.resolve(positional[0]) : process.cwd();
    const res = runDoctor({
      json: Boolean(flags.json),
      fix: Boolean(flags.fix),
      smoke: Boolean(flags.smoke),
      cwd: targetCwd,
    });
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      process.stdout.write(formatDoctorReport(res));
    }
    if (!res.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "init") {
    const res = initProject(positional[0], flags);
    console.log(
      JSON.stringify(
        {
          ok: true,
          command: "init",
          blueprint: res.blueprint,
          service: res.serviceName,
          targetDir: res.targetDir,
          files: res.written,
          nextSteps: [
            `cd ${path.relative(process.cwd(), res.targetDir) || "."}`,
            "bloodworker doctor",
            "bloodworker verify",
            "bloodworker dev",
          ],
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "diff") {
    if (flags.infra) {
      const target = positional[0] || ".";
      const { serviceFile, serviceDir } = resolveServiceEntry(target);
      const spec = parseBloodSpec(fs.readFileSync(serviceFile, "utf8"), serviceFile, serviceDir);
      const env = typeof flags.env === "string" ? flags.env : "prod";
      const state = loadDeployState(path.join(serviceDir, ".bw"), env);
      const plan = planInfraDiff(spec, state, { env });
      console.log(JSON.stringify({ ok: true, command: "diff --infra", ...plan }, null, 2));
      return;
    }
    const [oldArg, newArg] = positional;
    if (!oldArg || !newArg) {
      throw new Error("Usage: bloodworker diff <old.blood> <new.blood> [--json] [--allow-breaking] | bloodworker diff --infra [dir] [--env ENV]");
    }
    const res = diffServiceFiles(oldArg, newArg);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`BloodWorker Diff: ${res.oldFile} -> ${res.newFile}`);
      for (const s of res.safe) console.log(`  [SAFE]     ${s.kind}: ${s.target} — ${s.detail}`);
      for (const b of res.breaking) console.log(`  [BREAKING] ${b.kind}: ${b.target} — ${b.detail}`);
      if (res.sqlMigration) console.log(`\nSuggested SQL Migration:\n${res.sqlMigration}`);
      console.log(`\nSummary: ${res.safe.length} safe, ${res.breaking.length} breaking`);
    }
    if (!res.ok && !flags["allow-breaking"]) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "guide") {
    const topic = positional[0] || "overview";
    if (flags.json) {
      if (topic === "list") {
        console.log(
          JSON.stringify(
            {
              ok: true,
              bloodworker_version: BLOODWORKER_VERSION,
              blood_version: BLOOD_VERSION,
              topics: GUIDE_TOPIC_NAMES.map((name) => ({
                name,
                summary: GUIDE_TOPICS[name].summary,
              })),
            },
            null,
            2
          )
        );
        return;
      }
      const content =
        topic === "full"
          ? renderLlmsFullTxt()
          : topic === "spec-md" || topic === "spec.md"
            ? renderSpecMd()
            : topic === "skill" || topic === "skill.md"
              ? renderSkillMd()
              : renderGuideTopic(topic);
      console.log(
        JSON.stringify(
          {
            ok: true,
            topic,
            bloodworker_version: BLOODWORKER_VERSION,
            blood_version: BLOOD_VERSION,
            content,
          },
          null,
          2
        )
      );
      return;
    }
    if (topic === "list") {
      process.stdout.write(renderGuideList());
      return;
    }
    if (topic === "full") {
      process.stdout.write(renderLlmsFullTxt());
      return;
    }
    if (topic === "spec-md" || topic === "spec.md") {
      process.stdout.write(renderSpecMd());
      return;
    }
    if (topic === "skill" || topic === "skill.md") {
      process.stdout.write(renderSkillMd());
      return;
    }
    process.stdout.write(renderGuideTopic(topic));
    return;
  }

  if (cmd === "print") {
    const [blueprint, dirArg] = positional;
    if (!blueprint) {
      throw new Error(`Missing blueprint name. Available: ${BLUEPRINT_NAMES.join(", ")}, fabric, verified-fabric`);
    }
    if (blueprint === "fabric" || blueprint === "verified-fabric") {
      const fabricFlags = blueprint === "verified-fabric" ? { ...flags, profile: "verified" } : flags;
      const res = printFabricWorkspace(path.resolve(dirArg || "my-platform"), fabricFlags);
      console.log(JSON.stringify({ ...res, ok: true, command: "print", blueprint }, null, 2));
      return;
    }
    const res = printBlueprint(blueprint, dirArg, flags);
    console.log(
      JSON.stringify(
        {
          ok: true,
          command: "print",
          blueprint: res.blueprint,
          service: res.serviceName,
          files: res.written,
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "build") {
    const target = positional[0] || ".";
    const fast = Boolean(flags.fast) && !flags.release;
    if (isFabricTarget(target, flags)) {
      const res = buildFabricWorkspace(target, {
        quiet: Boolean(flags.json),
        fast,
        strict: Boolean(flags.strict),
        dead: Boolean(flags.dead),
        env: typeof flags.env === "string" ? flags.env : "prod",
      });
      console.log(JSON.stringify({ ...res, ok: true, command: "build --fabric", fast }, null, 2));
      return;
    }
    const res = buildService(target, {
      quiet: Boolean(flags.json),
      fast,
      strict: Boolean(flags.strict),
      dead: Boolean(flags.dead),
      env: typeof flags.env === "string" ? flags.env : "prod",
    });
    console.log(
      JSON.stringify(
        {
          ok: true,
          command: "build",
          service: res.spec.name,
          version: res.spec.version,
          fast: res.fastMode,
          durationMs: res.durationMs,
          routes: res.spec.routes.length,
          outDir: res.outDir,
          wasmBytes: res.wasmBytes,
          wasmGzipBytes: res.wasmGzipBytes,
          withinWasmBudget: res.withinWasmBudget,
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "lint") {
    const target = positional[0] || ".";
    const res = lintService(target, {
      fix: Boolean(flags.fix),
      dryRun: Boolean(flags["dry-run"]),
      dead: Boolean(flags.dead),
      strict: Boolean(flags.strict),
    });
    console.log(JSON.stringify({ ...res, command: "lint" }, null, 2));
    if (!res.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "capabilities") {
    const caps = listCapabilities();
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, schemaVersion: "1.0.0", capabilities: caps }, null, 2));
    } else {
      for (const c of caps) {
        console.log(`${c.id}@${c.version} (${c.kind}) localExec=${c.support?.localExecution} localVerify=${c.support?.localVerification} stagingVerify=${c.support?.stagingVerification}`);
      }
    }
    return;
  }

  if (cmd === "plan") {
    const target = positional[0] || ".";
    const resolvedTarget = path.resolve(target);
    const fabricCandidate = fs.existsSync(resolvedTarget) && fs.statSync(resolvedTarget).isFile()
      ? resolvedTarget
      : path.join(resolvedTarget, "fabric.blood");
    const hasBw22Workflow =
      fs.existsSync(fabricCandidate) &&
      /@(?:bloodworker|bw)\.(?:workflow|transition)\b/.test(fs.readFileSync(fabricCandidate, "utf8"));
    if (flags["migrate-scan"] || hasBw22Workflow) {
      let legacyEnvelope = undefined;
      if (!flags["migrate-scan"]) {
        try {
          const designIr = compileDesignIr(resolvedTarget, { strict: Boolean(flags.strict) });
          const lock = verifyDesignLock(resolvedTarget, designIr, { requireApproved: false });
          const caps = listCapabilities();
          legacyEnvelope = {
            command: "plan",
            designDigest: designIr.designDigest,
            schemaVersion: designIr.schemaVersion,
            project: designIr.project,
            routesCount: designIr.routes.length,
            resourcesCount: designIr.resources.length,
            edgesCount: designIr.edges.length,
            obligationsCount: designIr.obligations.length,
            lock,
            capabilitiesCount: caps.length,
            designIr,
          };
        } catch {
          // executeBw22Plan will emit structured BW-022 diagnostics on malformed specs
        }
      }
      const planOut = await executeBw22Plan(target, {
        surface: process.env.CI ? "ci" : "cli",
        fabric: isFabricTarget(target, flags),
        migrateScan: Boolean(flags["migrate-scan"]),
        strict: Boolean(flags.strict),
        ...(legacyEnvelope ? { legacyEnvelope } : {}),
      });
      console.log(JSON.stringify(planOut, null, 2));
      if (planOut.exitCode) process.exitCode = planOut.exitCode;
      return;
    }
    const designIr = compileDesignIr(resolvedTarget, { strict: Boolean(flags.strict) });
    const lock = verifyDesignLock(resolvedTarget, designIr, { requireApproved: false });
    const caps = listCapabilities();
    const out = buildBw22Envelope(
      {
        ok: true,
        command: "plan",
        designDigest: designIr.designDigest,
        schemaVersion: designIr.schemaVersion,
        project: designIr.project,
        routesCount: designIr.routes.length,
        resourcesCount: designIr.resources.length,
        edgesCount: designIr.edges.length,
        obligationsCount: designIr.obligations.length,
        lock,
        capabilitiesCount: caps.length,
        designIr,
      },
      "pass",
      []
    );
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "diagnose") {
    const runId = typeof flags.run === "string" ? flags.run : positional[0];
    const explicitDir = typeof flags.target === "string" ? flags.target : typeof flags.dir === "string" ? flags.dir : null;
    let targetDir = path.resolve(explicitDir || ".");
    if (!explicitDir && runId && !loadRunEvidence(targetDir, runId)) {
      const altCommerce = path.resolve("examples", "verified-commerce-fabric");
      const altAlloc = path.resolve("examples", "verified-allocation-fabric");
      if (loadRunEvidence(altCommerce, runId)) {
        targetDir = altCommerce;
      } else if (loadRunEvidence(altAlloc, runId)) {
        targetDir = altAlloc;
      }
    }
    const diagOut = await executeBw22Diagnose(targetDir, runId || "", {
      surface: process.env.CI ? "ci" : "cli",
    });
    console.log(JSON.stringify(diagOut, null, 2));
    if (diagOut.exitCode) process.exitCode = diagOut.exitCode;
    return;
  }

  if (cmd === "scenario") {
    const sub = positional[0];
    const scenarioId = positional[1];
    if (sub !== "run" || !scenarioId) {
      throw new Error("Usage: bloodworker scenario run <SCENARIO_ID> [--run RUN_ID] [--seed N] [--target dir] [--json]");
    }
    const seed = typeof flags.seed === "string" || typeof flags.seed === "number" ? Number(flags.seed) : undefined;
    const targetDir = typeof flags.target === "string" ? path.resolve(flags.target) : process.cwd();
    const runId = typeof flags.run === "string" ? flags.run : undefined;
    if (runId || scenarioId.startsWith("ALLOC-") || scenarioId.startsWith("T04-") || scenarioId.startsWith("T05-")) {
      const bwRes = await executeBw22ScenarioRun(targetDir, scenarioId, {
        surface: process.env.CI ? "ci" : "cli",
        ...(seed !== undefined && Number.isFinite(seed) ? { seed } : {}),
        ...(runId ? { runId } : {}),
      });
      console.log(JSON.stringify(bwRes, null, 2));
      if (bwRes.exitCode) process.exitCode = bwRes.exitCode;
      return;
    }
    const res = await runNamedScenario(scenarioId, {
      ...(seed !== undefined && Number.isFinite(seed) ? { seed } : {}),
      ...(typeof flags.target === "string" ? { targetDir } : {}),
      json: Boolean(flags.json),
    });
    const envOut = buildBw22Envelope(res, res.ok ? "pass" : "failed", []);
    console.log(JSON.stringify(envOut, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (cmd === "release") {
    const sub = positional[0];
    if (sub !== "check") {
      throw new Error("Usage: bloodworker release check --run <RUN_ID> [--target local|staging|prod] [--simulate-prod] [--dir dir] [--json]");
    }
    const runId = typeof flags.run === "string" ? flags.run : undefined;
    const target = typeof flags.target === "string" ? flags.target : "local";
    const explicitDir = typeof flags.dir === "string" ? flags.dir : null;
    let rootDir = path.resolve(explicitDir || ".");
    if (!explicitDir && runId && !loadRunEvidence(rootDir, runId)) {
      const altCommerce = path.resolve("examples", "verified-commerce-fabric");
      const altAlloc = path.resolve("examples", "verified-allocation-fabric");
      if (loadRunEvidence(altCommerce, runId)) {
        rootDir = altCommerce;
      } else if (loadRunEvidence(altAlloc, runId)) {
        rootDir = altAlloc;
      }
    }
    const relOut = await executeBw22ReleaseCheck(rootDir, runId || "", target, {
      surface: process.env.CI ? "ci" : "cli",
      simulateProd: Boolean(flags["simulate-prod"]),
    });
    console.log(JSON.stringify(relOut, null, 2));
    if (relOut.exitCode) process.exitCode = relOut.exitCode;
    return;
  }

  if (cmd === "verify") {
    const target = positional[0] || ".";
    const runE2e = Boolean(flags.e2e) || Boolean(flags.ui);
    const runUi = Boolean(flags.ui);
    const validatedFlags = validateBloodVerifyFlags(flags);
    if (isFabricTarget(target, flags)) {
      if (validatedFlags.replay) {
        throw new Error(
          `Flag '--replay' targets a single service; run 'bloodworker verify <service-dir> --replay ${shellSingleQuote(validatedFlags.replay)}'`
        );
      }
      try {
        const res = await verifyFabricWorkspaceLive(target, {
          quiet: true,
          e2e: runE2e,
          ui: runUi,
          strict: Boolean(flags.strict),
          dead: Boolean(flags.dead),
          fix: Boolean(flags.fix),
          fuzz: validatedFlags.fuzz || undefined,
          guard: validatedFlags.guard,
          profile: typeof flags.profile === "string" ? flags.profile : undefined,
          target:
            typeof flags.target === "string"
              ? flags.target
              : typeof flags.env === "string"
                ? flags.env
                : undefined,
          runMutations: Boolean(flags.mutations),
        });
        const verdict = res.ok ? "pass" : res.report?.exitCode === 2 ? "blocked" : "failed";
        const diags = extractVerifyReportDiagnostics(res, verdict, "fabric.blood");
        const out = buildBw22Envelope(
          {
            ...res.report,
            ok: res.ok,
            status: res.ok ? "PASS" : res.report?.exitCode === 2 ? "BLOCKED" : "FAIL",
            command: "verify --fabric",
            runId: res.runId,
            evidencePath: res.evidencePath,
          },
          verdict,
          diags
        );
        console.log(JSON.stringify(out, null, 2));
        if (!res.ok) {
          process.exitCode = res.report?.exitCode || out.exitCode || 1;
        }
        return;
      } catch (err) {
        if (!flags.json) throw err;
        const cur = loadCurrentDecision(path.resolve(target));
        const msg = err instanceof Error ? err.message : String(err);
        const errCodeRaw = /** @type {any} */ (err)?.code;
        const isBlocked = errCodeRaw === "PEER_MISSING" || errCodeRaw === "MINIFLARE_UNAVAILABLE" || errCodeRaw === "BLOCKED";
        const verdict = isBlocked ? "blocked" : "failed";
        const bwCode =
          typeof errCodeRaw === "string" && /^BW_[A-Z0-9_]{3,60}$/.test(errCodeRaw)
            ? errCodeRaw
            : isBlocked
              ? "BW_VERIFY_BLOCKED"
              : "BW_VERIFY_FAILED";
        const out = buildBw22Envelope(
          {
            ok: false,
            status: isBlocked ? "BLOCKED" : "FAIL",
            command: "verify --fabric",
            runId: cur?.runId || null,
            gates: cur?.gates || {},
            localCandidate: false,
            error: msg,
          },
          verdict,
          [
            {
              code: bwCode,
              rule_id: null,
              service: null,
              operation: null,
              location: { file: "fabric.blood", line: /** @type {any} */ (err)?.lineNo || 1 },
              expected: "PASS",
              observed: msg,
              repair: "Inspect the failing service spec, Blood unit test, or workflow contract and re-run verify.",
              owner: isBlocked ? "release" : "implementation",
              retryable: false,
            },
          ]
        );
        console.log(JSON.stringify(out, null, 2));
        process.exitCode = out.exitCode || (isBlocked ? 2 : 1);
        return;
      }
    }
    const { report, reportPath } = verifyService(target, {
      quiet: true,
      e2e: runE2e,
      ui: runUi,
      strict: Boolean(flags.strict),
      fuzz: validatedFlags.fuzz || undefined,
      replay: validatedFlags.replay || undefined,
      guard: validatedFlags.guard,
      fix: Boolean(flags.fix),
      dead: Boolean(flags.dead),
      allowSqlFailureReport: true,
    });
    const svcVerdict = report.ok ? "pass" : "failed";
    const svcDiags = extractVerifyReportDiagnostics(report, svcVerdict, "service.blood");
    const svcOut = buildBw22Envelope({ ...report, reportPath }, svcVerdict, svcDiags);
    console.log(JSON.stringify(svcOut, null, 2));
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "dev") {
    const target = positional[0] || ".";
    const port = Number(flags.port || 8787);
    const fast = !flags.release;
    const base = `http://127.0.0.1:${port}`;
    const printDevBanner = (serviceLabel, durationMs) => {
      console.log(`\nBloodWorker v${BLOODWORKER_VERSION} Local Edge Dev Server (${serviceLabel})`);
      console.log(`  Build Mode : ${fast ? "--fast (--opt 0 --lto thin)" : "--release (full LTO)"} in ${durationMs}ms`);
      console.log(`  Endpoints  :`);
      console.log(`    Root / App    ${base}/`);
      console.log(`    Playground    ${base}/docs`);
      console.log(`    OpenAPI 3.1   ${base}/openapi.json`);
      console.log(`    LLMs Manifest ${base}/llms.txt`);
      console.log(`    MCP JSON-RPC  ${base}/mcp`);
      console.log(`    WS/SSE Ticket ${base}/v1/auth/realtime-ticket`);
      console.log(`  Local Dev Bearer Keys (loopback BLOODWORKER_DEV_MODE=true only):`);
      console.log(`    read_only     bw_dev_ro_key`);
      console.log(`    standard      bw_dev_std_key`);
      console.log(`    admin         bw_dev_admin_key\n`);
    };

    if (isFabricTarget(target, flags)) {
      const t0 = Date.now();
      const plan = getFabricDevPlan(target, { port, fast, quiet: Boolean(flags.json) });
      if (flags["dry-run"] || flags.json) {
        console.log(JSON.stringify(plan, null, 2));
        return;
      }
      printDevBanner(`fabric:${plan.fabric} [${plan.deployOrder.join(" -> ")}]`, Date.now() - t0);
      const child = spawn(plan.command, plan.args, { stdio: "inherit" });
      await new Promise((resolve, reject) => {
        child.on("exit", (code) => (code === 0 ? resolve(undefined) : reject(new Error(`fabric wrangler dev exited ${code}`))));
        child.on("error", reject);
      });
      return;
    }
    const res = buildService(target, { fast });
    printDevBanner(`${res.spec.name}@${res.spec.version}`, res.durationMs);
    const hasAiBinding = (res.spec.bindings || []).some((b) => b.kind === "ai");
    const localWranglerCfg = path.join(res.outDir, "wrangler.local.jsonc");
    const wranglerCfg =
      !flags.remote && hasAiBinding && fs.existsSync(localWranglerCfg)
        ? localWranglerCfg
        : path.join(res.outDir, "wrangler.jsonc");
    const bindIp = typeof flags.ip === "string" ? flags.ip : process.env.BLOODWORKER_IN_CONTAINER === "1" ? "0.0.0.0" : "127.0.0.1";
    const devArgs = ["dev", "-c", wranglerCfg, "--port", String(port), "--ip", bindIp, "--var", "BLOODWORKER_DEV_MODE:true"];
    if (!flags.remote) devArgs.splice(1, 0, "--local");
    const child = spawn("wrangler", devArgs, { stdio: "inherit" });
    await new Promise((resolve, reject) => {
      child.on("exit", (code) => (code === 0 ? resolve(undefined) : reject(new Error(`wrangler dev exited ${code}`))));
      child.on("error", reject);
    });
    return;
  }

  if (cmd === "login") {
    const res = cfLogin({ dryRun: Boolean(flags["dry-run"]) });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "secrets") {
    const sub = positional[0] === "push" || positional[0] === "check" ? positional[0] : "push";
    const target = (positional[0] === "push" || positional[0] === "check" ? positional[1] : positional[0]) || ".";
    const { serviceFile, serviceDir } = resolveServiceEntry(target);
    const spec = parseBloodSpec(fs.readFileSync(serviceFile, "utf8"), serviceFile, serviceDir);
    const env = typeof flags.env === "string" ? flags.env : "prod";
    if (sub === "check") {
      const readiness = checkSecretReadiness(spec, { serviceDir, env });
      console.log(JSON.stringify(readiness, null, 2));
      if (!readiness.ok) process.exitCode = 1;
      return;
    }
    const pushed = pushSecrets(spec, serviceDir, {
      env,
      dryRun: Boolean(flags["dry-run"]),
      generateApprovalSecret: Boolean(flags["generate-approval-secret"]),
    });
    console.log(JSON.stringify(pushed, null, 2));
    return;
  }

  if (cmd === "deploy") {
    const target = positional[0] || ".";
    const rawEnvFlag = typeof flags.env === "string" && flags.env.trim() ? flags.env.trim().toLowerCase() : "prod";
    const env = rawEnvFlag === "production" ? "prod" : rawEnvFlag;
    const dryRun = Boolean(flags["dry-run"]);
    const verifiedRun = typeof flags["verified-run"] === "string" ? flags["verified-run"].trim() : "";
    if (isFabricTarget(target, flags)) {
      const emitFabricDeployError = (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        const rawCode = /** @type {any} */ (err)?.code;
        const bwCode =
          typeof rawCode === "string" && /^BW_[A-Z0-9_]{3,60}$/.test(rawCode)
            ? rawCode
            : typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{2,56}$/.test(rawCode)
              ? `BW_${rawCode}`
              : "BW_DEPLOY_BLOCKED";
        const out = buildBw22Envelope(
          {
            ok: false,
            status: "BLOCKED",
            command: "deploy --fabric",
            ...(typeof rawCode === "string" ? { code: rawCode } : {}),
            env,
            dryRun,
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
              repair: "Verify the fabric workspace and pass a valid --env and --verified-run <RUN_ID>.",
              owner: "release",
              retryable: false,
            },
          ]
        );
        console.log(JSON.stringify(out, null, 2));
        process.exitCode = out.exitCode || 2;
      };

      if (verifiedRun) {
        try {
          const res = await deployFabricWorkspace(target, {
            env,
            dryRun,
            canary: Boolean(flags.canary),
            verifiedRun,
            quiet: Boolean(flags.json),
          });
          console.log(JSON.stringify(res, null, 2));
          if (!res.ok) {
            process.exitCode = "exitCode" in res && res.exitCode ? res.exitCode : 2;
          }
        } catch (err) {
          emitFabricDeployError(err);
        }
        return;
      }
      if (!dryRun) {
        const rootDir = path.resolve(target);
        const fabricBloodPath = fs.existsSync(rootDir) && fs.statSync(rootDir).isFile()
          ? rootDir
          : path.join(rootDir, "fabric.blood");
        if (
          (env === "prod" || env === "staging") &&
          fs.existsSync(fabricBloodPath) &&
          /@(?:bloodworker|bw)\.(?:workflow|transition)\b/.test(fs.readFileSync(fabricBloodPath, "utf8"))
        ) {
          const reqOut = buildBw22Envelope(
            { ok: false, status: "BLOCKED", command: "deploy --fabric", env, runId: null },
            "blocked",
            [
              {
                code: "BW_DEPLOY_VERIFIED_RUN_REQUIRED",
                rule_id: null,
                service: null,
                operation: null,
                location: { file: "fabric.blood", line: 1 },
                expected: "--verified-run <RUN_ID>",
                observed: "missing",
                repair: "Pass --verified-run <RUN_ID> referencing an immutable, freshly verified release manifest for staging/prod workflow fabrics.",
                owner: "release",
                retryable: false,
              },
            ]
          );
          console.log(JSON.stringify(reqOut, null, 2));
          process.exitCode = reqOut.exitCode || 2;
          return;
        }
        const hasLock = fs.existsSync(path.join(rootDir, ".bloodworker", "design.lock"));
        let hasVerifiedService = false;
        try {
          const loaded = loadFabricAndSpecs(target);
          hasVerifiedService =
            loaded.fabric?.profile === "verified" ||
            [...loaded.serviceSpecsMap.values()].some((s) => s?.profile === "verified");
        } catch {
          // surface parse/load errors cleanly in deployFabricWorkspace below
        }
        if (flags["skip-preflight"] && (hasLock || hasVerifiedService)) {
          const bypassOut = buildBw22Envelope(
            {
              ok: false,
              status: "FAIL",
              command: "deploy --fabric",
              code: "PREFLIGHT_BYPASS_FORBIDDEN",
              error: "Cannot use --skip-preflight on a verified workspace or one with .bloodworker/design.lock",
            },
            "failed",
            [
              {
                code: "BW_PREFLIGHT_BYPASS_FORBIDDEN",
                rule_id: null,
                service: null,
                operation: null,
                location: { file: "fabric.blood", line: 1 },
                expected: "release preflight check enabled",
                observed: "--skip-preflight",
                repair: "Remove --skip-preflight and run release preflight verification before deploying.",
                owner: "release",
                retryable: false,
              },
            ]
          );
          console.log(JSON.stringify(bypassOut, null, 2));
          process.exitCode = 1;
          return;
        }
        if (!flags["skip-preflight"]) {
          const pfTarget = env === "prod" ? "prod" : env === "staging" ? "staging" : "local";
          const pf = await checkReleasePreflight({ rootDir, target: pfTarget });
          if (!pf.ok) {
            const pfVerdict = pf.status === "FAIL" ? "failed" : "blocked";
            const pfDiags = (pf.reasons || []).map((r) => ({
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
            const pfOut = buildBw22Envelope(
              { ok: false, status: pf.status, command: "deploy --fabric", preflight: pf },
              pfVerdict,
              pfDiags
            );
            console.log(JSON.stringify(pfOut, null, 2));
            process.exitCode = pf.exitCode || pfOut.exitCode || 1;
            return;
          }
        }
      }
      try {
        const res = await deployFabricWorkspace(target, {
          env,
          dryRun,
          canary: Boolean(flags.canary),
        });
        const depVerdict = res.ok === false ? "failed" : "pass";
        const depDiags = extractVerifyReportDiagnostics(res, depVerdict, "fabric.blood");
        const wrappedDep = buildBw22Envelope(res, depVerdict, depDiags);
        console.log(JSON.stringify(wrappedDep, null, 2));
        if (res.ok === false) process.exitCode = wrappedDep.exitCode || 1;
      } catch (err) {
        emitFabricDeployError(err);
      }
      return;
    }
    // Hard gate: for governed/verified services, check existing signed release preflight BEFORE
    // running verifyService so we never clobber promoted G7/G8 release evidence on disk.
    let preSpec = null;
    let preServiceDir = null;
    try {
      const entry = resolveServiceEntry(target);
      preServiceDir = entry.serviceDir;
      preSpec = parseBloodSpec(fs.readFileSync(entry.serviceFile, "utf8"), entry.serviceFile, entry.serviceDir);
    } catch {
      // let verifyService surface parse errors cleanly
    }
    const preHasLock = preServiceDir ? fs.existsSync(path.join(preServiceDir, ".bloodworker", "design.lock")) : false;
    const isGoverned = Boolean(preSpec?.profile === "verified" || preHasLock);
    if (!dryRun && flags["skip-preflight"] && isGoverned) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            command: "deploy",
            code: "PREFLIGHT_BYPASS_FORBIDDEN",
            error: "Cannot use --skip-preflight on a verified service or one with .bloodworker/design.lock",
          },
          null,
          2
        )
      );
      process.exitCode = 1;
      return;
    }
    if (!dryRun && isGoverned && preServiceDir && !flags["skip-preflight"]) {
      const pfTarget = env === "prod" ? "prod" : env === "staging" ? "staging" : "local";
      const pf = await checkReleasePreflight({ rootDir: preServiceDir, target: pfTarget });
      if (!pf.ok) {
        console.log(JSON.stringify({ ok: false, command: "deploy", service: preSpec?.name, preflight: pf }, null, 2));
        process.exitCode = pf.exitCode || 1;
        return;
      }
    }
    const { build, report } = verifyService(target, {
      quiet: true,
      ...(isGoverned ? { recordEvidence: false } : {}),
    });
    if (!dryRun && !isGoverned) {
      const hasLock = fs.existsSync(path.join(build.spec.serviceDir, ".bloodworker", "design.lock"));
      if (build.spec.profile === "verified" || hasLock) {
        const pfTarget = env === "prod" ? "prod" : env === "staging" ? "staging" : "local";
        const pf = await checkReleasePreflight({ rootDir: build.spec.serviceDir, runId: report.runId, target: pfTarget });
        if (!pf.ok) {
          console.log(JSON.stringify({ ok: false, command: "deploy", service: build.spec.name, preflight: pf }, null, 2));
          process.exitCode = pf.exitCode || 1;
          return;
        }
      }
    }
    const deployRes = await deployServiceWithCf(build, {
      env,
      dryRun,
      canary: Boolean(flags.canary),
      skipSecretCheck: Boolean(flags["skip-secret-check"]) || dryRun,
      canaryUrl: typeof flags["canary-url"] === "string" ? flags["canary-url"] : undefined,
      canaryPreviewUrl: typeof flags["canary-preview-url"] === "string" ? flags["canary-preview-url"] : undefined,
      adoptExistingMigrations: Boolean(flags["adopt-existing-migrations"]),
      existingMigrationTag: typeof flags["existing-migration-tag"] === "string" ? flags["existing-migration-tag"] : undefined,
      adoptDoClasses: typeof flags["adopt-do-classes"] === "string" ? flags["adopt-do-classes"] : undefined,
    });
    if (deployRes.ok === false) {
      process.exitCode = 1;
      console.log(
        JSON.stringify(
          {
            ok: false,
            command: "deploy",
            driver: detectCfCli().driver,
            env,
            dryRun,
            service: build.spec.name,
            verifiedTests: report.bloodTest.passed,
            wasmGzipBytes: report.wasm.gzipBytes,
            deploy: deployRes,
          },
          null,
          2
        )
      );
      return;
    }
    const openapiJson = fs.readFileSync(path.join(build.outDir, "contracts", "openapi.json"), "utf8");
    const dnsRes =
      build.spec.domains?.length > 0 || /** @type {any} */ (build.spec.emailConfig)?.enabled
        ? await syncDnsRecords(build.spec, { env, dryRun })
        : null;
    const perimRes = await syncPerimeterResources(build.spec, openapiJson, { env, dryRun });
    console.log(
      JSON.stringify(
        {
          ok: true,
          command: "deploy",
          driver: detectCfCli().driver,
          env,
          dryRun,
          service: build.spec.name,
          verifiedTests: report.bloodTest.passed,
          wasmGzipBytes: report.wasm.gzipBytes,
          deploy: deployRes,
          ...(dnsRes ? { dns: dnsRes } : {}),
          ...(perimRes.operations?.length > 0 ? { perimeter: perimRes } : {}),
        },
        null,
        2
      )
    );
    return;
  }

  if (cmd === "preview") {
    const target = positional[0] || ".";
    const branch = typeof flags.branch === "string" ? flags.branch : "";
    if (!branch) {
      throw new Error("Usage: bloodworker preview [target] [--fabric] --branch <name> [--teardown] [--dry-run]");
    }
    const dryRun = Boolean(flags["dry-run"]);
    if (isFabricTarget(target, flags)) {
      const res = previewFabricWorkspace(target, {
        branch,
        teardown: Boolean(flags.teardown),
        dryRun,
      });
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    const { serviceFile, serviceDir } = resolveServiceEntry(target);
    const spec = parseBloodSpec(fs.readFileSync(serviceFile, "utf8"), serviceFile, serviceDir);
    const res = flags.teardown
      ? await teardownPreviewDns(spec, branch, { dryRun })
      : await syncDnsRecords(spec, { previewBranch: branch, dryRun });
    console.log(JSON.stringify({ ...res, ok: true, command: "preview", branch, teardown: Boolean(flags.teardown) }, null, 2));
    return;
  }

  if (cmd === "destroy") {
    const target = positional[0] || ".";
    const env = typeof flags.env === "string" ? flags.env : "";
    if (!env) {
      throw new Error("Usage: bloodworker destroy [target] --env <preview|staging> [--confirm-prod] [--dry-run]");
    }
    const { serviceFile, serviceDir } = resolveServiceEntry(target);
    const spec = parseBloodSpec(fs.readFileSync(serviceFile, "utf8"), serviceFile, serviceDir);
    const res = destroyEnvResources(spec, path.join(serviceDir, ".bw"), {
      env,
      confirmProd: Boolean(flags["confirm-prod"]),
      dryRun: Boolean(flags["dry-run"]),
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "replay") {
    const traceArg = positional[0];
    if (!traceArg) {
      throw new Error("Usage: bloodworker replay <trace_id|trace.json> [--namespace NS]");
    }
    let traceRecord;
    if (fs.existsSync(traceArg) && fs.statSync(traceArg).isFile()) {
      traceRecord = JSON.parse(fs.readFileSync(traceArg, "utf8"));
    } else {
      traceRecord = {
        trace_id: traceArg,
        method: typeof flags.method === "string" ? flags.method : "GET",
        path: typeof flags.path === "string" ? flags.path : "/health",
        body: typeof flags.body === "string" ? flags.body : "",
        expected_status: Number(flags.status || 200),
      };
    }
    const ns = typeof flags.namespace === "string" ? flags.namespace : undefined;
    const bloodTest = generateReplayBloodTest(traceRecord, ns);
    if (flags.json) {
      console.log(JSON.stringify({ ok: true, trace_id: traceRecord.trace_id, bloodTest }, null, 2));
    } else {
      process.stdout.write(bloodTest);
    }
    return;
  }

  if (cmd === "mcp") {
    await startMcpStdioServer().done;
    return;
  }

  throw new Error(`Unknown bloodworker command '${cmd}'. Run 'bloodworker --help' for usage.`);
}
