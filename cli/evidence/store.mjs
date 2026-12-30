/**
 * Run-isolated, append-only verification evidence store for BloodWorker 2.0 Verified Fabric.
 *
 * Layout under `<rootDir>/.drippy/`:
 *   run-seq.json                    Monotonic sequence counter (atomic rename)
 *   current-decision.json           Pointer to highest-sequence decision (never clobbered by older runs)
 *   runs/<runId>/
 *     status.json                   PENDING -> PASS | FAIL | BLOCKED (atomic rename)
 *     evidence.json                 Immutable schemaVersion 1.0.0 evidence record
 *     logs.txt                      Secret-redacted verification logs
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { signEvidenceRecord } from "./signing.mjs";

export const EVIDENCE_SCHEMA_VERSION = "1.0.0";
export const EVIDENCE_LOCK_TIMEOUT = "EVIDENCE_LOCK_TIMEOUT";
export const GATE_IDS = Object.freeze(["G0", "G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8"]);
export const VALID_GATE_STATUSES = Object.freeze(new Set(["PASS", "FAIL", "BLOCKED", "SKIP", "NOT_APPLICABLE"]));
export const RUN_ID_PATTERN = /^run_\d{8}T\d{6}Z_\d{6}_[0-9a-f]{6}$/;

export class EvidenceLockTimeoutError extends Error {
  constructor(lockPath, timeoutMs) {
    super(`${EVIDENCE_LOCK_TIMEOUT}: timed out after ${timeoutMs}ms acquiring lock ${lockPath}`);
    this.name = "EvidenceLockTimeoutError";
    this.code = EVIDENCE_LOCK_TIMEOUT;
    this.lockPath = lockPath;
    this.timeoutMs = timeoutMs;
  }
}

const SAFE_CONFIG_KEY_ALLOWLIST = new Set([
  "auth_mode",
  "authmode",
  "auth_type",
  "authtype",
  "auth_required",
  "authrequired",
  "token_budget",
  "tokenbudget",
  "max_tokens",
  "maxtokens",
  "secret_refs",
  "secretrefs",
  "secret_names",
  "secretnames",
]);

const SECRET_KEY_SNAKE_RE =
  /(?:^|[_-])(?:secrets?|tokens?|passwords?|passwd|pwd|api[_-]?keys?|private[_-]?keys?|access[_-]?keys?|client[_-]?secrets?|signing[_-]?keys?|encryption[_-]?keys?|auth[_-]?headers?|bearer|credentials?|cookies?|session[_-]?ids?|jwt|dsn|connection[_-]?strings?|webhook[_-]?secrets?|rpc[_-]?secrets?|approval[_-]?secrets?|access[_-]?tokens?|refresh[_-]?tokens?|db[_-]?passwords?)(?:$|[_-])/i;

const SECRET_KEY_CAMEL_RE =
  /[a-z0-9](?:Secret|Secrets|Token|Tokens|Password|Passwords|ApiKey|ApiKeys|PrivateKey|PrivateKeys|AccessKey|AccessKeys|SigningKey|EncryptionKey|AuthHeader|ConnectionString|SessionId|Credential|Credentials)$/;

const INLINE_SECRET_PATTERNS = [
  /(Authorization\s*:\s*Bearer\s+)[^\s"'`]+/gi,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/g,
  /\b(sk-[A-Za-z0-9_-]{12,})\b/g,
  /\b(gh[pousr]_[A-Za-z0-9]{16,})\b/g,
  /\b(xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /("(?:token|tokens|secret|secrets|password|passwords|api_?key|api_?keys|accessToken|refreshToken|rpcSecret|approvalSecret|dbPassword|drippy_api_keys|bloodworker_api_keys)"\s*:\s*)"[^"]*"/gi,
  /((?:password|passwd|secret|secrets|token|tokens|api_?keys?|drippy_api_keys|bloodworker_api_keys|access_?token|refresh_?token|auth_?token|rpc_?secret|approval_?secret|db_?password)\s*[=:]\s*)(?!\[REDACTED)([^\s"'`,;{}]+)/gi,
  /\bdrpc1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,
];

function toPosixRel(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join("/");
}

export function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sha256File(absPath) {
  const buf = fs.readFileSync(absPath);
  return {
    sha256: sha256Hex(buf),
    bytes: buf.length,
  };
}

function writeTextAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpName = `${path.basename(filePath)}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  const fd = fs.openSync(tmpPath, "w");
  try {
    fs.writeFileSync(fd, text, "utf8");
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
}

function writeJsonAtomic(filePath, obj) {
  writeTextAtomic(filePath, `${JSON.stringify(obj, null, 2)}\n`);
}

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

export function isSecretKeyName(key) {
  if (typeof key !== "string" || !key.trim()) return false;
  const trimmed = key.trim();
  const normalized = trimmed.toLowerCase();
  if (SAFE_CONFIG_KEY_ALLOWLIST.has(normalized)) return false;
  return SECRET_KEY_SNAKE_RE.test(trimmed) || SECRET_KEY_CAMEL_RE.test(trimmed);
}

function scrubString(text, secretValues = []) {
  if (typeof text !== "string" || text.length === 0) return text;
  let out = text;
  for (const rawSecret of secretValues) {
    if (typeof rawSecret === "string" && rawSecret.length >= 4) {
      out = out.split(rawSecret).join("[REDACTED]");
    }
  }
  out = out.replace(INLINE_SECRET_PATTERNS[0], "$1[REDACTED]");
  out = out.replace(INLINE_SECRET_PATTERNS[1], "$1[REDACTED]");
  out = out.replace(INLINE_SECRET_PATTERNS[2], "[REDACTED]");
  out = out.replace(INLINE_SECRET_PATTERNS[3], "[REDACTED]");
  out = out.replace(INLINE_SECRET_PATTERNS[4], "[REDACTED]");
  out = out.replace(INLINE_SECRET_PATTERNS[5], "[REDACTED]");
  out = out.replace(INLINE_SECRET_PATTERNS[6], "[REDACTED_PRIVATE_KEY]");
  out = out.replace(INLINE_SECRET_PATTERNS[9], "[REDACTED_DRPC_TOKEN]");
  out = out.replace(INLINE_SECRET_PATTERNS[7], '$1"[REDACTED]"');
  out = out.replace(INLINE_SECRET_PATTERNS[8], "$1[REDACTED]");
  return out;
}

export function redactSecrets(value, secretValues = []) {
  const secrets = Array.isArray(secretValues)
    ? secretValues.filter((s) => typeof s === "string" && s.length >= 4)
    : [];

  function walk(node, seen) {
    if (node === null || node === undefined) return node;
    if (typeof node === "string") return scrubString(node, secrets);
    if (typeof node !== "object") return node;
    if (seen.has(node)) return "[Circular]";
    seen.add(node);

    if (Array.isArray(node)) {
      return node.map((item) => walk(item, seen));
    }

    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (isSecretKeyName(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = walk(v, seen);
      }
    }
    return out;
  }

  return walk(value, new WeakSet());
}

function canonicalizeValue(value, secretValues = []) {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return scrubString(value, secretValues);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeValue(item, secretValues));
  if (typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (isSecretKeyName(key)) continue;
      out[key] = canonicalizeValue(value[key], secretValues);
    }
    return out;
  }
  return String(value);
}

export function formatRunId(seq, date = new Date(), randHex = null) {
  const d = date instanceof Date ? date : new Date(date);
  const pad2 = (n) => String(n).padStart(2, "0");
  const stamp = [
    d.getUTCFullYear(),
    pad2(d.getUTCMonth() + 1),
    pad2(d.getUTCDate()),
    "T",
    pad2(d.getUTCHours()),
    pad2(d.getUTCMinutes()),
    pad2(d.getUTCSeconds()),
    "Z",
  ].join("");
  const seq6 = String(seq).padStart(6, "0");
  const rand6 =
    typeof randHex === "string" && /^[0-9a-f]{6}$/.test(randHex)
      ? randHex
      : crypto.randomBytes(3).toString("hex");
  return `run_${stamp}_${seq6}_${rand6}`;
}

function getDrippyDir(rootDir) {
  return path.join(path.resolve(rootDir), ".drippy");
}

function getRunsDir(rootDir) {
  return path.join(getDrippyDir(rootDir), "runs");
}

function getRunSeqPath(rootDir) {
  return path.join(getDrippyDir(rootDir), "run-seq.json");
}

function getRunSeqLockPath(rootDir) {
  return path.join(getDrippyDir(rootDir), "run-seq.lock");
}

function getCurrentDecisionPath(rootDir) {
  return path.join(getDrippyDir(rootDir), "current-decision.json");
}

function getCurrentDecisionLockPath(rootDir) {
  return path.join(getDrippyDir(rootDir), "current-decision.lock");
}

function sleepSync(ms) {
  if (ms <= 0) return;
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "EPERM") return true;
    if (err && err.code === "ESRCH") return false;
    return true;
  }
}

function tryReclaimStaleLock(lockPath, staleMs) {
  let statBefore;
  try {
    statBefore = fs.statSync(lockPath);
  } catch {
    return true; // already gone
  }

  let raw = "";
  try {
    raw = fs.readFileSync(lockPath, "utf8");
  } catch {
    return false;
  }

  let isStale = false;
  try {
    const parsed = JSON.parse(raw);
    const createdAtMs = typeof parsed?.createdAtMs === "number" ? parsed.createdAtMs : null;
    const pid = Number.isInteger(parsed?.pid) ? parsed.pid : null;
    if (createdAtMs !== null && Date.now() - createdAtMs > staleMs) {
      isStale = true;
    } else if (pid !== null && !isProcessAlive(pid)) {
      isStale = true;
    } else if (createdAtMs === null && pid === null && Date.now() - statBefore.mtimeMs > staleMs) {
      isStale = true;
    }
  } catch {
    // Empty or partially written lockfile: only reclaim if older than staleMs
    if (Date.now() - statBefore.mtimeMs > staleMs) {
      isStale = true;
    }
  }

  if (!isStale) return false;

  // Guard against ABA unlink race by verifying inode still matches before removing
  try {
    const statNow = fs.statSync(lockPath);
    if (statNow.ino !== statBefore.ino) {
      return false;
    }
    fs.unlinkSync(lockPath);
    return true;
  } catch (err) {
    if (err && err.code === "ENOENT") return true;
    return false;
  }
}

/**
 * Cross-process exclusive file lock using `O_CREAT | O_EXCL` (`fs.openSync(lockPath, "wx")`).
 * Writes `{ pid, createdAtMs }`, retries with jittered backoff (10..50ms), reclaims strictly
 * stale locks (dead PID via `ESRCH` or age > `staleMs`), and releases in `finally`.
 * Throws `EvidenceLockTimeoutError` (`code: "EVIDENCE_LOCK_TIMEOUT"`) on timeout.
 */
