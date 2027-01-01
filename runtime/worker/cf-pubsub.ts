import { DurableObject } from "cloudflare:workers";
import { authenticateRequest, authorizeShardAccess, negotiateRealtimeSubprotocol, sha256Hex, type AuthEnv, type AuthPrincipal } from "./auth";
import { PROTOCOL, assertExhaustive, type PubSubPolicyDecision } from "./blood-abi.generated";
import { hasUnsafePath, isDryRunMonotonic, isSimulateRequest } from "./http";
import { getActivePrintedPolicyKernel } from "./wasm-bridge-core";

export interface PubSubEnv extends AuthEnv { BW_ROOM: DurableObjectNamespace<BwRoomDO>; }
type RoomEventRow = { seq: number; event_id: string; topic: string; sender: string; payload_json: string; created_at_ms: number };
export type RoomJsonValue = string | number | boolean | null | object;
export type RoomJsonBody = Record<string, RoomJsonValue>;
interface WsAttachment { principal: string; scope: string; roomId: string; topic: string; connectedAt: number; }
interface SseSubscriber {
  writer: WritableStreamDefaultWriter<Uint8Array>;
  topic: string;
  closed: boolean;
  keepaliveTimer: ReturnType<typeof setInterval> | null;
  close: () => void;
}
export interface PubSubFabricPolicyKernel { callFabricPolicyRaw(frame: Uint8Array, initialCap?: number): Uint8Array | null; }

let registeredPubSubPolicyKernel: PubSubFabricPolicyKernel | null = null;
export function registerPubSubPolicyKernel(kernel: PubSubFabricPolicyKernel | null): void { registeredPubSubPolicyKernel = kernel; }
function resolvePubSubPolicyKernel(): PubSubFabricPolicyKernel | null { return registeredPubSubPolicyKernel ?? getActivePrintedPolicyKernel(); }

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-BloodWorker-Dry-Run, X-BloodWorker-Simulate, Last-Event-ID, Idempotency-Key",
};
const ROOM_RE = /^[a-zA-Z0-9_:-]{1,64}$/;
const IDEMP_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const MAX_ROOM_EVENTS = 2000;
const MAX_ROOM_IDEMP_ROWS = 4096;
const MAX_SSE_SUBSCRIBERS = 256;
const SSE_KEEPALIVE_MS = 25_000;
const sseEncoder = new TextEncoder();

function decodePathSegmentSafe(rawSeg: string): string | null {
  if (!rawSeg || CONTROL_CHAR_RE.test(rawSeg)) return null;
  const low = rawSeg.toLowerCase();
  if (low.includes("%2f") || low.includes("%5c") || low.includes("%00") || low.includes("%25")) {
    return null;
  }
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawSeg);
  } catch {
    return null;
  }
  if (
    !decoded ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    decoded.includes("%") ||
    CONTROL_CHAR_RE.test(decoded)
  ) {
    return null;
  }
  return decoded;
}

function jsonResp(status: number, body: unknown, extra: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers: { ...CORS_HEADERS, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "X-BloodWorker-Engine": `blood-wasm-${PROTOCOL.BLOOD_VERSION}`, ...extra } });
}

