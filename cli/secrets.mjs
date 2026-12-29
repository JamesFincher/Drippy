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

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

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
 * - `DRIPPY_API_KEYS` (edge API key auth)
 * - `DRIPPY_APPROVAL_SECRET` when any route has `tier === "requires_approval"` or a `@drippy.mutation`
 */
export function collectRequiredSecrets(spec) {
  const byName = new Map();

  const add = (name, meta = {}) => {
    if (!name) return;
    if (!byName.has(name)) {
      byName.set(name, {
        name,
        store: meta.store || "worker_secret",
        storeId: meta.storeId || null,
        reason: meta.reason || "declared",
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

  add("DRIPPY_API_KEYS", { store: "worker_secret", reason: "edge bearer authentication" });

  const needsApproval = (spec.routes || []).some(
    (r) => r.tier === "requires_approval" || Boolean(r.mutation)
  );
  if (needsApproval) {
    add("DRIPPY_APPROVAL_SECRET", {
      store: "worker_secret",
      reason: "requires_approval / staged mutation HMAC verification",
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

/**
 * Checks whether every required secret exists in `opts.existingSecrets`, `.dev.vars`,
 * `process.env`, or remotely via `cf workers secrets list`.
 */
export function checkSecretReadiness(spec, opts = {}) {
  const details = collectRequiredSecrets(spec);
  const required = details.map((d) => d.name);
  const sources = {};
  const presentSet = new Set();

  const markPresent = (name, source) => {
    if (!name) return;
    presentSet.add(name);
    if (!sources[name]) sources[name] = [];
    if (!sources[name].includes(source)) sources[name].push(source);
  };

  // 1. Explicit existingSecrets (Array, Set, or Record<string, string>)
  if (opts.existingSecrets) {
    if (Array.isArray(opts.existingSecrets) || opts.existingSecrets instanceof Set) {
      for (const name of opts.existingSecrets) {
        if (typeof name === "string" && name.trim()) markPresent(name.trim(), "existing");
      }
    } else if (typeof opts.existingSecrets === "object") {
      for (const [k, v] of Object.entries(opts.existingSecrets)) {
        if (v !== undefined && v !== null && String(v).length > 0) markPresent(k, "existing");
      }
    }
  }

  // 2. Local .dev.vars
  if (opts.checkDevVars !== false) {
    const devVarsPath =
      opts.devVarsPath ||
      (opts.serviceDir || spec.serviceDir ? path.join(opts.serviceDir || spec.serviceDir, ".dev.vars") : null);
    if (devVarsPath && fs.existsSync(devVarsPath)) {
      const parsed = parseDotEnvFile(devVarsPath);
      for (const [k, v] of Object.entries(parsed)) {
        if (v !== undefined && v !== "") markPresent(k, ".dev.vars");
      }
    }
  }

  // 3. Process environment variables
  if (opts.checkProcessEnv !== false) {
    const envVars = opts.envVars || process.env;
    for (const name of required) {
      if (typeof envVars[name] === "string" && envVars[name].length > 0) {
        markPresent(name, "process.env");
      }
    }
  }

  // 4. Remote Cloudflare Worker secrets (`cf workers secrets list`)
  if (opts.checkRemote === true) {
    const env = normalizeEnv(opts.env || "prod");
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

  const present = required.filter((name) => presentSet.has(name));
  const missing = required.filter((name) => !presentSet.has(name));

  return {
    ok: missing.length === 0,
    required,
    present,
    missing,
    sources,
    details,
  };
}

/**
 * Synchronizes secrets from `.dev.vars` (or `opts.values`) to Cloudflare via
 * `cf workers secrets bulk-edit` (worker secrets) and `cf secrets-store secrets create` (secrets store).
 *
 * Optionally auto-generates a 256-bit `DRIPPY_APPROVAL_SECRET` when `opts.generateApprovalSecret` is true.
 * Never logs or returns raw secret values in command summaries.
 */
export function pushSecrets(spec, serviceDir, opts = {}) {
  const env = normalizeEnv(opts.env || "prod");
  const dryRun = Boolean(opts.dryRun);
  const workerName = envResourceName(spec.name, env);
  const requiredDetails = collectRequiredSecrets(spec);

  const devVarsPath = opts.devVarsPath || path.join(serviceDir || spec.serviceDir || ".", ".dev.vars");
  const fileValues = parseDotEnvFile(devVarsPath);
  const mergedValues = {
    ...fileValues,
    ...(opts.includeProcessEnv ? Object.fromEntries(requiredDetails.map((d) => [d.name, process.env[d.name]]).filter(([, v]) => Boolean(v))) : {}),
    ...(opts.values || {}),
  };

  const generated = [];
  const needsApprovalSecret = requiredDetails.some((d) => d.name === "DRIPPY_APPROVAL_SECRET");
  if (opts.generateApprovalSecret && needsApprovalSecret && !mergedValues.DRIPPY_APPROVAL_SECRET) {
    mergedValues.DRIPPY_APPROVAL_SECRET = crypto.randomBytes(32).toString("hex");
    generated.push("DRIPPY_APPROVAL_SECRET");
  }

  const workerSecretsPayload = {};
  const workerSecretsRedacted = {};
  const workerSecretNames = [];
  const storeSecrets = [];
  const missing = [];

  for (const item of requiredDetails) {
    const val = mergedValues[item.name];
    if (val === undefined || val === null || String(val) === "") {
      missing.push(item.name);
      continue;
    }
    const strVal = String(val);
    if (item.store === "secrets_store") {
      storeSecrets.push({
        name: item.name,
        secretName: item.name.toLowerCase(),
        storeId: item.storeId || opts.defaultStoreId || "local-store",
        value: strVal,
      });
    } else {
      workerSecretNames.push(item.name);
      workerSecretsPayload[item.name] = { type: "secret_text", text: strVal };
      workerSecretsRedacted[item.name] = { type: "secret_text", text: "[REDACTED]" };
    }
  }

  const commands = [];
  const results = [];

  // 1. Atomic bulk-edit for Worker secrets
  if (workerSecretNames.length > 0) {
    const redactedCmd = [
      opts.bin || "cf",
      "workers",
      "secrets",
      "bulk-edit",
      "--worker",
      workerName,
      "--secrets",
      JSON.stringify(workerSecretsRedacted),
    ];
    commands.push(redactedCmd);

    if (dryRun) {
      results.push({
        kind: "worker_secret",
        dryRun: true,
        ok: true,
        names: workerSecretNames,
        command: redactedCmd,
      });
    } else if (opts.execFn) {
      const res = runCfJson(
        ["workers", "secrets", "bulk-edit", "--worker", workerName, "--secrets", JSON.stringify(workerSecretsPayload)],
        { ...opts, dryRun: false }
      );
      results.push({
        kind: "worker_secret",
        dryRun: false,
        ok: res.ok,
        names: workerSecretNames,
        command: redactedCmd,
        data: res.data,
      });
    } else {
      // Avoid exposing secret plaintext in OS process arguments (`ps aux`) by uploading via a 0600 temp file
      const tmpFile = path.join(os.tmpdir(), `drippy-secrets-${process.pid}-${crypto.randomBytes(6).toString("hex")}.json`);
      try {
        fs.writeFileSync(tmpFile, JSON.stringify({ secrets: workerSecretsPayload }), { mode: 0o600 });
        const res = runCfJson(
          ["workers", "secrets", "bulk-edit", "--worker", workerName, "--file", tmpFile],
          { ...opts, dryRun: false }
        );
        results.push({
          kind: "worker_secret",
          dryRun: false,
          ok: res.ok,
          names: workerSecretNames,
          command: redactedCmd,
          data: res.data,
        });
      } finally {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      }
    }
  }

  // 2. Secrets Store creations (uploaded via 0600 temp file when live to avoid exposing secret values in OS argv)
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
    } else if (typeof opts.execFn === "function") {
      const res = runCfJson(
        ["secrets-store", "secrets", "create", s.storeId, "--file", `<in-memory:${s.secretName}.json>`],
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
    } else {
      const tmpStoreFile = path.join(os.tmpdir(), `drippy-store-sec-${process.pid}-${crypto.randomBytes(6).toString("hex")}.json`);
      try {
        fs.writeFileSync(tmpStoreFile, body, { mode: 0o600 });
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
