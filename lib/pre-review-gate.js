'use strict';
/**
 * Zero-dependency Mechanical Pre-Review Gate (`lib/pre-review-gate.js`)
 * for CrewFlashMob (`crew-flashmob gate`).
 *
 * Runs deterministically in `< 1 s` (excluding optional `--test-cmd`) before
 * any reviewer or verifier LLM (`NeckBeard`, `EdgeLord`, `TinFoil`) is spawned:
 *   1. Ownership & diff boundary check via `auditSliceChanges()` (`lib/slice-audit.js`)
 *      when `--plan` (+ optional `--handle`, defaulting to `'all'`) is supplied.
 *   2. LOC & file-scope budget check (`--max-added-lines`, `--max-files`)
 *      excluding `.crew/**` operational artifacts.
 *   3. Deterministic `O(N)` static security & anti-pattern scan over added diff
 *      lines only (dynamic code evaluation, function constructor, shell-enabled
 *      process spawning, disabled TLS certificate verification, weak MD5 digest,
 *      deprecated IV-less cipher, hardcoded credential prefixes, and workspace
 *      symlinks) with explicit allowlist support.
 *   4. Optional bounded test/typecheck/lint execution (`--test-cmd`, `shell: false`,
 *      no shell interpreters or unquoted shell operators) that condenses failure
 *      output down to only the failing assertion + user stack frame (`<= 1024` bytes).
 *
 * When `passed === false`, `bounceToWriter` is `true` so the coordinator bounces
 * straight back to the owning writer with 0 reviewer LLM tokens spent.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');

const {
  FlashmobError,
  normalizePath,
  pathsConflict,
  planFlashmob,
  slugOk,
} = require('./flashmob');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  getHomeDir,
  readRegularFileBounded,
} = require('./fs-safe');
const {
  HARDENED_GIT_FLAGS,
  MAX_SLICE_AUDIT_OUTPUT_BYTES,
  auditSliceChanges,
  buildScrubbedGitEnv,
} = require('./slice-audit');

const PRE_REVIEW_GATE_SCHEMA_VERSION = 1;
const MAX_PRE_REVIEW_GATE_OUTPUT_BYTES = 8192;
const MIN_PRE_REVIEW_GATE_MAX_BYTES = 512;
const MAX_CONDENSED_FAILURE_BYTES = 1024;

const DEFAULT_GIT_TIMEOUT_MS = 15000;
const DEFAULT_TEST_TIMEOUT_MS = 30000;
const MIN_TEST_TIMEOUT_MS = 50;
const MAX_TEST_TIMEOUT_MS = 300000;

const MAX_GIT_DIFF_BYTES = 16 * 1024 * 1024;
const MAX_PLAN_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CONFIG_FILE_BYTES = 256 * 1024;
const MAX_UNTRACKED_SCAN_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TEST_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_BASE_REF_LENGTH = 256;
const MAX_HANDLE_LENGTH = 64;
const MAX_DISPLAY_PATH_LENGTH = 240;
const MAX_REASON_LENGTH = 240;
const MAX_TEST_CMD_LENGTH = 4096;
const MAX_TEST_ARGV_COUNT = 128;
const MAX_BUDGET_LIMIT = 10000000;
const MAX_GRAPH_GATE_PATTERNS = 4;
const MAX_GRAPH_GATE_FILES = 8;
const MAX_GRAPH_GATE_SINKS = 8;

let graphOwnerMod = null;
function loadGraphOwnerLazy() {
  if (!graphOwnerMod) {
    graphOwnerMod = require('./graph-owner');
  }
  return graphOwnerMod;
}

let wcagCdpMod = null;
function loadWcagCdpLazy() {
  if (!wcagCdpMod) {
    wcagCdpMod = require('./wcag-cdp-check');
  }
  return wcagCdpMod;
}

const tok = (...parts) => parts.join('');

// Dynamic token assembly avoids self-matching static repository scanners when
// `lib/pre-review-gate.js` itself appears in a working-tree diff.
const TOK_EVAL = tok('ev', 'al');
const TOK_FUNCTION = tok('Func', 'tion');
const TOK_SHELL = tok('sh', 'ell');
const TOK_REJECT_UNAUTH = tok('reject', 'Unauthorized');
const TOK_TLS_ENV = tok('NODE_TLS_REJECT_', 'UNAUTHORIZED');
const TOK_CREATE_HASH = tok('create', 'Hash');
const TOK_HASHLIB_MD5 = tok('hashlib.', 'md5');
const TOK_MD5 = tok('m', 'd5');
const TOK_CREATE_CIPHER = tok('create', 'Cipher');
const TOK_SQL_PREPARE = tok('.pre', 'pare');
const TOK_SQL_QUERY = tok('.qu', 'ery');
const TOK_SQL_EXEC = tok('.ex', 'ec');
const TOK_SQL_EXECUTE = tok('.exe', 'cute');
const TOK_TPL_OPEN = tok('$', '{');

const DB_RECEIVER_SUFFIXES = Object.freeze([
  'db',
  'database',
  'sqlite',
  'sql',
  'pool',
  'client',
  'conn',
  'connection',
  'tx',
  'trx',
  'knex',
  'prisma',
  'pg',
  'mysql',
  'store',
]);

const SQL_STATEMENT_KEYWORDS_RE =
  /\b(?:select|insert\s+into|update\s+[a-z0-9_"`[\]]+\s+set|delete\s+from|create\s+(?:temp\s+|temporary\s+)?(?:table|index|view|trigger)|drop\s+(?:table|index|view)|alter\s+table|order\s+by|group\s+by|where\b|from\s+[a-z0-9_"`[\]]+|pragma\s+[a-z0-9_]+|values\s*\()/i;

const POLYGLOT_CACHE_DIR_SEGMENTS = new Set([
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
]);

const ALLOWED_TEST_DIR_SEGMENTS = new Set([
  'test',
  'tests',
  '__tests__',
  'spec',
  'specs',
  'e2e',
]);

const LOCKFILE_BASENAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
]);

const WORKSPACE_SYMLINK_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  '.crew',
  '.local',
  '.maestro',
  '.claude',
  '.codex',
  '.gemini',
  '.cursor',
  '.grok',
]);
const MAX_WORKSPACE_SYMLINK_WALK_ENTRIES = 25000;
const MAX_WORKSPACE_SYMLINK_WALK_DEPTH = 16;
const DEFAULT_ADVISORY_MAX_FUNCTION_LINES = 50;
const DEFAULT_ADVISORY_MAX_COMPLEXITY = 12;
const DEFAULT_ADVISORY_MIN_CSS_HEX_COLORS = 4;
const MAX_ADVISORIES_COUNT = 24;

const SECRET_PREFIX_SPECS = Object.freeze([
  { prefix: tok('AK', 'IA'), minTail: 12, charset: 'uppernum', requireMix: false, label: 'AWS access key' },
  { prefix: tok('AS', 'IA'), minTail: 16, charset: 'uppernum', requireMix: true, label: 'AWS session key' },
  { prefix: tok('gh', 'p_'), minTail: 16, charset: 'alnum_', requireMix: false, label: 'GitHub PAT' },
  { prefix: tok('gh', 'o_'), minTail: 16, charset: 'alnum_', requireMix: false, label: 'GitHub OAuth token' },
  { prefix: tok('gh', 'u_'), minTail: 16, charset: 'alnum_', requireMix: false, label: 'GitHub user token' },
  { prefix: tok('gh', 's_'), minTail: 16, charset: 'alnum_', requireMix: false, label: 'GitHub server token' },
  { prefix: tok('gh', 'r_'), minTail: 16, charset: 'alnum_', requireMix: false, label: 'GitHub refresh token' },
  { prefix: tok('github_', 'pat_'), minTail: 16, charset: 'alnum_', requireMix: false, label: 'GitHub fine-grained PAT' },
  { prefix: tok('sk-', 'live-'), minTail: 10, charset: 'alnum_-', requireMix: false, label: 'Live API secret key' },
  { prefix: tok('sk_', 'live_'), minTail: 10, charset: 'alnum_-', requireMix: false, label: 'Stripe live secret key' },
  { prefix: tok('rk_', 'live_'), minTail: 10, charset: 'alnum_-', requireMix: false, label: 'Stripe restricted key' },
  { prefix: tok('sk-', 'proj-'), minTail: 12, charset: 'alnum_-', requireMix: false, label: 'Project API secret key' },
  { prefix: tok('sk-', 'ant-'), minTail: 12, charset: 'alnum_-', requireMix: false, label: 'Anthropic API key' },
  { prefix: tok('sk', '-'), minTail: 20, charset: 'alnum', requireMix: true, label: 'API secret key' },
  { prefix: tok('xox', 'b-'), minTail: 12, charset: 'alnum-', requireMix: true, label: 'Slack bot token' },
  { prefix: tok('xox', 'p-'), minTail: 12, charset: 'alnum-', requireMix: true, label: 'Slack user token' },
  { prefix: tok('xap', 'p-'), minTail: 12, charset: 'alnum-', requireMix: true, label: 'Slack app token' },
  { prefix: tok('AI', 'za'), minTail: 31, charset: 'alnum_-', requireMix: true, label: 'Google API key' },
  { prefix: tok('glp', 'at-'), minTail: 16, charset: 'alnum_-', requireMix: false, label: 'GitLab PAT' },
  { prefix: tok('np', 'm_'), minTail: 20, charset: 'alnum', requireMix: true, label: 'npm access token' },
]);

const PEM_BEGIN_MARKER = tok('-----', 'BEGIN ');
const PEM_PRIVATE_KEY_END = tok('PRIVATE ', 'KEY-----');
const PEM_KEY_KINDS = new Set(['', 'RSA ', 'EC ', 'DSA ', 'OPENSSH ', 'ENCRYPTED ', 'PGP ']);

const PROSE_DOC_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst', '.adoc', '.org']);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.avif', '.tiff', '.tif', '.icns',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.flac', '.aac', '.webm', '.mov', '.avi', '.mkv',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.7z', '.rar', '.zst',
  '.pdf', '.wasm', '.node', '.so', '.dylib', '.dll', '.exe', '.bin', '.o', '.a',
  '.sqlite', '.sqlite3', '.db', '.pyc', '.pyo', '.class', '.jar',
]);

const FORBIDDEN_SHELL_INTERPRETERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'cmd',
  'powershell',
  'pwsh',
]);

const RULE_ID_ALIASES = Object.freeze({
  'code-eval': 'code-eval',
  eval: 'code-eval',
  'new-function': 'new-function',
  function: 'new-function',
  'unsafe-shell': 'unsafe-shell',
  'shell-true': 'unsafe-shell',
  [TOK_SHELL]: 'unsafe-shell',
  'tls-verification-disabled': 'tls-verification-disabled',
  'tls-bypass': 'tls-verification-disabled',
  'reject-unauthorized': 'tls-verification-disabled',
  rejectunauthorized: 'tls-verification-disabled',
  tls: 'tls-verification-disabled',
  'weak-hash-md5': 'weak-hash-md5',
  md5: 'weak-hash-md5',
  'deprecated-cipher': 'deprecated-cipher',
  'create-cipher': 'deprecated-cipher',
  createcipher: 'deprecated-cipher',
  'hardcoded-secret': 'hardcoded-secret',
  secret: 'hardcoded-secret',
  secrets: 'hardcoded-secret',
  'sql-template-interpolation': 'sql-template-interpolation',
  sqli: 'sql-template-interpolation',
  'sql-injection': 'sql-template-interpolation',
  sql: 'sql-template-interpolation',
  'polyglot-cache-artifact': 'polyglot-cache-artifact',
  'polyglot-hygiene': 'polyglot-cache-artifact',
  venv: 'polyglot-cache-artifact',
  pycache: 'polyglot-cache-artifact',
  'uv-lock': 'polyglot-cache-artifact',
  'untracked-scratch-test': 'untracked-scratch-test',
  'scratch-test': 'untracked-scratch-test',
  'unintended-lockfile-dist-bloat': 'unintended-lockfile-dist-bloat',
  'lockfile-bloat': 'unintended-lockfile-dist-bloat',
  'dist-bloat': 'unintended-lockfile-dist-bloat',
});

const SEVERITY_RANK = Object.freeze({
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
});

const CHECK_RANK = Object.freeze({
  ownership: 0,
  budget: 1,
  'static-security': 2,
  'graph-match': 3,
  'test-command': 4,
  wcag: 5,
});

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function hasDotDotSegment(rawPath) {
  const parts = String(rawPath ?? '').split(/[\\/]+/);
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i] === '..') return true;
  }
  return false;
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

function trimTrailingPathSeparators(str) {
  let end = str.length;
  while (end > 0 && (str[end - 1] === '/' || str[end - 1] === '\\')) {
    end -= 1;
  }
  return end === str.length ? str : str.slice(0, end);
}

function collectHomePrefixes(env = process.env) {
  const prefixes = new Set();
  const addCandidate = (val) => {
    if (typeof val !== 'string') return;
    const trimmed = trimTrailingPathSeparators(val.trim());
    if (trimmed.length > 1) prefixes.add(trimmed);
  };
  addCandidate(getHomeDir(env));
  try {
    addCandidate(os.homedir());
  } catch {
    // Ignore if unavailable in restricted sandbox
  }
  try {
    const info = os.userInfo();
    if (info && info.homedir) addCandidate(info.homedir);
  } catch {
    // Ignore if UID has no passwd entry
  }
  return [...prefixes].sort((a, b) => b.length - a.length);
}

function scrubHomeAndWorkspacePaths(text, resolvedCwd, env = process.env) {
  let out = String(text ?? '');
  if (!out) return out;
  if (typeof resolvedCwd === 'string' && resolvedCwd.length > 1) {
    const cwdTrimmed = trimTrailingPathSeparators(resolvedCwd);
    const cwdWithSlash = `${cwdTrimmed}/`;
    const cwdWithBackslash = `${cwdTrimmed}\\`;
    if (out.includes(cwdWithSlash)) {
      out = out.split(cwdWithSlash).join('');
    }
    if (out.includes(cwdWithBackslash)) {
      out = out.split(cwdWithBackslash).join('');
    }
    if (out.includes(cwdTrimmed)) {
      out = out.split(cwdTrimmed).join('.');
    }
  }
  for (const home of collectHomePrefixes(env)) {
    if (out.includes(home)) {
      out = out.split(home).join('~');
    }
  }
  return out;
}

/**
 * Return true when `relPath` is inside `.crew/**` operational storage
 * (`.crew/flashmob/**`, `.crew/audit/**`, `.crew/graph.json`, etc.).
 */
function isCrewOperationalPath(relPath) {
  if (typeof relPath !== 'string') return false;
  const trimmed = relPath.endsWith('/') ? trimTrailingPathSeparators(relPath) : relPath;
  const norm = normalizePath(trimmed);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  return lower === '.crew' || lower.startsWith('.crew/');
}

function isIdentCharCode(code) {
  return (
    (code >= 48 && code <= 57) || // 0-9
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code === 36 // $
  );
}

function isAsciiAlphaNumCode(code) {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122)
  );
}

function isUpperNumCode(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90);
}

function isDigitCode(code) {
  return code >= 48 && code <= 57;
}

function isUpperCode(code) {
  return code >= 65 && code <= 90;
}

function skipHorizontalSpace(str, idx) {
  let i = idx;
  while (i < str.length) {
    const c = str.charCodeAt(i);
    if (c !== 32 && c !== 9) break;
    i += 1;
  }
  return i;
}

/**
 * Tokenize a `--test-cmd` string or validate an argv array without ever invoking
 * a shell. Rejects null bytes, newlines, unclosed quotes, unquoted shell control
 * operators (`;`, `|`, `&`, `>`, `<`, backticks, `$(`), command substitutions
 * inside double quotes, and bare shell interpreter binaries (`sh`, `bash`, `zsh`, etc.).
 */
