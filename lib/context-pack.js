'use strict';
/**
 * Zero-dependency Pre-Baked Graph Context Pack Builder (`lib/context-pack.js`)
 * for CrewFlashMob (`crew-flashmob pack`).
 *
 * Eliminates worker cold-start exploration turns (`ls` / `grep` / `Read`) by
 * deterministically pre-baking a bounded Context Pack (`<= 8192` bytes on stdout
 * JSON by default, or up to `16 KiB` written atomically to `--out <path>`):
 *   1. Target file metadata (`lines`, `bytes`, `trustBoundary`, `exists`).
 *   2. Exact 1-hop incoming callers (`rdeps`) and outgoing dependencies (`deps`)
 *      from `.crew/graph.json` (with static-import fallback & supplementation
 *      from `lib/funnel-audit.js`).
 *   3. Exported function/class/method/type/const signatures extracted via a
 *      strictly `O(N)` zero-backtracking line/character scanner (no full-file
 *      dump of implementation bodies).
 *   4. Matching test files (`test/*`, `tests/*`, `__tests__/*`, `*.test.*`,
 *      `*.spec.*`, `test_*.py`, `*_test.*` that import the target files).
 *
 * Security & Runtime Invariants:
 *   - Zero external npm dependencies (Node >= 18 stdlib only).
 *   - Fail-closed symlink rejection on `cwd`, target files/directories, `--plan`,
 *     `--graph` / `.crew/graph.json`, and `--out` via `lib/fs-safe.js`.
 *   - Atomic `0o600` writes for `--out` via `writeAtomicNoFollow`.
 *   - Zero workstation home-path leaks in returned or persisted JSON.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  FlashmobError,
  normalizePath,
  slugOk,
} = require('./flashmob');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  assertNoSymlinksInTree,
  getHomeDir,
  readRegularFileBounded,
  writeAtomicNoFollow,
} = require('./fs-safe');
const {
  loadTrustBoundaryFiles,
} = require('./audit-coverage');
const {
  extractStaticImportSpecifiers,
  resolveImportToRepoFile,
  scanStaticFileSignals,
  loadStage0Graph,
} = require('./funnel-audit');
const {
  MAX_PY_INIT_REEXPORTS,
  MAX_PY_CYCLE_WARNINGS,
  MAX_PY_DOC_REF_FILES,
  parsePythonModuleMetadata,
  detectPythonSourceRoots,
  resolvePythonImportTargets,
  buildPythonContextEnrichment,
} = require('./python-context');

const CONTEXT_PACK_SCHEMA_VERSION = 1;
const DEFAULT_PACK_STDOUT_MAX_BYTES = 8192;
const MAX_PACK_OUT_FILE_BYTES = 16384;
const MIN_PACK_MAX_BYTES = 512;

const MAX_PLAN_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TARGET_READ_BYTES = 2 * 1024 * 1024;
const MAX_SCAN_FILE_BYTES = 512 * 1024;
const MAX_WORKSPACE_SCAN_FILES = 3000;
const MAX_WORKSPACE_SCAN_TOTAL_BYTES = 32 * 1024 * 1024;
const MAX_WORKSPACE_SCAN_DEPTH = 20;
const MAX_SCAN_LINE_CHARS = 2048;
const MAX_SIGNATURE_CHARS = 180;
const MAX_EXPORTS_PER_TARGET = 48;
const MAX_METHODS_PER_CLASS = 12;
const MAX_NEIGHBOR_SIGNATURE_FILES = 8;
const MAX_EXPORTS_PER_NEIGHBOR = 10;
const MAX_GRAPH_MATCH_RESULTS = 12;
const MAX_GRAPH_SINK_RESULTS = 12;

let graphOwnerMod = null;
function loadGraphOwnerLazy() {
  if (!graphOwnerMod) {
    graphOwnerMod = require('./graph-owner');
  }
  return graphOwnerMod;
}

let toonFormatMod = null;
function loadToonFormatLazy() {
  if (!toonFormatMod) {
    toonFormatMod = require('./toon-format');
  }
  return toonFormatMod;
}

function truncateCompactSnippet(raw, maxLen = 120) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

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
  '.sloptimize',
  '.ai-audit',
  'rustygraphify-out',
  '.propellerhead-graph',
  'node_modules',
  'dist',
  'build',
  'target',
  'coverage',
  '.nyc_output',
  '__pycache__',
  '.venv',
  'venv',
  '.next',
  '.turbo',
]);

const OPERATIONAL_SCRATCH_PREFIXES = Object.freeze([
  '.crew/',
  '.local/',
  '.maestro/',
  '.claude/',
  '.codex/',
  '.cursor/',
  '.gemini/',
  '.grok/',
  '.worktrees/',
  'worktrees/',
  'node_modules/',
  '.git/',
  'rustygraphify-out/',
  '.propellerhead-graph/',
]);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.webp', '.avif', '.tiff', '.tif', '.icns',
  '.woff', '.woff2', '.ttf', '.otf', '.eot',
  '.mp3', '.mp4', '.wav', '.ogg', '.flac', '.aac', '.webm', '.mov', '.avi', '.mkv',
  '.zip', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.7z', '.rar', '.jar', '.whl',
  '.exe', '.dll', '.so', '.dylib', '.a', '.lib', '.o', '.obj', '.pyc', '.pyo', '.pyd', '.class', '.wasm', '.node',
  '.sqlite', '.sqlite3', '.db', '.pdf', '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.parquet', '.onnx', '.pt', '.pth', '.safetensors', '.gguf', '.bin', '.dat', '.pak', '.lockb',
]);

const IMPORT_SCAN_EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.mts', '.cts',
  '.py', '.rs', '.go',
]);

const JS_TS_EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '.mts', '.cts',
]);

const JS_CONTROL_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'do', 'switch', 'case', 'catch', 'finally',
  'try', 'return', 'throw', 'new', 'delete', 'typeof', 'void', 'yield',
  'await', 'import', 'export', 'function', 'class', 'const', 'let', 'var',
  'interface', 'type', 'enum', 'namespace', 'module', 'declare',
]);

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function hasDotDotSegment(rawPath) {
  const str = String(rawPath ?? '');
  let start = 0;
  for (let i = 0; i <= str.length; i += 1) {
    const ch = i < str.length ? str.charCodeAt(i) : 47;
    if (ch === 47 || ch === 92) {
      if (i - start === 2 && str.charCodeAt(start) === 46 && str.charCodeAt(start + 1) === 46) {
        return true;
      }
      start = i + 1;
    }
  }
  return false;
}

function isAsciiIdentStart(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isAsciiIdentPart(code) {
  return isAsciiIdentStart(code) || (code >= 48 && code <= 57);
}

function isAsciiUpper(code) {
  return code >= 65 && code <= 90;
}

function readLeadingIdentifier(str, startIdx = 0) {
  let i = startIdx;
  while (i < str.length && (str.charCodeAt(i) === 32 || str.charCodeAt(i) === 9)) i += 1;
  if (i >= str.length || !isAsciiIdentStart(str.charCodeAt(i))) return null;
  const idStart = i;
  i += 1;
  while (i < str.length && isAsciiIdentPart(str.charCodeAt(i))) i += 1;
  return { name: str.slice(idStart, i), nextIdx: i };
}

function collapseSpacesBounded(raw, maxLen = MAX_SIGNATURE_CHARS) {
  const str = String(raw ?? '').trim();
  if (!str) return '';
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) {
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

function countTextLines(content) {
  if (typeof content !== 'string' || content.length === 0) return 0;
  let lf = 0;
  for (let i = 0; i < content.length; i += 1) {
    if (content.charCodeAt(i) === 10) lf += 1;
  }
  return content.charCodeAt(content.length - 1) === 10 ? lf : lf + 1;
}

function isBinaryPath(relPath) {
  const ext = path.posix.extname(String(relPath || '')).toLowerCase();
  return BINARY_EXTENSIONS.has(ext);
}

function isOperationalScratchPath(relPath) {
  const lower = String(relPath || '').toLowerCase();
  for (const prefix of OPERATIONAL_SCRATCH_PREFIXES) {
    if (lower.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * Return true when `relPath` is a test or spec file (`test/*`, `tests/*`,
 * `__tests__/*`, `*.test.*`, `*.spec.*`, `test_*.py`, `*_test.{py,go,rs}`).
 */
function isTestFilePath(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  const lower = relPath.toLowerCase();
  if (
    lower.includes('/fixtures/') ||
    lower.startsWith('fixtures/') ||
    lower.includes('/__snapshots__/') ||
    lower.includes('/__mocks__/')
  ) {
    return false;
  }
  const base = path.posix.basename(lower);
  const ext = path.posix.extname(base);
  if (ext === '.md' || ext === '.txt' || ext === '.json' || ext === '.snap') {
    return false;
  }
  if (
    base.includes('.test.') ||
    base.includes('.spec.') ||
    (ext === '.py' && (base.startsWith('test_') || base.endsWith('_test.py'))) ||
    base.endsWith('_test.go') ||
    base.endsWith('_test.rs')
  ) {
    return true;
  }
  return (
    lower.startsWith('test/') ||
    lower.startsWith('tests/') ||
    lower.startsWith('__tests__/') ||
    lower.startsWith('spec/') ||
    lower.startsWith('specs/') ||
    lower.includes('/test/') ||
    lower.includes('/tests/') ||
    lower.includes('/__tests__/') ||
    lower.includes('/spec/') ||
    lower.includes('/specs/')
  );
}

function scrubHomePathForDisplay(rawPath, env = process.env) {
  if (typeof rawPath !== 'string' || !rawPath) return rawPath;
  let out = rawPath.split(path.sep).join('/');
  const candidates = new Set();
  const envHome = getHomeDir(env);
  if (envHome) candidates.add(envHome.split(path.sep).join('/'));
  try {
    const osHome = os.homedir();
    if (osHome) candidates.add(osHome.split(path.sep).join('/'));
  } catch {
    // Ignore os.homedir errors
  }
  try {
    const info = os.userInfo();
    if (info && info.homedir) candidates.add(info.homedir.split(path.sep).join('/'));
  } catch {
    // Ignore os.userInfo errors
  }
  for (const home of candidates) {
    const clean = home.endsWith('/') && home.length > 1 ? home.slice(0, -1) : home;
    if (clean && clean.length > 1 && out.startsWith(`${clean}/`)) {
      out = `~/${out.slice(clean.length + 1)}`;
    } else if (clean && clean.length > 1 && out === clean) {
      out = '~';
    }
  }
  return out;
}

/**
 * Strip `// ...` and inline `/* ... *\/` comments from a single source line
 * while respecting string literals and tracking multiline block-comment state.
 */
function stripCommentsAndTrackBraces(rawLine, state) {
  const line = rawLine.length > MAX_SCAN_LINE_CHARS ? rawLine.slice(0, MAX_SCAN_LINE_CHARS) : rawLine;
  let codeOut = '';
  let braceDelta = 0;
  let i = 0;

  while (i < line.length) {
    if (state.inBlockComment) {
      const closeIdx = line.indexOf('*/', i);
      if (closeIdx === -1) {
        return { code: codeOut, braceDelta };
      }
      state.inBlockComment = false;
      i = closeIdx + 2;
      codeOut += ' ';
      continue;
    }

    if (state.inTemplateString) {
      const ch = line[i];
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '`') {
        state.inTemplateString = false;
      }
      i += 1;
      continue;
    }

    const ch = line[i];
    const next = i + 1 < line.length ? line[i + 1] : '';

    if (ch === '/' && next === '/') {
      break;
    }
    if (ch === '/' && next === '*') {
      const closeIdx = line.indexOf('*/', i + 2);
      if (closeIdx === -1) {
        state.inBlockComment = true;
        break;
      }
      codeOut += ' ';
      i = closeIdx + 2;
      continue;
    }
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      codeOut += quote;
      i += 1;
      while (i < line.length) {
        if (line[i] === '\\') {
          codeOut += line.slice(i, Math.min(line.length, i + 2));
          i += 2;
          continue;
        }
        codeOut += line[i];
        if (line[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '`') {
      codeOut += '`';
      i += 1;
      let closed = false;
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2;
          continue;
        }
        if (line[i] === '`') {
          codeOut += '`';
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        state.inTemplateString = true;
      }
      continue;
    }

    if (ch === '{') braceDelta += 1;
    else if (ch === '}') braceDelta -= 1;
    codeOut += ch;
    i += 1;
  }

  return { code: codeOut, braceDelta };
}

/**
 * Join up to `maxLookahead` cleaned code lines starting at `startIdx` to form
 * a single-line signature header without dumping function/class bodies.
 */
