export function renderDocsHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Drippy — AI-Native Blood WASM Edge API Docs</title>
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
      <h1>Drippy — AI-Native Edge API</h1>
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
      <div class="btns">
        <button onclick="runDemo('tasks')">GET /v1/tasks?fields=id,title</button>
        <button onclick="runDemo('compact')">Compact + Token Budget</button>
        <button onclick="runDemo('dryrun')">POST ?dry_run=true</button>
        <button onclick="runDemo('heal422')">Self-Healing 422</button>
        <button onclick="runDemo('typo404')">Typo-Healing 404</button>
        <button onclick="runDemo('mcp')">POST /mcp tools/list</button>
        <button onclick="runDemo('approval')">RequiresApproval Guard</button>
      </div>
      <div class="meta" id="meta">Click any scenario above to hit the live Blood WASM Worker.</div>
      <pre id="out">// Response body & X-Drippy-* headers appear here</pre>
    </section>
  </main>
  <script>
    async function loadRoutes() {
      const res = await fetch('/openapi.json');
      const spec = await res.json();
      const el = document.getElementById('routes');
      el.innerHTML = '';
      for (const [path, ops] of Object.entries(spec.paths || {})) {
        for (const [method, op] of Object.entries(ops)) {
          const m = method.toUpperCase();
          const tier = op['x-drippy-safety-tier'] || 'read_only';
          const row = document.createElement('div');
          row.className = 'route';
          row.innerHTML =
            '<div style="display:flex;align-items:center;gap:10px;min-width:0">' +
            '<span class="method ' + m + '">' + m + '</span>' +
            '<div><div style="font-family:var(--mono);font-size:13px;font-weight:600">' + path + '</div>' +
            '<div style="font-size:12px;color:#475569">' + (op.summary || '') + '</div></div></div>' +
            '<span class="tier ' + tier + '">' + tier + '</span>';
          el.appendChild(row);
        }
      }
    }

    async function runDemo(kind) {
      let url = '/v1/tasks?fields=id,title';
      let opts = { method: 'GET', headers: {} };
      if (kind === 'compact') {
        url = '/v1/tasks';
        opts.headers = { 'X-Agent-Format': 'compact', 'X-Token-Budget': '48' };
      } else if (kind === 'dryrun') {
        url = '/v1/tasks?dry_run=true';
        opts = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Agent-Scope': 'standard' },
          body: JSON.stringify({ title: 'Preview zero-side-effect task', priority: 2, owner: 'james', tags: ['dry-run'], max_tokens: 1024 })
        };
      } else if (kind === 'heal422') {
        url = '/v1/tasks';
        opts = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Agent-Scope': 'standard' },
          body: JSON.stringify({ title: 'x', priority: 99, owner: '', tags: [], max_tokens: 8 })
        };
      } else if (kind === 'typo404') {
        url = '/v1/taks';
      } else if (kind === 'mcp') {
        url = '/mcp';
        opts = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 'demo', method: 'tools/list' })
        };
      } else if (kind === 'approval') {
        url = '/v1/agents/execute';
        opts = {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Agent-Scope': 'standard' },
          body: JSON.stringify({ goal: 'Flush edge cache', tool: 'flush_cache', max_steps: 2, cost_cap_cents: 10 })
        };
      }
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

    loadRoutes();
  </script>
</body>
</html>`;
}
