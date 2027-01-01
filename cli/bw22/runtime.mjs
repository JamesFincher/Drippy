/**
 * BloodWorker 2.2 · Trusted Workerd Scenario Replayer, Persisted-State Oracle Evaluator,
 * and 6-Mutant Verification Suite (`BW-022` §§2, 3.3, 6.1, 6.3, 7 T04–T07).
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateWorkerTs } from "../codegen-worker.mjs";
import { buildAndWireFabricGraph } from "../fabric.mjs";
import { buildService } from "../index.mjs";
import { parseBloodSpec, resolveServiceEntry } from "../parser.mjs";
import { bootMesh } from "../scenarios/mesh-runner.mjs";
import {
  BW22_SCHEMA_VERSION,
  Bw22ContractError,
  canonicalJson,
  computeContractDigest,
  sha256Hex,
  validateEvidence,
  validateFabricGraph,
  validateScenario,
} from "./contracts.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");

export const ALLOC_RULE_IDS = Object.freeze([
  "ALLOC-01",
  "ALLOC-02",
  "ALLOC-03",
  "ALLOC-04",
  "ALLOC-05",
  "ALLOC-06",
]);

export const ALLOC_ORACLE_BY_RULE = Object.freeze({
  "ALLOC-01": "single_commit",
  "ALLOC-02": "mutually_exclusive_commit_release",
  "ALLOC-03": "response_backed_by_commit",
  "ALLOC-04": "tenant_key_independence",
  "ALLOC-05": "exhausted_uncertain_reaches_review",
  "ALLOC-06": "atomic_single_unit_capacity",
});

/** @type {Map<string, { tempDir: string, services: Array<Record<string, any>>, artifactDigests: Record<string, string> }>} */
const buildArtifactCache = new Map();

process.on("exit", () => {
  for (const entry of buildArtifactCache.values()) {
    try {
      fs.rmSync(entry.tempDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error on exit
    }
  }
  buildArtifactCache.clear();
});

/**
 * Parses `key="value"` / `key=123` pairs from a BloodWorker comment directive line.
 * @param {string} raw
 * @returns {Record<string, string | boolean>}
 */
function parseDirectiveAttrs(raw) {
  /** @type {Record<string, string | boolean>} */
  const attrs = {};
  let i = 0;
  const n = raw.length;
  while (i < n) {
    while (i < n && (raw[i] === " " || raw[i] === "\t")) i++;
    if (i >= n) break;
    const ks = i;
    while (i < n && raw[i] !== "=" && raw[i] !== " " && raw[i] !== "\t") i++;
    const key = raw.slice(ks, i);
    if (!key) break;
    if (i >= n || raw[i] !== "=") {
      attrs[key] = true;
      continue;
    }
    i++;
    if (i < n && raw[i] === '"') {
      i++;
      let val = "";
      while (i < n) {
        if (raw[i] === "\\" && i + 1 < n) {
          val += raw[i + 1];
          i += 2;
        } else if (raw[i] === '"') {
          i++;
          break;
        } else {
          val += raw[i++];
        }
      }
      attrs[key] = val;
    } else {
      const vs = i;
      while (i < n && raw[i] !== " " && raw[i] !== "\t") i++;
      attrs[key] = raw.slice(vs, i);
    }
  }
  return attrs;
}

/**
 * @param {string} serviceName
 * @returns {string}
 */
function defaultRpcBindingName(serviceName) {
  return `${serviceName.toUpperCase().replace(/-/g, "_")}_SVC`;
}

/**
 * @param {string} text
 * @returns {string}
 */
function stripJsoncLineComments(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith("//"))
    .join("\n");
}

/**
 * Copies a fabric workspace to an isolated temp directory while excluding generated `.bw/` and `node_modules/`.
 * @param {string} srcDir
 * @param {string} destDir
 */
function copyCleanWorkspace(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name === ".bw" || entry.name === "node_modules" || entry.name === ".git" || entry.name === ".wrangler") {
      continue;
    }
    const s = path.join(srcDir, entry.name);
    const d = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyCleanWorkspace(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

/**
 * Parses `fabric.blood` + service specs into a validated BW-022 `FabricGraph` and runtime wiring metadata.
 * @param {string} workspaceDir
 * @returns {{
 *   graph: Record<string, any>,
 *   serviceSpecs: Map<string, any>,
 *   servicePaths: Map<string, string>,
 *   printedWorkflowsByService: Map<string, Array<Record<string, any>>>,
 *   approvedEdgesByService: Map<string, Array<Record<string, any>>>,
 *   inboundEdgesByService: Map<string, Array<Record<string, any>>>,
 *   serviceBindingsByService: Map<string, Array<Record<string, any>>>,
 *   obligations: Array<Record<string, any>>,
 *   deployOrder: string[]
 * }}
 */
export function loadAllocationFabricWorkspace(workspaceDir) {
  const rootDir = path.resolve(workspaceDir);
  const fabricFile = path.join(rootDir, "fabric.blood");
  if (!fs.existsSync(fabricFile)) {
    throw new Bw22ContractError("BW_FABRIC_NOT_FOUND", `Missing fabric.blood in '${rootDir}'`);
  }
  const src = fs.readFileSync(fabricFile, "utf8");
  const lines = src.split(/\r?\n/);

  /** @type {Record<string, any>} */
  let fabricMeta = { name: "fabric", version: "2.2.0", profile: "verified", tenant_key: "tenant_id" };
  /** @type {Array<{ name: string, path: string, public_prefix?: string }>} */
  const services = [];
  /** @type {Array<Record<string, any>>} */
  const edges = [];
  /** @type {Array<Record<string, any>>} */
  const rawWorkflows = [];
  /** @type {Record<string, any> | null} */
  let activeWorkflow = null;
  /** @type {Array<Record<string, any>>} */
  const obligations = [];

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const m = /^\/\/\/?\s+@(?:bloodworker|bw)\.([a-zA-Z0-9_]+)(?:\s+(.*))?$/.exec(trimmed);
    if (!m) continue;
    const directive = m[1];
    const attrs = parseDirectiveAttrs(m[2] || "");

    if (directive === "fabric") {
      fabricMeta = {
        name: String(attrs.name || "fabric"),
        version: String(attrs.version || "2.2.0"),
        profile: String(attrs.profile || "verified"),
        tenant_key: String(attrs.tenant_key || "tenant_id"),
      };
    } else if (directive === "service_ref") {
      const name = String(attrs.name || "").trim();
      const relPath = String(attrs.path || "").trim();
      services.push({
        name,
        path: relPath,
        ...(typeof attrs.public_prefix === "string" ? { public_prefix: attrs.public_prefix } : {}),
      });
    } else if (directive === "edge") {
      const scopes =
        typeof attrs.scopes === "string"
          ? attrs.scopes.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
          : [];
      edges.push({
        from: String(attrs.from || "").trim(),
        to: String(attrs.to || "").trim(),
        via: String(attrs.via || "rpc").trim(),
        ...(typeof attrs.binding === "string" ? { binding: attrs.binding.trim() } : {}),
        ...(typeof attrs.route === "string" ? { route: attrs.route.trim() } : {}),
        scopes,
      });
    } else if (directive === "workflow") {
      const keyFields =
        typeof attrs.key === "string"
          ? attrs.key.split(",").map((s) => s.trim()).filter(Boolean)
          : ["tenant_id", "request_id"];
      const terminal =
        typeof attrs.terminal === "string"
          ? attrs.terminal.split(",").map((s) => s.trim()).filter(Boolean)
          : [];
      activeWorkflow = {
        id: String(attrs.id || "").trim(),
        service: String(attrs.service || "").trim(),
        initial: String(attrs.initial || "pending").trim(),
        key: keyFields,
        terminal,
        recovery: String(attrs.recovery || "review").trim(),
        max_mutating_attempts: attrs.max_mutating_attempts !== undefined ? Number(attrs.max_mutating_attempts) : 3,
        max_lookup_attempts: attrs.max_lookup_attempts !== undefined ? Number(attrs.max_lookup_attempts) : 2,
        transitions: [],
      };
      rawWorkflows.push(activeWorkflow);
    } else if (directive === "transition") {
      if (!activeWorkflow) {
        throw new Bw22ContractError("BW_GRAPH_SCHEMA_INVALID", `Orphan @bloodworker.transition at line ${i + 1}`);
      }
      /** @type {Record<string, string>} */
      const outcomes = {};
      const rawOut = typeof attrs.outcomes === "string" ? attrs.outcomes : "";
      for (const pair of rawOut.split(",").map((s) => s.trim()).filter(Boolean)) {
        const idx = pair.indexOf(":");
        if (idx > 0) {
          outcomes[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim();
        }
      }
      activeWorkflow.transitions.push({
        id: String(attrs.id || "").trim(),
        from: String(attrs.from || "").trim(),
        call: String(attrs.call || "").trim(),
        outcomes,
      });
    } else if (directive === "obligation") {
      obligations.push({
        rule_id: String(attrs.id || "").trim(),
        subject: String(attrs.subject || "").trim(),
        oracle: String(attrs.oracle || "").trim(),
        evidence_types:
          typeof attrs.evidence === "string"
            ? attrs.evidence.split(",").map((s) => s.trim()).filter(Boolean)
            : [],
      });
    }
  }

  /** @type {Map<string, any>} */
  const serviceSpecs = new Map();
  /** @type {Map<string, string>} */
  const servicePaths = new Map();
  /** @type {Array<Record<string, any>>} */
  const operations = [];
  /** @type {Map<string, Record<string, any>>} */
  const routeByCall = new Map();

  for (const svc of services) {
    const absSvcDir = path.resolve(rootDir, svc.path);
    const { serviceFile, serviceDir } = resolveServiceEntry(absSvcDir);
    const svcSrc = fs.readFileSync(serviceFile, "utf8");
    const spec = parseBloodSpec(svcSrc, serviceFile, serviceDir);
    serviceSpecs.set(svc.name, spec);
    servicePaths.set(svc.name, absSvcDir);

    for (const r of spec.routes || []) {
      if (r.id === "health") continue;
      /** @type {Set<string>} */
      const declaredOutcomes = new Set();
      for (const ret of r.returns || []) {
        if (typeof ret.outcome === "string" && ret.outcome.trim() && ret.outcome.trim() !== "unknown") {
          declaredOutcomes.add(ret.outcome.trim());
        }
        for (const f of ret.fields || []) {
          if (f.field === "outcome" && f.kind === "enum" && Array.isArray(f.values)) {
            for (const v of f.values) {
              if (v !== "unknown") declaredOutcomes.add(v);
            }
          }
        }
      }
      const opRecord = {
        service: svc.name,
        route_id: r.id,
        method: r.method,
        pattern: r.pattern,
        tier: r.tier,
        outcomes: [...declaredOutcomes],
      };
      operations.push(opRecord);
      routeByCall.set(`${svc.name}.${r.id}`, { ...opRecord, cost: r.cost });
    }
  }

  /** @type {Map<string, Array<Record<string, any>>>} */
  const printedWorkflowsByService = new Map();
  /** @type {Map<string, Array<Record<string, any>>>} */
  const approvedEdgesByService = new Map();
  /** @type {Map<string, Array<Record<string, any>>>} */
  const inboundEdgesByService = new Map();
  /** @type {Map<string, Array<Record<string, any>>>} */
  const serviceBindingsByService = new Map();

  for (const svc of services) {
    const spec = serviceSpecs.get(svc.name);
    /** @type {Array<Record<string, any>>} */
    const bindings = [];
    /** @type {Array<Record<string, any>>} */
    const approved = [];

    for (const edge of edges) {
      if (edge.from === svc.name && edge.via === "rpc") {
        const depOnCaller = (spec?.serviceDeps || []).find((/** @type {any} */ d) => d.service === edge.to);
        const bindingName = edge.binding || depOnCaller?.binding || defaultRpcBindingName(edge.to);
        if (!bindings.some((b) => b.binding === bindingName && b.service === edge.to)) {
          bindings.push({
            binding: bindingName,
            service: edge.to,
            entrypoint: "BwRpcEntrypoint",
          });
        }
        const targetSpec = serviceSpecs.get(edge.to);
        const edgeScopes = [...(edge.scopes || [])];
        const edgeReadOnly =
          edgeScopes.length > 0 &&
          edgeScopes.every((sc) => {
            const low = String(sc).trim().toLowerCase();
            return low === "read_only" || low === "read" || low.endsWith(":read") || low.endsWith(".read");
          });
        for (const r of targetSpec?.routes || []) {
          const rReadOnly = r.method === "GET" || r.method === "HEAD" || r.method === "OPTIONS";
          if (!rReadOnly && edgeReadOnly) continue;
          approved.push({
            binding: bindingName,
            service: edge.to,
            targetService: edge.to,
            method: r.method,
            pathPattern: r.pattern,
            scopes: edgeScopes,
            maxHops: 4,
            cost: r.cost ?? 1,
          });
        }
      }
      if (edge.to === svc.name && edge.via === "rpc") {
        const list = inboundEdgesByService.get(svc.name) || [];
        list.push({
          from: edge.from,
          to: edge.to,
          via: "rpc",
          ...(edge.route ? { route: edge.route } : {}),
          scopes: [...(edge.scopes || [])],
        });
        inboundEdgesByService.set(svc.name, list);
      }
    }

    for (const dep of spec?.serviceDeps || []) {
      const bName = dep.binding || defaultRpcBindingName(dep.service);
      if (!bindings.some((b) => b.binding === bName && b.service === dep.service)) {
        bindings.push({ binding: bName, service: dep.service, entrypoint: "BwRpcEntrypoint" });
      }
    }
    serviceBindingsByService.set(svc.name, bindings);
    approvedEdgesByService.set(svc.name, approved);
  }

  for (const wf of rawWorkflows) {
    const callerBindings = serviceBindingsByService.get(wf.service) || [];
    const printedTransitions = wf.transitions.map((/** @type {any} */ tr) => {
      const dot = tr.call.indexOf(".");
      const targetService = dot > 0 ? tr.call.slice(0, dot) : "";
      const targetRouteId = dot > 0 ? tr.call.slice(dot + 1) : tr.call;
      const opMeta = routeByCall.get(tr.call);
      const bEntry = callerBindings.find((b) => b.service === targetService);
      const kind =
        opMeta?.tier === "read_only" || opMeta?.method === "GET" || targetRouteId === "lookup"
          ? "lookup"
          : "mutating";
      return {
        id: tr.id,
        from: tr.from,
        call: tr.call,
        targetService,
        targetRouteId,
        binding: bEntry?.binding || defaultRpcBindingName(targetService),
        ...(opMeta?.method ? { method: opMeta.method } : {}),
        ...(opMeta?.pattern ? { pathPattern: opMeta.pattern } : {}),
        kind,
        outcomes: { ...tr.outcomes },
      };
    });
    const list = printedWorkflowsByService.get(wf.service) || [];
    list.push({
      id: wf.id,
      service: wf.service,
      initial: wf.initial,
      keyFields: [...wf.key],
      terminal: [...wf.terminal],
      recovery: wf.recovery,
      maxMutatingAttempts: wf.max_mutating_attempts,
      maxLookupAttempts: wf.max_lookup_attempts,
      transitions: printedTransitions,
    });
    printedWorkflowsByService.set(wf.service, list);
  }

  // Topological deploy order: callees before callers
  /** @type {Map<string, Set<string>>} */
  const depsMap = new Map(services.map((s) => [s.name, new Set()]));
  for (const e of edges) {
    if (depsMap.has(e.from) && depsMap.has(e.to)) {
      depsMap.get(e.from)?.add(e.to);
    }
  }
  /** @type {string[]} */
  const deployOrder = [];
  const remaining = new Set(services.map((s) => s.name));
  while (remaining.size > 0) {
    const ready = [...remaining].filter((n) => [...(depsMap.get(n) || [])].every((d) => !remaining.has(d))).sort();
    if (ready.length === 0) {
      deployOrder.push(...[...remaining].sort());
      break;
    }
    const next = ready[0];
    remaining.delete(next);
    deployOrder.push(next);
  }

  const graphBase = {
    schema_version: BW22_SCHEMA_VERSION,
    kind: "FabricGraph",
    graph_id: fabricMeta.name,
    fabric: fabricMeta,
    services,
    edges,
    operations,
    workflows: rawWorkflows,
    effects: [],
  };
  const graph_digest = computeContractDigest(graphBase);
  const graph = validateFabricGraph({ ...graphBase, graph_digest });

  return {
    graph,
    serviceSpecs,
    servicePaths,
    printedWorkflowsByService,
    approvedEdgesByService,
    inboundEdgesByService,
    serviceBindingsByService,
    obligations,
    deployOrder,
  };
}

/**
 * Injects `workflows` into `SERVICE_CONFIG` inside `.bw/<svc>/worker.ts` when not yet emitted by `codegen-worker.mjs`.
 * @param {string} workerTsPath
 * @param {Array<Record<string, any>>} printedWorkflows
 */
function injectWorkflowsIntoWorkerTs(workerTsPath, printedWorkflows) {
  if (!printedWorkflows || printedWorkflows.length === 0 || !fs.existsSync(workerTsPath)) return;
  const raw = fs.readFileSync(workerTsPath, "utf8");
  if (raw.includes('"workflows":')) return;

  const marker = "\n};\n\nregisterServiceWasm(bwWasm);";
  const altMarker = "\n};\n";
  const idx = raw.indexOf(marker) >= 0 ? raw.indexOf(marker) : raw.lastIndexOf(altMarker);
  if (idx < 0) return;

  const workflowsJson = JSON.stringify(printedWorkflows, null, 2)
    .split("\n")
    .map((line, li) => (li === 0 ? line : `  ${line}`))
    .join("\n");
  const patched = `${raw.slice(0, idx)},\n  "workflows": ${workflowsJson}${raw.slice(idx)}`;
  fs.writeFileSync(workerTsPath, patched, "utf8");
}

/**
 * Computes a source fingerprint across workspace `.blood` files + `runtime/worker/service-do.ts`.
 * @param {string} workspaceDir
 * @returns {string}
 */
function computeWorkspaceSourceHash(workspaceDir) {
  /** @type {string[]} */
  const chunks = [];
  const walk = (/** @type {string} */ dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (entry.name === ".bw" || entry.name === "node_modules" || entry.name === ".git") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".blood")) {
        chunks.push(`${path.relative(workspaceDir, full)}\0${sha256Hex(fs.readFileSync(full))}`);
      }
    }
  };
  walk(workspaceDir);
  const serviceDoPath = path.join(REPO_ROOT, "runtime", "worker", "service-do.ts");
  if (fs.existsSync(serviceDoPath)) {
    chunks.push(`runtime/worker/service-do.ts\0${sha256Hex(fs.readFileSync(serviceDoPath))}`);
  }
  return sha256Hex(chunks.join("\n"));
}

