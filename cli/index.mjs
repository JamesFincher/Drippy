import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { BLUEPRINT_NAMES, renderBlueprint } from "./blueprints.mjs";
import {
  generateEngineBlood,
  generatePackageBlood,
  generatePackageLockBlood,
  generateTestsAndMainBlood,
  getSpecFeatures,
} from "./codegen-blood.mjs";
import {
  extractWasmContracts,
  generateE2eTestMjs,
  generatePythonClient,
  generateTypeScriptClient,
} from "./codegen-contracts.mjs";
import {
  generateMigrationsSql,
  generateWorkerTs,
  generateWranglerJsonc,
} from "./codegen-worker.mjs";
import { diffServiceFiles } from "./diff.mjs";
import {
  BLOOD_VERSION,
  DRIPPY_VERSION,
  GUIDE_TOPICS,
  GUIDE_TOPIC_NAMES,
  renderGuideList,
  renderGuideTopic,
  renderLlmsFullTxt,
} from "./guides.mjs";
import { parseBloodSpec, resolveServiceEntry } from "./parser.mjs";

const MAX_WASM_GZIP_BYTES = 150 * 1024; // Hard v0.3.0 CI gate: <150 KB gzipped WASM per printed service
const RUNTIME_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "runtime");

function copyBloodRuntimeModule(fileName, destDir, namespace) {
  const srcPath = path.join(RUNTIME_DIR, "blood", fileName);
  const src = fs.readFileSync(srcPath, "utf8");
  const rewritten = src.replace(/^namespace\s+\S+/, `namespace ${namespace}`);
  fs.writeFileSync(path.join(destDir, fileName), rewritten);
}

function copyWorkerRuntimeFiles(destDir, features, spec) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const existing of fs.readdirSync(destDir)) {
    if (existing.endsWith(".ts")) fs.unlinkSync(path.join(destDir, existing));
  }
  const files = ["auth.ts", "http.ts", "docs-ui.ts", "wasm-bridge-core.ts", "service-do.ts"];
  if (features.needsShard) files.push("shard-do.ts", "mutations-router.ts");
  if (features.needsState) files.push("cf-state.ts");
  if (features.needsPubSub) files.push("cf-pubsub.ts");
  for (const f of files) {
    fs.copyFileSync(path.join(RUNTIME_DIR, "worker", f), path.join(destDir, f));
  }
}

function findBloodBin() {
  if (process.env.BLOOD_BIN && fs.existsSync(process.env.BLOOD_BIN)) {
    return process.env.BLOOD_BIN;
  }
  const homeBin = path.join(os.homedir(), ".blood", "bin", "blood");
  if (fs.existsSync(homeBin)) return homeBin;
  return "blood";
}

function findWasmLd() {
  if (process.env.BLOOD_WASM_LD && fs.existsSync(process.env.BLOOD_WASM_LD)) {
    return process.env.BLOOD_WASM_LD;
  }
  for (const candidate of [
    "/opt/homebrew/opt/lld/bin/wasm-ld",
    "/usr/local/opt/lld/bin/wasm-ld",
    "/usr/bin/wasm-ld",
  ]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return undefined;
}

const BOOLEAN_FLAGS = new Set([
  "json",
  "force",
  "dry-run",
  "ai-search",
  "allow-breaking",
  "e2e",
  "strict",
  "version",
  "help",
]);

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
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
  const srcDir = path.join(serviceDir, "src");
  if (!fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) return;
  for (const entry of fs.readdirSync(srcDir)) {
    if (entry.endsWith(".blood")) {
      fs.copyFileSync(path.join(srcDir, entry), path.join(bloodPkgDir, `mod_${entry}`));
    }
  }
}