export function withFileLock(lockPath, fn, { timeoutMs = 5000, staleMs = 30000 } = {}) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const nonce = crypto.randomBytes(6).toString("hex");
  const payload = JSON.stringify({ pid: process.pid, createdAtMs: Date.now(), nonce });

  let acquired = false;
  while (!acquired) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeSync(fd, payload);
      fs.closeSync(fd);
      fd = null;
      acquired = true;
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // ignore
        }
        fd = null;
      }
      if (!err || err.code !== "EEXIST") {
        throw err;
      }
      if (tryReclaimStaleLock(lockPath, staleMs)) {
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new EvidenceLockTimeoutError(lockPath, timeoutMs);
      }
      const jitterMs = 10 + Math.floor(Math.random() * 41);
      sleepSync(Math.min(jitterMs, remaining));
    }
  }

  const release = () => {
    try {
      const existing = readJsonSafe(lockPath);
      if (existing && existing.nonce && existing.nonce !== nonce) {
        return;
      }
      fs.unlinkSync(lockPath);
    } catch (err) {
      if (!err || err.code !== "ENOENT") {
        // ignore release error to preserve caller error
      }
    }
  };

  let isAsync = false;
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      isAsync = true;
      return result.finally(release);
    }
    return result;
  } finally {
    if (!isAsync) {
      release();
    }
  }
}

export const withFileLockSync = withFileLock;

function assertValidRunId(runId) {
  if (typeof runId !== "string" || !runId || runId.includes("/") || runId.includes("\\") || runId.includes("..")) {
    throw new Error(`Invalid runId: ${String(runId)}`);
  }
}