function tokenizeCommandArgv(testCmd) {
  if (Array.isArray(testCmd)) {
    if (testCmd.length === 0) {
      throw new FlashmobError('BadTestCommand', 'Invalid testCmd: argv array must be non-empty');
    }
    if (testCmd.length > MAX_TEST_ARGV_COUNT) {
      throw new FlashmobError(
        'BadTestCommand',
        `Invalid testCmd: argv count ${testCmd.length} exceeds limit ${MAX_TEST_ARGV_COUNT}`
      );
    }
    const out = [];
    for (let i = 0; i < testCmd.length; i += 1) {
      const item = testCmd[i];
      if (typeof item !== 'string' || item.includes('\0')) {
        throw new FlashmobError('BadTestCommand', `Invalid testCmd[${i}]: expected string without null bytes`);
      }
      if (i === 0 && !item.trim()) {
        throw new FlashmobError('BadTestCommand', 'Invalid testCmd[0]: executable name must be non-empty');
      }
      out.push(item);
    }
    assertSafeTestExecutable(out[0]);
    return out;
  }

  if (typeof testCmd !== 'string') {
    throw new FlashmobError('BadTestCommand', 'Invalid testCmd: expected command string or argv array');
  }
  if (testCmd.includes('\0') || testCmd.includes('\n') || testCmd.includes('\r')) {
    throw new FlashmobError(
      'UnsafeTestCommand',
      'Refusing control characters or multiline commands in --test-cmd'
    );
  }
  const trimmed = testCmd.trim();
  if (!trimmed) {
    throw new FlashmobError('BadTestCommand', 'Invalid --test-cmd: command must be non-empty');
  }
  if (trimmed.length > MAX_TEST_CMD_LENGTH) {
    throw new FlashmobError(
      'BadTestCommand',
      `Invalid --test-cmd: length ${trimmed.length} exceeds ${MAX_TEST_CMD_LENGTH} characters`
    );
  }

  const argv = [];
  let current = '';
  let hasToken = false;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      continue;
    }

    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
        continue;
      }
      if (ch === '`') {
        throw new FlashmobError(
          'UnsafeTestCommand',
          'Refusing backtick command substitution in --test-cmd'
        );
      }
      if (ch === '$' && trimmed[i + 1] === '(') {
        throw new FlashmobError(
          'UnsafeTestCommand',
          'Refusing $() command substitution in --test-cmd'
        );
      }
      if (ch === '\\' && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          current += next;
          i += 1;
          continue;
        }
      }
      current += ch;
      continue;
    }

    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        argv.push(current);
        if (argv.length > MAX_TEST_ARGV_COUNT) {
          throw new FlashmobError(
            'BadTestCommand',
            `Invalid --test-cmd: argument count exceeds ${MAX_TEST_ARGV_COUNT}`
          );
        }
        current = '';
        hasToken = false;
      }
      continue;
    }

    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }

    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }

    if (
      ch === ';' ||
      ch === '|' ||
      ch === '&' ||
      ch === '>' ||
      ch === '<' ||
      ch === '`'
    ) {
      throw new FlashmobError(
        'UnsafeTestCommand',
        `Refusing unquoted shell operator '${ch}' in --test-cmd (commands execute directly without a shell)`
      );
    }

    if (ch === '$' && (trimmed[i + 1] === '(' || trimmed[i + 1] === '{')) {
      throw new FlashmobError(
        'UnsafeTestCommand',
        'Refusing shell expansion in --test-cmd (commands execute directly without a shell)'
      );
    }

    if (ch === '\\') {
      if (i + 1 >= trimmed.length) {
        throw new FlashmobError('BadTestCommand', 'Invalid trailing backslash escape in --test-cmd');
      }
      current += trimmed[i + 1];
      hasToken = true;
      i += 1;
      continue;
    }

    current += ch;
    hasToken = true;
  }

  if (inSingle || inDouble) {
    throw new FlashmobError('BadTestCommand', 'Unterminated quote in --test-cmd');
  }
  if (hasToken) {
    argv.push(current);
  }
  if (argv.length === 0 || !argv[0]) {
    throw new FlashmobError('BadTestCommand', 'Invalid --test-cmd: missing executable');
  }
  if (argv.length > MAX_TEST_ARGV_COUNT) {
    throw new FlashmobError(
      'BadTestCommand',
      `Invalid --test-cmd: argument count exceeds ${MAX_TEST_ARGV_COUNT}`
    );
  }
  assertSafeTestExecutable(argv[0]);
  return argv;
}

function assertSafeTestExecutable(execName) {
  const normalizedBase = path
    .basename(String(execName).replace(/\\/g, '/'))
    .toLowerCase()
    .replace(/\.exe$/, '');
  if (FORBIDDEN_SHELL_INTERPRETERS.has(normalizedBase)) {
    throw new FlashmobError(
      'UnsafeTestCommand',
      `Refusing shell interpreter '${normalizedBase}' in --test-cmd; invoke the test runner directly`
    );
  }
}

function buildScrubbedTestEnv(baseEnv = process.env) {
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (
      lower.startsWith('dyld_') ||
      lower.startsWith('ld_') ||
      lower === 'bash_env' ||
      lower === 'env' ||
      lower === 'node_options'
    ) {
      continue;
    }
    env[key] = String(value);
  }
  if (!env.CI) env.CI = '1';
  env.NO_COLOR = '1';
  env.FORCE_COLOR = '0';
  return env;
}

function validateRepoRoot(repoRoot) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim() || repoRoot.includes('\0')) {
    throw new FlashmobError('BadPath', 'Invalid cwd: expected non-empty directory path without null bytes');
  }
  assertNoAncestorSymlinks(repoRoot, 'working directory');
  const resolved = path.resolve(repoRoot);
  const st = assertNotSymlinkIfExists(resolved, 'working directory');
  if (!st || !st.isDirectory()) {
    throw new FlashmobError('BadPath', `Working directory not found or not a directory: ${repoRoot}`);
  }
  return resolved;
}

function validateBaseRef(baseRef) {
  if (typeof baseRef !== 'string') {
    throw new FlashmobError('BadBaseRef', 'Invalid baseRef: expected a non-empty git ref string');
  }
  const trimmed = baseRef.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_BASE_REF_LENGTH ||
    trimmed.startsWith('-') ||
    hasControlChars(trimmed) ||
    /\s/.test(trimmed)
  ) {
    throw new FlashmobError('BadBaseRef', `Invalid git base ref '${sanitizeBoundedString(baseRef, 80)}'`);
  }
  return trimmed;
}

function runHardenedGit(resolvedRepoRoot, gitArgs, env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS) {
  const res = spawnSync('git', [...HARDENED_GIT_FLAGS, ...gitArgs], {
    cwd: resolvedRepoRoot,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
    maxBuffer: MAX_GIT_DIFF_BYTES,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (res.error) {
    throw new Error(`Failed to execute git: ${res.error.message}`);
  }
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
  };
}

function parseNulSeparatedPaths(stdout) {
  const out = [];
  if (!stdout) return out;
  const parts = stdout.split('\0');
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i]) out.push(parts[i]);
  }
  return out;
}

function parsePorcelainStatusZ(stdout) {
  const paths = [];
  const untracked = new Set();
  const deleted = new Set();
  if (!stdout) return { paths, untracked, deleted };
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4 || entry[2] !== ' ') continue;
    const x = entry[0];
    const y = entry[1];
    const primaryPath = entry.slice(3);
    if (primaryPath) {
      paths.push(primaryPath);
      if (x === '?' && y === '?') {
        untracked.add(primaryPath);
      } else if (x === 'D' || y === 'D') {
        deleted.add(primaryPath);
      }
    }
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = tokens[i + 1];
      if (origPath) paths.push(origPath);
      i += 1;
    }
  }
  return { paths, untracked, deleted };
}

function canonicalizeRepoRelPath(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return null;
  const trimmed = rawPath.endsWith('/') ? trimTrailingPathSeparators(rawPath) : rawPath;
  return normalizePath(trimmed);
}

/**
 * Parse `git diff -U0 --no-renames --src-prefix=a/ --dst-prefix=b/` output in `O(N)`
 * into `{ addedLinesCount, deletedLinesCount, addedEntries, operationalIgnoredSet }`,
 * excluding `.crew/**` operational paths.
 */
function parseUnifiedZeroDiff(diffStdout) {
  let addedLinesCount = 0;
  let deletedLinesCount = 0;
  const addedEntries = [];
  const operationalPaths = new Set();
  const addedLinesByFile = new Map();

  if (!diffStdout) {
    return { addedLinesCount, deletedLinesCount, addedEntries, operationalPaths, addedLinesByFile };
  }

  let currentFile = null;
  let currentIsOperational = false;
  let inHunk = false;
  let curNewLine = 0;

  let start = 0;
  const len = diffStdout.length;
  while (start < len) {
    let nl = diffStdout.indexOf('\n', start);
    if (nl === -1) nl = len;
    let line = diffStdout.slice(start, nl);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    start = nl + 1;

    if (line.startsWith('diff --git ')) {
      currentFile = null;
      currentIsOperational = false;
      inHunk = false;
      curNewLine = 0;
      continue;
    }

    if (!inHunk) {
      if (line.startsWith('+++ ')) {
        const targetSpec = line.slice(4);
        if (targetSpec === '/dev/null') {
          currentFile = null;
          currentIsOperational = false;
        } else {
          const relRaw = targetSpec.startsWith('b/') ? targetSpec.slice(2) : targetSpec;
          const norm = canonicalizeRepoRelPath(relRaw);
          if (norm && isCrewOperationalPath(norm)) {
            currentFile = norm;
            currentIsOperational = true;
            operationalPaths.add(norm);
          } else {
            currentFile = norm;
            currentIsOperational = false;
          }
        }
        continue;
      }
      if (line.startsWith('--- ') && !currentFile) {
        const srcSpec = line.slice(4);
        if (srcSpec !== '/dev/null') {
          const relRaw = srcSpec.startsWith('a/') ? srcSpec.slice(2) : srcSpec;
          const norm = canonicalizeRepoRelPath(relRaw);
          if (norm && isCrewOperationalPath(norm)) {
            currentIsOperational = true;
            operationalPaths.add(norm);
          }
        }
        continue;
      }
    }

    if (line.startsWith('@@ ')) {
      const plusIdx = line.indexOf(' +', 3);
      if (plusIdx !== -1) {
        let p = plusIdx + 2;
        let num = 0;
        let sawDigit = false;
        while (p < line.length && isDigitCode(line.charCodeAt(p))) {
          num = num * 10 + (line.charCodeAt(p) - 48);
          sawDigit = true;
          p += 1;
        }
        curNewLine = sawDigit ? num : 1;
        inHunk = true;
        continue;
      }
    }

    if (!inHunk) continue;

    const first = line[0];
    if (first === '+') {
      if (!currentIsOperational && currentFile) {
        addedLinesCount += 1;
        addedLinesByFile.set(currentFile, (addedLinesByFile.get(currentFile) || 0) + 1);
        addedEntries.push({
          path: currentFile,
          line: curNewLine,
          text: line.slice(1),
        });
      }
      curNewLine += 1;
    } else if (first === '-') {
      if (!currentIsOperational) {
        deletedLinesCount += 1;
      }
    } else if (first === ' ') {
      curNewLine += 1;
    } else if (first === '\\') {
      // "\ No newline at end of file"
    } else {
      inHunk = false;
    }
  }

  return { addedLinesCount, deletedLinesCount, addedEntries, operationalPaths, addedLinesByFile };
}

function isPolyglotCacheDirName(seg) {
  if (!seg) return false;
  if (POLYGLOT_CACHE_DIR_SEGMENTS.has(seg)) return true;
  return seg.startsWith('.venv');
}

function parseCommittedTreeIndex(lsTreeStdout) {
  const trackedAtBase = new Set();
  const trackedDirsAtBase = new Set();
  const committedSymlinks = new Set();
  if (!lsTreeStdout) return { trackedAtBase, trackedDirsAtBase, committedSymlinks };
  const records = lsTreeStdout.split('\0');
  for (let i = 0; i < records.length; i += 1) {
    const rec = records[i];
    if (!rec) continue;
    const tabIdx = rec.indexOf('\t');
    if (tabIdx <= 0) continue;
    const meta = rec.slice(0, tabIdx);
    const rawPath = rec.slice(tabIdx + 1);
    const norm = canonicalizeRepoRelPath(rawPath);
    if (!norm) continue;
    trackedAtBase.add(norm);
    const parts = norm.split('/');
    let dirPrefix = '';
    for (let j = 0; j < parts.length - 1; j += 1) {
      dirPrefix = dirPrefix ? `${dirPrefix}/${parts[j]}` : parts[j];
      trackedDirsAtBase.add(dirPrefix);
    }
    if (meta.startsWith('120000 ')) {
      committedSymlinks.add(norm);
    }
  }
  return { trackedAtBase, trackedDirsAtBase, committedSymlinks };
}

function scanWorkspaceNewSymlinks(
  resolvedRoot,
  committedSymlinks,
  checkedSymlinkPaths,
  symlinkIssues,
  polyglotScan = null
) {
  const stack = [{ absDir: resolvedRoot, relPrefix: '', depth: 0 }];
  let scanned = 0;
  while (stack.length > 0 && scanned < MAX_WORKSPACE_SYMLINK_WALK_ENTRIES) {
    const { absDir, relPrefix, depth } = stack.pop();
    if (depth > MAX_WORKSPACE_SYMLINK_WALK_DEPTH) continue;
    let entries;
    try {
      entries = fs.readdirSync(absDir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => lexCompare(b.name, a.name));
    for (let i = 0; i < entries.length; i += 1) {
      scanned += 1;
      if (scanned > MAX_WORKSPACE_SYMLINK_WALK_ENTRIES) break;
      const entry = entries[i];
      const name = entry.name;
      if (!name) continue;
      if (depth === 0 && WORKSPACE_SYMLINK_SKIP_DIRS.has(name)) continue;
      if (name === '.git' || name === 'node_modules') continue;

      const relCandidate = relPrefix ? `${relPrefix}/${name}` : name;
      const normRel = canonicalizeRepoRelPath(relCandidate);
      const absEntry = path.join(absDir, name);

      let isSymlink = false;
      let isDir = false;
      let isFile = false;
      try {
        const st = fs.lstatSync(absEntry);
        isSymlink = st.isSymbolicLink();
        isDir = st.isDirectory();
        isFile = st.isFile();
      } catch {
        continue;
      }

      if (isSymlink) {
        const key = normRel || relCandidate;
        if (!committedSymlinks.has(key) && !checkedSymlinkPaths.has(key)) {
          checkedSymlinkPaths.add(key);
          symlinkIssues.push({
            check: 'static-security',
            kind: 'symlink-in-diff',
            severity: 'critical',
            path: key,
            line: null,
            reason: `Refusing newly created/untracked symbolic link in workspace at '${key}'.`,
          });
        }
        continue;
      }

      if (isFile && polyglotScan && name.toLowerCase() === 'uv.lock') {
        const key = normRel || relCandidate;
        const isTrackedNonUntracked =
          polyglotScan.trackedAtBase.has(key) ||
          (polyglotScan.changedNonOperational.has(key) && !polyglotScan.untrackedNonOperational.has(key));
        if (key && !isTrackedNonUntracked && !polyglotScan.polyglotArtifactsByRoot.has(key)) {
          polyglotScan.polyglotArtifactsByRoot.set(key, {
            rootPath: key,
            label: 'uv.lock',
          });
        }
        continue;
      }

      if (isDir) {
        if (isPolyglotCacheDirName(name)) {
          if (polyglotScan) {
            const key = normRel || relCandidate;
            if (key && !polyglotScan.trackedDirsAtBase.has(key)) {
              const rootPath = `${key}/`;
              if (!polyglotScan.polyglotArtifactsByRoot.has(rootPath)) {
                polyglotScan.polyglotArtifactsByRoot.set(rootPath, {
                  rootPath,
                  label: `${name}/`,
                });
              }
            }
          }
          // Skip recursing into polyglot virtualenv/cache dirs to emit 1 clean bounce per dir root
          continue;
        }
        stack.push({ absDir: absEntry, relPrefix: relCandidate, depth: depth + 1 });
      }
    }
  }
}

function classifyPolyglotCacheArtifact(normPath, isUntracked, isTrackedAtBase) {
  if (!normPath) return null;
  const parts = normPath.split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i];
    if (isPolyglotCacheDirName(seg) && (isUntracked || !isTrackedAtBase)) {
      return {
        rootPath: `${parts.slice(0, i + 1).join('/')}/`,
        label: `${seg}/`,
      };
    }
  }
  const baseLower = parts[parts.length - 1].toLowerCase();
  if (baseLower === 'uv.lock' && isUntracked && !isTrackedAtBase) {
    return {
      rootPath: normPath,
      label: 'uv.lock',
    };
  }
  return null;
}

function hasSymlinkInsideRepoRelPath(resolvedRoot, normRelPath) {
  const parts = normRelPath.split('/');
  let cur = resolvedRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) return true;
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      throw err;
    }
  }
  return false;
}

function isLikelyBinaryPath(normRelPath) {
  const ext = path.posix.extname(normRelPath).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

function readFileLinesOrCountBounded(absPath, resolvedRoot) {
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(absPath, openFlags);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { isBinary: false, lineCount: 0, lines: [] };
    if (st.size === 0) return { isBinary: false, lineCount: 0, lines: [] };

    const probeSize = Math.min(st.size, 8192);
    const probe = Buffer.allocUnsafe(probeSize);
    const readProbe = fs.readSync(fd, probe, 0, probeSize, 0);
    for (let i = 0; i < readProbe; i += 1) {
      if (probe[i] === 0) {
        return { isBinary: true, lineCount: 0, lines: [] };
      }
    }

    if (st.size <= MAX_UNTRACKED_SCAN_FILE_BYTES) {
      fs.closeSync(fd);
      const text = readRegularFileBounded(
        absPath,
        MAX_UNTRACKED_SCAN_FILE_BYTES,
        'changed workspace file',
        resolvedRoot
      );
      const rawLines = text.split('\n');
      if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
        rawLines.pop();
      }
      for (let i = 0; i < rawLines.length; i += 1) {
        if (rawLines[i].endsWith('\r')) {
          rawLines[i] = rawLines[i].slice(0, -1);
        }
      }
      return { isBinary: false, lineCount: rawLines.length, lines: rawLines };
    }

    // File > 2 MiB: count newlines in 64 KiB chunks without unbounded heap allocation
    let lineCount = 0;
    let lastByte = 10;
    let pos = 0;
    const buf = Buffer.allocUnsafe(65536);
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, pos);
      if (n === 0) break;
      pos += n;
      for (let i = 0; i < n; i += 1) {
        if (buf[i] === 10) lineCount += 1;
      }
      lastByte = buf[n - 1];
    }
    if (pos > 0 && lastByte !== 10) lineCount += 1;
    return { isBinary: false, lineCount, lines: null, oversizedBytes: st.size };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Already closed before readRegularFileBounded
    }
  }
}

