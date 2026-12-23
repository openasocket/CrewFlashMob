'use strict';
/**
 * Zero-dependency Graph-Scored Personalized Message Feed ("For You" Router)
 * and Atomic Cursor Store (`lib/board-feed.js`) for CrewFlashMob.
 *
 * Eliminates O(N^2) board broadcast noise, prompt KV-cache prefix invalidation
 * from mid-turn chatter, cold-start amnesia for Wave 2+ / Stage 2+ workers,
 * and bloated all-subsystems dossier dumps on large repositories:
 *
 * 1. `scorePostForAgent(post, agent, graphIndex, swarmStats)`:
 *    Strictly O(N) linear scanner (zero backtracking regexes) extracting
 *    `@mentions`, `post.to`, tags (`[PUSHBACK]`, `[BLOCKED]`, `[REJECTED]`,
 *    `[CONTRACT]`, `FINDING`, `EDGE_ASSUMPTION`, `ANOMALY`, `DOSSIER`), cited
 *    repo paths, and persona specialty domain signals.
 *    - URGENT tier (always surfaces regardless of swarm size):
 *      * `post.to === agent.handle` or `@mention`: +100
 *      * `[PUSHBACK]` / `[BLOCKED]` / `[REJECTED]` targeting slice: +95
 *      * coordinator `[CONTRACT]` pin (max 3 active pins; non-coordinator rejected): +90
 *      * cites a repo file inside `agent.owns`: +85
 *    - DIGEST tier:
 *      * cites a 1-hop `.crew/graph.json` (or static-import) caller/callee of `agent.owns`: +65
 *      * `EDGE_ASSUMPTION` touching agent's subsystem: +60
 *      * persona specialty domain match: +35
 *      * cites a 2-hop graph neighbor of `agent.owns`: +25
 *      * actionable `FINDING` / high-or-critical `ANOMALY` paired with graph/domain signal: +15
 *    - DROPPED tier:
 *      * non-urgent post below `cutoff = 30 + Math.floor(Math.log2(Math.max(2, activeAgentCount)) * 12)`
 *
 * 2. `buildAgentFeed({ boardPath, plan, handle, sincePost, urgentOnly, maxBytes = 4096, cwd, graphPath, advanceCursor })`:
 *    Reads/updates `.crew/flashmob/<slug>/cursors.json` atomically (`0o600`,
 *    fail-closed against symlinks under `withExclusiveLock`), enforces strict
 *    `<= maxBytes` (`<= 4 KiB` default, `<= 8 KiB` ceiling), and emits 0 bytes
 *    (`emitBytes: 0`, `bytes: 0`) when `urgentOnly: true` and `urgent.length === 0`
 *    to preserve 100% prompt KV-cache prefix hits.
 */

const fs = require('fs');
const path = require('path');
const {
  OFFICIAL_HANDLES,
  LANE_SPECS,
  CHECKERS,
  FlashmobError,
  normalizePath,
  parseBoard,
  slugOk,
} = require('./flashmob');
const {
  isRejectionVerdictBody,
  normalizeAuditPlanInput,
  selectNormalizedPlanForBoard,
  parseRosterFromBoard,
} = require('./board-audit');
const {
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  readRegularFileBounded,
  writeAtomicNoFollow,
  withExclusiveLock,
} = require('./fs-safe');
const {
  REDACTION_TOKENS,
  isValidLuhnPan,
  redactGovernanceText,
  redactBoardText,
  redactGovernancePlanPaths,
} = require('./board-redaction');

let toonFormatMod = null;
function loadToonFormatLazy() {
  if (!toonFormatMod) {
    toonFormatMod = require('./toon-format');
  }
  return toonFormatMod;
}

const BOARD_FEED_SCHEMA_VERSION = 1;
const CURSORS_SCHEMA_VERSION = 1;
const DEFAULT_FEED_MAX_BYTES = 4096;
const MIN_FEED_MAX_BYTES = 256;
const MAX_FEED_CLI_OUTPUT_BYTES = 8192;
const MAX_ACTIVE_CONTRACT_PINS = 3;
const MAX_BOARD_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CURSORS_FILE_BYTES = 512 * 1024;
const MAX_GRAPH_FILE_BYTES = 32 * 1024 * 1024;
const MAX_FALLBACK_SCAN_FILES = 1500;
const MAX_FALLBACK_SCAN_FILE_BYTES = 256 * 1024;
const MAX_FALLBACK_SCAN_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_EXTRACTED_PATHS_PER_POST = 128;
const MAX_EXTRACTED_WORDS_PER_POST = 2048;
const MAX_CITED_PATHS_IN_ITEM = 4;

const GRAPH_CANDIDATE_REL_PATHS = Object.freeze([
  { rel: path.join('.crew', 'graph.json'), source: 'crew-graph' },
  { rel: path.join('.propellerhead-graph', 'graph.json'), source: 'propeller-graph' },
  { rel: path.join('rustygraphify-out', 'graph.json'), source: 'rustygraphify' },
]);

const CONTAINER_DIRS = new Set([
  'src',
  'lib',
  'packages',
  'pkg',
  'apps',
  'crates',
  'services',
  'modules',
  'internal',
  'cmd',
  'electron',
  'frontend',
  'backend',
  'server',
  'client',
  'shared',
  'core',
  'test',
  'tests',
  'scripts',
  'examples',
  'hooks',
  'bin',
]);

const SKIP_SCAN_DIRS = new Set([
  '.git',
  '.crew',
  '.local',
  '.maestro',
  '.claude',
  '.codex',
  '.cursor',
  '.gemini',
  '.grok',
  '.worktrees',
  'worktrees',
  'node_modules',
  'dist',
  'build',
  'target',
  'coverage',
  '__pycache__',
  '.next',
  '.turbo',
]);

const KNOWN_SOURCE_EXTENSIONS = new Set([
  '.js',
  '.cjs',
  '.mjs',
  '.ts',
  '.tsx',
  '.jsx',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.rb',
  '.php',
  '.cs',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
  '.swift',
  '.sql',
  '.json',
  '.yaml',
  '.yml',
  '.toml',
  '.md',
  '.html',
  '.css',
  '.scss',
  '.vue',
  '.svelte',
  '.sh',
]);

const PUSHBACK_BRACKET_TAGS = new Set([
  'PUSHBACK',
  'BLOCKED',
  'BLOCK',
  'REJECTED',
  'REJECT',
  'FAIL',
  'FAILED',
  'CHANGES-REQUESTED',
  'NACK',
  'NO-GO',
]);

const PERSONA_SPECIALTY_DOMAINS = Object.freeze({
  tinfoil: Object.freeze({
    domains: Object.freeze(['security', 'appsec']),
    keywords: Object.freeze([
      'security', 'appsec', 'auth', 'authentication', 'authorization', 'xss', 'csrf',
      'sqli', 'injection', 'exec', 'execsync', 'shell', 'sanitize', 'escape', 'traversal',
      'symlink', 'permission', 'privilege', 'preload', 'sandbox', 'ipc', 'secret',
      'vulnerability', 'exploit', 'bypass', 'trust', 'untrusted', 'ssrf', 'rce',
    ]),
  }),
  cipherpunk: Object.freeze({
    domains: Object.freeze(['crypto', 'security']),
    keywords: Object.freeze([
      'crypto', 'cipher', 'hash', 'hmac', 'sha1', 'sha256', 'md5', 'jwt', 'jwk', 'tls',
      'mtls', 'certificate', 'x509', 'kdf', 'pbkdf2', 'scrypt', 'argon2', 'kem', 'ml-kem',
      'signature', 'encrypt', 'decrypt', 'encryption', 'nonce', 'envelope', 'keychain',
      'timingsafeequal', 'webcrypto',
    ]),
  }),
  edgelord: Object.freeze({
    domains: Object.freeze(['audit', 'security', 'reliability', 'concurrency']),
    keywords: Object.freeze([
      'race', 'deadlock', 'lock', 'concurrency', 'concurrent', 'overflow', 'redos',
      'timeout', 'boundary', 'fuzz', 'panic', 'crash', 'corruption', 'retry',
      'idempotent', 'idempotency', 'atomic', 'invariant', 'adversarial', 'seam',
      'mismatch', 'toctou', 'reentrancy', 'starvation',
    ]),
  }),
  redline: Object.freeze({
    domains: Object.freeze(['policy', 'compliance', 'security']),
    keywords: Object.freeze([
      'license', 'gpl', 'agpl', 'lgpl', 'compliance', 'gdpr', 'hipaa', 'soc2', 'pii',
      'retention', 'consent', 'privacy', 'policy', 'attribution', 'sbom', 'cbom',
      'regulatory', 'legal', 'audit-log',
    ]),
  }),
  propellerhead: Object.freeze({
    domains: Object.freeze(['architecture', 'scalability', 'decompose']),
    keywords: Object.freeze([
      'architecture', 'scalability', 'graph', 'coupling', 'cycle', 'dependency',
      'fan-in', 'fanin', 'hub', 'schema', 'interface', 'contract', 'subsystem',
      'complexity', 'bottleneck', 'cache', 'memory', 'throughput', 'partition', 'shard',
    ]),
  }),
  neckbeard: Object.freeze({
    domains: Object.freeze(['implement', 'scalability', 'reliability', 'systems']),
    keywords: Object.freeze([
      'implement', 'leak', 'process', 'stream', 'buffer', 'sqlite', 'database', 'query',
      'transaction', 'lockfile', 'filesystem', 'posix', 'signal', 'regression',
      'handler', 'middleware', 'api', 'endpoint', 'refactor',
    ]),
  }),
  infrasmith: Object.freeze({
    domains: Object.freeze(['infra', 'scalability', 'ci', 'build']),
    keywords: Object.freeze([
      'infra', 'docker', 'dockerfile', 'container', 'workflow', 'ci', 'cd', 'build',
      'bundle', 'manifest', 'release', 'hook', 'deploy', 'deployment', 'k8s',
      'kubernetes', 'terraform', 'packaging', 'pipeline',
    ]),
  }),
  hipster: Object.freeze({
    domains: Object.freeze(['usability', 'ui', 'ux', 'experience']),
    keywords: Object.freeze([
      'usability', 'ui', 'ux', 'css', 'layout', 'contrast', 'a11y', 'aria', 'focus',
      'keyboard', 'modal', 'dialog', 'component', 'theme', 'responsive', 'animation',
      'svg', 'html', 'render', 'viewport', 'button',
    ]),
  }),
  userchamp: Object.freeze({
    domains: Object.freeze(['usability', 'support', 'ux', 'product']),
    keywords: Object.freeze([
      'usability', 'cli', 'help', 'flag', 'onboarding', 'troubleshoot', 'recovery',
      'fallback', 'error-message', 'accessibility', 'support', 'triage', 'workflow',
      'guidance', 'ux',
    ]),
  }),
  measureup: Object.freeze({
    domains: Object.freeze(['metrics', 'scalability', 'telemetry']),
    keywords: Object.freeze([
      'metric', 'metrics', 'telemetry', 'benchmark', 'latency', 'p95', 'token', 'tokens',
      'cost', 'vvu', 'coverage', 'slo', 'dashboard', 'counter', 'histogram', 'trace',
      'observability', 'profiling',
    ]),
  }),
  rainmaker: Object.freeze({
    domains: Object.freeze(['product', 'value']),
    keywords: Object.freeze([
      'product', 'value', 'cutline', 'scope', 'roi', 'outcome', 'bloat', 'dead-code',
      'priority', 'feature-flag', 'adoption', 'monetization',
    ]),
  }),
  headhoncho: Object.freeze({
    domains: Object.freeze(['architecture', 'product', 'governance']),
    keywords: Object.freeze([
      'governance', 'decision', 'override', 'readiness', 'posture', 'strategy',
      'cutover', 'executive', 'architecture', 'risk-grade',
    ]),
  }),
  pacemaker: Object.freeze({
    domains: Object.freeze(['progress', 'delivery']),
    keywords: Object.freeze([
      'progress', 'wave', 'milestone', 'blocker', 'schedule', 'velocity', 'stall',
      'checkpoint', 'coordination', 'deadline',
    ]),
  }),
  storyteller: Object.freeze({
    domains: Object.freeze(['product', 'narrative', 'docs']),
    keywords: Object.freeze([
      'docs', 'documentation', 'readme', 'spec', 'changelog', 'release-notes', 'guide',
      'tutorial', 'narrative', 'example',
    ]),
  }),
  cloutchaser: Object.freeze({
    domains: Object.freeze(['product', 'growth']),
    keywords: Object.freeze([
      'growth', 'launch', 'badge', 'seo', 'adoption', 'conversion', 'showcase',
      'distribution', 'landing',
    ]),
  }),
  dealmaker: Object.freeze({
    domains: Object.freeze(['product', 'sales']),
    keywords: Object.freeze([
      'sales', 'enterprise', 'sla', 'procurement', 'pricing', 'packaging', 'tenancy',
      'tier', 'contract-terms',
    ]),
  }),
});

