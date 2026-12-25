#!/usr/bin/env node
'use strict';
/**
 * Standalone Crew Flashmob CLI (`crew-flashmob` / `crew-mob`).
 *
 * Commands:
 *   crew-flashmob plan [--json] [--host <id>] [--semantic-check] [--graph <p>] [--cwd <d>] [--out <p>]
 *                                                       Read JSON FlashmobRequest on stdin, emit validated plan.
 *   crew-flashmob mob plan [options]                    Alias for `plan`.
 *   crew-flashmob semantic-check [--cwd <d>] [--graph <p>] [--out <p>] [--json]
 *                                                       Check cross-slice coupling for a plan or request on stdin.
 *   crew-flashmob verify-diff --handle <m|all> [--base <ref>] [--cwd <d>] [--plan <p>] [--json]
 *                                                       Audit git diff ownership & read-only verifier guarantee.
 *   crew-flashmob harness [--json]                      Detect active runtime harness & provider policy.
 *   crew-flashmob board validate --file <path>          Validate a `.crew/flashmob/<name>/board.md` file.
 *   crew-flashmob board post --file <path> --flashmob <slug> --number <n> --from <h> --to <h> [--body <text>]
 *   crew-flashmob board audit --file <path> [--plan <path>] [--max-rounds <n>] [--json]
 *                                                       Audit all 3 CrewFlashMob landing gates on a board (<= 8 KiB).
 *   crew-flashmob telemetry record [--db <path>] [--json]
 *                                                       Record wave telemetry event(s) (<= 256 KiB JSON on stdin).
 *   crew-flashmob telemetry summary [--db <path>] [--flashmob <slug>] [--limit <n>] [--json]
 *                                                       Summarize wave latency, retries, rejections, and burn (<= 8 KiB).
 *   crew-flashmob telemetry recommend [--db <path>] [--persona <id>] [--json]
 *                                                       Recommend slice sizing & cross-family reviewer pairing (<= 8 KiB).
 *   crew-flashmob telemetry export --out <path> [--db <path>] [--flashmob <slug>] [--json]
 *                                                       Atomically export full telemetry report to --out.
 *   crew-flashmob doctor [--cwd <dir>] [--enclave] [--json]
 *                                                       Read-only readiness & Antigravity 1x drift check (<= 8 KiB).
 *   crew-flashmob status [--json] [--cwd <dir>]         List installed Crew personas and active flashmob boards.
 */

const fs = require('fs');
const path = require('path');
const {
  LANE_SPECS,
  OFFICIAL_HANDLES,
  VALID_HOSTS,
  FlashmobError,
  collectFlashmobRequestPersonas,
  collectFlashmobRequestSkills,
  planFlashmob,
  parseBoard,
  validateBoardPostInput,
  appendBoardPost,
  normalizePath,
  slugOk,
} = require('../lib/flashmob');
const {
  detectRuntimeHarness,
  DEFAULT_AGENT_TURN_LIMITS,
  computeWorkAnchoredTurnBudget,
} = require('../lib/harness');
const {
  MAX_SEMANTIC_OUTPUT_BYTES,
  checkSemanticOverlap,
} = require('../lib/semantic-overlap');
const {
  MAX_SLICE_AUDIT_OUTPUT_BYTES,
  auditSliceChanges,
} = require('../lib/slice-audit');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  writeAtomicNoFollow,
  withExclusiveLock,
  getHomeDir,
  resolveCrewConfigDir,
} = require('../lib/fs-safe');

let reportAggregateMod = null;
function loadReportAggregate() {
  if (!reportAggregateMod) {
    reportAggregateMod = require('../lib/report-aggregate');
  }
  return reportAggregateMod;
}

let hostCapabilitiesMod = null;
function loadHostCapabilities() {
  if (!hostCapabilitiesMod) {
    hostCapabilitiesMod = require('../lib/host-capabilities');
  }
  return hostCapabilitiesMod;
}

function resolveCodexPlanPolicyOptions(host, env, cwd) {
  const normalizedHost = String(host || '').trim().toLowerCase();
  if (normalizedHost !== 'codex') return {};
  try {
    const { resolveEffectiveCodexConfig, discoverHostCapabilities } = loadHostCapabilities();
    const effectiveConfig = resolveEffectiveCodexConfig({ env, cwd: cwd || null });
    const hostCapabilities = discoverHostCapabilities({ host: 'codex', env, cwd: cwd || null });
    return {
      includeExecutionPolicy: true,
      effectiveConfig,
      hostCapabilities,
    };
  } catch {
    return { includeExecutionPolicy: true };
  }
}

let reportVisualsMod = null;
function loadReportVisuals() {
  if (!reportVisualsMod) {
    reportVisualsMod = require('../lib/report-visuals');
  }
  return reportVisualsMod;
}

let hqTelemetryMod = null;
function loadHqTelemetry() {
  if (!hqTelemetryMod) {
    hqTelemetryMod = require('../lib/hq-telemetry');
  }
  return hqTelemetryMod;
}

let hqDashboardMod = null;
function loadHqDashboard() {
  if (!hqDashboardMod) {
    hqDashboardMod = require('../lib/hq-dashboard');
  }
  return hqDashboardMod;
}

let hqReportsMod = null;
function loadHqReports() {
  if (!hqReportsMod) {
    hqReportsMod = require('../lib/hq-reports');
  }
  return hqReportsMod;
}

let hqServerMod = null;
function loadHqServer() {
  if (!hqServerMod) {
    hqServerMod = require('../lib/hq-server');
  }
  return hqServerMod;
}

let statusBarMod = null;
function loadStatusBar() {
  if (!statusBarMod) {
    statusBarMod = require('../lib/status-bar');
  }
  return statusBarMod;
}

let turnCapControlMod = null;
function loadTurnCapControl() {
  if (!turnCapControlMod) {
    turnCapControlMod = require('../lib/turn-cap-control');
  }
  return turnCapControlMod;
}

let remediationPlaybookMod = null;
function loadRemediationPlaybook() {
  if (!remediationPlaybookMod) {
    remediationPlaybookMod = require('../lib/remediation-playbook');
  }
  return remediationPlaybookMod;
}

let lessonsStoreMod = null;
function loadLessonsStore() {
  if (!lessonsStoreMod) {
    lessonsStoreMod = require('../lib/lessons-store');
  }
  return lessonsStoreMod;
}

let userStyleMod = null;
function loadUserStyle() {
  if (!userStyleMod) {
    userStyleMod = require('../lib/user-style');
  }
  return userStyleMod;
}

let autoUpdateMod = null;
function loadAutoUpdate() {
  if (!autoUpdateMod) {
    autoUpdateMod = require('../lib/auto-update');
  }
  return autoUpdateMod;
}

let graphOwnerMod = null;
function loadGraphOwner() {
  if (!graphOwnerMod) {
    graphOwnerMod = require('../lib/graph-owner');
  }
  return graphOwnerMod;
}

let modelProfilesMod = null;
function loadModelProfiles() {
  if (!modelProfilesMod) {
    modelProfilesMod = require('../lib/model-profiles');
  }
  return modelProfilesMod;
}

let claimLedgerMod = null;
function loadClaimLedger() {
  if (!claimLedgerMod) {
    claimLedgerMod = require('../lib/claim-ledger');
  }
  return claimLedgerMod;
}

let masteryDebriefMod = null;
function loadMasteryDebrief() {
  if (!masteryDebriefMod) {
    masteryDebriefMod = require('../lib/mastery-debrief');
  }
  return masteryDebriefMod;
}

let evidenceBundleMod = null;
function loadEvidenceBundle() {
  if (!evidenceBundleMod) {
    evidenceBundleMod = require('../lib/evidence-bundle');
  }
  return evidenceBundleMod;
}

let funnelAuditMod = null;
function loadFunnelAudit() {
  if (!funnelAuditMod) {
    funnelAuditMod = require('../lib/funnel-audit');
  }
  return funnelAuditMod;
}

let resourceLimitsMod = null;
function loadResourceLimits() {
  if (!resourceLimitsMod) {
    resourceLimitsMod = require('../lib/resource-limits');
  }
  return resourceLimitsMod;
}

let brainstormMod = null;
function loadBrainstorm() {
  if (!brainstormMod) {
    brainstormMod = require('../lib/brainstorm');
  }
  return brainstormMod;
}

function parseOptionalSparkFlag(rawFlag) {
  if (rawFlag === undefined || rawFlag === null) return undefined;
  const { VALID_SPARK_MODES } = loadBrainstorm();
  if (typeof rawFlag !== 'string' || !rawFlag.trim()) {
    throw new Error(`Invalid --spark: expected one of ${VALID_SPARK_MODES.join(', ')}`);
  }
  const normalized = rawFlag.trim().toLowerCase();
  if (!VALID_SPARK_MODES.includes(normalized)) {
    throw new Error(`Invalid --spark "${rawFlag}": expected one of ${VALID_SPARK_MODES.join(', ')}`);
  }
  return normalized;
}

let domainForgeMod = null;
function loadDomainForge() {
  if (!domainForgeMod) {
    domainForgeMod = require('../lib/domain-forge');
  }
  return domainForgeMod;
}

let teamStoreMod = null;
function loadTeamStore() {
  if (!teamStoreMod) {
    teamStoreMod = require('../lib/team-store');
  }
  return teamStoreMod;
}

let cliMenuMod = null;
function loadCliMenu() {
  if (!cliMenuMod) {
    cliMenuMod = require('../lib/cli-menu');
  }
  return cliMenuMod;
}

function resolveOptionalTeamFlag(rawTeamFlag, { cwd, env } = {}) {
  if (rawTeamFlag === undefined || rawTeamFlag === null) return null;
  if (typeof rawTeamFlag !== 'string' || !rawTeamFlag.trim()) {
    throw new Error('Missing value for --team <id>');
  }
  const { resolveTeam } = loadTeamStore();
  const team = resolveTeam(rawTeamFlag.trim(), { cwd, env });
  if (!team) {
    throw new Error(`Saved team '${rawTeamFlag.trim()}' not found (check \`crew-flashmob team list\`)`);
  }
  return team;
}

function mergePersonasWithTeam(explicitPersonas, resolvedTeam) {
  if (!resolvedTeam) return explicitPersonas;
  const teamMembers =
    Array.isArray(resolvedTeam.orderedMemberIds) && resolvedTeam.orderedMemberIds.length > 0
      ? resolvedTeam.orderedMemberIds
      : resolvedTeam.members;
  if (!Array.isArray(explicitPersonas) || explicitPersonas.length === 0) {
    return [...teamMembers];
  }
  const seen = new Set(teamMembers);
  const merged = [...teamMembers];
  for (const p of explicitPersonas) {
    if (!seen.has(p)) {
      seen.add(p);
      merged.push(p);
    }
  }
  return merged;
}

function parseOptionalForgeFlag(rawFlag) {
  if (rawFlag === undefined || rawFlag === null) return undefined;
  const { VALID_FORGE_MODES } = loadDomainForge();
  if (typeof rawFlag !== 'string' || !rawFlag.trim()) {
    throw new Error(`Invalid --forge: expected one of ${VALID_FORGE_MODES.join(', ')}`);
  }
  const normalized = rawFlag.trim().toLowerCase();
  if (!VALID_FORGE_MODES.includes(normalized)) {
    throw new Error(`Invalid --forge "${rawFlag}": expected one of ${VALID_FORGE_MODES.join(', ')}`);
  }
  return normalized;
}

let promptCompilerMod = null;
function loadPromptCompiler() {
  if (!promptCompilerMod) {
    promptCompilerMod = require('../lib/prompt-compiler');
  }
  return promptCompilerMod;
}

let communityFeedbackMod = null;
function loadCommunityFeedback() {
  if (!communityFeedbackMod) {
    communityFeedbackMod = require('../lib/community-feedback');
  }
  return communityFeedbackMod;
}

let toonFormatMod = null;
function loadToonFormat() {
  if (!toonFormatMod) {
    toonFormatMod = require('../lib/toon-format');
  }
  return toonFormatMod;
}

function resolveCliOutputMode(flags, opts = {}) {
  const hasJson = flags.has('--json');
  const hasFullJson = Boolean(opts.hasFullJson);
  const hasToon = flags.has('--toon');
  const rawFormat = flags.get('--format');
  const parsedFormat =
    rawFormat !== undefined ? loadToonFormat().parseOutputFormatFlag(rawFormat, 'json') : null;
  if ((hasJson || hasFullJson) && hasToon) {
    throw new Error('Conflicting output format flags: cannot combine --json with --toon');
  }
  if ((hasJson || hasFullJson) && parsedFormat === 'toon') {
    throw new Error('Conflicting output format flags: cannot combine --json with --format toon');
  }
  if (hasToon && parsedFormat === 'json') {
    throw new Error('Conflicting output format flags: cannot combine --toon with --format json');
  }
  if (hasToon || parsedFormat === 'toon') return 'toon';
  if (hasJson || hasFullJson || parsedFormat === 'json') return 'json';
  return 'human';
}

function emitBoundedToon(payload, maxBytes, options = { minTabularRows: 1 }) {
  const { MAX_TOON_OUTPUT_BYTES, capToonPayload } = loadToonFormat();
  const effectiveMax = maxBytes !== undefined ? maxBytes : MAX_TOON_OUTPUT_BYTES - 1;
  const toonBody = capToonPayload(payload, effectiveMax, options);
  const stdout = `${toonBody}\n`;
  if (Buffer.byteLength(stdout, 'utf8') > effectiveMax + 1) {
    throw new Error(`TOON output exceeds ${effectiveMax + 1} byte stdout limit`);
  }
  return stdout;
}

function toToonZtcpSummary(ztcp) {
  if (!ztcp || typeof ztcp !== 'object') return null;
  return {
    mode: ztcp.mode || '',
    packEnabled: Boolean(ztcp.packEnabled),
    gateEnabled: Boolean(ztcp.gateEnabled),
    preVerifierGateRequired: Boolean(ztcp.preVerifierGateRequired),
    enableWcagPreCheck: Boolean(ztcp.enableWcagPreCheck),
    preVerifierGateCommand: ztcp.preVerifierGateCommand || '',
    slicePacks: (ztcp.slicePacks || []).map((sp) => ({
      handle: sp.handle || '',
      owns: Array.isArray(sp.owns) ? sp.owns.join(' ') : '',
      packPath: sp.packPath || '',
      summary: sp.summary || '',
      gateCommand: sp.gateCommand || '',
    })),
  };
}

function toToonSemanticWarnings(sw) {
  if (!sw || typeof sw !== 'object') return null;
  return {
    schemaVersion: sw.schemaVersion || 1,
    source: sw.source || 'none',
    writerSlicesChecked: sw.writerSlicesChecked ?? 0,
    ...(sw.scanNotice ? { scanNotice: sw.scanNotice } : {}),
    warningCount: sw.warningCount ?? 0,
    truncated: Boolean(sw.truncated),
    omittedRows: sw.omittedCount ?? 0,
    warnings: (sw.warnings || []).map((w) => ({
      severity: w.severity || 'medium',
      kind: w.kind || '',
      leftSlice: w.leftSlice || '',
      rightSlice: w.rightSlice || '',
      leftPath: w.leftPath || '',
      rightPath: w.rightPath || '',
      symbols: Array.isArray(w.symbols) ? w.symbols.join('+') : '',
      relation: w.relation || '',
      community: w.community !== null && w.community !== undefined ? String(w.community) : '',
      advice: w.advice || '',
    })),
  };
}

function toToonFlashmobPlan(plan) {
  const skillPaths = {};
  const members = (plan.members || []).map((m) => {
    if (m.skill && m.skillPath && !Object.hasOwn(skillPaths, m.skill)) {
      skillPaths[m.skill] = m.skillPath;
    }
    return {
      handle: m.handle,
      kind: m.kind,
      personaId: m.personaId,
      role: m.role || '',
      skill: m.skill || '',
      spawn: m.spawn || '',
      writes: Boolean(m.writes),
      recommendedMaxTurns: Number.isInteger(m.recommendedMaxTurns) ? m.recommendedMaxTurns : 0,
      owns: Array.isArray(m.owns) ? m.owns.join(' ') : '',
      checks: Array.isArray(m.checks) ? m.checks.join(' ') : '',
      doneWhen: m.doneWhen || '',
    };
  });
  const ztcp = toToonZtcpSummary(plan.ztcp);
  const semanticWarnings = toToonSemanticWarnings(plan.semanticWarnings);
  return {
    name: plan.name,
    host: plan.host,
    separateWorkingCopies: Boolean(plan.separateWorkingCopies),
    hostRule: plan.hostRule,
    ...(plan.gitTrailer ? { gitTrailer: plan.gitTrailer } : {}),
    ...(plan.schedulingMode ? { schedulingMode: plan.schedulingMode } : {}),
    ...(Number.isInteger(plan.activeConcurrency) ? { activeConcurrency: plan.activeConcurrency } : {}),
    ...(Number.isInteger(plan.maxSlices) ? { maxSlices: plan.maxSlices } : {}),
    ...(Number.isInteger(plan.maxPosts) ? { maxPosts: plan.maxPosts } : {}),
    ...(plan.forgeMode ? { forgeMode: plan.forgeMode } : {}),
    ...(plan.planPath ? { planPath: plan.planPath, boardPath: plan.boardPath, boardSeeded: Boolean(plan.boardSeeded) } : {}),
    recommendedMaxTurns: plan.recommendedMaxTurns,
    activePersonas: plan.activePersonas || [],
    pluginDirs: plan.pluginDirs || [],
    ...(Object.keys(skillPaths).length > 0 ? { skillPaths } : {}),
    members,
    ...(ztcp ? { ztcp } : {}),
    ...(semanticWarnings ? { semanticWarnings } : {}),
  };
}

function toToonFlatAuditPlan(auditPlan) {
  const { toToonFunnelPlan } = loadFunnelAudit();
  const baseToon = toToonFunnelPlan(auditPlan);
  const cm = auditPlan.coverageManifest;
  return {
    name: auditPlan.name,
    host: auditPlan.host,
    ...(auditPlan.architecture ? { architecture: auditPlan.architecture } : {}),
    ...(auditPlan.architectureReason ? { architectureReason: auditPlan.architectureReason } : {}),
    target: auditPlan.target || [],
    totalAgents: auditPlan.totalAgents,
    waveCount: auditPlan.waveCount,
    ...(Number.isInteger(auditPlan.recommendedMaxTurns) ? { recommendedMaxTurns: auditPlan.recommendedMaxTurns } : {}),
    ...(auditPlan.workSizing ? { workSizing: auditPlan.workSizing } : {}),
    ...(auditPlan.planPath ? { planPath: auditPlan.planPath } : {}),
    ...(auditPlan.checkpointPath ? { checkpointPath: auditPlan.checkpointPath } : {}),
    buckets: (auditPlan.buckets || []).map((b) => ({
      id: b.id,
      label: b.label,
      personas: (b.personas || []).join(' '),
    })),
    ...(cm ? {
      totalFiles: cm.totalFiles,
      totalBytes: cm.totalBytes,
      shards: (cm.shards || []).map((s) => ({
        id: s.id || s.shardId || '',
        fileCount: s.fileCount ?? 0,
        totalBytes: s.totalBytes ?? 0,
        trustBoundaries: Array.isArray(s.trustBoundaryFiles) ? s.trustBoundaryFiles.length : 0,
      })),
    } : {}),
    ...(baseToon.skillPaths ? { skillPaths: baseToon.skillPaths } : {}),
    waves: baseToon.waves,
    slices: baseToon.slices,
  };
}

function toToonFunnelAuditPlanEnvelope(funnelPlan, rawStage1) {
  const { toToonFunnelPlan } = loadFunnelAudit();
  const s1Toon = toToonFunnelPlan(rawStage1);
  return {
    schemaVersion: funnelPlan.schemaVersion,
    mode: funnelPlan.mode,
    architecture: funnelPlan.architecture,
    architectureReason: funnelPlan.architectureReason,
    name: funnelPlan.name,
    host: funnelPlan.host,
    target: funnelPlan.target || [],
    hasWebUi: Boolean(funnelPlan.hasWebUi),
    ...(funnelPlan.planPath ? { planPath: funnelPlan.planPath } : {}),
    ...(funnelPlan.checkpointPath ? { checkpointPath: funnelPlan.checkpointPath } : {}),
    stage0Summary: funnelPlan.stage0Summary,
    ...(s1Toon.cacheSummary ? { cacheSummary: s1Toon.cacheSummary } : {}),
    stage2Preview: funnelPlan.stage2Preview,
    ...(s1Toon.skillPaths ? { skillPaths: s1Toon.skillPaths } : {}),
    waves: s1Toon.waves,
    slices: s1Toon.slices,
  };
}

function mapAggregateReportTablesToon(fullReport) {
  const buckets = (fullReport.buckets || []).map((b) => ({
    id: b.id,
    label: b.label,
    critical: (b.counts && b.counts.critical) || 0,
    high: (b.counts && b.counts.high) || 0,
    medium: (b.counts && b.counts.medium) || 0,
    low: (b.counts && b.counts.low) || 0,
    total: (b.counts && b.counts.total) || 0,
  }));
  const agents = (fullReport.agents || []).map((a) => ({
    displayName: a.displayName,
    primaryBucket: a.primaryBucket || '',
    critical: (a.counts && a.counts.critical) || 0,
    high: (a.counts && a.counts.high) || 0,
    medium: (a.counts && a.counts.medium) || 0,
    low: (a.counts && a.counts.low) || 0,
    total: (a.counts && a.counts.total) || 0,
    corroboratedCount: a.corroboratedCount || 0,
  }));
  const findings = (fullReport.findings || []).map((f) => ({
    id: f.id,
    severity: f.severity,
    bucket: f.bucket || '',
    riskScore: f.riskScore ?? 0,
    fanIn: f.fanIn || 0,
    corroborated: Boolean(f.corroborated),
    sources: Array.isArray(f.sources)
      ? f.sources.map((s) => (typeof s === 'string' ? s : s.displayName)).join('+')
      : '',
    location: f.location || '',
    title: f.title || '',
  }));
  return { buckets, agents, findings };
}

function toToonFunnelTelemetry(f) {
  if (!f || typeof f !== 'object') return null;
  const ver = f.verification && typeof f.verification === 'object' ? f.verification : null;
  return {
    ...(f.schemaVersion !== undefined ? { schemaVersion: f.schemaVersion } : {}),
    ...(f.architecture ? { architecture: f.architecture } : {}),
    ...(f.auditName ? { auditName: f.auditName } : {}),
    ...(f.stage0 ? { stage0: f.stage0 } : {}),
    ...(f.dossierCache ? { dossierCache: f.dossierCache } : {}),
    ...(Number.isInteger(f.assumptionPairCount) ? { assumptionPairCount: f.assumptionPairCount } : {}),
    structuredCoverageLineCount: Array.isArray(f.structuredCoverageLines) ? f.structuredCoverageLines.length : 0,
    ...(ver ? {
      verification: {
        totalVerdicts: ver.totalVerdicts ?? 0,
        confirmedCount: ver.confirmedCount ?? 0,
        disputedCount: ver.disputedCount ?? 0,
        falsePositiveCount: ver.falsePositiveCount ?? 0,
        quarantinedFalsePositives: (ver.quarantinedFalsePositives || []).map((fp) => ({
          id: fp.id || '',
          severity: fp.severity || 'safe',
          location: fp.location || '',
          title: fp.title || '',
          verifierHandle: fp.verifierHandle || '',
          verifierEvidence: fp.verifierEvidence || '',
        })),
      },
    } : {}),
  };
}

function toToonAggregateReport(fullReport, outputs = null) {
  const { buckets, agents, findings } = mapAggregateReportTablesToon(fullReport);
  const cov = fullReport.coverage && fullReport.coverage.available ? fullReport.coverage : null;
  const funnel = toToonFunnelTelemetry(fullReport.funnel);
  return {
    schemaVersion: fullReport.schemaVersion || 1,
    ...(fullReport.scoringModel ? { scoringModel: fullReport.scoringModel } : {}),
    title: fullReport.title,
    target: fullReport.target,
    readinessScore: fullReport.readinessScore,
    ...(fullReport.headlineScoreSuppressed === true ? { headlineScoreSuppressed: true } : {}),
    riskGrade: fullReport.riskGrade,
    overallPosture: fullReport.overallPosture,
    agentCount: fullReport.agentCount ?? agents.length,
    severityCounts: fullReport.severityCounts || { critical: 0, high: 0, medium: 0, low: 0, total: 0, corroborated: 0 },
    ...(fullReport.executionAccounting ? {
      executionAccounting: {
        plannedRoles: fullReport.executionAccounting.plannedRoles,
        launchedWorkers: fullReport.executionAccounting.launchedWorkers,
        completedWorkers: fullReport.executionAccounting.completedWorkers,
        failedLaunches: fullReport.executionAccounting.failedLaunches,
        soloNotes: fullReport.executionAccounting.soloNotes,
        independentVerdicts: fullReport.executionAccounting.independentVerdicts,
      },
    } : {}),
    ...(cov ? {
      coverage: {
        totalFiles: cov.totalFiles ?? 0,
        fullReadFiles: cov.fullReadFiles ?? 0,
        byteCoveragePct: cov.byteCoveragePct ?? 0,
        fileCoveragePct: cov.fileCoveragePct ?? 0,
        isProvisional: Boolean(cov.isProvisional),
      },
    } : {}),
    ...(outputs ? { outputs } : {}),
    ...(funnel ? { funnel } : {}),
    buckets,
    agents,
    findings,
    truncated: false,
    omittedRows: 0,
  };
}

function toToonClaimsSummary(res) {
  return {
    schemaVersion: res.schemaVersion || 1,
    ok: res.ok !== false,
    ...(res.filePath ? { filePath: res.filePath } : {}),
    flashmob: res.flashmob || null,
    totalClaims: res.totalClaims ?? 0,
    counts: res.counts || {},
    unconfirmedHighCritical: res.unconfirmedHighCritical || [],
    openDisputes: res.openDisputes || [],
    secondAuditorRouting: (res.secondAuditorRouting || []).map((r) => ({
      id: r.id,
      severity: r.severity,
      author: r.author,
      excludeAuthor: r.excludeAuthor,
      location: r.location || '',
      title: r.title || '',
    })),
    claims: (res.claims || []).map((c) => ({
      id: c.id,
      author: c.author,
      severity: c.severity,
      status: c.status,
      location: c.location || '',
      title: c.title || '',
      confirmedBy: Array.isArray(c.confirmedBy) ? c.confirmedBy.join('+') : '',
      disputedBy: Array.isArray(c.disputedBy) ? c.disputedBy.join('+') : '',
    })),
    truncated: false,
    omittedRows: 0,
  };
}

function toToonTelemetrySummary(report) {
  if (!report || typeof report !== 'object') return report;
  const { omittedCount, ...rest } = report;
  return {
    ...rest,
    truncated: Boolean(report.truncated),
    omittedRows: Number.isInteger(report.omittedRows)
      ? report.omittedRows
      : (Number.isInteger(omittedCount) ? omittedCount : 0),
  };
}

function toToonModelsRecommend(out) {
  const fmtPatch = (p) =>
    p && typeof p === 'object'
      ? Object.entries(p).map(([k, v]) => `${k}=${v}`).join(' ')
      : '';
  return {
    ok: out.ok !== false,
    totalRuns: out.totalRuns ?? 0,
    recommendationsTotal: out.recommendationsTotal ?? 0,
    recommendations: (out.recommendations || []).map((r) => ({
      modelId: r.modelId || '',
      taskType: r.taskType || '',
      winner: r.winner || '',
      loser: r.loser || '',
      recalibrate: Boolean(r.recalibrateRecommended),
      patch: fmtPatch(r.suggestedPatch),
      evidence: r.evidence || '',
    })),
    applied: (out.applied || []).map((a) => ({
      modelId: a.modelId || '',
      patch: fmtPatch(a.patch),
    })),
    truncated: false,
    omittedRows: 0,
  };
}

function formatResourceLimitsHuman(res) {
  const hw = res.hardware || {};
  const ag = res.agents || {};
  const bg = res.budget || {};
  const tc = res.toolchains || {};
  const cgroupNote = hw.cgroupConstrained ? ' [cgroup-capped]' : '';
  const harnessSummary = Object.entries(res.harnesses || {})
    .map(([k, v]) => `${k}=${v.maxConcurrentAgents}`)
    .join(', ');
  const lines = [
    `CrewFlashMob Hardware Resource Limits (profile=${res.profile}, enabled=${res.enabled !== false}, mode=${res.mode || 'auto'})`,
    `  Hardware      : ${hw.platform || process.platform}/${hw.arch || process.arch} · ${hw.effectiveCpuCores} cores (${hw.totalMemGiB} GiB RAM, tier=${hw.tier})${cgroupNote}`,
    `  Agents        : maxConcurrentAgents=${ag.maxConcurrentAgents} (reserveCores=${bg.reserveCores}, usableCores=${bg.usableCores}, cpuShare/agent=${bg.perAgentCpuShare}, ram/agent=${bg.perAgentMemGiB} GiB)`,
    `  Harnesses     : ${harnessSummary}`,
    `  Rust / Cargo  : CARGO_BUILD_JOBS=${tc.rust && tc.rust.cargoBuildJobs} (solo=${tc.rust && tc.rust.cargoSoloBuildJobs}) · RAYON_NUM_THREADS=${tc.rust && tc.rust.rayonNumThreads} · RUST_TEST_THREADS=${tc.rust && tc.rust.rustTestThreads}`,
    `  Node / JS/TS  : UV_THREADPOOL_SIZE=${tc.node && tc.node.uvThreadpoolSize} · maxOldSpace=${tc.node && tc.node.nodeMaxOldSpaceMb}MB · jest/vitest=${tc.node && tc.node.vitestMaxThreads}`,
    `  Go / C++      : GOMAXPROCS=${tc.go && tc.go.goMaxProcs} · GOMEMLIMIT=${tc.go && tc.go.goMemLimit} · CMAKE_BUILD_PARALLEL_LEVEL=${tc.cpp && tc.cpp.cmakeBuildParallelLevel} · make -j${tc.cpp && tc.cpp.makeJobs}`,
    `  Python / JVM  : OMP/BLAS/MKL=${tc.python && tc.python.ompNumThreads} · PYTEST_XDIST_WORKERS=${tc.python && tc.python.pytestXdistWorkers} · GRADLE=${tc.jvm && tc.jvm.gradleMaxWorkers} · MAVEN=${tc.jvm && tc.jvm.mavenThreads}`,
    `  .NET / Bazel  : DOTNET_MAX_CPU=${tc.dotnet && tc.dotnet.maxCpuCount} · BAZEL_LOCAL_CPUS=${tc.bazel && tc.bazel.localCpuResources}`,
    ...(tc.graph
      ? [`  Graph (cg)    : CREW_GRAPH_JOBS=${tc.graph.crewGraphJobs} (solo=${tc.graph.crewGraphSoloJobs})`]
      : []),
  ];
  return lines.join('\n');
}

function formatFunnelIndexHuman(stage0, cacheDiff = null) {
  const chains = (stage0.directBypassSignals && stage0.directBypassSignals.sourceToSinkChains) || [];
  const crossChains = chains.filter((c) => c.crossSubsystem);
  const lines = [
    `CrewFlashMob Funnel Stage 0 Index (graph=${stage0.graphSource}, files=${stage0.totalFiles}, bytes=${stage0.totalBytes}, subsystems=${stage0.subsystemCount})`,
    `  Cross-Subsystem Edges: ${(stage0.crossSubsystemEdges || []).length} | Source->Sink Chains: ${chains.length} (${crossChains.length} cross-subsystem) | Trust Boundaries: ${(stage0.directBypassSignals.trustBoundaryFiles || []).length}`,
  ];
  if (cacheDiff) {
    lines.push(
      `  Dossier Cache: ${cacheDiff.cacheHitCount}/${cacheDiff.totalSubsystems} hits (${cacheDiff.cacheHitRatePct}%), ${cacheDiff.cacheMissCount} miss(es), impacted=${cacheDiff.impactedSubsystems.length}`
    );
  }
  for (const s of (stage0.subsystems || []).slice(0, 12)) {
    lines.push(
      `  - ${s.id} (${s.fileCount}f, ${Math.round(s.totalBytes / 1024)} KiB, risk=${s.riskScore}, src=${s.sourceCount}, sink=${s.sinkCount}, crypto=${s.cryptoCount}, tb=${s.trustBoundaryFiles.length})`
    );
  }
  if ((stage0.subsystems || []).length > 12) {
    lines.push(`  ... (+${stage0.subsystems.length - 12} more subsystem(s))`);
  }
  if (crossChains.length > 0) {
    lines.push(`  Top Cross-Subsystem Source->Sink Chains:`);
    for (const c of crossChains.slice(0, 5)) {
      lines.push(`    - ${c.id} [${c.sink.severity}] ${c.source.kind} -> ${c.sink.kind}: ${c.path.join(' -> ')}`);
    }
  }
  return lines.join('\n');
}

function formatFunnelPlanHuman(plan) {
  if (plan.stage === 'stage1-subsystems') {
    const cs = plan.cacheSummary || {};
    const lines = [
      `CrewFlashMob Funnel Stage 1 Plan: ${plan.name} (host=${plan.host}, slices=${plan.totalSlices}, waves=${plan.waveCount})`,
      `  Dossier Cache: ${cs.cacheHitCount || 0}/${cs.totalSubsystems || 0} hits (${cs.cacheHitRatePct || 0}% skipped), ${cs.cacheMissCount || 0} subsystem(s) to read (${Math.round((cs.missBytes || 0) / 1024)} KiB)`,
    ];
    for (const w of plan.waves || []) {
      lines.push(`  Wave ${w.wave} (${w.flashmob}, ${w.sliceCount} slices -> ${w.boardPath}): ${(w.subsystems || []).join(', ')}`);
    }
    if ((plan.shardFilesWritten || []).length > 0) {
      lines.push(`  Untruncated Shard Files: ${plan.shardFilesWritten.length} written under .crew/audit/${plan.name}/shards/`);
    }
    return lines.join('\n');
  }
  if (plan.stage === 'stage2-specialists') {
    const feedPart = plan.feedMode ? `, feed=${plan.feedMode} (avg=${plan.avgPerSpecialistFeedBytes || 0}B, max=${plan.maxPerSpecialistFeedBytes || 0}B)` : '';
    const lines = [
      `CrewFlashMob Funnel Stage 2 Plan: ${plan.name} (host=${plan.host}, tier=${plan.tier}, agents=${plan.totalAgents}, waves=${plan.waveCount}${feedPart})`,
      `  Dossier Context: ${plan.dossierContextBytes} bytes | Seam Assumption Pairs: ${plan.assumptionPairCount}${plan.dossierIndexPath ? ` | Index: ${plan.dossierIndexPath}` : ''}`,
    ];
    for (const w of plan.waves || []) {
      lines.push(`  Wave ${w.wave} (${w.flashmob}, ${w.sliceCount} pull-based specialists -> ${w.boardPath}): ${(w.personas || []).join(', ')}`);
    }
    return lines.join('\n');
  }
  if (plan.stage === 'stage3-verifier') {
    const lines = [
      `CrewFlashMob Funnel Stage 3 Adversarial Verifier Plan: ${plan.name} (host=${plan.host}, candidates=${plan.candidateCount}, waves=${plan.waveCount})`,
    ];
    for (const w of plan.waves || []) {
      lines.push(`  Wave ${w.wave} (${w.flashmob}, ${w.sliceCount} verifier(s), ${w.findingCount} finding(s) -> ${w.boardPath})`);
    }
    return lines.join('\n');
  }
  if (plan.stage === 'pr-plan') {
    const scope = plan.prScope || {};
    const cs = plan.cacheSummary || {};
    const cov = plan.coveragePlan || {};
    const s1 = plan.stage1 || {};
    const s2 = plan.stage2 || {};
    const strategyTag = plan.routingStrategy ? `, strategy=${plan.routingStrategy}` : '';
    const lines = [
      `CrewFlashMob Funnel Incremental PR Plan: ${plan.name} (base=${plan.baseRef}, host=${plan.host}, changedFiles=${scope.changedFileCount || 0}${strategyTag})`,
      `  Subsystems: mutated=${(scope.mutatedSubsystems || []).length} [${(scope.mutatedSubsystems || []).join(', ') || 'none'}], 1-hop neighbors=${(scope.neighborSubsystems || []).length} [${(scope.neighborSubsystems || []).join(', ') || 'none'}], baselineSweep=${cs.baselineSweepShardCount || 0}, skipped=${cs.skippedSubsystemCount || 0}/${cs.totalSubsystems || 0} (${cs.skippedSubsystemRatePct ?? 0}%)`,
      `  Dossier Cache: ${cs.cacheHitCount || 0}/${cs.totalSubsystems || 0} treeHash hits (${cs.cacheHitRatePct || 0}%), ${cs.cacheMissCount || 0} miss(es) (${Math.round((cs.missBytes || 0) / 1024)} KiB) | Affected Chains: ${scope.affectedChainCount || 0}`,
      `  Coverage Projection: ${cov.projectedByteCoveragePct ?? 100}% (${cov.cachedCoveredFiles || 0} cached + ${cov.freshReadFiles || 0} fresh / ${cov.totalRepoFiles || 0} files, fullRepoPreserved=${Boolean(cov.preservesFullRepoCoverage)})`,
      `  Stage 1 (Diff-Neighborhood First + Cold Sweep): ${s1.totalSlices || 0} slice(s) across ${s1.waveCount || 0} wave(s)`,
      `  Stage 2 (Specialists): ${s2.totalAgents || 0} specialist(s) across ${s2.waveCount || 0} wave(s) (impacted=${(scope.impactedSubsystems || []).length} subsystem(s))`,
    ];
    return lines.join('\n');
  }
  return `CrewFlashMob Funnel Plan: ${plan.name || 'audit'}`;
}

function formatAuditPlanHuman(auditPlan) {
  const lines = [
    `Full-Crew Audit Plan: ${auditPlan.name} (host=${auditPlan.host}, agents=${auditPlan.totalAgents}, waves=${auditPlan.waveCount}${auditPlan.recommendedMaxTurns ? `, maxTurns=${auditPlan.recommendedMaxTurns}` : ''})`,
    `  Target: ${auditPlan.target.join(', ')}`,
    `  Buckets: ${auditPlan.buckets.map((b) => `${b.label} (${b.personas.length})`).join(' · ')}`,
    `  Finding Format: ${auditPlan.findingFormat}`,
  ];
  if (auditPlan.coverageFormat) {
    lines.push(`  Coverage Format: ${auditPlan.coverageFormat}`);
  }
  if (auditPlan.workSizing) {
    const ws = auditPlan.workSizing;
    lines.push(
      `  Work Sizing: tier=${ws.tier} | corpus=${ws.corpusKind} (${ws.complexityMultiplier}x) | ${ws.rationale}`
    );
  }
  if (auditPlan.turnCapFormat) {
    lines.push(`  Turn Cap Alert Format: ${auditPlan.turnCapFormat}`);
  }
  if (auditPlan.baselineCheckFormat) {
    lines.push(`  Baseline Check Format: ${auditPlan.baselineCheckFormat}`);
  }
  if (auditPlan.baseline) {
    const bl = auditPlan.baseline;
    const omittedSuffix =
      bl.briefOmittedCount > 0 ? ` (${bl.briefIncludedCount} in brief, ${bl.briefOmittedCount} omitted)` : '';
    lines.push(
      `  Baseline Re-Verification: ${bl.findingCount} prior finding(s) -> ${bl.verifierHandle ? `@${bl.verifierHandle}` : 'none'}${omittedSuffix}`
    );
  }
  if (auditPlan.coverageManifest) {
    const cm = auditPlan.coverageManifest;
    lines.push(
      `  Coverage Shards: ${cm.shards.length} shard(s) across ${cm.totalFiles} file(s) (${cm.totalBytes} bytes, trustBoundaries=${cm.trustBoundaryFiles.length}, maxShardKb=${cm.maxShardKb})`
    );
  }
  for (const w of auditPlan.waves) {
    lines.push(`  Wave ${w.wave} (${w.flashmob}, ${w.sliceCount} read-only slices -> ${w.boardPath}): ${w.personas.join(', ')}`);
  }
  const planFlag = auditPlan.planPath ? ` --plan ${auditPlan.planPath}` : '';
  const checkpointFlag = auditPlan.checkpointPath ? ` --checkpoint ${auditPlan.checkpointPath}` : '';
  const targetList = Array.isArray(auditPlan.target) ? auditPlan.target.filter((t) => t && t !== '.') : [];
  const targetFlag = targetList.length > 0 ? ` --target ${targetList.join(',')}` : '';
  const verifyFlag = !auditPlan.planPath && !auditPlan.checkpointPath ? ' --require-verification' : '';
  lines.push(
    `  Aggregate & Visualize: crew-flashmob report --boards ${auditPlan.boardPaths.join(',')}${planFlag}${checkpointFlag}${targetFlag}${verifyFlag} --out audit-report.md --html audit-report.html --assets-dir audit-charts`
  );
  return lines.join('\n');
}

function formatAggregateReportHuman(report, outputs = null) {
  const c = report.severityCounts || { critical: 0, high: 0, medium: 0, low: 0, total: 0, corroborated: 0 };
  const scoreText =
    report.headlineScoreSuppressed === true || report.readinessScore === null
      ? `UNSCORED (${report.overallPosture || 'suppressed'})`
      : `${report.readinessScore}/100 (Grade ${report.riskGrade} · ${report.overallPosture})`;
  const ea = report.executionAccounting;
  const execLine = ea
    ? `  Execution: plannedRoles=${ea.plannedRoles} | launchedWorkers=${ea.launchedWorkers} | completedWorkers=${ea.completedWorkers} | independentVerdicts=${ea.independentVerdicts}${ea.soloNotes > 0 ? ` | soloNotes=${ea.soloNotes}` : ''}${ea.failedLaunches > 0 ? ` | failedLaunches=${ea.failedLaunches}` : ''}`
    : null;
  const lines = [
    `${report.title}`,
    `  Readiness: ${scoreText} | Findings: ${c.total} (crit=${c.critical}, high=${c.high}, med=${c.medium}, low=${c.low}, corroborated=${c.corroborated}) | Agents: ${report.agentCount}`,
    ...(execLine ? [execLine] : []),
  ];
  const reportTurnCapAlerts = Array.isArray(report.turnCapAlerts)
    ? report.turnCapAlerts
    : report.coverage && Array.isArray(report.coverage.turnCapAlerts)
      ? report.coverage.turnCapAlerts
      : [];
  if (reportTurnCapAlerts.length > 0) {
    lines.push(`  ⚠ ALERT [TURN CAP HIT] (${reportTurnCapAlerts.length}):`);
    for (const alert of reportTurnCapAlerts) {
      lines.push(`    - ${alert.message || `@${alert.handle} hit turn cap`}`);
    }
  }
  if (report.coverage && report.coverage.available === true) {
    const cov = report.coverage;
    const covStatus = cov.isProvisional ? 'PROVISIONAL (LOW COVERAGE)' : 'VERIFIED COVERAGE';
    const unreadTb = Array.isArray(cov.unreadTrustBoundaryFiles) ? cov.unreadTrustBoundaryFiles : [];
    const grepOnly = Array.isArray(cov.grepOnlyFiles) ? cov.grepOnlyFiles : [];
    const skipped = Array.isArray(cov.skippedFiles) ? cov.skippedFiles : [];
    const tbPart = cov.trustBoundaryTotal > 0
      ? ` | trustBoundaries=${cov.trustBoundaryRead}/${cov.trustBoundaryTotal}`
      : '';
    lines.push(
      `  Audit Coverage & Confidence: ${covStatus} | bytes=${cov.byteCoveragePct}% (${cov.fullReadBytes}/${cov.totalBytes} B) | files=${cov.fileCoveragePct}% (${cov.fullReadFiles || 0}/${cov.totalFiles} full, grep=${grepOnly.length}, skipped=${skipped.length})${tbPart}`
    );
    if (cov.isProvisional && Array.isArray(cov.provisionalReasons)) {
      for (const reason of cov.provisionalReasons) {
        lines.push(`    ! ${reason}`);
      }
    }
    if (unreadTb.length > 0) {
      lines.push(`    Unread Trust-Boundary Files (${unreadTb.length}): ${unreadTb.join(', ')}`);
    }
    if (grepOnly.length > 0) {
      lines.push(`    Grep-Only Files (${grepOnly.length}): ${grepOnly.join(', ')}`);
    }
    if (skipped.length > 0) {
      lines.push(`    Skipped / NOT CHECKED Files (${skipped.length}): ${skipped.join(', ')}`);
    }
    if (Array.isArray(cov.byAgent) && cov.byAgent.length > 0) {
      lines.push('    Per-Agent Coverage:');
      for (const a of cov.byAgent) {
        lines.push(
          `      - ${a.displayName || a.handle} (@${a.handle}): ${a.byteCoveragePct}% bytes (${a.fullReadBytes} B), ${a.fullReadFiles || 0} full file(s), grep=${a.grepCount || 0}, skipped=${a.skippedCount || 0}`
        );
      }
    }
  }
  if (report.baselineDelta && report.baselineDelta.available === true) {
    const bd = report.baselineDelta;
    const persisting = Array.isArray(bd.persisting) ? bd.persisting : [];
    const fixed = Array.isArray(bd.fixed) ? bd.fixed : [];
    const newFindings = Array.isArray(bd.newFindings) ? bd.newFindings : [];
    const notRechecked = Array.isArray(bd.notRechecked) ? bd.notRechecked : [];
    const dc = bd.counts || {
      persisting: persisting.length,
      fixed: fixed.length,
      newFindings: newFindings.length,
      notRechecked: notRechecked.length,
      coverageGapNotRechecked: notRechecked.filter((i) => !i.fileWasCoveredInRun2).length,
    };
    lines.push(
      `  Baseline Regression Delta: persisting=${dc.persisting}, fixed=${dc.fixed}, new=${dc.newFindings}, notRechecked=${dc.notRechecked} (coverageGap=${dc.coverageGapNotRechecked || 0}) [baseline=${bd.baselineCount ?? 0}, current=${bd.currentCount ?? 0}, checks=${bd.baselineCheckCount ?? 0}]`
    );
    if (persisting.length > 0) {
      lines.push(`    Persisting (${persisting.length}):`);
      for (const p of persisting.slice(0, 12)) {
        const curRef = p.currentFindingId ? `, run2=${p.currentFindingId}` : '';
        lines.push(
          `      - ${p.baselineId} [${p.severity}] ${p.title} (${p.location || 'repository'}, matchedBy=${p.matchedBy || 'run2_match'}${curRef})`
        );
      }
      if (persisting.length > 12) lines.push(`      ... (+${persisting.length - 12} more)`);
    }
    if (fixed.length > 0) {
      lines.push(`    Fixed (${fixed.length}):`);
      for (const f of fixed.slice(0, 12)) {
        lines.push(`      - ${f.baselineId} [${f.severity}] ${f.title} (${f.verifiedLocation || f.location || 'repository'}) — ${f.evidence || 'verified'}`);
      }
      if (fixed.length > 12) lines.push(`      ... (+${fixed.length - 12} more)`);
    }
    if (newFindings.length > 0) {
      lines.push(`    New Findings (${newFindings.length}):`);
      for (const nf of newFindings.slice(0, 12)) {
        lines.push(`      - ${nf.id || 'NEW'} [${nf.severity}] ${nf.title} (${nf.location || 'repository'})`);
      }
      if (newFindings.length > 12) lines.push(`      ... (+${newFindings.length - 12} more)`);
    }
    if (notRechecked.length > 0) {
      lines.push(`    Not Rechecked (${notRechecked.length}):`);
      for (const nr of notRechecked.slice(0, 12)) {
        const covTag = nr.fileWasCoveredInRun2 ? 'fileWasCoveredInRun2=true' : 'fileWasCoveredInRun2=false (COVERAGE GAP)';
        lines.push(
          `      - ${nr.baselineId} [${nr.severity}] ${nr.title} (${nr.location || 'repository'}, ${covTag}, status=${nr.checkStatus || 'missing'})`
        );
      }
      if (notRechecked.length > 12) lines.push(`      ... (+${notRechecked.length - 12} more)`);
    }
  }
  const humanSuppressed = report.headlineScoreSuppressed === true || report.readinessScore === null;
  lines.push('  Buckets:');
  for (const b of report.buckets || []) {
    const src = b.sources && b.sources.length > 0 ? ` [${b.sources.join(', ')}]` : '';
    const bScore =
      humanSuppressed || b.readinessScore === null || b.readinessScore === undefined || !Number.isFinite(Number(b.readinessScore))
        ? 'UNSCORED'
        : `${b.readinessScore}/100`;
    const bPosture = humanSuppressed ? 'UNSCORED' : b.posture;
    lines.push(`    - ${b.label}: ${b.counts.total} finding(s), readiness=${bScore} (${bPosture})${src}`);
  }
  lines.push('  Organizational Risks:');
  for (const r of report.orgRisks || []) {
    if (r.counts.total === 0) continue;
    const rPosture = humanSuppressed ? 'UNSCORED' : r.posture;
    lines.push(`    - ${r.label}: ${rPosture} (${r.counts.total} linked, exposure=${r.exposureWeight})`);
  }
  if (report.riskSurface && report.riskSurface.remediationRoi) {
    const rs = report.riskSurface;
    const roi = rs.remediationRoi;
    const gSrc = rs.graph ? rs.graph.source : 'none';
    const gMeta = rs.graph && rs.graph.matchedFindings > 0 ? ` (${rs.graph.matchedFindings} matched, maxFanIn=${rs.graph.maxFanIn})` : '';
    lines.push(`  Risk Surface: V=${Number(rs.totalVolume || 0).toFixed(2)}, peakZ=${Number(rs.maxZ || 0).toFixed(2)}, graph=${gSrc}${gMeta}`);
    const roiSuffix =
      report.headlineScoreSuppressed === true || report.readinessScore === null
        ? '(headline score suppressed)'
        : `(Grade ${report.riskGrade} -> ${roi.projectedRiskGrade}, ${report.readinessScore} -> ${roi.projectedReadinessScore}/100)`;
    lines.push(`  Remediation ROI: fixing top ${roi.topK} (${(roi.topFixes || []).map((f) => f.id).join(', ') || 'none'}) collapses ${Number(roi.deltaPercent || 0).toFixed(1)}% of risk surface ${roiSuffix}`);
  }
  if (report.verifiableWins) {
    const vw = report.verifiableWins;
    lines.push(`  Verifiable VVUs: ${Number(vw.totalVerifiedVvu || 0).toFixed(2)} VV (${vw.verifiedCount} verified win(s), ${vw.unverifiedCount} unverified quarantined at 0 VV)`);
  }
  if (outputs) {
    if (outputs.markdownPath) lines.push(`  Markdown Report: ${outputs.markdownPath}`);
    if (outputs.htmlPath) lines.push(`  Executive HTML Briefing: ${outputs.htmlPath}`);
    if (outputs.remediationPath) lines.push(`  Agent Remediation Playbook: ${outputs.remediationPath}`);
    if (outputs.winsPath) lines.push(`  Verifiable Wins Ledger (${outputs.winsFormat || 'jsonl'}): ${outputs.winsPath}`);
    if (outputs.svgFiles && outputs.svgFiles.length > 0) {
      lines.push(`  SVG Visualizations (${outputs.svgFiles.length}): ${outputs.svgFiles.join(', ')}`);
    }
  }
  return lines.join('\n');
}

const MAX_STDIN_BYTES = 256 * 1024;
const MAX_BOARD_BYTES = 512 * 1024;
const MAX_PLAN_BYTES = 512 * 1024;
const MAX_DESCRIPTOR_BYTES = 32 * 1024;
const STDIN_CHUNK_BYTES = 16 * 1024;
const STDIN_EAGAIN_WAIT_MS = 10;
const STDIN_MAX_EAGAIN_RETRIES = 500;
const STDIN_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

let waveTelemetryMod = null;
function loadWaveTelemetry() {
  if (!waveTelemetryMod) {
    waveTelemetryMod = require('../lib/wave-telemetry');
  }
  return waveTelemetryMod;
}

let boardAuditMod = null;
function loadBoardAudit() {
  if (!boardAuditMod) {
    boardAuditMod = require('../lib/board-audit');
  }
  return boardAuditMod;
}

let waveDriverMod = null;
function loadWaveDriver() {
  if (!waveDriverMod) {
    waveDriverMod = require('../lib/wave-driver');
  }
  return waveDriverMod;
}

let boardFeedMod = null;
function loadBoardFeed() {
  if (!boardFeedMod) {
    boardFeedMod = require('../lib/board-feed');
  }
  return boardFeedMod;
}

let boardRedactionMod = null;
function loadBoardRedaction() {
  if (!boardRedactionMod) {
    boardRedactionMod = require('../lib/board-redaction');
  }
  return boardRedactionMod;
}

let contextPackMod = null;
function loadContextPack() {
  if (!contextPackMod) {
    contextPackMod = require('../lib/context-pack');
  }
  return contextPackMod;
}

let preReviewGateMod = null;
function loadPreReviewGate() {
  if (!preReviewGateMod) {
    preReviewGateMod = require('../lib/pre-review-gate');
  }
  return preReviewGateMod;
}

let policyRouterMod = null;
function loadPolicyRouter() {
  if (!policyRouterMod) {
    policyRouterMod = require('../lib/policy-router');
  }
  return policyRouterMod;
}

let autofixHookMod = null;
function loadAutofixHook() {
  if (!autofixHookMod) {
    autofixHookMod = require('../lib/autofix-hook');
  }
  return autofixHookMod;
}

let crewInfraMod = null;
function loadCrewInfra() {
  if (!crewInfraMod) {
    crewInfraMod = require('../lib/crew-infra');
  }
  return crewInfraMod;
}

function resolveCommandCwd(cwdFlag, ioCwd, cmdEnv = process.env) {
  const hasExplicitCwd = Boolean(cwdFlag || ioCwd);
  const rawCwd = cwdFlag || ioCwd || process.cwd();
  if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.includes('\0')) {
    throw new Error('Invalid --cwd path');
  }
  const trimmedCwd = rawCwd.trim();
  assertNoAncestorSymlinks(trimmedCwd, 'working directory');
  assertNotSymlinkIfExists(trimmedCwd, 'working directory');
  if (!hasExplicitCwd && cmdEnv && typeof cmdEnv.PWD === 'string' && cmdEnv.PWD.trim() && !cmdEnv.PWD.includes('\0')) {
    const logicalPwd = cmdEnv.PWD.trim();
    let matchesCurrent = false;
    try {
      matchesCurrent = fs.realpathSync(logicalPwd) === fs.realpathSync(trimmedCwd);
    } catch {
      matchesCurrent = false;
    }
    if (matchesCurrent) {
      assertNoAncestorSymlinks(logicalPwd, 'working directory');
      assertNotSymlinkIfExists(logicalPwd, 'working directory');
    }
  }
  return {
    hasExplicitCwd,
    rawCwd: trimmedCwd,
    resolvedCwd: path.resolve(trimmedCwd),
  };
}

function loadExecutiveSummaryOption(summaryText, summaryFile, resolvedCwd) {
  if (typeof summaryFile === 'string' && summaryFile.trim()) {
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(summaryFile) || summaryFile.includes('\0')) {
      throw new Error(`Refusing unsafe --summary-file path: ${summaryFile}`);
    }
    const absPath = path.isAbsolute(summaryFile) ? path.resolve(summaryFile) : path.resolve(resolvedCwd, summaryFile);
    assertNoAncestorSymlinks(absPath, 'executive summary file');
    assertNotSymlinkIfExists(absPath, 'executive summary file');
    const raw = readRegularFileBounded(absPath, 64 * 1024, 'executive summary file').trim();
    if (!raw) return summaryText || null;
    if (absPath.toLowerCase().endsWith('.json') || raw.startsWith('{')) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return summaryText && !parsed.narrative ? { ...parsed, narrative: summaryText } : parsed;
        }
      } catch {
        // Fall through to plain-text narrative if file is prose starting with '{'
      }
    }
    return raw;
  }
  return typeof summaryText === 'string' && summaryText.trim() ? summaryText.trim() : null;
}

function resolveOptionalCwdPath(rawPath, hasExplicitCwd, rawCwd) {
  if (rawPath === undefined) return undefined;
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new Error('Invalid file path');
  }
  const trimmed = rawPath.trim();
  if (!hasExplicitCwd || path.isAbsolute(trimmed)) return trimmed;
  return `${rawCwd}${path.sep}${trimmed}`;
}

function readStdinBounded(maxBytes = MAX_STDIN_BYTES, fd = 0, readSyncFn = fs.readSync) {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new Error(`Invalid maxBytes: ${maxBytes}`);
  }
  const chunkSize = Math.min(STDIN_CHUNK_BYTES, Math.max(1, maxBytes + 1));
  const buf = Buffer.allocUnsafe(chunkSize);
  const chunks = [];
  let total = 0;
  let eagainRetries = 0;

  while (true) {
    const toRead = Math.min(chunkSize, maxBytes - total + 1);
    let n = 0;
    try {
      n = readSyncFn(fd, buf, 0, toRead, null);
    } catch (err) {
      if (err && err.code === 'EINTR') {
        continue;
      }
      if (err && (err.code === 'EAGAIN' || err.code === 'EWOULDBLOCK')) {
        eagainRetries += 1;
        if (eagainRetries > STDIN_MAX_EAGAIN_RETRIES) {
          throw new Error('Timed out waiting for stdin (EAGAIN)');
        }
        Atomics.wait(STDIN_WAIT_ARRAY, 0, 0, STDIN_EAGAIN_WAIT_MS);
        continue;
      }
      throw err;
    }
    if (n === 0) break;
    eagainRetries = 0;
    total += n;
    if (total > maxBytes) {
      throw new Error(`Input exceeds ${maxBytes} byte limit`);
    }
    chunks.push(Buffer.from(buf.subarray(0, n)));
  }

  return Buffer.concat(chunks, total).toString('utf8');
}

function readRegisteredPersonas(env = process.env) {
  const regDir = path.join(resolveCrewConfigDir(env), 'registry', 'personas');
  const registered = new Map();
  try {
    assertNoAncestorSymlinks(regDir, 'persona registry');
    const dirSt = assertNotSymlinkIfExists(regDir, 'persona registry');
    if (!dirSt || !dirSt.isDirectory()) return registered;
    for (const name of fs.readdirSync(regDir).sort()) {
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      const fullPath = path.join(regDir, name);
      try {
        const st = assertNotSymlinkIfExists(fullPath, 'persona descriptor');
        if (!st || !st.isFile() || st.size <= 0 || st.size > MAX_DESCRIPTOR_BYTES) continue;
        const parsed = JSON.parse(
          readRegularFileBounded(fullPath, MAX_DESCRIPTOR_BYTES, 'persona descriptor', regDir)
        );
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
        const id = typeof parsed.id === 'string' ? parsed.id.trim().toLowerCase() : '';
        if (!slugOk(id)) continue;
        const displayName = typeof parsed.handle === 'string' && parsed.handle.trim() ? parsed.handle.trim() : id;
        registered.set(id, displayName);
      } catch {
        continue;
      }
    }
  } catch {
    return registered;
  }
  return registered;
}

function detectInstalledPersonas(env = process.env) {
  const safeEnv = env || process.env;
  const envTrim = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
  const home = getHomeDir(safeEnv);
  const claudeRoot = envTrim(safeEnv.CLAUDE_CONFIG_DIR) || path.join(home, '.claude');
  const codexRoot = envTrim(safeEnv.CODEX_HOME) || path.join(home, '.codex');
  const agyPlugins = path.join(home, '.gemini', 'config', 'plugins');
  const geminiExt = path.join(home, '.gemini', 'extensions');
  const grokPlugins = path.join(home, '.grok', 'installed-plugins');
  const cursorPlugins = path.join(home, '.cursor', 'plugins');
  const copilotRoot = envTrim(safeEnv.COPILOT_HOME) || path.join(home, '.copilot');

  let grokEntries = [];
  try {
    const grokSt = assertNotSymlinkIfExists(grokPlugins, 'grok plugins');
    if (grokSt && grokSt.isDirectory()) {
      grokEntries = fs.readdirSync(grokPlugins);
    }
  } catch {
    grokEntries = [];
  }

  const registered = readRegisteredPersonas(safeEnv);
  const catalog = new Map(Object.entries(OFFICIAL_HANDLES));
  for (const [id, displayName] of registered.entries()) {
    if (!catalog.has(id)) catalog.set(id, displayName);
  }

  const personas = [];
  for (const [id, displayName] of catalog.entries()) {
    const harnesses = [];
    if (fs.existsSync(path.join(claudeRoot, 'plugins', 'cache', id)) || fs.existsSync(path.join(claudeRoot, 'plugins', 'marketplaces', id))) {
      harnesses.push('claude');
    }
    if (fs.existsSync(path.join(codexRoot, 'plugins', 'cache', id))) {
      harnesses.push('codex');
    }
    if (fs.existsSync(path.join(agyPlugins, id))) {
      harnesses.push('antigravity');
    }
    if (grokEntries.some((e) => e === id || e === `${id}-local` || e.startsWith(`${id}-`))) {
      harnesses.push('grok');
    }
    if (fs.existsSync(path.join(cursorPlugins, id))) {
      harnesses.push('cursor');
    }
    if (fs.existsSync(path.join(geminiExt, id))) {
      harnesses.push('gemini');
    }
    if (fs.existsSync(path.join(copilotRoot, 'plugins', id)) || fs.existsSync(path.join(copilotRoot, 'skills', id))) {
      harnesses.push('copilot');
    }
    if (registered.has(id)) {
      harnesses.push('crew-registry');
    }
    if (harnesses.length > 0) {
      personas.push({ id, displayName, harnesses });
    }
  }
  return personas;
}

function discoverActiveBoards(cwd = process.cwd()) {
  const resolvedCwd = path.resolve(cwd);
  const root = path.join(resolvedCwd, '.crew', 'flashmob');
  const boards = [];
  try {
    assertNoAncestorSymlinks(root, 'flashmob root', resolvedCwd);
    const rootStat = assertNotSymlinkIfExists(root, 'flashmob root');
    if (!rootStat || !rootStat.isDirectory()) return boards;
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isDirectory() || !slugOk(entry.name)) continue;
      const boardFile = path.join(root, entry.name, 'board.md');
      try {
        const st = assertNotSymlinkIfExists(boardFile, 'board file');
        if (!st) continue;
        const parsed = parseBoard(
          readRegularFileBounded(boardFile, MAX_BOARD_BYTES, 'board file', root)
        );
        boards.push({
          flashmob: parsed.flashmob,
          path: path.relative(resolvedCwd, boardFile),
          postCount: parsed.posts.length,
          lastPost: parsed.posts.length > 0 ? parsed.posts[parsed.posts.length - 1].number : 0,
        });
      } catch (err) {
        boards.push({
          flashmob: entry.name,
          path: path.relative(resolvedCwd, boardFile),
          error: err.message,
        });
      }
    }
  } catch {}
  return boards;
}

function formatSemanticReportHuman(report) {
  const warnings = Array.isArray(report.warnings) ? report.warnings : [];
  const noticeLine =
    report.scanNotice && report.scanNotice.partial && report.scanNotice.message
      ? `  NOTICE: ${report.scanNotice.message}`
      : null;
  if (report.warningCount === 0 && warnings.length === 0) {
    const base = `Semantic Warnings: none (source=${report.source}, slices=${report.writerSlicesChecked})`;
    return noticeLine ? `${base}\n${noticeLine}` : base;
  }
  const headerParts = [
    `source=${report.source}`,
    `slices=${report.writerSlicesChecked}`,
    `count=${report.warningCount}`,
  ];
  if (report.truncated) {
    headerParts.push(`shown=${warnings.length}`);
    headerParts.push(`omitted=${report.omittedCount}`);
  }
  const lines = [`Semantic Warnings: (${headerParts.join(', ')})`];
  if (noticeLine) {
    lines.push(noticeLine);
  }
  for (const w of warnings) {
    const arrow = w.kind === 'direct-edge' ? '->' : '<->';
    const left = w.leftPath ? `@${w.leftSlice} (${w.leftPath})` : `@${w.leftSlice}`;
    const right = w.rightPath ? `@${w.rightSlice} (${w.rightPath})` : `@${w.rightSlice}`;
    const meta = [];
    if (w.relation) meta.push(`rel=${w.relation}`);
    if (Array.isArray(w.symbols) && w.symbols.length > 0) meta.push(`symbols=[${w.symbols.join(', ')}]`);
    if (w.community !== null && w.community !== undefined) meta.push(`community=${w.community}`);
    const suffix = meta.length > 0 ? ` ${meta.join(' ')}` : '';
    lines.push(`  - [${w.severity}] ${w.kind}: ${left} ${arrow} ${right}${suffix}`);
  }
  if (report.truncated && report.omittedCount > 0) {
    lines.push(`  ... (+${report.omittedCount} omitted; pass --out <path> for full report)`);
  }
  return lines.join('\n');
}

function formatSliceAuditHuman(verdict) {
  const status = verdict.ok ? 'PASS' : 'FAIL';
  const mode = verdict.writesAllowed ? 'write' : 'read-only';
  const headerParts = [
    `handle=${verdict.handle}`,
    `mode=${mode}`,
    `checked=${verdict.checkedCount}`,
    `violations=${verdict.violationCount}`,
  ];
  if (verdict.truncated) {
    headerParts.push(`shown=${Array.isArray(verdict.violations) ? verdict.violations.length : 0}`);
    headerParts.push(`omitted=${verdict.omittedCount}`);
  }
  const lines = [`Slice Audit ${status}: (${headerParts.join(', ')})`];
  const violations = Array.isArray(verdict.violations) ? verdict.violations : [];
  for (const v of violations) {
    const owner = v.ownerHandle ? ` owner=@${v.ownerHandle}` : '';
    lines.push(`  - [${v.kind}] ${v.path}${owner}: ${v.reason}`);
  }
  if (verdict.truncated && verdict.omittedCount > 0) {
    lines.push(`  ... (+${verdict.omittedCount} omitted to stay within 8 KiB cap)`);
  }
  return lines.join('\n');
}

function formatTelemetrySummaryHuman(report) {
  const g = report.global || {};
  const lines = [
    `Telemetry Summary (backend=${report.backend}, events=${g.eventCount ?? 0}, slices=${g.uniqueSliceCount ?? 0}, flashmobs=${g.flashmobCount ?? 0})`,
    `  Latency: median=${g.medianLatencyMs ?? 0}ms, p95=${g.p95LatencyMs ?? 0}ms | Retries: ${((g.retryRate ?? 0) * 100).toFixed(1)}% (${g.totalRetries ?? 0} total) | Rejections: ${((g.checkerRejectionRate ?? 0) * 100).toFixed(1)}% (pass=${g.acceptedCount ?? 0}, reject=${g.rejectedCount ?? 0}, error=${g.errorCount ?? 0}, skipped=${g.skippedCount ?? 0})`,
    `  Burn: totalTokens=${g.totalTokens ?? 0} (in=${g.totalInputTokens ?? 0}, out=${g.totalOutputTokens ?? 0}, cached=${g.totalCachedTokens ?? 0}), tokens/slice=${g.tokensPerSlice ?? 0}, cost=$${Number(g.totalEstimatedCostUsd ?? 0).toFixed(4)}${g.costPerAcceptedSliceUsd !== null && g.costPerAcceptedSliceUsd !== undefined ? `, cost/accepted=$${Number(g.costPerAcceptedSliceUsd).toFixed(4)}` : ''}`,
  ];
  const flashmobs = Array.isArray(report.flashmobs) ? report.flashmobs : [];
  if (flashmobs.length > 0) {
    lines.push(`Flashmobs (${flashmobs.length}):`);
    for (const f of flashmobs) {
      lines.push(
        `  - ${f.flashmobSlug}: waves=${f.waveCount} events=${f.eventCount} median=${f.medianLatencyMs}ms p95=${f.p95LatencyMs}ms retry=${(f.retryRate * 100).toFixed(1)}% reject=${(f.checkerRejectionRate * 100).toFixed(1)}% tokens/slice=${f.tokensPerSlice} cost=$${Number(f.totalEstimatedCostUsd ?? 0).toFixed(4)}`
      );
    }
  }
  if (report.truncated && report.omittedCount > 0) {
    lines.push(`  ... (+${report.omittedCount} omitted; use \`telemetry export --out <path>\` for full dataset)`);
  }
  return lines.join('\n');
}

function formatBoardAuditHuman(report) {
  const status = report.readyToLand ? 'READY TO LAND' : 'NOT READY';
  const gates = report.gates || {};
  const gateText = [
    `disjointOwnership=${gates.disjointOwnership ? 'PASS' : 'FAIL'}`,
    `verified1to4=${gates.verified1to4 ? 'PASS' : 'FAIL'}`,
    `idempotentBoard=${gates.idempotentBoard ? 'PASS' : 'FAIL'}`,
  ].join(', ');
  const lines = [
    `Board Audit ${status}: flashmob=${report.flashmob || '(unknown)'}, posts=${report.postCount ?? 0}`,
    `  Gates: ${gateText}`,
  ];
  if (report.boardError) {
    lines.push(`  Board Error [${report.boardError.code}]: ${report.boardError.message}`);
  }
  if (Array.isArray(report.turnCapAlerts) && report.turnCapAlerts.length > 0) {
    lines.push(`  ⚠ ALERT [TURN CAP HIT] (${report.turnCapAlerts.length}):`);
    for (const alert of report.turnCapAlerts) {
      lines.push(`    - ${alert.message || `@${alert.handle} hit turn limit`}`);
    }
    if (report.turnCapPolicy) {
      const p = report.turnCapPolicy;
      lines.push(
        `    Policy: default_quit=${p.default_quit} (timeout=${p.promptTimeoutSeconds}s, suggestedMaxTurns=${p.suggestedMaxTurns})`
      );
      if (p.promptCommand) lines.push(`    Prompt: ${p.promptCommand}`);
      if (p.resumeCommand) lines.push(`    Resume: ${p.resumeCommand}`);
    }
  }
  if (Array.isArray(report.missingWorkers) && report.missingWorkers.length > 0) {
    lines.push(`  Missing Workers (${report.missingWorkers.length}): ${report.missingWorkers.map((h) => `@${h}`).join(', ')}`);
  }
  if (Array.isArray(report.missingVerifiers) && report.missingVerifiers.length > 0) {
    lines.push(`  Missing Verifiers (${report.missingVerifiers.length}): ${report.missingVerifiers.map((h) => `@${h}`).join(', ')}`);
  }
  if (Array.isArray(report.unverifiedSlices) && report.unverifiedSlices.length > 0) {
    lines.push(`  Unverified Slices (${report.unverifiedSlices.length}): ${report.unverifiedSlices.map((h) => `@${h}`).join(', ')}`);
  }
  if (Array.isArray(report.unknownSenders) && report.unknownSenders.length > 0) {
    lines.push(`  Unknown Senders (${report.unknownSenders.length}):`);
    for (const s of report.unknownSenders) {
      lines.push(`    - post #${s.postNumber}: from=@${s.from} to=@${s.to}`);
    }
  }
  if (Array.isArray(report.reviewRoundsExceeded) && report.reviewRoundsExceeded.length > 0) {
    lines.push(`  Review Rounds Exceeded (${report.reviewRoundsExceeded.length}):`);
    for (const r of report.reviewRoundsExceeded) {
      lines.push(`    - @${r.slice} (verifier=@${r.verifier}): ${r.rounds} rounds > max ${r.maxReviewRounds}`);
    }
  }
  if (report.recommendedGitTrailer) {
    lines.push(`  Git Trailer: ${report.recommendedGitTrailer}`);
  }
  if (report.truncated && report.omittedCount > 0) {
    lines.push(`  ... (+${report.omittedCount} diagnostic entries omitted to stay within 8 KiB cap)`);
  }
  return lines.join('\n');
}

function formatWaveNextHuman(report) {
  const gates = report.gates || {};
  const gateText = [
    `disjointOwnership=${gates.disjointOwnership ? 'PASS' : 'FAIL'}`,
    `verified1to4=${gates.verified1to4 ? 'PASS' : 'FAIL'}`,
    `idempotentBoard=${gates.idempotentBoard ? 'PASS' : 'FAIL'}`,
  ].join(', ');
  const lines = [
    `Wave State [${report.state}]: flashmob=${report.flashmob || '(unknown)'}, posts=${report.postCount ?? 0}, readyToLand=${Boolean(report.readyToLand)}`,
    `  Gates: ${gateText}`,
  ];
  if (report.boardError) {
    lines.push(`  Board Error [${report.boardError.code}]: ${report.boardError.message}`);
  }
  if (Array.isArray(report.turnCapAlerts) && report.turnCapAlerts.length > 0) {
    lines.push(`  ⚠ ALERT [TURN CAP HIT] (${report.turnCapAlerts.length}):`);
    for (const alert of report.turnCapAlerts) {
      lines.push(`    - ${alert.message || `@${alert.handle} hit turn limit`}`);
    }
    if (report.turnCapPolicy) {
      const p = report.turnCapPolicy;
      lines.push(
        `    Policy: default_quit=${p.default_quit} (timeout=${p.promptTimeoutSeconds}s, suggestedMaxTurns=${p.suggestedMaxTurns})`
      );
      if (p.promptCommand) lines.push(`    Prompt: ${p.promptCommand}`);
      if (p.resumeCommand) lines.push(`    Resume: ${p.resumeCommand}`);
    }
  }
  if (Array.isArray(report.missingWorkers) && report.missingWorkers.length > 0) {
    lines.push(`  Missing Workers (${report.missingWorkers.length}): ${report.missingWorkers.map((h) => `@${h}`).join(', ')}`);
  }
  if (Array.isArray(report.readyForVerification) && report.readyForVerification.length > 0) {
    lines.push(
      `  Ready For Verification (${report.readyForVerification.length}): ${report.readyForVerification.map((h) => `@${h}`).join(', ')}`
    );
  }
  if (Array.isArray(report.missingVerifiers) && report.missingVerifiers.length > 0) {
    lines.push(
      `  Missing Verifiers (${report.missingVerifiers.length}): ${report.missingVerifiers.map((h) => `@${h}`).join(', ')}`
    );
  }
  if (Array.isArray(report.openPushbacks) && report.openPushbacks.length > 0) {
    lines.push(`  Open Pushbacks (${report.openPushbacks.length}):`);
    for (const p of report.openPushbacks) {
      lines.push(`    - @${p.slice} <- @${p.verifier} (post #${p.postNumber}, round ${p.round})`);
    }
  }
  if (Array.isArray(report.reviewRoundsExceeded) && report.reviewRoundsExceeded.length > 0) {
    lines.push(`  Review Rounds Exceeded (${report.reviewRoundsExceeded.length}):`);
    for (const r of report.reviewRoundsExceeded) {
      lines.push(`    - @${r.slice} (verifier=@${r.verifier}): ${r.rounds} rounds > max ${r.maxReviewRounds}`);
    }
  }
  if (report.recommendedAction && typeof report.recommendedAction === 'object') {
    lines.push(`  Next Action [${report.recommendedAction.kind}]: ${report.recommendedAction.summary}`);
    if (report.recommendedAction.command) {
      lines.push(`  Command: ${report.recommendedAction.command}`);
    }
  }
  if (report.recommendedGitTrailer && report.readyToLand) {
    lines.push(`  Git Trailer: ${report.recommendedGitTrailer}`);
  }
  if (report.truncated && report.omittedCount > 0) {
    lines.push(`  ... (+${report.omittedCount} entries omitted to stay within 2 KiB cap)`);
  }
  return lines.join('\n');
}

function formatTelemetryRecommendHuman(report) {
  const sizing = report.sliceSizing || {};
  const pairing = report.reviewerPairing || {};
  const same = pairing.sameFamily || {};
  const cross = pairing.crossFamily || {};
  const lines = [
    `Telemetry Recommendations (backend=${report.backend}, sampleSize=${report.sampleSize ?? 0}, optimalBand=${sizing.optimalBand || 'none'}, maxFiles=${sizing.recommendedMaxFilesPerSlice ?? 'n/a'})`,
    `  Reviewer Pairing: preferCrossFamily=${Boolean(pairing.preferCrossFamily)}, blindSpotDetected=${Boolean(pairing.correlatedBlindSpotDetected)}, sameFamilyReject=${((same.checkerRejectionRate ?? 0) * 100).toFixed(1)}% (n=${same.eventCount ?? 0}), crossFamilyReject=${((cross.checkerRejectionRate ?? 0) * 100).toFixed(1)}% (n=${cross.eventCount ?? 0})`,
  ];
  const recommendedPairings = Array.isArray(pairing.recommendedPairings) ? pairing.recommendedPairings : [];
  for (const p of recommendedPairings) {
    lines.push(`  - pairing ${p.workerModelFamily} -> ${p.recommendedCheckerFamily} (${p.applyTo}): ${p.rationale}`);
  }
  const flagged = Array.isArray(sizing.flaggedSlices) ? sizing.flaggedSlices : [];
  for (const s of flagged) {
    lines.push(
      `  - flagged ${s.flashmobSlug}/${s.sliceId} (${s.personaId}, files=${s.filesOwnedCount}): retry=${(s.retryRate * 100).toFixed(1)}% reject=${(s.checkerRejectionRate * 100).toFixed(1)}% -> ${s.recommendation}`
    );
  }
  const recs = Array.isArray(report.recommendations) ? report.recommendations : [];
  for (const r of recs) {
    lines.push(`  - [${r.severity}] ${r.kind}: ${r.reason}`);
  }
  if (report.truncated && report.omittedCount > 0) {
    lines.push(`  ... (+${report.omittedCount} omitted; use \`telemetry export --out <path>\` for full dataset)`);
  }
  return lines.join('\n');
}

function resolveSkillPathsForRequest(req, env, planOpts = undefined) {
  if (
    !req ||
    typeof req !== 'object' ||
    Array.isArray(req) ||
    typeof req.host !== 'string' ||
    !VALID_HOSTS.has(req.host)
  ) {
    return {};
  }
  const skills = collectFlashmobRequestSkills(req, planOpts);
  if (skills.length === 0) return {};
  const { resolvePersonaSkillPaths } = loadCrewInfra();
  return resolvePersonaSkillPaths(env, req.host, skills);
}

function resolvePluginDirsForRequest(req, env, planOpts = undefined) {
  if (
    !req ||
    typeof req !== 'object' ||
    Array.isArray(req) ||
    typeof req.host !== 'string' ||
    !VALID_HOSTS.has(req.host)
  ) {
    return {};
  }
  const personas = collectFlashmobRequestPersonas(req, planOpts);
  if (personas.length === 0) return {};
  const { resolvePersonaPluginDirs } = loadCrewInfra();
  return resolvePersonaPluginDirs(env, req.host, personas);
}

function resolvePlanInput(parsed, env, sourceLabel = 'stdin') {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid input on ${sourceLabel}: expected a validated flashmob plan or FlashmobRequest object`);
  }
  const hasMembers = parsed.members !== undefined;
  const hasSlices = parsed.slices !== undefined;
  if (hasMembers && hasSlices) {
    throw new Error(`Invalid input on ${sourceLabel}: provide either a validated plan (members) or a FlashmobRequest (slices), not both`);
  }
  if (hasSlices) {
    let req = parsed;
    if (req.host === undefined || req.host === null || req.host === '' || req.host === 'auto') {
      const detected = detectRuntimeHarness(env, null);
      req = { ...req, host: detected.host || 'crew' };
    }
    const skillPaths = resolveSkillPathsForRequest(req, env);
    const pluginDirs = resolvePluginDirsForRequest(req, env);
    const codexPolicyOpts = resolveCodexPlanPolicyOptions(req.host, env, null);
    return planFlashmob(req, { skillPaths, pluginDirs, ...codexPolicyOpts });
  }
  if (hasMembers) {
    if (!Array.isArray(parsed.members) || parsed.members.length === 0) {
      throw new Error('Invalid flashmob plan: members must be a non-empty array');
    }
    if (parsed.members.length > 64) {
      throw new Error(`Invalid flashmob plan: member count ${parsed.members.length} exceeds maximum 64`);
    }
    if (parsed.name !== undefined && !slugOk(parsed.name)) {
      throw new Error('Invalid flashmob plan: name must be a lowercase slug');
    }
    const seenHandles = new Set();
    for (const member of parsed.members) {
      if (!member || typeof member !== 'object' || Array.isArray(member)) {
        throw new Error('Invalid flashmob plan: each member must be an object');
      }
      if (typeof member.handle !== 'string' || !slugOk(member.handle)) {
        throw new Error(`Invalid flashmob plan: member handle '${String(member.handle ?? '')}' is not a lowercase slug`);
      }
      if (seenHandles.has(member.handle)) {
        throw new Error(`Invalid flashmob plan: duplicate member handle '${member.handle}'`);
      }
      seenHandles.add(member.handle);
      if (member.writes !== undefined && typeof member.writes !== 'boolean') {
        throw new Error(`Invalid flashmob plan: member '${member.handle}' writes must be a boolean`);
      }
      if (member.owns !== undefined) {
        if (!Array.isArray(member.owns)) {
          throw new Error(`Invalid flashmob plan: member '${member.handle}' owns must be an array`);
        }
        if (member.owns.length > 256) {
          throw new Error(`Invalid flashmob plan: member '${member.handle}' owns count ${member.owns.length} exceeds maximum 256`);
        }
        for (const rawPath of member.owns) {
          if (!normalizePath(rawPath)) {
            throw new Error(`Invalid flashmob plan: member '${member.handle}' path '${String(rawPath)}' is not a relative repo path`);
          }
        }
      }
    }
    return parsed;
  }
  throw new Error(`Invalid input on ${sourceLabel}: expected a validated flashmob plan (members) or FlashmobRequest (slices)`);
}

function resolveBoardAuditPlanInput(parsed, env, sourceLabel = '--plan') {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return resolvePlanInput(parsed, env, sourceLabel);
  }
  if (parsed.waves !== undefined && parsed.members === undefined && parsed.slices === undefined) {
    if (!Array.isArray(parsed.waves) || parsed.waves.length === 0) {
      throw new Error(`Invalid audit plan on ${sourceLabel}: waves must be a non-empty array`);
    }
    if (parsed.waves.length > 16) {
      throw new Error(`Invalid audit plan on ${sourceLabel}: wave count ${parsed.waves.length} exceeds maximum 16`);
    }
    if (parsed.name !== undefined && parsed.name !== null && !slugOk(parsed.name)) {
      throw new Error(`Invalid audit plan on ${sourceLabel}: name must be a lowercase slug`);
    }
    const resolvedWaves = parsed.waves.map((wave, idx) => {
      if (!wave || typeof wave !== 'object' || Array.isArray(wave)) {
        throw new Error(`Invalid audit plan on ${sourceLabel}: wave[${idx}] must be an object`);
      }
      if (wave.flashmob !== undefined && wave.flashmob !== null && !slugOk(wave.flashmob)) {
        throw new Error(`Invalid audit plan on ${sourceLabel}: wave[${idx}] flashmob must be a lowercase slug`);
      }
      return {
        ...wave,
        plan: resolvePlanInput(wave.plan, env, `${sourceLabel}.waves[${idx}].plan`),
      };
    });
    return {
      ...parsed,
      waves: resolvedWaves,
    };
  }
  return resolvePlanInput(parsed, env, sourceLabel);
}

function formatPlanHuman(plan) {
  const lines = [
    `Flashmob Plan: ${plan.name} (host=${plan.host}, separateWorkingCopies=${plan.separateWorkingCopies})`,
    `Host rule: ${plan.hostRule}`,
  ];
  if (plan.gitTrailer) {
    lines.push(`Git trailer: ${plan.gitTrailer}`);
  }
  if (plan.ztcp && typeof plan.ztcp === 'object') {
    lines.push(
      `ZTCP: mode=${plan.ztcp.mode} (pack=${Boolean(plan.ztcp.packEnabled)}, gate=${Boolean(plan.ztcp.gateEnabled)}${plan.ztcp.preVerifierGateCommand ? `, preVerifierGate="${plan.ztcp.preVerifierGateCommand}"` : ''})`
    );
  }
  lines.push('Members:');
  for (const m of plan.members) {
    const mode = m.writes ? 'write' : 'read-only';
    const scope = m.owns.length > 0 ? ` owns=[${m.owns.join(', ')}]` : '';
    const checks = m.checks.length > 0 ? ` checks=[${m.checks.join(', ')}]` : '';
    const skillRef = m.skillPath ? ` skillPath=${m.skillPath}` : '';
    lines.push(`  - @${m.handle} [${m.kind}] persona=${m.personaId} skill=${m.skill}${skillRef} spawn=${m.spawn} (${mode})${scope}${checks}`);
  }
  if (plan.semanticWarnings) {
    lines.push(formatSemanticReportHuman(plan.semanticWarnings));
  }
  return lines.join('\n');
}

function formatDoctorHuman(report) {
  const status = report.ok ? 'PASS' : 'FAIL';
  const h = report.harness || {};
  const g = report.graph || {};
  const t = report.telemetry || {};
  const tools = report.tools || {};
  const datasets = report.datasets || {};
  const warnings = Array.isArray(report.warnings) ? report.warnings : [];

  const lines = [
    `CrewFlashMob Doctor ${status}: antigravity1x=${report.antigravity1xClean ? 'clean' : 'DRIFT'}, enclave=${report.enclaveMode ? 'on' : 'off'}`,
    `  Harness: ${h.host || 'undetected'} (source=${h.source || 'undetected'}${h.billingGuard ? `, guard=${h.billingGuard}` : ''})`,
  ];

  const toolSummary = Object.entries(tools)
    .map(([id, info]) => `${id}(${info.binary})=${info.available ? 'ok' : 'missing'}`)
    .join(', ');
  lines.push(`  Tools: ${toolSummary || 'none'}`);

  const graphMeta = g.present
    ? `${g.status} (${g.bytes} B, age=${g.ageSeconds}s)`
    : `${g.status}${g.reason ? ` (${g.reason})` : ''}`;
  lines.push(`  Graph (${g.path || '.crew/graph.json'}): ${graphMeta}`);

  const telemetryMeta = t.present
    ? `${t.status} (${t.bytes} B, backend=${t.backend})`
    : `${t.status} (backend=${t.backend}${t.reason ? `, ${t.reason}` : ''})`;
  lines.push(`  Telemetry (${t.path || '.local/wave-telemetry.sqlite'}): ${telemetryMeta}`);

  const datasetSummary = Object.entries(datasets)
    .map(([id, info]) => `${id}=${info.status}${info.version ? `@${info.version}` : ''}`)
    .join(', ');
  lines.push(`  Datasets: ${datasetSummary || 'none'}`);

  if (warnings.length > 0) {
    lines.push(`  Warnings (${warnings.length}):`);
    for (const w of warnings) {
      lines.push(`    - [${w.severity}] ${w.code} (${w.location}): ${w.message}`);
    }
  }
  if (report.truncated && report.omittedCount > 0) {
    lines.push(`  ... (+${report.omittedCount} warnings omitted to stay within 8 KiB cap)`);
  }
  return lines.join('\n');
}

function formatUsage() {
  return [
    'Usage: crew-flashmob <command> [options]',
    '',
    'Commands:',
    '  plan [--json|--format json|toon] [--host <id>] [--semantic-check] [--graph <p>] [--cwd <d>] [--out <p>]',
    '       [--timeout-ms <ms>] [--max-files <n>] [--max-total-bytes <n>] [--max-file-bytes <n>] [--max-depth <n>]',
    '                               Validate a JSON FlashmobRequest on stdin (optional semantic check)',
    '  mob plan [options]           Alias for `plan`',
    '  semantic-check [--cwd <d>] [--graph <p>] [--out <p>] [--timeout-ms <ms>] [--max-files <n>]',
    '                 [--max-total-bytes <n>] [--max-file-bytes <n>] [--max-depth <n>] [--json]',
    '                               Check cross-slice coupling for a plan or request on stdin (<= 8 KiB)',
    '  verify-diff --handle <m|all> [--base <ref>] [--cwd <d>] [--plan <p>] [--json]',
    '                               Audit git diff ownership & read-only verifier guarantee (<= 8 KiB)',
    '  harness [--json]             Detect active runtime harness and provider optimization policy',
    '  board validate --file <p>    Validate a closed-marker Crew flashmob board file',
    '  board post --file <p> --flashmob <slug> --number <n> --from <h> --to <h> [--body <text>]',
    '                               Atomically append an idempotent post (reads stdin if --body omitted)',
    '  board audit --file <p> [--plan <p>] [--max-rounds <n>] [--cwd <d>] [--json]',
    '                               Verify all 3 CrewFlashMob landing gates on a board (<= 8 KiB)',
    '  board feed --file <p> --for <h> [--plan <p>] [--since <n>] [--urgent-only] [--advance-cursor]',
    '             [--max-bytes <n>] [--graph <p>] [--cwd <d>] [--json] [--format json|toon]',
    '                               Graph-scored personalized For-You board feed & cursor store (<= 4 KiB; 0B when urgent-only empty)',
    '  claims <init|claim|confirm|dispute|list|summary> --file <claims.md> [--cwd <d>] [--json] [--format json|toon]',
    '                               Mediated claim/finding ledger & second-auditor confirmation engine (<= 8 KiB)',
    '  wave ingest-output --file <p> --plan <p> --from <h> [--to <h>] [--body <text>] [--cwd <d>] [--json]',
    '                               Lock-safe SHA-256 deduplicated worker/verifier output append (<= 1 KiB)',
    '  wave next --file <p> --plan <p> [--max-rounds <n>] [--cwd <d>] [--json]',
    '                               Deterministic sub-5ms wave state machine & next coordinator action (<= 2 KiB)',
    '  pack [--files <p1,p2>] [--plan <p> --slice <h>] [--graph <p>] [--pattern <expr>] [--include-sinks] [--jobs <n>] [--max-bytes <n>] [--out <p>] [--cwd <d>] [--json] [--format json|toon]',
    '                               Pre-baked 1-hop graph callers/callees, exported signatures, optional structural matches/sinks, and matching tests (<= 8 KiB stdout, <= 16 KiB --out)',
    '  context-pack [options]       Alias for `pack`',
    '  gate [--handle <h>] [--plan <p>] [--base <ref>] [--max-added-lines <n>] [--max-files <n>] [--test-cmd <cmd>] [--graph-pattern <expr>] [--graph-sinks] [--require-graph] [--jobs <n>] [--cwd <d>] [--json]',
    '                               Mechanical pre-review gate: ownership, LOC/file budget, O(N) sink scan, optional graph pattern/sinks, <=1KiB condensed test failure (<= 8 KiB)',
    '  route [--task-type bugfix|feature|refactor|audit|pr-review] [--files <p1,p2>] [--base <ref>] [--model <id>] [--prompt-weight <ultra-lean|lean|guided|strict>] [--prompt-style <invariant-contract|imperative-checklist|xml-structured|tool-first-minimal>] [--spark auto|on|off] [--forge confirm|auto|off] [--cwd <d>] [--json]',
    '                               Deterministic <10ms $0 topology router: graph blast radius + trust boundaries + SQLite model_runs + Micro-Spark & Forge gating (<= 8 KiB)',
    '  topic-check [--prompt <text>|--prompt-file <p>] [--parse <file|->] [--scaffold] [--slug <slug>] [--force] [--cwd <d>] [--json]',
    '                               Tier-1 succinct domain topic-check prompt builder, O(N) response parser, and editable .md specialist scaffolder (<= 8 KiB)',
    '  agent <list|show|create|keep|tweak|rename|evolve|export|import|delete|menu> [options] [--format json|toon]',
    '                               Manage editable single-file .md domain experts across session, project (.crew/agents/), and global ($CREW_CONFIG_DIR/agents/) tiers (<= 8 KiB)',
    '  team <list|show|create|edit|rename|keep|export|import|delete|menu> [options] [--format json|toon]',
    '                               Manage reusable saved Crew teams (.crew/teams/ & $CREW_CONFIG_DIR/teams/) mixing built-in personas and custom agents (<= 8 KiB)',
    '  menu [--section main|teams|agents] [--cwd <d>]',
    '                               Interactive terminal menu to create, edit, rename, promote, export, and delete both Teams and Individual Agents (alias: `manage`)',
    '  prompt-compile --persona <id> [--prompt-weight <ultra-lean|lean|guided|strict>] [--prompt-style <invariant-contract|imperative-checklist|xml-structured|tool-first-minimal>] [--board-ceremony <off|minimal|full>] [--ztcp-mode <m>] [--guidance <text>] [--out <p>] [--cwd <d>] [--json]',
    '                               $0 deterministic persona prompt compiler across 4 weights x 4 framing styles x 3 board ceremonies (<= 8 KiB JSON)',
    '  brainstorm <plan|synthesize|deepen|promote> [--name <slug>] [--prompt <text>] [--mode balanced|refine|first-principles] [--depth fast|standard|deep] [--with-critique] [--personas <csv>] [--picks <IDEA-01,...>] [--steer <text>] [--target <dir>] [--write-artifacts] [--out <p>] [--cwd <d>] [--json]',
    '                               First-principles multi-lens brainstorm: Stage 0 strip-down, Wave 1 blind divergence, Wave 2 remix/sharpen, interactive deepen, and /crew-plan promotion (<= 8 KiB)',
    '  microspark <status|enable|disable|toggle|plan|persona-contract|reset> [--persona <id|csv|all>] [--mode auto|on|off] [--lens-mode balanced|refine|first-principles] [--standalone|--no-standalone] [--context audit|testing|architecture|repair|pr-review|standalone|general] [--prompt <text>] [--cwd <d>] [--json]',
    '                               Toggleable 1-shot first-principles Micro-Spark sub-method across standalone Crew personas, /crew, and CrewFlashMob waves (<= 8 KiB)',
    '  autofix [--files <p1,p2>] [--in-blast-radius <file>] [--plan <p> --handle <h>] [--dry-run] [--check-manifests] [--enclave] [--cwd <d>] [--json]',
    '                               Slice-bounded deterministic local formatter & Crew manifest lockstep check (<= 8 KiB)',
    '  graph <status|build|refresh|claim|match|paths|batch> [--jobs <n>] [--paths-only|-0] [--cwd <d>] [--json]',
    '                               Hardware-budgeted crew-graph coordinator: parallel build, structural match, composable -0 paths, and JSONL batch (<= 8 KiB)',
    '  telemetry record [--db <p>] [--cwd <d>] [--json]',
    '                               Record wave event or array (<= 256 KiB JSON on stdin) into SQLite',
    '  telemetry summary [--db <p>] [--flashmob <slug>] [--persona <id>] [--limit <n>] [--cwd <d>] [--json] [--format json|toon]',
    '                               Summarize wave latency, retries, rejections, and token burn (<= 8 KiB)',
    '  telemetry recommend [--db <p>] [--persona <id>] [--flashmob <slug>] [--cwd <d>] [--json]',
    '                               Recommend slice sizing and cross-family reviewer pairing (<= 8 KiB)',
    '  telemetry export --out <p> [--db <p>] [--flashmob <slug>] [--persona <id>] [--format json|ndjson] [--cwd <d>] [--json]',
    '                               Atomically export full telemetry dataset to --out',
    '  telemetry backfill [--dir <d>] [--boards <p1,p2>] [--db <p>] [--harness <id>] [--model <id>] [--no-wins] [--no-lessons] [--cwd <d>] [--json]',
    '                               $0 backfill: scan .crew/flashmob/** boards into wave-telemetry SQLite, model_runs, wins.jsonl, and .crew/lessons.jsonl (<= 8 KiB)',
    '  telemetry share <status|preview|on|off|send> [--enclave] [--period-days <n>] [--dry-run] [--json]',
    '                               Privacy-first opt-in community rollup (default OFF; <= 2 KiB strict allowlist, zero prompts/paths/prose)',
    '  feedback <status|nominate> [<id>] [--include-template] [--cwd <d>] [--slug <slug>] [--json]',
    '                               List high-reuse forged domain nomination candidates or draft a scrubbed GitHub nomination URL (works with sharing OFF, <= 8 KiB)',
    '  lessons <record|list|backfill|inject> [--scope repo|global|both|all] [--category <c>] [--persona <id>] [--severity high|medium|low] [--title <t>] [--lesson <text>] [--cwd <d>] [--json]',
    '                               Durable repo (.crew/lessons.jsonl) + global lessons store & closed-loop brief directive preview (<= 8 KiB)',
    '  models stats [--model <m>] [--task-type <t>] [--work-domain <d>] [--topology <t>] [--persona <p>] [--outcome <o>] [--group-by-version] [--limit <n>] [--offset <n>] [--json]',
    '                               Summarize per-model, per-work-domain, per-task-type, per-persona, and per-topology efficacy (<= 8 KiB)',
    '  models record [--model <m>] [--harness <h>] [--task-type <t>] [--work-domain <d>] [--task-label <l>] [--persona <p>] [--lane <l>] [--outcome <o>] [--timed-out] [--cost-usd <n>] [--spark-mode <off|auto|on>] [--spark-active <true|false>] [--spark-stage <stage>] [--spark-hypotheses <n>] [--json]',
    '                               Record a model run from CLI flags or stdin JSON into SQLite',
    '  models export --out <p> [--format json|ndjson] [--model <m>] [--task-type <t>] [--work-domain <d>] [--topology <t>] [--persona <p>] [--outcome <o>] [--group-by-version] [--cwd <d>] [--json]',
    '                               Atomically export full untruncated model efficacy dataset to --out',
    '  models recommend [--model <m>] [--task-type <t>] [--apply] [--json] [--format json|toon]',
    '                               Derive evidence-backed harness tuning recommendations from passing A/B runs',
    '  models profile <show|set|reset|list> [--model <m>] [--harness <h>] [--prompt-weight <w>] [--prompt-style <s>] [--json]',
    '                               Inspect or customize per-model harness tuning overrides',
    '  models import-calibration <file> [--force] [--no-seed-runs] [--cwd <d>] [--json]',
    '                               Validate & import crew-bench calibrate-model profile artifact (fail-closed vetoes + Day-0 benchmark seeding, <= 8 KiB)',
    '  audit-plan [--name <slug>] [--host <id>] [--target <paths>] [--buckets <list>] [--personas <list>] [--baseline <p1,p2,...>] [--architecture flat|funnel|auto] [--max-shard-kb <n>] [--max-subsystem-kb <n>] [--max-turns <n>] [--write-artifacts] [--no-cache] [--no-shard] [--cwd <d>] [--json] [--format json|toon]',
    '                               Generate multi-wave read-only full-Crew audit plan (<= 8 slices/wave; auto/funnel uses 3-Stage Graph-Guided Funnel)',
    '  audit-resume [--name <slug>] [--plan <p>] [--boards <p1,p2,...>] [--max-turns <n>] [--full-json] [--cwd <d>] [--json]',
    '                               Resume a paused/timed-out audit from on-disk checkpoint & boards without redoing completed agents or covered files',
    '  turn-cap <config|size|prompt|checkpoint|status> [options]',
    '                               Configure default_quit/timer policy, compute work-volume turn budgets (small/medium/large/xl), run timed turn-cap prompt, or manage checkpoints',
    '  limits [show|tune|apply|env|reset] [--profile conservative|balanced|aggressive] [--harness <id>] [--cargo] [--dry-run] [--force] [--json]',
    '                               Auto-tune per-harness agent concurrency and Cargo/Node/Go/C++/Python/JVM build parallelism from host hardware (<= 8 KiB JSON)',
    '  style <train|set|show|lint|reset> [options]',
    '                               $0 stylometric user writing/thinking style trainer, per-agent/all-agent profile manager, and $0 drift linter',
    '  funnel index [--name <slug>] [--target <paths>] [--graph <p>] [--max-subsystem-kb <n>] [--max-files <n>] [--out <p>] [--cwd <d>] [--json] [--format json|toon]',
    '                               Stage 0 deterministic full-repo sweep: cohesive subsystems, treeHash cache diff, and Source->Sink chains (<= 8 KiB)',
    '  funnel plan [--stage 1|2|3|all] [--name <slug>] [--host <id>] [--target <paths>] [--buckets <list>] [--personas <list>] [--stage2-boards <p1,p2>] [--max-subsystem-kb <n>] [--max-turns <n>] [--spark auto|on|off] [--write-artifacts] [--no-cache] [--cwd <d>] [--json] [--format json|toon]',
    '                               Generate Stage 1 (Subsystem Readers), Stage 2 (Pull-Based Specialists), or Stage 3 (Adversarial Verifier) waves',
    '  funnel pr-plan [--base <ref>] [--name <slug>] [--host <id>] [--personas <list>] [--max-turns <n>] [--spark auto|on|off] [--write-artifacts] [--cwd <d>] [--json] [--format json|toon]',
    '                               Incremental PR review funnel: treeHash cache hits + mutated Stage 1 + 1-hop Stage 2 blast radius (<= 8 KiB)',
    '  funnel ingest --boards <p1,p2,...> [--name <slug>] [--target <paths>] [--graph <p>] [--cwd <d>] [--json]',
    '                               Ingest Stage 1 DOSSIER/EDGE_ASSUMPTION/ANOMALY/COVERAGE lines into treeHash-keyed dossier cache',
    '  funnel report [--stage1-boards <p1,p2>] --stage2-boards <p1,p2> [--stage3-boards <p1,p2>] [--name <slug>] [--baseline <p1,p2>] [--title <t>] [--target <t>] [--summary <text>] [--summary-file <p>] [--out <md>] [--html <html>] [--remediation-out <md>] [--no-remediation] [--cwd <d>] [--json] [--format json|toon]',
    '                               Aggregate Funnel Stage 0-3 boards + cached dossier coverage + Stage 3 FP filtering + companion agent remediation playbook (<= 8 KiB)',
    '  report --boards <p1,p2,...> [--plan <p>] [--checkpoint <p>] [--route <p>] [--require-verification] [--baseline <p1,p2,...>] [--title <t>] [--target <t>] [--summary <text>] [--summary-file <p>] [--graph <p>] [--build-graph] [--out <md>] [--html <html>] [--remediation-out <md>] [--no-remediation] [--wins-out <p>] [--assets-dir <d>] [--theme light|dark] [--cwd <d>] [--json] [--format json|toon]',
    '                               Aggregate wave boards into 4-bucket executive report + 7 SVG/HTML visuals + companion agent remediation playbook + VVU ledger (<= 8 KiB)',
    '  remediate (--boards <p1,p2> | --report <json> | --sarif <sarif> | --stdin) [--out <md>] [--title <t>] [--target <t>] [--graph <p>] [--cwd <d>] [--json]',
    '                               $0 deterministic formatter: turn boards, JSON, SARIF 2.1.0, or piped FINDING lines into a single-file Agent Remediation Playbook (.md)',
    '  debrief [--run <slug>] [--board <p>] [--plan <p>] [--report <p>] [--depth foundations|practitioner|principal] [--format markdown|html|json] [--theme dark|light] [--out <p>] [--no-archive] [--cwd <d>] [--json]',
    '                               Generate $0.00 Mastery Debrief (Why/Pros/Cons/Validation Tether) & archive crew.debrief.v1',
    '  dashboard [--out <html>] [--theme dark|light] [--cwd <d>] [--json]',
    '                               Build standalone Crew HQ & Command Center HTML dashboard + SQLite telemetry cache (zero LLM tokens, <= 8 KiB JSON)',
    '  statusbar [--harness claude|codex|antigravity|auto] [--format ansi|plain|json] [--cwd <d>]',
    '                               Render instant zero-token CLI status bar from local status-cache.json',
    '  update status [--harness <id>] [--json]',
    '                               Show 8-hour auto-update config, installed/latest version, and next check window',
    '  update config [--enable|--disable|--toggle] [--interval-hours <1..168>] [--personas true|false] [--json]',
    '                               Configure CLI status bar auto-update toggle, installed-persona updates, and check interval in $CREW_CONFIG_DIR/auto-update.json',
    '  update check [--harness <id>] [--force] [--check-only] [--background] [--json]',
    '                               Check for newer CrewFlashMob & already-installed Crew persona releases (every 8h) and auto-update in CLI harnesses',
    '  wins record [--file <p>] [--cwd <d>] [--json]',
    '                               Verify & append crew.verifiable-wins.v1 JSON/JSONL records from stdin (unverified = 0.00 VV)',
    '  wins list [--file <p>] [--persona <id>] [--cwd <d>] [--json]',
    '                               List verified per-agent Wins & VVUs (<= 8 KiB JSON)',
    '  hook-ingest [--event <name>] [--harness claude|codex|antigravity] [--cwd <d>] [--json]',
    '                               Zero-token local hook receiver updating SQLite telemetry & status-cache.json from stdin',
    '  doctor [--cwd <d>] [--enclave] [--json]',
    '                               Read-only readiness & Antigravity 1x drift check (<= 8 KiB)',
    '  status [--json] [--cwd <d>]  List installed Crew personas, detected harness, and active boards',
    '  -h, --help                   Show this help message',
  ].join('\n');
}

function parseCommandFlags(args, spec) {
  const commandName = spec.commandName || 'command';
  const booleans = new Set(spec.booleans || []);
  const values = new Set(spec.values || []);
  const allowFreeTextValues = new Set(spec.allowFreeTextValues || []);
  const numericValues = new Set(spec.numericValues || []);

  const parsedBooleans = new Set();
  const parsedValues = new Map();

  for (let i = 0; i < args.length; i += 1) {
    const tok = args[i];
    if (typeof tok !== 'string' || !tok.startsWith('-') || tok === '-') {
      throw new Error(`Unexpected argument for ${commandName}: ${tok}`);
    }

    if (tok.startsWith('--') && tok.includes('=')) {
      const eqIdx = tok.indexOf('=');
      const flag = tok.slice(0, eqIdx);
      const val = tok.slice(eqIdx + 1);
      if (booleans.has(flag)) {
        throw new Error(`Flag ${flag} does not take a value`);
      }
      if (!values.has(flag)) {
        throw new Error(`Unknown flag for ${commandName}: ${flag}`);
      }
      if (parsedValues.has(flag)) {
        throw new Error(`Duplicate flag for ${commandName}: ${flag}`);
      }
      if (val === '' && !allowFreeTextValues.has(flag)) {
        throw new Error(`Missing value for ${flag}`);
      }
      parsedValues.set(flag, val);
      continue;
    }

    if (booleans.has(tok)) {
      parsedBooleans.add(tok);
      continue;
    }

    if (values.has(tok)) {
      if (parsedValues.has(tok)) {
        throw new Error(`Duplicate flag for ${commandName}: ${tok}`);
      }
      if (i + 1 >= args.length) {
        throw new Error(`Missing value for ${tok}`);
      }
      const next = args[i + 1];
      if (typeof next !== 'string') {
        throw new Error(`Missing value for ${tok}`);
      }
      if (allowFreeTextValues.has(tok)) {
        if (
          next === '--' ||
          booleans.has(next) ||
          values.has(next) ||
          (!/\s/.test(next) &&
            (/^--[A-Za-z0-9][A-Za-z0-9_-]*(?:=.*)?$/.test(next) || /^-[A-Za-z0-9]$/.test(next)))
        ) {
          throw new Error(`Missing value for ${tok}`);
        }
      } else if (numericValues.has(tok)) {
        if (next === '' || (next.startsWith('-') && !/^-\d/.test(next))) {
          throw new Error(`Missing value for ${tok}`);
        }
      } else if (next === '' || next.startsWith('-')) {
        throw new Error(`Missing value for ${tok}`);
      }
      parsedValues.set(tok, next);
      i += 1;
      continue;
    }

    throw new Error(`Unknown flag for ${commandName}: ${tok}`);
  }

  return {
    has: (flag) => parsedBooleans.has(flag),
    get: (flag) => (parsedValues.has(flag) ? parsedValues.get(flag) : undefined),
  };
}

function readCliPackageMeta() {
  const pkgPath = path.resolve(__dirname, '..', 'package.json');
  const raw = readRegularFileBounded(pkgPath, 64 * 1024, 'package.json');
  const parsed = JSON.parse(raw);
  return {
    name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : 'crew-flashmob',
    version: typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : '0.0.0',
  };
}

function runCli(argv, io = {}) {
  const env = io.env || process.env;
  const readStdin = io.readStdin || readStdinBounded;
  const args = [...argv];
  if (args.length === 0 || (args.length === 1 && (args[0] === '-h' || args[0] === '--help'))) {
    return { ok: true, stdout: `${formatUsage()}\n` };
  }
  if (
    (args[0] === '--version' || args[0] === '-v' || args[0] === 'version') &&
    (args.length === 1 || (args.length === 2 && args[1] === '--json'))
  ) {
    const meta = readCliPackageMeta();
    const asJson = args.includes('--json');
    return {
      ok: true,
      stdout: asJson ? `${JSON.stringify(meta)}\n` : `${meta.name} ${meta.version}\n`,
      data: meta,
    };
  }

  let cmd = args.shift();
  if (cmd === 'mob' || cmd === 'flashmob') {
    if (args.length === 0) {
      throw new Error(`Missing subcommand after ${cmd}`);
    }
    cmd = args.shift();
  }

  if (cmd === 'harness') {
    const flags = parseCommandFlags(args, {
      commandName: 'harness',
      booleans: ['--json'],
      values: ['--host'],
    });
    const asJson = flags.has('--json');
    const explicitHost = flags.get('--host') ?? null;
    const info = detectRuntimeHarness(env, explicitHost);
    return {
      ok: true,
      stdout: asJson
        ? `${JSON.stringify(info, null, 2)}\n`
        : `Harness: ${info.host || 'undetected'} (source=${info.source}${info.provider ? `, provider=${info.provider}, guard=${info.billingGuard}, verifier=${info.readOnlyTier}` : ''})\n`,
      data: info,
    };
  }

  const parseOptionalPositiveIntFlag = (flags, flagName) => {
    const raw = flags.get(flagName);
    if (raw === undefined) return undefined;
    if (!/^\d+$/.test(raw)) {
      throw new Error(`Invalid ${flagName} "${raw}": expected positive integer`);
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new Error(`Invalid ${flagName} "${raw}": expected positive integer`);
    }
    return parsed;
  };

  if (cmd === 'plan') {
    const planHelpText = [
      'Usage:',
      '  crew-flashmob plan [--host <id>] [--model <id>] [--team <id>] [--prompt-weight <w>] [--prompt-style <s>] [--board-ceremony <c>] [--topology <t>] [--ztcp-mode <m>] [--spark auto|on|off] [--forge confirm|auto|off] [--write-artifacts] [--semantic-check] [--graph <p>] [--cwd <d>] [--out <p>] [--json] [--format json|toon]',
      '  crew-flashmob mob plan [options]   (alias for `plan`)',
    ].join('\n');
    if (args.includes('-h') || args.includes('--help')) {
      return { ok: true, exitCode: 0, stdout: `${planHelpText}\n` };
    }
    const flags = parseCommandFlags(args, {
      commandName: 'plan',
      booleans: [
        '--json',
        '--toon',
        '--semantic-check',
        '--write-artifacts',
        '--write-templates',
        '--no-lessons',
        '--ui',
        '--has-web-ui',
        '--no-ui',
        '--attach-hipster-verifier',
        '--wcag-precheck',
        '--pack-and-gate',
        '--gated',
      ],
      values: [
        '--format',
        '--host',
        '--model',
        '--team',
        '--prompt-weight',
        '--prompt-style',
        '--board-ceremony',
        '--topology',
        '--ztcp-mode',
        '--max-added-lines',
        '--max-changed-files',
        '--max-turns',
        '--spark',
        '--forge',
        '--graph',
        '--cwd',
        '--out',
        '--timeout-ms',
        '--max-files',
        '--max-total-bytes',
        '--max-file-bytes',
        '--max-depth',
        '--scale-mode',
        '--active-concurrency',
      ],
      numericValues: [
        '--max-added-lines',
        '--max-changed-files',
        '--max-turns',
        '--timeout-ms',
        '--max-files',
        '--max-total-bytes',
        '--max-file-bytes',
        '--max-depth',
        '--active-concurrency',
      ],
    });
    const outputMode = resolveCliOutputMode(flags);
    const asJson = outputMode === 'json';
    const writeArtifacts = flags.has('--write-artifacts');
    const writeTemplates = flags.has('--write-templates');
    const noLessons = flags.has('--no-lessons');
    const cliHasWebUi = flags.has('--no-ui')
      ? false
      : flags.has('--ui') || flags.has('--has-web-ui')
        ? true
        : undefined;
    const cliAttachHipsterVerifier = flags.has('--attach-hipster-verifier') ? true : undefined;
    const cliEnableWcagPreCheck = flags.has('--wcag-precheck') ? true : undefined;
    const cliTopology = flags.get('--topology') ?? (flags.has('--gated') ? 'crew-rainmaker-gated' : null);
    const cliZtcpMode = flags.get('--ztcp-mode') ?? (flags.has('--pack-and-gate') ? 'pack-and-gate' : null);
    const cliMaxAddedLines = parseOptionalPositiveIntFlag(flags, '--max-added-lines');
    const cliMaxChangedFiles = parseOptionalPositiveIntFlag(flags, '--max-changed-files');
    const cliHost = flags.get('--host') ?? null;
    const cliModel = flags.get('--model') ?? null;
    const cliPromptWeight = flags.get('--prompt-weight') ?? null;
    const cliPromptStyle = flags.get('--prompt-style') ?? null;
    const cliBoardCeremony = flags.get('--board-ceremony') ?? null;
    const cliScaleMode =
      flags.get('--scale-mode') ??
      (env && typeof env.CREW_FLASHMOB_SCALE_MODE === 'string' && env.CREW_FLASHMOB_SCALE_MODE.trim()
        ? env.CREW_FLASHMOB_SCALE_MODE.trim().toLowerCase()
        : null);
    const cliActiveConcurrency =
      parseOptionalPositiveIntFlag(flags, '--active-concurrency') ??
      (env && env.CREW_FLASHMOB_ACTIVE_CONCURRENCY && /^\d+$/.test(String(env.CREW_FLASHMOB_ACTIVE_CONCURRENCY).trim())
        ? Number.parseInt(String(env.CREW_FLASHMOB_ACTIVE_CONCURRENCY).trim(), 10)
        : undefined);
    let cliMaxTurns = null;
    const planMaxTurnsRaw = flags.get('--max-turns');
    if (planMaxTurnsRaw !== undefined) {
      const parsedTurns = Number(String(planMaxTurnsRaw).trim());
      if (!Number.isInteger(parsedTurns) || parsedTurns < 10 || parsedTurns > DEFAULT_AGENT_TURN_LIMITS.hardMax) {
        throw new Error(`Invalid --max-turns "${planMaxTurnsRaw}": expected integer between 10 and ${DEFAULT_AGENT_TURN_LIMITS.hardMax}`);
      }
      cliMaxTurns = parsedTurns;
    }
    const graphPath = flags.get('--graph');
    const cwd = flags.get('--cwd') || process.cwd();
    const outPath = flags.get('--out');
    const timeoutMs = parseOptionalPositiveIntFlag(flags, '--timeout-ms');
    const maxFiles = parseOptionalPositiveIntFlag(flags, '--max-files');
    const maxTotalBytes = parseOptionalPositiveIntFlag(flags, '--max-total-bytes');
    const maxFileBytes = parseOptionalPositiveIntFlag(flags, '--max-file-bytes');
    const maxDepth = parseOptionalPositiveIntFlag(flags, '--max-depth');
    const hasScanTuneFlag =
      timeoutMs !== undefined ||
      maxFiles !== undefined ||
      maxTotalBytes !== undefined ||
      maxFileBytes !== undefined ||
      maxDepth !== undefined;
    const shouldRunSemanticCheck = flags.has('--semantic-check') || graphPath !== undefined;
    if (outPath !== undefined && !shouldRunSemanticCheck) {
      throw new Error('Flag --out for plan requires --semantic-check or --graph');
    }
    if (hasScanTuneFlag && !shouldRunSemanticCheck) {
      throw new Error('Scan flags (--timeout-ms/--max-files/--max-total-bytes/--max-file-bytes/--max-depth) for plan require --semantic-check or --graph');
    }
    if (cliHost !== null) {
      detectRuntimeHarness(env, cliHost);
    }
    const raw = readStdin();
    if (Buffer.byteLength(raw, 'utf8') > MAX_STDIN_BYTES) {
      throw new Error(`Input exceeds ${MAX_STDIN_BYTES} byte limit`);
    }
    let req;
    try {
      req = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON on stdin: ${err.message}`);
    }
    if (req && typeof req === 'object' && !Array.isArray(req) && (cliHost || req.host === undefined || req.host === null || req.host === '' || req.host === 'auto')) {
      const detected = detectRuntimeHarness(env, cliHost || (req.host === 'auto' ? null : req.host));
      if (!detected.host) {
        throw new Error('Could not auto-detect flashmob host; set "host" in request JSON, pass --host <id>, or set CREW_HARNESS');
      }
      req = { ...req, host: detected.host };
    }
    const explicitCwdFlag = flags.get('--cwd');
    if (explicitCwdFlag !== undefined && explicitCwdFlag.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${explicitCwdFlag}`);
    }
    const { resolvedCwd: planResolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);
    const planLookupOpts = {
      cwd: planResolvedCwd,
      env,
      ...(cliHasWebUi !== undefined ? { hasWebUi: cliHasWebUi } : {}),
      ...(cliAttachHipsterVerifier !== undefined ? { attachHipsterVerifier: cliAttachHipsterVerifier } : {}),
      ...(cliTopology !== null ? { topology: cliTopology } : {}),
    };
    const skillPaths = resolveSkillPathsForRequest(req, env, planLookupOpts);
    const pluginDirs = resolvePluginDirsForRequest(req, env, planLookupOpts);
    const { createUserStyleResolver } = loadUserStyle();
    const lessonsResolver = !noLessons && env.CREW_LESSONS !== '0'
      ? loadLessonsStore().createLessonsDirectiveResolver(planResolvedCwd, env)
      : null;

    const reqHasRainmakerSlice =
      req &&
      Array.isArray(req.slices) &&
      req.slices.some(
        (s) =>
          s &&
          (s.lane === 'value' ||
            (s.persona && typeof s.persona === 'object' && s.persona.basis === 'rainmaker'))
      );
    const reqHasWritableSlice =
      req && Array.isArray(req.slices) && req.slices.some((s) => s && s.writes === true);
    const willGenerateZtcpPack =
      cliZtcpMode === 'pack-only' ||
      cliZtcpMode === 'pack-and-gate' ||
      cliZtcpMode === 'pack-gate-autofix' ||
      (cliZtcpMode === null &&
        (cliTopology === 'crew-rainmaker-gated' || (reqHasRainmakerSlice && reqHasWritableSlice)));

    const contextPackResolver = willGenerateZtcpPack
      ? (sliceHandle, owns) => {
          try {
            const { buildContextPack } = loadContextPack();
            const outRel =
              writeArtifacts && req && typeof req.name === 'string' && slugOk(req.name)
                ? path.posix.join('.crew', 'flashmob', req.name, 'packs', `${sliceHandle}.json`)
                : undefined;
            if (outRel) {
              const packsDir = path.resolve(planResolvedCwd, '.crew', 'flashmob', req.name, 'packs');
              assertNoAncestorSymlinks(packsDir, 'flashmob context packs dir', planResolvedCwd);
              fs.mkdirSync(packsDir, { recursive: true, mode: 0o700 });
            }
            return buildContextPack({
              cwd: planResolvedCwd,
              files: owns,
              allowMissing: true,
              ...(outRel ? { outPath: outRel, enforceCwdContainment: true } : {}),
              env,
            });
          } catch (err) {
            if (err && /Refusing symlink|PathTraversal/i.test(String(err.message || err.code || ''))) {
              throw err;
            }
            return null;
          }
        }
      : null;

    const planTeam = resolveOptionalTeamFlag(flags.get('--team'), { cwd: planResolvedCwd, env });
    const cliSparkRaw =
      flags.get('--spark') !== undefined
        ? flags.get('--spark')
        : planTeam && planTeam.defaultSpark
          ? planTeam.defaultSpark
          : undefined;
    const cliForgeMode = parseOptionalForgeFlag(
      flags.get('--forge') !== undefined
        ? flags.get('--forge')
        : planTeam && planTeam.defaultForge
          ? planTeam.defaultForge
          : undefined
    );
    const effectiveCliPromptWeight =
      cliPromptWeight !== null
        ? cliPromptWeight
        : planTeam && planTeam.defaultPromptWeight
          ? planTeam.defaultPromptWeight
          : null;
    let microSparkResolver = null;
    if (cliSparkRaw !== undefined) {
      const normalizedSpark = parseOptionalSparkFlag(cliSparkRaw);
      if (normalizedSpark === 'on') {
        const { createMicroSparkResolver } = loadBrainstorm();
        microSparkResolver = createMicroSparkResolver({
          env,
          cwd: planResolvedCwd,
          contextKind: reqHasWritableSlice ? 'architecture' : 'general',
          sparkFlag: 'on',
        });
      } else if (normalizedSpark === 'auto') {
        const { evaluateMicroSparkDecision, createMicroSparkResolver } = loadBrainstorm();
        const reqSlices = Array.isArray(req && req.slices) ? req.slices : [];
        const writerSlices = reqSlices.filter((s) => s && s.writes !== false);
        const hasValueCutline = reqSlices.some((s) => s && s.lane === 'value');
        const promptJoined = reqSlices
          .map((s) => [s && s.summary, s && s.doneWhen].filter(Boolean).join(' '))
          .join(' | ');
        const inferredTopology =
          cliTopology ||
          (hasValueCutline
            ? 'crew-rainmaker-gated'
            : writerSlices.length >= 2 || reqSlices.length >= 3
              ? 'flashmob-lean'
              : 'single-freehand');
        const sparkDecision = evaluateMicroSparkDecision({
          taskType: reqHasWritableSlice ? 'feature' : 'audit',
          topology: inferredTopology,
          crossSubsystemEdges: writerSlices.length >= 2 ? writerSlices.length - 1 : 0,
          hasScopeTrapSignal: hasValueCutline,
          hasTrustBoundary: /\b(auth|token|crypto|jwt|oauth|rbac|permission|secret|symlink|sql|sandbox|trust)\b/i.test(
            promptJoined
          ),
          hasConcurrencySignal: /\b(lock|mutex|race|concurrent|atomic|retry|idempoten)\b/i.test(promptJoined),
          prompt: promptJoined,
          sparkFlag: 'auto',
          env,
        });
        if (sparkDecision && sparkDecision.active) {
          microSparkResolver = createMicroSparkResolver({
            env,
            cwd: planResolvedCwd,
            contextKind: reqHasWritableSlice ? 'architecture' : 'general',
            sparkFlag: 'auto',
          });
        }
      }
    } else {
      const { readMicroSparkConfig, createMicroSparkResolver } = loadBrainstorm();
      const msCfg = readMicroSparkConfig(env);
      if (msCfg.enabled && msCfg.defaultMode === 'on') {
        microSparkResolver = createMicroSparkResolver({
          env,
          cwd: planResolvedCwd,
          contextKind: reqHasWritableSlice ? 'architecture' : 'general',
          sparkFlag: 'on',
        });
      }
    }

    let preResolvedModelProfile = null;
    if (cliModel !== null || effectiveCliPromptWeight !== null || cliPromptStyle !== null) {
      const { VALID_PROMPT_WEIGHTS: MP_WEIGHTS, VALID_PROMPT_STYLES: MP_STYLES, resolveEffectiveModelProfile } = loadModelProfiles();
      if (effectiveCliPromptWeight !== null && !MP_WEIGHTS.includes(String(effectiveCliPromptWeight).trim().toLowerCase())) {
        throw new Error(`Invalid --prompt-weight "${effectiveCliPromptWeight}": expected one of ${MP_WEIGHTS.join(', ')}`);
      }
      if (cliPromptStyle !== null && !MP_STYLES.includes(String(cliPromptStyle).trim().toLowerCase())) {
        throw new Error(`Invalid --prompt-style "${cliPromptStyle}": expected one of ${MP_STYLES.join(', ')}`);
      }
      const normCliPw = effectiveCliPromptWeight !== null ? String(effectiveCliPromptWeight).trim().toLowerCase() : null;
      const normCliPs = cliPromptStyle !== null ? String(cliPromptStyle).trim().toLowerCase() : null;
      const reqWriterCount =
        req && Array.isArray(req.slices)
          ? req.slices.filter((s) => s && s.writes === true).length
          : 1;
      preResolvedModelProfile = resolveEffectiveModelProfile({
        env,
        model: cliModel || '',
        harness: req.host,
        promptWeight: normCliPw && normCliPw !== 'auto' ? normCliPw : undefined,
        promptStyle: normCliPs && normCliPs !== 'auto' ? normCliPs : undefined,
        sliceCount: Math.max(1, reqWriterCount),
      });
    }

    const resolvedProfileWeight = preResolvedModelProfile
      ? preResolvedModelProfile.profile.promptWeight
      : null;
    const resolvedProfileStyle = preResolvedModelProfile
      ? preResolvedModelProfile.profile.promptStyle
      : null;
    const explicitConcreteStyleRequested =
      cliPromptStyle !== null && String(cliPromptStyle).trim().toLowerCase() !== 'auto';
    const profileActivatesCompiler = Boolean(
      resolvedProfileWeight === 'ultra-lean' ||
        (resolvedProfileStyle && resolvedProfileStyle !== 'invariant-contract')
    );
    const shouldActivatePlanCompiler = explicitConcreteStyleRequested || profileActivatesCompiler;

    const effectivePlanPromptWeight = shouldActivatePlanCompiler ? resolvedProfileWeight : null;
    const effectivePlanPromptStyle = shouldActivatePlanCompiler ? resolvedProfileStyle : null;
    const effectivePlanBoardCeremony =
      cliBoardCeremony !== null
        ? cliBoardCeremony
        : preResolvedModelProfile && shouldActivatePlanCompiler
          ? preResolvedModelProfile.profile.boardCeremony
          : null;
    const effectivePlanGuidance =
      preResolvedModelProfile && shouldActivatePlanCompiler && preResolvedModelProfile.profile.customGuidance
        ? preResolvedModelProfile.profile.customGuidance
        : '';

    const codexPolicyOpts = resolveCodexPlanPolicyOptions(req.host, env, planResolvedCwd);
    const supportsForgePlanOptions = Boolean(require('../lib/flashmob').SUPPORTS_FORGE_PLAN_OPTIONS);
    const plan = planFlashmob(req, {
      skillPaths,
      pluginDirs,
      userStyleResolver: createUserStyleResolver(env, {
        cwd: planResolvedCwd,
        slug: req && typeof req.name === 'string' ? req.name : undefined,
      }),
      ...codexPolicyOpts,
      ...(lessonsResolver ? { lessonsResolver } : {}),
      ...(microSparkResolver ? { microSparkResolver } : {}),
      ...(cliHasWebUi !== undefined ? { hasWebUi: cliHasWebUi } : {}),
      ...(cliAttachHipsterVerifier !== undefined ? { attachHipsterVerifier: cliAttachHipsterVerifier } : {}),
      ...(cliEnableWcagPreCheck !== undefined ? { enableWcagPreCheck: cliEnableWcagPreCheck } : {}),
      ...(cliTopology !== null ? { topology: cliTopology } : {}),
      ...(cliZtcpMode !== null ? { ztcpMode: cliZtcpMode } : {}),
      ...(contextPackResolver ? { contextPackResolver } : {}),
      ...(cliMaxAddedLines !== undefined ? { maxAddedLines: cliMaxAddedLines } : {}),
      ...(cliMaxChangedFiles !== undefined ? { maxChangedFiles: cliMaxChangedFiles } : {}),
      ...(cliMaxTurns !== null ? { maxTurns: cliMaxTurns } : {}),
      ...(effectivePlanPromptWeight !== null ? { promptWeight: effectivePlanPromptWeight } : {}),
      ...(effectivePlanPromptStyle !== null ? { promptStyle: effectivePlanPromptStyle } : {}),
      ...(effectivePlanBoardCeremony !== null ? { boardCeremony: effectivePlanBoardCeremony } : {}),
      ...(effectivePlanGuidance ? { customGuidance: effectivePlanGuidance } : {}),
      ...(cliScaleMode !== null ? { schedulingMode: cliScaleMode } : {}),
      ...(cliActiveConcurrency !== undefined ? { activeConcurrency: cliActiveConcurrency } : {}),
      ...(supportsForgePlanOptions ? { cwd: planResolvedCwd, env } : {}),
      ...(supportsForgePlanOptions && cliForgeMode !== undefined ? { forgeMode: cliForgeMode } : {}),
    });
    let outputPlan = shouldRunSemanticCheck
      ? {
          ...plan,
          semanticWarnings: checkSemanticOverlap(plan, {
            cwd,
            env,
            graphPath,
            outPath,
            timeoutMs,
            maxFiles,
            maxTotalBytes,
            maxFileBytes,
            maxDepth,
            maxBytes: MAX_SEMANTIC_OUTPUT_BYTES,
          }),
        }
      : plan;
    if (cliForgeMode !== undefined && !Object.prototype.hasOwnProperty.call(outputPlan, 'forgeMode')) {
      outputPlan = {
        ...outputPlan,
        forgeMode: cliForgeMode,
      };
    }
    if (planTeam) {
      outputPlan = {
        ...outputPlan,
        team: {
          id: planTeam.id,
          name: planTeam.name,
          scope: planTeam.scope,
          members: planTeam.orderedMemberIds,
          ...(planTeam.missingCustomMembers.length > 0
            ? { missingCustomMembers: planTeam.missingCustomMembers }
            : {}),
        },
      };
    }
    if (cliModel !== null || effectiveCliPromptWeight !== null || cliPromptStyle !== null) {
      const { resolveEffectiveModelProfile } = loadModelProfiles();
      const normOutPw = effectiveCliPromptWeight !== null ? String(effectiveCliPromptWeight).trim().toLowerCase() : null;
      const normOutPs = cliPromptStyle !== null ? String(cliPromptStyle).trim().toLowerCase() : null;
      const writerCount = Array.isArray(plan.members)
        ? plan.members.filter((m) => m && m.kind === 'worker' && m.writes).length
        : 0;
      outputPlan = {
        ...outputPlan,
        modelProfile: resolveEffectiveModelProfile({
          env,
          model: cliModel || '',
          harness: plan.host,
          promptWeight: normOutPw && normOutPw !== 'auto' ? normOutPw : undefined,
          promptStyle: normOutPs && normOutPs !== 'auto' ? normOutPs : undefined,
          sliceCount: Math.max(1, writerCount),
        }),
      };
    }
    if (writeArtifacts) {
      const resolvedCwd = planResolvedCwd;
      const fmRelDir = path.join('.crew', 'flashmob', outputPlan.name);
      const fmAbsDir = path.resolve(resolvedCwd, fmRelDir);
      const planAbs = path.join(fmAbsDir, 'plan.json');
      const boardAbs = path.join(fmAbsDir, 'board.md');
      assertNoAncestorSymlinks(planAbs, 'flashmob plan.json', resolvedCwd);
      assertNoAncestorSymlinks(boardAbs, 'flashmob board.md', resolvedCwd);
      fs.mkdirSync(fmAbsDir, { recursive: true, mode: 0o700 });
      const { redactGovernancePlanPaths, redactBoardText } = loadBoardRedaction();
      const diskPlan = redactGovernancePlanPaths(outputPlan, { cwd: resolvedCwd, env });
      const diskBoardText =
        typeof diskPlan.board === 'string'
          ? redactBoardText(diskPlan.board, { cwd: resolvedCwd, env })
          : outputPlan.board;
      withExclusiveLock(
        planAbs,
        () => {
          writeAtomicNoFollow(planAbs, `${JSON.stringify(diskPlan, null, 2)}\n`, 'flashmob plan.json', 0o600, resolvedCwd);
        },
        { label: 'flashmob plan.json', stopDir: resolvedCwd }
      );
      let boardSeeded = false;
      withExclusiveLock(
        boardAbs,
        () => {
          const boardSt = assertNotSymlinkIfExists(boardAbs, 'flashmob board.md');
          if (!boardSt) {
            writeAtomicNoFollow(boardAbs, diskBoardText, 'flashmob board.md', 0o600, resolvedCwd);
            boardSeeded = true;
          } else if (!boardSt.isFile()) {
            throw new FlashmobError('BadPath', `Invalid board file: must be a regular file (${boardAbs})`);
          }
        },
        { label: 'flashmob board.md', stopDir: resolvedCwd }
      );
      let templatesWritten = null;
      try {
        const tmplRes = loadLessonsStore().writeFlashmobTemplates(resolvedCwd, { overwrite: false });
        if (tmplRes && tmplRes.written && tmplRes.written.length > 0) {
          templatesWritten = tmplRes.templatesDir;
        }
      } catch {
        // Fail-open on durable templates persistence
      }
      outputPlan = {
        ...outputPlan,
        planPath: path.relative(resolvedCwd, planAbs).split(path.sep).join('/'),
        boardPath: path.relative(resolvedCwd, boardAbs).split(path.sep).join('/'),
        boardSeeded,
        ...(templatesWritten ? { templatesDir: templatesWritten } : {}),
      };
    } else if (writeTemplates) {
      const tmplRes = loadLessonsStore().writeFlashmobTemplates(planResolvedCwd, { overwrite: false });
      outputPlan = {
        ...outputPlan,
        templatesDir: tmplRes.templatesDir,
      };
    }
    let planJsonStdout = null;
    if (asJson) {
      const fullJson = `${JSON.stringify(outputPlan, null, 2)}\n`;
      if (outputPlan.schedulingMode === 'pull-queue' && outputPlan.planPath && Buffer.byteLength(fullJson, 'utf8') > 8192) {
        const workersList = Array.isArray(outputPlan.members)
          ? outputPlan.members.filter((m) => m && m.kind === 'worker').map((m) => m.handle)
          : [];
        const verifiersList = Array.isArray(outputPlan.members)
          ? outputPlan.members.filter((m) => m && m.kind === 'verifier').map((m) => m.handle)
          : [];
        const compactPlanReceipt = {
          name: outputPlan.name,
          host: outputPlan.host,
          schedulingMode: outputPlan.schedulingMode,
          activeConcurrency: outputPlan.activeConcurrency,
          maxSlices: outputPlan.maxSlices,
          maxPosts: outputPlan.maxPosts,
          integrationVerifierRequired: Boolean(outputPlan.integrationVerifierRequired),
          planPath: outputPlan.planPath,
          boardPath: outputPlan.boardPath,
          boardSeeded: Boolean(outputPlan.boardSeeded),
          workerCount: workersList.length,
          verifierCount: verifiersList.length,
          workerHandles: workersList,
          verifierHandles: verifiersList,
          gitTrailer: outputPlan.gitTrailer,
          truncated: true,
        };
        planJsonStdout = `${JSON.stringify(compactPlanReceipt)}\n`;
      } else {
        planJsonStdout = fullJson;
      }
    }
    if (outputMode === 'toon') {
      return {
        ok: true,
        stdout: emitBoundedToon(toToonFlashmobPlan(outputPlan)),
        data: outputPlan,
      };
    }
    return {
      ok: true,
      stdout: asJson
        ? planJsonStdout
        : `${formatPlanHuman(outputPlan)}${outputPlan.planPath ? `\n  Artifacts: ${outputPlan.planPath} | ${outputPlan.boardPath} (${outputPlan.boardSeeded ? 'seeded' : 'preserved'})` : ''}${outputPlan.modelProfile ? `\n  Model Profile: ${outputPlan.modelProfile.identity.modelId}@${outputPlan.modelProfile.identity.modelVersion} (tier=${outputPlan.modelProfile.identity.tier}, promptWeight=${outputPlan.modelProfile.profile.promptWeight}, boardCeremony=${outputPlan.modelProfile.profile.boardCeremony}, recommendedTopology=${outputPlan.modelProfile.recommendedTopology || 'flashmob-lean'})` : ''}\n`,
      data: outputPlan,
    };
  }

  if (cmd === 'semantic-check') {
    const flags = parseCommandFlags(args, {
      commandName: 'semantic-check',
      booleans: ['--json'],
      values: ['--cwd', '--graph', '--out', '--timeout-ms', '--max-files', '--max-total-bytes', '--max-file-bytes', '--max-depth'],
      numericValues: ['--timeout-ms', '--max-files', '--max-total-bytes', '--max-file-bytes', '--max-depth'],
    });
    const asJson = flags.has('--json');
    const cwd = flags.get('--cwd') || process.cwd();
    const graphPath = flags.get('--graph');
    const outPath = flags.get('--out');
    const timeoutMs = parseOptionalPositiveIntFlag(flags, '--timeout-ms');
    const maxFiles = parseOptionalPositiveIntFlag(flags, '--max-files');
    const maxTotalBytes = parseOptionalPositiveIntFlag(flags, '--max-total-bytes');
    const maxFileBytes = parseOptionalPositiveIntFlag(flags, '--max-file-bytes');
    const maxDepth = parseOptionalPositiveIntFlag(flags, '--max-depth');
    const raw = readStdin();
    if (Buffer.byteLength(raw, 'utf8') > MAX_STDIN_BYTES) {
      throw new Error(`Input exceeds ${MAX_STDIN_BYTES} byte limit`);
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON on stdin: ${err.message}`);
    }
    const plan = resolvePlanInput(parsed, env, 'stdin');
    const report = checkSemanticOverlap(plan, {
      cwd,
      env,
      graphPath,
      outPath,
      timeoutMs,
      maxFiles,
      maxTotalBytes,
      maxFileBytes,
      maxDepth,
      maxBytes: asJson ? MAX_SEMANTIC_OUTPUT_BYTES - 1 : MAX_SEMANTIC_OUTPUT_BYTES,
    });
    return {
      ok: true,
      stdout: asJson ? `${JSON.stringify(report)}\n` : `${formatSemanticReportHuman(report)}\n`,
      data: report,
    };
  }

  if (cmd === 'verify-diff') {
    const flags = parseCommandFlags(args, {
      commandName: 'verify-diff',
      booleans: ['--json'],
      values: ['--handle', '--base', '--cwd', '--plan'],
    });
    const asJson = flags.has('--json');
    const handle = flags.get('--handle');
    if (!handle) {
      throw new Error('Missing required --handle <member|all>');
    }
    const baseRef = flags.get('--base');
    const cwd = flags.get('--cwd') || process.cwd();
    if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
      throw new Error('Invalid --cwd path');
    }
    assertNoAncestorSymlinks(cwd, 'working directory');
    const planPath = flags.get('--plan');

    let raw;
    const sourceLabel = planPath !== undefined ? '--plan' : 'stdin';
    if (planPath !== undefined) {
      if (typeof planPath !== 'string' || !planPath.trim() || planPath.includes('\0')) {
        throw new Error('Invalid --plan path');
      }
      const rawPlanTarget = path.isAbsolute(planPath)
        ? planPath
        : `${path.resolve(cwd)}${path.sep}${planPath}`;
      assertNoAncestorSymlinks(rawPlanTarget, 'plan file');
      const resolvedPlanPath = path.resolve(rawPlanTarget);
      raw = readRegularFileBounded(resolvedPlanPath, MAX_PLAN_BYTES, 'plan file');
    } else {
      raw = readStdin();
      if (Buffer.byteLength(raw, 'utf8') > MAX_STDIN_BYTES) {
        throw new Error(`Input exceeds ${MAX_STDIN_BYTES} byte limit`);
      }
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(`Invalid JSON on ${sourceLabel}: ${err.message}`);
    }
    const plan = resolvePlanInput(parsed, env, sourceLabel);
    const verdict = auditSliceChanges({
      plan,
      handle,
      repoRoot: cwd,
      baseRef,
      maxBytes: asJson ? MAX_SLICE_AUDIT_OUTPUT_BYTES - 1 : MAX_SLICE_AUDIT_OUTPUT_BYTES,
      env,
    });
    return {
      ok: verdict.ok,
      exitCode: verdict.ok ? 0 : 1,
      stdout: asJson ? `${JSON.stringify(verdict)}\n` : `${formatSliceAuditHuman(verdict)}\n`,
      data: verdict,
    };
  }

function resolveBoardWorkspaceRoot(resolvedBoardPath, hasExplicitCwd, resolvedCwd) {
  if (hasExplicitCwd && resolvedCwd) {
    return resolvedCwd;
  }
  const slugDir = path.dirname(resolvedBoardPath);
  const fmDir = path.dirname(slugDir);
  const crewDir = path.dirname(fmDir);
  if (path.basename(fmDir) === 'flashmob' && path.basename(crewDir) === '.crew') {
    return path.dirname(crewDir);
  }
  return path.dirname(resolvedBoardPath);
}

  if (cmd === 'board') {
    const boardHelpText = [
      'Usage:',
      '  crew-flashmob board init --file <board.md> (--plan <plan.json> | --flashmob <slug>) [--cwd <d>] [--json]',
      '  crew-flashmob board validate --file <board.md> [--json]',
      '  crew-flashmob board post --file <board.md> --flashmob <slug> --number <n> --from <handle> --to <handle> [--body <text>] [--json]',
      '  crew-flashmob board audit --file <board.md> [--plan <plan.json>] [--max-rounds <n>] [--harness <id>] [--model <id>] [--cwd <d>] [--no-record] [--json]',
      '  crew-flashmob board feed --file <board.md> --for <handle> [--plan <plan.json>] [--since <n>] [--urgent-only] [--advance-cursor] [--max-bytes <n>] [--graph <p>] [--cwd <d>] [--json] [--format json|toon]',
    ].join('\n');
    if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
      return { ok: true, exitCode: 0, stdout: `${boardHelpText}\n` };
    }
    const sub = args.shift();
    if (
      (sub === 'init' || sub === 'validate' || sub === 'post' || sub === 'audit' || sub === 'feed') &&
      (args.includes('--help') || args.includes('-h'))
    ) {
      return { ok: true, exitCode: 0, stdout: `${boardHelpText}\n` };
    }
    if (sub === 'init') {
      const flags = parseCommandFlags(args, {
        commandName: 'board init',
        booleans: ['--json'],
        values: ['--file', '--plan', '--flashmob', '--cwd'],
      });
      const asJson = flags.has('--json');
      const fileFlag = flags.get('--file');
      const planFlag = flags.get('--plan');
      const flashmobFlag = flags.get('--flashmob');
      if (!fileFlag) throw new Error('Missing required --file <board.md>');
      if (fileFlag.trim().split(/[\\/]+/).includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --file: ${fileFlag}`);
      }
      const explicitCwdFlag = flags.get('--cwd');
      if (explicitCwdFlag !== undefined && explicitCwdFlag.trim().split(/[\\/]+/).includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${explicitCwdFlag}`);
      }
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);
      const enforceContainment = explicitCwdFlag !== undefined;
      const fileTarget = resolveOptionalCwdPath(fileFlag, hasExplicitCwd, rawCwd);
      const resolvedBoard = path.resolve(fileTarget);
      if (enforceContainment) {
        const rel = path.relative(resolvedCwd, resolvedBoard);
        if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          throw new FlashmobError('PathTraversal', `Refusing --file outside working directory: ${fileFlag}`);
        }
      }
      const stopDir = enforceContainment ? resolvedCwd : null;
      assertNoAncestorSymlinks(resolvedBoard, 'board file', stopDir);

      let seededText = null;
      let expectedSlug = flashmobFlag ? String(flashmobFlag).trim() : null;
      if (planFlag !== undefined) {
        if (planFlag.trim().split(/[\\/]+/).includes('..')) {
          throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --plan: ${planFlag}`);
        }
        const planTarget = resolveOptionalCwdPath(planFlag, hasExplicitCwd, rawCwd);
        assertNoAncestorSymlinks(planTarget, 'plan file', stopDir);
        const rawPlan = readRegularFileBounded(path.resolve(planTarget), MAX_PLAN_BYTES, 'plan file', stopDir);
        let parsedPlan;
        try {
          parsedPlan = JSON.parse(rawPlan);
        } catch (err) {
          throw new Error(`Invalid JSON in --plan: ${err.message}`);
        }
        const resolvedPlan = resolveBoardAuditPlanInput(parsedPlan, env, '--plan');
        const slugHint = expectedSlug || (slugOk(path.basename(path.dirname(resolvedBoard))) ? path.basename(path.dirname(resolvedBoard)) : null);
        if (typeof resolvedPlan.board === 'string' && resolvedPlan.board.trim()) {
          const parsedSeed = parseBoard(resolvedPlan.board);
          seededText = resolvedPlan.board;
          expectedSlug = expectedSlug || parsedSeed.flashmob;
        } else if (Array.isArray(resolvedPlan.waves)) {
          const matchingWave = resolvedPlan.waves.find(
            (w) => w && w.plan && typeof w.plan.board === 'string' && (!slugHint || w.flashmob === slugHint || w.plan.name === slugHint)
          );
          if (matchingWave) {
            const parsedSeed = parseBoard(matchingWave.plan.board);
            seededText = matchingWave.plan.board;
            expectedSlug = expectedSlug || parsedSeed.flashmob;
          }
        }
        if (!seededText) {
          const { normalizeAuditPlanInput, selectNormalizedPlanForBoard } = loadBoardAudit();
          const bundle = normalizeAuditPlanInput(resolvedPlan);
          const selected = selectNormalizedPlanForBoard(bundle, slugHint);
          const seedSlug = expectedSlug || (selected && selected.name) || slugHint;
          if (!seedSlug || !slugOk(seedSlug)) {
            throw new FlashmobError('BadName', 'Unable to infer valid flashmob slug from --plan or --file');
          }
          expectedSlug = seedSlug;
          const rosterTokens = (selected && Array.isArray(selected.members) ? selected.members : []).map((m) => {
            const role = typeof m.role === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(m.role) ? m.role : m.kind;
            return ` @${m.handle} ${role}`;
          });
          seededText = appendBoardPost('', seedSlug, 1, 'coordinator', 'all', `Roster:${rosterTokens.join('')}`);
        }
      } else {
        const inferred = expectedSlug || (slugOk(path.basename(path.dirname(resolvedBoard))) ? path.basename(path.dirname(resolvedBoard)) : null);
        if (!inferred || !slugOk(inferred)) {
          throw new FlashmobError('BadName', 'Missing --plan <plan.json> or valid --flashmob <slug>');
        }
        expectedSlug = inferred;
        seededText = appendBoardPost('', expectedSlug, 1, 'coordinator', 'all', 'Roster: @coordinator monitor');
      }

      const { redactBoardText } = loadBoardRedaction();
      const initWorkspaceRoot = resolveBoardWorkspaceRoot(resolvedBoard, hasExplicitCwd, resolvedCwd);
      seededText = redactBoardText(seededText, { cwd: initWorkspaceRoot, env });

      const initResult = withExclusiveLock(
        resolvedBoard,
        () => {
          const existingStat = assertNoAncestorSymlinks(resolvedBoard, 'board file', stopDir);
          if (existingStat) {
            if (!existingStat.isFile()) {
              throw new FlashmobError('BadPath', `Invalid board file: must be a regular file (${fileFlag})`);
            }
            const parsedExisting = parseBoard(readRegularFileBounded(resolvedBoard, MAX_BOARD_BYTES, 'board file', stopDir));
            if (expectedSlug && parsedExisting.flashmob !== expectedSlug) {
              throw new FlashmobError(
                'BoardFlashmob',
                `Existing board belongs to '${parsedExisting.flashmob}', expected '${expectedSlug}'`
              );
            }
            return {
              ok: true,
              created: false,
              idempotent: true,
              flashmob: parsedExisting.flashmob,
              postCount: parsedExisting.posts.length,
              boardPath: enforceContainment ? path.relative(resolvedCwd, resolvedBoard).split(path.sep).join('/') : resolvedBoard,
            };
          }
          writeAtomicNoFollow(resolvedBoard, seededText, 'board file', 0o600, stopDir);
          const parsedSeeded = parseBoard(seededText);
          return {
            ok: true,
            created: true,
            idempotent: false,
            flashmob: parsedSeeded.flashmob,
            postCount: parsedSeeded.posts.length,
            boardPath: enforceContainment ? path.relative(resolvedCwd, resolvedBoard).split(path.sep).join('/') : resolvedBoard,
          };
        },
        { label: 'board file', stopDir }
      );
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson
          ? `${JSON.stringify(initResult)}\n`
          : initResult.created
            ? `Initialized board (${initResult.flashmob}, ${initResult.postCount} post(s)) -> ${initResult.boardPath}\n`
            : `Board already initialized (${initResult.flashmob}, ${initResult.postCount} post(s)) -> ${initResult.boardPath}\n`,
        data: initResult,
      };
    }
    if (sub === 'validate') {
      const flags = parseCommandFlags(args, {
        commandName: 'board validate',
        booleans: ['--json'],
        values: ['--file'],
      });
      const asJson = flags.has('--json');
      const file = flags.get('--file');
      if (!file) throw new Error('Missing required --file <path>');
      assertNoAncestorSymlinks(file, 'board file');
      const resolvedFile = path.resolve(file);
      const parsed = parseBoard(readRegularFileBounded(resolvedFile, MAX_BOARD_BYTES, 'board file'));
      const summary = { ok: true, flashmob: parsed.flashmob, postCount: parsed.posts.length };
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(summary, null, 2)}\n`
          : `Board OK: flashmob=${parsed.flashmob} posts=${parsed.posts.length}\n`,
        data: summary,
      };
    }
    if (sub === 'post') {
      const flags = parseCommandFlags(args, {
        commandName: 'board post',
        booleans: ['--json'],
        values: ['--file', '--flashmob', '--number', '--from', '--to', '--body'],
        allowFreeTextValues: ['--body'],
        numericValues: ['--number'],
      });
      const asJson = flags.has('--json');
      const file = flags.get('--file');
      const flashmob = flags.get('--flashmob');
      const numberRaw = flags.get('--number');
      const from = flags.get('--from');
      const to = flags.get('--to');
      if (!file) throw new Error('Missing required --file <path>');
      if (!flashmob) throw new Error('Missing required --flashmob <slug>');
      if (numberRaw === undefined) throw new Error('Missing required --number <n>');
      if (!/^\d+$/.test(numberRaw)) {
        throw new Error(`Invalid --number "${numberRaw}": expected non-negative integer`);
      }
      const number = Number.parseInt(numberRaw, 10);
      if (!Number.isSafeInteger(number)) {
        throw new Error(`Invalid --number "${numberRaw}": integer out of range`);
      }
      if (!from) throw new Error('Missing required --from <handle>');
      if (!to) throw new Error('Missing required --to <handle>');

      // Fail closed on symlink/non-regular/oversized targets before reading stdin or acquiring lock.
      const preStat = assertNoAncestorSymlinks(file, 'board file');
      if (preStat) {
        if (!preStat.isFile()) {
          throw new Error(`Invalid board file: must be a regular file (${file})`);
        }
        if (preStat.size > MAX_BOARD_BYTES) {
          throw new Error(
            `Invalid board file: size ${preStat.size} bytes exceeds ${MAX_BOARD_BYTES} byte limit (${file})`
          );
        }
      }

      // Read stdin before acquiring the exclusive file lock so slow pipes never stall concurrent writers.
      let body = flags.get('--body');
      if (body === undefined) {
        body = readStdin(MAX_STDIN_BYTES);
        if (typeof body !== 'string') {
          throw new Error('Invalid board post body: expected UTF-8 string');
        }
        if (Buffer.byteLength(body, 'utf8') > MAX_STDIN_BYTES) {
          throw new Error(`Input exceeds ${MAX_STDIN_BYTES} byte limit`);
        }
      }
      const { redactGovernanceText } = loadBoardRedaction();
      const resolvedPostBoardPath = path.resolve(file);
      const postWorkspaceRoot = resolveBoardWorkspaceRoot(
        resolvedPostBoardPath,
        false,
        io.cwd ? path.resolve(io.cwd) : null
      );
      body = redactGovernanceText(body, { cwd: postWorkspaceRoot, env });
      // Validate stateless post fields before locking so invalid calls never create parent dirs or contend on .lock.
      validateBoardPostInput(flashmob, number, from, to, body);

      let updatedBoardText = '';
      withExclusiveLock(
        file,
        () => {
          const existingStat = assertNoAncestorSymlinks(file, 'board file');
          // readRegularFileBounded re-checks lstatSync (isFile() && size <= MAX_BOARD_BYTES) + O_NOFOLLOW inside the lock.
          const existing = existingStat
            ? readRegularFileBounded(file, MAX_BOARD_BYTES, 'board file')
            : '';
          const updated = appendBoardPost(existing, flashmob, number, from, to, body);
          if (Buffer.byteLength(updated, 'utf8') > MAX_BOARD_BYTES) {
            throw new Error(
              `Invalid board file: updated content exceeds ${MAX_BOARD_BYTES} byte limit (${file})`
            );
          }
          writeAtomicNoFollow(file, updated, 'board file', 0o600);
          updatedBoardText = updated;
        },
        { label: 'board file' }
      );
      if (
        updatedBoardText &&
        (
          body.includes('FINDING') ||
          body.includes('LESSON') ||
          body.includes('TURN_CAP_HIT') ||
          /\b(approved|approve|pass|passed|ship|lgtm|verified|merge|reject|rejected|fail|failed|pushback|changes|blocked|nack)\b/i.test(body)
        )
      ) {
        try {
          const resolvedBoardPath = path.resolve(file);
          const telemetryCwd = resolveBoardWorkspaceRoot(resolvedBoardPath, false, path.resolve(io.cwd || process.cwd()));
          let siblingPlan;
          const siblingPlanPath = path.join(path.dirname(resolvedBoardPath), 'plan.json');
          try {
            assertNoAncestorSymlinks(siblingPlanPath, 'plan file', path.dirname(resolvedBoardPath));
            const pSt = assertNotSymlinkIfExists(siblingPlanPath, 'plan file');
            if (pSt && pSt.isFile() && pSt.size > 0 && pSt.size <= MAX_PLAN_BYTES) {
              siblingPlan = JSON.parse(readRegularFileBounded(siblingPlanPath, MAX_PLAN_BYTES, 'plan file', path.dirname(resolvedBoardPath)));
            }
          } catch {
            siblingPlan = undefined;
          }
          const { recordLiveFlashmobFromBoard } = loadHqTelemetry();
          recordLiveFlashmobFromBoard({
            boardText: updatedBoardText,
            boardPath: resolvedBoardPath,
            plan: siblingPlan,
            flashmobSlug: flashmob,
            cwd: telemetryCwd,
            env,
            settleMode: 'live',
            recordWins: true,
            recordLessons: true,
          });
        } catch {
          // Fail-open: board post must never fail on local telemetry harvesting
        }
      }
      const result = { ok: true, file, flashmob, number, from, to };
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(result, null, 2)}\n` : `Posted #${number} (${from} -> ${to}) to ${file}\n`,
        data: result,
      };
    }
    if (sub === 'audit') {
      const flags = parseCommandFlags(args, {
        commandName: 'board audit',
        booleans: ['--json', '--no-record'],
        values: ['--file', '--plan', '--max-rounds', '--harness', '--model', '--cwd'],
        numericValues: ['--max-rounds'],
      });
      const asJson = flags.has('--json');
      const noRecord = flags.has('--no-record');
      const harnessFlag = flags.get('--harness');
      const modelFlag = flags.get('--model');
      const fileFlag = flags.get('--file');
      if (!fileFlag) {
        throw new Error('Missing required --file <path>');
      }
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);

      const fileTarget = resolveOptionalCwdPath(fileFlag, hasExplicitCwd, rawCwd);
      assertNoAncestorSymlinks(fileTarget, 'board file');
      const resolvedBoardPath = path.resolve(fileTarget);
      const boardText = readRegularFileBounded(resolvedBoardPath, MAX_BOARD_BYTES, 'board file');

      const planFlag = flags.get('--plan');
      let plan;
      if (planFlag !== undefined) {
        const planTarget = resolveOptionalCwdPath(planFlag, hasExplicitCwd, rawCwd);
        assertNoAncestorSymlinks(planTarget, 'plan file');
        const rawPlan = readRegularFileBounded(path.resolve(planTarget), MAX_PLAN_BYTES, 'plan file');
        let parsedPlan;
        try {
          parsedPlan = JSON.parse(rawPlan);
        } catch (err) {
          throw new Error(`Invalid JSON in --plan: ${err.message}`);
        }
        plan = resolveBoardAuditPlanInput(parsedPlan, env, '--plan');
      }

      const maxRoundsRaw = flags.get('--max-rounds');
      let maxReviewRounds;
      if (maxRoundsRaw !== undefined) {
        if (!/^\d+$/.test(maxRoundsRaw)) {
          throw new Error(`Invalid --max-rounds "${maxRoundsRaw}": expected integer between 0 and 100`);
        }
        maxReviewRounds = Number.parseInt(maxRoundsRaw, 10);
        if (!Number.isSafeInteger(maxReviewRounds) || maxReviewRounds < 0 || maxReviewRounds > 100) {
          throw new Error(`Invalid --max-rounds "${maxRoundsRaw}": expected integer between 0 and 100`);
        }
      }

      const { MAX_BOARD_AUDIT_OUTPUT_BYTES, auditBoard } = loadBoardAudit();
      const report = auditBoard({
        boardText,
        plan,
        maxReviewRounds,
        maxBytes: asJson ? MAX_BOARD_AUDIT_OUTPUT_BYTES - 1 : MAX_BOARD_AUDIT_OUTPUT_BYTES,
      });
      if (!noRecord) {
        try {
          const { recordLiveFlashmobFromBoard } = loadHqTelemetry();
          const telemetryCwd = resolveBoardWorkspaceRoot(resolvedBoardPath, hasExplicitCwd, resolvedCwd);
          recordLiveFlashmobFromBoard({
            boardText,
            boardPath: resolvedBoardPath,
            plan,
            flashmobSlug: report.flashmob || '',
            auditReport: report,
            harness: harnessFlag || undefined,
            modelId: modelFlag || undefined,
            cwd: telemetryCwd,
            env,
            settleMode: 'audit',
          });
        } catch {
          // Fail-open: board audit verdict & exit code must never break on telemetry recording
        }
      }
      return {
        ok: report.readyToLand,
        exitCode: report.readyToLand ? 0 : 1,
        stdout: asJson ? `${JSON.stringify(report)}\n` : `${formatBoardAuditHuman(report)}\n`,
        data: report,
      };
    }
    if (sub === 'feed') {
      const flags = parseCommandFlags(args, {
        commandName: 'board feed',
        booleans: ['--json', '--toon', '--urgent-only', '--advance-cursor'],
        values: ['--format', '--file', '--for', '--plan', '--since', '--max-bytes', '--graph', '--active-agents', '--cwd'],
        numericValues: ['--since', '--max-bytes', '--active-agents'],
      });
      const outputMode = resolveCliOutputMode(flags);
      const asJson = outputMode === 'json';
      const urgentOnly = flags.has('--urgent-only');
      const advanceCursor = flags.has('--advance-cursor');
      const fileFlag = flags.get('--file');
      if (!fileFlag) {
        throw new Error('Missing required --file <board.md>');
      }
      const forHandle = flags.get('--for');
      if (!forHandle) {
        throw new Error('Missing required --for <handle>');
      }

      const { hasExplicitCwd, rawCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);

      const planFlag = flags.get('--plan');
      let plan;
      if (planFlag !== undefined) {
        const planTarget = resolveOptionalCwdPath(planFlag, hasExplicitCwd, rawCwd);
        assertNoAncestorSymlinks(planTarget, 'plan file');
        const rawPlan = readRegularFileBounded(path.resolve(planTarget), MAX_PLAN_BYTES, 'plan file');
        let parsedPlan;
        try {
          parsedPlan = JSON.parse(rawPlan);
        } catch (err) {
          throw new Error(`Invalid JSON in --plan: ${err.message}`);
        }
        plan = resolveBoardAuditPlanInput(parsedPlan, env, '--plan');
      }

      const sinceRaw = flags.get('--since');
      let sincePost;
      if (sinceRaw !== undefined) {
        if (!/^\d+$/.test(sinceRaw)) {
          throw new Error(`Invalid --since "${sinceRaw}": expected non-negative integer`);
        }
        sincePost = Number.parseInt(sinceRaw, 10);
        if (!Number.isSafeInteger(sincePost) || sincePost < 0) {
          throw new Error(`Invalid --since "${sinceRaw}": expected non-negative integer`);
        }
      }

      const {
        DEFAULT_FEED_MAX_BYTES,
        MAX_FEED_CLI_OUTPUT_BYTES,
        buildAgentFeed,
        formatBoardFeedToon,
        formatBoardFeedHuman,
      } = loadBoardFeed();

      const maxBytesRaw = flags.get('--max-bytes');
      let requestedMaxBytes = DEFAULT_FEED_MAX_BYTES;
      if (maxBytesRaw !== undefined) {
        if (!/^\d+$/.test(maxBytesRaw)) {
          throw new Error(
            `Invalid --max-bytes "${maxBytesRaw}": expected integer between 256 and ${MAX_FEED_CLI_OUTPUT_BYTES}`
          );
        }
        requestedMaxBytes = Number.parseInt(maxBytesRaw, 10);
        if (
          !Number.isSafeInteger(requestedMaxBytes) ||
          requestedMaxBytes < 256 ||
          requestedMaxBytes > MAX_FEED_CLI_OUTPUT_BYTES
        ) {
          throw new Error(
            `Invalid --max-bytes "${maxBytesRaw}": expected integer between 256 and ${MAX_FEED_CLI_OUTPUT_BYTES}`
          );
        }
      }

      const activeAgentsRaw = flags.get('--active-agents');
      let activeAgentCount;
      if (activeAgentsRaw !== undefined) {
        if (!/^\d+$/.test(activeAgentsRaw)) {
          throw new Error(`Invalid --active-agents "${activeAgentsRaw}": expected positive integer`);
        }
        activeAgentCount = Number.parseInt(activeAgentsRaw, 10);
        if (!Number.isSafeInteger(activeAgentCount) || activeAgentCount < 1) {
          throw new Error(`Invalid --active-agents "${activeAgentsRaw}": expected positive integer`);
        }
      }

      const toonBodyMaxBytes = Math.min(requestedMaxBytes - 1, MAX_FEED_CLI_OUTPUT_BYTES - 1);
      const effectiveMaxBytes =
        outputMode === 'toon'
          ? toonBodyMaxBytes
          : asJson
            ? Math.min(requestedMaxBytes, MAX_FEED_CLI_OUTPUT_BYTES - 1)
            : requestedMaxBytes;

      const feed = buildAgentFeed({
        boardPath: fileFlag,
        plan,
        handle: forHandle,
        sincePost,
        urgentOnly,
        advanceCursor,
        maxBytes: effectiveMaxBytes,
        graphPath: flags.get('--graph'),
        activeAgentCount,
        cwd: hasExplicitCwd ? rawCwd : undefined,
        ...(outputMode === 'toon' ? { format: 'toon' } : {}),
      });

      const stdout =
        outputMode === 'toon'
          ? `${formatBoardFeedToon(feed, toonBodyMaxBytes)}\n`
          : asJson
            ? `${JSON.stringify(feed)}\n`
            : formatBoardFeedHuman(feed);

      return {
        ok: true,
        exitCode: 0,
        stdout,
        data: feed,
      };
    }
    throw new Error(`Unknown board subcommand: ${sub || '(missing)'}`);
  }

  if (cmd === 'wave') {
    const waveHelpText = [
      'Usage:',
      '  crew-flashmob wave init --file <board.md> (--plan <plan.json> | --flashmob <slug>) [--cwd <d>] [--json]',
      '  crew-flashmob wave ingest-output --file <board.md> --plan <plan.json> --from <handle> [--to <handle>] [--body <text> | stdin] [--cwd <d>] [--json]',
      '  crew-flashmob wave next --file <board.md> --plan <plan.json> [--max-rounds <n>] [--spark auto|on|off] [--cwd <d>] [--json]',
    ].join('\n');
    if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
      return { ok: true, exitCode: 0, stdout: `${waveHelpText}\n` };
    }
    const sub = args.shift();
    if ((sub === 'init' || sub === 'ingest-output' || sub === 'next') && args.includes('--help')) {
      return { ok: true, exitCode: 0, stdout: `${waveHelpText}\n` };
    }
    if ((sub === 'init' || sub === 'ingest-output' || sub === 'next') && args.includes('-h')) {
      return { ok: true, exitCode: 0, stdout: `${waveHelpText}\n` };
    }
    if (sub === 'init') {
      return runCli(['board', 'init', ...args], io);
    }
    const assertSafeWaveCliPath = (rawPath, label, resolvedCwd, enforceContainment) => {
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
        throw new Error(`Invalid ${label}`);
      }
      const segments = rawPath.trim().split(/[\\/]+/);
      if (segments.includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in ${label}: ${rawPath}`);
      }
      if (enforceContainment && resolvedCwd) {
        const abs = path.isAbsolute(rawPath.trim())
          ? path.resolve(rawPath.trim())
          : path.resolve(resolvedCwd, rawPath.trim());
        const rel = path.relative(resolvedCwd, abs);
        if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
          throw new FlashmobError(
            'PathTraversal',
            `Refusing ${label} outside working directory (${resolvedCwd}): ${rawPath}`
          );
        }
      }
    };

    if (sub === 'ingest-output') {
      const flags = parseCommandFlags(args, {
        commandName: 'wave ingest-output',
        booleans: ['--json', '--record-live'],
        values: ['--file', '--plan', '--from', '--to', '--body', '--harness', '--model', '--cwd'],
        allowFreeTextValues: ['--body'],
      });
      const asJson = flags.has('--json');
      const recordLive = flags.has('--record-live');
      const fileFlag = flags.get('--file');
      const planFlag = flags.get('--plan');
      const from = flags.get('--from');
      const to = flags.get('--to');
      const harnessFlag = flags.get('--harness');
      const modelFlag = flags.get('--model');
      if (!fileFlag) throw new Error('Missing required --file <board.md>');
      if (!planFlag) throw new Error('Missing required --plan <plan.json>');
      if (!from) throw new Error('Missing required --from <handle>');

      const explicitCwdFlag = flags.get('--cwd');
      if (explicitCwdFlag !== undefined && explicitCwdFlag.trim().split(/[\\/]+/).includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${explicitCwdFlag}`);
      }
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);
      const enforceContainment = explicitCwdFlag !== undefined;

      assertSafeWaveCliPath(fileFlag, '--file', resolvedCwd, enforceContainment);
      assertSafeWaveCliPath(planFlag, '--plan', resolvedCwd, enforceContainment);

      const fileTarget = resolveOptionalCwdPath(fileFlag, hasExplicitCwd, rawCwd);
      const planTarget = resolveOptionalCwdPath(planFlag, hasExplicitCwd, rawCwd);

      // Fail closed on symlinked board/plan paths before reading stdin or acquiring lock.
      assertNoAncestorSymlinks(fileTarget, 'board file');
      assertNoAncestorSymlinks(planTarget, 'plan file');
      const rawPlan = readRegularFileBounded(path.resolve(planTarget), MAX_PLAN_BYTES, 'plan file');
      let parsedPlan;
      try {
        parsedPlan = JSON.parse(rawPlan);
      } catch (err) {
        throw new Error(`Invalid JSON in --plan: ${err.message}`);
      }
      const plan = resolveBoardAuditPlanInput(parsedPlan, env, '--plan');

      let body = flags.get('--body');
      if (body === undefined) {
        body = readStdin(MAX_STDIN_BYTES);
        if (typeof body !== 'string') {
          throw new Error('Invalid board post body: expected UTF-8 string');
        }
        if (Buffer.byteLength(body, 'utf8') > MAX_STDIN_BYTES) {
          throw new Error(`Input exceeds ${MAX_STDIN_BYTES} byte limit`);
        }
      }

      const { MAX_WAVE_CLI_OUTPUT_BYTES, ingestWorkerOutput } = loadWaveDriver();
      const result = ingestWorkerOutput({
        boardPath: fileTarget,
        plan,
        from,
        to,
        body,
        cwd: enforceContainment ? resolvedCwd : undefined,
      });

      // Fail-open auto-recording of deduplicated verifier wave_events on verdict posts,
      // durable lessons on LESSON/FINDING/TURN_CAP_HIT/rejection posts,
      // and full model_runs + wins.jsonl live settlement when --record-live is passed.
      try {
        const {
          classifyVerdictPostBody,
          extractBoardLiveTelemetry,
          recordLiveFlashmobFromBoard,
        } = loadHqTelemetry();
        const verdictKind = classifyVerdictPostBody(body);
        const hasLessonSignal =
          body.includes('LESSON') ||
          body.includes('FINDING') ||
          body.includes('TURN_CAP_HIT');
        if (verdictKind !== null || hasLessonSignal) {
          const resolvedBoardPath = path.resolve(fileTarget);
          const updatedBoardText = readRegularFileBounded(resolvedBoardPath, MAX_BOARD_BYTES, 'board file');
          const { resolveCanonicalRepoRoot, extractLessonsFromBoard, recordLessons } = loadLessonsStore();
          const telemetryCwd = resolveCanonicalRepoRoot(resolveBoardWorkspaceRoot(resolvedBoardPath, hasExplicitCwd, resolvedCwd));
          if (recordLive && verdictKind !== null) {
            recordLiveFlashmobFromBoard({
              boardText: updatedBoardText,
              boardPath: resolvedBoardPath,
              plan,
              harness: harnessFlag || undefined,
              modelId: modelFlag || undefined,
              cwd: telemetryCwd,
              env,
              settleMode: 'live',
              recordWins: true,
              recordLessons: true,
            });
          } else {
            if (verdictKind !== null) {
              const extracted = extractBoardLiveTelemetry({
                boardText: updatedBoardText,
                plan,
                harness: harnessFlag || undefined,
                modelId: modelFlag || undefined,
                cwd: telemetryCwd,
                env,
              });
              if (extracted.waveEvents.length > 0) {
                const { recordWaveEventsDeduplicated } = loadWaveTelemetry();
                recordWaveEventsDeduplicated(extracted.waveEvents, {
                  cwd: telemetryCwd,
                  env,
                });
              }
            }
            if (hasLessonSignal || verdictKind === 'reject') {
              const harvestedLessons = extractLessonsFromBoard({
                boardText: updatedBoardText,
                boardPath: resolvedBoardPath,
                plan,
                flashmobSlug: (plan && plan.name) || '',
                cwd: telemetryCwd,
              });
              if (harvestedLessons.length > 0) {
                recordLessons(harvestedLessons, {
                  cwd: telemetryCwd,
                  env,
                  scope: 'both',
                  flashmobSlug: (plan && plan.name) || '',
                });
              }
            }
          }
        }
      } catch {
        // Fail-open: never block wave ingest-output on local telemetry write errors
      }

      if (asJson) {
        const jsonStdout = `${JSON.stringify(result)}\n`;
        if (Buffer.byteLength(jsonStdout, 'utf8') > MAX_WAVE_CLI_OUTPUT_BYTES) {
          throw new Error(`wave ingest-output JSON exceeds ${MAX_WAVE_CLI_OUTPUT_BYTES} byte limit`);
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: jsonStdout,
          data: result,
        };
      }

      const humanLine = result.appended
        ? `Ingested post #${result.postNumber} (@${from}${to ? ` -> @${to}` : ''}) -> ${result.boardPath} [${result.digest.slice(0, 12)}]\n`
        : `Duplicate suppressed (existing post #${result.postNumber}, @${from}) -> ${result.boardPath} [${result.digest.slice(0, 12)}]\n`;
      return {
        ok: true,
        exitCode: 0,
        stdout: humanLine,
        data: result,
      };
    }

    if (sub === 'next') {
      const flags = parseCommandFlags(args, {
        commandName: 'wave next',
        booleans: ['--json', '--no-canary', '--canary-verified', '--gate-passed'],
        values: [
          '--file',
          '--plan',
          '--max-rounds',
          '--cwd',
          '--harness',
          '--claims',
          '--repair-max-turns',
          '--repair-max-usd',
          '--repair-max-wall-sec',
          '--repair-targets',
          '--failed-checks',
          '--spark',
          '--scale-mode',
          '--active-concurrency',
        ],
        numericValues: ['--max-rounds', '--active-concurrency'],
      });
      const asJson = flags.has('--json');
      const noCanary = flags.has('--no-canary');
      const canaryVerified = flags.has('--canary-verified');
      const gatePassed = flags.has('--gate-passed');
      const fileFlag = flags.get('--file');
      const planFlag = flags.get('--plan');
      const harnessFlag = flags.get('--harness');
      const claimsFlag = flags.get('--claims');
      if (!fileFlag) throw new Error('Missing required --file <board.md>');
      if (!planFlag) throw new Error('Missing required --plan <plan.json>');

      const explicitCwdFlag = flags.get('--cwd');
      if (explicitCwdFlag !== undefined && explicitCwdFlag.trim().split(/[\\/]+/).includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${explicitCwdFlag}`);
      }
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);
      const enforceContainment = explicitCwdFlag !== undefined;

      assertSafeWaveCliPath(fileFlag, '--file', resolvedCwd, enforceContainment);
      assertSafeWaveCliPath(planFlag, '--plan', resolvedCwd, enforceContainment);
      if (claimsFlag !== undefined) {
        assertSafeWaveCliPath(claimsFlag, '--claims', resolvedCwd, enforceContainment);
      }

      const fileTarget = resolveOptionalCwdPath(fileFlag, hasExplicitCwd, rawCwd);
      const planTarget = resolveOptionalCwdPath(planFlag, hasExplicitCwd, rawCwd);
      const claimsTarget =
        claimsFlag !== undefined ? resolveOptionalCwdPath(claimsFlag, hasExplicitCwd, rawCwd) : undefined;

      assertNoAncestorSymlinks(fileTarget, 'board file');
      assertNoAncestorSymlinks(planTarget, 'plan file');
      if (claimsTarget !== undefined) {
        assertNoAncestorSymlinks(claimsTarget, 'claims ledger');
      }
      const rawPlan = readRegularFileBounded(path.resolve(planTarget), MAX_PLAN_BYTES, 'plan file');
      let parsedPlan;
      try {
        parsedPlan = JSON.parse(rawPlan);
      } catch (err) {
        throw new Error(`Invalid JSON in --plan: ${err.message}`);
      }
      const plan = resolveBoardAuditPlanInput(parsedPlan, env, '--plan');

      const maxRoundsRaw = flags.get('--max-rounds');
      let maxReviewRounds;
      if (maxRoundsRaw !== undefined) {
        if (!/^\d+$/.test(maxRoundsRaw)) {
          throw new Error(`Invalid --max-rounds "${maxRoundsRaw}": expected integer between 0 and 100`);
        }
        maxReviewRounds = Number.parseInt(maxRoundsRaw, 10);
        if (!Number.isSafeInteger(maxReviewRounds) || maxReviewRounds < 0 || maxReviewRounds > 100) {
          throw new Error(`Invalid --max-rounds "${maxRoundsRaw}": expected integer between 0 and 100`);
        }
      }

      const repairTurnsRaw = flags.get('--repair-max-turns');
      const repairUsdRaw = flags.get('--repair-max-usd');
      const repairWallRaw = flags.get('--repair-max-wall-sec');
      const repairTargetsRaw = flags.get('--repair-targets');
      const failedChecksRaw = flags.get('--failed-checks');
      let repairBudget;
      if (
        repairTurnsRaw !== undefined ||
        repairUsdRaw !== undefined ||
        repairWallRaw !== undefined ||
        repairTargetsRaw !== undefined
      ) {
        const { DEFAULT_REPAIR_WAVE_BUDGET } = loadTurnCapControl();
        const parseFiniteNumberFlag = (rawVal, defaultVal) => {
          if (rawVal === undefined) return defaultVal;
          const s = String(rawVal).trim();
          if (!s) return NaN;
          return Number(s);
        };
        const targetIds =
          repairTargetsRaw !== undefined
            ? String(repairTargetsRaw)
                .split(',')
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
        repairBudget = {
          maxTurns: parseFiniteNumberFlag(repairTurnsRaw, DEFAULT_REPAIR_WAVE_BUDGET.maxTurns),
          maxUsd: parseFiniteNumberFlag(repairUsdRaw, DEFAULT_REPAIR_WAVE_BUDGET.maxUsd),
          maxWallSec: parseFiniteNumberFlag(repairWallRaw, DEFAULT_REPAIR_WAVE_BUDGET.maxWallSec),
          targetIds,
        };
      }
      const failedChecks =
        failedChecksRaw !== undefined
          ? String(failedChecksRaw)
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean)
          : undefined;

      const waveSparkMode = parseOptionalSparkFlag(flags.get('--spark'));
      const waveScaleMode = flags.get('--scale-mode') ?? undefined;
      const waveActiveConcRaw = flags.get('--active-concurrency');
      const waveActiveConcurrency =
        waveActiveConcRaw !== undefined && /^\d+$/.test(String(waveActiveConcRaw).trim())
          ? Number.parseInt(String(waveActiveConcRaw).trim(), 10)
          : undefined;
      const {
        MAX_WAVE_NEXT_OUTPUT_BYTES,
        MAX_WAVE_CLI_OUTPUT_BYTES,
        computeWaveNextAction,
      } = loadWaveDriver();
      const report = computeWaveNextAction({
        boardPath: fileTarget,
        plan,
        planPath: planFlag,
        cwd: enforceContainment ? resolvedCwd : undefined,
        maxReviewRounds,
        noCanary,
        canaryVerified,
        gatePassed,
        harness: harnessFlag,
        claimsPath: claimsTarget,
        repairBudget,
        failedChecks,
        spark: waveSparkMode,
        ...(waveScaleMode ? { schedulingMode: waveScaleMode } : {}),
        ...(waveActiveConcurrency !== undefined ? { activeConcurrency: waveActiveConcurrency } : {}),
        env: waveSparkMode ? { ...env, CREW_MICROSPARK: waveSparkMode === 'off' ? '' : waveSparkMode } : env,
        maxBytes: asJson ? MAX_WAVE_NEXT_OUTPUT_BYTES - 1 : MAX_WAVE_NEXT_OUTPUT_BYTES,
      });

      // Fail-open auto-recording of live telemetry, wins, and lessons when wave completes or records verdicts
      if (report && (report.state === 'ready_to_land' || report.state === 'repair_wave' || report.state === 'failed')) {
        try {
          const resolvedBoardPath = path.resolve(fileTarget);
          const updatedBoardText = readRegularFileBounded(resolvedBoardPath, MAX_BOARD_BYTES, 'board file');
          const telemetryCwd = resolveBoardWorkspaceRoot(resolvedBoardPath, hasExplicitCwd, resolvedCwd);
          const { recordLiveFlashmobFromBoard } = loadHqTelemetry();
          recordLiveFlashmobFromBoard({
            boardText: updatedBoardText,
            boardPath: resolvedBoardPath,
            plan,
            harness: harnessFlag || undefined,
            cwd: telemetryCwd,
            env,
            settleMode: report.state === 'ready_to_land' ? 'audit' : 'live',
            recordWins: true,
            recordLessons: true,
          });
        } catch {
          // Fail-open: never break wave next on local telemetry write errors
        }
      }

      const isHealthyState = report.state !== 'board_error';
      if (asJson) {
        const jsonStdout = `${JSON.stringify(report)}\n`;
        if (Buffer.byteLength(jsonStdout, 'utf8') > MAX_WAVE_CLI_OUTPUT_BYTES) {
          throw new Error(`wave next JSON exceeds ${MAX_WAVE_CLI_OUTPUT_BYTES} byte limit`);
        }
        return {
          ok: isHealthyState,
          exitCode: isHealthyState ? 0 : 1,
          stdout: jsonStdout,
          data: report,
        };
      }

      return {
        ok: isHealthyState,
        exitCode: isHealthyState ? 0 : 1,
        stdout: `${formatWaveNextHuman(report)}\n`,
        data: report,
      };
    }

    throw new Error(`Unknown wave subcommand: ${sub || '(missing)'} (expected ingest-output or next)`);
  }

  if (cmd === 'claims') {
    const claimsHelpText = [
      'Usage:',
      '  crew-flashmob claims init --file <claims.md> [--flashmob <slug>] [--cwd <d>] [--json]',
      '  crew-flashmob claims claim --file <claims.md> --id <id> --author <h> --severity <critical|high|medium|low> --location <loc> --evidence <text> [--title <text>] [--flashmob <slug>] [--cwd <d>] [--json]',
      '  crew-flashmob claims confirm --file <claims.md> --id <id> --by <h> [--evidence <text>] [--cwd <d>] [--json]',
      '  crew-flashmob claims dispute --file <claims.md> --id <id> --by <h> [--reason <text>] [--cwd <d>] [--json]',
      '  crew-flashmob claims list --file <claims.md> [--cwd <d>] [--json] [--format json|toon]',
      '  crew-flashmob claims summary --file <claims.md> [--cwd <d>] [--json] [--format json|toon]',
    ].join('\n');
    if (args.length === 0 || (args.length === 1 && (args[0] === '-h' || args[0] === '--help' || args[0] === 'help'))) {
      return { ok: true, exitCode: 0, stdout: `${claimsHelpText}\n` };
    }
    const sub = args.shift();
    if (args.includes('-h') || args.includes('--help')) {
      return { ok: true, exitCode: 0, stdout: `${claimsHelpText}\n` };
    }
    const {
      MAX_CLAIMS_CLI_OUTPUT_BYTES,
      capClaimsOutput,
      initClaimsLedger,
      recordClaim,
      confirmClaim,
      disputeClaim,
      summarizeClaimsLedger,
    } = loadClaimLedger();

    const formatClaimsReply = (result, asJson, humanLine) => {
      const capped = capClaimsOutput(result, MAX_CLAIMS_CLI_OUTPUT_BYTES);
      if (asJson) {
        const jsonStdout = `${JSON.stringify(capped)}\n`;
        if (Buffer.byteLength(jsonStdout, 'utf8') > MAX_CLAIMS_CLI_OUTPUT_BYTES) {
          throw new Error(`claims ${sub} JSON exceeds ${MAX_CLAIMS_CLI_OUTPUT_BYTES} byte limit`);
        }
        return { ok: true, exitCode: 0, stdout: jsonStdout, data: capped };
      }
      return { ok: true, exitCode: 0, stdout: `${humanLine}\n`, data: capped };
    };

    if (sub === 'init') {
      const flags = parseCommandFlags(args, {
        commandName: 'claims init',
        booleans: ['--json'],
        values: ['--file', '--flashmob', '--cwd'],
      });
      const asJson = flags.has('--json');
      const fileFlag = flags.get('--file');
      if (!fileFlag) throw new Error('Missing required --file <claims.md>');
      const explicitCwdFlag = flags.get('--cwd');
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);
      const enforceContainment = explicitCwdFlag !== undefined;
      const fileTarget = resolveOptionalCwdPath(fileFlag, hasExplicitCwd, rawCwd);
      const res = initClaimsLedger({
        filePath: fileTarget,
        flashmob: flags.get('--flashmob'),
        cwd: enforceContainment ? resolvedCwd : undefined,
      });
      return formatClaimsReply(
        res,
        asJson,
        res.created
          ? `Initialized claims ledger (${res.flashmob}) -> ${res.filePath}`
          : `Claims ledger already initialized (${res.flashmob}) -> ${res.filePath}`
      );
    }

    if (sub === 'claim') {
      const flags = parseCommandFlags(args, {
        commandName: 'claims claim',
        booleans: ['--json'],
        values: ['--file', '--flashmob', '--id', '--author', '--by', '--severity', '--title', '--location', '--evidence', '--cwd'],
        allowFreeTextValues: ['--title', '--location', '--evidence'],
      });
      const asJson = flags.has('--json');
      const fileFlag = flags.get('--file');
      const id = flags.get('--id');
      const author = flags.get('--author') !== undefined ? flags.get('--author') : flags.get('--by');
      if (!fileFlag) throw new Error('Missing required --file <claims.md>');
      if (!id) throw new Error('Missing required --id <claim-id>');
      if (!author) throw new Error('Missing required --author <handle>');
      const explicitCwdFlag = flags.get('--cwd');
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);
      const enforceContainment = explicitCwdFlag !== undefined;
      const fileTarget = resolveOptionalCwdPath(fileFlag, hasExplicitCwd, rawCwd);
      const res = recordClaim({
        filePath: fileTarget,
        flashmob: flags.get('--flashmob'),
        id,
        author,
        severity: flags.get('--severity') || 'medium',
        title: flags.get('--title'),
        location: flags.get('--location'),
        evidence: flags.get('--evidence'),
        cwd: enforceContainment ? resolvedCwd : undefined,
        env,
      });
      return formatClaimsReply(
        res,
        asJson,
        res.appended
          ? `Recorded claim ${res.claim.id} [${res.claim.severity}] by @${res.claim.author} -> ${res.filePath}`
          : `Idempotent claim ${res.claim.id} unchanged -> ${res.filePath}`
      );
    }

    if (sub === 'confirm') {
      const flags = parseCommandFlags(args, {
        commandName: 'claims confirm',
        booleans: ['--json'],
        values: ['--file', '--id', '--by', '--confirmer', '--evidence', '--cwd'],
        allowFreeTextValues: ['--evidence'],
      });
      const asJson = flags.has('--json');
      const fileFlag = flags.get('--file');
      const id = flags.get('--id');
      const by = flags.get('--by') !== undefined ? flags.get('--by') : flags.get('--confirmer');
      if (!fileFlag) throw new Error('Missing required --file <claims.md>');
      if (!id) throw new Error('Missing required --id <claim-id>');
      if (!by) throw new Error('Missing required --by <handle>');
      const explicitCwdFlag = flags.get('--cwd');
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);
      const enforceContainment = explicitCwdFlag !== undefined;
      const fileTarget = resolveOptionalCwdPath(fileFlag, hasExplicitCwd, rawCwd);
      const res = confirmClaim({
        filePath: fileTarget,
        id,
        by,
        evidence: flags.get('--evidence') || 'Confirmed',
        cwd: enforceContainment ? resolvedCwd : undefined,
        env,
      });
      return formatClaimsReply(
        res,
        asJson,
        res.appended
          ? `Confirmed claim ${res.claim.id} by @${by} -> ${res.filePath}`
          : `Idempotent confirmation for ${res.claim.id} unchanged -> ${res.filePath}`
      );
    }

    if (sub === 'dispute') {
      const flags = parseCommandFlags(args, {
        commandName: 'claims dispute',
        booleans: ['--json'],
        values: ['--file', '--id', '--by', '--disputer', '--reason', '--evidence', '--cwd'],
        allowFreeTextValues: ['--reason', '--evidence'],
      });
      const asJson = flags.has('--json');
      const fileFlag = flags.get('--file');
      const id = flags.get('--id');
      const by = flags.get('--by') !== undefined ? flags.get('--by') : flags.get('--disputer');
      if (!fileFlag) throw new Error('Missing required --file <claims.md>');
      if (!id) throw new Error('Missing required --id <claim-id>');
      if (!by) throw new Error('Missing required --by <handle>');
      const explicitCwdFlag = flags.get('--cwd');
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);
      const enforceContainment = explicitCwdFlag !== undefined;
      const fileTarget = resolveOptionalCwdPath(fileFlag, hasExplicitCwd, rawCwd);
      const res = disputeClaim({
        filePath: fileTarget,
        id,
        by,
        reason: flags.get('--reason') || flags.get('--evidence') || 'Disputed',
        cwd: enforceContainment ? resolvedCwd : undefined,
        env,
      });
      return formatClaimsReply(
        res,
        asJson,
        res.appended
          ? `Disputed claim ${res.claim.id} by @${by} -> ${res.filePath}`
          : `Idempotent dispute for ${res.claim.id} unchanged -> ${res.filePath}`
      );
    }

    if (sub === 'summary' || sub === 'list') {
      const flags = parseCommandFlags(args, {
        commandName: `claims ${sub}`,
        booleans: ['--json', '--toon'],
        values: ['--format', '--file', '--cwd'],
      });
      const outputMode = resolveCliOutputMode(flags);
      const asJson = outputMode === 'json';
      const fileFlag = flags.get('--file');
      if (!fileFlag) throw new Error('Missing required --file <claims.md>');
      const explicitCwdFlag = flags.get('--cwd');
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);
      const enforceContainment = explicitCwdFlag !== undefined;
      const fileTarget = resolveOptionalCwdPath(fileFlag, hasExplicitCwd, rawCwd);
      const res = summarizeClaimsLedger({
        filePath: fileTarget,
        cwd: enforceContainment ? resolvedCwd : undefined,
      });
      if (outputMode === 'toon') {
        return {
          ok: true,
          exitCode: 0,
          stdout: emitBoundedToon(toToonClaimsSummary(res), MAX_CLAIMS_CLI_OUTPUT_BYTES - 1),
          data: res,
        };
      }
      const summaryLine = `Claims (${res.flashmob}): total=${res.totalClaims}, confirmed=${res.counts.confirmed}, disputed=${res.counts.disputed}, unconfirmedHighCritical=${res.unconfirmedHighCritical.length}`;
      const humanOut =
        sub === 'list' && Array.isArray(res.claims) && res.claims.length > 0
          ? [
              summaryLine,
              ...res.claims.map(
                (c) => `  - [${c.severity}] ${c.id} (@${c.author}, ${c.status}) ${c.location}: ${c.title}`
              ),
            ].join('\n')
          : summaryLine;
      return formatClaimsReply(res, asJson, humanOut);
    }

    throw new Error(`Unknown claims subcommand: ${sub || '(missing)'} (expected init, claim, confirm, dispute, list, or summary)`);
  }

  if (cmd === 'export') {
    const exportHelpText = [
      'Usage:',
      '  crew-flashmob export --out <path.zip> [--board <board.md>] [--claims <claims.md>] [--report <report.md>] [--post-mortem <file.md>] [--flashmob <slug>] [--project <name>] [--cwd <d>] [--json]',
    ].join('\n');
    if (args.includes('-h') || args.includes('--help')) {
      return { ok: true, exitCode: 0, stdout: `${exportHelpText}\n` };
    }
    const flags = parseCommandFlags(args, {
      commandName: 'export',
      booleans: ['--json'],
      values: ['--out', '--board', '--claims', '--report', '--post-mortem', '--flashmob', '--project', '--cwd'],
      allowFreeTextValues: ['--project'],
    });
    const asJson = flags.has('--json');
    const outFlag = flags.get('--out');
    if (!outFlag) throw new Error('Missing required --out <path.zip>');
    const explicitCwdFlag = flags.get('--cwd');
    if (explicitCwdFlag !== undefined && explicitCwdFlag.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${explicitCwdFlag}`);
    }
    const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);
    const enforceContainment = explicitCwdFlag !== undefined;
    const { MAX_EXPORT_CLI_JSON_BYTES, exportEvidenceBundleToFile } = loadEvidenceBundle();
    const res = exportEvidenceBundleToFile({
      outPath: resolveOptionalCwdPath(outFlag, hasExplicitCwd, rawCwd),
      boardPath: flags.get('--board'),
      claimsPath: flags.get('--claims'),
      reportPath: flags.get('--report'),
      postMortemPath: flags.get('--post-mortem'),
      flashmob: flags.get('--flashmob'),
      project: flags.get('--project'),
      cwd: resolvedCwd,
      enforceContainment,
      env,
    });
    if (asJson) {
      let jsonStdout = `${JSON.stringify(res)}\n`;
      if (Buffer.byteLength(jsonStdout, 'utf8') > MAX_EXPORT_CLI_JSON_BYTES) {
        const compact = {
          ok: true,
          schema: res.schema,
          flashmob: res.flashmob,
          project: res.project,
          outPath: res.outPath,
          bytes: res.bytes,
          sha256: res.sha256,
          fileCount: res.manifest.files.length,
        };
        jsonStdout = `${JSON.stringify(compact)}\n`;
      }
      return { ok: true, exitCode: 0, stdout: jsonStdout, data: res };
    }
    return {
      ok: true,
      exitCode: 0,
      stdout: `Exported ${res.schema} (${res.bytes} bytes, ${res.manifest.files.length} files, sha256=${res.sha256.slice(0, 12)}) -> ${res.outPath}\n`,
      data: res,
    };
  }

  if (cmd === 'pack' || cmd === 'context-pack') {
    const packHelpText = [
      'Usage:',
      '  crew-flashmob pack --files <p1,p2,...> [--graph <p>] [--pattern <expr>] [--include-sinks] [--jobs <n>] [--max-bytes <n>] [--out <p>] [--cwd <d>] [--json] [--format json|toon]',
      '  crew-flashmob pack --plan <plan.json> --slice <handle> [--files <p1,p2>] [--graph <p>] [--pattern <expr>] [--include-sinks] [--jobs <n>] [--max-bytes <n>] [--out <p>] [--cwd <d>] [--json] [--format json|toon]',
      '  crew-flashmob context-pack [options]   (alias for `pack`)',
    ].join('\n');
    if (args.includes('-h') || args.includes('--help')) {
      return { ok: true, exitCode: 0, stdout: `${packHelpText}\n` };
    }

    const flags = parseCommandFlags(args, {
      commandName: cmd,
      booleans: ['--json', '--toon', '--include-sinks'],
      values: ['--format', '--files', '--plan', '--slice', '--handle', '--graph', '--pattern', '--jobs', '--max-bytes', '--out', '--cwd'],
      allowFreeTextValues: ['--pattern'],
      numericValues: ['--max-bytes', '--jobs'],
    });
    const outputMode = resolveCliOutputMode(flags);
    const asJson = outputMode === 'json';
    const includeSinks = flags.has('--include-sinks');
    const matchPattern = flags.get('--pattern');
    const jobsFlag = parseOptionalPositiveIntFlag(flags, '--jobs');
    const filesFlag = flags.get('--files');
    const planFlag = flags.get('--plan');
    const sliceFlag = flags.get('--slice') !== undefined ? flags.get('--slice') : flags.get('--handle');
    const graphFlag = flags.get('--graph');
    const outFlag = flags.get('--out');
    const maxBytesRaw = flags.get('--max-bytes');
    const explicitCwdFlag = flags.get('--cwd');

    if (explicitCwdFlag !== undefined && explicitCwdFlag.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${explicitCwdFlag}`);
    }
    const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);
    const enforceContainment = explicitCwdFlag !== undefined;

    const {
      DEFAULT_PACK_STDOUT_MAX_BYTES,
      MAX_PACK_OUT_FILE_BYTES,
      MIN_PACK_MAX_BYTES,
      buildContextPack,
      formatContextPackToon,
      formatContextPackHuman,
    } = loadContextPack();

    const hasOut = outFlag !== undefined;
    const ceilingBytes = hasOut ? MAX_PACK_OUT_FILE_BYTES : DEFAULT_PACK_STDOUT_MAX_BYTES;
    let parsedMaxBytes;
    if (maxBytesRaw !== undefined) {
      if (!/^\d+$/.test(maxBytesRaw)) {
        throw new Error(
          `Invalid --max-bytes "${maxBytesRaw}": expected integer between ${MIN_PACK_MAX_BYTES} and ${ceilingBytes}`
        );
      }
      parsedMaxBytes = Number.parseInt(maxBytesRaw, 10);
      if (
        !Number.isSafeInteger(parsedMaxBytes) ||
        parsedMaxBytes < MIN_PACK_MAX_BYTES ||
        parsedMaxBytes > ceilingBytes
      ) {
        throw new Error(
          `Invalid --max-bytes "${maxBytesRaw}": expected integer between ${MIN_PACK_MAX_BYTES} and ${ceilingBytes}`
        );
      }
    }

    let plan;
    if (planFlag !== undefined) {
      if (planFlag.trim().split(/[\\/]+/).includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --plan: ${planFlag}`);
      }
      const planTarget = resolveOptionalCwdPath(planFlag, hasExplicitCwd, rawCwd);
      if (enforceContainment) {
        const relPlan = path.relative(resolvedCwd, path.resolve(planTarget));
        if (relPlan === '..' || relPlan.startsWith(`..${path.sep}`) || path.isAbsolute(relPlan)) {
          throw new FlashmobError('PathTraversal', `Refusing --plan outside working directory: ${planFlag}`);
        }
      }
      assertNoAncestorSymlinks(planTarget, 'plan file');
      const rawPlan = readRegularFileBounded(path.resolve(planTarget), MAX_PLAN_BYTES, 'plan file');
      let parsedPlan;
      try {
        parsedPlan = JSON.parse(rawPlan);
      } catch (err) {
        throw new Error(`Invalid JSON in --plan: ${err.message}`);
      }
      plan = resolveBoardAuditPlanInput(parsedPlan, env, '--plan');
    }

    const stdoutBudget = parsedMaxBytes !== undefined
      ? Math.min(parsedMaxBytes, DEFAULT_PACK_STDOUT_MAX_BYTES)
      : DEFAULT_PACK_STDOUT_MAX_BYTES;
    const effectiveStdoutMaxBytes =
      outputMode !== 'human'
        ? Math.max(MIN_PACK_MAX_BYTES - 1, stdoutBudget - 1)
        : stdoutBudget;

    const pack = buildContextPack({
      cwd: resolvedCwd,
      files: filesFlag,
      plan,
      slice: sliceFlag,
      graphPath: graphFlag,
      matchPattern,
      includeSinks,
      jobs: jobsFlag,
      outPath: outFlag,
      maxBytes: asJson ? Math.max(MIN_PACK_MAX_BYTES, stdoutBudget - 1) : stdoutBudget,
      outMaxBytes: hasOut ? (parsedMaxBytes !== undefined ? parsedMaxBytes : MAX_PACK_OUT_FILE_BYTES) : undefined,
      enforceCwdContainment: enforceContainment,
      uncapped: outputMode === 'toon',
      env,
    });

    if (outputMode === 'toon') {
      const toonStdout = `${formatContextPackToon(pack, effectiveStdoutMaxBytes)}\n`;
      if (Buffer.byteLength(toonStdout, 'utf8') > stdoutBudget) {
        throw new Error(`pack TOON exceeds ${stdoutBudget} byte stdout limit`);
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: toonStdout,
        data: pack,
      };
    }

    if (asJson) {
      const jsonStdout = `${JSON.stringify(pack)}\n`;
      if (Buffer.byteLength(jsonStdout, 'utf8') > DEFAULT_PACK_STDOUT_MAX_BYTES) {
        throw new Error(`pack JSON exceeds ${DEFAULT_PACK_STDOUT_MAX_BYTES} byte stdout limit`);
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: jsonStdout,
        data: pack,
      };
    }

    return {
      ok: true,
      exitCode: 0,
      stdout: `${formatContextPackHuman(pack)}\n`,
      data: pack,
    };
  }

  if (cmd === 'gate') {
    const gateHelpText = [
      'Usage:',
      '  crew-flashmob gate [--handle <h>] [--plan <plan.json>] [--base <ref>] [--max-added-lines <n>] [--max-files <n>|--max-changed-files <n>] [--test-cmd <cmd>] [--timeout-ms <ms>] [--allowlist <rules>] [--wcag-html <path>|--wcag-url <loopback-url>] [--wcag-always] [--no-advisories] [--graph-pattern <expr>] [--graph-sinks] [--require-graph] [--jobs <n>] [--max-bytes <n>] [--fail-fast] [--cwd <d>] [--json]',
    ].join('\n');
    if (args.includes('-h') || args.includes('--help')) {
      return { ok: true, exitCode: 0, stdout: `${gateHelpText}\n` };
    }

    const flags = parseCommandFlags(args, {
      commandName: 'gate',
      booleans: [
        '--json',
        '--fail-fast',
        '--graph-sinks',
        '--require-graph',
        '--wcag-always',
        '--no-advisories',
        '--no-sql-check',
        '--no-lockfile-check',
        '--no-polyglot-check',
      ],
      values: [
        '--handle',
        '--slice',
        '--plan',
        '--base',
        '--max-added-lines',
        '--max-files',
        '--max-changed-files',
        '--test-cmd',
        '--timeout-ms',
        '--allowlist',
        '--wcag-html',
        '--wcag-url',
        '--graph-pattern',
        '--jobs',
        '--max-bytes',
        '--cwd',
      ],
      allowFreeTextValues: ['--test-cmd', '--graph-pattern'],
      numericValues: ['--max-added-lines', '--max-files', '--max-changed-files', '--timeout-ms', '--max-bytes', '--jobs'],
    });

    const asJson = flags.has('--json');
    const failFast = flags.has('--fail-fast');
    const includeGraphSinks = flags.has('--graph-sinks');
    const requireGraph = flags.has('--require-graph');
    const wcagAlways = flags.has('--wcag-always');
    const advisoriesEnabled = !flags.has('--no-advisories');
    const checkSqlInterpolation = !flags.has('--no-sql-check');
    const checkLockfileBloat = !flags.has('--no-lockfile-check');
    const checkPolyglotHygiene = !flags.has('--no-polyglot-check');
    const graphPatternFlag = flags.get('--graph-pattern');
    const jobsFlag = parseOptionalPositiveIntFlag(flags, '--jobs');
    const handleFlag = flags.get('--handle') !== undefined ? flags.get('--handle') : flags.get('--slice');
    const planFlag = flags.get('--plan');
    const baseRef = flags.get('--base');
    const maxAddedLinesRaw = flags.get('--max-added-lines');
    const maxFilesRaw =
      flags.get('--max-files') !== undefined ? flags.get('--max-files') : flags.get('--max-changed-files');
    const testCmd = flags.get('--test-cmd');
    const timeoutMsRaw = flags.get('--timeout-ms');
    const allowlistFlag = flags.get('--allowlist');
    const wcagHtmlFlag = flags.get('--wcag-html');
    const wcagUrlFlag = flags.get('--wcag-url');
    const maxBytesRaw = flags.get('--max-bytes');
    const explicitCwdFlag = flags.get('--cwd');

    if (explicitCwdFlag !== undefined && explicitCwdFlag.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${explicitCwdFlag}`);
    }
    const { hasExplicitCwd, rawCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);

    const {
      MAX_PRE_REVIEW_GATE_OUTPUT_BYTES,
      MIN_PRE_REVIEW_GATE_MAX_BYTES,
      runPreReviewGate,
      formatPreReviewGateHuman,
    } = loadPreReviewGate();

    let maxAddedLines;
    if (maxAddedLinesRaw !== undefined) {
      if (!/^\d+$/.test(maxAddedLinesRaw)) {
        throw new Error(`Invalid --max-added-lines "${maxAddedLinesRaw}": expected non-negative integer`);
      }
      maxAddedLines = Number.parseInt(maxAddedLinesRaw, 10);
      if (!Number.isSafeInteger(maxAddedLines) || maxAddedLines < 0) {
        throw new Error(`Invalid --max-added-lines "${maxAddedLinesRaw}": expected non-negative integer`);
      }
    }

    let maxFiles;
    if (maxFilesRaw !== undefined) {
      if (!/^\d+$/.test(maxFilesRaw)) {
        throw new Error(`Invalid --max-files "${maxFilesRaw}": expected non-negative integer`);
      }
      maxFiles = Number.parseInt(maxFilesRaw, 10);
      if (!Number.isSafeInteger(maxFiles) || maxFiles < 0) {
        throw new Error(`Invalid --max-files "${maxFilesRaw}": expected non-negative integer`);
      }
    }

    let testTimeoutMs;
    if (timeoutMsRaw !== undefined) {
      if (!/^\d+$/.test(timeoutMsRaw)) {
        throw new Error(`Invalid --timeout-ms "${timeoutMsRaw}": expected integer between 50 and 300000`);
      }
      testTimeoutMs = Number.parseInt(timeoutMsRaw, 10);
      if (!Number.isSafeInteger(testTimeoutMs) || testTimeoutMs < 50 || testTimeoutMs > 300000) {
        throw new Error(`Invalid --timeout-ms "${timeoutMsRaw}": expected integer between 50 and 300000`);
      }
    }

    let parsedMaxBytes;
    if (maxBytesRaw !== undefined) {
      if (!/^\d+$/.test(maxBytesRaw)) {
        throw new Error(
          `Invalid --max-bytes "${maxBytesRaw}": expected integer between ${MIN_PRE_REVIEW_GATE_MAX_BYTES} and ${MAX_PRE_REVIEW_GATE_OUTPUT_BYTES}`
        );
      }
      parsedMaxBytes = Number.parseInt(maxBytesRaw, 10);
      if (
        !Number.isSafeInteger(parsedMaxBytes) ||
        parsedMaxBytes < MIN_PRE_REVIEW_GATE_MAX_BYTES ||
        parsedMaxBytes > MAX_PRE_REVIEW_GATE_OUTPUT_BYTES
      ) {
        throw new Error(
          `Invalid --max-bytes "${maxBytesRaw}": expected integer between ${MIN_PRE_REVIEW_GATE_MAX_BYTES} and ${MAX_PRE_REVIEW_GATE_OUTPUT_BYTES}`
        );
      }
    }

    let plan;
    if (planFlag !== undefined) {
      if (planFlag.trim().split(/[\\/]+/).includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --plan: ${planFlag}`);
      }
      const planTarget = resolveOptionalCwdPath(planFlag, hasExplicitCwd, rawCwd);
      assertNoAncestorSymlinks(planTarget, 'plan file');
      const rawPlan = readRegularFileBounded(path.resolve(planTarget), MAX_PLAN_BYTES, 'plan file');
      let parsedPlan;
      try {
        parsedPlan = JSON.parse(rawPlan);
      } catch (err) {
        throw new Error(`Invalid JSON in --plan: ${err.message}`);
      }
      plan = resolveBoardAuditPlanInput(parsedPlan, env, '--plan');
    }

    const requestedBudget =
      parsedMaxBytes !== undefined ? parsedMaxBytes : MAX_PRE_REVIEW_GATE_OUTPUT_BYTES;
    const effectiveMaxBytes = asJson
      ? Math.max(MIN_PRE_REVIEW_GATE_MAX_BYTES, requestedBudget - 1)
      : requestedBudget;

    const verdict = runPreReviewGate({
      cwd: rawCwd,
      plan,
      handle: handleFlag,
      baseRef,
      maxAddedLines,
      maxFiles,
      testCmd,
      testTimeoutMs,
      allowlist: allowlistFlag,
      wcagHtml: wcagHtmlFlag,
      wcagUrl: wcagUrlFlag,
      wcagAlways,
      advisories: advisoriesEnabled,
      checkSqlInterpolation,
      checkLockfileBloat,
      checkPolyglotHygiene,
      graphPattern: graphPatternFlag,
      includeGraphSinks,
      requireGraph,
      jobs: jobsFlag,
      failFast,
      maxBytes: effectiveMaxBytes,
      env,
    });

    if (asJson) {
      const jsonStdout = `${JSON.stringify(verdict)}\n`;
      if (Buffer.byteLength(jsonStdout, 'utf8') > MAX_PRE_REVIEW_GATE_OUTPUT_BYTES) {
        throw new Error(`gate JSON exceeds ${MAX_PRE_REVIEW_GATE_OUTPUT_BYTES} byte stdout limit`);
      }
      return {
        ok: verdict.passed,
        exitCode: verdict.passed ? 0 : 1,
        stdout: jsonStdout,
        data: verdict,
      };
    }

    return {
      ok: verdict.passed,
      exitCode: verdict.passed ? 0 : 1,
      stdout: `${formatPreReviewGateHuman(verdict)}\n`,
      data: verdict,
    };
  }

  if (cmd === 'prompt-compile') {
    const promptCompileHelpText = [
      'Usage:',
      '  crew-flashmob prompt-compile --persona <id> [--prompt-weight <ultra-lean|lean|guided|strict>] [--prompt-style <invariant-contract|imperative-checklist|xml-structured|tool-first-minimal>] [--board-ceremony <off|minimal|full>] [--ztcp-mode <mode>] [--guidance <text>] [--out <path>] [--max-bytes <n>] [--cwd <dir>] [--json]',
    ].join('\n');
    if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
      return { ok: true, exitCode: 0, stdout: `${promptCompileHelpText}\n` };
    }
    const flags = parseCommandFlags(args, {
      commandName: 'prompt-compile',
      booleans: ['--json', '-h', '--help'],
      values: [
        '--persona',
        '--prompt-weight',
        '--prompt-style',
        '--board-ceremony',
        '--ztcp-mode',
        '--guidance',
        '--custom-guidance',
        '--out',
        '--max-bytes',
        '--cwd',
      ],
      allowFreeTextValues: ['--guidance', '--custom-guidance'],
      numericValues: ['--max-bytes'],
    });
    if (flags.has('-h') || flags.has('--help')) {
      return { ok: true, exitCode: 0, stdout: `${promptCompileHelpText}\n` };
    }
    const asJson = flags.has('--json');
    const personaFlag = flags.get('--persona');
    if (!personaFlag || !String(personaFlag).trim()) {
      throw new Error('prompt-compile requires --persona <id>');
    }
    const explicitCwdFlag = flags.get('--cwd');
    if (typeof explicitCwdFlag === 'string' && explicitCwdFlag.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${explicitCwdFlag}`);
    }
    const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);

    const {
      MAX_PROMPT_COMPILE_OUTPUT_BYTES,
      compilePersonaPrompt,
      capPromptCompileOutput,
    } = loadPromptCompiler();

    const maxBytesRaw = flags.get('--max-bytes');
    let parsedMaxBytes;
    if (maxBytesRaw !== undefined) {
      if (!/^\d+$/.test(maxBytesRaw)) {
        throw new Error(`Invalid --max-bytes "${maxBytesRaw}": expected integer between 512 and ${MAX_PROMPT_COMPILE_OUTPUT_BYTES}`);
      }
      parsedMaxBytes = Number.parseInt(maxBytesRaw, 10);
      if (
        !Number.isSafeInteger(parsedMaxBytes) ||
        parsedMaxBytes < 512 ||
        parsedMaxBytes > MAX_PROMPT_COMPILE_OUTPUT_BYTES
      ) {
        throw new Error(`Invalid --max-bytes "${maxBytesRaw}": expected integer between 512 and ${MAX_PROMPT_COMPILE_OUTPUT_BYTES}`);
      }
    }

    const guidanceRaw =
      flags.get('--custom-guidance') !== undefined
        ? flags.get('--custom-guidance')
        : flags.get('--guidance') || '';

    const compiled = compilePersonaPrompt({
      persona: personaFlag,
      promptWeight: flags.get('--prompt-weight'),
      promptStyle: flags.get('--prompt-style'),
      boardCeremony: flags.get('--board-ceremony'),
      ztcpMode: flags.get('--ztcp-mode'),
      customGuidance: guidanceRaw,
    });

    const outFlag = flags.get('--out');
    let resolvedOutPath = null;
    if (outFlag !== undefined) {
      if (typeof outFlag !== 'string' || !outFlag.trim() || outFlag.trim().split(/[\\/]+/).includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing empty or path-traversal ("..") --out: ${String(outFlag)}`);
      }
      const outTargetForCheck = resolveOptionalCwdPath(outFlag, hasExplicitCwd, rawCwd);
      resolvedOutPath = path.resolve(resolvedCwd, outFlag.trim());
      assertNoAncestorSymlinks(outTargetForCheck, 'prompt-compile --out');
      const outSt = assertNotSymlinkIfExists(resolvedOutPath, 'prompt-compile --out');
      if (outSt && !outSt.isFile()) {
        throw new Error(`Invalid prompt-compile --out path: must be a regular file (${resolvedOutPath})`);
      }
      fs.mkdirSync(path.dirname(resolvedOutPath), { recursive: true, mode: 0o700 });
      writeAtomicNoFollow(outTargetForCheck, `${compiled.text}\n`, 'prompt-compile --out', 0o600);
    }

    if (asJson) {
      const requestedBudget =
        parsedMaxBytes !== undefined ? parsedMaxBytes : MAX_PROMPT_COMPILE_OUTPUT_BYTES;
      const effectiveMaxBytes = Math.max(512, requestedBudget - 1);
      const envelope = capPromptCompileOutput(compiled, {
        maxBytes: effectiveMaxBytes,
        ...(resolvedOutPath ? { outputPath: resolvedOutPath } : {}),
      });
      const jsonStdout = `${JSON.stringify(envelope)}\n`;
      if (Buffer.byteLength(jsonStdout, 'utf8') > MAX_PROMPT_COMPILE_OUTPUT_BYTES) {
        throw new Error(`prompt-compile JSON exceeds ${MAX_PROMPT_COMPILE_OUTPUT_BYTES} byte stdout limit`);
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: jsonStdout,
        data: envelope,
      };
    }

    return {
      ok: true,
      exitCode: 0,
      stdout: `${compiled.text}\n`,
      data: compiled,
    };
  }

  if (cmd === 'route') {
    const routeHelpText = [
      'Usage:',
      '  crew-flashmob route [--task-type bugfix|feature|refactor|audit|pr-review] [--files <p1,p2>] [--base <ref>] [--ui|--has-web-ui] [--model <id>] [--host <id>] [--team <id>] [--prompt-weight <ultra-lean|lean|guided|strict>] [--prompt-style <invariant-contract|imperative-checklist|xml-structured|tool-first-minimal>] [--spark auto|on|off] [--forge confirm|auto|off] [--graph <p>] [--prompt <text>] [--prompt-file <p>] [--max-bytes <n>] [--cwd <d>] [--json]',
    ].join('\n');
    if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
      return { ok: true, exitCode: 0, stdout: `${routeHelpText}\n` };
    }
    const flags = parseCommandFlags(args, {
      commandName: 'route',
      booleans: ['--json', '--include-worktree', '--ui', '--has-web-ui', '-h', '--help'],
      values: [
        '--task-type',
        '--files',
        '--base',
        '--model',
        '--host',
        '--harness',
        '--team',
        '--graph',
        '--prompt',
        '--prompt-file',
        '--prompt-weight',
        '--prompt-style',
        '--spark',
        '--forge',
        '--scale-mode',
        '--active-concurrency',
        '--max-bytes',
        '--cwd',
      ],
      allowFreeTextValues: ['--prompt'],
      numericValues: ['--max-bytes', '--active-concurrency'],
    });
    if (flags.has('-h') || flags.has('--help')) {
      return { ok: true, exitCode: 0, stdout: `${routeHelpText}\n` };
    }
    const asJson = flags.has('--json');
    const explicitCwdFlag = flags.get('--cwd');
    if (typeof explicitCwdFlag === 'string' && explicitCwdFlag.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${explicitCwdFlag}`);
    }
    const { hasExplicitCwd, rawCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);

    const {
      MAX_POLICY_ROUTER_OUTPUT_BYTES,
      routeTaskTopology,
      formatPolicyRouteHuman,
    } = loadPolicyRouter();

    const maxBytesRaw = flags.get('--max-bytes');
    let parsedMaxBytes;
    if (maxBytesRaw !== undefined) {
      if (!/^\d+$/.test(maxBytesRaw)) {
        throw new Error(`Invalid --max-bytes "${maxBytesRaw}": expected integer between 512 and ${MAX_POLICY_ROUTER_OUTPUT_BYTES}`);
      }
      parsedMaxBytes = Number.parseInt(maxBytesRaw, 10);
      if (!Number.isSafeInteger(parsedMaxBytes) || parsedMaxBytes < 512 || parsedMaxBytes > MAX_POLICY_ROUTER_OUTPUT_BYTES) {
        throw new Error(`Invalid --max-bytes "${maxBytesRaw}": expected integer between 512 and ${MAX_POLICY_ROUTER_OUTPUT_BYTES}`);
      }
    }

    const graphFlag = flags.get('--graph');
    if (typeof graphFlag === 'string' && graphFlag.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --graph: ${graphFlag}`);
    }
    const graphTarget = resolveOptionalCwdPath(graphFlag, hasExplicitCwd, rawCwd);

    const promptFileFlag = flags.get('--prompt-file');
    if (typeof promptFileFlag === 'string' && promptFileFlag.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --prompt-file: ${promptFileFlag}`);
    }
    const promptFileTarget = resolveOptionalCwdPath(promptFileFlag, hasExplicitCwd, rawCwd);

    const requestedBudget =
      parsedMaxBytes !== undefined ? parsedMaxBytes : MAX_POLICY_ROUTER_OUTPUT_BYTES;
    const effectiveMaxBytes = asJson ? Math.max(511, requestedBudget - 1) : requestedBudget;
    const routeTeam = resolveOptionalTeamFlag(flags.get('--team'), { cwd: rawCwd, env });
    const routeSparkMode = parseOptionalSparkFlag(
      flags.get('--spark') !== undefined
        ? flags.get('--spark')
        : routeTeam && routeTeam.defaultSpark
          ? routeTeam.defaultSpark
          : undefined
    );
    const routeForgeMode = parseOptionalForgeFlag(
      flags.get('--forge') !== undefined
        ? flags.get('--forge')
        : routeTeam && routeTeam.defaultForge
          ? routeTeam.defaultForge
          : undefined
    );
    const routePromptWeight =
      flags.get('--prompt-weight') !== undefined
        ? flags.get('--prompt-weight')
        : routeTeam && routeTeam.defaultPromptWeight
          ? routeTeam.defaultPromptWeight
          : undefined;

    const routeScaleMode = flags.get('--scale-mode') ?? undefined;
    const routeActiveConcRaw = flags.get('--active-concurrency');
    const routeActiveConcurrency =
      routeActiveConcRaw !== undefined && /^\d+$/.test(String(routeActiveConcRaw).trim())
        ? Number.parseInt(String(routeActiveConcRaw).trim(), 10)
        : undefined;

    const routeReport = routeTaskTopology({
      cwd: rawCwd,
      taskType: flags.get('--task-type'),
      files: flags.get('--files'),
      baseRef: flags.get('--base'),
      model: flags.get('--model'),
      harness: flags.get('--harness') || flags.get('--host'),
      graphPath: graphTarget,
      promptText: flags.get('--prompt'),
      promptFile: promptFileTarget,
      promptWeight: routePromptWeight,
      promptStyle: flags.get('--prompt-style'),
      spark: routeSparkMode,
      ...(routeForgeMode !== undefined ? { forgeMode: routeForgeMode } : {}),
      ...(routeScaleMode ? { scaleMode: routeScaleMode } : {}),
      ...(routeActiveConcurrency !== undefined ? { activeConcurrency: routeActiveConcurrency } : {}),
      hasWebUi: flags.has('--ui') || flags.has('--has-web-ui') ? true : undefined,
      includeWorkingTree: flags.has('--include-worktree'),
      maxBytes: effectiveMaxBytes,
      env,
    });
    if (routeTeam) {
      routeReport.team = {
        id: routeTeam.id,
        name: routeTeam.name,
        scope: routeTeam.scope,
        members: routeTeam.orderedMemberIds,
        ...(routeTeam.missingCustomMembers.length > 0
          ? { missingCustomMembers: routeTeam.missingCustomMembers }
          : {}),
      };
    }

    if (asJson) {
      const jsonStdout = `${JSON.stringify(routeReport)}\n`;
      if (Buffer.byteLength(jsonStdout, 'utf8') > requestedBudget) {
        throw new Error(`route JSON exceeds ${requestedBudget} byte stdout limit`);
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: jsonStdout,
        data: routeReport,
      };
    }

    return {
      ok: true,
      exitCode: 0,
      stdout: `${formatPolicyRouteHuman(routeReport)}\n`,
      data: routeReport,
    };
  }

  if (cmd === 'autofix') {
    const autofixHelpText = [
      'Usage:',
      '  crew-flashmob autofix [--files <p1,p2>] [--in-blast-radius <file>] [--depth <n>] [--direction <d>] [--jobs <n>] [--plan <p> --handle <h>] [--base <ref>] [--dry-run] [--check-manifests] [--sync-manifests] [--enclave] [--timeout-ms <n>] [--max-bytes <n>] [--cwd <d>] [--json]',
    ].join('\n');
    if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
      return { ok: true, exitCode: 0, stdout: `${autofixHelpText}\n` };
    }
    const flags = parseCommandFlags(args, {
      commandName: 'autofix',
      booleans: [
        '--json',
        '--dry-run',
        '--check-manifests',
        '--sync-manifests',
        '--enclave',
        '-h',
        '--help',
      ],
      values: [
        '--files',
        '--in-blast-radius',
        '--depth',
        '--direction',
        '--jobs',
        '--plan',
        '--handle',
        '--slice',
        '--base',
        '--timeout-ms',
        '--max-bytes',
        '--cwd',
      ],
      numericValues: ['--timeout-ms', '--max-bytes', '--depth', '--jobs'],
    });
    if (flags.has('-h') || flags.has('--help')) {
      return { ok: true, exitCode: 0, stdout: `${autofixHelpText}\n` };
    }
    const asJson = flags.has('--json');
    const explicitCwdFlag = flags.get('--cwd');
    if (typeof explicitCwdFlag === 'string' && explicitCwdFlag.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${explicitCwdFlag}`);
    }
    const { hasExplicitCwd, rawCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);

    const {
      MAX_AUTOFIX_OUTPUT_BYTES,
      MIN_AUTOFIX_MAX_BYTES,
      runSliceAutofix,
      formatAutofixHuman,
    } = loadAutofixHook();

    const maxBytesRaw = flags.get('--max-bytes');
    let parsedMaxBytes;
    if (maxBytesRaw !== undefined) {
      if (!/^\d+$/.test(maxBytesRaw)) {
        throw new Error(
          `Invalid --max-bytes "${maxBytesRaw}": expected integer between ${MIN_AUTOFIX_MAX_BYTES} and ${MAX_AUTOFIX_OUTPUT_BYTES}`
        );
      }
      parsedMaxBytes = Number.parseInt(maxBytesRaw, 10);
      if (
        !Number.isSafeInteger(parsedMaxBytes) ||
        parsedMaxBytes < MIN_AUTOFIX_MAX_BYTES ||
        parsedMaxBytes > MAX_AUTOFIX_OUTPUT_BYTES
      ) {
        throw new Error(
          `Invalid --max-bytes "${maxBytesRaw}": expected integer between ${MIN_AUTOFIX_MAX_BYTES} and ${MAX_AUTOFIX_OUTPUT_BYTES}`
        );
      }
    }

    const timeoutRaw = flags.get('--timeout-ms');
    let parsedTimeoutMs;
    if (timeoutRaw !== undefined) {
      if (!/^\d+$/.test(timeoutRaw)) {
        throw new Error(`Invalid --timeout-ms "${timeoutRaw}": expected positive integer milliseconds`);
      }
      parsedTimeoutMs = Number.parseInt(timeoutRaw, 10);
    }

    const planFlag = flags.get('--plan');
    if (typeof planFlag === 'string' && planFlag.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --plan: ${planFlag}`);
    }
    const planTarget = resolveOptionalCwdPath(planFlag, hasExplicitCwd, rawCwd);

    const requestedBudget =
      parsedMaxBytes !== undefined ? parsedMaxBytes : MAX_AUTOFIX_OUTPUT_BYTES;
    const effectiveMaxBytes = asJson ? Math.max(MIN_AUTOFIX_MAX_BYTES, requestedBudget - 1) : requestedBudget;

    const autofixReport = runSliceAutofix({
      cwd: rawCwd,
      files: flags.get('--files'),
      inBlastRadius: flags.get('--in-blast-radius'),
      depth: parseOptionalPositiveIntFlag(flags, '--depth'),
      direction: flags.get('--direction'),
      jobs: parseOptionalPositiveIntFlag(flags, '--jobs'),
      planPath: planTarget,
      handle: flags.get('--handle') || flags.get('--slice'),
      baseRef: flags.get('--base'),
      dryRun: flags.has('--dry-run'),
      checkManifests: flags.has('--check-manifests'),
      syncManifests: flags.has('--sync-manifests'),
      enclave: flags.has('--enclave'),
      timeoutMs: parsedTimeoutMs,
      maxBytes: effectiveMaxBytes,
      env,
    });

    const exitCode = autofixReport.ok ? 0 : 1;
    if (asJson) {
      const jsonStdout = `${JSON.stringify(autofixReport)}\n`;
      if (Buffer.byteLength(jsonStdout, 'utf8') > MAX_AUTOFIX_OUTPUT_BYTES) {
        throw new Error(`autofix JSON exceeds ${MAX_AUTOFIX_OUTPUT_BYTES} byte stdout limit`);
      }
      return {
        ok: autofixReport.ok,
        exitCode,
        stdout: jsonStdout,
        data: autofixReport,
      };
    }

    return {
      ok: autofixReport.ok,
      exitCode,
      stdout: `${formatAutofixHuman(autofixReport)}\n`,
      data: autofixReport,
    };
  }

  if (cmd === 'telemetry') {
    const telemetryHelpText = [
      'Usage:',
      '  crew-flashmob telemetry record [--db <p>] [--cwd <d>] [--json]',
      '  crew-flashmob telemetry summary [--db <p>] [--flashmob <slug>] [--persona <id>] [--limit <n>] [--cwd <d>] [--json] [--format json|toon]',
      '  crew-flashmob telemetry recommend [--db <p>] [--persona <id>] [--flashmob <slug>] [--cwd <d>] [--json]',
      '  crew-flashmob telemetry export --out <p> [--db <p>] [--flashmob <slug>] [--persona <id>] [--format json|ndjson] [--cwd <d>] [--json]',
      '  crew-flashmob telemetry backfill [--dir <d>] [--boards <p1,p2>] [--db <p>] [--harness <id>] [--model <id>] [--no-wins] [--no-lessons] [--cwd <d>] [--json]',
      '  crew-flashmob telemetry share <status|preview|on|off|send> [--enclave] [--period-days <n>] [--dry-run] [--endpoint <url>] [--json]',
    ].join('\n');
    if (args.length === 0 || (args.length === 1 && (args[0] === '-h' || args[0] === '--help'))) {
      return { ok: true, exitCode: 0, stdout: `${telemetryHelpText}\n` };
    }
    const sub = args.shift();
    if (sub !== 'share' && (args.includes('-h') || args.includes('--help'))) {
      return { ok: true, exitCode: 0, stdout: `${telemetryHelpText}\n` };
    }
    if (sub === 'record') {
      const flags = parseCommandFlags(args, {
        commandName: 'telemetry record',
        booleans: ['--json'],
        values: ['--db', '--cwd'],
      });
      const asJson = flags.has('--json');
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
      const dbPath = resolveOptionalCwdPath(flags.get('--db'), hasExplicitCwd, rawCwd);

      const raw = readStdin(MAX_STDIN_BYTES);
      if (typeof raw !== 'string') {
        throw new Error('Invalid stdin payload: expected UTF-8 JSON string');
      }
      if (Buffer.byteLength(raw, 'utf8') > MAX_STDIN_BYTES) {
        throw new Error(`Input exceeds ${MAX_STDIN_BYTES} byte limit`);
      }
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Invalid JSON on stdin: ${err.message}`);
      }

      const { recordWaveEvents } = loadWaveTelemetry();
      const result = recordWaveEvents(parsed, { dbPath, cwd: resolvedCwd, env });
      const previewIds =
        result.ids.length > 10
          ? `${result.ids.slice(0, 10).join(', ')}, ... (+${result.ids.length - 10} more)`
          : result.ids.join(', ');
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(result)}\n`
          : `Recorded ${result.recordedCount} wave event(s) (backend=${result.backend}, ids=[${previewIds}])\n`,
        data: result,
      };
    }

    if (sub === 'summary') {
      const flags = parseCommandFlags(args, {
        commandName: 'telemetry summary',
        booleans: ['--json', '--toon'],
        values: ['--format', '--db', '--flashmob', '--persona', '--limit', '--cwd'],
        numericValues: ['--limit'],
      });
      const outputMode = resolveCliOutputMode(flags);
      const asJson = outputMode === 'json';
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
      const dbPath = resolveOptionalCwdPath(flags.get('--db'), hasExplicitCwd, rawCwd);
      const flashmob = flags.get('--flashmob');
      const persona = flags.get('--persona');
      const limitRaw = flags.get('--limit');
      let limit;
      if (limitRaw !== undefined) {
        if (!/^\d+$/.test(limitRaw)) {
          throw new Error(`Invalid --limit "${limitRaw}": expected positive integer (1..10000)`);
        }
        limit = Number.parseInt(limitRaw, 10);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) {
          throw new Error(`Invalid --limit "${limitRaw}": expected integer between 1 and 10000`);
        }
      }

      const { MAX_TELEMETRY_OUTPUT_BYTES, summarizeTelemetry } = loadWaveTelemetry();
      const report = summarizeTelemetry({
        dbPath,
        flashmob,
        persona,
        limit,
        cwd: resolvedCwd,
        env,
        maxBytes:
          outputMode === 'toon'
            ? MAX_TELEMETRY_OUTPUT_BYTES * 64
            : asJson
              ? MAX_TELEMETRY_OUTPUT_BYTES - 1
              : MAX_TELEMETRY_OUTPUT_BYTES,
      });
      if (outputMode === 'toon') {
        return {
          ok: true,
          stdout: emitBoundedToon(toToonTelemetrySummary(report), MAX_TELEMETRY_OUTPUT_BYTES - 1),
          data: report,
        };
      }
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(report)}\n` : `${formatTelemetrySummaryHuman(report)}\n`,
        data: report,
      };
    }

    if (sub === 'recommend') {
      const flags = parseCommandFlags(args, {
        commandName: 'telemetry recommend',
        booleans: ['--json'],
        values: ['--db', '--persona', '--flashmob', '--cwd'],
      });
      const asJson = flags.has('--json');
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
      const dbPath = resolveOptionalCwdPath(flags.get('--db'), hasExplicitCwd, rawCwd);
      const persona = flags.get('--persona');
      const flashmob = flags.get('--flashmob');

      const { MAX_TELEMETRY_OUTPUT_BYTES, recommendWavePolicy } = loadWaveTelemetry();
      const report = recommendWavePolicy({
        dbPath,
        persona,
        flashmob,
        cwd: resolvedCwd,
        env,
        maxBytes: asJson ? MAX_TELEMETRY_OUTPUT_BYTES - 1 : MAX_TELEMETRY_OUTPUT_BYTES,
      });
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(report)}\n` : `${formatTelemetryRecommendHuman(report)}\n`,
        data: report,
      };
    }

    if (sub === 'export') {
      const flags = parseCommandFlags(args, {
        commandName: 'telemetry export',
        booleans: ['--json'],
        values: ['--out', '--db', '--flashmob', '--persona', '--format', '--cwd'],
      });
      const asJson = flags.has('--json');
      const outFlag = flags.get('--out');
      if (!outFlag) {
        throw new Error('Missing required --out <path>');
      }
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
      const dbPath = resolveOptionalCwdPath(flags.get('--db'), hasExplicitCwd, rawCwd);
      const outPath = resolveOptionalCwdPath(outFlag, hasExplicitCwd, rawCwd);
      const flashmob = flags.get('--flashmob');
      const persona = flags.get('--persona');
      const format = flags.get('--format');

      const { exportTelemetry } = loadWaveTelemetry();
      const receipt = exportTelemetry({
        outPath,
        dbPath,
        flashmob,
        persona,
        format,
        cwd: resolvedCwd,
        env,
      });
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(receipt)}\n`
          : `Exported ${receipt.eventCount} wave event(s) (${receipt.format}, ${receipt.bytesWritten} bytes) to ${receipt.outPath}\n`,
        data: receipt,
      };
    }

    if (sub === 'backfill') {
      const flags = parseCommandFlags(args, {
        commandName: 'telemetry backfill',
        booleans: ['--json', '--no-wins', '--no-lessons'],
        values: ['--dir', '--boards', '--db', '--harness', '--model', '--cwd'],
      });
      const asJson = flags.has('--json');
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
      const dbPath = resolveOptionalCwdPath(flags.get('--db'), hasExplicitCwd, rawCwd);
      const dirFlag = flags.get('--dir');
      const boardsFlag = flags.get('--boards');
      const boards = boardsFlag
        ? boardsFlag.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const { MAX_HQ_OUTPUT_BYTES, backfillTelemetryFromBoards } = loadHqTelemetry();
      const receipt = backfillTelemetryFromBoards({
        cwd: resolvedCwd,
        dir: dirFlag,
        boards,
        dbPath,
        harness: flags.get('--harness'),
        modelId: flags.get('--model'),
        recordWins: !flags.has('--no-wins'),
        recordLessons: !flags.has('--no-lessons'),
        env,
        maxBytes: asJson ? MAX_HQ_OUTPUT_BYTES - 1 : MAX_HQ_OUTPUT_BYTES,
      });
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(receipt)}\n`
          : `Backfilled ${receipt.boardsScanned} board(s): waveEvents=${receipt.waveEventsRecorded}, modelRuns=${receipt.modelRunsRecorded}, wins=${receipt.winsRecorded}, lessons=${receipt.lessonsRecorded}\n`,
        data: receipt,
      };
    }

    if (sub === 'share') {
      const shareHelpText = [
        'Usage:',
        '  crew-flashmob telemetry share status [--enclave] [--period-days <n>] [--json]',
        '  crew-flashmob telemetry share preview [--enclave] [--period-days <n>] [--json]',
        '  crew-flashmob telemetry share on [--endpoint <url>] [--enclave] [--json]',
        '  crew-flashmob telemetry share off [--json]',
        '  crew-flashmob telemetry share send [--enclave] [--period-days <n>] [--dry-run] [--endpoint <url>] [--json]',
      ].join('\n');
      if (args.length === 0 || args[0] === '-h' || args[0] === '--help' || args[0] === 'help') {
        return { ok: true, exitCode: 0, stdout: `${shareHelpText}\n` };
      }
      const action = String(args.shift() || '').trim().toLowerCase();
      if (!['status', 'preview', 'on', 'off', 'send'].includes(action)) {
        throw new Error(`Unknown telemetry share action "${action}".\n${shareHelpText}`);
      }
      const flags = parseCommandFlags(args, {
        commandName: `telemetry share ${action}`,
        booleans: ['--json', '--enclave', '--dry-run', '-h', '--help'],
        values: ['--period-days', '--endpoint', '--config-dir'],
        numericValues: ['--period-days'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${shareHelpText}\n` };
      }
      const asJson = flags.has('--json');
      const enclave = flags.has('--enclave');
      const dryRun = flags.has('--dry-run');
      const configDirFlag = flags.get('--config-dir');
      if (configDirFlag !== undefined && (!configDirFlag.trim() || configDirFlag.trim().split(/[\\/]+/).includes('..'))) {
        throw new FlashmobError('PathTraversal', 'Invalid --config-dir path');
      }
      const endpointFlag = flags.get('--endpoint');
      if (endpointFlag !== undefined && !endpointFlag.trim()) {
        throw new Error('Invalid --endpoint: expected non-empty https:// URL');
      }
      const rawPeriodDays = flags.get('--period-days');
      let periodDays;
      if (rawPeriodDays !== undefined) {
        if (!/^\d+$/.test(rawPeriodDays.trim())) {
          throw new Error(`Invalid --period-days "${rawPeriodDays}": expected integer 1..365`);
        }
        periodDays = Number.parseInt(rawPeriodDays.trim(), 10);
        if (!Number.isSafeInteger(periodDays) || periodDays < 1 || periodDays > 365) {
          throw new Error(`Invalid --period-days "${rawPeriodDays}": expected integer 1..365`);
        }
      }

      const {
        TELEMETRY_SHARING_SCHEMA,
        MAX_FORGE_OUTPUT_BYTES,
        MAX_COMMUNITY_SIGNAL_BYTES,
        CommunityFeedbackError,
        readTelemetrySharingConfig,
        setTelemetrySharingEnabled,
        isTelemetrySharingBlocked,
        buildAnonymizedCommunitySignal,
        serializeAllowlistedCommunitySignal,
        sendCommunitySignal,
        capFeedbackOutput,
      } = loadCommunityFeedback();

      const emitBoundedShareJson = (obj, maxLimit = MAX_FORGE_OUTPUT_BYTES) => {
        const capped = maxLimit === MAX_FORGE_OUTPUT_BYTES ? capFeedbackOutput(obj, MAX_FORGE_OUTPUT_BYTES - 1) : obj;
        const jsonOut = `${JSON.stringify(capped)}\n`;
        if (Buffer.byteLength(jsonOut, 'utf8') > maxLimit) {
          throw new Error(`telemetry share ${action} JSON exceeds ${maxLimit} byte limit`);
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: jsonOut,
          data: capped,
        };
      };

      if (action === 'status') {
        const cfg = readTelemetrySharingConfig({ configDir: configDirFlag, env });
        const block = isTelemetrySharingBlocked({
          configDir: configDirFlag,
          env,
          enclave,
          config: cfg,
        });
        const statusPayload = {
          ok: true,
          schema: TELEMETRY_SHARING_SCHEMA,
          enabled: cfg.enabled,
          blocked: block.blocked,
          blockReason: block.reason,
          endpoint: cfg.endpoint,
          lastSentUtc: cfg.lastSentUtc,
        };
        if (asJson) {
          return emitBoundedShareJson(statusPayload);
        }
        const stateLabel = cfg.enabled
          ? block.blocked
            ? `ON (blocked by ${block.reason})`
            : 'ON (opt-in active)'
          : 'OFF (default — strictly local)';
        return {
          ok: true,
          exitCode: 0,
          stdout: [
            `Crew Community Signal Sharing: ${stateLabel}`,
            `  Endpoint : ${cfg.endpoint}`,
            `  Last Sent: ${cfg.lastSentUtc || 'never'}`,
            `  Preview  : crew-flashmob telemetry share preview`,
          ].join('\n') + '\n',
          data: statusPayload,
        };
      }

      if (action === 'on' || action === 'off') {
        const enableBool = action === 'on';
        const updated = setTelemetrySharingEnabled(enableBool, {
          configDir: configDirFlag,
          endpoint: endpointFlag,
          env,
        });
        const block = isTelemetrySharingBlocked({
          configDir: configDirFlag,
          env,
          enclave,
          config: updated,
        });
        const payload = {
          ok: true,
          schema: TELEMETRY_SHARING_SCHEMA,
          enabled: updated.enabled,
          blocked: block.blocked,
          blockReason: block.reason,
          endpoint: updated.endpoint,
          lastSentUtc: updated.lastSentUtc,
        };
        if (asJson) {
          return emitBoundedShareJson(payload);
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: enableBool
            ? `Enabled opt-in anonymized community signal sharing (${block.blocked ? `currently blocked by ${block.reason}` : `endpoint=${updated.endpoint}`}).\n`
            : 'Disabled community signal sharing (default OFF — all telemetry remains strictly local).\n',
          data: payload,
        };
      }

      if (action === 'preview') {
        const signal = buildAnonymizedCommunitySignal({
          periodDays,
          configDir: configDirFlag,
          env,
        });
        const serialized = serializeAllowlistedCommunitySignal(signal);
        if (asJson) {
          if (serialized.byteLength > MAX_COMMUNITY_SIGNAL_BYTES) {
            throw new Error(`telemetry share preview JSON exceeds ${MAX_COMMUNITY_SIGNAL_BYTES} byte limit`);
          }
          const jsonOut = `${serialized.json}\n`;
          return {
            ok: true,
            exitCode: 0,
            stdout: jsonOut,
            data: serialized.signal,
          };
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: [
            `Anonymized Community Signal Preview (${serialized.byteLength} / ${MAX_COMMUNITY_SIGNAL_BYTES} B — zero prompts, paths, or prose):`,
            JSON.stringify(serialized.signal, null, 2),
          ].join('\n') + '\n',
          data: serialized.signal,
        };
      }

      if (action === 'send') {
        const cfg = readTelemetrySharingConfig({ configDir: configDirFlag, env });
        const block = isTelemetrySharingBlocked({
          configDir: configDirFlag,
          env,
          enclave,
          config: cfg,
        });
        if (!dryRun && block.blocked) {
          throw new CommunityFeedbackError(
            'TelemetrySharingBlocked',
            `Community signal sharing is blocked (${block.reason}). Run 'crew-flashmob telemetry share on' to opt in.`,
            { blocked: true, reason: block.reason }
          );
        }
        return {
          ok: true,
          stdout: '',
          asyncTask: async () => {
            const receipt = await sendCommunitySignal({
              configDir: configDirFlag,
              endpoint: endpointFlag,
              periodDays,
              dryRun,
              enclave,
              env,
              fetchImpl: io.fetchImpl,
            });
            const capped = capFeedbackOutput(receipt, MAX_FORGE_OUTPUT_BYTES - 1);
            const jsonOut = `${JSON.stringify(capped)}\n`;
            if (asJson && Buffer.byteLength(jsonOut, 'utf8') > MAX_FORGE_OUTPUT_BYTES) {
              throw new Error(`telemetry share send JSON exceeds ${MAX_FORGE_OUTPUT_BYTES} byte limit`);
            }
            const human = dryRun
              ? `Dry-run community signal validated (${capped.byteLength} B -> ${capped.endpoint}, blocked=${capped.blocked}).\n`
              : `Sent anonymized community signal (${capped.byteLength} B, HTTP ${capped.status}) -> ${capped.endpoint} at ${capped.sentAtUtc}\n`;
            return {
              ok: true,
              exitCode: 0,
              stdout: asJson ? jsonOut : human,
              data: capped,
            };
          },
        };
      }
    }

    throw new Error(`Unknown telemetry subcommand: ${sub || '(missing)'}`);
  }

  if (cmd === 'lessons') {
    const lessonsHelpText = [
      'Usage:',
      '  crew-flashmob lessons record [--category <c>] [--persona <id>] [--severity high|medium|low] [--scope repo|global|both] [--title <t>] [--lesson <text>] [--tags <t1,t2>] [--flashmob <slug>] [--cwd <d>] [--json]',
      '  crew-flashmob lessons list [--scope repo|global|all] [--category <c>] [--persona <id>] [--cwd <d>] [--json]',
      '  crew-flashmob lessons backfill [--dir <d>] [--boards <p1,p2>] [--cwd <d>] [--json]',
      '  crew-flashmob lessons inject [--persona <id>] [--kind worker|verifier] [--cwd <d>] [--json]',
    ].join('\n');
    if (args.length === 0 || (args.length === 1 && (args[0] === '-h' || args[0] === '--help'))) {
      return { ok: true, exitCode: 0, stdout: `${lessonsHelpText}\n` };
    }
    const sub = args.shift();
    if (args.includes('--help') || args.includes('-h')) {
      return { ok: true, exitCode: 0, stdout: `${lessonsHelpText}\n` };
    }
    const {
      MAX_LESSONS_OUTPUT_BYTES,
      recordLessons,
      listLessons,
      buildLessonsBriefDirective,
    } = loadLessonsStore();

    if (sub === 'record') {
      const flags = parseCommandFlags(args, {
        commandName: 'lessons record',
        booleans: ['--json'],
        values: ['--category', '--persona', '--severity', '--scope', '--title', '--lesson', '--tags', '--flashmob', '--slice', '--cwd'],
        allowFreeTextValues: ['--title', '--lesson'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const titleFlag = flags.get('--title');
      const lessonFlag = flags.get('--lesson');
      let payload;
      if (titleFlag || lessonFlag) {
        payload = {
          category: flags.get('--category'),
          personaId: flags.get('--persona') || 'coordinator',
          severity: flags.get('--severity') || 'medium',
          title: titleFlag || lessonFlag,
          lesson: lessonFlag || titleFlag,
          tags: flags.get('--tags') ? flags.get('--tags').split(',').map((s) => s.trim()).filter(Boolean) : [],
          flashmobSlug: flags.get('--flashmob') || '',
          sliceId: flags.get('--slice') || '',
        };
      } else {
        const raw = readStdin(MAX_STDIN_BYTES);
        if (!raw || !raw.trim()) {
          throw new Error('Provide --title / --lesson flags or JSON lesson object/array on stdin');
        }
        try {
          payload = JSON.parse(raw);
        } catch (err) {
          throw new Error(`Invalid JSON on stdin: ${err.message}`);
        }
      }
      const res = recordLessons(payload, {
        cwd: resolvedCwd,
        env,
        scope: flags.get('--scope') || 'both',
        source: 'coordinator-manual',
        flashmobSlug: flags.get('--flashmob') || '',
        personaId: flags.get('--persona') || 'coordinator',
      });
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(res)}\n`
          : `Recorded ${res.accepted} lesson(s) (repoAdded=${res.repo ? res.repo.added : 0}, globalAdded=${res.global ? res.global.added : 0})\n`,
        data: res,
      };
    }

    if (sub === 'list') {
      const flags = parseCommandFlags(args, {
        commandName: 'lessons list',
        booleans: ['--json'],
        values: ['--scope', '--category', '--persona', '--cwd'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const report = listLessons({
        cwd: resolvedCwd,
        env,
        scope: flags.get('--scope') || 'all',
        category: flags.get('--category'),
        persona: flags.get('--persona'),
        maxBytes: asJson ? MAX_LESSONS_OUTPUT_BYTES - 1 : MAX_LESSONS_OUTPUT_BYTES,
      });
      const human = report.lessons.length === 0
        ? `No lessons recorded yet (${report.repoLessonsPath}).\n`
        : [
            `Crew Lessons (${report.lessons.length}/${report.totalCount}):`,
            ...report.lessons.map((l) => `  - [${l.category}/${l.severity}] (${l.personaId}, x${l.occurrences}) ${l.title}: ${l.lesson}`),
          ].join('\n') + '\n';
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(report)}\n` : human,
        data: report,
      };
    }

    if (sub === 'backfill') {
      const flags = parseCommandFlags(args, {
        commandName: 'lessons backfill',
        booleans: ['--json'],
        values: ['--dir', '--boards', '--cwd'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const boardsFlag = flags.get('--boards');
      const boards = boardsFlag
        ? boardsFlag.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const { MAX_HQ_OUTPUT_BYTES, backfillTelemetryFromBoards } = loadHqTelemetry();
      const receipt = backfillTelemetryFromBoards({
        cwd: resolvedCwd,
        dir: flags.get('--dir'),
        boards,
        recordWins: false,
        recordLessons: true,
        env,
        maxBytes: asJson ? MAX_HQ_OUTPUT_BYTES - 1 : MAX_HQ_OUTPUT_BYTES,
      });
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(receipt)}\n`
          : `Backfilled lessons from ${receipt.boardsScanned} board(s): lessonsAdded=${receipt.lessonsRecorded}\n`,
        data: receipt,
      };
    }

    if (sub === 'inject') {
      const flags = parseCommandFlags(args, {
        commandName: 'lessons inject',
        booleans: ['--json'],
        values: ['--persona', '--kind', '--cwd'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const directive = buildLessonsBriefDirective({
        cwd: resolvedCwd,
        env,
        personaId: flags.get('--persona') || '',
        kind: flags.get('--kind') || 'worker',
      });
      const res = {
        ok: true,
        hasDirective: Boolean(directive),
        bytes: directive ? Buffer.byteLength(directive, 'utf8') : 0,
        directive: directive || '',
      };
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(res)}\n` : (directive ? `${directive}\n` : ''),
        data: res,
      };
    }

    throw new Error(`Unknown lessons subcommand: ${sub || '(missing)'}`);
  }

  if (cmd === 'audit-plan') {
    const auditPlanHelpText = [
      'Usage:',
      '  crew-flashmob audit-plan [--name <slug>] [--host <id>] [--team <id>] [--target <paths>] [--buckets <list>] [--personas <list>] [--baseline <p1,p2,...>] [--architecture flat|funnel|auto] [--max-shard-kb <n>] [--max-subsystem-kb <n>] [--max-turns <n>] [--spark auto|on|off] [--forge confirm|auto|off] [--graph <p>] [--write-artifacts] [--no-cache] [--no-shard] [--cwd <d>] [--json] [--format json|toon]',
    ].join('\n');
    if (args.includes('-h') || args.includes('--help')) {
      return { ok: true, exitCode: 0, stdout: `${auditPlanHelpText}\n` };
    }
    const flags = parseCommandFlags(args, {
      commandName: 'audit-plan',
      booleans: ['--json', '--toon', '--no-shard', '--write-artifacts', '--no-cache'],
      values: [
        '--format',
        '--name',
        '--host',
        '--target',
        '--buckets',
        '--personas',
        '--team',
        '--baseline',
        '--cwd',
        '--max-shard-kb',
        '--architecture',
        '--max-subsystem-kb',
        '--max-turns',
        '--spark',
        '--forge',
        '--graph',
      ],
      numericValues: ['--max-shard-kb', '--max-subsystem-kb', '--max-turns'],
    });
    const outputMode = resolveCliOutputMode(flags);
    const asJson = outputMode === 'json';
    const noShard = flags.has('--no-shard');
    const writeArtifacts = flags.has('--write-artifacts');
    const useCache = !flags.has('--no-cache');
    const archRaw = (flags.get('--architecture') || 'flat').trim().toLowerCase();
    if (archRaw !== 'flat' && archRaw !== 'funnel' && archRaw !== 'auto') {
      throw new Error(`Invalid --architecture "${archRaw}": expected flat, funnel, or auto`);
    }
    const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
    let maxShardKb;
    const maxShardKbRaw = flags.get('--max-shard-kb');
    if (maxShardKbRaw !== undefined) {
      const parsedKb = Number(String(maxShardKbRaw).trim());
      if (!String(maxShardKbRaw).trim() || !Number.isFinite(parsedKb) || parsedKb <= 0 || parsedKb > 16384) {
        throw new Error(`Invalid --max-shard-kb "${maxShardKbRaw}": expected number between 0.5 and 16384`);
      }
      maxShardKb = parsedKb;
    }
    let maxSubsystemKb;
    const maxSubRaw = flags.get('--max-subsystem-kb');
    if (maxSubRaw !== undefined) {
      const parsedSubKb = Number(String(maxSubRaw).trim());
      if (!String(maxSubRaw).trim() || !Number.isFinite(parsedSubKb) || parsedSubKb <= 0 || parsedSubKb > 4096) {
        throw new Error(`Invalid --max-subsystem-kb "${maxSubRaw}": expected number between 1 and 4096`);
      }
      maxSubsystemKb = parsedSubKb;
    }
    let maxTurns;
    const maxTurnsRaw = flags.get('--max-turns');
    if (maxTurnsRaw !== undefined) {
      const parsedTurns = Number(String(maxTurnsRaw).trim());
      if (!Number.isInteger(parsedTurns) || parsedTurns < 10 || parsedTurns > DEFAULT_AGENT_TURN_LIMITS.hardMax) {
        throw new Error(`Invalid --max-turns "${maxTurnsRaw}": expected integer between 10 and ${DEFAULT_AGENT_TURN_LIMITS.hardMax}`);
      }
      maxTurns = parsedTurns;
    }
    const baselineRaw = flags.get('--baseline');
    let baselinePaths;
    if (baselineRaw !== undefined) {
      baselinePaths = baselineRaw.split(',').map((s) => s.trim()).filter(Boolean);
      if (baselinePaths.length === 0) {
        throw new Error('Missing value for --baseline <path1,path2,...>');
      }
    }
    const { planFullCrewAudit } = loadReportAggregate();
    const { resolvePersonaSkillPaths, resolvePersonaPluginDirs } = loadCrewInfra();
    const splitCsv = (val) =>
      typeof val === 'string' && val.trim()
        ? val.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
    const rawHostFlag = flags.get('--host');
    let effectiveHost = typeof rawHostFlag === 'string' && rawHostFlag.trim() ? rawHostFlag.trim().toLowerCase() : 'auto';
    if (effectiveHost === 'auto') {
      const detected = detectRuntimeHarness(env, null);
      effectiveHost = detected.host || 'claude';
    }
    const auditTeam = resolveOptionalTeamFlag(flags.get('--team'), { cwd: resolvedCwd, env });
    const requestedPersonas = mergePersonasWithTeam(splitCsv(flags.get('--personas')), auditTeam);
    const requestedLanes = requestedPersonas
      ? Object.entries(LANE_SPECS)
          .filter(([, spec]) => requestedPersonas.includes(spec.persona))
          .map(([lane]) => ({ lane }))
      : Object.keys(LANE_SPECS).map((lane) => ({ lane }));
    const allAuditSkills = collectFlashmobRequestSkills({ slices: requestedLanes });
    const allAuditPersonas = collectFlashmobRequestPersonas({ slices: requestedLanes });
    const skillPaths = VALID_HOSTS.has(effectiveHost)
      ? resolvePersonaSkillPaths(env, effectiveHost, allAuditSkills)
      : {};
    const pluginDirs = VALID_HOSTS.has(effectiveHost)
      ? resolvePersonaPluginDirs(env, effectiveHost, allAuditPersonas)
      : {};

    const auditSparkMode = parseOptionalSparkFlag(
      flags.get('--spark') !== undefined
        ? flags.get('--spark')
        : auditTeam && auditTeam.defaultSpark
          ? auditTeam.defaultSpark
          : undefined
    );
    parseOptionalForgeFlag(
      flags.get('--forge') !== undefined
        ? flags.get('--forge')
        : auditTeam && auditTeam.defaultForge
          ? auditTeam.defaultForge
          : undefined
    );

    const buildFunnelAuditPlan = (decisionReason) => {
      const {
        runStage0Index,
        planStage1SubsystemWaves,
        loadDossierCache,
        planStage2SpecialistWaves,
      } = loadFunnelAudit();
      const auditName = flags.get('--name') || 'full-audit';
      const stage0 = runStage0Index(resolvedCwd, {
        target: splitCsv(flags.get('--target')),
        graphPath: flags.get('--graph'),
        maxSubsystemKb,
      });
      const cacheObj = loadDossierCache(resolvedCwd, auditName);
      const stage1 = planStage1SubsystemWaves(stage0, {
        name: auditName,
        host: effectiveHost,
        cwd: resolvedCwd,
        cacheObj,
        useCache,
        writeArtifacts,
        maxTurns,
        skillPaths,
        pluginDirs,
        env,
      });
      const stage2Preview = planStage2SpecialistWaves(stage0, cacheObj, {
        name: auditName,
        host: effectiveHost,
        cwd: resolvedCwd,
        buckets: splitCsv(flags.get('--buckets')),
        personas: requestedPersonas,
        writeArtifacts: false,
        maxTurns,
        skillPaths,
        pluginDirs,
        sparkMode: auditSparkMode,
        env,
      });
      const {
        MAX_FUNNEL_OUTPUT_BYTES,
        summarizeCompactMicroSpark,
        capFunnelPlanOutput,
      } = loadFunnelAudit();
      const cappedStage1 = capFunnelPlanOutput(stage1, Math.floor(MAX_FUNNEL_OUTPUT_BYTES * 0.6));
      const compactStage2Spark = summarizeCompactMicroSpark(stage2Preview.microSpark);
      const funnelPlan = {
        schemaVersion: 1,
        mode: 'funnel-3-stage-read-only-audit',
        architecture: 'funnel',
        architectureReason: decisionReason,
        name: stage1.name,
        host: effectiveHost,
        target: stage0.target,
        hasWebUi: Boolean(stage0.hasWebUi),
        activePersonas: stage1.activePersonas || ['flashmob', 'propellerhead'],
        pluginDirs: stage1.pluginDirs || [],
        stage0Summary: {
          graphSource: stage0.graphSource,
          totalFiles: stage0.totalFiles,
          totalBytes: stage0.totalBytes,
          hasWebUi: Boolean(stage0.hasWebUi),
          subsystemCount: stage0.subsystemCount,
          crossSubsystemEdgeCount: stage0.crossSubsystemEdges.length,
          sourceToSinkChainCount: stage0.directBypassSignals.sourceToSinkChains.length,
        },
        stage1: cappedStage1,
        stage2Preview: {
          tier: stage2Preview.tier,
          feedMode: stage2Preview.feedMode,
          ...(compactStage2Spark ? { microSpark: compactStage2Spark } : {}),
          totalAgents: stage2Preview.totalAgents,
          waveCount: stage2Preview.waveCount,
          activePersonas: stage2Preview.activePersonas || [],
          pluginDirs: stage2Preview.pluginDirs || [],
          boardPaths: stage2Preview.boardPaths,
        },
        waves: cappedStage1.waves,
        boardPaths: stage1.boardPaths,
      };
      if (writeArtifacts) {
        const { persistAuditPlanArtifacts } = loadTurnCapControl();
        const persisted = persistAuditPlanArtifacts(
          resolvedCwd,
          { ...funnelPlan, waves: stage1.waves, stage1 },
          { env }
        );
        funnelPlan.planPath = persisted.planPath;
        funnelPlan.checkpointPath = persisted.checkpointPath;
      }
      const funnelReportFlags = [
        funnelPlan.planPath ? `--plan ${funnelPlan.planPath}` : '',
        funnelPlan.checkpointPath ? `--checkpoint ${funnelPlan.checkpointPath}` : '',
        !funnelPlan.planPath && !funnelPlan.checkpointPath ? '--require-verification' : '',
      ]
        .filter(Boolean)
        .join(' ');
      const human = [
        `3-Stage Graph-Guided Funnel Audit Plan: ${funnelPlan.name} (${decisionReason})`,
        formatFunnelIndexHuman(stage0, stage1.cacheSummary),
        formatFunnelPlanHuman(stage1),
        `  Next Stage 2 (after ingesting Stage 1 boards): crew-flashmob funnel ingest --name ${funnelPlan.name} --boards ${stage1.boardPaths.join(',') || '<stage1-boards>'} && crew-flashmob funnel plan --stage 2 --name ${funnelPlan.name}`,
        `  Aggregate & Visualize: crew-flashmob report --boards ${stage1.boardPaths.join(',') || '<boards>'} ${funnelReportFlags} --out audit-report.md --html audit-report.html --assets-dir audit-charts`,
      ].join('\n');
      if (outputMode === 'toon') {
        return {
          ok: true,
          stdout: emitBoundedToon(toToonFunnelAuditPlanEnvelope(funnelPlan, stage1), MAX_FUNNEL_OUTPUT_BYTES - 1),
          data: funnelPlan,
        };
      }
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(funnelPlan)}\n` : `${human}\n`,
        data: funnelPlan,
      };
    };

    if (archRaw === 'funnel') {
      return buildFunnelAuditPlan('Explicit --architecture=funnel selected.');
    }

    const auditPlan = planFullCrewAudit({
      name: flags.get('--name'),
      host: rawHostFlag,
      target: splitCsv(flags.get('--target')),
      buckets: splitCsv(flags.get('--buckets')),
      personas: requestedPersonas,
      baseline: baselinePaths,
      cwd: resolvedCwd,
      maxShardKb,
      noShard,
      maxTurns,
      skillPaths,
      pluginDirs,
      env,
    });

    if (archRaw === 'auto' && auditPlan.coverageManifest) {
      const { shouldPromoteToFunnel } = loadFunnelAudit();
      const decision = shouldPromoteToFunnel({
        totalBytes: auditPlan.coverageManifest.totalBytes,
        totalFiles: auditPlan.coverageManifest.totalFiles,
        shardCount: auditPlan.coverageManifest.shards.length,
      });
      if (decision.promoted) {
        return buildFunnelAuditPlan(decision.reason);
      }
      auditPlan.architecture = 'flat';
      auditPlan.architectureReason = decision.reason;
    }

    if (writeArtifacts) {
      const { persistAuditPlanArtifacts } = loadTurnCapControl();
      const persisted = persistAuditPlanArtifacts(resolvedCwd, auditPlan, { env });
      auditPlan.planPath = persisted.planPath;
      auditPlan.checkpointPath = persisted.checkpointPath;
    }

    if (outputMode === 'toon') {
      return {
        ok: true,
        stdout: emitBoundedToon(toToonFlatAuditPlan(auditPlan)),
        data: auditPlan,
      };
    }
    return {
      ok: true,
      stdout: asJson ? `${JSON.stringify(auditPlan, null, 2)}\n` : `${formatAuditPlanHuman(auditPlan)}\n`,
      data: auditPlan,
    };
  }

  if (cmd === 'audit-resume') {
    const flags = parseCommandFlags(args, {
      commandName: 'audit-resume',
      booleans: ['--json', '--full-json'],
      values: ['--name', '--plan', '--boards', '--max-turns', '--cwd'],
      numericValues: ['--max-turns'],
    });
    const fullJson = flags.has('--full-json');
    const asJson = flags.has('--json') || fullJson;
    const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
    let maxTurns;
    const maxTurnsRaw = flags.get('--max-turns');
    if (maxTurnsRaw !== undefined) {
      const parsedTurns = Number(String(maxTurnsRaw).trim());
      if (!Number.isInteger(parsedTurns) || parsedTurns < 10 || parsedTurns > DEFAULT_AGENT_TURN_LIMITS.hardMax) {
        throw new Error(`Invalid --max-turns "${maxTurnsRaw}": expected integer between 10 and ${DEFAULT_AGENT_TURN_LIMITS.hardMax}`);
      }
      maxTurns = parsedTurns;
    }
    const boardsRaw = flags.get('--boards');
    const boardPaths = typeof boardsRaw === 'string' && boardsRaw.trim()
      ? boardsRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const { buildAuditResumePlan, capTurnCapJsonOutput } = loadTurnCapControl();
    const resumePlan = buildAuditResumePlan({
      cwd: resolvedCwd,
      name: flags.get('--name') || undefined,
      planPath: flags.get('--plan') || undefined,
      boardPaths,
      maxTurns,
      env,
    });
    const outPayload = fullJson ? resumePlan : capTurnCapJsonOutput(resumePlan);
    const humanLines = [
      `CrewFlashMob Audit Resume: ${resumePlan.name} (status=${resumePlan.status}, maxTurns=${resumePlan.recommendedMaxTurns})`,
      `  Preserved on Disk: ${resumePlan.completedCount} completed agent(s) skipped · ${resumePlan.alreadyCoveredFileCount} covered file(s) · ${resumePlan.totalFindingsPreservedOnDisk} finding(s)`,
      `  Remaining to Run : ${resumePlan.remainingAgentCount} agent(s) across ${resumePlan.waves.length} wave(s)`,
      `  Checkpoint       : ${resumePlan.checkpointPath} (plan=${resumePlan.planPath})`,
      ...resumePlan.waves.map(
        (w) =>
          `  Wave ${w.wave} (${w.flashmob}, ${w.sliceCount} remaining, maxTurns=${w.recommendedMaxTurns} -> ${w.boardPath}): ${w.members.map((m) => `@${m.handle}[${m.resumeState}]`).join(', ')}`
      ),
      `  Report Command   : ${resumePlan.reportCommand}`,
    ];
    return {
      ok: true,
      exitCode: 0,
      stdout: asJson
        ? `${JSON.stringify(fullJson ? resumePlan : outPayload, fullJson ? null : undefined, fullJson ? 2 : undefined)}\n`
        : `${humanLines.join('\n')}\n`,
      data: outPayload,
    };
  }

  if (cmd === 'turn-cap') {
    const turnCapHelpText = [
      'Usage:',
      '  crew-flashmob turn-cap config [--default-quit true|false] [--timeout <sec>] [--raise-step <n>] [--max-cap <n>] [--json]',
      '  crew-flashmob turn-cap size [--target <paths>] [--bytes <n>] [--files <n>] [--corpus auto|code|documents|data|mixed] [--role audit|worker|solo|verifier] [--trust-boundary] [--cwd <d>] [--json]',
      '  crew-flashmob turn-cap prompt [--name <slug>] [--plan <p>] [--boards <p1,p2>] [--handle <h>] [--turns <n>] [--limit <n>] [--remaining <text>] [--timeout <sec>] [--answer <y|n|num>] [--non-interactive] [--cwd <d>] [--json]',
      '  crew-flashmob turn-cap checkpoint --name <slug> [--plan <p>] [--boards <p1,p2>] [--reason <text>] [--max-turns <n>] [--cwd <d>] [--json]',
      '  crew-flashmob turn-cap status --name <slug> [--cwd <d>] [--json]',
    ].join('\n');
    const sub = String(args[0] || '').trim().toLowerCase();
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      return { ok: true, exitCode: 0, stdout: `${turnCapHelpText}\n` };
    }
    const subArgs = args.slice(1);
    if (subArgs.includes('--help') || subArgs.includes('-h')) {
      return { ok: true, exitCode: 0, stdout: `${turnCapHelpText}\n` };
    }
    const {
      readTurnCapConfig,
      updateTurnCapConfig,
      promptTurnCapDecision,
      saveAuditCheckpoint,
      loadAuditCheckpoint,
    } = loadTurnCapControl();

    if (sub === 'config') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'turn-cap config',
        booleans: ['--json'],
        values: ['--default-quit', '--timeout', '--raise-step', '--max-cap'],
        numericValues: ['--timeout', '--raise-step', '--max-cap'],
      });
      const asJson = flags.has('--json');
      const hasUpdates =
        flags.get('--default-quit') !== undefined ||
        flags.get('--timeout') !== undefined ||
        flags.get('--raise-step') !== undefined ||
        flags.get('--max-cap') !== undefined;
      const result = hasUpdates
        ? updateTurnCapConfig(
            {
              ...(flags.get('--default-quit') !== undefined ? { default_quit: flags.get('--default-quit') } : {}),
              ...(flags.get('--timeout') !== undefined ? { promptTimeoutSeconds: flags.get('--timeout') } : {}),
              ...(flags.get('--raise-step') !== undefined ? { raiseStepTurns: flags.get('--raise-step') } : {}),
              ...(flags.get('--max-cap') !== undefined ? { maxCapTurns: flags.get('--max-cap') } : {}),
            },
            env
          )
        : { config: readTurnCapConfig(env), configPath: '$CREW_CONFIG_DIR/turn-cap.json' };
      const cfg = result.config;
      const human = [
        `CrewFlashMob Turn-Cap Policy (${result.configPath}):`,
        `  default_quit         : ${cfg.default_quit} (${cfg.default_quit ? 'stop & checkpoint on timer expiry' : 'auto-raise cap on timer expiry'})`,
        `  promptTimeoutSeconds : ${cfg.promptTimeoutSeconds}s`,
        `  raiseStepTurns       : +${cfg.raiseStepTurns} turns`,
        `  maxCapTurns          : ${cfg.maxCapTurns} turns`,
      ].join('\n');
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(result)}\n` : `${human}\n`,
        data: result,
      };
    }

    if (sub === 'size') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'turn-cap size',
        booleans: ['--json', '--trust-boundary'],
        values: ['--target', '--bytes', '--files', '--corpus', '--role', '--cwd'],
        numericValues: ['--bytes', '--files'],
      });
      const asJson = flags.has('--json');
      const role = String(flags.get('--role') || 'audit').trim().toLowerCase();
      if (!['audit', 'worker', 'solo', 'verifier'].includes(role)) {
        throw new Error(`Invalid --role "${role}": expected audit, worker, solo, or verifier`);
      }
      const corpusArg = flags.get('--corpus') ? String(flags.get('--corpus')).trim().toLowerCase() : 'auto';
      if (!['auto', 'code', 'documents', 'data', 'mixed'].includes(corpusArg)) {
        throw new Error(`Invalid --corpus "${corpusArg}": expected auto, code, documents, data, or mixed`);
      }
      const explicitBytes = flags.get('--bytes') !== undefined ? Number(flags.get('--bytes')) : null;
      const explicitFiles = flags.get('--files') !== undefined ? Number(flags.get('--files')) : null;
      let scannedBytes = 0;
      let scannedFileCount = 0;
      let scannedFiles = [];
      let hasTrustBoundary = flags.has('--trust-boundary');
      if (explicitBytes === null && explicitFiles === null) {
        const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
        const { scanAuditTargetFiles, loadTrustBoundaryFiles } = require('../lib/audit-coverage');
        const targetRaw = flags.get('--target');
        const targets = targetRaw
          ? targetRaw.split(',').map((s) => s.trim()).filter(Boolean)
          : ['.'];
        const scan = scanAuditTargetFiles(resolvedCwd, targets);
        scannedBytes = scan.totalBytes || 0;
        scannedFileCount = scan.totalFiles || 0;
        scannedFiles = scan.files || [];
        if (!hasTrustBoundary) {
          const tb = loadTrustBoundaryFiles(resolvedCwd);
          hasTrustBoundary = Array.isArray(tb) && tb.length > 0;
        }
      }
      const budget = computeWorkAnchoredTurnBudget({
        role,
        bytes: explicitBytes !== null ? explicitBytes : scannedBytes,
        fileCount: explicitFiles !== null ? explicitFiles : scannedFileCount,
        totalJobBytes: explicitBytes !== null ? explicitBytes : scannedBytes,
        totalJobFiles: explicitFiles !== null ? explicitFiles : scannedFileCount,
        files: scannedFiles,
        corpusKind: corpusArg === 'auto' ? null : corpusArg,
        hasTrustBoundary,
      });
      const human = [
        `Work-Anchored Turn Budget (${budget.tier.toUpperCase()} · ${budget.corpusKind} corpus · role=${budget.role}):`,
        `  Recommended : ${budget.recommendedMaxTurns} turns (hardMax=${budget.hardMax})`,
        `  Volume      : ${budget.totalJobBytes} bytes across ${budget.totalJobFiles} file(s)/item(s)`,
        `  Multiplier  : ${budget.complexityMultiplier}x (trustBoundaryBoost=+${budget.trustBoundaryBoost}, crossContextBoost=+${budget.crossContextBoost})`,
        `  Rationale   : ${budget.rationale}`,
      ].join('\n');
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(budget)}\n` : `${human}\n`,
        data: budget,
      };
    }

    if (sub === 'checkpoint') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'turn-cap checkpoint',
        booleans: ['--json'],
        values: ['--name', '--plan', '--boards', '--reason', '--max-turns', '--cwd'],
        numericValues: ['--max-turns'],
        allowFreeTextValues: ['--reason'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const boardsRaw = flags.get('--boards');
      const boardPaths = typeof boardsRaw === 'string' && boardsRaw.trim()
        ? boardsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const nextMaxTurns = flags.get('--max-turns') !== undefined ? Number(flags.get('--max-turns')) : undefined;
      const checkpoint = saveAuditCheckpoint({
        cwd: resolvedCwd,
        name: flags.get('--name') || undefined,
        planPath: flags.get('--plan') || undefined,
        boardPaths,
        pauseReason: flags.get('--reason') || 'manual_checkpoint',
        nextMaxTurns,
        env,
      });
      const human = [
        `Saved Audit Checkpoint: ${checkpoint.name} (${checkpoint.checkpointPath})`,
        `  Status    : ${checkpoint.status} | Completed: ${checkpoint.completedHandles.length} | Partial: ${checkpoint.partialHandles.length} | Pending: ${checkpoint.pendingHandles.length}`,
        `  Covered   : ${checkpoint.coveredFiles.length} file(s) | Findings preserved: ${checkpoint.totalFindingsOnDisk}`,
        `  Resume    : ${checkpoint.resumeCommand}`,
      ].join('\n');
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(checkpoint)}\n` : `${human}\n`,
        data: checkpoint,
      };
    }

    if (sub === 'status') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'turn-cap status',
        booleans: ['--json'],
        values: ['--name', '--cwd'],
      });
      const asJson = flags.has('--json');
      const name = flags.get('--name');
      if (!name) throw new Error('turn-cap status requires --name <slug>');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const checkpoint = loadAuditCheckpoint(resolvedCwd, name);
      if (!checkpoint) {
        const missing = { exists: false, name, config: readTurnCapConfig(env) };
        return {
          ok: true,
          exitCode: 0,
          stdout: asJson
            ? `${JSON.stringify(missing)}\n`
            : `No saved audit checkpoint found for '${name}' under .crew/audit/${name}/checkpoint.json\n`,
          data: missing,
        };
      }
      const payload = { exists: true, checkpoint, config: readTurnCapConfig(env) };
      const human = [
        `Audit Checkpoint Status: ${checkpoint.name} (status=${checkpoint.status})`,
        `  Completed: ${checkpoint.completedHandles.length} | Partial (turn-cap): ${checkpoint.partialHandles.length} | Pending: ${checkpoint.pendingHandles.length}`,
        `  Covered Files: ${checkpoint.coveredFiles.length} | Findings on Disk: ${checkpoint.totalFindingsOnDisk}`,
        `  Resume Command: ${checkpoint.resumeCommand}`,
      ].join('\n');
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(payload)}\n` : `${human}\n`,
        data: payload,
      };
    }

    if (sub === 'prompt') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'turn-cap prompt',
        booleans: ['--json', '--non-interactive'],
        values: ['--name', '--plan', '--boards', '--handle', '--turns', '--limit', '--remaining', '--timeout', '--answer', '--cwd'],
        numericValues: ['--turns', '--limit', '--timeout'],
        allowFreeTextValues: ['--remaining', '--answer'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const auditName = flags.get('--name') || undefined;
      const planPath = flags.get('--plan') || undefined;
      const boardsRaw = flags.get('--boards');
      const boardPaths = typeof boardsRaw === 'string' && boardsRaw.trim()
        ? boardsRaw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;
      const timeoutSec = flags.get('--timeout') !== undefined ? Number(flags.get('--timeout')) : undefined;
      const currentLimit = flags.get('--limit') !== undefined ? Number(flags.get('--limit')) : undefined;
      const currentTurns = flags.get('--turns') !== undefined ? Number(flags.get('--turns')) : undefined;

      const executePrompt = async () => {
        const decision = await promptTurnCapDecision({
          handle: flags.get('--handle') || 'audit-agent',
          currentTurns,
          currentLimit,
          remaining: flags.get('--remaining') || null,
          timeoutMs: Number.isFinite(timeoutSec) && timeoutSec > 0 ? timeoutSec * 1000 : undefined,
          answer: flags.get('--answer'),
          nonInteractive: flags.has('--non-interactive'),
          env,
        });
        let checkpoint = null;
        if (decision.decision === 'stop' && (auditName || planPath)) {
          try {
            checkpoint = saveAuditCheckpoint({
              cwd: resolvedCwd,
              name: auditName,
              planPath,
              boardPaths,
              status: decision.timedOut ? 'paused_timeout' : 'paused_turn_cap',
              pauseReason: decision.reason,
              defaultQuitApplied: Boolean(decision.default_quit && decision.decision === 'stop'),
              currentLimit: decision.currentLimit,
              nextMaxTurns: decision.suggestedMaxTurns,
              env,
            });
          } catch {
            // Checkpoint save is best-effort when plan.json was not yet persisted
          }
        }
        const payload = {
          ...decision,
          ...(checkpoint ? { checkpointPath: checkpoint.checkpointPath, resumeCommand: checkpoint.resumeCommand } : {}),
        };
        const human =
          decision.decision === 'raise'
            ? `Turn Cap Raised -> ${decision.newMaxTurns} turns (reason=${decision.reason})\n`
            : `Audit Stopped & Checkpointed (reason=${decision.reason}, default_quit=${decision.default_quit})${checkpoint ? `\n  Checkpoint: ${checkpoint.checkpointPath}\n  Resume    : ${checkpoint.resumeCommand}` : ''}\n`;
        return {
          ok: true,
          exitCode: decision.decision === 'stop' ? 2 : 0,
          stdout: asJson ? `${JSON.stringify(payload)}\n` : human,
          data: payload,
        };
      };

      return {
        ok: true,
        exitCode: 0,
        stdout: '',
        asyncTask: executePrompt,
      };
    }

    throw new Error(`Unknown turn-cap subcommand '${sub}'. Expected config, size, prompt, checkpoint, or status.`);
  }

  if (cmd === 'style') {
    const styleHelpText = [
      'Usage:',
      '  crew-flashmob style train (--from-files <p1,p2> | --from-git | --stdin) [--author <name>] [--limit <n>] [--agent <id>] [--scope-thinking all|none|<list>] [--scope-voice all|comms|none|<list>] [--thinking <csv>] [--avoid <csv>] [--cwd <d>] [--json]',
      '  crew-flashmob style set [--agent <id>] [--scope-thinking all|none|<list>] [--scope-voice all|comms|none|<list>] [--thinking <csv>] [--depth concise|balanced|deep] [--skepticism low|medium|high] [--tone <text>] [--avoid <csv>] [--exemplar <text>] [--contractions true|false] [--bullets true|false] [--emoji true|false] [--exclamations true|false] [--max-bytes <n>] [--enable|--disable] [--json]',
      '  crew-flashmob style show [--agent <id>] [--for <persona>] [--json]',
      '  crew-flashmob style lint (--file <p> | --stdin) [--agent <id>] [--cwd <d>] [--json]',
      '  crew-flashmob style reset [--agent <id>] [--all] [--json]',
    ].join('\n');
    const sub = String(args[0] || '').trim().toLowerCase();
    if (!sub || sub === '--help' || sub === '-h' || sub === 'help') {
      return { ok: true, exitCode: 0, stdout: `${styleHelpText}\n` };
    }
    const subArgs = args.slice(1);
    if (subArgs.includes('--help') || subArgs.includes('-h')) {
      return { ok: true, exitCode: 0, stdout: `${styleHelpText}\n` };
    }
    const {
      readUserStyleProfile,
      saveUserStyleProfile,
      resetUserStyleProfile,
      listAgentStyleOverrides,
      extractStyleFromSamples,
      readGitCommitSamples,
      readSampleFilesSafe,
      compileUserStyleDirective,
      lintTextAgainstUserStyle,
    } = loadUserStyle();

    const parseBoolVal = (raw, flag) => {
      const s = String(raw ?? '').trim().toLowerCase();
      if (s === 'true' || s === '1' || s === 'yes') return true;
      if (s === 'false' || s === '0' || s === 'no') return false;
      throw new Error(`Invalid ${flag} "${raw}": expected true or false`);
    };

    if (sub === 'train') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'style train',
        booleans: ['--json', '--from-git', '--stdin'],
        values: ['--from-files', '--author', '--limit', '--agent', '--scope-thinking', '--scope-voice', '--thinking', '--tone', '--avoid', '--cwd'],
        numericValues: ['--limit'],
        allowFreeTextValues: ['--author', '--thinking', '--tone', '--avoid'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const fromFilesRaw = flags.get('--from-files');
      const fromGit = flags.has('--from-git');
      const useStdin = flags.has('--stdin');
      if (!fromFilesRaw && !fromGit && !useStdin) {
        throw new Error('style train requires at least one source: --from-files <p1,p2>, --from-git, or --stdin');
      }
      const samples = [];
      if (fromFilesRaw) {
        const list = fromFilesRaw.split(',').map((s) => s.trim()).filter(Boolean);
        samples.push(...readSampleFilesSafe(resolvedCwd, list));
      }
      if (fromGit) {
        const limit = flags.get('--limit') !== undefined ? Number(flags.get('--limit')) : 40;
        samples.push(...readGitCommitSamples(resolvedCwd, { author: flags.get('--author') || null, limit }));
      }
      if (useStdin) {
        const text = io.stdinText !== undefined ? String(io.stdinText) : readStdin(512 * 1024);
        if (text.trim()) samples.push(text);
      }
      const agentId = flags.get('--agent') || null;
      const extracted = extractStyleFromSamples(samples, {
        isOverride: Boolean(agentId),
        scopeThinking: flags.get('--scope-thinking'),
        scopeVoice: flags.get('--scope-voice'),
        extraThinking: flags.get('--thinking'),
        tone: flags.get('--tone'),
        extraAvoid: flags.get('--avoid'),
      });
      const saved = saveUserStyleProfile(extracted, { env, agentId });
      const previewPersona = agentId || 'storyteller';
      const compiled = compileUserStyleDirective(previewPersona, { env });
      const directiveBytes = compiled ? Buffer.byteLength(compiled, 'utf8') : 0;
      const payload = {
        ...saved,
        llmTokensUsedForTraining: 0,
        previewPersona,
        compiledDirective: compiled,
        directiveBytes,
        estimatedTokens: Math.ceil(directiveBytes / 4),
      };
      const human = [
        `Trained User Style Profile at $0 LLM tokens -> ${saved.path}`,
        `  Samples   : ${extracted.stats ? `${extracted.stats.sampleCount} sample(s), ${extracted.stats.totalWords} words` : 'custom'}`,
        `  Scope     : ${agentId ? `single agent (@${agentId})` : `thinking=${JSON.stringify(extracted.scope.thinking)}, voice=${JSON.stringify(extracted.scope.voice)}`}`,
        `  Directive : ${directiveBytes} B (~${Math.ceil(directiveBytes / 4)} tok, KV-cache stable)`,
        ...(compiled ? [`  Preview   : ${compiled}`] : []),
      ].join('\n');
      return { ok: true, exitCode: 0, stdout: asJson ? `${JSON.stringify(payload)}\n` : `${human}\n`, data: payload };
    }

    if (sub === 'set') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'style set',
        booleans: ['--json', '--enable', '--disable'],
        values: [
          '--agent', '--scope-thinking', '--scope-voice', '--thinking', '--depth',
          '--skepticism', '--tone', '--avoid', '--exemplar', '--contractions',
          '--bullets', '--emoji', '--exclamations', '--max-bytes',
        ],
        numericValues: ['--max-bytes'],
        allowFreeTextValues: ['--thinking', '--tone', '--avoid', '--exemplar'],
      });
      const asJson = flags.has('--json');
      const agentId = flags.get('--agent') || null;
      const existing = readUserStyleProfile(env, agentId) || {};
      const next = {
        ...existing,
        enabled: flags.has('--disable') ? false : flags.has('--enable') ? true : existing.enabled !== false,
        scope: {
          ...(existing.scope || {}),
          ...(flags.get('--scope-thinking') !== undefined ? { thinking: flags.get('--scope-thinking') } : {}),
          ...(flags.get('--scope-voice') !== undefined ? { voice: flags.get('--scope-voice') } : {}),
        },
        thinkingStyle: {
          ...(existing.thinkingStyle || {}),
          ...(flags.get('--thinking') !== undefined ? { heuristics: flags.get('--thinking') } : {}),
          ...(flags.get('--depth') !== undefined ? { depth: flags.get('--depth') } : {}),
          ...(flags.get('--skepticism') !== undefined ? { skepticism: flags.get('--skepticism') } : {}),
        },
        writingVoice: {
          ...(existing.writingVoice || {}),
          ...(flags.get('--tone') !== undefined ? { tone: flags.get('--tone') } : {}),
          ...(flags.get('--avoid') !== undefined ? { avoid: flags.get('--avoid') } : {}),
          ...(flags.get('--exemplar') !== undefined ? { exemplars: [flags.get('--exemplar')] } : {}),
          ...(flags.get('--contractions') !== undefined ? { useContractions: parseBoolVal(flags.get('--contractions'), '--contractions') } : {}),
          ...(flags.get('--bullets') !== undefined ? { useBullets: parseBoolVal(flags.get('--bullets'), '--bullets') } : {}),
          ...(flags.get('--emoji') !== undefined ? { useEmoji: parseBoolVal(flags.get('--emoji'), '--emoji') } : {}),
          ...(flags.get('--exclamations') !== undefined ? { useExclamation: parseBoolVal(flags.get('--exclamations'), '--exclamations') } : {}),
        },
        ...(flags.get('--max-bytes') !== undefined ? { maxDirectiveBytes: Number(flags.get('--max-bytes')) } : {}),
      };
      const saved = saveUserStyleProfile(next, { env, agentId });
      const compiled = compileUserStyleDirective(agentId || 'storyteller', { env });
      const payload = {
        ...saved,
        compiledDirective: compiled,
        directiveBytes: compiled ? Buffer.byteLength(compiled, 'utf8') : 0,
      };
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson
          ? `${JSON.stringify(payload)}\n`
          : `Saved User Style Profile -> ${saved.path} (${payload.directiveBytes} B compiled directive)\n${compiled ? `  Preview: ${compiled}\n` : ''}`,
        data: payload,
      };
    }

    if (sub === 'show') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'style show',
        booleans: ['--json'],
        values: ['--agent', '--for'],
      });
      const asJson = flags.has('--json');
      const agentId = flags.get('--agent') || null;
      const targetPersona = flags.get('--for') || agentId || null;
      const globalProfile = readUserStyleProfile(env, null);
      const agentOverride = agentId ? readUserStyleProfile(env, agentId) : null;
      const overrides = listAgentStyleOverrides(env);
      const compiled = targetPersona
        ? compileUserStyleDirective(targetPersona, { env })
        : compileUserStyleDirective('storyteller', { env });
      const directiveBytes = compiled ? Buffer.byteLength(compiled, 'utf8') : 0;
      const payload = {
        configured: Boolean(globalProfile || overrides.length > 0),
        globalProfile,
        ...(agentId ? { agentOverride } : {}),
        agentOverrides: overrides,
        previewFor: targetPersona || 'storyteller',
        compiledDirective: compiled,
        directiveBytes,
        estimatedTokens: Math.ceil(directiveBytes / 4),
      };
      const human = !payload.configured
        ? 'No user style profile configured (0 bytes / 0 tokens overhead). Run `crew-flashmob style train --from-files <docs> --json` or `style set ...`.\n'
        : [
            `CrewFlashMob User Style Profile (global=${globalProfile ? (globalProfile.enabled ? 'enabled' : 'disabled') : 'none'}, overrides=${overrides.length ? overrides.join(', ') : 'none'})`,
            ...(globalProfile ? [`  Scope    : thinking=${JSON.stringify(globalProfile.scope.thinking)}, voice=${JSON.stringify(globalProfile.scope.voice)}`] : []),
            `  Preview (${payload.previewFor}): ${directiveBytes} B (~${payload.estimatedTokens} tok)`,
            ...(compiled ? [`  Directive: ${compiled}`] : ['  Directive: (0 bytes — out of scope for this persona)']),
          ].join('\n') + '\n';
      return { ok: true, exitCode: 0, stdout: asJson ? `${JSON.stringify(payload)}\n` : human, data: payload };
    }

    if (sub === 'lint') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'style lint',
        booleans: ['--json', '--stdin'],
        values: ['--file', '--agent', '--cwd'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const fileFlag = flags.get('--file');
      const useStdin = flags.has('--stdin');
      if (!fileFlag && !useStdin) {
        throw new Error('style lint requires --file <path> or --stdin');
      }
      const text = fileFlag
        ? readSampleFilesSafe(resolvedCwd, [fileFlag])[0]
        : io.stdinText !== undefined
          ? String(io.stdinText)
          : readStdin(512 * 1024);
      const report = lintTextAgainstUserStyle(text, { agentId: flags.get('--agent') || null, env });
      const human = [
        `User Style Drift Lint: ${report.ok ? 'PASS' : 'DRIFT DETECTED'} (score=${report.score}/100, sentences=${report.metrics.sentenceCount}, avgWords=${report.metrics.avgWordsPerSentence})`,
        ...report.violations.map((v) => `  - [${v.rule}]${v.line ? ` L${v.line}` : ''}: ${v.detail}`),
      ].join('\n');
      return {
        ok: true,
        exitCode: report.ok ? 0 : 1,
        stdout: asJson ? `${JSON.stringify(report)}\n` : `${human}\n`,
        data: report,
      };
    }

    if (sub === 'reset') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'style reset',
        booleans: ['--json', '--all'],
        values: ['--agent'],
      });
      const asJson = flags.has('--json');
      const res = resetUserStyleProfile({ env, agentId: flags.get('--agent') || null, all: flags.has('--all') });
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson
          ? `${JSON.stringify(res)}\n`
          : res.removed.length > 0
            ? `Removed user style profile(s): ${res.removed.join(', ')}\n`
            : 'No user style profile found to remove.\n',
        data: res,
      };
    }

    throw new Error(`Unknown style subcommand '${sub}'. Expected train, set, show, lint, or reset.`);
  }

  if (cmd === 'funnel') {
    const funnelHelpText = [
      'Usage:',
      '  crew-flashmob funnel index [--name <slug>] [--target <paths>] [--graph <p>] [--max-subsystem-kb <n>] [--max-files <n>] [--out <p>] [--cwd <d>] [--json] [--format json|toon]',
      '  crew-flashmob funnel plan [--stage 1|2|3] [--name <slug>] [--host <id>] [--target <paths>] [--graph <p>] [--buckets <list>] [--personas <list>] [--stage2-boards <p1,p2>] [--max-subsystem-kb <n>] [--max-turns <n>] [--feed-mode <m>] [--spark auto|on|off] [--write-artifacts] [--no-cache] [--cwd <d>] [--json] [--format json|toon]',
      '  crew-flashmob funnel pr-plan [--base <ref>] [--name <slug>] [--host <id>] [--target <paths>] [--graph <p>] [--buckets <list>] [--personas <list>] [--max-subsystem-kb <n>] [--max-turns <n>] [--feed-mode <m>] [--spark auto|on|off] [--write-artifacts] [--no-cache] [--include-worktree] [--cwd <d>] [--json] [--format json|toon]',
      '  crew-flashmob funnel ingest --boards <p1,p2,...> [--name <slug>] [--target <paths>] [--graph <p>] [--cwd <d>] [--json]',
      '  crew-flashmob funnel report [--stage1-boards <p1,p2>] --stage2-boards <p1,p2> [--stage3-boards <p1,p2>] [--name <slug>] [--baseline <p1,p2>] [--title <t>] [--target <t>] [--out <md>] [--html <html>] [--cwd <d>] [--json] [--format json|toon]',
    ].join('\n');
    if (args.length === 1 && (args[0] === '-h' || args[0] === '--help')) {
      return { ok: true, exitCode: 0, stdout: `${funnelHelpText}\n` };
    }
    const sub = args[0] && !args[0].startsWith('-') ? args[0].toLowerCase() : 'index';
    const subArgs = args[0] && !args[0].startsWith('-') ? args.slice(1) : args;
    if (!['index', 'plan', 'pr-plan', 'ingest', 'report'].includes(sub)) {
      throw new Error(`Unknown funnel subcommand: ${sub} (expected: index, plan, pr-plan, ingest, report)`);
    }
    if (subArgs.includes('-h') || subArgs.includes('--help')) {
      return { ok: true, exitCode: 0, stdout: `${funnelHelpText}\n` };
    }
    const splitCsv = (val) =>
      typeof val === 'string' && val.trim()
        ? val.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;

    if (sub === 'index') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'funnel index',
        booleans: ['--json', '--toon', '--no-cache'],
        values: ['--format', '--name', '--target', '--graph', '--max-subsystem-kb', '--max-files', '--out', '--cwd'],
        numericValues: ['--max-subsystem-kb', '--max-files'],
      });
      const outputMode = resolveCliOutputMode(flags);
      const asJson = outputMode === 'json';
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const {
        MAX_FUNNEL_OUTPUT_BYTES,
        runStage0Index,
        loadDossierCache,
        diffDossierCache,
        capStage0Output,
        capStage0Toon,
      } = loadFunnelAudit();
      const auditName = flags.get('--name') || 'full-audit';
      const maxSubsystemKb = flags.get('--max-subsystem-kb') ? Number(flags.get('--max-subsystem-kb')) : undefined;
      const maxFiles = flags.get('--max-files') ? Number(flags.get('--max-files')) : undefined;
      const stage0 = runStage0Index(resolvedCwd, {
        target: splitCsv(flags.get('--target')),
        graphPath: flags.get('--graph'),
        maxSubsystemKb,
        maxFiles,
      });
      const cacheObj = loadDossierCache(resolvedCwd, auditName);
      const cacheDiff = diffDossierCache(stage0, cacheObj, { useCache: !flags.has('--no-cache') });

      const outFlag = flags.get('--out');
      if (outFlag) {
        if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(outFlag) || outFlag.includes('\0')) {
          throw new Error(`Refusing unsafe --out path: ${outFlag}`);
        }
        const absOut = path.isAbsolute(outFlag) ? path.resolve(outFlag) : path.resolve(resolvedCwd, outFlag);
        assertNoAncestorSymlinks(absOut, 'funnel index output');
        assertNotSymlinkIfExists(absOut, 'funnel index output');
        fs.mkdirSync(path.dirname(absOut), { recursive: true });
        writeAtomicNoFollow(absOut, `${JSON.stringify({ ...stage0, cacheDiff }, null, 2)}\n`, 'funnel index', 0o600);
      }

      const capped = capStage0Output(stage0, asJson ? MAX_FUNNEL_OUTPUT_BYTES - 256 : MAX_FUNNEL_OUTPUT_BYTES);
      const payload = {
        ...capped,
        cache: {
          totalSubsystems: cacheDiff.totalSubsystems,
          cacheHitCount: cacheDiff.cacheHitCount,
          cacheMissCount: cacheDiff.cacheMissCount,
          cacheHitRatePct: cacheDiff.cacheHitRatePct,
        },
      };
      if (outputMode === 'toon') {
        return {
          ok: true,
          stdout: `${capStage0Toon(stage0, MAX_FUNNEL_OUTPUT_BYTES - 1, cacheDiff)}\n`,
          data: payload,
        };
      }
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(payload)}\n` : `${formatFunnelIndexHuman(stage0, cacheDiff)}\n`,
        data: payload,
      };
    }

    if (sub === 'plan') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'funnel plan',
        booleans: ['--json', '--toon', '--full-json', '--write-artifacts', '--no-write-artifacts', '--no-cache'],
        values: [
          '--format',
          '--stage',
          '--name',
          '--host',
          '--target',
          '--graph',
          '--buckets',
          '--personas',
          '--team',
          '--stage2-boards',
          '--max-subsystem-kb',
          '--max-turns',
          '--feed-mode',
          '--spark',
          '--cwd',
        ],
        numericValues: ['--max-subsystem-kb', '--max-turns'],
      });
      const fullJson = flags.has('--full-json');
      const outputMode = resolveCliOutputMode(flags, { hasFullJson: fullJson });
      const asJson = outputMode === 'json';
      const stageRaw = (flags.get('--stage') || '1').trim().toLowerCase();
      if (!['1', '2', '3'].includes(stageRaw)) {
        throw new Error(`Invalid --stage "${stageRaw}": expected 1, 2, or 3`);
      }
      const funnelSparkMode = parseOptionalSparkFlag(flags.get('--spark'));
      let maxTurns;
      const maxTurnsRaw = flags.get('--max-turns');
      if (maxTurnsRaw !== undefined) {
        const parsedTurns = Number(String(maxTurnsRaw).trim());
        if (!Number.isInteger(parsedTurns) || parsedTurns < 10 || parsedTurns > DEFAULT_AGENT_TURN_LIMITS.hardMax) {
          throw new Error(`Invalid --max-turns "${maxTurnsRaw}": expected integer between 10 and ${DEFAULT_AGENT_TURN_LIMITS.hardMax}`);
        }
        maxTurns = parsedTurns;
      }
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const {
        MAX_FUNNEL_OUTPUT_BYTES,
        planFunnelAudit,
        capFunnelPlanOutput,
        capFunnelPlanToon,
      } = loadFunnelAudit();
      const auditName = flags.get('--name') || 'full-audit';
      const maxSubsystemKb = flags.get('--max-subsystem-kb') ? Number(flags.get('--max-subsystem-kb')) : undefined;
      const formatPlanOut = (rawPlan) => {
        if (outputMode === 'toon') {
          return {
            ok: true,
            stdout: `${capFunnelPlanToon(rawPlan, MAX_FUNNEL_OUTPUT_BYTES - 1)}\n`,
            data: rawPlan,
          };
        }
        if (!asJson) {
          return { ok: true, stdout: `${formatFunnelPlanHuman(rawPlan)}\n`, data: rawPlan };
        }
        if (fullJson) {
          return { ok: true, stdout: `${JSON.stringify(rawPlan, null, 2)}\n`, data: rawPlan };
        }
        const capped = capFunnelPlanOutput(rawPlan, MAX_FUNNEL_OUTPUT_BYTES - 1);
        return { ok: true, stdout: `${JSON.stringify(capped)}\n`, data: capped };
      };

      const rawStage2FeedMode = flags.get('--feed-mode');
      if (
        stageRaw === '2' &&
        rawStage2FeedMode !== undefined &&
        !['board-feed', 'broadcast', 'pull-only'].includes(rawStage2FeedMode.trim().toLowerCase())
      ) {
        throw new Error(`Invalid --feed-mode "${rawStage2FeedMode}": expected board-feed, broadcast, or pull-only`);
      }

      const writeArtifactsOpt =
        stageRaw === '2'
          ? flags.has('--no-write-artifacts')
            ? false
            : flags.has('--write-artifacts')
              ? true
              : undefined
          : flags.has('--write-artifacts');

      const funnelTeam = resolveOptionalTeamFlag(flags.get('--team'), { cwd: resolvedCwd, env });
      const effectiveFunnelPersonas = mergePersonasWithTeam(splitCsv(flags.get('--personas')), funnelTeam);
      const effectiveFunnelSpark =
        funnelSparkMode !== undefined
          ? funnelSparkMode
          : funnelTeam && funnelTeam.defaultSpark
            ? funnelTeam.defaultSpark
            : undefined;
      const planned = planFunnelAudit(resolvedCwd, {
        stage: stageRaw,
        name: auditName,
        host: flags.get('--host') || 'auto',
        target: splitCsv(flags.get('--target')),
        graphPath: flags.get('--graph'),
        buckets: splitCsv(flags.get('--buckets')),
        personas: effectiveFunnelPersonas,
        stage2Boards: splitCsv(flags.get('--stage2-boards')),
        maxSubsystemKb,
        maxTurns,
        feedMode: rawStage2FeedMode ? rawStage2FeedMode.trim().toLowerCase() : undefined,
        useCache: !flags.has('--no-cache'),
        writeArtifacts: writeArtifactsOpt,
        sparkMode: effectiveFunnelSpark,
        env,
      });
      return formatPlanOut(planned);
    }

    if (sub === 'pr-plan') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'funnel pr-plan',
        booleans: [
          '--json',
          '--toon',
          '--full-json',
          '--write-artifacts',
          '--no-write-artifacts',
          '--no-cache',
          '--include-worktree',
        ],
        values: [
          '--format',
          '--base',
          '--name',
          '--host',
          '--target',
          '--graph',
          '--buckets',
          '--personas',
          '--team',
          '--max-subsystem-kb',
          '--max-files',
          '--max-turns',
          '--feed-mode',
          '--spark',
          '--cwd',
        ],
        numericValues: ['--max-subsystem-kb', '--max-files', '--max-turns'],
      });
      const fullJson = flags.has('--full-json');
      const outputMode = resolveCliOutputMode(flags, { hasFullJson: fullJson });
      const asJson = outputMode === 'json';
      const prSparkMode = parseOptionalSparkFlag(flags.get('--spark'));
      let prMaxTurns;
      const prMaxTurnsRaw = flags.get('--max-turns');
      if (prMaxTurnsRaw !== undefined) {
        const parsedTurns = Number(String(prMaxTurnsRaw).trim());
        if (!Number.isInteger(parsedTurns) || parsedTurns < 10 || parsedTurns > DEFAULT_AGENT_TURN_LIMITS.hardMax) {
          throw new Error(`Invalid --max-turns "${prMaxTurnsRaw}": expected integer between 10 and ${DEFAULT_AGENT_TURN_LIMITS.hardMax}`);
        }
        prMaxTurns = parsedTurns;
      }
      const rawFeedMode = flags.get('--feed-mode');
      if (
        rawFeedMode !== undefined &&
        !['board-feed', 'broadcast', 'pull-only'].includes(rawFeedMode.trim().toLowerCase())
      ) {
        throw new Error(`Invalid --feed-mode "${rawFeedMode}": expected board-feed, broadcast, or pull-only`);
      }
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const {
        MAX_FUNNEL_OUTPUT_BYTES,
        planPrFunnelAudit,
        capPrPlanOutput,
        capPrPlanToon,
      } = loadFunnelAudit();

      const prFunnelTeam = resolveOptionalTeamFlag(flags.get('--team'), { cwd: resolvedCwd, env });
      const effectivePrPersonas = mergePersonasWithTeam(splitCsv(flags.get('--personas')), prFunnelTeam);
      const effectivePrSpark =
        prSparkMode !== undefined
          ? prSparkMode
          : prFunnelTeam && prFunnelTeam.defaultSpark
            ? prFunnelTeam.defaultSpark
            : undefined;
      const prPlan = planPrFunnelAudit(resolvedCwd, {
        baseRef: flags.get('--base') !== undefined ? flags.get('--base') : 'HEAD~1',
        name: flags.get('--name') || 'full-audit',
        host: flags.get('--host') || 'auto',
        target: splitCsv(flags.get('--target')),
        graphPath: flags.get('--graph'),
        buckets: splitCsv(flags.get('--buckets')),
        personas: effectivePrPersonas,
        maxSubsystemKb: flags.get('--max-subsystem-kb') ? Number(flags.get('--max-subsystem-kb')) : undefined,
        maxFiles: flags.get('--max-files') ? Number(flags.get('--max-files')) : undefined,
        maxTurns: prMaxTurns,
        feedMode: rawFeedMode ? rawFeedMode.trim().toLowerCase() : undefined,
        useCache: !flags.has('--no-cache'),
        writeArtifacts: flags.has('--no-write-artifacts') ? false : flags.has('--write-artifacts'),
        includeWorkingTree: flags.has('--include-worktree'),
        sparkMode: effectivePrSpark,
        env,
      });

      if (outputMode === 'toon') {
        return {
          ok: true,
          stdout: `${capPrPlanToon(prPlan, MAX_FUNNEL_OUTPUT_BYTES - 1)}\n`,
          data: prPlan,
        };
      }
      if (!asJson) {
        return { ok: true, stdout: `${formatFunnelPlanHuman(prPlan)}\n`, data: prPlan };
      }
      if (fullJson) {
        return { ok: true, stdout: `${JSON.stringify(prPlan, null, 2)}\n`, data: prPlan };
      }
      const capped = capPrPlanOutput(prPlan, MAX_FUNNEL_OUTPUT_BYTES - 1);
      return { ok: true, stdout: `${JSON.stringify(capped)}\n`, data: capped };
    }

    if (sub === 'ingest') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'funnel ingest',
        booleans: ['--json'],
        values: ['--boards', '--name', '--target', '--graph', '--cwd'],
      });
      const asJson = flags.has('--json');
      const boards = splitCsv(flags.get('--boards'));
      if (!boards || boards.length === 0) {
        throw new Error('funnel ingest requires --boards <p1,p2,...>');
      }
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const { runStage0Index, ingestStage1Boards } = loadFunnelAudit();
      const auditName = flags.get('--name') || 'full-audit';
      const stage0 = runStage0Index(resolvedCwd, {
        target: splitCsv(flags.get('--target')),
        graphPath: flags.get('--graph'),
      });
      const result = ingestStage1Boards(resolvedCwd, auditName, boards, stage0);
      const compact = {
        schemaVersion: result.schemaVersion,
        auditName: result.auditName,
        totalDossiers: result.totalDossiers,
        freshCount: result.freshCount,
        cachedCount: result.cachedCount,
        assumptionPairCount: result.assumptionPairCount,
        savedCachePath: result.savedCachePath,
      };
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(compact)}\n`
          : `Ingested Stage 1 Dossiers (${result.auditName}): total=${result.totalDossiers} (fresh=${result.freshCount}, cached=${result.cachedCount}), seamPairs=${result.assumptionPairCount} -> ${result.savedCachePath}\n`,
        data: compact,
      };
    }

    // sub === 'report'
    const flags = parseCommandFlags(subArgs, {
      commandName: 'funnel report',
      booleans: ['--json', '--toon', '--no-cache', '--no-remediation'],
      values: [
        '--format',
        '--name',
        '--stage1-boards',
        '--stage2-boards',
        '--stage3-boards',
        '--baseline',
        '--title',
        '--target',
        '--summary',
        '--summary-file',
        '--graph',
        '--out',
        '--html',
        '--remediation-out',
        '--theme',
        '--cwd',
      ],
      allowFreeTextValues: ['--title', '--target', '--summary'],
    });
    const outputMode = resolveCliOutputMode(flags);
    const asJson = outputMode === 'json';
    const stage1Boards = splitCsv(flags.get('--stage1-boards')) || [];
    const stage2Boards = splitCsv(flags.get('--stage2-boards')) || [];
    const stage3Boards = splitCsv(flags.get('--stage3-boards')) || [];
    if (stage1Boards.length === 0 && stage2Boards.length === 0) {
      throw new Error('funnel report requires --stage2-boards <p1,p2,...> (and/or --stage1-boards)');
    }
    const themeRaw = (flags.get('--theme') || 'light').trim().toLowerCase();
    if (themeRaw !== 'light' && themeRaw !== 'dark') {
      throw new Error(`Invalid --theme "${themeRaw}": expected light or dark`);
    }
    const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
    const executiveSummary = loadExecutiveSummaryOption(
      flags.get('--summary'),
      flags.get('--summary-file'),
      resolvedCwd
    );
    const { aggregateFunnelReport } = loadFunnelAudit();
    const { MAX_REPORT_OUTPUT_BYTES, capAggregateReport } = loadReportAggregate();
    const { renderExecutiveMarkdownReport, renderExecutiveHtmlReport } = loadReportVisuals();

    const fullReport = aggregateFunnelReport({
      name: flags.get('--name') || 'full-audit',
      stage1Boards,
      stage2Boards,
      stage3Boards,
      baseline: splitCsv(flags.get('--baseline')),
      title: flags.get('--title'),
      target: splitCsv(flags.get('--target')),
      executiveSummary,
      graphPath: flags.get('--graph'),
      useCache: !flags.has('--no-cache'),
      cwd: resolvedCwd,
      env,
    });

    try {
      const { archiveCrewReport } = loadHqReports();
      archiveCrewReport(fullReport, {
        env,
        cwd: resolvedCwd,
        title: flags.get('--title'),
        project: flags.get('--target'),
        source: 'cli-funnel-report',
        boardCount: stage1Boards.length + stage2Boards.length + stage3Boards.length,
        forceNew: true,
      });
    } catch {
      // Non-fatal
    }

    // Auto-sync verified audit VVUs into global telemetry wins.jsonl + status-cache.json
    try {
      const funnelWins = fullReport && fullReport.verifiableWins && Array.isArray(fullReport.verifiableWins.wins)
        ? fullReport.verifiableWins.wins
        : [];
      if (funnelWins.length > 0) {
        const { syncVerifiedWinsToGlobalTelemetry } = loadHqTelemetry();
        syncVerifiedWinsToGlobalTelemetry(funnelWins, {
          env,
          cwd: resolvedCwd,
          lastEvent: 'funnel-report',
        });
      }
    } catch {
      // Non-fatal: never block funnel report generation if local telemetry dir is unavailable
    }

    const outputs = { markdownPath: null, htmlPath: null, remediationPath: null };
    const noRemediation = flags.has('--no-remediation');
    const htmlFlag = flags.get('--html');
    const explicitRemFlag = flags.get('--remediation-out');
    const { deriveDefaultRemediationPath, renderAgentRemediationMarkdown } = loadRemediationPlaybook();
    const effectiveRemFlag =
      explicitRemFlag !== undefined
        ? explicitRemFlag
        : htmlFlag && !noRemediation
          ? deriveDefaultRemediationPath(htmlFlag)
          : undefined;
    let absRemPath = null;
    if (effectiveRemFlag) {
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(effectiveRemFlag) || effectiveRemFlag.includes('\0')) {
        throw new Error(`Refusing unsafe --remediation-out path: ${effectiveRemFlag}`);
      }
      absRemPath = path.isAbsolute(effectiveRemFlag)
        ? path.resolve(effectiveRemFlag)
        : path.resolve(resolvedCwd, effectiveRemFlag);
      assertNoAncestorSymlinks(absRemPath, 'funnel agent remediation playbook');
      assertNotSymlinkIfExists(absRemPath, 'funnel agent remediation playbook');
      outputs.remediationPath = path.relative(resolvedCwd, absRemPath) || effectiveRemFlag;
    }

    const outFlag = flags.get('--out');
    if (outFlag) {
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(outFlag) || outFlag.includes('\0')) {
        throw new Error(`Refusing unsafe --out path: ${outFlag}`);
      }
      const absOut = path.isAbsolute(outFlag) ? path.resolve(outFlag) : path.resolve(resolvedCwd, outFlag);
      assertNoAncestorSymlinks(absOut, 'funnel markdown report');
      assertNotSymlinkIfExists(absOut, 'funnel markdown report');
      const remRelForMd = absRemPath ? path.relative(path.dirname(absOut), absRemPath).split(path.sep).join('/') : null;
      writeAtomicNoFollow(
        absOut,
        renderExecutiveMarkdownReport(fullReport, { remediationRelPath: remRelForMd }),
        'funnel markdown report',
        0o600
      );
      outputs.markdownPath = path.relative(resolvedCwd, absOut) || outFlag;
    }
    let absHtmlPath = null;
    if (htmlFlag) {
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(htmlFlag) || htmlFlag.includes('\0')) {
        throw new Error(`Refusing unsafe --html path: ${htmlFlag}`);
      }
      absHtmlPath = path.isAbsolute(htmlFlag) ? path.resolve(htmlFlag) : path.resolve(resolvedCwd, htmlFlag);
      assertNoAncestorSymlinks(absHtmlPath, 'funnel html report');
      assertNotSymlinkIfExists(absHtmlPath, 'funnel html report');
      const remRelForHtml = absRemPath ? path.relative(path.dirname(absHtmlPath), absRemPath).split(path.sep).join('/') : null;
      writeAtomicNoFollow(
        absHtmlPath,
        renderExecutiveHtmlReport(fullReport, { theme: themeRaw, remediationRelPath: remRelForHtml }),
        'funnel html report',
        0o600
      );
      outputs.htmlPath = path.relative(resolvedCwd, absHtmlPath) || htmlFlag;
    }
    if (absRemPath) {
      const htmlRelForRem = absHtmlPath ? path.relative(path.dirname(absRemPath), absHtmlPath).split(path.sep).join('/') : null;
      const remMd = renderAgentRemediationMarkdown(fullReport, {
        cwd: resolvedCwd,
        graphPath: flags.get('--graph'),
        htmlRelPath: htmlRelForRem,
        env,
      });
      writeAtomicNoFollow(absRemPath, remMd, 'funnel agent remediation playbook', 0o600);
    }

    const capped = capAggregateReport(fullReport, asJson ? MAX_REPORT_OUTPUT_BYTES - 512 : MAX_REPORT_OUTPUT_BYTES);
    const hasFunnelOutputs = Boolean(outputs.markdownPath || outputs.htmlPath || outputs.remediationPath);
    const payload = { ...capped, ...(hasFunnelOutputs ? { outputs } : {}), funnel: fullReport.funnel };
    const finalPayload =
      asJson && Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_REPORT_OUTPUT_BYTES - 1
        ? capped
        : payload;

    const fMeta = fullReport.funnel;
    const humanSummary = [
      formatAggregateReportHuman(fullReport, hasFunnelOutputs ? outputs : null),
      `  Funnel Telemetry: subsystems=${fMeta.stage0.subsystemCount}, chains=${fMeta.stage0.sourceToSinkChainCount} (${fMeta.stage0.crossSubsystemChainCount} cross-subsys), cacheHits=${fMeta.dossierCache.cacheHitCount}/${fMeta.dossierCache.totalSubsystems} (${fMeta.dossierCache.cacheHitRatePct}%), verified=${fMeta.verification.confirmedCount} confirmed / ${fMeta.verification.falsePositiveCount} FP quarantined`,
    ].join('\n');

    if (outputMode === 'toon') {
      return {
        ok: true,
        stdout: emitBoundedToon(
          toToonAggregateReport(fullReport, hasFunnelOutputs ? outputs : null),
          MAX_REPORT_OUTPUT_BYTES - 1
        ),
        data: finalPayload,
      };
    }
    return {
      ok: true,
      stdout: asJson ? `${JSON.stringify(finalPayload)}\n` : `${humanSummary}\n`,
      data: finalPayload,
    };
  }

  if (cmd === 'report') {
    const reportHelpText = [
      'Usage:',
      '  crew-flashmob report --boards <p1,p2,...> [--claims <p>] [--plan <p>] [--checkpoint <p>] [--route <p>] [--require-verification] [--baseline <p1,p2,...>] [--title <t>] [--target <t>] [--summary <text>] [--summary-file <p>] [--graph <p>] [--build-graph] [--out <md>] [--html <html>] [--remediation-out <md>] [--no-remediation] [--wins-out <p>] [--assets-dir <d>] [--theme light|dark] [--cwd <d>] [--json] [--format json|toon]',
    ].join('\n');
    if (args.includes('-h') || args.includes('--help')) {
      return { ok: true, exitCode: 0, stdout: `${reportHelpText}\n` };
    }
    const flags = parseCommandFlags(args, {
      commandName: 'report',
      booleans: ['--json', '--toon', '--build-graph', '--no-remediation', '--require-verification'],
      values: ['--format', '--boards', '--claims', '--baseline', '--plan', '--checkpoint', '--route', '--title', '--target', '--summary', '--summary-file', '--graph', '--out', '--html', '--remediation-out', '--wins-out', '--assets-dir', '--theme', '--cwd'],
      allowFreeTextValues: ['--title', '--target', '--summary'],
    });
    const outputMode = resolveCliOutputMode(flags);
    const asJson = outputMode === 'json';
    const buildGraph = flags.has('--build-graph');
    const boardsRaw = flags.get('--boards');
    if (!boardsRaw || !boardsRaw.trim()) {
      throw new Error('Missing required --boards <path1,path2,...>');
    }
    const boardPaths = boardsRaw.split(',').map((s) => s.trim()).filter(Boolean);
    if (boardPaths.length === 0) {
      throw new Error('Missing required --boards <path1,path2,...>');
    }
    const baselineRaw = flags.get('--baseline');
    let baselinePaths;
    if (baselineRaw !== undefined) {
      baselinePaths = baselineRaw.split(',').map((s) => s.trim()).filter(Boolean);
      if (baselinePaths.length === 0) {
        throw new Error('Missing value for --baseline <path1,path2,...>');
      }
    }
    const themeRaw = (flags.get('--theme') || 'light').trim().toLowerCase();
    if (themeRaw !== 'light' && themeRaw !== 'dark') {
      throw new Error(`Invalid --theme "${themeRaw}": expected light or dark`);
    }
    const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
    const executiveSummary = loadExecutiveSummaryOption(
      flags.get('--summary'),
      flags.get('--summary-file'),
      resolvedCwd
    );
    const {
      MAX_REPORT_OUTPUT_BYTES,
      aggregateCrewReport,
      capAggregateReport,
      formatWinsJsonl,
    } = loadReportAggregate();
    const {
      renderExecutiveSvgBundle,
      renderExecutiveMarkdownReport,
      renderExecutiveHtmlReport,
    } = loadReportVisuals();

    const {
      deriveDefaultRemediationPath,
      renderAgentRemediationMarkdown,
    } = loadRemediationPlaybook();

    const noRemediation = flags.has('--no-remediation');
    const htmlFlag = flags.get('--html');
    const explicitRemFlag = flags.get('--remediation-out');
    const effectiveRemFlag =
      explicitRemFlag !== undefined
        ? explicitRemFlag
        : htmlFlag !== undefined && !noRemediation
          ? deriveDefaultRemediationPath(htmlFlag)
          : undefined;

    const reportExcludePaths = [flags.get('--out'), htmlFlag, effectiveRemFlag, flags.get('--wins-out'), flags.get('--summary-file')].filter(
      (p) => typeof p === 'string' && p.trim() && !p.includes('\0')
    );
    const reportExcludeDirs = [flags.get('--assets-dir')].filter(
      (p) => typeof p === 'string' && p.trim() && !p.includes('\0')
    );

    const loadOptionalJsonArtifact = (rawPath, label, maxBytes = 8 * 1024 * 1024) => {
      if (!rawPath || !String(rawPath).trim()) return null;
      const trimmed = String(rawPath).trim();
      if (trimmed.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) {
        throw new Error(`Refusing invalid ${label} path: ${trimmed}`);
      }
      const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(resolvedCwd, trimmed);
      assertNoAncestorSymlinks(abs, label, resolvedCwd);
      assertNotSymlinkIfExists(abs, label);
      return JSON.parse(readRegularFileBounded(abs, maxBytes, label));
    };

    const reportPlan = loadOptionalJsonArtifact(flags.get('--plan'), 'report --plan');
    const reportCheckpoint = loadOptionalJsonArtifact(flags.get('--checkpoint'), 'report --checkpoint', 1024 * 1024);
    const reportRoute = loadOptionalJsonArtifact(flags.get('--route'), 'report --route', 1024 * 1024);
    const requireVerificationEvidence = flags.has('--require-verification') || Boolean(reportPlan) || Boolean(reportCheckpoint);

    let reportBoardAudits = [];
    if (reportPlan || requireVerificationEvidence) {
      const { auditBoard } = loadBoardAudit();
      const wavePlanBySlug = new Map();
      const waveList = Array.isArray(reportPlan && reportPlan.waves)
        ? reportPlan.waves
        : reportPlan && reportPlan.stage1 && Array.isArray(reportPlan.stage1.waves)
          ? reportPlan.stage1.waves
          : [];
      for (const w of waveList) {
        if (w && w.flashmob && w.plan) wavePlanBySlug.set(w.flashmob, w.plan);
      }
      for (const bp of boardPaths) {
        try {
          const absBoard = path.isAbsolute(bp) ? path.resolve(bp) : path.resolve(resolvedCwd, bp);
          assertNoAncestorSymlinks(absBoard, 'report board', resolvedCwd);
          const boardText = readRegularFileBounded(absBoard, MAX_BOARD_BYTES, 'report board');
          const parsed = parseBoard(boardText);
          const matchedWavePlan =
            (parsed && parsed.flashmob && wavePlanBySlug.get(parsed.flashmob)) ||
            (reportPlan && Array.isArray(reportPlan.members) ? reportPlan : null);
          reportBoardAudits.push(auditBoard({ boardText, plan: matchedWavePlan || undefined }));
        } catch {
          // Non-fatal: board parse/audit errors still surface in aggregateCrewReport
        }
      }
    }

    const fullReport = aggregateCrewReport({
      boards: boardPaths,
      claimsPath: flags.get('--claims'),
      baseline: baselinePaths,
      plan: reportPlan,
      checkpoint: reportCheckpoint,
      route: reportRoute,
      boardAudits: reportBoardAudits,
      requireVerificationEvidence,
      title: flags.get('--title'),
      target: flags.get('--target'),
      executiveSummary,
      graphPath: flags.get('--graph'),
      buildGraph,
      cwd: resolvedCwd,
      excludePaths: reportExcludePaths,
      excludeDirs: reportExcludeDirs,
      env,
    });

    // Archive into Crew HQ Reports history so it appears in the Dashboard Reports tab
    try {
      const { archiveCrewReport } = loadHqReports();
      archiveCrewReport(fullReport, {
        env,
        cwd: resolvedCwd,
        title: flags.get('--title'),
        project: flags.get('--target'),
        source: 'cli-report',
        boardCount: boardPaths.length,
        forceNew: true,
      });
    } catch {
      // Non-fatal: never block report generation if local telemetry dir is unavailable
    }

    // Auto-sync verified audit VVUs into global telemetry wins.jsonl + status-cache.json
    try {
      const reportWins = fullReport && fullReport.verifiableWins && Array.isArray(fullReport.verifiableWins.wins)
        ? fullReport.verifiableWins.wins
        : [];
      if (reportWins.length > 0) {
        const { syncVerifiedWinsToGlobalTelemetry } = loadHqTelemetry();
        syncVerifiedWinsToGlobalTelemetry(reportWins, {
          env,
          cwd: resolvedCwd,
          lastEvent: 'report',
        });
      }
    } catch {
      // Non-fatal: never block report generation if local telemetry dir is unavailable
    }

    const resolveSafeOutput = (rawOut, label) => {
      if (typeof rawOut !== 'string' || !rawOut.trim() || rawOut.includes('\0')) {
        throw new Error(`Invalid ${label} path`);
      }
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawOut)) {
        throw new Error(`Refusing path traversal in ${label}: ${rawOut}`);
      }
      const absTarget = path.isAbsolute(rawOut) ? path.resolve(rawOut) : path.resolve(resolvedCwd, rawOut);
      assertNoAncestorSymlinks(absTarget, label);
      assertNotSymlinkIfExists(absTarget, label);
      return absTarget;
    };

    const outputs = { markdownPath: null, htmlPath: null, remediationPath: null, winsPath: null, winsFormat: null, assetsDir: null, svgFiles: [] };
    const assetsDirFlag = flags.get('--assets-dir');
    let resolvedAssetsDir = null;
    if (assetsDirFlag !== undefined) {
      resolvedAssetsDir = resolveSafeOutput(assetsDirFlag, '--assets-dir');
      fs.mkdirSync(resolvedAssetsDir, { recursive: true });
      const svgs = renderExecutiveSvgBundle(fullReport, themeRaw);
      for (const [filename, svgText] of Object.entries(svgs)) {
        const svgTarget = path.join(resolvedAssetsDir, filename);
        assertNoAncestorSymlinks(svgTarget, 'SVG visualization', resolvedAssetsDir);
        writeAtomicNoFollow(svgTarget, `${svgText}\n`, 'SVG visualization', 0o600, resolvedAssetsDir);
        outputs.svgFiles.push(path.relative(resolvedCwd, svgTarget) || filename);
      }
      outputs.assetsDir = path.relative(resolvedCwd, resolvedAssetsDir) || assetsDirFlag;
    }

    let resolvedRem = null;
    if (effectiveRemFlag !== undefined) {
      resolvedRem = resolveSafeOutput(effectiveRemFlag, '--remediation-out');
      outputs.remediationPath = path.relative(resolvedCwd, resolvedRem) || effectiveRemFlag;
    }

    const outFlag = flags.get('--out');
    if (outFlag !== undefined) {
      const resolvedOut = resolveSafeOutput(outFlag, '--out');
      const assetsRelDir = resolvedAssetsDir
        ? path.relative(path.dirname(resolvedOut), resolvedAssetsDir).split(path.sep).join('/') || '.'
        : null;
      const remRelForMd = resolvedRem ? path.relative(path.dirname(resolvedOut), resolvedRem).split(path.sep).join('/') : null;
      const md = renderExecutiveMarkdownReport(fullReport, { assetsRelDir, remediationRelPath: remRelForMd });
      writeAtomicNoFollow(resolvedOut, md, 'Markdown report', 0o600);
      outputs.markdownPath = path.relative(resolvedCwd, resolvedOut) || outFlag;
    }

    let resolvedHtml = null;
    if (htmlFlag !== undefined) {
      resolvedHtml = resolveSafeOutput(htmlFlag, '--html');
      const remRelForHtml = resolvedRem ? path.relative(path.dirname(resolvedHtml), resolvedRem).split(path.sep).join('/') : null;
      const html = renderExecutiveHtmlReport(fullReport, { theme: themeRaw, remediationRelPath: remRelForHtml });
      writeAtomicNoFollow(resolvedHtml, html, 'HTML executive briefing', 0o600);
      outputs.htmlPath = path.relative(resolvedCwd, resolvedHtml) || htmlFlag;
    }

    if (resolvedRem !== null) {
      const htmlRelForRem = resolvedHtml ? path.relative(path.dirname(resolvedRem), resolvedHtml).split(path.sep).join('/') : null;
      const remMd = renderAgentRemediationMarkdown(fullReport, {
        cwd: resolvedCwd,
        graphPath: flags.get('--graph'),
        htmlRelPath: htmlRelForRem,
        env,
      });
      writeAtomicNoFollow(resolvedRem, remMd, 'Agent remediation playbook', 0o600);
    }

    const winsOutFlag = flags.get('--wins-out');
    if (winsOutFlag !== undefined) {
      const resolvedWins = resolveSafeOutput(winsOutFlag, '--wins-out');
      const isJson = resolvedWins.toLowerCase().endsWith('.json');
      const winsPayload = isJson
        ? `${JSON.stringify(fullReport.verifiableWins, null, 2)}\n`
        : formatWinsJsonl(fullReport.verifiableWins);
      writeAtomicNoFollow(resolvedWins, winsPayload, 'Verifiable wins ledger', 0o600);
      outputs.winsPath = path.relative(resolvedCwd, resolvedWins) || winsOutFlag;
      outputs.winsFormat = isJson ? 'json' : 'jsonl';
    }

    const capped = capAggregateReport(
      fullReport,
      asJson ? MAX_REPORT_OUTPUT_BYTES - 1 : MAX_REPORT_OUTPUT_BYTES
    );
    const hasWrittenOutputs = Boolean(
      outputs.markdownPath || outputs.htmlPath || outputs.remediationPath || outputs.winsPath || outputs.svgFiles.length > 0
    );
    const payload = hasWrittenOutputs ? { ...capped, outputs } : capped;
    const finalPayload =
      asJson && Buffer.byteLength(JSON.stringify(payload), 'utf8') > MAX_REPORT_OUTPUT_BYTES - 1
        ? capped
        : payload;

    if (outputMode === 'toon') {
      return {
        ok: true,
        stdout: emitBoundedToon(
          toToonAggregateReport(fullReport, hasWrittenOutputs ? outputs : null),
          MAX_REPORT_OUTPUT_BYTES - 1
        ),
        data: finalPayload,
      };
    }
    return {
      ok: true,
      stdout: asJson
        ? `${JSON.stringify(finalPayload)}\n`
        : `${formatAggregateReportHuman(fullReport, hasWrittenOutputs ? outputs : null)}\n`,
      data: finalPayload,
    };
  }

  if (cmd === 'remediate') {
    const flags = parseCommandFlags(args, {
      commandName: 'remediate',
      booleans: ['--json', '--stdin'],
      values: ['--boards', '--report', '--sarif', '--out', '--title', '--target', '--graph', '--cwd'],
      allowFreeTextValues: ['--title', '--target'],
    });
    const asJson = flags.has('--json');
    const useStdin = flags.has('--stdin');
    const boardsRaw = flags.get('--boards');
    const reportRaw = flags.get('--report');
    const sarifRaw = flags.get('--sarif');
    const inputCount = [Boolean(boardsRaw), Boolean(reportRaw), Boolean(sarifRaw), useStdin].filter(Boolean).length;
    if (inputCount === 0) {
      throw new Error('remediate requires one input source: --boards <p1,p2>, --report <json>, --sarif <sarif>, or --stdin');
    }
    if (inputCount > 1) {
      throw new Error('remediate accepts only one input source at a time (--boards, --report, --sarif, or --stdin)');
    }
    const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
    const outFlag = flags.get('--out');
    const { aggregateCrewReport } = loadReportAggregate();
    const {
      MAX_REMEDIATION_INPUT_BYTES,
      loadRemediationReportFromInput,
      buildAgentRemediationPlan,
      renderAgentRemediationMarkdown,
    } = loadRemediationPlaybook();

    const readSafeInputFile = (rawPath, label) => {
      if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(rawPath)) {
        throw new Error(`Refusing unsafe ${label} path: ${rawPath}`);
      }
      const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(resolvedCwd, rawPath);
      assertNoAncestorSymlinks(abs, label);
      assertNotSymlinkIfExists(abs, label);
      return readRegularFileBounded(abs, MAX_REMEDIATION_INPUT_BYTES, label);
    };

    let fullReport;
    if (boardsRaw) {
      const boardPaths = boardsRaw.split(',').map((s) => s.trim()).filter(Boolean);
      if (boardPaths.length === 0) {
        throw new Error('Missing required --boards <path1,path2,...>');
      }
      fullReport = aggregateCrewReport({
        boards: boardPaths,
        title: flags.get('--title'),
        target: flags.get('--target'),
        graphPath: flags.get('--graph'),
        cwd: resolvedCwd,
        excludePaths: outFlag ? [outFlag] : [],
        env,
      });
    } else if (reportRaw) {
      const rawText = readSafeInputFile(reportRaw, '--report');
      fullReport = loadRemediationReportFromInput({
        rawText,
        format: 'json',
        title: flags.get('--title') || null,
        target: flags.get('--target') || null,
      });
    } else if (sarifRaw) {
      const rawText = readSafeInputFile(sarifRaw, '--sarif');
      fullReport = loadRemediationReportFromInput({
        rawText,
        format: 'sarif',
        title: flags.get('--title') || null,
        target: flags.get('--target') || null,
      });
    } else {
      const stdinText = io.stdinText !== undefined ? String(io.stdinText) : readStdinBounded(MAX_REMEDIATION_INPUT_BYTES);
      fullReport = loadRemediationReportFromInput({
        rawText: stdinText,
        format: 'auto',
        title: flags.get('--title') || null,
        target: flags.get('--target') || null,
      });
    }

    const plan = buildAgentRemediationPlan(fullReport, {
      cwd: resolvedCwd,
      graphPath: flags.get('--graph'),
      env,
    });
    const md = renderAgentRemediationMarkdown(fullReport, {
      cwd: resolvedCwd,
      graphPath: flags.get('--graph'),
      env,
    });

    let writtenPath = null;
    if (outFlag !== undefined) {
      if (typeof outFlag !== 'string' || !outFlag.trim() || outFlag.includes('\0') || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(outFlag)) {
        throw new Error(`Refusing unsafe --out path: ${outFlag}`);
      }
      const resolvedOut = path.isAbsolute(outFlag) ? path.resolve(outFlag) : path.resolve(resolvedCwd, outFlag);
      assertNoAncestorSymlinks(resolvedOut, 'agent remediation playbook');
      assertNotSymlinkIfExists(resolvedOut, 'agent remediation playbook');
      writeAtomicNoFollow(resolvedOut, md, 'agent remediation playbook', 0o600);
      writtenPath = path.relative(resolvedCwd, resolvedOut) || outFlag;
    }

    const summary = {
      schemaVersion: plan.schemaVersion,
      title: plan.title,
      target: plan.target,
      graphSource: plan.graphSource,
      totalFindings: plan.totalFindings,
      highBlastCount: plan.highBlastCount,
      fileSliceCount: plan.fileGroups.length,
      ...(writtenPath ? { remediationPath: writtenPath } : {}),
      verificationCommands: plan.verificationCommands,
    };
    return {
      ok: true,
      exitCode: 0,
      stdout: asJson
        ? `${JSON.stringify(summary)}\n`
        : writtenPath
          ? `Agent Remediation Playbook written to ${writtenPath} (${plan.totalFindings} finding(s), ${plan.highBlastCount} high blast-radius, ${plan.fileGroups.length} disjoint file slice(s), graph=${plan.graphSource})\n`
          : md,
      data: summary,
    };
  }

  if (cmd === 'reanalyze') {
    const flags = parseCommandFlags(args, {
      commandName: 'reanalyze',
      booleans: ['--json'],
      values: ['--project', '--cwd', '--theme', '--palette'],
      allowFreeTextValues: ['--project'],
    });
    const asJson = flags.has('--json');
    const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
    const { resolveTelemetryDir, ensureSafeTelemetryDir, collectCrewHqSnapshot } = loadHqTelemetry();
    const { runProjectReanalysis } = loadHqReports();
    const { renderCrewHqDashboardHtml, VALID_PALETTES } = loadHqDashboard();
    const telemetryDir = resolveTelemetryDir(env);
    ensureSafeTelemetryDir(telemetryDir);

    const themeRaw = (flags.get('--theme') || 'dark').trim().toLowerCase();
    const paletteRaw = (flags.get('--palette') || 'blue').trim().toLowerCase();
    const effectiveTheme = themeRaw === 'light' ? 'light' : 'dark';
    const effectivePalette = VALID_PALETTES.has(paletteRaw) ? paletteRaw : 'blue';

    const result = runProjectReanalysis({
      project: flags.get('--project') || undefined,
      cwd: flags.get('--project') ? undefined : resolvedCwd,
      telemetryDir,
      env,
    });

    // Rebuild static dashboard.html so the new report & diff appear immediately
    try {
      const snapshot = collectCrewHqSnapshot({ cwd: resolvedCwd, env, telemetryDir });
      const html = renderCrewHqDashboardHtml(snapshot, { theme: effectiveTheme, palette: effectivePalette });
      writeAtomicNoFollow(path.join(telemetryDir, 'dashboard.html'), html, 'dashboard HTML', 0o600, telemetryDir);
    } catch {
      // Non-fatal
    }

    const rpt = result.report;
    const cmp = result.comparison;
    const humanLines = [
      `CrewFlashMob Re-Analysis Complete: ${result.project}`,
      `  Report ID  : ${rpt.reportId}`,
      `  Risk Grade : Grade ${rpt.riskGrade} (score ${rpt.overallRiskScore}/100 · ${rpt.totalFindings} findings · ${rpt.boardCount} boards)`,
      ...(cmp
        ? [
            `  Comparison : vs ${cmp.previousReportId} (${cmp.gradeBefore} -> ${cmp.gradeAfter}, risk delta ${cmp.riskScoreDelta >= 0 ? '+' : ''}${cmp.riskScoreDelta}, resolved ${cmp.resolvedCount}, new ${cmp.newCount}, persisting ${cmp.persistingCount})`,
          ]
        : ['  Comparison : Initial baseline report archived for this project']),
      `  Dashboard  : ${path.join(telemetryDir, 'dashboard.html')}`,
    ];

    return {
      ok: true,
      stdout: asJson ? `${JSON.stringify(result)}\n` : `${humanLines.join('\n')}\n`,
      data: result,
    };
  }

  if (cmd === 'dashboard') {
    const flags = parseCommandFlags(args, {
      commandName: 'dashboard',
      booleans: ['--json', '--serve', '--no-open'],
      values: ['--out', '--theme', '--palette', '--title', '--cwd', '--port'],
      allowFreeTextValues: ['--title'],
      numericValues: ['--port'],
    });
    const asJson = flags.has('--json');
    const serveMode = flags.has('--serve');
    const themeRaw = (flags.get('--theme') || 'dark').trim().toLowerCase();
    if (themeRaw !== 'light' && themeRaw !== 'dark') {
      throw new Error(`Invalid --theme "${themeRaw}": expected light or dark`);
    }
    const paletteRaw = (flags.get('--palette') || 'blue').trim().toLowerCase();
    const { renderCrewHqDashboardHtml, VALID_PALETTES } = loadHqDashboard();
    if (!VALID_PALETTES.has(paletteRaw)) {
      throw new Error(`Invalid --palette "${paletteRaw}": expected blue, green, or purple`);
    }
    const portNum = flags.get('--port') !== undefined ? Number(flags.get('--port')) : 0;
    if (!Number.isInteger(portNum) || portNum < 0 || portNum > 65535) {
      throw new Error(`Invalid --port "${flags.get('--port')}": expected 0..65535`);
    }
    const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
    const {
      MAX_HQ_OUTPUT_BYTES,
      resolveTelemetryDir,
      ensureSafeTelemetryDir,
      collectCrewHqSnapshot,
      capHqSnapshot,
    } = loadHqTelemetry();

    const telemetryDir = resolveTelemetryDir(env);
    ensureSafeTelemetryDir(telemetryDir);
    const snapshot = collectCrewHqSnapshot({ cwd: resolvedCwd, env, telemetryDir });
    const html = renderCrewHqDashboardHtml(snapshot, {
      theme: themeRaw,
      palette: paletteRaw,
      title: flags.get('--title'),
    });

    const outFlag = flags.get('--out');
    let outPath = path.join(telemetryDir, 'dashboard.html');
    let stopDir = telemetryDir;
    if (outFlag !== undefined) {
      if (typeof outFlag !== 'string' || !outFlag.trim() || outFlag.includes('\0')) {
        throw new Error('Invalid --out path');
      }
      if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(outFlag)) {
        throw new Error(`Refusing path traversal in --out: ${outFlag}`);
      }
      outPath = path.isAbsolute(outFlag) ? path.resolve(outFlag) : path.resolve(resolvedCwd, outFlag);
      stopDir = null;
    }
    assertNoAncestorSymlinks(outPath, 'dashboard HTML', stopDir);
    assertNotSymlinkIfExists(outPath, 'dashboard HTML');
    writeAtomicNoFollow(outPath, html, 'dashboard HTML', 0o600, stopDir);

    const capped = capHqSnapshot(snapshot, asJson ? MAX_HQ_OUTPUT_BYTES - 1 : MAX_HQ_OUTPUT_BYTES);
    const p = snapshot.portfolio || {};
    const displayOut = path.isAbsolute(outFlag || '') ? outPath : (path.relative(resolvedCwd, outPath) || 'dashboard.html');
    const humanLines = [
      `CrewFlashMob HQ Dashboard Ready (${snapshot.cacheBackend} · ${paletteRaw}/${themeRaw})`,
      `  HTML Dashboard : ${outPath}`,
      `  Economics      : $${Number(p.costUsd || 0).toFixed(2)} spend · $${Number(p.cacheSavingsUsd || 0).toFixed(2)} cache saved (${Number(p.cacheHitPct || 0).toFixed(1)}% hit) · ${p.sessions || 0} sessions / ${p.turns || 0} turns`,
      `  Verified Value : ${Number(p.totalVerifiedVvu || 0).toFixed(2)} VV (${p.verifiedWins || 0} verified wins, ${p.unverifiedWins || 0} quarantined at 0 VV) · ${Number(p.deliveryPaceVvPerHr || 0).toFixed(1)} VV/hr`,
      `  Projects/Rpts  : ${(snapshot.workspaces || []).length} project(s) · ${(snapshot.reports || []).length} archived report(s)`,
      `  Crew Roster    : ${snapshot.installedAgentCount || 0} / ${(snapshot.agents || []).length} installed`,
    ];
    return {
      ok: true,
      stdout: asJson ? `${JSON.stringify({ ...capped, dashboardFile: displayOut })}\n` : `${humanLines.join('\n')}\n`,
      data: { ...capped, dashboardPath: outPath },
      ...(serveMode
        ? {
            serveConfig: {
              cwd: resolvedCwd,
              env,
              telemetryDir,
              theme: themeRaw,
              palette: paletteRaw,
              title: flags.get('--title'),
              port: portNum,
            },
          }
        : {}),
    };
  }

  if (cmd === 'statusbar') {
    const flags = parseCommandFlags(args, {
      commandName: 'statusbar',
      booleans: ['--json'],
      values: ['--harness', '--format', '--cwd'],
    });
    const format = flags.has('--json') ? 'json' : (flags.get('--format') || 'ansi');
    const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
    const { renderStatusBar } = loadStatusBar();
    const res = renderStatusBar({
      harness: flags.get('--harness') || 'auto',
      format,
      cwd: resolvedCwd,
      env,
    });
    return {
      ok: true,
      stdout: res.text,
      data: res.data,
    };
  }

  if (cmd === 'update') {
    const sub = args.shift();
    if (!sub || sub === '-h' || sub === '--help') {
      return {
        ok: true,
        stdout: [
          'Usage:',
          '  crew-flashmob update status [--harness <id>] [--json]',
          '  crew-flashmob update config [--enable|--disable|--toggle] [--interval-hours <1..168>] [--personas true|false] [--json]',
          '  crew-flashmob update check [--harness <id>] [--force] [--check-only] [--background] [--json]',
          '',
        ].join('\n'),
      };
    }

    const {
      getAutoUpdateStatusSummary,
      updateAutoUpdateConfig,
      checkAndMaybeAutoUpdate,
      parseIntervalHours,
    } = loadAutoUpdate();

    if (sub === 'status') {
      const flags = parseCommandFlags(args, {
        commandName: 'update status',
        booleans: ['--json'],
        values: ['--harness'],
      });
      const asJson = flags.has('--json');
      const summary = getAutoUpdateStatusSummary({
        env,
        harness: flags.get('--harness') || null,
      });
      const lines = [
        `CrewFlashMob Auto-Update: ${summary.enabled ? 'ENABLED' : 'DISABLED'} (every ${summary.intervalHours}h · installed personas: ${summary.updatePersonas ? 'ENABLED' : 'DISABLED'})`,
        `  Installed Version : v${summary.installedVersion}`,
        `  Latest Known      : ${summary.latestVersion ? `v${summary.latestVersion}` : '(not checked yet)'}`,
        `  Status            : ${summary.status}${summary.enclaveBlocked ? ' (enclave/no-network)' : ''}`,
        `  CLI Harness       : ${summary.harness} (${summary.isCliHarness ? 'eligible for auto-update' : 'non-CLI; check-only'})`,
        `  Last Checked      : ${summary.lastCheckedAt || 'never'}`,
        `  Next Check        : ${summary.nextCheckAt || 'disabled'}`,
        ...(summary.lastUpdatedAt ? [`  Last Updated      : ${summary.lastUpdatedAt} (from v${summary.lastUpdatedFrom || '?'})`] : []),
        ...(Array.isArray(summary.lastPersonasUpdated) && summary.lastPersonasUpdated.length > 0
          ? [`  Personas Updated  : ${summary.lastPersonasUpdated.join(', ')} (${summary.lastPersonasUpdatedAt || 'recent'})`]
          : []),
        ...(summary.lastError ? [`  Last Error        : ${summary.lastError}`] : []),
      ];
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(summary)}\n` : `${lines.join('\n')}\n`,
        data: summary,
      };
    }

    if (sub === 'config') {
      const flags = parseCommandFlags(args, {
        commandName: 'update config',
        booleans: ['--enable', '--disable', '--toggle', '--json'],
        values: ['--interval-hours', '--personas'],
        numericValues: ['--interval-hours'],
      });
      const modeFlags = [flags.has('--enable'), flags.has('--disable'), flags.has('--toggle')].filter(Boolean).length;
      if (modeFlags > 1) {
        throw new Error('Specify at most one of --enable, --disable, or --toggle');
      }
      const patch = {};
      if (flags.has('--enable')) patch.enabled = true;
      if (flags.has('--disable')) patch.enabled = false;
      if (flags.has('--toggle')) patch.toggle = true;
      if (flags.get('--interval-hours') !== undefined) {
        patch.intervalHours = parseIntervalHours(flags.get('--interval-hours'));
      }
      if (flags.get('--personas') !== undefined) {
        const rawP = String(flags.get('--personas')).trim().toLowerCase();
        if (rawP === 'true' || rawP === '1' || rawP === 'yes' || rawP === 'on') {
          patch.updatePersonas = true;
        } else if (rawP === 'false' || rawP === '0' || rawP === 'no' || rawP === 'off') {
          patch.updatePersonas = false;
        } else {
          throw new Error(`Invalid --personas "${flags.get('--personas')}": expected true or false`);
        }
      }
      const saved = updateAutoUpdateConfig(patch, { env });
      const summary = getAutoUpdateStatusSummary({ env });
      const asJson = flags.has('--json');
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(summary)}\n`
          : `CrewFlashMob auto-update -> ${saved.enabled ? 'ENABLED' : 'DISABLED'} (interval: ${saved.intervalHours}h, installed personas: ${saved.updatePersonas ? 'ENABLED' : 'DISABLED'})\n`,
        data: summary,
      };
    }

    if (sub === 'check') {
      const flags = parseCommandFlags(args, {
        commandName: 'update check',
        booleans: ['--force', '--check-only', '--background', '--json'],
        values: ['--harness'],
      });
      const asJson = flags.has('--json');
      const background = flags.has('--background');
      const checkOpts = {
        env,
        harness: flags.get('--harness') || null,
        force: flags.has('--force'),
        checkOnly: flags.has('--check-only'),
      };
      return {
        ok: true,
        stdout: '',
        asyncTask: async () => {
          const res = await checkAndMaybeAutoUpdate(checkOpts);
          if (background) {
            return { ok: true, stdout: '', exitCode: 0, data: res };
          }
          if (asJson) {
            return {
              ok: res.ok !== false,
              stdout: `${JSON.stringify(res)}\n`,
              exitCode: res.ok === false ? 1 : 0,
              data: res,
            };
          }
          const personasUpdated =
            res.personas && Array.isArray(res.personas.updated) && res.personas.updated.length > 0
              ? ` · personas updated: ${res.personas.updated.join(', ')}`
              : '';
          const msg = res.status === 'personas_updated'
            ? `CrewFlashMob v${res.installedVersion} is up to date${personasUpdated} (${res.harness})`
            : res.updated
              ? `Updated CrewFlashMob v${res.previousVersion} -> v${res.installedVersion}${personasUpdated} (${res.harness})`
              : res.status === 'up_to_date'
                ? `CrewFlashMob v${res.installedVersion} is up to date`
                : res.status === 'update_available'
                  ? `CrewFlashMob update available: v${res.installedVersion} -> v${res.latestVersion}${res.error ? ` (${res.error})` : ''}`
                  : res.status === 'skipped_non_cli'
                    ? `CrewFlashMob update available: v${res.installedVersion} -> v${res.latestVersion} (skipped auto-update outside CLI harness: ${res.harness})`
                    : res.status === 'skipped_disabled'
                      ? 'CrewFlashMob auto-update is disabled (run `crew-flashmob update config --enable` or use `--force`)'
                      : res.status === 'skipped_enclave'
                        ? 'CrewFlashMob auto-update skipped (enclave/no-network mode)'
                        : res.status === 'error'
                          ? `CrewFlashMob update check failed: ${res.error || 'unknown error'}`
                          : `CrewFlashMob auto-update status: ${res.status}${res.nextCheckAt ? ` (next check ${res.nextCheckAt})` : ''}`;
          return {
            ok: res.ok !== false,
            stdout: `${msg}\n`,
            exitCode: res.ok === false ? 1 : 0,
            data: res,
          };
        },
      };
    }

    throw new Error(`Unknown update subcommand: ${sub} (expected: status, config, check)`);
  }

  if (cmd === 'wins') {
    const sub = args.shift();
    if (sub === 'record') {
      const flags = parseCommandFlags(args, {
        commandName: 'wins record',
        booleans: ['--json'],
        values: ['--file', '--cwd'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const rawIn = readStdin(MAX_STDIN_BYTES).trim();
      if (!rawIn) {
        throw new Error('Missing JSON or JSONL win payload on stdin');
      }
      const records = [];
      if (rawIn.startsWith('[') || (rawIn.startsWith('{') && !rawIn.includes('\n'))) {
        const parsed = JSON.parse(rawIn);
        if (Array.isArray(parsed)) records.push(...parsed);
        else if (parsed && Array.isArray(parsed.wins)) records.push(...parsed.wins);
        else records.push(parsed);
      } else {
        for (const line of rawIn.split('\n')) {
          const t = line.trim();
          if (t.startsWith('{')) records.push(JSON.parse(t));
        }
      }
      const { recordVerifiableWins, refreshStatusCacheWins } = loadHqTelemetry();
      const winsFileFlag = flags.get('--file');
      const res = recordVerifiableWins(records, {
        winsFile: winsFileFlag,
        cwd: resolvedCwd,
        env,
      });
      if (!winsFileFlag) {
        try {
          refreshStatusCacheWins({ env, lastEvent: 'wins-record' });
        } catch {
          // Non-fatal: never break wins record if status-cache write fails
        }
      }
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(res)}\n`
          : `Recorded ${res.added} win(s) (${res.verifiedAdded} verified, ${res.quarantinedAdded} quarantined at 0 VV, ${res.duplicates} dup skipped) · Total: ${res.totalVerifiedVvu.toFixed(2)} VV\n`,
        data: res,
      };
    }

    if (sub === 'list') {
      const flags = parseCommandFlags(args, {
        commandName: 'wins list',
        booleans: ['--json'],
        values: ['--file', '--persona', '--cwd'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const { MAX_HQ_OUTPUT_BYTES, resolveTelemetryDir, readWinsFromFile } = loadHqTelemetry();
      const targetFile = flags.get('--file')
        ? path.resolve(resolvedCwd, flags.get('--file'))
        : path.join(resolveTelemetryDir(env), 'wins.jsonl');
      let list = readWinsFromFile(targetFile);
      const personaFilter = (flags.get('--persona') || '').trim().toLowerCase();
      if (personaFilter) {
        list = list.filter((w) => w.personaId === personaFilter || w.displayName.toLowerCase() === personaFilter);
      }
      const totalVerifiedVvu = Math.round(list.reduce((s, w) => s + (w.verified ? w.vvu : 0), 0) * 100) / 100;
      const verifiedCount = list.filter((w) => w.verified).length;
      const unverifiedCount = list.length - verifiedCount;
      let shown = list;
      let truncated = false;
      while (shown.length > 0 && Buffer.byteLength(JSON.stringify({ totalVerifiedVvu, verifiedCount, unverifiedCount, truncated, wins: shown }), 'utf8') > MAX_HQ_OUTPUT_BYTES - 64) {
        shown = shown.slice(0, Math.floor(shown.length / 2));
        truncated = true;
      }
      const payload = { totalVerifiedVvu, verifiedCount, unverifiedCount, truncated, wins: shown };
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(payload)}\n`
          : `Verifiable Wins: ${verifiedCount} verified (${totalVerifiedVvu.toFixed(2)} VV), ${unverifiedCount} quarantined (0 VV)\n${shown.map((w) => `  - [${w.verified ? `${w.vvu.toFixed(2)} VV` : '0.00 VV QUARANTINED'}] ${w.displayName}: ${w.title} (${w.proof.proofRef})`).join('\n')}\n`,
        data: payload,
      };
    }

    throw new Error(`Unknown wins subcommand: ${sub || '(missing)'} (expected record or list)`);
  }

  if (cmd === 'debrief') {
    const flags = parseCommandFlags(args, {
      commandName: 'debrief',
      booleans: ['--json', '--no-archive'],
      values: ['--run', '--slug', '--board', '--plan', '--report', '--depth', '--format', '--theme', '--out', '--cwd', '--project', '--kind', '--harness'],
    });
    const asJson = flags.has('--json');
    const shouldArchive = !flags.has('--no-archive');
    const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
    const {
      MAX_DEBRIEF_OUTPUT_BYTES,
      normalizeDepth,
      loadMasteryDebriefFromDisk,
      renderDebriefMarkdown,
      renderDebriefStandaloneHtml,
      archiveMasteryDebrief,
      capDebriefCliOutput,
    } = loadMasteryDebrief();

    const depth = normalizeDepth(flags.get('--depth'), 'practitioner');
    const rawFormat = String(flags.get('--format') || (asJson ? 'json' : 'markdown')).trim().toLowerCase();
    const format = ['text', 'markdown', 'md', 'html', 'json'].includes(rawFormat) ? rawFormat : 'markdown';
    const theme = String(flags.get('--theme') || 'dark').trim().toLowerCase() === 'light' ? 'light' : 'dark';

    const debrief = loadMasteryDebriefFromDisk({
      cwd: resolvedCwd,
      run: flags.get('--run') || flags.get('--slug') || undefined,
      boardPath: flags.get('--board') || undefined,
      planPath: flags.get('--plan') || undefined,
      reportPath: flags.get('--report') || undefined,
      project: flags.get('--project') || undefined,
      kind: flags.get('--kind') || undefined,
      harness: flags.get('--harness') || undefined,
    });

    let archiveInfo = { archived: false, jsonPath: null, indexPath: null };
    if (shouldArchive) {
      archiveInfo = archiveMasteryDebrief(debrief, { env });
    }

    const outArg = flags.get('--out');
    let outPath = null;
    if (outArg) {
      const targetPath = path.resolve(resolvedCwd, outArg);
      assertNoAncestorSymlinks(targetPath, 'debrief --out path', resolvedCwd);
      let fileContent;
      if (format === 'html' || /\.html?$/i.test(targetPath)) {
        fileContent = renderDebriefStandaloneHtml(debrief, { theme });
      } else if (format === 'json' || /\.json$/i.test(targetPath)) {
        fileContent = `${JSON.stringify(debrief, null, 2)}\n`;
      } else {
        fileContent = renderDebriefMarkdown(debrief, { depth });
      }
      writeAtomicNoFollow(targetPath, fileContent, 'debrief output file', 0o600, resolvedCwd);
      outPath = targetPath;
    }

    if (asJson || format === 'json') {
      const capped = capDebriefCliOutput(debrief, MAX_DEBRIEF_OUTPUT_BYTES, {
        depth,
        ...(outPath ? { outPath } : {}),
        archived: archiveInfo.archived,
      });
      return { ok: true, stdout: `${JSON.stringify(capped)}\n`, data: capped };
    }
    if (format === 'html' && !outPath) {
      return { ok: true, stdout: `${renderDebriefStandaloneHtml(debrief, { theme })}\n`, data: debrief };
    }
    const md = renderDebriefMarkdown(debrief, { depth });
    const suffix = outPath ? `\nSaved debrief to: ${outPath}\n` : '';
    return { ok: true, stdout: `${md}${suffix}`, data: debrief };
  }

  if (cmd === 'hook-ingest') {
    const flags = parseCommandFlags(args, {
      commandName: 'hook-ingest',
      booleans: ['--json'],
      values: ['--event', '--harness', '--cwd'],
    });
    const asJson = flags.has('--json');
    const eventName = flags.get('--event') || 'hook';
    const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
    let evt = {};
    if (eventName !== 'hud-refresh' || io.stdinText !== undefined) {
      try {
        const rawIn = readStdin(MAX_STDIN_BYTES).trim();
        if (rawIn.startsWith('{')) evt = JSON.parse(rawIn);
      } catch {}
    }
    const { ingestHookEvent } = loadHqTelemetry();
    const res = ingestHookEvent(evt, {
      event: eventName,
      harness: flags.get('--harness') || 'claude',
      cwd: resolvedCwd,
      env,
    });
    return {
      ok: true,
      stdout: asJson ? `${JSON.stringify(res)}\n` : `Ingested hook (${res.backend}): sessionUpdated=${res.sessionUpdated}, winsRecorded=${res.winsRecorded}, totalVV=${res.totalVerifiedVvu}\n`,
      data: res,
    };
  }

  if (cmd === 'models') {
    const modelsHelpText = [
      'Usage:',
      '  crew-flashmob models stats [--model <m>] [--task-type <t>] [--work-domain <d>] [--topology <t>] [--persona <p>] [--outcome <o>] [--group-by-version] [--limit <n>] [--offset <n>] [--json]',
      '  crew-flashmob models record [--model <m>] [--harness <h>] [--task-type <t>] [--topology <t>] [--prompt-weight <w>] [--score <n>] [--spark-mode <off|auto|on>] [--spark-active <true|false>] [--spark-stage <stage>] [--spark-hypotheses <n>] [--json]',
      '  crew-flashmob models export --out <path> [--format json|ndjson] [--model <m>] [--cwd <d>] [--json]',
      '  crew-flashmob models recommend [--model <m>] [--task-type <t>] [--apply] [--json] [--format json|toon]',
      '  crew-flashmob models profile <show|set|reset|list> [--model <m>] [--harness <h>] [--prompt-weight <w>] [--prompt-style <s>] [--json]',
      '  crew-flashmob models import-calibration <file> [--force] [--no-seed-runs] [--cwd <d>] [--json]',
    ].join('\n');
    if (args.length === 1 && (args[0] === '-h' || args[0] === '--help' || args[0] === 'help')) {
      return { ok: true, exitCode: 0, stdout: `${modelsHelpText}\n` };
    }
    const sub = args[0] && !args[0].startsWith('-') ? args[0].toLowerCase() : 'stats';
    const subArgs = args[0] && !args[0].startsWith('-') ? args.slice(1) : args;
    if (!['stats', 'record', 'profile', 'recommend', 'export', 'import-calibration'].includes(sub)) {
      throw new Error(
        `Unknown models subcommand: ${sub} (expected: stats, record, profile, recommend, export, import-calibration)`
      );
    }
    const {
      MAX_MODEL_OUTPUT_BYTES,
      loadUserModelProfiles,
      saveUserModelProfile,
      resetUserModelProfile,
      resolveEffectiveModelProfile,
      importCalibrationProfile,
      recordModelRun,
      summarizeModelPerformance,
      exportModelPerformance,
    } = loadModelProfiles();

    if (sub === 'import-calibration') {
      const importHelpText = [
        'Usage:',
        '  crew-flashmob models import-calibration <file> [--force] [--no-seed-runs] [--cwd <d>] [--json]',
      ].join('\n');
      if (subArgs.includes('-h') || subArgs.includes('--help')) {
        return { ok: true, exitCode: 0, stdout: `${importHelpText}\n` };
      }
      const positionals = [];
      const flagOnlyArgs = [];
      const valueFlags = new Set(['--file', '--cwd']);
      for (let i = 0; i < subArgs.length; i += 1) {
        const tok = subArgs[i];
        if (typeof tok === 'string' && valueFlags.has(tok)) {
          flagOnlyArgs.push(tok);
          if (i + 1 < subArgs.length) {
            flagOnlyArgs.push(subArgs[i + 1]);
            i += 1;
          }
        } else if (typeof tok === 'string' && tok.startsWith('-')) {
          flagOnlyArgs.push(tok);
        } else {
          positionals.push(tok);
        }
      }
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument for models import-calibration: ${positionals[1]}`);
      }
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'models import-calibration',
        booleans: ['--json', '--force', '--no-seed-runs', '-h', '--help'],
        values: ['--file', '--cwd'],
      });
      if (positionals.length === 1 && flags.get('--file') !== undefined) {
        throw new Error('Specify calibration file either positionally or via --file, not both');
      }
      const rawCalFile = positionals[0] || flags.get('--file');
      if (!rawCalFile || typeof rawCalFile !== 'string' || !rawCalFile.trim()) {
        throw new Error('models import-calibration requires <file> path');
      }
      const explicitCwdFlag = flags.get('--cwd');
      if (typeof explicitCwdFlag === 'string' && explicitCwdFlag.trim().split(/[\\/]+/).includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${explicitCwdFlag}`);
      }
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd);
      const trimmedCalFile = rawCalFile.trim();
      const asJson = flags.has('--json');
      const receipt = importCalibrationProfile(trimmedCalFile, {
        force: flags.has('--force'),
        noSeedRuns: flags.has('--no-seed-runs'),
        cwd: hasExplicitCwd ? rawCwd : resolvedCwd,
        env,
      });
      if (asJson) {
        const jsonStdout = `${JSON.stringify(receipt)}\n`;
        if (Buffer.byteLength(jsonStdout, 'utf8') > MAX_MODEL_OUTPUT_BYTES) {
          throw new Error(`models import-calibration JSON exceeds ${MAX_MODEL_OUTPUT_BYTES} byte stdout limit`);
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: jsonStdout,
          data: receipt,
        };
      }
      const forcedTag = receipt.forced ? ' [FORCED VETO OVERRIDE]' : '';
      return {
        ok: true,
        exitCode: 0,
        stdout: `Imported calibrated profile for '${receipt.modelId}' -> ${receipt.profilesPath}${forcedTag} (weight=${receipt.profile.promptWeight || 'auto'}, style=${receipt.profile.promptStyle || 'invariant-contract'}, FUI=${receipt.fuiScorePct}%, defectCatch=${receipt.seededDefectCatchPct ?? 'n/a'}%, seededRuns=${receipt.seededRunsCount})\n`,
        data: receipt,
      };
    }

    if (sub === 'export') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'models export',
        booleans: ['--json', '--group-by-version'],
        values: ['--out', '--format', '--model', '--task-type', '--work-domain', '--topology', '--persona', '--outcome', '--source', '--workspace-hash', '--cwd'],
      });
      const asJson = flags.has('--json');
      const outFlag = flags.get('--out');
      if (!outFlag) {
        throw new Error('Missing required --out <path>');
      }
      const { hasExplicitCwd, rawCwd, resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
      const outPath = resolveOptionalCwdPath(outFlag, hasExplicitCwd, rawCwd);
      const receipt = exportModelPerformance({
        outPath,
        format: flags.get('--format'),
        model: flags.get('--model'),
        taskType: flags.get('--task-type'),
        workDomain: flags.get('--work-domain'),
        topology: flags.get('--topology'),
        persona: flags.get('--persona'),
        outcome: flags.get('--outcome'),
        runSource: flags.get('--source'),
        workspaceHash: flags.get('--workspace-hash'),
        groupByVersion: flags.has('--group-by-version'),
        cwd: resolvedCwd,
        env,
      });
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(receipt)}\n`
          : `Exported ${receipt.runCount} model run(s) (${receipt.modelsTracked} model(s), ${receipt.matrixRows} matrix cell(s), ${receipt.format}, ${receipt.bytesWritten} bytes) to ${receipt.outPath}\n`,
        data: receipt,
      };
    }

    if (sub === 'record') {
      const recordValueFlags = [
        '--run-id', '--model', '--version', '--harness', '--task-type', '--work-domain', '--task-label', '--benchmark-id',
        '--persona', '--lane', '--topology', '--prompt-weight', '--slices', '--score',
        '--checks-passed', '--checks-total', '--vvu', '--retries', '--rejections',
        '--wall-clock-ms', '--input-tokens', '--output-tokens', '--cached-tokens',
        '--cost-usd', '--outcome', '--source', '--workspace-hash', '--failure-reason', '--exit-code', '--notes',
        '--spark-mode', '--spark-active', '--spark-stage', '--spark-hypotheses',
      ];
      const recordBoolFlags = ['--json', '--success', '--failed', '--timed-out', '--timeout'];
      const flags = parseCommandFlags(subArgs, {
        commandName: 'models record',
        booleans: recordBoolFlags,
        values: recordValueFlags,
        numericValues: ['--spark-hypotheses', '--exit-code', '--score'],
        allowFreeTextValues: ['--notes', '--failure-reason'],
      });
      const asJson = flags.has('--json');
      const rawWsHashFlag = flags.get('--workspace-hash');
      if (rawWsHashFlag !== undefined && !/^[0-9a-f]{16,64}$/i.test(String(rawWsHashFlag).trim())) {
        throw new Error('Invalid --workspace-hash: expected 16-char lowercase hex SHA-256 prefix (never a raw filesystem path)');
      }
      const rawSparkModeFlag = flags.get('--spark-mode');
      const rawSparkActiveFlag = flags.get('--spark-active');
      const rawSparkStageFlag = flags.get('--spark-stage');
      const rawSparkHypFlag = flags.get('--spark-hypotheses');
      let parsedSparkHypotheses;
      if (rawSparkHypFlag !== undefined) {
        const trimmedHyp = String(rawSparkHypFlag).trim();
        if (!/^\d+$/.test(trimmedHyp)) {
          throw new Error(`Invalid --spark-hypotheses "${rawSparkHypFlag}": expected non-negative integer`);
        }
        parsedSparkHypotheses = Number.parseInt(trimmedHyp, 10);
      }

      const explicitSourceFlag = flags.get('--source');
      const hasAnyRecordCliFlag =
        recordValueFlags.some((f) => flags.get(f) !== undefined) ||
        ['--success', '--failed', '--timed-out', '--timeout'].some((f) => flags.has(f));

      const readOptionalStdinWhenFlagged = () => {
        if (typeof io.stdin === 'string') return io.stdin;
        if (typeof io.readStdin === 'function') return io.readStdin();
        if (!hasAnyRecordCliFlag) return readStdin();
        if (process.stdin && process.stdin.isTTY) return '';
        // Non-blocking first-byte probe on fd 0: returns '' in 0 ms when an idle non-TTY test runner pipe has no piped JSON,
        // while reading to EOF if stdin actually carries piped bytes.
        const chunkSize = Math.min(STDIN_CHUNK_BYTES, Math.max(1, MAX_STDIN_BYTES + 1));
        const buf = Buffer.allocUnsafe(chunkSize);
        const chunks = [];
        let total = 0;
        let eagainRetries = 0;
        while (true) {
          const toRead = Math.min(chunkSize, MAX_STDIN_BYTES - total + 1);
          let n = 0;
          try {
            n = fs.readSync(0, buf, 0, toRead, null);
          } catch (err) {
            if (err && err.code === 'EINTR') continue;
            if (err && (err.code === 'EAGAIN' || err.code === 'EWOULDBLOCK')) {
              if (total === 0) return '';
              eagainRetries += 1;
              if (eagainRetries > STDIN_MAX_EAGAIN_RETRIES) {
                throw new Error('Timed out waiting for stdin (EAGAIN)');
              }
              Atomics.wait(STDIN_WAIT_ARRAY, 0, 0, STDIN_EAGAIN_WAIT_MS);
              continue;
            }
            if (total === 0) return '';
            throw err;
          }
          if (n === 0) break;
          eagainRetries = 0;
          total += n;
          if (total > MAX_STDIN_BYTES) {
            throw new Error(`Input exceeds ${MAX_STDIN_BYTES} byte limit`);
          }
          chunks.push(Buffer.from(buf.subarray(0, n)));
        }
        return Buffer.concat(chunks, total).toString('utf8');
      };

      const rawStdin = readOptionalStdinWhenFlagged();

      let basePayload = null;
      if (rawStdin && rawStdin.trim()) {
        if (Buffer.byteLength(rawStdin, 'utf8') > MAX_STDIN_BYTES) {
          throw new Error(`Input exceeds ${MAX_STDIN_BYTES} byte limit`);
        }
        const parsedStdin = JSON.parse(rawStdin);
        if (!parsedStdin || typeof parsedStdin !== 'object' || Array.isArray(parsedStdin)) {
          throw new Error('Model run record must be an object');
        }
        basePayload = parsedStdin;
      } else if (!hasAnyRecordCliFlag) {
        const fallbackRaw = readStdin();
        if (Buffer.byteLength(fallbackRaw, 'utf8') > MAX_STDIN_BYTES) {
          throw new Error(`Input exceeds ${MAX_STDIN_BYTES} byte limit`);
        }
        basePayload = JSON.parse(fallbackRaw);
      }

      const isTimedOutFlag = flags.has('--timed-out') || flags.has('--timeout');
      const hasExplicitOutcomeOrResult =
        flags.has('--success') ||
        flags.has('--failed') ||
        isTimedOutFlag ||
        flags.get('--outcome') !== undefined;
      const detectedHarness = flags.get('--harness') || detectRuntimeHarness(env).host || 'unknown';

      const cliOverlay = {
        ...(flags.get('--run-id') !== undefined ? { runId: flags.get('--run-id') } : {}),
        ...(flags.get('--model') !== undefined
          ? { modelId: flags.get('--model') }
          : (!basePayload ? { modelId: '' } : {})),
        ...(flags.get('--version') !== undefined ? { modelVersion: flags.get('--version') } : {}),
        ...(flags.get('--harness') !== undefined
          ? { harness: flags.get('--harness') }
          : (!basePayload ? { harness: detectedHarness } : {})),
        ...(flags.get('--task-type') !== undefined
          ? { taskType: flags.get('--task-type') }
          : (!basePayload ? { taskType: 'custom' } : {})),
        ...(flags.get('--work-domain') !== undefined ? { workDomain: flags.get('--work-domain') } : {}),
        ...(flags.get('--task-label') !== undefined ? { taskLabel: flags.get('--task-label') } : {}),
        ...(flags.get('--benchmark-id') !== undefined ? { benchmarkId: flags.get('--benchmark-id') } : {}),
        ...(flags.get('--persona') !== undefined ? { personaId: flags.get('--persona') } : {}),
        ...(flags.get('--lane') !== undefined ? { lane: flags.get('--lane') } : {}),
        ...(flags.get('--topology') !== undefined
          ? { topology: flags.get('--topology') }
          : (!basePayload ? { topology: 'single-freehand' } : {})),
        ...(flags.get('--prompt-weight') !== undefined
          ? { promptWeight: flags.get('--prompt-weight') }
          : (!basePayload ? { promptWeight: 'lean' } : {})),
        ...(flags.get('--slices') !== undefined
          ? { sliceCount: Number(flags.get('--slices')) }
          : (!basePayload ? { sliceCount: 1 } : {})),
        ...(hasExplicitOutcomeOrResult
          ? { success: flags.has('--failed') || isTimedOutFlag ? false : true }
          : (!basePayload ? { success: true } : {})),
        ...(flags.get('--outcome') !== undefined ? { outcome: flags.get('--outcome') } : {}),
        ...(explicitSourceFlag !== undefined ? { runSource: explicitSourceFlag } : {}),
        ...(rawWsHashFlag !== undefined ? { workspaceHash: rawWsHashFlag } : {}),
        ...(isTimedOutFlag ? { timedOut: true } : (!basePayload ? { timedOut: false } : {})),
        ...(flags.get('--failure-reason') !== undefined ? { failureReason: flags.get('--failure-reason') } : {}),
        ...(flags.get('--exit-code') !== undefined ? { exitCode: Number(flags.get('--exit-code')) } : {}),
        ...(flags.get('--score') !== undefined ? { score: Number(flags.get('--score')) } : {}),
        ...(flags.get('--checks-passed') !== undefined
          ? { checksPassed: Number(flags.get('--checks-passed')) }
          : (!basePayload ? { checksPassed: 0 } : {})),
        ...(flags.get('--checks-total') !== undefined
          ? { checksTotal: Number(flags.get('--checks-total')) }
          : (!basePayload ? { checksTotal: 0 } : {})),
        ...(flags.get('--vvu') !== undefined
          ? { vvu: Number(flags.get('--vvu')) }
          : (!basePayload ? { vvu: 0 } : {})),
        ...(flags.get('--retries') !== undefined
          ? { retries: Number(flags.get('--retries')) }
          : (!basePayload ? { retries: 0 } : {})),
        ...(flags.get('--rejections') !== undefined
          ? { rejections: Number(flags.get('--rejections')) }
          : (!basePayload ? { rejections: 0 } : {})),
        ...(flags.get('--wall-clock-ms') !== undefined
          ? { wallClockMs: Number(flags.get('--wall-clock-ms')) }
          : (!basePayload ? { wallClockMs: 0 } : {})),
        ...(flags.get('--input-tokens') !== undefined
          ? { inputTokens: Number(flags.get('--input-tokens')) }
          : (!basePayload ? { inputTokens: 0 } : {})),
        ...(flags.get('--output-tokens') !== undefined
          ? { outputTokens: Number(flags.get('--output-tokens')) }
          : (!basePayload ? { outputTokens: 0 } : {})),
        ...(flags.get('--cached-tokens') !== undefined
          ? { cachedTokens: Number(flags.get('--cached-tokens')) }
          : (!basePayload ? { cachedTokens: 0 } : {})),
        ...(flags.get('--cost-usd') !== undefined
          ? { costUsd: Number(flags.get('--cost-usd')) }
          : (!basePayload ? { costUsd: null } : {})),
        ...(rawSparkModeFlag !== undefined ? { microSparkMode: rawSparkModeFlag } : {}),
        ...(rawSparkActiveFlag !== undefined ? { microSparkActive: rawSparkActiveFlag } : {}),
        ...(rawSparkStageFlag !== undefined ? { microSparkTriggerStage: rawSparkStageFlag } : {}),
        ...(parsedSparkHypotheses !== undefined ? { sparkHypothesesCount: parsedSparkHypotheses } : {}),
        ...(flags.get('--notes') !== undefined
          ? { notes: flags.get('--notes') }
          : (!basePayload ? { notes: '' } : {})),
      };

      const payload = basePayload ? { ...basePayload, ...cliOverlay } : cliOverlay;
      const res = recordModelRun(payload, { env, strictRunSource: explicitSourceFlag !== undefined });
      if (asJson) {
        const jsonStdout = `${JSON.stringify(res)}\n`;
        if (Buffer.byteLength(jsonStdout, 'utf8') > MAX_MODEL_OUTPUT_BYTES) {
          throw new Error(`models record JSON exceeds ${MAX_MODEL_OUTPUT_BYTES} byte stdout limit`);
        }
        return {
          ok: true,
          exitCode: 0,
          stdout: jsonStdout,
          data: res,
        };
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `Recorded model run (${res.backend}): ${res.run.modelId}@${res.run.modelVersion} [${res.run.taskType}/${res.run.topology}/${res.run.promptWeight}] source=${res.run.runSource} outcome=${res.run.outcome} score=${res.run.score}% latency=${res.run.wallClockMs}ms\n`,
        data: res,
      };
    }

    if (sub === 'profile') {
      const action = subArgs[0] && !subArgs[0].startsWith('-') ? subArgs[0].toLowerCase() : 'show';
      const pArgs = subArgs[0] && !subArgs[0].startsWith('-') ? subArgs.slice(1) : subArgs;
      if (!['show', 'set', 'reset', 'list'].includes(action)) {
        throw new Error(`Unknown models profile action: ${action} (expected: show, set, reset, list)`);
      }
      const flags = parseCommandFlags(pArgs, {
        commandName: `models profile ${action}`,
        booleans: ['--json'],
        values: [
          '--model', '--harness', '--slices', '--prompt-weight', '--prompt-style',
          '--prefer-single-below', '--board-ceremony', '--mcp-tools',
          '--verifier-ratio', '--preferred-verifier', '--max-slices',
          '--effort', '--guidance',
        ],
        allowFreeTextValues: ['--guidance'],
      });
      const asJson = flags.has('--json');

      if (action === 'list') {
        const store = loadUserModelProfiles({ env });
        const keys = Object.keys(store.profiles || {});
        return {
          ok: true,
          stdout: asJson
            ? `${JSON.stringify(store, null, 2)}\n`
            : keys.length === 0
              ? 'No custom model profiles set in $CREW_CONFIG_DIR/model-profiles.json (using built-in frontier/standard/local profiles).\n'
              : `Custom Model Profiles (${keys.length}):\n${keys.map((k) => `  - ${k}: ${JSON.stringify(store.profiles[k])}`).join('\n')}\n`,
          data: store,
        };
      }

      if (action === 'reset') {
        const modelKey = flags.get('--model');
        if (!modelKey) throw new Error('models profile reset requires --model <id>');
        const res = resetUserModelProfile(modelKey, { env });
        return {
          ok: true,
          stdout: asJson ? `${JSON.stringify(res)}\n` : `Reset model profile '${res.key}' (removed=${res.removed})\n`,
          data: res,
        };
      }

      if (action === 'set') {
        const modelKey = flags.get('--model');
        if (!modelKey) throw new Error('models profile set requires --model <id>');
        const patch = {};
        if (flags.get('--prompt-weight') !== undefined) patch.promptWeight = flags.get('--prompt-weight');
        if (flags.get('--prompt-style') !== undefined) patch.promptStyle = flags.get('--prompt-style');
        if (flags.get('--prefer-single-below') !== undefined) patch.preferSingleBelowSlices = Number(flags.get('--prefer-single-below'));
        if (flags.get('--board-ceremony') !== undefined) patch.boardCeremony = flags.get('--board-ceremony');
        if (flags.get('--mcp-tools') !== undefined) patch.mcpTools = flags.get('--mcp-tools');
        if (flags.get('--verifier-ratio') !== undefined) patch.verifierRatio = Number(flags.get('--verifier-ratio'));
        if (flags.get('--preferred-verifier') !== undefined) patch.preferredVerifierProvider = flags.get('--preferred-verifier');
        if (flags.get('--max-slices') !== undefined) patch.maxSlicesPerWave = Number(flags.get('--max-slices'));
        if (flags.get('--effort') !== undefined) patch.effort = flags.get('--effort');
        if (flags.get('--guidance') !== undefined) patch.customGuidance = flags.get('--guidance');
        if (Object.keys(patch).length === 0) {
          throw new Error('models profile set requires at least one tuning flag (--prompt-weight, --prompt-style, --prefer-single-below, --board-ceremony, --mcp-tools, --verifier-ratio, --preferred-verifier, --max-slices, --effort, --guidance)');
        }
        const res = saveUserModelProfile(modelKey, patch, { env });
        return {
          ok: true,
          stdout: asJson ? `${JSON.stringify(res)}\n` : `Saved model profile '${res.key}' -> ${res.path}\n`,
          data: res,
        };
      }

      const resolved = resolveEffectiveModelProfile({
        env,
        model: flags.get('--model') || '',
        harness: flags.get('--harness') || '',
        promptWeight: flags.get('--prompt-weight') || undefined,
        promptStyle: flags.get('--prompt-style') || undefined,
        sliceCount: flags.get('--slices') ? Number(flags.get('--slices')) : undefined,
      });
      const lines = [
        `Model Profile: ${resolved.identity.modelId} (family=${resolved.identity.modelFamily}, version=${resolved.identity.modelVersion}, tier=${resolved.identity.tier}, source=${resolved.source})`,
        `  promptWeight=${resolved.profile.promptWeight}, promptStyle=${resolved.profile.promptStyle}, preferSingleBelowSlices=${resolved.profile.preferSingleBelowSlices}, boardCeremony=${resolved.profile.boardCeremony}, mcpTools=${resolved.profile.mcpTools}`,
        `  verifierRatio=1:${resolved.profile.verifierRatio}, preferredVerifier=${resolved.profile.preferredVerifierProvider}, maxSlicesPerWave=${resolved.profile.maxSlicesPerWave}`,
        ...(resolved.recommendedTopology ? [`  recommendedTopology=${resolved.recommendedTopology}`] : []),
      ];
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(resolved, null, 2)}\n` : `${lines.join('\n')}\n`,
        data: resolved,
      };
    }

    if (sub === 'recommend') {
      if (subArgs.includes('-h') || subArgs.includes('--help')) {
        return { ok: true, exitCode: 0, stdout: `${modelsHelpText}\n` };
      }
      const flags = parseCommandFlags(subArgs, {
        commandName: 'models recommend',
        booleans: ['--json', '--toon', '--apply', '--group-by-version'],
        values: ['--format', '--model', '--task-type', '--work-domain', '--persona'],
      });
      const outputMode = resolveCliOutputMode(flags);
      const asJson = outputMode === 'json';
      const apply = flags.has('--apply');
      const summary = summarizeModelPerformance({
        env,
        model: flags.get('--model'),
        taskType: flags.get('--task-type'),
        workDomain: flags.get('--work-domain'),
        persona: flags.get('--persona'),
        groupByVersion: flags.has('--group-by-version'),
        unbounded: true,
      });
      const applied = [];
      if (apply) {
        for (const rec of summary.recommendations) {
          if (rec && rec.modelId && rec.suggestedPatch && rec.winner !== 'tuning-needed') {
            saveUserModelProfile(rec.modelId, rec.suggestedPatch, { env });
            applied.push({ modelId: rec.modelId, patch: rec.suggestedPatch });
          }
        }
      }
      const out = {
        ok: true,
        totalRuns: summary.totalRuns,
        recommendationsTotal: summary.recommendations.length,
        recommendations: [...summary.recommendations],
        applied,
        truncated: false,
        omittedCount: 0,
      };
      if (outputMode === 'toon') {
        return {
          ok: true,
          stdout: emitBoundedToon(toToonModelsRecommend(out), MAX_MODEL_OUTPUT_BYTES - 1),
          data: out,
        };
      }
      const limit = asJson ? MAX_MODEL_OUTPUT_BYTES - 1 : MAX_MODEL_OUTPUT_BYTES;
      while (Buffer.byteLength(JSON.stringify(out), 'utf8') > limit && out.recommendations.length > 0) {
        out.recommendations.pop();
        out.truncated = true;
        out.omittedCount += 1;
      }
      const lines = [
        `Model Harness Tuning Recommendations (${out.recommendations.length} derived from ${summary.totalRuns} run(s)):`,
        ...(out.recommendations.length === 0
          ? ['  (no head-to-head A/B comparisons recorded yet; run `crew-bench` or `crew-flashmob models record`)']
          : out.recommendations.map((r) => `  - ${r.modelId} [${r.taskType}]: ${r.winner} wins — ${r.evidence}`)),
        ...(applied.length > 0 ? [`  Applied ${applied.length} profile update(s) to $CREW_CONFIG_DIR/model-profiles.json`] : []),
      ];
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(out)}\n` : `${lines.join('\n')}\n`,
        data: out,
      };
    }

    // default: stats
    const flags = parseCommandFlags(subArgs, {
      commandName: 'models stats',
      booleans: ['--json', '--group-by-version'],
      values: ['--model', '--task-type', '--work-domain', '--topology', '--persona', '--outcome', '--source', '--workspace-hash', '--limit', '--offset'],
      numericValues: ['--limit', '--offset'],
    });
    const asJson = flags.has('--json');
    const limitVal = flags.get('--limit') !== undefined ? Number(flags.get('--limit')) : undefined;
    const offsetVal = flags.get('--offset') !== undefined ? Number(flags.get('--offset')) : undefined;
    const summary = summarizeModelPerformance({
      env,
      model: flags.get('--model'),
      taskType: flags.get('--task-type'),
      workDomain: flags.get('--work-domain'),
      topology: flags.get('--topology'),
      persona: flags.get('--persona'),
      outcome: flags.get('--outcome'),
      runSource: flags.get('--source'),
      workspaceHash: flags.get('--workspace-hash'),
      groupByVersion: flags.has('--group-by-version'),
      limit: limitVal,
      offset: offsetVal,
      maxBytes: asJson ? MAX_MODEL_OUTPUT_BYTES - 1 : MAX_MODEL_OUTPUT_BYTES,
    });
    const fmtCost = (v, pricedRuns) => (v === null || v === undefined ? 'unpriced' : `$${v}${pricedRuns !== undefined ? ` (n=${pricedRuns})` : ''}`);
    const inProgSuffix = summary.inProgressCount > 0 ? `, inProgress=${summary.inProgressCount}` : '';
    const lines = [
      `Model Performance Telemetry (${summary.totalRuns} run(s)${inProgSuffix}, ${summary.modelsTracked} model(s), backend=${summary.backend}):`,
      ...(summary.byModel.length === 0
        ? ['  (no model runs recorded yet)']
        : summary.byModel.map(
            (m) => `  - ${m.modelId}@${m.modelVersion} (${m.tier}${m.modelFallback ? ', fallback' : ''}): runs=${m.runs}, pass=${m.successRate}%, timeout=${m.timeoutRate}%, score=${m.avgScore}%, retries=${m.avgRetries}, avgLatency=${m.avgWallClockMs}ms, avgCost=${fmtCost(m.avgCostUsd, m.pricedRuns)}`
          )),
      ...(Array.isArray(summary.byWorkDomain) && summary.byWorkDomain.length > 0
        ? [
            '  By Work Domain:',
            ...summary.byWorkDomain.map(
              (d) => `    · ${d.workDomain}: runs=${d.runs}, pass=${d.successRate}%, best=${d.bestModel ? `${d.bestModel} (pass=${d.bestSuccessRate}%, score=${d.bestAvgScore}%)` : 'none'}`
            ),
          ]
        : []),
      ...(Array.isArray(summary.byTaskType) && summary.byTaskType.length > 0
        ? [
            '  By Task Type:',
            ...summary.byTaskType.map(
              (t) => `    · ${t.taskType}: runs=${t.runs}, pass=${t.successRate}%, best=${t.bestModel ? `${t.bestModel} (${t.bestTopology}, pass=${t.bestSuccessRate}%)` : 'none'}`
            ),
          ]
        : []),
      ...(summary.matrix.length > 0
        ? [
            '  By Task & Topology:',
            ...summary.matrix.map(
              (x) => `    · ${x.modelId} | ${x.taskType} | ${x.topology}/${x.promptWeight}: runs=${x.runs}, score=${x.avgScore}%, pass=${x.successRate}%, timeout=${x.timeoutRate}%, retries=${x.avgRetries}, latency=${x.avgWallClockMs}ms, cost=${fmtCost(x.avgCostUsd)}`
            ),
          ]
        : []),
      ...(summary.truncated && summary.omittedCount > 0
        ? [`  ... (+${summary.omittedCount} omitted; use \`crew-flashmob models export --out <path>\` for full dataset)`]
        : []),
    ];
    return {
      ok: true,
      stdout: asJson ? `${JSON.stringify(summary)}\n` : `${lines.join('\n')}\n`,
      data: summary,
    };
  }

  if (cmd === 'graph') {
    const sub = args[0] && !args[0].startsWith('-') ? args[0].toLowerCase() : 'status';
    const subArgs = args[0] && !args[0].startsWith('-') ? args.slice(1) : args;
    if (!['status', 'build', 'refresh', 'claim', 'upgrade', 'match', 'paths', 'batch'].includes(sub)) {
      throw new Error(`Unknown graph subcommand: ${sub} (expected: status, build, refresh, claim, upgrade, match, paths, batch)`);
    }
    const {
      claimGraphOwnership,
      getGraphOwnershipStatus,
      upgradeCrewGraphBinary,
      runFlashmobGraphBuild,
      runCrewGraphMatch,
      runCrewGraphBatch,
      runCrewGraphPaths,
    } = loadGraphOwner();

    if (sub === 'upgrade') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'graph upgrade',
        booleans: ['--json', '--check-only', '--check', '--dry-run', '--force', '--enclave'],
        values: ['--version'],
      });
      const asJson = flags.has('--json');
      const checkOnly = flags.has('--check-only') || flags.has('--check');
      const dryRun = flags.has('--dry-run');
      const force = flags.has('--force');
      const enclave = flags.has('--enclave');
      const targetVersion = flags.get('--version') || undefined;
      return {
        ok: true,
        stdout: '',
        asyncTask: async () => {
          const res = await upgradeCrewGraphBinary({
            env,
            checkOnly,
            dryRun,
            force,
            enclave,
            targetVersion,
            fetchJsonFn: io.fetchJsonFn,
            downloadFn: io.downloadFn,
            spawnFn: io.spawnFn,
          });
          let human;
          if (res.action === 'up-to-date') {
            human = `crew-graph is up to date (v${res.installedVersion}, latest v${res.latestVersion}).\n`;
          } else if (res.action === 'update-available' || res.action === 'would-upgrade') {
            human = `crew-graph update available: ${res.installedVersion ? `v${res.installedVersion}` : 'not installed'} -> v${res.latestVersion} (${res.method}${res.asset ? `: ${res.asset}` : ''}). Run \`crew-flashmob graph upgrade\` to install.\n`;
          } else if (res.action === 'upgraded') {
            human = `crew-graph upgraded (${res.method}): ${res.previousVersion ? `v${res.previousVersion}` : 'new'} -> v${res.installedVersion}.\n`;
          } else {
            human = `crew-graph upgrade (${res.action}): ${res.error || 'failed'}\n`;
          }
          return {
            ok: Boolean(res.ok),
            exitCode: res.ok ? 0 : 1,
            stdout: asJson ? `${JSON.stringify(res)}\n` : human,
            data: res,
          };
        },
      };
    }

    if (sub === 'match') {
      const valueFlags = new Set(['--in-blast-radius', '--file', '--prefix', '--direction', '--depth', '--lang', '--top', '--jobs', '-j', '--cwd', '--pattern']);
      const positionals = [];
      const flagTokens = [];
      for (let i = 0; i < subArgs.length; i += 1) {
        const tok = subArgs[i];
        if (tok.startsWith('-')) {
          flagTokens.push(tok);
          if (valueFlags.has(tok) && !tok.includes('=') && i + 1 < subArgs.length) {
            i += 1;
            flagTokens.push(subArgs[i]);
          }
        } else {
          positionals.push(tok);
        }
      }
      const flags = parseCommandFlags(flagTokens, {
        commandName: 'graph match',
        booleans: ['--json', '--paths-only', '--null', '-0', '--exclude-tests', '--tests-only', '--refresh'],
        values: ['--in-blast-radius', '--file', '--prefix', '--direction', '--depth', '--lang', '--top', '--jobs', '-j', '--cwd', '--pattern'],
        allowFreeTextValues: ['--pattern'],
        numericValues: ['--depth', '--top', '--jobs', '-j'],
      });
      const pattern = flags.get('--pattern') !== undefined ? flags.get('--pattern') : positionals[0];
      if (!pattern) {
        throw new Error('Missing match pattern: usage `crew-flashmob graph match <pattern> [--in-blast-radius <file>] [--jobs <n>] [--json|--paths-only|-0]`');
      }
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const jobsRaw = flags.get('--jobs') !== undefined ? flags.get('--jobs') : flags.get('-j');
      const res = runCrewGraphMatch({
        cwd: resolvedCwd,
        pattern,
        inBlastRadius: flags.get('--in-blast-radius'),
        file: flags.get('--file'),
        prefix: flags.get('--prefix'),
        direction: flags.get('--direction'),
        depth: flags.get('--depth') !== undefined ? Number.parseInt(flags.get('--depth'), 10) : undefined,
        lang: flags.get('--lang'),
        top: flags.get('--top') !== undefined ? Number.parseInt(flags.get('--top'), 10) : undefined,
        jobs: jobsRaw !== undefined ? Number.parseInt(jobsRaw, 10) : undefined,
        pathsOnly: flags.has('--paths-only'),
        nullDelim: flags.has('--null') || flags.has('-0'),
        excludeTests: flags.has('--exclude-tests'),
        testsOnly: flags.has('--tests-only'),
        refresh: flags.has('--refresh'),
        env,
      });
      if (!res.ok) {
        const asJsonErr = flags.has('--json');
        return {
          ok: false,
          exitCode: res.exitCode || 1,
          stdout: asJsonErr ? `${JSON.stringify({ ok: false, error: res.error, jobs: res.jobs })}\n` : `CrewFlashMob graph match failed: ${res.error}\n`,
          data: res,
        };
      }
      if (res.mode === 'null' || res.mode === 'paths-only') {
        return {
          ok: true,
          exitCode: 0,
          stdout: res.rawStdout,
          data: res,
        };
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `${JSON.stringify(res.data)}\n`,
        data: res.data,
      };
    }

    if (sub === 'paths') {
      const valueFlags = new Set(['--pattern', '--in-blast-radius', '--file', '--prefix', '--direction', '--depth', '--sink', '--lang', '--jobs', '-j', '--cwd', '--targets']);
      const positionals = [];
      const flagTokens = [];
      for (let i = 0; i < subArgs.length; i += 1) {
        const tok = subArgs[i];
        if (tok.startsWith('-')) {
          flagTokens.push(tok);
          if (valueFlags.has(tok) && !tok.includes('=') && i + 1 < subArgs.length) {
            i += 1;
            flagTokens.push(subArgs[i]);
          }
        } else {
          positionals.push(tok);
        }
      }
      const flags = parseCommandFlags(flagTokens, {
        commandName: 'graph paths',
        booleans: ['--null', '-0', '--direct-only', '--exclude-tests', '--tests-only', '--refresh'],
        values: ['--pattern', '--in-blast-radius', '--file', '--prefix', '--direction', '--depth', '--sink', '--lang', '--jobs', '-j', '--cwd', '--targets'],
        allowFreeTextValues: ['--pattern'],
        numericValues: ['--depth', '--jobs', '-j'],
      });
      const graphCmd = positionals[0];
      if (!graphCmd) {
        throw new Error('Missing graph paths command: usage `crew-flashmob graph paths <blast-radius|deps|rdeps|stores|match|...> [targets...] [--null|-0]`');
      }
      const posTargets = positionals.slice(1);
      const targets = flags.get('--targets')
        ? [...posTargets, ...flags.get('--targets').split(',').map((s) => s.trim()).filter(Boolean)]
        : posTargets;
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const jobsRaw = flags.get('--jobs') !== undefined ? flags.get('--jobs') : flags.get('-j');
      const res = runCrewGraphPaths({
        cwd: resolvedCwd,
        command: graphCmd,
        targets,
        pattern: flags.get('--pattern'),
        inBlastRadius: flags.get('--in-blast-radius'),
        file: flags.get('--file'),
        prefix: flags.get('--prefix'),
        direction: flags.get('--direction'),
        depth: flags.get('--depth') !== undefined ? Number.parseInt(flags.get('--depth'), 10) : undefined,
        sink: flags.get('--sink'),
        directOnly: flags.has('--direct-only'),
        lang: flags.get('--lang'),
        jobs: jobsRaw !== undefined ? Number.parseInt(jobsRaw, 10) : undefined,
        nullDelim: flags.has('--null') || flags.has('-0'),
        excludeTests: flags.has('--exclude-tests'),
        testsOnly: flags.has('--tests-only'),
        refresh: flags.has('--refresh'),
        env,
      });
      return {
        ok: res.ok,
        exitCode: res.ok ? 0 : (res.exitCode || 1),
        stdout: res.ok ? res.rawStdout : `CrewFlashMob graph paths failed: ${res.error}\n`,
        data: res,
      };
    }

    if (sub === 'batch') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'graph batch',
        booleans: ['--json'],
        values: ['--jobs', '-j', '--cwd'],
        numericValues: ['--jobs', '-j'],
      });
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const jobsRaw = flags.get('--jobs') !== undefined ? flags.get('--jobs') : flags.get('-j');
      const rawInput = typeof io.stdin === 'string' ? io.stdin : readStdinBounded();
      const res = runCrewGraphBatch({
        cwd: resolvedCwd,
        jsonl: rawInput,
        jobs: jobsRaw !== undefined ? Number.parseInt(jobsRaw, 10) : undefined,
        env,
      });
      return {
        ok: res.ok,
        exitCode: res.ok ? 0 : (res.exitCode || 1),
        stdout: res.ok
          ? res.rawStdout
          : flags.has('--json')
            ? `${JSON.stringify({ ok: false, error: res.error, jobs: res.jobs })}\n`
            : `CrewFlashMob graph batch failed: ${res.error}\n`,
        data: res,
      };
    }

    const flags = parseCommandFlags(subArgs, {
      commandName: `graph ${sub}`,
      booleans: ['--json', '--force', '--concurrent'],
      values: ['--cwd', '--jobs', '-j'],
      numericValues: ['--jobs', '-j'],
    });
    const asJson = flags.has('--json');
    const force = flags.has('--force');
    const concurrent = flags.has('--concurrent');
    const jobsRaw = flags.get('--jobs') !== undefined ? flags.get('--jobs') : flags.get('-j');
    const jobs = jobsRaw !== undefined ? Number.parseInt(jobsRaw, 10) : undefined;
    const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);

    if (sub === 'claim') {
      const res = claimGraphOwnership({ env });
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(res)}\n` : `Graph ownership: ${res.action}\n`,
        data: res,
      };
    }

    if (sub === 'build' || sub === 'refresh') {
      const res = runFlashmobGraphBuild({ cwd: resolvedCwd, force, jobs, concurrent, env });
      return {
        ok: res.ok,
        exitCode: res.ok ? 0 : 1,
        stdout: asJson
          ? `${JSON.stringify(res)}\n`
          : res.ok
            ? `CrewFlashMob graph (${res.owner}${res.jobs ? `, jobs=${res.jobs}` : ''}): ${res.nodeCount ?? '?'} nodes, ${res.edgeCount ?? '?'} edges -> ${res.graphPath}\n`
            : `CrewFlashMob graph failed: ${res.error}\n`,
        data: res,
      };
    }

    const status = getGraphOwnershipStatus({ cwd: resolvedCwd, env });
    const binVerStr = status.binary.version
      ? `v${status.binary.version}${status.binary.outdated ? ` (OUTDATED; min v${status.binary.minRecommendedVersion}${status.binary.cachedLatestVersion ? `, latest v${status.binary.cachedLatestVersion}` : ''} — run \`crew-flashmob graph upgrade\`)` : ''}`
      : 'available';
    const staleGenStr = status.repoGraph.staleGeneratorVersion
      ? `, STALE-GENERATOR (built by v${status.repoGraph.generatorVersion} < v${status.binary.version}; run \`crew-flashmob graph refresh\`)`
      : '';
    const lines = [
      `CrewFlashMob Graph Ownership: ${status.ownedByFlashmob ? 'owned by crew-flashmob' : (status.globalOwner.owner || 'unclaimed (solo-persona mode)')}`,
      `  Owner Marker : ${status.globalOwner.ownerFile} (${status.globalOwner.exists ? `owner=${status.globalOwner.owner}` : 'not set'})`,
      `  Binary       : ${status.binary.name} (${status.binary.available ? binVerStr : 'missing; install via `node scripts/install-tools.js --tools crew-graph`'})`,
      `  Repo Graph   : ${status.repoGraph.path} (${status.repoGraph.present ? `source=${status.repoGraph.source}, owner=${status.repoGraph.owner || 'unknown'}, nodes=${status.repoGraph.nodeCount ?? '?'}, edges=${status.repoGraph.edgeCount ?? '?'}${staleGenStr}` : 'absent'})`,
    ];
    return {
      ok: true,
      stdout: asJson ? `${JSON.stringify(status)}\n` : `${lines.join('\n')}\n`,
      data: status,
    };
  }

  if (cmd === 'limits' || cmd === 'resource-limits') {
    const sub = args[0] && !args[0].startsWith('-') ? args[0].toLowerCase() : 'show';
    const subArgs = args[0] && !args[0].startsWith('-') ? args.slice(1) : args;
    if (!['show', 'tune', 'apply', 'env', 'reset'].includes(sub)) {
      throw new Error(`Unknown limits subcommand: ${sub} (expected: show, tune, apply, env, reset)`);
    }

    const {
      MAX_RESOURCE_LIMITS_CLI_BYTES,
      resolveEffectiveResourceLimits,
      saveResourceLimitsConfig,
      resetResourceLimitsConfig,
      applyResourceLimitsToHarnesses,
      formatShellExports,
      capResourceLimitsJson,
    } = loadResourceLimits();

    const parseOptionalNonNegInt = (flags, flagName) => {
      const raw = flags.get(flagName);
      if (raw === undefined) return undefined;
      if (!/^\d+$/.test(String(raw).trim())) {
        throw new Error(`Invalid ${flagName} "${raw}": expected non-negative integer`);
      }
      return Number.parseInt(String(raw).trim(), 10);
    };

    if (sub === 'reset') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'limits reset',
        booleans: ['--json'],
      });
      const asJson = flags.has('--json');
      const res = resetResourceLimitsConfig(env);
      const payload = capResourceLimitsJson({ ok: true, ...res }, MAX_RESOURCE_LIMITS_CLI_BYTES);
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(payload)}\n`
          : res.removed
            ? `Reset ${res.configPath} (reverted to automatic hardware defaults)\n`
            : `No saved resource-limits config found at ${res.configPath}\n`,
        data: payload,
      };
    }

    if (sub === 'tune') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'limits tune',
        booleans: ['--json', '--auto', '--enable', '--disable'],
        values: ['--profile', '--max-agents', '--cargo-jobs', '--reserve-cores', '--cpus', '--mem-gb'],
        numericValues: ['--max-agents', '--cargo-jobs', '--reserve-cores', '--cpus', '--mem-gb'],
      });
      const asJson = flags.has('--json');
      if (flags.has('--enable') && flags.has('--disable')) {
        throw new Error('Cannot pass both --enable and --disable');
      }
      const patch = {};
      if (flags.get('--profile') !== undefined) patch.profile = flags.get('--profile');
      if (flags.has('--auto')) patch.mode = 'auto';
      if (flags.has('--enable')) patch.enabled = true;
      if (flags.has('--disable')) patch.enabled = false;
      const maxAgents = parseOptionalPositiveIntFlag(flags, '--max-agents');
      const cargoBuildJobs = parseOptionalPositiveIntFlag(flags, '--cargo-jobs');
      const reserveCores = parseOptionalNonNegInt(flags, '--reserve-cores');
      if (maxAgents !== undefined) patch.maxAgents = maxAgents;
      if (cargoBuildJobs !== undefined) patch.cargoBuildJobs = cargoBuildJobs;
      if (reserveCores !== undefined) patch.reserveCores = reserveCores;
      const hwOverride = {};
      const cpus = parseOptionalPositiveIntFlag(flags, '--cpus');
      const memGb = parseOptionalPositiveIntFlag(flags, '--mem-gb');
      if (cpus !== undefined) hwOverride.cpuCores = cpus;
      if (memGb !== undefined) hwOverride.totalMemBytes = memGb * 1024 * 1024 * 1024;

      const saved = saveResourceLimitsConfig(patch, env, Object.keys(hwOverride).length > 0 ? hwOverride : null);
      const effective = resolveEffectiveResourceLimits({
        env,
        hardware: Object.keys(hwOverride).length > 0 ? hwOverride : undefined,
      });
      const payload = capResourceLimitsJson(
        {
          ok: true,
          configPath: saved.configPath,
          ...effective,
        },
        MAX_RESOURCE_LIMITS_CLI_BYTES
      );
      return {
        ok: true,
        stdout: asJson
          ? `${JSON.stringify(payload)}\n`
          : `Saved hardware resource limits to ${saved.configPath}\n${formatResourceLimitsHuman(effective)}\n`,
        data: payload,
      };
    }

    if (sub === 'apply') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'limits apply',
        booleans: ['--json', '--dry-run', '--force', '--cargo', '--create-missing'],
        values: ['--harness', '--profile', '--max-agents', '--cargo-jobs', '--reserve-cores', '--cpus', '--mem-gb'],
        numericValues: ['--max-agents', '--cargo-jobs', '--reserve-cores', '--cpus', '--mem-gb'],
      });
      const asJson = flags.has('--json');
      const rawHarness = flags.get('--harness');
      const harnesses = rawHarness
        ? rawHarness.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
        : ['claude', 'codex'];
      const hwOverride = {};
      const cpus = parseOptionalPositiveIntFlag(flags, '--cpus');
      const memGb = parseOptionalPositiveIntFlag(flags, '--mem-gb');
      if (cpus !== undefined) hwOverride.cpuCores = cpus;
      if (memGb !== undefined) hwOverride.totalMemBytes = memGb * 1024 * 1024 * 1024;

      const applied = applyResourceLimitsToHarnesses({
        env,
        dryRun: flags.has('--dry-run'),
        force: flags.has('--force'),
        includeCargo: flags.has('--cargo'),
        createMissing: flags.has('--create-missing'),
        harnesses,
        profile: flags.get('--profile'),
        maxAgents: parseOptionalPositiveIntFlag(flags, '--max-agents'),
        cargoBuildJobs: parseOptionalPositiveIntFlag(flags, '--cargo-jobs'),
        reserveCores: parseOptionalNonNegInt(flags, '--reserve-cores'),
        hardware: Object.keys(hwOverride).length > 0 ? hwOverride : undefined,
      });
      const payload = capResourceLimitsJson(applied, MAX_RESOURCE_LIMITS_CLI_BYTES);
      const lines = [
        `CrewFlashMob Resource Limits Apply (${applied.dryRun ? 'DRY RUN · ' : ''}profile=${applied.profile}, agents=${applied.agents.maxConcurrentAgents}, cargo=${applied.toolchains.rust.cargoBuildJobs})`,
        ...applied.actions.map((a) => `  - ${a.target.padEnd(12)} ${a.path}: ${a.status}`),
      ];
      return {
        ok: true,
        stdout: asJson ? `${JSON.stringify(payload)}\n` : `${lines.join('\n')}\n`,
        data: payload,
      };
    }

    if (sub === 'env') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'limits env',
        booleans: ['--json', '--node-options'],
        values: ['--shell', '--harness', '--profile', '--max-agents', '--cargo-jobs', '--reserve-cores', '--cpus', '--mem-gb'],
        numericValues: ['--max-agents', '--cargo-jobs', '--reserve-cores', '--cpus', '--mem-gb'],
      });
      const asJson = flags.has('--json');
      const shell = flags.get('--shell') || 'posix';
      const harness = flags.get('--harness') || null;
      const includeNodeOptions = flags.has('--node-options');
      const hwOverride = {};
      const cpus = parseOptionalPositiveIntFlag(flags, '--cpus');
      const memGb = parseOptionalPositiveIntFlag(flags, '--mem-gb');
      if (cpus !== undefined) hwOverride.cpuCores = cpus;
      if (memGb !== undefined) hwOverride.totalMemBytes = memGb * 1024 * 1024 * 1024;

      const effective = resolveEffectiveResourceLimits({
        env,
        harness,
        profile: flags.get('--profile'),
        maxAgents: parseOptionalPositiveIntFlag(flags, '--max-agents'),
        cargoBuildJobs: parseOptionalPositiveIntFlag(flags, '--cargo-jobs'),
        reserveCores: parseOptionalNonNegInt(flags, '--reserve-cores'),
        includeNodeOptions,
        hardware: Object.keys(hwOverride).length > 0 ? hwOverride : undefined,
      });
      if (asJson) {
        const payload = capResourceLimitsJson(
          { ok: true, schema: effective.schema, profile: effective.profile, harness, env: effective.env },
          MAX_RESOURCE_LIMITS_CLI_BYTES
        );
        return { ok: true, stdout: `${JSON.stringify(payload)}\n`, data: payload };
      }
      return {
        ok: true,
        stdout: formatShellExports(effective, { shell, harness, includeNodeOptions }),
        data: effective,
      };
    }

    // default: `show`
    const flags = parseCommandFlags(subArgs, {
      commandName: 'limits show',
      booleans: ['--json'],
      values: ['--profile', '--harness', '--max-agents', '--cargo-jobs', '--reserve-cores', '--cpus', '--mem-gb'],
      numericValues: ['--max-agents', '--cargo-jobs', '--reserve-cores', '--cpus', '--mem-gb'],
    });
    const asJson = flags.has('--json');
    const hwOverride = {};
    const cpus = parseOptionalPositiveIntFlag(flags, '--cpus');
    const memGb = parseOptionalPositiveIntFlag(flags, '--mem-gb');
    if (cpus !== undefined) hwOverride.cpuCores = cpus;
    if (memGb !== undefined) hwOverride.totalMemBytes = memGb * 1024 * 1024 * 1024;

    const effective = resolveEffectiveResourceLimits({
      env,
      harness: flags.get('--harness') || null,
      profile: flags.get('--profile'),
      maxAgents: parseOptionalPositiveIntFlag(flags, '--max-agents'),
      cargoBuildJobs: parseOptionalPositiveIntFlag(flags, '--cargo-jobs'),
      reserveCores: parseOptionalNonNegInt(flags, '--reserve-cores'),
      hardware: Object.keys(hwOverride).length > 0 ? hwOverride : undefined,
    });
    const payload = capResourceLimitsJson({ ok: true, ...effective }, MAX_RESOURCE_LIMITS_CLI_BYTES);
    return {
      ok: true,
      stdout: asJson ? `${JSON.stringify(payload)}\n` : `${formatResourceLimitsHuman(effective)}\n`,
      data: payload,
    };
  }

  if (cmd === 'doctor') {
    const flags = parseCommandFlags(args, {
      commandName: 'doctor',
      booleans: ['--json', '--enclave'],
      values: ['--cwd'],
    });
    const asJson = flags.has('--json');
    const enclave = flags.has('--enclave');
    const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd);
    const { MAX_DOCTOR_OUTPUT_BYTES, runDoctor } = loadCrewInfra();
    const report = runDoctor({
      cwd: resolvedCwd,
      env,
      enclave,
      maxBytes: asJson ? MAX_DOCTOR_OUTPUT_BYTES - 1 : MAX_DOCTOR_OUTPUT_BYTES,
    });
    return {
      ok: report.ok,
      exitCode: report.ok ? 0 : 1,
      stdout: asJson ? `${JSON.stringify(report)}\n` : `${formatDoctorHuman(report)}\n`,
      data: report,
    };
  }

  if (cmd === 'status') {
    const flags = parseCommandFlags(args, {
      commandName: 'status',
      booleans: ['--json'],
      values: ['--cwd'],
    });
    const asJson = flags.has('--json');
    const cwd = flags.get('--cwd') || process.cwd();
    const detectedHarness = detectRuntimeHarness(env);
    const personas = detectInstalledPersonas(env);
    const boards = discoverActiveBoards(cwd);
    const payload = { detectedHarness, personas, boards };
    if (asJson) {
      return { ok: true, stdout: `${JSON.stringify(payload, null, 2)}\n`, data: payload };
    }
    const lines = [
      `Runtime Harness: ${detectedHarness.host || 'undetected'} (source=${detectedHarness.source})`,
      `Installed Crew Personas (${personas.length}):`,
      ...personas.map((p) => `  - ${p.displayName} (${p.id}): ${p.harnesses.join(', ')}`),
      `Active Flashmob Boards (${boards.length}):`,
      ...(boards.length === 0
        ? ['  (none in .crew/flashmob/)']
        : boards.map((b) =>
            b.error
              ? `  - ${b.flashmob} (${b.path}): INVALID (${b.error})`
              : `  - ${b.flashmob} (${b.path}): ${b.postCount} posts (last #${b.lastPost})`
          )),
    ];
    return { ok: true, stdout: `${lines.join('\n')}\n`, data: payload };
  }

  if (cmd === 'brainstorm') {
    const sub = args[0];
    const subArgs = args.slice(1);
    const bsHelp = [
      'Usage:',
      '  crew-flashmob brainstorm plan --prompt <text> [--name <slug>] [--host <id>] [--team <id>] [--mode balanced|refine|first-principles] [--depth fast|standard|deep] [--with-critique] [--personas <csv>] [--constraints <csv>] [--assumptions <csv>] [--target <dir>] [--write-artifacts] [--cwd <d>] [--json]',
      '  crew-flashmob brainstorm synthesize [--name <slug>] [--board <p>] [--session <p>] [--out <p>] [--cwd <d>] [--json]',
      '  crew-flashmob brainstorm deepen --name <slug> [--picks IDEA-01,IDEA-02] [--steer <text>] [--host <id>] [--cwd <d>] [--json]',
      '  crew-flashmob brainstorm promote --name <slug> [--picks IDEA-01] [--host <id>] [--owns <csv>] [--cwd <d>] [--json]',
    ].join('\n');
    if (!sub || sub === '-h' || sub === '--help') {
      return { ok: true, exitCode: 0, stdout: `${bsHelp}\n` };
    }

    const {
      MAX_BRAINSTORM_OUTPUT_BYTES,
      planBrainstorm,
      synthesizeBrainstorm,
      deepenBrainstorm,
      promoteBrainstormToPlanRequest,
      renderBrainstormMarkdown,
      capBrainstormOutput,
    } = loadBrainstorm();

    const splitCsv = (raw) =>
      typeof raw === 'string' && raw.trim()
        ? raw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;

    if (sub === 'plan') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'brainstorm plan',
        booleans: ['--json', '--with-critique', '--write-artifacts', '--fast'],
        values: ['--name', '--prompt', '--host', '--team', '--mode', '--depth', '--personas', '--constraints', '--assumptions', '--target', '--cwd'],
        allowFreeTextValues: ['--prompt', '--constraints', '--assumptions'],
      });
      const asJson = flags.has('--json');
      const promptText = flags.get('--prompt') || (typeof io.stdin === 'string' && io.stdin.trim()) || '';
      if (!promptText) {
        throw new Error('Missing required --prompt <text> (or stdin prompt) for `brainstorm plan`');
      }
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const bsTeam = resolveOptionalTeamFlag(flags.get('--team'), { cwd: resolvedCwd, env });
      const bsPersonas = mergePersonasWithTeam(splitCsv(flags.get('--personas')), bsTeam);
      const hostFlag = flags.get('--host') || detectRuntimeHarness(env).host || 'codex';
      const depthFlag = flags.has('--fast') ? 'fast' : flags.get('--depth') || 'standard';
      const plan = planBrainstorm({
        name: flags.get('--name'),
        prompt: promptText,
        host: hostFlag,
        mode: flags.get('--mode') || 'balanced',
        depth: depthFlag,
        withCritique: flags.has('--with-critique'),
        personas: bsPersonas,
        constraints: splitCsv(flags.get('--constraints')) || [],
        assumptions: splitCsv(flags.get('--assumptions')) || [],
        cwd: resolvedCwd,
        target: flags.get('--target'),
        writeArtifacts: flags.has('--write-artifacts'),
        env,
      });
      const outObj = asJson ? capBrainstormOutput(plan, MAX_BRAINSTORM_OUTPUT_BYTES) : plan;
      const humanLines = [
        `CrewFlashMob Brainstorm Plan: ${plan.name} (mode=${plan.lensMode}, depth=${plan.depth}, waves=${plan.waveCount}, critique=${plan.withCritique})`,
        `  Goal: ${plan.firstPrinciplesFrame.irreducibleGoal}`,
        `  Hard Constraints: ${plan.firstPrinciplesFrame.hardConstraints.map((c) => `${c.id}=${c.text}`).join(' | ')}`,
        `  Soft Assumptions: ${plan.firstPrinciplesFrame.softAssumptions.map((a) => `${a.id}=${a.text}`).join(' | ')}`,
        ...plan.waves.map(
          (w) => `  Wave ${w.wave} (${w.phase}): ${w.members.map((m) => `@${m.handle}[${m.displayName}]`).join(', ')}`
        ),
        `  Synthesize: ${plan.nextCommands.synthesize}`,
      ];
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(outObj)}\n` : `${humanLines.join('\n')}\n`,
        data: outObj,
      };
    }

    if (sub === 'synthesize') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'brainstorm synthesize',
        booleans: ['--json'],
        values: ['--name', '--board', '--session', '--out', '--cwd'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const synth = synthesizeBrainstorm({
        name: flags.get('--name'),
        boardPath: flags.get('--board'),
        sessionPath: flags.get('--session'),
        outPath: flags.get('--out'),
        cwd: resolvedCwd,
      });
      const outObj = asJson ? capBrainstormOutput(synth, MAX_BRAINSTORM_OUTPUT_BYTES) : synth;
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(outObj)}\n` : renderBrainstormMarkdown(synth),
        data: outObj,
      };
    }

    if (sub === 'deepen') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'brainstorm deepen',
        booleans: ['--json'],
        values: ['--name', '--picks', '--steer', '--host', '--cwd'],
        allowFreeTextValues: ['--steer'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const deepened = deepenBrainstorm({
        name: flags.get('--name'),
        picks: splitCsv(flags.get('--picks')) || [],
        steer: flags.get('--steer') || '',
        host: flags.get('--host'),
        cwd: resolvedCwd,
        env,
      });
      const outObj = asJson ? capBrainstormOutput(deepened, MAX_BRAINSTORM_OUTPUT_BYTES) : deepened;
      const human = [
        `CrewFlashMob Brainstorm Deepen: ${deepened.name} (picks=${deepened.selectedIdeaIds.join(',')})`,
        `  Members: ${deepened.members.map((m) => `@${m.handle}[${m.displayName}]`).join(', ')}`,
        `  Promote: ${deepened.promoteCommand}`,
      ].join('\n');
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(outObj)}\n` : `${human}\n`,
        data: outObj,
      };
    }

    if (sub === 'promote') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'brainstorm promote',
        booleans: ['--json'],
        values: ['--name', '--picks', '--host', '--owns', '--cwd'],
      });
      const asJson = flags.has('--json');
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const promoted = promoteBrainstormToPlanRequest({
        name: flags.get('--name'),
        picks: splitCsv(flags.get('--picks')) || [],
        host: flags.get('--host'),
        targetOwns: splitCsv(flags.get('--owns')),
        cwd: resolvedCwd,
      });
      const outObj = asJson ? capBrainstormOutput(promoted, MAX_BRAINSTORM_OUTPUT_BYTES) : promoted;
      const human = [
        `CrewFlashMob Brainstorm Promoted -> ${promoted.flashmobRequest.name} (${promoted.promotedIdeaIds.join(', ')})`,
        `  Slices (${promoted.flashmobRequest.slices.length}): ${promoted.flashmobRequest.slices.map((s) => `${s.id}(${s.lane})`).join(', ')}`,
        `  Note: ${promoted.note}`,
      ].join('\n');
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(outObj)}\n` : `${human}\n`,
        data: outObj,
      };
    }

    throw new Error(`Unknown brainstorm subcommand "${sub}".\n${bsHelp}`);
  }

  if (cmd === 'microspark') {
    const sub = args[0];
    const subArgs = args.slice(1);
    const msHelp = [
      'Usage:',
      '  crew-flashmob microspark status [--json]',
      '  crew-flashmob microspark enable [--persona <id|csv>] [--mode auto|on|off] [--lens-mode balanced|refine|first-principles] [--standalone|--no-standalone] [--json]',
      '  crew-flashmob microspark disable [--persona <id|csv>] [--no-standalone] [--json]',
      '  crew-flashmob microspark toggle [--persona <id|csv>] [--json]',
      '  crew-flashmob microspark plan --prompt <text> [--context audit|testing|architecture|repair|pr-review|standalone|general] [--personas <csv>] [--host <id>] [--lens-mode balanced|refine|first-principles] [--spark auto|on|off] [--context-summary <text>] [--cwd <d>] [--json]',
      '  crew-flashmob microspark persona-contract [--persona <id|all>] [--json]',
      '  crew-flashmob microspark reset [--json]',
    ].join('\n');
    if (!sub || sub === '-h' || sub === '--help') {
      return { ok: true, exitCode: 0, stdout: `${msHelp}\n` };
    }

    const {
      MAX_BRAINSTORM_OUTPUT_BYTES,
      summarizeMicroSparkStatus,
      setMicroSparkEnabled,
      resetMicroSparkConfig,
      planMicroSpark,
      buildStandalonePersonaContract,
      capBrainstormOutput,
    } = loadBrainstorm();

    const splitCsv = (raw) =>
      typeof raw === 'string' && raw.trim()
        ? raw.split(',').map((s) => s.trim()).filter(Boolean)
        : undefined;

    if (sub === 'status') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'microspark status',
        booleans: ['--json'],
      });
      const asJson = flags.has('--json');
      const status = summarizeMicroSparkStatus(env);
      const outObj = asJson ? capBrainstormOutput(status, MAX_BRAINSTORM_OUTPUT_BYTES) : status;
      const human = [
        `CrewFlashMob Micro-Spark Status: enabled=${status.enabled} | mode=${status.defaultMode} | standalone=${status.standaloneEnabled} | lensMode=${status.defaultLensMode}`,
        `  Enabled Personas: ${status.enabledPersonaCount}/16${status.disabledPersonas.length > 0 ? ` (disabled: ${status.disabledPersonas.join(', ')})` : ''}`,
      ].join('\n');
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(outObj)}\n` : `${human}\n`,
        data: outObj,
      };
    }

    if (sub === 'enable' || sub === 'disable' || sub === 'toggle') {
      const flags = parseCommandFlags(subArgs, {
        commandName: `microspark ${sub}`,
        booleans: ['--json', '--standalone', '--no-standalone'],
        values: ['--persona', '--personas', '--mode', '--lens-mode'],
      });
      const asJson = flags.has('--json');
      const personaCsv = flags.get('--persona') || flags.get('--personas');
      const standaloneOpt = flags.has('--standalone')
        ? true
        : flags.has('--no-standalone')
          ? false
          : undefined;
      const saved = setMicroSparkEnabled({
        enabled: sub === 'enable',
        toggle: sub === 'toggle',
        personas: splitCsv(personaCsv),
        standalone: standaloneOpt,
        defaultMode: flags.get('--mode'),
        defaultLensMode: flags.get('--lens-mode'),
        env,
      });
      const status = summarizeMicroSparkStatus(env);
      const payload = { ok: true, action: sub, config: saved, status };
      const outObj = asJson ? capBrainstormOutput(payload, MAX_BRAINSTORM_OUTPUT_BYTES) : payload;
      const human = `Micro-Spark ${sub}: enabled=${status.enabled}, mode=${status.defaultMode}, standalone=${status.standaloneEnabled}, enabledPersonas=${status.enabledPersonaCount}/16${status.disabledPersonas.length > 0 ? ` (disabled: ${status.disabledPersonas.join(', ')})` : ''}`;
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(outObj)}\n` : `${human}\n`,
        data: outObj,
      };
    }

    if (sub === 'reset') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'microspark reset',
        booleans: ['--json'],
      });
      const asJson = flags.has('--json');
      const saved = resetMicroSparkConfig(env);
      const payload = { ok: true, action: 'reset', config: saved };
      const outObj = asJson ? capBrainstormOutput(payload, MAX_BRAINSTORM_OUTPUT_BYTES) : payload;
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(outObj)}\n` : `Micro-Spark config reset to defaults (enabled=${saved.enabled}, mode=${saved.defaultMode}, standalone=${saved.standaloneEnabled}).\n`,
        data: outObj,
      };
    }

    if (sub === 'persona-contract') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'microspark persona-contract',
        booleans: ['--json'],
        values: ['--persona'],
      });
      const asJson = flags.has('--json');
      const contract = buildStandalonePersonaContract(flags.get('--persona') || 'all', { env });
      const outObj = asJson ? capBrainstormOutput(contract, MAX_BRAINSTORM_OUTPUT_BYTES) : contract;
      const human = [
        `Crew Micro-Spark Persona Contract (${contract.count} persona(s), globalEnabled=${contract.globalEnabled}, standaloneEnabled=${contract.standaloneEnabled})`,
        ...contract.personas.map(
          (p) => `  - ${p.handle} (${p.id}): crew=${p.enabledInCrew}, standalone=${p.enabledStandalone}, wave1=${p.allowedInWave1Divergence} — ${p.lens}`
        ),
      ].join('\n');
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(outObj)}\n` : `${human}\n`,
        data: outObj,
      };
    }

    if (sub === 'plan') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'microspark plan',
        booleans: ['--json'],
        values: ['--prompt', '--context', '--context-summary', '--personas', '--host', '--lens-mode', '--spark', '--cwd'],
        allowFreeTextValues: ['--prompt', '--context-summary'],
      });
      const asJson = flags.has('--json');
      const promptText = flags.get('--prompt') || (typeof io.stdin === 'string' && io.stdin.trim()) || '';
      if (!promptText) {
        throw new Error('Missing required --prompt <text> (or stdin prompt) for `microspark plan`');
      }
      const { resolvedCwd } = resolveCommandCwd(flags.get('--cwd'), io.cwd, env);
      const hostFlag = flags.get('--host') || detectRuntimeHarness(env).host || 'codex';
      const msSparkMode = parseOptionalSparkFlag(flags.get('--spark'));
      const sparkPlan = planMicroSpark({
        prompt: promptText,
        contextKind: flags.get('--context') || 'general',
        contextSummary: flags.get('--context-summary') || '',
        personas: splitCsv(flags.get('--personas')),
        host: hostFlag,
        lensMode: flags.get('--lens-mode'),
        sparkFlag: msSparkMode,
        cwd: resolvedCwd,
        env: msSparkMode ? { ...env, CREW_MICROSPARK: msSparkMode === 'off' ? '' : msSparkMode } : env,
      });
      const outObj = asJson ? capBrainstormOutput(sparkPlan, MAX_BRAINSTORM_OUTPUT_BYTES) : sparkPlan;
      const human = [
        `CrewFlashMob Micro-Spark Plan (context=${sparkPlan.contextKind}, enabled=${sparkPlan.enabled}, lenses=${sparkPlan.members.length}, estTokens=${sparkPlan.estimatedTokens})`,
        `  Goal: ${sparkPlan.firstPrinciplesFrame.irreducibleGoal}`,
        ...sparkPlan.members.map((m) => `  - @${m.handle} (${m.displayName}): ${m.lens}`),
      ].join('\n');
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? `${JSON.stringify(outObj)}\n` : `${human}\n`,
        data: outObj,
      };
    }

    throw new Error(`Unknown microspark subcommand "${sub}".\n${msHelp}`);
  }

  if (cmd === 'topic-check') {
    const tcHelp = [
      'Usage:',
      '  crew-flashmob topic-check --prompt <text> [--cwd <dir>] [--slug <slug>] [--json]',
      '  crew-flashmob topic-check --prompt-file <path> [--cwd <dir>] [--slug <slug>] [--json]',
      '  crew-flashmob topic-check --parse <file|-> [--scaffold --slug <slug>] [--force] [--cwd <dir>] [--json]',
    ].join('\n');
    if (args.length === 1 && (args[0] === '-h' || args[0] === '--help' || args[0] === 'help')) {
      return { ok: true, exitCode: 0, stdout: `${tcHelp}\n` };
    }

    const flags = parseCommandFlags(args, {
      commandName: 'topic-check',
      booleans: ['--json', '--scaffold', '--force', '-h', '--help'],
      values: ['--prompt', '--prompt-file', '--parse', '--slug', '--cwd'],
      allowFreeTextValues: ['--prompt', '--parse'],
    });
    if (flags.has('-h') || flags.has('--help')) {
      return { ok: true, exitCode: 0, stdout: `${tcHelp}\n` };
    }

    const asJson = flags.has('--json');
    const explicitCwdFlag = flags.get('--cwd');
    if (typeof explicitCwdFlag === 'string' && explicitCwdFlag.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${explicitCwdFlag}`);
    }
    const { resolvedCwd } = resolveCommandCwd(explicitCwdFlag, io.cwd, env);
    const slugFlag = flags.get('--slug');

    const {
      MAX_FORGE_OUTPUT_BYTES,
      MAX_FORGED_AGENT_FILE_BYTES,
      buildTopicCheckPrompt,
      parseTopicCheckResult,
      scaffoldForgedAgentsFromTopicCheck,
      capForgeOutput,
    } = loadDomainForge();

    const parseTarget = flags.get('--parse');
    const shouldScaffold = flags.has('--scaffold');
    if (shouldScaffold && parseTarget === undefined) {
      throw new Error('Flag --scaffold for topic-check requires --parse <file|->');
    }

    if (parseTarget !== undefined) {
      let rawResponse = '';
      if (parseTarget === '-') {
        rawResponse = typeof io.stdin === 'string' ? io.stdin : readStdin();
      } else {
        if (!parseTarget.trim()) {
          throw new Error('Missing value for --parse');
        }
        if (parseTarget.trim().split(/[\\/]+/).includes('..')) {
          throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --parse: ${parseTarget}`);
        }
        const absParsePath = path.resolve(resolvedCwd, parseTarget.trim());
        assertNoAncestorSymlinks(absParsePath, 'topic-check response file');
        assertNotSymlinkIfExists(absParsePath, 'topic-check response file');
        rawResponse = readRegularFileBounded(
          absParsePath,
          MAX_FORGED_AGENT_FILE_BYTES * 2,
          'topic-check response file'
        );
      }

      const parsedResult = parseTopicCheckResult(rawResponse);
      if (!shouldScaffold) {
        const outObj = capForgeOutput({ ok: true, ...parsedResult }, MAX_FORGE_OUTPUT_BYTES - 1);
        const jsonStdout = `${JSON.stringify(outObj)}\n`;
        if (asJson && Buffer.byteLength(jsonStdout, 'utf8') > MAX_FORGE_OUTPUT_BYTES) {
          throw new Error(`topic-check JSON exceeds ${MAX_FORGE_OUTPUT_BYTES} byte stdout limit`);
        }
        const human = [
          `CrewFlashMob Topic-Check Parsed (domain=${parsedResult.domain}, fit=${parsedResult.fit}, tooling_need=${parsedResult.toolingNeed})`,
          `  Keep Existing : ${parsedResult.keepExisting.length > 0 ? parsedResult.keepExisting.join(', ') : '(none)'}`,
          `  Forge Seeds   : ${parsedResult.forge.length}`,
          ...parsedResult.forge.map(
            (f) => `    - ${f.handle} (${f.id} · ${f.code} · ${f.archetype} · writes=${f.writes}): ${f.anchorFocus}`
          ),
        ].join('\n');
        return {
          ok: true,
          exitCode: 0,
          stdout: asJson ? jsonStdout : `${human}\n`,
          data: outObj,
        };
      }

      if (!slugFlag || !String(slugFlag).trim()) {
        throw new Error('topic-check --scaffold requires --slug <slug> to write session .md specialists');
      }

      const scaffoldReceipt = scaffoldForgedAgentsFromTopicCheck(parsedResult, {
        cwd: resolvedCwd,
        slug: slugFlag,
        env,
        writeFiles: true,
        force: flags.has('--force'),
      });
      const outObj = capForgeOutput(scaffoldReceipt, MAX_FORGE_OUTPUT_BYTES - 1);
      const jsonStdout = `${JSON.stringify(outObj)}\n`;
      if (asJson && Buffer.byteLength(jsonStdout, 'utf8') > MAX_FORGE_OUTPUT_BYTES) {
        throw new Error(`topic-check scaffold JSON exceeds ${MAX_FORGE_OUTPUT_BYTES} byte stdout limit`);
      }
      const human = [
        `CrewFlashMob Roster Confirmation Card (slug=${scaffoldReceipt.slug}, domain=${scaffoldReceipt.domain}, fit=${scaffoldReceipt.fit}, tooling_need=${scaffoldReceipt.toolingNeed})`,
        `  Kept Crew / Saved : ${scaffoldReceipt.keepExisting.length > 0 ? scaffoldReceipt.keepExisting.join(', ') : '(none)'}`,
        `  Forged Experts    : ${scaffoldReceipt.agents.length}`,
        ...scaffoldReceipt.agents.map(
          (a) =>
            `    - [${a.code}] ${a.handle} (${a.id}, ${a.archetype}, writes=${a.writesAllowed}, verified_by=${a.verifiedBy})\n      Path: ${a.path || `.crew/flashmob/${scaffoldReceipt.slug}/forged/${a.id}.md`}`
        ),
      ].join('\n');
      return {
        ok: true,
        exitCode: 0,
        stdout: asJson ? jsonStdout : `${human}\n`,
        data: outObj,
      };
    }

    const rawPromptFlag = flags.get('--prompt');
    const promptFileFlag = flags.get('--prompt-file');
    if (rawPromptFlag !== undefined && promptFileFlag !== undefined) {
      throw new Error('Specify either --prompt or --prompt-file for topic-check, not both');
    }
    let promptText = rawPromptFlag !== undefined ? rawPromptFlag : '';
    if (promptFileFlag !== undefined) {
      if (!promptFileFlag.trim()) {
        throw new Error('Missing value for --prompt-file');
      }
      if (promptFileFlag.trim().split(/[\\/]+/).includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --prompt-file: ${promptFileFlag}`);
      }
      const absPromptFile = path.resolve(resolvedCwd, promptFileFlag.trim());
      assertNoAncestorSymlinks(absPromptFile, 'topic-check prompt file');
      assertNotSymlinkIfExists(absPromptFile, 'topic-check prompt file');
      promptText = readRegularFileBounded(absPromptFile, 64 * 1024, 'topic-check prompt file');
    } else if (rawPromptFlag === undefined) {
      promptText = typeof io.stdin === 'string' ? io.stdin : readStdin();
    }
    if (!promptText || !promptText.trim()) {
      throw new Error('topic-check requires a non-empty --prompt <text>, --prompt-file <path>, or stdin input');
    }

    const built = buildTopicCheckPrompt({
      prompt: promptText,
      cwd: resolvedCwd,
      slug: slugFlag,
      env,
    });
    const outObj = capForgeOutput({ ok: true, ...built }, MAX_FORGE_OUTPUT_BYTES - 1);
    const jsonStdout = `${JSON.stringify(outObj)}\n`;
    if (asJson && Buffer.byteLength(jsonStdout, 'utf8') > MAX_FORGE_OUTPUT_BYTES) {
      throw new Error(`topic-check JSON exceeds ${MAX_FORGE_OUTPUT_BYTES} byte stdout limit`);
    }
    return {
      ok: true,
      exitCode: 0,
      stdout: asJson ? jsonStdout : `${built.promptText}\n`,
      data: outObj,
    };
  }

  if (cmd === 'agent') {
    const sub = args[0] && !args[0].startsWith('-') ? args[0].toLowerCase() : '';
    const subArgs = sub ? args.slice(1) : args;
    const agentHelp = [
      'Usage:',
      '  crew-flashmob agent list [--cwd <dir>] [--slug <slug>] [--scope all|session|project|global] [--json] [--format json|toon]',
      '  crew-flashmob agent show <id> [--cwd <dir>] [--slug <slug>] [--scope all|session|project|global] [--json]',
      '  crew-flashmob agent create <id> --domain <cat.spec> [--handle <Name>] [--archetype <strategist|investigator|producer|verifier|synthesizer>] [--tooling <none|optional|required>] [--verified-by <id>] [--focus <text>] [--lens <text>] [--add-framework <text>] [--add-invariant <text>] [--add-antipattern <text>] [--add-skill <skill>] [--scope project|global|session] [--slug <slug>] [--force] [--cwd <dir>] [--json]',
      '  crew-flashmob agent keep <id> [--scope project|global] [--slug <slug>] [--cwd <dir>] [--force] [--json]',
      '  crew-flashmob agent tweak <id> [--add-invariant <text>] [--add-antipattern <text>] [--add-framework <text>] [--add-skill <skill>] [--set-tooling <none|optional|required>] [--set-lens <text>] [--set-domain <cat.spec>] [--scope session|project|global] [--slug <slug>] [--cwd <dir>] [--json]',
      '  crew-flashmob agent rename <id> [--to-id <newId>] [--handle <NewHandle>] [--code <AB>] [--scope session|project|global] [--slug <slug>] [--force] [--cwd <dir>] [--json]',
      '  crew-flashmob agent evolve <id> [--apply] [--cwd <dir>] [--slug <slug>] [--json]',
      '  crew-flashmob agent export <id> [--out <file>] [--cwd <dir>] [--slug <slug>] [--json]',
      '  crew-flashmob agent import <file> [--scope project|global] [--cwd <dir>] [--force] [--json]',
      '  crew-flashmob agent delete <id> --scope <session|project|global> [--slug <slug>] [--cwd <dir>] [--json]',
      '  crew-flashmob agent menu [--cwd <dir>] [--slug <slug>]',
    ].join('\n');
    if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
      if (!sub && args.length > 0 && args[0] !== '-h' && args[0] !== '--help') {
        throw new Error(`Unknown flag or missing subcommand for agent: ${args[0]}\n${agentHelp}`);
      }
      return { ok: true, exitCode: 0, stdout: `${agentHelp}\n` };
    }

    const {
      FORGED_AGENT_SCHEMA,
      MAX_FORGE_OUTPUT_BYTES,
      discoverCustomAgents,
      resolveCustomAgent,
      createCustomAgent,
      renameCustomAgent,
      promoteForgedAgent,
      tweakForgedAgent,
      proposeAgentEvolutionFromLessons,
      exportCustomAgent,
      importCustomAgent,
      deleteCustomAgent,
      renderForgedAgentMarkdown,
      capForgeOutput,
    } = loadDomainForge();

    const extractSinglePositional = (rawSubArgs, commandLabel, valueFlagsSet, repeatableFlagsSet = new Set()) => {
      const positionals = [];
      const flagOnlyArgs = [];
      const repeated = new Map();
      for (const rf of repeatableFlagsSet) repeated.set(rf, []);

      for (let i = 0; i < rawSubArgs.length; i += 1) {
        const tok = rawSubArgs[i];
        if (typeof tok === 'string' && tok.startsWith('--') && tok.includes('=')) {
          const eqIdx = tok.indexOf('=');
          const fName = tok.slice(0, eqIdx);
          const fVal = tok.slice(eqIdx + 1);
          if (repeatableFlagsSet.has(fName)) {
            if (!fVal || !fVal.trim()) throw new Error(`Missing value for ${fName}`);
            repeated.get(fName).push(fVal.trim());
          } else {
            flagOnlyArgs.push(tok);
          }
          continue;
        }
        if (typeof tok === 'string' && repeatableFlagsSet.has(tok)) {
          if (i + 1 >= rawSubArgs.length || typeof rawSubArgs[i + 1] !== 'string') {
            throw new Error(`Missing value for ${tok}`);
          }
          const nextVal = rawSubArgs[i + 1];
          if (
            !nextVal.trim() ||
            nextVal === '--' ||
            (!/\s/.test(nextVal) &&
              (/^--[A-Za-z0-9][A-Za-z0-9_-]*(?:=.*)?$/.test(nextVal) || /^-[A-Za-z0-9]$/.test(nextVal)))
          ) {
            throw new Error(`Missing value for ${tok}`);
          }
          repeated.get(tok).push(nextVal.trim());
          i += 1;
          continue;
        }
        if (typeof tok === 'string' && valueFlagsSet.has(tok)) {
          flagOnlyArgs.push(tok);
          if (i + 1 < rawSubArgs.length) {
            flagOnlyArgs.push(rawSubArgs[i + 1]);
            i += 1;
          }
          continue;
        }
        if (typeof tok === 'string' && tok.startsWith('-') && tok !== '-') {
          flagOnlyArgs.push(tok);
          continue;
        }
        positionals.push(tok);
      }
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument for ${commandLabel}: ${positionals[1]}`);
      }
      return { positional: positionals[0] || null, flagOnlyArgs, repeated };
    };

    const resolveSafeAgentCwd = (cwdFlagVal) => {
      if (typeof cwdFlagVal === 'string' && cwdFlagVal.trim().split(/[\\/]+/).includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${cwdFlagVal}`);
      }
      return resolveCommandCwd(cwdFlagVal, io.cwd, env).resolvedCwd;
    };

    const emitBoundedAgentJson = (payload, label) => {
      const capped = capForgeOutput(payload, MAX_FORGE_OUTPUT_BYTES - 1);
      const jsonStdout = `${JSON.stringify(capped)}\n`;
      if (Buffer.byteLength(jsonStdout, 'utf8') > MAX_FORGE_OUTPUT_BYTES) {
        throw new Error(`${label} JSON exceeds ${MAX_FORGE_OUTPUT_BYTES} byte stdout limit`);
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: jsonStdout,
        data: capped,
      };
    };

    if (sub === 'list') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'agent list',
        booleans: ['--json', '--toon', '-h', '--help'],
        values: ['--format', '--cwd', '--slug', '--scope'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${agentHelp}\n` };
      }
      const outputMode = resolveCliOutputMode(flags);
      const asJson = outputMode === 'json';
      const resolvedCwd = resolveSafeAgentCwd(flags.get('--cwd'));
      const scope = (flags.get('--scope') || 'all').trim().toLowerCase();
      const slug = flags.get('--slug');
      const discovered = discoverCustomAgents({ cwd: resolvedCwd, slug, scope, env });
      const payload = {
        ok: true,
        schema: FORGED_AGENT_SCHEMA,
        scope,
        ...(slug ? { slug } : {}),
        count: discovered.agents.length,
        agents: discovered.agents.map((a) => ({
          id: a.id,
          handle: a.handle,
          code: a.code,
          domain: a.domain,
          archetype: a.archetype,
          priority: a.priority,
          writesAllowed: a.writesAllowed,
          verifiedBy: a.verifiedBy,
          toolingNeed: a.toolingNeed,
          origin: a.origin,
          scope: a.scope,
          path: a.path,
        })),
      };
      if (outputMode === 'toon') {
        return {
          ok: true,
          exitCode: 0,
          stdout: emitBoundedToon(payload, MAX_FORGE_OUTPUT_BYTES - 1),
          data: payload,
        };
      }
      if (asJson) {
        return emitBoundedAgentJson(payload, 'agent list');
      }
      const human =
        payload.agents.length === 0
          ? `No custom or forged agents discovered (scope=${scope}).`
          : [
              `Custom & Forged Agents (${payload.count}, scope=${scope}):`,
              ...payload.agents.map(
                (a) =>
                  `  - [${a.code}] ${a.handle} (${a.id} · ${a.domain} · ${a.archetype} · scope=${a.scope} · origin=${a.origin} · writes=${a.writesAllowed})`
              ),
            ].join('\n');
      return {
        ok: true,
        exitCode: 0,
        stdout: `${human}\n`,
        data: payload,
      };
    }

    if (sub === 'show') {
      const { positional, flagOnlyArgs } = extractSinglePositional(
        subArgs,
        'agent show',
        new Set(['--cwd', '--slug', '--scope', '--id'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'agent show',
        booleans: ['--json', '-h', '--help'],
        values: ['--cwd', '--slug', '--scope', '--id'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${agentHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) {
        throw new Error('agent show requires <id>');
      }
      const asJson = flags.has('--json');
      const resolvedCwd = resolveSafeAgentCwd(flags.get('--cwd'));
      const scope = (flags.get('--scope') || 'all').trim().toLowerCase();
      const agent = resolveCustomAgent(targetId, {
        cwd: resolvedCwd,
        slug: flags.get('--slug'),
        scope,
        env,
      });
      if (!agent) {
        throw new Error(`Custom agent '${targetId}' not found (scope=${scope})`);
      }
      const payload = { ok: true, schema: FORGED_AGENT_SCHEMA, agent };
      if (asJson) {
        return emitBoundedAgentJson(payload, 'agent show');
      }
      const mdPreview = renderForgedAgentMarkdown(agent);
      return {
        ok: true,
        exitCode: 0,
        stdout: `# Scope: ${agent.scope} (${agent.path})\n${mdPreview}`,
        data: payload,
      };
    }

    if (sub === 'keep') {
      const { positional, flagOnlyArgs } = extractSinglePositional(
        subArgs,
        'agent keep',
        new Set(['--scope', '--slug', '--cwd', '--id'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'agent keep',
        booleans: ['--json', '--force', '-h', '--help'],
        values: ['--scope', '--slug', '--cwd', '--id'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${agentHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) {
        throw new Error('agent keep requires <id>');
      }
      const asJson = flags.has('--json');
      const resolvedCwd = resolveSafeAgentCwd(flags.get('--cwd'));
      const toScope = (flags.get('--scope') || 'project').trim().toLowerCase();
      const promoted = promoteForgedAgent(targetId, {
        toScope,
        slug: flags.get('--slug'),
        cwd: resolvedCwd,
        force: flags.has('--force'),
        env,
      });
      const payload = {
        ok: true,
        id: promoted.id,
        fromScope: promoted.fromScope,
        toScope: promoted.toScope,
        origin: promoted.origin,
        path: promoted.path,
      };
      if (asJson) {
        return emitBoundedAgentJson(payload, 'agent keep');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `Promoted custom agent '${promoted.id}' (${promoted.fromScope} -> ${promoted.toScope}, origin=${promoted.origin}): ${promoted.path}\n`,
        data: payload,
      };
    }

    if (sub === 'tweak') {
      const repeatableFlags = new Set([
        '--add-invariant',
        '--add-antipattern',
        '--add-framework',
        '--add-skill',
      ]);
      const { positional, flagOnlyArgs, repeated } = extractSinglePositional(
        subArgs,
        'agent tweak',
        new Set(['--set-tooling', '--set-lens', '--set-domain', '--scope', '--slug', '--cwd', '--id']),
        repeatableFlags
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'agent tweak',
        booleans: ['--json', '-h', '--help'],
        values: ['--set-tooling', '--set-lens', '--set-domain', '--scope', '--slug', '--cwd', '--id'],
        allowFreeTextValues: ['--set-lens'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${agentHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) {
        throw new Error('agent tweak requires <id>');
      }
      const addInvariants = repeated.get('--add-invariant') || [];
      const addAntiPatterns = repeated.get('--add-antipattern') || [];
      const addFrameworks = repeated.get('--add-framework') || [];
      const addSkills = repeated.get('--add-skill') || [];
      const setTooling = flags.get('--set-tooling');
      const setLens = flags.get('--set-lens');
      const setDomain = flags.get('--set-domain');

      if (
        addInvariants.length === 0 &&
        addAntiPatterns.length === 0 &&
        addFrameworks.length === 0 &&
        addSkills.length === 0 &&
        setTooling === undefined &&
        setLens === undefined &&
        setDomain === undefined
      ) {
        throw new Error(
          'agent tweak requires at least one edit flag (--add-invariant, --add-antipattern, --add-framework, --add-skill, --set-tooling, --set-lens, or --set-domain)'
        );
      }

      const asJson = flags.has('--json');
      const resolvedCwd = resolveSafeAgentCwd(flags.get('--cwd'));
      const saved = tweakForgedAgent(
        targetId,
        {
          ...(addInvariants.length > 0 ? { addInvariants } : {}),
          ...(addAntiPatterns.length > 0 ? { addAntiPatterns } : {}),
          ...(addFrameworks.length > 0 ? { addFrameworks } : {}),
          ...(addSkills.length > 0 ? { addSkills } : {}),
          ...(setTooling !== undefined ? { toolingNeed: setTooling } : {}),
          ...(setLens !== undefined ? { microsparkLens: setLens } : {}),
          ...(setDomain !== undefined ? { domain: setDomain } : {}),
        },
        {
          scope: flags.get('--scope'),
          slug: flags.get('--slug'),
          cwd: resolvedCwd,
          env,
        }
      );
      const payload = {
        ok: true,
        id: saved.agent.id,
        scope: saved.scope,
        origin: saved.agent.origin,
        contentHash: saved.agent.contentHash,
        path: saved.path,
        agent: saved.agent,
      };
      if (asJson) {
        return emitBoundedAgentJson(payload, 'agent tweak');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `Tweaked custom agent '${saved.agent.id}' (scope=${saved.scope}, origin=${saved.agent.origin}): ${saved.path}\n`,
        data: payload,
      };
    }

    if (sub === 'evolve') {
      const { positional, flagOnlyArgs } = extractSinglePositional(
        subArgs,
        'agent evolve',
        new Set(['--cwd', '--slug', '--scope', '--id'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'agent evolve',
        booleans: ['--apply', '--json', '-h', '--help'],
        values: ['--cwd', '--slug', '--scope', '--id'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${agentHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) {
        throw new Error('agent evolve requires <id>');
      }
      const asJson = flags.has('--json');
      const resolvedCwd = resolveSafeAgentCwd(flags.get('--cwd'));
      const evo = proposeAgentEvolutionFromLessons(targetId, {
        apply: flags.has('--apply'),
        cwd: resolvedCwd,
        slug: flags.get('--slug'),
        scope: flags.get('--scope'),
        env,
      });
      if (asJson) {
        return emitBoundedAgentJson(evo, 'agent evolve');
      }
      const invCount = evo.proposals.invariants.length;
      const antiCount = evo.proposals.antiPatterns.length;
      const human = [
        `Agent Evolution Proposals for '${evo.agentId}' (domain=${evo.domain}, matchedLessons=${evo.matchedLessonsCount}, applied=${evo.applied})`,
        `  Proposed Hard Invariants (${invCount}):`,
        ...(invCount > 0 ? evo.proposals.invariants.map((x) => `    - ${x}`) : ['    (none)']),
        `  Proposed Domain Anti-Patterns (${antiCount}):`,
        ...(antiCount > 0 ? evo.proposals.antiPatterns.map((x) => `    - ${x}`) : ['    (none)']),
      ].join('\n');
      return {
        ok: true,
        exitCode: 0,
        stdout: `${human}\n`,
        data: evo,
      };
    }

    if (sub === 'export') {
      const { positional, flagOnlyArgs } = extractSinglePositional(
        subArgs,
        'agent export',
        new Set(['--out', '--cwd', '--slug', '--scope', '--id'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'agent export',
        booleans: ['--json', '-h', '--help'],
        values: ['--out', '--cwd', '--slug', '--scope', '--id'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${agentHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) {
        throw new Error('agent export requires <id>');
      }
      const outFlag = flags.get('--out');
      if (outFlag !== undefined) {
        if (typeof outFlag !== 'string' || !outFlag.trim()) {
          throw new Error('Missing value for --out');
        }
        if (outFlag.trim().split(/[\\/]+/).includes('..')) {
          throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --out: ${outFlag}`);
        }
      }
      const asJson = flags.has('--json');
      const resolvedCwd = resolveSafeAgentCwd(flags.get('--cwd'));
      const exported = exportCustomAgent(targetId, {
        outPath: outFlag,
        cwd: resolvedCwd,
        slug: flags.get('--slug'),
        scope: flags.get('--scope'),
        env,
      });
      if (asJson) {
        return emitBoundedAgentJson(exported, 'agent export');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: exported.outPath
          ? `Exported custom agent '${exported.id}' (${exported.byteLength} B) -> ${exported.outPath}\n`
          : exported.markdown,
        data: exported,
      };
    }

    if (sub === 'import') {
      const { positional, flagOnlyArgs } = extractSinglePositional(
        subArgs,
        'agent import',
        new Set(['--scope', '--cwd', '--slug', '--file'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'agent import',
        booleans: ['--force', '--json', '-h', '--help'],
        values: ['--scope', '--cwd', '--slug', '--file'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${agentHelp}\n` };
      }
      const importTarget = positional || flags.get('--file');
      if (!importTarget || typeof importTarget !== 'string' || !importTarget.trim()) {
        throw new Error('agent import requires <file> (or - for stdin)');
      }
      const trimmedImportTarget = importTarget.trim();
      const asJson = flags.has('--json');
      const resolvedCwd = resolveSafeAgentCwd(flags.get('--cwd'));
      const scope = (flags.get('--scope') || 'project').trim().toLowerCase();
      let imported;
      if (trimmedImportTarget === '-') {
        const rawStdin = typeof io.stdin === 'string' ? io.stdin : readStdin();
        imported = importCustomAgent(rawStdin, {
          fromFile: false,
          scope,
          cwd: resolvedCwd,
          slug: flags.get('--slug'),
          force: flags.has('--force'),
          env,
        });
      } else {
        if (trimmedImportTarget.split(/[\\/]+/).includes('..')) {
          throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in import path: ${importTarget}`);
        }
        imported = importCustomAgent(trimmedImportTarget, {
          fromFile: true,
          scope,
          cwd: resolvedCwd,
          slug: flags.get('--slug'),
          force: flags.has('--force'),
          env,
        });
      }
      const payload = {
        ok: true,
        id: imported.id,
        scope: imported.scope,
        origin: imported.agent.origin,
        path: imported.path,
      };
      if (asJson) {
        return emitBoundedAgentJson(payload, 'agent import');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `Imported custom agent '${imported.id}' into ${imported.scope} scope: ${imported.path}\n`,
        data: payload,
      };
    }

    if (sub === 'delete') {
      const { positional, flagOnlyArgs } = extractSinglePositional(
        subArgs,
        'agent delete',
        new Set(['--scope', '--slug', '--cwd', '--id'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'agent delete',
        booleans: ['--json', '-h', '--help'],
        values: ['--scope', '--slug', '--cwd', '--id'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${agentHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) {
        throw new Error('agent delete requires <id>');
      }
      const scopeFlag = flags.get('--scope');
      if (!scopeFlag) {
        throw new Error('agent delete requires explicit --scope <session|project|global>');
      }
      const asJson = flags.has('--json');
      const resolvedCwd = resolveSafeAgentCwd(flags.get('--cwd'));
      const delRes = deleteCustomAgent(targetId, {
        scope: scopeFlag,
        slug: flags.get('--slug'),
        cwd: resolvedCwd,
        env,
      });
      if (asJson) {
        return emitBoundedAgentJson(delRes, 'agent delete');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: delRes.deleted
          ? `Deleted custom agent '${delRes.id}' from ${delRes.scope} scope.\n`
          : `Custom agent '${delRes.id}' not present in ${delRes.scope} scope.\n`,
        data: delRes,
      };
    }

    if (sub === 'create') {
      const repeatableFlags = new Set([
        '--add-invariant',
        '--add-antipattern',
        '--add-framework',
        '--add-skill',
      ]);
      const { positional, flagOnlyArgs, repeated } = extractSinglePositional(
        subArgs,
        'agent create',
        new Set([
          '--id',
          '--handle',
          '--code',
          '--domain',
          '--archetype',
          '--tooling',
          '--verified-by',
          '--focus',
          '--lens',
          '--scope',
          '--slug',
          '--cwd',
        ]),
        repeatableFlags
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'agent create',
        booleans: ['--force', '--json', '-h', '--help'],
        values: [
          '--id',
          '--handle',
          '--code',
          '--domain',
          '--archetype',
          '--tooling',
          '--verified-by',
          '--focus',
          '--lens',
          '--scope',
          '--slug',
          '--cwd',
        ],
        allowFreeTextValues: ['--handle', '--focus', '--lens'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${agentHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) {
        throw new Error('agent create requires <id>');
      }
      const domain = flags.get('--domain');
      if (!domain) {
        throw new Error('agent create requires --domain <category>.<specialty>');
      }
      const resolvedCwd = resolveSafeAgentCwd(flags.get('--cwd'));
      const scope = (flags.get('--scope') || 'project').trim().toLowerCase();
      const created = createCustomAgent(
        {
          id: targetId,
          ...(flags.get('--handle') ? { handle: flags.get('--handle') } : {}),
          ...(flags.get('--code') ? { code: flags.get('--code') } : {}),
          domain,
          archetype: flags.get('--archetype') || 'strategist',
          toolingNeed: flags.get('--tooling') || 'none',
          ...(flags.get('--verified-by') ? { verifiedBy: flags.get('--verified-by') } : {}),
          ...(flags.get('--focus') ? { anchorFocus: flags.get('--focus') } : {}),
          ...(flags.get('--lens') ? { microsparkLens: flags.get('--lens') } : {}),
          ...(repeated.get('--add-framework').length > 0 ? { frameworks: repeated.get('--add-framework') } : {}),
          ...(repeated.get('--add-invariant').length > 0 ? { invariants: repeated.get('--add-invariant') } : {}),
          ...(repeated.get('--add-antipattern').length > 0 ? { antiPatterns: repeated.get('--add-antipattern') } : {}),
          ...(repeated.get('--add-skill').length > 0 ? { skills: repeated.get('--add-skill') } : {}),
        },
        {
          scope,
          slug: flags.get('--slug'),
          cwd: resolvedCwd,
          force: flags.has('--force'),
          env,
        }
      );
      const payload = {
        ok: true,
        id: created.agent.id,
        handle: created.agent.handle,
        code: created.agent.code,
        scope: created.scope,
        origin: created.agent.origin,
        path: created.path,
        agent: created.agent,
      };
      if (flags.has('--json')) {
        return emitBoundedAgentJson(payload, 'agent create');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `Created custom agent [${created.agent.code}] ${created.agent.handle} (${created.agent.id}, scope=${created.scope}): ${created.path}\n`,
        data: payload,
      };
    }

    if (sub === 'rename') {
      const { positional, flagOnlyArgs } = extractSinglePositional(
        subArgs,
        'agent rename',
        new Set(['--to-id', '--handle', '--code', '--scope', '--slug', '--cwd', '--id'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'agent rename',
        booleans: ['--force', '--json', '-h', '--help'],
        values: ['--to-id', '--handle', '--code', '--scope', '--slug', '--cwd', '--id'],
        allowFreeTextValues: ['--handle'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${agentHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) {
        throw new Error('agent rename requires <id>');
      }
      const resolvedCwd = resolveSafeAgentCwd(flags.get('--cwd'));
      const renamed = renameCustomAgent(
        targetId,
        {
          ...(flags.get('--to-id') ? { newId: flags.get('--to-id') } : {}),
          ...(flags.get('--handle') ? { newHandle: flags.get('--handle') } : {}),
          ...(flags.get('--code') ? { newCode: flags.get('--code') } : {}),
        },
        {
          scope: flags.get('--scope'),
          slug: flags.get('--slug'),
          cwd: resolvedCwd,
          force: flags.has('--force'),
          env,
        }
      );
      if (flags.has('--json')) {
        return emitBoundedAgentJson(renamed, 'agent rename');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `Renamed custom agent '${renamed.previousId}' -> '${renamed.id}' (${renamed.handle}, scope=${renamed.scope}): ${renamed.path}\n`,
        data: renamed,
      };
    }

    if (sub === 'menu' || sub === 'manage') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'agent menu',
        booleans: ['-h', '--help'],
        values: ['--cwd', '--slug'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${agentHelp}\n` };
      }
      const resolvedCwd = resolveSafeAgentCwd(flags.get('--cwd'));
      const { runInteractiveMenu } = loadCliMenu();
      return {
        ok: true,
        exitCode: 0,
        asyncTask: () =>
          runInteractiveMenu({
            section: 'agents',
            cwd: resolvedCwd,
            slug: flags.get('--slug'),
            env,
            input: io.input,
            output: io.output,
          }),
      };
    }

    throw new Error(`Unknown agent subcommand "${sub}".\n${agentHelp}`);
  }

  if (cmd === 'team' || cmd === 'teams') {
    const sub = args[0] && !args[0].startsWith('-') ? args[0].toLowerCase() : '';
    const subArgs = sub ? args.slice(1) : args;
    const teamHelp = [
      'Usage:',
      '  crew-flashmob team list [--scope all|project|global] [--cwd <dir>] [--json] [--format json|toon]',
      '  crew-flashmob team show <id> [--scope all|project|global] [--cwd <dir>] [--json]',
      '  crew-flashmob team create <id> --name <label> --members <csv> [--description <text>] [--domain <cat.spec>] [--prompt-weight <w>] [--spark <auto|on|off>] [--forge <confirm|auto|off>] [--add-note <text>] [--scope project|global] [--force] [--cwd <dir>] [--json]',
      '  crew-flashmob team edit <id> [--name <label>] [--description <text>] [--domain <cat.spec>] [--members <csv>] [--add-member <id>] [--remove-member <id>] [--prompt-weight <w>] [--spark <m>] [--forge <m>] [--add-note <text>] [--scope project|global] [--cwd <dir>] [--json]',
      '  crew-flashmob team rename <id> [--to-id <newId>] [--name <newName>] [--scope project|global] [--force] [--cwd <dir>] [--json]',
      '  crew-flashmob team keep <id> [--scope project|global] [--force] [--cwd <dir>] [--json]',
      '  crew-flashmob team export <id> [--out <file>] [--scope all|project|global] [--cwd <dir>] [--json]',
      '  crew-flashmob team import <file|-> [--scope project|global] [--force] [--cwd <dir>] [--json]',
      '  crew-flashmob team delete <id> --scope <project|global> [--cwd <dir>] [--json]',
      '  crew-flashmob team menu [--cwd <dir>]',
    ].join('\n');
    if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
      if (!sub && args.length > 0 && args[0] !== '-h' && args[0] !== '--help') {
        throw new Error(`Unknown flag or missing subcommand for team: ${args[0]}\n${teamHelp}`);
      }
      return { ok: true, exitCode: 0, stdout: `${teamHelp}\n` };
    }

    const {
      TEAM_SCHEMA,
      MAX_TEAM_OUTPUT_BYTES,
      discoverTeams,
      resolveTeam,
      createTeam,
      editTeam,
      renameTeam,
      promoteTeam,
      exportTeam,
      importTeam,
      deleteTeam,
      renderTeamMarkdown,
      capTeamOutput,
    } = loadTeamStore();

    const extractTeamPositional = (rawSubArgs, commandLabel, valueFlagsSet, repeatableFlagsSet = new Set()) => {
      const positionals = [];
      const flagOnlyArgs = [];
      const repeated = new Map();
      for (const rf of repeatableFlagsSet) repeated.set(rf, []);

      for (let i = 0; i < rawSubArgs.length; i += 1) {
        const tok = rawSubArgs[i];
        if (typeof tok === 'string' && tok.startsWith('--') && tok.includes('=')) {
          const eqIdx = tok.indexOf('=');
          const fName = tok.slice(0, eqIdx);
          const fVal = tok.slice(eqIdx + 1);
          if (repeatableFlagsSet.has(fName)) {
            if (!fVal || !fVal.trim()) throw new Error(`Missing value for ${fName}`);
            repeated.get(fName).push(fVal.trim());
          } else {
            flagOnlyArgs.push(tok);
          }
          continue;
        }
        if (typeof tok === 'string' && repeatableFlagsSet.has(tok)) {
          if (i + 1 >= rawSubArgs.length || typeof rawSubArgs[i + 1] !== 'string') {
            throw new Error(`Missing value for ${tok}`);
          }
          const nextVal = rawSubArgs[i + 1];
          if (!nextVal.trim() || nextVal === '--') {
            throw new Error(`Missing value for ${tok}`);
          }
          repeated.get(tok).push(nextVal.trim());
          i += 1;
          continue;
        }
        if (typeof tok === 'string' && valueFlagsSet.has(tok)) {
          flagOnlyArgs.push(tok);
          if (i + 1 < rawSubArgs.length) {
            flagOnlyArgs.push(rawSubArgs[i + 1]);
            i += 1;
          }
          continue;
        }
        if (typeof tok === 'string' && tok.startsWith('-') && tok !== '-') {
          flagOnlyArgs.push(tok);
          continue;
        }
        positionals.push(tok);
      }
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra argument for ${commandLabel}: ${positionals[1]}`);
      }
      return { positional: positionals[0] || null, flagOnlyArgs, repeated };
    };

    const resolveSafeTeamCwd = (cwdFlagVal) => {
      if (typeof cwdFlagVal === 'string' && cwdFlagVal.trim().split(/[\\/]+/).includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${cwdFlagVal}`);
      }
      return resolveCommandCwd(cwdFlagVal, io.cwd, env).resolvedCwd;
    };

    const emitBoundedTeamJson = (payload, label) => {
      const capped = capTeamOutput(payload, MAX_TEAM_OUTPUT_BYTES - 1);
      const jsonStdout = `${JSON.stringify(capped)}\n`;
      if (Buffer.byteLength(jsonStdout, 'utf8') > MAX_TEAM_OUTPUT_BYTES) {
        throw new Error(`${label} JSON exceeds ${MAX_TEAM_OUTPUT_BYTES} byte stdout limit`);
      }
      return { ok: true, exitCode: 0, stdout: jsonStdout, data: capped };
    };

    const splitCsvList = (raw) =>
      typeof raw === 'string' && raw.trim()
        ? raw.split(',').map((s) => s.trim()).filter(Boolean)
        : [];

    if (sub === 'list') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'team list',
        booleans: ['--json', '--toon', '-h', '--help'],
        values: ['--format', '--cwd', '--scope'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${teamHelp}\n` };
      }
      const outputMode = resolveCliOutputMode(flags);
      const resolvedCwd = resolveSafeTeamCwd(flags.get('--cwd'));
      const scope = (flags.get('--scope') || 'all').trim().toLowerCase();
      const disc = discoverTeams({ cwd: resolvedCwd, scope, env });
      const payload = {
        ok: true,
        schema: TEAM_SCHEMA,
        scope,
        count: disc.teams.length,
        teams: disc.teams.map((t) => ({
          id: t.id,
          name: t.name,
          scope: t.scope,
          domain: t.domain || '',
          memberCount: t.members.length,
          members: t.members.join(','),
          defaultPromptWeight: t.defaultPromptWeight || '',
          defaultSpark: t.defaultSpark || '',
          defaultForge: t.defaultForge || '',
          path: t.path,
        })),
      };
      if (outputMode === 'toon') {
        return {
          ok: true,
          exitCode: 0,
          stdout: emitBoundedToon(payload, MAX_TEAM_OUTPUT_BYTES - 1),
          data: payload,
        };
      }
      if (outputMode === 'json') {
        return emitBoundedTeamJson(payload, 'team list');
      }
      const human =
        disc.teams.length === 0
          ? `No saved teams discovered (scope=${scope}).`
          : [
              `Saved Crew Teams (${disc.teams.length}, scope=${scope}):`,
              ...disc.teams.map(
                (t) =>
                  `  - ${t.name} [${t.id}] (${t.scope} · ${t.members.length} members: ${t.members.join(', ')}${t.domain ? ` · ${t.domain}` : ''})`
              ),
            ].join('\n');
      return { ok: true, exitCode: 0, stdout: `${human}\n`, data: payload };
    }

    if (sub === 'show') {
      const { positional, flagOnlyArgs } = extractTeamPositional(
        subArgs,
        'team show',
        new Set(['--cwd', '--scope', '--id'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'team show',
        booleans: ['--json', '-h', '--help'],
        values: ['--cwd', '--scope', '--id'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${teamHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) throw new Error('team show requires <id>');
      const resolvedCwd = resolveSafeTeamCwd(flags.get('--cwd'));
      const scope = (flags.get('--scope') || 'all').trim().toLowerCase();
      const team = resolveTeam(targetId, { cwd: resolvedCwd, scope, env });
      if (!team) throw new Error(`Saved team '${targetId}' not found (scope=${scope})`);
      const payload = { ok: true, schema: TEAM_SCHEMA, team };
      if (flags.has('--json')) {
        return emitBoundedTeamJson(payload, 'team show');
      }
      const md = renderTeamMarkdown(team);
      const missingLine =
        team.missingCustomMembers.length > 0
          ? `# WARNING: missing custom agents: ${team.missingCustomMembers.join(', ')}\n`
          : '';
      return {
        ok: true,
        exitCode: 0,
        stdout: `# Scope: ${team.scope} (${team.path})\n${missingLine}${md}`,
        data: payload,
      };
    }

    if (sub === 'create' || sub === 'save') {
      const { positional, flagOnlyArgs, repeated } = extractTeamPositional(
        subArgs,
        `team ${sub}`,
        new Set([
          '--id',
          '--name',
          '--description',
          '--domain',
          '--members',
          '--prompt-weight',
          '--spark',
          '--forge',
          '--scope',
          '--cwd',
        ]),
        new Set(['--add-note'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: `team ${sub}`,
        booleans: ['--force', '--json', '-h', '--help'],
        values: [
          '--id',
          '--name',
          '--description',
          '--domain',
          '--members',
          '--prompt-weight',
          '--spark',
          '--forge',
          '--scope',
          '--cwd',
        ],
        allowFreeTextValues: ['--name', '--description'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${teamHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) throw new Error(`team ${sub} requires <id>`);
      const name = flags.get('--name');
      if (!name) throw new Error(`team ${sub} requires --name <label>`);
      const members = splitCsvList(flags.get('--members'));
      if (members.length === 0) throw new Error(`team ${sub} requires --members <p1,p2,...>`);
      const resolvedCwd = resolveSafeTeamCwd(flags.get('--cwd'));
      const scope = (flags.get('--scope') || 'project').trim().toLowerCase();
      const created = createTeam(
        {
          id: targetId,
          name,
          description: flags.get('--description') || '',
          ...(flags.get('--domain') ? { domain: flags.get('--domain') } : {}),
          members,
          ...(flags.get('--prompt-weight') ? { defaultPromptWeight: flags.get('--prompt-weight') } : {}),
          ...(flags.get('--spark') ? { defaultSpark: flags.get('--spark') } : {}),
          ...(flags.get('--forge') ? { defaultForge: flags.get('--forge') } : {}),
          ...(repeated.get('--add-note').length > 0 ? { notes: repeated.get('--add-note') } : {}),
        },
        {
          scope,
          cwd: resolvedCwd,
          force: sub === 'save' ? true : flags.has('--force'),
          env,
        }
      );
      const payload = {
        ok: true,
        id: created.team.id,
        name: created.team.name,
        scope: created.scope,
        path: created.path,
        team: created.team,
      };
      if (flags.has('--json')) {
        return emitBoundedTeamJson(payload, `team ${sub}`);
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `Saved team '${created.team.name}' [${created.team.id}] (${created.scope}, ${created.team.members.length} members): ${created.path}\n`,
        data: payload,
      };
    }

    if (sub === 'edit') {
      const { positional, flagOnlyArgs, repeated } = extractTeamPositional(
        subArgs,
        'team edit',
        new Set([
          '--id',
          '--name',
          '--description',
          '--domain',
          '--members',
          '--prompt-weight',
          '--spark',
          '--forge',
          '--scope',
          '--cwd',
        ]),
        new Set(['--add-member', '--remove-member', '--add-note'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'team edit',
        booleans: ['--json', '-h', '--help'],
        values: [
          '--id',
          '--name',
          '--description',
          '--domain',
          '--members',
          '--prompt-weight',
          '--spark',
          '--forge',
          '--scope',
          '--cwd',
        ],
        allowFreeTextValues: ['--name', '--description'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${teamHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) throw new Error('team edit requires <id>');
      const addMembers = repeated.get('--add-member').flatMap(splitCsvList);
      const removeMembers = repeated.get('--remove-member').flatMap(splitCsvList);
      const addNotes = repeated.get('--add-note');
      const patch = {
        ...(flags.get('--name') !== undefined ? { name: flags.get('--name') } : {}),
        ...(flags.get('--description') !== undefined ? { description: flags.get('--description') } : {}),
        ...(flags.get('--domain') !== undefined ? { domain: flags.get('--domain') } : {}),
        ...(flags.get('--members') !== undefined ? { members: splitCsvList(flags.get('--members')) } : {}),
        ...(addMembers.length > 0 ? { addMembers } : {}),
        ...(removeMembers.length > 0 ? { removeMembers } : {}),
        ...(flags.get('--prompt-weight') !== undefined ? { defaultPromptWeight: flags.get('--prompt-weight') } : {}),
        ...(flags.get('--spark') !== undefined ? { defaultSpark: flags.get('--spark') } : {}),
        ...(flags.get('--forge') !== undefined ? { defaultForge: flags.get('--forge') } : {}),
        ...(addNotes.length > 0 ? { addNotes } : {}),
      };
      if (Object.keys(patch).length === 0) {
        throw new Error(
          'team edit requires at least one edit flag (--name, --description, --domain, --members, --add-member, --remove-member, --prompt-weight, --spark, --forge, or --add-note)'
        );
      }
      const resolvedCwd = resolveSafeTeamCwd(flags.get('--cwd'));
      const saved = editTeam(targetId, patch, {
        scope: flags.get('--scope'),
        cwd: resolvedCwd,
        env,
      });
      const payload = {
        ok: true,
        id: saved.team.id,
        name: saved.team.name,
        scope: saved.scope,
        path: saved.path,
        team: saved.team,
      };
      if (flags.has('--json')) {
        return emitBoundedTeamJson(payload, 'team edit');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `Updated team '${saved.team.name}' [${saved.team.id}] (${saved.scope}, ${saved.team.members.length} members): ${saved.path}\n`,
        data: payload,
      };
    }

    if (sub === 'rename') {
      const { positional, flagOnlyArgs } = extractTeamPositional(
        subArgs,
        'team rename',
        new Set(['--to-id', '--name', '--scope', '--cwd', '--id'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'team rename',
        booleans: ['--force', '--json', '-h', '--help'],
        values: ['--to-id', '--name', '--scope', '--cwd', '--id'],
        allowFreeTextValues: ['--name'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${teamHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) throw new Error('team rename requires <id>');
      const resolvedCwd = resolveSafeTeamCwd(flags.get('--cwd'));
      const renamed = renameTeam(
        targetId,
        {
          ...(flags.get('--to-id') ? { newId: flags.get('--to-id') } : {}),
          ...(flags.get('--name') ? { newName: flags.get('--name') } : {}),
        },
        {
          scope: flags.get('--scope'),
          cwd: resolvedCwd,
          force: flags.has('--force'),
          env,
        }
      );
      if (flags.has('--json')) {
        return emitBoundedTeamJson(renamed, 'team rename');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `Renamed team '${renamed.previousId}' -> '${renamed.id}' ('${renamed.name}', scope=${renamed.scope}): ${renamed.path}\n`,
        data: renamed,
      };
    }

    if (sub === 'keep' || sub === 'promote') {
      const { positional, flagOnlyArgs } = extractTeamPositional(
        subArgs,
        'team keep',
        new Set(['--scope', '--cwd', '--id'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'team keep',
        booleans: ['--force', '--json', '-h', '--help'],
        values: ['--scope', '--cwd', '--id'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${teamHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) throw new Error('team keep requires <id>');
      const resolvedCwd = resolveSafeTeamCwd(flags.get('--cwd'));
      const toScope = (flags.get('--scope') || 'global').trim().toLowerCase();
      const promoted = promoteTeam(targetId, {
        toScope,
        cwd: resolvedCwd,
        force: flags.has('--force'),
        env,
      });
      if (flags.has('--json')) {
        return emitBoundedTeamJson(promoted, 'team keep');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `Promoted team '${promoted.id}' (${promoted.fromScope} -> ${promoted.toScope}): ${promoted.path}\n`,
        data: promoted,
      };
    }

    if (sub === 'export') {
      const { positional, flagOnlyArgs } = extractTeamPositional(
        subArgs,
        'team export',
        new Set(['--out', '--scope', '--cwd', '--id'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'team export',
        booleans: ['--json', '-h', '--help'],
        values: ['--out', '--scope', '--cwd', '--id'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${teamHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) throw new Error('team export requires <id>');
      const outFlag = flags.get('--out');
      if (outFlag !== undefined && (!outFlag.trim() || outFlag.trim().split(/[\\/]+/).includes('..'))) {
        throw new FlashmobError('PathTraversal', `Refusing invalid --out path: ${outFlag}`);
      }
      const resolvedCwd = resolveSafeTeamCwd(flags.get('--cwd'));
      const exported = exportTeam(targetId, {
        outPath: outFlag,
        scope: flags.get('--scope'),
        cwd: resolvedCwd,
        env,
      });
      if (flags.has('--json')) {
        return emitBoundedTeamJson(exported, 'team export');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: exported.outPath
          ? `Exported team '${exported.id}' (${exported.byteLength} B) -> ${exported.outPath}\n`
          : exported.markdown,
        data: exported,
      };
    }

    if (sub === 'import') {
      const { positional, flagOnlyArgs } = extractTeamPositional(
        subArgs,
        'team import',
        new Set(['--scope', '--cwd', '--file'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'team import',
        booleans: ['--force', '--json', '-h', '--help'],
        values: ['--scope', '--cwd', '--file'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${teamHelp}\n` };
      }
      const importTarget = positional || flags.get('--file');
      if (!importTarget || !importTarget.trim()) {
        throw new Error('team import requires <file> (or - for stdin)');
      }
      const resolvedCwd = resolveSafeTeamCwd(flags.get('--cwd'));
      const scope = (flags.get('--scope') || 'project').trim().toLowerCase();
      let imported;
      if (importTarget.trim() === '-') {
        const rawStdin = typeof io.stdin === 'string' ? io.stdin : readStdin();
        imported = importTeam(rawStdin, {
          fromFile: false,
          scope,
          cwd: resolvedCwd,
          force: flags.has('--force'),
          env,
        });
      } else {
        if (importTarget.trim().split(/[\\/]+/).includes('..')) {
          throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in import path: ${importTarget}`);
        }
        imported = importTeam(importTarget.trim(), {
          fromFile: true,
          scope,
          cwd: resolvedCwd,
          force: flags.has('--force'),
          env,
        });
      }
      const payload = {
        ok: true,
        id: imported.id,
        name: imported.name,
        scope: imported.scope,
        path: imported.path,
      };
      if (flags.has('--json')) {
        return emitBoundedTeamJson(payload, 'team import');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `Imported team '${imported.name}' [${imported.id}] into ${imported.scope} scope: ${imported.path}\n`,
        data: payload,
      };
    }

    if (sub === 'delete') {
      const { positional, flagOnlyArgs } = extractTeamPositional(
        subArgs,
        'team delete',
        new Set(['--scope', '--cwd', '--id'])
      );
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'team delete',
        booleans: ['--json', '-h', '--help'],
        values: ['--scope', '--cwd', '--id'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${teamHelp}\n` };
      }
      const targetId = positional || flags.get('--id');
      if (!targetId) throw new Error('team delete requires <id>');
      const scopeFlag = flags.get('--scope');
      if (!scopeFlag) throw new Error('team delete requires explicit --scope <project|global>');
      const resolvedCwd = resolveSafeTeamCwd(flags.get('--cwd'));
      const delRes = deleteTeam(targetId, { scope: scopeFlag, cwd: resolvedCwd, env });
      if (flags.has('--json')) {
        return emitBoundedTeamJson(delRes, 'team delete');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: delRes.deleted
          ? `Deleted team '${delRes.id}' from ${delRes.scope} scope.\n`
          : `Team '${delRes.id}' not present in ${delRes.scope} scope.\n`,
        data: delRes,
      };
    }

    if (sub === 'menu' || sub === 'manage') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'team menu',
        booleans: ['-h', '--help'],
        values: ['--cwd'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${teamHelp}\n` };
      }
      const resolvedCwd = resolveSafeTeamCwd(flags.get('--cwd'));
      const { runInteractiveMenu } = loadCliMenu();
      return {
        ok: true,
        exitCode: 0,
        asyncTask: () =>
          runInteractiveMenu({
            section: 'teams',
            cwd: resolvedCwd,
            env,
            input: io.input,
            output: io.output,
          }),
      };
    }

    throw new Error(`Unknown team subcommand "${sub}".\n${teamHelp}`);
  }

  if (cmd === 'menu' || cmd === 'manage') {
    const menuHelp = [
      'Usage:',
      '  crew-flashmob menu [--section main|teams|agents] [--cwd <dir>] [--slug <slug>]',
      '  crew-flashmob manage [--section main|teams|agents] [--cwd <dir>] [--slug <slug>]',
    ].join('\n');
    const flags = parseCommandFlags(args, {
      commandName: cmd,
      booleans: ['-h', '--help'],
      values: ['--section', '--cwd', '--slug'],
    });
    if (flags.has('-h') || flags.has('--help')) {
      return { ok: true, exitCode: 0, stdout: `${menuHelp}\n` };
    }
    const cwdFlag = flags.get('--cwd');
    if (typeof cwdFlag === 'string' && cwdFlag.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${cwdFlag}`);
    }
    const { resolvedCwd } = resolveCommandCwd(cwdFlag, io.cwd, env);
    const rawSection = (flags.get('--section') || 'main').trim().toLowerCase();
    if (!['main', 'teams', 'team', 'agents', 'agent'].includes(rawSection)) {
      throw new Error(`Invalid --section "${rawSection}": expected main, teams, or agents`);
    }
    const { runInteractiveMenu } = loadCliMenu();
    return {
      ok: true,
      exitCode: 0,
      asyncTask: () =>
        runInteractiveMenu({
          section: rawSection,
          cwd: resolvedCwd,
          slug: flags.get('--slug'),
          env,
          input: io.input,
          output: io.output,
        }),
    };
  }

  if (cmd === 'feedback') {
    const feedbackHelp = [
      'Usage:',
      '  crew-flashmob feedback status [--cwd <dir>] [--slug <slug>] [--enclave] [--json]',
      '  crew-flashmob feedback nominate <id> [--include-template] [--mark-nominated] [--cwd <dir>] [--slug <slug>] [--json]',
    ].join('\n');
    const sub = args[0] && !args[0].startsWith('-') ? args[0].toLowerCase() : '';
    const subArgs = sub ? args.slice(1) : args;
    if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
      if (!sub && args.length > 0 && args[0] !== '-h' && args[0] !== '--help') {
        throw new Error(`Unknown flag or missing subcommand for feedback: ${args[0]}\n${feedbackHelp}`);
      }
      return { ok: true, exitCode: 0, stdout: `${feedbackHelp}\n` };
    }

    const {
      MAX_FORGE_OUTPUT_BYTES,
      buildDomainNomination,
      getFeedbackStatus,
      capFeedbackOutput,
    } = loadCommunityFeedback();

    const resolveSafeFeedbackCwd = (rawCwdFlag) => {
      if (rawCwdFlag === undefined || rawCwdFlag === null) {
        return path.resolve(io.cwd || process.cwd());
      }
      if (typeof rawCwdFlag !== 'string' || !rawCwdFlag.trim()) {
        throw new Error('Invalid --cwd: expected non-empty directory path');
      }
      if (rawCwdFlag.trim().split(/[\\/]+/).includes('..')) {
        throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --cwd: ${rawCwdFlag}`);
      }
      return path.resolve(io.cwd || process.cwd(), rawCwdFlag.trim());
    };

    const emitBoundedFeedbackJson = (payload, label) => {
      const capped = capFeedbackOutput(payload, MAX_FORGE_OUTPUT_BYTES - 1);
      const jsonStdout = `${JSON.stringify(capped)}\n`;
      if (Buffer.byteLength(jsonStdout, 'utf8') > MAX_FORGE_OUTPUT_BYTES) {
        throw new Error(`${label} JSON exceeds ${MAX_FORGE_OUTPUT_BYTES} byte stdout limit`);
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: jsonStdout,
        data: capped,
      };
    };

    if (sub === 'status') {
      const flags = parseCommandFlags(subArgs, {
        commandName: 'feedback status',
        booleans: ['--json', '--enclave', '-h', '--help'],
        values: ['--cwd', '--slug', '--config-dir'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${feedbackHelp}\n` };
      }
      const configDirFlag = flags.get('--config-dir');
      if (configDirFlag !== undefined && (!configDirFlag.trim() || configDirFlag.trim().split(/[\\/]+/).includes('..'))) {
        throw new FlashmobError('PathTraversal', 'Invalid --config-dir path');
      }
      const resolvedCwd = resolveSafeFeedbackCwd(flags.get('--cwd'));
      const statusRes = getFeedbackStatus({
        cwd: resolvedCwd,
        slug: flags.get('--slug'),
        configDir: configDirFlag,
        enclave: flags.has('--enclave'),
        env,
      });
      if (flags.has('--json')) {
        return emitBoundedFeedbackJson(statusRes, 'feedback status');
      }
      const cands = statusRes.nominationCandidates || [];
      const lines = [
        `Crew Feedback & Domain Nominations (sharing=${statusRes.sharing.enabled ? 'ON' : 'OFF'}, customAgents=${statusRes.customAgentCount}, candidates=${cands.length})`,
      ];
      if (cands.length === 0) {
        lines.push('  No kept forged agents have reached reused >= 2 yet.');
      } else {
        for (const c of cands) {
          lines.push(
            `  - ${c.id} (${c.domain} · ${c.archetype}, scope=${c.scope}, reused=${c.reused}, runs=${c.runs}) -> ${c.nominateCommand}`
          );
        }
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `${lines.join('\n')}\n`,
        data: statusRes,
      };
    }

    if (sub === 'nominate') {
      const valueFlagsSet = new Set(['--cwd', '--slug', '--config-dir', '--id']);
      const positionals = [];
      const flagOnlyArgs = [];
      for (let i = 0; i < subArgs.length; i += 1) {
        const tok = subArgs[i];
        if (typeof tok === 'string' && tok.startsWith('-')) {
          flagOnlyArgs.push(tok);
          if (!tok.includes('=') && valueFlagsSet.has(tok) && i + 1 < subArgs.length) {
            flagOnlyArgs.push(subArgs[i + 1]);
            i += 1;
          }
        } else {
          positionals.push(tok);
        }
      }
      if (positionals.length > 1) {
        throw new Error(`Unexpected extra positional argument for feedback nominate: ${positionals[1]}`);
      }
      const flags = parseCommandFlags(flagOnlyArgs, {
        commandName: 'feedback nominate',
        booleans: ['--include-template', '--mark-nominated', '--json', '-h', '--help'],
        values: ['--cwd', '--slug', '--config-dir', '--id'],
      });
      if (flags.has('-h') || flags.has('--help')) {
        return { ok: true, exitCode: 0, stdout: `${feedbackHelp}\n` };
      }
      const targetId = positionals[0] !== undefined ? positionals[0] : flags.get('--id');
      if (!targetId || typeof targetId !== 'string' || !targetId.trim()) {
        throw new Error('feedback nominate requires <id>');
      }
      const configDirFlag = flags.get('--config-dir');
      if (configDirFlag !== undefined && (!configDirFlag.trim() || configDirFlag.trim().split(/[\\/]+/).includes('..'))) {
        throw new FlashmobError('PathTraversal', 'Invalid --config-dir path');
      }
      const resolvedCwd = resolveSafeFeedbackCwd(flags.get('--cwd'));
      const nomination = buildDomainNomination({
        agentId: targetId.trim(),
        includeTemplate: flags.has('--include-template'),
        recordNomination: flags.has('--mark-nominated'),
        cwd: resolvedCwd,
        slug: flags.get('--slug'),
        configDir: configDirFlag,
        env,
      });
      if (flags.has('--json')) {
        return emitBoundedFeedbackJson(nomination, 'feedback nominate');
      }
      return {
        ok: true,
        exitCode: 0,
        stdout: `${nomination.markdown}\n\nSubmit Nomination URL:\n${nomination.issueUrl}\n`,
        data: nomination,
      };
    }

    throw new Error(`Unknown feedback subcommand "${sub}".\n${feedbackHelp}`);
  }

  throw new Error(`Unknown command: ${cmd}`);
}

if (require.main === module) {
  try {
    const res = runCli(process.argv.slice(2));
    if (res && res.stdout) {
      process.stdout.write(res.stdout);
    }
    if (res && typeof res.asyncTask === 'function') {
      Promise.resolve(res.asyncTask())
        .then((asyncRes) => {
          if (asyncRes && asyncRes.stdout) {
            process.stdout.write(asyncRes.stdout);
          }
          if (asyncRes && (asyncRes.ok === false || (typeof asyncRes.exitCode === 'number' && asyncRes.exitCode !== 0))) {
            process.exit(typeof asyncRes.exitCode === 'number' && asyncRes.exitCode !== 0 ? asyncRes.exitCode : 1);
          }
        })
        .catch((err) => {
          process.stderr.write(`Error: ${err && err.message ? err.message : String(err)}\n`);
          process.exit(1);
        });
    } else if (res && res.serveConfig) {
      const { createCrewHqServer } = loadHqServer();
      const srv = createCrewHqServer(res.serveConfig);
      srv
        .listen(res.serveConfig.port || 0)
        .then((info) => {
          process.stdout.write(`  Live HQ Server : ${info.url} (loopback-only · Ctrl+C to stop)\n`);
          const shutdown = () => {
            srv.close().finally(() => process.exit(0));
          };
          process.on('SIGINT', shutdown);
          process.on('SIGTERM', shutdown);
        })
        .catch((err) => {
          process.stderr.write(`Error starting live HQ server: ${err.message}\n`);
          process.exit(1);
        });
    } else if (res && (res.ok === false || (typeof res.exitCode === 'number' && res.exitCode !== 0))) {
      process.exit(typeof res.exitCode === 'number' && res.exitCode !== 0 ? res.exitCode : 1);
    }
  } catch (err) {
    const codeTag = err instanceof FlashmobError && err.code ? `[${err.code}] ` : '';
    process.stderr.write(`Error: ${codeTag}${err.message}\n`);
    process.exit(1);
  }
}

module.exports = {
  MAX_STDIN_BYTES,
  MAX_BOARD_BYTES,
  runCli,
  formatAuditPlanHuman,
  formatAggregateReportHuman,
  readStdinBounded,
  parseCommandFlags,
  detectInstalledPersonas,
  discoverActiveBoards,
  assertNoSymlinkChain: (targetPath, stopDir = null) =>
    assertNoAncestorSymlinks(targetPath, 'path', stopDir),
  writeFileAtomicNoFollow: (filePath, content) =>
    writeAtomicNoFollow(filePath, content, 'file', 0o600),
};
