'use strict';
/**
 * Zero-dependency Persistent Project Registry, Report Archive, Report Diff,
 * and Re-Analysis Engine for CrewFlashMob HQ.
 *
 * Stores:
 *   - `$CREW_CONFIG_DIR/telemetry/projects.json` (0o600; holds sanitized project
 *     metadata + local-only `rootPath` that is NEVER exported to HTML/JSON).
 *   - `$CREW_CONFIG_DIR/telemetry/reports/index.json` + `<reportId>.json`
 *     (0o600; persistent history of audit/analysis reports across all projects).
 *
 * Security & privacy invariants:
 * - Fail-closed on symlinks (`lib/fs-safe.js`).
 * - Exported views strictly omit raw `rootPath` / user home paths.
 * - Strictly O(N) parsing, bounded reads, zero external npm dependencies.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  writeAtomicNoFollow,
  resolveCrewConfigDir,
} = require('./fs-safe');
const {
  MAX_REPORT_OUTPUT_BYTES,
  aggregateCrewReport,
  computeReadinessMetrics,
  PERSONA_SHORT_CODES,
} = require('./report-aggregate');
const { detectEngagedRoster } = require('./roster');

const PROJECTS_SCHEMA = 'crew-flashmob.projects.v1';
const REPORTS_INDEX_SCHEMA = 'crew-flashmob.reports-index.v1';
const REPORT_SNAPSHOT_SCHEMA = 'crew-flashmob.report-snapshot.v1';

const MAX_PROJECTS_BYTES = 2 * 1024 * 1024;
const MAX_REPORT_INDEX_BYTES = 4 * 1024 * 1024;
const MAX_REPORT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_STORED_REPORTS = 200;
const MAX_FINDINGS_PER_SNAPSHOT = 120;

function resolveTelemetryDirLocal(env = process.env) {
  return path.join(resolveCrewConfigDir(env), 'telemetry');
}

function ensureSafeDir(dirPath, label, stopDir = null) {
  assertNoAncestorSymlinks(dirPath, label, stopDir);
  const st = assertNotSymlinkIfExists(dirPath, label);
  if (st && !st.isDirectory()) {
    throw new Error(`Invalid ${label}: expected directory`);
  }
  if (!st) {
    fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
}

function sanitizeShortText(raw, maxLen = 180) {
  const s = String(raw ?? '').trim();
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    out += c <= 0x1f || c === 0x7f ? ' ' : s[i];
    if (out.length > maxLen + 8) break;
  }
  const collapsed = out.replace(/[ \t]+/g, ' ').trim();
  return collapsed.length <= maxLen ? collapsed : `${collapsed.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

function sanitizeProjectBasename(rawPathOrName) {
  const str = String(rawPathOrName ?? '').trim();
  if (!str) return 'workspace';
  let norm = str.replace(/\\/g, '/');
  while (norm.endsWith('/')) norm = norm.slice(0, -1);
  const base = norm.includes('/') ? path.posix.basename(norm) : norm;
  if (base.startsWith('-') && base.includes('-')) {
    const parts = base.split('-').filter(Boolean);
    if (parts.length > 0) return sanitizeShortText(parts[parts.length - 1], 48) || 'workspace';
  }
  return sanitizeShortText(base || 'workspace', 48);
}

function computeProjectId(projectName, rootPath = '') {
  const key = rootPath ? path.resolve(rootPath) : `name:${sanitizeProjectBasename(projectName).toLowerCase()}`;
  return `proj_${crypto.createHash('sha256').update(key).digest('hex').slice(0, 12)}`;
}

function isSafeReportId(id) {
  return typeof id === 'string' && /^rpt_[a-z0-9_-]{6,64}$/i.test(id);
}

function readProjectsStore(telemetryDir) {
  const file = path.join(telemetryDir, 'projects.json');
  try {
    assertNoAncestorSymlinks(file, 'projects.json', telemetryDir);
    const st = assertNotSymlinkIfExists(file, 'projects.json');
    if (!st || !st.isFile() || st.size <= 0 || st.size > MAX_PROJECTS_BYTES) {
      return { schema: PROJECTS_SCHEMA, projects: {} };
    }
    const parsed = JSON.parse(readRegularFileBounded(file, MAX_PROJECTS_BYTES, 'projects.json', telemetryDir));
    if (parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object') {
      return parsed;
    }
  } catch {
    // ignore corrupt/missing store
  }
  return { schema: PROJECTS_SCHEMA, projects: {} };
}

function writeProjectsStore(telemetryDir, store) {
  ensureSafeDir(telemetryDir, 'telemetry dir');
  const file = path.join(telemetryDir, 'projects.json');
  writeAtomicNoFollow(file, `${JSON.stringify(store, null, 2)}\n`, 'projects.json', 0o600, telemetryDir);
}

/**
 * Register or update a project directory in the local-only Crew HQ Project Registry.
 * Stores `rootPath` locally so Re-Analysis can locate the project cleanly, while
 * `listRegisteredProjectsPublic()` strips `rootPath` before exporting to HTML/JSON.
 */
