import {
  BLOOD_VERSION,
  BLOODWORKER_ORIGIN,
  BLOODWORKER_VERSION,
  GUIDE_TOPICS,
  GUIDE_TOPIC_NAMES,
  renderGuideList,
  renderGuideTopic,
  renderInstallSh,
  renderLlmsFullTxt,
  renderSkillMd,
  renderSpecMd,
} from "../../cli/guides.mjs";

const CORS_BASE: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, X-Token-Budget, X-Agent-Format, X-BloodWorker-Dry-Run, X-BloodWorker-Simulate, Idempotency-Key, X-Approval-Token",
};

const DISCOVERY_LINK_HEADER = [
  '</llms.txt>; rel="alternate"; type="text/markdown"',
  '</llms-full.txt>; rel="alternate"; type="text/markdown"',
  '</spec.md>; rel="describedby"; type="text/markdown"',
  '</migration.md>; rel="alternate"; type="text/markdown"',
  '</skill.md>; rel="alternate"; type="text/markdown"',
  '</openapi.json>; rel="service-desc"; type="application/openapi+json"',
  '</.well-known/agent.json>; rel="service-meta"; type="application/json"',
].join(", ");

const LLMS_FULL_BYTES = new TextEncoder().encode(renderLlmsFullTxt());
const SPEC_MD_BYTES = new TextEncoder().encode(renderSpecMd());
const MIGRATION_MD_BYTES = new TextEncoder().encode(renderGuideTopic("migration"));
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
  "Link": DISCOVERY_LINK_HEADER,
  "X-BloodWorker-Engine": `blood-wasm-${BLOOD_VERSION}`,
});

const SH_HEADERS = new Headers({
  ...CORS_BASE,
  ...SEC_HEADERS,
  "Content-Type": "text/x-shellscript; charset=utf-8",
  "Cache-Control": "public, max-age=300",
  "X-BloodWorker-Engine": `blood-wasm-${BLOOD_VERSION}`,
});

