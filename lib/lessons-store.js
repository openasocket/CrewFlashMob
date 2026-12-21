'use strict';
/**
 * Zero-dependency Durable Repo + Global Lessons Store & Auto-Extractor
 * for CrewFlashMob.
 *
 * Solves three real-world learning gaps automatically at $0.00 LLM tokens:
 * 1. Read-only verifiers (EdgeLord, NeckBeard reviewer, Hipster verifier) cannot
 *    write memory files — their rejections, pushbacks, and findings on board.md
 *    are automatically extracted into durable lessons.
 * 2. General-purpose workers reading SKILL.md directly bypass persona session
 *    hooks — any `LESSON | ...` / `DECISION | ...` / `TURN_CAP_HIT` posts on
 *    board.md are harvested automatically without relying on persona hooks.
 * 3. Coordinator lessons (round-cap re-slices, port collisions, orphan code,
 *    interrupt recovery) persist durably in `.crew/lessons.jsonl` (repo-local)
 *    and `$CREW_CONFIG_DIR/telemetry/lessons.jsonl` (global), surviving reboots
 *    and closing the loop into `planFlashmob()` briefs.
 *
 * Canonical cap compliance (`docs/LIMITS-AND-CAPS.md`):
 * - Axis A: `MAX_LESSONS_OUTPUT_BYTES = 8192` (CLI `--json`),
 *   `MAX_LESSONS_DIRECTIVE_BYTES = 512` (brief injection, 0 B when empty).
 * - Axis B: `MAX_LESSONS_FILE_BYTES = 4 MiB` (mirrors `board.md` / `claims.md`),
 *   `MAX_LESSON_LINE_BYTES = 4096`, `MAX_LESSONS_COUNT = 1000` (mirrors `MAX_TOTAL_FINDINGS`).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { OFFICIAL_HANDLES, parseBoard } = require('./flashmob');
const { isRejectionVerdictBody, detectTurnCapAlertsInPosts } = require('./board-audit');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  resolveCrewConfigDir,
  withExclusiveLock,
  writeAtomicNoFollow,
} = require('./fs-safe');
const { redactGovernanceText } = require('./board-redaction');

const LESSON_SCHEMA_VERSION = 'crew.lesson.v1';
const MAX_LESSONS_OUTPUT_BYTES = 8192;
const MAX_LESSONS_DIRECTIVE_BYTES = 512;
const MAX_LESSONS_FILE_BYTES = 4 * 1024 * 1024;
const MAX_LESSON_LINE_BYTES = 4096;
const MAX_LESSONS_COUNT = 1000;
const MAX_BOARD_EXTRACT_LESSONS = 40;
const MAX_TITLE_CHARS = 140;
const MAX_LESSON_CHARS = 360;
const MAX_TAGS = 8;

const VALID_CATEGORIES = Object.freeze([
  'coordination',
  'verification',
  'architecture',
  'testing',
  'infra',
  'security',
  'ux',
  'turn-cap',
  'sizing',
  'general',
]);
const VALID_CATEGORY_SET = new Set(VALID_CATEGORIES);

const VALID_SEVERITIES = Object.freeze(['high', 'medium', 'low']);
const VALID_SEVERITY_SET = new Set(VALID_SEVERITIES);

const VALID_SCOPES = Object.freeze(['repo', 'global', 'both']);
const VALID_SCOPE_SET = new Set(VALID_SCOPES);

const VALID_SOURCES = Object.freeze([
  'board-verifier',
  'board-worker',
  'board-coordinator',
  'board-finding',
  'board-turn-cap',
  'coordinator-manual',
  'backfill',
]);
const VALID_SOURCE_SET = new Set(VALID_SOURCES);

const KNOWN_PERSONA_IDS = new Set(Object.keys(OFFICIAL_HANDLES || {}));
const OFFICIAL_HANDLE_TO_ID = new Map(
  Object.entries(OFFICIAL_HANDLES || {}).flatMap(([id, handle]) => [
    [String(id).toLowerCase(), id],
    [String(handle).toLowerCase(), id],
  ])
);
const LESSON_DOMAIN_SLUG_RE = /^[a-z][a-z0-9-]{0,26}[a-z0-9]\.[a-z0-9][a-z0-9-]{0,32}[a-z0-9]$/;
const LESSON_CUSTOM_ID_RE = /^[a-z][a-z0-9-]{0,46}[a-z0-9]$/;

function isFatalFsSecurityError(err) {
  const msg = String((err && (err.code || err.message)) || '');
  return /symlink|PathEscape|PathTraversal/i.test(msg);
}

let _domainForgeMod = null;
function getDomainForge() {
  if (!_domainForgeMod) {
    _domainForgeMod = require('./domain-forge');
  }
  return _domainForgeMod;
}

function resolveEffectiveLessonsEnv(env, configDir) {
  const baseEnv = env && typeof env === 'object' ? env : process.env;
  if (typeof configDir === 'string' && configDir.trim()) {
    return { ...baseEnv, CREW_CONFIG_DIR: path.resolve(configDir.trim()) };
  }
  return baseEnv;
}

function tryNormalizeDomainTag(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed.length > 64) return '';
  return LESSON_DOMAIN_SLUG_RE.test(trimmed) ? trimmed : '';
}

function validateExplicitDomainTag(raw) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') {
    throw new Error('Invalid lesson domain: expected <category>.<specialty> string');
  }
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.length > 64 || !LESSON_DOMAIN_SLUG_RE.test(trimmed)) {
    throw new Error(
      `Invalid lesson domain '${raw}': expected lowercase <category>.<specialty> slug (<= 64 chars)`
    );
  }
  return trimmed;
}

function sanitizeLineText(raw, maxChars) {
  const str = redactGovernanceText(String(raw ?? ''));
  let out = '';
  let lastSpace = false;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      if (!lastSpace && out.length > 0) {
        out += ' ';
        lastSpace = true;
      }
    } else if (code === 0x20) {
      if (!lastSpace && out.length > 0) {
        out += ' ';
        lastSpace = true;
      }
    } else {
      out += str[i];
      lastSpace = false;
    }
    if (out.length > maxChars + 12) break;
  }
  // Neutralize HTML comment markers so injected lessons can never corrupt board.md markers.
  let clean = out.trim().replaceAll('<!--', '< !--').replaceAll('-->', '-- >');
  if (clean.length > maxChars) {
    clean = `${clean.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
  }
  return clean;
}

function normalizeTokenSlug(raw, maxLen = 48) {
  const lower = sanitizeLineText(raw, maxLen + 8).toLowerCase();
  let out = '';
  let prevDash = false;
  for (let i = 0; i < lower.length && out.length < maxLen; i += 1) {
    const c = lower.charCodeAt(i);
    const isAlnum = (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
    if (isAlnum) {
      out += lower[i];
      prevDash = false;
    } else if ((c === 45 || c === 95 || c === 32) && out.length > 0 && !prevDash) {
      out += '-';
      prevDash = true;
    }
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  return out;
}

function sanitizeProjectName(cwd) {
  const base = path.basename(path.resolve(cwd || process.cwd())) || 'workspace';
  return sanitizeLineText(base, 64) || 'workspace';
}

function inferCategoryFromText(text, fallback = 'general') {
  const lower = String(text || '').toLowerCase();
  if (lower.includes('turn cap') || lower.includes('turn_cap') || lower.includes('max_turns') || lower.includes('max turns')) {
    return 'turn-cap';
  }
  if (lower.includes('re-slice') || lower.includes('reslice') || lower.includes('round cap') || lower.includes('round-cap') || lower.includes('slice size') || lower.includes('too large')) {
    return 'sizing';
  }
  if (lower.includes('port') || lower.includes('worktree') || lower.includes('interrupt') || lower.includes('orphan') || lower.includes('merge') || lower.includes('coordinator')) {
    return 'coordination';
  }
  if (lower.includes('auth') || lower.includes('symlink') || lower.includes('xss') || lower.includes('sql') || lower.includes('secret') || lower.includes('security') || lower.includes('csrf') || lower.includes('injection')) {
    return 'security';
  }
  if (lower.includes('test') || lower.includes('assert') || lower.includes('coverage') || lower.includes('red-proof') || lower.includes('flaky')) {
    return 'testing';
  }
  if (lower.includes('ui') || lower.includes('css') || lower.includes('layout') || lower.includes('a11y') || lower.includes('contrast') || lower.includes('ux')) {
    return 'ux';
  }
  if (lower.includes('deploy') || lower.includes('docker') || lower.includes('ci') || lower.includes('infra') || lower.includes('migration')) {
    return 'infra';
  }
  return VALID_CATEGORY_SET.has(fallback) ? fallback : 'general';
}

function inferPersonaId(raw, fallback = 'coordinator') {
  const stripped = typeof raw === 'string' ? raw.trim().replace(/^[@/]+/, '') : raw;
  const clean = normalizeTokenSlug(stripped, 48);
  if (!clean) return fallback;
  if (clean === 'coordinator' || clean === 'all' || clean === 'monitor') return 'coordinator';
  if (KNOWN_PERSONA_IDS.has(clean)) return clean;
  const first = clean.split('-')[0];
  if (KNOWN_PERSONA_IDS.has(first)) return first;
  if (
    clean !== 'verifier' &&
    !clean.startsWith('verifier-') &&
    LESSON_CUSTOM_ID_RE.test(clean)
  ) {
    return clean;
  }
  return fallback;
}

function computeLessonId(category, title, lesson) {
  const norm = `${String(category || 'general').toLowerCase()}|${String(title || '').toLowerCase().trim()}|${String(lesson || '').toLowerCase().trim()}`;
  return `lsn_${crypto.createHash('sha256').update(norm).digest('hex').slice(0, 16)}`;
}

function normalizeLessonRecord(input, defaults = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const rawLesson = sanitizeLineText(input.lesson || input.rule || input.body || input.detail || '', MAX_LESSON_CHARS);
  let rawTitle = sanitizeLineText(input.title || input.summary || '', MAX_TITLE_CHARS);
  if (!rawLesson && !rawTitle) return null;
  const lesson = rawLesson || rawTitle;
  if (!rawTitle) {
    rawTitle = sanitizeLineText(lesson, MAX_TITLE_CHARS);
  }
  const rawCategory = normalizeTokenSlug(input.category || '', 24);
  const category = VALID_CATEGORY_SET.has(rawCategory)
    ? rawCategory
    : inferCategoryFromText(`${rawTitle} ${lesson}`, defaults.category || 'general');
  const rawSeverity = String(input.severity || defaults.severity || 'medium').trim().toLowerCase();
  const severity = VALID_SEVERITY_SET.has(rawSeverity) ? rawSeverity : 'medium';
  const rawScope = String(input.scope || defaults.scope || 'repo').trim().toLowerCase();
  const scope = rawScope === 'global' ? 'global' : 'repo';
  const rawSource = String(input.source || defaults.source || 'coordinator-manual').trim().toLowerCase();
  const source = VALID_SOURCE_SET.has(rawSource) ? rawSource : 'coordinator-manual';
  const personaId = inferPersonaId(input.personaId || input.persona || defaults.personaId || 'coordinator', 'coordinator');
  const domain = defaults.strictDomain
    ? validateExplicitDomainTag(input.domain !== undefined ? input.domain : defaults.domain)
    : tryNormalizeDomainTag(input.domain || defaults.domain || '');
  const project = sanitizeLineText(input.project || defaults.project || 'workspace', 64) || 'workspace';
  const flashmobSlug = normalizeTokenSlug(input.flashmobSlug || input.flashmob || defaults.flashmobSlug || '', 48);
  const sliceId = normalizeTokenSlug(input.sliceId || input.slice || defaults.sliceId || '', 48);
  const nowIso = new Date().toISOString();
  const recordedAtUtc = typeof input.recordedAtUtc === 'string' && input.recordedAtUtc.trim()
    ? sanitizeLineText(input.recordedAtUtc, 40)
    : nowIso;
  const lastSeenUtc = typeof input.lastSeenUtc === 'string' && input.lastSeenUtc.trim()
    ? sanitizeLineText(input.lastSeenUtc, 40)
    : recordedAtUtc;
  const occurrences = Number.isInteger(input.occurrences) && input.occurrences >= 1
    ? Math.min(input.occurrences, 100000)
    : 1;

  const rawTags = Array.isArray(input.tags) ? input.tags : [];
  const tagSet = new Set();
  for (const t of rawTags) {
    const slug = normalizeTokenSlug(t, 28);
    if (slug && tagSet.size < MAX_TAGS) tagSet.add(slug);
  }
  if (domain && tagSet.size < MAX_TAGS) {
    const domainTag = normalizeTokenSlug(domain, 28);
    if (domainTag) tagSet.add(domainTag);
  }
  const lessonId =
    typeof input.lessonId === 'string' && /^lsn_[a-f0-9]{16}$/.test(input.lessonId.trim())
      ? input.lessonId.trim()
      : computeLessonId(category, rawTitle, lesson);

  const rec = {
    schema: LESSON_SCHEMA_VERSION,
    lessonId,
    recordedAtUtc,
    lastSeenUtc,
    scope,
    project,
    category,
    source,
    personaId,
    ...(domain ? { domain } : {}),
    severity,
    ...(flashmobSlug ? { flashmobSlug } : {}),
    ...(sliceId ? { sliceId } : {}),
    title: rawTitle,
    lesson,
    tags: [...tagSet],
    occurrences,
  };

  // Enforce Axis B per-line JSONL cap (<= 4096 B).
  if (Buffer.byteLength(JSON.stringify(rec), 'utf8') > MAX_LESSON_LINE_BYTES) {
    rec.lesson = sanitizeLineText(rec.lesson, 200);
    rec.title = sanitizeLineText(rec.title, 100);
    rec.tags = rec.tags.slice(0, 4);
  }
  return rec;
}

/**
 * Resolve the canonical repo root for a working directory.
 * If `cwd` is inside a git worktree (`.git` is a regular file with `gitdir: .../.git/worktrees/<name>`),
 * resolves back to the main repository root (symlink-safe) so worktree runs write telemetry
 * and lessons into the durable main repo rather than an ephemeral worktree that gets deleted.
 */
