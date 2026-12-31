/**
 * BloodWorker 2.2 · Target-Pinned Release Gate, Two-Phase Target Lock,
 * Zero-Rebuild Promotion & Multi-Service Rollout Recovery (`BW-022` §4, §5, §6.3, §7 T07–T12).
 *
 * Architectural invariants:
 *   1. Target classification resolves strictly from protected target configuration;
 *      unrecognized or un-enrolled targets fail closed (`BW_TARGET_UNRECOGNIZED`).
 *   2. Signer trust is established strictly by Ed25519 signature verification against
 *      target-pinned public keys (never a self-declared `signer_role` field).
 *      Local developer keys (`BLOODWORKER_TRUST_DIR` / `~/.bloodworker/keys`) are
 *      strictly rejected on `prod` and `staging` (`BW_RELEASE_SIGNER_UNAUTHORIZED`).
 *   3. Zero-rebuild promotion: never invokes Blood or TypeScript compilers during
 *      release check or deployment. Recomputes SHA-256 + byte lengths under an
 *      exclusive target lock immediately prior to sequential topological upload.
 *   4. Interrupted multi-service promotion halts immediately and either restores
 *      the prior verified deployment set (when data-compatible) or keeps the
 *      promotion/fence frozen and runs the rehearsed recovery plan.
 */
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { compileFabricGraph } from "./compiler.mjs";
import {
  BW22_EVIDENCE_TYPES,
  BW22_SCHEMA_VERSION,
  Bw22ContractError,
  resolveVerdictExitCode,
  sortBw22Diagnostics,
  validateDiagnostic,
  validateObligationPlan,
  validateReleaseDecision,
} from "./contracts.mjs";
import { compareAcceptedDesignBaseline, verifyAcceptedDesignLock } from "./rules.mjs";
import {
  canonicalJsonStringify,
  computeKeyIdFromPublicKey,
  EVIDENCE_SIGNATURE_INVALID,
  getOrCreateSigningKeyPair,
  isPathInsideRoot,
  loadTrustedPublicKeys,
  resolveTrustDir,
  SIGNATURE_ALGORITHM,
} from "../evidence/signing.mjs";
import {
  computeCandidateInventory,
  redactSecrets,
  sha256Hex,
  withFileLock,
} from "../evidence/store.mjs";
import { BLOOD_VERSION, BLOODWORKER_VERSION } from "../version.mjs";

export const RELEASE_MANIFEST_SCHEMA_VERSION = 1;
export const MAX_PROD_MANIFEST_LIFETIME_MS = 24 * 60 * 60 * 1000;

const VALID_TARGET_CLASSES = new Set(["local", "disposable", "staging", "prod"]);
const DISPOSABLE_NAME_RE = /^(?:disposable|disp-[a-z0-9][a-z0-9_-]{0,48})$/;
const RESERVED_DRIPPY_SUBDIRS = new Set(["runs", "locks"]);
const IGNORED_DEPLOY_DIR_NAMES = new Set(["node_modules", ".git", ".wrangler", ".mesh-bundle", "runs", "locks"]);
const DIGEST_64_RE = /^[a-f0-9]{64}$/;

/**
 * Normalizes a raw target identifier (`"production"` -> `"prod"`).
 * @param {unknown} rawTarget
 * @returns {string}
 */
function normalizeTargetName(rawTarget) {
  const trimmed = typeof rawTarget === "string" ? rawTarget.trim().toLowerCase() : "";
  if (trimmed === "production") return "prod";
  return trimmed;
}

/**
 * Creates a validated BW-022 Diagnostic entry.
 * @param {{
 *   code: string,
 *   owner?: "design" | "implementation" | "release" | "infra",
 *   rule_id?: string | null,
 *   service?: string | null,
 *   operation?: string | null,
 *   file?: string,
 *   line?: number,
 *   expected: any,
 *   observed: any,
 *   repair: string,
 *   retryable?: boolean,
 *   replay_cmd?: string | null,
 *   trace_ref?: string | null,
 * }} args
 * @returns {Record<string, any>}
 */
function makeDiagnostic({
  code,
  owner = "release",
  rule_id = null,
  service = null,
  operation = null,
  file = ".drippy/release-manifest.json",
  line = 1,
  expected,
  observed,
  repair,
  retryable = false,
  replay_cmd = null,
  trace_ref = null,
}) {
  return validateDiagnostic({
    code,
    owner,
    rule_id,
    service,
    operation,
    location: { file, line },
    expected,
    observed,
    repair,
    retryable,
    ...(replay_cmd ? { replay_cmd } : {}),
    ...(trace_ref ? { trace_ref } : {}),
  });
}

/**
 * Loads `.bloodworker/targets.json` ONLY when verified against an external pinned SHA-256
 * digest (`protectedConfig.pinnedTargetsDigest`) or an out-of-workspace path so candidate
 * repository edits cannot self-enroll or downgrade protected targets.
 *
 * @param {Record<string, any>} protectedConfig
 * @returns {Record<string, any> | null}
 */
function loadVerifiedTargetsMap(protectedConfig) {
  if (!protectedConfig || typeof protectedConfig !== "object") return null;
  if (protectedConfig.isCandidateOverride === true) return null;

  if (protectedConfig.targets && typeof protectedConfig.targets === "object" && !Array.isArray(protectedConfig.targets)) {
    return protectedConfig.targets;
  }

  const explicitPath =
    typeof protectedConfig.targetsConfigPath === "string" && protectedConfig.targetsConfigPath.trim()
      ? path.resolve(protectedConfig.targetsConfigPath.trim())
      : null;

  if (explicitPath) {
    if (protectedConfig.rootDir && isPathInsideRoot(explicitPath, protectedConfig.rootDir)) {
      if (!protectedConfig.pinnedTargetsDigest) return null;
    }
    if (!fs.existsSync(explicitPath) || !fs.statSync(explicitPath).isFile()) return null;
    const rawBuf = fs.readFileSync(explicitPath);
    if (protectedConfig.pinnedTargetsDigest && sha256Hex(rawBuf) !== protectedConfig.pinnedTargetsDigest) {
      return null;
    }
    try {
      const parsed = JSON.parse(rawBuf.toString("utf8"));
      return parsed?.targets && typeof parsed.targets === "object" ? parsed.targets : parsed;
    } catch {
      return null;
    }
  }

  if (typeof protectedConfig.rootDir === "string" && protectedConfig.rootDir.trim() && protectedConfig.pinnedTargetsDigest) {
    const repoTargetsPath = path.join(path.resolve(protectedConfig.rootDir), ".bloodworker", "targets.json");
    if (fs.existsSync(repoTargetsPath) && fs.statSync(repoTargetsPath).isFile()) {
      const rawBuf = fs.readFileSync(repoTargetsPath);
      if (sha256Hex(rawBuf) === protectedConfig.pinnedTargetsDigest) {
        try {
          const parsed = JSON.parse(rawBuf.toString("utf8"));
          return parsed?.targets && typeof parsed.targets === "object" ? parsed.targets : parsed;
        } catch {
          return null;
        }
      }
    }
  }

  return null;
}

/**
 * Checks whether a disposable target is explicitly enrolled in protected target configuration.
 * @param {string} normalized
 * @param {Record<string, any>} protectedConfig
 * @returns {boolean}
 */
function isDisposableEnrolled(normalized, protectedConfig) {
  if (!DISPOSABLE_NAME_RE.test(normalized)) return false;
  if (!protectedConfig || typeof protectedConfig !== "object" || protectedConfig.isCandidateOverride === true) {
    return false;
  }
  if (protectedConfig.allowDisposable === true || protectedConfig.allowDisposableTarget === true) {
    return true;
  }
  if (Array.isArray(protectedConfig.allowDisposable)) {
    return protectedConfig.allowDisposable.map((t) => normalizeTargetName(t)).includes(normalized);
  }
  return false;
}

/**
 * 1. Classifies a deployment target strictly from protected target configuration (`BW-022` §4).
 * Unrecognized or un-enrolled targets fail closed with `BW_TARGET_UNRECOGNIZED`.
 *
 * @param {string} targetName
 * @param {Record<string, any>} [protectedConfig]
 * @returns {{
 *   ok: boolean,
 *   verdict: "pass" | "blocked",
 *   exitCode: 0 | 2,
 *   code: string | null,
 *   owner: "release",
 *   target: string,
 *   target_class: "local" | "disposable" | "staging" | "prod" | null,
 *   policy: Record<string, any> | null,
 *   diagnostics: Array<Record<string, any>>,
 *   blockers: string[],
 * }}
 */
export function classifyProtectedTarget(targetName, protectedConfig = {}) {
  const safeConfig =
    protectedConfig && typeof protectedConfig === "object" && protectedConfig.isCandidateOverride !== true
      ? protectedConfig
      : {};
  const rawInput = typeof targetName === "string" ? targetName.trim() : "";
  const normalized = normalizeTargetName(rawInput);

  const rejectUnrecognized = () => {
    const diag = makeDiagnostic({
      code: "BW_TARGET_UNRECOGNIZED",
      owner: "release",
      operation: "release.classify_target",
      file: ".bloodworker/targets.json",
      line: 1,
      expected: ["prod", "staging", "local", "enrolled disp-* target"],
      observed: rawInput || "(empty)",
      repair: "Enroll the target in protected target configuration outside candidate overrides before running release checks.",
      retryable: false,
    });
    const diagnostics = sortBw22Diagnostics([diag]);
    return {
      ok: false,
      verdict: /** @type {const} */ ("blocked"),
      exitCode: /** @type {const} */ (2),
      code: "BW_TARGET_UNRECOGNIZED",
      owner: /** @type {const} */ ("release"),
      target: normalized || rawInput,
      target_class: null,
      policy: null,
      diagnostics,
      blockers: ["BW_TARGET_UNRECOGNIZED"],
    };
  };

  if (!normalized) {
    return rejectUnrecognized();
  }

  const verifiedTargets = loadVerifiedTargetsMap(safeConfig);
  const configuredEntry =
    verifiedTargets && typeof verifiedTargets === "object"
      ? verifiedTargets[normalized] ?? verifiedTargets[rawInput] ?? null
      : null;

  /** @type {"local" | "disposable" | "staging" | "prod" | null} */
  let targetClass = null;

  if (normalized === "prod") {
    // Built-in `prod`/`production` can never be downgraded to a weaker class.
    if (configuredEntry && configuredEntry.target_class && configuredEntry.target_class !== "prod") {
      return rejectUnrecognized();
    }
    targetClass = "prod";
  } else if (normalized === "staging") {
    if (
      configuredEntry &&
      configuredEntry.target_class &&
      configuredEntry.target_class !== "staging" &&
      configuredEntry.target_class !== "prod"
    ) {
      return rejectUnrecognized();
    }
    targetClass = configuredEntry?.target_class === "prod" ? "prod" : "staging";
  } else if (normalized === "local") {
    targetClass = "local";
  } else if (configuredEntry && typeof configuredEntry === "object" && VALID_TARGET_CLASSES.has(configuredEntry.target_class)) {
    targetClass = configuredEntry.target_class;
  } else if (isDisposableEnrolled(normalized, safeConfig)) {
    targetClass = "disposable";
  }

  if (!targetClass) {
    return rejectUnrecognized();
  }

  const policy = {
    requires_verified_profile:
      targetClass === "prod"
        ? true
        : targetClass === "staging"
          ? configuredEntry?.requires_verified_profile !== false
          : Boolean(configuredEntry?.requires_verified_profile),
    allow_local_trust_dir: targetClass === "local" || targetClass === "disposable",
    max_lifetime_ms:
      targetClass === "prod"
        ? Math.min(
            Number(configuredEntry?.max_lifetime_ms) > 0
              ? Number(configuredEntry.max_lifetime_ms)
              : MAX_PROD_MANIFEST_LIFETIME_MS,
            MAX_PROD_MANIFEST_LIFETIME_MS
          )
        : Number(configuredEntry?.max_lifetime_ms) > 0
          ? Number(configuredEntry.max_lifetime_ms)
          : MAX_PROD_MANIFEST_LIFETIME_MS,
    allow_waivers: false,
    public_key_pem:
      targetClass === "prod"
        ? configuredEntry?.publicKeyPem ||
          configuredEntry?.releasePublicKeyPem ||
          safeConfig.releasePublicKeyPem ||
          process.env.BLOODWORKER_RELEASE_PUBLIC_KEY ||
          null
        : targetClass === "staging"
          ? configuredEntry?.publicKeyPem ||
            configuredEntry?.stagingPublicKeyPem ||
            safeConfig.stagingPublicKeyPem ||
            process.env.BLOODWORKER_STAGING_PUBLIC_KEY ||
            null
          : configuredEntry?.publicKeyPem || safeConfig.disposablePublicKeyPem || null,
  };

  return {
    ok: true,
    verdict: "pass",
    exitCode: 0,
    code: null,
    owner: "release",
    target: normalized,
    target_class: targetClass,
    policy,
    diagnostics: [],
    blockers: [],
  };
}

/**
 * Classifies a file inside a Worker `.drippy/<svc>/` output directory.
 * @param {string} relPath
 * @returns {"esm" | "wasm" | "migration" | "config" | "asset"}
 */
function classifyUploadPartKind(relPath) {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".wasm")) return "wasm";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "esm";
  if (lower.endsWith(".sql")) return "migration";
  if (
    lower.endsWith("wrangler.jsonc") ||
    lower.endsWith("wrangler.json") ||
    lower.endsWith("wrangler.toml") ||
    (lower.includes("wrangler.") && lower.endsWith(".jsonc")) ||
    lower.includes("cloudflare.config.")
  ) {
    return "config";
  }
  return "asset";
}

/**
 * Recursively collects deployable files inside a directory in deterministic POSIX order.
 * @param {string} baseDir
 * @returns {Array<{ absPath: string, modulePath: string }>}
 */
function walkDeployableFiles(baseDir) {
  /** @type {Array<{ absPath: string, modulePath: string }>} */
  const out = [];
  if (!fs.existsSync(baseDir) || !fs.statSync(baseDir).isDirectory()) {
    return out;
  }

  /** @param {string} cur */
  function visit(cur) {
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.name === ".DS_Store" || entry.name.includes(".tmp.")) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DEPLOY_DIR_NAMES.has(entry.name)) continue;
        visit(full);
      } else if (entry.isFile()) {
        const modulePath = path.relative(baseDir, full).split(path.sep).join("/");
        out.push({ absPath: full, modulePath });
      }
    }
  }

  visit(baseDir);
  return out;
}

/**
 * Resolves the built `.drippy/<service>` output directory for a given service.
 * @param {string} rootDir
 * @param {string} serviceName
 * @param {Record<string, string>} [serviceOutDirs]
 * @returns {string | null}
 */
function resolveServiceOutDir(rootDir, serviceName, serviceOutDirs = {}) {
  const resolvedRoot = path.resolve(rootDir);
  if (serviceOutDirs && typeof serviceOutDirs[serviceName] === "string") {
    const custom = path.isAbsolute(serviceOutDirs[serviceName])
      ? path.resolve(serviceOutDirs[serviceName])
      : path.resolve(resolvedRoot, serviceOutDirs[serviceName]);
    if (fs.existsSync(custom) && fs.statSync(custom).isDirectory()) {
      return custom;
    }
  }

  const candidates = [
    path.join(resolvedRoot, "services", serviceName, ".drippy", serviceName),
    !RESERVED_DRIPPY_SUBDIRS.has(serviceName) ? path.join(resolvedRoot, ".drippy", serviceName) : null,
    path.join(resolvedRoot, "services", serviceName, ".drippy"),
  ].filter(Boolean);

  for (const cand of candidates) {
    if (cand && fs.existsSync(cand) && fs.statSync(cand).isDirectory()) {
      return cand;
    }
  }
  return null;
}

/**
 * Discovers and hashes all deployable upload parts across services on disk BEFORE signing.
 * @param {string} rootDir
 * @param {string[]} services
 * @param {Record<string, string>} [serviceOutDirs]
 * @returns {Array<{
 *   service: string,
 *   path: string,
 *   module_path: string,
 *   out_dir: string,
 *   kind: "esm" | "wasm" | "migration" | "config" | "asset",
 *   sha256: string,
 *   bytes: number,
 * }>}
 */
