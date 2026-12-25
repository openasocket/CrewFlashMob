'use strict';
/**
 * Zero-Dependency Dynamic Domain Expert Forge, Editable `.md` Persona Codec,
 * Smart Archetype Verifier-Pairing & 3-Tier Overlay Registry (`lib/domain-forge.js`).
 *
 * Implements `docs/DOMAIN-FORGE-CONTRACT.md`:
 *   1. Five structural archetypes (`FORGE_ARCHETYPES`) + smart `selectVerifierPairing()`.
 *   2. Deterministic single-file Markdown + YAML frontmatter codec (`crew.agent.v1`)
 *      with content-hash edit protection and fail-closed validation.
 *   3. 3-tier overlay registry (`session -> project -> global`) using `lib/fs-safe.js`.
 *   4. Tier-1 succinct topic-check prompt builder (`<= 4096 B`), O(N) response parser,
 *      and deterministic `.md` persona scaffolder (`crew.topic-check.v1`).
 *   5. Lessons-driven invariant / anti-pattern evolution proposals (`$0.00` tokens).
 *
 * Pure Node.js >= 18 stdlib only. Strictly O(N) linear parsing (ReDoS-safe).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const {
  OFFICIAL_HANDLES,
  LANE_SPECS,
  CHECKERS,
  slugOk,
} = require('./flashmob');

const RESERVED_HANDLES = Object.freeze(new Set(['all', 'coordinator', 'monitor', 'verifier']));
const { ROSTER_DIRECTORY, PERSONA_PIPELINE_PRIORITY } = require('./roster');
const { encodeToon } = require('./toon-format');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  getHomeDir,
  isEphemeralTempPath,
  isPathInsideDir,
  readRegularFileBounded,
  resolveCrewConfigDir,
  withExclusiveLock,
  writeAtomicNoFollow,
} = require('./fs-safe');
const {
  MAX_LESSONS_FILE_BYTES,
  MAX_LESSON_LINE_BYTES,
  resolveRepoLessonsPath,
  resolveGlobalLessonsPath,
} = require('./lessons-store');

const FORGED_AGENT_SCHEMA = 'crew.agent.v1';
const TOPIC_CHECK_SCHEMA = 'crew.topic-check.v1';

// Axis A caps (LLM-facing CLI `--json` stdout & inline prompts/directives; docs/LIMITS-AND-CAPS.md)
const MAX_FORGE_OUTPUT_BYTES = 8192;
const MAX_TOPIC_CHECK_PROMPT_BYTES = 4096;
const MAX_FORGED_DIRECTIVE_BYTES = 512;

// Axis B caps (disk persona `.md` files, per-tier scan limits, and per-plan forged slice cap)
const MAX_FORGED_AGENT_FILE_BYTES = 16 * 1024; // Mirrors MAX_CONFIG_FILE_BYTES (16384 B)
const MAX_CUSTOM_AGENTS_PER_TIER = 128;
const MAX_FORGED_SLICES_PER_PLAN = 4;

const MAX_SECTION_ITEMS = 16;
const MAX_SECTION_ITEM_CHARS = 320;
const MAX_SKILLS_PER_AGENT = 12;
const MAX_TOOL_GAPS_PER_AGENT = 8;
const MAX_SUBTOPICS = 8;
const MAX_KEEP_EXISTING = 12;
const MAX_LENS_CHARS = 240;

const VALID_ARCHETYPES = Object.freeze([
  'strategist',
  'investigator',
  'producer',
  'verifier',
  'synthesizer',
]);
const VALID_ARCHETYPE_SET = new Set(VALID_ARCHETYPES);

const VALID_TOOLING_NEEDS = Object.freeze(['none', 'optional', 'required']);
const VALID_TOOLING_NEED_SET = new Set(VALID_TOOLING_NEEDS);

const VALID_ORIGINS = Object.freeze(['forged', 'edited', 'promoted']);
const VALID_ORIGIN_SET = new Set(VALID_ORIGINS);

const VALID_FORGE_MODES = Object.freeze(['confirm', 'auto', 'off']);
const VALID_FORGE_MODE_SET = new Set(VALID_FORGE_MODES);

const VALID_ROSTER_FITS = Object.freeze(['strong', 'partial', 'gap']);
const VALID_ROSTER_FIT_SET = new Set(VALID_ROSTER_FITS);

const VALID_AGENT_SCOPES = Object.freeze(['session', 'project', 'global']);
const VALID_AGENT_SCOPE_SET = new Set(VALID_AGENT_SCOPES);

const FORGE_ARCHETYPES = Object.freeze({
  strategist: Object.freeze({
    id: 'strategist',
    priority: 25,
    minPriority: 20,
    maxPriority: 190,
    writesAllowed: true,
    nonCodeOnly: true,
    writingVoice: true,
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    defaultRole: 'decompose',
  }),
  investigator: Object.freeze({
    id: 'investigator',
    priority: 40,
    minPriority: 20,
    maxPriority: 190,
    writesAllowed: true,
    nonCodeOnly: false,
    writingVoice: false,
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    defaultRole: 'implement',
  }),
  producer: Object.freeze({
    id: 'producer',
    priority: 45,
    minPriority: 20,
    maxPriority: 190,
    writesAllowed: true,
    nonCodeOnly: false,
    writingVoice: false,
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    defaultRole: 'implement',
  }),
  verifier: Object.freeze({
    id: 'verifier',
    priority: 65,
    minPriority: 60,
    maxPriority: 190,
    writesAllowed: false,
    nonCodeOnly: true,
    writingVoice: false,
    allowedInWave1Divergence: false,
    allowedInWave2Sharpen: true,
    defaultRole: 'audit',
  }),
  synthesizer: Object.freeze({
    id: 'synthesizer',
    priority: 80,
    minPriority: 20,
    maxPriority: 190,
    writesAllowed: true,
    nonCodeOnly: true,
    writingVoice: true,
    allowedInWave1Divergence: true,
    allowedInWave2Sharpen: true,
    defaultRole: 'implement',
  }),
});

const BUILTIN_PERSONA_SUMMARIES = Object.freeze([
  Object.freeze({ id: 'headhoncho', handle: 'HeadHoncho', priority: PERSONA_PIPELINE_PRIORITY.headhoncho, summary: 'Executive coordinator & cross-cutting decision synthesis (read-only)' }),
  Object.freeze({ id: 'rainmaker', handle: 'RainMaker', priority: PERSONA_PIPELINE_PRIORITY.rainmaker, summary: 'Product value, commercial incentives & MVP scope cutline (read-only)' }),
  Object.freeze({ id: 'propellerhead', handle: 'PropellerHead', priority: PERSONA_PIPELINE_PRIORITY.propellerhead, summary: 'System architecture, acyclic DAG decomposition & root-cause invariants' }),
  Object.freeze({ id: 'neckbeard', handle: 'NeckBeard', priority: PERSONA_PIPELINE_PRIORITY.neckbeard, summary: 'Core backend/systems code, state stores, determinism & hermetic tests' }),
  Object.freeze({ id: 'hipster', handle: 'Hipster', priority: PERSONA_PIPELINE_PRIORITY.hipster, summary: 'Frontend UI/UX craft, responsive layouts & WCAG 2.1 AA accessibility' }),
  Object.freeze({ id: 'edgelord', handle: 'EdgeLord', priority: PERSONA_PIPELINE_PRIORITY.edgelord, summary: 'Adversarial boundary/edge-case red-team verifier (read-only)' }),
  Object.freeze({ id: 'infrasmith', handle: 'InfraSmith', priority: PERSONA_PIPELINE_PRIORITY.infrasmith, summary: 'CLI, CI/CD, deployment topology, observability & runtime ops' }),
  Object.freeze({ id: 'storyteller', handle: 'StoryTeller', priority: PERSONA_PIPELINE_PRIORITY.storyteller, summary: 'Technical narrative, positioning, docs clarity & launch copy' }),
  Object.freeze({ id: 'cloutchaser', handle: 'CloutChaser', priority: PERSONA_PIPELINE_PRIORITY.cloutchaser, summary: 'Organic distribution loops, developer adoption & shareable artifacts' }),
  Object.freeze({ id: 'userchamp', handle: 'UserChamp', priority: PERSONA_PIPELINE_PRIORITY.userchamp, summary: 'Real-world user workflow friction, support triage & trust recovery' }),
  Object.freeze({ id: 'redline', handle: 'RedLine', priority: PERSONA_PIPELINE_PRIORITY.redline, summary: 'Legal, privacy, licensing, compliance & policy boundary audit (read-only)' }),
  Object.freeze({ id: 'measureup', handle: 'MeasureUp', priority: PERSONA_PIPELINE_PRIORITY.measureup, summary: 'KPI instrumentation, falsifiable experiments & statistical metrics' }),
  Object.freeze({ id: 'pacemaker', handle: 'PaceMaker', priority: PERSONA_PIPELINE_PRIORITY.pacemaker, summary: 'Delivery sequencing, de-risked milestones & dependency removal' }),
  Object.freeze({ id: 'dealmaker', handle: 'DealMaker', priority: PERSONA_PIPELINE_PRIORITY.dealmaker, summary: 'B2B packaging, enterprise buyer objections & commercial structuring' }),
  Object.freeze({ id: 'tinfoil', handle: 'TinFoil', priority: PERSONA_PIPELINE_PRIORITY.tinfoil, summary: 'Zero-trust AppSec, symlink/injection/egress threat audit (read-only)' }),
  Object.freeze({ id: 'cipherpunk', handle: 'CipherPunk', priority: PERSONA_PIPELINE_PRIORITY.cipherpunk, summary: 'Cryptographic agility, vetted primitives & post-quantum envelopes' }),
]);

const OFFICIAL_PERSONA_KEYS = Object.freeze(
  Object.keys(OFFICIAL_HANDLES).map((k) => k.toLowerCase())
);

const OFFICIAL_ID_LOWER_SET = new Set([
  ...OFFICIAL_PERSONA_KEYS,
  'flashmob',
  'crew-flashmob',
  'crew-plan',
  'crew-mob',
  'crew-brainstorm',
  'crew-teams',
  'brainstorm',
  'crew',
]);

const OFFICIAL_HANDLE_LOWER_SET = new Set([
  ...Object.values(OFFICIAL_HANDLES).map((h) => h.toLowerCase()),
  'crewflashmob',
  ...Array.from(RESERVED_HANDLES).map((h) => h.toLowerCase()),
]);

const OFFICIAL_COLLAPSED_HANDLE_SET = new Set(
  [...OFFICIAL_HANDLE_LOWER_SET, ...OFFICIAL_ID_LOWER_SET].map((h) => h.replace(/[^a-z0-9]/g, ''))
);

const BUILTIN_LANE_SET = new Set(Object.keys(LANE_SPECS));
const BUILTIN_CHECKER_HANDLES = Object.freeze(CHECKERS.map((c) => c.handle.toLowerCase()));
const BUILTIN_CHECKER_SKILLS = Object.freeze(CHECKERS.map((c) => c.skill.toLowerCase()));
const BUILTIN_CHECKER_SET = new Set([...BUILTIN_CHECKER_HANDLES, ...BUILTIN_CHECKER_SKILLS]);

const ALLOWED_BUILTIN_VERIFIER_TARGETS = Object.freeze(
  new Set([
    ...BUILTIN_CHECKER_HANDLES,
    ...BUILTIN_CHECKER_SKILLS,
    'edgelord',
    'redline',
    'tinfoil',
    'cipherpunk',
  ])
);

const BUILTIN_HUD_CODES = Object.freeze(
  new Set(ROSTER_DIRECTORY.map((e) => e.code.toUpperCase()))
);

const EXPANDED_COLLAPSED_HANDLE_SET = new Set(
  [
    ...OFFICIAL_HANDLE_LOWER_SET,
    ...OFFICIAL_ID_LOWER_SET,
    ...BUILTIN_LANE_SET,
    ...BUILTIN_CHECKER_SET,
    ...Array.from(BUILTIN_HUD_CODES).map((c) => c.toLowerCase()),
  ].map((h) => h.replace(/[^a-z0-9]/g, ''))
);

function isFatalFsSecurityError(err) {
  if (!err) return false;
  if (err.code === 'ELOOP') return true;
  const msg = `${String(err.code || '')} ${String(err.message || '')}`;
  return /symlink|PathEscape|PathTraversal/i.test(msg);
}

const REGULATORY_DOMAIN_PREFIXES = Object.freeze([
  'legal.',
  'compliance.',
  'policy.',
  'regulatory.',
  'privacy.',
]);

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

class DomainForgeError extends Error {
  constructor(code, message, details = {}) {
    const strMsg = String(message || '');
    super(strMsg.startsWith(`[${code}]`) ? strMsg : `[${code}] ${strMsg}`);
    this.name = 'DomainForgeError';
    this.code = code;
    this.details = details;
  }
}

function hasLoneSurrogate(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function scrubLoneSurrogates(raw) {
  const s = String(raw ?? '');
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += s[i] + s[i + 1];
        i += 1;
      } else {
        out += '\ufffd';
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      out += '\ufffd';
    } else {
      out += s[i];
    }
  }
  return out;
}

function hasDisallowedDocumentControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasSingleLineControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function containsBoardCommentMarkers(str) {
  return str.includes('<!--') || str.includes('-->');
}

function sliceUtf8Bounded(text, maxBytes) {
  const s = scrubLoneSurrogates(text ?? '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1;
    if (Buffer.byteLength(s.slice(0, mid), 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  if (lo > 0) {
    const code = s.charCodeAt(lo - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      lo -= 1;
    }
  }
  return s.slice(0, lo);
}

function sanitizePromptLine(raw, maxChars = 240) {
  const s = scrubLoneSurrogates(raw ?? '');
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    const isBidi =
      code === 0x061c ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    if (isBidi) continue;
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      if (!prevSpace && out.length > 0) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += s[i];
      prevSpace = false;
    }
    if (out.length > maxChars + 16) break;
  }
  let clean = out.trim().replaceAll('<!--', '< !--').replaceAll('-->', '-- >');
  if (clean.length > maxChars) {
    clean = `${clean.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
  }
  return clean;
}

function isLowerSlugSegment(str, minLen, maxLen, allowDigitStart = false) {
  if (typeof str !== 'string' || str.length < minLen || str.length > maxLen) return false;
  const first = str.charCodeAt(0);
  const last = str.charCodeAt(str.length - 1);
  const isStartOk =
    (first >= 97 && first <= 122) || (allowDigitStart && first >= 48 && first <= 57);
  const isEndAlnum = (last >= 97 && last <= 122) || (last >= 48 && last <= 57);
  if (!isStartOk || !isEndAlnum) return false;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    const ok = (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45;
    if (!ok) return false;
  }
  return true;
}

/**
 * Validate a coarse 2-level `<category>.<specialty>` domain slug (e.g. `finance.forensic-accounting`, `creative.3d-modeling`).
 */
function validateDomainSlug(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'domain must be a string' };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) {
    return { ok: false, error: 'domain must be 5..64 chars in <category>.<specialty> format' };
  }
  const dotIdx = trimmed.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== trimmed.lastIndexOf('.')) {
    return { ok: false, error: `domain '${trimmed}' must have exact two-level <category>.<specialty> format` };
  }
  const category = trimmed.slice(0, dotIdx);
  const specialty = trimmed.slice(dotIdx + 1);
  if (!isLowerSlugSegment(category, 2, 28, false) || !isLowerSlugSegment(specialty, 2, 34, true)) {
    return {
      ok: false,
      error: `domain '${trimmed}' segments must be lowercase alphanumeric slugs (category 2..28 starting a-z; specialty 2..34 starting a-z0-9; ending a-z0-9)`,
    };
  }
  return { ok: true, value: `${category}.${specialty}`, category, specialty };
}

/**
 * Validate a forged/custom agent `id` slug, rejecting traversal, reserved handles,
 * official built-in persona IDs/prefixes, lane names, and built-in checker handles/skills.
 */
function validateCustomAgentId(rawId) {
  if (typeof rawId !== 'string') {
    return { ok: false, error: 'agent id must be a string' };
  }
  const id = rawId.trim();
  if (
    id.includes('/') ||
    id.includes('\\') ||
    id.includes('..') ||
    id.includes('\0') ||
    FORBIDDEN_PROTO_KEYS.has(id)
  ) {
    return { ok: false, error: `invalid agent id '${rawId}': path traversal or reserved prototype key` };
  }
  if (!slugOk(id)) {
    return {
      ok: false,
      error: `invalid agent id '${rawId}': expected 2..48 char lowercase slug (^[a-z][a-z0-9-]*[a-z0-9]$)`,
    };
  }
  if (RESERVED_HANDLES.has(id) || id.startsWith('verifier-')) {
    return { ok: false, error: `agent id '${id}' is reserved` };
  }
  if (
    OFFICIAL_ID_LOWER_SET.has(id) ||
    BUILTIN_LANE_SET.has(id) ||
    BUILTIN_CHECKER_SET.has(id) ||
    BUILTIN_HUD_CODES.has(id.toUpperCase())
  ) {
    return { ok: false, error: `agent id '${id}' collides with an official built-in Crew persona, lane, HUD code, or verifier` };
  }
  for (const officialId of OFFICIAL_PERSONA_KEYS) {
    if (id.startsWith(`${officialId}-`) || id.startsWith(`${officialId}_`)) {
      return { ok: false, error: `agent id '${id}' collides with official persona prefix '${officialId}-'` };
    }
  }
  for (const checkerToken of BUILTIN_CHECKER_SET) {
    if (id === checkerToken || id.startsWith(`${checkerToken}-`)) {
      return { ok: false, error: `agent id '${id}' collides with built-in verifier '${checkerToken}'` };
    }
  }
  return { ok: true, value: id };
}

function validateCustomHandle(rawHandle) {
  if (typeof rawHandle !== 'string') {
    return { ok: false, error: 'handle must be a string' };
  }
  const handle = rawHandle.trim();
  if (!handle || handle.length > 64 || handle.includes('  ') || hasSingleLineControlChars(handle)) {
    return { ok: false, error: 'handle must be 1..64 printable characters without consecutive spaces' };
  }
  if (containsBoardCommentMarkers(handle)) {
    return { ok: false, error: 'handle must not contain HTML comment delimiters' };
  }
  for (let i = 0; i < handle.length; i += 1) {
    const ch = handle.charCodeAt(i);
    const isAlnum =
      (ch >= 65 && ch <= 90) ||
      (ch >= 97 && ch <= 122) ||
      (ch >= 48 && ch <= 57);
    if (i === 0 && !isAlnum) {
      return { ok: false, error: `handle '${handle}' must start with an ASCII letter or digit` };
    }
    const isAllowedPunct = ch === 32 || ch === 46 || ch === 95 || ch === 45;
    if (!isAlnum && !isAllowedPunct) {
      return { ok: false, error: `handle '${handle}' contains disallowed character '${handle[i]}'` };
    }
  }
  const lower = handle.toLowerCase();
  const upper = handle.toUpperCase();
  const collapsed = lower.replace(/[^a-z0-9]/g, '');
  if (
    OFFICIAL_HANDLE_LOWER_SET.has(lower) ||
    OFFICIAL_ID_LOWER_SET.has(lower) ||
    OFFICIAL_COLLAPSED_HANDLE_SET.has(collapsed) ||
    EXPANDED_COLLAPSED_HANDLE_SET.has(collapsed) ||
    BUILTIN_LANE_SET.has(lower) ||
    BUILTIN_CHECKER_SET.has(lower) ||
    BUILTIN_HUD_CODES.has(upper) ||
    FORBIDDEN_PROTO_KEYS.has(lower) ||
    lower === 'verifier' ||
    /^verifier(?:[\s._-]|\d|$)/i.test(handle)
  ) {
    return { ok: false, error: `handle '${handle}' collides with an official, reserved, or HUD Crew handle` };
  }
  for (const officialId of OFFICIAL_PERSONA_KEYS) {
    if (
      lower.startsWith(`${officialId}-`) ||
      lower.startsWith(`${officialId}_`) ||
      lower.startsWith(`${officialId} `) ||
      lower.startsWith(`${officialId}.`) ||
      collapsed.startsWith(officialId)
    ) {
      return { ok: false, error: `handle '${handle}' collides with official persona prefix '${officialId}'` };
    }
  }
  for (const checkerToken of BUILTIN_CHECKER_SET) {
    const collapsedChecker = checkerToken.replace(/[^a-z0-9]/g, '');
    if (
      lower.startsWith(`${checkerToken}-`) ||
      lower.startsWith(`${checkerToken}_`) ||
      lower.startsWith(`${checkerToken} `) ||
      collapsed === collapsedChecker ||
      collapsed.startsWith(collapsedChecker)
    ) {
      return { ok: false, error: `handle '${handle}' collides with built-in verifier '${checkerToken}'` };
    }
  }
  return { ok: true, value: handle };
}