function resolveCanonicalRepoRoot(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
    return path.resolve(process.cwd());
  }
  let resolved;
  try {
    assertNoAncestorSymlinks(cwd, 'workspace directory');
    const st = assertNotSymlinkIfExists(cwd, 'workspace directory');
    if (!st || !st.isDirectory()) return path.resolve(cwd);
    resolved = path.resolve(cwd);
  } catch {
    return path.resolve(cwd);
  }

  let cur = resolved;
  for (let depth = 0; depth < 8; depth += 1) {
    const gitPath = path.join(cur, '.git');
    try {
      const gitSt = assertNotSymlinkIfExists(gitPath, '.git entry');
      if (gitSt && gitSt.isDirectory()) {
        return cur;
      }
      if (gitSt && gitSt.isFile() && gitSt.size > 0 && gitSt.size <= 4096) {
        const raw = readRegularFileBounded(gitPath, 4096, '.git pointer', cur);
        const firstLine = raw.split(/\r?\n/)[0] || '';
        if (firstLine.toLowerCase().startsWith('gitdir:')) {
          const rawDir = firstLine.slice('gitdir:'.length).trim();
          const absGitDir = path.isAbsolute(rawDir) ? path.resolve(rawDir) : path.resolve(cur, rawDir);
          const normalized = absGitDir.split(path.sep);
          const wtIdx = normalized.lastIndexOf('worktrees');
          if (wtIdx >= 2 && normalized[wtIdx - 1] === '.git') {
            const mainRoot = normalized.slice(0, wtIdx - 1).join(path.sep) || path.sep;
            assertNoAncestorSymlinks(mainRoot, 'main git repository');
            const mainSt = assertNotSymlinkIfExists(mainRoot, 'main git repository');
            if (mainSt && mainSt.isDirectory()) {
              return mainRoot;
            }
          }
        }
        return cur;
      }
    } catch {
      // Non-fatal: continue walking up
    }
    const crewDir = path.join(cur, '.crew');
    try {
      const crewSt = assertNotSymlinkIfExists(crewDir, '.crew directory');
      if (crewSt && crewSt.isDirectory()) {
        return cur;
      }
    } catch {
      // Ignore
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }

  return resolved;
}