function collectHeaderSignature(cleanedLines, startIdx, mode = 'block', maxLookahead = 6) {
  let combined = '';
  let parenDepth = 0;
  let sawOpenParen = false;
  const limit = Math.min(cleanedLines.length, startIdx + maxLookahead);

  for (let idx = startIdx; idx < limit; idx += 1) {
    const piece = cleanedLines[idx].trim();
    if (!piece) {
      if (idx > startIdx) break;
      continue;
    }
    if (!combined) {
      combined = piece;
    } else if (combined.endsWith('(')) {
      combined = `${combined}${piece}`;
    } else if (piece.startsWith(')')) {
      const base = combined.endsWith(',') ? combined.slice(0, -1).trimEnd() : combined;
      combined = `${base}${piece}`;
    } else {
      combined = `${combined} ${piece}`;
    }

    for (let k = 0; k < piece.length; k += 1) {
      const ch = piece[k];
      if (ch === '(') {
        parenDepth += 1;
        sawOpenParen = true;
      } else if (ch === ')') {
        if (parenDepth > 0) parenDepth -= 1;
      }
    }

    if (mode === 'type') {
      const semiIdx = combined.indexOf(';');
      if (semiIdx !== -1) {
        combined = combined.slice(0, semiIdx);
        break;
      }
      if (idx >= startIdx + 2) break;
    } else if (mode === 'const') {
      break;
    } else {
      // 'block' mode: function / class / interface / enum / method
      if ((!sawOpenParen || parenDepth === 0) && combined.includes('{')) {
        // Trim body starting at the opening `{` after parameter list
        let cutIdx = -1;
        let pDepth = 0;
        let angleDepth = 0;
        for (let k = 0; k < combined.length; k += 1) {
          const c = combined[k];
          if (c === '(') pDepth += 1;
          else if (c === ')' && pDepth > 0) pDepth -= 1;
          else if (c === '<') angleDepth += 1;
          else if (c === '>' && angleDepth > 0 && combined[k - 1] !== '=') angleDepth -= 1;
          else if (c === '{' && pDepth === 0 && angleDepth === 0) {
            cutIdx = k;
            break;
          }
        }
        if (cutIdx !== -1) {
          combined = combined.slice(0, cutIdx);
          break;
        }
      }
      if (combined.endsWith(';')) {
        combined = combined.slice(0, -1);
        break;
      }
    }
  }

  return collapseSpacesBounded(combined, MAX_SIGNATURE_CHARS);
}

function summarizeConstDeclaration(afterKwText, displayPrefix) {
  const afterKw = String(afterKwText ?? '').trim();
  const prefix = String(displayPrefix ?? '');
  // Destructured declaration: `const { a, b: c } = ...`
  if (afterKw.startsWith('{')) {
    const closeIdx = afterKw.indexOf('}');
    if (closeIdx > 1) {
      const inner = afterKw.slice(1, closeIdx);
      const names = [];
      for (const part of inner.split(',')) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const colonIdx = trimmed.indexOf(':');
        const targetPart = colonIdx !== -1 ? trimmed.slice(colonIdx + 1).trim() : trimmed;
        const eqIdx = targetPart.indexOf('=');
        const rawName = (eqIdx !== -1 ? targetPart.slice(0, eqIdx) : targetPart).trim();
        const id = readLeadingIdentifier(rawName, 0);
        if (id && id.name) names.push(id.name);
      }
      return { destructuredNames: names, name: null, sig: null };
    }
    return { destructuredNames: [], name: null, sig: null };
  }

  const id = readLeadingIdentifier(afterKw, 0);
  if (!id) return { destructuredNames: [], name: null, sig: null };
  const name = id.name;
  let rest = afterKw.slice(id.nextIdx).trim();

  // Optional TypeScript type annotation `: SomeType = ...`
  let typePart = '';
  const eqIdx = rest.indexOf('=');
  if (rest.startsWith(':') && eqIdx > 1) {
    typePart = collapseSpacesBounded(rest.slice(0, eqIdx), 72);
    rest = rest.slice(eqIdx).trim();
  }

  if (!rest.startsWith('=')) {
    return {
      destructuredNames: [],
      name,
      sig: collapseSpacesBounded(`${prefix}${name}${typePart}`, MAX_SIGNATURE_CHARS),
    };
  }

  let rhs = rest.slice(1).trim();
  if (rhs.endsWith(';')) rhs = rhs.slice(0, -1).trim();

  // Arrow function signature: `const foo = async (a, b) => { ... }`
  const arrowIdx = rhs.indexOf('=>');
  if (arrowIdx !== -1 && (rhs.startsWith('(') || rhs.startsWith('async ') || rhs.startsWith('async(') || rhs.startsWith('<'))) {
    const arrowHeader = rhs.slice(0, arrowIdx + 2).trim();
    return {
      destructuredNames: [],
      name,
      sig: collapseSpacesBounded(`${prefix}${name}${typePart} = ${arrowHeader}`, MAX_SIGNATURE_CHARS),
    };
  }

  // Numeric / boolean scalar literal (`8192`, `true`, `false`) vs strings/objects/arrays
  const isNumericLiteral = /^-?\d+(?:\.\d+)?$/.test(rhs);
  if (isNumericLiteral || rhs === 'true' || rhs === 'false') {
    return {
      destructuredNames: [],
      name,
      sig: collapseSpacesBounded(`${prefix}${name}${typePart} = ${rhs}`, MAX_SIGNATURE_CHARS),
    };
  }

  return {
    destructuredNames: [],
    name,
    sig: collapseSpacesBounded(`${prefix}${name}${typePart}`, MAX_SIGNATURE_CHARS),
  };
}

function parseJsClassMethodHeader(trimmedLine, cleanedLines, lineIdx, className) {
  if (!trimmedLine || trimmedLine.startsWith('//') || trimmedLine.startsWith('*')) return null;
  if (
    trimmedLine.startsWith('private ') ||
    trimmedLine.startsWith('protected ') ||
    trimmedLine.startsWith('#')
  ) {
    return null;
  }

  let cursor = trimmedLine;
  const prefixes = ['public ', 'static ', 'readonly ', 'override ', 'abstract ', 'async ', 'get ', 'set '];
  let prefixLabels = [];
  let changed = true;
  while (changed) {
    changed = false;
    for (const p of prefixes) {
      if (cursor.startsWith(p)) {
        const label = p.trim();
        if (label === 'static' || label === 'async' || label === 'get' || label === 'set') {
          prefixLabels.push(label);
        }
        cursor = cursor.slice(p.length).trimStart();
        changed = true;
      }
    }
  }

  if (cursor.startsWith('#') || cursor.startsWith('_')) return null;
  const id = readLeadingIdentifier(cursor, 0);
  if (!id || JS_CONTROL_KEYWORDS.has(id.name)) return null;

  let afterName = cursor.slice(id.nextIdx).trimStart();
  if (afterName.startsWith('<')) {
    // Generic method `foo<T>(x: T)`
    let depth = 0;
    let k = 0;
    while (k < afterName.length) {
      if (afterName[k] === '<') depth += 1;
      else if (afterName[k] === '>') {
        depth -= 1;
        if (depth === 0) {
          k += 1;
          break;
        }
      }
      k += 1;
    }
    afterName = afterName.slice(k).trimStart();
  }
  if (!afterName.startsWith('(')) return null;

  const rawSig = collectHeaderSignature(cleanedLines, lineIdx, 'block', 5);
  // Strip visibility modifiers from rawSig and namespace with ClassName
  let cleanMethod = rawSig;
  for (const vis of ['public ', 'override ', 'abstract ']) {
    if (cleanMethod.startsWith(vis)) cleanMethod = cleanMethod.slice(vis.length).trimStart();
  }
  const prefixText = prefixLabels.includes('static') ? `${className}.` : `${className}#`;
  const nameIdx = cleanMethod.indexOf(id.name);
  const tail = nameIdx !== -1 ? cleanMethod.slice(nameIdx) : cleanMethod;
  const asyncPrefix = prefixLabels.includes('async') && !tail.startsWith('async ') ? 'async ' : '';
  return collapseSpacesBounded(`${asyncPrefix}${prefixText}${tail}`, MAX_SIGNATURE_CHARS);
}

function parseBracedExportObjectEntries(cleanedLines, startLineIdx, openBraceOffsetInStartLine) {
  const entries = [];
  let depth = 0;
  let tokenBuf = '';
  let tokenLine = startLineIdx + 1;
  let started = false;

  const flushToken = () => {
    const raw = tokenBuf.trim();
    tokenBuf = '';
    if (!raw || raw.startsWith('...')) return;
    // Handle `key: value`, `key(args) {`, or shorthand `key`
    const parenIdx = raw.indexOf('(');
    const colonIdx = raw.indexOf(':');
    if (parenIdx > 0 && (colonIdx === -1 || parenIdx < colonIdx)) {
      const id = readLeadingIdentifier(raw, 0);
      if (id) {
        entries.push({ exported: id.name, local: null, inlineSig: collapseSpacesBounded(`function ${raw}`, MAX_SIGNATURE_CHARS), line: tokenLine });
      }
      return;
    }
    if (colonIdx > 0) {
      const leftId = readLeadingIdentifier(raw.slice(0, colonIdx), 0);
      const rhs = raw.slice(colonIdx + 1).trim();
      if (!leftId) return;
      if (rhs.startsWith('function') || rhs.startsWith('async ') || rhs.startsWith('(')) {
        entries.push({
          exported: leftId.name,
          local: null,
          inlineSig: collapseSpacesBounded(`export ${leftId.name} = ${rhs}`, MAX_SIGNATURE_CHARS),
          line: tokenLine,
        });
        return;
      }
      const rightId = readLeadingIdentifier(rhs, 0);
      entries.push({
        exported: leftId.name,
        local: rightId ? rightId.name : null,
        inlineSig: null,
        line: tokenLine,
      });
      return;
    }
    // `foo as bar` (ESM `export { foo as bar }`) or shorthand `foo`
    const asIdx = raw.indexOf(' as ');
    if (asIdx > 0) {
      const localId = readLeadingIdentifier(raw.slice(0, asIdx), 0);
      const expId = readLeadingIdentifier(raw.slice(asIdx + 4), 0);
      if (expId) {
        entries.push({
          exported: expId.name,
          local: localId ? localId.name : expId.name,
          inlineSig: null,
          line: tokenLine,
        });
      }
      return;
    }
    const id = readLeadingIdentifier(raw, 0);
    if (id) {
      entries.push({ exported: id.name, local: id.name, inlineSig: null, line: tokenLine });
    }
  };

  const maxEnd = Math.min(cleanedLines.length, startLineIdx + 240);
  for (let idx = startLineIdx; idx < maxEnd; idx += 1) {
    const line = idx === startLineIdx ? cleanedLines[idx].slice(openBraceOffsetInStartLine) : cleanedLines[idx];
    for (let k = 0; k < line.length; k += 1) {
      const ch = line[k];
      if (ch === '{') {
        depth += 1;
        started = true;
        if (depth === 1) {
          tokenLine = idx + 1;
          continue;
        }
      } else if (ch === '}') {
        if (depth === 1) {
          flushToken();
          return entries;
        }
        if (depth > 1) depth -= 1;
      }
      if (!started) continue;
      if (depth === 1 && ch === ',') {
        flushToken();
        tokenLine = idx + 1;
      } else if (depth >= 1) {
        if (!tokenBuf.trim()) tokenLine = idx + 1;
        if (tokenBuf.length < 220) tokenBuf += ch;
      }
    }
    if (started && depth === 1 && tokenBuf.length < 220) {
      tokenBuf += ' ';
    }
  }
  if (tokenBuf.trim()) flushToken();
  return entries;
}

