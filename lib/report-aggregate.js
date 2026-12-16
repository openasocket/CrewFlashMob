'use strict';
/**
 * Zero-dependency Full-Crew Audit Planner & Deterministic Report Aggregator.
 *
 * Orchestrates multi-wave read-only full-Crew audits (batching up to 15 worker
 * lanes into parity-locked `<= 8`-slice waves via `lib/flashmob.js`), parses
 * structured findings from one or more `.crew/flashmob/<name>/board.md` files,
 * attributes every finding to its verified source Crew persona(s), deduplicates
 * multi-agent corroboration, groups findings into 4 executive buckets, and maps
 * technical/product findings onto organizational business risks.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const {
  LANE_SPECS,
  OFFICIAL_HANDLES,
  BUILT_WITH_CREW_BADGE_MD,
  appendBoardPost,
  collectFlashmobRequestPersonas,
  collectFlashmobRequestSkills,
  parseBoard,
  planFlashmob,
  normalizePath,
  slugOk,
} = require('./flashmob');
const {
  detectRuntimeHarness,
  DEFAULT_AGENT_TURN_LIMITS,
  computeWorkAnchoredTurnBudget,
} = require('./harness');
const { createUserStyleResolver } = require('./user-style');
const { resolvePersonaSkillPaths, resolvePersonaPluginDirs } = require('./crew-infra');
const {
  COVERAGE_FORMAT_TEMPLATE,
  DEFAULT_LARGE_FILE_SPLIT_BYTES,
  DEFAULT_LOW_COVERAGE_THRESHOLD_PCT,
  scanAuditTargetFiles,
  loadTrustBoundaryFiles,
  buildCoverageShards,
  parseCoverageEntries,
  computeCoverageSummary,
  isFileLocationCovered,
  reconcileAuditInventories,
  evaluateCompleteAuditGate,
} = require('./audit-coverage');
const {
  buildAssignmentId,
  computeExecutionAccounting,
} = require('./execution-accounting');
const {
  resolveEffectiveCodexConfig,
  discoverHostCapabilities,
} = require('./host-capabilities');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  getHomeDir,
} = require('./fs-safe');
const {
  parseClaimsLedger,
  summarizeParsedClaims,
  summarizeClaimsLedger,
} = require('./claim-ledger');
const {
  ACTIVATION_MULTIPLIERS,
  ACTIVATION_RANK,
  SENSITIVITY_MULTIPLIERS,
  normalizeActivationState,
  normalizeSensitivityLevel,
  parseFindingLocationLinear,
  analyzeApplicationProfile,
  classifyFindingActivation,
  classifyFindingSensitivity,
} = require('./readiness-context');

const SCHEMA_VERSION = 1;
const CREW_WINS_SCHEMA = 'crew.verifiable-wins.v1';
const MAX_WAVE_SLICES = 8;
const MAX_REPORT_OUTPUT_BYTES = 8192;
const MAX_BOARD_BYTES = 2 * 1024 * 1024;
const MAX_GRAPH_BYTES = 8 * 1024 * 1024;
const MAX_BASELINE_BYTES = 8 * 1024 * 1024;
const MAX_BASELINE_FILES = 64;
const MAX_BASELINE_BRIEF_ITEMS = 120;
const MAX_BASELINE_BRIEF_BYTES = 24 * 1024;
const MAX_BASELINE_CHECKS_PER_POST = 1000;
const MAX_FINDINGS_PER_BOARD = 500;
const MAX_TOTAL_FINDINGS = 1000;
const BASELINE_VERIFIER_HANDLE = 'baseline-verifier';
const CREW_GRAPH_REL_PATH = path.join('.crew', 'graph.json');
const PROPELLER_GRAPH_REL_PATH = path.join('.propellerhead-graph', 'graph.json');
const RUSTYGRAPHIFY_REL_PATH = path.join('rustygraphify-out', 'graph.json');

const SEVERITY_ORDER = Object.freeze(['critical', 'high', 'medium', 'low']);
const SEVERITY_RANK = Object.freeze({ critical: 0, high: 1, medium: 2, low: 3 });
const SEVERITY_WEIGHT = Object.freeze({ critical: 25, high: 14, medium: 6, low: 2 });
const SEVERITY_TIER = Object.freeze({ low: 1, medium: 2, high: 3, critical: 4 });

const READINESS_SCORING_MODEL = 'contextual-risk-v2';
const CONTEXTUAL_SEVERITY_WEIGHT = Object.freeze({ critical: 22, high: 12, medium: 5, low: 1.5 });
const CONTEXTUAL_IMPACT_MULTIPLIER = Object.freeze({ critical: 1.35, high: 1.1, medium: 0.75, low: 0.4 });
const CONTEXTUAL_LIKELIHOOD_MULTIPLIER = Object.freeze({ high: 1.15, medium: 0.85, low: 0.45 });
const CONTEXTUAL_EVIDENCE_MULTIPLIER = Object.freeze({
  confirmed: 1.1,
  corroborated: 1.1,
  stage0_backed: 1.0,
  single_unverified: 0.85,
  disputed: 0.45,
  false_positive: 0.0,
});
const CONTEXTUAL_PATTERN_REPEAT_MULTIPLIER = 0.25;
const CONTEXTUAL_TAIL_RANK_DECAY = 0.06;
const CONTEXTUAL_LEAD_FINDING_SLOTS = 4;
const CONTEXTUAL_AREA_DECAY_BASE = 65;
const CONTEXTUAL_GLOBAL_DECAY_BASE = 140;
const CONTEXTUAL_HILL_EXPONENT = 1.15;
const GRADE_CEILING_TWO_PLUS_CRITICAL = 34;
const GRADE_CEILING_ONE_CRITICAL = 49;
const GRADE_CEILING_ONE_PLUS_HIGH = 74;

const LIKELIHOOD_ORDER = Object.freeze(['high', 'medium', 'low']);
const LIKELIHOOD_WEIGHT = Object.freeze({ high: 3, medium: 2, low: 1 });
const LIKELIHOOD_PROB = Object.freeze({ low: 0.25, medium: 0.55, high: 0.85 });
const LIKELIHOOD_ELEV_OFFSET = Object.freeze({ low: -0.22, medium: 0, high: 0.22 });

const IMPACT_ORDER = Object.freeze(['critical', 'high', 'medium', 'low']);
const IMPACT_WEIGHT = Object.freeze({ critical: 4, high: 3, medium: 2, low: 1 });
const IMPACT_TIER_INDEX = Object.freeze({ low: 0, medium: 1, high: 2, critical: 3 });

const SENSITIVITY_RANK = Object.freeze({
  none: 0,
  internal: 1,
  sensitive: 2,
  regulated: 3,
});

const PERSONA_SHORT_CODES = Object.freeze({
  tinfoil: 'TF',
  cipherpunk: 'CP',
  edgelord: 'EL',
  redline: 'RL',
  propellerhead: 'PH',
  neckbeard: 'NB',
  infrasmith: 'IS',
  measureup: 'MU',
  hipster: 'HP',
  userchamp: 'UC',
  rainmaker: 'RM',
  pacemaker: 'PM',
  storyteller: 'ST',
  cloutchaser: 'CC',
  dealmaker: 'DM',
  headhoncho: 'HH',
});

const POLAR_RISK_AXES = Object.freeze(['breach', 'outage', 'churn', 'revenue', 'compliance']);

/**
 * 4 Executive Finding Buckets spanning all 15 Crew worker lanes.
 */
const EXECUTIVE_BUCKETS = Object.freeze([
  Object.freeze({
    id: 'security',
    label: 'Security & Compliance',
    shortLabel: 'Security',
    description: 'AppSec vulnerabilities, cryptography, adversarial abuse paths, privacy & legal/license compliance.',
    defaultOrgRisk: 'breach',
    lanes: Object.freeze(['appsec', 'crypto', 'audit', 'policy']),
    personas: Object.freeze(['tinfoil', 'cipherpunk', 'edgelord', 'redline']),
    colorLight: '#B91C1C',
    colorDark: '#F87171',
  }),
  Object.freeze({
    id: 'scalability',
    label: 'Scalability & Architecture',
    shortLabel: 'Scalability',
    description: 'System boundaries, performance bottlenecks, reliability, infrastructure, and operational metrics.',
    defaultOrgRisk: 'outage',
    lanes: Object.freeze(['decompose', 'implement', 'infra', 'metrics']),
    personas: Object.freeze(['propellerhead', 'neckbeard', 'infrasmith', 'measureup']),
    colorLight: '#1D4ED8',
    colorDark: '#60A5FA',
  }),
  Object.freeze({
    id: 'usability',
    label: 'Usability & Experience',
    shortLabel: 'Usability',
    description: 'UI/UX clarity, accessibility, multi-theme polish, onboarding friction, and customer supportability.',
    defaultOrgRisk: 'churn',
    lanes: Object.freeze(['experience', 'support']),
    personas: Object.freeze(['hipster', 'userchamp']),
    colorLight: '#C84B31',
    colorDark: '#F59E0B',
  }),
  Object.freeze({
    id: 'product',
    label: 'Product Value & Delivery',
    shortLabel: 'Product',
    description: 'Business leverage, roadmap delivery risk, product narrative, growth positioning, and sales readiness.',
    defaultOrgRisk: 'revenue',
    lanes: Object.freeze(['value', 'progress', 'narrative', 'growth', 'sales']),
    personas: Object.freeze(['rainmaker', 'pacemaker', 'storyteller', 'cloutchaser', 'dealmaker']),
    colorLight: '#1F7A53',
    colorDark: '#34D399',
  }),
]);

const BUCKET_BY_ID = Object.freeze(
  Object.fromEntries(EXECUTIVE_BUCKETS.map((b) => [b.id, b]))
);

const LANE_TO_BUCKET = Object.freeze(
  Object.fromEntries(
    EXECUTIVE_BUCKETS.flatMap((b) => b.lanes.map((lane) => [lane, b.id]))
  )
);

const PERSONA_TO_BUCKET = Object.freeze(
  Object.fromEntries(
    EXECUTIVE_BUCKETS.flatMap((b) => b.personas.map((p) => [p, b.id]))
  )
);

const PERSONA_TO_LANE = Object.freeze(
  Object.fromEntries(
    Object.entries(LANE_SPECS).map(([lane, spec]) => [spec.persona, lane])
  )
);

/**
 * 5 Organizational / Application Business Risk Categories for Executive Visuals.
 */
const ORG_RISK_CATEGORIES = Object.freeze([
  Object.freeze({
    id: 'breach',
    label: 'Data Breach & Security',
    shortLabel: 'Breach Risk',
    businessImpact: 'Unauthorized access, credential/data exposure, or exploitable attack surface.',
    defaultBucket: 'security',
  }),
  Object.freeze({
    id: 'compliance',
    label: 'Regulatory & Legal',
    shortLabel: 'Compliance',
    businessImpact: 'Privacy policy mismatch, licensing violation, or regulatory/audit exposure.',
    defaultBucket: 'security',
  }),
  Object.freeze({
    id: 'outage',
    label: 'Outage & Scale Ceiling',
    shortLabel: 'Outage / Scale',
    businessImpact: 'Service downtime, CPU/memory exhaustion, concurrency failures, or deployment fragility.',
    defaultBucket: 'scalability',
  }),
  Object.freeze({
    id: 'churn',
    label: 'User Churn & UX Friction',
    shortLabel: 'UX / Churn',
    businessImpact: 'Drop-off, accessibility gaps, confusing workflows, or escalating support ticket volume.',
    defaultBucket: 'usability',
  }),
  Object.freeze({
    id: 'revenue',
    label: 'Revenue & Delivery Slip',
    shortLabel: 'Revenue / Delivery',
    businessImpact: 'Missed business leverage, weak positioning, sales blockers, or schedule slippage.',
    defaultBucket: 'product',
  }),
]);

const ORG_RISK_BY_ID = Object.freeze(
  Object.fromEntries(ORG_RISK_CATEGORIES.map((r) => [r.id, r]))
);

const FINDING_FORMAT_TEMPLATE =
  'FINDING | severity=critical|high|medium|low | bucket=security|scalability|usability|product | likelihood=high|medium|low | impact=critical|high|medium|low | risk=breach|compliance|outage|churn|revenue | activation=default|conditional|opt_in|non_runtime | sensitivity=regulated|sensitive|internal|none | title=<short title> | location=<file/area> | evidence=<observed proof> | recommendation=<actionable fix>';

const BASELINE_CHECK_FORMAT_TEMPLATE =
  'BASELINE_CHECK | id=<BASE-###> | status=persisting|fixed|unable_to_verify | location=<path:lines> | evidence=<proof>';

const TURN_CAP_HIT_FORMAT_TEMPLATE =
  'TURN_CAP_HIT | handle=<handle> | turns=<n> | limit=<maxTurns> | remaining=<unread files or next step>';

function resolveAuditMemberTurnBudget(assignment, explicitMaxTurns = null, jobVolume = null, extra = {}) {
  const jobBytes = Number(jobVolume && jobVolume.totalJobBytes) || 0;
  const jobFilesCount = Number(jobVolume && jobVolume.totalJobFiles) || 0;
  const jobFiles = Array.isArray(jobVolume && jobVolume.files) ? jobVolume.files : [];
  if (assignment && typeof assignment === 'object') {
    const shardBytes = Number(assignment.shardBytes || assignment.totalBytes || 0);
    const files = Array.isArray(assignment.relPaths) && assignment.relPaths.length > 0
      ? assignment.relPaths
      : Array.isArray(assignment.files) && assignment.files.length > 0
        ? assignment.files
        : Array.isArray(assignment.targets)
          ? assignment.targets.map((t) => String(t).split(':')[0])
          : jobFiles;
    const fileCount =
      Number(assignment.targetCount || 0) ||
      (Array.isArray(assignment.relPaths) ? assignment.relPaths.length : 0) ||
      (Array.isArray(assignment.files) ? assignment.files.length : 0) ||
      Number(assignment.fileCount || 0);
    const hasTrustBoundary = Boolean(
      assignment.trustBoundary ||
      Number(assignment.trustBoundaryBytes || 0) > 0 ||
      (Array.isArray(assignment.requiredFullReadTargets) && assignment.requiredFullReadTargets.length > 0)
    );
    return computeWorkAnchoredTurnBudget({
      role: extra.role || 'audit',
      bytes: shardBytes > 0 ? shardBytes : jobBytes,
      fileCount: fileCount > 0 ? fileCount : jobFilesCount,
      totalJobBytes: Math.max(shardBytes, jobBytes),
      totalJobFiles: Math.max(fileCount, jobFilesCount),
      files,
      jobFiles,
      corpusKind: extra.corpusKind || null,
      hasTrustBoundary,
      findingCount: extra.findingCount || 0,
      explicitMaxTurns,
    });
  }
  return computeWorkAnchoredTurnBudget({
    role: extra.role || 'audit',
    bytes: extra.bytes ?? jobBytes,
    fileCount: extra.fileCount ?? jobFilesCount,
    totalJobBytes: jobBytes,
    totalJobFiles: jobFilesCount,
    files: jobFiles,
    jobFiles,
    corpusKind: extra.corpusKind || null,
    hasTrustBoundary: Boolean(extra.hasTrustBoundary || (jobVolume && jobVolume.hasTrustBoundary)),
    findingCount: extra.findingCount || 0,
    explicitMaxTurns,
  });
}

function resolveAuditMemberMaxTurns(assignment, explicitMaxTurns = null, jobVolume = null, extra = {}) {
  return resolveAuditMemberTurnBudget(assignment, explicitMaxTurns, jobVolume, extra).recommendedMaxTurns;
}

function parseTurnCapAlertsFromBoard(rawBoard, sourcePath = null) {
  const alerts = [];
  if (typeof rawBoard !== 'string' || !rawBoard) return alerts;
  let parsed;
  try {
    parsed = parseBoard(rawBoard);
  } catch {
    return alerts;
  }
  const seen = new Set();
  const TURN_CAP_PHRASES = [
    'error_max_turns',
    'reached max turns',
    'reached the maximum number of turns',
    'max_turns exceeded',
    'max turns exceeded',
    'hit turn limit',
    'hit its turn limit',
    'turn cap reached',
    'turn limit reached',
    'stopped at max turns',
  ];
  for (const post of parsed.posts || []) {
    const body = String(post.body || '');
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('TURN_CAP_HIT') && line.includes('|')) {
        const kv = {};
        for (const part of line.split('|').slice(1)) {
          const eq = part.indexOf('=');
          if (eq <= 0) continue;
          const k = part.slice(0, eq).trim().toLowerCase();
          const v = part.slice(eq + 1).trim();
          if (k) kv[k] = v;
        }
        const handle = sanitizeText(kv.handle || post.from || 'unknown', 64);
        const turns = /^\d+$/.test(String(kv.turns || '')) ? Number(kv.turns) : null;
        const limit = /^\d+$/.test(String(kv.limit || '')) ? Number(kv.limit) : null;
        const remaining = sanitizeText(kv.remaining || '', 180) || null;
        const key = `${parsed.flashmob}|${handle}|${post.number}|structured`;
        if (!seen.has(key)) {
          seen.add(key);
          alerts.push({
            flashmob: parsed.flashmob,
            boardPath: sourcePath,
            postNumber: post.number,
            handle,
            turns,
            limit,
            remaining,
            message: `Agent @${handle} hit turn cap${limit ? ` (${turns ?? limit}/${limit} turns)` : ''}${remaining ? ` — remaining: ${remaining}` : ''}`,
          });
        }
        continue;
      }
      const lower = line.toLowerCase();
      if (TURN_CAP_PHRASES.some((phrase) => lower.includes(phrase))) {
        const handle = sanitizeText(post.from || 'unknown', 64);
        const key = `${parsed.flashmob}|${handle}|${post.number}|heuristic`;
        if (!seen.has(key)) {
          seen.add(key);
          alerts.push({
            flashmob: parsed.flashmob,
            boardPath: sourcePath,
            postNumber: post.number,
            handle,
            turns: null,
            limit: null,
            remaining: null,
            message: sanitizeText(`Agent @${handle} reported turn-cap exhaustion: ${line}`, 220),
          });
        }
      }
    }
  }
  return alerts;
}

const DISPLAY_NAME_TO_PERSONA_ID = Object.freeze(
  Object.fromEntries(Object.entries(OFFICIAL_HANDLES).map(([id, display]) => [display.toLowerCase(), id]))
);

const DEFAULT_MAX_SHARD_KB = 256;
const MAX_ALLOWED_SHARD_KB = 16384;
const MAX_FLASHMOB_SLICE_OWNS = 32;
const MAX_BRIEF_SHARD_TARGETS_PREVIEW = 40;
const MAX_UNTRUNCATED_MANIFEST_FILES = 600;
const MAX_SHARD_TARGET_LABEL_ITEMS = 8;

const AUDIT_COVERAGE_FLOOR_INSTRUCTION =
  'Read every assigned trust-boundary file/range in full before concluding; record all read and skipped files with COVERAGE lines.';

const PROVISIONAL_POSTURE_TAG = 'PROVISIONAL (LOW COVERAGE)';

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sanitizeText(raw, maxLen = 220) {
  const str = String(raw ?? '').trim();
  let cleaned = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      cleaned += ' ';
    } else {
      cleaned += str[i];
    }
    if (cleaned.length > maxLen + 8) break;
  }
  const collapsed = cleaned.replace(/[ \t]+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

function normalizeSeverity(raw, fallback = 'medium') {
  const norm = String(raw || '').trim().toLowerCase();
  if (norm === 'crit' || norm === 'p0' || norm === 'sev0' || norm === 'sev1') return 'critical';
  if (norm === 'p1' || norm === 'sev2' || norm === 'major') return 'high';
  if (norm === 'med' || norm === 'moderate' || norm === 'p2' || norm === 'sev3') return 'medium';
  if (norm === 'minor' || norm === 'info' || norm === 'informational' || norm === 'p3' || norm === 'sev4') return 'low';
  return SEVERITY_ORDER.includes(norm) ? norm : fallback;
}

function normalizeLikelihood(raw, severity) {
  const norm = String(raw || '').trim().toLowerCase();
  if (LIKELIHOOD_ORDER.includes(norm)) return norm;
  if (norm === 'certain' || norm === 'likely') return 'high';
  if (norm === 'possible' || norm === 'moderate') return 'medium';
  if (norm === 'unlikely' || norm === 'rare') return 'low';
  if (severity === 'critical') return 'high';
  if (severity === 'high') return 'medium';
  if (severity === 'low') return 'low';
  return 'medium';
}

function normalizeImpact(raw, severity) {
  const norm = String(raw || '').trim().toLowerCase();
  if (IMPACT_ORDER.includes(norm)) return norm;
  if (norm === 'severe' || norm === 'catastrophic') return 'critical';
  if (norm === 'major') return 'high';
  if (norm === 'moderate') return 'medium';
  if (norm === 'minor') return 'low';
  return severity;
}

function resolvePersonaFromHandle(rawHandle) {
  const handle = String(rawHandle || '').trim().toLowerCase();
  if (!handle) {
    return { handle: 'unknown', personaId: null, displayName: 'Unknown' };
  }
  if (Object.prototype.hasOwnProperty.call(OFFICIAL_HANDLES, handle)) {
    return { handle, personaId: handle, displayName: OFFICIAL_HANDLES[handle] };
  }
  // Match `<persona>-...` (e.g. `tinfoil-audit`, `neckbeard-reviewer`, `audit-tinfoil`)
  const parts = handle.split('-').filter(Boolean);
  for (const part of parts) {
    if (Object.prototype.hasOwnProperty.call(OFFICIAL_HANDLES, part)) {
      return { handle, personaId: part, displayName: OFFICIAL_HANDLES[part] };
    }
  }
  // Match lane name prefix (e.g. `security-audit`, `appsec-scan`)
  for (const part of parts) {
    if (Object.prototype.hasOwnProperty.call(LANE_SPECS, part)) {
      const pId = LANE_SPECS[part].persona;
      return { handle, personaId: pId, displayName: OFFICIAL_HANDLES[pId] || pId };
    }
  }
  return { handle, personaId: null, displayName: handle };
}

function normalizeBucket(rawBucket, personaId) {
  const norm = String(rawBucket || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(BUCKET_BY_ID, norm)) return norm;
  if (norm === 'sec' || norm === 'appsec' || norm === 'crypto' || norm === 'compliance' || norm === 'privacy' || norm === 'policy' || norm === 'legal' || norm === 'audit') {
    return 'security';
  }
  if (norm === 'scale' || norm === 'perf' || norm === 'performance' || norm === 'architecture' || norm === 'arch' || norm === 'reliability' || norm === 'ops' || norm === 'infra' || norm === 'code' || norm === 'engineering' || norm === 'metrics') {
    return 'scalability';
  }
  if (norm === 'ux' || norm === 'ui' || norm === 'experience' || norm === 'design' || norm === 'a11y' || norm === 'accessibility' || norm === 'support' || norm === 'dx') {
    return 'usability';
  }
  if (norm === 'value' || norm === 'business' || norm === 'gtm' || norm === 'growth' || norm === 'sales' || norm === 'narrative' || norm === 'delivery' || norm === 'roadmap' || norm === 'progress') {
    return 'product';
  }
  if (personaId && Object.prototype.hasOwnProperty.call(PERSONA_TO_BUCKET, personaId)) {
    return PERSONA_TO_BUCKET[personaId];
  }
  return 'scalability';
}

function normalizeOrgRisk(rawRisk, bucketId, personaId) {
  const norm = String(rawRisk || '').trim().toLowerCase();
  if (Object.prototype.hasOwnProperty.call(ORG_RISK_BY_ID, norm)) return norm;
  if (norm.includes('breach') || norm.includes('sec') || norm.includes('leak') || norm.includes('exploit') || norm.includes('crypto')) {
    return 'breach';
  }
  if (norm.includes('comply') || norm.includes('compliance') || norm.includes('legal') || norm.includes('license') || norm.includes('privacy') || norm.includes('regulat')) {
    return 'compliance';
  }
  if (norm.includes('outage') || norm.includes('scale') || norm.includes('perf') || norm.includes('crash') || norm.includes('avail') || norm.includes('downtime') || norm.includes('hang')) {
    return 'outage';
  }
  if (norm.includes('churn') || norm.includes('ux') || norm.includes('usab') || norm.includes('support') || norm.includes('a11y') || norm.includes('friction')) {
    return 'churn';
  }
  if (norm.includes('rev') || norm.includes('sales') || norm.includes('growth') || norm.includes('deliver') || norm.includes('slip') || norm.includes('product')) {
    return 'revenue';
  }
  if (personaId === 'redline') return 'compliance';
  const bucket = BUCKET_BY_ID[bucketId];
  return bucket ? bucket.defaultOrgRisk : 'outage';
}

function sanitizeBriefInlineText(raw) {
  const str = String(raw ?? '');
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      out += ' ';
    } else {
      out += str[i];
    }
  }
  while (out.includes('<!--')) {
    out = out.split('<!--').join('< !--');
  }
  return out.trim();
}

function formatBriefTargetList(targets, maxItems = MAX_BRIEF_SHARD_TARGETS_PREVIEW) {
  if (!Array.isArray(targets) || targets.length === 0) return 'none';
  const shown = targets.slice(0, maxItems).map((t) => sanitizeBriefInlineText(t)).filter(Boolean);
  if (shown.length === 0) return 'none';
  if (targets.length > maxItems) {
    return `${shown.join(', ')} (+${targets.length - maxItems} more in coverageManifest)`;
  }
  return shown.join(', ');
}

function boundManifestTargetArray(targets, requiredTargets, cap) {
  if (!Array.isArray(targets)) return { items: [], truncated: false, totalCount: 0 };
  if (!Number.isFinite(cap) || targets.length <= cap) {
    return { items: [...targets], truncated: false, totalCount: targets.length };
  }
  const reqSet = new Set(Array.isArray(requiredTargets) ? requiredTargets : []);
  const prioritized = [];
  for (const t of targets) {
    if (reqSet.has(t)) prioritized.push(t);
  }
  for (const t of targets) {
    if (prioritized.length >= cap) break;
    if (!reqSet.has(t)) prioritized.push(t);
  }
  return {
    items: prioritized.slice(0, Math.max(cap, reqSet.size > 200 ? 200 : reqSet.size)),
    truncated: true,
    totalCount: targets.length,
  };
}

function resolveMaxShardKbOption(rawVal, flagLabel = 'maxShardKb') {
  if (rawVal === undefined || rawVal === null) return DEFAULT_MAX_SHARD_KB;
  if (typeof rawVal === 'boolean' || typeof rawVal === 'object') {
    throw new Error(`Invalid ${flagLabel} '${String(rawVal)}': expected number between 0.5 and ${MAX_ALLOWED_SHARD_KB}`);
  }
  const trimmed = String(rawVal).trim();
  if (!trimmed) {
    throw new Error(`Invalid ${flagLabel} '${String(rawVal)}': expected number between 0.5 and ${MAX_ALLOWED_SHARD_KB}`);
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > MAX_ALLOWED_SHARD_KB) {
    throw new Error(`Invalid ${flagLabel} '${trimmed}': expected number between 0.5 and ${MAX_ALLOWED_SHARD_KB}`);
  }
  return parsed;
}

function deriveFlashmobSafeOwns(rawRelPaths, fallbackOwns) {
  const seen = new Set();
  let safeList = [];

  for (const raw of Array.isArray(rawRelPaths) ? rawRelPaths : []) {
    if (typeof raw !== 'string') continue;
    let candidate = normalizePath(raw);
    if (!candidate) {
      let cur = raw.trim().split('\\').join('/');
      while (cur.includes('/')) {
        const idx = cur.lastIndexOf('/');
        if (idx <= 0) break;
        cur = cur.slice(0, idx);
        candidate = normalizePath(cur);
        if (candidate) break;
      }
    }
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      safeList.push(candidate);
    }
  }

  if (safeList.length === 0) {
    const validFallbacks = [];
    for (const fb of Array.isArray(fallbackOwns) ? fallbackOwns : []) {
      const norm = normalizePath(fb);
      if (norm && !validFallbacks.includes(norm)) validFallbacks.push(norm);
    }
    return validFallbacks.length > 0
      ? validFallbacks.slice(0, MAX_FLASHMOB_SLICE_OWNS)
      : ['src', 'lib', 'README.md'];
  }

  while (safeList.length > MAX_FLASHMOB_SLICE_OWNS) {
    let maxDepth = 0;
    for (const p of safeList) {
      let d = 0;
      for (let i = 0; i < p.length; i += 1) {
        if (p[i] === '/') d += 1;
      }
      if (d > maxDepth) maxDepth = d;
    }
    if (maxDepth === 0) {
      safeList = safeList.slice(0, MAX_FLASHMOB_SLICE_OWNS);
      break;
    }
    const collapsed = [];
    const collapsedSeen = new Set();
    for (const p of safeList) {
      let d = 0;
      for (let i = 0; i < p.length; i += 1) {
        if (p[i] === '/') d += 1;
      }
      const nextP = d === maxDepth ? p.slice(0, p.lastIndexOf('/')) : p;
      const validNext = normalizePath(nextP) || p;
      if (!collapsedSeen.has(validNext)) {
        collapsedSeen.add(validNext);
        collapsed.push(validNext);
      }
    }
    if (collapsed.length === safeList.length) {
      safeList = safeList.slice(0, MAX_FLASHMOB_SLICE_OWNS);
      break;
    }
    safeList = collapsed;
  }

  return safeList;
}

function isDotTargetSpec(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (!trimmed) return false;
  const parts = trimmed.split('/').filter(Boolean);
  return parts.length > 0 && parts.every((p) => p === '.');
}

function stripTrailingPosixSlashes(raw) {
  let end = raw.length;
  while (end > 0 && raw.charCodeAt(end - 1) === 47) end -= 1;
  return end === raw.length ? raw : raw.slice(0, end);
}

function ownsListCoversAllPaths(ownsList, relPaths) {
  if (!Array.isArray(ownsList) || ownsList.length === 0) return false;
  if (!Array.isArray(relPaths) || relPaths.length === 0) return true;
  const norms = ownsList
    .map((s) => (typeof s === 'string' ? stripTrailingPosixSlashes(s.trim().replace(/^\.\/+/, '')) : ''))
    .filter(Boolean);
  if (norms.length === 0) return false;
  for (const rawRel of relPaths) {
    if (typeof rawRel !== 'string' || !rawRel) continue;
    const rel = rawRel.replace(/^\.\/+/, '');
    const covered = norms.some((spec) => rel === spec || rel.startsWith(`${spec}/`));
    if (!covered) return false;
  }
  return true;
}

function sanitizeBaselineId(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 48) return '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    const ok =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      code === 45 ||
      code === 95;
    if (!ok) return '';
  }
  return trimmed;
}

function startsWithJsonContainer(text) {
  if (typeof text !== 'string') return false;
  let i = 0;
  if (text.length > 0 && text.charCodeAt(0) === 0xfeff) i = 1;
  while (i < text.length && text.charCodeAt(i) <= 0x20) i += 1;
  if (i >= text.length) return false;
  const ch = text[i];
  return ch === '{' || ch === '[';
}

function normalizeBaselineInputList(baselineInputs) {
  if (baselineInputs === undefined || baselineInputs === null) return [];
  if (typeof baselineInputs === 'string') {
    const trimmed = baselineInputs.trim();
    if (!trimmed) return [];
    if (trimmed.includes('<!-- crew-board:v1')) {
      return [baselineInputs];
    }
    return trimmed
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (Array.isArray(baselineInputs)) {
    const out = [];
    for (const item of baselineInputs) {
      if (item === undefined || item === null) continue;
      if (typeof item === 'string') {
        if (!item.trim()) continue;
        out.push(item);
      } else if (typeof item === 'object') {
        out.push(item);
      } else {
        throw new Error('Invalid baseline entry: expected file path, board markdown, or report/finding object');
      }
    }
    return out;
  }
  if (typeof baselineInputs === 'object') {
    return [baselineInputs];
  }
  throw new Error('Invalid baseline input: expected file path(s), board markdown, or report JSON object');
}

function extractFindingsFromBaselineJson(text, sourceLabel) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid baseline JSON (${sourceLabel}): ${err.message}`);
  }
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && typeof parsed === 'object' && Array.isArray(parsed.findings)) {
    return parsed.findings;
  }
  throw new Error(
    `Invalid baseline JSON (${sourceLabel}): expected a report object with findings[] or an array of findings`
  );
}

function normalizeBaselineFindingSources(rawSources, fallbackPersonaId = null) {
  const normalized = [];
  const handleSet = new Set();
  const list = Array.isArray(rawSources) ? rawSources : [];

  for (const src of list) {
    if (typeof src === 'string') {
      const displayName = sanitizeText(src, 80);
      if (!displayName) continue;
      const byDisplay = DISPLAY_NAME_TO_PERSONA_ID[displayName.toLowerCase()] || null;
      const resolved = byDisplay
        ? { handle: byDisplay, personaId: byDisplay, displayName: OFFICIAL_HANDLES[byDisplay] }
        : resolvePersonaFromHandle(displayName);
      const handle = resolved.handle || displayName.toLowerCase();
      if (!handleSet.has(handle)) {
        handleSet.add(handle);
        normalized.push({
          handle,
          personaId: resolved.personaId || null,
          displayName: resolved.displayName || displayName,
        });
      }
    } else if (src && typeof src === 'object' && !Array.isArray(src)) {
      const rawHandle = typeof src.handle === 'string' && src.handle.trim() ? src.handle.trim() : '';
      const rawDisplay = typeof src.displayName === 'string' && src.displayName.trim() ? src.displayName.trim() : '';
      const rawPersona = typeof src.personaId === 'string' && src.personaId.trim() ? src.personaId.trim().toLowerCase() : null;
      const resolved = rawHandle
        ? resolvePersonaFromHandle(rawHandle)
        : rawDisplay && DISPLAY_NAME_TO_PERSONA_ID[rawDisplay.toLowerCase()]
          ? {
              handle: DISPLAY_NAME_TO_PERSONA_ID[rawDisplay.toLowerCase()],
              personaId: DISPLAY_NAME_TO_PERSONA_ID[rawDisplay.toLowerCase()],
              displayName: OFFICIAL_HANDLES[DISPLAY_NAME_TO_PERSONA_ID[rawDisplay.toLowerCase()]],
            }
          : resolvePersonaFromHandle(rawPersona || rawDisplay || 'unknown');
      const handle = resolved.handle || 'unknown';
      if (!handleSet.has(handle)) {
        handleSet.add(handle);
        normalized.push({
          handle,
          personaId: rawPersona || resolved.personaId || null,
          displayName: sanitizeText(rawDisplay || resolved.displayName || handle, 80),
        });
      }
    }
  }

  const firstPersona =
    fallbackPersonaId ||
    (normalized.length > 0 ? normalized[0].personaId : null);

  return {
    sources: normalized,
    sourceHandles: [...handleSet].sort(lexCompare),
    sourcePersonaId: firstPersona || null,
  };
}

function collectBaselineDiskRelPaths(baselineInputs, cwd) {
  const relSet = new Set();
  if (!cwd || typeof cwd !== 'string' || !cwd.trim()) return relSet;
  const resolvedCwd = path.resolve(cwd);
  let entries;
  try {
    entries = normalizeBaselineInputList(baselineInputs);
  } catch {
    return relSet;
  }
  for (const entry of entries) {
    let rawPath = null;
    if (typeof entry === 'string' && !entry.includes('<!-- crew-board:v1')) {
      rawPath = entry.trim();
    } else if (entry && typeof entry === 'object' && typeof entry.path === 'string' && entry.path.trim()) {
      rawPath = entry.path.trim();
    }
    if (!rawPath || rawPath.includes('\0')) continue;
    const absTarget = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(resolvedCwd, rawPath);
    const rel = path.relative(resolvedCwd, absTarget);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    relSet.add(rel.split(path.sep).join('/'));
  }
  return relSet;
}

/**
 * Load and normalize prior audit findings from either a prior `crew-flashmob report --json`
 * JSON file (`findings[]`) or one or more prior `board.md` files (aggregated deterministically).
 *
 * Enforces fail-closed symlink rejection (`assertNoAncestorSymlinks`) and bounded regular-file
 * reads (`readRegularFileBounded <= 8 MiB`) via `lib/fs-safe.js`, and assigns deterministic
 * stable `baselineId`s (`BASE-001`, `BASE-002`, ...) to every finding lacking one.
 */
function loadBaselineFindings(baselineInputs, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const entries = normalizeBaselineInputList(baselineInputs);
  if (entries.length === 0) return [];
  if (entries.length > MAX_BASELINE_FILES) {
    throw new Error(`Too many baseline inputs (${entries.length}): maximum supported is ${MAX_BASELINE_FILES}`);
  }

  const hasExplicitCwd = typeof opts.cwd === 'string' && opts.cwd.trim().length > 0;
  const rawCwd = hasExplicitCwd ? opts.cwd.trim() : process.cwd();
  const resolvedCwd = path.resolve(rawCwd);

  const jsonRawFindings = [];
  const boardEntries = [];

  const readBaselineFileFromDisk = (rawPath) => {
    const trimmed = String(rawPath ?? '').trim();
    if (!trimmed || trimmed.includes('\0')) {
      throw new Error('Invalid baseline file path: expected non-empty path without null bytes');
    }
    const rawTarget = path.isAbsolute(trimmed) ? trimmed : `${rawCwd}${path.sep}${trimmed}`;
    assertNoAncestorSymlinks(rawTarget, 'baseline file');
    const resolvedTarget = path.resolve(rawTarget);
    const content = readRegularFileBounded(resolvedTarget, MAX_BASELINE_BYTES, 'baseline file');
    return { content, resolvedTarget, label: trimmed };
  };

  const classifyTextEntry = (content, resolvedTarget, label) => {
    if (Buffer.byteLength(content, 'utf8') > MAX_BASELINE_BYTES) {
      throw new Error(`Invalid baseline file: content exceeds ${MAX_BASELINE_BYTES} byte limit (${label})`);
    }
    if (content.includes('<!-- crew-board:v1')) {
      boardEntries.push({ content, path: resolvedTarget || null });
      return;
    }
    const lowerTarget = String(resolvedTarget || label || '').toLowerCase();
    if (lowerTarget.endsWith('.json') || startsWithJsonContainer(content)) {
      const items = extractFindingsFromBaselineJson(content, label);
      for (const item of items) {
        jsonRawFindings.push(item);
      }
      return;
    }
    boardEntries.push({ content, path: resolvedTarget || null });
  };

  for (const entry of entries) {
    if (typeof entry === 'string') {
      if (entry.includes('<!-- crew-board:v1')) {
        classifyTextEntry(entry, null, 'inline-board');
      } else {
        const loaded = readBaselineFileFromDisk(entry);
        classifyTextEntry(loaded.content, loaded.resolvedTarget, loaded.label);
      }
    } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      if (typeof entry.content === 'string') {
        classifyTextEntry(entry.content, entry.path || null, entry.path || 'inline');
      } else if (typeof entry.path === 'string') {
        const loaded = readBaselineFileFromDisk(entry.path);
        classifyTextEntry(loaded.content, loaded.resolvedTarget, loaded.label);
      } else if (Array.isArray(entry.findings)) {
        for (const item of entry.findings) {
          jsonRawFindings.push(item);
        }
      } else if (typeof entry.title === 'string') {
        jsonRawFindings.push(entry);
      } else {
        throw new Error(
          'Invalid baseline entry: expected report JSON path, board.md path, raw board text, or report/finding object'
        );
      }
    } else {
      throw new Error('Invalid baseline entry: expected string path or object');
    }
  }

  let boardAggregatedFindings = [];
  if (boardEntries.length > 0) {
    const boardReport = aggregateCrewReport({
      boards: boardEntries,
      cwd: hasExplicitCwd ? resolvedCwd : undefined,
      scanDisk: hasExplicitCwd,
      target: opts.target,
      repoFileIndex: opts.repoFileIndex,
    });
    boardAggregatedFindings = Array.isArray(boardReport.findings) ? boardReport.findings : [];
  }

  const combinedRaw = [...jsonRawFindings, ...boardAggregatedFindings];
  if (combinedRaw.length === 0) return [];

  const observedLocations = [];
  for (const item of combinedRaw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawLoc = item.location || item.file || item.path || '';
    if (typeof rawLoc === 'string' && rawLoc.trim()) {
      observedLocations.push(rawLoc);
    }
  }

  const repoFileIndex = opts.repoFileIndex
    ? normalizeRepoFileIndexInput(opts.repoFileIndex)
    : buildRepoFileIndex({
        cwd: hasExplicitCwd ? resolvedCwd : null,
        targetPrefixes: opts.target,
        observedLocations,
        scanDisk: hasExplicitCwd,
      });

  // Pre-scan explicit baselineIds so auto-allocated BASE-### IDs never collide
  const validItems = [];
  const reservedIds = new Set();
  for (const item of combinedRaw) {
    if (validItems.length >= MAX_TOTAL_FINDINGS) break;
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const title = sanitizeText(item.title || item.summary || item.issue || '', 140);
    if (!title) continue;
    const explicitId = sanitizeBaselineId(item.baselineId);
    if (explicitId) reservedIds.add(explicitId);
    validItems.push({ item, title, explicitId });
  }

  const assignedIds = new Set();
  let nextAutoId = 1;
  const allocateBaselineId = (explicitId) => {
    if (explicitId && !assignedIds.has(explicitId)) {
      assignedIds.add(explicitId);
      return explicitId;
    }
    while (true) {
      const candidate = `BASE-${String(nextAutoId).padStart(3, '0')}`;
      nextAutoId += 1;
      if (!reservedIds.has(candidate) && !assignedIds.has(candidate)) {
        assignedIds.add(candidate);
        return candidate;
      }
    }
  };

  const normalizedFindings = [];
  for (const { item, title, explicitId } of validItems) {
    const baselineId = allocateBaselineId(explicitId);
    const rawPersona =
      typeof item.sourcePersonaId === 'string' && item.sourcePersonaId.trim()
        ? item.sourcePersonaId.trim().toLowerCase()
        : null;
    const sourceInfo = normalizeBaselineFindingSources(item.sources, rawPersona);
    const severity = normalizeSeverity(item.severity || item.sev, 'medium');
    const bucket = normalizeBucket(item.bucket || item.category || item.domain, sourceInfo.sourcePersonaId);
    const likelihood = normalizeLikelihood(item.likelihood || item.prob || item.probability, severity);
    const impact = normalizeImpact(item.impact, severity);
    const orgRisk = normalizeOrgRisk(
      item.orgRisk || item.risk || item.businessrisk,
      bucket,
      sourceInfo.sourcePersonaId
    );
    const rawLocation = sanitizeText(item.location || item.file || item.path || item.area || 'repository', 320);
    const parsedLoc = parseAndNormalizeLocation(rawLocation, {
      cwd: hasExplicitCwd ? resolvedCwd : null,
      targetPrefixes: opts.target,
      repoFileIndex,
    });
    const priorId =
      typeof item.id === 'string' && item.id.trim()
        ? sanitizeText(item.id, 48)
        : typeof item.priorId === 'string' && item.priorId.trim()
          ? sanitizeText(item.priorId, 48)
          : null;

    const rawMass = Number(item.effectiveRiskMass);
    const effectiveRiskMass = Number.isFinite(rawMass) && rawMass > 0 ? round2(rawMass) : undefined;
    const rawFanIn = Number(item.fanIn);
    const fanIn = Number.isFinite(rawFanIn) && rawFanIn >= 0 ? Math.floor(rawFanIn) : 0;
    const rawBlast = Number(item.blastMultiplier);
    const blastMultiplier = Number.isFinite(rawBlast) && rawBlast >= 1 ? round3(rawBlast) : 1;

    normalizedFindings.push({
      baselineId,
      priorId,
      title,
      severity,
      bucket,
      likelihood,
      impact,
      orgRisk,
      location: parsedLoc.canonicalLocation,
      rawLocation,
      normPath: parsedLoc.normPath,
      lineStart: parsedLoc.lineStart,
      lineEnd: parsedLoc.lineEnd,
      evidence: sanitizeText(item.evidence || item.details || item.proof || '', 240),
      recommendation: sanitizeText(item.recommendation || item.fix || item.action || '', 240),
      sources: sourceInfo.sources,
      ...(effectiveRiskMass !== undefined ? { effectiveRiskMass } : {}),
      fanIn,
      blastMultiplier,
      corroborated: Boolean(item.corroborated) || sourceInfo.sources.length > 1,
      sourceHandles: sourceInfo.sourceHandles,
      sourcePersonaId: sourceInfo.sourcePersonaId,
      corroborated: Boolean(item.corroborated) || sourceInfo.sources.length > 1,
    });
  }

  return normalizedFindings;
}

function buildBaselineBriefContext(baselineFindings) {
  const lines = [];
  const includedIds = [];
  let usedBytes = 0;

  for (const finding of baselineFindings) {
    if (lines.length >= MAX_BASELINE_BRIEF_ITEMS) break;
    const line =
      `- ${sanitizeBriefInlineText(finding.baselineId)} | ` +
      `severity=${sanitizeBriefInlineText(finding.severity)} | ` +
      `bucket=${sanitizeBriefInlineText(finding.bucket)} | ` +
      `location=${sanitizeBriefInlineText(finding.location)} | ` +
      `title=${sanitizeBriefInlineText(sanitizeText(finding.title, 120))}`;
    const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');
    if (lines.length > 0 && usedBytes + lineBytes > MAX_BASELINE_BRIEF_BYTES) {
      break;
    }
    lines.push(line);
    includedIds.push(finding.baselineId);
    usedBytes += lineBytes;
  }

  return {
    totalCount: baselineFindings.length,
    includedCount: lines.length,
    omittedCount: Math.max(0, baselineFindings.length - lines.length),
    includedIds,
    lines,
  };
}

const MAX_COVERAGE_SCOPE_SAMPLE_ITEMS = 8;
const MAX_COVERAGE_SCOPE_EXCLUDED_DIRS = 6;

function buildCoverageScopeExclusionsSummary(scopeCtx) {
  const parts = [];
  const ex =
    scopeCtx && scopeCtx.exclusions && typeof scopeCtx.exclusions === 'object'
      ? scopeCtx.exclusions
      : null;
  if (ex) {
    if (Array.isArray(ex.dirs) && ex.dirs.length > 0) {
      const sample = ex.dirs
        .slice(0, MAX_COVERAGE_SCOPE_EXCLUDED_DIRS)
        .map((d) => sanitizeBriefInlineText(d).slice(0, 48))
        .filter(Boolean);
      if (sample.length > 0) {
        const extra = ex.dirs.length > sample.length ? ` (+${ex.dirs.length - sample.length} more)` : '';
        parts.push(`excluded dirs: ${sample.join(', ')}${extra}`);
      }
    }
    if (Number(ex.binaryFiles) > 0) parts.push(`${ex.binaryFiles} binary file(s)`);
    if (Number(ex.symlinks) > 0) parts.push(`${ex.symlinks} symlink(s)`);
    if (Number(ex.skippedFilenames) > 0) parts.push(`${ex.skippedFilenames} generated artifact(s)`);
  }
  if (Number(scopeCtx && scopeCtx.baselineExcludedCount) > 0) {
    parts.push(`${scopeCtx.baselineExcludedCount} baseline input file(s)`);
  }
  const autoNote =
    parts.length > 0
      ? `Automatically excluded from eligible root inventory: ${parts.join('; ')} (plus standard ignored/vendor/build dirs and audit metadata artifacts).`
      : 'Automatically excluded from eligible root inventory: standard ignored/vendor/build directories, binary files, symlinks, and audit metadata artifacts.';
  return `${autoNote} Record any additional intentionally excluded in-scope file explicitly via COVERAGE | file=<repo-rel-path> | lines=all | mode=excluded | reason=<reason>.`;
}

function buildCoverageScopeBriefLines(scopeCtx, { kind = 'worker', checkedWorkers = [] } = {}) {
  if (!scopeCtx || !Array.isArray(scopeCtx.scopeRoots) || scopeCtx.scopeRoots.length === 0) {
    return [];
  }
  const rootsLabel = scopeCtx.scopeRoots.map((r) => sanitizeBriefInlineText(r)).filter(Boolean).join(', ');
  const totalFiles = Number(scopeCtx.totalFiles) || 0;
  const listedCount = Number(scopeCtx.listedCount) || 0;
  const omittedCount = Number(scopeCtx.omittedCount) || 0;
  const sample = Array.isArray(scopeCtx.omittedSample)
    ? scopeCtx.omittedSample
        .slice(0, MAX_COVERAGE_SCOPE_SAMPLE_ITEMS)
        .map((p) => sanitizeBriefInlineText(p).slice(0, 80))
        .filter(Boolean)
    : [];
  const sampleRemaining = Math.max(0, omittedCount - sample.length);
  const sampleText =
    sample.length > 0
      ? ` (e.g. ${sample.join(', ')}${sampleRemaining > 0 ? `, +${sampleRemaining} more` : ''})`
      : '';
  const fieldLabel = kind === 'verifier' ? 'You check' : 'You inspect (read-only)';

  let scopeDetail;
  if (scopeCtx.truncated) {
    scopeDetail = `full eligible root inventory (${rootsLabel}; inventory scan hit cap at ${totalFiles} file(s); ${fieldLabel} above is an abbreviated bounded display list showing ${listedCount} path(s)${omittedCount > 0 ? `, +${omittedCount} more scanned${sampleText}` : ''}; enumerate all remaining eligible files under ${rootsLabel} on disk).`;
  } else if (totalFiles === 0) {
    scopeDetail = `full eligible root inventory (${rootsLabel}; 0 eligible files found on disk at plan time; ${fieldLabel} above is a placeholder slice list — verify actual eligible files under ${rootsLabel} and do not sign off on an unresolved root).`;
  } else if (omittedCount > 0) {
    scopeDetail = `full eligible root inventory (${rootsLabel}; all ${totalFiles} eligible files — ${fieldLabel} above is an abbreviated bounded display list capped at ${listedCount}/${totalFiles} paths, omitting ${omittedCount} additional eligible file(s)${sampleText}).`;
  } else {
    scopeDetail = `full eligible root inventory (${rootsLabel}; ${totalFiles} eligible file(s)).`;
  }

  const lines = [`Effective coverage scope: ${scopeDetail}`];
  if (kind === 'verifier') {
    const targetsLabel = checkedWorkers.length > 0 ? checkedWorkers.join(', ') : 'assigned workers';
    lines.push(
      `Verifier scope check: Confirm ${targetsLabel} covered the full eligible root inventory (${rootsLabel}${totalFiles > 0 ? `, all ${totalFiles} eligible files` : ''}) — not only the abbreviated display list in You check — before approving.`
    );
  } else {
    lines.push(
      `Completion rule: Checkpoint and report require full-read COVERAGE (or explicit mode=excluded) for every eligible file under ${rootsLabel}${totalFiles > 0 ? ` (all ${totalFiles} files)` : ''}, not just the abbreviated list shown in ${fieldLabel}.`
    );
  }
  lines.push(`Scope exclusions: ${buildCoverageScopeExclusionsSummary(scopeCtx)}`);
  return lines;
}

function stripBriefTurnBudgetLines(briefText) {
  if (typeof briefText !== 'string' || !briefText) return '';
  return briefText
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('Turn budget: recommendedMaxTurns='))
    .join('\n')
    .trimEnd();
}

function enrichWavePlanWithAuditContract(
  plan,
  waveName,
  assignmentByHandle,
  baselineBriefContext = null,
  explicitMaxTurns = null,
  jobVolume = null,
  defaultCoverageScope = null,
  defaultCoverageScopeContext = null
) {
  const hasDefaultCoverageScope = Array.isArray(defaultCoverageScope) && defaultCoverageScope.length > 0;
  const scopedWorkerHandles = new Set();
  if (hasDefaultCoverageScope) {
    for (const member of plan.members) {
      if (!member || member.kind !== 'worker') continue;
      if (member.handle === BASELINE_VERIFIER_HANDLE && baselineBriefContext) continue;
      if (!assignmentByHandle.get(member.handle)) {
        scopedWorkerHandles.add(member.handle);
      }
    }
  }

  for (const member of plan.members) {
    if (!member || member.kind === 'monitor') continue;
    if (member.kind !== 'worker') {
      const verifierBudget = resolveAuditMemberTurnBudget(null, explicitMaxTurns, jobVolume, { role: 'verifier' });
      member.recommendedMaxTurns = verifierBudget.recommendedMaxTurns;
      member.workTier = verifierBudget.tier;
      const scopedChecked = (Array.isArray(member.checks) ? member.checks : []).filter((h) =>
        scopedWorkerHandles.has(h)
      );
      const verifierExtraLines = [];
      if (scopedChecked.length > 0) {
        member.coverageScope = [...defaultCoverageScope];
        verifierExtraLines.push(
          ...buildCoverageScopeBriefLines(defaultCoverageScopeContext, {
            kind: 'verifier',
            checkedWorkers: scopedChecked,
          })
        );
      }
      verifierExtraLines.push(
        `Turn budget: recommendedMaxTurns=${member.recommendedMaxTurns} (${verifierBudget.rationale}; if you hit or approach the turn limit before finishing, post: ${TURN_CAP_HIT_FORMAT_TEMPLATE})`
      );
      const baseBrief = stripBriefTurnBudgetLines(String(member.brief || ''));
      member.brief = `${baseBrief}\n${verifierExtraLines.join('\n')}\n`;
      continue;
    }

    if (member.handle === BASELINE_VERIFIER_HANDLE && baselineBriefContext) {
      const baselineBudget = resolveAuditMemberTurnBudget(null, explicitMaxTurns, jobVolume, {
        role: 'verifier',
        findingCount: baselineBriefContext.totalCount || 0,
      });
      member.recommendedMaxTurns = baselineBudget.recommendedMaxTurns;
      member.workTier = baselineBudget.tier;
      const extraLines = [
        'Baseline isolation rule: Dedicated read-only baseline re-verification slice. Verify ONLY the prior findings listed below against current code; do not share prior findings with discovery workers and do not emit duplicate discovery FINDING lines.',
        'Baseline check requirement: Emit exactly one BASELINE_CHECK line per prior finding ID. Use status=fixed ONLY when current code proves remediation with non-empty file:line evidence; otherwise use status=persisting or status=unable_to_verify.',
        `Baseline check format: ${BASELINE_CHECK_FORMAT_TEMPLATE}`,
        `Coverage format: ${COVERAGE_FORMAT_TEMPLATE}`,
        `Turn budget: recommendedMaxTurns=${member.recommendedMaxTurns} (${baselineBudget.rationale}; if you hit or approach the turn limit before finishing, post: ${TURN_CAP_HIT_FORMAT_TEMPLATE})`,
        `Prior baseline findings (${baselineBriefContext.includedCount}/${baselineBriefContext.totalCount}):`,
        ...baselineBriefContext.lines,
      ];
      if (baselineBriefContext.omittedCount > 0) {
        extraLines.push(
          `(+${baselineBriefContext.omittedCount} additional prior finding(s) omitted from brief cap; inspect the baseline file directly)`
        );
      }
      member.baselineVerifier = true;
      member.baselineFindingIds = [...baselineBriefContext.includedIds];
      member.baselineFindingCount = baselineBriefContext.totalCount;

      const baseBrief = stripBriefTurnBudgetLines(String(member.brief || ''));
      member.brief = `${baseBrief}\n${extraLines.join('\n')}\n`;
      continue;
    }

    const assignment = assignmentByHandle.get(member.handle) || null;
    const budget = resolveAuditMemberTurnBudget(assignment, explicitMaxTurns, jobVolume, { role: 'audit' });
    member.recommendedMaxTurns = budget.recommendedMaxTurns;
    member.workTier = budget.tier;
    const extraLines = [];

    if (assignment) {
      const shardLabel = assignment.shardIds.join(', ');
      extraLines.push(
        `Assigned shard targets (${sanitizeBriefInlineText(shardLabel)} · ${assignment.totalBytes} bytes): ${formatBriefTargetList(assignment.targets)}`
      );
      extraLines.push(
        `Required full-read trust-boundary targets: ${
          assignment.requiredFullReadTargets.length > 0
            ? formatBriefTargetList(assignment.requiredFullReadTargets)
            : 'none'
        }`
      );
      member.shardIds = [...assignment.shardIds];
      member.shardTargets = [...assignment.targets];
      member.requiredFullReadTargets = [...assignment.requiredFullReadTargets];
    } else if (hasDefaultCoverageScope) {
      member.coverageScope = [...defaultCoverageScope];
      extraLines.push(
        ...buildCoverageScopeBriefLines(defaultCoverageScopeContext, {
          kind: 'worker',
        })
      );
    }

    extraLines.push(`Coverage floor: ${AUDIT_COVERAGE_FLOOR_INSTRUCTION}`);
    extraLines.push(`Finding format: ${FINDING_FORMAT_TEMPLATE}`);
    extraLines.push(`Coverage format: ${COVERAGE_FORMAT_TEMPLATE}`);
    extraLines.push(
      `Turn budget: recommendedMaxTurns=${member.recommendedMaxTurns} (${budget.rationale}; if you hit or approach the turn limit before finishing full coverage, post: ${TURN_CAP_HIT_FORMAT_TEMPLATE})`
    );

    const baseBrief = stripBriefTurnBudgetLines(String(member.brief || ''));
    member.brief = `${baseBrief}\n${extraLines.join('\n')}\n`;
  }

  const roster = `Roster:${plan.members.map((m) => ` @${m.handle} ${m.role}`).join('')}`;
  let seededBoard = appendBoardPost('', waveName, 1, 'coordinator', 'all', roster);
  let postNum = 2;
  for (const member of plan.members) {
    if (!member || member.kind === 'monitor') continue;
    seededBoard = appendBoardPost(seededBoard, waveName, postNum, 'coordinator', member.handle, member.brief);
    postNum += 1;
  }
  plan.board = seededBoard;
}

/**
 * Generate a multi-wave read-only Full-Crew Audit plan batching up to all 15
 * official worker lanes into parity-locked `<= 8`-slice waves via `planFlashmob`.
 */
function planFullCrewAudit(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawName = typeof opts.name === 'string' && opts.name.trim() ? opts.name.trim().toLowerCase() : 'crew-full-audit';
  if (!slugOk(rawName)) {
    throw new Error(`Invalid audit name '${rawName}': must be a lowercase slug`);
  }

  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  let host = typeof opts.host === 'string' && opts.host.trim() ? opts.host.trim().toLowerCase() : 'auto';
  if (host === 'auto') {
    const detected = detectRuntimeHarness(env, null);
    host = detected.host || 'claude';
  }

  const maxShardKb = resolveMaxShardKbOption(opts.maxShardKb, 'maxShardKb');
  const maxShardBytes =
    opts.maxShardBytes !== undefined && opts.maxShardBytes !== null
      ? Math.max(512, Math.floor(Number(opts.maxShardBytes) || DEFAULT_MAX_SHARD_KB * 1024))
      : Math.max(512, Math.round(maxShardKb * 1024));
  const largeFileSplitBytes =
    opts.largeFileSplitBytes !== undefined && opts.largeFileSplitBytes !== null
      ? Math.max(512, Math.floor(Number(opts.largeFileSplitBytes) || DEFAULT_LARGE_FILE_SPLIT_BYTES))
      : DEFAULT_LARGE_FILE_SPLIT_BYTES;
  const noShard = Boolean(opts.noShard) || opts.shard === false;
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim() : null;

  const rawTargets = Array.isArray(opts.target)
    ? opts.target.map((s) => String(s ?? '').trim()).filter(Boolean)
    : typeof opts.target === 'string' && opts.target.trim()
      ? opts.target.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  const explicitDotTarget = rawTargets.some((t) => isDotTargetSpec(t));
  const cleanedTargets = rawTargets.filter((t) => t && !isDotTargetSpec(t));
  const isRootTarget = explicitDotTarget || cleanedTargets.length === 0;
  let defaultOwns = !isRootTarget && cleanedTargets.length > 0
    ? cleanedTargets
    : ['src', 'lib', 'README.md'];
  let defaultCoverageScope = null;
  let defaultCoverageScopeContext = null;

  // Filter buckets
  let selectedBuckets = EXECUTIVE_BUCKETS;
  if (Array.isArray(opts.buckets) && opts.buckets.length > 0) {
    const wanted = new Set(opts.buckets.map((b) => String(b).trim().toLowerCase()).filter(Boolean));
    for (const w of wanted) {
      if (!Object.prototype.hasOwnProperty.call(BUCKET_BY_ID, w)) {
        throw new Error(`Unknown audit bucket '${w}': expected one of ${EXECUTIVE_BUCKETS.map((b) => b.id).join(', ')}`);
      }
    }
    selectedBuckets = EXECUTIVE_BUCKETS.filter((b) => wanted.has(b.id));
  }

  // Collect lanes from selected buckets, optionally filtered by explicit personas
  let selectedPersonas = selectedBuckets.flatMap((b) => b.personas);
  if (Array.isArray(opts.personas) && opts.personas.length > 0) {
    const wantedPersonas = new Set(opts.personas.map((p) => String(p).trim().toLowerCase()).filter(Boolean));
    for (const p of wantedPersonas) {
      if (!Object.prototype.hasOwnProperty.call(PERSONA_TO_LANE, p)) {
        throw new Error(`Unknown worker persona '${p}': expected one of ${Object.keys(PERSONA_TO_LANE).join(', ')}`);
      }
    }
    selectedPersonas = selectedPersonas.filter((p) => wantedPersonas.has(p));
  }

  if (selectedPersonas.length === 0) {
    throw new Error('No Crew personas matched the requested --buckets / --personas filter');
  }

  const hasBaselineInput =
    opts.baseline !== undefined &&
    opts.baseline !== null &&
    !(typeof opts.baseline === 'string' && !opts.baseline.trim()) &&
    !(Array.isArray(opts.baseline) && opts.baseline.length === 0);
  const baselineFindings = hasBaselineInput
    ? loadBaselineFindings(opts.baseline, { cwd, target: rawTargets })
    : [];
  const baselineDiskRelPaths = hasBaselineInput
    ? collectBaselineDiskRelPaths(opts.baseline, cwd)
    : new Set();

  const workerHandles = selectedPersonas.map((personaId) => `${personaId}-audit`);
  const assignmentByHandle = new Map();
  let coverageManifest = null;
  let inventorySummary = null;
  let deliberateOverlap = [];
  let detectedHasWebUi = typeof opts.hasWebUi === 'boolean' ? opts.hasWebUi : undefined;
  const jobVolume = { totalJobBytes: 0, totalJobFiles: 0, files: [], hasTrustBoundary: false };

  if (cwd) {
    const scanTargets = rawTargets.length > 0 ? rawTargets : ['.'];
    const rawTrustBoundaries = loadTrustBoundaryFiles(cwd, { targets: scanTargets });
    const rawScanResult = scanAuditTargetFiles(cwd, scanTargets);
    if (detectedHasWebUi === undefined) {
      detectedHasWebUi = Boolean(rawScanResult.hasWebUi);
    }
    const filteredFiles =
      baselineDiskRelPaths.size > 0
        ? rawScanResult.files.filter((f) => !baselineDiskRelPaths.has(f.relPath))
        : rawScanResult.files;
    const scanResult =
      filteredFiles.length === rawScanResult.files.length
        ? rawScanResult
        : {
            ...rawScanResult,
            files: filteredFiles,
            totalFiles: filteredFiles.length,
            totalBytes: filteredFiles.reduce((acc, f) => acc + f.bytes, 0),
            totalLines: filteredFiles.reduce((acc, f) => acc + f.lines, 0),
          };
    jobVolume.totalJobBytes = scanResult.totalBytes || 0;
    jobVolume.totalJobFiles = scanResult.totalFiles || 0;
    jobVolume.files = scanResult.files || [];
    jobVolume.hasTrustBoundary = Array.isArray(rawTrustBoundaries) && rawTrustBoundaries.length > 0;
    inventorySummary = {
      targetRoots: scanTargets,
      totalFiles: scanResult.totalFiles || 0,
      totalBytes: scanResult.totalBytes || 0,
      totalLines: scanResult.totalLines || 0,
      truncated: Boolean(scanResult.truncated),
      exclusions: scanResult.exclusions || { count: 0, dirs: [], binaryFiles: 0, skippedFilenames: 0, symlinks: 0 },
    };

    if (isRootTarget) {
      const scannedRelPaths = scanResult.files.map((f) => f.relPath).filter(Boolean);
      if (scannedRelPaths.length > 0) {
        const derivedRootOwns = deriveFlashmobSafeOwns(scannedRelPaths, null);
        const coversAll =
          !scanResult.truncated && ownsListCoversAllPaths(derivedRootOwns, scannedRelPaths);
        const hasRealRootMatch = scannedRelPaths.some((rel) =>
          derivedRootOwns.some((spec) => rel === spec || rel.startsWith(`${spec}/`))
        );
        if (hasRealRootMatch) {
          defaultOwns = derivedRootOwns;
        }
        if (!coversAll) {
          defaultCoverageScope = ['.'];
          const effectiveOwns = hasRealRootMatch ? derivedRootOwns : [];
          const omittedPaths = scannedRelPaths.filter(
            (rel) => !effectiveOwns.some((spec) => rel === spec || rel.startsWith(`${spec}/`))
          );
          defaultCoverageScopeContext = {
            scopeRoots: ['.'],
            totalFiles: scannedRelPaths.length,
            truncated: Boolean(scanResult.truncated),
            listedCount: Math.max(0, scannedRelPaths.length - omittedPaths.length),
            omittedCount: omittedPaths.length,
            omittedSample: omittedPaths.slice(0, MAX_COVERAGE_SCOPE_SAMPLE_ITEMS),
            exclusions: inventorySummary.exclusions,
            baselineExcludedCount: baselineDiskRelPaths.size,
          };
        }
      } else if (explicitDotTarget || scanResult.truncated) {
        defaultCoverageScope = ['.'];
        defaultCoverageScopeContext = {
          scopeRoots: ['.'],
          totalFiles: 0,
          truncated: Boolean(scanResult.truncated),
          listedCount: 0,
          omittedCount: 0,
          omittedSample: [],
          exclusions: inventorySummary.exclusions,
          baselineExcludedCount: baselineDiskRelPaths.size,
        };
      }
    }

    if (!noShard && scanResult.totalFiles > 0) {
      const rawShards = buildCoverageShards(scanResult.files, rawTrustBoundaries, {
        maxShardBytes,
        largeFileSplitBytes,
        workers: workerHandles,
        cwd,
      });

      const shardById = new Map(rawShards.map((s) => [s.id, s]));
      const assignedWorkersByShardId = new Map(
        rawShards.map((s) => [s.id, s.assignedWorker ? [s.assignedWorker] : []])
      );

      const needsJsonTargetCap = scanResult.totalFiles > MAX_UNTRUNCATED_MANIFEST_FILES;
      const perShardTargetCap = needsJsonTargetCap
        ? Math.max(8, Math.floor(MAX_UNTRUNCATED_MANIFEST_FILES / Math.max(1, rawShards.length)))
        : Infinity;
      const perWorkerTargetCap = needsJsonTargetCap
        ? Math.max(16, Math.floor(MAX_UNTRUNCATED_MANIFEST_FILES / Math.max(1, workerHandles.length)))
        : Infinity;

      let extraCursor = 0;
      const finalizedAssignments = rawShards.workerAssignments.map((ws) => {
        const entry = {
          workerId: ws.workerId,
          shardIds: [...ws.shardIds],
          targets: [...ws.targets],
          requiredFullReadTargets: [...ws.requiredFullReadTargets],
          totalBytes: ws.totalBytes,
          totalLines: ws.totalLines,
          trustBoundaryBytes: ws.trustBoundaryBytes,
          secondaryCorroboration: false,
        };
        if (entry.shardIds.length === 0 && rawShards.length > 0) {
          const fallbackShard = rawShards[extraCursor % rawShards.length];
          extraCursor += 1;
          entry.shardIds = [fallbackShard.id];
          entry.targets = [...fallbackShard.targets];
          entry.requiredFullReadTargets = fallbackShard.requiredFullRead
            ? [...fallbackShard.targets]
            : [];
          entry.totalBytes = fallbackShard.bytes;
          entry.totalLines = fallbackShard.lines;
          entry.trustBoundaryBytes = fallbackShard.requiredFullRead ? fallbackShard.bytes : 0;
          entry.secondaryCorroboration = true;
          const shardWorkers = assignedWorkersByShardId.get(fallbackShard.id);
          if (shardWorkers && !shardWorkers.includes(entry.workerId)) {
            shardWorkers.push(entry.workerId);
          }
          deliberateOverlap.push({
            shardId: fallbackShard.id,
            primaryWorker: fallbackShard.assignedWorker || null,
            secondaryWorker: entry.workerId,
            reason: 'secondary_corroboration_when_workers_exceed_shards',
            targetCount: fallbackShard.targets.length,
          });
        }

        const relPaths = [];
        for (const sid of entry.shardIds) {
          const shard = shardById.get(sid);
          if (!shard) continue;
          for (const f of shard.files) {
            if (f && f.relPath && !relPaths.includes(f.relPath)) {
              relPaths.push(f.relPath);
            }
          }
        }
        const boundedTargets = boundManifestTargetArray(
          entry.targets,
          entry.requiredFullReadTargets,
          perWorkerTargetCap
        );
        const boundedReq = boundManifestTargetArray(
          entry.requiredFullReadTargets,
          entry.requiredFullReadTargets,
          perWorkerTargetCap
        );
        entry.targetCount = entry.targets.length;
        entry.targets = boundedTargets.items;
        entry.requiredFullReadTargets = boundedReq.items;
        if (boundedTargets.truncated) entry.targetsTruncated = true;

        const safeOwns = deriveFlashmobSafeOwns(relPaths, defaultOwns);
        assignmentByHandle.set(entry.workerId, { ...entry, relPaths, safeOwns });
        return entry;
      });

      coverageManifest = {
        totalFiles: scanResult.totalFiles,
        totalBytes: scanResult.totalBytes,
        totalLines: scanResult.totalLines,
        maxShardKb,
        maxShardBytes,
        truncated: Boolean(scanResult.truncated),
        exclusions: inventorySummary.exclusions,
        trustBoundaryFiles: [...rawShards.trustBoundaryFiles],
        deliberateOverlap,
        shards: rawShards.map((s) => {
          const boundedShardTargets = boundManifestTargetArray(
            s.targets,
            s.requiredFullRead ? s.targets : [],
            perShardTargetCap
          );
          const compactTargetLabel =
            s.targets.length > MAX_SHARD_TARGET_LABEL_ITEMS
              ? `${s.targets.slice(0, MAX_SHARD_TARGET_LABEL_ITEMS).join(', ')} (+${s.targets.length - MAX_SHARD_TARGET_LABEL_ITEMS} more)`
              : s.target;
          return {
            id: s.id,
            index: s.index,
            target: compactTargetLabel,
            targets: boundedShardTargets.items,
            targetCount: s.targets.length,
            ...(boundedShardTargets.truncated ? { targetsTruncated: true } : {}),
            relPath: s.relPath,
            lineStart: s.lineStart,
            lineEnd: s.lineEnd,
            linesSpec: s.linesSpec,
            isSplit: s.isSplit,
            chunkIndex: s.chunkIndex,
            chunkCount: s.chunkCount,
            bytes: s.bytes,
            lines: s.lines,
            trustBoundary: s.trustBoundary,
            requiredFullRead: s.requiredFullRead,
            assignedWorker: s.assignedWorker,
            assignedWorkers:
              assignedWorkersByShardId.get(s.id) || (s.assignedWorker ? [s.assignedWorker] : []),
          };
        }),
        workerAssignments: finalizedAssignments,
      };
    }
  }

  const displayTarget =
    explicitDotTarget
      ? ['.']
      : cleanedTargets.length > 0
        ? cleanedTargets
        : coverageManifest !== null || (inventorySummary && inventorySummary.totalFiles > 0)
          ? ['.']
          : ['src', 'lib', 'README.md'];

  const allSlices = selectedPersonas.map((personaId) => {
    const handle = `${personaId}-audit`;
    const lane = PERSONA_TO_LANE[personaId];
    const bucketId = PERSONA_TO_BUCKET[personaId];
    const bucket = BUCKET_BY_ID[bucketId];
    const displayName = OFFICIAL_HANDLES[personaId] || personaId;
    const assignment = assignmentByHandle.get(handle) || null;
    return {
      id: handle,
      lane,
      summary: `${displayName} read-only ${bucket.shortLabel.toLowerCase()} audit: post structured FINDING lines for ${bucket.label}`,
      owns: assignment ? assignment.safeOwns : defaultOwns,
      writes: false,
      doneWhen: `Post structured FINDING lines (or NO_FINDINGS) and COVERAGE lines to board.md covering ${bucket.label}`,
    };
  });

  let baselineBriefContext = null;
  let baselineSummary = null;
  if (hasBaselineInput) {
    if (baselineFindings.length > 0) {
      baselineBriefContext = buildBaselineBriefContext(baselineFindings);
      const baselineRelPaths = baselineFindings.map((f) => f.normPath).filter(Boolean);
      const baselineVerifierOwns = deriveFlashmobSafeOwns(baselineRelPaths, defaultOwns);
      allSlices.push({
        id: BASELINE_VERIFIER_HANDLE,
        lane: 'audit',
        summary: `Dedicated read-only baseline re-verification: check ${baselineFindings.length} prior finding(s) via BASELINE_CHECK without anchoring discovery workers`,
        owns: baselineVerifierOwns,
        writes: false,
        doneWhen: `Post one BASELINE_CHECK line per prior finding (${baselineFindings.length} total) and COVERAGE lines to board.md`,
      });
      baselineSummary = {
        verifierHandle: BASELINE_VERIFIER_HANDLE,
        findingCount: baselineFindings.length,
        briefIncludedCount: baselineBriefContext.includedCount,
        briefOmittedCount: baselineBriefContext.omittedCount,
        findingIds: baselineFindings.map((f) => f.baselineId),
      };
    } else {
      baselineSummary = {
        verifierHandle: null,
        findingCount: 0,
        briefIncludedCount: 0,
        briefOmittedCount: 0,
        findingIds: [],
      };
    }
  }

  const neededSkills = collectFlashmobRequestSkills({ slices: allSlices });
  const neededPersonas = collectFlashmobRequestPersonas({ slices: allSlices });
  const hasExplicitSkillPaths =
    opts.skillPaths !== undefined &&
    opts.skillPaths !== null &&
    typeof opts.skillPaths === 'object' &&
    !Array.isArray(opts.skillPaths);
  const hasExplicitPluginDirs =
    opts.pluginDirs !== undefined &&
    opts.pluginDirs !== null &&
    typeof opts.pluginDirs === 'object' &&
    !Array.isArray(opts.pluginDirs);
  const shouldProbeDisk =
    !hasExplicitSkillPaths ||
    (Array.isArray(opts.extraSearchRoots) && opts.extraSearchRoots.length > 0);
  const shouldProbePluginsDisk =
    !hasExplicitPluginDirs ||
    (Array.isArray(opts.extraSearchRoots) && opts.extraSearchRoots.length > 0);
  const diskSkillPaths = shouldProbeDisk
    ? resolvePersonaSkillPaths(env, host, neededSkills, {
        extraSearchRoots: opts.extraSearchRoots,
        includeHomeRoots: opts.includeHomeRoots,
        stopDir: opts.stopDir,
      })
    : {};
  const skillPaths = hasExplicitSkillPaths
    ? (opts.skillPaths instanceof Map
        ? new Map([...Object.entries(diskSkillPaths), ...opts.skillPaths.entries()])
        : { ...diskSkillPaths, ...opts.skillPaths })
    : diskSkillPaths;
  const diskPluginDirs = shouldProbePluginsDisk
    ? resolvePersonaPluginDirs(env, host, neededPersonas, {
        extraSearchRoots: opts.extraSearchRoots,
        includeHomeRoots: opts.includeHomeRoots,
        stopDir: opts.stopDir,
      })
    : {};
  const pluginDirs = hasExplicitPluginDirs
    ? (opts.pluginDirs instanceof Map
        ? new Map([...Object.entries(diskPluginDirs), ...opts.pluginDirs.entries()])
        : { ...diskPluginDirs, ...opts.pluginDirs })
    : diskPluginDirs;

  const explicitHipsterRequested =
    Array.isArray(opts.personas) &&
    opts.personas.some((p) => String(p).trim().toLowerCase() === 'hipster');
  const effectiveHasWebUi =
    explicitHipsterRequested ? true : detectedHasWebUi;

  // Partition deterministically into waves of <= MAX_WAVE_SLICES (8)
  const userStyleResolver = createUserStyleResolver(env);
  const resolvedCodexEffectiveConfig =
    opts.effectiveConfig ||
    (host === 'codex'
      ? resolveEffectiveCodexConfig({ env, cwd: opts.cwd || null })
      : null);
  const resolvedCodexHostCapabilities =
    opts.hostCapabilities ||
    (host === 'codex'
      ? discoverHostCapabilities({ host: 'codex', env, cwd: opts.cwd || null })
      : null);
  const waves = [];
  for (let offset = 0; offset < allSlices.length; offset += MAX_WAVE_SLICES) {
    const waveIndex = waves.length + 1;
    const waveSlices = allSlices.slice(offset, offset + MAX_WAVE_SLICES);
    const waveName = allSlices.length > MAX_WAVE_SLICES ? `${rawName}-w${waveIndex}` : rawName;
    const planOpts = { skillPaths, pluginDirs, userStyleResolver };
    if (typeof effectiveHasWebUi === 'boolean') {
      planOpts.hasWebUi = effectiveHasWebUi;
    }
    if (resolvedCodexHostCapabilities) {
      planOpts.hostCapabilities = resolvedCodexHostCapabilities;
    }
    if (resolvedCodexEffectiveConfig) {
      planOpts.effectiveConfig = resolvedCodexEffectiveConfig;
    }
    if (host === 'codex' || opts.includeExecutionPolicy) {
      planOpts.includeExecutionPolicy = true;
    }
    const plan = planFlashmob(
      {
        name: waveName,
        host,
        slices: waveSlices,
      },
      planOpts
    );
    const explicitMaxTurns =
      Number.isInteger(opts.maxTurns) && opts.maxTurns >= 10 && opts.maxTurns <= DEFAULT_AGENT_TURN_LIMITS.hardMax
        ? opts.maxTurns
        : null;
    enrichWavePlanWithAuditContract(
      plan,
      waveName,
      assignmentByHandle,
      baselineBriefContext,
      explicitMaxTurns,
      jobVolume,
      defaultCoverageScope,
      defaultCoverageScopeContext
    );
    for (const member of plan.members) {
      if (!member || member.kind === 'monitor' || Number.isInteger(member.recommendedMaxTurns)) continue;
      const assignment = assignmentByHandle.get(member.handle);
      member.recommendedMaxTurns = resolveAuditMemberMaxTurns(assignment, explicitMaxTurns, jobVolume);
    }
    const boardPath = plan.boardPath || `.crew/flashmob/${waveName}/board.md`;
    const monitor = plan.members.find((m) => m && m.kind === 'monitor');
    const waveMembers = plan.members.filter((m) => m && m.kind !== 'monitor');
    for (const m of waveMembers) {
      m.assignmentId = buildAssignmentId({
        assignmentId: m.assignmentId || null,
        auditId: rawName,
        planRevision: 'r1',
        stage: 0,
        wave: waveIndex,
        flashmob: waveName,
        boardPath,
        handle: m.handle,
        kind: m.kind,
      });
    }
    const waveMaxTurns = waveMembers.reduce(
      (maxVal, m) => Math.max(maxVal, Number(m.recommendedMaxTurns || DEFAULT_AGENT_TURN_LIMITS.audit)),
      DEFAULT_AGENT_TURN_LIMITS.audit
    );
    waves.push({
      wave: waveIndex,
      flashmob: waveName,
      boardPath,
      sliceCount: waveSlices.length,
      recommendedMaxTurns: waveMaxTurns,
      personas: waveSlices.map((s) => LANE_SPECS[s.lane].persona),
      members: waveMembers,
      ...(plan.dispatchSchedule ? { dispatchSchedule: plan.dispatchSchedule } : {}),
      activePersonas: [...plan.activePersonas],
      pluginDirs: [...plan.pluginDirs],
      coordinatorActivePersonas: monitor ? [...monitor.activePersonas] : ['flashmob'],
      coordinatorPluginDirs: monitor ? [...monitor.pluginDirs] : [],
      plan,
    });
  }

  const allActivePersonas = [];
  const allPluginDirs = [];
  let recommendedMaxTurns = DEFAULT_AGENT_TURN_LIMITS.audit;
  for (const w of waves) {
    if (Number(w.recommendedMaxTurns || 0) > recommendedMaxTurns) {
      recommendedMaxTurns = w.recommendedMaxTurns;
    }
    for (const p of w.activePersonas || []) {
      if (!allActivePersonas.includes(p)) allActivePersonas.push(p);
    }
    for (const d of w.pluginDirs || []) {
      if (!allPluginDirs.includes(d)) allPluginDirs.push(d);
    }
  }

  const jobWorkBudget = computeWorkAnchoredTurnBudget({
    role: 'audit',
    bytes: jobVolume.totalJobBytes,
    fileCount: jobVolume.totalJobFiles,
    totalJobBytes: jobVolume.totalJobBytes,
    totalJobFiles: jobVolume.totalJobFiles,
    files: jobVolume.files,
    hasTrustBoundary: jobVolume.hasTrustBoundary,
    explicitMaxTurns:
      Number.isInteger(opts.maxTurns) && opts.maxTurns >= 10 && opts.maxTurns <= DEFAULT_AGENT_TURN_LIMITS.hardMax
        ? opts.maxTurns
        : null,
  });

  return {
    schemaVersion: SCHEMA_VERSION,
    mode: 'full-crew-read-only-audit',
    name: rawName,
    host,
    target: displayTarget,
    ...(typeof detectedHasWebUi === 'boolean' ? { hasWebUi: detectedHasWebUi } : {}),
    recommendedMaxTurns,
    workSizing: {
      tier: jobWorkBudget.tier,
      corpusKind: jobWorkBudget.corpusKind,
      totalBytes: jobWorkBudget.totalJobBytes,
      totalFiles: jobWorkBudget.totalJobFiles,
      complexityMultiplier: jobWorkBudget.complexityMultiplier,
      recommendedMaxTurns,
      hardMax: jobWorkBudget.hardMax,
      rationale: jobWorkBudget.rationale,
    },
    turnCapFormat: TURN_CAP_HIT_FORMAT_TEMPLATE,
    activePersonas: allActivePersonas,
    pluginDirs: allPluginDirs,
    totalAgents: allSlices.length,
    waveCount: waves.length,
    buckets: selectedBuckets.map((b) => ({
      id: b.id,
      label: b.label,
      personas: [...b.personas].filter((p) => selectedPersonas.includes(p)),
    })),
    findingFormat: FINDING_FORMAT_TEMPLATE,
    coverageFormat: COVERAGE_FORMAT_TEMPLATE,
    ...(baselineSummary ? { baselineCheckFormat: BASELINE_CHECK_FORMAT_TEMPLATE, baseline: baselineSummary } : {}),
    ...(inventorySummary ? { inventorySummary } : {}),
    coverageManifest,
    boardPaths: waves.map((w) => w.boardPath),
    waves,
  };
}

function attachParsedFindingContext(entry, rawActivation, rawSensitivity, parseOpts = {}) {
  const explicitActivation = normalizeActivationState(rawActivation);
  const explicitSensitivity = normalizeSensitivityLevel(rawSensitivity);
  const effectiveCwd =
    parseOpts && parseOpts.scanDisk !== false && typeof parseOpts.cwd === 'string' && parseOpts.cwd.trim()
      ? parseOpts.cwd
      : null;

  const actInfo = classifyFindingActivation(
    explicitActivation ? { ...entry, activation: explicitActivation } : entry,
    {
      cwd: effectiveCwd,
      graphIndex: (parseOpts && parseOpts.graphIndex) || null,
      appProfile: (parseOpts && parseOpts.appProfile) || null,
      stage0: (parseOpts && parseOpts.stage0) || null,
    }
  );
  const sensInfo = classifyFindingSensitivity(
    explicitSensitivity ? { ...entry, sensitivity: explicitSensitivity } : entry,
    {
      appProfile: (parseOpts && parseOpts.appProfile) || null,
      coverage: (parseOpts && parseOpts.coverage) || null,
      stage0: (parseOpts && parseOpts.stage0) || null,
    }
  );

  entry.activation = actInfo.activation;
  entry.activationSource = explicitActivation ? 'explicit' : 'inferred';
  entry.sensitivity = sensInfo.sensitivity;
  entry.sensitivitySource = explicitSensitivity ? 'explicit' : 'inferred';
  return entry;
}

/**
 * Strictly O(N) parser for a pipe-delimited `FINDING | key=val | ...` line.
 */
function parseStructuredFindingLine(line, senderInfo, boardName, postNumber, parseOpts = {}) {
  const trimmed = line.trim();
  if (!trimmed.toUpperCase().startsWith('FINDING')) return null;
  const pipeIdx = trimmed.indexOf('|');
  if (pipeIdx === -1) return null;

  const rest = trimmed.slice(pipeIdx + 1);
  const parts = rest.split('|');
  const fields = {};
  for (const part of parts) {
    let seg = part.trim();
    if (!seg) continue;
    if (seg.length >= 4 && seg[0] === '[' && seg[seg.length - 1] === ']') {
      seg = seg.slice(1, -1).trim();
    }
    const eqIdx = seg.indexOf('=');
    if (eqIdx === -1) continue;
    const key = seg.slice(0, eqIdx).trim().toLowerCase();
    const val = seg.slice(eqIdx + 1).trim();
    if (key && val) {
      fields[key] = val;
    }
  }

  const title = sanitizeText(fields.title || fields.summary || fields.issue || '', 140);
  if (!title) return null;

  const severity = normalizeSeverity(fields.severity || fields.sev, 'medium');
  const bucket = normalizeBucket(fields.bucket || fields.category || fields.domain, senderInfo.personaId);
  const likelihood = normalizeLikelihood(fields.likelihood || fields.prob || fields.probability, severity);
  const impact = normalizeImpact(fields.impact, severity);
  const orgRisk = normalizeOrgRisk(fields.risk || fields.orgrisk || fields.businessrisk, bucket, senderInfo.personaId);

  const entry = {
    title,
    severity,
    bucket,
    likelihood,
    impact,
    orgRisk,
    location: sanitizeText(fields.location || fields.file || fields.path || fields.area || 'repository', 320),
    evidence: sanitizeText(fields.evidence || fields.details || fields.proof || '', 240),
    recommendation: sanitizeText(fields.recommendation || fields.fix || fields.action || '', 240),
    sourceHandle: senderInfo.handle,
    sourcePersonaId: senderInfo.personaId,
    sourceDisplayName: senderInfo.displayName,
    board: boardName,
    postNumber,
  };
  return attachParsedFindingContext(entry, fields.activation, fields.sensitivity, parseOpts);
}

/**
 * Strictly O(N) parser for fenced ```crew-finding JSON blocks inside a board post.
 */
function parseJsonFindingBlocks(body, senderInfo, boardName, postNumber, parseOpts = {}) {
  const out = [];
  let pos = 0;
  while (pos < body.length) {
    const openIdx = body.indexOf('```crew-finding', pos);
    if (openIdx === -1) break;
    const nlIdx = body.indexOf('\n', openIdx + 15);
    if (nlIdx === -1) break;
    const closeIdx = body.indexOf('```', nlIdx + 1);
    if (closeIdx === -1) break;
    const rawJson = body.slice(nlIdx + 1, closeIdx).trim();
    pos = closeIdx + 3;
    if (!rawJson || rawJson.length > 65536) continue;
    try {
      const parsed = JSON.parse(rawJson);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        const title = sanitizeText(item.title || item.summary || '', 140);
        if (!title) continue;
        const severity = normalizeSeverity(item.severity, 'medium');
        const bucket = normalizeBucket(item.bucket || item.category, senderInfo.personaId);
        const entry = {
          title,
          severity,
          bucket,
          likelihood: normalizeLikelihood(item.likelihood, severity),
          impact: normalizeImpact(item.impact, severity),
          orgRisk: normalizeOrgRisk(item.risk || item.orgRisk, bucket, senderInfo.personaId),
          location: sanitizeText(item.location || item.file || 'repository', 320),
          evidence: sanitizeText(item.evidence || item.details || '', 240),
          recommendation: sanitizeText(item.recommendation || item.fix || '', 240),
          sourceHandle: senderInfo.handle,
          sourcePersonaId: senderInfo.personaId,
          sourceDisplayName: senderInfo.displayName,
          board: boardName,
          postNumber,
        };
        out.push(attachParsedFindingContext(entry, item.activation, item.sensitivity, parseOpts));
      }
    } catch {
      // Ignore malformed optional JSON block
    }
  }
  return out;
}

/**
 * Fallback O(N) parser for severity-tagged markdown bullets like `- [HIGH] Title — details`.
 */
function parseTaggedBulletFinding(line, senderInfo, boardName, postNumber, parseOpts = {}) {
  const trimmed = line.trim();
  if (!trimmed.startsWith('- ') && !trimmed.startsWith('* ')) return null;
  const rest = trimmed.slice(2).trim();
  if (!rest.startsWith('[')) return null;
  const closeBracket = rest.indexOf(']');
  if (closeBracket <= 1 || closeBracket > 16) return null;
  const tag = rest.slice(1, closeBracket).trim().toLowerCase();
  if (!['critical', 'crit', 'p0', 'high', 'p1', 'medium', 'med', 'p2', 'low', 'p3'].includes(tag)) {
    return null;
  }
  const after = rest.slice(closeBracket + 1).trim().replace(/^[:\-—]\s*/, '');
  if (!after) return null;

  let title = after;
  let evidence = '';
  const sepIdx = after.indexOf(' — ') !== -1 ? after.indexOf(' — ') : after.indexOf(' - ');
  if (sepIdx > 3) {
    title = after.slice(0, sepIdx).trim();
    evidence = after.slice(sepIdx + 3).trim();
  }

  const severity = normalizeSeverity(tag, 'medium');
  const bucket = normalizeBucket(null, senderInfo.personaId);
  const entry = {
    title: sanitizeText(title, 140),
    severity,
    bucket,
    likelihood: normalizeLikelihood(null, severity),
    impact: normalizeImpact(null, severity),
    orgRisk: normalizeOrgRisk(null, bucket, senderInfo.personaId),
    location: 'repository',
    evidence: sanitizeText(evidence, 240),
    recommendation: '',
    sourceHandle: senderInfo.handle,
    sourcePersonaId: senderInfo.personaId,
    sourceDisplayName: senderInfo.displayName,
    board: boardName,
    postNumber,
  };
  return attachParsedFindingContext(entry, null, null, parseOpts);
}

const BASELINE_CHECK_KNOWN_KEYS = Object.freeze({
  id: 'id',
  baselineid: 'id',
  baseline_id: 'id',
  status: 'status',
  state: 'status',
  location: 'location',
  file: 'location',
  path: 'location',
  evidence: 'evidence',
  proof: 'evidence',
  details: 'evidence',
  reason: 'evidence',
  notes: 'evidence',
});

const BASELINE_CHECK_VALID_STATUSES = Object.freeze({
  persisting: 'persisting',
  fixed: 'fixed',
  unable_to_verify: 'unable_to_verify',
});

function normalizeBaselineCheckStatus(raw) {
  if (typeof raw !== 'string') return null;
  let norm = raw.trim().toLowerCase();
  if (!norm || norm.length > 32) return null;
  if (norm.includes('-') || norm.includes(' ')) {
    let out = '';
    for (let i = 0; i < norm.length; i += 1) {
      const ch = norm[i];
      out += ch === '-' || ch === ' ' ? '_' : ch;
    }
    norm = out;
  }
  return Object.prototype.hasOwnProperty.call(BASELINE_CHECK_VALID_STATUSES, norm)
    ? BASELINE_CHECK_VALID_STATUSES[norm]
    : null;
}

function stripLeadingBaselineCheckDecorators(rawLine) {
  let s = String(rawLine ?? '').trim();
  for (let pass = 0; pass < 4 && s.length > 0; pass += 1) {
    if (s.startsWith('- ') || s.startsWith('* ') || s.startsWith('+ ') || s.startsWith('> ')) {
      s = s.slice(2).trimStart();
    } else if (s.startsWith('>')) {
      s = s.slice(1).trimStart();
    } else {
      break;
    }
  }
  if (s.length >= 2 && s[0] === '`' && s[s.length - 1] === '`') {
    s = s.slice(1, -1).trim();
  }
  if (s.length >= 4 && s.startsWith('**') && s.endsWith('**')) {
    s = s.slice(2, -2).trim();
  }
  return s;
}

function parseSingleBaselineCheckLine(rawLine, meta = {}) {
  const cleaned = stripLeadingBaselineCheckDecorators(rawLine);
  if (cleaned.length < 15) return null;
  if (cleaned.slice(0, 14).toUpperCase() !== 'BASELINE_CHECK') return null;

  let afterPrefix = 14;
  while (afterPrefix < cleaned.length && (cleaned[afterPrefix] === ' ' || cleaned[afterPrefix] === '\t')) {
    afterPrefix += 1;
  }
  if (afterPrefix >= cleaned.length || cleaned[afterPrefix] !== '|') return null;

  const rest = cleaned.slice(afterPrefix + 1);
  const parts = rest.split('|');
  const fields = { id: '', status: '', location: '', evidence: '' };
  let lastKey = null;

  for (let i = 0; i < parts.length; i += 1) {
    const rawSeg = parts[i];
    const trimmedSeg = rawSeg.trim();
    const eqIdx = trimmedSeg.indexOf('=');
    let matchedKey = null;
    if (eqIdx > 0 && eqIdx <= 24) {
      const candKey = trimmedSeg.slice(0, eqIdx).trim().toLowerCase();
      if (Object.prototype.hasOwnProperty.call(BASELINE_CHECK_KNOWN_KEYS, candKey)) {
        matchedKey = BASELINE_CHECK_KNOWN_KEYS[candKey];
      }
    }

    if (matchedKey) {
      const rawEqIdx = rawSeg.indexOf('=');
      fields[matchedKey] =
        matchedKey === 'evidence'
          ? rawSeg.slice(rawEqIdx + 1).trimStart()
          : trimmedSeg.slice(eqIdx + 1).trim();
      lastKey = matchedKey;
    } else if (lastKey === 'evidence') {
      // Preserve literal `|` / `||` inside code evidence snippets (ignore empty trailing pipe)
      if (!(i === parts.length - 1 && trimmedSeg === '')) {
        fields.evidence = `${fields.evidence}|${rawSeg}`;
      }
    } else {
      lastKey = null;
    }
  }

  const id = sanitizeBaselineId(fields.id);
  if (!id) return null;
  const status = normalizeBaselineCheckStatus(fields.status);
  if (!status) return null;

  const location = sanitizeText(fields.location || '', 320);
  const evidence = sanitizeText(fields.evidence || '', 320);

  const entry = {
    id,
    status,
    location,
    evidence,
  };
  if (meta && typeof meta === 'object') {
    if (typeof meta.handle === 'string' && meta.handle.trim()) entry.handle = meta.handle.trim();
    if (typeof meta.personaId === 'string' && meta.personaId.trim()) entry.personaId = meta.personaId.trim();
    if (typeof meta.displayName === 'string' && meta.displayName.trim()) entry.displayName = meta.displayName.trim();
    if (typeof meta.board === 'string' && meta.board.trim()) entry.board = meta.board.trim();
    if (Number.isInteger(meta.postNumber)) entry.postNumber = meta.postNumber;
  }
  return entry;
}

/**
 * Strictly O(N), regex-free parser extracting `BASELINE_CHECK | id=... |
 * status=persisting|fixed|unable_to_verify | location=... | evidence=...`
 * records from a board post body.
 */
function parseBaselineChecks(postBody, meta = {}) {
  if (typeof postBody !== 'string' || postBody.length === 0) return [];
  const checks = [];
  const lines = postBody.split('\n');
  let inFence = false;
  let allowInsideFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    if (checks.length >= MAX_BASELINE_CHECKS_PER_POST) break;
    const trimmed = lines[i].trim();
    if (trimmed.startsWith('```')) {
      if (!inFence) {
        inFence = true;
        const fenceTag = trimmed.slice(3).trim().toLowerCase();
        allowInsideFence = fenceTag === 'baseline-check' || fenceTag === 'crew-baseline-check';
      } else {
        inFence = false;
        allowInsideFence = false;
      }
      continue;
    }
    if (inFence && !allowInsideFence) continue;
    if (!trimmed) continue;

    const parsed = parseSingleBaselineCheckLine(trimmed, meta);
    if (parsed) {
      checks.push(parsed);
    }
  }

  return checks;
}

/**
 * Parse all findings, coverage records (`COVERAGE` and legacy `NOT CHECKED`),
 * baseline checks (`BASELINE_CHECK`), and participating Crew agents from a
 * single board.md text.
 */
function parseFindingsFromBoard(boardText, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const parsed = parseBoard(boardText);
  const findings = [];
  const coverageEntries = [];
  const baselineChecks = [];
  const participants = new Map();

  for (const post of parsed.posts) {
    const senderInfo = resolvePersonaFromHandle(post.from);
    if (senderInfo.handle !== 'coordinator' && senderInfo.handle !== 'monitor') {
      if (!participants.has(senderInfo.handle)) {
        participants.set(senderInfo.handle, {
          handle: senderInfo.handle,
          personaId: senderInfo.personaId,
          displayName: senderInfo.displayName,
          defaultBucket: normalizeBucket(null, senderInfo.personaId),
          posts: 0,
        });
      }
      participants.get(senderInfo.handle).posts += 1;
    }

    if (senderInfo.handle === 'coordinator' || senderInfo.handle === 'monitor') {
      continue;
    }

    const body = String(post.body || '');
    const postCoverage = parseCoverageEntries(body, {
      handle: senderInfo.handle,
      agent: senderInfo.handle,
      personaId: senderInfo.personaId,
      displayName: senderInfo.displayName,
      board: parsed.flashmob,
      postNumber: post.number,
      cwd: opts.cwd || null,
    });
    for (const ce of postCoverage) {
      coverageEntries.push(ce);
    }

    const postBaselineChecks = parseBaselineChecks(body, {
      handle: senderInfo.handle,
      personaId: senderInfo.personaId,
      displayName: senderInfo.displayName,
      board: parsed.flashmob,
      postNumber: post.number,
    });
    for (const bc of postBaselineChecks) {
      if (baselineChecks.length < MAX_TOTAL_FINDINGS * 2) {
        baselineChecks.push(bc);
      }
    }

    const jsonFindings = parseJsonFindingBlocks(body, senderInfo, parsed.flashmob, post.number, opts);
    for (const f of jsonFindings) {
      if (findings.length < MAX_FINDINGS_PER_BOARD) findings.push(f);
    }

    const lines = body.split('\n');
    let inFence = false;
    for (const rawLine of lines) {
      const stripped = rawLine.trim();
      if (stripped.startsWith('```')) {
        inFence = !inFence;
        continue;
      }
      if (inFence) continue;
      if (findings.length >= MAX_FINDINGS_PER_BOARD) break;

      const structured = parseStructuredFindingLine(stripped, senderInfo, parsed.flashmob, post.number, opts);
      if (structured) {
        findings.push(structured);
        continue;
      }
      const bullet = parseTaggedBulletFinding(stripped, senderInfo, parsed.flashmob, post.number, opts);
      if (bullet) {
        findings.push(bullet);
      }
    }
  }

  return {
    flashmob: parsed.flashmob,
    postCount: parsed.posts.length,
    participants: [...participants.values()],
    findings,
    coverageEntries,
    baselineChecks,
  };
}

const DEFAULT_LOCATION_PROXIMITY_LINES = 15;
const MAX_REPO_INDEX_FILES = 5000;
const MAX_REPO_INDEX_DEPTH = 32;
const MAX_PATH_SUFFIX_SEGMENTS = 24;

const GENERIC_LOCATION_PLACEHOLDERS = new Set([
  '',
  '.',
  '-',
  '*',
  'repository',
  'repo',
  'project',
  'unknown',
  'n/a',
  'na',
  'none',
  'null',
  'unspecified',
]);

const REPO_INDEX_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.crew',
  '.maestro',
  '.claude',
  '.codex',
  '.cursor',
  '.gemini',
  '.grok',
  '.worktrees',
  'worktrees',
  '.sloptimize',
  '.e2e-artifacts',
  'rustygraphify-out',
  '.propellerhead-graph',
  'target',
  'dist',
  'build',
  '.next',
  '__pycache__',
  '.venv',
  'venv',
]);

const WORKSPACE_CONTAINER_DIRS = new Set([
  'dev',
  'dev-shit',
  'code',
  'repos',
  'projects',
  'work',
  'workspace',
  'workspaces',
  'git',
  'github',
  'src',
  'documents',
  'desktop',
]);

const NON_WORKSPACE_HOME_DIRS = new Set([
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.config',
  '.local',
  '.cache',
  '.npm',
  '.cargo',
  '.rustup',
  'library',
  'appdata',
]);

const WORKSPACE_ROOT_FIRST_SEGMENTS = new Set([
  'workspaces',
  'workspace',
  'root',
  'tmp',
  'var',
  'private',
  'opt',
  'srv',
  'mnt',
  'volumes',
]);

const REPO_INDEX_INPUT_CACHE = new WeakMap();

function isAsciiDigit(code) {
  return code >= 48 && code <= 57;
}

function isAsciiAlpha(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function hasPathIdentifierChar(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (isAsciiAlpha(code) || isAsciiDigit(code) || code === 95 || code >= 0x80) {
      return true;
    }
  }
  return false;
}

function isWindowsDriveColon(str, idx) {
  return idx === 1 && str.length >= 2 && isAsciiAlpha(str.charCodeAt(0));
}

function readPositiveLineAnchor(str, startIdx) {
  let idx = startIdx;
  if (idx < str.length && (str[idx] === 'L' || str[idx] === 'l')) {
    idx += 1;
  }
  const digitStart = idx;
  while (idx < str.length && isAsciiDigit(str.charCodeAt(idx))) {
    idx += 1;
  }
  const digitLen = idx - digitStart;
  if (digitLen < 1 || digitLen > 9) return null;
  const value = Math.max(1, Number(str.slice(digitStart, idx)));

  if (idx < str.length && (str[idx] === 'C' || str[idx] === 'c')) {
    const colStart = idx + 1;
    let colIdx = colStart;
    while (colIdx < str.length && isAsciiDigit(str.charCodeAt(colIdx))) {
      colIdx += 1;
    }
    if (colIdx === colStart || colIdx - colStart > 6) return null;
    idx = colIdx;
  }
  return { value, nextIdx: idx };
}

function parseLineRangeToken(rawToken) {
  if (typeof rawToken !== 'string') return null;
  const tok = rawToken.trim();
  if (!tok || tok.length > 32) return null;

  const first = readPositiveLineAnchor(tok, 0);
  if (!first) return null;

  let i = first.nextIdx;
  while (i < tok.length && (tok[i] === ' ' || tok[i] === '\t')) i += 1;
  if (i === tok.length) {
    return { lineStart: first.value, lineEnd: first.value };
  }

  if (tok[i] === '-' || tok[i] === '\u2013' || tok[i] === '\u2014') {
    i += 1;
  } else if (tok[i] === '.' && tok[i + 1] === '.') {
    i += 2;
  } else {
    return null;
  }

  while (i < tok.length && (tok[i] === ' ' || tok[i] === '\t')) i += 1;
  const second = readPositiveLineAnchor(tok, i);
  if (!second || second.nextIdx !== tok.length) return null;

  return {
    lineStart: Math.min(first.value, second.value),
    lineEnd: Math.max(first.value, second.value),
  };
}

function stripOuterLocationWrappers(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let start = 0;
  let end = raw.length;

  while (start < end) {
    const c = raw.charCodeAt(start);
    if (c <= 0x20 || c === 0x7f) start += 1;
    else break;
  }
  while (end > start) {
    const c = raw.charCodeAt(end - 1);
    if (c <= 0x20 || c === 0x7f) end -= 1;
    else break;
  }

  for (let pass = 0; pass < 2 && end - start >= 2; pass += 1) {
    const first = raw[start];
    const last = raw[end - 1];
    if ((first === '`' && last === '`') || (first === '"' && last === '"') || (first === "'" && last === "'")) {
      start += 1;
      end -= 1;
      while (start < end && raw.charCodeAt(start) <= 0x20) start += 1;
      while (end > start && raw.charCodeAt(end - 1) <= 0x20) end -= 1;
    } else {
      break;
    }
  }

  if (start >= end) return '';
  // Replace any interior control bytes with a space in a single O(N) pass
  let hasCtrl = false;
  for (let i = start; i < end; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      hasCtrl = true;
      break;
    }
  }
  if (!hasCtrl) return raw.slice(start, end);
  let out = '';
  for (let i = start; i < end; i += 1) {
    const code = raw.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : raw[i];
  }
  return out.trim();
}

function trimTrailingLocationPunct(str) {
  let end = str.length;
  while (end > 0) {
    const ch = str[end - 1];
    if (ch === ' ' || ch === '\t' || ch === ',' || ch === ';' || ch === ':') {
      end -= 1;
    } else {
      break;
    }
  }
  return str.slice(0, end);
}

/**
 * Split trailing line specifiers (`:1059`, `:940-1140`, `:1059:12`, `#L940-L1140`,
 * ` (lines 940-1140)`) cleanly in strictly O(1) bounded tail time with zero regexes.
 */
function splitTrailingLineSpecifier(cleanedInput) {
  const s = cleanedInput;
  if (!s) return { pathPart: '', lineStart: null, lineEnd: null };

  // 1. Parenthesized trailing line range: `app.py (lines 940-1140)`, `app.py (line 1059)`
  if (s[s.length - 1] === ')') {
    const minOpen = Math.max(1, s.length - 48);
    let openIdx = -1;
    for (let i = s.length - 2; i >= minOpen; i -= 1) {
      if (s[i] === '(') {
        openIdx = i;
        break;
      }
    }
    if (openIdx >= 1) {
      let inner = s.slice(openIdx + 1, -1).trim();
      const innerLower = inner.toLowerCase();
      if (
        innerLower.startsWith('lines') &&
        inner.length > 5 &&
        (inner[5] === ' ' || inner[5] === '\t' || inner[5] === ':')
      ) {
        inner = inner.slice(5).trim();
        if (inner.startsWith(':')) inner = inner.slice(1).trim();
      } else if (
        innerLower.startsWith('line') &&
        inner.length > 4 &&
        (inner[4] === ' ' || inner[4] === '\t' || inner[4] === ':')
      ) {
        inner = inner.slice(4).trim();
        if (inner.startsWith(':')) inner = inner.slice(1).trim();
      }
      const parsed = parseLineRangeToken(inner);
      if (parsed) {
        const pathPart = s.slice(0, openIdx).trimEnd();
        if (pathPart) {
          return { pathPart, lineStart: parsed.lineStart, lineEnd: parsed.lineEnd };
        }
      }
    }
  }

  // 2. Hash anchor: `app.py#L940-L1140`, `app.py#L1059`, `app.py#940-1140`
  const minHash = Math.max(1, s.length - 36);
  let hashIdx = -1;
  for (let i = s.length - 1; i >= minHash; i -= 1) {
    if (s[i] === '#') {
      hashIdx = i;
      break;
    }
  }
  if (hashIdx >= 1) {
    const parsed = parseLineRangeToken(s.slice(hashIdx + 1));
    if (parsed) {
      const pathPart = s.slice(0, hashIdx).trimEnd();
      if (pathPart) {
        return { pathPart, lineStart: parsed.lineStart, lineEnd: parsed.lineEnd };
      }
    }
  }

  // 3. Colon line / range / line:col: `app.py:1059`, `app.py:940-1140`, `app.py:1059:12`
  const minColon = Math.max(1, s.length - 36);
  let lastColon = -1;
  for (let i = s.length - 1; i >= minColon; i -= 1) {
    if (s[i] === ':') {
      lastColon = i;
      break;
    }
  }
  if (lastColon >= 1 && !isWindowsDriveColon(s, lastColon)) {
    const tail1 = s.slice(lastColon + 1).trim();
    const minPrevColon = Math.max(1, lastColon - 16);
    let prevColon = -1;
    for (let i = lastColon - 1; i >= minPrevColon; i -= 1) {
      if (s[i] === ':') {
        prevColon = i;
        break;
      }
    }
    if (prevColon >= 1 && !isWindowsDriveColon(s, prevColon)) {
      const mid = s.slice(prevColon + 1, lastColon).trim();
      const midIsSingle =
        mid.length > 0 &&
        !mid.includes('-') &&
        !mid.includes('.') &&
        !mid.includes('\u2013') &&
        !mid.includes('\u2014');
      const midParsed = midIsSingle ? parseLineRangeToken(mid) : null;
      const colParsed =
        tail1.length > 0 && tail1[0] !== 'L' && tail1[0] !== 'l' ? parseLineRangeToken(tail1) : null;
      if (midParsed && colParsed) {
        const pathPart = s.slice(0, prevColon).trimEnd();
        if (pathPart) {
          return { pathPart, lineStart: midParsed.lineStart, lineEnd: midParsed.lineEnd };
        }
      }
    }

    const parsed = parseLineRangeToken(tail1);
    if (parsed) {
      const pathPart = s.slice(0, lastColon).trimEnd();
      if (pathPart) {
        return { pathPart, lineStart: parsed.lineStart, lineEnd: parsed.lineEnd };
      }
    }
  }

  // 4. Unparenthesized trailing ` lines 940-1140` / `, line 1059`
  const winStart = Math.max(0, s.length - 40);
  const tailLower = s.slice(winStart).toLowerCase();
  for (const kw of [' lines ', ' line ']) {
    const relIdx = tailLower.lastIndexOf(kw);
    if (relIdx !== -1) {
      const absIdx = winStart + relIdx;
      const parsed = parseLineRangeToken(s.slice(absIdx + kw.length));
      if (parsed) {
        const prefix = trimTrailingLocationPunct(s.slice(0, absIdx));
        if (prefix && (prefix.includes('/') || prefix.includes('\\') || prefix.includes('.'))) {
          return { pathPart: prefix, lineStart: parsed.lineStart, lineEnd: parsed.lineEnd };
        }
      }
    }
  }

  return { pathPart: s, lineStart: null, lineEnd: null };
}

function normalizeRawPathString(rawPath) {
  if (typeof rawPath !== 'string') {
    return { path: '', segments: [], isAbs: false, isWindows: false, drivePrefix: '', hadDotDot: false, escapedRoot: false };
  }
  let s = rawPath.trim();
  if (!s) {
    return { path: '', segments: [], isAbs: false, isWindows: false, drivePrefix: '', hadDotDot: false, escapedRoot: false };
  }

  const lowerHead = s.slice(0, 17).toLowerCase();
  if (lowerHead.startsWith('file://localhost/')) {
    s = s.slice(16);
  } else if (lowerHead.startsWith('file:///')) {
    s = s.slice(7);
  } else if (lowerHead.startsWith('file://')) {
    s = s.slice(7);
  }

  if (s.includes('\\')) {
    let converted = '';
    for (let i = 0; i < s.length; i += 1) {
      converted += s[i] === '\\' ? '/' : s[i];
    }
    s = converted;
  }

  // Handle `file:///C:/...` -> `/C:/...` -> `C:/...`
  if (s.length >= 3 && s[0] === '/' && isAsciiAlpha(s.charCodeAt(1)) && s[2] === ':') {
    s = s.slice(1);
  }

  let isAbs = false;
  let isWindows = false;
  let drivePrefix = '';
  let rest = s;

  if (s.length >= 2 && isAsciiAlpha(s.charCodeAt(0)) && s[1] === ':' && (s.length === 2 || s[2] === '/')) {
    isAbs = true;
    isWindows = true;
    drivePrefix = s.slice(0, 2);
    rest = s.slice(2);
  } else if (s.startsWith('/')) {
    isAbs = true;
    drivePrefix = '/';
    rest = s.slice(1);
  }

  const rawParts = rest.split('/');
  const segments = [];
  let hadDotDot = false;
  let escapedRoot = false;
  for (let i = 0; i < rawParts.length; i += 1) {
    const part = rawParts[i];
    if (!part || part === '.') continue;
    if (part === '..') {
      hadDotDot = true;
      if (segments.length > 0 && segments[segments.length - 1] !== '..') {
        segments.pop();
      } else if (!isAbs) {
        segments.push('..');
      } else {
        escapedRoot = true;
      }
      continue;
    }
    segments.push(part);
  }

  let joined;
  if (isWindows) {
    joined = segments.length > 0 ? `${drivePrefix}/${segments.join('/')}` : `${drivePrefix}/`;
  } else if (isAbs) {
    joined = segments.length > 0 ? `/${segments.join('/')}` : '/';
  } else {
    joined = segments.join('/');
  }

  return { path: joined, segments, isAbs, isWindows, drivePrefix, hadDotDot, escapedRoot };
}

function stripMacPrivateAlias(posixPath) {
  if (posixPath === '/private/var') return '/var';
  if (posixPath.startsWith('/private/var/')) return `/var/${posixPath.slice(13)}`;
  if (posixPath === '/private/tmp') return '/tmp';
  if (posixPath.startsWith('/private/tmp/')) return `/tmp/${posixPath.slice(13)}`;
  return posixPath;
}

function stripCwdPrefix(normTarget, rawCwd, platformHint) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim()) {
    return { stripped: false, relPath: null };
  }
  const normCwd = normalizeRawPathString(rawCwd);
  if (!normCwd.path || normCwd.path === '/' || (normCwd.isWindows && normCwd.segments.length === 0)) {
    return { stripped: false, relPath: null };
  }
  if (normTarget.isAbs !== normCwd.isAbs) {
    return { stripped: false, relPath: null };
  }

  const caseInsensitive = normTarget.isWindows || normCwd.isWindows || platformHint === 'win32';
  let cPath = normCwd.path;
  while (cPath.length > 1 && cPath.endsWith('/')) {
    cPath = cPath.slice(0, -1);
  }

  if (caseInsensitive) {
    const tLower = normTarget.path.toLowerCase();
    const cLower = cPath.toLowerCase();
    if (tLower === cLower) return { stripped: true, relPath: '' };
    if (tLower.startsWith(`${cLower}/`)) {
      return { stripped: true, relPath: normTarget.path.slice(cPath.length + 1) };
    }
    return { stripped: false, relPath: null };
  }

  if (normTarget.path === cPath) return { stripped: true, relPath: '' };
  if (normTarget.path.startsWith(`${cPath}/`)) {
    return { stripped: true, relPath: normTarget.path.slice(cPath.length + 1) };
  }

  const tAlias = stripMacPrivateAlias(normTarget.path);
  const cAlias = stripMacPrivateAlias(cPath);
  if (tAlias === cAlias) return { stripped: true, relPath: '' };
  if (tAlias.startsWith(`${cAlias}/`)) {
    return { stripped: true, relPath: tAlias.slice(cAlias.length + 1) };
  }
  return { stripped: false, relPath: null };
}

function recordPathSuffixes(filePath, suffixToPath) {
  const register = (key) => {
    if (!suffixToPath.has(key)) {
      suffixToPath.set(key, filePath);
    } else if (suffixToPath.get(key) !== filePath) {
      suffixToPath.set(key, null);
    }
  };

  register(filePath);
  let count = 0;
  let searchFrom = filePath.length - 1;
  while (searchFrom > 0 && count < MAX_PATH_SUFFIX_SEGMENTS) {
    const slashIdx = filePath.lastIndexOf('/', searchFrom);
    if (slashIdx <= 0) break;
    const suffix = filePath.slice(slashIdx + 1);
    if (suffix) {
      register(suffix);
      count += 1;
    }
    searchFrom = slashIdx - 1;
  }
}

function normalizeCleanRepoRelPath(raw) {
  if (typeof raw !== 'string') return null;
  const norm = normalizeRawPathString(raw);
  if (!norm.path || norm.isAbs) return null;
  if (norm.segments[0] === '..') return null;
  if (GENERIC_LOCATION_PLACEHOLDERS.has(norm.path.toLowerCase()) || !hasPathIdentifierChar(norm.path)) {
    return null;
  }
  return norm.path;
}

function normalizeTargetPrefixes(targetPrefixes) {
  if (!targetPrefixes) return [];
  const list = Array.isArray(targetPrefixes)
    ? targetPrefixes
    : typeof targetPrefixes === 'string'
      ? targetPrefixes.split(',')
      : [];
  const out = [];
  for (const item of list) {
    const clean = normalizeCleanRepoRelPath(String(item || ''));
    if (clean && !out.includes(clean)) {
      out.push(clean);
    }
  }
  return out;
}

function getWorkspaceSuffixCandidates(normObj) {
  if (!normObj || !normObj.isAbs || normObj.segments.length < 2) return [];
  const firstLower = normObj.segments[0].toLowerCase();
  let minSeg = -1;
  if (firstLower === 'users' || firstLower === 'home') {
    minSeg = 2;
  } else if (WORKSPACE_ROOT_FIRST_SEGMENTS.has(firstLower)) {
    minSeg = 1;
  } else {
    return [];
  }
  if (normObj.segments.length <= minSeg) return [];

  // Locate slash offsets directly in `normObj.path` in O(N) without quadratic slice/join
  const p = normObj.path;
  const startOffset = normObj.isWindows ? normObj.drivePrefix.length : 0;
  const slashOffsets = [];
  for (let i = startOffset; i < p.length; i += 1) {
    if (p[i] === '/') slashOffsets.push(i);
  }
  // `slashOffsets[k]` precedes `segments[k]`
  if (slashOffsets.length <= minSeg) return [];

  const eligibleOffsets = slashOffsets.slice(minSeg);
  let chosenOffsets;
  if (eligibleOffsets.length <= MAX_PATH_SUFFIX_SEGMENTS) {
    chosenOffsets = eligibleOffsets;
  } else {
    chosenOffsets = [
      ...eligibleOffsets.slice(0, 4),
      ...eligibleOffsets.slice(-(MAX_PATH_SUFFIX_SEGMENTS - 4)),
    ];
  }

  const out = [];
  for (let i = 0; i < chosenOffsets.length; i += 1) {
    const suffix = p.slice(chosenOffsets[i] + 1);
    if (suffix) out.push(suffix);
  }
  return out;
}

function inferWorkspaceRelativeFromObserved(normObj) {
  if (!normObj || !normObj.isAbs) return null;
  const segs = normObj.segments;
  if (segs.length < 4) return null;
  const firstLower = segs[0].toLowerCase();
  if (firstLower !== 'users' && firstLower !== 'home') return null;

  const third = segs[2];
  const thirdLower = third.toLowerCase();
  if (NON_WORKSPACE_HOME_DIRS.has(thirdLower)) return null;
  // Exclude arbitrary hidden home dirs except explicit worktree/crew containers
  if (third.startsWith('.') && thirdLower !== '.worktrees' && thirdLower !== '.crew-homes') {
    return null;
  }

  // GitHub Actions `<home>/<runner>/work/<repo>/<repo>/<rel...>`
  if (
    thirdLower === 'work' &&
    segs.length >= 6 &&
    segs[3].toLowerCase() === segs[4].toLowerCase()
  ) {
    return segs.slice(5).join('/');
  }

  // `<home>/<user>/<container>/<repo>/<rel...>`
  if (WORKSPACE_CONTAINER_DIRS.has(thirdLower) && segs.length >= 5) {
    return segs.slice(4).join('/');
  }

  // `<home>/<user>/<repo>/<rel...>`
  return segs.slice(3).join('/');
}

function scanCwdFilesBounded(cwd, maxFiles = MAX_REPO_INDEX_FILES) {
  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) return [];
  const cap = Number.isInteger(maxFiles) && maxFiles > 0 ? Math.min(maxFiles, MAX_REPO_INDEX_FILES * 4) : MAX_REPO_INDEX_FILES;
  let rootDir;
  const visitedDirs = new Set();
  try {
    rootDir = path.resolve(cwd);
    const rootSt = fs.lstatSync(rootDir);
    if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) return [];
    if (typeof rootSt.ino === 'number' && rootSt.ino !== 0) {
      visitedDirs.add(`${rootSt.dev}:${rootSt.ino}`);
    }
  } catch {
    return [];
  }

  const files = [];
  const stack = [{ dir: rootDir, relPrefix: '', depth: 0 }];
  while (stack.length > 0 && files.length < cap) {
    const { dir, relPrefix, depth } = stack.pop();
    if (depth > MAX_REPO_INDEX_DEPTH) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => lexCompare(b.name, a.name));
    for (let i = 0; i < entries.length; i += 1) {
      if (files.length >= cap) break;
      const entry = entries[i];
      if (entry.isSymbolicLink()) continue;
      if (REPO_INDEX_SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      let st;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        if (typeof st.ino === 'number' && st.ino !== 0) {
          const id = `${st.dev}:${st.ino}`;
          if (visitedDirs.has(id)) continue;
          visitedDirs.add(id);
        }
        stack.push({ dir: full, relPrefix: rel, depth: depth + 1 });
      } else if (st.isFile()) {
        files.push(rel);
      }
    }
  }
  files.sort(lexCompare);
  return files;
}

function createRepoFileIndexFromPaths(verifiedPaths = [], observedVirtualPaths = []) {
  const files = new Set();
  const suffixToPath = new Map();

  for (const raw of verifiedPaths) {
    const clean = normalizeCleanRepoRelPath(raw);
    if (clean && !files.has(clean)) {
      files.add(clean);
      recordPathSuffixes(clean, suffixToPath);
    }
  }

  const virtualCandidates = [];
  const virtualSeen = new Set();
  for (const raw of observedVirtualPaths) {
    const clean = normalizeCleanRepoRelPath(raw);
    if (!clean || files.has(clean) || suffixToPath.has(clean) || virtualSeen.has(clean)) {
      continue;
    }
    virtualSeen.add(clean);
    let segCount = 1;
    for (let i = 0; i < clean.length; i += 1) {
      if (clean[i] === '/') segCount += 1;
    }
    virtualCandidates.push({ path: clean, segCount });
  }

  if (virtualCandidates.length > 0) {
    virtualCandidates.sort((a, b) => b.segCount - a.segCount || lexCompare(a.path, b.path));
    const dominatedSuffixes = new Set();
    for (const item of virtualCandidates) {
      if (dominatedSuffixes.has(item.path)) continue;
      files.add(item.path);
      recordPathSuffixes(item.path, suffixToPath);

      let count = 0;
      let searchFrom = item.path.length - 1;
      while (searchFrom > 0 && count < MAX_PATH_SUFFIX_SEGMENTS) {
        const slashIdx = item.path.lastIndexOf('/', searchFrom);
        if (slashIdx <= 0) break;
        dominatedSuffixes.add(item.path.slice(slashIdx + 1));
        count += 1;
        searchFrom = slashIdx - 1;
      }
    }
  }

  return {
    __isRepoFileIndex: true,
    files,
    suffixToPath,
  };
}

/**
 * Build a bounded, symlink-safe repository file & unambiguous-suffix index from
 * `--cwd` (when available on disk) and/or observed board locations.
 */
function buildRepoFileIndex(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : null;
  const targetPrefixes = normalizeTargetPrefixes(opts.targetPrefixes);
  const diskPaths = Array.isArray(opts.files)
    ? opts.files
    : opts.scanDisk === false || !cwd
      ? []
      : scanCwdFilesBounded(cwd, opts.maxFiles);

  const prelimIndex = createRepoFileIndexFromPaths(diskPaths, []);
  const observedRaw = Array.isArray(opts.observedLocations) ? opts.observedLocations : [];
  const observedVirtual = [];

  for (const rawLoc of observedRaw) {
    const unwrapped = stripOuterLocationWrappers(typeof rawLoc === 'string' ? rawLoc : '');
    if (!unwrapped || GENERIC_LOCATION_PLACEHOLDERS.has(unwrapped.toLowerCase())) continue;
    const { pathPart } = splitTrailingLineSpecifier(unwrapped);
    if (!pathPart) continue;
    const normObj = normalizeRawPathString(pathPart);
    if (!normObj.path || GENERIC_LOCATION_PLACEHOLDERS.has(normObj.path.toLowerCase())) continue;

    if (!normObj.isAbs) {
      if (normObj.segments[0] !== '..') {
        observedVirtual.push(normObj.path);
      }
      continue;
    }

    const cwdStrip = stripCwdPrefix(normObj, cwd, opts.platform);
    if (cwdStrip.stripped) {
      if (cwdStrip.relPath) observedVirtual.push(cwdStrip.relPath);
      continue;
    }

    // Check if workspace path already matches disk index or explicit targetPrefixes
    const wsCandidates = getWorkspaceSuffixCandidates(normObj);
    let matched = null;
    for (const cand of wsCandidates) {
      if (prelimIndex.files.has(cand)) {
        matched = cand;
        break;
      }
    }
    if (!matched && targetPrefixes.length > 0) {
      for (const cand of wsCandidates) {
        if (targetPrefixes.some((tp) => cand === tp || cand.startsWith(`${tp}/`))) {
          matched = cand;
          break;
        }
      }
    }
    if (!matched) {
      matched = inferWorkspaceRelativeFromObserved(normObj);
    }
    if (matched) {
      observedVirtual.push(matched);
    }
  }

  return createRepoFileIndexFromPaths(diskPaths, observedVirtual);
}

function normalizeRepoFileIndexInput(repoFileIndex) {
  if (!repoFileIndex) return null;
  if (repoFileIndex.__isRepoFileIndex === true) return repoFileIndex;
  if (Array.isArray(repoFileIndex) || repoFileIndex instanceof Set) {
    let cached = REPO_INDEX_INPUT_CACHE.get(repoFileIndex);
    if (!cached) {
      cached = createRepoFileIndexFromPaths(repoFileIndex, []);
      REPO_INDEX_INPUT_CACHE.set(repoFileIndex, cached);
    }
    return cached;
  }
  if (typeof repoFileIndex === 'object') {
    if (repoFileIndex.files instanceof Set && repoFileIndex.suffixToPath instanceof Map) {
      return repoFileIndex;
    }
    if (Array.isArray(repoFileIndex.files) || repoFileIndex.files instanceof Set) {
      return createRepoFileIndexFromPaths(repoFileIndex.files, []);
    }
  }
  return null;
}

function formatCanonicalLocation(normPath, lineStart, lineEnd) {
  if (!normPath) return 'repository';
  if (!Number.isInteger(lineStart) || !Number.isInteger(lineEnd)) return normPath;
  if (lineStart === lineEnd) return `${normPath}:${lineStart}`;
  return `${normPath}:${lineStart}-${lineEnd}`;
}

function rawPathStartedInsideCwd(rawPathPart, rawCwd, platformHint) {
  if (typeof rawPathPart !== 'string' || typeof rawCwd !== 'string' || !rawCwd.trim()) {
    return false;
  }
  const normCwd = normalizeRawPathString(rawCwd);
  if (!normCwd.isAbs || !normCwd.path || normCwd.path === '/') return false;
  let cPath = normCwd.path;
  while (cPath.length > 1 && cPath.endsWith('/')) cPath = cPath.slice(0, -1);

  let s = rawPathPart.trim();
  const lowerHead = s.slice(0, 17).toLowerCase();
  if (lowerHead.startsWith('file://localhost/')) s = s.slice(16);
  else if (lowerHead.startsWith('file:///')) s = s.slice(7);
  else if (lowerHead.startsWith('file://')) s = s.slice(7);
  if (s.includes('\\')) {
    let out = '';
    for (let i = 0; i < s.length; i += 1) out += s[i] === '\\' ? '/' : s[i];
    s = out;
  }
  if (s.length >= 3 && s[0] === '/' && isAsciiAlpha(s.charCodeAt(1)) && s[2] === ':') {
    s = s.slice(1);
  }

  const caseInsensitive = normCwd.isWindows || platformHint === 'win32';
  if (caseInsensitive) {
    const sLower = s.toLowerCase();
    const cLower = cPath.toLowerCase();
    return sLower === cLower || sLower.startsWith(`${cLower}/`);
  }
  if (s === cPath || s.startsWith(`${cPath}/`)) return true;
  const sAlias = stripMacPrivateAlias(s);
  const cAlias = stripMacPrivateAlias(cPath);
  return sAlias === cAlias || sAlias.startsWith(`${cAlias}/`);
}

/**
 * Pure, strictly O(N) location parser & repo-relative path normalizer.
 *
 * - Splits trailing line specifiers (`:1059`, `:940-1140`, `:1059:12`, `#L940-L1140`,
 *   ` (lines 940-1140)`) into `{ lineStart, lineEnd }` (`null` when file-only).
 * - Normalizes `\\` -> `/`, strips leading `./`, strips `--cwd` prefix (case-aware on
 *   POSIX, case-insensitive on Windows), and strips leading `/Users/<user>/` or `/home/<user>/`
 *   workspace prefixes when a matching repo-relative suffix exists.
 * - Resolves shorter relative paths (`backend/app.py` -> `dashboard/backend/app.py`) via
 *   `repoFileIndex` ONLY when the suffix maps to a single unambiguous file.
 * - Marks generic placeholders (`repository`, `repo`, `project`, `unknown`, `n/a`, empty)
 *   as `isGeneric: true`.
 */
function parseAndNormalizeLocation(rawLocation, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const raw = typeof rawLocation === 'string' ? rawLocation : '';
  const unwrapped = stripOuterLocationWrappers(raw);

  if (!unwrapped || GENERIC_LOCATION_PLACEHOLDERS.has(unwrapped.toLowerCase())) {
    return {
      raw,
      normPath: '',
      lineStart: null,
      lineEnd: null,
      isGeneric: true,
      canonicalLocation: 'repository',
    };
  }

  const { pathPart, lineStart, lineEnd } = splitTrailingLineSpecifier(unwrapped);
  if (!pathPart || GENERIC_LOCATION_PLACEHOLDERS.has(pathPart.trim().toLowerCase())) {
    return {
      raw,
      normPath: '',
      lineStart: null,
      lineEnd: null,
      isGeneric: true,
      canonicalLocation: 'repository',
    };
  }

  const normObj = normalizeRawPathString(pathPart);
  if (
    !normObj.path ||
    normObj.path === '/' ||
    (normObj.isWindows && normObj.segments.length === 0) ||
    (!normObj.isAbs && normObj.segments[0] === '..') ||
    (normObj.isAbs && normObj.escapedRoot) ||
    GENERIC_LOCATION_PLACEHOLDERS.has(normObj.path.toLowerCase()) ||
    !hasPathIdentifierChar(normObj.path)
  ) {
    return {
      raw,
      normPath: '',
      lineStart: null,
      lineEnd: null,
      isGeneric: true,
      canonicalLocation: 'repository',
    };
  }

  const index = normalizeRepoFileIndexInput(opts.repoFileIndex);
  const targetPrefixes = normalizeTargetPrefixes(opts.targetPrefixes);
  let candidatePath = normObj.path;

  if (normObj.isAbs) {
    const cwdStrip = stripCwdPrefix(normObj, opts.cwd, opts.platform);
    if (!cwdStrip.stripped && normObj.hadDotDot && rawPathStartedInsideCwd(pathPart, opts.cwd, opts.platform)) {
      return {
        raw,
        normPath: '',
        lineStart: null,
        lineEnd: null,
        isGeneric: true,
        canonicalLocation: 'repository',
      };
    }
    if (cwdStrip.stripped) {
      if (!cwdStrip.relPath || GENERIC_LOCATION_PLACEHOLDERS.has(cwdStrip.relPath.toLowerCase())) {
        return {
          raw,
          normPath: '',
          lineStart: null,
          lineEnd: null,
          isGeneric: true,
          canonicalLocation: 'repository',
        };
      }
      candidatePath = cwdStrip.relPath;
      if (index && !index.files.has(candidatePath)) {
        const resolved = index.suffixToPath.get(candidatePath);
        if (typeof resolved === 'string' && resolved.length > 0) {
          candidatePath = resolved;
        }
      }
    } else {
      const wsCandidates = getWorkspaceSuffixCandidates(normObj);
      let matchedSuffix = null;

      if (index && wsCandidates.length > 0) {
        for (const cand of wsCandidates) {
          if (index.files.has(cand)) {
            matchedSuffix = cand;
            break;
          }
        }
      }

      if (!matchedSuffix && targetPrefixes.length > 0 && wsCandidates.length > 0) {
        for (const cand of wsCandidates) {
          if (targetPrefixes.some((tp) => cand === tp || cand.startsWith(`${tp}/`))) {
            matchedSuffix = cand;
            if (index && !index.files.has(matchedSuffix)) {
              const resolved = index.suffixToPath.get(matchedSuffix);
              if (typeof resolved === 'string' && resolved.length > 0) {
                matchedSuffix = resolved;
              }
            }
            break;
          }
        }
      }

      if (!matchedSuffix && index && wsCandidates.length > 0) {
        for (const cand of wsCandidates) {
          const resolved = index.suffixToPath.get(cand);
          if (typeof resolved === 'string' && resolved.length > 0) {
            matchedSuffix = resolved;
            break;
          }
        }
      }

      if (matchedSuffix) {
        candidatePath = matchedSuffix;
      }
    }
  } else if (normObj.segments[0] !== '..' && index) {
    if (!index.files.has(candidatePath)) {
      const resolved = index.suffixToPath.get(candidatePath);
      if (typeof resolved === 'string' && resolved.length > 0) {
        candidatePath = resolved;
      }
    }
  }

  return {
    raw,
    normPath: candidatePath,
    lineStart,
    lineEnd,
    isGeneric: false,
    canonicalLocation: formatCanonicalLocation(candidatePath, lineStart, lineEnd),
  };
}

/**
 * Pure O(1) location matcher comparing two parsed locations with line-interval proximity.
 */
function locationsMatchForDedupe(parsedA, parsedB, proximityLines = DEFAULT_LOCATION_PROXIMITY_LINES) {
  const a = typeof parsedA === 'string' ? parseAndNormalizeLocation(parsedA) : parsedA;
  const b = typeof parsedB === 'string' ? parseAndNormalizeLocation(parsedB) : parsedB;
  if (!a || !b || a.isGeneric || b.isGeneric || !a.normPath || !b.normPath || a.normPath !== b.normPath) {
    return { matched: false, kind: 'none' };
  }

  const proximity =
    typeof proximityLines === 'number' && Number.isFinite(proximityLines) && proximityLines >= 0
      ? proximityLines
      : DEFAULT_LOCATION_PROXIMITY_LINES;

  const hasLinesA = Number.isInteger(a.lineStart) && Number.isInteger(a.lineEnd);
  const hasLinesB = Number.isInteger(b.lineStart) && Number.isInteger(b.lineEnd);
  if (!hasLinesA || !hasLinesB) {
    return { matched: true, kind: 'same_file' };
  }

  const gap = Math.max(0, Math.max(a.lineStart, b.lineStart) - Math.min(a.lineEnd, b.lineEnd));
  if (gap <= proximity) {
    return { matched: true, kind: 'line_overlap' };
  }
  return { matched: true, kind: 'same_file_distant_lines' };
}

const MAX_DEDUPE_TEXT_CHARS = 65536;
const MAX_DEDUPE_WORD_CHARS = 128;

const DEDUPE_STOPWORDS = new Set([
  'an', 'as', 'at', 'be', 'by', 'do', 'go', 'he', 'if', 'in', 'is', 'it',
  'me', 'my', 'no', 'of', 'on', 'or', 'so', 'to', 'up', 'us', 'we',
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'are', 'not',
  'was', 'were', 'has', 'have', 'had', 'but', 'can', 'may', 'will', 'all',
  'any', 'our', 'out', 'use', 'uses', 'used', 'using', 'via', 'per', 'its',
  'than', 'then', 'when', 'where', 'which', 'while', 'who', 'whom', 'whose',
  'over', 'under', 'between', 'through', 'during', 'before', 'after', 'above',
  'below', 'without', 'within', 'across', 'against', 'along', 'around',
  'does', 'did', 'done', 'been', 'being', 'should', 'would', 'could', 'must',
  'also', 'only', 'just', 'more', 'most', 'some', 'such', 'each', 'every',
  'both', 'either', 'neither', 'other', 'another', 'same', 'very', 'too',
  'missing', 'found', 'lack', 'lacks', 'lacking', 'issue', 'issues',
  'problem', 'problems', 'risk', 'risks', 'finding', 'findings',
  'line', 'lines', 'file', 'files',
]);

const DOMAIN_TOKEN_SYNONYMS = Object.freeze({
  authn: 'auth',
  authz: 'auth',
  authentication: 'auth',
  authenticated: 'auth',
  authorization: 'auth',
  authorisation: 'auth',
  authorize: 'auth',
  authorized: 'auth',
  unauthenticated: 'unauth',
  unauthorized: 'unauth',
  unauthorised: 'unauth',
  perms: 'permission',
  permissions: 'permission',
  privs: 'privilege',
  privileges: 'privilege',
  creds: 'credential',
  credentials: 'credential',
  passwd: 'password',
  passwords: 'password',
  pwd: 'password',
  cfg: 'config',
  conf: 'config',
  configs: 'config',
  configuration: 'config',
  configurations: 'config',
  configured: 'config',
  misconfigured: 'misconfig',
  misconfiguration: 'misconfig',
  environ: 'env',
  environment: 'env',
  vars: 'variable',
  variables: 'variable',
  dep: 'dependency',
  deps: 'dependency',
  dependencies: 'dependency',
  pkg: 'package',
  pkgs: 'package',
  packages: 'package',
  req: 'requirement',
  reqs: 'requirement',
  requirements: 'requirement',
  ver: 'version',
  vers: 'version',
  versions: 'version',
  versioning: 'version',
  pins: 'pin',
  pinned: 'pin',
  pinning: 'pin',
  unpinned: 'pin',
  db: 'database',
  dbs: 'database',
  databases: 'database',
  mongo: 'mongodb',
  pymongo: 'mongodb',
  mongoclient: 'mongodb',
  postgres: 'postgresql',
  pg: 'postgresql',
  conn: 'connection',
  conns: 'connection',
  connections: 'connection',
  connecting: 'connection',
  connect: 'connection',
  connects: 'connection',
  connected: 'connection',
  pools: 'pool',
  pooling: 'pool',
  pooled: 'pool',
  timeouts: 'timeout',
  serverselectiontimeoutms: 'timeout',
  sockettimeoutms: 'timeout',
  connecttimeoutms: 'timeout',
  connectiontimeoutmillis: 'timeout',
  origins: 'origin',
  alloworigins: 'origin',
  allows: 'allow',
  allowed: 'allow',
  allowing: 'allow',
  headers: 'header',
  endpoints: 'endpoint',
  routes: 'route',
  requests: 'request',
  responses: 'response',
  resp: 'response',
  policies: 'policy',
  queries: 'query',
  entries: 'entry',
  binaries: 'binary',
  libraries: 'library',
  vulnerabilities: 'vulnerability',
  vuln: 'vulnerability',
  vulns: 'vulnerability',
  sqli: 'sql',
  regexp: 'regex',
  regexes: 'regex',
  ssl: 'tls',
  cert: 'certificate',
  certs: 'certificate',
  certificates: 'certificate',
  k8s: 'kubernetes',
  repo: 'repository',
  repos: 'repository',
  dir: 'directory',
  dirs: 'directory',
  directories: 'directory',
  sync: 'synchronous',
  async: 'asynchronous',
  err: 'error',
  errs: 'error',
  errors: 'error',
  msg: 'message',
  msgs: 'message',
  messages: 'message',
  btn: 'button',
  btns: 'button',
  buttons: 'button',
  a11y: 'accessibility',
  accessible: 'accessibility',
  doc: 'documentation',
  docs: 'documentation',
  init: 'initialize',
  initialized: 'initialize',
  initialisation: 'initialize',
  initialization: 'initialize',
  specifiers: 'specifier',
  retries: 'retry',
  retrying: 'retry',
  retried: 'retry',
  hashes: 'hash',
  hashed: 'hash',
  hashing: 'hash',
});

const DEDUPE_CONTEXT_CACHE = new WeakMap();
const DEDUPE_TEXT_TOKEN_CACHE = new WeakMap();

function normalizeExactTitle(rawTitle) {
  if (typeof rawTitle !== 'string' || rawTitle.length === 0) return '';
  const limit = Math.min(rawTitle.length, MAX_DEDUPE_TEXT_CHARS);
  let out = '';
  let pendingSpace = false;
  for (let i = 0; i < limit; i += 1) {
    const code = rawTitle.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      if (out.length > 0) pendingSpace = true;
    } else {
      if (pendingSpace) {
        out += ' ';
        pendingSpace = false;
      }
      out += code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : rawTitle[i];
    }
  }
  return out;
}

function canonicalizeDedupeToken(tok, hasDigit) {
  if (tok.length < 2 || DEDUPE_STOPWORDS.has(tok)) return null;
  if (Object.prototype.hasOwnProperty.call(DOMAIN_TOKEN_SYNONYMS, tok)) {
    const mapped = DOMAIN_TOKEN_SYNONYMS[tok];
    return DEDUPE_STOPWORDS.has(mapped) ? null : mapped;
  }
  if (
    !hasDigit &&
    tok.length >= 5 &&
    tok[tok.length - 1] === 's' &&
    !tok.endsWith('ss') &&
    !tok.endsWith('us') &&
    !tok.endsWith('is') &&
    !tok.endsWith('os') &&
    !tok.endsWith('ies')
  ) {
    const singular =
      tok.endsWith('xes') || tok.endsWith('shes')
        ? tok.slice(0, -2)
        : tok.slice(0, -1);
    if (DEDUPE_STOPWORDS.has(singular)) return null;
    if (Object.prototype.hasOwnProperty.call(DOMAIN_TOKEN_SYNONYMS, singular)) {
      const mapped = DOMAIN_TOKEN_SYNONYMS[singular];
      return DEDUPE_STOPWORDS.has(mapped) ? null : mapped;
    }
    return singular;
  }
  return tok;
}

/**
 * Pure, regex-free O(N) tokenizer extracting normalized lowercase alphanumeric
 * tokens (including camelCase identifier sub-tokens) with stopword filtering
 * and domain-synonym canonicalization.
 */
function tokenizeFindingText(rawText, targetSet) {
  const out = targetSet || new Set();
  if (typeof rawText !== 'string' || rawText.length === 0) return out;
  const limit = Math.min(rawText.length, MAX_DEDUPE_TEXT_CHARS);
  let word = '';
  let wordHasDigit = false;
  let subWord = '';
  let subHasDigit = false;
  let hasCamelSplit = false;

  const flushWord = () => {
    if (word.length >= 2) {
      const canon = canonicalizeDedupeToken(word, wordHasDigit);
      if (canon) out.add(canon);
    }
    if (hasCamelSplit && subWord.length >= 2) {
      const subCanon = canonicalizeDedupeToken(subWord, subHasDigit);
      if (subCanon) out.add(subCanon);
    }
    word = '';
    wordHasDigit = false;
    subWord = '';
    subHasDigit = false;
    hasCamelSplit = false;
  };

  for (let i = 0; i < limit; i += 1) {
    const code = rawText.charCodeAt(i);
    const isUpper = code >= 65 && code <= 90;
    const isLower = code >= 97 && code <= 122;
    const isDigit = code >= 48 && code <= 57;

    if (isLower || isDigit || isUpper) {
      if (word.length >= MAX_DEDUPE_WORD_CHARS) continue;
      if (word.length > 0 && isUpper) {
        const prevCode = rawText.charCodeAt(i - 1);
        const prevIsLower = prevCode >= 97 && prevCode <= 122;
        const prevIsDigit = prevCode >= 48 && prevCode <= 57;
        const prevIsUpper = prevCode >= 65 && prevCode <= 90;
        const nextCode = i + 1 < limit ? rawText.charCodeAt(i + 1) : 0;
        const nextIsLower = nextCode >= 97 && nextCode <= 122;
        if (prevIsLower || prevIsDigit || (prevIsUpper && nextIsLower && subWord.length >= 2)) {
          if (subWord.length >= 2) {
            const subCanon = canonicalizeDedupeToken(subWord, subHasDigit);
            if (subCanon) out.add(subCanon);
          }
          subWord = '';
          subHasDigit = false;
          hasCamelSplit = true;
        }
      }
      const ch = isUpper ? String.fromCharCode(code + 32) : rawText[i];
      word += ch;
      subWord += ch;
      if (isDigit) {
        wordHasDigit = true;
        subHasDigit = true;
      }
    } else {
      flushWord();

      // Capture quoted wildcard literals (`'*'` or `"*"`) in code evidence
      if (
        code === 42 &&
        i > 0 &&
        i + 1 < limit &&
        ((rawText.charCodeAt(i - 1) === 39 && rawText.charCodeAt(i + 1) === 39) ||
          (rawText.charCodeAt(i - 1) === 34 && rawText.charCodeAt(i + 1) === 34))
      ) {
        out.add('wildcard');
      }
    }
  }

  flushWord();
  return out;
}

function getCachedFindingTextFeatures(finding) {
  const rawTitle = typeof finding.title === 'string' ? finding.title : '';
  const rawEvidence = typeof finding.evidence === 'string' ? finding.evidence : '';
  const existing = DEDUPE_TEXT_TOKEN_CACHE.get(finding);
  if (existing && existing.rawTitle === rawTitle && existing.rawEvidence === rawEvidence) {
    return existing;
  }

  const normTitle = normalizeExactTitle(rawTitle);
  const titleTokens = tokenizeFindingText(rawTitle);
  let combinedTokens = titleTokens;
  if (rawEvidence) {
    combinedTokens = new Set(titleTokens);
    tokenizeFindingText(rawEvidence, combinedTokens);
  }
  const entry = { rawTitle, rawEvidence, normTitle, titleTokens, combinedTokens };
  DEDUPE_TEXT_TOKEN_CACHE.set(finding, entry);
  return entry;
}

function getDedupeContextState(dedupeContext) {
  if (!dedupeContext || typeof dedupeContext !== 'object') return null;
  let state = DEDUPE_CONTEXT_CACHE.get(dedupeContext);
  if (!state) {
    let index = normalizeRepoFileIndexInput(dedupeContext.repoFileIndex);
    if (!index && typeof dedupeContext.cwd === 'string' && dedupeContext.cwd.trim()) {
      index = buildRepoFileIndex({
        cwd: dedupeContext.cwd,
        targetPrefixes: dedupeContext.targetPrefixes,
        platform: dedupeContext.platform,
        scanDisk: dedupeContext.scanDisk,
      });
    }
    state = {
      index,
      locCache: new WeakMap(),
    };
    DEDUPE_CONTEXT_CACHE.set(dedupeContext, state);
  }
  return state;
}

function getParsedLocationForDedupe(finding, rawLoc, ctx, ctxState, effectiveIndex) {
  if (ctxState && effectiveIndex === ctxState.index) {
    const cached = ctxState.locCache.get(finding);
    if (cached && cached.rawLoc === rawLoc) {
      return cached.parsed;
    }
    const parsed = parseAndNormalizeLocation(rawLoc, {
      cwd: ctx.cwd,
      targetPrefixes: ctx.targetPrefixes,
      platform: ctx.platform,
      repoFileIndex: effectiveIndex,
    });
    ctxState.locCache.set(finding, { rawLoc, parsed });
    return parsed;
  }
  return parseAndNormalizeLocation(rawLoc, {
    cwd: ctx.cwd,
    targetPrefixes: ctx.targetPrefixes,
    platform: ctx.platform,
    repoFileIndex: effectiveIndex,
  });
}

function pathBasenamePosix(p) {
  const idx = p.lastIndexOf('/');
  return idx === -1 ? p : p.slice(idx + 1);
}

function isSlashDelimitedSuffix(longer, shorter) {
  if (longer.length <= shorter.length) return false;
  return longer.endsWith(shorter) && longer[longer.length - shorter.length - 1] === '/';
}

function hasMonorepoAmbiguityConflict(normA, normB, index) {
  if (!normA || !normB || normA.isGeneric || normB.isGeneric) return false;
  const pA = normA.normPath;
  const pB = normB.normPath;
  if (!pA || !pB || pA === pB) return false;

  if (index && index.suffixToPath instanceof Map) {
    if (
      (index.suffixToPath.has(pA) && index.suffixToPath.get(pA) === null) ||
      (index.suffixToPath.has(pB) && index.suffixToPath.get(pB) === null)
    ) {
      return true;
    }
  }

  const baseA = pathBasenamePosix(pA);
  const baseB = pathBasenamePosix(pB);
  if (
    baseA &&
    baseA === baseB &&
    !isSlashDelimitedSuffix(pA, pB) &&
    !isSlashDelimitedSuffix(pB, pA)
  ) {
    return true;
  }
  return false;
}

function resolveDedupeBucket(finding) {
  const raw = typeof finding.bucket === 'string' ? finding.bucket.trim() : '';
  const personaId =
    finding.sourcePersonaId ||
    (Array.isArray(finding.sources) && finding.sources.length > 0 && finding.sources[0].personaId) ||
    null;
  if (!raw && !personaId) return '';
  return normalizeBucket(raw, personaId);
}

function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const tok of setA) {
    if (setB.has(tok)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

function isDirectoryLikeNormPath(normPath) {
  if (!normPath) return false;
  const base = pathBasenamePosix(normPath);
  return Boolean(base && !base.includes('.'));
}

function isParentChildDirectoryVariant(normA, normB) {
  if (!normA || !normB || normA.isGeneric || normB.isGeneric) return false;
  const pA = normA.normPath;
  const pB = normB.normPath;
  if (!pA || !pB || pA === pB) return false;
  if (
    isDirectoryLikeNormPath(pA) &&
    !Number.isInteger(normA.lineStart) &&
    pB.startsWith(`${pA}/`)
  ) {
    return true;
  }
  if (
    isDirectoryLikeNormPath(pB) &&
    !Number.isInteger(normB.lineStart) &&
    pA.startsWith(`${pB}/`)
  ) {
    return true;
  }
  return false;
}

function isNearDuplicateLineRange(normA, normB, proximityLines) {
  if (!normA || !normB || normA.isGeneric || normB.isGeneric) return false;
  if (!normA.normPath || normA.normPath !== normB.normPath) return false;
  if (!Number.isInteger(normA.lineStart) || !Number.isInteger(normA.lineEnd)) return false;
  if (!Number.isInteger(normB.lineStart) || !Number.isInteger(normB.lineEnd)) return false;
  const gap = Math.max(0, Math.max(normA.lineStart, normB.lineStart) - Math.min(normA.lineEnd, normB.lineEnd));
  const nearCap = Math.max(proximityLines, 45);
  return gap > proximityLines && gap <= nearCap;
}

/**
 * Determine whether two findings represent the same underlying defect using
 * normalized repo-relative paths, line-interval proximity, parent/child path
 * containment, monorepo ambiguity protection, and Jaccard similarity across
 * `title` and `title + evidence`.
 */
function findingsMatchForDedupe(a, b, dedupeContext) {
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  const ctx = dedupeContext && typeof dedupeContext === 'object' ? dedupeContext : {};
  const ctxState = getDedupeContextState(dedupeContext);

  const rawLocA = typeof a.location === 'string' ? a.location : '';
  const rawLocB = typeof b.location === 'string' ? b.location : '';

  let effectiveIndex = ctxState ? ctxState.index : null;
  if (!effectiveIndex && (rawLocA || rawLocB) && rawLocA !== rawLocB) {
    effectiveIndex = buildRepoFileIndex({
      scanDisk: false,
      cwd: ctx.cwd,
      targetPrefixes: ctx.targetPrefixes,
      platform: ctx.platform,
      observedLocations: [rawLocA, rawLocB],
    });
  }

  const normA = getParsedLocationForDedupe(a, rawLocA, ctx, ctxState, effectiveIndex);
  const normB = getParsedLocationForDedupe(b, rawLocB, ctx, ctxState, effectiveIndex);

  if (hasMonorepoAmbiguityConflict(normA, normB, effectiveIndex)) {
    return false;
  }

  const textA = getCachedFindingTextFeatures(a);
  const textB = getCachedFindingTextFeatures(b);

  if (textA.normTitle.length > 0 && textA.normTitle === textB.normTitle) {
    return true;
  }

  const proximityLines =
    typeof ctx.proximityLines === 'number' && Number.isFinite(ctx.proximityLines) && ctx.proximityLines >= 0
      ? ctx.proximityLines
      : DEFAULT_LOCATION_PROXIMITY_LINES;
  const locMatch = locationsMatchForDedupe(normA, normB, proximityLines);

  const titleSim = jaccardSimilarity(textA.titleTokens, textB.titleTokens);
  const combinedSim = jaccardSimilarity(textA.combinedTokens, textB.combinedTokens);
  const bestSim = Math.max(titleSim, combinedSim);
  const sameBucket = resolveDedupeBucket(a) === resolveDedupeBucket(b);

  if (locMatch.kind === 'line_overlap') {
    return sameBucket ? bestSim >= 0.25 : bestSim >= 0.30;
  }
  if (locMatch.kind === 'same_file') {
    return sameBucket ? bestSim >= 0.35 : bestSim >= 0.45;
  }
  if (isParentChildDirectoryVariant(normA, normB)) {
    return sameBucket ? bestSim >= 0.40 : bestSim >= 0.50;
  }
  if (locMatch.kind === 'same_file_distant_lines' && isNearDuplicateLineRange(normA, normB, proximityLines)) {
    return sameBucket ? bestSim >= 0.48 : bestSim >= 0.56;
  }
  // `same_file_distant_lines` (> 45 lines) or different/generic location: strict same-bucket similarity only
  return sameBucket && bestSim >= 0.72;
}

function resolveCorroboratedTagVotes(votesMap, rankTable) {
  if (!(votesMap instanceof Map) || votesMap.size === 0) return null;
  const counts = new Map();
  for (const val of votesMap.values()) {
    counts.set(val, (counts.get(val) || 0) + 1);
  }
  let bestVal = null;
  let bestCount = -1;
  let bestRank = -1;
  for (const [val, cnt] of counts.entries()) {
    const rank = rankTable[val] ?? -1;
    if (cnt > bestCount || (cnt === bestCount && rank > bestRank)) {
      bestVal = val;
      bestCount = cnt;
      bestRank = rank;
    }
  }
  return bestVal;
}

/**
 * Merge `incoming` corroborated finding cluster into `existing` in place,
 * preserving highest-severity/consequence ratings, most specific canonical
 * location, corroborated explicit `activation` / `sensitivity` tags, and
 * distinct agent attributions.
 */
function mergeFindingEntryInto(existing, incoming) {
  if (!existing || !incoming || typeof existing !== 'object' || typeof incoming !== 'object') {
    return existing;
  }
  if ((SEVERITY_RANK[incoming.severity] ?? 9) < (SEVERITY_RANK[existing.severity] ?? 9)) {
    existing.severity = incoming.severity;
  }
  if ((IMPACT_WEIGHT[incoming.impact] ?? 0) > (IMPACT_WEIGHT[existing.impact] ?? 0)) {
    existing.impact = incoming.impact;
  }
  if ((LIKELIHOOD_WEIGHT[incoming.likelihood] ?? 0) > (LIKELIHOOD_WEIGHT[existing.likelihood] ?? 0)) {
    existing.likelihood = incoming.likelihood;
  }

  const existParsed = existing._bestParsedLoc || parseAndNormalizeLocation(existing.location || '');
  const incParsed = incoming._bestParsedLoc || parseAndNormalizeLocation(incoming.location || '');
  if (isMoreSpecificParsedLocation(incParsed, existParsed)) {
    existing._bestParsedLoc = incParsed;
    existing.location = incParsed.canonicalLocation;
  } else if (!existing._bestParsedLoc) {
    existing._bestParsedLoc = existParsed;
  }

  if (existing._locationSet instanceof Set) {
    if (incoming._locationSet instanceof Set) {
      for (const loc of incoming._locationSet) existing._locationSet.add(loc);
    } else if (incoming.location) {
      existing._locationSet.add(incoming.location);
    }
  }
  if (existing._mergedBuckets instanceof Set) {
    if (incoming._mergedBuckets instanceof Set) {
      for (const bId of incoming._mergedBuckets) existing._mergedBuckets.add(bId);
    } else if (incoming.bucket) {
      existing._mergedBuckets.add(incoming.bucket);
    }
  }

  if (!existing.evidence && incoming.evidence) {
    existing.evidence = incoming.evidence;
  } else if (
    incoming.evidence &&
    !existing.evidence.includes(incoming.evidence) &&
    existing.evidence.length < 180
  ) {
    existing.evidence = sanitizeText(`${existing.evidence}; ${incoming.evidence}`, 240);
  }
  if (!existing.recommendation && incoming.recommendation) {
    existing.recommendation = incoming.recommendation;
  }

  if (!Array.isArray(existing.sources)) existing.sources = [];
  if (Array.isArray(incoming.sources)) {
    for (const src of incoming.sources) {
      if (src && !existing.sources.some((s) => s.handle === src.handle)) {
        existing.sources.push({ ...src });
      }
    }
  }

  // Merge corroborated / highest-confidence `activation` tags
  const existAct = normalizeActivationState(existing.activation);
  const incAct = normalizeActivationState(incoming.activation);
  const existActExplicit = existAct && existing.activationSource !== 'inferred';
  const incActExplicit = incAct && incoming.activationSource !== 'inferred';
  if (!(existing._explicitActivationVotes instanceof Map)) {
    existing._explicitActivationVotes = new Map();
    if (existActExplicit) {
      const h = (existing.sources[0] && existing.sources[0].handle) || existing.sourceHandle || 'existing';
      existing._explicitActivationVotes.set(h, existAct);
    }
  }
  if (incoming._explicitActivationVotes instanceof Map) {
    for (const [h, v] of incoming._explicitActivationVotes.entries()) {
      if (!existing._explicitActivationVotes.has(h) || (ACTIVATION_RANK[v] ?? -1) > (ACTIVATION_RANK[existing._explicitActivationVotes.get(h)] ?? -1)) {
        existing._explicitActivationVotes.set(h, v);
      }
    }
  } else if (incActExplicit) {
    const h =
      (Array.isArray(incoming.sources) && incoming.sources[0] && incoming.sources[0].handle) ||
      incoming.sourceHandle ||
      `incoming-${existing._explicitActivationVotes.size + 1}`;
    if (!existing._explicitActivationVotes.has(h) || (ACTIVATION_RANK[incAct] ?? -1) > (ACTIVATION_RANK[existing._explicitActivationVotes.get(h)] ?? -1)) {
      existing._explicitActivationVotes.set(h, incAct);
    }
  }

  if (existing._explicitActivationVotes.size > 0) {
    existing.activation = resolveCorroboratedTagVotes(existing._explicitActivationVotes, ACTIVATION_RANK);
    existing.activationSource = 'explicit';
  } else if (existAct || incAct) {
    if (existAct && incAct) {
      existing.activation = (ACTIVATION_RANK[incAct] ?? -1) > (ACTIVATION_RANK[existAct] ?? -1) ? incAct : existAct;
    } else {
      existing.activation = existAct || incAct;
    }
    existing.activationSource = 'inferred';
  }

  // Merge corroborated / highest-confidence `sensitivity` tags
  const existSens = normalizeSensitivityLevel(existing.sensitivity);
  const incSens = normalizeSensitivityLevel(incoming.sensitivity);
  const existSensExplicit = existSens && existing.sensitivitySource !== 'inferred';
  const incSensExplicit = incSens && incoming.sensitivitySource !== 'inferred';
  if (!(existing._explicitSensitivityVotes instanceof Map)) {
    existing._explicitSensitivityVotes = new Map();
    if (existSensExplicit) {
      const h = (existing.sources[0] && existing.sources[0].handle) || existing.sourceHandle || 'existing';
      existing._explicitSensitivityVotes.set(h, existSens);
    }
  }
  if (incoming._explicitSensitivityVotes instanceof Map) {
    for (const [h, v] of incoming._explicitSensitivityVotes.entries()) {
      if (!existing._explicitSensitivityVotes.has(h) || (SENSITIVITY_RANK[v] ?? -1) > (SENSITIVITY_RANK[existing._explicitSensitivityVotes.get(h)] ?? -1)) {
        existing._explicitSensitivityVotes.set(h, v);
      }
    }
  } else if (incSensExplicit) {
    const h =
      (Array.isArray(incoming.sources) && incoming.sources[0] && incoming.sources[0].handle) ||
      incoming.sourceHandle ||
      `incoming-${existing._explicitSensitivityVotes.size + 1}`;
    if (!existing._explicitSensitivityVotes.has(h) || (SENSITIVITY_RANK[incSens] ?? -1) > (SENSITIVITY_RANK[existing._explicitSensitivityVotes.get(h)] ?? -1)) {
      existing._explicitSensitivityVotes.set(h, incSens);
    }
  }

  if (existing._explicitSensitivityVotes.size > 0) {
    existing.sensitivity = resolveCorroboratedTagVotes(existing._explicitSensitivityVotes, SENSITIVITY_RANK);
    existing.sensitivitySource = 'explicit';
  } else if (existSens || incSens) {
    if (existSens && incSens) {
      existing.sensitivity = (SENSITIVITY_RANK[incSens] ?? -1) > (SENSITIVITY_RANK[existSens] ?? -1) ? incSens : existSens;
    } else {
      existing.sensitivity = existSens || incSens;
    }
    existing.sensitivitySource = 'inferred';
  }

  if (Array.isArray(existing._mergedVariants) && Array.isArray(incoming._mergedVariants)) {
    for (const variant of incoming._mergedVariants) {
      if (existing._mergedVariants.length < 16) {
        existing._mergedVariants.push(variant);
      }
    }
  }
  return existing;
}

/**
 * Deduplicate and merge corroborated raw findings order-independently across
 * normalized paths, near-duplicate line ranges, and parent/child directory/file
 * variants.
 */
function dedupeFindings(rawFindings = [], dedupeContext = {}) {
  const list = Array.isArray(rawFindings) ? rawFindings : [];
  const ctxInput = dedupeContext && typeof dedupeContext === 'object' ? dedupeContext : {};
  const repoFileIndex = ctxInput.repoFileIndex
    ? normalizeRepoFileIndexInput(ctxInput.repoFileIndex)
    : buildRepoFileIndex({
        cwd: ctxInput.cwd || null,
        targetPrefixes: ctxInput.targetPrefixes,
        platform: ctxInput.platform,
        observedLocations: list.map((f) => (f && typeof f.location === 'string' ? f.location : '')),
        scanDisk: Boolean(ctxInput.cwd && ctxInput.scanDisk !== false),
      });
  const effectiveContext = {
    ...ctxInput,
    repoFileIndex,
  };

  const clusterMatchesCandidate = (cluster, cand) => {
    if (findingsMatchForDedupe(cluster, cand, effectiveContext)) return true;
    if (Array.isArray(cluster._mergedVariants)) {
      for (let k = 0; k < cluster._mergedVariants.length; k += 1) {
        if (findingsMatchForDedupe(cluster._mergedVariants[k], cand, effectiveContext)) {
          return true;
        }
      }
    }
    return false;
  };

  const clustersMatch = (clusterA, clusterB) => {
    if (clusterMatchesCandidate(clusterA, clusterB)) return true;
    if (Array.isArray(clusterB._mergedVariants)) {
      for (let k = 0; k < clusterB._mergedVariants.length; k += 1) {
        if (clusterMatchesCandidate(clusterA, clusterB._mergedVariants[k])) {
          return true;
        }
      }
    }
    return false;
  };

  const merged = [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue;
    const title = sanitizeText(raw.title || raw.summary || '', 140);
    if (!title) continue;
    const severity = normalizeSeverity(raw.severity, 'medium');
    const primaryPersona =
      raw.sourcePersonaId ||
      (Array.isArray(raw.sources) && raw.sources[0] && raw.sources[0].personaId) ||
      null;
    const bucket = normalizeBucket(raw.bucket, primaryPersona);
    const likelihood = normalizeLikelihood(raw.likelihood, severity);
    const impact = normalizeImpact(raw.impact, severity);
    const orgRisk = normalizeOrgRisk(raw.orgRisk || raw.risk, bucket, primaryPersona);
    const parsedLoc = parseAndNormalizeLocation(raw.location || 'repository', effectiveContext);
    const canonicalLoc = parsedLoc.canonicalLocation;

    const initialSources =
      Array.isArray(raw.sources) && raw.sources.length > 0
        ? raw.sources.map((s) =>
            typeof s === 'string'
              ? { handle: s.toLowerCase(), personaId: null, displayName: s, board: null, postNumber: null }
              : { ...s }
          )
        : [
            {
              handle: raw.sourceHandle || 'unknown',
              personaId: raw.sourcePersonaId || null,
              displayName: raw.sourceDisplayName || raw.sourceHandle || 'Unknown',
              board: raw.board || null,
              postNumber: raw.postNumber ?? null,
            },
          ];

    const normAct = normalizeActivationState(raw.activation);
    const actExplicit = Boolean(normAct && raw.activationSource !== 'inferred');
    const actVotes = new Map();
    if (actExplicit) {
      for (const s of initialSources) {
        if (s && s.handle) actVotes.set(s.handle, normAct);
      }
    }

    const normSens = normalizeSensitivityLevel(raw.sensitivity);
    const sensExplicit = Boolean(normSens && raw.sensitivitySource !== 'inferred');
    const sensVotes = new Map();
    if (sensExplicit) {
      for (const s of initialSources) {
        if (s && s.handle) sensVotes.set(s.handle, normSens);
      }
    }

    const rawSnapshot = {
      title,
      bucket,
      location: canonicalLoc,
      evidence: raw.evidence || '',
      sourcePersonaId: primaryPersona,
    };

    const candidate = {
      title,
      severity,
      bucket,
      likelihood,
      impact,
      orgRisk,
      location: canonicalLoc,
      ...(normAct
        ? { activation: normAct, activationSource: actExplicit ? 'explicit' : 'inferred' }
        : {}),
      ...(normSens
        ? { sensitivity: normSens, sensitivitySource: sensExplicit ? 'explicit' : 'inferred' }
        : {}),
      ...(raw.adversarialVerification ? { adversarialVerification: { ...raw.adversarialVerification } } : {}),
      _bestParsedLoc: parsedLoc,
      _locationSet: new Set([canonicalLoc, ...(Array.isArray(raw.allLocations) ? raw.allLocations : [])]),
      _mergedBuckets: new Set([bucket]),
      _mergedVariants: [rawSnapshot],
      _explicitActivationVotes: actVotes,
      _explicitSensitivityVotes: sensVotes,
      evidence: raw.evidence || '',
      recommendation: raw.recommendation || '',
      sources: initialSources,
    };

    const existing = merged.find((m) => clusterMatchesCandidate(m, candidate));
    if (!existing) {
      merged.push(candidate);
    } else {
      mergeFindingEntryInto(existing, candidate);
    }
  }

  // Second convergence pass so out-of-order bridging findings coalesce deterministically
  for (let i = 0; i < merged.length; i += 1) {
    for (let j = i + 1; j < merged.length; ) {
      if (clustersMatch(merged[i], merged[j])) {
        mergeFindingEntryInto(merged[i], merged[j]);
        merged.splice(j, 1);
      } else {
        j += 1;
      }
    }
  }

  const preserveMergedBuckets = ctxInput.keepInternalBuckets === true;
  for (const f of merged) {
    const extraLocations = [...f._locationSet]
      .filter((loc) => loc !== f.location && (f.location === 'repository' || loc !== 'repository'))
      .sort(lexCompare);
    f.allLocations = [f.location, ...extraLocations];
    f.sources.sort((a, b) => lexCompare(a.displayName, b.displayName) || lexCompare(a.handle, b.handle));
    f.sourceHandles = [...new Set(f.sources.map((s) => s.handle))].sort(lexCompare);
    f.corroborated = f.sources.length > 1;
    delete f._bestParsedLoc;
    delete f._locationSet;
    delete f._mergedVariants;
    delete f._explicitActivationVotes;
    delete f._explicitSensitivityVotes;
    if (!preserveMergedBuckets) {
      delete f._mergedBuckets;
    }
  }

  return merged;
}

function isUnstrippedAbsoluteNormPath(normPath) {
  if (!normPath) return false;
  if (normPath.startsWith('/')) return true;
  return normPath.length >= 2 && isAsciiAlpha(normPath.charCodeAt(0)) && normPath[1] === ':';
}

function countPathSegments(normPath) {
  if (!normPath) return 0;
  let count = 1;
  for (let i = 0; i < normPath.length; i += 1) {
    if (normPath[i] === '/') count += 1;
  }
  return count;
}

function isMoreSpecificParsedLocation(candidate, current) {
  if (!candidate || candidate.isGeneric) return false;
  if (!current || current.isGeneric) return true;

  const candAbs = isUnstrippedAbsoluteNormPath(candidate.normPath);
  const currAbs = isUnstrippedAbsoluteNormPath(current.normPath);
  if (!candAbs && currAbs) return true;
  if (candAbs && !currAbs) return false;

  const candHasLines = Number.isInteger(candidate.lineStart) && Number.isInteger(candidate.lineEnd);
  const currHasLines = Number.isInteger(current.lineStart) && Number.isInteger(current.lineEnd);
  if (candHasLines && !currHasLines) return true;
  if (!candHasLines && currHasLines) return false;

  if (candHasLines && currHasLines) {
    const candSpan = candidate.lineEnd - candidate.lineStart;
    const currSpan = current.lineEnd - current.lineStart;
    if (candSpan !== currSpan) {
      return candSpan < currSpan;
    }
  }

  const candSegs = countPathSegments(candidate.normPath);
  const currSegs = countPathSegments(current.normPath);
  if (candSegs !== currSegs) {
    return candSegs > currSegs;
  }
  return false;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function isRegularExecutableNoSymlink(candidatePath) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim() || candidatePath.includes('\0')) {
    return false;
  }
  try {
    const resolved = path.resolve(candidatePath);
    assertNoAncestorSymlinks(resolved, 'propeller-graph binary');
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(resolved, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the bundled pure-Rust `propeller-graph` binary (25-language scanner)
 * on PATH or standard Crew/PropellerHead bin directories, fail-closed against
 * symlinks.
 */
function resolvePropellerGraphBin(env = process.env) {
  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const binNames = process.platform === 'win32'
    ? ['crew-graph.exe', 'crew-graph', 'propeller-graph.exe', 'propeller-graph']
    : ['crew-graph', 'propeller-graph'];

  const rawPath = String(safeEnv.PATH || safeEnv.Path || '');
  const home = getHomeDir(safeEnv);
  const xdgConfig = typeof safeEnv.XDG_CONFIG_HOME === 'string' && safeEnv.XDG_CONFIG_HOME.trim()
    ? safeEnv.XDG_CONFIG_HOME.trim()
    : (home ? path.join(home, '.config') : '');

  const searchDirs = [];
  if (rawPath) {
    for (const dir of rawPath.split(path.delimiter)) {
      const trimmed = dir.trim();
      if (trimmed) searchDirs.push(trimmed);
    }
  }
  if (home) {
    searchDirs.push(path.join(home, '.local', 'bin'));
    searchDirs.push(path.join(home, '.cargo', 'bin'));
  }
  if (xdgConfig) {
    searchDirs.push(path.join(xdgConfig, 'crew', 'bin'));
    searchDirs.push(path.join(xdgConfig, 'propellerhead', 'bin'));
  }

  // Prefer crew-graph across all dirs before falling back to legacy propeller-graph
  for (const name of binNames) {
    for (const dir of searchDirs) {
      const cand = path.join(dir, name);
      if (isRegularExecutableNoSymlink(cand)) {
        return path.resolve(cand);
      }
    }
  }
  return null;
}

/**
 * Optionally invoke `crew-graph build --owner crew-flashmob --root <cwd> --json`
 * (or legacy `propeller-graph build`) shell-free when `--build-graph` is requested.
 */
function buildPropellerGraph(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const cwd = path.resolve(opts.cwd || process.cwd());
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const timeoutMs = Number.isInteger(opts.timeoutMs) && opts.timeoutMs >= 500
    ? Math.min(opts.timeoutMs, 120000)
    : 30000;

  assertNoAncestorSymlinks(cwd, 'working directory');
  const bin = resolvePropellerGraphBin(env);
  if (!bin) {
    return {
      built: false,
      available: false,
      binary: null,
      reason: 'crew-graph binary not found on PATH or ~/.local/bin, ~/.cargo/bin, ~/.config/crew/bin',
    };
  }

  const isCrewGraph = path.basename(bin).toLowerCase().startsWith('crew-graph');
  const args = isCrewGraph
    ? ['build', '--owner', 'crew-flashmob', '--root', cwd, '--json']
    : ['build', '--root', cwd, '--json'];

  try {
    execFileSync(bin, args, {
      cwd,
      env,
      shell: false,
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return {
      built: true,
      available: true,
      binary: bin,
      graphPath: path.join(cwd, isCrewGraph ? CREW_GRAPH_REL_PATH : PROPELLER_GRAPH_REL_PATH),
    };
  } catch (err) {
    return {
      built: false,
      available: true,
      binary: bin,
      reason: sanitizeText(err && err.message ? err.message : 'crew-graph build failed', 180),
    };
  }
}

function normalizeGraphFilePath(raw, resolvedCwd) {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned || cleaned.includes('\0')) return null;

  if (cleaned.startsWith('v2:')) {
    cleaned = cleaned.slice(3);
  }
  const symIdx = cleaned.indexOf('::');
  if (symIdx !== -1) {
    cleaned = cleaned.slice(0, symIdx);
  }
  if (!cleaned) return null;

  // Strip trailing `:line` or `:line:col` suffix safely in O(N)
  const lastColon = cleaned.lastIndexOf(':');
  if (lastColon > 1) {
    const tail = cleaned.slice(lastColon + 1);
    if (/^\d+$/.test(tail)) {
      cleaned = cleaned.slice(0, lastColon);
      const prevColon = cleaned.lastIndexOf(':');
      if (prevColon > 1 && /^\d+$/.test(cleaned.slice(prevColon + 1))) {
        cleaned = cleaned.slice(0, prevColon);
      }
    }
  }

  if (path.isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned)) {
    if (!resolvedCwd) return null;
    const rel = path.relative(resolvedCwd, path.resolve(cleaned));
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    cleaned = rel;
  }

  cleaned = cleaned.replace(/\\/g, '/');
  while (cleaned.startsWith('./')) {
    cleaned = cleaned.slice(2);
  }
  return normalizePath(cleaned);
}

/**
 * Load code-graph fan-in coupling for Blast Radius `B_f`.
 *
 * Priority order (fail-closed against symlinks & oversized graphs):
 *   1. Explicit `options.graphPath` (`--graph <path>`)
 *   2. Bundled 25-language `propeller-graph` store: `.propellerhead-graph/graph.json`
 *   3. Legacy / external compatibility store: `rustygraphify-out/graph.json`
 *   4. Clean fallback: `source: 'none'` (`B_f = 1.0`)
 */
function loadGraphBlastIndex(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolvedCwd = path.resolve(opts.cwd || process.cwd());
  const emptyIndex = {
    source: 'none',
    path: null,
    schema: null,
    nodeCount: 0,
    edgeCount: 0,
    maxFanIn: 0,
    fanInByPath: new Map(),
    basenameToPaths: new Map(),
    buildAttempted: false,
    buildNotice: null,
  };

  let buildAttempted = false;
  let buildNotice = null;
  if (opts.buildGraph === true && !opts.graphPath) {
    buildAttempted = true;
    const built = buildPropellerGraph({ cwd: resolvedCwd, env: opts.env, timeoutMs: opts.timeoutMs });
    if (!built.built && built.reason) {
      buildNotice = built.reason;
    }
  }

  let selectedPath = null;
  let defaultSourceHint = null;
  if (typeof opts.graphPath === 'string' && opts.graphPath.trim()) {
    const rawExplicit = opts.graphPath.trim();
    if (rawExplicit.includes('\0')) {
      throw new Error('Invalid --graph path: contains null byte');
    }
    selectedPath = path.isAbsolute(rawExplicit)
      ? path.resolve(rawExplicit)
      : path.resolve(resolvedCwd, rawExplicit);
    assertNoAncestorSymlinks(selectedPath, 'graph file');
    const st = assertNotSymlinkIfExists(selectedPath, 'graph file');
    if (!st || !st.isFile()) {
      throw new Error(`Graph file not found: ${rawExplicit}`);
    }
  } else {
    const candidates = [
      { rel: CREW_GRAPH_REL_PATH, hint: 'crew-graph' },
      { rel: PROPELLER_GRAPH_REL_PATH, hint: 'propeller-graph' },
      { rel: RUSTYGRAPHIFY_REL_PATH, hint: 'rustygraphify' },
    ];
    for (const cand of candidates) {
      const full = path.join(resolvedCwd, cand.rel);
      // Fail closed if symlinked
      assertNoAncestorSymlinks(full, 'graph file', resolvedCwd);
      const st = assertNotSymlinkIfExists(full, 'graph file');
      if (st && st.isFile() && st.size > 0) {
        selectedPath = full;
        defaultSourceHint = cand.hint;
        break;
      }
    }
  }

  if (!selectedPath) {
    return { ...emptyIndex, buildAttempted, buildNotice };
  }

  let rawText;
  try {
    rawText = readRegularFileBounded(selectedPath, MAX_GRAPH_BYTES, 'graph file');
  } catch (err) {
    const isExplicitGraph = typeof opts.graphPath === 'string' && Boolean(opts.graphPath.trim());
    if (!isExplicitGraph) {
      return {
        ...emptyIndex,
        buildAttempted,
        buildNotice: `Skipped oversized/unreadable auto-discovered graph (${path.basename(selectedPath)}): ${err.message}`,
      };
    }
    throw err;
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new Error(`Invalid graph JSON (${path.basename(selectedPath)}): ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid graph JSON: root must be a JSON object');
  }
  const nodesList = Array.isArray(parsed.nodes) ? parsed.nodes : [];
  const edgesList = Array.isArray(parsed.edges)
    ? parsed.edges
    : Array.isArray(parsed.links)
      ? parsed.links
      : [];

  const schema = typeof parsed.schema === 'string' ? parsed.schema : null;
  let source = defaultSourceHint || 'crew-graph';
  if (schema && schema.startsWith('crew.')) {
    source = 'crew-graph';
  } else if (schema && schema.startsWith('propellerhead.')) {
    source = 'propeller-graph';
  } else if (!defaultSourceHint) {
    const looksRusty =
      parsed.identity_version !== undefined ||
      nodesList.some((n) => n && typeof n === 'object' && (typeof n.source_file === 'string' || (typeof n.id === 'string' && n.id.startsWith('v2:'))));
    source = looksRusty ? 'rustygraphify' : 'crew-graph';
  }

  const nodeToFile = new Map();
  const explicitFanIn = new Map();
  const inboundByFile = new Map();

  for (const node of nodesList) {
    if (!node || typeof node !== 'object') continue;
    const rawId = typeof node.id === 'string' ? node.id.trim() : '';
    const candidateFile =
      (typeof node.file === 'string' && node.file.trim()) ||
      (typeof node.source_file === 'string' && node.source_file.trim()) ||
      (typeof node.sourceFile === 'string' && node.sourceFile.trim()) ||
      (typeof node.path === 'string' && node.path.trim()) ||
      rawId;
    const normFile = normalizeGraphFilePath(candidateFile, resolvedCwd);
    if (!normFile) continue;

    if (rawId) {
      nodeToFile.set(rawId, normFile);
    }
    if (!inboundByFile.has(normFile)) {
      inboundByFile.set(normFile, new Set());
    }
    const rawFanIn = node.fan_in !== undefined ? node.fan_in : node.fanIn;
    if (Number.isInteger(rawFanIn) && rawFanIn >= 0) {
      const prev = explicitFanIn.get(normFile) || 0;
      if (rawFanIn > prev) explicitFanIn.set(normFile, rawFanIn);
    }
  }

  for (const edge of edgesList) {
    if (!edge || typeof edge !== 'object') continue;
    const rel = String(edge.relation || edge.type || '').trim().toLowerCase();
    if (rel === 'contains') continue;
    const srcRaw = String(edge.from || edge.source || '').trim();
    const tgtRaw = String(edge.to || edge.target || '').trim();
    if (!srcRaw || !tgtRaw) continue;
    const srcFile = nodeToFile.get(srcRaw) || normalizeGraphFilePath(srcRaw, resolvedCwd);
    const tgtFile = nodeToFile.get(tgtRaw) || normalizeGraphFilePath(tgtRaw, resolvedCwd);
    if (!srcFile || !tgtFile || srcFile === tgtFile) continue;
    if (!inboundByFile.has(tgtFile)) {
      inboundByFile.set(tgtFile, new Set());
    }
    inboundByFile.get(tgtFile).add(srcFile);
  }

  const fanInByPath = new Map();
  const basenameToPaths = new Map();
  let maxFanIn = 0;

  const allFiles = new Set([...inboundByFile.keys(), ...explicitFanIn.keys()]);
  for (const fPath of allFiles) {
    const edgeFanIn = inboundByFile.has(fPath) ? inboundByFile.get(fPath).size : 0;
    const expFanIn = explicitFanIn.get(fPath) || 0;
    const fanIn = Math.max(edgeFanIn, expFanIn);
    fanInByPath.set(fPath, fanIn);
    if (fanIn > maxFanIn) maxFanIn = fanIn;

    const base = path.posix.basename(fPath);
    if (base) {
      if (!basenameToPaths.has(base)) basenameToPaths.set(base, []);
      basenameToPaths.get(base).push(fPath);
    }
  }

  const relGraphPath = path.relative(resolvedCwd, selectedPath).split(path.sep).join('/') || path.basename(selectedPath);

  return {
    source,
    path: relGraphPath,
    schema,
    nodeCount: allFiles.size,
    edgeCount: edgesList.length,
    maxFanIn,
    fanInByPath,
    basenameToPaths,
    buildAttempted,
    buildNotice,
  };
}

function lookupFindingBlastRadius(location, graphIndex, resolvedCwd) {
  if (!graphIndex || graphIndex.source === 'none' || !graphIndex.fanInByPath || graphIndex.fanInByPath.size === 0) {
    return { fanIn: 0, blastMultiplier: 1, matchedPath: null };
  }
  const normLoc = normalizeGraphFilePath(location, resolvedCwd);
  if (!normLoc || normLoc === 'repository') {
    return { fanIn: 0, blastMultiplier: 1, matchedPath: null };
  }

  let matchedPath = null;
  let fanIn = 0;

  if (graphIndex.fanInByPath.has(normLoc)) {
    matchedPath = normLoc;
    fanIn = graphIndex.fanInByPath.get(normLoc);
  } else {
    // Prefix match for directory-level locations (e.g. `src/api`)
    const dirPrefix = `${normLoc}/`;
    let bestDirFanIn = -1;
    let bestDirPath = null;
    for (const [fPath, count] of graphIndex.fanInByPath.entries()) {
      if (fPath.startsWith(dirPrefix) && count > bestDirFanIn) {
        bestDirFanIn = count;
        bestDirPath = fPath;
      }
    }
    if (bestDirPath !== null) {
      matchedPath = bestDirPath;
      fanIn = bestDirFanIn;
    } else {
      // Unique basename fallback (e.g. `admin.js` -> `src/api/admin.js` when unambiguous)
      const base = path.posix.basename(normLoc);
      const candidates = graphIndex.basenameToPaths.get(base) || [];
      if (candidates.length === 1) {
        matchedPath = candidates[0];
        fanIn = graphIndex.fanInByPath.get(matchedPath) || 0;
      }
    }
  }

  const blastMultiplier = round3(1 + 0.15 * Math.log(1 + Math.max(0, fanIn)));
  return { fanIn, blastMultiplier, matchedPath };
}

function computeFindingMetrics(f, blastInfo) {
  const S = SEVERITY_TIER[f.severity] || 2;
  const L = LIKELIHOOD_PROB[f.likelihood] || 0.55;
  const I = IMPACT_WEIGHT[f.impact] || 2;

  const sources = Array.isArray(f.sources) ? f.sources : [];
  const agentCount = Math.max(1, sources.length);
  const bucketSet = new Set();
  for (const s of sources) {
    const pBucket = s.personaId && PERSONA_TO_BUCKET[s.personaId]
      ? PERSONA_TO_BUCKET[s.personaId]
      : f.bucket;
    bucketSet.add(pBucket);
  }
  if (sources.length > 1 && f._mergedBuckets instanceof Set) {
    for (const mb of f._mergedBuckets) {
      if (mb) bucketSet.add(mb);
    }
  }
  const distinctBuckets = Math.max(1, bucketSet.size);
  const crossBucketCorroborated = distinctBuckets > 1;

  const C = 1 + 0.35 * Math.log(agentCount) + 0.20 * (distinctBuckets - 1);
  const fanIn = blastInfo ? blastInfo.fanIn : 0;
  const B = blastInfo ? blastInfo.blastMultiplier : 1;
  const effectiveRiskMass = round2(S * L * I * C * B);

  // Legacy-compatible integer riskScore scaled by corroboration & blast radius
  const sevW = SEVERITY_WEIGHT[f.severity] || 2;
  const impW = IMPACT_WEIGHT[f.impact] || 2;
  const likW = LIKELIHOOD_WEIGHT[f.likelihood] || 2;
  const corBonus = Math.min((agentCount - 1) * 4 + (distinctBuckets - 1) * 3, 18);
  const riskScore = Math.round((sevW * 2 + impW * likW * 3 + corBonus) * B);

  return {
    riskScore,
    effectiveRiskMass,
    corroborationMultiplier: round3(C),
    blastMultiplier: round3(B),
    fanIn,
    matchedGraphPath: blastInfo ? blastInfo.matchedPath : null,
    distinctBuckets,
    crossBucketCorroborated,
  };
}

function personaShortCode(personaId, displayName) {
  if (personaId && Object.prototype.hasOwnProperty.call(PERSONA_SHORT_CODES, personaId)) {
    return PERSONA_SHORT_CODES[personaId];
  }
  const clean = String(displayName || personaId || 'AG').replace(/[^A-Za-z0-9]/g, '');
  return (clean.slice(0, 2) || 'AG').toUpperCase();
}

/**
 * Evaluate the continuous 2D Gaussian Risk Surface Z(x, y) over a discrete grid.
 *
 *   Z(x, y) = sum_f R_f * exp(-((x - x_f)^2 / (2*sigmaX^2)) - ((y - y_f)^2 / (2*sigmaY^2)))
 */
function evaluateRiskSurfaceGrid(points, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const cols = Number.isInteger(opts.cols) && opts.cols >= 8 ? Math.min(opts.cols, 80) : 41;
  const rows = Number.isInteger(opts.rows) && opts.rows >= 6 ? Math.min(opts.rows, 60) : 25;
  const xMin = opts.xMin !== undefined ? opts.xMin : -0.45;
  const xMax = opts.xMax !== undefined ? opts.xMax : 4.45;
  const yMin = opts.yMin !== undefined ? opts.yMin : -0.35;
  const yMax = opts.yMax !== undefined ? opts.yMax : 3.35;
  const sigmaX = opts.sigmaX || 0.56;
  const sigmaY = opts.sigmaY || 0.50;
  const twoSigX2 = 2 * sigmaX * sigmaX;
  const twoSigY2 = 2 * sigmaY * sigmaY;

  const list = Array.isArray(points) ? points : [];
  const grid = [];
  let maxZ = 0;

  for (let r = 0; r < rows; r += 1) {
    const y = yMin + (r / (rows - 1)) * (yMax - yMin);
    const rowVals = new Array(cols);
    for (let c = 0; c < cols; c += 1) {
      const x = xMin + (c / (cols - 1)) * (xMax - xMin);
      let z = 0;
      for (let i = 0; i < list.length; i += 1) {
        const p = list[i];
        const dx = x - p.x;
        const dy = y - p.y;
        z += p.mass * Math.exp(-(dx * dx) / twoSigX2 - (dy * dy) / twoSigY2);
      }
      rowVals[c] = z;
      if (z > maxZ) maxZ = z;
    }
    grid.push(rowVals);
  }

  return { cols, rows, xMin, xMax, yMin, yMax, maxZ: round2(maxZ), grid };
}

/**
 * Evaluate a diverging signed 2D Gaussian Risk Surface Delta ΔZ(x, y) over a discrete grid:
 *
 *   ΔZ(x, y) = sum_p deltaMass_p * exp(-((x - x_p)^2 / (2*sigmaX^2)) - ((y - y_p)^2 / (2*sigmaY^2)))
 *
 * Negative values (negGrid > 0) represent verified REDUCED risk basins (fixed or mitigated findings);
 * Positive values (posGrid > 0) represent newly introduced or escalated risk ridges.
 */
function evaluateRiskSurfaceDeltaGrid(points, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const cols = Number.isInteger(opts.cols) && opts.cols >= 8 ? Math.min(opts.cols, 80) : 49;
  const rows = Number.isInteger(opts.rows) && opts.rows >= 6 ? Math.min(opts.rows, 60) : 29;
  const xMin = opts.xMin !== undefined ? opts.xMin : -0.45;
  const xMax = opts.xMax !== undefined ? opts.xMax : 4.45;
  const yMin = opts.yMin !== undefined ? opts.yMin : -0.35;
  const yMax = opts.yMax !== undefined ? opts.yMax : 3.35;
  const sigmaX = opts.sigmaX || 0.54;
  const sigmaY = opts.sigmaY || 0.48;
  const twoSigX2 = 2 * sigmaX * sigmaX;
  const twoSigY2 = 2 * sigmaY * sigmaY;

  const list = Array.isArray(points) ? points.filter((p) => p && Number.isFinite(Number(p.deltaMass)) && Number(p.deltaMass) !== 0) : [];
  const grid = [];
  const posGrid = [];
  const negGrid = [];
  let maxPosZ = 0;
  let maxNegZ = 0;

  for (let r = 0; r < rows; r += 1) {
    const y = yMin + (r / (rows - 1)) * (yMax - yMin);
    const rowSigned = new Array(cols);
    const rowPos = new Array(cols);
    const rowNeg = new Array(cols);
    for (let c = 0; c < cols; c += 1) {
      const x = xMin + (c / (cols - 1)) * (xMax - xMin);
      let dz = 0;
      for (let i = 0; i < list.length; i += 1) {
        const p = list[i];
        const dx = x - p.x;
        const dy = y - p.y;
        dz += Number(p.deltaMass) * Math.exp(-(dx * dx) / twoSigX2 - (dy * dy) / twoSigY2);
      }
      rowSigned[c] = dz;
      const pos = dz > 0 ? dz : 0;
      const neg = dz < 0 ? -dz : 0;
      rowPos[c] = pos;
      rowNeg[c] = neg;
      if (pos > maxPosZ) maxPosZ = pos;
      if (neg > maxNegZ) maxNegZ = neg;
    }
    grid.push(rowSigned);
    posGrid.push(rowPos);
    negGrid.push(rowNeg);
  }

  const maxAbsZ = Math.max(maxPosZ, maxNegZ);
  return {
    cols,
    rows,
    xMin,
    xMax,
    yMin,
    yMax,
    maxPosZ: round2(maxPosZ),
    maxNegZ: round2(maxNegZ),
    maxAbsZ: round2(maxAbsZ),
    grid,
    posGrid,
    negGrid,
  };
}

function resolveDeltaFindingMass(item, severityOverride = null) {
  const sev = normalizeSeverity(severityOverride || (item && item.severity), 'medium');
  const rawMass = Number(item && item.effectiveRiskMass);
  if (Number.isFinite(rawMass) && rawMass > 0 && !severityOverride) {
    return round2(rawMass);
  }
  const lik = normalizeLikelihood(item && item.likelihood, sev);
  const imp = normalizeImpact(item && item.impact, sev);
  const bucket = normalizeBucket(item && item.bucket, item && item.sourcePersonaId);
  const sources = Array.isArray(item && item.sources) ? item.sources : [];
  const fanIn = Number.isFinite(Number(item && item.fanIn)) ? Math.max(0, Math.floor(Number(item.fanIn))) : 0;
  const blastMultiplier = Number.isFinite(Number(item && item.blastMultiplier)) && Number(item.blastMultiplier) >= 1
    ? Number(item.blastMultiplier)
    : round3(1 + 0.15 * Math.log(1 + fanIn));
  const metrics = computeFindingMetrics(
    { severity: sev, likelihood: lik, impact: imp, bucket, sources },
    { fanIn, blastMultiplier, matchedPath: null }
  );
  return metrics.effectiveRiskMass;
}

/**
 * Build deterministic diverging 2D risk-surface delta points & volume calculus
 * from a 4-way baseline comparison (`fixed`, `newFindings`, `persisting`, `notRechecked`).
 * Strictly honest: `notRechecked` findings NEVER contribute to `reducedVolume`.
 */
function buildBaselineRiskSurfaceDelta(deltaInput = {}) {
  const persisting = Array.isArray(deltaInput.persisting) ? deltaInput.persisting : [];
  const fixed = Array.isArray(deltaInput.fixed) ? deltaInput.fixed : [];
  const newFindings = Array.isArray(deltaInput.newFindings) ? deltaInput.newFindings : [];
  const notRechecked = Array.isArray(deltaInput.notRechecked) ? deltaInput.notRechecked : [];

  const orgRiskIndex = Object.fromEntries(ORG_RISK_CATEGORIES.map((r, i) => [r.id, i]));
  const slotCounts = new Map();
  const projectPoint = (orgRiskRaw, impactRaw, severityRaw, likelihoodRaw) => {
    const orgRisk = ORG_RISK_CATEGORIES.some((c) => c.id === orgRiskRaw) ? orgRiskRaw : 'revenue';
    const baseX = orgRiskIndex[orgRisk] ?? 2;
    const sev = normalizeSeverity(severityRaw, 'medium');
    const imp = normalizeImpact(impactRaw, sev);
    const lik = normalizeLikelihood(likelihoodRaw, sev);
    const baseImpact = IMPACT_TIER_INDEX[imp] ?? IMPACT_TIER_INDEX[sev] ?? 1;
    const likOff = LIKELIHOOD_ELEV_OFFSET[lik] ?? 0;
    const rawY = Math.max(0.05, Math.min(2.98, baseImpact + likOff));
    const slotKey = `${baseX}|${Math.round(rawY * 4)}`;
    const idxInSlot = slotCounts.get(slotKey) || 0;
    slotCounts.set(slotKey, idxInSlot + 1);
    const jitterX =
      idxInSlot === 0
        ? 0
        : (idxInSlot % 2 === 1 ? 1 : -1) * Math.min(0.42, Math.ceil(idxInSlot / 2) * 0.24);
    return {
      orgRisk,
      x: round3(Math.max(-0.32, Math.min(4.32, baseX + jitterX))),
      y: round3(rawY),
    };
  };

  const domainMap = new Map(
    ORG_RISK_CATEGORIES.map((cat, idx) => [
      cat.id,
      {
        orgRisk: cat.id,
        label: cat.label,
        shortLabel: cat.shortLabel,
        x: idx,
        baselineVolume: 0,
        currentVolume: 0,
        reducedVolume: 0,
        newVolume: 0,
        netVolumeDelta: 0,
        fixedCount: 0,
        newCount: 0,
        persistingCount: 0,
        notRecheckedCount: 0,
      },
    ])
  );

  const points = [];
  let baselineVolume = 0;
  let currentVolume = 0;
  let reducedVolume = 0;
  let newVolume = 0;
  let unverifiedVolume = 0;

  // 1. Fixed findings -> negative deltaMass (verified reduced risk basins)
  fixed.forEach((f, idx) => {
    const baseMass = resolveDeltaFindingMass(f);
    const coords = projectPoint(f.orgRisk, f.impact, f.severity, f.likelihood);
    const dom = domainMap.get(coords.orgRisk);
    baselineVolume += baseMass;
    reducedVolume += baseMass;
    if (dom) {
      dom.baselineVolume += baseMass;
      dom.reducedVolume += baseMass;
      dom.fixedCount += 1;
    }
    points.push({
      id: f.baselineId || `BASE-${String(idx + 1).padStart(3, '0')}`,
      shortId: `-${idx + 1}`,
      title: sanitizeText(f.title || '', 120),
      status: 'fixed',
      bucket: normalizeBucket(f.bucket, f.sourcePersonaId),
      orgRisk: coords.orgRisk,
      severity: normalizeSeverity(f.severity, 'medium'),
      x: coords.x,
      y: coords.y,
      baseMass,
      currentMass: 0,
      deltaMass: round2(-baseMass),
      corroborated: Boolean(f.corroborated) || (Array.isArray(f.sources) && f.sources.length > 1),
      fanIn: Number(f.fanIn) || 0,
    });
  });

  // 2. New findings -> positive deltaMass (newly introduced or discovered risk peaks)
  newFindings.forEach((nf, idx) => {
    const curMass = resolveDeltaFindingMass(nf);
    const coords = projectPoint(nf.orgRisk, nf.impact, nf.severity, nf.likelihood);
    const dom = domainMap.get(coords.orgRisk);
    currentVolume += curMass;
    newVolume += curMass;
    if (dom) {
      dom.currentVolume += curMass;
      dom.newVolume += curMass;
      dom.newCount += 1;
    }
    points.push({
      id: nf.id || `NEW-${String(idx + 1).padStart(2, '0')}`,
      shortId: `+${idx + 1}`,
      title: sanitizeText(nf.title || '', 120),
      status: 'new',
      bucket: normalizeBucket(nf.bucket, nf.sourcePersonaId),
      orgRisk: coords.orgRisk,
      severity: normalizeSeverity(nf.severity, 'medium'),
      x: coords.x,
      y: coords.y,
      baseMass: 0,
      currentMass: curMass,
      deltaMass: round2(curMass),
      corroborated: Boolean(nf.corroborated) || (Array.isArray(nf.sources) && nf.sources.length > 1),
      fanIn: Number(nf.fanIn) || 0,
    });
  });

  // 3. Persisting findings -> net shift (0 if unchanged, +/- if escalated or mitigated)
  persisting.forEach((p, idx) => {
    const baseMass = resolveDeltaFindingMass(p);
    const curSev = p.currentSeverity || p.severity;
    const curMass =
      Number.isFinite(Number(p.currentEffectiveRiskMass)) && Number(p.currentEffectiveRiskMass) > 0
        ? round2(Number(p.currentEffectiveRiskMass))
        : resolveDeltaFindingMass(p, curSev);
    const deltaMass = round2(curMass - baseMass);
    const coords = projectPoint(p.orgRisk, p.currentImpact || p.impact, curSev, p.currentLikelihood || p.likelihood);
    const dom = domainMap.get(coords.orgRisk);
    baselineVolume += baseMass;
    currentVolume += curMass;
    if (deltaMass < 0) reducedVolume += -deltaMass;
    if (deltaMass > 0) newVolume += deltaMass;
    if (dom) {
      dom.baselineVolume += baseMass;
      dom.currentVolume += curMass;
      if (deltaMass < 0) dom.reducedVolume += -deltaMass;
      if (deltaMass > 0) dom.newVolume += deltaMass;
      dom.persistingCount += 1;
    }
    points.push({
      id: p.currentFindingId || p.baselineId || `P-${idx + 1}`,
      shortId: p.currentFindingId || `P${idx + 1}`,
      title: sanitizeText(p.title || '', 120),
      status: 'persisting',
      bucket: normalizeBucket(p.bucket, p.sourcePersonaId),
      orgRisk: coords.orgRisk,
      severity: normalizeSeverity(curSev, 'medium'),
      x: coords.x,
      y: coords.y,
      baseMass,
      currentMass: curMass,
      deltaMass,
      corroborated: Boolean(p.corroborated) || (Array.isArray(p.sources) && p.sources.length > 1),
      fanIn: Number(p.fanIn) || 0,
    });
  });

  // 4. Not Rechecked -> strictly 0 deltaMass (never falsely green!)
  notRechecked.forEach((nr, idx) => {
    const baseMass = resolveDeltaFindingMass(nr);
    const coords = projectPoint(nr.orgRisk, nr.impact, nr.severity, nr.likelihood);
    const dom = domainMap.get(coords.orgRisk);
    baselineVolume += baseMass;
    unverifiedVolume += baseMass;
    if (dom) {
      dom.baselineVolume += baseMass;
      dom.notRecheckedCount += 1;
    }
    points.push({
      id: nr.baselineId || `NR-${idx + 1}`,
      shortId: `?${idx + 1}`,
      title: sanitizeText(nr.title || '', 120),
      status: 'notRechecked',
      bucket: normalizeBucket(nr.bucket, nr.sourcePersonaId),
      orgRisk: coords.orgRisk,
      severity: normalizeSeverity(nr.severity, 'medium'),
      x: coords.x,
      y: coords.y,
      baseMass,
      currentMass: baseMass,
      deltaMass: 0,
      coverageGap: Boolean(nr.coverageGap || nr.fileWasCoveredInRun2 === false),
      corroborated: false,
      fanIn: Number(nr.fanIn) || 0,
    });
  });

  baselineVolume = round2(baselineVolume);
  currentVolume = round2(currentVolume);
  reducedVolume = round2(reducedVolume);
  newVolume = round2(newVolume);
  unverifiedVolume = round2(unverifiedVolume);

  const netVolumeDelta = round2(newVolume - reducedVolume);
  const netDeltaPercent =
    baselineVolume > 0
      ? round2((netVolumeDelta / baselineVolume) * 100)
      : newVolume > 0
        ? 100
        : 0;
  const reductionPercent = baselineVolume > 0 ? round2((reducedVolume / baselineVolume) * 100) : 0;

  const domains = [...domainMap.values()].map((d) => ({
    ...d,
    baselineVolume: round2(d.baselineVolume),
    currentVolume: round2(d.currentVolume),
    reducedVolume: round2(d.reducedVolume),
    newVolume: round2(d.newVolume),
    netVolumeDelta: round2(d.newVolume - d.reducedVolume),
  }));

  const gridEval = evaluateRiskSurfaceDeltaGrid(points, { cols: 49, rows: 29 });

  return {
    baselineVolume,
    currentVolume,
    reducedVolume,
    newVolume,
    unverifiedVolume,
    netVolumeDelta,
    netDeltaPercent,
    reductionPercent,
    maxReducedZ: gridEval.maxNegZ,
    maxNewZ: gridEval.maxPosZ,
    maxAbsDeltaZ: gridEval.maxAbsZ,
    domains,
    points,
  };
}

function buildCorroborationMatrix(findings, agentAttribution) {
  const bucketRank = Object.fromEntries(EXECUTIVE_BUCKETS.map((b, i) => [b.id, i]));
  const agents = [...agentAttribution]
    .sort((a, b) => {
      const ba = bucketRank[a.primaryBucket] ?? 9;
      const bb = bucketRank[b.primaryBucket] ?? 9;
      if (ba !== bb) return ba - bb;
      if (b.counts.total !== a.counts.total) return b.counts.total - a.counts.total;
      return lexCompare(a.displayName, b.displayName);
    })
    .map((a) => ({
      displayName: a.displayName,
      personaId: a.personaId,
      code: personaShortCode(a.personaId, a.displayName),
      primaryBucket: a.primaryBucket,
      totalFindings: a.counts.total,
      corroboratedCount: a.corroboratedCount,
    }));

  const rows = [...findings]
    .sort((a, b) => {
      if (b.sources.length !== a.sources.length) return b.sources.length - a.sources.length;
      if (b.distinctBuckets !== a.distinctBuckets) return b.distinctBuckets - a.distinctBuckets;
      if (b.effectiveRiskMass !== a.effectiveRiskMass) return b.effectiveRiskMass - a.effectiveRiskMass;
      return lexCompare(a.id, b.id);
    })
    .map((f) => ({
      id: f.id,
      title: f.title,
      severity: f.severity,
      bucket: f.bucket,
      orgRisk: f.orgRisk,
      sourceCount: f.sources.length,
      distinctBuckets: f.distinctBuckets,
      crossBucket: f.crossBucketCorroborated,
      corroborationMultiplier: f.corroborationMultiplier,
      blastMultiplier: f.blastMultiplier,
      fanIn: f.fanIn,
      effectiveRiskMass: f.effectiveRiskMass,
      agents: f.sources.map((s) => s.displayName),
    }));

  const corroboratedFindings = rows.filter((r) => r.sourceCount > 1).length;
  const crossBucketFindings = rows.filter((r) => r.crossBucket).length;
  const maxCorroboration = rows.reduce((m, r) => Math.max(m, r.sourceCount), 0);
  const corroborationRate = rows.length > 0 ? round3(corroboratedFindings / rows.length) : 0;

  return {
    agents,
    rows,
    summary: {
      totalFindings: rows.length,
      corroboratedFindings,
      crossBucketFindings,
      maxCorroboration,
      corroborationRate,
    },
  };
}

function isReadinessCeilingTriggerFinding(f) {
  const sc = f && f.scoringContext;
  const act = (sc && sc.activation) || normalizeActivationState(f && f.activation) || 'default';
  const evTier = (sc && sc.evidenceTier) || null;
  if (act !== 'default' || evTier === 'disputed' || evTier === 'false_positive') {
    return 0;
  }
  const rawVerdict =
    (f && f.adversarialVerification && f.adversarialVerification.verdict) ||
    (f && f.verificationVerdict) ||
    null;
  const verdict = typeof rawVerdict === 'string' ? rawVerdict.trim().toLowerCase() : null;
  if (verdict === 'disputed' || verdict === 'false_positive') return 0;

  const sev = normalizeSeverity(f && f.severity, 'medium');
  const imp = normalizeImpact(f && f.impact, sev);
  if (imp === 'low') return 0;
  const sens = (sc && sc.sensitivity) || normalizeSensitivityLevel(f && f.sensitivity) || 'internal';
  const orgRisk = String((f && (f.orgRisk || f.risk)) || '').trim().toLowerCase();
  if (
    sev === 'critical' &&
    (sens === 'regulated' || sens === 'sensitive' || (orgRisk === 'outage' && imp === 'critical'))
  ) {
    return 2;
  }
  if (sev === 'high' && (sens === 'regulated' || sens === 'sensitive')) {
    return 1;
  }
  return 0;
}

function buildRiskSurfaceAnalysis(findings, graphIndex, totalPenalty, roiOptions = {}) {
  const orgRiskIndex = Object.fromEntries(ORG_RISK_CATEGORIES.map((r, i) => [r.id, i]));
  const totalVolume = round2(findings.reduce((sum, f) => sum + (f.effectiveRiskMass || 0), 0));

  // Deterministic coordinate projection for each finding onto (orgRisk x Impact/Likelihood)
  const slotCounts = new Map();
  const points = findings.map((f) => {
    const baseX = orgRiskIndex[f.orgRisk] ?? 2;
    const baseImpact = IMPACT_TIER_INDEX[f.impact] ?? IMPACT_TIER_INDEX[f.severity] ?? 1;
    const likOff = LIKELIHOOD_ELEV_OFFSET[f.likelihood] ?? 0;
    const rawY = Math.max(0.05, Math.min(2.98, baseImpact + likOff));
    const slotKey = `${baseX}|${Math.round(rawY * 4)}`;
    const idxInSlot = slotCounts.get(slotKey) || 0;
    slotCounts.set(slotKey, idxInSlot + 1);
    const jitterX = idxInSlot === 0 ? 0 : (idxInSlot % 2 === 1 ? 1 : -1) * Math.min(0.28, Math.ceil(idxInSlot / 2) * 0.14);
    return {
      id: f.id,
      title: f.title,
      bucket: f.bucket,
      orgRisk: f.orgRisk,
      severity: f.severity,
      x: round3(Math.max(-0.32, Math.min(4.32, baseX + jitterX))),
      y: round3(rawY),
      mass: f.effectiveRiskMass,
      corroborated: f.corroborated,
      crossBucket: f.crossBucketCorroborated,
      sourceCount: f.sources.length,
      fanIn: f.fanIn,
      blastMultiplier: f.blastMultiplier,
    };
  });

  const gridEval = evaluateRiskSurfaceGrid(points, { cols: 41, rows: 25 });

  // Identify compound risk hotspots by org-risk domain
  const hotspots = ORG_RISK_CATEGORIES.map((cat, idx) => {
    const domainFindings = findings.filter((f) => f.orgRisk === cat.id);
    const volume = round2(domainFindings.reduce((s, f) => s + f.effectiveRiskMass, 0));
    const corroboratedCount = domainFindings.filter((f) => f.corroborated).length;
    const maxFanIn = domainFindings.reduce((m, f) => Math.max(m, f.fanIn || 0), 0);
    return {
      orgRisk: cat.id,
      label: cat.label,
      shortLabel: cat.shortLabel,
      x: idx,
      findingCount: domainFindings.length,
      corroboratedCount,
      maxFanIn,
      volume,
      sharePercent: totalVolume > 0 ? round2((volume / totalVolume) * 100) : 0,
    };
  })
    .filter((h) => h.findingCount > 0)
    .sort((a, b) => b.volume - a.volume || lexCompare(a.orgRisk, b.orgRisk));

  // Remediation ROI: rank top-K fixes so real-risk ceiling-breakers & highest contextualPenalty/effectiveRiskMass rise first
  const rankedForFix = [...findings].sort((a, b) => {
    const ceilDiff = isReadinessCeilingTriggerFinding(b) - isReadinessCeilingTriggerFinding(a);
    if (ceilDiff !== 0) return ceilDiff;
    const penA = Number.isFinite(Number(a.contextualPenalty)) ? Number(a.contextualPenalty) : 0;
    const penB = Number.isFinite(Number(b.contextualPenalty)) ? Number(b.contextualPenalty) : 0;
    if (penB !== penA) return penB - penA;
    if (b.effectiveRiskMass !== a.effectiveRiskMass) return b.effectiveRiskMass - a.effectiveRiskMass;
    if (b.sources.length !== a.sources.length) return b.sources.length - a.sources.length;
    return lexCompare(a.id, b.id);
  });
  const topKCount = Math.min(3, rankedForFix.length);
  const topFixes = rankedForFix.slice(0, topKCount);
  const topFixIdSet = new Set(topFixes.map((f) => f.id));

  const eliminatedVolume = round2(topFixes.reduce((s, f) => s + f.effectiveRiskMass, 0));
  const remainingVolume = round2(Math.max(0, totalVolume - eliminatedVolume));
  const deltaPercent = totalVolume > 0 ? round2((eliminatedVolume / totalVolume) * 100) : 0;

  const roiOpts = roiOptions && typeof roiOptions === 'object' ? roiOptions : {};
  const roiCoverage = roiOpts.coverage || null;
  const roiContext = {
    cwd: roiOpts.cwd || null,
    graphIndex: roiOpts.graphIndex || graphIndex || null,
    stage0: roiOpts.stage0 || null,
    applicationProfile: roiOpts.applicationProfile || null,
  };
  const remainingFindings = findings
    .filter((f) => !topFixIdSet.has(f.id))
    .map((f) => ({
      ...f,
      ...(f.scoringContext ? { scoringContext: { ...f.scoringContext } } : {}),
    }));
  const projectedMetrics = computeReadinessMetrics(remainingFindings, roiCoverage, roiContext);
  const projectedReadinessScore = projectedMetrics.readinessScore;
  const projectedGradeInfo = {
    grade: projectedMetrics.riskGrade,
    posture: projectedMetrics.basePosture,
  };

  // 5-axis Before/After Polar Risk Envelope
  const beforeRaw = {};
  const afterRaw = {};
  let maxAxisValue = 0;
  for (const axis of POLAR_RISK_AXES) {
    let bSum = 0;
    let aSum = 0;
    for (const f of findings) {
      if (f.orgRisk !== axis) continue;
      bSum += f.effectiveRiskMass;
      if (!topFixIdSet.has(f.id)) {
        aSum += f.effectiveRiskMass;
      }
    }
    beforeRaw[axis] = round2(bSum);
    afterRaw[axis] = round2(aSum);
    if (bSum > maxAxisValue) maxAxisValue = bSum;
  }
  const scaleBase = maxAxisValue > 0 ? maxAxisValue : 1;
  const envelopeAxes = POLAR_RISK_AXES.map((axis) => {
    const meta = ORG_RISK_BY_ID[axis];
    return {
      id: axis,
      label: meta ? meta.label : axis,
      shortLabel: meta ? meta.shortLabel : axis,
      beforeVolume: beforeRaw[axis],
      afterVolume: afterRaw[axis],
      beforeNorm: round2((beforeRaw[axis] / scaleBase) * 100),
      afterNorm: round2((afterRaw[axis] / scaleBase) * 100),
    };
  });

  const matchedFindings = findings.filter((f) => f.matchedGraphPath).length;
  const maxFindingFanIn = findings.reduce((m, f) => Math.max(m, f.fanIn || 0), 0);

  return {
    totalVolume,
    maxZ: gridEval.maxZ,
    graph: {
      source: graphIndex ? graphIndex.source : 'none',
      path: graphIndex ? graphIndex.path : null,
      schema: graphIndex ? graphIndex.schema : null,
      nodeCount: graphIndex ? graphIndex.nodeCount : 0,
      edgeCount: graphIndex ? graphIndex.edgeCount : 0,
      matchedFindings,
      maxFanIn: maxFindingFanIn,
      buildAttempted: Boolean(graphIndex && graphIndex.buildAttempted),
      buildNotice: graphIndex && graphIndex.buildNotice ? graphIndex.buildNotice : null,
    },
    points,
    hotspots,
    remediationRoi: {
      topK: topKCount,
      eliminatedVolume,
      remainingVolume,
      deltaPercent,
      projectedReadinessScore,
      projectedRiskGrade: projectedGradeInfo.grade,
      projectedPosture: projectedGradeInfo.posture,
      projectedGradeCeiling: projectedMetrics.gradeCeiling,
      topFixes: topFixes.map((f) => ({
        id: f.id,
        title: f.title,
        severity: f.severity,
        bucket: f.bucket,
        orgRisk: f.orgRisk,
        sourceCount: f.sources.length,
        corroborated: f.corroborated,
        crossBucket: f.crossBucketCorroborated,
        fanIn: f.fanIn,
        blastMultiplier: f.blastMultiplier,
        effectiveRiskMass: f.effectiveRiskMass,
        sharePercent: totalVolume > 0 ? round2((f.effectiveRiskMass / totalVolume) * 100) : 0,
      })),
      envelope: {
        maxAxisValue: round2(maxAxisValue),
        axes: envelopeAxes,
      },
    },
  };
}

function classifyWinCategory(finding) {
  if (finding.crossBucketCorroborated) return 'cross_agent_corroboration';
  if (finding.orgRisk === 'compliance') return 'compliance_catch';
  if (finding.bucket === 'security') return 'security_finding';
  if (finding.bucket === 'scalability') return 'perf_scalability';
  if (finding.bucket === 'usability') return 'ux_improvement';
  return 'product_leverage';
}

function sanitizeProjectBasename(rawTarget, cwd) {
  const raw = String(rawTarget || '').trim();
  if (!raw || raw === '.' || raw === './') {
    return sanitizeText(path.basename(path.resolve(cwd || process.cwd())) || 'repository', 64);
  }
  // Never leak host directory paths into proof ledgers
  let normalized = raw.replace(/\\/g, '/');
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  const base = normalized.includes('/') ? path.posix.basename(normalized) : normalized;
  return sanitizeText(base || 'repository', 64);
}

/**
 * Extract cryptographically verifiable per-agent Wins and honest Verified Value
 * Units (VVUs) matching `crew.verifiable-wins.v1` and `crew-core::ledger::compute_verified_value`.
 *
 * Invariants:
 * - Unverified findings (missing concrete observed evidence or missing board post
 *   provenance) receive strictly `vvu: 0` (`verified: false`) and are NEVER counted
 *   toward any agent's VVU total.
 * - Verified findings split their `effectiveRiskMass` deterministically across
 *   contributing agents with zero double-counting (`sum(wins.vvu) === totalVerifiedVvu`).
 * - Every win record carries a deterministic `winId` and 64-hex `contentSha256`
 *   proof digest with sanitized project basename (zero raw home/host path leaks).
 */
function extractVerifiableAgentWins(report, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const findings = Array.isArray(report && report.findings) ? report.findings : [];
  const totalVolume = Number(report && report.riskSurface && report.riskSurface.totalVolume) || 0;
  const graphSource = (report && report.riskSurface && report.riskSurface.graph && report.riskSurface.graph.source) || 'none';
  const project = sanitizeProjectBasename(opts.project || (report && report.target), opts.cwd);
  const timestampUtc = (report && report.generatedAtUtc) || new Date().toISOString();

  const wins = [];
  const perAgentMap = new Map();
  let totalVerifiedVvuCents = 0;
  let verifiedCount = 0;
  let unverifiedCount = 0;

  const ensureAgent = (personaId, displayName, bucket) => {
    const key = displayName;
    if (!perAgentMap.has(key)) {
      perAgentMap.set(key, {
        personaId: personaId || null,
        displayName,
        primaryBucket: (personaId && PERSONA_TO_BUCKET[personaId]) || bucket || 'scalability',
        totalVvuCents: 0,
        verifiedWins: 0,
        unverifiedCount: 0,
        corroboratedSaves: 0,
        topWinVvuCents: -1,
        topWinId: null,
        topWinTitle: null,
        proofHashes: [],
      });
    }
    return perAgentMap.get(key);
  };

  for (const f of findings) {
    const sources = Array.isArray(f.sources) ? f.sources : [];
    if (sources.length === 0) continue;

    const evidenceStr = String(f.evidence || '').trim();
    const sharePct = totalVolume > 0 ? round2(((Number(f.effectiveRiskMass) || 0) / totalVolume) * 100) : 0;
    const category = classifyWinCategory(f);
    const findingMass = Number.isFinite(Number(f.effectiveRiskMass)) && Number(f.effectiveRiskMass) > 0
      ? Number(f.effectiveRiskMass)
      : 0;
    const totalCents = Math.round(findingMass * 100);

    // Determine which source attributions carry valid board post provenance + concrete evidence
    const validSources = sources.filter(
      (s) =>
        evidenceStr.length >= 8 &&
        typeof s.board === 'string' &&
        s.board.trim().length > 0 &&
        Number.isInteger(s.postNumber) &&
        s.postNumber >= 1
    );
    const verifiedSourceCount = validSources.length;
    const baseCents = verifiedSourceCount > 0 ? Math.floor(totalCents / verifiedSourceCount) : 0;
    let remainderCents = verifiedSourceCount > 0 ? totalCents - baseCents * verifiedSourceCount : 0;

    for (const s of sources) {
      const hasPostProof =
        typeof s.board === 'string' &&
        s.board.trim().length > 0 &&
        Number.isInteger(s.postNumber) &&
        s.postNumber >= 1;
      const verified = evidenceStr.length >= 8 && hasPostProof && totalCents > 0;

      let vvuCents = 0;
      if (verified) {
        vvuCents = baseCents + (remainderCents > 0 ? 1 : 0);
        if (remainderCents > 0) remainderCents -= 1;
      }
      const vvu = round2(vvuCents / 100);
      const proofRef = hasPostProof ? `${s.board}#${s.postNumber}` : 'unverified';
      const otherAgents = sources
        .filter((o) => o.displayName !== s.displayName)
        .map((o) => o.displayName);

      const canonicalProofBody = JSON.stringify({
        schema: CREW_WINS_SCHEMA,
        project,
        proofRef,
        personaId: s.personaId || s.handle,
        findingId: f.id,
        severity: f.severity,
        bucket: f.bucket,
        orgRisk: f.orgRisk,
        title: f.title,
        location: f.location,
        evidence: evidenceStr,
      });
      const contentSha256 = crypto.createHash('sha256').update(canonicalProofBody, 'utf8').digest('hex');
      const winId = `win_${contentSha256.slice(0, 16)}`;

      wins.push({
        schema: CREW_WINS_SCHEMA,
        winId,
        timestampUtc,
        project,
        findingId: f.id,
        personaId: s.personaId || s.handle,
        displayName: s.displayName,
        bucket: f.bucket,
        category,
        orgRisk: f.orgRisk,
        severity: f.severity,
        title: f.title,
        location: f.location,
        evidence: evidenceStr,
        recommendation: f.recommendation || '',
        verified,
        vvu,
        savedEffort: {
          riskSurfaceSharePct: sharePct,
          corroboratedBy: otherAgents,
          blastFanIn: f.fanIn || 0,
        },
        proof: {
          proofType: 'flashmob_board',
          proofRef,
          contentSha256,
          verifiedBy: otherAgents.length > 0 ? otherAgents : [s.displayName],
          graphSource,
          matchedGraphPath: f.matchedGraphPath || null,
        },
      });

      const agg = ensureAgent(s.personaId, s.displayName, f.bucket);
      if (verified) {
        verifiedCount += 1;
        totalVerifiedVvuCents += vvuCents;
        agg.totalVvuCents += vvuCents;
        agg.verifiedWins += 1;
        if (otherAgents.length > 0) agg.corroboratedSaves += 1;
        if (agg.proofHashes.length < 10) agg.proofHashes.push(contentSha256.slice(0, 12));
        if (vvuCents > agg.topWinVvuCents) {
          agg.topWinVvuCents = vvuCents;
          agg.topWinId = winId;
          agg.topWinTitle = f.title;
        }
      } else {
        unverifiedCount += 1;
        agg.unverifiedCount += 1;
      }
    }
  }

  const perAgentValue = [...perAgentMap.values()]
    .map((a) => ({
      personaId: a.personaId,
      displayName: a.displayName,
      primaryBucket: a.primaryBucket,
      totalVvu: round2(a.totalVvuCents / 100),
      verifiedWins: a.verifiedWins,
      unverifiedCount: a.unverifiedCount,
      corroboratedSaves: a.corroboratedSaves,
      topWinId: a.topWinId,
      topWinTitle: a.topWinTitle,
      proofHashes: a.proofHashes,
    }))
    .sort((a, b) => {
      if (b.totalVvu !== a.totalVvu) return b.totalVvu - a.totalVvu;
      if (b.verifiedWins !== a.verifiedWins) return b.verifiedWins - a.verifiedWins;
      return lexCompare(a.displayName, b.displayName);
    });

  return {
    schema: CREW_WINS_SCHEMA,
    project,
    totalVerifiedVvu: round2(totalVerifiedVvuCents / 100),
    verifiedCount,
    unverifiedCount,
    perAgentValue,
    wins,
  };
}

function formatWinsJsonl(winsResult) {
  const list = winsResult && Array.isArray(winsResult.wins) ? winsResult.wins : [];
  if (list.length === 0) return '';
  return `${list.map((w) => JSON.stringify(w)).join('\n')}\n`;
}

function gradeFromScore(score) {
  if (score >= 90) return { grade: 'A', posture: 'Low Risk' };
  if (score >= 75) return { grade: 'B', posture: 'Guarded' };
  if (score >= 55) return { grade: 'C', posture: 'Elevated' };
  if (score >= 35) return { grade: 'D', posture: 'High Risk' };
  return { grade: 'F', posture: 'Critical Risk' };
}

function postureForBucket(bucketReadiness, counts, consequentialCounts = null) {
  if (!counts || !(counts.total > 0)) return 'Healthy';
  if (!consequentialCounts || typeof consequentialCounts !== 'object') {
    if (counts.critical > 0 || bucketReadiness < 35) return 'Critical';
    if (counts.high >= 2 || bucketReadiness < 55) return 'High';
    if (counts.high === 1 || counts.medium >= 3 || bucketReadiness < 75) return 'Elevated';
    return 'Moderate';
  }
  const cSensCrit = Number(consequentialCounts.consequentialSensitiveCriticals) || 0;
  const cCrit = Number(consequentialCounts.consequentialCriticals) || 0;
  const cSensHigh = Number(consequentialCounts.consequentialSensitiveHighs) || 0;
  const cHigh = Number(consequentialCounts.consequentialHighs) || 0;
  const score = Number.isFinite(Number(bucketReadiness)) ? Number(bucketReadiness) : 100;

  if (cSensCrit >= 1 || cCrit >= 2 || score < 35) return 'Critical';
  if (cCrit >= 1 || cSensHigh >= 2 || cHigh >= 3 || score < 55) return 'High';
  if (cSensHigh >= 1 || cHigh >= 1 || score < 75) return 'Elevated';
  return 'Moderate';
}

function postureForCounts(counts) {
  return postureForBucket(100, counts, null);
}

function lstatContainedPathNoFollow(resolvedCwd, relNative) {
  if (!relNative || relNative === '.') {
    const st = assertNotSymlinkIfExists(resolvedCwd, 'working directory');
    return { stat: st, hasSymlink: false };
  }
  const parts = relNative.split(path.sep).filter((p) => p && p !== '.');
  let cur = resolvedCwd;
  let lastStat = null;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        return { stat: null, hasSymlink: true };
      }
      lastStat = st;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { stat: null, hasSymlink: false };
      }
      throw err;
    }
  }
  return { stat: lastStat, hasSymlink: false };
}

function resolveReportScanTargets(resolvedCwd, rawTarget) {
  if (rawTarget === undefined || rawTarget === null) {
    return { scanTargets: ['.'], hasScopedSubTarget: false, subDirs: [] };
  }
  const list = Array.isArray(rawTarget)
    ? rawTarget
    : typeof rawTarget === 'string'
      ? rawTarget.split(',')
      : [];
  const cleaned = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const unwrapped = stripOuterLocationWrappers(item);
    if (unwrapped) cleaned.push(unwrapped);
  }
  if (cleaned.length === 0 || cleaned.some((t) => t === '.' || t === './')) {
    return { scanTargets: ['.'], hasScopedSubTarget: false, subDirs: [] };
  }

  const matchedTargets = [];
  const subDirs = [];
  for (const item of cleaned) {
    const { pathPart } = splitTrailingLineSpecifier(item);
    const cand = pathPart || item;
    if (!cand || cand.includes('\0')) continue;
    const candAbs = path.resolve(resolvedCwd, cand);
    const relNative = path.relative(resolvedCwd, candAbs);
    if (relNative === '') {
      return { scanTargets: ['.'], hasScopedSubTarget: false, subDirs: [] };
    }
    if (relNative.startsWith('..') || path.isAbsolute(relNative)) {
      continue;
    }
    const check = lstatContainedPathNoFollow(resolvedCwd, relNative);
    if (check.hasSymlink || !check.stat) continue;
    if (!check.stat.isFile() && !check.stat.isDirectory()) continue;
    const relPosix = relNative.split(path.sep).join('/');
    if (!matchedTargets.includes(relPosix)) {
      matchedTargets.push(relPosix);
    }
    if (check.stat.isDirectory() && !subDirs.includes(relPosix)) {
      subDirs.push(relPosix);
    }
  }

  if (matchedTargets.length > 0) {
    return { scanTargets: matchedTargets, hasScopedSubTarget: true, subDirs };
  }
  return { scanTargets: ['.'], hasScopedSubTarget: false, subDirs: [] };
}

function resolveReportCoverageInputs(opts, resolvedCwd, shouldScanDisk, excludedRelPaths, excludedRelDirPrefixes) {
  const explicitInventory =
    opts.coverageInventory !== undefined ? opts.coverageInventory : opts.inventory;
  if (explicitInventory !== undefined) {
    const trustBoundaryFiles =
      opts.trustBoundaryFiles !== undefined
        ? opts.trustBoundaryFiles
        : shouldScanDisk && opts.noCoverageScan !== true
          ? loadTrustBoundaryFiles(resolvedCwd)
          : [];
    return { inventory: explicitInventory, trustBoundaryFiles };
  }

  if (!shouldScanDisk || opts.noCoverageScan === true) {
    return {
      inventory: [],
      trustBoundaryFiles: opts.trustBoundaryFiles !== undefined ? opts.trustBoundaryFiles : [],
    };
  }

  const targetRes = resolveReportScanTargets(resolvedCwd, opts.target);
  const scanRes = scanAuditTargetFiles(resolvedCwd, targetRes.scanTargets);
  const inventory = scanRes.files.filter((f) => {
    if (excludedRelPaths.has(f.relPath)) return false;
    for (const dirPrefix of excludedRelDirPrefixes) {
      if (f.relPath === dirPrefix || f.relPath.startsWith(`${dirPrefix}/`)) {
        return false;
      }
    }
    return true;
  });

  if (opts.trustBoundaryFiles !== undefined) {
    return { inventory, trustBoundaryFiles: opts.trustBoundaryFiles };
  }

  const rawTbs = [...loadTrustBoundaryFiles(resolvedCwd)];
  for (const subDir of targetRes.subDirs) {
    const subTbs = loadTrustBoundaryFiles(path.join(resolvedCwd, subDir));
    for (const subTb of subTbs) {
      const prefixed = `${subDir}/${subTb}`;
      if (!rawTbs.includes(prefixed)) rawTbs.push(prefixed);
    }
  }

  if (!targetRes.hasScopedSubTarget) {
    return { inventory, trustBoundaryFiles: rawTbs };
  }

  const invIndex = createRepoFileIndexFromPaths(
    inventory.map((f) => f.relPath),
    []
  );
  const scopedTbs = rawTbs.filter((tb) => {
    if (targetRes.scanTargets.some((st) => tb === st || tb.startsWith(`${st}/`))) return true;
    if (invIndex.files.has(tb)) return true;
    if (inventory.some((f) => f.relPath.startsWith(`${tb}/`))) return true;
    const suffixHit = invIndex.suffixToPath.get(tb);
    return typeof suffixHit === 'string' && suffixHit.length > 0;
  });

  return { inventory, trustBoundaryFiles: scopedTbs };
}

function checkBaselineLocationCoveredInRun2(coverageSummary, parsedLoc) {
  if (!coverageSummary || coverageSummary.available !== true) return false;
  if (!parsedLoc || parsedLoc.isGeneric || !parsedLoc.normPath) return false;

  if (Array.isArray(coverageSummary.files)) {
    return Boolean(
      isFileLocationCovered(
        coverageSummary,
        parsedLoc.normPath,
        parsedLoc.lineStart,
        parsedLoc.lineEnd
      )
    );
  }

  if (Array.isArray(coverageSummary.fullReadFilePaths) && coverageSummary.fullReadFilePaths.length > 0) {
    const idx = createRepoFileIndexFromPaths(coverageSummary.fullReadFilePaths, []);
    if (idx.files.has(parsedLoc.normPath)) return true;
    const resolved = idx.suffixToPath.get(parsedLoc.normPath);
    return typeof resolved === 'string' && resolved.length > 0;
  }

  return false;
}

const NON_SUBSTANTIVE_BASELINE_EVIDENCE = new Set([
  '',
  '-',
  '--',
  '---',
  '.',
  '..',
  '...',
  'none',
  'none.',
  'n/a',
  'na',
  'nil',
  'null',
  'tbd',
  'todo',
  'unknown',
  'unspecified',
]);

function hasSubstantiveBaselineEvidence(rawEvidence) {
  if (typeof rawEvidence !== 'string') return false;
  let s = rawEvidence.trim();
  if (!s) return false;
  if (s.length >= 2 && s[0] === '<' && s[s.length - 1] === '>') return false;
  for (let pass = 0; pass < 2 && s.length >= 2; pass += 1) {
    const first = s[0];
    const last = s[s.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'") || (first === '`' && last === '`')) {
      s = s.slice(1, -1).trim();
    } else {
      break;
    }
  }
  if (!s || NON_SUBSTANTIVE_BASELINE_EVIDENCE.has(s.toLowerCase())) return false;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (isAsciiAlpha(code) || isAsciiDigit(code) || code >= 0x80) {
      return true;
    }
  }
  return false;
}

function baselineCheckPrecedence(check) {
  if (!check || typeof check !== 'object') return -1;
  if (check.status === 'persisting') return 3;
  const hasEvidence = hasSubstantiveBaselineEvidence(check.evidence);
  if (check.status === 'fixed' && hasEvidence) return 2;
  if (check.status === 'unable_to_verify') return 1;
  if (check.status === 'fixed') return 0;
  return -1;
}

function formatBaselineCheckRecord(check) {
  if (!check) return null;
  const out = {
    id: check.id,
    status: check.status,
    location: check.location || '',
    evidence: check.evidence || '',
  };
  if (check.handle) out.handle = check.handle;
  if (check.displayName) out.displayName = check.displayName;
  if (check.board) out.board = check.board;
  if (Number.isInteger(check.postNumber)) out.postNumber = check.postNumber;
  return out;
}

/**
 * Compute a deterministic 4-way baseline regression delta classifying every
 * prior and current finding into 4 disjoint buckets:
 *   1. `persisting`   — confirmed `status=persisting` by `BASELINE_CHECK` OR
 *                       matched to a Run-2 finding via `findingsMatchForDedupe`.
 *   2. `fixed`        — explicitly confirmed `status=fixed` with non-empty
 *                       `evidence` by `BASELINE_CHECK` and NOT re-reported in Run 2.
 *   3. `newFindings`  — Run-2 findings matching no baseline finding.
 *   4. `notRechecked` — baseline findings neither matched in Run 2 nor verified
 *                       as `persisting`/`fixed` (including `unable_to_verify` or
 *                       unsubstantiated `fixed` claims), annotated with
 *                       `fileWasCoveredInRun2: true|false`.
 */
function computeBaselineDelta(
  baselineFindings,
  currentFindings,
  baselineChecks,
  coverageSummary = null,
  dedupeContext = null
) {
  const rawBaseline = Array.isArray(baselineFindings) ? baselineFindings : [];
  const rawCurrent = Array.isArray(currentFindings) ? currentFindings : [];
  const rawChecks =
    typeof baselineChecks === 'string'
      ? parseBaselineChecks(baselineChecks)
      : Array.isArray(baselineChecks)
        ? baselineChecks
        : [];
  const ctx = dedupeContext && typeof dedupeContext === 'object' ? dedupeContext : {};

  // Gather coverage & observed locations so path normalization works seamlessly
  const covFilePaths = [];
  if (coverageSummary && typeof coverageSummary === 'object') {
    if (Array.isArray(coverageSummary.files)) {
      for (const f of coverageSummary.files) {
        if (f && typeof f.relPath === 'string' && f.relPath.trim()) {
          covFilePaths.push(f.relPath.trim());
        }
      }
    } else if (Array.isArray(coverageSummary.fullReadFilePaths)) {
      for (const p of coverageSummary.fullReadFilePaths) {
        if (typeof p === 'string' && p.trim()) covFilePaths.push(p.trim());
      }
    }
  }

  const observedLocations = [...covFilePaths];
  for (const item of rawBaseline) {
    if (!item || typeof item !== 'object') continue;
    const loc = item.location || item.rawLocation || item.file || item.path || '';
    if (typeof loc === 'string' && loc.trim()) observedLocations.push(loc);
  }
  for (const item of rawCurrent) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.location === 'string' && item.location.trim()) observedLocations.push(item.location);
    if (Array.isArray(item.allLocations)) {
      for (const alt of item.allLocations) {
        if (typeof alt === 'string' && alt.trim()) observedLocations.push(alt);
      }
    }
  }
  for (const chk of rawChecks) {
    if (chk && typeof chk === 'object' && typeof chk.location === 'string' && chk.location.trim()) {
      observedLocations.push(chk.location);
    }
  }

  let effectiveIndex = normalizeRepoFileIndexInput(ctx.repoFileIndex);
  if (effectiveIndex) {
    effectiveIndex = buildRepoFileIndex({
      cwd: ctx.cwd || null,
      targetPrefixes: ctx.targetPrefixes,
      platform: ctx.platform,
      files: [...effectiveIndex.files],
      observedLocations,
      scanDisk: false,
    });
  } else {
    const hasCtxCwd = typeof ctx.cwd === 'string' && ctx.cwd.trim().length > 0;
    const scanDisk = ctx.scanDisk !== undefined ? Boolean(ctx.scanDisk) : hasCtxCwd;
    effectiveIndex = buildRepoFileIndex({
      cwd: hasCtxCwd ? ctx.cwd : null,
      targetPrefixes: ctx.targetPrefixes,
      platform: ctx.platform,
      files: Array.isArray(ctx.repoFiles)
        ? ctx.repoFiles
        : !scanDisk && covFilePaths.length > 0
          ? covFilePaths
          : undefined,
      observedLocations,
      scanDisk,
    });
  }

  const effectiveDedupeContext = {
    cwd: ctx.cwd || null,
    targetPrefixes: ctx.targetPrefixes,
    platform: ctx.platform,
    proximityLines: ctx.proximityLines,
    repoFileIndex: effectiveIndex,
  };

  // Pre-scan explicit baselineIds so auto-allocated BASE-### IDs never collide
  const validBaseline = [];
  const reservedIds = new Set();
  for (const item of rawBaseline) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const title = sanitizeText(item.title || item.summary || item.issue || '', 140);
    if (!title) continue;
    const explicitId = sanitizeBaselineId(item.baselineId);
    if (explicitId) reservedIds.add(explicitId);
    validBaseline.push({ item, title, explicitId });
  }

  const assignedIds = new Set();
  let nextAutoId = 1;
  const allocateId = (explicitId) => {
    if (explicitId && !assignedIds.has(explicitId)) {
      assignedIds.add(explicitId);
      return explicitId;
    }
    while (true) {
      const cand = `BASE-${String(nextAutoId).padStart(3, '0')}`;
      nextAutoId += 1;
      if (!reservedIds.has(cand) && !assignedIds.has(cand)) {
        assignedIds.add(cand);
        return cand;
      }
    }
  };

  const normalizedBaseline = validBaseline.map(({ item, title, explicitId }) => {
    const baselineId = allocateId(explicitId);
    const rawPersona =
      typeof item.sourcePersonaId === 'string' && item.sourcePersonaId.trim()
        ? item.sourcePersonaId.trim().toLowerCase()
        : null;
    const sourceInfo = normalizeBaselineFindingSources(item.sources, rawPersona);
    const severity = normalizeSeverity(item.severity || item.sev, 'medium');
    const bucket = normalizeBucket(item.bucket || item.category || item.domain, sourceInfo.sourcePersonaId);
    const orgRisk = normalizeOrgRisk(
      item.orgRisk || item.risk || item.businessrisk,
      bucket,
      sourceInfo.sourcePersonaId
    );
    const rawLoc = sanitizeText(item.location || item.rawLocation || item.file || item.path || 'repository', 320);
    const parsedLoc = parseAndNormalizeLocation(rawLoc, effectiveDedupeContext);
    const priorId =
      typeof item.priorId === 'string' && item.priorId.trim()
        ? sanitizeText(item.priorId, 48)
        : typeof item.id === 'string' && item.id.trim()
          ? sanitizeText(item.id, 48)
          : null;

    const likelihood = normalizeLikelihood(item.likelihood || item.prob || item.probability, severity);
    const impact = normalizeImpact(item.impact, severity);
    const rawMass = Number(item.effectiveRiskMass);
    const effectiveRiskMass = Number.isFinite(rawMass) && rawMass > 0 ? round2(rawMass) : undefined;
    const rawFanIn = Number(item.fanIn);
    const fanIn = Number.isFinite(rawFanIn) && rawFanIn >= 0 ? Math.floor(rawFanIn) : 0;
    const rawBlast = Number(item.blastMultiplier);
    const blastMultiplier = Number.isFinite(rawBlast) && rawBlast >= 1 ? round3(rawBlast) : 1;

    return {
      baselineId,
      priorId,
      title,
      severity,
      bucket,
      likelihood,
      impact,
      orgRisk,
      location: parsedLoc.canonicalLocation,
      rawLocation: rawLoc,
      _parsedLoc: parsedLoc,
      evidence: sanitizeText(item.evidence || item.details || item.proof || '', 240),
      recommendation: sanitizeText(item.recommendation || item.fix || item.action || '', 240),
      sources: sourceInfo.sources,
      sourcePersonaId: sourceInfo.sourcePersonaId,
      ...(effectiveRiskMass !== undefined ? { effectiveRiskMass } : {}),
      fanIn,
      blastMultiplier,
      corroborated: Boolean(item.corroborated) || sourceInfo.sources.length > 1,
    };
  });

  const normalizedCurrent = [];
  for (let i = 0; i < rawCurrent.length; i += 1) {
    const item = rawCurrent[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const title = sanitizeText(item.title || item.summary || '', 140);
    if (!title) continue;
    const severity = normalizeSeverity(item.severity || item.sev, 'medium');
    const sourcePersonaId =
      typeof item.sourcePersonaId === 'string' && item.sourcePersonaId.trim()
        ? item.sourcePersonaId.trim().toLowerCase()
        : Array.isArray(item.sources) && item.sources.length > 0 && item.sources[0] && item.sources[0].personaId
          ? String(item.sources[0].personaId).trim().toLowerCase()
          : null;
    const bucket = normalizeBucket(item.bucket || item.category || item.domain, sourcePersonaId);
    const orgRisk = normalizeOrgRisk(item.orgRisk || item.risk, bucket, sourcePersonaId);
    const rawLoc = sanitizeText(item.location || item.file || item.path || 'repository', 320);
    const parsedLoc = parseAndNormalizeLocation(rawLoc, effectiveDedupeContext);
    const allLocations = Array.isArray(item.allLocations)
      ? item.allLocations.filter((l) => typeof l === 'string' && l.trim())
      : [parsedLoc.canonicalLocation];

    const likelihood = normalizeLikelihood(item.likelihood || item.prob || item.probability, severity);
    const impact = normalizeImpact(item.impact, severity);
    const rawMass = Number(item.effectiveRiskMass);
    const effectiveRiskMass = Number.isFinite(rawMass) && rawMass > 0 ? round2(rawMass) : undefined;
    const rawFanIn = Number(item.fanIn);
    const fanIn = Number.isFinite(rawFanIn) && rawFanIn >= 0 ? Math.floor(rawFanIn) : 0;
    const rawBlast = Number(item.blastMultiplier);
    const blastMultiplier = Number.isFinite(rawBlast) && rawBlast >= 1 ? round3(rawBlast) : 1;

    normalizedCurrent.push({
      id: typeof item.id === 'string' && item.id.trim() ? sanitizeText(item.id, 48) : null,
      title,
      severity,
      bucket,
      likelihood,
      impact,
      orgRisk,
      location: parsedLoc.canonicalLocation,
      allLocations,
      evidence: sanitizeText(item.evidence || item.details || '', 240),
      sources: Array.isArray(item.sources) ? item.sources : [],
      sourcePersonaId,
      ...(effectiveRiskMass !== undefined ? { effectiveRiskMass } : {}),
      fanIn,
      blastMultiplier,
      corroborated: Boolean(item.corroborated),
    });
  }

  // Index baseline findings by baselineId (and unique priorId fallback) for BASELINE_CHECK matching
  const byBaselineIdLower = new Map();
  const byPriorIdLower = new Map();
  for (const bf of normalizedBaseline) {
    byBaselineIdLower.set(bf.baselineId.toLowerCase(), bf.baselineId);
    if (bf.priorId) {
      const pKey = bf.priorId.toLowerCase();
      if (!byPriorIdLower.has(pKey)) {
        byPriorIdLower.set(pKey, bf.baselineId);
      } else if (byPriorIdLower.get(pKey) !== bf.baselineId) {
        byPriorIdLower.set(pKey, null);
      }
    }
  }

  const normalizedChecks = [];
  const checkByBaselineId = new Map();
  const orphanChecks = [];

  for (const rawChk of rawChecks) {
    if (!rawChk || typeof rawChk !== 'object' || Array.isArray(rawChk)) continue;
    const id = sanitizeBaselineId(rawChk.id);
    const status = normalizeBaselineCheckStatus(rawChk.status);
    if (!id || !status) continue;
    const chk = {
      id,
      status,
      location: sanitizeText(rawChk.location || '', 320),
      evidence: sanitizeText(rawChk.evidence || '', 320),
      handle: typeof rawChk.handle === 'string' && rawChk.handle.trim() ? rawChk.handle.trim() : undefined,
      displayName:
        typeof rawChk.displayName === 'string' && rawChk.displayName.trim() ? rawChk.displayName.trim() : undefined,
      board: typeof rawChk.board === 'string' && rawChk.board.trim() ? rawChk.board.trim() : undefined,
      postNumber: Number.isInteger(rawChk.postNumber) ? rawChk.postNumber : undefined,
    };
    normalizedChecks.push(chk);

    const idLower = id.toLowerCase();
    const targetBaselineId =
      byBaselineIdLower.get(idLower) ||
      (byPriorIdLower.has(idLower) ? byPriorIdLower.get(idLower) : null);

    if (!targetBaselineId) {
      orphanChecks.push(formatBaselineCheckRecord(chk));
      continue;
    }

    const prev = checkByBaselineId.get(targetBaselineId);
    if (!prev) {
      checkByBaselineId.set(targetBaselineId, chk);
    } else {
      const prevRank = baselineCheckPrecedence(prev);
      const nextRank = baselineCheckPrecedence(chk);
      if (nextRank > prevRank || (nextRank === prevRank && !prev.evidence && chk.evidence)) {
        checkByBaselineId.set(targetBaselineId, chk);
      }
    }
  }

  const findingMatchesBaseline = (bf, cf) => {
    if (findingsMatchForDedupe(bf, cf, effectiveDedupeContext)) return true;
    if (Array.isArray(cf.allLocations) && cf.allLocations.length > 1) {
      for (let k = 0; k < cf.allLocations.length; k += 1) {
        const altLoc = cf.allLocations[k];
        if (!altLoc || altLoc === cf.location) continue;
        if (findingsMatchForDedupe(bf, { ...cf, location: altLoc }, effectiveDedupeContext)) {
          return true;
        }
      }
    }
    return false;
  };

  // Match Run-2 findings against baseline findings
  const matchedCurrentByBaseline = normalizedBaseline.map(() => []);
  const matchedCurrentIndices = new Set();

  for (let bIdx = 0; bIdx < normalizedBaseline.length; bIdx += 1) {
    const bf = normalizedBaseline[bIdx];
    for (let cIdx = 0; cIdx < normalizedCurrent.length; cIdx += 1) {
      const cf = normalizedCurrent[cIdx];
      if (findingMatchesBaseline(bf, cf)) {
        matchedCurrentByBaseline[bIdx].push(cf);
        matchedCurrentIndices.add(cIdx);
      }
    }
  }

  const persisting = [];
  const fixed = [];
  const notRechecked = [];
  const newFindings = [];

  for (let bIdx = 0; bIdx < normalizedBaseline.length; bIdx += 1) {
    const bf = normalizedBaseline[bIdx];
    const matchedCurrent = matchedCurrentByBaseline[bIdx];
    const check = checkByBaselineId.get(bf.baselineId) || null;
    const hasCheckEvidence = Boolean(check && hasSubstantiveBaselineEvidence(check.evidence));

    if (matchedCurrent.length > 0 || (check && check.status === 'persisting')) {
      const matchedBy =
        matchedCurrent.length > 0 && check && check.status === 'persisting'
          ? 'both'
          : matchedCurrent.length > 0
            ? 'run2_match'
            : 'baseline_check';
      const primaryCurrent = matchedCurrent.length > 0 ? matchedCurrent[0] : null;
      const entry = {
        baselineId: bf.baselineId,
        priorId: bf.priorId,
        title: bf.title,
        severity: bf.severity,
        bucket: bf.bucket,
        likelihood: bf.likelihood,
        impact: bf.impact,
        orgRisk: bf.orgRisk,
        location: bf.location,
        sources: bf.sources,
        sourcePersonaId: bf.sourcePersonaId,
        ...(bf.effectiveRiskMass !== undefined ? { effectiveRiskMass: bf.effectiveRiskMass } : {}),
        fanIn: bf.fanIn || 0,
        blastMultiplier: bf.blastMultiplier || 1,
        corroborated: Boolean(bf.corroborated),
        matchedBy,
        currentFindingId: primaryCurrent ? primaryCurrent.id : null,
        currentFindingIds: matchedCurrent.map((cf) => cf.id).filter(Boolean),
        currentTitle: primaryCurrent ? primaryCurrent.title : null,
        currentLocation: primaryCurrent ? primaryCurrent.location : null,
        currentSeverity: primaryCurrent ? primaryCurrent.severity : null,
        currentLikelihood: primaryCurrent ? primaryCurrent.likelihood : null,
        currentImpact: primaryCurrent ? primaryCurrent.impact : null,
        ...(primaryCurrent && primaryCurrent.effectiveRiskMass !== undefined
          ? { currentEffectiveRiskMass: primaryCurrent.effectiveRiskMass }
          : {}),
        baselineCheck: formatBaselineCheckRecord(check),
      };
      if (matchedCurrent.length > 0 && check && check.status === 'fixed') {
        entry.conflictingFixedCheck = true;
      }
      persisting.push(entry);
    } else if (check && check.status === 'fixed' && hasCheckEvidence) {
      fixed.push({
        baselineId: bf.baselineId,
        priorId: bf.priorId,
        title: bf.title,
        severity: bf.severity,
        bucket: bf.bucket,
        likelihood: bf.likelihood,
        impact: bf.impact,
        orgRisk: bf.orgRisk,
        location: bf.location,
        sources: bf.sources,
        sourcePersonaId: bf.sourcePersonaId,
        ...(bf.effectiveRiskMass !== undefined ? { effectiveRiskMass: bf.effectiveRiskMass } : {}),
        fanIn: bf.fanIn || 0,
        blastMultiplier: bf.blastMultiplier || 1,
        corroborated: Boolean(bf.corroborated),
        verifiedLocation: check.location || bf.location,
        evidence: check.evidence,
        verifiedBy: check.displayName || check.handle || BASELINE_VERIFIER_HANDLE,
        baselineCheck: formatBaselineCheckRecord(check),
      });
    } else {
      const fileWasCoveredInRun2 = checkBaselineLocationCoveredInRun2(coverageSummary, bf._parsedLoc);
      let reason;
      if (check && check.status === 'unable_to_verify') {
        reason = check.evidence || 'baseline-verifier reported unable_to_verify';
      } else if (check && check.status === 'fixed' && !hasCheckEvidence) {
        reason = 'BASELINE_CHECK status=fixed lacked concrete evidence';
      } else if (!fileWasCoveredInRun2) {
        reason = 'file/range was not read in full in Run 2 and no BASELINE_CHECK verified status';
      } else {
        reason = 'not re-reported in Run 2 and no BASELINE_CHECK confirmed fixed or persisting';
      }

      notRechecked.push({
        baselineId: bf.baselineId,
        priorId: bf.priorId,
        title: bf.title,
        severity: bf.severity,
        bucket: bf.bucket,
        likelihood: bf.likelihood,
        impact: bf.impact,
        orgRisk: bf.orgRisk,
        location: bf.location,
        sources: bf.sources,
        sourcePersonaId: bf.sourcePersonaId,
        ...(bf.effectiveRiskMass !== undefined ? { effectiveRiskMass: bf.effectiveRiskMass } : {}),
        fanIn: bf.fanIn || 0,
        blastMultiplier: bf.blastMultiplier || 1,
        fileWasCoveredInRun2,
        coverageGap: !fileWasCoveredInRun2,
        checkStatus: check ? check.status : 'missing',
        reason,
        baselineCheck: formatBaselineCheckRecord(check),
      });
    }
  }

  for (let cIdx = 0; cIdx < normalizedCurrent.length; cIdx += 1) {
    if (matchedCurrentIndices.has(cIdx)) continue;
    const cf = normalizedCurrent[cIdx];
    newFindings.push({
      id: cf.id,
      title: cf.title,
      severity: cf.severity,
      bucket: cf.bucket,
      likelihood: cf.likelihood,
      impact: cf.impact,
      orgRisk: cf.orgRisk,
      location: cf.location,
      evidence: cf.evidence,
      sources: cf.sources,
      sourcePersonaId: cf.sourcePersonaId,
      ...(cf.effectiveRiskMass !== undefined ? { effectiveRiskMass: cf.effectiveRiskMass } : {}),
      fanIn: cf.fanIn || 0,
      blastMultiplier: cf.blastMultiplier || 1,
      corroborated: cf.corroborated,
    });
  }

  const coverageGapNotRechecked = notRechecked.filter((item) => !item.fileWasCoveredInRun2).length;
  const coveredNotRechecked = notRechecked.length - coverageGapNotRechecked;
  const riskSurfaceDelta = buildBaselineRiskSurfaceDelta({
    persisting,
    fixed,
    newFindings,
    notRechecked,
  });

  return {
    available: true,
    baselineCount: normalizedBaseline.length,
    currentCount: normalizedCurrent.length,
    baselineCheckCount: normalizedChecks.length,
    counts: {
      persisting: persisting.length,
      fixed: fixed.length,
      newFindings: newFindings.length,
      notRechecked: notRechecked.length,
      coverageGapNotRechecked,
      coveredNotRechecked,
    },
    riskSurfaceDelta,
    persisting,
    fixed,
    newFindings,
    notRechecked,
    orphanChecks,
  };
}

/**
 * Aggregate one or more wave board texts or board file paths into a unified
 * executive report with bucketed findings, persona attribution, coverage
 * metrics, optional 4-way baseline regression delta, and business risk exposure
 * metrics.
 */
function aggregateCrewReport(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawBoards = Array.isArray(opts.boards) ? opts.boards : [];
  if (rawBoards.length === 0) {
    throw new Error('aggregateCrewReport requires at least one board in options.boards');
  }

  const hasExplicitCwd = typeof opts.cwd === 'string' && opts.cwd.trim().length > 0;
  const cwd = hasExplicitCwd ? path.resolve(opts.cwd) : process.cwd();
  const parsedBoards = [];
  const allRawFindings = [];
  const allCoverageEntries = [];
  const allBaselineChecks = [];
  const allTurnCapAlerts = [];
  const allParticipants = new Map();
  const excludedRelPaths = new Set();
  const excludedRelDirPrefixes = [];
  const discoveredSiblingClaimsPaths = new Set();

  const hasBaselineInput =
    opts.baseline !== undefined &&
    opts.baseline !== null &&
    !(typeof opts.baseline === 'string' && !opts.baseline.trim()) &&
    !(Array.isArray(opts.baseline) && opts.baseline.length === 0);

  if (hasBaselineInput) {
    for (const relPath of collectBaselineDiskRelPaths(opts.baseline, cwd)) {
      excludedRelPaths.add(relPath);
    }
  }

  const recordExcludedPath = (absTarget, isDir = false) => {
    const rel = path.relative(cwd, path.resolve(absTarget));
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return;
    const relPosix = rel.split(path.sep).join('/');
    if (!relPosix) return;
    if (isDir) {
      if (!excludedRelDirPrefixes.includes(relPosix)) excludedRelDirPrefixes.push(relPosix);
    } else {
      excludedRelPaths.add(relPosix);
    }
  };

  if (Array.isArray(opts.excludePaths)) {
    for (const rawEx of opts.excludePaths) {
      if (typeof rawEx === 'string' && rawEx.trim() && !rawEx.includes('\0')) {
        const absEx = path.isAbsolute(rawEx) ? path.resolve(rawEx) : path.resolve(cwd, rawEx);
        recordExcludedPath(absEx, false);
      }
    }
  }
  if (Array.isArray(opts.excludeDirs)) {
    for (const rawDir of opts.excludeDirs) {
      if (typeof rawDir === 'string' && rawDir.trim() && !rawDir.includes('\0')) {
        const absDir = path.isAbsolute(rawDir) ? path.resolve(rawDir) : path.resolve(cwd, rawDir);
        recordExcludedPath(absDir, true);
      }
    }
  }

  const rawParsedBoardsForAccounting = [];
  for (const entry of rawBoards) {
    let boardText;
    let sourcePath = null;
    if (typeof entry === 'string') {
      if (entry.includes('<!-- crew-board:v1')) {
        boardText = entry;
      } else {
        const rawTarget = path.isAbsolute(entry) ? entry : path.resolve(cwd, entry);
        assertNoAncestorSymlinks(rawTarget, 'board file');
        const resolvedTarget = path.resolve(rawTarget);
        boardText = readRegularFileBounded(resolvedTarget, MAX_BOARD_BYTES, 'board file');
        sourcePath = path.relative(cwd, resolvedTarget) || path.basename(rawTarget);
        recordExcludedPath(resolvedTarget, false);
        const siblingClaims = path.join(path.dirname(resolvedTarget), 'claims.md');
        if (fs.existsSync(siblingClaims)) discoveredSiblingClaimsPaths.add(siblingClaims);
      }
    } else if (entry && typeof entry === 'object' && typeof entry.content === 'string') {
      boardText = entry.content;
      sourcePath = entry.path || null;
      if (typeof entry.path === 'string' && entry.path.trim() && !entry.path.includes('\0')) {
        const absP = path.isAbsolute(entry.path) ? path.resolve(entry.path) : path.resolve(cwd, entry.path);
        recordExcludedPath(absP, false);
      }
    } else if (entry && typeof entry === 'object' && typeof entry.path === 'string') {
      const rawTarget = path.isAbsolute(entry.path) ? entry.path : path.resolve(cwd, entry.path);
      assertNoAncestorSymlinks(rawTarget, 'board file');
      const resolvedTarget = path.resolve(rawTarget);
      boardText = readRegularFileBounded(resolvedTarget, MAX_BOARD_BYTES, 'board file');
      sourcePath = path.relative(cwd, resolvedTarget) || path.basename(rawTarget);
      recordExcludedPath(resolvedTarget, false);
    } else {
      throw new Error('Invalid board entry: expected board.md path, raw board text, or { path|content }');
    }

    const parsed = parseFindingsFromBoard(boardText, { cwd: hasExplicitCwd ? cwd : null });
    try {
      rawParsedBoardsForAccounting.push(parseBoard(boardText));
    } catch {
      // Non-fatal
    }
    const boardTurnCapAlerts = parseTurnCapAlertsFromBoard(boardText, sourcePath);
    if (boardTurnCapAlerts.length > 0) {
      allTurnCapAlerts.push(...boardTurnCapAlerts);
    }
    parsedBoards.push({
      flashmob: parsed.flashmob,
      path: sourcePath,
      postCount: parsed.postCount,
      findingCount: parsed.findings.length,
      participants: parsed.participants.map((p) => ({
        handle: p.handle,
        personaId: p.personaId,
        displayName: p.displayName,
        bucket: p.defaultBucket,
        posts: p.posts,
      })),
    });

    for (const part of parsed.participants) {
      if (!allParticipants.has(part.handle)) {
        allParticipants.set(part.handle, { ...part });
      } else {
        allParticipants.get(part.handle).posts += part.posts;
      }
    }
    for (const f of parsed.findings) {
      if (allRawFindings.length < MAX_TOTAL_FINDINGS) {
        allRawFindings.push(f);
      }
    }
    for (const ce of parsed.coverageEntries) {
      allCoverageEntries.push(ce);
    }
    if (Array.isArray(parsed.baselineChecks)) {
      for (const bc of parsed.baselineChecks) {
        if (allBaselineChecks.length < MAX_TOTAL_FINDINGS * 2) {
          allBaselineChecks.push(bc);
        }
      }
    }
  }

  // Build repository file & unambiguous-suffix index for location normalization + dedupe
  const hasDiskBoardEntry = rawBoards.some(
    (entry) =>
      (typeof entry === 'string' && !entry.includes('<!-- crew-board:v1')) ||
      (entry && typeof entry === 'object' && typeof entry.path === 'string' && typeof entry.content !== 'string')
  );
  const shouldScanDisk =
    opts.scanDisk !== undefined ? Boolean(opts.scanDisk) : hasExplicitCwd || hasDiskBoardEntry;
  const repoFileIndex = opts.repoFileIndex
    ? normalizeRepoFileIndexInput(opts.repoFileIndex)
    : buildRepoFileIndex({
        cwd,
        targetPrefixes: opts.target,
        observedLocations: allRawFindings.map((f) => f.location),
        files: Array.isArray(opts.repoFiles) ? opts.repoFiles : undefined,
        scanDisk: shouldScanDisk,
      });
  const dedupeContext = {
    cwd,
    targetPrefixes: opts.target,
    repoFileIndex,
    proximityLines: opts.proximityLines,
    keepInternalBuckets: true,
  };

  // Deduplicate & merge corroborated findings
  const merged = dedupeFindings(allRawFindings, dedupeContext);

  // Optional code-graph blast radius index (propeller-graph first, rustygraphify fallback)
  const graphIndex = loadGraphBlastIndex({
    cwd,
    graphPath: opts.graphPath,
    buildGraph: Boolean(opts.buildGraph),
    env: opts.env,
    timeoutMs: opts.timeoutMs,
  });

  // Score, sort deterministically, and assign IDs F-01..F-NN
  for (const f of merged) {
    const blastInfo = lookupFindingBlastRadius(f.location, graphIndex, cwd);
    const metrics = computeFindingMetrics(f, blastInfo);
    delete f._mergedBuckets;
    f.riskScore = metrics.riskScore;
    f.effectiveRiskMass = metrics.effectiveRiskMass;
    f.corroborationMultiplier = metrics.corroborationMultiplier;
    f.blastMultiplier = metrics.blastMultiplier;
    f.fanIn = metrics.fanIn;
    f.matchedGraphPath = metrics.matchedGraphPath;
    f.distinctBuckets = metrics.distinctBuckets;
    f.crossBucketCorroborated = metrics.crossBucketCorroborated;
  }

  merged.sort((a, b) => {
    if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
    if (b.effectiveRiskMass !== a.effectiveRiskMass) return b.effectiveRiskMass - a.effectiveRiskMass;
    const sevDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (sevDiff !== 0) return sevDiff;
    if (b.sources.length !== a.sources.length) return b.sources.length - a.sources.length;
    const bCmp = lexCompare(a.bucket, b.bucket);
    if (bCmp !== 0) return bCmp;
    return lexCompare(a.title, b.title);
  });

  const findings = merged.map((f, idx) => ({
    id: `F-${String(idx + 1).padStart(2, '0')}`,
    ...f,
  }));

  // Global severity counts, Readiness Score (0..100), buckets & org risks
  const coverageInputs = resolveReportCoverageInputs(
    opts,
    cwd,
    shouldScanDisk,
    excludedRelPaths,
    excludedRelDirPrefixes
  );
  const coverage = computeCoverageSummary(
    allCoverageEntries,
    coverageInputs.inventory,
    coverageInputs.trustBoundaryFiles,
    {
      cwd: shouldScanDisk || hasExplicitCwd ? cwd : null,
      lowCoverageThresholdPct:
        typeof opts.lowCoverageThresholdPct === 'number'
          ? opts.lowCoverageThresholdPct
          : DEFAULT_LOW_COVERAGE_THRESHOLD_PCT,
    }
  );
  if (coverage.available === true) {
    const coveredHandles = new Set(coverage.byAgent.map((a) => a.handle));
    for (const p of allParticipants.values()) {
      if (!coveredHandles.has(p.handle)) {
        coveredHandles.add(p.handle);
        coverage.byAgent.push({
          handle: p.handle,
          personaId: p.personaId,
          displayName: p.displayName,
          entryCount: 0,
          fullReadFiles: 0,
          completedFiles: 0,
          fullReadLines: 0,
          fullReadBytes: 0,
          byteCoveragePct: 0,
          fileCoveragePct: 0,
          grepFiles: [],
          grepCount: 0,
          skippedFiles: [],
          skippedCount: 0,
          trustBoundaryReadFiles: [],
        });
      }
    }
    coverage.byAgent.sort((a, b) => b.fullReadBytes - a.fullReadBytes || lexCompare(a.handle, b.handle));

    if (
      coverage.byteCoveragePct < coverage.lowCoverageThresholdPct ||
      coverage.unreadTrustBoundaryFiles.length > 0 ||
      allTurnCapAlerts.length > 0
    ) {
      coverage.isProvisional = true;
      if (allTurnCapAlerts.length > 0) {
        coverage.turnCapAlerts = allTurnCapAlerts;
        if (Array.isArray(coverage.provisionalReasons)) {
          coverage.provisionalReasons.push(
            `${allTurnCapAlerts.length} audit agent(s) hit their turn cap before finishing (${allTurnCapAlerts.map((a) => `@${a.handle}`).join(', ')})`
          );
        }
      }
    }
  }

  const hasRepoFilesOnDisk =
    (shouldScanDisk || hasExplicitCwd) &&
    (coverageInputs.inventory.length > 0 ||
      (graphIndex && graphIndex.nodeCount > 0) ||
      Boolean(opts.stage0));
  const readinessContext = {
    cwd: hasRepoFilesOnDisk ? cwd : null,
    graphIndex,
    stage0: opts.stage0 || null,
    applicationProfile: opts.applicationProfile || null,
  };
  const metricsBundle = computeReadinessMetrics(findings, coverage, readinessContext);
  const {
    scoringModel,
    applicationProfile,
    gradeCeiling,
    gradeCeilingReason,
    severityCounts,
    totalPenalty,
    rawPenalty,
    readinessScore,
    riskGrade,
    basePosture,
    overallPosture,
    buckets,
    orgRisks,
  } = metricsBundle;

  const agentAttribution = buildAgentAttribution(findings, [...allParticipants.values()]);
  const corroboration = buildCorroborationMatrix(findings, agentAttribution);
  const riskSurface = buildRiskSurfaceAnalysis(findings, graphIndex, totalPenalty, {
    coverage,
    cwd: readinessContext.cwd,
    graphIndex,
    stage0: readinessContext.stage0,
    applicationProfile,
  });
  const waveSummary = buildWaveExecutionSummary(parsedBoards, findings, agentAttribution);

  let baselineDelta = null;
  if (hasBaselineInput) {
    const baselineFindings = loadBaselineFindings(opts.baseline, {
      cwd: hasExplicitCwd ? cwd : undefined,
      target: opts.target,
      repoFileIndex,
    });
    baselineDelta = computeBaselineDelta(
      baselineFindings,
      findings,
      allBaselineChecks,
      coverage,
      dedupeContext
    );
  }

  const title = sanitizeText(
    opts.title || `Crew Executive Audit Report — ${parsedBoards[0].flashmob}`,
    120
  );
  const target = sanitizeText(opts.target || '.', 120);
  const generatedAtUtc = new Date().toISOString();

  // Mediated claims ledger aggregation + single-source High/Critical second-auditor routing
  const claimLedgerSummaries = [];
  const loadedClaimsPaths = new Set();
  const explicitClaimSources = [];
  if (typeof opts.claimsPath === 'string' && opts.claimsPath.trim()) {
    explicitClaimSources.push({ type: 'path', value: opts.claimsPath.trim() });
  }
  if (Array.isArray(opts.claimsPaths)) {
    for (const cp of opts.claimsPaths) {
      if (typeof cp === 'string' && cp.trim()) explicitClaimSources.push({ type: 'path', value: cp.trim() });
    }
  }
  if (typeof opts.claimsText === 'string' && opts.claimsText.trim()) {
    explicitClaimSources.push({ type: 'text', value: opts.claimsText });
  }
  for (const sibPath of discoveredSiblingClaimsPaths) {
    explicitClaimSources.push({ type: 'sibling', value: sibPath });
  }

  for (const src of explicitClaimSources) {
    if (src.type === 'text') {
      const parsedClaims = parseClaimsLedger(src.value);
      claimLedgerSummaries.push({
        path: null,
        ...summarizeParsedClaims(parsedClaims),
      });
    } else {
      const absClaims = path.isAbsolute(src.value) ? path.resolve(src.value) : path.resolve(cwd, src.value);
      if (loadedClaimsPaths.has(absClaims)) continue;
      loadedClaimsPaths.add(absClaims);
      if (src.type === 'sibling') {
        try {
          const st = assertNotSymlinkIfExists(absClaims, 'claims ledger');
          if (!st || !st.isFile()) continue;
          const summary = summarizeClaimsLedger({ filePath: absClaims, cwd: hasExplicitCwd ? cwd : undefined });
          claimLedgerSummaries.push(summary);
        } catch {
          // Ignore unreadable/invalid optional sibling claims.md during automatic discovery
        }
      } else {
        const summary = summarizeClaimsLedger({ filePath: absClaims, cwd: hasExplicitCwd ? cwd : undefined });
        claimLedgerSummaries.push(summary);
      }
    }
  }

  let claimsLedger = null;
  const unconfirmedHighCriticalSet = new Set();
  const secondAuditorRouting = [];
  if (claimLedgerSummaries.length > 0) {
    const mergedCounts = { total: 0, open: 0, confirmed: 0, disputed: 0, critical: 0, high: 0, medium: 0, low: 0 };
    const openDisputesSet = new Set();
    for (const s of claimLedgerSummaries) {
      mergedCounts.total += Number(s.counts && s.counts.total) || 0;
      mergedCounts.open += Number(s.counts && s.counts.open) || 0;
      mergedCounts.confirmed += Number(s.counts && s.counts.confirmed) || 0;
      mergedCounts.disputed += Number(s.counts && s.counts.disputed) || 0;
      mergedCounts.critical += Number(s.counts && s.counts.critical) || 0;
      mergedCounts.high += Number(s.counts && s.counts.high) || 0;
      mergedCounts.medium += Number(s.counts && s.counts.medium) || 0;
      mergedCounts.low += Number(s.counts && s.counts.low) || 0;
      for (const id of s.unconfirmedHighCritical || []) unconfirmedHighCriticalSet.add(id);
      for (const id of s.openDisputes || []) openDisputesSet.add(id);
      for (const route of s.secondAuditorRouting || []) {
        secondAuditorRouting.push({ source: 'claims_ledger', ...route });
      }
    }
    claimsLedger = {
      ledgerCount: claimLedgerSummaries.length,
      counts: mergedCounts,
      unconfirmedHighCritical: [...unconfirmedHighCriticalSet].sort(lexCompare),
      openDisputes: [...openDisputesSet].sort(lexCompare),
      secondAuditorRouting: [...secondAuditorRouting],
    };
  } else {
    for (const f of findings) {
      if (!f.corroborated && (f.severity === 'high' || f.severity === 'critical')) {
        const primaryAuthor =
          Array.isArray(f.sourceHandles) && f.sourceHandles.length > 0
            ? String(f.sourceHandles[0]).trim().toLowerCase()
            : 'unknown';
        unconfirmedHighCriticalSet.add(f.id);
        secondAuditorRouting.push({
          source: 'board_finding',
          id: f.id,
          severity: f.severity,
          author: primaryAuthor,
          excludeAuthor: primaryAuthor,
          location: f.location,
          title: f.title,
        });
      }
    }
  }
  const unconfirmedHighCritical = [...unconfirmedHighCriticalSet].sort(lexCompare);

  const executionAccounting = computeExecutionAccounting({
    plan: opts.plan || null,
    boards: rawParsedBoardsForAccounting,
    executionRecords: Array.isArray(opts.executionRecords) ? opts.executionRecords : [],
    boardAudits: Array.isArray(opts.boardAudits) ? opts.boardAudits : [],
    checkpoint: opts.checkpoint || null,
    telemetrySummary: opts.telemetrySummary || null,
    requireVerificationEvidence: Boolean(opts.requireVerificationEvidence),
  });
  const inventoryReconciliation =
    opts.route || opts.plan
      ? reconcileAuditInventories({
          route: opts.route || null,
          plan: opts.plan || null,
          report: { coverage },
        })
      : null;
  const completeAuditGate = evaluateCompleteAuditGate({
    plan: opts.plan || null,
    coverage,
    executionAccounting,
    boardAudits: Array.isArray(opts.boardAudits) ? opts.boardAudits : [],
    inventoryReconciliation,
  });

  const coverageBlocksHeadlineScore = Boolean(
    coverage &&
      coverage.available === true &&
      coverage.totalFiles > 0 &&
      (coverage.isProvisional === true ||
        (executionAccounting.hasExplicitExecutionContext && completeAuditGate.completeAuditBlocked === true))
  );
  const combinedSuppressionReasons = [...(executionAccounting.scoreSuppressionReasons || [])];
  if (coverageBlocksHeadlineScore) {
    const covReasons =
      coverage.isProvisional && Array.isArray(coverage.provisionalReasons) && coverage.provisionalReasons.length > 0
        ? coverage.provisionalReasons
        : (completeAuditGate.blockers || []).map((b) => b && b.message).filter(Boolean);
    for (const reason of covReasons) {
      if (reason && !combinedSuppressionReasons.includes(reason)) {
        combinedSuppressionReasons.push(reason);
      }
    }
  }

  const headlineScoreSuppressed =
    Boolean(executionAccounting.headlineScoreSuppressed) || coverageBlocksHeadlineScore;
  const effectiveReadinessScore = headlineScoreSuppressed ? null : readinessScore;
  const effectiveRiskGrade = headlineScoreSuppressed ? 'UNSCORED' : riskGrade;
  const effectiveBasePosture = headlineScoreSuppressed ? 'UNSCORED' : basePosture;
  const effectiveOverallPosture = headlineScoreSuppressed
    ? coverage && coverage.isProvisional
      ? `UNSCORED — INCOMPLETE EXECUTION / COVERAGE — ${PROVISIONAL_POSTURE_TAG}`
      : 'UNSCORED — INCOMPLETE EXECUTION / VERIFICATION EVIDENCE'
    : overallPosture;
  const effectiveBuckets = headlineScoreSuppressed
    ? (buckets || []).map((b) => ({
        ...b,
        rawCalculatedReadinessScore: b.readinessScore,
        rawCalculatedPosture: b.posture,
        readinessScore: null,
        posture: 'UNSCORED',
      }))
    : buckets;
  const effectiveOrgRisks = headlineScoreSuppressed
    ? (orgRisks || []).map((r) => ({
        ...r,
        rawCalculatedPosture: r.posture,
        posture: 'UNSCORED',
      }))
    : orgRisks;
  const effectiveRiskSurface =
    headlineScoreSuppressed && riskSurface && riskSurface.remediationRoi
      ? {
          ...riskSurface,
          remediationRoi: {
            ...riskSurface.remediationRoi,
            projectedReadinessScore: null,
            projectedRiskGrade: 'UNSCORED',
            projectedPosture: 'UNSCORED',
          },
        }
      : riskSurface;

  const report = {
    schemaVersion: SCHEMA_VERSION,
    scoringModel,
    title,
    target,
    generatedAtUtc,
    boards: parsedBoards,
    applicationProfile,
    gradeCeiling,
    gradeCeilingReason,
    totalPenalty,
    rawPenalty,
    readinessScore: effectiveReadinessScore,
    ...(headlineScoreSuppressed
      ? {
          rawCalculatedReadinessScore: readinessScore,
          headlineScoreSuppressed: true,
          scoreSuppressionReasons: combinedSuppressionReasons,
        }
      : { headlineScoreSuppressed: false }),
    riskGrade: effectiveRiskGrade,
    basePosture: effectiveBasePosture,
    overallPosture: effectiveOverallPosture,
    coverage,
    executionAccounting,
    completeAuditGate,
    ...(inventoryReconciliation ? { inventoryReconciliation } : {}),
    ...(allTurnCapAlerts.length > 0 ? { turnCapAlerts: allTurnCapAlerts } : {}),
    ...(baselineDelta ? { baselineDelta } : {}),
    ...(claimsLedger ? { claimsLedger } : {}),
    unconfirmedHighCritical,
    ...(secondAuditorRouting.length > 0 ? { secondAuditorRouting } : {}),
    severityCounts,
    rawFindingCount: allRawFindings.length,
    deduplicatedCount: Math.max(0, allRawFindings.length - findings.length),
    agentCount: agentAttribution.length,
    buckets: effectiveBuckets,
    orgRisks: effectiveOrgRisks,
    agentAttribution,
    corroboration,
    riskSurface: effectiveRiskSurface,
    waveSummary,
    findings,
    provenanceBadge: BUILT_WITH_CREW_BADGE_MD,
  };
  report.executiveSummary = buildExecutiveSummary(report, opts.executiveSummary || null);
  report.verifiableWins = extractVerifiableAgentWins(report, { cwd, project: opts.target });
  return report;
}

function collectStage0BackedFiles(stage0) {
  const out = new Set();
  const bypass =
    stage0 && stage0.directBypassSignals && typeof stage0.directBypassSignals === 'object'
      ? stage0.directBypassSignals
      : null;
  if (!bypass) return out;

  const addPath = (p) => {
    if (typeof p !== 'string' || !p.trim()) return;
    const norm = p.trim().split('\\').join('/');
    out.add(norm);
  };

  for (const chain of bypass.sourceToSinkChains || []) {
    if (!chain || typeof chain !== 'object') continue;
    for (const p of chain.path || []) addPath(p);
    if (chain.source && chain.source.file) addPath(chain.source.file);
    if (chain.sink && chain.sink.file) addPath(chain.sink.file);
  }
  for (const sink of bypass.criticalSinks || []) {
    if (sink && sink.file) addPath(sink.file);
  }
  for (const sig of bypass.cryptoSignals || []) {
    if (sig && sig.file) addPath(sig.file);
  }
  return out;
}

function isFindingBackedByStage0Set(finding, stage0Files) {
  if (finding && finding.stage0Backed === true) return true;
  if (!stage0Files || stage0Files.size === 0) return false;
  const parsed = parseFindingLocationLinear((finding && finding.location) || '', null);
  const rel = parsed.relPath;
  if (!rel) return false;
  if (stage0Files.has(rel)) return true;
  const suffix = `/${rel}`;
  for (const entry of stage0Files) {
    if (entry.endsWith(suffix)) return true;
  }
  return false;
}

function stripTrailingLocationClauseFromTitle(rawTitle) {
  if (typeof rawTitle !== 'string' || !rawTitle) return '';
  let s = rawTitle.trim();
  // Strip trailing ` (<path>)` when parenthetical looks like a file path
  if (s.endsWith(')')) {
    const openIdx = s.lastIndexOf(' (');
    if (openIdx > 4) {
      const inner = s.slice(openIdx + 2, -1);
      if (inner.includes('/') || inner.includes('.') || inner.includes(':')) {
        s = s.slice(0, openIdx).trim();
      }
    }
  }
  const lower = s.toLowerCase();
  for (const marker of [' in ', ' at ', ' on ']) {
    const idx = lower.lastIndexOf(marker);
    if (idx > 6) {
      const tail = s.slice(idx + marker.length).trim();
      if (!tail.includes(' ') && (tail.includes('/') || tail.includes('.') || tail.includes(':'))) {
        s = s.slice(0, idx).trim();
        break;
      }
    }
  }
  return s;
}

function buildFindingPatternClusterKey(bucketId, finding) {
  const explicitRule =
    (finding && typeof finding.ruleId === 'string' && finding.ruleId.trim()) ||
    (finding && typeof finding.patternId === 'string' && finding.patternId.trim()) ||
    null;
  if (explicitRule) {
    return `${bucketId}|rule:${explicitRule.toLowerCase()}`;
  }
  const strippedTitle = stripTrailingLocationClauseFromTitle((finding && finding.title) || '');
  const normStem = normalizeExactTitle(strippedTitle);
  return `${bucketId}|${normStem || 'finding'}`;
}

function evaluateRationalReadinessScore(penalty, decayBase, scaleFactor) {
  if (!(penalty > 0)) return 100;
  const kScale = Number.isFinite(Number(scaleFactor)) && Number(scaleFactor) > 0 ? Number(scaleFactor) : 1.0;
  const denom = Math.max(1, decayBase * kScale);
  return Math.max(0, Math.min(100, Math.round(100 / (1 + Math.pow(penalty / denom, CONTEXTUAL_HILL_EXPONENT)))));
}

function buildConsequentialCounts(entries) {
  const counts = {
    consequentialCriticals: 0,
    consequentialHighs: 0,
    consequentialSensitiveCriticals: 0,
    consequentialSensitiveHighs: 0,
    criticalIds: [],
    highIds: [],
  };
  for (const item of entries) {
    if (!item.isConsequentialDefaultActive) continue;
    if (item.sev === 'critical') {
      counts.consequentialCriticals += 1;
      if (item.isConsequentialSensitiveCritical) {
        counts.consequentialSensitiveCriticals += 1;
        if (item.id && counts.criticalIds.length < 12) counts.criticalIds.push(item.id);
      }
    } else if (item.sev === 'high') {
      counts.consequentialHighs += 1;
      if (item.isConsequentialSensitiveHigh) {
        counts.consequentialSensitiveHighs += 1;
        if (item.id && counts.highIds.length < 12) counts.highIds.push(item.id);
      }
    }
  }
  return counts;
}

function evaluateRealRiskCeiling(rawScore, consequentialCounts, scopeLabel = 'overall') {
  const critCount = Number(consequentialCounts.consequentialSensitiveCriticals) || 0;
  const highCount = Number(consequentialCounts.consequentialSensitiveHighs) || 0;
  let maxScore = null;
  let maxGrade = null;
  let triggerFindingIds = [];
  let ruleSummary = null;

  if (critCount >= 2) {
    maxScore = GRADE_CEILING_TWO_PLUS_CRITICAL;
    maxGrade = 'F';
    triggerFindingIds = [...(consequentialCounts.criticalIds || [])];
    const idSuffix = triggerFindingIds.length > 0 ? ` (${triggerFindingIds.slice(0, 5).join(', ')})` : '';
    ruleSummary = `${critCount} default-active Critical findings touch regulated/sensitive assets or core availability${idSuffix}`;
  } else if (critCount === 1) {
    maxScore = GRADE_CEILING_ONE_CRITICAL;
    maxGrade = 'D';
    triggerFindingIds = [...(consequentialCounts.criticalIds || [])];
    const idSuffix = triggerFindingIds.length > 0 ? ` (${triggerFindingIds[0]})` : '';
    ruleSummary = `1 default-active Critical finding touches regulated/sensitive assets or core availability${idSuffix}`;
  } else if (highCount >= 1) {
    maxScore = GRADE_CEILING_ONE_PLUS_HIGH;
    maxGrade = 'C';
    triggerFindingIds = [...(consequentialCounts.highIds || [])];
    const idSuffix = triggerFindingIds.length > 0 ? ` (${triggerFindingIds.slice(0, 5).join(', ')})` : '';
    ruleSummary = `${highCount} default-active High finding${highCount === 1 ? '' : 's'} touch${highCount === 1 ? 'es' : ''} regulated/sensitive assets${idSuffix}`;
  }

  const cappedScore = maxScore !== null ? Math.min(rawScore, maxScore) : rawScore;
  const applied = maxScore !== null && rawScore > maxScore;
  let reason = null;
  if (maxScore !== null) {
    const scopePrefix = scopeLabel === 'overall' ? 'Capped' : `${scopeLabel} capped`;
    reason = applied
      ? `${scopePrefix} at ${maxScore}/100 (Grade ${maxGrade}): ${ruleSummary}`
      : `Real-risk ceiling ${maxScore}/100 (Grade ${maxGrade}) active (${ruleSummary}; raw score ${rawScore}/100 already <= ${maxScore})`;
  }

  return {
    applied,
    triggered: maxScore !== null,
    maxScore,
    maxGrade,
    rawScore,
    cappedScore,
    reason,
    consequentialSensitiveCriticals: critCount,
    consequentialSensitiveHighs: highCount,
    triggerFindingIds,
  };
}

/**
 * Pure, deterministic Contextual Readiness Index (`contextual-risk-v2`),
 * severity count, 4-bucket area score, real-risk grade ceiling, and 5-org-risk
 * computation strictly derived from final deduplicated/verified findings.
 */
function computeReadinessMetrics(findingsInput = [], coverage = null, context = {}) {
  const allInput = Array.isArray(findingsInput) ? findingsInput : [];
  const ctx = context && typeof context === 'object' ? context : {};
  const graphIndex = ctx.graphIndex || null;
  const stage0 = ctx.stage0 || null;
  const resolvedCwd =
    typeof ctx.cwd === 'string' && ctx.cwd.trim() ? path.resolve(ctx.cwd) : null;

  const applicationProfile =
    (ctx.applicationProfile && typeof ctx.applicationProfile === 'object' ? ctx.applicationProfile : null) ||
    (ctx.appProfile && typeof ctx.appProfile === 'object' ? ctx.appProfile : null) ||
    analyzeApplicationProfile({
      cwd: resolvedCwd,
      coverage,
      graphIndex,
      stage0,
    });

  const scaleFactor =
    applicationProfile &&
    Number.isFinite(Number(applicationProfile.scaleFactor)) &&
    Number(applicationProfile.scaleFactor) > 0
      ? Number(applicationProfile.scaleFactor)
      : 1.0;

  const hasRichActivationCtx = Boolean(resolvedCwd || graphIndex || stage0);
  const hasRichSensitivityCtx = Boolean(
    (coverage && coverage.available === true) ||
      stage0 ||
      (applicationProfile && applicationProfile.repoContextAvailable === true)
  );
  const stage0BackedFiles = collectStage0BackedFiles(stage0);

  const activeRecords = [];
  for (let i = 0; i < allInput.length; i += 1) {
    const f = allInput[i];
    if (!f || typeof f !== 'object') continue;

    const sev = normalizeSeverity(f.severity, 'medium');
    const primaryPersona =
      f.sourcePersonaId ||
      (Array.isArray(f.sources) && f.sources[0] && typeof f.sources[0] === 'object' && f.sources[0].personaId) ||
      null;
    const bucket = normalizeBucket(f.bucket, primaryPersona);
    const impact = normalizeImpact(f.impact, sev);
    const likelihood = normalizeLikelihood(f.likelihood, sev);
    const orgRisk = normalizeOrgRisk(f.orgRisk || f.risk, bucket, primaryPersona);

    const baseWeight = CONTEXTUAL_SEVERITY_WEIGHT[sev] ?? 5;
    const legacyWeight = SEVERITY_WEIGHT[sev] || 2;
    const impactMult = CONTEXTUAL_IMPACT_MULTIPLIER[impact] ?? 0.75;
    const likelihoodMult = CONTEXTUAL_LIKELIHOOD_MULTIPLIER[likelihood] ?? 0.85;
    const impactLikelihoodMultiplier = round3(Math.max(0.25, Math.min(1.45, impactMult * likelihoodMult)));

    // Resolve activation with deterministic sanity clamping & context preservation
    const hadExplicitAct = Boolean(normalizeActivationState(f.activation) && f.activationSource !== 'inferred');
    let actInputFinding = f;
    if (!hadExplicitAct) {
      if (!hasRichActivationCtx && f.scoringContext && normalizeActivationState(f.scoringContext.activation)) {
        actInputFinding = { ...f, activation: f.scoringContext.activation };
      } else {
        actInputFinding = { ...f, activation: undefined };
      }
    }
    const actInfo = classifyFindingActivation(actInputFinding, {
      cwd: resolvedCwd,
      graphIndex,
      appProfile: applicationProfile,
      stage0,
    });
    const activation = actInfo.activation;
    const activationMultiplier = actInfo.activationMultiplier;

    // Resolve sensitivity with deterministic clamping & context preservation
    const hadExplicitSens = Boolean(normalizeSensitivityLevel(f.sensitivity) && f.sensitivitySource !== 'inferred');
    let sensInputFinding = f;
    if (!hadExplicitSens) {
      if (!hasRichSensitivityCtx && f.scoringContext && normalizeSensitivityLevel(f.scoringContext.sensitivity)) {
        sensInputFinding = { ...f, sensitivity: f.scoringContext.sensitivity };
      } else {
        sensInputFinding = { ...f, sensitivity: undefined };
      }
    }
    const sensInfo = classifyFindingSensitivity(
      { ...sensInputFinding, severity: sev, impact, orgRisk },
      {
        appProfile: applicationProfile,
        coverage,
        stage0,
      }
    );
    const sensitivity = sensInfo.sensitivity;
    const sensitivityMultiplier = sensInfo.sensitivityMultiplier;

    // Resolve Verification / Evidence confidence multiplier
    const rawVerdict =
      (f.adversarialVerification && f.adversarialVerification.verdict) ||
      f.verificationVerdict ||
      null;
    const normVerdict = typeof rawVerdict === 'string' ? rawVerdict.trim().toLowerCase() : null;
    const isCorroborated =
      Boolean(f.corroborated) || (Array.isArray(f.sources) && f.sources.length >= 2);
    let evidenceTier;
    if (normVerdict === 'false_positive') {
      evidenceTier = 'false_positive';
    } else if (normVerdict === 'disputed') {
      evidenceTier = 'disputed';
    } else if (normVerdict === 'confirmed') {
      evidenceTier = 'confirmed';
    } else if (isCorroborated) {
      evidenceTier = 'corroborated';
    } else if (isFindingBackedByStage0Set(f, stage0BackedFiles)) {
      evidenceTier = 'stage0_backed';
    } else {
      evidenceTier = 'single_unverified';
    }
    const evidenceMultiplier = CONTEXTUAL_EVIDENCE_MULTIPLIER[evidenceTier];

    // Resolve code-graph blast radius multiplier: min(1.45, 1 + 0.12 * ln(1 + max(0, fanIn)))
    const graphBlast =
      graphIndex && graphIndex.source !== 'none'
        ? lookupFindingBlastRadius(f.location, graphIndex, resolvedCwd || process.cwd())
        : null;
    const fanIn = Math.max(
      0,
      Number(f.fanIn) || 0,
      (graphBlast && Number(graphBlast.fanIn)) || 0,
      Number(actInfo.fanIn) || 0,
      (!hasRichActivationCtx && f.scoringContext && Number(f.scoringContext.fanIn)) || 0
    );
    const blastMultiplier = round3(Math.min(1.45, 1 + 0.12 * Math.log(1 + fanIn)));

    f.activation = activation;
    f.activationSource = hadExplicitAct ? 'explicit' : 'inferred';
    f.sensitivity = sensitivity;
    f.sensitivitySource = hadExplicitSens ? 'explicit' : 'inferred';

    if (evidenceTier === 'false_positive') {
      f.contextualPenalty = 0;
      f.scoringContext = {
        baseWeight,
        activation,
        activationMultiplier,
        sensitivity,
        sensitivityMultiplier,
        impactLikelihoodMultiplier,
        evidenceTier,
        evidenceMultiplier: 0,
        fanIn,
        blastMultiplier,
        patternKey: null,
        patternMultiplier: 0,
        rankMultiplier: 0,
        effectivePenalty: 0,
      };
      continue;
    }

    const baseContextualPenalty =
      baseWeight *
      impactLikelihoodMultiplier *
      activationMultiplier *
      sensitivityMultiplier *
      evidenceMultiplier *
      blastMultiplier;

    const patternKey = buildFindingPatternClusterKey(bucket, f);
    const isConsequentialDefaultActive =
      activation === 'default' &&
      evidenceTier !== 'disputed' &&
      evidenceTier !== 'false_positive' &&
      impact !== 'low';
    const isConsequentialSensitiveCritical =
      isConsequentialDefaultActive &&
      sev === 'critical' &&
      (sensitivity === 'regulated' ||
        sensitivity === 'sensitive' ||
        (orgRisk === 'outage' && impact === 'critical'));
    const isConsequentialSensitiveHigh =
      isConsequentialDefaultActive &&
      sev === 'high' &&
      (sensitivity === 'regulated' || sensitivity === 'sensitive');

    activeRecords.push({
      finding: f,
      id: f.id || null,
      idx: i,
      sev,
      bucket,
      impact,
      likelihood,
      orgRisk,
      isCorroborated,
      baseWeight,
      legacyWeight,
      activation,
      activationMultiplier,
      sensitivity,
      sensitivityMultiplier,
      impactLikelihoodMultiplier,
      evidenceTier,
      evidenceMultiplier,
      fanIn,
      blastMultiplier,
      baseContextualPenalty,
      patternKey,
      patternMultiplier: 1.0,
      rankMultiplier: 1.0,
      effectivePenalty: 0,
      isConsequentialDefaultActive,
      isConsequentialSensitiveCritical,
      isConsequentialSensitiveHigh,
    });
  }

  // Systemic Pattern Clustering within each bucket (`1.0x` strongest + `0.25x` repeated non-critical instances)
  const byPattern = new Map();
  for (const rec of activeRecords) {
    if (!byPattern.has(rec.patternKey)) byPattern.set(rec.patternKey, []);
    byPattern.get(rec.patternKey).push(rec);
  }
  for (const group of byPattern.values()) {
    group.sort((a, b) => {
      if (b.baseContextualPenalty !== a.baseContextualPenalty) {
        return b.baseContextualPenalty - a.baseContextualPenalty;
      }
      const sevDiff = (SEVERITY_RANK[a.sev] ?? 9) - (SEVERITY_RANK[b.sev] ?? 9);
      if (sevDiff !== 0) return sevDiff;
      return a.idx - b.idx;
    });
    for (let k = 0; k < group.length; k += 1) {
      const rec = group[k];
      if (k === 0) {
        rec.patternMultiplier = 1.0;
      } else if (rec.sev === 'critical' && rec.activation === 'default' && rec.evidenceTier !== 'disputed') {
        rec.patternMultiplier = 1.0;
      } else {
        rec.patternMultiplier = CONTEXTUAL_PATTERN_REPEAT_MULTIPLIER;
      }
    }
  }

  // Per-bucket diminishing Medium/Low tail attenuation + per-finding effectivePenalty materialization
  const recordsByBucket = new Map(EXECUTIVE_BUCKETS.map((b) => [b.id, []]));
  for (const rec of activeRecords) {
    const list = recordsByBucket.get(rec.bucket);
    if (list) list.push(rec);
  }

  for (const b of EXECUTIVE_BUCKETS) {
    const bRecords = recordsByBucket.get(b.id) || [];
    bRecords.sort((a, bRec) => {
      const ca = a.baseContextualPenalty * a.patternMultiplier;
      const cb = bRec.baseContextualPenalty * bRec.patternMultiplier;
      if (cb !== ca) return cb - ca;
      const sevDiff = (SEVERITY_RANK[a.sev] ?? 9) - (SEVERITY_RANK[bRec.sev] ?? 9);
      if (sevDiff !== 0) return sevDiff;
      return a.idx - bRec.idx;
    });

    for (let rankIdx = 0; rankIdx < bRecords.length; rankIdx += 1) {
      const rec = bRecords[rankIdx];
      const isDefaultActiveCritOrHigh =
        (rec.sev === 'critical' || rec.sev === 'high') && rec.activation === 'default';
      if (isDefaultActiveCritOrHigh) {
        rec.rankMultiplier = 1.0;
      } else {
        const tailRank = Math.max(0, rankIdx - (CONTEXTUAL_LEAD_FINDING_SLOTS - 1));
        rec.rankMultiplier = round3(1 / (1 + CONTEXTUAL_TAIL_RANK_DECAY * tailRank));
      }
      rec.effectivePenalty = round3(
        rec.baseContextualPenalty * rec.patternMultiplier * rec.rankMultiplier
      );
      rec.finding.contextualPenalty = rec.effectivePenalty;
      rec.finding.scoringContext = {
        baseWeight: rec.baseWeight,
        activation: rec.activation,
        activationMultiplier: rec.activationMultiplier,
        sensitivity: rec.sensitivity,
        sensitivityMultiplier: rec.sensitivityMultiplier,
        impactLikelihoodMultiplier: rec.impactLikelihoodMultiplier,
        evidenceTier: rec.evidenceTier,
        evidenceMultiplier: rec.evidenceMultiplier,
        fanIn: rec.fanIn,
        blastMultiplier: rec.blastMultiplier,
        patternKey: rec.patternKey,
        patternMultiplier: rec.patternMultiplier,
        rankMultiplier: rec.rankMultiplier,
        effectivePenalty: rec.effectivePenalty,
      };
    }
  }

  const severityCounts = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    total: activeRecords.length,
    corroborated: 0,
  };
  let globalPenaltySum = 0;
  let rawPenalty = 0;
  for (const rec of activeRecords) {
    severityCounts[rec.sev] += 1;
    if (rec.isCorroborated) severityCounts.corroborated += 1;
    globalPenaltySum += rec.effectivePenalty;
    rawPenalty += rec.legacyWeight;
  }
  const totalPenalty = round2(globalPenaltySum);
  const rawGlobalScore = evaluateRationalReadinessScore(
    totalPenalty,
    CONTEXTUAL_GLOBAL_DECAY_BASE,
    scaleFactor
  );

  const globalConsequential = buildConsequentialCounts(activeRecords);
  const gradeCeiling = evaluateRealRiskCeiling(rawGlobalScore, globalConsequential, 'overall');
  const readinessScore = gradeCeiling.cappedScore;
  const gradeCeilingReason = gradeCeiling.applied ? gradeCeiling.reason : null;

  const { grade: riskGrade, posture: basePosture } = gradeFromScore(readinessScore);
  const overallPosture =
    coverage && coverage.available === true && coverage.isProvisional
      ? `${basePosture} — ${PROVISIONAL_POSTURE_TAG}`
      : basePosture;

  // Per-bucket summaries (always all 4 executive buckets in canonical order)
  const buckets = EXECUTIVE_BUCKETS.map((b) => {
    const bRecords = recordsByBucket.get(b.id) || [];
    const counts = { critical: 0, high: 0, medium: 0, low: 0, total: bRecords.length };
    const agentSet = new Set();
    let areaPenaltySum = 0;
    let areaRawPenalty = 0;
    for (const rec of bRecords) {
      counts[rec.sev] += 1;
      areaPenaltySum += rec.effectivePenalty;
      areaRawPenalty += rec.legacyWeight;
      for (const s of Array.isArray(rec.finding.sources) ? rec.finding.sources : []) {
        agentSet.add(typeof s === 'string' ? s : s.displayName || s.handle);
      }
    }
    const areaPenalty = round2(areaPenaltySum);
    const rawAreaScore = evaluateRationalReadinessScore(
      areaPenalty,
      CONTEXTUAL_AREA_DECAY_BASE,
      scaleFactor
    );
    const bConsequential = buildConsequentialCounts(bRecords);
    const areaCeiling = evaluateRealRiskCeiling(rawAreaScore, bConsequential, b.shortLabel);
    const bucketReadiness = areaCeiling.cappedScore;
    return {
      id: b.id,
      label: b.label,
      shortLabel: b.shortLabel,
      description: b.description,
      counts,
      totalPenalty: areaPenalty,
      rawPenalty: areaRawPenalty,
      rawReadinessScore: rawAreaScore,
      readinessScore: bucketReadiness,
      gradeCeiling: areaCeiling,
      consequentialCounts: {
        consequentialCriticals: bConsequential.consequentialCriticals,
        consequentialHighs: bConsequential.consequentialHighs,
        consequentialSensitiveCriticals: bConsequential.consequentialSensitiveCriticals,
        consequentialSensitiveHighs: bConsequential.consequentialSensitiveHighs,
      },
      posture: postureForBucket(bucketReadiness, counts, bConsequential),
      sources: [...agentSet].filter(Boolean).sort(lexCompare),
      topFindingIds: bRecords.slice(0, 3).map((r) => r.finding.id).filter(Boolean),
    };
  });

  // Organizational risk exposure mapping (5 business risk categories)
  const orgRisks = ORG_RISK_CATEGORIES.map((r) => {
    const rRecords = activeRecords.filter((rec) => rec.orgRisk === r.id);
    const counts = { critical: 0, high: 0, medium: 0, low: 0, total: rRecords.length };
    const byBucket = { security: 0, scalability: 0, usability: 0, product: 0 };
    let exposureWeight = 0;
    let contextualExposure = 0;
    for (const rec of rRecords) {
      counts[rec.sev] += 1;
      if (Object.prototype.hasOwnProperty.call(byBucket, rec.bucket)) {
        byBucket[rec.bucket] += 1;
      }
      exposureWeight += Number(rec.finding.riskScore) || 0;
      contextualExposure += rec.effectivePenalty;
    }
    const rConsequential = buildConsequentialCounts(rRecords);
    const rPseudoScore = evaluateRationalReadinessScore(
      contextualExposure,
      CONTEXTUAL_AREA_DECAY_BASE,
      scaleFactor
    );
    const rCeiling = evaluateRealRiskCeiling(rPseudoScore, rConsequential, r.shortLabel);
    return {
      id: r.id,
      label: r.label,
      shortLabel: r.shortLabel,
      businessImpact: r.businessImpact,
      counts,
      exposureWeight,
      contextualPenalty: round2(contextualExposure),
      posture: postureForBucket(rCeiling.cappedScore, counts, rConsequential),
      byBucket,
      findingIds: rRecords.map((rec) => rec.finding.id).filter(Boolean),
    };
  });

  return {
    scoringModel: READINESS_SCORING_MODEL,
    applicationProfile,
    gradeCeiling,
    gradeCeilingReason,
    severityCounts,
    totalPenalty,
    rawPenalty,
    rawReadinessScore: rawGlobalScore,
    readinessScore,
    riskGrade,
    basePosture,
    overallPosture,
    buckets,
    orgRisks,
  };
}

function buildAgentAttribution(findings = [], participants = []) {
  const agentMap = new Map();
  for (const p of Array.isArray(participants) ? participants : []) {
    if (!p) continue;
    const key = p.displayName || p.handle;
    if (!key || agentMap.has(key)) continue;
    agentMap.set(key, {
      displayName: p.displayName || p.handle,
      personaId: p.personaId || null,
      handle: p.handle || key,
      primaryBucket: p.defaultBucket || p.primaryBucket || p.bucket || 'scalability',
      counts: { critical: 0, high: 0, medium: 0, low: 0, total: 0 },
      corroboratedCount: 0,
      bucketsCovered: new Set(),
      findingIds: [],
    });
  }
  for (const f of Array.isArray(findings) ? findings : []) {
    const sev = normalizeSeverity(f && f.severity, 'medium');
    for (const s of Array.isArray(f.sources) ? f.sources : []) {
      const displayName = typeof s === 'string' ? s : s.displayName || s.handle;
      if (!displayName) continue;
      if (!agentMap.has(displayName)) {
        agentMap.set(displayName, {
          displayName,
          personaId: typeof s === 'object' ? (s.personaId || null) : null,
          handle: typeof s === 'object' ? (s.handle || displayName) : displayName,
          primaryBucket: f.bucket || 'scalability',
          counts: { critical: 0, high: 0, medium: 0, low: 0, total: 0 },
          corroboratedCount: 0,
          bucketsCovered: new Set(),
          findingIds: [],
        });
      }
      const entry = agentMap.get(displayName);
      entry.counts[sev] += 1;
      entry.counts.total += 1;
      if (f.corroborated) entry.corroboratedCount += 1;
      if (f.bucket) entry.bucketsCovered.add(f.bucket);
      if (f.id) entry.findingIds.push(f.id);
    }
  }
  return [...agentMap.values()]
    .map((a) => ({
      ...a,
      bucketsCovered: [...a.bucketsCovered].sort(lexCompare),
    }))
    .sort((a, b) => {
      if (b.counts.total !== a.counts.total) return b.counts.total - a.counts.total;
      if (b.counts.critical !== a.counts.critical) return b.counts.critical - a.counts.critical;
      if (b.counts.high !== a.counts.high) return b.counts.high - a.counts.high;
      return lexCompare(a.displayName, b.displayName);
    });
}

function isSyntheticCacheBoard(board) {
  if (!board || typeof board !== 'object') return false;
  const slug = String(board.flashmob || '').toLowerCase();
  if (!slug.endsWith('-cached-cov')) return false;
  const parts = Array.isArray(board.participants) ? board.participants : [];
  return parts.length === 0 || parts.every((p) => String(p.handle || '').toLowerCase() === 'dossier-cache');
}

function inferWaveStageLabel(flashmobSlug, explicitStage) {
  if (typeof explicitStage === 'string' && explicitStage.trim()) return explicitStage.trim();
  const slug = String(flashmobSlug || '').toLowerCase();
  if (/-s1-w\d+$/.test(slug) || slug.includes('stage1')) return 'Stage 1 (Subsystems)';
  if (/-s2-w\d+$/.test(slug) || slug.includes('stage2')) return 'Stage 2 (Specialists)';
  if (/-s3-w\d+$/.test(slug) || slug.includes('stage3')) return 'Stage 3 (Adversarial Verifier)';
  return 'Audit Wave';
}

/**
 * Build a concise executive overview of how many agents ran, what types of
 * agents participated (grouped by the 4 dashboard vectors), and how many
 * findings each executed wave surfaced.
 */
function buildWaveExecutionSummary(boards = [], findings = [], agentAttribution = []) {
  const realBoards = (Array.isArray(boards) ? boards : []).filter((b) => b && !isSyntheticCacheBoard(b));
  const findingList = Array.isArray(findings) ? findings : [];

  // Map board slug -> deduplicated/verified findings attributed to that wave
  const findingsByBoard = new Map();
  for (const b of realBoards) {
    findingsByBoard.set(b.flashmob, []);
  }
  for (const f of findingList) {
    const boardSlugs = new Set();
    for (const s of Array.isArray(f.sources) ? f.sources : []) {
      if (s && typeof s === 'object' && s.board && findingsByBoard.has(s.board)) {
        boardSlugs.add(s.board);
      }
    }
    if (boardSlugs.size === 0 && realBoards.length === 1) {
      boardSlugs.add(realBoards[0].flashmob);
    }
    for (const slug of boardSlugs) {
      findingsByBoard.get(slug).push(f);
    }
  }

  const waves = realBoards.map((b, idx) => {
    const wFindings = findingsByBoard.get(b.flashmob) || [];
    const sev = { critical: 0, high: 0, medium: 0, low: 0, total: wFindings.length };
    for (const f of wFindings) {
      const k = Object.prototype.hasOwnProperty.call(SEVERITY_WEIGHT, f.severity) ? f.severity : 'medium';
      sev[k] += 1;
    }
    const rawParts = Array.isArray(b.participants) ? b.participants : [];
    const agentSeen = new Map();
    for (const p of rawParts) {
      if (!p || String(p.handle || '').toLowerCase() === 'dossier-cache') continue;
      const name = p.displayName || p.handle;
      if (!agentSeen.has(name)) {
        const bId = p.bucket || PERSONA_TO_BUCKET[p.personaId] || 'scalability';
        const bMeta = BUCKET_BY_ID[bId];
        agentSeen.set(name, {
          displayName: name,
          personaId: p.personaId || null,
          handle: p.handle || name,
          bucket: bId,
          bucketLabel: bMeta ? bMeta.shortLabel : bId,
        });
      }
    }
    // Also include any finding sources attributed to this board if participants list was absent
    for (const f of wFindings) {
      for (const s of Array.isArray(f.sources) ? f.sources : []) {
        if (!s || typeof s !== 'object') continue;
        if (s.board && s.board !== b.flashmob) continue;
        const name = s.displayName || s.handle;
        if (name && !agentSeen.has(name)) {
          const bId = PERSONA_TO_BUCKET[s.personaId] || f.bucket || 'scalability';
          const bMeta = BUCKET_BY_ID[bId];
          agentSeen.set(name, {
            displayName: name,
            personaId: s.personaId || null,
            handle: s.handle || name,
            bucket: bId,
            bucketLabel: bMeta ? bMeta.shortLabel : bId,
          });
        }
      }
    }
    const agents = [...agentSeen.values()].sort((a, bAgent) => lexCompare(a.displayName, bAgent.displayName));
    return {
      waveIndex: idx + 1,
      flashmob: b.flashmob || `wave-${idx + 1}`,
      stage: inferWaveStageLabel(b.flashmob, b.stage),
      path: b.path || null,
      postCount: Number(b.postCount || 0),
      agentCount: agents.length,
      agents,
      rawFindingCount: Number(b.findingCount || 0),
      findingCount: wFindings.length,
      severityCounts: sev,
    };
  });

  // Concise agent-type breakdown by the 4 dashboard vectors
  const realAgents = (Array.isArray(agentAttribution) ? agentAttribution : []).filter(
    (a) => a && String(a.handle || '').toLowerCase() !== 'dossier-cache'
  );
  const agentsByVector = EXECUTIVE_BUCKETS.map((b) => {
    const members = realAgents
      .filter((a) => (a.primaryBucket || PERSONA_TO_BUCKET[a.personaId] || 'scalability') === b.id)
      .map((a) => a.displayName)
      .sort(lexCompare);
    return {
      id: b.id,
      label: b.label,
      shortLabel: b.shortLabel,
      agentCount: members.length,
      agents: members,
    };
  });

  return {
    totalWaves: waves.length,
    totalAgents: realAgents.length,
    totalFindings: findingList.length,
    agentsByVector,
    waves,
  };
}

function formatSeverityBreakdownBrief(counts) {
  const parts = [];
  if (counts.critical > 0) parts.push(`${counts.critical} Critical`);
  if (counts.high > 0) parts.push(`${counts.high} High`);
  if (counts.medium > 0) parts.push(`${counts.medium} Medium`);
  if (counts.low > 0) parts.push(`${counts.low} Low`);
  return parts.join(', ');
}

/**
 * Build a concise, executive-ready 4-vector analysis ("What Was Found" &
 * "What Needs to Happen Next") couched in the 4 dashboard vectors:
 * Security & Compliance, Scalability & Architecture, Usability & Experience,
 * and Product Value & Delivery.
 *
 * Accepts optional agent-provided `customSummary` (plain string or structured
 * `{ headline, narrative, security, scalability, usability, product, nextSteps }`).
 */
function buildExecutiveSummary(report, customSummary = null) {
  const findings = Array.isArray(report && report.findings) ? report.findings : [];
  const buckets = Array.isArray(report && report.buckets) && report.buckets.length > 0
    ? report.buckets
    : computeReadinessMetrics(
        findings.map((f) => (f && typeof f === 'object' ? { ...f } : f)),
        report && report.coverage,
        {
          applicationProfile: (report && report.applicationProfile) || null,
          stage0: (report && report.funnel && report.funnel.stage0) || null,
        }
      ).buckets;
  const counts = (report && report.severityCounts) || { critical: 0, high: 0, medium: 0, low: 0, total: findings.length, corroborated: 0 };
  const score = Number.isFinite(report && report.readinessScore) ? report.readinessScore : 100;
  const grade = (report && report.riskGrade) || gradeFromScore(score).grade;
  const posture = (report && report.overallPosture) || gradeFromScore(score).posture;

  let providedByAgent = false;
  let customNarrative = '';
  let customHeadline = '';
  const customVectorOverrides = Object.create(null);
  let customNextSteps = null;

  if (typeof customSummary === 'string' && customSummary.trim()) {
    providedByAgent = true;
    customNarrative = sanitizeText(customSummary, 1600);
  } else if (customSummary && typeof customSummary === 'object' && !Array.isArray(customSummary)) {
    const rawNarrative = customSummary.narrative || customSummary.summary || customSummary.analysis || '';
    if (typeof rawNarrative === 'string' && rawNarrative.trim()) {
      providedByAgent = true;
      customNarrative = sanitizeText(rawNarrative, 1600);
    }
    if (typeof customSummary.headline === 'string' && customSummary.headline.trim()) {
      providedByAgent = true;
      customHeadline = sanitizeText(customSummary.headline, 360);
    }
    const vectorSource = customSummary.vectors && typeof customSummary.vectors === 'object' && !Array.isArray(customSummary.vectors)
      ? customSummary.vectors
      : customSummary;
    for (const b of EXECUTIVE_BUCKETS) {
      const override = vectorSource[b.id] ?? vectorSource[b.label] ?? vectorSource[b.shortLabel.toLowerCase()];
      if (typeof override === 'string' && override.trim()) {
        providedByAgent = true;
        customVectorOverrides[b.id] = { whatWasFound: sanitizeText(override, 420), whatHappensNext: '' };
      } else if (override && typeof override === 'object' && !Array.isArray(override)) {
        const found = sanitizeText(override.whatWasFound || override.found || override.summary || '', 420);
        const next = sanitizeText(override.whatHappensNext || override.next || override.action || '', 420);
        if (found || next) {
          providedByAgent = true;
          customVectorOverrides[b.id] = { whatWasFound: found, whatHappensNext: next };
        }
      }
    }
    if (Array.isArray(customSummary.nextSteps) && customSummary.nextSteps.length > 0) {
      providedByAgent = true;
      customNextSteps = customSummary.nextSteps
        .map((s) => (typeof s === 'string' ? sanitizeText(s, 260) : (s && s.action ? sanitizeText(s.action, 260) : '')))
        .filter(Boolean)
        .slice(0, 6);
    }
  }

  const vectors = EXECUTIVE_BUCKETS.map((meta) => {
    const b = buckets.find((x) => x.id === meta.id) || {
      id: meta.id,
      label: meta.label,
      counts: { critical: 0, high: 0, medium: 0, low: 0, total: 0 },
      readinessScore: 100,
      posture: 'Healthy',
    };
    const bFindings = findings.filter((f) => f && f.bucket === meta.id);
    const bc = b.counts || { critical: 0, high: 0, medium: 0, low: 0, total: bFindings.length };

    const isSuppressed = Boolean(report && (report.headlineScoreSuppressed === true || report.readinessScore === null));
    let whatWasFound;
    if (bFindings.length === 0) {
      whatWasFound = isSuppressed
        ? 'No findings recorded yet; vector remains unscored pending full coverage and independent verification.'
        : 'No active findings surfaced in this vector; current posture is healthy.';
    } else {
      const sevBrief = formatSeverityBreakdownBrief(bc);
      const topItems = bFindings
        .slice(0, 2)
        .map((f) => `${f.title}${f.location && f.location !== 'repository' ? ` (${f.location})` : ''}`)
        .join('; ');
      whatWasFound = `${bFindings.length} finding(s) (${sevBrief}), led by ${topItems}.`;
    }

    let whatHappensNext;
    if (bFindings.length === 0) {
      whatHappensNext = isSuppressed
        ? 'Complete all pending worker slices, full-file reads, and independent verifier sign-offs before scoring.'
        : 'Maintain current guardrails and re-verify on the next release cycle.';
    } else {
      const recs = [];
      for (const f of bFindings.slice(0, 2)) {
        const rec = String(f.recommendation || '').trim();
        if (rec && !recs.includes(rec)) recs.push(rec);
      }
      whatHappensNext = recs.length > 0
        ? recs.join('; ')
        : `Prioritize remediation of ${bFindings[0].id} (${bFindings[0].title}) at ${bFindings[0].location || 'repository'}.`;
    }

    const override = customVectorOverrides[meta.id];
    if (override) {
      if (override.whatWasFound) whatWasFound = override.whatWasFound;
      if (override.whatHappensNext) whatHappensNext = override.whatHappensNext;
    }

    return {
      id: meta.id,
      label: meta.label,
      shortLabel: meta.shortLabel,
      readinessScore: isSuppressed ? null : b.readinessScore,
      posture: isSuppressed ? 'UNSCORED' : b.posture,
      findingCount: bc.total,
      criticalCount: bc.critical,
      highCount: bc.high,
      whatWasFound,
      whatHappensNext,
    };
  });

  // Top prioritized next steps across all 4 vectors
  const nextSteps = customNextSteps
    ? customNextSteps.map((action, idx) => ({
        priority: idx + 1,
        findingId: null,
        bucket: null,
        bucketLabel: 'Executive Priority',
        severity: null,
        action,
        location: null,
      }))
    : findings.slice(0, 5).map((f, idx) => {
        const bMeta = BUCKET_BY_ID[f.bucket];
        const actionText = f.recommendation
          ? `${f.recommendation} (${f.title})`
          : `Resolve ${f.title}`;
        return {
          priority: idx + 1,
          findingId: f.id || `F-${String(idx + 1).padStart(2, '0')}`,
          bucket: f.bucket,
          bucketLabel: bMeta ? bMeta.label : f.bucket,
          severity: f.severity,
          action: sanitizeText(actionText, 240),
          location: f.location || 'repository',
        };
      });

  // Concise executive headline
  let headline = customHeadline;
  if (!headline) {
    if (report && (report.headlineScoreSuppressed === true || report.readinessScore === null)) {
      const ea = report.executionAccounting || {};
      const reasons = Array.isArray(report.scoreSuppressionReasons) && report.scoreSuppressionReasons.length > 0
        ? ` Reason: ${report.scoreSuppressionReasons[0]}`
        : '';
      headline = `Headline readiness score suppressed (UNSCORED) across ${counts.total} active finding(s) — plannedRoles=${ea.plannedRoles ?? 0}, launchedWorkers=${ea.launchedWorkers ?? 0}, completedWorkers=${ea.completedWorkers ?? 0}, independentVerdicts=${ea.independentVerdicts ?? 0}, soloNotes=${ea.soloNotes ?? 0}, failedLaunches=${ea.failedLaunches ?? 0}.${reasons}`;
    } else if (findings.length === 0) {
      headline = `Readiness stands at ${score}/100 (Grade ${grade} · ${posture}) with 0 active findings across all 4 executive vectors.`;
    } else {
      const hottestVectors = [...vectors]
        .filter((v) => v.findingCount > 0)
        .sort((a, b) => a.readinessScore - b.readinessScore || b.findingCount - a.findingCount)
        .slice(0, 2)
        .map((v) => `${v.label} (${v.readinessScore}/100)`)
        .join(' and ');
      const roi = report && report.riskSurface && report.riskSurface.remediationRoi;
      const roiClause = roi && roi.topK > 0 && roi.deltaPercent > 0
        ? ` Fixing the top ${roi.topK} item(s) removes ${Number(roi.deltaPercent).toFixed(1)}% of risk surface and lifts Readiness to ${roi.projectedReadinessScore}/100 (Grade ${roi.projectedRiskGrade}).`
        : '';
      headline = `Readiness stands at ${score}/100 (Grade ${grade} · ${posture}) across ${counts.total} active finding(s) (${formatSeverityBreakdownBrief(counts)}), concentrated in ${hottestVectors}.${roiClause}`;
    }
  }

  return {
    headline,
    narrative: customNarrative || null,
    providedByAgent,
    vectors,
    nextSteps,
  };
}

/**
 * Recompute all Readiness Index, severity counts, 4-bucket scores, 5 org risks,
 * corroboration matrix, risk surface/ROI, wave execution summary, executive
 * summary, and verifiable wins strictly from `nextFindings`.
 *
 * Guarantees the Readiness Index and all charts stay 100% connected to
 * `report.findings` (e.g. after Stage 3 false-positive quarantine in Funnel).
 */
function recomputeReportMetricsFromFindings(baseReport, nextFindings, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const list = Array.isArray(nextFindings) ? nextFindings : [];
  const coverage = baseReport && baseReport.coverage ? baseReport.coverage : null;

  const graphIndex =
    opts.graphIndex ||
    (opts.cwd
      ? loadGraphBlastIndex({
          cwd: opts.cwd,
          graphPath: opts.graphPath,
          buildGraph: Boolean(opts.buildGraph),
          env: opts.env,
          timeoutMs: opts.timeoutMs,
        })
      : {
          source:
            (baseReport &&
              baseReport.riskSurface &&
              baseReport.riskSurface.graph &&
              baseReport.riskSurface.graph.source) ||
            'none',
          path: null,
          fanInByPath: new Map(),
          basenameToPaths: new Map(),
          nodeCount: 0,
          edgeCount: 0,
        });

  const stage0 = opts.stage0 || (baseReport && baseReport.funnel && baseReport.funnel.stage0) || null;
  const priorAppProfile =
    opts.applicationProfile || (baseReport && baseReport.applicationProfile) || null;
  const hasRepoFilesOnDisk = Boolean(
    opts.cwd &&
      ((coverage && coverage.available === true && Number(coverage.totalFiles) > 0) ||
        (graphIndex && graphIndex.nodeCount > 0) ||
        stage0 ||
        (priorAppProfile && priorAppProfile.repoContextAvailable === true))
  );

  const reindexed = list.map((f, idx) => {
    const copy = {
      ...f,
      id: `F-${String(idx + 1).padStart(2, '0')}`,
      sources: Array.isArray(f && f.sources) ? f.sources : [],
    };
    if (!Number.isFinite(Number(copy.effectiveRiskMass)) || !Number.isFinite(Number(copy.riskScore))) {
      const blastInfo = lookupFindingBlastRadius(
        copy.location,
        graphIndex,
        opts.cwd || process.cwd()
      );
      const fm = computeFindingMetrics(copy, blastInfo);
      copy.riskScore = fm.riskScore;
      copy.effectiveRiskMass = fm.effectiveRiskMass;
      copy.corroborationMultiplier = fm.corroborationMultiplier;
      copy.blastMultiplier = fm.blastMultiplier;
      copy.fanIn = fm.fanIn;
      copy.matchedGraphPath = fm.matchedGraphPath;
      copy.distinctBuckets = fm.distinctBuckets;
      copy.crossBucketCorroborated = fm.crossBucketCorroborated;
    }
    return copy;
  });

  const readinessContext = {
    cwd: hasRepoFilesOnDisk ? opts.cwd : null,
    graphIndex,
    stage0,
    applicationProfile: priorAppProfile,
  };
  const metricsBundle = computeReadinessMetrics(reindexed, coverage, readinessContext);
  const {
    scoringModel,
    applicationProfile,
    gradeCeiling,
    gradeCeilingReason,
    severityCounts,
    totalPenalty,
    rawPenalty,
    readinessScore,
    riskGrade,
    basePosture,
    overallPosture,
    buckets,
    orgRisks,
  } = metricsBundle;

  const priorParticipants = [];
  if (Array.isArray(baseReport && baseReport.boards)) {
    for (const b of baseReport.boards) {
      if (b && Array.isArray(b.participants)) {
        priorParticipants.push(...b.participants);
      }
    }
  }
  if (priorParticipants.length === 0 && Array.isArray(baseReport && baseReport.agentAttribution)) {
    for (const a of baseReport.agentAttribution) {
      priorParticipants.push({
        handle: a.handle,
        personaId: a.personaId,
        displayName: a.displayName,
        defaultBucket: a.primaryBucket,
      });
    }
  }

  const agentAttribution = buildAgentAttribution(reindexed, priorParticipants);
  const corroboration = buildCorroborationMatrix(reindexed, agentAttribution);
  const riskSurface = buildRiskSurfaceAnalysis(reindexed, graphIndex, totalPenalty, {
    coverage,
    cwd: readinessContext.cwd,
    graphIndex,
    stage0,
    applicationProfile,
  });
  const waveSummary = buildWaveExecutionSummary(baseReport && baseReport.boards, reindexed, agentAttribution);

  const isSuppressed = Boolean(
    baseReport && (baseReport.headlineScoreSuppressed === true || baseReport.readinessScore === null)
  );
  const effectiveBuckets = isSuppressed
    ? (buckets || []).map((b) => ({
        ...b,
        rawCalculatedReadinessScore: b.readinessScore,
        rawCalculatedPosture: b.posture,
        readinessScore: null,
        posture: 'UNSCORED',
      }))
    : buckets;
  const effectiveOrgRisks = isSuppressed
    ? (orgRisks || []).map((r) => ({
        ...r,
        rawCalculatedPosture: r.posture,
        posture: 'UNSCORED',
      }))
    : orgRisks;
  const effectiveRiskSurface =
    isSuppressed && riskSurface && riskSurface.remediationRoi
      ? {
          ...riskSurface,
          remediationRoi: {
            ...riskSurface.remediationRoi,
            projectedReadinessScore: null,
            projectedRiskGrade: 'UNSCORED',
            projectedPosture: 'UNSCORED',
          },
        }
      : riskSurface;

  const updated = {
    ...(baseReport || {}),
    scoringModel,
    applicationProfile,
    gradeCeiling,
    gradeCeilingReason,
    totalPenalty,
    rawPenalty,
    readinessScore: isSuppressed ? null : readinessScore,
    ...(isSuppressed
      ? {
          rawCalculatedReadinessScore: readinessScore,
          headlineScoreSuppressed: true,
        }
      : {}),
    riskGrade: isSuppressed ? 'UNSCORED' : riskGrade,
    basePosture: isSuppressed ? 'UNSCORED' : basePosture,
    overallPosture: isSuppressed
      ? (baseReport && baseReport.overallPosture) || 'UNSCORED — INCOMPLETE EXECUTION / VERIFICATION EVIDENCE'
      : overallPosture,
    severityCounts,
    agentCount: agentAttribution.length,
    buckets: effectiveBuckets,
    orgRisks: effectiveOrgRisks,
    agentAttribution,
    corroboration,
    riskSurface: effectiveRiskSurface,
    waveSummary,
    findings: reindexed,
  };
  updated.executiveSummary = buildExecutiveSummary(
    updated,
    opts.executiveSummary !== undefined
      ? opts.executiveSummary
      : (baseReport && baseReport.executiveSummary && baseReport.executiveSummary.providedByAgent ? baseReport.executiveSummary : null)
  );
  updated.verifiableWins = extractVerifiableAgentWins(updated, {
    cwd: opts.cwd || process.cwd(),
    project: opts.target || (baseReport && baseReport.target),
  });
  return updated;
}

/**
 * Cap JSON summary strictly `<= maxBytes` (default 8192 UTF-8 bytes) via O(N log N)
 * binary search over `findings`, preserving the full executive scorecard, buckets,
 * organizational risk summary, and agent attribution counts.
 */
function capAggregateReport(report, maxBytes = MAX_REPORT_OUTPUT_BYTES) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new Error('Invalid aggregate report: expected an object');
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 512) {
    throw new Error(`Invalid maxBytes: expected integer >= 512 (got ${maxBytes})`);
  }

  const allFindings = Array.isArray(report.findings) ? report.findings : [];
  const compactAgent = (a) => ({
    displayName: a.displayName,
    primaryBucket: a.primaryBucket,
    counts: a.counts,
    corroboratedCount: a.corroboratedCount,
  });
  const compactFinding = (f) => ({
    id: f.id,
    severity: f.severity,
    bucket: f.bucket,
    likelihood: f.likelihood,
    impact: f.impact,
    orgRisk: f.orgRisk,
    riskScore: f.riskScore,
    effectiveRiskMass: f.effectiveRiskMass,
    corroborationMultiplier: f.corroborationMultiplier,
    blastMultiplier: f.blastMultiplier,
    fanIn: f.fanIn || 0,
    title: f.title,
    location: f.location,
    sources: Array.isArray(f.sources) ? f.sources.map((s) => (typeof s === 'string' ? s : s.displayName)) : [],
    corroborated: Boolean(f.corroborated),
  });

  const isSuppressed = report.headlineScoreSuppressed === true || report.readinessScore === null;
  const rs = report.riskSurface || null;
  const compactRiskSurface = rs
    ? {
        totalVolume: rs.totalVolume,
        maxZ: rs.maxZ,
        graph: rs.graph
          ? {
              source: rs.graph.source,
              path: rs.graph.path,
              matchedFindings: rs.graph.matchedFindings,
              maxFanIn: rs.graph.maxFanIn,
            }
          : { source: 'none' },
        remediationRoi: rs.remediationRoi
          ? {
              topK: rs.remediationRoi.topK,
              deltaPercent: rs.remediationRoi.deltaPercent,
              projectedReadinessScore: isSuppressed ? null : rs.remediationRoi.projectedReadinessScore,
              projectedRiskGrade: isSuppressed ? 'UNSCORED' : rs.remediationRoi.projectedRiskGrade,
              topFixIds: (rs.remediationRoi.topFixes || []).map((t) => t.id),
            }
          : null,
      }
    : null;

  const vw = report.verifiableWins || null;
  const compactVerifiableWins = vw
    ? {
        schema: vw.schema,
        totalVerifiedVvu: vw.totalVerifiedVvu,
        verifiedCount: vw.verifiedCount,
        unverifiedCount: vw.unverifiedCount,
        perAgentValue: (vw.perAgentValue || []).slice(0, 15).map((a) => ({
          displayName: a.displayName,
          totalVvu: a.totalVvu,
          verifiedWins: a.verifiedWins,
          unverifiedCount: a.unverifiedCount,
        })),
      }
    : null;

  const cov = report.coverage && typeof report.coverage === 'object' ? report.coverage : null;
  const buildCompactCoverage = (maxPathList = 20, maxAgents = 16) =>
    cov
      ? {
          available: Boolean(cov.available),
          totalFiles: cov.totalFiles ?? 0,
          totalBytes: cov.totalBytes ?? 0,
          fullReadFiles: cov.fullReadFiles ?? 0,
          fullReadBytes: cov.fullReadBytes ?? 0,
          byteCoveragePct: cov.byteCoveragePct ?? 0,
          fileCoveragePct: cov.fileCoveragePct ?? 0,
          trustBoundaryTotal: cov.trustBoundaryTotal ?? 0,
          trustBoundaryRead: cov.trustBoundaryRead ?? 0,
          unreadTrustBoundaryFiles: Array.isArray(cov.unreadTrustBoundaryFiles)
            ? cov.unreadTrustBoundaryFiles.slice(0, maxPathList)
            : [],
          grepOnlyFiles: Array.isArray(cov.grepOnlyFiles)
            ? cov.grepOnlyFiles.slice(0, maxPathList)
            : [],
          skippedFiles: Array.isArray(cov.skippedFiles)
            ? cov.skippedFiles.slice(0, maxPathList)
            : [],
          byAgent: Array.isArray(cov.byAgent)
            ? cov.byAgent.slice(0, maxAgents).map((a) => ({
                handle: a.handle,
                personaId: a.personaId,
                displayName: a.displayName,
                fullReadFiles: a.fullReadFiles,
                fullReadBytes: a.fullReadBytes,
                byteCoveragePct: a.byteCoveragePct,
                fileCoveragePct: a.fileCoveragePct,
                grepCount: a.grepCount,
                skippedCount: a.skippedCount,
              }))
            : [],
          isProvisional: Boolean(cov.isProvisional),
          provisionalReasons: Array.isArray(cov.provisionalReasons)
            ? cov.provisionalReasons.slice(0, 5)
            : [],
        }
      : null;

  const bd =
    report.baselineDelta && typeof report.baselineDelta === 'object' && report.baselineDelta.available === true
      ? report.baselineDelta
      : null;
  const buildCompactBaselineDelta = (itemCap = 20) => {
    if (!bd) return null;
    const pList = Array.isArray(bd.persisting) ? bd.persisting : [];
    const fList = Array.isArray(bd.fixed) ? bd.fixed : [];
    const nList = Array.isArray(bd.newFindings) ? bd.newFindings : [];
    const nrList = Array.isArray(bd.notRechecked) ? bd.notRechecked : [];
    return {
      available: true,
      baselineCount: bd.baselineCount ?? 0,
      currentCount: bd.currentCount ?? 0,
      baselineCheckCount: bd.baselineCheckCount ?? 0,
      counts: bd.counts || {
        persisting: pList.length,
        fixed: fList.length,
        newFindings: nList.length,
        notRechecked: nrList.length,
        coverageGapNotRechecked: nrList.filter((i) => !i.fileWasCoveredInRun2).length,
        coveredNotRechecked: nrList.filter((i) => Boolean(i.fileWasCoveredInRun2)).length,
      },
      ...(bd.riskSurfaceDelta
        ? {
            riskSurfaceDelta: {
              baselineVolume: bd.riskSurfaceDelta.baselineVolume ?? 0,
              currentVolume: bd.riskSurfaceDelta.currentVolume ?? 0,
              reducedVolume: bd.riskSurfaceDelta.reducedVolume ?? 0,
              newVolume: bd.riskSurfaceDelta.newVolume ?? 0,
              unverifiedVolume: bd.riskSurfaceDelta.unverifiedVolume ?? 0,
              netVolumeDelta: bd.riskSurfaceDelta.netVolumeDelta ?? 0,
              netDeltaPercent: bd.riskSurfaceDelta.netDeltaPercent ?? 0,
              reductionPercent: bd.riskSurfaceDelta.reductionPercent ?? 0,
            },
          }
        : {}),
      truncated:
        pList.length > itemCap ||
        fList.length > itemCap ||
        nList.length > itemCap ||
        nrList.length > itemCap,
      persisting: pList.slice(0, itemCap).map((p) => ({
        baselineId: p.baselineId,
        severity: p.severity,
        title: p.title,
        location: p.location,
        matchedBy: p.matchedBy,
        currentFindingId: p.currentFindingId || null,
      })),
      fixed: fList.slice(0, itemCap).map((f) => ({
        baselineId: f.baselineId,
        severity: f.severity,
        title: f.title,
        location: f.location,
        evidence: f.evidence,
      })),
      newFindings: nList.slice(0, itemCap).map((nf) => ({
        id: nf.id || null,
        severity: nf.severity,
        title: nf.title,
        location: nf.location,
      })),
      notRechecked: nrList.slice(0, itemCap).map((nr) => ({
        baselineId: nr.baselineId,
        severity: nr.severity,
        title: nr.title,
        location: nr.location,
        fileWasCoveredInRun2: Boolean(nr.fileWasCoveredInRun2),
        checkStatus: nr.checkStatus || 'missing',
      })),
    };
  };

  const compactBoards = (report.boards || []).map((b) => ({
    flashmob: b.flashmob,
    path: b.path,
    postCount: b.postCount,
    findingCount: b.findingCount,
  }));
  const compactWaveSummary = report.waveSummary
    ? {
        totalWaves: report.waveSummary.totalWaves,
        totalAgents: report.waveSummary.totalAgents,
        totalFindings: report.waveSummary.totalFindings,
        waves: (report.waveSummary.waves || []).slice(0, 8).map((w) => ({
          waveIndex: w.waveIndex,
          flashmob: w.flashmob,
          stage: w.stage,
          agentCount: w.agentCount,
          findingCount: w.findingCount,
        })),
      }
    : null;
  const compactExecSummary = report.executiveSummary
    ? {
        headline: report.executiveSummary.headline,
        providedByAgent: Boolean(report.executiveSummary.providedByAgent),
      }
    : null;

  const compactTurnCapAlerts = (Array.isArray(report.turnCapAlerts) ? report.turnCapAlerts : [])
    .slice(0, 10)
    .map((a) => ({
      handle: a.handle,
      ...(Number.isInteger(a.turns) ? { turns: a.turns } : {}),
      ...(Number.isInteger(a.limit) ? { limit: a.limit } : {}),
      ...(a.remaining ? { remaining: sanitizeText(a.remaining, 100) } : {}),
      message: sanitizeText(a.message || `Agent @${a.handle} hit turn cap`, 160),
    }));

  const base = {
    schemaVersion: report.schemaVersion || SCHEMA_VERSION,
    ...(report.scoringModel ? { scoringModel: report.scoringModel } : {}),
    title: report.title,
    target: report.target,
    readinessScore: report.readinessScore,
    ...(report.headlineScoreSuppressed === true
      ? {
          headlineScoreSuppressed: true,
          scoreSuppressionReasons: (report.scoreSuppressionReasons || []).slice(0, 4),
        }
      : {}),
    riskGrade: report.riskGrade,
    overallPosture: report.overallPosture,
    ...(report.executionAccounting && typeof report.executionAccounting === 'object'
      ? {
          executionAccounting: {
            plannedRoles: report.executionAccounting.plannedRoles,
            launchedWorkers: report.executionAccounting.launchedWorkers,
            completedWorkers: report.executionAccounting.completedWorkers,
            failedLaunches: report.executionAccounting.failedLaunches,
            soloNotes: report.executionAccounting.soloNotes,
            independentVerdicts: report.executionAccounting.independentVerdicts,
          },
        }
      : {}),
    ...(report.completeAuditGate && typeof report.completeAuditGate === 'object'
      ? {
          completeAuditGate: {
            completeAuditAllowed: Boolean(report.completeAuditGate.completeAuditAllowed),
            completeAuditBlocked: Boolean(report.completeAuditGate.completeAuditBlocked),
            blockerCount: Array.isArray(report.completeAuditGate.blockers)
              ? report.completeAuditGate.blockers.length
              : 0,
          },
        }
      : {}),
    ...(report.applicationProfile && typeof report.applicationProfile === 'object'
      ? {
          applicationProfile: {
            scaleTier: report.applicationProfile.scaleTier,
            scaleFactor: report.applicationProfile.scaleFactor,
            totalFiles: report.applicationProfile.totalFiles ?? 0,
            dataSensitivity: report.applicationProfile.dataSensitivity
              ? {
                  level: report.applicationProfile.dataSensitivity.level,
                  hasSensitiveData: Boolean(report.applicationProfile.dataSensitivity.hasSensitiveData),
                }
              : { level: 'none', hasSensitiveData: false },
            deploymentExposure: report.applicationProfile.deploymentExposure,
          },
        }
      : {}),
    ...(report.gradeCeiling && report.gradeCeiling.triggered
      ? {
          gradeCeiling: {
            applied: Boolean(report.gradeCeiling.applied),
            maxScore: report.gradeCeiling.maxScore,
            maxGrade: report.gradeCeiling.maxGrade,
            reason: report.gradeCeiling.reason,
          },
        }
      : {}),
    ...(compactExecSummary ? { executiveSummary: compactExecSummary } : {}),
    ...(compactWaveSummary ? { waveSummary: compactWaveSummary } : {}),
    coverage: buildCompactCoverage(20, 16),
    ...(compactTurnCapAlerts.length > 0 ? { turnCapAlerts: compactTurnCapAlerts } : {}),
    ...(bd ? { baselineDelta: buildCompactBaselineDelta(20) } : {}),
    ...(report.claimsLedger
      ? {
          claimsLedger: {
            ledgerCount: report.claimsLedger.ledgerCount,
            counts: report.claimsLedger.counts,
            unconfirmedHighCritical: (report.claimsLedger.unconfirmedHighCritical || []).slice(0, 20),
            openDisputes: (report.claimsLedger.openDisputes || []).slice(0, 20),
          },
        }
      : {}),
    ...(Array.isArray(report.unconfirmedHighCritical) && report.unconfirmedHighCritical.length > 0
      ? { unconfirmedHighCritical: report.unconfirmedHighCritical.slice(0, 20) }
      : {}),
    severityCounts: report.severityCounts,
    agentCount: report.agentCount,
    boards: compactBoards,
    corroborationSummary: report.corroboration ? report.corroboration.summary : null,
    riskSurface: compactRiskSurface,
    verifiableWins: compactVerifiableWins,
    buckets: (report.buckets || []).map((b) => ({
      id: b.id,
      label: b.label,
      counts: b.counts,
      readinessScore: isSuppressed ? null : b.readinessScore,
      posture: isSuppressed ? 'UNSCORED' : b.posture,
      sources: b.sources,
    })),
    orgRisks: (report.orgRisks || []).map((r) => ({
      id: r.id,
      label: r.label,
      counts: r.counts,
      posture: isSuppressed ? 'UNSCORED' : r.posture,
      exposureWeight: r.exposureWeight,
    })),
    agentAttribution: (report.agentAttribution || []).map(compactAgent),
  };

  const compactFindings = allFindings.map(compactFinding);
  const buildCandidate = (n, coverageOverride = base.coverage, deltaOverride = base.baselineDelta) => ({
    ...base,
    coverage: coverageOverride,
    ...(bd ? { baselineDelta: deltaOverride } : {}),
    truncated: n < compactFindings.length,
    omittedFindings: compactFindings.length - n,
    findings: compactFindings.slice(0, n),
  });

  if (Buffer.byteLength(JSON.stringify(buildCandidate(compactFindings.length)), 'utf8') <= maxBytes) {
    return buildCandidate(compactFindings.length);
  }

  let lo = 0;
  let hi = compactFindings.length;
  let best = buildCandidate(0);
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const cand = buildCandidate(mid);
    if (Buffer.byteLength(JSON.stringify(cand), 'utf8') <= maxBytes) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if ((cov || bd) && Buffer.byteLength(JSON.stringify(best), 'utf8') > maxBytes) {
    for (const [pCap, aCap, dCap] of [[5, 6, 8], [2, 2, 3], [0, 0, 1], [0, 0, 0]]) {
      const slim = buildCandidate(
        0,
        cov ? buildCompactCoverage(pCap, aCap) : base.coverage,
        bd ? buildCompactBaselineDelta(dCap) : undefined
      );
      best = slim;
      if (Buffer.byteLength(JSON.stringify(slim), 'utf8') <= maxBytes) break;
    }
  }
  return best;
}

function renderMarkdownReport(report, options = {}) {
  const { renderExecutiveMarkdownReport } = require('./report-visuals');
  return renderExecutiveMarkdownReport(report, options);
}

module.exports = {
  SCHEMA_VERSION,
  READINESS_SCORING_MODEL,
  CREW_WINS_SCHEMA,
  MAX_REPORT_OUTPUT_BYTES,
  MAX_BASELINE_BYTES,
  BASELINE_VERIFIER_HANDLE,
  BASELINE_CHECK_FORMAT_TEMPLATE,
  TURN_CAP_HIT_FORMAT_TEMPLATE,
  PROPELLER_GRAPH_REL_PATH,
  RUSTYGRAPHIFY_REL_PATH,
  EXECUTIVE_BUCKETS,
  ORG_RISK_CATEGORIES,
  POLAR_RISK_AXES,
  PERSONA_SHORT_CODES,
  FINDING_FORMAT_TEMPLATE,
  COVERAGE_FORMAT_TEMPLATE,
  AUDIT_COVERAGE_FLOOR_INSTRUCTION,
  PROVISIONAL_POSTURE_TAG,
  DEFAULT_MAX_SHARD_KB,
  resolvePropellerGraphBin,
  buildPropellerGraph,
  loadGraphBlastIndex,
  lookupFindingBlastRadius,
  evaluateRiskSurfaceGrid,
  evaluateRiskSurfaceDeltaGrid,
  buildBaselineRiskSurfaceDelta,
  extractVerifiableAgentWins,
  formatWinsJsonl,
  loadBaselineFindings,
  parseBaselineChecks,
  computeBaselineDelta,
  planFullCrewAudit,
  parseFindingsFromBoard,
  parseTurnCapAlertsFromBoard,
  buildRepoFileIndex,
  parseAndNormalizeLocation,
  locationsMatchForDedupe,
  findingsMatchForDedupe,
  mergeFindingEntryInto,
  dedupeFindings,
  postureForBucket,
  computeReadinessMetrics,
  buildAgentAttribution,
  buildWaveExecutionSummary,
  buildExecutiveSummary,
  recomputeReportMetricsFromFindings,
  aggregateCrewReport,
  capAggregateReport,
  renderMarkdownReport,
};
