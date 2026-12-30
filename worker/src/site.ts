import {
  BLOOD_VERSION,
  DRIPPY_VERSION,
  GUIDE_TOPICS,
  GUIDE_TOPIC_NAMES,
  renderGuideList,
  renderGuideTopic,
  renderInstallSh,
  renderLlmsFullTxt,
  renderSkillMd,
} from "../../cli/guides.mjs";

const CORS_BASE: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Token-Budget, X-Agent-Format, X-Drippy-Dry-Run, X-Drippy-Simulate, Idempotency-Key, X-Approval-Token",
};

const LLMS_FULL_BYTES = new TextEncoder().encode(renderLlmsFullTxt());
const SKILL_MD_BYTES = new TextEncoder().encode(renderSkillMd());
const INSTALL_SH_BYTES = new TextEncoder().encode(renderInstallSh());
const GUIDE_LIST_BYTES = new TextEncoder().encode(renderGuideList());

const SEC_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const MD_HEADERS = new Headers({
  ...CORS_BASE,
  ...SEC_HEADERS,
  "Content-Type": "text/markdown; charset=utf-8",
  "Cache-Control": "public, max-age=300",
  "Vary": "Accept",
  "X-Drippy-Engine": "blood-wasm-0.0.25",
});

const SH_HEADERS = new Headers({
  ...CORS_BASE,
  ...SEC_HEADERS,
  "Content-Type": "text/x-shellscript; charset=utf-8",
  "Cache-Control": "public, max-age=300",
  "X-Drippy-Engine": "blood-wasm-0.0.25",
});