function registerProjectWorkspace(cwd, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const telemetryDir = opts.telemetryDir || resolveTelemetryDirLocal(opts.env);
  if (!cwd || typeof cwd !== 'string' || !cwd.trim()) return null;
  const resolvedRoot = path.resolve(cwd);
  try {
    const st = fs.lstatSync(resolvedRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  } catch {
    return null;
  }

  const project = sanitizeProjectBasename(opts.project || resolvedRoot);
  const projectId = computeProjectId(project, resolvedRoot);
  const store = readProjectsStore(telemetryDir);
  const prev = store.projects[projectId] || {};
  const harnesses = new Set([...(Array.isArray(prev.harnesses) ? prev.harnesses : [])]);
  if (typeof opts.harness === 'string' && opts.harness.trim()) harnesses.add(opts.harness.trim().toLowerCase());

  const roster = detectEngagedRoster(resolvedRoot, { maxVisible: 8 });
  const vibesPresent = (() => {
    try {
      const vst = assertNotSymlinkIfExists(path.join(resolvedRoot, '.ai-audit'), '.ai-audit');
      return Boolean(vst && vst.isDirectory());
    } catch {
      return false;
    }
  })();

  const entry = {
    projectId,
    project,
    rootPath: resolvedRoot,
    firstSeenUtc: prev.firstSeenUtc || new Date().toISOString(),
    lastSeenUtc: new Date().toISOString(),
    harnesses: [...harnesses].sort(),
    activeBoards: roster.activeBoards,
    activeSlug: roster.activeSlug || prev.activeSlug || null,
    engagedCodes: roster.codes.length > 0 ? roster.codes : (Array.isArray(prev.engagedCodes) ? prev.engagedCodes : []),
    vibesPresent,
    latestReportId: opts.latestReportId || prev.latestReportId || null,
    latestGrade: opts.latestGrade || prev.latestGrade || null,
    latestReadinessScore:
      opts.latestReadinessScore !== undefined ? opts.latestReadinessScore : (prev.latestReadinessScore ?? null),
    latestRiskScore: opts.latestRiskScore !== undefined ? opts.latestRiskScore : (prev.latestRiskScore ?? null),
    reportCount: Number.isInteger(opts.reportCount) ? opts.reportCount : Number(prev.reportCount || 0),
  };

  store.schema = PROJECTS_SCHEMA;
  store.projects[projectId] = entry;
  writeProjectsStore(telemetryDir, store);
  return entry;
}

/**
 * Return all registered projects with raw filesystem paths stripped for safe
 * embedding into HTML dashboards and `--json` CLI outputs.
 */
function listRegisteredProjectsPublic(telemetryDir) {
  const store = readProjectsStore(telemetryDir);
  return Object.values(store.projects || {})
    .map((p) => ({
      projectId: p.projectId,
      project: p.project,
      firstSeenUtc: p.firstSeenUtc || null,
      lastSeenUtc: p.lastSeenUtc || null,
      harnesses: Array.isArray(p.harnesses) ? p.harnesses : [],
      activeBoards: Number(p.activeBoards || 0),
      activeSlug: p.activeSlug || null,
      engagedCodes: Array.isArray(p.engagedCodes) ? p.engagedCodes : [],
      vibesPresent: Boolean(p.vibesPresent),
      latestReportId: p.latestReportId || null,
      latestGrade: p.latestGrade || null,
      latestReadinessScore: typeof p.latestReadinessScore === 'number' ? p.latestReadinessScore : null,
      latestRiskScore: typeof p.latestRiskScore === 'number' ? p.latestRiskScore : null,
      reportCount: Number(p.reportCount || 0),
      canReanalyze: Boolean(p.rootPath && fs.existsSync(p.rootPath)),
    }))
    .sort((a, b) => String(b.lastSeenUtc || '').localeCompare(String(a.lastSeenUtc || '')) || a.project.localeCompare(b.project));
}

/**
 * Resolve a registered project's local root directory by `projectId` or sanitized `project` name.
 * Used strictly server-side by `crew-flashmob reanalyze` and the loopback dashboard server.
 */
function resolveRegisteredProjectRoot(telemetryDir, identifier) {
  if (!identifier || typeof identifier !== 'string') return null;
  const key = identifier.trim();
  if (!key) return null;
  const store = readProjectsStore(telemetryDir);
  if (store.projects[key]) return store.projects[key];
  const lower = key.toLowerCase();
  const match = Object.values(store.projects || {}).find(
    (p) => p && typeof p.project === 'string' && p.project.toLowerCase() === lower
  );
  return match || null;
}

function readReportsIndex(telemetryDir) {
  const reportsDir = path.join(telemetryDir, 'reports');
  const indexPath = path.join(reportsDir, 'index.json');
  try {
    assertNoAncestorSymlinks(indexPath, 'reports index.json', telemetryDir);
    const st = assertNotSymlinkIfExists(indexPath, 'reports index.json');
    if (!st || !st.isFile() || st.size <= 0 || st.size > MAX_REPORT_INDEX_BYTES) {
      return { schema: REPORTS_INDEX_SCHEMA, reports: [] };
    }
    const parsed = JSON.parse(readRegularFileBounded(indexPath, MAX_REPORT_INDEX_BYTES, 'reports index.json', telemetryDir));
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.reports)) {
      return parsed;
    }
  } catch {
    // ignore missing/corrupt index
  }
  return { schema: REPORTS_INDEX_SCHEMA, reports: [] };
}

function writeReportsIndex(telemetryDir, indexDoc) {
  const reportsDir = path.join(telemetryDir, 'reports');
  ensureSafeDir(reportsDir, 'reports dir', telemetryDir);
  const indexPath = path.join(reportsDir, 'index.json');
  writeAtomicNoFollow(indexPath, `${JSON.stringify(indexDoc, null, 2)}\n`, 'reports index.json', 0o600, telemetryDir);
}

function normalizeFindingKey(f) {
  const bucket = String(f.bucket || 'general').toLowerCase().trim();
  const loc = String(f.location || '').toLowerCase().trim();
  const title = String(f.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 96);
  return `${bucket}|${loc}|${title}`;
}

