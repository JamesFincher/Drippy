/**
 * BloodWorker v2.1 Queue Q Hygiene Tests:
 *   - HF-03: `tsconfig.cli.json` + AST floating-Promise gate (`scripts/check-floating-promises.mjs`)
 *   - HF-06: Package-boundary import gate (`scripts/check-package-boundaries.mjs`) + `builtins.mjs` decoupling
 *            + `delegateFabricScenario` `runFabricScenarios` alignment
 *   - Anchor #10: `cli/diff.mjs` `auth` / `tenantRequired` tightening + `CREATE TABLE` DDL parity
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { diffBloodSpecs } from "../../cli/diff.mjs";
import {
  clearRegressionHelpers,
  registerRegressionHelpers,
  runLiveSlBase,
} from "../../cli/scenarios/builtins.mjs";
import {
  clearScenarios,
  ensureBuiltinScenariosLoaded,
  runNamedScenario,
} from "../../cli/scenarios/runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const FLOATING_GATE = path.join(REPO_ROOT, "scripts", "check-floating-promises.mjs");
const BOUNDARY_GATE = path.join(REPO_ROOT, "scripts", "check-package-boundaries.mjs");

const tmpDirs = [];
function makeTmpDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

after(() => {
  clearRegressionHelpers();
  clearScenarios();
  for (const dir of tmpDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function runNodeScript(scriptPath, args = []) {
  const res = spawnSync(process.execPath, [scriptPath, ...args], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

describe("HF-03: tsconfig.cli.json and AST floating-Promise gate", () => {
  test("tsconfig.cli.json exists with required checkJs options", () => {
    const cfg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "tsconfig.cli.json"), "utf8"));
    assert.equal(cfg.compilerOptions.allowJs, true);
    assert.equal(cfg.compilerOptions.checkJs, true);
    assert.equal(cfg.compilerOptions.noEmit, true);
    assert.equal(cfg.compilerOptions.module, "NodeNext");
    assert.equal(cfg.compilerOptions.moduleResolution, "NodeNext");
    assert.equal(cfg.compilerOptions.target, "ES2022");
    assert.equal(cfg.compilerOptions.strictNullChecks, true);
    assert.equal(cfg.compilerOptions.noImplicitReturns, true);
    assert.ok(cfg.include.includes("bin/**/*.mjs"));
    assert.ok(cfg.include.includes("cli/**/*.mjs"));
  });

  test("clean fixture (await, return, void, .catch/.then/.finally) exits 0", () => {
    const dir = makeTmpDir("bw21-fp-clean-");
    const file = path.join(dir, "clean.mjs");
    fs.writeFileSync(
      file,
      `
async function checkGate() { return { ok: true }; }
export async function run() {
  const a = await checkGate();
  void checkGate();
  checkGate().catch(() => {});
  checkGate().then(() => {}).finally(() => {});
  if (a.ok) {
    return JSON.stringify(a);
  }
  return checkGate();
}
`,
      "utf8"
    );
    const res = runNodeScript(FLOATING_GATE, ["--target", file, "--json"]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.findingCount, 0);
  });

  test("deliberate unawaited async function checkGate() call fails exit 1", () => {
    const dir = makeTmpDir("bw21-fp-expr-");
    const file = path.join(dir, "bad-expr.mjs");
    fs.writeFileSync(
      file,
      `
async function checkGate() { return true; }
export function run() {
  checkGate();
}
`,
      "utf8"
    );
    const res = runNodeScript(FLOATING_GATE, ["--target", file, "--json"]);
    assert.equal(res.status, 1, "Expected exit 1 on floating Promise call");
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    assert.ok(report.findings.some((f) => f.kind === "floating-expression-statement"));
  });

  test("JSON.stringify(asyncFn()) fails exit 1", () => {
    const dir = makeTmpDir("bw21-fp-json-");
    const file = path.join(dir, "bad-json.mjs");
    fs.writeFileSync(
      file,
      `
async function fetchPayload() { return { ok: true }; }
export function render() {
  return JSON.stringify(fetchPayload());
}
`,
      "utf8"
    );
    const res = runNodeScript(FLOATING_GATE, ["--target", file, "--json"]);
    assert.equal(res.status, 1, "Expected exit 1 on JSON.stringify(asyncFn())");
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    assert.ok(report.findings.some((f) => f.kind === "promise-in-json-stringify"));
  });

  test("if (asyncFn()) fails exit 1", () => {
    const dir = makeTmpDir("bw21-fp-cond-");
    const file = path.join(dir, "bad-cond.mjs");
    fs.writeFileSync(
      file,
      `
async function isAllowed() { return false; }
export function guard() {
  if (isAllowed()) {
    return "allowed";
  }
  return "denied";
}
`,
      "utf8"
    );
    const res = runNodeScript(FLOATING_GATE, ["--target", file, "--json"]);
    assert.equal(res.status, 1, "Expected exit 1 on if (asyncFn())");
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, false);
    assert.ok(report.findings.some((f) => f.kind === "promise-in-condition"));
  });

  test("repository bin/ and cli/ pass check-floating-promises.mjs", () => {
    const res = runNodeScript(FLOATING_GATE, ["--json"]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.ok(report.filesScanned >= 30);
  });
});

