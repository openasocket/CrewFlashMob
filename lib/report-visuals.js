'use strict';
/**
 * Zero-dependency Executive Visualization, Markdown & Offline HTML Briefing
 * Generator for CrewFlashMob Full-Crew Audit Reports.
 *
 * Produces 4 crisp pure-SVG executive charts (Gallery Daylight light & Studio
 * Espresso dark themes, WCAG AA contrast, zero external fonts/CDNs):
 *   1. `risk-scorecard.svg`     — Readiness Gauge (0–100 / Grade A–F) + 4-Bucket Breakdown
 *   2. `risk-matrix.svg`        — Likelihood x Organizational Impact Risk Heatmap
 *   3. `source-attribution.svg` — Crew Persona Source Attribution & Severity Stacks
 *   4. `org-risk-map.svg`       — 4 Buckets -> 5 Organizational Risk Exposure Flow
 *
 * Also renders:
 *   - `renderExecutiveMarkdownReport(report, options)` — GitHub/Maestro-ready Markdown
 *   - `renderExecutiveHtmlReport(report, options)`     — Standalone offline print-to-PDF HTML
 */

const { EXECUTIVE_BUCKETS } = require('./report-aggregate');

const THEMES = Object.freeze({
  light: Object.freeze({
    bg: '#FAF6EE',
    card: '#FFFFFF',
    surface: '#F2ECE1',
    border: '#DED4C4',
    ink: '#181512',
    muted: '#5C534A',
    subtle: '#8A7E71',
    accent: '#C84B31',
    sevCritical: '#B91C1C',
    sevHigh: '#D97706',
    sevMedium: '#1D4ED8',
    sevLow: '#1F7A53',
    sevCriticalBg: '#FEE2E2',
    sevHighBg: '#FEF3C7',
    sevMediumBg: '#DBEAFE',
    sevLowBg: '#DCFCE7',
    buckets: Object.freeze({
      security: '#B91C1C',
      scalability: '#1D4ED8',
      usability: '#C84B31',
      product: '#1F7A53',
    }),
    matrixLow: '#E6F4EC',
    matrixMed: '#FEF3C7',
    matrixHigh: '#FED7AA',
    matrixCrit: '#FECACA',
    track: '#E6DDD0',
  }),
  dark: Object.freeze({
    bg: '#14110F',
    card: '#1D1815',
    surface: '#26201C',
    border: '#3D342D',
    ink: '#F5EFE6',
    muted: '#C2B8AC',
    subtle: '#93877A',
    accent: '#F59E0B',
    sevCritical: '#EF4444',
    sevHigh: '#F59E0B',
    sevMedium: '#60A5FA',
    sevLow: '#34D399',
    sevCriticalBg: '#451A1A',
    sevHighBg: '#452C12',
    sevMediumBg: '#172A45',
    sevLowBg: '#123629',
    buckets: Object.freeze({
      security: '#F87171',
      scalability: '#60A5FA',
      usability: '#F59E0B',
      product: '#34D399',
    }),
    matrixLow: '#142C22',
    matrixMed: '#332612',
    matrixHigh: '#3F2114',
    matrixCrit: '#451618',
    track: '#332B25',
  }),
});