const ROLE_TO_PERSONA_FALLBACK = Object.freeze({
  value: 'rainmaker',
  decompose: 'propellerhead',
  implement: 'neckbeard',
  experience: 'hipster',
  audit: 'edgelord',
  infra: 'infrasmith',
  policy: 'redline',
  support: 'userchamp',
  narrative: 'storyteller',
  growth: 'cloutchaser',
  metrics: 'measureup',
  sales: 'dealmaker',
  progress: 'pacemaker',
  appsec: 'tinfoil',
  crypto: 'cipherpunk',
  review: 'neckbeard',
  verify: 'cipherpunk',
  triage: 'userchamp',
});

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function hasDotDotSegment(rawPath) {
  const segments = String(rawPath).split(/[\\/]+/);
  for (let i = 0; i < segments.length; i += 1) {
    if (segments[i] === '..') return true;
  }
  return false;
}

function sanitizeBoundedText(raw, maxLen = 240) {
  const str = String(raw ?? '').trim();
  if (!str) return '';
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      if (!prevSpace && out.length > 0) {
        out += ' ';
        prevSpace = true;
      }
    } else {
      out += str[i];
      prevSpace = false;
    }
    if (out.length > maxLen + 8) break;
  }
  const trimmed = out.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

function toSubsystemSlug(raw, fallback = '') {
  const s = String(raw ?? '').toLowerCase();
  let out = '';
  let prevDash = false;
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    const isAlnum = (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
    if (isAlnum) {
      out += s[i];
      prevDash = false;
    } else if (!prevDash && out.length > 0) {
      out += '-';
      prevDash = true;
    }
    if (out.length >= 42) break;
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  if (!out) return fallback;
  return out;
}

function deriveSubsystemKeysForPath(relPath) {
  const norm = normalizePath(relPath);
  if (!norm) return [];
  const segs = norm.split('/').filter(Boolean);
  if (segs.length === 0) return [];
  const keys = new Set();
  if (segs.length === 1) {
    const base = path.posix.basename(segs[0], path.posix.extname(segs[0]));
    const s = toSubsystemSlug(base);
    if (s) keys.add(s);
    keys.add('root');
    return [...keys];
  }
  const first = segs[0].toLowerCase();
  const firstSlug = toSubsystemSlug(first);
  if (firstSlug) keys.add(firstSlug);
  if (CONTAINER_DIRS.has(first) && segs.length >= 2) {
    const secondBase = path.posix.basename(segs[1], path.posix.extname(segs[1]));
    const combined = toSubsystemSlug(`${segs[0]}-${secondBase}`);
    const subOnly = toSubsystemSlug(secondBase);
    if (combined) keys.add(combined);
    if (subOnly) keys.add(subOnly);
  }
  return [...keys];
}

/**
 * Adaptive score threshold:
 *   `cutoff = 30 + Math.floor(Math.log2(Math.max(2, activeAgentCount)) * 12)`
 * Permissive at small N (42 at N=2, 66 at N=8) and sheds >= 60% noise at N >= 50 (97 at N=50, 109 at N=100).
 */
function computeAdaptiveCutoff(activeAgentCount = 2) {
  const numeric = Number(activeAgentCount);
  const clamped = Number.isFinite(numeric) ? Math.max(2, Math.floor(numeric)) : 2;
  return 30 + Math.floor(Math.log2(clamped) * 12);
}

function isSlugCharCode(code) {
  return (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 45;
}

function isHandlePrefixBoundaryCode(code) {
  // Reject `@mention` inside emails or paths (`alice@example.com`, `pkg/@scope/mod`)
  return !(
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 46 ||
    code === 95 ||
    code === 47 ||
    code === 92 ||
    code === 45
  );
}

function isTokenDelimiterCode(code) {
  return (
    code <= 0x20 ||
    code === 0x7f ||
    code === 0x60 || // `
    code === 0x22 || // "
    code === 0x27 || // '
    code === 0x28 || // (
    code === 0x29 || // )
    code === 0x5b || // [
    code === 0x5d || // ]
    code === 0x7b || // {
    code === 0x7d || // }
    code === 0x3c || // <
    code === 0x3e || // >
    code === 0x2c || // ,
    code === 0x3b || // ;
    code === 0x7c    // |
  );
}

function parseCandidateRepoPathToken(rawToken) {
  if (!rawToken || rawToken.length < 2 || rawToken.length > 260) return null;
  let tok = rawToken;

  // Strip `location=` or `file=` or `path=` key prefix if attached
  const eqIdx = tok.indexOf('=');
  if (eqIdx > 0 && eqIdx <= 16) {
    const key = tok.slice(0, eqIdx).toLowerCase();
    if (key === 'location' || key === 'file' || key === 'path' || key === 'target') {
      tok = tok.slice(eqIdx + 1);
    } else {
      return null;
    }
  }

  // Skip URLs and schemes (`https://...`, `file://...`, `sidecar://...`)
  if (tok.includes('://') || tok.startsWith('mailto:') || tok.startsWith('@')) {
    return null;
  }

  while (tok.startsWith('./')) {
    tok = tok.slice(2);
  }

  // Strip trailing `#L10-L20` anchor
  const hashIdx = tok.indexOf('#');
  if (hashIdx > 0) {
    tok = tok.slice(0, hashIdx);
  }

  // Strip trailing `:line` or `:line:col` or `:line-line`
  const colonIdx = tok.indexOf(':');
  if (colonIdx > 0) {
    const afterColon = tok.slice(colonIdx + 1);
    const firstCode = afterColon.charCodeAt(0);
    if (firstCode >= 48 && firstCode <= 57) {
      tok = tok.slice(0, colonIdx);
    } else {
      return null;
    }
  }

  // Trim trailing sentence punctuation (`.`, `:`, `-`)
  while (
    tok.length > 1 &&
    (tok.endsWith('.') || tok.endsWith(':') || tok.endsWith('/'))
  ) {
    tok = tok.slice(0, -1);
  }

  if (!tok || tok.startsWith('/') || tok.startsWith('..')) return null;

  const hasSlash = tok.includes('/');
  const ext = path.posix.extname(tok).toLowerCase();
  const hasKnownExt = KNOWN_SOURCE_EXTENSIONS.has(ext);
  if (!hasSlash && !hasKnownExt) return null;

  // Avoid treating plain slash pairs like `and/or`, `true/false`, `read/write`, `pass/fail`, `input/output`, `A/B` as repo paths
  if (hasSlash && !hasKnownExt) {
    const parts = tok.split('/');
    if (parts.length === 2 && !CONTAINER_DIRS.has(parts[0].toLowerCase())) {
      return null;
    }
  }

  return normalizePath(tok);
}

function parsePipeRecordFields(line, expectedPrefix) {
  if (line.length < expectedPrefix.length + 2) return null;
  if (line.slice(0, expectedPrefix.length).toUpperCase() !== expectedPrefix) return null;
  const nextChar = line[expectedPrefix.length];
  if (nextChar !== ' ' && nextChar !== '\t' && nextChar !== '|') return null;
  const pipeIdx = line.indexOf('|', expectedPrefix.length);
  if (pipeIdx === -1) return null;

  const fields = {};
  let start = pipeIdx + 1;
  while (start <= line.length) {
    let end = line.indexOf('|', start);
    if (end === -1) end = line.length;
    const seg = line.slice(start, end).trim();
    if (seg) {
      const eqIdx = seg.indexOf('=');
      if (eqIdx > 0) {
        const k = seg.slice(0, eqIdx).trim().toLowerCase();
        const v = seg.slice(eqIdx + 1).trim();
        if (k && v) fields[k] = v;
      }
    }
    if (end === line.length) break;
    start = end + 1;
  }
  return fields;
}

/**
 * Strictly O(N) linear post feature extractor (zero backtracking regexes).
 * Completes in < 3 ms even on 50+ KiB pathological bodies.
 */
function extractPostSignals(post) {
  const body = typeof (post && post.body) === 'string' ? post.body : '';
  const len = body.length;

  const mentionsSet = new Set();
  const bracketTags = new Set();
  const citedPathsSet = new Set();
  const wordsSet = new Set();
  const structuredDomains = new Set();
  const findings = [];
  const edgeAssumptions = [];
  const anomalies = [];
  const dossiers = [];

  let hasContractTag = false;
  let hasPushbackTag = isRejectionVerdictBody(body);
  let hasFindingTag = false;
  let hasHighSeverityAnomaly = false;

  // Pass 1: Single linear character scan for @mentions, [TAGS], candidate path tokens, and lowercase words.
  let tokStart = -1;

  for (let i = 0; i <= len; i += 1) {
    const code = i < len ? body.charCodeAt(i) : 0x20;

    // 1a. `@mention` extraction at `@`
    if (code === 64 && i + 2 <= len) {
      const prevCode = i > 0 ? body.charCodeAt(i - 1) : 0x20;
      if (isHandlePrefixBoundaryCode(prevCode)) {
        let j = i + 1;
        const maxEnd = Math.min(len, j + 48);
        while (j < maxEnd && isSlugCharCode(body.charCodeAt(j))) {
          j += 1;
        }
        if (j > i + 2) {
          const candidate = body.slice(i + 1, j);
          if (slugOk(candidate)) {
            mentionsSet.add(candidate);
          }
        }
      }
    }

    // 1b. Bracketed `[TAG]` extraction (`<= 32` chars lookahead -> strictly O(1) per `[`)
    if (code === 91 && i + 2 < len) {
      const maxClose = Math.min(len, i + 34);
      let closeIdx = -1;
      for (let k = i + 1; k < maxClose; k += 1) {
        const kc = body.charCodeAt(k);
        if (kc === 93) {
          closeIdx = k;
          break;
        }
        if (kc === 10 || kc === 13 || kc === 91) break;
      }
      if (closeIdx > i + 1) {
        const rawTag = body.slice(i + 1, closeIdx).trim().toUpperCase();
        let normTag = '';
        let prevHyphen = false;
        for (let t = 0; t < rawTag.length; t += 1) {
          const tc = rawTag.charCodeAt(t);
          if (tc === 32 || tc === 9 || tc === 95 || tc === 45) {
            if (!prevHyphen && normTag.length > 0) {
              normTag += '-';
              prevHyphen = true;
            }
          } else {
            normTag += rawTag[t];
            prevHyphen = false;
          }
        }
        if (normTag === 'CONTRACT') {
          hasContractTag = true;
          bracketTags.add('CONTRACT');
        } else if (PUSHBACK_BRACKET_TAGS.has(normTag)) {
          hasPushbackTag = true;
          bracketTags.add(normTag);
        }
      }
    }

    // 1c & 1d. Token boundaries: classify as repo path OR prose words (never double-counting path segments as prose keywords)
    if (isTokenDelimiterCode(code)) {
      if (tokStart !== -1) {
        const rawTok = body.slice(tokStart, i);
        const normPath =
          citedPathsSet.size < MAX_EXTRACTED_PATHS_PER_POST
            ? parseCandidateRepoPathToken(rawTok)
            : null;
        if (normPath) {
          citedPathsSet.add(normPath);
        } else if (!rawTok.includes('://') && wordsSet.size < MAX_EXTRACTED_WORDS_PER_POST) {
          let ws = -1;
          for (let w = 0; w <= rawTok.length; w += 1) {
            const wc = w < rawTok.length ? rawTok.charCodeAt(w) : 0x20;
            const isWordChar =
              (wc >= 65 && wc <= 90) ||
              (wc >= 97 && wc <= 122) ||
              (wc >= 48 && wc <= 57) ||
              wc === 45;
            if (isWordChar) {
              if (ws === -1) ws = w;
            } else if (ws !== -1) {
              const wLen = w - ws;
              if (wLen >= 2 && wLen <= 36 && wordsSet.size < MAX_EXTRACTED_WORDS_PER_POST) {
                wordsSet.add(rawTok.slice(ws, w).toLowerCase());
              }
              ws = -1;
            }
          }
        }
        tokStart = -1;
      }
    } else if (tokStart === -1) {
      tokStart = i;
    }
  }

  // Pass 2: Linear line scan for structured `FINDING |`, `EDGE_ASSUMPTION |`, `ANOMALY |`, `DOSSIER |` records.
  let lineStart = 0;
  while (lineStart < len) {
    let lineEnd = body.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = len;
    const rawLine = body.slice(lineStart, Math.min(lineEnd, lineStart + 2048)).trim();
    lineStart = lineEnd + 1;
    if (rawLine.length < 7) continue;

    const c0 = rawLine.charCodeAt(0);
    // Quick first-character filter (`F`/`f`, `E`/`e`, `A`/`a`, `D`/`d`)
    if (c0 === 70 || c0 === 102) {
      const fields = parsePipeRecordFields(rawLine, 'FINDING');
      if (fields) {
        hasFindingTag = true;
        if (fields.bucket) structuredDomains.add(fields.bucket.toLowerCase());
        if (fields.location && citedPathsSet.size < MAX_EXTRACTED_PATHS_PER_POST) {
          const p = parseCandidateRepoPathToken(fields.location);
          if (p) citedPathsSet.add(p);
        }
        findings.push({
          severity: (fields.severity || 'medium').toLowerCase(),
          bucket: (fields.bucket || '').toLowerCase(),
          location: fields.location || '',
          title: sanitizeBoundedText(fields.title || '', 160),
        });
      }
    } else if (c0 === 69 || c0 === 101) {
      const fields = parsePipeRecordFields(rawLine, 'EDGE_ASSUMPTION');
      if (fields && (fields.from || fields.to)) {
        if (fields.location && citedPathsSet.size < MAX_EXTRACTED_PATHS_PER_POST) {
          const p = parseCandidateRepoPathToken(fields.location);
          if (p) citedPathsSet.add(p);
        }
        edgeAssumptions.push({
          from: toSubsystemSlug(fields.from || ''),
          to: toSubsystemSlug(fields.to || ''),
          assumption: sanitizeBoundedText(fields.assumption || '', 180),
          location: fields.location || '',
        });
      }
    } else if (c0 === 65 || c0 === 97) {
      const fields = parsePipeRecordFields(rawLine, 'ANOMALY');
      if (fields) {
        const sev = (fields.severity || 'medium').toLowerCase();
        const dom = (fields.domain || '').toLowerCase();
        if (dom) structuredDomains.add(dom);
        if (sev === 'critical' || sev === 'high') {
          hasHighSeverityAnomaly = true;
        }
        if (fields.location && citedPathsSet.size < MAX_EXTRACTED_PATHS_PER_POST) {
          const p = parseCandidateRepoPathToken(fields.location);
          if (p) citedPathsSet.add(p);
        }
        anomalies.push({
          domain: dom,
          severity: sev,
          location: fields.location || '',
          summary: sanitizeBoundedText(fields.summary || '', 180),
        });
      }
    } else if (c0 === 68 || c0 === 100) {
      const fields = parsePipeRecordFields(rawLine, 'DOSSIER');
      if (fields && fields.subsystem) {
        dossiers.push({
          subsystem: toSubsystemSlug(fields.subsystem),
          summary: sanitizeBoundedText(fields.summary || '', 200),
          contracts: sanitizeBoundedText(fields.contracts || '', 160),
          invariants: sanitizeBoundedText(fields.invariants || '', 160),
        });
      }
    }
  }

  return {
    mentions: [...mentionsSet],
    mentionsSet,
    bracketTags: [...bracketTags],
    hasContractTag,
    hasPushbackTag,
    hasFindingTag,
    hasHighSeverityAnomaly,
    hasActionableFinding: hasFindingTag || hasHighSeverityAnomaly,
    citedPaths: [...citedPathsSet],
    wordsSet,
    structuredDomains,
    findings,
    edgeAssumptions,
    anomalies,
    dossiers,
  };
}

function normalizeGraphRelPath(rawFile, resolvedCwd) {
  if (typeof rawFile !== 'string') return null;
  let s = rawFile.trim();
  if (!s || s.includes('\0')) return null;
  if (s.includes('\\')) s = s.replace(/\\/g, '/');
  if (path.isAbsolute(s) && resolvedCwd) {
    const rel = path.relative(resolvedCwd, path.resolve(s)).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    s = rel;
  }
  while (s.startsWith('./')) s = s.slice(2);
  while (s.startsWith('/')) s = s.slice(1);
  return normalizePath(s);
}

/**
 * Strictly O(N) static import extractor used when `.crew/graph.json` is absent or oversized.
 */
function extractFallbackStaticImports(content, relPath) {
  const specs = [];
  if (typeof content !== 'string' || !content) return specs;
  const ext = path.posix.extname(relPath).toLowerCase();

  const extractQuoted = (str, startIdx) => {
    for (let i = startIdx; i < str.length; i += 1) {
      const ch = str[i];
      if (ch === '\'' || ch === '"') {
        const end = str.indexOf(ch, i + 1);
        if (end > i + 1 && end - i <= 240) {
          return str.slice(i + 1, end).trim();
        }
        return null;
      }
      if (ch !== ' ' && ch !== '\t' && ch !== '(') break;
    }
    return null;
  };

  let lineStart = 0;
  while (lineStart < content.length) {
    let lineEnd = content.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = content.length;
    const line = content.slice(lineStart, Math.min(lineEnd, lineStart + 1024)).trim();
    lineStart = lineEnd + 1;
    if (!line || line.startsWith('//') || line.startsWith('#') || line.startsWith('*')) continue;

    if (ext === '.js' || ext === '.cjs' || ext === '.mjs' || ext === '.ts' || ext === '.tsx' || ext === '.jsx') {
      let pos = 0;
      while (pos < line.length) {
        const reqIdx = line.indexOf('require(', pos);
        if (reqIdx === -1) break;
        const spec = extractQuoted(line, reqIdx + 8);
        if (spec && spec.startsWith('.')) specs.push(spec);
        pos = reqIdx + 8;
      }
      const fromIdx = line.indexOf(' from ');
      if (fromIdx !== -1) {
        const spec = extractQuoted(line, fromIdx + 6);
        if (spec && spec.startsWith('.')) specs.push(spec);
      } else if (line.startsWith('import ')) {
        const spec = extractQuoted(line, 7);
        if (spec && spec.startsWith('.')) specs.push(spec);
      }
    } else if (ext === '.py') {
      if (line.startsWith('from ')) {
        const impIdx = line.indexOf(' import ');
        if (impIdx > 5) {
          const mod = line.slice(5, impIdx).trim();
          if (mod && mod.length <= 160) specs.push(`py:${mod}`);
        }
      } else if (line.startsWith('import ')) {
        const mod = line.slice(7).split(',')[0].split(' as ')[0].trim();
        if (mod && mod.length <= 160) specs.push(`py:${mod}`);
      }
    } else if (ext === '.rs') {
      if (line.startsWith('use crate::')) {
        const tail = line.slice(11).split(';')[0].split('{')[0].trim();
        if (tail) specs.push(`rs:crate::${tail}`);
      } else if (line.startsWith('mod ')) {
        const modName = line.slice(4).split(';')[0].split('{')[0].trim();
        if (modName && modName.length <= 80) specs.push(`rs:mod:${modName}`);
      }
    }
  }
  return specs;
}

function resolveFallbackImport(fromRelPath, spec, fileSet) {
  if (!spec) return null;
  const fromDir = path.posix.dirname(fromRelPath);
  if (spec.startsWith('.')) {
    const base = path.posix.normalize(path.posix.join(fromDir === '.' ? '' : fromDir, spec));
    if (base.startsWith('..')) return null;
    if (fileSet.has(base)) return base;
    const exts = ['.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs', '.json'];
    for (const ext of exts) {
      if (fileSet.has(`${base}${ext}`)) return `${base}${ext}`;
    }
    for (const ext of exts) {
      if (fileSet.has(`${base}/index${ext}`)) return `${base}/index${ext}`;
    }
    return null;
  }
  if (spec.startsWith('py:')) {
    const mod = spec.slice(3);
    if (mod.startsWith('.')) {
      let dots = 0;
      while (dots < mod.length && mod[dots] === '.') dots += 1;
      let curDir = fromDir === '.' ? '' : fromDir;
      for (let i = 1; i < dots; i += 1) {
        curDir = path.posix.dirname(curDir);
        if (curDir === '.') curDir = '';
      }
      const rest = mod.slice(dots).replace(/\./g, '/');
      const cand = path.posix.normalize(curDir ? `${curDir}/${rest}` : rest);
      if (fileSet.has(`${cand}.py`)) return `${cand}.py`;
      if (fileSet.has(`${cand}/__init__.py`)) return `${cand}/__init__.py`;
      return null;
    }
    const slash = mod.replace(/\./g, '/');
    if (fileSet.has(`${slash}.py`)) return `${slash}.py`;
    if (fileSet.has(`${slash}/__init__.py`)) return `${slash}/__init__.py`;
    return null;
  }
  if (spec.startsWith('rs:mod:')) {
    const modName = spec.slice(7);
    const prefix = fromDir === '.' ? '' : `${fromDir}/`;
    if (fileSet.has(`${prefix}${modName}.rs`)) return `${prefix}${modName}.rs`;
    if (fileSet.has(`${prefix}${modName}/mod.rs`)) return `${prefix}${modName}/mod.rs`;
    return null;
  }
  if (spec.startsWith('rs:crate::')) {
    const segs = spec.slice(10).split('::').filter(Boolean);
    if (segs.length === 0) return null;
    const first = segs[0];
    const parts = fromRelPath.split('/');
    const srcIdx = parts.indexOf('src');
    const crateSrcPrefix = srcIdx >= 0 ? `${parts.slice(0, srcIdx + 1).join('/')}/` : 'src/';
    if (fileSet.has(`${crateSrcPrefix}${first}.rs`)) return `${crateSrcPrefix}${first}.rs`;
    if (fileSet.has(`${crateSrcPrefix}${first}/mod.rs`)) return `${crateSrcPrefix}${first}/mod.rs`;
  }
  return null;
}

function finalizeGraphAdjacency({ source, graphPath = null, nodesFiles = [], edges = [], subsystemByFile = new Map(), notice = null }) {
  const allFiles = new Set(nodesFiles);
  const neighborsByFile = new Map();
  const addNeighbor = (a, b) => {
    if (!neighborsByFile.has(a)) neighborsByFile.set(a, new Set());
    neighborsByFile.get(a).add(b);
  };

  const normalizedEdges = [];
  const edgeSeen = new Set();
  for (const e of edges) {
    if (!e || typeof e !== 'object') continue;
    const from = normalizePath(e.from || e.source || '');
    const to = normalizePath(e.to || e.target || '');
    if (!from || !to || from === to) continue;
    allFiles.add(from);
    allFiles.add(to);
    addNeighbor(from, to);
    addNeighbor(to, from);
    const key = `${from}\0${to}`;
    if (!edgeSeen.has(key)) {
      edgeSeen.add(key);
      normalizedEdges.push({ from, to });
    }
  }

  return {
    __isBoardFeedGraphIndex: true,
    source,
    path: graphPath,
    notice,
    files: [...allFiles].sort(lexCompare),
    edges: normalizedEdges,
    neighborsByFile,
    subsystemByFile,
    neighborhoodCache: new Map(),
  };
}

function coerceGraphIndex(rawGraph, resolvedCwd = null) {
  if (!rawGraph || typeof rawGraph !== 'object') {
    return finalizeGraphAdjacency({ source: 'none' });
  }
  if (rawGraph.__isBoardFeedGraphIndex) {
    return rawGraph;
  }

  const nodesList = Array.isArray(rawGraph.nodes) ? rawGraph.nodes : [];
  const edgesList = Array.isArray(rawGraph.edges)
    ? rawGraph.edges
    : Array.isArray(rawGraph.links)
      ? rawGraph.links
      : [];
  const nodeToFile = new Map();
  const subsystemByFile = new Map();
  const nodesFiles = [];

  for (const node of nodesList) {
    if (typeof node === 'string') {
      const nf = normalizeGraphRelPath(node, resolvedCwd);
      if (nf) nodesFiles.push(nf);
      continue;
    }
    if (!node || typeof node !== 'object') continue;
    const rawId = typeof node.id === 'string' ? node.id.trim() : '';
    const candidateFile =
      (typeof node.file === 'string' && node.file.trim()) ||
      (typeof node.source_file === 'string' && node.source_file.trim()) ||
      (typeof node.sourceFile === 'string' && node.sourceFile.trim()) ||
      (typeof node.path === 'string' && node.path.trim()) ||
      rawId;
    const normFile = normalizeGraphRelPath(candidateFile, resolvedCwd);
    if (!normFile) continue;
    nodesFiles.push(normFile);
    if (rawId) nodeToFile.set(rawId, normFile);
    const sub =
      (typeof node.subsystem === 'string' && node.subsystem.trim()) ||
      (node.community !== undefined && node.community !== null ? String(node.community).trim() : '');
    if (sub && !subsystemByFile.has(normFile)) {
      subsystemByFile.set(normFile, toSubsystemSlug(sub));
    }
  }

  // Support Stage 0 `subsystems` objects directly when passed from `lib/funnel-audit.js`
  if (Array.isArray(rawGraph.subsystems)) {
    for (const sub of rawGraph.subsystems) {
      if (!sub || typeof sub !== 'object') continue;
      const sid = toSubsystemSlug(sub.id || '');
      for (const f of sub.files || []) {
        const rel = normalizePath(typeof f === 'string' ? f : f && f.relPath);
        if (rel) {
          nodesFiles.push(rel);
          if (sid) subsystemByFile.set(rel, sid);
        }
      }
    }
  }

  const edges = [];
  for (const edge of edgesList) {
    if (!edge || typeof edge !== 'object') continue;
    const rel = String(edge.relation || edge.type || '').trim().toLowerCase();
    if (rel === 'contains') continue;
    const srcRaw = String(edge.from || edge.source || '').trim();
    const tgtRaw = String(edge.to || edge.target || '').trim();
    if (!srcRaw || !tgtRaw) continue;
    const from = nodeToFile.get(srcRaw) || normalizeGraphRelPath(srcRaw, resolvedCwd);
    const to = nodeToFile.get(tgtRaw) || normalizeGraphRelPath(tgtRaw, resolvedCwd);
    if (from && to && from !== to) {
      edges.push({ from, to });
    }
  }

  return finalizeGraphAdjacency({
    source: rawGraph.source || 'inline-graph',
    graphPath: rawGraph.path || null,
    nodesFiles,
    edges,
    subsystemByFile,
  });
}

function buildStaticImportFallbackGraph(resolvedCwd) {
  const discoveredFiles = [];
  let totalBytes = 0;

  const stack = [{ dir: resolvedCwd, relPrefix: '', depth: 0 }];
  while (stack.length > 0 && discoveredFiles.length < MAX_FALLBACK_SCAN_FILES) {
    const { dir, relPrefix, depth } = stack.pop();
    if (depth > 16) continue;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => lexCompare(b.name, a.name));
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      if (ent.name.startsWith('.') && ent.name !== '.github') continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (SKIP_SCAN_DIRS.has(ent.name.toLowerCase())) continue;
        stack.push({ dir: full, relPrefix: rel, depth: depth + 1 });
      } else if (ent.isFile()) {
        const ext = path.posix.extname(ent.name).toLowerCase();
        if (!['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.py', '.rs'].includes(ext)) continue;
        const norm = normalizePath(rel);
        if (!norm) continue;
        discoveredFiles.push({ full, rel: norm });
        if (discoveredFiles.length >= MAX_FALLBACK_SCAN_FILES) break;
      }
    }
  }

  const fileSet = new Set(discoveredFiles.map((f) => f.rel));
  const edges = [];

  for (const item of discoveredFiles) {
    if (totalBytes >= MAX_FALLBACK_SCAN_TOTAL_BYTES) break;
    try {
      const st = assertNotSymlinkIfExists(item.full, 'source file');
      if (!st || !st.isFile() || st.size === 0 || st.size > MAX_FALLBACK_SCAN_FILE_BYTES) continue;
      totalBytes += st.size;
      const content = readRegularFileBounded(item.full, MAX_FALLBACK_SCAN_FILE_BYTES, 'source file', resolvedCwd);
      const specs = extractFallbackStaticImports(content, item.rel);
      for (const spec of specs) {
        const target = resolveFallbackImport(item.rel, spec, fileSet);
        if (target && target !== item.rel) {
          edges.push({ from: item.rel, to: target });
        }
      }
    } catch {
      // Skip unreadable or oversized file during fallback scan
    }
  }

  return finalizeGraphAdjacency({
    source: 'static-import-fallback',
    graphPath: null,
    nodesFiles: [...fileSet],
    edges,
  });
}