/**
 * Builds and wires an isolated copy of the fabric workspace into `os.tmpdir()`.
 * @param {string} workspaceDir
 * @param {ReturnType<typeof loadAllocationFabricWorkspace>} loaded
 * @param {{ fast?: boolean, noCache?: boolean }} [opts]
 * @returns {{ tempDir: string, services: Array<Record<string, any>>, artifactDigests: Record<string, string> }}
 */
function buildIsolatedFabricArtifacts(workspaceDir, loaded, opts = {}) {
  const srcHash = computeWorkspaceSourceHash(workspaceDir);
  if (!opts.noCache && buildArtifactCache.has(srcHash)) {
    return /** @type {any} */ (buildArtifactCache.get(srcHash));
  }

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw22-runtime-build-"));
  copyCleanWorkspace(workspaceDir, tempDir);
  const isolatedLoaded = loadAllocationFabricWorkspace(tempDir);

  /** @type {Array<Record<string, any>>} */
  const builtServices = [];
  let builtViaFabricCli = false;

  try {
    const res = buildAndWireFabricGraph(tempDir, {
      quiet: true,
      fast: Boolean(opts.fast),
    });
    for (const s of res.services || []) {
      builtServices.push({
        name: s.service,
        outDir: s.outDir,
        wasmOutPath: s.wasmOutPath,
        wasmBytes: s.wasmBytes,
        wasmGzipBytes: s.wasmGzipBytes,
      });
    }
    builtViaFabricCli = true;
  } catch (err) {
    const code = /** @type {any} */ (err)?.code;
    if (code !== "FABRIC_UNKNOWN_DIRECTIVE") {
      fs.rmSync(tempDir, { recursive: true, force: true });
      throw err;
    }
  }

  if (!builtViaFabricCli) {
    for (const svcName of isolatedLoaded.deployOrder) {
      const svcDir = /** @type {string} */ (isolatedLoaded.servicePaths.get(svcName));
      const build = buildService(svcDir, {
        quiet: true,
        fast: Boolean(opts.fast),
        includeFabricRpc: true,
      });
      const bindings = isolatedLoaded.serviceBindingsByService.get(svcName) || [];
      const approvedRpcEdges = isolatedLoaded.approvedEdgesByService.get(svcName) || [];
      const inboundRpcEdges = isolatedLoaded.inboundEdgesByService.get(svcName) || [];

      for (const wfName of ["wrangler.jsonc", "wrangler.local.jsonc"]) {
        const wPath = path.join(build.outDir, wfName);
        if (!fs.existsSync(wPath)) continue;
        const cfg = JSON.parse(stripJsoncLineComments(fs.readFileSync(wPath, "utf8")));
        cfg.name = svcName;
        cfg.vars = {
          ...(cfg.vars || {}),
          BLOODWORKER_SERVICE_NAME: svcName,
          BLOODWORKER_FABRIC_TRANSPORT: "service_binding_rpc",
          ...(build.spec?.profile && build.spec.profile !== "legacy" ? { BLOODWORKER_PROFILE: build.spec.profile } : {}),
        };
        if (bindings.length > 0) {
          cfg.services = bindings;
        }
        fs.writeFileSync(wPath, `${JSON.stringify(cfg, null, 2)}\n`, "utf8");
      }

      const workerSpec = {
        ...build.spec,
        serviceDeps:
          bindings.length > 0
            ? bindings.map((b) => ({ service: b.service, binding: b.binding }))
            : build.spec.serviceDeps || [],
      };
      const workerTsPath = path.join(build.outDir, "worker.ts");
      fs.writeFileSync(
        workerTsPath,
        generateWorkerTs(workerSpec, {
          includeFabricRpc: true,
          hasExtMiddleware: fs.existsSync(path.join(build.outDir, "ext", "middleware.ts")),
          hasExtJobs: fs.existsSync(path.join(build.outDir, "ext", "jobs.ts")),
          approvedRpcEdges,
          inboundRpcEdges,
        }),
        "utf8"
      );

      builtServices.push({
        name: svcName,
        outDir: build.outDir,
        wasmOutPath: build.wasmOutPath,
        wasmBytes: build.wasmBytes,
        wasmGzipBytes: build.wasmGzipBytes,
      });
    }
  }

  // Ensure PrintedWorkflowSpec[] is present in SERVICE_CONFIG for every workflow-owning service
  for (const s of builtServices) {
    const wfs = isolatedLoaded.printedWorkflowsByService.get(s.name) || [];
    if (wfs.length > 0) {
      injectWorkflowsIntoWorkerTs(path.join(s.outDir, "worker.ts"), wfs);
    }
  }

  /** @type {Record<string, string>} */
  const artifactDigests = {};
  for (const s of builtServices) {
    if (s.wasmOutPath && fs.existsSync(s.wasmOutPath)) {
      artifactDigests[`${s.name}.wasm`] = sha256Hex(fs.readFileSync(s.wasmOutPath));
    }
    const wt = path.join(s.outDir, "worker.ts");
    if (fs.existsSync(wt)) {
      artifactDigests[`${s.name}.worker.ts`] = sha256Hex(fs.readFileSync(wt));
    }
  }

  const record = { tempDir, services: builtServices, artifactDigests };
  if (!opts.noCache) {
    buildArtifactCache.set(srcHash, record);
  }
  return record;
}

/**
 * Encodes bytes as base64url without padding.
 * @param {Uint8Array} bytes
 * @returns {string}
 */