function nextSequence(rootDir, lockOpts = {}) {
  return withFileLock(
    getRunSeqLockPath(rootDir),
    () => {
      const seqPath = getRunSeqPath(rootDir);
      const existing = readJsonSafe(seqPath);
      const prevSeq = existing && Number.isInteger(existing.seq) && existing.seq >= 0 ? existing.seq : 0;
      const seq = prevSeq + 1;
      writeJsonAtomic(seqPath, {
        schemaVersion: EVIDENCE_SCHEMA_VERSION,
        seq,
        updatedAt: new Date().toISOString(),
      });
      return seq;
    },
    lockOpts
  );
}

function updateCurrentDecisionIfMonotonic(rootDir, nextDecision, opts = {}) {
  return withFileLock(
    getCurrentDecisionLockPath(rootDir),
    () => {
      const currentPath = getCurrentDecisionPath(rootDir);
      const existing = readJsonSafe(currentPath);
      const existingSeq =
        existing && typeof existing.sequence === "number" && Number.isFinite(existing.sequence)
          ? existing.sequence
          : -1;
      if (nextDecision.sequence < existingSeq) {
        return { updated: false, current: existing };
      }
      const signedDecision = signEvidenceRecord(nextDecision, {
        rootDir,
        trustDir: opts.trustDir ?? null,
      });
      writeJsonAtomic(currentPath, signedDecision);
      return { updated: true, current: signedDecision };
    },
    opts.lockOpts
  );
}

/**
 * Starts a new run-isolated verification run.
 * Immediately marks `.drippy/current-decision.json` as `PENDING` (when sequence is monotonic)
 * so an interrupted run can never leave an older green decision active.
 */
export function beginVerificationRun(rootDir, meta = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const trustDir = meta && typeof meta.trustDir === "string" ? meta.trustDir : null;
  const seq = nextSequence(resolvedRoot);
  const startedAt = new Date().toISOString();

  let runId = formatRunId(seq, new Date(startedAt));
  let runDir = path.join(getRunsDir(resolvedRoot), runId);
  while (fs.existsSync(runDir)) {
    runId = formatRunId(seq, new Date(startedAt));
    runDir = path.join(getRunsDir(resolvedRoot), runId);
  }
  fs.mkdirSync(runDir, { recursive: true });

  const safeMeta = redactSecrets(meta);
  const statusRecord = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    runId,
    sequence: seq,
    status: "PENDING",
    startedAt,
    updatedAt: startedAt,
    targetHash: null,
    localCandidate: false,
    stagingEligible: false,
    productionEligible: false,
    meta: safeMeta,
  };
  writeJsonAtomic(path.join(runDir, "status.json"), statusRecord);

  const pendingDecision = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    status: "PENDING",
    runId,
    sequence: seq,
    targetHash: null,
    localCandidate: false,
    stagingEligible: false,
    productionEligible: false,
    updatedAt: startedAt,
  };
  updateCurrentDecisionIfMonotonic(resolvedRoot, pendingDecision, { trustDir });

  return {
    rootDir: resolvedRoot,
    runId,
    sequence: seq,
    runDir,
    startedAt,
  };
}

function parseDesignLockStatus(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) return "invalid";
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed.status === "string" && parsed.status.trim()) {
        return parsed.status.trim().toLowerCase();
      }
      if (typeof parsed.state === "string" && parsed.state.trim()) {
        return parsed.state.trim().toLowerCase();
      }
    } catch {
      // fall through to line-based parser
    }
  }
  const m = /^\s*(?:status|state)\s*[:=]\s*["']?([a-zA-Z0-9_-]+)["']?/m.exec(trimmed);
  if (m) return m[1].toLowerCase();
  return "unknown";
}

function walkFiles(baseDir, filterFn, ignoreDirs = new Set(["node_modules", ".git"])) {
  const results = [];
  if (!fs.existsSync(baseDir)) return results;
  function visit(dir) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (ignoreDirs.has(entry.name)) continue;
        visit(full);
      } else if (entry.isFile()) {
        if (filterFn(full, entry.name)) {
          results.push(full);
        }
      }
    }
  }
  visit(baseDir);
  return results;
}

function resolveCandidateFileList(rootDir, supplied = []) {
  const out = [];
  const seen = new Set();
  for (const item of supplied || []) {
    if (typeof item !== "string" || !item.trim()) continue;
    const abs = path.isAbsolute(item) ? path.resolve(item) : path.resolve(rootDir, item);
    if (seen.has(abs)) continue;
    if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      seen.add(abs);
      out.push(abs);
    }
  }
  return out;
}

function addExistingFiles(targetSet, candidates) {
  for (const abs of candidates) {
    if (abs && fs.existsSync(abs) && fs.statSync(abs).isFile()) {
      targetSet.add(path.resolve(abs));
    }
  }
}

function normalizeConfigAndSecrets(buildOutputs = {}) {
  const secretValues = [];
  const secretRefMap = new Map();
  const configVars = {};

  const addSecretRef = (name, version = null) => {
    if (typeof name !== "string" || !name.trim()) return;
    const trimmed = name.trim();
    const existing = secretRefMap.get(trimmed);
    if (!existing || (version != null && existing.version == null)) {
      secretRefMap.set(trimmed, {
        name: trimmed,
        version: version == null ? null : String(version),
      });
    }
  };

  // Explicit secret references (names/versions only)
  const rawSecretRefs = buildOutputs.secretRefs ?? buildOutputs.secrets ?? [];
  if (Array.isArray(rawSecretRefs)) {
    for (const entry of rawSecretRefs) {
      if (typeof entry === "string") {
        addSecretRef(entry, null);
      } else if (entry && typeof entry === "object") {
        if (typeof entry.value === "string" && entry.value.length >= 4) {
          secretValues.push(entry.value);
        }
        addSecretRef(entry.name || entry.key || entry.id, entry.version ?? entry.revision ?? null);
      }
    }
  } else if (rawSecretRefs && typeof rawSecretRefs === "object") {
    for (const [k, v] of Object.entries(rawSecretRefs)) {
      if (typeof v === "string") {
        // Never treat raw string values as versions if passed in a secrets map; record name only!
        if (v.length >= 4) secretValues.push(v);
        addSecretRef(k, null);
      } else if (v && typeof v === "object") {
        if (typeof v.value === "string" && v.value.length >= 4) secretValues.push(v.value);
        addSecretRef(k, v.version ?? v.revision ?? null);
      } else {
        addSecretRef(k, null);
      }
    }
  }

  // Non-secret config vars + env (defensively strip any secret-named keys)
  const rawConfigSources = [buildOutputs.configVars, buildOutputs.vars, buildOutputs.env];
  for (const src of rawConfigSources) {
    if (!src || typeof src !== "object" || Array.isArray(src)) continue;
    for (const [k, v] of Object.entries(src)) {
      if (isSecretKeyName(k)) {
        if (typeof v === "string" && v.length >= 4) secretValues.push(v);
        addSecretRef(k, null);
        continue;
      }
      if (v === undefined) continue;
      if (v === null || typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
        configVars[k] = typeof v === "string" ? scrubString(v, secretValues) : v;
      } else {
        configVars[k] = canonicalizeValue(v, secretValues);
      }
    }
  }

  const sortedConfigVars = {};
  for (const k of Object.keys(configVars).sort()) {
    sortedConfigVars[k] =
      typeof configVars[k] === "string" ? scrubString(configVars[k], secretValues) : configVars[k];
  }

  const sortedSecretRefs = [...secretRefMap.values()].sort((a, b) => a.name.localeCompare(b.name));

  return {
    configVars: sortedConfigVars,
    secretRefs: sortedSecretRefs,
  };
}