/**
 * Load `.crew/graph.json` (or `.propellerhead-graph/graph.json` / `rustygraphify-out/graph.json`)
 * with fail-closed symlink validation and graceful static-import fallback if absent or oversized.
 */
function buildGraphIndex(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const maxGraphBytes =
    Number.isInteger(opts.maxGraphBytes) && opts.maxGraphBytes > 0
      ? opts.maxGraphBytes
      : MAX_GRAPH_FILE_BYTES;

  let resolvedCwd = null;
  if (opts.cwd !== undefined && opts.cwd !== null) {
    if (typeof opts.cwd !== 'string' || !opts.cwd.trim() || opts.cwd.includes('\0')) {
      throw new FlashmobError('BadPath', 'Invalid cwd: expected non-empty path without null bytes');
    }
    if (hasDotDotSegment(opts.cwd)) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in cwd: ${opts.cwd}`);
    }
    assertNoAncestorSymlinks(opts.cwd, 'working directory');
    resolvedCwd = path.resolve(opts.cwd);
  }

  const explicitGraphPath =
    typeof opts.graphPath === 'string' && opts.graphPath.trim() ? opts.graphPath.trim() : null;

  let selectedPath = null;
  let source = null;

  if (explicitGraphPath) {
    if (explicitGraphPath.includes('\0') || hasDotDotSegment(explicitGraphPath)) {
      throw new FlashmobError('BadPath', `Refusing unsafe graph path: ${explicitGraphPath}`);
    }
    const candidate =
      resolvedCwd && !path.isAbsolute(explicitGraphPath)
        ? path.resolve(resolvedCwd, explicitGraphPath)
        : path.resolve(explicitGraphPath);
    assertNoAncestorSymlinks(candidate, 'graph file', resolvedCwd);
    const st = assertNotSymlinkIfExists(candidate, 'graph file');
    if (!st || !st.isFile()) {
      throw new FlashmobError('BadPath', `Graph file not found: ${explicitGraphPath}`);
    }
    selectedPath = candidate;
    source = 'explicit-graph';
  } else if (resolvedCwd) {
    for (const cand of GRAPH_CANDIDATE_REL_PATHS) {
      const full = path.join(resolvedCwd, cand.rel);
      assertNoAncestorSymlinks(full, 'graph file', resolvedCwd);
      const st = assertNotSymlinkIfExists(full, 'graph file');
      if (st && st.isFile() && st.size > 0) {
        selectedPath = full;
        source = cand.source;
        break;
      }
    }
  }

  if (!selectedPath) {
    return resolvedCwd
      ? buildStaticImportFallbackGraph(resolvedCwd)
      : finalizeGraphAdjacency({ source: 'none' });
  }

  try {
    const rawText = readRegularFileBounded(selectedPath, maxGraphBytes, 'graph file', resolvedCwd);
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Graph root must be a JSON object');
    }
    const relGraph = resolvedCwd
      ? path.relative(resolvedCwd, selectedPath).split(path.sep).join('/')
      : selectedPath;
    return coerceGraphIndex({ ...parsed, source, path: relGraph }, resolvedCwd);
  } catch (err) {
    if (explicitGraphPath) {
      throw err;
    }
    const fallback = resolvedCwd
      ? buildStaticImportFallbackGraph(resolvedCwd)
      : finalizeGraphAdjacency({ source: 'static-import-fallback' });
    fallback.notice = `Fallback to static imports (${path.basename(selectedPath)}: ${err.message})`;
    return fallback;
  }
}

function isFileInsideOwns(filePath, normalizedOwns) {
  const fLower = filePath.toLowerCase();
  for (let i = 0; i < normalizedOwns.length; i += 1) {
    const ownLower = normalizedOwns[i].toLowerCase();
    if (fLower === ownLower || fLower.startsWith(`${ownLower}/`)) {
      return true;
    }
  }
  return false;
}

function computeAgentNeighborhood(normalizedOwns, explicitSubsystems, graphIdx) {
  const cacheKey = `${normalizedOwns.join('|')}::${explicitSubsystems.join('|')}`;
  if (graphIdx.neighborhoodCache && graphIdx.neighborhoodCache.has(cacheKey)) {
    return graphIdx.neighborhoodCache.get(cacheKey);
  }

  const seedFiles = new Set();
  const subsystems = new Set(explicitSubsystems);

  for (const own of normalizedOwns) {
    for (const k of deriveSubsystemKeysForPath(own)) {
      if (k !== 'root') subsystems.add(k);
    }
    if (graphIdx.neighborsByFile.has(own)) {
      seedFiles.add(own);
    }
    if (graphIdx.subsystemByFile.has(own)) {
      subsystems.add(graphIdx.subsystemByFile.get(own));
    }
  }

  if (normalizedOwns.length > 0) {
    for (const file of graphIdx.files) {
      if (isFileInsideOwns(file, normalizedOwns)) {
        seedFiles.add(file);
        if (graphIdx.subsystemByFile.has(file)) {
          subsystems.add(graphIdx.subsystemByFile.get(file));
        }
        for (const k of deriveSubsystemKeysForPath(file)) {
          if (k !== 'root') subsystems.add(k);
        }
      }
    }
  }

  const hop1Files = new Set();
  for (const seed of seedFiles) {
    const neighbors = graphIdx.neighborsByFile.get(seed);
    if (!neighbors) continue;
    for (const nb of neighbors) {
      if (!seedFiles.has(nb) && !isFileInsideOwns(nb, normalizedOwns)) {
        hop1Files.add(nb);
      }
    }
  }

  const hop2Files = new Set();
  for (const h1 of hop1Files) {
    const neighbors = graphIdx.neighborsByFile.get(h1);
    if (!neighbors) continue;
    for (const nb of neighbors) {
      if (!seedFiles.has(nb) && !hop1Files.has(nb) && !isFileInsideOwns(nb, normalizedOwns)) {
        hop2Files.add(nb);
      }
    }
  }

  const result = {
    seedFiles,
    hop1Files,
    hop2Files,
    subsystems,
  };
  if (graphIdx.neighborhoodCache) {
    graphIdx.neighborhoodCache.set(cacheKey, result);
  }
  return result;
}

function findCheckerByHandle(handle) {
  if (typeof handle !== 'string' || !handle) return null;
  for (let i = 0; i < CHECKERS.length; i += 1) {
    const c = CHECKERS[i];
    if (handle === c.handle || handle.startsWith(`${c.handle}-`)) {
      return c;
    }
  }
  return null;
}

function resolveAgentPersonaId(agent) {
  if (typeof agent.personaId === 'string' && PERSONA_SPECIALTY_DOMAINS[agent.personaId.toLowerCase()]) {
    return agent.personaId.toLowerCase();
  }
  if (typeof agent.basisPersona === 'string' && PERSONA_SPECIALTY_DOMAINS[agent.basisPersona.toLowerCase()]) {
    return agent.basisPersona.toLowerCase();
  }
  if (typeof agent.lane === 'string' && LANE_SPECS[agent.lane]) {
    return LANE_SPECS[agent.lane].persona;
  }
  const handle = String(agent.handle || '').toLowerCase();
  for (const personaId of Object.keys(OFFICIAL_HANDLES)) {
    if (handle === personaId || handle.startsWith(`${personaId}-`)) {
      return personaId;
    }
  }
  const checker = findCheckerByHandle(handle);
  if (checker && PERSONA_SPECIALTY_DOMAINS[checker.persona]) {
    return checker.persona;
  }
  if (typeof agent.role === 'string' && ROLE_TO_PERSONA_FALLBACK[agent.role.toLowerCase()]) {
    return ROLE_TO_PERSONA_FALLBACK[agent.role.toLowerCase()];
  }
  return null;
}

function normalizeAgentDescriptor(rawAgent) {
  if (typeof rawAgent === 'string') {
    return {
      handle: rawAgent.trim().toLowerCase(),
      owns: [],
      checks: [],
      personaId: resolveAgentPersonaId({ handle: rawAgent }),
      subsystems: [],
      domains: [],
    };
  }
  if (!rawAgent || typeof rawAgent !== 'object') {
    throw new Error('Invalid agent descriptor: expected object or handle string');
  }
  const handle = String(rawAgent.handle || rawAgent.id || '').trim().toLowerCase();
  const owns = [];
  for (const rawOwn of Array.isArray(rawAgent.owns) ? rawAgent.owns : []) {
    const norm = normalizePath(rawOwn);
    if (norm) owns.push(norm);
  }
  const checks = (Array.isArray(rawAgent.checks) ? rawAgent.checks : [])
    .map((c) => String(c || '').trim().toLowerCase())
    .filter(Boolean);
  const subsystems = (Array.isArray(rawAgent.subsystems) ? rawAgent.subsystems : [])
    .map((s) => toSubsystemSlug(s))
    .filter(Boolean);
  const domains = (Array.isArray(rawAgent.domains) ? rawAgent.domains : [])
    .map((d) => String(d || '').trim().toLowerCase())
    .filter(Boolean);
  const personaId = resolveAgentPersonaId(rawAgent);

  return {
    handle,
    kind: rawAgent.kind || 'worker',
    role: rawAgent.role || '',
    personaId,
    owns,
    checks,
    subsystems,
    domains,
  };
}

function matchesPersonaDomain(agent, signals) {
  const spec = agent.personaId ? PERSONA_SPECIALTY_DOMAINS[agent.personaId] : null;
  const targetDomains = new Set([
    ...(spec ? spec.domains : []),
    ...(agent.domains || []),
  ]);

  for (const dom of signals.structuredDomains) {
    if (targetDomains.has(dom)) return true;
  }
  if (spec) {
    for (let i = 0; i < spec.keywords.length; i += 1) {
      if (signals.wordsSet.has(spec.keywords[i])) {
        return true;
      }
    }
  }
  for (const dom of targetDomains) {
    if (signals.wordsSet.has(dom)) return true;
  }
  return false;
}

/**
 * Score a single board `post` for `agent` using `.crew/graph.json` (or static-import
 * fallback) neighborhood hops, tags, `[CONTRACT]` pins, `EDGE_ASSUMPTION` seams,
 * and persona specialty domains in strictly O(N) time.
 */
function scorePostForAgent(post, rawAgent, rawGraphIndex = null, swarmStats = {}) {
  if (!post || typeof post !== 'object') {
    throw new Error('Invalid post: expected board post object');
  }
  const agent = normalizeAgentDescriptor(rawAgent);
  const stats = swarmStats && typeof swarmStats === 'object' ? swarmStats : {};
  const activeAgentCount = stats.activeAgentCount !== undefined ? stats.activeAgentCount : 2;
  const cutoffScore = computeAdaptiveCutoff(activeAgentCount);

  const postFrom = String(post.from || '').trim().toLowerCase();
  const postTo = String(post.to || '').trim().toLowerCase();
  const postNumber = Number.isInteger(post.number) ? post.number : 0;

  if (agent.handle && postFrom === agent.handle) {
    return {
      score: 0,
      tier: 'DROPPED',
      urgent: false,
      selfPost: true,
      spoofedContractRejected: false,
      cutoffScore,
      reasons: ['self_post'],
      citedPaths: [],
    };
  }

  const signals = post.__extractedSignals || extractPostSignals(post);
  const graphIdx = coerceGraphIndex(rawGraphIndex);
  const neighborhood = computeAgentNeighborhood(agent.owns, agent.subsystems, graphIdx);

  let score = 0;
  let isUrgent = false;
  let spoofedContractRejected = false;
  const reasons = [];

  // 1. Direct recipient (`post.to === agent.handle`) or `@mention` (+100, URGENT)
  const isDirectTo = Boolean(agent.handle && postTo === agent.handle);
  const isMentioned = Boolean(agent.handle && signals.mentionsSet.has(agent.handle));
  if (isDirectTo || isMentioned) {
    score += 100;
    isUrgent = true;
    reasons.push(isDirectTo ? 'direct_recipient' : 'direct_mention');
  }

  // 2. Cited repo path classification (owned vs 1-hop vs 2-hop)
  let citesOwnedFile = false;
  let cites1Hop = false;
  let cites2Hop = false;
  for (let i = 0; i < signals.citedPaths.length; i += 1) {
    const p = signals.citedPaths[i];
    if (agent.owns.length > 0 && isFileInsideOwns(p, agent.owns)) {
      citesOwnedFile = true;
    } else if (neighborhood.hop1Files.has(p)) {
      cites1Hop = true;
    } else if (neighborhood.hop2Files.has(p)) {
      cites2Hop = true;
    }
  }

  // 3. `[PUSHBACK]` / `[BLOCKED]` / `[REJECTED]` targeting slice (+95, URGENT)
  if (signals.hasPushbackTag) {
    const verifiersCheckingAgent =
      stats.verifiersCheckingAgent instanceof Set
        ? stats.verifiersCheckingAgent
        : Array.isArray(stats.verifiersCheckingAgent)
          ? new Set(stats.verifiersCheckingAgent)
          : null;
    const isFromAssignedVerifier = Boolean(
      verifiersCheckingAgent &&
        verifiersCheckingAgent.has(postFrom) &&
        (postTo === agent.handle || postTo === 'coordinator' || postTo === 'all')
    );
    const isForCheckedWorker = Boolean(
      agent.checks.length > 0 &&
        (agent.checks.includes(postFrom) || agent.checks.includes(postTo) ||
          agent.checks.some((w) => signals.mentionsSet.has(w)))
    );
    if (isDirectTo || isMentioned || citesOwnedFile || isFromAssignedVerifier || isForCheckedWorker) {
      score += 95;
      isUrgent = true;
      reasons.push('targeted_pushback');
    }
  }

  // 4. Coordinator `[CONTRACT]` pin (+90, URGENT; max 3 active pins; non-coordinator rejected!)
  const coordinatorHandle =
    typeof stats.coordinatorHandle === 'string' && stats.coordinatorHandle.trim()
      ? stats.coordinatorHandle.trim().toLowerCase()
      : 'coordinator';
  if (signals.hasContractTag) {
    if (postFrom !== coordinatorHandle) {
      spoofedContractRejected = true;
    } else {
      const activePins =
        stats.activeContractPostNumbers instanceof Set
          ? stats.activeContractPostNumbers
          : Array.isArray(stats.activeContractPostNumbers)
            ? new Set(stats.activeContractPostNumbers)
            : null;
      const isWithinActivePinLimit = !activePins || activePins.has(postNumber);
      if (isWithinActivePinLimit) {
        score += 90;
        isUrgent = true;
        reasons.push('contract_pin');
      } else {
        reasons.push('superseded_contract_pin');
      }
    }
  }

  // 5. Cites a file inside `agent.owns` (+85, URGENT)
  if (citesOwnedFile) {
    score += 85;
    isUrgent = true;
    reasons.push('cites_owned_file');
  }

  // 6. DIGEST tier signals: 1-hop (+65), EDGE_ASSUMPTION (+60), domain match (+35), 2-hop (+25)
  if (cites1Hop) {
    score += 65;
    reasons.push('graph_1hop');
  }

  let edgeAssumptionMatch = false;
  if (signals.edgeAssumptions.length > 0) {
    for (const ea of signals.edgeAssumptions) {
      const locPath = ea.location ? parseCandidateRepoPathToken(ea.location) : null;
      const touchesSub =
        (ea.from && neighborhood.subsystems.has(ea.from)) ||
        (ea.to && neighborhood.subsystems.has(ea.to)) ||
        (agent.handle && (ea.from === agent.handle || ea.to === agent.handle));
      const touchesFiles =
        locPath !== null &&
        ((agent.owns.length > 0 && isFileInsideOwns(locPath, agent.owns)) ||
          neighborhood.hop1Files.has(locPath));
      if (touchesSub || touchesFiles) {
        edgeAssumptionMatch = true;
        break;
      }
    }
  }
  if (edgeAssumptionMatch) {
    score += 60;
    reasons.push('edge_assumption');
  }

  const domainMatch = matchesPersonaDomain(agent, signals);
  if (domainMatch) {
    score += 35;
    reasons.push('domain_match');
  }

  if (!citesOwnedFile && !cites1Hop && cites2Hop) {
    score += 25;
    reasons.push('graph_2hop');
  }

  if ((cites1Hop || cites2Hop || edgeAssumptionMatch || domainMatch) && signals.hasActionableFinding) {
    score += 15;
    reasons.push('actionable_finding');
  }

  const tier = isUrgent ? 'URGENT' : score >= cutoffScore ? 'DIGEST' : 'DROPPED';

  return {
    score,
    tier,
    urgent: isUrgent,
    selfPost: false,
    spoofedContractRejected,
    cutoffScore,
    reasons,
    citedPaths: signals.citedPaths.slice(0, MAX_CITED_PATHS_IN_ITEM),
  };
}

function isRosterHeaderPost(post) {
  if (!post || post.number !== 1 || post.from !== 'coordinator' || post.to !== 'all') {
    return false;
  }
  const body = String(post.body || '').trimStart();
  return body.startsWith('Roster:');
}

function isSeededInitialBriefPost(post) {
  if (!post || post.from !== 'coordinator' || post.to === 'all' || post.to === 'coordinator') {
    return false;
  }
  const body = String(post.body || '').trimStart();
  if (!body) return false;
  // Never skip if the coordinator explicitly tagged a `[CONTRACT]`, `[PUSHBACK]`, `[BLOCKED]`, or `[REJECTED]`
  const upperHead = body.slice(0, 120).toUpperCase();
  if (
    upperHead.includes('[CONTRACT]') ||
    upperHead.includes('[PUSHBACK]') ||
    upperHead.includes('[BLOCKED]') ||
    upperHead.includes('[REJECTED]')
  ) {
    return false;
  }
  const looksLikePersonaBrief =
    body.startsWith('You are ') &&
    (body.includes('\nDone when:') || body.includes('\nYou own:') || body.includes('\nYou check:') || body.includes('\nYou inspect'));
  const looksLikeSessionCard =
    body.startsWith('# ') &&
    body.includes('(session persona)') &&
    body.includes('\nDone when:');
  return looksLikePersonaBrief || looksLikeSessionCard;
}

function collectActiveContractPostNumbers(posts, coordinatorHandle = 'coordinator') {
  const active = [];
  for (let i = posts.length - 1; i >= 0; i -= 1) {
    const p = posts[i];
    if (String(p.from || '').toLowerCase() !== coordinatorHandle) continue;
    const sig = p.__extractedSignals || extractPostSignals(p);
    p.__extractedSignals = sig;
    if (sig.hasContractTag) {
      active.push(p.number);
      if (active.length >= MAX_ACTIVE_CONTRACT_PINS) break;
    }
  }
  return new Set(active);
}

function resolveSafePathWithOptionalCwd(targetPath, cwd, label) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    throw new FlashmobError('BadPath', `Invalid ${label}: expected non-empty path without null bytes`);
  }
  const trimmedTarget = targetPath.trim();
  if (hasDotDotSegment(trimmedTarget)) {
    throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in ${label}: ${trimmedTarget}`);
  }

  let resolvedCwd = null;
  if (cwd !== undefined && cwd !== null) {
    if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
      throw new FlashmobError('BadPath', 'Invalid cwd: expected non-empty directory path without null bytes');
    }
    const trimmedCwd = cwd.trim();
    if (hasDotDotSegment(trimmedCwd)) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in working directory: ${trimmedCwd}`);
    }
    assertNoAncestorSymlinks(trimmedCwd, 'working directory');
    resolvedCwd = path.resolve(trimmedCwd);
    const cwdStat = assertNotSymlinkIfExists(resolvedCwd, 'working directory');
    if (!cwdStat || !cwdStat.isDirectory()) {
      throw new FlashmobError('BadPath', `Invalid working directory: ${trimmedCwd} must exist and be a directory`);
    }
  }

  const resolvedTarget =
    resolvedCwd && !path.isAbsolute(trimmedTarget)
      ? path.resolve(resolvedCwd, trimmedTarget)
      : path.resolve(trimmedTarget);

  if (resolvedCwd) {
    const rel = path.relative(resolvedCwd, resolvedTarget);
    if ((!rel && trimmedTarget !== '.') || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new FlashmobError(
        'PathTraversal',
        `Refusing ${label} outside working directory (${resolvedCwd}): ${trimmedTarget}`
      );
    }
  }

  assertNoAncestorSymlinks(resolvedTarget, label, resolvedCwd);
  return { resolvedTarget, resolvedCwd };
}

function resolveCursorsFilePath({ explicitCursorsPath, resolvedBoardPath, resolvedCwd, flashmobSlug }) {
  if (explicitCursorsPath !== undefined && explicitCursorsPath !== null) {
    const { resolvedTarget } = resolveSafePathWithOptionalCwd(explicitCursorsPath, resolvedCwd, 'cursors file');
    assertNotSymlinkIfExists(resolvedTarget, 'cursors file');
    return resolvedTarget;
  }

  if (resolvedBoardPath) {
    const siblingCursors = path.join(path.dirname(resolvedBoardPath), 'cursors.json');
    assertNoAncestorSymlinks(siblingCursors, 'cursors file', resolvedCwd);
    assertNotSymlinkIfExists(siblingCursors, 'cursors file');

    const boardParent = path.basename(path.dirname(resolvedBoardPath));
    const boardGrandParent = path.basename(path.dirname(path.dirname(resolvedBoardPath)));
    if (boardGrandParent === 'flashmob' || !resolvedCwd || !flashmobSlug) {
      return siblingCursors;
    }
  }

  if (resolvedCwd && flashmobSlug && slugOk(flashmobSlug)) {
    const canonical = path.join(resolvedCwd, '.crew', 'flashmob', flashmobSlug, 'cursors.json');
    assertNoAncestorSymlinks(canonical, 'cursors file', resolvedCwd);
    assertNotSymlinkIfExists(canonical, 'cursors file');
    return canonical;
  }

  if (resolvedBoardPath) {
    return path.join(path.dirname(resolvedBoardPath), 'cursors.json');
  }
  return null;
}

function readStoredCursorValue(cursorsPath, handle, stopDir = null) {
  if (!cursorsPath) return 0;
  assertNoAncestorSymlinks(cursorsPath, 'cursors file', stopDir);
  const st = assertNotSymlinkIfExists(cursorsPath, 'cursors file');
  if (!st) return 0;
  if (!st.isFile()) {
    throw new FlashmobError('BadPath', `Invalid cursors file: must be a regular file (${cursorsPath})`);
  }
  const raw = readRegularFileBounded(cursorsPath, MAX_CURSORS_FILE_BYTES, 'cursors file', stopDir);
  if (!raw.trim()) return 0;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new FlashmobError('BadCursors', `Invalid JSON in cursors file: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new FlashmobError('BadCursors', 'Invalid cursors file: root must be a JSON object');
  }
  const cursorsMap =
    parsed.cursors && typeof parsed.cursors === 'object' && !Array.isArray(parsed.cursors)
      ? parsed.cursors
      : parsed;
  const entry = cursorsMap[handle];
  if (typeof entry === 'number' && Number.isInteger(entry) && entry >= 0) {
    return entry;
  }
  if (entry && typeof entry === 'object' && Number.isInteger(entry.lastPost) && entry.lastPost >= 0) {
    return entry.lastPost;
  }
  return 0;
}

