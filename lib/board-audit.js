'use strict';
/**
 * Zero-dependency Deterministic Wave-Completion & 3-Gate Board Auditor
 * for CrewFlashMob.
 *
 * Verifies all three CrewFlashMob landing gates against a shared board
 * (`.crew/flashmob/<slug>/board.md`) and optional validated flashmob plan:
 * - Gate 1 (`disjointOwnership`): Writer slices declare non-overlapping owned
 *   paths (ASCII case-insensitive via `pathsConflict` from `lib/flashmob.js`).
 * - Gate 2 (`verified1to4`): Read-only 1:4 verifiers (`writes: false`,
 *   `<= 4` slices per verifier) posted at least one verdict after each checked
 *   worker's latest post, and `verifier -> worker -> verifier` review loops per
 *   slice stayed `<= maxReviewRounds` (default `3`).
 * - Gate 3 (`idempotentBoard`): Board parses cleanly under `parseBoard`
 *   (closed-marker sequence `1..200`, no gaps/duplicates/half-open markers),
 *   matches `plan.name` when supplied, has a valid roster, and contains zero
 *   spoofed posts from non-roster handles (`unknownSenders`).
 * - Strict output budget: JSON payload capped deterministically at
 *   `<= 8192` UTF-8 bytes (`MAX_BOARD_AUDIT_OUTPUT_BYTES`).
 */

const {
  OFFICIAL_HANDLES,
  CHECKERS,
  FlashmobError,
  formatGitTrailer,
  planFlashmob,
  parseBoard,
  normalizePath,
  pathsConflict,
  slugOk,
} = require('./flashmob');

const SCHEMA_VERSION = 1;
const MAX_BOARD_AUDIT_OUTPUT_BYTES = 8192;
const DEFAULT_MAX_REVIEW_ROUNDS = 3;
const MAX_ALLOWED_REVIEW_ROUNDS = 100;
const VERIFIER_GROUP_LIMIT = 4;
const MAX_BOARD_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_PLAN_MEMBERS = 64;
const MAX_AUDIT_PLAN_WAVES = 16;
const MAX_MEMBER_OWNS = 256;
const MAX_MEMBER_CHECKS = 64;
const MAX_HANDLE_LENGTH = 64;
const MAX_ERROR_CODE_LENGTH = 64;

const TURN_CAP_ALERT_PHRASES = Object.freeze([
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
]);

function detectTurnCapAlertsInPosts(posts) {
  const alerts = [];
  const seen = new Set();
  for (const post of Array.isArray(posts) ? posts : []) {
    if (!post || post.number <= 1) continue;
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
        const handle = sanitizeBoundedString(kv.handle || post.from || 'unknown', MAX_HANDLE_LENGTH);
        const turns = /^\d+$/.test(String(kv.turns || '')) ? Number(kv.turns) : null;
        const limit = /^\d+$/.test(String(kv.limit || '')) ? Number(kv.limit) : null;
        const remaining = sanitizeBoundedString(kv.remaining || '', 120);
        const dedupeKey = `${handle}|${post.number}|structured`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          alerts.push({
            handle,
            postNumber: post.number,
            ...(turns !== null ? { turns } : {}),
            ...(limit !== null ? { limit } : {}),
            message: sanitizeBoundedString(
              `@${handle} hit turn cap${limit !== null ? ` (${turns ?? limit}/${limit})` : ''}${remaining ? `: ${remaining}` : ''}`,
              140
            ),
          });
        }
        continue;
      }
      const lower = line.toLowerCase();
      if (TURN_CAP_ALERT_PHRASES.some((phrase) => lower.includes(phrase))) {
        const handle = sanitizeBoundedString(post.from || 'unknown', MAX_HANDLE_LENGTH);
        const dedupeKey = `${handle}|${post.number}|heuristic`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          alerts.push({
            handle,
            postNumber: post.number,
            message: sanitizeBoundedString(`@${handle} hit turn cap: ${line}`, 140),
          });
        }
      }
    }
  }
  return alerts;
}

function detectGraphAbsentAlertsInPosts(posts) {
  const alerts = [];
  const seen = new Set();
  for (const post of Array.isArray(posts) ? posts : []) {
    if (!post || post.number <= 1) continue;
    const body = String(post.body || '');
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('GRAPH-ABSENT') || line.includes('GRAPH-ABSENT:')) {
        const handle = sanitizeBoundedString(post.from || 'unknown', MAX_HANDLE_LENGTH);
        const dedupeKey = `${handle}|${post.number}`;
        if (!seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          alerts.push({
            handle,
            postNumber: post.number,
            message: sanitizeBoundedString(line, 160),
          });
        }
        break;
      }
    }
  }
  return alerts;
}
const MAX_ERROR_MESSAGE_LENGTH = 240;
const MAX_TRAILER_LENGTH = 512;

const REJECTION_BRACKET_TOKENS = new Set([
  'PUSHBACK',
  'REJECT',
  'REJECTED',
  'FAIL',
  'FAILED',
  'CHANGES-REQUESTED',
  'BLOCK',
  'BLOCKED',
  'NACK',
  'NO-GO',
]);

const REJECTION_PREFIX_KEYWORDS = Object.freeze([
  'CHANGES REQUESTED',
  'CHANGES_REQUESTED',
  'CHANGES-REQUESTED',
  'PUSHBACK',
  'REJECTED',
  'REJECT',
  'FAILED',
  'FAIL',
  'BLOCKED',
  'BLOCK',
  'NO-GO',
  'NACK',
]);

function extractFirstNonEmptyLinePrefix(body, maxChars = 160) {
  let start = 0;
  const len = body.length;
  while (start < len) {
    const code = body.charCodeAt(start);
    if (code !== 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) break;
    start += 1;
  }
  if (start >= len) return '';
  let end = start;
  const limit = Math.min(len, start + maxChars);
  while (end < limit) {
    const code = body.charCodeAt(end);
    if (code === 0x0a || code === 0x0d) break;
    end += 1;
  }
  const hasMoreOnLine = end < len && body.charCodeAt(end) !== 0x0a && body.charCodeAt(end) !== 0x0d;
  const slice = body.slice(start, end);
  return hasMoreOnLine ? `${slice}...` : slice.trimEnd();
}

