'use strict';
/**
 * Zero-Token Local User Style & Thinking Profile Engine for CrewFlashMob.
 *
 * - Extracts writing voice and thinking habits directly from user-owned files,
 *   stdin text, or local git commit history at $0.00 LLM tokens via deterministic
 *   O(N) stylometric analysis.
 * - Persists global profile (`$CREW_CONFIG_DIR/user-style.json`) and optional
 *   per-agent overrides (`$CREW_CONFIG_DIR/user-style/<persona>.json`) atomically
 *   at 0o600 with fail-closed symlink validation.
 * - Compiles ultra-dense, deterministic, KV-cache-friendly micro-directives
 *   (<= 480 B default, <= 1024 B hard ceiling) scoped cleanly per persona:
 *     - 0 bytes / 0 tokens when unconfigured, disabled, or out of scope.
 *     - Separates `thinkingStyle` (default: all agents) from `writingVoice`
 *       (default: comms agents, or `all` / explicit persona list).
 *     - Never overrides security, verification, or fail-closed safety gates.
 * - Provides a $0.00 post-output style drift linter (`lintTextAgainstUserStyle`)
 *   to catch banlist/cadence/formality drift without waking a reviewer LLM.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { OFFICIAL_HANDLES, slugOk } = require('./flashmob');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  writeAtomicNoFollow,
  withExclusiveLock,
  resolveCrewConfigDir,
  scrubWorkstationHomePath,
} = require('./fs-safe');

const USER_STYLE_SCHEMA_VERSION = 1;
const MAX_PROFILE_FILE_BYTES = 16 * 1024;
const MAX_SAMPLE_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_SAMPLE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_DIRECTIVE_BYTES = 480;
const MIN_DIRECTIVE_BYTES = 160;
const HARD_MAX_DIRECTIVE_BYTES = 1024;
const MAX_ITEMS_PER_LIST = 12;
const MAX_EXEMPLARS = 3;

const COMMS_PERSONAS = Object.freeze(
  new Set([
    'storyteller',
    'cloutchaser',
    'dealmaker',
    'pacemaker',
    'userchamp',
    'rainmaker',
    'hipster',
    'headhoncho',
  ])
);
const VOICE_FORGED_ARCHETYPES = Object.freeze(new Set(['strategist', 'synthesizer']));

let _domainForgeMod = null;
function getDomainForge() {
  if (!_domainForgeMod) {
    _domainForgeMod = require('./domain-forge');
  }
  return _domainForgeMod;
}

function resolveEffectiveStyleEnv(env, configDir) {
  const baseEnv = env && typeof env === 'object' ? env : process.env;
  if (typeof configDir === 'string' && configDir.trim()) {
    return { ...baseEnv, CREW_CONFIG_DIR: path.resolve(configDir.trim()) };
  }
  return baseEnv;
}

const AI_SLOP_CANDIDATES = Object.freeze([
  'delve',
  'tapestry',
  'game-changer',
  'synergy',
  'seamlessly',
  'unlock the power',
  'in today\'s fast-paced',
  'realm',
  'testament',
  'paramount',
  'elevate',
  'revolutionize',
]);

const CONTRACTION_WORDS = Object.freeze([
  "don't", "doesn't", "didn't", "can't", "won't", "isn't", "aren't", "wasn't",
  "weren't", "it's", "that's", "there's", "we're", "you're", "they're", "i'm",
  "i've", "we've", "you've", "haven't", "hasn't", "shouldn't", "wouldn't", "couldn't", "let's",
]);

const FORMAL_EXPANSIONS = Object.freeze([
  'do not', 'does not', 'did not', 'cannot', 'will not', 'is not', 'are not',
  'it is', 'that is', 'we are', 'you are', 'they are', 'i am', 'have not', 'should not', 'would not',
]);

const HARDENED_GIT_FLAGS = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
]);

function sanitizeInline(raw, maxLen = 120) {
  let out = '';
  const str = String(raw ?? '').trim();
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : str[i];
    if (out.length >= maxLen + 16) break;
  }
  const clean = out
    .replaceAll('<!--', '< !--')
    .replaceAll('-->', '-- >')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length > maxLen ? clean.slice(0, maxLen).trim() : clean;
}

function normalizeStringList(raw, maxItems = MAX_ITEMS_PER_LIST, maxItemLen = 64) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string' && raw.trim()
      ? raw.split(',')
      : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = sanitizeInline(item, maxItemLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizePersonaKey(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null;
  const key = String(raw).trim().toLowerCase();
  if (!slugOk(key)) {
    throw new Error(`Invalid agent/persona id '${raw}': expected lowercase slug`);
  }
  return key;
}

function normalizeScope(raw, fallback) {
  if (raw === undefined || raw === null) return fallback;
  if (Array.isArray(raw)) {
    const list = normalizeStringList(raw, 24, 32).map((s) => s.toLowerCase());
    if (list.length === 0) return 'none';
    if (list.includes('all')) return 'all';
    if (list.includes('none')) return 'none';
    return list;
  }
  const s = String(raw).trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'all' || s === 'comms' || s === 'none') return s;
  const parts = s.split(',').map((p) => p.trim().toLowerCase()).filter(Boolean);
  for (const p of parts) {
    if (!slugOk(p)) {
      throw new Error(`Invalid scope entry '${p}': expected all, comms, none, or lowercase persona ids`);
    }
  }
  return parts.length > 0 ? [...new Set(parts)] : fallback;
}

function personaMatchesScope(personaId, scope, archetype = null) {
  if (!personaId || scope === 'none') return false;
  const norm = String(personaId).trim().toLowerCase();
  if (scope === 'all') return true;
  if (scope === 'comms') {
    if (COMMS_PERSONAS.has(norm)) return true;
    const normArch = typeof archetype === 'string' ? archetype.trim().toLowerCase() : '';
    return VOICE_FORGED_ARCHETYPES.has(normArch);
  }
  if (Array.isArray(scope)) return scope.includes(norm);
  return false;
}

function resolveUserStylePaths(env = process.env, agentId = null) {
  const cfgDir = resolveCrewConfigDir(env);
  const globalPath = path.join(cfgDir, 'user-style.json');
  assertNoAncestorSymlinks(globalPath, 'user-style.json');
  assertNotSymlinkIfExists(globalPath, 'user-style.json');

  const overrideDir = path.join(cfgDir, 'user-style');
  let agentPath = null;
  const cleanAgent = normalizePersonaKey(agentId);
  if (cleanAgent) {
    agentPath = path.join(overrideDir, `${cleanAgent}.json`);
    assertNoAncestorSymlinks(agentPath, `user-style/${cleanAgent}.json`);
    assertNotSymlinkIfExists(agentPath, `user-style/${cleanAgent}.json`);
  }
  return { cfgDir, globalPath, overrideDir, agentPath, agentId: cleanAgent };
}

function normalizeUserStyleProfile(raw, { isOverride = false } = {}) {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const rawScope = obj.scope && typeof obj.scope === 'object' ? obj.scope : {};
  const rawThinking = obj.thinkingStyle && typeof obj.thinkingStyle === 'object' ? obj.thinkingStyle : {};
  const rawVoice = obj.writingVoice && typeof obj.writingVoice === 'object' ? obj.writingVoice : {};

  const maxDirectiveBytes =
    Number.isInteger(obj.maxDirectiveBytes) &&
    obj.maxDirectiveBytes >= MIN_DIRECTIVE_BYTES &&
    obj.maxDirectiveBytes <= HARD_MAX_DIRECTIVE_BYTES
      ? obj.maxDirectiveBytes
      : DEFAULT_MAX_DIRECTIVE_BYTES;

  const avgWords =
    Number.isFinite(Number(rawVoice.avgWordsPerSentence)) &&
    Number(rawVoice.avgWordsPerSentence) >= 4 &&
    Number(rawVoice.avgWordsPerSentence) <= 45
      ? Math.round(Number(rawVoice.avgWordsPerSentence))
      : null;

  return {
    schemaVersion: USER_STYLE_SCHEMA_VERSION,
    enabled: typeof obj.enabled === 'boolean' ? obj.enabled : true,
    ...(isOverride
      ? {}
      : {
          scope: {
            thinking: normalizeScope(rawScope.thinking, 'all'),
            voice: normalizeScope(rawScope.voice, 'comms'),
          },
        }),
    thinkingStyle: {
      heuristics: normalizeStringList(rawThinking.heuristics, 8, 64),
      depth: ['concise', 'balanced', 'deep'].includes(String(rawThinking.depth || '').toLowerCase())
        ? String(rawThinking.depth).toLowerCase()
        : null,
      skepticism: ['low', 'medium', 'high'].includes(String(rawThinking.skepticism || '').toLowerCase())
        ? String(rawThinking.skepticism).toLowerCase()
        : null,
    },
    writingVoice: {
      tone: rawVoice.tone ? sanitizeInline(rawVoice.tone, 80) : null,
      avgWordsPerSentence: avgWords,
      useContractions: typeof rawVoice.useContractions === 'boolean' ? rawVoice.useContractions : null,
      useBullets: typeof rawVoice.useBullets === 'boolean' ? rawVoice.useBullets : null,
      useEmoji: typeof rawVoice.useEmoji === 'boolean' ? rawVoice.useEmoji : null,
      useExclamation: typeof rawVoice.useExclamation === 'boolean' ? rawVoice.useExclamation : null,
      avoid: normalizeStringList(rawVoice.avoid, 12, 40),
      signaturePhrases: normalizeStringList(rawVoice.signaturePhrases, 6, 48),
      exemplars: normalizeStringList(rawVoice.exemplars, MAX_EXEMPLARS, 110),
    },
    maxDirectiveBytes,
    ...(obj.stats && typeof obj.stats === 'object' ? { stats: obj.stats } : {}),
  };
}

function readUserStyleProfile(env = process.env, agentId = null) {
  const paths = resolveUserStylePaths(env, agentId);
  const targetPath = paths.agentPath || paths.globalPath;
  if (!fs.existsSync(targetPath)) return null;
  const raw = readRegularFileBounded(targetPath, MAX_PROFILE_FILE_BYTES, path.basename(targetPath));
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return normalizeUserStyleProfile(parsed, { isOverride: Boolean(paths.agentPath) });
}

function saveUserStyleProfile(profileInput, { env = process.env, agentId = null } = {}) {
  const paths = resolveUserStylePaths(env, agentId);
  const isOverride = Boolean(paths.agentPath);
  const normalized = normalizeUserStyleProfile(profileInput, { isOverride });
  const targetDir = isOverride ? paths.overrideDir : paths.cfgDir;
  const targetPath = isOverride ? paths.agentPath : paths.globalPath;
  fs.mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  return withExclusiveLock(
    targetPath,
    () => {
      writeAtomicNoFollow(targetPath, `${JSON.stringify(normalized, null, 2)}\n`, path.basename(targetPath), 0o600);
      return {
        profile: normalized,
        agentId: paths.agentId,
        path: isOverride ? `$CREW_CONFIG_DIR/user-style/${paths.agentId}.json` : '$CREW_CONFIG_DIR/user-style.json',
      };
    },
    { label: path.basename(targetPath), stopDir: paths.cfgDir }
  );
}

function resetUserStyleProfile({ env = process.env, agentId = null, all = false } = {}) {
  const paths = resolveUserStylePaths(env, agentId);
  const removed = [];
  if (all) {
    if (fs.existsSync(paths.globalPath)) {
      withExclusiveLock(
        paths.globalPath,
        () => {
          if (fs.existsSync(paths.globalPath)) {
            assertNotSymlinkIfExists(paths.globalPath, 'user-style.json');
            fs.unlinkSync(paths.globalPath);
            removed.push('$CREW_CONFIG_DIR/user-style.json');
          }
        },
        { label: 'user-style.json', stopDir: paths.cfgDir }
      );
    }
    if (fs.existsSync(paths.overrideDir)) {
      const st = assertNotSymlinkIfExists(paths.overrideDir, 'user-style dir');
      if (st && st.isDirectory()) {
        for (const entry of fs.readdirSync(paths.overrideDir)) {
          if (!entry.endsWith('.json')) continue;
          const p = path.join(paths.overrideDir, entry);
          withExclusiveLock(
            p,
            () => {
              if (fs.existsSync(p)) {
                assertNotSymlinkIfExists(p, entry);
                fs.unlinkSync(p);
                removed.push(`$CREW_CONFIG_DIR/user-style/${entry}`);
              }
            },
            { label: entry, stopDir: paths.cfgDir }
          );
        }
      }
    }
    return { removed };
  }
  const targetPath = paths.agentPath || paths.globalPath;
  if (fs.existsSync(targetPath)) {
    withExclusiveLock(
      targetPath,
      () => {
        if (fs.existsSync(targetPath)) {
          assertNotSymlinkIfExists(targetPath, path.basename(targetPath));
          fs.unlinkSync(targetPath);
          removed.push(paths.agentPath ? `$CREW_CONFIG_DIR/user-style/${paths.agentId}.json` : '$CREW_CONFIG_DIR/user-style.json');
        }
      },
      { label: path.basename(targetPath), stopDir: paths.cfgDir }
    );
  }
  return { removed };
}

function isFatalFsSecurityError(err) {
  const msg = String((err && (err.code || err.message)) || '');
  return /symlink|PathEscape|PathTraversal/i.test(msg);
}

function listAgentStyleOverrides(env = process.env) {
  const { overrideDir } = resolveUserStylePaths(env, null);
  if (!fs.existsSync(overrideDir)) return [];
  const st = assertNotSymlinkIfExists(overrideDir, 'user-style dir');
  if (!st || !st.isDirectory()) return [];
  const entries = fs.readdirSync(overrideDir).filter((f) => f.endsWith('.json'));
  const ids = [];
  for (const f of entries) {
    assertNotSymlinkIfExists(path.join(overrideDir, f), `user-style/${f}`);
    const id = f.slice(0, -5);
    if (slugOk(id)) ids.push(id);
  }
  return ids.sort();
}

/**
 * Strip fenced code blocks and YAML frontmatter in O(N) so stylometric stats
 * measure actual prose rather than pasted code.
 */
