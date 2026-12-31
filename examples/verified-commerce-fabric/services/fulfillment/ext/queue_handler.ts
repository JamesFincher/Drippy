import {
  generateRpcSpanId,
  issueAttenuatedRpcToken,
  type RpcActionResult,
  type RpcArgs,
} from "../runtime/fabric-rpc";

interface D1Prepared {
  bind(...values: Array<string | number | null>): D1Prepared;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  run(): Promise<{ meta?: { changes?: number } }>;
}

interface D1Db {
  prepare(sql: string): D1Prepared;
  exec?(sql: string): Promise<unknown>;
}

interface InventoryRpcPeer {
  invokeCapability(token: string, action: string, args: RpcArgs): Promise<RpcActionResult>;
}

interface FulfillmentQueueEnv {
  FULFILLMENT_DB?: D1Db;
  INVENTORY_SVC?: InventoryRpcPeer;
  BLOODWORKER_RPC_SECRET?: string;
  BLOODWORKER_FABRIC_RPC_SECRET?: string;
}

interface OrderReservedEvent {
  event_id?: string;
  order_id?: string;
  tenant_id?: string;
  sku?: string;
  qty?: number;
  res_id?: string;
  poison?: boolean;
  force_fail?: boolean;
  trace_id?: string;
  operation_id?: string;
}

async function ensureQueueTables(db: D1Db): Promise<void> {
  const ddls = [
    "CREATE TABLE IF NOT EXISTS fulfillment_deliveries (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, order_id TEXT NOT NULL, tenant_id TEXT NOT NULL, sku TEXT NOT NULL, qty INTEGER NOT NULL, res_id TEXT NOT NULL, state TEXT NOT NULL, redelivery_count INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS fulfillment_dlq_records (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, order_id TEXT NOT NULL, tenant_id TEXT NOT NULL, res_id TEXT NOT NULL, attempts INTEGER NOT NULL, reason TEXT NOT NULL, compensated INTEGER NOT NULL)",
    "CREATE TABLE IF NOT EXISTS fulfillment_compensations (id TEXT PRIMARY KEY, order_id TEXT NOT NULL, tenant_id TEXT NOT NULL, res_id TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL)",
  ];
  for (const sql of ddls) {
    await db.prepare(sql).run();
  }
}

async function invokeInventoryReleaseCompensator(
  env: FulfillmentQueueEnv,
  orderId: string,
  tenantId: string,
  resId: string,
  traceId: string,
  operationId: string
): Promise<boolean> {
  const secret = env.BLOODWORKER_RPC_SECRET || env.BLOODWORKER_FABRIC_RPC_SECRET || "";
  if (!secret || !env.INVENTORY_SVC || !resId) {
    return false;
  }
  const action = `/v1/reservations/${resId}/release`;
  const token = await issueAttenuatedRpcToken(secret, {
    v: 1,
    tenant_id: tenantId,
    principal: "svc:fulfillment-queue",
    scopes: ["standard", "write"],
    remaining_budget: 20,
    hop_count: 1,
    max_hops: 4,
    trace_id: traceId || `tr_comp_${orderId}`,
    operation_id: operationId || `op_comp_${orderId}`,
    span_id: generateRpcSpanId(),
    parent_span_id: null,
    mode: "execute",
    method: "POST",
    verified_profile: true,
    caller_service: "fulfillment",
    target_service: "inventory",
    exp_ms: Date.now() + 30_000,
  });
  const res = await env.INVENTORY_SVC.invokeCapability(token, action, {
    tenant_id: tenantId,
    reason: "queue_retry_exhausted_dlq_compensation",
  });
  return res.ok === true;
}

