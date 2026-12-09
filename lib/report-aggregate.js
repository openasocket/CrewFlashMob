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
  collectFlashmobRequestSkills,
  parseBoard,
  planFlashmob,
  normalizePath,
  slugOk,
} = require('./flashmob');
const { detectRuntimeHarness } = require('./harness');
const { resolvePersonaSkillPaths } = require('./crew-infra');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  getHomeDir,
} = require('./fs-safe');

const SCHEMA_VERSION = 1;
const CREW_WINS_SCHEMA = 'crew.verifiable-wins.v1';
const MAX_WAVE_SLICES = 8;
const MAX_REPORT_OUTPUT_BYTES = 8192;
const MAX_BOARD_BYTES = 2 * 1024 * 1024;
const MAX_GRAPH_BYTES = 8 * 1024 * 1024;
const MAX_FINDINGS_PER_BOARD = 500;
const MAX_TOTAL_FINDINGS = 1000;
const CREW_GRAPH_REL_PATH = path.join('.crew', 'graph.json');
const PROPELLER_GRAPH_REL_PATH = path.join('.propellerhead-graph', 'graph.json');
const RUSTYGRAPHIFY_REL_PATH = path.join('rustygraphify-out', 'graph.json');

const SEVERITY_ORDER = Object.freeze(['critical', 'high', 'medium', 'low']);
const SEVERITY_RANK = Object.freeze({ critical: 0, high: 1, medium: 2, low: 3 });
const SEVERITY_WEIGHT = Object.freeze({ critical: 25, high: 14, medium: 6, low: 2 });
const SEVERITY_TIER = Object.freeze({ low: 1, medium: 2, high: 3, critical: 4 });

const LIKELIHOOD_ORDER = Object.freeze(['high', 'medium', 'low']);
const LIKELIHOOD_WEIGHT = Object.freeze({ high: 3, medium: 2, low: 1 });
const LIKELIHOOD_PROB = Object.freeze({ low: 0.25, medium: 0.55, high: 0.85 });
const LIKELIHOOD_ELEV_OFFSET = Object.freeze({ low: -0.22, medium: 0, high: 0.22 });

const IMPACT_ORDER = Object.freeze(['critical', 'high', 'medium', 'low']);
const IMPACT_WEIGHT = Object.freeze({ critical: 4, high: 3, medium: 2, low: 1 });
const IMPACT_TIER_INDEX = Object.freeze({ low: 0, medium: 1, high: 2, critical: 3 });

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
  'FINDING | severity=critical|high|medium|low | bucket=security|scalability|usability|product | likelihood=high|medium|low | impact=critical|high|medium|low | risk=breach|compliance|outage|churn|revenue | title=<short title> | location=<file/area> | evidence=<observed proof> | recommendation=<actionable fix>';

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

  const rawTargets = Array.isArray(opts.target)
    ? opts.target
    : typeof opts.target === 'string' && opts.target.trim()
      ? opts.target.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  const cleanedTargets = rawTargets.filter((t) => t && t !== '.' && t !== './');
  const owns = cleanedTargets.length > 0 ? cleanedTargets : ['src', 'lib', 'README.md'];
  const displayTarget = cleanedTargets.length > 0 ? cleanedTargets : ['src', 'lib', 'README.md'];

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

  const allSlices = selectedPersonas.map((personaId) => {
    const lane = PERSONA_TO_LANE[personaId];
    const bucketId = PERSONA_TO_BUCKET[personaId];
    const bucket = BUCKET_BY_ID[bucketId];
    const displayName = OFFICIAL_HANDLES[personaId] || personaId;
    return {
      id: `${personaId}-audit`,
      lane,
      summary: `${displayName} read-only ${bucket.shortLabel.toLowerCase()} audit: post structured FINDING lines for ${bucket.label}`,
      owns,
      writes: false,
      doneWhen: `Post structured FINDING lines (or NO_FINDINGS) to board.md covering ${bucket.label}`,
    };
  });

  const neededSkills = collectFlashmobRequestSkills({ slices: allSlices });
  const hasExplicitSkillPaths =
    opts.skillPaths !== undefined &&
    opts.skillPaths !== null &&
    typeof opts.skillPaths === 'object' &&
    !Array.isArray(opts.skillPaths);
  const shouldProbeDisk =
    !hasExplicitSkillPaths ||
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

  // Partition deterministically into waves of <= MAX_WAVE_SLICES (8)
  const waves = [];
  for (let offset = 0; offset < allSlices.length; offset += MAX_WAVE_SLICES) {
    const waveIndex = waves.length + 1;
    const waveSlices = allSlices.slice(offset, offset + MAX_WAVE_SLICES);
    const waveName = allSlices.length > MAX_WAVE_SLICES ? `${rawName}-w${waveIndex}` : rawName;
    const plan = planFlashmob(
      {
        name: waveName,
        host,
        slices: waveSlices,
      },
      { skillPaths }
    );
    const boardPath = plan.boardPath || `.crew/flashmob/${waveName}/board.md`;
    waves.push({
      wave: waveIndex,
      flashmob: waveName,
      boardPath,
      sliceCount: waveSlices.length,
      personas: waveSlices.map((s) => LANE_SPECS[s.lane].persona),
      plan,
    });
  }

  return {
    schemaVersion: SCHEMA_VERSION,
    mode: 'full-crew-read-only-audit',
    name: rawName,
    host,
    target: displayTarget,
    totalAgents: allSlices.length,
    waveCount: waves.length,
    buckets: selectedBuckets.map((b) => ({
      id: b.id,
      label: b.label,
      personas: [...b.personas].filter((p) => selectedPersonas.includes(p)),
    })),
    findingFormat: FINDING_FORMAT_TEMPLATE,
    boardPaths: waves.map((w) => w.boardPath),
    waves,
  };
}

