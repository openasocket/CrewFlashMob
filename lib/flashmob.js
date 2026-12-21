'use strict';
/**
 * Portable Crew Flashmob planner & shared board codec (zero external dependencies).
 *
 * Parity-matched to `crew-core::flashmob`:
 * - One coordinator and 1..8 disjoint workers (official Crew persona lanes or one-off session personas).
 * - Coordinator never takes a slice or edits worker files.
 * - Deterministic path normalization & ASCII case-insensitive overlap rejection for writers.
 * - Read-only verifiers grouped 1 per 4 producing slices of the same checker handle (loading real installed checker skill).
 * - Closed-marker `.crew/flashmob/<name>/board.md` codec (idempotent replay, conflict & gap rejection).
 * - Antigravity 1x spawn mapping (`self` for writers, `research` for readers; never custom agents), Codex mapping (`worker` / `explorer`), and Grok mapping (`general-purpose` / `explore`).
 */

const path = require('node:path');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  isPathInsideDir,
  resolveCrewConfigDir,
} = require('./fs-safe');
const BOARD_OPEN_PREFIX = '<!-- crew-board:v1 flashmob=';
const BOARD_CLOSE = '<!-- /crew-board -->';
const {
  VALID_PROMPT_WEIGHTS: COMPILER_PROMPT_WEIGHTS,
  VALID_PROMPT_STYLES: COMPILER_PROMPT_STYLES,
  VALID_BOARD_CEREMONIES: COMPILER_BOARD_CEREMONIES,
  PERSONA_PROMPT_SPECS,
  PERSONA_ALIASES,
  compilePersonaPrompt,
  compileCustomPersonaPrompt,
} = require('./prompt-compiler');

let _domainForgeMod = null;
function getDomainForge() {
  if (!_domainForgeMod) {
    _domainForgeMod = require('./domain-forge');
  }
  return _domainForgeMod;
}

function canCompilePersonaId(rawPersona) {
  if (typeof rawPersona !== 'string' || !rawPersona.trim()) return false;
  let norm = rawPersona.trim().toLowerCase();
  if (norm.startsWith('@') || norm.startsWith('/')) norm = norm.slice(1);
  return (
    Object.prototype.hasOwnProperty.call(PERSONA_PROMPT_SPECS, norm) ||
    Object.prototype.hasOwnProperty.call(PERSONA_ALIASES, norm)
  );
}
const SESSION_VERSION = '0.0.0-session';
const MAX_SLICES = 8;
const MAX_FORGED_SLICES_PER_PLAN = 4;
const SUPPORTS_FORGE_PLAN_OPTIONS = true;
const MAX_SCALED_SLICES = 32;
const MAX_ACTIVE_CONCURRENCY = 16; // Mirrors Crew/crates/crew-core/src/orchestrator.rs::MAX_CONCURRENT_SLICE_WORKERS
const DEFAULT_PULL_QUEUE_CONCURRENCY = 6;
const MAX_OWNS = 32;
const MAX_TEXT = 500;
const MAX_PATH = 200;
const MAX_SKILL_PATH = 1024;
const MAX_POSTS = 200;
const MAX_SCALED_POSTS = 600;
const VERIFIER_GROUP = 4;

const CREW_SITE_URL = 'https://thecrewis.here';
const CREW_STAMP_IMAGE_URL = `${CREW_SITE_URL}/assets/crew/built-with-crew.svg`;
const BUILT_WITH_CREW_BADGE_MD = `[![Built with The Crew](${CREW_STAMP_IMAGE_URL})](${CREW_SITE_URL})`;

const VALID_HOSTS = new Set([
  'antigravity',
  'claude',
  'codex',
  'cursor',
  'grok',
  'gemini',
  'copilot',
  'pi',
  'opencode',
  'crew',
]);

const OFFICIAL_HANDLES = Object.freeze({
  headhoncho: 'HeadHoncho',
  rainmaker: 'RainMaker',
  propellerhead: 'PropellerHead',
  neckbeard: 'NeckBeard',
  hipster: 'Hipster',
  edgelord: 'EdgeLord',
  infrasmith: 'InfraSmith',
  storyteller: 'StoryTeller',
  cloutchaser: 'CloutChaser',
  redline: 'RedLine',
  measureup: 'MeasureUp',
  userchamp: 'UserChamp',
  dealmaker: 'DealMaker',
  pacemaker: 'PaceMaker',
  tinfoil: 'TinFoil',
  cipherpunk: 'CipherPunk',
});

const LANE_SPECS = Object.freeze({
  value: { persona: 'rainmaker', skill: 'rainmaker', role: 'value', writesAllowed: false, codeWritesAllowed: false, needsCheck: false },
  decompose: { persona: 'propellerhead', skill: 'propellerhead', role: 'decompose', writesAllowed: true, codeWritesAllowed: true, needsCheck: true },
  implement: { persona: 'neckbeard', skill: 'neckbeard', role: 'implement', writesAllowed: true, codeWritesAllowed: true, needsCheck: true },
  experience: { persona: 'hipster', skill: 'hipster', role: 'experience', writesAllowed: true, codeWritesAllowed: true, needsCheck: true },
  audit: { persona: 'edgelord', skill: 'edgelord-redteam', role: 'audit', writesAllowed: false, codeWritesAllowed: false, needsCheck: false },
  infra: { persona: 'infrasmith', skill: 'infrasmith', role: 'implement', writesAllowed: true, codeWritesAllowed: true, needsCheck: true },
  policy: { persona: 'redline', skill: 'redline-review', role: 'audit', writesAllowed: false, codeWritesAllowed: false, needsCheck: false },
  support: { persona: 'userchamp', skill: 'userchamp', role: 'support', writesAllowed: true, codeWritesAllowed: false, needsCheck: true },
  narrative: { persona: 'storyteller', skill: 'storyteller', role: 'narrative', writesAllowed: true, codeWritesAllowed: false, needsCheck: true },
  growth: { persona: 'cloutchaser', skill: 'cloutchaser', role: 'growth', writesAllowed: true, codeWritesAllowed: false, needsCheck: true },
  metrics: { persona: 'measureup', skill: 'measureup', role: 'metrics', writesAllowed: true, codeWritesAllowed: false, needsCheck: true },
  sales: { persona: 'dealmaker', skill: 'dealmaker', role: 'sales', writesAllowed: true, codeWritesAllowed: false, needsCheck: true },
  progress: { persona: 'pacemaker', skill: 'pacemaker', role: 'progress', writesAllowed: true, codeWritesAllowed: false, needsCheck: true },
  appsec: { persona: 'tinfoil', skill: 'tinfoil-audit', role: 'audit', writesAllowed: false, codeWritesAllowed: false, needsCheck: false },
  crypto: { persona: 'cipherpunk', skill: 'cipherpunk', role: 'crypto', writesAllowed: true, codeWritesAllowed: true, needsCheck: true },
});

// `handle` is the stable board/verifier handle (reserved prefix);
// `skill` is the real installed `skills/<skill>/SKILL.md` directory on disk.
const CHECKERS = Object.freeze([
  { persona: 'propellerhead', handle: 'propellerhead-postmortem', skill: 'propellerhead-postmortem', role: 'audit' },
  { persona: 'neckbeard', handle: 'neckbeard-reviewer', skill: 'neckbeard-review', role: 'review' },
  { persona: 'hipster', handle: 'hipster-verifier', skill: 'hipster-verify', role: 'verify' },
  { persona: 'edgelord', handle: 'edgelord-redteam', skill: 'edgelord-redteam', role: 'audit' },
  { persona: 'infrasmith', handle: 'infrasmith-auditor', skill: 'infrasmith', role: 'audit' },
  { persona: 'redline', handle: 'redline-auditor', skill: 'redline-review', role: 'audit' },
  { persona: 'userchamp', handle: 'userchamp-triage', skill: 'userchamp-triage', role: 'triage' },
  { persona: 'storyteller', handle: 'storyteller-auditor', skill: 'storyteller', role: 'audit' },
  { persona: 'cloutchaser', handle: 'cloutchaser-reviewer', skill: 'cloutchaser', role: 'review' },
  { persona: 'measureup', handle: 'measureup-auditor', skill: 'measureup', role: 'audit' },
  { persona: 'dealmaker', handle: 'dealmaker-reviewer', skill: 'dealmaker', role: 'review' },
  { persona: 'pacemaker', handle: 'pacemaker-auditor', skill: 'pacemaker-audit', role: 'audit' },
  { persona: 'tinfoil', handle: 'tinfoil-auditor', skill: 'tinfoil-audit', role: 'audit' },
  { persona: 'cipherpunk', handle: 'cipherpunk-verifier', skill: 'cipherpunk-verify', role: 'verify' },
]);

const RESERVED_HANDLES = new Set(['all', 'coordinator', 'monitor', 'verifier']);
const VALID_SESSION_ROLES = new Set(['implement', 'review', 'audit', 'value', 'decompose']);
const READ_ONLY_FENCE_PERSONAS = Object.freeze(new Set(['tinfoil']));
const NON_CODE_ONLY_PERSONAS = Object.freeze(
  new Set(['userchamp', 'storyteller', 'cloutchaser', 'measureup', 'dealmaker', 'pacemaker'])
);
const NON_CODE_DOC_EXTENSIONS = Object.freeze(
  new Set(['.md', '.mdx', '.txt', '.rst', '.adoc', '.csv', '.tsv', '.svg', '.png', '.jpg', '.jpeg', '.webp', '.gif', '.pdf', '.ics'])
);
const SOURCE_CODE_EXTENSIONS = Object.freeze(
  new Set([
    '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
    '.py', '.pyi', '.rb', '.go', '.rs', '.java', '.kt', '.kts', '.scala',
    '.cs', '.fs', '.cpp', '.cc', '.cxx', '.c', '.h', '.hpp',
    '.swift', '.m', '.mm', '.php', '.sql', '.prisma', '.graphql', '.gql', '.proto',
    '.vue', '.svelte', '.astro', '.css', '.scss', '.sass', '.less',
    '.sh', '.bash', '.zsh', '.ps1', '.tf', '.tfvars', '.hcl', '.dockerfile',
    '.wasm', '.zig', '.ex', '.exs', '.erl', '.lua', '.dart', '.sol',
  ])
);
const SOURCE_CODE_FILENAMES = Object.freeze(
  new Set([
    'dockerfile', 'makefile', 'gnumakefile', 'package.json', 'package-lock.json',
    'pnpm-lock.yaml', 'yarn.lock', 'tsconfig.json', 'jsconfig.json',
    'cargo.toml', 'cargo.lock', 'go.mod', 'go.sum', 'pyproject.toml',
    'requirements.txt', 'setup.py', 'gemfile', 'pom.xml', 'build.gradle',
    'build.gradle.kts', 'cmakelists.txt', 'composer.json', 'pubspec.yaml', 'mix.exs',
  ])
);
const SOURCE_CODE_DIRS = Object.freeze(
  new Set([
    'src', 'app', 'lib', 'server', 'api', 'client', 'frontend', 'backend',
    'components', 'pages', 'routes', 'services', 'controllers', 'models',
    'middleware', 'packages', 'cmd', 'internal', 'pkg', 'db', 'migrations',
    'prisma', 'scripts', 'bin', 'hooks', 'tests', 'test', '__tests__',
  ])
);

const ALLOWED_REQUEST_KEYS = new Set(['name', 'host', 'slices']);
/**
 * Canonical `planFlashmob(request, options)` option keys (mirror 1-to-1 in
 * `Crew/crates/crew-core/src/flashmob.rs::FlashmobPlanOptions`):
 * - `topology`: `'single-freehand' | 'flashmob-lean' | 'crew-rainmaker-gated' | 'funnel'`
 * - `ztcpMode`: `'wave-only' | 'pack-only' | 'gate-only' | 'pack-and-gate' | 'gate-and-autofix' | 'pack-gate-autofix'`
 * - `attachHipsterVerifier`: `boolean` — explicitly stage `hipster-verifier` on UI workloads
 * - `enableWcagPreCheck`: `boolean` — include `$0` computed WCAG 2.1 AA pre-check directive on UI gates
 * - `contextPackResolver`: `(sliceHandle, owns) => string | object | null` — pure ZTCP slice pack provider
 * - `maxAddedLines`: `number` — optional `--max-added-lines` budget forwarded to `crew-flashmob gate`
 * - `maxChangedFiles`: `number` — optional `--max-files` budget forwarded to `crew-flashmob gate`
 */
const ALLOWED_PLAN_OPTION_KEYS = new Set([
  'skillPaths',
  'pluginDirs',
  'coordinatorPersonas',
  'hasWebUi',
  'attachHipsterVerifier',
  'enableWcagPreCheck',
  'topology',
  'ztcpMode',
  'contextPackResolver',
  'maxAddedLines',
  'maxChangedFiles',
  'userStyleResolver',
  'lessonsResolver',
  'microSparkResolver',
  'maxTurns',
  'promptWeight',
  'promptStyle',
  'boardCeremony',
  'customGuidance',
  'hostCapabilities',
  'effectiveConfig',
  'includeExecutionPolicy',
  'schedulingMode',
  'activeConcurrency',
  'maxSlices',
  'forgeMode',
  'customAgents',
  'cwd',
  'configDir',
  'env',
]);
const VALID_SCHEDULING_MODES = Object.freeze(new Set(['lockstep', 'pull-queue', 'auto']));
const VALID_PLAN_FORGE_MODES = Object.freeze(new Set(['confirm', 'auto', 'off']));
const VALID_PLAN_PROMPT_WEIGHTS = Object.freeze(new Set(['auto', ...COMPILER_PROMPT_WEIGHTS]));
const VALID_PLAN_PROMPT_STYLES = Object.freeze(new Set(['auto', ...COMPILER_PROMPT_STYLES]));
const VALID_PLAN_BOARD_CEREMONIES = Object.freeze(new Set(COMPILER_BOARD_CEREMONIES));
const VALID_PLAN_TOPOLOGIES = Object.freeze(
  new Set(['single-freehand', 'flashmob-lean', 'crew-rainmaker-gated', 'funnel'])
);
const VALID_ZTCP_MODES = Object.freeze(
  new Set([
    'wave-only',
    'pack-only',
    'gate-only',
    'pack-and-gate',
    'gate-and-autofix',
    'pack-gate-autofix',
  ])
);
const UI_OWNED_EXTENSIONS = Object.freeze(
  new Set(['.html', '.htm', '.css', '.scss', '.sass', '.less', '.jsx', '.tsx', '.vue', '.svelte'])
);
// Mirrors `lib/roster.js::PERSONA_PIPELINE_PRIORITY` (zero-dependency 1-to-1 parity with `crew-core::flashmob`).
const FLASHMOB_PIPELINE_PRIORITY = Object.freeze({
  headhoncho: 10,
  rainmaker: 20,
  propellerhead: 30,
  neckbeard: 40,
  hipster: 50,
  edgelord: 60,
  infrasmith: 70,
  storyteller: 80,
  cloutchaser: 90,
  userchamp: 100,
  redline: 110,
  measureup: 120,
  pacemaker: 125,
  dealmaker: 130,
  flashmob: 200,
  tinfoil: 200,
  cipherpunk: 210,
});
const MAX_PLAN_TURN_CAP = 500;
const GREENFIELD_SLICE_CUES = Object.freeze([
  'web application',
  'web app',
  'webapp',
  'full-stack',
  'full stack',
  'fullstack',
  'from scratch',
  'entire app',
  'entire application',
  'greenfield',
  'saas',
  'dashboard',
  'desktop app',
  'mobile app',
]);
const ALLOWED_SLICE_KEYS = new Set(['id', 'lane', 'persona', 'summary', 'owns', 'writes', 'doneWhen']);
const ALLOWED_SESSION_KEYS = new Set(['id', 'name', 'basis', 'role']);
const ALLOWED_FORGED_PERSONA_KEYS = new Set([
  'schema',
  'id',
  'name',
  'handle',
  'code',
  'agentPath',
  'path',
  'domain',
  'archetype',
  'priority',
  'writesAllowed',
  'writes_allowed',
  'verifiedBy',
  'verified_by',
  'toolingNeed',
  'tooling_need',
  'skills',
  'toolGaps',
  'tool_gaps',
  'disable-model-invocation',
  'disableModelInvocation',
  'origin',
  'microsparkLens',
  'microspark_lens',
  'anchorFocus',
  'anchor_focus',
  'frameworks',
  'invariants',
  'antiPatterns',
  'toolingStrategy',
  'contentHash',
  'content_hash',
  'updatedAtUtc',
  'updated_at_utc',
  'scope',
  'isUserModified',
  'role',
]);
const FORGED_SIGNAL_KEYS = new Set([
  'schema',
  'handle',
  'code',
  'agentPath',
  'path',
  'domain',
  'archetype',
  'priority',
  'writesAllowed',
  'writes_allowed',
  'verifiedBy',
  'verified_by',
  'toolingNeed',
  'tooling_need',
  'skills',
  'toolGaps',
  'tool_gaps',
  'microsparkLens',
  'microspark_lens',
  'anchorFocus',
  'anchor_focus',
  'frameworks',
  'invariants',
  'antiPatterns',
  'toolingStrategy',
]);

class FlashmobError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'FlashmobError';
    this.code = code;
    this.details = details;
  }
}

function assertOnlyKeys(obj, allowed, label) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new FlashmobError('InvalidShape', `${label} must be an object`);
  }
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new FlashmobError('UnknownField', `unknown field '${key}' in ${label}`, { field: key });
    }
  }
}

function checkerFor(persona) {
  return CHECKERS.find((c) => c.persona === persona) || null;
}

function officialHandle(id) {
  return Object.prototype.hasOwnProperty.call(OFFICIAL_HANDLES, id) ? OFFICIAL_HANDLES[id] : null;
}

function workerBasis(id) {
  return typeof id === 'string' && officialHandle(id) !== null && id !== 'headhoncho';
}

function slugOk(value) {
  if (typeof value !== 'string' || value.length < 2 || value.length > 48) return false;
  return /^[a-z][a-z0-9-]*[a-z0-9]$/.test(value);
}