describe("HF-06: package-boundary import gate and builtins.mjs decoupling", () => {
  test("check-package-boundaries.mjs passes on repo in <500ms", () => {
    const res = runNodeScript(BOUNDARY_GATE, ["--json"]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const report = JSON.parse(res.stdout);
    assert.equal(report.ok, true);
    assert.equal(report.findingCount, 0);
    assert.ok(report.elapsedMs < 500, `Expected <500ms, got ${report.elapsedMs}ms`);
  });

  test("rejects static import into ../../tests/", () => {
    const dir = makeTmpDir("bw21-pb-static-");
    fs.writeFileSync(
      path.join(dir, "bad.mjs"),
      `import { helper } from "../../tests/foo.mjs";\nexport const x = helper;\n`,
      "utf8"
    );
    const res = runNodeScript(BOUNDARY_GATE, ["--target", dir, "--json"]);
    assert.equal(res.status, 1);
    const report = JSON.parse(res.stdout);
    assert.ok(report.findings.some((f) => f.rule === "forbidden-non-shipped-import" && f.kind === "static-import"));
  });

  test("rejects dynamic import into ../../tests/", () => {
    const dir = makeTmpDir("bw21-pb-dynamic-");
    fs.writeFileSync(
      path.join(dir, "bad.mjs"),
      `export async function load() { return import("../../tests/foo.mjs"); }\n`,
      "utf8"
    );
    const res = runNodeScript(BOUNDARY_GATE, ["--target", dir, "--json"]);
    assert.equal(res.status, 1);
    const report = JSON.parse(res.stdout);
    assert.ok(report.findings.some((f) => f.rule === "forbidden-non-shipped-import" && f.kind === "dynamic-import"));
  });

  test("rejects devDependency-only bare package imports and ignores comments/templates", () => {
    const dir = makeTmpDir("bw21-pb-devdep-");
    fs.writeFileSync(
      path.join(dir, "devdep.mjs"),
      `// import { nope } from "../../tests/comment.mjs";\nconst codegen = \`import { x } from "../../tests/template.mjs";\`;\nimport ts from "typescript";\nexport { ts, codegen };\n`,
      "utf8"
    );
    const res = runNodeScript(BOUNDARY_GATE, ["--target", dir, "--json"]);
    assert.equal(res.status, 1);
    const report = JSON.parse(res.stdout);
    assert.equal(report.findingCount, 1);
    assert.equal(report.findings[0].rule, "dev-dependency-import");
    assert.equal(report.findings[0].specifier, "typescript");
  });

  test("cli/scenarios/builtins.mjs contains zero ../../tests or tests/regression references", () => {
    const src = fs.readFileSync(path.join(REPO_ROOT, "cli", "scenarios", "builtins.mjs"), "utf8");
    assert.equal(src.includes("../../tests"), false, "builtins.mjs must not contain '../../tests'");
    assert.equal(src.includes("tests/regression"), false, "builtins.mjs must not contain 'tests/regression'");
  });

  test("registerRegressionHelpers decouples builtins.mjs cleanly", async () => {
    clearRegressionHelpers();
    await assert.rejects(
      () =>
        runLiveSlBase({
          artifact: { serviceName: "stub", outDir: "/tmp/nonexistent" },
        }),
      /registerRegressionHelpers/
    );

    let called = 0;
    registerRegressionHelpers(() => {
      called++;
      return {
        checkReservationConservationV1: () => ({ ok: true, violations: [] }),
        checkSingleAdmissionV1: () => ({ ok: true, violations: [] }),
        checkGc04ContractParity: () => ({ ok: true, violations: [] }),
        generateSeatLabHistoryPlan: () => ({ shows: [] }),
      };
    });
    assert.equal(typeof registerRegressionHelpers, "function");
    assert.equal(called, 0);
    clearRegressionHelpers();
  });

  test("delegateFabricScenario aligns with runFabricScenarios export", async () => {
    clearScenarios();
    ensureBuiltinScenariosLoaded({ force: true });

    const dir = makeTmpDir("bw21-fab-delegate-");
    const fabPath = path.join(dir, "scenarios.mjs");
    fs.writeFileSync(
      fabPath,
      `export async function runFabricScenarios({ opts }) {
  return {
    ok: false,
    scenarioVerdicts: [
      { id: "FAB-01", status: "PASS", detail: "ok" },
      { id: "FAB-02", status: "FAIL", detail: "intentional" }
    ],
    seenScenarioId: opts?.scenarioId || null
  };
}
`,
      "utf8"
    );

    const passRes = await runNamedScenario("FAB-01", { fabricScenariosPath: fabPath });
    assert.equal(passRes.ok, true);
    assert.equal(passRes.result?.verdict?.id, "FAB-01");
    assert.equal(passRes.result?.verdict?.status, "PASS");
    assert.equal(passRes.result?.seenScenarioId, "FAB-01");

    const failRes = await runNamedScenario("FAB-02", { fabricScenariosPath: fabPath });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.result?.verdict?.id, "FAB-02");
    assert.equal(failRes.result?.verdict?.status, "FAIL");
  });
});