function extractJsTsSignatures(content, maxSignatures) {
  const rawLines = content.replace(/\r\n/g, '\n').split('\n');
  const commentState = { inBlockComment: false, inTemplateString: false };
  const cleanedLines = new Array(rawLines.length);
  const braceDeltas = new Array(rawLines.length);

  for (let i = 0; i < rawLines.length; i += 1) {
    const res = stripCommentsAndTrackBraces(rawLines[i], commentState);
    cleanedLines[i] = res.code;
    braceDeltas[i] = res.braceDelta;
  }

  const topDecls = new Map(); // name -> { line, sig, classMethods[] }
  const collected = []; // { line, text, key }
  const seenKeys = new Set();

  const addSignature = (line, text, dedupKey = null) => {
    if (!text) return;
    const key = dedupKey || text;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    collected.push({ line, text: `L${line}: ${text}` });
  };

  let braceDepth = 0;
  let activeClass = null; // { name, exported, methods: [{ line, sig }], baseDepth }
  const exportObjectBlocks = []; // { startIdx, braceOffset, isEsm }

  for (let i = 0; i < cleanedLines.length; i += 1) {
    const lineNo = i + 1;
    const cleaned = cleanedLines[i];
    const trimmed = cleaned.trim();
    const depthAtLineStart = braceDepth;

    if (activeClass && depthAtLineStart === activeClass.baseDepth + 1 && activeClass.methods.length < MAX_METHODS_PER_CLASS) {
      const methodSig = parseJsClassMethodHeader(trimmed, cleanedLines, i, activeClass.name);
      if (methodSig) {
        activeClass.methods.push({ line: lineNo, sig: methodSig });
      }
    }

    if (trimmed && depthAtLineStart === 0) {
      // 1. Direct ESM / TypeScript `export ...`
      if (trimmed.startsWith('export ')) {
        let rest = trimmed.slice(7).trimStart();
        let isDefault = false;
        if (rest.startsWith('default ')) {
          isDefault = true;
          rest = rest.slice(8).trimStart();
        }
        if (rest.startsWith('declare ')) {
          rest = rest.slice(8).trimStart();
        }

        if (
          rest.startsWith('function ') ||
          rest.startsWith('function*') ||
          rest.startsWith('async function ') ||
          rest.startsWith('async function*')
        ) {
          const sig = collectHeaderSignature(cleanedLines, i, 'block', 6);
          addSignature(lineNo, sig);
        } else if (rest.startsWith('class ') || rest.startsWith('abstract class ')) {
          const sig = collectHeaderSignature(cleanedLines, i, 'block', 5);
          addSignature(lineNo, sig);
          const clsOffset = rest.startsWith('abstract class ') ? 15 : 6;
          const id = readLeadingIdentifier(rest, clsOffset);
          if (id) {
            activeClass = { name: id.name, exported: true, methods: [], baseDepth: 0 };
          }
        } else if (rest.startsWith('interface ')) {
          const sig = collectHeaderSignature(cleanedLines, i, 'block', 4);
          addSignature(lineNo, sig);
        } else if (rest.startsWith('type ')) {
          if (rest.startsWith('type {')) {
            const sig = collectHeaderSignature(cleanedLines, i, 'type', 4);
            addSignature(lineNo, sig);
          } else {
            const sig = collectHeaderSignature(cleanedLines, i, 'type', 3);
            addSignature(lineNo, sig);
          }
        } else if (rest.startsWith('enum ') || rest.startsWith('const enum ')) {
          const sig = collectHeaderSignature(cleanedLines, i, 'block', 3);
          addSignature(lineNo, sig);
        } else if (rest.startsWith('const ') || rest.startsWith('let ') || rest.startsWith('var ')) {
          const kw = rest.startsWith('const ') ? 'const ' : rest.startsWith('let ') ? 'let ' : 'var ';
          const fullHeader = collectHeaderSignature(cleanedLines, i, 'block', 4);
          const kwIdx = fullHeader.indexOf(kw);
          const parsedConst = kwIdx !== -1
            ? summarizeConstDeclaration(fullHeader.slice(kwIdx + kw.length), `export ${kw}`)
            : { sig: collapseSpacesBounded(trimmed, MAX_SIGNATURE_CHARS) };
          if (parsedConst.sig) {
            addSignature(lineNo, parsedConst.sig);
          }
        } else if (rest.startsWith('*')) {
          const sig = collectHeaderSignature(cleanedLines, i, 'type', 2);
          addSignature(lineNo, sig);
        } else if (rest.startsWith('{')) {
          // Distinguish `export { a, b } from './mod'` vs local `export { a, b }`
          const joined = collectHeaderSignature(cleanedLines, i, 'type', 6);
          if (joined.includes(' from ')) {
            addSignature(lineNo, joined);
          } else {
            const braceIdx = cleaned.indexOf('{');
            if (braceIdx !== -1) {
              exportObjectBlocks.push({ startIdx: i, braceOffset: braceIdx, isEsm: true });
            }
          }
        } else if (isDefault) {
          const id = readLeadingIdentifier(rest, 0);
          if (id) {
            exportObjectBlocks.push({ defaultIdent: id.name, line: lineNo });
          } else {
            addSignature(lineNo, collapseSpacesBounded(trimmed, MAX_SIGNATURE_CHARS));
          }
        }
      } else if (trimmed.startsWith('module.exports') || trimmed.startsWith('exports.')) {
        // 2. CommonJS `module.exports` / `exports.<name>`
        if (trimmed.startsWith('exports.')) {
          const id = readLeadingIdentifier(trimmed, 8);
          if (id) {
            const eqIdx = trimmed.indexOf('=', 8 + id.name.length);
            const rhs = eqIdx !== -1 ? trimmed.slice(eqIdx + 1).trim() : '';
            if (rhs.startsWith('function') || rhs.startsWith('async ')) {
              const sig = collectHeaderSignature(cleanedLines, i, 'block', 5);
              addSignature(lineNo, sig, `cjs:${id.name}`);
            } else {
              const rhsId = readLeadingIdentifier(rhs, 0);
              if (rhsId && rhs === rhsId.name) {
                exportObjectBlocks.push({ singleEntry: { exported: id.name, local: rhsId.name, line: lineNo } });
              } else {
                const fullRhsHeader = collectHeaderSignature(cleanedLines, i, 'block', 4);
                const fullEqIdx = fullRhsHeader.indexOf('=');
                const effectiveRhs = fullEqIdx !== -1 ? fullRhsHeader.slice(fullEqIdx + 1).trim() : rhs;
                const parsed = summarizeConstDeclaration(`${id.name} = ${effectiveRhs}`, 'exports.');
                addSignature(lineNo, parsed.sig || `exports.${id.name}`, `cjs:${id.name}`);
              }
            }
          }
        } else {
          // `module.exports ...`
          const afterMe = trimmed.slice(14).trimStart();
          if (afterMe.startsWith('.')) {
            const id = readLeadingIdentifier(afterMe, 1);
            if (id) {
              const eqIdx = afterMe.indexOf('=', 1 + id.name.length);
              const rhs = eqIdx !== -1 ? afterMe.slice(eqIdx + 1).trim() : '';
              const rhsId = readLeadingIdentifier(rhs, 0);
              if (rhsId && (rhs === rhsId.name || rhs === `${rhsId.name};`)) {
                exportObjectBlocks.push({ singleEntry: { exported: id.name, local: rhsId.name, line: lineNo } });
              } else {
                const sig = collectHeaderSignature(cleanedLines, i, 'block', 5);
                addSignature(lineNo, sig, `cjs:${id.name}`);
              }
            }
          } else if (afterMe.startsWith('=')) {
            const rhs = afterMe.slice(1).trimStart();
            if (rhs.startsWith('{')) {
              const eqIdx = cleaned.indexOf('=');
              const braceIdx = cleaned.indexOf('{', eqIdx !== -1 ? eqIdx : 0);
              if (braceIdx !== -1) {
                exportObjectBlocks.push({ startIdx: i, braceOffset: braceIdx, isEsm: false });
              }
            } else if (rhs.startsWith('function') || rhs.startsWith('async ') || rhs.startsWith('class ')) {
              const sig = collectHeaderSignature(cleanedLines, i, 'block', 5);
              addSignature(lineNo, sig, 'cjs:default');
            } else {
              const rhsId = readLeadingIdentifier(rhs, 0);
              if (rhsId) {
                exportObjectBlocks.push({ defaultIdent: rhsId.name, line: lineNo });
              }
            }
          }
        }
      } else {
        // 3. Top-level non-exported declaration (indexed in `topDecls` for `module.exports = { ... }` / `export { ... }`)
        if (
          trimmed.startsWith('function ') ||
          trimmed.startsWith('function*') ||
          trimmed.startsWith('async function ') ||
          trimmed.startsWith('async function*')
        ) {
          const fnIdx = trimmed.indexOf('function');
          let afterFn = trimmed.slice(fnIdx + 8).trimStart();
          if (afterFn.startsWith('*')) afterFn = afterFn.slice(1).trimStart();
          const id = readLeadingIdentifier(afterFn, 0);
          if (id) {
            const sig = collectHeaderSignature(cleanedLines, i, 'block', 6);
            topDecls.set(id.name, { line: lineNo, sig, classMethods: [] });
          }
        } else if (trimmed.startsWith('class ') || trimmed.startsWith('abstract class ')) {
          const clsOffset = trimmed.startsWith('abstract class ') ? 15 : 6;
          const id = readLeadingIdentifier(trimmed, clsOffset);
          if (id) {
            const sig = collectHeaderSignature(cleanedLines, i, 'block', 5);
            const rec = { line: lineNo, sig, classMethods: [] };
            topDecls.set(id.name, rec);
            activeClass = { name: id.name, exported: false, declRecord: rec, methods: [], baseDepth: 0 };
          }
        } else if (trimmed.startsWith('interface ')) {
          const id = readLeadingIdentifier(trimmed, 10);
          if (id) {
            const sig = collectHeaderSignature(cleanedLines, i, 'block', 4);
            topDecls.set(id.name, { line: lineNo, sig, classMethods: [] });
          }
        } else if (trimmed.startsWith('type ')) {
          const id = readLeadingIdentifier(trimmed, 5);
          if (id) {
            const sig = collectHeaderSignature(cleanedLines, i, 'type', 3);
            topDecls.set(id.name, { line: lineNo, sig, classMethods: [] });
          }
        } else if (trimmed.startsWith('const ') || trimmed.startsWith('let ') || trimmed.startsWith('var ')) {
          const kw = trimmed.startsWith('const ') ? 'const ' : trimmed.startsWith('let ') ? 'let ' : 'var ';
          const fullHeader = collectHeaderSignature(cleanedLines, i, 'block', 4);
          const parsed = summarizeConstDeclaration(fullHeader.slice(kw.length), kw);
          if (parsed.name && parsed.sig) {
            topDecls.set(parsed.name, { line: lineNo, sig: parsed.sig, classMethods: [] });
          } else if (parsed.destructuredNames && parsed.destructuredNames.length > 0) {
            for (const dName of parsed.destructuredNames) {
              if (!topDecls.has(dName)) {
                topDecls.set(dName, { line: lineNo, sig: `${kw.trim()} ${dName}`, classMethods: [] });
              }
            }
          }
        }
      }
    }

    braceDepth = Math.max(0, braceDepth + braceDeltas[i]);
    if (activeClass && braceDepth <= activeClass.baseDepth && braceDeltas[i] < 0) {
      if (activeClass.exported) {
        for (const m of activeClass.methods) {
          addSignature(m.line, m.sig, `method:${m.sig}`);
        }
      } else if (activeClass.declRecord) {
        activeClass.declRecord.classMethods = activeClass.methods;
      }
      activeClass = null;
    }
  }

  // Resolve deferred `module.exports = { ... }` / `export { ... }` blocks against `topDecls`
  const emitResolvedEntry = (exported, local, inlineSig, fallbackLine) => {
    if (inlineSig) {
      addSignature(fallbackLine, inlineSig, `exp:${exported}`);
      return;
    }
    const decl = local ? topDecls.get(local) : null;
    if (decl) {
      const aliasSuffix = exported && local && exported !== local ? ` (as ${exported})` : '';
      addSignature(decl.line, `${decl.sig}${aliasSuffix}`, `exp:${exported}`);
      if (Array.isArray(decl.classMethods)) {
        for (const m of decl.classMethods) {
          addSignature(m.line, m.sig, `method:${m.sig}`);
        }
      }
    } else if (exported) {
      addSignature(fallbackLine, `export ${exported}`, `exp:${exported}`);
    }
  };

  for (const blk of exportObjectBlocks) {
    if (blk.defaultIdent) {
      emitResolvedEntry(blk.defaultIdent, blk.defaultIdent, null, blk.line);
    } else if (blk.singleEntry) {
      const e = blk.singleEntry;
      emitResolvedEntry(e.exported, e.local, null, e.line);
    } else {
      const entries = parseBracedExportObjectEntries(cleanedLines, blk.startIdx, blk.braceOffset);
      for (const e of entries) {
        emitResolvedEntry(e.exported, e.local, e.inlineSig, e.line);
      }
    }
  }

  collected.sort((a, b) => a.line - b.line || lexCompare(a.text, b.text));
  return collected.slice(0, maxSignatures).map((item) => item.text);
}

function extractPythonSignatures(content, maxSignatures) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const results = [];
  let activeClass = null;

  // Optional `__all__ = [...]` filter
  let dunderAll = null;
  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i].length > MAX_SCAN_LINE_CHARS ? lines[i].slice(0, MAX_SCAN_LINE_CHARS) : lines[i];
    if (raw.startsWith('__all__')) {
      const joined = lines.slice(i, Math.min(lines.length, i + 12)).join(' ');
      const openBracket = joined.indexOf('[');
      const closeBracket = openBracket !== -1 ? joined.indexOf(']', openBracket + 1) : -1;
      const openParen = openBracket === -1 ? joined.indexOf('(') : -1;
      const closeParen = openParen !== -1 ? joined.indexOf(')', openParen + 1) : -1;
      const start = openBracket !== -1 ? openBracket + 1 : openParen !== -1 ? openParen + 1 : -1;
      const end = closeBracket !== -1 ? closeBracket : closeParen !== -1 ? closeParen : -1;
      if (start !== -1 && end > start) {
        dunderAll = new Set();
        for (const item of joined.slice(start, end).split(',')) {
          const clean = item.trim().replace(/^['"]|['"]$/g, '');
          if (clean) dunderAll.add(clean);
        }
      }
      break;
    }
  }

  const collectPyHeader = (startIdx) => {
    let acc = '';
    let parenDepth = 0;
    const limit = Math.min(lines.length, startIdx + 6);
    for (let j = startIdx; j < limit; j += 1) {
      let piece = lines[j];
      if (piece.length > MAX_SCAN_LINE_CHARS) piece = piece.slice(0, MAX_SCAN_LINE_CHARS);
      const hashIdx = piece.indexOf('#');
      if (hashIdx !== -1) piece = piece.slice(0, hashIdx);
      const t = piece.trim();
      if (!t) continue;
      acc = acc ? `${acc} ${t}` : t;
      for (let k = 0; k < t.length; k += 1) {
        if (t[k] === '(') parenDepth += 1;
        else if (t[k] === ')' && parenDepth > 0) parenDepth -= 1;
      }
      if (parenDepth === 0 && t.endsWith(':')) {
        acc = acc.slice(0, -1);
        break;
      }
    }
    return collapseSpacesBounded(acc, MAX_SIGNATURE_CHARS);
  };

  for (let i = 0; i < lines.length && results.length < maxSignatures; i += 1) {
    const raw = lines[i].length > MAX_SCAN_LINE_CHARS ? lines[i].slice(0, MAX_SCAN_LINE_CHARS) : lines[i];
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const isTopLevel = raw.charCodeAt(0) !== 32 && raw.charCodeAt(0) !== 9;
    if (isTopLevel) {
      activeClass = null;
      if (raw.startsWith('def ') || raw.startsWith('async def ')) {
        const offset = raw.startsWith('async def ') ? 10 : 4;
        const id = readLeadingIdentifier(raw, offset);
        if (!id) continue;
        if (dunderAll ? !dunderAll.has(id.name) : id.name.startsWith('_')) continue;
        results.push(`L${i + 1}: ${collectPyHeader(i)}`);
      } else if (raw.startsWith('class ')) {
        const id = readLeadingIdentifier(raw, 6);
        if (!id) continue;
        if (dunderAll ? !dunderAll.has(id.name) : id.name.startsWith('_')) continue;
        results.push(`L${i + 1}: ${collectPyHeader(i)}`);
        activeClass = { name: id.name, methodCount: 0 };
      }
    } else if (activeClass && activeClass.methodCount < MAX_METHODS_PER_CLASS && (raw.startsWith('    def ') || raw.startsWith('    async def '))) {
      const offset = raw.startsWith('    async def ') ? 14 : 8;
      const id = readLeadingIdentifier(raw, offset);
      if (!id) continue;
      if (id.name.startsWith('_') && id.name !== '__init__') continue;
      const header = collectPyHeader(i);
      const defIdx = header.indexOf('def ');
      const afterDef = defIdx !== -1 ? header.slice(defIdx + 4) : header;
      const asyncPrefix = header.startsWith('async ') ? 'async ' : '';
      results.push(`L${i + 1}: ${collapseSpacesBounded(`${asyncPrefix}def ${activeClass.name}.${afterDef}`, MAX_SIGNATURE_CHARS)}`);
      activeClass.methodCount += 1;
    }
  }

  return results;
}