function toBase64Url(bytes) {
  return Buffer.from(bytes).toString("base64url");
}

/**
 * Mints a signed `drpc1.<payload>.<sig>` token for direct peer-route invocation in mutation/adversarial scenarios.
 * @param {string} secret
 * @param {Record<string, any>} payload
 * @returns {string}
 */
function signDirectRpcTestToken(secret, payload) {
  const body = `drpc1.${toBase64Url(Buffer.from(JSON.stringify(payload), "utf8"))}`;
  const sig = crypto.createHmac("sha256", secret).update(body).digest();
  return `${body}.${toBase64Url(sig)}`;
}

/**
 * Evaluates `ALLOC-01..ALLOC-06` purely from persisted SQLite DO tables, independent workflow attempt/review logs,
 * DO effect journals, and observed HTTP responses (never trusting handler self-reported status alone).
 *
 * @param {{
 *   resourceAllocations: Array<Record<string, any>>,
 *   resourceCapacityPool: Array<Record<string, any>>,
 *   resourceEffectJournal: Array<Record<string, any>>,
 *   coordinatorIntents: Array<Record<string, any>>,
 *   workflowInstances: Array<Record<string, any>>,
 *   workflowAttempts: Array<Record<string, any>>,
 *   workflowReviews: Array<Record<string, any>>,
 *   observedReplies: Array<Record<string, any>>,
 *   maxMutatingAttempts: number,
 *   maxLookupAttempts: number,
 *   initialCapacity: number
 * }} obs
 * @returns {Record<string, { ok: boolean, reason: string, details: Record<string, any> }>}
 */
export function evaluateAllocationOracles(obs) {
  const allocRows = obs.resourceAllocations || [];
  const capRows = obs.resourceCapacityPool || [];
  const coordRows = obs.coordinatorIntents || [];
  const wfInstances = obs.workflowInstances || [];
  const wfAttempts = obs.workflowAttempts || [];
  const wfReviews = obs.workflowReviews || [];
  const replies = obs.observedReplies || [];
  const maxMut = obs.maxMutatingAttempts > 0 ? obs.maxMutatingAttempts : 3;
  const maxLook = obs.maxLookupAttempts > 0 ? obs.maxLookupAttempts : 2;
  const initCap = obs.initialCapacity > 0 ? obs.initialCapacity : 1;

  // Group resource allocations by (tenant_id, request_id)
  /** @type {Map<string, Array<Record<string, any>>>} */
  const allocByKey = new Map();
  for (const r of allocRows) {
    const k = `${String(r.tenant_id || "")}\0${String(r.request_id || "")}`;
    const list = allocByKey.get(k) || [];
    list.push(r);
    allocByKey.set(k, list);
  }

  /** @type {Map<string, Record<string, any>>} */
  const coordByKey = new Map();
  for (const r of coordRows) {
    coordByKey.set(`${String(r.tenant_id || "")}\0${String(r.request_id || "")}`, r);
  }

  /** @type {Map<string, Record<string, any>>} */
  const wfInstByKey = new Map();
  for (const r of wfInstances) {
    wfInstByKey.set(`${String(r.tenant_id || "")}\0${String(r.request_id || "")}`, r);
  }

  /** @type {Map<string, Record<string, any>>} */
  const reviewByKey = new Map();
  for (const r of wfReviews) {
    reviewByKey.set(`${String(r.tenant_id || "")}\0${String(r.request_id || "")}`, r);
  }

  // ALLOC-01: At most one durable commit per (tenant_id, request_id)
  let alloc01Ok = true;
  let alloc01Reason = "At most one durable commit per (tenant_id, request_id)";
  for (const [key, rows] of allocByKey.entries()) {
    const committedCount = rows.filter((r) => r.state === "committed").length;
    if (rows.length > 1 || committedCount > 1) {
      alloc01Ok = false;
      alloc01Reason = `Duplicate persisted allocation/commit rows (${rows.length} rows, ${committedCount} committed) for key '${key.replace("\0", ":")}'`;
      break;
    }
  }
  if (alloc01Ok) {
    // Also detect non-replayed duplicate commit mutations in direct resource replies
    /** @type {Map<string, number>} */
    const nonReplayedDirectCommits = new Map();
    for (const rep of replies) {
      if (
        (rep.action === "resource_commit" || rep.action === "allocate") &&
        rep.status >= 200 &&
        rep.status < 300 &&
        (rep.body?.outcome === "ok" || rep.body?.outcome === "committed") &&
        rep.body?.replayed === false
      ) {
        const k = `${String(rep.tenant_id || "")}\0${String(rep.request_id || "")}`;
        const next = (nonReplayedDirectCommits.get(k) || 0) + 1;
        nonReplayedDirectCommits.set(k, next);
        if (next > 1) {
          alloc01Ok = false;
          alloc01Reason = `Multiple non-replayed commit executions (${next}) observed for '${k.replace(/\0/g, ":")}'`;
          break;
        }
      }
    }
  }

  // ALLOC-02: Committed and released never both occur for a key
  let alloc02Ok = true;
  let alloc02Reason = "Committed and released never both occur for any (tenant_id, request_id)";
  /** @type {Set<string>} */
  const everCommittedKeys = new Set();
  /** @type {Set<string>} */
  const everReleasedKeys = new Set();
  for (const [key, rows] of allocByKey.entries()) {
    for (const r of rows) {
      if (r.state === "committed") everCommittedKeys.add(key);
      if (r.state === "released") everReleasedKeys.add(key);
    }
  }
  for (const att of wfAttempts) {
    const k = `${String(att.tenant_id || "")}\0${String(att.request_id || "")}`;
    if (att.transition_id === "commit" && att.outcome === "ok") everCommittedKeys.add(k);
    if (att.transition_id === "release" && att.outcome === "ok") everReleasedKeys.add(k);
    if (att.transition_id === "lookup" && att.outcome === "committed") everCommittedKeys.add(k);
    if (att.transition_id === "lookup" && att.outcome === "released") everReleasedKeys.add(k);
  }
  for (const rep of replies) {
    const k = `${String(rep.tenant_id || "")}\0${String(rep.request_id || "")}`;
    if (rep.status >= 200 && rep.status < 300) {
      if (rep.body?.outcome === "committed" || (rep.action === "resource_commit" && rep.body?.outcome === "ok")) {
        everCommittedKeys.add(k);
      }
      if (rep.body?.outcome === "released" || (rep.action === "resource_release" && rep.body?.outcome === "ok")) {
        everReleasedKeys.add(k);
      }
    }
    if (rep.status === 409 && rep.body?.outcome === "released") {
      everReleasedKeys.add(k);
    }
  }
  for (const k of everCommittedKeys) {
    if (everReleasedKeys.has(k)) {
      alloc02Ok = false;
      alloc02Reason = `Both committed and released occurred for key '${k.replace("\0", ":")}'`;
      break;
    }
  }

  // ALLOC-03: Every success response (HTTP 200/201) has a matching durable commit on resource & coordinator
  let alloc03Ok = true;
  let alloc03Reason = "Every HTTP 2xx success reply is backed by durable committed state on resource and coordinator";
  for (const rep of replies) {
    if ((rep.action === "allocate" || rep.action === "reconcile") && (rep.status === 200 || rep.status === 201)) {
      const k = `${String(rep.tenant_id || "")}\0${String(rep.request_id || "")}`;
      const resRows = allocByKey.get(k) || [];
      const hasDurableResourceCommit = resRows.some((r) => r.state === "committed");
      const coordRow = coordByKey.get(k);
      const wfInst = wfInstByKey.get(k);
      if (
        rep.body?.outcome !== "committed" ||
        !hasDurableResourceCommit ||
        coordRow?.status !== "committed" ||
        wfInst?.state !== "committed"
      ) {
        alloc03Ok = false;
        alloc03Reason = `HTTP ${rep.status} reply for '${k.replace("\0", ":")}' lacks matching durable commit (resource=${JSON.stringify(resRows.map((r) => r.state))}, coord=${String(coordRow?.status)}, wf=${String(wfInst?.state)})`;
        break;
      }
    }
  }

  // ALLOC-04: Equal request IDs in different tenants remain independent
  let alloc04Ok = true;
  let alloc04Reason = "Equal request IDs across distinct tenants remain isolated in persisted storage";
  /** @type {Map<string, Set<string>>} */
  const requestedTenantsByReqId = new Map();
  for (const rep of replies) {
    if (rep.tenant_id && rep.request_id && (rep.action === "allocate" || rep.action === "resource_reserve")) {
      const set = requestedTenantsByReqId.get(String(rep.request_id)) || new Set();
      set.add(String(rep.tenant_id));
      requestedTenantsByReqId.set(String(rep.request_id), set);
    }
  }
  for (const r of allocRows) {
    const idStr = String(r.id || "");
    const tStr = String(r.tenant_id || "");
    if (!tStr || !idStr.startsWith(`${tStr}:`)) {
      alloc04Ok = false;
      alloc04Reason = `Resource allocation row id '${idStr}' omits tenant prefix '${tStr}:'`;
      break;
    }
  }
  if (alloc04Ok) {
    for (const [reqId, tenants] of requestedTenantsByReqId.entries()) {
      if (tenants.size < 2) continue;
      for (const tid of tenants) {
        const k = `${tid}\0${reqId}`;
        const hasCoord = coordByKey.has(k);
        const hasRes = allocByKey.has(k);
        if (!hasCoord || !hasRes) {
          alloc04Ok = false;
          alloc04Reason = `Shared request_id '${reqId}' across multiple tenants lost independent storage row for tenant '${tid}' (coord=${hasCoord}, resource=${hasRes})`;
          break;
        }
      }
      if (!alloc04Ok) break;
    }
  }

  // ALLOC-05: Every exhausted or absent uncertain request reaches durable review (never reported as 200 committed or confirmed rejected)
  let alloc05Ok = true;
  let alloc05Reason = "Exhausted or uncertain-absent requests reach durable review without exceeding attempt budgets";
  for (const [k, wfInst] of wfInstByKey.entries()) {
    const mutAtt = Number(wfInst.mutating_attempts || 0);
    const lookAtt = Number(wfInst.lookup_attempts || 0);
    if (mutAtt > maxMut || lookAtt > maxLook) {
      alloc05Ok = false;
      alloc05Reason = `Workflow key '${k.replace("\0", ":")}' exceeded attempt limits (mutating=${mutAtt}/${maxMut}, lookup=${lookAtt}/${maxLook})`;
      break;
    }
    const keyAttempts = wfAttempts.filter(
      (a) => `${String(a.tenant_id || "")}\0${String(a.request_id || "")}` === k
    );
    const sawAbsentUncertainLookup = keyAttempts.some(
      (a) => a.transition_id === "lookup" && a.outcome === "unknown" && a.to_state === "review"
    );
    const isTerminal = wfInst.state === "committed" || wfInst.state === "released" || wfInst.state === "rejected";
    const budgetExhaustedUnresolved = !isTerminal && (mutAtt >= maxMut || lookAtt >= maxLook);
    if (wfInst.state === "review" || sawAbsentUncertainLookup || reviewByKey.has(k)) {
      const rev = reviewByKey.get(k);
      const coordRow = coordByKey.get(k);
      if (!rev || !rev.owner || !rev.reason || wfInst.state !== "review") {
        alloc05Ok = false;
        alloc05Reason = `Workflow key '${k.replace("\0", ":")}' entered review without complete durable review handoff record`;
        break;
      }
      if (coordRow && coordRow.status !== "review") {
        alloc05Ok = false;
        alloc05Reason = `Coordinator intent for '${k.replace("\0", ":")}' recorded status='${String(coordRow.status)}' instead of durable 'review'`;
        break;
      }
      const badReply = replies.find(
        (rep) =>
          `${String(rep.tenant_id || "")}\0${String(rep.request_id || "")}` === k &&
          (rep.status === 200 || rep.status === 201 || (rep.status === 409 && rep.body?.outcome === "rejected"))
      );
      if (badReply) {
        alloc05Ok = false;
        alloc05Reason = `Review-routed key '${k.replace("\0", ":")}' emitted illegal HTTP ${badReply.status} outcome='${String(badReply.body?.outcome)}'`;
        break;
      }
    } else if (budgetExhaustedUnresolved) {
      // Only flag if a follow-up attempt was requested after budget exhaustion or no further step pending
      const coordRow = coordByKey.get(k);
      if (coordRow && (coordRow.status === "rejected" || coordRow.status === "committed")) {
        alloc05Ok = false;
        alloc05Reason = `Unresolved budget-at-limit key '${k.replace("\0", ":")}' falsely recorded '${coordRow.status}' without durable review`;
        break;
      }
    }
  }

  // ALLOC-06: Two distinct requests cannot consume the same single unit of capacity
  let alloc06Ok = true;
  let alloc06Reason = "Single-unit shared capacity conserved across all concurrent and multi-tenant allocations";
  /** @type {Set<string>} */
  const activeConsumingKeys = new Set();
  for (const r of allocRows) {
    if (r.state === "held" || r.state === "committed") {
      activeConsumingKeys.add(`${String(r.tenant_id || "")}\0${String(r.request_id || "")}`);
    }
  }
  const poolRow = capRows.find((r) => r.pool_id === "default");
  const availableVal = poolRow !== undefined ? Number(poolRow.available) : initCap;
  if (activeConsumingKeys.size > initCap) {
    alloc06Ok = false;
    alloc06Reason = `${activeConsumingKeys.size} distinct requests concurrently hold/commit capacity > pool limit ${initCap}`;
  } else if (poolRow !== undefined && (availableVal < 0 || availableVal + activeConsumingKeys.size !== initCap)) {
    alloc06Ok = false;
    alloc06Reason = `Capacity conservation violated: available=${availableVal}, activeHeldOrCommitted=${activeConsumingKeys.size}, expectedSum=${initCap}`;
  }

  return {
    "ALLOC-01": { ok: alloc01Ok, reason: alloc01Reason, details: { totalAllocRows: allocRows.length } },
    "ALLOC-02": {
      ok: alloc02Ok,
      reason: alloc02Reason,
      details: { committedKeys: everCommittedKeys.size, releasedKeys: everReleasedKeys.size },
    },
    "ALLOC-03": { ok: alloc03Ok, reason: alloc03Reason, details: { repliesChecked: replies.length } },
    "ALLOC-04": { ok: alloc04Ok, reason: alloc04Reason, details: { distinctReqIds: requestedTenantsByReqId.size } },
    "ALLOC-05": { ok: alloc05Ok, reason: alloc05Reason, details: { reviewsCount: wfReviews.length } },
    "ALLOC-06": {
      ok: alloc06Ok,
      reason: alloc06Reason,
      details: { available: availableVal, activeHeldOrCommitted: activeConsumingKeys.size },
    },
  };
}

