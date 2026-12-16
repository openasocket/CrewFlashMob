'use strict';
/**
 * Zero-dependency O(N) Python Dependency, Re-Export, Cycle, Import-Style,
 * and Docs Reference Analyzer (`lib/python-context.js`) for CrewFlashMob ZTCP
 * Context Packs (`lib/context-pack.js`).
 *
 * Security & Performance Invariants:
 *   - Node >= 18 stdlib only; zero external Python process execution.
 *   - Strictly O(N) character/line scanners; zero backtracking regexes.
 *   - Fail-safe symlink skipping on workspace/docs traversal and O_NOFOLLOW
 *     bounded reads via `lib/fs-safe.js`.
 *   - All emitted arrays/fields strictly bounded per `docs/LIMITS-AND-CAPS.md`.
 */

const fs = require('fs');
const path = require('path');
const { normalizePath } = require('./flashmob');
const { readRegularFileBounded } = require('./fs-safe');

const MAX_SCAN_LINE_CHARS = 2048;
const MAX_SCAN_FILE_BYTES = 512 * 1024;
const MAX_WORKSPACE_SCAN_DEPTH = 20;
const MAX_MULTILINE_CONTINUATION_LINES = 64;

const MAX_PY_INIT_REEXPORTS = 12;
const MAX_PY_REEXPORT_SYMBOLS_PER_FILE = 16;
const MAX_PY_REEXPORT_ALIASES_PER_FILE = 8;
const MAX_PY_CYCLE_WARNINGS = 12;
const MAX_PY_GUARDS_PER_WARNING = 4;
const MAX_PY_DOC_REF_FILES = 12;
const MAX_PY_DOC_REF_LINES_PER_FILE = 12;
const MAX_PY_DOC_REF_SYMBOLS_PER_FILE = 8;
const MAX_DOCS_SCAN_FILES = 500;
const MAX_DOCS_SCAN_TOTAL_BYTES = 8 * 1024 * 1024;

const PY_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
  'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
  'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
  'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
  'match', 'case', 'type',
]);

// Common short lowercase English words that should only match in docs when
// qualified (e.g., `requests.get`, `:: get`, `` `get` ``, `:func:`~...get``).
const GENERIC_DOC_WORDS = new Set([
  'add', 'all', 'any', 'app', 'arg', 'args', 'base', 'body', 'bool', 'call',
  'case', 'cast', 'check', 'class', 'clean', 'clear', 'close', 'code', 'copy',
  'core', 'data', 'date', 'debug', 'default', 'dict', 'dir', 'doc', 'docs',
  'done', 'dump', 'each', 'echo', 'edit', 'emit', 'empty', 'end', 'env', 'err',
  'error', 'eval', 'exec', 'exit', 'false', 'file', 'files', 'filter', 'find',
  'first', 'flag', 'flags', 'flush', 'form', 'format', 'from', 'func', 'get',
  'group', 'hash', 'head', 'header', 'headers', 'help', 'helper', 'host', 'html',
  'http', 'https', 'idle', 'index', 'info', 'init', 'input', 'int', 'item',
  'items', 'join', 'json', 'key', 'keys', 'kind', 'last', 'left', 'len', 'line',
  'lines', 'link', 'list', 'load', 'local', 'lock', 'log', 'loop', 'main', 'make',
  'map', 'mark', 'match', 'max', 'merge', 'meta', 'min', 'mode', 'model', 'move',
  'msg', 'name', 'names', 'new', 'next', 'node', 'none', 'note', 'null', 'num',
  'obj', 'open', 'opt', 'opts', 'order', 'out', 'output', 'page', 'pair', 'param',
  'parse', 'part', 'pass', 'path', 'paths', 'peek', 'pipe', 'plan', 'poll', 'pool',
  'pop', 'port', 'post', 'print', 'proxy', 'pull', 'push', 'put', 'query', 'queue',
  'quit', 'raise', 'range', 'rank', 'rate', 'raw', 'read', 'real', 'recv', 'ref',
  'render', 'repr', 'req', 'request', 'res', 'reset', 'response', 'rest', 'result',
  'retry', 'return', 'right', 'role', 'root', 'route', 'row', 'rows', 'rule', 'run',
  'safe', 'save', 'scan', 'scope', 'seed', 'seek', 'self', 'send', 'serve', 'server',
  'session', 'set', 'setup', 'show', 'sign', 'sink', 'size', 'skip', 'slice', 'slot',
  'slug', 'snap', 'sort', 'source', 'span', 'spec', 'split', 'start', 'stat', 'state',
  'status', 'stem', 'step', 'stop', 'store', 'str', 'stream', 'stub', 'sum', 'swap',
  'sync', 'table', 'tag', 'tags', 'tail', 'take', 'target', 'task', 'temp', 'term',
  'test', 'tests', 'text', 'this', 'tick', 'time', 'title', 'token', 'trace', 'tree',
  'trim', 'true', 'type', 'types', 'unit', 'update', 'url', 'urls', 'used', 'user',
  'util', 'utils', 'uuid', 'val', 'value', 'values', 'var', 'vars', 'view', 'views',
  'void', 'wait', 'walk', 'warn', 'watch', 'with', 'work', 'wrap', 'write', 'yaml',
  'zero', 'zone',
]);