function validateVerifiedByTarget(rawVerifiedBy, { writesAllowed, selfId = '', selfHandle = '', selfCode = '' } = {}) {
  if (rawVerifiedBy !== undefined && rawVerifiedBy !== null && typeof rawVerifiedBy !== 'string') {
    return { ok: false, error: 'verified_by must be a string' };
  }
  if (!writesAllowed) {
    const val = rawVerifiedBy === undefined || rawVerifiedBy === null || rawVerifiedBy === '' ? 'none' : rawVerifiedBy.trim();
    if (val !== 'none') {
      return { ok: false, error: `read-only forged agents must set verified_by to 'none', got '${rawVerifiedBy}'` };
    }
    return { ok: true, value: 'none' };
  }

  const trimmed = typeof rawVerifiedBy === 'string' ? rawVerifiedBy.trim() : '';
  if (!trimmed || trimmed.toLowerCase() === 'none') {
    return { ok: false, error: 'writable forged agents must specify a non-empty verified_by reviewer' };
  }
  if (
    trimmed.startsWith('@') ||
    trimmed.startsWith('/') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    trimmed.includes('..') ||
    hasSingleLineControlChars(trimmed) ||
    hasLoneSurrogate(trimmed) ||
    containsBoardCommentMarkers(trimmed)
  ) {
    return { ok: false, error: `invalid verified_by '${trimmed}': prefixes (@, /), paths, and comment markers are forbidden` };
  }

  const lower = trimmed.toLowerCase();
  const upper = trimmed.toUpperCase();
  const collapsed = lower.replace(/[^a-z0-9]/g, '');

  const selfIdLower = String(selfId || '').toLowerCase();
  const selfHandleLower = String(selfHandle || '').toLowerCase();
  const selfHandleCollapsed = selfHandleLower.replace(/[^a-z0-9]/g, '');
  const selfCodeUpper = String(selfCode || '').toUpperCase();

  if (
    (selfIdLower && (lower === selfIdLower || collapsed === selfIdLower.replace(/[^a-z0-9]/g, ''))) ||
    (selfHandleLower && (lower === selfHandleLower || collapsed === selfHandleCollapsed)) ||
    (selfCodeUpper && upper === selfCodeUpper)
  ) {
    return { ok: false, error: `self-approval forbidden: verified_by '${trimmed}' resolves to self` };
  }

  if (
    RESERVED_HANDLES.has(lower) ||
    lower.startsWith('verifier-') ||
    lower === 'headhoncho' ||
    lower === 'rainmaker' ||
    lower === 'flashmob' ||
    lower === 'crew-flashmob' ||
    FORBIDDEN_PROTO_KEYS.has(lower)
  ) {
    return { ok: false, error: `verified_by '${trimmed}' cannot target coordinator, rainmaker, or reserved handle` };
  }

  if (ALLOWED_BUILTIN_VERIFIER_TARGETS.has(lower)) {
    return { ok: true, value: trimmed };
  }

  const asCustomId = validateCustomAgentId(trimmed);
  const asCustomHandle = validateCustomHandle(trimmed);
  if (!asCustomId.ok && !asCustomHandle.ok) {
    return {
      ok: false,
      error: `verified_by '${trimmed}' is neither an allowed built-in verifier nor a valid custom verifier id/handle`,
    };
  }
  return { ok: true, value: trimmed };
}

function validateHudCode(rawCode) {
  if (typeof rawCode !== 'string') {
    return { ok: false, error: 'code must be a 2..3 character uppercase alphanumeric string' };
  }
  const code = rawCode.trim();
  if (code.length < 2 || code.length > 3) {
    return { ok: false, error: `code '${rawCode}' must be 2..3 uppercase alphanumeric characters` };
  }
  for (let i = 0; i < code.length; i += 1) {
    const c = code.charCodeAt(i);
    const ok = (c >= 65 && c <= 90) || (c >= 48 && c <= 57);
    if (!ok) {
      return { ok: false, error: `code '${rawCode}' must contain only uppercase A-Z and 0-9` };
    }
  }
  if (BUILTIN_HUD_CODES.has(code)) {
    return { ok: false, error: `code '${code}' collides with a built-in Crew HUD code` };
  }
  return { ok: true, value: code };
}

/**
 * Deterministically derive a non-colliding 2–3 uppercase alphanumeric HUD code
 * for scaffolding when a seed omits a valid code or collides with built-in codes.
 */
function deriveSafeHudCode(rawCode, handleOrId, usedCodes = new Set()) {
  const taken = new Set([...BUILTIN_HUD_CODES, ...Array.from(usedCodes || []).map((c) => String(c).toUpperCase())]);
  if (typeof rawCode === 'string' && rawCode.trim()) {
    const upper = rawCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3);
    if (upper.length >= 2 && !taken.has(upper)) {
      return upper;
    }
  }
  const baseStr = String(handleOrId || 'DX').trim();
  let caps = '';
  for (let i = 0; i < baseStr.length; i += 1) {
    const ch = baseStr[i];
    const code = ch.charCodeAt(0);
    if ((code >= 65 && code <= 90) || (code >= 48 && code <= 57)) {
      caps += ch;
    }
  }
  const alnumUpper = baseStr.toUpperCase().replace(/[^A-Z0-9]/g, '') || 'DX';
  const candidates = [];
  if (caps.length >= 2) candidates.push(caps.slice(0, 2));
  if (caps.length >= 3) candidates.push(caps.slice(0, 3));
  if (alnumUpper.length >= 2) candidates.push(alnumUpper.slice(0, 2));
  if (alnumUpper.length >= 3) candidates.push(alnumUpper.slice(0, 3));
  const prefix2 = (caps.length >= 2 ? caps.slice(0, 2) : alnumUpper.padEnd(2, 'X').slice(0, 2));
  for (const suffix of ['X', 'Q', 'V', '1', '2', '3', '4', '5', '6', '7', '8', '9']) {
    candidates.push(`${prefix2}${suffix}`);
  }
  for (const cand of candidates) {
    if (cand.length >= 2 && cand.length <= 3 && !taken.has(cand)) {
      return cand;
    }
  }
  return 'DX9';
}

function validateCoarseTag(raw, label = 'tag', maxLen = 48) {
  if (typeof raw !== 'string') return { ok: false, error: `${label} must be a string` };
  const s = raw.trim().toLowerCase();
  if (s.length < 2 || s.length > maxLen) {
    return { ok: false, error: `${label} '${raw}' must be 2..${maxLen} chars` };
  }
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    const ok = (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c === 45;
    if (!ok || (i === 0 && c === 45) || (i === s.length - 1 && c === 45)) {
      return { ok: false, error: `${label} '${raw}' must be a lowercase alphanumeric slug` };
    }
  }
  return { ok: true, value: s };
}

function validateSkillRef(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'skill reference must be a string' };
  const s = raw.trim();
  if (!s || s.length > 80 || hasSingleLineControlChars(s) || containsBoardCommentMarkers(s)) {
    return { ok: false, error: 'skill reference must be 1..80 safe printable chars' };
  }
  if (
    s.startsWith('/') ||
    s.startsWith('\\') ||
    s.startsWith('~') ||
    s.includes('..') ||
    s.includes('\\') ||
    s.includes('\0') ||
    s.includes('://') ||
    /^[A-Za-z]:/.test(s)
  ) {
    return { ok: false, error: `skill reference '${s}' must be a skill slug or relative ref (no absolute/drive/URI/traversal paths)` };
  }
  const colonIdx = s.indexOf(':');
  if (colonIdx !== -1) {
    if (colonIdx < 2 || colonIdx !== s.lastIndexOf(':') || colonIdx >= s.length - 1 || s.includes('/')) {
      return { ok: false, error: `skill reference '${s}' cannot mix ':' with '/' or use URI/drive syntax` };
    }
  }
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    const ok =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 45 ||
      c === 95 ||
      c === 46 ||
      c === 47 ||
      c === 58;
    if (!ok) {
      return { ok: false, error: `skill reference '${s}' contains invalid character '${s[i]}'` };
    }
  }
  return { ok: true, value: s };
}

function validateSingleLineProse(raw, label, maxChars = MAX_SECTION_ITEM_CHARS) {
  if (typeof raw !== 'string') {
    return { ok: false, error: `${label} must be a string` };
  }
  if (hasLoneSurrogate(raw) || hasSingleLineControlChars(raw)) {
    return { ok: false, error: `${label} contains control characters or lone UTF-16 surrogates` };
  }
  if (containsBoardCommentMarkers(raw)) {
    return { ok: false, error: `${label} must not contain HTML comment delimiters (<!-- or -->)` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: `${label} must be non-empty` };
  }
  if (trimmed.length > maxChars) {
    return { ok: false, error: `${label} exceeds ${maxChars} chars (${trimmed.length})` };
  }
  return { ok: true, value: trimmed };
}

function isRegulatoryDomain(domain) {
  const lower = String(domain || '').trim().toLowerCase();
  return REGULATORY_DOMAIN_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function toTitleCaseSlugSegment(seg) {
  return String(seg || '')
    .split('-')
    .filter(Boolean)
    .map((part) => {
      if (part.length <= 3 && /^(?:cfo|fpa|qa|3d|2d|ai|ml|ux|ui|ip|ma|sec|irs|fda|gl)$/i.test(part)) {
        return part.toUpperCase();
      }
      return part[0].toUpperCase() + part.slice(1);
    })
    .join('');
}

/**
 * Smart Verifier Pairing policy (`docs/DOMAIN-FORGE-CONTRACT.md` §2.2).
 *
 * - Read-only (`verifier` or `writesAllowed === false`): requires no downstream verifier.
 * - Light / advisory (`toolingNeed === 'none'` + `strategist` or `synthesizer`, single-artifact,
 *   non-high-stakes): pairs with built-in `edgelord-redteam` (or `redline-auditor` for
 *   legal/compliance/policy/regulatory/privacy domains).
 * - High-stakes, quantitative, or technical (`investigator`/`producer`, `toolingNeed !== 'none'`,
 *   or `context.highStakes` / `multiArtifact` / `quantitative`): pairs with an independent
 *   read-only forged `verifier` (`author !== verifier`, `writesAllowed: false`, `priority >= 60`).
 */
function selectVerifierPairing(forgedSpec, context = {}) {
  if (!forgedSpec || typeof forgedSpec !== 'object' || Array.isArray(forgedSpec)) {
    throw new TypeError('selectVerifierPairing requires a forgedSpec object');
  }
  const ctx = context && typeof context === 'object' && !Array.isArray(context) ? context : {};
  const archetype = String(forgedSpec.archetype || 'investigator').trim().toLowerCase();
  const writesAllowed =
    archetype === 'verifier'
      ? false
      : forgedSpec.writesAllowed !== undefined
        ? Boolean(forgedSpec.writesAllowed)
        : forgedSpec.writes_allowed !== undefined
          ? Boolean(forgedSpec.writes_allowed)
          : forgedSpec.writes !== undefined
            ? Boolean(forgedSpec.writes)
            : true;

  if (archetype === 'verifier' || !writesAllowed) {
    return {
      pairingMode: 'none',
      requiresVerifier: false,
      verifierId: 'none',
      verifierHandle: 'none',
      builtinChecker: null,
      forgedVerifierSeed: null,
      reason: 'Read-only specialist or verifier requires no downstream verifier.',
    };
  }

  const specialistId = String(forgedSpec.id || '').trim().toLowerCase();
  const specialistHandle = String(forgedSpec.handle || specialistId || 'Specialist').trim();
  const specialistHandleLower = specialistHandle.toLowerCase();
  const specialistHandleCollapsed = specialistHandleLower.replace(/[^a-z0-9]/g, '');
  const specialistCodeUpper = String(forgedSpec.code || '').trim().toUpperCase();
  const domainCheck = validateDomainSlug(String(forgedSpec.domain || 'general.specialist'));
  const domain = domainCheck.ok ? domainCheck.value : 'general.specialist';
  const specialty = domainCheck.ok ? domainCheck.specialty : 'domain';
  const toolingNeedRaw = String(
    forgedSpec.toolingNeed || forgedSpec.tooling_need || 'none'
  ).trim().toLowerCase();
  const toolingNeed = VALID_TOOLING_NEED_SET.has(toolingNeedRaw) ? toolingNeedRaw : 'none';

  const explicitVerifiedBy = String(
    forgedSpec.verifiedBy || forgedSpec.verified_by || ''
  ).trim();
  const explicitLower = explicitVerifiedBy.toLowerCase();
  const explicitStrippedLower = explicitLower.replace(/^[@/]+/, '');
  const explicitCollapsed = explicitStrippedLower.replace(/[^a-z0-9]/g, '');
  if (
    explicitVerifiedBy &&
    explicitLower !== 'none' &&
    ((specialistId &&
      (explicitStrippedLower === specialistId ||
        explicitCollapsed === specialistId.replace(/[^a-z0-9]/g, ''))) ||
      (specialistHandleLower &&
        (explicitStrippedLower === specialistHandleLower ||
          (specialistHandleCollapsed && explicitCollapsed === specialistHandleCollapsed))) ||
      (specialistCodeUpper && explicitStrippedLower.toUpperCase() === specialistCodeUpper))
  ) {
    throw new DomainForgeError(
      'SelfApproval',
      `self-approval forbidden: verified_by '${explicitVerifiedBy}' resolves to specialist '${specialistId || specialistHandle}'`
    );
  }

  // Check if explicit verified_by names a built-in checker
  if (explicitLower === 'edgelord' || explicitLower === 'edgelord-redteam') {
    return {
      pairingMode: 'builtin',
      requiresVerifier: true,
      verifierId: 'edgelord-redteam',
      verifierHandle: 'EdgeLord',
      builtinChecker: 'edgelord-redteam',
      forgedVerifierSeed: null,
      reason: 'Explicitly paired with built-in EdgeLord adversarial read-only verifier.',
    };
  }
  if (explicitLower === 'redline' || explicitLower === 'redline-auditor' || explicitLower === 'redline-review') {
    return {
      pairingMode: 'builtin',
      requiresVerifier: true,
      verifierId: 'redline-auditor',
      verifierHandle: 'RedLine',
      builtinChecker: 'redline-auditor',
      forgedVerifierSeed: null,
      reason: 'Explicitly paired with built-in RedLine policy/regulatory read-only verifier.',
    };
  }

  // Check available forged/custom verifiers supplied in context
  const availableVerifiers = Array.isArray(ctx.availableVerifiers)
    ? ctx.availableVerifiers.filter(
        (v) =>
          v &&
          typeof v === 'object' &&
          String(v.archetype || '').toLowerCase() === 'verifier' &&
          String(v.id || '').toLowerCase() !== specialistId &&
          String(v.handle || '').toLowerCase() !== specialistHandle.toLowerCase()
      )
    : [];
  const sameDomainVerifiers = availableVerifiers.filter(
    (v) => String(v.domain || '').toLowerCase() === domain
  );

  const reservedIds = new Set(
    [...(Array.isArray(ctx.reservedIds) ? ctx.reservedIds : [])].map((x) => String(x).toLowerCase())
  );
  if (specialistId) reservedIds.add(specialistId);
  if (specialistHandleLower) reservedIds.add(specialistHandleLower);
  if (specialistHandleCollapsed) reservedIds.add(specialistHandleCollapsed);
  if (specialistCodeUpper) reservedIds.add(specialistCodeUpper.toLowerCase());
  const reservedHandles = new Set(
    [...(Array.isArray(ctx.reservedHandles) ? ctx.reservedHandles : [])].map((x) =>
      String(x).toLowerCase()
    )
  );
  if (specialistHandleLower) reservedHandles.add(specialistHandleLower);
  if (specialistHandleCollapsed) reservedHandles.add(specialistHandleCollapsed);
  if (specialistId) reservedHandles.add(specialistId);
  if (specialistCodeUpper) reservedHandles.add(specialistCodeUpper.toLowerCase());

  if (explicitLower && explicitLower !== 'none' && explicitLower !== specialistId) {
    const matchedExplicit = availableVerifiers.find(
      (v) =>
        String(v.id || '').toLowerCase() === explicitLower ||
        String(v.handle || '').toLowerCase() === explicitLower
    );
    if (matchedExplicit) {
      return {
        pairingMode: 'forged-verifier',
        requiresVerifier: true,
        verifierId: String(matchedExplicit.id).trim().toLowerCase(),
        verifierHandle: String(matchedExplicit.handle || matchedExplicit.id).trim(),
        builtinChecker: null,
        forgedVerifierSeed: null,
        reason: `Paired with explicit read-only domain verifier '${matchedExplicit.handle || matchedExplicit.id}'.`,
      };
    }
  }

  const isLightAdvisory =
    toolingNeed === 'none' &&
    (archetype === 'strategist' || archetype === 'synthesizer') &&
    !ctx.highStakes &&
    !ctx.multiArtifact &&
    !ctx.quantitative &&
    sameDomainVerifiers.length === 0 &&
    (!explicitLower || explicitLower === 'none');

  if (isLightAdvisory) {
    const regulatory = isRegulatoryDomain(domain);
    const builtinId = regulatory ? 'redline-auditor' : 'edgelord-redteam';
    const builtinHandle = regulatory ? 'RedLine' : 'EdgeLord';
    return {
      pairingMode: 'builtin',
      requiresVerifier: true,
      verifierId: builtinId,
      verifierHandle: builtinHandle,
      builtinChecker: builtinId,
      forgedVerifierSeed: null,
      reason: `Light/advisory ${archetype} task (tooling_need=none): paired with built-in ${builtinHandle} to save forged agent turns.`,
    };
  }

  // Prefer an existing forged verifier strictly in the SAME domain (never cross-contaminate domains)
  const sameDomainVerifier = sameDomainVerifiers[0] || null;

  if (sameDomainVerifier) {
    return {
      pairingMode: 'forged-verifier',
      requiresVerifier: true,
      verifierId: String(sameDomainVerifier.id).trim().toLowerCase(),
      verifierHandle: String(sameDomainVerifier.handle || sameDomainVerifier.id).trim(),
      builtinChecker: null,
      forgedVerifierSeed: null,
      reason: `Paired with independent read-only domain verifier '${sameDomainVerifier.handle || sameDomainVerifier.id}'.`,
    };
  }

  // Synthesize a deterministic read-only forged verifier seed disjoint from all reserved non-verifier IDs/handles
  const specialtyStartsWithDigit =
    specialty.length > 0 && specialty.charCodeAt(0) >= 48 && specialty.charCodeAt(0) <= 57;
  const defaultSpecialtyVerifierId = specialtyStartsWithDigit
    ? `qa-${specialty}`.slice(0, 48)
    : `${specialty}-qa`.slice(0, 48);

  const idCandidates = [];
  if (explicitLower && explicitLower !== 'none') idCandidates.push(explicitLower);
  idCandidates.push(
    defaultSpecialtyVerifierId,
    `qa-${specialty}`.slice(0, 48),
    `${specialistId.slice(0, 38)}-qa`,
    `${specialistId.slice(0, 35)}-verifier`
  );
  for (let n = 1; n <= 9; n += 1) {
    idCandidates.push(`${defaultSpecialtyVerifierId.slice(0, 45)}-${n}`);
  }
  idCandidates.push('domain-specialist-qa');

  let synthId = 'domain-specialist-qa';
  for (const cand of idCandidates) {
    if (!reservedIds.has(cand) && validateCustomAgentId(cand).ok) {
      synthId = cand;
      break;
    }
  }

  const baseTitle = toTitleCaseSlugSegment(specialty);
  const titleStartsWithDigit =
    baseTitle.length > 0 && baseTitle.charCodeAt(0) >= 48 && baseTitle.charCodeAt(0) <= 57;
  const defaultTitleHandle = titleStartsWithDigit ? `QA${baseTitle}` : `${baseTitle}QA`;
  const cleanSpecHandle = specialistHandle.replace(/[^A-Za-z0-9]/g, '').slice(0, 44) || 'Domain';
  const handleCandidates = [
    defaultTitleHandle,
    `${cleanSpecHandle}QA`,
    `${cleanSpecHandle}Verifier`,
  ];
  for (let n = 1; n <= 9; n += 1) {
    handleCandidates.push(`${cleanSpecHandle}QA${n}`);
  }
  let synthHandle = 'DomainSpecialistQA';
  for (const hCand of handleCandidates) {
    if (!reservedHandles.has(hCand.toLowerCase()) && validateCustomHandle(hCand).ok) {
      synthHandle = hCand;
      break;
    }
  }
  const usedCodes = new Set(Array.isArray(ctx.usedCodes) ? ctx.usedCodes : []);
  if (forgedSpec.code) usedCodes.add(String(forgedSpec.code).toUpperCase());
  const synthCode = deriveSafeHudCode('', synthHandle, usedCodes);

  const forgedVerifierSeed = {
    id: synthId,
    handle: synthHandle,
    code: synthCode,
    domain,
    archetype: 'verifier',
    priority: FORGE_ARCHETYPES.verifier.priority,
    writesAllowed: false,
    verifiedBy: 'none',
    toolingNeed,
    skills: Array.isArray(forgedSpec.skills) ? [...forgedSpec.skills] : [],
    toolGaps: [],
    anchorFocus: `Independent read-only domain verification and quality/compliance audit of ${specialistHandle} outputs in ${domain}.`,
    microsparkLens: `Against hard ${domain} standards only, which hidden error, reconciliation gap, or false assumption in ${specialistHandle}'s output would invalidate the result?`,
  };

  return {
    pairingMode: 'forged-verifier',
    requiresVerifier: true,
    verifierId: synthId,
    verifierHandle: synthHandle,
    builtinChecker: null,
    forgedVerifierSeed,
    reason: `High-stakes/technical ${archetype} task (tooling_need=${toolingNeed}): paired with dedicated read-only forged verifier '${synthHandle}'.`,
  };
}

/**
 * Compute deterministic SHA-256 content hash over a normalized forged agent spec
 * (excluding `origin`, `contentHash`, `updatedAtUtc`, `scope`, and `path`).
 */
function computeForgedAgentContentHash(spec) {
  const canonical = {
    schema: FORGED_AGENT_SCHEMA,
    id: spec.id,
    handle: spec.handle,
    code: spec.code,
    domain: spec.domain,
    archetype: spec.archetype,
    priority: spec.priority,
    writesAllowed: spec.writesAllowed,
    verifiedBy: spec.verifiedBy,
    toolingNeed: spec.toolingNeed,
    skills: spec.skills,
    toolGaps: spec.toolGaps,
    disableModelInvocation: spec.disableModelInvocation,
    microsparkLens: spec.microsparkLens,
    frameworks: spec.frameworks,
    invariants: spec.invariants,
    antiPatterns: spec.antiPatterns,
    toolingStrategy: spec.toolingStrategy,
  };
  return `sha256:${crypto.createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')}`;
}

/**
 * Return true if a parsed forged agent was edited by a human (either `origin === 'edited'`
 * or its stored `contentHash` differs from the current computed content hash).
 */
function isForgedAgentUserModified(spec) {
  if (!spec || typeof spec !== 'object') return false;
  if (spec.origin === 'edited') return true;
  if (spec.isUserModified === true) return true;
  const stored = spec.contentHash || spec.content_hash || null;
  if (typeof stored === 'string' && stored.startsWith('sha256:')) {
    const actual = computeForgedAgentContentHash(spec);
    if (stored !== actual) return true;
  }
  return false;
}

function validateStringListField(rawList, itemValidator, label, { minItems = 0, maxItems = MAX_SECTION_ITEMS } = {}) {
  if (!Array.isArray(rawList)) {
    return { ok: false, errors: [`${label} must be an array`] };
  }
  if (rawList.length < minItems) {
    return { ok: false, errors: [`${label} must contain at least ${minItems} item(s)`] };
  }
  if (rawList.length > maxItems) {
    return { ok: false, errors: [`${label} exceeds maximum of ${maxItems} items (${rawList.length})`] };
  }
  const normalized = [];
  const seen = new Set();
  const errors = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const check = itemValidator(rawList[i], `${label}[${i}]`);
    if (!check.ok) {
      errors.push(check.error);
      continue;
    }
    const dedupKey = check.value.toLowerCase();
    if (!seen.has(dedupKey)) {
      seen.add(dedupKey);
      normalized.push(check.value);
    }
  }
  return { ok: errors.length === 0, errors, value: normalized };
}