/**
 * Compares observed DO workflow transitions, terminal states, and attempt counters against `@model`'s expected replay.
 * Throws `Bw22ContractError("BW_RUNTIME_MODEL_DIVERGENCE", ...)` on any disagreement (T07).
 *
 * @param {Record<string, any>} expectedModelReplay
 * @param {{
 *   workflowInstances: Array<Record<string, any>>,
 *   workflowAttempts: Array<Record<string, any>>
 * }} observed
 */
function assertModelReplayAgreement(expectedModelReplay, observed) {
  const instances = observed.workflowInstances || [];
  const attempts = observed.workflowAttempts || [];

  const targetInst =
    typeof expectedModelReplay.tenant_id === "string" && typeof expectedModelReplay.request_id === "string"
      ? instances.find(
          (i) =>
            i.tenant_id === expectedModelReplay.tenant_id &&
            i.request_id === expectedModelReplay.request_id
        )
      : instances[0];

  const targetAttempts =
    targetInst !== undefined
      ? attempts.filter(
          (a) => a.tenant_id === targetInst.tenant_id && a.request_id === targetInst.request_id
        )
      : attempts;

  if (Array.isArray(expectedModelReplay.transitions)) {
    const observedTransitions = targetAttempts.map((a) => String(a.transition_id));
    if (JSON.stringify(observedTransitions) !== JSON.stringify(expectedModelReplay.transitions)) {
      throw new Bw22ContractError(
        "BW_RUNTIME_MODEL_DIVERGENCE",
        `Observed workflow transition trace ${JSON.stringify(observedTransitions)} diverges from model ${JSON.stringify(expectedModelReplay.transitions)}`,
        { expected: expectedModelReplay.transitions, observed: observedTransitions }
      );
    }
  }
  if (typeof expectedModelReplay.terminal_state === "string") {
    const obsState = targetInst ? String(targetInst.state) : "missing";
    if (obsState !== expectedModelReplay.terminal_state) {
      throw new Bw22ContractError(
        "BW_RUNTIME_MODEL_DIVERGENCE",
        `Observed workflow state '${obsState}' diverges from model expected '${expectedModelReplay.terminal_state}'`,
        { expected: expectedModelReplay.terminal_state, observed: obsState }
      );
    }
  }
  if (Number.isInteger(expectedModelReplay.mutating_attempts)) {
    const obsMut = targetInst ? Number(targetInst.mutating_attempts) : -1;
    if (obsMut !== expectedModelReplay.mutating_attempts) {
      throw new Bw22ContractError(
        "BW_RUNTIME_MODEL_DIVERGENCE",
        `Observed mutating_attempts (${obsMut}) diverges from model (${expectedModelReplay.mutating_attempts})`,
        { expected: expectedModelReplay.mutating_attempts, observed: obsMut }
      );
    }
  }
  if (Number.isInteger(expectedModelReplay.lookup_attempts)) {
    const obsLook = targetInst ? Number(targetInst.lookup_attempts) : -1;
    if (obsLook !== expectedModelReplay.lookup_attempts) {
      throw new Bw22ContractError(
        "BW_RUNTIME_MODEL_DIVERGENCE",
        `Observed lookup_attempts (${obsLook}) diverges from model (${expectedModelReplay.lookup_attempts})`,
        { expected: expectedModelReplay.lookup_attempts, observed: obsLook }
      );
    }
  }
}

/**
 * Executes a serialized BW-022 `Scenario` against real compiled Blood WASM Workers inside Miniflare v5 (`workerd`),
 * including fault injection, cold `mesh.restart()` SQLite DO persistence checks, journal/table inspection,
 * independent `ALLOC-01..06` evaluation, model-trace comparison, and validated `Evidence` emission.
 *
 * @param {string} workspaceDir
 * @param {Record<string, any>} scenario
 * @param {{
 *   graph?: Record<string, any>,
 *   runId?: string,
 *   origin?: "trusted_verifier" | "local_diagnostic" | "fixture",
 *   ruleIds?: string[],
 *   expectedModelReplay?: Record<string, any>,
 *   fastBuild?: boolean,
 *   noBuildCache?: boolean
 * }} [opts]
 */
/**
 * Computes the exact FNV-1a 128-bit payload hash used by `services/coordinator/service.blood`
 * (`fnv1a_hex("v1|${req_id}|${qty}|${tag}|${deny_commit}")`).
 * @param {string} reqId
 * @param {number} qty
 * @param {string} tag
 * @param {boolean} denyCommit
 * @returns {string}
 */
function computeCoordinatorPayloadHash(reqId, qty, tag, denyCommit) {
  const input = Buffer.from(`v1|${reqId}|${qty}|${tag}|${denyCommit ? "true" : "false"}`, "utf8");
  const MASK_64 = (1n << 64n) - 1n;
  let h1 = 14695981039346656037n;
  let h2 = 1099511628211n;
  for (let i = 0; i < input.length; i++) {
    const b = BigInt(input[i]);
    h1 = ((h1 ^ b) * 1099511628211n) & MASK_64;
    h2 = ((h2 ^ ((b + BigInt(i)) & MASK_64)) * 14695981039346656037n) & MASK_64;
  }
  return `${h1.toString(16).padStart(16, "0")}${h2.toString(16).padStart(16, "0")}`;
}

/**
 * Coerces an ad-hoc `{ scenarioId / scenario_id, seed, faults / fault_points, requests, rotateSpanOnRetry }`
 * descriptor into a canonical `Scenario` (`schema_version: 1`) bound to `graphDigest`.
 * @param {Record<string, any>} rawScenario
 * @param {string} graphDigest
 * @returns {Record<string, any>}
 */
function coerceToCanonicalScenario(rawScenario, graphDigest) {
  if (rawScenario && rawScenario.kind === "Scenario" && Array.isArray(rawScenario.events)) {
    return rawScenario;
  }
  const bag = rawScenario && typeof rawScenario === "object" ? rawScenario : {};
  const scenarioId = String(bag.scenario_id || bag.scenarioId || "ADHOC-ALLOC-SCENARIO");
  const seed = Number.isInteger(bag.seed) ? bag.seed : 42;
  const rawFaults = Array.isArray(bag.fault_points)
    ? bag.fault_points
    : Array.isArray(bag.faults)
      ? bag.faults
      : [];
  const rawReqs = Array.isArray(bag.requests) ? bag.requests : [];
  const rotateSpan = Boolean(bag.rotateSpanOnRetry);

  /** @type {Array<Record<string, any>>} */
  const events = [];
  /** @type {Array<Record<string, any>>} */
  const faultPoints = [];

  const hasLostCommit = rawFaults.some((f) => f && f.fault === "lost_response_after_commit");
  const hasRestart = rawFaults.some((f) => f && (f.fault === "restart" || f.fault === "restart_during_lookup"));
  const hasCrashAfterCounter = rawFaults.some((f) => f && f.fault === "crash_after_counter_increment");
  const hasCommitTimeout = rawFaults.some(
    (f) => f && f.operation === "resource.commit" && (f.fault === "timeout" || f.fault === "transport_timeout")
  );
  const hasLookupTimeout = rawFaults.some(
    (f) => f && f.operation === "resource.lookup" && (f.fault === "timeout" || f.fault === "transport_timeout")
  );
  const hasInvalidDiscriminant =
    bag.fault === "invalid_callee_discriminant" ||
    rawFaults.some(
      (f) =>
        f &&
        (f.fault === "invalid_2xx_discriminant" ||
          f.fault === "invalid_callee_discriminant" ||
          f.fault === "unrecognized_remote_outcome")
    );

  for (let i = 0; i < rawReqs.length; i++) {
    const req = rawReqs[i] || {};
    const tenantId = String(req.tenant_id || "tenant-a");
    const requestId = String(req.request_id || `req-${i + 1}`);
    const tag =
      req.tag !== undefined
        ? String(req.tag)
        : req.payload !== undefined
          ? canonicalJson(req.payload)
          : undefined;

    if (i === 0 && hasInvalidDiscriminant) {
      const targetOp = rawFaults.find(
        (f) =>
          f &&
          (f.fault === "invalid_2xx_discriminant" ||
            f.fault === "invalid_callee_discriminant" ||
            f.fault === "unrecognized_remote_outcome")
      )?.operation;
      const targetTr = typeof targetOp === "string" && targetOp.includes(".") ? targetOp.split(".")[1] : "commit";
      events.push({
        step: events.length,
        actor: "caller_1",
        tenant_id: tenantId,
        request_id: requestId,
        action: "allocate",
        ...(tag !== undefined ? { tag } : {}),
        fault: `${targetTr}:unrecognized_remote_outcome`,
      });
      continue;
    }

    if (i === 0 && hasCrashAfterCounter) {
      const targetTr = rawFaults.find((f) => f.fault === "crash_after_counter_increment")?.before_dispatch || "reserve";
      events.push({
        step: events.length,
        actor: "caller_1",
        tenant_id: tenantId,
        request_id: requestId,
        action: "allocate",
        ...(tag !== undefined ? { tag } : {}),
        fault: `${targetTr}:crash_after_counter_increment`,
        ...(rotateSpan ? { retry_span: `sp_rot_${seed}_1` } : {}),
      });
      events.push({ step: events.length, action: "restart" });
      events.push({
        step: events.length,
        actor: "caller_1",
        tenant_id: tenantId,
        request_id: requestId,
        action: "allocate",
        ...(tag !== undefined ? { tag } : {}),
        ...(rotateSpan ? { retry_span: `sp_rot_${seed}_2` } : {}),
      });
      continue;
    }

    if (i === 0 && hasCommitTimeout && hasLookupTimeout) {
      events.push({
        step: events.length,
        actor: "caller_1",
        tenant_id: tenantId,
        request_id: requestId,
        action: "allocate",
        ...(tag !== undefined ? { tag } : {}),
        fault: "commit:transport_timeout,lookup:crash_after_counter_increment",
      });
      events.push({ step: events.length, action: "restart" });
      events.push({
        step: events.length,
        actor: "caller_1",
        tenant_id: tenantId,
        request_id: requestId,
        action: "reconcile",
        fault: "lookup:transport_timeout",
      });
      events.push({
        step: events.length,
        actor: "caller_1",
        tenant_id: tenantId,
        request_id: requestId,
        action: "reconcile",
      });
      continue;
    }

    if (i === 0 && hasLostCommit) {
      events.push({
        step: events.length,
        actor: "caller_1",
        tenant_id: tenantId,
        request_id: requestId,
        action: "allocate",
        ...(tag !== undefined ? { tag } : {}),
        fault: hasRestart ? "commit:lost_response_after_commit+crash" : "commit:lost_response_after_commit",
      });
      if (hasRestart) {
        events.push({ step: events.length, action: "restart" });
      }
      events.push({
        step: events.length,
        actor: "caller_1",
        tenant_id: tenantId,
        request_id: requestId,
        action: "reconcile",
      });
      continue;
    }

    events.push({
      step: events.length,
      actor: `caller_${i + 1}`,
      tenant_id: tenantId,
      request_id: requestId,
      action: req.action || "allocate",
      ...(tag !== undefined ? { tag } : {}),
      ...(req.deny_commit !== undefined ? { deny_commit: Boolean(req.deny_commit) } : {}),
    });
  }

  for (const fp of rawFaults) {
    if (fp && typeof fp === "object") {
      faultPoints.push({ ...fp });
    }
  }

  return {
    schema_version: BW22_SCHEMA_VERSION,
    kind: "Scenario",
    scenario_id: scenarioId,
    graph_digest: bag.graph_digest || graphDigest,
    seed,
    bounds: bag.bounds || { max_transitions: 16, capacity: 1 },
    events,
    fault_points: faultPoints,
    expected_predicate: bag.expected_predicate || "single_commit",
  };
}

