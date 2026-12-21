'use strict';
/**
 * Zero-dependency Standalone Offline & Live HTML Command Center + Crew HQ Dashboard
 * Generator for CrewFlashMob (`~/.config/crew/telemetry/dashboard.html`).
 *
 * Works 100% standalone without NeckBeard or Crew Desktop:
 * - Zero external scripts, fonts, or CDNs (100% offline & print-to-PDF ready).
 * - Matches `thecrewis.here` brand system:
 *     - Default Dark = Nordic Blue (`data-palette="blue"`, `data-theme="dark"`).
 *     - All 3 calibrated website palettes (Nordic Blue, Forest Green, Obsidian Purple)
 *       × Dark & Light modes with live switcher and localStorage persistence.
 * - Strict XSS safety: safe JSON embedding (`\u003c`, `\u003e`, `\u0026`) and
 *   pure DOM `textContent` rendering for all untrusted telemetry/win/report strings.
 * - 6 interactive views:
 *     1. Overview & Economics (Spend, Tokens, Cache Savings, Velocity, All Crew Projects, Models)
 *     2. Reports & Re-Analysis (Per-Project / All Reports, History Selector, Side-by-Side Diff, Launch Re-Analysis)
 *     3. Crew HQ (All 16 Crew Personas — VVUs, Wins, Spend, Harnesses, Drill-Down)
 *     4. Verifiable Wins & Proof Ledger (SHA-256 Digests, Proof Refs, 0-VV Quarantine)
 *     5. Executive Risk Surface (All 7 Pure-SVG Charts when Flashmob Audit Boards exist)
 *     6. VIBES, Model Benchmarks & Multi-Harness Sessions Forensics
 */

const { slugOk } = require('./flashmob');
const { isTelemetrySharingBlocked } = require('./community-feedback');
const { escapeXml, renderExecutiveSvgBundle } = require('./report-visuals');

const VALID_PALETTES = new Set(['blue', 'green', 'purple']);
const FORBIDDEN_CLIENT_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
]);
const MAX_CLIENT_CUSTOM_AGENTS = 128;
const MAX_CLIENT_DEMAND_ITEMS = 32;

function isPlainClientObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function sanitizeClientText(rawVal, maxLen = 96) {
  if (rawVal === undefined || rawVal === null) return '';
  const cleaned = String(rawVal)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/https?:\/\//gi, '[url-redacted]/')
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function sanitizeClientNonNegInt(rawVal) {
  const num = Number(rawVal);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.trunc(num);
}

function sanitizeClientNonNegFloat(rawVal) {
  const num = Number(rawVal);
  if (!Number.isFinite(num) || num <= 0) return 0;
  return Math.round(num * 100) / 100;
}

function sanitizeClientToolGaps(rawGaps) {
  const list = Array.isArray(rawGaps) ? rawGaps : [];
  const out = [];
  for (let i = 0; i < list.length && out.length < 8; i += 1) {
    const tag = sanitizeClientText(list[i], 48);
    if (tag && !FORBIDDEN_CLIENT_KEYS.has(tag.toLowerCase()) && !out.includes(tag)) out.push(tag);
  }
  return out;
}

function sanitizeCustomAgentForClient(raw) {
  if (!isPlainClientObject(raw)) return null;
  const rawId = sanitizeClientText(raw.id, 48);
  const isForbiddenId = FORBIDDEN_CLIENT_KEYS.has(rawId.toLowerCase());
  const safeId = !isForbiddenId && slugOk(rawId) ? rawId : '';
  const effectiveId = isForbiddenId ? '' : safeId || rawId;
  const handle = sanitizeClientText(raw.handle || effectiveId || 'custom-agent', 64) || 'custom-agent';
  const code = sanitizeClientText(raw.code || handle.slice(0, 2).toUpperCase(), 3).toUpperCase() || 'FX';
  return {
    id: effectiveId,
    safeSlugId: safeId,
    handle,
    code,
    domain: sanitizeClientText(raw.domain || 'general.custom', 64) || 'general.custom',
    archetype: sanitizeClientText(raw.archetype || 'investigator', 24) || 'investigator',
    toolingNeed: sanitizeClientText(raw.toolingNeed || raw.tooling_need || 'none', 16) || 'none',
    scope: sanitizeClientText(raw.scope || 'session', 16) || 'session',
    kept: Boolean(raw.kept),
    edited: Boolean(raw.edited),
    nominated: Boolean(raw.nominated),
    runs: sanitizeClientNonNegInt(raw.runs),
    reused: sanitizeClientNonNegInt(raw.reused),
    totalVvu: sanitizeClientNonNegFloat(raw.totalVvu !== undefined ? raw.totalVvu : raw.vvu),
    verifiedWins: sanitizeClientNonNegInt(raw.verifiedWins !== undefined ? raw.verifiedWins : raw.wins),
    toolGaps: sanitizeClientToolGaps(raw.toolGaps || raw.tool_gaps),
  };
}

function sanitizeBuiltinUsageForClient(rawUsage) {
  const builtinUsage = {};
  if (!isPlainClientObject(rawUsage)) return builtinUsage;
  for (const key of Object.getOwnPropertyNames(rawUsage)) {
    if (FORBIDDEN_CLIENT_KEYS.has(key.toLowerCase())) continue;
    const safeKey = sanitizeClientText(key, 32).toLowerCase();
    if (!safeKey || FORBIDDEN_CLIENT_KEYS.has(safeKey)) continue;
    builtinUsage[safeKey] = sanitizeClientNonNegInt(rawUsage[key]);
  }
  return builtinUsage;
}

function sanitizeTopDomainsForClient(rawDomains) {
  return (Array.isArray(rawDomains) ? rawDomains : [])
    .slice(0, MAX_CLIENT_DEMAND_ITEMS)
    .filter(isPlainClientObject)
    .map((d) => ({
      domain: sanitizeClientText(d.domain || 'general.custom', 64) || 'general.custom',
      archetype: sanitizeClientText(d.archetype || 'investigator', 24) || 'investigator',
      toolingNeed: sanitizeClientText(d.toolingNeed || d.tooling_need || 'none', 16) || 'none',
      runs: sanitizeClientNonNegInt(d.runs),
      forged: sanitizeClientNonNegInt(d.forged),
      kept: sanitizeClientNonNegInt(d.kept),
      edited: sanitizeClientNonNegInt(d.edited),
      reused: sanitizeClientNonNegInt(d.reused),
      retentionScore: sanitizeClientNonNegInt(
        d.retentionScore !== undefined
          ? d.retentionScore
          : sanitizeClientNonNegInt(d.kept) + sanitizeClientNonNegInt(d.reused)
      ),
      totalVvu: sanitizeClientNonNegFloat(d.totalVvu !== undefined ? d.totalVvu : d.vvu),
      verifiedWins: sanitizeClientNonNegInt(d.verifiedWins !== undefined ? d.verifiedWins : d.wins),
      toolGaps: sanitizeClientToolGaps(d.toolGaps || d.tool_gaps),
    }));
}

function sanitizeTopToolGapsForClient(rawGaps) {
  return (Array.isArray(rawGaps) ? rawGaps : [])
    .slice(0, MAX_CLIENT_DEMAND_ITEMS)
    .filter(isPlainClientObject)
    .map((g) => ({
      tag: sanitizeClientText(g.tag, 48),
      count: sanitizeClientNonNegInt(g.count),
      domains: (Array.isArray(g.domains) ? g.domains : [])
        .slice(0, 6)
        .map((dom) => sanitizeClientText(dom, 64))
        .filter(Boolean),
    }))
    .filter((g) => Boolean(g.tag) && !FORBIDDEN_CLIENT_KEYS.has(g.tag.toLowerCase()));
}

function collectNominationCandidatesForClient(rawCandidates, customAgents) {
  const seenCandidates = new Set();
  const nominationCandidates = [];
  const pushCandidate = (cand) => {
    const norm = sanitizeCustomAgentForClient(cand);
    if (!norm || !norm.safeSlugId || norm.nominated || norm.reused < 2) return;
    if (seenCandidates.has(norm.safeSlugId) || nominationCandidates.length >= MAX_CLIENT_DEMAND_ITEMS) return;
    seenCandidates.add(norm.safeSlugId);
    nominationCandidates.push({
      id: norm.safeSlugId,
      handle: norm.handle,
      code: norm.code,
      domain: norm.domain,
      archetype: norm.archetype,
      toolingNeed: norm.toolingNeed,
      scope: norm.scope,
      reused: norm.reused,
      runs: norm.runs,
      totalVvu: norm.totalVvu,
      verifiedWins: norm.verifiedWins,
      toolGaps: norm.toolGaps,
      nominateCommand: `crew-flashmob feedback nominate ${norm.safeSlugId}`,
    });
  };
  for (const cand of Array.isArray(rawCandidates) ? rawCandidates : []) {
    pushCandidate(cand);
  }
  for (const agent of customAgents) {
    if (agent.reused >= 2 && !agent.nominated) pushCandidate(agent);
  }
  return nominationCandidates;
}

function resolveClientSharingState(raw, options = {}) {
  const safeOpts = isPlainClientObject(options) ? options : {};
  const sharingEnabled = Boolean(raw.sharingEnabled === true);
  if (raw.sharingBlocked !== undefined) {
    const sharingBlocked = Boolean(raw.sharingBlocked);
    const sharingBlockReason = sanitizeClientText(
      raw.sharingBlockReason || (!sharingEnabled ? 'opt_in_disabled' : ''),
      32
    );
    return { sharingEnabled, sharingBlocked, sharingBlockReason };
  }
  const block = isTelemetrySharingBlocked({
    config: { enabled: sharingEnabled },
    env: isPlainClientObject(safeOpts.env) ? safeOpts.env : process.env,
    enclave: Boolean(safeOpts.enclave),
  });
  return {
    sharingEnabled,
    sharingBlocked: Boolean(block.blocked),
    sharingBlockReason: sanitizeClientText(block.reason || (!sharingEnabled ? 'opt_in_disabled' : ''), 32),
  };
}

function sanitizeForgedSummaryForClient(rawSummary, options = {}) {
  const raw = isPlainClientObject(rawSummary) ? rawSummary : {};
  const { sharingEnabled, sharingBlocked, sharingBlockReason } = resolveClientSharingState(raw, options);
  const customAgents = (Array.isArray(raw.customAgents) ? raw.customAgents : [])
    .slice(0, MAX_CLIENT_CUSTOM_AGENTS)
    .map(sanitizeCustomAgentForClient)
    .filter(Boolean);
  return {
    totalEvents: sanitizeClientNonNegInt(raw.totalEvents),
    sharingEnabled,
    sharingBlocked,
    sharingBlockReason,
    builtinUsage: sanitizeBuiltinUsageForClient(raw.builtinUsage),
    customAgents,
    topDomains: sanitizeTopDomainsForClient(raw.topDomains),
    topToolGaps: sanitizeTopToolGapsForClient(raw.topToolGaps),
    nominationCandidates: collectNominationCandidatesForClient(raw.nominationCandidates, customAgents),
  };
}

function serializeSafeJsonForScript(obj) {
  const rawJson = JSON.stringify(obj === undefined ? null : obj);
  return String(rawJson === undefined ? 'null' : rawJson)
    .replace(/&/g, '\\u0026')
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function renderCrewHqDashboardHtml(snapshot, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const defaultTheme = String(opts.theme || 'dark').toLowerCase() === 'light' ? 'light' : 'dark';
  const rawPal = String(opts.palette || 'blue').toLowerCase();
  const defaultPalette = VALID_PALETTES.has(rawPal) ? rawPal : 'blue';

  // Pre-render the 7 Executive Risk Surface SVGs if an audit report is available
  let auditSvgSection = '<div class="empty-box"><h3>No Full-Crew Audit Boards Detected Yet</h3><p>Run <code>crew-flashmob audit-plan</code> and <code>crew-flashmob report --boards ...</code> to populate the 7 executive Risk Surface, Corroboration Matrix, and Remediation ROI visualizations here automatically.</p></div>';
  if (snapshot && snapshot.latestAuditReport) {
    const svgsLight = renderExecutiveSvgBundle(snapshot.latestAuditReport, 'light');
    const svgsDark = renderExecutiveSvgBundle(snapshot.latestAuditReport, 'dark');
    const order = [
      'risk-scorecard.svg',
      ...(svgsDark['risk-surface-delta.svg'] && svgsLight['risk-surface-delta.svg'] ? ['risk-surface-delta.svg'] : []),
      'risk-surface.svg',
      'corroboration-matrix.svg',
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

  const snap = isPlainClientObject(snapshot) ? snapshot : {};
  const rawModelPerf = isPlainClientObject(snap.modelPerformance) ? snap.modelPerformance : {};
  const safeModelPerf = {
    totalRuns: sanitizeClientNonNegInt(rawModelPerf.totalRuns),
    matrix: Array.isArray(rawModelPerf.matrix) ? rawModelPerf.matrix : [],
    recommendations: Array.isArray(rawModelPerf.recommendations) ? rawModelPerf.recommendations : [],
  };

  // Strip raw paths (already stripped by hq-telemetry/hq-reports) and heavy SVG source before embedding
  const clientData = {
    schema: typeof snap.schema === 'string' ? snap.schema : '',
    generatedAtUtc: typeof snap.generatedAtUtc === 'string' ? snap.generatedAtUtc : '',
    cacheBackend: typeof snap.cacheBackend === 'string' ? snap.cacheBackend : '',
    installedAgentCount: sanitizeClientNonNegInt(snap.installedAgentCount),
    portfolio: isPlainClientObject(snap.portfolio) ? snap.portfolio : {},
    harnesses: Array.isArray(snap.harnesses) ? snap.harnesses : [],
    workspaces: Array.isArray(snap.workspaces) ? snap.workspaces : [],
    projects: Array.isArray(snap.projects) ? snap.projects : [],
    reports: Array.isArray(snap.reports) ? snap.reports : [],
    models: Array.isArray(snap.models) ? snap.models : [],
    modelPerformance: safeModelPerf,
    forgedSummary: sanitizeForgedSummaryForClient(snap.forgedSummary, {
      env: opts.env,
      enclave: opts.enclave,
    }),
    daily: Array.isArray(snap.daily) ? snap.daily : [],
    agents: Array.isArray(snap.agents) ? snap.agents : [],
    wins: Array.isArray(snap.wins) ? snap.wins : [],
    recentSessions: Array.isArray(snap.recentSessions) ? snap.recentSessions : [],
    vibes: isPlainClientObject(snap.vibes) ? snap.vibes : { present: false },
    hasAuditReport: Boolean(snap.latestAuditReport),
    liveServer: Boolean(opts.liveServer),
    csrfToken: opts.liveServer && typeof opts.csrfToken === 'string' ? opts.csrfToken : '',
  };

  const safeJson = serializeSafeJsonForScript(clientData);
  const title = escapeXml(opts.title || 'Crew HQ & Flashmob Command Center');

  return `<!DOCTYPE html>
<html lang="en" data-theme="${defaultTheme}" data-palette="${defaultPalette}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>${title}</title>
<style>
  /* ========================================================================
     Crew HQ Brand Palettes — synced with thecrewis.here/public/styles/crew-brand.css
     Default Dark: Nordic Blue (#0a0e14 / #151e2b / #6eb2ff)
     Palettes: Nordic Blue (blue), Forest Green (green), Obsidian Purple (purple)
     ======================================================================== */
  :root {
    --sans: "Avenir Next", "SF Pro Display", "Segoe UI", system-ui, -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
    --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    --radius-sm: 8px;
    --radius-md: 14px;
    --radius-lg: 18px;
  }

  /* 1. Nordic Blue — Dark (DEFAULT) */
  :root,
  html[data-palette="blue"][data-theme="dark"] {
    color-scheme: dark;
    --bg: #0a0e14;
    --surface: #111822;
    --card: #151e2b;
    --card-alt: #1b2738;
    --border: #243347;
    --border-strong: #374d6b;
    --ink: #eff4f9;
    --muted: #9eb0c5;
    --subtle: #788ea8;
    --accent: #6eb2ff;
    --accent-2: #5cc8f5;
    --cta-bg: #5ba8ff;
    --cta-ink: #06101d;
    --emerald: #34d399;
    --emerald-bg: #0e2e24;
    --crimson: #fca5a5;
    --crimson-bg: #3b171b;
    --blue: #6eb2ff;
    --blue-bg: #12263f;
    --amber: #f59e0b;
    --amber-bg: #33240d;
    --hero-glow: rgba(91, 168, 255, 0.12);
    --shadow: 0 12px 30px rgba(2, 6, 12, 0.48);
  }
  /* 1b. Nordic Blue — Light */
  html[data-palette="blue"][data-theme="light"] {
    color-scheme: light;
    --bg: #f4f6f9;
    --surface: #e9eef4;
    --card: #ffffff;
    --card-alt: #eef2f7;
    --border: #d0dae6;
    --border-strong: #a6b7cb;
    --ink: #101824;
    --muted: #445469;
    --subtle: #66788f;
    --accent: #1a56b0;
    --accent-2: #0e6288;
    --cta-bg: #154ca1;
    --cta-ink: #ffffff;
    --emerald: #0f766e;
    --emerald-bg: #d1fae5;
    --crimson: #b91c1c;
    --crimson-bg: #fee2e2;
    --blue: #1a56b0;
    --blue-bg: #dbeafe;
    --amber: #92400e;
    --amber-bg: #fef3c7;
    --hero-glow: rgba(21, 76, 161, 0.08);
    --shadow: 0 2px 10px rgba(11, 21, 34, 0.06);
  }

  /* 2. Forest Green — Dark */
  html[data-palette="green"][data-theme="dark"] {
    color-scheme: dark;
    --bg: #0c1613;
    --surface: #12211d;
    --card: #162924;
    --card-alt: #1b322b;
    --border: #28463d;
    --border-strong: #3b6357;
    --ink: #f5f1e8;
    --muted: #a8c0b7;
    --subtle: #7f9d92;
    --accent: #4fd1b5;
    --accent-2: #f2b84b;
    --cta-bg: #e66548;
    --cta-ink: #0b1411;
    --emerald: #4fd1b5;
    --emerald-bg: #0f2f28;
    --crimson: #fca5a5;
    --crimson-bg: #3c191a;
    --blue: #4fd1b5;
    --blue-bg: #11302a;
    --amber: #f2b84b;
    --amber-bg: #35270f;
    --hero-glow: rgba(79, 209, 181, 0.12);
    --shadow: 0 12px 30px rgba(3, 10, 8, 0.5);
  }
  /* 2b. Forest Green — Light */
  html[data-palette="green"][data-theme="light"] {
    color-scheme: light;
    --bg: #faf7f0;
    --surface: #f2ece0;
    --card: #fffdf8;
    --card-alt: #f5efe3;
    --border: #dfd7c6;
    --border-strong: #bfb39c;
    --ink: #14211d;
    --muted: #44554f;
    --subtle: #6b7d76;
    --accent: #0f6e61;
    --accent-2: #b83b22;
    --cta-bg: #c44328;
    --cta-ink: #fffdf8;
    --emerald: #0f6e61;
    --emerald-bg: #d1fae5;
    --crimson: #b83b22;
    --crimson-bg: #fee2e2;
    --blue: #0f6e61;
    --blue-bg: #d9f3ee;
    --amber: #8c5808;
    --amber-bg: #fef3c7;
    --hero-glow: rgba(12, 94, 82, 0.08);
    --shadow: 0 2px 10px rgba(20, 33, 29, 0.06);
  }

  /* 3. Obsidian Purple — Dark */
  html[data-palette="purple"][data-theme="dark"] {
    color-scheme: dark;
    --bg: #0c0a12;
    --surface: #14111f;
    --card: #191527;
    --card-alt: #201b32;
    --border: #2d2645;
    --border-strong: #443a66;
    --ink: #f4f2fa;
    --muted: #aba3c2;
    --subtle: #837a9e;
    --accent: #b89bff;
    --accent-2: #9fa8ff;
    --cta-bg: #b89bff;
    --cta-ink: #0e0a1a;
    --emerald: #34d399;
    --emerald-bg: #102e26;
    --crimson: #fca5a5;
    --crimson-bg: #3c1824;
    --blue: #9fa8ff;
    --blue-bg: #1e1c42;
    --amber: #f5b942;
    --amber-bg: #362710;
    --hero-glow: rgba(184, 155, 255, 0.14);
    --shadow: 0 12px 30px rgba(6, 4, 14, 0.54);
  }
  /* 3b. Obsidian Purple — Light */
  html[data-palette="purple"][data-theme="light"] {
    color-scheme: light;
    --bg: #f6f5f9;
    --surface: #ece9f3;
    --card: #ffffff;
    --card-alt: #f1eef7;
    --border: #d8d2e5;
    --border-strong: #b5abc9;
    --ink: #171324;
    --muted: #4d4663;
    --subtle: #736b8a;
    --accent: #5b28b8;
    --accent-2: #4338ca;
    --cta-bg: #5323aa;
    --cta-ink: #ffffff;
    --emerald: #0f766e;
    --emerald-bg: #d1fae5;
    --crimson: #b91c1c;
    --crimson-bg: #fee2e2;
    --blue: #4338ca;
    --blue-bg: #e0e7ff;
    --amber: #92400e;
    --amber-bg: #fef3c7;
    --hero-glow: rgba(83, 35, 170, 0.08);
    --shadow: 0 2px 10px rgba(23, 19, 36, 0.06);
  }

  html[data-theme="dark"] .theme-light-only { display: none; }
  html[data-theme="light"] .theme-dark-only { display: none; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: radial-gradient(900px 420px at 14% -8%, var(--hero-glow), transparent 65%), var(--bg);
    color: var(--ink);
    font-family: var(--sans);
    line-height: 1.48;
  }
  .shell { max-width: 1260px; margin: 0 auto; padding: 20px 18px 52px; }
  header.topbar {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 14px;
    background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-lg);
    padding: 16px 22px; margin-bottom: 16px; box-shadow: var(--shadow);
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .brand-mark {
    width: 38px; height: 38px; border-radius: 11px; flex-shrink: 0;
    display: inline-flex; align-items: center; justify-content: center;
    background: var(--surface); border: 1px solid var(--border-strong); color: var(--accent);
    font-family: var(--mono); font-weight: 800; font-size: 16px;
  }
  .brand h1 { margin: 0; font-size: 19px; letter-spacing: -0.02em; }
  .brand .sub { font-size: 11.5px; color: var(--muted); margin-top: 2px; font-family: var(--mono); }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  select, button, input[type="search"] {
    background: var(--surface); color: var(--ink); border: 1px solid var(--border); border-radius: 10px;
    padding: 7px 12px; font-size: 12.5px; font-family: var(--sans); cursor: pointer; min-height: 36px;
  }
  input[type="search"] { cursor: text; min-width: 210px; }
  button:hover, select:hover { border-color: var(--accent); }
  button:focus-visible, select:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  button.primary { background: var(--cta-bg); color: var(--cta-ink); border-color: var(--cta-bg); font-weight: 700; }
  button.primary:hover { filter: brightness(1.08); }
  button:disabled { opacity: 0.55; cursor: not-allowed; }
  .palette-group { display: inline-flex; align-items: center; gap: 4px; background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 3px; }
  .palette-btn {
    display: inline-flex; align-items: center; gap: 6px; padding: 5px 9px; min-height: 30px;
    border-radius: 7px; border: 1px solid transparent; background: transparent; color: var(--muted); font-size: 11.5px; font-weight: 600;
  }
  .palette-btn.active { background: var(--card); color: var(--ink); border-color: var(--border-strong); }
  .swatch-dot { width: 9px; height: 9px; border-radius: 999px; display: inline-block; }
  .swatch-dot.is-blue { background: #5ba8ff; }
  .swatch-dot.is-green { background: #4fd1b5; }
  .swatch-dot.is-purple { background: #b89bff; }

  nav.tabs { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 18px; }
  nav.tabs button.tab {
    padding: 9px 15px; border-radius: 999px; font-weight: 700; font-size: 12.5px; background: var(--card); color: var(--muted);
  }
  nav.tabs button.tab.active { background: var(--cta-bg); color: var(--cta-ink); border-color: var(--cta-bg); }
  .view { display: none; }
  .view.active { display: block; }
  .kpi-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px; margin-bottom: 16px; }
  .kpi {
    background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-md); padding: 14px 16px; box-shadow: var(--shadow);
  }
  .kpi .tag { font-size: 10px; font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase; color: var(--subtle); display: flex; justify-content: space-between; }
  .kpi .val { font-family: var(--mono); font-size: 25px; font-weight: 800; margin: 6px 0 4px; }
  .kpi .meta { font-size: 11.5px; color: var(--muted); font-family: var(--mono); }
  .card {
    background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 18px 20px; margin-bottom: 16px; box-shadow: var(--shadow);
  }
  .card h2 { margin: 0 0 10px; font-size: 15.5px; display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
  .card-sub { font-size: 12px; color: var(--muted); margin: -4px 0 12px; }
  .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(380px, 1fr)); gap: 16px; }
  .agent-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(270px, 1fr)); gap: 12px; }
  .agent-card {
    background: var(--card-alt); border: 1px solid var(--border); border-radius: var(--radius-md); padding: 14px;
    display: flex; flex-direction: column; gap: 8px; cursor: pointer; transition: border-color 0.12s;
  }
  .agent-card:hover { border-color: var(--accent); }
  .agent-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
  .agent-code {
    display: inline-flex; align-items: center; justify-content: center; width: 32px; height: 32px; border-radius: 9px;
    font-family: var(--mono); font-weight: 800; font-size: 12px; background: var(--surface); border: 1px solid var(--border); color: var(--accent);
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
  tr.selected-row { background: var(--card-alt); }
  code { font-family: var(--mono); font-size: 11px; }
  .chart-card { background: var(--card); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 12px; margin-bottom: 14px; overflow-x: auto; }
  .chart-card svg { display: block; width: 100%; height: auto; }
  .filter-bar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-bottom: 12px; }
  .empty-box { background: var(--card); border: 1px dashed var(--border); border-radius: var(--radius-md); padding: 26px; text-align: center; color: var(--muted); }
  .proof-box { font-family: var(--mono); font-size: 10.5px; color: var(--muted); word-break: break-all; margin-top: 4px; }
  .compare-box {
    background: var(--card-alt); border: 1px solid var(--border-strong); border-radius: var(--radius-md);
    padding: 14px 16px; margin-bottom: 14px;
  }
  .compare-banner { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; margin-bottom: 10px; }
  .diff-cols { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 12px; margin-top: 10px; }
  .diff-col { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; }
  .diff-col h4 { margin: 0 0 6px; font-size: 12px; font-family: var(--mono); }
  .diff-item { font-size: 11.5px; padding: 4px 0; border-bottom: 1px dashed var(--border); }
  .diff-item:last-child { border-bottom: none; }
  .reanalyze-status {
    background: var(--surface); border: 1px solid var(--border-strong); border-radius: 10px;
    padding: 10px 14px; margin-bottom: 12px; font-size: 12px; font-family: var(--mono); display: none;
  }
  .reanalyze-status.show { display: block; }
  .cmd-list { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; }
  .cmd-row {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
    background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 8px 11px;
  }
  .cmd-row code { font-size: 11.5px; color: var(--ink); word-break: break-all; }
  .cmd-copy-btn { padding: 4px 10px; min-height: 28px; font-size: 11px; font-weight: 700; }
  .signal-preview-pre {
    background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
    padding: 10px 12px; margin: 10px 0 0; font-family: var(--mono); font-size: 11px; color: var(--ink);
    white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow-y: auto; display: none;
  }
  .signal-preview-pre.show { display: block; }
  footer { text-align: center; color: var(--subtle); font-size: 11.5px; margin-top: 28px; font-family: var(--mono); }
  @media (max-width: 720px) {
    .grid-2 { grid-template-columns: 1fr; }
    select, button { min-height: 44px; }
  }
  @media (prefers-reduced-motion: reduce) { * { transition: none !important; animation: none !important; } }
  @media print { .controls, nav.tabs, .filter-bar, .reanalyze-status { display: none !important; } .view { display: block !important; } }
</style>
</head>
<body>
<div class="shell">
  <header class="topbar">
    <div class="brand">
      <div class="brand-mark" aria-hidden="true">C</div>
      <div>
        <h1>${title}</h1>
        <div class="sub" id="hdr-sub">Zero-token local telemetry · Standalone CrewFlashMob HQ</div>
      </div>
    </div>
    <div class="controls">
      <select id="ws-filter" aria-label="Filter by project"><option value="">All Projects</option></select>
      <div class="palette-group" role="group" aria-label="Brand theme palette">
        <button type="button" class="palette-btn" data-palette-choice="blue"><span class="swatch-dot is-blue" aria-hidden="true"></span><span>Nordic Blue</span></button>
        <button type="button" class="palette-btn" data-palette-choice="green"><span class="swatch-dot is-green" aria-hidden="true"></span><span>Forest Green</span></button>
        <button type="button" class="palette-btn" data-palette-choice="purple"><span class="swatch-dot is-purple" aria-hidden="true"></span><span>Obsidian Purple</span></button>
      </div>
      <button id="theme-toggle" type="button" aria-label="Toggle dark and light mode">Dark / Light</button>
    </div>
  </header>

  <nav class="tabs" role="tablist">
    <button class="tab active" data-tab="overview" type="button">Overview &amp; Projects</button>
    <button class="tab" data-tab="reports" type="button">Reports &amp; Re-Analysis</button>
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
    <div class="card">
      <h2><span>Crew Projects Scorecards</span><span class="pill" id="ws-count-pill">0 projects</span></h2>
      <div class="card-sub">Every project Crew has run in is automatically tracked below. Click a project to scope the dashboard, or jump straight to its Reports &amp; Re-Analysis history.</div>
      <table><thead><tr><th>Project</th><th>Roster</th><th>Sessions / Turns</th><th>Agent Time</th><th>Cache Hit</th><th>Spend</th><th>Verified VVUs</th><th>Reports / Grade</th></tr></thead><tbody id="workspace-rows"></tbody></table>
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
  </section>

  <section id="view-reports" class="view">
    <div class="card">
      <h2>
        <span>Project Reports &amp; Historical Comparison</span>
        <span class="pill info" id="reports-count-pill">0 reports</span>
      </h2>
      <div class="filter-bar">
        <button type="button" id="reports-scope-project" class="primary">Selected Project</button>
        <button type="button" id="reports-scope-all">All Reports</button>
        <select id="reanalyze-project-select" aria-label="Project to re-analyze"></select>
        <button type="button" id="launch-reanalyze-btn" class="primary">Launch Re-Analysis</button>
        <span class="pill" id="live-mode-pill">Offline Snapshot</span>
      </div>
      <div id="reanalyze-status" class="reanalyze-status" role="status" aria-live="polite"></div>
      <table>
        <thead>
          <tr><th>Timestamp (UTC)</th><th>Project</th><th>Report</th><th>Grade / Score</th><th>Findings (C/H/M/L)</th><th>Roster</th><th>Source</th></tr>
        </thead>
        <tbody id="reports-list-rows"></tbody>
      </table>
    </div>

    <div class="card" id="report-detail-card">
      <h2>
        <span id="report-detail-title">Select a Report to Inspect &amp; Compare</span>
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
          <label for="compare-baseline-select" style="font-size:11.5px;color:var(--muted);font-weight:600">Compare vs:</label>
          <select id="compare-baseline-select" aria-label="Baseline report for comparison"><option value="">Previous Report (Auto)</option></select>
        </div>
      </h2>
      <div id="report-detail-kpis" class="kpi-grid"></div>
      <div id="report-profile-box" class="compare-box" style="display:none"></div>
      <div id="report-compare-box" class="compare-box" style="display:none"></div>
      <table>
        <thead>
          <tr><th>Severity</th><th>Bucket</th><th>Finding &amp; Location</th><th>Sources</th><th>Status</th></tr>
        </thead>
        <tbody id="report-findings-rows"></tbody>
      </table>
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

    <div class="card" id="forged-experts-card">
      <h2><span>Custom &amp; Forged Experts</span><span class="pill info" id="forged-count-pill">0 forged</span></h2>
      <div class="card-sub">Locally forged &amp; kept single-file .md domain specialists across session, project, and global tiers (zero eager context cost while in standby).</div>
      <table>
        <thead>
          <tr><th>Handle</th><th>Code</th><th>Domain</th><th>Archetype</th><th>Tooling Need</th><th>Scope</th><th>Runs</th><th>Reused</th><th>VVUs / Wins</th><th>Tool Gaps</th></tr>
        </thead>
        <tbody id="forged-experts-rows"></tbody>
      </table>
    </div>

    <div class="grid-2">
      <div class="card" id="forged-demand-card">
        <h2><span>Domain &amp; Tool-Gap Demand</span><span class="pill" id="forged-events-pill">Local ROI</span></h2>
        <div class="card-sub">Top forged domains ranked by local retention (kept + reused) and recurring coarse tool gaps so you see your own workstation ROI first.</div>
        <table>
          <thead>
            <tr><th>Domain</th><th>Archetype</th><th>Tooling</th><th>Runs</th><th>Kept / Reused</th><th>VVUs</th></tr>
          </thead>
          <tbody id="forged-domains-rows"></tbody>
        </table>
        <div style="margin-top:12px">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;color:var(--subtle);margin-bottom:6px">Recurring Tool Gaps</div>
          <div id="forged-tool-gaps-box"></div>
        </div>
      </div>

      <div class="card" id="forged-feedback-card">
        <h2><span>Privacy-First Feedback &amp; Nominations</span><span class="pill" id="sharing-status-pill">Sharing: OFF</span></h2>
        <div class="card-sub" id="sharing-status-desc">Outbound community signal sharing defaults strictly to OFF — zero raw prompts, file paths, repo names, custom agent prose, or secrets ever leave this machine.</div>
        <div class="cmd-list" id="sharing-commands-list"></div>
        <pre class="signal-preview-pre" id="live-signal-preview-box" aria-live="polite"></pre>
        <div style="margin-top:14px">
          <div style="font-size:10.5px;font-weight:800;letter-spacing:0.05em;text-transform:uppercase;color:var(--subtle);margin-bottom:6px">Voluntary Domain Nominations (Reused &ge; 2&times;)</div>
          <div class="cmd-list" id="nomination-commands-list"></div>
        </div>
      </div>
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
      <table><thead><tr><th>Timestamp</th><th>Harness</th><th>Project</th><th>Model</th><th>Turns</th><th>Tokens</th><th>Spend</th><th>Personas</th></tr></thead><tbody id="session-rows"></tbody></table>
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
  var reportsScopeMode = 'all';
  var selectedReportId = '';
  var selectedBaselineId = '';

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
  function clear(node){ while (node && node.firstChild) node.removeChild(node.firstChild); }
  function safeStorageGet(k){ try { return localStorage.getItem(k); } catch (e) { return null; } }
  function safeStorageSet(k, v){ try { localStorage.setItem(k, v); } catch (e) {} }

  // Palette + Dark/Light Mode (synced with thecrewis.here)
  function applyPalette(pal){
    var clean = (pal === 'green' || pal === 'purple') ? pal : 'blue';
    document.documentElement.setAttribute('data-palette', clean);
    safeStorageSet('crew-hq-palette', clean);
    document.querySelectorAll('.palette-btn').forEach(function(b){
      var isAct = b.getAttribute('data-palette-choice') === clean;
      b.classList.toggle('active', isAct);
      b.setAttribute('aria-pressed', isAct ? 'true' : 'false');
    });
    renderCharts();
  }
  function applyTheme(mode){
    var clean = mode === 'light' ? 'light' : 'dark';
    document.documentElement.setAttribute('data-theme', clean);
    safeStorageSet('crew-hq-theme', clean);
    el('theme-toggle').textContent = clean === 'dark' ? 'Dark (Switch Light)' : 'Light (Switch Dark)';
    renderCharts();
  }
  document.querySelectorAll('.palette-btn').forEach(function(b){
    b.addEventListener('click', function(){ applyPalette(b.getAttribute('data-palette-choice')); });
  });
  el('theme-toggle').addEventListener('click', function(){
    var cur = document.documentElement.getAttribute('data-theme') || 'dark';
    applyTheme(cur === 'dark' ? 'light' : 'dark');
  });

  // Restore saved palette/theme (default: Nordic Blue Dark)
  var initPalette = safeStorageGet('crew-hq-palette') || document.documentElement.getAttribute('data-palette') || 'blue';
  var initTheme = safeStorageGet('crew-hq-theme') || document.documentElement.getAttribute('data-theme') || 'dark';

  function populateProjectSelectors(){
    var wsSel = el('ws-filter');
    var prevWs = wsSel.value || activeWorkspace;
    clear(wsSel);
    var allOpt = mk('option', '', 'All Projects');
    allOpt.value = '';
    wsSel.appendChild(allOpt);
    (DATA.workspaces || []).forEach(function(w){
      var label = w.project + ' (' + fmtUsd(w.costUsd) + (w.reportCount > 0 ? ' · ' + w.reportCount + ' rpt' : '') + ')';
      var o = mk('option', '', label);
      o.value = w.project;
      wsSel.appendChild(o);
    });
    wsSel.value = prevWs;

    var reSel = el('reanalyze-project-select');
    var prevRe = reSel.value || activeWorkspace;
    clear(reSel);
    var reCandidates = (DATA.workspaces || []).filter(function(w){ return w.canReanalyze || w.projectId; });
    if (reCandidates.length === 0) reCandidates = DATA.workspaces || [];
    if (reCandidates.length === 0) {
      var noneOpt = mk('option', '', 'No registered projects yet');
      noneOpt.value = '';
      reSel.appendChild(noneOpt);
    } else {
      reCandidates.forEach(function(w){
        var o = mk('option', '', w.project + (w.latestGrade ? ' [Grade ' + w.latestGrade + ']' : ''));
        o.value = w.projectId || w.project;
        o.setAttribute('data-project-name', w.project);
        reSel.appendChild(o);
      });
      if (prevRe) {
        var match = reCandidates.find(function(w){ return w.project === prevRe || w.projectId === prevRe; });
        if (match) reSel.value = match.projectId || match.project;
      }
    }
  }

  el('ws-filter').addEventListener('change', function(){
    activeWorkspace = el('ws-filter').value;
    if (activeWorkspace) {
      reportsScopeMode = 'project';
      var reSel = el('reanalyze-project-select');
      var match = (DATA.workspaces || []).find(function(w){ return w.project === activeWorkspace; });
      if (match && reSel) reSel.value = match.projectId || match.project;
    } else {
      reportsScopeMode = 'all';
    }
    selectedReportId = '';
    selectedBaselineId = '';
    renderAll();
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
  var SAFE_SLUG_ID_RE = /^[a-z][a-z0-9-]{0,46}[a-z0-9]$/;
  var FORBIDDEN_SLUG_MAP = Object.create(null);
  ['__proto__', 'constructor', 'prototype', 'tostring', 'valueof', 'hasownproperty'].forEach(function(k){
    FORBIDDEN_SLUG_MAP[k] = true;
  });
  function asArr(v){ return Array.isArray(v) ? v : []; }
  var agentSel = el('wins-agent-filter');
  function populateAgentWinFilter(){
    var prevVal = agentSel.value || activeAgentFilter;
    clear(agentSel);
    var allOpt = mk('option', '', 'All Crew Agents');
    allOpt.value = '';
    agentSel.appendChild(allOpt);
    var seenIds = Object.create(null);
    asArr(DATA.agents).forEach(function(a){
      if (!a || !a.personaId || FORBIDDEN_SLUG_MAP[String(a.personaId).toLowerCase()]) return;
      seenIds[a.personaId] = true;
      var o = mk('option', '', a.displayName + ' (' + Number(a.totalVvu || 0).toFixed(1) + ' VV)');
      o.value = a.personaId;
      agentSel.appendChild(o);
    });
    var fs = (DATA.forgedSummary && typeof DATA.forgedSummary === 'object') ? DATA.forgedSummary : {};
    asArr(fs.customAgents).forEach(function(ca){
      var cid = ca && ca.id ? String(ca.id) : '';
      if (!cid || FORBIDDEN_SLUG_MAP[cid.toLowerCase()] || seenIds[cid]) return;
      seenIds[cid] = true;
      var o = mk('option', '', (ca.handle || cid) + ' [Forged · ' + Number(ca.totalVvu || 0).toFixed(1) + ' VV]');
      o.value = cid;
      agentSel.appendChild(o);
    });
    if (prevVal && seenIds[prevVal]) agentSel.value = prevVal;
  }
  populateAgentWinFilter();
  agentSel.addEventListener('change', function(){ activeAgentFilter = agentSel.value; renderWins(); });
  el('wins-status-filter').addEventListener('change', renderWins);
  el('wins-search').addEventListener('input', renderWins);

  // Reports scope buttons
  el('reports-scope-project').addEventListener('click', function(){
    reportsScopeMode = 'project';
    selectedReportId = '';
    selectedBaselineId = '';
    renderReports();
  });
  el('reports-scope-all').addEventListener('click', function(){
    reportsScopeMode = 'all';
    selectedReportId = '';
    selectedBaselineId = '';
    renderReports();
  });
  el('compare-baseline-select').addEventListener('change', function(){
    selectedBaselineId = el('compare-baseline-select').value;
    renderSelectedReportDetail();
  });

  function showReanalyzeStatus(text, isError){
    var box = el('reanalyze-status');
    clear(box);
    box.className = 'reanalyze-status show';
    box.style.borderColor = isError ? 'var(--crimson)' : 'var(--accent)';
    box.appendChild(mk('div', '', text));
  }

  // Launch Re-Analysis handler (live loopback server OR copyable offline CLI command)
  el('launch-reanalyze-btn').addEventListener('click', function(){
    var reSel = el('reanalyze-project-select');
    var selectedOpt = reSel.options[reSel.selectedIndex];
    var projectKey = reSel.value;
    var projectName = (selectedOpt && selectedOpt.getAttribute('data-project-name')) || activeWorkspace || projectKey;
    if (!projectKey) {
      showReanalyzeStatus('Select a registered project first to run re-analysis.', true);
      return;
    }

    if (!DATA.liveServer) {
      var box = el('reanalyze-status');
      clear(box);
      box.className = 'reanalyze-status show';
      box.appendChild(mk('div', '', 'Offline snapshot mode — run either command in your terminal to re-analyze "' + projectName + '" and compare results:'));
      var cmdRe = 'crew-flashmob reanalyze --project "' + projectName + '"';
      var cmdServe = 'crew-flashmob dashboard --serve';
      var row = mk('div');
      row.style.display = 'flex'; row.style.flexWrap = 'wrap'; row.style.gap = '8px'; row.style.marginTop = '8px';
      var btn1 = mk('button', 'primary', 'Copy: ' + cmdRe);
      btn1.type = 'button';
      btn1.addEventListener('click', function(){
        if (navigator.clipboard) navigator.clipboard.writeText(cmdRe).catch(function(){});
        btn1.textContent = 'Copied Re-Analysis Command';
      });
      var btn2 = mk('button', '', 'Copy Live Mode: ' + cmdServe);
      btn2.type = 'button';
      btn2.addEventListener('click', function(){
        if (navigator.clipboard) navigator.clipboard.writeText(cmdServe).catch(function(){});
        btn2.textContent = 'Copied Live Server Command';
      });
      row.appendChild(btn1);
      row.appendChild(btn2);
      box.appendChild(row);
      return;
    }

    var btn = el('launch-reanalyze-btn');
    btn.disabled = true;
    showReanalyzeStatus('Running deterministic Crew re-analysis for ' + projectName + '...', false);
    fetch('/api/reanalyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Crew-Token': DATA.csrfToken || '' },
      body: JSON.stringify({ projectId: projectKey, project: projectName })
    })
      .then(function(resp){ return resp.json().then(function(body){ return { ok: resp.ok, body: body }; }); })
      .then(function(res){
        btn.disabled = false;
        if (!res.ok || !res.body || !res.body.ok) {
          showReanalyzeStatus('Re-analysis failed: ' + ((res.body && res.body.error) || 'unknown error'), true);
          return;
        }
        if (res.body.snapshot) {
          DATA.generatedAtUtc = res.body.snapshot.generatedAtUtc || DATA.generatedAtUtc;
          DATA.workspaces = res.body.snapshot.workspaces || DATA.workspaces;
          DATA.projects = res.body.snapshot.projects || DATA.projects;
          DATA.reports = res.body.snapshot.reports || DATA.reports;
          DATA.portfolio = res.body.snapshot.portfolio || DATA.portfolio;
          DATA.wins = res.body.snapshot.wins || DATA.wins;
          DATA.forgedSummary = res.body.snapshot.forgedSummary || DATA.forgedSummary;
          populateAgentWinFilter();
        } else if (res.body.report) {
          DATA.reports = [res.body.report].concat((DATA.reports || []).filter(function(r){ return r.reportId !== res.body.report.reportId; }));
        }
        populateProjectSelectors();
        if (res.body.report) {
          selectedReportId = res.body.report.reportId;
          selectedBaselineId = res.body.previousReportId || '';
        }
        var cmp = res.body.comparison;
        var summary = 'Re-analysis complete for ' + projectName + ': Grade ' + (res.body.report && res.body.report.riskGrade || 'N/A') +
          ' (' + (res.body.report && res.body.report.totalFindings || 0) + ' findings)';
        if (cmp) {
          var deltaTxt = cmp.riskScoreDelta === null || cmp.riskScoreDelta === undefined
            ? 'N/A (UNSCORED)'
            : ((cmp.riskScoreDelta >= 0 ? '+' : '') + cmp.riskScoreDelta);
          summary += ' · vs previous: ' + cmp.gradeBefore + ' -> ' + cmp.gradeAfter +
            ' (resolved ' + cmp.resolvedCount + ', new ' + cmp.newCount + ', risk delta ' + deltaTxt + ')';
        }
        showReanalyzeStatus(summary, false);
        renderAll();
      })
      .catch(function(err){
        btn.disabled = false;
        showReanalyzeStatus('Re-analysis request failed: ' + (err && err.message ? err.message : String(err)), true);
      });
  });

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

  function gradePillClass(grade){
    var g = String(grade || '').toUpperCase();
    if (g === 'A' || g === 'B') return 'pill ok';
    if (g === 'C' || g === 'UNSCORED') return 'pill warn';
    if (g === 'D' || g === 'F') return 'pill crit';
    return 'pill';
  }
  function sevPillClass(sev){
    var s = String(sev || '').toLowerCase();
    if (s === 'critical' || s === 'high') return 'pill crit';
    if (s === 'medium') return 'pill warn';
    return 'pill info';
  }
  function fmtBytesBin(bytes){
    var b = Math.max(0, Math.floor(Number(bytes) || 0));
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KiB';
    return (b / 1048576).toFixed(1) + ' MiB';
  }
  function fmtScaleProfileLine(prof){
    if (!prof || typeof prof !== 'object') return '';
    var tierMap = { micro: 'Micro App', small: 'Small App', medium: 'Medium App', large: 'Large App', monorepo: 'Monorepo' };
    var tier = tierMap[String(prof.scaleTier || 'small').toLowerCase()] || 'Small App';
    var sfNum = Number(prof.scaleFactor || 1);
    var sfRound = Math.round(sfNum * 100) / 100;
    var sfStr = (Math.round(sfRound * 10) === sfRound * 10) ? sfRound.toFixed(1) : sfRound.toFixed(2);
    var parts = [tier];
    if (Number(prof.totalFiles || 0) > 0) {
      parts.push(prof.totalFiles + (prof.totalFiles === 1 ? ' file' : ' files'));
      if (Number(prof.totalBytes || 0) > 0) parts.push(fmtBytesBin(prof.totalBytes));
    }
    parts.push(sfStr + '× scale budget');
    return parts.join(' · ');
  }
  function fmtExposureLabel(exp){
    var map = { public_network: 'Public Network', local_loopback: 'Local Loopback', cli_library: 'CLI / Library', static_client: 'Static Client' };
    return map[String(exp || 'cli_library').toLowerCase()] || 'CLI / Library';
  }
  function fmtSensitivityLabel(ds){
    if (!ds || typeof ds !== 'object') return 'None';
    var map = { regulated: 'Regulated', sensitive: 'Sensitive', internal: 'Internal', none: 'None' };
    var base = map[String(ds.level || 'none').toLowerCase()] || 'None';
    var sigs = Array.isArray(ds.signals) ? ds.signals.slice(0, 4) : [];
    return sigs.length > 0 ? (base + ' (' + sigs.join(', ') + ')') : base;
  }
  function resolveReadinessVal(r){
    if (!r || r.headlineScoreSuppressed === true || r.readinessScore === null || String(r.riskGrade || '').toUpperCase() === 'UNSCORED') {
      return null;
    }
    if (typeof r.readinessScore === 'number' && isFinite(r.readinessScore)) return r.readinessScore;
    if (r.overallRiskScore === null || r.overallRiskScore === undefined) return null;
    return Math.max(0, Math.min(100, Math.round((100 - Number(r.overallRiskScore || 0)) * 100) / 100));
  }
  function findingCtxBadges(f){
    var sc = (f && f.scoringContext && typeof f.scoringContext === 'object') ? f.scoringContext : {};
    var act = String(sc.activation || (f && f.activation) || 'default').toLowerCase();
    var actMult = typeof sc.activationMultiplier === 'number' ? sc.activationMultiplier : (act === 'non_runtime' ? 0.1 : act === 'opt_in' ? 0.25 : act === 'conditional' ? 0.55 : 1);
    var sens = String(sc.sensitivity || (f && f.sensitivity) || 'internal').toLowerCase();
    var sensMult = typeof sc.sensitivityMultiplier === 'number' ? sc.sensitivityMultiplier : (sens === 'regulated' ? 1.45 : sens === 'sensitive' ? 1.25 : sens === 'none' ? 0.65 : 1);
    var verd = String((f && f.verdict) || sc.evidenceTier || '').toLowerCase();
    var evMult = typeof sc.evidenceMultiplier === 'number' ? sc.evidenceMultiplier : (verd === 'disputed' ? 0.45 : 1);
    var tip = 'activation=' + act + ' (' + actMult.toFixed(2) + '×) · sensitivity=' + sens + ' (' + sensMult.toFixed(2) + '×) · evidence=' + (verd || 'standard') + ' (' + evMult.toFixed(2) + '×)';
    if (typeof sc.effectivePenalty === 'number') tip = 'effectivePenalty=' + sc.effectivePenalty.toFixed(2) + ' · ' + tip;
    var out = [];
    if (act === 'opt_in') out.push({ cls: 'pill info', text: 'Opt-In · ' + actMult.toFixed(2) + '×', tip: tip });
    else if (act === 'conditional') out.push({ cls: 'pill warn', text: 'Conditional · ' + actMult.toFixed(2) + '×', tip: tip });
    else if (act === 'non_runtime') out.push({ cls: 'pill', text: 'Non-Runtime · ' + actMult.toFixed(2) + '×', tip: tip });
    if (verd === 'disputed') out.push({ cls: 'pill warn', text: 'Disputed · ' + evMult.toFixed(2) + '×', tip: tip });
    if (sens === 'regulated' || sens === 'sensitive') out.push({ cls: 'pill crit', text: 'Sensitive Data · ' + sensMult.toFixed(2) + '×', tip: tip });
    return out;
  }

  function renderOverview(){
    var p = computeActivePortfolio();
    el('hdr-sub').textContent = 'Updated ' + (DATA.generatedAtUtc || '').replace('T', ' ').slice(0, 19) + ' UTC · Backend: ' + (DATA.cacheBackend || 'local') + ' · Scope: ' + (activeWorkspace || 'All Projects');
    el('live-mode-pill').textContent = DATA.liveServer ? 'Live Re-Analysis Enabled' : 'Offline Snapshot';
    el('live-mode-pill').className = DATA.liveServer ? 'pill ok' : 'pill';

    var kpis = el('overview-kpis');
    clear(kpis);
    addKpi(kpis, 'API Spend', 'ECONOMICS', fmtUsd(p.costUsd), 'Cache saved: ' + fmtUsd(p.cacheSavingsUsd), 'var(--emerald)');
    addKpi(kpis, 'Total Tokens', 'CACHE', fmtTok(p.totalTokens), 'Cache hit: ' + Number(p.cacheHitPct || 0).toFixed(1) + '%', 'var(--accent)');
    addKpi(kpis, 'Compute Velocity', 'TIME', fmtDur(p.agentComputeMs), (p.sessions || 0) + ' sess · ' + (p.turns || 0) + ' turns · wall ' + fmtDur(p.wallClockMs), 'var(--amber)');
    addKpi(kpis, 'Verified Value (VVU)', 'PROVABLE', Number(p.totalVerifiedVvu || 0).toFixed(2) + ' VV', (p.verifiedWins || 0) + ' verified wins · ' + (DATA.reports || []).length + ' archived report(s)', 'var(--emerald)');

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
    el('ws-count-pill').textContent = wsList.length + ' project(s)';
    wsList.slice(0, 30).forEach(function(w){
      var tr = mk('tr');
      if (activeWorkspace === w.project) tr.className = 'selected-row';
      tr.style.cursor = 'pointer';
      tr.addEventListener('click', function(){
        el('ws-filter').value = w.project;
        activeWorkspace = w.project;
        reportsScopeMode = 'project';
        var reSel = el('reanalyze-project-select');
        if (reSel) reSel.value = w.projectId || w.project;
        renderAll();
      });
      var nameTd = mk('td');
      nameTd.appendChild(mk('strong', '', w.project));
      if (w.vibesPresent) {
        nameTd.appendChild(document.createTextNode(' '));
        nameTd.appendChild(mk('span', 'pill info', 'VIBES'));
      }
      tr.appendChild(nameTd);
      var rosterTd = mk('td');
      var codes = Array.isArray(w.engagedCodes) ? w.engagedCodes : [];
      rosterTd.appendChild(mk('span', codes.length > 0 ? 'pill info' : 'pill', codes.length > 0 ? codes.slice(0, 6).join(' ') + (codes.length > 6 ? ' +' + (codes.length - 6) : '') : '—'));
      tr.appendChild(rosterTd);
      tr.appendChild(mk('td', '', w.sessions + ' / ' + w.turns));
      tr.appendChild(mk('td', '', fmtDur(w.agentComputeMs)));
      tr.appendChild(mk('td', '', Number(w.cacheHitPct || 0).toFixed(1) + '%'));
      tr.appendChild(mk('td', '', fmtUsd(w.costUsd)));
      tr.appendChild(mk('td', '', Number(w.verifiedVvu || 0).toFixed(2) + ' VV (' + (w.verifiedWins || 0) + ')'));
      var rptTd = mk('td');
      var rptBtn = mk('button', '', (w.reportCount || 0) + ' rpt' + (w.latestGrade ? ' · ' + w.latestGrade : ''));
      rptBtn.type = 'button';
      rptBtn.style.padding = '4px 9px'; rptBtn.style.minHeight = '28px'; rptBtn.style.fontSize = '11px';
      rptBtn.addEventListener('click', function(ev){
        ev.stopPropagation();
        el('ws-filter').value = w.project;
        activeWorkspace = w.project;
        reportsScopeMode = 'project';
        var reSel = el('reanalyze-project-select');
        if (reSel) reSel.value = w.projectId || w.project;
        selectedReportId = w.latestReportId || '';
        activateTab('reports');
        renderAll();
      });
      rptTd.appendChild(rptBtn);
      tr.appendChild(rptTd);
      wBody.appendChild(tr);
    });
    if (!wBody.firstChild) { var tr3 = mk('tr'); var td3 = mk('td', '', 'No project records yet.'); td3.colSpan = 8; tr3.appendChild(td3); wBody.appendChild(tr3); }
  }

  function compareClientReports(cur, prev){
    if (!cur || !prev || cur.reportId === prev.reportId) return null;
    var curMap = Object.create(null);
    asArr(cur.findings).forEach(function(f){ curMap[f.key || (f.bucket + '|' + f.location + '|' + f.title)] = f; });
    var prevMap = Object.create(null);
    asArr(prev.findings).forEach(function(f){ prevMap[f.key || (f.bucket + '|' + f.location + '|' + f.title)] = f; });
    var resolved = [], added = [], persisting = [];
    Object.keys(prevMap).forEach(function(k){
      if (!curMap[k]) resolved.push(prevMap[k]);
      else persisting.push(curMap[k]);
    });
    Object.keys(curMap).forEach(function(k){
      if (!prevMap[k]) added.push(curMap[k]);
    });
    var prevUnscored = prev.headlineScoreSuppressed === true || prev.readinessScore === null || prev.overallRiskScore === null || String(prev.riskGrade || '').toUpperCase() === 'UNSCORED';
    var curUnscored = cur.headlineScoreSuppressed === true || cur.readinessScore === null || cur.overallRiskScore === null || String(cur.riskGrade || '').toUpperCase() === 'UNSCORED';
    var prevRisk = prevUnscored ? null : Number(prev.overallRiskScore || 0);
    var curRisk = curUnscored ? null : Number(cur.overallRiskScore || 0);
    return {
      gradeBefore: prev.riskGrade || 'N/A',
      gradeAfter: cur.riskGrade || 'N/A',
      riskScoreBefore: prevRisk,
      riskScoreAfter: curRisk,
      riskScoreDelta: (prevRisk !== null && curRisk !== null) ? Math.round((curRisk - prevRisk) * 100) / 100 : null,
      resolved: resolved,
      added: added,
      persisting: persisting,
      prevCreatedAtUtc: prev.createdAtUtc
    };
  }

  function visibleReportsList(){
    var all = DATA.reports || [];
    if (reportsScopeMode === 'project' && activeWorkspace) {
      return all.filter(function(r){ return r.project === activeWorkspace; });
    }
    return all;
  }

  function renderReports(){
    var scopeProjBtn = el('reports-scope-project');
    var scopeAllBtn = el('reports-scope-all');
    scopeProjBtn.className = (reportsScopeMode === 'project' && activeWorkspace) ? 'primary' : '';
    scopeAllBtn.className = (reportsScopeMode === 'all' || !activeWorkspace) ? 'primary' : '';
    scopeProjBtn.textContent = activeWorkspace ? ('Project: ' + activeWorkspace) : 'Selected Project';

    var list = visibleReportsList();
    el('reports-count-pill').textContent = list.length + ' report(s)';
    var tbody = el('reports-list-rows');
    clear(tbody);

    if (list.length > 0 && !list.some(function(r){ return r.reportId === selectedReportId; })) {
      selectedReportId = list[0].reportId;
    }

    list.forEach(function(r){
      var tr = mk('tr', r.reportId === selectedReportId ? 'selected-row' : '');
      tr.style.cursor = 'pointer';
      tr.addEventListener('click', function(){
        selectedReportId = r.reportId;
        selectedBaselineId = '';
        renderReports();
      });
      tr.appendChild(mk('td', '', String(r.createdAtUtc || '').replace('T', ' ').slice(0, 19)));
      tr.appendChild(mk('td', '', r.project));
      var tTd = mk('td');
      tTd.appendChild(mk('strong', '', r.title || r.reportId));
      var profLineShort = fmtScaleProfileLine(r.applicationProfile);
      tTd.appendChild(mk('div', 'proof-box', r.reportId + (profLineShort ? ' · ' + profLineShort : '')));
      tr.appendChild(tTd);
      var gTd = mk('td');
      var rScore = resolveReadinessVal(r);
      var gradeBadgeText = rScore === null
        ? 'UNSCORED'
        : ('Grade ' + (r.riskGrade || 'N/A') + ' · ' + rScore + '/100');
      gTd.appendChild(mk('span', gradePillClass(rScore === null ? 'UNSCORED' : r.riskGrade), gradeBadgeText));
      if (rScore !== null && r.gradeCeiling && r.gradeCeiling.applied) {
        gTd.appendChild(document.createTextNode(' '));
        var ceilTag = mk('span', 'pill crit', 'Ceiling ≤' + (r.gradeCeiling.maxScore !== null && r.gradeCeiling.maxScore !== undefined ? r.gradeCeiling.maxScore : rScore));
        if (r.gradeCeiling.reason) ceilTag.title = r.gradeCeiling.reason;
        gTd.appendChild(ceilTag);
      }
      tr.appendChild(gTd);
      var sc = r.severityCounts || {};
      tr.appendChild(mk('td', '', (r.totalFindings || 0) + ' (' + (sc.critical || 0) + 'C/' + (sc.high || 0) + 'H/' + (sc.medium || 0) + 'M/' + (sc.low || 0) + 'L)'));
      var rCodes = Array.isArray(r.engagedCodes) ? r.engagedCodes : [];
      tr.appendChild(mk('td', '', rCodes.length > 0 ? '[' + rCodes.slice(0, 6).join(' ') + ']' : '—'));
      tr.appendChild(mk('td', '', r.source || 'audit'));
      tbody.appendChild(tr);
    });

    if (!tbody.firstChild) {
      var tr = mk('tr');
      var td = mk('td', '', 'No archived reports for this scope yet. Click "Launch Re-Analysis" or run crew-flashmob report / crew-flashmob reanalyze.');
      td.colSpan = 7;
      tr.appendChild(td);
      tbody.appendChild(tr);
    }

    renderSelectedReportDetail();
  }

  function renderClientRiskSurfaceDeltaSvg(diff){
    var isLight = (document.documentElement.getAttribute('data-theme') || 'dark') === 'light';
    var pal = isLight
      ? {
          bg: '#FAF6EE', card: '#FFFFFF', surface: '#F2ECE1', border: '#DED4C4', ink: '#181512',
          muted: '#5C534A', subtle: '#8A7E71', track: '#E6DDD0',
          red: '#B91C1C', redBg: '#FEE2E2', green: '#1F7A53', greenBg: '#DCFCE7',
          redRamp: ['#FEF0EC', '#FBCFC2', '#F39478', '#DC4D32', '#991B1B'],
          greenRamp: ['#E6F7F0', '#B3E8D4', '#65CEAA', '#209E77', '#0F6B54'],
          redStroke: '#7F1D1D', greenStroke: '#0A5240', zeroStroke: '#9E9386'
        }
      : {
          bg: '#14110F', card: '#1D1815', surface: '#26201C', border: '#3D342D', ink: '#F5EFE6',
          muted: '#C2B8AC', subtle: '#93877A', track: '#332B25',
          red: '#FCA5A5', redBg: '#3B1414', green: '#34D399', greenBg: '#123629',
          redRamp: ['#2B1615', '#4B201A', '#7C291D', '#BD3523', '#F87171'],
          greenRamp: ['#112821', '#144235', '#13664F', '#10946E', '#34D399'],
          redStroke: '#FDE68A', greenStroke: '#6EE7B7', zeroStroke: '#6B6056'
        };
    var cats = [
      { id: 'breach', label: 'Breach' },
      { id: 'compliance', label: 'Compliance' },
      { id: 'outage', label: 'Outage' },
      { id: 'churn', label: 'UX / Churn' },
      { id: 'revenue', label: 'Revenue' }
    ];
    var catIdx = { breach: 0, compliance: 1, outage: 2, churn: 3, revenue: 4 };
    var bucketToRisk = { security: 'breach', scalability: 'outage', usability: 'churn', product: 'revenue' };
    var sevY = { low: 0.25, medium: 1.15, high: 2.05, critical: 2.85 };
    var sevMass = { low: 0.65, medium: 2.4, high: 6.4, critical: 12.8 };
    var slotCounts = Object.create(null);
    var domains = cats.map(function(c){ return { id: c.id, label: c.label, red: 0, add: 0 }; });
    var points = [];
    var redVol = 0, addVol = 0, baseVol = 0, curVol = 0;

    function resolveRisk(f){
      var r = String((f && (f.orgRisk || f.risk)) || '').toLowerCase();
      if (catIdx[r] !== undefined) return r;
      var b = String((f && f.bucket) || '').toLowerCase();
      return bucketToRisk[b] || 'revenue';
    }
    function resolveMass(f){
      var m = Number(f && f.effectiveRiskMass);
      if (isFinite(m) && m > 0) return m;
      var s = String((f && f.severity) || 'medium').toLowerCase();
      return (sevMass[s] || 2.4) * (f && f.corroborated ? 1.25 : 1);
    }
    function place(f, status, idx){
      var r = resolveRisk(f);
      var bx = catIdx[r];
      var s = String((f && f.severity) || 'medium').toLowerCase();
      var by = sevY[s] !== undefined ? sevY[s] : 1.15;
      var sk = bx + '|' + Math.round(by * 3);
      var k = slotCounts[sk] || 0;
      slotCounts[sk] = k + 1;
      var jx = k === 0 ? 0 : (k % 2 === 1 ? 1 : -1) * Math.min(0.28, Math.ceil(k / 2) * 0.14);
      var m = resolveMass(f);
      var dm = status === 'resolved' ? -m : (status === 'added' ? m : 0);
      if (status === 'resolved') { redVol += m; baseVol += m; domains[bx].red += m; }
      else if (status === 'added') { addVol += m; curVol += m; domains[bx].add += m; }
      else { baseVol += m; curVol += m; }
      points.push({ x: Math.max(-0.32, Math.min(4.32, bx + jx)), y: by, dm: dm, m: m, status: status, tag: status === 'resolved' ? ('-' + (idx + 1)) : (status === 'added' ? ('+' + (idx + 1)) : '·') });
    }
    (diff.resolved || []).forEach(function(f, i){ place(f, 'resolved', i); });
    (diff.added || []).forEach(function(f, i){ place(f, 'added', i); });
    (diff.persisting || []).forEach(function(f, i){ place(f, 'persisting', i); });

    var W = 920, H = 410;
    var plotX = 76, plotY = 66, plotW = 530, plotH = 270;
    var cols = 41, rows = 25, xMin = -0.45, xMax = 4.45, yMin = -0.35, yMax = 3.35;
    var twoSx2 = 2 * 0.54 * 0.54, twoSy2 = 2 * 0.48 * 0.48;
    var grid = [], posG = [], negG = [], maxPos = 0, maxNeg = 0;
    for (var r = 0; r < rows; r++){
      var gy = yMin + (r / (rows - 1)) * (yMax - yMin);
      var rowS = [], rowP = [], rowN = [];
      for (var c = 0; c < cols; c++){
        var gx = xMin + (c / (cols - 1)) * (xMax - xMin);
        var dz = 0;
        for (var i = 0; i < points.length; i++){
          var p = points[i];
          if (!p.dm) continue;
          var dx = gx - p.x, dy = gy - p.y;
          dz += p.dm * Math.exp(-(dx * dx) / twoSx2 - (dy * dy) / twoSy2);
        }
        rowS.push(dz);
        var pv = dz > 0 ? dz : 0, nv = dz < 0 ? -dz : 0;
        rowP.push(pv); rowN.push(nv);
        if (pv > maxPos) maxPos = pv;
        if (nv > maxNeg) maxNeg = nv;
      }
      grid.push(rowS); posG.push(rowP); negG.push(rowN);
    }
    var maxAbs = Math.max(maxPos, maxNeg);
    function wX(wx){ return plotX + ((wx - xMin) / (xMax - xMin)) * plotW; }
    function wY(wy){ return plotY + plotH - ((wy - yMin) / (yMax - yMin)) * plotH; }
    function gX(col){ return plotX + (col / (cols - 1)) * plotW; }
    function gY(row){ return plotY + plotH - (row / (rows - 1)) * plotH; }
    function rampPick(norm, ramp){
      if (norm <= 0.03) return null;
      var p = Math.pow(Math.min(1, norm), 0.68);
      if (p <= 0.22) return ramp[0];
      if (p <= 0.42) return ramp[1];
      if (p <= 0.62) return ramp[2];
      if (p <= 0.80) return ramp[3];
      return ramp[4];
    }
    function msPath(g, level){
      var tbl = [[],[[3,0]],[[0,1]],[[3,1]],[[1,2]],[[3,2],[0,1]],[[0,2]],[[3,2]],[[2,3]],[[0,2]],[[2,3],[0,1]],[[1,2]],[[3,1]],[[0,1]],[[3,0]],[]];
      function interp(a, b){ var d = b - a; return Math.abs(d) < 1e-9 ? 0.5 : Math.max(0, Math.min(1, (level - a) / d)); }
      var segs = [];
      for (var rr = 0; rr < rows - 1; rr++){
        for (var cc = 0; cc < cols - 1; cc++){
          var bl = g[rr][cc], br = g[rr][cc + 1], tr = g[rr + 1][cc + 1], tl = g[rr + 1][cc];
          var mask = (bl >= level ? 1 : 0) | (br >= level ? 2 : 0) | (tr >= level ? 4 : 0) | (tl >= level ? 8 : 0);
          var pairs = tbl[mask];
          for (var k = 0; k < pairs.length; k++){
            var pts = pairs[k].map(function(e){
              if (e === 0) return [gX(cc + interp(bl, br)), gY(rr)];
              if (e === 1) return [gX(cc + 1), gY(rr + interp(br, tr))];
              if (e === 2) return [gX(cc + interp(tl, tr)), gY(rr + 1)];
              return [gX(cc), gY(rr + interp(bl, tl))];
            });
            segs.push('M' + pts[0][0].toFixed(1) + ' ' + pts[0][1].toFixed(1) + 'L' + pts[1][0].toFixed(1) + ' ' + pts[1][1].toFixed(1));
          }
        }
      }
      return segs.join('');
    }

    var svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, role: 'img', 'aria-label': 'Interactive Risk Surface Delta Map', style: 'display:block;width:100%;height:auto;margin-top:10px' });
    svg.appendChild(svgEl('rect', { width: W, height: H, rx: 14, fill: pal.bg, stroke: pal.border, 'stroke-width': 1.2 }));
    svg.appendChild(svgEl('text', { x: 22, y: 28, fill: pal.ink, 'font-size': 14.5, 'font-weight': 800 }, 'Risk Surface Delta — Reduced vs. New Exposure ΔZ(x, y)'));
    svg.appendChild(svgEl('text', { x: 22, y: 46, fill: pal.muted, 'font-size': 10.5 }, 'Emerald basins show resolved risk surface; crimson ridges highlight newly introduced risk.'));
    var netV = addVol - redVol;
    var netPct = baseVol > 0 ? (netV / baseVol) * 100 : (addVol > 0 ? 100 : 0);
    var heroFg = netV < 0 ? pal.green : (netV > 0 ? pal.red : pal.muted);
    var heroBg = netV < 0 ? pal.greenBg : (netV > 0 ? pal.redBg : pal.surface);
    svg.appendChild(svgEl('rect', { x: 696, y: 14, width: 202, height: 36, rx: 10, fill: heroBg, stroke: heroFg, 'stroke-width': 1.1 }));
    svg.appendChild(svgEl('text', { x: 797, y: 31, 'text-anchor': 'middle', fill: heroFg, 'font-size': 11, 'font-weight': 800 }, (netV < 0 ? '▼ ' : (netV > 0 ? '▲ ' : '◆ ')) + (netPct > 0 ? '+' : '') + netPct.toFixed(1) + '% NET RISK SURFACE'));
    svg.appendChild(svgEl('text', { x: 797, y: 44, 'text-anchor': 'middle', fill: heroFg, 'font-size': 9, 'font-weight': 700 }, 'ΔV=' + (netV > 0 ? '+' : '') + netV.toFixed(1) + ' · V: ' + baseVol.toFixed(1) + ' → ' + curVol.toFixed(1)));

    svg.appendChild(svgEl('rect', { x: plotX, y: plotY, width: plotW, height: plotH, rx: 10, fill: pal.card, stroke: pal.border, 'stroke-width': 1.1 }));
    var cellW = plotW / (cols - 1), cellH = plotH / (rows - 1);
    if (maxAbs > 0) {
      for (var rr = 0; rr < rows - 1; rr++){
        var ry = gY(rr + 1);
        for (var cc = 0; cc < cols - 1; cc++){
          var avg = (grid[rr][cc] + grid[rr][cc + 1] + grid[rr + 1][cc] + grid[rr + 1][cc + 1]) / 4;
          var fill = avg < 0 ? rampPick(-avg / maxAbs, pal.greenRamp) : rampPick(avg / maxAbs, pal.redRamp);
          if (fill) svg.appendChild(svgEl('rect', { x: gX(cc).toFixed(1), y: ry.toFixed(1), width: (cellW + 0.6).toFixed(1), height: (cellH + 0.6).toFixed(1), fill: fill, 'fill-opacity': 0.86 }));
        }
      }
      [0.24, 0.48, 0.72, 0.90].forEach(function(fr, idx){
        if (maxNeg >= fr * maxAbs) {
          var dn = msPath(negG, fr * maxAbs);
          if (dn) svg.appendChild(svgEl('path', { d: dn, fill: 'none', stroke: pal.greenStroke, 'stroke-width': idx >= 2 ? 1.4 : 0.95, 'stroke-opacity': idx >= 2 ? 0.85 : 0.5, 'stroke-dasharray': idx < 2 ? '4 2' : '' }));
        }
        if (maxPos >= fr * maxAbs) {
          var dp = msPath(posG, fr * maxAbs);
          if (dp) svg.appendChild(svgEl('path', { d: dp, fill: 'none', stroke: pal.redStroke, 'stroke-width': idx >= 2 ? 1.6 : 1.0, 'stroke-opacity': idx >= 2 ? 0.88 : 0.55 }));
        }
      });
      if (maxNeg > 0 && maxPos > 0) {
        var dz0 = msPath(grid, 0);
        if (dz0) svg.appendChild(svgEl('path', { d: dz0, fill: 'none', stroke: pal.zeroStroke, 'stroke-width': 0.9, 'stroke-dasharray': '2 3' }));
      }
    }
    cats.forEach(function(cat, idx){
      var sx = wX(idx);
      svg.appendChild(svgEl('line', { x1: sx, y1: plotY, x2: sx, y2: plotY + plotH, stroke: pal.border, 'stroke-width': 0.9, 'stroke-dasharray': '3 3' }));
      svg.appendChild(svgEl('text', { x: sx, y: plotY + plotH + 16, 'text-anchor': 'middle', fill: pal.muted, 'font-size': 9.5, 'font-weight': 700 }, cat.label.toUpperCase()));
    });
    ['LOW', 'MED', 'HIGH', 'CRIT'].forEach(function(lbl, idx){
      var sy = wY(idx);
      svg.appendChild(svgEl('line', { x1: plotX, y1: sy, x2: plotX + plotW, y2: sy, stroke: pal.border, 'stroke-width': 0.8, 'stroke-dasharray': '2 3' }));
      svg.appendChild(svgEl('text', { x: plotX - 8, y: sy + 3.5, 'text-anchor': 'end', fill: pal.muted, 'font-size': 9, 'font-weight': 700 }, lbl));
    });
    points.filter(function(p){ return p.status === 'persisting'; }).slice(0, 14).forEach(function(p){
      svg.appendChild(svgEl('circle', { cx: wX(p.x).toFixed(1), cy: wY(p.y).toFixed(1), r: 6.5, fill: pal.card, 'fill-opacity': 0.72, stroke: pal.subtle, 'stroke-width': 1.2, 'stroke-dasharray': '3 2' }));
    });
    var pinInk = isLight ? '#FFFFFF' : '#14110F';
    points.filter(function(p){ return p.status === 'resolved'; }).slice(0, 14).forEach(function(p){
      var px = wX(p.x), py = wY(p.y);
      svg.appendChild(svgEl('circle', { cx: px.toFixed(1), cy: py.toFixed(1), r: 9.5, fill: pal.green, stroke: pal.card, 'stroke-width': 1.4 }));
      svg.appendChild(svgEl('text', { x: px.toFixed(1), y: (py + 2.8).toFixed(1), 'text-anchor': 'middle', fill: pinInk, 'font-size': 8, 'font-weight': 800 }, p.tag));
    });
    points.filter(function(p){ return p.status === 'added'; }).slice(0, 14).forEach(function(p){
      var px = wX(p.x), py = wY(p.y), r = 10.5;
      var pts = px.toFixed(1) + ',' + (py - r).toFixed(1) + ' ' + (px + r).toFixed(1) + ',' + py.toFixed(1) + ' ' + px.toFixed(1) + ',' + (py + r).toFixed(1) + ' ' + (px - r).toFixed(1) + ',' + py.toFixed(1);
      svg.appendChild(svgEl('polygon', { points: pts, fill: pal.red, stroke: pal.card, 'stroke-width': 1.4 }));
      svg.appendChild(svgEl('text', { x: px.toFixed(1), y: (py + 2.8).toFixed(1), 'text-anchor': 'middle', fill: pinInk, 'font-size': 8, 'font-weight': 800 }, p.tag));
    });

    // Right-hand Domain Shift Butterfly panel
    var cx = 626, cw = 272;
    svg.appendChild(svgEl('rect', { x: cx, y: plotY, width: cw, height: 296, rx: 12, fill: pal.card, stroke: pal.border, 'stroke-width': 1.1 }));
    svg.appendChild(svgEl('text', { x: cx + 14, y: plotY + 20, fill: pal.subtle, 'font-size': 9.5, 'font-weight': 700 }, 'SURFACE DELTA BY DOMAIN'));
    svg.appendChild(svgEl('rect', { x: cx + 14, y: plotY + 30, width: 118, height: 42, rx: 8, fill: pal.greenBg, stroke: pal.green, 'stroke-width': 0.8 }));
    svg.appendChild(svgEl('text', { x: cx + 73, y: plotY + 50, 'text-anchor': 'middle', fill: pal.green, 'font-size': 14, 'font-weight': 800 }, '-' + redVol.toFixed(1) + ' V'));
    svg.appendChild(svgEl('text', { x: cx + 73, y: plotY + 64, 'text-anchor': 'middle', fill: pal.green, 'font-size': 8, 'font-weight': 700 }, 'REDUCED (' + (diff.resolved || []).length + ')'));
    svg.appendChild(svgEl('rect', { x: cx + 140, y: plotY + 30, width: 118, height: 42, rx: 8, fill: addVol > 0 ? pal.redBg : pal.surface, stroke: addVol > 0 ? pal.red : pal.border, 'stroke-width': 0.8 }));
    svg.appendChild(svgEl('text', { x: cx + 199, y: plotY + 50, 'text-anchor': 'middle', fill: addVol > 0 ? pal.red : pal.muted, 'font-size': 14, 'font-weight': 800 }, '+' + addVol.toFixed(1) + ' V'));
    svg.appendChild(svgEl('text', { x: cx + 199, y: plotY + 64, 'text-anchor': 'middle', fill: addVol > 0 ? pal.red : pal.muted, 'font-size': 8, 'font-weight': 700 }, 'NEW RISK (' + (diff.added || []).length + ')'));
    var maxDom = Math.max(1, Math.max.apply(null, domains.map(function(d){ return Math.max(d.red, d.add); })));
    var midX = cx + 150, halfW = 52;
    domains.forEach(function(d, idx){
      var dy = plotY + 104 + idx * 32;
      var rw = d.red > 0 ? Math.max(4, Math.round((d.red / maxDom) * halfW)) : 0;
      var nw = d.add > 0 ? Math.max(4, Math.round((d.add / maxDom) * halfW)) : 0;
      var nd = d.add - d.red;
      svg.appendChild(svgEl('text', { x: cx + 14, y: dy + 4, fill: pal.ink, 'font-size': 10, 'font-weight': 700 }, d.label));
      svg.appendChild(svgEl('rect', { x: midX - halfW, y: dy - 5, width: halfW * 2, height: 10, rx: 5, fill: pal.track }));
      if (rw > 0) svg.appendChild(svgEl('rect', { x: midX - rw, y: dy - 5, width: rw, height: 10, rx: 3, fill: pal.green }));
      if (nw > 0) svg.appendChild(svgEl('rect', { x: midX, y: dy - 5, width: nw, height: 10, rx: 3, fill: pal.red }));
      svg.appendChild(svgEl('line', { x1: midX, y1: dy - 7, x2: midX, y2: dy + 7, stroke: pal.muted, 'stroke-width': 1 }));
      svg.appendChild(svgEl('text', { x: cx + cw - 14, y: dy + 4, 'text-anchor': 'end', fill: nd < 0 ? pal.green : (nd > 0 ? pal.red : pal.muted), 'font-size': 9.5, 'font-weight': 700 }, (nd > 0 ? '+' : '') + nd.toFixed(1)));
    });
    svg.appendChild(svgEl('text', { x: 24, y: 386, fill: pal.green, 'font-size': 9.5, 'font-weight': 700 }, '● Resolved (Reduced Basin)'));
    svg.appendChild(svgEl('text', { x: 185, y: 386, fill: pal.red, 'font-size': 9.5, 'font-weight': 700 }, '◆ New Risk Peak'));
    svg.appendChild(svgEl('text', { x: 300, y: 386, fill: pal.muted, 'font-size': 9.5, 'font-weight': 700 }, '◌ Persisting (' + (diff.persisting || []).length + ')'));
    return svg;
  }

  function renderSelectedReportDetail(){
    var allReports = DATA.reports || [];
    var cur = allReports.find(function(r){ return r.reportId === selectedReportId; }) || visibleReportsList()[0] || null;
    var kpis = el('report-detail-kpis');
    var profBox = el('report-profile-box');
    var cmpBox = el('report-compare-box');
    var fBody = el('report-findings-rows');
    var baseSel = el('compare-baseline-select');
    clear(kpis); clear(profBox); clear(cmpBox); clear(fBody); clear(baseSel);

    if (!cur) {
      el('report-detail-title').textContent = 'Select a Report to Inspect & Compare';
      profBox.style.display = 'none';
      cmpBox.style.display = 'none';
      var opt0 = mk('option', '', 'No baseline available'); opt0.value = ''; baseSel.appendChild(opt0);
      var tr0 = mk('tr'); var td0 = mk('td', '', 'No report selected.'); td0.colSpan = 5; tr0.appendChild(td0); fBody.appendChild(tr0);
      return;
    }

    el('report-detail-title').textContent = cur.title + ' — ' + cur.project;
    var sc = cur.severityCounts || {};
    var curReadiness = resolveReadinessVal(cur);
    if (curReadiness === null) {
      addKpi(kpis, 'Contextual Readiness', cur.scoringModel || 'POSTURE', 'UNSCORED', 'Score withheld pending complete execution & coverage evidence', 'var(--amber, var(--accent))');
    } else {
      addKpi(kpis, 'Contextual Readiness', cur.scoringModel || 'POSTURE', 'Grade ' + (cur.riskGrade || 'N/A') + ' · ' + curReadiness + '/100', 'Overall Risk Score: ' + Number(cur.overallRiskScore || 0).toFixed(1) + ' / 100', 'var(--accent)');
    }
    addKpi(kpis, 'Total Findings', 'SEVERITY', String(cur.totalFindings || 0), (sc.critical || 0) + ' crit · ' + (sc.high || 0) + ' high · ' + (sc.medium || 0) + ' med · ' + (sc.low || 0) + ' low', (sc.critical || 0) > 0 ? 'var(--crimson)' : 'var(--emerald)');
    addKpi(kpis, 'Corroborated', 'MULTI-AGENT', String(cur.corroboratedCount || 0), 'Boards scanned: ' + (cur.boardCount || 0), 'var(--emerald)');
    var rCodes = Array.isArray(cur.engagedCodes) ? cur.engagedCodes : [];
    addKpi(kpis, 'Engaged Roster', 'SHORTHAND', rCodes.length > 0 ? rCodes.slice(0, 6).join(' ') : '—', 'Snapshot: ' + String(cur.createdAtUtc || '').replace('T', ' ').slice(0, 19) + ' UTC', 'var(--blue)');

    if (cur.applicationProfile || (cur.gradeCeiling && cur.gradeCeiling.applied)) {
      profBox.style.display = 'block';
      var pBanner = mk('div', 'compare-banner');
      pBanner.appendChild(mk('strong', '', 'Application Scale & Sensitivity Profile (' + (cur.scoringModel || 'contextual-risk-v2') + ')'));
      var pPills = mk('div');
      pPills.style.display = 'flex'; pPills.style.gap = '6px'; pPills.style.flexWrap = 'wrap';
      if (cur.applicationProfile) {
        pPills.appendChild(mk('span', 'pill info', 'Scale: ' + fmtScaleProfileLine(cur.applicationProfile)));
        var dsObj = cur.applicationProfile.dataSensitivity || {};
        var dsLvl = String(dsObj.level || 'none').toLowerCase();
        var dsCls = (dsLvl === 'regulated' || dsLvl === 'sensitive') ? 'pill crit' : (dsLvl === 'internal' ? 'pill warn' : 'pill ok');
        pPills.appendChild(mk('span', dsCls, 'Sensitivity: ' + fmtSensitivityLabel(dsObj)));
        pPills.appendChild(mk('span', 'pill', 'Exposure: ' + fmtExposureLabel(cur.applicationProfile.deploymentExposure)));
      }
      pBanner.appendChild(pPills);
      profBox.appendChild(pBanner);
      if (cur.gradeCeiling && cur.gradeCeiling.applied && cur.gradeCeiling.reason) {
        var cAlert = mk('div', 'proof-box');
        cAlert.style.color = 'var(--crimson)';
        cAlert.style.fontWeight = '700';
        cAlert.textContent = 'Real-Risk Grade Ceiling: ' + cur.gradeCeiling.reason;
        profBox.appendChild(cAlert);
      }
    } else {
      profBox.style.display = 'none';
    }

    // Populate baseline report selector (same project reports older than cur first, then any other)
    var sameProjOthers = allReports.filter(function(r){ return r.project === cur.project && r.reportId !== cur.reportId; });
    var autoOpt = mk('option', '', sameProjOthers.length > 0 ? ('Previous (' + String(sameProjOthers[0].createdAtUtc || '').slice(0, 16).replace('T', ' ') + ')') : 'No prior report for project');
    autoOpt.value = '';
    baseSel.appendChild(autoOpt);
    sameProjOthers.forEach(function(r){
      var o = mk('option', '', r.project + ' · ' + String(r.createdAtUtc || '').slice(0, 19).replace('T', ' ') + ' [Grade ' + r.riskGrade + ']');
      o.value = r.reportId;
      baseSel.appendChild(o);
    });
    baseSel.value = selectedBaselineId;

    var baseline = selectedBaselineId
      ? allReports.find(function(r){ return r.reportId === selectedBaselineId; })
      : (sameProjOthers[0] || null);
    var diff = compareClientReports(cur, baseline);
    if (diff) {
      cmpBox.style.display = 'block';
      var banner = mk('div', 'compare-banner');
      var leftTitle = mk('div');
      leftTitle.appendChild(mk('strong', '', 'Comparison vs Previous Report (' + String(diff.prevCreatedAtUtc || '').replace('T', ' ').slice(0, 19) + ' UTC)'));
      banner.appendChild(leftTitle);
      var pills = mk('div');
      pills.style.display = 'flex'; pills.style.gap = '6px'; pills.style.flexWrap = 'wrap';
      pills.appendChild(mk('span', 'pill info', 'Grade ' + diff.gradeBefore + ' -> ' + diff.gradeAfter));
      if (diff.riskScoreDelta === null || diff.riskScoreDelta === undefined) {
        pills.appendChild(mk('span', 'pill warn', 'Risk delta: N/A (UNSCORED)'));
      } else {
        var dSign = diff.riskScoreDelta > 0 ? '+' : '';
        pills.appendChild(mk('span', diff.riskScoreDelta < 0 ? 'pill ok' : (diff.riskScoreDelta > 0 ? 'pill crit' : 'pill'), 'Risk ' + dSign + diff.riskScoreDelta + ' pts'));
      }
      pills.appendChild(mk('span', 'pill ok', diff.resolved.length + ' resolved'));
      pills.appendChild(mk('span', diff.added.length > 0 ? 'pill crit' : 'pill', diff.added.length + ' new'));
      pills.appendChild(mk('span', 'pill', diff.persisting.length + ' persisting'));
      banner.appendChild(pills);
      cmpBox.appendChild(banner);
      cmpBox.appendChild(renderClientRiskSurfaceDeltaSvg(diff));

      if (diff.resolved.length > 0 || diff.added.length > 0) {
        var cols = mk('div', 'diff-cols');
        var resCol = mk('div', 'diff-col');
        resCol.appendChild(mk('h4', '', 'Resolved Since Previous (' + diff.resolved.length + ')'));
        if (diff.resolved.length === 0) resCol.appendChild(mk('div', 'diff-item', 'None'));
        diff.resolved.slice(0, 10).forEach(function(f){
          resCol.appendChild(mk('div', 'diff-item', '[' + String(f.severity || '').toUpperCase() + '] ' + f.title + ' (' + f.location + ')'));
        });
        var newCol = mk('div', 'diff-col');
        newCol.appendChild(mk('h4', '', 'New Since Previous (' + diff.added.length + ')'));
        if (diff.added.length === 0) newCol.appendChild(mk('div', 'diff-item', 'None'));
        diff.added.slice(0, 10).forEach(function(f){
          newCol.appendChild(mk('div', 'diff-item', '[' + String(f.severity || '').toUpperCase() + '] ' + f.title + ' (' + f.location + ')'));
        });
        cols.appendChild(resCol);
        cols.appendChild(newCol);
        cmpBox.appendChild(cols);
      }
    } else {
      cmpBox.style.display = 'none';
    }

    var findings = cur.findings || [];
    findings.forEach(function(f){
      var tr = mk('tr');
      var sTd = mk('td');
      var sStack = mk('div');
      sStack.style.display = 'flex'; sStack.style.flexWrap = 'wrap'; sStack.style.gap = '4px';
      sStack.appendChild(mk('span', sevPillClass(f.severity), String(f.severity || 'medium').toUpperCase()));
      findingCtxBadges(f).forEach(function(b){
        var bp = mk('span', b.cls, b.text);
        if (b.tip) bp.title = b.tip;
        sStack.appendChild(bp);
      });
      sTd.appendChild(sStack);
      tr.appendChild(sTd);
      tr.appendChild(mk('td', '', f.bucket || 'general'));
      var dTd = mk('td');
      dTd.appendChild(mk('strong', '', f.title));
      dTd.appendChild(mk('div', 'proof-box', f.location + (f.evidence ? ' — ' + f.evidence : '')));
      tr.appendChild(dTd);
      tr.appendChild(mk('td', '', (f.sources || []).join(', ') || '—'));
      var stTd = mk('td');
      stTd.appendChild(mk('span', f.corroborated ? 'pill ok' : 'pill', f.corroborated ? 'Corroborated' : 'Single-Agent'));
      tr.appendChild(stTd);
      fBody.appendChild(tr);
    });
    if (!fBody.firstChild) {
      var tr = mk('tr'); var td = mk('td', '', 'Zero open findings recorded in this report snapshot.'); td.colSpan = 5; tr.appendChild(td); fBody.appendChild(tr);
    }
  }

  function renderDailyChart(){
    var svg = el('daily-svg');
    clear(svg);
    var days = (DATA.daily || []).slice(-18);
    var cs = getComputedStyle(document.documentElement);
    var ink = cs.getPropertyValue('--ink').trim() || '#eff4f9';
    var muted = cs.getPropertyValue('--muted').trim() || '#9eb0c5';
    var border = cs.getPropertyValue('--border').trim() || '#243347';
    var emerald = cs.getPropertyValue('--emerald').trim() || '#34d399';
    var blue = cs.getPropertyValue('--accent').trim() || '#6eb2ff';
    var amber = cs.getPropertyValue('--amber').trim() || '#f59e0b';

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
    addKpi(kpis, 'Installed Crew Personas', 'ROSTER', (DATA.installedAgentCount || 0) + ' / ' + agents.length, 'Zero-token registry + harness scan', 'var(--accent)');
    addKpi(kpis, 'Total Verified VVUs', 'HONEST VV', Number(p.totalVerifiedVvu || 0).toFixed(2) + ' VV', (p.verifiedWins || 0) + ' provable wins · ' + (p.unverifiedWins || 0) + ' quarantined (0 VV)', 'var(--emerald)');
    addKpi(kpis, 'Value Yield', 'EFFICIENCY', Number(p.yieldVvPer1mTokens || 0).toFixed(1) + ' VV/1M', 'Cost/VV: ' + (p.costPerVvuUsd > 0 ? fmtUsd(p.costPerVvuUsd) : 'n/a'), 'var(--amber)');
    var topA = agents[0];
    addKpi(kpis, 'Top Value Contributor', 'MVP', topA && topA.totalVvu > 0 ? topA.displayName : '—', topA && topA.totalVvu > 0 ? (Number(topA.totalVvu).toFixed(2) + ' VV across ' + topA.verifiedWins + ' win(s)') : 'Record verified wins to rank', 'var(--emerald)');

    var svg = el('agent-vvu-svg'); clear(svg);
    var cs = getComputedStyle(document.documentElement);
    var muted = cs.getPropertyValue('--muted').trim() || '#9eb0c5';
    var emerald = cs.getPropertyValue('--emerald').trim() || '#34d399';
    var border = cs.getPropertyValue('--border').trim() || '#243347';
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

    renderForgedHqSection();
  }

  function toolingPillClass(need){
    var t = String(need || 'none').toLowerCase();
    if (t === 'required') return 'pill warn';
    if (t === 'optional') return 'pill info';
    return 'pill';
  }
  function scopePillClass(scope){
    var s = String(scope || 'session').toLowerCase();
    if (s === 'global') return 'pill ok';
    if (s === 'project') return 'pill info';
    if (s === 'session') return 'pill warn';
    return 'pill';
  }
  function makeCopyCommandRow(cmdText, metaText){
    var row = mk('div', 'cmd-row');
    var left = mk('div');
    left.appendChild(mk('code', '', cmdText));
    if (metaText) left.appendChild(mk('div', 'proof-box', metaText));
    row.appendChild(left);
    var btn = mk('button', 'cmd-copy-btn', 'Copy');
    btn.type = 'button';
    btn.addEventListener('click', function(){
      if (navigator.clipboard) navigator.clipboard.writeText(cmdText).catch(function(){});
      btn.textContent = 'Copied';
      setTimeout(function(){ btn.textContent = 'Copy'; }, 1600);
    });
    row.appendChild(btn);
    return row;
  }

  function buildForgedExpertRow(ca){
    var tr = mk('tr');
    if (ca.verifiedWins > 0 && ca.id && !FORBIDDEN_SLUG_MAP[String(ca.id).toLowerCase()]) {
      tr.style.cursor = 'pointer';
      tr.addEventListener('click', function(){
        activeAgentFilter = ca.id;
        el('wins-agent-filter').value = ca.id;
        activateTab('wins');
        renderWins();
      });
    }
    var hTd = mk('td');
    hTd.appendChild(mk('strong', '', ca.handle || ca.id || 'custom-agent'));
    var subMeta = [];
    if (ca.id && ca.id !== ca.handle) subMeta.push(ca.id);
    if (ca.edited) subMeta.push('edited');
    if (ca.nominated) subMeta.push('nominated');
    if (subMeta.length > 0) hTd.appendChild(mk('div', 'proof-box', subMeta.join(' · ')));
    tr.appendChild(hTd);
    var cTd = mk('td');
    cTd.appendChild(mk('span', 'agent-code', ca.code || 'FX'));
    tr.appendChild(cTd);
    var dTd = mk('td');
    dTd.appendChild(mk('code', '', ca.domain || 'general.custom'));
    tr.appendChild(dTd);
    var aTd = mk('td');
    aTd.appendChild(mk('span', 'pill', ca.archetype || 'investigator'));
    tr.appendChild(aTd);
    var tnTd = mk('td');
    tnTd.appendChild(mk('span', toolingPillClass(ca.toolingNeed), ca.toolingNeed || 'none'));
    tr.appendChild(tnTd);
    var scTd = mk('td');
    scTd.appendChild(mk('span', scopePillClass(ca.scope), ca.scope || 'session'));
    tr.appendChild(scTd);
    tr.appendChild(mk('td', '', String(Number(ca.runs || 0))));
    var reTd = mk('td');
    var reNum = Number(ca.reused || 0);
    reTd.appendChild(mk('span', reNum >= 2 ? 'pill ok' : 'pill', reNum + '×'));
    tr.appendChild(reTd);
    tr.appendChild(mk('td', '', Number(ca.totalVvu || 0).toFixed(2) + ' VV · ' + Number(ca.verifiedWins || 0) + ' win(s)'));
    var gTd = mk('td');
    var gaps = asArr(ca.toolGaps);
    if (gaps.length === 0) {
      gTd.appendChild(mk('span', '', '—'));
    } else {
      var gWrap = mk('div');
      gWrap.style.display = 'flex'; gWrap.style.flexWrap = 'wrap'; gWrap.style.gap = '4px';
      gaps.forEach(function(g){ gWrap.appendChild(mk('span', 'pill warn', g)); });
      gTd.appendChild(gWrap);
    }
    tr.appendChild(gTd);
    return tr;
  }

  function renderForgedExpertsTable(customAgents){
    var tbody = el('forged-experts-rows');
    clear(tbody);
    el('forged-count-pill').textContent = customAgents.length + ' forged';
    customAgents.forEach(function(ca){
      if (ca && typeof ca === 'object') tbody.appendChild(buildForgedExpertRow(ca));
    });
    if (!tbody.firstChild) {
      var tr0 = mk('tr');
      var td0 = mk('td', '', 'No custom or forged domain experts recorded yet. Run crew-flashmob topic-check or crew-flashmob agent list to inspect local .md specialists.');
      td0.colSpan = 10;
      tr0.appendChild(td0);
      tbody.appendChild(tr0);
    }
  }

  function renderForgedDemandCard(fs){
    var topDomains = asArr(fs.topDomains);
    var topToolGaps = asArr(fs.topToolGaps);
    el('forged-events-pill').textContent = (fs.totalEvents || 0) + ' lifecycle event(s)';
    var dBody = el('forged-domains-rows');
    clear(dBody);
    topDomains.slice(0, 8).forEach(function(d){
      if (!d || typeof d !== 'object') return;
      var tr = mk('tr');
      var domTd = mk('td');
      domTd.appendChild(mk('code', '', d.domain || 'general.custom'));
      tr.appendChild(domTd);
      tr.appendChild(mk('td', '', d.archetype || 'investigator'));
      var tTd = mk('td');
      tTd.appendChild(mk('span', toolingPillClass(d.toolingNeed), d.toolingNeed || 'none'));
      tr.appendChild(tTd);
      tr.appendChild(mk('td', '', String(Number(d.runs || 0))));
      tr.appendChild(mk('td', '', Number(d.kept || 0) + ' kept · ' + Number(d.reused || 0) + '× reused'));
      tr.appendChild(mk('td', '', Number(d.totalVvu || 0).toFixed(2) + ' VV'));
      dBody.appendChild(tr);
    });
    if (!dBody.firstChild) {
      var trEmpty = mk('tr');
      var tdEmpty = mk('td', '', 'No forged domain demand recorded yet.');
      tdEmpty.colSpan = 6;
      trEmpty.appendChild(tdEmpty);
      dBody.appendChild(trEmpty);
    }

    var gBox = el('forged-tool-gaps-box');
    clear(gBox);
    if (topToolGaps.length === 0) {
      gBox.appendChild(mk('div', 'proof-box', 'Zero recurring tool gaps recorded across local domain runs.'));
      return;
    }
    var pillWrap = mk('div');
    pillWrap.style.display = 'flex'; pillWrap.style.flexWrap = 'wrap'; pillWrap.style.gap = '6px';
    topToolGaps.slice(0, 10).forEach(function(g){
      if (!g || typeof g !== 'object') return;
      var domTxt = Array.isArray(g.domains) && g.domains.length > 0 ? (' [' + g.domains.slice(0, 2).join(', ') + ']') : '';
      pillWrap.appendChild(mk('span', 'pill warn', g.tag + ' ×' + Number(g.count || 0) + domTxt));
    });
    gBox.appendChild(pillWrap);
  }

  function applySharingStatusBanner(fs){
    var sharingOn = Boolean(fs.sharingEnabled === true);
    var blocked = fs.sharingBlocked !== undefined ? Boolean(fs.sharingBlocked) : !sharingOn;
    var reason = String(fs.sharingBlockReason || '');
    var pill = el('sharing-status-pill');
    var desc = el('sharing-status-desc');
    if (sharingOn && !blocked) {
      pill.textContent = 'Sharing: ON (Opt-In)';
      pill.className = 'pill info';
      desc.textContent = 'Anonymized community signal sharing is enabled (manual send only; <= 2048 B allowlisted counts, zero raw prompts, paths, repo names, or persona prose).';
      return sharingOn;
    }
    if (blocked && reason && reason !== 'opt_in_disabled') {
      pill.textContent = 'Sharing: OFF (' + reason + ')';
      pill.className = 'pill warn';
      desc.textContent = 'Outbound community signal sharing is hard-blocked (' + reason + ') — 100% of telemetry remains strictly local.';
      return sharingOn;
    }
    pill.textContent = 'Sharing: OFF';
    pill.className = 'pill';
    desc.textContent = 'Outbound community signal sharing defaults strictly to OFF — zero raw prompts, file paths, repo names, custom agent prose, or secrets ever leave this machine.';
    return sharingOn;
  }

  function appendLiveSignalPreviewRow(sList){
    var prevRow = mk('div', 'cmd-row');
    prevRow.appendChild(mk('span', 'proof-box', 'Loopback read-only preview (/api/community-signal-preview):'));
    var prevBtn = mk('button', 'cmd-copy-btn', 'Inspect Live Signal JSON');
    prevBtn.type = 'button';
    prevBtn.addEventListener('click', function(){
      var box = el('live-signal-preview-box');
      prevBtn.disabled = true;
      fetch('/api/community-signal-preview')
        .then(function(r){ return r.json().then(function(b){ return { ok: r.ok, body: b }; }); })
        .then(function(res){
          prevBtn.disabled = false;
          box.className = 'signal-preview-pre show';
          box.textContent = res.ok ? JSON.stringify(res.body, null, 2) : ('Preview error: ' + ((res.body && res.body.error) || 'failed'));
        })
        .catch(function(err){
          prevBtn.disabled = false;
          box.className = 'signal-preview-pre show';
          box.textContent = 'Preview error: ' + (err && err.message ? err.message : String(err));
        });
    });
    prevRow.appendChild(prevBtn);
    sList.appendChild(prevRow);
  }

  function collectClientNominationCandidates(fs, customAgents){
    var seenNom = Object.create(null);
    var cands = [];
    function tryAdd(entry, requireNotNominated){
      if (!entry || typeof entry !== 'object') return;
      var cid = String(entry.safeSlugId || entry.id || '').trim();
      if (!SAFE_SLUG_ID_RE.test(cid) || FORBIDDEN_SLUG_MAP[cid.toLowerCase()]) return;
      if (requireNotNominated && entry.nominated) return;
      if (Number(entry.reused || 0) < 2 || seenNom[cid]) return;
      seenNom[cid] = true;
      cands.push({ entry: entry, cid: cid });
    }
    asArr(fs.nominationCandidates).forEach(function(c){ tryAdd(c, true); });
    customAgents.forEach(function(ca){ tryAdd(ca, true); });
    return cands;
  }

  function renderForgedFeedbackCard(fs, customAgents){
    var sharingOn = applySharingStatusBanner(fs);
    var sList = el('sharing-commands-list');
    clear(sList);
    sList.appendChild(makeCopyCommandRow('crew-flashmob telemetry share preview', 'Inspect the exact <= 2048 B allowlisted crew.community-signal.v1 rollup locally'));
    sList.appendChild(makeCopyCommandRow('crew-flashmob telemetry share on', 'Opt in to anonymized community domain-demand rollups (OFF by default)'));
    if (sharingOn) {
      sList.appendChild(makeCopyCommandRow('crew-flashmob telemetry share off', 'Disable opt-in community signal sharing immediately'));
    }
    if (DATA.liveServer) appendLiveSignalPreviewRow(sList);

    var nList = el('nomination-commands-list');
    clear(nList);
    var cands = collectClientNominationCandidates(fs, customAgents);
    if (cands.length === 0) {
      nList.appendChild(mk('div', 'proof-box', 'No forged experts with >= 2 reuses pending nomination yet. Reuse any kept .md expert >= 2 times to unlock a scrubbed voluntary nomination command (works while sharing is OFF).'));
      return;
    }
    cands.forEach(function(item){
      var c = item.entry;
      var cmd = 'crew-flashmob feedback nominate ' + item.cid;
      var meta = (c.handle || item.cid) + ' · ' + (c.domain || 'general.custom') + ' (' + (c.archetype || 'investigator') + ') · reused ' + Number(c.reused || 0) + '×';
      nList.appendChild(makeCopyCommandRow(cmd, meta));
    });
  }

  function renderForgedHqSection(){
    var fs = (DATA.forgedSummary && typeof DATA.forgedSummary === 'object') ? DATA.forgedSummary : {};
    var customAgents = asArr(fs.customAgents);
    renderForgedExpertsTable(customAgents);
    renderForgedDemandCard(fs);
    renderForgedFeedbackCard(fs, customAgents);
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
      tr.appendChild(mk('td', '', row.avgCostUsd === null || row.avgCostUsd === undefined ? '—' : fmtUsd(row.avgCostUsd)));
      mbBody.appendChild(tr);
    });
    if (!mbBody.firstChild) {
      var mtr = mk('tr'); var mtd = mk('td', '', 'No model benchmark runs recorded yet (run crew-bench or crew-flashmob models record).'); mtd.colSpan = 8; mtr.appendChild(mtd); mbBody.appendChild(mtr);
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

  function renderCharts(){ renderDailyChart(); renderHq(); renderSelectedReportDetail(); }
  function renderAll(){
    renderOverview();
    renderReports();
    renderCharts();
    renderWins();
    renderVibesAndSessions();
  }

  populateProjectSelectors();
  applyPalette(initPalette);
  applyTheme(initTheme);
  renderAll();
})();
</script>
</body>
</html>
`;
}

module.exports = {
  VALID_PALETTES,
  serializeSafeJsonForScript,
  sanitizeForgedSummaryForClient,
  renderCrewHqDashboardHtml,
};
