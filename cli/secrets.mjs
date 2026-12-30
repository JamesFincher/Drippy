/**
 * Secret discovery, `.dev.vars` / `.env` parsing, readiness checks, and atomic secret
 * synchronization via `cf workers secrets bulk-edit` and `cf secrets-store secrets create`.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runCfJson } from "./cf-driver.mjs";
import { envResourceName, normalizeEnv } from "./cloudflare-config.mjs";
import { getSpecFeatures } from "./codegen-blood.mjs";

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const API_KEYS_ENV_NAMES = ["BLOODWORKER_API_KEYS", "DRIPPY_API_KEYS"];
const DEV_MODE_ENV_NAMES = ["BLOODWORKER_DEV_MODE", "DRIPPY_DEV_MODE"];
const OPTIONAL_AUTH_AND_REALTIME_SECRETS = [
  "CLERK_JWKS_URL",
  "CLERK_ISSUER",
  "CLERK_AUDIENCE",
  "DRIPPY_JWKS_URL",
  "DRIPPY_JWT_ISSUER",
  "DRIPPY_JWT_AUDIENCE",
  "WS_TICKET_SECRET",
  "DRIPPY_REALTIME_SECRET",
  "BLOODWORKER_API_KEYS",
  "BLOODWORKER_APPROVAL_SECRET",
];

function isNonEmptyValue(val) {
  return val !== undefined && val !== null && String(val).trim().length > 0;
}

/**
 * Safely parses a `.dev.vars` or `.env` file into a `{ KEY: value }` object.
 * Ignores blank lines and `#` comments, handles optional `export ` prefixes,
 * strips matching single/double quotes, and unescapes `\n`/`\r`/`\t`/`\"`/`\\` in double quotes.
 */
export function parseDotEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const raw = fs.readFileSync(filePath, "utf8");
  const out = {};
  const lines = raw.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    const line = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!ENV_KEY_RE.test(key)) continue;

    let val = line.slice(eqIdx + 1).trim();
    if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
      val = val
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\t/g, "\t")
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, "\\");
    } else if (val.length >= 2 && val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1);
    } else {
      const commentIdx = val.search(/\s+#/);
      if (commentIdx >= 0) {
        val = val.slice(0, commentIdx).trim();
      }
    }
    out[key] = val;
  }

  return out;
}

/**
 * Collects all secrets required to run a BloodSpec service in production:
 * - `@drippy.secret` entries (`spec.secretMeta` + `spec.secrets`)
 * - Route `verify_hmac` secrets
 * - Upstash Redis secrets when `stateConfig.adapter === "upstash"`
 * - `DRIPPY_API_KEYS` (edge bearer auth; also satisfied by `BLOODWORKER_API_KEYS`, `@drippy.auth jwks=...`, `CLERK_JWKS_URL`, or `DRIPPY_JWKS_URL`)
 * - `DRIPPY_APPROVAL_SECRET` when any route has `tier === "requires_approval"` or a `@drippy.mutation` (also satisfied by `BLOODWORKER_APPROVAL_SECRET`)
 * - `DRIPPY_REALTIME_SECRET` when `needsPubSub` is true (satisfiable by `DRIPPY_REALTIME_SECRET`, `WS_TICKET_SECRET`, `BLOODWORKER_APPROVAL_SECRET`, or `DRIPPY_APPROVAL_SECRET`)
 * - `DRIPPY_OAUTH_SECRET` when `spec.mcpConfig?.oauth` is enabled (satisfiable by `DRIPPY_OAUTH_SECRET`, `BLOODWORKER_APPROVAL_SECRET`, or `DRIPPY_APPROVAL_SECRET`)
 * - `DRIPPY_FABRIC_RPC_SECRET` when `spec.serviceDeps?.length > 0` or `opts.includeFabricRpc` is enabled (satisfiable by `DRIPPY_FABRIC_RPC_SECRET`, `DRIPPY_RPC_SECRET`, `BLOODWORKER_APPROVAL_SECRET`, or `DRIPPY_APPROVAL_SECRET`)
 */