function resolveRepoLessonsPath(cwd) {
  const root = resolveCanonicalRepoRoot(cwd);
  return {
    root,
    filePath: path.join(root, '.crew', 'lessons.jsonl'),
  };
}

function resolveGlobalLessonsPath(env = process.env) {
  const configDir = resolveCrewConfigDir(env);
  const telemetryDir = path.join(configDir, 'telemetry');
  return {
    root: configDir,
    telemetryDir,
    filePath: path.join(telemetryDir, 'lessons.jsonl'),
  };
}

function readLessonsFromFile(filePath, stopDir = null) {
  try {
    assertNoAncestorSymlinks(filePath, 'lessons.jsonl', stopDir);
    const st = assertNotSymlinkIfExists(filePath, 'lessons.jsonl');
    if (!st || !st.isFile() || st.size === 0) return [];
    const raw = readRegularFileBounded(filePath, MAX_LESSONS_FILE_BYTES, 'lessons.jsonl', stopDir);
    const out = [];
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed[0] !== '{') continue;
      if (Buffer.byteLength(trimmed, 'utf8') > MAX_LESSON_LINE_BYTES) continue;
      try {
        const parsed = JSON.parse(trimmed);
        const norm = normalizeLessonRecord(parsed);
        if (norm) out.push(norm);
      } catch {
        // Ignore malformed JSONL line
      }
    }
    return out;
  } catch (err) {
    if (isFatalFsSecurityError(err)) throw err;
    return [];
  }
}