function isRejectionVerdictBody(body) {
  if (typeof body !== 'string' || body.length === 0) return false;
  let line = extractFirstNonEmptyLinePrefix(body, 160);
  if (!line) return false;

  // Strip optional Markdown heading prefix (`# ` .. `###### `)
  if (line.charCodeAt(0) === 0x23) {
    let hashes = 0;
    while (hashes < line.length && hashes < 6 && line.charCodeAt(hashes) === 0x23) {
      hashes += 1;
    }
    if (hashes < line.length && (line[hashes] === ' ' || line[hashes] === '\t')) {
      line = line.slice(hashes).trimStart();
    }
  }

  // Strip up to 3 leading `*` or `` ` `` emphasis characters
  let idx = 0;
  while (idx < line.length && idx < 3 && (line[idx] === '*' || line[idx] === '`')) {
    idx += 1;
  }
  const rest = line.slice(idx);
  if (!rest) return false;

  // Bracketed tag form: `[PUSHBACK]`, `[REJECTED]`, `[BLOCKED]`, `[FAIL]`, etc.
  if (rest[0] === '[') {
    const closeIdx = rest.indexOf(']');
    if (closeIdx > 1 && closeIdx <= 32) {
      const inner = rest
        .slice(1, closeIdx)
        .trim()
        .toUpperCase()
        .replace(/[\s_-]+/g, '-');
      if (REJECTION_BRACKET_TOKENS.has(inner)) {
        return true;
      }
    }
    return false;
  }

  // Unbracketed keyword prefix form: `REJECT: ...`, `PUSHBACK — ...`, `**FAILED**: ...`
  const upper = rest.toUpperCase();
  for (const kw of REJECTION_PREFIX_KEYWORDS) {
    if (upper.startsWith(kw)) {
      let after = kw.length;
      if ( kw !== 'CHANGES REQUESTED' && after < upper.length ) {
        const nextCode = upper.charCodeAt(after);
        if ((nextCode >= 0x41 && nextCode <= 0x5a) || (nextCode >= 0x30 && nextCode <= 0x39)) {
          continue;
        }
      }
      let emphCount = 0;
      while (after < rest.length && emphCount < 3 && (rest[after] === '*' || rest[after] === '`')) {
        after += 1;
        emphCount += 1;
      }
      while (after < rest.length && (rest[after] === ' ' || rest[after] === '\t')) {
        after += 1;
      }
      if (after >= rest.length) return true;
      const delim = rest[after];
      return (
        delim === ':' ||
        delim === '-' ||
        delim === '\u2014' ||
        delim === '\u2013' ||
        delim === '!' ||
        delim === '('
      );
    }
  }

  return false;
}

const VALID_MEMBER_KINDS = new Set(['worker', 'verifier', 'monitor']);
const READ_ONLY_ROLES = new Set(['audit', 'value', 'review', 'triage', 'verify', 'monitor']);

// Invert OFFICIAL_HANDLES (DisplayName -> personaId) for deterministic board-only reconstruction.
const DISPLAY_NAME_TO_PERSONA_ID = (() => {
  const map = new Map();
  for (const [id, display] of Object.entries(OFFICIAL_HANDLES)) {
    map.set(display, id);
  }
  return map;
})();

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function sanitizeBoundedString(raw, maxLen) {
  let out = '';
  const str = String(raw ?? '').trim();
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : str[i];
    if (out.length > maxLen) break;
  }
  if (out.length <= maxLen) return out;
  return `${out.slice(0, maxLen - 3)}...`;
}

function isCheckerHandle(handle) {
  if (typeof handle !== 'string' || !handle) return false;
  if (handle === 'verifier' || handle.startsWith('verifier-')) return true;
  return CHECKERS.some((c) => handle === c.handle || handle.startsWith(`${c.handle}-`));
}

function checkerByHandle(handle) {
  if (typeof handle !== 'string' || !handle) return null;
  for (const c of CHECKERS) {
    if (handle === c.handle || handle.startsWith(`${c.handle}-`)) {
      return c;
    }
  }
  return null;
}

function validateMaxReviewRounds(raw) {
  if (raw === undefined) return DEFAULT_MAX_REVIEW_ROUNDS;
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > MAX_ALLOWED_REVIEW_ROUNDS
  ) {
    throw new Error(
      `Invalid maxReviewRounds: expected integer between 0 and ${MAX_ALLOWED_REVIEW_ROUNDS} (got ${String(raw)})`
    );
  }
  return raw;
}

function validateMaxBytes(raw) {
  if (raw === undefined) return MAX_BOARD_AUDIT_OUTPUT_BYTES;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 256) {
    throw new Error(`Invalid maxBytes: expected integer >= 256 (got ${String(raw)})`);
  }
  return raw;
}

function parseCommaList(rawText) {
  const trimmed = String(rawText ?? '').trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || lower === 'none' || lower === '(none)') return [];
  return trimmed
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function extractReadOnlyScopeValue(line) {
  const colonIdx = line.indexOf(':');
  if (colonIdx <= 0 || colonIdx > 64) return null;
  const label = line.slice(0, colonIdx).trim().toLowerCase().replace(/\s+/g, ' ');
  if (label === 'you inspect (read-only)' || label === 'you inspect' || label === 'you review') {
    return line.slice(colonIdx + 1);
  }
  return null;
}

function inspectBriefScope(brief) {
  let hasYouOwn = false;
  let hasReadOnlyScope = false;
  if (typeof brief !== 'string' || !brief) {
    return { hasYouOwn, hasReadOnlyScope };
  }
  for (const rawLine of brief.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.toLowerCase().startsWith('you own:')) {
      hasYouOwn = true;
    } else if (extractReadOnlyScopeValue(line) !== null) {
      hasReadOnlyScope = true;
    }
  }
  return { hasYouOwn, hasReadOnlyScope };
}

/**
 * Parse Post #1 (`Roster: @<handle> <role> ...`) and coordinator brief posts
 * (`from=coordinator to=<handle>`) into normalized roster members when no
 * external `plan` object is supplied.
 */
