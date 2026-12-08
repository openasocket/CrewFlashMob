'use strict';
/**
 * Zero-dependency Standalone Offline HTML Command Center & Crew HQ Dashboard
 * Generator for CrewFlashMob (`~/.config/crew/telemetry/dashboard.html`).
 *
 * Works 100% standalone without NeckBeard or Crew Desktop:
 * - Zero external scripts, fonts, or CDNs (100% offline & print-to-PDF ready).
 * - Gallery Espresso (dark) and Gallery Daylight (light) themes with live toggle.
 * - Strict XSS safety: safe JSON embedding (`\u003c`, `\u003e`, `\u0026`) and
 *   pure DOM `textContent` rendering for all untrusted telemetry/win strings.
 * - 5 interactive views:
 *     1. Overview & Economics (Spend, Tokens, Cache Savings, Velocity, Workspaces, Models)
 *     2. Crew HQ (All 16 Crew Personas — VVUs, Wins, Spend, Harnesses, Drill-Down)
 *     3. Verifiable Wins & Proof Ledger (SHA-256 Digests, Proof Refs, 0-VV Quarantine)
 *     4. Executive Risk Surface (All 7 Pure-SVG Charts when Flashmob Audit Boards exist)
 *     5. VIBES & Multi-Harness Sessions Forensics
 */

const { escapeXml, renderExecutiveSvgBundle } = require('./report-visuals');

function serializeSafeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/&/g, '\\u0026')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderCrewHqDashboardHtml(snapshot, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const defaultTheme = String(opts.theme || 'dark').toLowerCase() === 'light' ? 'light' : 'dark';

  // Pre-render the 7 Executive Risk Surface SVGs if an audit report is available
  let auditSvgSection = '<div class="empty-box"><h3>No Full-Crew Audit Boards Detected Yet</h3><p>Run <code>crew-flashmob audit-plan</code> and <code>crew-flashmob report --boards ...</code> to populate the 7 executive Risk Surface, Corroboration Matrix, and Remediation ROI visualizations here automatically.</p></div>';
  if (snapshot && snapshot.latestAuditReport) {
    const svgsLight = renderExecutiveSvgBundle(snapshot.latestAuditReport, 'light');
    const svgsDark = renderExecutiveSvgBundle(snapshot.latestAuditReport, 'dark');
    const order = [
      'risk-scorecard.svg',
      'corroboration-matrix.svg',
      'risk-surface.svg',
      'remediation-roi.svg',
      'risk-matrix.svg',
      'org-risk-map.svg',
      'source-attribution.svg',
    ];
    auditSvgSection = order
      .map(
        (key) =>
          `<div class="chart-card theme-dark-only">${svgsDark[key]}</div>` +
          `<div class="chart-card theme-light-only">${svgsLight[key]}</div>`
      )
      .join('\n');
  }

  // Strip the heavy latestAuditReport before embedding client JSON (already rendered as SVGs above)
  const clientData = {
    schema: snapshot.schema,
    generatedAtUtc: snapshot.generatedAtUtc,
    cacheBackend: snapshot.cacheBackend,
    installedAgentCount: snapshot.installedAgentCount,
    portfolio: snapshot.portfolio,
    harnesses: snapshot.harnesses || [],
    workspaces: snapshot.workspaces || [],
    models: snapshot.models || [],
    daily: snapshot.daily || [],
    agents: snapshot.agents || [],
    wins: snapshot.wins || [],
    recentSessions: snapshot.recentSessions || [],
    vibes: snapshot.vibes || { present: false },
    hasAuditReport: Boolean(snapshot.latestAuditReport),
  };

  const safeJson = serializeSafeJsonForScript(clientData);
  const title = escapeXml(opts.title || 'Crew HQ & Flashmob Command Center');

  return `<!DOCTYPE html>
<html lang="en" data-theme="${defaultTheme}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root, html[data-theme="dark"] {
    color-scheme: dark;
    --bg: #12100E;
    --surface: #1B1714;
    --card: #221D19;
    --card-alt: #2A231E;
    --border: #3A312A;
    --ink: #F5EFE6;
    --muted: #BDB2A5;
    --subtle: #8C8073;
    --accent: #F59E0B;
    --emerald: #34D399;
    --emerald-bg: #103326;
    --crimson: #F87171;
    --crimson-bg: #42191A;
    --blue: #60A5FA;
    --blue-bg: #152842;
    --amber: #F59E0B;
    --amber-bg: #3D280F;
    --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
  html[data-theme="light"] {
    color-scheme: light;
    --bg: #FAF6EE;
    --surface: #F2ECE1;
    --card: #FFFFFF;
    --card-alt: #F7F2E9;
    --border: #DED4C4;
    --ink: #181512;
    --muted: #5C534A;
    --subtle: #8A7E71;
    --accent: #C84B31;
    --emerald: #1F7A53;
    --emerald-bg: #DCFCE7;
    --crimson: #B91C1C;
    --crimson-bg: #FEE2E2;
    --blue: #1D4ED8;
    --blue-bg: #DBEAFE;
    --amber: #B45309;
    --amber-bg: #FEF3C7;
  }
  html[data-theme="dark"] .theme-light-only { display: none; }
  html[data-theme="light"] .theme-dark-only { display: none; }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--ink); font-family: var(--sans); line-height: 1.45; }
  .shell { max-width: 1220px; margin: 0 auto; padding: 20px 18px 48px; }
  header.topbar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px;
    background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 16px 22px; margin-bottom: 16px;
  }
  .brand h1 { margin: 0; font-size: 20px; letter-spacing: -0.02em; }
  .brand .sub { font-size: 12px; color: var(--muted); margin-top: 2px; font-family: var(--mono); }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  select, button, input[type="search"] {
    background: var(--surface); color: var(--ink); border: 1px solid var(--border); border-radius: 10px;
    padding: 7px 12px; font-size: 12.5px; font-family: var(--sans); cursor: pointer;
  }
  input[type="search"] { cursor: text; min-width: 210px; }
  button:hover, select:hover { border-color: var(--accent); }
  nav.tabs { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; }
  nav.tabs button.tab {
    padding: 9px 15px; border-radius: 999px; font-weight: 700; font-size: 12.5px; background: var(--card); color: var(--muted);
  }
  nav.tabs button.tab.active { background: var(--accent); color: #FFFFFF; border-color: var(--accent); }
  .view { display: none; }
  .view.active { display: block; }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .kpi {
    background: var(--card); border: 1px solid var(--border); border-radius: 14px; padding: 14px 16px;
  }
  .kpi .tag { font-size: 10px; font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase; color: var(--subtle); display: flex; justify-content: space-between; }
  .kpi .val { font-family: var(--mono); font-size: 26px; font-weight: 800; margin: 6px 0 4px; }
  .kpi .meta { font-size: 11.5px; color: var(--muted); font-family: var(--mono); }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 18px 20px; margin-bottom: 16px;
  }
  .card h2 { margin: 0 0 10px; font-size: 15.5px; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
  .card-sub { font-size: 12px; color: var(--muted); margin: -4px 0 12px; }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 16px; }
  .agent-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); gap: 12px; }
  .agent-card {
    background: var(--card-alt); border: 1px solid var(--border); border-radius: 14px; padding: 14px;
    display: flex; flex-direction: column; gap: 8px; cursor: pointer; transition: border-color 0.12s;
  }
  .agent-card:hover { border-color: var(--accent); }
  .agent-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .agent-code {
    display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 9px;
    font-family: var(--mono); font-weight: 800; font-size: 12px; background: var(--surface); border: 1px solid var(--border);
  }
  .agent-name { font-weight: 800; font-size: 14px; }
  .agent-vvu { font-family: var(--mono); font-size: 16px; font-weight: 800; color: var(--emerald); }
  .pill {
    display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 10.5px; font-weight: 700;
    font-family: var(--mono); border: 1px solid var(--border); background: var(--surface); color: var(--muted);
  }
  .pill.ok { background: var(--emerald-bg); color: var(--emerald); border-color: transparent; }
  .pill.warn { background: var(--amber-bg); color: var(--amber); border-color: transparent; }
  .pill.crit { background: var(--crimson-bg); color: var(--crimson); border-color: transparent; }
  .pill.info { background: var(--blue-bg); color: var(--blue); border-color: transparent; }
  table { width: 100%; border-collapse: collapse; font-size: 12px; }
  th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
  th { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--subtle); }
  code { font-family: var(--mono); font-size: 11px; }
  .chart-card { background: var(--card); border: 1px solid var(--border); border-radius: 16px; padding: 12px; margin-bottom: 14px; overflow-x: auto; }
  .chart-card svg { display: block; width: 100%; height: auto; }
  .filter-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
  .empty-box { background: var(--card); border: 1px dashed var(--border); border-radius: 14px; padding: 26px; text-align: center; color: var(--muted); }
  .proof-box { font-family: var(--mono); font-size: 10.5px; color: var(--muted); word-break: break-all; margin-top: 4px; }
  footer { text-align: center; color: var(--subtle); font-size: 11.5px; margin-top: 28px; font-family: var(--mono); }
  @media print { .controls, nav.tabs, .filter-bar { display: none !important; } .view { display: block !important; } }
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="brand">
      <h1>${title}</h1>
      <div class="sub" id="hdr-sub">Zero-token local telemetry · Standalone CrewFlashMob HQ</div>
    </div>
    <div class="controls">
      <select id="ws-filter" aria-label="Filter by workspace"><option value="">All Workspaces</option></select>
      <button id="theme-toggle" type="button">Toggle Light / Dark</button>
    </div>
  </header>

  <nav class="tabs" role="tablist">
    <button class="tab active" data-tab="overview" type="button">Overview &amp; Economics</button>
    <button class="tab" data-tab="hq" type="button">Crew HQ (Per-Agent Value)</button>
    <button class="tab" data-tab="wins" type="button">Verifiable Wins &amp; Proofs</button>
    <button class="tab" data-tab="surface" type="button">Executive Risk Surface</button>
    <button class="tab" data-tab="vibes" type="button">VIBES &amp; Sessions</button>
  </nav>

  <section id="view-overview" class="view active">
    <div class="kpi-grid" id="overview-kpis"></div>
    <div class="card">
      <h2><span>Daily Spend, Prompt-Cache Savings &amp; Verified VVUs</span><span class="pill info" id="daily-pill">Last 30 Days</span></h2>
      <svg id="daily-svg" viewBox="0 0 960 220" width="960" height="220" role="img" aria-label="Daily Spend and Prompt Cache Savings Chart" style="width:100%;height:auto;display:block"></svg>
    </div>
    <div class="grid-2">
      <div class="card">
        <h2><span>Harnesses (Claude / Codex / Antigravity)</span></h2>
        <table><thead><tr><th>Harness</th><th>Sessions</th><th>Turns</th><th>Tokens</th><th>Cache Saved</th><th>Spend</th></tr></thead><tbody id="harness-rows"></tbody></table>
      </div>
      <div class="card">
        <h2><span>Model Economics</span></h2>
        <table><thead><tr><th>Model</th><th>Sess / Turns</th><th>Cache Hit</th><th>Saved</th><th>Spend</th></tr></thead><tbody id="model-rows"></tbody></table>
      </div>
    </div>
    <div class="card">
      <h2><span>Workspace Scorecards</span><span class="pill" id="ws-count-pill">0 workspaces</span></h2>
      <table><thead><tr><th>Workspace</th><th>Sessions / Turns</th><th>Agent Time</th><th>Cache Hit</th><th>Saved</th><th>Spend</th><th>Verified VVUs</th></tr></thead><tbody id="workspace-rows"></tbody></table>
    </div>
  </section>

  <section id="view-hq" class="view">
    <div class="kpi-grid" id="hq-kpis"></div>
    <div class="card">
      <h2><span>Crew HQ — Per-Agent Realized Value &amp; Metadata</span><span class="pill ok">100% Proof-Backed VVUs</span></h2>
      <div class="card-sub">Click any Crew specialist card to inspect their cryptographically verifiable Wins &amp; SHA-256 proof ledger. Unverified claims always score strictly 0.00 VV.</div>
      <svg id="agent-vvu-svg" viewBox="0 0 960 210" width="960" height="210" role="img" aria-label="Per-Agent Verified Value Units Chart" style="width:100%;height:auto;display:block;margin-bottom:14px"></svg>
      <div class="agent-grid" id="agent-cards"></div>
    </div>
  </section>

  <section id="view-wins" class="view">
    <div class="card">
      <h2><span>Verifiable &amp; Provable Wins Ledger</span><span class="pill ok" id="wins-count-pill">0 wins</span></h2>
      <div class="filter-bar">
        <select id="wins-agent-filter"><option value="">All Crew Agents</option></select>
        <select id="wins-status-filter">
          <option value="all">All Records (Verified + Quarantined)</option>
          <option value="verified">Verified Only (&gt; 0 VV)</option>
          <option value="unverified">Quarantined Only (0 VV)</option>
        </select>
        <input id="wins-search" type="search" placeholder="Filter wins, project, proof ref...">
      </div>
      <table><thead><tr><th>Status / VV</th><th>Agent</th><th>Category</th><th>Project &amp; Win</th><th>Saved Effort</th><th>Cryptographic Proof</th></tr></thead><tbody id="wins-rows"></tbody></table>
    </div>
  </section>

  <section id="view-surface" class="view">
    ${auditSvgSection}
  </section>

  <section id="view-vibes" class="view">
    <div class="card" id="vibes-card"></div>
    <div class="card">
      <h2><span>Model &amp; Harness Benchmark Matrix</span><span class="pill info" id="model-bench-pill">0 runs</span></h2>
      <div class="card-sub">Tracks per-model, per-version, per-task-type success, retries, latency, and cost across Single Frontier Lean vs CrewFlashMob topologies to guide custom per-model harness tuning.</div>
      <table><thead><tr><th>Model / Version</th><th>Task Type</th><th>Topology / Weight</th><th>Runs</th><th>Pass / Score</th><th>Retries</th><th>Avg Latency</th><th>Avg Cost</th></tr></thead><tbody id="model-bench-rows"></tbody></table>
      <div id="model-bench-recs" class="card-sub" style="margin-top:10px"></div>
    </div>
    <div class="card">
      <h2><span>Recent Multi-Harness Sessions</span><span class="pill" id="sess-count-pill">0 sessions</span></h2>
      <table><thead><tr><th>Timestamp</th><th>Harness</th><th>Workspace</th><th>Model</th><th>Turns</th><th>Tokens</th><th>Spend</th><th>Personas</th></tr></thead><tbody id="session-rows"></tbody></table>
    </div>
  </section>

  <footer>Standalone CrewFlashMob HQ · Zero LLM Tokens · Zero External Dependencies</footer>
</div>
<script id="crew-hq-data" type="application/json">${safeJson}</script>
<script>
(function(){
  'use strict';
  var DATA = JSON.parse(document.getElementById('crew-hq-data').textContent || '{}');
  var activeWorkspace = '';
  var activeAgentFilter = '';

  function el(id){ return document.getElementById(id); }
  function mk(tag, cls, text){
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function svgEl(tag, attrs, text){
    var n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    if (attrs) Object.keys(attrs).forEach(function(k){ n.setAttribute(k, String(attrs[k])); });
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }
  function fmtUsd(v){ return '$' + Number(v || 0).toFixed(2); }
  function fmtTok(n){
    n = Number(n || 0);
    if (n >= 1e9) return (n / 1e9).toFixed(2) + 'B';
    if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
    return String(Math.round(n));
  }
  function fmtDur(ms){
    var mins = Math.round(Number(ms || 0) / 60000);
    if (mins < 60) return mins + 'm';
    return Math.floor(mins / 60) + 'h ' + (mins % 60) + 'm';
  }
  function clear(node){ while (node.firstChild) node.removeChild(node.firstChild); }

  // Populate workspace selector
  var wsSel = el('ws-filter');
  (DATA.workspaces || []).forEach(function(w){
    var o = mk('option', '', w.project + ' (' + fmtUsd(w.costUsd) + ')');
    o.value = w.project;
    wsSel.appendChild(o);
  });
  wsSel.addEventListener('change', function(){ activeWorkspace = wsSel.value; renderAll(); });

  // Theme toggle
  el('theme-toggle').addEventListener('click', function(){
    var cur = document.documentElement.getAttribute('data-theme') || 'dark';
    document.documentElement.setAttribute('data-theme', cur === 'dark' ? 'light' : 'dark');
    renderCharts();
  });

  // Tab navigation
  function activateTab(tabId){
    document.querySelectorAll('nav.tabs button.tab').forEach(function(b){
      b.classList.toggle('active', b.getAttribute('data-tab') === tabId);
    });
    document.querySelectorAll('section.view').forEach(function(v){
      v.classList.toggle('active', v.id === 'view-' + tabId);
    });
  }
  document.querySelectorAll('nav.tabs button.tab').forEach(function(b){
    b.addEventListener('click', function(){ activateTab(b.getAttribute('data-tab')); });
  });

  // Wins filters
  var agentSel = el('wins-agent-filter');
  (DATA.agents || []).forEach(function(a){
    var o = mk('option', '', a.displayName + ' (' + Number(a.totalVvu || 0).toFixed(1) + ' VV)');
    o.value = a.personaId;
    agentSel.appendChild(o);
  });
  agentSel.addEventListener('change', function(){ activeAgentFilter = agentSel.value; renderWins(); });
  el('wins-status-filter').addEventListener('change', renderWins);
  el('wins-search').addEventListener('input', renderWins);

  function filteredSessions(){
    var all = DATA.recentSessions || [];
    return activeWorkspace ? all.filter(function(s){ return s.project === activeWorkspace; }) : all;
  }
  function filteredWins(){
    var all = DATA.wins || [];
    return activeWorkspace ? all.filter(function(w){ return w.project === activeWorkspace; }) : all;
  }

  function computeActivePortfolio(){
    if (!activeWorkspace) return DATA.portfolio || {};
    var ws = (DATA.workspaces || []).find(function(w){ return w.project === activeWorkspace; }) || {};
    var wins = filteredWins();
    var verWins = wins.filter(function(w){ return w.verified; });
    var totalVvu = verWins.reduce(function(s, w){ return s + Number(w.vvu || 0); }, 0);
    var compHr = Number(ws.agentComputeMs || 0) / 3600000;
    var totTok = Number(ws.totalTokens || 0);
    return {
      sessions: ws.sessions || 0,
      turns: ws.turns || 0,
      totalTokens: totTok,
      cacheHitPct: ws.cacheHitPct || 0,
      costUsd: ws.costUsd || 0,
      cacheSavingsUsd: ws.cacheSavingsUsd || 0,
      agentComputeMs: ws.agentComputeMs || 0,
      wallClockMs: ws.wallClockMs || 0,
      totalVerifiedVvu: Math.round(totalVvu * 100) / 100,
      verifiedWins: verWins.length,
      unverifiedWins: wins.length - verWins.length,
      deliveryPaceVvPerHr: compHr > 0 && totalVvu > 0 ? Math.round((totalVvu / compHr) * 100) / 100 : 0,
      yieldVvPer1mTokens: totTok > 0 && totalVvu > 0 ? Math.round(((totalVvu / totTok) * 1e6) * 100) / 100 : 0,
      costPerVvuUsd: totalVvu > 0 ? Number(ws.costUsd || 0) / totalVvu : 0
    };
  }

  function addKpi(parent, label, badge, val, meta, colorVar){
    var box = mk('div', 'kpi');
    var tag = mk('div', 'tag');
    tag.appendChild(mk('span', '', label));
    tag.appendChild(mk('span', '', badge));
    var v = mk('div', 'val', val);
    if (colorVar) v.style.color = colorVar;
    box.appendChild(tag);
    box.appendChild(v);
    box.appendChild(mk('div', 'meta', meta));
    parent.appendChild(box);
  }

  function renderOverview(){
    var p = computeActivePortfolio();
    el('hdr-sub').textContent = 'Updated ' + (DATA.generatedAtUtc || '').replace('T', ' ').slice(0, 19) + ' UTC · Backend: ' + (DATA.cacheBackend || 'local') + ' · Scope: ' + (activeWorkspace || 'All Workspaces');

    var kpis = el('overview-kpis');
    clear(kpis);
    addKpi(kpis, 'API Spend', 'ECONOMICS', fmtUsd(p.costUsd), 'Cache saved: ' + fmtUsd(p.cacheSavingsUsd), 'var(--emerald)');
    addKpi(kpis, 'Total Tokens', 'CACHE', fmtTok(p.totalTokens), 'Cache hit: ' + Number(p.cacheHitPct || 0).toFixed(1) + '%', 'var(--blue)');
    addKpi(kpis, 'Compute Velocity', 'TIME', fmtDur(p.agentComputeMs), (p.sessions || 0) + ' sess · ' + (p.turns || 0) + ' turns · wall ' + fmtDur(p.wallClockMs), 'var(--amber)');
    addKpi(kpis, 'Verified Value (VVU)', 'PROVABLE', Number(p.totalVerifiedVvu || 0).toFixed(2) + ' VV', (p.verifiedWins || 0) + ' verified wins · ' + Number(p.deliveryPaceVvPerHr || 0).toFixed(1) + ' VV/hr', 'var(--emerald)');

    var hBody = el('harness-rows'); clear(hBody);
    (DATA.harnesses || []).forEach(function(h){
      var tr = mk('tr');
      tr.appendChild(mk('td', '', h.harness));
      tr.appendChild(mk('td', '', h.sessions));
      tr.appendChild(mk('td', '', h.turns));
      tr.appendChild(mk('td', '', fmtTok(h.tokens)));
      tr.appendChild(mk('td', '', fmtUsd(h.cacheSavingsUsd)));
      tr.appendChild(mk('td', '', fmtUsd(h.costUsd)));
      hBody.appendChild(tr);
    });
    if (!hBody.firstChild) { var tr = mk('tr'); var td = mk('td', '', 'No local harness transcripts cached yet.'); td.colSpan = 6; tr.appendChild(td); hBody.appendChild(tr); }

    var mBody = el('model-rows'); clear(mBody);
    (DATA.models || []).slice(0, 10).forEach(function(m){
      var tr = mk('tr');
      tr.appendChild(mk('td', '', m.model));
      tr.appendChild(mk('td', '', m.sessions + ' / ' + m.turns));
      tr.appendChild(mk('td', '', Number(m.cacheHitPct || 0).toFixed(1) + '%'));
      tr.appendChild(mk('td', '', fmtUsd(m.cacheSavingsUsd)));
      tr.appendChild(mk('td', '', fmtUsd(m.costUsd)));
      mBody.appendChild(tr);
    });
    if (!mBody.firstChild) { var tr2 = mk('tr'); var td2 = mk('td', '', 'No model usage recorded yet.'); td2.colSpan = 5; tr2.appendChild(td2); mBody.appendChild(tr2); }

    var wBody = el('workspace-rows'); clear(wBody);
    var wsList = DATA.workspaces || [];
    el('ws-count-pill').textContent = wsList.length + ' workspace(s)';
    wsList.slice(0, 20).forEach(function(w){
      var tr = mk('tr');
      tr.style.cursor = 'pointer';
      tr.addEventListener('click', function(){ wsSel.value = w.project; activeWorkspace = w.project; renderAll(); });
      tr.appendChild(mk('td', '', w.project));
      tr.appendChild(mk('td', '', w.sessions + ' / ' + w.turns));
      tr.appendChild(mk('td', '', fmtDur(w.agentComputeMs)));
      tr.appendChild(mk('td', '', Number(w.cacheHitPct || 0).toFixed(1) + '%'));
      tr.appendChild(mk('td', '', fmtUsd(w.cacheSavingsUsd)));
      tr.appendChild(mk('td', '', fmtUsd(w.costUsd)));
      tr.appendChild(mk('td', '', Number(w.verifiedVvu || 0).toFixed(2) + ' VV (' + (w.verifiedWins || 0) + ')'));
      wBody.appendChild(tr);
    });
    if (!wBody.firstChild) { var tr3 = mk('tr'); var td3 = mk('td', '', 'No workspace records yet.'); td3.colSpan = 7; tr3.appendChild(td3); wBody.appendChild(tr3); }
  }

  function renderDailyChart(){
    var svg = el('daily-svg');
    clear(svg);
    var days = (DATA.daily || []).slice(-18);
    var cs = getComputedStyle(document.documentElement);
    var ink = cs.getPropertyValue('--ink').trim() || '#F5EFE6';
    var muted = cs.getPropertyValue('--muted').trim() || '#BDB2A5';
    var border = cs.getPropertyValue('--border').trim() || '#3A312A';
    var emerald = cs.getPropertyValue('--emerald').trim() || '#34D399';
    var blue = cs.getPropertyValue('--blue').trim() || '#60A5FA';
    var amber = cs.getPropertyValue('--amber').trim() || '#F59E0B';

    if (days.length === 0) {
      svg.appendChild(svgEl('text', { x: 480, y: 112, 'text-anchor': 'middle', fill: muted, 'font-size': 13 }, 'No daily telemetry points yet — run crew-flashmob dashboard or hook-ingest.'));
      return;
    }
    var maxUsd = Math.max(0.1, ...days.map(function(d){ return Math.max(d.costUsd || 0, d.cacheSavingsUsd || 0); }));
    var maxVv = Math.max(1, ...days.map(function(d){ return d.verifiedVvu || 0; }));
    var padL = 56, padR = 54, padT = 24, padB = 34, w = 960 - padL - padR, h = 220 - padT - padB;
    svg.appendChild(svgEl('line', { x1: padL, y1: padT + h, x2: padL + w, y2: padT + h, stroke: border, 'stroke-width': 1 }));
    var slot = w / days.length;
    var vvPts = [];
    days.forEach(function(d, i){
      var x = padL + i * slot + 4;
      var bw = Math.max(6, Math.min(20, (slot - 10) / 2));
      var cH = ((d.costUsd || 0) / maxUsd) * h;
      var sH = ((d.cacheSavingsUsd || 0) / maxUsd) * h;
      svg.appendChild(svgEl('rect', { x: x, y: padT + h - cH, width: bw, height: Math.max(2, cH), rx: 3, fill: emerald }));
      svg.appendChild(svgEl('rect', { x: x + bw + 2, y: padT + h - sH, width: bw, height: Math.max(2, sH), rx: 3, fill: blue, 'fill-opacity': 0.85 }));
      var vy = padT + h - ((d.verifiedVvu || 0) / maxVv) * h;
      vvPts.push((x + bw).toFixed(1) + ',' + vy.toFixed(1));
      if (days.length <= 12 || i % 2 === 0) {
        svg.appendChild(svgEl('text', { x: x + bw, y: padT + h + 16, 'text-anchor': 'middle', fill: muted, 'font-size': 9.5, 'font-family': 'monospace' }, String(d.date || '').slice(5)));
      }
    });
    if (vvPts.length > 1) {
      svg.appendChild(svgEl('polyline', { points: vvPts.join(' '), fill: 'none', stroke: amber, 'stroke-width': 2.2 }));
    }
    svg.appendChild(svgEl('text', { x: padL, y: 14, fill: emerald, 'font-size': 10.5, 'font-weight': 700 }, '■ Spend ($)'));
    svg.appendChild(svgEl('text', { x: padL + 90, y: 14, fill: blue, 'font-size': 10.5, 'font-weight': 700 }, '■ Cache Saved ($)'));
    svg.appendChild(svgEl('text', { x: padL + 225, y: 14, fill: amber, 'font-size': 10.5, 'font-weight': 700 }, '● Verified VVUs (Line)'));
    svg.appendChild(svgEl('text', { x: padL - 6, y: padT + 6, 'text-anchor': 'end', fill: ink, 'font-size': 9.5, 'font-family': 'monospace' }, fmtUsd(maxUsd)));
  }

  function renderHq(){
    var agents = DATA.agents || [];
    var p = DATA.portfolio || {};
    var kpis = el('hq-kpis'); clear(kpis);
    addKpi(kpis, 'Installed Crew Personas', 'ROSTER', (DATA.installedAgentCount || 0) + ' / ' + agents.length, 'Zero-token registry + harness scan', 'var(--blue)');
    addKpi(kpis, 'Total Verified VVUs', 'HONEST VV', Number(p.totalVerifiedVvu || 0).toFixed(2) + ' VV', (p.verifiedWins || 0) + ' provable wins · ' + (p.unverifiedWins || 0) + ' quarantined (0 VV)', 'var(--emerald)');
    addKpi(kpis, 'Value Yield', 'EFFICIENCY', Number(p.yieldVvPer1mTokens || 0).toFixed(1) + ' VV/1M', 'Cost/VV: ' + (p.costPerVvuUsd > 0 ? fmtUsd(p.costPerVvuUsd) : 'n/a'), 'var(--amber)');
    var topA = agents[0];
    addKpi(kpis, 'Top Value Contributor', 'MVP', topA && topA.totalVvu > 0 ? topA.displayName : '—', topA && topA.totalVvu > 0 ? (Number(topA.totalVvu).toFixed(2) + ' VV across ' + topA.verifiedWins + ' win(s)') : 'Record verified wins to rank', 'var(--emerald)');

    // Agent VVU Bar SVG
    var svg = el('agent-vvu-svg'); clear(svg);
    var cs = getComputedStyle(document.documentElement);
    var muted = cs.getPropertyValue('--muted').trim() || '#BDB2A5';
    var emerald = cs.getPropertyValue('--emerald').trim() || '#34D399';
    var border = cs.getPropertyValue('--border').trim() || '#3A312A';
    var ranked = agents.filter(function(a){ return a.totalVvu > 0 || a.verifiedWins > 0; }).slice(0, 10);
    if (ranked.length === 0) {
      svg.appendChild(svgEl('text', { x: 480, y: 108, 'text-anchor': 'middle', fill: muted, 'font-size': 13 }, 'No verified per-agent VVUs recorded yet. Run crew-flashmob report --wins-out or crew-flashmob wins record.'));
    } else {
      var maxV = Math.max(1, ...ranked.map(function(a){ return a.totalVvu; }));
      var slot = 860 / ranked.length;
      svg.appendChild(svgEl('line', { x1: 50, y1: 170, x2: 910, y2: 170, stroke: border, 'stroke-width': 1 }));
      ranked.forEach(function(a, i){
        var bx = 58 + i * slot;
        var bw = Math.min(44, slot - 16);
        var bh = (a.totalVvu / maxV) * 130;
        svg.appendChild(svgEl('rect', { x: bx, y: 170 - bh, width: bw, height: Math.max(4, bh), rx: 6, fill: emerald }));
        svg.appendChild(svgEl('text', { x: bx + bw / 2, y: 164 - bh, 'text-anchor': 'middle', fill: emerald, 'font-size': 10, 'font-weight': 700, 'font-family': 'monospace' }, Number(a.totalVvu).toFixed(1)));
        svg.appendChild(svgEl('text', { x: bx + bw / 2, y: 188, 'text-anchor': 'middle', fill: muted, 'font-size': 10, 'font-weight': 700 }, a.displayName.slice(0, 11)));
      });
    }

    var cards = el('agent-cards'); clear(cards);
    agents.forEach(function(a){
      var c = mk('div', 'agent-card');
      c.addEventListener('click', function(){
        activeAgentFilter = a.personaId;
        el('wins-agent-filter').value = a.personaId;
        activateTab('wins');
        renderWins();
      });
      var head = mk('div', 'agent-head');
      var left = mk('div');
      left.style.display = 'flex'; left.style.alignItems = 'center'; left.style.gap = '9px';
      left.appendChild(mk('span', 'agent-code', a.code));
      var nmWrap = mk('div');
      nmWrap.appendChild(mk('div', 'agent-name', a.displayName));
      nmWrap.appendChild(mk('div', 'proof-box', a.primaryBucket + (a.installed ? ' · installed' : ' · standby')));
      left.appendChild(nmWrap);
      head.appendChild(left);
      head.appendChild(mk('div', 'agent-vvu', Number(a.totalVvu || 0).toFixed(1) + ' VV'));
      c.appendChild(head);

      var pills = mk('div');
      pills.style.display = 'flex'; pills.style.flexWrap = 'wrap'; pills.style.gap = '5px';
      pills.appendChild(mk('span', a.verifiedWins > 0 ? 'pill ok' : 'pill', (a.verifiedWins || 0) + ' verified win(s)'));
      if (a.corroboratedSaves > 0) pills.appendChild(mk('span', 'pill info', a.corroboratedSaves + ' corroborated'));
      if (a.unverifiedCount > 0) pills.appendChild(mk('span', 'pill warn', a.unverifiedCount + ' unverified (0 VV)'));
      if (a.sessions > 0) pills.appendChild(mk('span', 'pill', a.sessions + ' sess · ' + fmtUsd(a.costUsd)));
      c.appendChild(pills);

      if (a.installedHarnesses && a.installedHarnesses.length > 0) {
        c.appendChild(mk('div', 'proof-box', 'Harnesses: ' + a.installedHarnesses.join(', ')));
      }
      cards.appendChild(c);
    });
  }

  function renderWins(){
    var list = filteredWins();
    var stFilter = el('wins-status-filter').value;
    var q = (el('wins-search').value || '').trim().toLowerCase();
    var filtered = list.filter(function(w){
      if (activeAgentFilter && w.personaId !== activeAgentFilter) return false;
      if (stFilter === 'verified' && !w.verified) return false;
      if (stFilter === 'unverified' && w.verified) return false;
      if (q) {
        var hay = (w.title + ' ' + w.displayName + ' ' + w.project + ' ' + w.category + ' ' + (w.proof && w.proof.proofRef || '')).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });
    el('wins-count-pill').textContent = filtered.length + ' record(s)';
    var tbody = el('wins-rows'); clear(tbody);
    filtered.forEach(function(w){
      var tr = mk('tr');
      var stTd = mk('td');
      stTd.appendChild(mk('span', w.verified ? 'pill ok' : 'pill warn', w.verified ? ('VERIFIED · ' + Number(w.vvu).toFixed(2) + ' VV') : 'QUARANTINED · 0.00 VV'));
      tr.appendChild(stTd);
      tr.appendChild(mk('td', '', w.displayName));
      tr.appendChild(mk('td', '', w.category));
      var winTd = mk('td');
      winTd.appendChild(mk('strong', '', w.title));
      winTd.appendChild(mk('div', 'proof-box', w.project + ' · ' + w.location + (w.evidence ? ' — ' + w.evidence : '')));
      tr.appendChild(winTd);
      var saveTxt = [];
      if (w.savedEffort && w.savedEffort.riskSurfaceSharePct > 0) saveTxt.push(w.savedEffort.riskSurfaceSharePct + '% surface');
      if (w.savedEffort && w.savedEffort.corroboratedBy && w.savedEffort.corroboratedBy.length > 0) saveTxt.push('+' + w.savedEffort.corroboratedBy.join(', '));
      if (w.savedEffort && w.savedEffort.blastFanIn > 0) saveTxt.push('fan-in ' + w.savedEffort.blastFanIn);
      tr.appendChild(mk('td', '', saveTxt.join(' · ') || '—'));
      var prTd = mk('td');
      var pr = w.proof || {};
      prTd.appendChild(mk('code', '', (pr.proofType || 'artifact') + ':' + (pr.proofRef || 'unverified')));
      prTd.appendChild(mk('div', 'proof-box', 'sha256:' + String(pr.contentSha256 || '').slice(0, 16) + '…'));
      tr.appendChild(prTd);
      tbody.appendChild(tr);
    });
    if (!tbody.firstChild) {
      var tr = mk('tr'); var td = mk('td', '', 'No matching verifiable win records.'); td.colSpan = 6; tr.appendChild(td); tbody.appendChild(tr);
    }
  }

  function renderVibesAndSessions(){
    var vCard = el('vibes-card'); clear(vCard);
    var v = DATA.vibes || { present: false };
    var vh = mk('h2');
    vh.appendChild(mk('span', '', 'VIBES (.ai-audit/) Provenance Hub'));
    vh.appendChild(mk('span', v.present ? 'pill ok' : 'pill', v.present ? 'ACTIVE' : 'ABSENT IN WORKSPACE'));
    vCard.appendChild(vh);
    if (v.present) {
      vCard.appendChild(mk('div', 'card-sub', 'Project: ' + v.project + ' · Manifest entries: ' + v.manifestEntries + ' · Annotations: ' + v.annotations + ' (' + v.verifiedAnnotations + ' verified) · Incidents: ' + v.incidents + ' · Max PRISM Risk: ' + v.maxPrismRisk));
    } else {
      vCard.appendChild(mk('div', 'card-sub', 'No .ai-audit/ store detected in the scanned workspace — VIBES panel stays compact until active.'));
    }

    var mp = DATA.modelPerformance || { totalRuns: 0, matrix: [], recommendations: [] };
    el('model-bench-pill').textContent = (mp.totalRuns || 0) + ' run(s)';
    var mbBody = el('model-bench-rows'); clear(mbBody);
    (mp.matrix || []).forEach(function(row){
      var tr = mk('tr');
      tr.appendChild(mk('td', '', row.modelId + ' @' + row.modelVersion));
      tr.appendChild(mk('td', '', row.taskType));
      tr.appendChild(mk('td', '', row.topology + ' / ' + row.promptWeight));
      tr.appendChild(mk('td', '', row.runs));
      tr.appendChild(mk('td', '', row.successRate + '% · ' + row.avgScore + '%'));
      tr.appendChild(mk('td', '', row.avgRetries));
      tr.appendChild(mk('td', '', Math.round((row.avgWallClockMs || 0) / 1000) + 's'));
      tr.appendChild(mk('td', '', fmtUsd(row.avgCostUsd)));
      mbBody.appendChild(tr);
    });
    if (!mbBody.firstChild) {
      var mtr = mk('tr'); var mtd = mk('td', '', 'No model benchmark runs recorded yet (run crew-flashmob models record or node scripts/bench-harness.js).'); mtd.colSpan = 8; mtr.appendChild(mtd); mbBody.appendChild(mtr);
    }
    var recsDiv = el('model-bench-recs'); clear(recsDiv);
    (mp.recommendations || []).forEach(function(rec){
      recsDiv.appendChild(mk('div', '', 'Tuning Rec (' + rec.modelId + ' / ' + rec.taskType + '): ' + rec.winner + ' — ' + rec.evidence));
    });

    var sessions = filteredSessions();
    el('sess-count-pill').textContent = sessions.length + ' session(s)';
    var sBody = el('session-rows'); clear(sBody);
    sessions.slice(0, 60).forEach(function(s){
      var tr = mk('tr');
      tr.appendChild(mk('td', '', String(s.endedAtUtc || '').replace('T', ' ').slice(0, 16)));
      tr.appendChild(mk('td', '', s.harness));
      tr.appendChild(mk('td', '', s.project));
      tr.appendChild(mk('td', '', s.model));
      tr.appendChild(mk('td', '', s.turns));
      tr.appendChild(mk('td', '', fmtTok((s.inputTokens || 0) + (s.outputTokens || 0) + (s.cacheReadTokens || 0))));
      tr.appendChild(mk('td', '', fmtUsd(s.costUsd)));
      tr.appendChild(mk('td', '', (s.personas || []).join(', ') || '—'));
      sBody.appendChild(tr);
    });
    if (!sBody.firstChild) {
      var tr = mk('tr'); var td = mk('td', '', 'No multi-harness sessions recorded yet.'); td.colSpan = 8; tr.appendChild(td); sBody.appendChild(tr);
    }
  }

  function renderCharts(){ renderDailyChart(); renderHq(); }
  function renderAll(){ renderOverview(); renderCharts(); renderWins(); renderVibesAndSessions(); }
  renderAll();
})();
</script>
</body>
</html>
`;
}

module.exports = {
  serializeSafeJsonForScript,
  renderCrewHqDashboardHtml,
};