export function buildService(targetArg = ".", opts = {}) {
  const { serviceFile, serviceDir } = resolveServiceEntry(targetArg);
  const source = fs.readFileSync(serviceFile, "utf8");
  const spec = parseBloodSpec(source, serviceFile, serviceDir);

  const drippyRoot = path.join(serviceDir, ".drippy");
  const outDir = path.join(drippyRoot, spec.name);
  const bloodPkgDir = path.join(outDir, "blood-pkg");
  const migrationsDir = path.join(outDir, "migrations");
  const contractsDir = path.join(outDir, "contracts");

  fs.mkdirSync(bloodPkgDir, { recursive: true });
  fs.mkdirSync(migrationsDir, { recursive: true });
  fs.mkdirSync(contractsDir, { recursive: true });

  // 1. Emit Blood package & selectively copy shared runtime/blood/*.blood modules
  const features = getSpecFeatures(spec);
  for (const existing of fs.readdirSync(bloodPkgDir)) {
    if (existing.startsWith("drippy_") && existing.endsWith(".blood")) {
      fs.unlinkSync(path.join(bloodPkgDir, existing));
    }
  }
  fs.writeFileSync(path.join(bloodPkgDir, "package.blood"), generatePackageBlood(spec));
  const lockPath = path.join(bloodPkgDir, "package.lock");
  if (!fs.existsSync(lockPath)) {
    fs.writeFileSync(lockPath, generatePackageLockBlood());
  }
  copyBloodRuntimeModule("drippy_sdk.blood", bloodPkgDir, spec.namespace);
  if (features.needsShard) {
    copyBloodRuntimeModule("drippy_mutation.blood", bloodPkgDir, spec.namespace);
    copyBloodRuntimeModule("drippy_do_policy.blood", bloodPkgDir, spec.namespace);
  }
  if (features.needsCapAbi) {
    copyBloodRuntimeModule("drippy_cap_abi.blood", bloodPkgDir, spec.namespace);
  }
  fs.writeFileSync(path.join(bloodPkgDir, "generated_engine.blood"), generateEngineBlood(spec));
  fs.writeFileSync(path.join(bloodPkgDir, "generated_tests.blood"), generateTestsAndMainBlood(spec));
  fs.writeFileSync(path.join(bloodPkgDir, "service.blood"), source);
  copyExtraBloodModules(serviceDir, bloodPkgDir);

  // Copy ONLY spec-required shared TypeScript drivers from runtime/worker/
  copyWorkerRuntimeFiles(path.join(outDir, "runtime"), features, spec);

  // 2. Compile Blood -> zero-import drippy.wasm (--opt 3 --lto full)
  const bloodBin = findBloodBin();
  const wasmLd = findWasmLd();
  const wasmOutPath = path.join(outDir, "drippy.wasm");
  const pkgName = spec.namespace.split(".")[0];
  const env = { ...process.env };
  if (wasmLd) env.BLOOD_WASM_LD = wasmLd;

  const optLevel = features.needsShard ? "z" : "3";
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
      "full",
      "-o",
      wasmOutPath,
    ],
    { cwd: bloodPkgDir, env, stdio: opts.quiet ? "pipe" : "inherit" }
  );

  const wasmBytes = fs.readFileSync(wasmOutPath);
  const wasmGzipBytes = zlib.gzipSync(wasmBytes, { level: 9 }).length;

  // 3. Emit thin Cloudflare Worker, wrangler.jsonc, and SQL migrations
  fs.writeFileSync(path.join(outDir, "worker.ts"), generateWorkerTs(spec));
  fs.writeFileSync(path.join(outDir, "wrangler.jsonc"), generateWranglerJsonc(spec, outDir));
  fs.writeFileSync(path.join(migrationsDir, "0001_init.sql"), generateMigrationsSql(spec));

  // 4. Instantiate compiled drippy.wasm in Node to extract single-source contracts + emit typed TS/Python SDKs
  const contracts = extractWasmContracts(wasmBytes);
  fs.writeFileSync(path.join(contractsDir, "openapi.json"), `${JSON.stringify(JSON.parse(contracts.openapiJson), null, 2)}\n`);
  fs.writeFileSync(path.join(contractsDir, "llms.txt"), contracts.llmsTxt);
  fs.writeFileSync(path.join(contractsDir, "agent.json"), `${JSON.stringify(JSON.parse(contracts.agentCardJson), null, 2)}\n`);
  fs.writeFileSync(path.join(contractsDir, "mcp-manifest.json"), `${JSON.stringify(JSON.parse(contracts.mcpManifestJson), null, 2)}\n`);
  fs.writeFileSync(path.join(contractsDir, "client.ts"), generateTypeScriptClient(spec));
  fs.writeFileSync(path.join(contractsDir, "client.py"), generatePythonClient(spec));
  fs.writeFileSync(path.join(outDir, "generated.e2e.test.mjs"), generateE2eTestMjs(spec, features));

  return {
    spec,
    drippyRoot,
    outDir,
    bloodPkgDir,
    wasmOutPath,
    wasmBytes: wasmBytes.length,
    wasmGzipBytes,
    withinWasmBudget: wasmGzipBytes <= MAX_WASM_GZIP_BYTES,
  };
}