function extractRustSignatures(content, maxSignatures) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const results = [];
  const pubPrefixes = [
    'pub fn ',
    'pub async fn ',
    'pub const fn ',
    'pub unsafe fn ',
    'pub struct ',
    'pub enum ',
    'pub trait ',
    'pub type ',
    'pub const ',
    'pub static ',
    'pub mod ',
    'pub use ',
    'pub(crate) fn ',
    'pub(crate) async fn ',
    'pub(crate) struct ',
    'pub(crate) enum ',
    'pub(crate) trait ',
    'pub(crate) type ',
  ];

  for (let i = 0; i < lines.length && results.length < maxSignatures; i += 1) {
    let raw = lines[i];
    if (raw.length > MAX_SCAN_LINE_CHARS) raw = raw.slice(0, MAX_SCAN_LINE_CHARS);
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('//')) continue;
    if (! pubPrefixes.some((p) => trimmed.startsWith(p))) continue;

    let acc = '';
    const limit = Math.min(lines.length, i + 5);
    for (let j = i; j < limit; j += 1) {
      let piece = lines[j];
      if (piece.length > MAX_SCAN_LINE_CHARS) piece = piece.slice(0, MAX_SCAN_LINE_CHARS);
      const cIdx = piece.indexOf('//');
      if (cIdx !== -1) piece = piece.slice(0, cIdx);
      const t = piece.trim();
      if (!t) continue;
      acc = acc ? `${acc} ${t}` : t;
      const braceIdx = acc.indexOf('{');
      const semiIdx = acc.indexOf(';');
      if (braceIdx !== -1) {
        acc = acc.slice(0, braceIdx);
        break;
      }
      if (semiIdx !== -1) {
        acc = acc.slice(0, semiIdx);
        break;
      }
    }
    const clean = collapseSpacesBounded(acc, MAX_SIGNATURE_CHARS);
    if (clean) results.push(`L${i + 1}: ${clean}`);
  }
  return results;
}

function extractGoSignatures(content, maxSignatures) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const results = [];
  for (let i = 0; i < lines.length && results.length < maxSignatures; i += 1) {
    let raw = lines[i];
    if (raw.length > MAX_SCAN_LINE_CHARS) raw = raw.slice(0, MAX_SCAN_LINE_CHARS);
    if (!raw || raw.charCodeAt(0) === 32 || raw.charCodeAt(0) === 9) continue;
    const trimmed = raw.trim();
    if (trimmed.startsWith('func ')) {
      let rest = trimmed.slice(5).trimStart();
      if (rest.startsWith('(')) {
        const closeParen = rest.indexOf(')');
        if (closeParen === -1) continue;
        rest = rest.slice(closeParen + 1).trimStart();
      }
      const id = readLeadingIdentifier(rest, 0);
      if (!id || !isAsciiUpper(id.name.charCodeAt(0))) continue;
      const braceIdx = trimmed.indexOf('{');
      const sig = collapseSpacesBounded(braceIdx !== -1 ? trimmed.slice(0, braceIdx) : trimmed, MAX_SIGNATURE_CHARS);
      results.push(`L${i + 1}: ${sig}`);
    } else if (trimmed.startsWith('type ')) {
      const id = readLeadingIdentifier(trimmed, 5);
      if (!id || !isAsciiUpper(id.name.charCodeAt(0))) continue;
      const braceIdx = trimmed.indexOf('{');
      const sig = collapseSpacesBounded(braceIdx !== -1 ? trimmed.slice(0, braceIdx) : trimmed, MAX_SIGNATURE_CHARS);
      results.push(`L${i + 1}: ${sig}`);
    }
  }
  return results;
}

/**
 * Strictly O(N) exported function/class/method/type/const signature scanner.
 * Never dumps full-file implementation bodies or unrelated private helpers.
 */
function extractExportedSignatures(content, relPath, options = {}) {
  if (typeof content !== 'string' || !content || content.includes('\0')) return [];
  const maxSignatures =
    Number.isInteger(options.maxSignatures) && options.maxSignatures > 0
      ? options.maxSignatures
      : MAX_EXPORTS_PER_TARGET;
  const ext = path.posix.extname(String(relPath || '')).toLowerCase();

  if (JS_TS_EXTENSIONS.has(ext)) {
    return extractJsTsSignatures(content, maxSignatures);
  }
  if (ext === '.py') {
    return extractPythonSignatures(content, maxSignatures);
  }
  if (ext === '.rs') {
    return extractRustSignatures(content, maxSignatures);
  }
  if (ext === '.go') {
    return extractGoSignatures(content, maxSignatures);
  }
  return [];
}

function resolveMemberOwnsFromPlan(planInput, sliceHandle) {
  if (!planInput || typeof planInput !== 'object' || Array.isArray(planInput)) {
    throw new FlashmobError('BadPlan', 'Invalid plan: expected a validated flashmob plan or request object');
  }
  if (typeof sliceHandle !== 'string' || !slugOk(sliceHandle.trim())) {
    throw new FlashmobError('BadSlice', `Invalid --slice handle "${String(sliceHandle ?? '')}": expected lowercase slug`);
  }
  const wanted = sliceHandle.trim();

  // 1. Standard plan object (`members`)
  if (Array.isArray(planInput.members)) {
    const member = planInput.members.find((m) => m && typeof m === 'object' && m.handle === wanted);
    if (!member) {
      throw new FlashmobError('UnknownMember', `Member handle '@${wanted}' not found in plan.members`);
    }
    return Array.isArray(member.owns) ? member.owns : [];
  }

  // 2. Raw FlashmobRequest (`slices`)
  if (Array.isArray(planInput.slices)) {
    const slice = planInput.slices.find((s) => s && typeof s === 'object' && s.id === wanted);
    if (!slice) {
      throw new FlashmobError('UnknownMember', `Slice id '${wanted}' not found in plan.slices`);
    }
    return Array.isArray(slice.owns) ? slice.owns : [];
  }

  // 3. Multi-wave funnel/audit plan (`waves[].plan.members`)
  if (Array.isArray(planInput.waves)) {
    for (const wave of planInput.waves) {
      if (wave && wave.plan && Array.isArray(wave.plan.members)) {
        const member = wave.plan.members.find((m) => m && typeof m === 'object' && m.handle === wanted);
        if (member) {
          return Array.isArray(member.owns) ? member.owns : [];
        }
      }
    }
    throw new FlashmobError('UnknownMember', `Member handle '@${wanted}' not found in multi-wave plan`);
  }

  throw new FlashmobError('BadPlan', 'Invalid plan: expected members[], slices[], or waves[]');
}