const FONT_SANS = 'system-ui, -apple-system, BlinkMacSystemFont, Segoe UI, Helvetica, Arial, sans-serif';
const FONT_MONO = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncateLabel(str, maxChars) {
  const s = String(str ?? '').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function getTheme(themeName) {
  return String(themeName || 'light').toLowerCase() === 'dark' ? THEMES.dark : THEMES.light;
}

function gradeColor(grade, t) {
  if (grade === 'A' || grade === 'B') return t.sevLow;
  if (grade === 'C') return t.sevHigh;
  return t.sevCritical;
}

function postureColors(posture, t) {
  const p = String(posture || '').toLowerCase();
  if (p.includes('critical')) return { fg: t.sevCritical, bg: t.sevCriticalBg };
  if (p.includes('high')) return { fg: t.sevHigh, bg: t.sevHighBg };
  if (p.includes('elevated')) return { fg: t.sevMedium, bg: t.sevMediumBg };
  return { fg: t.sevLow, bg: t.sevLowBg };
}

function severityColor(sev, t) {
  if (sev === 'critical') return t.sevCritical;
  if (sev === 'high') return t.sevHigh;
  if (sev === 'medium') return t.sevMedium;
  return t.sevLow;
}

/**
 * 1. Executive Risk Scorecard & 4-Bucket Breakdown SVG (920x350)
 */
function renderExecutiveScorecardSvg(report, themeName = 'light') {
  const t = getTheme(themeName);
  const W = 920;
  const H = 350;
  const score = Number.isFinite(report.readinessScore) ? report.readinessScore : 100;
  const grade = report.riskGrade || 'A';
  const gCol = gradeColor(grade, t);
  const counts = report.severityCounts || { critical: 0, high: 0, medium: 0, low: 0, total: 0, corroborated: 0 };

  // Circular gauge arc math (240 deg sweep from 150 deg to 390 deg)
  const gcx = 132;
  const gcy = 186;
  const gr = 68;
  const polar = (deg) => {
    const rad = (deg * Math.PI) / 180;
    return [gcx + Math.cos(rad) * gr, gcy + Math.sin(rad) * gr];
  };
  const arcPath = (startDeg, endDeg) => {
    const [x1, y1] = polar(startDeg);
    const [x2, y2] = polar(endDeg);
    const largeArc = endDeg - startDeg > 180 ? 1 : 0;
    return `M ${x1.toFixed(1)} ${y1.toFixed(1)} A ${gr} ${gr} 0 ${largeArc} 1 ${x2.toFixed(1)} ${y2.toFixed(1)}`;
  };
  const trackArc = arcPath(150, 390);
  const fillEnd = 150 + Math.max(2, (Math.max(0, Math.min(100, score)) / 100) * 240);
  const valueArc = arcPath(150, fillEnd);

  // KPI mini-cards across top right
  const kpis = [
    { label: 'CRITICAL', val: counts.critical, col: t.sevCritical, bg: t.sevCriticalBg },
    { label: 'HIGH', val: counts.high, col: t.sevHigh, bg: t.sevHighBg },
    { label: 'MEDIUM', val: counts.medium, col: t.sevMedium, bg: t.sevMediumBg },
    { label: 'LOW', val: counts.low, col: t.sevLow, bg: t.sevLowBg },
    { label: 'CORROBORATED', val: counts.corroborated || 0, col: t.accent, bg: t.surface },
    { label: 'CREW AGENTS', val: report.agentCount || 0, col: t.ink, bg: t.surface },
  ];
  const kpiParts = [];
  const kpiX0 = 264;
  const kpiW = 98;
  const kpiGap = 8;
  kpis.forEach((k, idx) => {
    const x = kpiX0 + idx * (kpiW + kpiGap);
    kpiParts.push(
      `<rect x="${x}" y="68" width="${kpiW}" height="56" rx="10" fill="${k.bg}" stroke="${t.border}" stroke-width="1"/>` +
      `<text x="${x + kpiW / 2}" y="97" text-anchor="middle" font-family="${FONT_MONO}" font-size="22" font-weight="700" fill="${k.col}">${k.val}</text>` +
      `<text x="${x + kpiW / 2}" y="114" text-anchor="middle" font-family="${FONT_SANS}" font-size="9" font-weight="700" letter-spacing="0.6" fill="${t.muted}">${k.label}</text>`
    );
  });

  // 4-bucket horizontal stacked bars
  const buckets = Array.isArray(report.buckets) && report.buckets.length > 0 ? report.buckets : EXECUTIVE_BUCKETS.map((b) => ({
    id: b.id, label: b.label, counts: { critical: 0, high: 0, medium: 0, low: 0, total: 0 }, readinessScore: 100, posture: 'Healthy',
  }));
  const maxBucketTotal = Math.max(1, ...buckets.map((b) => (b.counts && b.counts.total) || 0));
  const barX = 446;
  const barMaxW = 304;
  const bucketParts = [];
  buckets.forEach((b, idx) => {
    const y = 152 + idx * 44;
    const c = b.counts || { critical: 0, high: 0, medium: 0, low: 0, total: 0 };
    const bCol = t.buckets[b.id] || t.accent;
    const pc = postureColors(b.posture, t);

    bucketParts.push(
      `<circle cx="274" cy="${y + 12}" r="5" fill="${bCol}"/>` +
      `<text x="288" y="${y + 16}" font-family="${FONT_SANS}" font-size="13" font-weight="700" fill="${t.ink}">${escapeXml(b.label)}</text>` +
      `<rect x="${barX}" y="${y + 3}" width="${barMaxW}" height="18" rx="6" fill="${t.track}"/>`
    );

    let curX = barX;
    const segs = [
      ['critical', t.sevCritical],
      ['high', t.sevHigh],
      ['medium', t.sevMedium],
      ['low', t.sevLow],
    ];
    for (const [sev, col] of segs) {
      const n = c[sev] || 0;
      if (n <= 0) continue;
      const segW = Math.max(6, (n / maxBucketTotal) * barMaxW);
      const clippedW = Math.min(segW, barX + barMaxW - curX);
      if (clippedW > 0) {
        bucketParts.push(`<rect x="${curX.toFixed(1)}" y="${y + 3}" width="${clippedW.toFixed(1)}" height="18" rx="4" fill="${col}"/>`);
        curX += clippedW;
      }
    }

    bucketParts.push(
      `<text x="${barX + barMaxW + 12}" y="${y + 16}" font-family="${FONT_MONO}" font-size="12" font-weight="700" fill="${t.ink}">${c.total}</text>` +
      `<rect x="796" y="${y + 1}" width="96" height="22" rx="11" fill="${pc.bg}"/>` +
      `<text x="844" y="${y + 16}" text-anchor="middle" font-family="${FONT_SANS}" font-size="10.5" font-weight="700" fill="${pc.fg}">${escapeXml(b.posture || 'Healthy')}</text>`
    );
  });

  const subtitle = `${counts.total} finding(s) across ${report.agentCount || 0} Crew agent(s) · Target: ${truncateLabel(report.target || '.', 48)}`;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Crew Executive Risk Scorecard">`,
    `<rect width="${W}" height="${H}" rx="18" fill="${t.bg}" stroke="${t.border}" stroke-width="1.5"/>`,
    `<text x="28" y="34" font-family="${FONT_SANS}" font-size="17" font-weight="800" fill="${t.ink}">${escapeXml(truncateLabel(report.title || 'Crew Executive Audit Scorecard', 66))}</text>`,
    `<text x="28" y="53" font-family="${FONT_SANS}" font-size="11.5" fill="${t.muted}">${escapeXml(subtitle)}</text>`,
    `<rect x="24" y="68" width="216" height="256" rx="14" fill="${t.card}" stroke="${t.border}" stroke-width="1"/>`,
    `<text x="${gcx}" y="94" text-anchor="middle" font-family="${FONT_SANS}" font-size="11" font-weight="700" letter-spacing="0.8" fill="${t.muted}">READINESS INDEX</text>`,
    `<path d="${trackArc}" fill="none" stroke="${t.track}" stroke-width="14" stroke-linecap="round"/>`,
    `<path d="${valueArc}" fill="none" stroke="${gCol}" stroke-width="14" stroke-linecap="round"/>`,
    `<text x="${gcx}" y="${gcy + 4}" text-anchor="middle" font-family="${FONT_MONO}" font-size="40" font-weight="800" fill="${gCol}">${escapeXml(grade)}</text>`,
    `<text x="${gcx}" y="${gcy + 28}" text-anchor="middle" font-family="${FONT_MONO}" font-size="14" font-weight="700" fill="${t.ink}">${score} / 100</text>`,
    `<rect x="${gcx - 68}" y="274" width="136" height="28" rx="14" fill="${postureColors(report.overallPosture, t).bg}"/>`,
    `<text x="${gcx}" y="292" text-anchor="middle" font-family="${FONT_SANS}" font-size="11.5" font-weight="700" fill="${postureColors(report.overallPosture, t).fg}">${escapeXml(String(report.overallPosture || 'Low Risk').toUpperCase())}</text>`,
    ...kpiParts,
    `<rect x="256" y="136" width="644" height="188" rx="14" fill="${t.card}" stroke="${t.border}" stroke-width="1"/>`,
    `<text x="272" y="150" font-family="${FONT_SANS}" font-size="10" font-weight="700" letter-spacing="0.8" fill="${t.subtle}">RISK BREAKDOWN BY EXECUTIVE BUCKET</text>`,
    ...bucketParts,
    `</svg>`,
  ].join('\n');
}

