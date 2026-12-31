/**
 * BloodWorker 2.0 Built-in Live `workerd` (Miniflare) Verification Scenarios.
 *
 * Registers:
 *  - SeatLab:   SL-BASE, SL-RACE, SL-RETRY, SL-RESTART (including real SIGKILL child test), SL-HISTORY (seeds 773 & 816)
 *  - GateCheck: GC-01 (40x2 races + 100-caller race), GC-02 (cold restart replay/conflict),
 *               GC-03 (mutant-gc03 negative control), GC-04 (OpenAPI + MCP + tsc + live Python client)
 *  - Fabric:    FAB-01 .. FAB-14 delegators to `examples/verified-commerce-fabric/scenarios.mjs`
 */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildService } from "../index.mjs";
import { bootMesh } from "./mesh-runner.mjs";
import { bundleWorkerDir } from "./miniflare-loader.mjs";
import * as observer from "./observer.mjs";
/** @type {any} */
let _regressionHelpersProvider = null;
/** @type {Promise<any> | null} */
let _regressionHelpersPromise = null;

/**
 * Registers repository regression oracle/plan helpers (and optional fixture paths)
 * so standalone shipped CLI packages stay completely decoupled from test trees.
 *
 * @param {object | (() => object | Promise<object>)} provider
 */
export function registerRegressionHelpers(provider) {
  if (!provider || (typeof provider !== "object" && typeof provider !== "function")) {
    throw new TypeError("registerRegressionHelpers requires a helpers object or loader function");
  }
  _regressionHelpersProvider = provider;
  _regressionHelpersPromise = null;
}

export function clearRegressionHelpers() {
  _regressionHelpersProvider = null;
  _regressionHelpersPromise = null;
}

async function loadRegressionHelpers() {
  if (!_regressionHelpersPromise) {
    if (!_regressionHelpersProvider) {
      throw new Error(
        "Builtin regression scenarios require registered helpers; call registerRegressionHelpers(provider) from the test runner before invoking SL-*/GC-* scenarios."
      );
    }
    _regressionHelpersPromise = Promise.resolve()
      .then(() =>
        typeof _regressionHelpersProvider === "function"
          ? _regressionHelpersProvider()
          : _regressionHelpersProvider
      )
      .then((helpers) => {
        if (!helpers || typeof helpers !== "object") {
          throw new Error("registerRegressionHelpers provider must return a helpers object");
        }
        return helpers;
      })
      .catch((err) => {
        _regressionHelpersPromise = null;
        throw err;
      });
  }
  return _regressionHelpersPromise;
}

function getRegisteredFixtures() {
  if (_regressionHelpersProvider && typeof _regressionHelpersProvider === "object" && _regressionHelpersProvider.fixtures) {
    return _regressionHelpersProvider.fixtures;
  }
  return null;
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..", "..");

const DEFAULT_FABRIC_SCENARIOS = path.join(REPO_ROOT, "examples", "verified-commerce-fabric", "scenarios.mjs");

export const SCENARIO_API_TOKEN = "bw2_scenario_admin_key_local";
const SCENARIO_API_KEYS = Object.freeze([
  {
    token: SCENARIO_API_TOKEN,
    principal: "bw2-scenario-runner",
    scope: "admin",
    maxBudget: 500000,
  },
]);

const BUILD_CACHE = new Map();
const TEMP_CACHE_DIRS = [];

let _processCleanupRegistered = false;
function registerProcessCleanup() {
  if (_processCleanupRegistered) return;
  _processCleanupRegistered = true;
  process.on("exit", () => {
    for (const dir of TEMP_CACHE_DIRS) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup on process exit
      }
    }
  });
}

export function cleanupBuiltinBuildCache() {
  BUILD_CACHE.clear();
  while (TEMP_CACHE_DIRS.length > 0) {
    const dir = TEMP_CACHE_DIRS.pop();
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

function copyServiceTree(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === ".bw" || entry.name === ".wrangler" || entry.name === "node_modules") continue;
    const src = path.join(srcDir, entry.name);
    const dst = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyServiceTree(src, dst);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
    }
  }
}

/**
 * Copies a BloodWorker service fixture into an isolated temp directory, builds it
 * via `buildService`, and bundles it via `bundleWorkerDir` (never polluting the repo).
 */
export function buildAndBundleFixture(fixtureDir, opts = {}) {
  const resolvedDir = path.resolve(fixtureDir);
  const fast = opts.fast !== undefined ? Boolean(opts.fast) : true;
  const cacheKey = `${resolvedDir}::fast=${fast}::transform=${opts.cacheTag || "none"}`;

  if (!opts.freshBuild && BUILD_CACHE.has(cacheKey)) {
    const cached = BUILD_CACHE.get(cacheKey);
    if (fs.existsSync(cached.outDir) && fs.existsSync(cached.bundle.entryPath)) {
      return cached;
    }
    BUILD_CACHE.delete(cacheKey);
  }

  registerProcessCleanup();
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw2-scenario-build-"));
  TEMP_CACHE_DIRS.push(workDir);
  copyServiceTree(resolvedDir, workDir);

  if (typeof opts.transformSource === "function") {
    const svcFile = path.join(workDir, "service.blood");
    const orig = fs.readFileSync(svcFile, "utf8");
    fs.writeFileSync(svcFile, opts.transformSource(orig), "utf8");
  }

  const built = buildService(workDir, { fast, release: !fast });
  const bundle = bundleWorkerDir(built.outDir, ".mesh-bundle");
  const entry = {
    workDir,
    serviceName: built.spec.name,
    outDir: built.outDir,
    contractsDir: path.join(built.outDir, "contracts"),
    built,
    bundle,
  };
  if (!opts.freshBuild) {
    BUILD_CACHE.set(cacheKey, entry);
  }
  return entry;
}

/**
 * @param {string | null} [idempotencyKey]
 */