function collectDesignRefTargets(rootDir, bloodFilePaths) {
  const refs = [];
  const resolvedRoot = path.resolve(rootDir);
  const refRe = /@drippy\.design_ref\b[^\n]*?\bpath\s*=\s*["']([^"']+)["']/g;
  for (const bloodFile of bloodFilePaths) {
    let text;
    try {
      text = fs.readFileSync(bloodFile, "utf8");
    } catch {
      continue;
    }
    const baseDir = path.dirname(bloodFile);
    let m;
    while ((m = refRe.exec(text)) !== null) {
      const rawPath = m[1].trim();
      if (!rawPath || path.isAbsolute(rawPath)) continue;
      const absTarget = path.resolve(baseDir, rawPath);
      if (absTarget !== resolvedRoot && !absTarget.startsWith(resolvedRoot + path.sep)) continue;
      if (fs.existsSync(absTarget) && fs.statSync(absTarget).isFile()) {
        refs.push(absTarget);
      }
    }
  }
  return refs;
}

/**
 * Computes a deterministic SHA-256 inventory over all candidate inputs and build outputs.
 * Secret values are strictly excluded and never hashed or stored.
 */
export function computeCandidateInventory(rootDir, buildOutputs = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const servicesDir = path.join(resolvedRoot, "services");
  const hasServicesDir = fs.existsSync(servicesDir) && fs.statSync(servicesDir).isDirectory();

  // 1. .blood source files (root, services/*, src/**/*.blood, supplied)
  const bloodSet = new Set();
  addExistingFiles(bloodSet, [
    path.join(resolvedRoot, "service.blood"),
    path.join(resolvedRoot, "fabric.blood"),
  ]);
  addExistingFiles(
    bloodSet,
    walkFiles(path.join(resolvedRoot, "src"), (_full, name) => name.endsWith(".blood"))
  );
  if (hasServicesDir) {
    for (const entry of fs.readdirSync(servicesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const svcDir = path.join(servicesDir, entry.name);
        addExistingFiles(bloodSet, [path.join(svcDir, "service.blood")]);
        addExistingFiles(
          bloodSet,
          walkFiles(path.join(svcDir, "src"), (_full, name) => name.endsWith(".blood"))
        );
      }
    }
  }
  addExistingFiles(bloodSet, resolveCandidateFileList(resolvedRoot, buildOutputs.sourceFiles));

  // 2. .bloodworker/design.lock
  const designLockAbs = path.join(resolvedRoot, ".bloodworker", "design.lock");
  let designLockPath = null;
  let designLockDigest = null;
  let designLockStatus = "missing";
  let designLockBytes = null;
  if (fs.existsSync(designLockAbs) && fs.statSync(designLockAbs).isFile()) {
    const raw = fs.readFileSync(designLockAbs);
    designLockPath = ".bloodworker/design.lock";
    designLockDigest = sha256Hex(raw);
    designLockBytes = raw.length;
    designLockStatus = parseDesignLockStatus(raw.toString("utf8"));
  }

  // 2b. @drippy.design_ref target files
  const designRefSet = new Set();
  addExistingFiles(designRefSet, collectDesignRefTargets(resolvedRoot, bloodSet));

  // 3. Scenario / test files (root scenarios.mjs, fabric.e2e.mjs, services/*/scenarios.mjs, supplied)
  const scenarioSet = new Set(
    resolveCandidateFileList(resolvedRoot, [
      ...(buildOutputs.scenarioFiles || []),
      ...(buildOutputs.testFiles || []),
    ])
  );
  addExistingFiles(scenarioSet, [
    path.join(resolvedRoot, "scenarios.mjs"),
    path.join(resolvedRoot, "fabric.e2e.mjs"),
  ]);
  if (hasServicesDir) {
    for (const entry of fs.readdirSync(servicesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        addExistingFiles(scenarioSet, [path.join(servicesDir, entry.name, "scenarios.mjs")]);
      }
    }
  }

  // 4. Dependency locks
  const depLockSet = new Set();
  addExistingFiles(depLockSet, [
    path.join(resolvedRoot, "package-lock.json"),
    path.join(resolvedRoot, "package.lock"),
  ]);
  if (hasServicesDir) {
    for (const entry of fs.readdirSync(servicesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        addExistingFiles(depLockSet, [
          path.join(servicesDir, entry.name, "package-lock.json"),
          path.join(servicesDir, entry.name, "package.lock"),
        ]);
      }
    }
  }
  addExistingFiles(depLockSet, resolveCandidateFileList(resolvedRoot, buildOutputs.lockFiles));

  // 5. Ordered SQL migrations
  const migrationSet = new Set();
  addExistingFiles(
    migrationSet,
    walkFiles(path.join(resolvedRoot, "migrations"), (_full, name) => name.endsWith(".sql"))
  );
  if (hasServicesDir) {
    for (const entry of fs.readdirSync(servicesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        addExistingFiles(
          migrationSet,
          walkFiles(
            path.join(servicesDir, entry.name, "migrations"),
            (_full, name) => name.endsWith(".sql")
          )
        );
      }
    }
  }
  addExistingFiles(migrationSet, resolveCandidateFileList(resolvedRoot, buildOutputs.migrations));

  // 6. Compiled Worker JS bundles
  const workerBundleSet = new Set();
  addExistingFiles(
    workerBundleSet,
    resolveCandidateFileList(resolvedRoot, buildOutputs.workerBundles)
  );
  for (const distDir of [path.join(resolvedRoot, "dist"), path.join(resolvedRoot, "worker", "dist")]) {
    addExistingFiles(
      workerBundleSet,
      walkFiles(distDir, (_full, name) => name.endsWith(".js") || name.endsWith(".mjs"))
    );
  }

  // 7. Compiled .wasm files
  const wasmSet = new Set();
  addExistingFiles(wasmSet, resolveCandidateFileList(resolvedRoot, buildOutputs.wasmFiles));
  addExistingFiles(
    wasmSet,
    walkFiles(
      resolvedRoot,
      (full, name) => {
        if (!name.endsWith(".wasm")) return false;
        const rel = toPosixRel(resolvedRoot, full);
        return !rel.startsWith(".drippy/runs/");
      },
      new Set(["node_modules", ".git"])
    )
  );

  // 8. Contracts (openapi.json, llms.txt, mcp-manifest.json)
  const contractSet = new Set();
  const contractNames = ["openapi.json", "llms.txt", "mcp-manifest.json"];
  addExistingFiles(
    contractSet,
    contractNames.map((n) => path.join(resolvedRoot, "contracts", n))
  );
  if (hasServicesDir) {
    for (const entry of fs.readdirSync(servicesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        addExistingFiles(
          contractSet,
          contractNames.map((n) => path.join(servicesDir, entry.name, "contracts", n))
        );
      }
    }
  }
  addExistingFiles(contractSet, resolveCandidateFileList(resolvedRoot, buildOutputs.contracts));

  // 9. User extension files (ext/**/*.{ts,mjs,js} and services/*/ext/*)
  const extensionSet = new Set();
  addExistingFiles(
    extensionSet,
    walkFiles(
      path.join(resolvedRoot, "ext"),
      (_full, name) => name.endsWith(".ts") || name.endsWith(".mjs") || name.endsWith(".js")
    )
  );
  if (hasServicesDir) {
    for (const entry of fs.readdirSync(servicesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        addExistingFiles(
          extensionSet,
          walkFiles(path.join(servicesDir, entry.name, "ext"), () => true)
        );
      }
    }
  }

  // 10. Generated .drippy build outputs (root and services/*/.drippy), excluding runs/ and .mesh-bundle/
  const generatedSet = new Set();
  const isGeneratedArtifact = (full, name) => {
    const rel = toPosixRel(resolvedRoot, full);
    if (rel.startsWith(".drippy/runs/") || rel.includes("/.drippy/runs/") || rel.includes("/.mesh-bundle/")) {
      return false;
    }
    if (name === "worker.ts" || name === "env.generated.d.ts") return true;
    if (/^cloudflare\.config(?:\.[^/]+)?\.ts$/i.test(name)) return true;
    if (/^wrangler(?:\.[^/]+)?\.jsonc$/i.test(name)) return true;
    if (rel.includes("/contracts/")) return true;
    if (rel.includes("/runtime/") && name.endsWith(".ts")) return true;
    if (rel.includes("/migrations/") && name.endsWith(".sql")) return true;
    return false;
  };
  const genSkipDirs = new Set(["node_modules", ".git", "runs", ".mesh-bundle"]);
  addExistingFiles(
    generatedSet,
    walkFiles(path.join(resolvedRoot, ".drippy"), isGeneratedArtifact, genSkipDirs)
  );
  if (hasServicesDir) {
    for (const entry of fs.readdirSync(servicesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        addExistingFiles(
          generatedSet,
          walkFiles(path.join(servicesDir, entry.name, ".drippy"), isGeneratedArtifact, genSkipDirs)
        );
      }
    }
  }

  // 11. Explicit buildOutputs.artifacts
  const explicitArtifactSet = new Set(
    resolveCandidateFileList(resolvedRoot, buildOutputs.artifacts)
  );

  // Hash all discovered artifacts deterministically
  const artifactMap = new Map();
  const hashCategory = (absSet) => {
    const entries = [];
    const sorted = [...absSet]
      .map((abs) => ({ abs, rel: toPosixRel(resolvedRoot, abs) }))
      .sort((a, b) => a.rel.localeCompare(b.rel));
    for (const { abs, rel } of sorted) {
      const info = sha256File(abs);
      artifactMap.set(rel, info);
      entries.push({ path: rel, sha256: info.sha256, bytes: info.bytes });
    }
    return entries;
  };

  const categories = {
    bloodSources: hashCategory(bloodSet),
    designLock: designLockPath
      ? [{ path: designLockPath, sha256: designLockDigest, bytes: designLockBytes }]
      : [],
    designRefs: hashCategory(designRefSet),
    scenarioFiles: hashCategory(scenarioSet),
    dependencyLocks: hashCategory(depLockSet),
    migrations: hashCategory(migrationSet),
    workerBundles: hashCategory(workerBundleSet),
    wasmFiles: hashCategory(wasmSet),
    contracts: hashCategory(contractSet),
    extensions: hashCategory(extensionSet),
    generatedArtifacts: hashCategory(generatedSet),
    explicitArtifacts: hashCategory(explicitArtifactSet),
  };

  if (designLockPath) {
    artifactMap.set(designLockPath, { sha256: designLockDigest, bytes: designLockBytes });
  }

  const artifacts = {};
  for (const rel of [...artifactMap.keys()].sort()) {
    artifacts[rel] = artifactMap.get(rel);
  }

  const rawTopology = buildOutputs.fabricTopology ?? buildOutputs.topology ?? null;
  const fabricTopology = rawTopology ? canonicalizeValue(rawTopology) : null;
  const { configVars, secretRefs } = normalizeConfigAndSecrets(buildOutputs);

  const canonicalDigestPayload = {
    artifacts,
    designLockDigest,
    designLockStatus,
    fabricTopology,
    configVars,
    secretRefs,
  };
  const candidateDigest = sha256Hex(JSON.stringify(canonicalDigestPayload));

  return {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    candidateDigest,
    designLockPath,
    designLockDigest,
    designLockStatus,
    fabricTopology,
    configVars,
    secretRefs,
    artifacts,
    categories,
  };
}