export function validateSpecExamples(spec, { strict = false } = {}) {
  const warnings = [];
  const errors = [];
  for (const r of spec.routes) {
    if (!r.validates || r.validates.length === 0) continue;
    if (!r.exampleJson) {
      const msg = `Route '${r.method} ${r.pattern}' (${r.id}) declares @drippy.validate without @drippy.example`;
      if (strict) errors.push(msg);
      else warnings.push(msg);
      continue;
    }
    let obj;
    try {
      obj = JSON.parse(r.exampleJson);
    } catch (err) {
      errors.push(`Route '${r.id}' @drippy.example is invalid JSON: ${err.message}`);
      continue;
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
      errors.push(`Route '${r.id}' @drippy.example must be a JSON object`);
      continue;
    }
    for (const rule of r.validates) {
      const present = Object.prototype.hasOwnProperty.call(obj, rule.field);
      if (!present) {
        if (!rule.optional) {
          errors.push(`Route '${r.id}' @drippy.example missing required field '${rule.field}'`);
        }
        continue;
      }
      const v = obj[rule.field];
      if (rule.kind === "str") {
        if (typeof v !== "string" || v.trim().length < rule.min || v.trim().length > rule.max) {
          errors.push(`Route '${r.id}' @drippy.example field '${rule.field}' violates str(${rule.min}..${rule.max})`);
        }
      } else if (rule.kind === "int") {
        if (typeof v !== "number" || !Number.isInteger(v) || v < rule.min || v > rule.max) {
          errors.push(`Route '${r.id}' @drippy.example field '${rule.field}' violates int(${rule.min}..${rule.max})`);
        }
      } else if (rule.kind === "f64") {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          errors.push(`Route '${r.id}' @drippy.example field '${rule.field}' violates f64`);
        }
      } else if (rule.kind === "enum") {
        if (typeof v !== "string" || !rule.values.includes(v)) {
          errors.push(`Route '${r.id}' @drippy.example field '${rule.field}' violates enum(${rule.values.join("|")})`);
        }
      } else if (rule.kind === "bool") {
        if (typeof v !== "boolean") {
          errors.push(`Route '${r.id}' @drippy.example field '${rule.field}' violates bool`);
        }
      } else if (rule.kind === "array") {
        if (!Array.isArray(v)) {
          errors.push(`Route '${r.id}' @drippy.example field '${rule.field}' violates array`);
        }
      } else if (rule.kind === "json") {
        if (!v || typeof v !== "object" || Array.isArray(v)) {
          errors.push(`Route '${r.id}' @drippy.example field '${rule.field}' violates json object`);
        }
      }
    }
  }
  return { warnings, errors };
}