export async function handleQueueBatch(
  batch: MessageBatch<unknown>,
  env: Record<string, unknown>,
  _ctx: ExecutionContext
): Promise<void> {
  const qEnv = env as unknown as FulfillmentQueueEnv;
  const db = qEnv.FULFILLMENT_DB;
  if (!db) {
    throw new Error("FULFILLMENT_DB binding missing in fulfillment queue consumer");
  }
  await ensureQueueTables(db);

  for (const msg of batch.messages) {
    const raw = typeof msg.body === "string" ? (JSON.parse(msg.body) as OrderReservedEvent) : ((msg.body || {}) as OrderReservedEvent);
    const orderId = String(raw.order_id || "").trim();
    const eventId = String(raw.event_id || msg.id || `evt_${orderId}`).trim();
    const tenantId = String(raw.tenant_id || "default").trim();
    const sku = String(raw.sku || "").trim();
    const qty = Number.isInteger(raw.qty) ? Number(raw.qty) : 1;
    const resId = String(raw.res_id || "").trim();
    const isPoison = raw.poison === true || raw.force_fail === true;

    if (!orderId) {
      msg.ack();
      continue;
    }

    if (isPoison) {
      const dlqId = `dlq_${orderId}`;
      const existingDlq = await db
        .prepare("SELECT id, attempts, compensated FROM fulfillment_dlq_records WHERE id = ? LIMIT 1")
        .bind(dlqId)
        .all<{ id: string; attempts: number; compensated: number }>();
      const priorAttempts = existingDlq.results?.[0]?.attempts ?? 0;
      const alreadyCompensated = (existingDlq.results?.[0]?.compensated ?? 0) === 1;
      const nextAttempts = Math.max(priorAttempts + 1, typeof msg.attempts === "number" ? msg.attempts : priorAttempts + 1);

      await db
        .prepare(
          "INSERT OR REPLACE INTO fulfillment_dlq_records (id, event_id, order_id, tenant_id, res_id, attempts, reason, compensated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .bind(
          dlqId,
          eventId,
          orderId,
          tenantId,
          resId,
          nextAttempts,
          "poison_payload_retry_exhausted",
          alreadyCompensated ? 1 : 0
        )
        .run();

      // Exercise bounded retries (max_retries=2 => 3 total attempts: initial + 2 retries)
      if (!alreadyCompensated && nextAttempts < 3) {
        msg.retry({ delaySeconds: 0 });
        continue;
      }

      // Terminal exhaustion reached: run deduplicated runtime compensator against INVENTORY_SVC
      if (!alreadyCompensated) {
        const compId = `comp_${orderId}`;
        const existingComp = await db
          .prepare("SELECT id FROM fulfillment_compensations WHERE id = ? LIMIT 1")
          .bind(compId)
          .all<{ id: string }>();
        if (!existingComp.results || existingComp.results.length === 0) {
          const compensatedOk = await invokeInventoryReleaseCompensator(
            qEnv,
            orderId,
            tenantId,
            resId,
            String(raw.trace_id || ""),
            String(raw.operation_id || "")
          );
          await db
            .prepare(
              "INSERT INTO fulfillment_compensations (id, order_id, tenant_id, res_id, status, attempts) VALUES (?, ?, ?, ?, ?, 1)"
            )
            .bind(compId, orderId, tenantId, resId, compensatedOk ? "compensated" : "failed")
            .run();
          if (compensatedOk) {
            await db
              .prepare("UPDATE fulfillment_dlq_records SET compensated = 1 WHERE id = ?")
              .bind(dlqId)
              .run();
          }
        }
      }

      msg.ack();
      continue;
    }

    // Normal order.reserved event: deduplicate strictly by order_id so redeliveries never duplicate fulfillment
    const existing = await db
      .prepare("SELECT id, state FROM fulfillment_deliveries WHERE order_id = ? LIMIT 1")
      .bind(orderId)
      .all<{ id: string; state: string }>();

    if (existing.results && existing.results.length > 0) {
      await db
        .prepare("UPDATE fulfillment_deliveries SET redelivery_count = redelivery_count + 1 WHERE order_id = ?")
        .bind(orderId)
        .run();
      msg.ack();
      continue;
    }

    const delId = `del_${orderId}`;
    await db
      .prepare(
        "INSERT INTO fulfillment_deliveries (id, event_id, order_id, tenant_id, sku, qty, res_id, state, redelivery_count) VALUES (?, ?, ?, ?, ?, ?, ?, 'delivered', 0)"
      )
      .bind(delId, eventId, orderId, tenantId, sku, qty, resId)
      .run();
    msg.ack();
  }
}