/**
 * 2. Likelihood x Organizational Impact Risk Matrix Heatmap SVG (920x440)
 */
function renderRiskMatrixSvg(report, themeName = 'light') {
  const t = getTheme(themeName);
  const W = 920;
  const H = 440;
  const findings = Array.isArray(report.findings) ? report.findings : [];

  // 4 rows (Impact: critical, high, medium, low) x 3 cols (Likelihood: low, medium, high)
  const impactRows = ['critical', 'high', 'medium', 'low'];
  const likelihoodCols = ['low', 'medium', 'high'];
  const gridX = 112;
  const gridY = 82;
  const cellW = 148;
  const cellH = 74;

  const cellColor = (imp, lik) => {
    const score =
      (imp === 'critical' ? 4 : imp === 'high' ? 3 : imp === 'medium' ? 2 : 1) *
      (lik === 'high' ? 3 : lik === 'medium' ? 2 : 1);
    if (score >= 9) return t.matrixCrit;
    if (score >= 6) return t.matrixHigh;
    if (score >= 3) return t.matrixMed;
    return t.matrixLow;
  };

  const cellParts = [];
  const bucketsByCell = new Map();
  for (const f of findings) {
    const key = `${f.impact || f.severity}|${f.likelihood || 'medium'}`;
    if (!bucketsByCell.has(key)) bucketsByCell.set(key, []);
    bucketsByCell.get(key).push(f);
  }

  impactRows.forEach((imp, rIdx) => {
    const y = gridY + rIdx * cellH;
    cellParts.push(
      `<text x="${gridX - 12}" y="${y + cellH / 2 + 4}" text-anchor="end" font-family="${FONT_SANS}" font-size="11" font-weight="700" fill="${t.muted}">${imp.toUpperCase()}</text>`
    );
    likelihoodCols.forEach((lik, cIdx) => {
      const x = gridX + cIdx * cellW;
      cellParts.push(
        `<rect x="${x}" y="${y}" width="${cellW - 4}" height="${cellH - 4}" rx="8" fill="${cellColor(imp, lik)}" stroke="${t.border}" stroke-width="1"/>`
      );
      const items = bucketsByCell.get(`${imp}|${lik}`) || [];
      const shown = items.slice(0, 6);
      shown.forEach((f, i) => {
        const col = i % 3;
        const row = Math.floor(i / 3);
        const bx = x + 28 + col * 44;
        const by = y + (shown.length > 3 ? 22 + row * 30 : 35);
        const fill = t.buckets[f.bucket] || t.accent;
        if (f.corroborated) {
          cellParts.push(`<circle cx="${bx}" cy="${by}" r="16" fill="none" stroke="${t.ink}" stroke-width="1.5" stroke-dasharray="3 2"/>`);
        }
        cellParts.push(
          `<circle cx="${bx}" cy="${by}" r="13" fill="${fill}" stroke="${t.card}" stroke-width="1.5"/>` +
          `<text x="${bx}" y="${by + 3.5}" text-anchor="middle" font-family="${FONT_MONO}" font-size="8.5" font-weight="700" fill="#FFFFFF">${escapeXml(f.id)}</text>`
        );
      });
      if (items.length > 6) {
        cellParts.push(
          `<text x="${x + cellW - 10}" y="${y + cellH - 10}" text-anchor="end" font-family="${FONT_MONO}" font-size="9" font-weight="700" fill="${t.ink}">+${items.length - 6}</text>`
        );
      }
    });
  });

  // Column labels (Likelihood)
  likelihoodCols.forEach((lik, cIdx) => {
    const x = gridX + cIdx * cellW + (cellW - 4) / 2;
    cellParts.push(
      `<text x="${x}" y="${gridY + 4 * cellH + 18}" text-anchor="middle" font-family="${FONT_SANS}" font-size="11" font-weight="700" fill="${t.muted}">${lik.toUpperCase()} LIKELIHOOD</text>`
    );
  });

  // Right-hand panel: Top Executive Priorities
  const panelX = 576;
  const panelW = 320;
  const topFindings = findings.slice(0, 6);
  const listParts = [];
  if (topFindings.length === 0) {
    listParts.push(
      `<text x="${panelX + 16}" y="142" font-family="${FONT_SANS}" font-size="12" fill="${t.muted}">No findings reported — application posture is healthy.</text>`
    );
  } else {
    topFindings.forEach((f, idx) => {
      const y = 114 + idx * 46;
      const bCol = t.buckets[f.bucket] || t.accent;
      const srcText = (f.sources || []).map((s) => (typeof s === 'string' ? s : s.displayName)).join(', ');
      listParts.push(
        `<rect x="${panelX + 12}" y="${y}" width="${panelW - 24}" height="40" rx="8" fill="${t.surface}" stroke="${t.border}" stroke-width="1"/>` +
        `<rect x="${panelX + 12}" y="${y}" width="5" height="40" rx="2.5" fill="${bCol}"/>` +
        `<text x="${panelX + 24}" y="${y + 16}" font-family="${FONT_MONO}" font-size="10.5" font-weight="700" fill="${bCol}">${escapeXml(f.id)}</text>` +
        `<text x="${panelX + 54}" y="${y + 16}" font-family="${FONT_SANS}" font-size="11" font-weight="700" fill="${t.ink}">${escapeXml(truncateLabel(f.title, 34))}</text>` +
        `<text x="${panelX + 24}" y="${y + 32}" font-family="${FONT_SANS}" font-size="9.5" fill="${t.muted}">Source: ${escapeXml(truncateLabel(srcText, 24))} · Risk: ${escapeXml(f.orgRisk)}</text>`
      );
    });
  }

  // Bucket color legend across bottom
  const legendParts = [];
  EXECUTIVE_BUCKETS.forEach((b, idx) => {
    const lx = 28 + idx * 145;
    legendParts.push(
      `<circle cx="${lx}" cy="416" r="5" fill="${t.buckets[b.id]}"/>` +
      `<text x="${lx + 10}" y="420" font-family="${FONT_SANS}" font-size="10.5" fill="${t.muted}">${escapeXml(b.shortLabel)}</text>`
    );
  });
  legendParts.push(
    `<circle cx="622" cy="416" r="6" fill="none" stroke="${t.ink}" stroke-width="1.5" stroke-dasharray="3 2"/>` +
    `<text x="634" y="420" font-family="${FONT_SANS}" font-size="10.5" fill="${t.muted}">Dashed ring = corroborated by 2+ Crew agents</text>`
  );

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Executive Risk Matrix: Likelihood vs Organizational Impact">`,
    `<rect width="${W}" height="${H}" rx="18" fill="${t.bg}" stroke="${t.border}" stroke-width="1.5"/>`,
    `<text x="28" y="34" font-family="${FONT_SANS}" font-size="17" font-weight="800" fill="${t.ink}">Risk Exposure Matrix — Likelihood vs. Organizational Impact</text>`,
    `<text x="28" y="53" font-family="${FONT_SANS}" font-size="11.5" fill="${t.muted}">Findings plotted by business impact and likelihood; color denotes bucket, dashed ring marks multi-agent corroboration.</text>`,
    `<text x="24" y="232" transform="rotate(-90 24 232)" text-anchor="middle" font-family="${FONT_SANS}" font-size="11" font-weight="700" letter-spacing="1" fill="${t.subtle}">BUSINESS IMPACT</text>`,
    ...cellParts,
    `<rect x="${panelX}" y="82" width="${panelW}" height="306" rx="14" fill="${t.card}" stroke="${t.border}" stroke-width="1"/>`,
    `<text x="${panelX + 16}" y="103" font-family="${FONT_SANS}" font-size="10.5" font-weight="700" letter-spacing="0.8" fill="${t.subtle}">TOP EXECUTIVE ACTION PRIORITIES</text>`,
    ...listParts,
    ...legendParts,
    `</svg>`,
  ].join('\n');
}

