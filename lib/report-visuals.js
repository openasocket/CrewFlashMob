'use strict';
/**
 * Zero-dependency Executive Visualization, Markdown & Offline HTML Briefing
 * Generator for CrewFlashMob Full-Crew Audit Reports.
 *
 * Produces 7 crisp pure-SVG executive charts (+ an 8th diverging delta surface
 * chart `risk-surface-delta.svg` automatically when baseline comparison data is
 * present; Gallery Daylight light & Studio Espresso dark themes, WCAG AA
 * contrast, zero external fonts/CDNs):
 *   1. `risk-scorecard.svg`       — Readiness Gauge (0–100 / Grade A–F) + 4-Bucket Breakdown
 *   2. `corroboration-matrix.svg` — Agent x Finding Corroboration Dot-Matrix & Multipliers
 *   3. `risk-surface.svg`         — 2D Gaussian Topographic Contour Risk Surface Z(x, y)
 *   4. `remediation-roi.svg`      — Before/After 5-Axis Polar Risk Envelope & Top-K ROI
 *   5. `risk-matrix.svg`          — Likelihood x Organizational Impact Risk Heatmap
 *   6. `org-risk-map.svg`         — 4 Buckets -> 5 Organizational Risk Exposure Flow
 *   7. `source-attribution.svg`   — Crew Persona Source Attribution & Severity Stacks
 *   8. `risk-surface-delta.svg`   — Diverging 2D Gaussian Delta Risk Surface ΔZ(x, y) (on `--baseline` compare)
 *
 * Also renders:
 *   - `renderExecutiveMarkdownReport(report, options)` (`renderMarkdownReport`) — GitHub/Maestro-ready Markdown
 *   - `renderExecutiveHtmlReport(report, options)` (`renderHtmlReport`)         — Standalone offline print-to-PDF HTML
 */

const {
  EXECUTIVE_BUCKETS,
  ORG_RISK_CATEGORIES,
  evaluateRiskSurfaceGrid,
  evaluateRiskSurfaceDeltaGrid,
  buildBaselineRiskSurfaceDelta,
  computeReadinessMetrics,
  buildWaveExecutionSummary,
  buildExecutiveSummary,
} = require('./report-aggregate');
const { buildMasteryDebrief, renderDebriefHtmlSection, renderDebriefMarkdown } = require('./mastery-debrief');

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
    sevHigh: '#B45309',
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
    topoRamp: Object.freeze(['#FAF6EE', '#F5E8CE', '#F4C993', '#E88D5E', '#CA4B31', '#991B1B']),
    contourStroke: '#6B2118',
    deltaReducedRamp: Object.freeze(['#E6F7F0', '#B3E8D4', '#65CEAA', '#209E77', '#0F6B54']),
    deltaReducedStroke: '#0A5240',
    deltaNewRamp: Object.freeze(['#FEF0EC', '#FBCFC2', '#F39478', '#DC4D32', '#991B1B']),
    deltaNewStroke: '#7F1D1D',
    deltaZeroStroke: '#9E9386',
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
    sevCritical: '#FCA5A5',
    sevHigh: '#F59E0B',
    sevMedium: '#60A5FA',
    sevLow: '#34D399',
    sevCriticalBg: '#3B1414',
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
    topoRamp: Object.freeze(['#1D1815', '#2B2219', '#4A311B', '#7C361C', '#B43E24', '#EF4444']),
    contourStroke: '#FDE68A',
    deltaReducedRamp: Object.freeze(['#112821', '#144235', '#13664F', '#10946E', '#34D399']),
    deltaReducedStroke: '#6EE7B7',
    deltaNewRamp: Object.freeze(['#2B1615', '#4B201A', '#7C291D', '#BD3523', '#F87171']),
    deltaNewStroke: '#FDE68A',
    deltaZeroStroke: '#6B6056',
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

function escapeMdCell(str) {
  return String(str ?? '').split('|').join('\\|');
}

function formatBytesHuman(rawBytes) {
  const bytes = Math.max(0, Math.floor(Number(rawBytes) || 0));
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB (${bytes} B)`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB (${bytes} B)`;
}

const SCALE_TIER_LABELS = Object.freeze({
  micro: 'Micro App',
  small: 'Small App',
  medium: 'Medium App',
  large: 'Large App',
  monorepo: 'Monorepo',
});

const DATA_SENSITIVITY_LABELS = Object.freeze({
  regulated: 'Regulated',
  sensitive: 'Sensitive',
  internal: 'Internal',
  none: 'None',
});

const DEPLOYMENT_EXPOSURE_LABELS = Object.freeze({
  public_network: 'Public Network',
  local_loopback: 'Local Loopback',
  cli_library: 'CLI / Library',
  static_client: 'Static Client',
});

