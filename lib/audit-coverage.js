'use strict';
/**
 * Zero-dependency Audit Target Scanner, `.neckbeard.json` Trust-Boundary Loader,
 * Deterministic File / Line-Range Sharder, and `COVERAGE` Contract Aggregator.
 *
 * All filesystem operations enforce fail-closed symlink rejection via `lib/fs-safe.js`
 * (`assertNoAncestorSymlinks`, `assertNotSymlinkIfExists`, `readRegularFileBounded`),
 * bounded file discovery (`<= 5,000` files), and strictly O(N) regex-backtracking-free
 * line & coverage parsing.
 */

const fs = require('fs');
const path = require('path');
const { parseBoard } = require('./flashmob');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
} = require('./fs-safe');

const DEFAULT_MAX_AUDIT_FILES = 5000;
const CEILING_MAX_AUDIT_FILES = 5000;
const DEFAULT_MAX_AUDIT_DEPTH = 32;
const CEILING_MAX_AUDIT_DEPTH = 128;
const DEFAULT_MAX_SINGLE_FILE_READ_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_SCAN_READ_BYTES = 128 * 1024 * 1024;
const SAMPLE_PROBE_BYTES = 65536;
const DEFAULT_MAX_NECKBEARD_JSON_BYTES = 512 * 1024;
const MAX_NECKBEARD_JSON_DEPTH = 6;
const MAX_NECKBEARD_JSON_NODES = 10000;
const DEFAULT_MAX_SHARD_BYTES = 256 * 1024;
const DEFAULT_LARGE_FILE_SPLIT_BYTES = 128 * 1024;
const DEFAULT_LOW_COVERAGE_THRESHOLD_PCT = 50;
const MAX_COVERAGE_ENTRIES_PER_POST = 5000;
const MAX_PATH_SUFFIX_SEGMENTS = 24;
const MAX_VIRTUAL_COVERAGE_LINES = 1000000;

const COVERAGE_FORMAT_TEMPLATE =
  'COVERAGE | file=<repo-rel-path> | lines=<start-end|all> | mode=full|partial|automated_check|grep|skipped|excluded | reason=<optional; required for excluded>';

const AUDIT_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  'dist',
  '.next',
  'build',
  '__pycache__',
  '.venv',
  'venv',
  '.tox',
  '.mypy_cache',
  '.pytest_cache',
  '.ruff_cache',
  '.crew',
  '.maestro',
  '.claude',
  '.codex',
  '.cursor',
  '.gemini',
  '.grok',
  '.worktrees',
  'worktrees',
  '.sloptimize',
  '.ai-audit',
  '.local',
  '.e2e-artifacts',
  'rustygraphify-out',
  '.propellerhead-graph',
  '.idea',
  '.vscode',
  'coverage',
  '.nyc_output',
  '.turbo',
  '.parcel-cache',
]);

const AUDIT_SKIP_FILENAMES = new Set([
  '.ds_store',
  'thumbs.db',
  'bun.lockb',
  '.neckbeard.json',
]);

const UI_FILE_EXTENSIONS = Object.freeze(new Set([
  '.tsx',
  '.jsx',
  '.vue',
  '.svelte',
  '.css',
  '.scss',
  '.sass',
  '.less',
  '.html',
  '.htm',
]));

const UI_PATH_MARKERS = Object.freeze([
  '/components/',
  '/ui/',
  '/views/',
  '/pages/',
  '/frontend/',
  '/webapp/',
  '/site/',
]);

const UI_ROOT_PREFIXES = Object.freeze([
  'components/',
  'ui/',
  'views/',
  'pages/',
  'frontend/',
  'webapp/',
  'site/',
]);

/**
 * Deterministically detect whether a scanned file inventory contains web/UI
 * surfaces (used to gate `hipster` plugin mounting and UI MCP servers).
 */
function detectHasWebUi(files) {
  if (!Array.isArray(files) || files.length === 0) return false;
  for (const item of files) {
    const rawPath = typeof item === 'string' ? item : item && (item.relPath || item.file || item.path);
    if (typeof rawPath !== 'string' || !rawPath) continue;
    const lower = toPosixSlashes(rawPath).trim().toLowerCase();
    if (!lower) continue;
    if (
      lower.startsWith('test/') ||
      lower.startsWith('tests/') ||
      lower.startsWith('__tests__/') ||
      lower.includes('/__tests__/') ||
      lower.includes('/fixtures/')
    ) {
      continue;
    }
    const ext = path.posix.extname(lower);
    if (ext && UI_FILE_EXTENSIONS.has(ext)) {
      return true;
    }
    for (const prefix of UI_ROOT_PREFIXES) {
      if (lower.startsWith(prefix)) return true;
    }
    for (const marker of UI_PATH_MARKERS) {
      if (lower.includes(marker)) return true;
    }
  }
  return false;
}

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.avif', '.tiff', '.tif', '.psd', '.icns', '.heic',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.flac', '.aac', '.m4a', '.webm', '.mov', '.avi', '.mkv',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.7z', '.rar', '.br', '.jar', '.war', '.ear', '.whl',
  '.exe', '.dll', '.so', '.dylib', '.a', '.lib', '.o', '.obj', '.pyc', '.pyo', '.pyd', '.class', '.wasm', '.node',
  '.beam', '.rlib', '.rmeta',
  '.sqlite', '.sqlite3', '.db', '.mdb', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.parquet', '.arrow', '.feather', '.npy', '.npz', '.pkl', '.pickle', '.onnx', '.pt', '.pth', '.safetensors',
  '.gguf', '.bin', '.dat', '.pak', '.lockb',
]);

const TRUST_BOUNDARY_TOP_KEYS = Object.freeze([
  'trust_boundaries',
  'trustBoundaries',
  'boundaries',
  'critical_files',
  'criticalFiles',
  'entry_points',
  'entryPoints',
  'high_risk_files',
  'highRiskFiles',
  'cross_boundary_bridges',
  'crossBoundaryBridges',
  'bridges',
]);

const TRUST_BOUNDARY_CONTAINER_KEYS = Object.freeze([
  'security',
  'surface',
  'audit',
]);

const TRUST_BOUNDARY_ITEM_FILE_KEYS = Object.freeze([
  'file',
  'path',
  'relPath',
  'source',
  'source_file',
  'sourceFile',
  'target',
  'entry',
  'files',
  'paths',
]);

const GENERIC_PLACEHOLDERS = new Set([
  '',
  '.',
  '-',
  '*',
  'none',
  'none.',
  'n/a',
  'na',
  'nil',
  'null',
  'nothing',
  'repository',
  'repo',
  'project',
  'unknown',
  'unspecified',
  'all',
]);

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function isAsciiDigit(code) {
  return code >= 48 && code <= 57;
}

function isAsciiAlpha(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function hasControlChars(str) {
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function sanitizeCoverageText(raw, maxLen = 240) {
  const str = String(raw ?? '').trim();
  if (!str) return '';
  let cleaned = '';
  let prevSpace = false;
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    const isWs = code <= 0x20 || code === 0x7f;
    if (isWs) {
      if (!prevSpace && cleaned.length > 0) {
        cleaned += ' ';
        prevSpace = true;
      }
    } else {
      cleaned += str[i];
      prevSpace = false;
    }
    if (cleaned.length > maxLen + 8) break;
  }
  const trimmed = cleaned.trim();
  if (trimmed.length <= maxLen) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxLen - 3)).trimEnd()}...`;
}

function stripOuterQuotesAndBackticks(raw) {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) <= 0x20) start += 1;
  while (end > start && raw.charCodeAt(end - 1) <= 0x20) end -= 1;

  for (let pass = 0; pass < 2 && end - start >= 2; pass += 1) {
    const first = raw[start];
    const last = raw[end - 1];
    if (
      (first === '`' && last === '`') ||
      (first === '"' && last === '"') ||
      (first === "'" && last === "'")
    ) {
      start += 1;
      end -= 1;
      while (start < end && raw.charCodeAt(start) <= 0x20) start += 1;
      while (end > start && raw.charCodeAt(end - 1) <= 0x20) end -= 1;
    } else {
      break;
    }
  }
  return start < end ? raw.slice(start, end) : '';
}

function isTemplatePlaceholder(val) {
  if (typeof val !== 'string') return true;
  const trimmed = val.trim();
  return trimmed.length >= 2 && trimmed[0] === '<' && trimmed[trimmed.length - 1] === '>';
}

function toPosixSlashes(str) {
  if (!str.includes('\\')) return str;
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    out += str[i] === '\\' ? '/' : str[i];
  }
  return out;
}

function stripMacPrivateAlias(posixPath) {
  if (posixPath === '/private/var') return '/var';
  if (posixPath.startsWith('/private/var/')) return `/var/${posixPath.slice(13)}`;
  if (posixPath === '/private/tmp') return '/tmp';
  if (posixPath.startsWith('/private/tmp/')) return `/tmp/${posixPath.slice(13)}`;
  return posixPath;
}

/**
 * Normalize a raw relative (or `cwd`-prefixed) path into a clean POSIX repo-relative
 * path (`a/b/c.py`), returning `null` on traversal (`..`), absolute paths outside `cwd`,
 * control bytes, or generic placeholders.
 */
function normalizeRepoRelPath(rawPath, cwd = null) {
  if (typeof rawPath !== 'string') return null;
  let s = stripOuterQuotesAndBackticks(rawPath);
  if (!s || hasControlChars(s) || isTemplatePlaceholder(s)) return null;

  // Strip Neckbeard `->sink1,sink2` suffix when present
  const arrowIdx = s.indexOf('->');
  if (arrowIdx !== -1) {
    s = s.slice(0, arrowIdx).trim();
  }
  if (!s) return null;

  // Strip `file://` URI prefix if present
  const lowerHead = s.slice(0, 17).toLowerCase();
  if (lowerHead.startsWith('file://localhost/')) {
    s = s.slice(16);
  } else if (lowerHead.startsWith('file:///')) {
    s = s.slice(7);
  } else if (lowerHead.startsWith('file://')) {
    s = s.slice(7);
  }

  s = toPosixSlashes(s);
  if (s.length >= 3 && s[0] === '/' && isAsciiAlpha(s.charCodeAt(1)) && s[2] === ':') {
    s = s.slice(1);
  }

  const isWinAbs = s.length >= 2 && isAsciiAlpha(s.charCodeAt(0)) && s[1] === ':' && (s.length === 2 || s[2] === '/');
  const isPosixAbs = s.startsWith('/');
  if (isWinAbs || isPosixAbs) {
    if (typeof cwd !== 'string' || !cwd.trim()) return null;
    let normCwd = toPosixSlashes(path.resolve(cwd));
    while (normCwd.length > 1 && normCwd.endsWith('/')) normCwd = normCwd.slice(0, -1);

    // Resolve segments of `s` cleanly before prefix comparison, rejecting root `..` escapes
    const prefixLen = isWinAbs ? 2 : 0;
    const drive = isWinAbs ? s.slice(0, 2) : '';
    const absSegs = [];
    for (const part of s.slice(prefixLen).split('/')) {
      if (!part || part === '.') continue;
      if (part === '..') {
        if (absSegs.length === 0) return null;
        absSegs.pop();
      } else {
        absSegs.push(part);
      }
    }
    const cleanAbs = isWinAbs ? `${drive}/${absSegs.join('/')}` : `/${absSegs.join('/')}`;
    if (isWinAbs || process.platform === 'win32') {
      const aLower = cleanAbs.toLowerCase();
      const cLower = normCwd.toLowerCase();
      if (aLower === cLower) return null;
      if (aLower.startsWith(`${cLower}/`)) {
        s = cleanAbs.slice(normCwd.length + 1);
      } else {
        return null;
      }
    } else {
      const aAlias = stripMacPrivateAlias(cleanAbs);
      const cAlias = stripMacPrivateAlias(normCwd);
      if (cleanAbs.startsWith(`${normCwd}/`)) {
        s = cleanAbs.slice(normCwd.length + 1);
      } else if (aAlias.startsWith(`${cAlias}/`)) {
        s = aAlias.slice(cAlias.length + 1);
      } else {
        return null;
      }
    }
  }

  const segments = [];
  for (const part of s.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  if (segments.length === 0) return null;
  const joined = segments.join('/');
  if (GENERIC_PLACEHOLDERS.has(joined.toLowerCase())) return null;
  return joined;
}

function trimTrailingCharsInSet(str, charSet) {
  let end = str.length;
  while (end > 0 && charSet.has(str[end - 1])) {
    end -= 1;
  }
  return end === str.length ? str : str.slice(0, end);
}

const TRAILING_PUNCT_STOP = new Set(['.', '!', ';']);
const TRAILING_TOKEN_PUNCT = new Set([',', ';', '.']);

function stripLineWordPrefix(str) {
  const s = str.trim();
  const lower = s.toLowerCase();
  let idx = 0;
  if (lower.startsWith('lines')) idx = 5;
  else if (lower.startsWith('line')) idx = 4;
  else return s;
  if (idx < s.length && s[idx] === ':') idx += 1;
  while (idx < s.length && (s[idx] === ' ' || s[idx] === '\t')) idx += 1;
  return s.slice(idx);
}

/**
 * Normalize a coverage entry path token: converts relative or `cwd`-contained paths to
 * clean repo-relative form via `normalizeRepoRelPath`, while preserving cleaned POSIX
 * workspace-absolute paths (e.g. `<home>/<user>/proj/backend/app.py`) when `cwd` is absent
 * or from another host so `computeCoverageSummary` can suffix-match them against `inventory`.
 */
