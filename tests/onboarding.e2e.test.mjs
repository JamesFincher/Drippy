import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const BW_BIN = path.join(rootDir, "bin/bloodworker.mjs");
const INSTALL_SH = path.join(rootDir, "install.sh");

let passed = 0;
let failed = 0;

async function test(name, fn) {
  const t0 = Date.now();
  try {
    await fn();
    passed++;
    console.log(`PASS  ${name} (${Date.now() - t0}ms)`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}: ${err?.stack || err?.message || err}`);
  }
}

function findDoctorCheck(report, aliases) {
  const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");
  const wanted = new Set(aliases.map(norm));

  if (Array.isArray(report.checks)) {
    for (const item of report.checks) {
      if (!item || typeof item !== "object") continue;
      for (const k of [item.id, item.name, item.key, item.check]) {
        if (k && wanted.has(norm(k))) return item;
      }
    }
  } else if (report.checks && typeof report.checks === "object") {
    for (const [k, v] of Object.entries(report.checks)) {
      if (wanted.has(norm(k))) return v;
    }
  }
  for (const [k, v] of Object.entries(report)) {
    if (wanted.has(norm(k))) return v;
  }
  return undefined;
}

function stripJsonComments(src) {
  let out = "";
  let inStr = false;
  let escaped = false;
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (inStr) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function parseYamlCleanly(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  assert.ok(text.trim().length > 0, `${filePath} must not be empty`);

  // Structural YAML hygiene checks (portable across every host)
  const lines = text.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx++) {
    assert.ok(
      !/^\t+/.test(lines[idx]),
      `${filePath}:${idx + 1} uses leading tab indentation (invalid YAML)`
    );
  }
  assert.match(text, /^name\s*:/m, `${filePath} missing top-level 'name:'`);
  assert.match(text, /^on\s*:/m, `${filePath} missing top-level 'on:'`);
  assert.match(text, /^jobs\s*:/m, `${filePath} missing top-level 'jobs:'`);

  // Full parser verification when ruby (macOS/Linux standard) or python PyYAML is available
  const rubyRes = spawnSync(
    "ruby",
    ["-ryaml", "-e", "doc = YAML.load_file(ARGV[0]); raise 'not a mapping' unless doc.is_a?(Hash) && doc.key?('jobs')", filePath],
    { encoding: "utf8" }
  );
  if (!rubyRes.error) {
    assert.equal(
      rubyRes.status,
      0,
      `YAML parse failed for ${filePath}: ${rubyRes.stderr || rubyRes.stdout}`
    );
    return;
  }

  const pyRes = spawnSync(
    "python3",
    [
      "-c",
      "import sys, yaml; doc = yaml.safe_load(open(sys.argv[1])); assert isinstance(doc, dict) and 'jobs' in doc",
      filePath,
    ],
    { encoding: "utf8" }
  );
  if (!pyRes.error && !/No module named ['"]yaml['"]/.test(pyRes.stderr || "")) {
    assert.equal(
      pyRes.status,
      0,
      `YAML parse failed for ${filePath}: ${pyRes.stderr || pyRes.stdout}`
    );
  }
}

async function loadTranspiledTs(relFilePaths) {
  const tsMod = await import("typescript");
  const ts = tsMod.default || tsMod;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-ts-unit-"));
  const emitted = {};
  for (const rel of relFilePaths) {
    const abs = path.join(rootDir, rel);
    const src = fs.readFileSync(abs, "utf8");
    const out = ts.transpileModule(src, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      fileName: path.basename(rel),
    });
    let code = out.outputText;
    // Rewrite relative TS imports without extensions to .mjs in tmpDir, and ../../cli/*.mjs to absolute file URLs
    code = code.replace(
      /(from\s+["'])(\.\/[^"']+)(["'])/g,
      (_, pre, spec, post) => `${pre}${spec.endsWith(".mjs") ? spec : `${spec}.mjs`}${post}`
    );
    code = code.replace(
      /(from\s+["'])(\.\.\/\.\.\/cli\/[^"']+)(["'])/g,
      (_, pre, spec, post) => {
        const resolved = path.resolve(path.dirname(abs), spec);
        return `${pre}${pathToFileURL(resolved).href}${post}`;
      }
    );
    const outPath = path.join(tmpDir, `${path.basename(rel, path.extname(rel))}.mjs`);
    fs.writeFileSync(outPath, code, "utf8");
    emitted[rel] = outPath;
  }
  return { tmpDir, emitted };
}

function parseMcpToolJson(rpcRes) {
  assert.ok(rpcRes && !rpcRes.error, `Expected MCP success, got: ${JSON.stringify(rpcRes)}`);
  assert.ok(rpcRes.result, `Missing MCP result: ${JSON.stringify(rpcRes)}`);
  if (rpcRes.result.structuredContent) return rpcRes.result.structuredContent;
  const text = rpcRes.result.content?.[0]?.text;
  assert.equal(typeof text, "string", `Expected text content in MCP response: ${JSON.stringify(rpcRes)}`);
  return JSON.parse(text);
}

// ---------------------------------------------------------------------------
// 1. bloodworker doctor --json & --smoke
// ---------------------------------------------------------------------------
await test("1. bloodworker doctor --json returns structured checks and --smoke compiles a real WASM probe", async () => {
  const doctorRaw = execFileSync(process.execPath, [BW_BIN, "doctor", "--json"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  const report = JSON.parse(doctorRaw);

  assert.equal(typeof report.ok, "boolean", "doctor report must include boolean ok");
  assert.equal(typeof report.readyForCheck, "boolean", "doctor report must include boolean readyForCheck");
  assert.equal(typeof report.readyForWasm, "boolean", "doctor report must include boolean readyForWasm");
  assert.ok(
    report.checks && (Array.isArray(report.checks) || typeof report.checks === "object"),
    "doctor report must include structured checks"
  );

  const nodeChk = findDoctorCheck(report, ["node", "nodejs", "nodeVersion"]);
  const bloodChk = findDoctorCheck(report, ["blood", "bloodBin", "bloodToolchain"]);
  const wasmLdChk = findDoctorCheck(report, ["wasmLd", "wasm-ld", "wasm_ld", "lld"]);
  const verifyPkgChk = findDoctorCheck(report, ["bloodVerifyPkg", "verifyPkg", "pkgVerify", "pkg/verify"]);

  assert.ok(nodeChk, `doctor --json missing Node check: ${doctorRaw}`);
  assert.ok(bloodChk, `doctor --json missing blood check: ${doctorRaw}`);
  assert.ok(wasmLdChk, `doctor --json missing wasmLd check: ${doctorRaw}`);
  assert.ok(verifyPkgChk, `doctor --json missing bloodVerifyPkg check: ${doctorRaw}`);

  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0], 10);
  assert.ok(nodeMajor >= 20, `test host Node must be >= 20 (got ${process.versions.node})`);
  if (typeof nodeChk === "object" && "ok" in nodeChk) {
    assert.equal(nodeChk.ok, true, `node check should pass on Node ${process.versions.node}`);
  }

  assert.equal(report.ok, true, `expected doctor --json ok=true on configured dev host: ${doctorRaw}`);
  assert.equal(report.readyForCheck, true, "expected readyForCheck=true");
  assert.equal(report.readyForWasm, true, "expected readyForWasm=true");

  // --smoke must execute a real WASM compile check
  const smokeRaw = execFileSync(process.execPath, [BW_BIN, "doctor", "--smoke", "--json"], {
    cwd: rootDir,
    encoding: "utf8",
  });
  const smokeReport = JSON.parse(smokeRaw);
  assert.equal(smokeReport.ok, true, `doctor --smoke --json failed: ${smokeRaw}`);
  assert.equal(smokeReport.readyForWasm, true, "doctor --smoke must report readyForWasm=true");

  const smokeChk = findDoctorCheck(smokeReport, ["smoke", "wasmSmoke", "smokeCompile", "wasm_smoke"]);
  assert.ok(smokeChk, `doctor --smoke --json must include a smoke check result: ${smokeRaw}`);
  if (typeof smokeChk === "object" && "ok" in smokeChk) {
    assert.equal(smokeChk.ok, true, `smoke check must pass: ${JSON.stringify(smokeChk)}`);
  }
});

// ---------------------------------------------------------------------------
// 2. findWasmLd discovers versioned wasm-ld-18 on PATH
// ---------------------------------------------------------------------------
await test("2. findWasmLd / cli/index.mjs discovers versioned wasm-ld-18 on PATH", async () => {
  const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-wasmld-path-"));
  const fakeWasmLd = path.join(fakeBinDir, "wasm-ld-18");
  fs.writeFileSync(fakeWasmLd, "#!/usr/bin/env sh\necho 'LLD 18.1.8'\nexit 0\n", { mode: 0o755 });

  const prevPath = process.env.PATH;
  const prevWasmLd = process.env.BLOOD_WASM_LD;
  try {
    const cliMod = await import("../cli/index.mjs");
    let findWasmLd = cliMod.findWasmLd;
    if (typeof findWasmLd !== "function") {
      try {
        const doctorMod = await import("../cli/doctor.mjs");
        findWasmLd = doctorMod.findWasmLd;
      } catch {
        // handled by assert below
      }
    }
    assert.equal(
      typeof findWasmLd,
      "function",
      "findWasmLd must be exported from cli/index.mjs (or cli/doctor.mjs)"
    );

    delete process.env.BLOOD_WASM_LD;
    process.env.PATH = fakeBinDir;

    const discovered = findWasmLd();
    assert.equal(
      discovered,
      fakeWasmLd,
      `Expected findWasmLd() to discover versioned ${fakeWasmLd} on PATH, got: ${discovered}`
    );
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (prevWasmLd === undefined) delete process.env.BLOOD_WASM_LD;
    else process.env.BLOOD_WASM_LD = prevWasmLd;
    fs.rmSync(fakeBinDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. verifyService / CLI falls back cleanly to blood test --engine vm
// ---------------------------------------------------------------------------
await test("3. verifyService / CLI falls back cleanly to blood test --engine vm when native clang is unavailable", async () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-vm-fallback-"));
  const svcDir = path.join(workDir, "vm-api");
  try {
    const { resolveBloodBin } = await import("../cli/index.mjs");
    const realBloodBin = resolveBloodBin();

    execFileSync(process.execPath, [BW_BIN, "print", "api", svcDir, "--name", "vm-api"], {
      cwd: rootDir,
      encoding: "utf8",
    });
    assert.ok(fs.existsSync(path.join(svcDir, "service.blood")), "printed service.blood must exist");

    // 3a. Simulate native clang missing during `blood test` via BLOOD_CC=/nonexistent/clang
    // (real blood build still compiles WASM, real blood test refuses native clang, verifyService falls back to --engine vm)
    const bloodShim = path.join(workDir, "blood-no-test-clang");
    fs.writeFileSync(
      bloodShim,
      `#!/usr/bin/env sh\nif [ "$1" = "test" ]; then\n  BLOOD_CC=/nonexistent/clang exec "${realBloodBin}" "$@"\nfi\nexec "${realBloodBin}" "$@"\n`,
      { mode: 0o755 }
    );

    const fallbackEnv = { ...process.env, BLOOD_BIN: bloodShim };
    delete fallbackEnv.BLOOD_TEST_ENGINE;
    delete fallbackEnv.BLOOD_TEST_VM;

    execFileSync(process.execPath, [BW_BIN, "verify", svcDir, "--strict"], {
      cwd: rootDir,
      encoding: "utf8",
      env: fallbackEnv,
    });

    const reportPath = path.join(svcDir, ".drippy", "verify-report.json");
    assert.ok(fs.existsSync(reportPath), "verify-report.json must be written");
    const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    assert.equal(report.ok, true, "verify report must be ok=true when falling back from BLOOD_CC=/nonexistent/clang");
    assert.equal(
      report.bloodTest?.engine || report.testEngine,
      "vm",
      `expected verifyService to fall back to vm engine, got: ${JSON.stringify(report.bloodTest)}`
    );
    assert.ok(report.bloodTest && report.bloodTest.passed > 0, "expected >= 1 passing Blood test");
    assert.equal(report.bloodTest.failed, 0, "expected 0 failing Blood tests");
    assert.equal(report.wasm?.withinBudget, true, "expected printed api WASM within budget");

    // 3b. Explicit BLOOD_TEST_ENGINE=vm must also pass cleanly
    execFileSync(process.execPath, [BW_BIN, "verify", svcDir], {
      cwd: rootDir,
      encoding: "utf8",
      env: {
        ...process.env,
        BLOOD_TEST_ENGINE: "vm",
      },
    });
    const vmReport = JSON.parse(fs.readFileSync(reportPath, "utf8"));
    assert.equal(vmReport.ok, true, "verify report must be ok=true under BLOOD_TEST_ENGINE=vm");
    assert.equal(vmReport.bloodTest?.engine || vmReport.testEngine, "vm", "expected vm engine under BLOOD_TEST_ENGINE=vm");
    assert.ok(vmReport.bloodTest && vmReport.bloodTest.passed > 0, "expected >= 1 passing test in VM mode");
    assert.equal(vmReport.bloodTest.failed, 0, "expected 0 failing tests in VM mode");
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 4. install.sh Node >= 20 guard, atomic releases/, current/previous symlinks, shims & skill
// ---------------------------------------------------------------------------
await test("4. install.sh enforces Node >= 20, creates atomic releases/ + current/previous symlinks, shims, and SKILL.md", async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "bw-install-home-"));
  const oldNodeDir = path.join(fakeHome, "old-node");
  fs.mkdirSync(oldNodeDir, { recursive: true });
  const fakeNode18 = path.join(oldNodeDir, "node");
  fs.writeFileSync(
    fakeNode18,
    "#!/usr/bin/env sh\ncase \"$1\" in\n  -v|--version) echo 'v18.19.0'; exit 0 ;;\n  -p|-e) echo '18'; exit 0 ;;\n  *) echo 'v18.19.0'; exit 0 ;;\nesac\n",
    { mode: 0o755 }
  );

  const cleanEnv = { ...process.env, HOME: fakeHome };
  delete cleanEnv.BLOODWORKER_INSTALL_DIR;
  delete cleanEnv.DRIPPY_INSTALL_DIR;
  delete cleanEnv.BLOODWORKER_REF;
  delete cleanEnv.DRIPPY_REF;
  delete cleanEnv.BLOODWORKER_LOCAL_SRC;
  delete cleanEnv.DRIPPY_LOCAL_SRC;

  try {
    // 4a. Reject Node < 20
    const oldNodeRun = spawnSync(
      "sh",
      [INSTALL_SH, "--local", rootDir, "--skip-blood", "--install-skill"],
      {
        cwd: rootDir,
        encoding: "utf8",
        env: {
          ...cleanEnv,
          PATH: `${oldNodeDir}:/usr/bin:/bin`,
        },
      }
    );
    assert.notEqual(
      oldNodeRun.status,
      0,
      `install.sh must reject Node v18, got status 0:\n${oldNodeRun.stdout}\n${oldNodeRun.stderr}`
    );
    assert.match(
      `${oldNodeRun.stdout}\n${oldNodeRun.stderr}`,
      /20|node/i,
      "Node < 20 rejection message should mention Node >= 20"
    );

    // 4b. First clean install with real Node >= 20
    const firstInstall = spawnSync(
      "sh",
      [INSTALL_SH, "--local", rootDir, "--skip-blood", "--install-skill"],
      {
        cwd: rootDir,
        encoding: "utf8",
        env: cleanEnv,
      }
    );
    assert.equal(
      firstInstall.status,
      0,
      `First install.sh failed (status=${firstInstall.status}):\n${firstInstall.stdout}\n${firstInstall.stderr}`
    );

    const installRoot = path.join(fakeHome, ".bloodworker");
    const releasesDir = path.join(installRoot, "releases");
    const currentLink = path.join(installRoot, "current");
    const previousLink = path.join(installRoot, "previous");

    assert.ok(fs.existsSync(releasesDir), "install.sh must create $HOME/.bloodworker/releases");
    const firstReleases = fs.readdirSync(releasesDir);
    assert.ok(firstReleases.length >= 1, "expected >= 1 release directory in releases/");
    assert.ok(
      fs.lstatSync(currentLink).isSymbolicLink(),
      "install.sh must create $HOME/.bloodworker/current symlink"
    );
    const firstReleaseReal = fs.realpathSync(currentLink);
    assert.ok(
      firstReleaseReal.startsWith(fs.realpathSync(releasesDir) + path.sep),
      `current symlink (${firstReleaseReal}) must point inside releases/ (${releasesDir})`
    );

    for (const shimName of ["bloodworker", "bw", "drippy"]) {
      const shimPath = path.join(installRoot, "bin", shimName);
      assert.ok(fs.existsSync(shimPath), `Missing installed shim: ${shimPath}`);
      fs.accessSync(shimPath, fs.constants.X_OK);
    }

    const installedSkill = path.join(fakeHome, ".agents", "skills", "bloodworker", "SKILL.md");
    assert.ok(fs.existsSync(installedSkill), `Missing installed SKILL.md at ${installedSkill}`);
    const skillText = fs.readFileSync(installedSkill, "utf8");
    assert.match(skillText, /BloodWorker/);

    const guideOut = execFileSync(path.join(installRoot, "bin", "bloodworker"), ["guide", "list"], {
      cwd: rootDir,
      encoding: "utf8",
      env: cleanEnv,
    });
    assert.match(guideOut, /blood/);

    // 4c. Upgrade install must atomically rotate current -> previous
    await new Promise((r) => setTimeout(r, 1100));
    const upgradeInstall = spawnSync(
      "sh",
      [INSTALL_SH, "--local", rootDir, "--skip-blood"],
      {
        cwd: rootDir,
        encoding: "utf8",
        env: cleanEnv,
      }
    );
    assert.equal(
      upgradeInstall.status,
      0,
      `Upgrade install.sh failed (status=${upgradeInstall.status}):\n${upgradeInstall.stdout}\n${upgradeInstall.stderr}`
    );
    assert.ok(
      fs.lstatSync(currentLink).isSymbolicLink(),
      "current symlink must remain a symlink after upgrade"
    );
    assert.ok(
      fs.lstatSync(previousLink).isSymbolicLink(),
      "upgrade install.sh must create $HOME/.bloodworker/previous symlink"
    );
    const previousReal = fs.realpathSync(previousLink);
    assert.equal(
      previousReal,
      firstReleaseReal,
      `previous symlink (${previousReal}) must point to first release (${firstReleaseReal})`
    );
    const secondReleaseReal = fs.realpathSync(currentLink);

    // 4d. Pre-activation verification failure must leave existing current/previous/bin completely untouched
    const brokenSrc = path.join(fakeHome, "broken-checkout");
    fs.mkdirSync(path.join(brokenSrc, "bin"), { recursive: true });
    fs.mkdirSync(path.join(brokenSrc, "cli"), { recursive: true });
    fs.writeFileSync(path.join(brokenSrc, "package.json"), '{"name":"broken","version":"1.0.0"}');
    fs.writeFileSync(
      path.join(brokenSrc, "bin", "bloodworker.mjs"),
      "#!/usr/bin/env node\nconsole.error('simulated broken release');\nprocess.exit(42);\n",
      { mode: 0o755 }
    );
    const releasesBeforeBroken = new Set(fs.readdirSync(releasesDir));
    const brokenInstall = spawnSync(
      "sh",
      [INSTALL_SH, "--local", brokenSrc, "--skip-blood"],
      {
        cwd: rootDir,
        encoding: "utf8",
        env: cleanEnv,
      }
    );
    assert.notEqual(brokenInstall.status, 0, "broken staged release must fail pre-activation verification");
    assert.equal(
      fs.realpathSync(currentLink),
      secondReleaseReal,
      "failed pre-activation install must NOT flip current symlink"
    );
    assert.equal(
      fs.realpathSync(previousLink),
      firstReleaseReal,
      "failed pre-activation install must NOT overwrite previous symlink"
    );
    const releasesAfterBroken = fs.readdirSync(releasesDir);
    assert.deepEqual(
      releasesAfterBroken.sort(),
      [...releasesBeforeBroken].sort(),
      "failed pre-activation install must clean up failed staged release directory"
    );

    // 4e. Symlink tar-slip rejection in validate_tarball (via tar -tvzf)
    const maliciousTarDir = path.join(fakeHome, "malicious-tar-src");
    fs.mkdirSync(path.join(maliciousTarDir, "bin"), { recursive: true });
    fs.mkdirSync(path.join(maliciousTarDir, "cli"), { recursive: true });
    fs.writeFileSync(path.join(maliciousTarDir, "package.json"), '{"name":"evil","version":"1.0.0"}');
    fs.symlinkSync("/etc/passwd", path.join(maliciousTarDir, "evil_link"));
    const maliciousTarball = path.join(fakeHome, "malicious.tar.gz");
    execFileSync("tar", ["-czf", maliciousTarball, "-C", maliciousTarDir, "."]);

    const fakeCurlDir = path.join(fakeHome, "fake-curl-bin");
    fs.mkdirSync(fakeCurlDir, { recursive: true });
    fs.writeFileSync(
      path.join(fakeCurlDir, "curl"),
      `#!/usr/bin/env sh
_out=""
_write_code=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) shift; _out="$1" ;;
    -w) shift; _write_code=1 ;;
  esac
  shift
done
if [ "\${FAKE_CURL_MODE:-symlink}" = "404" ]; then
  if [ -n "$_out" ]; then : > "$_out"; fi
  if [ "$_write_code" = "1" ]; then printf '404'; fi
  exit 0
fi
cp "${maliciousTarball}" "$_out"
if [ "$_write_code" = "1" ]; then printf '200'; fi
exit 0
`,
      { mode: 0o755 }
    );

    const symlinkHome = path.join(fakeHome, "symlink-target-home");
    fs.mkdirSync(symlinkHome, { recursive: true });
    const symlinkInstall = spawnSync(
      "sh",
      [INSTALL_SH, "--ref", "malicious-symlink", "--skip-blood"],
      {
        cwd: rootDir,
        encoding: "utf8",
        env: {
          ...cleanEnv,
          HOME: symlinkHome,
          FAKE_CURL_MODE: "symlink",
          PATH: `${fakeCurlDir}:${process.env.PATH || "/usr/bin:/bin"}`,
        },
      }
    );
    assert.notEqual(
      symlinkInstall.status,
      0,
      `install.sh must reject tarball containing symlink:\n${symlinkInstall.stdout}\n${symlinkInstall.stderr}`
    );
    assert.match(
      `${symlinkInstall.stdout}\n${symlinkInstall.stderr}`,
      /symlink|non-regular|unsafe/i,
      "symlink tar-slip rejection must report unsafe/symlink entry"
    );
    assert.equal(
      fs.existsSync(path.join(symlinkHome, ".bloodworker", "current")),
      false,
      "rejected symlink tarball must not activate current symlink"
    );

    // 4f. Pinned release HTTP 404 must fail closed unless --allow-unverified-tag is passed
    const unverifiedHome = path.join(fakeHome, "unverified-404-home");
    fs.mkdirSync(unverifiedHome, { recursive: true });
    const unverified404 = spawnSync(
      "sh",
      [INSTALL_SH, "--skip-blood"],
      {
        cwd: rootDir,
        encoding: "utf8",
        env: {
          ...cleanEnv,
          HOME: unverifiedHome,
          FAKE_CURL_MODE: "404",
          PATH: `${fakeCurlDir}:${process.env.PATH || "/usr/bin:/bin"}`,
        },
      }
    );
    assert.notEqual(
      unverified404.status,
      0,
      `install.sh must fail closed on HTTP 404 release asset without --allow-unverified-tag:\n${unverified404.stdout}\n${unverified404.stderr}`
    );
    assert.match(
      `${unverified404.stdout}\n${unverified404.stderr}`,
      /allow-unverified-tag|refusing unverified/i,
      "HTTP 404 fail-closed error must explain --allow-unverified-tag opt-in"
    );
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. cli/mcp-server.mjs: bloodworker.* advertisement (PI-01), notifications (PI-03), SSRF/redirect/path hardening (TB-04)
// ---------------------------------------------------------------------------
await test("5. cli/mcp-server.mjs advertises bloodworker.* & doctor in tools/list, handles JSON-RPC notifications, and enforces TB-04 SSRF/redirect/path guards", async () => {
  const mcpMod = await import("../cli/mcp-server.mjs");
  const { handleControlPlaneRpc } = mcpMod;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-mcp-onboard-"));

  try {
    // PI-01: tools/list must advertise bloodworker.doctor & bloodworker.print directly (no fallback masking)
    const toolsRes = await handleControlPlaneRpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.ok(!toolsRes.error, `tools/list failed: ${JSON.stringify(toolsRes)}`);
    const listedNames = new Set((toolsRes.result.tools || []).map((t) => t.name));
    assert.ok(
      listedNames.has("bloodworker.print"),
      `Expected bloodworker.print in live tools/list: ${[...listedNames]}`
    );
    assert.ok(
      listedNames.has("bloodworker.doctor"),
      `Expected bloodworker.doctor in live tools/list: ${[...listedNames]}`
    );
    assert.ok(
      listedNames.has("drippy.print"),
      `Expected legacy drippy.print in live tools/list: ${[...listedNames]}`
    );

    // PI-01: prompts/list must also advertise bloodworker.* prompts alongside drippy.*
    const promptsRes = await handleControlPlaneRpc({ jsonrpc: "2.0", id: 101, method: "prompts/list" });
    assert.ok(!promptsRes.error, `prompts/list failed: ${JSON.stringify(promptsRes)}`);
    const promptNames = new Set((promptsRes.result.prompts || []).map((p) => p.name));
    assert.ok(promptNames.has("bloodworker.onboard"), `prompts/list missing bloodworker.onboard: ${[...promptNames]}`);
    assert.ok(promptNames.has("drippy.onboard"), `prompts/list missing drippy.onboard: ${[...promptNames]}`);

    // PI-03: ANY id-less JSON-RPC 2.0 object (e.g. ping notification) MUST return null
    const idLessPing = await handleControlPlaneRpc({ jsonrpc: "2.0", method: "ping" });
    assert.equal(idLessPing, null, "id-less ping notification must return null");
    const undefIdPing = await handleControlPlaneRpc({ jsonrpc: "2.0", id: undefined, method: "ping" });
    assert.equal(undefIdPing, null, "id: undefined ping notification must return null");
    const idPing = await handleControlPlaneRpc({ jsonrpc: "2.0", id: 102, method: "ping" });
    assert.deepEqual(idPing, { jsonrpc: "2.0", id: 102, result: {} });

    const doctorRpc = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "bloodworker.doctor", arguments: {} },
    });
    const doctorPayload = parseMcpToolJson(doctorRpc);
    assert.equal(typeof doctorPayload.ok, "boolean", "bloodworker.doctor result must include boolean ok");
    assert.ok(doctorPayload.checks, "bloodworker.doctor result must include checks");

    const bwDir = path.join(tmpDir, "bw-svc");
    const bwPrint = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "bloodworker.print", arguments: { blueprint: "api", dir: bwDir, name: "bw-svc" } },
    });
    assert.ok(!bwPrint.error, `bloodworker.print failed: ${JSON.stringify(bwPrint)}`);
    assert.ok(fs.existsSync(path.join(bwDir, "service.blood")), "bloodworker.print must create service.blood");

    const legacyDir = path.join(tmpDir, "legacy-svc");
    const legacyPrint = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "drippy.print", arguments: { blueprint: "api", dir: legacyDir, name: "legacy-svc" } },
    });
    assert.ok(!legacyPrint.error, `legacy drippy.print failed: ${JSON.stringify(legacyPrint)}`);
    assert.ok(fs.existsSync(path.join(legacyDir, "service.blood")), "drippy.print must create service.blood");

    const resourcesRes = await handleControlPlaneRpc({ jsonrpc: "2.0", id: 5, method: "resources/list" });
    assert.ok(!resourcesRes.error, `resources/list failed: ${JSON.stringify(resourcesRes)}`);
    const uris = new Set((resourcesRes.result.resources || []).map((r) => r.uri));
    assert.ok(
      uris.has("bloodworker://guide/blood"),
      `resources/list missing bloodworker://guide/blood: ${[...uris]}`
    );

    const bwGuide = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 6,
      method: "resources/read",
      params: { uri: "bloodworker://guide/blood" },
    });
    assert.ok(!bwGuide.error, `bloodworker://guide/blood read failed: ${JSON.stringify(bwGuide)}`);
    const bwText = bwGuide.result.contents?.[0]?.text || "";
    assert.match(bwText, /Blood 0\.0\.25/);

    const legacyGuide = await handleControlPlaneRpc({
      jsonrpc: "2.0",
      id: 7,
      method: "resources/read",
      params: { uri: "drippy://guide/blood" },
    });
    assert.ok(!legacyGuide.error, `drippy://guide/blood read failed: ${JSON.stringify(legacyGuide)}`);
    assert.equal(
      legacyGuide.result.contents?.[0]?.text,
      bwText,
      "bloodworker://guide/blood and drippy://guide/blood must return identical markdown"
    );

    // TB-04: dlq_triage & replay reject '..' path traversal, cloud metadata SSRF, embedded creds, and 3xx redirects
    let unexpectedFetchCalls = 0;
    const failFetch = async () => {
      unexpectedFetchCalls++;
      throw new Error("fetch should never be called for rejected URL/ID");
    };

    for (const badId of ["..", ".", "../secret", "a/b", "a\\b", "a%2fb", "bad\u0000id"]) {
      const badDlq = await handleControlPlaneRpc(
        {
          jsonrpc: "2.0",
          id: 201,
          method: "tools/call",
          params: {
            name: "bloodworker.dlq_triage",
            arguments: { base_url: "http://127.0.0.1:8787", shard_id: badId },
          },
        },
        { fetch: failFetch }
      );
      assert.equal(badDlq.result?.isError, true, `dlq_triage must reject unsafe shard_id '${badId}'`);

      const badReplay = await handleControlPlaneRpc(
        {
          jsonrpc: "2.0",
          id: 202,
          method: "tools/call",
          params: {
            name: "bloodworker.replay",
            arguments: { base_url: "http://127.0.0.1:8787", trace_id: badId },
          },
        },
        { fetch: failFetch }
      );
      assert.equal(badReplay.result?.isError, true, `replay must reject unsafe trace_id '${badId}'`);
    }

    const blockedUrls = [
      "http://169.254.169.254/latest/meta-data",
      "http://169.254.170.2/v2/credentials",
      "http://metadata.google.internal/computeMetadata/v1",
      "http://0.0.0.0:8787",
      "http://[::]:8787",
      "http://[fe80::1]:8787",
      "http://[fd00::1]:8787",
      "http://user:pass@127.0.0.1:8787",
      "file:///etc/passwd",
    ];
    for (const badUrl of blockedUrls) {
      const ssrfDlq = await handleControlPlaneRpc(
        {
          jsonrpc: "2.0",
          id: 203,
          method: "tools/call",
          params: {
            name: "bloodworker.dlq_triage",
            arguments: { base_url: badUrl, shard_id: "tenant_a", auth_token: "tok_secret" },
          },
        },
        { fetch: failFetch }
      );
      assert.equal(ssrfDlq.result?.isError, true, `dlq_triage must block base_url '${badUrl}'`);

      const ssrfReplay = await handleControlPlaneRpc(
        {
          jsonrpc: "2.0",
          id: 204,
          method: "tools/call",
          params: {
            name: "bloodworker.replay",
            arguments: { base_url: badUrl, trace_id: "trc_01", auth_token: "tok_secret" },
          },
        },
        { fetch: failFetch }
      );
      assert.equal(ssrfReplay.result?.isError, true, `replay must block base_url '${badUrl}'`);
    }
    assert.equal(unexpectedFetchCalls, 0, "Blocked URLs and IDs must never reach fetch()");

    // Verify redirect: "manual" is passed and 3xx redirects fail closed without leaking Bearer auth
    const redirectChecks = [];
    const redirectFetch = async (url, init) => {
      redirectChecks.push({ url, redirect: init?.redirect });
      return new Response(null, { status: 302, headers: { Location: "https://evil.example/steal" } });
    };
    const redirDlq = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 205,
        method: "tools/call",
        params: {
          name: "bloodworker.dlq_triage",
          arguments: { base_url: "http://127.0.0.1:8787", shard_id: "tenant_a", auth_token: "tok_secret" },
        },
      },
      { fetch: redirectFetch }
    );
    assert.equal(redirDlq.result?.isError, true, "dlq_triage must fail closed on 302 redirect");
    assert.match(redirDlq.result?.structuredContent?.error || "", /redirect/i);

    const redirReplay = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 206,
        method: "tools/call",
        params: {
          name: "bloodworker.replay",
          arguments: { base_url: "http://127.0.0.1:8787", trace_id: "trc_01", auth_token: "tok_secret" },
        },
      },
      { fetch: redirectFetch }
    );
    assert.equal(redirReplay.result?.isError, true, "replay must fail closed on 302 redirect");
    assert.match(redirReplay.result?.structuredContent?.error || "", /redirect/i);
    assert.equal(redirectChecks.length, 2);
    assert.equal(redirectChecks[0].redirect, "manual");
    assert.equal(redirectChecks[1].redirect, "manual");

    // Verify valid loopback http://127.0.0.1:8787 + 200 OK still works for local workerd testing
    const okLoopbackFetch = async (url, init) => {
      assert.equal(init?.redirect, "manual");
      if (url.includes("/_traces/")) {
        return Response.json({ trace_id: "trc_local_1", method: "GET", path: "/health", status: 200 });
      }
      return Response.json({ outbox: [] });
    };
    const okDlq = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 207,
        method: "tools/call",
        params: { name: "bloodworker.dlq_triage", arguments: { base_url: "http://127.0.0.1:8787", shard_id: "tenant_a" } },
      },
      { fetch: okLoopbackFetch }
    );
    assert.equal(okDlq.result?.isError, false, "valid 127.0.0.1 dlq_triage must succeed");

    const okReplay = await handleControlPlaneRpc(
      {
        jsonrpc: "2.0",
        id: 208,
        method: "tools/call",
        params: { name: "bloodworker.replay", arguments: { base_url: "http://127.0.0.1:8787", trace_id: "trc_local_1" } },
      },
      { fetch: okLoopbackFetch }
    );
    assert.equal(okReplay.result?.isError, false, "valid 127.0.0.1 replay must succeed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. runtime/worker/auth.ts accepts BLOODWORKER_API_KEYS & BLOODWORKER_APPROVAL_SECRET identically to DRIPPY_*
// ---------------------------------------------------------------------------
await test("6. runtime/worker/auth.ts accepts BLOODWORKER_API_KEYS and BLOODWORKER_APPROVAL_SECRET identically to DRIPPY_*", async () => {
  const { tmpDir, emitted } = await loadTranspiledTs([
    "runtime/worker/blood-abi.generated.ts",
    "runtime/worker/auth.ts",
  ]);
  try {
    const authMod = await import(pathToFileURL(emitted["runtime/worker/auth.ts"]).href);

    const apiKeysJson = JSON.stringify([
      {
        token: "bw_onboard_test_key_001",
        principal: "agent_onboard",
        scope: "standard",
        maxBudget: 2400,
        shards: ["*"],
      },
    ]);

    const req = new Request("https://api.bloodworker.dev/v1/tasks", {
      headers: { Authorization: "Bearer bw_onboard_test_key_001" },
    });

    const bwAuth = await authMod.authenticateRequest(req, { BLOODWORKER_API_KEYS: apiKeysJson });
    const legacyAuth = await authMod.authenticateRequest(req, { DRIPPY_API_KEYS: apiKeysJson });

    assert.equal(bwAuth.authenticated, true, "BLOODWORKER_API_KEYS must authenticate valid bearer token");
    assert.equal(bwAuth.principal, "agent_onboard");
    assert.equal(bwAuth.scope, "standard");
    assert.equal(bwAuth.maxBudget, 2400);
    assert.deepEqual(bwAuth, legacyAuth, "BLOODWORKER_API_KEYS and DRIPPY_API_KEYS must behave identically");

    // Verify BLOODWORKER_APPROVAL_SECRET matches DRIPPY_APPROVAL_SECRET on v2 action-bound HMAC token
    const approvalSecret = "bw_test_approval_secret_high_entropy_2026";
    const method = "POST";
    const reqPath = "/v1/agents/execute";
    const payloadHash = await authMod.sha256Hex('{"goal":"deploy"}');
    const expMs = Date.now() + 60_000;
    const nonce = "nonce_onboard_1234";
    const msg = `v2\nagent_onboard\n${method}\n${reqPath}\n${payloadHash}\n${expMs}\n${nonce}`;
    const sigHex = crypto.createHmac("sha256", approvalSecret).update(msg, "utf8").digest("hex");
    const token = `v2.${expMs}.${nonce}.${sigHex}`;

    const approvalReq = new Request(`https://api.bloodworker.dev${reqPath}`, { method });
    const okBw = await authMod.verifyApprovalToken(
      approvalReq,
      { BLOODWORKER_APPROVAL_SECRET: approvalSecret },
      token,
      "agent_onboard",
      method,
      reqPath,
      payloadHash
    );
    const okLegacy = await authMod.verifyApprovalToken(
      approvalReq,
      { DRIPPY_APPROVAL_SECRET: approvalSecret },
      token,
      "agent_onboard",
      method,
      reqPath,
      payloadHash
    );
    const badBw = await authMod.verifyApprovalToken(
      approvalReq,
      { BLOODWORKER_APPROVAL_SECRET: "wrong_secret" },
      token,
      "agent_onboard",
      method,
      reqPath,
      payloadHash
    );

    assert.equal(okBw, true, "BLOODWORKER_APPROVAL_SECRET must verify valid v2 approval token");
    assert.equal(okLegacy, true, "DRIPPY_APPROVAL_SECRET must verify valid v2 approval token");
    assert.equal(badBw, false, "wrong BLOODWORKER_APPROVAL_SECRET must reject approval token");

    // Verify cli/secrets.mjs checkSecretReadiness accepts BLOODWORKER_API_KEYS + BLOODWORKER_APPROVAL_SECRET
    const { parseBloodSpec } = await import("../cli/parser.mjs");
    const { checkSecretReadiness } = await import("../cli/secrets.mjs");
    const secTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw-secrets-readiness-"));
    try {
      const sampleServiceBlood = [
        "namespace sec_check",
        '// @bloodworker.service name="sec-check" version="1.0.0" auth="required"',
        '/// @bloodworker.route POST /v1/approve summary="Approval route" tier="requires_approval" cost=5',
        "pub fn handle_approve(_ctx: DrippyCtx) -> DrippyResp {",
        '    bw_json(200u16, "{\\"ok\\":true}")',
        "}",
      ].join("\n");
      const parsedSpec = parseBloodSpec(sampleServiceBlood, path.join(secTmpDir, "service.blood"), secTmpDir);
      fs.writeFileSync(
        path.join(secTmpDir, ".dev.vars"),
        `BLOODWORKER_API_KEYS=${apiKeysJson}\nBLOODWORKER_APPROVAL_SECRET=${approvalSecret}\n`,
        "utf8"
      );

      const readinessFromDevVars = checkSecretReadiness(parsedSpec, {
        serviceDir: secTmpDir,
        checkProcessEnv: false,
        checkDeployState: false,
      });
      assert.equal(
        readinessFromDevVars.ok,
        true,
        `checkSecretReadiness (.dev.vars) must accept BLOODWORKER_API_KEYS + BLOODWORKER_APPROVAL_SECRET: ${JSON.stringify(readinessFromDevVars)}`
      );
      assert.deepEqual(readinessFromDevVars.missing, []);
      assert.deepEqual(readinessFromDevVars.warnings, []);

      const readinessFromExisting = checkSecretReadiness(parsedSpec, {
        existingSecrets: {
          BLOODWORKER_API_KEYS: apiKeysJson,
          BLOODWORKER_APPROVAL_SECRET: approvalSecret,
        },
        checkDevVars: false,
        checkProcessEnv: false,
        checkDeployState: false,
      });
      assert.equal(
        readinessFromExisting.ok,
        true,
        `checkSecretReadiness (existingSecrets) must accept BLOODWORKER_API_KEYS + BLOODWORKER_APPROVAL_SECRET: ${JSON.stringify(readinessFromExisting)}`
      );
      assert.deepEqual(readinessFromExisting.missing, []);
      assert.deepEqual(readinessFromExisting.warnings, []);
    } finally {
      fs.rmSync(secTmpDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. docker/Dockerfile, .devcontainer/devcontainer.json & .github/workflows/*.yml exist and parse cleanly
// ---------------------------------------------------------------------------
await test("7. docker/Dockerfile, .devcontainer/devcontainer.json, and GitHub workflows exist and parse cleanly", async () => {
  const dockerfilePath = path.join(rootDir, "docker/Dockerfile");
  assert.ok(fs.existsSync(dockerfilePath), "Missing docker/Dockerfile");
  const dockerfile = fs.readFileSync(dockerfilePath, "utf8");
  assert.match(dockerfile, /^FROM\s+\S+/m, "docker/Dockerfile must contain a valid FROM instruction");
  assert.match(dockerfile, /blood|wasm-ld|bloodworker/i, "docker/Dockerfile must install Blood/BloodWorker toolchain");

  const devcontainerPath = path.join(rootDir, ".devcontainer/devcontainer.json");
  assert.ok(fs.existsSync(devcontainerPath), "Missing .devcontainer/devcontainer.json");
  const devcontainerRaw = fs.readFileSync(devcontainerPath, "utf8");
  const devcontainer = JSON.parse(stripJsonComments(devcontainerRaw));
  assert.equal(typeof devcontainer, "object");
  assert.ok(devcontainer && !Array.isArray(devcontainer), "devcontainer.json must be a JSON object");
  assert.ok(devcontainer.name, "devcontainer.json must define name");
  assert.ok(
    devcontainer.image || devcontainer.build,
    "devcontainer.json must define image or build"
  );

  for (const wf of ["release.yml", "container.yml", "llvm-toolchain.yml"]) {
    const wfPath = path.join(rootDir, ".github/workflows", wf);
    assert.ok(fs.existsSync(wfPath), `Missing .github/workflows/${wf}`);
    parseYamlCleanly(wfPath);
  }
});

// ---------------------------------------------------------------------------
// 8. worker/src/site.ts design, copy hygiene, and rendered HTML verification
// ---------------------------------------------------------------------------
await test("8. worker/src/site.ts satisfies copy hygiene, onboarding workbench, and honest verify preview invariants", async () => {
  const siteSrc = fs.readFileSync(path.join(rootDir, "worker/src/site.ts"), "utf8");

  // Source-level hygiene
  assert.equal(siteSrc.includes("\u2014"), false, "worker/src/site.ts must not contain em-dashes (U+2014)");
  assert.equal(siteSrc.includes(" \u2013 "), false, "worker/src/site.ts must not contain spaced en-dashes");
  assert.doesNotMatch(siteSrc, /transition\s*:\s*all\b/i, "worker/src/site.ts must not use transition: all");
  assert.match(siteSrc, /prefers-reduced-motion:\s*reduce/, "worker/src/site.ts must honor prefers-reduced-motion");

  // Transpile & render real HTML from worker/src/site.ts
  const { tmpDir, emitted } = await loadTranspiledTs(["worker/src/site.ts"]);
  try {
    const siteMod = await import(pathToFileURL(emitted["worker/src/site.ts"]).href);
    const html = siteMod.renderLandingHtml("https://bloodworker.dev");
    const htmlOwnCopy = html.replace(/<pre class="inspector-pre"[^>]*>[\s\S]*?<\/pre>/, "");

    assert.equal(htmlOwnCopy.includes("\u2014"), false, "Rendered landing HTML copy must not contain em-dashes");
    assert.equal(htmlOwnCopy.includes(" \u2013 "), false, "Rendered landing HTML copy must not contain spaced en-dashes");
    assert.doesNotMatch(html, /transition\s*:\s*all\b/i, "Rendered HTML must not use transition: all");

    // Required site tokens & tests/worker.e2e.test.mjs compatibility
    assert.match(html, /BloodWorker/);
    assert.match(html, /bloodworker\.dev/);
    assert.match(html, /curl -fsSL/);
    assert.match(html, /\/llms-full\.txt/);
    assert.match(html, /Blood 0\.0\.25/);

    // New onboarding workbench tabs & links
    assert.match(
      html,
      /https:\/\/github\.com\/codespaces\/new\?hide_repo_select=true&amp;repo=JamesFincher\/Drippy/,
      "Rendered HTML must include 1-click GitHub Codespaces link"
    );
    assert.match(html, /bloodworker doctor/, "Rendered HTML must document bloodworker doctor");
    assert.match(html, /bloodworker --docker/, "Rendered HTML must document bloodworker --docker");
    assert.match(html, /Point your agent/);
    assert.match(html, /Install CLI/);
    assert.match(html, /DevContainer/);
    assert.match(html, /Connect MCP/);
    assert.match(html, /bloodworker\.\*/);
    assert.match(html, /bloodworker:\/\/guide\/\*/);

    // Hero headline must stay whole (no <br><em> split) and hero lead <= 25 words
    const h1Match = /<h1[^>]*>([\s\S]*?)<\/h1>/.exec(html);
    assert.ok(h1Match, "Rendered HTML must contain an <h1>");
    assert.doesNotMatch(h1Match[1], /<br\s*\/?>|<em\b/i, "Hero <h1> must stay whole without <br><em> split");

    const leadMatch = /<p class="hero-sub">([\s\S]*?)<\/p>/.exec(html);
    assert.ok(leadMatch, "Rendered HTML must contain .hero-sub lead paragraph");
    const leadWords = leadMatch[1].replace(/<[^>]+>/g, " ").trim().split(/\s+/).filter(Boolean);
    assert.ok(
      leadWords.length <= 25,
      `Hero lead must be <= 25 words, got ${leadWords.length}: "${leadWords.join(" ")}"`
    );

    // Honest verify preview in code-panel-verify (no fake max-strict tsc claim)
    const verifyPanelMatch = /id="code-panel-verify"[^>]*>([\s\S]*?)<\/pre>/.exec(html);
    assert.ok(verifyPanelMatch, "Rendered HTML must contain code-panel-verify");
    const verifyPanel = verifyPanelMatch[1];
    assert.doesNotMatch(
      verifyPanel,
      /max-strict\s+tsc/i,
      "code-panel-verify must not falsely claim max-strict tsc --noEmit"
    );
    assert.match(verifyPanel, /bloodworker doctor/);
    assert.match(verifyPanel, /blood --json check/);
    assert.match(verifyPanel, /blood lint --json/);
    assert.match(verifyPanel, /--engine vm/);
    assert.match(verifyPanel, /@budget\(max_heap_allocs: 0\)/);
    assert.match(verifyPanel, /pkg\/verify/);
    assert.match(verifyPanel, /migrations/i);
    assert.match(verifyPanel, /100\.0 KB/);

    // Validate featured Blood code examples directly through parseBloodSpec & parseFabricBlood
    const stripHtmlPanel = (rawHtml) =>
      rawHtml
        .replace(/<[^>]+>/g, "")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, "&");

    const { parseBloodSpec } = await import("../cli/parser.mjs");
    const { parseFabricBlood } = await import("../cli/fabric.mjs");

    const svcPanelMatch = /id="code-panel-service"[^>]*>([\s\S]*?)<\/pre>/.exec(html);
    assert.ok(svcPanelMatch, "Rendered HTML must contain code-panel-service");
    const svcCode = stripHtmlPanel(svcPanelMatch[1]);
    const parsedSiteService = parseBloodSpec(svcCode, "worker/src/site.ts#code-panel-service.blood", rootDir);
    assert.equal(parsedSiteService.name, "notes-api");
    assert.equal(
      parsedSiteService.authConfig?.jwksUrl,
      "https://clerk.example.com/.well-known/jwks.json",
      "code-panel-service must declare a valid @bloodworker.auth jwks URL"
    );
    assert.equal(parsedSiteService.routes.length, 2, "code-panel-service must declare 2 valid routes");
    assert.equal(parsedSiteService.tables.length, 1, "code-panel-service must declare notes table");
    assert.match(svcCode, /let caller = ctx\.org_id\(\) \?\? ""/);
    assert.match(svcCode, /bw_error\(403u16,\s*"Cross-org access denied"\)/);
    assert.match(
      svcCode,
      /drippy_db_select\(\s*"notes",\s*"\{\\"org_id\\":\\"\$\{drippy_json_escape\(org\)\}\\"\}",\s*"id DESC",\s*50u32\s*\)/
    );

    const fabricPanelMatch = /id="code-panel-fabric"[^>]*>([\s\S]*?)<\/pre>/.exec(html);
    assert.ok(fabricPanelMatch, "Rendered HTML must contain code-panel-fabric");
    const fabricCode = stripHtmlPanel(fabricPanelMatch[1]);
    assert.match(fabricCode, /^namespace acme_commerce\b/, "code-panel-fabric must start with namespace acme_commerce");
    const parsedSiteFabric = parseFabricBlood(fabricCode, "worker/src/site.ts#code-panel-fabric.blood", rootDir);
    assert.equal(parsedSiteFabric.name, "acme-commerce");
    assert.equal(parsedSiteFabric.services.length, 3, "code-panel-fabric must declare 3 services");
    assert.equal(parsedSiteFabric.edges.length, 2, "code-panel-fabric must declare 2 rpc edges");
    assert.ok(
      parsedSiteFabric.edges.every((e) => e.via === "rpc"),
      "code-panel-fabric edges must specify via=\"rpc\""
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

console.log(`\nOnboarding E2E Summary: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
