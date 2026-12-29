/**
 * Modular, tree-shakeable Cloudflare binding drivers for `DrippyServiceDO`.
 * Generated `worker.ts` imports and registers ONLY the binding kinds declared
 * in `service.blood`, allowing esbuild/Wrangler to drop unused drivers completely.
 */
import type { BindingDriverContext, BindingEffectResult, ParsedEffectItem } from "./service-do";

const encoder = new TextEncoder();

export async function execKvBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const kv = ctx.env[eff.binding] as
    | {
        get(key: string): Promise<string | null>;
        put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
        delete(key: string): Promise<void>;
      }
    | undefined;
  if (!kv || typeof kv.get !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `KV binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  const key = String(eff.payload.key || "");
  if (eff.opcode === 1) {
    const val = await kv.get(key);
    return { ok: true, result: JSON.stringify({ key, found: val !== null, value: val }) };
  }
  if (eff.opcode === 2) {
    const val = String(eff.payload.value ?? "");
    const ttlSec = Math.trunc(Number(eff.payload.ttl_sec || 0));
    await kv.put(key, val, ttlSec > 0 ? { expirationTtl: Math.max(60, ttlSec) } : undefined);
    return { ok: true, result: JSON.stringify({ ok: true, key }) };
  }
  await kv.delete(key);
  return { ok: true, result: JSON.stringify({ ok: true, key }) };
}

export async function execR2Binding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const r2 = ctx.env[eff.binding] as
    | {
        get(key: string): Promise<{ text(): Promise<string>; size: number; etag?: string } | null>;
        put(key: string, value: string, opts?: { httpMetadata?: { contentType?: string } }): Promise<{ etag?: string } | null>;
        delete(key: string): Promise<void>;
      }
    | undefined;
  if (!r2 || typeof r2.get !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `R2 binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  const key = String(eff.payload.key || "");
  if (eff.opcode === 1) {
    const obj = await r2.get(key);
    if (!obj) {
      return { ok: true, result: JSON.stringify({ key, found: false, body: null, size: 0, etag: null }) };
    }
    const body = await obj.text();
    return { ok: true, result: JSON.stringify({ key, found: true, body, size: obj.size, etag: obj.etag ?? null }) };
  }
  if (eff.opcode === 2) {
    const body = String(eff.payload.body ?? "");
    const ct = typeof eff.payload.content_type === "string" ? eff.payload.content_type : "application/octet-stream";
    const putRes = await r2.put(key, body, { httpMetadata: { contentType: ct } });
    return { ok: true, result: JSON.stringify({ ok: true, key, size: encoder.encode(body).length, etag: putRes?.etag ?? null }) };
  }
  await r2.delete(key);
  return { ok: true, result: JSON.stringify({ ok: true, key }) };
}

export async function execQueueBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const q = ctx.env[eff.binding] as { send(msg: unknown): Promise<void> } | undefined;
  if (!q || typeof q.send !== "function") {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `Queue binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  await q.send(eff.payload.message ?? {});
  return { ok: true, result: JSON.stringify({ queued: true, binding: eff.binding }) };
}

export async function execAiBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const ai = ctx.env[eff.binding] as { run(model: string, input: unknown): Promise<unknown> } | undefined;
  const model = String(eff.payload.model || "@cf/meta/llama-3.1-8b-instruct");
  const input = eff.payload.input ?? {};
  if (ai && typeof ai.run === "function") {
    try {
      const aiRes = await ai.run(model, input);
      return { ok: true, result: JSON.stringify({ ok: true, model, result: aiRes }) };
    } catch (err) {
      if (!ctx.req.isLocalDev) {
        return {
          ok: false,
          status: 502,
          bodyBytes: encoder.encode(JSON.stringify({ error: err instanceof Error ? err.message : String(err), code: "AI_EXEC_ERROR" })),
        };
      }
    }
  } else if (!ctx.req.isLocalDev) {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `AI binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  return {
    ok: true,
    result: JSON.stringify({
      ok: true,
      model,
      local_dev_fallback: true,
      result: { response: `[local-dev ${model}] processed input`, embedding: [0.25, 0.5, 0.75, 0.1] },
    }),
  };
}