/**
 * Collect git diff metrics, added line records, operational exclusions, and
 * workspace symlink detections in `< 1 s`.
 */
function collectRepoDiffSnapshot(resolvedRoot, { baseRef, env, timeoutMs = DEFAULT_GIT_TIMEOUT_MS } = {}) {
  const gitEnv = buildScrubbedGitEnv(env);
  const insideRes = runHardenedGit(
    resolvedRoot,
    ['rev-parse', '--is-inside-work-tree'],
    gitEnv,
    timeoutMs
  );
  if (!insideRes.ok || insideRes.stdout.trim() !== 'true') {
    throw new FlashmobError('NotGitRepo', `Not a git working tree: ${resolvedRoot}`);
  }

  const changedNonOperational = new Set();
  const operationalPaths = new Set();
  const untrackedNonOperational = new Set();
  const symlinkIssues = [];
  const checkedSymlinkPaths = new Set();

  const recordPath = (rawPath, isUntracked = false) => {
    const norm = canonicalizeRepoRelPath(rawPath);
    if (!norm) return;
    if (isCrewOperationalPath(norm)) {
      operationalPaths.add(norm);
      return;
    }
    changedNonOperational.add(norm);
    if (isUntracked) {
      untrackedNonOperational.add(norm);
    }
  };

  let diffTargetSha = null;
  let hasHead = false;
  if (baseRef !== undefined && baseRef !== null) {
    const validatedRef = validateBaseRef(baseRef);
    const revRes = runHardenedGit(
      resolvedRoot,
      ['rev-parse', '--verify', '--quiet', `${validatedRef}^{commit}`],
      gitEnv,
      timeoutMs
    );
    if (!revRes.ok || !revRes.stdout.trim()) {
      throw new FlashmobError('BadBaseRef', `Unable to resolve git base ref '${validatedRef}' to a commit`);
    }
    diffTargetSha = revRes.stdout.trim();
  } else {
    const headRes = runHardenedGit(
      resolvedRoot,
      ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
      gitEnv,
      timeoutMs
    );
    if (headRes.ok && headRes.stdout.trim()) {
      hasHead = true;
      diffTargetSha = 'HEAD';
    }
  }

  let addedLinesCount = 0;
  let deletedLinesCount = 0;
  let addedEntries = [];
  const addedLinesByFile = new Map();
  let trackedAtBase = new Set();
  let trackedDirsAtBase = new Set();
  let committedSymlinks = new Set();

  if (diffTargetSha) {
    const treeRes = runHardenedGit(
      resolvedRoot,
      ['ls-tree', '-r', '-z', diffTargetSha],
      gitEnv,
      timeoutMs
    );
    if (treeRes.ok) {
      const parsedTree = parseCommittedTreeIndex(treeRes.stdout);
      trackedAtBase = parsedTree.trackedAtBase;
      trackedDirsAtBase = parsedTree.trackedDirsAtBase;
      committedSymlinks = parsedTree.committedSymlinks;
    }

    const namesRes = runHardenedGit(
      resolvedRoot,
      ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', diffTargetSha, '--'],
      gitEnv,
      timeoutMs
    );
    if (!namesRes.ok) {
      throw new Error(`git diff --name-only failed: ${namesRes.stderr.trim() || `exit ${namesRes.status}`}`);
    }
    for (const p of parseNulSeparatedPaths(namesRes.stdout)) {
      recordPath(p, false);
    }

    const unifiedRes = runHardenedGit(
      resolvedRoot,
      [
        'diff',
        '--no-renames',
        '--no-ext-diff',
        '--no-textconv',
        '--no-color',
        '--src-prefix=a/',
        '--dst-prefix=b/',
        '-U0',
        diffTargetSha,
        '--',
      ],
      gitEnv,
      timeoutMs
    );
    if (!unifiedRes.ok) {
      throw new Error(`git diff -U0 failed: ${unifiedRes.stderr.trim() || `exit ${unifiedRes.status}`}`);
    }
    const parsedDiff = parseUnifiedZeroDiff(unifiedRes.stdout);
    addedLinesCount += parsedDiff.addedLinesCount;
    deletedLinesCount += parsedDiff.deletedLinesCount;
    addedEntries = parsedDiff.addedEntries;
    for (const [f, cnt] of parsedDiff.addedLinesByFile.entries()) {
      addedLinesByFile.set(f, (addedLinesByFile.get(f) || 0) + cnt);
    }
    for (const op of parsedDiff.operationalPaths) {
      operationalPaths.add(op);
    }
  }

  const statusRes = runHardenedGit(
    resolvedRoot,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    gitEnv,
    timeoutMs
  );
  if (!statusRes.ok) {
    throw new Error(`git status failed: ${statusRes.stderr.trim() || `exit ${statusRes.status}`}`);
  }
  const parsedStatus = parsePorcelainStatusZ(statusRes.stdout);
  for (const p of parsedStatus.paths) {
    const isUntracked = parsedStatus.untracked.has(p);
    // On unborn HEAD (no commits yet), every existing non-deleted status entry is newly added content
    recordPath(p, isUntracked || (!diffTargetSha && !hasHead && !parsedStatus.deleted.has(p)));
  }

  // Fail closed on any symlink introduced anywhere in changed or operational paths
  for (const normPath of [...changedNonOperational, ...operationalPaths].sort(lexCompare)) {
    if (checkedSymlinkPaths.has(normPath) || committedSymlinks.has(normPath)) continue;
    if (hasSymlinkInsideRepoRelPath(resolvedRoot, normPath)) {
      checkedSymlinkPaths.add(normPath);
      symlinkIssues.push({
        check: 'static-security',
        kind: 'symlink-in-diff',
        severity: 'critical',
        path: normPath,
        line: null,
        reason: `Refusing symbolic link in repository diff at '${normPath}'.`,
      });
    }
  }

  // Detect untracked & gitignored polyglot virtualenv/cache artifacts (`.venv*/`, `uv.lock`, `__pycache__/`, `.pytest_cache/`)
  const polyglotArtifactsByRoot = new Map();
  const polyglotSkippedFiles = new Set();

  // Also walk workspace directory tree (bounded, non-following) to catch newly created symlinks inside gitignored folders (e.g. `data/symlink_to_etc`) AND gitignored polyglot cache/venv artifacts
  scanWorkspaceNewSymlinks(resolvedRoot, committedSymlinks, checkedSymlinkPaths, symlinkIssues, {
    trackedAtBase,
    trackedDirsAtBase,
    changedNonOperational,
    untrackedNonOperational,
    polyglotArtifactsByRoot,
  });

  for (const normPath of [...changedNonOperational].sort(lexCompare)) {
    const isUntracked = untrackedNonOperational.has(normPath);
    const isTracked = trackedAtBase.has(normPath);
    const hit = classifyPolyglotCacheArtifact(normPath, isUntracked, isTracked);
    if (hit) {
      if (!polyglotArtifactsByRoot.has(hit.rootPath)) {
        polyglotArtifactsByRoot.set(hit.rootPath, hit);
      }
      if (hit.rootPath.endsWith('/')) {
        polyglotSkippedFiles.add(normPath);
      }
    }
  }

  // Count lines and queue static security scan for untracked (or unborn-HEAD) regular text files
  for (const normPath of [...untrackedNonOperational].sort(lexCompare)) {
    if (polyglotSkippedFiles.has(normPath)) continue;
    if (hasSymlinkInsideRepoRelPath(resolvedRoot, normPath)) continue;
    const absPath = path.join(resolvedRoot, ...normPath.split('/'));
    const st = assertNotSymlinkIfExists(absPath, 'changed workspace file');
    if (!st || !st.isFile()) continue;
    if (isLikelyBinaryPath(normPath)) continue;

    const inspected = readFileLinesOrCountBounded(absPath, resolvedRoot);
    if (inspected.isBinary) continue;
    addedLinesCount += inspected.lineCount;
    addedLinesByFile.set(normPath, (addedLinesByFile.get(normPath) || 0) + inspected.lineCount);
    if (Array.isArray(inspected.lines)) {
      for (let idx = 0; idx < inspected.lines.length; idx += 1) {
        addedEntries.push({
          path: normPath,
          line: idx + 1,
          text: inspected.lines[idx],
        });
      }
    }
  }

  return {
    changedFiles: [...changedNonOperational].sort(lexCompare),
    untrackedFiles: [...untrackedNonOperational].sort(lexCompare),
    trackedAtBase,
    addedLinesByFile,
    polyglotArtifacts: [...polyglotArtifactsByRoot.values()].sort((a, b) =>
      lexCompare(a.rootPath, b.rootPath)
    ),
    addedLines: addedLinesCount,
    deletedLines: deletedLinesCount,
    operationalIgnored: operationalPaths.size,
    addedEntries,
    symlinkIssues,
  };
}

function normalizeRuleIdAlias(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  if (!key) return null;
  if (key === '*' || key === 'all') return '*';
  return RULE_ID_ALIASES[key] || key;
}

function loadRepoGateAllowlist(resolvedRoot) {
  const neckbeardPath = path.join(resolvedRoot, '.neckbeard.json');
  const st = assertNotSymlinkIfExists(neckbeardPath, '.neckbeard.json');
  if (!st || !st.isFile() || st.size > MAX_CONFIG_FILE_BYTES) return [];
  try {
    const raw = readRegularFileBounded(neckbeardPath, MAX_CONFIG_FILE_BYTES, '.neckbeard.json', resolvedRoot);
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === 'object' &&
      parsed.preReviewGate &&
      typeof parsed.preReviewGate === 'object' &&
      Array.isArray(parsed.preReviewGate.allowlist)
    ) {
      return parsed.preReviewGate.allowlist;
    }
  } catch {
    // Non-fatal malformed optional config
  }
  return [];
}

function compileAllowlistMatcher(rawEntries = []) {
  const list = [];
  const pushItem = (entry) => {
    if (!entry) return;
    if (typeof entry === 'string') {
      for (const piece of entry.split(',')) {
        const trimmed = piece.trim();
        if (!trimmed) continue;
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx > 0) {
          const rulePart = normalizeRuleIdAlias(trimmed.slice(0, colonIdx));
          const pathPart = normalizePath(trimmed.slice(colonIdx + 1).trim());
          if (rulePart && pathPart) {
            list.push({ rule: rulePart, pathPrefix: pathPart.toLowerCase() });
          }
          continue;
        }
        if (trimmed.includes('/') || trimmed.startsWith('.')) {
          const norm = normalizePath(trimmed);
          if (norm) list.push({ rule: '*', pathPrefix: norm.toLowerCase() });
          continue;
        }
        const ruleId = normalizeRuleIdAlias(trimmed);
        if (ruleId) list.push({ rule: ruleId, pathPrefix: null });
      }
      return;
    }
    if (typeof entry === 'object' && !Array.isArray(entry)) {
      const ruleId = entry.rule ? normalizeRuleIdAlias(entry.rule) : '*';
      const normPath = entry.path ? normalizePath(entry.path) : null;
      if (ruleId) {
        list.push({
          rule: ruleId,
          pathPrefix: normPath ? normPath.toLowerCase() : null,
        });
      }
    }
  };

  if (Array.isArray(rawEntries)) {
    for (const item of rawEntries) pushItem(item);
  } else {
    pushItem(rawEntries);
  }

  return (ruleId, normPath) => {
    const lowerPath = String(normPath || '').toLowerCase();
    for (let i = 0; i < list.length; i += 1) {
      const spec = list[i];
      if (spec.rule !== '*' && spec.rule !== ruleId) continue;
      if (!spec.pathPrefix) return true;
      if (
        lowerPath === spec.pathPrefix ||
        lowerPath.startsWith(`${spec.pathPrefix}/`)
      ) {
        return true;
      }
    }
    return false;
  };
}

function parseInlineIgnorePragma(rawLine) {
  const lower = rawLine.toLowerCase();
  let markerIdx = lower.indexOf('crew-gate-ignore');
  let markerLen = 16;
  if (markerIdx === -1) {
    markerIdx = lower.indexOf('pre-review-gate-ignore');
    markerLen = 22;
  }
  if (markerIdx === -1) return null;

  let after = skipHorizontalSpace(lower, markerIdx + markerLen);
  if (after >= lower.length || lower[after] !== ':') {
    return new Set(['*']);
  }
  after = skipHorizontalSpace(lower, after + 1);
  const rest = lower.slice(after);
  const rules = new Set();
  for (const rawTok of rest.split(/[,\s*/]+/)) {
    if (!rawTok) continue;
    const mapped = normalizeRuleIdAlias(rawTok);
    if (mapped) rules.add(mapped);
  }
  return rules.size > 0 ? rules : new Set(['*']);
}

/**
 * Strip single-line trailing comments outside quotes (`// ...` or Python/shell `# ...`)
 * in `O(N)` so code comments explaining forbidden sinks do not false-bounce writers.
 */
function extractExecutablePortion(rawLine, extLower) {
  const trimmed = rawLine.trim();
  if (!trimmed) return '';

  const isHashCommentLang =
    extLower === '.py' ||
    extLower === '.sh' ||
    extLower === '.bash' ||
    extLower === '.zsh' ||
    extLower === '.rb' ||
    extLower === '.yml' ||
    extLower === '.yaml' ||
    extLower === '.toml';

  if (isHashCommentLang && trimmed.startsWith('#') && !trimmed.startsWith('#!')) {
    return '';
  }
  if (trimmed.startsWith('//')) return '';
  if (trimmed.startsWith('/*') && trimmed.endsWith('*/') && !trimmed.slice(2, -2).includes('*/')) {
    return '';
  }
  if (trimmed.startsWith('* ') || trimmed === '*') return '';

  let inSingle = false;
  let inDouble = false;
  let inBacktick = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (inSingle) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inBacktick) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '`') {
        inBacktick = false;
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === '`') {
      inBacktick = true;
    } else if (!isHashCommentLang && ch === '/' && rawLine[i + 1] === '/') {
      return rawLine.slice(0, i);
    } else if (isHashCommentLang && ch === '#' && (i === 0 || rawLine[i - 1] === ' ' || rawLine[i - 1] === '\t')) {
      return rawLine.slice(0, i);
    }
  }
  return rawLine;
}

function hasWordBoundedCall(line, needle) {
  let idx = 0;
  const nLen = needle.length;
  while (idx <= line.length - nLen) {
    const found = line.indexOf(needle, idx);
    if (found === -1) return false;
    const prevOk = found === 0 || !isIdentCharCode(line.charCodeAt(found - 1));
    if (prevOk) {
      const after = skipHorizontalSpace(line, found + nLen);
      if (after < line.length && line.charCodeAt(after) === 40) {
        return true;
      }
    }
    idx = found + 1;
  }
  return false;
}

function hasIndirectEvalCall(line) {
  // Detects `(0, eval)(...)`
  let idx = 0;
  while (idx <= line.length - TOK_EVAL.length) {
    const found = line.indexOf(TOK_EVAL, idx);
    if (found === -1) return false;
    const prevOk = found === 0 || !isIdentCharCode(line.charCodeAt(found - 1));
    const afterIdent = found + TOK_EVAL.length;
    const nextOk = afterIdent >= line.length || !isIdentCharCode(line.charCodeAt(afterIdent));
    if (prevOk && nextOk) {
      let p = skipHorizontalSpace(line, afterIdent);
      if (p < line.length && line[p] === ')') {
        p = skipHorizontalSpace(line, p + 1);
        if (p < line.length && line[p] === '(') return true;
      }
    }
    idx = found + 1;
  }
  return false;
}

function hasNewFunctionCall(line) {
  let idx = 0;
  while (idx < line.length) {
    const found = line.indexOf('new', idx);
    if (found === -1) return false;
    const prevOk = found === 0 || !isIdentCharCode(line.charCodeAt(found - 1));
    const afterNew = found + 3;
    if (prevOk && afterNew < line.length && (line[afterNew] === ' ' || line[afterNew] === '\t')) {
      const fnPos = skipHorizontalSpace(line, afterNew);
      if (line.startsWith(TOK_FUNCTION, fnPos)) {
        const afterFn = fnPos + TOK_FUNCTION.length;
        if (afterFn >= line.length || !isIdentCharCode(line.charCodeAt(afterFn))) {
          const parenPos = skipHorizontalSpace(line, afterFn);
          if (parenPos < line.length && line[parenPos] === '(') {
            return true;
          }
        }
      }
    }
    idx = found + 1;
  }
  return false;
}

function hasPropertyLiteralAssignment(line, propName, expectedLowerValues, allowEquals = false) {
  const lower = line.toLowerCase();
  const target = propName.toLowerCase();
  let idx = 0;
  while (idx <= lower.length - target.length) {
    const found = lower.indexOf(target, idx);
    if (found === -1) return false;
    const prevChar = found > 0 ? lower[found - 1] : '';
    const prevIsQuote = prevChar === "'" || prevChar === '"';
    const prevOk = found === 0 || prevIsQuote || !isIdentCharCode(lower.charCodeAt(found - 1));
    let afterProp = found + target.length;
    const nextOk = afterProp >= lower.length || !isIdentCharCode(lower.charCodeAt(afterProp));
    if (prevOk && nextOk) {
      if (prevIsQuote && lower[afterProp] === prevChar) {
        afterProp += 1;
      }
      let p = skipHorizontalSpace(lower, afterProp);
      const sep = lower[p];
      const sepOk = sep === ':' || (allowEquals && sep === '=' && lower[p + 1] !== '=');
      if (sepOk) {
        p = skipHorizontalSpace(lower, p + 1);
        for (let vIdx = 0; vIdx < expectedLowerValues.length; vIdx += 1) {
          const val = expectedLowerValues[vIdx];
          if (lower.startsWith(val, p)) {
            const endVal = p + val.length;
            if (endVal >= lower.length || !isIdentCharCode(lower.charCodeAt(endVal))) {
              return true;
            }
          }
        }
      }
    }
    idx = found + 1;
  }
  return false;
}