const HOME_HEADERS = new Headers({
  ...CORS_BASE,
  ...SEC_HEADERS,
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "public, max-age=300",
  "Vary": "Accept, Host",
  "Link": DISCOVERY_LINK_HEADER,
  "X-BloodWorker-Engine": `blood-wasm-${BLOOD_VERSION}`,
  "X-BloodWorker-Route": "home",
});

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeJsonInScript(s: string): string {
  return JSON.stringify(s).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

export function renderLandingHtml(origin: string): string {
  const canonicalOrigin = (origin || BLOODWORKER_ORIGIN).replace(/\/+$/, "");
  const safeOrigin = escapeHtml(canonicalOrigin);
  const codespacesUrl = "https://github.com/codespaces/new?hide_repo_select=true&repo=JamesFincher/bloodworker";
  const agentPromptText = `Read ${canonicalOrigin}/llms-full.txt to learn Blood ${BLOOD_VERSION} and BloodWorker ${BLOODWORKER_VERSION} from a clean spec with zero legacy training drift, then scaffold, verify, and deploy a Cloudflare Workers backend.`;
  const installCmdText = `curl -fsSL ${canonicalOrigin}/install.sh | sh\nexport PATH="$HOME/.bloodworker/bin:$HOME/.blood/bin:$PATH"\n\nbloodworker doctor --smoke\nbloodworker print api my-notes --name my-notes && bloodworker verify my-notes`;
  const devcontainerText = `# Zero host toolchain: verify inside the prebuilt Blood + wasm-ld + workerd container\nbloodworker --docker verify my-notes\n\n# .devcontainer/devcontainer.json (VS Code, Cursor, or GitHub Codespaces)\n{\n  "name": "BloodWorker",\n  "image": "ghcr.io/jamesfincher/bloodworker:v${BLOODWORKER_VERSION}"\n}`;
  const mcpConfigText = `{\n  "mcpServers": {\n    "bloodworker": {\n      "command": "bloodworker",\n      "args": ["mcp"]\n    }\n  }\n}`;

  const defaultOverviewPreview = escapeHtml(renderGuideTopic("overview").slice(0, 2400));

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>BloodWorker: Routes, Auth, and Bindings in One Blood File</title>
  <meta name="description" content="Keep routing, schema validation, zero-trust auth, and Cloudflare bindings in one verifiable Blood ${BLOOD_VERSION} file compiled to zero-import WebAssembly. Free of legacy training-data drift so any AI agent learns cleanly in one fetch at bloodworker.dev." />
  <link rel="canonical" href="${safeOrigin}/" />
  <link rel="alternate" type="text/markdown" href="/llms.txt" title="BloodWorker AI Agent Index (llms.txt)" />
  <link rel="alternate" type="text/markdown" href="/llms-full.txt" title="Complete Blood ${BLOOD_VERSION} and BloodWorker Manual (llms-full.txt)" />
  <link rel="preconnect" href="https://fonts.googleapis.com" />
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
  <link href="https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&family=Space+Grotesk:wght@400;500;600;700&display=swap" rel="stylesheet" />
  <style>
    :root {
      --bg: #0a090a;
      --surface: #131113;
      --well: #1a1618;
      --ink: #f6f2ef;
      --muted: #a79e9d;
      --line: rgba(255, 245, 243, 0.11);
      --line-strong: rgba(255, 245, 243, 0.22);
      --accent: #e63329;
      --accent-bg: #c8231b;
      --accent-bg-hover: #df2b22;
      --accent-ink: #ff6b5b;
      --flare: #f97316;
      --ok: #34d399;
      --font-sans: "Space Grotesk", -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
      --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
      --text-heading: clamp(1.75rem, 3.1vw, 2.35rem);
      --text-body: 1.0625rem;
      --text-sm: 0.875rem;
      --ease: cubic-bezier(0.22, 1, 0.36, 1);
      --max: 1120px;
    }

    *, *::before, *::after { box-sizing: border-box; }
    html { scroll-behavior: smooth; background: var(--bg); }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: var(--font-sans);
      font-size: var(--text-body);
      line-height: 1.58;
      font-variant-numeric: tabular-nums;
      -webkit-font-smoothing: antialiased;
      overflow-x: hidden;
    }

    a {
      color: inherit;
      transition: color 180ms var(--ease), border-color 180ms var(--ease);
    }

    .container {
      width: 100%;
      max-width: var(--max);
      margin: 0 auto;
      padding: 0 24px;
    }

    /* Sticky Borderless Top Navigation */
    .site-header {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      z-index: 40;
      padding: 18px 0;
      background: transparent;
      border-bottom: 1px solid transparent;
      transition: background-color 200ms var(--ease), border-color 200ms var(--ease), backdrop-filter 200ms var(--ease);
    }
    .site-header.scrolled {
      background: rgba(10, 9, 10, 0.88);
      border-bottom-color: var(--line);
      backdrop-filter: blur(14px);
    }
    .nav-inner {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 20px;
    }
    .brand {
      display: inline-flex;
      align-items: center;
      gap: 11px;
      text-decoration: none;
      color: var(--ink);
      font-weight: 700;
      font-size: 1.25rem;
      letter-spacing: -0.03em;
      white-space: nowrap;
      flex-shrink: 0;
    }
    .brand-mark {
      width: 26px;
      height: 26px;
      display: block;
      flex-shrink: 0;
    }
    .brand-tld {
      color: var(--accent-ink);
      font-weight: 600;
    }
    .nav-links {
      display: flex;
      align-items: center;
      gap: 24px;
      font-size: var(--text-sm);
      color: var(--muted);
      white-space: nowrap;
    }
    .nav-links a {
      text-decoration: none;
      padding: 4px 0;
    }
    .nav-links a:hover,
    .nav-links a:focus-visible {
      color: var(--ink);
      outline: none;
    }
    .nav-links a.nav-agent {
      font-family: var(--font-mono);
      color: var(--accent-ink);
    }
    .nav-links a.nav-agent:hover {
      color: var(--ink);
    }

    /* Full-Bleed Atmospheric Hero (y = 0) */
    .hero {
      position: relative;
      padding: 120px 0 88px;
      overflow: hidden;
      background:
        radial-gradient(62% 48% at 50% 0%, rgba(230, 51, 41, 0.24) 0%, rgba(249, 115, 22, 0.08) 42%, rgba(10, 9, 10, 0) 76%),
        radial-gradient(40% 35% at 84% 12%, rgba(249, 115, 22, 0.10) 0%, rgba(10, 9, 10, 0) 70%),
        var(--bg);
      border-bottom: 1px solid var(--line);
    }
    .hero-canvas {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      opacity: 0.48;
    }
    .hero-content {
      position: relative;
      z-index: 2;
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
    }
    .hero h1 {
      margin: 0;
      max-width: 22ch;
      font-size: clamp(3.0rem, 6.2vw, 5.6rem);
      font-weight: 700;
      line-height: 0.96;
      letter-spacing: -0.04em;
      text-wrap: balance;
      color: var(--ink);
    }
    .hero-sub {
      margin: 24px 0 30px;
      max-width: 58ch;
      font-size: var(--text-body);
      color: var(--muted);
    }
    .primary-cta {
      appearance: none;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: var(--accent-bg);
      color: #ffffff;
      font-family: var(--font-sans);
      font-size: var(--text-body);
      font-weight: 600;
      letter-spacing: -0.01em;
      padding: 13px 24px;
      border-radius: 8px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 10px;
      transition: background-color 180ms var(--ease), transform 180ms var(--ease), border-color 180ms var(--ease);
    }
    .primary-cta:hover {
      background: var(--accent-bg-hover);
      transform: translateY(-1px);
    }
    .primary-cta:active {
      transform: translateY(0);
    }
    .primary-cta:focus-visible {
      outline: 2px solid var(--accent-ink);
      outline-offset: 3px;
    }

    /* Interactive Agent Onboarding Workbench (Above the Fold) */
    .workbench {
      width: 100%;
      max-width: 980px;
      margin: 44px auto 0;
      text-align: left;
      background: rgba(19, 17, 19, 0.92);
      border: 1px solid var(--line-strong);
      border-radius: 12px;
      overflow: hidden;
      box-shadow: 0 28px 80px rgba(0, 0, 0, 0.52);
    }
    .workbench-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      padding: 12px 16px;
      border-bottom: 1px solid var(--line);
      background: rgba(26, 22, 24, 0.86);
      flex-wrap: wrap;
    }
    .segmented {
      display: inline-flex;
      align-items: center;
      background: var(--bg);
      border: 1px solid var(--line);
      border-radius: 8px;
      padding: 3px;
      gap: 2px;
      max-width: 100%;
      overflow-x: auto;
    }
    .segmented [role="tab"] {
      appearance: none;
      border: 0;
      background: transparent;
      color: var(--muted);
      font-family: var(--font-sans);
      font-size: var(--text-sm);
      font-weight: 500;
      padding: 7px 14px;
      border-radius: 6px;
      cursor: pointer;
      white-space: nowrap;
      transition: color 160ms var(--ease), background-color 160ms var(--ease);
    }
    .segmented [role="tab"]:hover {
      color: var(--ink);
    }
    .segmented [role="tab"][aria-selected="true"] {
      background: var(--well);
      color: var(--ink);
      box-shadow: inset 0 0 0 1px var(--line-strong);
    }
    .segmented [role="tab"]:focus-visible {
      outline: 2px solid var(--accent-ink);
      outline-offset: -2px;
    }
    .copy-inline {
      appearance: none;
      background: transparent;
      border: 1px solid var(--line-strong);
      color: var(--ink);
      font-family: var(--font-mono);
      font-size: var(--text-sm);
      padding: 6px 12px;
      border-radius: 6px;
      cursor: pointer;
      transition: border-color 160ms var(--ease), color 160ms var(--ease), background-color 160ms var(--ease);
    }
    .copy-inline:hover {
      border-color: var(--accent-ink);
      color: var(--accent-ink);
    }
    .copy-inline.copied {
      border-color: var(--ok);
      color: var(--ok);
    }
    .workbench-panel {
      padding: 20px 22px 22px;
    }
    .workbench-panel[hidden] {
      display: none;
    }
    .code-well {
      margin: 0;
      padding: 16px 18px;
      background: #080708;
      border: 1px solid var(--line);
      border-radius: 8px;
      font-family: var(--font-mono);
      font-size: var(--text-sm);
      line-height: 1.62;
      color: var(--ink);
      overflow-x: auto;
      white-space: pre;
    }
    .code-well.wrap-prompt {
      white-space: pre-wrap;
      word-break: break-word;
    }
    .endpoint-strip {
      margin-top: 16px;
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      border-top: 1px solid var(--line);
    }
    .endpoint-strip.cols-2 {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
    .endpoint-link,
    .endpoint-item {
      display: block;
      padding: 14px 12px 2px 0;
      text-decoration: none;
      border-right: 1px solid transparent;
    }
    .endpoint-path {
      display: block;
      font-family: var(--font-mono);
      font-size: var(--text-sm);
      font-weight: 500;
      color: var(--accent-ink);
    }
    .endpoint-desc {
      display: block;
      margin-top: 3px;
      font-size: var(--text-sm);
      color: var(--muted);
    }
    .endpoint-link:hover .endpoint-path {
      color: var(--ink);
    }

    /* Sections Below the Fold */
    section.band {
      padding: 96px 0;
      border-bottom: 1px solid var(--line);
    }
    section.band.tinted {
      background: linear-gradient(180deg, rgba(19, 17, 19, 0.72) 0%, rgba(10, 9, 10, 0.96) 100%);
    }
    h2 {
      margin: 0;
      font-size: var(--text-heading);
      font-weight: 700;
      line-height: 1.1;
      letter-spacing: -0.03em;
      color: var(--ink);
    }
    h3 {
      margin: 0 0 8px;
      font-size: var(--text-body);
      font-weight: 600;
      color: var(--ink);
      letter-spacing: -0.01em;
    }
    p {
      margin: 0;
      font-size: var(--text-body);
      color: var(--muted);
      max-width: 62ch;
    }
    code {
      font-family: var(--font-mono);
      font-size: 0.9em;
      color: var(--ink);
    }

    /* Asymmetric Editorial Split: Single-File Blood to Edge Stack */
    .split-grid {
      display: grid;
      grid-template-columns: minmax(0, 0.82fr) minmax(0, 1.38fr);
      gap: 44px;
      align-items: start;
    }
    .split-copy p {
      margin-top: 18px;
    }
    .feature-list {
      list-style: none;
      margin: 28px 0 0;
      padding: 0;
      border-top: 1px solid var(--line);
    }
    .feature-list li {
      padding: 16px 0;
      border-bottom: 1px solid var(--line);
      font-size: var(--text-body);
      color: var(--muted);
    }
    .feature-list strong {
      color: var(--ink);
      font-weight: 600;
    }
    .code-stage {
      background: var(--surface);
      border: 1px solid var(--line-strong);
      border-radius: 12px;
      overflow: hidden;
    }
    .code-stage-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 12px 16px;
      border-bottom: 1px solid var(--line);
      background: var(--well);
      flex-wrap: wrap;
    }
    .stage-pre {
      margin: 0;
      padding: 20px 22px;
      background: #080708;
      font-family: var(--font-mono);
      font-size: var(--text-sm);
      line-height: 1.62;
      color: var(--ink);
      overflow-x: auto;
      min-height: 360px;
    }
    .stage-pre[hidden] { display: none; }
    .tok-dir { color: var(--accent-ink); }
    .tok-kw { color: #fb923c; }
    .tok-str { color: #a7f3d0; }
    .tok-ok { color: var(--ok); }
    .tok-dim { color: var(--muted); }

    /* Live Agent Manual Inspector */
    .inspector-head {
      display: flex;
      justify-content: space-between;
      align-items: flex-end;
      gap: 24px;
      flex-wrap: wrap;
      margin-bottom: 32px;
    }
    .inspector-head p {
      margin-top: 12px;
    }
    .inspector-shell {
      display: grid;
      grid-template-columns: 240px minmax(0, 1fr);
      border: 1px solid var(--line-strong);
      border-radius: 12px;
      overflow: hidden;
      background: var(--surface);
    }
    .topic-rail {
      border-right: 1px solid var(--line);
      background: var(--well);
      padding: 12px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .topic-item {
      appearance: none;
      width: 100%;
      text-align: left;
      background: transparent;
      border: 0;
      color: var(--muted);
      font-family: var(--font-mono);
      font-size: var(--text-sm);
      padding: 9px 12px;
      border-radius: 6px;
      cursor: pointer;
      display: flex;
      justify-content: space-between;
      align-items: center;
      transition: background-color 160ms var(--ease), color 160ms var(--ease);
    }
    .topic-item:hover {
      color: var(--ink);
      background: rgba(255, 245, 243, 0.04);
    }
    .topic-item[aria-selected="true"] {
      background: rgba(230, 51, 41, 0.16);
      color: var(--ink);
      box-shadow: inset 2px 0 0 var(--accent);
    }
    .topic-select-wrap {
      display: none;
      padding: 12px 14px;
      border-bottom: 1px solid var(--line);
      background: var(--well);
    }
    .topic-select {
      width: 100%;
      background: var(--bg);
      color: var(--ink);
      border: 1px solid var(--line-strong);
      border-radius: 6px;
      padding: 10px 12px;
      font-family: var(--font-mono);
      font-size: var(--text-sm);
    }
    .inspector-viewer {
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .inspector-meta {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      padding: 12px 18px;
      border-bottom: 1px solid var(--line);
      font-family: var(--font-mono);
      font-size: var(--text-sm);
      color: var(--muted);
      flex-wrap: wrap;
    }
    .inspector-meta a {
      color: var(--accent-ink);
      text-decoration: none;
    }
    .inspector-meta a:hover {
      color: var(--ink);
    }
    .inspector-pre {
      margin: 0;
      padding: 20px 22px;
      background: #080708;
      color: var(--ink);
      font-family: var(--font-mono);
      font-size: var(--text-sm);
      line-height: 1.6;
      height: 410px;
      overflow: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }

    /* Measured Proof Table & Architectural Pillars */
    .proof-intro {
      margin-top: 14px;
      margin-bottom: 36px;
    }
    .table-wrap {
      width: 100%;
      overflow-x: auto;
      border-top: 1px solid var(--line-strong);
    }
    table.bench-table {
      width: 100%;
      border-collapse: collapse;
      text-align: left;
      font-size: var(--text-sm);
    }
    .bench-table th,
    .bench-table td {
      padding: 15px 14px 15px 0;
      border-bottom: 1px solid var(--line);
      vertical-align: top;
    }
    .bench-table th {
      font-weight: 600;
      color: var(--ink);
      white-space: nowrap;
    }
    .bench-table td {
      color: var(--muted);
    }
    .bench-table td.metric-name {
      color: var(--ink);
      font-weight: 500;
    }
    .bench-table td.bw-val {
      font-family: var(--font-mono);
      color: var(--ink);
      font-weight: 600;
    }
    .bench-table td.num {
      font-family: var(--font-mono);
    }
    .bench-table td.pass-cell {
      font-family: var(--font-mono);
      color: var(--ok);
      font-weight: 600;
    }

    .pillars {
      margin-top: 64px;
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 36px;
    }
    .pillar {
      padding-top: 22px;
      border-top: 1px solid var(--line-strong);
    }
    .pillar p {
      font-size: var(--text-body);
    }

    /* Closing Handoff & Footer */
    .closing {
      padding: 96px 0 88px;
      text-align: center;
      background:
        radial-gradient(58% 72% at 50% 100%, rgba(230, 51, 41, 0.20) 0%, rgba(10, 9, 10, 0) 72%),
        var(--bg);
      border-bottom: 1px solid var(--line);
    }
    .closing p {
      margin: 16px auto 28px;
      max-width: 52ch;
    }
    footer.site-footer {
      padding: 36px 0 56px;
      font-size: var(--text-sm);
      color: var(--muted);
    }
    .footer-inner {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 20px;
      flex-wrap: wrap;
    }
    .footer-links {
      display: flex;
      gap: 20px;
      flex-wrap: wrap;
      font-family: var(--font-mono);
    }
    .footer-links a {
      text-decoration: none;
      color: var(--muted);
    }
    .footer-links a:hover {
      color: var(--accent-ink);
    }

    /* Subtle Reveal */
    @keyframes rise {
      from { opacity: 0; transform: translateY(10px); }
      to { opacity: 1; transform: translateY(0); }
    }
    .hero-content > * {
      animation: rise 480ms var(--ease) backwards;
    }
    .hero-content > *:nth-child(2) { animation-delay: 70ms; }
    .hero-content > *:nth-child(3) { animation-delay: 130ms; }
    .hero-content > *:nth-child(4) { animation-delay: 190ms; }

    @media (prefers-reduced-motion: reduce) {
      html { scroll-behavior: auto; }
      .hero-content > * { animation: none; }
      *, *::before, *::after { transition-duration: 0.01ms !important; }
    }

    @media (max-width: 960px) {
      .split-grid { grid-template-columns: 1fr; gap: 36px; }
      .endpoint-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .pillars { grid-template-columns: 1fr; gap: 28px; }
      .inspector-shell { grid-template-columns: 1fr; }
      .topic-rail { display: none; }
      .topic-select-wrap { display: block; }
    }

    @media (max-width: 640px) {
      .container { padding: 0 18px; }
      .site-header { padding: 14px 0; }
      .brand { font-size: 1.125rem; gap: 8px; }
      .nav-links { gap: 14px; }
      .nav-links .hide-sm { display: none; }
      .hero { padding: 94px 0 56px; }
      .hero h1 { font-size: clamp(2.35rem, 10.2vw, 3.2rem); }
      .workbench { margin-top: 28px; }
      .workbench-bar { padding: 12px; gap: 10px; }
      .segmented {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        width: 100%;
        overflow: visible;
      }
      .segmented [role="tab"] {
        padding: 8px 10px;
        text-align: center;
      }
      .workbench-panel { padding: 14px; }
      .endpoint-strip,
      .endpoint-strip.cols-2 { grid-template-columns: 1fr; }
      section.band { padding: 64px 0; }
      .closing { padding: 68px 0 60px; }
    }
  </style>
</head>
<body>
  <header class="site-header" id="site-header">
    <div class="container nav-inner">
      <a class="brand" href="/">
        <svg class="brand-mark" viewBox="0 0 32 32" fill="none" aria-hidden="true">
          <path d="M16 2.5L29 16L16 29.5L3 16L16 2.5Z" stroke="#E63329" stroke-width="2" fill="rgba(230,51,41,0.14)" />
          <path d="M7.5 16H12L14.5 10.5L17.5 21.5L20 16H24.5" stroke="#F6F2EF" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
        <span>BloodWorker<span class="brand-tld">.dev</span></span>
      </a>
      <nav class="nav-links" aria-label="Primary navigation">
        <a href="#onboard" class="hide-sm">Agent guide</a>
        <a href="#architecture" class="hide-sm">Architecture</a>
        <a href="#manual" class="hide-sm">Manual</a>
        <a href="#benchmarks" class="hide-sm">Benchmarks</a>
        <a href="/spec.md" class="hide-sm">Spec</a>
        <a href="/docs">Docs</a>
        <a href="/llms-full.txt" class="nav-agent">/llms-full.txt</a>
      </nav>
    </div>
  </header>

  <main>
    <section class="hero" id="onboard">
      <svg class="hero-canvas" viewBox="0 0 1440 720" preserveAspectRatio="xMidYMin slice" aria-hidden="true">
        <defs>
          <linearGradient id="bw-artery" x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stop-color="#E63329" stop-opacity="0" />
            <stop offset="32%" stop-color="#E63329" stop-opacity="0.65" />
            <stop offset="68%" stop-color="#F97316" stop-opacity="0.55" />
            <stop offset="100%" stop-color="#F97316" stop-opacity="0" />
          </linearGradient>
        </defs>
        <g stroke="rgba(255,245,243,0.05)" stroke-width="1">
          <line x1="0" y1="120" x2="1440" y2="120" />
          <line x1="0" y1="240" x2="1440" y2="240" />
          <line x1="0" y1="360" x2="1440" y2="360" />
          <line x1="0" y1="480" x2="1440" y2="480" />
          <line x1="240" y1="0" x2="240" y2="720" />
          <line x1="480" y1="0" x2="480" y2="720" />
          <line x1="720" y1="0" x2="720" y2="720" />
          <line x1="960" y1="0" x2="960" y2="720" />
          <line x1="1200" y1="0" x2="1200" y2="720" />
        </g>
        <path d="M-40 285 C 240 285, 340 165, 580 215 C 820 265, 980 110, 1480 175" stroke="url(#bw-artery)" stroke-width="1.6" fill="none" />
        <path d="M-40 318 C 280 318, 420 205, 670 250 C 900 292, 1080 155, 1480 205" stroke="url(#bw-artery)" stroke-width="1" opacity="0.55" fill="none" />
      </svg>

      <div class="container hero-content">
        <h1>Routes, auth, and bindings in one Blood file.</h1>
        <p class="hero-sub">
          Routing, schema validation, zero-trust auth, and Cloudflare bindings live in one verifiable file, with zero legacy training drift so agents learn in one fetch.
        </p>
        <button type="button" class="primary-cta" id="hero-copy-prompt">
          Copy agent onboarding prompt
        </button>

        <div class="workbench" aria-label="Agent onboarding and installation workbench">
          <div class="workbench-bar">
            <div class="segmented" role="tablist" aria-label="Onboarding method">
              <button type="button" role="tab" id="tab-agent" aria-controls="panel-agent" aria-selected="true">Point your agent</button>
              <button type="button" role="tab" id="tab-cli" aria-controls="panel-cli" aria-selected="false">Install CLI</button>
              <button type="button" role="tab" id="tab-devcontainer" aria-controls="panel-devcontainer" aria-selected="false">DevContainer</button>
              <button type="button" role="tab" id="tab-mcp" aria-controls="panel-mcp" aria-selected="false">Connect MCP</button>
            </div>
            <button type="button" class="copy-inline" id="workbench-copy">Copy snippet</button>
          </div>

          <div class="workbench-panel" role="tabpanel" id="panel-agent" aria-labelledby="tab-agent">
            <pre class="code-well wrap-prompt" id="code-agent">${escapeHtml(agentPromptText)}</pre>
            <div class="endpoint-strip">
              <a class="endpoint-link" href="/llms-full.txt">
                <span class="endpoint-path">/llms-full.txt</span>
                <span class="endpoint-desc">Full Blood + BloodWorker manual</span>
              </a>
              <a class="endpoint-link" href="/spec.md">
                <span class="endpoint-path">/spec.md</span>
                <span class="endpoint-desc">Canonical v${BLOODWORKER_VERSION} specification</span>
              </a>
              <a class="endpoint-link" href="/skill.md">
                <span class="endpoint-path">/skill.md</span>
                <span class="endpoint-desc">Drop-in coding agent skill</span>
              </a>
              <a class="endpoint-link" href="/.well-known/agent.json">
                <span class="endpoint-path">/.well-known/agent.json</span>
                <span class="endpoint-desc">Machine-readable agent card</span>
              </a>
            </div>
          </div>

          <div class="workbench-panel" role="tabpanel" id="panel-cli" aria-labelledby="tab-cli" hidden>
            <pre class="code-well" id="code-cli">${escapeHtml(installCmdText)}</pre>
            <div class="endpoint-strip cols-2">
              <a class="endpoint-link" href="/install.sh">
                <span class="endpoint-path">/install.sh</span>
                <span class="endpoint-desc">Pinned release installer with zero false wrangler ENOENT on first verify</span>
              </a>
              <a class="endpoint-link" href="/skill.md">
                <span class="endpoint-path">--install-skill</span>
                <span class="endpoint-desc">Installs ~/.agents/skills/bloodworker/SKILL.md alongside the CLI</span>
              </a>
            </div>
          </div>

          <div class="workbench-panel" role="tabpanel" id="panel-devcontainer" aria-labelledby="tab-devcontainer" hidden>
            <pre class="code-well" id="code-devcontainer">${escapeHtml(devcontainerText)}</pre>
            <div class="endpoint-strip cols-2">
              <a class="endpoint-link" href="${escapeHtml(codespacesUrl)}" target="_blank" rel="noopener noreferrer">
                <span class="endpoint-path">Open in GitHub Codespaces</span>
                <span class="endpoint-desc">1-click workspace with Blood ${BLOOD_VERSION}, wasm-ld, Node 22, and workerd</span>
              </a>
              <a class="endpoint-link" href="/guide/verify">
                <span class="endpoint-path">bloodworker --docker</span>
                <span class="endpoint-desc">Run verify and build in Docker with zero host toolchain setup</span>
              </a>
            </div>
          </div>

          <div class="workbench-panel" role="tabpanel" id="panel-mcp" aria-labelledby="tab-mcp" hidden>
            <pre class="code-well" id="code-mcp">${escapeHtml(mcpConfigText)}</pre>
            <div class="endpoint-strip cols-2">
              <div class="endpoint-item">
                <span class="endpoint-path">14 bloodworker.* tools</span>
                <span class="endpoint-desc">print, build, verify, doctor, diff, deploy, secrets, dlq_triage, replay, plan, capabilities, diagnose, scenario_run, release_check</span>
              </div>
              <div class="endpoint-item">
                <span class="endpoint-path">bloodworker:// resources</span>
                <span class="endpoint-desc">bloodworker://llms-full, bloodworker://spec, bloodworker://skill, and bloodworker://guide/*</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>

    <section class="band" id="architecture">
      <div class="container split-grid">
        <div class="split-copy">
          <h2>One file for routes, auth, and bindings</h2>
          <p>
            Every BloodWorker service starts as a single valid Blood ${BLOOD_VERSION} file. Routes, schema validation, zero-trust auth, D1 tables, R2 binary streams, KV caches, Durable Object shards, and MCP tools compile together into one zero-import WebAssembly module.
          </p>
          <ul class="feature-list">
            <li><strong>Clean-slate spec for AI agents:</strong> Free of conflicting legacy versions in training corpora, coding agents learn the complete Blood ${BLOOD_VERSION} and BloodWorker v${BLOODWORKER_VERSION} contract from one live document.</li>
            <li><strong>Co-located Cloudflare primitives &amp; Verified Fabric:</strong> Declare D1, R2, KV, Queues with DLQ, Workers AI, Vectorize, sharded SQLite Durable Objects, and verified multi-Worker RPC workflows (<code>@bloodworker.workflow</code> + closed <code>outcome</code> discriminants + explicit <code>unknown</code> reconciliation) inline beside handlers.</li>
            <li><strong>Automatic contracts and zero-rebuild promotion:</strong> OpenAPI 3.1, <code>/llms.txt</code>, Remote MCP OAuth 2.1, typed SDKs, self-healing 422 repair patches, dual Blood <code>pkg/verify</code> + <code>workerd</code> fault-schedule proofs, and Ed25519-signed <code>--verified-run</code> promotion emit directly from compiled WASM.</li>
          </ul>
        </div>

        <div class="code-stage">
          <div class="code-stage-head">
            <div class="segmented" role="tablist" aria-label="Example source files">
              <button type="button" role="tab" id="code-tab-service" aria-controls="code-panel-service" aria-selected="true">service.blood</button>
              <button type="button" role="tab" id="code-tab-fabric" aria-controls="code-panel-fabric" aria-selected="false">fabric.blood</button>
              <button type="button" role="tab" id="code-tab-verify" aria-controls="code-panel-verify" aria-selected="false">doctor + verify</button>
            </div>
            <a href="/spec.md" style="font-family:var(--font-mono);font-size:var(--text-sm);color:var(--accent-ink);text-decoration:none">Read v${BLOODWORKER_VERSION} spec</a>
          </div>

          <pre class="stage-pre" role="tabpanel" id="code-panel-service" aria-labelledby="code-tab-service"><span class="tok-kw">namespace</span> notes_api

<span class="tok-dir">// @bloodworker.service name="notes-api" auth="required" cors="*"</span>
<span class="tok-dir">// @bloodworker.auth jwks="https://clerk.example.com/.well-known/jwks.json"</span>
<span class="tok-dir">// @bloodworker.table name="notes" scope="global" fields="id:str,org_id:str,title:str"</span>

<span class="tok-dir">/// @bloodworker.route GET /v1/orgs/{org_id}/notes tier="read_only"</span>
<span class="tok-dir">/// @bloodworker.needs cf.Db</span>
<span class="tok-kw">pub fn</span> handle_list_notes(ctx: BwCtx) -&gt; BwResp {
    <span class="tok-kw">let</span> org = ctx.path_param(<span class="tok-str">"org_id"</span>) ?? <span class="tok-str">""</span>
    <span class="tok-kw">let</span> caller = ctx.org_id() ?? <span class="tok-str">""</span>
    <span class="tok-kw">if</span> caller.is_empty() || caller != org {
        <span class="tok-kw">return</span> bw_error(403u16, <span class="tok-str">"Cross-org access denied"</span>)
    }
    <span class="tok-kw">if</span> ctx.step == 0u8 {
        <span class="tok-kw">return</span> bw_await(bw_db_select(
            <span class="tok-str">"notes"</span>,
            <span class="tok-str">"{\\"org_id\\":\\"\${bw_json_escape(org)}\\"}"</span>,
            <span class="tok-str">"id DESC"</span>,
            50u32
        ))
    }
    <span class="tok-kw">let</span> rows = ctx.effect_result(0u64) ?? <span class="tok-str">"[]"</span>
    <span class="tok-kw">let</span> safe = bw_json_escape(org)
    bw_json(200u16, <span class="tok-str">"{\\"org\\":\\"\${safe}\\",\\"notes\\":\${rows}}"</span>)
}

<span class="tok-dir">/// @bloodworker.route POST /v1/notes tier="mutating"</span>
<span class="tok-dir">/// @bloodworker.needs cf.Db</span>
<span class="tok-dir">/// @bloodworker.validate title:str(2..120)</span>
<span class="tok-dir">/// @bloodworker.example {"title":"Ship on bloodworker.dev"}</span>
<span class="tok-kw">pub fn</span> handle_create_note(ctx: BwCtx) -&gt; BwResp {
    <span class="tok-kw">if</span> ctx.step == 0u8 {
        <span class="tok-kw">let</span> t = bw_json_escape(bw_json_str(ctx.body, <span class="tok-str">"title"</span>) ?? <span class="tok-str">""</span>)
        <span class="tok-kw">let</span> o = bw_json_escape(ctx.org_id() ?? ctx.principal)
        <span class="tok-kw">let</span> row = <span class="tok-str">"{\\"org_id\\":\\"\${o}\\",\\"title\\":\\"\${t}\\"}"</span>
        <span class="tok-kw">return</span> bw_await(bw_db_insert(<span class="tok-str">"notes"</span>, row))
    }
    bw_json(201u16, ctx.effect_result(0u64) ?? <span class="tok-str">"{}"</span>)
}</pre>

          <pre class="stage-pre" role="tabpanel" id="code-panel-fabric" aria-labelledby="code-tab-fabric" hidden><span class="tok-kw">namespace</span> acme_commerce

<span class="tok-dir">// @bloodworker.fabric name="acme-commerce" version="${BLOODWORKER_VERSION}" profile="verified" tenant_key="tenant_id"</span>
<span class="tok-dir">// @bloodworker.service_ref name="inventory" path="./services/inventory"</span>
<span class="tok-dir">// @bloodworker.service_ref name="billing"   path="./services/billing"</span>
<span class="tok-dir">// @bloodworker.service_ref name="gateway"   path="./services/gateway" public_prefix="/v1/orders"</span>

<span class="tok-dir">// Zero-hop WorkerEntrypoint RPC edges with signed capability budgets</span>
<span class="tok-dir">// @bloodworker.edge from="gateway" to="inventory" via="rpc" scopes="read_only,mutating"</span>
<span class="tok-dir">// @bloodworker.edge from="gateway" to="billing"   via="rpc" scopes="read_only,mutating"</span>

<span class="tok-dir">// Closed-outcome Verified Fabric workflow with bounded retries &amp; unknown reconciliation</span>
<span class="tok-dir">// @bloodworker.workflow id="checkout" service="gateway" max_mutating_attempts=3 max_lookup_attempts=2 initial="pending" key="tenant_id,request_id" terminal="committed,released,rejected" recovery="review"</span>
<span class="tok-dir">// @bloodworker.transition id="reserve" from="pending"     call="inventory.reserve" outcomes="ok:held,denied:rejected,unknown:reconciling"</span>
<span class="tok-dir">// @bloodworker.transition id="charge"  from="held"        call="billing.charge"    outcomes="ok:committed,denied:releasing,unknown:reconciling"</span>
<span class="tok-dir">// @bloodworker.transition id="release" from="releasing"   call="inventory.release" outcomes="ok:released,unknown:reconciling"</span>
<span class="tok-dir">// @bloodworker.transition id="lookup"  from="reconciling" call="billing.lookup"    outcomes="committed:committed,held:releasing,released:released,rejected:rejected,unknown:review"</span>
<span class="tok-dir">// @bloodworker.obligation id="ORD-01" subject="checkout" oracle="single_commit" evidence="bounded_model,workerd,persisted_state,mutation"</span>

<span class="tok-kw">pub fn</span> fabric_version() -&gt; str {
    <span class="tok-str">"${BLOODWORKER_VERSION}"</span>
}

<span class="tok-dim">// Scaffold, lock design authority, verify (Blood pkg/verify + live workerd + mutations), &amp; promote:</span>
<span class="tok-dim">//   bloodworker print verified-fabric ./my-fabric &amp;&amp; bloodworker design lock ./my-fabric --json</span>
<span class="tok-dim">//   bloodworker verify ./my-fabric --fabric --profile verified --strict --e2e --mutations --json</span>
<span class="tok-dim">//   bloodworker release check --run &lt;RUN_ID&gt; --target prod --simulate-prod --json</span>
<span class="tok-dim">//   bloodworker deploy ./my-fabric --fabric --env prod --verified-run &lt;RUN_ID&gt;</span></pre>

          <pre class="stage-pre" role="tabpanel" id="code-panel-verify" aria-labelledby="code-tab-verify" hidden>$ bloodworker doctor --smoke
<span class="tok-ok">PASS</span>  node v22 · blood ${BLOOD_VERSION} · wasm-ld · pkg/verify · WASM smoke

$ bloodworker verify my-notes --strict
<span class="tok-ok">PASS</span>  blood --json check (0 diagnostics)
<span class="tok-ok">PASS</span>  blood lint --json (0 findings)
<span class="tok-ok">PASS</span>  blood test (native or --engine vm fallback)
<span class="tok-ok">PASS</span>  @budget(max_heap_allocs: 0) + pkg/verify finite-state proofs
<span class="tok-ok">PASS</span>  SQLite schema, ./migrations/*.sql &amp; static RPC contract check (build-time)
<span class="tok-ok">PASS</span>  WASM gzip-9 budget: 98.2 kB &lt; 100.0 kB (zero imports)

<span class="tok-dim">Add --e2e for live workerd CRUD &amp; cold DO restart tests, then:</span>
<span class="tok-dim">bloodworker deploy my-notes --env prod --canary</span></pre>
        </div>
      </div>
    </section>

    <section class="band tinted" id="manual">
      <div class="container">
        <div class="inspector-head">
          <div>
            <h2>Inspect what your agent reads</h2>
            <p>
              This Worker hosts the live single-source manual directly at the edge. Select any topic to inspect the exact markdown fetched by your coding agent.
            </p>
          </div>
          <a href="/llms-full.txt" style="font-family:var(--font-mono);font-size:var(--text-sm);color:var(--accent-ink);text-decoration:none">Open full /llms-full.txt</a>
        </div>

        <div class="inspector-shell">
          <div class="topic-select-wrap">
            <label for="topic-select" style="display:block;font-size:var(--text-sm);color:var(--muted);margin-bottom:6px">Manual topic</label>
            <select id="topic-select" class="topic-select">
              <option value="/guide/overview">/guide/overview</option>
              <option value="/spec.md">/spec.md</option>
              <option value="/guide/blood">/guide/blood</option>
              <option value="/guide/spec">/guide/spec</option>
              <option value="/guide/sdk">/guide/sdk</option>
              <option value="/guide/fullstack">/guide/fullstack</option>
              <option value="/guide/fabric">/guide/fabric</option>
              <option value="/guide/mutations">/guide/mutations</option>
              <option value="/guide/verify">/guide/verify</option>
              <option value="/guide/deploy">/guide/deploy</option>
              <option value="/migration.md">/migration.md</option>
              <option value="/guide/traps">/guide/traps</option>
              <option value="/skill.md">/skill.md</option>
              <option value="/llms.txt">/llms.txt</option>
            </select>
          </div>

          <div class="topic-rail" role="tablist" aria-label="Agent manual topics" aria-orientation="vertical">
            <button type="button" class="topic-item" role="tab" data-endpoint="/guide/overview" aria-selected="true">/guide/overview</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/spec.md" aria-selected="false">/spec.md</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/guide/blood" aria-selected="false">/guide/blood</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/guide/spec" aria-selected="false">/guide/spec</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/guide/sdk" aria-selected="false">/guide/sdk</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/guide/fullstack" aria-selected="false">/guide/fullstack</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/guide/fabric" aria-selected="false">/guide/fabric</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/guide/mutations" aria-selected="false">/guide/mutations</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/guide/verify" aria-selected="false">/guide/verify</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/guide/deploy" aria-selected="false">/guide/deploy</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/migration.md" aria-selected="false">/migration.md</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/guide/traps" aria-selected="false">/guide/traps</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/skill.md" aria-selected="false">/skill.md</button>
            <button type="button" class="topic-item" role="tab" data-endpoint="/llms.txt" aria-selected="false">/llms.txt</button>
          </div>

          <div class="inspector-viewer">
            <div class="inspector-meta">
              <span id="inspector-status">GET /guide/overview</span>
              <a id="inspector-raw-link" href="/guide/overview">Open raw document</a>
            </div>
            <pre class="inspector-pre" id="inspector-output">${defaultOverviewPreview}</pre>
          </div>
        </div>
      </div>
    </section>

    <section class="band" id="benchmarks">
      <div class="container">
        <h2>Proven across thirty full-stack edge builds</h2>
        <p class="proof-intro">
          Measured verbatim across ten React 19 production apps built independently in BloodWorker v${BLOODWORKER_VERSION}, Hono 5.0.6 on Cloudflare Workers, and Next.js 15 App Router, then verified live on Cloudflare Workers.
        </p>

        <div class="table-wrap">
          <table class="bench-table">
            <thead>
              <tr>
                <th>Measured workload</th>
                <th>BloodWorker v${BLOODWORKER_VERSION}</th>
                <th>Hono 5.0.6</th>
                <th>Next.js 15</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td class="metric-name">Total backend code across 10 full-stack apps</td>
                <td class="bw-val">12,399 LOC</td>
                <td class="num">23,612 LOC (1.90x)</td>
                <td class="num">24,860 LOC (2.00x)</td>
              </tr>
              <tr>
                <td class="metric-name">In-WASM route matching (batch / per-call)</td>
                <td class="bw-val">11 ns / 16 ns (4.73x / 3.25x)</td>
                <td class="num">52 ns / 52 ns</td>
                <td class="num">Not Workers-native</td>
              </tr>
              <tr>
                <td class="metric-name">Live Cloudflare 3-Worker Service Binding mesh read p50</td>
                <td class="bw-val">63.4 ms</td>
                <td class="num">68.6 ms</td>
                <td class="num">No Service Bindings</td>
              </tr>
              <tr>
                <td class="metric-name">Live Cloudflare MCP OAuth audit KV read p50</td>
                <td class="bw-val">37.4 ms (17/17 pass)</td>
                <td class="num">40.7 ms (15/17)</td>
                <td class="num">No edge request.cf</td>
              </tr>
              <tr>
                <td class="metric-name">Live Cloudflare 12-primitive kitchen-sink catalog read p50</td>
                <td class="bw-val">39.7 ms (21/21 pass)</td>
                <td class="num">39.3 ms (20/20)</td>
                <td class="num">No DO / Queues / AI</td>
              </tr>
              <tr>
                <td class="metric-name">Live Cloudflare showcase conformance (5 deployed apps)</td>
                <td class="pass-cell">100 / 100 checks (100%)</td>
                <td class="num">96 / 100 checks</td>
                <td class="num">Local Node only</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="pillars">
          <div class="pillar">
            <h3>Edge-direct reads, serialized writes</h3>
            <p>
              Authenticated read-only routes execute directly in the local Cloudflare Worker isolate while atomic ledgers, locks, and rate limits serialize cleanly inside SQLite Durable Objects.
            </p>
          </div>
          <div class="pillar">
            <h3>Zero-trust auth built into the shell</h3>
            <p>
              Clerk RS256 JWKS, OAuth 2.1 PKCE for Remote MCP, HttpOnly realtime tickets, and single-use HMAC approval nonces run strictly on Cloudflare Web Crypto with fail-closed defaults.
            </p>
          </div>
          <div class="pillar">
            <h3>Verified Fabric &amp; zero-rebuild promotion</h3>
            <p>
              Multi-Worker workflows pass dual Blood <code>pkg/verify</code> proofs, <code>workerd</code> crash/lost-reply replay, and 6-mutant obligation checks before promoting exact SHA-256 artifacts via <code>--verified-run</code>.
            </p>
          </div>
        </div>
      </div>
    </section>

    <section class="closing">
      <div class="container">
        <h2>Hand BloodWorker to your coding agent</h2>
        <p>
          Paste one line into Antigravity, Claude Code, Codex, or Cursor and let your agent read the complete Blood ${BLOOD_VERSION} and BloodWorker manual from ${safeOrigin}.
        </p>
        <button type="button" class="primary-cta" id="closing-copy-prompt">
          Copy agent onboarding prompt
        </button>
      </div>
    </section>
  </main>

  <footer class="site-footer">
    <div class="container footer-inner">
      <div>BloodWorker v${BLOODWORKER_VERSION} · Blood ${BLOOD_VERSION} · MIT License</div>
      <div class="footer-links">
        <a href="/llms.txt">/llms.txt</a>
        <a href="/llms-full.txt">/llms-full.txt</a>
        <a href="/spec.md">/spec.md</a>
        <a href="/migration.md">/migration.md</a>
        <a href="/skill.md">/skill.md</a>
        <a href="/guide">/guide</a>
        <a href="/install.sh">/install.sh</a>
        <a href="/openapi.json">/openapi.json</a>
        <a href="/.well-known/agent.json">agent.json</a>
        <a href="/docs">/docs</a>
      </div>
    </div>
  </footer>

  <script>
    (function () {
      var AGENT_PROMPT = ${escapeJsonInScript(agentPromptText)};
      var header = document.getElementById("site-header");
      function syncHeader() {
        if (!header) return;
        header.classList.toggle("scrolled", window.scrollY > 18);
      }
      syncHeader();
      window.addEventListener("scroll", syncHeader, { passive: true });

      function copyText(text, btn, idleLabel, doneLabel) {
        var finish = function () {
          btn.textContent = doneLabel;
          btn.classList.add("copied");
          window.setTimeout(function () {
            btn.textContent = idleLabel;
            btn.classList.remove("copied");
          }, 1800);
        };
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(text).then(finish, function () { finish(); });
        } else {
          var ta = document.createElement("textarea");
          ta.value = text;
          ta.style.position = "fixed";
          ta.style.opacity = "0";
          document.body.appendChild(ta);
          ta.select();
          try { document.execCommand("copy"); } catch (_) {}
          document.body.removeChild(ta);
          finish();
        }
      }

      var heroCopy = document.getElementById("hero-copy-prompt");
      if (heroCopy) {
        heroCopy.addEventListener("click", function () {
          copyText(AGENT_PROMPT, heroCopy, "Copy agent onboarding prompt", "Prompt copied to clipboard");
        });
      }
      var closingCopy = document.getElementById("closing-copy-prompt");
      if (closingCopy) {
        closingCopy.addEventListener("click", function () {
          copyText(AGENT_PROMPT, closingCopy, "Copy agent onboarding prompt", "Prompt copied to clipboard");
        });
      }

      function wireTabs(containerSelector) {
        var tabs = document.querySelectorAll(containerSelector + ' [role="tab"]');
        tabs.forEach(function (tab) {
          tab.addEventListener("click", function () {
            tabs.forEach(function (other) {
              var active = other === tab;
              other.setAttribute("aria-selected", active ? "true" : "false");
              var panelId = other.getAttribute("aria-controls");
              var panel = panelId ? document.getElementById(panelId) : null;
              if (panel) panel.hidden = !active;
            });
          });
        });
      }
      wireTabs(".workbench");
      wireTabs(".code-stage");

      var wbCopy = document.getElementById("workbench-copy");
      if (wbCopy) {
        wbCopy.addEventListener("click", function () {
          var activeTab = document.querySelector('.workbench [role="tab"][aria-selected="true"]');
          var panelId = activeTab ? activeTab.getAttribute("aria-controls") : "panel-agent";
          var pre = panelId ? document.querySelector("#" + panelId + " pre") : null;
          if (pre) {
            copyText(pre.textContent || "", wbCopy, "Copy snippet", "Copied");
          }
        });
      }

      var output = document.getElementById("inspector-output");
      var statusEl = document.getElementById("inspector-status");
      var rawLink = document.getElementById("inspector-raw-link");
      var railButtons = document.querySelectorAll(".topic-rail .topic-item");
      var mobileSelect = document.getElementById("topic-select");

      function loadManual(endpoint) {
        railButtons.forEach(function (b) {
          b.setAttribute("aria-selected", b.getAttribute("data-endpoint") === endpoint ? "true" : "false");
        });
        if (mobileSelect && mobileSelect.value !== endpoint) {
          mobileSelect.value = endpoint;
        }
        if (statusEl) statusEl.textContent = "GET " + endpoint + " (loading)";
        if (rawLink) rawLink.setAttribute("href", endpoint);
        fetch(endpoint)
          .then(function (res) { return res.text(); })
          .then(function (txt) {
            if (output) output.textContent = txt;
            if (statusEl) statusEl.textContent = "GET " + endpoint + " (" + txt.length.toLocaleString() + " chars)";
          })
          .catch(function () {
            if (statusEl) statusEl.textContent = "GET " + endpoint + " (open raw link)";
          });
      }

      railButtons.forEach(function (btn) {
        btn.addEventListener("click", function () {
          var ep = btn.getAttribute("data-endpoint");
          if (ep) loadManual(ep);
        });
      });
      if (mobileSelect) {
        mobileSelect.addEventListener("change", function () {
          loadManual(mobileSelect.value);
        });
      }
    })();
  </script>
</body>
</html>
`;
}

/**
 * Handles BloodWorker's hosted documentation, installer, and AI-agent manual routes.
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
    const accept = (request.headers.get("Accept") || "").toLowerCase();
    const wantsMarkdown =
      query.includes("format=md") ||
      (accept.includes("text/markdown") && !accept.includes("text/html"));
    if (wantsMarkdown) {
      return new Response(isHead ? null : LLMS_FULL_BYTES, { status: 200, headers: MD_HEADERS });
    }
    const origin = publicOrigin?.trim() || new URL(request.url).origin;
    return new Response(isHead ? null : renderLandingHtml(origin), { status: 200, headers: HOME_HEADERS });
  }

  if (pathname === "/llms-full.txt") {
    return new Response(isHead ? null : LLMS_FULL_BYTES, { status: 200, headers: MD_HEADERS });
  }

  if (pathname === "/spec" || pathname === "/spec.md") {
    const wantJson =
      query.includes("format=json") ||
      (request.headers.get("Accept") || "").includes("application/json");
    if (wantJson) {
      if (isHead) {
        return new Response(null, {
          status: 200,
          headers: { ...CORS_BASE, ...SEC_HEADERS, "Vary": "Accept", "Link": DISCOVERY_LINK_HEADER, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" },
        });
      }
      return Response.json(
        {
          bloodworker_version: BLOODWORKER_VERSION,
          blood_version: BLOOD_VERSION,
          url: "/spec.md",
          content: renderSpecMd(),
        },
        { status: 200, headers: { ...CORS_BASE, ...SEC_HEADERS, "Vary": "Accept", "Link": DISCOVERY_LINK_HEADER, "Cache-Control": "public, max-age=300" } }
      );
    }
    return new Response(isHead ? null : SPEC_MD_BYTES, { status: 200, headers: MD_HEADERS });
  }

  if (pathname === "/migration" || pathname === "/migration.md") {
    const wantJson =
      query.includes("format=json") ||
      (request.headers.get("Accept") || "").includes("application/json");
    if (wantJson) {
      if (isHead) {
        return new Response(null, {
          status: 200,
          headers: { ...CORS_BASE, ...SEC_HEADERS, "Vary": "Accept", "Link": DISCOVERY_LINK_HEADER, "Content-Type": "application/json; charset=utf-8", "Cache-Control": "public, max-age=300" },
        });
      }
      return Response.json(
        {
          bloodworker_version: BLOODWORKER_VERSION,
          blood_version: BLOOD_VERSION,
          url: "/migration.md",
          content: renderGuideTopic("migration"),
        },
        { status: 200, headers: { ...CORS_BASE, ...SEC_HEADERS, "Vary": "Accept", "Link": DISCOVERY_LINK_HEADER, "Cache-Control": "public, max-age=300" } }
      );
    }
    return new Response(isHead ? null : MIGRATION_MD_BYTES, { status: 200, headers: MD_HEADERS });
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
          bloodworker_version: BLOODWORKER_VERSION,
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
          headers: { ...CORS_BASE, ...SEC_HEADERS, "Vary": "Accept", "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
      return Response.json(
        {
          error: `Unknown guide topic '${topic}'`,
          code: "GUIDE_TOPIC_NOT_FOUND",
          available: GUIDE_TOPIC_NAMES,
        },
        { status: 404, headers: { ...CORS_BASE, ...SEC_HEADERS, "Vary": "Accept", "Cache-Control": "no-store" } }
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
          bloodworker_version: BLOODWORKER_VERSION,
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