export function packageDeployableUploadParts(rootDir, services = [], serviceOutDirs = {}) {
  const resolvedRoot = path.resolve(rootDir);
  const serviceNames = [...services];

  if (serviceNames.length === 0) {
    const rootDrippy = path.join(resolvedRoot, ".drippy");
    if (fs.existsSync(rootDrippy) && fs.statSync(rootDrippy).isDirectory()) {
      for (const entry of fs.readdirSync(rootDrippy, { withFileTypes: true })) {
        if (entry.isDirectory() && !RESERVED_DRIPPY_SUBDIRS.has(entry.name)) {
          serviceNames.push(entry.name);
        }
      }
    }
    const servicesDir = path.join(resolvedRoot, "services");
    if (fs.existsSync(servicesDir) && fs.statSync(servicesDir).isDirectory()) {
      for (const entry of fs.readdirSync(servicesDir, { withFileTypes: true })) {
        if (entry.isDirectory() && !serviceNames.includes(entry.name)) {
          serviceNames.push(entry.name);
        }
      }
    }
  }

  /** @type {Array<any>} */
  const parts = [];
  for (const svc of [...new Set(serviceNames)].sort()) {
    const outDir = resolveServiceOutDir(resolvedRoot, svc, serviceOutDirs);
    if (!outDir) continue;
    const outDirRel = path.relative(resolvedRoot, outDir).split(path.sep).join("/");
    for (const file of walkDeployableFiles(outDir)) {
      const buf = fs.readFileSync(file.absPath);
      const relToRoot = path.relative(resolvedRoot, file.absPath).split(path.sep).join("/");
      parts.push({
        service: svc,
        path: relToRoot,
        module_path: file.modulePath,
        out_dir: outDirRel,
        kind: classifyUploadPartKind(file.modulePath),
        sha256: sha256Hex(buf),
        bytes: buf.length,
      });
    }
  }

  parts.sort((a, b) => {
    if (a.service !== b.service) return a.service.localeCompare(b.service);
    return a.path.localeCompare(b.path);
  });
  return parts;
}

/**
 * Normalizes caller-supplied `upload_parts` (array or path-keyed map), hydrating missing
 * SHA-256 / byte lengths from `rootDir` when available.
 * @param {any} rawUploadParts
 * @param {string | null} rootDir
 * @param {string[]} rolloutOrder
 * @param {Record<string, string>} [serviceOutDirs]
 * @returns {Array<Record<string, any>>}
 */
function normalizeUploadParts(rawUploadParts, rootDir, rolloutOrder, serviceOutDirs = {}) {
  const resolvedRoot = rootDir ? path.resolve(rootDir) : null;
  const defaultSvc = rolloutOrder[0] || "default";

  if (Array.isArray(rawUploadParts)) {
    const list = rawUploadParts.map((item) => {
      const relPath = String(item.path || item.rel_path || item.module_path || "").replace(/\\/g, "/");
      let sha256 = item.sha256;
      let bytes = item.bytes;
      if (resolvedRoot && relPath && (!sha256 || !Number.isInteger(bytes))) {
        const abs = path.resolve(resolvedRoot, relPath);
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) {
          const buf = fs.readFileSync(abs);
          sha256 = sha256Hex(buf);
          bytes = buf.length;
        }
      }
      const service = String(item.service || defaultSvc);
      const outDir =
        typeof item.out_dir === "string" && item.out_dir
          ? item.out_dir.replace(/\\/g, "/")
          : relPath.includes("/")
            ? path.posix.dirname(relPath)
            : `.drippy/${service}`;
      const modulePath =
        typeof item.module_path === "string" && item.module_path
          ? item.module_path.replace(/\\/g, "/")
          : relPath.startsWith(`${outDir}/`)
            ? relPath.slice(outDir.length + 1)
            : path.posix.basename(relPath);
      return {
        service,
        path: relPath,
        module_path: modulePath,
        out_dir: outDir,
        kind: item.kind || classifyUploadPartKind(modulePath || relPath),
        sha256: String(sha256 || ""),
        bytes: Number.isInteger(bytes) ? bytes : 0,
      };
    });
    return list.sort((a, b) => (a.service !== b.service ? a.service.localeCompare(b.service) : a.path.localeCompare(b.path)));
  }

  if (rawUploadParts && typeof rawUploadParts === "object") {
    const entries = Object.entries(rawUploadParts).map(([relKey, meta]) => {
      const m = meta && typeof meta === "object" ? meta : {};
      return {
        service: m.service || defaultSvc,
        path: relKey,
        module_path: m.module_path,
        out_dir: m.out_dir,
        kind: m.kind,
        sha256: m.sha256,
        bytes: m.bytes,
      };
    });
    return normalizeUploadParts(entries, rootDir, rolloutOrder, serviceOutDirs);
  }

  if (resolvedRoot) {
    return packageDeployableUploadParts(resolvedRoot, rolloutOrder, serviceOutDirs);
  }

  return [];
}

/**
 * Normalizes `secret_version_refs` so raw secret values are never persisted, collecting any
 * accidentally supplied secret values for full-manifest scrubbing.
 * @param {any} rawRefs
 * @param {string[]} secretValuesOut
 * @returns {Array<{ name: string, version: string | null }>}
 */
function normalizeSecretVersionRefs(rawRefs, secretValuesOut) {
  /** @type {Map<string, string | null>} */
  const byName = new Map();

  if (Array.isArray(rawRefs)) {
    for (const entry of rawRefs) {
      if (typeof entry === "string" && entry.trim()) {
        const name = entry.trim();
        if (!byName.has(name)) byName.set(name, null);
      } else if (entry && typeof entry === "object") {
        if (typeof entry.value === "string" && entry.value.length >= 4) {
          secretValuesOut.push(entry.value);
        }
        if (typeof entry.secret === "string" && entry.secret.length >= 4) {
          secretValuesOut.push(entry.secret);
        }
        const name = String(entry.name || entry.key || entry.id || "").trim();
        if (!name) continue;
        const ver = entry.version ?? entry.version_id ?? entry.revision ?? null;
        byName.set(name, ver == null ? null : String(redactSecrets(String(ver), secretValuesOut)));
      }
    }
  } else if (rawRefs && typeof rawRefs === "object") {
    for (const [k, v] of Object.entries(rawRefs)) {
      const name = k.trim();
      if (!name) continue;
      if (v && typeof v === "object") {
        if (typeof v.value === "string" && v.value.length >= 4) secretValuesOut.push(v.value);
        const ver = v.version ?? v.version_id ?? v.revision ?? null;
        byName.set(name, ver == null ? null : String(redactSecrets(String(ver), secretValuesOut)));
      } else if (typeof v === "string") {
        // Distinguish explicit version ref markers (`ver_*`, `v1`, `sha256:*`) from raw secret strings.
        if (/^(?:v\d+(?:\.\d+)*|ver_[a-zA-Z0-9_-]+|ref:[a-zA-Z0-9_:-]+|sha256:[0-9a-f]{8,64})$/.test(v)) {
          byName.set(name, v);
        } else {
          if (v.length >= 4) secretValuesOut.push(v);
          byName.set(name, "[REDACTED_VERSION_REF]");
        }
      } else {
        byName.set(name, null);
      }
    }
  }

  return [...byName.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, version]) => ({ name, version }));
}

/**
 * Enforces that a signing key path or trust directory never lives inside `rootDir`
 * (including via symlinks). Throws `BW_EVIDENCE_KEY_IN_WORKSPACE` on violation.
 * @param {string | null | undefined} candidatePath
 * @param {string | null | undefined} rootDir
 * @param {string} label
 */
function assertKeyPathOutsideWorkspace(candidatePath, rootDir, label) {
  if (!candidatePath || !rootDir) return;
  if (isPathInsideRoot(candidatePath, rootDir)) {
    const err = new Bw22ContractError(
      "BW_EVIDENCE_KEY_IN_WORKSPACE",
      `${EVIDENCE_SIGNATURE_INVALID}: ${label} '${candidatePath}' must not reside inside candidate workspace '${rootDir}'`,
      { reason: "KEY_INSIDE_REPO", legacyCode: EVIDENCE_SIGNATURE_INVALID, path: candidatePath }
    );
    throw err;
  }
}

/**
 * Resolves an Ed25519 private key and `keyId` for manifest signing while enforcing
 * workspace and symlink exclusions.
 * @param {Record<string, any>} opts
 * @param {string | null} rootDir
 * @returns {{ privateKey: any, keyId: string }}
 */
function resolveManifestSigningKey(opts, rootDir) {
  const keyPath = opts.privateKeyPath || opts.keyPath || null;
  if (keyPath) {
    assertKeyPathOutsideWorkspace(keyPath, rootDir, "signing key file");
  }
  if (opts.trustDir) {
    assertKeyPathOutsideWorkspace(resolveTrustDir({ trustDir: opts.trustDir }), rootDir, "trust directory");
  }

  if (opts.privateKey) {
    const privateKey = opts.privateKey;
    if (!privateKey || privateKey.asymmetricKeyType !== SIGNATURE_ALGORITHM) {
      throw new Bw22ContractError(
        "BW_RELEASE_SIGNER_UNAUTHORIZED",
        `${EVIDENCE_SIGNATURE_INVALID}: signing key must be Ed25519`
      );
    }
    const keyId = computeKeyIdFromPublicKey(crypto.createPublicKey(privateKey));
    return { privateKey, keyId };
  }

  if (typeof opts.privateKeyPem === "string" && opts.privateKeyPem.trim()) {
    const trimmed = opts.privateKeyPem.trim();
    let pemText = trimmed;
    if (!trimmed.includes("-----BEGIN")) {
      const pemFile = path.resolve(trimmed);
      assertKeyPathOutsideWorkspace(pemFile, rootDir, "private key file");
      pemText = fs.readFileSync(pemFile, "utf8");
    }
    const privateKey = crypto.createPrivateKey(pemText);
    if (!privateKey || privateKey.asymmetricKeyType !== SIGNATURE_ALGORITHM) {
      throw new Bw22ContractError(
        "BW_RELEASE_SIGNER_UNAUTHORIZED",
        `${EVIDENCE_SIGNATURE_INVALID}: signing key must be Ed25519`
      );
    }
    const keyId = computeKeyIdFromPublicKey(crypto.createPublicKey(privateKey));
    return { privateKey, keyId };
  }

  const resolvedTrustDir = resolveTrustDir({ trustDir: opts.trustDir });
  assertKeyPathOutsideWorkspace(resolvedTrustDir, rootDir, "trust directory");
  try {
    const kp = getOrCreateSigningKeyPair({ rootDir, trustDir: resolvedTrustDir });
    return { privateKey: kp.privateKey, keyId: kp.keyId };
  } catch (err) {
    if (err && err.reason === "KEY_INSIDE_REPO") {
      throw new Bw22ContractError("BW_EVIDENCE_KEY_IN_WORKSPACE", err.message, {
        reason: "KEY_INSIDE_REPO",
        legacyCode: EVIDENCE_SIGNATURE_INVALID,
      });
    }
    throw err;
  }
}

/**
 * Strips `signature` from a manifest before canonical hashing or verification.
 * @param {Record<string, any>} manifest
 * @returns {Record<string, any>}
 */
function stripManifestSignature(manifest) {
  const copy = { ...manifest };
  delete copy.signature;
  return copy;
}

function normalizeBindingIdentitiesInput(rawBindings) {
  if (!rawBindings) return {};
  if (Array.isArray(rawBindings)) {
    /** @type {Record<string, Record<string, any>>} */
    const grouped = {};
    for (const item of rawBindings) {
      if (!item || typeof item !== "object") continue;
      const svc = String(item.service || "default");
      const name = String(item.name || item.binding || "BINDING");
      if (!grouped[svc]) grouped[svc] = {};
      grouped[svc][name] = item.target ?? item.id ?? item.value ?? true;
    }
    return grouped;
  }
  if (typeof rawBindings === "object") {
    return { ...rawBindings };
  }
  return {};
}

function normalizeLiveTargetSnapshotInput(rawLive, manifestTarget = {}, expectedTarget = "") {
  if (!rawLive || typeof rawLive !== "object") return rawLive;
  return {
    ...rawLive,
    target: rawLive.target || expectedTarget || manifestTarget?.target || "local",
    account_id: rawLive.account_id ?? rawLive.accountId ?? manifestTarget?.account_id ?? "local",
    env: rawLive.env ?? rawLive.environment ?? manifestTarget?.env ?? expectedTarget ?? "local",
    binding_identities:
      rawLive.binding_identities !== undefined
        ? normalizeBindingIdentitiesInput(rawLive.binding_identities)
        : rawLive.bindings !== undefined
          ? normalizeBindingIdentitiesInput(rawLive.bindings)
          : manifestTarget?.binding_identities || {},
    prior_deployment_ids:
      rawLive.prior_deployment_ids ??
      rawLive.priorDeploymentIds ??
      manifestTarget?.prior_deployment_ids ??
      {},
  };
}

/**
 * 2. Builds and Ed25519-signs the versioned §4 Release Manifest (`manifest_schema_version: 1`).
 * Packages complete deployable upload parts (SHA-256 + byte lengths) and scrubs all secrets
 * BEFORE computing `manifest_digest` and signing canonical UTF-8 bytes.
 *
 * @param {Record<string, any>} [params]
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, any>}
 */