/**
 * Validate and normalize a forged/custom agent specification object (`crew.agent.v1`).
 * Fail-closed on reserved/official collisions, verifier write leaks, missing
 * `disable-model-invocation: true`, HTML comment markers, control chars, or size overflows.
 */
function validateForgedAgentSpec(rawSpec) {
  if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) {
    return { ok: false, errors: ['agent spec must be a plain object'], normalized: null };
  }

  for (const key of Object.getOwnPropertyNames(rawSpec)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      return { ok: false, errors: [`forbidden key '${key}' in agent spec`], normalized: null };
    }
  }

  const errors = [];

  const schema = rawSpec.schema !== undefined ? String(rawSpec.schema).trim() : FORGED_AGENT_SCHEMA;
  if (schema !== FORGED_AGENT_SCHEMA) {
    errors.push(`schema must be '${FORGED_AGENT_SCHEMA}', got '${schema}'`);
  }

  const idRes = validateCustomAgentId(rawSpec.id);
  if (!idRes.ok) errors.push(idRes.error);

  const handleRes = validateCustomHandle(rawSpec.handle);
  if (!handleRes.ok) errors.push(handleRes.error);

  const codeRes = validateHudCode(rawSpec.code);
  if (!codeRes.ok) errors.push(codeRes.error);

  const domainRes = validateDomainSlug(rawSpec.domain);
  if (!domainRes.ok) errors.push(domainRes.error);

  const archetype = typeof rawSpec.archetype === 'string' ? rawSpec.archetype.trim().toLowerCase() : '';
  if (!VALID_ARCHETYPE_SET.has(archetype)) {
    errors.push(`archetype '${rawSpec.archetype}' must be one of: ${VALID_ARCHETYPES.join(', ')}`);
  }
  const archetypeMeta = VALID_ARCHETYPE_SET.has(archetype) ? FORGE_ARCHETYPES[archetype] : null;

  const priority =
    rawSpec.priority !== undefined && rawSpec.priority !== null
      ? rawSpec.priority
      : archetypeMeta
        ? archetypeMeta.priority
        : NaN;
  if (!Number.isInteger(priority) || priority < 20 || priority > 190) {
    errors.push(`priority must be an integer in 20..190, got '${rawSpec.priority}'`);
  } else if (archetype === 'verifier' && priority < 60) {
    errors.push(`verifier archetype priority must be >= 60, got ${priority}`);
  }

  const rawWrites =
    rawSpec.writesAllowed !== undefined
      ? rawSpec.writesAllowed
      : rawSpec.writes_allowed;
  if (typeof rawWrites !== 'boolean') {
    errors.push('writes_allowed must be a boolean');
  } else if (archetype === 'verifier' && rawWrites !== false) {
    errors.push("verifier archetype MUST enforce writes_allowed: false (read-only)");
  }
  const writesAllowed = typeof rawWrites === 'boolean' ? rawWrites : false;

  const rawDisableModelInvocation =
    Object.prototype.hasOwnProperty.call(rawSpec, 'disable-model-invocation')
      ? rawSpec['disable-model-invocation']
      : rawSpec.disableModelInvocation;
  if (rawDisableModelInvocation !== true) {
    errors.push('disable-model-invocation: true is mandatory in forged agent frontmatter');
  }

  const hasExplicitVerifiedBy =
    rawSpec.verifiedBy !== undefined || rawSpec.verified_by !== undefined;
  const rawVerifiedBy =
    rawSpec.verifiedBy !== undefined ? rawSpec.verifiedBy : rawSpec.verified_by;
  const vbRes = validateVerifiedByTarget(
    hasExplicitVerifiedBy ? rawVerifiedBy : (writesAllowed ? '' : 'none'),
    {
      writesAllowed,
      selfId: idRes.ok ? idRes.value : '',
      selfHandle: handleRes.ok ? handleRes.value : '',
      selfCode: codeRes.ok ? codeRes.value : '',
    }
  );
  if (!vbRes.ok) {
    errors.push(vbRes.error);
  }
  const verifiedBy = vbRes.ok ? vbRes.value : 'none';

  const rawToolingNeed =
    rawSpec.toolingNeed !== undefined ? rawSpec.toolingNeed : rawSpec.tooling_need;
  const toolingNeed = typeof rawToolingNeed === 'string' ? rawToolingNeed.trim().toLowerCase() : '';
  if (!VALID_TOOLING_NEED_SET.has(toolingNeed)) {
    errors.push(`tooling_need '${rawToolingNeed}' must be one of: ${VALID_TOOLING_NEEDS.join(', ')}`);
  }

  const skillsRes = validateStringListField(
    rawSpec.skills !== undefined ? rawSpec.skills : [],
    (item) => validateSkillRef(item),
    'skills',
    { minItems: 0, maxItems: MAX_SKILLS_PER_AGENT }
  );
  if (!skillsRes.ok) errors.push(...skillsRes.errors);

  const rawToolGaps = rawSpec.toolGaps !== undefined ? rawSpec.toolGaps : (rawSpec.tool_gaps ?? []);
  const toolGapsRes = validateStringListField(
    rawToolGaps,
    (item, lbl) => validateCoarseTag(item, lbl, 48),
    'tool_gaps',
    { minItems: 0, maxItems: MAX_TOOL_GAPS_PER_AGENT }
  );
  if (!toolGapsRes.ok) errors.push(...toolGapsRes.errors);

  const originRaw = rawSpec.origin !== undefined ? String(rawSpec.origin).trim().toLowerCase() : 'forged';
  if (!VALID_ORIGIN_SET.has(originRaw)) {
    errors.push(`origin '${rawSpec.origin}' must be one of: ${VALID_ORIGINS.join(', ')}`);
  }

  const rawLens =
    rawSpec.microsparkLens !== undefined ? rawSpec.microsparkLens : rawSpec.microspark_lens;
  const lensRes = validateSingleLineProse(rawLens, 'microspark_lens', MAX_LENS_CHARS);
  if (!lensRes.ok) errors.push(lensRes.error);

  const rawUpdated =
    rawSpec.updatedAtUtc !== undefined
      ? rawSpec.updatedAtUtc
      : rawSpec.updated_at_utc !== undefined
        ? rawSpec.updated_at_utc
        : new Date().toISOString();
  const updatedRes = validateSingleLineProse(String(rawUpdated), 'updated_at_utc', 48);
  if (!updatedRes.ok || Number.isNaN(Date.parse(String(rawUpdated).trim()))) {
    errors.push(`updated_at_utc '${rawUpdated}' must be a valid ISO-8601 timestamp`);
  }

  const rawContentHash =
    rawSpec.contentHash !== undefined ? rawSpec.contentHash : rawSpec.content_hash;
  let storedContentHash = null;
  if (rawContentHash !== undefined && rawContentHash !== null && String(rawContentHash).trim() !== '') {
    const ch = String(rawContentHash).trim();
    if (!/^sha256:[0-9a-f]{64}$/.test(ch)) {
      errors.push(`content_hash '${ch}' must match sha256:<64 lowercase hex chars>`);
    } else {
      storedContentHash = ch;
    }
  }

  const frameworksRes = validateStringListField(
    rawSpec.frameworks,
    (item, lbl) => validateSingleLineProse(item, lbl, MAX_SECTION_ITEM_CHARS),
    'frameworks',
    { minItems: 1, maxItems: MAX_SECTION_ITEMS }
  );
  if (!frameworksRes.ok) errors.push(...frameworksRes.errors);

  const invariantsRes = validateStringListField(
    rawSpec.invariants,
    (item, lbl) => validateSingleLineProse(item, lbl, MAX_SECTION_ITEM_CHARS),
    'invariants',
    { minItems: 1, maxItems: MAX_SECTION_ITEMS }
  );
  if (!invariantsRes.ok) errors.push(...invariantsRes.errors);

  const antiPatternsRes = validateStringListField(
    rawSpec.antiPatterns !== undefined ? rawSpec.antiPatterns : (rawSpec.anti_patterns ?? []),
    (item, lbl) => validateSingleLineProse(item, lbl, MAX_SECTION_ITEM_CHARS),
    'antiPatterns',
    { minItems: 1, maxItems: MAX_SECTION_ITEMS }
  );
  if (!antiPatternsRes.ok) errors.push(...antiPatternsRes.errors);

  const toolingStrategyRes = validateStringListField(
    rawSpec.toolingStrategy !== undefined ? rawSpec.toolingStrategy : (rawSpec.tooling_strategy ?? []),
    (item, lbl) => validateSingleLineProse(item, lbl, MAX_SECTION_ITEM_CHARS),
    'toolingStrategy',
    { minItems: 1, maxItems: MAX_SECTION_ITEMS }
  );
  if (!toolingStrategyRes.ok) errors.push(...toolingStrategyRes.errors);

  if (errors.length > 0) {
    return { ok: false, errors, normalized: null };
  }

  const normalized = {
    schema: FORGED_AGENT_SCHEMA,
    id: idRes.value,
    handle: handleRes.value,
    code: codeRes.value,
    domain: domainRes.value,
    archetype,
    priority,
    writesAllowed,
    verifiedBy,
    toolingNeed,
    skills: skillsRes.value,
    toolGaps: toolGapsRes.value,
    disableModelInvocation: true,
    origin: originRaw,
    microsparkLens: lensRes.value,
    frameworks: frameworksRes.value,
    invariants: invariantsRes.value,
    antiPatterns: antiPatternsRes.value,
    toolingStrategy: toolingStrategyRes.value,
    updatedAtUtc: updatedRes.value,
    contentHash: '',
  };

  const computedHash = computeForgedAgentContentHash(normalized);
  const hashMismatch = Boolean(storedContentHash && storedContentHash !== computedHash);
  normalized.contentHash = storedContentHash || computedHash;
  normalized.computedContentHash = computedHash;
  normalized.isUserModified = normalized.origin === 'edited' || hashMismatch;

  const renderedPreview = renderForgedAgentMarkdownFromNormalized(normalized, {
    preserveContentHash: Boolean(storedContentHash),
  });
  const byteLength = Buffer.byteLength(renderedPreview, 'utf8');
  if (byteLength > MAX_FORGED_AGENT_FILE_BYTES) {
    return {
      ok: false,
      errors: [
        `rendered forged agent Markdown (${byteLength} B) exceeds MAX_FORGED_AGENT_FILE_BYTES (${MAX_FORGED_AGENT_FILE_BYTES} B)`,
      ],
      normalized: null,
    };
  }

  return { ok: true, errors: [], normalized };
}

function quoteYamlString(str) {
  const s = String(str ?? '');
  if (!s) return '""';
  let needsQuotes =
    s === 'true' ||
    s === 'false' ||
    s === 'null' ||
    s === '~' ||
    s.startsWith(' ') ||
    s.endsWith(' ') ||
    s.startsWith('-') ||
    s.startsWith('[');
  if (!needsQuotes) {
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i];
      if (
        ch === ':' ||
        ch === '#' ||
        ch === '"' ||
        ch === "'" ||
        ch === '[' ||
        ch === ']' ||
        ch === '{' ||
        ch === '}' ||
        ch === ',' ||
        ch === '|' ||
        ch === '>' ||
        ch === '&' ||
        ch === '*' ||
        ch === '!' ||
        ch === '%' ||
        ch === '@' ||
        ch === '`' ||
        ch === '\\'
      ) {
        needsQuotes = true;
        break;
      }
    }
  }
  if (!needsQuotes && /^-?\d+(?:\.\d+)?$/.test(s)) {
    needsQuotes = true;
  }
  if (!needsQuotes) return s;
  let escaped = '"';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '\\') escaped += '\\\\';
    else if (ch === '"') escaped += '\\"';
    else escaped += ch;
  }
  escaped += '"';
  return escaped;
}

function stripUnquotedYamlCommentLinear(raw) {
  const s = String(raw ?? '').trim();
  if (!s) return '';
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (inDouble) {
      if (ch === '\\' && i + 1 < s.length) {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && i + 1 < s.length && s[i + 1] === "'") {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#' && (i === 0 || s[i - 1] === ' ' || s[i - 1] === '\t')) {
      return s.slice(0, i).trim();
    }
  }
  return s;
}

function unquoteYamlScalarLinear(raw) {
  const trimmed = stripUnquotedYamlCommentLinear(raw);
  if (!trimmed) return '';
  if (trimmed.length >= 2 && trimmed[0] === '"' && trimmed[trimmed.length - 1] === '"') {
    let out = '';
    for (let i = 1; i < trimmed.length - 1; i += 1) {
      if (trimmed[i] === '\\' && i + 1 < trimmed.length - 1) {
        const next = trimmed[i + 1];
        if (next === '"' || next === '\\' || next === '/') {
          out += next;
          i += 1;
          continue;
        }
        if (next === 'n') {
          out += ' ';
          i += 1;
          continue;
        }
        if (next === 't') {
          out += ' ';
          i += 1;
          continue;
        }
      }
      out += trimmed[i];
    }
    return out;
  }
  if (trimmed.length >= 2 && trimmed[0] === "'" && trimmed[trimmed.length - 1] === "'") {
    let out = '';
    for (let i = 1; i < trimmed.length - 1; i += 1) {
      if (trimmed[i] === "'" && i + 1 < trimmed.length - 1 && trimmed[i + 1] === "'") {
        out += "'";
        i += 1;
      } else {
        out += trimmed[i];
      }
    }
    return out;
  }
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '~') return null;
  if (/^-?\d+$/.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10);
    if (Number.isSafeInteger(num)) return num;
  }
  return trimmed;
}