function isReserved(id) {
  if (RESERVED_HANDLES.has(id) || id.startsWith('verifier-')) return true;
  return CHECKERS.some((c) => id === c.handle || id.startsWith(`${c.handle}-`));
}

function displayNameOk(raw) {
  if (typeof raw !== 'string') return false;
  const name = raw.trim();
  if (!name || name.length > 64 || name.includes('  ')) return false;
  return /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(name);
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function oneLine(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || [...text].length > MAX_TEXT || hasControlChars(text) || text.includes('<!--')) {
    return null;
  }
  return text;
}

function normalizePath(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text || text.length > MAX_PATH || hasControlChars(text)) return null;
  if (text.startsWith('/') || text.startsWith('\\') || text.includes('\\') || text.includes(':')) {
    return null;
  }
  const parts = [];
  for (const part of text.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..' || part.includes('*') || part.includes('?')) return null;
    if (!/^[A-Za-z0-9._\-+@ ]+$/.test(part)) return null;
    if (part.startsWith(' ') || part.endsWith(' ')) return null;
    parts.push(part);
  }
  if (parts.length === 0) return null;
  return parts.join('/');
}

function pathsConflict(left, right) {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function isSourceCodePath(normPath) {
  if (typeof normPath !== 'string' || !normPath) return false;
  const lower = normPath.toLowerCase();
  const parts = lower.split('/').filter(Boolean);
  if (parts.length === 0) return false;
  const base = parts[parts.length - 1];
  const dotIdx = base.lastIndexOf('.');
  const ext = dotIdx > 0 ? base.slice(dotIdx) : '';

  if (ext && NON_CODE_DOC_EXTENSIONS.has(ext)) return false;
  if (SOURCE_CODE_FILENAMES.has(base)) return true;
  if (ext && SOURCE_CODE_EXTENSIONS.has(ext)) return true;
  if (ext === '.html' || ext === '.htm') {
    return parts.some((seg) => SOURCE_CODE_DIRS.has(seg));
  }
  if (
    base.startsWith('next.config.') ||
    base.startsWith('vite.config.') ||
    base.startsWith('webpack.config.') ||
    base.startsWith('eslint.config.') ||
    base.startsWith('tailwind.config.')
  ) {
    return true;
  }
  if (!ext && parts.some((seg) => SOURCE_CODE_DIRS.has(seg))) return true;
  return false;
}

function isUiOwnedPath(normPath) {
  if (typeof normPath !== 'string' || !normPath) return false;
  const lower = normPath.toLowerCase();
  const base = lower.split('/').pop() || '';
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0) return false;
  return UI_OWNED_EXTENSIONS.has(base.slice(dotIdx));
}

function workerStageSortTuple(slice, originalIndex) {
  // Value (RainMaker: 20) & Decompose (PropellerHead: 30 / forged strategist: 25) lead;
  // builders (!judges, 40+) run next; read-only judging worker slices (EdgeLord: 60+, forged verifier: 60+) never precede builders.
  if (slice.forged) {
    const prio = Number.isInteger(slice.priority) ? slice.priority : 150;
    if (slice.judges || slice.archetype === 'verifier') {
      return [3, Math.max(60, prio), originalIndex];
    }
    if (slice.archetype === 'strategist') {
      return [prio < 30 ? 0 : 1, prio, originalIndex];
    }
    return [2, prio, originalIndex];
  }
  if (slice.basis === 'rainmaker') return [0, FLASHMOB_PIPELINE_PRIORITY.rainmaker, originalIndex];
  if (slice.basis === 'propellerhead' && slice.role === 'decompose') {
    return [1, FLASHMOB_PIPELINE_PRIORITY.propellerhead, originalIndex];
  }
  if (!slice.judges) {
    return [2, FLASHMOB_PIPELINE_PRIORITY[slice.basis] || 150, originalIndex];
  }
  return [3, FLASHMOB_PIPELINE_PRIORITY[slice.basis] || 200, originalIndex];
}

function recommendEngineeringLaneForCodePath(normPath) {
  const lower = String(normPath || '').toLowerCase();
  if (
    lower.endsWith('.tsx') ||
    lower.endsWith('.jsx') ||
    lower.endsWith('.vue') ||
    lower.endsWith('.svelte') ||
    lower.endsWith('.astro') ||
    lower.endsWith('.css') ||
    lower.endsWith('.scss') ||
    lower.endsWith('.html') ||
    lower.includes('/components/') ||
    lower.includes('/pages/') ||
    lower.includes('/ui/') ||
    lower.startsWith('components/') ||
    lower.startsWith('pages/')
  ) {
    return 'experience (Hipster)';
  }
  if (
    lower.endsWith('.tf') ||
    lower.endsWith('.tfvars') ||
    lower.endsWith('.hcl') ||
    lower.endsWith('.sh') ||
    lower.includes('dockerfile') ||
    lower.startsWith('.github/workflows/')
  ) {
    return 'infra (InfraSmith)';
  }
  if (
    lower.includes('/crypto/') ||
    lower.includes('/jwt') ||
    lower.includes('/tls') ||
    lower.includes('/kms')
  ) {
    return 'crypto (CipherPunk)';
  }
  return 'implement (NeckBeard)';
}

function listOrNone(items) {
  return items.length === 0 ? 'none' : items.join(', ');
}

function englishList(items) {
  if (items.length === 0) return 'none';
  if (items.length === 1) return items[0];
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

function spawnFor(host, writes, ephemeral) {
  if (host === 'antigravity') {
    return writes ? 'self' : 'research';
  }
  if (host === 'codex') {
    return writes ? 'worker' : 'explorer';
  }
  if (host === 'grok') {
    return writes ? 'general-purpose' : 'explore';
  }
  return ephemeral ? 'self' : 'persona-skill';
}

function hostRule(host, separateWorkingCopies) {
  const copies = separateWorkingCopies
    ? ' More than one worker may change files, so give each writer its own working copy and land the changes before removing that copy.'
    : '';
  if (host === 'antigravity') {
    return `On Antigravity, start a worker that may change files with the built-in self helper, and a worker that must not change files with the built-in research helper. Load the named persona skill into that helper. Do not create a custom agent.${copies}`;
  }
  if (host === 'claude') {
    return `On Claude Code, spawn each worker as a subagent scoped to its activePersonas/pluginDirs (--setting-sources "" --strict-mcp-config --plugin-dir <dir>) and instruct it to read its installed persona SKILL.md directly with the file Read tool (using skillPath when resolved; do NOT invoke the Skill tool on standby skills). A session persona is not installed: read its basis SKILL.md directly and include the session card.${copies}`;
  }
  if (host === 'codex') {
    return `On Codex, separate persona, write permission (built-in worker helper for writes vs built-in explorer helper for read-only sandbox), model, and reasoning effort — read-only work (audits, decomposition, verification) can require high reasoning effort and capable models. Give the host structured model/effort choices, alternatives, and reasons, and use fork_turns="none" when specifying explicit models so each worker starts with fresh context containing its persona brief, scope, and acceptance criteria. Schedule within actual host limits (max_concurrent_threads_per_session, max_depth = 1); the coordinator owns all dispatch and verification. Load the named persona skill into that helper; for a session persona, load its basis skill and include the session card.${copies}`;
  }
  if (host === 'grok') {
    return `On Grok, start a worker that may change files with the built-in general-purpose subagent, and a read-only worker or verifier with the built-in explore subagent (read-only, no shell, no edits; max_depth = 1, max_concurrent <= 4). Load the named persona skill into that subagent; for a session persona, load its basis skill and include the session card.${copies}`;
  }
  if (host === 'crew') {
    return `In Crew, start each official worker on the named persona. A session persona uses its basis persona plus the session card, and it is not installed.${copies}`;
  }
  return `Start each official worker through that persona's installed skill. A session persona is not installed: load its basis skill and include the session card.${copies}`;
}

function buildSessionCard(name, basis, role, owns, mustNotTouch, doneWhen) {
  const basisName = officialHandle(basis) || basis;
  return (
    `# ${name} (session persona)\n` +
    `Basis: ${basisName} (${role})\n` +
    `Owns: ${listOrNone(owns)}\n` +
    `Must not touch: ${listOrNone(mustNotTouch)}\n` +
    `Done when: ${doneWhen}\n` +
    `This card lasts for this flashmob only. Do not write it into a persona repo or the registry.\n`
  );
}

function normalizePersonaMountId(raw) {
  if (typeof raw !== 'string') return null;
  const val = raw.trim().toLowerCase();
  if (!val) return null;
  if (val === 'flashmob' || val === 'crew-flashmob' || val === 'coordinator') {
    return 'flashmob';
  }
  if (!slugOk(val)) return null;
  return val;
}

function filterScopedPersonas(
  personas,
  { writes = false, hasWebUi = undefined, allowReadOnlyFence = false } = {}
) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(personas) ? personas : []) {
    const id = normalizePersonaMountId(raw);
    if (!id || seen.has(id)) continue;
    if (READ_ONLY_FENCE_PERSONAS.has(id) && (writes || !allowReadOnlyFence)) {
      continue;
    }
    if (hasWebUi === false && id === 'hipster') {
      continue;
    }
    seen.add(id);
    out.push(id);
  }
  return out;
}

function validateSafeResolvedPath(rawVal, label, meta = {}) {
  if (rawVal === undefined || rawVal === null || rawVal === '') return null;
  if (typeof rawVal !== 'string') {
    throw new FlashmobError('InvalidShape', `${label} must be a string`, meta);
  }
  const trimmed = rawVal.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_SKILL_PATH || hasControlChars(trimmed) || trimmed.includes('<!--')) {
    throw new FlashmobError('BadPath', `${label} contains invalid characters or is too long`, meta);
  }
  return trimmed;
}

function normalizePlanOptions(options) {
  if (options === undefined || options === null) {
    return {
      skillPaths: null,
      pluginDirs: null,
      coordinatorPersonas: null,
      hasWebUi: undefined,
      attachHipsterVerifier: undefined,
      enableWcagPreCheck: undefined,
      topology: null,
      ztcpMode: null,
      contextPackResolver: null,
      maxAddedLines: null,
      maxChangedFiles: null,
      userStyleResolver: null,
      lessonsResolver: null,
      microSparkResolver: null,
      maxTurns: null,
      promptWeight: null,
      promptStyle: null,
      boardCeremony: null,
      customGuidance: '',
      hostCapabilities: null,
      effectiveConfig: null,
      includeExecutionPolicy: false,
      schedulingMode: null,
      activeConcurrency: null,
      maxSlices: null,
      forgeMode: null,
      customAgents: null,
      cwd: null,
      configDir: null,
      env: null,
    };
  }
  assertOnlyKeys(options, ALLOWED_PLAN_OPTION_KEYS, 'flashmob options');
  const rawMap = options.skillPaths;
  if (
    rawMap !== undefined &&
    rawMap !== null &&
    !(rawMap instanceof Map) &&
    (typeof rawMap !== 'object' || Array.isArray(rawMap))
  ) {
    throw new FlashmobError('InvalidShape', 'flashmob options.skillPaths must be an object');
  }
  const rawPluginDirs = options.pluginDirs;
  if (
    rawPluginDirs !== undefined &&
    rawPluginDirs !== null &&
    !(rawPluginDirs instanceof Map) &&
    (typeof rawPluginDirs !== 'object' || Array.isArray(rawPluginDirs))
  ) {
    throw new FlashmobError('InvalidShape', 'flashmob options.pluginDirs must be an object');
  }
  let coordinatorPersonas = null;
  if (options.coordinatorPersonas !== undefined && options.coordinatorPersonas !== null) {
    if (!Array.isArray(options.coordinatorPersonas)) {
      throw new FlashmobError('InvalidShape', 'flashmob options.coordinatorPersonas must be an array');
    }
    coordinatorPersonas = [];
    for (const p of options.coordinatorPersonas) {
      const id = normalizePersonaMountId(p);
      if (!id) {
        throw new FlashmobError('InvalidShape', `invalid coordinatorPersona '${String(p)}'`);
      }
      if (!coordinatorPersonas.includes(id)) coordinatorPersonas.push(id);
    }
  }
  let hasWebUi = undefined;
  if (options.hasWebUi !== undefined && options.hasWebUi !== null) {
    if (typeof options.hasWebUi !== 'boolean') {
      throw new FlashmobError('InvalidShape', 'flashmob options.hasWebUi must be a boolean');
    }
    hasWebUi = options.hasWebUi;
  }
  let attachHipsterVerifier = undefined;
  if (options.attachHipsterVerifier !== undefined && options.attachHipsterVerifier !== null) {
    if (typeof options.attachHipsterVerifier !== 'boolean') {
      throw new FlashmobError('InvalidShape', 'flashmob options.attachHipsterVerifier must be a boolean');
    }
    attachHipsterVerifier = options.attachHipsterVerifier;
  }
  let enableWcagPreCheck = undefined;
  if (options.enableWcagPreCheck !== undefined && options.enableWcagPreCheck !== null) {
    if (typeof options.enableWcagPreCheck !== 'boolean') {
      throw new FlashmobError('InvalidShape', 'flashmob options.enableWcagPreCheck must be a boolean');
    }
    enableWcagPreCheck = options.enableWcagPreCheck;
  }
  let topology = null;
  if (options.topology !== undefined && options.topology !== null && options.topology !== '') {
    if (typeof options.topology !== 'string' || !VALID_PLAN_TOPOLOGIES.has(options.topology.trim())) {
      throw new FlashmobError(
        'InvalidShape',
        `flashmob options.topology must be one of: ${[...VALID_PLAN_TOPOLOGIES].join(', ')}`
      );
    }
    topology = options.topology.trim();
  }
  let ztcpMode = null;
  if (options.ztcpMode !== undefined && options.ztcpMode !== null && options.ztcpMode !== '') {
    if (typeof options.ztcpMode !== 'string' || !VALID_ZTCP_MODES.has(options.ztcpMode.trim())) {
      throw new FlashmobError(
        'InvalidShape',
        `flashmob options.ztcpMode must be one of: ${[...VALID_ZTCP_MODES].join(', ')}`
      );
    }
    ztcpMode = options.ztcpMode.trim();
  }
  let contextPackResolver = null;
  if (options.contextPackResolver !== undefined && options.contextPackResolver !== null) {
    if (typeof options.contextPackResolver !== 'function') {
      throw new FlashmobError('InvalidShape', 'flashmob options.contextPackResolver must be a function');
    }
    contextPackResolver = options.contextPackResolver;
  }
  let maxAddedLines = null;
  if (options.maxAddedLines !== undefined && options.maxAddedLines !== null) {
    if (!Number.isInteger(options.maxAddedLines) || options.maxAddedLines < 1 || options.maxAddedLines > 1000000) {
      throw new FlashmobError('InvalidShape', 'flashmob options.maxAddedLines must be a positive integer');
    }
    maxAddedLines = options.maxAddedLines;
  }
  let maxChangedFiles = null;
  if (options.maxChangedFiles !== undefined && options.maxChangedFiles !== null) {
    if (!Number.isInteger(options.maxChangedFiles) || options.maxChangedFiles < 1 || options.maxChangedFiles > 100000) {
      throw new FlashmobError('InvalidShape', 'flashmob options.maxChangedFiles must be a positive integer');
    }
    maxChangedFiles = options.maxChangedFiles;
  }
  let userStyleResolver = null;
  if (options.userStyleResolver !== undefined && options.userStyleResolver !== null) {
    if (typeof options.userStyleResolver !== 'function') {
      throw new FlashmobError('InvalidShape', 'flashmob options.userStyleResolver must be a function');
    }
    userStyleResolver = options.userStyleResolver;
  }
  let lessonsResolver = null;
  if (options.lessonsResolver !== undefined && options.lessonsResolver !== null) {
    if (typeof options.lessonsResolver !== 'function') {
      throw new FlashmobError('InvalidShape', 'flashmob options.lessonsResolver must be a function');
    }
    lessonsResolver = options.lessonsResolver;
  }

  let microSparkResolver = null;
  if (options.microSparkResolver !== undefined && options.microSparkResolver !== null) {
    if (typeof options.microSparkResolver !== 'function') {
      throw new FlashmobError('InvalidShape', 'flashmob options.microSparkResolver must be a function');
    }
    microSparkResolver = options.microSparkResolver;
  }
  let maxTurns = null;
  if (options.maxTurns !== undefined && options.maxTurns !== null) {
    if (!Number.isInteger(options.maxTurns) || options.maxTurns < 10 || options.maxTurns > MAX_PLAN_TURN_CAP) {
      throw new FlashmobError(
        'InvalidShape',
        `flashmob options.maxTurns must be an integer between 10 and ${MAX_PLAN_TURN_CAP}`
      );
    }
    maxTurns = options.maxTurns;
  }
  let promptWeight = null;
  if (options.promptWeight !== undefined && options.promptWeight !== null && options.promptWeight !== '') {
    if (typeof options.promptWeight !== 'string') {
      throw new FlashmobError('InvalidShape', 'flashmob options.promptWeight must be a string');
    }
    const normPw = options.promptWeight.trim().toLowerCase();
    if (!VALID_PLAN_PROMPT_WEIGHTS.has(normPw)) {
      throw new FlashmobError(
        'InvalidShape',
        `flashmob options.promptWeight must be one of: ${[...VALID_PLAN_PROMPT_WEIGHTS].join(', ')}`
      );
    }
    promptWeight = normPw;
  }
  let promptStyle = null;
  if (options.promptStyle !== undefined && options.promptStyle !== null && options.promptStyle !== '') {
    if (typeof options.promptStyle !== 'string') {
      throw new FlashmobError('InvalidShape', 'flashmob options.promptStyle must be a string');
    }
    const normPs = options.promptStyle.trim().toLowerCase();
    if (!VALID_PLAN_PROMPT_STYLES.has(normPs)) {
      throw new FlashmobError(
        'InvalidShape',
        `flashmob options.promptStyle must be one of: ${[...VALID_PLAN_PROMPT_STYLES].join(', ')}`
      );
    }
    promptStyle = normPs;
  }
  let boardCeremony = null;
  if (options.boardCeremony !== undefined && options.boardCeremony !== null && options.boardCeremony !== '') {
    if (typeof options.boardCeremony !== 'string') {
      throw new FlashmobError('InvalidShape', 'flashmob options.boardCeremony must be a string');
    }
    const normBc = options.boardCeremony.trim().toLowerCase();
    if (!VALID_PLAN_BOARD_CEREMONIES.has(normBc)) {
      throw new FlashmobError(
        'InvalidShape',
        `flashmob options.boardCeremony must be one of: ${[...VALID_PLAN_BOARD_CEREMONIES].join(', ')}`
      );
    }
    boardCeremony = normBc;
  }
  let customGuidance = '';
  if (options.customGuidance !== undefined && options.customGuidance !== null && options.customGuidance !== '') {
    if (typeof options.customGuidance !== 'string') {
      throw new FlashmobError('InvalidShape', 'flashmob options.customGuidance must be a string');
    }
    customGuidance = options.customGuidance;
  }
  let schedulingMode = null;
  if (options.schedulingMode !== undefined && options.schedulingMode !== null && options.schedulingMode !== '') {
    if (typeof options.schedulingMode !== 'string') {
      throw new FlashmobError('InvalidShape', 'flashmob options.schedulingMode must be a string');
    }
    const normSm = options.schedulingMode.trim().toLowerCase();
    if (!VALID_SCHEDULING_MODES.has(normSm)) {
      throw new FlashmobError(
        'InvalidShape',
        `flashmob options.schedulingMode must be one of: ${[...VALID_SCHEDULING_MODES].join(', ')}`
      );
    }
    schedulingMode = normSm;
  }
  let activeConcurrency = null;
  if (options.activeConcurrency !== undefined && options.activeConcurrency !== null) {
    if (
      !Number.isInteger(options.activeConcurrency) ||
      options.activeConcurrency < 1 ||
      options.activeConcurrency > MAX_ACTIVE_CONCURRENCY
    ) {
      throw new FlashmobError(
        'InvalidShape',
        `flashmob options.activeConcurrency must be an integer between 1 and ${MAX_ACTIVE_CONCURRENCY}`
      );
    }
    activeConcurrency = options.activeConcurrency;
  }
  let maxSlices = null;
  if (options.maxSlices !== undefined && options.maxSlices !== null) {
    if (!Number.isInteger(options.maxSlices) || options.maxSlices < 1 || options.maxSlices > MAX_SCALED_SLICES) {
      throw new FlashmobError(
        'InvalidShape',
        `flashmob options.maxSlices must be an integer between 1 and ${MAX_SCALED_SLICES}`
      );
    }
    maxSlices = options.maxSlices;
  }
  let forgeMode = null;
  if (options.forgeMode !== undefined && options.forgeMode !== null && options.forgeMode !== '') {
    if (typeof options.forgeMode !== 'string') {
      throw new FlashmobError('InvalidShape', 'flashmob options.forgeMode must be a string');
    }
    const normFm = options.forgeMode.trim().toLowerCase();
    if (!VALID_PLAN_FORGE_MODES.has(normFm)) {
      throw new FlashmobError(
        'InvalidShape',
        `flashmob options.forgeMode must be one of: ${[...VALID_PLAN_FORGE_MODES].join(', ')}`
      );
    }
    forgeMode = normFm;
  }
  let customAgents = null;
  if (options.customAgents !== undefined && options.customAgents !== null) {
    if (!Array.isArray(options.customAgents)) {
      throw new FlashmobError('InvalidShape', 'flashmob options.customAgents must be an array');
    }
    customAgents = options.customAgents;
  }
  let cwd = null;
  if (options.cwd !== undefined && options.cwd !== null && options.cwd !== '') {
    if (typeof options.cwd !== 'string' || hasControlChars(options.cwd) || options.cwd.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('BadPath', 'flashmob options.cwd must be a valid directory path without .. traversal');
    }
    cwd = options.cwd.trim();
  }
  let configDir = null;
  if (options.configDir !== undefined && options.configDir !== null && options.configDir !== '') {
    if (typeof options.configDir !== 'string' || hasControlChars(options.configDir) || options.configDir.trim().split(/[\\/]+/).includes('..')) {
      throw new FlashmobError('BadPath', 'flashmob options.configDir must be a valid directory path without .. traversal');
    }
    configDir = options.configDir.trim();
  }
  const env = options.env && typeof options.env === 'object' && !Array.isArray(options.env) ? options.env : null;
  return {
    skillPaths: rawMap ?? null,
    pluginDirs: rawPluginDirs ?? null,
    coordinatorPersonas,
    hasWebUi,
    attachHipsterVerifier,
    enableWcagPreCheck,
    topology,
    ztcpMode,
    contextPackResolver,
    maxAddedLines,
    maxChangedFiles,
    userStyleResolver,
    lessonsResolver,
    microSparkResolver,
    maxTurns,
    promptWeight,
    promptStyle,
    boardCeremony,
    customGuidance,
    hostCapabilities: options.hostCapabilities && typeof options.hostCapabilities === 'object' ? options.hostCapabilities : null,
    effectiveConfig: options.effectiveConfig && typeof options.effectiveConfig === 'object' ? options.effectiveConfig : null,
    includeExecutionPolicy: Boolean(options.includeExecutionPolicy),
    schedulingMode,
    activeConcurrency,
    maxSlices,
    forgeMode,
    customAgents,
    cwd,
    configDir,
    env,
  };
}