function formatBytesBinaryCompact(rawBytes) {
  const bytes = Math.max(0, Math.floor(Number(rawBytes) || 0));
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatScaleFactorBudget(rawFactor) {
  const sf = Number.isFinite(Number(rawFactor)) && Number(rawFactor) > 0 ? Number(rawFactor) : 1;
  const rounded = Math.round(sf * 100) / 100;
  return Number.isInteger(rounded * 10) ? rounded.toFixed(1) : rounded.toFixed(2);
}

function describeApplicationProfile(report) {
  const src = report && typeof report === 'object' ? report : {};
  const prof = src.applicationProfile && typeof src.applicationProfile === 'object' ? src.applicationProfile : null;
  const scoringModel = String(src.scoringModel || 'contextual-risk-v2');
  const tierKey = String((prof && prof.scaleTier) || 'small').toLowerCase();
  const tierLabel = SCALE_TIER_LABELS[tierKey] || 'Small App';
  const totalFiles = Math.max(0, Math.floor(Number(prof && prof.totalFiles) || 0));
  const totalBytes = Math.max(0, Math.floor(Number(prof && prof.totalBytes) || 0));
  const scaleFactorStr = formatScaleFactorBudget(prof && prof.scaleFactor);
  const scaleParts = [tierLabel];
  if (totalFiles > 0) {
    scaleParts.push(`${totalFiles} file${totalFiles === 1 ? '' : 's'}`);
    if (totalBytes > 0) scaleParts.push(formatBytesBinaryCompact(totalBytes));
  }
  scaleParts.push(`${scaleFactorStr}× scale budget`);
  const scaleSummary = scaleParts.join(' · ');

  const ds = prof && prof.dataSensitivity && typeof prof.dataSensitivity === 'object' ? prof.dataSensitivity : {};
  const sensKey = String(ds.level || 'none').toLowerCase();
  const sensitivityLabel = DATA_SENSITIVITY_LABELS[sensKey] || 'None';
  const topSignals = Array.isArray(ds.signals)
    ? ds.signals.map((s) => String(s || '').trim()).filter(Boolean).slice(0, 4)
    : [];

  const expKey = String((prof && prof.deploymentExposure) || 'cli_library').toLowerCase();
  const exposureLabel = DEPLOYMENT_EXPOSURE_LABELS[expKey] || 'CLI / Library';

  const gc = src.gradeCeiling && typeof src.gradeCeiling === 'object' ? src.gradeCeiling : null;
  const ceilingReason =
    gc && gc.applied && typeof gc.reason === 'string' && gc.reason.trim()
      ? gc.reason.trim()
      : typeof src.gradeCeilingReason === 'string' && src.gradeCeilingReason.trim()
        ? src.gradeCeilingReason.trim()
        : '';
  const ceilingApplied = Boolean((gc && gc.applied) || ceilingReason);

  return {
    scoringModel,
    tierLabel,
    scaleFactorStr,
    scaleSummary,
    sensitivityLabel,
    topSignals,
    exposureLabel,
    ceilingApplied,
    ceilingReason,
    maxGrade: gc && gc.maxGrade ? String(gc.maxGrade) : null,
    maxScore: gc && Number.isFinite(Number(gc.maxScore)) ? Number(gc.maxScore) : null,
  };
}

function formatFindingScoringTooltip(finding) {
  const f = finding && typeof finding === 'object' ? finding : {};
  const sc = f.scoringContext && typeof f.scoringContext === 'object' ? f.scoringContext : {};
  const activation = String(sc.activation || f.activation || 'default').toLowerCase();
  const actMult = Number.isFinite(Number(sc.activationMultiplier))
    ? Number(sc.activationMultiplier)
    : activation === 'non_runtime'
      ? 0.1
      : activation === 'opt_in'
        ? 0.25
        : activation === 'conditional'
          ? 0.55
          : 1;
  const sensitivity = String(sc.sensitivity || f.sensitivity || 'internal').toLowerCase();
  const sensMult = Number.isFinite(Number(sc.sensitivityMultiplier))
    ? Number(sc.sensitivityMultiplier)
    : sensitivity === 'regulated'
      ? 1.45
      : sensitivity === 'sensitive'
        ? 1.25
        : sensitivity === 'none'
          ? 0.65
          : 1;
  const baseWeight = Number.isFinite(Number(sc.baseWeight)) ? Number(sc.baseWeight) : null;
  const impLik = Number.isFinite(Number(sc.impactLikelihoodMultiplier))
    ? Number(sc.impactLikelihoodMultiplier)
    : null;
  const evTier = String(
    sc.evidenceTier ||
      (f.adversarialVerification && f.adversarialVerification.verdict) ||
      (f.corroborated ? 'corroborated' : 'single_unverified')
  );
  const evMult = Number.isFinite(Number(sc.evidenceMultiplier))
    ? Number(sc.evidenceMultiplier)
    : evTier === 'disputed'
      ? 0.45
      : evTier === 'false_positive'
        ? 0
        : evTier === 'confirmed' || evTier === 'corroborated'
          ? 1.1
          : 0.85;
  const blastMult = Number.isFinite(Number(sc.blastMultiplier)) ? Number(sc.blastMultiplier) : 1;
  const fanIn = Math.max(0, Math.floor(Number(sc.fanIn ?? f.fanIn) || 0));
  const patMult = Number.isFinite(Number(sc.patternMultiplier)) ? Number(sc.patternMultiplier) : 1;
  const rankMult = Number.isFinite(Number(sc.rankMultiplier)) ? Number(sc.rankMultiplier) : 1;
  const effPen = Number.isFinite(Number(sc.effectivePenalty))
    ? Number(sc.effectivePenalty)
    : Number.isFinite(Number(f.contextualPenalty))
      ? Number(f.contextualPenalty)
      : null;

  const parts = [];
  if (effPen !== null) parts.push(`effectivePenalty=${effPen.toFixed(2)}`);
  if (baseWeight !== null) parts.push(`base=${baseWeight}`);
  if (impLik !== null) parts.push(`impact×lik=${impLik.toFixed(2)}×`);
  parts.push(`activation=${activation} (${actMult.toFixed(2)}×)`);
  parts.push(`sensitivity=${sensitivity} (${sensMult.toFixed(2)}×)`);
  parts.push(`evidence=${evTier} (${evMult.toFixed(2)}×)`);
  parts.push(`blast=${blastMult.toFixed(2)}× (fanIn=${fanIn})`);
  if (patMult !== 1) parts.push(`pattern=${patMult.toFixed(2)}×`);
  if (rankMult !== 1) parts.push(`rank=${rankMult.toFixed(2)}×`);
  return `scoringContext: ${parts.join(' · ')}`;
}

function buildFindingContextPills(finding, themeName = 'light') {
  const f = finding && typeof finding === 'object' ? finding : {};
  const sc = f.scoringContext && typeof f.scoringContext === 'object' ? f.scoringContext : {};
  const isDark = String(themeName || 'light').toLowerCase() === 'dark';
  const t = getTheme(themeName);

  const activation = String(sc.activation || f.activation || 'default').toLowerCase();
  const actMult = Number.isFinite(Number(sc.activationMultiplier))
    ? Number(sc.activationMultiplier)
    : activation === 'non_runtime'
      ? 0.1
      : activation === 'opt_in'
        ? 0.25
        : activation === 'conditional'
          ? 0.55
          : 1;
  const sensitivity = String(sc.sensitivity || f.sensitivity || 'internal').toLowerCase();
  const sensMult = Number.isFinite(Number(sc.sensitivityMultiplier))
    ? Number(sc.sensitivityMultiplier)
    : sensitivity === 'regulated'
      ? 1.45
      : sensitivity === 'sensitive'
        ? 1.25
        : sensitivity === 'none'
          ? 0.65
          : 1;
  const verdict = String(
    (f.adversarialVerification && f.adversarialVerification.verdict) || sc.evidenceTier || ''
  ).toLowerCase();
  const evMult = Number.isFinite(Number(sc.evidenceMultiplier))
    ? Number(sc.evidenceMultiplier)
    : verdict === 'disputed'
      ? 0.45
      : 1;

  // WCAG AA >= 5.3:1 contrast in both light (#FFFFFF card) and dark (#1D1815 card)
  const amberFg = isDark ? t.sevHigh : '#92400E';
  const tooltip = formatFindingScoringTooltip(f);
  const pills = [];

  if (activation === 'opt_in') {
    pills.push({
      kind: 'opt_in',
      label: `Opt-In · ${actMult.toFixed(2)}×`,
      fg: t.sevMedium,
      bg: t.sevMediumBg,
      border: t.sevMedium,
      tooltip,
    });
  } else if (activation === 'conditional') {
    pills.push({
      kind: 'conditional',
      label: `Conditional · ${actMult.toFixed(2)}×`,
      fg: amberFg,
      bg: t.sevHighBg,
      border: amberFg,
      tooltip,
    });
  } else if (activation === 'non_runtime') {
    pills.push({
      kind: 'non_runtime',
      label: `Non-Runtime · ${actMult.toFixed(2)}×`,
      fg: t.muted,
      bg: t.surface,
      border: t.border,
      tooltip,
    });
  }

  if (verdict === 'disputed') {
    pills.push({
      kind: 'disputed',
      label: `Disputed · ${evMult.toFixed(2)}×`,
      fg: amberFg,
      bg: t.sevHighBg,
      border: amberFg,
      tooltip,
    });
  }

  if (sensitivity === 'regulated' || sensitivity === 'sensitive') {
    pills.push({
      kind: 'sensitive_data',
      label: `Sensitive Data · ${sensMult.toFixed(2)}×`,
      fg: t.sevCritical,
      bg: t.sevCriticalBg,
      border: t.sevCritical,
      tooltip,
    });
  }

  return pills;
}

function postureColors(posture, t) {
  const p = String(posture || '').toLowerCase();
  if (p.includes('critical')) return { fg: t.sevCritical, bg: t.sevCriticalBg };
  if (p.includes('unscored') || p.includes('withheld') || p.includes('provisional') || p.includes('high')) {
    return { fg: t.sevHigh, bg: t.sevHighBg };
  }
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
 * Ensure rendered Readiness Index, severity counts, 4-bucket scores, org risks,
 * wave execution overview, and 4-vector executive summary are always connected
 * to `report.findings` (defensive guard if a caller mutated `report.findings`
 * or constructed a partial report object).
 */
function ensureVisualReportConsistent(report, options = {}) {
  const src = report && typeof report === 'object' ? report : {};
  const opts = options && typeof options === 'object' ? options : {};
  const findings = Array.isArray(src.findings) ? src.findings : [];
  const cov = src.coverage && src.coverage.available === true ? src.coverage : null;
  const scoringCtx = {
    ...(opts.scoringContext && typeof opts.scoringContext === 'object' ? opts.scoringContext : {}),
    ...(src.applicationProfile ? { applicationProfile: src.applicationProfile } : {}),
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    ...(opts.graphIndex ? { graphIndex: opts.graphIndex } : {}),
    ...(opts.stage0 || (src.funnel && src.funnel.stage0)
      ? { stage0: opts.stage0 || (src.funnel && src.funnel.stage0) }
      : {}),
  };
  const probeFindings = findings.map((f) =>
    f && typeof f === 'object'
      ? {
          ...f,
          ...(f.scoringContext ? { scoringContext: { ...f.scoringContext } } : {}),
        }
      : f
  );
  const computed = computeReadinessMetrics(probeFindings, cov, scoringCtx);

  const rawBucketTotal = Array.isArray(src.buckets)
    ? src.buckets.reduce((s, b) => s + Number((b && b.counts && b.counts.total) || 0), 0)
    : -1;
  const isSuppressed = src.headlineScoreSuppressed === true || src.readinessScore === null;
  const suppressBuckets = (list) =>
    Array.isArray(list)
      ? list.map((b) => ({
          ...b,
          readinessScore: null,
          posture: 'UNSCORED',
        }))
      : list;
  const suppressOrgRisks = (list) =>
    Array.isArray(list)
      ? list.map((r) => ({
          ...r,
          posture: 'UNSCORED',
        }))
      : list;
  const needsSync =
    (!isSuppressed && (!Number.isFinite(src.readinessScore) || src.readinessScore !== computed.readinessScore || src.riskGrade !== computed.riskGrade)) ||
    !src.severityCounts ||
    Number(src.severityCounts.total) !== computed.severityCounts.total ||
    Number(src.severityCounts.critical) !== computed.severityCounts.critical ||
    Number(src.severityCounts.high) !== computed.severityCounts.high ||
    Number(src.severityCounts.medium) !== computed.severityCounts.medium ||
    Number(src.severityCounts.low) !== computed.severityCounts.low ||
    rawBucketTotal !== computed.severityCounts.total;

  const mergedFindings = findings.map((orig, idx) => {
    if (!orig || typeof orig !== 'object') return orig;
    const probed = probeFindings[idx];
    if (!probed || typeof probed !== 'object') return orig;
    return {
      ...orig,
      activation: orig.activation || probed.activation,
      sensitivity: orig.sensitivity || probed.sensitivity,
      contextualPenalty:
        typeof orig.contextualPenalty === 'number' ? orig.contextualPenalty : probed.contextualPenalty,
      scoringContext: orig.scoringContext || probed.scoringContext,
    };
  });

  const synced = needsSync
    ? {
        ...src,
        scoringModel: computed.scoringModel,
        applicationProfile: src.applicationProfile || computed.applicationProfile,
        gradeCeiling: computed.gradeCeiling,
        gradeCeilingReason: computed.gradeCeilingReason,
        totalPenalty: computed.totalPenalty,
        rawPenalty: computed.rawPenalty,
        readinessScore: isSuppressed ? null : computed.readinessScore,
        ...(isSuppressed ? { headlineScoreSuppressed: true } : {}),
        ...(!isSuppressed && Object.prototype.hasOwnProperty.call(src, 'overallRiskScore')
          ? { overallRiskScore: Math.round((100 - computed.readinessScore) * 100) / 100 }
          : {}),
        riskGrade: isSuppressed ? 'UNSCORED' : computed.riskGrade,
        basePosture: isSuppressed ? 'UNSCORED' : computed.basePosture,
        overallPosture: isSuppressed
          ? (src.overallPosture || 'UNSCORED — INCOMPLETE EXECUTION / VERIFICATION EVIDENCE')
          : computed.overallPosture,
        severityCounts: computed.severityCounts,
        buckets: isSuppressed ? suppressBuckets(computed.buckets) : computed.buckets,
        orgRisks: isSuppressed ? suppressOrgRisks(computed.orgRisks) : computed.orgRisks,
        findings: probeFindings,
      }
    : {
        ...src,
        scoringModel: src.scoringModel || computed.scoringModel,
        applicationProfile: src.applicationProfile || computed.applicationProfile,
        gradeCeiling: src.gradeCeiling || computed.gradeCeiling,
        gradeCeilingReason:
          src.gradeCeilingReason !== undefined ? src.gradeCeilingReason : computed.gradeCeilingReason,
        ...(isSuppressed
          ? {
              headlineScoreSuppressed: true,
              readinessScore: null,
              riskGrade: 'UNSCORED',
              basePosture: 'UNSCORED',
              overallPosture: src.overallPosture || 'UNSCORED — INCOMPLETE EXECUTION / VERIFICATION EVIDENCE',
              buckets: suppressBuckets(src.buckets || computed.buckets),
              orgRisks: suppressOrgRisks(src.orgRisks || computed.orgRisks),
            }
          : {}),
        findings: mergedFindings,
      };

  if (
    synced.riskSurface &&
    synced.riskSurface.remediationRoi &&
    (isSuppressed || (needsSync && Array.isArray(synced.riskSurface.remediationRoi.topFixes)))
  ) {
    if (isSuppressed) {
      synced.riskSurface = {
        ...synced.riskSurface,
        remediationRoi: {
          ...synced.riskSurface.remediationRoi,
          projectedReadinessScore: null,
          projectedRiskGrade: 'UNSCORED',
          projectedPosture: 'UNSCORED',
        },
      };
    } else {
      const topFixIds = new Set(
        synced.riskSurface.remediationRoi.topFixes.map((tf) => tf && tf.id).filter(Boolean)
      );
      const remFindings = probeFindings
        .filter((f) => !topFixIds.has(f && f.id))
        .map((f) => ({
          ...f,
          ...(f.scoringContext ? { scoringContext: { ...f.scoringContext } } : {}),
        }));
      const proj = computeReadinessMetrics(remFindings, cov, scoringCtx);
      synced.riskSurface = {
        ...synced.riskSurface,
        remediationRoi: {
          ...synced.riskSurface.remediationRoi,
          projectedReadinessScore: proj.readinessScore,
          projectedRiskGrade: proj.riskGrade,
          projectedPosture: proj.basePosture,
          projectedGradeCeiling: proj.gradeCeiling,
        },
      };
    }
  }

  if (!synced.waveSummary || needsSync) {
    synced.waveSummary = buildWaveExecutionSummary(synced.boards || [], synced.findings || findings, synced.agentAttribution || []);
  }
  if (!synced.executiveSummary || needsSync || opts.executiveSummary !== undefined) {
    synced.executiveSummary = buildExecutiveSummary(
      synced,
      opts.executiveSummary !== undefined
        ? opts.executiveSummary
        : (src.executiveSummary && src.executiveSummary.providedByAgent ? src.executiveSummary : null)
    );
  }
  return synced;
}

/**
 * 1. Executive Risk Scorecard & 4-Bucket Breakdown SVG (920x350)
 */
function renderExecutiveScorecardSvg(rawReport, themeName = 'light') {
  const report = ensureVisualReportConsistent(rawReport);
  const t = getTheme(themeName);
  const W = 920;
  const H = 350;
  const suppressed = report.headlineScoreSuppressed === true || report.readinessScore === null;
  const score = suppressed ? 0 : (Number.isFinite(report.readinessScore) ? report.readinessScore : 100);
  const grade = suppressed ? 'UNSCORED' : (report.riskGrade || 'A');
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
    id: b.id,
    label: b.label,
    counts: { critical: 0, high: 0, medium: 0, low: 0, total: 0 },
    readinessScore: suppressed ? null : 100,
    posture: suppressed ? 'UNSCORED' : 'Healthy',
  }));
  const maxBucketTotal = Math.max(1, ...buckets.map((b) => (b.counts && b.counts.total) || 0));
  const barX = 446;
  const barMaxW = 304;
  const bucketParts = [];
  buckets.forEach((b, idx) => {
    const y = 152 + idx * 44;
    const c = b.counts || { critical: 0, high: 0, medium: 0, low: 0, total: 0 };
    const bCol = t.buckets[b.id] || t.accent;
    const bPosture = suppressed ? 'UNSCORED' : (b.posture || 'Healthy');
    const pc = postureColors(bPosture, t);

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
      `<text x="844" y="${y + 16}" text-anchor="middle" font-family="${FONT_SANS}" font-size="10.5" font-weight="700" fill="${pc.fg}">${escapeXml(bPosture)}</text>`
    );
  });

  const profDesc = describeApplicationProfile(report);
  const ceilingSubtitleNote =
    !suppressed && profDesc.ceilingApplied && profDesc.maxGrade && profDesc.maxScore !== null
      ? ` · Ceiling: Grade ${profDesc.maxGrade} (≤${profDesc.maxScore})`
      : '';
  const subtitle = truncateLabel(
    `${counts.total} finding(s) across ${report.agentCount || 0} Crew agent(s) · Target: ${truncateLabel(report.target || '.', 36)} · ${profDesc.tierLabel} (${profDesc.scaleFactorStr}×)${ceilingSubtitleNote}`,
    126
  );
  const rawPostureStr = String(report.overallPosture || (suppressed ? 'UNSCORED' : 'Low Risk'));
  const pColors = postureColors(suppressed ? 'UNSCORED' : rawPostureStr, t);
  const isProvisionalPosture =
    Boolean(report.coverage && report.coverage.isProvisional) ||
    rawPostureStr.toUpperCase().includes('PROVISIONAL');
  const basePostureUpper = String(
    suppressed ? 'UNSCORED' : (report.basePosture || rawPostureStr.split(' — ')[0] || 'Low Risk')
  ).toUpperCase();
  const cov = report.coverage && report.coverage.available ? report.coverage : null;
  const postureSvgParts =
    isProvisionalPosture || suppressed
      ? [
          `<rect x="${gcx - 96}" y="264" width="192" height="38" rx="12" fill="${pColors.bg}" stroke="${pColors.fg}" stroke-width="1"/>`,
          `<text x="${gcx}" y="279" text-anchor="middle" font-family="${FONT_SANS}" font-size="10.5" font-weight="800" fill="${pColors.fg}">${escapeXml(truncateLabel(basePostureUpper, 24))}</text>`,
          `<text x="${gcx}" y="294" text-anchor="middle" font-family="${FONT_MONO}" font-size="8.5" font-weight="700" fill="${pColors.fg}">${isProvisionalPosture ? 'PROVISIONAL (LOW COVERAGE)' : 'SCORE WITHHELD'}</text>`,
        ]
      : [
          `<rect x="${gcx - 68}" y="270" width="136" height="28" rx="14" fill="${pColors.bg}"/>`,
          `<text x="${gcx}" y="288" text-anchor="middle" font-family="${FONT_SANS}" font-size="11.5" font-weight="700" fill="${pColors.fg}">${escapeXml(rawPostureStr.toUpperCase())}</text>`,
        ];
  if (cov) {
    const tbNote = cov.trustBoundaryTotal > 0 ? ` · TB ${cov.trustBoundaryRead}/${cov.trustBoundaryTotal}` : '';
    postureSvgParts.push(
      `<text x="${gcx}" y="315" text-anchor="middle" font-family="${FONT_MONO}" font-size="8.5" fill="${t.muted}">Coverage: ${cov.byteCoveragePct}% bytes${escapeXml(tbNote)}</text>`
    );
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Crew Executive Risk Scorecard">`,
    `<rect width="${W}" height="${H}" rx="18" fill="${t.bg}" stroke="${t.border}" stroke-width="1.5"/>`,
    `<text x="28" y="34" font-family="${FONT_SANS}" font-size="17" font-weight="800" fill="${t.ink}">${escapeXml(truncateLabel(report.title || 'Crew Executive Audit Scorecard', 66))}</text>`,
    `<text x="28" y="53" font-family="${FONT_SANS}" font-size="11.5" fill="${t.muted}">${escapeXml(subtitle)}</text>`,
    `<rect x="24" y="68" width="216" height="256" rx="14" fill="${t.card}" stroke="${t.border}" stroke-width="1"/>`,
    `<text x="${gcx}" y="94" text-anchor="middle" font-family="${FONT_SANS}" font-size="11" font-weight="700" letter-spacing="0.8" fill="${t.muted}">READINESS INDEX</text>`,
    `<path d="${trackArc}" fill="none" stroke="${t.track}" stroke-width="14" stroke-linecap="round"/>`,
    `<path d="${valueArc}" fill="none" stroke="${gCol}" stroke-width="14" stroke-linecap="round"/>`,
    `<text x="${gcx}" y="${gcy + 4}" text-anchor="middle" font-family="${FONT_MONO}" font-size="${suppressed ? 18 : 40}" font-weight="800" fill="${gCol}">${escapeXml(grade)}</text>`,
    `<text x="${gcx}" y="${gcy + 28}" text-anchor="middle" font-family="${FONT_MONO}" font-size="${suppressed ? 12 : 14}" font-weight="700" fill="${t.ink}">${suppressed ? 'WITHHELD' : `${score} / 100`}</text>`,
    ...postureSvgParts,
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
  const suppressed = report.headlineScoreSuppressed === true || report.readinessScore === null;
  if (topFindings.length === 0) {
    listParts.push(
      `<text x="${panelX + 16}" y="142" font-family="${FONT_SANS}" font-size="12" fill="${t.muted}">${suppressed ? 'No findings recorded — posture UNSCORED pending required evidence.' : 'No findings reported — application posture is healthy.'}</text>`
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

  const suppressed = report.headlineScoreSuppressed === true || report.readinessScore === null;
  const bucketPos = new Map();
  const leftNodes = [];
  buckets.forEach((b, idx) => {
    const y = leftY(idx);
    const col = t.buckets[b.id] || t.accent;
    bucketPos.set(b.id, { x: leftX + leftW, y: y + leftH / 2, col });
    const scoreText =
      suppressed || b.readinessScore === null || b.readinessScore === undefined || !Number.isFinite(Number(b.readinessScore))
        ? 'Score UNSCORED'
        : `Score ${b.readinessScore}/100`;
    leftNodes.push(
      `<rect x="${leftX}" y="${y}" width="${leftW}" height="${leftH}" rx="12" fill="${t.card}" stroke="${t.border}" stroke-width="1.2"/>` +
      `<rect x="${leftX}" y="${y}" width="7" height="${leftH}" rx="3.5" fill="${col}"/>` +
      `<text x="${leftX + 18}" y="${y + 24}" font-family="${FONT_SANS}" font-size="12.5" font-weight="700" fill="${t.ink}">${escapeXml(b.label)}</text>` +
      `<text x="${leftX + 18}" y="${y + 42}" font-family="${FONT_MONO}" font-size="10.5" fill="${t.muted}">${b.counts.total} finding(s) · ${escapeXml(scoreText)}</text>`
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
    const rPosture = suppressed ? 'UNSCORED' : r.posture;
    const pc = postureColors(rPosture, t);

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
      `<text x="${rightX + rightW - 48}" y="${ry + 28}" text-anchor="middle" font-family="${FONT_SANS}" font-size="10" font-weight="700" fill="${pc.fg}">${escapeXml(rPosture)}</text>`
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
 * 5. Agent x Finding Corroboration Dot-Matrix SVG (920 x dynamic height)
 */
function renderCorroborationMatrixSvg(report, themeName = 'light') {
  const t = getTheme(themeName);
  const cor = report.corroboration || { agents: [], rows: [], summary: { totalFindings: 0, corroboratedFindings: 0, crossBucketFindings: 0, maxCorroboration: 0 } };
  const agents = (Array.isArray(cor.agents) ? cor.agents : []).slice(0, 15);
  const rows = (Array.isArray(cor.rows) ? cor.rows : []).slice(0, 14);
  const summary = cor.summary || { totalFindings: rows.length, corroboratedFindings: 0, crossBucketFindings: 0 };

  const W = 920;
  const rowH = 30;
  const headerY = 108;
  const legendRows = Math.max(1, Math.ceil(agents.length / 5));
  const H = Math.max(270, headerY + 14 + Math.max(1, rows.length) * rowH + 34 + legendRows * 16);

  const labelW = 248;
  const matrixX0 = 264;
  const matrixW = 420;
  const colStep = agents.length > 0 ? Math.min(38, Math.floor(matrixW / agents.length)) : 38;
  const matrixStartX = matrixX0 + Math.floor((matrixW - Math.max(1, agents.length) * colStep) / 2) + Math.floor(colStep / 2);

  const colHeaders = [];
  agents.forEach((a, idx) => {
    const cx = matrixStartX + idx * colStep;
    const bCol = t.buckets[a.primaryBucket] || t.accent;
    colHeaders.push(
      `<rect x="${cx - 13}" y="76" width="26" height="20" rx="6" fill="${t.surface}" stroke="${bCol}" stroke-width="1.2"/>` +
      `<text x="${cx}" y="89.5" text-anchor="middle" font-family="${FONT_MONO}" font-size="9.5" font-weight="800" fill="${bCol}">${escapeXml(a.code || 'AG')}</text>`
    );
  });

  const maxMass = Math.max(1, ...rows.map((r) => Number(r.effectiveRiskMass) || 0));
  const rowParts = [];
  if (rows.length === 0) {
    rowParts.push(
      `<text x="460" y="160" text-anchor="middle" font-family="${FONT_SANS}" font-size="13" fill="${t.muted}">No findings recorded — corroboration matrix is clear.</text>`
    );
  } else {
    rows.forEach((r, rIdx) => {
      const y = headerY + 16 + rIdx * rowH;
      const cy = y + 11;
      const sevCol = severityColor(r.severity, t);
      const bCol = t.buckets[r.bucket] || t.accent;
      const hitSet = new Set(Array.isArray(r.agents) ? r.agents : []);

      if (rIdx % 2 === 0) {
        rowParts.push(`<rect x="24" y="${y - 3}" width="${W - 48}" height="${rowH - 2}" rx="6" fill="${t.surface}" fill-opacity="0.55"/>`);
      }

      rowParts.push(
        `<rect x="28" y="${y + 2}" width="4" height="18" rx="2" fill="${sevCol}"/>` +
        `<text x="38" y="${cy + 3.5}" font-family="${FONT_MONO}" font-size="10" font-weight="800" fill="${sevCol}">${escapeXml(r.id)}</text>` +
        `<text x="72" y="${cy + 3.5}" font-family="${FONT_SANS}" font-size="11" font-weight="${r.sourceCount > 1 ? '700' : '500'}" fill="${t.ink}">${escapeXml(truncateLabel(r.title, 26))}</text>`
      );

      // Find leftmost & rightmost hit column for horizontal corroboration connector
      const hitXs = [];
      agents.forEach((a, cIdx) => {
        if (hitSet.has(a.displayName)) {
          hitXs.push(matrixStartX + cIdx * colStep);
        }
      });
      if (hitXs.length >= 2) {
        const lineCol = r.crossBucket ? t.sevCritical : bCol;
        rowParts.push(
          `<line x1="${hitXs[0]}" y1="${cy}" x2="${hitXs[hitXs.length - 1]}" y2="${cy}" stroke="${lineCol}" stroke-width="2.6" stroke-linecap="round"/>`
        );
      }

      agents.forEach((a, cIdx) => {
        const cx = matrixStartX + cIdx * colStep;
        if (hitSet.has(a.displayName)) {
          const aCol = t.buckets[a.primaryBucket] || bCol;
          if (r.crossBucket) {
            rowParts.push(`<circle cx="${cx}" cy="${cy}" r="8.5" fill="none" stroke="${t.ink}" stroke-width="1.2" stroke-dasharray="2.5 2"/>`);
          }
          rowParts.push(`<circle cx="${cx}" cy="${cy}" r="6" fill="${aCol}" stroke="${t.card}" stroke-width="1.3"/>`);
        } else {
          rowParts.push(`<circle cx="${cx}" cy="${cy}" r="3.2" fill="${t.track}"/>`);
        }
      });

      // Corroboration pill + Effective Risk Mass bar
      const pillX = 696;
      const pillLabel = r.crossBucket
        ? `${r.sourceCount}x ★`
        : r.sourceCount > 1
          ? `${r.sourceCount}x`
          : '1x';
      const pillBg = r.crossBucket
        ? t.sevCriticalBg
        : r.sourceCount > 1
          ? t.sevHighBg
          : t.surface;
      const pillFg = r.crossBucket
        ? t.sevCritical
        : r.sourceCount > 1
          ? t.sevHigh
          : t.muted;

      const barX = 752;
      const barMaxW = 94;
      const barW = Math.max(6, Math.round(((Number(r.effectiveRiskMass) || 0) / maxMass) * barMaxW));
      const multText = Number(r.blastMultiplier) > 1
        ? `R=${Number(r.effectiveRiskMass).toFixed(1)}`
        : `R=${Number(r.effectiveRiskMass).toFixed(1)}`;

      rowParts.push(
        `<rect x="${pillX}" y="${cy - 9}" width="46" height="18" rx="9" fill="${pillBg}" stroke="${t.border}" stroke-width="0.8"/>` +
        `<text x="${pillX + 23}" y="${cy + 3.5}" text-anchor="middle" font-family="${FONT_MONO}" font-size="9.5" font-weight="800" fill="${pillFg}">${escapeXml(pillLabel)}</text>` +
        `<rect x="${barX}" y="${cy - 5}" width="${barMaxW}" height="10" rx="5" fill="${t.track}"/>` +
        `<rect x="${barX}" y="${cy - 5}" width="${barW}" height="10" rx="5" fill="${r.sourceCount > 1 ? t.sevCritical : bCol}"/>` +
        `<text x="${barX + barMaxW + 6}" y="${cy + 3.5}" font-family="${FONT_MONO}" font-size="9" font-weight="700" fill="${t.muted}">${escapeXml(multText)}</text>`
      );
    });
  }

  // Compact Agent Code Legend along bottom
  const legendStartY = headerY + 26 + Math.max(1, rows.length) * rowH;
  const legendParts = [
    `<line x1="24" y1="${legendStartY - 12}" x2="${W - 24}" y2="${legendStartY - 12}" stroke="${t.border}" stroke-width="1"/>`,
  ];
  agents.forEach((a, idx) => {
    const col = idx % 5;
    const row = Math.floor(idx / 5);
    const lx = 28 + col * 176;
    const ly = legendStartY + row * 16;
    const bCol = t.buckets[a.primaryBucket] || t.accent;
    legendParts.push(
      `<circle cx="${lx}" cy="${ly - 3}" r="3.5" fill="${bCol}"/>` +
      `<text x="${lx + 8}" y="${ly}" font-family="${FONT_MONO}" font-size="9" font-weight="700" fill="${t.ink}">${escapeXml(a.code)}</text>` +
      `<text x="${lx + 26}" y="${ly}" font-family="${FONT_SANS}" font-size="9" fill="${t.muted}">${escapeXml(truncateLabel(a.displayName, 17))}</text>`
    );
  });

  const subtitle = `${summary.corroboratedFindings || 0} corroborated finding(s) (${summary.crossBucketFindings || 0} cross-bucket ★) across ${agents.length} Crew specialist(s) · Linked dots = independent convergence`;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Agent by Finding Corroboration Matrix">`,
    `<rect width="${W}" height="${H}" rx="18" fill="${t.bg}" stroke="${t.border}" stroke-width="1.5"/>`,
    `<text x="28" y="34" font-family="${FONT_SANS}" font-size="17" font-weight="800" fill="${t.ink}">Cross-Agent Corroboration Matrix — Independent Specialist Overlap</text>`,
    `<text x="28" y="53" font-family="${FONT_SANS}" font-size="11.5" fill="${t.muted}">${escapeXml(subtitle)}</text>`,
    `<text x="28" y="90" font-family="${FONT_SANS}" font-size="10" font-weight="700" letter-spacing="0.8" fill="${t.subtle}">FINDING (${labelW > 0 ? 'RANKED BY OVERLAP' : ''})</text>`,
    ...colHeaders,
    `<text x="719" y="90" text-anchor="middle" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" letter-spacing="0.6" fill="${t.subtle}">CORR</text>`,
    `<text x="752" y="90" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" letter-spacing="0.6" fill="${t.subtle}">RISK MASS R_f</text>`,
    `<line x1="24" y1="${headerY}" x2="${W - 24}" y2="${headerY}" stroke="${t.border}" stroke-width="1"/>`,
    ...rowParts,
    ...legendParts,
    `</svg>`,
  ].join('\n');
}

/**
 * Pure zero-dependency Marching Squares iso-contour segment extractor for Z(x, y).
 */
function buildMarchingSquaresPath(grid, level, mapX, mapY) {
  const rows = grid.length;
  const cols = rows > 0 ? grid[0].length : 0;
  if (rows < 2 || cols < 2) return '';

  const interp = (v1, v2) => {
    const denom = v2 - v1;
    if (Math.abs(denom) < 1e-9) return 0.5;
    return Math.max(0, Math.min(1, (level - v1) / denom));
  };

  // Edge indices: 0=bottom(r,c)-(r,c+1), 1=right(r,c+1)-(r+1,c+1), 2=top(r+1,c)-(r+1,c+1), 3=left(r,c)-(r+1,c)
  const TABLE = [
    [],
    [[3, 0]],
    [[0, 1]],
    [[3, 1]],
    [[1, 2]],
    [[3, 2], [0, 1]],
    [[0, 2]],
    [[3, 2]],
    [[2, 3]],
    [[0, 2]],
    [[2, 3], [0, 1]],
    [[1, 2]],
    [[3, 1]],
    [[0, 1]],
    [[3, 0]],
    [],
  ];

  const segs = [];
  for (let r = 0; r < rows - 1; r += 1) {
    for (let c = 0; c < cols - 1; c += 1) {
      const bl = grid[r][c];
      const br = grid[r][c + 1];
      const tr = grid[r + 1][c + 1];
      const tl = grid[r + 1][c];
      const mask =
        (bl >= level ? 1 : 0) |
        (br >= level ? 2 : 0) |
        (tr >= level ? 4 : 0) |
        (tl >= level ? 8 : 0);
      const pairs = TABLE[mask];
      if (!pairs || pairs.length === 0) continue;

      const edgePt = (e) => {
        if (e === 0) return [mapX(c + interp(bl, br)), mapY(r)];
        if (e === 1) return [mapX(c + 1), mapY(r + interp(br, tr))];
        if (e === 2) return [mapX(c + interp(tl, tr)), mapY(r + 1)];
        return [mapX(c), mapY(r + interp(bl, tl))];
      };

      for (const [e1, e2] of pairs) {
        const [x1, y1] = edgePt(e1);
        const [x2, y2] = edgePt(e2);
        segs.push(`M${x1.toFixed(1)} ${y1.toFixed(1)}L${x2.toFixed(1)} ${y2.toFixed(1)}`);
      }
    }
  }
  return segs.join('');
}

function topoFillColor(norm, ramp) {
  if (!Number.isFinite(norm) || norm <= 0.04) return ramp[0];
  if (norm <= 0.22) return ramp[1];
  if (norm <= 0.42) return ramp[2];
  if (norm <= 0.62) return ramp[3];
  if (norm <= 0.80) return ramp[4];
  return ramp[5];
}

/**
 * 6. 2D Gaussian Topographic Contour Risk Surface SVG (920x450)
 */
function renderRiskSurfaceSvg(report, themeName = 'light') {
  const t = getTheme(themeName);
  const W = 920;
  const H = 450;
  const rs = report.riskSurface || {
    totalVolume: 0,
    maxZ: 0,
    graph: { source: 'none', matchedFindings: 0, maxFanIn: 0 },
    points: [],
    hotspots: [],
  };
  const points = Array.isArray(rs.points) ? rs.points : [];
  const hotspots = Array.isArray(rs.hotspots) ? rs.hotspots : [];
  const graph = rs.graph || { source: 'none', matchedFindings: 0, maxFanIn: 0 };

  const plotX = 82;
  const plotY = 84;
  const plotW = 524;
  const plotH = 282;

  const evalGrid = evaluateRiskSurfaceGrid(points, { cols: 41, rows: 25 });
  const { cols, rows, xMin, xMax, yMin, yMax, maxZ, grid } = evalGrid;
  const cellW = plotW / (cols - 1);
  const cellH = plotH / (rows - 1);

  const worldToSvgX = (wx) => plotX + ((wx - xMin) / (xMax - xMin)) * plotW;
  const worldToSvgY = (wy) => plotY + plotH - ((wy - yMin) / (yMax - yMin)) * plotH;
  const gridColToX = (c) => plotX + (c / (cols - 1)) * plotW;
  const gridRowToY = (r) => plotY + plotH - (r / (rows - 1)) * plotH;

  // Elevation heat cells (run-length merged per row for crisp zero-seam SVG & tiny payload)
  const heatCells = [];
  if (maxZ > 0) {
    for (let r = 0; r < rows - 1; r += 1) {
      const ry = gridRowToY(r + 1);
      let c = 0;
      while (c < cols - 1) {
        const avgZ = (grid[r][c] + grid[r][c + 1] + grid[r + 1][c] + grid[r + 1][c + 1]) / 4;
        const norm = avgZ / maxZ;
        if (norm <= 0.04) {
          c += 1;
          continue;
        }
        const fill = topoFillColor(norm, t.topoRamp);
        const startC = c;
        c += 1;
        while (c < cols - 1) {
          const nextZ = (grid[r][c] + grid[r][c + 1] + grid[r + 1][c] + grid[r + 1][c + 1]) / 4;
          const nextNorm = nextZ / maxZ;
          if (nextNorm <= 0.04 || topoFillColor(nextNorm, t.topoRamp) !== fill) break;
          c += 1;
        }
        const rx = gridColToX(startC);
        const rw = (c - startC) * cellW + 0.6;
        heatCells.push(
          `<rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${rw.toFixed(1)}" height="${(cellH + 0.6).toFixed(1)}" fill="${fill}" fill-opacity="0.82"/>`
        );
      }
    }
  }

  // Iso-contour lines via Marching Squares
  const contourPaths = [];
  if (maxZ > 0) {
    const levels = [0.22, 0.40, 0.58, 0.76, 0.90];
    levels.forEach((frac, idx) => {
      const d = buildMarchingSquaresPath(grid, frac * maxZ, gridColToX, gridRowToY);
      if (d) {
        const sw = idx >= 3 ? '1.6' : '1.0';
        const op = idx >= 3 ? '0.85' : '0.45';
        contourPaths.push(
          `<path d="${d}" fill="none" stroke="${t.contourStroke}" stroke-width="${sw}" stroke-opacity="${op}" stroke-linecap="round"/>`
        );
      }
    });
  }

  // Domain vertical gridlines & x-axis labels
  const axisParts = [];
  ORG_RISK_CATEGORIES.forEach((cat, idx) => {
    const sx = worldToSvgX(idx);
    axisParts.push(
      `<line x1="${sx.toFixed(1)}" y1="${plotY}" x2="${sx.toFixed(1)}" y2="${plotY + plotH}" stroke="${t.border}" stroke-width="1" stroke-dasharray="3 3"/>` +
      `<text x="${sx.toFixed(1)}" y="${plotY + plotH + 18}" text-anchor="middle" font-family="${FONT_SANS}" font-size="10" font-weight="700" fill="${t.muted}">${escapeXml(cat.shortLabel.toUpperCase())}</text>`
    );
  });

  // Impact tier horizontal gridlines & y-axis labels
  const impactLabels = ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'];
  impactLabels.forEach((lbl, idx) => {
    const sy = worldToSvgY(idx);
    axisParts.push(
      `<line x1="${plotX}" y1="${sy.toFixed(1)}" x2="${plotX + plotW}" y2="${sy.toFixed(1)}" stroke="${t.border}" stroke-width="0.9" stroke-dasharray="2 3"/>` +
      `<text x="${plotX - 10}" y="${(sy + 3.5).toFixed(1)}" text-anchor="end" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" fill="${t.muted}">${lbl}</text>`
    );
  });

  // Finding pins plotted on the surface
  const pinParts = [];
  const maxMass = Math.max(1, ...points.map((p) => Number(p.mass) || 0));
  points.slice(0, 18).forEach((p) => {
    const px = worldToSvgX(p.x);
    const py = worldToSvgY(p.y);
    const r = 9 + Math.round(((Number(p.mass) || 0) / maxMass) * 5);
    const fill = t.buckets[p.bucket] || t.accent;
    if (p.fanIn > 0) {
      pinParts.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${r + 5.5}" fill="none" stroke="${t.accent}" stroke-width="1.3" stroke-opacity="0.85"/>`);
    }
    if (p.corroborated) {
      pinParts.push(`<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${r + 3}" fill="none" stroke="${t.ink}" stroke-width="1.4" stroke-dasharray="3 2"/>`);
    }
    pinParts.push(
      `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${r}" fill="${fill}" stroke="${t.card}" stroke-width="1.5"/>` +
      `<text x="${px.toFixed(1)}" y="${(py + 3).toFixed(1)}" text-anchor="middle" font-family="${FONT_MONO}" font-size="8" font-weight="800" fill="#FFFFFF">${escapeXml(p.id)}</text>`
    );
  });

  // Right-hand Surface Calculus & Hotspots card
  const cardX = 626;
  const cardW = 270;
  const graphLabel = graph.source === 'propeller-graph'
    ? 'propeller-graph (25 langs)'
    : graph.source === 'rustygraphify'
      ? 'rustygraphify graph'
      : 'finding-only (B_f = 1.0)';
  const graphBadgeBg = graph.source !== 'none' ? t.sevLowBg : t.surface;
  const graphBadgeFg = graph.source !== 'none' ? t.sevLow : t.muted;

  const hotspotParts = [];
  if (hotspots.length === 0) {
    hotspotParts.push(
      `<text x="${cardX + 14}" y="248" font-family="${FONT_SANS}" font-size="11.5" fill="${t.muted}">Flat surface — zero active risk peaks.</text>`
    );
  } else {
    hotspots.slice(0, 4).forEach((h, idx) => {
      const hy = 226 + idx * 36;
      const barW = Math.max(8, Math.round((h.sharePercent / 100) * 144));
      hotspotParts.push(
        `<text x="${cardX + 14}" y="${hy}" font-family="${FONT_SANS}" font-size="11" font-weight="700" fill="${t.ink}">${escapeXml(truncateLabel(h.label, 24))}</text>` +
        `<text x="${cardX + cardW - 14}" y="${hy}" text-anchor="end" font-family="${FONT_MONO}" font-size="10.5" font-weight="700" fill="${t.sevCritical}">${h.sharePercent.toFixed(0)}%</text>` +
        `<rect x="${cardX + 14}" y="${hy + 6}" width="144" height="7" rx="3.5" fill="${t.track}"/>` +
        `<rect x="${cardX + 14}" y="${hy + 6}" width="${barW}" height="7" rx="3.5" fill="${idx === 0 ? t.sevCritical : t.accent}"/>` +
        `<text x="${cardX + 166}" y="${hy + 13}" font-family="${FONT_MONO}" font-size="9" fill="${t.muted}">V=${h.volume.toFixed(1)}${h.maxFanIn > 0 ? ` · fi=${h.maxFanIn}` : ''}</text>`
      );
    });
  }

  // Elevation ramp legend along bottom
  const rampLegend = t.topoRamp.map((col, idx) => {
    const lx = 84 + idx * 24;
    return `<rect x="${lx}" y="412" width="22" height="10" rx="2" fill="${col}" stroke="${t.border}" stroke-width="0.6"/>`;
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Executive Topographic Risk Surface Contour Map">`,
    `<rect width="${W}" height="${H}" rx="18" fill="${t.bg}" stroke="${t.border}" stroke-width="1.5"/>`,
    `<text x="28" y="34" font-family="${FONT_SANS}" font-size="17" font-weight="800" fill="${t.ink}">Executive Risk Surface — Topographic Compound Elevation Z(x, y)</text>`,
    `<text x="28" y="53" font-family="${FONT_SANS}" font-size="11.5" fill="${t.muted}">2D Gaussian kernel density over Org Risk x Impact/Likelihood; stacked findings compound into taller contour ridges.</text>`,
    `<text x="22" y="226" transform="rotate(-90 22 226)" text-anchor="middle" font-family="${FONT_SANS}" font-size="10" font-weight="700" letter-spacing="1" fill="${t.subtle}">IMPACT / LIKELIHOOD</text>`,
    `<rect x="${plotX}" y="${plotY}" width="${plotW}" height="${plotH}" rx="12" fill="${t.card}" stroke="${t.border}" stroke-width="1.2"/>`,
    ...heatCells,
    ...contourPaths,
    ...axisParts,
    ...pinParts,
    `<rect x="${cardX}" y="84" width="${cardW}" height="328" rx="14" fill="${t.card}" stroke="${t.border}" stroke-width="1.2"/>`,
    `<text x="${cardX + 14}" y="106" font-family="${FONT_SANS}" font-size="10" font-weight="700" letter-spacing="0.8" fill="${t.subtle}">SURFACE CALCULUS &amp; HOTSPOTS</text>`,
    `<rect x="${cardX + 14}" y="116" width="116" height="44" rx="8" fill="${t.surface}" stroke="${t.border}" stroke-width="0.8"/>`,
    `<text x="${cardX + 72}" y="138" text-anchor="middle" font-family="${FONT_MONO}" font-size="16" font-weight="800" fill="${t.sevCritical}">${Number(rs.totalVolume || 0).toFixed(1)}</text>`,
    `<text x="${cardX + 72}" y="152" text-anchor="middle" font-family="${FONT_SANS}" font-size="8.5" font-weight="700" fill="${t.muted}">TOTAL VOLUME V</text>`,
    `<rect x="${cardX + 140}" y="116" width="116" height="44" rx="8" fill="${t.surface}" stroke="${t.border}" stroke-width="0.8"/>`,
    `<text x="${cardX + 198}" y="138" text-anchor="middle" font-family="${FONT_MONO}" font-size="16" font-weight="800" fill="${t.ink}">${Number(maxZ || 0).toFixed(1)}</text>`,
    `<text x="${cardX + 198}" y="152" text-anchor="middle" font-family="${FONT_SANS}" font-size="8.5" font-weight="700" fill="${t.muted}">PEAK Z_MAX</text>`,
    `<rect x="${cardX + 14}" y="168" width="${cardW - 28}" height="24" rx="12" fill="${graphBadgeBg}" stroke="${t.border}" stroke-width="0.8"/>`,
    `<text x="${cardX + cardW / 2}" y="183.5" text-anchor="middle" font-family="${FONT_MONO}" font-size="9.5" font-weight="700" fill="${graphBadgeFg}">Graph: ${escapeXml(graphLabel)}${graph.matchedFindings > 0 ? ` · ${graph.matchedFindings} hit` : ''}</text>`,
    `<text x="${cardX + 14}" y="210" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" letter-spacing="0.6" fill="${t.subtle}">COMPOUND HOTSPOT DOMAINS</text>`,
    ...hotspotParts,
    `<line x1="${cardX + 14}" y1="372" x2="${cardX + cardW - 14}" y2="372" stroke="${t.border}" stroke-width="1"/>`,
    `<text x="${cardX + 14}" y="388" font-family="${FONT_MONO}" font-size="9" font-weight="700" fill="${t.ink}">R_f = S · L · I · C_f · B_f</text>`,
    `<text x="${cardX + 14}" y="402" font-family="${FONT_SANS}" font-size="8.5" fill="${t.muted}">C_f = corroboration · B_f = 1+0.15 ln(1+fanIn)</text>`,
    `<text x="28" y="421" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" fill="${t.muted}">ELEVATION</text>`,
    ...rampLegend,
    `<text x="236" y="421" font-family="${FONT_SANS}" font-size="9.5" fill="${t.muted}">Low → Peak</text>`,
    `<circle cx="326" cy="417" r="5" fill="none" stroke="${t.ink}" stroke-width="1.3" stroke-dasharray="2.5 2"/>`,
    `<text x="336" y="421" font-family="${FONT_SANS}" font-size="9.5" fill="${t.muted}">Corroborated</text>`,
    `<circle cx="428" cy="417" r="5" fill="none" stroke="${t.accent}" stroke-width="1.3"/>`,
    `<text x="438" y="421" font-family="${FONT_SANS}" font-size="9.5" fill="${t.muted}">Graph Blast-Radius Hit (B_f &gt; 1)</text>`,
    `</svg>`,
  ].join('\n');
}

/**
 * 7. Before/After 5-Axis Polar Risk Envelope & Top-K Remediation ROI SVG (920x410)
 */
function renderRemediationRoiSvg(report, themeName = 'light') {
  const t = getTheme(themeName);
  const W = 920;
  const H = 410;
  const suppressed = report.headlineScoreSuppressed === true || report.readinessScore === null;
  const rs = report.riskSurface || {};
  const roi = rs.remediationRoi || {
    topK: 0,
    eliminatedVolume: 0,
    remainingVolume: 0,
    deltaPercent: 0,
    projectedReadinessScore: suppressed ? null : (report.readinessScore ?? 100),
    projectedRiskGrade: suppressed ? 'UNSCORED' : (report.riskGrade || 'A'),
    projectedPosture: suppressed ? 'UNSCORED' : (report.overallPosture || 'Low Risk'),
    topFixes: [],
    envelope: { maxAxisValue: 0, axes: [] },
  };
  const axes = Array.isArray(roi.envelope && roi.envelope.axes) && roi.envelope.axes.length === 5
    ? roi.envelope.axes
    : [
        { id: 'breach', shortLabel: 'Breach', beforeNorm: 0, afterNorm: 0, beforeVolume: 0, afterVolume: 0 },
        { id: 'outage', shortLabel: 'Outage', beforeNorm: 0, afterNorm: 0, beforeVolume: 0, afterVolume: 0 },
        { id: 'churn', shortLabel: 'UX / Churn', beforeNorm: 0, afterNorm: 0, beforeVolume: 0, afterVolume: 0 },
        { id: 'revenue', shortLabel: 'Revenue', beforeNorm: 0, afterNorm: 0, beforeVolume: 0, afterVolume: 0 },
        { id: 'compliance', shortLabel: 'Compliance', beforeNorm: 0, afterNorm: 0, beforeVolume: 0, afterVolume: 0 },
      ];

  const cx = 236;
  const cy = 224;
  const maxR = 114;
  const minR = 12;
  const angleFor = (idx) => -Math.PI / 2 + (idx * 2 * Math.PI) / 5;
  const ptFor = (idx, radius) => {
    const a = angleFor(idx);
    return [cx + Math.cos(a) * radius, cy + Math.sin(a) * radius];
  };

  // Concentric pentagon grid rings + spokes
  const radarParts = [];
  [0.25, 0.5, 0.75, 1.0].forEach((frac) => {
    const pts = axes.map((_, i) => ptFor(i, maxR * frac).map((v) => v.toFixed(1)).join(',')).join(' ');
    radarParts.push(`<polygon points="${pts}" fill="none" stroke="${t.border}" stroke-width="${frac === 1 ? '1.2' : '0.8'}"/>`);
  });
  axes.forEach((_, i) => {
    const [x2, y2] = ptFor(i, maxR);
    radarParts.push(`<line x1="${cx}" y1="${cy}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${t.border}" stroke-width="0.9"/>`);
  });

  // Before (current) & After (projected post-fix) polygons
  const radiusFromNorm = (norm) => (norm > 0 ? minR + (Math.min(100, norm) / 100) * (maxR - minR) : minR * 0.65);
  const beforePts = axes.map((a, i) => ptFor(i, radiusFromNorm(a.beforeNorm)));
  const afterPts = axes.map((a, i) => ptFor(i, radiusFromNorm(a.afterNorm)));

  radarParts.push(
    `<polygon points="${beforePts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')}" fill="${t.sevCritical}" fill-opacity="0.24" stroke="${t.sevCritical}" stroke-width="2.4"/>`,
    `<polygon points="${afterPts.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ')}" fill="${t.sevLow}" fill-opacity="0.30" stroke="${t.sevLow}" stroke-width="2.2" stroke-dasharray="5 3"/>`
  );

  beforePts.forEach(([x, y]) => {
    radarParts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="${t.sevCritical}" stroke="${t.card}" stroke-width="1.2"/>`);
  });
  afterPts.forEach(([x, y]) => {
    radarParts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.5" fill="${t.sevLow}" stroke="${t.card}" stroke-width="1.2"/>`);
  });

  // Axis labels around radar
  const labelOffsets = [
    { dx: 0, dy: -16, anchor: 'middle' },
    { dx: 14, dy: 2, anchor: 'start' },
    { dx: 10, dy: 16, anchor: 'start' },
    { dx: -10, dy: 16, anchor: 'end' },
    { dx: -14, dy: 2, anchor: 'end' },
  ];
  axes.forEach((a, i) => {
    const [lx, ly] = ptFor(i, maxR + 6);
    const off = labelOffsets[i];
    radarParts.push(
      `<text x="${(lx + off.dx).toFixed(1)}" y="${(ly + off.dy).toFixed(1)}" text-anchor="${off.anchor}" font-family="${FONT_SANS}" font-size="10" font-weight="800" fill="${t.ink}">${escapeXml(a.shortLabel.toUpperCase())}</text>` +
      `<text x="${(lx + off.dx).toFixed(1)}" y="${(ly + off.dy + 12).toFixed(1)}" text-anchor="${off.anchor}" font-family="${FONT_MONO}" font-size="8.5" fill="${t.muted}">${Number(a.beforeVolume || 0).toFixed(1)} → ${Number(a.afterVolume || 0).toFixed(1)}</text>`
    );
  });

  // Right panel: Hero Delta + Grade Jump + Top-K Fix Cards
  const panelX = 468;
  const panelW = 424;
  const curScore = suppressed ? null : (Number.isFinite(report.readinessScore) ? report.readinessScore : 100);
  const curGrade = suppressed ? 'UNSCORED' : (report.riskGrade || 'A');
  const projScore = suppressed
    ? null
    : (roi.projectedReadinessScore !== null && roi.projectedReadinessScore !== undefined && Number.isFinite(Number(roi.projectedReadinessScore))
        ? Number(roi.projectedReadinessScore)
        : curScore);
  const projGrade = suppressed ? 'UNSCORED' : (roi.projectedRiskGrade || curGrade);
  const deltaPct = Number(roi.deltaPercent || 0);

  const fixCards = [];
  const topFixes = Array.isArray(roi.topFixes) ? roi.topFixes : [];
  if (topFixes.length === 0) {
    fixCards.push(
      `<text x="${panelX + 18}" y="250" font-family="${FONT_SANS}" font-size="12" fill="${t.muted}">${suppressed ? 'Score withheld — complete required execution and coverage evidence first.' : 'No open findings require remediation — risk envelope is already minimal.'}</text>`
    );
  } else {
    topFixes.slice(0, 3).forEach((f, idx) => {
      const fy = 204 + idx * 58;
      const bCol = t.buckets[f.bucket] || t.accent;
      const badgeText = f.crossBucket
        ? `${f.sourceCount}x Cross-Lens`
        : f.corroborated
          ? `${f.sourceCount}x Agents`
          : '1x Specialist';
      const blastText = f.fanIn > 0 ? ` · fan-in ${f.fanIn} (B=${Number(f.blastMultiplier).toFixed(2)}x)` : '';
      fixCards.push(
        `<rect x="${panelX + 16}" y="${fy}" width="${panelW - 32}" height="50" rx="10" fill="${t.surface}" stroke="${t.border}" stroke-width="1"/>` +
        `<rect x="${panelX + 16}" y="${fy}" width="5" height="50" rx="2.5" fill="${bCol}"/>` +
        `<text x="${panelX + 28}" y="${fy + 19}" font-family="${FONT_MONO}" font-size="11" font-weight="800" fill="${bCol}">${escapeXml(f.id)}</text>` +
        `<text x="${panelX + 60}" y="${fy + 19}" font-family="${FONT_SANS}" font-size="11.5" font-weight="700" fill="${t.ink}">${escapeXml(truncateLabel(f.title, 34))}</text>` +
        `<rect x="${panelX + panelW - 76}" y="${fy + 8}" width="54" height="19" rx="9.5" fill="${t.sevLowBg}"/>` +
        `<text x="${panelX + panelW - 49}" y="${fy + 21}" text-anchor="middle" font-family="${FONT_MONO}" font-size="9.5" font-weight="800" fill="${t.sevLow}">-${Number(f.sharePercent || 0).toFixed(0)}%</text>` +
        `<text x="${panelX + 28}" y="${fy + 38}" font-family="${FONT_MONO}" font-size="9.5" fill="${t.muted}">${escapeXml(badgeText)} · ${escapeXml(f.orgRisk)} · R=${Number(f.effectiveRiskMass || 0).toFixed(1)}${escapeXml(blastText)}</text>`
      );
    });
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Before and After Polar Risk Envelope and Remediation ROI">`,
    `<rect width="${W}" height="${H}" rx="18" fill="${t.bg}" stroke="${t.border}" stroke-width="1.5"/>`,
    `<text x="28" y="34" font-family="${FONT_SANS}" font-size="17" font-weight="800" fill="${t.ink}">Remediation ROI — Before vs. After Polar Risk Envelope</text>`,
    `<text x="28" y="53" font-family="${FONT_SANS}" font-size="11.5" fill="${t.muted}">Simulates collapsing the organizational risk surface by fixing the top ${roi.topK || 0} highest-mass / corroborated finding(s).</text>`,
    `<rect x="24" y="76" width="424" height="310" rx="14" fill="${t.card}" stroke="${t.border}" stroke-width="1.2"/>`,
    ...radarParts,
    `<rect x="64" y="356" width="12" height="10" rx="2" fill="${t.sevCritical}" fill-opacity="0.35" stroke="${t.sevCritical}" stroke-width="1.5"/>`,
    `<text x="82" y="365" font-family="${FONT_SANS}" font-size="10" font-weight="700" fill="${t.muted}">Current Surface</text>`,
    `<rect x="208" y="356" width="12" height="10" rx="2" fill="${t.sevLow}" fill-opacity="0.35" stroke="${t.sevLow}" stroke-width="1.5" stroke-dasharray="3 2"/>`,
    `<text x="226" y="365" font-family="${FONT_SANS}" font-size="10" font-weight="700" fill="${t.muted}">After Top-${roi.topK || 0} Fix (-${deltaPct.toFixed(1)}%)</text>`,
    `<rect x="${panelX}" y="76" width="${panelW}" height="310" rx="14" fill="${t.card}" stroke="${t.border}" stroke-width="1.2"/>`,
    `<rect x="${panelX + 16}" y="92" width="190" height="78" rx="12" fill="${t.sevLowBg}" stroke="${t.border}" stroke-width="1"/>`,
    `<text x="${panelX + 111}" y="132" text-anchor="middle" font-family="${FONT_MONO}" font-size="30" font-weight="800" fill="${t.sevLow}">-${deltaPct.toFixed(1)}%</text>`,
    `<text x="${panelX + 111}" y="153" text-anchor="middle" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" letter-spacing="0.5" fill="${t.ink}">RISK SURFACE COLLAPSED</text>`,
    `<rect x="${panelX + 218}" y="92" width="190" height="78" rx="12" fill="${t.surface}" stroke="${t.border}" stroke-width="1"/>`,
    `<text x="${panelX + 313}" y="114" text-anchor="middle" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" letter-spacing="0.6" fill="${t.subtle}">PROJECTED READINESS</text>`,
    `<text x="${panelX + 313}" y="142" text-anchor="middle" font-family="${FONT_MONO}" font-size="${suppressed ? 18 : 20}" font-weight="800" fill="${t.ink}">${suppressed ? 'UNSCORED' : `${escapeXml(curGrade)} (${curScore}) → ${escapeXml(projGrade)} (${projScore})`}</text>`,
    `<text x="${panelX + 313}" y="159" text-anchor="middle" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" fill="${suppressed ? t.sevHigh : t.sevLow}">${escapeXml(suppressed ? 'SCORE WITHHELD' : (roi.projectedPosture || 'Low Risk'))}</text>`,
    `<text x="${panelX + 16}" y="192" font-family="${FONT_SANS}" font-size="10" font-weight="700" letter-spacing="0.8" fill="${t.subtle}">HIGHEST-LEVERAGE SPRINT FIXES (ΔV_K)</text>`,
    ...fixCards,
    `</svg>`,
  ].join('\n');
}

/**
 * 8. Diverging 2D Gaussian Topographic Risk Surface Delta ΔZ(x, y) SVG (920x490)
 * Visualizes verified REDUCED risk basins (emerald/teal bathymetry, ΔZ < 0) vs.
 * newly introduced or escalated risk peaks (crimson ridges, ΔZ > 0), with
 * colorblind-safe pin silhouettes and per-domain butterfly shift bars.
 */
function deltaRampColor(norm, ramp) {
  if (!Number.isFinite(norm) || norm <= 0.03) return null;
  const p = Math.pow(Math.min(1, norm), 0.68);
  if (p <= 0.22) return ramp[0];
  if (p <= 0.42) return ramp[1];
  if (p <= 0.62) return ramp[2];
  if (p <= 0.80) return ramp[3];
  return ramp[4];
}

function renderRiskSurfaceDeltaSvg(report, themeName = 'light') {
  const t = getTheme(themeName);
  const W = 920;
  const H = 490;
  const bd =
    report && report.baselineDelta && typeof report.baselineDelta === 'object'
      ? report.baselineDelta
      : null;

  const rsd =
    bd && bd.riskSurfaceDelta && Array.isArray(bd.riskSurfaceDelta.points) && Array.isArray(bd.riskSurfaceDelta.domains)
      ? bd.riskSurfaceDelta
      : buildBaselineRiskSurfaceDelta(bd || {});

  const points = Array.isArray(rsd.points) ? rsd.points : [];
  const domains = Array.isArray(rsd.domains) ? rsd.domains : [];
  const counts = (bd && bd.counts) || {
    persisting: points.filter((p) => p.status === 'persisting').length,
    fixed: points.filter((p) => p.status === 'fixed').length,
    newFindings: points.filter((p) => p.status === 'new').length,
    notRechecked: points.filter((p) => p.status === 'notRechecked').length,
    coverageGapNotRechecked: points.filter((p) => p.status === 'notRechecked' && p.coverageGap).length,
  };

  const baselineVol = Number(rsd.baselineVolume || 0);
  const currentVol = Number(rsd.currentVolume || 0);
  const reducedVol = Number(rsd.reducedVolume || 0);
  const newVol = Number(rsd.newVolume || 0);
  const netDelta = Number(rsd.netVolumeDelta || 0);
  const netPct = Number(rsd.netDeltaPercent || 0);

  const plotX = 82;
  const plotY = 84;
  const plotW = 524;
  const plotH = 296;

  const evalGrid = evaluateRiskSurfaceDeltaGrid(points, { cols: 65, rows: 39 });
  const { cols, rows, xMin, xMax, yMin, yMax, maxPosZ, maxNegZ, maxAbsZ, grid, posGrid, negGrid } = evalGrid;
  const cellW = plotW / (cols - 1);
  const cellH = plotH / (rows - 1);

  const worldToSvgX = (wx) => plotX + ((wx - xMin) / (xMax - xMin)) * plotW;
  const worldToSvgY = (wy) => plotY + plotH - ((wy - yMin) / (yMax - yMin)) * plotH;
  const gridColToX = (c) => plotX + (c / (cols - 1)) * plotW;
  const gridRowToY = (r) => plotY + plotH - (r / (rows - 1)) * plotH;

  // Diverging run-length merged heat cells (emerald for ΔZ < 0, crimson for ΔZ > 0)
  const heatCells = [];
  if (maxAbsZ > 0) {
    const cellFillFor = (r, c) => {
      const avg = (grid[r][c] + grid[r][c + 1] + grid[r + 1][c] + grid[r + 1][c + 1]) / 4;
      const norm = Math.abs(avg) / maxAbsZ;
      if (norm <= 0.03) return null;
      return avg < 0 ? deltaRampColor(norm, t.deltaReducedRamp) : deltaRampColor(norm, t.deltaNewRamp);
    };

    for (let r = 0; r < rows - 1; r += 1) {
      const ry = gridRowToY(r + 1);
      let c = 0;
      while (c < cols - 1) {
        const fill = cellFillFor(r, c);
        if (!fill) {
          c += 1;
          continue;
        }
        const startC = c;
        c += 1;
        while (c < cols - 1 && cellFillFor(r, c) === fill) {
          c += 1;
        }
        const rx = gridColToX(startC);
        const rw = (c - startC) * cellW + 0.6;
        heatCells.push(
          `<rect x="${rx.toFixed(1)}" y="${ry.toFixed(1)}" width="${rw.toFixed(1)}" height="${(cellH + 0.6).toFixed(1)}" fill="${fill}" fill-opacity="0.86"/>`
        );
      }
    }
  }

  // Dual Marching Squares iso-contours:
  //   - Emerald/teal iso-baths on negGrid (dashed outer, solid deep basins)
  //   - Crimson iso-contours on posGrid (solid peaks)
  //   - Zero-crossing neutral contour when both basins and peaks coexist
  const contourPaths = [];
  if (maxAbsZ > 0) {
    const levels = [0.14, 0.28, 0.46, 0.66, 0.84];
    if (maxNegZ > 0) {
      levels.forEach((frac, idx) => {
        const level = frac * maxAbsZ;
        if (level > maxNegZ) return;
        const d = buildMarchingSquaresPath(negGrid, level, gridColToX, gridRowToY);
        if (d) {
          const sw = idx >= 3 ? '1.5' : '1.0';
          const op = idx >= 3 ? '0.88' : '0.52';
          const dashAttr = idx < 3 ? ' stroke-dasharray="4 2"' : '';
          contourPaths.push(
            `<path d="${d}" fill="none" stroke="${t.deltaReducedStroke}" stroke-width="${sw}" stroke-opacity="${op}"${dashAttr} stroke-linecap="round"/>`
          );
        }
      });
    }
    if (maxPosZ > 0) {
      levels.forEach((frac, idx) => {
        const level = frac * maxAbsZ;
        if (level > maxPosZ) return;
        const d = buildMarchingSquaresPath(posGrid, level, gridColToX, gridRowToY);
        if (d) {
          const sw = idx >= 3 ? '1.7' : '1.05';
          const op = idx >= 3 ? '0.90' : '0.55';
          contourPaths.push(
            `<path d="${d}" fill="none" stroke="${t.deltaNewStroke}" stroke-width="${sw}" stroke-opacity="${op}" stroke-linecap="round"/>`
          );
        }
      });
    }
    if (maxNegZ > 0 && maxPosZ > 0) {
      const zeroD = buildMarchingSquaresPath(grid, 0, gridColToX, gridRowToY);
      if (zeroD) {
        contourPaths.push(
          `<path d="${zeroD}" fill="none" stroke="${t.deltaZeroStroke}" stroke-width="0.95" stroke-opacity="0.72" stroke-dasharray="2 3" stroke-linecap="round"/>`
        );
      }
    }
  }

  // Domain vertical gridlines & x-axis labels
  const axisParts = [];
  ORG_RISK_CATEGORIES.forEach((cat, idx) => {
    const sx = worldToSvgX(idx);
    axisParts.push(
      `<line x1="${sx.toFixed(1)}" y1="${plotY}" x2="${sx.toFixed(1)}" y2="${plotY + plotH}" stroke="${t.border}" stroke-width="1" stroke-dasharray="3 3"/>` +
      `<text x="${sx.toFixed(1)}" y="${plotY + plotH + 18}" text-anchor="middle" font-family="${FONT_SANS}" font-size="10" font-weight="700" fill="${t.muted}">${escapeXml(cat.shortLabel.toUpperCase())}</text>`
    );
  });

  // Impact tier horizontal gridlines & y-axis labels
  ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].forEach((lbl, idx) => {
    const sy = worldToSvgY(idx);
    axisParts.push(
      `<line x1="${plotX}" y1="${sy.toFixed(1)}" x2="${plotX + plotW}" y2="${sy.toFixed(1)}" stroke="${t.border}" stroke-width="0.9" stroke-dasharray="2 3"/>` +
      `<text x="${plotX - 10}" y="${(sy + 3.5).toFixed(1)}" text-anchor="end" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" fill="${t.muted}">${lbl}</text>`
    );
  });

  // Plot distinct colorblind-safe silhouettes in z-order:
  //   1. Not rechecked (amber dotted hollow rings)
  //   2. Persisting (muted dashed hollow rings; shifted if escalated/mitigated)
  //   3. Fixed / Reduced (emerald circles with basin halo)
  //   4. New / Introduced (crimson diamonds with outer alert halo on top)
  const pinParts = [];
  const maxAbsMass = Math.max(
    1,
    ...points.map((p) => Math.max(Math.abs(Number(p.deltaMass) || 0), Number(p.baseMass) || 0, Number(p.currentMass) || 0))
  );

  const notRecheckedPts = points.filter((p) => p.status === 'notRechecked').slice(0, 12);
  const persistingPts = points.filter((p) => p.status === 'persisting').slice(0, 14);
  const fixedPts = points.filter((p) => p.status === 'fixed').slice(0, 16);
  const newPts = points.filter((p) => p.status === 'new').slice(0, 16);

  notRecheckedPts.forEach((p) => {
    const px = worldToSvgX(p.x);
    const py = worldToSvgY(p.y);
    pinParts.push(
      `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="8.5" fill="${t.sevHighBg}" fill-opacity="0.72" stroke="${t.sevHigh}" stroke-width="1.3" stroke-dasharray="2 2"/>` +
      `<text x="${px.toFixed(1)}" y="${(py + 3).toFixed(1)}" text-anchor="middle" font-family="${FONT_MONO}" font-size="8" font-weight="800" fill="${t.sevHigh}">?</text>`
    );
  });

  persistingPts.forEach((p) => {
    const px = worldToSvgX(p.x);
    const py = worldToSvgY(p.y);
    const dm = Number(p.deltaMass) || 0;
    const strokeCol = dm > 0 ? t.sevCritical : dm < 0 ? t.sevLow : t.subtle;
    const tag = dm > 0 ? '↑' : dm < 0 ? '↓' : '·';
    pinParts.push(
      `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="8" fill="${t.card}" fill-opacity="0.78" stroke="${strokeCol}" stroke-width="1.35" stroke-dasharray="3 2"/>` +
      `<text x="${px.toFixed(1)}" y="${(py + 3).toFixed(1)}" text-anchor="middle" font-family="${FONT_MONO}" font-size="9" font-weight="800" fill="${strokeCol}">${tag}</text>`
    );
  });

  const pinInk = String(themeName || 'light').toLowerCase() === 'dark' ? '#14110F' : '#FFFFFF';

  fixedPts.forEach((p) => {
    const px = worldToSvgX(p.x);
    const py = worldToSvgY(p.y);
    const r = 8.5 + Math.round((Math.abs(Number(p.deltaMass) || 0) / maxAbsMass) * 4.5);
    const label = escapeXml(truncateLabel(p.shortId || '−', 5));
    pinParts.push(
      `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${(r + 3.5).toFixed(1)}" fill="none" stroke="${t.sevLow}" stroke-width="1.2" stroke-opacity="0.72" stroke-dasharray="3 2"/>` +
      `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="${r.toFixed(1)}" fill="${t.sevLow}" stroke="${t.card}" stroke-width="1.5"/>` +
      `<text x="${px.toFixed(1)}" y="${(py + 2.8).toFixed(1)}" text-anchor="middle" font-family="${FONT_MONO}" font-size="8" font-weight="800" fill="${pinInk}">${label}</text>`
    );
  });

  newPts.forEach((p) => {
    const px = worldToSvgX(p.x);
    const py = worldToSvgY(p.y);
    const r = 9.5 + Math.round((Math.abs(Number(p.deltaMass) || 0) / maxAbsMass) * 5);
    const hr = r + 4;
    const diamond = (rad) =>
      `${px.toFixed(1)},${(py - rad).toFixed(1)} ${(px + rad).toFixed(1)},${py.toFixed(1)} ${px.toFixed(1)},${(py + rad).toFixed(1)} ${(px - rad).toFixed(1)},${py.toFixed(1)}`;
    const label = escapeXml(truncateLabel(p.shortId || '+', 5));
    pinParts.push(
      `<polygon points="${diamond(hr)}" fill="none" stroke="${t.sevCritical}" stroke-width="1.35" stroke-opacity="0.85"/>` +
      `<polygon points="${diamond(r)}" fill="${t.sevCritical}" stroke="${t.card}" stroke-width="1.5"/>` +
      `<text x="${px.toFixed(1)}" y="${(py + 2.8).toFixed(1)}" text-anchor="middle" font-family="${FONT_MONO}" font-size="8" font-weight="800" fill="${pinInk}">${label}</text>`
    );
  });

  if (maxAbsZ === 0) {
    const cx = plotX + plotW / 2;
    const cy = plotY + plotH / 2;
    pinParts.push(
      `<rect x="${(cx - 148).toFixed(1)}" y="${(cy - 18).toFixed(1)}" width="296" height="36" rx="10" fill="${t.surface}" fill-opacity="0.92" stroke="${t.border}" stroke-width="1"/>` +
      `<text x="${cx.toFixed(1)}" y="${(cy + 4).toFixed(1)}" text-anchor="middle" font-family="${FONT_SANS}" font-size="11.5" font-weight="700" fill="${t.muted}">Zero Surface Delta — Risk Topology Unchanged</text>`
    );
  }

  // Hero Net Delta Badge (top-right)
  const isImproved = netDelta < 0;
  const isRegressed = netDelta > 0;
  const heroBg = isImproved ? t.sevLowBg : isRegressed ? t.sevCriticalBg : t.surface;
  const heroFg = isImproved ? t.sevLow : isRegressed ? t.sevCritical : t.muted;
  const heroArrow = isImproved ? '▼' : isRegressed ? '▲' : '◆';
  const signedPctStr = `${netPct > 0 ? '+' : ''}${netPct.toFixed(1)}%`;
  const signedDeltaStr = `${netDelta > 0 ? '+' : ''}${netDelta.toFixed(1)}`;

  // Right-Hand Executive Delta Calculus & Domain Shift Butterfly Card
  const cardX = 626;
  const cardY = 84;
  const cardW = 270;
  const cardH = 334;
  const newTileBg = newVol > 0 ? t.sevCriticalBg : t.surface;
  const newTileFg = newVol > 0 ? t.sevCritical : t.muted;
  const redTileBg = reducedVol > 0 ? t.sevLowBg : t.surface;
  const redTileFg = reducedVol > 0 ? t.sevLow : t.muted;

  const maxDomVol = Math.max(
    1,
    ...domains.map((d) => Math.max(Number(d.reducedVolume) || 0, Number(d.newVolume) || 0))
  );
  const midX = cardX + 148; // butterfly zero axis
  const halfW = 54;
  const compactDomainLabel = {
    breach: 'Breach',
    compliance: 'Compliance',
    outage: 'Outage',
    churn: 'UX / Churn',
    revenue: 'Revenue',
  };
  const domainParts = [];
  domains.slice(0, 5).forEach((d, idx) => {
    const dy = 232 + idx * 27;
    const redW = d.reducedVolume > 0 ? Math.max(4, Math.round((d.reducedVolume / maxDomVol) * halfW)) : 0;
    const newW = d.newVolume > 0 ? Math.max(4, Math.round((d.newVolume / maxDomVol) * halfW)) : 0;
    const netD = Number(d.netVolumeDelta || 0);
    const netCol = netD < 0 ? t.sevLow : netD > 0 ? t.sevCritical : t.muted;
    const netTxt = netD === 0 ? '0.0' : `${netD > 0 ? '+' : ''}${netD.toFixed(1)}`;
    const domLabel = compactDomainLabel[d.orgRisk] || truncateLabel(d.shortLabel, 11);
    domainParts.push(
      `<text x="${cardX + 14}" y="${dy + 4}" font-family="${FONT_SANS}" font-size="10.5" font-weight="700" fill="${t.ink}">${escapeXml(domLabel)}</text>` +
      `<rect x="${midX - halfW}" y="${dy - 5}" width="${halfW * 2}" height="10" rx="5" fill="${t.track}"/>` +
      (redW > 0 ? `<rect x="${midX - redW}" y="${dy - 5}" width="${redW}" height="10" rx="3" fill="${t.sevLow}"/>` : '') +
      (newW > 0 ? `<rect x="${midX}" y="${dy - 5}" width="${newW}" height="10" rx="3" fill="${t.sevCritical}"/>` : '') +
      `<line x1="${midX}" y1="${dy - 7}" x2="${midX}" y2="${dy + 7}" stroke="${t.muted}" stroke-width="1"/>` +
      `<text x="${cardX + cardW - 14}" y="${dy + 4}" text-anchor="end" font-family="${FONT_MONO}" font-size="9.5" font-weight="700" fill="${netCol}">${netTxt}</text>`
    );
  });

  // Bottom Diverging Ramp Legend
  const redSwatches = [...t.deltaReducedRamp].reverse().map((col, idx) => {
    const lx = 136 + idx * 20;
    return `<rect x="${lx}" y="432" width="18" height="10" rx="2" fill="${col}" stroke="${t.border}" stroke-width="0.6"/>`;
  });
  const newSwatches = t.deltaNewRamp.map((col, idx) => {
    const lx = 262 + idx * 20;
    return `<rect x="${lx}" y="432" width="18" height="10" rx="2" fill="${col}" stroke="${t.border}" stroke-width="0.6"/>`;
  });

  const unverifiedCount = Number(counts.notRechecked || 0);
  const integrityCol = unverifiedCount > 0 ? t.sevHigh : t.muted;
  const integrityText =
    unverifiedCount > 0
      ? `Persisting: ${counts.persisting || 0} · Unverified: ${unverifiedCount} (excluded from −V)`
      : `Persisting: ${counts.persisting || 0} · Coverage gaps: 0 (100% verified)`;

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="Executive Risk Surface Delta Diverging Topographic Map">`,
    `<defs><clipPath id="delta-plot-clip"><rect x="${plotX}" y="${plotY}" width="${plotW}" height="${plotH}" rx="12"/></clipPath></defs>`,
    `<rect width="${W}" height="${H}" rx="18" fill="${t.bg}" stroke="${t.border}" stroke-width="1.5"/>`,
    `<text x="28" y="34" font-family="${FONT_SANS}" font-size="16.5" font-weight="800" fill="${t.ink}">Executive Risk Surface Delta — Reduced vs. New Exposure ΔZ(x, y)</text>`,
    `<text x="28" y="53" font-family="${FONT_SANS}" font-size="11" fill="${t.muted}">Diverging 2D Gaussian kernel (Current − Baseline): emerald basins = reduced risk; crimson ridges = new risk.</text>`,
    `<rect x="682" y="18" width="214" height="42" rx="12" fill="${heroBg}" stroke="${heroFg}" stroke-width="1.2"/>`,
    `<text x="789" y="36" text-anchor="middle" font-family="${FONT_MONO}" font-size="12" font-weight="800" fill="${heroFg}">${heroArrow} ${signedPctStr} NET RISK SURFACE</text>`,
    `<text x="789" y="51" text-anchor="middle" font-family="${FONT_MONO}" font-size="9.5" font-weight="700" fill="${heroFg}">ΔV = ${signedDeltaStr} · V: ${baselineVol.toFixed(1)} → ${currentVol.toFixed(1)}</text>`,
    `<text x="22" y="232" transform="rotate(-90 22 232)" text-anchor="middle" font-family="${FONT_SANS}" font-size="10" font-weight="700" letter-spacing="1" fill="${t.subtle}">IMPACT / LIKELIHOOD</text>`,
    `<rect x="${plotX}" y="${plotY}" width="${plotW}" height="${plotH}" rx="12" fill="${t.card}" stroke="${t.border}" stroke-width="1.2"/>`,
    `<g clip-path="url(#delta-plot-clip)">`,
    ...heatCells,
    ...contourPaths,
    `</g>`,
    ...axisParts,
    `<rect x="${plotX}" y="${plotY}" width="${plotW}" height="${plotH}" rx="12" fill="none" stroke="${t.border}" stroke-width="1.2"/>`,
    ...pinParts,
    `<rect x="${cardX}" y="${cardY}" width="${cardW}" height="${cardH}" rx="14" fill="${t.card}" stroke="${t.border}" stroke-width="1.2"/>`,
    `<text x="${cardX + 14}" y="106" font-family="${FONT_SANS}" font-size="10" font-weight="700" letter-spacing="0.8" fill="${t.subtle}">SURFACE DELTA CALCULUS</text>`,
    `<rect x="${cardX + 14}" y="116" width="116" height="48" rx="9" fill="${redTileBg}" stroke="${redTileFg}" stroke-width="0.9"/>`,
    `<text x="${cardX + 72}" y="139" text-anchor="middle" font-family="${FONT_MONO}" font-size="16" font-weight="800" fill="${redTileFg}">-${reducedVol.toFixed(1)} V</text>`,
    `<text x="${cardX + 72}" y="155" text-anchor="middle" font-family="${FONT_SANS}" font-size="8.5" font-weight="700" fill="${redTileFg}">REDUCED (${counts.fixed || 0} FIXED)</text>`,
    `<rect x="${cardX + 140}" y="116" width="116" height="48" rx="9" fill="${newTileBg}" stroke="${newTileFg}" stroke-width="0.9"/>`,
    `<text x="${cardX + 198}" y="139" text-anchor="middle" font-family="${FONT_MONO}" font-size="16" font-weight="800" fill="${newTileFg}">+${newVol.toFixed(1)} V</text>`,
    `<text x="${cardX + 198}" y="155" text-anchor="middle" font-family="${FONT_SANS}" font-size="8.5" font-weight="700" fill="${newTileFg}">NEW RISK (${counts.newFindings || 0} NEW)</text>`,
    `<rect x="${cardX + 14}" y="172" width="${cardW - 28}" height="24" rx="12" fill="${heroBg}" stroke="${t.border}" stroke-width="0.8"/>`,
    `<text x="${cardX + cardW / 2}" y="187.5" text-anchor="middle" font-family="${FONT_MONO}" font-size="9.5" font-weight="700" fill="${heroFg}">Baseline ${baselineVol.toFixed(1)} V → Current ${currentVol.toFixed(1)} V</text>`,
    `<text x="${cardX + 14}" y="213" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" letter-spacing="0.6" fill="${t.subtle}">DOMAIN SHIFT (−REDUCED | +NEW)</text>`,
    ...domainParts,
    `<line x1="${cardX + 14}" y1="366" x2="${cardX + cardW - 14}" y2="366" stroke="${t.border}" stroke-width="1"/>`,
    `<text x="${cardX + 14}" y="384" font-family="${FONT_SANS}" font-size="9" font-weight="700" fill="${integrityCol}">${escapeXml(integrityText)}</text>`,
    `<text x="${cardX + 14}" y="402" font-family="${FONT_MONO}" font-size="8.8" fill="${t.muted}">ΔZ(x,y) = Z_new − Z_fixed + ΔZ_shift</text>`,
    `<text x="28" y="441" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" fill="${t.sevLow}">REDUCED (−ΔZ)</text>`,
    ...redSwatches,
    `<text x="249" y="441" text-anchor="middle" font-family="${FONT_MONO}" font-size="9.5" font-weight="700" fill="${t.muted}">0</text>`,
    ...newSwatches,
    `<text x="372" y="441" font-family="${FONT_SANS}" font-size="9.5" font-weight="700" fill="${t.sevCritical}">NEW PEAK (+ΔZ)</text>`,
    `<circle cx="35" cy="466" r="5.5" fill="${t.sevLow}" stroke="${t.card}" stroke-width="1"/>`,
    `<text x="46" y="470" font-family="${FONT_SANS}" font-size="9.5" fill="${t.muted}">Fixed (Reduced Basin)</text>`,
    `<polygon points="184,460 190,466 184,472 178,466" fill="${t.sevCritical}" stroke="${t.card}" stroke-width="1"/>`,
    `<text x="196" y="470" font-family="${FONT_SANS}" font-size="9.5" fill="${t.muted}">New / Escalated Risk</text>`,
    `<circle cx="330" cy="466" r="5.5" fill="none" stroke="${t.subtle}" stroke-width="1.3" stroke-dasharray="2.5 2"/>`,
    `<text x="341" y="470" font-family="${FONT_SANS}" font-size="9.5" fill="${t.muted}">Persisting</text>`,
    `<circle cx="418" cy="466" r="5.5" fill="${t.sevHighBg}" stroke="${t.sevHigh}" stroke-width="1.2" stroke-dasharray="2 2"/>`,
    `<text x="429" y="470" font-family="${FONT_SANS}" font-size="9.5" fill="${t.muted}">Not Rechecked (Unverified)</text>`,
    `</svg>`,
  ].join('\n');
}

/**
 * Render all 7 executive SVG charts as `{ filename: svgString }` (+ `risk-surface-delta.svg`
 * when `report.baselineDelta.available === true`).
 */
function renderExecutiveSvgBundle(rawReport, themeName = 'light') {
  const report = ensureVisualReportConsistent(rawReport);
  const bundle = {
    'risk-scorecard.svg': renderExecutiveScorecardSvg(report, themeName),
    'corroboration-matrix.svg': renderCorroborationMatrixSvg(report, themeName),
    'risk-surface.svg': renderRiskSurfaceSvg(report, themeName),
    'remediation-roi.svg': renderRemediationRoiSvg(report, themeName),
    'risk-matrix.svg': renderRiskMatrixSvg(report, themeName),
    'org-risk-map.svg': renderOrgRiskExposureSvg(report, themeName),
    'source-attribution.svg': renderSourceAttributionSvg(report, themeName),
  };
  if (report.baselineDelta && report.baselineDelta.available === true) {
    bundle['risk-surface-delta.svg'] = renderRiskSurfaceDeltaSvg(report, themeName);
  }
  return bundle;
}

function renderMarkdownCoverageSection(cov) {
  if (!cov || cov.available !== true) return [];
  const statusLabel = cov.isProvisional ? 'PROVISIONAL (LOW COVERAGE)' : 'VERIFIED COVERAGE';
  const unreadTb = Array.isArray(cov.unreadTrustBoundaryFiles) ? cov.unreadTrustBoundaryFiles : [];
  const grepOnly = Array.isArray(cov.grepOnlyFiles) ? cov.grepOnlyFiles : [];
  const skipped = Array.isArray(cov.skippedFiles) ? cov.skippedFiles : [];
  const reasons = Array.isArray(cov.provisionalReasons) ? cov.provisionalReasons : [];
  const byAgent = Array.isArray(cov.byAgent) ? cov.byAgent : [];

  const section = ['## Audit Coverage & Confidence', ''];
  if (cov.isProvisional) {
    section.push(
      '> [!WARNING]',
      '> **PROVISIONAL (LOW COVERAGE):** Shallow or incomplete audit coverage detected — readiness posture is provisional and must not be treated as a complete sign-off.'
    );
    for (const reason of reasons) {
      section.push(`> - ${reason}`);
    }
    section.push('');
  }

  section.push(
    `- **Confidence Posture:** \`${statusLabel}\` · **Full-Read Byte Coverage:** \`${cov.byteCoveragePct}%\` (\`${formatBytesHuman(cov.fullReadBytes)} / ${formatBytesHuman(cov.totalBytes)}\`) · **Full-Read File Coverage:** \`${cov.fileCoveragePct}%\` (\`${cov.fullReadFiles || 0}/${cov.totalFiles} files\`) · **Trust-Boundary Full Reads:** \`${cov.trustBoundaryRead}/${cov.trustBoundaryTotal}\``
  );
  if (unreadTb.length > 0) {
    section.push(
      `- **Unread Trust-Boundary Alert (${unreadTb.length}):** ${unreadTb.map((p) => `\`${escapeMdCell(p)}\``).join(', ')}`
    );
  }
  if (grepOnly.length > 0) {
    section.push(
      `- **Grep-Only / Skimmed Files (${grepOnly.length}):** ${grepOnly.map((p) => `\`${escapeMdCell(p)}\``).join(', ')}`
    );
  }
  if (skipped.length > 0) {
    section.push(
      `- **Skipped / NOT CHECKED Files (${skipped.length}):** ${skipped.map((p) => `\`${escapeMdCell(p)}\``).join(', ')}`
    );
  }
  section.push('');

  if (byAgent.length > 0) {
    section.push(
      '| Crew Agent | Handle | Full-Read Bytes | Byte Coverage | Full-Read Files | Grep-Only | Skipped | Trust Boundaries Read |',
      '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |'
    );
    for (const a of byAgent) {
      const grepList = Array.isArray(a.grepFiles) ? a.grepFiles : [];
      const skipList = Array.isArray(a.skippedFiles) ? a.skippedFiles : [];
      const tbList = Array.isArray(a.trustBoundaryReadFiles) ? a.trustBoundaryReadFiles : [];
      const grepCell =
        (a.grepCount || 0) > 0 && grepList.length > 0
          ? `${a.grepCount} (${grepList.slice(0, 3).map((p) => `\`${escapeMdCell(p)}\``).join(', ')}${grepList.length > 3 ? `, +${grepList.length - 3}` : ''})`
          : `${a.grepCount || 0}`;
      const skipCell =
        (a.skippedCount || 0) > 0 && skipList.length > 0
          ? `${a.skippedCount} (${skipList.slice(0, 3).map((p) => `\`${escapeMdCell(p)}\``).join(', ')}${skipList.length > 3 ? `, +${skipList.length - 3}` : ''})`
          : `${a.skippedCount || 0}`;
      const tbCell =
        tbList.length > 0
          ? `${tbList.length} (${tbList.slice(0, 3).map((p) => `\`${escapeMdCell(p)}\``).join(', ')}${tbList.length > 3 ? `, +${tbList.length - 3}` : ''})`
          : `${tbList.length}`;
      section.push(
        `| **${escapeMdCell(a.displayName || a.handle)}** | \`@${escapeMdCell(a.handle)}\` | ${formatBytesHuman(a.fullReadBytes)} | \`${a.byteCoveragePct}%\` | ${a.fullReadFiles || 0} | ${grepCell} | ${skipCell} | ${tbCell} |`
      );
    }
    section.push('');
  }

  return section;
}