function validateSafeInputPath(rawPath, label, resolvedCwd, enforceContainment = false) {
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) {
    throw new FlashmobError('BadPath', `Invalid ${label}: expected non-empty path without null bytes`);
  }
  const trimmed = rawPath.trim();
  if (hasDotDotSegment(trimmed)) {
    throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in ${label}: ${rawPath}`);
  }
  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(resolvedCwd, trimmed);
  if (enforceContainment) {
    const rel = path.relative(resolvedCwd, abs);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new FlashmobError('PathTraversal', `Refusing ${label} outside working directory: ${rawPath}`);
    }
  }
  return abs;
}

function expandTargetFiles(resolvedCwd, rawTargets, { allowMissing = false } = {}) {
  const expanded = [];
  const seen = new Set();

  for (const rawEntry of rawTargets) {
    const absTarget = validateSafeInputPath(rawEntry, 'target path', resolvedCwd, true);
    const relNative = path.relative(resolvedCwd, absTarget);
    if (!relNative || relNative === '.' || relNative === '..' || relNative.startsWith(`..${path.sep}`)) {
      throw new FlashmobError('BadPath', `Invalid target path (must be a repo-relative file or subdirectory): ${rawEntry}`);
    }

    // Fail-closed symlink validation along ancestor chain and leaf
    assertNoAncestorSymlinks(absTarget, 'target path', resolvedCwd);
    const st = assertNotSymlinkIfExists(absTarget, 'target path');

    if (!st) {
      if (!allowMissing) {
        throw new FlashmobError('TargetNotFound', `Target path not found: ${rawEntry}`);
      }
      const normMissing = normalizePath(relNative.split(path.sep).join('/'));
      if (normMissing && !seen.has(normMissing)) {
        seen.add(normMissing);
        expanded.push({ relPath: normMissing, absPath: absTarget, exists: false, size: 0 });
      }
      continue;
    }

    if (st.isFile()) {
      const normFile = normalizePath(relNative.split(path.sep).join('/'));
      if (!normFile) {
        throw new FlashmobError('BadPath', `Invalid target file path: ${rawEntry}`);
      }
      if (!seen.has(normFile)) {
        seen.add(normFile);
        expanded.push({ relPath: normFile, absPath: absTarget, exists: true, size: st.size });
      }
      continue;
    }

    if (st.isDirectory()) {
      // Fail-closed check across every nested entry inside an owned target directory
      assertNoSymlinksInTree(absTarget, 'target directory');
      const stack = [{ dir: absTarget, relPrefix: relNative.split(path.sep).join('/'), depth: 0 }];
      while (stack.length > 0) {
        const { dir, relPrefix, depth } = stack.pop();
        if (depth > MAX_WORKSPACE_SCAN_DEPTH) continue;
        const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => lexCompare(b.name, a.name));
        for (const ent of entries) {
          const full = path.join(dir, ent.name);
          const childSt = assertNotSymlinkIfExists(full, 'target directory entry');
          if (!childSt) continue;
          const nextRel = `${relPrefix}/${ent.name}`;
          if (childSt.isDirectory()) {
            if (SKIP_SCAN_DIRS.has(ent.name.toLowerCase())) continue;
            stack.push({ dir: full, relPrefix: nextRel, depth: depth + 1 });
          } else if (childSt.isFile()) {
            if (isBinaryPath(nextRel)) continue;
            const normChild = normalizePath(nextRel);
            if (normChild && !seen.has(normChild)) {
              seen.add(normChild);
              expanded.push({ relPath: normChild, absPath: full, exists: true, size: childSt.size });
            }
          }
        }
      }
      continue;
    }

    throw new FlashmobError('BadPath', `Target path must be a regular file or directory: ${rawEntry}`);
  }

  expanded.sort((a, b) => lexCompare(a.relPath, b.relPath));
  return expanded;
}

function scanWorkspaceStaticImportEdges(resolvedCwd, explicitTargetSet, { collectPythonMetadata = false } = {}) {
  const discovered = [];
  const stack = [{ dir: resolvedCwd, relPrefix: '', depth: 0 }];

  while (stack.length > 0 && discovered.length < MAX_WORKSPACE_SCAN_FILES) {
    const { dir, relPrefix, depth } = stack.pop();
    if (depth > MAX_WORKSPACE_SCAN_DEPTH) continue;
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
        if (!IMPORT_SCAN_EXTENSIONS.has(ext) && ext !== '.json') continue;
        const norm = normalizePath(rel);
        if (!norm) continue;
        discovered.push({ rel: norm, full, ext });
        if (discovered.length >= MAX_WORKSPACE_SCAN_FILES) break;
      }
    }
  }

  const fileSet = new Set(discovered.map((f) => f.rel));
  for (const t of explicitTargetSet) {
    fileSet.add(t);
  }

  const hasAnyPyFiles = discovered.some((f) => f.ext === '.py') || [...explicitTargetSet].some((t) => t.endsWith('.py'));
  const pySourceRoots = hasAnyPyFiles ? detectPythonSourceRoots(fileSet) : [''];
  const pyMetaByFile = new Map();
  const pyResolvedEdgesByFile = new Map();

  const edges = [];
  let totalReadBytes = 0;

  for (const item of discovered) {
    if (!IMPORT_SCAN_EXTENSIONS.has(item.ext)) continue;
    if (totalReadBytes >= MAX_WORKSPACE_SCAN_TOTAL_BYTES) break;
    try {
      const st = assertNotSymlinkIfExists(item.full, 'workspace source file');
      if (!st || !st.isFile() || st.size === 0 || st.size > MAX_SCAN_FILE_BYTES) continue;
      totalReadBytes += st.size;
      const content = readRegularFileBounded(item.full, MAX_SCAN_FILE_BYTES, 'workspace source file', resolvedCwd);
      if (item.ext === '.py') {
        const pyMeta = parsePythonModuleMetadata(content, item.rel);
        const resolvedEntries = [];
        for (const imp of pyMeta.imports) {
          const targets = resolvePythonImportTargets(item.rel, imp, fileSet, pySourceRoots);
          for (const match of targets) {
            edges.push({ from: item.rel, to: match.targetFile });
            if (collectPythonMetadata) {
              resolvedEntries.push({
                targetFile: match.targetFile,
                importedSymbols: match.importedSymbols,
                importedModuleAlias: match.importedModuleAlias,
                line: imp.line,
                isRelative: imp.isRelative,
                typeChecking: imp.typeChecking,
                guard: imp.guard,
                scope: imp.scope,
                rawStatement: imp.rawStatement,
              });
            }
          }
        }
        if (collectPythonMetadata) {
          pyMetaByFile.set(item.rel, pyMeta);
          pyResolvedEdgesByFile.set(item.rel, resolvedEntries);
        }
      } else {
        const specs = extractStaticImportSpecifiers(content, item.rel);
        for (const spec of specs) {
          const resolved = resolveImportToRepoFile(item.rel, spec, fileSet);
          if (resolved && resolved !== item.rel) {
            edges.push({ from: item.rel, to: resolved });
          }
        }
      }
    } catch {
      // Skip unreadable workspace file during background static-import supplementation
    }
  }

  return { fileSet, edges, pySourceRoots, pyMetaByFile, pyResolvedEdgesByFile };
}

function inspectOversizedTargetFile(absPath, resolvedCwd) {
  assertNoAncestorSymlinks(absPath, 'target file', resolvedCwd);
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(absPath, openFlags);
  try {
    const st = fs.fstatSync(fd);
    const totalBytes = st.size;
    if (totalBytes === 0) return { bytes: 0, lines: 0, headContent: '' };
    const probeLen = Math.min(totalBytes, 65536);
    const buf = Buffer.allocUnsafe(probeLen);
    const readBytes = fs.readSync(fd, buf, 0, probeLen, 0);
    let lf = 0;
    for (let i = 0; i < readBytes; i += 1) {
      if (buf[i] === 0) return { bytes: totalBytes, lines: 0, headContent: '' };
      if (buf[i] === 10) lf += 1;
    }
    const estLines = readBytes >= totalBytes
      ? (lf > 0 ? (buf[readBytes - 1] === 10 ? lf : lf + 1) : 1)
      : Math.max(1, Math.round((totalBytes / Math.max(1, readBytes)) * Math.max(1, lf)));
    return {
      bytes: totalBytes,
      lines: estLines,
      headContent: buf.subarray(0, readBytes).toString('utf8'),
    };
  } finally {
    fs.closeSync(fd);
  }
}

function stampExactByteLength(candidate, maxBytes) {
  const probe = { ...candidate, bytes: 99999 };
  if (Buffer.byteLength(JSON.stringify(probe), 'utf8') > maxBytes) {
    return null;
  }
  let actual = Buffer.byteLength(JSON.stringify({ ...candidate, bytes: 0 }), 'utf8');
  for (let iter = 0; iter < 3; iter += 1) {
    const next = Buffer.byteLength(JSON.stringify({ ...candidate, bytes: actual }), 'utf8');
    if (next === actual) break;
    actual = next;
  }
  const finalized = { ...candidate, bytes: actual };
  return Buffer.byteLength(JSON.stringify(finalized), 'utf8') <= maxBytes ? finalized : null;
}

const PROSE_OR_META_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst', '.adoc', '.org', '.json', '.toml', '.yaml', '.yml']);

function computeFileSignalRank(f) {
  if (!f || typeof f !== 'object') return 9;
  const rel = String(f.path || '');
  const ext = path.posix.extname(rel).toLowerCase();
  const isTest = isTestFilePath(rel);
  const isDocOrMeta = PROSE_OR_META_EXTENSIONS.has(ext);
  if (f.trustBoundary || f.hasSecuritySignal) return 0;
  if (!isTest && !isDocOrMeta && f.hasCrossDirEdge) return 1;
  if (!isTest && !isDocOrMeta && Array.isArray(f.testFiles) && f.testFiles.length > 0) return 2;
  if (!isTest && !isDocOrMeta && ((Array.isArray(f.deps) && f.deps.length > 0) || (Array.isArray(f.rdeps) && f.rdeps.length > 0))) {
    return 3;
  }
  if (!isTest && !isDocOrMeta) return 4;
  if (isTest) return 5;
  return 6;
}

function selectFilesForBudget(fullFiles, fileLimit) {
  if (fileLimit >= fullFiles.length) {
    return fullFiles;
  }
  if (fileLimit <= 0) {
    return [];
  }
  const ranked = [...fullFiles].sort((a, b) => {
    const rankDiff = computeFileSignalRank(a) - computeFileSignalRank(b);
    if (rankDiff !== 0) return rankDiff;
    const edgeCountA =
      (Array.isArray(a.deps) ? a.deps.length : 0) +
      (Array.isArray(a.rdeps) ? a.rdeps.length : 0) +
      (Array.isArray(a.testFiles) ? a.testFiles.length : 0);
    const edgeCountB =
      (Array.isArray(b.deps) ? b.deps.length : 0) +
      (Array.isArray(b.rdeps) ? b.rdeps.length : 0) +
      (Array.isArray(b.testFiles) ? b.testFiles.length : 0);
    if (edgeCountB !== edgeCountA) return edgeCountB - edgeCountA;
    return lexCompare(a.path, b.path);
  });
  return ranked.slice(0, fileLimit).sort((a, b) => lexCompare(a.path, b.path));
}

/**
 * Deterministically cap a Context Pack JSON payload to `<= maxBytes` UTF-8 bytes
 * by progressively shedding lower-priority detail tiers (`neighborSignatures` ->
 * per-file edge arrays -> signature counts -> neighbor path lists -> target list).
 */
function capContextPack(rawPack, maxBytes = DEFAULT_PACK_STDOUT_MAX_BYTES) {
  if (!rawPack || typeof rawPack !== 'object' || Array.isArray(rawPack)) {
    throw new FlashmobError('BadPack', 'Invalid context pack: expected object');
  }
  if (!Number.isInteger(maxBytes) || maxBytes < MIN_PACK_MAX_BYTES) {
    throw new FlashmobError(
      'BadMaxBytes',
      `Invalid maxBytes: expected integer >= ${MIN_PACK_MAX_BYTES} (got ${maxBytes})`
    );
  }

  const fullFiles = Array.isArray(rawPack.files) ? rawPack.files : [];
  const fullDeps = Array.isArray(rawPack.deps) ? rawPack.deps : [];
  const fullRdeps = Array.isArray(rawPack.rdeps) ? rawPack.rdeps : [];
  const fullTests = Array.isArray(rawPack.testFiles) ? rawPack.testFiles : [];
  const fullNeighbors = Array.isArray(rawPack.neighborSignatures) ? rawPack.neighborSignatures : [];
  const fullStructuralMatches =
    rawPack.structuralMatches && typeof rawPack.structuralMatches === 'object'
      ? rawPack.structuralMatches
      : null;
  const fullGraphSinks =
    rawPack.graphSinks && typeof rawPack.graphSinks === 'object'
      ? rawPack.graphSinks
      : null;
  const fullPythonContext =
    rawPack.pythonContext && typeof rawPack.pythonContext === 'object'
      ? rawPack.pythonContext
      : null;

  const totalFullExports = fullFiles.reduce(
    (sum, f) => sum + (Array.isArray(f.exports) ? f.exports.length : 0),
    0
  );

  const buildAttempt = ({
    fileLimit,
    exportsPerFile,
    includePerFileEdges,
    perFileEdgeLimit = 64,
    depLimit,
    rdepLimit,
    testLimit,
    neighborFileLimit,
    exportsPerNeighbor,
    matchLimit = MAX_GRAPH_MATCH_RESULTS,
    sinkLimit = MAX_GRAPH_SINK_RESULTS,
    includePythonContext = true,
    pyReExportLimit = MAX_PY_INIT_REEXPORTS,
    pyCycleLimit = MAX_PY_CYCLE_WARNINGS,
    pyDocRefLimit = MAX_PY_DOC_REF_FILES,
  }) => {
    const selectedFiles = selectFilesForBudget(fullFiles, fileLimit);
    const slicedFiles = selectedFiles.map((f) => {
      const exps = Array.isArray(f.exports) ? f.exports.slice(0, exportsPerFile) : [];
      const item = {
        path: f.path,
        exists: Boolean(f.exists),
        lines: f.lines,
        bytes: f.bytes,
        trustBoundary: Boolean(f.trustBoundary),
        exports: exps,
      };
      if (includePerFileEdges) {
        item.deps = Array.isArray(f.deps) ? f.deps.slice(0, perFileEdgeLimit) : [];
        item.rdeps = Array.isArray(f.rdeps) ? f.rdeps.slice(0, perFileEdgeLimit) : [];
        item.testFiles = Array.isArray(f.testFiles) ? f.testFiles.slice(0, perFileEdgeLimit) : [];
      }
      return item;
    });

    const keptExports = slicedFiles.reduce((s, f) => s + f.exports.length, 0);
    const slicedDeps = fullDeps.slice(0, depLimit);
    const slicedRdeps = fullRdeps.slice(0, rdepLimit);
    const slicedTests = fullTests.slice(0, testLimit);
    const slicedNeighbors = fullNeighbors.slice(0, neighborFileLimit).map((n) => ({
      path: n.path,
      relation: n.relation,
      exports: Array.isArray(n.exports) ? n.exports.slice(0, exportsPerNeighbor) : [],
    }));
    const slicedStructuralMatches =
      fullStructuralMatches && matchLimit > 0
        ? {
            pattern: fullStructuralMatches.pattern,
            totalMatches: fullStructuralMatches.totalMatches,
            matches: (fullStructuralMatches.matches || []).slice(0, matchLimit),
          }
        : null;
    const slicedGraphSinks =
      fullGraphSinks && sinkLimit > 0
        ? {
            totalSinks: fullGraphSinks.totalSinks,
            byKind: fullGraphSinks.byKind,
            sinks: (fullGraphSinks.sinks || []).slice(0, sinkLimit),
          }
        : null;
    const fullPyReExports = fullPythonContext && Array.isArray(fullPythonContext.initReExports)
      ? fullPythonContext.initReExports
      : [];
    const fullPyCycles = fullPythonContext && Array.isArray(fullPythonContext.cycleWarnings)
      ? fullPythonContext.cycleWarnings
      : [];
    const fullPyDocRefs = fullPythonContext && Array.isArray(fullPythonContext.docRefs)
      ? fullPythonContext.docRefs
      : [];
    const slicedPythonContext =
      fullPythonContext && includePythonContext
        ? {
            importStyle: fullPythonContext.importStyle || {
              convention: 'unknown',
              absoluteCount: 0,
              relativeCount: 0,
              sampledFiles: 0,
            },
            initReExports: fullPyReExports.slice(0, pyReExportLimit),
            cycleWarnings: fullPyCycles.slice(0, pyCycleLimit),
            docRefs: fullPyDocRefs.slice(0, pyDocRefLimit),
          }
        : null;

    const omittedFiles = fullFiles.length - slicedFiles.length;
    const omittedExports = totalFullExports - keptExports;
    const omittedDeps = fullDeps.length - slicedDeps.length;
    const omittedRdeps = fullRdeps.length - slicedRdeps.length;
    const omittedTests = fullTests.length - slicedTests.length;
    const omittedMatches =
      fullStructuralMatches
        ? (fullStructuralMatches.matches || []).length - (slicedStructuralMatches ? slicedStructuralMatches.matches.length : 0)
        : 0;
    const omittedSinks =
      fullGraphSinks
        ? (fullGraphSinks.sinks || []).length - (slicedGraphSinks ? slicedGraphSinks.sinks.length : 0)
        : 0;
    const omittedPython =
      fullPythonContext
        ? (fullPyReExports.length - (slicedPythonContext ? slicedPythonContext.initReExports.length : 0)) +
          (fullPyCycles.length - (slicedPythonContext ? slicedPythonContext.cycleWarnings.length : 0)) +
          (fullPyDocRefs.length - (slicedPythonContext ? slicedPythonContext.docRefs.length : 0))
        : 0;
    const omittedCount = omittedFiles + omittedExports + omittedDeps + omittedRdeps + omittedTests + omittedMatches + omittedSinks + omittedPython;
    const truncated = Boolean(rawPack.truncated) || omittedCount > 0;

    const envelope = {
      schemaVersion: CONTEXT_PACK_SCHEMA_VERSION,
      slice: rawPack.slice || null,
      graphSource: rawPack.graphSource || 'static-import-fallback',
      ...(rawPack.graphStatus ? { graphStatus: rawPack.graphStatus } : {}),
      ...(rawPack.graphWarning ? { graphWarning: rawPack.graphWarning } : {}),
      graphPath: rawPack.graphPath || null,
      ...(rawPack.outPath ? { outPath: rawPack.outPath } : {}),
      ...(Number.isInteger(rawPack.outBytes) ? { outBytes: rawPack.outBytes } : {}),
      targetCount: fullFiles.length,
      files: slicedFiles,
      deps: slicedDeps,
      rdeps: slicedRdeps,
      testFiles: slicedTests,
      ...(slicedNeighbors.length > 0 ? { neighborSignatures: slicedNeighbors } : {}),
      ...(slicedPythonContext ? { pythonContext: slicedPythonContext } : {}),
      ...(slicedStructuralMatches ? { structuralMatches: slicedStructuralMatches } : {}),
      ...(slicedGraphSinks ? { graphSinks: slicedGraphSinks } : {}),
      truncated,
      omittedCount,
      bytes: 0,
    };

    return stampExactByteLength(envelope, maxBytes);
  };

  const tiers = [
    { fileLimit: fullFiles.length, exportsPerFile: MAX_EXPORTS_PER_TARGET, includePerFileEdges: true, perFileEdgeLimit: 64, depLimit: fullDeps.length, rdepLimit: fullRdeps.length, testLimit: fullTests.length, neighborFileLimit: fullNeighbors.length, exportsPerNeighbor: MAX_EXPORTS_PER_NEIGHBOR, matchLimit: MAX_GRAPH_MATCH_RESULTS, sinkLimit: MAX_GRAPH_SINK_RESULTS, includePythonContext: true, pyReExportLimit: MAX_PY_INIT_REEXPORTS, pyCycleLimit: MAX_PY_CYCLE_WARNINGS, pyDocRefLimit: MAX_PY_DOC_REF_FILES },
    { fileLimit: fullFiles.length, exportsPerFile: MAX_EXPORTS_PER_TARGET, includePerFileEdges: true, perFileEdgeLimit: 48, depLimit: fullDeps.length, rdepLimit: fullRdeps.length, testLimit: fullTests.length, neighborFileLimit: 4, exportsPerNeighbor: 6, matchLimit: 8, sinkLimit: 8, includePythonContext: true, pyReExportLimit: 8, pyCycleLimit: 8, pyDocRefLimit: 6 },
    { fileLimit: fullFiles.length, exportsPerFile: MAX_EXPORTS_PER_TARGET, includePerFileEdges: true, perFileEdgeLimit: 24, depLimit: fullDeps.length, rdepLimit: fullRdeps.length, testLimit: fullTests.length, neighborFileLimit: 0, exportsPerNeighbor: 0, matchLimit: 6, sinkLimit: 6, includePythonContext: true, pyReExportLimit: 6, pyCycleLimit: 6, pyDocRefLimit: 4 },
    { fileLimit: fullFiles.length, exportsPerFile: 24, includePerFileEdges: false, depLimit: fullDeps.length, rdepLimit: fullRdeps.length, testLimit: fullTests.length, neighborFileLimit: 0, exportsPerNeighbor: 0, matchLimit: 4, sinkLimit: 4, includePythonContext: true, pyReExportLimit: 4, pyCycleLimit: 4, pyDocRefLimit: 2 },
    { fileLimit: fullFiles.length, exportsPerFile: 14, includePerFileEdges: false, depLimit: 32, rdepLimit: 32, testLimit: 24, neighborFileLimit: 0, exportsPerNeighbor: 0, matchLimit: 0, sinkLimit: 0, includePythonContext: true, pyReExportLimit: 3, pyCycleLimit: 3, pyDocRefLimit: 0 },
    { fileLimit: fullFiles.length, exportsPerFile: 8, includePerFileEdges: false, depLimit: 20, rdepLimit: 20, testLimit: 16, neighborFileLimit: 0, exportsPerNeighbor: 0, matchLimit: 0, sinkLimit: 0, includePythonContext: true, pyReExportLimit: 2, pyCycleLimit: 2, pyDocRefLimit: 0 },
    { fileLimit: Math.min(fullFiles.length, 20), exportsPerFile: 5, includePerFileEdges: true, perFileEdgeLimit: 6, depLimit: 12, rdepLimit: 12, testLimit: 12, neighborFileLimit: 0, exportsPerNeighbor: 0, matchLimit: 0, sinkLimit: 0, includePythonContext: true, pyReExportLimit: 2, pyCycleLimit: 2, pyDocRefLimit: 0 },
    { fileLimit: Math.min(fullFiles.length, 16), exportsPerFile: 4, includePerFileEdges: true, perFileEdgeLimit: 6, depLimit: 12, rdepLimit: 12, testLimit: 12, neighborFileLimit: 0, exportsPerNeighbor: 0, matchLimit: 0, sinkLimit: 0, includePythonContext: true, pyReExportLimit: 1, pyCycleLimit: 1, pyDocRefLimit: 0 },
    { fileLimit: Math.min(fullFiles.length, 16), exportsPerFile: 5, includePerFileEdges: false, depLimit: 12, rdepLimit: 12, testLimit: 12, neighborFileLimit: 0, exportsPerNeighbor: 0, matchLimit: 0, sinkLimit: 0, includePythonContext: false, pyReExportLimit: 0, pyCycleLimit: 0, pyDocRefLimit: 0 },
    { fileLimit: Math.min(fullFiles.length, 8), exportsPerFile: 3, includePerFileEdges: false, depLimit: 6, rdepLimit: 6, testLimit: 6, neighborFileLimit: 0, exportsPerNeighbor: 0, matchLimit: 0, sinkLimit: 0, includePythonContext: false, pyReExportLimit: 0, pyCycleLimit: 0, pyDocRefLimit: 0 },
    { fileLimit: Math.min(fullFiles.length, 3), exportsPerFile: 2, includePerFileEdges: false, depLimit: 3, rdepLimit: 3, testLimit: 3, neighborFileLimit: 0, exportsPerNeighbor: 0, matchLimit: 0, sinkLimit: 0, includePythonContext: false, pyReExportLimit: 0, pyCycleLimit: 0, pyDocRefLimit: 0 },
    { fileLimit: Math.min(fullFiles.length, 1), exportsPerFile: 0, includePerFileEdges: false, depLimit: 2, rdepLimit: 2, testLimit: 2, neighborFileLimit: 0, exportsPerNeighbor: 0, matchLimit: 0, sinkLimit: 0, includePythonContext: false, pyReExportLimit: 0, pyCycleLimit: 0, pyDocRefLimit: 0 },
    { fileLimit: 0, exportsPerFile: 0, includePerFileEdges: false, depLimit: 0, rdepLimit: 0, testLimit: 0, neighborFileLimit: 0, exportsPerNeighbor: 0, matchLimit: 0, sinkLimit: 0, includePythonContext: false, pyReExportLimit: 0, pyCycleLimit: 0, pyDocRefLimit: 0 },
  ];

  for (const tier of tiers) {
    const fitted = buildAttempt(tier);
    if (fitted) return fitted;
  }

  throw new FlashmobError(
    'BadMaxBytes',
    `Unable to fit context pack envelope within maxBytes=${maxBytes}`
  );
}

/**
 * Build a bounded Pre-Baked Graph Context Pack for explicit `files` or a
 * planned `slice` (`plan` / `planPath` + `slice`).
 */
function buildContextPack(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new FlashmobError('BadOptions', 'Invalid buildContextPack options: expected object');
  }

  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const rawCwd = options.cwd !== undefined && options.cwd !== null ? options.cwd : process.cwd();
  if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.includes('\0')) {
    throw new FlashmobError('BadPath', 'Invalid cwd: expected non-empty directory path');
  }
  if (hasDotDotSegment(rawCwd)) {
    throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in cwd: ${rawCwd}`);
  }
  assertNoAncestorSymlinks(rawCwd, 'working directory');
  const resolvedCwd = path.resolve(rawCwd);
  const cwdStat = assertNotSymlinkIfExists(resolvedCwd, 'working directory');
  if (!cwdStat || !cwdStat.isDirectory()) {
    throw new FlashmobError('BadPath', `Working directory not found or not a directory: ${rawCwd}`);
  }

  const enforceOutContainment = options.enforceCwdContainment === true;

  // Validate optional maxBytes
  const hasOut = typeof options.outPath === 'string' && options.outPath.trim() !== '';
  const maxAllowedCeiling = MAX_PACK_OUT_FILE_BYTES;
  let effectiveReturnMaxBytes = DEFAULT_PACK_STDOUT_MAX_BYTES;
  if (options.maxBytes !== undefined && options.maxBytes !== null) {
    if (
      !Number.isInteger(options.maxBytes) ||
      options.maxBytes < MIN_PACK_MAX_BYTES ||
      options.maxBytes > maxAllowedCeiling
    ) {
      throw new FlashmobError(
        'BadMaxBytes',
        `Invalid maxBytes: expected integer between ${MIN_PACK_MAX_BYTES} and ${maxAllowedCeiling} (got ${options.maxBytes})`
      );
    }
    effectiveReturnMaxBytes = options.maxBytes;
  }

  // Validate optional outPath early (fail-closed before expensive work)
  let resolvedOutPath = null;
  let displayOutPath = null;
  if (hasOut) {
    resolvedOutPath = validateSafeInputPath(options.outPath, '--out path', resolvedCwd, enforceOutContainment);
    assertNoAncestorSymlinks(resolvedOutPath, 'context pack output');
    const outSt = assertNotSymlinkIfExists(resolvedOutPath, 'context pack output');
    if (outSt && outSt.isDirectory()) {
      throw new FlashmobError('BadPath', `Refusing directory as --out target: ${options.outPath}`);
    }
    const relOut = path.relative(resolvedCwd, resolvedOutPath).split(path.sep).join('/');
    displayOutPath =
      relOut && !relOut.startsWith('..') && !path.isAbsolute(relOut)
        ? relOut
        : scrubHomePathForDisplay(resolvedOutPath, env);
  }

  // Resolve target paths from `files` and/or `plan`/`planPath` + `slice`
  const explicitFiles = [];
  if (Array.isArray(options.files)) {
    for (const f of options.files) {
      if (typeof f === 'string' && f.trim()) explicitFiles.push(f.trim());
    }
  } else if (typeof options.files === 'string' && options.files.trim()) {
    for (const part of options.files.split(',')) {
      if (part.trim()) explicitFiles.push(part.trim());
    }
  }

  const sliceHandle =
    typeof options.slice === 'string' && options.slice.trim()
      ? options.slice.trim()
      : typeof options.handle === 'string' && options.handle.trim()
        ? options.handle.trim()
        : null;

  let planObj = options.plan || null;
  if (!planObj && typeof options.planPath === 'string' && options.planPath.trim()) {
    const absPlan = validateSafeInputPath(options.planPath, 'plan file', resolvedCwd, enforceOutContainment);
    assertNoAncestorSymlinks(absPlan, 'plan file');
    const rawPlanText = readRegularFileBounded(absPlan, MAX_PLAN_FILE_BYTES, 'plan file');
    try {
      planObj = JSON.parse(rawPlanText);
    } catch (err) {
      throw new FlashmobError('BadPlan', `Invalid JSON in plan file: ${err.message}`);
    }
  }

  if (sliceHandle && !planObj) {
    throw new FlashmobError('MissingPlan', '--slice requires --plan <plan.json>');
  }
  if (planObj && !sliceHandle && explicitFiles.length === 0) {
    throw new FlashmobError('MissingSlice', '--plan requires --slice <handle> (or --files <p1,p2>)');
  }

  let sliceOwns = [];
  if (sliceHandle && planObj) {
    sliceOwns = resolveMemberOwnsFromPlan(planObj, sliceHandle);
  }

  if (explicitFiles.length === 0 && sliceOwns.length === 0) {
    throw new FlashmobError(
      'MissingTarget',
      'Missing target files: provide --files <p1,p2,...> or --plan <plan.json> --slice <handle>'
    );
  }

  const expandedExplicit = explicitFiles.length > 0
    ? expandTargetFiles(resolvedCwd, explicitFiles, { allowMissing: options.allowMissing === true })
    : [];
  const expandedSlice = sliceOwns.length > 0
    ? expandTargetFiles(resolvedCwd, sliceOwns, { allowMissing: true })
    : [];

  const targetByRel = new Map();
  for (const item of [...expandedExplicit, ...expandedSlice]) {
    if (!targetByRel.has(item.relPath)) {
      targetByRel.set(item.relPath, item);
    }
  }
  const targets = [...targetByRel.values()].sort((a, b) => lexCompare(a.relPath, b.relPath));
  if (targets.length === 0) {
    throw new FlashmobError('EmptyTarget', 'Resolved 0 target files for context pack');
  }
  const targetRelSet = new Set(targets.map((t) => t.relPath));

  // Validate explicit graphPath if supplied
  let explicitGraphPath = null;
  if (typeof options.graphPath === 'string' && options.graphPath.trim()) {
    const rawGraph = options.graphPath.trim();
    if (rawGraph.includes('\0') || hasDotDotSegment(rawGraph)) {
      throw new FlashmobError('PathTraversal', `Refusing unsafe --graph path: ${rawGraph}`);
    }
    explicitGraphPath = validateSafeInputPath(rawGraph, 'graph file', resolvedCwd, enforceOutContainment);
  }

  // Load `.crew/graph.json` (or explicit / fallback graph) fail-closed on symlinks
  const graphData = loadStage0Graph(resolvedCwd, explicitGraphPath);
  const displayGraphPath = graphData.path
    ? (graphData.path.startsWith('..') || path.isAbsolute(graphData.path)
        ? path.basename(graphData.path)
        : graphData.path)
    : null;

  // Supplement with bounded O(N) static-import scan (`lib/funnel-audit.js` + `lib/python-context.js`)
  // so CommonJS `require(...)`, Python `src/`-layout / relative / `TYPE_CHECKING` imports,
  // unindexed `test/*.test.*` suites, and repos without `.crew/graph.json` always resolve exact 1-hop edges.
  const targetPyFiles = targets
    .filter((t) => t.relPath.toLowerCase().endsWith('.py'))
    .map((t) => t.relPath);
  const hasPythonTargets = targetPyFiles.length > 0;
  const staticScan = scanWorkspaceStaticImportEdges(resolvedCwd, targetRelSet, {
    collectPythonMetadata: hasPythonTargets,
  });

  const outgoingByFile = new Map();
  const inboundByFile = new Map();
  const allowOperationalTarget = targets.some((t) => isOperationalScratchPath(t.relPath));

  const recordEdge = (fromRel, toRel) => {
    if (!fromRel || !toRel || fromRel === toRel) return;
    if (!allowOperationalTarget && (isOperationalScratchPath(fromRel) || isOperationalScratchPath(toRel))) {
      return;
    }
    if (!outgoingByFile.has(fromRel)) outgoingByFile.set(fromRel, new Set());
    outgoingByFile.get(fromRel).add(toRel);
    if (!inboundByFile.has(toRel)) inboundByFile.set(toRel, new Set());
    inboundByFile.get(toRel).add(fromRel);
  };

  for (const edge of graphData.edges) {
    recordEdge(edge.from, edge.to);
  }
  for (const edge of staticScan.edges) {
    recordEdge(edge.from, edge.to);
  }

  // Load `.neckbeard.json` trust boundaries if present (fail-closed against symlinks)
  const trustBoundarySet = new Set(loadTrustBoundaryFiles(resolvedCwd));

  // Build per-target metadata, exported signatures, 1-hop deps/rdeps, and matching tests
  const allDepsSet = new Set();
  const allRdepsSet = new Set();
  const allTestsSet = new Set();
  const fileEntries = [];

  for (const target of targets) {
    let bytes = 0;
    let lines = 0;
    let contentForScan = '';
    if (target.exists) {
      if (target.size <= MAX_TARGET_READ_BYTES) {
        contentForScan = readRegularFileBounded(
          target.absPath,
          MAX_TARGET_READ_BYTES,
          'target file',
          resolvedCwd
        );
        bytes = Buffer.byteLength(contentForScan, 'utf8');
        lines = contentForScan.includes('\0') ? 0 : countTextLines(contentForScan);
      } else {
        const probe = inspectOversizedTargetFile(target.absPath, resolvedCwd);
        bytes = probe.bytes;
        lines = probe.lines;
        contentForScan = probe.headContent;
      }
    }

    const signals = contentForScan && !contentForScan.includes('\0')
      ? scanStaticFileSignals(contentForScan, target.relPath)
      : { sources: [], sinks: [], cryptoHits: [], domains: [] };
    if (
      hasPythonTargets &&
      target.relPath.toLowerCase().endsWith('.py') &&
      contentForScan &&
      !staticScan.pyMetaByFile.has(target.relPath)
    ) {
      const pyMeta = parsePythonModuleMetadata(contentForScan, target.relPath);
      const resolvedEntries = [];
      for (const imp of pyMeta.imports) {
        const matches = resolvePythonImportTargets(target.relPath, imp, staticScan.fileSet, staticScan.pySourceRoots);
        for (const match of matches) {
          recordEdge(target.relPath, match.targetFile);
          resolvedEntries.push({
            targetFile: match.targetFile,
            importedSymbols: match.importedSymbols,
            importedModuleAlias: match.importedModuleAlias,
            line: imp.line,
            isRelative: imp.isRelative,
            typeChecking: imp.typeChecking,
            guard: imp.guard,
            scope: imp.scope,
            rawStatement: imp.rawStatement,
          });
        }
      }
      staticScan.pyMetaByFile.set(target.relPath, pyMeta);
      staticScan.pyResolvedEdgesByFile.set(target.relPath, resolvedEntries);
    }
    const trustBoundary = trustBoundarySet.has(target.relPath) || signals.sources.length > 0;
    const hasSecuritySignal = signals.sinks.length > 0 || signals.cryptoHits.length > 0;
    const exportsList = contentForScan
      ? extractExportedSignatures(contentForScan, target.relPath, { maxSignatures: MAX_EXPORTS_PER_TARGET })
      : [];

    const rawOutgoing = [...(outgoingByFile.get(target.relPath) || [])].sort(lexCompare);
    const rawIncoming = [...(inboundByFile.get(target.relPath) || [])].sort(lexCompare);
    const targetIsTest = isTestFilePath(target.relPath);
    const targetDir = path.posix.dirname(target.relPath);
    let hasCrossDirEdge = false;

    const fileDeps = [];
    for (const dep of rawOutgoing) {
      fileDeps.push(dep);
      if (path.posix.dirname(dep) !== targetDir && !isTestFilePath(dep)) {
        hasCrossDirEdge = true;
      }
      if (!targetRelSet.has(dep)) allDepsSet.add(dep);
    }

    const fileRdeps = [];
    const fileTests = [];
    for (const caller of rawIncoming) {
      if (isTestFilePath(caller)) {
        fileTests.push(caller);
        allTestsSet.add(caller);
        if (targetIsTest) {
          fileRdeps.push(caller);
          if (!targetRelSet.has(caller)) allRdepsSet.add(caller);
        }
      } else {
        fileRdeps.push(caller);
        if (path.posix.dirname(caller) !== targetDir) {
          hasCrossDirEdge = true;
        }
        if (!targetRelSet.has(caller)) allRdepsSet.add(caller);
      }
    }

    fileEntries.push({
      path: target.relPath,
      exists: target.exists,
      lines,
      bytes,
      trustBoundary,
      hasSecuritySignal,
      hasCrossDirEdge,
      exports: exportsList,
      deps: fileDeps,
      rdeps: fileRdeps,
      testFiles: fileTests,
    });
  }

  const topDeps = [...allDepsSet].sort(lexCompare);
  const topRdeps = [...allRdepsSet].sort(lexCompare);
  const topTests = [...allTestsSet].sort(lexCompare);

  // Extract compact exported signatures for top 1-hop neighbors (deps prioritized first, then rdeps)
  const neighborCandidates = [
    ...topDeps.map((p) => ({ path: p, relation: 'dep' })),
    ...topRdeps.filter((p) => !allDepsSet.has(p)).map((p) => ({ path: p, relation: 'rdep' })),
  ].slice(0, MAX_NEIGHBOR_SIGNATURE_FILES);

  const neighborSignatures = [];
  for (const nb of neighborCandidates) {
    try {
      const absNb = path.resolve(resolvedCwd, nb.path);
      const relCheck = path.relative(resolvedCwd, absNb);
      if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
      const st = assertNotSymlinkIfExists(absNb, 'neighbor source file');
      if (!st || !st.isFile() || st.size === 0 || st.size > MAX_SCAN_FILE_BYTES) continue;
      const nbContent = readRegularFileBounded(absNb, MAX_SCAN_FILE_BYTES, 'neighbor source file', resolvedCwd);
      const nbExports = extractExportedSignatures(nbContent, nb.path, {
        maxSignatures: MAX_EXPORTS_PER_NEIGHBOR,
      });
      if (nbExports.length > 0) {
        neighborSignatures.push({
          path: nb.path,
          relation: nb.relation,
          exports: nbExports,
        });
      }
    } catch {
      // Non-fatal if neighbor is virtual (from graph.json only) or oversized
    }
  }

  // Optional $0 `crew-graph v0.3.0` batch enrichment (opt-in via `matchPattern` / `includeSinks`; 0 overhead by default)
  const rawMatchPattern =
    typeof options.matchPattern === 'string' && options.matchPattern.trim()
      ? options.matchPattern.trim()
      : null;
  const includeSinks = Boolean(options.includeSinks);
  let structuralMatches = null;
  let graphSinks = null;

  if (rawMatchPattern || includeSinks) {
    try {
      const { runCrewGraphBatch } = loadGraphOwnerLazy();
      const queries = [];
      const queryMeta = [];
      if (rawMatchPattern) {
        const matchScopeTargets = targets.slice(0, 3);
        for (const t of matchScopeTargets) {
          queries.push({
            command: 'match',
            pattern: rawMatchPattern,
            inBlastRadius: t.relPath,
            top: MAX_GRAPH_MATCH_RESULTS,
          });
          queryMeta.push({ kind: 'match', target: t.relPath });
        }
      }
      if (includeSinks) {
        for (const t of targets.slice(0, 6)) {
          queries.push({
            command: 'stores',
            prefix: t.relPath,
            directOnly: true,
            top: 6,
          });
          queryMeta.push({ kind: 'stores', target: t.relPath });
        }
      }
      if (queries.length > 0) {
        const batchRes = runCrewGraphBatch({
          cwd: resolvedCwd,
          queries,
          jobs: options.jobs,
          concurrent: true,
          env,
        });
        if (batchRes.ok && Array.isArray(batchRes.results)) {
          const seenMatches = new Set();
          const collectedMatches = [];
          let totalMatchCount = 0;
          const seenSinks = new Set();
          const collectedSinks = [];
          const sinkByKind = {};
          let totalSinks = 0;

          for (let i = 0; i < batchRes.results.length && i < queryMeta.length; i += 1) {
            const item = batchRes.results[i];
            const meta = queryMeta[i];
            if (!item || !item.ok) continue;
            if (meta.kind === 'match' && Array.isArray(item.matches)) {
              totalMatchCount = Math.max(totalMatchCount, Number.isInteger(item.totalMatches) ? item.totalMatches : item.matches.length);
              for (const m of item.matches) {
                if (!m || typeof m.file !== 'string') continue;
                const key = `${m.file}:${m.line || 0}:${m.column || 0}`;
                if (seenMatches.has(key)) continue;
                seenMatches.add(key);
                if (collectedMatches.length < MAX_GRAPH_MATCH_RESULTS) {
                  collectedMatches.push({
                    file: m.file,
                    line: Number.isInteger(m.line) ? m.line : null,
                    ...(typeof m.function === 'string' && m.function ? { fn: m.function } : {}),
                    snippet: truncateCompactSnippet(m.snippet, 120),
                  });
                }
              }
            } else if (meta.kind === 'stores') {
              if (item.byKind && typeof item.byKind === 'object') {
                for (const [k, v] of Object.entries(item.byKind)) {
                  if (Number.isInteger(v) && v > 0) {
                    sinkByKind[k] = (sinkByKind[k] || 0) + v;
                  }
                }
              }
              if (Number.isInteger(item.sinkCount)) totalSinks += item.sinkCount;
              if (Array.isArray(item.sinks)) {
                for (const s of item.sinks) {
                  if (!s || typeof s.file !== 'string') continue;
                  const key = `${s.file}:${s.line || 0}:${s.kind || ''}:${s.api || ''}`;
                  if (seenSinks.has(key)) continue;
                  seenSinks.add(key);
                  if (collectedSinks.length < MAX_GRAPH_SINK_RESULTS) {
                    collectedSinks.push({
                      file: s.file,
                      line: Number.isInteger(s.line) ? s.line : null,
                      kind: s.kind || 'unknown',
                      api: s.api || '',
                      ...(typeof s.function === 'string' && s.function ? { fn: s.function } : {}),
                    });
                  }
                }
              }
            }
          }

          if (rawMatchPattern) {
            structuralMatches = {
              pattern: rawMatchPattern,
              totalMatches: Math.max(totalMatchCount, collectedMatches.length),
              matches: collectedMatches,
            };
          }
          if (includeSinks) {
            graphSinks = {
              totalSinks: Math.max(totalSinks, collectedSinks.length),
              byKind: sinkByKind,
              sinks: collectedSinks,
            };
          }
        }
      }
    } catch {
      // Best-effort enrichment when crew-graph v0.3.0 is installed; never fail pack
    }
  }

  const pythonContext = hasPythonTargets
    ? buildPythonContextEnrichment({
        resolvedCwd,
        targetPyFiles,
        pyMetaByFile: staticScan.pyMetaByFile,
        pyResolvedEdgesByFile: staticScan.pyResolvedEdgesByFile,
        sourceRoots: staticScan.pySourceRoots,
        combinedOutgoing: outgoingByFile,
        isTestFilePath,
      })
    : null;

  const graphStatus = graphData.available ? 'present' : 'absent';
  const graphWarning = graphData.available
    ? null
    : 'GRAPH-ABSENT: static-import-fallback only (run `crew-flashmob graph build` for full symbol/reachability graph)';

  const rawPack = {
    schemaVersion: CONTEXT_PACK_SCHEMA_VERSION,
    slice: sliceHandle,
    graphSource: graphData.source,
    graphStatus,
    ...(graphWarning ? { graphWarning } : {}),
    graphPath: displayGraphPath,
    targetCount: fileEntries.length,
    files: fileEntries,
    deps: topDeps,
    rdeps: topRdeps,
    testFiles: topTests,
    neighborSignatures,
    ...(pythonContext ? { pythonContext } : {}),
    ...(structuralMatches ? { structuralMatches } : {}),
    ...(graphSinks ? { graphSinks } : {}),
    truncated: false,
    omittedCount: 0,
  };

  if (resolvedOutPath) {
    const requestedOutMax =
      options.outMaxBytes !== undefined && options.outMaxBytes !== null
        ? options.outMaxBytes
        : options.maxBytes !== undefined && options.maxBytes !== null
          ? options.maxBytes
          : MAX_PACK_OUT_FILE_BYTES;
    if (
      !Number.isInteger(requestedOutMax) ||
      requestedOutMax < MIN_PACK_MAX_BYTES ||
      requestedOutMax > MAX_PACK_OUT_FILE_BYTES
    ) {
      throw new FlashmobError(
        'BadMaxBytes',
        `Invalid outMaxBytes: expected integer between ${MIN_PACK_MAX_BYTES} and ${MAX_PACK_OUT_FILE_BYTES}`
      );
    }
    // Leave 1 byte for trailing newline on disk (`<= 16 KiB` total file bytes)
    const filePack = capContextPack(
      { ...rawPack, outPath: displayOutPath },
      Math.max(MIN_PACK_MAX_BYTES, requestedOutMax - 1)
    );
    const fileJson = `${JSON.stringify(filePack)}\n`;
    const fileBytesWritten = Buffer.byteLength(fileJson, 'utf8');
    writeAtomicNoFollow(resolvedOutPath, fileJson, 'context pack output', 0o600);

    const outPack = {
      ...rawPack,
      outPath: displayOutPath,
      outBytes: fileBytesWritten,
    };
    if (options.uncapped === true) {
      return outPack;
    }
    return capContextPack(outPack, effectiveReturnMaxBytes);
  }

  if (options.uncapped === true) {
    return rawPack;
  }
  return capContextPack(rawPack, effectiveReturnMaxBytes);
}