export function collectRequiredSecrets(spec, opts = {}) {
  const byName = new Map();
  const feat = getSpecFeatures(spec, opts);

  const add = (name, meta = {}) => {
    if (!name) return;
    if (!byName.has(name)) {
      byName.set(name, {
        name,
        store: meta.store || "worker_secret",
        storeId: meta.storeId || null,
        reason: meta.reason || "declared",
        ...(Array.isArray(meta.satisfiedBy) ? { satisfiedBy: meta.satisfiedBy } : {}),
        ...(meta.inferred ? { inferred: true } : {}),
      });
    } else if (meta.store === "secrets_store") {
      const existing = byName.get(name);
      existing.store = "secrets_store";
      if (meta.storeId) existing.storeId = meta.storeId;
    }
  };

  for (const meta of spec.secretMeta || []) {
    add(meta.name, {
      store: meta.store || "worker_secret",
      storeId: meta.storeId || null,
      reason: "@drippy.secret",
    });
  }

  for (const name of spec.secrets || []) {
    add(name, { store: "worker_secret", reason: "@drippy.secret" });
  }

  for (const route of spec.routes || []) {
    if (route.verifyHmac) {
      add(route.verifyHmac, {
        store: "worker_secret",
        reason: `verify_hmac on ${route.method} ${route.pattern}`,
      });
    }
  }

  if (spec.stateConfig?.adapter === "upstash") {
    add("UPSTASH_REDIS_REST_URL", { store: "worker_secret", reason: "@drippy.state adapter=upstash" });
    add("UPSTASH_REDIS_REST_TOKEN", { store: "worker_secret", reason: "@drippy.state adapter=upstash" });
  }

  add("DRIPPY_API_KEYS", {
    store: "worker_secret",
    reason: "edge bearer authentication",
    satisfiedBy: ["DRIPPY_API_KEYS", "BLOODWORKER_API_KEYS", "CLERK_JWKS_URL", "DRIPPY_JWKS_URL"],
  });

  const needsApproval = (spec.routes || []).some(
    (r) => r.tier === "requires_approval" || Boolean(r.mutation)
  );
  if (needsApproval) {
    add("DRIPPY_APPROVAL_SECRET", {
      store: "worker_secret",
      reason: "requires_approval / staged mutation HMAC verification",
      satisfiedBy: ["DRIPPY_APPROVAL_SECRET", "BLOODWORKER_APPROVAL_SECRET"],
    });
  }

  if (feat.needsPubSub) {
    add("DRIPPY_REALTIME_SECRET", {
      store: "worker_secret",
      reason: "cf.PubSub realtime ticket HMAC signing",
      satisfiedBy: [
        "DRIPPY_REALTIME_SECRET",
        "WS_TICKET_SECRET",
        "BLOODWORKER_APPROVAL_SECRET",
        "DRIPPY_APPROVAL_SECRET",
      ],
      inferred: true,
    });
  }

  if (spec.mcpConfig?.oauth) {
    add("DRIPPY_OAUTH_SECRET", {
      store: "worker_secret",
      reason: "@drippy.mcp oauth=true token signing",
      satisfiedBy: ["DRIPPY_OAUTH_SECRET", "BLOODWORKER_APPROVAL_SECRET", "DRIPPY_APPROVAL_SECRET"],
      inferred: true,
    });
  }

  const needsFabricRpc =
    Boolean(opts.includeFabricRpc) || (Array.isArray(spec.serviceDeps) && spec.serviceDeps.length > 0);
  if (needsFabricRpc) {
    add("DRIPPY_FABRIC_RPC_SECRET", {
      store: "worker_secret",
      reason: "@drippy.use / Fabric RPC capability HMAC verification",
      satisfiedBy: [
        "DRIPPY_FABRIC_RPC_SECRET",
        "DRIPPY_RPC_SECRET",
        "BLOODWORKER_APPROVAL_SECRET",
        "DRIPPY_APPROVAL_SECRET",
      ],
      inferred: true,
    });
  }

  return [...byName.values()];
}