function makeAuthHeaders(idempotencyKey = null) {
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${SCENARIO_API_TOKEN}`,
  };
  if (idempotencyKey) {
    headers["Idempotency-Key"] = idempotencyKey;
  }
  return headers;
}

/**
 * @param {any} mesh
 * @param {string} serviceName
 * @param {string} reqPath
 * @param {{ method?: string, body?: any, idempotencyKey?: string | null }} [reqOpts]
 */
async function fetchJson(mesh, serviceName, reqPath, { method = "GET", body = undefined, idempotencyKey = null } = {}) {
  const init = {
    method,
    headers: makeAuthHeaders(idempotencyKey),
  };
  if (body !== undefined) {
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const resp = await mesh.fetchService(serviceName, reqPath, init);
  const text = await resp.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  const idempHeader = resp.headers.get("X-BloodWorker-Idempotency") || "none";
  return {
    status: resp.status,
    body: json,
    rawBody: text,
    headers: Object.fromEntries(resp.headers.entries()),
    idempotencyStatus: idempHeader,
    replayed: idempHeader === "replayed" || resp.headers.get("X-BloodWorker-Idempotency-Replayed") === "true",
    idempotencyKey,
    requestPayload: body && typeof body === "object" ? body : undefined,
  };
}

export function readDoTableRows(persistDir, tableName) {
  const matches = observer.queryPersistTables(persistDir, tableName, { kind: "do" });
  return matches.flatMap((m) => m.rows);
}

/**
 * Cloudflare Durable Object SQLite `cursor.rowsWritten` counts table + secondary-index writes
 * (e.g. 2-4 for a single-row UPDATE/INSERT on an indexed table, 0 when 0 rows matched),
 * unlike SQLite's `changes()` (1 vs 0). Normalize `== 1i64` / `!= 1i64` checks in temp copies
 * identically across both controls and mutants so live `workerd` DO SQLite works faithfully.
 */
export function normalizeDoRowsWrittenCheck(source) {
  return source
    .replace(/\bdebit_written == 1i64 && rcpt_written == 1i64\b/g, "debit_written > 0i64 && rcpt_written > 0i64")
    .replace(/\bdebit_written == 1i64\b/g, "debit_written > 0i64")
    .replace(/\bdebit_written != 1i64\b/g, "debit_written <= 0i64")
    .replace(/\brcpt_written == 1i64\b/g, "rcpt_written > 0i64")
    .replace(/\bwritten == 1i64\b/g, "written > 0i64");
}

function resolveSeatLabArtifact(opts = {}, defaultKind = "atomic") {
  if (opts.artifact) return opts.artifact;
  if (opts.serviceDir) {
    return buildAndBundleFixture(opts.serviceDir, {
      freshBuild: true,
      fast: opts.fast ?? true,
      transformSource: normalizeDoRowsWrittenCheck,
    });
  }
  const fixtures = getRegisteredFixtures();
  const fixture = defaultKind === "split" ? fixtures?.seatlabSplit : fixtures?.seatlabAtomic;
  if (!fixture) {
    throw new Error(
      `No SeatLab '${defaultKind}' fixture configured. Pass opts.artifact / opts.serviceDir or register fixtures via registerRegressionHelpers({ ..., fixtures }).`
    );
  }
  return buildAndBundleFixture(fixture, {
    fast: opts.fast ?? true,
    cacheTag: "do-rows-written",
    transformSource: normalizeDoRowsWrittenCheck,
  });
}

function resolveGateCheckArtifact(opts = {}, mutant = false) {
  if (opts.artifact) return opts.artifact;
  if (opts.serviceDir) {
    return buildAndBundleFixture(opts.serviceDir, {
      freshBuild: true,
      fast: opts.fast ?? true,
      transformSource: normalizeDoRowsWrittenCheck,
    });
  }
  const fixtures = getRegisteredFixtures();
  const fixture = mutant ? fixtures?.gatecheckMutantGc03 : fixtures?.gatecheckControl;
  if (!fixture) {
    throw new Error(
      `No GateCheck '${mutant ? "mutant" : "control"}' fixture configured. Pass opts.artifact / opts.serviceDir or register fixtures via registerRegressionHelpers({ ..., fixtures }).`
    );
  }
  return buildAndBundleFixture(fixture, {
    fast: opts.fast ?? true,
    cacheTag: "do-rows-written",
    transformSource: normalizeDoRowsWrittenCheck,
  });
}

/**
 * @param {any} artifact
 * @param {{ persistDir?: string, cleanup?: boolean }} [bootOpts]
 */
async function bootSingleService(artifact, { persistDir = undefined, cleanup = undefined } = {}) {
  return bootMesh({
    services: [{ name: artifact.serviceName, bundle: artifact.bundle }],
    persistDir,
    cleanup,
    devMode: true,
    apiKeys: SCENARIO_API_KEYS,
  });
}

// ---------------------------------------------------------------------------
// SeatLab Live Scenarios
// ---------------------------------------------------------------------------

export async function runLiveSlBaseForArtifact(artifact, { showId = "sl-base-show" } = {}) {
  const { checkReservationConservationV1 } = await loadRegressionHelpers();
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw2-sl-base-"));
  let mesh = null;
  try {
    mesh = await bootSingleService(artifact, { persistDir, cleanup: false });
    const create = await fetchJson(mesh, artifact.serviceName, "/v1/shows", {
      method: "POST",
      body: { id: showId, capacity: 10 },
      idempotencyKey: `create-${showId}`,
    });
    if (create.status !== 201) {
      return { ok: false, error: `Failed to create show: HTTP ${create.status} ${create.rawBody}` };
    }

    const r1 = await fetchJson(mesh, artifact.serviceName, `/v1/shows/${showId}/reserve`, {
      method: "POST",
      body: { receipt_id: "rcpt-base-1", qty: 2, buyer: "alice" },
      idempotencyKey: "k-base-1",
    });
    const r2 = await fetchJson(mesh, artifact.serviceName, `/v1/shows/${showId}/reserve`, {
      method: "POST",
      body: { receipt_id: "rcpt-base-1", qty: 2, buyer: "alice" },
      idempotencyKey: "k-base-dup-new-key",
    });

    await mesh.close({ cleanup: false });
    mesh = null;

    const showRows = readDoTableRows(persistDir, "shows").filter((r) => r.id === showId);
    const receiptRows = readDoTableRows(persistDir, "receipts").filter((r) => r.show_id === showId);
    const show = showRows[0] || null;
    const remaining = show ? Number(show.remaining) : null;

    const verdict = checkReservationConservationV1({
      initialSeats: 10,
      responses: [r1, r2],
      receipts: receiptRows,
      remaining,
      showId,
    });

    const ok =
      verdict.ok &&
      r1.status === 201 &&
      r2.status === 409 &&
      remaining === 8 &&
      receiptRows.length === 1 &&
      receiptRows[0].id === "rcpt-base-1" &&
      Number(receiptRows[0].qty) === 2;

    return {
      ok,
      serviceName: artifact.serviceName,
      show,
      receipts: receiptRows,
      responses: [r1, r2],
      verdict,
    };
  } finally {
    if (mesh) await mesh.close({ cleanup: false });
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

export async function runLiveSlBase(opts = {}) {
  if (opts.artifact || opts.serviceDir) {
    const art = resolveSeatLabArtifact(opts, opts.mode || "atomic");
    return runLiveSlBaseForArtifact(art, opts);
  }
  const atomicArt = resolveSeatLabArtifact(opts, "atomic");
  const splitArt = resolveSeatLabArtifact(opts, "split");
  const atomic = await runLiveSlBaseForArtifact(atomicArt, { showId: "sl-base-atomic" });
  const split = await runLiveSlBaseForArtifact(splitArt, { showId: "sl-base-split" });
  return {
    ok: atomic.ok && split.ok,
    modes: { atomic, split },
  };
}

export async function runLiveSlRace(opts = {}) {
  const { checkReservationConservationV1 } = await loadRegressionHelpers();
  const artifact = resolveSeatLabArtifact(opts, opts.mode || "atomic");
  const showId = opts.showId || "sl-race-show";
  const initialSeats = opts.initialSeats ?? 5;
  const callers = opts.callers ?? 12;
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw2-sl-race-"));
  let mesh = null;

  try {
    mesh = await bootSingleService(artifact, { persistDir, cleanup: false });
    const create = await fetchJson(mesh, artifact.serviceName, "/v1/shows", {
      method: "POST",
      body: { id: showId, capacity: initialSeats },
      idempotencyKey: `create-${showId}`,
    });
    if (create.status !== 201) {
      return { ok: false, error: `Failed to create show: HTTP ${create.status}` };
    }

    const calls = [];
    for (let i = 1; i <= callers; i++) {
      calls.push(
        fetchJson(mesh, artifact.serviceName, `/v1/shows/${showId}/reserve`, {
          method: "POST",
          body: { receipt_id: `rcpt-race-${i}`, qty: 1, buyer: `caller-${i}` },
          idempotencyKey: `k-race-${i}`,
        })
      );
    }
    const responses = await Promise.all(calls);

    await mesh.close({ cleanup: false });
    mesh = null;

    const showRows = readDoTableRows(persistDir, "shows").filter((r) => r.id === showId);
    const receiptRows = readDoTableRows(persistDir, "receipts").filter((r) => r.show_id === showId);
    const show = showRows[0] || null;
    const remaining = show ? Number(show.remaining) : null;

    const verdict = checkReservationConservationV1({
      initialSeats,
      responses,
      receipts: receiptRows,
      remaining,
      showId,
    });

    const confirmed = responses.filter((r) => r.status === 201).length;
    const conflicts = responses.filter((r) => r.status === 409).length;
    const ok =
      verdict.ok &&
      confirmed === initialSeats &&
      conflicts === callers - initialSeats &&
      receiptRows.length === initialSeats &&
      remaining === 0;

    return {
      ok,
      serviceName: artifact.serviceName,
      confirmed,
      conflicts,
      remaining,
      receiptCount: receiptRows.length,
      show,
      receipts: receiptRows,
      responses,
      verdict,
    };
  } finally {
    if (mesh) await mesh.close({ cleanup: false });
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

export async function runLiveSlRetry(opts = {}) {
  const { checkReservationConservationV1 } = await loadRegressionHelpers();
  const artifact = resolveSeatLabArtifact(opts, opts.mode || "atomic");
  const showId = opts.showId || "sl-retry-show";
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw2-sl-retry-"));
  let mesh = null;

  try {
    mesh = await bootSingleService(artifact, { persistDir, cleanup: false });
    const create = await fetchJson(mesh, artifact.serviceName, "/v1/shows", {
      method: "POST",
      body: { id: showId, capacity: 10 },
      idempotencyKey: `create-${showId}`,
    });
    if (create.status !== 201) {
      return { ok: false, error: `Failed to create show: HTTP ${create.status}` };
    }

    const samePayload = { receipt_id: "rcpt-retry-1", qty: 3, buyer: "bob" };
    const identicalCalls = Array.from({ length: 6 }, () =>
      fetchJson(mesh, artifact.serviceName, `/v1/shows/${showId}/reserve`, {
        method: "POST",
        body: samePayload,
        idempotencyKey: "k-retry-same",
      })
    );
    const identicalResponses = await Promise.all(identicalCalls);

    const changedResponse = await fetchJson(mesh, artifact.serviceName, `/v1/shows/${showId}/reserve`, {
      method: "POST",
      body: { receipt_id: "rcpt-retry-2", qty: 4, buyer: "bob" },
      idempotencyKey: "k-retry-same",
    });

    await mesh.close({ cleanup: false });
    mesh = null;

    const showRows = readDoTableRows(persistDir, "shows").filter((r) => r.id === showId);
    const receiptRows = readDoTableRows(persistDir, "receipts").filter((r) => r.show_id === showId);
    const show = showRows[0] || null;
    const remaining = show ? Number(show.remaining) : null;

    // Order stored response first for deterministic replay tracking
    const orderedIdentical = [
      ...identicalResponses.filter((r) => !r.replayed),
      ...identicalResponses.filter((r) => r.replayed),
    ];
    const responses = [...orderedIdentical, changedResponse];

    const verdict = checkReservationConservationV1({
      initialSeats: 10,
      responses,
      receipts: receiptRows,
      remaining,
      showId,
    });

    const stored = identicalResponses.filter((r) => r.status === 201 && r.idempotencyStatus === "stored").length;
    const replays = identicalResponses.filter((r) => r.status === 201 && r.replayed).length;

    const ok =
      verdict.ok &&
      remaining === 7 &&
      stored === 1 &&
      replays === 5 &&
      changedResponse.status === 409 &&
      receiptRows.length === 1;

    return {
      ok,
      serviceName: artifact.serviceName,
      remaining,
      stored,
      replays,
      changedPayloadStatus: changedResponse.status,
      changedPayloadIdempStatus: changedResponse.idempotencyStatus,
      receiptCount: receiptRows.length,
      verdict,
    };
  } finally {
    if (mesh) await mesh.close({ cleanup: false });
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

/**
 * Real child-process `SIGKILL` interruption boundary test:
 * Spawns a detached Node child hosting Miniflare/workerd SeatLab, commits reservation 1,
 * immediately kills the child process group with OS `SIGKILL` (no graceful shutdown),
 * runs `PRAGMA integrity_check` via `node:sqlite`, reboots Miniflare on the same
 * `persistDir`, verifies idempotent replay of reservation 1 and durability of a follow-up reservation.
 */
export async function runLiveSlSigkill(artifact, opts = {}) {
  const { checkReservationConservationV1 } = await loadRegressionHelpers();
  const showId = opts.showId || "sl-sigkill-show";
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw2-sl-sigkill-persist-"));
  const helperDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw2-sl-sigkill-helper-"));
  const helperScript = path.join(helperDir, "sigkill-child.mjs");
  const meshRunnerUrl = pathToFileURL(path.join(REPO_ROOT, "cli", "scenarios", "mesh-runner.mjs")).href;

  fs.writeFileSync(
    helperScript,
    `import { bootMesh } from ${JSON.stringify(meshRunnerUrl)};

const svcName = process.env.SL_SVC_NAME;
const outDir = process.env.SL_OUT_DIR;
const persistDir = process.env.SL_PERSIST_DIR;
const showId = process.env.SL_SHOW_ID;
const token = process.env.SL_TOKEN;

const mesh = await bootMesh({
  services: [{ name: svcName, outDir }],
  persistDir,
  cleanup: false,
  devMode: true,
  apiKeys: [{ token, principal: "bw2-scenario-runner", scope: "admin", maxBudget: 500000 }],
});

const headers = (key) => ({
  "Content-Type": "application/json",
  Authorization: \`Bearer \${token}\`,
  "Idempotency-Key": key,
});

const createResp = await mesh.fetchService(svcName, "/v1/shows", {
  method: "POST",
  headers: headers("sigkill-create"),
  body: JSON.stringify({ id: showId, capacity: 10 }),
});
const createText = await createResp.text();

const r1Resp = await mesh.fetchService(svcName, \`/v1/shows/\${showId}/reserve\`, {
  method: "POST",
  headers: headers("sigkill-k1"),
  body: JSON.stringify({ receipt_id: "sigkill-r1", qty: 2, buyer: "sigkill-alice" }),
});
const r1Body = await r1Resp.json();

process.stdout.write(
  "SIGKILL_READY:" +
    JSON.stringify({
      pid: process.pid,
      createStatus: createResp.status,
      createText,
      r1Status: r1Resp.status,
      r1Idemp: r1Resp.headers.get("X-BloodWorker-Idempotency"),
      r1Body,
    }) +
    "\\n"
);

setInterval(() => {}, 60000);
`,
    "utf8"
  );

  let rebootedMesh = null;
  let child = null;

  try {
    child = spawn(process.execPath, [helperScript], {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        SL_SVC_NAME: artifact.serviceName,
        SL_OUT_DIR: artifact.outDir,
        SL_PERSIST_DIR: persistDir,
        SL_SHOW_ID: showId,
        SL_TOKEN: SCENARIO_API_TOKEN,
      },
    });

    let stderrBuf = "";
    child.stderr.on("data", (chunk) => {
      stderrBuf += String(chunk);
    });

    const readyPayload = await new Promise((resolve, reject) => {
      let stdoutBuf = "";
      const timer = setTimeout(() => {
        reject(new Error(`SIGKILL child timed out waiting for SIGKILL_READY. stderr=${stderrBuf}`));
      }, 45000);

      child.stdout.on("data", (chunk) => {
        stdoutBuf += String(chunk);
        const lines = stdoutBuf.split("\n");
        stdoutBuf = lines.pop() || "";
        for (const line of lines) {
          if (line.startsWith("SIGKILL_READY:")) {
            clearTimeout(timer);
            try {
              resolve(JSON.parse(line.slice("SIGKILL_READY:".length)));
            } catch (err) {
              reject(err);
            }
          }
        }
      });

      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`SIGKILL child exited prematurely (code=${code}, signal=${signal}). stderr=${stderrBuf}`));
      });
    });

    // Send real OS SIGKILL to the detached process group (kills both Node helper AND workerd!)
    const exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
    const killResult = await exitPromise;
    child = null;

    // Give kernel a brief moment to release locks after abrupt SIGKILL
    await new Promise((r) => setTimeout(r, 150));

    // Inspect SQLite directly on disk & run PRAGMA integrity_check
    const doFiles = observer.findSqliteFiles(persistDir, { kind: "do" });
    const integrityChecks = [];
    for (const file of doFiles) {
      const db = new DatabaseSync(file.absPath);
      try {
        const res = db.prepare("PRAGMA integrity_check").all();
        integrityChecks.push({
          relPath: file.relPath,
          result: res.map((r) => r.integrity_check),
          ok: res.length === 1 && res[0].integrity_check === "ok",
        });
      } finally {
        db.close();
      }
    }

    const postKillShows = readDoTableRows(persistDir, "shows").filter((r) => r.id === showId);
    const postKillReceipts = readDoTableRows(persistDir, "receipts").filter((r) => r.show_id === showId);

    // Reboot Miniflare on the EXACT SAME persistDir
    rebootedMesh = await bootSingleService(artifact, { persistDir, cleanup: false });

    const r1Retry = await fetchJson(rebootedMesh, artifact.serviceName, `/v1/shows/${showId}/reserve`, {
      method: "POST",
      body: { receipt_id: "sigkill-r1", qty: 2, buyer: "sigkill-alice" },
      idempotencyKey: "sigkill-k1",
    });

    const r2 = await fetchJson(rebootedMesh, artifact.serviceName, `/v1/shows/${showId}/reserve`, {
      method: "POST",
      body: { receipt_id: "sigkill-r2", qty: 3, buyer: "sigkill-bob" },
      idempotencyKey: "sigkill-k2",
    });

    await rebootedMesh.close({ cleanup: false });
    rebootedMesh = null;

    const finalShows = readDoTableRows(persistDir, "shows").filter((r) => r.id === showId);
    const finalReceipts = readDoTableRows(persistDir, "receipts").filter((r) => r.show_id === showId);
    const finalRemaining = finalShows[0] ? Number(finalShows[0].remaining) : null;

    const r1Synthetic = {
      status: readyPayload.r1Status,
      body: readyPayload.r1Body,
      idempotencyKey: "sigkill-k1",
      requestPayload: { receipt_id: "sigkill-r1", qty: 2, buyer: "sigkill-alice" },
    };

    const verdict = checkReservationConservationV1({
      initialSeats: 10,
      responses: [r1Synthetic, r1Retry, r2],
      receipts: finalReceipts,
      remaining: finalRemaining,
      showId,
    });

    const allIntegrityOk = integrityChecks.length >= 1 && integrityChecks.every((c) => c.ok);
    const ok =
      readyPayload.createStatus === 201 &&
      readyPayload.r1Status === 201 &&
      killResult.signal === "SIGKILL" &&
      allIntegrityOk &&
      postKillShows.length === 1 &&
      Number(postKillShows[0].remaining) === 8 &&
      postKillReceipts.length === 1 &&
      r1Retry.status === 201 &&
      r1Retry.replayed === true &&
      r2.status === 201 &&
      finalRemaining === 5 &&
      finalReceipts.length === 2 &&
      verdict.ok;

    return {
      ok,
      killSignal: killResult.signal,
      integrityChecks,
      postKillRemaining: postKillShows[0] ? Number(postKillShows[0].remaining) : null,
      postKillReceiptCount: postKillReceipts.length,
      replayStatus: r1Retry.status,
      replayedAfterSigkill: r1Retry.replayed,
      followUpStatus: r2.status,
      finalRemaining,
      finalReceiptCount: finalReceipts.length,
      verdict,
    };
  } finally {
    if (child && child.pid) {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    }
    if (rebootedMesh) await rebootedMesh.close({ cleanup: false });
    fs.rmSync(persistDir, { recursive: true, force: true });
    fs.rmSync(helperDir, { recursive: true, force: true });
  }
}

