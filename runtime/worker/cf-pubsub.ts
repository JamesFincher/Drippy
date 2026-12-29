import { DurableObject } from "cloudflare:workers";
import { authenticateRequest, negotiateRealtimeSubprotocol, sha256Hex, type AuthEnv, type AuthPrincipal } from "./auth";
import { hasUnsafePath, isDryRunMonotonic } from "./http";

export interface PubSubEnv extends AuthEnv {
  DRIPPY_ROOM: DurableObjectNamespace<DrippyRoomDO>;
}

type RoomEventRow = {
  seq: number;
  event_id: string;
  topic: string;
  sender: string;
  payload_json: string;
  created_at_ms: number;
};

export type RoomJsonBody = Record<string, string | number | boolean | null | object>;

interface WsAttachment {
  principal: string;
  scope: string;
  roomId: string;
  topic: string;
  connectedAt: number;
}

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Drippy-Dry-Run, Last-Event-ID, Idempotency-Key",
};

const ROOM_RE = /^[a-zA-Z0-9_:-]{1,64}$/;
const MAX_ROOM_EVENTS = 2000;

function jsonResp(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: {
      ...CORS_HEADERS,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "X-Drippy-Engine": "blood-wasm-0.0.25",
      ...extra,
    },
  });
}

function isTruthy(raw: string | null): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "true" || v === "1" || v === "yes";
}

function isDryRun(request: Request, query: string): boolean {
  return isDryRunMonotonic(query, request.headers.get("X-Drippy-Dry-Run"));
}

function authorizeRoom(
  auth: AuthPrincipal,
  roomId: string
): { status: number; code: string; error: string } | null {
  if (!auth.authenticated) {
    return { status: 401, code: "UNAUTHENTICATED", error: "Bearer authentication required for cf.PubSub rooms" };
  }
  if (auth.scope === "admin") return null;
  if (Array.isArray(auth.shards) && (auth.shards.includes("*") || auth.shards.includes(roomId))) {
    return null;
  }
  if (roomId === auth.principal || roomId.startsWith(`${auth.principal}:`)) {
    return null;
  }
  return {
    status: 403,
    code: "ROOM_ACCESS_DENIED",
    error: `Principal '${auth.principal}' is not authorized to access room '${roomId}'`,
  };
}

/**
 * Drippy v0.5.0 `cf.PubSub` WebSocket Hibernation Durable Object.
 * Uses Cloudflare WebSocket Hibernation (`ctx.acceptWebSocket`, `serializeAttachment`,
 * `webSocketMessage`, `webSocketClose`, `ctx.getWebSockets`) + SQLite `Last-Event-ID`
 * resumable event ring for gap-free SSE and WebSocket catch-up.
 */
export class DrippyRoomDO extends DurableObject {
  private schemaReady = false;

