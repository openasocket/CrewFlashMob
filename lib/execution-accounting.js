'use strict';
/**
 * Zero-dependency Execution Provenance, Solo-Note Detection, Separate Role/
 * Launch/Completion/Verdict Accounting, Headline Score Suppression, and
 * Checkpoint / Wave / Board / Telemetry Reconciliation for CrewFlashMob.
 *
 * Design invariants:
 * - Zero external dependencies; O(N) linear scanning (ReDoS-safe).
 * - NEVER infers independent worker execution from board handles alone.
 * - Counts planned roles, launched workers, completed workers, failed launches,
 *   solo notes, and independent verdicts separately.
 * - Ties each execution record to hostRunId, requested/actual model & effort,
 *   scope, status, and fallbackReason.
 * - Deduplicates records by `(flashmob, handle, hostRunId || status)` so replay
 *   and resume NEVER double-count.
 * - Suppresses headline readiness score when launch or independent verification
 *   evidence is missing, while preserving all open gates.
 */

const crypto = require('node:crypto');

const EXECUTION_LINE_PREFIX = 'EXECUTION';

const VALID_EXECUTION_STATUSES = Object.freeze(
  new Set([
    'planned',
    'pending',
    'launched',
    'completed',
    'failed_launch',
    'blocked_launch',
    'solo_note',
    'turn_cap_hit',
  ])
);

const SOLO_NOTE_PHRASES = Object.freeze([
  'no independent worker',
  'single-reviewer notes',
  'single reviewer notes',
  'direct engineering review by one',
  'solo reviewer notes',
  'solo coordinator notes',
  'without independent worker',
  'not an independent worker',
  'coordinator solo note',
  'single-agent notes',
]);