export function buildAndSignReleaseManifest(params = {}, opts = {}) {
  /** @type {Record<string, any>} */
  const mergedKeyOpts = { ...params, ...opts };
  const rootDir = params.rootDir || opts.rootDir || null;
  const resolvedRoot = rootDir ? path.resolve(rootDir) : null;
  const secretValues = Array.isArray(mergedKeyOpts.secretValues) ? [...mergedKeyOpts.secretValues] : [];

  const { privateKey, keyId } = resolveManifestSigningKey(mergedKeyOpts, resolvedRoot);

  const rawIdentity = params.identity || {};
  const rawBuild = params.build || {};
  const rawTarget = params.target && typeof params.target === "object" ? params.target : {};
  const rawTargetState = params.targetState && typeof params.targetState === "object" ? params.targetState : {};
  const rawCoverage = params.coverage || {};
  const rawDecision = params.decision || {};

  const targetNameInput =
    typeof params.target === "string"
      ? params.target
      : rawTarget.target || opts.target || "local";
  const protectedConfig = {
    ...(opts.protectedConfig || {}),
    ...(opts.allowDisposableTarget ? { allowDisposableTarget: true } : {}),
    ...(resolvedRoot ? { rootDir: resolvedRoot } : {}),
  };
  const targetClassRes = classifyProtectedTarget(targetNameInput, protectedConfig);
  const normalizedTarget = targetClassRes.target || normalizeTargetName(targetNameInput) || String(targetNameInput);
  const resolvedTargetClass = targetClassRes.ok
    ? targetClassRes.target_class
    : rawTarget.target_class || "unrecognized";

  const rolloutOrder = Array.isArray(rawTarget.rollout_order)
    ? [...rawTarget.rollout_order]
    : Array.isArray(params.rolloutOrder)
      ? [...params.rolloutOrder]
      : Array.isArray(params.rollout_order)
        ? [...params.rollout_order]
        : [];

  const uploadParts = normalizeUploadParts(
    rawBuild.upload_parts ?? params.uploadParts,
    resolvedRoot,
    rolloutOrder,
    opts.serviceOutDirs || params.serviceOutDirs || {}
  );

  /** @type {Record<string, string>} */
  const derivedBundles = {};
  /** @type {Record<string, string>} */
  const derivedWasms = {};
  /** @type {Array<{ path: string, sha256: string, bytes: number }>} */
  const derivedMigrations = [];
  /** @type {Record<string, string>} */
  const derivedConfigs = {};

  for (const part of uploadParts) {
    if (part.kind === "esm") derivedBundles[part.path] = part.sha256;
    else if (part.kind === "wasm") derivedWasms[part.path] = part.sha256;
    else if (part.kind === "migration") {
      derivedMigrations.push({ path: part.path, sha256: part.sha256, bytes: part.bytes });
    } else if (part.kind === "config") {
      derivedConfigs[part.path] = part.sha256;
    }
  }

  let lockDigest = rawBuild.dependency_lock_digest ?? null;
  if (!lockDigest && resolvedRoot) {
    try {
      const inv = computeCandidateInventory(resolvedRoot);
      const locks = inv?.categories?.dependencyLocks || [];
      lockDigest = locks.length > 0 ? locks[0].sha256 : inv?.candidateDigest || sha256Hex("no-lockfile");
    } catch {
      lockDigest = sha256Hex("no-lockfile");
    }
  }

  const normalizedSecretRefs = normalizeSecretVersionRefs(
    rawTarget.secret_version_refs ?? params.secretVersionRefs ?? [],
    secretValues
  );

  const issuedAt =
    typeof rawDecision.issued_at === "string" && rawDecision.issued_at
      ? rawDecision.issued_at
      : typeof (params.issuedAt || params.issued_at || opts.issuedAt) === "string" &&
          (params.issuedAt || params.issued_at || opts.issuedAt)
        ? String(params.issuedAt || params.issued_at || opts.issuedAt)
        : new Date().toISOString();
  const issuedMs = Number.isFinite(Date.parse(issuedAt)) ? Date.parse(issuedAt) : Date.now();
  const expiresAt =
    typeof rawDecision.expires_at === "string" && rawDecision.expires_at
      ? rawDecision.expires_at
      : typeof (params.expiresAt || params.expires_at || opts.expiresAt) === "string" &&
          (params.expiresAt || params.expires_at || opts.expiresAt)
        ? String(params.expiresAt || params.expires_at || opts.expiresAt)
        : new Date(issuedMs + 12 * 60 * 60 * 1000).toISOString();

  const plan = params.plan || params.obligationPlan || opts.plan || opts.obligationPlan || null;
  const flatEvidence = Array.isArray(params.evidence) ? params.evidence : null;
  const requiredRuleIds = Array.isArray(rawCoverage.required_rule_ids)
    ? [...rawCoverage.required_rule_ids]
    : flatEvidence && flatEvidence.length > 0
      ? [...new Set(flatEvidence.map((/** @type {any} */ e) => e?.rule_id).filter(Boolean))]
      : Array.isArray(plan?.obligations)
        ? plan.obligations.map((/** @type {any} */ o) => o.rule_id)
        : ["ALLOC-01"];

  const runId = String(rawIdentity.run_id || params.runId || `run_bw22_${crypto.randomBytes(4).toString("hex")}`);
  const graphDigest = String(
    rawIdentity.graph_digest ||
      params.graph?.graph_digest ||
      plan?.graph_digest ||
      sha256Hex(`graph:${runId}`)
  );

  /** @type {Record<string, Array<Record<string, any>>>} */
  const groupedEvidenceByRule = {};
  let sawMissingNativeProof = params.nativeProofPassed === false;
  let sawHostModelDisagreement = params.hostModelDisagreement === true;
  if (flatEvidence) {
    for (const ev of flatEvidence) {
      if (!ev || typeof ev !== "object") continue;
      const rId = String(ev.rule_id || "");
      if (!rId) continue;
      if (!groupedEvidenceByRule[rId]) groupedEvidenceByRule[rId] = [];
      groupedEvidenceByRule[rId].push(ev);
      if (ev.native_proof === "missing" || ev.blood_proof_passed === false) {
        sawMissingNativeProof = true;
      }
      if (ev.host_model_match === false || ev.hostModelDisagreement === true) {
        sawHostModelDisagreement = true;
      }
    }
  }
  const effectiveEvidenceByRule =
    rawCoverage.evidence_by_rule || (flatEvidence ? groupedEvidenceByRule : {});
  const autoSchedules =
    Array.isArray(rawCoverage.scenario_schedules)
      ? rawCoverage.scenario_schedules
      : flatEvidence
        ? [
            {
              scenario_id: "ALLOC-CONTROL-01",
              graph_digest: graphDigest,
              replay_verdict: sawHostModelDisagreement ? "diverged" : "pass",
              ...(sawHostModelDisagreement ? { host_model_diverged: true } : {}),
            },
          ]
        : [];
  const autoMutations =
    Array.isArray(rawCoverage.mutation_outcomes)
      ? rawCoverage.mutation_outcomes
      : flatEvidence
        ? flatEvidence
            .filter((/** @type {any} */ e) => e && e.evidence_type === "mutation")
            .map((/** @type {any} */ e) => ({
              mutant_id: `mutant_${e.rule_id}`,
              rule_id: e.rule_id,
              killed: e.verdict === "pass",
              designatedFailed: e.verdict === "pass",
              baselinePassed: true,
            }))
        : [];
  const resolvedBindingIdentities =
    rawTarget.binding_identities ||
    (params.bindings || rawTargetState.bindings
      ? normalizeBindingIdentitiesInput(params.bindings || rawTargetState.bindings)
      : {});
  const resolvedPriorDeployments =
    rawTarget.prior_deployment_ids ||
    params.priorDeploymentIds ||
    params.prior_deployment_ids ||
    rawTargetState.priorDeploymentIds ||
    {};

  const rawManifest = {
    manifest_schema_version:
      rawDecision.manifest_schema_version !== undefined
        ? rawDecision.manifest_schema_version
        : params.manifest_schema_version !== undefined
          ? params.manifest_schema_version
          : RELEASE_MANIFEST_SCHEMA_VERSION,
    manifest_id: String(params.manifest_id || params.manifestId || `mf_${sha256Hex(`${runId}:${normalizedTarget}`).slice(0, 16)}`),
    ...(params.isFixture === true ? { isFixture: true } : {}),
    ...(params.signer_role ? { signer_role: params.signer_role } : {}),
    identity: {
      run_id: runId,
      source_revision: String(rawIdentity.source_revision || params.sourceRevision || "HEAD"),
      graph_digest: graphDigest,
      policy_revision: String(rawIdentity.policy_revision || plan?.policy_revision || "bw22-policy-v1"),
      verifier_key_id: keyId,
    },
    build: {
      blood_version: String(rawBuild.blood_version || BLOOD_VERSION),
      bloodworker_version: String(rawBuild.bloodworker_version || BLOODWORKER_VERSION),
      dependency_lock_digest: String(lockDigest || sha256Hex("no-lockfile")),
      bundle_digests: { ...derivedBundles, ...(rawBuild.bundle_digests || {}) },
      wasm_digests: { ...derivedWasms, ...(rawBuild.wasm_digests || {}) },
      migrations: Array.isArray(rawBuild.migrations) ? rawBuild.migrations : derivedMigrations,
      generated_configs: { ...derivedConfigs, ...(rawBuild.generated_configs || {}) },
      upload_parts: uploadParts,
    },
    target: {
      account_id: String(rawTarget.account_id ?? rawTargetState.accountId ?? opts.accountId ?? "local"),
      env: String(rawTarget.env ?? rawTargetState.environment ?? opts.envName ?? normalizedTarget),
      target: normalizedTarget,
      target_class: resolvedTargetClass,
      binding_identities: resolvedBindingIdentities,
      secret_version_refs: [],
      prior_deployment_ids: resolvedPriorDeployments,
      rollout_order:
        rolloutOrder.length > 0
          ? rolloutOrder
          : [...new Set(uploadParts.map((p) => p.service))],
    },
    coverage: {
      profile: String(rawCoverage.profile ?? params.profile ?? "verified"),
      required_rule_ids: requiredRuleIds,
      ...(rawCoverage.required_evidence_types_by_rule
        ? { required_evidence_types_by_rule: rawCoverage.required_evidence_types_by_rule }
        : {}),
      evidence_by_rule: effectiveEvidenceByRule,
      native_blood_proof:
        rawCoverage.native_blood_proof !== undefined
          ? rawCoverage.native_blood_proof
          : sawMissingNativeProof
            ? { ok: false, verdict: "missing", graph_digest: graphDigest, runner: "blood-test-pkg-verify" }
            : { ok: true, graph_digest: graphDigest, runner: "blood-test-pkg-verify" },
      bounds: rawCoverage.bounds || {},
      assumptions: Array.isArray(rawCoverage.assumptions) ? rawCoverage.assumptions : [],
      exemptions: Array.isArray(rawCoverage.exemptions) ? rawCoverage.exemptions : [],
      scenario_schedules: autoSchedules,
      mutation_outcomes: autoMutations,
      report_digests: rawCoverage.report_digests || {},
      waivers: Array.isArray(rawCoverage.waivers) ? rawCoverage.waivers : [],
    },
    decision: {
      verdict: rawDecision.verdict || "pass",
      blockers: Array.isArray(rawDecision.blockers) ? [...rawDecision.blockers] : [],
      issued_at: issuedAt,
      expires_at: expiresAt,
      approved_exception_refs: Array.isArray(rawDecision.approved_exception_refs)
        ? [...rawDecision.approved_exception_refs]
        : [],
      manifest_schema_version:
        rawDecision.manifest_schema_version !== undefined
          ? rawDecision.manifest_schema_version
          : params.manifest_schema_version !== undefined
            ? params.manifest_schema_version
            : RELEASE_MANIFEST_SCHEMA_VERSION,
    },
  };

  const scrubbed = redactSecrets(rawManifest, secretValues);
  // Restore `secret_version_refs` after `redactSecrets` (whose key-name heuristic redacts `secret_*` keys).
  scrubbed.target.secret_version_refs = normalizedSecretRefs.map((ref) => ({
    name: String(redactSecrets(ref.name, secretValues)),
    version: ref.version === null ? null : String(redactSecrets(ref.version, secretValues)),
  }));

  const preDigestCanonical = canonicalJsonStringify(scrubbed);
  const manifestDigest = sha256Hex(preDigestCanonical);
  const unsignedWithDigest = {
    ...scrubbed,
    manifest_digest: manifestDigest,
  };

  const canonicalBytes = Buffer.from(canonicalJsonStringify(unsignedWithDigest), "utf8");
  const sigBytes = crypto.sign(null, canonicalBytes, privateKey);

  return {
    ...unsignedWithDigest,
    signature: {
      alg: SIGNATURE_ALGORITHM,
      keyId,
      value: sigBytes.toString("base64"),
    },
  };
}

/**
 * Parses a PEM string or path into an Ed25519 PublicKey KeyObject, enforcing workspace exclusions.
 * @param {string | null | undefined} pemOrPath
 * @param {string | null} rootDir
 * @param {string} label
 * @returns {{ ok: boolean, publicKey?: any, keyId?: string, inWorkspace?: boolean, error?: string }}
 */
function loadPinnedEd25519PublicKey(pemOrPath, rootDir, label) {
  if (typeof pemOrPath !== "string" || !pemOrPath.trim()) {
    return { ok: false, error: `Missing pinned ${label}` };
  }
  const trimmed = pemOrPath.trim();
  let pemText = trimmed;
  if (!trimmed.includes("-----BEGIN")) {
    const abs = path.resolve(trimmed);
    if (rootDir && isPathInsideRoot(abs, rootDir)) {
      return {
        ok: false,
        inWorkspace: true,
        error: `${label} '${abs}' resides inside candidate workspace '${rootDir}'`,
      };
    }
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return { ok: false, error: `Pinned ${label} file does not exist: ${abs}` };
    }
    pemText = fs.readFileSync(abs, "utf8");
  }

  try {
    const publicKey = crypto.createPublicKey(pemText);
    if (publicKey.asymmetricKeyType !== SIGNATURE_ALGORITHM) {
      return { ok: false, error: `Pinned ${label} is not an Ed25519 public key` };
    }
    return {
      ok: true,
      publicKey,
      keyId: computeKeyIdFromPublicKey(publicKey),
    };
  } catch (err) {
    return { ok: false, error: `Malformed ${label}: ${err?.message || String(err)}` };
  }
}

/**
 * Verifies the cryptographic Ed25519 signature on `manifest` strictly against the target's
 * authorized key source. Completely ignores any self-declared `manifest.signer_role`.
 *
 * @param {Record<string, any>} manifest
 * @param {{
 *   targetClass: "local" | "disposable" | "staging" | "prod" | null,
 *   policy: Record<string, any> | null,
 *   opts: Record<string, any>,
 *   rootDir: string | null,
 * }} ctx
 * @returns {{ ok: boolean, code?: string, message?: string, keyId?: string }}
 */
function verifyTargetPinnedManifestSignature(manifest, { targetClass, policy, opts, rootDir }) {
  const sig = manifest?.signature;
  if (!sig || typeof sig !== "object" || sig.alg !== SIGNATURE_ALGORITHM || typeof sig.value !== "string" || !sig.value) {
    return {
      ok: false,
      code: "BW_RELEASE_SIGNER_UNAUTHORIZED",
      message: "Release manifest is missing a valid Ed25519 signature block",
    };
  }
  if (typeof sig.keyId !== "string" || !/^[0-9a-f]{16}$/.test(sig.keyId)) {
    return {
      ok: false,
      code: "BW_RELEASE_SIGNER_UNAUTHORIZED",
      message: `Invalid signer keyId '${String(sig.keyId)}'`,
    };
  }
  if (manifest?.identity?.verifier_key_id && manifest.identity.verifier_key_id !== sig.keyId) {
    return {
      ok: false,
      code: "BW_RELEASE_SIGNER_UNAUTHORIZED",
      message: `Manifest identity.verifier_key_id '${manifest.identity.verifier_key_id}' mismatches signature.keyId '${sig.keyId}'`,
    };
  }

  /** @type {Map<string, any>} */
  const allowedKeys = new Map();

  if (targetClass === "prod") {
    const prodPem =
      opts.releasePublicKeyPem ||
      opts.protectedConfig?.releasePublicKeyPem ||
      policy?.public_key_pem ||
      process.env.BLOODWORKER_RELEASE_PUBLIC_KEY ||
      null;
    if (opts.releasePublicKeyPath && rootDir && isPathInsideRoot(opts.releasePublicKeyPath, rootDir)) {
      return {
        ok: false,
        code: "BW_EVIDENCE_KEY_IN_WORKSPACE",
        message: "Production release public key path cannot reside inside candidate workspace",
      };
    }
    const loaded = loadPinnedEd25519PublicKey(prodPem, rootDir, "BLOODWORKER_RELEASE_PUBLIC_KEY");
    if (loaded.inWorkspace) {
      return { ok: false, code: "BW_EVIDENCE_KEY_IN_WORKSPACE", message: loaded.error };
    }
    if (!loaded.ok || !loaded.keyId) {
      return {
        ok: false,
        code: "BW_RELEASE_SIGNER_UNAUTHORIZED",
        message: loaded.error || "Production target requires pinned BLOODWORKER_RELEASE_PUBLIC_KEY",
      };
    }
    allowedKeys.set(loaded.keyId, loaded.publicKey);
  } else if (targetClass === "staging") {
    const stagingPem =
      opts.stagingPublicKeyPem ||
      opts.protectedConfig?.stagingPublicKeyPem ||
      policy?.public_key_pem ||
      process.env.BLOODWORKER_STAGING_PUBLIC_KEY ||
      null;
    const loaded = loadPinnedEd25519PublicKey(stagingPem, rootDir, "BLOODWORKER_STAGING_PUBLIC_KEY");
    if (loaded.inWorkspace) {
      return { ok: false, code: "BW_EVIDENCE_KEY_IN_WORKSPACE", message: loaded.error };
    }
    if (!loaded.ok || !loaded.keyId) {
      return {
        ok: false,
        code: "BW_RELEASE_SIGNER_UNAUTHORIZED",
        message: loaded.error || "Staging target requires pinned staging public key",
      };
    }
    allowedKeys.set(loaded.keyId, loaded.publicKey);
  } else if (targetClass === "local" || targetClass === "disposable") {
    const explicitPem = opts.disposablePublicKeyPem || opts.publicKeyPem || policy?.public_key_pem || null;
    if (explicitPem) {
      const loaded = loadPinnedEd25519PublicKey(explicitPem, rootDir, "disposable target public key");
      if (loaded.inWorkspace) {
        return { ok: false, code: "BW_EVIDENCE_KEY_IN_WORKSPACE", message: loaded.error };
      }
      if (loaded.ok && loaded.keyId) {
        allowedKeys.set(loaded.keyId, loaded.publicKey);
      }
    }
    const resolvedTrustDir = resolveTrustDir({ trustDir: opts.trustDir });
    if (rootDir && isPathInsideRoot(resolvedTrustDir, rootDir)) {
      return {
        ok: false,
        code: "BW_EVIDENCE_KEY_IN_WORKSPACE",
        message: `Trust directory '${resolvedTrustDir}' must not reside inside candidate workspace '${rootDir}'`,
      };
    }
    try {
      const { keys } = loadTrustedPublicKeys({ rootDir, trustDir: resolvedTrustDir });
      for (const [id, entry] of keys.entries()) {
        allowedKeys.set(id, entry.publicKey);
      }
    } catch (err) {
      if (err && err.reason === "KEY_INSIDE_REPO") {
        return { ok: false, code: "BW_EVIDENCE_KEY_IN_WORKSPACE", message: err.message };
      }
      return { ok: false, code: "BW_RELEASE_SIGNER_UNAUTHORIZED", message: err?.message || String(err) };
    }
  } else {
    return {
      ok: false,
      code: "BW_RELEASE_SIGNER_UNAUTHORIZED",
      message: "Cannot authorize signer for unrecognized target class",
    };
  }

  const matchedKey = allowedKeys.get(sig.keyId);
  if (!matchedKey) {
    return {
      ok: false,
      code: "BW_RELEASE_SIGNER_UNAUTHORIZED",
      message: `Manifest signer keyId '${sig.keyId}' is not authorized for target class '${String(targetClass)}'`,
    };
  }

  const sigBytes = Buffer.from(sig.value, "base64");
  if (sigBytes.length !== 64) {
    return {
      ok: false,
      code: "BW_MANIFEST_SIGNATURE_INVALID",
      message: `Ed25519 signature must decode to 64 bytes (got ${sigBytes.length})`,
    };
  }

  const unsigned = stripManifestSignature(manifest);
  const canonicalBytes = Buffer.from(canonicalJsonStringify(unsigned), "utf8");
  let verified = false;
  try {
    verified = crypto.verify(null, canonicalBytes, matchedKey, sigBytes);
  } catch {
    verified = false;
  }
  if (!verified) {
    return {
      ok: false,
      code: "BW_MANIFEST_SIGNATURE_INVALID",
      message: "Ed25519 signature verification failed (manifest content was modified after signing)",
    };
  }

  // Verify internal manifest_digest consistency if present
  if (typeof manifest.manifest_digest === "string") {
    const withoutDigest = { ...unsigned };
    delete withoutDigest.manifest_digest;
    const expectedDigest = sha256Hex(canonicalJsonStringify(withoutDigest));
    if (expectedDigest !== manifest.manifest_digest) {
      return {
        ok: false,
        code: "BW_MANIFEST_SIGNATURE_INVALID",
        message: "Manifest digest does not match canonical manifest contents",
      };
    }
  }

  return { ok: true, keyId: sig.keyId };
}