function parseSignatureLineLinear(rawSig) {
  const s = String(rawSig || '');
  if (s.charCodeAt(0) === 76) {
    let i = 1;
    while (i < s.length && s.charCodeAt(i) >= 48 && s.charCodeAt(i) <= 57) {
      i += 1;
    }
    if (i > 1 && s.charCodeAt(i) === 58) {
      return {
        line: Number.parseInt(s.slice(1, i), 10),
        signature: s.slice(i + 1).trim(),
      };
    }
  }
  return { line: 0, signature: s };
}

function buildToonPythonContext(pc) {
  if (!pc || typeof pc !== 'object') return null;
  const initReExports = (pc.initReExports || []).map((re) => ({
    initFile: re.initFile || '',
    line: Number.isInteger(re.line) ? re.line : 0,
    target: re.target || '',
    symbols: Array.isArray(re.symbols) ? re.symbols.join(' ') : '',
  }));
  const cycleWarnings = (pc.cycleWarnings || []).map((cw) => ({
    kind: cw.kind || 'cycle',
    warning: cw.warning || '',
  }));
  const docRefs = (pc.docRefs || []).map((dr) => ({
    path: dr.path || '',
    lines: Array.isArray(dr.lines) ? dr.lines.join('+') : '',
    symbols: Array.isArray(dr.symbols) ? dr.symbols.join(' ') : '',
  }));
  return {
    importStyle: pc.importStyle || { convention: 'unknown', absoluteCount: 0, relativeCount: 0, sampledFiles: 0 },
    ...(initReExports.length > 0 ? { initReExports } : {}),
    ...(cycleWarnings.length > 0 ? { cycleWarnings } : {}),
    ...(docRefs.length > 0 ? { docRefs } : {}),
  };
}