function persistAdvancedCursor(cursorsPath, flashmobSlug, handle, nextCursor, stopDir = null) {
  if (!cursorsPath) return;
  withExclusiveLock(
    cursorsPath,
    () => {
      assertNoAncestorSymlinks(cursorsPath, 'cursors file', stopDir);
      const st = assertNotSymlinkIfExists(cursorsPath, 'cursors file');
      let existingMap = {};
      if (st) {
        if (!st.isFile()) {
          throw new FlashmobError('BadPath', `Invalid cursors file: must be a regular file (${cursorsPath})`);
        }
        const raw = readRegularFileBounded(cursorsPath, MAX_CURSORS_FILE_BYTES, 'cursors file', stopDir);
        if (raw.trim()) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const src =
              parsed.cursors && typeof parsed.cursors === 'object' && !Array.isArray(parsed.cursors)
                ? parsed.cursors
                : {};
            existingMap = { ...src };
          }
        }
      }
      const prevEntry = existingMap[handle];
      const prevVal =
        typeof prevEntry === 'number'
          ? prevEntry
          : prevEntry && typeof prevEntry === 'object' && Number.isInteger(prevEntry.lastPost)
            ? prevEntry.lastPost
            : 0;
      existingMap[handle] = {
        lastPost: Math.max(prevVal, nextCursor),
        updatedAt: new Date().toISOString(),
      };
      const payload = {
        schemaVersion: CURSORS_SCHEMA_VERSION,
        flashmob: flashmobSlug || null,
        cursors: existingMap,
      };
      writeAtomicNoFollow(
        cursorsPath,
        `${JSON.stringify(payload, null, 2)}\n`,
        'cursors file',
        0o600,
        stopDir
      );
    },
    { label: 'cursors file', stopDir }
  );
}

