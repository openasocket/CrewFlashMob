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
  push('run_id', r.hostRunId || r.runId);
  push('status', normalizeExecutionStatus(r.status));
  push('requested_model', r.requestedModel);
  push('actual_model', r.actualModel);
  push('requested_effort', r.requestedEffort);
  push('actual_effort', r.actualEffort);
  if (Array.isArray(r.scope) && r.scope.length > 0) {
    push('scope', r.scope.slice(0, 8).join(','));
  } else if (typeof r.scope === 'string' && r.scope.trim()) {
    push('scope', r.scope);
  }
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
      handle,
      role: sanitizeShort(fields.role || meta.role || '', 32).toLowerCase() || null,
      personaId: sanitizeShort(fields.persona || fields.persona_id || meta.personaId || '', 32).toLowerCase() || null,
      hostRunId,
      requestedModel: sanitizeShort(fields.requested_model || fields.model || '', 64) || null,
      requestedEffort: sanitizeShort(fields.requested_effort || fields.effort || '', 32).toLowerCase() || null,
      actualModel: sanitizeShort(fields.actual_model || '', 64) || null,
      actualEffort: sanitizeShort(fields.actual_effort || '', 32).toLowerCase() || null,
      scope: normalizeScopeList(fields.scope || ''),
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
  const pushMember = (m, flashmob) => {
    if (!m || typeof m !== 'object') return;
    if (m.kind === 'monitor' || m.handle === 'monitor') return;
    const handle = normalizeHandle(m.handle);
    if (!handle) return;
    const key = `${flashmob || ''}:${handle}`;
    if (seen.has(key)) return;
    seen.add(key);
    members.push({
      flashmob: flashmob || null,
      handle,
      kind: m.kind === 'verifier' ? 'verifier' : 'worker',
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
    for (const m of plan.members) pushMember(m, plan.name || plan.flashmob || null);
  }
  if (Array.isArray(plan.waves)) {
    for (const w of plan.waves) {
      const slug = (w && (w.flashmob || (w.plan && w.plan.name))) || plan.name || null;
      const list = (w && Array.isArray(w.members) && w.members) || (w && w.plan && Array.isArray(w.plan.members) && w.plan.members) || [];
      for (const m of list) pushMember(m, slug);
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
    handle,
    role: sanitizeShort(raw.role || raw.kind || '', 32).toLowerCase() || null,
    personaId: normalizeHandle(raw.personaId || raw.persona || handle.split('-')[0] || '') || null,
    hostRunId,
    requestedModel: sanitizeShort(raw.requestedModel || raw.model || '', 64) || null,
    requestedEffort: sanitizeShort(raw.requestedEffort || raw.effort || '', 32).toLowerCase() || null,
    actualModel: sanitizeShort(raw.actualModel || '', 64) || null,
    actualEffort: sanitizeShort(raw.actualEffort || '', 32).toLowerCase() || null,
    scope: normalizeScopeList(raw.scope || raw.owns),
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

  const memberByKey = new Map();
  const memberByHandle = new Map();
  for (const m of effectivePlanned) {
    memberByKey.set(`${m.flashmob || ''}:${m.handle}`, m);
    if (!memberByHandle.has(m.handle)) memberByHandle.set(m.handle, m);
  }

  const plannedWorkerRoles = effectivePlanned.filter((m) => m.kind === 'worker').length;
  const plannedVerifierRoles = effectivePlanned.filter((m) => m.kind === 'verifier').length;
  const plannedRoles = effectivePlanned.length;

  // Deduplicated execution records map: key = (flashmob, handle, hostRunId || status)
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
    const memberMeta =
      memberByKey.get(`${rec.flashmob || ''}:${rec.handle}`) ||
      memberByHandle.get(rec.handle) ||
      null;
    const enriched = {
      flashmob: rec.flashmob || (memberMeta && memberMeta.flashmob) || null,
      handle: rec.handle,
      role: rec.role || (memberMeta ? memberMeta.kind : 'worker'),
      personaId: rec.personaId || (memberMeta && memberMeta.personaId) || rec.handle.split('-')[0],
      hostRunId: rec.hostRunId || null,
      requestedModel: rec.requestedModel || (memberMeta && memberMeta.requestedModel) || null,
      requestedEffort: rec.requestedEffort || (memberMeta && memberMeta.requestedEffort) || null,
      actualModel: rec.actualModel || null,
      actualEffort: rec.actualEffort || null,
      scope: rec.scope && rec.scope.length > 0 ? rec.scope : (memberMeta && memberMeta.owns) || [],
      status: rec.status,
      fallbackReason: rec.fallbackReason || null,
      verdict: rec.verdict || null,
      verifierFor: rec.verifierFor || null,
      independent: Boolean(rec.independent),
      postNumber: rec.postNumber ?? null,
      source: rec.source || 'execution_record',
    };
    const dedupeKey = `${enriched.flashmob || '*'}:${enriched.handle}:${enriched.hostRunId || enriched.status}`;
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
      status: nextRank >= prevRank ? enriched.status : prev.status,
      actualModel: enriched.actualModel || prev.actualModel,
      actualEffort: enriched.actualEffort || prev.actualEffort,
      requestedModel: enriched.requestedModel || prev.requestedModel,
      requestedEffort: enriched.requestedEffort || prev.requestedEffort,
      fallbackReason: enriched.fallbackReason || prev.fallbackReason,
      verdict: enriched.verdict || prev.verdict,
      verifierFor: enriched.verifierFor || prev.verifierFor,
      independent: enriched.independent || prev.independent,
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

  for (const b of Array.isArray(boards) ? boards : []) {
    if (!b || !Array.isArray(b.posts)) continue;
    const flashmob = b.flashmob || null;
    for (const post of b.posts) {
      if (!post || post.number <= 1 || !post.from || post.from === 'coordinator') continue;
      const handle = normalizeHandle(post.from);
      if (!handle || handle === 'monitor') continue;
      attributedHandlesSet.add(handle);

      const body = String(post.body || '');
      const execLines = parseExecutionLinesFromBody(body, {
        flashmob,
        from: handle,
        postNumber: post.number,
      });
      for (const rec of execLines) {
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
      } else if (execLines.length === 0) {
        handleOnlyWorkerPostsSet.add(`${flashmob || '*'}:${handle}`);
      }
    }
  }

  const records = [...recordMap.values()].sort(
    (a, b) =>
      lexCompare(a.flashmob || '', b.flashmob || '') ||
      lexCompare(a.handle, b.handle) ||
      lexCompare(a.hostRunId || '', b.hostRunId || '')
  );

  // Separate counts — NEVER infer launched/completed workers from handles alone!
  const launchedWorkerKeys = new Set();
  const completedWorkerKeys = new Set();
  const failedLaunchKeys = new Set();
  const workerRunIdBySlot = new Map();

  for (const r of records) {
    const slotKey = `${r.flashmob || '*'}:${r.handle}`;
    const isVerifier = r.role === 'verifier' || (memberByHandle.get(r.handle) && memberByHandle.get(r.handle).kind === 'verifier');
    if (r.status === 'failed_launch' || r.status === 'blocked_launch') {
      failedLaunchKeys.add(slotKey);
      continue;
    }
    if (r.status === 'solo_note') {
      soloNoteHandlesSet.add(r.handle);
      continue;
    }
    if (!isVerifier && r.hostRunId && r.independent) {
      if (r.status === 'launched' || r.status === 'completed' || r.status === 'turn_cap_hit') {
        launchedWorkerKeys.add(slotKey);
        workerRunIdBySlot.set(slotKey, r.hostRunId);
      }
      if (r.status === 'completed') {
        completedWorkerKeys.add(slotKey);
      }
    }
  }

  // Independent verdicts: non-self verifier, non-solo-note, distinct hostRunId from worker when run IDs exist
  const independentVerifiedSlices = new Set();
  for (const r of records) {
    if (!r.verdict || r.status === 'solo_note' || r.status === 'failed_launch' || r.status === 'blocked_launch') {
      continue;
    }
    const targetSlice = r.verifierFor || null;
    if (!targetSlice || targetSlice === r.handle) continue;
    const workerRunId = workerRunIdBySlot.get(`${r.flashmob || '*'}:${targetSlice}`) || null;
    if (r.hostRunId && workerRunId && r.hostRunId === workerRunId) continue; // Same run cannot self-verify
    if (!r.independent) continue;
    independentVerifiedSlices.add(`${r.flashmob || '*'}:${targetSlice}`);
  }

  // Also check verifier posts on boards that have explicit APPROVED/REJECT verdicts (excluding solo notes & self-review)
  for (const list of verifierPostsByHandle.values()) {
    for (const item of list) {
      const body = String(item.post.body || '');
      if (isSoloNoteBody(body)) continue;
      const hasVerdict = VERIFIER_PASS_RE.test(body) || VERIFIER_REJECT_RE.test(body);
      if (!hasVerdict) continue;
      const checkedTargets =
        item.memberMeta && Array.isArray(item.memberMeta.checks) && item.memberMeta.checks.length > 0
          ? item.memberMeta.checks
          : item.post.to && item.post.to !== 'coordinator' && item.post.to !== 'all'
            ? [normalizeHandle(item.post.to)]
            : [];
      const execRec = item.execLines.find((e) => e.hostRunId);
      for (const slice of checkedTargets) {
        if (!slice || slice === item.handle) continue; // Never self-review
        const workerRunId = workerRunIdBySlot.get(`${item.flashmob || '*'}:${slice}`) || null;
        if (execRec && execRec.hostRunId && workerRunId && execRec.hostRunId === workerRunId) continue;
        // If execution records are being tracked strictly, require verifier hostRunId or independent marker;
        // if no execution records exist on any worker, still count legitimate board verifier verdicts.
        const anyExplicitExecutionRecords = records.some((r) => r.hostRunId);
        if (!anyExplicitExecutionRecords || (execRec && execRec.hostRunId && execRec.independent)) {
          independentVerifiedSlices.add(`${item.flashmob || '*'}:${slice}`);
        }
      }
    }
  }

  // Check board audits for open gates
  const audits = Array.isArray(boardAudits) ? boardAudits.filter(Boolean) : [];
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
  const unverifiedHandlePosts = [...handleOnlyWorkerPostsSet]
    .filter((k) => !launchedWorkerKeys.has(k) && !failedLaunchKeys.has(k))
    .sort(lexCompare);

  // Determine headline score suppression
  const scoreSuppressionReasons = [];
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
  const hasExplicitExecutionContext =
    Boolean(requireVerificationEvidence) ||
    (Array.isArray(executionRecords) && executionRecords.length > 0) ||
    Boolean(plan) ||
    Boolean(checkpoint) ||
    audits.length > 0;

  if (hasExplicitExecutionContext) {
    if (plannedWorkerRoles > 0 && launchedWorkers === 0 && scoreSuppressionReasons.length === 0) {
      scoreSuppressionReasons.push(
        `0 of ${plannedWorkerRoles} planned worker role(s) have verified host launch evidence (handle posts are not inferred as executions).`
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
    }
  } else if (plannedVerifierRoles > 0 && independentVerdicts === 0 && soloNotes > 0) {
    scoreSuppressionReasons.push(
      `0 of ${plannedVerifierRoles} planned verifier role(s) produced an independent verdict.`
    );
  }

  const headlineScoreSuppressed = scoreSuppressionReasons.length > 0;

  // Cross-surface reconciliation (checkpoint, wave/board audits, boards, telemetry)
  const discrepancies = [];
  if (checkpoint && typeof checkpoint === 'object') {
    const cpCompleted = Array.isArray(checkpoint.completedHandles) ? checkpoint.completedHandles.length : 0;
    const cpPending = Array.isArray(checkpoint.pendingHandles) ? checkpoint.pendingHandles.length : 0;
    if (cpCompleted > completedWorkers && (soloNotes > 0 || records.some((r) => r.hostRunId))) {
      discrepancies.push({
        code: 'CHECKPOINT_COMPLETED_EXCEEDS_VERIFIED_WORKERS',
        checkpointCompleted: cpCompleted,
        completedWorkers,
        message: `Checkpoint reports ${cpCompleted} completed handle(s) but only ${completedWorkers} have verified independent worker completion.`,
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

  return {
    schemaVersion: 1,
    plannedRoles,
    plannedWorkerRoles,
    plannedVerifierRoles,
    attributedHandles: attributedHandlesSet.size,
    launchedWorkers,
    completedWorkers,
    failedLaunches,
    soloNotes,
    soloNoteHandles: [...soloNoteHandlesSet].sort(lexCompare),
    independentVerdicts,
    unverifiedHandlePostCount: unverifiedHandlePosts.length,
    openVerifierGates,
    missingVerifiersCount: missingVerifiersTotal,
    headlineScoreSuppressed,
    scoreSuppressionReasons,
    records,
    reconciliation: {
      reconciled: discrepancies.length === 0,
      discrepancies,
    },
  };
}

module.exports = {
  EXECUTION_LINE_PREFIX,
  VALID_EXECUTION_STATUSES,
  SOLO_NOTE_PHRASES,
  formatExecutionLine,
  parseExecutionLinesFromBody,
  isSoloNoteBody,
  isFailedLaunchBody,
  computeExecutionAccounting,
};