function execLocalVectorizeFallback(eff: ParsedEffectItem, ctx: BindingDriverContext): string {
  const op = String(eff.payload.op || "query");
  if (op === "upsert") {
    const vectors = Array.isArray(eff.payload.vectors) ? eff.payload.vectors : [];
    let count = 0;
    ctx.transactionSync(() => {
      for (const v of vectors) {
        if (!v || typeof v !== "object") continue;
        const rec = v as Record<string, unknown>;
        const id = typeof rec.id === "string" && rec.id ? rec.id : crypto.randomUUID();
        const vals = Array.isArray(rec.values) ? rec.values.map((n) => Number(n) || 0) : [];
        const meta = rec.metadata && typeof rec.metadata === "object" ? rec.metadata : {};
        ctx.sql.exec(
          "INSERT OR REPLACE INTO drippy_dev_vectors(binding, vec_id, vec_json, metadata_json) VALUES (?, ?, ?, ?)",
          eff.binding,
          id,
          JSON.stringify(vals),
          JSON.stringify(meta)
        );
        count++;
      }
    });
    return JSON.stringify({ ok: true, upserted: count, local_dev_fallback: true });
  }
  const qVec = Array.isArray(eff.payload.vector) ? eff.payload.vector.map((n) => Number(n) || 0) : [];
  const topK = Math.min(50, Math.max(1, Number(eff.payload.top_k) || 5));
  const rows = ctx.sql
    .exec("SELECT vec_id, vec_json, metadata_json FROM drippy_dev_vectors WHERE binding = ?", eff.binding)
    .toArray() as Array<{ vec_id: string; vec_json: string; metadata_json: string }>;
  const scored = rows.map((r) => {
    let vals: number[] = [];
    let metadata: Record<string, unknown> = {};
    try { vals = JSON.parse(r.vec_json); } catch {}
    try { metadata = JSON.parse(r.metadata_json); } catch {}
    let dot = 0;
    let na = 0;
    let nb = 0;
    const len = Math.min(qVec.length, vals.length);
    for (let i = 0; i < len; i++) {
      const qi = qVec[i]!;
      const vi = vals[i]!;
      dot += qi * vi;
      na += qi * qi;
      nb += vi * vi;
    }
    const score = na > 0 && nb > 0 ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
    return { id: r.vec_id, score: Math.round(score * 10000) / 10000, metadata };
  });
  scored.sort((a, b) => b.score - a.score);
  const matches = scored.slice(0, topK);
  return JSON.stringify({ matches, count: matches.length, local_dev_fallback: true });
}

export async function execVectorizeBinding(eff: ParsedEffectItem, ctx: BindingDriverContext): Promise<BindingEffectResult> {
  const vec = ctx.env[eff.binding] as
    | {
        query(vector: number[], opts?: { topK?: number; returnMetadata?: string }): Promise<unknown>;
        upsert(vectors: unknown[]): Promise<unknown>;
      }
    | undefined;
  const op = String(eff.payload.op || "query");
  if (vec && typeof vec.query === "function") {
    try {
      if (op === "upsert") {
        const vectors = Array.isArray(eff.payload.vectors) ? eff.payload.vectors : [];
        const upRes = await vec.upsert(vectors);
        return { ok: true, result: JSON.stringify({ ok: true, result: upRes }) };
      }
      const qVec = Array.isArray(eff.payload.vector) ? eff.payload.vector.map((n) => Number(n) || 0) : [];
      const topK = Math.min(50, Math.max(1, Number(eff.payload.top_k) || 5));
      const qRes = await vec.query(qVec, { topK, returnMetadata: "all" });
      return {
        ok: true,
        result: JSON.stringify({ ok: true, ...(typeof qRes === "object" && qRes ? (qRes as Record<string, unknown>) : { matches: [] }) }),
      };
    } catch (err) {
      if (!ctx.req.isLocalDev) {
        return {
          ok: false,
          status: 502,
          bodyBytes: encoder.encode(JSON.stringify({ error: err instanceof Error ? err.message : String(err), code: "VECTORIZE_EXEC_ERROR" })),
        };
      }
    }
  } else if (!ctx.req.isLocalDev) {
    return {
      ok: false,
      status: 503,
      bodyBytes: encoder.encode(JSON.stringify({ error: `Vectorize binding '${eff.binding}' unavailable`, code: "BINDING_UNAVAILABLE" })),
    };
  }
  return { ok: true, result: execLocalVectorizeFallback(eff, ctx) };
}
