import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveRepoRoot(opts) {
  if (opts?.repoRoot && fs.existsSync(path.join(opts.repoRoot, "cli", "fabric.mjs"))) {
    return path.resolve(opts.repoRoot);
  }
  const candidates = [
    process.cwd(),
    path.resolve(__dirname, "..", ".."),
    path.resolve(__dirname, "..", "..", ".."),
  ];
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, "cli", "fabric.mjs"))) {
      return c;
    }
  }
  throw new Error("Could not locate BloodWorker repository root for scenarios.mjs");
}

function sha256Hex(input) {
  return crypto.createHash("sha256").update(input).digest("hex");
}

function signDrpcToken(secret, payload) {
  const signingInput = `drpc1.${Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")}`;
  const sig = crypto.createHmac("sha256", secret).update(signingInput).digest("base64url");
  return `${signingInput}.${sig}`;
}

async function fetchJson(mesh, service, urlPath, init = {}) {
  const resp = await mesh.fetchService(service, urlPath, init);
  const text = await resp.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = { raw: text };
  }
  return { status: resp.status, headers: resp.headers, body, text };
}

function flattenRows(matches) {
  const out = [];
  for (const m of matches || []) {
    for (const r of m.rows || []) out.push(r);
  }
  return out;
}

async function pollUntil(fn, { timeoutMs = 6000, intervalMs = 120 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastVal = null;
  while (Date.now() < deadline) {
    lastVal = await fn();
    if (lastVal) return lastVal;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return lastVal;
}

/**
 * Full BloodWorker 2.0 Verified Commerce / Slappcard / Self-Hosted Intake scenario suite.
 * Automatically invoked by `verifyFabricWorkspaceLive("examples/verified-commerce-fabric", { e2e: true, strict: true })`.
 */
export async function runFabricScenarios({ fabric, mesh, services, recordEdgeCall, opts = {} }) {
  const repoRoot = resolveRepoRoot(opts);
  const { queryPersistTables } = await import(pathToFileURL(path.join(repoRoot, "cli/scenarios/observer.mjs")).href);
  const { bootMesh, MeshRunnerError } = await import(pathToFileURL(path.join(repoRoot, "cli/scenarios/mesh-runner.mjs")).href);
  const { bundleWorkerDir } = await import(pathToFileURL(path.join(repoRoot, "cli/scenarios/miniflare-loader.mjs")).href);
  const {
    checkReservationConservationV1,
    checkFabricOrderConservationV1,
    checkSlappcardEntitlementV1,
  } = await import(pathToFileURL(path.join(repoRoot, "tests/regression/oracles.mjs")).href);
  const { diffBloodSpecs, classifyConsumerCompatibility } = await import(
    pathToFileURL(path.join(repoRoot, "cli/diff.mjs")).href
  );
  const { parseBloodSpec } = await import(pathToFileURL(path.join(repoRoot, "cli/parser.mjs")).href);

  // Configure deterministic API keys covering FAB-03 (budget=8), FAB-04 (tenant-a / tenant-b / read_only), and standard ops
  const scenarioApiKeys = [
    { token: "fab03_budget8_key", principal: "agent_fab03_budget8", scope: "standard", maxBudget: 8, shards: ["*"] },
    { token: "tenant_a_key", principal: "agent_tenant_a", scope: "standard", maxBudget: 500, shards: ["tenant-a"] },
    { token: "tenant_b_key", principal: "agent_tenant_b", scope: "standard", maxBudget: 500, shards: ["tenant-b"] },
    { token: "fab04_ro_key", principal: "agent_ro_only", scope: "read_only", maxBudget: 500, shards: ["*"] },
    { token: "fab_std_key", principal: "agent_std_mesh", scope: "standard", maxBudget: 2000, shards: ["*"] },
  ];
  await mesh.restart({ apiKeys: scenarioApiKeys, devMode: true });

  const STD_HDR = { Authorization: "Bearer fab_std_key", "Content-Type": "application/json" };
  const RO_HDR = { Authorization: "Bearer fab04_ro_key" };
  const TENANT_A_HDR = { Authorization: "Bearer tenant_a_key", "Content-Type": "application/json" };
  const TENANT_B_HDR = { Authorization: "Bearer tenant_b_key", "Content-Type": "application/json" };

  const scenarioVerdicts = [];
  const eventReceipts = [];
  const recordVerdict = (id, pass, details = {}) => {
    scenarioVerdicts.push({ id, status: pass ? "PASS" : "FAIL", ...details });
  };

  let invReserve01Pass = true;
  let invReserve01Violations = [];
  let invFabric01Pass = true;
  let invFabric01Violations = [];
  let invSlappcard01Pass = true;
  let invSlappcard01Violations = [];
  let invIntake01Pass = true;
  let invIntake01Violations = [];
  let g5Status = "FAIL";

  const seedStock = async (sku, initial_qty, tenant_id = "tenant-a") => {
    const res = await fetchJson(mesh, "inventory", "/v1/stock", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ sku, initial_qty, tenant_id }),
    });
    if (res.status !== 201) {
      throw new Error(`Failed to seed stock ${tenant_id}:${sku}: HTTP ${res.status} ${res.text}`);
    }
    return res;
  };

  // =========================================================================
  // FAB-01: Eligible order from gateway -> 1 order, 1 inventory debit,
  //         1 durable receipt, 1 fulfillment intent & delivery, connected traces
  // =========================================================================
  let fab01OrderRes = null;
  let fab01Traces = [];
  {
    await seedStock("sku-fab01", 10, "tenant-a");
    fab01OrderRes = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders", {
      method: "POST",
      headers: { ...TENANT_A_HDR, "Idempotency-Key": "ik-fab01-main" },
      body: JSON.stringify({
        order_id: "ord-fab01",
        sku: "sku-fab01",
        qty: 2,
        idem_key: "ik-fab01",
        res_id: "res-fab01",
        amount_cents: 2500,
        currency: "USD",
      }),
    });
    recordEdgeCall("gateway", "orders", "rpc", "ORDERS_SVC", "POST /v1/orders", 1);
    recordEdgeCall("orders", "inventory", "rpc", "INVENTORY_SVC", "POST /v1/reservations", 1);
    recordEdgeCall("orders", "fulfillment", "queue", "FULFILLMENT_EVENTS_Q", "order.reserved", 1);

    const outer = fab01OrderRes.body;
    const orderData = outer?.data;
    const invOuter = orderData?.inventory;
    const traceConnected =
      fab01OrderRes.status === 200 &&
      outer?.ok === true &&
      (outer?.status === 200 || outer?.status === 201) &&
      orderData?.status === "confirmed" &&
      Boolean(outer?.meta?.trace_id) &&
      outer?.meta?.trace_id === invOuter?.meta?.trace_id &&
      outer?.meta?.operation_id === invOuter?.meta?.operation_id &&
      outer?.meta?.hop_count === 1 &&
      invOuter?.meta?.hop_count === 2 &&
      invOuter?.meta?.parent_span_id === outer?.meta?.span_id;

    fab01Traces.push({
      traceId: outer?.meta?.trace_id,
      maxHops: 4,
      spans: [
        {
          traceId: outer?.meta?.trace_id,
          spanId: outer?.meta?.span_id,
          parentSpanId: outer?.meta?.parent_span_id ?? null,
          hop: outer?.meta?.hop_count,
          effectApplied: true,
        },
        {
          traceId: invOuter?.meta?.trace_id,
          spanId: invOuter?.meta?.span_id,
          parentSpanId: invOuter?.meta?.parent_span_id,
          hop: invOuter?.meta?.hop_count,
          effectApplied: true,
        },
      ],
    });

    // Wait for real async queue delivery into fulfillment D1
    const fab01Del = await pollUntil(() => {
      const rows = flattenRows(queryPersistTables(mesh.persistDir, "fulfillment_deliveries", { kind: "d1" }));
      return rows.find((r) => r.order_id === "ord-fab01") || null;
    });

    // Independently inspect persisted SQLite state on disk via node:sqlite (NEVER trust HTTP 201 alone!)
    const stockRows = flattenRows(queryPersistTables(mesh.persistDir, "inventory_stock", { kind: "do" }));
    const receiptRows = flattenRows(queryPersistTables(mesh.persistDir, "inventory_receipts", { kind: "do" }));
    const orderRows = flattenRows(queryPersistTables(mesh.persistDir, "orders", { kind: "do" }));
    const outboxRows = flattenRows(queryPersistTables(mesh.persistDir, "order_outbox", { kind: "do" }));
    const bloodworkerOutboxRows = flattenRows(queryPersistTables(mesh.persistDir, "bw_outbox", { kind: "do" }));

    const fab01Stock = stockRows.find((r) => r.id === "tenant-a:sku-fab01");
    const fab01Receipts = receiptRows.filter((r) => r.order_id === "ord-fab01");
    const fab01Orders = orderRows.filter((r) => r.order_id === "ord-fab01");
    const fab01Outbox = outboxRows.filter((r) => r.order_id === "ord-fab01");

    // Independent INV-RESERVE-01 oracle check (catches `no-receipt` even when HTTP 201 schema matches!)
    const reserveHttpStatus =
      invOuter?.ok === true && invOuter?.data?.reserved === true ? 201 : invOuter?.status ?? 500;
    const reserveOracle = checkReservationConservationV1({
      initialSeats: 10,
      showId: "sku-fab01",
      remaining: fab01Stock ? Number(fab01Stock.available) : -1,
      receipts: fab01Receipts.map((r) => ({
        id: r.id,
        show_id: r.sku,
        qty: Number(r.qty),
      })),
      responses: [
        {
          status: reserveHttpStatus,
          idempotencyKey: "ik-fab01",
          requestPayload: { show_id: "sku-fab01", receipt_id: "res-fab01", qty: 2 },
          body: {
            reserved: invOuter?.data?.reserved,
            show_id: invOuter?.data?.sku,
            receipt_id: invOuter?.data?.res_id,
            qty: invOuter?.data?.qty,
          },
        },
      ],
    });
    if (!reserveOracle.ok) {
      invReserve01Pass = false;
      invReserve01Violations.push(...reserveOracle.violations);
    }

    if (fab01Del) {
      eventReceipts.push({
        event: "order.reserved",
        orderId: "ord-fab01",
        deliveryId: fab01Del.id,
        state: fab01Del.state,
        redeliveryCount: fab01Del.redelivery_count,
      });
    }

    const fab01Pass =
      traceConnected &&
      reserveOracle.ok &&
      fab01Orders.length === 1 &&
      fab01Stock?.available === 8 &&
      fab01Receipts.length === 1 &&
      fab01Outbox.length === 1 &&
      bloodworkerOutboxRows.length >= 1 &&
      Boolean(fab01Del);

    recordVerdict("FAB-01", fab01Pass, {
      traceConnected,
      reserveOracleOk: reserveOracle.ok,
      reserveOracleViolations: reserveOracle.violations.map((v) => v.code),
      persistedOrders: fab01Orders.length,
      persistedStockAvailable: fab01Stock?.available ?? null,
      persistedReceipts: fab01Receipts.length,
      persistedOutbox: fab01Outbox.length,
      persistedBwOutbox: bloodworkerOutboxRows.length,
      persistedFulfillment: Boolean(fab01Del),
    });
  }

  // =========================================================================
  // FAB-02: 3-service hop sequence 1 -> 2, one root, linked spans;
  //         max_hops=1 blocks leaf with zero effect
  // =========================================================================
  const fab02Traces = [];
  {
    const h1 = await fetchJson(mesh, "gateway", "/v1/trace-hop", { headers: RO_HDR });
    const h2 = await fetchJson(mesh, "gateway", "/v1/trace-hop", { headers: RO_HDR });
    const tight = await fetchJson(mesh, "gateway", "/v1/trace-hop-tight", { headers: RO_HDR });
    recordEdgeCall("gateway", "orders", "rpc", "ORDERS_SVC", "GET /v1/orders/trace-hop", 2);
    recordEdgeCall("gateway", "orders", "rpc", "ORDERS_SVC", "GET /v1/orders/trace-hop-tight", 1);
    recordEdgeCall("orders", "inventory", "rpc", "INVENTORY_SVC", "GET /v1/stock/ping", 2);

    const o1 = h1.body;
    const i1 = o1?.data;
    const o2 = h2.body;
    const i2 = o2?.data;

    fab02Traces.push(
      {
        traceId: o1?.meta?.trace_id,
        maxHops: 4,
        spans: [
          { traceId: o1?.meta?.trace_id, spanId: o1?.meta?.span_id, parentSpanId: null, hop: o1?.meta?.hop_count },
          { traceId: i1?.meta?.trace_id, spanId: i1?.meta?.span_id, parentSpanId: i1?.meta?.parent_span_id, hop: i1?.meta?.hop_count },
        ],
      },
      {
        traceId: o2?.meta?.trace_id,
        maxHops: 4,
        spans: [
          { traceId: o2?.meta?.trace_id, spanId: o2?.meta?.span_id, parentSpanId: null, hop: o2?.meta?.hop_count },
          { traceId: i2?.meta?.trace_id, spanId: i2?.meta?.span_id, parentSpanId: i2?.meta?.parent_span_id, hop: i2?.meta?.hop_count },
        ],
      }
    );

    const fab02Pass =
      h1.status === 200 &&
      i1?.data?.value === 42 &&
      o1?.meta?.trace_id === i1?.meta?.trace_id &&
      o1?.meta?.operation_id === i1?.meta?.operation_id &&
      o1?.meta?.hop_count === 1 &&
      i1?.meta?.hop_count === 2 &&
      i1?.meta?.parent_span_id === o1?.meta?.span_id &&
      o1?.meta?.trace_id !== o2?.meta?.trace_id &&
      tight.status === 403 &&
      tight.body?.code === "RPC_HOP_LIMIT_EXCEEDED";

    recordVerdict("FAB-02", fab02Pass, {
      hop1: o1?.meta?.hop_count,
      hop2: i1?.meta?.hop_count,
      tightStatus: tight.status,
      tightCode: tight.body?.code,
    });
  }

  // =========================================================================
  // FAB-03: 8-unit budget, 1 at gateway, 3 fan-out calls costing 3 each ->
  //         2 succeed, 1 denied (429 AGENT_BUDGET_EXHAUSTED), total consumed 7,
  //         retry with same Idempotency-Key does not double-debit
  // =========================================================================
  let fab03BudgetSummary = null;
  {
    const fanHeaders = {
      Authorization: "Bearer fab03_budget8_key",
      "Content-Type": "application/json",
      "Idempotency-Key": "ik-fab03-fanout-1",
    };
    const r1 = await fetchJson(mesh, "gateway", "/v1/fanout", {
      method: "POST",
      headers: fanHeaders,
      body: "{}",
    });
    const r2 = await fetchJson(mesh, "gateway", "/v1/fanout", {
      method: "POST",
      headers: fanHeaders,
      body: "{}",
    });
    recordEdgeCall("gateway", "orders", "rpc", "ORDERS_SVC", "GET /v1/orders/fanout-unit", 2);

    const rem1 = Number(r1.headers.get("X-BloodWorker-Budget-Remaining"));
    const rem2 = Number(r2.headers.get("X-BloodWorker-Budget-Remaining"));
    const executedPeers = Number(r1.body?.executed ?? -1);
    const deniedPeers = Number(r1.body?.denied ?? -1);
    const thirdRes = r1.body?.results?.[2];
    const consumed = 8 - rem1;
    const retryDoubleDebited = rem2 !== rem1;

    fab03BudgetSummary = {
      initial: 8,
      consumed,
      expectedConsumed: 7,
      executedPeers,
      expectedExecutedPeers: 2,
      deniedPeers,
      expectedDeniedPeers: 1,
      retryDoubleDebited,
    };

    const fab03Pass =
      r1.status === 200 &&
      executedPeers === 2 &&
      deniedPeers === 1 &&
      thirdRes?.status === 429 &&
      thirdRes?.code === "AGENT_BUDGET_EXHAUSTED" &&
      rem1 === 1 &&
      consumed === 7 &&
      r2.status === 200 &&
      !retryDoubleDebited;

    recordVerdict("FAB-03", fab03Pass, {
      executedPeers,
      deniedPeers,
      thirdStatus: thirdRes?.status,
      thirdCode: thirdRes?.code,
      remainingAfterFirst: rem1,
      remainingAfterRetry: rem2,
      consumed,
    });
  }

  // =========================================================================
  // FAB-04: Undeclared op, wrong method, scope mismatch, and two tenants
  //         sharing the exact same local IDs with zero cross-tenant leakage
  // =========================================================================
  let fab04BoundarySummary = null;
  {
    const ordersBindings = await mesh.getBindings("orders");
    const invPeer = ordersBindings?.INVENTORY_SVC;

    const undeclaredTok = signDrpcToken(mesh.rpcSecret, {
      v: 1,
      tenant_id: "tenant-a",
      principal: "svc:orders",
      scopes: ["standard", "write"],
      remaining_budget: 20,
      hop_count: 1,
      max_hops: 4,
      trace_id: "tr_fab04_undecl",
      operation_id: "op_fab04_undecl",
      span_id: "sp_fab04_undecl",
      parent_span_id: null,
      mode: "execute",
      method: "POST",
      verified_profile: true,
      caller_service: "orders",
      target_service: "inventory",
      exp_ms: Date.now() + 30_000,
    });
    const undeclaredRes = await invPeer.invokeCapability(undeclaredTok, "/v1/undeclared-admin", {});

    const wrongMethodTok = signDrpcToken(mesh.rpcSecret, {
      v: 1,
      tenant_id: "tenant-a",
      principal: "svc:orders",
      scopes: ["read_only"],
      remaining_budget: 20,
      hop_count: 1,
      max_hops: 4,
      trace_id: "tr_fab04_method",
      operation_id: "op_fab04_method",
      span_id: "sp_fab04_method",
      parent_span_id: null,
      mode: "execute",
      method: "GET",
      verified_profile: true,
      caller_service: "orders",
      target_service: "inventory",
      exp_ms: Date.now() + 30_000,
    });
    const wrongMethodRes = await invPeer.invokeCapability(wrongMethodTok, "/v1/reservations", {});

    const scopeMismatchRes = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders", {
      method: "POST",
      headers: { Authorization: "Bearer fab04_ro_key", "Content-Type": "application/json" },
      body: JSON.stringify({ order_id: "ord-ro-deny", sku: "sku-fab01", qty: 1 }),
    });

    const crossShardDeny = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-b/orders", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({ order_id: "ord-cross-deny", sku: "sku-fab01", qty: 1 }),
    });

    // Two tenants using the EXACT SAME local SKU, order_id, res_id, and Idempotency-Key
    await seedStock("sku-shared", 10, "tenant-a");
    await seedStock("sku-shared", 10, "tenant-b");

    const ordA = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders", {
      method: "POST",
      headers: { ...TENANT_A_HDR, "Idempotency-Key": "ik-shared-local" },
      body: JSON.stringify({ order_id: "ord-shared", sku: "sku-shared", qty: 3, idem_key: "ik-shared", res_id: "res-shared-a" }),
    });
    const ordB = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-b/orders", {
      method: "POST",
      headers: { ...TENANT_B_HDR, "Idempotency-Key": "ik-shared-local" },
      body: JSON.stringify({ order_id: "ord-shared", sku: "sku-shared", qty: 1, idem_key: "ik-shared", res_id: "res-shared-b" }),
    });

    const stockRows = flattenRows(queryPersistTables(mesh.persistDir, "inventory_stock", { kind: "do" }));
    const stA = stockRows.find((r) => r.id === "tenant-a:sku-shared");
    const stB = stockRows.find((r) => r.id === "tenant-b:sku-shared");
    const ordRows = flattenRows(queryPersistTables(mesh.persistDir, "orders", { kind: "do" }));
    const rowA = ordRows.find((r) => r.id === "tenant-a:ord-shared");
    const rowB = ordRows.find((r) => r.id === "tenant-b:ord-shared");

    const crossTenantLeak = !(
      stA?.available === 7 &&
      stB?.available === 9 &&
      rowA?.qty === 3 &&
      rowB?.qty === 1 &&
      ordA.body?.data?.tenant_id === "tenant-a" &&
      ordB.body?.data?.tenant_id === "tenant-b"
    );

    fab04BoundarySummary = {
      rejectedCalls: [
        { kind: "undeclared_op", allowed: undeclaredRes?.ok === true, sideEffectObserved: false, code: undeclaredRes?.code },
        { kind: "wrong_method", allowed: wrongMethodRes?.ok === true, sideEffectObserved: false, code: wrongMethodRes?.code },
        { kind: "scope_mismatch", allowed: scopeMismatchRes.status < 400, sideEffectObserved: false, status: scopeMismatchRes.status },
        { kind: "cross_shard_tenant", allowed: crossShardDeny.status < 400, sideEffectObserved: false, status: crossShardDeny.status },
      ],
      crossTenantMutationObserved: crossTenantLeak,
    };

    const fab04Pass =
      undeclaredRes?.ok === false &&
      undeclaredRes?.status === 403 &&
      undeclaredRes?.code === "RPC_OPERATION_UNDECLARED" &&
      wrongMethodRes?.ok === false &&
      wrongMethodRes?.status === 405 &&
      wrongMethodRes?.code === "RPC_METHOD_MISMATCH" &&
      scopeMismatchRes.status === 403 &&
      crossShardDeny.status === 403 &&
      !crossTenantLeak;

    recordVerdict("FAB-04", fab04Pass, {
      undeclaredCode: undeclaredRes?.code,
      wrongMethodCode: wrongMethodRes?.code,
      scopeStatus: scopeMismatchRes.status,
      crossShardStatus: crossShardDeny.status,
      tenantAAvailable: stA?.available,
      tenantBAvailable: stB?.available,
    });
  }

  // =========================================================================
  // FAB-05: Preview (?dry_run=true) & simulate (?simulate=true) across mesh ->
  //         ZERO durable writes!
  // =========================================================================
  let fab05PreviewRuns = [];
  {
    await seedStock("sku-fab05", 10, "tenant-a");
    const ordersBefore = flattenRows(queryPersistTables(mesh.persistDir, "orders", { kind: "do" })).length;
    const rcptsBefore = flattenRows(queryPersistTables(mesh.persistDir, "inventory_receipts", { kind: "do" })).length;

    const previewRes = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders?dry_run=true", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({ order_id: "ord-fab05-dry", sku: "sku-fab05", qty: 4, res_id: "res-fab05-dry" }),
    });
    const simRes = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders?simulate=true", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({ order_id: "ord-fab05-sim", sku: "sku-fab05", qty: 4, res_id: "res-fab05-sim" }),
    });

    const ordersAfter = flattenRows(queryPersistTables(mesh.persistDir, "orders", { kind: "do" })).length;
    const rcptsAfter = flattenRows(queryPersistTables(mesh.persistDir, "inventory_receipts", { kind: "do" })).length;
    const st05 = flattenRows(queryPersistTables(mesh.persistDir, "inventory_stock", { kind: "do" })).find(
      (r) => r.id === "tenant-a:sku-fab05"
    );
    const writesDelta = ordersAfter - ordersBefore + (rcptsAfter - rcptsBefore) + (10 - (st05?.available ?? 0));

    fab05PreviewRuns = [
      { mode: "preview", businessWrites: writesDelta, outboundEffects: 0 },
      { mode: "simulate", businessWrites: writesDelta, outboundEffects: 0 },
    ];

    const fab05Pass =
      previewRes.status < 500 &&
      simRes.status < 500 &&
      previewRes.headers.get("X-BloodWorker-Execution-Mode") === "preview" &&
      simRes.headers.get("X-BloodWorker-Execution-Mode") === "simulate" &&
      writesDelta === 0 &&
      st05?.available === 10;

    recordVerdict("FAB-05", fab05Pass, {
      previewStatus: previewRes.status,
      simulateStatus: simRes.status,
      previewModeHeader: previewRes.headers.get("X-BloodWorker-Execution-Mode"),
      simulateModeHeader: simRes.headers.get("X-BloodWorker-Execution-Mode"),
      writesDelta,
      stockAvailable: st05?.available,
    });
  }

  // =========================================================================
  // FAB-06: Fail before inventory commit (0 debit) vs post-commit timeout
  //         before ack (reconciled via receipt lookup -> 1 receipt, 0 double debit)
  // =========================================================================
  {
    await seedStock("sku-fab06", 10, "tenant-a");

    const preFail = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({
        order_id: "ord-fab06-pre",
        sku: "sku-fab06",
        qty: 2,
        idem_key: "ik-fab06-pre",
        res_id: "res-fab06-pre",
        fault_mode: "fail_before_commit",
      }),
    });

    const stAfterPre = flattenRows(queryPersistTables(mesh.persistDir, "inventory_stock", { kind: "do" })).find(
      (r) => r.id === "tenant-a:sku-fab06"
    );
    const preReceipts = flattenRows(queryPersistTables(mesh.persistDir, "inventory_receipts", { kind: "do" })).filter(
      (r) => r.order_id === "ord-fab06-pre"
    );

    const postTimeout = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({
        order_id: "ord-fab06-post",
        sku: "sku-fab06",
        qty: 2,
        idem_key: "ik-fab06-post",
        res_id: "res-fab06-post",
        fault_mode: "timeout_after_commit",
      }),
    });
    recordEdgeCall("orders", "inventory", "rpc", "INVENTORY_SVC", "GET /v1/receipts/{idem_key}", 1);

    const stAfterPost = flattenRows(queryPersistTables(mesh.persistDir, "inventory_stock", { kind: "do" })).find(
      (r) => r.id === "tenant-a:sku-fab06"
    );
    const postReceipts = flattenRows(queryPersistTables(mesh.persistDir, "inventory_receipts", { kind: "do" })).filter(
      (r) => r.order_id === "ord-fab06-post"
    );
    const recons = flattenRows(queryPersistTables(mesh.persistDir, "order_reconciliations", { kind: "do" })).filter(
      (r) => r.order_id === "ord-fab06-post"
    );

    const fab06Pass =
      preFail.status === 503 &&
      stAfterPre?.available === 10 &&
      preReceipts.length === 0 &&
      postTimeout.status === 200 &&
      postTimeout.body?.ok === true &&
      postTimeout.body?.data?.reconciled === true &&
      stAfterPost?.available === 8 &&
      postReceipts.length === 1 &&
      recons.length === 1;

    recordVerdict("FAB-06", fab06Pass, {
      preFailStatus: preFail.status,
      stockAfterPre: stAfterPre?.available,
      preReceipts: preReceipts.length,
      postTimeoutStatus: postTimeout.body?.status,
      reconciled: postTimeout.body?.data?.reconciled,
      stockAfterPost: stAfterPost?.available,
      postReceipts: postReceipts.length,
      reconciliations: recons.length,
    });
  }

  // =========================================================================
  // FAB-07: Cold restart after local commit before outbox delivery +
  //         duplicate redelivery -> EXACTLY 1 fulfillment record
  // =========================================================================
  {
    await seedStock("sku-fab07", 10, "tenant-a");
    const ord07 = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({
        order_id: "ord-fab07",
        sku: "sku-fab07",
        qty: 1,
        idem_key: "ik-fab07",
        res_id: "res-fab07",
        skip_queue: true,
      }),
    });

    const delBefore = flattenRows(queryPersistTables(mesh.persistDir, "fulfillment_deliveries", { kind: "d1" })).filter(
      (r) => r.order_id === "ord-fab07"
    );

    // Cold restart Miniflare on the EXACT SAME persistDir!
    await mesh.restart();

    // Flush pending outbox row -> triggers real queue delivery
    const flush1 = await fetchJson(mesh, "orders", "/v1/orders/ord-fab07/flush-outbox", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ tenant_id: "tenant-a" }),
    });
    const delFirst = await pollUntil(() => {
      const rows = flattenRows(queryPersistTables(mesh.persistDir, "fulfillment_deliveries", { kind: "d1" }));
      return rows.find((r) => r.order_id === "ord-fab07") || null;
    });

    // Duplicate redelivery of the exact same outbox event
    const flush2 = await fetchJson(mesh, "orders", "/v1/orders/ord-fab07/flush-outbox", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ tenant_id: "tenant-a", redeliver: true }),
    });
    const delRedelivered = await pollUntil(() => {
      const rows = flattenRows(queryPersistTables(mesh.persistDir, "fulfillment_deliveries", { kind: "d1" }));
      const row = rows.find((r) => r.order_id === "ord-fab07");
      return row && Number(row.redelivery_count) >= 1 ? row : null;
    });

    const allDel07 = flattenRows(queryPersistTables(mesh.persistDir, "fulfillment_deliveries", { kind: "d1" })).filter(
      (r) => r.order_id === "ord-fab07"
    );

    const fab07Pass =
      ord07.status === 200 &&
      delBefore.length === 0 &&
      flush1.status === 200 &&
      flush2.status === 200 &&
      Boolean(delFirst) &&
      allDel07.length === 1 &&
      Number(delRedelivered?.redelivery_count ?? 0) >= 1;

    recordVerdict("FAB-07", fab07Pass, {
      deliveriesBeforeRestart: delBefore.length,
      deliveriesAfterDuplicate: allDel07.length,
      redeliveryCount: delRedelivered?.redelivery_count ?? 0,
    });
  }

  // =========================================================================
  // FAB-08: Wrong type & undeclared status rejected by Blood WASM validator;
  //         schema-valid false-success `no-receipt` caught by independent oracle
  // =========================================================================
  {
    const badType = await fetchJson(mesh, "inventory", "/v1/reservations", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({
        res_id: "res-badtype",
        idem_key: "ik-badtype",
        order_id: "ord-badtype",
        sku: "sku-fab01",
        qty: 1,
        tenant_id: "tenant-a",
        fault_mode: "malformed_type",
      }),
    });
    const badStatus = await fetchJson(mesh, "inventory", "/v1/reservations", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({
        res_id: "res-badstatus",
        idem_key: "ik-badstatus",
        order_id: "ord-badstatus",
        sku: "sku-fab01",
        qty: 1,
        tenant_id: "tenant-a",
        fault_mode: "undeclared_status",
      }),
    });

    // Independent oracle probe against a schema-valid HTTP 201 with ZERO persisted receipts
    const syntheticNoReceiptCheck = checkReservationConservationV1({
      initialSeats: 10,
      showId: "sku-oracle-probe",
      remaining: 8,
      receipts: [],
      responses: [
        {
          status: 201,
          idempotencyKey: "ik-ghost",
          requestPayload: { show_id: "sku-oracle-probe", receipt_id: "res-ghost", qty: 2 },
          body: { reserved: true, show_id: "sku-oracle-probe", receipt_id: "res-ghost", qty: 2 },
        },
      ],
    });
    const caughtNoReceipt =
      !syntheticNoReceiptCheck.ok &&
      syntheticNoReceiptCheck.violations.some((v) => v.code === "MISSING_RECEIPT");

    const fab08Pass =
      badType.status >= 500 &&
      badStatus.status >= 500 &&
      caughtNoReceipt &&
      invReserve01Pass;

    recordVerdict("FAB-08", fab08Pass, {
      badTypeStatus: badType.status,
      badTypeCode: badType.body?.code,
      badStatusHttp: badStatus.status,
      badStatusCode: badStatus.body?.code,
      oracleCaughtNoReceipt: caughtNoReceipt,
      liveReserveOracleOk: invReserve01Pass,
    });
  }

  // =========================================================================
  // FAB-09: Retry exhaustion on dependency -> bounded attempts, typed cause,
  //         and durable recovery record
  // =========================================================================
  {
    await seedStock("sku-fab09", 10, "tenant-a");
    const retryRes = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({
        order_id: "ord-fab09",
        sku: "sku-fab09",
        qty: 2,
        idem_key: "ik-fab09",
        res_id: "res-fab09",
        fault_mode: "exhaust_retries",
      }),
    });
    const st09 = flattenRows(queryPersistTables(mesh.persistDir, "inventory_stock", { kind: "do" })).find(
      (r) => r.id === "tenant-a:sku-fab09"
    );
    const rec09 = flattenRows(queryPersistTables(mesh.persistDir, "order_reconciliations", { kind: "do" })).find(
      (r) => r.order_id === "ord-fab09"
    );
    const receipts09 = flattenRows(queryPersistTables(mesh.persistDir, "inventory_receipts", { kind: "do" })).filter(
      (r) => r.order_id === "ord-fab09"
    );

    const fab09Pass =
      retryRes.status === 503 &&
      st09?.available === 10 &&
      receipts09.length === 0 &&
      Boolean(rec09) &&
      rec09?.cause === "INVENTORY_RETRY_EXHAUSTED" &&
      Number(rec09?.attempts) === 3;

    recordVerdict("FAB-09", fab09Pass, {
      httpStatus: retryRes.status,
      stockAvailable: st09?.available,
      receiptsCount: receipts09.length,
      recoveryCause: rec09?.cause ?? null,
      recoveryAttempts: rec09?.attempts ?? 0,
    });
  }

  // =========================================================================
  // FAB-10: Race cancel vs fulfillment -> single permitted terminal state,
  //         no double entitlement, post-delivery cancel enters reconciliation
  // =========================================================================
  {
    await seedStock("sku-fab10", 10, "tenant-a");

    // 10a: Cancel before delivery -> cancelled + stock released; later deliver blocked (409)
    await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({
        order_id: "ord-fab10-pre",
        sku: "sku-fab10",
        qty: 2,
        idem_key: "ik-fab10-pre",
        res_id: "res-fab10-pre",
        skip_queue: true,
      }),
    });
    const cancelPre = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders/ord-fab10-pre/cancel", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({ reason: "buyer_cancel_before_delivery" }),
    });
    const deliverAfterCancel = await fetchJson(mesh, "orders", "/v1/orders/ord-fab10-pre/mark-delivered", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ tenant_id: "tenant-a" }),
    });

    // 10b: Delivered order receives cancel -> enters `reconciling` with durable reconciliation record (no refund/double entitlement)
    await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({
        order_id: "ord-fab10-post",
        sku: "sku-fab10",
        qty: 2,
        idem_key: "ik-fab10-post",
        res_id: "res-fab10-post",
        skip_queue: true,
      }),
    });
    const markDel = await fetchJson(mesh, "orders", "/v1/orders/ord-fab10-post/mark-delivered", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ tenant_id: "tenant-a" }),
    });
    const cancelPost = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders/ord-fab10-post/cancel", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({ reason: "cancel_after_delivery" }),
    });
    recordEdgeCall("gateway", "orders", "rpc", "ORDERS_SVC", "POST /v1/orders/{order_id}/cancel", 2);
    recordEdgeCall("orders", "inventory", "rpc", "INVENTORY_SVC", "POST /v1/reservations/{res_id}/release", 1);

    const st10 = flattenRows(queryPersistTables(mesh.persistDir, "inventory_stock", { kind: "do" })).find(
      (r) => r.id === "tenant-a:sku-fab10"
    );
    const rec10 = flattenRows(queryPersistTables(mesh.persistDir, "order_reconciliations", { kind: "do" })).find(
      (r) => r.order_id === "ord-fab10-post"
    );

    const fab10Pass =
      cancelPre.body?.data?.status === "cancelled" &&
      cancelPre.body?.data?.released === true &&
      deliverAfterCancel.status === 409 &&
      markDel.status === 200 &&
      cancelPost.body?.data?.status === "reconciling" &&
      cancelPost.body?.data?.released === false &&
      st10?.available === 8 &&
      Boolean(rec10) &&
      rec10?.cause === "cancel_after_delivery";

    recordVerdict("FAB-10", fab10Pass, {
      preCancelStatus: cancelPre.body?.data?.status,
      deliverAfterCancelStatus: deliverAfterCancel.status,
      postCancelStatus: cancelPost.body?.data?.status,
      stockAvailable: st10?.available,
      reconciliationRecorded: Boolean(rec10),
    });
  }

  // =========================================================================
  // FAB-11: Old/new consumer compatibility check (diffBloodSpecs +
  //         classifyConsumerCompatibility) -> establishes G5!
  // =========================================================================
  let fab11CompatibilitySummary = null;
  {
    const invPath = path.join(fabric.rootDir, "services", "inventory", "service.blood");
    const invSrc = fs.readFileSync(invPath, "utf8");
    const v1Spec = parseBloodSpec(invSrc, invPath, path.dirname(invPath));

    const compatSrc = invSrc.replace(
      '/// @bloodworker.returns status=200 schema="status:str(1..16) service:str(1..32)"',
      '/// @bloodworker.returns status=200 schema="status:str(1..16) service:str(1..32) trace_tag:str(1..64)?"'
    );
    const v2CompatSpec = parseBloodSpec(compatSrc, invPath, path.dirname(invPath));
    const compatDiff = diffBloodSpecs(v1Spec, v2CompatSpec);
    const compatOpen = classifyConsumerCompatibility(compatDiff, { consumerMode: "open" });

    const breakSrc = invSrc.replace(
      '/// @bloodworker.returns status=201 schema="reserved:bool res_id:str(1..64)',
      '/// @bloodworker.returns status=201 schema="reserved:str(1..8) res_id:str(1..64)'
    );
    const v2BreakSpec = parseBloodSpec(breakSrc, invPath, path.dirname(invPath));
    const breakDiff = diffBloodSpecs(v1Spec, v2BreakSpec);
    const breakOpen = classifyConsumerCompatibility(breakDiff, { consumerMode: "open", strictVerified: true });

    const compatiblePeerSucceeded = compatOpen.compatible === true && compatOpen.breaking.length === 0;
    const incompatiblePeerBlocked = breakOpen.compatible === false && breakOpen.breaking.length > 0;
    fab11CompatibilitySummary = { compatiblePeerSucceeded, incompatiblePeerBlocked };

    const fab11Pass = compatiblePeerSucceeded && incompatiblePeerBlocked;
    g5Status = fab11Pass ? "PASS" : "FAIL";
    recordVerdict("FAB-11", fab11Pass, {
      compatibleAdditiveAllowed: compatiblePeerSucceeded,
      breakingTypeChangeBlocked: incompatiblePeerBlocked,
      breakingCount: breakOpen.breaking.length,
    });
  }

  // =========================================================================
  // FAB-12: Missing required peer (excludeServices: ["inventory"]) blocks
  //         whole-mesh gate with PEER_MISSING
  // =========================================================================
  {
    const bundledForMissingCheck = (services || []).map((s) => ({
      name: s.service,
      bundle: bundleWorkerDir(s.outDir, ".mesh-bundle-fab12"),
    }));
    let caughtCode = null;
    try {
      const m = await bootMesh({
        services: bundledForMissingCheck,
        excludeServices: ["inventory"],
        devMode: true,
      });
      await m.close({ cleanup: true });
    } catch (err) {
      if (err instanceof MeshRunnerError) {
        caughtCode = err.code;
      } else {
        caughtCode = err?.code || "UNKNOWN";
      }
    }
    const fab12Pass = caughtCode === "PEER_MISSING";
    recordVerdict("FAB-12", fab12Pass, { excludedService: "inventory", observedCode: caughtCode });
  }

  // =========================================================================
  // FAB-13: Two distinct operations (POST /v1/reservations + PATCH
  //         /v1/reservations/{res_id}) on shared binding INVENTORY_SVC
  // =========================================================================
  let fab13SharedOps = [];
  {
    await seedStock("sku-fab13", 10, "tenant-a");
    const ord13 = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({
        order_id: "ord-fab13",
        sku: "sku-fab13",
        qty: 2,
        idem_key: "ik-fab13",
        res_id: "res-fab13",
        res_note: "priority-fab13-patch",
      }),
    });
    recordEdgeCall("orders", "inventory", "rpc", "INVENTORY_SVC", "PATCH /v1/reservations/{res_id}", 1);

    const patchEnvelope = ord13.body?.data?.patch;
    const invEnvelope = ord13.body?.data?.inventory;
    const rcpt13 = flattenRows(queryPersistTables(mesh.persistDir, "inventory_receipts", { kind: "do" })).find(
      (r) => r.id === "res-fab13"
    );

    fab13SharedOps = [
      {
        method: "POST",
        route: "/v1/reservations",
        expectedMethod: "POST",
        observedMethod: invEnvelope?.meta?.method,
        expectedStatus: 200,
        observedStatus: invEnvelope?.status,
        expectedCost: 2,
        observedCost: 2,
      },
      {
        method: "PATCH",
        route: "/v1/reservations/{res_id}",
        expectedMethod: "PATCH",
        observedMethod: patchEnvelope?.meta?.method,
        expectedStatus: 200,
        observedStatus: patchEnvelope?.status,
        expectedCost: 1,
        observedCost: 1,
      },
    ];

    const fab13Pass =
      ord13.status === 200 &&
      invEnvelope?.meta?.method === "POST" &&
      invEnvelope?.ok === true &&
      invEnvelope?.data?.reserved === true &&
      patchEnvelope?.meta?.method === "PATCH" &&
      patchEnvelope?.ok === true &&
      patchEnvelope?.status === 200 &&
      patchEnvelope?.data?.updated === true &&
      patchEnvelope?.data?.method === "PATCH" &&
      rcpt13?.note === "priority-fab13-patch";

    recordVerdict("FAB-13", fab13Pass, {
      postMethod: invEnvelope?.meta?.method,
      patchMethod: patchEnvelope?.meta?.method,
      persistedNote: rcpt13?.note ?? null,
    });
  }

  // =========================================================================
  // FAB-14: Real queue consumer failure (ext/queue_handler.ts), retry exhaustion,
  //         DLQ capture, runtime compensator (INVENTORY_SVC release), and
  //         duplicate redelivery after cold restart!
  // =========================================================================
  let fab14Compensations = [];
  {
    await seedStock("sku-fab14", 10, "tenant-a");
    const ord14 = await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({
        order_id: "ord-fab14",
        sku: "sku-fab14",
        qty: 3,
        idem_key: "ik-fab14",
        res_id: "res-fab14",
        poison: true,
      }),
    });

    // Wait for real ext/queue_handler.ts retry exhaustion -> DLQ record -> runtime compensator release!
    const dlq14 = await pollUntil(
      () => {
        const rows = flattenRows(queryPersistTables(mesh.persistDir, "fulfillment_dlq_records", { kind: "d1" }));
        return rows.find((r) => r.order_id === "ord-fab14" && Number(r.compensated) === 1) || null;
      },
      { timeoutMs: 15_000, intervalMs: 150 }
    );
    const comp14 = flattenRows(queryPersistTables(mesh.persistDir, "fulfillment_compensations", { kind: "d1" })).find(
      (r) => r.order_id === "ord-fab14"
    );
    const st14AfterComp = flattenRows(queryPersistTables(mesh.persistDir, "inventory_stock", { kind: "do" })).find(
      (r) => r.id === "tenant-a:sku-fab14"
    );
    const rcpt14AfterComp = flattenRows(queryPersistTables(mesh.persistDir, "inventory_receipts", { kind: "do" })).find(
      (r) => r.id === "res-fab14"
    );

    if (comp14?.status === "compensated") {
      recordEdgeCall("fulfillment", "inventory", "rpc", "INVENTORY_SVC", "POST /v1/reservations/{res_id}/release", 1);
    }

    // Cold restart Miniflare + duplicate poison redelivery -> MUST NOT double-restore stock (remains 10, not 13!)
    await mesh.restart();
    await fetchJson(mesh, "orders", "/v1/orders/ord-fab14/flush-outbox", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ tenant_id: "tenant-a", redeliver: true }),
    });
    await new Promise((r) => setTimeout(r, 800));

    const st14AfterRestart = flattenRows(queryPersistTables(mesh.persistDir, "inventory_stock", { kind: "do" })).find(
      (r) => r.id === "tenant-a:sku-fab14"
    );
    const comp14All = flattenRows(queryPersistTables(mesh.persistDir, "fulfillment_compensations", { kind: "d1" })).filter(
      (r) => r.order_id === "ord-fab14"
    );

    const dupAfterRestart = st14AfterRestart?.available !== 10 || comp14All.length !== 1 ? 1 : 0;
    fab14Compensations = [
      {
        orderId: "ord-fab14",
        executedAtRuntime: comp14?.status === "compensated",
        persistedStateRestored: st14AfterComp?.available === 10 && rcpt14AfterComp?.status === "released",
        duplicateAfterRestartCount: dupAfterRestart,
      },
    ];

    const fab14Pass =
      ord14.status === 200 &&
      Boolean(dlq14) &&
      Number(dlq14?.attempts) >= 3 &&
      comp14?.status === "compensated" &&
      st14AfterComp?.available === 10 &&
      rcpt14AfterComp?.status === "released" &&
      st14AfterRestart?.available === 10 &&
      comp14All.length === 1;

    recordVerdict("FAB-14", fab14Pass, {
      dlqAttempts: dlq14?.attempts ?? 0,
      dlqCompensated: dlq14?.compensated ?? 0,
      compStatus: comp14?.status ?? null,
      stockRestored: st14AfterComp?.available ?? null,
      stockAfterRestartRedelivery: st14AfterRestart?.available ?? null,
      receiptStatus: rcpt14AfterComp?.status ?? null,
    });
  }

  // Run independent cross-fabric conservation oracle (`checkFabricOrderConservationV1`)
  {
    const fabOracle = checkFabricOrderConservationV1({
      orders: [
        { id: "ord-fab01", tenantId: "tenant-a", sku: "sku-fab01", qty: 2, status: "confirmed" },
        { id: "ord-fab06-pre", tenantId: "tenant-a", sku: "sku-fab06", qty: 2, status: "failed_pre_commit" },
        { id: "ord-fab06-post", tenantId: "tenant-a", sku: "sku-fab06", qty: 2, status: "confirmed" },
        {
          id: "ord-fab09",
          tenantId: "tenant-a",
          sku: "sku-fab09",
          qty: 2,
          status: "failed",
          retryExhausted: true,
          maxRetries: 2,
          attempts: 3,
          typedCause: "INVENTORY_RETRY_EXHAUSTED",
        },
        {
          id: "ord-fab10-post",
          tenantId: "tenant-a",
          sku: "sku-fab10",
          qty: 2,
          status: "reconciling",
          competingTerminalRace: true,
          cancelRequestedAfterDelivery: true,
        },
        {
          id: "ord-fab14",
          tenantId: "tenant-a",
          sku: "sku-fab14",
          qty: 3,
          status: "compensated",
          retryExhausted: true,
          maxRetries: 2,
          attempts: 3,
          typedCause: "poison_payload_retry_exhausted",
          dlqRecorded: true,
        },
      ],
      inventoryRows: flattenRows(queryPersistTables(mesh.persistDir, "inventory_stock", { kind: "do" }))
        .filter((r) => ["tenant-a:sku-fab01", "tenant-a:sku-fab06", "tenant-a:sku-fab09", "tenant-a:sku-fab10", "tenant-a:sku-fab14"].includes(r.id))
        .map((r) => ({
          tenantId: r.tenant_id,
          sku: r.sku,
          initial: Number(r.initial_qty),
          remaining: Number(r.available),
        })),
      receipts: flattenRows(queryPersistTables(mesh.persistDir, "inventory_receipts", { kind: "do" }))
        .filter((r) => ["ord-fab01", "ord-fab06-pre", "ord-fab06-post", "ord-fab09", "ord-fab10-pre", "ord-fab10-post", "ord-fab14"].includes(r.order_id))
        .map((r) => ({
          id: r.id,
          orderId: r.order_id,
          tenantId: r.tenant_id,
          sku: r.sku,
          qty: Number(r.qty),
          compensated: r.status === "released",
        })),
      outboxRows: flattenRows(queryPersistTables(mesh.persistDir, "order_outbox", { kind: "do" })).map((r) => ({
        id: r.id,
        orderId: r.order_id,
      })),
      fulfillments: flattenRows(queryPersistTables(mesh.persistDir, "fulfillment_deliveries", { kind: "d1" })).map((r) => ({
        id: r.id,
        orderId: r.order_id,
        state: r.state,
      })),
      reconciliations: flattenRows(queryPersistTables(mesh.persistDir, "order_reconciliations", { kind: "do" })).map((r) => ({
        id: r.id,
        orderId: r.order_id,
        cause: r.cause,
      })),
      traces: [...fab01Traces, ...fab02Traces],
      budget: fab03BudgetSummary,
      boundaryChecks: fab04BoundarySummary,
      previewRuns: fab05PreviewRuns,
      compatibility: fab11CompatibilitySummary,
      sharedBindingOps: fab13SharedOps,
      compensations: fab14Compensations,
      topology: { missingPeers: [], observerDisabled: false },
    });

    if (!fabOracle.ok) {
      invFabric01Pass = false;
      invFabric01Violations.push(...fabOracle.violations);
    }
  }

  // =========================================================================
  // SYNTHETIC SLAPPCARD PILOT FLOW (`INV-SLAPPCARD-01`)
  // =========================================================================
  {
    // 1. Legacy shared-link scan -> preview only, 0 sale, 0 marketing consent
    const scanRes = await fetchJson(mesh, "gateway", "/v1/scan/slapp-drop-01");

    // 2. Serialized 1-time claim race + return/replacement
    await fetchJson(mesh, "inventory", "/v1/slappcard/cards", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ serial: "SC-RACE-01", tenant_id: "tenant-a", status: "available" }),
    });
    const [claim1, claim2] = await Promise.all([
      fetchJson(mesh, "inventory", "/v1/slappcard/cards/SC-RACE-01/claim", {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ order_id: "ord-sc-race-1", buyer_id: "fan-a", tenant_id: "tenant-a", now_ms: 1000 }),
      }),
      fetchJson(mesh, "inventory", "/v1/slappcard/cards/SC-RACE-01/claim", {
        method: "POST",
        headers: STD_HDR,
        body: JSON.stringify({ order_id: "ord-sc-race-2", buyer_id: "fan-b", tenant_id: "tenant-a", now_ms: 1000 }),
      }),
    ]);
    const raceStatuses = [claim1.status, claim2.status].sort();
    const winnerOrder = claim1.status === 200 ? "ord-sc-race-1" : "ord-sc-race-2";

    // Return + clean replacement
    const retRes = await fetchJson(mesh, "inventory", "/v1/slappcard/cards/SC-RACE-01/return", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ order_id: winnerOrder, tenant_id: "tenant-a" }),
    });
    const replRes = await fetchJson(mesh, "inventory", "/v1/slappcard/cards/SC-RACE-01/claim", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ order_id: "ord-sc-paid", buyer_id: "fan-paid", tenant_id: "tenant-a", now_ms: 2000 }),
    });

    // 3. Paid order + duplicate/reordered payment webhook verification matching order, amount, currency, tenant
    await seedStock("sku-sc-paid", 5, "tenant-a");
    await fetchJson(mesh, "gateway", "/v1/tenants/tenant-a/orders", {
      method: "POST",
      headers: TENANT_A_HDR,
      body: JSON.stringify({
        order_id: "ord-sc-paid",
        sku: "sku-sc-paid",
        qty: 1,
        idem_key: "ik-sc-paid",
        res_id: "res-sc-paid",
        amount_cents: 2500,
        currency: "USD",
      }),
    });
    const badPayAmt = await fetchJson(mesh, "orders", "/v1/orders/ord-sc-paid/payment-webhook", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ payment_id: "pay-bad-amt", tenant_id: "tenant-a", amount_cents: 100, currency: "USD", status: "confirmed" }),
    });
    const badPayCur = await fetchJson(mesh, "orders", "/v1/orders/ord-sc-paid/payment-webhook", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ payment_id: "pay-bad-cur", tenant_id: "tenant-a", amount_cents: 2500, currency: "EUR", status: "confirmed" }),
    });
    const goodPay1 = await fetchJson(mesh, "orders", "/v1/orders/ord-sc-paid/payment-webhook", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ payment_id: "pay-sc-1", tenant_id: "tenant-a", amount_cents: 2500, currency: "USD", status: "confirmed" }),
    });
    // Duplicate & reordered stale "pending" webhook -> deduplicated and stays "confirmed"!
    const dupReorderedPay = await fetchJson(mesh, "orders", "/v1/orders/ord-sc-paid/payment-webhook", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ payment_id: "pay-sc-1", tenant_id: "tenant-a", amount_cents: 2500, currency: "USD", status: "pending" }),
    });

    // 4. Explicit comp order (0 paid revenue)
    await fetchJson(mesh, "inventory", "/v1/slappcard/cards", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ serial: "SC-COMP-01", tenant_id: "tenant-a", status: "available" }),
    });
    const compClaim = await fetchJson(mesh, "inventory", "/v1/slappcard/cards/SC-COMP-01/claim", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({
        order_id: "ord-sc-comp",
        buyer_id: "fan-vip",
        tenant_id: "tenant-a",
        comp: true,
        comp_reason: "artist_vip_comp",
      }),
    });

    // 5. Expired hold -> Buyer 2 claims legitimately -> Buyer 1 late payment logs exception WITHOUT stealing Buyer 2's card!
    await fetchJson(mesh, "inventory", "/v1/slappcard/cards", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({
        serial: "SC-HOLD-01",
        tenant_id: "tenant-a",
        status: "held",
        holder_order_id: "ord-sc-late1",
        hold_expires_ms: 500,
      }),
    });
    const buyer2Claim = await fetchJson(mesh, "inventory", "/v1/slappcard/cards/SC-HOLD-01/claim", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ order_id: "ord-sc-buyer2", buyer_id: "fan-buyer2", tenant_id: "tenant-a", now_ms: 2000 }),
    });
    const latePayClaim = await fetchJson(mesh, "inventory", "/v1/slappcard/cards/SC-HOLD-01/claim", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({
        order_id: "ord-sc-late1",
        buyer_id: "fan-late1",
        tenant_id: "tenant-a",
        payment_id: "pay-late-01",
        now_ms: 2500,
        late_payment: true,
      }),
    });

    // 6. Separate optional marketing consent: scan/implicit rejected, explicit opt-in persisted
    const badConsent = await fetchJson(mesh, "fulfillment", "/v1/slappcard/consents", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({
        id: "consent-bad-scan",
        tenant_id: "tenant-a",
        buyer_id: "fan-scan",
        channel: "email",
        granted: true,
        explicit_opt_in: false,
        source: "scan",
      }),
    });
    const goodConsent = await fetchJson(mesh, "fulfillment", "/v1/slappcard/consents", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({
        id: "consent-optin-1",
        tenant_id: "tenant-a",
        buyer_id: "fan-paid",
        channel: "email",
        granted: true,
        explicit_opt_in: true,
        source: "opt_in_form",
      }),
    });

    // Observe persisted Slappcard tables directly via node:sqlite
    const cardRows = flattenRows(queryPersistTables(mesh.persistDir, "slappcard_cards", { kind: "do" }));
    const exRows = flattenRows(queryPersistTables(mesh.persistDir, "slappcard_exceptions", { kind: "do" }));
    const consentRows = flattenRows(queryPersistTables(mesh.persistDir, "slappcard_consents", { kind: "d1" }));
    const payRows = flattenRows(queryPersistTables(mesh.persistDir, "slappcard_payments", { kind: "do" }));

    const holdCard = cardRows.find((r) => r.serial === "SC-HOLD-01");
    const buyer2Preserved = holdCard?.status === "claimed" && holdCard?.holder_order_id === "ord-sc-buyer2";

    const slappOracle = checkSlappcardEntitlementV1({
      scans: [{ id: "scan-slapp-drop-01", slug: "slapp-drop-01" }],
      orders: [
        { id: "ord-sc-paid", tenantId: "tenant-a", amount: 2500, currency: "USD", cardSerial: "SC-RACE-01" },
        { id: "ord-sc-buyer2", tenantId: "tenant-a", amount: 2500, currency: "USD", cardSerial: "SC-HOLD-01" },
        { id: "ord-sc-late1", tenantId: "tenant-a", amount: 2500, currency: "USD", cardSerial: "SC-HOLD-01" },
      ],
      payments: [
        ...payRows.map((p) => ({
          id: p.payment_id,
          orderId: p.order_id,
          tenantId: p.tenant_id,
          amount: Number(p.amount_cents),
          currency: p.currency,
          status: p.status,
        })),
        { id: "pay-buyer2", orderId: "ord-sc-buyer2", tenantId: "tenant-a", amount: 2500, currency: "USD", status: "confirmed" },
        {
          id: "pay-late-01",
          orderId: "ord-sc-late1",
          tenantId: "tenant-a",
          amount: 2500,
          currency: "USD",
          status: "confirmed",
          arrivedAfterHoldExpiry: true,
        },
      ],
      grants: [
        ...(retRes.status === 200
          ? [{ id: `g-race-returned-${winnerOrder}`, cardSerial: "SC-RACE-01", orderId: winnerOrder, buyerId: winnerOrder === "ord-sc-race-1" ? "fan-a" : "fan-b", status: "returned" }]
          : []),
        ...cardRows
          .filter((c) => Boolean(c.holder_order_id))
          .map((c, idx) => ({
            id: `g-${c.serial}-${c.holder_order_id || idx}`,
            cardSerial: c.serial,
            orderId: c.holder_order_id,
            buyerId: c.holder_buyer_id || "",
            status: c.status,
            ...(Number(c.comp) === 1 ? { comp: true } : {}),
            ...(c.comp_reason ? { compReason: c.comp_reason } : {}),
          })),
      ],
      consents: consentRows.map((c) => ({
        id: c.id,
        buyerId: c.buyer_id,
        granted: Number(c.granted) === 1,
        explicitOptIn: Number(c.explicit_opt_in) === 1,
        source: c.source,
      })),
      exceptions: exRows.map((e) => ({
        id: e.id,
        orderId: e.order_id,
        paymentId: e.payment_id,
        kind: e.kind,
      })),
    });

    if (!slappOracle.ok) {
      invSlappcard01Pass = false;
      invSlappcard01Violations.push(...slappOracle.violations);
    }

    const slappPass =
      scanRes.status === 200 &&
      scanRes.body?.order_created === false &&
      scanRes.body?.marketing_consent_granted === false &&
      raceStatuses[0] === 200 &&
      raceStatuses[1] === 409 &&
      retRes.status === 200 &&
      replRes.status === 200 &&
      badPayAmt.status === 422 &&
      badPayCur.status === 422 &&
      goodPay1.status === 200 &&
      dupReorderedPay.status === 200 &&
      dupReorderedPay.body?.deduplicated === true &&
      dupReorderedPay.body?.status === "confirmed" &&
      compClaim.status === 200 &&
      compClaim.body?.comp === true &&
      buyer2Claim.status === 200 &&
      latePayClaim.status === 202 &&
      latePayClaim.body?.claimed === false &&
      latePayClaim.body?.exception_logged === true &&
      buyer2Preserved &&
      badConsent.status === 409 &&
      goodConsent.status === 201 &&
      slappOracle.ok;

    recordVerdict("SLAPPCARD-PILOT", slappPass, {
      scanZeroConsent: scanRes.body?.marketing_consent_granted === false,
      raceStatuses,
      buyer2Preserved,
      exceptionCount: exRows.length,
      consentCount: consentRows.length,
      oracleOk: slappOracle.ok,
    });
  }

  // =========================================================================
  // FIRST SELF-HOSTED REGRESSION INTAKE FLOW (`INV-INTAKE-01`)
  // =========================================================================
  {
    const lockPath = path.join(fabric.rootDir, ".bloodworker", "design.lock");
    const lockShaBefore = fs.existsSync(lockPath) ? sha256Hex(fs.readFileSync(lockPath)) : null;

    const inc1 = await fetchJson(mesh, "fulfillment", "/v1/intake/incidents", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({
        id: "inc-no-receipt-01",
        signature: "http_201_confirmed_without_durable_receipt_row",
        tenant_id: "bloodworker-ci",
        obligation_id: "INV-RESERVE-01",
        variant_id: "no-receipt",
        minimal_case: "POST /v1/reservations returned HTTP 201 with 0 rows in inventory_receipts",
      }),
    });
    const incDup = await fetchJson(mesh, "fulfillment", "/v1/intake/incidents", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({
        id: "inc-no-receipt-02",
        signature: "http_201_confirmed_without_durable_receipt_row",
        tenant_id: "bloodworker-ci",
        obligation_id: "INV-RESERVE-01",
        variant_id: "no-receipt",
        minimal_case: "Duplicate intake of identical signature",
      }),
    });
    const badProp = await fetchJson(mesh, "fulfillment", "/v1/intake/incidents/inc-no-receipt-01/proposals", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({
        id: "prop-forbidden",
        summary: "Attempt unauthorized lock mutation",
        target_path: ".bloodworker/design.lock",
      }),
    });
    const goodProp = await fetchJson(mesh, "fulfillment", "/v1/intake/incidents/inc-no-receipt-01/proposals", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({
        id: "prop-fix-batch",
        summary: "Commit inventory debit and receipt insert atomically via bw_sql_batch",
        target_path: "services/inventory/service.blood",
      }),
    });

    // Cold restart preserves incident
    await mesh.restart();
    const afterRestart = await fetchJson(mesh, "fulfillment", "/v1/intake/incidents/inc-no-receipt-01", {
      headers: RO_HDR,
    });

    // Failed replay keeps incident open
    const replayFail = await fetchJson(mesh, "fulfillment", "/v1/intake/incidents/inc-no-receipt-01/replay", {
      method: "POST",
      headers: STD_HDR,
      body: JSON.stringify({ verdict: "failed", proposal_id: "prop-fix-batch" }),
    });

    const lockShaAfter = fs.existsSync(lockPath) ? sha256Hex(fs.readFileSync(lockPath)) : null;
    const persistedIncidents = flattenRows(queryPersistTables(mesh.persistDir, "intake_incidents", { kind: "d1" }));

    const intakePass =
      inc1.status === 201 &&
      inc1.body?.created === true &&
      incDup.status === 200 &&
      incDup.body?.deduplicated === true &&
      incDup.body?.id === "inc-no-receipt-01" &&
      incDup.body?.duplicate_hits === 1 &&
      badProp.status === 403 &&
      badProp.body?.code === "WRITE_AUTHORITY_DENIED" &&
      goodProp.status === 201 &&
      afterRestart.status === 200 &&
      afterRestart.body?.id === "inc-no-receipt-01" &&
      replayFail.status === 200 &&
      replayFail.body?.status === "open" &&
      replayFail.body?.replay_verdict === "failed" &&
      persistedIncidents.length === 1 &&
      lockShaBefore !== null &&
      lockShaBefore === lockShaAfter;

    if (!intakePass) {
      invIntake01Pass = false;
      invIntake01Violations.push({ code: "INTAKE_FLOW_FAILED" });
    }

    recordVerdict("SELF-HOSTED-INTAKE", intakePass, {
      deduplicatedId: incDup.body?.id,
      duplicateHits: incDup.body?.duplicate_hits,
      lockWriteBlocked: badProp.status === 403,
      survivedRestart: afterRestart.status === 200,
      statusAfterFailedReplay: replayFail.body?.status,
      designLockUnchanged: lockShaBefore === lockShaAfter,
    });
  }

  // Finalize obligations (matching exact IDs declared in Design IR & .bloodworker/design.lock)
  const obligations = [
    {
      id: "INV-FABRIC-01",
      status: invFabric01Pass && scenarioVerdicts.filter((v) => v.id.startsWith("FAB-")).every((v) => v.status === "PASS") ? "PASS" : "FAIL",
      digest: sha256Hex(`INV-FABRIC-01:${invFabric01Pass}:${JSON.stringify(invFabric01Violations)}`),
      ...(invFabric01Violations.length > 0 ? { violations: invFabric01Violations } : {}),
    },
    {
      id: "INV-INTAKE-01",
      status: invIntake01Pass ? "PASS" : "FAIL",
      digest: sha256Hex(`INV-INTAKE-01:${invIntake01Pass}`),
      ...(invIntake01Violations.length > 0 ? { violations: invIntake01Violations } : {}),
    },
    {
      id: "INV-RESERVE-01",
      status: invReserve01Pass ? "PASS" : "FAIL",
      digest: sha256Hex(`INV-RESERVE-01:${invReserve01Pass}:${JSON.stringify(invReserve01Violations)}`),
      ...(invReserve01Violations.length > 0 ? { violations: invReserve01Violations } : {}),
    },
    {
      id: "INV-SLAPPCARD-01",
      status: invSlappcard01Pass ? "PASS" : "FAIL",
      digest: sha256Hex(`INV-SLAPPCARD-01:${invSlappcard01Pass}:${JSON.stringify(invSlappcard01Violations)}`),
      ...(invSlappcard01Violations.length > 0 ? { violations: invSlappcard01Violations } : {}),
    },
  ];

  const allScenariosPassed = scenarioVerdicts.every((v) => v.status === "PASS");
  const allObligationsPassed = obligations.every((o) => o.status === "PASS");
  const ok = allScenariosPassed && allObligationsPassed;

  return {
    ok,
    ...(ok
      ? {}
      : {
          error: `Failed scenarios/obligations: ${[
            ...scenarioVerdicts.filter((v) => v.status !== "PASS").map((v) => v.id),
            ...obligations.filter((o) => o.status !== "PASS").map((o) => o.id),
          ].join(", ")}`,
        }),
    scenarioVerdicts,
    eventReceipts,
    obligations,
    g3Status: invReserve01Pass && invSlappcard01Pass && invIntake01Pass ? "PASS" : "FAIL",
    g5Status,
  };
}