function parseRosterFromBoard(parsedBoard) {
  if (!parsedBoard || !Array.isArray(parsedBoard.posts) || parsedBoard.posts.length === 0) {
    return { valid: false, members: [], error: 'Board has no posts; missing post #1 roster' };
  }

  const firstPost = parsedBoard.posts[0];
  if (!firstPost || firstPost.number !== 1 || firstPost.from !== 'coordinator' || firstPost.to !== 'all') {
    return {
      valid: false,
      members: [],
      error: 'Board post #1 must be from=coordinator to=all with a Roster line',
    };
  }

  const lines = String(firstPost.body || '').split('\n');
  const rosterLine = lines.map((l) => l.trim()).find((l) => l.startsWith('Roster:'));
  if (!rosterLine) {
    return { valid: false, members: [], error: 'Board post #1 is missing a Roster: declaration' };
  }

  const rest = rosterLine.slice('Roster:'.length).trim();
  if (!rest) {
    return { valid: false, members: [], error: 'Board post #1 Roster: declaration is empty' };
  }

  const tokens = rest.split(/\s+/);
  if (tokens.length < 2 || tokens.length % 2 !== 0) {
    return { valid: false, members: [], error: 'Board post #1 Roster: has malformed @handle role pairs' };
  }

  const seenHandles = new Set();
  const baseEntries = [];
  for (let i = 0; i < tokens.length; i += 2) {
    const rawHandle = tokens[i];
    const role = tokens[i + 1];
    if (!rawHandle.startsWith('@')) {
      return { valid: false, members: [], error: `Invalid roster handle token '${rawHandle}'` };
    }
    const handle = rawHandle.slice(1);
    if (!slugOk(handle) || handle === 'coordinator' || handle === 'all') {
      return { valid: false, members: [], error: `Invalid roster handle '${handle}'` };
    }
    if (seenHandles.has(handle)) {
      return { valid: false, members: [], error: `Duplicate roster handle '${handle}'` };
    }
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(role)) {
      return { valid: false, members: [], error: `Invalid roster role '${role}' for @${handle}` };
    }
    seenHandles.add(handle);
    baseEntries.push({ handle, role });
  }

  // Index coordinator briefs (`from=coordinator to=<handle>`) — first brief per handle wins.
  const briefByHandle = new Map();
  for (const post of parsedBoard.posts) {
    if (post.number === 1) continue;
    if (post.from === 'coordinator' && seenHandles.has(post.to) && !briefByHandle.has(post.to)) {
      briefByHandle.set(post.to, post.body);
    }
  }

  const members = [];
  for (const entry of baseEntries) {
    const brief = briefByHandle.get(entry.handle) || null;
    let writeOwns = [];
    let readOnlyOwns = [];
    let checkOwns = [];
    let mustNotTouch = [];
    let checks = [];
    let hasYouCheck = false;
    let hasYouOwn = false;
    let hasReadOnlyScope = false;
    let displayName = null;
    let skill = null;
    let basisPersona = null;
    let ephemeral = false;

    if (brief) {
      const briefLines = brief.split('\n');
      for (const rawLine of briefLines) {
        const line = rawLine.trim();
        const lowerLine = line.toLowerCase();
        const readOnlyScopeRest = extractReadOnlyScopeValue(line);
        if (line.startsWith('You are ') && displayName === null) {
          const parenIdx = line.indexOf(' (');
          if (parenIdx > 'You are '.length) {
            displayName = line.slice('You are '.length, parenIdx).trim();
          }
        } else if (lowerLine.startsWith('you own:')) {
          hasYouOwn = true;
          writeOwns = parseCommaList(line.slice('You own:'.length));
        } else if (readOnlyScopeRest !== null) {
          hasReadOnlyScope = true;
          readOnlyOwns = parseCommaList(readOnlyScopeRest);
        } else if (lowerLine.startsWith('you check:')) {
          hasYouCheck = true;
          checkOwns = parseCommaList(line.slice('You check:'.length));
        } else if (lowerLine.startsWith('you must not touch:')) {
          mustNotTouch = parseCommaList(line.slice('You must not touch:'.length));
        } else if (line.startsWith('Check these workers:')) {
          const seenChecks = new Set();
          const parsedChecks = [];
          for (const rawHandle of parseCommaList(line.slice('Check these workers:'.length))) {
            const cleanHandle = rawHandle.startsWith('@') ? rawHandle.slice(1) : rawHandle;
            if (slugOk(cleanHandle) && !seenChecks.has(cleanHandle)) {
              seenChecks.add(cleanHandle);
              parsedChecks.push(cleanHandle);
            }
          }
          checks = parsedChecks;
        } else if (line.startsWith('Read the ')) {
          const endIdx = line.indexOf(' skill ');
          if (endIdx > 'Read the '.length) {
            const candidate = line.slice('Read the '.length, endIdx).trim();
            if (slugOk(candidate)) skill = candidate;
          }
        } else if (line.startsWith('Load your persona methodology by reading ')) {
          const prefix = 'Load your persona methodology by reading ';
          const suffixIdx = line.indexOf(' directly with your file Read tool', prefix.length);
          if (suffixIdx > prefix.length) {
            const posixPath = line.slice(prefix.length, suffixIdx).trim().split('\\').join('/');
            if (posixPath.toLowerCase().endsWith('/skill.md')) {
              const withoutLeaf = posixPath.slice(0, -'/SKILL.md'.length);
              const slashIdx = withoutLeaf.lastIndexOf('/');
              const candidate = (slashIdx >= 0 ? withoutLeaf.slice(slashIdx + 1) : withoutLeaf).trim();
              if (slugOk(candidate)) skill = candidate;
            }
          }
        } else if (line.startsWith('# ') && line.endsWith('(session persona)')) {
          ephemeral = true;
        } else if (line.startsWith('Basis:')) {
          const candidateBasis = line.slice('Basis:'.length).trim().toLowerCase();
          if (slugOk(candidateBasis)) basisPersona = candidateBasis;
        }
      }
    }

    const owns = hasYouOwn ? writeOwns : hasYouCheck ? checkOwns : readOnlyOwns;

    let kind;
    if (entry.handle === 'monitor' || entry.role === 'monitor') {
      kind = 'monitor';
    } else if (hasYouCheck || checks.length > 0 || isCheckerHandle(entry.handle)) {
      kind = 'verifier';
    } else {
      kind = 'worker';
    }

    const normalizedOwns = [];
    let hasInvalidOwns = false;
    for (const rawPath of owns) {
      const norm = normalizePath(rawPath);
      if (norm) {
        normalizedOwns.push(norm);
      } else {
        hasInvalidOwns = true;
      }
    }

    let writes = false;
    if (kind === 'worker') {
      if (hasReadOnlyScope && !hasYouOwn) {
        writes = false;
      } else if (hasYouOwn && normalizedOwns.length > 0) {
        const blockedPaths = mustNotTouch
          .map((p) => normalizePath(p))
          .filter(Boolean);
        // In legacy `planFlashmob` boards, read-only workers listed all write paths
        // in `mustNotTouch` (including parent directories of paths they inspect);
        // writers omit their own paths from `mustNotTouch`. Use `pathsConflict` so
        // read-only subpath workers are not misclassified as writers.
        writes =
          !READ_ONLY_ROLES.has(entry.role) &&
          normalizedOwns.some((owned) => !blockedPaths.some((blocked) => pathsConflict(owned, blocked)));
      } else {
        writes = !READ_ONLY_ROLES.has(entry.role);
      }
    }

    let personaId = null;
    if (kind === 'monitor') {
      personaId = 'coordinator';
    } else if (ephemeral) {
      personaId = entry.handle;
    } else if (displayName && DISPLAY_NAME_TO_PERSONA_ID.has(displayName)) {
      personaId = DISPLAY_NAME_TO_PERSONA_ID.get(displayName);
    } else if (kind === 'verifier') {
      const checker = checkerByHandle(entry.handle);
      if (checker) {
        personaId = checker.persona;
        if (!skill) skill = checker.skill;
      }
    }

    members.push({
      handle: entry.handle,
      kind,
      role: entry.role,
      personaId,
      basisPersona,
      ephemeral,
      skill,
      writes,
      owns: normalizedOwns,
      hasInvalidOwns,
      checks,
      hasExplicitChecks: checks.length > 0 || hasYouCheck,
    });
  }

  // Fallback for minimal boards without coordinator briefs: associate unmapped verifiers
  // with producing workers when unambiguous.
  const workers = members.filter((m) => m.kind === 'worker');
  const verifiers = members.filter((m) => m.kind === 'verifier');
  const producingWorkers = workers.filter((w) => w.writes);

  if (verifiers.length > 0) {
    const unmappedVerifiers = verifiers.filter((v) => !v.hasExplicitChecks && v.checks.length === 0);
    if (unmappedVerifiers.length === 1 && verifiers.length === 1) {
      unmappedVerifiers[0].checks = producingWorkers.map((w) => w.handle);
    } else if (unmappedVerifiers.length > 0) {
      const alreadyChecked = new Set(verifiers.flatMap((v) => v.checks));
      const remainingProducers = producingWorkers.filter((w) => !alreadyChecked.has(w.handle));
      for (const verifier of unmappedVerifiers) {
        const directTargets = new Set();
        for (const post of parsedBoard.posts) {
          if (post.from === verifier.handle && remainingProducers.some((w) => w.handle === post.to)) {
            directTargets.add(post.to);
          } else if (post.to === verifier.handle && remainingProducers.some((w) => w.handle === post.from)) {
            directTargets.add(post.from);
          }
        }
        if (directTargets.size > 0) {
          verifier.checks = [...directTargets].sort(lexCompare);
        }
      }
    }
  }

  return { valid: true, members, error: null };
}