function evaluatePubSubRoutePolicy(auth: AuthPrincipal, roomId: string, action: "publish" | "stream", dryRun: boolean, topic: string, afterSeq: number): PubSubPolicyDecision {
  if (!ROOM_RE.test(roomId)) return { kind: "deny", status: PROTOCOL.BAD_REQUEST, code: "INVALID_ROOM_ID", error: "Invalid room_id" };
  if (!auth.authenticated) return { kind: "deny", status: PROTOCOL.UNAUTHORIZED, code: PROTOCOL.ERRORS.UNAUTHENTICATED, error: "Bearer authentication required for cf.PubSub rooms" };
  const shardDenied = authorizeShardAccess(auth, roomId);
  if (shardDenied) {
    return { kind: "deny", status: PROTOCOL.FORBIDDEN, code: PROTOCOL.ERRORS.ROOM_ACCESS_DENIED, error: shardDenied.error };
  }
  if (auth.ticketRoomId && auth.ticketRoomId !== roomId) {
    return {
      kind: "deny",
      status: PROTOCOL.FORBIDDEN,
      code: PROTOCOL.ERRORS.ROOM_ACCESS_DENIED,
      error: `Realtime ticket is bound to room '${auth.ticketRoomId}' and cannot access room '${roomId}'`,
    };
  }
  if (action === "publish") {
    const pk = resolvePubSubPolicyKernel();
    const scopeCode = auth.scope === "admin" ? 2 : auth.scope === "standard" ? 1 : 0;
    if (pk) {
      const pubOut = pk.callFabricPolicyRaw(new Uint8Array([PROTOCOL.POLICY_ABI_VERSION, 5, 1, scopeCode, dryRun ? 1 : 0]), 64);
      if (pubOut && pubOut.length >= 4 && pubOut[0] === PROTOCOL.POLICY_ABI_VERSION) {
        return pubOut[1] !== 0
          ? { kind: "deny", status: PROTOCOL.FORBIDDEN, code: PROTOCOL.ERRORS.SCOPE_READ_ONLY, error: "ReadOnly scope cannot publish room messages" }
          : { kind: "allow_publish", status: PROTOCOL.PUBSUB_PUBLISH_STATUS, topic: topic.trim() || "default" };
      }
    }
    if (!dryRun && auth.scope === "read_only") return { kind: "deny", status: PROTOCOL.FORBIDDEN, code: PROTOCOL.ERRORS.SCOPE_READ_ONLY, error: "ReadOnly scope cannot publish room messages" };
    return { kind: "allow_publish", status: PROTOCOL.PUBSUB_PUBLISH_STATUS, topic: topic.trim() || "default" };
  }
  return { kind: "allow_stream", afterSeq: Math.max(0, Math.trunc(afterSeq)) };
}

export class BwRoomDO extends DurableObject {
  private schemaReady = false;
  private readonly sseSubscribers = new Set<SseSubscriber>();