function normalizeCoverageFileToken(rawPath, cwd = null) {
  const direct = normalizeRepoRelPath(rawPath, cwd);
  if (direct) return direct;
  if (typeof rawPath !== 'string') return null;

  let s = stripOuterQuotesAndBackticks(rawPath);
  if (!s || hasControlChars(s) || isTemplatePlaceholder(s)) return null;
  const arrowIdx = s.indexOf('->');
  if (arrowIdx !== -1) s = s.slice(0, arrowIdx).trim();
  if (!s) return null;

  const lowerHead = s.slice(0, 17).toLowerCase();
  if (lowerHead.startsWith('file://localhost/')) s = s.slice(16);
  else if (lowerHead.startsWith('file:///')) s = s.slice(7);
  else if (lowerHead.startsWith('file://')) s = s.slice(7);

  s = toPosixSlashes(s);
  if (s.length >= 3 && s[0] === '/' && isAsciiAlpha(s.charCodeAt(1)) && s[2] === ':') {
    s = s.slice(1);
  }

  const isWinAbs = s.length >= 2 && isAsciiAlpha(s.charCodeAt(0)) && s[1] === ':' && (s.length === 2 || s[2] === '/');
  const isPosixAbs = s.startsWith('/');
  if (!isWinAbs && !isPosixAbs) return null;

  const drive = isWinAbs ? s.slice(0, 2) : '';
  const rest = isWinAbs ? s.slice(2) : s.slice(1);
  if (typeof cwd === 'string' && cwd.trim()) {
    let normCwd = toPosixSlashes(path.resolve(cwd));
    while (normCwd.length > 1 && normCwd.endsWith('/')) normCwd = normCwd.slice(0, -1);
    const rawCandidate = isWinAbs ? s.toLowerCase() : stripMacPrivateAlias(s);
    const cmpCwd = isWinAbs ? normCwd.toLowerCase() : stripMacPrivateAlias(normCwd);
    if (rawCandidate === cmpCwd || rawCandidate.startsWith(`${cmpCwd}/`)) {
      // Started inside `cwd` before `..` normalization, yet `normalizeRepoRelPath` rejected it -> escaped `cwd`
      return null;
    }
  }
  const segs = [];
  for (const part of rest.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (segs.length === 0) return null;
      segs.pop();
    } else {
      segs.push(part);
    }
  }
  if (segs.length === 0) return null;
  return isWinAbs ? `${drive}/${segs.join('/')}` : `/${segs.join('/')}`;
}

function readPositiveIntAnchor(str, startIdx) {
  let idx = startIdx;
  if (idx < str.length && (str[idx] === 'L' || str[idx] === 'l')) {
    idx += 1;
  }
  const digitStart = idx;
  while (idx < str.length && isAsciiDigit(str.charCodeAt(idx))) {
    idx += 1;
  }
  const digitLen = idx - digitStart;
  if (digitLen < 1 || digitLen > 9) return null;
  const value = Math.max(1, Number(str.slice(digitStart, idx)));
  if (idx < str.length && (str[idx] === 'C' || str[idx] === 'c')) {
    let colIdx = idx + 1;
    while (colIdx < str.length && isAsciiDigit(str.charCodeAt(colIdx))) colIdx += 1;
    if (colIdx === idx + 1 || colIdx - (idx + 1) > 6) return null;
    idx = colIdx;
  }
  return { value, nextIdx: idx };
}

function parseSingleLineRangeToken(rawToken) {
  if (typeof rawToken !== 'string') return null;
  const tok = rawToken.trim();
  if (!tok || tok.length > 36) return null;

  const first = readPositiveIntAnchor(tok, 0);
  if (!first) return null;
  let i = first.nextIdx;
  while (i < tok.length && (tok[i] === ' ' || tok[i] === '\t')) i += 1;
  if (i === tok.length) {
    return { lineStart: first.value, lineEnd: first.value };
  }
  if (tok[i] === '-' || tok[i] === '\u2013' || tok[i] === '\u2014') {
    i += 1;
  } else if (tok[i] === '.' && tok[i + 1] === '.') {
    i += 2;
  } else {
    return null;
  }
  while (i < tok.length && (tok[i] === ' ' || tok[i] === '\t')) i += 1;
  const second = readPositiveIntAnchor(tok, i);
  if (!second || second.nextIdx !== tok.length) return null;
  if (second.value < first.value) {
    return { lineStart: first.value, lineEnd: second.value, inverted: true };
  }
  return {
    lineStart: first.value,
    lineEnd: second.value,
  };
}

/**
 * Split optional trailing `:start-end`, `:line`, `#Lstart-Lend`, or ` (lines start-end)`
 * from a file path token in bounded O(1) tail time without regexes.
 */
function splitFileAndLineRange(rawInput) {
  const s = stripOuterQuotesAndBackticks(typeof rawInput === 'string' ? rawInput : '');
  if (!s) return { filePart: '', lineStart: null, lineEnd: null };

  // Parenthesized `(lines 1-600)` / `(line 42)`
  if (s[s.length - 1] === ')') {
    const minOpen = Math.max(1, s.length - 48);
    let openIdx = -1;
    for (let i = s.length - 2; i >= minOpen; i -= 1) {
      if (s[i] === '(') {
        openIdx = i;
        break;
      }
    }
    if (openIdx >= 1) {
      let inner = s.slice(openIdx + 1, -1).trim();
      const lower = inner.toLowerCase();
      if (lower.startsWith('lines') && inner.length > 5 && (inner[5] === ' ' || inner[5] === '\t' || inner[5] === ':')) {
        inner = inner.slice(5).trim();
        if (inner.startsWith(':')) inner = inner.slice(1).trim();
      } else if (lower.startsWith('line') && inner.length > 4 && (inner[4] === ' ' || inner[4] === '\t' || inner[4] === ':')) {
        inner = inner.slice(4).trim();
        if (inner.startsWith(':')) inner = inner.slice(1).trim();
      }
      const parsed = parseSingleLineRangeToken(inner);
      if (parsed) {
        const filePart = s.slice(0, openIdx).trimEnd();
        if (filePart) {
          if (parsed.inverted) return { filePart, lineStart: null, lineEnd: null, invalidRange: true };
          return { filePart, lineStart: parsed.lineStart, lineEnd: parsed.lineEnd };
        }
      }
    }
  }

  // Hash `#L1-L600` or `#1-600`
  const minHash = Math.max(1, s.length - 36);
  for (let i = s.length - 1; i >= minHash; i -= 1) {
    if (s[i] === '#') {
      const parsed = parseSingleLineRangeToken(s.slice(i + 1));
      if (parsed) {
        const filePart = s.slice(0, i).trimEnd();
        if (filePart) {
          if (parsed.inverted) return { filePart, lineStart: null, lineEnd: null, invalidRange: true };
          return { filePart, lineStart: parsed.lineStart, lineEnd: parsed.lineEnd };
        }
      }
      break;
    }
  }

  // Colon `:1-600`, `:42`, `:42:10`
  const minColon = Math.max(1, s.length - 36);
  let lastColon = -1;
  for (let i = s.length - 1; i >= minColon; i -= 1) {
    if (s[i] === ':') {
      lastColon = i;
      break;
    }
  }
  const isDriveColon = (idx) => idx === 1 && s.length >= 2 && isAsciiAlpha(s.charCodeAt(0));
  if (lastColon >= 1 && !isDriveColon(lastColon)) {
    const tail = s.slice(lastColon + 1).trim();
    const minPrev = Math.max(1, lastColon - 16);
    let prevColon = -1;
    for (let i = lastColon - 1; i >= minPrev; i -= 1) {
      if (s[i] === ':') {
        prevColon = i;
        break;
      }
    }
    if (prevColon >= 1 && !isDriveColon(prevColon)) {
      const mid = s.slice(prevColon + 1, lastColon).trim();
      const midSingle =
        mid.length > 0 &&
        !mid.includes('-') &&
        !mid.includes('.') &&
        !mid.includes('\u2013') &&
        !mid.includes('\u2014')
          ? parseSingleLineRangeToken(mid)
          : null;
      const colSingle =
        tail.length > 0 && tail[0] !== 'L' && tail[0] !== 'l'
          ? parseSingleLineRangeToken(tail)
          : null;
      if (midSingle && colSingle && colSingle.lineStart === colSingle.lineEnd) {
        const filePart = s.slice(0, prevColon).trimEnd();
        if (filePart) return { filePart, lineStart: midSingle.lineStart, lineEnd: midSingle.lineEnd };
      }
    }
    const parsed = parseSingleLineRangeToken(tail);
    if (parsed) {
      const filePart = s.slice(0, lastColon).trimEnd();
      if (filePart) {
        if (parsed.inverted) return { filePart, lineStart: null, lineEnd: null, invalidRange: true };
        return { filePart, lineStart: parsed.lineStart, lineEnd: parsed.lineEnd };
      }
    }
  }

  return { filePart: s, lineStart: null, lineEnd: null };
}

function isBinaryFilePath(relPath) {
  const lower = String(relPath || '').toLowerCase();
  const base = path.posix.basename(lower);
  if (AUDIT_SKIP_FILENAMES.has(base)) return true;
  const ext = path.posix.extname(base);
  if (ext && BINARY_EXTENSIONS.has(ext)) return true;
  return false;
}

function countTextLines(content) {
  if (!content || content.length === 0) return 0;
  let lfCount = 0;
  let crCount = 0;
  for (let i = 0; i < content.length; i += 1) {
    const code = content.charCodeAt(i);
    if (code === 10) lfCount += 1;
    else if (code === 13) crCount += 1;
  }
  if (lfCount > 0) {
    return content.charCodeAt(content.length - 1) === 10 ? lfCount : lfCount + 1;
  }
  if (crCount > 0) {
    return content.charCodeAt(content.length - 1) === 13 ? crCount : crCount + 1;
  }
  return 1;
}

/**
 * Sample up to `SAMPLE_PROBE_BYTES` with `O_NOFOLLOW` when a single file exceeds
 * `maxFileBytes` or the cumulative read budget is reached, rejecting symlinks and
 * binary NUL bytes while estimating line count linearly.
 */
function sampleOversizedRegularFile(fullPath, resolvedCwd) {
  assertNoAncestorSymlinks(fullPath, 'audit target file', resolvedCwd);
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(fullPath, openFlags);
  try {
    const fdSt = fs.fstatSync(fd);
    if (!fdSt.isFile()) return null;
    const totalBytes = fdSt.size;
    if (totalBytes === 0) return { bytes: 0, lines: 0 };
    const probeSize = Math.min(SAMPLE_PROBE_BYTES, totalBytes);
    const buf = Buffer.allocUnsafe(probeSize);
    const bytesRead = fs.readSync(fd, buf, 0, probeSize, 0);
    if (bytesRead <= 0) return { bytes: totalBytes, lines: 0 };
    let lfCount = 0;
    for (let i = 0; i < bytesRead; i += 1) {
      if (buf[i] === 0) return null; // Binary file
      if (buf[i] === 10) lfCount += 1;
    }
    if (bytesRead >= totalBytes) {
      const endsLf = buf[bytesRead - 1] === 10;
      return { bytes: totalBytes, lines: lfCount > 0 ? (endsLf ? lfCount : lfCount + 1) : 1 };
    }
    const estimatedLines = lfCount > 0
      ? Math.max(1, Math.round((totalBytes / bytesRead) * lfCount))
      : 1;
    return { bytes: totalBytes, lines: estimatedLines };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Check every path component from `resolvedCwd` down to `relToCwd` via `fs.lstatSync`
 * without following symlinks. Returns `{ stat, hasSymlink }`.
 */
function lstatContainedTargetNoFollow(resolvedCwd, relToCwd) {
  if (!relToCwd || relToCwd === '.') {
    const st = assertNotSymlinkIfExists(resolvedCwd, 'audit cwd');
    return { stat: st, hasSymlink: false };
  }
  const parts = relToCwd.split(path.sep).filter((p) => p && p !== '.');
  let cur = resolvedCwd;
  let lastStat = null;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    try {
      const st = fs.lstatSync(cur);
      if (st.isSymbolicLink()) {
        return { stat: null, hasSymlink: true };
      }
      lastStat = st;
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { stat: null, hasSymlink: false };
      }
      throw err;
    }
  }
  return { stat: lastStat, hasSymlink: false };
}

function normalizeTargetInputs(targets) {
  if (targets === undefined || targets === null) return ['.'];
  const rawList = Array.isArray(targets)
    ? targets
    : typeof targets === 'string'
      ? targets.split(',')
      : [];
  const cleaned = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const t = stripOuterQuotesAndBackticks(item);
    if (!t) continue;
    if (t.includes('\0')) {
      throw new Error('Invalid audit target path: contains null byte');
    }
    cleaned.push(t);
  }
  return cleaned.length > 0 ? cleaned : ['.'];
}

/**
 * Walk target paths under `cwd` safely (rejecting ancestor/cwd symlinks via `lib/fs-safe.js`,
 * skipping nested symlinks, build/VCS/cache directories, and binary files), capped at
 * `<= 5,000` files, returning sorted `{ relPath, bytes, lines }` inventory and `totalBytes`.
 */