/**
 * Validate and normalize an externally supplied `plan` object (either a
 * validated `planFlashmob` output with `members`, or a `FlashmobRequest` with
 * `slices`).
 */
function normalizePlanInput(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new Error('Invalid plan: expected a validated flashmob plan object');
  }

  const hasMembers = plan.members !== undefined;
  const hasSlices = plan.slices !== undefined;
  if (hasMembers && hasSlices) {
    throw new Error('Invalid plan: provide either a validated plan (members) or a FlashmobRequest (slices), not both');
  }

  let resolvedPlan = plan;
  if (!hasMembers && hasSlices) {
    const req = plan.host ? plan : { ...plan, host: 'crew' };
    resolvedPlan = planFlashmob(req);
  }

  if (!Array.isArray(resolvedPlan.members) || resolvedPlan.members.length === 0) {
    throw new Error('Invalid plan: members must be a non-empty array');
  }
  if (resolvedPlan.members.length > MAX_PLAN_MEMBERS) {
    throw new Error(
      `Invalid plan: member count ${resolvedPlan.members.length} exceeds maximum ${MAX_PLAN_MEMBERS}`
    );
  }

  let planName = null;
  if (resolvedPlan.name !== undefined && resolvedPlan.name !== null) {
    if (typeof resolvedPlan.name !== 'string' || !slugOk(resolvedPlan.name)) {
      throw new Error(`Invalid plan: name '${String(resolvedPlan.name)}' is not a lowercase slug`);
    }
    planName = resolvedPlan.name;
  }

  const seenHandles = new Set();
  const normalizedMembers = [];

  for (const rawMember of resolvedPlan.members) {
    if (!rawMember || typeof rawMember !== 'object' || Array.isArray(rawMember)) {
      throw new Error('Invalid plan: each member must be an object');
    }
    if (typeof rawMember.handle !== 'string' || !slugOk(rawMember.handle)) {
      throw new Error(`Invalid plan: member handle '${String(rawMember.handle ?? '')}' is not a lowercase slug`);
    }
    if (rawMember.handle === 'coordinator' || rawMember.handle === 'all') {
      throw new Error(`Invalid plan: member handle '${rawMember.handle}' is reserved`);
    }
    if (seenHandles.has(rawMember.handle)) {
      throw new Error(`Invalid plan: duplicate member handle '${rawMember.handle}'`);
    }
    seenHandles.add(rawMember.handle);

    let kind;
    if (rawMember.kind !== undefined) {
      if (typeof rawMember.kind !== 'string' || !VALID_MEMBER_KINDS.has(rawMember.kind)) {
        throw new Error(`Invalid plan: member '${rawMember.handle}' has unknown kind '${String(rawMember.kind)}'`);
      }
      kind = rawMember.kind;
    } else if (rawMember.handle === 'monitor') {
      kind = 'monitor';
    } else if (
      (Array.isArray(rawMember.checks) && rawMember.checks.length > 0) ||
      isCheckerHandle(rawMember.handle)
    ) {
      kind = 'verifier';
    } else {
      kind = 'worker';
    }

    if (rawMember.writes !== undefined && typeof rawMember.writes !== 'boolean') {
      throw new Error(`Invalid plan: member '${rawMember.handle}' writes must be a boolean`);
    }

    const owns = [];
    if (rawMember.owns !== undefined) {
      if (!Array.isArray(rawMember.owns)) {
        throw new Error(`Invalid plan: member '${rawMember.handle}' owns must be an array`);
      }
      if (rawMember.owns.length > MAX_MEMBER_OWNS) {
        throw new Error(
          `Invalid plan: member '${rawMember.handle}' owns count ${rawMember.owns.length} exceeds maximum ${MAX_MEMBER_OWNS}`
        );
      }
      for (const rawPath of rawMember.owns) {
        const norm = normalizePath(rawPath);
        if (!norm) {
          throw new Error(
            `Invalid plan: member '${rawMember.handle}' path '${String(rawPath)}' is not a relative repo path`
          );
        }
        owns.push(norm);
      }
    }

    let writes;
    if (typeof rawMember.writes === 'boolean') {
      writes = rawMember.writes;
    } else if (kind !== 'worker' || READ_ONLY_ROLES.has(String(rawMember.role || ''))) {
      writes = false;
    } else {
      const briefScope = inspectBriefScope(rawMember.brief);
      if (briefScope.hasReadOnlyScope && !briefScope.hasYouOwn) {
        writes = false;
      } else if (
        Array.isArray(rawMember.mustNotTouch) &&
        rawMember.mustNotTouch.length <= MAX_MEMBER_OWNS &&
        owns.length > 0
      ) {
        const blockedPaths = rawMember.mustNotTouch
          .map((p) => normalizePath(p))
          .filter(Boolean);
        writes =
          blockedPaths.length === 0 ||
          owns.some((owned) => !blockedPaths.some((blocked) => pathsConflict(owned, blocked)));
      } else {
        writes = true;
      }
    }

    const checks = [];
    if (rawMember.checks !== undefined) {
      if (!Array.isArray(rawMember.checks)) {
        throw new Error(`Invalid plan: member '${rawMember.handle}' checks must be an array`);
      }
      if (rawMember.checks.length > MAX_MEMBER_CHECKS) {
        throw new Error(
          `Invalid plan: member '${rawMember.handle}' checks count ${rawMember.checks.length} exceeds maximum ${MAX_MEMBER_CHECKS}`
        );
      }
      const seenChecks = new Set();
      for (const rawTarget of rawMember.checks) {
        if (typeof rawTarget !== 'string' || !slugOk(rawTarget)) {
          throw new Error(
            `Invalid plan: member '${rawMember.handle}' checks entry '${String(rawTarget)}' is not a lowercase slug`
          );
        }
        if (!seenChecks.has(rawTarget)) {
          seenChecks.add(rawTarget);
          checks.push(rawTarget);
        }
      }
    }

    normalizedMembers.push({
      handle: rawMember.handle,
      kind,
      role: typeof rawMember.role === 'string' ? rawMember.role : '',
      personaId: typeof rawMember.personaId === 'string' ? rawMember.personaId : null,
      basisPersona: typeof rawMember.basisPersona === 'string' ? rawMember.basisPersona : null,
      ephemeral: Boolean(rawMember.ephemeral),
      skill: typeof rawMember.skill === 'string' ? rawMember.skill : null,
      writes,
      owns,
      checks,
    });
  }

  let gitTrailer = null;
  if (typeof resolvedPlan.gitTrailer === 'string' && resolvedPlan.gitTrailer.trim()) {
    gitTrailer = resolvedPlan.gitTrailer.trim();
  } else {
    gitTrailer = formatGitTrailer(normalizedMembers);
  }

  return {
    name: planName,
    members: normalizedMembers,
    gitTrailer,
  };
}