function sanitizeApplicationProfileSnapshot(rawProfile) {
  if (!rawProfile || typeof rawProfile !== 'object') return null;
  const ds =
    rawProfile.dataSensitivity && typeof rawProfile.dataSensitivity === 'object'
      ? rawProfile.dataSensitivity
      : {};
  return {
    repoContextAvailable: Boolean(rawProfile.repoContextAvailable),
    scaleTier: sanitizeShortText(rawProfile.scaleTier || 'small', 24).toLowerCase(),
    scaleFactor: Number.isFinite(Number(rawProfile.scaleFactor))
      ? Math.round(Number(rawProfile.scaleFactor) * 1000) / 1000
      : 1,
    totalFiles: Math.max(0, Math.floor(Number(rawProfile.totalFiles) || 0)),
    totalBytes: Math.max(0, Math.floor(Number(rawProfile.totalBytes) || 0)),
    totalLines: Math.max(0, Math.floor(Number(rawProfile.totalLines) || 0)),
    subsystemCount: Math.max(0, Math.floor(Number(rawProfile.subsystemCount) || 0)),
    dataSensitivity: {
      level: sanitizeShortText(ds.level || 'none', 24).toLowerCase(),
      signals: Array.isArray(ds.signals)
        ? ds.signals.slice(0, 8).map((s) => sanitizeShortText(s, 40)).filter(Boolean)
        : [],
      hasSensitiveData: Boolean(ds.hasSensitiveData),
      trustBoundaryCount: Math.max(0, Math.floor(Number(ds.trustBoundaryCount) || 0)),
      chainCount: Math.max(0, Math.floor(Number(ds.chainCount) || 0)),
    },
    deploymentExposure: sanitizeShortText(rawProfile.deploymentExposure || 'cli_library', 32).toLowerCase(),
    exposureSignals: Array.isArray(rawProfile.exposureSignals)
      ? rawProfile.exposureSignals.slice(0, 6).map((s) => sanitizeShortText(s, 40)).filter(Boolean)
      : [],
  };
}

function sanitizeGradeCeilingSnapshot(rawCeiling, fallbackReason = null) {
  const cleanFallback =
    typeof fallbackReason === 'string' && fallbackReason.trim()
      ? sanitizeShortText(fallbackReason, 220)
      : null;
  if (!rawCeiling || typeof rawCeiling !== 'object') {
    if (!cleanFallback) return null;
    return {
      applied: true,
      triggered: true,
      maxScore: null,
      maxGrade: null,
      rawScore: null,
      cappedScore: null,
      reason: cleanFallback,
      consequentialSensitiveCriticals: 0,
      consequentialSensitiveHighs: 0,
      triggerFindingIds: [],
    };
  }
  return {
    applied: Boolean(rawCeiling.applied),
    triggered: Boolean(rawCeiling.triggered),
    maxScore: Number.isFinite(Number(rawCeiling.maxScore)) ? Number(rawCeiling.maxScore) : null,
    maxGrade: rawCeiling.maxGrade ? sanitizeShortText(rawCeiling.maxGrade, 4) : null,
    rawScore: Number.isFinite(Number(rawCeiling.rawScore)) ? Number(rawCeiling.rawScore) : null,
    cappedScore: Number.isFinite(Number(rawCeiling.cappedScore)) ? Number(rawCeiling.cappedScore) : null,
    reason: rawCeiling.reason ? sanitizeShortText(rawCeiling.reason, 220) : cleanFallback,
    consequentialSensitiveCriticals: Math.max(
      0,
      Math.floor(Number(rawCeiling.consequentialSensitiveCriticals) || 0)
    ),
    consequentialSensitiveHighs: Math.max(
      0,
      Math.floor(Number(rawCeiling.consequentialSensitiveHighs) || 0)
    ),
    triggerFindingIds: Array.isArray(rawCeiling.triggerFindingIds)
      ? rawCeiling.triggerFindingIds.slice(0, 12).map((id) => sanitizeShortText(id, 24)).filter(Boolean)
      : [],
  };
}

function sanitizeFindingScoringContextSnapshot(rawCtx) {
  if (!rawCtx || typeof rawCtx !== 'object') return null;
  return {
    activation: sanitizeShortText(rawCtx.activation || 'default', 24).toLowerCase(),
    activationMultiplier: Number.isFinite(Number(rawCtx.activationMultiplier))
      ? Math.round(Number(rawCtx.activationMultiplier) * 1000) / 1000
      : 1,
    sensitivity: sanitizeShortText(rawCtx.sensitivity || 'internal', 24).toLowerCase(),
    sensitivityMultiplier: Number.isFinite(Number(rawCtx.sensitivityMultiplier))
      ? Math.round(Number(rawCtx.sensitivityMultiplier) * 1000) / 1000
      : 1,
    impactLikelihoodMultiplier: Number.isFinite(Number(rawCtx.impactLikelihoodMultiplier))
      ? Math.round(Number(rawCtx.impactLikelihoodMultiplier) * 1000) / 1000
      : 1,
    evidenceTier: sanitizeShortText(rawCtx.evidenceTier || 'single_unverified', 32).toLowerCase(),
    evidenceMultiplier: Number.isFinite(Number(rawCtx.evidenceMultiplier))
      ? Math.round(Number(rawCtx.evidenceMultiplier) * 1000) / 1000
      : 1,
    blastMultiplier: Number.isFinite(Number(rawCtx.blastMultiplier))
      ? Math.round(Number(rawCtx.blastMultiplier) * 1000) / 1000
      : 1,
    effectivePenalty: Number.isFinite(Number(rawCtx.effectivePenalty))
      ? Math.round(Number(rawCtx.effectivePenalty) * 1000) / 1000
      : 0,
  };
}