function hasTlsEnvZeroAssignment(line) {
  const found = line.indexOf(TOK_TLS_ENV);
  if (found === -1) return false;
  const prevOk = found === 0 || !isIdentCharCode(line.charCodeAt(found - 1));
  if (!prevOk) return false;
  let p = skipHorizontalSpace(line, found + TOK_TLS_ENV.length);
  if (line[p] === "'" || line[p] === '"') p = skipHorizontalSpace(line, p + 1);
  if (line[p] === ']') p = skipHorizontalSpace(line, p + 1);
  if (line[p] !== '=' && line[p] !== ':') return false;
  if (line[p] === '=' && line[p + 1] === '=') return false;
  p = skipHorizontalSpace(line, p + 1);
  if (line[p] === "'" || line[p] === '"' || line[p] === '`') {
    return line[p + 1] === '0' && line[p + 2] === line[p];
  }
  return line[p] === '0' && (p + 1 >= line.length || !isIdentCharCode(line.charCodeAt(p + 1)));
}

function hasWeakMd5HashCall(line) {
  const lower = line.toLowerCase();
  const target = TOK_CREATE_HASH.toLowerCase();
  let idx = 0;
  while (idx <= lower.length - target.length) {
    const found = lower.indexOf(target, idx);
    if (found === -1) break;
    const prevOk = found === 0 || !isIdentCharCode(lower.charCodeAt(found - 1));
    if (prevOk) {
      let p = skipHorizontalSpace(lower, found + target.length);
      if (lower[p] === '(') {
        p = skipHorizontalSpace(lower, p + 1);
        const q = lower[p];
        if (q === "'" || q === '"' || q === '`') {
          if (lower.startsWith(TOK_MD5, p + 1) && lower[p + 1 + TOK_MD5.length] === q) {
            return true;
          }
        }
      }
    }
    idx = found + 1;
  }
  if (hasWordBoundedCall(lower, TOK_HASHLIB_MD5)) {
    return true;
  }
  return false;
}

function matchesSecretTailChar(code, charset) {
  if (charset === 'uppernum') return isUpperNumCode(code);
  if (charset === 'alnum') return isAsciiAlphaNumCode(code);
  if (charset === 'alnum_') return isAsciiAlphaNumCode(code) || code === 95;
  if (charset === 'alnum-') return isAsciiAlphaNumCode(code) || code === 45;
  if (charset === 'alnum_-') return isAsciiAlphaNumCode(code) || code === 95 || code === 45;
  return false;
}

function detectHardcodedSecretInLine(rawLine) {
  // 1. PEM private key header check
  const pemIdx = rawLine.indexOf(PEM_BEGIN_MARKER);
  if (pemIdx !== -1) {
    const afterBegin = pemIdx + PEM_BEGIN_MARKER.length;
    const endIdx = rawLine.indexOf(PEM_PRIVATE_KEY_END, afterBegin);
    if (endIdx !== -1 && endIdx - afterBegin <= 16) {
      const middle = rawLine.slice(afterBegin, endIdx);
      if (PEM_KEY_KINDS.has(middle)) {
        return {
          label: 'PEM private key block',
          redacted: `${PEM_BEGIN_MARKER}${middle}[REDACTED]`,
        };
      }
    }
  }

  // 2. High-signal credential prefixes
  for (let s = 0; s < SECRET_PREFIX_SPECS.length; s += 1) {
    const spec = SECRET_PREFIX_SPECS[s];
    const pfx = spec.prefix;
    let searchFrom = 0;
    while (searchFrom <= rawLine.length - (pfx.length + spec.minTail)) {
      const pos = rawLine.indexOf(pfx, searchFrom);
      if (pos === -1) break;

      const prevCode = pos > 0 ? rawLine.charCodeAt(pos - 1) : 0;
      const prevBoundaryOk =
        pos === 0 ||
        (!isAsciiAlphaNumCode(prevCode) && prevCode !== 95 && prevCode !== 45 && prevCode !== 47);

      if (prevBoundaryOk) {
        let end = pos + pfx.length;
        let hasDigit = false;
        let hasUpper = false;
        while (end < rawLine.length && matchesSecretTailChar(rawLine.charCodeAt(end), spec.charset)) {
          const c = rawLine.charCodeAt(end);
          if (isDigitCode(c)) hasDigit = true;
          if (isUpperCode(c)) hasUpper = true;
          end += 1;
        }
        const tailLen = end - (pos + pfx.length);
        const nextCode = end < rawLine.length ? rawLine.charCodeAt(end) : 0;
        const nextBoundaryOk = end >= rawLine.length || !isAsciiAlphaNumCode(nextCode);
        const mixOk = !spec.requireMix || hasDigit || hasUpper;
        if (tailLen >= spec.minTail && nextBoundaryOk && mixOk) {
          const tailLower = rawLine.slice(pos + pfx.length, end).toLowerCase();
          const isObviousPlaceholder =
            tailLower.startsWith('xxxx') ||
            tailLower.startsWith('your_') ||
            tailLower.startsWith('your-') ||
            tailLower.startsWith('placeholder') ||
            tailLower.startsWith('redacted');
          if (!isObviousPlaceholder) {
            return {
              label: spec.label,
              redacted: `${pfx}[REDACTED]`,
            };
          }
        }
      }
      searchFrom = pos + 1;
    }
  }

  return null;
}

function isDbReceiverName(rawReceiver) {
  if (!rawReceiver) return false;
  const r = rawReceiver.toLowerCase();
  for (let i = 0; i < DB_RECEIVER_SUFFIXES.length; i += 1) {
    const sfx = DB_RECEIVER_SUFFIXES[i];
    if (r === sfx || r.endsWith(sfx) || r.endsWith(`_${sfx}`) || r.startsWith(`${sfx}_`)) {
      return true;
    }
  }
  return false;
}

function scanTemplateLiteralFrom(str, startAfterBacktick, initialBraceDepth = 0) {
  let i = startAfterBacktick;
  let braceDepth = initialBraceDepth;
  let hasInterp = false;
  while (i < str.length) {
    const ch = str[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (braceDepth === 0) {
      if (ch === '`') {
        return {
          closed: true,
          hasInterp,
          braceDepth: 0,
          bodySlice: str.slice(startAfterBacktick, i),
          endIdx: i + 1,
        };
      }
      if (ch === '$' && str[i + 1] === '{') {
        hasInterp = true;
        braceDepth = 1;
        i += 2;
        continue;
      }
    } else {
      if (ch === '{') braceDepth += 1;
      else if (ch === '}') braceDepth -= 1;
      else if (ch === "'" || ch === '"' || ch === '`') {
        const q = ch;
        i += 1;
        while (i < str.length) {
          if (str[i] === '\\') {
            i += 2;
            continue;
          }
          if (str[i] === q) break;
          i += 1;
        }
      }
    }
    i += 1;
  }
  return {
    closed: false,
    hasInterp,
    braceDepth,
    bodySlice: str.slice(startAfterBacktick),
    endIdx: str.length,
  };
}

const SQL_TEMPLATE_METHODS = Object.freeze([
  { token: TOK_SQL_PREPARE, name: 'prepare' },
  { token: TOK_SQL_QUERY, name: 'query' },
  { token: TOK_SQL_EXECUTE, name: 'execute' },
  { token: TOK_SQL_EXEC, name: 'exec' },
]);

function inspectLineForSqlTemplateCall(codeLine) {
  const lower = codeLine.toLowerCase();
  for (let m = 0; m < SQL_TEMPLATE_METHODS.length; m += 1) {
    const spec = SQL_TEMPLATE_METHODS[m];
    let searchIdx = 0;
    while (searchIdx <= lower.length - spec.token.length) {
      const dotPos = lower.indexOf(spec.token, searchIdx);
      if (dotPos === -1) break;
      const afterMethod = dotPos + spec.token.length;
      if (afterMethod < lower.length && isIdentCharCode(lower.charCodeAt(afterMethod))) {
        searchIdx = dotPos + 1;
        continue;
      }
      const parenPos = skipHorizontalSpace(codeLine, afterMethod);
      if (parenPos >= codeLine.length || codeLine.charCodeAt(parenPos) !== 40) {
        searchIdx = dotPos + 1;
        continue;
      }
      // Extract receiver identifier before `.`
      let rEnd = dotPos;
      while (rEnd > 0 && (codeLine[rEnd - 1] === ' ' || codeLine[rEnd - 1] === '\t')) rEnd -= 1;
      let rStart = rEnd;
      while (rStart > 0 && isIdentCharCode(codeLine.charCodeAt(rStart - 1))) rStart -= 1;
      const receiver = codeLine.slice(rStart, rEnd);

      const argPos = skipHorizontalSpace(codeLine, parenPos + 1);
      if (argPos >= codeLine.length) {
        return { state: 'pending-arg', method: spec.name, receiver };
      }
      if (codeLine.charCodeAt(argPos) === 96) {
        const tpl = scanTemplateLiteralFrom(codeLine, argPos + 1, 0);
        const hasSqlKw = SQL_STATEMENT_KEYWORDS_RE.test(tpl.bodySlice);
        if (tpl.closed) {
          if (tpl.hasInterp && (spec.name === 'prepare' || isDbReceiverName(receiver) || hasSqlKw)) {
            return { state: 'hit', method: spec.name, receiver };
          }
        } else {
          return {
            state: 'open-tpl',
            method: spec.name,
            receiver,
            hasInterp: tpl.hasInterp,
            hasSqlKw,
            braceDepth: tpl.braceDepth,
          };
        }
      }
      searchIdx = dotPos + 1;
    }
  }
  return null;
}

const SQL_INTERPOLATION_REASON =
  'SQL template-literal interpolation (${...}) inside .prepare()/.query()/.exec() (CWE-89); use ? / $1 parameter placeholders and pre-compiled static statement branches (e.g., stmtAsc / stmtDesc) for dynamic identifiers or sort directions.';

/**
 * Scan added diff lines (`{ path, line, text }[]`) in strictly `O(N)` time
 * for forbidden security sinks and hardcoded credential prefixes.
 */
function scanAddedLinesForSecuritySinks(
  addedEntries,
  { allowlist = [], repoAllowlist = [], checkSqlInterpolation = true } = {}
) {
  const issues = [];
  if (!Array.isArray(addedEntries) || addedEntries.length === 0) return issues;

  const isAllowlisted = compileAllowlistMatcher([
    ...(Array.isArray(repoAllowlist) ? repoAllowlist : [repoAllowlist]),
    ...(Array.isArray(allowlist) ? allowlist : [allowlist]),
  ]);

  const seenPerLineRule = new Set();
  let multiLineSqlState = null;

  for (let i = 0; i < addedEntries.length; i += 1) {
    const entry = addedEntries[i];
    if (!entry || typeof entry.text !== 'string' || typeof entry.path !== 'string') continue;
    const normPath = entry.path;
    if (isCrewOperationalPath(normPath)) continue;

    if (
      multiLineSqlState &&
      (multiLineSqlState.path !== normPath ||
        (Number.isInteger(entry.line) &&
          Number.isInteger(multiLineSqlState.lastLine) &&
          (entry.line < multiLineSqlState.lastLine || entry.line > multiLineSqlState.lastLine + 6)) ||
        multiLineSqlState.linesSeen > 25)
    ) {
      multiLineSqlState = null;
    }

    const rawLine = entry.text;
    if (!rawLine.trim()) {
      if (multiLineSqlState && Number.isInteger(entry.line)) {
        multiLineSqlState.lastLine = entry.line;
        multiLineSqlState.linesSeen += 1;
      }
      continue;
    }

    const inlineIgnored = parseInlineIgnorePragma(rawLine);
    const isRuleIgnored = (ruleId) => {
      if (inlineIgnored && (inlineIgnored.has('*') || inlineIgnored.has(ruleId))) return true;
      return isAllowlisted(ruleId, normPath);
    };

    const emit = (kind, severity, reason) => {
      const dedupKey = `${normPath}:${entry.line}:${kind}`;
      if (seenPerLineRule.has(dedupKey)) return;
      seenPerLineRule.add(dedupKey);
      issues.push({
        check: 'static-security',
        kind,
        severity,
        path: normPath,
        line: Number.isInteger(entry.line) && entry.line > 0 ? entry.line : null,
        reason,
      });
    };

    // 1. Hardcoded secret prefixes apply to ALL non-.crew/** files (including docs and comments)
    if (!isRuleIgnored('hardcoded-secret')) {
      const secretHit = detectHardcodedSecretInLine(rawLine);
      if (secretHit) {
        emit(
          'hardcoded-secret',
          'critical',
          `Hardcoded ${secretHit.label} prefix (${secretHit.redacted}) detected in added diff line.`
        );
      }
    }

    // 2. Executable code sinks skip pure prose documentation files and single-line comments
    const extLower = path.posix.extname(normPath).toLowerCase();
    if (PROSE_DOC_EXTENSIONS.has(extLower)) continue;

    const codeLine = extractExecutablePortion(rawLine, extLower);
    if (!codeLine.trim()) continue;

    if (!isRuleIgnored('code-eval') && (hasWordBoundedCall(codeLine, TOK_EVAL) || hasIndirectEvalCall(codeLine))) {
      emit(
        'code-eval',
        'critical',
        'Forbidden dynamic code evaluation call detected in added diff line.'
      );
    }

    if (!isRuleIgnored('new-function') && hasNewFunctionCall(codeLine)) {
      emit(
        'new-function',
        'high',
        'Forbidden dynamic Function constructor detected in added diff line.'
      );
    }

    if (
      !isRuleIgnored('unsafe-shell') &&
      hasPropertyLiteralAssignment(codeLine, TOK_SHELL, ['true', '!0'], true)
    ) {
      emit(
        'unsafe-shell',
        'high',
        'Forbidden shell-enabled process option detected in added diff line; pass argv with shell disabled.'
      );
    }

    if (
      !isRuleIgnored('tls-verification-disabled') &&
      (hasPropertyLiteralAssignment(codeLine, TOK_REJECT_UNAUTH, ['false', '!1'], false) ||
        hasTlsEnvZeroAssignment(codeLine))
    ) {
      emit(
        'tls-verification-disabled',
        'critical',
        'Forbidden TLS certificate verification bypass detected in added diff line.'
      );
    }

    if (!isRuleIgnored('weak-hash-md5') && hasWeakMd5HashCall(codeLine)) {
      emit(
        'weak-hash-md5',
        'high',
        'Weak MD5 cryptographic hash detected in added diff line; use SHA-256 or stronger.'
      );
    }

    if (!isRuleIgnored('deprecated-cipher') && hasWordBoundedCall(codeLine, TOK_CREATE_CIPHER)) {
      emit(
        'deprecated-cipher',
        'high',
        'Deprecated IV-less symmetric cipher call detected in added diff line.'
      );
    }

    if (checkSqlInterpolation !== false && !isRuleIgnored('sql-template-interpolation')) {
      let handledMulti = false;
      if (multiLineSqlState) {
        if (multiLineSqlState.mode === 'pending-arg') {
          const trimmedCode = codeLine.trimStart();
          if (trimmedCode.charCodeAt(0) === 96) {
            const tpl = scanTemplateLiteralFrom(trimmedCode, 1, 0);
            const hasSqlKw = SQL_STATEMENT_KEYWORDS_RE.test(tpl.bodySlice);
            if (tpl.closed) {
              if (
                tpl.hasInterp &&
                (multiLineSqlState.method === 'prepare' ||
                  isDbReceiverName(multiLineSqlState.receiver) ||
                  hasSqlKw)
              ) {
                emit('sql-template-interpolation', 'critical', SQL_INTERPOLATION_REASON);
              }
              multiLineSqlState = null;
            } else {
              multiLineSqlState = {
                mode: 'open-tpl',
                path: normPath,
                startLine: multiLineSqlState.startLine,
                lastLine: entry.line,
                linesSeen: multiLineSqlState.linesSeen + 1,
                method: multiLineSqlState.method,
                receiver: multiLineSqlState.receiver,
                hasInterp: tpl.hasInterp,
                hasSqlKw,
                braceDepth: tpl.braceDepth,
              };
            }
            handledMulti = true;
          } else {
            multiLineSqlState = null;
          }
        } else if (multiLineSqlState.mode === 'open-tpl') {
          const tpl = scanTemplateLiteralFrom(rawLine, 0, multiLineSqlState.braceDepth);
          multiLineSqlState.hasInterp = multiLineSqlState.hasInterp || tpl.hasInterp;
          multiLineSqlState.hasSqlKw =
            multiLineSqlState.hasSqlKw || SQL_STATEMENT_KEYWORDS_RE.test(tpl.bodySlice);
          multiLineSqlState.lastLine = entry.line;
          multiLineSqlState.linesSeen += 1;
          multiLineSqlState.braceDepth = tpl.braceDepth;
          if (
            multiLineSqlState.hasInterp &&
            (multiLineSqlState.method === 'prepare' ||
              isDbReceiverName(multiLineSqlState.receiver) ||
              multiLineSqlState.hasSqlKw) &&
            !multiLineSqlState.emitted
          ) {
            multiLineSqlState.emitted = true;
            const targetLine = multiLineSqlState.startLine || entry.line;
            const dedupKey = `${normPath}:${targetLine}:sql-template-interpolation`;
            if (!seenPerLineRule.has(dedupKey)) {
              seenPerLineRule.add(dedupKey);
              issues.push({
                check: 'static-security',
                kind: 'sql-template-interpolation',
                severity: 'critical',
                path: normPath,
                line: Number.isInteger(targetLine) && targetLine > 0 ? targetLine : null,
                reason: SQL_INTERPOLATION_REASON,
              });
            }
          }
          if (tpl.closed) {
            multiLineSqlState = null;
          }
          handledMulti = true;
        }
      }

      if (!handledMulti) {
        const sqlInspect = inspectLineForSqlTemplateCall(codeLine);
        if (sqlInspect) {
          if (sqlInspect.state === 'hit') {
            emit('sql-template-interpolation', 'critical', SQL_INTERPOLATION_REASON);
          } else if (sqlInspect.state === 'pending-arg') {
            multiLineSqlState = {
              mode: 'pending-arg',
              path: normPath,
              startLine: entry.line,
              lastLine: entry.line,
              linesSeen: 1,
              method: sqlInspect.method,
              receiver: sqlInspect.receiver,
            };
          } else if (sqlInspect.state === 'open-tpl') {
            multiLineSqlState = {
              mode: 'open-tpl',
              path: normPath,
              startLine: entry.line,
              lastLine: entry.line,
              linesSeen: 1,
              method: sqlInspect.method,
              receiver: sqlInspect.receiver,
              hasInterp: sqlInspect.hasInterp,
              hasSqlKw: sqlInspect.hasSqlKw,
              braceDepth: sqlInspect.braceDepth,
              emitted: false,
            };
          }
        }
      }
    }
  }

  return issues;
}

function stripAnsiCodes(input) {
  const str = String(input ?? '');
  if (!str.includes('\x1b')) return str;
  let out = '';
  let i = 0;
  while (i < str.length) {
    if (str.charCodeAt(i) === 0x1b && str[i + 1] === '[') {
      let j = i + 2;
      while (j < str.length) {
        const c = str.charCodeAt(j);
        if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122)) {
          j += 1;
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }
    out += str[i];
    i += 1;
  }
  return out;
}

/**
 * Truncate `text` cleanly on Unicode code-point boundaries so BOTH
 * `Buffer.byteLength(out, 'utf8') <= maxBytes` AND
 * `Buffer.byteLength(JSON.stringify(out), 'utf8') - 2 <= maxBytes`.
 */
function truncateCondensedUtf8(text, maxBytes = MAX_CONDENSED_FAILURE_BYTES) {
  const clean = String(text ?? '').trim();
  if (!clean) return '';
  const fits = (candidate) =>
    Buffer.byteLength(candidate, 'utf8') <= maxBytes &&
    Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes;

  if (fits(clean)) return clean;

  const suffix = '\n...[truncated]';
  const targetBudget = Math.max(16, maxBytes - Buffer.byteLength(JSON.stringify(suffix), 'utf8'));
  const codePoints = Array.from(clean);

  let lo = 0;
  let hi = codePoints.length;
  let best = '';
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const slice = codePoints.slice(0, mid).join('').trimEnd();
    const candidate = slice ? `${slice}${suffix}` : suffix.trim();
    if (Buffer.byteLength(slice, 'utf8') <= targetBudget && fits(candidate)) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best) return best;

  let tiny = '';
  for (const cp of codePoints) {
    const next = tiny + cp;
    if (!fits(next)) break;
    tiny = next;
  }
  return tiny;
}