function parseInlineYamlArrayLinear(raw) {
  const s = stripUnquotedYamlCommentLinear(raw);
  if (!s.startsWith('[') || !s.endsWith(']')) return null;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  const items = [];
  let cur = '';
  let inDouble = false;
  let inSingle = false;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (inDouble) {
      cur += ch;
      if (ch === '\\' && i + 1 < inner.length) {
        cur += inner[i + 1];
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      cur += ch;
      if (ch === "'" && i + 1 < inner.length && inner[i + 1] === "'") {
        cur += "'";
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      cur += ch;
    } else if (ch === "'") {
      inSingle = true;
      cur += ch;
    } else if (ch === ',') {
      const val = unquoteYamlScalarLinear(cur);
      if (val !== '' && val !== null) items.push(String(val));
      cur = '';
    } else {
      cur += ch;
    }
  }
  if (inDouble || inSingle) {
    throw new DomainForgeError('MalformedYamlArray', 'Unterminated quote in inline YAML array');
  }
  const tailVal = unquoteYamlScalarLinear(cur);
  if (tailVal !== '' && tailVal !== null) items.push(String(tailVal));
  return items;
}

function formatInlineYamlArray(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return '[]';
  return `[${arr.map((item) => quoteYamlString(String(item))).join(', ')}]`;
}

function renderForgedAgentMarkdownFromNormalized(norm, options = {}) {
  const hashToWrite = options.preserveContentHash && norm.contentHash
    ? norm.contentHash
    : computeForgedAgentContentHash(norm);

  const lines = [
    '---',
    `schema: ${FORGED_AGENT_SCHEMA}`,
    `id: ${norm.id}`,
    `handle: ${quoteYamlString(norm.handle)}`,
    `code: ${norm.code}`,
    `domain: ${norm.domain}`,
    `archetype: ${norm.archetype}`,
    `priority: ${norm.priority}`,
    `writes_allowed: ${norm.writesAllowed ? 'true' : 'false'}`,
    `verified_by: ${quoteYamlString(norm.verifiedBy)}`,
    `tooling_need: ${norm.toolingNeed}`,
    `skills: ${formatInlineYamlArray(norm.skills)}`,
    `tool_gaps: ${formatInlineYamlArray(norm.toolGaps)}`,
    'disable-model-invocation: true',
    `origin: ${norm.origin}`,
    `microspark_lens: ${quoteYamlString(norm.microsparkLens)}`,
    `content_hash: ${hashToWrite}`,
    `updated_at_utc: ${quoteYamlString(norm.updatedAtUtc)}`,
    '---',
    '',
    `# ${norm.handle} (${norm.domain} · ${norm.archetype})`,
    '',
    '## Domain Anchor & Frameworks',
    ...norm.frameworks.map((item) => `- ${item}`),
    '',
    '## Hard Invariants',
    ...norm.invariants.map((item) => `- ${item}`),
    '',
    '## Domain Anti-Patterns',
    ...norm.antiPatterns.map((item) => `- ${item}`),
    '',
    '## Tooling & Fallback Strategy',
    ...norm.toolingStrategy.map((item) => `- ${item}`),
    '',
  ];
  return lines.join('\n');
}

/**
 * Render a validated `crew.agent.v1` agent specification into deterministic
 * single-file Markdown with YAML frontmatter.
 */
function renderForgedAgentMarkdown(agentSpec) {
  const validation = validateForgedAgentSpec({
    ...agentSpec,
    contentHash: undefined,
    content_hash: undefined,
  });
  if (!validation.ok) {
    throw new DomainForgeError(
      'InvalidForgedAgentSpec',
      `Invalid forged agent spec: ${validation.errors.join('; ')}`,
      { errors: validation.errors }
    );
  }
  const norm = validation.normalized;
  norm.contentHash = computeForgedAgentContentHash(norm);
  return renderForgedAgentMarkdownFromNormalized(norm);
}

function classifyBodySectionHeading(headingText) {
  const lower = headingText.trim().toLowerCase();
  if (lower === 'domain anchor & frameworks' || lower === 'domain anchor and frameworks' || lower === 'frameworks') {
    return 'frameworks';
  }
  if (lower === 'hard invariants' || lower === 'invariants') {
    return 'invariants';
  }
  if (lower === 'domain anti-patterns' || lower === 'anti-patterns' || lower === 'domain antipatterns') {
    return 'antiPatterns';
  }
  if (
    lower === 'tooling & fallback strategy' ||
    lower === 'tooling and fallback strategy' ||
    lower === 'tooling strategy'
  ) {
    return 'toolingStrategy';
  }
  return null;
}

/**
 * Parse a `crew.agent.v1` Markdown document in strictly O(N) linear time,
 * enforcing size caps, zero HTML comment injection, zero control chars,
 * mandatory `disable-model-invocation: true`, and edit-protection detection.
 */
function parseForgedAgentMarkdown(rawText, meta = {}) {
  if (typeof rawText !== 'string') {
    throw new DomainForgeError('InvalidMarkdownInput', 'Forged agent Markdown must be a string');
  }
  const byteLength = Buffer.byteLength(rawText, 'utf8');
  if (byteLength === 0) {
    throw new DomainForgeError('EmptyMarkdown', 'Forged agent Markdown is empty');
  }
  if (byteLength > MAX_FORGED_AGENT_FILE_BYTES) {
    throw new DomainForgeError(
      'AgentFileTooLarge',
      `Forged agent Markdown (${byteLength} B) exceeds MAX_FORGED_AGENT_FILE_BYTES (${MAX_FORGED_AGENT_FILE_BYTES} B)`
    );
  }
  if (hasLoneSurrogate(rawText) || hasDisallowedDocumentControlChars(rawText)) {
    throw new DomainForgeError(
      'ControlCharactersForbidden',
      'Forged agent Markdown contains disallowed ASCII control bytes or lone UTF-16 surrogates'
    );
  }
  if (containsBoardCommentMarkers(rawText)) {
    throw new DomainForgeError(
      'CommentDelimitersForbidden',
      'Forged agent Markdown must not contain raw HTML comment delimiters (<!-- or -->)'
    );
  }

  const normalizedLines = rawText.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  let firstNonEmpty = 0;
  while (firstNonEmpty < normalizedLines.length && normalizedLines[firstNonEmpty].trim() === '') {
    firstNonEmpty += 1;
  }
  if (firstNonEmpty >= normalizedLines.length || normalizedLines[firstNonEmpty].trim() !== '---') {
    throw new DomainForgeError('MissingFrontmatter', 'Forged agent Markdown must begin with YAML frontmatter (---)');
  }

  let endFm = -1;
  for (let i = firstNonEmpty + 1; i < normalizedLines.length; i += 1) {
    if (normalizedLines[i].trim() === '---') {
      endFm = i;
      break;
    }
  }
  if (endFm === -1) {
    throw new DomainForgeError('UnterminatedFrontmatter', 'Forged agent YAML frontmatter is missing closing ---');
  }

  const frontmatter = {};
  let activeListKey = null;
  for (let i = firstNonEmpty + 1; i < endFm; i += 1) {
    const rawLine = normalizedLines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (activeListKey && (trimmed.startsWith('- ') || trimmed === '-')) {
      const itemText = trimmed.slice(1).trim();
      if (itemText) {
        frontmatter[activeListKey].push(String(unquoteYamlScalarLinear(itemText)));
      }
      continue;
    }

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) {
      throw new DomainForgeError(
        'MalformedFrontmatterLine',
        `Malformed YAML frontmatter line ${i + 1}: '${trimmed}'`
      );
    }
    const key = trimmed.slice(0, colonIdx).trim();
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new DomainForgeError('ForbiddenFrontmatterKey', `Forbidden prototype key '${key}' in frontmatter`);
    }
    const rawVal = stripUnquotedYamlCommentLinear(trimmed.slice(colonIdx + 1));
    activeListKey = null;

    if (rawVal === '') {
      frontmatter[key] = [];
      activeListKey = key;
    } else if (rawVal.startsWith('[')) {
      const arr = parseInlineYamlArrayLinear(rawVal);
      if (arr === null) {
        throw new DomainForgeError('MalformedYamlArray', `Malformed inline YAML array for '${key}'`);
      }
      frontmatter[key] = arr;
    } else {
      frontmatter[key] = unquoteYamlScalarLinear(rawVal);
    }
  }

  const sections = {
    frameworks: [],
    invariants: [],
    antiPatterns: [],
    toolingStrategy: [],
  };
  let currentSection = null;
  for (let i = endFm + 1; i < normalizedLines.length; i += 1) {
    const trimmed = normalizedLines[i].trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('# ')) {
      continue;
    }
    if (trimmed.startsWith('## ')) {
      const secKey = classifyBodySectionHeading(trimmed.slice(3));
      if (!secKey) {
        throw new DomainForgeError(
          'UnknownMarkdownSection',
          `Unsupported Markdown H2 section '${trimmed}' in forged agent file`
        );
      }
      currentSection = secKey;
      continue;
    }
    if (!currentSection) {
      throw new DomainForgeError(
        'UnscopedMarkdownBodyLine',
        `Unexpected Markdown body content outside canonical H2 sections at line ${i + 1}`
      );
    }
    let bulletText = trimmed;
    if (bulletText.startsWith('- ') || bulletText.startsWith('* ')) {
      bulletText = bulletText.slice(2).trim();
    }
    if (bulletText) {
      sections[currentSection].push(bulletText);
    }
  }

  const candidateSpec = {
    ...frontmatter,
    frameworks: sections.frameworks,
    invariants: sections.invariants,
    antiPatterns: sections.antiPatterns,
    toolingStrategy: sections.toolingStrategy,
  };

  const validation = validateForgedAgentSpec(candidateSpec);
  if (!validation.ok) {
    throw new DomainForgeError(
      'InvalidForgedAgentMarkdown',
      `Invalid forged agent Markdown: ${validation.errors.join('; ')}`,
      { errors: validation.errors }
    );
  }

  const safeMeta = meta && typeof meta === 'object' ? meta : {};
  if (safeMeta.expectedId && validation.normalized.id !== safeMeta.expectedId) {
    throw new DomainForgeError(
      'AgentIdFilenameMismatch',
      `Forged agent file id '${validation.normalized.id}' does not match filename stem '${safeMeta.expectedId}'`
    );
  }

  const out = {
    ...validation.normalized,
    ...(safeMeta.scope ? { scope: safeMeta.scope } : {}),
    ...(safeMeta.filePath ? { path: safeMeta.filePath } : {}),
  };
  return out;
}

/**
 * Resolve symlink-safe paths for the 3-tier custom agent overlay registry:
 *   1. `session`: `<cwd>/.crew/flashmob/<slug>/forged` (null if no `slug` given)
 *   2. `project`: `<cwd>/.crew/agents`
 *   3. `global`:  `$CREW_CONFIG_DIR/agents`
 */
function resolveCustomAgentDirs(options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;

  const rawCwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd.trim() : process.cwd();
  assertNoAncestorSymlinks(rawCwd, 'workspace directory');
  assertNotSymlinkIfExists(rawCwd, 'workspace directory');
  const resolvedCwd = path.resolve(rawCwd);

  const rawConfigDir =
    typeof opts.configDir === 'string' && opts.configDir.trim()
      ? opts.configDir.trim()
      : resolveCrewConfigDir(env);
  assertNoAncestorSymlinks(rawConfigDir, 'Crew config directory');
  assertNotSymlinkIfExists(rawConfigDir, 'Crew config directory');
  const resolvedConfigDir = path.resolve(rawConfigDir);

  const projectDir = path.join(resolvedCwd, '.crew', 'agents');
  if (!isPathInsideDir(projectDir, resolvedCwd)) {
    throw new DomainForgeError('PathEscape', 'Resolved project agents directory escaped workspace root');
  }
  assertNoAncestorSymlinks(projectDir, '.crew/agents', resolvedCwd);
  assertNotSymlinkIfExists(projectDir, '.crew/agents');

  const globalDir = path.join(resolvedConfigDir, 'agents');
  if (!isPathInsideDir(globalDir, resolvedConfigDir)) {
    throw new DomainForgeError('PathEscape', 'Resolved global agents directory escaped config root');
  }
  assertNoAncestorSymlinks(globalDir, '$CREW_CONFIG_DIR/agents', resolvedConfigDir);
  assertNotSymlinkIfExists(globalDir, '$CREW_CONFIG_DIR/agents');

  let sessionDir = null;
  let normalizedSlug = null;
  if (opts.slug !== undefined && opts.slug !== null && String(opts.slug).trim() !== '') {
    const cleanSlug = String(opts.slug).trim();
    if (!slugOk(cleanSlug)) {
      throw new DomainForgeError(
        'InvalidSlug',
        `Invalid flashmob slug '${opts.slug}': expected 2..48 char lowercase slug`
      );
    }
    normalizedSlug = cleanSlug;
    sessionDir = path.join(resolvedCwd, '.crew', 'flashmob', cleanSlug, 'forged');
    if (!isPathInsideDir(sessionDir, resolvedCwd)) {
      throw new DomainForgeError('PathEscape', 'Resolved session forged directory escaped workspace root');
    }
    assertNoAncestorSymlinks(sessionDir, `.crew/flashmob/${cleanSlug}/forged`, resolvedCwd);
    assertNotSymlinkIfExists(sessionDir, `.crew/flashmob/${cleanSlug}/forged`);
  }

  return {
    cwd: resolvedCwd,
    configDir: resolvedConfigDir,
    slug: normalizedSlug,
    sessionDir,
    projectDir,
    globalDir,
  };
}

function resolveScopeDirInfo(dirs, scope) {
  if (scope === 'session') {
    if (!dirs.sessionDir) {
      throw new DomainForgeError('MissingSessionSlug', "Scope 'session' requires a valid --slug <slug>");
    }
    return { dir: dirs.sessionDir, stopDir: dirs.cwd, label: `.crew/flashmob/${dirs.slug}/forged` };
  }
  if (scope === 'project') {
    return { dir: dirs.projectDir, stopDir: dirs.cwd, label: '.crew/agents' };
  }
  if (scope === 'global') {
    return { dir: dirs.globalDir, stopDir: dirs.configDir, label: '$CREW_CONFIG_DIR/agents' };
  }
  throw new DomainForgeError(
    'InvalidAgentScope',
    `Invalid scope '${scope}': expected one of ${VALID_AGENT_SCOPES.join(', ')}`
  );
}

function scanSingleTierDir(dirPath, scope, stopDir, label) {
  assertNoAncestorSymlinks(dirPath, label, stopDir);
  const dirStat = assertNotSymlinkIfExists(dirPath, label);
  if (!dirStat) return [];
  if (!dirStat.isDirectory()) {
    throw new DomainForgeError('InvalidAgentsDirectory', `Expected directory at ${label}: ${dirPath}`);
  }

  const rawEntries = fs.readdirSync(dirPath).sort();
  const agents = [];
  let mdCount = 0;
  for (const name of rawEntries) {
    if (name.endsWith('.lock') || name.endsWith('.recover') || name.endsWith('.tmp')) {
      continue;
    }
    const entryPath = path.join(dirPath, name);
    const st = assertNotSymlinkIfExists(entryPath, `${label}/${name}`);
    if (!st || !st.isFile() || !name.endsWith('.md')) continue;
    mdCount += 1;
    if (mdCount > MAX_CUSTOM_AGENTS_PER_TIER) break;

    const stem = name.slice(0, -3);
    const idCheck = validateCustomAgentId(stem);
    if (!idCheck.ok) {
      throw new DomainForgeError('InvalidAgentFilename', `Invalid custom agent filename '${name}': ${idCheck.error}`);
    }
    const rawMd = readRegularFileBounded(entryPath, MAX_FORGED_AGENT_FILE_BYTES, `${label}/${name}`, stopDir);
    const parsed = parseForgedAgentMarkdown(rawMd, {
      expectedId: idCheck.value,
      scope,
      filePath: entryPath,
    });
    agents.push(parsed);
  }
  return agents;
}

/**
 * Discover custom/forged `.md` agents across the 3-tier overlay registry
 * (`session` > `project` > `global`), bounded by `MAX_CUSTOM_AGENTS_PER_TIER = 128`
 * per tier and failing closed on any symlinked directory or `.md` file.
 */
function discoverCustomAgents(options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const dirs = resolveCustomAgentDirs(opts);
  const requestedScope =
    opts.scope !== undefined && opts.scope !== null ? String(opts.scope).trim().toLowerCase() : 'all';

  if (requestedScope !== 'all' && !VALID_AGENT_SCOPE_SET.has(requestedScope)) {
    throw new DomainForgeError(
      'InvalidAgentScope',
      `Invalid scope '${opts.scope}': expected all, session, project, or global`
    );
  }

  const orderedScopes = [];
  if (requestedScope === 'all') {
    if (dirs.sessionDir) orderedScopes.push('session');
    orderedScopes.push('project', 'global');
  } else {
    orderedScopes.push(requestedScope);
  }

  const byId = new Map();
  const byTier = { session: [], project: [], global: [] };

  for (const sc of orderedScopes) {
    const info = resolveScopeDirInfo(dirs, sc);
    const tierAgents = scanSingleTierDir(info.dir, sc, info.stopDir, info.label);
    byTier[sc] = tierAgents;
    for (const agent of tierAgents) {
      if (!byId.has(agent.id)) {
        byId.set(agent.id, { ...agent, shadowedScopes: [] });
      } else {
        byId.get(agent.id).shadowedScopes.push(sc);
      }
    }
  }

  const agents = [...byId.values()].sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return {
    agents,
    byTier,
    dirs,
  };
}

/**
 * Resolve a single custom/forged agent by exact `id`, case-insensitive `handle`,
 * or HUD `code` across the 3-tier overlay registry (or an explicit `scope`).
 */
function resolveCustomAgent(idOrHandle, options = {}) {
  if (typeof idOrHandle !== 'string' || !idOrHandle.trim()) return null;
  let query = idOrHandle.trim();
  if (query.startsWith('@') || query.startsWith('/')) query = query.slice(1);
  const lower = query.toLowerCase();
  const upper = query.toUpperCase();

  const { agents } = discoverCustomAgents(options);
  for (const agent of agents) {
    if (agent.id === lower || agent.handle.toLowerCase() === lower || agent.code === upper) {
      return agent;
    }
  }
  return null;
}

let lazyHqTelemetryMod = null;
function emitForgedLifecycleEventSafe(eventPayload, dirs, opts = {}, scope = 'session') {
  if (opts && opts.recordLifecycleEvent === false) return;
  const env = opts && opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const hasExplicitConfigTarget = Boolean(
    (opts && (opts.configDir || opts.telemetryDir)) ||
      (opts && opts.env && opts.env.CREW_CONFIG_DIR) ||
      process.env.CREW_CONFIG_DIR
  );
  if (
    scope !== 'global' &&
    !hasExplicitConfigTarget &&
    isEphemeralTempPath(dirs.cwd, getHomeDir(env), env) &&
    !isEphemeralTempPath(dirs.configDir, null, env)
  ) {
    return;
  }
  try {
    if (!lazyHqTelemetryMod) {
      lazyHqTelemetryMod = require('./hq-telemetry');
    }
    if (typeof lazyHqTelemetryMod.recordForgedAgentEvent === 'function') {
      lazyHqTelemetryMod.recordForgedAgentEvent(eventPayload, {
        configDir: dirs.configDir,
        telemetryDir: opts && opts.telemetryDir ? opts.telemetryDir : undefined,
        env,
      });
    }
  } catch (err) {
    if (err && /symlink|PathEscape|PathTraversal/i.test(String(err.message || ''))) {
      throw err;
    }
  }
}

/**
 * Validate and atomically save a forged/custom `.md` agent into `session`, `project`,
 * or `global` scope. Refuses to clobber user-edited files unless `force === true`.
 */
function saveForgedAgent(spec, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const scope = opts.scope !== undefined ? String(opts.scope).trim().toLowerCase() : 'session';
  const force = Boolean(opts.force);

  const candidate = {
    ...spec,
    'disable-model-invocation':
      Object.prototype.hasOwnProperty.call(spec || {}, 'disable-model-invocation')
        ? spec['disable-model-invocation']
        : spec && spec.disableModelInvocation !== undefined
          ? spec.disableModelInvocation
          : undefined,
    updatedAtUtc:
      (spec && (spec.updatedAtUtc || spec.updated_at_utc)) || new Date().toISOString(),
  };

  const validation = validateForgedAgentSpec(candidate);
  if (!validation.ok) {
    throw new DomainForgeError(
      'InvalidForgedAgentSpec',
      `Cannot save invalid forged agent: ${validation.errors.join('; ')}`,
      { errors: validation.errors }
    );
  }
  const normalized = validation.normalized;
  const dirs = resolveCustomAgentDirs(opts);
  const dirInfo = resolveScopeDirInfo(dirs, scope);
  const targetPath = path.join(dirInfo.dir, `${normalized.id}.md`);
  if (!isPathInsideDir(targetPath, dirInfo.dir)) {
    throw new DomainForgeError('PathEscape', `Target path escaped ${dirInfo.label}`);
  }

  assertNoAncestorSymlinks(targetPath, `${dirInfo.label}/${normalized.id}.md`, dirInfo.stopDir);
  fs.mkdirSync(dirInfo.dir, { recursive: true, mode: 0o700 });

  const savedResult = withExclusiveLock(
    targetPath,
    () => {
      const existingSt = assertNotSymlinkIfExists(targetPath, `${dirInfo.label}/${normalized.id}.md`);
      if (existingSt) {
        if (!existingSt.isFile()) {
          throw new DomainForgeError('InvalidAgentFile', `Target '${targetPath}' is not a regular file`);
        }
        const rawExisting = readRegularFileBounded(
          targetPath,
          MAX_FORGED_AGENT_FILE_BYTES,
          `${dirInfo.label}/${normalized.id}.md`,
          dirInfo.stopDir
        );
        let existingParsed = null;
        try {
          existingParsed = parseForgedAgentMarkdown(rawExisting, {
            expectedId: normalized.id,
            scope,
            filePath: targetPath,
          });
        } catch {
          // If an existing file was manually edited in a way that broke hash or syntax,
          // protect it unless --force is explicitly supplied!
          if (!force) {
            throw new DomainForgeError(
              'EDITED_AGENT_PROTECTED',
              `[EDITED_AGENT_PROTECTED] Refusing to overwrite modified custom agent file '${normalized.id}.md' in ${scope} scope without --force`
            );
          }
        }
        if (existingParsed && isForgedAgentUserModified(existingParsed) && !force) {
          throw new DomainForgeError(
            'EDITED_AGENT_PROTECTED',
            `[EDITED_AGENT_PROTECTED] Refusing to overwrite user-edited custom agent '${normalized.id}' in ${scope} scope without --force`
          );
        }
      }

      normalized.contentHash = computeForgedAgentContentHash(normalized);
      normalized.computedContentHash = normalized.contentHash;
      normalized.isUserModified = normalized.origin === 'edited';
      const markdown = renderForgedAgentMarkdownFromNormalized(normalized);
      writeAtomicNoFollow(
        targetPath,
        markdown,
        `${dirInfo.label}/${normalized.id}.md`,
        0o600,
        dirInfo.stopDir
      );

      return {
        ok: true,
        agent: {
          ...normalized,
          scope,
          path: targetPath,
        },
        scope,
        path: targetPath,
        byteLength: Buffer.byteLength(markdown, 'utf8'),
      };
    },
    { label: `${normalized.id}.md`, stopDir: dirInfo.stopDir }
  );

  const lifecycleEvent =
    typeof opts._lifecycleEvent === 'string' && opts._lifecycleEvent
      ? opts._lifecycleEvent
      : normalized.origin === 'edited'
        ? 'edited'
        : normalized.origin === 'promoted'
          ? scope === 'global'
            ? 'kept_global'
            : 'kept_project'
          : 'forged';
  emitForgedLifecycleEventSafe(
    {
      tsUtc: normalized.updatedAtUtc,
      event: lifecycleEvent,
      agentId: normalized.id,
      domain: normalized.domain,
      archetype: normalized.archetype,
      toolingNeed: normalized.toolingNeed,
      toolGaps: normalized.toolGaps,
    },
    dirs,
    opts,
    scope
  );

  return savedResult;
}