/**
 * Strictly O(N) parser for a pipe-delimited `FINDING | key=val | ...` line.
 */
function parseStructuredFindingLine(line, senderInfo, boardName, postNumber) {
  const trimmed = line.trim();
  if (!trimmed.toUpperCase().startsWith('FINDING')) return null;
  const pipeIdx = trimmed.indexOf('|');
  if (pipeIdx === -1) return null;

  const rest = trimmed.slice(pipeIdx + 1);
  const parts = rest.split('|');
  const fields = {};
  for (const part of parts) {
    const seg = part.trim();
    if (!seg) continue;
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

  return {
    title,
    severity,
    bucket,
    likelihood,
    impact,
    orgRisk,
    location: sanitizeText(fields.location || fields.file || fields.path || fields.area || 'repository', 120),
    evidence: sanitizeText(fields.evidence || fields.details || fields.proof || '', 240),
    recommendation: sanitizeText(fields.recommendation || fields.fix || fields.action || '', 240),
    sourceHandle: senderInfo.handle,
    sourcePersonaId: senderInfo.personaId,
    sourceDisplayName: senderInfo.displayName,
    board: boardName,
    postNumber,
  };
}

/**
 * Strictly O(N) parser for fenced ```crew-finding JSON blocks inside a board post.
 */
function parseJsonFindingBlocks(body, senderInfo, boardName, postNumber) {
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
        out.push({
          title,
          severity,
          bucket,
          likelihood: normalizeLikelihood(item.likelihood, severity),
          impact: normalizeImpact(item.impact, severity),
          orgRisk: normalizeOrgRisk(item.risk || item.orgRisk, bucket, senderInfo.personaId),
          location: sanitizeText(item.location || item.file || 'repository', 120),
          evidence: sanitizeText(item.evidence || item.details || '', 240),
          recommendation: sanitizeText(item.recommendation || item.fix || '', 240),
          sourceHandle: senderInfo.handle,
          sourcePersonaId: senderInfo.personaId,
          sourceDisplayName: senderInfo.displayName,
          board: boardName,
          postNumber,
        });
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
function parseTaggedBulletFinding(line, senderInfo, boardName, postNumber) {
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
  return {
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
}

/**
 * Parse all findings and participating Crew agents from a single board.md text.
 */
function parseFindingsFromBoard(boardText) {
  const parsed = parseBoard(boardText);
  const findings = [];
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
    const jsonFindings = parseJsonFindingBlocks(body, senderInfo, parsed.flashmob, post.number);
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

      const structured = parseStructuredFindingLine(stripped, senderInfo, parsed.flashmob, post.number);
      if (structured) {
        findings.push(structured);
        continue;
      }
      const bullet = parseTaggedBulletFinding(stripped, senderInfo, parsed.flashmob, post.number);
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
  };
}

function tokenizeTitle(str) {
  const cleaned = String(str || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  if (!cleaned) return new Set();
  const stop = new Set(['the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'are', 'not', 'missing', 'found']);
  const tokens = cleaned.split(' ').filter((t) => t.length >= 3 && !stop.has(t));
  return new Set(tokens);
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

function findingsMatchForDedupe(a, b) {
  const titleA = a.title.toLowerCase().trim();
  const titleB = b.title.toLowerCase().trim();
  if (titleA === titleB) return true;

  const locA = a.location.toLowerCase().trim();
  const locB = b.location.toLowerCase().trim();
  const sameNonGenericLoc =
    locA && locB && locA !== 'repository' && (locA === locB || locA.startsWith(`${locB}:`) || locB.startsWith(`${locA}:`));
  const sim = jaccardSimilarity(tokenizeTitle(titleA), tokenizeTitle(titleB));
  if (a.bucket !== b.bucket) {
    // Cross-bucket convergence requires high-confidence same-location overlap
    return Boolean(sameNonGenericLoc && sim >= 0.5);
  }
  if (sameNonGenericLoc && sim >= 0.4) return true;
  if (sim >= 0.72) return true;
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

  const rawText = readRegularFileBounded(selectedPath, MAX_GRAPH_BYTES, 'graph file');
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

function buildRiskSurfaceAnalysis(findings, graphIndex, totalPenalty) {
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

  // Remediation ROI: rank top-K fixes by effectiveRiskMass (corroborated + high blast radius rise naturally)
  const rankedForFix = [...findings].sort((a, b) => {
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

  const removedPenalty = topFixes.reduce((s, f) => s + (SEVERITY_WEIGHT[f.severity] || 2), 0);
  const remainingPenalty = Math.max(0, totalPenalty - removedPenalty);
  const projectedReadinessScore = Math.max(0, Math.min(100, Math.round(100 * Math.exp(-remainingPenalty / 95))));
  const projectedGradeInfo = gradeFromScore(projectedReadinessScore);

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

function postureForCounts(counts) {
  if (counts.critical > 0) return 'Critical';
  if (counts.high >= 2) return 'High';
  if (counts.high === 1 || counts.medium >= 3) return 'Elevated';
  if (counts.medium > 0 || counts.low > 0) return 'Moderate';
  return 'Healthy';
}

/**
 * Aggregate one or more wave board texts or board file paths into a unified
 * executive report with bucketed findings, persona attribution, and business
 * risk exposure metrics.
 */
function aggregateCrewReport(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawBoards = Array.isArray(opts.boards) ? opts.boards : [];
  if (rawBoards.length === 0) {
    throw new Error('aggregateCrewReport requires at least one board in options.boards');
  }

  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? path.resolve(opts.cwd) : process.cwd();
  const parsedBoards = [];
  const allRawFindings = [];
  const allParticipants = new Map();

  for (const entry of rawBoards) {
    let boardText;
    let sourcePath = null;
    if (typeof entry === 'string') {
      if (entry.includes('<!-- crew-board:v1')) {
        boardText = entry;
      } else {
        const rawTarget = path.isAbsolute(entry) ? entry : path.resolve(cwd, entry);
        assertNoAncestorSymlinks(rawTarget, 'board file');
        boardText = readRegularFileBounded(path.resolve(rawTarget), MAX_BOARD_BYTES, 'board file');
        sourcePath = path.relative(cwd, path.resolve(rawTarget)) || path.basename(rawTarget);
      }
    } else if (entry && typeof entry === 'object' && typeof entry.content === 'string') {
      boardText = entry.content;
      sourcePath = entry.path || null;
    } else if (entry && typeof entry === 'object' && typeof entry.path === 'string') {
      const rawTarget = path.isAbsolute(entry.path) ? entry.path : path.resolve(cwd, entry.path);
      assertNoAncestorSymlinks(rawTarget, 'board file');
      boardText = readRegularFileBounded(path.resolve(rawTarget), MAX_BOARD_BYTES, 'board file');
      sourcePath = path.relative(cwd, path.resolve(rawTarget)) || path.basename(rawTarget);
    } else {
      throw new Error('Invalid board entry: expected board.md path, raw board text, or { path|content }');
    }

    const parsed = parseFindingsFromBoard(boardText);
    parsedBoards.push({
      flashmob: parsed.flashmob,
      path: sourcePath,
      postCount: parsed.postCount,
      findingCount: parsed.findings.length,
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
  }

  // Deduplicate & merge corroborated findings
  const merged = [];
  for (const raw of allRawFindings) {
    const existing = merged.find((m) => findingsMatchForDedupe(m, raw));
    if (!existing) {
      merged.push({
        title: raw.title,
        severity: raw.severity,
        bucket: raw.bucket,
        likelihood: raw.likelihood,
        impact: raw.impact,
        orgRisk: raw.orgRisk,
        location: raw.location,
        evidence: raw.evidence,
        recommendation: raw.recommendation,
        sources: [
          {
            handle: raw.sourceHandle,
            personaId: raw.sourcePersonaId,
            displayName: raw.sourceDisplayName,
            board: raw.board,
            postNumber: raw.postNumber,
          },
        ],
      });
    } else {
      if ((SEVERITY_RANK[raw.severity] ?? 9) < (SEVERITY_RANK[existing.severity] ?? 9)) {
        existing.severity = raw.severity;
      }
      if ((IMPACT_WEIGHT[raw.impact] ?? 0) > (IMPACT_WEIGHT[existing.impact] ?? 0)) {
        existing.impact = raw.impact;
      }
      if ((LIKELIHOOD_WEIGHT[raw.likelihood] ?? 0) > (LIKELIHOOD_WEIGHT[existing.likelihood] ?? 0)) {
        existing.likelihood = raw.likelihood;
      }
      if (existing.location === 'repository' && raw.location !== 'repository') {
        existing.location = raw.location;
      }
      if (!existing.evidence && raw.evidence) {
        existing.evidence = raw.evidence;
      } else if (raw.evidence && !existing.evidence.includes(raw.evidence) && existing.evidence.length < 180) {
        existing.evidence = sanitizeText(`${existing.evidence}; ${raw.evidence}`, 240);
      }
      if (!existing.recommendation && raw.recommendation) {
        existing.recommendation = raw.recommendation;
      }
      if (!existing.sources.some((s) => s.handle === raw.sourceHandle)) {
        existing.sources.push({
          handle: raw.sourceHandle,
          personaId: raw.sourcePersonaId,
          displayName: raw.sourceDisplayName,
          board: raw.board,
          postNumber: raw.postNumber,
        });
      }
    }
  }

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
    f.sources.sort((a, b) => lexCompare(a.displayName, b.displayName));
    f.corroborated = f.sources.length > 1;
    const blastInfo = lookupFindingBlastRadius(f.location, graphIndex, cwd);
    const metrics = computeFindingMetrics(f, blastInfo);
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

  // Global severity counts & Readiness Score (0..100)
  const severityCounts = { critical: 0, high: 0, medium: 0, low: 0, total: findings.length, corroborated: 0 };
  let totalPenalty = 0;
  for (const f of findings) {
    severityCounts[f.severity] += 1;
    if (f.corroborated) severityCounts.corroborated += 1;
    totalPenalty += SEVERITY_WEIGHT[f.severity] || 2;
  }
  // Smooth diminishing penalty curve so scores stay informative from 0..100
  const readinessScore = Math.max(0, Math.min(100, Math.round(100 * Math.exp(-totalPenalty / 95))));
  const { grade: riskGrade, posture: overallPosture } = gradeFromScore(readinessScore);

  // Per-bucket summaries (always all 4 executive buckets in canonical order)
  const buckets = EXECUTIVE_BUCKETS.map((b) => {
    const bFindings = findings.filter((f) => f.bucket === b.id);
    const counts = { critical: 0, high: 0, medium: 0, low: 0, total: bFindings.length };
    const agentSet = new Set();
    let penalty = 0;
    for (const f of bFindings) {
      counts[f.severity] += 1;
      penalty += SEVERITY_WEIGHT[f.severity] || 2;
      for (const s of f.sources) agentSet.add(s.displayName);
    }
    const bucketReadiness = Math.max(0, Math.min(100, Math.round(100 * Math.exp(-penalty / 45))));
    return {
      id: b.id,
      label: b.label,
      shortLabel: b.shortLabel,
      description: b.description,
      counts,
      readinessScore: bucketReadiness,
      posture: postureForCounts(counts),
      sources: [...agentSet].sort(lexCompare),
      topFindingIds: bFindings.slice(0, 3).map((f) => f.id),
    };
  });

  // Per-agent attribution summaries
  const agentMap = new Map();
  for (const p of allParticipants.values()) {
    const key = p.displayName;
    if (!agentMap.has(key)) {
      agentMap.set(key, {
        displayName: p.displayName,
        personaId: p.personaId,
        handle: p.handle,
        primaryBucket: p.defaultBucket,
        counts: { critical: 0, high: 0, medium: 0, low: 0, total: 0 },
        corroboratedCount: 0,
        bucketsCovered: new Set(),
        findingIds: [],
      });
    }
  }
  for (const f of findings) {
    for (const s of f.sources) {
      const key = s.displayName;
      if (!agentMap.has(key)) {
        agentMap.set(key, {
          displayName: s.displayName,
          personaId: s.personaId,
          handle: s.handle,
          primaryBucket: f.bucket,
          counts: { critical: 0, high: 0, medium: 0, low: 0, total: 0 },
          corroboratedCount: 0,
          bucketsCovered: new Set(),
          findingIds: [],
        });
      }
      const entry = agentMap.get(key);
      entry.counts[f.severity] += 1;
      entry.counts.total += 1;
      if (f.corroborated) entry.corroboratedCount += 1;
      entry.bucketsCovered.add(f.bucket);
      entry.findingIds.push(f.id);
    }
  }
  const agentAttribution = [...agentMap.values()]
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

  // Organizational risk exposure mapping (5 business risk categories)
  const orgRisks = ORG_RISK_CATEGORIES.map((r) => {
    const rFindings = findings.filter((f) => f.orgRisk === r.id);
    const counts = { critical: 0, high: 0, medium: 0, low: 0, total: rFindings.length };
    const byBucket = { security: 0, scalability: 0, usability: 0, product: 0 };
    let exposureWeight = 0;
    for (const f of rFindings) {
      counts[f.severity] += 1;
      if (Object.prototype.hasOwnProperty.call(byBucket, f.bucket)) {
        byBucket[f.bucket] += 1;
      }
      exposureWeight += f.riskScore;
    }
    return {
      id: r.id,
      label: r.label,
      shortLabel: r.shortLabel,
      businessImpact: r.businessImpact,
      counts,
      exposureWeight,
      posture: postureForCounts(counts),
      byBucket,
      findingIds: rFindings.map((f) => f.id),
    };
  });

  const corroboration = buildCorroborationMatrix(findings, agentAttribution);
  const riskSurface = buildRiskSurfaceAnalysis(findings, graphIndex, totalPenalty);

  const title = sanitizeText(
    opts.title || `Crew Executive Audit Report — ${parsedBoards[0].flashmob}`,
    120
  );
  const target = sanitizeText(opts.target || '.', 120);
  const generatedAtUtc = new Date().toISOString();

  const report = {
    schemaVersion: SCHEMA_VERSION,
    title,
    target,
    generatedAtUtc,
    boards: parsedBoards,
    readinessScore,
    riskGrade,
    overallPosture,
    severityCounts,
    rawFindingCount: allRawFindings.length,
    deduplicatedCount: Math.max(0, allRawFindings.length - findings.length),
    agentCount: agentAttribution.length,
    buckets,
    orgRisks,
    agentAttribution,
    corroboration,
    riskSurface,
    findings,
    provenanceBadge: BUILT_WITH_CREW_BADGE_MD,
  };
  report.verifiableWins = extractVerifiableAgentWins(report, { cwd, project: opts.target });
  return report;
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
              projectedReadinessScore: rs.remediationRoi.projectedReadinessScore,
              projectedRiskGrade: rs.remediationRoi.projectedRiskGrade,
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

  const base = {
    schemaVersion: report.schemaVersion || SCHEMA_VERSION,
    title: report.title,
    target: report.target,
    readinessScore: report.readinessScore,
    riskGrade: report.riskGrade,
    overallPosture: report.overallPosture,
    severityCounts: report.severityCounts,
    agentCount: report.agentCount,
    boards: report.boards,
    corroborationSummary: report.corroboration ? report.corroboration.summary : null,
    riskSurface: compactRiskSurface,
    verifiableWins: compactVerifiableWins,
    buckets: (report.buckets || []).map((b) => ({
      id: b.id,
      label: b.label,
      counts: b.counts,
      readinessScore: b.readinessScore,
      posture: b.posture,
      sources: b.sources,
    })),
    orgRisks: (report.orgRisks || []).map((r) => ({
      id: r.id,
      label: r.label,
      counts: r.counts,
      posture: r.posture,
      exposureWeight: r.exposureWeight,
    })),
    agentAttribution: (report.agentAttribution || []).map(compactAgent),
  };

  const compactFindings = allFindings.map(compactFinding);
  const buildCandidate = (n) => ({
    ...base,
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
  return best;
}

module.exports = {
  SCHEMA_VERSION,
  CREW_WINS_SCHEMA,
  MAX_REPORT_OUTPUT_BYTES,
  PROPELLER_GRAPH_REL_PATH,
  RUSTYGRAPHIFY_REL_PATH,
  EXECUTIVE_BUCKETS,
  ORG_RISK_CATEGORIES,
  POLAR_RISK_AXES,
  PERSONA_SHORT_CODES,
  FINDING_FORMAT_TEMPLATE,
  resolvePropellerGraphBin,
  buildPropellerGraph,
  loadGraphBlastIndex,
  lookupFindingBlastRadius,
  evaluateRiskSurfaceGrid,
  extractVerifiableAgentWins,
  formatWinsJsonl,
  planFullCrewAudit,
  parseFindingsFromBoard,
  aggregateCrewReport,
  capAggregateReport,
};