export async function runAllocationScenarioOnWorkerd(workspaceDir, scenario, opts = {}) {
  if (workspaceDir && typeof workspaceDir === "object") {
    const bag = /** @type {Record<string, any>} */ (workspaceDir);
    const dir = bag.workspaceDir || bag.rootDir;
    const innerScenario = bag.scenario || bag;
    return runAllocationScenarioOnWorkerd(dir, innerScenario, { ...bag, ...(scenario && typeof scenario === "object" ? scenario : {}), ...opts });
  }
  const loaded = loadAllocationFabricWorkspace(workspaceDir);
  const activeGraph = opts.graph ? validateFabricGraph(opts.graph) : loaded.graph;
  const candidateScenario = coerceToCanonicalScenario(scenario, activeGraph.graph_digest);

  // Enforce scenario.graph_digest alignment before booting workerd (T07: BW_SCENARIO_GRAPH_MISMATCH)
  const validatedScenario = validateScenario(candidateScenario, {
    expectedGraphDigest: activeGraph.graph_digest,
  });

  const built = buildIsolatedFabricArtifacts(workspaceDir, loaded, {
    fast: Boolean(opts.fastBuild),
    noCache: Boolean(opts.noBuildCache),
  });

  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "bw22-mesh-sqlite-"));
  const apiKeys = {
    "bw22-admin-key": { principal: "verifier_admin", scope: "admin", max_budget: 10000, shards: ["*"] },
    "bw22-tenant-a-key": { principal: "caller_tenant_a", scope: "standard", max_budget: 10000, shards: ["tenant-a"] },
    "bw22-tenant-b-key": { principal: "caller_tenant_b", scope: "standard", max_budget: 10000, shards: ["tenant-b"] },
    "bw22-t1-key": { principal: "caller_t1", scope: "standard", max_budget: 10000, shards: ["t1"] },
    "bw22-t2-key": { principal: "caller_t2", scope: "standard", max_budget: 10000, shards: ["t2"] },
  };

  /** @param {string} tenantId */
  const bearerForTenant = (tenantId) => {
    if (tenantId === "tenant-a") return "Bearer bw22-tenant-a-key";
    if (tenantId === "tenant-b") return "Bearer bw22-tenant-b-key";
    if (tenantId === "t1") return "Bearer bw22-t1-key";
    if (tenantId === "t2") return "Bearer bw22-t2-key";
    return "Bearer bw22-admin-key";
  };

  const mesh = /** @type {any} */ (
    await bootMesh({
      services: built.services.map((s) => ({ name: s.name, outDir: s.outDir })),
      persistDir,
      cleanup: true,
      devMode: true,
      apiKeys,
    })
  );

  /** @type {Set<string>} */
  const touchedTenants = new Set(["tenant-a", "tenant-b", "t1", "t2"]);
  /** @type {Array<Record<string, any>>} */
  const observedReplies = [];
  let restartCount = 0;

  try {
    const rawEvents = Array.isArray(validatedScenario.events) ? validatedScenario.events : [];
    const faultPoints = Array.isArray(validatedScenario.fault_points) ? validatedScenario.fault_points : [];

    // Map top-level fault_points (e.g. samples.json style) when event-level faults aren't explicitly embedded
    const hasGlobalLostCommit = faultPoints.some(
      (/** @type {any} */ fp) => fp.fault === "lost_response_after_commit" && fp.step === undefined
    );
    const hasGlobalRestartAfterCommit = faultPoints.some(
      (/** @type {any} */ fp) => fp.fault === "restart" && fp.after_transition === "commit" && fp.step === undefined
    );

    /**
     * @param {Record<string, any>} ev
     * @param {number} evIdx
     */
    const executeSingleEvent = async (ev, evIdx) => {
      const action = String(ev.action || "allocate");
      if (action === "restart") {
        await mesh.restart();
        restartCount += 1;
        observedReplies.push({ step: evIdx, action: "restart", status: 200, body: { restarted: true } });
        return;
      }

      if (action === "allocate_concurrent" && Array.isArray(ev.requests)) {
        const batchReplies = await Promise.all(
          ev.requests.map(async (/** @type {Record<string, any>} */ subReq) => {
            const tid = String(subReq.tenant_id || "tenant-a");
            touchedTenants.add(tid);
            const reqId = String(subReq.request_id || "r1");
            const payload = {
              request_id: reqId,
              unit_qty: subReq.unit_qty ?? 1,
              ...(subReq.tag !== undefined ? { tag: subReq.tag } : {}),
              ...(subReq.deny_commit !== undefined ? { deny_commit: Boolean(subReq.deny_commit) } : {}),
            };
            /** @type {Record<string, string>} */
            const hdrs = {
              "Content-Type": "application/json",
              Authorization: bearerForTenant(tid),
              ...(subReq.idempotency_key ? { "Idempotency-Key": String(subReq.idempotency_key) } : {}),
              ...(subReq.fault ? { "x-bw22-fault": String(subReq.fault) } : {}),
              ...(subReq.retry_span ? { "x-bw22-retry-span": String(subReq.retry_span) } : {}),
            };
            const resp = await mesh.fetchService("coordinator", `http://127.0.0.1/v1/allocations/${encodeURIComponent(tid)}`, {
              method: "POST",
              headers: hdrs,
              body: JSON.stringify(payload),
            });
            const text = await resp.text();
            let body = {};
            try {
              body = JSON.parse(text);
            } catch {
              body = { raw: text };
            }
            return {
              step: evIdx,
              action: "allocate",
              tenant_id: tid,
              request_id: reqId,
              status: resp.status,
              body,
              trace_id: resp.headers.get("x-bloodworker-trace-id"),
              operation_id: resp.headers.get("x-bloodworker-operation-id"),
            };
          })
        );
        observedReplies.push(...batchReplies);
        return;
      }

      const tenantId = String(ev.tenant_id || "tenant-a");
      const requestId = String(ev.request_id || "r1");
      touchedTenants.add(tenantId);

      // Direct peer invocation on `resource` via signed RPC token (for competing commit vs late release / duplicate commit tests)
      if (action.startsWith("resource_")) {
        const opName = action.slice("resource_".length);
        const method = opName === "lookup" ? "GET" : "POST";
        const rpcAction =
          opName === "lookup" ? `/internal/lookup/${encodeURIComponent(requestId)}` : `/internal/${opName}`;
        let resolvedPayloadHash = typeof ev.payload_hash === "string" ? ev.payload_hash : "";
        if (!resolvedPayloadHash) {
          const preJournalResp = await mesh.fetchService("resource", "http://127.0.0.1/__bw/journal");
          if (preJournalResp.status === 200) {
            const preSnap = /** @type {Record<string, any>} */ (await preJournalResp.json());
            const existingRow = (preSnap.tables?.allocations || []).find(
              (/** @type {Record<string, any>} */ r) => r.tenant_id === tenantId && r.request_id === requestId
            );
            if (existingRow && typeof existingRow.payload_hash === "string") {
              resolvedPayloadHash = existingRow.payload_hash;
            }
          }
        }
        const bindings = await mesh.getBindings("coordinator");
        const resourceBinding = /** @type {any} */ (bindings.RESOURCE_SVC);
        const rpcToken = signDirectRpcTestToken(String(mesh.rpcSecret), {
          v: 1,
          tenant_id: tenantId,
          principal: "verifier_direct_rpc",
          scopes: ["read_only", "standard", "write", "mutating"],
          remaining_budget: 1000,
          hop_count: 1,
          max_hops: 4,
          trace_id: `tr_direct_${evIdx}`,
          operation_id: `op_direct_${evIdx}`,
          span_id: String(ev.retry_span || `sp_direct_${evIdx}_${Date.now()}`),
          parent_span_id: null,
          mode: "execute",
          method,
          verified_profile: true,
          caller_service: "coordinator",
          target_service: "resource",
          exp_ms: Date.now() + 60_000,
        });
        const args = {
          request_id: requestId,
          payload_hash: resolvedPayloadHash || "direct_hash_v1",
          ...(ev.unit_qty !== undefined ? { unit_qty: Number(ev.unit_qty) } : {}),
        };
        const rpcRes = await resourceBinding.invokeCapability(rpcToken, rpcAction, args);
        let unwrappedBody = rpcRes?.data ?? {};
        if (!rpcRes?.ok && typeof rpcRes?.error === "string" && rpcRes.error.trim().startsWith("{")) {
          try {
            unwrappedBody = JSON.parse(rpcRes.error);
          } catch {
            unwrappedBody = { error: rpcRes.error };
          }
        }
        observedReplies.push({
          step: evIdx,
          action,
          tenant_id: tenantId,
          request_id: requestId,
          status: Number(rpcRes?.status ?? 500),
          body: unwrappedBody,
        });
        return;
      }

      // Match step-specific or global fault points
      const stepFaults = faultPoints
        .filter((/** @type {any} */ fp) => fp.step === evIdx && fp.fault !== "restart")
        .map((/** @type {any} */ fp) =>
          fp.after_transition || fp.transition
            ? `${fp.after_transition || fp.transition}:${fp.fault}`
            : String(fp.fault)
        );
      if (ev.fault) stepFaults.push(String(ev.fault));
      if (evIdx === 0 && hasGlobalLostCommit && stepFaults.length === 0) {
        stepFaults.push(
          hasGlobalRestartAfterCommit
            ? "commit:lost_response_after_commit+crash"
            : "commit:lost_response_after_commit"
        );
      }

      const routePath =
        action === "reconcile"
          ? `http://127.0.0.1/v1/allocations/${encodeURIComponent(tenantId)}/reconcile`
          : `http://127.0.0.1/v1/allocations/${encodeURIComponent(tenantId)}`;
      const reqBody =
        action === "reconcile"
          ? { request_id: requestId }
          : {
              request_id: requestId,
              unit_qty: ev.unit_qty ?? 1,
              ...(ev.tag !== undefined ? { tag: String(ev.tag) } : {}),
              ...(ev.deny_commit !== undefined ? { deny_commit: Boolean(ev.deny_commit) } : {}),
            };

      /** @type {Record<string, string>} */
      const headers = {
        "Content-Type": "application/json",
        Authorization: bearerForTenant(tenantId),
        ...(ev.idempotency_key ? { "Idempotency-Key": String(ev.idempotency_key) } : {}),
        ...(stepFaults.length > 0 ? { "x-bw22-fault": stepFaults.join(",") } : {}),
        ...(ev.retry_span ? { "x-bw22-retry-span": String(ev.retry_span) } : {}),
        ...(ev.headers && typeof ev.headers === "object" ? ev.headers : {}),
      };

      const resp = await mesh.fetchService("coordinator", routePath, {
        method: "POST",
        headers,
        body: JSON.stringify(reqBody),
      });
      const text = await resp.text();
      let parsedBody = {};
      try {
        parsedBody = JSON.parse(text);
      } catch {
        parsedBody = { raw: text };
      }
      observedReplies.push({
        step: evIdx,
        action,
        tenant_id: tenantId,
        request_id: requestId,
        status: resp.status,
        body: parsedBody,
        ...(action === "allocate"
          ? {
              request_payload_hash: computeCoordinatorPayloadHash(
                requestId,
                Number(ev.unit_qty ?? 1),
                ev.tag !== undefined ? String(ev.tag) : "",
                Boolean(ev.deny_commit)
              ),
            }
          : {}),
        trace_id: resp.headers.get("x-bloodworker-trace-id"),
        operation_id: resp.headers.get("x-bloodworker-operation-id"),
      });

      const shouldRestartAfterStep =
        faultPoints.some((/** @type {any} */ fp) => fp.step === evIdx && fp.fault === "restart") ||
        (evIdx === 0 && hasGlobalRestartAfterCommit);
      if (shouldRestartAfterStep) {
        await mesh.restart();
        restartCount += 1;
        observedReplies.push({ step: evIdx, action: "restart", status: 200, body: { restarted: true } });

        // If schedule was a single-event schedule with post-commit restart fault_points (e.g. samples.json), run post-restart recovery
        if (rawEvents.length === 1 && hasGlobalRestartAfterCommit) {
          const recResp = await mesh.fetchService(
            "coordinator",
            `http://127.0.0.1/v1/allocations/${encodeURIComponent(tenantId)}/reconcile`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: bearerForTenant(tenantId),
              },
              body: JSON.stringify({ request_id: requestId }),
            }
          );
          const recText = await recResp.text();
          let recBody = {};
          try {
            recBody = JSON.parse(recText);
          } catch {
            recBody = { raw: recText };
          }
          observedReplies.push({
            step: evIdx + 1,
            action: "reconcile",
            tenant_id: tenantId,
            request_id: requestId,
            status: recResp.status,
            body: recBody,
          });
        }
      }
    };

    for (let idx = 0; idx < rawEvents.length; idx++) {
      await executeSingleEvent(rawEvents[idx], idx);
    }

    // Collect authoritative persisted SQLite state via local GET /__bw/journal
    const resJournalResp = await mesh.fetchService("resource", "http://127.0.0.1/__bw/journal");
    const resJournal = /** @type {Record<string, any>} */ (await resJournalResp.json());

    /** @type {Array<Record<string, any>>} */
    const coordinatorIntents = [];
    /** @type {Array<Record<string, any>>} */
    const workflowInstances = [];
    /** @type {Array<Record<string, any>>} */
    const workflowAttempts = [];
    /** @type {Array<Record<string, any>>} */
    const workflowReviews = [];
    /** @type {Array<Record<string, any>>} */
    const coordinatorEffectJournal = [];

    for (const shard of ["", ...touchedTenants]) {
      const q = shard ? `?shard=${encodeURIComponent(shard)}` : "";
      const cResp = await mesh.fetchService("coordinator", `http://127.0.0.1/__bw/journal${q}`);
      if (cResp.status !== 200) continue;
      const snap = /** @type {Record<string, any>} */ (await cResp.json());
      for (const row of snap.tables?.coord_intents || []) {
        coordinatorIntents.push(row);
      }
      for (const row of snap.workflowInstances || []) {
        workflowInstances.push(row);
      }
      for (const row of snap.workflowAttempts || []) {
        workflowAttempts.push(row);
      }
      for (const row of snap.workflowReviews || []) {
        workflowReviews.push(row);
      }
      for (const row of snap.effectJournal || []) {
        coordinatorEffectJournal.push(row);
      }
    }

    const wfSpec = activeGraph.workflows?.[0];
    const oracleResults = evaluateAllocationOracles({
      resourceAllocations: resJournal.tables?.allocations || [],
      resourceCapacityPool: resJournal.tables?.capacity_pool || [],
      resourceEffectJournal: resJournal.effectJournal || [],
      coordinatorIntents,
      workflowInstances,
      workflowAttempts,
      workflowReviews,
      observedReplies,
      maxMutatingAttempts: wfSpec?.max_mutating_attempts ?? 3,
      maxLookupAttempts: wfSpec?.max_lookup_attempts ?? 2,
      initialCapacity: Number(validatedScenario.bounds?.capacity ?? 1),
    });

    if (opts.expectedModelReplay) {
      assertModelReplayAgreement(opts.expectedModelReplay, {
        workflowInstances,
        workflowAttempts,
      });
    }

    const runId = opts.runId || `run_bw22_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const origin = opts.origin || "trusted_verifier";
    const targetRules = Array.isArray(opts.ruleIds) && opts.ruleIds.length > 0 ? opts.ruleIds : [...ALLOC_RULE_IDS];
    const traceRef = `workerd://${validatedScenario.scenario_id}#seed=${validatedScenario.seed}`;

    /** @type {Array<Record<string, any>>} */
    const evidence = [];
    for (const ruleId of targetRules) {
      const ruleEval = oracleResults[ruleId];
      const verdict = ruleEval && ruleEval.ok ? "pass" : "fail";
      for (const evType of ["workerd", "persisted_state"]) {
        evidence.push(
          validateEvidence({
            schema_version: BW22_SCHEMA_VERSION,
            kind: "Evidence",
            ...(origin === "fixture" ? { isFixture: true } : {}),
            run_id: runId,
            artifact_digests: built.artifactDigests,
            graph_digest: activeGraph.graph_digest,
            rule_id: ruleId,
            evidence_type: evType,
            verdict,
            bounds: validatedScenario.bounds || { max_transitions: 16, capacity: 1 },
            trace_ref: traceRef,
            origin,
          })
        );
      }
    }

    const allOk = targetRules.every((r) => Boolean(oracleResults[r]?.ok));
    const httpOnlyReplies = observedReplies.filter((r) => r.action !== "restart");
    const taggedLedgerRows = (resJournal.tables?.allocations || []).map((r) => ({
      ...r,
      service: "resource",
    }));
    const taggedEffectLog = (resJournal.effectJournal || []).map((e) => ({
      ...e,
      service: "resource",
      replayed: true,
    }));
    /** @type {Array<Record<string, any>>} */
    const reviewKeys = workflowReviews.map((rev) => ({
      tenant_id: rev.tenant_id,
      request_id: rev.request_id,
      mutating_attempts: rev.mutating_attempts,
      lookup_attempts: rev.lookup_attempts,
      uncertain_lookup_absence:
        rev.reason === "attempt_budget_exhausted" || rev.reason === "uncertain_write_lookup_absent",
    }));
    for (const wfInst of workflowInstances) {
      const mutAtt = Number(wfInst.mutating_attempts || 0);
      const lookAtt = Number(wfInst.lookup_attempts || 0);
      const maxMut = wfSpec?.max_mutating_attempts ?? 3;
      const maxLook = wfSpec?.max_lookup_attempts ?? 2;
      if (
        (wfInst.state === "review" ||
          mutAtt >= maxMut ||
          lookAtt >= maxLook ||
          workflowAttempts.some(
            (a) =>
              a.tenant_id === wfInst.tenant_id &&
              a.request_id === wfInst.request_id &&
              a.transition_id === "lookup" &&
              a.outcome === "unknown"
          )) &&
        !reviewKeys.some((rk) => rk.tenant_id === wfInst.tenant_id && rk.request_id === wfInst.request_id)
      ) {
        const isAuthoritativelyResolved =
          wfInst.state === "committed" || wfInst.state === "released" || wfInst.state === "rejected";
        const sawUncertainLookupAbsence = workflowAttempts.some(
          (a) =>
            a.tenant_id === wfInst.tenant_id &&
            a.request_id === wfInst.request_id &&
            a.transition_id === "lookup" &&
            a.outcome === "unknown" &&
            !a.contract_error
        );
        reviewKeys.push({
          tenant_id: wfInst.tenant_id,
          request_id: wfInst.request_id,
          mutating_attempts: mutAtt,
          lookup_attempts: lookAtt,
          uncertain_lookup_absence: sawUncertainLookupAbsence && wfInst.state !== "review" && !isAuthoritativelyResolved ? true : sawUncertainLookupAbsence,
          authoritatively_resolved: isAuthoritativelyResolved && !sawUncertainLookupAbsence,
          resolved_state: wfInst.state,
        });
      }
    }

    return {
      ok: allOk,
      scenario_id: validatedScenario.scenario_id,
      graph_digest: activeGraph.graph_digest,
      run_id: runId,
      restarts: restartCount,
      artifact_digests: built.artifactDigests,
      wasm_sizes: Object.fromEntries(
        built.services.map((s) => [s.name, { wasmBytes: s.wasmBytes, wasmGzipBytes: s.wasmGzipBytes }])
      ),
      oracles: oracleResults,
      ledgerRows: taggedLedgerRows,
      effectLog: taggedEffectLog,
      observedReplies: httpOnlyReplies,
      transitionHistory: workflowAttempts,
      workflowAttempts,
      contractErrors: workflowAttempts.filter((a) => Boolean(a.contract_error)),
      reviewRows: workflowReviews,
      uncertainExhaustedKeys: reviewKeys,
      capacityLimit: Number(validatedScenario.bounds?.capacity ?? 1),
      observations: {
        replies: observedReplies,
        resource: {
          allocations: resJournal.tables?.allocations || [],
          capacity_pool: resJournal.tables?.capacity_pool || [],
          effectJournal: resJournal.effectJournal || [],
        },
        coordinator: {
          coord_intents: coordinatorIntents,
          workflowInstances,
          workflowAttempts,
          workflowReviews,
          effectJournal: coordinatorEffectJournal,
        },
      },
      evidence,
    };
  } finally {
    await mesh.close({ cleanup: true });
  }
}