/**
 * Promote a forged/custom agent from `fromScope` (default: `session`, or `project`)
 * into `toScope` (`project` or `global`), preserving `origin: 'edited'` if edited
 * or setting `origin: 'promoted'`.
 */
function promoteForgedAgent(id, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const toScope = opts.toScope !== undefined ? String(opts.toScope).trim().toLowerCase() : 'project';
  if (toScope !== 'project' && toScope !== 'global') {
    throw new DomainForgeError(
      'InvalidPromoteTargetScope',
      `promoteForgedAgent toScope must be 'project' or 'global', got '${toScope}'`
    );
  }

  let sourceAgent = null;
  if (opts.fromScope) {
    sourceAgent = resolveCustomAgent(id, { ...opts, scope: opts.fromScope });
  } else {
    sourceAgent = resolveCustomAgent(id, { ...opts, scope: 'all' });
  }
  if (!sourceAgent) {
    throw new DomainForgeError('AgentNotFound', `Custom agent '${id}' not found`);
  }

  const nextOrigin = isForgedAgentUserModified(sourceAgent) ? 'edited' : 'promoted';
  const saved = saveForgedAgent(
    {
      ...sourceAgent,
      'disable-model-invocation': true,
      origin: nextOrigin,
      updatedAtUtc: new Date().toISOString(),
    },
    {
      ...opts,
      scope: toScope,
      force: Boolean(opts.force),
      _lifecycleEvent: toScope === 'global' ? 'kept_global' : 'kept_project',
    }
  );

  return {
    ok: true,
    id: saved.agent.id,
    fromScope: sourceAgent.scope,
    toScope,
    origin: saved.agent.origin,
    path: saved.path,
    agent: saved.agent,
  };
}

function mergeListUnique(existing, additions) {
  const base = Array.isArray(existing) ? [...existing] : [];
  const seen = new Set(base.map((item) => String(item).trim().toLowerCase()));
  for (const item of Array.isArray(additions) ? additions : []) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      base.push(trimmed);
    }
  }
  return base;
}

/**
 * Apply structured tweaks to an existing custom/forged `.md` agent, automatically
 * setting `origin: 'edited'` and recalculating `content_hash`.
 */
function tweakForgedAgent(id, patch, options = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('tweakForgedAgent patch must be a plain object');
  }
  for (const key of Object.keys(patch)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new DomainForgeError('ForbiddenPatchKey', `Forbidden prototype key '${key}' in tweak patch`);
    }
  }

  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const lookupScope = opts.scope ? String(opts.scope).trim().toLowerCase() : 'all';
  const current = resolveCustomAgent(id, { ...opts, scope: lookupScope });
  if (!current) {
    throw new DomainForgeError('AgentNotFound', `Custom agent '${id}' not found`);
  }

  const targetScope = opts.scope ? String(opts.scope).trim().toLowerCase() : current.scope;

  const updatedSpec = {
    ...current,
    'disable-model-invocation': true,
    domain: patch.domain !== undefined ? patch.domain : current.domain,
    toolingNeed:
      patch.toolingNeed !== undefined
        ? patch.toolingNeed
        : patch.tooling_need !== undefined
          ? patch.tooling_need
          : current.toolingNeed,
    microsparkLens:
      patch.microsparkLens !== undefined
        ? patch.microsparkLens
        : patch.microspark_lens !== undefined
          ? patch.microspark_lens
          : current.microsparkLens,
    verifiedBy:
      patch.verifiedBy !== undefined
        ? patch.verifiedBy
        : patch.verified_by !== undefined
          ? patch.verified_by
          : current.verifiedBy,
    priority: patch.priority !== undefined ? patch.priority : current.priority,
    frameworks:
      patch.frameworks !== undefined
        ? patch.frameworks
        : mergeListUnique(current.frameworks, patch.addFrameworks),
    invariants:
      patch.invariants !== undefined
        ? patch.invariants
        : mergeListUnique(current.invariants, patch.addInvariants),
    antiPatterns:
      patch.antiPatterns !== undefined
        ? patch.antiPatterns
        : mergeListUnique(current.antiPatterns, patch.addAntiPatterns),
    toolingStrategy:
      patch.toolingStrategy !== undefined
        ? patch.toolingStrategy
        : mergeListUnique(current.toolingStrategy, patch.addToolingStrategy),
    skills:
      patch.skills !== undefined
        ? patch.skills
        : mergeListUnique(current.skills, patch.addSkills),
    toolGaps:
      patch.toolGaps !== undefined
        ? patch.toolGaps
        : mergeListUnique(current.toolGaps, patch.addToolGaps),
    origin: 'edited',
    updatedAtUtc: new Date().toISOString(),
  };

  return saveForgedAgent(updatedSpec, {
    ...opts,
    scope: targetScope,
    force: true,
    _lifecycleEvent:
      typeof opts._lifecycleEvent === 'string' && opts._lifecycleEvent ? opts._lifecycleEvent : 'edited',
  });
}

/**
 * Ergonomically create a new custom `.md` domain specialist directly in `project`
 * (default), `global`, or `session` scope, filling archetype defaults, HUD code,
 * verifier pairing, and structured sections when omitted.
 */
function createCustomAgent(rawSpec, options = {}) {
  if (!rawSpec || typeof rawSpec !== 'object' || Array.isArray(rawSpec)) {
    throw new TypeError('createCustomAgent spec must be a plain object');
  }
  for (const key of Object.keys(rawSpec)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new DomainForgeError('ForbiddenSpecKey', `Forbidden prototype key '${key}' in createCustomAgent`);
    }
  }

  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const scope = opts.scope !== undefined ? String(opts.scope).trim().toLowerCase() : 'project';
  if (!VALID_AGENT_SCOPE_SET.has(scope)) {
    throw new DomainForgeError(
      'InvalidAgentScope',
      `createCustomAgent scope must be one of ${VALID_AGENT_SCOPES.join(', ')}, got '${opts.scope}'`
    );
  }

  const idRes = validateCustomAgentId(rawSpec.id);
  if (!idRes.ok) {
    throw new DomainForgeError('InvalidAgentId', idRes.error);
  }
  const archetype =
    typeof rawSpec.archetype === 'string' && rawSpec.archetype.trim()
      ? rawSpec.archetype.trim().toLowerCase()
      : 'strategist';
  if (!VALID_ARCHETYPE_SET.has(archetype)) {
    throw new DomainForgeError(
      'InvalidArchetype',
      `Invalid archetype '${rawSpec.archetype}': expected one of ${VALID_ARCHETYPES.join(', ')}`
    );
  }
  const archSpec = FORGE_ARCHETYPES[archetype];
  const domainRes = validateDomainSlug(rawSpec.domain);
  if (!domainRes.ok) {
    throw new DomainForgeError('InvalidDomain', domainRes.error);
  }
  const defaultHandle = idRes.value
    .split('-')
    .map(toTitleCaseSlugSegment)
    .join('');
  const handle =
    typeof rawSpec.handle === 'string' && rawSpec.handle.trim()
      ? rawSpec.handle.trim()
      : defaultHandle;

  const existingDisc = discoverCustomAgents({ ...opts, scope: 'all' });
  const existingInTier = (existingDisc.byTier[scope] || []).find((a) => a.id === idRes.value);
  if (existingInTier && !opts.force) {
    throw new DomainForgeError(
      'AgentAlreadyExists',
      `Custom agent '${idRes.value}' already exists in ${scope} scope (pass --force to overwrite)`
    );
  }

  const usedCodes = new Set([
    ...BUILTIN_HUD_CODES,
    ...existingDisc.agents.filter((a) => a.id !== idRes.value).map((a) => a.code),
  ]);
  const code = deriveSafeHudCode(rawSpec.code, handle || idRes.value, usedCodes);

  const toolingNeed =
    rawSpec.toolingNeed !== undefined
      ? String(rawSpec.toolingNeed).trim().toLowerCase()
      : rawSpec.tooling_need !== undefined
        ? String(rawSpec.tooling_need).trim().toLowerCase()
        : 'none';
  const writesAllowed =
    archetype === 'verifier'
      ? false
      : rawSpec.writesAllowed !== undefined
        ? Boolean(rawSpec.writesAllowed)
        : rawSpec.writes_allowed !== undefined
          ? Boolean(rawSpec.writes_allowed)
          : archSpec.writesAllowed;

  const priority =
    rawSpec.priority !== undefined && rawSpec.priority !== null
      ? Number(rawSpec.priority)
      : archSpec.defaultPriority;

  let verifiedBy =
    rawSpec.verifiedBy !== undefined
      ? rawSpec.verifiedBy
      : rawSpec.verified_by !== undefined
        ? rawSpec.verified_by
        : undefined;
  if (!writesAllowed) {
    verifiedBy = 'none';
  } else if (!verifiedBy || !String(verifiedBy).trim()) {
    const pairing = selectVerifierPairing(
      {
        id: idRes.value,
        domain: domainRes.value,
        archetype,
        writesAllowed,
        toolingNeed,
      },
      { savedCustomAgents: existingDisc.agents }
    );
    verifiedBy = pairing.verifierId || (isRegulatoryDomain(domainRes.value) ? 'redline-auditor' : 'edgelord-redteam');
  }

  const anchorFocus =
    (typeof rawSpec.anchorFocus === 'string' && rawSpec.anchorFocus.trim()) ||
    (typeof rawSpec.focus === 'string' && rawSpec.focus.trim()) ||
    `${handle} specialist expertise in ${domainRes.value}`;

  const sections = buildDefaultAgentSectionsFromSeed(
    {
      domain: domainRes.value,
      archetype,
      writes: writesAllowed,
      toolingNeed,
      anchorFocus,
      frameworks: rawSpec.frameworks,
      invariants: rawSpec.invariants,
      antiPatterns: rawSpec.antiPatterns,
      toolingStrategy: rawSpec.toolingStrategy,
      toolGaps: rawSpec.toolGaps,
      microsparkLens: rawSpec.microsparkLens || rawSpec.microspark_lens,
    },
    { domain: domainRes.value, subtopics: [] },
    verifiedBy
  );

  const specToSave = {
    schema: FORGED_AGENT_SCHEMA,
    id: idRes.value,
    handle,
    code,
    domain: domainRes.value,
    archetype,
    priority,
    writesAllowed,
    verifiedBy,
    toolingNeed,
    skills: Array.isArray(rawSpec.skills) ? rawSpec.skills : [],
    toolGaps: Array.isArray(rawSpec.toolGaps) ? rawSpec.toolGaps : [],
    'disable-model-invocation': true,
    origin: 'edited',
    microsparkLens: sections.microsparkLens,
    frameworks: sections.frameworks,
    invariants: sections.invariants,
    antiPatterns: sections.antiPatterns,
    toolingStrategy: sections.toolingStrategy,
    updatedAtUtc: new Date().toISOString(),
  };

  return saveForgedAgent(specToSave, {
    ...opts,
    scope,
    force: Boolean(opts.force),
    _lifecycleEvent: scope === 'global' ? 'kept_global' : scope === 'project' ? 'kept_project' : 'forged',
  });
}

/**
 * Rename an existing custom/forged `.md` agent's display `handle`, `id` (moving `<old>.md`
 * to `<new>.md` safely within its scope), or both. Preserves all sections and updates
 * `origin: 'edited'` and `content_hash`.
 */
function renameCustomAgent(id, changes = {}, options = {}) {
  if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
    throw new TypeError('renameCustomAgent changes must be a plain object');
  }
  for (const key of Object.keys(changes)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new DomainForgeError('ForbiddenPatchKey', `Forbidden prototype key '${key}' in renameCustomAgent`);
    }
  }

  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const lookupScope = opts.scope ? String(opts.scope).trim().toLowerCase() : 'all';
  const current = resolveCustomAgent(id, { ...opts, scope: lookupScope });
  if (!current) {
    throw new DomainForgeError('AgentNotFound', `Custom agent '${id}' not found`);
  }

  const targetScope = opts.scope ? String(opts.scope).trim().toLowerCase() : current.scope;
  const rawNewId = changes.newId !== undefined ? changes.newId : changes.toId;
  const rawNewHandle = changes.newHandle !== undefined ? changes.newHandle : changes.handle;

  if (
    (rawNewId === undefined || String(rawNewId).trim() === '') &&
    (rawNewHandle === undefined || String(rawNewHandle).trim() === '')
  ) {
    throw new DomainForgeError(
      'MissingRenameTarget',
      'renameCustomAgent requires newId and/or newHandle'
    );
  }

  let nextId = current.id;
  if (rawNewId !== undefined && String(rawNewId).trim() !== '') {
    const idRes = validateCustomAgentId(rawNewId);
    if (!idRes.ok) {
      throw new DomainForgeError('InvalidAgentId', idRes.error);
    }
    nextId = idRes.value;
  }

  let nextHandle = current.handle;
  if (rawNewHandle !== undefined && String(rawNewHandle).trim() !== '') {
    const handleRes = validateCustomHandle(rawNewHandle);
    if (!handleRes.ok) {
      throw new DomainForgeError('InvalidHandle', handleRes.error);
    }
    nextHandle = handleRes.value;
  }

  const idChanged = nextId !== current.id;
  const existingDisc = discoverCustomAgents({ ...opts, scope: 'all' });
  if (idChanged) {
    const conflict = (existingDisc.byTier[targetScope] || []).find((a) => a.id === nextId);
    if (conflict && !opts.force) {
      throw new DomainForgeError(
        'AgentAlreadyExists',
        `Cannot rename '${current.id}' to '${nextId}': target already exists in ${targetScope} scope (pass --force to overwrite)`
      );
    }
  }

  let nextCode = current.code;
  if (changes.newCode !== undefined && String(changes.newCode).trim() !== '') {
    const usedCodes = new Set([
      ...BUILTIN_HUD_CODES,
      ...existingDisc.agents.filter((a) => a.id !== current.id && a.id !== nextId).map((a) => a.code),
    ]);
    nextCode = deriveSafeHudCode(changes.newCode, nextHandle, usedCodes);
  }

  const saved = saveForgedAgent(
    {
      ...current,
      id: nextId,
      handle: nextHandle,
      code: nextCode,
      'disable-model-invocation': true,
      origin: 'edited',
      updatedAtUtc: new Date().toISOString(),
    },
    {
      ...opts,
      scope: targetScope,
      force: true,
      _lifecycleEvent: 'edited',
    }
  );

  if (idChanged) {
    deleteCustomAgent(current.id, {
      ...opts,
      scope: targetScope,
      recordLifecycleEvent: false,
    });
  }

  return {
    ok: true,
    previousId: current.id,
    previousHandle: current.handle,
    id: saved.agent.id,
    handle: saved.agent.handle,
    code: saved.agent.code,
    scope: targetScope,
    path: saved.path,
    idChanged,
    agent: saved.agent,
  };
}

/**
 * Delete a custom/forged `.md` agent from an explicit tier (`session`, `project`, or `global`).
 */
function deleteCustomAgent(id, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const idRes = validateCustomAgentId(id);
  if (!idRes.ok) {
    throw new DomainForgeError('InvalidAgentId', idRes.error);
  }
  if (!opts.scope || !VALID_AGENT_SCOPE_SET.has(String(opts.scope).trim().toLowerCase())) {
    throw new DomainForgeError(
      'MissingDeleteScope',
      `deleteCustomAgent requires an explicit scope (${VALID_AGENT_SCOPES.join(' | ')})`
    );
  }
  const scope = String(opts.scope).trim().toLowerCase();
  const dirs = resolveCustomAgentDirs(opts);
  const dirInfo = resolveScopeDirInfo(dirs, scope);
  const targetPath = path.join(dirInfo.dir, `${idRes.value}.md`);

  assertNoAncestorSymlinks(targetPath, `${dirInfo.label}/${idRes.value}.md`, dirInfo.stopDir);
  const existing = assertNotSymlinkIfExists(targetPath, `${dirInfo.label}/${idRes.value}.md`);
  if (!existing) {
    return { ok: true, deleted: false, id: idRes.value, scope, path: targetPath };
  }

  let deletedMeta = null;
  const delResult = withExclusiveLock(
    targetPath,
    () => {
      const st = assertNotSymlinkIfExists(targetPath, `${dirInfo.label}/${idRes.value}.md`);
      if (!st) {
        return { ok: true, deleted: false, id: idRes.value, scope, path: targetPath };
      }
      if (!st.isFile()) {
        throw new DomainForgeError('InvalidAgentFile', `Refusing to delete non-regular file: ${targetPath}`);
      }
      try {
        const rawMd = readRegularFileBounded(
          targetPath,
          MAX_FORGED_AGENT_FILE_BYTES,
          `${dirInfo.label}/${idRes.value}.md`,
          dirInfo.stopDir
        );
        const parsed = parseForgedAgentMarkdown(rawMd, {
          expectedId: idRes.value,
          scope,
          filePath: targetPath,
        });
        deletedMeta = {
          domain: parsed.domain,
          archetype: parsed.archetype,
          toolingNeed: parsed.toolingNeed,
          toolGaps: parsed.toolGaps,
        };
      } catch (err) {
        if (isFatalFsSecurityError(err)) throw err;
        deletedMeta = null;
      }
      fs.unlinkSync(targetPath);
      return { ok: true, deleted: true, id: idRes.value, scope, path: targetPath };
    },
    { label: `${idRes.value}.md`, stopDir: dirInfo.stopDir }
  );

  if (delResult.deleted) {
    emitForgedLifecycleEventSafe(
      {
        tsUtc: new Date().toISOString(),
        event: 'deleted',
        agentId: idRes.value,
        domain: deletedMeta ? deletedMeta.domain : null,
        archetype: deletedMeta ? deletedMeta.archetype : null,
        toolingNeed: deletedMeta ? deletedMeta.toolingNeed : null,
        toolGaps: deletedMeta ? deletedMeta.toolGaps : [],
      },
      dirs,
      opts,
      scope
    );
  }

  return delResult;
}

/**
 * Export a validated custom/forged `.md` agent as canonical Markdown (and optionally
 * write it atomically to `options.outPath`).
 */