function buildToonContextFilesAndSymbols(srcFiles, includePerFileEdges) {
  const multiTarget = srcFiles.length > 1;
  const files = new Array(srcFiles.length);
  const symbols = [];
  for (let fi = 0; fi < srcFiles.length; fi += 1) {
    const f = srcFiles[fi];
    const row = {
      path: f.path,
      exists: Boolean(f.exists),
      lines: Number.isInteger(f.lines) ? f.lines : 0,
      bytes: Number.isInteger(f.bytes) ? f.bytes : 0,
      trustBoundary: Boolean(f.trustBoundary),
    };
    if (multiTarget && includePerFileEdges) {
      row.deps = Array.isArray(f.deps) ? f.deps.join(' ') : '';
      row.rdeps = Array.isArray(f.rdeps) ? f.rdeps.join(' ') : '';
      row.testFiles = Array.isArray(f.testFiles) ? f.testFiles.join(' ') : '';
    }
    files[fi] = row;
    for (const rawSig of f.exports || []) {
      const parsed = parseSignatureLineLinear(rawSig);
      symbols.push(
        multiTarget
          ? { target: fi, line: parsed.line, signature: parsed.signature }
          : { line: parsed.line, signature: parsed.signature }
      );
    }
  }
  return { files, symbols };
}