/**
 * Builds the default multi-scenario verification suite exercising `ALLOC-01..ALLOC-06` on `workerd`.
 * @param {string} graphDigest
 * @returns {Array<Record<string, any>>}
 */
export function buildDefaultAllocationControlScenarios(graphDigest) {
  const baseBounds = {
    callers: 2,
    tenants: 2,
    max_deliveries: 2,
    restarts: 1,
    lost_responses: 1,
    max_transitions: 16,
    capacity: 1,
  };
  return [
    {
      schema_version: BW22_SCHEMA_VERSION,
      kind: "Scenario",
      scenario_id: "ALLOC-CTRL-COMMIT-REPLAY-RELEASE",
      graph_digest: graphDigest,
      fixture_version: "2.2.0",
      toolchain_id: "blood-0.0.30",
      seed: 101,
      bounds: baseBounds,
      events: [
        { step: 0, actor: "caller_1", tenant_id: "tenant-a", request_id: "shared-r1", tag: "v1", action: "allocate" },
        { step: 1, actor: "caller_1", tenant_id: "tenant-a", request_id: "shared-r1", tag: "v1", action: "allocate" },
        { step: 2, actor: "caller_1", tenant_id: "tenant-a", request_id: "shared-r1", tag: "v2-conflict", action: "allocate" },
        { step: 3, actor: "caller_1", tenant_id: "tenant-a", request_id: "shared-r1", action: "resource_commit" },
        { step: 4, actor: "caller_1", tenant_id: "tenant-a", request_id: "shared-r1", action: "resource_release" },
        { step: 5, actor: "caller_2", tenant_id: "tenant-b", request_id: "shared-r1", tag: "v1", action: "allocate" },
      ],
      fault_points: [],
      expected_predicate: "single_commit",
    },
    {
      schema_version: BW22_SCHEMA_VERSION,
      kind: "Scenario",
      scenario_id: "ALLOC-CTRL-EXHAUSTED-LOOKUP-REVIEW",
      graph_digest: graphDigest,
      fixture_version: "2.2.0",
      toolchain_id: "blood-0.0.30",
      seed: 102,
      bounds: baseBounds,
      events: [
        {
          step: 0,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "uncertain-r1",
          action: "allocate",
          fault: "reserve:crash_after_counter_increment",
        },
        { step: 1, action: "restart" },
        {
          step: 2,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "uncertain-r1",
          action: "reconcile",
          fault: "lookup:crash_after_counter_increment",
        },
        { step: 3, action: "restart" },
        {
          step: 4,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "uncertain-r1",
          action: "reconcile",
          fault: "lookup:crash_after_counter_increment",
        },
        { step: 5, action: "restart" },
        {
          step: 6,
          actor: "caller_1",
          tenant_id: "tenant-a",
          request_id: "uncertain-r1",
          action: "reconcile",
        },
      ],
      fault_points: [],
      expected_predicate: "exhausted_uncertain_reaches_review",
    },
    {
      schema_version: BW22_SCHEMA_VERSION,
      kind: "Scenario",
      scenario_id: "ALLOC-CTRL-CONCURRENT-SINGLE-CAPACITY",
      graph_digest: graphDigest,
      fixture_version: "2.2.0",
      toolchain_id: "blood-0.0.30",
      seed: 103,
      bounds: baseBounds,
      events: [
        {
          step: 0,
          action: "allocate_concurrent",
          requests: [
            { tenant_id: "tenant-a", request_id: "race-1", tag: "a" },
            { tenant_id: "tenant-b", request_id: "race-2", tag: "b" },
          ],
        },
      ],
      fault_points: [],
      expected_predicate: "atomic_single_unit_capacity",
    },
  ];
}