function renderMarkdownBaselineDeltaSection(delta) {
  if (!delta || delta.available !== true) return [];
  const persisting = Array.isArray(delta.persisting) ? delta.persisting : [];
  const fixed = Array.isArray(delta.fixed) ? delta.fixed : [];
  const newFindings = Array.isArray(delta.newFindings) ? delta.newFindings : [];
  const notRechecked = Array.isArray(delta.notRechecked) ? delta.notRechecked : [];
  const counts = delta.counts || {
    persisting: persisting.length,
    fixed: fixed.length,
    newFindings: newFindings.length,
    notRechecked: notRechecked.length,
    coverageGapNotRechecked: notRechecked.filter((i) => !i.fileWasCoveredInRun2).length,
    coveredNotRechecked: notRechecked.filter((i) => Boolean(i.fileWasCoveredInRun2)).length,
  };
  const rsd = delta.riskSurfaceDelta && typeof delta.riskSurfaceDelta === 'object' ? delta.riskSurfaceDelta : null;

  const section = ['## Baseline Regression Delta', ''];

  if (rsd) {
    const signedDelta = `${Number(rsd.netVolumeDelta || 0) > 0 ? '+' : ''}${Number(rsd.netVolumeDelta || 0).toFixed(1)}`;
    const signedPct = `${Number(rsd.netDeltaPercent || 0) > 0 ? '+' : ''}${Number(rsd.netDeltaPercent || 0).toFixed(1)}%`;
    section.push(
      `- **Risk Surface Volume Delta (ΔV):** \`${signedDelta} V\` (\`${signedPct}\`) · **Baseline:** \`${Number(rsd.baselineVolume || 0).toFixed(1)} V\` → **Current:** \`${Number(rsd.currentVolume || 0).toFixed(1)} V\` · **Verified Reduced:** \`-${Number(rsd.reducedVolume || 0).toFixed(1)} V\` · **New / Escalated:** \`+${Number(rsd.newVolume || 0).toFixed(1)} V\``
    );
  }

  if ((counts.coverageGapNotRechecked || 0) > 0) {
    section.push(
      '> [!WARNING]',
      `> **Coverage-Gap Alert:** ${counts.coverageGapNotRechecked} prior finding(s) were not rechecked because their file/range was not read in full during Run 2 (\`fileWasCoveredInRun2: false\`). Do not treat unverified omissions as fixed.`,
      ''
    );
  }

  section.push(
    `- **Baseline Comparison:** \`${delta.baselineCount ?? (persisting.length + fixed.length + notRechecked.length)}\` prior finding(s) vs \`${delta.currentCount ?? 0}\` Run-2 finding(s) (\`${delta.baselineCheckCount ?? 0}\` \`BASELINE_CHECK\` record(s)) · **Persisting:** \`${counts.persisting}\` · **Fixed:** \`${counts.fixed}\` · **New:** \`${counts.newFindings}\` · **Not Rechecked:** \`${counts.notRechecked}\` (\`${counts.coverageGapNotRechecked || 0}\` coverage-gap)`,
    '',
    '| Delta Bucket | Count | Classification Rule |',
    '| :--- | :---: | :--- |',
    `| **Persisting** | ${counts.persisting} | Confirmed \`persisting\` via \`BASELINE_CHECK\` or matched in Run 2 |`,
    `| **Fixed** | ${counts.fixed} | Confirmed \`fixed\` with concrete evidence via \`BASELINE_CHECK\` (not re-reported) |`,
    `| **New** | ${counts.newFindings} | Newly discovered in Run 2 matching no baseline finding |`,
    `| **Not Rechecked** | ${counts.notRechecked} | Unmatched & unverified (includes \`unable_to_verify\` and Run-2 coverage gaps) |`,
    ''
  );

  if (persisting.length > 0) {
    section.push(
      `### Persisting (${persisting.length})`,
      '',
      '| Baseline ID | Severity | Title | Location | Match Basis | Run-2 ID |',
      '| :--- | :--- | :--- | :--- | :--- | :--- |'
    );
    for (const p of persisting) {
      const run2Id = p.currentFindingId ? `\`${escapeMdCell(p.currentFindingId)}\`` : '—';
      const basis = p.conflictingFixedCheck
        ? `${escapeMdCell(p.matchedBy || 'run2_match')} (overrode conflicting fixed check)`
        : escapeMdCell(p.matchedBy || 'run2_match');
      section.push(
        `| \`${escapeMdCell(p.baselineId)}\` | \`${escapeMdCell(String(p.severity || 'medium').toUpperCase())}\` | **${escapeMdCell(p.title)}** | \`${escapeMdCell(p.location || 'repository')}\` | \`${basis}\` | ${run2Id} |`
      );
    }
    section.push('');
  }

  if (fixed.length > 0) {
    section.push(
      `### Fixed (${fixed.length})`,
      '',
      '| Baseline ID | Severity | Title | Location | Verification Evidence |',
      '| :--- | :--- | :--- | :--- | :--- |'
    );
    for (const f of fixed) {
      section.push(
        `| \`${escapeMdCell(f.baselineId)}\` | \`${escapeMdCell(String(f.severity || 'medium').toUpperCase())}\` | **${escapeMdCell(f.title)}** | \`${escapeMdCell(f.verifiedLocation || f.location || 'repository')}\` | ${escapeMdCell(f.evidence || '—')} |`
      );
    }
    section.push('');
  }

  if (newFindings.length > 0) {
    section.push(
      `### New Findings (${newFindings.length})`,
      '',
      '| Run-2 ID | Severity | Bucket | Title | Location |',
      '| :--- | :--- | :--- | :--- | :--- |'
    );
    for (const nf of newFindings) {
      section.push(
        `| \`${escapeMdCell(nf.id || 'NEW')}\` | \`${escapeMdCell(String(nf.severity || 'medium').toUpperCase())}\` | \`${escapeMdCell(nf.bucket || 'scalability')}\` | **${escapeMdCell(nf.title)}** | \`${escapeMdCell(nf.location || 'repository')}\` |`
      );
    }
    section.push('');
  }

  if (notRechecked.length > 0) {
    section.push(
      `### Not Rechecked (${notRechecked.length})`,
      '',
      '| Baseline ID | Severity | Title | Location | Run-2 File Covered | Status / Reason |',
      '| :--- | :--- | :--- | :--- | :---: | :--- |'
    );
    for (const nr of notRechecked) {
      const covCell = nr.fileWasCoveredInRun2 ? '`yes`' : '`no (coverage gap)`';
      const detailCell = nr.reason
        ? `\`${escapeMdCell(nr.checkStatus || 'missing')}\` — ${escapeMdCell(nr.reason)}`
        : `\`${escapeMdCell(nr.checkStatus || 'missing')}\``;
      section.push(
        `| \`${escapeMdCell(nr.baselineId)}\` | \`${escapeMdCell(String(nr.severity || 'medium').toUpperCase())}\` | **${escapeMdCell(nr.title)}** | \`${escapeMdCell(nr.location || 'repository')}\` | ${covCell} | ${detailCell} |`
      );
    }
    section.push('');
  }

  return section;
}