function validateFeedMaxBytes(raw, minBytes = MIN_FEED_MAX_BYTES) {
  if (raw === undefined) return DEFAULT_FEED_MAX_BYTES;
  if (
    typeof raw !== 'number' ||
    !Number.isInteger(raw) ||
    raw < minBytes ||
    raw > MAX_FEED_CLI_OUTPUT_BYTES
  ) {
    throw new Error(
      `Invalid maxBytes: expected integer between ${minBytes} and ${MAX_FEED_CLI_OUTPUT_BYTES} (got ${String(raw)})`
    );
  }
  return raw;
}

function summarizePostBody(body, maxChars = 220, redactOptions = {}) {
  const str = redactGovernanceText(String(body ?? ''), redactOptions).trim();
  if (!str) return '';
  const prioritized = [];
  const other = [];
  let lineStart = 0;
  while (lineStart < str.length && prioritized.length + other.length < 16) {
    let lineEnd = str.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = str.length;
    const line = str.slice(lineStart, Math.min(lineEnd, lineStart + 600)).trim();
    lineStart = lineEnd + 1;
    if (!line) continue;
    const upper = line.toUpperCase();
    if (
      upper.startsWith('[CONTRACT]') ||
      upper.startsWith('[PUSHBACK]') ||
      upper.startsWith('[BLOCKED]') ||
      upper.startsWith('[REJECTED]') ||
      upper.startsWith('FINDING') ||
      upper.startsWith('EDGE_ASSUMPTION') ||
      upper.startsWith('ANOMALY') ||
      upper.startsWith('REJECT') ||
      upper.startsWith('PUSHBACK')
    ) {
      prioritized.push(line);
    } else if (other.length < 3) {
      other.push(line);
    }
  }
  const combined = [...prioritized, ...other].join(' | ');
  return sanitizeBoundedText(combined || str, maxChars);
}

