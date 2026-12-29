import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { BLUEPRINT_NAMES, renderBlueprint } from "./blueprints.mjs";
import {
  generateEngineBlood,
  generatePackageBlood,
  generatePackageLockBlood,
  generateRuntimeBlood,
  generateTestsAndMainBlood,
} from "./codegen-blood.mjs";
import {
  extractWasmContracts,
  generatePythonClient,
  generateTypeScriptClient,
} from "./codegen-contracts.mjs";
import {
  generateMigrationsSql,
  generateWorkerTs,
  generateWranglerJsonc,
} from "./codegen-worker.mjs";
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
  "resumable",
  "vectorize",
  "memory",
  "help",
]);

function parseFlags(args) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq > 2) {
        flags[a.slice(2, eq)] = a.slice(eq + 1);
      } else {
        const key = a.slice(2);
        if (BOOLEAN_FLAGS.has(key)) {
          flags[key] = true;
        } else if (i + 1 < args.length && !args[i + 1].startsWith("--")) {
          flags[key] = args[++i];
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

  // 1. Emit Blood package & generated runtime/router/validators/proofs
  fs.writeFileSync(path.join(bloodPkgDir, "package.blood"), generatePackageBlood(spec));
  const lockPath = path.join(bloodPkgDir, "package.lock");
  if (!fs.existsSync(lockPath)) {
    fs.writeFileSync(lockPath, generatePackageLockBlood());
  }
  fs.writeFileSync(path.join(bloodPkgDir, "drippy_runtime.blood"), generateRuntimeBlood(spec));
  fs.writeFileSync(path.join(bloodPkgDir, "generated_engine.blood"), generateEngineBlood(spec));
  fs.writeFileSync(path.join(bloodPkgDir, "generated_tests.blood"), generateTestsAndMainBlood(spec));
  fs.writeFileSync(path.join(bloodPkgDir, "service.blood"), source);
  copyExtraBloodModules(serviceDir, bloodPkgDir);

  // 2. Compile Blood -> zero-import drippy.wasm (--opt 3 --lto full)
  const bloodBin = findBloodBin();
  const wasmLd = findWasmLd();
  const wasmOutPath = path.join(outDir, "drippy.wasm");
  const pkgName = spec.namespace.split(".")[0];
  const env = { ...process.env };
  if (wasmLd) env.BLOOD_WASM_LD = wasmLd;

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
      "3",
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

export function verifyService(targetArg = ".", opts = {}) {
  const started = Date.now();
  const build = buildService(targetArg, opts);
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

  const report = {
    ok: true,
    timestamp: new Date().toISOString(),
    service: build.spec.name,
    version: build.spec.version,
    routesCount: build.spec.routes.length,
    durationMs: Date.now() - started,
    bloodCheck: { ok: true, defs: checkJson.defs ?? 0, diagnostics: 0 },
    bloodLint: { count: 0 },
    bloodTest: { passed: testsPassed, failed: testsFailed, raw: testOut.trim() },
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

  const rendered = renderBlueprint(blueprint, serviceName, {
    shard: typeof flags.shard === "string" ? flags.shard : "tenant_id",
    providers: typeof flags.providers === "string" ? flags.providers : "stripe,github",
    resumable: flags.resumable !== "false",
    vectorize: flags.vectorize !== "false",
    aiSearch: Boolean(flags["ai-search"]),
    memory: flags.memory !== "false",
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
  drippy dev [service.blood|dir] [--port 8787]
  drippy deploy [service.blood|dir] [--dry-run]
  drippy guide [topic|list|full] [--json]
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

  const { positional, flags } = parseFlags(rest);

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
    const { report, reportPath } = verifyService(positional[0] || ".", { quiet: true });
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