const HOME_HEADERS = new Headers({
  ...CORS_BASE,
  ...SEC_HEADERS,
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "public, max-age=300",
  "Vary": "Host",
  "X-Drippy-Engine": "blood-wasm-0.0.25",
  "X-Drippy-Route": "home",
});

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderLandingHtml(origin: string): string {
  const safeOrigin = escapeHtml(origin);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Drippy — Formally Verified Blood WASM Microservice Printer for Cloudflare Workers</title>
  <meta name="description" content="Write one service.blood file in Blood ${BLOOD_VERSION}. Formally verify safety & zero-alloc hot paths offline. Print a zero-import Blood WASM Cloudflare Worker (4.73x faster batch routing, 4.78x-5.58x faster dynamic JSON CPU than Hono 5.0.6)." />
  <link rel="alternate" type="text/markdown" href="/llms.txt" title="AI Agent Index (llms.txt)" />
  <link rel="alternate" type="text/markdown" href="/llms-full.txt" title="Complete Blood + Drippy Manual (llms-full.txt)" />
  <style>
    :root { --bg:#0b0f17; --panel:#111827; --ink:#e5e7eb; --muted:#9ca3af; --line:#1f2937; --accent:#38bdf8; --ok:#34d399; --mono:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace; --sans:-apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif; }
    * { box-sizing:border-box; }
    body { margin:0; background:var(--bg); color:var(--ink); font-family:var(--sans); line-height:1.6; }
    .wrap { max-width:960px; margin:0 auto; padding:32px 20px 64px; }
    nav { display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:12px; border-bottom:1px solid var(--line); padding-bottom:16px; margin-bottom:36px; }
    .brand { font-weight:700; font-size:20px; letter-spacing:-0.02em; color:#fff; text-decoration:none; }
    .brand span { color:var(--accent); font-family:var(--mono); font-size:13px; margin-left:8px; }
    .links { display:flex; gap:14px; flex-wrap:wrap; font-family:var(--mono); font-size:13px; }
    .links a { color:var(--muted); text-decoration:none; }
    .links a:hover { color:var(--accent); }
    h1 { font-size:36px; line-height:1.15; letter-spacing:-0.03em; margin:0 0 14px; color:#fff; }
    .lead { font-size:17px; color:var(--muted); max-width:740px; margin:0 0 24px; }
    .box { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:18px 20px; margin-bottom:20px; }
    .box h2 { margin:0 0 10px; font-size:14px; text-transform:uppercase; letter-spacing:0.08em; color:var(--accent); font-family:var(--mono); }
    pre { margin:0; overflow-x:auto; font-family:var(--mono); font-size:13px; line-height:1.5; color:#f3f4f6; }
    .ai-banner { border-color:#1e3a5f; background:linear-gradient(180deg,#0f1c2e,#111827); }
    .pills { display:flex; gap:10px; flex-wrap:wrap; margin-top:12px; }
    .pill { font-family:var(--mono); font-size:12px; padding:6px 12px; border-radius:6px; border:1px solid #264873; background:#0c1624; color:var(--accent); text-decoration:none; }
    .pill:hover { border-color:var(--accent); color:#fff; }
    .grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(260px,1fr)); gap:16px; margin-bottom:20px; }
    .stat { font-family:var(--mono); font-size:24px; font-weight:700; color:var(--ok); }
    .label { font-size:13px; color:var(--muted); }
    code { font-family:var(--mono); font-size:0.92em; color:#bae6fd; }
  </style>
</head>
<body>
  <div class="wrap">
    <nav>
      <a class="brand" href="/">Drippy <span>v${DRIPPY_VERSION} · Blood ${BLOOD_VERSION}</span></a>
      <div class="links">
        <a href="/llms.txt">/llms.txt</a>
        <a href="/llms-full.txt">/llms-full.txt</a>
        <a href="/skill.md">/skill.md</a>
        <a href="/guide">/guide</a>
        <a href="/install.sh">/install.sh</a>
        <a href="/openapi.json">/openapi.json</a>
        <a href="/docs">/docs</a>
      </div>
    </nav>

    <h1>One <code>service.blood</code> file.<br/>Formally verified Blood WASM on Cloudflare Workers.</h1>
    <p class="lead">
      Drippy is a FastAPI-inspired, AI-native microservice printer compiled from <strong>Blood ${BLOOD_VERSION}</strong> to zero-import WebAssembly.
      Point any AI agent at this site and it learns <strong>both Blood ${BLOOD_VERSION} and Drippy</strong> in a single fetch.
    </p>

    <div class="box ai-banner">
      <h2>Point Your AI Agent Here (Teaches Blood ${BLOOD_VERSION} + Drippy ${DRIPPY_VERSION})</h2>
      <pre>Read ${safeOrigin}/llms-full.txt to learn Blood ${BLOOD_VERSION} and Drippy ${DRIPPY_VERSION}, then build and verify a microservice.</pre>
      <div class="pills">
        <a class="pill" href="/llms.txt">GET /llms.txt (Index)</a>
        <a class="pill" href="/llms-full.txt">GET /llms-full.txt (Full Manual)</a>
        <a class="pill" href="/skill.md">GET /skill.md (Agent Skill)</a>
        <a class="pill" href="/guide/blood">GET /guide/blood (Blood Lang)</a>
        <a class="pill" href="/guide/spec">GET /guide/spec (BloodSpec)</a>
        <a class="pill" href="/guide/sdk">GET /guide/sdk (Blood SDK)</a>
        <a class="pill" href="/guide/fullstack">GET /guide/fullstack (Full-Stack)</a>
        <a class="pill" href="/guide/traps">GET /guide/traps (Gotchas)</a>
        <a class="pill" href="/.well-known/agent.json">Agent Card</a>
        <a class="pill" href="/docs">Interactive Playground</a>
      </div>
    </div>

    <div class="box">
      <h2>Install Blood + Drippy (Like blood-lang.org)</h2>
      <pre>curl -fsSL ${safeOrigin}/install.sh | sh
export PATH="$HOME/.drippy/bin:$HOME/.blood/bin:$PATH"

drippy print api my-notes --name my-notes
drippy verify my-notes --e2e --strict  # blood check + lint + @budget 0-alloc + pkg/verify + live E2E + &lt;100/150/250 KB WASM gates
drippy dev my-notes                    # local Cloudflare workerd + OpenAPI 3.1 + /llms.txt + /mcp + SSE + Static Assets</pre>
    </div>

    <div class="grid">
      <div class="box"><div class="stat">4.73&times;</div><div class="label">Faster route matching than Hono 5.0.6 in Blood WASM (11 ns/match batch, 16 ns/match per-call, zero-alloc <code>@budget</code>)</div></div>
      <div class="box"><div class="stat">4.78&times;&ndash;5.58&times;</div><div class="label">Faster 50-item dynamic JSON &amp; field projection CPU in Cloudflare <code>workerd</code> (4.10 &micro;s / 3.80 &micro;s vs 19.60 &micro;s / 21.20 &micro;s)</div></div>
      <div class="box"><div class="stat">60.9&ndash;98.6 KB</div><div class="label">Gzipped zero-import WASM for printed services (<code>api</code> 91.2 KB &lt; 100 KB; sharded <code>ledger</code> 140.1 KB &lt; 150 KB; core worker 361.7 KB)</div></div>
    </div>

    <div class="box">
      <h2>Single-File Example (<code>service.blood</code>)</h2>
      <pre>namespace my_notes

// @drippy.service name="my-notes" version="1.0.0" assets="./public" cors="*"
// @drippy.middleware cors, timing, request_id, compress
// @drippy.table name="notes" scope="global" fields="id:str,title:str,priority:u8"

/// @drippy.route GET /health summary="Health check" tier="read_only" cost=1
pub fn handle_health(_ctx: DrippyCtx) -&gt; DrippyResp {
    drippy_json(200u16, "{\\"status\\":\\"ok\\"}")
}

/// @drippy.route POST /v1/notes summary="Create persisted note" tier="mutating" cost=3 idempotent=true
/// @drippy.needs cf.Db
/// @drippy.validate title:str(3..120) priority:int(1..5)
/// @drippy.example {"title":"Ship Drippy edge API","priority":1}
pub fn handle_create_note(ctx: DrippyCtx) -&gt; DrippyResp {
    if !ctx.has_effects() {
        let title_v = drippy_json_str(ctx.body, "title") ?? ""
        let prio_v = drippy_json_i64(ctx.body, "priority") ?? 1i64
        let row = "{\\"title\\":\\"\${drippy_json_escape(title_v)}\\",\\"priority\\":\${prio_v}}"
        return drippy_await(drippy_db_insert("notes", row))
    }
    let saved = ctx.effect_result(0u64) ?? "{}"
    drippy_json(201u16, "{\\"created\\":true,\\"note\\":\${saved}}")
}</pre>
    </div>
  </div>
</body>
</html>
`;
}

/**
 * Handles Drippy's blood-lang.org-style hosted documentation, installer, and AI-agent manual routes.
 * Returns null if the request should fall through to the API / Durable Object dispatcher.
 */
export function handleSiteRoute(
  request: Request,
  pathname: string,
  query: string,
  publicOrigin?: string
): Response | null {
  const isHead = request.method === "HEAD";
  if (request.method !== "GET" && !isHead) return null;

  if (pathname === "/") {
    const origin = publicOrigin?.trim() || new URL(request.url).origin;
    return new Response(isHead ? null : renderLandingHtml(origin), { status: 200, headers: HOME_HEADERS });
  }

  if (pathname === "/llms-full.txt") {
    return new Response(isHead ? null : LLMS_FULL_BYTES, { status: 200, headers: MD_HEADERS });
  }

  if (pathname === "/skill.md") {
    return new Response(isHead ? null : SKILL_MD_BYTES, { status: 200, headers: MD_HEADERS });
  }

  if (pathname === "/install.sh") {
    return new Response(isHead ? null : INSTALL_SH_BYTES, { status: 200, headers: SH_HEADERS });
  }

  if (pathname === "/guide" || pathname === "/guide/" || pathname === "/guide/list") {
    const wantJson =
      query.includes("format=json") ||
      (request.headers.get("Accept") || "").includes("application/json");
    if (wantJson) {
      if (isHead) {
        return new Response(null, {
          status: 200,
          headers: { ...CORS_BASE, ...SEC_HEADERS, "Vary": "Accept", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" },
        });
      }
      return Response.json(
        {
          drippy_version: DRIPPY_VERSION,
          blood_version: BLOOD_VERSION,
          topics: GUIDE_TOPIC_NAMES.map((name: string) => ({
            name,
            summary: GUIDE_TOPICS[name as keyof typeof GUIDE_TOPICS]?.summary ?? "",
            url: `/guide/${name}`,
          })),
        },
        { status: 200, headers: { ...CORS_BASE, ...SEC_HEADERS, "Vary": "Accept", "Cache-Control": "public, max-age=300" } }
      );
    }
    return new Response(isHead ? null : GUIDE_LIST_BYTES, { status: 200, headers: MD_HEADERS });
  }

  if (pathname.startsWith("/guide/")) {
    const topic = pathname.slice("/guide/".length).replace(/\/$/, "");
    if (!Object.prototype.hasOwnProperty.call(GUIDE_TOPICS, topic)) {
      if (isHead) {
        return new Response(null, {
          status: 404,
          headers: { ...CORS_BASE, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
      return Response.json(
        {
          error: `Unknown guide topic '${topic}'`,
          code: "GUIDE_TOPIC_NOT_FOUND",
          available: GUIDE_TOPIC_NAMES,
        },
        { status: 404, headers: { ...CORS_BASE, "Cache-Control": "no-store" } }
      );
    }
    const wantJson =
      query.includes("format=json") ||
      (request.headers.get("Accept") || "").includes("application/json");
    const text = renderGuideTopic(topic);
    if (wantJson) {
      if (isHead) {
        return new Response(null, {
          status: 200,
          headers: { ...CORS_BASE, ...SEC_HEADERS, "Vary": "Accept", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" },
        });
      }
      return Response.json(
        {
          topic,
          drippy_version: DRIPPY_VERSION,
          blood_version: BLOOD_VERSION,
          summary: GUIDE_TOPICS[topic as keyof typeof GUIDE_TOPICS]?.summary ?? "",
          content: text,
        },
        { status: 200, headers: { ...CORS_BASE, ...SEC_HEADERS, "Vary": "Accept", "Cache-Control": "public, max-age=300" } }
      );
    }
    return new Response(isHead ? null : text, { status: 200, headers: MD_HEADERS });
  }

  return null;
}