/**
 * Merge multiple normalized wave plans from a multi-wave `planFullCrewAudit`
 * object into a single normalized plan (used when auditing a combined board
 * targeting `auditPlan.name` or reporting parse errors).
 */
function mergeNormalizedWavePlans(waves, planName) {
  const byHandle = new Map();
  const mergedMembers = [];

  for (const wave of waves) {
    for (const member of wave.members) {
      const existing = byHandle.get(member.handle);
      if (!existing) {
        const clone = {
          ...member,
          owns: [...member.owns],
          checks: [...member.checks],
        };
        byHandle.set(member.handle, clone);
        mergedMembers.push(clone);
        continue;
      }
      if (existing.kind === 'monitor' && member.kind === 'monitor') {
        continue;
      }
      if (existing.kind === 'verifier' && member.kind === 'verifier') {
        existing.writes = existing.writes || member.writes;
        for (const p of member.owns) {
          if (!existing.owns.includes(p)) {
            existing.owns.push(p);
          }
        }
        if (existing.owns.length > MAX_MEMBER_OWNS) {
          throw new Error(
            `Invalid plan: member '${member.handle}' merged owns count ${existing.owns.length} exceeds maximum ${MAX_MEMBER_OWNS}`
          );
        }
        for (const target of member.checks) {
          if (!existing.checks.includes(target)) {
            existing.checks.push(target);
          }
        }
        if (existing.checks.length > MAX_MEMBER_CHECKS) {
          throw new Error(
            `Invalid plan: member '${member.handle}' merged checks count ${existing.checks.length} exceeds maximum ${MAX_MEMBER_CHECKS}`
          );
        }
        continue;
      }
      throw new Error(`Invalid plan: duplicate member handle '${member.handle}' across waves`);
    }
  }

  if (mergedMembers.length > MAX_PLAN_MEMBERS) {
    throw new Error(
      `Invalid plan: merged member count ${mergedMembers.length} exceeds maximum ${MAX_PLAN_MEMBERS}`
    );
  }

  return {
    name: planName,
    members: mergedMembers,
    gitTrailer: formatGitTrailer(mergedMembers),
  };
}

/**
 * Validate and normalize either a single flashmob plan / FlashmobRequest or a
 * multi-wave `planFullCrewAudit` output (`{ waves: [{ flashmob, plan }, ...] }`).
 */
function normalizeAuditPlanInput(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new Error('Invalid plan: expected a validated flashmob plan object');
  }
  const hasWaves = plan.waves !== undefined;
  const hasMembers = plan.members !== undefined;
  const hasSlices = plan.slices !== undefined;
  if (!hasWaves) {
    return { isMultiWave: false, plan: normalizePlanInput(plan) };
  }
  if (hasMembers || hasSlices) {
    throw new Error('Invalid plan: provide only one of members, slices, or waves');
  }
  if (!Array.isArray(plan.waves) || plan.waves.length === 0) {
    throw new Error('Invalid plan: waves must be a non-empty array');
  }
  if (plan.waves.length > MAX_AUDIT_PLAN_WAVES) {
    throw new Error(
      `Invalid plan: wave count ${plan.waves.length} exceeds maximum ${MAX_AUDIT_PLAN_WAVES}`
    );
  }

  let planName = null;
  if (plan.name !== undefined && plan.name !== null) {
    if (typeof plan.name !== 'string' || !slugOk(plan.name)) {
      throw new Error(`Invalid plan: name '${String(plan.name)}' is not a lowercase slug`);
    }
    planName = plan.name;
  }

  const normalizedWaves = [];
  for (let i = 0; i < plan.waves.length; i += 1) {
    const wave = plan.waves[i];
    if (!wave || typeof wave !== 'object' || Array.isArray(wave)) {
      throw new Error(`Invalid plan: wave[${i}] must be an object`);
    }
    let waveFlashmob = null;
    if (wave.flashmob !== undefined && wave.flashmob !== null) {
      if (typeof wave.flashmob !== 'string' || !slugOk(wave.flashmob)) {
        throw new Error(`Invalid plan: wave[${i}] flashmob '${String(wave.flashmob)}' is not a lowercase slug`);
      }
      waveFlashmob = wave.flashmob;
    }
    const normalizedWavePlan = normalizePlanInput(wave.plan);
    if (waveFlashmob && normalizedWavePlan.name && waveFlashmob !== normalizedWavePlan.name) {
      throw new Error(
        `Invalid plan: wave[${i}] flashmob '${waveFlashmob}' does not match wave plan name '${normalizedWavePlan.name}'`
      );
    }
    normalizedWaves.push({
      ...normalizedWavePlan,
      name: normalizedWavePlan.name || waveFlashmob,
    });
  }

  return {
    isMultiWave: true,
    name: planName,
    waves: normalizedWaves,
  };
}

function selectNormalizedPlanForBoard(planBundle, boardFlashmob) {
  if (!planBundle) return null;
  if (!planBundle.isMultiWave) return planBundle.plan;
  if (boardFlashmob) {
    const exact = planBundle.waves.find((w) => w.name === boardFlashmob);
    if (exact) return exact;
    if (planBundle.waves.length === 1) return planBundle.waves[0];
    if (planBundle.name && boardFlashmob === planBundle.name) {
      return mergeNormalizedWavePlans(planBundle.waves, planBundle.name);
    }
    return {
      ...planBundle.waves[0],
      name: planBundle.name || planBundle.waves[0].name,
    };
  }
  if (planBundle.waves.length === 1) return planBundle.waves[0];
  return mergeNormalizedWavePlans(planBundle.waves, planBundle.name || planBundle.waves[0].name);
}

/**
 * Verify Gate 1 (Disjoint Writer Ownership): every write-enabled worker
 * declares at least one valid owned path, and no two distinct write-enabled
 * members declare overlapping owned paths (ASCII case-insensitive).
 */