function writeLessonsUpsertToFile(filePath, stopDir, incomingRecords) {
  if (!Array.isArray(incomingRecords) || incomingRecords.length === 0) {
    return { added: 0, updated: 0, total: 0, filePath };
  }
  assertNoAncestorSymlinks(filePath, 'lessons.jsonl', stopDir);
  const parentDir = path.dirname(filePath);
  fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });

  let added = 0;
  let updated = 0;
  let total = 0;

  withExclusiveLock(
    filePath,
    () => {
      const existing = readLessonsFromFile(filePath, stopDir);
      const byId = new Map();
      for (const rec of existing) {
        byId.set(rec.lessonId, rec);
      }

      for (const rec of incomingRecords) {
        if (!rec || !rec.lessonId) continue;
        const prev = byId.get(rec.lessonId);
        if (!prev) {
          byId.set(rec.lessonId, rec);
          added += 1;
        } else {
          // Idempotent merge: keep earliest recordedAtUtc, advance lastSeenUtc, merge tags,
          // and promote severity when a higher severity is observed.
          const sevRank = { high: 3, medium: 2, low: 1 };
          const mergedTags = [...new Set([...(prev.tags || []), ...(rec.tags || [])])].slice(0, MAX_TAGS);
          const sameRun = Boolean(prev.flashmobSlug && rec.flashmobSlug && prev.flashmobSlug === rec.flashmobSlug);
          const merged = {
            ...prev,
            ...(rec.domain && !prev.domain ? { domain: rec.domain } : {}),
            lastSeenUtc: rec.lastSeenUtc > prev.lastSeenUtc ? rec.lastSeenUtc : prev.lastSeenUtc,
            severity: (sevRank[rec.severity] || 2) > (sevRank[prev.severity] || 2) ? rec.severity : prev.severity,
            tags: mergedTags,
            occurrences: sameRun ? prev.occurrences : Math.min(prev.occurrences + 1, 100000),
          };
          byId.set(rec.lessonId, merged);
          if (!sameRun || merged.severity !== prev.severity || mergedTags.length !== (prev.tags || []).length) {
            updated += 1;
          }
        }
      }

      // Bounded ring buffer (Axis B: MAX_LESSONS_COUNT = 1000) keeping highest severity & most recent.
      let all = [...byId.values()];
      if (all.length > MAX_LESSONS_COUNT) {
        const sevRank = { high: 3, medium: 2, low: 1 };
        all.sort((a, b) => {
          const sd = (sevRank[b.severity] || 2) - (sevRank[a.severity] || 2);
          if (sd !== 0) return sd;
          if (a.lastSeenUtc !== b.lastSeenUtc) return a.lastSeenUtc < b.lastSeenUtc ? 1 : -1;
          return a.lessonId < b.lessonId ? -1 : 1;
        });
        all = all.slice(0, MAX_LESSONS_COUNT);
      }

      all.sort((a, b) => (a.recordedAtUtc < b.recordedAtUtc ? -1 : a.recordedAtUtc > b.recordedAtUtc ? 1 : a.lessonId < b.lessonId ? -1 : 1));
      total = all.length;
      const body = all.map((r) => JSON.stringify(r)).join('\n') + (all.length > 0 ? '\n' : '');
      if (Buffer.byteLength(body, 'utf8') > MAX_LESSONS_FILE_BYTES) {
        // Trim oldest entries until comfortably under 4 MiB ceiling
        let trimmed = all;
        while (trimmed.length > 1 && Buffer.byteLength(`${trimmed.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8') > MAX_LESSONS_FILE_BYTES) {
          trimmed = trimmed.slice(1);
        }
        total = trimmed.length;
        writeAtomicNoFollow(filePath, `${trimmed.map((r) => JSON.stringify(r)).join('\n')}\n`, 'lessons.jsonl', 0o600, stopDir);
      } else {
        writeAtomicNoFollow(filePath, body, 'lessons.jsonl', 0o600, stopDir);
      }
    },
    { label: 'lessons.jsonl', stopDir }
  );

  return { added, updated, total, filePath };
}

/**
 * Record one or more lessons into `.crew/lessons.jsonl` (repo) and/or
 * `$CREW_CONFIG_DIR/telemetry/lessons.jsonl` (global).
 */
function recordLessons(input, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = resolveEffectiveLessonsEnv(opts.env, opts.configDir);
  const cwd = opts.cwd || process.cwd();
  const repoInfo = resolveRepoLessonsPath(cwd);
  const project = sanitizeProjectName(repoInfo.root);
  const rawScope = String(opts.scope || 'both').trim().toLowerCase();
  const writeScope = VALID_SCOPE_SET.has(rawScope) ? rawScope : 'both';
  const defaultDomain = validateExplicitDomainTag(opts.domain);

  const list = Array.isArray(input) ? input : [input];
  const normalized = [];
  for (const item of list) {
    const rec = normalizeLessonRecord(item, {
      project,
      scope: writeScope === 'global' ? 'global' : 'repo',
      source: opts.source || 'coordinator-manual',
      flashmobSlug: opts.flashmobSlug || '',
      personaId: opts.personaId || 'coordinator',
      domain: defaultDomain,
      strictDomain: true,
    });
    if (rec) normalized.push(rec);
  }

  let repoRes = null;
  let globalRes = null;

  if (normalized.length > 0) {
    if (writeScope === 'repo' || writeScope === 'both') {
      const repoRecs = normalized.map((r) => ({ ...r, scope: 'repo' }));
      repoRes = writeLessonsUpsertToFile(repoInfo.filePath, repoInfo.root, repoRecs);
    }
    if (writeScope === 'global' || writeScope === 'both') {
      const globalInfo = resolveGlobalLessonsPath(env);
      const globalRecs = normalized.map((r) => ({ ...r, scope: 'global' }));
      globalRes = writeLessonsUpsertToFile(globalInfo.filePath, globalInfo.root, globalRecs);
    }
  }

  return {
    schema: LESSON_SCHEMA_VERSION,
    ok: true,
    accepted: normalized.length,
    repo: repoRes,
    global: globalRes,
    lessonIds: normalized.slice(0, 20).map((r) => r.lessonId),
  };
}

function parsePipeFields(line) {
  const parts = line.split('|').slice(1);
  const kv = {};
  const free = [];
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq > 0 && eq <= 24 && /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(part.slice(0, eq).trim())) {
      kv[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
    } else {
      free.push(part);
    }
  }
  return { kv, freeText: free.join(' — ') };
}

function extractDomainSlugFromBriefText(text) {
  const s = String(text || '');
  if (!s) return '';
  // Scan explicit forged brief markers in O(N) for `<category>.<specialty>` domain slugs.
  // Never scan arbitrary parenthesized tokens on general lines (which could match filenames like `(package.json)`).
  for (const rawLine of s.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const domIdx = line.indexOf('domain=');
    if (domIdx >= 0) {
      let start = domIdx + 7;
      if (line[start] === '"' || line[start] === "'") start += 1;
      let end = start;
      while (end < line.length && /[a-z0-9.-]/i.test(line[end])) end += 1;
      const cand = tryNormalizeDomainTag(line.slice(start, end));
      if (cand) return cand;
    }
    if (line.startsWith('DOMAIN CONTRACT ')) {
      const parts = line.split('|');
      for (const p of parts) {
        const clean = p.trim().replace(/^domain=/i, '');
        const cand = tryNormalizeDomainTag(clean);
        if (cand) return cand;
      }
    }
    if (line.startsWith('CHECKLIST: ')) {
      const openP = line.indexOf('(');
      const closeP = openP >= 0 ? line.indexOf(')', openP + 1) : -1;
      if (openP >= 0 && closeP > openP + 4) {
        for (const tok of line.slice(openP + 1, closeP).split(',')) {
          const clean = tok.trim().replace(/^domain=/i, '');
          const cand = tryNormalizeDomainTag(clean);
          if (cand) return cand;
        }
      }
    }
    if (line.includes('Follow the forged domain persona specification for ')) {
      const closeP = line.indexOf(') below verbatim');
      const openP = closeP > 0 ? line.lastIndexOf('(', closeP) : -1;
      if (openP >= 0 && closeP > openP + 3) {
        const cand = tryNormalizeDomainTag(line.slice(openP + 1, closeP));
        if (cand) return cand;
      }
    }
    if (line.startsWith('# ') && line.includes('·')) {
      const openP = line.indexOf('(');
      const dotIdx = openP >= 0 ? line.indexOf('·', openP + 1) : -1;
      if (openP >= 0 && dotIdx > openP + 3) {
        const cand = tryNormalizeDomainTag(line.slice(openP + 1, dotIdx));
        if (cand) return cand;
      }
    }
    if (line.includes(' against ') && line.includes(' standards')) {
      const aIdx = line.indexOf(' against ');
      const sIdx = line.indexOf(' standards', aIdx + 9);
      if (sIdx > aIdx + 9) {
        const cand = tryNormalizeDomainTag(line.slice(aIdx + 9, sIdx));
        if (cand) return cand;
      }
    }
  }
  return '';
}

function extractBriefPersonaMetadata(text, fallbackHandle) {
  const s = String(text || '');
  const domain = extractDomainSlugFromBriefText(s);
  let forgedId = '';
  let explicitForgedMarker = Boolean(domain);
  let builtinPersonaId = '';

  for (const rawLine of s.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('DOMAIN CONTRACT ')) {
      explicitForgedMarker = true;
      const lb = line.indexOf('[');
      const rb = lb > 0 ? line.indexOf(']', lb + 1) : -1;
      if (rb > lb + 1) {
        const id = inferPersonaId(line.slice(lb + 1, rb), '');
        if (id) forgedId = id;
      }
      continue;
    }
    if (line.startsWith('<persona_prompt ') && line.includes('id="')) {
      const idStart = line.indexOf('id="') + 4;
      const idEnd = line.indexOf('"', idStart);
      if (idEnd > idStart) {
        const id = inferPersonaId(line.slice(idStart, idEnd), '');
        if (id) {
          if (KNOWN_PERSONA_IDS.has(id)) {
            builtinPersonaId = id;
          } else {
            forgedId = id;
            explicitForgedMarker = true;
          }
        }
      }
      continue;
    }
    if (line.startsWith('CHECKLIST: ') && domain) {
      explicitForgedMarker = true;
      const openP = line.indexOf('(');
      const comma = openP >= 0 ? line.indexOf(',', openP + 1) : -1;
      if (openP >= 0 && comma > openP + 1) {
        const id = inferPersonaId(line.slice(openP + 1, comma), '');
        if (id && !KNOWN_PERSONA_IDS.has(id)) forgedId = id;
      }
      continue;
    }
    if (line.startsWith('[') && line.includes(' domain=') && line.includes(' archetype=')) {
      explicitForgedMarker = true;
      const slash = line.indexOf('/');
      const space = slash > 1 ? line.indexOf(' ', slash + 1) : -1;
      if (slash > 1 && space > slash + 1) {
        const id = inferPersonaId(line.slice(slash + 1, space), '');
        if (id && !KNOWN_PERSONA_IDS.has(id)) forgedId = id;
      }
      continue;
    }
    if (
      line.includes('Follow the forged domain persona specification for ') ||
      line.includes('Follow that forged persona .md specification')
    ) {
      explicitForgedMarker = true;
      continue;
    }
    if (line.startsWith('Basis:')) {
      const rawBasis = line.slice('Basis:'.length).trim().split(/[\s(]+/)[0] || '';
      const mapped = OFFICIAL_HANDLE_TO_ID.get(rawBasis.toLowerCase()) || inferPersonaId(rawBasis, '');
      if (mapped && KNOWN_PERSONA_IDS.has(mapped)) {
        builtinPersonaId = mapped;
      }
      continue;
    }
    if (line.startsWith('You are ') && line.includes(' (')) {
      const openRole = line.indexOf(' (');
      const display = line.slice('You are '.length, openRole).trim().toLowerCase();
      const mapped = OFFICIAL_HANDLE_TO_ID.get(display);
      if (mapped) {
        builtinPersonaId = mapped;
      }
    }
  }

  if (explicitForgedMarker) {
    const pid = forgedId || inferPersonaId(fallbackHandle, 'coordinator');
    return {
      personaId: pid || fallbackHandle,
      domain,
      forged: true,
    };
  }

  const resolvedBuiltin = builtinPersonaId || inferPersonaId(fallbackHandle, 'coordinator');
  return {
    personaId: resolvedBuiltin || fallbackHandle,
    domain: '',
    forged: false,
  };
}

function indexBoardHandleMetadata(posts, plan = null) {
  const byHandle = new Map();
  if (plan && typeof plan === 'object' && Array.isArray(plan.members)) {
    for (const m of plan.members) {
      if (!m || typeof m.handle !== 'string') continue;
      const isForged = Boolean(m.forged);
      const pid = isForged
        ? inferPersonaId(m.personaId || m.handle, '')
        : inferPersonaId(m.basisPersona || m.personaId || m.handle, 'coordinator');
      const dom = isForged ? tryNormalizeDomainTag(m.domain || '') : '';
      if (pid || dom) {
        byHandle.set(m.handle, {
          personaId: pid || m.handle,
          domain: dom,
          forged: isForged,
        });
      }
    }
  }
  for (const post of Array.isArray(posts) ? posts : []) {
    if (!post || post.from !== 'coordinator' || !post.to || post.to === 'all') continue;
    if (byHandle.has(post.to)) continue;
    const meta = extractBriefPersonaMetadata(String(post.body || ''), post.to);
    byHandle.set(post.to, meta);
  }
  return byHandle;
}

function extractFirstActionableLines(body, maxChars = MAX_LESSON_CHARS) {
  const lines = String(body || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return '';
  const joined = lines.slice(0, 4).join(' ');
  return sanitizeLineText(joined, maxChars);
}

/**
 * Deterministically extract durable lessons from a FlashMob board (XML-comment
 * OR hand-written Markdown wave boards) at $0.00 LLM tokens.
 */
function extractLessonsFromBoard(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const boardText = typeof opts.boardText === 'string' ? opts.boardText : '';
  if (!boardText.trim()) return [];
  const cwd = opts.cwd || process.cwd();
  const project = sanitizeLineText(opts.project || sanitizeProjectName(resolveCanonicalRepoRoot(cwd)), 64);
  const flashmobSlug = normalizeTokenSlug(opts.flashmobSlug || '', 48);
  const defaultDomain = tryNormalizeDomainTag(opts.domain || '');
  const recordedAtUtc = typeof opts.recordedAt === 'string' && opts.recordedAt.trim()
    ? opts.recordedAt.trim()
    : new Date().toISOString();

  const lessons = [];
  const seenIds = new Set();
  const pushLesson = (raw) => {
    if (lessons.length >= MAX_BOARD_EXTRACT_LESSONS) return;
    const rec = normalizeLessonRecord(raw, {
      project,
      flashmobSlug,
      domain: defaultDomain,
      recordedAtUtc,
      lastSeenUtc: recordedAtUtc,
      scope: 'repo',
    });
    if (!rec || seenIds.has(rec.lessonId)) return;
    seenIds.add(rec.lessonId);
    lessons.push(rec);
  };

  let parsedBoard = null;
  try {
    parsedBoard = parseBoard(boardText);
  } catch {
    parsedBoard = null;
  }

  if (parsedBoard && Array.isArray(parsedBoard.posts)) {
    const handleMeta = indexBoardHandleMetadata(parsedBoard.posts, opts.plan || null);
    // 1. Turn-cap alerts from any post
    const turnAlerts = detectTurnCapAlertsInPosts(parsedBoard.posts);
    for (const alert of turnAlerts) {
      const aMeta = handleMeta.get(alert.handle);
      pushLesson({
        category: 'turn-cap',
        severity: 'high',
        source: 'board-turn-cap',
        personaId: (aMeta && aMeta.personaId) || inferPersonaId(alert.handle, 'coordinator'),
        domain: (aMeta && aMeta.domain) || defaultDomain,
        sliceId: alert.handle,
        title: `Turn-cap hit on ${alert.handle}`,
        lesson: `${alert.message}. Raise recommendedMaxTurns or split into a smaller slice before rerunning.`,
        tags: ['turn-cap', 'sizing'],
      });
    }

    const rejectCountByTarget = new Map();

    for (const post of parsedBoard.posts) {
      if (!post || post.number <= 1) continue;
      // Skip coordinator brief posts (post #2..N seeding briefs) unless they contain explicit LESSON lines
      const isBriefPost = post.from === 'coordinator' && String(post.body || '').includes('You are ');
      const body = String(post.body || '');
      const senderMeta = handleMeta.get(post.from);
      const recipientMeta = post.to && post.to !== 'all' ? handleMeta.get(post.to) : null;

      // 2. Explicit LESSON / DECISION lines in any post (workers, read-only verifiers, coordinator)
      for (const rawLine of body.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        const upper = line.toUpperCase();
        if (upper.startsWith('LESSON |') || upper.startsWith('LESSON|')) {
          // Skip template instruction lines inside seeded coordinator briefs (e.g. `post LESSON | category=<c> | <rule>`)
          if (isBriefPost && (line.includes('category=<') || line.includes('<rule>'))) continue;
          const { kv, freeText } = parsePipeFields(line);
          const text = kv.rule || kv.lesson || kv.detail || freeText;
          if (text && text.length >= 10) {
            pushLesson({
              category: kv.category || kv.cat || '',
              severity: kv.severity || 'medium',
              source: post.from === 'coordinator' ? 'board-coordinator' : 'board-worker',
              personaId: kv.persona || (senderMeta && senderMeta.personaId) || post.from,
              domain:
                kv.domain ||
                (senderMeta && senderMeta.domain) ||
                (recipientMeta && recipientMeta.domain) ||
                defaultDomain,
              sliceId: kv.slice || (post.from !== 'coordinator' ? post.from : ''),
              title: kv.title || sanitizeLineText(text, MAX_TITLE_CHARS),
              lesson: text,
              tags: kv.tags ? kv.tags.split(/[;,]/).map((s) => s.trim()) : ['explicit-lesson'],
            });
          }
          continue;
        }
        if ((upper.startsWith('LESSON:') || upper.startsWith('COORDINATOR LESSON:') || upper.startsWith('TAKEAWAY:')) && !isBriefPost) {
          const colon = line.indexOf(':');
          const text = line.slice(colon + 1).trim();
          if (text.length >= 12) {
            pushLesson({
              source: post.from === 'coordinator' ? 'board-coordinator' : 'board-worker',
              personaId: (senderMeta && senderMeta.personaId) || post.from,
              domain: (senderMeta && senderMeta.domain) || defaultDomain,
              sliceId: post.from !== 'coordinator' ? post.from : '',
              title: sanitizeLineText(text, MAX_TITLE_CHARS),
              lesson: text,
              tags: ['explicit-lesson'],
            });
          }
          continue;
        }
        // 3. High/Critical structured FINDING lines from read-only verifiers/auditors
        if (upper.startsWith('FINDING |') || upper.startsWith('FINDING|')) {
          const { kv, freeText } = parsePipeFields(line);
          const sev = String(kv.severity || '').toLowerCase();
          if (sev === 'critical' || sev === 'high') {
            const title = kv.title || freeText || 'High-severity verifier finding';
            const fix = kv.fix || kv.remediation || kv.evidence || freeText || title;
            const loc = kv.location ? ` (${kv.location})` : '';
            const targetSlice = post.to && post.to !== 'all' && post.to !== 'coordinator' ? post.to : post.from;
            const targetMeta = handleMeta.get(targetSlice) || recipientMeta || senderMeta;
            pushLesson({
              category: inferCategoryFromText(`${title} ${fix}`, 'verification'),
              severity: 'high',
              source: 'board-finding',
              personaId:
                kv.persona ||
                (targetMeta && targetMeta.forged ? targetMeta.personaId : (senderMeta && senderMeta.personaId) || post.from),
              domain:
                kv.domain ||
                (targetMeta && targetMeta.domain) ||
                (senderMeta && senderMeta.domain) ||
                defaultDomain,
              sliceId: targetSlice,
              title: `${title}${loc}`,
              lesson: fix,
              tags: ['finding', sev],
            });
          }
        }
      }

      // 4. Read-only verifier rejections / [CREW-PUSHBACK] posts
      if (!isBriefPost && post.from !== 'coordinator' && isRejectionVerdictBody(body)) {
        const target = post.to && post.to !== 'all' && post.to !== 'coordinator' ? post.to : '';
        const targetMeta = target ? handleMeta.get(target) : null;
        const count = (rejectCountByTarget.get(target || post.from) || 0) + 1;
        rejectCountByTarget.set(target || post.from, count);
        const excerpt = extractFirstActionableLines(body, MAX_LESSON_CHARS);
        if (excerpt.length >= 16) {
          // Attribute pushback on a forged specialist to that forged specialist's personaId + domain
          // while recording verifier provenance, so the specialist's next brief and `agent evolve` receive it.
          const attributedPersona =
            targetMeta && targetMeta.forged
              ? targetMeta.personaId
              : (senderMeta && senderMeta.personaId) || post.from;
          const attributedDomain =
            (targetMeta && targetMeta.domain) || (senderMeta && senderMeta.domain) || defaultDomain;
          pushLesson({
            category: inferCategoryFromText(excerpt, 'verification'),
            severity: count >= 2 ? 'high' : 'medium',
            source: 'board-verifier',
            personaId: attributedPersona,
            domain: attributedDomain,
            sliceId: target,
            title: `Verifier pushback${target ? ` on ${target}` : ''}: ${sanitizeLineText(excerpt, 90)}`,
            lesson: excerpt,
            tags: [
              'verifier-pushback',
              ...(count >= 2 ? ['repeat-reject'] : []),
              ...(targetMeta && targetMeta.forged ? [targetMeta.personaId] : []),
            ],
          });
        }
      }
    }

    // 5. Round-cap / multi-reject coordination lesson
    for (const [sliceKey, rejectCount] of rejectCountByTarget.entries()) {
      if (rejectCount >= 2) {
        pushLesson({
          category: 'sizing',
          severity: 'high',
          source: 'board-coordinator',
          personaId: 'coordinator',
          sliceId: sliceKey,
          title: `Slice ${sliceKey} needed ${rejectCount} rejection rounds`,
          lesson: `Slice ${sliceKey} bounced ${rejectCount}x in review; break similar work into smaller disjoint slices and run pre-review gate checks before verifier dispatch.`,
          tags: ['round-cap', 're-slice', 'sizing'],
        });
      }
    }
  } else {
    // Fallback: Markdown / informal wave boards (e.g. W4-W12 hand-maintained wave boards)
    let currentSlice = '';
    for (const rawLine of boardText.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith('#')) {
        const heading = line.replace(/^#+\s*/, '').trim();
        if (heading) currentSlice = normalizeTokenSlug(heading.split(/\s+/)[0] || heading, 40);
        continue;
      }
      const upper = line.toUpperCase();
      if (upper.startsWith('LESSON |') || upper.startsWith('LESSON|')) {
        const { kv, freeText } = parsePipeFields(line);
        const text = kv.rule || kv.lesson || kv.detail || freeText;
        if (text && text.length >= 10) {
          pushLesson({
            category: kv.category || '',
            severity: kv.severity || 'medium',
            source: 'backfill',
            personaId: kv.persona || 'coordinator',
            domain: kv.domain || defaultDomain,
            sliceId: kv.slice || currentSlice,
            title: kv.title || sanitizeLineText(text, MAX_TITLE_CHARS),
            lesson: text,
            tags: ['explicit-lesson', 'backfill'],
          });
        }
      } else if (upper.startsWith('LESSON:') || upper.startsWith('- LESSON:') || upper.startsWith('* LESSON:')) {
        const colon = line.indexOf(':');
        const text = line.slice(colon + 1).trim();
        if (text.length >= 12) {
          pushLesson({
            source: 'backfill',
            personaId: 'coordinator',
            sliceId: currentSlice,
            title: sanitizeLineText(text, MAX_TITLE_CHARS),
            lesson: text,
            tags: ['explicit-lesson', 'backfill'],
          });
        }
      } else if (
        upper.includes('RE-SLICE') ||
        upper.includes('RESLICE') ||
        upper.includes('ROUND CAP') ||
        upper.includes('VERDICT: FAIL') ||
        upper.includes('VERDICT: REJECT')
      ) {
        if (line.length >= 14) {
          pushLesson({
            category: inferCategoryFromText(line, 'verification'),
            severity: 'high',
            source: 'backfill',
            personaId: 'coordinator',
            sliceId: currentSlice,
            title: sanitizeLineText(currentSlice ? `${currentSlice}: ${line}` : line, MAX_TITLE_CHARS),
            lesson: sanitizeLineText(line, MAX_LESSON_CHARS),
            tags: ['backfill', 'verifier-pushback'],
          });
        }
      }
    }
  }

  return lessons;
}

/**
 * List combined repo + global lessons (strictly capped <= 8 KiB for CLI `--json`).
 */
function listLessons(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = resolveEffectiveLessonsEnv(opts.env, opts.configDir);
  const cwd = opts.cwd || process.cwd();
  const scope = String(opts.scope || 'all').trim().toLowerCase();
  const filterPersona = opts.persona ? inferPersonaId(opts.persona, normalizeTokenSlug(opts.persona, 48)) : '';
  const filterDomain = opts.domain ? tryNormalizeDomainTag(opts.domain) : '';
  const filterCategory = opts.category ? normalizeTokenSlug(opts.category, 24) : '';
  const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes >= 512 ? opts.maxBytes : MAX_LESSONS_OUTPUT_BYTES;

  const repoInfo = resolveRepoLessonsPath(cwd);
  const globalInfo = resolveGlobalLessonsPath(env);
  const project = sanitizeProjectName(repoInfo.root);

  const byId = new Map();
  if (scope === 'repo' || scope === 'all') {
    for (const r of readLessonsFromFile(repoInfo.filePath, repoInfo.root)) {
      byId.set(r.lessonId, { ...r, scope: 'repo' });
    }
  }
  if (scope === 'global' || scope === 'all') {
    for (const r of readLessonsFromFile(globalInfo.filePath, globalInfo.root)) {
      if (!byId.has(r.lessonId)) {
        byId.set(r.lessonId, { ...r, scope: 'global' });
      }
    }
  }

  let items = [...byId.values()].filter((r) => {
    if (filterPersona && r.personaId !== filterPersona && r.sliceId !== filterPersona && r.personaId !== 'coordinator') {
      return false;
    }
    if (filterDomain && r.domain !== filterDomain) return false;
    if (filterCategory && r.category !== filterCategory) return false;
    return true;
  });

  const sevRank = { high: 3, medium: 2, low: 1 };
  items.sort((a, b) => {
    const aLocal = a.scope === 'repo' || a.project === project ? 1 : 0;
    const bLocal = b.scope === 'repo' || b.project === project ? 1 : 0;
    if (aLocal !== bLocal) return bLocal - aLocal;
    const sd = (sevRank[b.severity] || 2) - (sevRank[a.severity] || 2);
    if (sd !== 0) return sd;
    if (a.occurrences !== b.occurrences) return b.occurrences - a.occurrences;
    return a.lastSeenUtc < b.lastSeenUtc ? 1 : a.lastSeenUtc > b.lastSeenUtc ? -1 : 0;
  });

  const totalCount = items.length;
  const base = {
    schema: LESSON_SCHEMA_VERSION,
    project,
    repoLessonsPath: repoInfo.filePath,
    globalLessonsPath: globalInfo.filePath,
    totalCount,
  };

  let truncated = false;
  let selected = items;
  while (selected.length > 0) {
    const candidate = { ...base, truncated, omittedCount: totalCount - selected.length, lessons: selected };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      return candidate;
    }
    truncated = true;
    selected = selected.slice(0, Math.max(0, selected.length - 1));
  }
  return { ...base, truncated: totalCount > 0, omittedCount: totalCount, lessons: [] };
}

function lessonMatchesForgedTarget(rec, personaId, domain, domainSlugTag) {
  if (!rec || typeof rec !== 'object') return 0;
  let score = 0;
  if (personaId) {
    if (rec.personaId === personaId || rec.sliceId === personaId) {
      score += 3;
    } else if (Array.isArray(rec.tags) && rec.tags.includes(personaId)) {
      score += 2;
    }
  }
  if (domain) {
    if (rec.domain === domain) {
      score += 3;
    } else if (domainSlugTag && Array.isArray(rec.tags) && rec.tags.includes(domainSlugTag)) {
      score += 2;
    } else if (
      typeof rec.lesson === 'string' &&
      rec.lesson.toLowerCase().includes(domain)
    ) {
      score += 1;
    }
  }
  return score;
}

/**
 * Build a compact, KV-cache-stable <= 512 B brief directive combining durable
 * repo/global lessons + local wave-telemetry recommendations.
 * Returns `null` (0 bytes) when no lessons and no telemetry hints exist.
 */
function buildLessonsBriefDirective(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = resolveEffectiveLessonsEnv(opts.env, opts.configDir);
  if (env.CREW_LESSONS === '0') return null;

  const cwd = opts.cwd || process.cwd();
  const personaId = inferPersonaId(opts.personaId || '', '');
  let domain = validateExplicitDomainTag(opts.domain);
  const isCustomPersonaId = Boolean(
    personaId && !KNOWN_PERSONA_IDS.has(personaId) && personaId !== 'coordinator'
  );
  if (isCustomPersonaId && !domain) {
    try {
      const resolvedCustom = getDomainForge().resolveCustomAgent(personaId, {
        cwd,
        slug: opts.slug,
        env,
      });
      if (resolvedCustom && resolvedCustom.domain) {
        domain = tryNormalizeDomainTag(resolvedCustom.domain);
      }
    } catch (err) {
      if (isFatalFsSecurityError(err)) throw err;
      // Fail-open when custom agent file is not persisted yet
    }
  }
  const isCustomOrDomainQuery = isCustomPersonaId || Boolean(domain);
  const domainSlugTag = domain ? normalizeTokenSlug(domain, 28) : '';

  const kind = String(opts.kind || 'worker').toLowerCase();
  const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes >= 128
    ? Math.min(opts.maxBytes, MAX_LESSONS_DIRECTIVE_BYTES)
    : MAX_LESSONS_DIRECTIVE_BYTES;

  const repoInfo = resolveRepoLessonsPath(cwd);
  const globalInfo = resolveGlobalLessonsPath(env);
  const project = sanitizeProjectName(repoInfo.root);

  const bullets = [];

  // 1. Optional live wave-telemetry sizing / cross-family hint (fail-open, $0.00; built-in lanes)
  if (!isCustomOrDomainQuery) {
    try {
      const { recommendWavePolicy } = require('./wave-telemetry');
      const rec = recommendWavePolicy({ cwd: repoInfo.root, env, persona: personaId || undefined });
      if (rec && Number.isInteger(rec.sampleSize) && rec.sampleSize > 0 && Array.isArray(rec.recommendations)) {
        const sizingRec = rec.recommendations.find((r) => r && r.kind === 'split-oversized-slices' && r.reason);
        if (sizingRec) {
          bullets.push(`- [sizing] ${sanitizeLineText(sizingRec.reason, 120)}`);
        }
        const crossRec = rec.recommendations.find((r) => r && r.kind === 'cross-family-reviewer' && r.reason);
        if (crossRec && (crossRec.severity === 'warn' || (rec.reviewerPairing && rec.reviewerPairing.correlatedBlindSpotDetected))) {
          bullets.push(`- [verify] ${sanitizeLineText(crossRec.reason, 120)}`);
        }
      }
    } catch {
      // Fail-open when telemetry DB is absent
    }
  }

  // 2. Durable repo lessons (+ global lessons matching project, custom personaId/domain, or high-severity coordination)
  const repoLessons = readLessonsFromFile(repoInfo.filePath, repoInfo.root);
  const allGlobalLessons = readLessonsFromFile(globalInfo.filePath, globalInfo.root);
  const globalLessons = isCustomOrDomainQuery
    ? allGlobalLessons.filter((r) => lessonMatchesForgedTarget(r, personaId, domain, domainSlugTag) > 0)
    : allGlobalLessons.filter(
        (r) => r.project === project || r.category === 'coordination' || r.category === 'turn-cap'
      );

  const seen = new Set();
  const combined = [];
  for (const r of [...repoLessons, ...globalLessons]) {
    if (seen.has(r.lessonId)) continue;
    if (isCustomOrDomainQuery && lessonMatchesForgedTarget(r, personaId, domain, domainSlugTag) === 0) {
      continue;
    }
    seen.add(r.lessonId);
    combined.push(r);
  }

  const sevRank = { high: 3, medium: 2, low: 1 };
  combined.sort((a, b) => {
    if (isCustomOrDomainQuery) {
      const aScore = lessonMatchesForgedTarget(a, personaId, domain, domainSlugTag);
      const bScore = lessonMatchesForgedTarget(b, personaId, domain, domainSlugTag);
      if (aScore !== bScore) return bScore - aScore;
    } else {
      const aPersonaMatch = personaId && a.personaId === personaId ? 2 : (a.personaId === 'coordinator' ? 1 : 0);
      const bPersonaMatch = personaId && b.personaId === personaId ? 2 : (b.personaId === 'coordinator' ? 1 : 0);
      if (aPersonaMatch !== bPersonaMatch) return bPersonaMatch - aPersonaMatch;
    }
    const sd = (sevRank[b.severity] || 2) - (sevRank[a.severity] || 2);
    if (sd !== 0) return sd;
    if (a.occurrences !== b.occurrences) return b.occurrences - a.occurrences;
    return a.lessonId < b.lessonId ? -1 : 1;
  });

  for (const r of combined) {
    if (bullets.length >= 4) break;
    const text = sanitizeLineText(r.lesson || r.title, 120);
    if (!text) continue;
    bullets.push(`- [${r.category}] ${text}`);
  }

  if (bullets.length === 0) return null;

  const header =
    kind === 'verifier'
      ? 'Past repo lessons (verify these regressions do not recur):'
      : 'Past repo lessons (apply before editing; post LESSON | category=<c> | <rule> if you hit a new pitfall):';
  const lines = [header];
  for (const b of bullets) {
    const next = [...lines, b].join('\n');
    if (Buffer.byteLength(next, 'utf8') <= maxBytes) {
      lines.push(b);
    } else {
      break;
    }
  }
  if (lines.length <= 1) return null;
  return lines.join('\n');
}

/**
 * Create a cached `lessonsResolver(personaId, kind, meta)` callback for `planFlashmob()`.
 * Returns `null` (0 extra bytes) when no repo/global lessons or telemetry hints exist.
 */
function createLessonsDirectiveResolver(cwd, env = process.env) {
  if (env && env.CREW_LESSONS === '0') return null;
  const cache = new Map();
  return (personaId, kind, meta) => {
    const domain = meta && typeof meta.domain === 'string' ? meta.domain : '';
    const key = `${String(personaId || '')}:${String(kind || 'worker')}:${domain}`;
    if (cache.has(key)) return cache.get(key);
    const directive = buildLessonsBriefDirective({
      cwd,
      env,
      personaId,
      kind,
      ...(domain ? { domain } : {}),
    });
    cache.set(key, directive);
    return directive;
  };
}

/**
 * Write durable coordinator templates under `.crew/flashmob/templates/`
 * so reboots never lose builder/verifier brief, board, or merge-closeout templates.
 */
function writeFlashmobTemplates(cwd, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const overwrite = Boolean(opts.overwrite);
  const root = resolveCanonicalRepoRoot(cwd);
  const templatesDir = path.join(root, '.crew', 'flashmob', 'templates');
  assertNoAncestorSymlinks(templatesDir, 'flashmob templates dir', root);
  fs.mkdirSync(templatesDir, { recursive: true, mode: 0o700 });

  const files = {
    'builder-brief.md': [
      '# Builder Slice Brief Template',
      '',
      '- **Slice ID:** `<slug>`',
      '- **Persona / Skill:** Read `<skillPath>` directly with file `Read` (never the `Skill` tool).',
      '- **Owned Paths:** `<file1, file2>` (disjoint; do not touch other slices).',
      '- **Turn Budget:** `<recommendedMaxTurns>` (never clamp to 30 turns).',
      '- **Done When:** `<verifiable command / test proof>`.',
      '- **Board Post & Lesson Capture:** Post completion summary to `board.md` via `crew-flashmob wave ingest-output` (or `board post`). If you discover a reusable pitfall or constraint, include a line: `LESSON | category=<coordination|testing|security|sizing|infra> | <actionable rule>`.',
      '',
    ].join('\n'),
    'verifier-brief.md': [
      '# Read-Only Verifier Brief Template',
      '',
      '- **Verifier Handle:** `<checker-handle>` (read-only; NEVER edit files).',
      '- **Checks Slices:** `<slice1, slice2>` (up to 4 slices per verifier).',
      '- **Verdict Format (line 1):** Start with `APPROVED:` / `PASS:` or `REJECTED:` / `[PUSHBACK]:`, followed by concrete file:line evidence.',
      '- **Automatic Lesson Capture:** Any `REJECTED:` / `[PUSHBACK]` / `FINDING | severity=high|critical | ...` or `LESSON | category=<c> | <rule>` line you post to `board.md` is automatically extracted into `.crew/lessons.jsonl` at $0.00.',
      '',
    ].join('\n'),
    'board-template.md': [
      '<!-- crew-board:v1 flashmob=<slug> -->',
      '<!-- post 1 from=coordinator to=all -->',
      'Roster: @<slice-1> implement @neckbeard-reviewer review @monitor monitor',
      '<!-- /post -->',
      '<!-- /crew-board -->',
      '',
    ].join('\n'),
    'merge-closeout.md': [
      '# Wave Merge & Closeout Checklist',
      '',
      '1. Run `crew-flashmob board audit --file .crew/flashmob/<slug>/board.md --plan .crew/flashmob/<slug>/plan.json --json` (verifies Gates 1/2/3 and auto-records wave telemetry, model_runs, wins, and lessons).',
      '2. Run `crew-flashmob telemetry backfill --json` to guarantee every board under `.crew/flashmob/**` is indexed into `.local/wave-telemetry.sqlite`, `wins.jsonl`, and `.crew/lessons.jsonl` at $0.00.',
      '3. Capture any coordinator-only lessons (port collisions, round-cap re-slices, interrupt recovery):',
      '   `crew-flashmob lessons record --category coordination --title "<short title>" --lesson "<actionable rule>" --json`',
      '4. Commit with a bulleted summary + verification output and single-line `Crew:` trailer (`plan.gitTrailer`).',
      '',
    ].join('\n'),
  };

  const written = [];
  const skipped = [];
  for (const [name, content] of Object.entries(files)) {
    const absPath = path.join(templatesDir, name);
    assertNoAncestorSymlinks(absPath, `template ${name}`, root);
    const st = assertNotSymlinkIfExists(absPath, `template ${name}`);
    if (st && !overwrite) {
      skipped.push(path.relative(root, absPath).split(path.sep).join('/'));
      continue;
    }
    writeAtomicNoFollow(absPath, content, `template ${name}`, 0o600, root);
    written.push(path.relative(root, absPath).split(path.sep).join('/'));
  }

  return {
    ok: true,
    templatesDir: path.relative(root, templatesDir).split(path.sep).join('/'),
    written,
    skipped,
  };
}

module.exports = {
  LESSON_SCHEMA_VERSION,
  MAX_LESSONS_OUTPUT_BYTES,
  MAX_LESSONS_DIRECTIVE_BYTES,
  MAX_LESSONS_FILE_BYTES,
  MAX_LESSON_LINE_BYTES,
  MAX_LESSONS_COUNT,
  VALID_CATEGORIES,
  VALID_SEVERITIES,
  resolveCanonicalRepoRoot,
  resolveRepoLessonsPath,
  resolveGlobalLessonsPath,
  normalizeLessonRecord,
  readLessonsFromFile,
  recordLessons,
  recordLesson: recordLessons,
  extractLessonsFromBoard,
  listLessons,
  buildLessonsBriefDirective,
  buildLessonsDirective: buildLessonsBriefDirective,
  createLessonsDirectiveResolver,
  writeFlashmobTemplates,
};