function renderMarkdownExecutiveSummarySection(execSummary) {
  if (!execSummary || typeof execSummary !== 'object') return [];
  const section = ['## Executive Summary', ''];
  if (execSummary.headline) {
    section.push(execSummary.headline, '');
  }
  if (execSummary.narrative) {
    section.push(`> **Agent Analysis:** ${execSummary.narrative}`, '');
  }
  const vectors = Array.isArray(execSummary.vectors) ? execSummary.vectors : [];
  if (vectors.length > 0) {
    section.push(
      '| Executive Vector | Readiness | Posture | Findings | What Was Found | What Needs to Happen Next |',
      '| :--- | :---: | :--- | :---: | :--- | :--- |'
    );
    for (const v of vectors) {
      const vecScoreCell =
        v.readinessScore === null || v.readinessScore === undefined || !Number.isFinite(Number(v.readinessScore))
          ? '`UNSCORED`'
          : `\`${v.readinessScore}/100\``;
      section.push(
        `| **${escapeMdCell(v.label)}** | ${vecScoreCell} | ${escapeMdCell(v.posture)} | ${v.findingCount} | ${escapeMdCell(v.whatWasFound)} | ${escapeMdCell(v.whatHappensNext)} |`
      );
    }
    section.push('');
  }
  const nextSteps = Array.isArray(execSummary.nextSteps) ? execSummary.nextSteps : [];
  if (nextSteps.length > 0) {
    section.push('### Priority Next Steps', '');
    for (const step of nextSteps) {
      const idTag = step.findingId ? `\`${escapeMdCell(step.findingId)}\` ` : '';
      const vecTag = step.bucketLabel ? `**[${escapeMdCell(step.bucketLabel)}]** ` : '';
      const locTag = step.location && step.location !== 'repository' ? ` (\`${escapeMdCell(step.location)}\`)` : '';
      section.push(`${step.priority}. ${idTag}${vecTag}${step.action}${locTag}`);
    }
    section.push('');
  }
  return section;
}