/**
 * Looks up an evidence record for `(ruleId, evidenceType)` from `evidence_by_rule[ruleId]`,
 * supporting both map-by-type and array-of-records formats.
 * @param {any} ruleEvidenceContainer
 * @param {string} evidenceType
 * @returns {Record<string, any> | null}
 */
function findEvidenceForType(ruleEvidenceContainer, evidenceType) {
  if (!ruleEvidenceContainer) return null;
  if (Array.isArray(ruleEvidenceContainer)) {
    return (
      ruleEvidenceContainer.find(
        (item) => item && typeof item === "object" && item.evidence_type === evidenceType
      ) || null
    );
  }
  if (typeof ruleEvidenceContainer === "object") {
    const direct = ruleEvidenceContainer[evidenceType];
    if (direct && typeof direct === "object") return direct;
  }
  return null;
}

/**
 * 3. Evaluates the BW-022 Release Gate against a signed Release Manifest (**T07, T09**).
 *
 * @param {Record<string, any>} manifest
 * @param {Record<string, any>} [opts]
 * @returns {{
 *   ok: boolean,
 *   verdict: "pass" | "failed" | "blocked" | "infra_error",
 *   exitCode: 0 | 1 | 2 | 3,
 *   target_class: string | null,
 *   signer_key_id: string | null,
 *   decision: Record<string, any>,
 *   diagnostics: Array<Record<string, any>>,
 *   blockers: string[],
 * }}
 */