function estimatePlanMemberMaxTurns({ kind, writes, slices, hasWebUi, explicitMaxTurns }) {
  if (Number.isInteger(explicitMaxTurns) && explicitMaxTurns >= 10 && explicitMaxTurns <= MAX_PLAN_TURN_CAP) {
    return explicitMaxTurns;
  }
  const allSlices = Array.isArray(slices) ? slices : [];
  const sliceCount = allSlices.length;
  const writerCount = allSlices.filter((s) => s && s.writes).length;
  const totalOwns = allSlices.reduce((acc, s) => acc + (Array.isArray(s && s.owns) ? s.owns.length : 0), 0);
  const combinedText = allSlices.map((s) => `${s && s.summary ? s.summary : ''} ${s && s.doneWhen ? s.doneWhen : ''}`).join(' ').toLowerCase();
  const isGreenfield = GREENFIELD_SLICE_CUES.some((cue) => combinedText.includes(cue));
  const multiSurface = Boolean(hasWebUi) && (writerCount >= 2 || sliceCount >= 3);

  let tier = 'small';
  if ((isGreenfield && (multiSurface || sliceCount >= 4 || totalOwns >= 6)) || sliceCount >= 5 || totalOwns >= 8) {
    tier = 'large';
  } else if (isGreenfield || multiSurface || sliceCount >= 3 || totalOwns >= 4) {
    tier = 'medium';
  }

  if (kind === 'verifier') {
    return tier === 'large' ? 105 : tier === 'medium' ? 75 : 50;
  }
  if (writes) {
    return tier === 'large' ? 230 : tier === 'medium' ? 160 : 100;
  }
  return tier === 'large' ? 170 : tier === 'medium' ? 115 : 75;
}

function lookupSkillPath(skillPaths, skill) {
  if (!skillPaths || typeof skill !== 'string' || !skill) return null;
  let rawVal;
  if (skillPaths instanceof Map) {
    rawVal = skillPaths.get(skill);
  } else if (Object.prototype.hasOwnProperty.call(skillPaths, skill)) {
    rawVal = skillPaths[skill];
  }
  return validateSafeResolvedPath(rawVal, `skillPath for '${skill}'`, { skill });
}

function lookupPluginDir(pluginDirs, personaId) {
  if (!pluginDirs || typeof personaId !== 'string' || !personaId) return null;
  const keys = personaId === 'flashmob' ? ['flashmob', 'crew-flashmob'] : [personaId];
  for (const key of keys) {
    let rawVal;
    if (pluginDirs instanceof Map) {
      rawVal = pluginDirs.get(key);
    } else if (Object.prototype.hasOwnProperty.call(pluginDirs, key)) {
      rawVal = pluginDirs[key];
    }
    if (rawVal !== undefined && rawVal !== null && rawVal !== '') {
      return validateSafeResolvedPath(rawVal, `pluginDir for '${key}'`, { persona: key });
    }
  }
  return null;
}

function resolvePluginDirsForPersonas(activePersonas, pluginDirs) {
  if (!pluginDirs || !Array.isArray(activePersonas) || activePersonas.length === 0) {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const persona of activePersonas) {
    const dir = lookupPluginDir(pluginDirs, persona);
    if (dir && !seen.has(dir)) {
      seen.add(dir);
      out.push(dir);
    }
  }
  return out;
}

function isForgedSlicePersonaValue(personaVal) {
  if (!personaVal) return false;
  if (typeof personaVal === 'string') return true;
  if (typeof personaVal !== 'object' || Array.isArray(personaVal)) return false;
  if (Object.prototype.hasOwnProperty.call(personaVal, 'basis')) return false;
  for (const key of Object.keys(personaVal)) {
    if (FORGED_SIGNAL_KEYS.has(key)) return true;
  }
  return false;
}

function sliceProducesOutput(slice) {
  if (!slice || typeof slice !== 'object' || Array.isArray(slice)) return false;
  if (typeof slice.lane === 'string' && Object.prototype.hasOwnProperty.call(LANE_SPECS, slice.lane)) {
    return Boolean(LANE_SPECS[slice.lane].needsCheck);
  }
  if (isForgedSlicePersonaValue(slice.persona)) {
    if (typeof slice.persona === 'object') {
      const arch = String(slice.persona.archetype || '').trim().toLowerCase();
      if (arch === 'verifier') return false;
    }
    return slice.writes === true;
  }
  if (slice.persona && typeof slice.persona === 'object') {
    return slice.persona.role === 'implement' || slice.persona.role === 'decompose';
  }
  return false;
}

function requestHasUiWritableProducingSlice(request) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.slices)) return false;
  for (const slice of request.slices) {
    if (!slice || typeof slice !== 'object' || Array.isArray(slice)) continue;
    if (slice.writes !== true) continue;
    if (!sliceProducesOutput(slice) || !Array.isArray(slice.owns)) continue;
    for (const rawPath of slice.owns) {
      const norm = normalizePath(rawPath);
      if (norm && isUiOwnedPath(norm)) return true;
    }
  }
  return false;
}

function requestHasWritableProducingSlice(request) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.slices)) return false;
  for (const slice of request.slices) {
    if (!slice || typeof slice !== 'object' || Array.isArray(slice)) continue;
    if (slice.writes !== true) continue;
    if (sliceProducesOutput(slice)) return true;
  }
  return false;
}

function requestHasProducingSlice(request) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.slices)) return false;
  for (const slice of request.slices) {
    if (sliceProducesOutput(slice)) return true;
  }
  return false;
}

function lookupForgedPersonaForCollect(rawPersona, options, requestName) {
  if (!rawPersona) return null;
  let customList = [];
  if (options && typeof options === 'object') {
    if (Array.isArray(options.customAgents)) {
      customList.push(...options.customAgents);
    }
    if (typeof options.cwd === 'string' && options.cwd.trim()) {
      try {
        const res = getDomainForge().discoverCustomAgents({
          cwd: options.cwd,
          slug: requestName,
          configDir: options.configDir,
          env: options.env,
        });
        const discovered = Array.isArray(res) ? res : (res && Array.isArray(res.agents) ? res.agents : []);
        for (const ag of discovered) {
          if (!customList.some((x) => String(x.id || '').toLowerCase() === String(ag.id || '').toLowerCase())) {
            customList.push(ag);
          }
        }
      } catch (err) {
        if (
          err &&
          (err.code === 'ELOOP' ||
            /symlink|PathEscape|PathTraversal/i.test(`${String(err.code || '')} ${String(err.message || '')}`))
        ) {
          throw err;
        }
      }
    }
  }
  if (typeof rawPersona === 'string') {
    const clean = rawPersona.trim().toLowerCase().replace(/^[@/]+/, '');
    const found =
      customList.find(
        (a) =>
          String(a.id || '').toLowerCase() === clean ||
          String(a.handle || a.name || '').toLowerCase() === clean ||
          String(a.code || '').toLowerCase() === clean
      ) || null;
    return found ? { spec: found, customList } : null;
  }
  if (typeof rawPersona === 'object' && !Array.isArray(rawPersona)) {
    const candidateId = String(rawPersona.id || rawPersona.handle || rawPersona.name || '').trim().toLowerCase();
    const base =
      (candidateId &&
        customList.find(
          (a) =>
            String(a.id || '').toLowerCase() === candidateId ||
            String(a.handle || a.name || '').toLowerCase() === candidateId
        )) ||
      null;
    return { spec: base ? { ...base, ...rawPersona } : rawPersona, customList };
  }
  return null;
}

function resolveBuiltinCheckerForForgedSlice(rawPersona, { slice = null, request = null, options = undefined } = {}) {
  const resolvedInfo = lookupForgedPersonaForCollect(
    rawPersona,
    options,
    request && typeof request.name === 'string' ? request.name : undefined
  );
  if (!resolvedInfo || !resolvedInfo.spec) return null;
  const spec = resolvedInfo.spec;
  const vb = String(spec.verifiedBy ?? spec.verified_by ?? '').trim().toLowerCase().replace(/^[@/]+/, '');
  if (vb) {
    const matched = CHECKERS.find((c) => c.handle === vb || c.persona === vb || c.skill === vb);
    if (matched) return matched;
    return null;
  }
  const arch = String(spec.archetype || '').trim().toLowerCase();
  const tn = String(spec.toolingNeed ?? spec.tooling_need ?? 'optional').trim().toLowerCase();
  const domain = String(spec.domain || '').trim().toLowerCase();
  const ownsCount = slice && Array.isArray(slice.owns) ? slice.owns.length : 1;
  const forgedWritableCount =
    request && Array.isArray(request.slices)
      ? request.slices.filter((s) => s && s.writes === true && isForgedSlicePersonaValue(s.persona)).length
      : 1;
  const multiArtifact = ownsCount > 1 || forgedWritableCount > 1;
  const hasSameDomainVerifier =
    resolvedInfo.customList.some(
      (a) =>
        String(a.archetype || '').toLowerCase() === 'verifier' &&
        String(a.domain || '').toLowerCase() === domain
    ) ||
    Boolean(
      request &&
        Array.isArray(request.slices) &&
        request.slices.some(
          (s) =>
            s &&
            typeof s.persona === 'object' &&
            String(s.persona.archetype || '').toLowerCase() === 'verifier' &&
            String(s.persona.domain || '').toLowerCase() === domain
        )
    );
  if (
    tn === 'none' &&
    (arch === 'strategist' || arch === 'synthesizer') &&
    !multiArtifact &&
    !hasSameDomainVerifier &&
    (!vb || vb === 'none')
  ) {
    const isReg =
      domain.startsWith('legal.') ||
      domain.startsWith('compliance.') ||
      domain.startsWith('policy.') ||
      domain.startsWith('regulatory.') ||
      domain.startsWith('privacy.');
    return checkerFor(isReg ? 'redline' : 'edgelord');
  }
  return null;
}