function normalizeReportSnapshot(fullReport, meta = {}) {
  const project = sanitizeProjectBasename(meta.project || fullReport.target || meta.cwd || 'workspace');
  const projectId = meta.projectId || computeProjectId(project, meta.cwd || '');
  const createdAtUtc = meta.createdAtUtc || fullReport.generatedAtUtc || new Date().toISOString();

  const rawFindings = Array.isArray(fullReport.findings)
    ? fullReport.findings
    : Array.isArray(fullReport.topRisks)
      ? fullReport.topRisks
      : [];

  const probeForMetrics = rawFindings.slice(0, MAX_FINDINGS_PER_SNAPSHOT).map((f) =>
    f && typeof f === 'object'
      ? {
          ...f,
          ...(f.scoringContext ? { scoringContext: { ...f.scoringContext } } : {}),
        }
      : f
  );
  const derivedMetrics = computeReadinessMetrics(
    probeForMetrics,
    fullReport.coverage && fullReport.coverage.available === true ? fullReport.coverage : null,
    {
      ...(fullReport.applicationProfile ? { applicationProfile: fullReport.applicationProfile } : {}),
      ...(meta.cwd ? { cwd: meta.cwd } : {}),
    }
  );

  const sevCounts = { critical: 0, high: 0, medium: 0, low: 0 };
  const personaSet = new Set();
  const findings = probeForMetrics.map((f, idx) => {
    const sev = String(f.severity || 'medium').toLowerCase();
    if (Object.prototype.hasOwnProperty.call(sevCounts, sev)) sevCounts[sev] += 1;
    const sources = Array.isArray(f.sources)
      ? f.sources.map((s) => (typeof s === 'string' ? s : s.persona || s.displayName || s.handle || '')).filter(Boolean)
      : Array.isArray(f.corroboratedBy)
        ? f.corroboratedBy
        : f.persona
          ? [f.persona]
          : [];
    for (const src of sources) personaSet.add(String(src).toLowerCase());
    const sc = sanitizeFindingScoringContextSnapshot(f.scoringContext);
    const verdictRaw =
      (f.adversarialVerification && f.adversarialVerification.verdict) ||
      (sc && sc.evidenceTier === 'disputed' ? 'disputed' : null);
    return {
      key: normalizeFindingKey(f),
      id: sanitizeShortText(f.id || `F-${idx + 1}`, 32),
      severity: sev,
      bucket: sanitizeShortText(f.bucket || 'engineering', 32),
      ...(f.orgRisk ? { orgRisk: sanitizeShortText(f.orgRisk, 24).toLowerCase() } : {}),
      title: sanitizeShortText(f.title || f.summary || 'Finding', 160),
      location: sanitizeShortText(f.location || f.file || 'workspace', 120),
      evidence: sanitizeShortText(f.evidence || f.detail || '', 220),
      sources: [...new Set(sources)].slice(0, 6),
      corroborated: sources.length >= 2 || Boolean(f.corroborated),
      riskScore: Number.isFinite(Number(f.riskScore)) ? Math.round(Number(f.riskScore) * 100) / 100 : null,
      ...(Number.isFinite(Number(f.effectiveRiskMass)) && Number(f.effectiveRiskMass) > 0
        ? { effectiveRiskMass: Math.round(Number(f.effectiveRiskMass) * 100) / 100 }
        : {}),
      activation: sc ? sc.activation : sanitizeShortText(f.activation || 'default', 24).toLowerCase(),
      sensitivity: sc ? sc.sensitivity : sanitizeShortText(f.sensitivity || 'internal', 24).toLowerCase(),
      ...(verdictRaw ? { verdict: sanitizeShortText(verdictRaw, 24).toLowerCase() } : {}),
      contextualPenalty: Number.isFinite(Number(f.contextualPenalty))
        ? Math.round(Number(f.contextualPenalty) * 1000) / 1000
        : sc
          ? sc.effectivePenalty
          : null,
      ...(sc ? { scoringContext: sc } : {}),
    };
  });

  // Fallback severity counts from report summary if findings array was empty/capped
  if (fullReport.severityCounts && typeof fullReport.severityCounts === 'object') {
    for (const k of ['critical', 'high', 'medium', 'low']) {
      if (Number.isFinite(Number(fullReport.severityCounts[k]))) {
        sevCounts[k] = Math.max(sevCounts[k], Number(fullReport.severityCounts[k]));
      }
    }
  }

  const isSuppressed = fullReport.headlineScoreSuppressed === true || fullReport.readinessScore === null;

  const bucketScores = {};
  const rawBuckets = fullReport.buckets || fullReport.bucketSummary || [];
  if (Array.isArray(rawBuckets)) {
    for (const b of rawBuckets) {
      if (b && b.id) {
        const bCount = Number(
          (b.counts && b.counts.total) ??
          b.findingCount ??
          b.count ??
          (Array.isArray(b.findings) ? b.findings.length : 0)
        );
        const bReadiness = isSuppressed
          ? null
          : b.readinessScore !== null && b.readinessScore !== undefined && Number.isFinite(Number(b.readinessScore))
            ? Math.round(Number(b.readinessScore) * 100) / 100
            : (b.riskScore !== null && b.riskScore !== undefined && Number.isFinite(Number(b.riskScore))
              ? Math.round((100 - Number(b.riskScore)) * 100) / 100
              : 100);
        const bRisk = isSuppressed
          ? null
          : b.riskScore !== null && b.riskScore !== undefined && Number.isFinite(Number(b.riskScore))
            ? Math.round(Number(b.riskScore) * 100) / 100
            : Math.round(Math.max(0, Math.min(100, 100 - bReadiness)) * 100) / 100;
        bucketScores[b.id] = {
          label: sanitizeShortText(b.label || b.name || b.id, 40),
          count: bCount,
          readinessScore: bReadiness,
          riskScore: bRisk,
        };
      }
    }
  } else if (rawBuckets && typeof rawBuckets === 'object') {
    for (const [k, b] of Object.entries(rawBuckets)) {
      if (b && typeof b === 'object') {
        const bCount = Number(
          (b.counts && b.counts.total) ??
          b.findingCount ??
          b.count ??
          (Array.isArray(b.findings) ? b.findings.length : 0)
        );
        const bReadiness = isSuppressed
          ? null
          : b.readinessScore !== null && b.readinessScore !== undefined && Number.isFinite(Number(b.readinessScore))
            ? Math.round(Number(b.readinessScore) * 100) / 100
            : (b.riskScore !== null && b.riskScore !== undefined && Number.isFinite(Number(b.riskScore))
              ? Math.round((100 - Number(b.riskScore)) * 100) / 100
              : 100);
        const bRisk = isSuppressed
          ? null
          : b.riskScore !== null && b.riskScore !== undefined && Number.isFinite(Number(b.riskScore))
            ? Math.round(Number(b.riskScore) * 100) / 100
            : Math.round(Math.max(0, Math.min(100, 100 - bReadiness)) * 100) / 100;
        bucketScores[k] = {
          label: sanitizeShortText(b.label || b.name || k, 40),
          count: bCount,
          readinessScore: bReadiness,
          riskScore: bRisk,
        };
      }
    }
  }

  const personaCodes = [...personaSet]
    .map((p) => PERSONA_SHORT_CODES[p] || p.slice(0, 2).toUpperCase())
    .filter(Boolean);
  const uniqueCodes = [...new Set(personaCodes)];

  const resolvedReadiness = isSuppressed
    ? null
    : fullReport.readinessScore !== null && fullReport.readinessScore !== undefined && Number.isFinite(Number(fullReport.readinessScore))
      ? Math.round(Number(fullReport.readinessScore) * 100) / 100
      : derivedMetrics.readinessScore;
  const resolvedOverallScore = isSuppressed
    ? null
    : fullReport.overallRiskScore !== null && fullReport.overallRiskScore !== undefined && Number.isFinite(Number(fullReport.overallRiskScore))
      ? Math.round(Number(fullReport.overallRiskScore) * 100) / 100
      : Math.round(Math.max(0, Math.min(100, 100 - resolvedReadiness)) * 100) / 100;
  const resolvedGrade = isSuppressed
    ? 'UNSCORED'
    : String(fullReport.riskGrade || meta.riskGrade || derivedMetrics.riskGrade || 'N/A');
  const resolvedScoringModel = sanitizeShortText(
    fullReport.scoringModel || derivedMetrics.scoringModel || 'contextual-risk-v2',
    40
  );
  const resolvedApplicationProfile = sanitizeApplicationProfileSnapshot(
    fullReport.applicationProfile || derivedMetrics.applicationProfile
  );
  const resolvedGradeCeiling = sanitizeGradeCeilingSnapshot(
    fullReport.gradeCeiling || derivedMetrics.gradeCeiling,
    fullReport.gradeCeilingReason || derivedMetrics.gradeCeilingReason
  );

  const contentPayload = {
    project,
    scoringModel: resolvedScoringModel,
    riskGrade: resolvedGrade,
    readinessScore: resolvedReadiness,
    overallRiskScore: resolvedOverallScore,
    headlineScoreSuppressed: isSuppressed,
    applicationProfile: resolvedApplicationProfile,
    gradeCeiling: resolvedGradeCeiling,
    totalFindings: Number(fullReport.totalFindings ?? (fullReport.severityCounts && fullReport.severityCounts.total) ?? findings.length),
    corroboratedCount: Number(
      fullReport.corroboratedCount ??
      (fullReport.severityCounts && fullReport.severityCounts.corroborated) ??
      findings.filter((f) => f.corroborated).length
    ),
    severityCounts: sevCounts,
    findings,
  };
  const contentSha256 = crypto
    .createHash('sha256')
    .update(JSON.stringify(contentPayload))
    .digest('hex');

  const stamp = createdAtUtc.replace(/[^0-9]/g, '').slice(0, 14);
  const reportId = meta.reportId || `rpt_${stamp}_${contentSha256.slice(0, 8)}`;

  return {
    schema: REPORT_SNAPSHOT_SCHEMA,
    reportId,
    projectId,
    project,
    title: sanitizeShortText(meta.title || fullReport.title || `${project} Crew Audit Report`, 120),
    createdAtUtc,
    source: sanitizeShortText(meta.source || 'audit-boards', 32),
    boardCount: Number(meta.boardCount ?? (Array.isArray(fullReport.boards) ? fullReport.boards.length : 0)),
    scoringModel: resolvedScoringModel,
    applicationProfile: resolvedApplicationProfile,
    gradeCeiling: resolvedGradeCeiling,
    riskGrade: contentPayload.riskGrade,
    readinessScore: contentPayload.readinessScore,
    overallRiskScore: contentPayload.overallRiskScore,
    headlineScoreSuppressed: isSuppressed,
    totalFindings: contentPayload.totalFindings,
    corroboratedCount: contentPayload.corroboratedCount,
    severityCounts: sevCounts,
    bucketScores,
    engagedCodes: uniqueCodes,
    findings,
    vibesSummary: meta.vibesSummary || null,
    contentSha256,
  };
}