function buildToonMatchesAndSinks(pack) {
  const out = {};
  if (pack.structuralMatches) {
    out.structuralMatches = {
      pattern: pack.structuralMatches.pattern,
      totalMatches: pack.structuralMatches.totalMatches,
      matches: (pack.structuralMatches.matches || []).map((m) => ({
        file: m.file,
        line: Number.isInteger(m.line) ? m.line : 0,
        fn: m.fn || '',
        snippet: m.snippet || '',
      })),
    };
  }
  if (pack.graphSinks) {
    out.graphSinks = {
      totalSinks: pack.graphSinks.totalSinks,
      byKind: pack.graphSinks.byKind || {},
      sinks: (pack.graphSinks.sinks || []).map((s) => ({
        file: s.file,
        line: Number.isInteger(s.line) ? s.line : 0,
        kind: s.kind || 'unknown',
        api: s.api || '',
        fn: s.fn || '',
      })),
    };
  }
  return out;
}

function toToonContextPack(pack, opts = {}) {
  if (!pack || typeof pack !== 'object' || Array.isArray(pack)) {
    throw new FlashmobError('BadPack', 'Invalid context pack: expected object');
  }
  const srcFiles = Array.isArray(pack.files) ? pack.files : [];
  const srcNeighbors = Array.isArray(pack.neighborSignatures) ? pack.neighborSignatures : [];
  const neighborLimit = Number.isInteger(opts.neighborLimit) ? opts.neighborLimit : srcNeighbors.length;
  const { files, symbols } = buildToonContextFilesAndSymbols(srcFiles, opts.includePerFileEdges !== false);
  const neighborSignatures = srcNeighbors.slice(0, Math.max(0, neighborLimit)).map((nb) => ({
    path: nb.path,
    relation: nb.relation || 'dep',
    exports: Array.isArray(nb.exports) ? nb.exports.join(' ; ') : '',
  }));
  const omittedRows =
    (Number.isInteger(pack.omittedCount) ? pack.omittedCount : (pack.omittedRows || 0)) +
    Math.max(0, srcNeighbors.length - neighborSignatures.length);
  const pyCtx = opts.includePythonContext === false ? null : buildToonPythonContext(pack.pythonContext);
  return {
    schemaVersion: pack.schemaVersion || CONTEXT_PACK_SCHEMA_VERSION,
    ...(pack.slice ? { slice: pack.slice } : {}),
    graphSource: pack.graphSource || 'static-import-fallback',
    ...(pack.graphStatus ? { graphStatus: pack.graphStatus } : {}),
    ...(pack.graphWarning ? { graphWarning: pack.graphWarning } : {}),
    ...(pack.graphPath ? { graphPath: pack.graphPath } : {}),
    ...(pack.outPath ? { outPath: pack.outPath } : {}),
    ...(Number.isInteger(pack.outBytes) ? { outBytes: pack.outBytes } : {}),
    targetCount: Number.isInteger(pack.targetCount) ? pack.targetCount : srcFiles.length,
    files,
    exports: symbols,
    deps: Array.isArray(pack.deps) ? pack.deps : [],
    rdeps: Array.isArray(pack.rdeps) ? pack.rdeps : [],
    testFiles: Array.isArray(pack.testFiles) ? pack.testFiles : [],
    ...(neighborSignatures.length > 0 ? { neighborSignatures } : {}),
    ...(pyCtx ? { pythonContext: pyCtx } : {}),
    ...buildToonMatchesAndSinks(pack),
    truncated: Boolean(pack.truncated) || omittedRows > 0,
    omittedRows,
  };
}

function formatContextPackToon(pack, maxBytes = DEFAULT_PACK_STDOUT_MAX_BYTES - 1) {
  if (!Number.isInteger(maxBytes) || maxBytes < MIN_PACK_MAX_BYTES - 1) {
    throw new FlashmobError(
      'BadMaxBytes',
      `Invalid maxBytes: expected integer >= ${MIN_PACK_MAX_BYTES - 1} (got ${maxBytes})`
    );
  }
  const { encodeToon, capToonPayload } = loadToonFormatLazy();
  const toonOpts = { minTabularRows: 1 };
  const fullObj = toToonContextPack(pack);
  const fullEncoded = encodeToon(fullObj, toonOpts);
  if (Buffer.byteLength(fullEncoded, 'utf8') <= maxBytes) {
    return fullEncoded;
  }
  const totalNeighbors = Array.isArray(pack && pack.neighborSignatures) ? pack.neighborSignatures.length : 0;
  if (totalNeighbors > 0) {
    const zeroNeighbors = encodeToon(toToonContextPack(pack, { neighborLimit: 0 }), toonOpts);
    if (Buffer.byteLength(zeroNeighbors, 'utf8') <= maxBytes) {
      let lo = 1;
      let hi = totalNeighbors - 1;
      let best = zeroNeighbors;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const cand = encodeToon(toToonContextPack(pack, { neighborLimit: mid }), toonOpts);
        if (Buffer.byteLength(cand, 'utf8') <= maxBytes) {
          best = cand;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      return best;
    }
  }
  const compactObj = toToonContextPack(pack, { neighborLimit: 0, includePerFileEdges: false });
  return capToonPayload(compactObj, maxBytes, toonOpts);
}

function formatContextPackHuman(pack) {
  const lines = [
    `CrewFlashMob Context Pack (graph=${pack.graphSource}${pack.graphPath ? `:${pack.graphPath}` : ''}${pack.slice ? `, slice=@${pack.slice}` : ''}, targets=${pack.targetCount}, bytes=${pack.bytes})`,
  ];
  for (const f of pack.files || []) {
    const tb = f.trustBoundary ? ' [TRUST-BOUNDARY]' : '';
    const status = f.exists ? `${f.lines}L, ${f.bytes}B` : 'new/missing';
    lines.push(`  Target: ${f.path} (${status})${tb}`);
    if (Array.isArray(f.deps) && f.deps.length > 0) {
      lines.push(`    deps: ${f.deps.join(', ')}`);
    }
    if (Array.isArray(f.rdeps) && f.rdeps.length > 0) {
      lines.push(`    rdeps: ${f.rdeps.join(', ')}`);
    }
    for (const sig of (f.exports || []).slice(0, 16)) {
      lines.push(`    export: ${sig}`);
    }
    if ((f.exports || []).length > 16) {
      lines.push(`    ... (+${f.exports.length - 16} more export(s))`);
    }
  }
  lines.push(`  1-Hop Outgoing Deps (${(pack.deps || []).length}): ${(pack.deps || []).join(', ') || '(none)'}`);
  lines.push(`  1-Hop Incoming Callers (${(pack.rdeps || []).length}): ${(pack.rdeps || []).join(', ') || '(none)'}`);
  lines.push(`  Matching Test Files (${(pack.testFiles || []).length}): ${(pack.testFiles || []).join(', ') || '(none)'}`);
  if (pack.pythonContext && typeof pack.pythonContext === 'object') {
    const pc = pack.pythonContext;
    if (pc.importStyle) {
      const ex = pc.importStyle.example ? `; e.g. ${pc.importStyle.example}` : '';
      lines.push(
        `  Python Import Style: ${pc.importStyle.convention} (abs=${pc.importStyle.absoluteCount}, rel=${pc.importStyle.relativeCount}, sampled=${pc.importStyle.sampledFiles}${ex})`
      );
    }
    if (Array.isArray(pc.initReExports) && pc.initReExports.length > 0) {
      lines.push(`  Python __init__.py Re-Exports (${pc.initReExports.length}):`);
      for (const re of pc.initReExports.slice(0, 8)) {
        const aliasNote = Array.isArray(re.aliases) && re.aliases.length > 0
          ? ` aliases=[${re.aliases.map((a) => `${a.exported}=${a.source}`).join(', ')}]`
          : '';
        const allNote = Array.isArray(re.inDunderAll) && re.inDunderAll.length > 0
          ? ` __all__=[${re.inDunderAll.join(', ')}]`
          : '';
        lines.push(`    ${re.initFile}:L${re.line} -> ${re.target}: ${re.symbols.join(', ')}${aliasNote}${allNote}`);
      }
    }
    if (Array.isArray(pc.cycleWarnings) && pc.cycleWarnings.length > 0) {
      lines.push(`  Python Cycle / TYPE_CHECKING Warnings (${pc.cycleWarnings.length}):`);
      for (const cw of pc.cycleWarnings.slice(0, 8)) {
        lines.push(`    [${cw.kind}] ${cw.warning}`);
      }
    }
    if (Array.isArray(pc.docRefs) && pc.docRefs.length > 0) {
      lines.push(`  Python Docs Symbol Refs (${pc.docRefs.length}):`);
      for (const dr of pc.docRefs.slice(0, 8)) {
        lines.push(`    ${dr.path} (L${(dr.lines || []).join(', L')}) [${(dr.symbols || []).join(', ')}]`);
      }
    }
  }
  if (pack.outPath) {
    lines.push(`  Written Atomically: ${pack.outPath} (${pack.outBytes} B)`);
  }
  if (pack.truncated && pack.omittedCount > 0) {
    lines.push(`  ... (+${pack.omittedCount} entries pruned to fit byte budget)`);
  }
  return lines.join('\n');
}

module.exports = {
  CONTEXT_PACK_SCHEMA_VERSION,
  DEFAULT_PACK_STDOUT_MAX_BYTES,
  MAX_PACK_OUT_FILE_BYTES,
  MIN_PACK_MAX_BYTES,
  MAX_PY_INIT_REEXPORTS,
  MAX_PY_CYCLE_WARNINGS,
  MAX_PY_DOC_REF_FILES,
  isTestFilePath,
  extractExportedSignatures,
  parsePythonModuleMetadata,
  detectPythonSourceRoots,
  resolvePythonImportTargets,
  buildPythonContextEnrichment,
  capContextPack,
  buildContextPack,
  toToonContextPack,
  formatContextPackToon,
  formatContextPackHuman,
};