const VERIFIER_PASS_RE = /\b(APPROVED|PASS|PASSED|LGTM|VERIFIED|ACCEPT|ACCEPTED)\b/i;
const VERIFIER_REJECT_RE = /\b(REJECT|REJECTED|CHANGES_REQUESTED|NEEDS_CHANGES|BLOCKED|FAIL|FAILED)\b/i;

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sanitizeShort(raw, maxLen = 160) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    out += c <= 0x1f || c === 0x7f ? ' ' : s[i];
    if (out.length >= maxLen + 8) break;
  }
  const collapsed = out.split(/\s+/).filter(Boolean).join(' ');
  if (collapsed.length <= maxLen) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxLen - 3))}...`;
}

function normalizeHandle(raw) {
  return String(raw ?? '').trim().toLowerCase();
}

function normalizeScopeList(raw) {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map((s) => sanitizeShort(s, 180)).filter(Boolean))].sort(lexCompare);
  }
  if (typeof raw === 'string' && raw.trim()) {
    return [
      ...new Set(
        raw
          .split(',')
          .map((s) => sanitizeShort(s, 180))
          .filter(Boolean)
      ),
    ].sort(lexCompare);
  }
  return [];
}

function normalizeExecutionStatus(rawStatus) {
  const s = String(rawStatus ?? '').trim().toLowerCase().replace(/-/g, '_');
  if (VALID_EXECUTION_STATUSES.has(s)) return s;
  if (s === 'pass' || s === 'passed' || s === 'done' || s === 'ok' || s === 'success') return 'completed';
  if (s === 'fail' || s === 'failed' || s === 'error') return 'failed_launch';
  if (s === 'blocked') return 'blocked_launch';
  if (s === 'running' || s === 'started') return 'launched';
  if (s === 'solo' || s === 'single_reviewer') return 'solo_note';
  return 'pending';
}

function normalizeVerdict(rawVerdict) {
  const s = String(rawVerdict ?? '').trim().toLowerCase();
  if (!s) return null;
  if (s === 'pass' || s === 'passed' || s === 'approved' || s === 'ok') return 'pass';
  if (s === 'reject' || s === 'rejected' || s === 'fail' || s === 'failed' || s === 'changes_requested') {
    return 'reject';
  }
  return null;
}

/**
 * Compute a deterministic 16-hex SHA-256 digest of a worker's substantive post
 * body so verifier verdicts can be bound to a specific output revision and
 * invalidated automatically if the worker posts a newer revision.
 */
function computeOutputRevisionDigest(body) {
  const normalized = String(body ?? '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n');
  if (!normalized) return null;
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
}

/**
 * Build an immutable, deterministic per-wave assignment identifier keyed by
 * audit ID, plan revision, stage, wave, role kind, and handle. A worker or
 * verifier display handle alone MUST NEVER be treated as unique across waves.
 */
function buildAssignmentId({
  assignmentId = null,
  auditId = null,
  planRevision = 'r1',
  stage = null,
  wave = null,
  flashmob = null,
  boardPath = null,
  handle = '',
  kind = 'worker',
} = {}) {
  if (typeof assignmentId === 'string' && assignmentId.trim()) {
    return sanitizeShort(assignmentId, 160);
  }
  const cleanHandle = normalizeHandle(handle);
  if (!cleanHandle) return '';
  const cleanAudit = sanitizeShort(auditId || flashmob || 'audit', 48)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  const cleanRev = sanitizeShort(planRevision || 'r1', 24)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-');
  const stagePart =
    stage !== undefined && stage !== null && String(stage).trim() !== ''
      ? String(stage).trim().replace(/[^a-z0-9_-]+/gi, '')
      : '0';
  const wavePart =
    wave !== undefined && wave !== null && String(wave).trim() !== ''
      ? String(wave).trim().replace(/[^a-z0-9_-]+/gi, '')
      : flashmob
        ? sanitizeShort(flashmob, 48).toLowerCase().replace(/[^a-z0-9_-]+/g, '-')
        : boardPath
          ? crypto.createHash('sha256').update(String(boardPath), 'utf8').digest('hex').slice(0, 8)
          : '1';
  const kindPart = kind === 'verifier' ? 'verifier' : 'worker';
  return `${cleanAudit}:${cleanRev}:s${stagePart}:w${wavePart}:${kindPart}:${cleanHandle}`;
}

/**
 * Format a structured `EXECUTION | ...` provenance line for board persistence.
 */
function formatExecutionLine(record = {}) {
  const r = record && typeof record === 'object' ? record : {};
  const parts = [EXECUTION_LINE_PREFIX];
  const push = (k, v) => {
    if (v === undefined || v === null || v === '') return;
    const clean = sanitizeShort(String(v).replace(/\|/g, '/'), 120);
    if (clean) parts.push(`${k}=${clean}`);
  };
  push('handle', r.handle);
  push('role', r.role);
  push('assignment_id', r.assignmentId);
  push('audit_id', r.auditId);
  push('plan_revision', r.planRevision);
  push('stage', r.stage);
  push('wave', r.wave);
  push('run_id', r.hostRunId || r.runId);
  push('status', normalizeExecutionStatus(r.status));
  push('requested_model', r.requestedModel);
  push('selected_model', r.selectedModel);
  push('dispatched_model', r.dispatchedModel);
  push('actual_model', r.actualModel);
  push('requested_effort', r.requestedEffort);
  push('selected_effort', r.selectedEffort);
  push('dispatched_effort', r.dispatchedEffort);
  push('actual_effort', r.actualEffort);
  if (Array.isArray(r.scope) && r.scope.length > 0) {
    push('scope', r.scope.slice(0, 8).join(','));
  } else if (typeof r.scope === 'string' && r.scope.trim()) {
    push('scope', r.scope);
  }
  push('output_digest', r.outputDigest);
  push('verified_output_digest', r.verifiedOutputDigest);
  push('fallback_reason', r.fallbackReason);
  if (typeof r.independent === 'boolean') {
    push('independent', r.independent ? 'true' : 'false');
  }
  push('verdict', normalizeVerdict(r.verdict));
  push('verifier_for', r.verifierFor);
  return parts.join(' | ');
}

/**
 * Parse structured `EXECUTION | key=val | ...` lines from a board post body.
 */
function parseExecutionLinesFromBody(postBody, meta = {}) {
  if (typeof postBody !== 'string' || !postBody) return [];
  const records = [];
  const lines = postBody.replace(/\r\n/g, '\n').split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.length < 11) continue;
    if (trimmed.slice(0, 9).toUpperCase() !== EXECUTION_LINE_PREFIX) continue;
    let idx = 9;
    while (idx < trimmed.length && (trimmed[idx] === ' ' || trimmed[idx] === '\t')) idx += 1;
    if (trimmed[idx] !== '|') continue;

    const fields = Object.create(null);
    const parts = trimmed.slice(idx + 1).split('|');
    for (const part of parts) {
      const seg = part.trim();
      if (!seg) continue;
      const eq = seg.indexOf('=');
      if (eq <= 0) continue;
      const k = seg.slice(0, eq).trim().toLowerCase().replace(/-/g, '_');
      const v = seg.slice(eq + 1).trim();
      if (k && v) fields[k] = v;
    }

    const handle = normalizeHandle(fields.handle || meta.from || meta.handle || '');
    if (!handle) continue;
    const hostRunId = sanitizeShort(fields.run_id || fields.host_run_id || fields.thread_id || '', 96) || null;
    const status = normalizeExecutionStatus(fields.status || (hostRunId ? 'completed' : 'pending'));
    const independentRaw = typeof fields.independent === 'string' ? fields.independent.trim().toLowerCase() : '';
    const independent =
      independentRaw === 'false' || independentRaw === '0' || status === 'solo_note'
        ? false
        : independentRaw === 'true' || independentRaw === '1'
          ? Boolean(hostRunId)
          : Boolean(hostRunId) && status !== 'solo_note' && status !== 'failed_launch' && status !== 'blocked_launch';

    records.push({
      flashmob: sanitizeShort(meta.flashmob || fields.flashmob || '', 64) || null,
      boardPath: sanitizeShort(meta.boardPath || fields.board_path || '', 180) || null,
      assignmentId: sanitizeShort(fields.assignment_id || meta.assignmentId || '', 160) || null,
      auditId: sanitizeShort(fields.audit_id || meta.auditId || '', 64) || null,
      planRevision: sanitizeShort(fields.plan_revision || meta.planRevision || '', 32) || null,
      stage: fields.stage !== undefined ? sanitizeShort(fields.stage, 16) : (meta.stage ?? null),
      wave: fields.wave !== undefined ? sanitizeShort(fields.wave, 16) : (meta.wave ?? null),
      handle,
      role: sanitizeShort(fields.role || meta.role || '', 32).toLowerCase() || null,
      personaId: sanitizeShort(fields.persona || fields.persona_id || meta.personaId || '', 32).toLowerCase() || null,
      hostRunId,
      requestedModel: sanitizeShort(fields.requested_model || fields.model || '', 64) || null,
      selectedModel: sanitizeShort(fields.selected_model || '', 64) || null,
      dispatchedModel: sanitizeShort(fields.dispatched_model || '', 64) || null,
      requestedEffort: sanitizeShort(fields.requested_effort || fields.effort || '', 32).toLowerCase() || null,
      selectedEffort: sanitizeShort(fields.selected_effort || '', 32).toLowerCase() || null,
      dispatchedEffort: sanitizeShort(fields.dispatched_effort || '', 32).toLowerCase() || null,
      actualModel: sanitizeShort(fields.actual_model || '', 64) || null,
      actualEffort: sanitizeShort(fields.actual_effort || '', 32).toLowerCase() || null,
      scope: normalizeScopeList(fields.scope || ''),
      outputDigest: sanitizeShort(fields.output_digest || '', 64) || null,
      verifiedOutputDigest: sanitizeShort(fields.verified_output_digest || '', 64) || null,
      status,
      fallbackReason: sanitizeShort(fields.fallback_reason || '', 120) || null,
      verdict: normalizeVerdict(fields.verdict || ''),
      verifierFor: normalizeHandle(fields.verifier_for || fields.checks || '') || null,
      independent,
      postNumber: Number.isInteger(meta.postNumber) ? meta.postNumber : null,
      source: 'board_execution_line',
    });
  }
  return records;
}

/**
 * Return true when a post body explicitly discloses single-reviewer / solo
 * notes without an independent worker run.
 */
function isSoloNoteBody(postBody) {
  if (typeof postBody !== 'string' || !postBody) return false;
  const execLines = parseExecutionLinesFromBody(postBody);
  if (
    execLines.some(
      (r) =>
        r.status === 'solo_note' ||
        (r.independent === false && r.status !== 'failed_launch' && r.status !== 'blocked_launch')
    )
  ) {
    return true;
  }
  const lower = postBody.toLowerCase();
  for (const phrase of SOLO_NOTE_PHRASES) {
    if (lower.includes(phrase)) return true;
  }
  return false;
}

function isFailedLaunchBody(postBody) {
  if (typeof postBody !== 'string' || !postBody) return false;
  const execLines = parseExecutionLinesFromBody(postBody);
  return execLines.some((r) => r.status === 'failed_launch' || r.status === 'blocked_launch');
}

function extractPlannedMembersFromPlan(plan) {
  const members = [];
  const seen = new Set();
  const auditId = (plan && (plan.auditId || plan.name || plan.flashmob)) || null;
  const planRevision = (plan && (plan.planRevision || plan.planVersion || 'r1')) || 'r1';
  const pushMember = (m, ctx = {}) => {
    if (!m || typeof m !== 'object') return;
    if (m.kind === 'monitor' || m.handle === 'monitor') return;
    const handle = normalizeHandle(m.handle);
    if (!handle) return;
    const flashmob = ctx.flashmob || null;
    const kind = m.kind === 'verifier' ? 'verifier' : 'worker';
    const assignmentId = buildAssignmentId({
      assignmentId: m.assignmentId || null,
      auditId: ctx.auditId || auditId || flashmob,
      planRevision: ctx.planRevision || planRevision,
      stage: ctx.stage ?? m.stage ?? null,
      wave: ctx.wave ?? m.wave ?? null,
      flashmob,
      boardPath: ctx.boardPath || m.boardPath || null,
      handle,
      kind,
    });
    const key = assignmentId || `${flashmob || ''}:${ctx.wave ?? ''}:${handle}`;
    if (seen.has(key)) return;
    seen.add(key);
    members.push({
      assignmentId,
      auditId: ctx.auditId || auditId || flashmob || null,
      planRevision: ctx.planRevision || planRevision,
      stage: ctx.stage ?? m.stage ?? null,
      wave: ctx.wave ?? m.wave ?? null,
      boardPath: ctx.boardPath || m.boardPath || null,
      flashmob,
      handle,
      kind,
      personaId: normalizeHandle(m.basisPersona || m.personaId || ''),
      role: sanitizeShort(m.role || m.kind || '', 32).toLowerCase(),
      owns: normalizeScopeList(m.owns),
      checks: Array.isArray(m.checks) ? m.checks.map(normalizeHandle).filter(Boolean) : [],
      requestedModel:
        (m.executionPolicy && m.executionPolicy.requested && m.executionPolicy.requested.model) || null,
      requestedEffort:
        (m.executionPolicy && m.executionPolicy.requested && m.executionPolicy.requested.effort) || null,
    });
  };

  if (!plan || typeof plan !== 'object') return members;
  if (Array.isArray(plan.members)) {
    for (const m of plan.members) {
      pushMember(m, {
        flashmob: plan.name || plan.flashmob || null,
        boardPath: plan.boardPath || null,
        wave: 1,
        stage: plan.stage ?? 0,
      });
    }
  }
  const waveList = Array.isArray(plan.waves)
    ? plan.waves
    : plan.stage1 && Array.isArray(plan.stage1.waves)
      ? plan.stage1.waves
      : [];
  for (let idx = 0; idx < waveList.length; idx += 1) {
    const w = waveList[idx];
    const slug = (w && (w.flashmob || (w.plan && w.plan.name))) || plan.name || null;
    const list = (w && Array.isArray(w.members) && w.members) || (w && w.plan && Array.isArray(w.plan.members) && w.plan.members) || [];
    for (const m of list) {
      pushMember(m, {
        flashmob: slug,
        boardPath: (w && w.boardPath) || null,
        wave: (w && w.wave) ?? idx + 1,
        stage: (w && w.stage) ?? 0,
      });
    }
  }
  return members;
}

function extractRosterMembersFromBoards(parsedBoards) {
  const members = [];
  const seen = new Set();
  for (const b of Array.isArray(parsedBoards) ? parsedBoards : []) {
    if (!b || !Array.isArray(b.posts)) continue;
    const flashmob = b.flashmob || null;
    const post1 = b.posts.find((p) => p && p.number === 1);
    if (!post1 || typeof post1.body !== 'string') continue;
    const rosterLine = post1.body.split('\n')[0] || '';
    if (!rosterLine.startsWith('Roster:')) continue;
    const tokens = rosterLine.slice('Roster:'.length).trim().split(/\s+/).filter(Boolean);

    // Inspect coordinator briefs to discover `Check these workers:` for verifiers
    const checksByHandle = new Map();
    for (const post of b.posts) {
      if (!post || post.from !== 'coordinator' || !post.to || post.to === 'all') continue;
      const m = /^Check these workers:\s*(.+)$/im.exec(String(post.body || ''));
      if (m) {
        const checked = m[1]
          .split(',')
          .map((s) => normalizeHandle(s))
          .filter(Boolean);
        checksByHandle.set(normalizeHandle(post.to), checked);
      }
    }

    for (let i = 0; i + 1 < tokens.length; i += 2) {
      if (!tokens[i].startsWith('@')) continue;
      const handle = normalizeHandle(tokens[i].slice(1));
      const role = sanitizeShort(tokens[i + 1], 32).toLowerCase();
      if (!handle || handle === 'monitor' || role === 'monitor') continue;
      const key = `${flashmob || ''}:${handle}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const checks = checksByHandle.get(handle) || [];
      const isVerifier =
        checks.length > 0 ||
        role === 'review' ||
        role === 'verify' ||
        role === 'triage' ||
        /-(reviewer|verifier|auditor|postmortem|triage|redteam)$/.test(handle);
      members.push({
        flashmob,
        handle,
        kind: isVerifier ? 'verifier' : 'worker',
        personaId: handle.split('-')[0] || handle,
        role,
        owns: [],
        checks,
        requestedModel: null,
        requestedEffort: null,
      });
    }
  }
  return members;
}

function normalizeExternalExecutionRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const handle = normalizeHandle(raw.handle || raw.worker || raw.agent || '');
  if (!handle) return null;
  const hostRunId = sanitizeShort(raw.hostRunId || raw.runId || raw.threadId || '', 96) || null;
  const status = normalizeExecutionStatus(raw.status || (hostRunId ? 'completed' : 'pending'));
  const independent =
    typeof raw.independent === 'boolean'
      ? raw.independent && Boolean(hostRunId) && status !== 'solo_note' && status !== 'failed_launch' && status !== 'blocked_launch'
      : Boolean(hostRunId) && status !== 'solo_note' && status !== 'failed_launch' && status !== 'blocked_launch';

  return {
    flashmob: sanitizeShort(raw.flashmob || raw.wave || '', 64) || null,
    boardPath: sanitizeShort(raw.boardPath || '', 180) || null,
    assignmentId: sanitizeShort(raw.assignmentId || raw.assignment_id || '', 160) || null,
    auditId: sanitizeShort(raw.auditId || raw.audit_id || '', 64) || null,
    planRevision: sanitizeShort(raw.planRevision || raw.plan_revision || '', 32) || null,
    stage: raw.stage ?? null,
    wave: raw.wave ?? null,
    handle,
    role: sanitizeShort(raw.role || raw.kind || '', 32).toLowerCase() || null,
    personaId: normalizeHandle(raw.personaId || raw.persona || handle.split('-')[0] || '') || null,
    hostRunId,
    requestedModel: sanitizeShort(raw.requestedModel || raw.model || '', 64) || null,
    selectedModel: sanitizeShort(raw.selectedModel || '', 64) || null,
    dispatchedModel: sanitizeShort(raw.dispatchedModel || '', 64) || null,
    requestedEffort: sanitizeShort(raw.requestedEffort || raw.effort || '', 32).toLowerCase() || null,
    selectedEffort: sanitizeShort(raw.selectedEffort || '', 32).toLowerCase() || null,
    dispatchedEffort: sanitizeShort(raw.dispatchedEffort || '', 32).toLowerCase() || null,
    actualModel: sanitizeShort(raw.actualModel || '', 64) || null,
    actualEffort: sanitizeShort(raw.actualEffort || '', 32).toLowerCase() || null,
    scope: normalizeScopeList(raw.scope || raw.owns),
    outputDigest: sanitizeShort(raw.outputDigest || raw.output_digest || '', 64) || null,
    verifiedOutputDigest: sanitizeShort(raw.verifiedOutputDigest || raw.verified_output_digest || '', 64) || null,
    status,
    fallbackReason: sanitizeShort(raw.fallbackReason || '', 120) || null,
    verdict: normalizeVerdict(raw.verdict || ''),
    verifierFor: normalizeHandle(raw.verifierFor || raw.slice || '') || null,
    independent,
    postNumber: Number.isInteger(raw.postNumber) ? raw.postNumber : null,
    source: raw.source || 'execution_record',
  };
}