/**
 * Save a report snapshot into `$CREW_CONFIG_DIR/telemetry/reports/`.
 * Deduplicates consecutive identical snapshots for the same project unless `forceNew: true`
 * (used when the user explicitly clicks "Launch Re-Analysis" so every re-run is visible!).
 */
function archiveCrewReport(fullReport, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const telemetryDir = opts.telemetryDir || resolveTelemetryDirLocal(opts.env);
  const snapshot = normalizeReportSnapshot(fullReport, opts);
  const indexDoc = readReportsIndex(telemetryDir);

  // Deduplicate passive auto-scans if the latest report for the same project has identical contentSha256
  if (!opts.forceNew) {
    const latestForProj = indexDoc.reports.find((r) => r.project === snapshot.project);
    if (latestForProj && latestForProj.contentSha256 === snapshot.contentSha256) {
      return { saved: false, deduplicated: true, report: loadArchivedReport(telemetryDir, latestForProj.reportId) || snapshot };
    }
  }

  // Ensure unique reportId when forceNew is true within same second
  let reportId = snapshot.reportId;
  let suffix = 1;
  while (indexDoc.reports.some((r) => r.reportId === reportId)) {
    reportId = `${snapshot.reportId}_${suffix++}`;
  }
  snapshot.reportId = reportId;

  const reportsDir = path.join(telemetryDir, 'reports');
  ensureSafeDir(reportsDir, 'reports dir', telemetryDir);
  const reportFile = path.join(reportsDir, `${reportId}.json`);
  writeAtomicNoFollow(reportFile, `${JSON.stringify(snapshot, null, 2)}\n`, `report ${reportId}`, 0o600, telemetryDir);

  const summaryEntry = {
    reportId: snapshot.reportId,
    projectId: snapshot.projectId,
    project: snapshot.project,
    title: snapshot.title,
    createdAtUtc: snapshot.createdAtUtc,
    source: snapshot.source,
    boardCount: snapshot.boardCount,
    scoringModel: snapshot.scoringModel,
    applicationProfile: snapshot.applicationProfile,
    gradeCeiling: snapshot.gradeCeiling,
    riskGrade: snapshot.riskGrade,
    readinessScore: snapshot.readinessScore,
    overallRiskScore: snapshot.overallRiskScore,
    totalFindings: snapshot.totalFindings,
    corroboratedCount: snapshot.corroboratedCount,
    severityCounts: snapshot.severityCounts,
    engagedCodes: snapshot.engagedCodes,
    contentSha256: snapshot.contentSha256,
  };

  indexDoc.schema = REPORTS_INDEX_SCHEMA;
  indexDoc.reports = [summaryEntry, ...indexDoc.reports.filter((r) => r.reportId !== reportId)].slice(
    0,
    MAX_STORED_REPORTS
  );
  writeReportsIndex(telemetryDir, indexDoc);

  // Update project registry metadata if cwd provided
  if (opts.cwd) {
    const projReports = indexDoc.reports.filter((r) => r.project === snapshot.project);
    registerProjectWorkspace(opts.cwd, {
      telemetryDir,
      env: opts.env,
      project: snapshot.project,
      latestReportId: snapshot.reportId,
      latestGrade: snapshot.riskGrade,
      latestReadinessScore: snapshot.readinessScore,
      latestRiskScore: snapshot.overallRiskScore,
      reportCount: projReports.length,
    });
  }

  return { saved: true, deduplicated: false, report: snapshot };
}