function collectFlashmobRequestPersonas(request, options = undefined) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.slices)) {
    return ['flashmob'];
  }
  const personas = new Set(['flashmob']);
  for (const slice of request.slices) {
    if (!slice || typeof slice !== 'object' || Array.isArray(slice)) continue;
    if (typeof slice.lane === 'string' && Object.prototype.hasOwnProperty.call(LANE_SPECS, slice.lane)) {
      const spec = LANE_SPECS[slice.lane];
      personas.add(spec.persona);
      if (spec.needsCheck) {
        const checker = checkerFor(spec.persona);
        if (checker) personas.add(checker.persona);
      }
    } else if (isForgedSlicePersonaValue(slice.persona)) {
      if (slice.writes === true) {
        const builtinChecker = resolveBuiltinCheckerForForgedSlice(slice.persona, { slice, request, options });
        if (builtinChecker) personas.add(builtinChecker.persona);
      }
    } else if (
      slice.persona &&
      typeof slice.persona === 'object' &&
      !Array.isArray(slice.persona) &&
      typeof slice.persona.basis === 'string' &&
      workerBasis(slice.persona.basis)
    ) {
      const basis = slice.persona.basis;
      personas.add(basis);
      const checker = checkerFor(basis);
      if (checker) personas.add(checker.persona);
    }
  }
  const hasProducing = requestHasProducingSlice(request);
  const hasWritableProducing = requestHasWritableProducingSlice(request);
  const uiDisabled =
    options && typeof options === 'object' && (options.hasWebUi === false || options.attachHipsterVerifier === false);
  const attachExplicit = options && typeof options === 'object' && options.attachHipsterVerifier === true;
  const webUiEnabled = options && typeof options === 'object' && options.hasWebUi === true;
  if (
    !uiDisabled &&
    ((attachExplicit && hasProducing) ||
      (hasWritableProducing && (webUiEnabled || requestHasUiWritableProducingSlice(request))))
  ) {
    personas.add('hipster');
  }
  if (hasProducing && options && typeof options === 'object' && options.topology === 'crew-rainmaker-gated') {
    personas.add('edgelord');
  }
  return [...personas].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function collectFlashmobRequestSkills(request, options = undefined) {
  if (!request || typeof request !== 'object' || !Array.isArray(request.slices)) {
    return [];
  }
  const skills = new Set();
  for (const slice of request.slices) {
    if (!slice || typeof slice !== 'object' || Array.isArray(slice)) continue;
    if (typeof slice.lane === 'string' && Object.prototype.hasOwnProperty.call(LANE_SPECS, slice.lane)) {
      const spec = LANE_SPECS[slice.lane];
      skills.add(spec.skill);
      if (spec.needsCheck) {
        const checker = checkerFor(spec.persona);
        if (checker) skills.add(checker.skill);
      }
    } else if (isForgedSlicePersonaValue(slice.persona)) {
      if (slice.writes === true) {
        const builtinChecker = resolveBuiltinCheckerForForgedSlice(slice.persona, { slice, request, options });
        if (builtinChecker) skills.add(builtinChecker.skill);
      }
    } else if (
      slice.persona &&
      typeof slice.persona === 'object' &&
      !Array.isArray(slice.persona) &&
      typeof slice.persona.basis === 'string' &&
      workerBasis(slice.persona.basis)
    ) {
      const basis = slice.persona.basis;
      skills.add(basis);
      const checker = checkerFor(basis);
      if (checker) skills.add(checker.skill);
    }
  }
  const hasProducing = requestHasProducingSlice(request);
  const hasWritableProducing = requestHasWritableProducingSlice(request);
  const uiDisabled =
    options && typeof options === 'object' && (options.hasWebUi === false || options.attachHipsterVerifier === false);
  const attachExplicit = options && typeof options === 'object' && options.attachHipsterVerifier === true;
  const webUiEnabled = options && typeof options === 'object' && options.hasWebUi === true;
  if (
    !uiDisabled &&
    ((attachExplicit && hasProducing) ||
      (hasWritableProducing && (webUiEnabled || requestHasUiWritableProducingSlice(request))))
  ) {
    skills.add('hipster-verify');
  }
  if (hasProducing && options && typeof options === 'object' && options.topology === 'crew-rainmaker-gated') {
    skills.add('edgelord-redteam');
  }
  return [...skills].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function buildSkillLoadInstruction({ host, basisPersona, skill, skillPath, forgedAgentPath, forgedDisplay, forgedDomain }) {
  if (forgedAgentPath) {
    return (
      `Load your persona methodology by reading ${forgedAgentPath} directly with your file Read tool ` +
      '(do NOT invoke the Skill tool or define_subagent — forged personas set disable-model-invocation: true to keep idle context lean). ' +
      'Follow that forged persona .md specification verbatim.'
    );
  }
  if (forgedDisplay && forgedDomain) {
    return (
      `Follow the forged domain persona specification for ${forgedDisplay} (${forgedDomain}) below verbatim ` +
      '(do NOT invoke the Skill tool or define_subagent — forged personas stay isolated to their owning slice).'
    );
  }
  if (skillPath) {
    return (
      `Load your persona methodology by reading ${skillPath} directly with your file Read tool ` +
      '(do NOT invoke the Skill tool — standby Crew skills set disable-model-invocation: true to keep idle context lean). ' +
      'Follow that SKILL.md verbatim. Use the installed persona version. Do not invent a version or a link.'
    );
  }
  if (host === 'claude') {
    const personaDir = basisPersona || '<persona>';
    return (
      `Read the ${skill} skill by locating its installed SKILL.md on disk ` +
      `(under ~/.claude/plugins/cache/*/${personaDir}/*/skills/${skill}/SKILL.md or ~/.claude/plugins/${personaDir}/skills/${skill}/SKILL.md) ` +
      'and reading that file directly with your file Read tool ' +
      '(do NOT invoke the Skill tool — standby Crew skills set disable-model-invocation: true to keep idle context lean). ' +
      'Follow that SKILL.md verbatim. Use the installed persona version. Do not invent a version or a link.'
    );
  }
  if (host === 'antigravity') {
    const personaDir = basisPersona || '<persona>';
    return (
      `Read the ${skill} skill by locating its installed SKILL.md on disk ` +
      `(under ~/.gemini/config/plugins/${personaDir}/skills/${skill}/SKILL.md or ~/.gemini/skills/${skill}/SKILL.md) ` +
      'and reading that file directly with your file Read tool ' +
      '(do NOT invoke the Skill tool — standby Crew skills set disable-model-invocation: true to keep idle context lean). ' +
      'Follow that SKILL.md verbatim. Use the installed persona version. Do not invent a version or a link.'
    );
  }
  return `Read the ${skill} skill and follow it. Use the installed persona version. Do not invent a version or a link.`;
}

function sanitizeBoardBriefDirective(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().replaceAll('<!--', '< !--').replaceAll('-->', '-- >');
}

function buildBrief({
  flashmob,
  host,
  basisPersona,
  display,
  role,
  summary,
  scopeLabel,
  owns,
  mustNotTouch,
  doneWhen,
  skill,
  skillPath,
  forgedAgentPath,
  forgedDomain,
  card,
  checks,
  userStyleDirective,
  lessonsDirective,
  microSparkDirective,
  ztcpPackDirective,
  ztcpGateDirective,
  compiledPersonaPrompt,
  recommendedMaxTurns,
}) {
  const lines = [
    `You are ${display} (${role}) in flashmob ${flashmob}.`,
    `Goal: ${summary}`,
    `${scopeLabel}: ${listOrNone(owns)}`,
    `You must not touch: ${listOrNone(mustNotTouch)}`,
    `Done when: ${doneWhen}`,
  ];
  if (checks && checks.length > 0) {
    lines.push(`Check these workers: ${checks.join(', ')}`);
  }
  lines.push(
    buildSkillLoadInstruction({
      host,
      basisPersona,
      skill,
      skillPath,
      forgedAgentPath,
      forgedDisplay: forgedDomain ? display : null,
      forgedDomain,
    })
  );
  if (Number.isInteger(recommendedMaxTurns) && recommendedMaxTurns >= 10) {
    lines.push(
      `Turn budget: recommendedMaxTurns=${recommendedMaxTurns} (adhere to this budget; never clamp lower; if approaching cap, post TURN_CAP_HIT)`
    );
  }
  if (typeof ztcpPackDirective === 'string' && ztcpPackDirective.trim()) {
    lines.push(sanitizeBoardBriefDirective(ztcpPackDirective));
  }
  if (typeof ztcpGateDirective === 'string' && ztcpGateDirective.trim()) {
    lines.push(sanitizeBoardBriefDirective(ztcpGateDirective));
  }
  if (typeof userStyleDirective === 'string' && userStyleDirective.trim()) {
    lines.push(sanitizeBoardBriefDirective(userStyleDirective));
  }
  if (typeof lessonsDirective === 'string' && lessonsDirective.trim()) {
    lines.push(sanitizeBoardBriefDirective(lessonsDirective));
  }
  if (typeof microSparkDirective === 'string' && microSparkDirective.trim()) {
    lines.push(sanitizeBoardBriefDirective(microSparkDirective));
  }
  if (typeof compiledPersonaPrompt === 'string' && compiledPersonaPrompt.trim()) {
    lines.push(sanitizeBoardBriefDirective(compiledPersonaPrompt));
  }
  lines.push(
    'Post the result on the crew board. Do not message other workers except through the board. Do not start another flashmob.'
  );
  let out = `${lines.join('\n')}\n`;
  if (card) {
    out += `\n${card}`;
  }
  return out;
}

function validateForgedAgentPath(rawVal, sliceId, fsContext = null) {
  if (rawVal === undefined || rawVal === null || rawVal === '') return null;
  if (typeof rawVal !== 'string') {
    throw new FlashmobError('InvalidShape', `slice '${sliceId}' persona.agentPath must be a string`, { id: sliceId });
  }
  const trimmed = rawVal.trim();
  if (!trimmed) return null;
  if (
    trimmed.length > MAX_SKILL_PATH ||
    hasControlChars(trimmed) ||
    trimmed.startsWith('~') ||
    trimmed.includes('://') ||
    trimmed.includes('<!--') ||
    trimmed.includes('-->') ||
    trimmed.split(/[\\/]+/).includes('..')
  ) {
    throw new FlashmobError('BadPath', `slice '${sliceId}' persona.agentPath contains invalid or traversal characters`, {
      id: sliceId,
      path: trimmed,
    });
  }
  if (!fsContext || !fsContext.planCwd) {
    const isAbsPosixOrWin = trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(trimmed);
    if (/^[A-Za-z]:(?![\\/])/.test(trimmed)) {
      throw new FlashmobError('BadPath', `slice '${sliceId}' persona.agentPath contains invalid drive-relative path`, {
        id: sliceId,
        path: trimmed,
      });
    }
    if (isAbsPosixOrWin) {
      if (!trimmed.toLowerCase().endsWith('.md')) {
        throw new FlashmobError('BadPath', `slice '${sliceId}' absolute persona.agentPath must reference a .md file`, {
          id: sliceId,
          path: trimmed,
        });
      }
      const absNoCwd = path.resolve(trimmed);
      assertNoAncestorSymlinks(absNoCwd, `slice '${sliceId}' persona.agentPath`, path.dirname(absNoCwd));
      const stNoCwd = assertNotSymlinkIfExists(absNoCwd, `slice '${sliceId}' persona.agentPath`);
      if (stNoCwd && !stNoCwd.isFile()) {
        throw new FlashmobError('BadPath', `slice '${sliceId}' persona.agentPath '${trimmed}' is not a regular file`, {
          id: sliceId,
          path: trimmed,
        });
      }
    }
    return trimmed;
  }

  const absTarget = path.resolve(fsContext.planCwd, trimmed);
  const inCwd = isPathInsideDir(absTarget, fsContext.planCwd);
  const inCfg = Boolean(fsContext.resolvedConfigDir && isPathInsideDir(absTarget, fsContext.resolvedConfigDir));
  if (!inCwd && !inCfg) {
    throw new FlashmobError(
      'BadPath',
      `slice '${sliceId}' persona.agentPath '${trimmed}' escapes workspace and Crew config directories`,
      { id: sliceId, path: trimmed }
    );
  }
  const stopDir = inCwd ? fsContext.planCwd : fsContext.resolvedConfigDir;
  assertNoAncestorSymlinks(absTarget, `slice '${sliceId}' persona.agentPath`, stopDir);
  const st = assertNotSymlinkIfExists(absTarget, `slice '${sliceId}' persona.agentPath`);
  if (st && !st.isFile()) {
    throw new FlashmobError(
      'BadPath',
      `slice '${sliceId}' persona.agentPath '${trimmed}' is not a regular file`,
      { id: sliceId, path: trimmed }
    );
  }
  return trimmed;
}

function resolveForgedSlicePersona(id, rawPersonaInput, owns, writesRequested, forgedRegistry, fsContext = null) {
  const df = getDomainForge();
  let rawObj;
  let registryMatch = null;

  if (typeof rawPersonaInput === 'string') {
    const lookupKey = rawPersonaInput.trim().toLowerCase();
    registryMatch = forgedRegistry ? forgedRegistry.lookup(lookupKey) : null;
    if (!registryMatch) {
      throw new FlashmobError(
        'UnknownForgedPersona',
        `slice '${id}' references unknown custom/forged persona '${rawPersonaInput}'`,
        { id, persona: rawPersonaInput }
      );
    }
    rawObj = { id: registryMatch.id };
  } else if (rawPersonaInput && typeof rawPersonaInput === 'object' && !Array.isArray(rawPersonaInput)) {
    for (const key of Object.getOwnPropertyNames(rawPersonaInput)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new FlashmobError('InvalidShape', `slice '${id}' persona contains forbidden key '${key}'`, {
          id,
          field: key,
        });
      }
    }
    assertOnlyKeys(rawPersonaInput, ALLOWED_FORGED_PERSONA_KEYS, `slice '${id}' persona`);
    rawObj = rawPersonaInput;
    const candidateLookup = String(rawObj.id || rawObj.handle || rawObj.name || id).trim().toLowerCase();
    if (forgedRegistry && candidateLookup) {
      registryMatch = forgedRegistry.lookup(candidateLookup);
    }
  } else {
    throw new FlashmobError('InvalidShape', `slice '${id}' persona must be an object or custom agent id`, { id });
  }

  const base = registryMatch || {};
  const personaId = String(rawObj.id !== undefined ? rawObj.id : base.id || id).trim().toLowerCase();
  const idCheck = df.validateCustomAgentId(personaId);
  if (!idCheck.ok) {
    throw new FlashmobError('InvalidForgedId', `slice '${id}' forged persona id invalid: ${idCheck.error}`, {
      id,
      personaId,
    });
  }

  const rawDisplay =
    rawObj.handle !== undefined
      ? rawObj.handle
      : rawObj.name !== undefined
        ? rawObj.name
        : base.handle || base.name || '';
  if (typeof rawDisplay !== 'string' || !displayNameOk(rawDisplay)) {
    throw new FlashmobError('SessionName', `slice '${id}' forged persona name/handle is invalid`, { id });
  }
  const display = rawDisplay.trim();
  const displayLower = display.toLowerCase();
  const collapsedDisplay = displayLower.replace(/[^a-z0-9]/g, '');
  const handleCheck = df.validateCustomHandle(display);
  if (!handleCheck.ok) {
    throw new FlashmobError(
      'ReservedHandle',
      `slice '${id}' forged persona handle '${display}' invalid: ${handleCheck.error}`,
      { id, handle: display }
    );
  }

  const rawDomain = String(rawObj.domain !== undefined ? rawObj.domain : base.domain || '').trim().toLowerCase();
  const domainCheck = df.validateDomainSlug(rawDomain);
  if (!domainCheck.ok) {
    throw new FlashmobError('InvalidForgedDomain', `slice '${id}' forged persona domain invalid: ${domainCheck.error}`, {
      id,
      domain: rawDomain,
    });
  }
  const domain = domainCheck.value;

  const archetype = String(rawObj.archetype !== undefined ? rawObj.archetype : base.archetype || '')
    .trim()
    .toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(df.FORGE_ARCHETYPES, archetype)) {
    throw new FlashmobError(
      'InvalidForgedArchetype',
      `slice '${id}' forged persona archetype '${archetype}' must be one of: ${df.VALID_ARCHETYPES.join(', ')}`,
      { id, archetype }
    );
  }
  const archMeta = df.FORGE_ARCHETYPES[archetype];

  const priority =
    rawObj.priority !== undefined && rawObj.priority !== null
      ? rawObj.priority
      : Number.isInteger(base.priority)
        ? base.priority
        : archMeta.priority;
  if (!Number.isInteger(priority) || priority < archMeta.minPriority || priority > archMeta.maxPriority) {
    throw new FlashmobError(
      archetype === 'verifier' ? 'VerifierPriorityFloor' : 'InvalidForgedPriority',
      `slice '${id}' forged persona priority ${String(priority)} out of bounds (${archMeta.minPriority}..${archMeta.maxPriority}) for archetype '${archetype}'`,
      { id, archetype, priority }
    );
  }

  const explicitWritesAllowed =
    rawObj.writesAllowed !== undefined
      ? rawObj.writesAllowed
      : rawObj.writes_allowed !== undefined
        ? rawObj.writes_allowed
        : base.writesAllowed !== undefined
          ? base.writesAllowed
          : archMeta.writesAllowed;
  if (typeof explicitWritesAllowed !== 'boolean') {
    throw new FlashmobError('InvalidShape', `slice '${id}' persona.writesAllowed must be a boolean`, { id });
  }
  if (archetype === 'verifier' && (explicitWritesAllowed === true || writesRequested === true)) {
    throw new FlashmobError(
      'VerifierWriteForbidden',
      `slice '${id}' uses forged 'verifier' archetype which is strictly read-only (writes and writesAllowed must be false)`,
      { id, archetype }
    );
  }
  if (explicitWritesAllowed === false && writesRequested === true) {
    throw new FlashmobError(
      'ForgedWriteForbidden',
      `slice '${id}' requests writes=true on forged persona '${personaId}' with writesAllowed=false`,
      { id, personaId }
    );
  }
  const effectiveWrites = Boolean(writesRequested && explicitWritesAllowed);

  if (effectiveWrites && archMeta.nonCodeOnly) {
    const codePaths = owns.filter((p) => isSourceCodePath(p));
    if (codePaths.length > 0) {
      const recLane = recommendEngineeringLaneForCodePath(codePaths[0]);
      throw new FlashmobError(
        'NonCodeLaneCodeWrite',
        `forged '${archetype}' slice '${id}' (${display}) has nonCodeOnly=true and cannot write source code (${codePaths.slice(0, 3).join(', ')}); use investigator/producer or ${recLane}, or restrict '${id}' to non-code artifacts or writes=false`,
        { id, archetype, persona: personaId, codePaths, recommendedLane: recLane }
      );
    }
  }

  const rawTooling = String(
    rawObj.toolingNeed !== undefined
      ? rawObj.toolingNeed
      : rawObj.tooling_need !== undefined
        ? rawObj.tooling_need
        : base.toolingNeed || 'optional'
  )
    .trim()
    .toLowerCase();
  if (!df.VALID_TOOLING_NEEDS.includes(rawTooling)) {
    throw new FlashmobError(
      'InvalidShape',
      `slice '${id}' forged persona toolingNeed '${rawTooling}' must be one of: ${df.VALID_TOOLING_NEEDS.join(', ')}`,
      { id, toolingNeed: rawTooling }
    );
  }

  const rawSkills = rawObj.skills !== undefined ? rawObj.skills : Array.isArray(base.skills) ? base.skills : [];
  if (!Array.isArray(rawSkills) || rawSkills.length > 12) {
    throw new FlashmobError('InvalidShape', `slice '${id}' forged persona skills must be an array of <= 12 items`, {
      id,
    });
  }
  const skills = [];
  for (let i = 0; i < rawSkills.length; i += 1) {
    const skCheck = df.validateSkillRef(rawSkills[i]);
    if (!skCheck.ok) {
      throw new FlashmobError('BadPath', `slice '${id}' forged persona skills[${i}] is invalid: ${skCheck.error}`, {
        id,
      });
    }
    skills.push(skCheck.value);
  }

  if (
    (rawObj['disable-model-invocation'] !== undefined && rawObj['disable-model-invocation'] !== true) ||
    (rawObj.disableModelInvocation !== undefined && rawObj.disableModelInvocation !== true)
  ) {
    throw new FlashmobError(
      'EagerMountForbidden',
      `slice '${id}' forged persona must keep disable-model-invocation=true`,
      { id }
    );
  }

  let hudCode =
    typeof rawObj.code === 'string' && rawObj.code.trim()
      ? rawObj.code.trim().toUpperCase()
      : typeof base.code === 'string' && base.code.trim()
        ? base.code.trim().toUpperCase()
        : df.deriveSafeHudCode('', display);
  if (!/^[A-Z0-9]{2,3}$/.test(hudCode) || df.BUILTIN_HUD_CODES.has(hudCode)) {
    throw new FlashmobError(
      'InvalidHudCode',
      `slice '${id}' forged persona code '${hudCode}' is invalid or collides with a built-in HUD code`,
      { id, code: hudCode }
    );
  }

  const agentPath = validateForgedAgentPath(
    rawObj.agentPath !== undefined
      ? rawObj.agentPath
      : rawObj.path !== undefined
        ? rawObj.path
        : base.path || null,
    id,
    fsContext
  );

  const hasExplicitVerifiedBy =
    rawObj.verifiedBy !== undefined || rawObj.verified_by !== undefined;
  const rawVerifiedBy =
    rawObj.verifiedBy !== undefined
      ? rawObj.verifiedBy
      : rawObj.verified_by !== undefined
        ? rawObj.verified_by
        : effectiveWrites && base.verifiedBy !== undefined
          ? base.verifiedBy
          : null;
  let verifiedBy = null;
  if (rawVerifiedBy !== null && rawVerifiedBy !== undefined && String(rawVerifiedBy).trim() !== '') {
    if (
      typeof rawVerifiedBy !== 'string' ||
      hasControlChars(rawVerifiedBy) ||
      rawVerifiedBy.includes('<!--') ||
      rawVerifiedBy.includes('-->')
    ) {
      throw new FlashmobError('InvalidShape', `slice '${id}' persona.verifiedBy must be a safe string without comment markers`, { id });
    }
    const trimmedVb = rawVerifiedBy.trim();
    const strippedVb =
      trimmedVb.startsWith('@') || trimmedVb.startsWith('/') ? trimmedVb.slice(1) : trimmedVb;
    if (
      !strippedVb ||
      strippedVb.startsWith('@') ||
      strippedVb.startsWith('/') ||
      strippedVb.includes('/') ||
      strippedVb.includes('\\') ||
      strippedVb.includes('..') ||
      strippedVb.includes(':')
    ) {
      throw new FlashmobError(
        'InvalidVerifierTarget',
        `slice '${id}' persona.verifiedBy '${rawVerifiedBy}' contains invalid path or traversal characters`,
        { id, verifiedBy: rawVerifiedBy }
      );
    }
    verifiedBy = strippedVb;
    const vbLower = verifiedBy.toLowerCase();
    const vbCollapsed = vbLower.replace(/[^a-z0-9]/g, '');

    if (!explicitWritesAllowed && hasExplicitVerifiedBy && vbLower !== 'none') {
      throw new FlashmobError(
        'InvalidVerifierTarget',
        `read-only forged slice '${id}' (writesAllowed=false) must omit verifiedBy or set verifiedBy='none'`,
        { id, verifiedBy: rawVerifiedBy }
      );
    }

    if (effectiveWrites) {
      if (
        vbLower === 'none' ||
        vbLower === id.toLowerCase() ||
        vbLower === personaId ||
        vbLower === displayLower ||
        vbCollapsed === collapsedDisplay ||
        vbLower === hudCode.toLowerCase()
      ) {
        throw new FlashmobError(
          'SelfApproval',
          `writable forged slice '${id}' (${display}) cannot self-approve or disable verification (verifiedBy='${rawVerifiedBy}')`,
          { id, personaId, verifiedBy: rawVerifiedBy }
        );
      }

      const isBuiltinChecker = CHECKERS.some(
        (c) => c.handle === vbLower || c.persona === vbLower || c.skill === vbLower
      );
      if (!isBuiltinChecker) {
        if (
          RESERVED_HANDLES.has(vbLower) ||
          vbLower.startsWith('verifier-') ||
          vbLower === 'headhoncho' ||
          vbLower.startsWith('headhoncho-') ||
          vbLower === 'rainmaker' ||
          vbLower.startsWith('rainmaker-') ||
          vbLower === 'flashmob' ||
          vbLower === 'crew-flashmob' ||
          vbCollapsed === 'headhoncho' ||
          vbCollapsed === 'rainmaker' ||
          vbCollapsed === 'crewflashmob' ||
          Object.prototype.hasOwnProperty.call(LANE_SPECS, vbLower) ||
          df.BUILTIN_HUD_CODES.has(verifiedBy.toUpperCase())
        ) {
          throw new FlashmobError(
            'InvalidVerifierTarget',
            `writable forged slice '${id}' verifiedBy '${rawVerifiedBy}' is not a valid read-only verifier handle`,
            { id, verifiedBy: rawVerifiedBy }
          );
        }
        const validSlugOrHandle =
          df.validateCustomAgentId(vbLower).ok ||
          (displayNameOk(verifiedBy) &&
            !Object.values(OFFICIAL_HANDLES).some((h) => h.toLowerCase() === vbCollapsed));
        if (!validSlugOrHandle) {
          throw new FlashmobError(
            'InvalidVerifierTarget',
            `writable forged slice '${id}' verifiedBy '${rawVerifiedBy}' must be a valid verifier slug or handle`,
            { id, verifiedBy: rawVerifiedBy }
          );
        }
      }
    } else {
      verifiedBy = null;
    }
  }

  const role =
    typeof rawObj.role === 'string' && VALID_SESSION_ROLES.has(rawObj.role.trim())
      ? rawObj.role.trim()
      : archMeta.defaultRole;

  const microsparkLens =
    typeof (rawObj.microsparkLens ?? rawObj.microspark_lens ?? base.microsparkLens) === 'string' &&
    String(rawObj.microsparkLens ?? rawObj.microspark_lens ?? base.microsparkLens).trim()
      ? String(rawObj.microsparkLens ?? rawObj.microspark_lens ?? base.microsparkLens).trim().slice(0, 240)
      : `Which governing ${domain} invariant or boundary assumption fails first under adversarial or edge inputs?`;

  const forgedSpec = {
    id: personaId,
    handle: display,
    code: hudCode,
    domain,
    archetype,
    priority,
    writesAllowed: effectiveWrites,
    verifiedBy: effectiveWrites ? verifiedBy || 'edgelord-redteam' : 'none',
    toolingNeed: rawTooling,
    skills,
    toolGaps: Array.isArray(rawObj.toolGaps ?? rawObj.tool_gaps ?? base.toolGaps)
      ? (rawObj.toolGaps ?? rawObj.tool_gaps ?? base.toolGaps).slice(0, 8)
      : [],
    microsparkLens,
    anchorFocus:
      typeof (rawObj.anchorFocus ?? rawObj.anchor_focus ?? base.anchorFocus) === 'string'
        ? String(rawObj.anchorFocus ?? rawObj.anchor_focus ?? base.anchorFocus).trim().slice(0, 240)
        : '',
    frameworks: Array.isArray(rawObj.frameworks ?? base.frameworks) ? rawObj.frameworks ?? base.frameworks : [],
    invariants: Array.isArray(rawObj.invariants ?? base.invariants) ? rawObj.invariants ?? base.invariants : [],
    antiPatterns: Array.isArray(rawObj.antiPatterns ?? base.antiPatterns)
      ? rawObj.antiPatterns ?? base.antiPatterns
      : [],
    toolingStrategy: Array.isArray(rawObj.toolingStrategy ?? base.toolingStrategy)
      ? rawObj.toolingStrategy ?? base.toolingStrategy
      : [],
    ...(agentPath ? { path: agentPath } : {}),
  };

  return {
    id,
    persona: personaId,
    display,
    role,
    skill: personaId,
    ephemeral: false,
    forged: true,
    forgedSpec,
    domain,
    archetype,
    priority,
    hudCode,
    toolingNeed: rawTooling,
    agentPath,
    verifiedBy,
    basis: personaId,
    sessionName: null,
    writes: effectiveWrites,
    writesForcedOff: false,
    judges: archetype === 'verifier' || !effectiveWrites,
  };
}