function scanAuditTargetFiles(cwd, targets, { maxFiles = DEFAULT_MAX_AUDIT_FILES, maxDepth = DEFAULT_MAX_AUDIT_DEPTH } = {}) {
  const requestedCap = Number.isInteger(maxFiles) && maxFiles > 0 ? maxFiles : DEFAULT_MAX_AUDIT_FILES;
  const cap = Math.min(requestedCap, CEILING_MAX_AUDIT_FILES);
  const depthCap = Number.isInteger(maxDepth) && maxDepth > 0
    ? Math.min(maxDepth, CEILING_MAX_AUDIT_DEPTH)
    : DEFAULT_MAX_AUDIT_DEPTH;

  const emptyResult = () => ({
    files: [],
    inventory: [],
    totalFiles: 0,
    totalBytes: 0,
    totalLines: 0,
    hasWebUi: false,
    truncated: false,
    skippedSymlinks: 0,
    exclusions: { count: 0, dirs: [], binaryFiles: 0, skippedFilenames: 0, symlinks: 0 },
    maxFiles: cap,
  });

  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
    return emptyResult();
  }

  const resolvedCwd = path.resolve(cwd);
  const cwdStat = assertNoAncestorSymlinks(resolvedCwd, 'audit cwd');
  if (!cwdStat || !cwdStat.isDirectory()) {
    return emptyResult();
  }

  const targetList = normalizeTargetInputs(targets);
  const seenRelPaths = new Set();
  const files = [];
  let totalReadBudgetUsed = 0;
  let truncated = false;
  let skippedSymlinks = 0;
  const excludedDirs = new Set();
  let excludedBinaryFiles = 0;
  let excludedFilenames = 0;

  const inspectRegularFile = (fullPath, relPosix) => {
    if (seenRelPaths.has(relPosix)) return;
    if (isBinaryFilePath(relPosix)) {
      excludedBinaryFiles += 1;
      return;
    }
    if (relPosix.toLowerCase().endsWith('-remediation.md')) {
      excludedFilenames += 1;
      return;
    }
    if (files.length >= cap) {
      truncated = true;
      return;
    }

    let st;
    try {
      st = fs.lstatSync(fullPath);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) {
      skippedSymlinks += 1;
      return;
    }
    if (!st.isFile()) return;

    let bytes = 0;
    let lines = 0;
    if (
      st.size <= DEFAULT_MAX_SINGLE_FILE_READ_BYTES &&
      totalReadBudgetUsed + st.size <= DEFAULT_MAX_TOTAL_SCAN_READ_BYTES
    ) {
      const content = readRegularFileBounded(
        fullPath,
        DEFAULT_MAX_SINGLE_FILE_READ_BYTES,
        'audit target file',
        resolvedCwd
      );
      totalReadBudgetUsed += st.size;
      if (content.includes('\0')) return; // Binary file content
      bytes = Buffer.byteLength(content, 'utf8');
      lines = countTextLines(content);
    } else {
      const sampled = sampleOversizedRegularFile(fullPath, resolvedCwd);
      if (!sampled) return;
      totalReadBudgetUsed += Math.min(st.size, SAMPLE_PROBE_BYTES);
      bytes = sampled.bytes;
      lines = sampled.lines;
    }

    seenRelPaths.add(relPosix);
    files.push({ relPath: relPosix, bytes, lines });
  };

  for (const rawTarget of targetList) {
    if (files.length >= cap) {
      truncated = true;
      break;
    }

    const { filePart } = splitFileAndLineRange(rawTarget);
    const cleanTarget = filePart || rawTarget;
    const targetAbs =
      cleanTarget === '.' || cleanTarget === './'
        ? resolvedCwd
        : path.resolve(resolvedCwd, cleanTarget);
    const relNative = path.relative(resolvedCwd, targetAbs);
    if (relNative.startsWith('..') || path.isAbsolute(relNative)) {
      throw new Error(`Audit target escapes cwd (${resolvedCwd}): ${rawTarget}`);
    }

    const targetCheck = lstatContainedTargetNoFollow(resolvedCwd, relNative);
    if (targetCheck.hasSymlink) {
      skippedSymlinks += 1;
      continue;
    }
    if (!targetCheck.stat) {
      continue;
    }

    const initialRelPosix = relNative ? toPosixSlashes(relNative) : '';
    if (targetCheck.stat.isFile()) {
      if (initialRelPosix) {
        inspectRegularFile(targetAbs, initialRelPosix);
      }
      continue;
    }
    if (!targetCheck.stat.isDirectory()) {
      continue;
    }

    const visitedDirs = new Set();
    if (typeof targetCheck.stat.ino === 'number' && targetCheck.stat.ino !== 0) {
      visitedDirs.add(`${targetCheck.stat.dev}:${targetCheck.stat.ino}`);
    }

    const stack = [{ dir: targetAbs, relPrefix: initialRelPosix, depth: 0 }];
    while (stack.length > 0) {
      const { dir, relPrefix, depth } = stack.pop();
      if (depth > depthCap) continue;

      let entries;
      try {
        entries = fs.readdirSync(dir);
      } catch {
        continue;
      }
      // Push in reverse lexicographical order so LIFO pop visits files in ascending order
      entries.sort((a, b) => lexCompare(b, a));

      for (let i = 0; i < entries.length; i += 1) {
        const entryName = entries[i];
        const full = path.join(dir, entryName);
        let st;
        try {
          st = fs.lstatSync(full);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) {
          skippedSymlinks += 1;
          continue;
        }
        if (st.isDirectory()) {
          if (AUDIT_SKIP_DIRS.has(entryName)) {
            excludedDirs.add(relPrefix ? `${relPrefix}/${entryName}` : entryName);
            continue;
          }
          if (depth + 1 > depthCap) continue;
          if (typeof st.ino === 'number' && st.ino !== 0) {
            const dirId = `${st.dev}:${st.ino}`;
            if (visitedDirs.has(dirId)) continue;
            visitedDirs.add(dirId);
          }
          const nextRel = relPrefix ? `${relPrefix}/${entryName}` : entryName;
          stack.push({ dir: full, relPrefix: nextRel, depth: depth + 1 });
        } else if (st.isFile()) {
          if (AUDIT_SKIP_FILENAMES.has(entryName.toLowerCase())) {
            excludedFilenames += 1;
            continue;
          }
          const fileRel = relPrefix ? `${relPrefix}/${entryName}` : entryName;
          if (isBinaryFilePath(fileRel)) {
            excludedBinaryFiles += 1;
            continue;
          }
          if (files.length >= cap) {
            truncated = true;
            break;
          }
          inspectRegularFile(full, fileRel);
        }
      }
      if (truncated) break;
    }
  }

  files.sort((a, b) => lexCompare(a.relPath, b.relPath));
  let totalBytes = 0;
  let totalLines = 0;
  for (const f of files) {
    totalBytes += f.bytes;
    totalLines += f.lines;
  }

  return {
    files,
    inventory: files,
    totalFiles: files.length,
    totalBytes,
    totalLines,
    hasWebUi: detectHasWebUi(files),
    truncated,
    skippedSymlinks,
    exclusions: {
      count: excludedDirs.size + excludedBinaryFiles + excludedFilenames + skippedSymlinks,
      dirs: [...excludedDirs].sort(lexCompare),
      binaryFiles: excludedBinaryFiles,
      skippedFilenames: excludedFilenames,
      symlinks: skippedSymlinks,
    },
    maxFiles: cap,
  };
}

function looksLikePathKey(key) {
  if (typeof key !== 'string' || !key || key.length > 260) return false;
  if (key.includes('/')) return true;
  const dotIdx = key.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === key.length - 1) return false;
  const ext = key.slice(dotIdx + 1);
  if (ext.length < 1 || ext.length > 10) return false;
  for (let i = 0; i < ext.length; i += 1) {
    const c = ext.charCodeAt(i);
    if (!isAsciiAlpha(c) && !isAsciiDigit(c)) return false;
  }
  return true;
}

function collectTrustBoundaryStrings(value, cwd, outSet, state, depth = 0) {
  if (value === null || value === undefined) return;
  if (depth > MAX_NECKBEARD_JSON_DEPTH || state.nodes >= MAX_NECKBEARD_JSON_NODES) return;
  state.nodes += 1;

  if (typeof value === 'string') {
    const { filePart } = splitFileAndLineRange(value);
    const norm = normalizeRepoRelPath(filePart || value, cwd);
    if (norm && !isBinaryFilePath(norm)) {
      outSet.add(norm);
    }
    return;
  }

  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      if (state.nodes >= MAX_NECKBEARD_JSON_NODES) break;
      collectTrustBoundaryStrings(value[i], cwd, outSet, state, depth + 1);
    }
    return;
  }

  if (typeof value === 'object') {
    if (state.seen.has(value)) return;
    state.seen.add(value);

    let matchedExplicitFileKey = false;
    for (const fileKey of TRUST_BOUNDARY_ITEM_FILE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(value, fileKey)) {
        matchedExplicitFileKey = true;
        collectTrustBoundaryStrings(value[fileKey], cwd, outSet, state, depth + 1);
      }
    }
    if (matchedExplicitFileKey) return;

    for (const [k, v] of Object.entries(value)) {
      if (state.nodes >= MAX_NECKBEARD_JSON_NODES) break;
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      if (v === false) continue;
      if (looksLikePathKey(k)) {
        const { filePart } = splitFileAndLineRange(k);
        const normKey = normalizeRepoRelPath(filePart || k, cwd);
        if (normKey && !isBinaryFilePath(normKey)) {
          outSet.add(normKey);
        }
      }
      collectTrustBoundaryStrings(v, cwd, outSet, state, depth + 1);
    }
  }
}

/**
 * Safely read `<cwd>/.neckbeard.json` (`<= 512 KiB`, non-symlink via `lib/fs-safe.js`)
 * if present and extract deduplicated repo-relative trust-boundary / high-risk source
 * file paths across `trust_boundaries`, `trustBoundaries`, `boundaries` (including
 * Neckbeard `file->sink` tags), `critical_files`, `entry_points`, and `high_risk_files`.
 */
function loadTrustBoundaryFiles(cwd, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
    return [];
  }

  const maxBytes =
    Number.isInteger(opts.maxBytes) && opts.maxBytes > 0
      ? Math.min(opts.maxBytes, DEFAULT_MAX_NECKBEARD_JSON_BYTES)
      : DEFAULT_MAX_NECKBEARD_JSON_BYTES;

  const resolvedCwd = path.resolve(cwd);
  const cwdStat = assertNoAncestorSymlinks(resolvedCwd, 'audit cwd');
  if (!cwdStat || !cwdStat.isDirectory()) {
    return [];
  }

  const neckbeardPath = path.join(resolvedCwd, '.neckbeard.json');
  assertNoAncestorSymlinks(neckbeardPath, '.neckbeard.json', resolvedCwd);
  const nbStat = assertNotSymlinkIfExists(neckbeardPath, '.neckbeard.json');
  if (!nbStat) {
    return [];
  }

  const rawJson = readRegularFileBounded(neckbeardPath, maxBytes, '.neckbeard.json', resolvedCwd);
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`Invalid .neckbeard.json: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid .neckbeard.json: root must be a JSON object');
  }

  const extracted = new Set();
  const walkState = { nodes: 0, seen: new WeakSet() };

  const inspectContainer = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    for (const key of TRUST_BOUNDARY_TOP_KEYS) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        collectTrustBoundaryStrings(obj[key], resolvedCwd, extracted, walkState, 0);
      }
    }
  };

  inspectContainer(parsed);
  for (const containerKey of TRUST_BOUNDARY_CONTAINER_KEYS) {
    if (Object.prototype.hasOwnProperty.call(parsed, containerKey)) {
      inspectContainer(parsed[containerKey]);
    }
  }

  let results = [...extracted];
  if (opts.targets !== undefined && opts.targets !== null) {
    const rawTargets = normalizeTargetInputs(opts.targets);
    const scopedPrefixes = [];
    let hasRootTarget = false;
    for (const t of rawTargets) {
      if (t === '.' || t === './') {
        hasRootTarget = true;
        break;
      }
      const normT = normalizeRepoRelPath(t, resolvedCwd);
      if (normT) scopedPrefixes.push(normT);
    }
    if (!hasRootTarget && scopedPrefixes.length > 0) {
      results = results.filter((rel) =>
        scopedPrefixes.some((tp) => rel === tp || rel.startsWith(`${tp}/`))
      );
    }
  }

  return results;
}

function normalizeInventoryInput(inventoryInput, cwd = null) {
  let rawList = [];
  if (Array.isArray(inventoryInput)) {
    rawList = inventoryInput;
  } else if (inventoryInput && typeof inventoryInput === 'object') {
    if (Array.isArray(inventoryInput.files)) {
      rawList = inventoryInput.files;
    } else if (Array.isArray(inventoryInput.inventory)) {
      rawList = inventoryInput.inventory;
    }
  }

  const byPath = new Map();
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const rawRel = typeof item.relPath === 'string' ? item.relPath : item.path;
    const relPath = normalizeRepoRelPath(rawRel, cwd);
    if (!relPath) continue;
    const bytes = Math.max(0, Math.floor(Number(item.bytes) || 0));
    const lines = Math.max(0, Math.floor(Number(item.lines) || 0));
    if (!byPath.has(relPath)) {
      byPath.set(relPath, { relPath, bytes, lines });
    }
  }

  const files = [...byPath.values()].sort((a, b) => lexCompare(a.relPath, b.relPath));
  return files;
}

function normalizeTrustBoundaryInput(trustBoundaryInput, cwd = null) {
  let rawList = [];
  if (Array.isArray(trustBoundaryInput)) {
    rawList = trustBoundaryInput;
  } else if (trustBoundaryInput instanceof Set) {
    rawList = [...trustBoundaryInput];
  } else if (trustBoundaryInput && typeof trustBoundaryInput === 'object') {
    if (Array.isArray(trustBoundaryInput.trustBoundaryFiles)) {
      rawList = trustBoundaryInput.trustBoundaryFiles;
    } else if (Array.isArray(trustBoundaryInput.files)) {
      rawList = trustBoundaryInput.files;
    }
  }

  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const { filePart } = splitFileAndLineRange(item);
    const norm = normalizeRepoRelPath(filePart || item, cwd);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
    }
  }
  return out;
}

function buildSuffixLookup(relPaths) {
  const exact = new Set();
  const suffixToPath = new Map();

  const register = (key, target) => {
    if (!suffixToPath.has(key)) {
      suffixToPath.set(key, target);
    } else if (suffixToPath.get(key) !== target) {
      suffixToPath.set(key, null); // Ambiguous across multiple files
    }
  };

  for (const relPath of relPaths) {
    exact.add(relPath);
    register(relPath, relPath);
    let count = 0;
    let searchFrom = relPath.length - 1;
    while (searchFrom > 0 && count < MAX_PATH_SUFFIX_SEGMENTS) {
      const slashIdx = relPath.lastIndexOf('/', searchFrom);
      if (slashIdx <= 0) break;
      const suffix = relPath.slice(slashIdx + 1);
      if (suffix) {
        register(suffix, relPath);
        count += 1;
      }
      searchFrom = slashIdx - 1;
    }
  }

  return { exact, suffixToPath };
}

function resolvePathAgainstLookup(rawFile, lookup, cwd = null) {
  let norm = normalizeRepoRelPath(rawFile, cwd);
  if (!norm) {
    const absTok = normalizeCoverageFileToken(rawFile, cwd);
    if (!absTok) return null;
    if (!lookup || lookup.exact.size === 0) {
      // Strip leading `/` or drive prefix only for workspace roots (`<home>/<user>/<repo>/...`)
      const noDrive = absTok.startsWith('/') ? absTok.slice(1) : absTok.slice(3);
      const segs = noDrive.split('/').filter(Boolean);
      if (segs.length >= 4 && (segs[0].toLowerCase() === 'users' || segs[0].toLowerCase() === 'home')) {
        return segs.slice(3).join('/');
      }
      if (segs.length >= 3 && (segs[0].toLowerCase() === 'workspaces' || segs[0].toLowerCase() === 'workspace')) {
        return segs.slice(2).join('/');
      }
      return null;
    }
    norm = absTok.startsWith('/') ? absTok.slice(1) : absTok.slice(3);
  }
  if (!lookup || lookup.exact.size === 0) return norm;
  if (lookup.exact.has(norm)) return norm;

  const suffixMatch = lookup.suffixToPath.get(norm);
  if (typeof suffixMatch === 'string' && suffixMatch.length > 0) {
    return suffixMatch;
  }

  // Handle workspace path prefixes (e.g. `<home>/<user>/proj/dashboard/app.py` -> `dashboard/app.py`)
  // when suffix maps unambiguously to a single file in `lookup`.
  let pos = 0;
  let attempts = 0;
  while (attempts < MAX_PATH_SUFFIX_SEGMENTS) {
    const slashIdx = norm.indexOf('/', pos);
    if (slashIdx === -1) break;
    const sub = norm.slice(slashIdx + 1);
    if (lookup.exact.has(sub)) return sub;
    const subMatch = lookup.suffixToPath.get(sub);
    if (typeof subMatch === 'string' && subMatch.length > 0) {
      return subMatch;
    }
    pos = slashIdx + 1;
    attempts += 1;
  }

  return lookup.exact.has(norm) ? norm : normalizeRepoRelPath(rawFile, cwd);
}

/**
 * Match normalized trust-boundary paths against `inventoryFiles` (supporting exact match,
 * directory-prefix boundary match, and unambiguous suffix resolution).
 */
function resolveTrustBoundariesForInventory(inventoryFiles, trustBoundaries) {
  const relPaths = inventoryFiles.map((f) => f.relPath);
  const lookup = buildSuffixLookup(relPaths);
  const matchedInventoryPaths = new Set();
  const canonicalTrustBoundaries = [];
  const seenCanonical = new Set();

  const addCanonical = (p) => {
    if (!seenCanonical.has(p)) {
      seenCanonical.add(p);
      canonicalTrustBoundaries.push(p);
    }
  };

  for (const tb of trustBoundaries) {
    if (lookup.exact.has(tb)) {
      matchedInventoryPaths.add(tb);
      addCanonical(tb);
      continue;
    }

    // Directory prefix match (e.g. `src/auth` marks all `src/auth/*` files)
    const prefixHits = relPaths.filter((p) => p.startsWith(`${tb}/`));
    if (prefixHits.length > 0) {
      for (const hit of prefixHits) {
        matchedInventoryPaths.add(hit);
        addCanonical(hit);
      }
      continue;
    }

    // Unambiguous suffix match (e.g. `backend/app.py` -> `dashboard/backend/app.py`)
    const suffixHit = lookup.suffixToPath.get(tb);
    if (typeof suffixHit === 'string' && suffixHit.length > 0) {
      matchedInventoryPaths.add(suffixHit);
      addCanonical(suffixHit);
      continue;
    }

    addCanonical(tb);
  }

  return {
    matchedInventoryPaths,
    canonicalTrustBoundaries,
    lookup,
  };
}

function splitLargeFileIntoUnits(file, chunkTargetBytes, isTrustBoundary, priorityRank) {
  const { relPath, bytes, lines } = file;
  const effectiveLines = Math.max(1, lines);

  if (bytes <= chunkTargetBytes || lines <= 1) {
    return [
      {
        relPath,
        bytes,
        lines,
        totalFileBytes: bytes,
        totalFileLines: lines,
        lineStart: lines > 0 ? 1 : null,
        lineEnd: lines > 0 ? lines : null,
        linesSpec: 'all',
        isSplit: false,
        chunkIndex: 1,
        chunkCount: 1,
        trustBoundary: isTrustBoundary,
        requiredFullRead: isTrustBoundary,
        priorityRank,
        target: relPath,
      },
    ];
  }

  const chunkCount = Math.min(effectiveLines, Math.max(2, Math.ceil(bytes / chunkTargetBytes)));
  const units = [];
  for (let k = 0; k < chunkCount; k += 1) {
    const lineStart = Math.floor((k * effectiveLines) / chunkCount) + 1;
    const lineEnd = Math.floor(((k + 1) * effectiveLines) / chunkCount);
    const byteStart = Math.floor((k * bytes) / chunkCount);
    const byteEnd = Math.floor(((k + 1) * bytes) / chunkCount);
    const chunkLines = Math.max(1, lineEnd - lineStart + 1);
    const chunkBytes = Math.max(0, byteEnd - byteStart);
    const linesSpec = `${lineStart}-${lineEnd}`;
    units.push({
      relPath,
      bytes: chunkBytes,
      lines: chunkLines,
      totalFileBytes: bytes,
      totalFileLines: lines,
      lineStart,
      lineEnd,
      linesSpec,
      isSplit: true,
      chunkIndex: k + 1,
      chunkCount,
      trustBoundary: isTrustBoundary,
      requiredFullRead: isTrustBoundary,
      priorityRank,
      target: `${relPath}:${linesSpec}`,
    });
  }
  return units;
}

function createShardFromUnits(units, index, totalShardsHint) {
  const padWidth = Math.max(2, String(Math.max(1, totalShardsHint)).length);
  const id = `shard-${String(index + 1).padStart(padWidth, '0')}`;
  const targets = units.map((u) => u.target);
  const single = units.length === 1 ? units[0] : null;
  let bytes = 0;
  let lines = 0;
  let trustBoundary = false;
  let requiredFullRead = false;

  for (const u of units) {
    bytes += u.bytes;
    lines += u.lines;
    if (u.trustBoundary) trustBoundary = true;
    if (u.requiredFullRead) requiredFullRead = true;
  }

  return {
    id,
    index,
    target: single ? single.target : targets.join(', '),
    targets,
    relPath: single ? single.relPath : null,
    lineStart: single ? single.lineStart : null,
    lineEnd: single ? single.lineEnd : null,
    linesSpec: single ? single.linesSpec : 'all',
    isSplit: Boolean(single && single.isSplit),
    chunkIndex: single ? single.chunkIndex : 1,
    chunkCount: single ? single.chunkCount : 1,
    bytes,
    lines,
    trustBoundary,
    requiredFullRead,
    files: units.map((u) => ({
      relPath: u.relPath,
      bytes: u.bytes,
      lines: u.lines,
      totalFileBytes: u.totalFileBytes,
      totalFileLines: u.totalFileLines,
      lineStart: u.lineStart,
      lineEnd: u.lineEnd,
      linesSpec: u.linesSpec,
      isSplit: u.isSplit,
      chunkIndex: u.chunkIndex,
      chunkCount: u.chunkCount,
      trustBoundary: u.trustBoundary,
      requiredFullRead: u.requiredFullRead,
      target: u.target,
    })),
    assignedWorkerIndex: 0,
    assignedWorker: null,
  };
}

/**
 * Deterministically split mega-files (`> largeFileSplitBytes`) into balanced line-range
 * chunks, mark every trust-boundary shard `requiredFullRead: true`, pack small non-boundary
 * whole files up to `maxShardBytes`, and assign shards across `workerCount` workers in
 * size-balanced LPT order with trust-boundary priority and anti-same-file collision.
 *
 * Returns a `Shard[]` array (also exposing non-enumerable `{ shards, workerAssignments,
 * totalFiles, totalBytes, trustBoundaryFiles }` for destructuring convenience).
 */