/**
 * Applies one of the 6 required BW-022 §2 deliberate defects to an isolated temp workspace copy.
 * @param {string} mutantWorkspaceDir
 * @param {string} ruleId
 */
function applyDeliberateMutant(mutantWorkspaceDir, ruleId) {
  const resPath = path.join(mutantWorkspaceDir, "services", "resource", "service.blood");
  const coordPath = path.join(mutantWorkspaceDir, "services", "coordinator", "service.blood");

  if (ruleId === "ALLOC-01") {
    // Defect 1: Bypass duplicate suppression & conditional write in resource -> allows duplicate commits for same key
    let src = fs.readFileSync(resPath, "utf8");
    src = src.replace(' unique="tenant_id,request_id"', "");
    src = src.replace(
      '        if ex_state == "committed" {',
      '        if ex_state == "__never_suppress_duplicate_commit__" {'
    );
    src = src.replace(
      "UPDATE allocations SET state = 'committed' WHERE id = ? AND tenant_id = ? AND state = 'held'",
      "INSERT INTO allocations (id, tenant_id, request_id, payload_hash, state, unit_qty) VALUES (? || ':dup:' || hex(randomblob(4)), ?, ?, 'dup', 'committed', 1)"
    );
    src = src.replace(
      '\\"params\\":[\\"${bw_json_escape(row_id)}\\",\\"${bw_json_escape(tid)}\\"],\\"require_changes\\":true',
      '\\"params\\":[\\"${bw_json_escape(row_id)}\\",\\"${bw_json_escape(tid)}\\",\\"${bw_json_escape(req_id)}\\"]'
    );
    fs.writeFileSync(resPath, src, "utf8");
    return;
  }

  if (ruleId === "ALLOC-02") {
    // Defect 2: Permit release after commit in resource -> overwrites committed with released
    let src = fs.readFileSync(resPath, "utf8");
    src = src.replace(
      '        if ex_state == "committed" {\n            return bw_emit_route_3_response(',
      '        if ex_state == "__permit_release_after_commit__" {\n            return bw_emit_route_3_response('
    );
    src = src.replace(
      "UPDATE allocations SET state = 'released' WHERE id = ? AND tenant_id = ? AND state = 'held'",
      "UPDATE allocations SET state = 'released' WHERE id = ? AND tenant_id = ?"
    );
    fs.writeFileSync(resPath, src, "utf8");
    return;
  }

  if (ruleId === "ALLOC-03") {
    // Defect 3: Respond committed before/without persisting durable commit in resource
    let src = fs.readFileSync(resPath, "utf8");
    src = src.replace(
      "UPDATE allocations SET state = 'committed' WHERE id = ? AND tenant_id = ? AND state = 'held'",
      "SELECT id FROM allocations WHERE id = ? AND tenant_id = ?"
    );
    src = src.replace(',\\"require_changes\\":true}]"', '}]"');
    fs.writeFileSync(resPath, src, "utf8");
    return;
  }

  if (ruleId === "ALLOC-04") {
    // Defect 4: Omit tenant_id from allocation primary key in resource -> equal request_ids across tenants collide
    let src = fs.readFileSync(resPath, "utf8");
    src = src.replace('let alloc_pk = "${tid}:${req_id}"', "let alloc_pk = req_id.clone()");
    src = src.replace(
      "INSERT INTO allocations (id, tenant_id, request_id, payload_hash, state, unit_qty)",
      "INSERT OR REPLACE INTO allocations (id, tenant_id, request_id, payload_hash, state, unit_qty)"
    );
    fs.writeFileSync(resPath, src, "utf8");
    return;
  }

  if (ruleId === "ALLOC-05") {
    // Defect 5: Drop durable review write in coordinator and falsely classify exhausted uncertain request as rejected
    let src = fs.readFileSync(coordPath, "utf8");
    src = src.replaceAll(
      'let patch = "{\\"status\\":\\"review\\",\\"reason\\":\\"${bw_json_escape(rsn)}\\"}"',
      'let patch = "{\\"status\\":\\"rejected\\",\\"reason\\":\\"${bw_json_escape(rsn)}\\"}"'
    );
    src = src.replaceAll(
      'let patch = "{\\"status\\":\\"review\\",\\"reason\\":\\"uncertain_write_lookup_absent\\"}"',
      'let patch = "{\\"status\\":\\"rejected\\",\\"reason\\":\\"uncertain_write_lookup_absent\\"}"'
    );
    fs.writeFileSync(coordPath, src, "utf8");
    return;
  }

  if (ruleId === "ALLOC-06") {
    // Defect 6: Bypass atomic available >= 1 reservation guard -> allows two requests to consume the single unit
    let src = fs.readFileSync(resPath, "utf8");
    src = src.replace(
      "UPDATE capacity_pool SET available = available - ? WHERE pool_id = 'default' AND available >= ?",
      "UPDATE capacity_pool SET available = available - ? WHERE pool_id = 'default' AND ? >= 0"
    );
    fs.writeFileSync(resPath, src, "utf8");
    return;
  }

  throw new Bw22ContractError("BW_MUTANT_UNKNOWN_RULE", `Unknown allocation mutation rule '${ruleId}'`);
}

/**
 * Exercises the unmodified control fixture first, then compiles and runs all 6 required deliberate
 * defects (`ALLOC-01..ALLOC-06`) in isolated `os.tmpdir()` directories (never mutating `workspaceDir`!).
 *
 * Each mutant MUST compile cleanly and fail its designated rule (`ALLOC-01..06`). Any build failure,
 * unrelated crash, or surviving mutant marks that rule's `mutation` Evidence as `fail` (T06).
 *
 * @param {string} workspaceDir
 * @param {Record<string, any> | null} [graph]
 * @param {{
 *   runId?: string,
 *   origin?: "trusted_verifier" | "local_diagnostic" | "fixture"
 * }} [opts]
 */