function exportCustomAgent(id, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const agent = resolveCustomAgent(id, opts);
  if (!agent) {
    throw new DomainForgeError('AgentNotFound', `Custom agent '${id}' not found`);
  }
  const dirs = resolveCustomAgentDirs(opts);
  const dirInfo = resolveScopeDirInfo(dirs, agent.scope);
  const markdown = readRegularFileBounded(
    agent.path,
    MAX_FORGED_AGENT_FILE_BYTES,
    `${dirInfo.label}/${agent.id}.md`,
    dirInfo.stopDir
  );
  // Re-parse fail-closed before exporting
  parseForgedAgentMarkdown(markdown, { expectedId: agent.id, scope: agent.scope, filePath: agent.path });

  let outPath = null;
  if (opts.outPath !== undefined && opts.outPath !== null) {
    if (typeof opts.outPath !== 'string' || !opts.outPath.trim() || opts.outPath.includes('\0')) {
      throw new DomainForgeError('InvalidExportPath', 'exportCustomAgent outPath must be a non-empty string');
    }
    if (opts.outPath.trim().split(/[\\/]+/).includes('..')) {
      throw new DomainForgeError('PathTraversal', `Refusing path traversal ("..") in outPath: ${opts.outPath}`);
    }
    outPath = path.resolve(dirs.cwd, opts.outPath.trim());
    assertNoAncestorSymlinks(outPath, 'agent export output file');
    assertNotSymlinkIfExists(outPath, 'agent export output file');
    writeAtomicNoFollow(outPath, markdown, 'agent export output file', 0o600);
  }

  return {
    ok: true,
    id: agent.id,
    scope: agent.scope,
    markdown,
    byteLength: Buffer.byteLength(markdown, 'utf8'),
    ...(outPath ? { outPath } : {}),
  };
}

/**
 * Validate and import a `crew.agent.v1` Markdown string (or file when `options.fromFile`
 * is true) into `project` or `global` (or `session`) scope fail-closed.
 */
function importCustomAgent(rawMarkdownOrPath, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const scope = opts.scope !== undefined ? String(opts.scope).trim().toLowerCase() : 'project';
  if (!VALID_AGENT_SCOPE_SET.has(scope)) {
    throw new DomainForgeError(
      'InvalidImportScope',
      `importCustomAgent scope must be one of ${VALID_AGENT_SCOPES.join(', ')}, got '${opts.scope}'`
    );
  }

  let rawMarkdown = rawMarkdownOrPath;
  if (opts.fromFile === true) {
    if (typeof rawMarkdownOrPath !== 'string' || !rawMarkdownOrPath.trim() || rawMarkdownOrPath.includes('\0')) {
      throw new DomainForgeError('InvalidImportPath', 'importCustomAgent requires a non-empty file path');
    }
    if (rawMarkdownOrPath.trim().split(/[\\/]+/).includes('..')) {
      throw new DomainForgeError(
        'PathTraversal',
        `Refusing path traversal ("..") in import path: ${rawMarkdownOrPath}`
      );
    }
    const baseCwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? path.resolve(opts.cwd.trim()) : process.cwd();
    const resolvedImportPath = path.resolve(baseCwd, rawMarkdownOrPath.trim());
    assertNoAncestorSymlinks(resolvedImportPath, 'imported agent Markdown file');
    assertNotSymlinkIfExists(resolvedImportPath, 'imported agent Markdown file');
    rawMarkdown = readRegularFileBounded(
      resolvedImportPath,
      MAX_FORGED_AGENT_FILE_BYTES,
      'imported agent Markdown file'
    );
  }

  const parsed = parseForgedAgentMarkdown(rawMarkdown);
  const preservedOrigin = isForgedAgentUserModified(parsed) ? 'edited' : parsed.origin;
  const saved = saveForgedAgent(
    {
      ...parsed,
      origin: preservedOrigin,
      'disable-model-invocation': true,
      updatedAtUtc: new Date().toISOString(),
    },
    {
      ...opts,
      scope,
      force: Boolean(opts.force),
    }
  );
  return {
    ok: true,
    id: saved.agent.id,
    scope: saved.scope,
    path: saved.path,
    agent: saved.agent,
  };
}

function encodeTopicCheckBuiltinToon() {
  return encodeToon(
    {
      builtin_crew: BUILTIN_PERSONA_SUMMARIES.map((p) => ({
        id: p.id,
        handle: p.handle,
        priority: p.priority,
        focus: p.summary,
      })),
    },
    { minTabularRows: 1 }
  );
}

function encodeTopicCheckSavedAgentsToon(savedSummaries, limit) {
  const rows =
    savedSummaries.length === 0 || limit <= 0
      ? []
      : savedSummaries.slice(0, limit).map((a) => ({
          id: a.id,
          handle: a.handle,
          domain: a.domain,
          archetype: a.archetype,
          tooling: a.toolingNeed,
        }));
  return encodeToon({ saved_agents: rows }, { minTabularRows: 1 });
}

function assembleTopicCheckPromptText(cleanTask, builtinBlock, savedSummaries, taskBudget, savedLimit) {
  const taskLine = sliceUtf8Bounded(cleanTask, taskBudget);
  return [
    `Tier-1 Crew Roster Topic-Check (${TOPIC_CHECK_SCHEMA}):`,
    `Task: ${taskLine}`,
    builtinBlock,
    '# Reuse matching saved_agents in keep_existing before forging:',
    encodeTopicCheckSavedAgentsToon(savedSummaries, savedLimit),
    'Reply ONLY with valid YAML:',
    `schema: ${TOPIC_CHECK_SCHEMA}`,
    'domain: <category>.<specialty>',
    'subtopics: [<slug1>, <slug2>]',
    'tooling_need: none|optional|required',
    'fit: strong|partial|gap',
    'keep_existing: [<builtin-or-saved-id>]',
    'forge: # 0..4 specialists; empty [] if fit=strong. If tooling_need=none, anchor purely in domain frameworks/invariants (zero fake CLI tools). Verifier writes MUST be false.',
    '  - id: <slug>',
    '    handle: <DisplayName>',
    '    code: <2-3_UPPER>',
    '    archetype: strategist|investigator|producer|verifier|synthesizer',
    '    writes: true|false',
    '    anchor_focus: "<1-line standards, edge cases, and failure modes>"',
    '    skills: []',
    '    tool_gaps: []',
  ].join('\n');
}

/**
 * Build the Tier-1 Succinct Topic-Check classifier + seed prompt (`<= 4096 B`),
 * embedding all 16 built-in Crew 1-line summaries plus any saved custom agents
 * from `project` / `global` tiers so saved domain experts are reused first.
 */
function buildTopicCheckPrompt(options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const cleanTask = sanitizePromptLine(typeof opts.prompt === 'string' ? opts.prompt : '', 760);
  if (!cleanTask) {
    throw new DomainForgeError('EmptyTopicPrompt', 'buildTopicCheckPrompt requires a non-empty prompt');
  }
  const discovered = discoverCustomAgents({
    cwd: opts.cwd,
    slug: opts.slug,
    configDir: opts.configDir,
    env: opts.env,
    scope: 'all',
  });
  const savedSummaries = discovered.agents.slice(0, 32).map((a) => ({
    id: a.id,
    handle: a.handle,
    code: a.code,
    domain: a.domain,
    archetype: a.archetype,
    toolingNeed: a.toolingNeed,
    scope: a.scope,
  }));
  const builtinBlock = encodeTopicCheckBuiltinToon();

  let savedLimit = savedSummaries.length;
  let taskBudget = 760;
  let promptText = assembleTopicCheckPromptText(cleanTask, builtinBlock, savedSummaries, taskBudget, savedLimit);
  while (Buffer.byteLength(promptText, 'utf8') > MAX_TOPIC_CHECK_PROMPT_BYTES && savedLimit > 2) {
    savedLimit -= 1;
    promptText = assembleTopicCheckPromptText(cleanTask, builtinBlock, savedSummaries, taskBudget, savedLimit);
  }
  while (Buffer.byteLength(promptText, 'utf8') > MAX_TOPIC_CHECK_PROMPT_BYTES && taskBudget > 64) {
    taskBudget = Math.floor(taskBudget * 0.7);
    promptText = assembleTopicCheckPromptText(cleanTask, builtinBlock, savedSummaries, taskBudget, savedLimit);
  }
  if (Buffer.byteLength(promptText, 'utf8') > MAX_TOPIC_CHECK_PROMPT_BYTES) {
    promptText = sliceUtf8Bounded(promptText, MAX_TOPIC_CHECK_PROMPT_BYTES);
  }
  const byteLength = Buffer.byteLength(promptText, 'utf8');
  return {
    schema: TOPIC_CHECK_SCHEMA,
    promptText,
    byteLength,
    estimatedTokens: Math.ceil(byteLength / 4),
    builtinCount: BUILTIN_PERSONA_SUMMARIES.length,
    savedCustomAgents: savedSummaries.slice(0, savedLimit),
  };
}

function extractFirstCodeFenceOrRawLinear(rawText) {
  const lines = rawText.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  let inFence = false;
  let fenceTicks = '';
  let fenceLines = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!inFence) {
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
        const ch = trimmed[0];
        let count = 0;
        while (count < trimmed.length && trimmed[count] === ch) count += 1;
        fenceTicks = ch.repeat(count);
        inFence = true;
        fenceLines = [];
      }
    } else if (trimmed.startsWith(fenceTicks) && trimmed.slice(fenceTicks.length).trim() === '') {
      const candidate = fenceLines.join('\n').trim();
      if (candidate.includes('domain') || candidate.includes('schema') || candidate.startsWith('{')) {
        return candidate;
      }
      inFence = false;
      fenceLines = [];
    } else {
      fenceLines.push(lines[i]);
    }
  }
  return rawText.trim();
}

function parseTopicCheckYamlLinear(body) {
  const lines = body.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  const result = {};
  let activeTopListKey = null;
  let inForgeList = false;
  let currentForgeItem = null;
  let activeForgeItemListKey = null;

  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed === '---') continue;

    let indent = 0;
    while (indent < rawLine.length && (rawLine[indent] === ' ' || rawLine[indent] === '\t')) {
      indent += 1;
    }

    if (indent === 0 && !trimmed.startsWith('-')) {
      activeTopListKey = null;
      inForgeList = false;
      currentForgeItem = null;
      activeForgeItemListKey = null;

      const colonIdx = trimmed.indexOf(':');
      if (colonIdx <= 0) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      if (FORBIDDEN_PROTO_KEYS.has(key)) {
        throw new DomainForgeError('ForbiddenTopicCheckKey', `Forbidden prototype key '${key}' in topic-check YAML`);
      }
      const valRaw = stripUnquotedYamlCommentLinear(trimmed.slice(colonIdx + 1));

      if (key === 'forge') {
        if (valRaw.startsWith('[')) {
          const parsedInline = parseInlineYamlArrayLinear(valRaw);
          if (!Array.isArray(parsedInline) || parsedInline.length > 0) {
            throw new DomainForgeError(
              'InvalidForgeArray',
              'Inline forge array in YAML must be empty [] or a block mapping list'
            );
          }
          result.forge = [];
        } else if (valRaw === '') {
          result.forge = [];
          inForgeList = true;
        } else {
          throw new DomainForgeError('InvalidForgeArray', `Invalid forge value '${valRaw}' in topic-check YAML`);
        }
        continue;
      }

      if (valRaw === '') {
        result[key] = [];
        activeTopListKey = key;
      } else if (valRaw.startsWith('[')) {
        const arr = parseInlineYamlArrayLinear(valRaw);
        if (arr === null) {
          throw new DomainForgeError('MalformedTopicCheckArray', `Malformed array for '${key}'`);
        }
        result[key] = arr;
      } else {
        result[key] = unquoteYamlScalarLinear(valRaw);
      }
      continue;
    }

    if (activeTopListKey && trimmed.startsWith('-')) {
      const itemVal = unquoteYamlScalarLinear(trimmed.slice(1));
      if (itemVal !== '' && itemVal !== null) {
        result[activeTopListKey].push(String(itemVal));
      }
      continue;
    }

    if (inForgeList) {
      if (activeForgeItemListKey && indent > 2 && trimmed.startsWith('-')) {
        const subVal = unquoteYamlScalarLinear(trimmed.slice(1));
        if (subVal !== '' && subVal !== null && currentForgeItem) {
          currentForgeItem[activeForgeItemListKey].push(String(subVal));
        }
        continue;
      }

      if (trimmed.startsWith('- ') || trimmed === '-') {
        currentForgeItem = {};
        result.forge.push(currentForgeItem);
        activeForgeItemListKey = null;
        const rest = trimmed.slice(1).trim();
        if (rest) {
          const colonIdx = rest.indexOf(':');
          if (colonIdx > 0) {
            const k = rest.slice(0, colonIdx).trim();
            if (FORBIDDEN_PROTO_KEYS.has(k)) {
              throw new DomainForgeError('ForbiddenTopicCheckKey', `Forbidden prototype key '${k}' in forge item`);
            }
            const v = stripUnquotedYamlCommentLinear(rest.slice(colonIdx + 1));
            if (v === '') {
              currentForgeItem[k] = [];
              activeForgeItemListKey = k;
            } else if (v.startsWith('[')) {
              const arr = parseInlineYamlArrayLinear(v);
              if (arr === null) {
                throw new DomainForgeError('MalformedTopicCheckArray', `Malformed inline array for '${k}'`);
              }
              currentForgeItem[k] = arr;
            } else {
              currentForgeItem[k] = unquoteYamlScalarLinear(v);
            }
          }
        }
        continue;
      }

      if (currentForgeItem) {
        activeForgeItemListKey = null;
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx > 0) {
          const k = trimmed.slice(0, colonIdx).trim();
          if (FORBIDDEN_PROTO_KEYS.has(k)) {
            throw new DomainForgeError('ForbiddenTopicCheckKey', `Forbidden prototype key '${k}' in forge item`);
          }
          const v = stripUnquotedYamlCommentLinear(trimmed.slice(colonIdx + 1));
          if (v === '') {
            currentForgeItem[k] = [];
            activeForgeItemListKey = k;
          } else if (v.startsWith('[')) {
            const arr = parseInlineYamlArrayLinear(v);
            if (arr === null) {
              throw new DomainForgeError('MalformedTopicCheckArray', `Malformed inline array for '${k}'`);
            }
            currentForgeItem[k] = arr;
          } else {
            currentForgeItem[k] = unquoteYamlScalarLinear(v);
          }
        }
      }
    }
  }

  return result;
}

/**
 * Parse and validate a Tier-1 topic-check response (YAML fenced, raw YAML, or JSON)
 * in strictly O(N) linear time (`crew.topic-check.v1`).
 */