function buildCoverageShards(
  inventory,
  trustBoundaryFiles = [],
  {
    maxShardBytes = DEFAULT_MAX_SHARD_BYTES,
    largeFileSplitBytes = DEFAULT_LARGE_FILE_SPLIT_BYTES,
    workerCount = 1,
    workers = null,
    cwd = null,
  } = {}
) {
  const safeMaxShardBytes =
    Number.isFinite(maxShardBytes) && maxShardBytes > 0
      ? Math.max(512, Math.floor(maxShardBytes))
      : DEFAULT_MAX_SHARD_BYTES;
  const safeLargeFileSplitBytes =
    Number.isFinite(largeFileSplitBytes) && largeFileSplitBytes > 0
      ? Math.max(512, Math.floor(largeFileSplitBytes))
      : DEFAULT_LARGE_FILE_SPLIT_BYTES;
  const chunkTargetBytes = Math.min(safeLargeFileSplitBytes, safeMaxShardBytes);

  const workerNames = Array.isArray(workers) && workers.length > 0
    ? workers.map((w) => String(w || '').trim()).filter(Boolean)
    : null;
  const safeWorkerCount = workerNames && workerNames.length > 0
    ? workerNames.length
    : Number.isInteger(workerCount) && workerCount > 0
      ? workerCount
      : 1;

  const files = normalizeInventoryInput(inventory, cwd);
  const normTrustBoundaries = normalizeTrustBoundaryInput(trustBoundaryFiles, cwd);
  const { matchedInventoryPaths, canonicalTrustBoundaries } = resolveTrustBoundariesForInventory(
    files,
    normTrustBoundaries
  );

  const priorityRankByPath = new Map();
  canonicalTrustBoundaries.forEach((p, idx) => {
    if (!priorityRankByPath.has(p)) priorityRankByPath.set(p, idx);
  });

  const dedicatedUnitGroups = [];
  const smallNonBoundaryUnits = [];

  for (const file of files) {
    const isTb = matchedInventoryPaths.has(file.relPath);
    const rank = priorityRankByPath.has(file.relPath) ? priorityRankByPath.get(file.relPath) : 999999;
    const units = splitLargeFileIntoUnits(file, chunkTargetBytes, isTb, rank);
    if (isTb || units.length > 1) {
      for (const u of units) {
        dedicatedUnitGroups.push([u]);
      }
    } else {
      smallNonBoundaryUnits.push(units[0]);
    }
  }

  // Pack small whole non-boundary files into size-bounded shards (`<= safeMaxShardBytes`),
  // spreading across available workers when `safeWorkerCount > 1`.
  if (smallNonBoundaryUnits.length > 0) {
    let totalSmallBytes = 0;
    for (const u of smallNonBoundaryUnits) totalSmallBytes += u.bytes;
    const packCap =
      safeWorkerCount > 1
        ? Math.min(safeMaxShardBytes, Math.max(1, Math.ceil(totalSmallBytes / safeWorkerCount)))
        : safeMaxShardBytes;

    // First-Fit Decreasing (FFD) bin packing keeps each packed shard <= safeMaxShardBytes
    const sortedSmall = [...smallNonBoundaryUnits].sort(
      (a, b) => b.bytes - a.bytes || lexCompare(a.relPath, b.relPath)
    );
    const bins = [];
    for (const unit of sortedSmall) {
      let placed = false;
      for (let i = 0; i < bins.length; i += 1) {
        if (
          bins[i].bytes + unit.bytes <= packCap &&
          bins[i].bytes + unit.bytes <= safeMaxShardBytes
        ) {
          bins[i].units.push(unit);
          bins[i].bytes += unit.bytes;
          placed = true;
          break;
        }
      }
      if (!placed) {
        bins.push({ units: [unit], bytes: unit.bytes });
      }
    }

    for (const bin of bins) {
      bin.units.sort((a, b) => lexCompare(a.relPath, b.relPath));
      dedicatedUnitGroups.push(bin.units);
    }
  }

  // Sort unit groups: trust-boundary (`requiredFullRead: true`) FIRST, keeping split chunks
  // of the same file contiguous in ascending `chunkIndex` order (`1-600`, `601-1200`, ...),
  // ordered across distinct files by shard byte weight descending then priority/target ascending.
  const groupSortWeight = (group) => {
    if (group.length === 1 && group[0].isSplit && group[0].chunkCount > 1) {
      return Math.floor(group[0].totalFileBytes / group[0].chunkCount);
    }
    return group.reduce((s, u) => s + u.bytes, 0);
  };

  dedicatedUnitGroups.sort((groupA, groupB) => {
    const tbA = groupA.some((u) => u.requiredFullRead) ? 0 : 1;
    const tbB = groupB.some((u) => u.requiredFullRead) ? 0 : 1;
    if (tbA !== tbB) return tbA - tbB;

    if (
      groupA.length === 1 &&
      groupB.length === 1 &&
      groupA[0].relPath === groupB[0].relPath
    ) {
      return groupA[0].chunkIndex - groupB[0].chunkIndex;
    }

    const weightA = groupSortWeight(groupA);
    const weightB = groupSortWeight(groupB);
    if (weightB !== weightA) return weightB - weightA;

    const rankA = Math.min(...groupA.map((u) => u.priorityRank));
    const rankB = Math.min(...groupB.map((u) => u.priorityRank));
    if (rankA !== rankB) return rankA - rankB;

    return lexCompare(groupA[0].relPath, groupB[0].relPath) || (groupA[0].chunkIndex - groupB[0].chunkIndex);
  });

  const shards = dedicatedUnitGroups.map((units, idx) =>
    createShardFromUnits(units, idx, dedicatedUnitGroups.length)
  );

  // Assign shards across workers in deterministic size-balanced LPT order, keeping split
  // chunks of the same large file on distinct workers whenever workerCount permits.
  const workerState = Array.from({ length: safeWorkerCount }, (_, idx) => ({
    workerIndex: idx,
    workerId: workerNames ? workerNames[idx] : `worker-${idx + 1}`,
    totalBytes: 0,
    totalLines: 0,
    trustBoundaryBytes: 0,
    shardIds: [],
    targets: [],
    requiredFullReadTargets: [],
    relPathsSet: new Set(),
  }));

  for (const shard of shards) {
    const shardPaths = shard.files.map((f) => f.relPath);
    const nonColliding = workerState.filter(
      (ws) => !shardPaths.some((p) => ws.relPathsSet.has(p))
    );
    const pool = nonColliding.length > 0 ? nonColliding : workerState;

    pool.sort((a, b) => {
      if (shard.requiredFullRead && a.trustBoundaryBytes !== b.trustBoundaryBytes) {
        return a.trustBoundaryBytes - b.trustBoundaryBytes;
      }
      if (a.totalBytes !== b.totalBytes) return a.totalBytes - b.totalBytes;
      if (a.shardIds.length !== b.shardIds.length) return a.shardIds.length - b.shardIds.length;
      return a.workerIndex - b.workerIndex;
    });

    const chosen = pool[0];
    shard.assignedWorkerIndex = chosen.workerIndex;
    shard.assignedWorker = workerNames ? chosen.workerId : null;

    chosen.totalBytes += shard.bytes;
    chosen.totalLines += shard.lines;
    if (shard.requiredFullRead) {
      chosen.trustBoundaryBytes += shard.bytes;
      for (const t of shard.targets) {
        if (!chosen.requiredFullReadTargets.includes(t)) {
          chosen.requiredFullReadTargets.push(t);
        }
      }
    }
    chosen.shardIds.push(shard.id);
    for (const t of shard.targets) {
      if (!chosen.targets.includes(t)) chosen.targets.push(t);
    }
    for (const p of shardPaths) chosen.relPathsSet.add(p);
  }

  const workerAssignments = workerState.map((ws) => ({
    workerIndex: ws.workerIndex,
    workerId: ws.workerId,
    shardIds: ws.shardIds,
    targets: ws.targets,
    requiredFullReadTargets: ws.requiredFullReadTargets,
    totalBytes: ws.totalBytes,
    totalLines: ws.totalLines,
    trustBoundaryBytes: ws.trustBoundaryBytes,
  }));

  let totalBytes = 0;
  for (const f of files) totalBytes += f.bytes;

  Object.defineProperties(shards, {
    shards: { value: shards, enumerable: false },
    workerAssignments: { value: workerAssignments, enumerable: false },
    totalFiles: { value: files.length, enumerable: false },
    totalBytes: { value: totalBytes, enumerable: false },
    trustBoundaryFiles: { value: [...matchedInventoryPaths].sort(lexCompare), enumerable: false },
  });

  return shards;
}