function extractSecretNamesFromCfList(data) {
  const names = new Set();
  const list = Array.isArray(data)
    ? data
    : Array.isArray(data?.result)
      ? data.result
      : Array.isArray(data?.secrets)
        ? data.secrets
        : [];
  for (const item of list) {
    if (typeof item === "string" && item.trim()) names.add(item.trim());
    else if (item && typeof item.name === "string" && item.name.trim()) names.add(item.name.trim());
  }
  return names;
}

const VALID_API_KEY_SCOPES = new Set(["read_only", "standard", "admin"]);
const PRINCIPAL_RE = /^[a-zA-Z0-9_.:-]{1,64}$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

function isValidApiKeyEntry(entry, requireTokenAndPrincipal) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  if (requireTokenAndPrincipal) {
    const hasToken = typeof entry.token === "string" && entry.token.trim().length > 0;
    const hasSha = typeof entry.sha256 === "string" && SHA256_HEX_RE.test(entry.sha256.trim());
    if (!hasToken && !hasSha) return false;
    if (typeof entry.principal !== "string" || !PRINCIPAL_RE.test(entry.principal.trim())) return false;
  } else if (entry.principal !== undefined) {
    if (typeof entry.principal !== "string" || !PRINCIPAL_RE.test(entry.principal.trim())) return false;
  }
  const rawScope = typeof entry.scope === "string" ? entry.scope : typeof entry.role === "string" ? entry.role : "";
  if (!VALID_API_KEY_SCOPES.has(rawScope.trim().toLowerCase())) return false;
  const rawBudget = entry.maxBudget !== undefined ? entry.maxBudget : entry.max_budget;
  if (rawBudget !== undefined) {
    if (typeof rawBudget !== "number" || !Number.isFinite(rawBudget) || rawBudget < 0 || rawBudget > 0xffffffff) {
      return false;
    }
  }
  return true;
}

function validateDrippyApiKeysValue(raw, keyName = "DRIPPY_API_KEYS") {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      if (parsed.length === 0 || !parsed.some((e) => isValidApiKeyEntry(e, true))) {
        return `${keyName} array has 0 valid entries (each entry needs non-empty "token" and "scope": "read_only"|"standard"|"admin")`;
      }
      return null;
    }
    if (parsed !== null && typeof parsed === "object") {
      const vals = Object.entries(parsed).filter(([k]) => k.trim().length > 0).map(([, v]) => v);
      if (vals.length === 0 || !vals.some((e) => isValidApiKeyEntry(e, false))) {
        return `${keyName} object map has 0 valid entries (each value needs "scope": "read_only"|"standard"|"admin")`;
      }
      return null;
    }
    return `${keyName} must be a JSON array ([{"token","principal","scope","maxBudget"}]) or plain JSON object map ({"<token>":{"principal","scope","maxBudget"}})`;
  } catch (err) {
    return `${keyName} is not valid JSON (${err.message}): expected a JSON array or plain object map`;
  }
}

/**
 * Checks whether every required secret exists in `opts.existingSecrets`, `.dev.vars`,
 * `process.env`, `deployState`, or remotely via `cf workers secrets list`.
 */