function stripCodeAndFrontmatter(rawText) {
  let text = String(rawText || '');
  if (text.startsWith('---\n') || text.startsWith('---\r\n')) {
    const endFm = text.indexOf('\n---', 3);
    if (endFm !== -1) {
      text = text.slice(endFm + 4);
    }
  }
  const out = [];
  let inFence = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (trimmed.startsWith('<!--') && trimmed.endsWith('-->')) continue;
    out.push(line);
  }
  return out.join('\n');
}

function splitSentencesLinear(text) {
  const cleaned = String(text || '')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/`[^`]*`/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
  const sentences = [];
  let start = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === '.' || ch === '!' || ch === '?' || ch === '\n') {
      const seg = cleaned.slice(start, i + (ch === '\n' ? 0 : 1)).replace(/\s+/g, ' ').trim();
      if (seg.length >= 12) sentences.push(seg);
      start = i + 1;
    }
  }
  const tail = cleaned.slice(start).replace(/\s+/g, ' ').trim();
  if (tail.length >= 12) sentences.push(tail);
  return sentences;
}

function countWords(text) {
  const m = String(text || '').match(/[A-Za-z0-9']+/g);
  return m ? m.length : 0;
}

function hasEmoji(text) {
  return /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(String(text || ''));
}

/**
 * Pure $0.00 deterministic stylometric extractor: analyzes one or more user
 * prose samples and produces a compact writingVoice + thinkingStyle profile.
 */
function extractStyleFromSamples(samples, options = {}) {
  const list = (Array.isArray(samples) ? samples : [samples])
    .map((s) => String(s || ''))
    .filter((s) => s.trim().length > 0);
  if (list.length === 0) {
    throw new Error('Cannot extract user style: no non-empty writing samples provided');
  }

  let totalLines = 0;
  let bulletLines = 0;
  let headingLines = 0;
  let totalWords = 0;
  let sentenceCount = 0;
  let shortSentences = 0;
  let exclamations = 0;
  let emojiHits = 0;
  let contractionHits = 0;
  let formalExpansionHits = 0;
  let riskMentions = 0;
  let tradeoffMentions = 0;
  let evidenceMentions = 0;
  let blufSignals = 0;
  const candidateExemplars = [];

  const combinedProseParts = [];
  for (const raw of list) {
    const prose = stripCodeAndFrontmatter(raw);
    combinedProseParts.push(prose);
    const lines = prose.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      totalLines += 1;
      if (/^(?:[-*+]\s|\d+\.\s)/.test(trimmed)) bulletLines += 1;
      if (/^#{1,4}\s/.test(trimmed)) headingLines += 1;
    }

    const sentences = splitSentencesLinear(prose);
    for (const sent of sentences) {
      const words = countWords(sent);
      if (words < 3) continue;
      sentenceCount += 1;
      totalWords += words;
      if (words <= 14) shortSentences += 1;
      if (sent.endsWith('!')) exclamations += 1;
      if (hasEmoji(sent)) emojiHits += 1;

      if (
        sent.length >= 36 &&
        sent.length <= 105 &&
        !sent.startsWith('#') &&
        !sent.includes('http') &&
        !sent.includes('/') &&
        !sent.includes('\\') &&
        words >= 6 &&
        words <= 18
      ) {
        candidateExemplars.push(sent.replace(/^[-*+\d.)\s]+/, '').trim());
      }
    }
  }

  const lowerAll = combinedProseParts.join('\n').toLowerCase();
  for (const c of CONTRACTION_WORDS) {
    if (lowerAll.includes(c)) contractionHits += 1;
  }
  for (const f of FORMAL_EXPANSIONS) {
    if (lowerAll.includes(f)) formalExpansionHits += 1;
  }
  for (const kw of ['risk', 'fail closed', 'blast radius', 'security', 'regression', 'edge case']) {
    if (lowerAll.includes(kw)) riskMentions += 1;
  }
  for (const kw of ['tradeoff', 'trade-off', 'instead of', 'versus', 'vs.', 'cost', 'latency', 'overhead']) {
    if (lowerAll.includes(kw)) tradeoffMentions += 1;
  }
  for (const kw of ['evidence', 'proof', 'benchmark', 'verify', 'measured', 'metric', 'receipt']) {
    if (lowerAll.includes(kw)) evidenceMentions += 1;
  }
  if (/\b(?:tl;dr|bottom line|summary|short answer|root cause)\b/i.test(lowerAll) || headingLines > 0) {
    blufSignals += 1;
  }

  const avgWordsPerSentence = sentenceCount > 0 ? Math.max(5, Math.min(40, Math.round(totalWords / sentenceCount))) : 14;
  const bulletRatio = totalLines > 0 ? bulletLines / totalLines : 0;
  const shortRatio = sentenceCount > 0 ? shortSentences / sentenceCount : 0.5;
  const exclamationRate = sentenceCount > 0 ? exclamations / sentenceCount : 0;

  const useContractions = contractionHits > 0 && contractionHits >= formalExpansionHits;
  const useBullets = bulletRatio >= 0.22;
  const useEmoji = emojiHits >= 2;
  const useExclamation = exclamationRate >= 0.12;

  const toneParts = [];
  if (avgWordsPerSentence <= 15 || shortRatio >= 0.6) toneParts.push('direct');
  else toneParts.push('analytical');
  toneParts.push(useContractions ? 'conversational' : 'crisp-formal');
  if (useBullets) toneParts.push('structured');
  if (!useEmoji && !useExclamation) toneParts.push('no-hype');

  const heuristics = [];
  if (blufSignals > 0 || avgWordsPerSentence <= 16) heuristics.push('BLUF (lead with answer/conclusion)');
  if (riskMentions >= 2) heuristics.push('risk-first / fail-closed');
  if (tradeoffMentions >= 2) heuristics.push('explicit tradeoffs & cost awareness');
  if (evidenceMentions >= 2) heuristics.push('evidence-backed claims only');
  if (heuristics.length === 0) heuristics.push('concise first-principles reasoning');

  // Auto-ban AI-slop clichés the user NEVER uses in their own corpus
  const autoAvoid = AI_SLOP_CANDIDATES.filter((phrase) => !lowerAll.includes(phrase)).slice(0, 8);

  const uniqueExemplars = [];
  const seenEx = new Set();
  for (const ex of candidateExemplars) {
    const clean = sanitizeInline(ex, 105);
    const k = clean.toLowerCase();
    if (!clean || seenEx.has(k)) continue;
    seenEx.add(k);
    uniqueExemplars.push(clean);
    if (uniqueExemplars.length >= 2) break;
  }

  const depth = avgWordsPerSentence <= 13 ? 'concise' : avgWordsPerSentence <= 20 ? 'balanced' : 'deep';
  const skepticism = riskMentions >= 2 || evidenceMentions >= 2 ? 'high' : 'medium';

  return normalizeUserStyleProfile(
    {
      schemaVersion: USER_STYLE_SCHEMA_VERSION,
      enabled: true,
      scope: {
        thinking: options.scopeThinking || 'all',
        voice: options.scopeVoice || 'comms',
      },
      thinkingStyle: {
        heuristics: options.extraThinking
          ? [...normalizeStringList(options.extraThinking, 4, 64), ...heuristics].slice(0, 6)
          : heuristics,
        depth,
        skepticism,
      },
      writingVoice: {
        tone: options.tone || toneParts.join(', '),
        avgWordsPerSentence,
        useContractions,
        useBullets,
        useEmoji,
        useExclamation,
        avoid: options.extraAvoid
          ? [...normalizeStringList(options.extraAvoid, 6, 40), ...autoAvoid].slice(0, 10)
          : autoAvoid,
        signaturePhrases: [],
        exemplars: uniqueExemplars,
      },
      stats: {
        sampleCount: list.length,
        totalWords,
        sentenceCount,
        avgWordsPerSentence,
        bulletRatio: Math.round(bulletRatio * 100) / 100,
      },
    },
    { isOverride: Boolean(options.isOverride) }
  );
}

/**
 * Read user's own git commit messages from the current repo at $0 tokens
 * (argv-only `execFileSync('git', ...)`, zero shell invocation).
 */
function readGitCommitSamples(cwd, { author = null, limit = 40 } = {}) {
  const safeLimit = Math.max(5, Math.min(200, Number.isInteger(limit) ? limit : 40));
  const args = [...HARDENED_GIT_FLAGS, 'log', `--max-count=${safeLimit}`, '--no-merges', '--format=%B%n---'];
  if (typeof author === 'string' && author.trim()) {
    const cleanAuthor = sanitizeInline(author, 80);
    if (cleanAuthor && !cleanAuthor.startsWith('-')) {
      args.push(`--author=${cleanAuthor}`);
    }
  }
  const stdout = execFileSync('git', args, {
    cwd: path.resolve(cwd),
    encoding: 'utf8',
    maxBuffer: MAX_TOTAL_SAMPLE_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return String(stdout || '')
    .split(/\n---\n?/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 16);
}

function readSampleFilesSafe(cwd, filePaths) {
  const resolvedCwd = path.resolve(cwd);
  const samples = [];
  let usedBytes = 0;
  for (const rawPath of Array.isArray(filePaths) ? filePaths : []) {
    if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
      throw new Error(`Invalid sample file path: ${rawPath}`);
    }
    if (rawPath.split(/[\\/]+/).includes('..')) {
      throw new Error(`Refusing path traversal in sample file: ${rawPath}`);
    }
    const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(resolvedCwd, rawPath);
    assertNoAncestorSymlinks(abs, `sample file ${rawPath}`);
    const st = assertNotSymlinkIfExists(abs, `sample file ${rawPath}`);
    if (!st || !st.isFile()) {
      throw new Error(`Sample file not found: ${rawPath}`);
    }
    const text = readRegularFileBounded(abs, MAX_SAMPLE_FILE_BYTES, rawPath);
    const bytes = Buffer.byteLength(text, 'utf8');
    if (usedBytes + bytes > MAX_TOTAL_SAMPLE_BYTES) {
      throw new Error(`Combined sample files exceed ${MAX_TOTAL_SAMPLE_BYTES} byte limit`);
    }
    usedBytes += bytes;
    samples.push(text);
  }
  return samples;
}

function resolveForgedArchetypeForStyle(normPersona, opts, env) {
  if (!normPersona) return null;
  if (typeof opts.archetype === 'string' && opts.archetype.trim()) {
    return opts.archetype.trim().toLowerCase();
  }
  if (Object.prototype.hasOwnProperty.call(OFFICIAL_HANDLES, normPersona) || normPersona === 'coordinator') {
    return null;
  }
  if (Array.isArray(opts.customAgents)) {
    const hit = opts.customAgents.find((a) => a && String(a.id || '').trim().toLowerCase() === normPersona);
    if (hit && typeof hit.archetype === 'string') {
      return hit.archetype.trim().toLowerCase();
    }
  }
  try {
    const resolved = getDomainForge().resolveCustomAgent(normPersona, {
      cwd: opts.cwd || process.cwd(),
      slug: opts.slug,
      env,
    });
    if (resolved && typeof resolved.archetype === 'string') {
      return resolved.archetype.trim().toLowerCase();
    }
  } catch (err) {
    if (isFatalFsSecurityError(err)) throw err;
    // Fail-open when custom agent is not persisted on disk
  }
  return null;
}

/**
 * Deterministically compile a KV-cache-friendly micro-directive for `personaId`.
 * Returns `null` (0 bytes / 0 tokens!) when unconfigured, disabled, or out of scope.
 */
function compileUserStyleDirective(personaId, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = resolveEffectiveStyleEnv(opts.env, opts.configDir);
  if (env && (env.CREW_USER_STYLE === '0' || String(env.CREW_USER_STYLE || '').toLowerCase() === 'false')) {
    return null;
  }

  const normPersona = personaId ? normalizePersonaKey(personaId) : null;
  const globalProfile = opts.globalProfile !== undefined ? opts.globalProfile : readUserStyleProfile(env, null);
  const agentOverride =
    opts.agentOverride !== undefined
      ? opts.agentOverride
      : normPersona
        ? readUserStyleProfile(env, normPersona)
        : null;

  const hasGlobal = Boolean(globalProfile && globalProfile.enabled !== false);
  const hasOverride = Boolean(agentOverride && agentOverride.enabled !== false);
  if (!hasGlobal && !hasOverride) return null;

  const effectiveArchetype = hasGlobal ? resolveForgedArchetypeForStyle(normPersona, opts, env) : null;

  const includeThinking =
    hasOverride ||
    (hasGlobal && (!normPersona || personaMatchesScope(normPersona, globalProfile.scope.thinking, effectiveArchetype)));
  const includeVoice =
    hasOverride ||
    (hasGlobal && (!normPersona || personaMatchesScope(normPersona, globalProfile.scope.voice, effectiveArchetype)));

  if (!includeThinking && !includeVoice) return null;

  const mergeList = (a, b, cap) => {
    const out = [];
    const seen = new Set();
    for (const item of [...(b || []), ...(a || [])]) {
      const k = String(item).toLowerCase();
      if (!seen.has(k)) {
        seen.add(k);
        out.push(item);
        if (out.length >= cap) break;
      }
    }
    return out;
  };

  const gThink = (hasGlobal && globalProfile.thinkingStyle) || {};
  const oThink = (hasOverride && agentOverride.thinkingStyle) || {};
  const gVoice = (hasGlobal && globalProfile.writingVoice) || {};
  const oVoice = (hasOverride && agentOverride.writingVoice) || {};

  const maxBytes = Math.min(
    HARD_MAX_DIRECTIVE_BYTES,
    Math.max(
      MIN_DIRECTIVE_BYTES,
      (hasOverride && agentOverride.maxDirectiveBytes) ||
        (hasGlobal && globalProfile.maxDirectiveBytes) ||
        DEFAULT_MAX_DIRECTIVE_BYTES
    )
  );

  const parts = [];
  if (includeThinking) {
    const heuristics = mergeList(gThink.heuristics, oThink.heuristics, 5);
    const depth = oThink.depth || gThink.depth;
    const skepticism = oThink.skepticism || gThink.skepticism;
    const tSegs = [];
    if (heuristics.length > 0) tSegs.push(heuristics.join('; '));
    if (depth) tSegs.push(`depth=${depth}`);
    if (skepticism) tSegs.push(`skepticism=${skepticism}`);
    if (tSegs.length > 0) {
      parts.push(`thinking=[${tSegs.join(', ')}]`);
    }
  }

  if (includeVoice) {
    const tone = oVoice.tone || gVoice.tone;
    const avgW = oVoice.avgWordsPerSentence ?? gVoice.avgWordsPerSentence;
    const contr = oVoice.useContractions ?? gVoice.useContractions;
    const bullets = oVoice.useBullets ?? gVoice.useBullets;
    const emoji = oVoice.useEmoji ?? gVoice.useEmoji;
    const excl = oVoice.useExclamation ?? gVoice.useExclamation;
    const avoid = mergeList(gVoice.avoid, oVoice.avoid, 8);
    const exemplars = mergeList(gVoice.exemplars, oVoice.exemplars, 2);

    const vSegs = [];
    if (tone) vSegs.push(tone);
    if (avgW) vSegs.push(`~${avgW}w/sent`);
    if (contr === true) vSegs.push('contractions');
    else if (contr === false) vSegs.push('no-contractions');
    if (bullets === true) vSegs.push('prefer-bullets');
    if (emoji === false) vSegs.push('no-emoji');
    if (excl === false) vSegs.push('no-exclamations');
    if (avoid.length > 0) vSegs.push(`avoid:{${avoid.join(',')}}`);
    if (vSegs.length > 0) {
      parts.push(`voice=[${vSegs.join('; ')}]`);
    }
    if (exemplars.length > 0) {
      parts.push(`eg="${exemplars[0]}"`);
    }
  }

  if (parts.length === 0) return null;

  const prefix = 'User style (non-overriding; never weaken safety/verification gates): ';
  let compiled = `${prefix}${parts.join(' | ')}`;
  compiled = scrubWorkstationHomePath(compiled, env)
    .replaceAll('<!--', '< !--')
    .replaceAll('-->', '-- >');
  if (Buffer.byteLength(compiled, 'utf8') > maxBytes) {
    // Drop exemplar first if over byte cap, then trim cleanly
    const withoutEg = parts.filter((p) => !p.startsWith('eg='));
    compiled = scrubWorkstationHomePath(`${prefix}${withoutEg.join(' | ')}`, env)
      .replaceAll('<!--', '< !--')
      .replaceAll('-->', '-- >');
    while (Buffer.byteLength(compiled, 'utf8') > maxBytes && compiled.length > 32) {
      compiled = `${compiled.slice(0, compiled.length - 4).trimEnd()}...`;
    }
  }
  return compiled;
}

/**
 * Create a zero-overhead resolver closure `(personaId, kind) => string | null`
 * that reads disk ONCE per plan call and returns `null` (0 bytes) when unset.
 */
function createUserStyleResolver(env = process.env, resolverOptions = {}) {
  const rOpts = resolverOptions && typeof resolverOptions === 'object' ? resolverOptions : {};
  const effectiveEnv = resolveEffectiveStyleEnv(env, rOpts.configDir);
  if (
    effectiveEnv &&
    (effectiveEnv.CREW_USER_STYLE === '0' || String(effectiveEnv.CREW_USER_STYLE || '').toLowerCase() === 'false')
  ) {
    return () => null;
  }
  let globalProfile = null;
  try {
    globalProfile = readUserStyleProfile(effectiveEnv, null);
  } catch (err) {
    if (isFatalFsSecurityError(err)) throw err;
    globalProfile = null;
  }
  let overrideIds = [];
  try {
    overrideIds = listAgentStyleOverrides(effectiveEnv);
  } catch (err) {
    if (isFatalFsSecurityError(err)) throw err;
    overrideIds = [];
  }
  if ((!globalProfile || globalProfile.enabled === false) && overrideIds.length === 0) {
    return () => null;
  }
  const overrideSet = new Set(overrideIds);
  const cache = new Map();
  return (personaId, kind, meta) => {
    if (kind === 'monitor' || !personaId) return null;
    let key;
    try {
      key = normalizePersonaKey(personaId);
    } catch {
      return null;
    }
    const archetype = meta && typeof meta.archetype === 'string' ? meta.archetype : undefined;
    const cacheKey = `${key}:${archetype || ''}`;
    if (cache.has(cacheKey)) return cache.get(cacheKey);
    let agentOverride = null;
    if (overrideSet.has(key)) {
      try {
        agentOverride = readUserStyleProfile(effectiveEnv, key);
      } catch (err) {
        if (isFatalFsSecurityError(err)) throw err;
        agentOverride = null;
      }
    }
    const directive = compileUserStyleDirective(key, {
      env: effectiveEnv,
      cwd: rOpts.cwd,
      slug: rOpts.slug,
      customAgents: rOpts.customAgents,
      archetype,
      globalProfile,
      agentOverride,
    });
    cache.set(cacheKey, directive);
    return directive;
  };
}

/**
 * $0.00 deterministic style drift linter: checks draft prose against the
 * user's saved voice profile (banlist, sentence cadence, contractions, emoji/exclamation).
 */
function lintTextAgainstUserStyle(rawText, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env || process.env;
  const agentId = normalizePersonaKey(opts.agentId);
  const globalProfile = opts.globalProfile !== undefined ? opts.globalProfile : readUserStyleProfile(env, null);
  const agentOverride =
    opts.agentOverride !== undefined
      ? opts.agentOverride
      : agentId
        ? readUserStyleProfile(env, agentId)
        : null;

  if (!globalProfile && !agentOverride) {
    return {
      ok: true,
      configured: false,
      score: 100,
      violations: [],
      metrics: { sentenceCount: 0, avgWordsPerSentence: 0 },
    };
  }

  const gVoice = (globalProfile && globalProfile.writingVoice) || {};
  const oVoice = (agentOverride && agentOverride.writingVoice) || {};
  const avoid = [...new Set([...(oVoice.avoid || []), ...(gVoice.avoid || [])])];
  const targetAvg = oVoice.avgWordsPerSentence ?? gVoice.avgWordsPerSentence;
  const useContractions = oVoice.useContractions ?? gVoice.useContractions;
  const useEmoji = oVoice.useEmoji ?? gVoice.useEmoji;
  const useExclamation = oVoice.useExclamation ?? gVoice.useExclamation;

  const prose = stripCodeAndFrontmatter(rawText);
  const violations = [];
  const lines = prose.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const lowerLine = lines[i].toLowerCase();
    for (const term of avoid) {
      const tLower = term.toLowerCase();
      if (tLower && lowerLine.includes(tLower)) {
        violations.push({
          rule: 'avoid_term',
          line: i + 1,
          detail: `Contains banned phrase "${term}"`,
        });
      }
    }
    if (useEmoji === false && hasEmoji(lines[i])) {
      violations.push({
        rule: 'no_emoji',
        line: i + 1,
        detail: 'Contains emoji despite user style setting useEmoji=false',
      });
    }
  }

  const sentences = splitSentencesLinear(prose);
  let totalWords = 0;
  let exclamations = 0;
  for (const s of sentences) {
    totalWords += countWords(s);
    if (s.endsWith('!')) exclamations += 1;
  }
  const avgWords = sentences.length > 0 ? Math.round(totalWords / sentences.length) : 0;

  if (targetAvg && sentences.length >= 4) {
    if (avgWords > Math.round(targetAvg * 1.65)) {
      violations.push({
        rule: 'sentence_too_long',
        line: 0,
        detail: `Avg sentence length ${avgWords}w exceeds user cadence target (~${targetAvg}w)`,
      });
    }
  }

  if (useExclamation === false && sentences.length >= 3 && exclamations >= 2) {
    violations.push({
      rule: 'no_exclamations',
      line: 0,
      detail: `Found ${exclamations} exclamation sentences despite useExclamation=false`,
    });
  }

  if (useContractions === true && sentences.length >= 4) {
    const lowerProse = prose.toLowerCase();
    let contr = 0;
    let formal = 0;
    for (const c of CONTRACTION_WORDS) if (lowerProse.includes(c)) contr += 1;
    for (const f of FORMAL_EXPANSIONS) if (lowerProse.includes(f)) formal += 1;
    if (formal >= 3 && contr === 0) {
      violations.push({
        rule: 'prefer_contractions',
        line: 0,
        detail: 'Draft uses stiff formal expansions with 0 contractions (user style prefers contractions)',
      });
    }
  }

  const score = Math.max(0, 100 - violations.length * 15);
  return {
    ok: violations.length === 0,
    configured: true,
    score,
    violations: violations.slice(0, 24),
    metrics: {
      sentenceCount: sentences.length,
      avgWordsPerSentence: avgWords,
      targetAvgWordsPerSentence: targetAvg,
    },
  };
}

module.exports = {
  USER_STYLE_SCHEMA_VERSION,
  DEFAULT_MAX_DIRECTIVE_BYTES,
  HARD_MAX_DIRECTIVE_BYTES,
  COMMS_PERSONAS,
  resolveUserStylePaths,
  normalizeUserStyleProfile,
  readUserStyleProfile,
  saveUserStyleProfile,
  resetUserStyleProfile,
  listAgentStyleOverrides,
  extractStyleFromSamples,
  readGitCommitSamples,
  readSampleFilesSafe,
  compileUserStyleDirective,
  createUserStyleResolver,
  lintTextAgainstUserStyle,
};