function resolveSlice(slice, forgedRegistry = null, fsContext = null) {
  assertOnlyKeys(slice, ALLOWED_SLICE_KEYS, 'slice');
  const id = String(slice.id ?? '');
  const summary = oneLine(slice.summary);
  if (!summary) {
    throw new FlashmobError('BadText', `slice '${id}' summary is empty or too long`, { id, field: 'summary' });
  }
  const doneWhen = oneLine(slice.doneWhen);
  if (!doneWhen) {
    throw new FlashmobError('BadText', `slice '${id}' doneWhen is empty or too long`, { id, field: 'doneWhen' });
  }
  if (!Array.isArray(slice.owns) || slice.owns.length === 0) {
    throw new FlashmobError('EmptyOwns', `slice '${id}' does not name a path it owns`, { id });
  }
  if (slice.owns.length > MAX_OWNS) {
    throw new FlashmobError('TooManyPaths', `slice '${id}' owns too many paths`, { id });
  }
  const owns = [];
  for (const rawPath of slice.owns) {
    const norm = normalizePath(rawPath);
    if (!norm) {
      throw new FlashmobError(
        'BadPath',
        `slice '${id}' path '${String(rawPath)}' is not a relative repo path`,
        { id, path: String(rawPath) }
      );
    }
    owns.push(norm);
  }
  if (slice.writes !== undefined && typeof slice.writes !== 'boolean') {
    throw new FlashmobError('InvalidShape', `slice '${id}' writes must be a boolean`, {
      id,
      field: 'writes',
    });
  }
  const writesRequested = slice.writes === true;
  const hasLane = slice.lane !== undefined && slice.lane !== null;
  if (hasLane && typeof slice.lane !== 'string') {
    throw new FlashmobError('InvalidShape', `slice '${id}' lane must be a string`, {
      id,
      field: 'lane',
    });
  }
  const hasPersona = slice.persona !== undefined && slice.persona !== null;

  if (hasLane && !hasPersona) {
    const laneKey = slice.lane;
    if (!Object.prototype.hasOwnProperty.call(LANE_SPECS, laneKey)) {
      throw new FlashmobError('InvalidLane', `slice '${id}' lane '${laneKey}' is not a valid flashmob lane`, {
        id,
        lane: laneKey,
      });
    }
    const spec = LANE_SPECS[laneKey];
    const display = officialHandle(spec.persona) || spec.persona;
    const writesForcedOff = writesRequested && !spec.writesAllowed;
    if (writesRequested && spec.writesAllowed && !spec.codeWritesAllowed) {
      const codePaths = owns.filter((p) => isSourceCodePath(p));
      if (codePaths.length > 0) {
        const recLane = recommendEngineeringLaneForCodePath(codePaths[0]);
        throw new FlashmobError(
          'NonCodeLaneCodeWrite',
          `slice '${id}' uses non-developer lane '${laneKey}' (${display}) with writes=true on application source code (${codePaths.slice(0, 3).join(', ')}); assign source code to an engineering lane such as ${recLane}, or keep '${laneKey}' on non-code docs/copy paths or writes=false`,
          { id, lane: laneKey, persona: spec.persona, codePaths, recommendedLane: recLane }
        );
      }
    }
    return {
      id,
      persona: spec.persona,
      display,
      role: spec.role,
      skill: spec.skill,
      ephemeral: false,
      basis: spec.persona,
      sessionName: null,
      writes: writesRequested && spec.writesAllowed,
      writesForcedOff,
      judges: !spec.needsCheck,
      summary,
      owns,
      doneWhen,
    };
  }

  if (!hasLane && hasPersona) {
    if (isForgedSlicePersonaValue(slice.persona)) {
      const forgedBase = resolveForgedSlicePersona(id, slice.persona, owns, writesRequested, forgedRegistry, fsContext);
      return {
        ...forgedBase,
        summary,
        owns,
        doneWhen,
      };
    }
    const session = slice.persona;
    assertOnlyKeys(session, ALLOWED_SESSION_KEYS, `slice '${id}' persona`);
    if (session.id !== id) {
      throw new FlashmobError('SessionId', `session persona '${id}' must use the same id as its slice`, { id });
    }
    if (!workerBasis(session.basis)) {
      throw new FlashmobError('SessionBasis', `session persona '${id}' basis is not a worker persona`, { id });
    }
    if (!VALID_SESSION_ROLES.has(session.role)) {
      throw new FlashmobError('SessionRole', `session persona '${id}' role is not a flashmob role`, { id });
    }
    if (!displayNameOk(session.name)) {
      throw new FlashmobError('SessionName', `session persona '${id}' name is not a display name`, { id });
    }
    const produces = session.role === 'implement' || session.role === 'decompose';
    const checker = checkerFor(session.basis);
    // Parity with `crew-core::flashmob`: `CHECKERS` intentionally omits `rainmaker`
    // (read-only `value` lane). Reject checker-less producing session bases fail-closed
    // so no `implement`/`decompose` (or `writes: true`) slice can ship with 0 verifiers
    // while keeping `CHECKERS` and reserved handles aligned with `crew-core::flashmob`.
    if (produces && !checker) {
      throw new FlashmobError(
        'SessionBasis',
        `session persona '${id}' basis '${session.basis}' has no verifier for producing role '${session.role}'`,
        { id, basis: session.basis, role: session.role }
      );
    }
    if (writesRequested && produces && NON_CODE_ONLY_PERSONAS.has(session.basis)) {
      const codePaths = owns.filter((p) => isSourceCodePath(p));
      if (codePaths.length > 0) {
        const recLane = recommendEngineeringLaneForCodePath(codePaths[0]);
        throw new FlashmobError(
          'NonCodeLaneCodeWrite',
          `session persona '${id}' uses non-developer basis '${session.basis}' (${officialHandle(session.basis) || session.basis}) with writes=true on application source code (${codePaths.slice(0, 3).join(', ')}); use an engineering lane/basis such as ${recLane}, or keep '${session.basis}' on non-code docs/copy paths or writes=false`,
          { id, basis: session.basis, role: session.role, codePaths, recommendedLane: recLane }
        );
      }
    }
    const writesForcedOff = writesRequested && !produces;
    const skill = produces ? session.basis : (checker ? checker.skill : session.basis);
    const trimmedName = session.name.trim();
    return {
      id,
      persona: session.id,
      display: trimmedName,
      role: session.role,
      skill,
      ephemeral: true,
      basis: session.basis,
      sessionName: trimmedName,
      writes: writesRequested && produces,
      writesForcedOff,
      judges: !produces,
      summary,
      owns,
      doneWhen,
    };
  }

  throw new FlashmobError('OwnerChoice', `slice '${id}' needs exactly one of lane or persona`, { id });
}