function normalizeGateEntry(raw) {
  if (typeof raw === "string") {
    return { status: raw.toUpperCase(), reviewed: true };
  }
  if (raw && typeof raw === "object") {
    return {
      ...raw,
      status: typeof raw.status === "string" ? raw.status.toUpperCase() : "MISSING",
      reviewed: raw.reviewed !== false,
    };
  }
  return { status: "MISSING", reviewed: false };
}

/**
 * Evaluates G0-G8 verification gates, obligation coverage, and design.lock eligibility.
 *
 * Exit codes:
 *   0 = pass
 *   1 = demonstrated failure (FAIL)
 *   2 = blocked / incomplete (BLOCKED or missing/stale)
 */
export function evaluateGates({
  gateResults = {},
  obligations = [],
  expectedObligationIds = [],
  lockStatus = "missing",
  draftAllowed = false,
} = {}) {
  const normalizedGates = {};
  const failReasons = [];
  const blockReasons = [];
  const warnings = [];

  for (const gateId of GATE_IDS) {
    const raw = gateResults?.[gateId];
    if (raw === undefined || raw === null) {
      normalizedGates[gateId] = { status: "MISSING", reviewed: false };
      continue;
    }
    const entry = normalizeGateEntry(raw);
    normalizedGates[gateId] = entry;
    if (!VALID_GATE_STATUSES.has(entry.status)) {
      failReasons.push(`INVALID_GATE_STATUS:${gateId}:${entry.status}`);
    }
  }

  // Validate obligations first so G5 NOT_APPLICABLE knows expected obligation count
  const expectedList = Array.isArray(expectedObligationIds)
    ? [...expectedObligationIds]
    : [...(expectedObligationIds || [])];
  const expectedSet = new Set();
  for (const id of expectedList) {
    if (typeof id !== "string" || !id.trim()) {
      failReasons.push("INVALID_EXPECTED_OBLIGATION_ID");
      continue;
    }
    if (expectedSet.has(id)) {
      failReasons.push(`DUPLICATE_EXPECTED_OBLIGATION:${id}`);
    }
    expectedSet.add(id);
  }

  // Evaluate G0-G6 (local candidate gates)
  let g0ToG6AllPass = true;
  for (const gateId of ["G0", "G1", "G2", "G3", "G4", "G5", "G6"]) {
    const entry = normalizedGates[gateId];
    const st = entry.status;
    if (st === "PASS") continue;
    if (gateId === "G4" && st === "NOT_APPLICABLE" && entry.reviewed) {
      continue;
    }
    if (gateId === "G5" && st === "NOT_APPLICABLE" && entry.reviewed && expectedSet.size === 0) {
      continue;
    }
    g0ToG6AllPass = false;
    if (st === "FAIL") {
      failReasons.push(`GATE_FAILED:${gateId}`);
    } else if (st === "BLOCKED") {
      blockReasons.push(`GATE_BLOCKED:${gateId}`);
    } else if (st === "MISSING" || st === "SKIP" || st === "NOT_APPLICABLE") {
      blockReasons.push(`GATE_INCOMPLETE:${gateId}:${st}`);
    }
  }

  const observedList = Array.isArray(obligations) ? obligations : [];
  const observedSet = new Set();
  const duplicateObligationIds = [];
  const missingDigestIds = [];
  const failedObligationIds = [];
  const unverifiedObligationIds = [];

  for (const ob of observedList) {
    const id = typeof ob === "string" ? ob : ob?.id;
    if (typeof id !== "string" || !id.trim()) {
      failReasons.push("INVALID_OBLIGATION_ENTRY");
      continue;
    }
    if (observedSet.has(id)) {
      duplicateObligationIds.push(id);
      failReasons.push(`DUPLICATE_OBLIGATION:${id}`);
    }
    observedSet.add(id);

    const obStatus = typeof ob === "object" && typeof ob.status === "string" ? ob.status.toUpperCase() : "PASS";
    if (obStatus === "FAIL") {
      failedObligationIds.push(id);
      failReasons.push(`OBLIGATION_FAILED:${id}`);
    } else if (obStatus !== "PASS" && obStatus !== "VERIFIED") {
      unverifiedObligationIds.push(id);
      blockReasons.push(`OBLIGATION_UNVERIFIED:${id}:${obStatus}`);
    }

    const digest = typeof ob === "object" ? ob.digest : null;
    if (typeof digest !== "string" || digest.trim().length === 0) {
      missingDigestIds.push(id);
      failReasons.push(`MISSING_OBLIGATION_DIGEST:${id}`);
    }
  }

  const missingObligationIds = [];
  for (const id of expectedSet) {
    if (!observedSet.has(id)) {
      missingObligationIds.push(id);
      blockReasons.push(`MISSING_OBLIGATION:${id}`);
    }
  }

  const unexpectedObligationIds = [];
  if (expectedSet.size > 0) {
    for (const id of observedSet) {
      if (!expectedSet.has(id)) {
        unexpectedObligationIds.push(id);
        failReasons.push(`UNEXPECTED_OBLIGATION:${id}`);
      }
    }
  }

  const obligationsValid =
    duplicateObligationIds.length === 0 &&
    missingObligationIds.length === 0 &&
    unexpectedObligationIds.length === 0 &&
    missingDigestIds.length === 0 &&
    failedObligationIds.length === 0 &&
    unverifiedObligationIds.length === 0;

  // Design lock evaluation
  const normalizedLockStatus = typeof lockStatus === "string" ? lockStatus.trim().toLowerCase() : "missing";
  const lockApproved = normalizedLockStatus === "approved";
  const isDraftLock = normalizedLockStatus === "draft";

  if (isDraftLock) {
    if (draftAllowed) {
      warnings.push("DESIGN_LOCK_DRAFT: draft lock allowed for development run only; release blocked");
    } else {
      blockReasons.push("DESIGN_LOCK_DRAFT: design.lock status is draft (must be approved for release)");
    }
  } else if (!lockApproved) {
    blockReasons.push(`DESIGN_LOCK_NOT_APPROVED:${normalizedLockStatus}`);
  }

  const localCandidate = g0ToG6AllPass && obligationsValid && lockApproved && failReasons.length === 0;
  const g7Status = normalizedGates.G7.status;
  const g8Status = normalizedGates.G8.status;
  const stagingEligible = localCandidate && g7Status === "PASS";
  const productionEligible = stagingEligible && g8Status === "PASS";

  let status;
  let releaseDecision;
  let exitCode;

  if (failReasons.length > 0) {
    status = "FAIL";
    releaseDecision = "FAIL";
    exitCode = 1;
  } else if (blockReasons.length > 0) {
    status = "BLOCKED";
    releaseDecision = "BLOCKED";
    exitCode = 2;
  } else if (isDraftLock && draftAllowed) {
    status = "PASS";
    releaseDecision = "BLOCKED";
    exitCode = 0;
  } else if (localCandidate) {
    status = "PASS";
    releaseDecision = "PASS";
    exitCode = 0;
  } else {
    status = "BLOCKED";
    releaseDecision = "BLOCKED";
    exitCode = 2;
  }

  return {
    status,
    releaseDecision,
    exitCode,
    localCandidate,
    stagingEligible,
    productionEligible,
    lockStatus: normalizedLockStatus,
    gates: normalizedGates,
    obligationsSummary: {
      expectedIds: [...expectedSet].sort(),
      observedIds: [...observedSet].sort(),
      missingIds: missingObligationIds.sort(),
      unexpectedIds: unexpectedObligationIds.sort(),
      duplicateIds: [...new Set(duplicateObligationIds)].sort(),
      missingDigestIds: missingDigestIds.sort(),
      failedIds: failedObligationIds.sort(),
      unverifiedIds: unverifiedObligationIds.sort(),
      valid: obligationsValid,
    },
    reasons: [...failReasons, ...blockReasons],
    failReasons,
    blockReasons,
    warnings,
  };
}

