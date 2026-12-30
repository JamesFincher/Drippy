/**
 * Out-of-workspace Ed25519 signing and verification for BloodWorker verification evidence.
 *
 * Strictly uses Node's built-in `node:crypto` (never pre-alpha Blood `std.crypto`).
 * Trust directory resolves from `BLOODWORKER_TRUST_DIR` or `~/.bloodworker/keys`,
 * and is strictly forbidden from living inside the candidate repository `rootDir`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const EVIDENCE_SIGNATURE_INVALID = "EVIDENCE_SIGNATURE_INVALID";
export const SIGNATURE_ALGORITHM = "ed25519";
export const DEFAULT_PRIVATE_KEY_FILE = "verifier.ed25519.pem";
export const DEFAULT_PUBLIC_KEY_FILE = "verifier.ed25519.pub.pem";
const KEYGEN_LOCK_FILE = "verifier.ed25519.lock";

export class EvidenceSigningError extends Error {
  /** @param {string} message @param {{ code?: string, reason?: string | null }} [details] */
  constructor(message, { code = EVIDENCE_SIGNATURE_INVALID, reason = null } = {}) {
    super(message);
    this.name = "EvidenceSigningError";
    this.code = code;
    this.reason = reason;
  }
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function sleepSync(ms) {
  if (ms <= 0) return;
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

/**
 * Resolves a path to its canonical real path even when leaf segments do not exist yet.
 */
function resolveCanonicalPath(targetPath) {
  const abs = path.resolve(targetPath);
  const missingSegments = [];
  let cursor = abs;

  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return missingSegments.length > 0 ? path.join(real, ...missingSegments.reverse()) : real;
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
        const parent = path.dirname(cursor);
        if (parent === cursor) return abs;
        missingSegments.push(path.basename(cursor));
        cursor = parent;
        continue;
      }
      return abs;
    }
  }
}

/**
 * Returns true if `candidatePath` equals or resides inside `rootDir` (checking both
 * resolved logical paths and canonical real paths to defeat symlinks and `/var` aliases).
 */
export function isPathInsideRoot(candidatePath, rootDir) {
  if (!candidatePath || !rootDir) return false;
  const candAbs = path.resolve(candidatePath);
  const rootAbs = path.resolve(rootDir);
  if (candAbs === rootAbs || candAbs.startsWith(rootAbs + path.sep)) {
    return true;
  }
  const candReal = resolveCanonicalPath(candAbs);
  const rootReal = resolveCanonicalPath(rootAbs);
  return candReal === rootReal || candReal.startsWith(rootReal + path.sep);
}

export function resolveTrustDir(opts = {}) {
  if (typeof opts.trustDir === "string" && opts.trustDir.trim()) {
    return path.resolve(opts.trustDir.trim());
  }
  const envDir = process.env.BLOODWORKER_TRUST_DIR;
  if (typeof envDir === "string" && envDir.trim()) {
    return path.resolve(envDir.trim());
  }
  return path.join(os.homedir(), ".bloodworker", "keys");
}

/** @param {string} candidatePath @param {string | null | undefined} rootDir @param {string} label */
function assertOutsideRoot(candidatePath, rootDir, label) {
  if (!rootDir) return;
  if (isPathInsideRoot(candidatePath, rootDir)) {
    throw new EvidenceSigningError(
      `${EVIDENCE_SIGNATURE_INVALID}: ${label} (${candidatePath}) must not be located inside candidate repository (${rootDir})`,
      { code: EVIDENCE_SIGNATURE_INVALID, reason: "KEY_INSIDE_REPO" }
    );
  }
}

/**
 * Deterministic canonical JSON serialization with recursively sorted object keys.
 */
export function canonicalJsonStringify(value) {
  function canonicalize(node) {
    if (node === null || node === undefined) return null;
    if (typeof node === "boolean" || typeof node === "number" || typeof node === "string") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((item) => (item === undefined ? null : canonicalize(item)));
    }
    if (typeof node === "object") {
      if (typeof node.toJSON === "function") {
        return canonicalize(node.toJSON());
      }
      const out = {};
      for (const key of Object.keys(node).sort()) {
        if (node[key] === undefined) continue;
        out[key] = canonicalize(node[key]);
      }
      return out;
    }
    return String(node);
  }
  return JSON.stringify(canonicalize(value));
}