/**
 * Compute canonical execution accounting across plan, boards, structured
 * execution records, board audits, checkpoint, and telemetry without double
 * counting or inferring execution from handles alone.
 */
function computeExecutionAccounting({
  plan = null,
  boards = [],
  executionRecords = [],
  boardAudits = [],
  checkpoint = null,
  telemetrySummary = null,
  requireVerificationEvidence = false,
} = {}) {
  const plannedMembers = extractPlannedMembersFromPlan(plan);
  const rosterMembers = extractRosterMembersFromBoards(boards);
  const effectivePlanned = plannedMembers.length > 0 ? plannedMembers : rosterMembers;

  const memberByAssignmentId = new Map();
  const memberByKey = new Map();
  const memberByHandle = new Map();
  const plannedWaveSlugs = new Set();
  const requiredCheckedSlices = new Set();
  for (const m of effectivePlanned) {
    if (m.assignmentId) memberByAssignmentId.set(m.assignmentId, m);
    memberByKey.set(`${m.flashmob || ''}:${m.handle}`, m);
    if (!memberByHandle.has(m.handle)) memberByHandle.set(m.handle, m);
    if (m.flashmob) plannedWaveSlugs.add(m.flashmob);
    if (m.kind === 'verifier' && Array.isArray(m.checks)) {
      for (const target of m.checks) {
        if (target && target !== m.handle) {
          requiredCheckedSlices.add(`${m.flashmob || '*'}:${target}`);
        }
      }
    }
  }

  const plannedWorkerRoles = effectivePlanned.filter((m) => m.kind === 'worker').length;
  const plannedVerifierRoles = effectivePlanned.filter((m) => m.kind === 'verifier').length;
  const plannedRoles = effectivePlanned.length;
  const requiredVerifierVerdicts = Math.max(plannedVerifierRoles, requiredCheckedSlices.size);

  // Deduplicated execution records map: key = (assignmentId || flashmob:handle, hostRunId || status)
  const recordMap = new Map();
  const statusPrecedence = {
    pending: 0,
    planned: 0,
    solo_note: 1,
    failed_launch: 2,
    blocked_launch: 2,
    turn_cap_hit: 3,
    launched: 4,
    completed: 5,
  };

  const upsertRecord = (rec) => {
    if (!rec || !rec.handle) return;
    let memberMeta = null;
    let assignmentMismatch = false;
    if (rec.assignmentId) {
      if (memberByAssignmentId.size > 0) {
        memberMeta = memberByAssignmentId.get(rec.assignmentId) || null;
        if (!memberMeta) {
          assignmentMismatch = true;
        }
      } else {
        memberMeta =
          memberByKey.get(`${rec.flashmob || ''}:${rec.handle}`) ||
          memberByHandle.get(rec.handle) ||
          null;
      }
    } else {
      memberMeta =
        memberByKey.get(`${rec.flashmob || ''}:${rec.handle}`) ||
        memberByHandle.get(rec.handle) ||
        null;
    }
    const enriched = {
      flashmob: rec.flashmob || (memberMeta && memberMeta.flashmob) || null,
      boardPath: rec.boardPath || (memberMeta && memberMeta.boardPath) || null,
      assignmentId: rec.assignmentId || (memberMeta && memberMeta.assignmentId) || null,
      assignmentMismatch,
      auditId: rec.auditId || (memberMeta && memberMeta.auditId) || null,
      planRevision: rec.planRevision || (memberMeta && memberMeta.planRevision) || null,
      stage: rec.stage ?? (memberMeta ? memberMeta.stage : null),
      wave: rec.wave ?? (memberMeta ? memberMeta.wave : null),
      handle: rec.handle,
      role: rec.role || (memberMeta ? memberMeta.kind : 'worker'),
      personaId: rec.personaId || (memberMeta && memberMeta.personaId) || rec.handle.split('-')[0],
      hostRunId: rec.hostRunId || null,
      requestedModel: rec.requestedModel || (memberMeta && memberMeta.requestedModel) || null,
      selectedModel: rec.selectedModel || null,
      dispatchedModel: rec.dispatchedModel || null,
      requestedEffort: rec.requestedEffort || (memberMeta && memberMeta.requestedEffort) || null,
      selectedEffort: rec.selectedEffort || null,
      dispatchedEffort: rec.dispatchedEffort || null,
      actualModel: rec.actualModel || null,
      actualEffort: rec.actualEffort || null,
      scope: rec.scope && rec.scope.length > 0 ? rec.scope : (memberMeta && memberMeta.owns) || [],
      outputDigest: rec.outputDigest || null,
      verifiedOutputDigest: rec.verifiedOutputDigest || null,
      status: rec.status,
      fallbackReason: rec.fallbackReason || null,
      verdict: rec.verdict || null,
      verifierFor: rec.verifierFor || null,
      independent: Boolean(rec.independent),
      postNumber: rec.postNumber ?? null,
      source: rec.source || 'execution_record',
    };
    const identityKey = enriched.assignmentId || `${enriched.flashmob || '*'}:${enriched.handle}`;
    const targetPart = enriched.verifierFor ? `:${enriched.verifierFor}` : '';
    const dedupeKey = `${identityKey}:${enriched.hostRunId || enriched.status}${targetPart}`;
    const prev = recordMap.get(dedupeKey);
    if (!prev) {
      recordMap.set(dedupeKey, enriched);
      return;
    }
    // Merge deterministically without double-counting
    const prevRank = statusPrecedence[prev.status] ?? 0;
    const nextRank = statusPrecedence[enriched.status] ?? 0;
    recordMap.set(dedupeKey, {
      ...prev,
      ...enriched,
      assignmentMismatch: Boolean(prev.assignmentMismatch && enriched.assignmentMismatch),
      status: nextRank >= prevRank ? enriched.status : prev.status,
      selectedModel: enriched.selectedModel || prev.selectedModel,
      selectedEffort: enriched.selectedEffort || prev.selectedEffort,
      dispatchedModel: enriched.dispatchedModel || prev.dispatchedModel,
      dispatchedEffort: enriched.dispatchedEffort || prev.dispatchedEffort,
      actualModel: enriched.actualModel || prev.actualModel,
      actualEffort: enriched.actualEffort || prev.actualEffort,
      requestedModel: enriched.requestedModel || prev.requestedModel,
      requestedEffort: enriched.requestedEffort || prev.requestedEffort,
      outputDigest: enriched.outputDigest || prev.outputDigest,
      verifiedOutputDigest: enriched.verifiedOutputDigest || prev.verifiedOutputDigest,
      fallbackReason: enriched.fallbackReason || prev.fallbackReason,
      verdict: enriched.verdict || prev.verdict,
      verifierFor: enriched.verifierFor || prev.verifierFor,
      independent: enriched.independent || prev.independent,
      postNumber:
        Number.isInteger(enriched.postNumber) && Number.isInteger(prev.postNumber)
          ? Math.max(enriched.postNumber, prev.postNumber)
          : (enriched.postNumber ?? prev.postNumber ?? null),
      scope: enriched.scope.length > 0 ? enriched.scope : prev.scope,
    });
  };

  for (const raw of Array.isArray(executionRecords) ? executionRecords : []) {
    const norm = normalizeExternalExecutionRecord(raw);
    if (norm) upsertRecord(norm);
  }

  const attributedHandlesSet = new Set();
  const soloNoteHandlesSet = new Set();
  const handleOnlyWorkerPostsSet = new Set();
  const verifierPostsByHandle = new Map();
  const latestWorkerPostBySlot = new Map(); // flashmob:handle -> { postNumber, outputDigest }
  const observedBoardFlashmobs = new Set();

  for (const b of Array.isArray(boards) ? boards : []) {
    if (!b || !Array.isArray(b.posts)) continue;
    const flashmob = b.flashmob || null;
    if (flashmob) observedBoardFlashmobs.add(flashmob);
    for (const post of b.posts) {
      if (!post || !post.from || post.from === 'coordinator') continue;
      const handle = normalizeHandle(post.from);
      if (!handle || handle === 'monitor') continue;
      attributedHandlesSet.add(handle);

      const body = String(post.body || '');
      const computedDigest = computeOutputRevisionDigest(body);
      const execLines = parseExecutionLinesFromBody(body, {
        flashmob,
        from: handle,
        postNumber: post.number,
      });
      for (const rec of execLines) {
        if (!rec.outputDigest && computedDigest && rec.role !== 'verifier') {
          rec.outputDigest = computedDigest;
        }
        upsertRecord(rec);
      }

      const memberMeta =
        memberByKey.get(`${flashmob || ''}:${handle}`) ||
        memberByHandle.get(handle) ||
        null;
      const isVerifier = memberMeta ? memberMeta.kind === 'verifier' : /-(reviewer|verifier|auditor|postmortem|triage|redteam)$/.test(handle);

      if (isSoloNoteBody(body)) {
        soloNoteHandlesSet.add(handle);
        if (!execLines.some((r) => r.status === 'solo_note')) {
          upsertRecord({
            flashmob,
            handle,
            role: 'solo_note',
            personaId: (memberMeta && memberMeta.personaId) || handle.split('-')[0],
            hostRunId: null,
            status: 'solo_note',
            independent: false,
            postNumber: post.number,
            source: 'board_solo_note',
          });
        }
        continue;
      }

      if (isVerifier) {
        const list = verifierPostsByHandle.get(`${flashmob || '*'}:${handle}`) || [];
        list.push({ post, flashmob, handle, memberMeta, execLines });
        verifierPostsByHandle.set(`${flashmob || '*'}:${handle}`, list);
      } else {
        const slotKey = `${flashmob || '*'}:${handle}`;
        const explicitDigest = (execLines.find((e) => e.outputDigest) || {}).outputDigest || computedDigest;
        const prevPost = latestWorkerPostBySlot.get(slotKey);
        if (!prevPost || post.number >= prevPost.postNumber) {
          latestWorkerPostBySlot.set(slotKey, {
            postNumber: post.number,
            outputDigest: explicitDigest || null,
          });
        }
        if (execLines.length === 0) {
          handleOnlyWorkerPostsSet.add(slotKey);
        }
      }
    }
  }

  const records = [...recordMap.values()].sort(
    (a, b) =>
      lexCompare(a.flashmob || '', b.flashmob || '') ||
      lexCompare(a.assignmentId || '', b.assignmentId || '') ||
      lexCompare(a.handle, b.handle) ||
      lexCompare(a.hostRunId || '', b.hostRunId || '')
  );

  // Separate counts — NEVER infer launched/completed workers from handles alone!
  const plannedWorkerSlotKeys = new Set();
  for (const m of effectivePlanned) {
    if (m.kind === 'worker') {
      plannedWorkerSlotKeys.add(m.assignmentId || `${m.flashmob || '*'}:${m.handle}`);
    }
  }
  const launchedWorkerKeys = new Set();
  const completedWorkerKeys = new Set();
  const failedLaunchKeys = new Set();
  const workerRunIdsBySlot = new Map();
  const workerDigestBySlot = new Map();

  for (const r of records) {
    if (r.assignmentMismatch) continue;
    const slotKey = r.assignmentId || `${r.flashmob || '*'}:${r.handle}`;
    const waveHandleKey = `${r.flashmob || '*'}:${r.handle}`;
    const memberMeta =
      (r.assignmentId && memberByAssignmentId.get(r.assignmentId)) ||
      (!r.assignmentId && (memberByKey.get(`${r.flashmob || ''}:${r.handle}`) || memberByHandle.get(r.handle))) ||
      null;
    const isVerifier = r.role === 'verifier' || (memberMeta && memberMeta.kind === 'verifier');
    if (r.status === 'failed_launch' || r.status === 'blocked_launch') {
      failedLaunchKeys.add(slotKey);
      continue;
    }
    if (r.status === 'solo_note') {
      soloNoteHandlesSet.add(r.handle);
      continue;
    }
    if (!isVerifier && r.hostRunId && r.independent) {
      if (plannedWorkerSlotKeys.size > 0 && !plannedWorkerSlotKeys.has(slotKey)) {
        continue;
      }
      if (r.status === 'launched' || r.status === 'completed' || r.status === 'turn_cap_hit') {
        launchedWorkerKeys.add(slotKey);
        if (!workerRunIdsBySlot.has(waveHandleKey)) workerRunIdsBySlot.set(waveHandleKey, new Set());
        workerRunIdsBySlot.get(waveHandleKey).add(r.hostRunId);
        if (r.outputDigest) {
          workerDigestBySlot.set(waveHandleKey, r.outputDigest);
        }
      }
      if (r.status === 'completed') {
        completedWorkerKeys.add(slotKey);
      }
    }
  }

  // Independent verdicts: affirmative ('pass'), completed, non-self verifier, non-solo-note,
  // matching planned assignment & required target, distinct hostRunId from worker,
  // and NOT invalidated by a newer worker output revision.
  const audits = Array.isArray(boardAudits) ? boardAudits.filter(Boolean) : [];
  const hasExplicitExecutionContext =
    Boolean(requireVerificationEvidence) ||
    (Array.isArray(executionRecords) && executionRecords.length > 0) ||
    Boolean(plan) ||
    Boolean(checkpoint) ||
    audits.length > 0;
  const anyExplicitExecutionRecords = records.some((r) => r.hostRunId);
  const isTargetRequiredByPlan = (flashmob, targetHandle) => {
    if (requiredCheckedSlices.size === 0) return true;
    return (
      requiredCheckedSlices.has(`${flashmob || '*'}:${targetHandle}`) ||
      requiredCheckedSlices.has(`*:${targetHandle}`)
    );
  };

  const independentVerifiedSlices = new Set();
  const rejectedVerifications = [];
  const candidateInvalidations = [];

  for (const r of records) {
    if (r.assignmentMismatch) continue;
    if (!r.verdict) continue;
    if (r.status !== 'completed') continue;
    const memberMeta =
      (r.assignmentId && memberByAssignmentId.get(r.assignmentId)) ||
      (!r.assignmentId && (memberByKey.get(`${r.flashmob || ''}:${r.handle}`) || memberByHandle.get(r.handle))) ||
      null;
    const targetSlice = r.verifierFor || null;
    if (!targetSlice || targetSlice === r.handle) continue;
    if (!isTargetRequiredByPlan(r.flashmob, targetSlice)) continue;
    if (memberMeta && Array.isArray(memberMeta.checks) && memberMeta.checks.length > 0 && !memberMeta.checks.includes(targetSlice)) {
      continue;
    }
    const targetKey = `${r.flashmob || '*'}:${targetSlice}`;
    const workerRunIds = workerRunIdsBySlot.get(targetKey) || null;
    if (!r.hostRunId) continue;
    if (workerRunIds && workerRunIds.has(r.hostRunId)) continue; // Same run cannot self-verify
    if (!r.independent) continue;
    if (r.verdict === 'reject') {
      rejectedVerifications.push({
        flashmob: r.flashmob || null,
        verifier: r.handle,
        verifierFor: targetSlice,
        hostRunId: r.hostRunId,
        postNumber: r.postNumber ?? null,
      });
      continue;
    }
    if (r.verdict !== 'pass') continue;

    const latestWorkerPost = latestWorkerPostBySlot.get(targetKey) || null;
    const latestDigest = (latestWorkerPost && latestWorkerPost.outputDigest) || workerDigestBySlot.get(targetKey) || null;
    const digestStale = Boolean(r.verifiedOutputDigest && latestDigest && r.verifiedOutputDigest !== latestDigest);
    const postStale = Boolean(
      latestWorkerPost && Number.isInteger(r.postNumber) && latestWorkerPost.postNumber > r.postNumber
    );
    if (digestStale || postStale) {
      candidateInvalidations.push({
        flashmob: r.flashmob || null,
        verifier: r.handle,
        verifierFor: targetSlice,
        reason: digestStale ? 'worker_output_digest_mismatch' : 'worker_revision_changed_after_verification',
        verifiedOutputDigest: r.verifiedOutputDigest || null,
        latestOutputDigest: latestDigest,
        postNumber: r.postNumber ?? null,
      });
      continue;
    }
    independentVerifiedSlices.add(targetKey);
  }

  // Board-text fallback for verifier posts ONLY when the post does NOT use explicit per-target
  // EXECUTION receipts (so dropping a per-target receipt cannot be papered over by bare APPROVED text).
  for (const list of verifierPostsByHandle.values()) {
    for (const item of list) {
      const body = String(item.post.body || '');
      if (isSoloNoteBody(body)) continue;
      const isAffirmativePass = VERIFIER_PASS_RE.test(body) && !VERIFIER_REJECT_RE.test(body);
      if (!isAffirmativePass) continue;

      const postExecLines = Array.isArray(item.execLines) ? item.execLines : [];
      // Strict per-target mode: when explicit `verifier_for=` receipts exist on this post,
      // ONLY those explicit per-target receipts (already evaluated above) may satisfy targets.
      if (postExecLines.some((e) => Boolean(e.verifierFor))) {
        continue;
      }

      const checkedTargets =
        item.memberMeta && Array.isArray(item.memberMeta.checks) && item.memberMeta.checks.length > 0
          ? item.memberMeta.checks
          : item.post.to && item.post.to !== 'coordinator' && item.post.to !== 'all'
            ? [normalizeHandle(item.post.to)]
            : [];
      const validPostExec =
        postExecLines.find(
          (e) =>
            e.status === 'completed' &&
            e.independent &&
            Boolean(e.hostRunId) &&
            e.verdict !== 'reject' &&
            (!e.assignmentId || memberByAssignmentId.size === 0 || memberByAssignmentId.has(e.assignmentId))
        ) || null;

      // If this post has structured EXECUTION lines (none valid/completed) OR we are in explicit execution context
      // without a valid completed receipt, never fall back to bare APPROVED text.
      if (postExecLines.length > 0 && !validPostExec) continue;
      if (postExecLines.length === 0 && (hasExplicitExecutionContext || anyExplicitExecutionRecords)) continue;

      for (const slice of checkedTargets) {
        if (!slice || slice === item.handle) continue; // Never self-review
        if (!isTargetRequiredByPlan(item.flashmob, slice)) continue;
        const targetKey = `${item.flashmob || '*'}:${slice}`;
        const workerRunIds = workerRunIdsBySlot.get(targetKey) || null;
        if (validPostExec && validPostExec.hostRunId && workerRunIds && workerRunIds.has(validPostExec.hostRunId)) {
          continue;
        }
        const latestWorkerPost = latestWorkerPostBySlot.get(targetKey) || null;
        const latestDigest = (latestWorkerPost && latestWorkerPost.outputDigest) || workerDigestBySlot.get(targetKey) || null;
        const digestStale = Boolean(
          validPostExec &&
            validPostExec.verifiedOutputDigest &&
            latestDigest &&
            validPostExec.verifiedOutputDigest !== latestDigest
        );
        const postStale = Boolean(
          latestWorkerPost && Number.isInteger(item.post.number) && latestWorkerPost.postNumber > item.post.number
        );
        if (digestStale || postStale) {
          candidateInvalidations.push({
            flashmob: item.flashmob || null,
            verifier: item.handle,
            verifierFor: slice,
            reason: digestStale ? 'worker_output_digest_mismatch' : 'worker_revision_changed_after_verification',
            verifiedOutputDigest: (validPostExec && validPostExec.verifiedOutputDigest) || null,
            latestOutputDigest: latestDigest,
            postNumber: item.post.number ?? null,
          });
          continue;
        }
        independentVerifiedSlices.add(targetKey);
      }
    }
  }

  // Distinguish unresolved invalidations (which still block sign-off) from historical invalidations
  // that were superseded by a newer valid independent approval of the current revision.
  const seenInvKeys = new Set();
  const invalidatedVerifications = [];
  const historicalInvalidatedVerifications = [];
  for (const inv of candidateInvalidations) {
    const dedupeInvKey = `${inv.flashmob || '*'}|${inv.verifier}|${inv.verifierFor}|${inv.reason}|${inv.postNumber ?? ''}|${inv.verifiedOutputDigest || ''}`;
    if (seenInvKeys.has(dedupeInvKey)) continue;
    seenInvKeys.add(dedupeInvKey);
    const targetKey = `${inv.flashmob || '*'}:${inv.verifierFor}`;
    if (independentVerifiedSlices.has(targetKey)) {
      historicalInvalidatedVerifications.push({ ...inv, resolved: true });
    } else {
      invalidatedVerifications.push(inv);
    }
  }

  // Check board audits for open gates
  let openVerifierGates = 0;
  let missingVerifiersTotal = 0;
  for (const a of audits) {
    if (a.gates && a.gates.verified1to4 === false) openVerifierGates += 1;
    if (Array.isArray(a.missingVerifiers)) missingVerifiersTotal += a.missingVerifiers.length;
  }

  const launchedWorkers = launchedWorkerKeys.size;
  const completedWorkers = completedWorkerKeys.size;
  const failedLaunches = failedLaunchKeys.size;
  const soloNotes = soloNoteHandlesSet.size;
  const independentVerdicts = independentVerifiedSlices.size;
  const missingWorkerCompletions = Math.max(0, plannedWorkerRoles - completedWorkers);
  const missingVerifierVerdicts = Math.max(0, requiredVerifierVerdicts - independentVerdicts);
  const unverifiedHandlePosts = [...handleOnlyWorkerPostsSet]
    .filter((k) => !launchedWorkerKeys.has(k) && !failedLaunchKeys.has(k))
    .sort(lexCompare);

  // Check checkpoint completion state
  const cpPendingAssignments =
    checkpoint && typeof checkpoint === 'object'
      ? (Array.isArray(checkpoint.pendingAssignmentIds)
          ? checkpoint.pendingAssignmentIds.length
          : Array.isArray(checkpoint.pendingAssignments)
            ? checkpoint.pendingAssignments.length
            : Array.isArray(checkpoint.pendingHandles)
              ? checkpoint.pendingHandles.length
              : 0) +
        (Array.isArray(checkpoint.partialAssignmentIds)
          ? checkpoint.partialAssignmentIds.length
          : Array.isArray(checkpoint.partialAssignments)
            ? checkpoint.partialAssignments.length
            : Array.isArray(checkpoint.partialHandles)
              ? checkpoint.partialHandles.length
              : 0)
      : 0;
  const checkpointIncomplete = Boolean(
    checkpoint &&
      typeof checkpoint === 'object' &&
      (cpPendingAssignments > 0 || (typeof checkpoint.status === 'string' && checkpoint.status !== 'completed'))
  );

  // Scope binding check: when both a multi-wave/named plan and boards are provided,
  // verify the supplied boards cover the planned wave identities (reject unrelated narrower boards).
  const missingPlannedWaveSlugs =
    plan && plannedWaveSlugs.size > 0 && observedBoardFlashmobs.size > 0
      ? [...plannedWaveSlugs].filter((slug) => !observedBoardFlashmobs.has(slug)).sort(lexCompare)
      : [];
  const planScopeMismatch = missingPlannedWaveSlugs.length > 0;

  // Cross-surface reconciliation (checkpoint, wave/board audits, boards, telemetry)
  const discrepancies = [];
  if (checkpoint && typeof checkpoint === 'object') {
    const cpCompleted = Array.isArray(checkpoint.completedAssignmentIds)
      ? checkpoint.completedAssignmentIds.length
      : Array.isArray(checkpoint.completedHandles)
        ? checkpoint.completedHandles.length
        : 0;
    const cpPending = cpPendingAssignments;
    if (cpCompleted > completedWorkers + independentVerdicts && (soloNotes > 0 || records.some((r) => r.hostRunId))) {
      discrepancies.push({
        code: 'CHECKPOINT_COMPLETED_EXCEEDS_VERIFIED_WORKERS',
        checkpointCompleted: cpCompleted,
        completedWorkers,
        independentVerdicts,
        message: `Checkpoint reports ${cpCompleted} completed assignment(s) but only ${completedWorkers + independentVerdicts} have verified independent completion.`,
      });
    }
    if (cpPending === plannedRoles && attributedHandlesSet.size > 0 && soloNotes > 0) {
      discrepancies.push({
        code: 'CHECKPOINT_PENDING_WHILE_SOLO_NOTES_POSTED',
        checkpointPending: cpPending,
        soloNotes,
        message: `Checkpoint still lists ${cpPending} pending slot(s) while ${soloNotes} solo-reviewer note(s) were posted under worker handles.`,
      });
    }
    if (checkpoint.status === 'completed' && (missingWorkerCompletions > 0 || missingVerifierVerdicts > 0)) {
      discrepancies.push({
        code: 'CHECKPOINT_COMPLETED_WITH_MISSING_ASSIGNMENTS',
        missingWorkerCompletions,
        missingVerifierVerdicts,
        message: `Checkpoint status is "completed" while ${missingWorkerCompletions} worker(s) and ${missingVerifierVerdicts} verifier verdict(s) are still missing.`,
      });
    }
  }
  if (telemetrySummary && typeof telemetrySummary === 'object') {
    const telModelRuns = Number(telemetrySummary.modelRunsRecorded ?? telemetrySummary.modelRuns ?? NaN);
    if (Number.isFinite(telModelRuns) && telModelRuns > launchedWorkers && (soloNotes > 0 || failedLaunches > 0 || records.some((r) => r.hostRunId))) {
      discrepancies.push({
        code: 'TELEMETRY_EXCEEDS_LAUNCHED_WORKERS',
        telemetryModelRuns: telModelRuns,
        launchedWorkers,
        message: `Telemetry recorded ${telModelRuns} model run(s) while only ${launchedWorkers} independent worker(s) launched.`,
      });
    }
  }

  // Determine headline score suppression
  const scoreSuppressionReasons = [];
  if (Array.isArray(boards) && boards.length > 0 && attributedHandlesSet.size === 0 && completedWorkers === 0) {
    scoreSuppressionReasons.push(
      'Board(s) contain 0 non-coordinator worker or verifier posts (no execution evidence).'
    );
  }
  if (soloNotes > 0 && completedWorkers === 0) {
    scoreSuppressionReasons.push(
      `Board contains ${soloNotes} disclosed solo-reviewer note(s) with 0 independently completed workers.`
    );
  }
  if (failedLaunches > 0) {
    scoreSuppressionReasons.push(
      `${failedLaunches} worker/verifier launch(es) failed or were blocked before completion.`
    );
  }
  if (openVerifierGates > 0 || missingVerifiersTotal > 0) {
    scoreSuppressionReasons.push(
      `Independent verification gate remains open (${missingVerifiersTotal} missing verifier(s) across ${openVerifierGates} wave(s)).`
    );
  }
  if (invalidatedVerifications.length > 0) {
    scoreSuppressionReasons.push(
      `${invalidatedVerifications.length} verifier approval(s) were invalidated by a newer worker output revision.`
    );
  }
  if (hasExplicitExecutionContext) {
    if (plannedWorkerRoles > 0 && launchedWorkers === 0) {
      scoreSuppressionReasons.push(
        `0 of ${plannedWorkerRoles} planned worker role(s) have verified host launch evidence (handle posts are not inferred as executions).`
      );
    } else if (plannedWorkerRoles > 0 && completedWorkers < plannedWorkerRoles) {
      scoreSuppressionReasons.push(
        `Only ${completedWorkers} of ${plannedWorkerRoles} planned worker role(s) completed with verified host execution evidence.`
      );
    }
    if (
      plannedVerifierRoles > 0 &&
      independentVerdicts === 0 &&
      !scoreSuppressionReasons.some((r) => r.includes('verification'))
    ) {
      scoreSuppressionReasons.push(
        `0 of ${plannedVerifierRoles} planned verifier role(s) produced an independent verdict.`
      );
    } else if (
      plannedVerifierRoles > 0 &&
      independentVerdicts < requiredVerifierVerdicts &&
      !scoreSuppressionReasons.some((r) => r.includes('verification'))
    ) {
      scoreSuppressionReasons.push(
        `Only ${independentVerdicts} of ${requiredVerifierVerdicts} required independent verifier verdict(s) recorded.`
      );
    }
    if (checkpointIncomplete) {
      scoreSuppressionReasons.push(
        `Checkpoint status is "${checkpoint.status || 'incomplete'}" with ${cpPendingAssignments} pending/partial assignment(s).`
      );
    }
    if (planScopeMismatch) {
      scoreSuppressionReasons.push(
        `Supplied board(s) omit ${missingPlannedWaveSlugs.length} planned wave(s) from the original audit scope (${missingPlannedWaveSlugs.slice(0, 4).join(', ')}).`
      );
    }
  } else if (plannedVerifierRoles > 0 && independentVerdicts === 0 && soloNotes > 0) {
    scoreSuppressionReasons.push(
      `0 of ${plannedVerifierRoles} planned verifier role(s) produced an independent verdict.`
    );
  }

  const headlineScoreSuppressed = scoreSuppressionReasons.length > 0;

  return {
    schemaVersion: 1,
    plannedRoles,
    plannedWorkerRoles,
    plannedVerifierRoles,
    requiredVerifierVerdicts,
    attributedHandles: attributedHandlesSet.size,
    launchedWorkers,
    completedWorkers,
    missingWorkerCompletions,
    failedLaunches,
    soloNotes,
    soloNoteHandles: [...soloNoteHandlesSet].sort(lexCompare),
    independentVerdicts,
    missingVerifierVerdicts,
    rejectedVerifications,
    invalidatedVerifications,
    historicalInvalidatedVerifications,
    checkpointIncomplete,
    checkpointPendingCount: cpPendingAssignments,
    planScopeMismatch,
    missingPlannedWaveSlugs,
    unverifiedHandlePostCount: unverifiedHandlePosts.length,
    openVerifierGates,
    missingVerifiersCount: missingVerifiersTotal,
    hasExplicitExecutionContext,
    headlineScoreSuppressed,
    scoreSuppressionReasons,
    records,
    reconciliation: {
      reconciled: discrepancies.length === 0,
      discrepancies,
    },
    reconciled: discrepancies.length === 0,
  };
}

module.exports = {
  EXECUTION_LINE_PREFIX,
  VALID_EXECUTION_STATUSES,
  SOLO_NOTE_PHRASES,
  buildAssignmentId,
  computeOutputRevisionDigest,
  formatExecutionLine,
  parseExecutionLinesFromBody,
  isSoloNoteBody,
  isFailedLaunchBody,
  computeExecutionAccounting,
};