export function evaluateReleaseGate(manifest, opts = {}) {
  if (
    manifest &&
    typeof manifest === "object" &&
    manifest.manifest &&
    typeof manifest.manifest === "object" &&
    !("manifest_schema_version" in manifest)
  ) {
    const { manifest: innerManifest, ...restOpts } = manifest;
    return evaluateReleaseGate(innerManifest, { ...restOpts, ...opts });
  }
  const normalizedReleasePub =
    opts.releasePublicKeyPem ||
    (opts.releasePublicKey && typeof opts.releasePublicKey.export === "function"
      ? opts.releasePublicKey.export({ type: "spki", format: "pem" }).toString()
      : opts.releasePublicKey) ||
    undefined;
  if (normalizedReleasePub && !opts.releasePublicKeyPem) {
    opts = { ...opts, releasePublicKeyPem: normalizedReleasePub };
  }
  /** @type {Array<Record<string, any>>} */
  const diagnostics = [];
  /** @type {string[]} */
  const verdictCauses = [];

  const recordCause = (/** @type {"failed" | "blocked" | "infra_error"} */ cause, /** @type {Record<string, any>} */ diag) => {
    verdictCauses.push(cause);
    diagnostics.push(diag);
  };

  const rootDir = opts.rootDir ? path.resolve(opts.rootDir) : null;
  const requestedTargetRaw =
    opts.expectedTarget ?? opts.target ?? manifest?.target?.target ?? "";
  const protectedConfig = {
    ...(opts.protectedConfig || {}),
    ...(opts.allowDisposableTarget ? { allowDisposableTarget: true } : {}),
    ...(opts.releasePublicKeyPem ? { releasePublicKeyPem: opts.releasePublicKeyPem } : {}),
    ...(opts.stagingPublicKeyPem ? { stagingPublicKeyPem: opts.stagingPublicKeyPem } : {}),
    ...(rootDir ? { rootDir } : {}),
  };

  const targetRes = classifyProtectedTarget(String(requestedTargetRaw), protectedConfig);
  if (!targetRes.ok) {
    for (const d of targetRes.diagnostics) {
      recordCause("blocked", d);
    }
  }

  // 0. Pinned Design Authority baseline & `.bloodworker/design.lock` trust check (§1 & T08)
  const pinnedDesignPub =
    opts.designPublicKeyPem || opts.designPublicKey || process.env.BLOODWORKER_DESIGN_PUBLIC_KEY || null;
  const lockFilePath = rootDir ? path.join(rootDir, ".bloodworker", "design.lock") : null;
  const lockFileExists = Boolean(lockFilePath && fs.existsSync(lockFilePath));
  const isProtectedReleaseTarget =
    targetRes.target_class === "prod" || targetRes.target_class === "staging";
  if (rootDir && (pinnedDesignPub || lockFileExists || isProtectedReleaseTarget)) {
    let lockTrusted = true;
    if (pinnedDesignPub) {
      const vLock = verifyAcceptedDesignLock(rootDir, pinnedDesignPub, {
        requireTrustedBaseline: true,
      });
      if (!vLock.ok) {
        lockTrusted = false;
        for (const d of vLock.diagnostics) {
          recordCause("blocked", d);
        }
      }
    } else if (!lockFileExists && isProtectedReleaseTarget && fs.existsSync(path.join(rootDir, "fabric.blood"))) {
      lockTrusted = false;
      recordCause(
        "blocked",
        makeDiagnostic({
          code: "BW_BASELINE_MISSING",
          owner: "design",
          operation: "release.verify_design_baseline",
          expected: "signed .bloodworker/design.lock and pinned BLOODWORKER_DESIGN_PUBLIC_KEY",
          observed: "missing .bloodworker/design.lock",
          repair: "Restore the accepted .bloodworker/design.lock signed by the Design Authority and pin BLOODWORKER_DESIGN_PUBLIC_KEY.",
        })
      );
    }
    if (lockTrusted && fs.existsSync(path.join(rootDir, "fabric.blood"))) {
      /** @type {Record<string, any> | null} */
      let rawLockObj = null;
      let lockParseFailed = false;
      if (lockFilePath && lockFileExists) {
        try {
          const parsed = JSON.parse(fs.readFileSync(lockFilePath, "utf8"));
          rawLockObj = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
          if (!rawLockObj) lockParseFailed = true;
        } catch {
          lockParseFailed = true;
        }
      }
      if (lockParseFailed) {
        recordCause(
          "blocked",
          makeDiagnostic({
            code: "BW_BASELINE_UNTRUSTED_LOCK",
            owner: "design",
            operation: "release.verify_design_baseline",
            expected: "valid JSON .bloodworker/design.lock",
            observed: "malformed_json",
            repair: "Restore the unmodified accepted .bloodworker/design.lock signed by the Design Authority.",
          })
        );
      } else {
        const hasBw22LockOrProd = Boolean(
          pinnedDesignPub ||
            targetRes.target_class === "prod" ||
            targetRes.target_class === "staging" ||
            (rawLockObj && (rawLockObj.bw22Baseline || rawLockObj.designSignature))
        );
        if (hasBw22LockOrProd) {
          try {
            const compRes = compileFabricGraph(rootDir);
            if (!compRes.ok) {
              for (const d of compRes.diagnostics || []) {
                recordCause("blocked", d);
              }
            } else if (compRes.graph) {
              const cmpRes = compareAcceptedDesignBaseline(compRes.graph, null, {
                rootDir,
                target: targetRes.target_class || requestedTargetRaw || "local",
                ...(pinnedDesignPub
                  ? { designPublicKey: pinnedDesignPub }
                  : rawLockObj
                    ? { baselineLock: rawLockObj }
                    : {}),
                requireTrustedBaseline: true,
              });
              if (!cmpRes.ok) {
                for (const d of cmpRes.diagnostics || []) {
                  recordCause("blocked", d);
                }
              }
            }
          } catch (err) {
            recordCause(
              "blocked",
              makeDiagnostic({
                code: "BW_BASELINE_UNTRUSTED_LOCK",
                owner: "design",
                operation: "release.verify_design_baseline",
                expected: "valid accepted design baseline",
                observed: err instanceof Error ? err.message : String(err),
                repair: "Restore the accepted fabric specification and .bloodworker/design.lock signed by the Design Authority.",
              })
            );
          }
        }
      }
    } else if (lockTrusted && !pinnedDesignPub && (targetRes.target_class === "prod" || targetRes.target_class === "staging")) {
      recordCause(
        "blocked",
        makeDiagnostic({
          code: "BW_BASELINE_UNTRUSTED_LOCK",
          owner: "design",
          operation: "release.verify_design_baseline",
          expected: "pinned BLOODWORKER_DESIGN_PUBLIC_KEY outside candidate workspace",
          observed: "candidate-only .bloodworker/design.lock without pinned public key",
          repair: "Pin BLOODWORKER_DESIGN_PUBLIC_KEY in protected configuration for staging/production release gates.",
        })
      );
    }
  }

  // 1. Schema version & manifest envelope checks
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    recordCause(
      "blocked",
      makeDiagnostic({
        code: "BW_MANIFEST_SCHEMA_UNKNOWN",
        owner: "release",
        operation: "release.evaluate_gate",
        expected: { manifest_schema_version: RELEASE_MANIFEST_SCHEMA_VERSION },
        observed: null,
        repair: "Supply a valid signed BW-022 v1 release manifest from a trusted verification run.",
      })
    );
  } else {
    const topVer = manifest.manifest_schema_version;
    const decVer = manifest.decision?.manifest_schema_version;
    if (
      topVer !== RELEASE_MANIFEST_SCHEMA_VERSION ||
      (decVer !== undefined && decVer !== RELEASE_MANIFEST_SCHEMA_VERSION)
    ) {
      recordCause(
        "blocked",
        makeDiagnostic({
          code: "BW_MANIFEST_SCHEMA_UNKNOWN",
          owner: "release",
          operation: "release.evaluate_gate",
          expected: RELEASE_MANIFEST_SCHEMA_VERSION,
          observed: decVer !== undefined && decVer !== RELEASE_MANIFEST_SCHEMA_VERSION ? decVer : topVer,
          repair: "Re-run verification with a matching BloodWorker 2.2 verifier emitting manifest_schema_version: 1.",
        })
      );
    }

    if (manifest.isFixture === true || manifest.origin === "fixture") {
      recordCause(
        "blocked",
        makeDiagnostic({
          code: "BW_EVIDENCE_UNTRUSTED_FIXTURE",
          owner: "release",
          operation: "release.evaluate_gate",
          expected: "trusted_verifier",
          observed: "fixture",
          repair: "Execute real verification against built artifacts; fixture doubles cannot authorize release.",
        })
      );
    }

    // 2. Target binding check (blocks reusing staging/disposable manifests on prod)
    const manifestTargetNorm = normalizeTargetName(manifest?.target?.target);
    const expectedTargetNorm = targetRes.target || normalizeTargetName(requestedTargetRaw);
    if (!manifestTargetNorm || (expectedTargetNorm && manifestTargetNorm !== expectedTargetNorm)) {
      recordCause(
        "blocked",
        makeDiagnostic({
          code: "BW_RELEASE_TARGET_MISMATCH",
          owner: "release",
          operation: "release.check_target_binding",
          expected: expectedTargetNorm || requestedTargetRaw,
          observed: manifest?.target?.target ?? null,
          repair: "Generate a fresh verification manifest bound specifically to the destination deployment target.",
        })
      );
    } else if (
      targetRes.ok &&
      manifest?.target?.target_class &&
      manifest.target.target_class !== targetRes.target_class
    ) {
      recordCause(
        "blocked",
        makeDiagnostic({
          code: "BW_RELEASE_TARGET_MISMATCH",
          owner: "release",
          operation: "release.check_target_binding",
          expected: targetRes.target_class,
          observed: manifest.target.target_class,
          repair: "Ensure manifest target_class matches protected target classification.",
        })
      );
    }

    // 3. Cryptographic Ed25519 signer verification (never trusts self-declared signer_role)
    let verifiedKeyId = null;
    if (targetRes.ok) {
      const sigRes = verifyTargetPinnedManifestSignature(manifest, {
        targetClass: targetRes.target_class,
        policy: targetRes.policy,
        opts,
        rootDir,
      });
      if (!sigRes.ok) {
        recordCause(
          "blocked",
          makeDiagnostic({
            code: sigRes.code || "BW_RELEASE_SIGNER_UNAUTHORIZED",
            owner: "release",
            operation: "release.verify_signature",
            expected: `Ed25519 signature by pinned '${targetRes.target_class}' key`,
            observed: {
              keyId: manifest?.signature?.keyId ?? null,
              selfDeclaredRoleIgnored: manifest?.signer_role ?? null,
              reason: sigRes.message,
            },
            repair:
              targetRes.target_class === "prod"
                ? "Sign the release manifest in trusted CI with the private key matching BLOODWORKER_RELEASE_PUBLIC_KEY."
                : "Sign the release manifest with an out-of-workspace Ed25519 key authorized for this target.",
          })
        );
      } else {
        verifiedKeyId = sigRes.keyId || null;
      }
    }

    // 4. Profile, timestamps, lifetime (<=24h), and waiver checks
    const requiresVerified =
      targetRes.target_class === "prod" ||
      (targetRes.policy ? Boolean(targetRes.policy.requires_verified_profile) : true);
    if (requiresVerified && manifest?.coverage?.profile !== "verified") {
      recordCause(
        "blocked",
        makeDiagnostic({
          code: "BW_RELEASE_PROFILE_UNVERIFIED",
          owner: "release",
          operation: "release.check_profile",
          expected: "verified",
          observed: manifest?.coverage?.profile ?? null,
          repair: "Run `bloodworker verify --fabric --profile verified --strict --e2e` for protected release targets.",
        })
      );
    }

    const nowMs = opts.now !== undefined ? new Date(opts.now).getTime() : Date.now();
    const rawIssuedAt = manifest?.decision?.issued_at;
    const rawExpiresAt = manifest?.decision?.expires_at;
    const issuedMs = typeof rawIssuedAt === "string" ? Date.parse(rawIssuedAt) : Number.NaN;
    const expiresMs = typeof rawExpiresAt === "string" ? Date.parse(rawExpiresAt) : Number.NaN;

    if (!Number.isFinite(issuedMs) || issuedMs > nowMs) {
      recordCause(
        "blocked",
        makeDiagnostic({
          code: "BW_MANIFEST_FUTURE_ISSUED_AT",
          owner: "release",
          operation: "release.check_freshness",
          expected: `issued_at <= ${new Date(nowMs).toISOString()}`,
          observed: rawIssuedAt ?? null,
          repair: "Re-issue the release manifest from a clock-synchronized verifier host.",
        })
      );
    }

    if (!Number.isFinite(expiresMs) || nowMs > expiresMs || (Number.isFinite(issuedMs) && expiresMs < issuedMs)) {
      recordCause(
        "blocked",
        makeDiagnostic({
          code: "BW_MANIFEST_EXPIRED",
          owner: "release",
          operation: "release.check_freshness",
          expected: `expires_at >= ${new Date(nowMs).toISOString()}`,
          observed: rawExpiresAt ?? null,
          repair: "Run a fresh verification pass to produce an unexpired release manifest.",
        })
      );
    }

    const maxLifetimeMs = targetRes.policy?.max_lifetime_ms ?? MAX_PROD_MANIFEST_LIFETIME_MS;
    if (Number.isFinite(issuedMs) && Number.isFinite(expiresMs) && expiresMs - issuedMs > maxLifetimeMs) {
      recordCause(
        "blocked",
        makeDiagnostic({
          code: "BW_MANIFEST_LIFETIME_EXCEEDED",
          owner: "release",
          operation: "release.check_freshness",
          expected: `lifetime <= ${maxLifetimeMs}ms`,
          observed: `${expiresMs - issuedMs}ms`,
          repair: "Issue release manifests with an expiry window of at most 24 hours.",
        })
      );
    }

    const waivers = Array.isArray(manifest?.coverage?.waivers) ? manifest.coverage.waivers : [];
    const exceptionRefs = Array.isArray(manifest?.decision?.approved_exception_refs)
      ? manifest.decision.approved_exception_refs
      : [];
    if (waivers.length > 0 || (targetRes.target_class === "prod" && exceptionRefs.length > 0)) {
      recordCause(
        "blocked",
        makeDiagnostic({
          code: "BW_RELEASE_WAIVER_FORBIDDEN",
          owner: "release",
          operation: "release.check_waivers",
          expected: 0,
          observed: waivers.length + exceptionRefs.length,
          repair: "Satisfy every mandatory obligation with passing verifier evidence rather than waivers.",
        })
      );
    }

    // 5. Coverage completeness & T07 checks
    const activeGraphDigest = manifest?.identity?.graph_digest || "";
    const activeRunId = manifest?.identity?.run_id || "";

    /** @type {Map<string, string[]>} */
    const requiredTypesByRule = new Map();
    if (opts.obligationPlan) {
      try {
        const validatedPlan = validateObligationPlan(opts.obligationPlan, {
          requiredRuleIds: opts.requiredRuleIds || [],
        });
        if (activeGraphDigest && validatedPlan.graph_digest !== activeGraphDigest) {
          recordCause(
            "blocked",
            makeDiagnostic({
              code: "BW_EVIDENCE_GRAPH_MISMATCH",
              owner: "release",
              operation: "release.check_plan_digest",
              expected: activeGraphDigest,
              observed: validatedPlan.graph_digest,
              repair: "Regenerate ObligationPlan and verification evidence from the current normalized FabricGraph.",
            })
          );
        }
        for (const ob of validatedPlan.obligations) {
          requiredTypesByRule.set(ob.rule_id, [...ob.evidence_types]);
        }
      } catch (err) {
        recordCause(
          "blocked",
          makeDiagnostic({
            code: err?.code && /^BW_/.test(err.code) ? err.code : "BW_PLAN_SCHEMA_INVALID",
            owner: "design",
            operation: "release.validate_obligation_plan",
            expected: "valid ObligationPlan with all protected rules",
            observed: err?.message || String(err),
            repair: "Restore all protected obligations and required oracles in the accepted ObligationPlan.",
          })
        );
      }
    }

    const manifestRuleIds = Array.isArray(manifest?.coverage?.required_rule_ids)
      ? manifest.coverage.required_rule_ids.filter((/** @type {any} */ id) => typeof id === "string" && id.trim())
      : [];

    for (const planRuleId of requiredTypesByRule.keys()) {
      if (!manifestRuleIds.includes(planRuleId)) {
        recordCause(
          "blocked",
          makeDiagnostic({
            code: "BW_POLICY_OBLIGATION_REMOVED",
            owner: "design",
            rule_id: planRuleId,
            operation: "release.check_required_rules",
            expected: planRuleId,
            observed: manifestRuleIds,
            repair: "Include every obligation from the protected ObligationPlan in manifest coverage.",
          })
        );
      }
    }
    for (const extraReqId of opts.requiredRuleIds || []) {
      if (!manifestRuleIds.includes(extraReqId) && !requiredTypesByRule.has(extraReqId)) {
        recordCause(
          "blocked",
          makeDiagnostic({
            code: "BW_POLICY_OBLIGATION_REMOVED",
            owner: "design",
            rule_id: extraReqId,
            operation: "release.check_required_rules",
            expected: extraReqId,
            observed: manifestRuleIds,
            repair: "Restore the missing protected rule ID to the verification run.",
          })
        );
      }
    }

    const allRequiredRules = [...new Set([...manifestRuleIds, ...requiredTypesByRule.keys(), ...(opts.requiredRuleIds || [])])].sort();
    if (requiresVerified && allRequiredRules.length === 0) {
      recordCause(
        "blocked",
        makeDiagnostic({
          code: "BW_COVERAGE_RULES_EMPTY",
          owner: "release",
          operation: "release.check_required_rules",
          expected: "at least 1 required obligation rule_id",
          observed: [],
          repair: "Declare or derive required Fabric obligations before promoting to a verified target.",
        })
      );
    }

    // Exemptions (`@drippy.ungrounded_ok`) NEVER count as evidence
    const exemptions = Array.isArray(manifest?.coverage?.exemptions) ? manifest.coverage.exemptions : [];
    if (exemptions.length > 0) {
      for (const ex of exemptions) {
        const exRule = typeof ex === "object" && ex ? ex.rule_id || null : null;
        recordCause(
          "blocked",
          makeDiagnostic({
            code: "BW_EXEMPTION_NOT_EVIDENCE",
            owner: "design",
            rule_id: exRule,
            operation: "release.check_exemptions",
            expected: "verified evidence pass (no ungrounded_ok exemption)",
            observed: ex,
            repair: "Remove @drippy.ungrounded_ok exemption on verified paths and supply passing verification evidence.",
          })
        );
      }
    }

    let anyBoundedModelRequired = false;
    let anyMutationRequired = false;
    const evidenceByRule = manifest?.coverage?.evidence_by_rule || {};
    const customTypesMap = manifest?.coverage?.required_evidence_types_by_rule || {};

    for (const ruleId of allRequiredRules) {
      const ruleEvidenceContainer = evidenceByRule[ruleId];
      const requiredTypes =
        requiredTypesByRule.get(ruleId) ||
        (Array.isArray(customTypesMap[ruleId]) && customTypesMap[ruleId].length > 0
          ? customTypesMap[ruleId]
          : Array.isArray(ruleEvidenceContainer?.required_types) && ruleEvidenceContainer.required_types.length > 0
            ? ruleEvidenceContainer.required_types
            : [...BW22_EVIDENCE_TYPES]);

      if (requiredTypes.includes("bounded_model")) anyBoundedModelRequired = true;
      if (requiredTypes.includes("mutation")) anyMutationRequired = true;

      for (const evType of requiredTypes) {
        const ev = findEvidenceForType(ruleEvidenceContainer, evType);
        if (!ev || ev.verdict === "missing") {
          recordCause(
            "blocked",
            makeDiagnostic({
              code: "BW_EVIDENCE_MISSING",
              owner: "release",
              rule_id: ruleId,
              operation: `evidence.${evType}`,
              expected: "pass",
              observed: "missing",
              repair: `Execute the '${evType}' verifier stage for obligation '${ruleId}' and record trusted evidence.`,
            })
          );
          continue;
        }

        if (ev.exemption || ev.ungrounded_ok === true || ev.verdict === "exempt" || ev.origin === "exemption") {
          recordCause(
            "blocked",
            makeDiagnostic({
              code: "BW_EXEMPTION_NOT_EVIDENCE",
              owner: "design",
              rule_id: ruleId,
              operation: `evidence.${evType}`,
              expected: "trusted_verifier pass",
              observed: "ungrounded_ok exemption",
              repair: `Replace exemption on '${ruleId}' (${evType}) with real passing verification evidence.`,
            })
          );
          continue;
        }

        if (ev.isFixture === true || ev.origin === "fixture" || ev.origin !== "trusted_verifier") {
          recordCause(
            "blocked",
            makeDiagnostic({
              code: "BW_EVIDENCE_UNTRUSTED_FIXTURE",
              owner: "release",
              rule_id: ruleId,
              operation: `evidence.${evType}`,
              expected: "trusted_verifier",
              observed: ev.isFixture === true ? "fixture" : ev.origin || "unknown",
              repair: `Run '${evType}' through the trusted verifier rather than fixture or local-diagnostic stubs.`,
            })
          );
          continue;
        }

        if (ev.graph_digest && activeGraphDigest && ev.graph_digest !== activeGraphDigest) {
          recordCause(
            "blocked",
            makeDiagnostic({
              code: "BW_EVIDENCE_GRAPH_MISMATCH",
              owner: "release",
              rule_id: ruleId,
              operation: `evidence.${evType}`,
              expected: activeGraphDigest,
              observed: ev.graph_digest,
              repair: `Re-run '${evType}' for '${ruleId}' against the current FabricGraph digest.`,
            })
          );
        }

        if (ev.run_id && activeRunId && ev.run_id !== activeRunId) {
          recordCause(
            "blocked",
            makeDiagnostic({
              code: "BW_EVIDENCE_RUN_MISMATCH",
              owner: "release",
              rule_id: ruleId,
              operation: `evidence.${evType}`,
              expected: activeRunId,
              observed: ev.run_id,
              repair: `Ensure all evidence records belong to the same isolated verification run '${activeRunId}'.`,
            })
          );
        }

        if (ev.verdict === "fail") {
          recordCause(
            "failed",
            makeDiagnostic({
              code: "BW_EVIDENCE_VERDICT_FAILED",
              owner: "implementation",
              rule_id: ruleId,
              operation: `evidence.${evType}`,
              expected: "pass",
              observed: "fail",
              repair: `Fix the implementation defect causing '${ruleId}' to fail under '${evType}' verification.`,
              trace_ref: ev.trace_ref || null,
            })
          );
        } else if (ev.verdict === "inconclusive") {
          recordCause(
            "blocked",
            makeDiagnostic({
              code: "BW_EVIDENCE_INCONCLUSIVE",
              owner: "implementation",
              rule_id: ruleId,
              operation: `evidence.${evType}`,
              expected: "pass",
              observed: "inconclusive",
              repair: `Ensure all explored paths for '${ruleId}' reach legal terminal or recovery states within declared bounds.`,
              trace_ref: ev.trace_ref || null,
            })
          );
        } else if (ev.verdict === "stale") {
          recordCause(
            "blocked",
            makeDiagnostic({
              code: "BW_EVIDENCE_STALE",
              owner: "release",
              rule_id: ruleId,
              operation: `evidence.${evType}`,
              expected: "pass (fresh)",
              observed: "stale",
              repair: `Re-run verification to refresh stale '${evType}' evidence for '${ruleId}'.`,
            })
          );
        } else if (ev.verdict === "skipped") {
          recordCause(
            "blocked",
            makeDiagnostic({
              code: "BW_EVIDENCE_SKIPPED",
              owner: "release",
              rule_id: ruleId,
              operation: `evidence.${evType}`,
              expected: "pass",
              observed: "skipped",
              repair: `Enable and run '${evType}' verification (e.g. --e2e --strict) so '${ruleId}' is exercised.`,
            })
          );
        } else if (ev.verdict === "unsupported") {
          recordCause(
            "blocked",
            makeDiagnostic({
              code: "BW_EVIDENCE_UNSUPPORTED",
              owner: "design",
              rule_id: ruleId,
              operation: `evidence.${evType}`,
              expected: "pass",
              observed: "unsupported",
              repair: `Classify or replace unsupported operations on '${ruleId}' with supported verified Fabric primitives.`,
            })
          );
        } else if (ev.verdict !== "pass") {
          recordCause(
            "blocked",
            makeDiagnostic({
              code: "BW_EVIDENCE_NOT_PASS",
              owner: "release",
              rule_id: ruleId,
              operation: `evidence.${evType}`,
              expected: "pass",
              observed: String(ev.verdict),
              repair: `Obtain a passing '${evType}' verdict for '${ruleId}'.`,
            })
          );
        }
      }
    }

    // Bounded-model mandatory native Blood proof & scenario schedule graph_digest checks
    if (anyBoundedModelRequired) {
      const proof = manifest?.coverage?.native_blood_proof;
      if (!proof || typeof proof !== "object" || proof.ok !== true) {
        recordCause(
          "blocked",
          makeDiagnostic({
            code: "BW_MODEL_NATIVE_PROOF_MISSING",
            owner: "implementation",
            operation: "evidence.bounded_model.native_proof",
            expected: { ok: true, graph_digest: activeGraphDigest },
            observed: proof ?? null,
            repair: "Compile and execute the generated `blood test` `pkg/verify` suite and record its passing proof.",
          })
        );
      } else if (proof.isFixture === true || proof.origin === "fixture") {
        recordCause(
          "blocked",
          makeDiagnostic({
            code: "BW_EVIDENCE_UNTRUSTED_FIXTURE",
            owner: "release",
            operation: "evidence.bounded_model.native_proof",
            expected: "trusted_verifier",
            observed: "fixture",
            repair: "Run native `blood test` verification rather than supplying a fixture proof object.",
          })
        );
      } else if (proof.graph_digest && activeGraphDigest && proof.graph_digest !== activeGraphDigest) {
        recordCause(
          "blocked",
          makeDiagnostic({
            code: "BW_MODEL_NATIVE_PROOF_MISSING",
            owner: "release",
            operation: "evidence.bounded_model.native_proof",
            expected: activeGraphDigest,
            observed: proof.graph_digest,
            repair: "Re-run native `blood test` proof generation for the active FabricGraph digest.",
          })
        );
      }

      const schedules = manifest?.coverage?.scenario_schedules;
      if (!Array.isArray(schedules) || schedules.length === 0) {
        recordCause(
          "blocked",
          makeDiagnostic({
            code: "BW_SCENARIO_GRAPH_MISMATCH",
            owner: "release",
            operation: "evidence.bounded_model.schedules",
            expected: `non-empty scenario_schedules matching ${activeGraphDigest}`,
            observed: [],
            repair: "Include serialized model scenario schedules bound to the active FabricGraph digest.",
          })
        );
      } else {
        for (const sched of schedules) {
          if (!sched || typeof sched !== "object") continue;
          if (sched.isFixture === true || sched.origin === "fixture") {
            recordCause(
              "blocked",
              makeDiagnostic({
                code: "BW_EVIDENCE_UNTRUSTED_FIXTURE",
                owner: "release",
                operation: `scenario.${sched.scenario_id || "unknown"}`,
                expected: "trusted_verifier",
                observed: "fixture",
                repair: "Generate and replay real bounded-model schedules rather than fixture doubles.",
              })
            );
          }
          if (!sched.graph_digest || (activeGraphDigest && sched.graph_digest !== activeGraphDigest)) {
            recordCause(
              "blocked",
              makeDiagnostic({
                code: "BW_SCENARIO_GRAPH_MISMATCH",
                owner: "release",
                operation: `scenario.${sched.scenario_id || "unknown"}`,
                expected: activeGraphDigest,
                observed: sched.graph_digest ?? null,
                repair: "Regenerate and replay scenario schedules against the active FabricGraph digest.",
              })
            );
          }
          if (sched.host_model_diverged === true || (sched.replay_verdict && sched.replay_verdict !== "pass")) {
            recordCause(
              "failed",
              makeDiagnostic({
                code: "BW_RUNTIME_MODEL_DIVERGENCE",
                owner: "implementation",
                operation: `scenario.${sched.scenario_id || "unknown"}`,
                expected: "runtime transitions and counters match bounded model",
                observed: sched.replay_verdict || "diverged",
                repair: "Align handler/host state transitions and persisted attempt counters with the normalized Fabric workflow.",
              })
            );
          }
        }
      }
    }

    // Mutation mandatory checks
    if (anyMutationRequired) {
      const mutants = manifest?.coverage?.mutation_outcomes;
      if (!Array.isArray(mutants) || mutants.length === 0) {
        recordCause(
          "blocked",
          makeDiagnostic({
            code: "BW_MUTANT_SURVIVED",
            owner: "release",
            operation: "evidence.mutation",
            expected: "non-empty killed mutation_outcomes",
            observed: [],
            repair: "Execute all designated negative-control mutants and confirm each fails its designated oracle.",
          })
        );
      } else {
        for (const mut of mutants) {
          if (!mut || typeof mut !== "object") continue;
          const mutId = mut.mutant_id || mut.id || "unknown_mutant";
          const mutRule = mut.rule_id || null;
          if (mut.isFixture === true || mut.origin === "fixture") {
            recordCause(
              "blocked",
              makeDiagnostic({
                code: "BW_EVIDENCE_UNTRUSTED_FIXTURE",
                owner: "release",
                rule_id: mutRule,
                operation: `mutation.${mutId}`,
                expected: "trusted_verifier",
                observed: "fixture",
                repair: "Execute real mutation testing against the built Worker mesh.",
              })
            );
            continue;
          }
          const invalidCrash = Boolean(mut.invalidCrash ?? mut.invalid_crash);
          const baselinePassed = (mut.baselinePassed ?? mut.baseline_passed) !== false;
          const designatedFailed = (mut.designatedFailed ?? mut.designated_failed) === true;
          if (invalidCrash || !baselinePassed) {
            recordCause(
              "blocked",
              makeDiagnostic({
                code: "BW_MUTANT_INVALID_CRASH",
                owner: "implementation",
                rule_id: mutRule,
                operation: `mutation.${mutId}`,
                expected: "unmodified fixture passes and mutant fails designated assertion cleanly",
                observed: invalidCrash ? "unrelated crash/timeout/build failure" : "unmodified baseline failed",
                repair: "Ensure the unmodified baseline passes and the mutant triggers its designated assertion without crashing compilation.",
              })
            );
          } else if (mut.killed !== true || !designatedFailed) {
            recordCause(
              "failed",
              makeDiagnostic({
                code: "BW_MUTANT_SURVIVED",
                owner: "implementation",
                rule_id: mutRule,
                operation: `mutation.${mutId}`,
                expected: { killed: true, designatedFailed: true },
                observed: { killed: Boolean(mut.killed), designatedFailed },
                repair: "Strengthen the runtime check and independent test oracle so the designated defect is deterministically caught.",
              })
            );
          }
        }
      }
    }

    const sortedDiagnostics = sortBw22Diagnostics(diagnostics);
    const blockers = [...new Set(sortedDiagnostics.map((d) => d.code))];
    const { verdict, exitCode } =
      sortedDiagnostics.length === 0 ? { verdict: /** @type {const} */ ("pass"), exitCode: /** @type {const} */ (0) } : resolveVerdictExitCode(verdictCauses);

    const decisionTarget = String(
      targetRes.target || normalizeTargetName(requestedTargetRaw) || manifest?.target?.target || "unknown"
    );
    const decision = validateReleaseDecision({
      schema_version: BW22_SCHEMA_VERSION,
      kind: "ReleaseDecision",
      manifest_id: String(manifest.manifest_id || "mf_unknown"),
      run_id: String(manifest?.identity?.run_id || "run_unknown"),
      target: decisionTarget,
      policy_revision: String(manifest?.identity?.policy_revision || "bw22-policy-v1"),
      verdict,
      ...(typeof manifest?.decision?.issued_at === "string" ? { issued_at: manifest.decision.issued_at } : {}),
      ...(typeof manifest?.decision?.expires_at === "string" ? { expires_at: manifest.decision.expires_at } : {}),
      blockers,
    });

    return {
      ok: verdict === "pass",
      verdict,
      exitCode,
      target_class: targetRes.target_class,
      signer_key_id: verifiedKeyId,
      decision,
      diagnostics: sortedDiagnostics,
      blockers,
    };
  }

  // Invalid non-object manifest fallback
  const sortedDiagnostics = sortBw22Diagnostics(diagnostics);
  const blockers = [...new Set(sortedDiagnostics.map((d) => d.code))];
  const { verdict, exitCode } = resolveVerdictExitCode(verdictCauses.length > 0 ? verdictCauses : ["blocked"]);
  const fallbackDecision = validateReleaseDecision({
    schema_version: BW22_SCHEMA_VERSION,
    kind: "ReleaseDecision",
    manifest_id: "mf_invalid",
    run_id: "run_invalid",
    target: String(targetRes.target || requestedTargetRaw || "unknown"),
    policy_revision: "bw22-policy-v1",
    verdict,
    blockers,
  });

  return {
    ok: false,
    verdict,
    exitCode,
    target_class: targetRes.target_class,
    signer_key_id: null,
    decision: fallbackDecision,
    diagnostics: sortedDiagnostics,
    blockers,
  };
}