export function checkSecretReadiness(spec, opts = {}) {
  const details = collectRequiredSecrets(spec, opts);
  const required = details.map((d) => d.name);
  const candidateNames = new Set(required);
  for (const d of details) {
    if (Array.isArray(d.satisfiedBy)) {
      for (const alias of d.satisfiedBy) candidateNames.add(alias);
    }
  }
  for (const devModeName of DEV_MODE_ENV_NAMES) {
    candidateNames.add(devModeName);
  }

  const sources = {};
  const presentSet = new Set();
  const localApiKeysValues = new Map();

  const markPresent = (name, source) => {
    if (!name) return;
    presentSet.add(name);
    if (!sources[name]) sources[name] = [];
    if (!sources[name].includes(source)) sources[name].push(source);
  };

  if (spec.authConfig?.jwksUrl) {
    markPresent("DRIPPY_JWKS_URL", "@drippy.auth");
  }

  // 1. Explicit existingSecrets (Array, Set, or Record<string, string>)
  if (opts.existingSecrets) {
    if (Array.isArray(opts.existingSecrets) || opts.existingSecrets instanceof Set) {
      for (const name of opts.existingSecrets) {
        if (typeof name === "string" && name.trim()) markPresent(name.trim(), "existing");
      }
    } else if (typeof opts.existingSecrets === "object") {
      for (const [k, v] of Object.entries(opts.existingSecrets)) {
        if (isNonEmptyValue(v)) {
          markPresent(k, "existing");
          if (API_KEYS_ENV_NAMES.includes(k) && typeof v === "string") {
            localApiKeysValues.set(k, v);
          }
        }
      }
    }
  }

  // 2. Local .dev.vars
  const baseServiceDir = opts.serviceDir || spec.serviceDir || null;
  if (opts.checkDevVars !== false) {
    const devVarsPath =
      opts.devVarsPath || (baseServiceDir ? path.join(baseServiceDir, ".dev.vars") : null);
    if (devVarsPath && fs.existsSync(devVarsPath)) {
      const parsed = parseDotEnvFile(devVarsPath);
      for (const [k, v] of Object.entries(parsed)) {
        if (isNonEmptyValue(v)) {
          markPresent(k, ".dev.vars");
          if (API_KEYS_ENV_NAMES.includes(k) && !localApiKeysValues.has(k)) {
            localApiKeysValues.set(k, v);
          }
        }
      }
    }
  }

  // 3. Process environment variables
  if (opts.checkProcessEnv !== false) {
    const envVars = opts.envVars || process.env;
    for (const name of candidateNames) {
      if (typeof envVars[name] === "string" && isNonEmptyValue(envVars[name])) {
        markPresent(name, "process.env");
        if (API_KEYS_ENV_NAMES.includes(name) && !localApiKeysValues.has(name)) {
          localApiKeysValues.set(name, envVars[name]);
        }
      }
    }
  }

  // 4. Deploy state (`.drippy/deploy-state.<env>.json` or `opts.deployState`)
  const env = normalizeEnv(opts.env || "prod");
  let deployState = opts.deployState || null;
  if (!deployState && opts.checkDeployState !== false) {
    const drippyRoot = opts.drippyRoot || (baseServiceDir ? path.join(baseServiceDir, ".drippy") : null);
    const stateFile = drippyRoot ? path.join(drippyRoot, `deploy-state.${env}.json`) : null;
    if (stateFile && fs.existsSync(stateFile)) {
      try {
        deployState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      } catch {
        deployState = null;
      }
    }
  }
  if (deployState && typeof deployState === "object") {
    if (Array.isArray(deployState.secrets)) {
      for (const s of deployState.secrets) {
        if (typeof s === "string" && s.trim()) markPresent(s.trim(), "deploy_state");
      }
    } else if (deployState.secrets && typeof deployState.secrets === "object") {
      for (const [k, v] of Object.entries(deployState.secrets)) {
        if (v) markPresent(k, "deploy_state");
      }
    }
    if (deployState.resources?.secretsStore && typeof deployState.resources.secretsStore === "object") {
      for (const k of Object.keys(deployState.resources.secretsStore)) {
        markPresent(k, "deploy_state");
      }
    }
  }

  // 5. Remote Cloudflare Worker secrets (`cf workers secrets list`)
  if (opts.checkRemote === true) {
    const workerName = envResourceName(spec.name, env);
    const res = runCfJson(["workers", "secrets", "list", "--worker", workerName], {
      ...opts,
      dryRun: false,
      throwOnError: false,
    });
    if (res.ok && res.data) {
      for (const name of extractSecretNamesFromCfList(res.data)) {
        markPresent(name, "cf_remote");
      }
    }
  }

  const present = [];
  const rawMissing = [];
  for (const detail of details) {
    if (presentSet.has(detail.name)) {
      present.push(detail.name);
      continue;
    }
    const matchedAlias = Array.isArray(detail.satisfiedBy)
      ? detail.satisfiedBy.find((alias) => presentSet.has(alias))
      : null;
    if (matchedAlias) {
      present.push(detail.name);
      const aliasSources = sources[matchedAlias] || ["alias"];
      for (const src of aliasSources) {
        markPresent(detail.name, `${src}(via:${matchedAlias})`);
      }
    } else {
      rawMissing.push(detail);
    }
  }

  if (presentSet.has("BLOODWORKER_DEV_MODE") && !presentSet.has("DRIPPY_DEV_MODE")) {
    const aliasSources = sources.BLOODWORKER_DEV_MODE || ["alias"];
    for (const src of aliasSources) {
      markPresent("DRIPPY_DEV_MODE", `${src}(via:BLOODWORKER_DEV_MODE)`);
    }
  }

  const rawMissingNames = new Set(rawMissing.map((d) => d.name));
  const missing = rawMissing
    .filter((d) => {
      // When DRIPPY_APPROVAL_SECRET is already required and missing, omit redundant inferred
      // DRIPPY_OAUTH_SECRET / DRIPPY_REALTIME_SECRET because configuring DRIPPY_APPROVAL_SECRET
      // satisfies approval, OAuth, and realtime ticket signing.
      if (
        (d.name === "DRIPPY_OAUTH_SECRET" || d.name === "DRIPPY_REALTIME_SECRET") &&
        d.inferred &&
        rawMissingNames.has("DRIPPY_APPROVAL_SECRET")
      ) {
        return false;
      }
      return true;
    })
    .map((d) => d.name);

  const warnings = [];
  for (const [keyName, rawVal] of localApiKeysValues.entries()) {
    const apiKeyWarning = validateDrippyApiKeysValue(rawVal, keyName);
    if (apiKeyWarning) warnings.push(apiKeyWarning);
  }

  return {
    ok: missing.length === 0,
    required,
    present,
    missing,
    sources,
    details,
    warnings,
  };
}