function compareScoredFeedItems(a, b) {
  if (b.score !== a.score) return b.score - a.score;
  return b.number - a.number;
}

function capFeedPayload({
  flashmob,
  handle,
  urgentOnly,
  urgentItems,
  digestItems,
  droppedCount,
  cutoffScore,
  sincePost,
  cursor,
  maxBytes,
}) {
  if (urgentOnly && urgentItems.length === 0) {
    return {
      schemaVersion: BOARD_FEED_SCHEMA_VERSION,
      flashmob: flashmob || null,
      handle,
      urgentOnly: true,
      empty: true,
      urgent: [],
      digest: [],
      droppedCount,
      cutoffScore,
      sincePost,
      cursor,
      truncated: false,
      omittedCount: 0,
      bytes: 0,
      emitBytes: 0,
    };
  }

  const totalCandidates = urgentItems.length + (urgentOnly ? 0 : digestItems.length);
  const summaryBudgets = [220, 140, 84];

  const materializeItem = (item, summaryLen) => ({
    number: item.number,
    from: item.from,
    to: item.to,
    score: item.score,
    reasons: item.reasons,
    ...(item.citedPaths.length > 0
      ? { citedPaths: item.citedPaths.map((p) => redactGovernanceText(String(p ?? ''), item.redactOptions)) }
      : {}),
    summary: summarizePostBody(item.rawBody, summaryLen, item.redactOptions),
  });

  const stabilizeBytes = (obj) => {
    for (let i = 0; i < 3; i += 1) {
      const len = Buffer.byteLength(JSON.stringify(obj), 'utf8');
      obj.bytes = len;
      obj.emitBytes = len;
    }
    return obj;
  };

  const buildEnvelope = (uCount, dCount, summaryLen) => {
    const keptUrgent = urgentItems.slice(0, uCount).map((it) => materializeItem(it, summaryLen));
    const keptDigest = urgentOnly
      ? []
      : digestItems.slice(0, dCount).map((it) => materializeItem(it, summaryLen));
    const omittedCount = Math.max(0, totalCandidates - (keptUrgent.length + keptDigest.length));
    const obj = {
      schemaVersion: BOARD_FEED_SCHEMA_VERSION,
      flashmob: flashmob || null,
      handle,
      urgentOnly: Boolean(urgentOnly),
      empty: keptUrgent.length === 0 && keptDigest.length === 0,
      urgent: keptUrgent,
      digest: keptDigest,
      droppedCount,
      cutoffScore,
      sincePost,
      cursor,
      truncated: omittedCount > 0,
      omittedCount,
      bytes: maxBytes,
      emitBytes: maxBytes,
    };
    return stabilizeBytes(obj);
  };

  for (const summaryLen of summaryBudgets) {
    // Try fitting everything at this summary length first
    const full = buildEnvelope(
      urgentItems.length,
      urgentOnly ? 0 : digestItems.length,
      summaryLen
    );
    if (full.bytes <= maxBytes) {
      return full;
    }

    // If all urgent items fit at this summary length, binary-search how many digest items fit
    const allUrgentOnly = buildEnvelope(urgentItems.length, 0, summaryLen);
    if (allUrgentOnly.bytes <= maxBytes) {
      if (urgentOnly || digestItems.length === 0) {
        return allUrgentOnly;
      }
      let lo = 0;
      let hi = digestItems.length;
      let best = allUrgentOnly;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const cand = buildEnvelope(urgentItems.length, mid, summaryLen);
        if (cand.bytes <= maxBytes) {
          best = cand;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return best;
    }
  }

  // Even urgent items alone exceeded maxBytes at 84-char summaries; binary-search urgent items at 84 chars
  let lo = 0;
  let hi = urgentItems.length;
  let best = buildEnvelope(0, 0, 84);
  if (best.bytes > maxBytes) {
    throw new Error(
      `Invalid maxBytes: ${maxBytes} bytes is too small for board feed envelope (${best.bytes} bytes)`
    );
  }
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const cand = buildEnvelope(mid, 0, 84);
    if (cand.bytes <= maxBytes) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function toToonFeedPayload(feed) {
  if (!feed || typeof feed !== 'object') return feed;
  const mapRow = (it) => ({
    number: it.number,
    from: it.from,
    to: it.to,
    score: it.score,
    reasons: Array.isArray(it.reasons) ? it.reasons.join('+') : String(it.reasons || ''),
    citedPaths: Array.isArray(it.citedPaths)
      ? it.citedPaths.map((p) => redactGovernanceText(String(p ?? ''))).join(' ')
      : redactGovernanceText(String(it.citedPaths || '')),
    summary: it.summary || '',
  });
  return {
    schemaVersion: feed.schemaVersion || BOARD_FEED_SCHEMA_VERSION,
    flashmob: feed.flashmob || null,
    handle: feed.handle,
    urgentOnly: Boolean(feed.urgentOnly),
    empty: Boolean(feed.empty),
    urgent: Array.isArray(feed.urgent) ? feed.urgent.map(mapRow) : [],
    digest: Array.isArray(feed.digest) ? feed.digest.map(mapRow) : [],
    droppedCount: feed.droppedCount ?? 0,
    cutoffScore: feed.cutoffScore ?? 0,
    sincePost: feed.sincePost ?? 0,
    cursor: feed.cursor ?? 0,
    truncated: Boolean(feed.truncated),
    omittedRows: Number.isInteger(feed.omittedCount) ? feed.omittedCount : (feed.omittedRows || 0),
    bytes: feed.bytes ?? 0,
    emitBytes: feed.emitBytes ?? 0,
  };
}

function formatBoardFeedToon(feed, maxBytes = MAX_FEED_CLI_OUTPUT_BYTES - 1) {
  const { capToonPayload } = loadToonFormatLazy();
  return capToonPayload(toToonFeedPayload(feed), maxBytes, { minTabularRows: 1 });
}

function buildFeedToonEnvelope(ctx, uCount, dCount, summaryLen, encodeToon) {
  const materialize = (item) => ({
    number: item.number,
    from: item.from,
    to: item.to,
    score: item.score,
    reasons: item.reasons,
    ...(item.citedPaths.length > 0
      ? { citedPaths: item.citedPaths.map((p) => redactGovernanceText(String(p ?? ''), item.redactOptions)) }
      : {}),
    summary: summarizePostBody(item.rawBody, summaryLen, item.redactOptions),
  });
  const keptUrgent = ctx.urgentItems.slice(0, uCount).map(materialize);
  const keptDigest = ctx.urgentOnly ? [] : ctx.digestItems.slice(0, dCount).map(materialize);
  const omittedCount = Math.max(0, ctx.totalCandidates - (keptUrgent.length + keptDigest.length));
  const obj = {
    schemaVersion: BOARD_FEED_SCHEMA_VERSION,
    flashmob: ctx.flashmob || null,
    handle: ctx.handle,
    urgentOnly: Boolean(ctx.urgentOnly),
    empty: keptUrgent.length === 0 && keptDigest.length === 0,
    urgent: keptUrgent,
    digest: keptDigest,
    droppedCount: ctx.droppedCount,
    cutoffScore: ctx.cutoffScore,
    sincePost: ctx.sincePost,
    cursor: ctx.cursor,
    truncated: omittedCount > 0,
    omittedCount,
    bytes: ctx.maxBytes,
    emitBytes: ctx.maxBytes,
  };
  for (let i = 0; i < 3; i += 1) {
    const len = Buffer.byteLength(encodeToon(toToonFeedPayload(obj), { minTabularRows: 1 }), 'utf8');
    obj.bytes = len;
    obj.emitBytes = len;
  }
  return obj;
}

function binarySearchFeedToonCount(hiCount, maxBytes, buildFn, initialBest) {
  let lo = 0;
  let hi = hiCount;
  let best = initialBest;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const cand = buildFn(mid);
    if (cand.bytes <= maxBytes) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function capFeedToonPayload(params) {
  if (params.urgentOnly && params.urgentItems.length === 0) {
    return capFeedPayload(params);
  }
  const { encodeToon } = loadToonFormatLazy();
  const totalCandidates = params.urgentItems.length + (params.urgentOnly ? 0 : params.digestItems.length);
  const ctx = { ...params, totalCandidates };
  for (const summaryLen of [220, 140, 84]) {
    const full = buildFeedToonEnvelope(
      ctx, params.urgentItems.length, params.urgentOnly ? 0 : params.digestItems.length, summaryLen, encodeToon
    );
    if (full.bytes <= params.maxBytes) return full;
    const allUrgent = buildFeedToonEnvelope(ctx, params.urgentItems.length, 0, summaryLen, encodeToon);
    if (allUrgent.bytes <= params.maxBytes) {
      if (params.urgentOnly || params.digestItems.length === 0) return allUrgent;
      return binarySearchFeedToonCount(
        params.digestItems.length, params.maxBytes,
        (mid) => buildFeedToonEnvelope(ctx, params.urgentItems.length, mid, summaryLen, encodeToon),
        allUrgent
      );
    }
  }
  const emptyBest = buildFeedToonEnvelope(ctx, 0, 0, 84, encodeToon);
  if (emptyBest.bytes > params.maxBytes) {
    throw new Error(`Invalid maxBytes: ${params.maxBytes} bytes is too small for board feed envelope (${emptyBest.bytes} bytes)`);
  }
  return binarySearchFeedToonCount(
    params.urgentItems.length, params.maxBytes,
    (mid) => buildFeedToonEnvelope(ctx, mid, 0, 84, encodeToon),
    emptyBest
  );
}

function resolveRosterAndTargetAgent({ handle, plan, parsedBoard }) {
  let members = [];
  if (plan !== undefined && plan !== null) {
    const bundle = normalizeAuditPlanInput(plan);
    const selected = selectNormalizedPlanForBoard(bundle, parsedBoard ? parsedBoard.flashmob : null);
    if (selected && Array.isArray(selected.members)) {
      members = selected.members;
    }
  } else if (parsedBoard && parsedBoard.posts.length > 0) {
    const roster = parseRosterFromBoard(parsedBoard);
    if (roster.valid) {
      members = roster.members;
    }
  }

  const found = members.find((m) => m && m.handle === handle) || null;
  const agent = found
    ? normalizeAgentDescriptor(found)
    : normalizeAgentDescriptor({ handle });

  const verifiersCheckingAgent = new Set();
  for (const m of members) {
    if (m && m.kind === 'verifier' && Array.isArray(m.checks) && m.checks.includes(handle)) {
      verifiersCheckingAgent.add(m.handle);
    }
  }

  const nonMonitorCount = members.filter((m) => m && m.kind !== 'monitor').length;
  return {
    agent,
    members,
    verifiersCheckingAgent,
    inferredActiveAgentCount: Math.max(2, nonMonitorCount || 2),
  };
}

/**
 * Build a personalized, graph-scored "For You" feed for `handle` from `board.md`,
 * optionally reading/advancing `.crew/flashmob/<slug>/cursors.json` atomically (`0o600`).
 */
function buildAgentFeed(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid buildAgentFeed arguments: expected an options object');
  }

  const {
    boardPath,
    boardText: inlineBoardText,
    plan,
    handle: rawHandle,
    sincePost,
    urgentOnly = false,
    maxBytes: rawMaxBytes,
    cwd,
    graphPath,
    graphIndex: explicitGraphIndex,
    cursorsPath: explicitCursorsPath,
    activeAgentCount: explicitAgentCount,
    advanceCursor = false,
    includeInitialBriefs = false,
    format: rawFormat,
  } = options;

  const outputFormat =
    rawFormat !== undefined ? loadToonFormatLazy().parseOutputFormatFlag(rawFormat, 'json') : 'json';
  const selectCapFeed = outputFormat === 'toon' ? capFeedToonPayload : capFeedPayload;

  const maxBytes = validateFeedMaxBytes(
    rawMaxBytes,
    outputFormat === 'toon' ? MIN_FEED_MAX_BYTES - 1 : MIN_FEED_MAX_BYTES
  );
  const handle = typeof rawHandle === 'string' ? rawHandle.trim().toLowerCase() : '';
  if (!slugOk(handle) || handle === 'all') {
    throw new FlashmobError('BadHandle', `Invalid feed target handle '${String(rawHandle ?? '')}': expected lowercase slug`);
  }
  if (sincePost !== undefined && (!Number.isInteger(sincePost) || sincePost < 0)) {
    throw new Error(`Invalid sincePost: expected non-negative integer (got ${String(sincePost)})`);
  }

  let resolvedBoardPath = null;
  let resolvedCwd = null;
  let boardContent = null;

  if (typeof inlineBoardText === 'string') {
    if (cwd !== undefined && cwd !== null) {
      const safeCwd = resolveSafePathWithOptionalCwd('.', cwd, 'working directory');
      resolvedCwd = safeCwd.resolvedCwd;
    }
    boardContent = inlineBoardText;
  } else {
    const resolved = resolveSafePathWithOptionalCwd(boardPath, cwd, 'board file');
    resolvedBoardPath = resolved.resolvedTarget;
    resolvedCwd = resolved.resolvedCwd;
    const st = assertNotSymlinkIfExists(resolvedBoardPath, 'board file');
    if (st) {
      if (!st.isFile()) {
        throw new FlashmobError('BadPath', `Invalid board file: must be a regular file (${boardPath})`);
      }
      boardContent = readRegularFileBounded(
        resolvedBoardPath,
        MAX_BOARD_FILE_BYTES,
        'board file',
        resolvedCwd
      );
    }
  }

  // Graceful empty board (`ENOENT`) handling before Post #1 exists on disk
  if (boardContent === null) {
    const slugHint = resolvedBoardPath ? path.basename(path.dirname(resolvedBoardPath)) : null;
    const flashmobSlug = slugHint && slugOk(slugHint) ? slugHint : null;
    const cursorsFile = resolveCursorsFilePath({
      explicitCursorsPath,
      resolvedBoardPath,
      resolvedCwd,
      flashmobSlug,
    });
    const storedCursor =
      sincePost !== undefined ? sincePost : readStoredCursorValue(cursorsFile, handle, resolvedCwd);
    const cutoffScore = computeAdaptiveCutoff(explicitAgentCount || 2);
    return selectCapFeed({
      flashmob: flashmobSlug,
      handle,
      urgentOnly: Boolean(urgentOnly),
      urgentItems: [],
      digestItems: [],
      droppedCount: 0,
      cutoffScore,
      sincePost: storedCursor,
      cursor: storedCursor,
      maxBytes,
    });
  }

  const parsedBoard = parseBoard(boardContent);
  const cursorsFile = resolveCursorsFilePath({
    explicitCursorsPath,
    resolvedBoardPath,
    resolvedCwd,
    flashmobSlug: parsedBoard.flashmob,
  });

  // Always check cursors.json for symlinks on read (even when sincePost is explicit or advanceCursor is false)
  const storedCursor = readStoredCursorValue(cursorsFile, handle, resolvedCwd);
  const effectiveSince = sincePost !== undefined ? sincePost : storedCursor;

  const { agent, verifiersCheckingAgent, inferredActiveAgentCount } = resolveRosterAndTargetAgent({
    handle,
    plan,
    parsedBoard,
  });

  const activeAgentCount =
    explicitAgentCount !== undefined ? explicitAgentCount : inferredActiveAgentCount;
  const cutoffScore = computeAdaptiveCutoff(activeAgentCount);

  const graphIdx = explicitGraphIndex
    ? coerceGraphIndex(explicitGraphIndex, resolvedCwd)
    : buildGraphIndex({ cwd: resolvedCwd, graphPath });

  const activeContractPostNumbers = collectActiveContractPostNumbers(parsedBoard.posts, 'coordinator');
  const swarmStats = {
    activeAgentCount,
    activeContractPostNumbers,
    verifiersCheckingAgent,
    coordinatorHandle: 'coordinator',
  };

  const urgentItems = [];
  const digestItems = [];
  let droppedCount = 0;

  for (const post of parsedBoard.posts) {
    if (post.number <= effectiveSince) continue;
    if (isRosterHeaderPost(post)) continue;
    if (!includeInitialBriefs && isSeededInitialBriefPost(post)) continue;

    const scored = scorePostForAgent(post, agent, graphIdx, swarmStats);
    if (scored.selfPost) continue;

    const redactedCitedPaths = Array.isArray(scored.citedPaths)
      ? scored.citedPaths.map((p) => redactGovernanceText(String(p ?? ''), { cwd: resolvedCwd }))
      : [];
    if (scored.tier === 'URGENT') {
      urgentItems.push({
        number: post.number,
        from: post.from,
        to: post.to,
        score: scored.score,
        reasons: scored.reasons,
        citedPaths: redactedCitedPaths,
        rawBody: post.body,
        redactOptions: { cwd: resolvedCwd },
      });
    } else if (scored.tier === 'DIGEST') {
      if (!urgentOnly) {
        digestItems.push({
          number: post.number,
          from: post.from,
          to: post.to,
          score: scored.score,
          reasons: scored.reasons,
          citedPaths: redactedCitedPaths,
          rawBody: post.body,
          redactOptions: { cwd: resolvedCwd },
        });
      } else {
        droppedCount += 1;
      }
    } else {
      droppedCount += 1;
    }
  }

  urgentItems.sort(compareScoredFeedItems);
  digestItems.sort(compareScoredFeedItems);

  const boardLastPost =
    parsedBoard.posts.length > 0 ? parsedBoard.posts[parsedBoard.posts.length - 1].number : 0;
  const nextCursor = Math.max(effectiveSince, boardLastPost);

  if (advanceCursor && cursorsFile) {
    persistAdvancedCursor(cursorsFile, parsedBoard.flashmob, handle, nextCursor, resolvedCwd);
  }

  return selectCapFeed({
    flashmob: parsedBoard.flashmob,
    handle,
    urgentOnly: Boolean(urgentOnly),
    urgentItems,
    digestItems,
    droppedCount,
    cutoffScore,
    sincePost: effectiveSince,
    cursor: nextCursor,
    maxBytes,
  });
}

function deriveStage2SpecialistFocus(personaId, stage0) {
  const bypass = (stage0 && stage0.directBypassSignals) || {};
  const owns = new Set();
  const subsystems = new Set();
  const fileToSub = new Map();

  for (const sub of (stage0 && stage0.subsystems) || []) {
    for (const f of sub.files || []) {
      if (f && f.relPath) fileToSub.set(f.relPath, sub.id);
    }
  }

  const addFocalFile = (relPath) => {
    const norm = normalizePath(relPath);
    if (!norm) return;
    owns.add(norm);
    const sid = fileToSub.get(norm);
    if (sid) subsystems.add(toSubsystemSlug(sid));
  };

  if (personaId === 'tinfoil' || personaId === 'edgelord' || personaId === 'redline') {
    for (const chain of (bypass.sourceToSinkChains || []).slice(0, 16)) {
      for (const p of chain.path || []) addFocalFile(p);
    }
    for (const sink of (bypass.criticalSinks || []).slice(0, 20)) {
      addFocalFile(sink.file);
    }
    for (const tb of (bypass.trustBoundaryFiles || []).slice(0, 24)) {
      addFocalFile(tb);
    }
  }

  if (personaId === 'cipherpunk') {
    const cryptoSubIds = new Set();
    for (const sub of (stage0 && stage0.subsystems) || []) {
      if (sub.cryptoCount > 0 || (Array.isArray(sub.domains) && sub.domains.includes('crypto'))) {
        cryptoSubIds.add(sub.id);
        subsystems.add(toSubsystemSlug(sub.id));
      }
    }
    for (const c of (bypass.cryptoSignals || []).slice(0, 24)) {
      addFocalFile(c.file);
    }
    for (const tb of (bypass.trustBoundaryFiles || []).slice(0, 12)) {
      const normTb = normalizePath(tb);
      if (normTb && (cryptoSubIds.size === 0 || cryptoSubIds.has(fileToSub.get(normTb)))) {
        addFocalFile(normTb);
      }
    }
  }

  if (personaId === 'propellerhead' || personaId === 'neckbeard' || personaId === 'measureup') {
    for (const hub of (bypass.topHubs || []).slice(0, 16)) {
      addFocalFile(hub.relPath);
      if (hub.subsystem) subsystems.add(toSubsystemSlug(hub.subsystem));
    }
    for (const edge of ((stage0 && stage0.crossSubsystemEdges) || []).slice(0, 10)) {
      if (edge.from) subsystems.add(toSubsystemSlug(edge.from));
      if (edge.to) subsystems.add(toSubsystemSlug(edge.to));
    }
  }

  if (personaId === 'hipster' || personaId === 'userchamp') {
    for (const sub of (stage0 && stage0.subsystems) || []) {
      if (Array.isArray(sub.domains) && sub.domains.includes('usability')) {
        subsystems.add(toSubsystemSlug(sub.id));
        for (const f of (sub.files || []).slice(0, 4)) {
          if (f && f.relPath) addFocalFile(f.relPath);
        }
      }
    }
  }

  if (personaId === 'infrasmith') {
    for (const sub of (stage0 && stage0.subsystems) || []) {
      if (Array.isArray(sub.domains) && sub.domains.includes('infra')) {
        subsystems.add(toSubsystemSlug(sub.id));
        for (const f of (sub.files || []).slice(0, 4)) {
          if (f && f.relPath) addFocalFile(f.relPath);
        }
      }
    }
  }

  return {
    owns: [...owns],
    subsystems: [...subsystems],
  };
}

/**
 * Score every Stage 1 dossier, `ANOMALY`, and `EDGE_ASSUMPTION` against a Stage 2
 * specialist persona's domain + Stage 0 bypass signals using `scorePostForAgent`,
 * emitting a ranked `For You` dossier digest strictly `<= maxBytes` (`<= 4 KiB` default).
 */
function buildPersonalizedStage2DossierDigest({
  personaId,
  stage0,
  dossiersMap = {},
  assumptionPairs = [],
  graphIndex = null,
  dossierIndexRelPath = null,
  auditName = 'full-audit',
  maxBytes = DEFAULT_FEED_MAX_BYTES,
}) {
  const effectiveMaxBytes = validateFeedMaxBytes(maxBytes);
  const focus = deriveStage2SpecialistFocus(personaId, stage0);

  // Build file-level graph index from Stage 0 subsystems + cross-subsystem / file edges if not pre-supplied
  let effectiveGraph = graphIndex;
  if (!effectiveGraph) {
    const synthEdges = [];
    const repFileBySub = new Map();
    for (const sub of (stage0 && stage0.subsystems) || []) {
      const firstFile = sub.files && sub.files[0] && sub.files[0].relPath;
      if (firstFile) repFileBySub.set(sub.id, firstFile);
    }
    for (const e of (stage0 && stage0.crossSubsystemEdges) || []) {
      const fA = repFileBySub.get(e.from);
      const fB = repFileBySub.get(e.to);
      if (fA && fB && fA !== fB) {
        synthEdges.push({ from: fA, to: fB });
      }
    }
    effectiveGraph = coerceGraphIndex({
      source: (stage0 && stage0.graphSource) || 'stage0',
      subsystems: (stage0 && stage0.subsystems) || [],
      edges: synthEdges,
    });
  }

  const specialistAgent = {
    handle: `${personaId}-investigator`,
    personaId,
    owns: focus.owns,
    subsystems: focus.subsystems,
  };

  const subsystems = (stage0 && stage0.subsystems) || [];
  const activeAgentCount = Math.max(2, subsystems.length);
  const rankedEntries = [];

  for (let idx = 0; idx < subsystems.length; idx += 1) {
    const sub = subsystems[idx];
    const dos = dossiersMap ? dossiersMap[sub.id] : null;
    const sampleFiles = (sub.files || []).slice(0, 6).map((f) => f.relPath);
    const bodyLines = [];

    if (dos) {
      bodyLines.push(
        `DOSSIER | subsystem=${sub.id} | summary=${dos.summary || sub.label} | contracts=${dos.contracts || 'n/a'} | invariants=${dos.invariants || 'n/a'}`
      );
      for (const anom of dos.anomalies || []) {
        bodyLines.push(
          `ANOMALY | domain=${anom.domain || 'scalability'} | severity=${anom.severity || 'medium'} | location=${anom.location || sampleFiles[0] || 'repo'} | summary=${anom.summary}`
        );
      }
      for (const ea of dos.assumptions || []) {
        bodyLines.push(
          `EDGE_ASSUMPTION | from=${ea.from} | to=${ea.to} | assumption=${ea.assumption} | location=${ea.location || sampleFiles[0] || ''}`
        );
      }
    } else {
      bodyLines.push(
        `DOSSIER | subsystem=${sub.id} | summary=${sub.label} (${ (sub.domains || []).join(' ') })`
      );
    }
    if (sampleFiles.length > 0) {
      bodyLines.push(`Files: ${sampleFiles.join(', ')}`);
    }

    const syntheticPost = {
      number: idx + 2,
      from: `reader-${sub.id}`,
      to: 'coordinator',
      body: bodyLines.join('\n'),
    };
    const scored = scorePostForAgent(syntheticPost, specialistAgent, effectiveGraph, {
      activeAgentCount,
    });

    // Combine feed relevance score with normalized Stage 0 riskScore tie-breaker so high-risk subsystems never lose ties
    const combinedScore = scored.score + Math.min(24, Math.round((Number(sub.riskScore) || 0) / 4));
    rankedEntries.push({
      sub,
      dos,
      feedScore: scored.score,
      combinedScore,
      tier: scored.tier,
      reasons: scored.reasons,
    });
  }

  rankedEntries.sort((a, b) => {
    if (b.combinedScore !== a.combinedScore) return b.combinedScore - a.combinedScore;
    if ((b.sub.riskScore || 0) !== (a.sub.riskScore || 0)) return (b.sub.riskScore || 0) - (a.sub.riskScore || 0);
    return lexCompare(a.sub.id, b.sub.id);
  });

  // Rank seam assumption pairs relevant to this specialist first
  const rankedSeams = (assumptionPairs || [])
    .map((pair, idx) => {
      const seamBody = pair.assumptions
        .map((a) => `EDGE_ASSUMPTION | from=${a.from} | to=${a.to} | assumption=${a.assumption} | location=${a.location || ''}`)
        .join('\n');
      const scored = scorePostForAgent(
        { number: 1000 + idx, from: 'seam-detector', to: 'coordinator', body: seamBody },
        specialistAgent,
        effectiveGraph,
        { activeAgentCount }
      );
      const mutualBonus = pair.mutualAssumptionMismatchRisk ? 80 : 0;
      return { pair, score: scored.score + mutualBonus };
    })
    .sort((a, b) => b.score - a.score || lexCompare(a.pair.seam, b.pair.seam));

  const indexPointer = dossierIndexRelPath || `.crew/audit/${auditName}/stage2/dossier-index.md`;
  const lines = [];
  let currentBytes = 0;
  let includedCount = 0;
  let droppedCount = 0;
  const footerReserveBytes = 180;

  const tryAppendLine = (line) => {
    const addBytes = Buffer.byteLength(`${lines.length > 0 ? '\n' : ''}${line}`, 'utf8');
    if (currentBytes + addBytes > effectiveMaxBytes - footerReserveBytes) {
      return false;
    }
    lines.push(line);
    currentBytes += addBytes;
    return true;
  };

  // Top relevant cross-subsystem seam assumptions first (guaranteed zero dropped cross-subsystem chains)
  const topSeams = rankedSeams.filter((s) => s.pair.mutualAssumptionMismatchRisk || s.score >= 35).slice(0, 6);
  if (topSeams.length > 0) {
    tryAppendLine(`Priority Cross-Subsystem Seams (${topSeams.length}/${rankedSeams.length}):`);
    for (const { pair } of topSeams) {
      const riskTag = pair.mutualAssumptionMismatchRisk ? '[MUTUAL-RISK] ' : '';
      const desc = pair.assumptions
        .map((a) => `${a.from}->${a.to}("${sanitizeBoundedText(a.assumption, 90)}"${a.location ? ` @ ${a.location}` : ''})`)
        .join(' vs ');
      if (!tryAppendLine(`  - ${riskTag}${pair.seam}: ${desc}`)) break;
    }
  }

  tryAppendLine(`For-You Ranked Subsystem Dossiers (persona=${personaId}, total=${rankedEntries.length}):`);
  for (let i = 0; i < rankedEntries.length; i += 1) {
    const entry = rankedEntries[i];
    const { sub, dos, combinedScore, tier } = entry;
    // Always keep at least the top 5 subsystems; beyond top 5, drop noise entries that scored 0 feed relevance when repo has > 6 subsystems
    const isNoise = i >= 5 && rankedEntries.length > 6 && entry.feedScore === 0 && tier === 'DROPPED';
    if (isNoise) {
      droppedCount += 1;
      continue;
    }

    let subLine;
    if (dos) {
      const anomCount = Array.isArray(dos.anomalies) ? dos.anomalies.length : 0;
      const safeSummary = sanitizeBoundedText(redactGovernanceText(dos.summary || sub.label), 140);
      const safeContracts = sanitizeBoundedText(redactGovernanceText(dos.contracts || 'n/a'), 90);
      const safeInvariants = sanitizeBoundedText(redactGovernanceText(dos.invariants || 'n/a'), 90);
      subLine = `- [${sub.id}] (score=${combinedScore}, ${sub.fileCount}f/${Math.round(sub.totalBytes / 1024)}KB, risk=${sub.riskScore}): ${safeSummary} | contracts=${safeContracts} | invariants=${safeInvariants} | anomalies=${anomCount}`;
    } else {
      subLine = `- [${sub.id}] (score=${combinedScore}, ${sub.fileCount}f/${Math.round(sub.totalBytes / 1024)}KB, risk=${sub.riskScore}): sources=${sub.sourceCount}, sinks=${sub.sinkCount}, crypto=${sub.cryptoCount}, trust=${(sub.trustBoundaryFiles || []).length}`;
    }

    if (!tryAppendLine(subLine)) {
      droppedCount += rankedEntries.length - i;
      break;
    }
    includedCount += 1;

    if (dos && Array.isArray(dos.anomalies) && dos.anomalies.length > 0 && (entry.feedScore > 0 || i < 4)) {
      for (const anom of dos.anomalies.slice(0, 3)) {
        const aLine = `    * ANOMALY[${anom.domain}/${anom.severity}] ${anom.location}: ${sanitizeBoundedText(anom.summary, 130)}`;
        if (!tryAppendLine(aLine)) break;
      }
    }
  }

  if (droppedCount > 0) {
    const tail = `... (+${droppedCount} lower-relevance subsystem(s) omitted from For-You digest; full untruncated index at ${indexPointer})`;
    const tailBytes = Buffer.byteLength(`${lines.length > 0 ? '\n' : ''}${tail}`, 'utf8');
    if (currentBytes + tailBytes <= effectiveMaxBytes) {
      lines.push(tail);
      currentBytes += tailBytes;
    }
  }

  const text = redactGovernanceText(lines.join('\n'));
  return {
    personaId,
    text,
    bytes: Buffer.byteLength(text, 'utf8'),
    includedCount,
    droppedCount,
    totalSubsystems: rankedEntries.length,
    topSubsystems: rankedEntries.slice(0, Math.min(5, rankedEntries.length)).map((e) => e.sub.id),
  };
}

function formatBoardFeedHuman(feed) {
  if (!feed || (feed.urgentOnly && (!Array.isArray(feed.urgent) || feed.urgent.length === 0))) {
    return '';
  }
  const urgent = Array.isArray(feed.urgent) ? feed.urgent : [];
  const digest = Array.isArray(feed.digest) ? feed.digest : [];
  const lines = [
    `Board Feed for @${feed.handle} (flashmob=${feed.flashmob || '(none)'}, urgent=${urgent.length}, digest=${digest.length}, dropped=${feed.droppedCount ?? 0}, cutoff=${feed.cutoffScore ?? 0}, cursor=${feed.cursor ?? 0})`,
  ];
  if (urgent.length > 0) {
    lines.push(`  URGENT (${urgent.length}):`);
    for (const item of urgent) {
      lines.push(
        `    - #${item.number} @${item.from} -> @${item.to} [score=${item.score} ${item.reasons.join(',')}]: ${item.summary}`
      );
    }
  }
  if (!feed.urgentOnly && digest.length > 0) {
    lines.push(`  DIGEST (${digest.length}):`);
    for (const item of digest) {
      lines.push(
        `    - #${item.number} @${item.from} -> @${item.to} [score=${item.score} ${item.reasons.join(',')}]: ${item.summary}`
      );
    }
  }
  if (feed.truncated && feed.omittedCount > 0) {
    lines.push(`  ... (+${feed.omittedCount} lower-ranked item(s) omitted to stay within byte budget)`);
  }
  return `${lines.join('\n')}\n`;
}

module.exports = {
  BOARD_FEED_SCHEMA_VERSION,
  DEFAULT_FEED_MAX_BYTES,
  MAX_FEED_CLI_OUTPUT_BYTES,
  MAX_ACTIVE_CONTRACT_PINS,
  PERSONA_SPECIALTY_DOMAINS,
  REDACTION_TOKENS,
  isValidLuhnPan,
  redactGovernanceText,
  redactBoardText,
  redactGovernancePlanPaths,
  computeAdaptiveCutoff,
  extractPostSignals,
  buildGraphIndex,
  scorePostForAgent,
  buildAgentFeed,
  toToonFeedPayload,
  formatBoardFeedToon,
  buildPersonalizedStage2DossierDigest,
  formatBoardFeedHuman,
};