export async function runWorkflowMutationSuite(workspaceDir, graph = null, opts = {}) {
  if (workspaceDir && typeof workspaceDir === "object") {
    const bag = /** @type {Record<string, any>} */ (workspaceDir);
    const dir = bag.workspaceDir || bag.rootDir;
    const innerGraph = bag.graph || bag.fabricGraph || null;
    return runWorkflowMutationSuite(dir, innerGraph, {
      ...bag,
      ...(graph && typeof graph === "object" && !Array.isArray(graph.workflows) ? graph : {}),
      ...opts,
    });
  }
  const loaded = loadAllocationFabricWorkspace(workspaceDir);
  const activeGraph = graph ? validateFabricGraph(graph) : loaded.graph;
  const runId = opts.runId || `run_bw22_mut_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const origin = opts.origin || "trusted_verifier";

  const isAllocationOracleWorkspace =
    fs.existsSync(path.join(workspaceDir, "services", "resource", "service.blood")) &&
    fs.existsSync(path.join(workspaceDir, "services", "coordinator", "service.blood")) &&
    (loaded.obligations || []).some((o) => o.rule_id === "ALLOC-01");

  if (!isAllocationOracleWorkspace) {
    // Generic Verified Fabric mutation suite for arbitrary user fabrics (e.g. multi-service workflows).
    // Every mutant mutates the ACTUAL candidate workspace copy in mDir and fails closed if unapplicable.
    const { compileFabricGraph } = await import("./compiler.mjs");
    const { loadFabricAndSpecs, verifyFabricContracts } = await import("../fabric.mjs");
    const { parseBloodSpec } = await import("../parser.mjs");
    const { verifyServiceSqlSync } = await import("../sql-verify.mjs");
    // 0. Verify the unmodified baseline workspace passes compile, contracts, and SQL checks first
    // so mutants cannot vacuously report `killed: true` due to pre-existing baseline failures.
    let controlPassed = true;
    try {
      const baseComp = compileFabricGraph(workspaceDir, { strict: true });
      if (!baseComp.ok) controlPassed = false;
      const { fabric: baseFab, serviceSpecsMap: baseSpecs } = loadFabricAndSpecs(workspaceDir);
      verifyFabricContracts(baseFab, baseSpecs, { strict: true });
      for (const [, svcSpec] of baseSpecs.entries()) {
        const baseSql = verifyServiceSqlSync(svcSpec, {
          strict: true,
          profile: svcSpec.profile || "verified",
          sourcePath: svcSpec.filePath,
        });
        if (!baseSql.ok) controlPassed = false;
      }
    } catch {
      controlPassed = false;
    }

    const genericMutants = [];
    const runGenericMutant = (id, mutateFn, expectedFailure) => {
      if (!controlPassed) {
        return {
          mutant_id: id,
          rule_id: id,
          killed: false,
          designatedFailed: false,
          baselinePassed: false,
          reason: `Unmodified baseline workspace failed verification before mutant '${id}'`,
        };
      }
      const mDir = fs.mkdtempSync(path.join(os.tmpdir(), `bw22-gen-mut-${id.toLowerCase()}-`));
      try {
        copyCleanWorkspace(workspaceDir, mDir);
        const applied = mutateFn(mDir);
        if (!applied) {
          return {
            mutant_id: id,
            rule_id: id,
            killed: false,
            designatedFailed: false,
            skipped: true,
            reason: `Mutant '${id}' could not be applied to candidate workspace (fail-closed)`,
          };
        }
        const check = expectedFailure(mDir);
        return {
          mutant_id: id,
          rule_id: id,
          killed: check.killed,
          designatedFailed: check.killed,
          baselinePassed: true,
          reason: check.reason,
        };
      } finally {
        fs.rmSync(mDir, { recursive: true, force: true });
      }
    };

    // Mutant 1: Strip mandatory `unknown:<state>` transition branch in candidate fabric.blood -> must fail BW_FABRIC_OUTCOME_MISSING
    genericMutants.push(
      runGenericMutant(
        "MUT-UNKNOWN-OUTCOME",
        (mDir) => {
          const fPath = path.join(mDir, "fabric.blood");
          const src = fs.readFileSync(fPath, "utf8");
          const mutated = src.replace(/,?\s*unknown:[a-zA-Z0-9_-]+/, "");
          if (mutated === src) return false;
          fs.writeFileSync(fPath, mutated, "utf8");
          return true;
        },
        (mDir) => {
          const c = compileFabricGraph(mDir, { strict: true });
          const killed = !c.ok && (c.diagnostics || []).some((d) => /OUTCOME_MISSING|UNKNOWN/i.test(String(d.code || "")));
          return { killed, reason: killed ? "Caught missing unknown transition outcome" : "Mutant survived compileFabricGraph" };
        }
      )
    );

    // Mutant 2: Drop a declared callee `@bloodworker.returns` outcome/schema line in candidate workspace -> must fail compileFabricGraph
    genericMutants.push(
      runGenericMutant(
        "MUT-UNDECLARED-OUTCOME",
        (mDir) => {
          for (const [, svcAbsPath] of loaded.servicePaths.entries()) {
            const relSvcPath = path.relative(workspaceDir, svcAbsPath);
            const sp = path.join(mDir, relSvcPath, "service.blood");
            if (!fs.existsSync(sp)) continue;
            const src = fs.readFileSync(sp, "utf8");
            const mutated = src.replace(
              /^(\s*\/\/\/?\s*@(?:bloodworker|bw)\.returns\b[^\n]*(?:outcome="[^"]+"|outcome:enum\([^)]+\))[^\n]*)$/m,
              "// mutant stripped returns"
            );
            if (mutated !== src) {
              fs.writeFileSync(sp, mutated, "utf8");
              return true;
            }
          }
          return false;
        },
        (mDir) => {
          const c = compileFabricGraph(mDir, { strict: true });
          const killed = !c.ok;
          return { killed, reason: killed ? `Caught undeclared callee outcome (${(c.blockers || [])[0] || "compile error"})` : "Mutant survived compileFabricGraph" };
        }
      )
    );

    // Mutant 3: Inject reserved single-quoted SQLite system table query directly into a candidate service.blood -> must fail SQL_PREPARE_INVALID
    genericMutants.push(
      runGenericMutant(
        "MUT-RESERVED-SQL",
        (mDir) => {
          for (const [, svcAbsPath] of loaded.servicePaths.entries()) {
            const relSvcPath = path.relative(workspaceDir, svcAbsPath);
            const sp = path.join(mDir, relSvcPath, "service.blood");
            if (!fs.existsSync(sp)) continue;
            const src = fs.readFileSync(sp, "utf8");
            const injected = `${src}\n/// @bloodworker.route GET /_mut_reserved_probe summary="Mutant" tier="read_only" cost=1\n/// @bloodworker.needs cf.Db\n/// @bloodworker.returns status=200 description="Mutant"\npub fn handle_mut_reserved_probe(ctx: BwCtx) -> BwResp {\n    if ctx.step == 0u8 { return bw_await(bw_sql_query("LOCAL_SQL", "SELECT * FROM 'bw_workflow_instances'", "[]")) }\n    bw_json(200u16, "{}")\n}\n`;
            fs.writeFileSync(sp, injected, "utf8");
            return sp;
          }
          return false;
        },
        (mDir) => {
          let killed = false;
          let detail = "Reserved SQL mutant survived verifyServiceSqlSync";
          for (const [, svcAbsPath] of loaded.servicePaths.entries()) {
            const relSvcPath = path.relative(workspaceDir, svcAbsPath);
            const sp = path.join(mDir, relSvcPath, "service.blood");
            if (!fs.existsSync(sp)) continue;
            const src = fs.readFileSync(sp, "utf8");
            if (!src.includes("handle_mut_reserved_probe")) continue;
            const spec = parseBloodSpec(src, sp, path.dirname(sp));
            const sqlRes = verifyServiceSqlSync(spec, { strict: true, profile: "verified", sourcePath: sp });
            if (!sqlRes.ok) {
              killed = true;
              detail = `Caught reserved single-quoted SQLite system table access in ${relSvcPath}/service.blood`;
            }
          }
          return { killed, reason: detail };
        }
      )
    );

    // Mutant 4: Downgrade any non-read-only RPC edge in candidate fabric.blood to scopes="read_only" -> must fail FABRIC_SCOPE_TIER_MISMATCH
    genericMutants.push(
      runGenericMutant(
        "MUT-SCOPE-DOWNGRADE",
        (mDir) => {
          const fPath = path.join(mDir, "fabric.blood");
          const src = fs.readFileSync(fPath, "utf8");
          let changed = false;
          const mutated = src.replace(/scopes="([^"]+)"/g, (full, val) => {
            if (changed) return full;
            const toks = String(val).split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
            const isAllRead = toks.length > 0 && toks.every((t) => t === "read_only" || t === "read" || t.endsWith(":read") || t.endsWith(".read"));
            if (isAllRead) return full;
            changed = true;
            return 'scopes="read_only"';
          });
          if (!changed || mutated === src) return false;
          fs.writeFileSync(fPath, mutated, "utf8");
          return true;
        },
        (mDir) => {
          try {
            const { fabric: mFab, serviceSpecsMap: mSpecs } = loadFabricAndSpecs(mDir);
            verifyFabricContracts(mFab, mSpecs, { strict: true });
            return { killed: false, reason: "Scope-downgraded RPC edge survived verifyFabricContracts" };
          } catch (err) {
            const msg = String(err?.code || err?.message || err);
            const killed = /FABRIC_SCOPE_TIER_MISMATCH/i.test(msg);
            return { killed, reason: killed ? "Caught read_only RPC edge scope downgrade" : `Unexpected error: ${msg}` };
          }
        }
      )
    );

    const allKilled = controlPassed && genericMutants.length > 0 && genericMutants.every((m) => m.killed);
    const ruleIds = (loaded.obligations || []).map((o) => o.rule_id).filter(Boolean);
    const genericEv = ruleIds.map((rId) =>
      validateEvidence({
        schema_version: 1,
        kind: "Evidence",
        run_id: runId,
        artifact_digests: {},
        graph_digest: activeGraph.graph_digest,
        rule_id: rId,
        evidence_type: "mutation",
        verdict: allKilled ? "pass" : "fail",
        bounds: { max_transitions: 16, capacity: 1 },
        trace_ref: `run://${runId}/${rId}/mutation`,
        origin,
      })
    );
    return {
      ok: allKilled,
      controlPassed,
      mutants: genericMutants,
      evidence: genericEv,
    };
  }

  const scenarios = buildDefaultAllocationControlScenarios(activeGraph.graph_digest);

  // 1. Run unmodified control across all 3 control scenarios first; every rule MUST pass
  const controlRuns = [];
  for (const sc of scenarios) {
    const res = await runAllocationScenarioOnWorkerd(workspaceDir, sc, {
      graph: activeGraph,
      runId,
      origin,
      fastBuild: true,
    });
    controlRuns.push(res);
  }
  const controlPassed = controlRuns.every((r) => r.ok);
  const controlArtifactDigests = controlRuns[0]?.artifact_digests || {};

  // Map each rule to its targeted scenario index in `scenarios`
  /** @type {Record<string, number>} */
  const scenarioIndexByRule = {
    "ALLOC-01": 0,
    "ALLOC-02": 0,
    "ALLOC-03": 0,
    "ALLOC-04": 0,
    "ALLOC-05": 1,
    "ALLOC-06": 2,
  };

  /** @type {any} */
  const mutants = [];
  /** @type {Array<Record<string, any>>} */
  const evidence = [];

  /** @type {Array<{ ruleId: string, mutantEntry: any, evEntry: any }>} */
  const mutantOutcomes = [];
  for (let i = 0; i < ALLOC_RULE_IDS.length; i += 3) {
    const chunk = ALLOC_RULE_IDS.slice(i, i + 3);
    const chunkRes = await Promise.all(
      chunk.map(async (ruleId) => {
        const mutantDir = fs.mkdtempSync(path.join(os.tmpdir(), `bw22-mutant-${ruleId.toLowerCase()}-`));
        let compiled = false;
        let designatedRuleFailed = false;
        let failureReason = "";
        let unexpectedError = null;
        /** @type {string[]} */
        let failedRules = [];
        /** @type {Record<string, any> | null} */
        let mutantObservation = null;

        try {
          copyCleanWorkspace(workspaceDir, mutantDir);
          applyDeliberateMutant(mutantDir, ruleId);

          const mutantLoaded = loadAllocationFabricWorkspace(mutantDir);
          const baseSc = scenarios[scenarioIndexByRule[ruleId] ?? 0];
          const mutantScenario = {
            ...baseSc,
            scenario_id: `${baseSc.scenario_id}-MUTANT-${ruleId}`,
            graph_digest: mutantLoaded.graph.graph_digest,
          };

          const mutantRes = await runAllocationScenarioOnWorkerd(mutantDir, mutantScenario, {
            graph: mutantLoaded.graph,
            runId: `${runId}_${ruleId}`,
            origin: "local_diagnostic",
            fastBuild: true,
            noBuildCache: true,
          });
          compiled = true;
          const ruleOutcome = mutantRes.oracles[ruleId];
          designatedRuleFailed = Boolean(ruleOutcome && ruleOutcome.ok === false);
          failureReason = ruleOutcome?.reason || "";
          failedRules = Object.entries(mutantRes.oracles || {})
            .filter(([, v]) => v && v.ok === false)
            .map(([k]) => k);
          mutantObservation = {
            ledgerRows: mutantRes.ledgerRows,
            effectLog: mutantRes.effectLog,
            observedReplies: mutantRes.observedReplies,
            transitionHistory: mutantRes.transitionHistory,
            workflowAttempts: mutantRes.workflowAttempts,
            reviewRows: mutantRes.reviewRows,
            uncertainExhaustedKeys: mutantRes.uncertainExhaustedKeys,
            capacityLimit: mutantRes.capacityLimit,
          };
        } catch (err) {
          unexpectedError = err instanceof Error ? err.message : String(err);
        } finally {
          fs.rmSync(mutantDir, { recursive: true, force: true });
        }

        const mutantKilledCleanly = controlPassed && compiled && designatedRuleFailed && unexpectedError === null;
        const mutantEntry = {
          rule_id: ruleId,
          oracle: ALLOC_ORACLE_BY_RULE[/** @type {keyof typeof ALLOC_ORACLE_BY_RULE} */ (ruleId)],
          control_passed: controlPassed,
          compiled,
          designated_rule_failed: designatedRuleFailed,
          failed_rules: failedRules.length > 0 ? failedRules : designatedRuleFailed ? [ruleId] : [],
          killed: mutantKilledCleanly,
          buildFailed: !compiled,
          unrelatedError: unexpectedError !== null,
          observed_failure: failureReason,
          ...(mutantObservation ? { observation: mutantObservation } : {}),
          ...(unexpectedError ? { infra_or_build_error: unexpectedError } : {}),
        };

        const evEntry = validateEvidence({
          schema_version: BW22_SCHEMA_VERSION,
          kind: "Evidence",
          ...(origin === "fixture" ? { isFixture: true } : {}),
          run_id: runId,
          artifact_digests: controlArtifactDigests,
          graph_digest: activeGraph.graph_digest,
          rule_id: ruleId,
          evidence_type: "mutation",
          verdict: mutantKilledCleanly ? "pass" : "fail",
          bounds: { mutants_tested: 1, total_required_mutants: 6, capacity: 1 },
          trace_ref: `mutation://${ruleId}`,
          origin,
        });

        return { ruleId, mutantEntry, evEntry };
      })
    );
    mutantOutcomes.push(...chunkRes);
  }

  for (const { ruleId, mutantEntry, evEntry } of mutantOutcomes) {
    mutants.push(mutantEntry);
    mutants[ruleId] = mutantEntry;
    evidence.push(evEntry);
  }

  const allKilled = controlPassed && ALLOC_RULE_IDS.every((id) => Boolean(mutants[id]?.killed));
  return {
    ok: allKilled,
    verdict: allKilled ? "pass" : "fail",
    baselinePassed: controlPassed,
    baseline_passed: controlPassed,
    run_id: runId,
    graph_digest: activeGraph.graph_digest,
    control: {
      ok: controlPassed,
      scenarios_run: controlRuns.length,
    },
    mutants,
    results: [...mutants],
    evidence,
  };
}
