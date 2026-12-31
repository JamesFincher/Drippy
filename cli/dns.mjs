import { execFileSync } from "node:child_process";

const DOMAIN_RE = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;

/**
 * Normalizes an arbitrary git branch or preview identifier into a RFC 1123 DNS label.
 */
export function sanitizeDnsLabel(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  if (!cleaned) {
    throw new Error(`Invalid preview branch name '${raw}' (cannot produce a valid DNS label)`);
  }
  return cleaned;
}

/** @param {string} host @param {string | null} [fallbackZone] */
function inferZone(host, fallbackZone = null) {
  if (fallbackZone) return String(fallbackZone).trim().toLowerCase();
  const parts = String(host || "").trim().toLowerCase().split(".").filter(Boolean);
  if (parts.length < 2) return null;
  return parts.slice(-2).join(".");
}

function normalizeDomains(spec, opts = {}) {
  const list = [];
  const seen = new Set();
  const rawDomains = Array.isArray(spec?.domains) ? spec.domains : [];
  for (const d of rawDomains) {
    if (!d || !d.host) continue;
    const host = String(d.host).trim().toLowerCase();
    if (!DOMAIN_RE.test(host) || seen.has(host)) continue;
    seen.add(host);
    list.push({
      host,
      zone: inferZone(host, d.zone || opts.zone),
      saas: Boolean(d.saas),
    });
  }
  if (spec?.domain) {
    const host = String(spec.domain).trim().toLowerCase();
    if (DOMAIN_RE.test(host) && !seen.has(host)) {
      seen.add(host);
      list.push({
        host,
        zone: inferZone(host, opts.zone),
        saas: false,
      });
    }
  }
  return list;
}

function hasEmailRequirement(spec) {
  if (spec?.emailConfig?.enabled) return true;
  const routes = Array.isArray(spec?.routes) ? spec.routes : [];
  for (const r of routes) {
    if (Array.isArray(r?.needs) && r.needs.includes("cf.Email")) {
      return true;
    }
  }
  const bindings = Array.isArray(spec?.bindings) ? spec.bindings : [];
  return bindings.some((b) => b?.kind === "email");
}