  constructor(ctx: DurableObjectState, env: PubSubEnv) {
    super(ctx, env);
    this.ctx.blockConcurrencyWhile(async () => { this.ensureSchema(); });
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS room_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL, topic TEXT NOT NULL, sender TEXT NOT NULL, payload_json TEXT NOT NULL, created_at_ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_room_events_topic ON room_events(topic, seq);
      CREATE TABLE IF NOT EXISTS room_idempotency (scope_key TEXT PRIMARY KEY, request_hash TEXT NOT NULL, body_json TEXT NOT NULL, expires_at_ms INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_room_idemp_exp ON room_idempotency(expires_at_ms);
    `);
    this.schemaReady = true;
  }

  private appendEventSync(topic: string, sender: string, payloadJson: string): RoomEventRow {
    const now = Date.now();
    const eventId = `evt_${now}_${crypto.randomUUID().slice(0, 8)}`;
    return this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("INSERT INTO room_events(event_id, topic, sender, payload_json, created_at_ms) VALUES (?, ?, ?, ?, ?)", eventId, topic, sender, payloadJson, now);
      const row = this.ctx.storage.sql.exec<RoomEventRow>("SELECT seq, event_id, topic, sender, payload_json, created_at_ms FROM room_events ORDER BY seq DESC LIMIT 1").one();
      const cnt = this.ctx.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM room_events").one().c;
      if (cnt > MAX_ROOM_EVENTS) this.ctx.storage.sql.exec("DELETE FROM room_events WHERE seq IN (SELECT seq FROM room_events ORDER BY seq ASC LIMIT ?)", cnt - MAX_ROOM_EVENTS);
      return row;
    });
  }

  private getEventsAfter(afterSeq: number, topicFilter?: string, limit = 200): RoomEventRow[] {
    const safeLimit = Math.min(500, Math.max(1, limit));
    return topicFilter
      ? this.ctx.storage.sql.exec<RoomEventRow>("SELECT seq, event_id, topic, sender, payload_json, created_at_ms FROM room_events WHERE seq > ? AND topic = ? ORDER BY seq ASC LIMIT ?", afterSeq, topicFilter, safeLimit).toArray()
      : this.ctx.storage.sql.exec<RoomEventRow>("SELECT seq, event_id, topic, sender, payload_json, created_at_ms FROM room_events WHERE seq > ? ORDER BY seq ASC LIMIT ?", afterSeq, safeLimit).toArray();
  }

  private broadcast(row: RoomEventRow): number {
    let payload: unknown = row.payload_json;
    try { payload = JSON.parse(row.payload_json); } catch { payload = row.payload_json; }
    const eventObj = { seq: row.seq, event_id: row.event_id, topic: row.topic, sender: row.sender, payload, created_at_ms: row.created_at_ms };
    const wsFrame = JSON.stringify({ type: "event", ...eventObj });
    let delivered = 0;
    for (const ws of this.ctx.getWebSockets()) {
      const att = ws.deserializeAttachment() as WsAttachment | null;
      if (att && att.topic !== "*" && att.topic !== row.topic) continue;
      try { ws.send(wsFrame); delivered++; } catch { try { ws.close(1011, "Broadcast send failed"); } catch { /* ignore */ } }
    }
    if (this.sseSubscribers.size > 0) {
      const sseBytes = sseEncoder.encode(`id: ${row.seq}\nevent: message\ndata: ${JSON.stringify(eventObj)}\n\n`);
      for (const sub of [...this.sseSubscribers]) {
        if (sub.closed) {
          this.sseSubscribers.delete(sub);
          continue;
        }
        if (sub.topic !== "*" && sub.topic !== row.topic) continue;
        if (sub.writer.desiredSize !== null && sub.writer.desiredSize <= -64) {
          sub.close();
          continue;
        }
        delivered++;
        void sub.writer.write(sseBytes).catch(() => { sub.close(); });
      }
    }
    return delivered;
  }

  async publish(opts: { roomId?: string | undefined; topic: string; sender: string; payload: RoomJsonValue; dryRun?: boolean | undefined; idempotencyKey?: string | undefined; requestHash?: string | undefined }): Promise<{ status: number; idempotencyStatus?: "none" | "stored" | "replayed" | "conflict" | undefined; body: RoomJsonBody }> {
    this.ensureSchema();
    const roomId = opts.roomId?.trim() || "";
    const topic = opts.topic.trim() || "default";
    const safePayload: RoomJsonValue = opts.payload ?? {};
    if (opts.dryRun) return { status: PROTOCOL.OK, idempotencyStatus: "none", body: { dry_run: true, would_publish: true, ...(roomId ? { room: roomId, room_id: roomId } : {}), topic, sender: opts.sender, payload: safePayload } };
    const idemKey = opts.idempotencyKey?.trim() || "";
    const reqHash = opts.requestHash || "";
    if (idemKey && reqHash) {
      const now = Date.now();
      const scopeKey = `${opts.sender}\n${idemKey}`;
      this.ctx.storage.sql.exec("DELETE FROM room_idempotency WHERE expires_at_ms <= ?", now);
      const existing = this.ctx.storage.sql.exec<{ request_hash: string; body_json: string; expires_at_ms: number }>("SELECT request_hash, body_json, expires_at_ms FROM room_idempotency WHERE scope_key = ?", scopeKey).toArray()[0];
      if (existing && Number(existing.expires_at_ms) > now) {
        if (existing.request_hash !== reqHash) return { status: PROTOCOL.CONFLICT, idempotencyStatus: "conflict", body: { error: "Idempotency-Key reused with different room publish payload", code: PROTOCOL.ERRORS.IDEMPOTENCY_KEY_CONFLICT } };
        return { status: PROTOCOL.PUBSUB_PUBLISH_STATUS, idempotencyStatus: "replayed", body: JSON.parse(existing.body_json) as RoomJsonBody };
      }
      const idempCnt = this.ctx.storage.sql.exec<{ c: number }>("SELECT COUNT(*) AS c FROM room_idempotency").one().c;
      if (idempCnt >= MAX_ROOM_IDEMP_ROWS) {
        return { status: PROTOCOL.SERVICE_UNAVAILABLE, idempotencyStatus: "none", body: { error: "Room idempotency store at capacity; retry after TTL expiration", code: "IDEMPOTENCY_STORE_FULL" } };
      }
    }
    const row = this.appendEventSync(topic, opts.sender, JSON.stringify(safePayload));
    const outBody: RoomJsonBody = { ok: true, ...(roomId ? { room: roomId, room_id: roomId } : {}), seq: row.seq, event_id: row.event_id, topic: row.topic, sender: row.sender, delivered_sockets: this.broadcast(row), created_at_ms: row.created_at_ms };
    if (idemKey && reqHash) {
      const now = Date.now();
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO room_idempotency(scope_key, request_hash, body_json, expires_at_ms) VALUES (?, ?, ?, ?)", `${opts.sender}\n${idemKey}`, reqHash, JSON.stringify(outBody), now + 86_400_000);
      return { status: PROTOCOL.PUBSUB_PUBLISH_STATUS, idempotencyStatus: "stored", body: outBody };
    }
    return { status: PROTOCOL.PUBSUB_PUBLISH_STATUS, idempotencyStatus: "none", body: outBody };
  }

  async readSse(afterSeq: number | "latest", topicFilter?: string | undefined): Promise<string> {
    this.ensureSchema();
    if (afterSeq === "latest") {
      const headSeq = this.getHeadSeq();
      return `id: ${headSeq}\nevent: synced\ndata: ${JSON.stringify({ last_seq: headSeq, head_seq: headSeq, events: 0, live_only: true })}\n\n`;
    }
    const normalizedTopic = topicFilter === "*" ? undefined : topicFilter;
    const events = this.getEventsAfter(afterSeq, normalizedTopic, 200);
    if (events.length === 0) return `id: ${afterSeq}\nevent: synced\ndata: ${JSON.stringify({ last_seq: afterSeq, head_seq: this.getHeadSeq(), events: 0 })}\n\n`;
    return events.map((ev) => {
      let payload: unknown = ev.payload_json;
      try { payload = JSON.parse(ev.payload_json); } catch { payload = ev.payload_json; }
      return `id: ${ev.seq}\nevent: message\ndata: ${JSON.stringify({ seq: ev.seq, event_id: ev.event_id, topic: ev.topic, sender: ev.sender, payload, created_at_ms: ev.created_at_ms })}\n\n`;
    }).join("");
  }

  private getHeadSeq(): number {
    this.ensureSchema();
    const row = this.ctx.storage.sql
      .exec<{ head: number }>("SELECT COALESCE(MAX(seq), 0) AS head FROM room_events")
      .one();
    return Number(row?.head ?? 0);
  }

  async fetch(request: Request): Promise<Response> {
    this.ensureSchema();
    const url = new URL(request.url);
    const principal = url.searchParams.get("principal") || "unknown";
    const scope = url.searchParams.get("scope") || "read_only";
    const roomId = url.searchParams.get("room_id") || "default";
    const topic = url.searchParams.get("topic") || "*";
    const rawHeaderLastId = (request.headers.get("Last-Event-ID") || "").trim();
    const hasNumericHeaderLastId = /^\d+$/.test(rawHeaderLastId);
    const rawCursor = (
      url.searchParams.get("last_event_id") ||
      url.searchParams.get("after_seq") ||
      "0"
    ).trim().toLowerCase();
    const liveOnlyParam = (url.searchParams.get("live_only") || "").trim().toLowerCase();
    const liveOnly = !hasNumericHeaderLastId && (rawCursor === "latest" || liveOnlyParam === "true" || liveOnlyParam === "1");
    const headSeq = this.getHeadSeq();
    const lastEventId = hasNumericHeaderLastId
      ? Number.parseInt(rawHeaderLastId, 10)
      : liveOnly
        ? headSeq
        : Math.max(0, Number.parseInt(rawCursor, 10) || 0);

    // Long-lived HTTP/2 & HTTP/3 streaming SSE (`/stream?follow=true`)
    if (url.pathname === "/stream") {
      if (this.sseSubscribers.size >= MAX_SSE_SUBSCRIBERS) {
        return jsonResp(PROTOCOL.SERVICE_UNAVAILABLE, {
          error: "Room live SSE subscriber limit reached",
          code: "TOO_MANY_SUBSCRIBERS",
        });
      }
      const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
      const writer = writable.getWriter();
      const sub: SseSubscriber = {
        writer,
        topic,
        closed: false,
        keepaliveTimer: null,
        close: () => {
          if (sub.closed) return;
          sub.closed = true;
          if (sub.keepaliveTimer !== null) {
            clearInterval(sub.keepaliveTimer);
            sub.keepaliveTimer = null;
          }
          this.sseSubscribers.delete(sub);
          void writer.abort().catch(() => {});
        },
      };
      this.sseSubscribers.add(sub);
      request.signal?.addEventListener("abort", () => sub.close(), { once: true });
      void writer.closed.then(() => sub.close(), () => sub.close());
      sub.keepaliveTimer = setInterval(() => {
        if (sub.closed) return;
        if (writer.desiredSize !== null && writer.desiredSize <= -64) {
          sub.close();
          return;
        }
        void writer.write(sseEncoder.encode(": keepalive\n\n")).catch(() => sub.close());
      }, SSE_KEEPALIVE_MS);

      const missed = liveOnly ? [] : this.getEventsAfter(lastEventId, topic === "*" ? undefined : topic, 200);
      const chunks: string[] = [
        "retry: 3000\n\n",
        `id: ${lastEventId}\nevent: welcome\ndata: ${JSON.stringify({
          type: "welcome",
          room_id: roomId,
          head_seq: headSeq,
          resumed_from: lastEventId,
          replay_count: missed.length,
          live_only: liveOnly,
          transport: "sse",
        })}\n\n`,
      ];
      for (const ev of missed) {
        let payload: unknown = ev.payload_json;
        try { payload = JSON.parse(ev.payload_json); } catch { payload = ev.payload_json; }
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
      void writer.write(sseEncoder.encode(chunks.join(""))).catch(() => sub.close());

      return new Response(readable, {
        status: PROTOCOL.OK,
        headers: {
          ...CORS_HEADERS,
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          "X-Accel-Buffering": "no",
          "X-BloodWorker-Room": roomId,
          "X-BloodWorker-Transport": "sse-follow",
        },
      });
    }

    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") return jsonResp(PROTOCOL.UPGRADE_REQUIRED, { error: "Expected Upgrade: websocket", code: "UPGRADE_REQUIRED" });

    const pair = new WebSocketPair();
    const client = pair[0], server = pair[1];
    this.ctx.acceptWebSocket(server, [topic === "*" ? "all" : `topic:${topic}`]);
    server.serializeAttachment({ principal, scope, roomId, topic, connectedAt: Date.now() } satisfies WsAttachment);

    const missed = liveOnly ? [] : this.getEventsAfter(lastEventId, topic === "*" ? undefined : topic, 200);
    server.send(JSON.stringify({
      type: "welcome",
      room_id: roomId,
      head_seq: headSeq,
      resumed_from: lastEventId,
      replay_count: missed.length,
      live_only: liveOnly,
      hibernation: true,
    }));
    for (const ev of missed) {
      let payload: unknown = ev.payload_json;
      try { payload = JSON.parse(ev.payload_json); } catch { payload = ev.payload_json; }
      server.send(JSON.stringify({ type: "event", seq: ev.seq, event_id: ev.event_id, topic: ev.topic, sender: ev.sender, payload, created_at_ms: ev.created_at_ms }));
    }
    const negotiatedProto = negotiateRealtimeSubprotocol(request);
    return new Response(null, { status: 101, webSocket: client, ...(negotiatedProto ? { headers: { "Sec-WebSocket-Protocol": negotiatedProto } } : {}) });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    this.ensureSchema();
    const att = ws.deserializeAttachment() as WsAttachment | null;
    if (!att) { ws.send(JSON.stringify({ type: "error", code: "MISSING_ATTACHMENT" })); return; }
    if (att.scope === "read_only") { ws.send(JSON.stringify({ type: "error", code: PROTOCOL.ERRORS.SCOPE_READ_ONLY, error: "ReadOnly scope cannot publish" })); return; }
    const raw = typeof message === "string" ? message : new TextDecoder().decode(message);
    let parsed: { topic?: string; payload?: unknown; text?: string } = { text: raw };
    try {
      const v = JSON.parse(raw);
      if (v && typeof v === "object" && !Array.isArray(v)) parsed = v as typeof parsed;
    } catch { /* raw text */ }
    const topic = typeof parsed.topic === "string" && parsed.topic.trim() ? parsed.topic.trim() : "default";
    this.broadcast(this.appendEventSync(topic, att.principal, JSON.stringify(parsed.payload !== undefined ? parsed.payload : { text: parsed.text ?? "" })));
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> { try { ws.close(code, reason); } catch { /* ignore */ } }
  async webSocketError(ws: WebSocket): Promise<void> { try { ws.close(1011, "WebSocket error"); } catch { /* ignore */ } }
}

export async function handleRoomRoute(request: Request, env: PubSubEnv, pathname: string, query: string, opts?: { corsOrigin?: string | undefined }): Promise<Response | null> {
  const resp = await handleRoomRouteInner(request, env, pathname, query);
  if (resp && resp.status !== 101 && opts?.corsOrigin) {
    const h = new Headers(resp.headers);
    h.set("Access-Control-Allow-Origin", opts.corsOrigin);
    if (opts.corsOrigin !== "*") {
      h.set("Access-Control-Allow-Credentials", "true");
    }
    return new Response(resp.body, { status: resp.status, headers: h });
  }
  return resp;
}

async function handleRoomRouteInner(request: Request, env: PubSubEnv, pathname: string, query: string): Promise<Response | null> {
  if (!pathname.startsWith("/v1/rooms/")) return null;
  if (hasUnsafePath(pathname)) return jsonResp(PROTOCOL.BAD_REQUEST, { error: "Unsafe path rejected", code: PROTOCOL.ERRORS.INVALID_PATH });
  const parts = pathname.slice("/v1/rooms/".length).split("/");
  const rawRoomId = parts[0], action = parts[1];
  if (parts.length !== 2 || !rawRoomId || (action !== "messages" && action !== "stream" && action !== "ws")) return null;
  const roomId = decodePathSegmentSafe(rawRoomId);
  if (roomId === null) return jsonResp(PROTOCOL.BAD_REQUEST, { error: "Unsafe path rejected", code: PROTOCOL.ERRORS.INVALID_PATH });
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (!env.BW_ROOM) return jsonResp(PROTOCOL.SERVICE_UNAVAILABLE, { error: "BW_ROOM binding unavailable", code: "PUBSUB_UNAVAILABLE" });
  if (!ROOM_RE.test(roomId)) return jsonResp(PROTOCOL.BAD_REQUEST, { error: "Invalid room_id", code: "INVALID_ROOM_ID" });

  const auth = await authenticateRequest(request, env);
  if (auth.errorStatus && auth.errorCode) {
    return jsonResp(auth.errorStatus, {
      status: auth.errorStatus,
      code: auth.errorCode,
      error: auth.errorMessage || "Access denied",
    });
  }
  if (!auth.authenticated) {
    return jsonResp(PROTOCOL.UNAUTHORIZED, {
      status: PROTOCOL.UNAUTHORIZED,
      code: PROTOCOL.ERRORS.UNAUTHENTICATED,
      error: "Bearer authentication required for cf.PubSub rooms",
    });
  }
  const shardDenied = authorizeShardAccess(auth, roomId);
  if (shardDenied) {
    return jsonResp(PROTOCOL.FORBIDDEN, {
      error: shardDenied.error,
      code: PROTOCOL.ERRORS.ROOM_ACCESS_DENIED,
    });
  }
  if (auth.ticketRoomId && auth.ticketRoomId !== roomId) {
    return jsonResp(PROTOCOL.FORBIDDEN, {
      error: `Realtime ticket is bound to room '${auth.ticketRoomId}' and cannot access room '${roomId}'`,
      code: PROTOCOL.ERRORS.ROOM_ACCESS_DENIED,
    });
  }
  const method = request.method;

  if ((action === "ws" || action === "stream") && method === "GET") {
    const p = new URLSearchParams(query);
    const rawHeaderLastId = (request.headers.get("Last-Event-ID") || "").trim();
    const hasNumericHeaderLastId = /^\d+$/.test(rawHeaderLastId);
    const rawCursor = (
      p.get("last_event_id") ||
      p.get("after_seq") ||
      "0"
    ).trim().toLowerCase();
    const liveOnlyParam = (p.get("live_only") || "").trim().toLowerCase();
    const liveOnly = !hasNumericHeaderLastId && (rawCursor === "latest" || liveOnlyParam === "true" || liveOnlyParam === "1");
    const followParam = (p.get("follow") || "").trim().toLowerCase();
    const follow = followParam === "true" || followParam === "1";
    const afterSeq = hasNumericHeaderLastId
      ? Number.parseInt(rawHeaderLastId, 10)
      : liveOnly
        ? 0
        : Math.max(0, Number.parseInt(rawCursor, 10) || 0);
    const topicParam = p.get("topic") || "*";
    const decision = evaluatePubSubRoutePolicy(auth, roomId, "stream", false, topicParam, afterSeq);
    switch (decision.kind) {
      case "deny": return jsonResp(decision.status, { status: decision.status, code: decision.code, error: decision.error });
      case "allow_stream": {
        const stub = env.BW_ROOM.get(env.BW_ROOM.idFromName(`room:${roomId}`));
        if (action === "ws") {
          const doUrl = new URL("https://bloodworker-room.internal/ws");
          doUrl.searchParams.set("principal", auth.principal);
          doUrl.searchParams.set("scope", auth.scope);
          doUrl.searchParams.set("room_id", roomId);
          doUrl.searchParams.set("topic", topicParam);
          doUrl.searchParams.set("last_event_id", liveOnly ? "latest" : String(decision.afterSeq));
          if (liveOnly) doUrl.searchParams.set("live_only", "true");
          return stub.fetch(new Request(doUrl.toString(), { headers: request.headers }));
        }
        if (follow) {
          const doUrl = new URL("https://bloodworker-room.internal/stream");
          doUrl.searchParams.set("principal", auth.principal);
          doUrl.searchParams.set("scope", auth.scope);
          doUrl.searchParams.set("room_id", roomId);
          doUrl.searchParams.set("topic", topicParam);
          doUrl.searchParams.set("last_event_id", liveOnly ? "latest" : String(decision.afterSeq));
          if (liveOnly) doUrl.searchParams.set("live_only", "true");
          return stub.fetch(new Request(doUrl.toString(), { headers: request.headers, signal: request.signal }));
        }
        const sseTopic = topicParam === "*" ? undefined : topicParam;
        const sse =
          liveOnly
            ? await stub.readSse("latest", sseTopic)
            : decision.sseFrame ?? (await stub.readSse(decision.afterSeq, sseTopic));
        return new Response(sse, { status: PROTOCOL.OK, headers: { ...CORS_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-BloodWorker-Room": roomId } });
      }
      case "allow_publish": return jsonResp(PROTOCOL.INTERNAL_ERROR, { error: "Unexpected policy outcome", code: "INTERNAL_ERROR" });
      default: return assertExhaustive(decision, "PubSubPolicyDecision");
    }
  }

  if (action === "messages" && method === "POST") {
    const dryRun = isDryRunMonotonic(query, request.headers.get("X-BloodWorker-Dry-Run"));
    const simulate = !dryRun && isSimulateRequest(query, request.headers.get("X-BloodWorker-Simulate"));
    const preDecision = evaluatePubSubRoutePolicy(auth, roomId, "publish", dryRun, "default", 0);
    switch (preDecision.kind) {
      case "deny": return jsonResp(preDecision.status, { error: preDecision.error, code: preDecision.code });
      case "allow_stream": return jsonResp(PROTOCOL.INTERNAL_ERROR, { error: "Unexpected policy outcome", code: "INTERNAL_ERROR" });
      case "allow_publish": break;
      default: return assertExhaustive(preDecision, "PubSubPolicyDecision");
    }
    const idemKey = request.headers.get("Idempotency-Key")?.trim() || "";
    if (idemKey && !IDEMP_RE.test(idemKey)) return jsonResp(PROTOCOL.BAD_REQUEST, { error: "Invalid Idempotency-Key", code: "INVALID_IDEMPOTENCY_KEY" });
    let rawBody = "";
    let body: { topic?: string; payload?: RoomJsonValue; text?: string; sender?: string };
    try {
      rawBody = await request.text();
      const v = JSON.parse(rawBody);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("not object");
      body = v as typeof body;
    } catch {
      return jsonResp(PROTOCOL.VALIDATION_ERROR, { error: "Expected valid JSON object body", code: PROTOCOL.ERRORS.JSON_DECODE_ERROR, repair_patch: JSON.stringify({ topic: "default", text: "hello" }) });
    }
    const hasPayload = body.payload !== undefined;
    const hasText = typeof body.text === "string" && body.text.trim().length > 0;
    if (!hasPayload && !hasText) {
      return jsonResp(PROTOCOL.VALIDATION_ERROR, { error: "Room publish requires 'payload' or non-empty 'text'", code: PROTOCOL.ERRORS.VALIDATION_ERROR, issues: [{ field: "text", code: "required", message: "Provide 'payload' or non-empty 'text'" }], repair_patch: JSON.stringify({ sender: "agent_1", text: "hello" }) });
    }
    const pubDecision = evaluatePubSubRoutePolicy(auth, roomId, "publish", dryRun, typeof body.topic === "string" ? body.topic : "default", 0);
    let resolvedTopic = "default";
    switch (pubDecision.kind) {
      case "allow_publish": resolvedTopic = pubDecision.topic; break;
      case "deny": return jsonResp(pubDecision.status, { error: pubDecision.error, code: pubDecision.code });
      case "allow_stream": return jsonResp(PROTOCOL.INTERNAL_ERROR, { error: "Unexpected policy outcome", code: "INTERNAL_ERROR" });
      default: return assertExhaustive(pubDecision, "PubSubPolicyDecision");
    }
    if (simulate) {
      return jsonResp(
        PROTOCOL.OK,
        { ok: true, simulated: true, would_publish: true, room: roomId, room_id: roomId },
        { "X-BloodWorker-Room": roomId, "X-BloodWorker-Simulated": "true" }
      );
    }
    const stub = env.BW_ROOM.get(env.BW_ROOM.idFromName(`room:${roomId}`));
    const payload: RoomJsonValue = hasPayload ? (body.payload ?? {}) : { text: body.text ?? "", ...(body.sender ? { sender: body.sender } : {}) };
    const r = await stub.publish({ roomId, topic: resolvedTopic, sender: auth.principal, payload, dryRun, idempotencyKey: idemKey, requestHash: idemKey && !dryRun ? await sha256Hex(rawBody) : "" });
    const extraHdrs: Record<string, string> = { "X-BloodWorker-Room": roomId };
    if (r.idempotencyStatus && r.idempotencyStatus !== "none") {
      extraHdrs["X-BloodWorker-Idempotency"] = r.idempotencyStatus;
      if (r.idempotencyStatus === "replayed") extraHdrs["X-BloodWorker-Idempotency-Replayed"] = "true";
    }
    return jsonResp(r.status, r.body, extraHdrs);
  }

  const pubsubAllow = action === "messages" ? "POST, OPTIONS" : action === "ws" || action === "stream" ? "GET, OPTIONS" : "OPTIONS";
  return jsonResp(PROTOCOL.METHOD_NOT_ALLOWED, { error: "Method not allowed", code: "METHOD_NOT_ALLOWED" }, { Allow: pubsubAllow });
}