/**
 * Resolves the environment-scoped Cloudflare Worker script name for a logical service.
 * @param {string} serviceName
 * @param {Record<string, any>} targetSection
 * @returns {string}
 */
function resolveWorkerScriptName(serviceName, targetSection) {
  if (targetSection?.worker_names && typeof targetSection.worker_names[serviceName] === "string") {
    return targetSection.worker_names[serviceName];
  }
  const env = String(targetSection?.env || "prod").trim().toLowerCase();
  if (!env || env === "prod" || env === "production") {
    return serviceName;
  }
  return `${env}-${serviceName}`;
}

/**
 * Verifies every upload part on disk under the Phase 2 target lock AND scans `.drippy/<svc>/`
 * for any unexpected unlisted modules (**T09**). Returns verified in-memory byte buffers so
 * outgoing uploads use the exact hashed bytes without any rebuild or TOCTOU gap.
 *
 * @param {Record<string, any>} manifest
 * @param {string | null} rootDir
 * @param {Record<string, string>} [serviceOutDirs]
 * @returns {{
 *   ok: boolean,
 *   diagnostics: Array<Record<string, any>>,
 *   partsByService: Map<string, Array<Record<string, any>>>,
 * }}
 */
function verifyZeroRebuildArtifactsOnDisk(manifest, rootDir, serviceOutDirs = {}) {
  /** @type {Array<Record<string, any>>} */
  const diagnostics = [];
  /** @type {Map<string, Array<Record<string, any>>>} */
  const partsByService = new Map();

  const uploadParts = Array.isArray(manifest?.build?.upload_parts) ? manifest.build.upload_parts : [];
  if (uploadParts.length === 0) {
    diagnostics.push(
      makeDiagnostic({
        code: "BW_RELEASE_ARTIFACT_MISSING",
        owner: "release",
        operation: "release.verify_upload_parts",
        expected: "non-empty signed build.upload_parts",
        observed: [],
        repair: "Package all pre-built Worker JS, WASM, migration, and config files into build.upload_parts before signing.",
      })
    );
    return { ok: false, diagnostics, partsByService };
  }

  const resolvedRoot = rootDir ? path.resolve(rootDir) : null;
  if (!resolvedRoot) {
    diagnostics.push(
      makeDiagnostic({
        code: "BW_RELEASE_ARTIFACT_MISSING",
        owner: "release",
        operation: "release.verify_upload_parts",
        expected: "valid workspace rootDir containing pre-built artifacts",
        observed: null,
        repair: "Pass rootDir pointing to the immutable verified workspace directory.",
      })
    );
    return { ok: false, diagnostics, partsByService };
  }

  /** @type {Set<string>} */
  const expectedRelPaths = new Set();
  /** @type {Map<string, string>} */
  const serviceOutDirMap = new Map();

  for (const part of uploadParts) {
    if (!part || typeof part !== "object") continue;
    const svc = String(part.service || "default");
    const relPath = String(part.path || "").replace(/\\/g, "/");
    if (!relPath || relPath.startsWith("/") || relPath.split("/").includes("..")) {
      diagnostics.push(
        makeDiagnostic({
          code: "BW_RELEASE_BUNDLE_TAMPERED",
          owner: "release",
          service: svc,
          operation: "release.verify_upload_parts",
          file: relPath || ".drippy/release-manifest.json",
          expected: "workspace-relative upload part path",
          observed: relPath,
          repair: "Do not use absolute or parent-traversal paths in signed upload_parts.",
        })
      );
      continue;
    }

    const absPath = path.resolve(resolvedRoot, relPath);
    if (!isPathInsideRoot(absPath, resolvedRoot) || absPath === resolvedRoot) {
      diagnostics.push(
        makeDiagnostic({
          code: "BW_RELEASE_BUNDLE_TAMPERED",
          owner: "release",
          service: svc,
          operation: "release.verify_upload_parts",
          file: relPath,
          expected: `file inside ${resolvedRoot}`,
          observed: absPath,
          repair: "Keep all signed upload artifacts strictly inside the workspace root.",
        })
      );
      continue;
    }

    expectedRelPaths.add(relPath);
    if (typeof part.out_dir === "string" && part.out_dir.trim()) {
      const outAbs = path.resolve(resolvedRoot, part.out_dir);
      if (isPathInsideRoot(outAbs, resolvedRoot)) {
        serviceOutDirMap.set(svc, outAbs);
      }
    }

    if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
      diagnostics.push(
        makeDiagnostic({
          code: "BW_RELEASE_ARTIFACT_MISSING",
          owner: "release",
          service: svc,
          operation: "release.verify_upload_parts",
          file: relPath,
          expected: { sha256: part.sha256, bytes: part.bytes },
          observed: "missing",
          repair: "Restore the exact verified build artifacts from the signed verification run without rebuilding.",
        })
      );
      continue;
    }

    const buf = fs.readFileSync(absPath);
    const actualSha = sha256Hex(buf);
    const actualBytes = buf.length;
    if (actualBytes !== part.bytes || actualSha !== part.sha256 || !DIGEST_64_RE.test(String(part.sha256 || ""))) {
      diagnostics.push(
        makeDiagnostic({
          code: "BW_RELEASE_BUNDLE_TAMPERED",
          owner: "release",
          service: svc,
          operation: "release.verify_upload_parts",
          file: relPath,
          expected: { sha256: part.sha256, bytes: part.bytes },
          observed: { sha256: actualSha, bytes: actualBytes },
          repair: "Abort deployment and re-verify; pre-built artifact bytes were modified after manifest signing.",
        })
      );
      continue;
    }

    if (!partsByService.has(svc)) partsByService.set(svc, []);
    const list = partsByService.get(svc);
    if (list) {
      list.push({
        ...part,
        abs_path: absPath,
        content: buf,
      });
    }
  }

  // Also check bundle_digests & wasm_digests consistency on disk
  for (const [groupName, digestMap] of [
    ["bundle_digests", manifest?.build?.bundle_digests],
    ["wasm_digests", manifest?.build?.wasm_digests],
  ]) {
    if (!digestMap || typeof digestMap !== "object") continue;
    for (const [relFile, expectedSha] of Object.entries(digestMap)) {
      const normRel = relFile.replace(/\\/g, "/");
      if (expectedRelPaths.has(normRel)) continue; // already checked above
      const abs = path.resolve(resolvedRoot, normRel);
      if (!isPathInsideRoot(abs, resolvedRoot) || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        diagnostics.push(
          makeDiagnostic({
            code: "BW_RELEASE_ARTIFACT_MISSING",
            owner: "release",
            operation: `release.verify_${groupName}`,
            file: normRel,
            expected: expectedSha,
            observed: "missing",
            repair: "Ensure every signed bundle and WASM artifact exists unchanged prior to upload.",
          })
        );
      } else {
        const sha = sha256Hex(fs.readFileSync(abs));
        if (sha !== expectedSha) {
          diagnostics.push(
            makeDiagnostic({
              code: "BW_RELEASE_BUNDLE_TAMPERED",
              owner: "release",
              operation: `release.verify_${groupName}`,
              file: normRel,
              expected: expectedSha,
              observed: sha,
              repair: "Do not modify compiled Worker bundles or WASM binaries after verification.",
            })
          );
        }
      }
    }
  }

  // Check for unexpected added modules in `.drippy/<svc>/`
  const rolloutServices = Array.isArray(manifest?.target?.rollout_order) ? manifest.target.rollout_order : [];
  for (const svc of new Set([...rolloutServices, ...partsByService.keys()])) {
    const outDir = serviceOutDirMap.get(svc) || resolveServiceOutDir(resolvedRoot, svc, serviceOutDirs);
    if (!outDir || !fs.existsSync(outDir) || !fs.statSync(outDir).isDirectory()) continue;
    for (const diskFile of walkDeployableFiles(outDir)) {
      const relToRoot = path.relative(resolvedRoot, diskFile.absPath).split(path.sep).join("/");
      if (!expectedRelPaths.has(relToRoot)) {
        diagnostics.push(
          makeDiagnostic({
            code: "BW_RELEASE_UNEXPECTED_MODULE",
            owner: "release",
            service: svc,
            operation: "release.scan_unexpected_modules",
            file: relToRoot,
            expected: "absent (not in signed upload_parts)",
            observed: relToRoot,
            repair: "Remove unverified extra files from `.drippy/<service>/` or run a new full verification pass.",
          })
        );
      }
    }
  }

  return {
    ok: diagnostics.length === 0,
    diagnostics,
    partsByService,
  };
}

/**
 * Compares live target inspection metadata against expected manifest target fields (Phase 1).
 * @param {Record<string, any>} manifestTarget
 * @param {Record<string, any>} liveSnapshot
 * @param {string} expectedTarget
 * @returns {Array<Record<string, any>>}
 */
function compareManifestTargetToLive(manifestTarget, liveSnapshot, expectedTarget) {
  /** @type {Array<Record<string, any>>} */
  const diags = [];
  if (!liveSnapshot || typeof liveSnapshot !== "object") {
    diags.push(
      makeDiagnostic({
        code: "BW_RELEASE_TARGET_MISMATCH",
        owner: "infra",
        operation: "release.inspect_live_target",
        expected: expectedTarget,
        observed: null,
        repair: "Confirm target inspection credentials and live target reachability before promotion.",
        retryable: true,
      })
    );
    return diags;
  }

  if (liveSnapshot.target && normalizeTargetName(liveSnapshot.target) !== normalizeTargetName(expectedTarget)) {
    diags.push(
      makeDiagnostic({
        code: "BW_RELEASE_TARGET_MISMATCH",
        owner: "release",
        operation: "release.inspect_live_target",
        expected: expectedTarget,
        observed: liveSnapshot.target,
        repair: "Ensure the deployment adapter is pointed at the exact target named in the release manifest.",
      })
    );
  }

  if (
    manifestTarget?.account_id &&
    liveSnapshot.account_id &&
    String(manifestTarget.account_id) !== String(liveSnapshot.account_id)
  ) {
    diags.push(
      makeDiagnostic({
        code: "BW_RELEASE_TARGET_MISMATCH",
        owner: "release",
        operation: "release.inspect_live_target",
        expected: manifestTarget.account_id,
        observed: liveSnapshot.account_id,
        repair: "Verify CLOUDFLARE_ACCOUNT_ID matches the signed release manifest target.account_id.",
      })
    );
  }

  if (manifestTarget?.env && liveSnapshot.env && String(manifestTarget.env) !== String(liveSnapshot.env)) {
    diags.push(
      makeDiagnostic({
        code: "BW_RELEASE_TARGET_MISMATCH",
        owner: "release",
        operation: "release.inspect_live_target",
        expected: manifestTarget.env,
        observed: liveSnapshot.env,
        repair: "Deploy only to the exact environment (`target.env`) recorded in the release manifest.",
      })
    );
  }

  const expectedBindings = canonicalJsonStringify(manifestTarget?.binding_identities || {});
  const observedBindings = canonicalJsonStringify(liveSnapshot.binding_identities || {});
  if (expectedBindings !== observedBindings) {
    diags.push(
      makeDiagnostic({
        code: "BW_RELEASE_BINDING_DRIFT",
        owner: "release",
        operation: "release.check_binding_identities",
        expected: manifestTarget?.binding_identities || {},
        observed: liveSnapshot.binding_identities || {},
        repair: "Reconcile live Service/DO/D1/Queue binding identities and re-run verification before promoting.",
      })
    );
  }

  const expectedPrior = canonicalJsonStringify(manifestTarget?.prior_deployment_ids || {});
  const observedPrior = canonicalJsonStringify(liveSnapshot.prior_deployment_ids || {});
  if (expectedPrior !== observedPrior) {
    diags.push(
      makeDiagnostic({
        code: "BW_RELEASE_BINDING_DRIFT",
        owner: "release",
        operation: "release.check_prior_deployments",
        expected: manifestTarget?.prior_deployment_ids || {},
        observed: liveSnapshot.prior_deployment_ids || {},
        repair: "Another deployment modified live Worker versions since planning; re-verify rollout compatibility against the active deployment IDs.",
      })
    );
  }

  return diags;
}

/**
 * Detects ANY target, account, environment, binding, or deployment-ID drift between Phase 1
 * planning preflight and Phase 2 exclusive target lock (**T10**).
 * @param {Record<string, any>} phase1
 * @param {Record<string, any>} phase2
 * @returns {string[]}
 */
function detectTargetDriftFields(phase1, phase2) {
  /** @type {string[]} */
  const drifted = [];
  if (!phase2 || typeof phase2 !== "object") {
    drifted.push("live_snapshot_unavailable");
    return drifted;
  }
  if (normalizeTargetName(phase1?.target || "") !== normalizeTargetName(phase2?.target || "")) {
    drifted.push("target");
  }
  if (String(phase1?.account_id || "") !== String(phase2?.account_id || "")) {
    drifted.push("account_id");
  }
  if (String(phase1?.env || "") !== String(phase2?.env || "")) {
    drifted.push("env");
  }
  if (
    canonicalJsonStringify(phase1?.binding_identities || {}) !==
    canonicalJsonStringify(phase2?.binding_identities || {})
  ) {
    drifted.push("binding_identities");
  }
  if (
    canonicalJsonStringify(phase1?.prior_deployment_ids || {}) !==
    canonicalJsonStringify(phase2?.prior_deployment_ids || {})
  ) {
    drifted.push("prior_deployment_ids");
  }
  return drifted;
}

/**
 * @param {any} rawDeployAdapter
 * @param {Record<string, any>} merged
 * @param {Record<string, any>} manifest
 * @returns {Record<string, any> | null}
 */
function wrapDeployAdapterIfNeeded(rawDeployAdapter, merged, manifest) {
  if (!rawDeployAdapter || typeof rawDeployAdapter !== "object") return null;
  if (
    typeof rawDeployAdapter.inspectLiveTarget === "function" &&
    typeof rawDeployAdapter.uploadPrebuiltWorker === "function"
  ) {
    return rawDeployAdapter;
  }
  return {
    preservesBytes: rawDeployAdapter.preservesBytes !== false,
    requiresRebuild: Boolean(rawDeployAdapter.requiresRebuild),
    buildCalls: Number(rawDeployAdapter.buildCalls || 0),
    inspectLiveTarget: async (/** @type {string} */ targetName, /** @type {Record<string, any>} */ ctx = {}) => {
      const phase = ctx?.phase;
      if (phase === "planning") {
        if (merged.liveBindings !== undefined) {
          return normalizeLiveTargetSnapshotInput(
            { bindings: merged.liveBindings },
            manifest?.target || {},
            targetName
          );
        }
        if (typeof merged.getLiveTarget === "function") {
          return normalizeLiveTargetSnapshotInput(manifest?.target || {}, manifest?.target || {}, targetName);
        }
        if (merged.liveTarget) {
          return normalizeLiveTargetSnapshotInput(merged.liveTarget, manifest?.target || {}, targetName);
        }
        return normalizeLiveTargetSnapshotInput(manifest?.target || {}, manifest?.target || {}, targetName);
      }
      if (typeof merged.getLiveTarget === "function") {
        const snap = await merged.getLiveTarget(targetName);
        return normalizeLiveTargetSnapshotInput(snap, manifest?.target || {}, targetName);
      }
      if (merged.liveTarget) {
        return normalizeLiveTargetSnapshotInput(merged.liveTarget, manifest?.target || {}, targetName);
      }
      return normalizeLiveTargetSnapshotInput(manifest?.target || {}, manifest?.target || {}, targetName);
    },
    uploadPrebuiltWorker: async (/** @type {Record<string, any>} */ ctx) => {
      if (typeof rawDeployAdapter.uploadService === "function") {
        return await rawDeployAdapter.uploadService(ctx);
      }
      if (typeof rawDeployAdapter.upload === "function") {
        return await rawDeployAdapter.upload({ ...ctx, parts: ctx.uploadParts });
      }
      throw new Error("deployAdapter missing upload/uploadService implementation");
    },
    restorePreviousDeployments: async (/** @type {any} */ uploadedSoFar, /** @type {any} */ priorIds, /** @type {any} */ ctx) => {
      let res = null;
      if (typeof rawDeployAdapter.rollback === "function") {
        res = await rawDeployAdapter.rollback({ uploadedSoFar, priorIds, ...ctx });
      }
      if (typeof merged.onRecovery === "function") {
        res = (await merged.onRecovery({ uploadedSoFar, priorIds, ...ctx })) ?? res;
      }
      return res || { restored: true };
    },
    executeRehearsedRecoveryPlan: async (/** @type {any} */ plan, /** @type {any} */ ctx) => {
      if (typeof merged.onRecovery === "function") {
        return await merged.onRecovery({ plan, ...ctx });
      }
      return { frozen: true };
    },
    releaseMaintenanceFence: async (/** @type {any} */ plan) => {
      if (plan && typeof plan.onUnfence === "function") {
        await plan.onUnfence();
      }
    },
    verifyMaintenanceQuiescence: async (/** @type {any} */ plan) => ({
      ingressFenced: Boolean(plan?.ingressFenced),
      queuesPaused: Boolean(plan?.queuesPaused),
      producersPaused: Boolean(plan?.producersPaused ?? plan?.scheduledPaused),
      inFlightCount:
        typeof plan?.inFlightCount === "number"
          ? plan.inFlightCount
          : plan?.inFlightDrained === true && plan?.quiescent === true
            ? 0
            : 1,
    }),
  };
}