function loadArchivedReport(telemetryDir, reportId) {
  if (!isSafeReportId(reportId)) return null;
  const file = path.join(telemetryDir, 'reports', `${reportId}.json`);
  try {
    assertNoAncestorSymlinks(file, `report ${reportId}`, telemetryDir);
    const st = assertNotSymlinkIfExists(file, `report ${reportId}`);
    if (!st || !st.isFile() || st.size <= 0 || st.size > MAX_REPORT_FILE_BYTES) return null;
    return JSON.parse(readRegularFileBounded(file, MAX_REPORT_FILE_BYTES, `report ${reportId}`, telemetryDir));
  } catch {
    return null;
  }
}

/**
 * Compare a newer report snapshot against an older baseline report snapshot.
 */
function compareReportSnapshots(current, previous) {
  if (!current || !previous) return null;
  const curMap = new Map((current.findings || []).map((f) => [f.key || normalizeFindingKey(f), f]));
  const prevMap = new Map((previous.findings || []).map((f) => [f.key || normalizeFindingKey(f), f]));

  const resolvedFindings = [];
  const persistingFindings = [];
  const newFindings = [];

  for (const [k, pf] of prevMap.entries()) {
    if (!curMap.has(k)) resolvedFindings.push(pf);
    else persistingFindings.push(curMap.get(k));
  }
  for (const [k, cf] of curMap.entries()) {
    if (!prevMap.has(k)) newFindings.push(cf);
  }

  const parseFiniteOrNull = (val) =>
    val !== null && val !== undefined && Number.isFinite(Number(val)) ? Number(val) : null;
  const curUnscored =
    current.headlineScoreSuppressed === true ||
    current.readinessScore === null ||
    String(current.riskGrade || '').toUpperCase() === 'UNSCORED';
  const prevUnscored =
    previous.headlineScoreSuppressed === true ||
    previous.readinessScore === null ||
    String(previous.riskGrade || '').toUpperCase() === 'UNSCORED';
  const curRisk = curUnscored ? null : (parseFiniteOrNull(current.overallRiskScore) ?? 0);
  const prevRisk = prevUnscored ? null : (parseFiniteOrNull(previous.overallRiskScore) ?? 0);
  const riskScoreDelta =
    curRisk !== null && prevRisk !== null ? Math.round((curRisk - prevRisk) * 100) / 100 : null;
  const curReadiness = curUnscored
    ? null
    : (parseFiniteOrNull(current.readinessScore) ?? Math.max(0, 100 - (curRisk || 0)));
  const prevReadiness = prevUnscored
    ? null
    : (parseFiniteOrNull(previous.readinessScore) ?? Math.max(0, 100 - (prevRisk || 0)));
  const readinessScoreDelta =
    curReadiness !== null && prevReadiness !== null
      ? Math.round((curReadiness - prevReadiness) * 100) / 100
      : null;
  const findingsDelta = (current.totalFindings || 0) - (previous.totalFindings || 0);

  return {
    currentReportId: current.reportId,
    previousReportId: previous.reportId,
    previousCreatedAtUtc: previous.createdAtUtc,
    gradeBefore: previous.riskGrade,
    gradeAfter: current.riskGrade,
    readinessBefore: prevReadiness,
    readinessAfter: curReadiness,
    readinessScoreDelta,
    riskScoreBefore: prevRisk,
    riskScoreAfter: curRisk,
    riskScoreDelta,
    findingsDelta,
    resolvedCount: resolvedFindings.length,
    newCount: newFindings.length,
    persistingCount: persistingFindings.length,
    resolvedFindings: resolvedFindings.slice(0, 40),
    newFindings: newFindings.slice(0, 40),
    trend:
      curUnscored || prevUnscored
        ? resolvedFindings.length > newFindings.length
          ? 'improved'
          : newFindings.length > resolvedFindings.length
            ? 'regressed'
            : 'unscored'
        : riskScoreDelta < 0 || resolvedFindings.length > newFindings.length
          ? 'improved'
          : riskScoreDelta > 0 || newFindings.length > resolvedFindings.length
            ? 'regressed'
            : 'unchanged',
  };
}