function parseTopicCheckResult(rawInput) {
  let rawObj = null;
  if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    rawObj = rawInput;
  } else if (typeof rawInput === 'string') {
    if (Buffer.byteLength(rawInput, 'utf8') > MAX_FORGED_AGENT_FILE_BYTES * 2) {
      throw new DomainForgeError('TopicCheckResponseTooLarge', 'Topic-check response exceeds 32 KiB limit');
    }
    if (hasLoneSurrogate(rawInput) || hasDisallowedDocumentControlChars(rawInput)) {
      throw new DomainForgeError(
        'ControlCharactersForbidden',
        'Topic-check response contains disallowed control characters or lone surrogates'
      );
    }
    if (containsBoardCommentMarkers(rawInput)) {
      throw new DomainForgeError(
        'CommentDelimitersForbidden',
        'Topic-check response must not contain HTML comment delimiters (<!-- or -->)'
      );
    }
    const extracted = extractFirstCodeFenceOrRawLinear(rawInput);
    if (extracted.startsWith('{')) {
      try {
        rawObj = JSON.parse(extracted);
      } catch (err) {
        throw new DomainForgeError('MalformedTopicCheckJson', `Invalid JSON in topic-check response: ${err.message}`);
      }
    } else {
      rawObj = parseTopicCheckYamlLinear(extracted);
    }
  } else {
    throw new DomainForgeError('InvalidTopicCheckInput', 'Topic-check input must be a string or object');
  }

  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    throw new DomainForgeError('InvalidTopicCheckShape', 'Topic-check response did not parse to an object');
  }
  for (const ownKey of Object.getOwnPropertyNames(rawObj)) {
    if (FORBIDDEN_PROTO_KEYS.has(ownKey)) {
      throw new DomainForgeError('ForbiddenTopicCheckKey', `Forbidden prototype key '${ownKey}' in topic-check object`);
    }
  }

  const schema = rawObj.schema !== undefined ? String(rawObj.schema).trim() : TOPIC_CHECK_SCHEMA;
  if (schema !== TOPIC_CHECK_SCHEMA) {
    throw new DomainForgeError('InvalidTopicCheckSchema', `Expected schema '${TOPIC_CHECK_SCHEMA}', got '${schema}'`);
  }

  const domainRes = validateDomainSlug(rawObj.domain);
  if (!domainRes.ok) {
    throw new DomainForgeError('InvalidTopicCheckDomain', domainRes.error);
  }

  const rawTooling = rawObj.toolingNeed !== undefined ? rawObj.toolingNeed : rawObj.tooling_need;
  const toolingNeed = typeof rawTooling === 'string' ? rawTooling.trim().toLowerCase() : '';
  if (!VALID_TOOLING_NEED_SET.has(toolingNeed)) {
    throw new DomainForgeError(
      'InvalidTopicCheckToolingNeed',
      `tooling_need '${rawTooling}' must be one of: ${VALID_TOOLING_NEEDS.join(', ')}`
    );
  }

  const fit = typeof rawObj.fit === 'string' ? rawObj.fit.trim().toLowerCase() : '';
  if (!VALID_ROSTER_FIT_SET.has(fit)) {
    throw new DomainForgeError(
      'InvalidTopicCheckFit',
      `fit '${rawObj.fit}' must be one of: ${VALID_ROSTER_FITS.join(', ')}`
    );
  }

  if (rawObj.subtopics !== undefined && !Array.isArray(rawObj.subtopics)) {
    throw new DomainForgeError('InvalidSubtopics', 'subtopics must be an array when provided');
  }
  const rawSubtopics = Array.isArray(rawObj.subtopics) ? rawObj.subtopics : [];
  const subtopics = [];
  for (let i = 0; i < Math.min(rawSubtopics.length, MAX_SUBTOPICS); i += 1) {
    const check = validateSingleLineProse(String(rawSubtopics[i]), `subtopics[${i}]`, 48);
    if (!check.ok) {
      throw new DomainForgeError('InvalidSubtopic', check.error);
    }
    subtopics.push(check.value);
  }

  const rawKeep =
    rawObj.keepExisting !== undefined
      ? rawObj.keepExisting
      : rawObj.keep_existing !== undefined
        ? rawObj.keep_existing
        : [];
  if (!Array.isArray(rawKeep)) {
    throw new DomainForgeError('InvalidKeepExisting', 'keep_existing must be an array');
  }
  const keepExisting = [];
  const seenKeep = new Set();
  for (let i = 0; i < Math.min(rawKeep.length, MAX_KEEP_EXISTING); i += 1) {
    const item = String(rawKeep[i] ?? '').trim().toLowerCase();
    if (!item) continue;
    if (!slugOk(item)) {
      throw new DomainForgeError('InvalidKeepExistingId', `Invalid keep_existing id '${rawKeep[i]}'`);
    }
    if (!seenKeep.has(item)) {
      seenKeep.add(item);
      keepExisting.push(item);
    }
  }

  const rawForge = rawObj.forge !== undefined ? rawObj.forge : [];
  if (!Array.isArray(rawForge)) {
    throw new DomainForgeError('InvalidForgeArray', 'forge must be an array');
  }
  if (rawForge.length > MAX_FORGED_SLICES_PER_PLAN) {
    throw new DomainForgeError(
      'TooManyForgedSlices',
      `forge count (${rawForge.length}) exceeds MAX_FORGED_SLICES_PER_PLAN (${MAX_FORGED_SLICES_PER_PLAN})`
    );
  }

  const forge = [];
  const seenForgeIds = new Set();
  const seenForgeHandles = new Set();
  const usedCodes = new Set();

  for (let i = 0; i < rawForge.length; i += 1) {
    const item = rawForge[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new DomainForgeError('InvalidForgeSeed', `forge[${i}] must be an object`);
    }
    for (const ownKey of Object.getOwnPropertyNames(item)) {
      if (FORBIDDEN_PROTO_KEYS.has(ownKey)) {
        throw new DomainForgeError('ForbiddenTopicCheckKey', `Forbidden prototype key '${ownKey}' in forge[${i}]`);
      }
    }
    const idCheck = validateCustomAgentId(item.id);
    if (!idCheck.ok) {
      throw new DomainForgeError('InvalidForgeSeedId', `forge[${i}]: ${idCheck.error}`);
    }
    if (seenForgeIds.has(idCheck.value)) {
      throw new DomainForgeError('DuplicateForgeSeedId', `Duplicate forged agent id '${idCheck.value}'`);
    }
    seenForgeIds.add(idCheck.value);

    const handleCheck = validateCustomHandle(item.handle);
    if (!handleCheck.ok) {
      throw new DomainForgeError('InvalidForgeSeedHandle', `forge[${i}]: ${handleCheck.error}`);
    }
    const handleLower = handleCheck.value.toLowerCase();
    if (seenForgeHandles.has(handleLower)) {
      throw new DomainForgeError('DuplicateForgeSeedHandle', `Duplicate forged agent handle '${handleCheck.value}'`);
    }
    seenForgeHandles.add(handleLower);

    const archetype = typeof item.archetype === 'string' ? item.archetype.trim().toLowerCase() : '';
    if (!VALID_ARCHETYPE_SET.has(archetype)) {
      throw new DomainForgeError(
        'InvalidForgeSeedArchetype',
        `forge[${i}] archetype '${item.archetype}' must be one of: ${VALID_ARCHETYPES.join(', ')}`
      );
    }

    const rawWrites =
      item.writes !== undefined
        ? item.writes
        : item.writesAllowed !== undefined
          ? item.writesAllowed
          : item.writes_allowed !== undefined
            ? item.writes_allowed
            : FORGE_ARCHETYPES[archetype].writesAllowed;
    if (typeof rawWrites !== 'boolean') {
      throw new DomainForgeError('InvalidForgeSeedWrites', `forge[${i}] writes must be a boolean`);
    }
    if (archetype === 'verifier' && rawWrites !== false) {
      throw new DomainForgeError(
        'VerifierWriteForbidden',
        `forge[${i}] ('${idCheck.value}') has archetype 'verifier' and MUST have writes: false`
      );
    }

    let code;
    if (item.code !== undefined && item.code !== null && String(item.code).trim() !== '') {
      const codeCheck = validateHudCode(String(item.code));
      if (!codeCheck.ok) {
        throw new DomainForgeError('InvalidForgeSeedCode', `forge[${i}]: ${codeCheck.error}`);
      }
      if (usedCodes.has(codeCheck.value)) {
        code = deriveSafeHudCode('', handleCheck.value, usedCodes);
      } else {
        code = codeCheck.value;
      }
    } else {
      code = deriveSafeHudCode('', handleCheck.value, usedCodes);
    }
    usedCodes.add(code);

    const rawAnchor = item.anchorFocus !== undefined ? item.anchorFocus : item.anchor_focus;
    const anchorCheck = validateSingleLineProse(
      rawAnchor !== undefined ? String(rawAnchor) : `${handleCheck.value} specialist in ${domainRes.value}`,
      `forge[${i}].anchor_focus`,
      MAX_SECTION_ITEM_CHARS
    );
    if (!anchorCheck.ok) {
      throw new DomainForgeError('InvalidForgeSeedAnchor', anchorCheck.error);
    }

    const skillsRes = validateStringListField(
      item.skills !== undefined ? item.skills : [],
      (s) => validateSkillRef(s),
      `forge[${i}].skills`,
      { minItems: 0, maxItems: MAX_SKILLS_PER_AGENT }
    );
    if (!skillsRes.ok) {
      throw new DomainForgeError('InvalidForgeSeedSkills', skillsRes.errors.join('; '));
    }

    const rawGaps = item.toolGaps !== undefined ? item.toolGaps : (item.tool_gaps ?? []);
    const gapsRes = validateStringListField(
      rawGaps,
      (g, lbl) => validateCoarseTag(g, lbl, 48),
      `forge[${i}].tool_gaps`,
      { minItems: 0, maxItems: MAX_TOOL_GAPS_PER_AGENT }
    );
    if (!gapsRes.ok) {
      throw new DomainForgeError('InvalidForgeSeedToolGaps', gapsRes.errors.join('; '));
    }

    const seedTooling =
      item.toolingNeed !== undefined
        ? String(item.toolingNeed).trim().toLowerCase()
        : item.tooling_need !== undefined
          ? String(item.tooling_need).trim().toLowerCase()
          : toolingNeed;
    if (!VALID_TOOLING_NEED_SET.has(seedTooling)) {
      throw new DomainForgeError('InvalidForgeSeedToolingNeed', `Invalid tooling_need '${seedTooling}'`);
    }

    let seedDomain = domainRes.value;
    if (item.domain !== undefined && item.domain !== null && String(item.domain).trim() !== '') {
      const seedDomainRes = validateDomainSlug(item.domain);
      if (!seedDomainRes.ok) {
        throw new DomainForgeError('InvalidForgeSeedDomain', `forge[${i}]: ${seedDomainRes.error}`);
      }
      seedDomain = seedDomainRes.value;
    }

    let validatedSeedVerifiedBy;
    const hasSeedVerifiedBy = item.verifiedBy !== undefined || item.verified_by !== undefined;
    if (hasSeedVerifiedBy) {
      const rawSeedVb = item.verifiedBy !== undefined ? item.verifiedBy : item.verified_by;
      const vbRes = validateVerifiedByTarget(rawSeedVb, {
        writesAllowed: rawWrites,
        selfId: idCheck.value,
        selfHandle: handleCheck.value,
        selfCode: code,
      });
      if (!vbRes.ok) {
        throw new DomainForgeError('InvalidForgeSeedVerifiedBy', `forge[${i}]: ${vbRes.error}`);
      }
      validatedSeedVerifiedBy = vbRes.value;
    }

    let validatedSeedLens;
    const hasSeedLens = item.microsparkLens !== undefined || item.microspark_lens !== undefined;
    if (hasSeedLens) {
      const rawSeedLens = item.microsparkLens !== undefined ? item.microsparkLens : item.microspark_lens;
      const lensCheck = validateSingleLineProse(rawSeedLens, `forge[${i}].microspark_lens`, MAX_LENS_CHARS);
      if (!lensCheck.ok) {
        throw new DomainForgeError('InvalidForgeSeedLens', lensCheck.error);
      }
      validatedSeedLens = lensCheck.value;
    }

    const validateOptionalSeedSection = (rawListVal, fieldLabel) => {
      if (rawListVal === undefined) return undefined;
      const res = validateStringListField(
        rawListVal,
        (lineItem, lbl) => validateSingleLineProse(lineItem, lbl, MAX_SECTION_ITEM_CHARS),
        `forge[${i}].${fieldLabel}`,
        { minItems: 0, maxItems: MAX_SECTION_ITEMS }
      );
      if (!res.ok) {
        throw new DomainForgeError('InvalidForgeSeedSection', res.errors.join('; '));
      }
      return res.value;
    };

    const validatedFrameworks = validateOptionalSeedSection(item.frameworks, 'frameworks');
    const validatedInvariants = validateOptionalSeedSection(item.invariants, 'invariants');
    const validatedAntiPatterns = validateOptionalSeedSection(
      item.antiPatterns !== undefined ? item.antiPatterns : item.anti_patterns,
      'anti_patterns'
    );
    const validatedToolingStrategy = validateOptionalSeedSection(
      item.toolingStrategy !== undefined ? item.toolingStrategy : item.tooling_strategy,
      'tooling_strategy'
    );

    forge.push({
      id: idCheck.value,
      handle: handleCheck.value,
      code,
      domain: seedDomain,
      archetype,
      writes: rawWrites,
      toolingNeed: seedTooling,
      anchorFocus: anchorCheck.value,
      skills: skillsRes.value,
      toolGaps: gapsRes.value,
      ...(validatedSeedVerifiedBy !== undefined ? { verifiedBy: validatedSeedVerifiedBy } : {}),
      ...(validatedSeedLens !== undefined ? { microsparkLens: validatedSeedLens } : {}),
      ...(validatedFrameworks && validatedFrameworks.length > 0 ? { frameworks: validatedFrameworks } : {}),
      ...(validatedInvariants && validatedInvariants.length > 0 ? { invariants: validatedInvariants } : {}),
      ...(validatedAntiPatterns && validatedAntiPatterns.length > 0 ? { antiPatterns: validatedAntiPatterns } : {}),
      ...(validatedToolingStrategy && validatedToolingStrategy.length > 0
        ? { toolingStrategy: validatedToolingStrategy }
        : {}),
    });
  }

  return {
    schema: TOPIC_CHECK_SCHEMA,
    domain: domainRes.value,
    subtopics,
    toolingNeed,
    fit,
    keepExisting,
    forge,
  };
}

function buildDefaultAgentSectionsFromSeed(seed, topicCheck, verifiedBy) {
  const domain = seed.domain || topicCheck.domain;
  const subtopicNote =
    Array.isArray(topicCheck.subtopics) && topicCheck.subtopics.length > 0
      ? ` across ${topicCheck.subtopics.slice(0, 4).join(', ')}`
      : '';
  const isVerifier = seed.archetype === 'verifier' || seed.writes === false;

  const frameworks =
    Array.isArray(seed.frameworks) && seed.frameworks.length > 0
      ? seed.frameworks
      : [
          `Anchor every claim and decision in ${domain} domain standards: ${seed.anchorFocus}.`,
          `Decompose ${domain} problem scope${subtopicNote} into explicit assumptions, materiality thresholds, and verifiable acceptance checks.`,
        ];

  const invariants =
    Array.isArray(seed.invariants) && seed.invariants.length > 0
      ? seed.invariants
      : isVerifier
        ? [
            `Operate strictly read-only (writes_allowed: false); never mutate workspace artifacts or self-approve authored outputs.`,
            `Audit checked ${domain} deliverables line-by-line against governing domain invariants, citing exact artifact evidence and failure modes on [PUSHBACK].`,
          ]
        : [
            `State governing ${domain} assumptions, unit definitions, and boundary conditions explicitly before presenting conclusions.`,
            `Cross-check internal consistency and edge cases across owned ${domain} deliverables prior to ${verifiedBy} review.`,
          ];

  const antiPatterns =
    Array.isArray(seed.antiPatterns) && seed.antiPatterns.length > 0
      ? seed.antiPatterns
      : [
          `Never substitute generic tech-startup boilerplate or unverified prose assertions for concrete ${domain} methodology and evidence.`,
          isVerifier
            ? `Never rubber-stamp outputs without checking boundary edge cases, internal reconciliation, and domain-specific failure modes.`
            : `Never hide unresolved data gaps, unverified extrapolations, or contradictory ${domain} constraints behind confident summaries.`,
        ];

  let toolingStrategy;
  if (Array.isArray(seed.toolingStrategy) && seed.toolingStrategy.length > 0) {
    toolingStrategy = seed.toolingStrategy;
  } else if (seed.toolingNeed === 'none') {
    toolingStrategy = [
      `Pure domain-anchoring persona (tooling_need: none): anchor strictly in ${domain} frameworks, quantitative/qualitative rigor, nuanced context, and failure modes — never invent fake CLI flags, nonexistent binaries, or bogus external tools.`,
    ];
  } else if (seed.toolingNeed === 'optional') {
    const gapNote =
      seed.toolGaps && seed.toolGaps.length > 0
        ? ` Observed optional tool gaps: ${seed.toolGaps.join(', ')}.`
        : '';
    toolingStrategy = [
      `Use deterministic local stdlib scripts or workspace inspection tools when available to verify ${domain} calculations, falling back cleanly to explicit step-by-step domain derivation when specialized tools are absent.${gapNote}`,
    ];
  } else {
    const gapNote =
      seed.toolGaps && seed.toolGaps.length > 0
        ? ` Tracked domain tool gaps: ${seed.toolGaps.join(', ')}.`
        : '';
    toolingStrategy = [
      `Validate available local ${domain} CLI/pipeline tooling upfront before mutating artifacts; surface missing required binaries immediately with deterministic fallback or blocked-tool evidence.${gapNote}`,
    ];
  }

  const microsparkLens =
    seed.microsparkLens ||
    (isVerifier
      ? `Against hard ${domain} standards only, which hidden boundary case or unverified assumption breaks this deliverable first?`
      : `Stripped of inherited ${domain} conventions, what irreducible domain invariant or first-principles check determines whether this output is sound?`);

  return {
    frameworks,
    invariants,
    antiPatterns,
    toolingStrategy,
    microsparkLens: sliceUtf8Bounded(microsparkLens, MAX_LENS_CHARS),
  };
}

/**
 * Cap any Domain Forge JSON report to Axis A `<= 8192` UTF-8 bytes cleanly.
 */
function capForgeOutput(payload, maxBytes = MAX_FORGE_OUTPUT_BYTES) {
  const budget = Number.isInteger(maxBytes) && maxBytes >= 512 ? maxBytes : MAX_FORGE_OUTPUT_BYTES;
  const cleanJson = JSON.stringify(payload);
  if (Buffer.byteLength(cleanJson, 'utf8') <= budget) {
    return payload;
  }

  if (Array.isArray(payload.agents)) {
    const totalCount = payload.agents.length;
    let items = payload.agents.map((a) => ({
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
      ...(a.path ? { path: sliceUtf8Bounded(a.path, 256) } : {}),
    }));
    while (items.length > 0) {
      const cand = {
        ...payload,
        agents: items,
        truncated: true,
        omittedCount: totalCount - items.length,
      };
      if (Buffer.byteLength(JSON.stringify(cand), 'utf8') <= budget) {
        return cand;
      }
      items = items.slice(0, items.length - 1);
    }
    const emptyAgentsCand = {
      ok: Boolean(payload.ok !== false),
      schema: sliceUtf8Bounded(String(payload.schema || FORGED_AGENT_SCHEMA), 64),
      ...(payload.scope ? { scope: sliceUtf8Bounded(String(payload.scope), 32) } : {}),
      count: totalCount,
      agents: [],
      truncated: true,
      omittedCount: totalCount,
    };
    if (Buffer.byteLength(JSON.stringify(emptyAgentsCand), 'utf8') <= budget) {
      return emptyAgentsCand;
    }
  }

  if (payload && payload.proposals && typeof payload.proposals === 'object') {
    let inv = Array.isArray(payload.proposals.invariants) ? [...payload.proposals.invariants] : [];
    let anti = Array.isArray(payload.proposals.antiPatterns) ? [...payload.proposals.antiPatterns] : [];
    const origTotal = inv.length + anti.length;
    const safeAgentId = payload.agentId !== undefined ? sliceUtf8Bounded(String(payload.agentId), 64) : undefined;
    const safeHandle = payload.handle !== undefined ? sliceUtf8Bounded(String(payload.handle), 64) : undefined;
    const safeDomain = payload.domain !== undefined ? sliceUtf8Bounded(String(payload.domain), 64) : undefined;
    const safeScope = payload.scope !== undefined ? sliceUtf8Bounded(String(payload.scope), 32) : undefined;
    const safeOrigin = payload.origin !== undefined ? sliceUtf8Bounded(String(payload.origin), 32) : undefined;
    const safePath = typeof payload.path === 'string' ? sliceUtf8Bounded(payload.path, 256) : undefined;
    while (inv.length > 0 || anti.length > 0) {
      const cand = {
        ok: Boolean(payload.ok !== false),
        ...(safeAgentId !== undefined ? { agentId: safeAgentId } : {}),
        ...(safeHandle !== undefined ? { handle: safeHandle } : {}),
        ...(safeDomain !== undefined ? { domain: safeDomain } : {}),
        ...(safeScope !== undefined ? { scope: safeScope } : {}),
        ...(safePath !== undefined ? { path: safePath } : {}),
        matchedLessonsCount: Number(payload.matchedLessonsCount || 0),
        proposals: { invariants: inv, antiPatterns: anti },
        applied: Boolean(payload.applied),
        ...(safeOrigin !== undefined ? { origin: safeOrigin } : {}),
        truncated: true,
        omittedCount: origTotal - (inv.length + anti.length),
      };
      if (Buffer.byteLength(JSON.stringify(cand), 'utf8') <= budget) {
        return cand;
      }
      if (anti.length >= inv.length && anti.length > 0) {
        anti = anti.slice(0, anti.length - 1);
      } else if (inv.length > 0) {
        inv = inv.slice(0, inv.length - 1);
      }
    }
    const emptyProposalsCand = {
      ok: Boolean(payload.ok !== false),
      ...(safeAgentId !== undefined ? { agentId: safeAgentId } : {}),
      ...(safeHandle !== undefined ? { handle: safeHandle } : {}),
      ...(safeDomain !== undefined ? { domain: safeDomain } : {}),
      ...(safeScope !== undefined ? { scope: safeScope } : {}),
      matchedLessonsCount: Number(payload.matchedLessonsCount || 0),
      proposals: { invariants: [], antiPatterns: [] },
      applied: Boolean(payload.applied),
      ...(safeOrigin !== undefined ? { origin: safeOrigin } : {}),
      truncated: true,
      omittedCount: origTotal,
    };
    if (Buffer.byteLength(JSON.stringify(emptyProposalsCand), 'utf8') <= budget) {
      return emptyProposalsCand;
    }
  }

  if (payload && payload.agent && typeof payload.agent === 'object' && !Array.isArray(payload.agent)) {
    const a = payload.agent;
    let frameworks = Array.isArray(a.frameworks) ? [...a.frameworks] : [];
    let invariants = Array.isArray(a.invariants) ? [...a.invariants] : [];
    let antiPatterns = Array.isArray(a.antiPatterns) ? [...a.antiPatterns] : [];
    let toolingStrategy = Array.isArray(a.toolingStrategy) ? [...a.toolingStrategy] : [];
    const safePath = typeof a.path === 'string' ? sliceUtf8Bounded(a.path, 256) : undefined;
    const buildAgentCand = () => ({
      ok: Boolean(payload.ok !== false),
      schema: payload.schema || FORGED_AGENT_SCHEMA,
      ...(payload.id ? { id: payload.id } : {}),
      ...(payload.scope ? { scope: payload.scope } : {}),
      ...(payload.origin ? { origin: payload.origin } : {}),
      ...(payload.contentHash ? { contentHash: payload.contentHash } : {}),
      ...(safePath !== undefined && payload.path ? { path: safePath } : {}),
      truncated: true,
      agent: {
        schema: a.schema || FORGED_AGENT_SCHEMA,
        id: a.id,
        handle: a.handle,
        code: a.code,
        domain: a.domain,
        archetype: a.archetype,
        priority: a.priority,
        writesAllowed: a.writesAllowed,
        verifiedBy: a.verifiedBy,
        toolingNeed: a.toolingNeed,
        skills: Array.isArray(a.skills) ? a.skills.slice(0, 6) : [],
        toolGaps: Array.isArray(a.toolGaps) ? a.toolGaps.slice(0, 6) : [],
        disableModelInvocation: a.disableModelInvocation,
        origin: a.origin,
        microsparkLens: sliceUtf8Bounded(a.microsparkLens || '', MAX_LENS_CHARS),
        contentHash: a.contentHash,
        updatedAtUtc: a.updatedAtUtc,
        ...(a.scope ? { scope: a.scope } : {}),
        ...(safePath !== undefined ? { path: safePath } : {}),
        frameworks,
        invariants,
        antiPatterns,
        toolingStrategy,
      },
    });
    let cand = buildAgentCand();
    while (
      Buffer.byteLength(JSON.stringify(cand), 'utf8') > budget &&
      (frameworks.length > 0 || invariants.length > 0 || antiPatterns.length > 0 || toolingStrategy.length > 0)
    ) {
      if (toolingStrategy.length > 1) toolingStrategy = toolingStrategy.slice(0, toolingStrategy.length - 1);
      else if (antiPatterns.length > 1) antiPatterns = antiPatterns.slice(0, antiPatterns.length - 1);
      else if (frameworks.length > 1) frameworks = frameworks.slice(0, frameworks.length - 1);
      else if (invariants.length > 1) invariants = invariants.slice(0, invariants.length - 1);
      else {
        frameworks = [];
        invariants = [];
        antiPatterns = [];
        toolingStrategy = [];
      }
      cand = buildAgentCand();
    }
    if (Buffer.byteLength(JSON.stringify(cand), 'utf8') <= budget) {
      return cand;
    }
  }

  if (typeof payload.markdown === 'string') {
    const baseShell = {
      ok: Boolean(payload.ok !== false),
      ...(payload.id !== undefined ? { id: sliceUtf8Bounded(String(payload.id), 64) } : {}),
      ...(payload.scope !== undefined ? { scope: sliceUtf8Bounded(String(payload.scope), 32) } : {}),
      ...(Number.isFinite(payload.byteLength) ? { byteLength: Number(payload.byteLength) } : {}),
      ...(typeof payload.outPath === 'string' ? { outPath: sliceUtf8Bounded(payload.outPath, 256) } : {}),
      markdown: '',
      truncated: true,
    };
    const shellBytes = Buffer.byteLength(JSON.stringify(baseShell), 'utf8');
    let mdBudget = Math.max(0, budget - shellBytes - 16);
    let out = { ...baseShell, markdown: sliceUtf8Bounded(payload.markdown, mdBudget) };
    while (Buffer.byteLength(JSON.stringify(out), 'utf8') > budget && mdBudget > 0) {
      mdBudget = mdBudget <= 8 ? 0 : Math.floor(mdBudget * 0.75);
      out = { ...baseShell, markdown: sliceUtf8Bounded(payload.markdown, mdBudget) };
    }
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') <= budget) {
      return out;
    }
  }

  if (typeof payload.promptText === 'string') {
    let savedList = Array.isArray(payload.savedCustomAgents) ? [...payload.savedCustomAgents] : [];
    let baseShell = {
      ok: Boolean(payload.ok !== false),
      schema: sliceUtf8Bounded(String(payload.schema || TOPIC_CHECK_SCHEMA), 64),
      ...(Number.isFinite(payload.byteLength) ? { byteLength: Number(payload.byteLength) } : {}),
      ...(Number.isFinite(payload.estimatedTokens) ? { estimatedTokens: Number(payload.estimatedTokens) } : {}),
      ...(Number.isFinite(payload.builtinCount) ? { builtinCount: Number(payload.builtinCount) } : {}),
      savedCustomAgents: savedList,
      promptText: '',
      truncated: true,
    };
    while (savedList.length > 0 && Buffer.byteLength(JSON.stringify(baseShell), 'utf8') > Math.floor(budget * 0.6)) {
      savedList = savedList.slice(0, Math.floor(savedList.length / 2));
      baseShell = { ...baseShell, savedCustomAgents: savedList };
    }
    const shellBytes = Buffer.byteLength(JSON.stringify(baseShell), 'utf8');
    let textBudget = Math.max(0, budget - shellBytes - 16);
    let out = { ...baseShell, promptText: sliceUtf8Bounded(payload.promptText, textBudget) };
    while (Buffer.byteLength(JSON.stringify(out), 'utf8') > budget && textBudget > 0) {
      textBudget = textBudget <= 8 ? 0 : Math.floor(textBudget * 0.75);
      out = { ...baseShell, promptText: sliceUtf8Bounded(payload.promptText, textBudget) };
    }
    if (Buffer.byteLength(JSON.stringify(out), 'utf8') <= budget) {
      return out;
    }
  }

  return {
    ok: Boolean(payload && payload.ok !== false),
    schema: sliceUtf8Bounded(String((payload && payload.schema) || FORGED_AGENT_SCHEMA), 64),
    truncated: true,
  };
}