function checkDisjointWriterOwnership(members) {
  const writers = members.filter((m) => m.kind === 'worker' && m.writes === true);
  for (const writer of writers) {
    if (writer.hasInvalidOwns === true) return false;
    if (!Array.isArray(writer.owns) || writer.owns.length === 0) return false;
  }
  for (let i = 0; i < writers.length; i += 1) {
    for (let j = i + 1; j < writers.length; j += 1) {
      for (const leftPath of writers[i].owns) {
        for (const rightPath of writers[j].owns) {
          if (pathsConflict(leftPath, rightPath)) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

/**
 * Count `verifier -> worker -> verifier` review loops for a `(slice, verifier)`
 * pair across the ordered board posts.
 *
 * State machine:
 * - `init` + worker post -> `worker_posted`
 * - `worker_posted` + relevant verifier post -> `verifier_posted`
 * - `verifier_posted` + worker post -> `worker_replied`
 * - `worker_replied` + relevant verifier post -> `rounds += 1`, `verifier_posted`
 *
 * Note: Verifier posts arriving while `stage === 'init'` (before the worker has
 * posted, e.g. a 1:4 verifier reviewing an earlier sibling slice) do NOT start
 * a review loop for this slice.
 *
 * A verifier post is relevant to `slice` when `post.from === verifier` and
 * `post.to === slice || post.to === 'coordinator' || post.to === 'all'`.
 */
function countReviewRoundsForSlice(posts, sliceHandle, verifierHandle) {
  let stage = 'init';
  let rounds = 0;

  for (const post of posts) {
    if (post.from === sliceHandle) {
      if (stage === 'verifier_posted') {
        stage = 'worker_replied';
      } else if (stage === 'init') {
        stage = 'worker_posted';
      }
    } else if (
      post.from === verifierHandle &&
      (post.to === sliceHandle || post.to === 'coordinator' || post.to === 'all')
    ) {
      if (stage === 'worker_replied') {
        rounds += 1;
        stage = 'verifier_posted';
      } else if (stage === 'worker_posted') {
        stage = 'verifier_posted';
      }
    }
  }

  return rounds;
}

function normalizeUnknownSender(raw) {
  return {
    postNumber: Number.isInteger(raw && raw.postNumber) && raw.postNumber > 0 ? raw.postNumber : 0,
    from: sanitizeBoundedString(raw && raw.from !== undefined ? raw.from : '', MAX_HANDLE_LENGTH),
    to: sanitizeBoundedString(raw && raw.to !== undefined ? raw.to : '', MAX_HANDLE_LENGTH),
  };
}

function normalizeReviewRoundExceeded(raw) {
  return {
    slice: sanitizeBoundedString(raw && raw.slice !== undefined ? raw.slice : '', MAX_HANDLE_LENGTH),
    verifier: sanitizeBoundedString(raw && raw.verifier !== undefined ? raw.verifier : '', MAX_HANDLE_LENGTH),
    rounds: Number.isInteger(raw && raw.rounds) && raw.rounds >= 0 ? raw.rounds : 0,
    maxReviewRounds:
      Number.isInteger(raw && raw.maxReviewRounds) && raw.maxReviewRounds >= 0
        ? raw.maxReviewRounds
        : DEFAULT_MAX_REVIEW_ROUNDS,
  };
}

function compareUnknownSenders(a, b) {
  if (a.postNumber !== b.postNumber) return a.postNumber - b.postNumber;
  const cmp = lexCompare(a.from, b.from);
  if (cmp !== 0) return cmp;
  return lexCompare(a.to, b.to);
}

function compareReviewRoundsExceeded(a, b) {
  let cmp = lexCompare(a.slice, b.slice);
  if (cmp !== 0) return cmp;
  cmp = lexCompare(a.verifier, b.verifier);
  if (cmp !== 0) return cmp;
  return b.rounds - a.rounds;
}

/**
 * Deterministically sort and prune board audit diagnostic arrays so that
 * `Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes`.
 */
function capBoardAuditReport(report, maxBytes = MAX_BOARD_AUDIT_OUTPUT_BYTES) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new Error('Invalid board audit report: expected an object');
  }
  const effectiveMaxBytes = validateMaxBytes(maxBytes);

  const missingWorkers = (Array.isArray(report.missingWorkers) ? report.missingWorkers : [])
    .map((h) => sanitizeBoundedString(h, MAX_HANDLE_LENGTH))
    .sort(lexCompare);
  const missingVerifiers = (Array.isArray(report.missingVerifiers) ? report.missingVerifiers : [])
    .map((h) => sanitizeBoundedString(h, MAX_HANDLE_LENGTH))
    .sort(lexCompare);
  const unverifiedSlices = (Array.isArray(report.unverifiedSlices) ? report.unverifiedSlices : [])
    .map((h) => sanitizeBoundedString(h, MAX_HANDLE_LENGTH))
    .sort(lexCompare);
  const reviewRoundsExceeded = (
    Array.isArray(report.reviewRoundsExceeded) ? report.reviewRoundsExceeded : []
  )
    .map(normalizeReviewRoundExceeded)
    .sort(compareReviewRoundsExceeded);
  const unknownSenders = (Array.isArray(report.unknownSenders) ? report.unknownSenders : [])
    .map(normalizeUnknownSender)
    .sort(compareUnknownSenders);

  const priorOmitted =
    Number.isInteger(report.omittedCount) && report.omittedCount > 0 ? report.omittedCount : 0;

  const base = {
    schemaVersion: Number.isInteger(report.schemaVersion) ? report.schemaVersion : SCHEMA_VERSION,
    flashmob:
      typeof report.flashmob === 'string' && report.flashmob.trim()
        ? sanitizeBoundedString(report.flashmob, MAX_HANDLE_LENGTH)
        : null,
    postCount: Number.isInteger(report.postCount) && report.postCount >= 0 ? report.postCount : 0,
    readyToLand: Boolean(report.readyToLand),
    gates: {
      disjointOwnership: Boolean(report.gates && report.gates.disjointOwnership),
      verified1to4: Boolean(report.gates && report.gates.verified1to4),
      idempotentBoard: Boolean(report.gates && report.gates.idempotentBoard),
    },
  };

  const recommendedGitTrailer =
    typeof report.recommendedGitTrailer === 'string' && report.recommendedGitTrailer.trim()
      ? sanitizeBoundedString(report.recommendedGitTrailer, MAX_TRAILER_LENGTH)
      : null;

  const boardError =
    report.boardError && typeof report.boardError === 'object'
      ? {
          code: sanitizeBoundedString(report.boardError.code || 'BoardError', MAX_ERROR_CODE_LENGTH),
          message: sanitizeBoundedString(report.boardError.message || 'Invalid board', MAX_ERROR_MESSAGE_LENGTH),
        }
      : null;

  const turnCapAlerts = (Array.isArray(report.turnCapAlerts) ? report.turnCapAlerts : [])
    .slice(0, 12)
    .map((a) => ({
      handle: sanitizeBoundedString(a && a.handle !== undefined ? a.handle : 'unknown', MAX_HANDLE_LENGTH),
      postNumber: Number.isInteger(a && a.postNumber) && a.postNumber > 0 ? a.postNumber : 0,
      ...(Number.isInteger(a && a.turns) ? { turns: a.turns } : {}),
      ...(Number.isInteger(a && a.limit) ? { limit: a.limit } : {}),
      message: sanitizeBoundedString(a && a.message !== undefined ? a.message : 'Agent hit turn cap', 140),
    }));

  const graphAlerts = (Array.isArray(report.graphAlerts) ? report.graphAlerts : [])
    .slice(0, 12)
    .map((a) => ({
      handle: sanitizeBoundedString(a && a.handle !== undefined ? a.handle : 'unknown', MAX_HANDLE_LENGTH),
      postNumber: Number.isInteger(a && a.postNumber) && a.postNumber > 0 ? a.postNumber : 0,
      message: sanitizeBoundedString(a && a.message !== undefined ? a.message : 'GRAPH-ABSENT', 160),
    }));

  const buildCandidate = (mw, mv, us, rre, unk, truncated, omittedCount, includeTurnCapAlerts = true) => {
    const obj = {
      ...base,
      missingWorkers: mw,
      missingVerifiers: mv,
      unverifiedSlices: us,
      unknownSenders: unk,
      reviewRoundsExceeded: rre,
      ...(includeTurnCapAlerts && turnCapAlerts.length > 0 ? { turnCapAlerts } : {}),
      ...(includeTurnCapAlerts && graphAlerts.length > 0 ? { graphAlerts } : {}),
      recommendedGitTrailer,
      truncated,
      omittedCount,
    };
    if (boardError) {
      obj.boardError = boardError;
    }
    return obj;
  };

  const totalItems =
    missingWorkers.length +
    missingVerifiers.length +
    unverifiedSlices.length +
    reviewRoundsExceeded.length +
    unknownSenders.length +
    priorOmitted;

  const fullCandidate = buildCandidate(
    missingWorkers,
    missingVerifiers,
    unverifiedSlices,
    reviewRoundsExceeded,
    unknownSenders,
    priorOmitted > 0 || Boolean(report.truncated),
    priorOmitted
  );

  if (Buffer.byteLength(JSON.stringify(fullCandidate), 'utf8') <= effectiveMaxBytes) {
    return fullCandidate;
  }

  const emptyEnvelope = buildCandidate([], [], [], [], [], totalItems > 0 || Boolean(report.truncated), totalItems, false);
  const emptyBytes = Buffer.byteLength(JSON.stringify(emptyEnvelope), 'utf8');
  if (emptyBytes > effectiveMaxBytes) {
    throw new Error(
      `Invalid maxBytes: ${effectiveMaxBytes} bytes is too small to fit empty board audit report envelope (${emptyBytes} bytes)`
    );
  }

  const lists = [
    missingWorkers,
    missingVerifiers,
    unverifiedSlices,
    reviewRoundsExceeded,
    unknownSenders,
  ];
  const presentCount =
    missingWorkers.length +
    missingVerifiers.length +
    unverifiedSlices.length +
    reviewRoundsExceeded.length +
    unknownSenders.length;

  const sliceByTotal = (keepCount) => {
    let remaining = keepCount;
    const out = [];
    for (const list of lists) {
      const take = Math.min(list.length, remaining);
      out.push(list.slice(0, take));
      remaining -= take;
    }
    const omitted = totalItems - keepCount;
    return buildCandidate(out[0], out[1], out[2], out[3], out[4], omitted > 0 || Boolean(report.truncated), omitted);
  };

  let lo = 0;
  let hi = presentCount;
  let best = emptyEnvelope;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = sliceByTotal(mid);
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= effectiveMaxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return best;
}

/**
 * Deterministically audit a CrewFlashMob board against all 3 landing gates.
 *
 * Options:
 * - `boardText` (string, required): Raw contents of `.crew/flashmob/<slug>/board.md`.
 * - `plan` (object, optional): Validated flashmob plan (or FlashmobRequest). When omitted,
 *   roster and verifier assignments are extracted from Post #1 and coordinator briefs.
 * - `maxReviewRounds` (integer, default `3`): Max allowed `verifier -> worker -> verifier`
 *   loops per slice before flagging `reviewRoundsExceeded`.
 * - `maxBytes` (integer, default `8192`): Strict UTF-8 JSON output cap.
 */
function auditBoard(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid auditBoard arguments: expected an options object');
  }

  const { boardText, plan, maxReviewRounds, maxBytes } = options;
  if (typeof boardText !== 'string') {
    throw new Error('Invalid boardText: expected a string');
  }
  if (Buffer.byteLength(boardText, 'utf8') > MAX_BOARD_TEXT_BYTES) {
    throw new Error(`Invalid boardText: exceeds ${MAX_BOARD_TEXT_BYTES} byte limit`);
  }

  const effectiveMaxRounds = validateMaxReviewRounds(maxReviewRounds);
  const effectiveMaxBytes = validateMaxBytes(maxBytes);
  const planBundle = plan !== undefined && plan !== null ? normalizeAuditPlanInput(plan) : null;

  // Step 1: Parse board via `parseBoard` (Gate 3 idempotent closed-marker sequence 1..200).
  let parsedBoard = null;
  let boardError = null;
  try {
    parsedBoard = parseBoard(boardText);
  } catch (err) {
    if (err instanceof FlashmobError) {
      boardError = { code: err.code || 'BoardError', message: err.message || 'Invalid board' };
    } else {
      throw err;
    }
  }

  // Handle parse failure cleanly: return structured gate failure report.
  if (!parsedBoard) {
    const normalizedPlan = selectNormalizedPlanForBoard(planBundle, null);
    const members = normalizedPlan ? normalizedPlan.members : [];
    const workers = members.filter((m) => m.kind === 'worker');
    const verifiers = members.filter((m) => m.kind === 'verifier');
    const checkedSlices = new Set();
    for (const v of verifiers) {
      for (const s of v.checks) checkedSlices.add(s);
    }
    for (const w of workers) {
      if (w.writes) checkedSlices.add(w.handle);
    }

    const disjointOwnership =
      normalizedPlan !== null && workers.length > 0 && checkDisjointWriterOwnership(members);

    return capBoardAuditReport(
      {
        schemaVersion: SCHEMA_VERSION,
        flashmob: normalizedPlan ? normalizedPlan.name : null,
        postCount: 0,
        readyToLand: false,
        gates: {
          disjointOwnership,
          verified1to4: false,
          idempotentBoard: false,
        },
        missingWorkers: workers.map((w) => w.handle).sort(lexCompare),
        missingVerifiers: verifiers.map((v) => v.handle).sort(lexCompare),
        unverifiedSlices: [...checkedSlices].sort(lexCompare),
        unknownSenders: [],
        reviewRoundsExceeded: [],
        recommendedGitTrailer: normalizedPlan ? normalizedPlan.gitTrailer : null,
        truncated: false,
        omittedCount: 0,
        boardError,
      },
      effectiveMaxBytes
    );
  }

  const { flashmob, posts } = parsedBoard;
  const normalizedPlan = selectNormalizedPlanForBoard(planBundle, flashmob);

  // Check board vs plan flashmob slug consistency.
  if (normalizedPlan && normalizedPlan.name && normalizedPlan.name !== flashmob) {
    boardError = {
      code: 'BoardFlashmob',
      message: `Board flashmob '${flashmob}' does not match plan name '${normalizedPlan.name}'`,
    };
  }

  // Step 2: Determine roster members (from plan when supplied, otherwise from Post #1 + briefs).
  let members = [];
  let rosterValid = false;
  let recommendedGitTrailer = null;

  if (normalizedPlan) {
    members = normalizedPlan.members;
    rosterValid = members.length > 0;
    recommendedGitTrailer = normalizedPlan.gitTrailer;
  } else {
    const extracted = parseRosterFromBoard(parsedBoard);
    rosterValid = extracted.valid;
    members = extracted.members;
    if (!extracted.valid && !boardError) {
      boardError = { code: 'InvalidRoster', message: extracted.error };
    }
    if (rosterValid) {
      recommendedGitTrailer = formatGitTrailer(members);
    }
  }

  const workers = members.filter((m) => m.kind === 'worker');
  const verifiers = members.filter((m) => m.kind === 'verifier');
  const workerHandleSet = new Set(workers.map((w) => w.handle));

  // Step 3: Spoofed-handle rejection (`unknownSenders`).
  const allowedSenders = new Set(['coordinator']);
  for (const m of members) {
    allowedSenders.add(m.handle);
  }

  const unknownSenders = [];
  const postsBySender = new Map();
  for (const post of posts) {
    if (rosterValid && !allowedSenders.has(post.from)) {
      unknownSenders.push({
        postNumber: post.number,
        from: post.from,
        to: post.to,
      });
    }
    let list = postsBySender.get(post.from);
    if (!list) {
      list = [];
      postsBySender.set(post.from, list);
    }
    list.push(post);
  }

  // Step 4: Worker receipt coverage (`missingWorkers`).
  const missingWorkers = [];
  const latestWorkerPostNumber = new Map();
  for (const worker of workers) {
    const workerPosts = postsBySender.get(worker.handle) || [];
    if (workerPosts.length === 0) {
      missingWorkers.push(worker.handle);
    } else {
      latestWorkerPostNumber.set(worker.handle, workerPosts[workerPosts.length - 1].number);
    }
  }

  // Step 5: 1:4 Verifier coverage (`missingVerifiers`, `unverifiedSlices`) & Review Round Cap (`reviewRoundsExceeded`).
  const missingVerifiers = [];
  const unverifiedSliceSet = new Set();
  const reviewRoundsExceeded = [];
  const sliceAssignedVerifiers = new Map();

  let verifiersReadOnly = true;
  let verifierGroupSizesOk = true;

  for (const verifier of verifiers) {
    if (verifier.writes === true) {
      verifiersReadOnly = false;
    }
    if (verifier.checks.length > VERIFIER_GROUP_LIMIT) {
      verifierGroupSizesOk = false;
    }

    const verifierPosts = postsBySender.get(verifier.handle) || [];
    if (verifierPosts.length === 0) {
      missingVerifiers.push(verifier.handle);
    }

    for (const sliceHandle of verifier.checks) {
      let assigned = sliceAssignedVerifiers.get(sliceHandle);
      if (!assigned) {
        assigned = [];
        sliceAssignedVerifiers.set(sliceHandle, assigned);
      }
      assigned.push(verifier.handle);

      const workerLastNum = latestWorkerPostNumber.get(sliceHandle);
      if (workerLastNum === undefined) {
        // Worker never posted, so this checked slice cannot have a post-completion verdict.
        unverifiedSliceSet.add(sliceHandle);
        continue;
      }

      const verdictsAfterWorker = verifierPosts.filter(
        (post) =>
          post.number > workerLastNum &&
          (post.to === sliceHandle || post.to === 'coordinator' || post.to === 'all')
      );
      const latestVerdict =
        verdictsAfterWorker.length > 0 ? verdictsAfterWorker[verdictsAfterWorker.length - 1] : null;
      const hasApprovedVerdictAfterWorker =
        latestVerdict !== null && !isRejectionVerdictBody(latestVerdict.body);
      if (!hasApprovedVerdictAfterWorker) {
        unverifiedSliceSet.add(sliceHandle);
      }

      const rounds = countReviewRoundsForSlice(posts, sliceHandle, verifier.handle);
      if (rounds > effectiveMaxRounds) {
        reviewRoundsExceeded.push({
          slice: sliceHandle,
          verifier: verifier.handle,
          rounds,
          maxReviewRounds: effectiveMaxRounds,
        });
      }
    }
  }

  // Any write-enabled worker slice (whose basis has a checker) with no assigned verifier is unverified (Gate 2).
  for (const worker of workers) {
    if (worker.writes && worker.basisPersona !== 'rainmaker' && !sliceAssignedVerifiers.has(worker.handle)) {
      unverifiedSliceSet.add(worker.handle);
    }
  }

  // Ensure every checked slice references an actual declared worker (fail closed on dangling check targets).
  let allCheckTargetsValid = true;
  for (const sliceHandle of sliceAssignedVerifiers.keys()) {
    if (!workerHandleSet.has(sliceHandle)) {
      allCheckTargetsValid = false;
      unverifiedSliceSet.add(sliceHandle);
    }
  }

  const unverifiedSlices = [...unverifiedSliceSet].sort(lexCompare);

  // Step 6: Compute all 3 Gates & overall Landing Readiness.
  const disjointOwnership = rosterValid && workers.length > 0 && checkDisjointWriterOwnership(members);
  const idempotentBoard = boardError === null && rosterValid && unknownSenders.length === 0;
  const verified1to4 =
    boardError === null &&
    rosterValid &&
    verifiersReadOnly &&
    verifierGroupSizesOk &&
    allCheckTargetsValid &&
    missingVerifiers.length === 0 &&
    unverifiedSlices.length === 0 &&
    reviewRoundsExceeded.length === 0;

  const readyToLand =
    disjointOwnership &&
    verified1to4 &&
    idempotentBoard &&
    missingWorkers.length === 0 &&
    missingVerifiers.length === 0 &&
    unverifiedSlices.length === 0 &&
    unknownSenders.length === 0 &&
    reviewRoundsExceeded.length === 0;

  const turnCapAlerts = detectTurnCapAlertsInPosts(posts);
  const graphAlerts = detectGraphAbsentAlertsInPosts(posts);

  return capBoardAuditReport(
    {
      schemaVersion: SCHEMA_VERSION,
      flashmob,
      postCount: posts.length,
      readyToLand,
      gates: {
        disjointOwnership,
        verified1to4,
        idempotentBoard,
      },
      missingWorkers,
      missingVerifiers,
      unverifiedSlices,
      unknownSenders,
      reviewRoundsExceeded,
      ...(turnCapAlerts.length > 0 ? { turnCapAlerts } : {}),
      ...(graphAlerts.length > 0 ? { graphAlerts } : {}),
      recommendedGitTrailer,
      truncated: false,
      omittedCount: 0,
      boardError,
    },
    effectiveMaxBytes
  );
}

module.exports = {
  SCHEMA_VERSION,
  MAX_BOARD_AUDIT_OUTPUT_BYTES,
  DEFAULT_MAX_REVIEW_ROUNDS,
  MAX_ALLOWED_REVIEW_ROUNDS,
  VERIFIER_GROUP_LIMIT,
  TURN_CAP_ALERT_PHRASES,
  detectTurnCapAlertsInPosts,
  detectGraphAbsentAlertsInPosts,
  isRejectionVerdictBody,
  normalizePlanInput,
  normalizeAuditPlanInput,
  selectNormalizedPlanForBoard,
  checkDisjointWriterOwnership,
  parseRosterFromBoard,
  countReviewRoundsForSlice,
  capBoardAuditReport,
  auditBoard,
};