/**
 * List archived reports (most recent first) with full finding payloads for the
 * dashboard Reports tab (bounded to recent 40 full snapshots so HTML stays fast).
 */
function listArchivedReportsForDashboard(telemetryDir, maxFull = 40) {
  const indexDoc = readReportsIndex(telemetryDir);
  const out = [];
  for (const entry of indexDoc.reports.slice(0, maxFull)) {
    const full = loadArchivedReport(telemetryDir, entry.reportId);
    out.push(full || { ...entry, findings: [], bucketScores: {} });
  }
  return out;
}

/**
 * Discover `.crew/flashmob/<slug>/board.md` files in a project root (fail-closed on symlinks).
 */
function findBoardPathsInProject(projectRoot) {
  const resolvedRoot = path.resolve(projectRoot);
  const fmRoot = path.join(resolvedRoot, '.crew', 'flashmob');
  const boardPaths = [];
  try {
    assertNoAncestorSymlinks(fmRoot, 'flashmob dir', resolvedRoot);
    const st = assertNotSymlinkIfExists(fmRoot, 'flashmob dir');
    if (!st || !st.isDirectory()) return boardPaths;
    for (const e of fs.readdirSync(fmRoot, { withFileTypes: true })) {
      if (e.isSymbolicLink() || !e.isDirectory()) continue;
      const bp = path.join(fmRoot, e.name, 'board.md');
      const bst = assertNotSymlinkIfExists(bp, 'board.md');
      if (bst && bst.isFile() && bst.size > 0) boardPaths.push(bp);
    }
  } catch {
    // ignore
  }
  return boardPaths.sort();
}

/**
 * Run a deterministic, zero-token re-analysis on a project directory:
 *   1. Re-aggregates all `.crew/flashmob/<slug>/board.md` boards (if present) via `aggregateCrewReport`.
 *   2. If no audit boards exist yet, inspects `.ai-audit/` VIBES annotations/incidents &
 *      engaged roster so the project still gets a fresh, comparable health/risk snapshot.
 *   3. Archives the new snapshot (`forceNew: true`) and returns a direct diff against
 *      the previous archived report for that project!
 */
function runProjectReanalysis(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const telemetryDir = opts.telemetryDir || resolveTelemetryDirLocal(env);

  let targetRoot = opts.cwd ? path.resolve(opts.cwd) : null;
  let registered = null;
  if (opts.projectId || opts.project) {
    registered = resolveRegisteredProjectRoot(telemetryDir, opts.projectId || opts.project);
    if (registered && registered.rootPath) {
      targetRoot = registered.rootPath;
    }
  }
  if (!targetRoot) {
    throw new Error(`Project '${opts.projectId || opts.project || ''}' is not registered or directory not found`);
  }

  const rootSt = fs.lstatSync(targetRoot);
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    throw new Error('Refusing symlink or non-directory project root for re-analysis');
  }

  const projectName = sanitizeProjectBasename(opts.project || (registered && registered.project) || targetRoot);
  const projectId = (registered && registered.projectId) || computeProjectId(projectName, targetRoot);

  // Locate previous report for comparison BEFORE saving the new one
  const prevIndex = readReportsIndex(telemetryDir);
  const prevEntry = prevIndex.reports.find((r) => r.projectId === projectId || r.project === projectName) || null;
  const previousReport = prevEntry ? loadArchivedReport(telemetryDir, prevEntry.reportId) : null;

  const boardPaths = findBoardPathsInProject(targetRoot);
  let fullReport = null;
  let source = 'reanalysis';

  if (boardPaths.length > 0) {
    fullReport = aggregateCrewReport({
      boards: boardPaths,
      cwd: targetRoot,
      target: projectName,
      title: `${projectName} Re-Analysis (${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC)`,
      env,
    });
    source = 'reanalysis-boards';
  } else {
    // Synthesize a deterministic workspace provenance/VIBES snapshot when no flashmob boards exist
    const findings = [];
    let maxPrism = 0;
    const annPath = path.join(targetRoot, '.ai-audit', 'annotations.jsonl');
    try {
      assertNoAncestorSymlinks(annPath, 'VIBES annotations.jsonl', targetRoot);
      const ast = assertNotSymlinkIfExists(annPath, 'VIBES annotations.jsonl');
      if (ast && ast.isFile() && ast.size > 0 && ast.size <= 4 * 1024 * 1024) {
        const raw = readRegularFileBounded(annPath, 4 * 1024 * 1024, 'VIBES annotations.jsonl', targetRoot);
        for (const line of raw.split(/\r?\n/)) {
          const t = line.trim();
          if (!t.startsWith('{')) continue;
          try {
            const rec = JSON.parse(t);
            const r = Number(rec.risk_score || 0);
            if (Number.isFinite(r) && r > maxPrism) maxPrism = r;
            if (r >= 0.6 || rec.type === 'incident') {
              findings.push({
                id: rec.id || `VIBES-${findings.length + 1}`,
                severity: r >= 0.8 ? 'critical' : r >= 0.6 ? 'high' : 'medium',
                bucket: 'security',
                title: sanitizeShortText(rec.summary || rec.message || rec.reason || 'High-risk VIBES annotation', 140),
                location: sanitizeShortText(rec.file_path || rec.file || 'workspace', 100),
                evidence: `PRISM risk ${r.toFixed(2)}`,
                persona: 'neckbeard',
                riskScore: Math.round(r * 100),
              });
            }
          } catch {
            // skip malformed line
          }
        }
      }
    } catch {
      // ignore missing .ai-audit
    }
    const wsMetrics = computeReadinessMetrics(findings, null, { cwd: targetRoot });
    const prismFloorScore = maxPrism > 0 ? Math.max(0, 100 - Math.min(100, Math.round(maxPrism * 100))) : 100;
    const wsReadiness = findings.length > 0 ? wsMetrics.readinessScore : Math.min(wsMetrics.readinessScore, prismFloorScore);
    const overallScore = Math.max(0, Math.min(100, Math.round((100 - wsReadiness) * 100) / 100));
    const grade =
      findings.length > 0
        ? wsMetrics.riskGrade
        : wsReadiness >= 90
          ? 'A'
          : wsReadiness >= 75
            ? 'B'
            : wsReadiness >= 50
              ? 'C'
              : wsReadiness >= 35
                ? 'D'
                : 'F';
    fullReport = {
      title: `${projectName} Workspace Re-Analysis`,
      target: projectName,
      generatedAtUtc: new Date().toISOString(),
      scoringModel: wsMetrics.scoringModel,
      applicationProfile: wsMetrics.applicationProfile,
      gradeCeiling: wsMetrics.gradeCeiling,
      gradeCeilingReason: wsMetrics.gradeCeilingReason,
      readinessScore: wsReadiness,
      riskGrade: grade,
      overallRiskScore: overallScore,
      totalFindings: findings.length,
      corroboratedCount: 0,
      buckets: wsMetrics.buckets,
      boards: [],
      findings,
    };
    source = 'reanalysis-workspace';
  }

  const archived = archiveCrewReport(fullReport, {
    telemetryDir,
    env,
    cwd: targetRoot,
    project: projectName,
    projectId,
    source,
    boardCount: boardPaths.length,
    forceNew: true,
  });

  const comparison = compareReportSnapshots(archived.report, previousReport);

  return capReanalysisResult(
    {
      ok: true,
      project: projectName,
      projectId,
      report: archived.report,
      previousReportId: previousReport ? previousReport.reportId : null,
      comparison,
    },
    opts.maxOutputBytes || MAX_REPORT_OUTPUT_BYTES - 2
  );
}