function normalizeCoverageMode(rawMode, linesSpec) {
  const norm = String(rawMode || '').trim().toLowerCase();
  if (
    norm === 'full' ||
    norm === 'read' ||
    norm === 'complete' ||
    norm === 'inspected' ||
    norm === 'reviewed'
  ) {
    return linesSpec === 'none' ? 'skipped' : 'full';
  }
  if (
    norm === 'partial' ||
    norm === 'excerpt' ||
    norm === 'slice' ||
    norm === 'range' ||
    norm === 'head' ||
    norm === 'tail'
  ) {
    return linesSpec === 'none' ? 'skipped' : 'partial';
  }
  if (
    norm === 'automated_check' ||
    norm === 'automated-check' ||
    norm === 'automated' ||
    norm === 'check' ||
    norm === 'lint' ||
    norm === 'test' ||
    norm === 'build' ||
    norm === 'sast' ||
    norm === 'static_analysis' ||
    norm === 'probe'
  ) {
    return 'automated_check';
  }
  if (
    norm === 'excluded' ||
    norm === 'exclude' ||
    norm === 'out_of_scope' ||
    norm === 'out-of-scope' ||
    norm === 'generated' ||
    norm === 'vendored' ||
    norm === 'binary'
  ) {
    return 'excluded';
  }
  if (
    norm === 'grep' ||
    norm === 'search' ||
    norm === 'rg' ||
    norm === 'ripgrep' ||
    norm === 'partial-grep' ||
    norm === 'skim' ||
    norm === 'skimmed' ||
    norm === 'sampled'
  ) {
    return 'grep';
  }
  if (
    norm === 'skipped' ||
    norm === 'skip' ||
    norm === 'unread' ||
    norm === 'not_checked' ||
    norm === 'not-checked' ||
    norm === 'unchecked' ||
    norm === 'deferred' ||
    norm === 'omitted'
  ) {
    return 'skipped';
  }
  return linesSpec === 'none' ? 'skipped' : 'grep';
}

function parseCoverageLinesField(rawLines, inlineRange) {
  const trimmed = stripOuterQuotesAndBackticks(typeof rawLines === 'string' ? rawLines : '');
  if (!trimmed) {
    if (inlineRange && inlineRange.lineStart !== null) {
      return [
        {
          lines: `${inlineRange.lineStart}-${inlineRange.lineEnd}`,
          lineStart: inlineRange.lineStart,
          lineEnd: inlineRange.lineEnd,
          isFullFile: false,
        },
      ];
    }
    return [{ lines: 'all', lineStart: null, lineEnd: null, isFullFile: true }];
  }

  const lower = trimmed.toLowerCase();
  if (
    lower === 'all' ||
    lower === '*' ||
    lower === 'full' ||
    lower === '1-end' ||
    lower === '1-eof' ||
    lower === 'entire'
  ) {
    if (inlineRange && inlineRange.lineStart !== null) {
      return [
        {
          lines: `${inlineRange.lineStart}-${inlineRange.lineEnd}`,
          lineStart: inlineRange.lineStart,
          lineEnd: inlineRange.lineEnd,
          isFullFile: false,
        },
      ];
    }
    return [{ lines: 'all', lineStart: null, lineEnd: null, isFullFile: true }];
  }

  if (lower === 'none' || lower === '-' || lower === '0' || lower === 'n/a' || lower === 'na') {
    return [{ lines: 'none', lineStart: null, lineEnd: null, isFullFile: false }];
  }

  const parts = trimmed.split(',');
  const out = [];
  for (const part of parts) {
    const parsed = parseSingleLineRangeToken(part);
    if (!parsed || parsed.inverted) {
      return [];
    }
    out.push({
      lines: `${parsed.lineStart}-${parsed.lineEnd}`,
      lineStart: parsed.lineStart,
      lineEnd: parsed.lineEnd,
      isFullFile: false,
    });
  }
  return out;
}