  constructor(ctx: DurableObjectState, env: PubSubEnv) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => {
      this.ensureSchema();
    });
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        sender TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_room_events_topic ON room_events(topic, seq);
      CREATE TABLE IF NOT EXISTS room_idempotency (
        scope_key TEXT PRIMARY KEY,
        request_hash TEXT NOT NULL,
        body_json TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL
      );
    `);
    this.schemaReady = true;
  }

  private appendEventSync(topic: string, sender: string, payloadJson: string): RoomEventRow {
    const now = Date.now();
    const eventId = `evt_${now}_${crypto.randomUUID().slice(0, 8)}`;
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "INSERT INTO room_events(event_id, topic, sender, payload_json, created_at_ms) VALUES (?, ?, ?, ?, ?)",
        eventId,
        topic,
        sender,
        payloadJson,
        now
      );
      const row = this.ctx.storage.sql
        .exec<RoomEventRow>(
          "SELECT seq, event_id, topic, sender, payload_json, created_at_ms FROM room_events ORDER BY seq DESC LIMIT 1"
        )
        .one();
      // Bounded ring retention
      const cnt = this.ctx.storage.sql
        .exec<{ c: number }>("SELECT COUNT(*) AS c FROM room_events")
        .one().c;
      if (cnt > MAX_ROOM_EVENTS) {
        this.ctx.storage.sql.exec(
          "DELETE FROM room_events WHERE seq IN (SELECT seq FROM room_events ORDER BY seq ASC LIMIT ?)",
          cnt - MAX_ROOM_EVENTS
        );
      }
      return row;
    });
  }

  private getEventsAfter(afterSeq: number, topicFilter?: string, limit = 200): RoomEventRow[] {
    const safeLimit = Math.min(500, Math.max(1, limit));
    if (topicFilter) {
      return this.ctx.storage.sql
        .exec<RoomEventRow>(
          "SELECT seq, event_id, topic, sender, payload_json, created_at_ms FROM room_events WHERE seq > ? AND topic = ? ORDER BY seq ASC LIMIT ?",
          afterSeq,
          topicFilter,
          safeLimit
        )
        .toArray();
    }
    return this.ctx.storage.sql
      .exec<RoomEventRow>(
        "SELECT seq, event_id, topic, sender, payload_json, created_at_ms FROM room_events WHERE seq > ? ORDER BY seq ASC LIMIT ?",
        afterSeq,
        safeLimit
      )
      .toArray();
  }

  private broadcast(row: RoomEventRow): number {
    let payload: unknown = row.payload_json;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      payload = row.payload_json;
    }
    const frame = JSON.stringify({
      type: "event",
      seq: row.seq,
      event_id: row.event_id,
      topic: row.topic,
      sender: row.sender,
      payload,
      created_at_ms: row.created_at_ms,
    });

    const sockets = this.ctx.getWebSockets();
    let delivered = 0;
    for (const ws of sockets) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (att && att.topic !== "*" && att.topic !== row.topic) continue;
      try {
        ws.send(frame);
        delivered++;
      } catch {
        try {
          ws.close(1011, "Broadcast send failed");
        } catch {
          // ignore already-closed sockets
        }
      }
    }
    return delivered;
  }

  async publish(opts: {
    topic: string;
    sender: string;
    payload: unknown;
    dryRun?: boolean;
    idempotencyKey?: string;
    requestHash?: string;
  }): Promise<{ status: number; idempotencyStatus?: "none" | "stored" | "replayed" | "conflict"; body: RoomJsonBody }> {
    this.ensureSchema();
    const topic = opts.topic.trim() || "default";
    const payloadJson = JSON.stringify(opts.payload ?? {});
    if (opts.dryRun) {
      return {
        status: 200,
        idempotencyStatus: "none",
        body: { dry_run: true, would_publish: true, topic, sender: opts.sender, payload: opts.payload ?? {} },
      };
    }
    const idemKey = opts.idempotencyKey?.trim() || "";
    const reqHash = opts.requestHash || "";
    if (idemKey && reqHash) {
      const scopeKey = `${opts.sender}\n${idemKey}`;
      const now = Date.now();
      const existing = this.ctx.storage.sql
        .exec<{ request_hash: string; body_json: string; expires_at_ms: number }>(
          "SELECT request_hash, body_json, expires_at_ms FROM room_idempotency WHERE scope_key = ?",
          scopeKey
        )
        .toArray()[0];
      if (existing && Number(existing.expires_at_ms) > now) {
        if (existing.request_hash !== reqHash) {
          return {
            status: 409,
            idempotencyStatus: "conflict",
            body: {
              error: "Idempotency-Key reused with different room publish payload",
              code: "IDEMPOTENCY_KEY_CONFLICT",
            },
          };
        }
        return {
          status: 202,
          idempotencyStatus: "replayed",
          body: JSON.parse(existing.body_json) as RoomJsonBody,
        };
      }
    }
    const row = this.appendEventSync(topic, opts.sender, payloadJson);
    const deliveredSockets = this.broadcast(row);
    const outBody: RoomJsonBody = {
      ok: true,
      seq: row.seq,
      event_id: row.event_id,
      topic: row.topic,
      sender: row.sender,
      delivered_sockets: deliveredSockets,
      created_at_ms: row.created_at_ms,
    };
    if (idemKey && reqHash) {
      const scopeKey = `${opts.sender}\n${idemKey}`;
      const now = Date.now();
      this.ctx.storage.sql.exec("DELETE FROM room_idempotency WHERE expires_at_ms <= ?", now);
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO room_idempotency(scope_key, request_hash, body_json, expires_at_ms) VALUES (?, ?, ?, ?)",
        scopeKey,
        reqHash,
        JSON.stringify(outBody),
        now + 24 * 60 * 60 * 1000
      );
      return { status: 202, idempotencyStatus: "stored", body: outBody };
    }
    return {
      status: 202,
      idempotencyStatus: "none",
      body: outBody,
    };
  }

  async readSse(afterSeq: number, topicFilter?: string): Promise<string> {
    this.ensureSchema();
    const events = this.getEventsAfter(afterSeq, topicFilter, 200);
    const chunks: string[] = [];
    for (const ev of events) {
      let payload: unknown = ev.payload_json;
      try {
        payload = JSON.parse(ev.payload_json);
      } catch {
        payload = ev.payload_json;
      }
      chunks.push(
        `id: ${ev.seq}\nevent: message\ndata: ${JSON.stringify({
          seq: ev.seq,
          event_id: ev.event_id,
          topic: ev.topic,
          sender: ev.sender,
          payload,
          created_at_ms: ev.created_at_ms,
        })}\n\n`
      );
    }
    if (chunks.length === 0) {
      return `id: ${afterSeq}\nevent: synced\ndata: ${JSON.stringify({ last_seq: afterSeq, events: 0 })}\n\n`;
    }
    return chunks.join("");
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return jsonResp(426, { error: "Expected Upgrade: websocket", code: "UPGRADE_REQUIRED" });
    }
    const url = new URL(request.url);
    const principal = url.searchParams.get("principal") || "unknown";
    const scope = url.searchParams.get("scope") || "read_only";
    const roomId = url.searchParams.get("room_id") || "default";
    const topic = url.searchParams.get("topic") || "*";
    const lastEventRaw = url.searchParams.get("last_event_id") || request.headers.get("Last-Event-ID") || "0";
    const lastEventId = Math.max(0, Number.parseInt(lastEventRaw, 10) || 0);

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const tag = topic === "*" ? "all" : `topic:${topic}`;
    this.ctx.acceptWebSocket(server, [tag]);
    server.serializeAttachment({
      principal,
      scope,
      roomId,
      topic,
      connectedAt: Date.now(),
    } satisfies WsAttachment);

    // Gap-free replay of missed events on connect/reconnect
    const missed = this.getEventsAfter(lastEventId, topic === "*" ? undefined : topic, 200);
    server.send(
      JSON.stringify({
        type: "welcome",
        room_id: roomId,
        resumed_from: lastEventId,
        replay_count: missed.length,
        hibernation: true,
      })
    );
    for (const ev of missed) {
      let payload: unknown = ev.payload_json;
      try {
        payload = JSON.parse(ev.payload_json);
      } catch {
        payload = ev.payload_json;
      }
      server.send(
        JSON.stringify({
          type: "event",
          seq: ev.seq,
          event_id: ev.event_id,
          topic: ev.topic,
          sender: ev.sender,
          payload,
          created_at_ms: ev.created_at_ms,
        })
      );
    }

    const negotiatedProto = negotiateRealtimeSubprotocol(request);
    const upgradeHeaders = negotiatedProto ? { "Sec-WebSocket-Protocol": negotiatedProto } : undefined;
    return new Response(null, { status: 101, webSocket: client, ...(upgradeHeaders ? { headers: upgradeHeaders } : {}) });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.ensureSchema();
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att) {
      ws.send(JSON.stringify({ type: "error", code: "MISSING_ATTACHMENT" }));
      return;
    }
    if (att.scope === "read_only") {
      ws.send(JSON.stringify({ type: "error", code: "SCOPE_READ_ONLY", error: "ReadOnly scope cannot publish" }));
      return;
    }
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    let parsed: { topic?: string; payload?: unknown; text?: string } = {};
    try {
      const v = JSON.parse(raw);
      if (v && typeof v === "object" && !Array.isArray(v)) {
        parsed = v as typeof parsed;
      } else {
        parsed = { text: raw };
      }
    } catch {
      parsed = { text: raw };
    }
    const topic = typeof parsed.topic === "string" && parsed.topic.trim() ? parsed.topic.trim() : "default";
    const row = this.appendEventSync(
      topic,
      att.principal,
      JSON.stringify(parsed.payload !== undefined ? parsed.payload : { text: parsed.text ?? "" })
    );
    this.broadcast(row);
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code, reason);
    } catch {
      // ignore
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    try {
      ws.close(1011, "WebSocket error");
    } catch {
      // ignore
    }
  }
}

/**
 * Edge HTTP router for Drippy v0.5.0 `cf.PubSub` (`/v1/rooms/{room_id}/...`).
 */
export async function handleRoomRoute(
  request: Request,
  env: PubSubEnv,
  pathname: string,
  query: string,
  opts?: { corsOrigin?: string }
): Promise<Response | null> {
  const resp = await handleRoomRouteInner(request, env, pathname, query, opts);
  if (resp && resp.status !== 101 && opts?.corsOrigin) {
    const h = new Headers(resp.headers);
    h.set("Access-Control-Allow-Origin", opts.corsOrigin);
    return new Response(resp.body, { status: resp.status, headers: h });
  }
  return resp;
}

async function handleRoomRouteInner(
  request: Request,
  env: PubSubEnv,
  pathname: string,
  query: string,
  opts?: { corsOrigin?: string }
): Promise<Response | null> {
  if (!pathname.startsWith("/v1/rooms/")) return null;
  if (hasUnsafePath(pathname)) {
    return jsonResp(400, { error: "Unsafe path rejected", code: "INVALID_PATH" });
  }
  if (!env.DRIPPY_ROOM) {
    return jsonResp(503, { error: "DRIPPY_ROOM binding unavailable", code: "PUBSUB_UNAVAILABLE" });
  }

  const parts = pathname.slice("/v1/rooms/".length).split("/");
  if (parts.length !== 2) {
    return jsonResp(404, { error: "Invalid room route", code: "ROUTE_NOT_FOUND" });
  }
  const roomId = parts[0];
  const action = parts[1];
  if (!ROOM_RE.test(roomId)) {
    return jsonResp(400, { error: "Invalid room_id", code: "INVALID_ROOM_ID" });
  }

  const auth = await authenticateRequest(request, env);
  const denied = authorizeRoom(auth, roomId);
  if (denied) return jsonResp(denied.status, denied);

  const method = request.method;
  const stub = env.DRIPPY_ROOM.get(env.DRIPPY_ROOM.idFromName(`room:${roomId}`));

  if (action === "ws" && method === "GET") {
    const p = new URLSearchParams(query);
    const lastEvent = p.get("last_event_id") || request.headers.get("Last-Event-ID") || "0";
    const topic = p.get("topic") || "*";
    const doUrl = new URL("https://drippy-room.internal/ws");
    doUrl.searchParams.set("principal", auth.principal);
    doUrl.searchParams.set("scope", auth.scope);
    doUrl.searchParams.set("room_id", roomId);
    doUrl.searchParams.set("topic", topic);
    doUrl.searchParams.set("last_event_id", lastEvent);
    return stub.fetch(new Request(doUrl.toString(), { headers: request.headers }));
  }

  if (action === "stream" && method === "GET") {
    const p = new URLSearchParams(query);
    const lastRaw = request.headers.get("Last-Event-ID") || p.get("last_event_id") || "0";
    const afterSeq = Math.max(0, Number.parseInt(lastRaw, 10) || 0);
    const topic = p.get("topic") || undefined;
    const sse = await stub.readSse(afterSeq, topic);
    return new Response(sse, {
      status: 200,
      headers: {
        ...CORS_HEADERS,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Drippy-Room": roomId,
      },
    });
  }

  if (action === "messages" && method === "POST") {
    const dryRun = isDryRun(request, query);
    if (!dryRun && auth.scope === "read_only") {
      return jsonResp(403, { error: "ReadOnly scope cannot publish room messages", code: "SCOPE_READ_ONLY" });
    }
    const idemKey = request.headers.get("Idempotency-Key")?.trim() || "";
    if (idemKey && !/^[a-zA-Z0-9._:-]{1,128}$/.test(idemKey)) {
      return jsonResp(400, { error: "Invalid Idempotency-Key", code: "INVALID_IDEMPOTENCY_KEY" });
    }
    let rawBody = "";
    let body: { topic?: string; payload?: unknown; text?: string; sender?: string };
    try {
      rawBody = await request.text();
      const v = JSON.parse(rawBody);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not object");
      body = v as { topic?: string; payload?: unknown; text?: string; sender?: string };
    } catch {
      return jsonResp(422, {
        error: "Expected valid JSON object body",
        code: "JSON_DECODE_ERROR",
        repair_patch: JSON.stringify({ topic: "default", text: "hello" }),
      });
    }
    const hasPayload = body.payload !== undefined;
    const hasText = typeof body.text === "string" && body.text.trim().length > 0;
    if (!hasPayload && !hasText) {
      return jsonResp(422, {
        error: "Room publish requires 'payload' or non-empty 'text'",
        code: "VALIDATION_ERROR",
        issues: [{ field: "text", code: "required", message: "Provide 'payload' or non-empty 'text'" }],
        repair_patch: JSON.stringify({ sender: "agent_1", text: "hello" }),
      });
    }
    const payload = hasPayload ? body.payload : { text: body.text ?? "", ...(body.sender ? { sender: body.sender } : {}) };
    const requestHash = idemKey && !dryRun ? await sha256Hex(rawBody) : "";
    const r = await stub.publish({
      topic: typeof body.topic === "string" ? body.topic : "default",
      sender: auth.principal,
      payload,
      dryRun,
      idempotencyKey: idemKey,
      requestHash,
    });
    const extraHdrs: Record<string, string> = { "X-Drippy-Room": roomId };
    if (r.idempotencyStatus && r.idempotencyStatus !== "none") {
      extraHdrs["X-Drippy-Idempotency"] = r.idempotencyStatus;
      if (r.idempotencyStatus === "replayed") extraHdrs["X-Drippy-Idempotency-Replayed"] = "true";
    }
    return jsonResp(r.status, r.body, extraHdrs);
  }

  return jsonResp(405, { error: "Method not allowed", code: "METHOD_NOT_ALLOWED" });
}