describe("Round 1 Anchor #10: cli/diff.mjs auth/tenantRequired tightening & DDL parity", () => {
  test("flags auth tightening (public/optional -> required/hmac, required -> hmac) as breaking", () => {
    const cases = [
      ["public", "required"],
      ["optional", "required"],
      ["public", "hmac"],
      ["optional", "hmac"],
      ["required", "hmac"],
    ];
    for (const [oldAuth, newAuth] of cases) {
      const oldSpec = {
        name: "svc",
        routes: [{ method: "POST", pattern: "/v1/pay", tier: "mutating", auth: oldAuth, tenantRequired: false }],
        tables: [],
      };
      const newSpec = {
        name: "svc",
        routes: [{ method: "POST", pattern: "/v1/pay", tier: "mutating", auth: newAuth, tenantRequired: false }],
        tables: [],
      };
      const res = diffBloodSpecs(oldSpec, newSpec);
      assert.equal(res.ok, false, `Expected ${oldAuth} -> ${newAuth} to be breaking`);
      assert.ok(
        res.breaking.some((b) => b.kind === "route_auth_tightened"),
        `Expected route_auth_tightened for ${oldAuth} -> ${newAuth}`
      );
    }

    // Relaxing auth should not trigger route_auth_tightened
    const relaxed = diffBloodSpecs(
      { name: "svc", routes: [{ method: "GET", pattern: "/v1/info", tier: "read_only", auth: "required" }], tables: [] },
      { name: "svc", routes: [{ method: "GET", pattern: "/v1/info", tier: "read_only", auth: "optional" }], tables: [] }
    );
    assert.equal(
      relaxed.breaking.some((b) => b.kind === "route_auth_tightened"),
      false
    );
  });

  test("flags tenantRequired false -> true as breaking", () => {
    const res = diffBloodSpecs(
      { name: "svc", routes: [{ method: "GET", pattern: "/v1/orders", tier: "read_only", auth: "required", tenantRequired: false }], tables: [] },
      { name: "svc", routes: [{ method: "GET", pattern: "/v1/orders", tier: "read_only", auth: "required", tenantRequired: true }], tables: [] }
    );
    assert.equal(res.ok, false);
    assert.ok(res.breaking.some((b) => b.kind === "route_tenant_required_added"));
  });

  test("CREATE TABLE DDL for new table includes PRIMARY KEY, NOT NULL, and UNIQUE indexes", () => {
    const res = diffBloodSpecs(
      { name: "svc", routes: [], tables: [] },
      {
        name: "svc",
        routes: [],
        tables: [
          {
            name: "receipts",
            columns: [
              { name: "id", type: "str" },
              { name: "show_id", type: "str" },
              { name: "qty", type: "i64" },
              { name: "note", type: "str", optional: true },
            ],
            unique: [["show_id", "id"]],
          },
        ],
      }
    );
    assert.equal(res.ok, true);
    assert.match(res.sqlMigration, /CREATE TABLE IF NOT EXISTS receipts \(/);
    assert.match(res.sqlMigration, /id TEXT NOT NULL PRIMARY KEY/);
    assert.match(res.sqlMigration, /show_id TEXT NOT NULL/);
    assert.match(res.sqlMigration, /qty INTEGER NOT NULL/);
    assert.match(res.sqlMigration, /note TEXT(?!\s+NOT NULL)/);
    assert.match(
      res.sqlMigration,
      /CREATE UNIQUE INDEX IF NOT EXISTS uidx_receipts_0_show_id_id ON receipts\(show_id, id\);/
    );
  });
});