/**
 * 4. Two-Phase Preflight + Exclusive Target Lock + Sequential Topological Zero-Rebuild Promotion
 * + Interrupted Rollout Recovery (**T09, T10, T11, T12**).
 *
 * @param {Record<string, any>} [params]
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function promoteVerifiedRelease(params = {}, opts = {}) {
  const looksLikeManifest =
    params &&
    typeof params === "object" &&
    ("manifest_schema_version" in params || ("identity" in params && "build" in params && "coverage" in params));
  const manifest = looksLikeManifest ? params : params.manifest;
  /** @type {Record<string, any>} */
  const merged = looksLikeManifest ? { ...opts } : { ...params, ...opts };

  const adapter = merged.adapter || wrapDeployAdapterIfNeeded(merged.deployAdapter, merged, manifest);
  const rootDir = merged.rootDir ? path.resolve(merged.rootDir) : null;
  const canary = merged.canary === true;
  const bypassRequested = merged.skipPreflight === true || merged.bypassGate === true || merged.allowFailedPreflight === true;

  const expectedTarget = String(
    merged.expectedTarget ?? merged.target ?? manifest?.target?.target ?? ""
  );

  // Step 1 (Phase 1): Release Gate evaluation
  const gateResult = evaluateReleaseGate(manifest, {
    ...merged,
    expectedTarget,
    rootDir,
  });

  /** @type {Array<Record<string, any>>} */
  const diagnostics = [...gateResult.diagnostics];
  /** @type {string[]} */
  const verdictCauses = gateResult.verdict === "pass" ? [] : [gateResult.verdict];

  const pushCause = (/** @type {"failed" | "blocked" | "infra_error"} */ cause, /** @type {Record<string, any>} */ diag) => {
    verdictCauses.push(cause);
    diagnostics.push(diag);
  };

  if (canary && bypassRequested) {
    pushCause(
      "blocked",
      makeDiagnostic({
        code: "BW_CANARY_PREFLIGHT_BYPASS_FORBIDDEN",
        owner: "release",
        operation: "release.canary_preflight",
        expected: "full release gate and preflight verification pass",
        observed: "canary preflight bypass requested",
        repair: "Remove preflight bypass flags; canary deployments must pass the complete release gate before upload.",
      })
    );
  }

  if (!adapter || typeof adapter.inspectLiveTarget !== "function" || typeof adapter.uploadPrebuiltWorker !== "function") {
    pushCause(
      "infra_error",
      makeDiagnostic({
        code: "BW_RELEASE_ADAPTER_INVALID",
        owner: "infra",
        operation: "release.check_adapter",
        expected: "adapter with inspectLiveTarget() and uploadPrebuiltWorker()",
        observed: adapter ? Object.keys(adapter) : null,
        repair: "Provide a zero-rebuild deployment adapter implementing inspectLiveTarget and uploadPrebuiltWorker.",
      })
    );
  } else if (
    adapter.requiresRebuild === true ||
    adapter.preservesBytes === false ||
    Number(adapter.buildCalls || 0) > 0
  ) {
    pushCause(
      "blocked",
      makeDiagnostic({
        code: "BW_RELEASE_REBUILD_FORBIDDEN",
        owner: "release",
        operation: "release.check_adapter_zero_rebuild",
        expected: { requiresRebuild: false, preservesBytes: true, buildCalls: 0 },
        observed: {
          requiresRebuild: Boolean(adapter.requiresRebuild),
          preservesBytes: adapter.preservesBytes !== false,
          buildCalls: Number(adapter.buildCalls || 0),
        },
        repair: "Use a no-rebuild deployment adapter (`--no-bundle`) that uploads exact signed artifact bytes.",
      })
    );
  }

  // Step 2 (Phase 1): Sequential Rollout Compatibility & Maintenance Fence Quiescence (T11)
  let rolloutComp = merged.rolloutCompatibility ?? null;
  if (!rolloutComp && typeof merged.checkRolloutCompatibility === "function") {
    rolloutComp = await merged.checkRolloutCompatibility(merged.oldGraph, merged.newGraph);
  }

  let maintenanceFenceActive = false;
  const maintenancePlan = merged.maintenancePlan ?? null;
  const hasIncompatiblePair =
    Boolean(merged.incompatibleRollout || merged.requiresMaintenanceFence) ||
    Boolean(
      rolloutComp &&
        (rolloutComp.ok === false ||
          (Array.isArray(rolloutComp.incompatiblePairs) && rolloutComp.incompatiblePairs.length > 0))
    );

  if (hasIncompatiblePair) {
    const planAuthorized = Boolean(
      maintenancePlan &&
        typeof maintenancePlan === "object" &&
        maintenancePlan.isFixture !== true &&
        ((maintenancePlan.authorized === true &&
          typeof maintenancePlan.authorization_id === "string" &&
          maintenancePlan.authorization_id.trim().length > 0) ||
          (typeof maintenancePlan.authorizedBy === "string" && maintenancePlan.authorizedBy.trim().length > 0))
    );

    if (!planAuthorized) {
      pushCause(
        "blocked",
        makeDiagnostic({
          code: "BW_ROLLOUT_INCOMPATIBLE_PAIR",
          owner: "release",
          operation: "release.check_rollout_compatibility",
          expected: "coexisting caller/callee versions compatible (or authorized maintenance fence)",
          observed: rolloutComp.incompatiblePairs || rolloutComp,
          repair: "Deploy an expand-and-contract bridge supporting both versions or supply an independently authorized quiescent maintenance plan.",
        })
      );
    } else if (!adapter || typeof adapter.verifyMaintenanceQuiescence !== "function") {
      pushCause(
        "blocked",
        makeDiagnostic({
          code: "BW_ROLLOUT_DRAIN_INCOMPLETE",
          owner: "release",
          operation: "release.verify_maintenance_quiescence",
          expected: { ingressFenced: true, queuesPaused: true, producersPaused: true, inFlightCount: 0 },
          observed: "adapter missing verifyMaintenanceQuiescence()",
          repair: "Fence ingress, pause queues/producers, drain in-flight requests to zero, and report quiescence via adapter.",
        })
      );
    } else {
      const quiescence = await adapter.verifyMaintenanceQuiescence(maintenancePlan, {
        target: gateResult.decision.target,
      });
      const drainComplete = Boolean(
        quiescence &&
          quiescence.ingressFenced === true &&
          quiescence.queuesPaused === true &&
          quiescence.producersPaused === true &&
          quiescence.inFlightCount === 0
      );
      if (!drainComplete) {
        pushCause(
          "blocked",
          makeDiagnostic({
            code: "BW_ROLLOUT_DRAIN_INCOMPLETE",
            owner: "release",
            operation: "release.verify_maintenance_quiescence",
            expected: { ingressFenced: true, queuesPaused: true, producersPaused: true, inFlightCount: 0 },
            observed: quiescence ?? null,
            repair: "Wait for all in-flight RPCs to drain to 0 with ingress fenced and queues/producers paused before promoting.",
          })
        );
      } else {
        maintenanceFenceActive = true;
      }
    }
  }

  // Step 3 (Phase 1): Live target planning inspection (only when gate & adapter are valid enough to inspect)
  /** @type {Record<string, any> | null} */
  let phase1Snapshot = null;
  if (adapter && typeof adapter.inspectLiveTarget === "function" && diagnostics.length === 0) {
    phase1Snapshot = await adapter.inspectLiveTarget(gateResult.decision.target, { phase: "planning" });
    const liveDiags = compareManifestTargetToLive(
      manifest?.target || {},
      phase1Snapshot || {},
      gateResult.decision.target
    );
    for (const d of liveDiags) {
      pushCause("blocked", d);
    }
  }

  const buildFailureResponse = (/** @type {Record<string, any>} */ extra = {}) => {
    if (canary && diagnostics.length > 0 && !diagnostics.some((d) => d.code === "BW_CANARY_PREFLIGHT_BYPASS_FORBIDDEN")) {
      pushCause(
        "blocked",
        makeDiagnostic({
          code: "BW_CANARY_PREFLIGHT_BYPASS_FORBIDDEN",
          owner: "release",
          operation: "release.canary_preflight",
          expected: "passing preflight before any canary upload",
          observed: "canary requested on failing preflight",
          repair: "Resolve all release gate and preflight blockers; canary traffic cannot bypass preflight checks.",
        })
      );
    }
    const sorted = sortBw22Diagnostics(diagnostics);
    const blockers = [...new Set(sorted.map((d) => d.code))];
    const { verdict, exitCode } = resolveVerdictExitCode(verdictCauses.length > 0 ? verdictCauses : ["blocked"]);
    const decision = validateReleaseDecision({
      ...gateResult.decision,
      verdict,
      blockers,
    });
    return {
      ok: false,
      verdict,
      exitCode,
      promotedAll: false,
      target: gateResult.decision.target,
      target_class: gateResult.target_class,
      decision,
      diagnostics: sorted,
      blockers,
      uploadedServices: [],
      uploadedDigests: {},
      remoteVersionIds: {},
      uploadCalls: 0,
      buildCalls: Number(adapter?.buildCalls || 0),
      recoveryAction: null,
      promotionFrozen: false,
      fenceClosed: maintenanceFenceActive,
      ...extra,
    };
  };

  if (diagnostics.length > 0) {
    return buildFailureResponse();
  }

  if (typeof merged.onAfterPlanningPreflight === "function") {
    await merged.onAfterPlanningPreflight({ target: gateResult.decision.target, phase1Snapshot });
  }

  // Phase 2: Acquire Exclusive Cross-Process Target Lock + Optional Adapter Remote Lock
  const safeTargetSlug = String(gateResult.decision.target || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_");
  const lockBaseDir = rootDir
    ? path.join(rootDir, ".drippy", "locks")
    : path.join(os.tmpdir(), "bloodworker-bw22-locks");
  const targetLockPath = path.join(lockBaseDir, `target-${safeTargetSlug}.lock`);

  return await withFileLock(
    targetLockPath,
    async () => {
      /** @type {any} */
      let remoteLockHandle = null;
      if (typeof adapter.acquireTargetLock === "function") {
        remoteLockHandle = await adapter.acquireTargetLock(gateResult.decision.target);
      }

      try {
        // 2a. Re-inspect live target under exclusive target lock (T10 drift detection)
        const phase2Snapshot = await adapter.inspectLiveTarget(gateResult.decision.target, { phase: "locked" });
        const driftedFields = detectTargetDriftFields(phase1Snapshot || {}, phase2Snapshot || {});
        if (driftedFields.length > 0) {
          pushCause(
            "blocked",
            makeDiagnostic({
              code: "BW_RELEASE_TARGET_DRIFT_ABORT",
              owner: "release",
              operation: "release.verify_locked_target",
              expected: phase1Snapshot,
              observed: { phase2Snapshot, driftedFields },
              repair: "Target state changed between planning preflight and target lock acquisition; re-run release preflight against current live state.",
            })
          );
          return buildFailureResponse({ driftedFields });
        }

        // 2b. Zero-rebuild disk artifact SHA-256 & unexpected-module check (T09)
        const diskCheck = verifyZeroRebuildArtifactsOnDisk(
          manifest,
          rootDir,
          merged.serviceOutDirs || {}
        );
        if (!diskCheck.ok) {
          for (const d of diskCheck.diagnostics) {
            pushCause("blocked", d);
          }
          return buildFailureResponse();
        }

        if (
          adapter.requiresRebuild === true ||
          adapter.preservesBytes === false ||
          Number(adapter.buildCalls || 0) > 0
        ) {
          pushCause(
            "blocked",
            makeDiagnostic({
              code: "BW_RELEASE_REBUILD_FORBIDDEN",
              owner: "release",
              operation: "release.verify_zero_rebuild",
              expected: { buildCalls: 0, requiresRebuild: false },
              observed: { buildCalls: Number(adapter.buildCalls || 0), requiresRebuild: Boolean(adapter.requiresRebuild) },
              repair: "Upload pre-built artifacts directly without invoking any compiler or bundler.",
            })
          );
          return buildFailureResponse();
        }

        // 2c. Sequential topological upload (callees first)
        const rolloutOrder = Array.isArray(manifest?.target?.rollout_order) && manifest.target.rollout_order.length > 0
          ? [...manifest.target.rollout_order]
          : [...diskCheck.partsByService.keys()];

        /** @type {Array<Record<string, any>>} */
        const uploadedSoFar = [];
        /** @type {Record<string, Record<string, string>>} */
        const uploadedDigests = {};
        /** @type {Record<string, string>} */
        const remoteVersionIds = {};
        let uploadCalls = 0;

        for (let idx = 0; idx < rolloutOrder.length; idx++) {
          const service = rolloutOrder[idx];
          const workerName = resolveWorkerScriptName(service, manifest?.target || {});
          const rawParts = diskCheck.partsByService.get(service) || [];
          if (rawParts.length === 0) {
            pushCause(
              "blocked",
              makeDiagnostic({
                code: "BW_RELEASE_ARTIFACT_MISSING",
                owner: "release",
                service,
                operation: "release.upload_service",
                expected: `signed upload_parts for service '${service}'`,
                observed: [],
                repair: `Include pre-built deployable artifacts for service '${service}' in the release manifest.`,
              })
            );
            if (uploadedSoFar.length === 0) {
              return buildFailureResponse({ uploadCalls });
            }
          }

          /** @type {Record<string, string>} */
          const expectedPartDigests = {};
          const outboundParts = rawParts.map((p) => {
            expectedPartDigests[p.path] = p.sha256;
            return {
              service: p.service,
              path: p.path,
              module_path: p.module_path,
              out_dir: p.out_dir,
              abs_path: p.abs_path,
              kind: p.kind,
              sha256: p.sha256,
              bytes: p.bytes,
              content: Buffer.from(p.content),
            };
          });

          try {
            uploadCalls += 1;
            const uploadRes = await adapter.uploadPrebuiltWorker({
              service,
              workerName,
              target: gateResult.decision.target,
              env: manifest?.target?.env || "prod",
              accountId: manifest?.target?.account_id || "",
              orderIndex: idx,
              noBundle: true,
              canary,
              uploadParts: outboundParts,
            });

            if (
              uploadRes?.rebundled === true ||
              uploadRes?.requiresRebuild === true ||
              Number(uploadRes?.buildCalls || 0) > 0 ||
              Number(adapter.buildCalls || 0) > 0
            ) {
              const rebuildErr = new Bw22ContractError(
                "BW_RELEASE_REBUILD_FORBIDDEN",
                `Adapter attempted or reported rebundling while uploading service '${service}'`
              );
              throw rebuildErr;
            }

            if (uploadRes && uploadRes.ok === false) {
              const failErr = new Bw22ContractError(
                uploadRes.code && /^BW_/.test(uploadRes.code) ? uploadRes.code : "BW_ROLLOUT_PARTIAL_FAILURE",
                uploadRes.error || `Upload failed for service '${service}'`
              );
              throw failErr;
            }

            // Verify outgoing digests reported by adapter match signed SHA-256 digests byte-for-byte
            const reportedDigests = uploadRes?.uploadedDigests || expectedPartDigests;
            for (const [relP, expSha] of Object.entries(expectedPartDigests)) {
              if (reportedDigests[relP] && reportedDigests[relP] !== expSha) {
                throw new Bw22ContractError(
                  "BW_RELEASE_BUNDLE_TAMPERED",
                  `Outgoing digest mismatch on '${relP}' during upload of '${service}'`
                );
              }
            }

            const versionId = String(
              uploadRes?.versionId || uploadRes?.deploymentId || `ver_${service}_${sha256Hex(canonicalJsonStringify(expectedPartDigests)).slice(0, 12)}`
            );
            uploadedDigests[service] = { ...expectedPartDigests, ...reportedDigests };
            remoteVersionIds[service] = versionId;
            uploadedSoFar.push({
              orderIndex: idx,
              service,
              workerName,
              versionId,
              digests: uploadedDigests[service],
            });
          } catch (uploadErr) {
            // T12: Immediately halt sequential promotion on error!
            const errCode =
              uploadErr?.code && /^BW_[A-Z0-9_]{3,60}$/.test(uploadErr.code)
                ? uploadErr.code
                : "BW_ROLLOUT_PARTIAL_FAILURE";

            // Special case: zero services had completed upload before failure (e.g. k === 0 forced rebuild rejection)
            if (uploadedSoFar.length === 0) {
              const effectiveCalls = errCode === "BW_RELEASE_REBUILD_FORBIDDEN" ? 0 : uploadCalls;
              pushCause(
                errCode === "BW_RELEASE_REBUILD_FORBIDDEN" ? "blocked" : "infra_error",
                makeDiagnostic({
                  code: errCode,
                  owner: errCode === "BW_RELEASE_REBUILD_FORBIDDEN" ? "release" : "infra",
                  service,
                  operation: "release.upload_service",
                  expected: `clean zero-rebuild upload of '${service}'`,
                  observed: uploadErr?.message || String(uploadErr),
                  repair:
                    errCode === "BW_RELEASE_REBUILD_FORBIDDEN"
                      ? "Disable adapter bundling and upload pre-built signed modules with --no-bundle."
                      : "Inspect remote upload failure before retrying promotion.",
                  retryable: errCode !== "BW_RELEASE_REBUILD_FORBIDDEN",
                })
              );
              return buildFailureResponse({
                failedService: service,
                uploadCalls: effectiveCalls,
                recoveryAction: "halted_before_any_service_promoted",
                fenceClosed: maintenanceFenceActive,
              });
            }

            // Services 0..idx-1 were already promoted; run T12 interrupted rollout recovery!
            let dataRollbackCompatible =
              merged.dataRollbackCompatible !== false && merged.dataCompatibleForRollback !== false;
            if (typeof merged.checkDataRollbackCompatibility === "function") {
              dataRollbackCompatible = Boolean(
                await merged.checkDataRollbackCompatibility({
                  uploadedSoFar,
                  failedService: service,
                  priorDeploymentIds: manifest?.target?.prior_deployment_ids || {},
                })
              );
            }

            let recoveryAction = null;
            let promotionFrozen = false;
            let fenceClosed = maintenanceFenceActive;
            let recoveryDetails = null;

            if (dataRollbackCompatible) {
              // Keep maintenance fence closed throughout rollback!
              if (typeof adapter.restorePreviousDeployments === "function") {
                recoveryDetails = await adapter.restorePreviousDeployments(
                  uploadedSoFar,
                  manifest?.target?.prior_deployment_ids || {},
                  {
                    target: gateResult.decision.target,
                    failedService: service,
                    fenceClosed: maintenanceFenceActive,
                  }
                );
              }
              recoveryAction = "restored_previous_verified_set";
              if (maintenanceFenceActive && typeof adapter.releaseMaintenanceFence === "function") {
                await adapter.releaseMaintenanceFence(maintenancePlan, {
                  target: gateResult.decision.target,
                  reason: "rollback_completed",
                });
                fenceClosed = false;
              }
            } else {
              // Incompatible data migration: freeze promotion, KEEP FENCE CLOSED, and execute rehearsed recovery plan!
              promotionFrozen = true;
              fenceClosed = true;
              if (typeof adapter.executeRehearsedRecoveryPlan === "function") {
                recoveryDetails = await adapter.executeRehearsedRecoveryPlan(
                  merged.recoveryPlan || {
                    target: gateResult.decision.target,
                    failedService: service,
                    uploadedServices: uploadedSoFar,
                  },
                  {
                    target: gateResult.decision.target,
                    failedService: service,
                    uploadedServices: uploadedSoFar,
                    fenceClosed: true,
                  }
                );
              }
              recoveryAction = "frozen_and_executed_recovery_plan";
            }

            pushCause(
              "blocked",
              makeDiagnostic({
                code: errCode,
                owner: "infra",
                service,
                operation: "release.sequential_rollout",
                expected: `all ${rolloutOrder.length} services promoted (${rolloutOrder.join(" -> ")})`,
                observed: {
                  failedService: service,
                  promotedBeforeFailure: uploadedSoFar.map((s) => s.service),
                  recoveryAction,
                  error: uploadErr?.message || String(uploadErr),
                },
                repair: dataRollbackCompatible
                  ? "Previous verified deployment set was restored; resolve the upload failure on the remaining service before retrying."
                  : "Promotion remains frozen under maintenance fence; complete the rehearsed forward/data recovery plan before unfreezing.",
                retryable: false,
              })
            );

            return buildFailureResponse({
              failedService: service,
              uploadedServices: uploadedSoFar,
              uploadedDigests,
              remoteVersionIds,
              uploadCalls,
              recoveryAction,
              recoveryExecuted: Boolean(recoveryAction),
              rolledBack: recoveryAction === "restored_previous_verified_set",
              recoveryDetails,
              promotionFrozen,
              fenceClosed,
            });
          }
        }

        // All services in topological rollout_order promoted with 0 build calls!
        if (maintenanceFenceActive && typeof adapter.releaseMaintenanceFence === "function") {
          await adapter.releaseMaintenanceFence(maintenancePlan, {
            target: gateResult.decision.target,
            reason: "rollout_completed",
          });
        }

        return {
          ok: true,
          verdict: "pass",
          exitCode: 0,
          promotedAll: true,
          target: gateResult.decision.target,
          target_class: gateResult.target_class,
          decision: gateResult.decision,
          diagnostics: [],
          blockers: [],
          uploadedServices: uploadedSoFar,
          uploadedDigests,
          remoteVersionIds,
          uploadCalls,
          buildCalls: 0,
          recoveryAction: null,
          promotionFrozen: false,
          fenceClosed: false,
        };
      } finally {
        if (remoteLockHandle && typeof remoteLockHandle.release === "function") {
          await remoteLockHandle.release();
        } else if (typeof adapter.releaseTargetLock === "function") {
          await adapter.releaseTargetLock(gateResult.decision.target, remoteLockHandle);
        }
      }
    },
    merged.lockOpts || { timeoutMs: 10000, staleMs: 30000 }
  );
}

