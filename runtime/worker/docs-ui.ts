/**
 * Shared XSS-safe interactive OpenAPI 3.1 / MCP Edge Playground UI.
 * Single source of truth used by both the core Drippy worker and all printed services.
 */

export interface DocsUiOptions {
  serviceName?: string;
  serviceVersion?: string;
  showCoreDemos?: boolean;
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function renderDocsHtml(opts: DocsUiOptions = {}): string {
  const showCore = opts.showCoreDemos ?? !opts.serviceName;
  const heading = opts.serviceName
    ? `${escapeHtml(opts.serviceName)}${opts.serviceVersion ? ` (${escapeHtml(opts.serviceVersion)})` : ""} — Drippy Edge API`
    : "Drippy — AI-Native Edge API";
  const pageTitle = opts.serviceName
    ? `${escapeHtml(opts.serviceName)} — Drippy Docs`
    : "Drippy — AI-Native Blood WASM Edge API Docs";

  const demoButtonsHtml = showCore
    ? `        <button data-demo="tasks">GET /v1/tasks?fields=id,title</button>
        <button data-demo="compact">Compact + Token Budget</button>
        <button data-demo="dryrun">POST ?dry_run=true</button>
        <button data-demo="heal422">Self-Healing 422</button>
        <button data-demo="typo404">Typo-Healing 404</button>
        <button data-demo="mcp">POST /mcp tools/list</button>
        <button data-demo="approval">RequiresApproval Guard</button>`
    : `        <button data-demo="openapi">GET /openapi.json</button>
        <button data-demo="llms">GET /llms.txt</button>
        <button data-demo="mcp">POST /mcp tools/list</button>
        <button data-demo="typo404">Typo-Healing 404</button>`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${pageTitle}</title>
  <style>
    :root {
      --bg: #f6f7f9;
      --surface: #ffffff;
      --ink: #0f172a;
      --muted: #475569;
      --line: #e2e8f0;
      --accent: #0f62fe;
      --ok: #0f766e;
      --warn: #b45309;
      --danger: #be123c;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Helvetica Neue", Arial, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: var(--sans);
      line-height: 1.5;
    }
    header {
      background: var(--surface);
      border-bottom: 1px solid var(--line);
      padding: 20px 28px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
    }
    h1 { margin: 0; font-size: 22px; letter-spacing: -0.02em; }
    .sub { color: var(--muted); font-size: 13px; margin-top: 2px; }
    .pills { display: flex; gap: 8px; flex-wrap: wrap; }
    .pill {
      font-family: var(--mono);
      font-size: 12px;
      padding: 4px 10px;
      border-radius: 999px;
      border: 1px solid var(--line);
      background: #f8fafc;
      color: var(--ink);
      text-decoration: none;
    }
    .pill:hover { border-color: var(--accent); color: var(--accent); }
    main {
      max-width: 1120px;
      margin: 24px auto;
      padding: 0 20px 48px;
      display: grid;
      grid-template-columns: 1.15fr 1fr;
      gap: 20px;
    }
    @media (max-width: 900px) { main { grid-template-columns: 1fr; } }
    .card {
      background: var(--surface);
      border: 1px solid var(--line);
      border-radius: 12px;
      padding: 18px 20px;
    }
    .card h2 { margin: 0 0 12px; font-size: 15px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
    .route {
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 10px 12px;
      margin-bottom: 10px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 10px;
    }
    .method {
      font-family: var(--mono);
      font-size: 11px;
      font-weight: 700;
      padding: 3px 7px;
      border-radius: 6px;
      background: #e0f2fe;
      color: #0369a1;
      min-width: 58px;
      text-align: center;
    }
    .method.POST { background: #dcfce7; color: #15803d; }
    .method.PUT { background: #e0e7ff; color: #3730a3; }
    .method.PATCH { background: #fef3c7; color: #b45309; }
    .method.DELETE { background: #ffe4e6; color: #be123c; }
    .tier {
      font-family: var(--mono);
      font-size: 11px;
      padding: 2px 7px;
      border-radius: 5px;
      border: 1px solid var(--line);
    }
    .tier.requires_approval { border-color: #fda4af; color: var(--danger); background: #fff1f2; }
    .tier.mutating { border-color: #fcd34d; color: var(--warn); background: #fffbeb; }
    .tier.read_only { border-color: #99f6e4; color: var(--ok); background: #f0fdfa; }
    .btns { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
    button {
      border: 1px solid var(--line);
      background: var(--surface);
      color: var(--ink);
      font-family: var(--mono);
      font-size: 12px;
      padding: 7px 11px;
      border-radius: 8px;
      cursor: pointer;
    }
    button:hover { border-color: var(--accent); color: var(--accent); }
    pre {
      background: #0f172a;
      color: #e2e8f0;
      padding: 14px;
      border-radius: 8px;
      overflow-x: auto;
      font-family: var(--mono);
      font-size: 12px;
      margin: 0;
      min-height: 260px;
      max-height: 520px;
    }
    .meta {
      font-family: var(--mono);
      font-size: 11px;
      color: var(--muted);
      margin-bottom: 8px;
      word-break: break-all;
    }
  </style>
</head>
<body>
  <header>
    <div>
      <h1>${heading}</h1>
      <div class="sub">FastAPI-inspired · Compiled from Blood v0.0.25 to WebAssembly · Native Cloudflare Workers</div>
    </div>
    <div class="pills">
      <a class="pill" href="/openapi.json">/openapi.json</a>
      <a class="pill" href="/llms.txt">/llms.txt</a>
      <a class="pill" href="/.well-known/agent.json">/.well-known/agent.json</a>
      <a class="pill" href="/health">/health</a>
    </div>
  </header>
  <main>
    <section class="card">
      <h2>Typed Route Registry (Single Source → OpenAPI + MCP + /llms.txt)</h2>
      <div id="routes">Loading OpenAPI 3.1 from Blood WASM...</div>
    </section>
    <section class="card">
      <h2>AI-Native Edge Playground</h2>
      <div class="btns" id="demo-btns">
${demoButtonsHtml}
      </div>
      <div class="meta" id="meta">Click any scenario or route Try button to hit the live Blood WASM Worker. Supply a Bearer token below for authenticated mutating demos.</div>
      <div style="margin-bottom:10px;display:flex;gap:8px;align-items:center">
        <input id="bearer-token" type="password" placeholder="Optional Bearer token (never hardcoded)" style="flex:1;padding:6px 10px;border:1px solid var(--line);border-radius:8px;font-family:var(--mono);font-size:12px" />
      </div>
      <pre id="out">// Response body &amp; X-Drippy-* headers appear here</pre>
    </section>
  </main>
  <script>
    const ALLOWED_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
    const ALLOWED_TIERS = new Set(['read_only', 'mutating', 'requires_approval']);

    async function invokeUrl(url, opts) {
      const t0 = performance.now();
      const res = await fetch(url, opts);
      const text = await res.text();
      const ms = (performance.now() - t0).toFixed(2);
      const hdrs = {};
      for (const [k, v] of res.headers.entries()) {
        if (k.startsWith('x-drippy-')) hdrs[k] = v;
      }
      document.getElementById('meta').textContent =
        opts.method + ' ' + url + ' -> HTTP ' + res.status + ' (' + ms + 'ms) | ' + JSON.stringify(hdrs);
      try {
        document.getElementById('out').textContent = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        document.getElementById('out').textContent = text;
      }
    }

    function authHeaders() {
      const tokInput = document.getElementById('bearer-token');
      const token = tokInput ? tokInput.value.trim() : '';
      return token ? { 'Authorization': 'Bearer ' + token } : {};
    }

    async function loadRoutes() {
      const res = await fetch('/openapi.json');
      const spec = await res.json();
      const el = document.getElementById('routes');
      el.replaceChildren();
      for (const [path, ops] of Object.entries(spec.paths || {})) {
        for (const [method, op] of Object.entries(ops)) {
          const m = String(method).toUpperCase();
          const safeMethod = ALLOWED_METHODS.has(m) ? m : 'GET';
          const rawTier = String((op && op['x-drippy-safety-tier']) || 'read_only');
          const safeTier = ALLOWED_TIERS.has(rawTier) ? rawTier : 'read_only';

          const row = document.createElement('div');
          row.className = 'route';

          const left = document.createElement('div');
          left.style.cssText = 'display:flex;align-items:center;gap:10px;min-width:0';

          const badge = document.createElement('span');
          badge.className = 'method ' + safeMethod;
          badge.textContent = safeMethod;

          const info = document.createElement('div');
          const pDiv = document.createElement('div');
          pDiv.style.cssText = 'font-family:var(--mono);font-size:13px;font-weight:600';
          pDiv.textContent = String(path);
          const sDiv = document.createElement('div');
          sDiv.style.cssText = 'font-size:12px;color:#475569';
          sDiv.textContent = String((op && op.summary) || '');
          info.append(pDiv, sDiv);
          left.append(badge, info);

          const right = document.createElement('div');
          right.style.cssText = 'display:flex;align-items:center;gap:6px;flex-shrink:0';

          const tierEl = document.createElement('span');
          tierEl.className = 'tier ' + safeTier;
          tierEl.textContent = safeTier;
          right.append(tierEl);

          if (!String(path).includes('{') && (safeMethod === 'GET' || safeMethod === 'POST')) {
            const tryBtn = document.createElement('button');
            tryBtn.textContent = safeMethod === 'GET' ? 'Try' : 'Dry-Run';
            tryBtn.addEventListener('click', () => {
              const target = safeMethod === 'GET' ? String(path) : String(path) + '?dry_run=true';
              const ex = op && op.requestBody && op.requestBody.content && op.requestBody.content['application/json'] && op.requestBody.content['application/json'].example;
              const opts = safeMethod === 'GET'
                ? { method: 'GET', headers: { ...authHeaders() } }
                : { method: safeMethod, headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify(ex || {}) };
              invokeUrl(target, opts);
            });
            right.append(tryBtn);
          }

          row.append(left, right);
          el.appendChild(row);
        }
      }
    }

    async function runDemo(kind) {
      const authHdr = authHeaders();
      let url = '/openapi.json';
      let opts = { method: 'GET', headers: { ...authHdr } };
      if (kind === 'tasks') {
        url = '/v1/tasks?fields=id,title';
      } else if (kind === 'compact') {
        url = '/v1/tasks';
        opts.headers = { ...authHdr, 'X-Agent-Format': 'compact', 'X-Token-Budget': '48' };
      } else if (kind === 'dryrun') {
        url = '/v1/tasks?dry_run=true';
        opts = {
          method: 'POST',
          headers: { ...authHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'Preview zero-side-effect task', priority: 2, owner: 'james', tags: ['dry-run'], max_tokens: 1024 })
        };
      } else if (kind === 'heal422') {
        url = '/v1/tasks?dry_run=true';
        opts = {
          method: 'POST',
          headers: { ...authHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'x', priority: 99, owner: '', tags: [], max_tokens: 8 })
        };
      } else if (kind === 'typo404') {
        url = '/v1/taks';
      } else if (kind === 'llms') {
        url = '/llms.txt';
      } else if (kind === 'mcp') {
        url = '/mcp';
        opts = {
          method: 'POST',
          headers: { ...authHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
        };
      } else if (kind === 'approval') {
        url = '/v1/agents/execute';
        opts = {
          method: 'POST',
          headers: { ...authHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ goal: 'Flush edge cache', tool: 'flush_cache', max_steps: 2, cost_cap_cents: 10 })
        };
      }
      await invokeUrl(url, opts);
    }

    document.getElementById('demo-btns').addEventListener('click', (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('button[data-demo]') : null;
      if (btn) runDemo(btn.getAttribute('data-demo'));
    });

    loadRoutes();
  </script>
</body>
</html>`;
}
