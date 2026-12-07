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

const path = require('path');
const {
  LANE_SPECS,
  OFFICIAL_HANDLES,
  BUILT_WITH_CREW_BADGE_MD,
  parseBoard,
  planFlashmob,
  slugOk,
} = require('./flashmob');
const { detectRuntimeHarness } = require('./harness');
const {
  assertNoAncestorSymlinks,
  readRegularFileBounded,
} = require('./fs-safe');

const SCHEMA_VERSION = 1;
const MAX_WAVE_SLICES = 8;
const MAX_REPORT_OUTPUT_BYTES = 8192;
const MAX_BOARD_BYTES = 2 * 1024 * 1024;
const MAX_FINDINGS_PER_BOARD = 500;
const MAX_TOTAL_FINDINGS = 1000;

const SEVERITY_ORDER = Object.freeze(['critical', 'high', 'medium', 'low']);
const SEVERITY_RANK = Object.freeze({ critical: 0, high: 1, medium: 2, low: 3 });
const SEVERITY_WEIGHT = Object.freeze({ critical: 25, high: 14, medium: 6, low: 2 });

const LIKELIHOOD_ORDER = Object.freeze(['high', 'medium', 'low']);
const LIKELIHOOD_WEIGHT = Object.freeze({ high: 3, medium: 2, low: 1 });

const IMPACT_ORDER = Object.freeze(['critical', 'high', 'medium', 'low']);
const IMPACT_WEIGHT = Object.freeze({ critical: 4, high: 3, medium: 2, low: 1 });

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

  // Partition deterministically into waves of <= MAX_WAVE_SLICES (8)
  const waves = [];
  for (let offset = 0; offset < allSlices.length; offset += MAX_WAVE_SLICES) {
    const waveIndex = waves.length + 1;
    const waveSlices = allSlices.slice(offset, offset + MAX_WAVE_SLICES);
    const waveName = allSlices.length > MAX_WAVE_SLICES ? `${rawName}-w${waveIndex}` : rawName;
    const plan = planFlashmob({
      name: waveName,
      host,
      slices: waveSlices,
    });
    waves.push({
      wave: waveIndex,
      flashmob: waveName,
      boardPath: plan.boardPath,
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
  if (a.bucket !== b.bucket) return false;
  const titleA = a.title.toLowerCase().trim();
  const titleB = b.title.toLowerCase().trim();
  if (titleA === titleB) return true;

  const locA = a.location.toLowerCase().trim();
  const locB = b.location.toLowerCase().trim();
  const sameNonGenericLoc =
    locA && locB && locA !== 'repository' && (locA === locB || locA.startsWith(`${locB}:`) || locB.startsWith(`${locA}:`));
  const sim = jaccardSimilarity(tokenizeTitle(titleA), tokenizeTitle(titleB));
  if (sameNonGenericLoc && sim >= 0.4) return true;
  if (sim >= 0.72) return true;
  return false;
}

function computeFindingRiskScore(f) {
  const sevW = SEVERITY_WEIGHT[f.severity] || 2;
  const impW = IMPACT_WEIGHT[f.impact] || 2;
  const likW = LIKELIHOOD_WEIGHT[f.likelihood] || 2;
  const corBonus = Math.min((f.sources.length - 1) * 4, 12);
  return Math.round(sevW * 2 + impW * likW * 3 + corBonus);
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

  // Score, sort deterministically, and assign IDs F-01..F-NN
  for (const f of merged) {
    f.sources.sort((a, b) => lexCompare(a.displayName, b.displayName));
    f.corroborated = f.sources.length > 1;
    f.riskScore = computeFindingRiskScore(f);
  }

  merged.sort((a, b) => {
    if (b.riskScore !== a.riskScore) return b.riskScore - a.riskScore;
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

  const title = sanitizeText(
    opts.title || `Crew Executive Audit Report — ${parsedBoards[0].flashmob}`,
    120
  );
  const target = sanitizeText(opts.target || '.', 120);

  return {
    schemaVersion: SCHEMA_VERSION,
    title,
    target,
    generatedAtUtc: new Date().toISOString(),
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
    findings,
    provenanceBadge: BUILT_WITH_CREW_BADGE_MD,
  };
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
    title: f.title,
    location: f.location,
    sources: Array.isArray(f.sources) ? f.sources.map((s) => (typeof s === 'string' ? s : s.displayName)) : [],
    corroborated: Boolean(f.corroborated),
  });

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
  MAX_REPORT_OUTPUT_BYTES,
  EXECUTIVE_BUCKETS,
  ORG_RISK_CATEGORIES,
  FINDING_FORMAT_TEMPLATE,
  planFullCrewAudit,
  parseFindingsFromBoard,
  aggregateCrewReport,
  capAggregateReport,
};