export function verifyService(targetArg = ".", opts = {}) {
  const started = Date.now();
  const build = buildService(targetArg, opts);
  const exampleCheck = validateSpecExamples(build.spec, { strict: Boolean(opts.strict) });
  if (exampleCheck.errors.length > 0) {
    throw new Error(`@drippy.example validation failed:\n  - ${exampleCheck.errors.join("\n  - ")}`);
  }
  const bloodBin = findBloodBin();

  const checkRaw = execFileSync(bloodBin, ["--json", "check"], {
    cwd: build.bloodPkgDir,
    encoding: "utf8",
  });
  const checkJson = JSON.parse(checkRaw);
  if (!checkJson.ok || (checkJson.diagnostics && checkJson.diagnostics.length > 0)) {
    throw new Error(`blood check failed: ${JSON.stringify(checkJson.diagnostics)}`);
  }

  const lintRaw = execFileSync(bloodBin, ["lint", "--json"], {
    cwd: build.bloodPkgDir,
    encoding: "utf8",
  });
  const lintJson = JSON.parse(lintRaw);
  if (lintJson.count !== 0) {
    throw new Error(`blood lint reported ${lintJson.count} finding(s): ${lintRaw}`);
  }

  const testOut = execFileSync(bloodBin, ["test"], {
    cwd: build.bloodPkgDir,
    encoding: "utf8",
  });
  const passMatch = /passed=(\d+)\s+failed=(\d+)/.exec(testOut);
  const testsPassed = passMatch ? Number.parseInt(passMatch[1], 10) : 0;
  const testsFailed = passMatch ? Number.parseInt(passMatch[2], 10) : 1;
  if (testsFailed > 0 || testsPassed === 0) {
    throw new Error(`blood test failed:\n${testOut}`);
  }

  if (!build.withinWasmBudget) {
    throw new Error(
      `Printed service WASM gzip size (${build.wasmGzipBytes} B) exceeds 150 KB (${MAX_WASM_GZIP_BYTES} B) budget`
    );
  }

  let e2eResult = null;
  if (opts.e2e) {
    const e2ePath = path.join(build.outDir, "generated.e2e.test.mjs");
    const e2eOut = execFileSync(process.execPath, [e2ePath], {
      cwd: build.outDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    e2eResult = { ok: true, output: e2eOut.trim() };
  }

  const report = {
    ok: true,
    timestamp: new Date().toISOString(),
    service: build.spec.name,
    version: build.spec.version,
    routesCount: build.spec.routes.length,
    durationMs: Date.now() - started,
    warnings: exampleCheck.warnings,
    bloodCheck: { ok: true, defs: checkJson.defs ?? 0, diagnostics: 0 },
    bloodLint: { count: 0 },
    bloodTest: { passed: testsPassed, failed: testsFailed, raw: testOut.trim() },
    ...(e2eResult ? { e2e: e2eResult } : {}),
    wasm: {
      path: build.wasmOutPath,
      rawBytes: build.wasmBytes,
      gzipBytes: build.wasmGzipBytes,
      budgetBytes: MAX_WASM_GZIP_BYTES,
      withinBudget: build.withinWasmBudget,
    },
  };

  const reportPath = path.join(build.drippyRoot, "verify-report.json");
  fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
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

function printUsage() {
  console.log(`drippy v${DRIPPY_VERSION} — BloodSpec Cloudflare Microservice Printer (Blood v${BLOOD_VERSION})

Usage:
  drippy print <blueprint> [dir] [--name NAME] [options]
    Blueprints: ${BLUEPRINT_NAMES.join(", ")}
    Options:    --shard KEY | --providers a,b | --resumable | --vectorize | --ai-search | --memory | --force
  drippy build [service.blood|dir]
  drippy verify [service.blood|dir]
  drippy diff <old.blood> <new.blood> [--json] [--allow-breaking]
  drippy dev [service.blood|dir] [--port 8787]
  drippy deploy [service.blood|dir] [--dry-run]
  drippy guide [topic|list|full] [--json]
  drippy --version
    Topics:     ${GUIDE_TOPIC_NAMES.join(", ")}

New to Blood or Drippy? Run \`drippy guide\` (overview), \`drippy guide blood\` (Blood ${BLOOD_VERSION}), or \`drippy guide list\`.
`);
}

export async function runCli(argv) {
  const [cmd, ...rest] = argv;
  if (!cmd || cmd === "-h" || cmd === "--help") {
    printUsage();
    return;
  }
  if (cmd === "-v" || cmd === "--version") {
    console.log(`drippy v${DRIPPY_VERSION} (blood v${BLOOD_VERSION})`);
    return;
  }

  const { positional, flags } = parseFlags(rest);

  if (cmd === "diff") {
    const [oldArg, newArg] = positional;
    if (!oldArg || !newArg) {
      throw new Error("Usage: drippy diff <old.blood> <new.blood> [--json] [--allow-breaking]");
    }
    const res = diffServiceFiles(oldArg, newArg);
    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Drippy Diff: ${res.oldFile} -> ${res.newFile}`);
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
              drippy_version: DRIPPY_VERSION,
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
      const content = topic === "full" ? renderLlmsFullTxt() : renderGuideTopic(topic);
      console.log(
        JSON.stringify(
          {
            ok: true,
            topic,
            drippy_version: DRIPPY_VERSION,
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
    process.stdout.write(renderGuideTopic(topic));
    return;
  }

  if (cmd === "print") {
    const [blueprint, dirArg] = positional;
    if (!blueprint) {
      throw new Error(`Missing blueprint name. Available: ${BLUEPRINT_NAMES.join(", ")}`);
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
    const res = buildService(positional[0] || ".", { quiet: Boolean(flags.json) });
    console.log(
      JSON.stringify(
        {
          ok: true,
          command: "build",
          service: res.spec.name,
          version: res.spec.version,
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

  if (cmd === "verify") {
    const { report, reportPath } = verifyService(positional[0] || ".", {
      quiet: true,
      e2e: Boolean(flags.e2e),
      strict: Boolean(flags.strict),
    });
    console.log(JSON.stringify({ ...report, reportPath }, null, 2));
    return;
  }

  if (cmd === "dev") {
    const res = buildService(positional[0] || ".");
    const port = String(flags.port || 8787);
    const wranglerCfg = path.join(res.outDir, "wrangler.jsonc");
    const child = spawn(
      "wrangler",
      ["dev", "-c", wranglerCfg, "--port", port, "--ip", "127.0.0.1", "--var", "DRIPPY_DEV_MODE:true"],
      { stdio: "inherit" }
    );
    await new Promise((resolve, reject) => {
      child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`wrangler dev exited ${code}`))));
      child.on("error", reject);
    });
    return;
  }

  if (cmd === "deploy") {
    // Hard gate: require full formal verification pass before deploy!
    const { build, report } = verifyService(positional[0] || ".", { quiet: true });
    const wranglerCfg = path.join(build.outDir, "wrangler.jsonc");
    const args = ["deploy", "-c", wranglerCfg];
    if (flags["dry-run"]) args.push("--dry-run");
    execFileSync("wrangler", args, { stdio: "inherit" });
    console.log(
      JSON.stringify(
        {
          ok: true,
          command: "deploy",
          dryRun: Boolean(flags["dry-run"]),
          service: build.spec.name,
          verifiedTests: report.bloodTest.passed,
          wasmGzipBytes: report.wasm.gzipBytes,
        },
        null,
        2
      )
    );
    return;
  }

  throw new Error(`Unknown drippy command '${cmd}'. Run 'drippy --help' for usage.`);
}