function stripLeadingMarkdownDecorators(line) {
  let s = line.trim();
  while (s.startsWith('>')) {
    s = s.slice(1).trimStart();
  }
  if (s.startsWith('- ') || s.startsWith('* ') || s.startsWith('+ ')) {
    s = s.slice(2).trimStart();
  } else {
    let idx = 0;
    while (idx < s.length && idx < 6 && isAsciiDigit(s.charCodeAt(idx))) idx += 1;
    if (idx > 0 && idx < s.length && (s[idx] === '.' || s[idx] === ')') && s[idx + 1] === ' ') {
      s = s.slice(idx + 2).trimStart();
    }
  }
  if (s.length >= 2 && s[0] === '`' && s[s.length - 1] === '`' && !s.slice(1, -1).includes('`')) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

function attachEntryMeta(entry, meta) {
  if (!meta || typeof meta !== 'object') return entry;
  const out = { ...entry };
  if (meta.handle !== undefined) out.handle = meta.handle;
  else if (meta.agent !== undefined) out.handle = meta.agent;
  if (meta.agent !== undefined) out.agent = meta.agent;
  if (meta.personaId !== undefined) out.personaId = meta.personaId;
  if (meta.displayName !== undefined) out.displayName = meta.displayName;
  if (meta.board !== undefined) out.board = meta.board;
  if (meta.postNumber !== undefined) out.postNumber = meta.postNumber;
  return out;
}

function parseStructuredCoverageLine(rawLine, meta) {
  const cleaned = stripLeadingMarkdownDecorators(rawLine);
  if (cleaned.length < 10) return null;
  if (cleaned.slice(0, 8).toUpperCase() !== 'COVERAGE') return null;

  let afterKw = 8;
  while (afterKw < cleaned.length && (cleaned[afterKw] === ' ' || cleaned[afterKw] === '\t')) {
    afterKw += 1;
  }
  if (cleaned[afterKw] !== '|') return null;

  const parts = cleaned.slice(afterKw + 1).split('|');
  const fields = {};
  for (const part of parts) {
    const seg = part.trim();
    if (!seg) continue;
    const eqIdx = seg.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = seg.slice(0, eqIdx).trim().toLowerCase();
    const val = seg.slice(eqIdx + 1).trim();
    if (key) fields[key] = val;
  }

  const rawFileVal = fields.file || fields.path || fields.target || fields.location || '';
  if (!rawFileVal || isTemplatePlaceholder(rawFileVal)) return null;
  if (isTemplatePlaceholder(fields.lines || '') || isTemplatePlaceholder(fields.mode || '')) {
    return null;
  }

  const splitFile = splitFileAndLineRange(rawFileVal);
  if (splitFile.invalidRange) return null;
  const cleanFile = normalizeCoverageFileToken(splitFile.filePart || rawFileVal, meta && meta.cwd);
  if (!cleanFile) return null;

  const parsedRanges = parseCoverageLinesField(
    fields.lines || fields.line || fields.range || '',
    splitFile
  );
  if (!parsedRanges || parsedRanges.length === 0) return null;
  const reason = sanitizeCoverageText(fields.reason || fields.note || '', 240);
  const rawMode = fields.mode || fields.status || fields.coverage || '';

  return parsedRanges.map((rng) => {
    const mode = normalizeCoverageMode(rawMode, rng.lines);
    return attachEntryMeta(
      {
        file: cleanFile,
        lines: rng.lines,
        lineStart: rng.lineStart,
        lineEnd: rng.lineEnd,
        isFullFile: mode === 'full' && rng.isFullFile,
        mode,
        reason,
        source: 'coverage',
      },
      meta
    );
  });
}

function stripMarkdownEmphasisLabel(str) {
  let s = str.trim();
  while (s.startsWith('#')) s = s.slice(1).trimStart();
  if (s.startsWith('- ') || s.startsWith('* ') || s.startsWith('+ ')) {
    s = s.slice(2).trimStart();
  }
  while (s.startsWith('*') || s.startsWith('_')) s = s.slice(1);
  while (s.endsWith('*') || s.endsWith('_')) s = s.slice(0, -1);
  return s.trim();
}

/**
 * Inspect a line for a `NOT CHECKED` section header (`## NOT CHECKED`, `**Not checked:**`)
 * or inline `Not checked: <items>` declaration.
 */
function matchNotCheckedHeader(rawLine) {
  const s = stripMarkdownEmphasisLabel(rawLine);
  const lower = s.toLowerCase();
  let prefixLen = 0;
  if (lower.startsWith('not checked')) prefixLen = 11;
  else if (lower.startsWith('not-checked')) prefixLen = 11;
  else if (lower.startsWith('not_checked')) prefixLen = 11;
  else if (lower.startsWith('unchecked files')) prefixLen = 15;
  else if (lower.startsWith('skipped files')) prefixLen = 13;
  else return null;

  let rest = s.slice(prefixLen).trimStart();
  while (rest.startsWith('*') || rest.startsWith('_')) rest = rest.slice(1).trimStart();
  if (rest.length === 0) {
    return { isSectionHeader: true, inlineRemainder: '' };
  }
  if (rest[0] === ':' || rest[0] === '\u2014' || rest[0] === '\u2013' || rest[0] === '-') {
    let inline = rest.slice(1).trimStart();
    while (inline.startsWith('*') || inline.startsWith('_')) inline = inline.slice(1).trimStart();
    return {
      isSectionHeader: inline.length === 0,
      inlineRemainder: inline,
    };
  }
  return null;
}

function looksLikePlausiblePathCandidate(normPath) {
  if (!normPath || GENERIC_PLACEHOLDERS.has(normPath.toLowerCase())) return false;
  if (normPath.includes(' ') || normPath.includes('\t')) return false;
  if (normPath.includes('/')) return true;
  const base = normPath;
  if (base === 'Dockerfile' || base === 'Makefile' || base === 'Justfile' || base === 'Procfile') {
    return true;
  }
  const dotIdx = base.lastIndexOf('.');
  if (dotIdx <= 0 || dotIdx === base.length - 1) return false;
  const ext = base.slice(dotIdx + 1);
  if (ext.length < 1 || ext.length > 10) return false;
  for (let i = 0; i < ext.length; i += 1) {
    const c = ext.charCodeAt(i);
    if (!isAsciiAlpha(c) && !isAsciiDigit(c)) return false;
  }
  return true;
}

function parseNotCheckedItemText(rawItemText, meta) {
  let text = String(rawItemText || '').trim();
  if (!text) return [];

  if (text.startsWith('- ') || text.startsWith('* ') || text.startsWith('+ ')) {
    text = text.slice(2).trim();
  } else {
    let idx = 0;
    while (idx < text.length && idx < 6 && isAsciiDigit(text.charCodeAt(idx))) idx += 1;
    if (idx > 0 && idx < text.length && (text[idx] === '.' || text[idx] === ')') && text[idx + 1] === ' ') {
      text = text.slice(idx + 2).trim();
    }
  }
  if (!text) return [];

  const lowerWhole = trimTrailingCharsInSet(
    stripOuterQuotesAndBackticks(text).toLowerCase(),
    TRAILING_PUNCT_STOP
  );
  if (GENERIC_PLACEHOLDERS.has(lowerWhole)) return [];

  let pathPortion = text;
  let reason = '';

  // Split explicit reason separators (` — `, ` – `, ` - `, `: `)
  const seps = [' \u2014 ', ' \u2013 ', ' -- ', ' - ', ': '];
  let bestSepIdx = -1;
  let bestSepLen = 0;
  for (const sep of seps) {
    const idx = text.indexOf(sep);
    if (idx > 0 && (bestSepIdx === -1 || idx < bestSepIdx)) {
      bestSepIdx = idx;
      bestSepLen = sep.length;
    }
  }
  if (bestSepIdx !== -1) {
    pathPortion = text.slice(0, bestSepIdx).trim();
    reason = text.slice(bestSepIdx + bestSepLen).trim();
  } else if (text.endsWith(')')) {
    // Check trailing parenthesized reason `(skipped due to size)` vs `(lines 1-100)`
    const openIdx = text.lastIndexOf('(');
    if (openIdx > 0) {
      const inner = text.slice(openIdx + 1, -1).trim();
      const innerLower = inner.toLowerCase();
      const parsedInnerRange =
        innerLower.startsWith('line ') ||
        innerLower.startsWith('lines ') ||
        innerLower.startsWith('line:') ||
        innerLower.startsWith('lines:')
          ? parseSingleLineRangeToken(stripLineWordPrefix(inner))
          : null;
      const isLineSpec = parsedInnerRange !== null && !parsedInnerRange.inverted;
      if (!isLineSpec) {
        pathPortion = text.slice(0, openIdx).trim();
        reason = inner;
      }
    }
  }

  const cleanReason = sanitizeCoverageText(reason || 'listed under NOT CHECKED', 240);
  const out = [];
  const seenKey = new Set();

  const tryPushCandidate = (rawToken) => {
    const trimmedTok = trimTrailingCharsInSet(rawToken.trim(), TRAILING_TOKEN_PUNCT);
    if (!trimmedTok) return;
    const split = splitFileAndLineRange(trimmedTok);
    const norm = normalizeCoverageFileToken(split.filePart || trimmedTok, meta && meta.cwd);
    if (!norm || !looksLikePlausiblePathCandidate(norm)) return;
    const linesSpec =
      split.lineStart !== null ? `${split.lineStart}-${split.lineEnd}` : 'all';
    const dedupeKey = `${norm}|${linesSpec}`;
    if (seenKey.has(dedupeKey)) return;
    seenKey.add(dedupeKey);
    out.push(
      attachEntryMeta(
        {
          file: norm,
          lines: linesSpec,
          lineStart: split.lineStart,
          lineEnd: split.lineEnd,
          isFullFile: false,
          mode: 'skipped',
          reason: cleanReason,
          source: 'not_checked',
        },
        meta
      )
    );
  };

  // First try comma/semicolon-separated direct path list on `pathPortion`
  let segStart = 0;
  for (let idx = 0; idx <= pathPortion.length; idx += 1) {
    if (idx === pathPortion.length || pathPortion[idx] === ',' || pathPortion[idx] === ';') {
      tryPushCandidate(pathPortion.slice(segStart, idx));
      segStart = idx + 1;
    }
  }

  // Fallback: extract inline backtick-quoted paths from prose (`Skipped \`App.jsx\` and \`app.py\``)
  if (out.length === 0 && text.includes('`')) {
    let pos = 0;
    while (pos < text.length) {
      const openTick = text.indexOf('`', pos);
      if (openTick === -1) break;
      const closeTick = text.indexOf('`', openTick + 1);
      if (closeTick === -1) break;
      tryPushCandidate(text.slice(openTick + 1, closeTick));
      pos = closeTick + 1;
    }
  }

  return out;
}

function isBulletOrNumberedLine(trimmed) {
  if (trimmed.startsWith('- ') || trimmed.startsWith('* ') || trimmed.startsWith('+ ')) {
    return true;
  }
  let idx = 0;
  while (idx < trimmed.length && idx < 6 && isAsciiDigit(trimmed.charCodeAt(idx))) idx += 1;
  return idx > 0 && idx < trimmed.length && (trimmed[idx] === '.' || trimmed[idx] === ')') && trimmed[idx + 1] === ' ';
}

/**
 * Parse structured `COVERAGE | file=<path> | lines=<start-end|all> | mode=full|partial|automated_check|grep|skipped|excluded | reason=<optional; required for excluded>`
 * lines AND legacy `NOT CHECKED` bullet/inline sections (`mode: 'skipped'`) from a post body in O(N) time.
 */
function parseCoverageEntries(postBody, meta = {}) {
  if (typeof postBody !== 'string' || !postBody) return [];
  const entries = [];
  const lines = postBody.split('\n');
  let inFence = false;
  let allowInsideCurrentFence = false;
  let inNotCheckedSection = false;
  let sawBlankInNotChecked = false;

  for (let i = 0; i < lines.length; i += 1) {
    if (entries.length >= MAX_COVERAGE_ENTRIES_PER_POST) break;
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (trimmed.startsWith('```')) {
      if (!inFence) {
        inFence = true;
        const fenceTag = trimmed.slice(3).trim().toLowerCase();
        allowInsideCurrentFence = fenceTag === 'crew-coverage' || fenceTag === 'coverage';
      } else {
        inFence = false;
        allowInsideCurrentFence = false;
      }
      continue;
    }
    if (inFence && !allowInsideCurrentFence) continue;

    if (!trimmed) {
      if (inNotCheckedSection) sawBlankInNotChecked = true;
      continue;
    }

    const structured = parseStructuredCoverageLine(trimmed, meta);
    if (structured && structured.length > 0) {
      inNotCheckedSection = false;
      for (const item of structured) {
        if (entries.length < MAX_COVERAGE_ENTRIES_PER_POST) entries.push(item);
      }
      continue;
    }

    const upperDecorated = stripLeadingMarkdownDecorators(trimmed).toUpperCase();
    if (upperDecorated.startsWith('FINDING ') || upperDecorated.startsWith('FINDING|')) {
      inNotCheckedSection = false;
      continue;
    }

    const ncHeader = matchNotCheckedHeader(trimmed);
    if (ncHeader) {
      if (ncHeader.inlineRemainder) {
        const inlineItems = parseNotCheckedItemText(ncHeader.inlineRemainder, meta);
        for (const item of inlineItems) {
          if (entries.length < MAX_COVERAGE_ENTRIES_PER_POST) entries.push(item);
        }
        inNotCheckedSection = false;
      } else {
        inNotCheckedSection = true;
        sawBlankInNotChecked = false;
      }
      continue;
    }

    if (inNotCheckedSection) {
      if (trimmed.startsWith('#')) {
        inNotCheckedSection = false;
        continue;
      }
      if (isBulletOrNumberedLine(trimmed)) {
        sawBlankInNotChecked = false;
        const bulletItems = parseNotCheckedItemText(trimmed, meta);
        for (const item of bulletItems) {
          if (entries.length < MAX_COVERAGE_ENTRIES_PER_POST) entries.push(item);
        }
        continue;
      }
      if (sawBlankInNotChecked || trimmed.startsWith('**')) {
        inNotCheckedSection = false;
      }
    }
  }

  return entries;
}

/**
 * Parse `COVERAGE` and `NOT CHECKED` entries across all non-coordinator worker posts in a `board.md`.
 */
function parseCoverageFromBoard(boardText, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const parsed = parseBoard(boardText);
  const entries = [];
  for (const post of parsed.posts) {
    const handle = String(post.from || '').trim().toLowerCase();
    if (!handle || handle === 'coordinator' || handle === 'monitor') continue;
    const postEntries = parseCoverageEntries(String(post.body || ''), {
      handle,
      agent: handle,
      board: parsed.flashmob,
      postNumber: post.number,
      cwd: opts.cwd || null,
    });
    for (const entry of postEntries) {
      entries.push(entry);
    }
  }
  return entries;
}

/**
 * Merge 1-based inclusive line intervals (`{ start, end }`), uniting both overlapping
 * (`1-100` + `80-200` -> `1-200`) and adjacent (`1-600` + `601-1200` -> `1-1200`) intervals.
 */
function mergeLineIntervals(intervals, maxLine = null) {
  if (!Array.isArray(intervals) || intervals.length === 0) return [];
  const clamped = [];
  const hasCap = Number.isInteger(maxLine) && maxLine >= 1;

  for (const iv of intervals) {
    if (!iv || typeof iv !== 'object') continue;
    const rawStart = iv.start !== undefined ? iv.start : iv.lineStart;
    const rawEnd = iv.end !== undefined ? iv.end : iv.lineEnd;
    if (rawStart === null || rawStart === undefined || rawStart === '') continue;
    const s = Math.floor(Number(rawStart));
    if (!Number.isFinite(s) || s < 1) continue;
    let e;
    if (rawEnd === null || rawEnd === undefined || rawEnd === '') {
      e = s;
    } else {
      e = Math.floor(Number(rawEnd));
      if (!Number.isFinite(e) || e < s) continue;
    }
    if (hasCap) {
      if (s > maxLine) continue;
      if (e > maxLine) e = maxLine;
    }
    clamped.push({ start: s, end: e });
  }
  if (clamped.length === 0) return [];

  clamped.sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [{ start: clamped[0].start, end: clamped[0].end }];
  for (let i = 1; i < clamped.length; i += 1) {
    const prev = merged[merged.length - 1];
    const cur = clamped[i];
    if (cur.start <= prev.end + 1) {
      if (cur.end > prev.end) prev.end = cur.end;
    } else {
      merged.push({ start: cur.start, end: cur.end });
    }
  }
  return merged;
}

function sumMergedIntervalLines(mergedIntervals) {
  let total = 0;
  for (const iv of mergedIntervals) {
    total += iv.end - iv.start + 1;
  }
  return total;
}

function flattenEntriesInput(entriesInput) {
  if (!Array.isArray(entriesInput)) return [];
  const out = [];
  for (const item of entriesInput) {
    if (Array.isArray(item)) {
      for (const nested of item) {
        if (nested && typeof nested === 'object') out.push(nested);
      }
    } else if (item && typeof item === 'object') {
      out.push(item);
    }
  }
  return out;
}

/**
 * Compute deterministic line-interval unions per file, `fullReadBytes`, `byteCoveragePct`,
 * `fileCoveragePct`, `grepOnlyFiles`, `unreadTrustBoundaryFiles`, per-agent coverage
 * metrics (`byAgent`), and provisional posture gating (`isProvisional`, `provisionalReasons`).
 */
function computeCoverageSummary(entries, inventory = [], trustBoundaryFiles = [], options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : null;
  const lowCoverageThresholdPct =
    typeof opts.lowCoverageThresholdPct === 'number' &&
    Number.isFinite(opts.lowCoverageThresholdPct) &&
    opts.lowCoverageThresholdPct >= 0
      ? opts.lowCoverageThresholdPct
      : DEFAULT_LOW_COVERAGE_THRESHOLD_PCT;

  const flatEntries = flattenEntriesInput(entries);
  const invFiles = normalizeInventoryInput(inventory, cwd);
  const normTrustBoundaries = normalizeTrustBoundaryInput(trustBoundaryFiles, cwd);
  const {
    matchedInventoryPaths,
    canonicalTrustBoundaries,
    lookup: invLookup,
  } = resolveTrustBoundariesForInventory(invFiles, normTrustBoundaries);

  // Build combined lookup across inventory + trust boundaries so synthetic/virtual entries resolve too
  const combinedLookup = buildSuffixLookup([
    ...invFiles.map((f) => f.relPath),
    ...canonicalTrustBoundaries,
  ]);
  const activeLookup = invFiles.length > 0 ? invLookup : combinedLookup;

  const invByPath = new Map(invFiles.map((f) => [f.relPath, f]));

  // Normalize all coverage entries against repository paths
  const normalizedEntries = [];
  for (const rawEntry of flatEntries) {
    const rawFile = typeof rawEntry.file === 'string' ? rawEntry.file : rawEntry.path;
    if (!rawFile) continue;
    const split = splitFileAndLineRange(rawFile);
    if (split.invalidRange) continue;
    const resolvedFile =
      resolvePathAgainstLookup(split.filePart || rawFile, activeLookup, cwd) ||
      resolvePathAgainstLookup(split.filePart || rawFile, combinedLookup, cwd);
    if (!resolvedFile) continue;

    if (
      rawEntry.lineStart !== undefined &&
      rawEntry.lineStart !== null &&
      (!Number.isInteger(rawEntry.lineStart) || rawEntry.lineStart < 1)
    ) {
      continue;
    }
    if (
      rawEntry.lineEnd !== undefined &&
      rawEntry.lineEnd !== null &&
      (!Number.isInteger(rawEntry.lineEnd) || rawEntry.lineEnd < 1)
    ) {
      continue;
    }
    if (
      Number.isInteger(rawEntry.lineStart) &&
      Number.isInteger(rawEntry.lineEnd) &&
      rawEntry.lineEnd < rawEntry.lineStart
    ) {
      continue;
    }

    const hasExplicitIntRange = Number.isInteger(rawEntry.lineStart) && rawEntry.lineStart >= 1;
    const explicitRanges = hasExplicitIntRange
      ? [
          {
            lines: `${rawEntry.lineStart}-${Number.isInteger(rawEntry.lineEnd) ? rawEntry.lineEnd : rawEntry.lineStart}`,
            lineStart: rawEntry.lineStart,
            lineEnd: Number.isInteger(rawEntry.lineEnd) ? rawEntry.lineEnd : rawEntry.lineStart,
            isFullFile: false,
          },
        ]
      : parseCoverageLinesField(
          typeof rawEntry.lines === 'string' ? rawEntry.lines : '',
          split
        );
    if (!explicitRanges || explicitRanges.length === 0) continue;

    const handleRaw = rawEntry.handle || rawEntry.agent || rawEntry.sourceHandle || 'unknown';
    const handle = String(handleRaw).trim().toLowerCase() || 'unknown';

    for (const rng of explicitRanges) {
      const mode = normalizeCoverageMode(rawEntry.mode, rng.lines);
      const isFullFile = mode === 'full' && rng.isFullFile;
      normalizedEntries.push({
        file: resolvedFile,
        lines: rng.lines,
        lineStart: isFullFile ? null : rng.lineStart,
        lineEnd: isFullFile ? null : rng.lineEnd,
        isFullFile,
        mode,
        reason: sanitizeCoverageText(rawEntry.reason || '', 240),
        source: rawEntry.source || 'coverage',
        handle,
        personaId: rawEntry.personaId || rawEntry.sourcePersonaId || null,
        displayName: rawEntry.displayName || rawEntry.sourceDisplayName || handle,
      });
    }
  }

  // If inventory was not provided (virtual unit-test mode), synthesize virtual file records
  // from observed entries and trust boundaries so line-interval union math still operates cleanly.
  const effectiveFiles =
    invFiles.length > 0
      ? invFiles
      : (() => {
          const virtualMap = new Map();
          for (const tb of canonicalTrustBoundaries) {
            virtualMap.set(tb, { relPath: tb, bytes: 0, lines: 0, virtual: true });
          }
          for (const e of normalizedEntries) {
            if (!virtualMap.has(e.file)) {
              virtualMap.set(e.file, { relPath: e.file, bytes: 0, lines: 0, virtual: true });
            }
            const rec = virtualMap.get(e.file);
            if (Number.isInteger(e.lineEnd) && e.lineEnd >= 1) {
              const cappedVirtualEnd = Math.min(e.lineEnd, MAX_VIRTUAL_COVERAGE_LINES);
              if (cappedVirtualEnd > rec.lines) {
                rec.lines = cappedVirtualEnd;
                rec.bytes = rec.lines * 64;
              }
            } else if (e.isFullFile && rec.lines === 0) {
              rec.lines = 1;
              rec.bytes = 64;
            }
          }
          for (const rec of virtualMap.values()) {
            if (rec.lines === 0) {
              rec.lines = 1;
              rec.bytes = 64;
            }
          }
          return [...virtualMap.values()].sort((a, b) => lexCompare(a.relPath, b.relPath));
        })();

  const effectiveByPath = new Map(effectiveFiles.map((f) => [f.relPath, f]));
  const allTrustBoundarySet = new Set([
    ...matchedInventoryPaths,
    ...canonicalTrustBoundaries,
  ]);

  // Group entries by file
  const entriesByFile = new Map();
  for (const e of normalizedEntries) {
    if (!entriesByFile.has(e.file)) entriesByFile.set(e.file, []);
    entriesByFile.get(e.file).push(e);
  }

  let totalBytes = 0;
  let totalLines = 0;
  for (const f of effectiveFiles) {
    totalBytes += f.bytes;
    totalLines += f.lines;
  }

  let fullReadBytes = 0;
  let fullReadLines = 0;
  let partialReadBytes = 0;
  const fullReadFilePaths = [];
  const partialReadFilePaths = [];
  const automatedCheckFiles = [];
  const grepOnlyFiles = [];
  const excludedFiles = [];
  const excludedByReason = [];
  const skippedFiles = [];
  const untouchedFiles = [];
  const deliberateOverlap = [];
  const perFileDetails = [];

  for (const file of effectiveFiles) {
    const fileEntries = entriesByFile.get(file.relPath) || [];
    const fullIntervalsRaw = [];
    const partialIntervalsRaw = [];
    let sawFullZeroLineFile = false;
    let sawExplicitPartial = false;
    let sawAutomatedCheck = false;
    let sawGrep = false;
    let sawExcluded = false;
    let excludedReason = '';
    let sawSkipped = false;
    const agentsFull = new Set();
    const agentsPartial = new Set();
    const agentsAny = new Set();

    for (const e of fileEntries) {
      if (e.handle && e.handle !== 'unknown') agentsAny.add(e.handle);
      if (e.mode === 'full') {
        if (e.handle && e.handle !== 'unknown') agentsFull.add(e.handle);
        if (file.lines === 0) {
          sawFullZeroLineFile = true;
        } else if (e.isFullFile || e.lineStart === null) {
          fullIntervalsRaw.push({ start: 1, end: file.lines });
        } else {
          fullIntervalsRaw.push({ start: e.lineStart, end: e.lineEnd });
        }
      } else if (e.mode === 'partial') {
        sawExplicitPartial = true;
        if (e.handle && e.handle !== 'unknown') agentsPartial.add(e.handle);
        if (file.lines > 0 && e.lineStart !== null) {
          partialIntervalsRaw.push({ start: e.lineStart, end: e.lineEnd });
        }
      } else if (e.mode === 'automated_check') {
        sawAutomatedCheck = true;
      } else if (e.mode === 'grep') {
        sawGrep = true;
      } else if (e.mode === 'excluded') {
        sawExcluded = true;
        if (e.reason && !excludedReason) excludedReason = e.reason;
      } else if (e.mode === 'skipped') {
        sawSkipped = true;
      }
    }

    const mergedIntervals =
      file.lines > 0 ? mergeLineIntervals(fullIntervalsRaw, file.lines) : [];
    const coveredLines = file.lines > 0 ? sumMergedIntervalLines(mergedIntervals) : 0;
    const mergedPartialIntervals =
      file.lines > 0 ? mergeLineIntervals(partialIntervalsRaw, file.lines) : [];
    const explicitPartialLines = file.lines > 0 ? sumMergedIntervalLines(mergedPartialIntervals) : 0;

    let fileFullBytes = 0;
    let filePartialBytes = 0;
    let lineCoveragePct = 0;
    let status = 'unread';

    if (file.lines === 0) {
      if (sawFullZeroLineFile) {
        fileFullBytes = file.bytes;
        lineCoveragePct = 100;
        status = 'full';
        fullReadFilePaths.push(file.relPath);
      } else if (sawExplicitPartial) {
        status = 'partial';
        partialReadFilePaths.push(file.relPath);
      } else if (sawAutomatedCheck) {
        status = 'automated_check';
        automatedCheckFiles.push(file.relPath);
      } else if (sawGrep) {
        status = 'grep_only';
        grepOnlyFiles.push(file.relPath);
      } else if (sawExcluded) {
        status = 'excluded';
        excludedFiles.push(file.relPath);
        excludedByReason.push({ file: file.relPath, reason: excludedReason || 'explicitly excluded' });
      } else if (sawSkipped) {
        status = 'skipped';
        skippedFiles.push(file.relPath);
      } else {
        untouchedFiles.push(file.relPath);
      }
    } else if (coveredLines >= file.lines) {
      fileFullBytes = file.bytes;
      lineCoveragePct = 100;
      status = 'full';
      fullReadFilePaths.push(file.relPath);
    } else if (coveredLines > 0) {
      fileFullBytes = Math.min(file.bytes, Math.round((coveredLines / file.lines) * file.bytes));
      filePartialBytes = fileFullBytes;
      lineCoveragePct = round2((coveredLines / file.lines) * 100);
      status = 'partial';
      partialReadFilePaths.push(file.relPath);
    } else if (sawExplicitPartial) {
      filePartialBytes =
        explicitPartialLines > 0
          ? Math.min(file.bytes, Math.round((explicitPartialLines / file.lines) * file.bytes))
          : 0;
      lineCoveragePct = explicitPartialLines > 0 ? round2((explicitPartialLines / file.lines) * 100) : 0;
      status = 'partial';
      partialReadFilePaths.push(file.relPath);
    } else if (sawAutomatedCheck) {
      status = 'automated_check';
      automatedCheckFiles.push(file.relPath);
    } else if (sawGrep) {
      status = 'grep_only';
      grepOnlyFiles.push(file.relPath);
    } else if (sawExcluded) {
      status = 'excluded';
      excludedFiles.push(file.relPath);
      excludedByReason.push({ file: file.relPath, reason: excludedReason || 'explicitly excluded' });
    } else if (sawSkipped) {
      status = 'skipped';
      skippedFiles.push(file.relPath);
    } else {
      untouchedFiles.push(file.relPath);
    }

    fullReadBytes += fileFullBytes;
    partialReadBytes += filePartialBytes;
    fullReadLines += coveredLines;

    const readingAgents = [...new Set([...agentsFull, ...agentsPartial])].sort(lexCompare);
    if (readingAgents.length > 1) {
      deliberateOverlap.push({
        file: file.relPath,
        agents: readingAgents,
        count: readingAgents.length,
        trustBoundary: allTrustBoundarySet.has(file.relPath),
      });
    }

    perFileDetails.push({
      relPath: file.relPath,
      bytes: file.bytes,
      lines: file.lines,
      fullReadLines: coveredLines,
      fullReadBytes: fileFullBytes,
      partialReadBytes: filePartialBytes,
      lineCoveragePct,
      intervals: mergedIntervals,
      status,
      trustBoundary: allTrustBoundarySet.has(file.relPath),
      fullReadAgents: [...agentsFull].sort(lexCompare),
      agents: [...agentsAny].sort(lexCompare),
    });
  }

  // Also capture automated-check / excluded / grep-only / skipped files mentioned in entries that were not in `invFiles`
  if (invFiles.length > 0) {
    for (const [entryPath, list] of entriesByFile.entries()) {
      if (invByPath.has(entryPath)) continue;
      const hasFull = list.some((e) => e.mode === 'full');
      const hasPartial = list.some((e) => e.mode === 'partial');
      const hasAutoCheck = list.some((e) => e.mode === 'automated_check');
      const hasGrep = list.some((e) => e.mode === 'grep');
      const hasExcluded = list.some((e) => e.mode === 'excluded');
      const hasSkip = list.some((e) => e.mode === 'skipped');
      if (!hasFull && !hasPartial && hasAutoCheck && !automatedCheckFiles.includes(entryPath)) {
        automatedCheckFiles.push(entryPath);
      } else if (!hasFull && !hasPartial && !hasAutoCheck && hasGrep && !grepOnlyFiles.includes(entryPath)) {
        grepOnlyFiles.push(entryPath);
      } else if (!hasFull && !hasPartial && !hasAutoCheck && !hasGrep && hasExcluded && !excludedFiles.includes(entryPath)) {
        excludedFiles.push(entryPath);
        const exEntry = list.find((e) => e.mode === 'excluded');
        excludedByReason.push({ file: entryPath, reason: (exEntry && exEntry.reason) || 'explicitly excluded' });
      } else if (!hasFull && !hasPartial && !hasAutoCheck && !hasGrep && !hasExcluded && hasSkip && !skippedFiles.includes(entryPath)) {
        skippedFiles.push(entryPath);
      }
    }
    automatedCheckFiles.sort(lexCompare);
    grepOnlyFiles.sort(lexCompare);
    excludedFiles.sort(lexCompare);
    skippedFiles.sort(lexCompare);
  }

  // Evaluate trust-boundary full-read completion
  const perFileByPath = new Map(perFileDetails.map((d) => [d.relPath, d]));
  const trustBoundaryReadFiles = [];
  const unreadTrustBoundaryFiles = [];

  for (const tbPath of canonicalTrustBoundaries) {
    const detail = perFileByPath.get(tbPath);
    if (detail) {
      if (detail.status === 'full') {
        trustBoundaryReadFiles.push(tbPath);
      } else {
        unreadTrustBoundaryFiles.push(tbPath);
      }
    } else {
      const tbEntries = entriesByFile.get(tbPath) || [];
      const hasFullAll = tbEntries.some((e) => e.mode === 'full' && e.isFullFile);
      if (hasFullAll) {
        trustBoundaryReadFiles.push(tbPath);
      } else {
        unreadTrustBoundaryFiles.push(tbPath);
      }
    }
  }

  // Per-agent coverage breakdown (merging intervals per (agent, file) to prevent double-counting)
  const entriesByAgent = new Map();
  for (const e of normalizedEntries) {
    if (!entriesByAgent.has(e.handle)) {
      entriesByAgent.set(e.handle, {
        handle: e.handle,
        personaId: e.personaId,
        displayName: e.displayName || e.handle,
        entries: [],
      });
    }
    const bucket = entriesByAgent.get(e.handle);
    if (!bucket.personaId && e.personaId) bucket.personaId = e.personaId;
    if (bucket.displayName === bucket.handle && e.displayName) bucket.displayName = e.displayName;
    bucket.entries.push(e);
  }

  const totalFilesCount = effectiveFiles.length;
  const byAgent = [];

  for (const agentBucket of entriesByAgent.values()) {
    const agentFileMap = new Map();
    for (const e of agentBucket.entries) {
      if (!agentFileMap.has(e.file)) agentFileMap.set(e.file, []);
      agentFileMap.get(e.file).push(e);
    }

    let agentFullBytes = 0;
    let agentFullLines = 0;
    let agentTouchedFullFiles = 0;
    let agentCompletedFullFiles = 0;
    const agentGrepFiles = [];
    const agentSkippedFiles = [];
    const agentTbReadFiles = [];

    for (const [filePath, fEntries] of agentFileMap.entries()) {
      const fileMeta = effectiveByPath.get(filePath);
      const maxL = fileMeta ? fileMeta.lines : null;
      const fileB = fileMeta ? fileMeta.bytes : 0;

      const rawFullIvs = [];
      let sawFullOnEmpty = false;
      let sawFullAny = false;
      let sawGrep = false;
      let sawSkip = false;

      for (const e of fEntries) {
        if (e.mode === 'full') {
          sawFullAny = true;
          if (maxL === 0) {
            sawFullOnEmpty = true;
          } else if (e.isFullFile || e.lineStart === null) {
            if (Number.isInteger(maxL) && maxL >= 1) {
              rawFullIvs.push({ start: 1, end: maxL });
            }
          } else {
            rawFullIvs.push({ start: e.lineStart, end: e.lineEnd });
          }
        } else if (e.mode === 'grep') {
          sawGrep = true;
        } else if (e.mode === 'skipped') {
          sawSkip = true;
        }
      }

      const merged = maxL === 0 ? [] : mergeLineIntervals(rawFullIvs, maxL);
      const covLines = sumMergedIntervalLines(merged);

      if (sawFullOnEmpty || covLines > 0 || (sawFullAny && !fileMeta)) {
        agentTouchedFullFiles += 1;
        agentFullLines += covLines;
        if (fileMeta) {
          if (fileMeta.lines === 0 || covLines >= fileMeta.lines) {
            agentCompletedFullFiles += 1;
            agentFullBytes += fileB;
          } else {
            agentFullBytes += Math.min(fileB, Math.round((covLines / fileMeta.lines) * fileB));
          }
        }
        if (allTrustBoundarySet.has(filePath)) {
          agentTbReadFiles.push(filePath);
        }
      } else if (sawGrep) {
        agentGrepFiles.push(filePath);
      } else if (sawSkip) {
        agentSkippedFiles.push(filePath);
      }
    }

    agentGrepFiles.sort(lexCompare);
    agentSkippedFiles.sort(lexCompare);
    agentTbReadFiles.sort(lexCompare);

    byAgent.push({
      handle: agentBucket.handle,
      personaId: agentBucket.personaId,
      displayName: agentBucket.displayName,
      entryCount: agentBucket.entries.length,
      fullReadFiles: agentTouchedFullFiles,
      completedFiles: agentCompletedFullFiles,
      fullReadLines: agentFullLines,
      fullReadBytes: agentFullBytes,
      byteCoveragePct: totalBytes > 0 ? Math.min(100, round2((agentFullBytes / totalBytes) * 100)) : 0,
      fileCoveragePct:
        totalFilesCount > 0 ? Math.min(100, round2((agentTouchedFullFiles / totalFilesCount) * 100)) : 0,
      grepFiles: agentGrepFiles,
      grepCount: agentGrepFiles.length,
      skippedFiles: agentSkippedFiles,
      skippedCount: agentSkippedFiles.length,
      trustBoundaryReadFiles: agentTbReadFiles,
    });
  }

  byAgent.sort((a, b) => b.fullReadBytes - a.fullReadBytes || lexCompare(a.handle, b.handle));

  const available =
    invFiles.length > 0 || normalizedEntries.length > 0 || canonicalTrustBoundaries.length > 0;
  const byteCoveragePct = !available
    ? 0
    : totalBytes > 0
      ? Math.min(100, round2((fullReadBytes / totalBytes) * 100))
      : totalFilesCount > 0
        ? Math.min(100, round2((fullReadFilePaths.length / totalFilesCount) * 100))
        : 0;
  const fileCoveragePct =
    available && totalFilesCount > 0
      ? Math.min(100, round2((fullReadFilePaths.length / totalFilesCount) * 100))
      : 0;

  const provisionalReasons = [];
  if (available) {
    if (byteCoveragePct < lowCoverageThresholdPct) {
      provisionalReasons.push(
        `Full-read byte coverage ${byteCoveragePct}% is below the ${lowCoverageThresholdPct}% minimum threshold (${fullReadBytes}/${totalBytes} bytes)`
      );
    }
    if (unreadTrustBoundaryFiles.length > 0) {
      const preview = unreadTrustBoundaryFiles.slice(0, 10).join(', ');
      const suffix =
        unreadTrustBoundaryFiles.length > 10
          ? ` (+${unreadTrustBoundaryFiles.length - 10} more)`
          : '';
      provisionalReasons.push(
        `${unreadTrustBoundaryFiles.length} trust-boundary file(s) not read in full: ${preview}${suffix}`
      );
    }
  }
  const isProvisional = available && provisionalReasons.length > 0;

  const uncoveredFiles = perFileDetails
    .filter((d) => d.status !== 'full' && d.status !== 'excluded')
    .map((d) => d.relPath)
    .sort(lexCompare);

  return {
    available,
    totalFiles: invFiles.length > 0 ? invFiles.length : available ? totalFilesCount : 0,
    totalBytes: invFiles.length > 0 ? totalBytes : available ? totalBytes : 0,
    totalLines: invFiles.length > 0 ? totalLines : available ? totalLines : 0,
    fullReadFiles: fullReadFilePaths.length,
    fullReadFilePaths,
    partialReadFiles: partialReadFilePaths.length,
    partialReadFilePaths,
    partialReadBytes,
    fullReadBytes,
    fullReadLines,
    byteCoveragePct,
    fileCoveragePct,
    trustBoundaryFiles: canonicalTrustBoundaries,
    trustBoundaryTotal: canonicalTrustBoundaries.length,
    trustBoundaryRead: trustBoundaryReadFiles.length,
    trustBoundaryReadFiles,
    unreadTrustBoundaryFiles,
    automatedCheckFiles,
    automatedCheckCount: automatedCheckFiles.length,
    grepOnlyFiles,
    excludedFiles,
    excludedCount: excludedFiles.length,
    excludedByReason,
    skippedFiles,
    untouchedFiles,
    uncoveredFiles,
    deliberateOverlap,
    coverageBreakdown: {
      fullReads: fullReadFilePaths.length,
      partialReads: partialReadFilePaths.length,
      automatedChecks: automatedCheckFiles.length,
      grepOnly: grepOnlyFiles.length,
      exclusions: excludedFiles.length,
      skipped: skippedFiles.length,
      untouched: untouchedFiles.length,
    },
    files: perFileDetails,
    byAgent,
    lowCoverageThresholdPct,
    isProvisional,
    provisionalReasons,
  };
}

/**
 * Check whether a normalized repo-relative file (and optional 1-based line range) was
 * covered by `mode=full` intervals in a `computeCoverageSummary` result.
 */
function isFileLocationCovered(coverageSummary, rawFilePath, lineStart = null, lineEnd = null) {
  if (!coverageSummary || !coverageSummary.available || !Array.isArray(coverageSummary.files)) {
    return false;
  }
  const lookup = buildSuffixLookup(coverageSummary.files.map((f) => f.relPath));
  const resolved = resolvePathAgainstLookup(rawFilePath, lookup);
  if (!resolved) return false;
  const detail = coverageSummary.files.find((f) => f.relPath === resolved);
  if (!detail) return false;
  if (detail.status === 'full') return true;
  if (detail.status !== 'partial') return false;
  if (!Number.isInteger(lineStart) || lineStart < 1) {
    return false;
  }
  const targetEnd = Number.isInteger(lineEnd) && lineEnd >= lineStart ? lineEnd : lineStart;
  return detail.intervals.some((iv) => iv.start <= lineStart && iv.end >= targetEnd);
}

/**
 * Reconcile file and byte inventories across `route`, `plan`, and `report`
 * outputs (including nested-repo parent vs root runs) and flag zero-sizing or
 * inventory drift.
 */
function reconcileAuditInventories({ route = null, plan = null, report = null } = {}) {
  const extract = (label, obj) => {
    if (!obj || typeof obj !== 'object') return null;
    if (label === 'route') {
      const m = obj.metrics || obj;
      const files = Number(m.repoTotalFiles);
      const bytes = Number(m.repoTotalBytes);
      if (Number.isFinite(files) && Number.isFinite(bytes)) {
        return { stage: 'route', totalFiles: files, totalBytes: bytes };
      }
      return null;
    }
    if (label === 'plan') {
      const src = obj.inventorySummary || obj.coverageManifest || obj.stage0Summary || obj.workSizing || null;
      if (!src) return null;
      const files = Number(src.totalFiles);
      const bytes = Number(src.totalBytes);
      if (Number.isFinite(files) && Number.isFinite(bytes)) {
        return { stage: 'plan', totalFiles: files, totalBytes: bytes };
      }
      return null;
    }
    if (label === 'report') {
      const cov = obj.coverage || obj;
      const files = Number(cov.totalFiles);
      const bytes = Number(cov.totalBytes);
      if (Number.isFinite(files) && Number.isFinite(bytes)) {
        return { stage: 'report', totalFiles: files, totalBytes: bytes };
      }
      return null;
    }
    return null;
  };

  const stages = [
    extract('route', route),
    extract('plan', plan),
    extract('report', report),
  ].filter(Boolean);

  const discrepancies = [];
  const maxFiles = stages.reduce((acc, s) => Math.max(acc, s.totalFiles), 0);
  const maxBytes = stages.reduce((acc, s) => Math.max(acc, s.totalBytes), 0);

  for (const s of stages) {
    if (maxFiles > 0 && (s.totalFiles === 0 || s.totalBytes === 0)) {
      discrepancies.push({
        code: 'ZERO_SIZING_ON_NONEMPTY_REPO',
        stage: s.stage,
        totalFiles: s.totalFiles,
        totalBytes: s.totalBytes,
        expectedFiles: maxFiles,
        expectedBytes: maxBytes,
        message: `${s.stage} measured zero sizing (${s.totalFiles} files, ${s.totalBytes} bytes) while another stage measured ${maxFiles} files (${maxBytes} bytes).`,
      });
    }
  }

  for (let i = 1; i < stages.length; i += 1) {
    const prev = stages[0];
    const cur = stages[i];
    if (prev.totalFiles !== cur.totalFiles || prev.totalBytes !== cur.totalBytes) {
      discrepancies.push({
        code: 'INVENTORY_MISMATCH',
        leftStage: prev.stage,
        rightStage: cur.stage,
        left: { totalFiles: prev.totalFiles, totalBytes: prev.totalBytes },
        right: { totalFiles: cur.totalFiles, totalBytes: cur.totalBytes },
        message: `Inventory drift between ${prev.stage} (${prev.totalFiles} files / ${prev.totalBytes} B) and ${cur.stage} (${cur.totalFiles} files / ${cur.totalBytes} B).`,
      });
    }
  }

  return {
    reconciled: stages.length > 0 && discrepancies.length === 0 && maxFiles > 0 && maxBytes > 0,
    stages,
    totalFiles: maxFiles,
    totalBytes: maxBytes,
    discrepancies,
  };
}

/**
 * Evaluate whether a complete-audit claim is allowed or must be blocked.
 * Blocks on zero sizing, uncovered files, unread trust boundaries, missing
 * independent verdicts, or missing worker launch execution evidence.
 */
function evaluateCompleteAuditGate({
  plan = null,
  coverage = null,
  executionAccounting = null,
  boardAudits = [],
  inventoryReconciliation = null,
} = {}) {
  const blockers = [];

  const planTotalFiles =
    plan && (plan.inventorySummary || plan.coverageManifest || plan.workSizing)
      ? Number((plan.inventorySummary || plan.coverageManifest || plan.workSizing).totalFiles || 0)
      : null;
  const planTotalBytes =
    plan && (plan.inventorySummary || plan.coverageManifest || plan.workSizing)
      ? Number((plan.inventorySummary || plan.coverageManifest || plan.workSizing).totalBytes || 0)
      : null;

  if (plan && (planTotalFiles === 0 || planTotalBytes === 0)) {
    blockers.push({
      code: 'ZERO_SIZING',
      message: `Audit plan recorded zero sizing (${planTotalFiles} files, ${planTotalBytes} bytes).`,
    });
  }

  if (coverage && coverage.available) {
    if (coverage.totalFiles === 0 || coverage.totalBytes === 0) {
      blockers.push({
        code: 'ZERO_COVERAGE_INVENTORY',
        message: 'Coverage inventory recorded 0 files or 0 bytes.',
      });
    }
    const uncoveredCount = Array.isArray(coverage.uncoveredFiles)
      ? coverage.uncoveredFiles.length
      : (Array.isArray(coverage.untouchedFiles) ? coverage.untouchedFiles.length : 0) +
        (Number(coverage.partialReadFiles) || 0) +
        (Array.isArray(coverage.grepOnlyFiles) ? coverage.grepOnlyFiles.length : 0) +
        (Array.isArray(coverage.skippedFiles) ? coverage.skippedFiles.length : 0);
    if (uncoveredCount > 0) {
      blockers.push({
        code: 'UNCOVERED_FILES',
        count: uncoveredCount,
        message: `${uncoveredCount} eligible file(s) were not read in full (full=${coverage.fullReadFiles || 0}/${coverage.totalFiles || 0}, byteCoverage=${coverage.byteCoveragePct || 0}%).`,
      });
    }
    if (Array.isArray(coverage.unreadTrustBoundaryFiles) && coverage.unreadTrustBoundaryFiles.length > 0) {
      blockers.push({
        code: 'UNREAD_TRUST_BOUNDARIES',
        count: coverage.unreadTrustBoundaryFiles.length,
        message: `${coverage.unreadTrustBoundaryFiles.length} trust-boundary file(s) were not read in full.`,
      });
    }
  } else {
    blockers.push({
      code: 'MISSING_COVERAGE_MANIFEST',
      message: 'Coverage inventory/evidence is missing.',
    });
  }

  if (inventoryReconciliation && !inventoryReconciliation.reconciled) {
    blockers.push({
      code: 'INVENTORY_DISCREPANCY',
      count: (inventoryReconciliation.discrepancies || []).length,
      message: `Route/plan/report inventories did not reconcile (${(inventoryReconciliation.discrepancies || []).length} discrepancy).`,
    });
  }

  const audits = Array.isArray(boardAudits) ? boardAudits.filter(Boolean) : [];
  let openVerifierGates = 0;
  let missingVerifiersCount = 0;
  for (const a of audits) {
    if (a.gates && a.gates.verified1to4 === false) openVerifierGates += 1;
    if (Array.isArray(a.missingVerifiers)) missingVerifiersCount += a.missingVerifiers.length;
  }
  if (openVerifierGates > 0 || missingVerifiersCount > 0) {
    blockers.push({
      code: 'MISSING_INDEPENDENT_VERDICTS',
      count: missingVerifiersCount || openVerifierGates,
      message: `Independent verification gate is still open (${missingVerifiersCount} missing verifier(s) across ${openVerifierGates} wave(s)).`,
    });
  }

  if (executionAccounting && typeof executionAccounting === 'object') {
    if (executionAccounting.attributedHandles === 0 && executionAccounting.completedWorkers === 0) {
      blockers.push({
        code: 'NO_EXECUTION_EVIDENCE',
        message: 'Board(s) contain 0 non-coordinator worker or verifier posts and 0 verified worker completions.',
      });
    }
    if (executionAccounting.plannedWorkerRoles > 0 && executionAccounting.launchedWorkers === 0) {
      blockers.push({
        code: 'NO_LAUNCHED_WORKERS',
        message: `0 of ${executionAccounting.plannedWorkerRoles} planned worker role(s) have verified host launch evidence.`,
      });
    } else if (
      executionAccounting.plannedWorkerRoles > 0 &&
      executionAccounting.completedWorkers < executionAccounting.plannedWorkerRoles
    ) {
      blockers.push({
        code: 'INCOMPLETE_WORKERS',
        count: executionAccounting.plannedWorkerRoles - executionAccounting.completedWorkers,
        message: `Only ${executionAccounting.completedWorkers} of ${executionAccounting.plannedWorkerRoles} planned worker role(s) completed with verified host execution evidence.`,
      });
    }
    if (executionAccounting.failedLaunches > 0) {
      blockers.push({
        code: 'FAILED_LAUNCHES',
        count: executionAccounting.failedLaunches,
        message: `${executionAccounting.failedLaunches} worker/verifier launch(es) failed or were blocked.`,
      });
    }
    if (executionAccounting.soloNotes > 0 && executionAccounting.completedWorkers === 0) {
      blockers.push({
        code: 'SOLO_NOTES_ONLY',
        count: executionAccounting.soloNotes,
        message: `Board contains ${executionAccounting.soloNotes} solo-reviewer note(s) without independent worker execution.`,
      });
    }
    const requiredVerdicts =
      Number(executionAccounting.requiredVerifierVerdicts) || Number(executionAccounting.plannedVerifierRoles) || 0;
    if (
      requiredVerdicts > 0 &&
      executionAccounting.independentVerdicts < requiredVerdicts &&
      !blockers.some((b) => b.code === 'MISSING_INDEPENDENT_VERDICTS')
    ) {
      blockers.push({
        code: 'MISSING_INDEPENDENT_VERDICTS',
        count: requiredVerdicts - executionAccounting.independentVerdicts,
        message: `${executionAccounting.independentVerdicts} of ${requiredVerdicts} required independent verifier verdict(s) recorded.`,
      });
    }
    if (
      Array.isArray(executionAccounting.invalidatedVerifications) &&
      executionAccounting.invalidatedVerifications.length > 0
    ) {
      blockers.push({
        code: 'INVALIDATED_VERIFICATIONS',
        count: executionAccounting.invalidatedVerifications.length,
        message: `${executionAccounting.invalidatedVerifications.length} verifier approval(s) were invalidated by a newer worker output revision.`,
      });
    }
    if (executionAccounting.checkpointIncomplete) {
      blockers.push({
        code: 'INCOMPLETE_CHECKPOINT',
        count: Number(executionAccounting.checkpointPendingCount || 0),
        message: `Checkpoint is incomplete (${Number(executionAccounting.checkpointPendingCount || 0)} pending/partial assignment(s)).`,
      });
    }
    if (executionAccounting.planScopeMismatch) {
      const missingCount = Array.isArray(executionAccounting.missingPlannedWaveSlugs)
        ? executionAccounting.missingPlannedWaveSlugs.length
        : 1;
      blockers.push({
        code: 'SCOPE_MISMATCH',
        count: missingCount,
        message: `Supplied board(s) omit ${missingCount} planned wave(s) from the original requested scope.`,
      });
    }
    if (
      executionAccounting.reconciliation &&
      executionAccounting.reconciliation.reconciled === false
    ) {
      blockers.push({
        code: 'EXECUTION_RECONCILIATION_DISCREPANCY',
        count: (executionAccounting.reconciliation.discrepancies || []).length,
        message: `Execution accounting discrepancies detected (${(executionAccounting.reconciliation.discrepancies || []).length}).`,
      });
    }
  }

  return {
    completeAuditAllowed: blockers.length === 0,
    completeAuditBlocked: blockers.length > 0,
    blockers,
  };
}

module.exports = {
  COVERAGE_FORMAT_TEMPLATE,
  DEFAULT_MAX_AUDIT_FILES,
  DEFAULT_MAX_NECKBEARD_JSON_BYTES,
  DEFAULT_MAX_SHARD_BYTES,
  DEFAULT_LARGE_FILE_SPLIT_BYTES,
  DEFAULT_LOW_COVERAGE_THRESHOLD_PCT,
  UI_FILE_EXTENSIONS,
  detectHasWebUi,
  scanAuditTargetFiles,
  loadTrustBoundaryFiles,
  buildCoverageShards,
  parseCoverageEntries,
  parseCoverageFromBoard,
  mergeLineIntervals,
  computeCoverageSummary,
  isFileLocationCovered,
  reconcileAuditInventories,
  evaluateCompleteAuditGate,
};