function stripSignature(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return record;
  }
  const copy = { ...record };
  delete copy.signature;
  return copy;
}

export function computeKeyIdFromPublicKey(publicKey) {
  const spkiDer = publicKey.export({ type: "spki", format: "der" });
  return sha256Hex(spkiDer).slice(0, 16);
}

function withKeygenLock(lockPath, fn, timeoutMs = 5000) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const deadline = Date.now() + timeoutMs;
  let fd = null;
  while (true) {
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, createdAtMs: Date.now() }));
      fs.closeSync(fd);
      fd = null;
      break;
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore
        }
        fd = null;
      }
      if (!err || err.code !== "EEXIST") throw err;
      try {
        const stat = fs.statSync(lockPath);
        if (Date.now() - stat.mtimeMs > 15000) {
          fs.unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new EvidenceSigningError(
          `${EVIDENCE_SIGNATURE_INVALID}: timed out waiting for verifier keygen lock`,
          { code: EVIDENCE_SIGNATURE_INVALID, reason: "KEYGEN_LOCK_TIMEOUT" }
        );
      }
      sleepSync(10 + Math.floor(Math.random() * 41));
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

function writeFileExclusiveOrReplace(filePath, content, mode) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${crypto.randomBytes(4).toString("hex")}`;
  const fd = fs.openSync(tmpPath, "w", mode);
  try {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.chmodSync(tmpPath, mode);
  } catch {
    // ignore on platforms without chmod semantics
  }
  fs.renameSync(tmpPath, filePath);
  try {
    fs.chmodSync(filePath, mode);
  } catch {
    // ignore
  }
}

/**
 * Loads the Ed25519 signing keypair from the out-of-workspace trust directory,
 * auto-generating `verifier.ed25519.pem` (0600) and `verifier.ed25519.pub.pem` (0644)
 * on first run if absent.
 */
/** @param {{ rootDir?: string | null, trustDir?: string | null }} [opts] */
export function getOrCreateSigningKeyPair({ rootDir = null, trustDir = null } = {}) {
  const resolvedTrustDir = resolveTrustDir({ trustDir });
  assertOutsideRoot(resolvedTrustDir, rootDir, "trust directory");

  const privPath = path.join(resolvedTrustDir, DEFAULT_PRIVATE_KEY_FILE);
  const pubPath = path.join(resolvedTrustDir, DEFAULT_PUBLIC_KEY_FILE);
  assertOutsideRoot(privPath, rootDir, "private key");
  assertOutsideRoot(pubPath, rootDir, "public key");

  const loadExisting = () => {
    assertOutsideRoot(privPath, rootDir, "private key");
    assertOutsideRoot(pubPath, rootDir, "public key");
    const privPem = fs.readFileSync(privPath, "utf8");
    const privateKey = crypto.createPrivateKey(privPem);
    if (privateKey.asymmetricKeyType !== SIGNATURE_ALGORITHM) {
      throw new EvidenceSigningError(
        `${EVIDENCE_SIGNATURE_INVALID}: private key at ${privPath} is not Ed25519`,
        { code: EVIDENCE_SIGNATURE_INVALID, reason: "INVALID_KEY_TYPE" }
      );
    }
    let publicKey;
    if (fs.existsSync(pubPath)) {
      publicKey = crypto.createPublicKey(fs.readFileSync(pubPath, "utf8"));
      if (publicKey.asymmetricKeyType !== SIGNATURE_ALGORITHM) {
        throw new EvidenceSigningError(
          `${EVIDENCE_SIGNATURE_INVALID}: public key at ${pubPath} is not Ed25519`,
          { code: EVIDENCE_SIGNATURE_INVALID, reason: "INVALID_KEY_TYPE" }
        );
      }
      // Verify public key matches private key
      const derivedSpki = crypto.createPublicKey(privateKey).export({ type: "spki", format: "der" });
      const loadedSpki = publicKey.export({ type: "spki", format: "der" });
      if (!derivedSpki.equals(loadedSpki)) {
        throw new EvidenceSigningError(
          `${EVIDENCE_SIGNATURE_INVALID}: verifier.ed25519.pub.pem does not match verifier.ed25519.pem`,
          { code: EVIDENCE_SIGNATURE_INVALID, reason: "KEYPAIR_MISMATCH" }
        );
      }
    } else {
      publicKey = crypto.createPublicKey(privateKey);
      const pubPem = publicKey.export({ type: "spki", format: "pem" });
      writeFileExclusiveOrReplace(pubPath, pubPem, 0o644);
    }
    const keyId = computeKeyIdFromPublicKey(publicKey);
    return { trustDir: resolvedTrustDir, privPath, pubPath, privateKey, publicKey, keyId };
  };

  if (fs.existsSync(privPath)) {
    return loadExisting();
  }

  return withKeygenLock(path.join(resolvedTrustDir, KEYGEN_LOCK_FILE), () => {
    assertOutsideRoot(resolvedTrustDir, rootDir, "trust directory");
    if (fs.existsSync(privPath)) {
      return loadExisting();
    }
    fs.mkdirSync(resolvedTrustDir, { recursive: true, mode: 0o700 });
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const privPem = privateKey.export({ type: "pkcs8", format: "pem" });
    const pubPem = publicKey.export({ type: "spki", format: "pem" });
    writeFileExclusiveOrReplace(privPath, privPem, 0o600);
    writeFileExclusiveOrReplace(pubPath, pubPem, 0o644);
    const keyId = computeKeyIdFromPublicKey(publicKey);
    return { trustDir: resolvedTrustDir, privPath, pubPath, privateKey, publicKey, keyId };
  });
}

/**
 * Signs an evidence or decision record with Ed25519 over its canonical UTF-8 JSON representation.
 * Never mutates the input object; returns a shallow clone with `signature` attached.
 */
/** @param {any} record @param {{ rootDir?: string | null, trustDir?: string | null, privateKey?: any, keyId?: string | null }} [opts] */
export function signEvidenceRecord(record, { rootDir = null, trustDir = null, privateKey = null, keyId = null } = {}) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new EvidenceSigningError(
      `${EVIDENCE_SIGNATURE_INVALID}: cannot sign non-object evidence record`,
      { code: EVIDENCE_SIGNATURE_INVALID, reason: "INVALID_RECORD" }
    );
  }

  let signingKey = privateKey;
  let signingKeyId = keyId;
  if (!signingKey) {
    const kp = getOrCreateSigningKeyPair({ rootDir, trustDir });
    signingKey = kp.privateKey;
    signingKeyId = kp.keyId;
  } else {
    // Still enforce out-of-workspace trust dir if specified explicitly
    if (trustDir) {
      assertOutsideRoot(resolveTrustDir({ trustDir }), rootDir, "trust directory");
    }
    if (!signingKeyId) {
      signingKeyId = computeKeyIdFromPublicKey(crypto.createPublicKey(signingKey));
    }
  }

  const unsigned = stripSignature(record);
  const canonicalBytes = Buffer.from(canonicalJsonStringify(unsigned), "utf8");
  const sigBytes = crypto.sign(null, canonicalBytes, signingKey);

  return {
    ...unsigned,
    signature: {
      alg: SIGNATURE_ALGORITHM,
      keyId: signingKeyId,
      value: sigBytes.toString("base64"),
    },
  };
}

/**
 * Loads all trusted Ed25519 public keys (`*.pub.pem`) from the out-of-workspace trust directory.
 */
/** @param {{ rootDir?: string | null, trustDir?: string | null }} [opts] */
export function loadTrustedPublicKeys({ rootDir = null, trustDir = null } = {}) {
  const resolvedTrustDir = resolveTrustDir({ trustDir });
  assertOutsideRoot(resolvedTrustDir, rootDir, "trust directory");

  const keyMap = new Map();
  if (!fs.existsSync(resolvedTrustDir) || !fs.statSync(resolvedTrustDir).isDirectory()) {
    return { trustDir: resolvedTrustDir, keys: keyMap };
  }

  const entries = fs.readdirSync(resolvedTrustDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.name.endsWith(".pub.pem")) continue;
    const full = path.join(resolvedTrustDir, entry.name);
    assertOutsideRoot(full, rootDir, `trusted public key ${entry.name}`);
    let stat;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    try {
      const pubKey = crypto.createPublicKey(fs.readFileSync(full, "utf8"));
      if (pubKey.asymmetricKeyType !== SIGNATURE_ALGORITHM) continue;
      const id = computeKeyIdFromPublicKey(pubKey);
      keyMap.set(id, { keyId: id, publicKey: pubKey, path: full });
    } catch {
      // Ignore malformed unrelated .pub.pem files; fail closed during key lookup
    }
  }

  return { trustDir: resolvedTrustDir, keys: keyMap };
}

/**
 * Verifies an evidence or decision record's Ed25519 signature against trusted public keys
 * in `BLOODWORKER_TRUST_DIR` (or `~/.bloodworker/keys`). Fails closed on any mismatch,
 * missing signature, untrusted key, or in-repo trust directory.
 */
/** @param {any} record @param {{ rootDir?: string | null, trustDir?: string | null }} [opts] */
export function verifyEvidenceSignature(record, { rootDir = null, trustDir = null } = {}) {
  let resolvedTrustDir;
  let trustedKeys;
  try {
    resolvedTrustDir = resolveTrustDir({ trustDir });
    assertOutsideRoot(resolvedTrustDir, rootDir, "trust directory");
    trustedKeys = loadTrustedPublicKeys({ rootDir, trustDir: resolvedTrustDir }).keys;
  } catch (err) {
    return {
      ok: false,
      code: EVIDENCE_SIGNATURE_INVALID,
      reason: err?.reason || "TRUST_DIR_INVALID",
      message: err?.message || String(err),
    };
  }

  if (!record || typeof record !== "object" || Array.isArray(record)) {
    return {
      ok: false,
      code: EVIDENCE_SIGNATURE_INVALID,
      reason: "INVALID_RECORD",
      message: "Evidence record must be a JSON object",
    };
  }

  const sig = record.signature;
  if (!sig || typeof sig !== "object" || Array.isArray(sig)) {
    return {
      ok: false,
      code: EVIDENCE_SIGNATURE_INVALID,
      reason: "SIGNATURE_MISSING",
      message: "Evidence record is missing required Ed25519 signature",
    };
  }

  if (sig.alg !== SIGNATURE_ALGORITHM) {
    return {
      ok: false,
      code: EVIDENCE_SIGNATURE_INVALID,
      reason: "INVALID_ALGORITHM",
      message: `Unsupported evidence signature algorithm '${String(sig.alg)}' (expected 'ed25519')`,
    };
  }

  if (typeof sig.keyId !== "string" || !/^[0-9a-f]{16}$/.test(sig.keyId)) {
    return {
      ok: false,
      code: EVIDENCE_SIGNATURE_INVALID,
      reason: "INVALID_KEY_ID",
      message: `Invalid evidence signature keyId '${String(sig.keyId)}'`,
    };
  }

  if (typeof sig.value !== "string" || sig.value.length === 0) {
    return {
      ok: false,
      code: EVIDENCE_SIGNATURE_INVALID,
      reason: "INVALID_SIGNATURE_ENCODING",
      message: "Evidence signature value must be a non-empty base64 string",
    };
  }

  const matched = trustedKeys.get(sig.keyId);
  if (!matched) {
    return {
      ok: false,
      code: EVIDENCE_SIGNATURE_INVALID,
      reason: "UNTRUSTED_KEY_ID",
      message: `Signing keyId '${sig.keyId}' is not trusted in ${resolvedTrustDir}`,
    };
  }

  let sigBytes;
  try {
    sigBytes = Buffer.from(sig.value, "base64");
  } catch {
    return {
      ok: false,
      code: EVIDENCE_SIGNATURE_INVALID,
      reason: "INVALID_SIGNATURE_ENCODING",
      message: "Evidence signature value is not valid base64",
    };
  }

  if (sigBytes.length !== 64) {
    return {
      ok: false,
      code: EVIDENCE_SIGNATURE_INVALID,
      reason: "INVALID_SIGNATURE_LENGTH",
      message: `Ed25519 signature must be 64 bytes (got ${sigBytes.length})`,
    };
  }

  const unsigned = stripSignature(record);
  const canonicalBytes = Buffer.from(canonicalJsonStringify(unsigned), "utf8");

  let verified = false;
  try {
    verified = crypto.verify(null, canonicalBytes, matched.publicKey, sigBytes);
  } catch {
    verified = false;
  }

  if (!verified) {
    return {
      ok: false,
      code: EVIDENCE_SIGNATURE_INVALID,
      reason: "SIGNATURE_MISMATCH",
      message: "Ed25519 signature verification failed (evidence record may have been modified)",
    };
  }

  return {
    ok: true,
    code: null,
    keyId: sig.keyId,
    trustDir: resolvedTrustDir,
  };
}