/**
 * Synchronizes secrets from `.dev.vars` (or `opts.values`) to Cloudflare via
 * `cf workers secrets bulk-edit` (worker secrets) and `cf secrets-store secrets create` (secrets store).
 *
 * Optionally auto-generates 256-bit `DRIPPY_APPROVAL_SECRET`, `DRIPPY_OAUTH_SECRET`, and
 * `DRIPPY_FABRIC_RPC_SECRET` when `opts.generateApprovalSecret` or `opts.generateSecrets` is true.
 * Never passes raw secret values in OS process `argv` (`ps aux`) and never logs or returns raw secret values.
 */
export function pushSecrets(spec, serviceDir, opts = {}) {
  const env = normalizeEnv(opts.env || "prod");
  const dryRun = Boolean(opts.dryRun);
  const workerName = envResourceName(spec.name, env);
  const requiredDetails = collectRequiredSecrets(spec, opts);

  const candidateEnvKeys = new Set(OPTIONAL_AUTH_AND_REALTIME_SECRETS);
  for (const d of requiredDetails) {
    candidateEnvKeys.add(d.name);
    if (Array.isArray(d.satisfiedBy)) {
      for (const alias of d.satisfiedBy) candidateEnvKeys.add(alias);
    }
  }

  const devVarsPath = opts.devVarsPath || path.join(serviceDir || spec.serviceDir || ".", ".dev.vars");
  const fileValues = parseDotEnvFile(devVarsPath);
  const mergedValues = {
    ...fileValues,
    ...(opts.includeProcessEnv
      ? Object.fromEntries(
          [...candidateEnvKeys]
            .map((name) => [name, process.env[name]])
            .filter(([, v]) => Boolean(v))
        )
      : {}),
    ...(opts.values || {}),
  };

  const hasNonEmpty = (key) => isNonEmptyValue(mergedValues[key]);
  const hasApprovalSecret = () =>
    hasNonEmpty("BLOODWORKER_APPROVAL_SECRET") || hasNonEmpty("DRIPPY_APPROVAL_SECRET");

  const generated = [];
  const shouldGenerate = Boolean(opts.generateApprovalSecret || opts.generateSecrets);

  const needsApprovalSecret = requiredDetails.some((d) => d.name === "DRIPPY_APPROVAL_SECRET");
  if (shouldGenerate && needsApprovalSecret && !hasApprovalSecret()) {
    mergedValues.DRIPPY_APPROVAL_SECRET = crypto.randomBytes(32).toString("hex");
    generated.push("DRIPPY_APPROVAL_SECRET");
  }

  const needsOAuthSecret = requiredDetails.some((d) => d.name === "DRIPPY_OAUTH_SECRET");
  if (
    shouldGenerate &&
    needsOAuthSecret &&
    !hasNonEmpty("DRIPPY_OAUTH_SECRET") &&
    (Boolean(opts.generateSecrets) || !hasApprovalSecret())
  ) {
    mergedValues.DRIPPY_OAUTH_SECRET = crypto.randomBytes(32).toString("hex");
    generated.push("DRIPPY_OAUTH_SECRET");
  }

  const needsRealtimeSecret = requiredDetails.some((d) => d.name === "DRIPPY_REALTIME_SECRET");
  if (
    shouldGenerate &&
    needsRealtimeSecret &&
    !hasNonEmpty("DRIPPY_REALTIME_SECRET") &&
    !hasNonEmpty("WS_TICKET_SECRET") &&
    (Boolean(opts.generateSecrets) || !hasApprovalSecret())
  ) {
    mergedValues.DRIPPY_REALTIME_SECRET = crypto.randomBytes(32).toString("hex");
    generated.push("DRIPPY_REALTIME_SECRET");
  }

  const needsFabricRpcSecret = requiredDetails.some((d) => d.name === "DRIPPY_FABRIC_RPC_SECRET");
  if (
    shouldGenerate &&
    needsFabricRpcSecret &&
    !hasNonEmpty("DRIPPY_FABRIC_RPC_SECRET") &&
    !hasNonEmpty("DRIPPY_RPC_SECRET") &&
    (Boolean(opts.generateSecrets) || !hasApprovalSecret())
  ) {
    mergedValues.DRIPPY_FABRIC_RPC_SECRET = crypto.randomBytes(32).toString("hex");
    generated.push("DRIPPY_FABRIC_RPC_SECRET");
  }

  const workerSecretsPayload = {};
  const workerSecretsRedacted = {};
  const workerSecretNames = [];
  const storeSecrets = [];
  const missing = [];

  const recordWorkerSecret = (name, strVal) => {
    if (workerSecretsPayload[name]) return;
    workerSecretNames.push(name);
    workerSecretsPayload[name] = { type: "secret_text", text: strVal };
    workerSecretsRedacted[name] = { type: "secret_text", text: "[REDACTED]" };
  };

  for (const item of requiredDetails) {
    if (!hasNonEmpty(item.name)) {
      const aliasName = Array.isArray(item.satisfiedBy)
        ? item.satisfiedBy.find((alias) => alias !== item.name && hasNonEmpty(alias))
        : null;
      if (aliasName) {
        // Ensure the satisfying fallback secret itself is included in the Worker secret payload if not already queued
        if (!requiredDetails.some((d) => d.name === aliasName)) {
          recordWorkerSecret(aliasName, String(mergedValues[aliasName]));
        }
        continue;
      }
      if (item.name === "DRIPPY_API_KEYS" && spec.authConfig?.jwksUrl) {
        continue;
      }
      if (
        (item.name === "DRIPPY_OAUTH_SECRET" || item.name === "DRIPPY_REALTIME_SECRET") &&
        item.inferred &&
        missing.includes("DRIPPY_APPROVAL_SECRET")
      ) {
        continue;
      }
      missing.push(item.name);
      continue;
    }
    const strVal = String(mergedValues[item.name]);
    if (item.store === "secrets_store") {
      storeSecrets.push({
        name: item.name,
        secretName: item.name.toLowerCase(),
        storeId: item.storeId || opts.defaultStoreId || "local-store",
        value: strVal,
      });
    } else {
      recordWorkerSecret(item.name, strVal);
    }
  }

  for (const optName of OPTIONAL_AUTH_AND_REALTIME_SECRETS) {
    if (hasNonEmpty(optName)) {
      recordWorkerSecret(optName, String(mergedValues[optName]));
    }
  }

  const commands = [];
  const results = [];

  // 1. Atomic bulk-edit for Worker secrets via 0o600 temp file (ZERO secret plaintext in argv / ps aux)
  if (workerSecretNames.length > 0) {
    const redactedCmd = [
      opts.bin || "cf",
      "workers",
      "secrets",
      "bulk-edit",
      "--worker",
      workerName,
      "--file",
      "<temp-0600:worker-secrets.json>",
    ];
    commands.push(redactedCmd);

    if (dryRun) {
      results.push({
        kind: "worker_secret",
        dryRun: true,
        ok: true,
        names: workerSecretNames,
        secrets: workerSecretsRedacted,
        command: redactedCmd,
      });
    } else {
      const tmpFile = path.join(
        os.tmpdir(),
        `drippy-secrets-${process.pid}-${crypto.randomBytes(6).toString("hex")}.json`
      );
      try {
        fs.writeFileSync(tmpFile, JSON.stringify({ secrets: workerSecretsPayload }), { mode: 0o600 });
        fs.chmodSync(tmpFile, 0o600);
        const res = runCfJson(
          ["workers", "secrets", "bulk-edit", "--worker", workerName, "--file", tmpFile],
          { ...opts, dryRun: false }
        );
        results.push({
          kind: "worker_secret",
          dryRun: false,
          ok: res.ok,
          names: workerSecretNames,
          secrets: workerSecretsRedacted,
          command: redactedCmd,
          data: res.data,
        });
      } finally {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      }
    }
  }

  // 2. Secrets Store creations via 0o600 temp file (ZERO secret plaintext in argv / ps aux)
  for (const s of storeSecrets) {
    const body = JSON.stringify([
      {
        name: s.secretName,
        value: s.value,
        scopes: ["workers"],
      },
    ]);
    const redactedCmd = [
      opts.bin || "cf",
      "secrets-store",
      "secrets",
      "create",
      s.storeId,
      "--file",
      `<temp-0600:${s.secretName}.json>`,
    ];
    commands.push(redactedCmd);

    if (dryRun) {
      results.push({
        kind: "secrets_store",
        dryRun: true,
        ok: true,
        name: s.name,
        storeId: s.storeId,
        command: redactedCmd,
      });
    } else {
      const tmpStoreFile = path.join(
        os.tmpdir(),
        `drippy-store-sec-${process.pid}-${crypto.randomBytes(6).toString("hex")}.json`
      );
      try {
        fs.writeFileSync(tmpStoreFile, body, { mode: 0o600 });
        fs.chmodSync(tmpStoreFile, 0o600);
        const res = runCfJson(
          ["secrets-store", "secrets", "create", s.storeId, "--file", tmpStoreFile],
          { ...opts, dryRun: false }
        );
        results.push({
          kind: "secrets_store",
          dryRun: false,
          ok: res.ok,
          name: s.name,
          storeId: s.storeId,
          command: redactedCmd,
          data: res.data,
        });
      } finally {
        if (fs.existsSync(tmpStoreFile)) fs.unlinkSync(tmpStoreFile);
      }
    }
  }

  return {
    ok: missing.length === 0,
    env,
    workerName,
    dryRun,
    pushed: [...workerSecretNames, ...storeSecrets.map((s) => s.name)],
    missing,
    generated,
    commands,
    results,
  };
}