function renderMarkdownWaveOverviewSection(waveSummary, report) {
  if (!waveSummary || typeof waveSummary !== 'object') return [];
  const waves = Array.isArray(waveSummary.waves) ? waveSummary.waves : [];
  const byVector = Array.isArray(waveSummary.agentsByVector) ? waveSummary.agentsByVector : [];
  const fpCount =
    report && report.funnel && report.funnel.verification
      ? Number(report.funnel.verification.falsePositiveCount || 0)
      : 0;
  const fpSuffix = fpCount > 0 ? ` · **False Positives Quarantined:** \`${fpCount}\`` : '';
  const section = [
    '## Execution Overview — Agents & Waves',
    '',
    `- **Total Crew Agents:** \`${waveSummary.totalAgents}\` · **Waves Executed:** \`${waveSummary.totalWaves}\` · **Verified Findings:** \`${waveSummary.totalFindings}\`${fpSuffix}`,
  ];
  const activeVectors = byVector.filter((v) => v.agentCount > 0);
  if (activeVectors.length > 0) {
    const typeText = activeVectors
      .map((v) => `**${v.shortLabel} (${v.agentCount}):** ${v.agents.join(', ')}`)
      .join(' · ');
    section.push(`- **Agent Types by Vector:** ${typeText}`);
  }
  section.push('');
  if (waves.length > 0) {
    section.push(
      '| Wave | Stage | Agents | Agent Roster | Findings | Crit / High / Med / Low |',
      '| :--- | :--- | :---: | :--- | :---: | :---: |'
    );
    for (const w of waves) {
      const sc = w.severityCounts || { critical: 0, high: 0, medium: 0, low: 0, total: w.findingCount || 0 };
      const rosterText =
        Array.isArray(w.agents) && w.agents.length > 0
          ? w.agents.map((a) => `${a.displayName} (${a.bucketLabel})`).join(', ')
          : '—';
      section.push(
        `| **Wave ${w.waveIndex}** (\`${escapeMdCell(w.flashmob)}\`) | ${escapeMdCell(w.stage)} | ${w.agentCount} | ${escapeMdCell(rosterText)} | **${w.findingCount}** | ${sc.critical} / ${sc.high} / ${sc.medium} / ${sc.low} |`
      );
    }
    section.push('');
  }
  return section;
}