function normalizeNewlines(raw) {
  return String(raw || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function resolveEffectiveMaxPosts(options) {
  if (!options || typeof options !== 'object' || options.maxPosts === undefined || options.maxPosts === null) {
    return MAX_POSTS;
  }
  if (!Number.isInteger(options.maxPosts) || options.maxPosts < 1 || options.maxPosts > MAX_SCALED_POSTS) {
    throw new FlashmobError(
      'InvalidShape',
      `maxPosts must be an integer between 1 and ${MAX_SCALED_POSTS}`
    );
  }
  return options.maxPosts;
}

function parsePostOpen(line, maxPosts = MAX_POSTS) {
  if (!line.startsWith('<!-- post ') || !line.endsWith(' -->')) {
    throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
  }
  const inner = line.slice('<!-- post '.length, -' -->'.length);
  const parts = inner.split(' ');
  if (parts.length !== 3) {
    throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
  }
  const [rawNum, fromPart, toPart] = parts;
  if (!fromPart.startsWith('from=') || !toPart.startsWith('to=')) {
    throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
  }
  if (!/^[1-9]\d*$/.test(rawNum)) {
    throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
  }
  const number = Number.parseInt(rawNum, 10);
  if (!Number.isSafeInteger(number) || number <= 0 || number > 0xffffffff) {
    throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
  }
  if (number > maxPosts) {
    throw new FlashmobError('TooManyPosts', 'board has too many posts');
  }
  const from = fromPart.slice('from='.length);
  const to = toPart.slice('to='.length);
  if (from === 'all' || !slugOk(from) || !(to === 'all' || slugOk(to))) {
    throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
  }
  return { number, from, to };
}

function countOccurrences(haystack, needle) {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    count += 1;
    pos = idx + needle.length;
  }
  return count;
}

function parseBoard(rawBoard, options = null) {
  const effectiveMaxPosts = resolveEffectiveMaxPosts(options);
  const normalized = normalizeNewlines(rawBoard);
  const board = normalized.trim();
  const openCount = countOccurrences(board, BOARD_OPEN_PREFIX);
  const closeCount = countOccurrences(board, BOARD_CLOSE);
  if (openCount !== 1 || closeCount !== 1) {
    throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
  }
  const openAt = board.indexOf(BOARD_OPEN_PREFIX);
  const closeAt = board.indexOf(BOARD_CLOSE);
  if (openAt !== 0 || closeAt <= openAt || !board.endsWith(BOARD_CLOSE)) {
    throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
  }
  if (!board.slice(0, closeAt).endsWith('\n')) {
    throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
  }
  const headerEnd = board.indexOf('\n');
  if (headerEnd === -1) {
    throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
  }
  const header = board.slice(0, headerEnd);
  if (!header.startsWith(BOARD_OPEN_PREFIX) || !header.endsWith(' -->')) {
    throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
  }
  const flashmob = header.slice(BOARD_OPEN_PREFIX.length, -' -->'.length);
  if (!slugOk(flashmob)) {
    throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
  }

  const inner = board.slice(headerEnd + 1, closeAt).replace(/(?<!\n)\n+$/, '');
  const posts = [];
  if (inner.length > 0) {
    let rest = inner;
    while (rest.length > 0) {
      if (posts.length >= effectiveMaxPosts) {
        throw new FlashmobError('TooManyPosts', 'board has too many posts');
      }
      const lineEnd = rest.indexOf('\n');
      if (lineEnd === -1) {
        throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
      }
      const line = rest.slice(0, lineEnd);
      const { number, from, to } = parsePostOpen(line, effectiveMaxPosts);
      const after = rest.slice(lineEnd + 1);
      if (after === '<!-- /post -->' || after.startsWith('<!-- /post -->\n')) {
        throw new FlashmobError('PostShape', 'board post is empty or contains a marker');
      }
      const end = after.indexOf('\n<!-- /post -->');
      if (end === -1) {
        throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
      }
      const body = after.slice(0, end).trim();
      if (!body || body.includes('<!--')) {
        throw new FlashmobError('PostShape', 'board post is empty or contains a marker');
      }
      const afterClose = after.slice(end + '\n<!-- /post -->'.length);
      if (afterClose.length > 0 && !afterClose.startsWith('\n')) {
        throw new FlashmobError('HalfOpenBoard', 'crew board marker is missing its pair');
      }
      const expected = posts.length + 1;
      if (number < expected) {
        throw new FlashmobError('PostExists', `board post ${number} already exists`, { number });
      }
      if (number > expected) {
        throw new FlashmobError('PostGap', `board post ${number} skips a number`, { number });
      }
      posts.push({ number, from, to, body });
      rest = afterClose.replace(/^\n+/, '');
    }
  }
  return { flashmob, posts };
}

function renderBoard(flashmob, posts) {
  let out = `${BOARD_OPEN_PREFIX}${flashmob} -->\n`;
  for (const post of posts) {
    out += `<!-- post ${post.number} from=${post.from} to=${post.to} -->\n`;
    out += `${post.body.trim()}\n`;
    out += '<!-- /post -->\n';
  }
  out += `${BOARD_CLOSE}\n`;
  return out;
}

function validateBoardPostInput(flashmob, number, from, to, rawBody, options = null) {
  const effectiveMaxPosts = resolveEffectiveMaxPosts(options);
  if (!slugOk(flashmob)) {
    throw new FlashmobError('BadName', 'flashmob name must be a lowercase slug');
  }
  if (!Number.isInteger(number)) {
    throw new FlashmobError('PostShape', 'board post is empty or contains a marker');
  }
  if (number <= 0) {
    throw new FlashmobError('PostGap', `board post ${number} skips a number`, { number });
  }
  if (number > effectiveMaxPosts) {
    throw new FlashmobError('TooManyPosts', 'board has too many posts');
  }
  if (from === 'all' || !slugOk(from) || !(to === 'all' || slugOk(to))) {
    throw new FlashmobError('PostShape', 'board post is empty or contains a marker');
  }
  const normalizedBody = normalizeNewlines(rawBody);
  const body = normalizedBody.trim();
  if (!body || body.includes('<!--') || body.includes(BOARD_CLOSE) || body.includes(BOARD_OPEN_PREFIX)) {
    throw new FlashmobError('PostShape', 'board post is empty or contains a marker');
  }
  return body;
}

function appendBoardPost(board, flashmob, number, from, to, rawBody, options = null) {
  const body = validateBoardPostInput(flashmob, number, from, to, rawBody, options);

  const normalizedBoard = normalizeNewlines(board);
  const existing = normalizedBoard.trim();
  if (!existing) {
    if (number !== 1) {
      throw new FlashmobError('PostGap', `board post ${number} skips a number`, { number });
    }
    return renderBoard(flashmob, [{ number, from, to, body }]);
  }

  const parsed = parseBoard(existing, options);
  if (parsed.flashmob !== flashmob) {
    throw new FlashmobError('BoardFlashmob', 'board belongs to a different flashmob');
  }
  const found = parsed.posts.find((p) => p.number === number);
  if (found) {
    if (found.from === from && found.to === to && found.body === body) {
      return renderBoard(parsed.flashmob, parsed.posts);
    }
    throw new FlashmobError('PostExists', `board post ${number} already exists`, { number });
  }
  const next = parsed.posts.length > 0 ? parsed.posts[parsed.posts.length - 1].number + 1 : 1;
  if (number !== next) {
    throw new FlashmobError('PostGap', `board post ${number} skips a number`, { number });
  }
  return renderBoard(flashmob, [...parsed.posts, { number, from, to, body }]);
}

function seedBoard(name, members) {
  const roster = `Roster:${members.map((m) => ` @${m.handle} ${m.role}`).join('')}`;
  let board = appendBoardPost('', name, 1, 'coordinator', 'all', roster);
  let number = 2;
  for (const member of members) {
    if (member.kind === 'monitor') continue;
    board = appendBoardPost(board, name, number, 'coordinator', member.handle, member.brief);
    number += 1;
  }
  return board;
}

function formatGitTrailer(members) {
  if (!Array.isArray(members)) return null;
  const groups = new Map();
  for (const member of members) {
    if (!member || member.kind === 'monitor') continue;
    const personaId = typeof member.personaId === 'string' ? member.personaId.trim() : '';
    if (!personaId) continue;
    const isOfficial = !member.ephemeral && officialHandle(personaId) !== null;
    let group = groups.get(personaId);
    if (!group) {
      group = { personaId, official: isOfficial, skills: new Set() };
      groups.set(personaId, group);
    } else if (isOfficial) {
      group.official = true;
    }
    if (isOfficial && typeof member.skill === 'string') {
      const skill = member.skill.trim();
      if (skill && skill !== personaId) {
        const prefix = `${personaId}-`;
        const subSkill = skill.startsWith(prefix) ? skill.slice(prefix.length) : skill;
        if (subSkill) group.skills.add(subSkill);
      }
    }
  }

  if (groups.size === 0) return null;

  const personaIds = [...groups.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const entries = [];
  let officialCount = 0;

  for (const personaId of personaIds) {
    const group = groups.get(personaId);
    if (group.official) {
      officialCount += 1;
      const handle = officialHandle(personaId);
      const subSkills = [...group.skills].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      entries.push(subSkills.length > 0 ? `${handle} (${subSkills.join(', ')})` : handle);
    } else {
      entries.push(personaId);
    }
  }

  let url = '';
  if (personaIds.length === 1 && officialCount === 1) {
    url = ` <${CREW_SITE_URL}/${personaIds[0]}>`;
  } else if (officialCount >= 1) {
    url = ` <${CREW_SITE_URL}>`;
  }

  return `Crew: ${entries.join(', ')}${url}`;
}

function formatCompactPackSummary(rawPack) {
  if (!rawPack) return null;
  if (typeof rawPack === 'string') {
    const trimmed = rawPack.trim();
    if (!trimmed) return null;
    return trimmed.length > 768 ? `${trimmed.slice(0, 765)}...` : trimmed;
  }
  if (typeof rawPack === 'object') {
    const rawTargetList = Array.isArray(rawPack.files)
      ? rawPack.files
      : Array.isArray(rawPack.targets)
        ? rawPack.targets
        : [];
    const targets = rawTargetList
      .map((t) => (typeof t === 'string' ? t : t && typeof t.path === 'string' ? t.path : t && typeof t.file === 'string' ? t.file : null))
      .filter(Boolean)
      .slice(0, 6);
    const deps = Array.isArray(rawPack.deps) ? rawPack.deps.slice(0, 6) : [];
    const rdeps = Array.isArray(rawPack.rdeps) ? rawPack.rdeps.slice(0, 6) : [];
    const rawTests = Array.isArray(rawPack.testFiles)
      ? rawPack.testFiles
      : Array.isArray(rawPack.tests)
        ? rawPack.tests
        : [];
    const tests = rawTests.slice(0, 4);
    const parts = [`graphSource=${rawPack.graphSource || 'static-import'}`];
    if (targets.length > 0) parts.push(`targets=[${targets.join(', ')}]`);
    if (deps.length > 0) parts.push(`deps=[${deps.join(', ')}]`);
    if (rdeps.length > 0) parts.push(`rdeps=[${rdeps.join(', ')}]`);
    if (tests.length > 0) parts.push(`tests=[${tests.join(', ')}]`);
    if (rawPack.pythonContext && typeof rawPack.pythonContext === 'object') {
      const py = rawPack.pythonContext;
      if (py.importStyle) parts.push(`pyImportStyle=${py.importStyle}`);
      if (Array.isArray(py.cycleWarnings) && py.cycleWarnings.length > 0) {
        parts.push(`pyCycles=${py.cycleWarnings.length}`);
      }
    }
    return parts.join('; ');
  }
  return null;
}

/**
 * Deterministic zero-dependency Flashmob wave planner.
 *
 * Parity contract with `Crew/crates/crew-core/src/flashmob.rs::plan_flashmob`:
 * - Level 3 (`topology === 'crew-rainmaker-gated'` or full gated plans combining a `rainmaker`
 *   cutline with writable slices) automatically enables `ztcpMode = 'pack-and-gate'`, generating
 *   per-writer ZTCP context slice packs (`ztcp.slicePacks[]`) and injecting the `$0` mechanical
 *   pre-verifier `crew-flashmob gate` step before waking `EdgeLord` / `Hipster` verifiers.
 * - UI workloads (`hasWebUi === true`, `attachHipsterVerifier === true`, or `.html`/`.css`/`.jsx`/
 *   `.tsx`/`.vue`/`.svelte` in owned paths when `hasWebUi !== false`) automatically stage
 *   `hipster-verifier` as a read-only visual/WCAG verifier strictly after all builders (`NeckBeard: 40`,
 *   `Hipster: 50` -> `EdgeLord: 60` / `hipster-verifier`).
 */
function planFlashmob(request, options) {
  assertOnlyKeys(request, ALLOWED_REQUEST_KEYS, 'flashmob request');
  const {
    skillPaths,
    pluginDirs,
    coordinatorPersonas,
    hasWebUi,
    attachHipsterVerifier,
    enableWcagPreCheck,
    topology,
    ztcpMode,
    contextPackResolver,
    maxAddedLines,
    maxChangedFiles,
    userStyleResolver,
    lessonsResolver,
    microSparkResolver,
    maxTurns,
    promptWeight,
    promptStyle,
    boardCeremony,
    customGuidance,
    hostCapabilities,
    effectiveConfig,
    includeExecutionPolicy,
    schedulingMode,
    activeConcurrency,
    maxSlices: requestedMaxSlices,
    forgeMode,
    customAgents,
    cwd: planCwd,
    configDir: planConfigDir,
    env: planEnv,
  } = normalizePlanOptions(options);
  const shouldUsePromptCompiler =
    promptWeight === 'ultra-lean' || (promptStyle !== null && promptStyle !== 'auto');
  const resolvedCompilerWeight =
    promptWeight && promptWeight !== 'auto' ? promptWeight : 'lean';
  const resolvedCompilerStyle =
    promptStyle && promptStyle !== 'auto' ? promptStyle : 'invariant-contract';
  const resolvedCompilerCeremony =
    boardCeremony ||
    (topology === 'single-freehand'
      ? 'off'
      : resolvedCompilerWeight === 'strict'
        ? 'full'
        : 'minimal');
  if (!slugOk(request.name)) {
    throw new FlashmobError('BadName', 'flashmob name must be a lowercase slug');
  }
  if (!VALID_HOSTS.has(request.host)) {
    throw new FlashmobError('BadHost', `unsupported flashmob host '${String(request.host)}'`);
  }
  const sliceInputLen = Array.isArray(request.slices) ? request.slices.length : 0;
  const effectiveSchedulingMode =
    schedulingMode === 'pull-queue' || (schedulingMode === 'auto' && sliceInputLen > MAX_SLICES)
      ? 'pull-queue'
      : 'lockstep';
  const effectiveMaxSlices =
    effectiveSchedulingMode === 'pull-queue'
      ? requestedMaxSlices !== null
        ? Math.min(MAX_SCALED_SLICES, Math.max(1, requestedMaxSlices))
        : MAX_SCALED_SLICES
      : requestedMaxSlices !== null
        ? Math.min(MAX_SLICES, Math.max(1, requestedMaxSlices))
        : MAX_SLICES;
  if (!Array.isArray(request.slices) || request.slices.length === 0 || request.slices.length > effectiveMaxSlices) {
    throw new FlashmobError(
      'SliceCount',
      effectiveMaxSlices === MAX_SLICES
        ? 'a flashmob needs 1 to 8 slices'
        : `a flashmob needs 1 to ${effectiveMaxSlices} slices`
    );
  }

  const requestHasForgedSlices = request.slices.some(
    (s) => s && typeof s === 'object' && !Array.isArray(s) && isForgedSlicePersonaValue(s.persona)
  );
  if (forgeMode === 'off' && requestHasForgedSlices) {
    throw new FlashmobError(
      'ForgeDisabled',
      'forged slices are disabled when forgeMode is set to off',
      { forgeMode }
    );
  }

  let forgedRegistry = null;
  if (requestHasForgedSlices || Array.isArray(customAgents)) {
    const registryList = [];
    const seenRegIds = new Set();
    const addCandidate = (ag) => {
      if (!ag || typeof ag !== 'object' || Array.isArray(ag)) return;
      const cid = String(ag.id || '').trim().toLowerCase();
      if (!cid || seenRegIds.has(cid)) return;
      seenRegIds.add(cid);
      registryList.push(ag);
    };
    if (Array.isArray(customAgents)) {
      for (const ag of customAgents) addCandidate(ag);
    }
    if (planCwd) {
      const res = getDomainForge().discoverCustomAgents({
        cwd: planCwd,
        slug: request.name,
        configDir: planConfigDir || undefined,
        env: planEnv || undefined,
      });
      const discovered = Array.isArray(res) ? res : (res && Array.isArray(res.agents) ? res.agents : []);
      for (const ag of discovered) addCandidate(ag);
    }
    forgedRegistry = {
      list: registryList,
      lookup(token) {
        const clean = String(token || '').trim().toLowerCase().replace(/^[@/]+/, '');
        if (!clean) return null;
        return (
          registryList.find(
            (a) =>
              String(a.id || '').toLowerCase() === clean ||
              String(a.handle || a.name || '').toLowerCase() === clean ||
              String(a.code || '').toLowerCase() === clean
          ) || null
        );
      },
    };
  }

  const forgedFsContext = planCwd
    ? {
        planCwd: path.resolve(planCwd),
        resolvedConfigDir: planConfigDir
          ? path.resolve(planConfigDir)
          : (() => {
              try {
                return resolveCrewConfigDir(planEnv || process.env);
              } catch {
                return null;
              }
            })(),
      }
    : null;

  const rawResolved = [];
  const seen = new Set();
  for (const slice of request.slices) {
    assertOnlyKeys(slice, ALLOWED_SLICE_KEYS, 'slice');
    const id = typeof slice.id === 'string' ? slice.id : '';
    if (!slugOk(id)) {
      throw new FlashmobError('BadHandle', `slice '${id}' is not a lowercase slug`, { id });
    }
    if (isReserved(id)) {
      throw new FlashmobError('ReservedHandle', `slice '${id}' uses a reserved flashmob name`, { id });
    }
    if (seen.has(id)) {
      throw new FlashmobError('DuplicateHandle', `slice '${id}' is listed twice`, { id });
    }
    seen.add(id);
    rawResolved.push(resolveSlice(slice, forgedRegistry, forgedFsContext));
  }

  const forgedSliceCount = rawResolved.filter((s) => s.forged).length;
  if (forgedSliceCount > MAX_FORGED_SLICES_PER_PLAN) {
    throw new FlashmobError(
      'TooManyForgedSlices',
      `plan contains ${forgedSliceCount} forged slices, exceeding MAX_FORGED_SLICES_PER_PLAN (${MAX_FORGED_SLICES_PER_PLAN})`,
      { count: forgedSliceCount, max: MAX_FORGED_SLICES_PER_PLAN }
    );
  }

  // Enforce canonical Crew `pipelinePriority` stage ordering on writable build plans:
  // RainMaker (20) -> PropellerHead (30) -> Builders (NeckBeard: 40, Hipster: 50, ...) -> Read-only auditors (EdgeLord: 60+).
  const hasAnyWriter = rawResolved.some((s) => s.writes);
  const resolved = hasAnyWriter
    ? rawResolved
        .map((s, idx) => ({ slice: s, tuple: workerStageSortTuple(s, idx) }))
        .sort((a, b) => a.tuple[0] - b.tuple[0] || a.tuple[1] - b.tuple[1] || a.tuple[2] - b.tuple[2])
        .map((entry) => entry.slice)
    : rawResolved;

  const writeSets = resolved.filter((s) => s.writes).map((s) => ({ id: s.id, owns: s.owns }));
  for (let i = 0; i < writeSets.length; i += 1) {
    for (let j = i + 1; j < writeSets.length; j += 1) {
      for (const p of writeSets[i].owns) {
        if (writeSets[j].owns.some((candidate) => pathsConflict(p, candidate))) {
          throw new FlashmobError(
            'Overlap',
            `slices '${writeSets[i].id}' and '${writeSets[j].id}' both write '${p}'`,
            { left: writeSets[i].id, right: writeSets[j].id, path: p }
          );
        }
      }
    }
  }

  const hasWritableSlice = writeSets.length > 0;
  const hasRainmakerCutline = resolved.some((s) => s.basis === 'rainmaker');
  const hasCoordinatorRainmaker =
    Array.isArray(coordinatorPersonas) && coordinatorPersonas.includes('rainmaker');
  const isLevel3GatedPlan =
    topology === 'crew-rainmaker-gated' ||
    (hasWritableSlice && (hasRainmakerCutline || hasCoordinatorRainmaker));
  const effectiveZtcpMode = ztcpMode || (isLevel3GatedPlan ? 'pack-and-gate' : null);
  const ztcpPackEnabled =
    effectiveZtcpMode === 'pack-only' ||
    effectiveZtcpMode === 'pack-and-gate' ||
    effectiveZtcpMode === 'pack-gate-autofix';
  const ztcpGateEnabled =
    effectiveZtcpMode === 'gate-only' ||
    effectiveZtcpMode === 'pack-and-gate' ||
    effectiveZtcpMode === 'gate-and-autofix' ||
    effectiveZtcpMode === 'pack-gate-autofix';

  const producingSlices = resolved.filter((s) => !s.judges);
  const writableProducingSlices = producingSlices.filter((s) => s.writes);
  const uiOwningWritableSlices = writableProducingSlices.filter((s) => s.owns.some(isUiOwnedPath));
  const uiDisabled = hasWebUi === false || attachHipsterVerifier === false;
  const shouldAutoAttachHipsterVerifier =
    !uiDisabled &&
    ((attachHipsterVerifier === true && producingSlices.length > 0) ||
      (writableProducingSlices.length > 0 && (hasWebUi === true || uiOwningWritableSlices.length > 0)));
  const effectiveHasWebUi =
    hasWebUi !== undefined
      ? hasWebUi
      : shouldAutoAttachHipsterVerifier
        ? true
        : undefined;
  const effectiveWcagPreCheck =
    enableWcagPreCheck !== undefined
      ? enableWcagPreCheck
      : Boolean(shouldAutoAttachHipsterVerifier);

  const planRelPath = `.crew/flashmob/${request.name}/plan.json`;
  const ztcpSlicePacks = [];

  const allWritePaths = writeSets.flatMap((ws) => ws.owns);

  // Pre-pair writable forged slices with independent read-only verifiers (`author !== verifier`)
  // before emitting worker members so any explicit forged `verifier` slice in `request.slices`
  // that serves as a paired verifier is promoted into the `kind: 'verifier'` wave rather than
  // duplicating its handle as both `worker` and `verifier`.
  const absorbedForgedVerifierSliceIds = new Set();
  const forgedBuiltinPairings = [];
  const forgedCustomVerifierGroups = [];

  const forgedWritableProducers = resolved.filter((s) => s.forged && !s.judges && s.writes);
  if (forgedWritableProducers.length > 0) {
    const df = getDomainForge();
    const nonVerifierSlices = resolved.filter((s) => !(s.forged && s.archetype === 'verifier'));
    const nonVerifierSliceIds = new Set(nonVerifierSlices.map((s) => s.id.toLowerCase()));
    const inlineForgedVerifiers = resolved
      .filter((s) => s.forged && s.archetype === 'verifier')
      .map((s) => ({
        ...s.forgedSpec,
        id: s.persona,
        sliceId: s.id,
        personaId: s.persona,
        handle: s.display,
        code: s.hudCode,
        path: s.agentPath || s.forgedSpec.path || null,
        _inlineSliceId: s.id,
      }));
    const registryVerifiers = forgedRegistry
      ? forgedRegistry.list.filter(
          (a) =>
            String(a.archetype || '').toLowerCase() === 'verifier' &&
            !nonVerifierSliceIds.has(String(a.id || '').toLowerCase())
        )
      : [];
    const availableVerifiers = [...inlineForgedVerifiers];
    for (const rv of registryVerifiers) {
      const rvId = String(rv.id || '').toLowerCase();
      if (
        !availableVerifiers.some(
          (v) =>
            String(v.id || '').toLowerCase() === rvId ||
            (v.sliceId && String(v.sliceId).toLowerCase() === rvId)
        )
      ) {
        availableVerifiers.push(rv);
      }
    }

    const nonVerifierRegistry = forgedRegistry
      ? forgedRegistry.list.filter((a) => String(a.archetype || '').toLowerCase() !== 'verifier')
      : [];
    const reservedIds = [
      ...nonVerifierSlices.map((s) => s.id),
      ...nonVerifierSlices.map((s) => s.persona),
      ...nonVerifierRegistry.map((a) => String(a.id || '').toLowerCase()),
    ];
    const reservedHandles = [
      ...nonVerifierSlices.map((s) => s.display),
      ...nonVerifierRegistry.map((a) => String(a.handle || a.name || '')),
    ];
    const usedCodes = resolved.filter((s) => s.forged && s.hudCode).map((s) => s.hudCode);

    for (const slice of forgedWritableProducers) {
      const explicitVb = slice.verifiedBy ? slice.verifiedBy.toLowerCase() : '';
      let directInlineMatch = null;
      if (explicitVb && explicitVb !== 'none') {
        const builtinMatch = CHECKERS.find(
          (c) => c.handle === explicitVb || c.persona === explicitVb || c.skill === explicitVb
        );
        if (builtinMatch) {
          slice.forgedSpec.verifiedBy = builtinMatch.handle;
          forgedBuiltinPairings.push({ checker: builtinMatch, slice });
          continue;
        }
        const pointsToNonVerifierSlice = nonVerifierSlices.some(
          (other) =>
            other.id.toLowerCase() === explicitVb ||
            other.persona.toLowerCase() === explicitVb ||
            other.display.toLowerCase() === explicitVb
        );
        const pointsToNonVerifierSaved = nonVerifierRegistry.some(
          (ag) =>
            String(ag.id || '').toLowerCase() === explicitVb ||
            String(ag.handle || ag.name || '').toLowerCase() === explicitVb
        );
        if (pointsToNonVerifierSlice || pointsToNonVerifierSaved) {
          throw new FlashmobError(
            'InvalidVerifierTarget',
            `writable forged slice '${slice.id}' verifiedBy '${slice.verifiedBy}' references a non-verifier agent; verifiers must be read-only`,
            { id: slice.id, verifiedBy: slice.verifiedBy }
          );
        }
        directInlineMatch =
          inlineForgedVerifiers.find(
            (v) =>
              String(v.sliceId || '').toLowerCase() === explicitVb ||
              String(v.personaId || '').toLowerCase() === explicitVb ||
              String(v.handle || '').toLowerCase() === explicitVb ||
              String(v.code || '').toLowerCase() === explicitVb
          ) || null;
      }

      let pairing;
      if (directInlineMatch) {
        pairing = {
          pairingMode: 'forged-verifier',
          requiresVerifier: true,
          verifierId: directInlineMatch.personaId,
          verifierHandle: directInlineMatch.handle,
          builtinChecker: null,
          forgedVerifierSeed: null,
        };
      } else {
        const pairingSpec = {
          ...slice.forgedSpec,
          verifiedBy: slice.verifiedBy || '',
        };
        pairing = df.selectVerifierPairing(pairingSpec, {
          availableVerifiers,
          reservedIds,
          reservedHandles,
          usedCodes,
          multiArtifact: slice.owns.length > 1 || forgedWritableProducers.length > 1,
        });
      }

      if (pairing.pairingMode === 'builtin' && pairing.builtinChecker) {
        const builtinChecker = CHECKERS.find((c) => c.handle === pairing.builtinChecker) || checkerFor('edgelord');
        slice.forgedSpec.verifiedBy = builtinChecker.handle;
        forgedBuiltinPairings.push({ checker: builtinChecker, slice });
        continue;
      }

      const matchedAvail =
        directInlineMatch ||
        availableVerifiers.find(
          (v) =>
            String(v.id || '').toLowerCase() === String(pairing.verifierId || '').trim().toLowerCase() ||
            (v.sliceId && String(v.sliceId).toLowerCase() === String(pairing.verifierId || '').trim().toLowerCase()) ||
            String(v.handle || '').toLowerCase() === String(pairing.verifierHandle || '').toLowerCase()
        ) ||
        null;
      if (matchedAvail && matchedAvail._inlineSliceId) {
        absorbedForgedVerifierSliceIds.add(matchedAvail._inlineSliceId);
      }

      let vId = String(pairing.verifierId || '').trim().toLowerCase();
      const unabsorbedIds = new Set(
        resolved.filter((s) => !absorbedForgedVerifierSliceIds.has(s.id)).map((s) => s.id.toLowerCase())
      );
      // Ensure verifier member handle never collides with any unabsorbed slice ID
      if (
        matchedAvail &&
        matchedAvail._inlineSliceId &&
        unabsorbedIds.has(vId) &&
        !unabsorbedIds.has(matchedAvail._inlineSliceId.toLowerCase())
      ) {
        vId = matchedAvail._inlineSliceId.toLowerCase();
      } else if (unabsorbedIds.has(vId)) {
        let suffix = 2;
        while (unabsorbedIds.has(`${vId.slice(0, 44)}-${suffix}`)) suffix += 1;
        vId = `${vId.slice(0, 44)}-${suffix}`;
      }

      if (!vId || vId === slice.id.toLowerCase() || vId === slice.persona.toLowerCase()) {
        throw new FlashmobError(
          'SelfApproval',
          `forged slice '${slice.id}' failed independent verifier pairing (resolved '${vId}')`,
          { id: slice.id, verifierId: vId }
        );
      }

      slice.forgedSpec.verifiedBy = vId;

      const verifierSpecSource = matchedAvail || pairing.forgedVerifierSeed;
      const verifierHudCode =
        (verifierSpecSource && verifierSpecSource.code) ||
        df.deriveSafeHudCode('', pairing.verifierHandle || vId, new Set(usedCodes));
      usedCodes.push(verifierHudCode);
      const verifierSpec = {
        id: (matchedAvail && matchedAvail.personaId) || vId,
        handle: (verifierSpecSource && verifierSpecSource.handle) || pairing.verifierHandle || vId,
        code: verifierHudCode,
        domain: (verifierSpecSource && verifierSpecSource.domain) || slice.domain,
        archetype: 'verifier',
        priority:
          verifierSpecSource && Number.isInteger(verifierSpecSource.priority) && verifierSpecSource.priority >= 60
            ? verifierSpecSource.priority
            : df.FORGE_ARCHETYPES.verifier.priority,
        writesAllowed: false,
        verifiedBy: 'none',
        toolingNeed: (verifierSpecSource && verifierSpecSource.toolingNeed) || slice.toolingNeed,
        skills:
          verifierSpecSource && Array.isArray(verifierSpecSource.skills)
            ? verifierSpecSource.skills
            : slice.forgedSpec.skills,
        toolGaps: [],
        microsparkLens:
          (verifierSpecSource && verifierSpecSource.microsparkLens) ||
          `Against hard ${slice.domain} standards, which hidden error, reconciliation gap, or unverified assumption invalidates ${slice.display}'s output?`,
        anchorFocus:
          (verifierSpecSource && (verifierSpecSource.anchorFocus || verifierSpecSource.anchor_focus)) ||
          `Independent read-only domain audit of ${slice.display} (${slice.domain}).`,
        frameworks:
          verifierSpecSource && Array.isArray(verifierSpecSource.frameworks) ? verifierSpecSource.frameworks : [],
        invariants:
          verifierSpecSource && Array.isArray(verifierSpecSource.invariants) ? verifierSpecSource.invariants : [],
        antiPatterns:
          verifierSpecSource && Array.isArray(verifierSpecSource.antiPatterns) ? verifierSpecSource.antiPatterns : [],
        toolingStrategy:
          verifierSpecSource && Array.isArray(verifierSpecSource.toolingStrategy)
            ? verifierSpecSource.toolingStrategy
            : [],
        path: validateForgedAgentPath(
          (verifierSpecSource && (verifierSpecSource.path || verifierSpecSource.agentPath)) || null,
          vId,
          forgedFsContext
        ),
      };
      if (!availableVerifiers.some((v) => String(v.id || '').toLowerCase() === vId)) {
        availableVerifiers.push({ ...verifierSpec, id: vId });
      }

      const existingGroup = forgedCustomVerifierGroups.find((g) => g.handleBase === vId);
      if (existingGroup) {
        existingGroup.slices.push(slice);
      } else {
        forgedCustomVerifierGroups.push({
          handleBase: vId,
          verifierSpec,
          slices: [slice],
        });
      }
    }
  }

  const effectiveForgedCompilerWeight =
    promptWeight && promptWeight !== 'auto' ? promptWeight : 'ultra-lean';

  const members = [];
  for (const slice of resolved) {
    if (absorbedForgedVerifierSliceIds.has(slice.id)) {
      continue;
    }
    const mustNotTouch = slice.writes
      ? allWritePaths.filter((p) => !slice.owns.includes(p))
      : [...allWritePaths];
    const card = slice.sessionName
      ? buildSessionCard(slice.sessionName, slice.basis, slice.role, slice.owns, mustNotTouch, slice.doneWhen)
      : null;
    const workerSkillPath = slice.forged ? null : lookupSkillPath(skillPaths, slice.skill);
    const workerWrites = Boolean(slice.writes);
    const workerActivePersonas = slice.forged
      ? []
      : filterScopedPersonas([slice.basis], {
          writes: workerWrites,
          hasWebUi: effectiveHasWebUi,
          allowReadOnlyFence: !workerWrites,
        });
    const workerPluginDirs = slice.forged ? [] : resolvePluginDirsForPersonas(workerActivePersonas, pluginDirs);
    const workerRecommendedMaxTurns = estimatePlanMemberMaxTurns({
      kind: 'worker',
      writes: workerWrites,
      slices: resolved,
      hasWebUi: effectiveHasWebUi,
      explicitMaxTurns: maxTurns,
    });

    let ztcpPackDirective = null;
    let ztcpGateDirective = null;
    const skipCodeGatesOnPureForged = Boolean(slice.forged && slice.toolingNeed === 'none');
    if (workerWrites && !skipCodeGatesOnPureForged && (ztcpPackEnabled || ztcpGateEnabled)) {
      const packPath = `.crew/flashmob/${request.name}/packs/${slice.id}.json`;
      const htmlOwn = slice.owns.find((p) => {
        const lower = p.toLowerCase();
        return lower.endsWith('.html') || lower.endsWith('.htm');
      });
      const gateFlags = [`--plan ${planRelPath}`, `--handle ${slice.id}`];
      if (maxAddedLines !== null) gateFlags.push(`--max-added-lines ${maxAddedLines}`);
      if (maxChangedFiles !== null) gateFlags.push(`--max-files ${maxChangedFiles}`);
      if (effectiveWcagPreCheck && htmlOwn) gateFlags.push(`--wcag-html ${htmlOwn}`);
      gateFlags.push('--json');
      const gateCommand = `crew-flashmob gate ${gateFlags.join(' ')}`;

      let packSummary = null;
      if (ztcpPackEnabled) {
        const resolvedPack = contextPackResolver ? contextPackResolver(slice.id, [...slice.owns]) : null;
        packSummary = formatCompactPackSummary(resolvedPack);
        ztcpPackDirective = packSummary
          ? `ZTCP Context Pack (${packPath}): ${packSummary} (refresh via: crew-flashmob pack --plan ${planRelPath} --slice ${slice.id} --out ${packPath})`
          : `ZTCP Context Pack: pre-bake or inspect slice exports, 1-hop deps/rdeps, and tests via crew-flashmob pack --plan ${planRelPath} --slice ${slice.id} --out ${packPath} before editing`;
      }
      if (ztcpGateEnabled) {
        ztcpGateDirective =
          `Pre-Verifier Gate ($0 mandatory before waking EdgeLord/Hipster verifiers): run ${gateCommand} and fix any blockingIssues until passed===true (exit 0) before posting completion`;
      }
      ztcpSlicePacks.push({
        handle: slice.id,
        owns: [...slice.owns],
        ...(ztcpPackEnabled ? { packPath } : {}),
        ...(packSummary ? { summary: packSummary } : {}),
        ...(ztcpGateEnabled ? { gateCommand } : {}),
      });
    }

    let workerCompiledPrompt = null;
    if (slice.forged) {
      workerCompiledPrompt = compileCustomPersonaPrompt(slice.forgedSpec, {
        promptWeight: effectiveForgedCompilerWeight,
        promptStyle: resolvedCompilerStyle,
        boardCeremony: resolvedCompilerCeremony,
        ztcpMode: !skipCodeGatesOnPureForged && workerWrites ? effectiveZtcpMode : null,
        customGuidance,
        skillPaths,
      }).text;
    } else {
      const workerCompilerTarget = workerWrites
        ? slice.basis
        : (checkerFor(slice.basis) && checkerFor(slice.basis).handle) || slice.basis;
      workerCompiledPrompt =
        shouldUsePromptCompiler && canCompilePersonaId(workerCompilerTarget)
          ? compilePersonaPrompt({
              persona: workerCompilerTarget,
              promptWeight: resolvedCompilerWeight,
              promptStyle: resolvedCompilerStyle,
              boardCeremony: resolvedCompilerCeremony,
              ztcpMode: effectiveZtcpMode,
              customGuidance,
            }).text
          : null;
    }

    const forgedResolverMeta = slice.forged
      ? {
          forged: true,
          domain: slice.domain,
          archetype: slice.archetype,
          microsparkLens: slice.forgedSpec.microsparkLens,
          code: slice.hudCode,
          handle: slice.display,
        }
      : undefined;

    const brief = buildBrief({
      flashmob: request.name,
      host: request.host,
      basisPersona: slice.basis,
      display: slice.display,
      role: slice.role,
      summary: slice.summary,
      scopeLabel: workerWrites ? 'You own' : 'You inspect (read-only)',
      owns: slice.owns,
      mustNotTouch,
      doneWhen: slice.doneWhen,
      skill: slice.skill,
      skillPath: workerSkillPath,
      forgedAgentPath: slice.forged ? slice.agentPath : null,
      forgedDomain: slice.forged ? slice.domain : null,
      card,
      checks: [],
      userStyleDirective: userStyleResolver ? userStyleResolver(slice.basis, 'worker', forgedResolverMeta) : null,
      lessonsDirective: lessonsResolver ? lessonsResolver(slice.basis, 'worker', forgedResolverMeta) : null,
      microSparkDirective: microSparkResolver ? microSparkResolver(slice.basis, 'worker', forgedResolverMeta) : null,
      ztcpPackDirective,
      ztcpGateDirective,
      compiledPersonaPrompt: workerCompiledPrompt,
      recommendedMaxTurns: workerRecommendedMaxTurns,
    });
    const member = {
      handle: slice.id,
      kind: 'worker',
      personaId: slice.persona,
      displayName: slice.display,
      role: slice.role,
      ephemeral: slice.ephemeral,
      skill: slice.skill,
      basisPersona: slice.basis,
      writes: workerWrites,
      writesForcedOff: Boolean(slice.writesForcedOff),
      spawn: spawnFor(request.host, workerWrites, slice.ephemeral || Boolean(slice.forged)),
      owns: [...slice.owns],
      mustNotTouch,
      doneWhen: slice.doneWhen,
      brief,
      checks: [],
      activePersonas: workerActivePersonas,
      pluginDirs: workerPluginDirs,
      recommendedMaxTurns: workerRecommendedMaxTurns,
    };
    if (slice.ephemeral) member.version = SESSION_VERSION;
    if (card) member.sessionCard = card;
    if (workerSkillPath) member.skillPath = workerSkillPath;
    if (slice.forged) {
      member.forged = true;
      member.domain = slice.domain;
      member.archetype = slice.archetype;
      member.priority = slice.priority;
      member.hudCode = slice.hudCode;
      member.toolingNeed = slice.toolingNeed;
      if (slice.agentPath) member.agentPath = slice.agentPath;
    }
    members.push(member);
  }

  const groups = [];
  for (const slice of producingSlices) {
    if (slice.forged) continue;
    const checker = checkerFor(slice.basis);
    if (!checker) {
      throw new FlashmobError(
        'SessionBasis',
        `producing slice '${slice.id}' basis '${slice.basis}' has no registered verifier`,
        { id: slice.id, basis: slice.basis }
      );
    }
    const existing = groups.find((g) => g.checker.handle === checker.handle);
    if (existing) existing.slices.push(slice);
    else groups.push({ checker, slices: [slice] });
  }
  for (const { checker, slice } of forgedBuiltinPairings) {
    const existing = groups.find((g) => g.checker.handle === checker.handle);
    if (existing) {
      if (!existing.slices.some((s) => s.id === slice.id)) existing.slices.push(slice);
    } else {
      groups.push({ checker, slices: [slice] });
    }
  }

  // On explicit Level 3 (`topology === 'crew-rainmaker-gated'`), ensure `edgelord-redteam`
  // is staged in the read-only verifier wave covering writable producing slices.
  if (topology === 'crew-rainmaker-gated' && producingSlices.length > 0) {
    const edgelordChecker = checkerFor('edgelord');
    const hasEdgelordWorkerOrVerifier =
      resolved.some((s) => s.basis === 'edgelord') ||
      groups.some((g) => g.checker.handle === 'edgelord-redteam');
    if (edgelordChecker && !hasEdgelordWorkerOrVerifier) {
      const targetWritable = producingSlices.filter((s) => s.writes);
      groups.push({
        checker: edgelordChecker,
        slices: targetWritable.length > 0 ? targetWritable : producingSlices,
        autoAttached: 'edgelord-redteam',
      });
    }
  }

  // Auto-attach `hipster-verifier` on UI workloads (`--ui` / `hasWebUi: true` /
  // `attachHipsterVerifier: true` / `.html|.css|.jsx|.tsx|.vue|.svelte` in owned paths),
  // staged strictly after builders (`NeckBeard: 40` / `Hipster: 50` -> `EdgeLord: 60` / `hipster-verifier`).
  if (shouldAutoAttachHipsterVerifier) {
    const hipsterChecker = checkerFor('hipster');
    if (hipsterChecker) {
      const explicitUiFlag = attachHipsterVerifier === true || hasWebUi === true;
      const fallbackTargets =
        writableProducingSlices.length > 0 ? writableProducingSlices : producingSlices;
      const targetUiSlices =
        uiOwningWritableSlices.length > 0
          ? uiOwningWritableSlices
          : explicitUiFlag
            ? fallbackTargets
            : [];
      if (targetUiSlices.length > 0) {
        const existingHipsterGroup = groups.find((g) => g.checker.handle === hipsterChecker.handle);
        if (existingHipsterGroup) {
          for (const uiSlice of targetUiSlices) {
            if (!existingHipsterGroup.slices.some((s) => s.id === uiSlice.id)) {
              existingHipsterGroup.slices.push(uiSlice);
              existingHipsterGroup.autoAttachedUi = true;
            }
          }
        } else {
          groups.push({
            checker: hipsterChecker,
            slices: [...targetUiSlices],
            autoAttachedUi: true,
          });
        }
      }
    }
  }

  for (const group of groups) {
    const { checker, slices, autoAttachedUi } = group;
    for (let groupIdx = 0; groupIdx * VERIFIER_GROUP < slices.length; groupIdx += 1) {
      const chunk = slices.slice(groupIdx * VERIFIER_GROUP, (groupIdx + 1) * VERIFIER_GROUP);
      const handle = groupIdx === 0 ? checker.handle : `${checker.handle}-${groupIdx + 1}`;
      const checks = chunk.map((s) => s.id);
      const owns = chunk.flatMap((s) => s.owns);
      const display = officialHandle(checker.persona) || checker.persona;
      const summary =
        checker.handle === 'hipster-verifier' && (autoAttachedUi || effectiveWcagPreCheck)
          ? `Check ${englishList(checks)} for Desktop (1440x900) & Mobile (390x844) visual layout, zero horizontal overflow, WCAG 2.1 AA contrast (>= 4.5:1 normal text, >= 3.0:1 large text), and report problems to the worker who owns each path.`
          : `Check ${englishList(checks)} and report problems to the worker who owns each path.`;
      const doneWhen = 'Report each problem to the owning worker. Do not change files.';
      const verifierSkillPath = lookupSkillPath(skillPaths, checker.skill);
      const verifierActivePersonas = filterScopedPersonas([checker.persona], {
        writes: false,
        hasWebUi: effectiveHasWebUi,
        allowReadOnlyFence: true,
      });
      const verifierPluginDirs = resolvePluginDirsForPersonas(verifierActivePersonas, pluginDirs);
      const verifierRecommendedMaxTurns = estimatePlanMemberMaxTurns({
        kind: 'verifier',
        writes: false,
        slices: resolved,
        hasWebUi: effectiveHasWebUi,
        explicitMaxTurns: maxTurns,
      });
      const verifierCompilerTarget = canCompilePersonaId(checker.handle)
        ? checker.handle
        : checker.persona;
      const verifierCompiledPrompt =
        shouldUsePromptCompiler && canCompilePersonaId(verifierCompilerTarget)
          ? compilePersonaPrompt({
              persona: verifierCompilerTarget,
              promptWeight: resolvedCompilerWeight,
              promptStyle: resolvedCompilerStyle,
              boardCeremony: resolvedCompilerCeremony,
              ztcpMode: effectiveZtcpMode,
              customGuidance,
            }).text
          : null;
      const brief = buildBrief({
        flashmob: request.name,
        host: request.host,
        basisPersona: checker.persona,
        display,
        role: checker.role,
        summary,
        scopeLabel: 'You check',
        owns,
        mustNotTouch: [...allWritePaths],
        doneWhen,
        skill: checker.skill,
        skillPath: verifierSkillPath,
        card: null,
        checks,
        userStyleDirective: userStyleResolver ? userStyleResolver(checker.persona, 'verifier') : null,
        lessonsDirective: lessonsResolver ? lessonsResolver(checker.persona, 'verifier') : null,
        microSparkDirective: microSparkResolver ? microSparkResolver(checker.persona, 'verifier') : null,
        compiledPersonaPrompt: verifierCompiledPrompt,
        recommendedMaxTurns: verifierRecommendedMaxTurns,
      });
      const verifierMember = {
        handle,
        kind: 'verifier',
        personaId: checker.persona,
        displayName: display,
        role: checker.role,
        ephemeral: false,
        skill: checker.skill,
        basisPersona: checker.persona,
        writes: false,
        writesForcedOff: false,
        spawn: spawnFor(request.host, false, false),
        owns,
        mustNotTouch: [...allWritePaths],
        doneWhen,
        brief,
        checks,
        activePersonas: verifierActivePersonas,
        pluginDirs: verifierPluginDirs,
        recommendedMaxTurns: verifierRecommendedMaxTurns,
      };
      if (verifierSkillPath) verifierMember.skillPath = verifierSkillPath;
      members.push(verifierMember);
    }
  }

  for (const fGroup of forgedCustomVerifierGroups) {
    const { handleBase, verifierSpec, slices } = fGroup;
    for (let groupIdx = 0; groupIdx * VERIFIER_GROUP < slices.length; groupIdx += 1) {
      const chunk = slices.slice(groupIdx * VERIFIER_GROUP, (groupIdx + 1) * VERIFIER_GROUP);
      const handle = groupIdx === 0 ? handleBase : `${handleBase}-${groupIdx + 1}`;
      const checks = chunk.map((s) => s.id);
      if (checks.some((cId) => cId.toLowerCase() === handle.toLowerCase() || cId.toLowerCase() === verifierSpec.id.toLowerCase())) {
        throw new FlashmobError(
          'SelfApproval',
          `forged verifier '${handle}' cannot verify its own slice`,
          { verifier: handle, checks }
        );
      }
      const owns = chunk.flatMap((s) => s.owns);
      const summary = `Check ${englishList(checks)} against ${verifierSpec.domain} standards and report problems to the worker who owns each path.`;
      const doneWhen = 'Report each problem to the owning worker. Do not change files.';
      const verifierRecommendedMaxTurns = estimatePlanMemberMaxTurns({
        kind: 'verifier',
        writes: false,
        slices: resolved,
        hasWebUi: effectiveHasWebUi,
        explicitMaxTurns: maxTurns,
      });
      const verifierCompiledPrompt = compileCustomPersonaPrompt(verifierSpec, {
        promptWeight: effectiveForgedCompilerWeight,
        promptStyle: resolvedCompilerStyle,
        boardCeremony: resolvedCompilerCeremony,
        ztcpMode: null,
        customGuidance,
        skillPaths,
      }).text;
      const forgedVerifierMeta = {
        forged: true,
        domain: verifierSpec.domain,
        archetype: 'verifier',
        microsparkLens: verifierSpec.microsparkLens,
        code: verifierSpec.code,
        handle: verifierSpec.handle,
      };
      const brief = buildBrief({
        flashmob: request.name,
        host: request.host,
        basisPersona: verifierSpec.id,
        display: verifierSpec.handle,
        role: 'audit',
        summary,
        scopeLabel: 'You check',
        owns,
        mustNotTouch: [...allWritePaths],
        doneWhen,
        skill: verifierSpec.id,
        skillPath: null,
        forgedAgentPath: verifierSpec.path || null,
        forgedDomain: verifierSpec.domain,
        card: null,
        checks,
        userStyleDirective: userStyleResolver
          ? userStyleResolver(verifierSpec.id, 'verifier', forgedVerifierMeta)
          : null,
        lessonsDirective: lessonsResolver
          ? lessonsResolver(verifierSpec.id, 'verifier', forgedVerifierMeta)
          : null,
        microSparkDirective: microSparkResolver
          ? microSparkResolver(verifierSpec.id, 'verifier', forgedVerifierMeta)
          : null,
        compiledPersonaPrompt: verifierCompiledPrompt,
        recommendedMaxTurns: verifierRecommendedMaxTurns,
      });
      const verifierMember = {
        handle,
        kind: 'verifier',
        personaId: verifierSpec.id,
        displayName: verifierSpec.handle,
        role: 'audit',
        ephemeral: false,
        skill: verifierSpec.id,
        basisPersona: verifierSpec.id,
        writes: false,
        writesForcedOff: false,
        spawn: spawnFor(request.host, false, true),
        owns,
        mustNotTouch: [...allWritePaths],
        doneWhen,
        brief,
        checks,
        activePersonas: [],
        pluginDirs: [],
        recommendedMaxTurns: verifierRecommendedMaxTurns,
        forged: true,
        domain: verifierSpec.domain,
        archetype: 'verifier',
        priority: verifierSpec.priority,
        hudCode: verifierSpec.code,
        toolingNeed: verifierSpec.toolingNeed,
      };
      if (verifierSpec.path) verifierMember.agentPath = verifierSpec.path;
      members.push(verifierMember);
    }
  }

  const rawCoordinatorPersonas = coordinatorPersonas
    ? ['flashmob', ...coordinatorPersonas]
    : hasRainmakerCutline || topology === 'crew-rainmaker-gated'
      ? ['flashmob', 'rainmaker']
      : ['flashmob'];
  const monitorActivePersonas = filterScopedPersonas(rawCoordinatorPersonas, {
    writes: hasWritableSlice,
    hasWebUi: effectiveHasWebUi,
    allowReadOnlyFence: false,
  });
  const monitorPluginDirs = resolvePluginDirsForPersonas(monitorActivePersonas, pluginDirs);

  const planRecommendedMaxTurns = members.reduce(
    (maxVal, m) => Math.max(maxVal, Number(m && m.recommendedMaxTurns) || 0),
    estimatePlanMemberMaxTurns({
      kind: 'worker',
      writes: hasWritableSlice,
      slices: resolved,
      hasWebUi: effectiveHasWebUi,
      explicitMaxTurns: maxTurns,
    })
  );

  const preVerifierGateAllArgs = [`--plan ${planRelPath}`, '--handle all'];
  if (maxAddedLines !== null) preVerifierGateAllArgs.push(`--max-added-lines ${maxAddedLines}`);
  if (maxChangedFiles !== null) preVerifierGateAllArgs.push(`--max-files ${maxChangedFiles}`);
  preVerifierGateAllArgs.push('--json');
  const preVerifierGateCommand = `crew-flashmob gate ${preVerifierGateAllArgs.join(' ')}`;

  const monitorBrief = ztcpGateEnabled
    ? `You are the monitor. Do not start a separate agent. Before waking EdgeLord or Hipster read-only verifiers, enforce the $0 pre-verifier gate (${preVerifierGateCommand} -> passed===true). Between waves, a missing post gets one smaller retry, then a stop.`
    : 'You are the monitor. Do not start a separate agent. Between waves, a missing post gets one smaller retry, then a stop.';

  members.push({
    handle: 'monitor',
    kind: 'monitor',
    personaId: 'coordinator',
    displayName: 'Coordinator',
    role: 'monitor',
    ephemeral: false,
    skill: 'coordinator',
    basisPersona: 'coordinator',
    writes: false,
    writesForcedOff: false,
    spawn: 'coordinator',
    owns: [],
    mustNotTouch: [],
    doneWhen: 'If a wave returns no board post, ask that owner once for a smaller slice, then stop.',
    brief: monitorBrief,
    checks: [],
    activePersonas: monitorActivePersonas,
    pluginDirs: monitorPluginDirs,
    recommendedMaxTurns: planRecommendedMaxTurns,
  });

  const separateWorkingCopies = writeSets.length > 1;
  const board = seedBoard(request.name, members);
  const gitTrailer = formatGitTrailer(members);
  const hasOfficialPersona = members.some(
    (m) => m && m.kind !== 'monitor' && !m.ephemeral && officialHandle(m.personaId) !== null
  );
  const provenanceBadge = hasOfficialPersona ? BUILT_WITH_CREW_BADGE_MD : null;
  const planActivePersonas = filterScopedPersonas(
    [
      ...monitorActivePersonas,
      ...members.filter((m) => m.kind !== 'monitor').flatMap((m) => m.activePersonas || []),
    ],
    {
      writes: hasWritableSlice,
      hasWebUi: effectiveHasWebUi,
      allowReadOnlyFence: !hasWritableSlice,
    }
  );
  const planPluginDirs = resolvePluginDirsForPersonas(planActivePersonas, pluginDirs);

  const planObj = {
    name: request.name,
    host: request.host,
    coordinatorDoesTheWork: false,
    separateWorkingCopies,
    hostRule: hostRule(request.host, separateWorkingCopies),
    gitTrailer,
    provenanceBadge,
    activePersonas: planActivePersonas,
    pluginDirs: planPluginDirs,
    recommendedMaxTurns: planRecommendedMaxTurns,
    members,
    board,
  };

  if (effectiveSchedulingMode === 'pull-queue') {
    const effectiveActiveConcurrency = Math.min(
      resolved.length,
      Math.max(
        1,
        Math.min(
          MAX_ACTIVE_CONCURRENCY,
          activeConcurrency !== null ? activeConcurrency : DEFAULT_PULL_QUEUE_CONCURRENCY
        )
      )
    );
    planObj.schedulingMode = 'pull-queue';
    planObj.activeConcurrency = effectiveActiveConcurrency;
    planObj.maxSlices = effectiveMaxSlices;
    planObj.maxPosts = MAX_SCALED_POSTS;
    planObj.integrationVerifierRequired = writableProducingSlices.length > MAX_SLICES;
  }

  if (effectiveZtcpMode !== null) {
    planObj.ztcpMode = effectiveZtcpMode;
    planObj.ztcp = {
      mode: effectiveZtcpMode,
      packEnabled: ztcpPackEnabled,
      gateEnabled: ztcpGateEnabled,
      preVerifierGateRequired: ztcpGateEnabled && hasWritableSlice,
      enableWcagPreCheck: effectiveWcagPreCheck,
      preVerifierGateCommand: ztcpGateEnabled && hasWritableSlice ? preVerifierGateCommand : null,
      slicePacks: ztcpSlicePacks,
    };
  }

  if (forgeMode !== null) {
    planObj.forgeMode = forgeMode;
  }

  if (includeExecutionPolicy || hostCapabilities || effectiveConfig) {
    const { enrichPlanWithExecutionPolicy } = require('./host-capabilities');
    enrichPlanWithExecutionPolicy(planObj, {
      capabilities: hostCapabilities,
      effectiveConfig,
      hasWebUi: Boolean(effectiveHasWebUi),
    });
  }

  return planObj;
}

module.exports = {
  BOARD_OPEN_PREFIX,
  BOARD_CLOSE,
  SESSION_VERSION,
  MAX_SLICES,
  MAX_FORGED_SLICES_PER_PLAN,
  SUPPORTS_FORGE_PLAN_OPTIONS,
  MAX_SCALED_SLICES,
  MAX_ACTIVE_CONCURRENCY,
  DEFAULT_PULL_QUEUE_CONCURRENCY,
  MAX_POSTS,
  MAX_SCALED_POSTS,
  VALID_SCHEDULING_MODES,
  CREW_SITE_URL,
  CREW_STAMP_IMAGE_URL,
  BUILT_WITH_CREW_BADGE_MD,
  VALID_HOSTS,
  VALID_PLAN_TOPOLOGIES,
  VALID_ZTCP_MODES,
  UI_OWNED_EXTENSIONS,
  FLASHMOB_PIPELINE_PRIORITY,
  OFFICIAL_HANDLES,
  LANE_SPECS,
  CHECKERS,
  READ_ONLY_FENCE_PERSONAS,
  NON_CODE_ONLY_PERSONAS,
  FlashmobError,
  normalizePersonaMountId,
  filterScopedPersonas,
  collectFlashmobRequestSkills,
  collectFlashmobRequestPersonas,
  formatGitTrailer,
  planFlashmob,
  parseBoard,
  validateBoardPostInput,
  appendBoardPost,
  normalizePath,
  pathsConflict,
  isSourceCodePath,
  isUiOwnedPath,
  recommendEngineeringLaneForCodePath,
  slugOk,
};