function writeRedactedLogs(runDir, logs, redactValues = []) {
  const logFiles = [];
  if (!logs) return logFiles;
  if (typeof logs === "string") {
    writeTextAtomic(path.join(runDir, "logs.txt"), scrubString(logs, redactValues));
    logFiles.push("logs.txt");
  } else if (Array.isArray(logs)) {
    const joined = logs.map((line) => scrubString(String(line), redactValues)).join("\n");
    writeTextAtomic(path.join(runDir, "logs.txt"), `${joined}\n`);
    logFiles.push("logs.txt");
  } else if (typeof logs === "object") {
    const logsDir = path.join(runDir, "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    for (const [name, content] of Object.entries(logs).sort(([a], [b]) => a.localeCompare(b))) {
      const safeName = name.replace(/[^a-zA-Z0-9._-]/g, "_");
      const fileName = safeName.endsWith(".log") || safeName.endsWith(".txt") ? safeName : `${safeName}.log`;
      writeTextAtomic(path.join(logsDir, fileName), scrubString(String(content ?? ""), redactValues));
      logFiles.push(`logs/${fileName}`);
    }
  }
  return logFiles;
}

function collectSecretValues(node, out = [], seen = new WeakSet()) {
  if (!node || typeof node !== "object") return out;
  if (seen.has(node)) return out;
  seen.add(node);
  if (Array.isArray(node)) {
    for (const item of node) collectSecretValues(item, out, seen);
    return out;
  }
  for (const [k, v] of Object.entries(node)) {
    if (isSecretKeyName(k)) {
      if (typeof v === "string" && v.length >= 4) out.push(v);
      else if (v && typeof v === "object" && typeof v.value === "string" && v.value.length >= 4) {
        out.push(v.value);
      }
    } else if (v && typeof v === "object") {
      collectSecretValues(v, out, seen);
    }
  }
  return out;
}