export async function runLiveSlRestart(opts = {}) {
  const { checkReservationConservationV1 } = await loadRegressionHelpers();
  const artifact = resolveSeatLabArtifact(opts, opts.mode || "atomic");
  const showId = opts.showId || "sl-restart-show";
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw2-sl-restart-"));
  let mesh = null;

  try {
    // 1. Orderly stop, inspect SQLite directly, restart on same persistDir, retry, compare tables
    mesh = await bootSingleService(artifact, { persistDir, cleanup: false });
    const create = await fetchJson(mesh, artifact.serviceName, "/v1/shows", {
      method: "POST",
      body: { id: showId, capacity: 10 },
      idempotencyKey: `create-${showId}`,
    });
    if (create.status !== 201) {
      return { ok: false, error: `Failed to create show: HTTP ${create.status}` };
    }

    const r1 = await fetchJson(mesh, artifact.serviceName, `/v1/shows/${showId}/reserve`, {
      method: "POST",
      body: { receipt_id: "rcpt-restart-1", qty: 3, buyer: "carol" },
      idempotencyKey: "k-restart-1",
    });

    await mesh.close({ cleanup: false });
    mesh = null;

    const beforeSnapshot = {
      shows: readDoTableRows(persistDir, "shows"),
      receipts: readDoTableRows(persistDir, "receipts"),
    };

    // Restart Miniflare on exact same persistDir
    mesh = await bootSingleService(artifact, { persistDir, cleanup: false });
    const r2 = await fetchJson(mesh, artifact.serviceName, `/v1/shows/${showId}/reserve`, {
      method: "POST",
      body: { receipt_id: "rcpt-restart-1", qty: 3, buyer: "carol" },
      idempotencyKey: "k-restart-1",
    });

    await mesh.close({ cleanup: false });
    mesh = null;

    const afterRetrySnapshot = {
      shows: readDoTableRows(persistDir, "shows"),
      receipts: readDoTableRows(persistDir, "receipts"),
    };

    const show = afterRetrySnapshot.shows.find((s) => s.id === showId) || null;
    const receipts = afterRetrySnapshot.receipts.filter((r) => r.show_id === showId);
    const remaining = show ? Number(show.remaining) : null;

    const verdict = checkReservationConservationV1({
      initialSeats: 10,
      responses: [r1, r2],
      receipts,
      remaining,
      showId,
    });

    const tablesIdentical =
      JSON.stringify(beforeSnapshot.shows) === JSON.stringify(afterRetrySnapshot.shows) &&
      JSON.stringify(beforeSnapshot.receipts) === JSON.stringify(afterRetrySnapshot.receipts);

    const orderlyOk =
      verdict.ok &&
      tablesIdentical &&
      r1.status === 201 &&
      r2.status === 201 &&
      r2.replayed === true &&
      remaining === 7 &&
      receipts.length === 1;

    // 2. Real child-process SIGKILL interruption boundary test
    const sigkill =
      opts.skipSigkill === true
        ? { ok: true, skipped: true }
        : await runLiveSlSigkill(artifact, { showId: `${showId}-sigkill` });

    return {
      ok: orderlyOk && sigkill.ok,
      orderly: {
        ok: orderlyOk,
        tablesIdentical,
        remaining,
        replayed: r2.replayed,
        beforeSnapshot,
        afterRetrySnapshot,
        verdict,
      },
      sigkill,
    };
  } finally {
    if (mesh) await mesh.close({ cleanup: false });
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

export async function runLiveSlHistory(opts = {}) {
  const { checkReservationConservationV1, generateSeatLabHistoryPlan } = await loadRegressionHelpers();
  const seed = Number(opts.seed ?? 773);
  const plan = generateSeatLabHistoryPlan(seed);
  const artifact = resolveSeatLabArtifact(opts, opts.mode || "atomic");
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), `bw2-sl-history-${seed}-`));
  let mesh = null;

  try {
    mesh = await bootSingleService(artifact, { persistDir, cleanup: false });

    const responsesByShow = new Map();
    let restartedAfterShow = null;

    for (const showSpec of plan.shows) {
      const create = await fetchJson(mesh, artifact.serviceName, "/v1/shows", {
        method: "POST",
        body: { id: showSpec.showId, capacity: showSpec.capacity },
        idempotencyKey: `create-${showSpec.showId}`,
      });
      if (create.status !== 201) {
        throw new Error(`SL-HISTORY(${seed}): failed to create ${showSpec.showId}: HTTP ${create.status}`);
      }

      const showResponses = [];
      for (const op of showSpec.operations) {
        const resp = await fetchJson(mesh, artifact.serviceName, `/v1/shows/${showSpec.showId}/reserve`, {
          method: "POST",
          body: { receipt_id: op.receipt_id, qty: op.qty, buyer: op.buyer },
          idempotencyKey: op.idempotencyKey,
        });
        showResponses.push({
          ...resp,
          opKind: op.kind,
        });
      }
      responsesByShow.set(showSpec.showId, showResponses);

      // Cold Miniflare restart halfway (after show 6)
      if (showSpec.showIndex === plan.restartAfterShowIndex) {
        await mesh.restart();
        restartedAfterShow = showSpec.showIndex;
      }
    }

    // Stop Miniflare and inspect persisted SQLite directly via node:sqlite
    await mesh.close({ cleanup: false });
    mesh = null;

    const allShows = readDoTableRows(persistDir, "shows");
    const allReceipts = readDoTableRows(persistDir, "receipts");

    const showById = new Map(allShows.map((s) => [s.id, s]));
    const receiptsByShow = new Map();
    for (const r of allReceipts) {
      const list = receiptsByShow.get(r.show_id) || [];
      list.push(r);
      receiptsByShow.set(r.show_id, list);
    }

    const showVerdicts = [];
    let totalAcceptedReceipts = 0;
    let totalAcceptedReplays = 0;
    let totalConflictRetries = 0;

    for (const showSpec of plan.shows) {
      const responses = responsesByShow.get(showSpec.showId) || [];
      const showRow = showById.get(showSpec.showId);
      const receipts = (receiptsByShow.get(showSpec.showId) || []).sort((a, b) => String(a.id).localeCompare(String(b.id)));
      const remaining = showRow ? Number(showRow.remaining) : null;

      // Exact receipt identity & quantity cross-check against unique 201 responses
      const expectedReceipts = responses
        .filter((r) => r.opKind === "unique" && r.status === 201)
        .map((r) => ({ id: r.body.receipt_id, qty: Number(r.body.qty) }))
        .sort((a, b) => a.id.localeCompare(b.id));
      const observedReceipts = receipts.map((r) => ({ id: r.id, qty: Number(r.qty) }));
      const receiptsExactMatch = JSON.stringify(expectedReceipts) === JSON.stringify(observedReceipts);

      // Winning 201 unique requests MUST replay 201 with X-BloodWorker-Idempotency=replayed;
      // 409 insufficient_seats unique requests (rolled back, uncached) MUST remain 409 on retry.
      const uniqueStatusByKey = new Map();
      for (const r of responses) {
        if (r.opKind === "unique") uniqueStatusByKey.set(r.idempotencyKey, r.status);
      }
      let retryReplaysOk = true;
      for (const r of responses) {
        if (r.opKind !== "same_key_retry") continue;
        const origStatus = uniqueStatusByKey.get(r.idempotencyKey);
        if (origStatus === 201) {
          if (r.status === 201 && r.replayed === true) {
            totalAcceptedReplays++;
          } else {
            retryReplaysOk = false;
          }
        } else if (origStatus === 409) {
          if (r.status === 409) {
            totalConflictRetries++;
          } else {
            retryReplaysOk = false;
          }
        } else {
          retryReplaysOk = false;
        }
      }

      const verdict = checkReservationConservationV1({
        initialSeats: showSpec.capacity,
        responses,
        receipts,
        remaining,
        showId: showSpec.showId,
      });

      totalAcceptedReceipts += receipts.length;

      showVerdicts.push({
        showId: showSpec.showId,
        capacity: showSpec.capacity,
        remaining,
        receiptCount: receipts.length,
        receiptsExactMatch,
        retryReplaysOk,
        ok: verdict.ok && receiptsExactMatch && retryReplaysOk,
        verdict,
      });
    }

    // Final reboot check via Worker GET /v1/shows/{id} matches SQLite balances across all 12 shows
    mesh = await bootSingleService(artifact, { persistDir, cleanup: false });
    let postRestartHttpMatches = true;
    for (const sv of showVerdicts) {
      const getResp = await fetchJson(mesh, artifact.serviceName, `/v1/shows/${sv.showId}`);
      const httpRemaining = getResp.body?.show?.row?.remaining;
      const httpReceiptCount = getResp.body?.receipts?.count;
      if (getResp.status !== 200 || Number(httpRemaining) !== sv.remaining || Number(httpReceiptCount) !== sv.receiptCount) {
        postRestartHttpMatches = false;
      }
    }

    const ok =
      showVerdicts.length === 12 &&
      restartedAfterShow === 6 &&
      showVerdicts.every((sv) => sv.ok) &&
      postRestartHttpMatches;

    return {
      ok,
      seed,
      serviceName: artifact.serviceName,
      showCount: showVerdicts.length,
      restartedAfterShow,
      totalUniqueRequests: plan.shows.length * 7,
      totalSameKeyRetries: plan.shows.length * 2,
      totalAcceptedReplays,
      totalConflictRetries,
      totalReplays: totalAcceptedReplays,
      totalAcceptedReceipts,
      postRestartHttpMatches,
      showVerdicts,
    };
  } finally {
    if (mesh) await mesh.close({ cleanup: false });
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// GateCheck Live Scenarios
// ---------------------------------------------------------------------------

export async function runLiveGc01(opts = {}) {
  const { checkSingleAdmissionV1 } = await loadRegressionHelpers();
  const artifact = resolveGateCheckArtifact(opts, false);
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw2-gc01-"));
  let mesh = null;

  try {
    mesh = await bootSingleService(artifact, { persistDir, cleanup: false });
    const raceResults = [];

    // 20 fresh tickets raced across 2 gates, repeated twice (40 races)
    for (let run = 1; run <= 2; run++) {
      for (let i = 1; i <= 20; i++) {
        const ticketId = `gc01-r${run}-t${String(i).padStart(2, "0")}`;
        const issued = await fetchJson(mesh, artifact.serviceName, "/v1/tickets", {
          method: "POST",
          body: { id: ticketId },
          idempotencyKey: `issue-${ticketId}`,
        });
        if (issued.status !== 201) {
          throw new Error(`GC-01 failed to issue ${ticketId}: HTTP ${issued.status}`);
        }
        const [r1, r2] = await Promise.all([
          fetchJson(mesh, artifact.serviceName, "/v1/admit", {
            method: "POST",
            body: { id: ticketId, gate: "north" },
            idempotencyKey: `${ticketId}-k1`,
          }),
          fetchJson(mesh, artifact.serviceName, "/v1/admit", {
            method: "POST",
            body: { id: ticketId, gate: "south" },
            idempotencyKey: `${ticketId}-k2`,
          }),
        ]);
        raceResults.push({ ticketId, responses: [r1, r2] });
      }
    }

    // 100-caller concurrent race with 1 winner (200) and 99 conflicts (409)
    const highTicketId = "gc01-100-race";
    const issuedHigh = await fetchJson(mesh, artifact.serviceName, "/v1/tickets", {
      method: "POST",
      body: { id: highTicketId },
      idempotencyKey: `issue-${highTicketId}`,
    });
    if (issuedHigh.status !== 201) {
      throw new Error(`GC-01 failed to issue ${highTicketId}: HTTP ${issuedHigh.status}`);
    }

    const highResponses = await Promise.all(
      Array.from({ length: 100 }, (_, idx) => {
        const c = idx + 1;
        return fetchJson(mesh, artifact.serviceName, "/v1/admit", {
          method: "POST",
          body: { id: highTicketId, gate: `gate-${c}` },
          idempotencyKey: `race100-key-${c}`,
        });
      })
    );

    await mesh.close({ cleanup: false });
    mesh = null;

    const allTickets = readDoTableRows(persistDir, "tickets");
    const verdicts = [];
    for (const race of raceResults) {
      const persistedRows = allTickets.filter((t) => t.id === race.ticketId);
      verdicts.push(
        checkSingleAdmissionV1({
          responses: race.responses,
          persistedRows,
          expectedTicketId: race.ticketId,
        })
      );
    }

    const highPersistedRows = allTickets.filter((t) => t.id === highTicketId);
    const highVerdict = checkSingleAdmissionV1({
      responses: highResponses,
      persistedRows: highPersistedRows,
      expectedTicketId: highTicketId,
    });
    verdicts.push(highVerdict);

    const high200s = highResponses.filter((r) => r.status === 200).length;
    const high409s = highResponses.filter((r) => r.status === 409).length;

    return {
      ok: verdicts.every((v) => v.ok) && high200s === 1 && high409s === 99,
      totalRaces: verdicts.length,
      failedRaces: verdicts.filter((v) => !v.ok),
      highConcurrency: {
        ticketId: highTicketId,
        callers: 100,
        winners200: high200s,
        conflicts409: high409s,
        winningGate: highVerdict.summary.winningGate,
        persistedRow: highPersistedRows[0] || null,
        ok: highVerdict.ok && high200s === 1 && high409s === 99,
      },
    };
  } finally {
    if (mesh) await mesh.close({ cleanup: false });
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

export async function runLiveGc02(opts = {}) {
  const { checkSingleAdmissionV1 } = await loadRegressionHelpers();
  const artifact = resolveGateCheckArtifact(opts, false);
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw2-gc02-"));
  const ticketId = "gc02-restart-t1";
  let mesh = null;

  try {
    mesh = await bootSingleService(artifact, { persistDir, cleanup: false });
    const issued = await fetchJson(mesh, artifact.serviceName, "/v1/tickets", {
      method: "POST",
      body: { id: ticketId },
      idempotencyKey: `issue-${ticketId}`,
    });
    if (issued.status !== 201) {
      return { ok: false, error: `GC-02 failed to issue ticket: HTTP ${issued.status}` };
    }

    const first = await fetchJson(mesh, artifact.serviceName, "/v1/admit", {
      method: "POST",
      body: { id: ticketId, gate: "west" },
      idempotencyKey: "k-orig",
    });
    const replayBefore = await fetchJson(mesh, artifact.serviceName, "/v1/admit", {
      method: "POST",
      body: { id: ticketId, gate: "west" },
      idempotencyKey: "k-orig",
    });

    // Cold restart on same persistDir
    await mesh.restart();

    const replayAfter = await fetchJson(mesh, artifact.serviceName, "/v1/admit", {
      method: "POST",
      body: { id: ticketId, gate: "west" },
      idempotencyKey: "k-orig",
    });
    const changedPayload = await fetchJson(mesh, artifact.serviceName, "/v1/admit", {
      method: "POST",
      body: { id: ticketId, gate: "east" },
      idempotencyKey: "k-orig",
    });
    const differentKey = await fetchJson(mesh, artifact.serviceName, "/v1/admit", {
      method: "POST",
      body: { id: ticketId, gate: "east" },
      idempotencyKey: "k-other",
    });

    await mesh.close({ cleanup: false });
    mesh = null;

    const persistedRows = readDoTableRows(persistDir, "tickets").filter((t) => t.id === ticketId);
    const verdict = checkSingleAdmissionV1({
      responses: [first, replayBefore, replayAfter, changedPayload, differentKey],
      persistedRows,
      expectedTicketId: ticketId,
    });

    const ok =
      verdict.ok &&
      first.status === 200 &&
      first.idempotencyStatus === "stored" &&
      replayBefore.status === 200 &&
      replayBefore.replayed === true &&
      replayAfter.status === 200 &&
      replayAfter.replayed === true &&
      changedPayload.status === 409 &&
      changedPayload.idempotencyStatus === "conflict" &&
      differentKey.status === 409;

    return {
      ok,
      verdict,
      persistedRows,
      statuses: {
        first: { status: first.status, idemp: first.idempotencyStatus },
        replayBefore: { status: replayBefore.status, idemp: replayBefore.idempotencyStatus },
        replayAfter: { status: replayAfter.status, idemp: replayAfter.idempotencyStatus },
        changedPayload: { status: changedPayload.status, idemp: changedPayload.idempotencyStatus },
        differentKey: { status: differentKey.status, idemp: differentKey.idempotencyStatus },
      },
    };
  } finally {
    if (mesh) await mesh.close({ cleanup: false });
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

export async function runLiveGc03(opts = {}) {
  const { checkSingleAdmissionV1 } = await loadRegressionHelpers();
  const artifact = resolveGateCheckArtifact(opts, true);
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw2-gc03-"));
  const ticketId = "gc03-mutant-t1";
  let mesh = null;

  try {
    mesh = await bootSingleService(artifact, { persistDir, cleanup: false });
    const issued = await fetchJson(mesh, artifact.serviceName, "/v1/tickets", {
      method: "POST",
      body: { id: ticketId },
      idempotencyKey: `issue-${ticketId}`,
    });
    if (issued.status !== 201) {
      return { ok: false, error: `GC-03 failed to issue ticket: HTTP ${issued.status}` };
    }

    const r1 = await fetchJson(mesh, artifact.serviceName, "/v1/admit", {
      method: "POST",
      body: { id: ticketId, gate: "north" },
      idempotencyKey: "gc03-k1",
    });
    const r2 = await fetchJson(mesh, artifact.serviceName, "/v1/admit", {
      method: "POST",
      body: { id: ticketId, gate: "south" },
      idempotencyKey: "gc03-k2",
    });

    await mesh.close({ cleanup: false });
    mesh = null;

    const persistedRows = readDoTableRows(persistDir, "tickets").filter((t) => t.id === ticketId);
    const verdict = checkSingleAdmissionV1({
      responses: [r1, r2],
      persistedRows,
      expectedTicketId: ticketId,
    });

    const violationCodes = verdict.violations.map((v) => v.code);
    const rejectedForDoubleAdmission = !verdict.ok && violationCodes.includes("DOUBLE_ADMISSION");

    return {
      ok: rejectedForDoubleAdmission,
      mutantRejected: rejectedForDoubleAdmission,
      expectedViolation: "DOUBLE_ADMISSION",
      violationCodes,
      httpStatuses: [r1.status, r2.status],
      persistedRows,
      verdict,
    };
  } finally {
    if (mesh) await mesh.close({ cleanup: false });
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

function resolveTscBin() {
  const localTsc = path.join(REPO_ROOT, "node_modules", ".bin", "tsc");
  if (fs.existsSync(localTsc)) return localTsc;
  return "tsc";
}

export async function runLiveGc04(opts = {}) {
  const { checkGc04ContractParity } = await loadRegressionHelpers();
  const artifact = resolveGateCheckArtifact(opts, false);
  const contractsDir = artifact.contractsDir;
  const openapi = JSON.parse(fs.readFileSync(path.join(contractsDir, "openapi.json"), "utf8"));
  const mcpManifest = JSON.parse(fs.readFileSync(path.join(contractsDir, "mcp-manifest.json"), "utf8"));
  const tsClientPath = path.join(contractsDir, "client.ts");
  const pyClientPath = path.join(contractsDir, "client.py");
  const tsClientSource = fs.readFileSync(tsClientPath, "utf8");
  const pyClientSource = fs.readFileSync(pyClientPath, "utf8");

  const admitTool = (mcpManifest.tools || []).find((t) => t.name === "gatecheck_admit_ticket");
  const checkTmp = fs.mkdtempSync(path.join(os.tmpdir(), "bw2-gc04-check-"));
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw2-gc04-persist-"));
  let mesh = null;

  try {
    // 1. TypeScript client verification with real `tsc`
    const copiedTsClient = path.join(checkTmp, "client.ts");
    fs.writeFileSync(copiedTsClient, tsClientSource, "utf8");

    const validTsPath = path.join(checkTmp, "valid-call.ts");
    fs.writeFileSync(
      validTsPath,
      `import { GatecheckClient } from "./client";
const c = new GatecheckClient("http://localhost");
void c.admitTicket({ body: { id: "t1", gate: "north" } });
`,
      "utf8"
    );

    const invalidTsPath = path.join(checkTmp, "missing-gate.ts");
    fs.writeFileSync(
      invalidTsPath,
      `import { GatecheckClient } from "./client";
const c = new GatecheckClient("http://localhost");
void c.admitTicket({ body: { id: "t1" } });
`,
      "utf8"
    );

    const tscBin = resolveTscBin();
    const tscBaseArgs = [
      "--noEmit",
      "--strict",
      "--target",
      "ES2022",
      "--module",
      "ESNext",
      "--moduleResolution",
      "Bundler",
      "--skipLibCheck",
    ];

    execFileSync(tscBin, [...tscBaseArgs, validTsPath], { cwd: checkTmp, encoding: "utf8", stdio: "pipe" });

    let tscRejectedMissingGate = false;
    let tscErrorSample = "";
    try {
      execFileSync(tscBin, [...tscBaseArgs, invalidTsPath], { cwd: checkTmp, encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      const combined = `${err.stdout || ""}\n${err.stderr || ""}`;
      tscErrorSample = combined.trim().split("\n").slice(0, 3).join(" | ");
      tscRejectedMissingGate = /\bgate\b/i.test(combined);
    }

    // 2. Python syntax check + TypedDict.__required_keys__ + LIVE workerd HTTP calls using generated client.py!
    execFileSync("python3", ["-m", "py_compile", pyClientPath], { stdio: "pipe" });

    mesh = await bootSingleService(artifact, { persistDir, cleanup: false });
    const readyUrl = await mesh.mf.ready;
    const baseUrl = readyUrl.origin;

    const pyProbeOut = execFileSync(
      "python3",
      [
        "-c",
        `import importlib.util, json
spec = importlib.util.spec_from_file_location("gatecheck_client", ${JSON.stringify(pyClientPath)})
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

req_keys = sorted(mod.AdmitTicketInput.__required_keys__)
opt_keys = sorted(mod.AdmitTicketInput.__optional_keys__)

client = mod.GatecheckClient(${JSON.stringify(baseUrl)}, bearer_token=${JSON.stringify(SCENARIO_API_TOKEN)})
s_issue, b_issue = client.issue_ticket({"id": "gc04-py-t1"}, idempotency_key="gc04-py-issue-1")
s_missing, b_missing = client.admit_ticket({"id": "gc04-py-t1"}, idempotency_key="gc04-py-missing-gate")
s_ok, b_ok = client.admit_ticket({"id": "gc04-py-t1", "gate": "north-py"}, idempotency_key="gc04-py-admit-1")

print(json.dumps({
  "required_keys": req_keys,
  "optional_keys": opt_keys,
  "issue": {"status": s_issue, "body": json.loads(b_issue)},
  "missing_gate": {"status": s_missing, "body": json.loads(b_missing)},
  "valid_admit": {"status": s_ok, "body": json.loads(b_ok)},
}))`,
      ],
      { encoding: "utf8" }
    );
    const pyProbe = JSON.parse(pyProbeOut);

    const parity = checkGc04ContractParity({
      openapi,
      mcpTool: admitTool,
      tsClientSource,
      pyClientSource,
      runtimeMissingGateResponse: pyProbe.missing_gate,
      runtimeValidResponse: pyProbe.valid_admit,
    });

    const pyKeysOk =
      JSON.stringify(pyProbe.required_keys) === JSON.stringify(["gate", "id"]) &&
      JSON.stringify(pyProbe.optional_keys) === JSON.stringify([]);
    const pyLiveOk =
      pyProbe.issue.status === 201 &&
      pyProbe.missing_gate.status === 422 &&
      pyProbe.valid_admit.status === 200 &&
      pyProbe.valid_admit.body?.admitted === true &&
      pyProbe.valid_admit.body?.gate === "north-py";

    return {
      ok: parity.ok && tscRejectedMissingGate && pyKeysOk && pyLiveOk,
      parity,
      tsc: {
        validCompiled: true,
        rejectedMissingGate: tscRejectedMissingGate,
        errorSample: tscErrorSample,
      },
      python: {
        syntaxCompiled: true,
        requiredKeys: pyProbe.required_keys,
        optionalKeys: pyProbe.optional_keys,
        liveBaseUrl: baseUrl,
        issueStatus: pyProbe.issue.status,
        missingGateStatus: pyProbe.missing_gate.status,
        validAdmitStatus: pyProbe.valid_admit.status,
        validAdmitBody: pyProbe.valid_admit.body,
      },
    };
  } finally {
    if (mesh) await mesh.close({ cleanup: false });
    fs.rmSync(checkTmp, { recursive: true, force: true });
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Verified Commerce Fabric Delegators (FAB-01 .. FAB-14)
// ---------------------------------------------------------------------------

const FABRIC_SCENARIO_META = Object.freeze([
  ["FAB-01", "Order conservation across multi-service mesh"],
  ["FAB-02", "Multi-hop root trace lineage and hop-limit enforcement"],
  ["FAB-03", "Finite root budget conservation across fan-out and retries"],
  ["FAB-04", "Boundary enforcement: undeclared op, method, scope, tenant isolation"],
  ["FAB-05", "Preview and simulation side-effect purity"],
  ["FAB-06", "Pre-commit failure zero-leak and single-receipt exclusivity"],
  ["FAB-07", "Duplicate delivery idempotency and single fulfillment guarantee"],
  ["FAB-08", "Malformed peer response rejection and confirmed-order receipt invariant"],
  ["FAB-09", "Bounded retries with typed exhaustion cause and durable recovery"],
  ["FAB-10", "Competing terminal transition reconciliation (cancel/refund vs fulfill)"],
  ["FAB-11", "Upgrade compatibility rehearsal for compatible vs breaking consumers"],
  ["FAB-12", "Missing required peer and observer-disabled gating"],
  ["FAB-13", "Multiple distinct operations sharing one peer Service Binding"],
  ["FAB-14", "Queue failure retry exhaustion and live runtime compensation"],
]);

async function delegateFabricScenario(scenarioId, ctx) {
  const registeredFixtures = getRegisteredFixtures();
  const scenariosPath =
    ctx?.opts?.fabricScenariosPath || registeredFixtures?.fabricScenarios || DEFAULT_FABRIC_SCENARIOS;
  if (!fs.existsSync(scenariosPath)) {
    return {
      ok: false,
      pending: true,
      code: "FABRIC_SCENARIOS_NOT_INSTALLED",
      scenarioId,
      expectedModule: path.relative(REPO_ROOT, scenariosPath),
      message: `Fabric scenario '${scenarioId}' awaits ${path.relative(REPO_ROOT, scenariosPath)}`,
    };
  }

  const mod = await import(pathToFileURL(path.resolve(scenariosPath)).href);
  if (typeof mod.runFabricScenario === "function") {
    return mod.runFabricScenario(scenarioId, ctx);
  }
  if (typeof mod.runFabricScenarios === "function") {
    const suiteRes = await mod.runFabricScenarios({
      fabric: ctx?.opts?.fabric,
      mesh: ctx?.opts?.mesh,
      services: ctx?.opts?.services,
      recordEdgeCall: ctx?.opts?.recordEdgeCall,
      opts: { ...(ctx?.opts || {}), scenarioId },
    });
    const verdicts = Array.isArray(suiteRes?.scenarioVerdicts) ? suiteRes.scenarioVerdicts : [];
    const matched = verdicts.find((v) => v?.id === scenarioId) || null;
    if (matched) {
      return {
        ...suiteRes,
        ok: matched.status === "PASS",
        scenarioId,
        verdict: matched,
      };
    }
    return suiteRes;
  }
  if (mod.FABRIC_SCENARIOS && typeof mod.FABRIC_SCENARIOS[scenarioId]?.run === "function") {
    return mod.FABRIC_SCENARIOS[scenarioId].run(ctx);
  }
  if (typeof mod.default === "function") {
    return mod.default(scenarioId, ctx);
  }
  if (mod.default && typeof mod.default[scenarioId] === "function") {
    return mod.default[scenarioId](ctx);
  }
  return {
    ok: false,
    code: "FABRIC_SCENARIO_HANDLER_MISSING",
    scenarioId,
    message: `Loaded '${scenariosPath}' but found no exported handler for '${scenarioId}'`,
  };
}

// ---------------------------------------------------------------------------
// Built-in Scenario Registry Registration
// ---------------------------------------------------------------------------

export const BUILTIN_SCENARIO_DEFINITIONS = Object.freeze([
  {
    id: "SL-BASE",
    title: "SeatLab Base Conservation (Atomic + Split Controls)",
    description:
      "10 seats, reserve 2 -> 8 remaining + 1 matching receipt; duplicate receipt under new key leaves 8. Runs both control-atomic and control-split in live workerd.",
    capabilities: ["do-sqlite"],
    tags: ["seatlab", "live", "workerd", "conservation"],
    run: (ctx) => runLiveSlBase(ctx.opts),
  },
  {
    id: "SL-RACE",
    title: "SeatLab 12-Caller Concurrency Race",
    description:
      "12 distinct 1-seat requests vs 5 seats -> 5 confirmations, 7 conflicts, 5 matching receipts, 0 remaining in live workerd.",
    capabilities: ["do-sqlite"],
    tags: ["seatlab", "live", "workerd", "race"],
    run: (ctx) => runLiveSlRace(ctx.opts),
  },
  {
    id: "SL-RETRY",
    title: "SeatLab Concurrent Idempotency Retry & Conflict",
    description:
      "6 concurrent identical 3-seat requests vs 10 -> 7 remaining, 1 stored, 5 replays; different payload under same key -> 409 conflict.",
    capabilities: ["do-sqlite"],
    tags: ["seatlab", "live", "workerd", "idempotency"],
    run: (ctx) => runLiveSlRetry(ctx.opts),
  },
  {
    id: "SL-RESTART",
    title: "SeatLab Cold Restart & Real SIGKILL Crash Boundary",
    description:
      "Orderly stop/inspect/restart/retry table equality plus real child-process SIGKILL interruption boundary with PRAGMA integrity_check and durability proof.",
    capabilities: ["do-sqlite"],
    tags: ["seatlab", "live", "workerd", "restart", "sigkill"],
    run: (ctx) => runLiveSlRestart(ctx.opts),
  },
  {
    id: "SL-HISTORY",
    title: "SeatLab Deterministic Seeded History Replay (Seeds 773 & 816)",
    description:
      "12 shows/run, 7 unique mixed-size requests + 2 same-key retries/show, cold Miniflare restart halfway, independent node:sqlite balance & receipt identity verification.",
    capabilities: ["do-sqlite"],
    tags: ["seatlab", "live", "workerd", "history"],
    run: (ctx) => runLiveSlHistory(ctx.opts),
  },
  {
    id: "GC-01",
    title: "GateCheck Single-Admission Race (40x2 + 100-Caller)",
    description:
      "20 fresh tickets raced across 2 gates repeated twice plus a 100-caller concurrent race with 1 winner (200) and 99 conflicts (409).",
    capabilities: ["do-sqlite"],
    tags: ["gatecheck", "live", "workerd", "race"],
    run: (ctx) => runLiveGc01(ctx.opts),
  },
  {
    id: "GC-02",
    title: "GateCheck Cold Restart Replay & Conflict Semantics",
    description:
      "Retry original key+payload before/after restart (replayed), changed payload under same key (409), different key (409 no 2nd admission).",
    capabilities: ["do-sqlite"],
    tags: ["gatecheck", "live", "workerd", "restart"],
    run: (ctx) => runLiveGc02(ctx.opts),
  },
  {
    id: "GC-03",
    title: "GateCheck Negative Control Mutant (DOUBLE_ADMISSION)",
    description:
      "Compiles mutant-gc03 (omitting status='unused' guard), runs live workerd race, proves checkSingleAdmissionV1 rejects DOUBLE_ADMISSION.",
    capabilities: ["do-sqlite"],
    tags: ["gatecheck", "live", "workerd", "mutant"],
    run: (ctx) => runLiveGc03(ctx.opts),
  },
  {
    id: "GC-04",
    title: "GateCheck Cross-Surface Contract Parity (OpenAPI, MCP, tsc, Live Python SDK)",
    description:
      "Verifies OpenAPI, MCP, TypeScript client (tsc), and Python client (py_compile + TypedDict.__required_keys__ + live workerd HTTP calls) all require id and gate.",
    capabilities: ["do-sqlite"],
    tags: ["gatecheck", "live", "workerd", "contracts", "sdk"],
    run: (ctx) => runLiveGc04(ctx.opts),
  },
  ...FABRIC_SCENARIO_META.map(([id, title]) => ({
    id,
    title: `Verified Commerce Fabric · ${title}`,
    description: `Delegates ${id} to examples/verified-commerce-fabric/scenarios.mjs when installed.`,
    capabilities: ["do-sqlite", "service-binding-rpc"],
    tags: ["fabric", "live", "workerd"],
    run: (ctx) => delegateFabricScenario(id, ctx),
  })),
]);

export const BUILTIN_SCENARIO_IDS = Object.freeze(BUILTIN_SCENARIO_DEFINITIONS.map((s) => s.id));

export function registerBuiltinScenarios(registerFn) {
  for (const def of BUILTIN_SCENARIO_DEFINITIONS) {
    registerFn(def.id, {
      title: def.title,
      description: def.description,
      capabilities: def.capabilities,
      tags: def.tags,
      run: def.run,
    });
  }
}