/**
 * Render an executive-ready Markdown report with the Executive Dashboard at the
 * top, followed by the 4-Vector Executive Summary, concise Agents & Waves
 * Execution Overview, supporting risk charts, optional Baseline Regression
 * Delta, 4-bucket finding groups, Audit Coverage & Confidence at the bottom
 * alongside agent attribution, and the Verifiable VVU ledger.
 */
function renderExecutiveMarkdownReport(rawReport, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const report = ensureVisualReportConsistent(rawReport, opts);
  let assetsRelDir = null;
  if (typeof opts.assetsRelDir === 'string' && opts.assetsRelDir.trim()) {
    let trimmedDir = opts.assetsRelDir.trim();
    while (trimmedDir.length > 1 && trimmedDir.endsWith('/')) {
      trimmedDir = trimmedDir.slice(0, -1);
    }
    assetsRelDir = trimmedDir;
  }

  const c = report.severityCounts || { critical: 0, high: 0, medium: 0, low: 0, total: 0, corroborated: 0 };
  const cov = report.coverage && report.coverage.available === true ? report.coverage : null;
  const delta = report.baselineDelta && report.baselineDelta.available === true ? report.baselineDelta : null;
  const covHeaderSuffix = cov
    ? ` · **Byte Coverage:** \`${cov.byteCoveragePct}%\` (${cov.fullReadFiles || 0}/${cov.totalFiles} full files${cov.trustBoundaryTotal > 0 ? `, ${cov.trustBoundaryRead}/${cov.trustBoundaryTotal} trust boundaries` : ''})`
    : '';
  const profDesc = describeApplicationProfile(report);
  const mdSensSignals =
    profDesc.topSignals.length > 0
      ? ` (${profDesc.topSignals.map((s) => `\`${escapeMdCell(s)}\``).join(', ')})`
      : '';
  const suppressed = report.headlineScoreSuppressed === true || report.readinessScore === null;
  const mdProfileLine = `> **Application Profile (\`${escapeMdCell(profDesc.scoringModel)}\`):** **Scale Tier:** \`${escapeMdCell(profDesc.scaleSummary)}\` · **Data Sensitivity:** \`${escapeMdCell(profDesc.sensitivityLabel)}\`${mdSensSignals} · **Deployment Exposure:** \`${escapeMdCell(profDesc.exposureLabel)}\``;
  const mdCeilingLines = !suppressed && profDesc.ceilingApplied
    ? [`> **Real-Risk Grade Ceiling:** ${escapeMdCell(profDesc.ceilingReason)}`]
    : [];
  const remediationRelPath =
    typeof opts.remediationRelPath === 'string' && opts.remediationRelPath.trim()
      ? opts.remediationRelPath.trim()
      : null;
  const scoreLabel =
    suppressed
      ? 'UNSCORED (suppressed)'
      : `\`${report.readinessScore}/100\` (**Grade ${report.riskGrade}** · **${report.overallPosture}**)`;
  const ea = report.executionAccounting;
  const execSuffix = ea
    ? ` · **Execution:** roles=${ea.plannedRoles}, launched=${ea.launchedWorkers}, completed=${ea.completedWorkers}, independentVerdicts=${ea.independentVerdicts}${ea.soloNotes > 0 ? `, soloNotes=${ea.soloNotes}` : ''}${ea.failedLaunches > 0 ? `, failedLaunches=${ea.failedLaunches}` : ''}`
    : '';
  const lines = [
    `# ${report.title}`,
    '',
    `> **Readiness Score:** ${scoreLabel} · **Total Findings:** ${c.total} (${c.critical} Critical, ${c.high} High, ${c.medium} Medium, ${c.low} Low) · **Corroborated (2+ Agents):** ${c.corroborated} · **Crew Agents:** ${report.agentCount}${execSuffix}${covHeaderSuffix}`,
    mdProfileLine,
    ...mdCeilingLines,
    ...(remediationRelPath
      ? [`> **Agent Remediation Playbook (hand this single file to a coding agent to fix all findings):** \`${remediationRelPath}\``]
      : []),
    '',
    '## Executive Risk Dashboard',
    '',
  ];

  if (assetsRelDir) {
    lines.push(`![Executive Risk Scorecard](${assetsRelDir}/risk-scorecard.svg)`, '');
    if (delta) {
      lines.push(`![Executive Risk Surface Delta — Reduced vs. New Exposure](${assetsRelDir}/risk-surface-delta.svg)`, '');
    }
  } else {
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
    ...renderMarkdownExecutiveSummarySection(report.executiveSummary),
    ...renderMarkdownWaveOverviewSection(report.waveSummary, report)
  );

  if (assetsRelDir) {
    lines.push(
      '## Detailed Risk Visualizations',
      '',
      `![Executive Topographic Risk Surface](${assetsRelDir}/risk-surface.svg)`,
      '',
      `![Cross-Agent Corroboration Matrix](${assetsRelDir}/corroboration-matrix.svg)`,
      '',
      `![Remediation ROI Polar Risk Envelope](${assetsRelDir}/remediation-roi.svg)`,
      '',
      `![Risk Exposure Matrix](${assetsRelDir}/risk-matrix.svg)`,
      '',
      `![Application & Organizational Risk Exposure Map](${assetsRelDir}/org-risk-map.svg)`,
      '',
      `![Crew Persona Source Attribution](${assetsRelDir}/source-attribution.svg)`,
      ''
    );
  }

  if (report.riskSurface && report.riskSurface.remediationRoi) {
    const rs = report.riskSurface;
    const roi = rs.remediationRoi;
    const gSource = rs.graph ? rs.graph.source : 'none';
    const roiLiftText =
      report.headlineScoreSuppressed === true || report.readinessScore === null
        ? '(headline Readiness score suppressed pending launch and independent verification evidence)'
        : `and lifts Readiness from **Grade ${report.riskGrade} (${report.readinessScore}/100)** to **Grade ${roi.projectedRiskGrade} (${roi.projectedReadinessScore}/100)**`;
    lines.push(
      '## Risk Surface & Remediation ROI',
      '',
      `- **Total Risk Surface Volume (V):** \`${Number(rs.totalVolume || 0).toFixed(2)}\` · **Peak Elevation (Z_max):** \`${Number(rs.maxZ || 0).toFixed(2)}\` · **Graph Blast Engine:** \`${gSource}\`${rs.graph && rs.graph.matchedFindings > 0 ? ` (${rs.graph.matchedFindings} finding(s) matched, max fan-in ${rs.graph.maxFanIn})` : ''}`,
      `- **Top-${roi.topK} Remediation ROI (ΔV):** Fixing ${roi.topFixes.map((t) => `\`${t.id}\``).join(', ') || 'none'} eliminates **${Number(roi.deltaPercent || 0).toFixed(1)}%** of total organizational risk surface ${roiLiftText}.`,
      ''
    );
  }

  lines.push(
    '## Organizational Risk Exposure Summary',
    '',
    '| Business / Org Risk | Posture | Findings | Critical | High | Medium | Low | Business Impact |',
    '| :--- | :--- | :---: | :---: | :---: | :---: | :---: | :--- |'
  );
  for (const r of report.orgRisks || []) {
    const rPosture = suppressed ? 'UNSCORED' : r.posture;
    lines.push(
      `| **${r.label}** | ${rPosture} | ${r.counts.total} | ${r.counts.critical} | ${r.counts.high} | ${r.counts.medium} | ${r.counts.low} | ${r.businessImpact} |`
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
    const bScoreCell =
      suppressed || b.readinessScore === null || b.readinessScore === undefined || !Number.isFinite(Number(b.readinessScore))
        ? '`UNSCORED`'
        : `${b.readinessScore}/100`;
    const bPostureCell = suppressed ? 'UNSCORED' : b.posture;
    lines.push(
      `| **${b.label}** | ${bScoreCell} | ${bPostureCell} | ${bc.total} | ${bc.critical} / ${bc.high} / ${bc.medium} / ${bc.low} | ${sources} |`
    );
  }
  lines.push('');

  lines.push(
    ...renderMarkdownBaselineDeltaSection(delta)
  );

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
      const ctxPills = buildFindingContextPills(f, 'light').map((p) => `\`${escapeMdCell(p.label)}\``);
      const sevCell =
        ctxPills.length > 0
          ? `\`${f.severity.toUpperCase()}\` ${ctxPills.join(' ')}`
          : `\`${f.severity.toUpperCase()}\``;
      lines.push(
        `| \`${f.id}\` | ${sevCell} | ${src} | \`${f.orgRisk}\` | ${escapeMdCell(titleCell)} | \`${escapeMdCell(f.location)}\` | ${escapeMdCell(fixCell)} |`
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

  if (options.includeDebrief !== false && (report.masteryDebrief || (Array.isArray(report.findings) && report.findings.length > 0))) {
    const debriefObj = report.masteryDebrief || buildMasteryDebrief({
      report,
      slug: report.slug || 'audit',
      project: report.target || 'repository',
      kind: 'audit',
    });
    const mdDebrief = renderDebriefMarkdown(debriefObj, { depth: options.debriefDepth || 'practitioner' })
      .replace(/^# /m, '## ')
      .replace(/^## /gm, '### ');
    lines.push('', mdDebrief.trim());
  }

  const mdCoverageLines = renderMarkdownCoverageSection(cov);
  if (mdCoverageLines.length > 0) {
    lines.push('', ...mdCoverageLines);
  }
  const mdTurnCapAlerts = Array.isArray(report.turnCapAlerts)
    ? report.turnCapAlerts
    : cov && Array.isArray(cov.turnCapAlerts)
      ? cov.turnCapAlerts
      : [];
  if (mdTurnCapAlerts.length > 0) {
    lines.push(
      '',
      '> [!WARNING]',
      `> **⚠ Agent Turn Cap Hit (${mdTurnCapAlerts.length}):** ${mdTurnCapAlerts.map((a) => a.message || `@${a.handle} hit turn cap`).join(' · ')} — raise \`--max-turns\` or split into smaller shards.`
    );
  }

  if (report.verifiableWins && Array.isArray(report.verifiableWins.perAgentValue) && report.verifiableWins.perAgentValue.length > 0) {
    const vw = report.verifiableWins;
    lines.push(
      '',
      '## Verifiable Per-Agent VVU & Wins Ledger',
      '',
      `> **Total Verified VVUs:** \`${Number(vw.totalVerifiedVvu || 0).toFixed(2)} VV\` · **Verified Wins:** ${vw.verifiedCount} · **Quarantined (Unverified, 0 VV):** ${vw.unverifiedCount} · **Schema:** \`${vw.schema}\``,
      '',
      '| Crew Persona | Verified VVUs | Verified Wins | Unverified (0 VV) | Corroborated Saves | Top Verified Win | Proof Digest (SHA-256) |',
      '| :--- | :---: | :---: | :---: | :---: | :--- | :--- |'
    );
    for (const a of vw.perAgentValue) {
      const topWin = a.topWinTitle ? escapeMdCell(a.topWinTitle) : '—';
      const proofPreview = a.proofHashes && a.proofHashes.length > 0 ? `\`${a.proofHashes[0]}…\`` : '—';
      lines.push(
        `| **${a.displayName}** | \`${Number(a.totalVvu || 0).toFixed(2)}\` | ${a.verifiedWins} | ${a.unverifiedCount} | ${a.corroboratedSaves} | ${topWin} | ${proofPreview} |`
      );
    }
  }

  if (report.funnel && typeof report.funnel === 'object') {
    const confirmedFindings = Array.isArray(report.findings) ? report.findings : [];
    const quarantinedFps =
      report.funnel.verification && Array.isArray(report.funnel.verification.quarantinedFalsePositives)
        ? report.funnel.verification.quarantinedFalsePositives
        : [];
    const structuredCov = Array.isArray(report.funnel.structuredCoverageLines)
      ? report.funnel.structuredCoverageLines
      : [];

    const cleanPipeVal = (val) =>
      String(val ?? '')
        .replace(/[\r\n]+/g, ' ')
        .split('|')
        .join('/')
        .trim();

    if (confirmedFindings.length > 0 || quarantinedFps.length > 0 || structuredCov.length > 0) {
      lines.push('', '## Machine-Readable Audit Ledger');

      if (confirmedFindings.length > 0) {
        lines.push('', '### Confirmed Structured Findings', '');
        confirmedFindings.forEach((f, idx) => {
          const fid = cleanPipeVal(f.id || `F-${String(idx + 1).padStart(3, '0')}`);
          const domain = cleanPipeVal(f.bucket || 'security');
          const sev = cleanPipeVal(f.severity || 'medium');
          const loc = cleanPipeVal(f.location || 'repository');
          const summary = cleanPipeVal(f.evidence ? `${f.title} — ${f.evidence}` : f.title);
          lines.push(
            `FINDING | id=${fid} | domain=${domain} | severity=${sev} | location=${loc} | summary=${summary}`
          );
        });
      }

      if (quarantinedFps.length > 0) {
        lines.push('', '### Quarantined False Positives (Verified Safe)', '');
        quarantinedFps.forEach((fp, idx) => {
          const fpId = `FP-${String(idx + 1).padStart(3, '0')}`;
          const loc = cleanPipeVal(fp.location || 'repository');
          const ev = cleanPipeVal(fp.verifierEvidence || fp.title || 'Verified safe false positive');
          lines.push(
            `VERIFY_FINDING | id=${fpId} | verdict=false_positive | location=${loc} | evidence=${ev}`
          );
        });
      }

      if (structuredCov.length > 0) {
        lines.push('', '### Verified File Coverage Records', '');
        for (const covLine of structuredCov) {
          lines.push(covLine);
        }
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

function renderHtmlCoverageSection(cov, t, reportTurnCapAlerts = []) {
  const turnCapAlerts = Array.isArray(reportTurnCapAlerts) && reportTurnCapAlerts.length > 0
    ? reportTurnCapAlerts
    : cov && Array.isArray(cov.turnCapAlerts)
      ? cov.turnCapAlerts
      : [];
  if (!cov || cov.available !== true) {
    if (turnCapAlerts.length === 0) return '';
    const capItems = turnCapAlerts.map((a) => `<li>${escapeXml(a.message || `@${a.handle} hit turn cap`)}</li>`).join('');
    return `<section class="card coverage-card"><h2>Agent Turn Cap Alert <span class="badge" style="border-color:${t.sevHigh};color:${t.sevHigh};background:${t.sevHighBg}">TURN CAP HIT (${turnCapAlerts.length})</span></h2><div class="coverage-alert"><strong>⚠ AGENT TURN CAP HIT (${turnCapAlerts.length}):</strong> One or more audit agents reached their turn limit before completing full coverage — re-run with a higher <code>--max-turns</code> or smaller shard.<ul>${capItems}</ul></div></section>`;
  }
  const statusLabel = cov.isProvisional ? 'PROVISIONAL (LOW COVERAGE)' : 'VERIFIED COVERAGE';
  const badgeCol = cov.isProvisional ? t.sevHigh : t.sevLow;
  const badgeBg = cov.isProvisional ? t.sevHighBg : t.sevLowBg;
  const unreadTb = Array.isArray(cov.unreadTrustBoundaryFiles) ? cov.unreadTrustBoundaryFiles : [];
  const grepOnly = Array.isArray(cov.grepOnlyFiles) ? cov.grepOnlyFiles : [];
  const skipped = Array.isArray(cov.skippedFiles) ? cov.skippedFiles : [];
  const reasons = Array.isArray(cov.provisionalReasons) ? cov.provisionalReasons : [];
  const byAgent = Array.isArray(cov.byAgent) ? cov.byAgent : [];

  const alertParts = [];
  if (turnCapAlerts.length > 0) {
    const capItems = turnCapAlerts.map((a) => `<li>${escapeXml(a.message || `@${a.handle} hit turn cap`)}</li>`).join('');
    alertParts.push(
      `<div class="coverage-alert"><strong>⚠ AGENT TURN CAP HIT (${turnCapAlerts.length}):</strong> One or more audit agents reached their turn limit before completing full coverage — re-run with a higher <code>--max-turns</code> or smaller shard.<ul>${capItems}</ul></div>`
    );
  }
  if (cov.isProvisional) {
    const reasonItems = reasons.map((r) => `<li>${escapeXml(r)}</li>`).join('');
    alertParts.push(
      `<div class="coverage-alert"><strong>PROVISIONAL (LOW COVERAGE):</strong> Shallow or incomplete audit coverage detected — readiness posture is provisional and must not be treated as a complete sign-off.${reasonItems ? `<ul>${reasonItems}</ul>` : ''}</div>`
    );
  }
  if (unreadTb.length > 0) {
    alertParts.push(
      `<div class="coverage-alert"><strong>Unread Trust-Boundary Files (${unreadTb.length}):</strong> ${unreadTb.map((p) => `<code>${escapeXml(p)}</code>`).join(', ')}</div>`
    );
  }
  if (grepOnly.length > 0) {
    alertParts.push(
      `<p class="muted"><strong>Grep-Only / Skimmed Files (${grepOnly.length}):</strong> ${grepOnly.map((p) => `<code>${escapeXml(p)}</code>`).join(', ')}</p>`
    );
  }
  if (skipped.length > 0) {
    alertParts.push(
      `<p class="muted"><strong>Skipped / NOT CHECKED Files (${skipped.length}):</strong> ${skipped.map((p) => `<code>${escapeXml(p)}</code>`).join(', ')}</p>`
    );
  }

  const agentTable =
    byAgent.length === 0
      ? `<p class="empty">No per-agent COVERAGE records reported on board.</p>`
      : `<div class="table-wrap" tabindex="0" role="region" aria-label="Per-Agent Audit Coverage"><table class="coverage-table"><colgroup><col style="width:14%"><col style="width:11%"><col style="width:10%"><col style="width:9%"><col style="width:9%"><col style="width:15%"><col style="width:15%"><col style="width:17%"></colgroup><thead><tr><th>Crew Agent</th><th>Handle</th><th>Full-Read Bytes</th><th>Byte Coverage</th><th>Full-Read Files</th><th>Grep-Only</th><th>Skipped</th><th>Trust Boundaries Read</th></tr></thead><tbody>${byAgent
          .map((a) => {
            const grepList = Array.isArray(a.grepFiles) ? a.grepFiles : [];
            const skipList = Array.isArray(a.skippedFiles) ? a.skippedFiles : [];
            const tbList = Array.isArray(a.trustBoundaryReadFiles) ? a.trustBoundaryReadFiles : [];
            const grepHtml =
              (a.grepCount || 0) > 0 && grepList.length > 0
                ? `${a.grepCount} (${grepList.slice(0, 3).map((p) => `<code>${escapeXml(p)}</code>`).join(', ')}${grepList.length > 3 ? `, +${grepList.length - 3}` : ''})`
                : `${a.grepCount || 0}`;
            const skipHtml =
              (a.skippedCount || 0) > 0 && skipList.length > 0
                ? `${a.skippedCount} (${skipList.slice(0, 3).map((p) => `<code>${escapeXml(p)}</code>`).join(', ')}${skipList.length > 3 ? `, +${skipList.length - 3}` : ''})`
                : `${a.skippedCount || 0}`;
            const tbHtml =
              tbList.length > 0
                ? `${tbList.length} (${tbList.slice(0, 3).map((p) => `<code>${escapeXml(p)}</code>`).join(', ')}${tbList.length > 3 ? `, +${tbList.length - 3}` : ''})`
                : '0';
            return `<tr><td><strong>${escapeXml(a.displayName || a.handle)}</strong></td><td><code>@${escapeXml(a.handle)}</code></td><td><code>${escapeXml(formatBytesHuman(a.fullReadBytes))}</code></td><td><code>${a.byteCoveragePct}%</code></td><td>${a.fullReadFiles || 0}</td><td>${grepHtml}</td><td>${skipHtml}</td><td>${tbHtml}</td></tr>`;
          })
          .join('')}</tbody></table></div>`;

  return `<section class="card audit-coverage"><h2>Audit Coverage &amp; Confidence <span class="pill" style="background:${badgeBg};border-color:${badgeCol};color:${badgeCol}">${escapeXml(statusLabel)}</span></h2><p class="muted">Full-Read Byte Coverage: <strong>${cov.byteCoveragePct}%</strong> (<code>${escapeXml(formatBytesHuman(cov.fullReadBytes))} / ${escapeXml(formatBytesHuman(cov.totalBytes))}</code>) · Full-Read File Coverage: <strong>${cov.fileCoveragePct}%</strong> (<code>${cov.fullReadFiles || 0}/${cov.totalFiles}</code> files) · Trust-Boundary Full Reads: <strong>${cov.trustBoundaryRead}/${cov.trustBoundaryTotal}</strong></p>${alertParts.join('')}${agentTable}</section>`;
}

function renderHtmlBaselineDeltaSection(delta, t) {
  if (!delta || delta.available !== true) return '';
  const persisting = Array.isArray(delta.persisting) ? delta.persisting : [];
  const fixed = Array.isArray(delta.fixed) ? delta.fixed : [];
  const newFindings = Array.isArray(delta.newFindings) ? delta.newFindings : [];
  const notRechecked = Array.isArray(delta.notRechecked) ? delta.notRechecked : [];
  const counts = delta.counts || {
    persisting: persisting.length,
    fixed: fixed.length,
    newFindings: newFindings.length,
    notRechecked: notRechecked.length,
    coverageGapNotRechecked: notRechecked.filter((i) => !i.fileWasCoveredInRun2).length,
    coveredNotRechecked: notRechecked.filter((i) => Boolean(i.fileWasCoveredInRun2)).length,
  };

  const pills = [
    `<span class="pill" style="background:${t.sevCriticalBg};border-color:${t.sevCritical};color:${t.sevCritical}">Persisting: ${counts.persisting}</span>`,
    `<span class="pill" style="background:${t.sevLowBg};border-color:${t.sevLow};color:${t.sevLow}">Fixed: ${counts.fixed}</span>`,
    `<span class="pill" style="background:${t.sevMediumBg};border-color:${t.sevMedium};color:${t.sevMedium}">New: ${counts.newFindings}</span>`,
    `<span class="pill" style="background:${t.sevHighBg};border-color:${t.sevHigh};color:${t.sevHigh}">Not Rechecked: ${counts.notRechecked}</span>`,
  ].join(' ');

  const alertHtml =
    (counts.coverageGapNotRechecked || 0) > 0
      ? `<div class="coverage-alert"><strong>Coverage-Gap Alert:</strong> ${counts.coverageGapNotRechecked} prior finding(s) were not rechecked because their file/range was not read in full during Run 2 (<code>fileWasCoveredInRun2: false</code>). Do not treat unverified omissions as fixed.</div>`
      : '';

  const tables = [];
  if (persisting.length > 0) {
    tables.push(
      `<h3>Persisting (${persisting.length})</h3><div class="table-wrap" tabindex="0" role="region" aria-label="Persisting Findings"><table class="delta-table"><thead><tr><th>Baseline ID</th><th>Severity</th><th>Title</th><th>Location</th><th>Match Basis</th><th>Run-2 ID</th></tr></thead><tbody>${persisting
        .map((p) => {
          const sevCol = severityColor(p.severity, t);
          const basis = p.conflictingFixedCheck
            ? `${p.matchedBy || 'run2_match'} (overrode fixed check)`
            : p.matchedBy || 'run2_match';
          return `<tr><td><code>${escapeXml(p.baselineId)}</code></td><td><span class="pill sev" style="border-color:${sevCol};color:${sevCol}">${escapeXml(String(p.severity || 'medium').toUpperCase())}</span></td><td><strong>${escapeXml(p.title)}</strong></td><td><code>${escapeXml(p.location || 'repository')}</code></td><td><code>${escapeXml(basis)}</code></td><td>${p.currentFindingId ? `<code>${escapeXml(p.currentFindingId)}</code>` : '—'}</td></tr>`;
        })
        .join('')}</tbody></table></div>`
    );
  }
  if (fixed.length > 0) {
    tables.push(
      `<h3>Fixed (${fixed.length})</h3><div class="table-wrap" tabindex="0" role="region" aria-label="Fixed Findings"><table class="delta-table"><thead><tr><th>Baseline ID</th><th>Severity</th><th>Title</th><th>Location</th><th>Verification Evidence</th></tr></thead><tbody>${fixed
        .map((f) => {
          const sevCol = severityColor(f.severity, t);
          return `<tr><td><code>${escapeXml(f.baselineId)}</code></td><td><span class="pill sev" style="border-color:${sevCol};color:${sevCol}">${escapeXml(String(f.severity || 'medium').toUpperCase())}</span></td><td><strong>${escapeXml(f.title)}</strong></td><td><code>${escapeXml(f.verifiedLocation || f.location || 'repository')}</code></td><td>${escapeXml(f.evidence || '—')}</td></tr>`;
        })
        .join('')}</tbody></table></div>`
    );
  }
  if (newFindings.length > 0) {
    tables.push(
      `<h3>New Findings (${newFindings.length})</h3><div class="table-wrap" tabindex="0" role="region" aria-label="New Findings"><table class="delta-table"><thead><tr><th>Run-2 ID</th><th>Severity</th><th>Bucket</th><th>Title</th><th>Location</th></tr></thead><tbody>${newFindings
        .map((nf) => {
          const sevCol = severityColor(nf.severity, t);
          return `<tr><td><code>${escapeXml(nf.id || 'NEW')}</code></td><td><span class="pill sev" style="border-color:${sevCol};color:${sevCol}">${escapeXml(String(nf.severity || 'medium').toUpperCase())}</span></td><td><code>${escapeXml(nf.bucket || 'scalability')}</code></td><td><strong>${escapeXml(nf.title)}</strong></td><td><code>${escapeXml(nf.location || 'repository')}</code></td></tr>`;
        })
        .join('')}</tbody></table></div>`
    );
  }
  if (notRechecked.length > 0) {
    tables.push(
      `<h3>Not Rechecked (${notRechecked.length})</h3><div class="table-wrap" tabindex="0" role="region" aria-label="Not Rechecked Findings"><table class="delta-table"><thead><tr><th>Baseline ID</th><th>Severity</th><th>Title</th><th>Location</th><th>Run-2 File Covered</th><th>Status / Reason</th></tr></thead><tbody>${notRechecked
        .map((nr) => {
          const sevCol = severityColor(nr.severity, t);
          const covPill = nr.fileWasCoveredInRun2
            ? `<span class="pill" style="background:${t.sevLowBg};border-color:${t.sevLow};color:${t.sevLow}">Yes</span>`
            : `<span class="pill" style="background:${t.sevHighBg};border-color:${t.sevHigh};color:${t.sevHigh}">No (Coverage Gap)</span>`;
          return `<tr><td><code>${escapeXml(nr.baselineId)}</code></td><td><span class="pill sev" style="border-color:${sevCol};color:${sevCol}">${escapeXml(String(nr.severity || 'medium').toUpperCase())}</span></td><td><strong>${escapeXml(nr.title)}</strong></td><td><code>${escapeXml(nr.location || 'repository')}</code></td><td>${covPill}</td><td><code>${escapeXml(nr.checkStatus || 'missing')}</code>${nr.reason ? `<div class="muted">${escapeXml(nr.reason)}</div>` : ''}</td></tr>`;
        })
        .join('')}</tbody></table></div>`
    );
  }

  return `<section class="card"><h2>Baseline Regression Delta</h2><p class="muted">Comparing <strong>${delta.baselineCount ?? 0}</strong> prior finding(s) against <strong>${delta.currentCount ?? 0}</strong> Run-2 finding(s) with <strong>${delta.baselineCheckCount ?? 0}</strong> <code>BASELINE_CHECK</code> record(s).</p><div style="display:flex;flex-wrap:wrap;gap:8px;margin-top:8px">${pills}</div>${alertHtml}${tables.join('')}</section>`;
}

function renderHtmlExecutiveSummarySection(execSummary, t) {
  if (!execSummary || typeof execSummary !== 'object') return '';
  const vectors = Array.isArray(execSummary.vectors) ? execSummary.vectors : [];
  const nextSteps = Array.isArray(execSummary.nextSteps) ? execSummary.nextSteps : [];
  const badgeHtml = execSummary.providedByAgent
    ? `<span class="badge">Agent Analysis</span>`
    : `<span class="badge">4-Vector Synthesis</span>`;

  const narrativeHtml = execSummary.narrative
    ? `<div class="agent-brief"><strong>Agent Analysis:</strong> ${escapeXml(execSummary.narrative)}</div>`
    : '';

  const vectorCards = vectors
    .map((v) => {
      const col = t.buckets[v.id] || t.accent;
      const pc = postureColors(v.posture, t);
      const vecPillScore =
        v.readinessScore === null || v.readinessScore === undefined || !Number.isFinite(Number(v.readinessScore))
          ? 'UNSCORED'
          : `${v.readinessScore}/100 · ${escapeXml(v.posture)}`;
      return `<div class="vector-card" style="border-left:4px solid ${col}">` +
        `<div class="vector-head"><strong>${escapeXml(v.label)}</strong><span class="pill" style="background:${pc.bg};border-color:${pc.fg};color:${pc.fg}">${vecPillScore}</span></div>` +
        `<div class="vector-row"><span class="vector-k">Found:</span> ${escapeXml(v.whatWasFound)}</div>` +
        `<div class="vector-row"><span class="vector-k">Next:</span> ${escapeXml(v.whatHappensNext)}</div>` +
        `</div>`;
    })
    .join('');

  const nextStepsHtml =
    nextSteps.length > 0
      ? `<div class="next-steps"><h3>Priority Next Steps</h3><ol>${nextSteps
          .map((s) => {
            const bCol = (s.bucket && t.buckets[s.bucket]) || t.accent;
            const idPart = s.findingId ? `<code>${escapeXml(s.findingId)}</code> ` : '';
            const vecPart = s.bucketLabel
              ? `<span class="pill" style="border-color:${bCol};color:${bCol}">${escapeXml(s.bucketLabel)}</span> `
              : '';
            const locPart = s.location && s.location !== 'repository' ? ` <code>${escapeXml(s.location)}</code>` : '';
            return `<li>${idPart}${vecPart}${escapeXml(s.action)}${locPart}</li>`;
          })
          .join('')}</ol></div>`
      : '';

  return `<section class="card exec-summary"><h2>Executive Summary ${badgeHtml}</h2><p class="exec-headline">${escapeXml(execSummary.headline || '')}</p>${narrativeHtml}<div class="vector-grid">${vectorCards}</div>${nextStepsHtml}</section>`;
}

function renderHtmlWaveOverviewSection(waveSummary, report, t) {
  if (!waveSummary || typeof waveSummary !== 'object') return '';
  const waves = Array.isArray(waveSummary.waves) ? waveSummary.waves : [];
  const byVector = Array.isArray(waveSummary.agentsByVector) ? waveSummary.agentsByVector : [];
  const fpCount =
    report && report.funnel && report.funnel.verification
      ? Number(report.funnel.verification.falsePositiveCount || 0)
      : 0;

  const statPills = [
    `<div class="mini-kpi"><div class="mini-kpi-val">${waveSummary.totalAgents}</div><div class="mini-kpi-lbl">Crew Agents</div></div>`,
    `<div class="mini-kpi"><div class="mini-kpi-val">${waveSummary.totalWaves}</div><div class="mini-kpi-lbl">Waves Executed</div></div>`,
    `<div class="mini-kpi"><div class="mini-kpi-val">${waveSummary.totalFindings}</div><div class="mini-kpi-lbl">Active Findings</div></div>`,
    ...(fpCount > 0
      ? [`<div class="mini-kpi"><div class="mini-kpi-val">${fpCount}</div><div class="mini-kpi-lbl">FPs Quarantined</div></div>`]
      : []),
  ].join('');

  const typeChips = byVector
    .filter((v) => v.agentCount > 0)
    .map((v) => {
      const col = t.buckets[v.id] || t.accent;
      return `<span class="pill" style="border-color:${col};color:${col}"><strong>${escapeXml(v.shortLabel)} (${v.agentCount}):</strong> ${escapeXml(v.agents.join(', '))}</span>`;
    })
    .join(' ');

  const waveTable =
    waves.length === 0
      ? `<p class="empty">No wave boards recorded.</p>`
      : `<div class="table-wrap" tabindex="0" role="region" aria-label="Agents and Waves Execution"><table class="wave-table"><colgroup><col style="width:16%"><col style="width:12%"><col style="width:8%"><col style="width:42%"><col style="width:9%"><col style="width:13%"></colgroup><thead><tr><th>Wave</th><th>Stage</th><th>Agents</th><th>Agent Types Executed</th><th>Findings</th><th>C / H / M / L</th></tr></thead><tbody>${waves
          .map((w) => {
            const sc = w.severityCounts || { critical: 0, high: 0, medium: 0, low: 0, total: w.findingCount || 0 };
            const rosterHtml =
              Array.isArray(w.agents) && w.agents.length > 0
                ? `<div class="pill-stack">${w.agents
                    .map((a) => {
                      const col = t.buckets[a.bucket] || t.accent;
                      return `<span class="pill" style="border-color:${col};color:${col}">${escapeXml(a.displayName)} · ${escapeXml(a.bucketLabel)}</span>`;
                    })
                    .join('')}</div>`
                : '—';
            return `<tr><td><strong>Wave ${w.waveIndex}</strong><div class="muted"><code>${escapeXml(w.flashmob)}</code></div></td><td>${escapeXml(w.stage)}</td><td><strong>${w.agentCount}</strong></td><td>${rosterHtml}</td><td><strong>${w.findingCount}</strong></td><td><code>${sc.critical} / ${sc.high} / ${sc.medium} / ${sc.low}</code></td></tr>`;
          })
          .join('')}</tbody></table></div>`;

  return `<section class="card exec-waves"><h2>Execution Overview — Agents &amp; Waves <span class="badge">${waveSummary.totalAgents} agent(s) · ${waveSummary.totalWaves} wave(s)</span></h2><div class="mini-kpi-row">${statPills}</div>${typeChips ? `<div class="type-chips">${typeChips}</div>` : ''}${waveTable}</section>`;
}

/**
 * Render a single self-contained, offline, print-to-PDF-ready HTML Executive
 * Briefing with the Executive Risk Dashboard brought to the top, followed by
 * the 4-Vector Executive Summary, concise Agents & Waves Execution Overview,
 * remaining inline SVG charts, optional Baseline Regression Delta, 4-bucket
 * findings tables, Audit Coverage & Confidence at the bottom alongside the
 * Verifiable VVU ledger, zero external scripts/CDNs, and adaptive light/dark theme.
 */
function renderExecutiveHtmlReport(rawReport, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const report = ensureVisualReportConsistent(rawReport, opts);
  const theme = String(opts.theme || 'light').toLowerCase() === 'dark' ? 'dark' : 'light';
  const t = getTheme(theme);
  const svgs = renderExecutiveSvgBundle(report, theme);
  const c = report.severityCounts || { critical: 0, high: 0, medium: 0, low: 0, total: 0, corroborated: 0 };
  const cov = report.coverage && report.coverage.available === true ? report.coverage : null;
  const delta = report.baselineDelta && report.baselineDelta.available === true ? report.baselineDelta : null;
  const remediationRelPath =
    typeof opts.remediationRelPath === 'string' && opts.remediationRelPath.trim()
      ? opts.remediationRelPath.trim()
      : null;
  const remediationHeroMeta = remediationRelPath
    ? `<div class="meta">Agent Remediation Playbook (hand this single file to your coding agent to resolve all findings): <code>${escapeXml(remediationRelPath)}</code></div>`
    : '';
  const covHeroMeta = cov
    ? ` · Byte Coverage: <strong>${cov.byteCoveragePct}%</strong> (${cov.fullReadFiles || 0}/${cov.totalFiles} full files${cov.trustBoundaryTotal > 0 ? `, ${cov.trustBoundaryRead}/${cov.trustBoundaryTotal} trust boundaries` : ''})`
    : '';
  const profDesc = describeApplicationProfile(report);
  const htmlSensSignals =
    profDesc.topSignals.length > 0
      ? ` (${profDesc.topSignals.map((s) => `<code>${escapeXml(s)}</code>`).join(', ')})`
      : '';
  const profileHeroMeta =
    `<div class="meta profile-meta">Application Profile (<code>${escapeXml(profDesc.scoringModel)}</code>) · ` +
    `Scale Tier: <strong>${escapeXml(profDesc.scaleSummary)}</strong> · ` +
    `Data Sensitivity: <strong>${escapeXml(profDesc.sensitivityLabel)}</strong>${htmlSensSignals} · ` +
    `Deployment Exposure: <strong>${escapeXml(profDesc.exposureLabel)}</strong></div>`;
  const htmlSuppressed = report.headlineScoreSuppressed === true || report.readinessScore === null;
  const ceilingHeroCallout = !htmlSuppressed && profDesc.ceilingApplied
    ? `<div class="ceiling-callout" role="note"><strong>Real-Risk Grade Ceiling:</strong> ${escapeXml(profDesc.ceilingReason)}</div>`
    : '';
  const executiveSummarySection = renderHtmlExecutiveSummarySection(report.executiveSummary, t);
  const waveOverviewSection = renderHtmlWaveOverviewSection(report.waveSummary, report, t);
  const coverageSection = renderHtmlCoverageSection(cov, t, report.turnCapAlerts);
  const baselineDeltaChartHtml =
    delta && svgs['risk-surface-delta.svg']
      ? `<div class="chart-card delta-top">${svgs['risk-surface-delta.svg']}</div>`
      : '';
  const baselineDeltaSection = renderHtmlBaselineDeltaSection(delta, t);

  const bucketSections = (report.buckets || []).map((b) => {
    const bFindings = (report.findings || []).filter((f) => f.bucket === b.id);
    const rows = bFindings.length === 0
      ? `<p class="empty">No findings reported in this bucket.</p>`
      : `<div class="table-wrap" tabindex="0" role="region" aria-label="${escapeXml(b.label)} Findings"><table class="findings-table"><colgroup><col style="width:7%"><col style="width:13%"><col style="width:11%"><col style="width:10%"><col style="width:25%"><col style="width:15%"><col style="width:19%"></colgroup><thead><tr><th>ID</th><th>Severity</th><th>Source Agent(s)</th><th>Org Risk</th><th>Finding &amp; Evidence</th><th>Location</th><th>Recommended Action</th></tr></thead><tbody>${bFindings
          .map((f) => {
            const srcBadges = (f.sources || [])
              .map((s) => `<span class="pill source">${escapeXml(typeof s === 'string' ? s : s.displayName)}</span>`)
              .join('');
            const sevCol = severityColor(f.severity, t);
            const scoringTooltip = formatFindingScoringTooltip(f);
            const ctxPillsHtml = buildFindingContextPills(f, theme)
              .map(
                (p) =>
                  `<span class="pill ctx" title="${escapeXml(p.tooltip)}" style="background:${p.bg};border-color:${p.border};color:${p.fg}">${escapeXml(p.label)}</span>`
              )
              .join('');
            const sevStackHtml = ctxPillsHtml
              ? `<div class="pill-stack"><span class="pill sev" title="${escapeXml(scoringTooltip)}" style="border-color:${sevCol};color:${sevCol}">${escapeXml(f.severity.toUpperCase())}</span>${ctxPillsHtml}</div>`
              : `<div class="pill-stack"><span class="pill sev" title="${escapeXml(scoringTooltip)}" style="border-color:${sevCol};color:${sevCol}">${escapeXml(f.severity.toUpperCase())}</span></div>`;
            return `<tr><td><code>${escapeXml(f.id)}</code></td><td>${sevStackHtml}</td><td><div class="pill-stack">${srcBadges}</div></td><td><code>${escapeXml(f.orgRisk)}</code></td><td><strong>${escapeXml(f.title)}</strong>${f.evidence ? `<div class="muted">${escapeXml(f.evidence)}</div>` : ''}</td><td><code>${escapeXml(f.location)}</code></td><td>${escapeXml(f.recommendation || '—')}</td></tr>`;
          })
          .join('')}</tbody></table></div>`;

    return `<section class="card bucket-card"><h2>${escapeXml(b.label)} <span class="badge">${bFindings.length}</span></h2><p class="muted">${escapeXml(b.description || '')}</p>${rows}</section>`;
  }).join('\n');

  const vw = report.verifiableWins;
  const vvuSection = vw && Array.isArray(vw.perAgentValue) && vw.perAgentValue.length > 0
    ? `<section class="card vvu-card"><h2>Verifiable Per-Agent VVU &amp; Wins Ledger <span class="badge">${Number(vw.totalVerifiedVvu || 0).toFixed(2)} VV</span></h2><p class="muted">Honest Verified Value Units (${escapeXml(vw.schema)}): only findings backed by observed evidence &amp; board proof digests earn VVUs; unverified items score strictly 0.00 VV.</p><div class="table-wrap" tabindex="0" role="region" aria-label="Verifiable Per-Agent VVU Ledger"><table class="vvu-table"><colgroup><col style="width:14%"><col style="width:10%"><col style="width:10%"><col style="width:11%"><col style="width:14%"><col style="width:26%"><col style="width:15%"></colgroup><thead><tr><th>Crew Persona</th><th>Verified VVUs</th><th>Verified Wins</th><th>Unverified (0 VV)</th><th>Corroborated Saves</th><th>Top Verified Win</th><th>Proof Digest</th></tr></thead><tbody>${vw.perAgentValue
        .map((a) => {
          const digest = a.proofHashes && a.proofHashes[0] ? String(a.proofHashes[0]) : '';
          const digestCell = digest
            ? `<td title="${escapeXml(digest)}"><code title="${escapeXml(digest)}">${escapeXml(digest)}…</code></td>`
            : '<td><code>—</code></td>';
          return `<tr><td><strong>${escapeXml(a.displayName)}</strong></td><td><code>${Number(a.totalVvu || 0).toFixed(2)}</code></td><td>${a.verifiedWins}</td><td>${a.unverifiedCount}</td><td>${a.corroboratedSaves}</td><td>${escapeXml(a.topWinTitle || '—')}</td>${digestCell}</tr>`;
        })
        .join('')}</tbody></table></div></section>`
    : '';

  const masteryDebriefSection =
    options.includeDebrief !== false && (report.masteryDebrief || (Array.isArray(report.findings) && report.findings.length > 0))
      ? renderDebriefHtmlSection(
          report.masteryDebrief ||
            buildMasteryDebrief({
              report,
              slug: report.slug || 'audit',
              project: report.target || 'repository',
              kind: 'audit',
            })
        )
      : '';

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
  .profile-meta { margin-top: 6px; overflow-wrap: anywhere; }
  .ceiling-callout { margin-top: 10px; padding: 8px 12px; border-radius: 10px; background: ${t.sevCriticalBg}; border: 1px solid ${t.sevCritical}; color: ${t.sevCritical}; font-size: 12.5px; font-weight: 600; overflow-wrap: anywhere; }
  .chart-card { background: ${t.card}; border: 1px solid ${t.border}; border-radius: 16px; padding: 14px; overflow-x: auto; }
  .chart-card svg { display: block; width: 100%; height: auto; }
  section.card { background: ${t.card}; border: 1px solid ${t.border}; border-radius: 16px; padding: 20px 24px; overflow: hidden; }
  section.card h2 { margin: 0 0 6px; font-size: 18px; display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  section.card h3 { margin: 14px 0 4px; font-size: 14px; color: ${t.ink}; }
  .badge { font-family: ${FONT_MONO}; font-size: 12px; background: ${t.surface}; border: 1px solid ${t.border}; border-radius: 999px; padding: 2px 10px; color: ${t.ink}; }
  .muted { color: ${t.muted}; font-size: 12.5px; margin-top: 2px; overflow-wrap: anywhere; }
  .empty { color: ${t.muted}; font-style: italic; font-size: 13px; }
  .table-wrap { width: 100%; max-inline-size: 100%; overflow-x: auto; -webkit-overflow-scrolling: touch; margin-top: 12px; }
  table { width: 100%; max-width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 12.5px; }
  table.findings-table { min-width: 700px; }
  thead { display: table-header-group; }
  tr { break-inside: avoid; }
  th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid ${t.border}; vertical-align: top; }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.04em; color: ${t.muted}; overflow-wrap: break-word; word-break: normal; }
  td { overflow-wrap: anywhere; word-break: break-word; }
  code { font-family: ${FONT_MONO}; font-size: 11.5px; overflow-wrap: anywhere; word-break: break-word; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; border: 1px solid ${t.border}; max-width: 100%; white-space: normal; overflow-wrap: anywhere; line-height: 1.3; }
  .pill.sev { white-space: nowrap; font-size: 10.5px; padding: 2px 6px; }
  .pill.ctx { font-family: ${FONT_MONO}; font-size: 10px; padding: 2px 6px; font-weight: 700; max-width: 100%; white-space: normal; overflow-wrap: anywhere; line-height: 1.25; }
  .pill.source { background: ${t.surface}; color: ${t.ink}; }
  .pill-stack { display: flex; flex-wrap: wrap; gap: 4px; align-items: flex-start; }
  .coverage-alert { margin-top: 10px; padding: 10px 14px; border-radius: 10px; background: ${t.sevHighBg}; border: 1px solid ${t.sevHigh}; color: ${t.ink}; font-size: 12.5px; }
  .coverage-alert ul { margin: 6px 0 0 18px; padding: 0; }
  .exec-headline { margin: 8px 0 12px; font-size: 14px; font-weight: 600; color: ${t.ink}; }
  .agent-brief { margin: 10px 0 14px; padding: 12px 14px; border-radius: 10px; background: ${t.surface}; border: 1px solid ${t.border}; font-size: 13px; color: ${t.ink}; }
  .vector-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-top: 10px; }
  @media (max-width: 720px) { .vector-grid { grid-template-columns: 1fr; } }
  .vector-card { background: ${t.surface}; border: 1px solid ${t.border}; border-radius: 12px; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px; min-width: 0; overflow: hidden; }
  .vector-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; font-size: 13.5px; }
  .vector-row { font-size: 12.5px; color: ${t.ink}; overflow-wrap: anywhere; word-break: break-word; }
  .vector-k { font-weight: 700; color: ${t.muted}; }
  .next-steps { margin-top: 14px; padding-top: 10px; border-top: 1px solid ${t.border}; }
  .next-steps ol { margin: 6px 0 0 20px; padding: 0; display: flex; flex-direction: column; gap: 6px; font-size: 12.5px; }
  .next-steps li { overflow-wrap: anywhere; word-break: break-word; }
  .mini-kpi-row { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 10px; }
  .mini-kpi { background: ${t.surface}; border: 1px solid ${t.border}; border-radius: 10px; padding: 8px 14px; min-width: 120px; }
  .mini-kpi-val { font-family: ${FONT_MONO}; font-size: 20px; font-weight: 800; color: ${t.ink}; line-height: 1.2; }
  .mini-kpi-lbl { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.05em; color: ${t.muted}; font-weight: 700; }
  .type-chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
  footer { text-align: center; color: ${t.muted}; font-size: 12px; padding: 8px 0 24px; }
  @media print {
    body { background: #FFFFFF; padding: 0; }
    .wrap { max-width: 100%; gap: 14px; }
    section.card { padding: 14px 16px; overflow: visible; }
    .table-wrap { overflow: visible; }
    table { table-layout: fixed; width: 100%; font-size: 10.5px; }
    table.findings-table { min-width: 0; }
    th, td { padding: 6px 5px; }
    code { font-size: 9.5px; }
    .pill, .pill.sev, .pill.ctx { font-size: 9px; padding: 1px 5px; }
    header.hero, .chart-card, .vector-card, .coverage-alert, .ceiling-callout, tr { break-inside: avoid; }
  }
</style>
</head>
<body>
<div class="wrap">
  <header class="hero">
    <h1>${escapeXml(report.title || 'Crew Executive Audit Report')}</h1>
    <div class="meta">Readiness Score: <strong>${report.headlineScoreSuppressed === true || report.readinessScore === null ? `UNSCORED (${escapeXml(report.overallPosture || 'suppressed')})` : `${report.readinessScore}/100 (Grade ${escapeXml(report.riskGrade)} · ${escapeXml(report.overallPosture)})`}</strong> · ${c.total} finding(s) across ${report.agentCount} Crew specialist(s) · Target: <code>${escapeXml(report.target || '.')}</code>${covHeroMeta}</div>
    ${profileHeroMeta}
    ${ceilingHeroCallout}
    ${remediationHeroMeta}
  </header>
  <div class="chart-card dashboard-top">${svgs['risk-scorecard.svg']}</div>
  ${baselineDeltaChartHtml}
  ${executiveSummarySection}
  ${waveOverviewSection}
  <div class="chart-card">${svgs['risk-surface.svg']}</div>
  <div class="chart-card">${svgs['corroboration-matrix.svg']}</div>
  <div class="chart-card">${svgs['remediation-roi.svg']}</div>
  <div class="chart-card">${svgs['risk-matrix.svg']}</div>
  <div class="chart-card">${svgs['org-risk-map.svg']}</div>
  <div class="chart-card">${svgs['source-attribution.svg']}</div>
  ${baselineDeltaSection}
  ${bucketSections}
  ${masteryDebriefSection}
  ${coverageSection}
  ${vvuSection}
  <footer>Generated by CrewFlashMob Executive Audit Aggregator</footer>
</div>
</body>
</html>
`;
}

module.exports = {
  THEMES,
  escapeXml,
  describeApplicationProfile,
  formatFindingScoringTooltip,
  buildFindingContextPills,
  ensureVisualReportConsistent,
  ensureCanonicalMetrics: ensureVisualReportConsistent,
  renderExecutiveScorecardSvg,
  renderCorroborationMatrixSvg,
  renderRiskSurfaceSvg,
  renderRiskSurfaceDeltaSvg,
  renderRemediationRoiSvg,
  renderRiskMatrixSvg,
  renderSourceAttributionSvg,
  renderOrgRiskExposureSvg,
  renderExecutiveSvgBundle,
  renderExecutiveMarkdownReport,
  renderMarkdownReport: renderExecutiveMarkdownReport,
  renderExecutiveHtmlReport,
  renderHtmlReport: renderExecutiveHtmlReport,
};