function classifyTestOutputLine(trimmedLine) {
  if (!trimmedLine) return 'blank';
  const lower = trimmedLine.toLowerCase();

  // Drop runner boilerplate, passing tests, and internal runtime stack frames
  if (
    lower.startsWith('tap version ') ||
    /^1\.\.\d+$/.test(trimmedLine) ||
    /^ok \d+\b/.test(trimmedLine) ||
    /^[✔✓]\s/.test(trimmedLine) ||
    /^pass\s/i.test(trimmedLine) ||
    lower.startsWith('npm err!') ||
    lower.startsWith('npm warn') ||
    lower.startsWith('npm notice') ||
    lower.startsWith('duration_ms:') ||
    lower.startsWith('failuretype:') ||
    lower.startsWith('# tests ') ||
    lower.startsWith('# suites ') ||
    lower.startsWith('# pass ') ||
    lower.startsWith('# cancelled ') ||
    lower.startsWith('# skipped ') ||
    lower.startsWith('# todo ') ||
    trimmedLine === '---' ||
    trimmedLine === '...'
  ) {
    return 'noise';
  }

  const looksLikeStack =
    /^at\s+/.test(trimmedLine) ||
    /^File\s+"[^"]+",\s+line\s+\d+/.test(trimmedLine) ||
    /^[A-Za-z0-9_./\\-]+\.[A-Za-z0-9]+:\d+(?::\d+)?\b/.test(trimmedLine);

  if (looksLikeStack) {
    if (
      trimmedLine.includes('node:internal/') ||
      trimmedLine.includes('node:async_hooks') ||
      trimmedLine.includes('internal/modules/') ||
      trimmedLine.includes('node_modules/jest-') ||
      trimmedLine.includes('node_modules/vitest/') ||
      trimmedLine.includes('node_modules/mocha/')
    ) {
      return 'internal-stack';
    }
    return 'user-stack';
  }

  if (
    /^not ok \d+\b/.test(trimmedLine) ||
    /^[✖✕●]\s/.test(trimmedLine) ||
    /^FAIL(?:ED)?\b/.test(trimmedLine) ||
    /^thread\s+'[^']+'\s+panicked\s+at\b/.test(trimmedLine) ||
    /\berror TS\d+:/.test(trimmedLine)
  ) {
    return 'failure-header';
  }

  if (
    /AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|\bError:|ERR_ASSERTION/.test(trimmedLine) ||
    /^(?:error|expected|actual|received|operator|left|right):/i.test(trimmedLine) ||
    /^E\s{2,}/.test(trimmedLine) ||
    /\b(?:!==|===|toBe|toEqual|strictEqual|deepEqual|assert\b)/.test(trimmedLine) ||
    /^[+-]\s+\S/.test(trimmedLine)
  ) {
    return 'assertion';
  }

  return 'other';
}

/**
 * Condense arbitrary test/typecheck/lint failure output down to ONLY the failing
 * assertion + top user stack frame(s), strictly `<= 1024` UTF-8 bytes.
 */
function condenseTestFailure({
  stdout = '',
  stderr = '',
  status = 1,
  signal = null,
  timedOut = false,
  timeoutMs = DEFAULT_TEST_TIMEOUT_MS,
  spawnError = null,
  cwd = null,
  env = process.env,
  maxBytes = MAX_CONDENSED_FAILURE_BYTES,
} = {}) {
  const effectiveMax =
    Number.isInteger(maxBytes) && maxBytes >= 64
      ? Math.min(maxBytes, MAX_CONDENSED_FAILURE_BYTES)
      : MAX_CONDENSED_FAILURE_BYTES;

  const headerTag = timedOut
    ? `[TIMEOUT after ${timeoutMs}ms]`
    : spawnError
      ? `[SPAWN ERROR: ${sanitizeBoundedString(spawnError, 160)}]`
      : signal
        ? `[SIGNAL ${signal}]`
        : `[EXIT ${status ?? 1}]`;

  const combinedRaw = [stderr, stdout].filter((s) => typeof s === 'string' && s.trim()).join('\n');
  const scrubbed = scrubHomeAndWorkspacePaths(stripAnsiCodes(combinedRaw), cwd, env);

  if (!scrubbed.trim()) {
    return truncateCondensedUtf8(headerTag, effectiveMax);
  }

  const rawLines = scrubbed.split(/\r?\n/);
  const failureHeaders = [];
  const assertions = [];
  const userStacks = [];
  const fallbackLines = [];

  // Bound line scanning on huge multi-megabyte logs while inspecting both head & tail failure windows
  const MAX_LINES_INSPECTED = 4000;
  const linesToScan =
    rawLines.length <= MAX_LINES_INSPECTED
      ? rawLines
      : [
          ...rawLines.slice(0, Math.floor(MAX_LINES_INSPECTED / 2)),
          ...rawLines.slice(rawLines.length - Math.floor(MAX_LINES_INSPECTED / 2)),
        ];

  let inFailureContext = false;
  for (let i = 0; i < linesToScan.length; i += 1) {
    const line = linesToScan[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    const boundedLine = trimmed.length > 260 ? `${trimmed.slice(0, 257)}...` : trimmed;
    const kind = classifyTestOutputLine(boundedLine);

    if (kind === 'noise' || kind === 'internal-stack' || kind === 'blank') continue;

    if (kind === 'failure-header') {
      inFailureContext = true;
      if (failureHeaders.length < 3 && !failureHeaders.includes(boundedLine)) {
        failureHeaders.push(boundedLine);
      }
      continue;
    }

    if (kind === 'assertion') {
      inFailureContext = true;
      if (assertions.length < 8 && !assertions.includes(boundedLine)) {
        assertions.push(boundedLine);
      }
      continue;
    }

    if (kind === 'user-stack') {
      if (userStacks.length < 3 && !userStacks.includes(boundedLine)) {
        userStacks.push(boundedLine);
      }
      continue;
    }

    if (inFailureContext && assertions.length > 0 && assertions.length < 8) {
      // Capture multi-line expected vs actual value lines immediately following an assertion header
      if (boundedLine.length <= 140 && !boundedLine.startsWith('#')) {
        assertions.push(boundedLine);
        continue;
      }
    }

    if (!boundedLine.startsWith('# Subtest:') && fallbackLines.length < 8) {
      fallbackLines.push(boundedLine);
    }
  }

  const selected = [headerTag];
  for (const h of failureHeaders.slice(0, 2)) selected.push(h);
  for (const a of assertions.slice(0, 6)) selected.push(a);
  for (const st of userStacks.slice(0, 2)) selected.push(`  ${st}`);

  if (selected.length === 1) {
    for (const fb of fallbackLines.slice(-5)) selected.push(fb);
  }

  return truncateCondensedUtf8(selected.join('\n'), effectiveMax);
}

function normalizeGatePlanInput(planOrRequest, targetHandle) {
  if (!planOrRequest || typeof planOrRequest !== 'object' || Array.isArray(planOrRequest)) {
    throw new FlashmobError('BadPlan', 'Invalid --plan: expected a FlashmobPlan or FlashmobRequest JSON object');
  }
  if (Array.isArray(planOrRequest.members)) {
    return planOrRequest;
  }
  if (Array.isArray(planOrRequest.slices)) {
    return planFlashmob(planOrRequest);
  }
  if (Array.isArray(planOrRequest.waves) && planOrRequest.waves.length > 0) {
    if (targetHandle && targetHandle !== 'all') {
      for (const wave of planOrRequest.waves) {
        if (wave && wave.plan) {
          const resolvedWavePlan = normalizeGatePlanInput(wave.plan, null);
          if (
            Array.isArray(resolvedWavePlan.members) &&
            resolvedWavePlan.members.some((m) => m && m.handle === targetHandle)
          ) {
            return resolvedWavePlan;
          }
        }
      }
    }
    const mergedMembers = [];
    const seen = new Set();
    for (const wave of planOrRequest.waves) {
      if (!wave || !wave.plan) continue;
      const resolvedWavePlan = normalizeGatePlanInput(wave.plan, null);
      for (const m of resolvedWavePlan.members || []) {
        if (m && m.handle && !seen.has(m.handle)) {
          seen.add(m.handle);
          mergedMembers.push(m);
        }
      }
    }
    if (mergedMembers.length > 0) {
      return { name: planOrRequest.name || 'audit-wave', members: mergedMembers };
    }
  }
  throw new FlashmobError(
    'BadPlan',
    'Invalid --plan: expected an object containing members[], slices[], or waves[]'
  );
}

function normalizeBudgetOption(raw, flagLabel) {
  if (raw === undefined || raw === null) return null;
  const num = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number.parseInt(raw.trim(), 10) : raw;
  if (!Number.isSafeInteger(num) || num < 0 || num > MAX_BUDGET_LIMIT) {
    throw new FlashmobError(
      'BadBudget',
      `Invalid ${flagLabel}: expected integer between 0 and ${MAX_BUDGET_LIMIT}`
    );
  }
  return num;
}

function normalizeBlockingIssue(raw, resolvedCwd = null, env = process.env) {
  const check =
    raw && Object.prototype.hasOwnProperty.call(CHECK_RANK, raw.check)
      ? raw.check
      : 'static-security';
  const severity =
    raw && Object.prototype.hasOwnProperty.call(SEVERITY_RANK, raw.severity)
      ? raw.severity
      : 'high';
  const kind = sanitizeBoundedString(raw && raw.kind ? raw.kind : 'gateViolation', 64);
  const pathVal =
    raw && typeof raw.path === 'string' && raw.path.trim()
      ? sanitizeBoundedString(scrubHomeAndWorkspacePaths(raw.path, resolvedCwd, env), MAX_DISPLAY_PATH_LENGTH)
      : null;
  const lineVal =
    raw && Number.isInteger(raw.line) && raw.line > 0 ? raw.line : null;
  const reasonVal = sanitizeBoundedString(
    scrubHomeAndWorkspacePaths(raw && raw.reason ? raw.reason : '', resolvedCwd, env),
    MAX_REASON_LENGTH
  );
  const normalized = {
    check,
    kind,
    severity,
    path: pathVal,
    line: lineVal,
    reason: reasonVal,
  };
  if (raw && raw.ownerHandle !== undefined && raw.ownerHandle !== null) {
    normalized.ownerHandle = sanitizeBoundedString(raw.ownerHandle, MAX_HANDLE_LENGTH);
  }
  return normalized;
}

function compareBlockingIssues(a, b) {
  const sevDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
  if (sevDiff !== 0) return sevDiff;
  const checkDiff = (CHECK_RANK[a.check] ?? 9) - (CHECK_RANK[b.check] ?? 9);
  if (checkDiff !== 0) return checkDiff;
  let cmp = lexCompare(a.path ?? '', b.path ?? '');
  if (cmp !== 0) return cmp;
  const lineDiff = (a.line ?? 0) - (b.line ?? 0);
  if (lineDiff !== 0) return lineDiff;
  cmp = lexCompare(a.kind, b.kind);
  if (cmp !== 0) return cmp;
  return lexCompare(a.reason, b.reason);
}

function classifyLockfileOrDistBloatPath(normPath) {
  if (!normPath) return null;
  const lower = normPath.toLowerCase();
  const base = path.posix.basename(lower);
  if (LOCKFILE_BASENAMES.has(base)) {
    return 'lockfile';
  }
  const parts = lower.split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (parts[i] === 'dist' || parts[i] === 'build') {
      return 'dist';
    }
  }
  if (
    base.endsWith('.umd.js') ||
    base.endsWith('.umd.cjs') ||
    base.endsWith('.min.js') ||
    base.endsWith('.min.css') ||
    base.endsWith('.bundle.js') ||
    base.endsWith('.js.map')
  ) {
    return 'dist';
  }
  return null;
}

function isUntrackedScratchTestOutsideAllowedPaths(normPath, planOwnedPaths = []) {
  if (!normPath) return false;
  const lower = normPath.toLowerCase();
  if (!lower.endsWith('.test.mjs') && !lower.endsWith('.spec.mjs')) return false;
  const parts = lower.split('/');
  for (let i = 0; i < parts.length - 1; i += 1) {
    if (ALLOWED_TEST_DIR_SEGMENTS.has(parts[i])) {
      return false;
    }
  }
  if (Array.isArray(planOwnedPaths) && planOwnedPaths.length > 0) {
    for (let i = 0; i < planOwnedPaths.length; i += 1) {
      const owned = String(planOwnedPaths[i] || '').toLowerCase();
      if (owned === lower) return false;
    }
  }
  return true;
}

const BRACE_FUNCTION_EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.mts', '.cts',
  '.go', '.rs', '.java', '.kt', '.cs', '.c', '.cc', '.cpp', '.php', '.swift',
]);

const CONTROL_FLOW_KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'do', 'else', 'try', 'return', 'typeof', 'delete', 'throw',
]);

function countBraceLanguageBranchPoints(codeLine) {
  let pts = 0;
  const matches = codeLine.match(/\b(?:if|for|while|case|catch)\b/g);
  if (matches) pts += matches.length;
  for (let i = 0; i < codeLine.length - 1; i += 1) {
    const c = codeLine[i];
    const n = codeLine[i + 1];
    if ((c === '&' && n === '&') || (c === '|' && n === '|')) {
      pts += 1;
      i += 1;
    } else if (c === '?' && n === '?') {
      if (codeLine[i + 2] !== '=') pts += 1;
      i += 1;
    } else if (c === '?' && n !== '.' && n !== '?' && (i === 0 || codeLine[i - 1] !== '?')) {
      // Ternary `?` (skip TypeScript optional param `foo?: string`)
      const prev = i > 0 ? codeLine.charCodeAt(i - 1) : 32;
      if (!isIdentCharCode(prev) || n !== ':') {
        pts += 1;
      }
    }
  }
  return pts;
}