const DOC_SKIP_DIRS = new Set([
  '.git', '_build', 'build', 'dist', 'node_modules', '__pycache__', '.venv', 'venv',
  '.doctrees', '.tox', '.pytest_cache', '.mypy_cache',
]);

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isPyIdentStart(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isPyIdentPart(code) {
  return isPyIdentStart(code) || (code >= 48 && code <= 57);
}

function isValidPyIdent(str) {
  if (typeof str !== 'string' || !str || str.length > 128) return false;
  if (!isPyIdentStart(str.charCodeAt(0))) return false;
  for (let i = 1; i < str.length; i += 1) {
    if (!isPyIdentPart(str.charCodeAt(i))) return false;
  }
  return true;
}

function isValidPyDottedIdent(str) {
  if (typeof str !== 'string' || !str || str.length > 200) return false;
  const parts = str.split('.');
  for (const part of parts) {
    if (!isValidPyIdent(part)) return false;
  }
  return true;
}

function collapseSpacesBounded(raw, maxLen = 120) {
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

function countIndent(rawLine) {
  let indent = 0;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine.charCodeAt(i);
    if (ch === 32) indent += 1;
    else if (ch === 9) indent += 4;
    else break;
  }
  return indent;
}

/**
 * Strip Python `#` comments and triple-quoted string bodies in a single O(N) pass,
 * preserving single-line string literals (needed for `__all__ = ["sym"]`).
 */
function stripPythonLine(rawLine, state) {
  const line = rawLine.length > MAX_SCAN_LINE_CHARS ? rawLine.slice(0, MAX_SCAN_LINE_CHARS) : rawLine;
  let out = '';
  let i = 0;

  while (i < line.length) {
    if (state.tripleQuote) {
      const q = state.tripleQuote;
      const closeIdx = line.indexOf(q, i);
      if (closeIdx === -1) {
        return out;
      }
      // Check odd number of preceding backslashes
      let bs = 0;
      for (let b = closeIdx - 1; b >= i && line.charCodeAt(b) === 92; b -= 1) bs += 1;
      if (bs % 2 === 1) {
        i = closeIdx + 1;
        continue;
      }
      state.tripleQuote = null;
      i = closeIdx + 3;
      out += ' ';
      continue;
    }

    const ch = line[i];
    if (ch === '#') {
      break;
    }
    if ((ch === '"' || ch === '\'') && line[i + 1] === ch && line[i + 2] === ch) {
      const q = ch + ch + ch;
      const closeIdx = line.indexOf(q, i + 3);
      if (closeIdx === -1) {
        state.tripleQuote = q;
        break;
      }
      // Verify closing triple quote is not escaped
      let searchFrom = i + 3;
      let closedAt = -1;
      while (searchFrom < line.length) {
        const idx = line.indexOf(q, searchFrom);
        if (idx === -1) break;
        let bs = 0;
        for (let b = idx - 1; b >= searchFrom && line.charCodeAt(b) === 92; b -= 1) bs += 1;
        if (bs % 2 === 0) {
          closedAt = idx;
          break;
        }
        searchFrom = idx + 1;
      }
      if (closedAt === -1) {
        state.tripleQuote = q;
        break;
      }
      out += ' ';
      i = closedAt + 3;
      continue;
    }

    if (ch === '"' || ch === '\'') {
      const q = ch;
      out += q;
      i += 1;
      while (i < line.length) {
        if (line[i] === '\\') {
          out += line.slice(i, Math.min(line.length, i + 2));
          i += 2;
          continue;
        }
        out += line[i];
        if (line[i] === q) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Detect `if TYPE_CHECKING:`, `if t.TYPE_CHECKING:`, `if typing.TYPE_CHECKING:`,
 * `if TYPE_CHECKING and ...:` (rejecting `if not TYPE_CHECKING:`). Strictly O(L).
 */
function isTypeCheckingGuardLine(trimmedCode) {
  if (!trimmedCode || !trimmedCode.endsWith(':')) return false;
  let cond = null;
  if (trimmedCode.startsWith('if ')) {
    cond = trimmedCode.slice(3, -1).trim();
  } else if (trimmedCode.startsWith('elif ')) {
    cond = trimmedCode.slice(5, -1).trim();
  } else {
    return false;
  }
  if (!cond || !cond.includes('TYPE_CHECKING')) return false;

  // Linearly tokenize identifiers/dotted-identifiers/operators
  const tokens = [];
  let i = 0;
  while (i < cond.length) {
    const code = cond.charCodeAt(i);
    if (code <= 32 || code === 40 || code === 41) {
      i += 1;
      continue;
    }
    if (isPyIdentStart(code)) {
      const start = i;
      i += 1;
      while (i < cond.length && (isPyIdentPart(cond.charCodeAt(i)) || cond.charCodeAt(i) === 46)) {
        i += 1;
      }
      tokens.push(cond.slice(start, i));
      continue;
    }
    tokens.push(cond[i]);
    i += 1;
  }

  for (let idx = 0; idx < tokens.length; idx += 1) {
    const tok = tokens[idx];
    if (tok === 'TYPE_CHECKING' || tok.endsWith('.TYPE_CHECKING')) {
      const prev = idx > 0 ? tokens[idx - 1] : '';
      if (prev === 'not') return false;
      return true;
    }
  }
  return false;
}

function collectPythonContinuation(cleanedLines, startIdx) {
  let acc = '';
  let parenDepth = 0;
  let endIdx = startIdx;
  const maxEnd = Math.min(cleanedLines.length, startIdx + MAX_MULTILINE_CONTINUATION_LINES);

  for (let idx = startIdx; idx < maxEnd; idx += 1) {
    let piece = cleanedLines[idx].trim();
    endIdx = idx;
    const hasBackslash = piece.endsWith('\\');
    if (hasBackslash) {
      piece = piece.slice(0, -1).trimEnd();
    }
    if (piece) {
      acc = acc ? `${acc} ${piece}` : piece;
      // Track () and [] outside quotes
      let inQuote = null;
      for (let k = 0; k < piece.length; k += 1) {
        const ch = piece[k];
        if (inQuote) {
          if (ch === '\\') { k += 1; continue; }
          if (ch === inQuote) inQuote = null;
          continue;
        }
        if (ch === '"' || ch === '\'') {
          inQuote = ch;
        } else if (ch === '(' || ch === '[') {
          parenDepth += 1;
        } else if ((ch === ')' || ch === ']') && parenDepth > 0) {
          parenDepth -= 1;
        }
      }
    }
    if (parenDepth === 0 && !hasBackslash) {
      break;
    }
  }
  return { statement: acc, endIdx };
}

function parseQuotedStringList(rawText) {
  const items = [];
  let i = 0;
  while (i < rawText.length) {
    const ch = rawText[i];
    if (ch === '"' || ch === '\'') {
      const q = ch;
      i += 1;
      let val = '';
      while (i < rawText.length && rawText[i] !== q) {
        if (rawText[i] === '\\' && i + 1 < rawText.length) {
          val += rawText[i + 1];
          i += 2;
          continue;
        }
        val += rawText[i];
        i += 1;
      }
      if (i < rawText.length && rawText[i] === q) {
        i += 1;
        const clean = val.trim();
        if (clean && isValidPyIdent(clean)) {
          items.push(clean);
        }
      }
      continue;
    }
    i += 1;
  }
  return items;
}

function parseFromImportStatement(stmt, lineNo, scopeInfo) {
  // Expected: `from <mod> import <items>`
  const impIdx = stmt.indexOf(' import ');
  if (impIdx < 5) return null;
  const rawModule = stmt.slice(5, impIdx).trim();
  if (!rawModule || rawModule.length > 200) return null;

  let dots = 0;
  while (dots < rawModule.length && rawModule[dots] === '.') dots += 1;
  const isRelative = dots > 0;
  const moduleTail = rawModule.slice(dots).trim();
  if (moduleTail && !isValidPyDottedIdent(moduleTail)) return null;
  if (!isRelative && !moduleTail) return null;

  let rest = stmt.slice(impIdx + 8).trim();
  if (rest.startsWith('(') && rest.endsWith(')')) {
    rest = rest.slice(1, -1).trim();
  } else if (rest.startsWith('(')) {
    const closeIdx = rest.indexOf(')');
    rest = closeIdx !== -1 ? rest.slice(1, closeIdx).trim() : rest.slice(1).trim();
  }
  if (!rest) return null;

  const names = [];
  for (const part of rest.split(',')) {
    const clean = part.trim();
    if (!clean) continue;
    if (clean === '*') {
      names.push({ name: '*', alias: '*' });
      continue;
    }
    const asIdx = clean.indexOf(' as ');
    if (asIdx !== -1) {
      const orig = clean.slice(0, asIdx).trim();
      const alias = clean.slice(asIdx + 4).trim();
      if (isValidPyIdent(orig) && isValidPyIdent(alias)) {
        names.push({ name: orig, alias });
      }
    } else if (isValidPyIdent(clean)) {
      names.push({ name: clean, alias: clean });
    }
  }
  if (names.length === 0) return null;

  return {
    kind: 'from',
    rawModule,
    isRelative,
    dots,
    moduleTail,
    names,
    line: lineNo,
    typeChecking: scopeInfo.typeChecking,
    guard: scopeInfo.guard,
    scope: scopeInfo.scope,
    rawStatement: collapseSpacesBounded(stmt, 120),
  };
}

function parsePlainImportStatement(stmt, lineNo, scopeInfo) {
  // Expected: `import <mod> [as <alias>], ...`
  const rest = stmt.slice(7).trim();
  if (!rest) return [];
  const results = [];
  for (const part of rest.split(',')) {
    const clean = part.trim();
    if (!clean) continue;
    const asIdx = clean.indexOf(' as ');
    let mod = clean;
    let alias = null;
    if (asIdx !== -1) {
      mod = clean.slice(0, asIdx).trim();
      alias = clean.slice(asIdx + 4).trim();
      if (!isValidPyIdent(alias)) continue;
    }
    if (!isValidPyDottedIdent(mod)) continue;
    results.push({
      kind: 'import',
      rawModule: mod,
      isRelative: false,
      dots: 0,
      moduleTail: mod,
      alias: alias || mod,
      names: [],
      line: lineNo,
      typeChecking: scopeInfo.typeChecking,
      guard: scopeInfo.guard,
      scope: scopeInfo.scope,
      rawStatement: collapseSpacesBounded(stmt, 120),
    });
  }
  return results;
}

function parseTopLevelAssignment(trimmedCode, lineNo) {
  // Match `name = rhs` or `name: Type = rhs` at top level, rejecting `==`, `!=`, `<=`, `>=`, `:=`.
  let i = 0;
  if (!isPyIdentStart(trimmedCode.charCodeAt(0))) return null;
  while (i < trimmedCode.length && isPyIdentPart(trimmedCode.charCodeAt(i))) i += 1;
  const lhs = trimmedCode.slice(0, i);
  if (!lhs || PY_KEYWORDS.has(lhs)) return null;

  let j = i;
  while (j < trimmedCode.length && (trimmedCode[j] === ' ' || trimmedCode[j] === '\t')) j += 1;

  // Optional type annotation `: SomeType` before `=`
  if (j < trimmedCode.length && trimmedCode[j] === ':') {
    if (trimmedCode[j + 1] === '=') return null; // walrus
    const eqPos = trimmedCode.indexOf('=', j + 1);
    if (eqPos === -1) return null;
    j = eqPos;
  }

  if (j >= trimmedCode.length || trimmedCode[j] !== '=') return null;
  if (trimmedCode[j + 1] === '=') return null; // `==`
  const rhs = trimmedCode.slice(j + 1).trim();
  if (!rhs) return null;

  // Direct alias `foo = bar`
  if (isValidPyIdent(rhs) && !PY_KEYWORDS.has(rhs)) {
    return { name: lhs, rhsIdent: rhs, rhsAttr: null, line: lineNo };
  }
  // Module attribute alias `foo = mod.attr` or `foo = pkg.mod.attr`
  const lastDot = rhs.lastIndexOf('.');
  if (lastDot > 0) {
    const left = rhs.slice(0, lastDot);
    const right = rhs.slice(lastDot + 1);
    if (isValidPyDottedIdent(left) && isValidPyIdent(right) && !PY_KEYWORDS.has(left)) {
      return { name: lhs, rhsIdent: left, rhsAttr: right, line: lineNo };
    }
  }
  return { name: lhs, rhsIdent: null, rhsAttr: null, line: lineNo };
}

/**
 * Strictly O(N) Python static metadata parser.
 * Extracts imports (with `TYPE_CHECKING` / function-deferred scope), `__all__`,
 * top-level alias assignments, and public symbol names.
 */
function parsePythonModuleMetadata(content, relPath = '') {
  if (typeof content !== 'string' || !content || content.includes('\0')) {
    return {
      relPath,
      imports: [],
      dunderAll: null,
      topAliases: [],
      publicSymbols: [],
    };
  }

  const rawLines = content.replace(/\r\n/g, '\n').split('\n');
  const stripState = { tripleQuote: null };
  const cleanedLines = new Array(rawLines.length);
  const indents = new Array(rawLines.length);

  for (let i = 0; i < rawLines.length; i += 1) {
    const cleaned = stripPythonLine(rawLines[i], stripState);
    cleanedLines[i] = cleaned;
    indents[i] = countIndent(rawLines[i]);
  }

  const imports = [];
  const topAliases = [];
  const declaredSymbols = [];
  const declaredSet = new Set();
  let dunderAll = null;

  let tcGuard = null; // { indent, guardText, line }
  let defIndent = null; // indentation of enclosing `def` / `async def`

  const addSymbol = (name) => {
    if (!name || name.startsWith('_') || PY_KEYWORDS.has(name) || declaredSet.has(name)) return;
    declaredSet.add(name);
    declaredSymbols.push(name);
  };

  for (let i = 0; i < cleanedLines.length; i += 1) {
    const trimmed = cleanedLines[i].trim();
    if (!trimmed) continue;
    const indent = indents[i];
    const lineNo = i + 1;

    if (tcGuard !== null && indent <= tcGuard.indent) {
      tcGuard = null;
    }
    if (defIndent !== null && indent <= defIndent) {
      defIndent = null;
    }

    // Track `if TYPE_CHECKING:` / `if t.TYPE_CHECKING:` blocks
    if (isTypeCheckingGuardLine(trimmed)) {
      tcGuard = {
        indent,
        guardText: collapseSpacesBounded(trimmed, 80),
        line: lineNo,
      };
      continue;
    }

    // Track function definitions for deferred-import classification + public symbols
    if (trimmed.startsWith('def ') || trimmed.startsWith('async def ')) {
      if (defIndent === null) {
        defIndent = indent;
      }
      if (indent === 0) {
        const offset = trimmed.startsWith('async def ') ? 10 : 4;
        let end = offset;
        while (end < trimmed.length && isPyIdentPart(trimmed.charCodeAt(end))) end += 1;
        addSymbol(trimmed.slice(offset, end));
      }
      continue;
    }

    if (indent === 0 && trimmed.startsWith('class ')) {
      let end = 6;
      while (end < trimmed.length && isPyIdentPart(trimmed.charCodeAt(end))) end += 1;
      addSymbol(trimmed.slice(6, end));
      continue;
    }

    // Parse `__all__ = [...]` / `__all__ = (...)` / `__all__ += [...]`
    if (indent === 0 && trimmed.startsWith('__all__')) {
      const afterAll = trimmed.slice(7).trimStart();
      if (afterAll.startsWith('=') || afterAll.startsWith('+=') || afterAll.startsWith(':')) {
        const { statement, endIdx } = collectPythonContinuation(cleanedLines, i);
        const eqIdx = statement.indexOf('=');
        if (eqIdx !== -1) {
          const rhs = statement.slice(eqIdx + 1);
          const parsedNames = parseQuotedStringList(rhs);
          if (dunderAll === null) dunderAll = [];
          for (const nm of parsedNames) {
            if (!dunderAll.includes(nm)) dunderAll.push(nm);
          }
        }
        i = endIdx;
        continue;
      }
    }

    // Parse `from ... import ...` and `import ...`
    if (trimmed.startsWith('from ') || trimmed.startsWith('import ')) {
      const inTc = tcGuard !== null && indent > tcGuard.indent;
      const inDef = defIndent !== null && indent > defIndent;
      const scopeInfo = {
        typeChecking: inTc,
        guard: inTc ? tcGuard.guardText : null,
        scope: inTc ? 'type-checking' : inDef ? 'deferred' : 'top-level',
      };
      const { statement, endIdx } = collectPythonContinuation(cleanedLines, i);
      if (trimmed.startsWith('from ')) {
        const parsed = parseFromImportStatement(statement, lineNo, scopeInfo);
        if (parsed) imports.push(parsed);
      } else {
        const parsedList = parsePlainImportStatement(statement, lineNo, scopeInfo);
        for (const item of parsedList) imports.push(item);
      }
      i = endIdx;
      continue;
    }

    // Top-level assignments (public constants + `__init__.py` alias assignments)
    if (indent === 0) {
      const assign = parseTopLevelAssignment(trimmed, lineNo);
      if (assign) {
        if (!assign.name.startsWith('_')) {
          addSymbol(assign.name);
        }
        if (assign.rhsIdent && !assign.name.startsWith('_')) {
          topAliases.push(assign);
        }
      }
    }
  }

  let publicSymbols;
  if (Array.isArray(dunderAll) && dunderAll.length > 0) {
    const allSet = new Set(dunderAll);
    const merged = [];
    const seen = new Set();
    for (const s of declaredSymbols) {
      if (allSet.has(s) && !seen.has(s)) {
        seen.add(s);
        merged.push(s);
      }
    }
    for (const s of dunderAll) {
      if (!s.startsWith('_') && !seen.has(s)) {
        seen.add(s);
        merged.push(s);
      }
    }
    publicSymbols = merged;
  } else {
    publicSymbols = declaredSymbols;
  }

  return {
    relPath,
    imports,
    dunderAll,
    topAliases,
    publicSymbols,
  };
}

/**
 * Detect Python package source roots from the workspace file set
 * (e.g., `""`, `"src"`, `"lib"`, `"packages/foo/src"`).
 */
function detectPythonSourceRoots(fileSet) {
  const pkgDirs = new Set();
  let hasSrcPy = false;
  for (const rel of fileSet) {
    if (!rel.endsWith('.py')) continue;
    if (rel.startsWith('src/')) hasSrcPy = true;
    if (rel === '__init__.py') {
      pkgDirs.add('');
    } else if (rel.endsWith('/__init__.py')) {
      pkgDirs.add(rel.slice(0, -'/__init__.py'.length));
    }
  }

  const rootSet = new Set(['']);
  if (hasSrcPy) rootSet.add('src');

  for (const pkgDir of pkgDirs) {
    if (!pkgDir) continue;
    let cur = pkgDir;
    while (cur && cur !== '.') {
      const parent = path.posix.dirname(cur);
      const normParent = parent === '.' ? '' : parent;
      if (!pkgDirs.has(normParent)) {
        rootSet.add(normParent);
        break;
      }
      cur = normParent;
    }
  }

  const roots = [...rootSet];
  roots.sort((a, b) => {
    if (a === '') return -1;
    if (b === '') return 1;
    if (a === 'src') return -1;
    if (b === 'src') return 1;
    return lexCompare(a, b);
  });
  return roots;
}

/**
 * Resolve a parsed Python import statement to one or more concrete repo `.py` files.
 * Returns `{ targetFile, importedSymbols, importedModuleAlias }[]`.
 */
function resolvePythonImportTargets(fromRelPath, imp, fileSet, sourceRoots) {
  const results = [];
  if (!imp || !fromRelPath) return results;

  const fromDir = path.posix.dirname(fromRelPath);
  const byTarget = new Map();

  const addMatch = (targetFile, symEntry = null, modAlias = null) => {
    if (!targetFile || targetFile === fromRelPath) return;
    if (!byTarget.has(targetFile)) {
      byTarget.set(targetFile, {
        targetFile,
        importedSymbols: [],
        importedModuleAlias: null,
      });
    }
    const rec = byTarget.get(targetFile);
    if (symEntry) rec.importedSymbols.push(symEntry);
    if (modAlias && !rec.importedModuleAlias) rec.importedModuleAlias = modAlias;
  };

  const resolveModulePath = (basePath) => {
    if (!basePath || basePath === '.' || basePath.startsWith('..')) return null;
    if (fileSet.has(`${basePath}.py`)) return { file: `${basePath}.py`, isPkgInit: false, pkgDir: null };
    if (fileSet.has(`${basePath}/__init__.py`)) return { file: `${basePath}/__init__.py`, isPkgInit: true, pkgDir: basePath };
    return null;
  };

  if (imp.kind === 'from') {
    if (imp.isRelative) {
      let baseDir = fromDir === '.' ? '' : fromDir;
      let escaped = false;
      for (let d = 1; d < imp.dots; d += 1) {
        if (!baseDir) {
          escaped = true;
          break;
        }
        const parent = path.posix.dirname(baseDir);
        baseDir = parent === '.' ? '' : parent;
      }
      if (escaped) return results;

      const tailPath = imp.moduleTail ? imp.moduleTail.replace(/\./g, '/') : '';
      if (!tailPath) {
        // `from . import helpers, wrappers as w`
        for (const item of imp.names) {
          if (item.name === '*') {
            const initCand = baseDir ? `${baseDir}/__init__.py` : '__init__.py';
            if (fileSet.has(initCand)) addMatch(initCand, item, null);
            continue;
          }
          const subBase = baseDir ? `${baseDir}/${item.name}` : item.name;
          const subMatch = resolveModulePath(subBase);
          if (subMatch) {
            addMatch(subMatch.file, null, item.alias);
          } else {
            const initCand = baseDir ? `${baseDir}/__init__.py` : '__init__.py';
            if (fileSet.has(initCand)) {
              addMatch(initCand, item, null);
            }
          }
        }
      } else {
        const candBase = path.posix.normalize(baseDir ? `${baseDir}/${tailPath}` : tailPath);
        const modMatch = resolveModulePath(candBase);
        if (modMatch) {
          if (modMatch.isPkgInit) {
            for (const item of imp.names) {
              if (item.name === '*') {
                addMatch(modMatch.file, item, null);
                continue;
              }
              const subMatch = resolveModulePath(`${modMatch.pkgDir}/${item.name}`);
              if (subMatch) {
                addMatch(subMatch.file, null, item.alias);
              } else {
                addMatch(modMatch.file, item, null);
              }
            }
          } else {
            for (const item of imp.names) {
              addMatch(modMatch.file, item, null);
            }
          }
        }
      }
    } else {
      // Absolute `from pkg.sub import a, b`
      const slash = imp.moduleTail.replace(/\./g, '/');
      for (const root of sourceRoots) {
        const candBase = root ? `${root}/${slash}` : slash;
        const modMatch = resolveModulePath(candBase);
        if (!modMatch) continue;
        if (modMatch.isPkgInit) {
          for (const item of imp.names) {
            if (item.name === '*') {
              addMatch(modMatch.file, item, null);
              continue;
            }
            const subMatch = resolveModulePath(`${modMatch.pkgDir}/${item.name}`);
            if (subMatch) {
              addMatch(subMatch.file, null, item.alias);
            } else {
              addMatch(modMatch.file, item, null);
            }
          }
        } else {
          for (const item of imp.names) {
            addMatch(modMatch.file, item, null);
          }
        }
        break;
      }
    }
  } else if (imp.kind === 'import') {
    const slash = imp.moduleTail.replace(/\./g, '/');
    for (const root of sourceRoots) {
      const candBase = root ? `${root}/${slash}` : slash;
      const modMatch = resolveModulePath(candBase);
      if (modMatch) {
        addMatch(modMatch.file, null, imp.alias);
        break;
      }
    }
  }

  for (const val of byTarget.values()) {
    results.push(val);
  }
  return results;
}

/**
 * Derive the Python dotted module path for a repo-relative `.py` file
 * (e.g. `src/flask/helpers.py` -> `flask.helpers`).
 */
function derivePythonModuleName(relPath, sourceRoots) {
  if (!relPath || !relPath.endsWith('.py')) return null;
  let stripped = relPath;
  for (const root of sourceRoots) {
    if (root && stripped.startsWith(`${root}/`)) {
      stripped = stripped.slice(root.length + 1);
      break;
    }
  }
  if (stripped.endsWith('/__init__.py')) {
    stripped = stripped.slice(0, -'/__init__.py'.length);
  } else if (stripped === '__init__.py') {
    return null;
  } else if (stripped.endsWith('.py')) {
    stripped = stripped.slice(0, -3);
  }
  const dotted = stripped.split('/').filter(Boolean).join('.');
  return dotted && isValidPyDottedIdent(dotted) ? dotted : null;
}

function isDistinctiveDocSymbol(sym) {
  if (!sym || sym.startsWith('_')) return false;
  // PascalCase / UPPER_CASE / contains underscore (snake_case) >= 3 chars are high-signal
  const hasUpper = /[A-Z]/.test(sym);
  const hasUnderscore = sym.includes('_');
  if (sym.length >= 3 && (hasUpper || hasUnderscore)) {
    return !GENERIC_DOC_WORDS.has(sym);
  }
  if (sym.length >= 4 && !GENERIC_DOC_WORDS.has(sym.toLowerCase())) {
    return true;
  }
  return false;
}

/**
 * Strictly O(N) scanner for `docs/**\/*.rst` and `docs/**\/*.md` files referencing
 * target Python symbols or dotted module names. Emits ONLY file paths, line numbers,
 * and matched symbol names (never prose dumps).
 */
function scanPythonDocsReferences(resolvedCwd, { directSymbols, qualifiedOnlySymbols, moduleNames, targetPkgPrefixes = new Set() }) {
  if (
    directSymbols.size === 0 &&
    qualifiedOnlySymbols.size === 0 &&
    moduleNames.size === 0
  ) {
    return [];
  }

  const docsDir = path.join(resolvedCwd, 'docs');
  let docsStat;
  try {
    docsStat = fs.lstatSync(docsDir);
  } catch {
    return [];
  }
  if (docsStat.isSymbolicLink() || !docsStat.isDirectory()) {
    return [];
  }

  const docFiles = [];
  const stack = [{ dir: docsDir, relPrefix: 'docs', depth: 0 }];
  while (stack.length > 0 && docFiles.length < MAX_DOCS_SCAN_FILES) {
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
      if (ent.name.startsWith('.')) continue;
      const rel = `${relPrefix}/${ent.name}`;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (DOC_SKIP_DIRS.has(ent.name.toLowerCase())) continue;
        stack.push({ dir: full, relPrefix: rel, depth: depth + 1 });
      } else if (ent.isFile()) {
        const ext = path.posix.extname(ent.name).toLowerCase();
        if (ext !== '.rst' && ext !== '.md') continue;
        const norm = normalizePath(rel);
        if (norm) docFiles.push({ rel: norm, full });
        if (docFiles.length >= MAX_DOCS_SCAN_FILES) break;
      }
    }
  }

  docFiles.sort((a, b) => lexCompare(a.rel, b.rel));

  const docRefs = [];
  let totalReadBytes = 0;

  for (const docFile of docFiles) {
    if (totalReadBytes >= MAX_DOCS_SCAN_TOTAL_BYTES) break;
    let content;
    try {
      const st = fs.lstatSync(docFile.full);
      if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_SCAN_FILE_BYTES) continue;
      totalReadBytes += st.size;
      content = readRegularFileBounded(docFile.full, MAX_SCAN_FILE_BYTES, 'docs file', resolvedCwd);
    } catch {
      continue;
    }
    if (!content || content.includes('\0')) continue;

    const lines = content.replace(/\r\n/g, '\n').split('\n');
    const matchedLines = [];
    const matchedSymbols = new Set();

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
      const rawLine = lines[lineIdx];
      const line = rawLine.length > MAX_SCAN_LINE_CHARS ? rawLine.slice(0, MAX_SCAN_LINE_CHARS) : rawLine;
      let lineMatched = false;

      // Single linear pass extracting dotted & simple identifier tokens
      let i = 0;
      while (i < line.length) {
        const code = line.charCodeAt(i);
        if (!isPyIdentStart(code)) {
          i += 1;
          continue;
        }
        const start = i;
        i += 1;
        while (i < line.length && (isPyIdentPart(line.charCodeAt(i)) || line.charCodeAt(i) === 46)) {
          i += 1;
        }
        let token = line.slice(start, i);
        // Trim trailing dots (e.g., end-of-sentence punctuation `flask.helpers.`)
        while (token.endsWith('.')) token = token.slice(0, -1);
        if (!token) continue;

        const prevCh = start > 0 ? line[start - 1] : '';
        const prevTwo = start > 1 ? line.slice(start - 2, start) : '';
        const nextCh = start + token.length < line.length ? line[start + token.length] : '';
        const isCodeQualified =
          prevCh === '`' ||
          prevCh === '~' ||
          prevCh === '.' ||
          prevTwo === '::' ||
          (start > 2 && line.slice(Math.max(0, start - 3), start) === ':: ') ||
          nextCh === '(';

        if (token.includes('.')) {
          if (moduleNames.has(token)) {
            lineMatched = true;
            matchedSymbols.add(token);
          } else {
            // Check prefix module match, class/symbol segment match (e.g. `Request.get_json`,
            // `flask.wrappers.Request`, `flask.helpers.send_from_directory`), or package-qualified short symbols
            const lastDot = token.lastIndexOf('.');
            const modPrefix = token.slice(0, lastDot);
            const leaf = token.slice(lastDot + 1);
            if (moduleNames.has(modPrefix)) {
              lineMatched = true;
              matchedSymbols.add(directSymbols.has(leaf) || qualifiedOnlySymbols.has(leaf) ? leaf : modPrefix);
            } else if (directSymbols.has(leaf)) {
              lineMatched = true;
              matchedSymbols.add(leaf);
            } else if (qualifiedOnlySymbols.has(leaf) && targetPkgPrefixes.has(modPrefix)) {
              lineMatched = true;
              matchedSymbols.add(leaf);
            } else {
              const segs = token.split('.');
              for (const seg of segs) {
                if (directSymbols.has(seg)) {
                  lineMatched = true;
                  matchedSymbols.add(seg);
                  break;
                }
              }
            }
          }
        } else {
          if (directSymbols.has(token)) {
            lineMatched = true;
            matchedSymbols.add(token);
          } else if (qualifiedOnlySymbols.has(token) && isCodeQualified) {
            lineMatched = true;
            matchedSymbols.add(token);
          }
        }
      }

      if (lineMatched && matchedLines.length < MAX_PY_DOC_REF_LINES_PER_FILE) {
        matchedLines.push(lineIdx + 1);
      }
    }

    if (matchedLines.length > 0) {
      docRefs.push({
        path: docFile.rel,
        lines: matchedLines,
        symbols: [...matchedSymbols].sort(lexCompare).slice(0, MAX_PY_DOC_REF_SYMBOLS_PER_FILE),
      });
    }
  }

  docRefs.sort((a, b) => b.symbols.length - a.symbols.length || b.lines.length - a.lines.length || lexCompare(a.path, b.path));
  return docRefs.slice(0, MAX_PY_DOC_REF_FILES);
}

/**
 * Assemble complete Python ZTCP Context Pack enrichment:
 *   1. `initReExports` — `__init__.py` re-exports (`from .mod import sym`, `__all__`, aliases)
 *   2. `cycleWarnings` — bidirectional cycles (`A <-> B`, `A -> B -> C -> A`) & `TYPE_CHECKING` guards
 *   3. `importStyle` — detected repo import style convention (`absolute` vs `relative`) from sibling files
 *   4. `docRefs` — `docs/**\/*.rst` and `docs/**\/*.md` symbol reference file paths & line numbers
 */
function buildPythonContextEnrichment({
  resolvedCwd,
  targetPyFiles,
  pyMetaByFile,
  pyResolvedEdgesByFile,
  sourceRoots,
  combinedOutgoing,
  isTestFilePath,
}) {
  const targetPySet = new Set(targetPyFiles);
  const allPyFiles = [...pyMetaByFile.keys()].sort(lexCompare);

  // 1. Package `__init__.py` re-exports referencing any target module/symbol
  const initFiles = allPyFiles.filter((rel) => {
    const base = path.posix.basename(rel);
    if (base !== '__init__.py') return false;
    if (isTestFilePath && isTestFilePath(rel)) return false;
    return true;
  });

  // First pass: direct `__init__.py` re-exports of target files
  const directReExportsByInit = new Map(); // initFile -> Map<targetFile, rec>
  const reExportedSymbolIndex = new Map(); // `${initFile}::${exportedName}` -> { target, source }

  const getOrCreateInitRec = (initFile, targetFile, firstLine) => {
    if (!directReExportsByInit.has(initFile)) {
      directReExportsByInit.set(initFile, new Map());
    }
    const perTarget = directReExportsByInit.get(initFile);
    if (!perTarget.has(targetFile)) {
      perTarget.set(targetFile, {
        initFile,
        target: targetFile,
        symbolSet: new Set(),
        aliases: [],
        aliasSeen: new Set(),
        line: firstLine,
      });
    }
    const rec = perTarget.get(targetFile);
    if (firstLine < rec.line) rec.line = firstLine;
    return rec;
  };

  for (const initFile of initFiles) {
    const meta = pyMetaByFile.get(initFile);
    const resolvedList = pyResolvedEdgesByFile.get(initFile) || [];
    if (!meta) continue;

    const importedSymbolToTarget = new Map(); // localAlias -> { target, source, line }
    const importedModuleToTarget = new Map(); // localModAlias -> { target, line }

    for (const edge of resolvedList) {
      if (!targetPySet.has(edge.targetFile) || edge.targetFile === initFile) continue;
      const rec = getOrCreateInitRec(initFile, edge.targetFile, edge.line);

      if (edge.importedSymbols && edge.importedSymbols.length > 0) {
        for (const sym of edge.importedSymbols) {
          if (sym.name === '*') {
            rec.symbolSet.add('*');
          } else {
            rec.symbolSet.add(sym.name);
            importedSymbolToTarget.set(sym.alias, {
              target: edge.targetFile,
              source: sym.name,
              line: edge.line,
            });
            reExportedSymbolIndex.set(`${initFile}::${sym.alias}`, {
              target: edge.targetFile,
              source: sym.name,
            });
            if (sym.alias !== sym.name) {
              const aKey = `${sym.alias}:${sym.name}`;
              if (!rec.aliasSeen.has(aKey)) {
                rec.aliasSeen.add(aKey);
                rec.aliases.push({ exported: sym.alias, source: sym.name, line: edge.line });
              }
            }
          }
        }
      }
      if (edge.importedModuleAlias) {
        const modName = path.posix.basename(edge.targetFile, '.py');
        rec.symbolSet.add(modName);
        importedModuleToTarget.set(edge.importedModuleAlias, {
          target: edge.targetFile,
          line: edge.line,
        });
        reExportedSymbolIndex.set(`${initFile}::${edge.importedModuleAlias}`, {
          target: edge.targetFile,
          source: modName,
        });
        if (edge.importedModuleAlias !== modName) {
          const aKey = `${edge.importedModuleAlias}:${modName}`;
          if (!rec.aliasSeen.has(aKey)) {
            rec.aliasSeen.add(aKey);
            rec.aliases.push({ exported: edge.importedModuleAlias, source: modName, line: edge.line });
          }
        }
      }
    }

    // Check top-level alias assignments inside `__init__.py`
    for (const aliasDef of meta.topAliases || []) {
      if (aliasDef.rhsAttr === null) {
        const ref = importedSymbolToTarget.get(aliasDef.rhsIdent);
        if (ref) {
          const rec = getOrCreateInitRec(initFile, ref.target, aliasDef.line);
          rec.symbolSet.add(ref.source);
          const aKey = `${aliasDef.name}:${ref.source}`;
          if (!rec.aliasSeen.has(aKey)) {
            rec.aliasSeen.add(aKey);
            rec.aliases.push({ exported: aliasDef.name, source: ref.source, line: aliasDef.line });
          }
          reExportedSymbolIndex.set(`${initFile}::${aliasDef.name}`, {
            target: ref.target,
            source: ref.source,
          });
        }
      } else {
        const modRef = importedModuleToTarget.get(aliasDef.rhsIdent);
        if (modRef) {
          const rec = getOrCreateInitRec(initFile, modRef.target, aliasDef.line);
          rec.symbolSet.add(aliasDef.rhsAttr);
          const aKey = `${aliasDef.name}:${aliasDef.rhsAttr}`;
          if (!rec.aliasSeen.has(aKey)) {
            rec.aliasSeen.add(aKey);
            rec.aliases.push({ exported: aliasDef.name, source: aliasDef.rhsAttr, line: aliasDef.line });
          }
          reExportedSymbolIndex.set(`${initFile}::${aliasDef.name}`, {
            target: modRef.target,
            source: aliasDef.rhsAttr,
          });
        }
      }
    }
  }

  // Second pass: 1-hop parent `__init__.py` forwarding from child `__init__.py`
  for (const initFile of initFiles) {
    const resolvedList = pyResolvedEdgesByFile.get(initFile) || [];
    for (const edge of resolvedList) {
      if (!edge.targetFile.endsWith('/__init__.py') || edge.targetFile === initFile) continue;
      for (const sym of edge.importedSymbols || []) {
        const forwarded = reExportedSymbolIndex.get(`${edge.targetFile}::${sym.name}`);
        if (!forwarded || forwarded.target === initFile) continue;
        const rec = getOrCreateInitRec(initFile, forwarded.target, edge.line);
        rec.symbolSet.add(forwarded.source);
        if (sym.alias !== forwarded.source) {
          const aKey = `${sym.alias}:${forwarded.source}`;
          if (!rec.aliasSeen.has(aKey)) {
            rec.aliasSeen.add(aKey);
            rec.aliases.push({ exported: sym.alias, source: forwarded.source, line: edge.line });
          }
        }
      }
    }
  }

  const initReExports = [];
  const reExportAliasNamesForDocs = new Set();

  for (const initFile of [...directReExportsByInit.keys()].sort(lexCompare)) {
    const meta = pyMetaByFile.get(initFile);
    const dunderAllSet = meta && Array.isArray(meta.dunderAll) ? new Set(meta.dunderAll) : null;
    const perTarget = directReExportsByInit.get(initFile);

    for (const targetFile of [...perTarget.keys()].sort(lexCompare)) {
      const rec = perTarget.get(targetFile);
      const symbols = [...rec.symbolSet].sort(lexCompare).slice(0, MAX_PY_REEXPORT_SYMBOLS_PER_FILE);
      const aliases = rec.aliases
        .sort((a, b) => a.line - b.line || lexCompare(a.exported, b.exported))
        .slice(0, MAX_PY_REEXPORT_ALIASES_PER_FILE);

      const inDunderAll = [];
      if (dunderAllSet) {
        const candidateNames = new Set(symbols);
        for (const al of aliases) candidateNames.add(al.exported);
        for (const nm of [...candidateNames].sort(lexCompare)) {
          if (dunderAllSet.has(nm)) inDunderAll.push(nm);
        }
      }

      for (const al of aliases) {
        reExportAliasNamesForDocs.add(al.exported);
      }

      initReExports.push({
        initFile: rec.initFile,
        target: rec.target,
        symbols,
        ...(aliases.length > 0 ? { aliases } : {}),
        ...(inDunderAll.length > 0 ? { inDunderAll: inDunderAll.slice(0, MAX_PY_REEXPORT_SYMBOLS_PER_FILE) } : {}),
        line: rec.line,
      });
    }
  }

  const boundedInitReExports = initReExports.slice(0, MAX_PY_INIT_REEXPORTS);

  // 2. Bidirectional import cycle warnings & `if TYPE_CHECKING:` edges touching targets
  const edgeDetailMap = new Map(); // `${from}->${to}` -> detail
  const pyOutgoing = new Map(); // from -> Set<to>
  const pyIncoming = new Map(); // to -> Set<from>

  const ensureEdgeDetail = (from, to) => {
    const key = `${from}->${to}`;
    if (!edgeDetailMap.has(key)) {
      edgeDetailMap.set(key, {
        from,
        to,
        hasTopLevel: false,
        hasTypeChecking: false,
        hasDeferred: false,
        guards: [],
      });
    }
    if (!pyOutgoing.has(from)) pyOutgoing.set(from, new Set());
    pyOutgoing.get(from).add(to);
    if (!pyIncoming.has(to)) pyIncoming.set(to, new Set());
    pyIncoming.get(to).add(from);
    return edgeDetailMap.get(key);
  };

  for (const [fromFile, edges] of pyResolvedEdgesByFile.entries()) {
    for (const edge of edges) {
      if (!edge.targetFile || edge.targetFile === fromFile) continue;
      const detail = ensureEdgeDetail(fromFile, edge.targetFile);
      if (edge.typeChecking) {
        detail.hasTypeChecking = true;
        if (detail.guards.length < MAX_PY_GUARDS_PER_WARNING) {
          detail.guards.push({
            from: fromFile,
            to: edge.targetFile,
            line: edge.line,
            guard: edge.guard || 'if TYPE_CHECKING:',
          });
        }
      } else if (edge.scope === 'deferred') {
        detail.hasDeferred = true;
      } else {
        detail.hasTopLevel = true;
      }
    }
  }

  // Merge `.crew/graph.json` Python edges if present
  if (combinedOutgoing) {
    for (const [fromFile, toSet] of combinedOutgoing.entries()) {
      if (!fromFile.endsWith('.py')) continue;
      for (const toFile of toSet) {
        if (!toFile.endsWith('.py') || toFile === fromFile) continue;
        const key = `${fromFile}->${toFile}`;
        if (!edgeDetailMap.has(key)) {
          const detail = ensureEdgeDetail(fromFile, toFile);
          detail.hasTopLevel = true;
        }
      }
    }
  }

  const cycleWarnings = [];
  const seenBidirectionalPairs = new Set();
  const seenTcEdges = new Set();
  const seen3Cycles = new Set();

  // 2a. Direct bidirectional 2-cycles (`A <-> B`) touching any target `.py` file
  for (const target of targetPyFiles) {
    const outSet = pyOutgoing.get(target) || new Set();
    for (const nb of [...outSet].sort(lexCompare)) {
      if (nb === target) continue;
      const nbOut = pyOutgoing.get(nb);
      if (!nbOut || !nbOut.has(target)) continue;
      const [first, second] = lexCompare(target, nb) <= 0 ? [target, nb] : [nb, target];
      const pairKey = `${first}<->${second}`;
      if (seenBidirectionalPairs.has(pairKey)) continue;
      seenBidirectionalPairs.add(pairKey);

      const ab = edgeDetailMap.get(`${first}->${second}`);
      const ba = edgeDetailMap.get(`${second}->${first}`);
      const guards = [
        ...(ab ? ab.guards : []),
        ...(ba ? ba.guards : []),
      ].slice(0, MAX_PY_GUARDS_PER_WARNING);
      const hasTc = Boolean((ab && ab.hasTypeChecking) || (ba && ba.hasTypeChecking));
      const hasDeferred = Boolean((ab && ab.hasDeferred) || (ba && ba.hasDeferred));

      let warning;
      if (hasTc && guards.length > 0) {
        const g = guards[0];
        warning = `Bidirectional cycle ${first} <-> ${second} (guarded by ${g.guard} at ${g.from}:L${g.line}); keep cross-imports inside TYPE_CHECKING or function scope.`;
      } else if (hasDeferred) {
        warning = `Bidirectional cycle ${first} <-> ${second} (deferred inside function scope); do not hoist to module top-level.`;
      } else {
        warning = `Runtime bidirectional cycle ${first} <-> ${second}; guard type-only imports with 'if TYPE_CHECKING:' or defer runtime imports inside functions.`;
      }

      cycleWarnings.push({
        kind: 'bidirectional-cycle',
        files: [first, second],
        cycle: [first, second, first],
        typeChecking: hasTc,
        ...(guards.length > 0 ? { guards } : {}),
        warning,
      });
    }
  }

  // 2b. `if TYPE_CHECKING:` edges touching any target `.py` file not already covered by a 2-cycle
  for (const target of targetPyFiles) {
    const relatedKeys = [];
    for (const toFile of [...(pyOutgoing.get(target) || [])].sort(lexCompare)) {
      relatedKeys.push(`${target}->${toFile}`);
    }
    for (const fromFile of [...(pyIncoming.get(target) || [])].sort(lexCompare)) {
      relatedKeys.push(`${fromFile}->${target}`);
    }
    for (const key of relatedKeys) {
      if (seenTcEdges.has(key)) continue;
      const detail = edgeDetailMap.get(key);
      if (!detail || !detail.hasTypeChecking) continue;
      const [first, second] = lexCompare(detail.from, detail.to) <= 0 ? [detail.from, detail.to] : [detail.to, detail.from];
      if (seenBidirectionalPairs.has(`${first}<->${second}`)) continue;
      seenTcEdges.add(key);

      // Check if an indirect 2-hop return path completes a 3-cycle (`to -> mid -> from`)
      let indirectCycle = null;
      const toOut = pyOutgoing.get(detail.to) || new Set();
      for (const mid of [...toOut].sort(lexCompare)) {
        if (mid === detail.from || mid === detail.to) continue;
        const midOut = pyOutgoing.get(mid);
        if (midOut && midOut.has(detail.from)) {
          indirectCycle = [detail.from, detail.to, mid, detail.from];
          break;
        }
      }

      const g = detail.guards[0] || { from: detail.from, to: detail.to, line: 1, guard: 'if TYPE_CHECKING:' };
      cycleWarnings.push({
        kind: 'type-checking-guard',
        files: [detail.from, detail.to],
        ...(indirectCycle ? { cycle: indirectCycle } : {}),
        typeChecking: true,
        guards: detail.guards.slice(0, MAX_PY_GUARDS_PER_WARNING),
        warning: `TYPE_CHECKING guard ${g.from}:L${g.line} -> ${g.to} (${g.guard}); keep type-only references guarded to avoid circular imports.`,
      });
    }
  }

  // 2c. Short indirect 3-cycles (`T -> B -> C -> T`) touching targets
  for (const target of targetPyFiles) {
    if (isTestFilePath && isTestFilePath(target)) continue;
    const out1 = [...(pyOutgoing.get(target) || [])].sort(lexCompare);
    for (const b of out1) {
      if (b === target || (isTestFilePath && isTestFilePath(b))) continue;
      const out2 = [...(pyOutgoing.get(b) || [])].sort(lexCompare);
      for (const c of out2) {
        if (c === target || c === b || (isTestFilePath && isTestFilePath(c))) continue;
        const out3 = pyOutgoing.get(c);
        if (!out3 || !out3.has(target)) continue;

        const canonical = [target, b, c].sort(lexCompare).join('|');
        if (seen3Cycles.has(canonical)) continue;
        // Skip if already reported via a TC guard with the exact same 3-cycle
        if (
          cycleWarnings.some(
            (w) => Array.isArray(w.cycle) && w.cycle.length === 4 && [...w.cycle.slice(0, 3)].sort(lexCompare).join('|') === canonical
          )
        ) {
          seen3Cycles.add(canonical);
          continue;
        }
        seen3Cycles.add(canonical);

        const e1 = edgeDetailMap.get(`${target}->${b}`);
        const e2 = edgeDetailMap.get(`${b}->${c}`);
        const e3 = edgeDetailMap.get(`${c}->${target}`);
        const guards = [
          ...(e1 ? e1.guards : []),
          ...(e2 ? e2.guards : []),
          ...(e3 ? e3.guards : []),
        ].slice(0, MAX_PY_GUARDS_PER_WARNING);
        const hasTc = guards.length > 0;

        cycleWarnings.push({
          kind: 'indirect-cycle',
          files: [target, b, c],
          cycle: [target, b, c, target],
          typeChecking: hasTc,
          ...(guards.length > 0 ? { guards } : {}),
          warning: `3-module import cycle ${target} -> ${b} -> ${c} -> ${target}${hasTc ? ' (uses TYPE_CHECKING guard)' : ''}; avoid adding new top-level runtime imports across these modules.`,
        });
      }
    }
  }

  const kindRank = (k) => (k === 'bidirectional-cycle' ? 0 : k === 'type-checking-guard' ? 1 : 2);
  cycleWarnings.sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || lexCompare(a.files.join(','), b.files.join(',')));
  const boundedCycleWarnings = cycleWarnings.slice(0, MAX_PY_CYCLE_WARNINGS);

  // 3. Detect repo import style convention (`absolute` vs `relative`) from sibling files
  const targetDirs = new Set(targetPyFiles.map((f) => path.posix.dirname(f)));
  const allTargetsAreTests = targetPyFiles.every((f) => isTestFilePath && isTestFilePath(f));

  const collectStyleCounts = (candidateFiles) => {
    let absoluteCount = 0;
    let relativeCount = 0;
    let absoluteExample = null;
    let relativeExample = null;
    let sampledFiles = 0;

    for (const rel of candidateFiles) {
      const resolved = pyResolvedEdgesByFile.get(rel);
      if (!resolved || resolved.length === 0) continue;
      let countedInFile = false;
      const seenLine = new Set();
      for (const edge of resolved) {
        // Count once per intra-repo import statement (dedup by line + rawStatement)
        const stmtKey = `${edge.line}:${edge.rawStatement}`;
        if (seenLine.has(stmtKey)) continue;
        seenLine.add(stmtKey);
        countedInFile = true;
        if (edge.isRelative) {
          relativeCount += 1;
          if (!relativeExample && edge.rawStatement) relativeExample = edge.rawStatement;
        } else {
          absoluteCount += 1;
          if (!absoluteExample && edge.rawStatement) absoluteExample = edge.rawStatement;
        }
      }
      if (countedInFile) sampledFiles += 1;
    }

    return { absoluteCount, relativeCount, absoluteExample, relativeExample, sampledFiles };
  };

  // Tier A: non-__init__.py sibling files in the same package directory(ies)
  const sameDirNonInitSiblings = allPyFiles.filter((rel) => {
    if (targetPySet.has(rel)) return false;
    if (!allTargetsAreTests && isTestFilePath && isTestFilePath(rel)) return false;
    if (path.posix.basename(rel) === '__init__.py') return false;
    return targetDirs.has(path.posix.dirname(rel));
  });

  let styleStats = collectStyleCounts(sameDirNonInitSiblings);

  // Tier B: broaden to other non-__init__.py files in the same top-level package tree
  if (styleStats.absoluteCount + styleStats.relativeCount === 0) {
    const pkgPrefixes = new Set();
    for (const dir of targetDirs) {
      if (dir && dir !== '.') {
        const segs = dir.split('/');
        const prefix = segs[0] === 'src' && segs.length >= 2 ? `${segs[0]}/${segs[1]}` : segs[0];
        pkgPrefixes.add(prefix);
      }
    }
    const pkgNonInitSiblings = allPyFiles.filter((rel) => {
      if (targetPySet.has(rel)) return false;
      if (!allTargetsAreTests && isTestFilePath && isTestFilePath(rel)) return false;
      if (path.posix.basename(rel) === '__init__.py') return false;
      for (const prefix of pkgPrefixes) {
        if (rel.startsWith(`${prefix}/`)) return true;
      }
      return false;
    });
    styleStats = collectStyleCounts(pkgNonInitSiblings);
  }

  // Tier C: fall back to same-dir siblings including `__init__.py` and targets themselves
  if (styleStats.absoluteCount + styleStats.relativeCount === 0) {
    const fallbackFiles = allPyFiles.filter((rel) => {
      if (!allTargetsAreTests && isTestFilePath && isTestFilePath(rel)) return false;
      return targetDirs.has(path.posix.dirname(rel)) || targetPySet.has(rel);
    });
    styleStats = collectStyleCounts(fallbackFiles);
  }

  const totalIntraImports = styleStats.absoluteCount + styleStats.relativeCount;
  let convention = 'unknown';
  let example = null;
  if (totalIntraImports > 0) {
    const absRatio = styleStats.absoluteCount / totalIntraImports;
    const relRatio = styleStats.relativeCount / totalIntraImports;
    if (absRatio >= 0.7) {
      convention = 'absolute';
      example = styleStats.absoluteExample;
    } else if (relRatio >= 0.7) {
      convention = 'relative';
      example = styleStats.relativeExample;
    } else {
      convention = 'mixed';
      example = styleStats.absoluteCount >= styleStats.relativeCount
        ? styleStats.absoluteExample
        : styleStats.relativeExample;
    }
  }

  const importStyle = {
    convention,
    absoluteCount: styleStats.absoluteCount,
    relativeCount: styleStats.relativeCount,
    sampledFiles: styleStats.sampledFiles,
    ...(example ? { example } : {}),
  };

  // 4. `docs/**/*.rst` and `docs/**/*.md` symbol references (path + line numbers only)
  const directSymbols = new Set();
  const qualifiedOnlySymbols = new Set();
  const moduleNames = new Set();
  const targetPkgPrefixes = new Set();

  const registerDocSymbol = (sym) => {
    if (!sym || sym.startsWith('_') || sym.length < 2) return;
    if (isDistinctiveDocSymbol(sym)) {
      directSymbols.add(sym);
    } else if (sym.length >= 2) {
      qualifiedOnlySymbols.add(sym);
    }
  };

  for (const target of targetPyFiles) {
    const modName = derivePythonModuleName(target, sourceRoots);
    if (modName) {
      targetPkgPrefixes.add(modName);
      const parts = modName.split('.');
      if (parts.length > 1) {
        moduleNames.add(modName);
        targetPkgPrefixes.add(parts[0]);
        targetPkgPrefixes.add(parts[parts.length - 1]);
      }
    }
    const meta = pyMetaByFile.get(target);
    if (meta && Array.isArray(meta.publicSymbols)) {
      for (const sym of meta.publicSymbols) {
        registerDocSymbol(sym);
      }
    }
  }
  for (const aliasName of reExportAliasNamesForDocs) {
    registerDocSymbol(aliasName);
  }

  const docRefs = scanPythonDocsReferences(resolvedCwd, {
    directSymbols,
    qualifiedOnlySymbols,
    moduleNames,
    targetPkgPrefixes,
  });

  return {
    importStyle,
    initReExports: boundedInitReExports,
    cycleWarnings: boundedCycleWarnings,
    docRefs,
  };
}

module.exports = {
  MAX_PY_INIT_REEXPORTS,
  MAX_PY_CYCLE_WARNINGS,
  MAX_PY_DOC_REF_FILES,
  MAX_PY_DOC_REF_LINES_PER_FILE,
  MAX_PY_DOC_REF_SYMBOLS_PER_FILE,
  parsePythonModuleMetadata,
  detectPythonSourceRoots,
  resolvePythonImportTargets,
  derivePythonModuleName,
  scanPythonDocsReferences,
  buildPythonContextEnrichment,
};