/**
 * Convert a parsed `crew.topic-check.v1` result into complete, validated
 * `crew.agent.v1` Markdown specs, automatically pairing writable specialists
 * with either built-in `EdgeLord`/`RedLine` or a dedicated read-only forged
 * `verifier` per `selectVerifierPairing()`, optionally writing `.md` files to
 * `.crew/flashmob/<slug>/forged/<id>.md`.
 */
function scaffoldForgedAgentsFromTopicCheck(topicCheckInput, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const topicCheck = parseTopicCheckResult(topicCheckInput);

  const writeFiles = Boolean(opts.writeFiles);
  const force = Boolean(opts.force);
  const nowIso = new Date().toISOString();

  const discovered = discoverCustomAgents({
    cwd: opts.cwd,
    slug: opts.slug,
    configDir: opts.configDir,
    env: opts.env,
    scope: 'all',
  });

  const savedVerifierPool = discovered.agents.filter((a) => a.archetype === 'verifier');
  const seedVerifiers = topicCheck.forge.filter((s) => s.archetype === 'verifier');
  const availableVerifiers = [...seedVerifiers, ...savedVerifierPool];
  const usedCodes = new Set([
    ...discovered.agents.map((a) => a.code),
    ...topicCheck.forge.map((s) => s.code),
  ]);

  const reservedNonVerifierIds = new Set([
    ...discovered.agents.filter((a) => a.archetype !== 'verifier').map((a) => a.id.toLowerCase()),
    ...topicCheck.forge.filter((s) => s.archetype !== 'verifier').map((s) => s.id.toLowerCase()),
  ]);
  const reservedNonVerifierHandles = new Set([
    ...discovered.agents.filter((a) => a.archetype !== 'verifier').map((a) => a.handle.toLowerCase()),
    ...topicCheck.forge.filter((s) => s.archetype !== 'verifier').map((s) => s.handle.toLowerCase()),
  ]);

  const synthesizedVerifiers = [];
  const synthesizedIds = new Set(topicCheck.forge.map((s) => s.id));
  const pairings = [];

  const resolvedSeeds = topicCheck.forge.map((seed) => {
    const pairing = selectVerifierPairing(
      {
        ...seed,
        writesAllowed: seed.writes,
      },
      {
        availableVerifiers: [...availableVerifiers, ...synthesizedVerifiers],
        usedCodes: [...usedCodes],
        reservedIds: [...reservedNonVerifierIds, ...synthesizedIds],
        reservedHandles: [
          ...reservedNonVerifierHandles,
          ...synthesizedVerifiers.map((v) => v.handle.toLowerCase()),
        ],
        highStakes: Boolean(opts.highStakes),
        multiArtifact: Boolean(opts.multiArtifact),
        quantitative: Boolean(opts.quantitative),
      }
    );

    if (
      pairing.forgedVerifierSeed &&
      !synthesizedIds.has(pairing.forgedVerifierSeed.id) &&
      topicCheck.forge.length + synthesizedVerifiers.length < MAX_FORGED_SLICES_PER_PLAN
    ) {
      const vSeed = pairing.forgedVerifierSeed;
      synthesizedIds.add(vSeed.id);
      usedCodes.add(vSeed.code);
      synthesizedVerifiers.push({
        id: vSeed.id,
        handle: vSeed.handle,
        code: vSeed.code,
        domain: vSeed.domain,
        archetype: 'verifier',
        writes: false,
        toolingNeed: vSeed.toolingNeed,
        anchorFocus: vSeed.anchorFocus,
        skills: vSeed.skills,
        toolGaps: [],
        verifiedBy: 'none',
        microsparkLens: vSeed.microsparkLens,
      });
    } else if (
      pairing.forgedVerifierSeed &&
      !synthesizedIds.has(pairing.forgedVerifierSeed.id)
    ) {
      // Plan forged-slice cap reached (4): fall back safely to built-in verifier rather than leaving unverified
      const regulatory = isRegulatoryDomain(seed.domain);
      const fallbackBuiltin = regulatory ? 'redline-auditor' : 'edgelord-redteam';
      const fallbackHandle = regulatory ? 'RedLine' : 'EdgeLord';
      pairings.push({
        specialistId: seed.id,
        pairingMode: 'builtin',
        verifierId: fallbackBuiltin,
        verifierHandle: fallbackHandle,
        reason: `MAX_FORGED_SLICES_PER_PLAN (${MAX_FORGED_SLICES_PER_PLAN}) reached: fell back safely to built-in ${fallbackHandle}.`,
      });
      return {
        ...seed,
        verifiedBy: fallbackBuiltin,
      };
    }

    pairings.push({
      specialistId: seed.id,
      pairingMode: pairing.pairingMode,
      verifierId: pairing.verifierId,
      verifierHandle: pairing.verifierHandle,
      reason: pairing.reason,
    });

    return {
      ...seed,
      verifiedBy: seed.writes ? pairing.verifierId : 'none',
    };
  });

  const allSeeds = [...resolvedSeeds, ...synthesizedVerifiers];
  const forgedAgents = [];

  for (const seed of allSeeds) {
    const sections = buildDefaultAgentSectionsFromSeed(seed, topicCheck, seed.verifiedBy || 'none');
    const rawSpec = {
      schema: FORGED_AGENT_SCHEMA,
      id: seed.id,
      handle: seed.handle,
      code: seed.code,
      domain: seed.domain || topicCheck.domain,
      archetype: seed.archetype,
      priority: FORGE_ARCHETYPES[seed.archetype].priority,
      writesAllowed: seed.writes,
      verifiedBy: seed.writes ? seed.verifiedBy : 'none',
      toolingNeed: seed.toolingNeed,
      skills: seed.skills,
      toolGaps: seed.toolGaps,
      'disable-model-invocation': true,
      origin: 'forged',
      microsparkLens: sections.microsparkLens,
      frameworks: sections.frameworks,
      invariants: sections.invariants,
      antiPatterns: sections.antiPatterns,
      toolingStrategy: sections.toolingStrategy,
      updatedAtUtc: nowIso,
    };

    if (writeFiles) {
      const saved = saveForgedAgent(rawSpec, {
        scope: 'session',
        cwd: opts.cwd,
        slug: opts.slug,
        configDir: opts.configDir,
        env: opts.env,
        force,
      });
      forgedAgents.push(saved.agent);
    } else {
      const validated = validateForgedAgentSpec(rawSpec);
      if (!validated.ok) {
        throw new DomainForgeError(
          'ScaffoldValidationFailed',
          `Failed to validate scaffolded agent '${seed.id}': ${validated.errors.join('; ')}`
        );
      }
      forgedAgents.push({
        ...validated.normalized,
        scope: opts.slug ? 'session' : 'preview',
      });
    }
  }

  // Sort forged agents in canonical pipelinePriority order (strategist 25 -> investigator/producer 40..45 -> verifier 65 -> synthesizer 80)
  forgedAgents.sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.id.localeCompare(b.id)));

  const receipt = {
    ok: true,
    schema: TOPIC_CHECK_SCHEMA,
    domain: topicCheck.domain,
    subtopics: topicCheck.subtopics,
    toolingNeed: topicCheck.toolingNeed,
    fit: topicCheck.fit,
    keepExisting: topicCheck.keepExisting,
    writtenToSession: writeFiles,
    ...(opts.slug ? { slug: String(opts.slug).trim() } : {}),
    pairings,
    agents: forgedAgents.map((a) => ({
      id: a.id,
      handle: a.handle,
      code: a.code,
      domain: a.domain,
      archetype: a.archetype,
      priority: a.priority,
      writesAllowed: a.writesAllowed,
      verifiedBy: a.verifiedBy,
      toolingNeed: a.toolingNeed,
      skills: a.skills,
      toolGaps: a.toolGaps,
      origin: a.origin,
      microsparkLens: a.microsparkLens,
      invariants: a.invariants,
      scope: a.scope,
      ...(a.path ? { path: a.path } : {}),
    })),
  };

  return capForgeOutput(receipt);
}

function readRawLessonRecordsSafe(filePath, stopDir) {
  assertNoAncestorSymlinks(filePath, 'lessons.jsonl', stopDir);
  const st = assertNotSymlinkIfExists(filePath, 'lessons.jsonl');
  if (!st) return [];
  if (!st.isFile()) {
    throw new DomainForgeError('InvalidLessonsFile', `Invalid lessons.jsonl (not a regular file): ${filePath}`);
  }
  if (st.size === 0) return [];
  const raw = readRegularFileBounded(filePath, MAX_LESSONS_FILE_BYTES, 'lessons.jsonl', stopDir);
  const out = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    if (Buffer.byteLength(trimmed, 'utf8') > MAX_LESSON_LINE_BYTES) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        out.push(parsed);
      }
    } catch {
      // Ignore malformed JSONL line
    }
  }
  return out;
}

function distillCleanEvolutionBullet(rawText) {
  let text = sanitizePromptLine(rawText, 240);
  if (!text) return '';
  const prefixes = ['[PUSHBACK]', 'PUSHBACK:', 'PUSHBACK', 'REJECTED:', 'REJECTED', '[CREW-PUSHBACK]'];
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of prefixes) {
      if (text.toUpperCase().startsWith(p)) {
        text = text.slice(p.length).trim();
        changed = true;
      }
    }
  }
  return sliceUtf8Bounded(text, MAX_SECTION_ITEM_CHARS);
}

function isNegativeAntiPatternRule(ruleText) {
  const lower = ruleText.toLowerCase();
  return (
    lower.startsWith('never ') ||
    lower.startsWith('do not ') ||
    lower.startsWith("don't ") ||
    lower.startsWith('avoid ') ||
    lower.includes(' trap:') ||
    lower.includes(' anti-pattern')
  );
}

/**
 * Inspect repo `.crew/lessons.jsonl` and global `$CREW_CONFIG_DIR/telemetry/lessons.jsonl`
 * for lessons referencing `agentId`, its `handle`, or its `domain`, distill deduplicated
 * candidate 1-line `Hard Invariants` and `Domain Anti-Patterns` proposals at `$0.00` tokens,
 * and apply them atomically ONLY when `options.apply === true`.
 */
function proposeAgentEvolutionFromLessons(agentId, options = {}) {
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const effectiveEnv =
    typeof opts.configDir === 'string' && opts.configDir.trim()
      ? { ...env, CREW_CONFIG_DIR: path.resolve(opts.configDir.trim()) }
      : env;

  const agent = resolveCustomAgent(agentId, { ...opts, env: effectiveEnv });
  if (!agent) {
    throw new DomainForgeError('AgentNotFound', `Custom agent '${agentId}' not found`);
  }

  const repoInfo = resolveRepoLessonsPath(opts.cwd || process.cwd());
  const globalInfo = resolveGlobalLessonsPath(effectiveEnv);
  const rawLessons = [
    ...readRawLessonRecordsSafe(repoInfo.filePath, repoInfo.root),
    ...readRawLessonRecordsSafe(globalInfo.filePath, globalInfo.root),
  ];

  const idLower = agent.id.toLowerCase();
  const handleLower = agent.handle.toLowerCase();
  const domainLower = agent.domain.toLowerCase();
  const domainHyphenSlug = domainLower.replace('.', '-');
  const specialtyLower = domainLower.split('.')[1] || '';

  const matched = [];
  const seenLessonIds = new Set();

  for (const rec of rawLessons) {
    const lid = String(rec.lessonId || `${rec.title || ''}|${rec.lesson || ''}`);
    if (seenLessonIds.has(lid)) continue;

    const personaField = String(rec.personaId || rec.persona || '').toLowerCase();
    const domainField = String(rec.domain || '').toLowerCase();
    const sliceField = String(rec.sliceId || rec.slice || '').toLowerCase();
    const tags = Array.isArray(rec.tags) ? rec.tags.map((t) => String(t).toLowerCase()) : [];
    const combinedText = `${rec.title || ''} ${rec.lesson || ''}`.toLowerCase();

    const isMatch =
      personaField === idLower ||
      personaField === handleLower ||
      domainField === domainLower ||
      sliceField === idLower ||
      tags.includes(idLower) ||
      tags.includes(domainLower) ||
      tags.includes(domainHyphenSlug) ||
      (specialtyLower.length >= 4 && tags.includes(specialtyLower)) ||
      combinedText.includes(idLower) ||
      combinedText.includes(handleLower) ||
      combinedText.includes(domainLower);

    if (isMatch) {
      seenLessonIds.add(lid);
      matched.push(rec);
    }
  }

  const existingInvLower = new Set(agent.invariants.map((s) => s.toLowerCase()));
  const existingAntiLower = new Set(agent.antiPatterns.map((s) => s.toLowerCase()));
  const candidateInvariants = [];
  const candidateAntiPatterns = [];

  for (const rec of matched) {
    const bullet = distillCleanEvolutionBullet(rec.lesson || rec.title || '');
    if (!bullet || containsBoardCommentMarkers(bullet)) continue;
    const key = bullet.toLowerCase();
    if (existingInvLower.has(key) || existingAntiLower.has(key)) continue;

    if (isNegativeAntiPatternRule(bullet)) {
      if (
        agent.antiPatterns.length + candidateAntiPatterns.length < MAX_SECTION_ITEMS &&
        !candidateAntiPatterns.some((s) => s.toLowerCase() === key)
      ) {
        candidateAntiPatterns.push(bullet);
      }
    } else if (
      agent.invariants.length + candidateInvariants.length < MAX_SECTION_ITEMS &&
      !candidateInvariants.some((s) => s.toLowerCase() === key)
    ) {
      candidateInvariants.push(bullet);
    }
  }

  let applied = false;
  let updatedAgent = agent;
  if (Boolean(opts.apply) && (candidateInvariants.length > 0 || candidateAntiPatterns.length > 0)) {
    const tweaked = tweakForgedAgent(
      agent.id,
      {
        addInvariants: candidateInvariants,
        addAntiPatterns: candidateAntiPatterns,
      },
      {
        ...opts,
        env: effectiveEnv,
        scope: agent.scope,
        _lifecycleEvent: 'evolved',
      }
    );
    applied = true;
    updatedAgent = tweaked.agent;
  }

  return capForgeOutput({
    ok: true,
    agentId: agent.id,
    handle: agent.handle,
    domain: agent.domain,
    scope: agent.scope,
    path: updatedAgent.path || agent.path,
    matchedLessonsCount: matched.length,
    proposals: {
      invariants: candidateInvariants,
      antiPatterns: candidateAntiPatterns,
    },
    applied,
    origin: updatedAgent.origin,
  });
}

module.exports = {
  FORGED_AGENT_SCHEMA,
  TOPIC_CHECK_SCHEMA,
  MAX_FORGE_OUTPUT_BYTES,
  MAX_TOPIC_CHECK_PROMPT_BYTES,
  MAX_FORGED_DIRECTIVE_BYTES,
  MAX_FORGED_AGENT_FILE_BYTES,
  MAX_CUSTOM_AGENTS_PER_TIER,
  MAX_FORGED_SLICES_PER_PLAN,
  FORGE_ARCHETYPES,
  VALID_ARCHETYPES,
  VALID_TOOLING_NEEDS,
  VALID_ORIGINS,
  VALID_FORGE_MODES,
  VALID_ROSTER_FITS,
  VALID_AGENT_SCOPES,
  BUILTIN_PERSONA_SUMMARIES,
  BUILTIN_HUD_CODES,
  DomainForgeError,
  validateDomainSlug,
  validateCustomAgentId,
  validateCustomHandle,
  validateSkillRef,
  deriveSafeHudCode,
  selectVerifierPairing,
  computeForgedAgentContentHash,
  isForgedAgentUserModified,
  validateForgedAgentSpec,
  parseForgedAgentMarkdown,
  renderForgedAgentMarkdown,
  resolveCustomAgentDirs,
  discoverCustomAgents,
  resolveCustomAgent,
  saveForgedAgent,
  createCustomAgent,
  renameCustomAgent,
  promoteForgedAgent,
  tweakForgedAgent,
  deleteCustomAgent,
  exportCustomAgent,
  importCustomAgent,
  buildTopicCheckPrompt,
  parseTopicCheckResult,
  scaffoldForgedAgentsFromTopicCheck,
  proposeAgentEvolutionFromLessons,
  capForgeOutput,
  quoteYamlString,
  unquoteYamlScalarLinear,
  stripUnquotedYamlCommentLinear,
  parseInlineYamlArrayLinear,
  formatInlineYamlArray,
  hasDisallowedDocumentControlChars,
  hasSingleLineControlChars,
  containsBoardCommentMarkers,
  hasLoneSurrogate,
  sliceUtf8Bounded,
  isFatalFsSecurityError,
  FORBIDDEN_PROTO_KEYS,
};