/**
 * Enforce Axis A <= 8192 UTF-8 byte CLI `--json` ceiling on `runProjectReanalysis`
 * return payloads while leaving the full archived snapshot on disk untouched.
 */
function capReanalysisResult(result, maxBytes = MAX_REPORT_OUTPUT_BYTES - 2) {
  if (!result || typeof result !== 'object') return result;
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes) {
    return result;
  }

  const rpt = result.report && typeof result.report === 'object' ? result.report : {};
  const allFindings = Array.isArray(rpt.findings) ? rpt.findings : [];
  const compactFinding = (f) => ({
    id: f.id,
    severity: f.severity,
    bucket: f.bucket,
    title: f.title,
    location: f.location,
    activation: f.activation || 'default',
    sensitivity: f.sensitivity || 'internal',
    ...(f.verdict ? { verdict: f.verdict } : {}),
    corroborated: Boolean(f.corroborated),
    contextualPenalty: f.contextualPenalty ?? null,
  });

  const cmp = result.comparison && typeof result.comparison === 'object' ? result.comparison : null;
  const buildCmp = (diffCap) =>
    cmp
      ? {
          ...cmp,
          resolvedFindings: (cmp.resolvedFindings || []).slice(0, diffCap).map(compactFinding),
          newFindings: (cmp.newFindings || []).slice(0, diffCap).map(compactFinding),
          truncated:
            (cmp.resolvedFindings || []).length > diffCap ||
            (cmp.newFindings || []).length > diffCap,
        }
      : null;

  for (const [fCap, dCap] of [
    [25, 10],
    [12, 5],
    [5, 3],
    [2, 1],
    [0, 0],
  ]) {
    const candidate = {
      ...result,
      truncated: true,
      report: {
        ...rpt,
        findings: allFindings.slice(0, fCap).map(compactFinding),
        omittedFindings: Math.max(0, allFindings.length - fCap),
      },
      comparison: buildCmp(dCap),
    };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      return candidate;
    }
  }

  return {
    ok: result.ok,
    project: result.project,
    projectId: result.projectId,
    truncated: true,
    previousReportId: result.previousReportId,
    report: {
      reportId: rpt.reportId,
      project: rpt.project,
      scoringModel: rpt.scoringModel,
      readinessScore: rpt.readinessScore,
      riskGrade: rpt.riskGrade,
      overallRiskScore: rpt.overallRiskScore,
      totalFindings: rpt.totalFindings,
      applicationProfile: rpt.applicationProfile,
      gradeCeiling: rpt.gradeCeiling,
      findings: [],
      omittedFindings: allFindings.length,
    },
    comparison: buildCmp(0),
  };
}

module.exports = {
  PROJECTS_SCHEMA,
  REPORTS_INDEX_SCHEMA,
  REPORT_SNAPSHOT_SCHEMA,
  computeProjectId,
  sanitizeProjectBasename,
  readProjectsStore,
  registerProjectWorkspace,
  listRegisteredProjectsPublic,
  resolveRegisteredProjectRoot,
  readReportsIndex,
  archiveCrewReport,
  loadArchivedReport,
  compareReportSnapshots,
  listArchivedReportsForDashboard,
  findBoardPathsInProject,
  runProjectReanalysis,
  capReanalysisResult,
};