function countBraceDeltasIgnoringStrings(codeLine) {
  let opens = 0;
  let closes = 0;
  let firstOpenIdx = -1;
  for (let i = 0; i < codeLine.length; i += 1) {
    const ch = codeLine[i];
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      i += 1;
      while (i < codeLine.length) {
        if (codeLine[i] === '\\') {
          i += 2;
          continue;
        }
        if (codeLine[i] === q) break;
        i += 1;
      }
      continue;
    }
    if (ch === '{') {
      if (firstOpenIdx === -1) firstOpenIdx = i;
      opens += 1;
    } else if (ch === '}') {
      closes += 1;
    }
  }
  return { opens, closes, firstOpenIdx };
}

function detectBraceFunctionHeaderName(codeLine) {
  const trimmed = codeLine.trim();
  if (!trimmed || !trimmed.includes('{')) return null;

  let m = /\b(?:async\s+)?function\s*\*?\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/.exec(trimmed);
  if (m) return m[1];

  m = /\b(?:func|fn)\s+([A-Za-z_][A-Za-z0-9_]*)\s*[<(]/.exec(trimmed);
  if (m) return m[1];

  m = /\b(?:const|let|var|export)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>\s*\{/.exec(
    trimmed
  );
  if (m) return m[1];

  m = /(?:^|[.;])\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:function\b[^({]*\([^)]*\)|\([^)]*\)\s*=>)\s*\{/.exec(
    trimmed
  );
  if (m) return m[1];

  m = /^(?:export\s+)?(?:public\s+|private\s+|protected\s+|static\s+|async\s+)*([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^;{}]*\)\s*(?::\s*[^{]+)?\{/.exec(
    trimmed
  );
  if (m && !CONTROL_FLOW_KEYWORDS.has(m[1])) return m[1];

  return null;
}

function scanBraceFileFunctions(lines, extLower, touchedLines, maxFnLines, maxComplexity) {
  const results = [];
  let braceDepth = 0;
  const activeStack = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const codeLine = extractExecutablePortion(lines[idx], extLower);
    if (!codeLine.trim()) continue;

    const fnName = detectBraceFunctionHeaderName(codeLine);
    const { opens, closes } = countBraceDeltasIgnoringStrings(codeLine);
    const branchPts = countBraceLanguageBranchPoints(codeLine);

    for (let s = 0; s < activeStack.length; s += 1) {
      activeStack[s].complexity += branchPts;
      if (touchedLines.has(lineNo)) activeStack[s].touched = true;
    }

    if (fnName && opens > 0) {
      activeStack.push({
        name: fnName,
        startLine: lineNo,
        targetCloseDepth: braceDepth,
        complexity: 1 + branchPts,
        touched: touchedLines.has(lineNo),
      });
    }

    braceDepth += opens - closes;
    if (braceDepth < 0) braceDepth = 0;

    while (activeStack.length > 0 && braceDepth <= activeStack[activeStack.length - 1].targetCloseDepth) {
      const finished = activeStack.pop();
      const span = lineNo - finished.startLine + 1;
      if (finished.touched && (span > maxFnLines || finished.complexity > maxComplexity)) {
        results.push({
          name: finished.name,
          startLine: finished.startLine,
          lineCount: span,
          complexity: finished.complexity,
        });
      }
    }
  }
  return results;
}

function scanPythonFileFunctions(lines, touchedLines, maxFnLines, maxComplexity) {
  const results = [];
  const defs = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const raw = lines[idx];
    const m = /^([ \t]*)(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/.exec(raw);
    if (m) {
      const indent = m[1].replace(/\t/g, '    ').length;
      defs.push({ name: m[2], startIdx: idx, indent });
    }
  }

  for (let d = 0; d < defs.length; d += 1) {
    const cur = defs[d];
    let lastBodyIdx = cur.startIdx;
    let complexity = 1;
    let touched = touchedLines.has(cur.startIdx + 1);

    for (let idx = cur.startIdx + 1; idx < lines.length; idx += 1) {
      const raw = lines[idx];
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const indent = raw.slice(0, raw.length - raw.trimStart().length).replace(/\t/g, '    ').length;
      if (indent <= cur.indent && !trimmed.startsWith(')') && !trimmed.startsWith(']') && !trimmed.startsWith('}')) {
        break;
      }
      lastBodyIdx = idx;
      if (touchedLines.has(idx + 1)) touched = true;
      const codeOnly = extractExecutablePortion(raw, '.py');
      const branches = codeOnly.match(/\b(?:if|elif|for|while|except|and|or)\b/g);
      if (branches) complexity += branches.length;
    }

    const span = lastBodyIdx - cur.startIdx + 1;
    if (touched && (span > maxFnLines || complexity > maxComplexity)) {
      results.push({
        name: cur.name,
        startLine: cur.startIdx + 1,
        lineCount: span,
        complexity,
      });
    }
  }
  return results;
}

function stripCssCommentsLinear(cssText) {
  let out = '';
  let i = 0;
  while (i < cssText.length) {
    if (cssText[i] === '/' && cssText[i + 1] === '*') {
      const end = cssText.indexOf('*/', i + 2);
      const sliceEnd = end === -1 ? cssText.length : end + 2;
      for (let j = i; j < sliceEnd; j += 1) {
        if (cssText[j] === '\n') out += '\n';
      }
      i = sliceEnd;
      continue;
    }
    out += cssText[i];
    i += 1;
  }
  return out;
}

function inspectGreenfieldCssTokens(cssText, lineOffset = 0) {
  const stripped = stripCssCommentsLinear(cssText);

  let inRuleBlock = 0;
  let hexCount = 0;
  let customPropCount = 0;
  let firstLine = null;
  let lineNo = 1 + lineOffset;
  let currentDecl = '';
  let declLine = lineNo;

  const flushDecl = () => {
    const colonIdx = currentDecl.indexOf(':');
    if (colonIdx > 0) {
      const propName = currentDecl.slice(0, colonIdx).trim();
      if (propName.length > 2 && propName.startsWith('--')) {
        customPropCount += 1;
      }
      const valuePart = currentDecl.slice(colonIdx + 1);
      const hexHits = valuePart.match(/#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/g);
      if (hexHits && hexHits.length > 0) {
        hexCount += hexHits.length;
        if (firstLine === null) firstLine = declLine;
      }
    }
    currentDecl = '';
  };

  for (let i = 0; i < stripped.length; i += 1) {
    const ch = stripped[i];
    if (ch === '\n') {
      lineNo += 1;
      if (inRuleBlock > 0) currentDecl += ' ';
      continue;
    }
    if (ch === '{') {
      if (inRuleBlock > 0) flushDecl();
      inRuleBlock += 1;
      currentDecl = '';
      declLine = lineNo;
      continue;
    }
    if (ch === '}') {
      if (inRuleBlock > 0) {
        flushDecl();
        inRuleBlock -= 1;
      }
      currentDecl = '';
      continue;
    }
    if (inRuleBlock > 0) {
      if (ch === ';') {
        flushDecl();
        declLine = lineNo;
      } else {
        if (!currentDecl.trim()) declLine = lineNo;
        currentDecl += ch;
      }
    }
  }
  if (inRuleBlock > 0 && currentDecl.trim()) {
    flushDecl();
  }
  if (customPropCount > 0) {
    return { hexCount: 0, customPropCount, firstLine: null };
  }
  return { hexCount, customPropCount: 0, firstLine };
}

function collectStructuralAndCssAdvisories(resolvedRoot, snapshot, options = {}) {
  if (options.advisories === false) return [];
  const maxFnLines =
    Number.isInteger(options.maxFunctionLines) && options.maxFunctionLines > 0
      ? options.maxFunctionLines
      : DEFAULT_ADVISORY_MAX_FUNCTION_LINES;
  const maxComplexity =
    Number.isInteger(options.maxCyclomaticComplexity) && options.maxCyclomaticComplexity > 0
      ? options.maxCyclomaticComplexity
      : DEFAULT_ADVISORY_MAX_COMPLEXITY;

  const touchedByFile = new Map();
  for (let i = 0; i < (snapshot.addedEntries || []).length; i += 1) {
    const e = snapshot.addedEntries[i];
    if (!e || !e.path || !Number.isInteger(e.line)) continue;
    let set = touchedByFile.get(e.path);
    if (!set) {
      set = new Set();
      touchedByFile.set(e.path, set);
    }
    set.add(e.line);
  }

  const advisories = [];
  for (const normPath of snapshot.changedFiles || []) {
    if (advisories.length >= MAX_ADVISORIES_COUNT) break;
    if (isCrewOperationalPath(normPath) || classifyLockfileOrDistBloatPath(normPath)) continue;
    const touchedLines = touchedByFile.get(normPath);
    if (!touchedLines || touchedLines.size === 0) continue;

    const ext = path.posix.extname(normPath).toLowerCase();
    const isBraceLang = BRACE_FUNCTION_EXTENSIONS.has(ext);
    const isPy = ext === '.py';
    const isCss = ext === '.css';
    const isHtml = ext === '.html' || ext === '.htm';
    if (!isBraceLang && !isPy && !isCss && !isHtml) continue;

    const absPath = path.join(resolvedRoot, ...normPath.split('/'));
    let st;
    try {
      st = assertNotSymlinkIfExists(absPath, 'advisory workspace file');
    } catch {
      continue;
    }
    if (!st || !st.isFile() || st.size === 0 || st.size > MAX_UNTRACKED_SCAN_FILE_BYTES) continue;

    let content;
    try {
      content = readRegularFileBounded(absPath, MAX_UNTRACKED_SCAN_FILE_BYTES, 'advisory workspace file', resolvedRoot);
    } catch {
      continue;
    }
    const lines = content.split(/\r?\n/);

    if (isBraceLang || isPy) {
      const fns = isPy
        ? scanPythonFileFunctions(lines, touchedLines, maxFnLines, maxComplexity)
        : scanBraceFileFunctions(lines, ext, touchedLines, maxFnLines, maxComplexity);
      for (let f = 0; f < fns.length && advisories.length < MAX_ADVISORIES_COUNT; f += 1) {
        const fn = fns[f];
        const kind =
          fn.lineCount > maxFnLines ? 'functionLengthAdvisory' : 'cyclomaticComplexityAdvisory';
        advisories.push({
          kind,
          severity: 'low',
          path: normPath,
          line: fn.startLine,
          message: `Function '${sanitizeBoundedString(fn.name, 48)}' spans ${fn.lineCount} lines (estimated cyclomatic complexity ${fn.complexity}); consider extracting focused helpers (target <= ${maxFnLines} lines, complexity <= ${maxComplexity}).`,
        });
      }
    }

    const isGreenfield = !(snapshot.trackedAtBase && snapshot.trackedAtBase.has(normPath));
    if (isGreenfield && isCss && advisories.length < MAX_ADVISORIES_COUNT) {
      const cssCheck = inspectGreenfieldCssTokens(content, 0);
      if (cssCheck.hexCount >= DEFAULT_ADVISORY_MIN_CSS_HEX_COLORS && cssCheck.customPropCount === 0) {
        advisories.push({
          kind: 'cssDesignTokensAdvisory',
          severity: 'low',
          path: normPath,
          line: cssCheck.firstLine || 1,
          message: `Greenfield stylesheet '${normPath}' uses ${cssCheck.hexCount} hardcoded hex colors with 0 ':root { --* }' CSS custom properties; consider defining semantic design tokens.`,
        });
      }
    } else if (isGreenfield && isHtml && advisories.length < MAX_ADVISORIES_COUNT) {
      const styleBlocks = [];
      const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
      let sm;
      while ((sm = styleRe.exec(content)) !== null) {
        styleBlocks.push(sm[1]);
      }
      if (styleBlocks.length > 0) {
        const cssCheck = inspectGreenfieldCssTokens(styleBlocks.join('\n'), 0);
        if (cssCheck.hexCount >= DEFAULT_ADVISORY_MIN_CSS_HEX_COLORS && cssCheck.customPropCount === 0) {
          advisories.push({
            kind: 'cssDesignTokensAdvisory',
            severity: 'low',
            path: normPath,
            line: 1,
            message: `Greenfield HTML '<style>' in '${normPath}' uses ${cssCheck.hexCount} hardcoded hex colors with 0 ':root { --* }' CSS custom properties; consider defining semantic design tokens.`,
          });
        }
      }
    }
  }

  return advisories;
}

function normalizeAdvisoryItem(raw, resolvedCwd = null, env = process.env) {
  return {
    kind: sanitizeBoundedString(raw && raw.kind ? raw.kind : 'advisory', 64),
    severity: 'low',
    path:
      raw && typeof raw.path === 'string' && raw.path.trim()
        ? sanitizeBoundedString(scrubHomeAndWorkspacePaths(raw.path, resolvedCwd, env), MAX_DISPLAY_PATH_LENGTH)
        : null,
    line: raw && Number.isInteger(raw.line) && raw.line > 0 ? raw.line : null,
    message: sanitizeBoundedString(
      scrubHomeAndWorkspacePaths(raw && (raw.message || raw.reason) ? raw.message || raw.reason : '', resolvedCwd, env),
      MAX_REASON_LENGTH
    ),
  };
}

/**
 * Deterministically sort `blockingIssues` and cap serialized report size to
 * `<= maxBytes` UTF-8 bytes (`<= 8192` default) while bounding `condensedFailure`
 * to `<= 1024` UTF-8 bytes.
 */
function capPreReviewGateReport(report, maxBytes = MAX_PRE_REVIEW_GATE_OUTPUT_BYTES) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new FlashmobError('BadReport', 'Invalid pre-review gate report: expected an object');
  }
  if (
    !Number.isInteger(maxBytes) ||
    maxBytes < MIN_PRE_REVIEW_GATE_MAX_BYTES ||
    maxBytes > MAX_PRE_REVIEW_GATE_OUTPUT_BYTES
  ) {
    throw new FlashmobError(
      'BadMaxBytes',
      `Invalid maxBytes: expected integer between ${MIN_PRE_REVIEW_GATE_MAX_BYTES} and ${MAX_PRE_REVIEW_GATE_OUTPUT_BYTES} (got ${maxBytes})`
    );
  }

  const rawIssues = Array.isArray(report.blockingIssues) ? report.blockingIssues : [];
  const sortedIssues = rawIssues
    .map((item) => normalizeBlockingIssue(item))
    .sort(compareBlockingIssues);

  const priorOmitted =
    Number.isInteger(report.omittedCount) && report.omittedCount > 0 ? report.omittedCount : 0;
  const totalIssues = Math.max(
    sortedIssues.length + priorOmitted,
    Number.isInteger(report.blockingIssueCount) && report.blockingIssueCount >= 0
      ? report.blockingIssueCount
      : 0
  );

  const rawAdvisories = Array.isArray(report.advisories) ? report.advisories : [];
  const normalizedAdvisories = rawAdvisories
    .slice(0, MAX_ADVISORIES_COUNT)
    .map((item) => normalizeAdvisoryItem(item));
  const totalAdvisories = Math.max(
    normalizedAdvisories.length,
    Number.isInteger(report.advisoryCount) && report.advisoryCount >= 0 ? report.advisoryCount : 0
  );

  const rawCondensed =
    typeof report.condensedFailure === 'string' && report.condensedFailure.trim()
      ? truncateCondensedUtf8(report.condensedFailure, MAX_CONDENSED_FAILURE_BYTES)
      : null;

  const passed = totalIssues === 0 && rawCondensed === null && Boolean(report.passed);

  const buildCandidate = (
    issuesSlice,
    condensedVal,
    isTruncated,
    omitted,
    includeSinks = true,
    advisoriesSlice = normalizedAdvisories,
    includeAdvisoryFields = true
  ) => ({
    schemaVersion: Number.isInteger(report.schemaVersion)
      ? report.schemaVersion
      : PRE_REVIEW_GATE_SCHEMA_VERSION,
    ok: passed,
    passed,
    bounceToWriter: !passed,
    handle:
      typeof report.handle === 'string' && report.handle.trim()
        ? sanitizeBoundedString(report.handle, MAX_HANDLE_LENGTH)
        : null,
    metrics: {
      changedFiles: Number.isInteger(report.metrics && report.metrics.changedFiles)
        ? report.metrics.changedFiles
        : 0,
      addedLines: Number.isInteger(report.metrics && report.metrics.addedLines)
        ? report.metrics.addedLines
        : 0,
      deletedLines: Number.isInteger(report.metrics && report.metrics.deletedLines)
        ? report.metrics.deletedLines
        : 0,
      operationalIgnored: Number.isInteger(report.metrics && report.metrics.operationalIgnored)
        ? report.metrics.operationalIgnored
        : 0,
      maxAddedLines:
        report.metrics && Number.isInteger(report.metrics.maxAddedLines)
          ? report.metrics.maxAddedLines
          : null,
      maxFiles:
        report.metrics && Number.isInteger(report.metrics.maxFiles)
          ? report.metrics.maxFiles
          : null,
    },
    checks: {
      ownership: (report.checks && report.checks.ownership) || 'skipped',
      budget: (report.checks && report.checks.budget) || 'skipped',
      staticSecurity: (report.checks && report.checks.staticSecurity) || 'passed',
      testCommand: (report.checks && report.checks.testCommand) || 'skipped',
      ...(report.checks && report.checks.graphPresence ? { graphPresence: report.checks.graphPresence } : {}),
      ...(report.checks && report.checks.graphMatch ? { graphMatch: report.checks.graphMatch } : {}),
      ...(report.checks && report.checks.wcag ? { wcag: report.checks.wcag } : {}),
    },
    ...(report.graphStatus ? { graphStatus: report.graphStatus } : {}),
    ...(report.graphWarning ? { graphWarning: report.graphWarning } : {}),
    ...(includeSinks && report.graphSinks ? { graphSinks: report.graphSinks } : {}),
    ...(includeSinks && report.wcagAudit ? { wcagAudit: report.wcagAudit } : {}),
    blockingIssueCount: totalIssues,
    blockingIssues: issuesSlice,
    ...(includeAdvisoryFields
      ? {
          advisoryCount: totalAdvisories,
          advisories: advisoriesSlice,
        }
      : {}),
    condensedFailure: condensedVal,
    elapsedMs:
      typeof report.elapsedMs === 'number' && Number.isFinite(report.elapsedMs) && report.elapsedMs >= 0
        ? Math.round(report.elapsedMs)
        : 0,
    truncated: isTruncated,
    omittedCount: omitted,
  });

  const fullCandidate = buildCandidate(
    sortedIssues,
    rawCondensed,
    priorOmitted > 0 || Boolean(report.truncated),
    totalIssues - sortedIssues.length
  );
  if (Buffer.byteLength(JSON.stringify(fullCandidate), 'utf8') <= maxBytes) {
    return fullCandidate;
  }

  // Drop non-blocking advisories first when byte-constrained so blocking issues never lose budget
  const withoutAdvisories = buildCandidate(
    sortedIssues,
    rawCondensed,
    priorOmitted > 0 || Boolean(report.truncated),
    totalIssues - sortedIssues.length,
    true,
    [],
    true
  );
  if (Buffer.byteLength(JSON.stringify(withoutAdvisories), 'utf8') <= maxBytes) {
    let advLo = 0;
    let advHi = normalizedAdvisories.length;
    let bestAdv = withoutAdvisories;
    while (advLo <= advHi) {
      const mid = Math.floor((advLo + advHi) / 2);
      const cand = buildCandidate(
        sortedIssues,
        rawCondensed,
        priorOmitted > 0 || Boolean(report.truncated),
        totalIssues - sortedIssues.length,
        true,
        normalizedAdvisories.slice(0, mid),
        true
      );
      if (Buffer.byteLength(JSON.stringify(cand), 'utf8') <= maxBytes) {
        bestAdv = cand;
        advLo = mid + 1;
      } else {
        advHi = mid - 1;
      }
    }
    return bestAdv;
  }

  let includeSinksInFallback = Boolean(report.graphSinks || report.wcagAudit);
  let includeAdvisoryFields = false;
  let effectiveCondensed = rawCondensed;
  let emptyEnvelope = buildCandidate(
    [],
    effectiveCondensed,
    totalIssues > 0 || priorOmitted > 0 || Boolean(report.truncated),
    totalIssues,
    includeSinksInFallback,
    [],
    includeAdvisoryFields
  );
  if (Buffer.byteLength(JSON.stringify(emptyEnvelope), 'utf8') > maxBytes && includeSinksInFallback) {
    includeSinksInFallback = false;
    emptyEnvelope = buildCandidate(
      [],
      effectiveCondensed,
      true,
      totalIssues,
      false,
      [],
      includeAdvisoryFields
    );
  }
  if (Buffer.byteLength(JSON.stringify(emptyEnvelope), 'utf8') > maxBytes && effectiveCondensed) {
    const bareBytes = Buffer.byteLength(
      JSON.stringify(buildCandidate([], '', true, totalIssues, false, [], false)),
      'utf8'
    );
    const availableForCondensed = Math.max(64, maxBytes - bareBytes);
    effectiveCondensed = truncateCondensedUtf8(effectiveCondensed, availableForCondensed);
    emptyEnvelope = buildCandidate([], effectiveCondensed, true, totalIssues, false, [], false);
  }
  const emptyBytes = Buffer.byteLength(JSON.stringify(emptyEnvelope), 'utf8');
  if (emptyBytes > maxBytes) {
    throw new FlashmobError(
      'BadMaxBytes',
      `maxBytes (${maxBytes}) is too small to fit empty pre-review gate envelope (${emptyBytes} bytes)`
    );
  }

  let lo = 0;
  let hi = sortedIssues.length;
  let best = emptyEnvelope;
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = buildCandidate(
      sortedIssues.slice(0, mid),
      effectiveCondensed,
      mid < totalIssues || priorOmitted > 0 || Boolean(report.truncated),
      totalIssues - mid,
      includeSinksInFallback,
      [],
      includeAdvisoryFields
    );
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

/**
 * Execute the deterministic Zero-Token Mechanical Pre-Review Gate.
 *
 * Options:
 *   - `cwd` / `repoRoot`: git repository directory (defaults to `process.cwd()`)
 *   - `plan`: optional FlashmobPlan / FlashmobRequest / AuditPlan object
 *   - `planPath`: optional path to a JSON plan file on disk
 *   - `handle` / `slice`: optional member handle (or `'all'`; defaults to `'all'` when `plan` is provided)
 *   - `baseRef`: optional git commit/ref for diff comparison
 *   - `maxAddedLines`: optional integer ceiling on added lines (excluding `.crew/**`)
 *   - `maxFiles`: optional integer ceiling on changed files (excluding `.crew/**`)
 *   - `testCmd`: optional argv string[] or command string executed with `shell: false`
 *   - `testTimeoutMs`: optional timeout in ms for `testCmd` (`50..300000`, default `30000`)
 *   - `allowlist`: optional rule/path allowlist for static security scan
 *   - `failFast`: optional boolean; skip `testCmd` when checks 1-3 already failed
 *   - `maxBytes`: optional JSON output cap (`512..8192`, default `8192`)
 *   - `env`: optional environment map
 */
function runPreReviewGate(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new FlashmobError('BadOptions', 'Invalid runPreReviewGate arguments: expected an options object');
  }

  const t0 = performance.now();
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const rawRepoRoot =
    typeof options.cwd === 'string' && options.cwd.trim()
      ? options.cwd
      : typeof options.repoRoot === 'string' && options.repoRoot.trim()
        ? options.repoRoot
        : process.cwd();

  if (hasDotDotSegment(rawRepoRoot)) {
    // assertNoAncestorSymlinks checks every intermediate segment before .. collapses
    assertNoAncestorSymlinks(rawRepoRoot, 'working directory');
  }
  const resolvedRoot = validateRepoRoot(rawRepoRoot);

  const maxAddedLines = normalizeBudgetOption(options.maxAddedLines, '--max-added-lines');
  const rawMaxFilesOpt =
    options.maxFiles !== undefined && options.maxFiles !== null
      ? options.maxFiles
      : options.maxChangedFiles;
  const maxFiles = normalizeBudgetOption(rawMaxFilesOpt, '--max-files');

  const effectiveMaxBytes =
    options.maxBytes !== undefined && options.maxBytes !== null
      ? options.maxBytes
      : MAX_PRE_REVIEW_GATE_OUTPUT_BYTES;
  if (
    !Number.isInteger(effectiveMaxBytes) ||
    effectiveMaxBytes < MIN_PRE_REVIEW_GATE_MAX_BYTES ||
    effectiveMaxBytes > MAX_PRE_REVIEW_GATE_OUTPUT_BYTES
  ) {
    throw new FlashmobError(
      'BadMaxBytes',
      `Invalid maxBytes: expected integer between ${MIN_PRE_REVIEW_GATE_MAX_BYTES} and ${MAX_PRE_REVIEW_GATE_OUTPUT_BYTES}`
    );
  }

  const rawHandle =
    options.handle !== undefined && options.handle !== null
      ? options.handle
      : options.slice !== undefined && options.slice !== null
        ? options.slice
        : null;
  let requestedHandle = null;
  if (rawHandle !== null) {
    if (typeof rawHandle !== 'string' || !rawHandle.trim()) {
      throw new FlashmobError('BadHandle', 'Invalid --handle: expected a non-empty member handle or "all"');
    }
    requestedHandle = rawHandle.trim();
    if (requestedHandle !== 'all' && !slugOk(requestedHandle)) {
      throw new FlashmobError(
        'BadHandle',
        `Invalid --handle '${sanitizeBoundedString(requestedHandle, 48)}': expected lowercase slug or 'all'`
      );
    }
  }

  let planInput = options.plan !== undefined && options.plan !== null ? options.plan : null;
  if (!planInput && options.planPath !== undefined && options.planPath !== null) {
    if (typeof options.planPath !== 'string' || !options.planPath.trim() || options.planPath.includes('\0')) {
      throw new FlashmobError('BadPath', 'Invalid --plan path');
    }
    if (hasDotDotSegment(options.planPath)) {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in --plan: ${options.planPath}`);
    }
    const planTarget = path.isAbsolute(options.planPath)
      ? options.planPath
      : path.join(resolvedRoot, options.planPath);
    assertNoAncestorSymlinks(planTarget, 'plan file');
    const rawPlanJson = readRegularFileBounded(path.resolve(planTarget), MAX_PLAN_FILE_BYTES, 'plan file');
    try {
      planInput = JSON.parse(rawPlanJson);
    } catch (err) {
      throw new FlashmobError('BadPlan', `Invalid JSON in --plan: ${err.message}`);
    }
  }

  if (requestedHandle !== null && !planInput) {
    throw new FlashmobError('MissingPlan', 'Missing required --plan <plan.json> when --handle is specified');
  }

  let testArgv = null;
  let effectiveTestTimeoutMs = DEFAULT_TEST_TIMEOUT_MS;
  if (options.testCmd !== undefined && options.testCmd !== null && options.testCmd !== '') {
    testArgv = tokenizeCommandArgv(options.testCmd);
    if (options.testTimeoutMs !== undefined && options.testTimeoutMs !== null) {
      if (
        !Number.isInteger(options.testTimeoutMs) ||
        options.testTimeoutMs < MIN_TEST_TIMEOUT_MS ||
        options.testTimeoutMs > MAX_TEST_TIMEOUT_MS
      ) {
        throw new FlashmobError(
          'BadTimeout',
          `Invalid testTimeoutMs: expected integer between ${MIN_TEST_TIMEOUT_MS} and ${MAX_TEST_TIMEOUT_MS}`
        );
      }
      effectiveTestTimeoutMs = options.testTimeoutMs;
    }
  }

  // Collect repository diff snapshot once (`< 1 s`)
  const snapshot = collectRepoDiffSnapshot(resolvedRoot, {
    baseRef: options.baseRef,
    env,
  });

  const blockingIssues = [...snapshot.symlinkIssues];
  const checks = {
    ownership: 'skipped',
    budget: 'skipped',
    staticSecurity: 'passed',
    testCommand: 'skipped',
  };

  const repoAllowlist = loadRepoGateAllowlist(resolvedRoot);
  const isGateRuleAllowlisted = compileAllowlistMatcher([
    ...(Array.isArray(repoAllowlist) ? repoAllowlist : [repoAllowlist]),
    ...(Array.isArray(options.allowlist)
      ? options.allowlist
      : options.allowlist
        ? [options.allowlist]
        : []),
  ]);

  // Check 1: Ownership & diff boundary check via `auditSliceChanges()`
  let effectiveHandle = null;
  let planOwnedPaths = [];
  if (planInput) {
    effectiveHandle = requestedHandle || 'all';
    const normalizedPlan = normalizeGatePlanInput(planInput, effectiveHandle);
    if (Array.isArray(normalizedPlan.members)) {
      planOwnedPaths = normalizedPlan.members
        .filter((m) => m && m.writes && (effectiveHandle === 'all' || m.handle === effectiveHandle))
        .flatMap((m) => (Array.isArray(m.owns) ? m.owns : []));
    }
    const planOwnsCrew =
      Array.isArray(normalizedPlan.members) &&
      normalizedPlan.members.some(
        (m) => Array.isArray(m.owns) && m.owns.some((p) => pathsConflict(p, '.crew'))
      );

    let sliceVerdict = auditSliceChanges({
      plan: normalizedPlan,
      handle: effectiveHandle,
      repoRoot: resolvedRoot,
      baseRef: options.baseRef,
      maxBytes: MAX_SLICE_AUDIT_OUTPUT_BYTES,
      env,
    });

    if (
      sliceVerdict.truncated &&
      !planOwnsCrew &&
      sliceVerdict.writesAllowed &&
      snapshot.operationalIgnored > 0
    ) {
      sliceVerdict = auditSliceChanges({
        plan: normalizedPlan,
        handle: effectiveHandle,
        changedPaths: snapshot.changedFiles,
        maxBytes: MAX_SLICE_AUDIT_OUTPUT_BYTES,
        env,
      });
    }

    let ownershipFailed = false;
    for (const v of sliceVerdict.violations || []) {
      if (
        !planOwnsCrew &&
        sliceVerdict.writesAllowed &&
        v.kind === 'boundaryViolation' &&
        isCrewOperationalPath(v.path)
      ) {
        continue;
      }
      ownershipFailed = true;
      blockingIssues.push({
        check: 'ownership',
        kind: v.kind,
        severity: v.kind === 'readOnlyMutation' ? 'critical' : 'high',
        path: v.path || null,
        line: null,
        ownerHandle: v.ownerHandle || null,
        reason: v.reason,
      });
    }
    checks.ownership = ownershipFailed ? 'failed' : 'passed';
  }

  // Check 2: LOC & file scope budget check (excluding `.crew/**` operational artifacts)
  if (maxFiles !== null || maxAddedLines !== null) {
    let budgetFailed = false;

    // 2a. Untracked scratch `*.test.mjs` / `*.spec.mjs` outside allowed test directories when `--max-files` / `--max-changed-files` is active
    if (maxFiles !== null && options.checkScratchTests !== false) {
      for (const untrackedPath of snapshot.untrackedFiles || []) {
        if (
          !isGateRuleAllowlisted('untracked-scratch-test', untrackedPath) &&
          isUntrackedScratchTestOutsideAllowedPaths(untrackedPath, planOwnedPaths)
        ) {
          budgetFailed = true;
          blockingIssues.push({
            check: 'budget',
            kind: 'untracked-scratch-test',
            severity: 'high',
            path: untrackedPath,
            line: null,
            reason: `Untracked scratch test '${untrackedPath}' outside allowed test paths (test/, tests/, __tests__/); remove temporary scratch scripts or move into an owned test directory.`,
          });
        }
      }
    }

    // 2b. Unintentional lockfile (`package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`) or compiled `dist/`/`lib/*.umd.js` churn (`> 500` lines) when source changes are small (`<= 200` lines)
    if (maxAddedLines !== null && options.checkLockfileBloat !== false) {
      const bloatCandidates = [];
      let totalBloatAdded = 0;
      for (const changedFile of snapshot.changedFiles) {
        const bloatKind = classifyLockfileOrDistBloatPath(changedFile);
        if (!bloatKind) continue;
        const fileAdded = (snapshot.addedLinesByFile && snapshot.addedLinesByFile.get(changedFile)) || 0;
        totalBloatAdded += fileAdded;
        if (fileAdded > 0) {
          bloatCandidates.push({ path: changedFile, bloatKind, fileAdded });
        }
      }
      const sourceAddedLines = Math.max(0, snapshot.addedLines - totalBloatAdded);
      if (sourceAddedLines <= 200 && totalBloatAdded > 500) {
        bloatCandidates.sort((a, b) => b.fileAdded - a.fileAdded || lexCompare(a.path, b.path));
        for (const item of bloatCandidates) {
          if (item.fileAdded <= 500 && bloatCandidates[0] !== item) continue;
          if (isGateRuleAllowlisted('unintended-lockfile-dist-bloat', item.path)) continue;
          budgetFailed = true;
          const reason =
            item.bloatKind === 'lockfile'
              ? `Unintended lockfile churn in '${item.path}' (+${item.fileAdded} added lines while source diff is +${sourceAddedLines} lines); revert lockfile ('git checkout -- ${item.path}') unless dependency updates were requested.`
              : `Unintended compiled bundle/dist churn in '${item.path}' (+${item.fileAdded} added lines while source diff is +${sourceAddedLines} lines); revert generated build artifacts ('git checkout -- ${item.path}') and commit source changes only.`;
          blockingIssues.push({
            check: 'budget',
            kind: 'unintendedLockfileOrDistBloat',
            severity: 'high',
            path: item.path,
            line: null,
            reason,
          });
        }
      }
    }

    if (maxFiles !== null && snapshot.changedFiles.length > maxFiles) {
      budgetFailed = true;
      blockingIssues.push({
        check: 'budget',
        kind: 'maxFilesExceeded',
        severity: 'medium',
        path: null,
        line: null,
        reason: `Changed file count (${snapshot.changedFiles.length}, excluding .crew/**) exceeds --max-files budget (${maxFiles}).`,
      });
    }
    if (maxAddedLines !== null && snapshot.addedLines > maxAddedLines) {
      budgetFailed = true;
      blockingIssues.push({
        check: 'budget',
        kind: 'maxAddedLinesExceeded',
        severity: 'medium',
        path: null,
        line: null,
        reason: `Added line count (${snapshot.addedLines}, excluding .crew/**) exceeds --max-added-lines budget (${maxAddedLines}).`,
      });
    }
    checks.budget = budgetFailed ? 'failed' : 'passed';
  }

  // Check 3: Deterministic O(N) static security, SQL template-literal interpolation & polyglot cache hygiene scan
  const polyglotIssues = [];
  if (options.checkPolyglotHygiene !== false) {
    for (const art of snapshot.polyglotArtifacts || []) {
      const checkPath = art.rootPath.endsWith('/') ? art.rootPath.slice(0, -1) : art.rootPath;
      if (isGateRuleAllowlisted('polyglot-cache-artifact', checkPath)) continue;
      // If `uv.lock` was explicitly owned in the plan, allow it
      if (
        art.label === 'uv.lock' &&
        planOwnedPaths.some((p) => String(p || '').toLowerCase() === checkPath.toLowerCase())
      ) {
        continue;
      }
      polyglotIssues.push({
        check: 'static-security',
        kind: 'polyglot-cache-artifact',
        severity: 'high',
        path: art.rootPath,
        line: null,
        reason: `Untracked polyglot cache/virtualenv artifact '${art.rootPath}' detected in workspace; remove temporary environments/caches (.venv/, uv.lock, __pycache__/, .pytest_cache/) before verification.`,
      });
    }
  }

  const securityIssues = scanAddedLinesForSecuritySinks(snapshot.addedEntries, {
    allowlist: options.allowlist,
    repoAllowlist,
    checkSqlInterpolation: options.checkSqlInterpolation !== false,
  });
  if (
    snapshot.symlinkIssues.length > 0 ||
    polyglotIssues.length > 0 ||
    securityIssues.length > 0
  ) {
    checks.staticSecurity = 'failed';
  }
  for (const issue of polyglotIssues) {
    blockingIssues.push(issue);
  }
  for (const issue of securityIssues) {
    blockingIssues.push(issue);
  }

  // Check 3b: $0 `crew-graph` presence enforcement (--require-graph) & opt-in blast-radius pattern/sink check
  const requireGraph = Boolean(options.requireGraph);
  let graphStatus = null;
  let graphWarning = null;
  if (requireGraph) {
    try {
      const { inspectRepoGraphMetadata } = loadGraphOwnerLazy();
      const meta = inspectRepoGraphMetadata(resolvedRoot);
      if (meta && meta.present) {
        checks.graphPresence = 'passed';
        graphStatus = 'present';
      } else {
        checks.graphPresence = 'failed';
        graphStatus = 'absent';
        graphWarning = 'GRAPH-ABSENT: .crew/graph.json missing while --require-graph is enforced; run `crew-flashmob graph build`.';
        blockingIssues.push({
          check: 'graph-presence',
          kind: 'graphAbsent',
          severity: 'high',
          path: '.crew/graph.json',
          line: null,
          reason: graphWarning,
        });
      }
    } catch (err) {
      checks.graphPresence = 'failed';
      graphStatus = 'absent';
      graphWarning = `GRAPH-ABSENT: failed inspecting .crew/graph.json (${err && err.message ? String(err.message).slice(0, 100) : 'error'})`;
      blockingIssues.push({
        check: 'graph-presence',
        kind: 'graphAbsent',
        severity: 'high',
        path: '.crew/graph.json',
        line: null,
        reason: graphWarning,
      });
    }
  }

  const rawGraphPatterns = Array.isArray(options.graphPatterns)
    ? options.graphPatterns
    : typeof options.graphPattern === 'string' && options.graphPattern.trim()
      ? [options.graphPattern]
      : [];
  const graphPatterns = rawGraphPatterns
    .map((p) => (typeof p === 'string' ? p.trim() : ''))
    .filter(Boolean)
    .slice(0, MAX_GRAPH_GATE_PATTERNS);
  const includeGraphSinks = Boolean(options.includeGraphSinks);
  let graphSinks = null;

  if ((graphPatterns.length > 0 || includeGraphSinks) && snapshot.changedFiles.length > 0) {
    if (graphPatterns.length > 0) checks.graphMatch = 'skipped';
    try {
      const { runCrewGraphBatch } = loadGraphOwnerLazy();
      const scopeFiles = snapshot.changedFiles
        .filter((f) => f && !isCrewOperationalPath(f))
        .slice(0, MAX_GRAPH_GATE_FILES);
      const queries = [];
      const meta = [];
      for (const pat of graphPatterns) {
        for (const f of scopeFiles.slice(0, 4)) {
          queries.push({
            command: 'match',
            pattern: pat,
            inBlastRadius: f,
            top: 8,
          });
          meta.push({ kind: 'match', pattern: pat, file: f });
        }
      }
      if (includeGraphSinks) {
        for (const f of scopeFiles.slice(0, 6)) {
          queries.push({
            command: 'stores',
            prefix: f,
            directOnly: true,
            top: 6,
          });
          meta.push({ kind: 'stores', file: f });
        }
      }
      if (queries.length > 0) {
        const batchRes = runCrewGraphBatch({
          cwd: resolvedRoot,
          queries,
          jobs: options.jobs,
          concurrent: true,
          env,
        });
        if (batchRes.ok && Array.isArray(batchRes.results)) {
          const seenMatchKey = new Set();
          let graphMatchFailed = false;
          const byKind = {};
          const topSinks = [];
          const seenSinkKey = new Set();
          let totalSinks = 0;

          for (let i = 0; i < batchRes.results.length && i < meta.length; i += 1) {
            const item = batchRes.results[i];
            const m = meta[i];
            if (!item || !item.ok) continue;
            if (m.kind === 'match' && Array.isArray(item.matches)) {
              for (const hit of item.matches) {
                if (!hit || typeof hit.file !== 'string') continue;
                const key = `${m.pattern}|${hit.file}:${hit.line || 0}:${hit.column || 0}`;
                if (seenMatchKey.has(key)) continue;
                seenMatchKey.add(key);
                graphMatchFailed = true;
                const fnSuffix = typeof hit.function === 'string' && hit.function ? ` in ${hit.function}()` : '';
                blockingIssues.push({
                  check: 'graph-match',
                  kind: 'structuralPatternMatch',
                  severity: 'high',
                  path: hit.file,
                  line: Number.isInteger(hit.line) ? hit.line : null,
                  reason: `crew-graph match '${sanitizeBoundedString(m.pattern, 64)}' matched${fnSuffix} in blast radius of ${m.file}.`,
                });
              }
            } else if (m.kind === 'stores') {
              if (item.byKind && typeof item.byKind === 'object') {
                for (const [k, v] of Object.entries(item.byKind)) {
                  if (Number.isInteger(v) && v > 0) byKind[k] = (byKind[k] || 0) + v;
                }
              }
              if (Number.isInteger(item.sinkCount)) totalSinks += item.sinkCount;
              if (Array.isArray(item.sinks)) {
                for (const s of item.sinks) {
                  if (!s || typeof s.file !== 'string') continue;
                  const skey = `${s.file}:${s.line || 0}:${s.kind || ''}:${s.api || ''}`;
                  if (seenSinkKey.has(skey)) continue;
                  seenSinkKey.add(skey);
                  if (topSinks.length < MAX_GRAPH_GATE_SINKS) {
                    topSinks.push({
                      file: s.file,
                      line: Number.isInteger(s.line) ? s.line : null,
                      kind: s.kind || 'unknown',
                      api: s.api || '',
                    });
                  }
                }
              }
            }
          }
          if (graphPatterns.length > 0) {
            checks.graphMatch = graphMatchFailed ? 'failed' : 'passed';
          }
          if (includeGraphSinks) {
            graphSinks = {
              totalSinks: Math.max(totalSinks, topSinks.length),
              byKind,
              sinks: topSinks,
            };
          }
          graphStatus = 'present';
        } else if (!graphWarning) {
          graphStatus = 'absent';
          graphWarning = `GRAPH-ABSENT: crew-graph batch unavailable (${(batchRes && batchRes.error) ? String(batchRes.error).slice(0, 120) : 'skipped'})`;
        }
      }
    } catch {
      if (!graphWarning) {
        graphStatus = 'absent';
        graphWarning = 'GRAPH-ABSENT: crew-graph unavailable; blast-radius/sink check skipped';
      }
    }
  }

  // Check 4: Optional bounded test/typecheck/lint command execution
  let condensedFailure = null;
  if (testArgv && !(Boolean(options.failFast) && blockingIssues.length > 0)) {
    const testEnv = buildScrubbedTestEnv(env);
    const res = spawnSync(testArgv[0], testArgv.slice(1), {
      cwd: resolvedRoot,
      env: testEnv,
      encoding: 'utf8',
      shell: false,
      timeout: effectiveTestTimeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_TEST_OUTPUT_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
    const bufferOverflow = Boolean(res.error && res.error.code === 'ENOBUFS');
    const otherSpawnErr = res.error && !timedOut && !bufferOverflow ? res.error : null;

    if (timedOut || bufferOverflow || otherSpawnErr || res.status !== 0 || res.signal) {
      checks.testCommand = 'failed';
      condensedFailure = condenseTestFailure({
        stdout: String(res.stdout || ''),
        stderr: String(res.stderr || ''),
        status: res.status,
        signal: res.signal,
        timedOut,
        timeoutMs: effectiveTestTimeoutMs,
        spawnError: otherSpawnErr ? otherSpawnErr.message : null,
        cwd: resolvedRoot,
        env,
        maxBytes: MAX_CONDENSED_FAILURE_BYTES,
      });

      const reason = timedOut
        ? `Test command timed out after ${effectiveTestTimeoutMs}ms.`
        : otherSpawnErr
          ? `Test command failed to launch (${sanitizeBoundedString(otherSpawnErr.message, 140)}).`
          : res.signal
            ? `Test command terminated by signal ${res.signal}.`
            : `Test command exited with code ${res.status ?? 1}.`;

      blockingIssues.push({
        check: 'test-command',
        kind: timedOut ? 'testCommandTimedOut' : 'testCommandFailed',
        severity: 'high',
        path: null,
        line: null,
        reason,
      });
    } else {
      checks.testCommand = 'passed';
    }
  }

  // Check 4b (optional): Bounded headless CDP WCAG 2.1 AA contrast & 390x844 mobile horizontal overflow pre-check
  let wcagAudit = null;
  const hasWcagOpt =
    (typeof options.wcagHtml === 'string' && options.wcagHtml.trim() !== '') ||
    (typeof options.wcagUrl === 'string' && options.wcagUrl.trim() !== '');
  if (hasWcagOpt) {
    const { resolveSafeWcagTarget, runComputedWcagAudit } = loadWcagCdpLazy();
    // Always validate target fail-closed (symlink/traversal/non-loopback) even under failFast
    const validatedWcagTarget = resolveSafeWcagTarget({
      wcagHtml: options.wcagHtml,
      wcagUrl: options.wcagUrl,
      resolvedRoot,
    });
    if (Boolean(options.failFast) && (blockingIssues.length > 0 || condensedFailure !== null)) {
      checks.wcag = 'skipped';
      wcagAudit = {
        status: 'skipped',
        reason: 'fail-fast',
        target: validatedWcagTarget ? validatedWcagTarget.displayPath : null,
      };
    } else {
      const wcagRes = runComputedWcagAudit({
        wcagHtml: options.wcagHtml,
        wcagUrl: options.wcagUrl,
        resolvedRoot,
        changedFiles: snapshot.changedFiles,
        chromeBinary: options.chromeBinary,
        timeoutMs: options.wcagTimeoutMs || options.testTimeoutMs,
        wcagAlways: Boolean(options.wcagAlways),
        env,
      });
      if (wcagRes) {
        checks.wcag = wcagRes.status;
        wcagAudit = {
          status: wcagRes.status,
          ...(wcagRes.reason ? { reason: wcagRes.reason } : {}),
          target: wcagRes.target,
          ...(Number.isInteger(wcagRes.checkedElements) ? { checkedElements: wcagRes.checkedElements } : {}),
          ...(Number.isInteger(wcagRes.contrastFailures) ? { contrastFailures: wcagRes.contrastFailures } : {}),
          ...(Number.isInteger(wcagRes.mobileOverflowPx) ? { mobileOverflowPx: wcagRes.mobileOverflowPx } : {}),
        };
        for (const wIssue of wcagRes.issues || []) {
          blockingIssues.push(wIssue);
        }
      }
    }
  }

  // Check 5: Non-blocking structural (>50-line / complexity >12 functions) & greenfield CSS token advisories
  const rawAdvisories = collectStructuralAndCssAdvisories(resolvedRoot, snapshot, options);
  const advisories = rawAdvisories.map((a) => normalizeAdvisoryItem(a, resolvedRoot, env));

  const normalizedIssues = blockingIssues.map((item) =>
    normalizeBlockingIssue(item, resolvedRoot, env)
  );
  const passed = normalizedIssues.length === 0 && condensedFailure === null;
  const elapsedMs = Math.max(0, Math.round(performance.now() - t0));

  return capPreReviewGateReport(
    {
      schemaVersion: PRE_REVIEW_GATE_SCHEMA_VERSION,
      ok: passed,
      passed,
      bounceToWriter: !passed,
      handle: effectiveHandle,
      metrics: {
        changedFiles: snapshot.changedFiles.length,
        addedLines: snapshot.addedLines,
        deletedLines: snapshot.deletedLines,
        operationalIgnored: snapshot.operationalIgnored,
        maxAddedLines,
        maxFiles,
      },
      checks,
      ...(graphStatus ? { graphStatus } : {}),
      ...(graphWarning ? { graphWarning } : {}),
      ...(graphSinks ? { graphSinks } : {}),
      ...(wcagAudit ? { wcagAudit } : {}),
      blockingIssueCount: normalizedIssues.length,
      blockingIssues: normalizedIssues,
      advisoryCount: advisories.length,
      advisories,
      condensedFailure,
      elapsedMs,
      truncated: false,
      omittedCount: 0,
    },
    effectiveMaxBytes
  );
}

function formatPreReviewGateHuman(report) {
  const verdict = report.passed ? 'PASS (advance to reviewer)' : 'FAIL (bounce to writer — 0 reviewer tokens)';
  const m = report.metrics || {};
  const c = report.checks || {};
  const wcagSuffix = c.wcag ? `, wcag=${c.wcag}` : '';
  const lines = [
    `CrewFlashMob Pre-Review Gate ${verdict}${report.handle ? ` [handle=@${report.handle}]` : ''} (${report.elapsedMs}ms)`,
    `  Diff Metrics: files=${m.changedFiles ?? 0}${m.maxFiles !== null && m.maxFiles !== undefined ? `/${m.maxFiles}` : ''}, addedLines=${m.addedLines ?? 0}${m.maxAddedLines !== null && m.maxAddedLines !== undefined ? `/${m.maxAddedLines}` : ''}, deletedLines=${m.deletedLines ?? 0}, operationalIgnored=${m.operationalIgnored ?? 0}`,
    `  Checks: ownership=${c.ownership || 'skipped'}, budget=${c.budget || 'skipped'}, staticSecurity=${c.staticSecurity || 'passed'}, testCommand=${c.testCommand || 'skipped'}${wcagSuffix}`,
  ];
  if (Array.isArray(report.blockingIssues) && report.blockingIssues.length > 0) {
    lines.push(`  Blocking Issues (${report.blockingIssueCount ?? report.blockingIssues.length}):`);
    for (const issue of report.blockingIssues) {
      const loc = issue.path ? ` ${issue.path}${issue.line ? `:${issue.line}` : ''}` : '';
      const owner = issue.ownerHandle ? ` (owner=@${issue.ownerHandle})` : '';
      lines.push(`    - [${issue.severity}/${issue.check}:${issue.kind}]${loc}${owner}: ${issue.reason}`);
    }
  }
  if (Array.isArray(report.advisories) && report.advisories.length > 0) {
    lines.push(`  Advisories (non-blocking, ${report.advisoryCount ?? report.advisories.length}):`);
    for (const adv of report.advisories) {
      const loc = adv.path ? ` ${adv.path}${adv.line ? `:${adv.line}` : ''}` : '';
      lines.push(`    - [advisory:${adv.kind}]${loc}: ${adv.message}`);
    }
  }
  if (report.truncated && report.omittedCount > 0) {
    lines.push(`    ... (+${report.omittedCount} issue(s) omitted to fit 8 KiB cap)`);
  }
  if (report.condensedFailure) {
    lines.push('  Condensed Test Failure (<= 1 KiB):');
    for (const fl of String(report.condensedFailure).split('\n')) {
      lines.push(`    ${fl}`);
    }
  }
  return lines.join('\n');
}

const evaluatePreReviewGate = runPreReviewGate;

module.exports = {
  PRE_REVIEW_GATE_SCHEMA_VERSION,
  MAX_PRE_REVIEW_GATE_OUTPUT_BYTES,
  MIN_PRE_REVIEW_GATE_MAX_BYTES,
  MAX_CONDENSED_FAILURE_BYTES,
  DEFAULT_TEST_TIMEOUT_MS,
  isCrewOperationalPath,
  tokenizeCommandArgv,
  scanAddedLinesForSecuritySinks,
  collectStructuralAndCssAdvisories,
  condenseTestFailure,
  capPreReviewGateReport,
  runPreReviewGate,
  evaluatePreReviewGate,
  formatPreReviewGateHuman,
};