/**
 * Finalizes a verification run by writing immutable `evidence.json`, redacted logs,
 * final `status.json`, and monotonically updating `.drippy/current-decision.json`.
 */
export function finalizeVerificationRun(runCtx, payload = {}) {
  if (!runCtx || !runCtx.rootDir || !runCtx.runId || !runCtx.runDir) {
    throw new Error("finalizeVerificationRun requires a valid runCtx from beginVerificationRun");
  }

  const evidencePath = path.join(runCtx.runDir, "evidence.json");
  if (fs.existsSync(evidencePath)) {
    throw new Error(`Evidence for run ${runCtx.runId} is immutable and already finalized`);
  }

  const finishedAt = new Date().toISOString();
  const explicitRedact = Array.isArray(payload.redactValues) ? payload.redactValues : [];
  const harvestedSecrets = collectSecretValues({
    env: payload.env,
    configVars: payload.configVars,
    secrets: payload.secrets,
    meta: payload.meta,
  });
  const redactValues = [...new Set([...explicitRedact, ...harvestedSecrets])];
  const inventory = payload.inventory || null;
  const evaluation =
    payload.gateEvaluation ||
    evaluateGates({
      gateResults: payload.gateResults || payload.gates || {},
      obligations: payload.obligations || [],
      expectedObligationIds: payload.expectedObligationIds || [],
      lockStatus: payload.lockStatus ?? inventory?.designLockStatus ?? "missing",
      draftAllowed: Boolean(payload.draftAllowed),
    });

  const targetHash = payload.targetHash ?? inventory?.candidateDigest ?? null;
  const logFiles = writeRedactedLogs(runCtx.runDir, payload.logs, redactValues);

  const rawEvidence = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    runId: runCtx.runId,
    sequence: runCtx.sequence,
    startedAt: runCtx.startedAt,
    finishedAt,
    status: evaluation.status,
    releaseDecision: evaluation.releaseDecision,
    exitCode: evaluation.exitCode,
    localCandidate: evaluation.localCandidate,
    stagingEligible: evaluation.stagingEligible,
    productionEligible: evaluation.productionEligible,
    targetHash,
    candidateDigest: inventory?.candidateDigest ?? targetHash,
    toolchainDigest: payload.toolchainDigest ?? null,
    inventory,
    gates: evaluation.gates,
    obligations: Array.isArray(payload.obligations) ? [...payload.obligations] : [],
    expectedObligationIds: [...evaluation.obligationsSummary.expectedIds],
    obligationsSummary: evaluation.obligationsSummary,
    edges: Array.isArray(payload.edges) ? payload.edges : [],
    peers: Array.isArray(payload.peers) ? payload.peers : [],
    capabilities: payload.capabilities ?? null,
    reasons: evaluation.reasons,
    warnings: evaluation.warnings,
    logFiles,
    meta: payload.meta || {},
  };

  const sanitizedEvidence = redactSecrets(rawEvidence, redactValues);
  const signedEvidence = signEvidenceRecord(sanitizedEvidence, {
    rootDir: runCtx.rootDir,
    trustDir: payload.trustDir ?? null,
  });
  writeJsonAtomic(evidencePath, signedEvidence);

  const finalStatusRecord = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    runId: runCtx.runId,
    sequence: runCtx.sequence,
    status: signedEvidence.status,
    releaseDecision: signedEvidence.releaseDecision,
    exitCode: signedEvidence.exitCode,
    startedAt: runCtx.startedAt,
    finishedAt,
    updatedAt: finishedAt,
    targetHash: signedEvidence.targetHash,
    candidateDigest: signedEvidence.candidateDigest,
    localCandidate: signedEvidence.localCandidate,
    stagingEligible: signedEvidence.stagingEligible,
    productionEligible: signedEvidence.productionEligible,
  };
  writeJsonAtomic(path.join(runCtx.runDir, "status.json"), finalStatusRecord);

  const decisionRecord = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    status: signedEvidence.status,
    releaseDecision: signedEvidence.releaseDecision,
    exitCode: signedEvidence.exitCode,
    runId: runCtx.runId,
    sequence: runCtx.sequence,
    targetHash: signedEvidence.targetHash,
    candidateDigest: signedEvidence.candidateDigest,
    localCandidate: signedEvidence.localCandidate,
    stagingEligible: signedEvidence.stagingEligible,
    productionEligible: signedEvidence.productionEligible,
    updatedAt: finishedAt,
  };
  const { updated, current } = updateCurrentDecisionIfMonotonic(runCtx.rootDir, decisionRecord, {
    trustDir: payload.trustDir ?? null,
  });

  return {
    evidence: signedEvidence,
    evidencePath,
    updatedCurrent: updated,
    currentDecision: current,
  };
}