/**
 * 3. Crew Persona Source Attribution Chart SVG (920 x dynamic height)
 */
function renderSourceAttributionSvg(report, themeName = 'light') {
  const t = getTheme(themeName);
  const agents = (Array.isArray(report.agentAttribution) ? report.agentAttribution : []).slice(0, 15);
  const rowH = 30;
  const W = 920;
  const H = Math.max(220, 118 + Math.max(1, agents.length) * rowH + 28);
  const maxFindings = Math.max(1, ...agents.map((a) => (a.counts && a.counts.total) || 0));
  const barX = 276;
  const barMaxW = 470;

  const rowParts = [];
  if (agents.length === 0) {
    rowParts.push(
      `<text x="460" y="150" text-anchor="middle" font-family="${FONT_SANS}" font-size="13" fill="${t.muted}">No Crew agent posts recorded yet.</text>`
    );
  } else {
    agents.forEach((a, idx) => {
      const y = 104 + idx * rowH;
      const c = a.counts || { critical: 0, high: 0, medium: 0, low: 0, total: 0 };
      const bCol = t.buckets[a.primaryBucket] || t.accent;
      const bucketMeta = EXECUTIVE_BUCKETS.find((b) => b.id === a.primaryBucket);
      const bShort = bucketMeta ? bucketMeta.shortLabel : a.primaryBucket;

      rowParts.push(
        `<text x="28" y="${y + 15}" font-family="${FONT_SANS}" font-size="12.5" font-weight="700" fill="${t.ink}">${escapeXml(truncateLabel(a.displayName, 18))}</text>` +
        `<rect x="166" y="${y + 2}" width="92" height="18" rx="9" fill="${t.surface}" stroke="${bCol}" stroke-width="1"/>` +
        `<text x="212" y="${y + 14.5}" text-anchor="middle" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" fill="${bCol}">${escapeXml(bShort)}</text>` +
        `<rect x="${barX}" y="${y + 3}" width="${barMaxW}" height="16" rx="5" fill="${t.track}"/>`
      );

      let curX = barX;
      for (const [sev, col] of [['critical', t.sevCritical], ['high', t.sevHigh], ['medium', t.sevMedium], ['low', t.sevLow]]) {
        const n = c[sev] || 0;
        if (n <= 0) continue;
        const w = Math.min(Math.max(8, (n / maxFindings) * barMaxW), barX + barMaxW - curX);
        if (w > 0) {
          rowParts.push(`<rect x="${curX.toFixed(1)}" y="${y + 3}" width="${w.toFixed(1)}" height="16" rx="4" fill="${col}"/>`);
          curX += w;
        }
      }

      const rightText = a.corroboratedCount > 0 ? `${c.total} (${a.corroboratedCount} shared)` : `${c.total}`;
      rowParts.push(
        `<text x="${barX + barMaxW + 14}" y="${y + 15}" font-family="${FONT_MONO}" font-size="11.5" font-weight="700" fill="${t.ink}">${escapeXml(rightText)}</text>`
      );
    });
  }

  // Severity legend
  const sevLegend = [
    ['Critical', t.sevCritical],
    ['High', t.sevHigh],
    ['Medium', t.sevMedium],
    ['Low', t.sevLow],
  ].map(([lbl, col], idx) => {
    const x = 610 + idx * 72;
    return `<rect x="${x}" y="72" width="10" height="10" rx="2" fill="${col}"/><text x="${x + 15}" y="81" font-family="${FONT_SANS}" font-size="10.5" fill="${t.muted}">${lbl}</text>`;
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Crew Persona Source Attribution Chart">`,
    `<rect width="${W}" height="${H}" rx="18" fill="${t.bg}" stroke="${t.border}" stroke-width="1.5"/>`,
    `<text x="28" y="34" font-family="${FONT_SANS}" font-size="17" font-weight="800" fill="${t.ink}">Crew Source Attribution — Findings Surfaced per Specialist</text>`,
    `<text x="28" y="53" font-family="${FONT_SANS}" font-size="11.5" fill="${t.muted}">Shows which Crew persona uncovered each risk, primary bucket ownership, and cross-agent corroboration.</text>`,
    `<text x="28" y="81" font-family="${FONT_SANS}" font-size="10" font-weight="700" letter-spacing="0.8" fill="${t.subtle}">PERSONA / BUCKET</text>`,
    `<text x="${barX}" y="81" font-family="${FONT_SANS}" font-size="10" font-weight="700" letter-spacing="0.8" fill="${t.subtle}">FINDINGS BY SEVERITY</text>`,
    ...sevLegend,
    `<line x1="24" y1="92" x2="${W - 24}" y2="92" stroke="${t.border}" stroke-width="1"/>`,
    ...rowParts,
    `</svg>`,
  ].join('\n');
}

/**
 * 4. Buckets -> Organizational Risk Exposure Flow SVG (920x390)
 */
function renderOrgRiskExposureSvg(report, themeName = 'light') {
  const t = getTheme(themeName);
  const W = 920;
  const H = 390;
  const buckets = Array.isArray(report.buckets) ? report.buckets : [];
  const orgRisks = Array.isArray(report.orgRisks) ? report.orgRisks : [];

  const leftX = 28;
  const leftW = 248;
  const leftH = 56;
  const leftY = (idx) => 88 + idx * 70;

  const rightX = 612;
  const rightW = 280;
  const rightH = 48;
  const rightY = (idx) => 82 + idx * 58;

  const bucketPos = new Map();
  const leftNodes = [];
  buckets.forEach((b, idx) => {
    const y = leftY(idx);
    const col = t.buckets[b.id] || t.accent;
    bucketPos.set(b.id, { x: leftX + leftW, y: y + leftH / 2, col });
    leftNodes.push(
      `<rect x="${leftX}" y="${y}" width="${leftW}" height="${leftH}" rx="12" fill="${t.card}" stroke="${t.border}" stroke-width="1.2"/>` +
      `<rect x="${leftX}" y="${y}" width="7" height="${leftH}" rx="3.5" fill="${col}"/>` +
      `<text x="${leftX + 18}" y="${y + 24}" font-family="${FONT_SANS}" font-size="12.5" font-weight="700" fill="${t.ink}">${escapeXml(b.label)}</text>` +
      `<text x="${leftX + 18}" y="${y + 42}" font-family="${FONT_MONO}" font-size="10.5" fill="${t.muted}">${b.counts.total} finding(s) · Score ${b.readinessScore}/100</text>`
    );
  });

  const maxFlow = Math.max(
    1,
    ...orgRisks.flatMap((r) => Object.values(r.byBucket || {}))
  );

  const ribbons = [];
  const rightNodes = [];
  orgRisks.forEach((r, rIdx) => {
    const ry = rightY(rIdx);
    const rMidY = ry + rightH / 2;
    const pc = postureColors(r.posture, t);

    for (const [bId, count] of Object.entries(r.byBucket || {})) {
      if (!count || count <= 0) continue;
      const src = bucketPos.get(bId);
      if (!src) continue;
      const strokeW = Math.max(2.5, Math.min(18, (count / maxFlow) * 16));
      const c1x = src.x + 140;
      const c2x = rightX - 140;
      ribbons.push(
        `<path d="M ${src.x} ${src.y} C ${c1x} ${src.y}, ${c2x} ${rMidY}, ${rightX} ${rMidY}" fill="none" stroke="${src.col}" stroke-opacity="0.45" stroke-width="${strokeW.toFixed(1)}" stroke-linecap="round"/>`
      );
    }

    rightNodes.push(
      `<rect x="${rightX}" y="${ry}" width="${rightW}" height="${rightH}" rx="12" fill="${t.card}" stroke="${t.border}" stroke-width="1.2"/>` +
      `<text x="${rightX + 14}" y="${ry + 21}" font-family="${FONT_SANS}" font-size="12" font-weight="700" fill="${t.ink}">${escapeXml(r.label)}</text>` +
      `<text x="${rightX + 14}" y="${ry + 38}" font-family="${FONT_MONO}" font-size="10" fill="${t.muted}">${r.counts.total} linked · exposure ${r.exposureWeight}</text>` +
      `<rect x="${rightX + rightW - 84}" y="${ry + 13}" width="72" height="22" rx="11" fill="${pc.bg}"/>` +
      `<text x="${rightX + rightW - 48}" y="${ry + 28}" text-anchor="middle" font-family="${FONT_SANS}" font-size="10" font-weight="700" fill="${pc.fg}">${escapeXml(r.posture)}</text>`
    );
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Findings to Organizational Risk Exposure Flow">`,
    `<rect width="${W}" height="${H}" rx="18" fill="${t.bg}" stroke="${t.border}" stroke-width="1.5"/>`,
    `<text x="28" y="34" font-family="${FONT_SANS}" font-size="17" font-weight="800" fill="${t.ink}">Application &amp; Organizational Risk Exposure Map</text>`,
    `<text x="28" y="53" font-family="${FONT_SANS}" font-size="11.5" fill="${t.muted}">Maps Crew findings from 4 engineering/product buckets onto concrete organizational business risks.</text>`,
    `<text x="${leftX}" y="74" font-family="${FONT_SANS}" font-size="10" font-weight="700" letter-spacing="0.8" fill="${t.subtle}">4 CREW FINDING BUCKETS</text>`,
    `<text x="${rightX}" y="74" font-family="${FONT_SANS}" font-size="10" font-weight="700" letter-spacing="0.8" fill="${t.subtle}">ORGANIZATIONAL RISK EXPOSURE</text>`,
    ...ribbons,
    ...leftNodes,
    ...rightNodes,
    `</svg>`,
  ].join('\n');
}

/**
 * Render all 4 executive SVG charts as `{ filename: svgString }`.
 */
function renderExecutiveSvgBundle(report, themeName = 'light') {
  return {
    'risk-scorecard.svg': renderExecutiveScorecardSvg(report, themeName),
    'risk-matrix.svg': renderRiskMatrixSvg(report, themeName),
    'source-attribution.svg': renderSourceAttributionSvg(report, themeName),
    'org-risk-map.svg': renderOrgRiskExposureSvg(report, themeName),
  };
}

/**
 * Render an executive-ready Markdown report with embedded SVG links (when
 * `assetsRelDir` is provided), native Mermaid charts, 4-bucket finding groups
 * with explicit persona source attribution, and Built with The Crew badge.
 */
function renderExecutiveMarkdownReport(report, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const assetsRelDir = typeof opts.assetsRelDir === 'string' && opts.assetsRelDir.trim()
    ? opts.assetsRelDir.replace(/(?<!\/)\/+$/, '')
    : null;

  const c = report.severityCounts || { critical: 0, high: 0, medium: 0, low: 0, total: 0, corroborated: 0 };
  const lines = [
    `# ${report.title}`,
    '',
    `> **Readiness Score:** \`${report.readinessScore}/100\` (**Grade ${report.riskGrade}** · **${report.overallPosture}**) · **Total Findings:** ${c.total} (${c.critical} Critical, ${c.high} High, ${c.medium} Medium, ${c.low} Low) · **Corroborated (2+ Agents):** ${c.corroborated} · **Crew Agents:** ${report.agentCount}`,
    '',
    '## Executive Risk Visualizations',
    '',
  ];

  if (assetsRelDir) {
    lines.push(
      `![Executive Risk Scorecard](${assetsRelDir}/risk-scorecard.svg)`,
      '',
      `![Risk Exposure Matrix](${assetsRelDir}/risk-matrix.svg)`,
      '',
      `![Application & Organizational Risk Exposure Map](${assetsRelDir}/org-risk-map.svg)`,
      '',
      `![Crew Persona Source Attribution](${assetsRelDir}/source-attribution.svg)`,
      ''
    );
  } else {
    // Native Mermaid fallback when written as a single standalone Markdown file
    const activeBuckets = (report.buckets || []).filter((b) => b.counts.total > 0);
    if (activeBuckets.length > 0) {
      lines.push('```mermaid', 'pie showData', '    title Findings by Executive Bucket');
      for (const b of activeBuckets) {
        lines.push(`    "${b.label}" : ${b.counts.total}`);
      }
      lines.push('```', '');
    }
  }

  lines.push(
    '## Organizational Risk Exposure Summary',
    '',
    '| Business / Org Risk | Posture | Findings | Critical | High | Medium | Low | Business Impact |',
    '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |'
  );
  for (const r of report.orgRisks || []) {
    lines.push(
      `| **${r.label}** | ${r.posture} | ${r.counts.total} | ${r.counts.critical} | ${r.counts.high} | ${r.counts.medium} | ${r.counts.low} | ${r.businessImpact} |`
    );
  }
  lines.push('');

  lines.push(
    '## Executive Bucket Summary',
    '',
    '| Bucket | Readiness | Posture | Total | Crit / High / Med / Low | Contributing Crew Agents |',
    '| :--- | :---: | :--- | :---: | :---: | :--- |'
  );
  for (const b of report.buckets || []) {
    const bc = b.counts;
    const sources = b.sources && b.sources.length > 0 ? b.sources.join(', ') : '—';
    lines.push(
      `| **${b.label}** | ${b.readinessScore}/100 | ${b.posture} | ${bc.total} | ${bc.critical} / ${bc.high} / ${bc.medium} / ${bc.low} | ${sources} |`
    );
  }
  lines.push('');

  lines.push('## Findings by Bucket (with Source Attribution)', '');
  for (const b of report.buckets || []) {
    const bFindings = (report.findings || []).filter((f) => f.bucket === b.id);
    lines.push(`### ${b.label} (${bFindings.length})`, '');
    if (bFindings.length === 0) {
      lines.push('_No findings reported in this bucket._', '');
      continue;
    }
    lines.push('| ID | Severity | Source Agent(s) | Org Risk | Finding | Location | Recommended Fix |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const f of bFindings) {
      const src = (f.sources || []).map((s) => `**${typeof s === 'string' ? s : s.displayName}**`).join(', ');
      const titleCell = f.evidence ? `**${f.title}** — ${f.evidence}` : `**${f.title}**`;
      const fixCell = f.recommendation || '—';
      lines.push(
        `| \`${f.id}\` | \`${f.severity.toUpperCase()}\` | ${src} | \`${f.orgRisk}\` | ${titleCell.replace(/\|/g, '\\|')} | \`${f.location.replace(/\|/g, '\\|')}\` | ${fixCell.replace(/\|/g, '\\|')} |`
      );
    }
    lines.push('');
  }

  lines.push(
    '## Crew Agent Coverage & Attribution',
    '',
    '| Crew Persona | Primary Bucket | Total Findings | Critical | High | Medium | Low | Corroborated |',
    '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :---: |'
  );
  for (const a of report.agentAttribution || []) {
    const ac = a.counts;
    lines.push(
      `| **${a.displayName}** | ${a.primaryBucket} | ${ac.total} | ${ac.critical} | ${ac.high} | ${ac.medium} | ${ac.low} | ${a.corroboratedCount} |`
    );
  }
  lines.push('', '---', '', report.provenanceBadge || '', '');
  return lines.join('\n');
}

/**
 * Render a single self-contained, offline, print-to-PDF-ready HTML Executive
 * Briefing with all 4 inline SVG charts, zero external scripts/CDNs, and
 * adaptive light/dark theme styling.
 */
function renderExecutiveHtmlReport(report, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const theme = String(opts.theme || 'light').toLowerCase() === 'dark' ? 'dark' : 'light';
  const t = getTheme(theme);
  const svgs = renderExecutiveSvgBundle(report, theme);
  const c = report.severityCounts || { critical: 0, high: 0, medium: 0, low: 0, total: 0, corroborated: 0 };

  const bucketSections = (report.buckets || []).map((b) => {
    const bFindings = (report.findings || []).filter((f) => f.bucket === b.id);
    const rows = bFindings.length === 0
      ? `<p class="empty">No findings reported in this bucket.</p>`
      : `<table><thead><tr><th>ID</th><th>Severity</th><th>Source Agent(s)</th><th>Org Risk</th><th>Finding &amp; Evidence</th><th>Location</th><th>Recommended Action</th></tr></thead><tbody>${bFindings
          .map((f) => {
            const srcBadges = (f.sources || [])
              .map((s) => `<span class="pill source">${escapeXml(typeof s === 'string' ? s : s.displayName)}</span>`)
              .join(' ');
            const sevCol = severityColor(f.severity, t);
            return `<tr><td><code>${escapeXml(f.id)}</code></td><td><span class="pill sev" style="border-color:${sevCol};color:${sevCol}">${escapeXml(f.severity.toUpperCase())}</span></td><td>${srcBadges}</td><td><code>${escapeXml(f.orgRisk)}</code></td><td><strong>${escapeXml(f.title)}</strong>${f.evidence ? `<div class="muted">${escapeXml(f.evidence)}</div>` : ''}</td><td><code>${escapeXml(f.location)}</code></td><td>${escapeXml(f.recommendation || '—')}</td></tr>`;
          })
          .join('')}</tbody></table>`;

    return `<section class="card"><h2>${escapeXml(b.label)} <span class="badge">${bFindings.length}</span></h2><p class="muted">${escapeXml(b.description || '')}</p>${rows}</section>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeXml(report.title || 'Crew Executive Audit Report')}</title>
<style>
  :root { color-scheme: ${theme}; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px 20px; background: ${t.bg}; color: ${t.ink}; font-family: ${FONT_SANS}; line-height: 1.5; }
  .wrap { max-width: 1000px; margin: 0 auto; display: flex; flex-direction: column; gap: 20px; }
  header.hero { background: ${t.card}; border: 1px solid ${t.border}; border-radius: 16px; padding: 24px 28px; }
  header.hero h1 { margin: 0 0 6px; font-size: 24px; letter-spacing: -0.02em; }
  .meta { color: ${t.muted}; font-size: 13px; }
  .chart-card { background: ${t.card}; border: 1px solid ${t.border}; border-radius: 16px; padding: 14px; overflow-x: auto; }
  .chart-card svg { display: block; width: 100%; height: auto; }
  section.card { background: ${t.card}; border: 1px solid ${t.border}; border-radius: 16px; padding: 20px 24px; }
  section.card h2 { margin: 0 0 6px; font-size: 18px; display: flex; align-items: center; gap: 8px; }
  .badge { font-family: ${FONT_MONO}; font-size: 12px; background: ${t.surface}; border: 1px solid ${t.border}; border-radius: 999px; padding: 2px 10px; color: ${t.ink}; }
  .muted { color: ${t.muted}; font-size: 12.5px; margin-top: 2px; }
  .empty { color: ${t.muted}; font-style: italic; font-size: 13px; }
  table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 12.5px; }
  th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid ${t.border}; vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: ${t.muted}; }
  code { font-family: ${FONT_MONO}; font-size: 11.5px; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; border: 1px solid ${t.border}; white-space: nowrap; }
  .pill.source { background: ${t.surface}; color: ${t.ink}; }
  footer { text-align: center; color: ${t.muted}; font-size: 12px; padding: 8px 0 24px; }
  @media print { body { background: #FFFFFF; padding: 0; } .card, .chart-card, header.hero { break-inside: avoid; } }
</style>
</head>
<body>
<div class="wrap">
  <header class="hero">
    <h1>${escapeXml(report.title || 'Crew Executive Audit Report')}</h1>
    <div class="meta">Readiness Score: <strong>${report.readinessScore}/100 (Grade ${escapeXml(report.riskGrade)} · ${escapeXml(report.overallPosture)})</strong> · ${c.total} finding(s) across ${report.agentCount} Crew specialist(s) · Target: <code>${escapeXml(report.target || '.')}</code></div>
  </header>
  <div class="chart-card">${svgs['risk-scorecard.svg']}</div>
  <div class="chart-card">${svgs['risk-matrix.svg']}</div>
  <div class="chart-card">${svgs['org-risk-map.svg']}</div>
  <div class="chart-card">${svgs['source-attribution.svg']}</div>
  ${bucketSections}
  <footer>Built with The Crew · Generated by CrewFlashMob Executive Audit Aggregator</footer>
</div>
</body>
</html>
`;
}

module.exports = {
  THEMES,
  escapeXml,
  renderExecutiveScorecardSvg,
  renderRiskMatrixSvg,
  renderSourceAttributionSvg,
  renderOrgRiskExposureSvg,
  renderExecutiveSvgBundle,
  renderExecutiveMarkdownReport,
  renderExecutiveHtmlReport,
};