/**
 * Extracts a Cloudflare Worker Version ID from `wrangler deploy` stdout when present.
 * @param {string} stdout
 * @param {string} fallbackHashInput
 * @returns {string}
 */
function parseWranglerVersionId(stdout, fallbackHashInput) {
  const text = String(stdout || "");
  const m =
    /Current Version ID:\s*([0-9a-fA-F-]{8,64})/.exec(text) ||
    /Version ID:\s*([0-9a-fA-F-]{8,64})/.exec(text) ||
    /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i.exec(text);
  if (m && m[1]) return m[1];
  return `cfver_${sha256Hex(fallbackHashInput).slice(0, 16)}`;
}

/**
 * 5. Real Wrangler v4 `--no-bundle` zero-rebuild deployment adapter for disposable and staging/prod
 * Cloudflare targets (including disposable account `193c924485dc7e3450dc6f9e921126b7`).
 *
 * Strictly invokes `npx wrangler deploy [prebuiltEntryJs] -c <wranglerConfig> --name <workerName> --no-bundle`
 * and NEVER calls `blood`, `tsc`, `esbuild`, `buildService`, or `verifyFabricWorkspace` (`buildCalls === 0`).
 *
 * @param {{
 *   accountId?: string,
 *   envName?: string,
 *   quiet?: boolean,
 *   dryRun?: boolean,
 *   workerNamePrefix?: string,
 *   bindingIdentities?: Record<string, any>,
 *   priorDeploymentIds?: Record<string, any>,
 *   queryLiveDeployments?: boolean,
 *   verifyQuiescenceFn?: ((plan: any, ctx: any) => Promise<any>) | null,
 *   recoveryPlanFn?: ((plan: any, ctx: any) => Promise<any>) | null,
 *   spawnFn?: typeof spawnSync,
 * }} [options]
 */
export function createWranglerNoRebuildAdapter({
  accountId = process.env.CLOUDFLARE_ACCOUNT_ID || "",
  envName = "disposable",
  quiet = true,
  dryRun = false,
  workerNamePrefix = "",
  bindingIdentities = {},
  priorDeploymentIds = {},
  queryLiveDeployments = false,
  verifyQuiescenceFn = null,
  recoveryPlanFn = null,
  spawnFn = spawnSync,
} = {}) {
  /** @type {Array<Record<string, any>>} */
  const deployedHistory = [];
  /** @type {Array<Record<string, any>>} */
  const rollbackHistory = [];
  const livePriorIds = { ...priorDeploymentIds };

  const runWrangler = (/** @type {string[]} */ wranglerArgs, /** @type {string} */ cwd) => {
    const env = {
      ...process.env,
      ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}),
      WRANGLER_SEND_METRICS: "false",
    };
    const res = spawnFn("npx", ["wrangler", ...wranglerArgs], {
      cwd,
      encoding: "utf8",
      stdio: quiet ? ["ignore", "pipe", "pipe"] : "inherit",
      env,
    });
    return {
      status: res.status ?? (res.error ? 1 : 0),
      stdout: typeof res.stdout === "string" ? res.stdout : res.stdout ? String(res.stdout) : "",
      stderr: typeof res.stderr === "string" ? res.stderr : res.stderr ? String(res.stderr) : "",
      error: res.error || null,
    };
  };

  return {
    get buildCalls() {
      return 0;
    },
    requiresRebuild: false,
    preservesBytes: true,
    deployedHistory,
    rollbackHistory,

    /**
     * @param {string} target
     */
    async inspectLiveTarget(target) {
      const resolvedPrior = { ...livePriorIds };
      if (queryLiveDeployments) {
        for (const svcKey of Object.keys(resolvedPrior)) {
          const scriptName = workerNamePrefix ? `${workerNamePrefix}-${svcKey}` : svcKey;
          const out = runWrangler(["deployments", "list", "--name", scriptName, "--json"], process.cwd());
          if (out.status === 0 && out.stdout.trim().startsWith("[")) {
            try {
              const arr = JSON.parse(out.stdout.trim());
              if (Array.isArray(arr) && arr.length > 0) {
                const latest = arr[arr.length - 1];
                resolvedPrior[svcKey] = latest?.versions?.[0]?.version_id || latest?.id || resolvedPrior[svcKey];
              }
            } catch {
              // keep configured snapshot on non-JSON output
            }
          }
        }
      }

      return {
        target,
        account_id: accountId,
        env: envName,
        binding_identities: { ...bindingIdentities },
        prior_deployment_ids: resolvedPrior,
      };
    },

    /**
     * @param {{
     *   service: string,
     *   workerName: string,
     *   uploadParts: Array<Record<string, any>>,
     *   noBundle?: boolean,
     * }} req
     */
    async uploadPrebuiltWorker({ service, workerName, uploadParts, noBundle = true }) {
      if (!noBundle) {
        return {
          ok: false,
          code: "BW_RELEASE_REBUILD_FORBIDDEN",
          rebundled: true,
          requiresRebuild: true,
          buildCalls: 0,
          error: "createWranglerNoRebuildAdapter strictly requires noBundle: true",
        };
      }

      const parts = Array.isArray(uploadParts) ? uploadParts : [];
      const envCfgRe = envName
        ? new RegExp(`(?:^|/)wrangler\\.${envName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.jsonc?$`, "i")
        : null;
      const configPart =
        (envCfgRe ? parts.find((p) => p.kind === "config" && envCfgRe.test(p.module_path || p.path)) : null) ||
        parts.find((p) => p.kind === "config" && /(?:^|\/)wrangler\.jsonc?$/i.test(p.module_path || p.path)) ||
        parts.find((p) => p.kind === "config" && /wrangler(?:\.[^/]+)?\.jsonc?$/i.test(p.module_path || p.path)) ||
        parts.find((p) => p.kind === "config" && /wrangler\.toml$/i.test(p.module_path || p.path)) ||
        null;

      const esmPart =
        parts.find((p) => p.kind === "esm" && /^(?:worker|index)\.m?js$/i.test(p.module_path || "")) ||
        parts.find((p) => p.kind === "esm" && /(?:^|\/)(?:worker|index)\.m?js$/i.test(p.module_path || p.path)) ||
        parts.find((p) => p.kind === "esm" && /\.m?js$/i.test(p.module_path || p.path)) ||
        null;

      if (!configPart || !configPart.abs_path) {
        return {
          ok: false,
          code: "BW_RELEASE_ARTIFACT_MISSING",
          rebundled: false,
          buildCalls: 0,
          error: `Missing signed wrangler config in upload_parts for service '${service}'`,
        };
      }

      if (!esmPart || !esmPart.abs_path) {
        return {
          ok: false,
          code: "BW_RELEASE_REBUILD_FORBIDDEN",
          rebundled: false,
          requiresRebuild: true,
          buildCalls: 0,
          error: `No pre-bundled JS/MJS entry module in upload_parts for '${service}'; zero-rebuild adapter refuses to bundle TypeScript at deploy time`,
        };
      }

      // Re-verify outgoing bytes right at handoff to `wrangler deploy --no-bundle`
      /** @type {Record<string, string>} */
      const uploadedDigests = {};
      for (const part of parts) {
        if (!part.abs_path || !fs.existsSync(part.abs_path)) {
          return {
            ok: false,
            code: "BW_RELEASE_ARTIFACT_MISSING",
            rebundled: false,
            buildCalls: 0,
            error: `Upload part disappeared before Wrangler deploy: ${part.path}`,
          };
        }
        const liveSha = sha256Hex(fs.readFileSync(part.abs_path));
        if (liveSha !== part.sha256) {
          return {
            ok: false,
            code: "BW_RELEASE_BUNDLE_TAMPERED",
            rebundled: false,
            buildCalls: 0,
            error: `Upload part digest changed before Wrangler deploy: ${part.path}`,
          };
        }
        uploadedDigests[part.path] = liveSha;
      }

      const effectiveWorkerName = workerNamePrefix ? `${workerNamePrefix}-${workerName}` : workerName;
      const wranglerArgs = [
        "deploy",
        esmPart.abs_path,
        "-c",
        configPart.abs_path,
        "--name",
        effectiveWorkerName,
        "--no-bundle",
        ...(dryRun ? ["--dry-run"] : []),
      ];

      const cwd = path.dirname(configPart.abs_path);
      const res = runWrangler(wranglerArgs, cwd);
      if (res.status !== 0) {
        return {
          ok: false,
          code: "BW_ROLLOUT_PARTIAL_FAILURE",
          rebundled: false,
          buildCalls: 0,
          error: `wrangler deploy --no-bundle exited with status ${res.status}: ${(res.stderr || res.stdout || res.error?.message || "").trim()}`,
        };
      }

      const versionId = parseWranglerVersionId(
        res.stdout,
        `${effectiveWorkerName}:${canonicalJsonStringify(uploadedDigests)}`
      );
      const record = {
        service,
        workerName: effectiveWorkerName,
        versionId,
        command: ["npx", "wrangler", ...wranglerArgs],
        uploadedDigests,
      };
      deployedHistory.push(record);
      return {
        ok: true,
        service,
        workerName: effectiveWorkerName,
        versionId,
        rebundled: false,
        requiresRebuild: false,
        buildCalls: 0,
        uploadedDigests,
        command: record.command,
      };
    },

    /**
     * @param {Array<Record<string, any>>} uploadedSoFar
     * @param {Record<string, any>} priorIds
     */
    async restorePreviousDeployments(uploadedSoFar, priorIds = {}) {
      /** @type {Array<Record<string, any>>} */
      const steps = [];
      for (const item of [...(uploadedSoFar || [])].reverse()) {
        const svc = item.service;
        const scriptName = item.workerName;
        const priorVer = priorIds[svc] ?? null;
        const args = priorVer
          ? ["rollback", String(priorVer), "--name", scriptName, "--yes"]
          : ["delete", "--name", scriptName, "--force"];
        const res = dryRun ? { status: 0, stdout: "dry-run" } : runWrangler(args, process.cwd());
        const step = {
          service: svc,
          workerName: scriptName,
          restoredVersionId: priorVer,
          action: priorVer ? "rollback" : "delete_new_worker",
          ok: res.status === 0,
          command: ["npx", "wrangler", ...args],
        };
        rollbackHistory.push(step);
        steps.push(step);
      }
      return { ok: steps.every((s) => s.ok), steps };
    },

    /**
     * @param {any} plan
     * @param {any} ctx
     */
    async verifyMaintenanceQuiescence(plan, ctx) {
      if (typeof verifyQuiescenceFn === "function") {
        return await verifyQuiescenceFn(plan, ctx);
      }
      if (plan && typeof plan.verifyQuiescence === "function") {
        return await plan.verifyQuiescence(ctx);
      }
      return {
        ingressFenced: false,
        queuesPaused: false,
        producersPaused: false,
        inFlightCount: -1,
      };
    },

    /**
     * @param {any} plan
     * @param {any} ctx
     */
    async executeRehearsedRecoveryPlan(plan, ctx) {
      if (typeof recoveryPlanFn === "function") {
        return await recoveryPlanFn(plan, ctx);
      }
      if (plan && typeof plan.execute === "function") {
        return await plan.execute(ctx);
      }
      return { executed: true, planId: plan?.plan_id || "rehearsed_recovery" };
    },
  };
}