/**
 * Safely records FAIL or BLOCKED on exception/timeout/interruption so a previous
 * green decision can never remain current.
 */
export function failVerificationRun(runCtx, error, status = "FAIL", opts = {}) {
  if (!runCtx || !runCtx.rootDir || !runCtx.runId || !runCtx.runDir) {
    throw new Error("failVerificationRun requires a valid runCtx");
  }
  const normalizedStatus = status === "BLOCKED" ? "BLOCKED" : "FAIL";
  const exitCode = normalizedStatus === "BLOCKED" ? 2 : 1;
  const finishedAt = new Date().toISOString();
  const redactValues = Array.isArray(opts.redactValues) ? opts.redactValues : [];

  const errObj =
    error instanceof Error
      ? {
          name: error.name || "Error",
          message: scrubString(error.message || String(error), redactValues),
        }
      : {
          name: "Error",
          message: scrubString(String(error ?? "Verification run failed"), redactValues),
        };

  const logFiles = writeRedactedLogs(runCtx.runDir, opts.logs, redactValues);
  const evidencePath = path.join(runCtx.runDir, "evidence.json");

  const failureEvidence = redactSecrets(
    {
      schemaVersion: EVIDENCE_SCHEMA_VERSION,
      runId: runCtx.runId,
      sequence: runCtx.sequence,
      startedAt: runCtx.startedAt,
      finishedAt,
      status: normalizedStatus,
      releaseDecision: normalizedStatus,
      exitCode,
      localCandidate: false,
      stagingEligible: false,
      productionEligible: false,
      targetHash: opts.targetHash ?? opts.inventory?.candidateDigest ?? null,
      candidateDigest: opts.inventory?.candidateDigest ?? opts.targetHash ?? null,
      toolchainDigest: opts.toolchainDigest ?? null,
      inventory: opts.inventory ?? null,
      gates: opts.gates ?? {},
      obligations: [],
      expectedObligationIds: [],
      edges: [],
      peers: [],
      capabilities: null,
      reasons: [`RUN_EXCEPTION:${errObj.message}`],
      warnings: [],
      error: errObj,
      logFiles,
    },
    redactValues
  );

  const signedFailureEvidence = signEvidenceRecord(failureEvidence, {
    rootDir: runCtx.rootDir,
    trustDir: opts.trustDir ?? null,
  });

  if (!fs.existsSync(evidencePath)) {
    writeJsonAtomic(evidencePath, signedFailureEvidence);
  }

  const statusRecord = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    runId: runCtx.runId,
    sequence: runCtx.sequence,
    status: normalizedStatus,
    releaseDecision: normalizedStatus,
    exitCode,
    startedAt: runCtx.startedAt,
    finishedAt,
    updatedAt: finishedAt,
    targetHash: signedFailureEvidence.targetHash,
    candidateDigest: signedFailureEvidence.candidateDigest,
    localCandidate: false,
    stagingEligible: false,
    productionEligible: false,
    error: errObj,
  };
  writeJsonAtomic(path.join(runCtx.runDir, "status.json"), statusRecord);

  const decisionRecord = {
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    status: normalizedStatus,
    releaseDecision: normalizedStatus,
    exitCode,
    runId: runCtx.runId,
    sequence: runCtx.sequence,
    targetHash: signedFailureEvidence.targetHash,
    candidateDigest: signedFailureEvidence.candidateDigest,
    localCandidate: false,
    stagingEligible: false,
    productionEligible: false,
    error: errObj,
    updatedAt: finishedAt,
  };
  const { updated, current } = updateCurrentDecisionIfMonotonic(runCtx.rootDir, decisionRecord, {
    trustDir: opts.trustDir ?? null,
  });

  return {
    evidence: signedFailureEvidence,
    evidencePath,
    updatedCurrent: updated,
    currentDecision: current,
  };
}

export function loadRunStatus(rootDir, runId) {
  assertValidRunId(runId);
  return readJsonSafe(path.join(getRunsDir(rootDir), runId, "status.json"));
}

export function loadRunEvidence(rootDir, runId) {
  assertValidRunId(runId);
  return readJsonSafe(path.join(getRunsDir(rootDir), runId, "evidence.json"));
}

export function loadCurrentDecision(rootDir) {
  return readJsonSafe(getCurrentDecisionPath(rootDir));
}

export function listRuns(rootDir) {
  const runsDir = getRunsDir(rootDir);
  if (!fs.existsSync(runsDir)) return [];
  return fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}