function formatCommand(cmd, args) {
  const escaped = args.map((a) => (/[\s"'$`\\]/.test(a) ? JSON.stringify(a) : a));
  return `${cmd} ${escaped.join(" ")}`;
}

function defaultExecCf(cmd, args) {
  const stdout = execFileSync(cmd, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { ok: true, stdout: stdout || "", stderr: "" };
}

/** @param {{ id: string, kind: string, subtype?: string | null, action?: string, recordId?: string | null, zone?: string | null, record?: any, comment?: string | null }} op */
function buildDnsRecordOp({
  id,
  kind,
  subtype = null,
  action = "create",
  recordId = null,
  zone,
  record,
  comment = null,
}) {
  const payload = { ...record };
  if (comment && !payload.comment) payload.comment = comment;
  const args = ["dns", "records", action];
  if ((action === "edit" || action === "update" || action === "delete") && recordId) {
    args.push(String(recordId));
  }
  if (zone) args.push("--zone", zone);
  if (action === "delete") {
    args.push("--force");
  } else {
    args.push("--body", JSON.stringify(payload));
  }
  return {
    id,
    kind,
    subtype,
    action,
    zone,
    type: payload.type,
    name: payload.name,
    content: payload.content,
    proxied: Boolean(payload.proxied),
    record: payload,
    cmd: "cf",
    args,
    command: formatCommand("cf", args),
  };
}

/**
 * Computes the desired Cloudflare DNS records, Worker trigger deployments,
 * Cloudflare for SaaS custom hostnames, ephemeral preview URLs, and email
 * deliverability DNS records (MX, SPF, DKIM, DMARC) from a parsed BloodWorker spec.
 */
export function planDnsRecords(spec, opts = {}) {
  const serviceName = spec?.name || "bloodworker-service";
  const domains = normalizeDomains(spec, opts);
  const baseDomain =
    (opts.baseDomain ? String(opts.baseDomain).trim().toLowerCase() : null) ||
    domains[0]?.host ||
    (spec?.domain ? String(spec.domain).trim().toLowerCase() : null);
  const defaultZone =
    (opts.zone ? String(opts.zone).trim().toLowerCase() : null) ||
    domains[0]?.zone ||
    (baseDomain ? inferZone(baseDomain) : null);
  const workerOrigin =
    opts.workerOrigin ||
    `${serviceName}.workers.dev`;
  const existingRecordIds = opts.existingRecordIds || {};

  const operations = [];
  const records = [];
  const customHostnames = [];
  const teardownOperations = [];
  const zonesTriggered = new Set();

  // 1. Public custom domains & Multi-tenant Cloudflare for SaaS custom hostnames
  for (const d of domains) {
    if (d.saas) {
      const chArgs = [
        "custom-hostnames",
        "create",
        ...(d.zone ? ["--zone", d.zone] : []),
        "--hostname",
        d.host,
        "--ssl-method",
        opts.sslMethod || "txt",
        "--ssl-type",
        "dv",
      ];
      if (opts.fallbackOrigin) {
        chArgs.push("--custom-origin-server", String(opts.fallbackOrigin));
      }
      const listArgs = [
        "custom-hostnames",
        "list",
        ...(d.zone ? ["--zone", d.zone] : []),
        "--hostname",
        d.host,
      ];
      const deleteArgs = [
        "custom-hostnames",
        "delete",
        "<custom_hostname_id>",
        ...(d.zone ? ["--zone", d.zone] : []),
        "--force",
      ];
      const op = {
        id: `custom-hostname:${d.host}`,
        kind: "custom_hostname",
        action: "create",
        hostname: d.host,
        zone: d.zone,
        saas: true,
        cmd: "cf",
        args: chArgs,
        command: formatCommand("cf", chArgs),
        listArgs,
        deleteArgs,
      };
      customHostnames.push({ hostname: d.host, zone: d.zone, sslMethod: opts.sslMethod || "txt" });
      operations.push(op);
      continue;
    }

    const existingId = existingRecordIds[d.host] || null;
    const action = existingId ? (opts.useEdit ? "edit" : "update") : "create";
    const record = {
      type: "CNAME",
      name: d.host,
      content: workerOrigin,
      proxied: true,
      ttl: 1,
    };
    const dnsOp = buildDnsRecordOp({
      id: `dns:cname:${d.host}`,
      kind: "dns_record",
      subtype: "custom_domain",
      action,
      recordId: existingId,
      zone: d.zone,
      record,
      comment: `Managed by BloodWorker (${serviceName})`,
    });
    records.push(record);
    operations.push(dnsOp);

    if (d.zone && !zonesTriggered.has(d.zone)) {
      zonesTriggered.add(d.zone);
      const trigArgs = [
        "workers",
        "triggers",
        "deploy",
        "--zone",
        d.zone,
        "--worker",
        serviceName,
      ];
      operations.push({
        id: `worker-triggers:${d.zone}`,
        kind: "worker_trigger",
        action: "deploy",
        hostname: d.host,
        zone: d.zone,
        cmd: "cf",
        args: trigArgs,
        command: formatCommand("cf", trigArgs),
      });
    }
  }

  // 2. Ephemeral preview URL (<branch>.preview.<baseDomain>) + clean teardown plan
  let previewHost = null;
  let previewUrl = null;
  if (opts.previewBranch) {
    const slug = sanitizeDnsLabel(opts.previewBranch);
    const previewBase = baseDomain || defaultZone;
    if (!previewBase || !DOMAIN_RE.test(previewBase)) {
      throw new Error(
        `Cannot compute preview DNS for branch '${opts.previewBranch}' without a service domain or opts.baseDomain`
      );
    }
    const previewZone = inferZone(previewBase, defaultZone);
    previewHost = `${slug}.preview.${previewBase}`;
    previewUrl = `https://${previewHost}`;
    const previewTarget = opts.previewOrigin || `${slug}-${serviceName}.workers.dev`;
    const existingPreviewId = existingRecordIds[previewHost] || null;
    const previewAction = existingPreviewId ? "update" : "create";
    const previewRecord = {
      type: "CNAME",
      name: previewHost,
      content: previewTarget,
      proxied: true,
      ttl: 1,
    };
    const previewOp = buildDnsRecordOp({
      id: `preview:cname:${previewHost}`,
      kind: "preview_dns",
      subtype: "preview_branch",
      action: previewAction,
      recordId: existingPreviewId,
      zone: previewZone,
      record: previewRecord,
      comment: `BloodWorker preview (${serviceName}:${slug})`,
    });
    records.push(previewRecord);
    operations.push(previewOp);

    const previewTrigArgs = [
      "workers",
      "triggers",
      "deploy",
      ...(previewZone ? ["--zone", previewZone] : []),
      "--worker",
      `${serviceName}-${slug}`,
    ];
    operations.push({
      id: `preview:triggers:${slug}`,
      kind: "worker_trigger",
      action: "deploy",
      hostname: previewHost,
      zone: previewZone,
      cmd: "cf",
      args: previewTrigArgs,
      command: formatCommand("cf", previewTrigArgs),
    });

    const listArgs = [
      "dns",
      "records",
      "list",
      ...(previewZone ? ["--zone", previewZone] : []),
      "--name",
      previewHost,
      "--type",
      "CNAME",
    ];
    const deleteArgs = [
      "dns",
      "records",
      "delete",
      existingPreviewId || "<record_id>",
      ...(previewZone ? ["--zone", previewZone] : []),
      "--force",
    ];
    teardownOperations.push(
      {
        id: `teardown:list:${previewHost}`,
        kind: "preview_teardown_lookup",
        action: "list",
        name: previewHost,
        zone: previewZone,
        cmd: "cf",
        args: listArgs,
        command: formatCommand("cf", listArgs),
      },
      {
        id: `teardown:delete:${previewHost}`,
        kind: "preview_teardown",
        action: "delete",
        name: previewHost,
        zone: previewZone,
        cmd: "cf",
        args: deleteArgs,
        command: formatCommand("cf", deleteArgs),
      }
    );
  }

  // 3. Email deliverability DNS (MX, SPF TXT, DKIM TXT, DMARC TXT)
  let emailDomain = null;
  if (hasEmailRequirement(spec)) {
    const addr = spec?.emailConfig?.address || "";
    const addrDomain = addr.includes("@") ? addr.split("@")[1].trim().toLowerCase() : null;
    emailDomain =
      (spec?.emailConfig?.domain ? String(spec.emailConfig.domain).trim().toLowerCase() : null) ||
      addrDomain ||
      baseDomain ||
      defaultZone;
    if (emailDomain && DOMAIN_RE.test(emailDomain)) {
      const emailZone = inferZone(emailDomain, defaultZone);
      const dkimSelector = opts.dkimSelector || "cf2024-1";
      const emailSpecs = [
        {
          subtype: "mx",
          record: {
            type: "MX",
            name: emailDomain,
            content: opts.mxTarget || "route1.mx.cloudflare.net",
            priority: Number.isInteger(opts.mxPriority) ? opts.mxPriority : 10,
            proxied: false,
            ttl: 1,
          },
        },
        {
          subtype: "spf",
          record: {
            type: "TXT",
            name: emailDomain,
            content: opts.spfValue || "v=spf1 include:_spf.mx.cloudflare.net ~all",
            proxied: false,
            ttl: 1,
          },
        },
        {
          subtype: "dkim",
          record: {
            type: "TXT",
            name: `${dkimSelector}._domainkey.${emailDomain}`,
            content:
              opts.dkimValue ||
              "v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQBLOODWDKIMKEY",
            proxied: false,
            ttl: 1,
          },
        },
        {
          subtype: "dmarc",
          record: {
            type: "TXT",
            name: `_dmarc.${emailDomain}`,
            content:
              opts.dmarcValue ||
              `v=DMARC1; p=quarantine; rua=mailto:dmarc@${emailDomain}`,
            proxied: false,
            ttl: 1,
          },
        },
      ];

      for (const item of emailSpecs) {
        const key = `${item.record.type}:${item.record.name}`;
        const existingId = existingRecordIds[key] || null;
        const op = buildDnsRecordOp({
          id: `email:${item.subtype}:${item.record.name}`,
          kind: "email_dns",
          subtype: item.subtype,
          action: existingId ? "update" : "create",
          recordId: existingId,
          zone: emailZone,
          record: item.record,
          comment: `BloodWorker email ${item.subtype.toUpperCase()} (${serviceName})`,
        });
        records.push(item.record);
        operations.push(op);
      }
    }
  }

  return {
    service: serviceName,
    zone: defaultZone,
    domains,
    previewHost,
    previewUrl,
    emailDomain,
    records,
    customHostnames,
    operations,
    teardownOperations,
  };
}

/**
 * Executes or dry-runs planned Cloudflare DNS and custom-hostname operations.
 */
export async function syncDnsRecords(spec, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const execFn = typeof opts.execFn === "function" ? opts.execFn : defaultExecCf;
  const plan = planDnsRecords(spec, opts);
  const results = [];
  let allOk = true;

  for (const op of plan.operations) {
    if (dryRun) {
      results.push({
        ...op,
        ok: true,
        dryRun: true,
        executed: false,
        status: "dry_run",
      });
      continue;
    }
    try {
      const out = await execFn(op.cmd, op.args, op);
      const ok = out === undefined ? true : out?.ok !== false;
      if (!ok) allOk = false;
      results.push({
        ...op,
        ok,
        dryRun: false,
        executed: true,
        status: ok ? "applied" : "failed",
        output: out,
      });
    } catch (err) {
      allOk = false;
      results.push({
        ...op,
        ok: false,
        dryRun: false,
        executed: true,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
      if (!opts.continueOnError) break;
    }
  }

  return {
    ok: allOk,
    dryRun,
    zone: plan.zone,
    previewHost: plan.previewHost,
    previewUrl: plan.previewUrl,
    operations: results,
    teardownOperations: plan.teardownOperations,
  };
}

/**
 * Builds and executes (or dry-runs) DNS deletion for `<branch>.preview.<baseDomain>`.
 */
export async function teardownPreviewDns(spec, branch, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const execFn = typeof opts.execFn === "function" ? opts.execFn : defaultExecCf;
  const slug = sanitizeDnsLabel(branch);
  const domains = normalizeDomains(spec, opts);
  const baseDomain =
    (opts.baseDomain ? String(opts.baseDomain).trim().toLowerCase() : null) ||
    domains[0]?.host ||
    (spec?.domain ? String(spec.domain).trim().toLowerCase() : null);
  const zone =
    (opts.zone ? String(opts.zone).trim().toLowerCase() : null) ||
    domains[0]?.zone ||
    (baseDomain ? inferZone(baseDomain) : null);

  if (!baseDomain || !DOMAIN_RE.test(baseDomain)) {
    throw new Error(
      `Cannot teardown preview DNS for branch '${branch}' without a service domain or opts.baseDomain`
    );
  }

  const previewHost = `${slug}.preview.${baseDomain}`;
  const previewUrl = `https://${previewHost}`;
  const operations = [];
  const deletedIds = [];
  let allOk = true;

  const makeDeleteOp = (recordId) => {
    const args = [
      "dns",
      "records",
      "delete",
      recordId,
      ...(zone ? ["--zone", zone] : []),
      "--force",
    ];
    return {
      id: `teardown:delete:${previewHost}:${recordId}`,
      kind: "preview_teardown",
      action: "delete",
      name: previewHost,
      recordId,
      zone,
      cmd: "cf",
      args,
      command: formatCommand("cf", args),
    };
  };

  if (opts.recordId) {
    const delOp = makeDeleteOp(String(opts.recordId));
    if (dryRun) {
      operations.push({ ...delOp, ok: true, dryRun: true, executed: false, status: "dry_run" });
    } else {
      try {
        const out = await execFn(delOp.cmd, delOp.args, delOp);
        const ok = out === undefined ? true : out?.ok !== false;
        if (!ok) allOk = false;
        else deletedIds.push(String(opts.recordId));
        operations.push({ ...delOp, ok, dryRun: false, executed: true, status: ok ? "deleted" : "failed", output: out });
      } catch (err) {
        allOk = false;
        operations.push({
          ...delOp,
          ok: false,
          dryRun: false,
          executed: true,
          status: "error",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { ok: allOk, dryRun, branch: slug, previewHost, previewUrl, zone, operations, deletedIds };
  }

  const listArgs = [
    "dns",
    "records",
    "list",
    ...(zone ? ["--zone", zone] : []),
    "--name",
    previewHost,
    "--type",
    "CNAME",
  ];
  const listOp = {
    id: `teardown:list:${previewHost}`,
    kind: "preview_teardown_lookup",
    action: "list",
    name: previewHost,
    zone,
    cmd: "cf",
    args: listArgs,
    command: formatCommand("cf", listArgs),
  };

  if (dryRun) {
    operations.push({ ...listOp, ok: true, dryRun: true, executed: false, status: "dry_run" });
    const plannedDel = makeDeleteOp("<record_id>");
    operations.push({ ...plannedDel, ok: true, dryRun: true, executed: false, status: "dry_run" });
    return { ok: true, dryRun: true, branch: slug, previewHost, previewUrl, zone, operations, deletedIds };
  }

  let matchedIds = [];
  try {
    const listRes = await execFn(listOp.cmd, listOp.args, listOp);
    operations.push({ ...listOp, ok: true, dryRun: false, executed: true, status: "listed", output: listRes });
    const rawText = typeof listRes === "string" ? listRes : listRes?.stdout || "";
    if (Array.isArray(listRes?.records)) {
      matchedIds = listRes.records.map((r) => r?.id).filter(Boolean).map(String);
    } else if (rawText.trim()) {
      try {
        const parsed = JSON.parse(rawText);
        const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.result) ? parsed.result : [];
        matchedIds = arr.map((r) => r?.id).filter(Boolean).map(String);
      } catch {
        matchedIds = [];
      }
    }
  } catch (err) {
    allOk = false;
    operations.push({
      ...listOp,
      ok: false,
      dryRun: false,
      executed: true,
      status: "error",
      error: err instanceof Error ? err.message : String(err),
    });
    return { ok: false, dryRun: false, branch: slug, previewHost, previewUrl, zone, operations, deletedIds };
  }

  for (const id of matchedIds) {
    const delOp = makeDeleteOp(id);
    try {
      const out = await execFn(delOp.cmd, delOp.args, delOp);
      const ok = out === undefined ? true : out?.ok !== false;
      if (!ok) allOk = false;
      else deletedIds.push(id);
      operations.push({ ...delOp, ok, dryRun: false, executed: true, status: ok ? "deleted" : "failed", output: out });
    } catch (err) {
      allOk = false;
      operations.push({
        ...delOp,
        ok: false,
        dryRun: false,
        executed: true,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { ok: allOk, dryRun: false, branch: slug, previewHost, previewUrl, zone, operations, deletedIds };
}
