'use strict';
/**
 * Zero-dependency Semantic Slice-Conflict & Coupling Detector for CrewFlashMob.
 *
 * Advisory pre-wave coupling analysis across disjoint writer slices:
 * - Primary mode: reads bounded `rustygraphify-out/graph.json` (`<= 8 MiB`) via
 *   `lib/fs-safe.js` (`assertNoAncestorSymlinks` + `readRegularFileBounded`) and maps
 *   nodes, edges, and communities onto writer slice `owns` prefixes without leaking
 *   absolute user paths.
 * - Fallback mode: when `graph.json` is absent or stale, performs a bounded regular-file
 *   scan (`<= 256 KiB` per file, symlink-safe) extracting JS/TS `require`/`import`,
 *   Rust `use`/`mod`, Python `import`/`from`, and SQL/migration table & schema
 *   identifiers to detect cross-slice coupling.
 * - Enforces a hard `<= 8 KiB` UTF-8 JSON output cap by default, writing full unpruned
 *   reports only when an explicit, traversal-safe `outPath` is provided.
 */

const fs = require('fs');
const path = require('path');
const { normalizePath } = require('./flashmob');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  writeAtomicNoFollow,
} = require('./fs-safe');

const SCHEMA_VERSION = 1;
const MAX_SEMANTIC_OUTPUT_BYTES = 8192;
const MAX_GRAPH_BYTES = 8 * 1024 * 1024;
const MAX_FALLBACK_FILE_BYTES = 512 * 1024;
const CEILING_FALLBACK_FILE_BYTES = 16 * 1024 * 1024;
const MAX_FALLBACK_TOTAL_BYTES = 128 * 1024 * 1024;
const CEILING_FALLBACK_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_FALLBACK_FILES_PER_SLICE = 5000;
const CEILING_FALLBACK_FILES_PER_SLICE = 100000;
const MAX_FALLBACK_TOTAL_FILES = 10000;
const CEILING_FALLBACK_TOTAL_FILES = 200000;
const MAX_FALLBACK_DIR_DEPTH = 32;
const CEILING_FALLBACK_DIR_DEPTH = 128;
const MAX_FALLBACK_DIRS_VISITED = 25000;
const CEILING_FALLBACK_DIRS_VISITED = 500000;
const MAX_FALLBACK_ENTRIES_SCANNED = 250000;
const CEILING_FALLBACK_ENTRIES_SCANNED = 2000000;
const DEFAULT_FALLBACK_TIMEOUT_MS = 30000;
const CEILING_FALLBACK_TIMEOUT_MS = 600000;
const MAX_FALLBACK_LINE_LENGTH = 16384;

function resolveBoundedIntOption(explicitVal, envObj, envKey, defaultVal, minVal, maxVal, label) {
  let raw = explicitVal;
  if (raw === undefined && envObj && typeof envObj === 'object' && envObj[envKey] !== undefined && String(envObj[envKey]).trim() !== '') {
    raw = envObj[envKey];
  }
  if (raw === undefined || raw === null || raw === '') {
    return defaultVal;
  }
  const parsed = typeof raw === 'number' ? raw : Number(String(raw).trim());
  if (!Number.isInteger(parsed) || parsed < minVal) {
    throw new Error(`Invalid ${label}: expected integer between ${minVal} and ${maxVal} (got ${raw})`);
  }
  return Math.min(parsed, maxVal);
}

function resolveFallbackScanLimits(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const maxFiles = resolveBoundedIntOption(
    opts.maxFiles,
    env,
    'CREW_SCAN_MAX_FILES',
    MAX_FALLBACK_TOTAL_FILES,
    1,
    CEILING_FALLBACK_TOTAL_FILES,
    'maxFiles'
  );
  const maxFilesPerSlice = resolveBoundedIntOption(
    opts.maxFilesPerSlice,
    env,
    'CREW_SCAN_MAX_FILES_PER_SLICE',
    Math.min(Math.max(MAX_FALLBACK_FILES_PER_SLICE, maxFiles), CEILING_FALLBACK_FILES_PER_SLICE),
    1,
    CEILING_FALLBACK_FILES_PER_SLICE,
    'maxFilesPerSlice'
  );
  const maxTotalBytes = resolveBoundedIntOption(
    opts.maxTotalBytes,
    env,
    'CREW_SCAN_MAX_TOTAL_BYTES',
    MAX_FALLBACK_TOTAL_BYTES,
    1,
    CEILING_FALLBACK_TOTAL_BYTES,
    'maxTotalBytes'
  );
  const maxFileBytes = resolveBoundedIntOption(
    opts.maxFileBytes,
    env,
    'CREW_SCAN_MAX_FILE_BYTES',
    MAX_FALLBACK_FILE_BYTES,
    1024,
    CEILING_FALLBACK_FILE_BYTES,
    'maxFileBytes'
  );
  const maxDepth = resolveBoundedIntOption(
    opts.maxDepth,
    env,
    'CREW_SCAN_MAX_DEPTH',
    MAX_FALLBACK_DIR_DEPTH,
    1,
    CEILING_FALLBACK_DIR_DEPTH,
    'maxDepth'
  );
  const timeoutMs = resolveBoundedIntOption(
    opts.timeoutMs,
    env,
    'CREW_SCAN_TIMEOUT_MS',
    DEFAULT_FALLBACK_TIMEOUT_MS,
    10,
    CEILING_FALLBACK_TIMEOUT_MS,
    'timeoutMs'
  );
  const maxDirsVisited = Math.min(
    Math.max(MAX_FALLBACK_DIRS_VISITED, maxFiles * 2),
    CEILING_FALLBACK_DIRS_VISITED
  );
  const maxEntriesScanned = Math.min(
    Math.max(MAX_FALLBACK_ENTRIES_SCANNED, maxFiles * 20),
    CEILING_FALLBACK_ENTRIES_SCANNED
  );
  return {
    maxFiles,
    maxFilesPerSlice,
    maxTotalBytes,
    maxFileBytes,
    maxDepth,
    timeoutMs,
    maxDirsVisited,
    maxEntriesScanned,
  };
}

const SKIP_FILE_NAMES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'cargo.lock',
  'poetry.lock',
  'composer.lock',
  'gemfile.lock',
  'bun.lockb',
  'bun.lock',
]);

function isSkippableFallbackFile(relPath) {
  const lower = String(relPath || '').toLowerCase();
  const base = path.posix.basename(lower);
  if (SKIP_FILE_NAMES.has(base)) return true;
  if (base.endsWith('.min.js') || base.endsWith('.min.mjs') || base.endsWith('.min.cjs') || base.endsWith('.min.css')) {
    return true;
  }
  if (base.endsWith('.bundle.js') || base.endsWith('.map')) return true;
  return false;
}

function isBinaryOrMinifiedContent(content) {
  if (!content) return false;
  const probeLen = Math.min(content.length, MAX_FALLBACK_LINE_LENGTH + 1);
  let longestLine = 0;
  let currentLine = 0;
  for (let i = 0; i < probeLen; i += 1) {
    const code = content.charCodeAt(i);
    if (code === 0) return true;
    if (code === 10 || code === 13) {
      if (currentLine > longestLine) longestLine = currentLine;
      currentLine = 0;
    } else {
      currentLine += 1;
    }
  }
  if (currentLine > longestLine) longestLine = currentLine;
  return longestLine > MAX_FALLBACK_LINE_LENGTH;
}
const MAX_SYMBOLS_PER_WARNING = 8;
const MAX_SYMBOL_LENGTH = 80;
const MAX_SLICE_HANDLE_LENGTH = 64;
const MAX_WARNING_PATH_LENGTH = 240;
const MAX_RELATION_LENGTH = 48;
const MAX_COMMUNITY_LENGTH = 64;
const MAX_ADVICE_LENGTH = 220;
const VALID_SOURCES = new Set(['crew-graph', 'propeller-graph', 'rustygraphify', 'fallback-ast', 'none']);
const STALE_MTIME_SKEW_MS = 1000;
const CREW_GRAPH_REL_PATH = path.join('.crew', 'graph.json');
const PROPELLER_GRAPH_REL_PATH = path.join('.propellerhead-graph', 'graph.json');
const DEFAULT_GRAPH_REL_PATH = path.join('rustygraphify-out', 'graph.json');

const SEVERITY_RANK = Object.freeze({
  high: 0,
  medium: 1,
  low: 2,
});

const KIND_RANK = Object.freeze({
  'direct-edge': 0,
  'shared-schema-migration': 1,
  'shared-symbol': 2,
  'shared-community': 3,
});

const HIGH_EDGE_RELATIONS = new Set([
  'calls',
  'method',
  'imports',
  'uses',
  'depends_on',
  'extends',
  'implements',
  'references',
]);

const SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'target',
  'dist',
  'build',
  '.next',
  '__pycache__',
  '.venv',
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
]);

const GENERIC_SCHEMA_STEMS = new Set([
  'schema',
  'schemas',
  'migration',
  'migrations',
  'index',
  'init',
  'initial',
  'base',
  'main',
  'seed',
  'seeds',
  'test',
  'tests',
  'tmp',
  'data',
  'types',
  'models',
  'common',
  'utils',
  'helper',
  'helpers',
]);

const GENERIC_SQL_KEYWORDS = new Set([
  'if',
  'not',
  'exists',
  'only',
  'table',
  'index',
  'temp',
  'temporary',
  'unlogged',
  'unique',
  'concurrently',
  'on',
  'select',
  'values',
  'set',
  'where',
  'from',
  'into',
  'null',
  'default',
  'cascade',
  'restrict',
]);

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

function normalizePosixRelPath(raw) {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim().replace(/\\/g, '/');
  while (cleaned.startsWith('./')) {
    cleaned = cleaned.slice(2);
  }
  if (!cleaned) return null;
  return normalizePath(cleaned);
}

function isAbsoluteAnyPlatform(raw) {
  if (typeof raw !== 'string') return false;
  return raw.startsWith('/') || raw.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(raw);
}

function toRepoRelativePath(raw, repoRoot, realRepoRoot) {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) return null;
  const trimmed = raw.trim();
  if (!isAbsoluteAnyPlatform(trimmed)) {
    return normalizePosixRelPath(trimmed);
  }
  const roots = [];
  if (repoRoot) roots.push(path.resolve(repoRoot));
  if (realRepoRoot && realRepoRoot !== roots[0]) roots.push(realRepoRoot);
  for (const root of roots) {
    const rel = path.relative(root, trimmed);
    if (rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      const norm = normalizePosixRelPath(rel);
      if (norm) return norm;
    }
  }
  return null;
}

function resolveRealPathSafe(dirPath) {
  try {
    return fs.realpathSync(dirPath);
  } catch {
    return path.resolve(dirPath);
  }
}

function normalizeGraphNodePath(node, repoRoot, realRepoRoot) {
  const id = typeof node.id === 'string' ? node.id.trim() : '';
  if (id.startsWith('v2:')) {
    const withoutPrefix = id.slice(3);
    const sepIdx = withoutPrefix.indexOf('::');
    const pathPart = sepIdx === -1 ? withoutPrefix : withoutPrefix.slice(0, sepIdx);
    const norm = normalizePosixRelPath(pathPart);
    if (norm) return norm;
  }

  const rawSource =
    typeof node.source_file === 'string'
      ? node.source_file
      : typeof node.sourceFile === 'string'
        ? node.sourceFile
        : typeof node.file === 'string'
          ? node.file
          : '';
  if (rawSource) {
    const normSource = toRepoRelativePath(rawSource, repoRoot, realRepoRoot);
    if (normSource) return normSource;
  }

  if (id && !isAbsoluteAnyPlatform(id)) {
    const sepIdx = id.indexOf('::');
    const pathPart = sepIdx === -1 ? id : id.slice(0, sepIdx);
    const normId = normalizePosixRelPath(pathPart);
    if (normId) return normId;
  }

  return null;
}

function extractGraphNodeSymbol(node, relPath) {
  const id = typeof node.id === 'string' ? node.id.trim() : '';
  const label = typeof node.label === 'string' ? node.label.trim() : '';
  const fileBase = relPath ? path.posix.basename(relPath) : '';
  const isSafeSymbol = (candidate) =>
    Boolean(candidate) &&
    candidate !== fileBase &&
    !candidate.includes('/') &&
    !candidate.includes('\\') &&
    !isAbsoluteAnyPlatform(candidate);

  if (id.includes('::')) {
    if (isSafeSymbol(label)) return label;
    const afterSep = id.slice(id.indexOf('::') + 2);
    const lastColon = afterSep.lastIndexOf(':');
    const sym = (lastColon === -1 ? afterSep : afterSep.slice(lastColon + 1)).trim();
    if (isSafeSymbol(sym)) return sym;
  }

  if (isSafeSymbol(label)) {
    return label;
  }
  return null;
}

function normalizeCommunityMap(rawCommunities) {
  const nodeToCommunity = new Map();
  if (!rawCommunities) return nodeToCommunity;

  if (Array.isArray(rawCommunities)) {
    for (let i = 0; i < rawCommunities.length; i += 1) {
      const entry = rawCommunities[i];
      if (!entry || typeof entry !== 'object') continue;
      const cid = entry.id !== undefined && entry.id !== null ? entry.id : i;
      const members = Array.isArray(entry.members)
        ? entry.members
        : Array.isArray(entry.nodes)
          ? entry.nodes
          : [];
      for (const m of members) {
        if (typeof m === 'string' && m.trim()) {
          nodeToCommunity.set(m.trim(), cid);
        }
      }
    }
    return nodeToCommunity;
  }

  if (typeof rawCommunities === 'object') {
    for (const [key, val] of Object.entries(rawCommunities)) {
      if (Array.isArray(val)) {
        for (const m of val) {
          if (typeof m === 'string' && m.trim()) {
            nodeToCommunity.set(m.trim(), key);
          }
        }
      } else if (typeof val === 'number' || typeof val === 'string') {
        nodeToCommunity.set(key, val);
      }
    }
  }

  return nodeToCommunity;
}

/**
 * Safely parse a `rustygraphify-out/graph.json` file with fail-closed symlink
 * and size checks (`<= 8 MiB` default). Never leaks absolute user paths in
 * normalized node records.
 */
function parseRustyGraphifyGraph(graphPath, options = {}) {
  if (typeof graphPath !== 'string' || !graphPath.trim() || graphPath.includes('\0')) {
    throw new Error('Invalid graphPath: expected non-empty path without null bytes');
  }
  const maxBytes =
    options && Number.isInteger(options.maxBytes) && options.maxBytes > 0
      ? options.maxBytes
      : MAX_GRAPH_BYTES;
  const repoRoot =
    options && typeof (options.repoRoot || options.cwd) === 'string'
      ? path.resolve(options.repoRoot || options.cwd)
      : null;
  const realRepoRoot = repoRoot ? resolveRealPathSafe(repoRoot) : null;
  const stopDir = options && typeof options.stopDir === 'string' ? options.stopDir : null;

  assertNoAncestorSymlinks(graphPath, 'graph file', stopDir);
  const resolvedGraphPath = path.resolve(graphPath);
  const raw = readRegularFileBounded(resolvedGraphPath, maxBytes, 'graph file', stopDir);
  const graphStat = fs.lstatSync(resolvedGraphPath);

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid graph JSON (${path.basename(resolvedGraphPath)}): ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid graph JSON: root must be a JSON object');
  }
  if (!Array.isArray(parsed.nodes)) {
    throw new Error('Invalid graph JSON: missing nodes array');
  }
  const rawEdges = parsed.edges !== undefined ? parsed.edges : parsed.links;
  if (rawEdges !== undefined && !Array.isArray(rawEdges)) {
    throw new Error('Invalid graph JSON: edges must be an array');
  }

  const communityLookup = normalizeCommunityMap(parsed.communities);
  const communityLabels =
    parsed.community_labels && typeof parsed.community_labels === 'object' && !Array.isArray(parsed.community_labels)
      ? { ...parsed.community_labels }
      : {};

  const nodes = [];
  const nodesById = new Map();
  for (const rawNode of parsed.nodes) {
    if (!rawNode || typeof rawNode !== 'object' || typeof rawNode.id !== 'string' || !rawNode.id.trim()) {
      continue;
    }
    const id = rawNode.id.trim();
    const relPath = normalizeGraphNodePath(rawNode, repoRoot, realRepoRoot);
    const symbol = extractGraphNodeSymbol(rawNode, relPath);
    let community = null;
    if (rawNode.community !== undefined && rawNode.community !== null) {
      community = rawNode.community;
    } else if (communityLookup.has(id)) {
      community = communityLookup.get(id);
    }
    const normalizedNode = {
      id,
      label: typeof rawNode.label === 'string' ? rawNode.label.trim() : '',
      relPath,
      symbol,
      community,
      fileType: typeof rawNode.file_type === 'string' ? rawNode.file_type : null,
    };
    nodes.push(normalizedNode);
    nodesById.set(id, normalizedNode);
  }

  const edges = [];
  for (const rawEdge of rawEdges || []) {
    if (!rawEdge || typeof rawEdge !== 'object') continue;
    const source = typeof rawEdge.source === 'string' && rawEdge.source.trim()
      ? rawEdge.source.trim()
      : (typeof rawEdge.from === 'string' ? rawEdge.from.trim() : '');
    const target = typeof rawEdge.target === 'string' && rawEdge.target.trim()
      ? rawEdge.target.trim()
      : (typeof rawEdge.to === 'string' ? rawEdge.to.trim() : '');
    if (!source || !target || source === target) continue;
    const relation =
      typeof rawEdge.relation === 'string' && rawEdge.relation.trim()
        ? rawEdge.relation.trim().toLowerCase()
        : 'references';
    const rawConf =
      rawEdge.confidence_score !== undefined ? rawEdge.confidence_score : rawEdge.confidenceScore;
    const confidenceScore = typeof rawConf === 'number' && Number.isFinite(rawConf) ? rawConf : 1;
    const weight =
      typeof rawEdge.weight === 'number' && Number.isFinite(rawEdge.weight) ? rawEdge.weight : 1;
    edges.push({ source, target, relation, confidenceScore, weight });
  }

  const schema = typeof parsed.schema === 'string' ? parsed.schema : null;
  const isCrewGraph = Boolean(
    (schema && schema.startsWith('crew.')) ||
    resolvedGraphPath.includes(`${path.sep}.crew${path.sep}`)
  );
  const isPropellerSchema = Boolean(
    !isCrewGraph &&
    ((schema && schema.startsWith('propellerhead.')) ||
      resolvedGraphPath.includes(`${path.sep}.propellerhead-graph${path.sep}`))
  );

  return {
    graphPath: resolvedGraphPath,
    sourceKind: isCrewGraph ? 'crew-graph' : isPropellerSchema ? 'propeller-graph' : 'rustygraphify',
    schema,
    mtimeMs: graphStat.mtimeMs,
    identityVersion: parsed.identity_version ?? null,
    nodes,
    nodesById,
    edges,
    communityLabels,
  };
}

function detectLanguage(relPath) {
  const ext = path.posix.extname(relPath).toLowerCase();
  if (ext === '.js' || ext === '.cjs' || ext === '.mjs' || ext === '.jsx') return 'js';
  if (ext === '.ts' || ext === '.tsx' || ext === '.mts' || ext === '.cts') return 'ts';
  if (ext === '.rs') return 'rust';
  if (ext === '.py' || ext === '.pyi') return 'python';
  if (ext === '.sql') return 'sql';
  if (ext === '.prisma') return 'prisma';
  if (ext === '.graphql' || ext === '.gql') return 'graphql';
  return 'other';
}

function stripCStyleComments(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let quote = null;

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function stripRustComments(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let inDoubleQuote = false;

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (inDoubleQuote) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDoubleQuote = false;
      }
      i += 1;
      continue;
    }

    // Raw strings: r"...", r#"..."#, br#"..."#
    if (
      (ch === 'r' || (ch === 'b' && next === 'r')) &&
      i + 1 < len &&
      (i === 0 || !/[A-Za-z0-9_]/.test(source[i - 1]))
    ) {
      const start = ch === 'b' ? i + 2 : i + 1;
      let hashes = 0;
      while (start + hashes < len && source[start + hashes] === '#') {
        hashes += 1;
      }
      if (start + hashes < len && source[start + hashes] === '"') {
        const closing = `"${'#'.repeat(hashes)}`;
        const endIdx = source.indexOf(closing, start + hashes + 1);
        if (endIdx !== -1) {
          out += source.slice(i, endIdx + closing.length);
          i = endIdx + closing.length;
        } else {
          // Unclosed raw string runs to EOF — consume once in O(N)
          out += source.slice(i);
          break;
        }
        continue;
      }
    }

    if (ch === '"') {
      inDoubleQuote = true;
      out += ch;
      i += 1;
      continue;
    }

    // Rust char literals ('a', '\n', '\x7f', '\u{1F600}') vs lifetimes ('a, 'static)
    if (ch === "'") {
      if (next === '\\') {
        let j = i + 2;
        while (j < len && j < i + 14 && source[j] !== "'" && source[j] !== '\n') {
          j += 1;
        }
        if (j < len && source[j] === "'") {
          out += source.slice(i, j + 1);
          i = j + 1;
          continue;
        }
      } else if (i + 2 < len && next !== '\n' && source[i + 2] === "'") {
        out += source.slice(i, i + 3);
        i += 3;
        continue;
      }
      // Lifetime token — emit verbatim without entering quote mode
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (source[i] === '/' && source[i + 1] === '*') {
          depth += 1;
          i += 2;
          continue;
        }
        if (source[i] === '*' && source[i + 1] === '/') {
          depth -= 1;
          i += 2;
          continue;
        }
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function stripHashComments(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let quote = null;

  while (i < len) {
    const ch = source[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '#') {
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function stripSqlComments(source) {
  let out = '';
  let i = 0;
  const len = source.length;
  let quote = null;

  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';

    if (quote) {
      out += ch;
      if (ch === quote) {
        if (next === quote) {
          out += next;
          i += 2;
          continue;
        }
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

function resolveJsRelativeCandidates(fromRelPath, specifier) {
  if (typeof specifier !== 'string') return [];
  const spec = specifier.trim();
  if (!spec.startsWith('./') && !spec.startsWith('../') && spec !== '.' && spec !== '..') {
    return [];
  }
  const fromDir = path.posix.dirname(fromRelPath);
  const joined = path.posix.normalize(path.posix.join(fromDir === '.' ? '' : fromDir, spec));
  if (!joined || joined === '.' || joined === '..' || joined.startsWith('../') || joined.startsWith('/')) {
    return [];
  }
  const candidates = [];
  const pushNorm = (p) => {
    const norm = normalizePosixRelPath(p);
    if (norm && !candidates.includes(norm)) candidates.push(norm);
  };

  const ext = path.posix.extname(joined).toLowerCase();
  if (ext) {
    pushNorm(joined);
    if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
      const stem = joined.slice(0, -ext.length);
      pushNorm(`${stem}.ts`);
      pushNorm(`${stem}.tsx`);
    }
  } else {
    for (const suffix of ['.js', '.cjs', '.mjs', '.ts', '.tsx', '.jsx', '/index.js', '/index.ts', '/index.tsx']) {
      pushNorm(`${joined}${suffix}`);
    }
    pushNorm(joined);
  }
  return candidates;
}

function parseNamedBindings(rawList) {
  if (!rawList) return [];
  const symbols = [];
  for (const part of rawList.split(',')) {
    const trimmed = part.trim().replace(/^type\s+/, '');
    if (!trimmed) continue;
    const beforeAlias = trimmed.split(/(?<!\s)\s+as\s+|:/)[0].trim();
    if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(beforeAlias)) {
      symbols.push(beforeAlias);
    }
  }
  return symbols;
}

function extractJsTsMetadata(relPath, content) {
  const clean = stripCStyleComments(content);
  const imports = [];
  const exportsSet = new Set();

  // Destructured or assigned require(...)
  const assignedReqRe =
    /(?:const|let|var)\s+(?:\{([^}]{1,400})\}|([A-Za-z_$][A-Za-z0-9_$]*))\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
  const matchedRequireIndices = new Set();
  let m;
  while ((m = assignedReqRe.exec(clean)) !== null) {
    const spec = m[3];
    const reqOffset = m.index + m[0].lastIndexOf('require(');
    matchedRequireIndices.add(reqOffset);
    const resolvedPaths = resolveJsRelativeCandidates(relPath, spec);
    if (resolvedPaths.length === 0) continue;
    const symbols = m[1] ? parseNamedBindings(m[1]) : m[2] ? [m[2]] : [];
    imports.push({ raw: spec, resolvedPaths, symbols, kind: 'js-require' });
  }

  // Bare require(...)
  const bareReqRe = /\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = bareReqRe.exec(clean)) !== null) {
    if (matchedRequireIndices.has(m.index)) continue;
    const spec = m[1];
    const resolvedPaths = resolveJsRelativeCandidates(relPath, spec);
    if (resolvedPaths.length === 0) continue;
    imports.push({ raw: spec, resolvedPaths, symbols: [], kind: 'js-require' });
  }

  // ESM import ... from '...' / export ... from '...'
  const esmFromRe =
    /\b(?:import|export)[ \t\r\n]+(?:type[ \t\r\n]+)?([^\s;][^;]{0,399}?)[ \t\r\n]+from[ \t\r\n]+['"]([^'"]+)['"]/g;
  while ((m = esmFromRe.exec(clean)) !== null) {
    const clause = m[1].trim();
    const spec = m[2];
    const resolvedPaths = resolveJsRelativeCandidates(relPath, spec);
    if (resolvedPaths.length === 0) continue;
    const symbols = [];
    const braceMatch = clause.match(/\{([^{}]+)\}/);
    if (braceMatch) {
      symbols.push(...parseNamedBindings(braceMatch[1]));
    }
    const defaultMatch = clause.match(/^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*,|$)/);
    if (defaultMatch && defaultMatch[1] !== 'type') {
      symbols.push(defaultMatch[1]);
    }
    const starMatch = clause.match(/\*\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*)/);
    if (starMatch) {
      symbols.push(starMatch[1]);
    }
    imports.push({ raw: spec, resolvedPaths, symbols, kind: 'js-import' });
  }

  // Side-effect import '...'
  const sideEffectImportRe = /(?:^|[;\n])[ \t\r]*import[ \t\r\n]+['"]([^'"]+)['"]/g;
  while ((m = sideEffectImportRe.exec(clean)) !== null) {
    const spec = m[1];
    const resolvedPaths = resolveJsRelativeCandidates(relPath, spec);
    if (resolvedPaths.length === 0) continue;
    imports.push({ raw: spec, resolvedPaths, symbols: [], kind: 'js-import' });
  }

  // Dynamic import('...')
  const dynImportRe = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;
  while ((m = dynImportRe.exec(clean)) !== null) {
    const spec = m[1];
    const resolvedPaths = resolveJsRelativeCandidates(relPath, spec);
    if (resolvedPaths.length === 0) continue;
    imports.push({ raw: spec, resolvedPaths, symbols: [], kind: 'js-import' });
  }

  // Exports
  const esmExportRe =
    /\bexport\s+(?:default\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  while ((m = esmExportRe.exec(clean)) !== null) {
    exportsSet.add(m[1]);
  }
  const cjsExportRe = /\b(?:module\.)?exports\.([A-Za-z_$][A-Za-z0-9_$]*)\s*=/g;
  while ((m = cjsExportRe.exec(clean)) !== null) {
    exportsSet.add(m[1]);
  }
  const cjsObjExportRe = /\bmodule\.exports\s*=\s*\{([^}]{1,1200})\}/g;
  while ((m = cjsObjExportRe.exec(clean)) !== null) {
    for (const sym of parseNamedBindings(m[1])) {
      exportsSet.add(sym);
    }
  }

  return { imports, exports: [...exportsSet].sort(lexCompare) };
}

function findRustSrcRoot(relPath) {
  const parts = relPath.split('/');
  const srcIdx = parts.lastIndexOf('src');
  if (srcIdx !== -1) {
    return parts.slice(0, srcIdx + 1).join('/');
  }
  return 'src';
}

function addRustModuleCandidates(baseDir, segments, outSet) {
  const validSegs = segments.filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s));
  if (validSegs.length === 0) return;
  const maxPrefix = Math.min(validSegs.length, 4);
  for (let len = 1; len <= maxPrefix; len += 1) {
    const sub = validSegs.slice(0, len).join('/');
    const full = baseDir ? `${baseDir}/${sub}` : sub;
    const p1 = normalizePosixRelPath(`${full}.rs`);
    const p2 = normalizePosixRelPath(`${full}/mod.rs`);
    if (p1) outSet.add(p1);
    if (p2) outSet.add(p2);
  }
}

function extractRustMetadata(relPath, content) {
  const clean = stripRustComments(content);
  const imports = [];
  const exportsSet = new Set();

  const srcRoot = findRustSrcRoot(relPath);
  const fileDir = path.posix.dirname(relPath);
  const fileBase = path.posix.basename(relPath, '.rs');
  const modDir =
    fileBase === 'mod' || fileBase === 'lib' || fileBase === 'main'
      ? fileDir === '.'
        ? ''
        : fileDir
      : fileDir === '.'
        ? fileBase
        : `${fileDir}/${fileBase}`;

  // External `mod foo;` declarations
  const modRe = /(?:^|[;\n])[ \t\r]*(?:pub(?:\([^()\n]{0,64}\))?[ \t\r\n]+)?mod[ \t\r\n]+([A-Za-z_][A-Za-z0-9_]*)[ \t\r\n]*;/g;
  let m;
  while ((m = modRe.exec(clean)) !== null) {
    const modName = m[1];
    const candidates = new Set();
    addRustModuleCandidates(modDir, [modName], candidates);
    if (fileDir !== '.' && modDir !== fileDir) {
      addRustModuleCandidates(fileDir, [modName], candidates);
    }
    imports.push({
      raw: `mod ${modName}`,
      resolvedPaths: [...candidates].sort(lexCompare),
      symbols: [modName],
      kind: 'rust-mod',
    });
  }

  // `use ...;` statements
  const useRe = /(?:^|[;\n])[ \t\r]*(?:pub(?:\([^()\n]{0,64}\))?[ \t\r\n]+)?use[ \t\r\n]+([^\s;][^;]{0,399});/g;
  while ((m = useRe.exec(clean)) !== null) {
    const rawClause = m[1].replace(/\s+/g, ' ').trim();
    if (!rawClause) continue;
    const candidates = new Set();
    const symbols = new Set();

    const braceStart = rawClause.indexOf('{');
    let prefixPart = rawClause;
    let braceInner = '';
    if (braceStart !== -1) {
      prefixPart = rawClause.slice(0, braceStart).replace(/::\s*$/, '').trim();
      const braceEnd = rawClause.lastIndexOf('}');
      if (braceEnd > braceStart) {
        braceInner = rawClause.slice(braceStart + 1, braceEnd);
      }
    }

    const prefixSegs = prefixPart
      .split('::')
      .map((s) => s.trim().split(/(?<!\s)\s+as\s+/)[0].trim())
      .filter(Boolean);

    if (prefixSegs.length === 0) continue;

    let baseDir = null;
    let pathSegs = [];
    if (prefixSegs[0] === 'crate') {
      baseDir = srcRoot;
      pathSegs = prefixSegs.slice(1);
    } else if (prefixSegs[0] === 'super') {
      let curDir = modDir;
      let idx = 0;
      while (idx < prefixSegs.length && prefixSegs[idx] === 'super') {
        if (!curDir) {
          curDir = '';
        } else {
          const parent = path.posix.dirname(curDir);
          curDir = parent === '.' ? '' : parent;
        }
        idx += 1;
      }
      baseDir = curDir;
      pathSegs = prefixSegs.slice(idx);
    } else if (prefixSegs[0] === 'self') {
      baseDir = modDir;
      pathSegs = prefixSegs.slice(1);
    } else {
      // Could be a workspace crate or sibling module under src/
      baseDir = srcRoot;
      pathSegs = prefixSegs;
    }

    if (braceInner) {
      const items = braceInner.split(',').map((s) => s.trim()).filter(Boolean);
      for (const item of items) {
        const cleanItem = item.split(/(?<!\s)\s+as\s+/)[0].trim();
        if (!cleanItem || cleanItem === '*') continue;
        if (cleanItem === 'self') {
          if (pathSegs.length > 0) {
            addRustModuleCandidates(baseDir, pathSegs, candidates);
            symbols.add(pathSegs[pathSegs.length - 1]);
          }
          continue;
        }
        const subSegs = cleanItem.split('::').map((s) => s.trim()).filter(Boolean);
        const combined = [...pathSegs, ...subSegs];
        addRustModuleCandidates(baseDir, combined, candidates);
        if (subSegs.length > 0) symbols.add(subSegs[subSegs.length - 1]);
      }
    } else if (pathSegs.length > 0) {
      addRustModuleCandidates(baseDir, pathSegs, candidates);
      const last = pathSegs[pathSegs.length - 1];
      if (last && last !== '*') symbols.add(last);
    }

    if (candidates.size > 0) {
      imports.push({
        raw: rawClause,
        resolvedPaths: [...candidates].sort(lexCompare),
        symbols: [...symbols].sort(lexCompare),
        kind: 'rust-use',
      });
    }
  }

  // Public exports
  const pubRe =
    /\bpub(?:\([^()\n]{0,64}\))?\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const|static)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  while ((m = pubRe.exec(clean)) !== null) {
    exportsSet.add(m[1]);
  }

  return { imports, exports: [...exportsSet].sort(lexCompare) };
}

function addPythonModuleCandidates(baseDir, segments, outSet) {
  const validSegs = segments.filter((s) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s));
  if (validSegs.length === 0) return;
  const joined = validSegs.join('/');
  const prefixes = baseDir ? [baseDir] : ['', 'src'];
  for (const prefix of prefixes) {
    const full = prefix ? `${prefix}/${joined}` : joined;
    const p1 = normalizePosixRelPath(`${full}.py`);
    const p2 = normalizePosixRelPath(`${full}/__init__.py`);
    if (p1) outSet.add(p1);
    if (p2) outSet.add(p2);
  }
}

function extractPythonMetadata(relPath, content) {
  const clean = stripHashComments(content);
  const imports = [];
  const exportsSet = new Set();
  const fileDir = path.posix.dirname(relPath);

  // `from <mod> import <syms>` (single-line or parenthesized multi-line)
  const fromRe =
    /(?:^|\n)[ \t]*from[ \t]+([A-Za-z0-9_.]{1,256})[ \t]+import[ \t]+(?:\(([^)]{1,400})\)|([^\n#;]{1,300}))/g;
  let m;
  while ((m = fromRe.exec(clean)) !== null) {
    const rawMod = m[1].trim();
    const rawSyms = (m[2] !== undefined ? m[2] : m[3]).replace(/\s+/g, ' ').trim();
    const symbols = parseNamedBindings(rawSyms);
    const candidates = new Set();

    const dotMatch = rawMod.match(/^(\.+)(.*)$/);
    if (dotMatch) {
      const dots = dotMatch[1].length;
      const rest = dotMatch[2];
      let targetDir = fileDir === '.' ? '' : fileDir;
      for (let d = 1; d < dots; d += 1) {
        if (!targetDir) {
          targetDir = null;
          break;
        }
        const parent = path.posix.dirname(targetDir);
        targetDir = parent === '.' ? '' : parent;
      }
      if (targetDir !== null) {
        const segs = rest ? rest.split('.').filter(Boolean) : [];
        if (segs.length > 0) {
          addPythonModuleCandidates(targetDir, segs, candidates);
        } else {
          for (const sym of symbols) {
            addPythonModuleCandidates(targetDir, [sym], candidates);
          }
        }
      }
    } else if (rawMod) {
      const segs = rawMod.split('.').filter(Boolean);
      addPythonModuleCandidates('', segs, candidates);
      if (segs.length > 1) {
        addPythonModuleCandidates('', segs.slice(0, -1), candidates);
      }
    }

    if (candidates.size > 0) {
      imports.push({
        raw: `from ${rawMod} import ${rawSyms}`,
        resolvedPaths: [...candidates].sort(lexCompare),
        symbols,
        kind: 'python-from',
      });
    }
  }

  // `import <mod1>, <mod2>`
  const importRe = /(?:^|\n)[ \t]*import[ \t]+([^\n#;]{1,300})/g;
  while ((m = importRe.exec(clean)) !== null) {
    for (const part of m[1].split(',')) {
      const modName = part.trim().split(/(?<!\s)\s+as\s+/)[0].trim();
      if (!modName || !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(modName)) continue;
      const segs = modName.split('.').filter(Boolean);
      const candidates = new Set();
      addPythonModuleCandidates('', segs, candidates);
      if (candidates.size > 0) {
        imports.push({
          raw: `import ${modName}`,
          resolvedPaths: [...candidates].sort(lexCompare),
          symbols: [segs[segs.length - 1]],
          kind: 'python-import',
        });
      }
    }
  }

  const defRe = /(?:^|\n)(?:async\s+)?(?:def|class)\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  while ((m = defRe.exec(clean)) !== null) {
    if (!m[1].startsWith('_')) exportsSet.add(m[1]);
  }

  return { imports, exports: [...exportsSet].sort(lexCompare) };
}

function normalizeSqlTableIdentifier(rawIdent) {
  if (typeof rawIdent !== 'string') return null;
  const cleaned = rawIdent.trim().replace(/[`"\[\]]/g, '').toLowerCase();
  if (!cleaned) return null;
  const parts = cleaned.split('.').filter(Boolean);
  const tableName = parts.length > 0 ? parts[parts.length - 1] : '';
  if (!tableName || !/^[a-z_][a-z0-9_]*$/.test(tableName)) return null;
  if (GENERIC_SQL_KEYWORDS.has(tableName)) return null;
  return tableName;
}

function isSchemaOrMigrationPath(relPath) {
  const lower = relPath.toLowerCase();
  const ext = path.posix.extname(lower);
  if (ext === '.sql' || ext === '.prisma' || ext === '.graphql' || ext === '.gql') return true;
  return /(?:^|\/)(?:migrations?|schema|schemas|ddl)(?:\/|_|-|\.)/.test(lower);
}

function extractSchemaStem(relPath) {
  if (!isSchemaOrMigrationPath(relPath)) return null;
  const base = path.posix.basename(relPath, path.posix.extname(relPath)).toLowerCase();
  const stripped = base
    .replace(/^(?:v?\d+[_-]+)+/, '')
    .replace(/^(?:create|alter|update|add|drop|init|initial|modify|fix|migrate)[_-]+/, '')
    .replace(/(?<![_-])[_-]+(?:table|schema|migration|index)$/, '');
  if (!stripped || stripped.length < 3 || !/^[a-z][a-z0-9_]*$/.test(stripped)) return null;
  if (GENERIC_SCHEMA_STEMS.has(stripped)) return null;
  return stripped;
}

function extractSqlAndSchemaMetadata(relPath, content, language) {
  const tables = new Set();
  const schemaStems = new Set();
  const schemaPath = isSchemaOrMigrationPath(relPath);

  const clean = language === 'sql' ? stripSqlComments(content) : stripCStyleComments(content);

  const ddlPatterns = [
    /\bCREATE\s+(?:TEMP(?:ORARY)?\s+|UNLOGGED\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([`"\[\]A-Za-z_][`"\[\]A-Za-z0-9_.]*)/gi,
    /\bALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?([`"\[\]A-Za-z_][`"\[\]A-Za-z0-9_.]*)/gi,
    /\bDROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([`"\[\]A-Za-z_][`"\[\]A-Za-z0-9_.]*)/gi,
    /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?(?:[`"\[\]A-Za-z_][`"\[\]A-Za-z0-9_.]*\s+)?ON\s+(?:ONLY\s+)?([`"\[\]A-Za-z_][`"\[\]A-Za-z0-9_.]*)/gi,
  ];

  for (const re of ddlPatterns) {
    let m;
    while ((m = re.exec(clean)) !== null) {
      const table = normalizeSqlTableIdentifier(m[1]);
      if (table) tables.add(table);
    }
  }

  if (language === 'sql' || schemaPath || tables.size > 0) {
    const refRe = /\bREFERENCES\s+([`"\[\]A-Za-z_][`"\[\]A-Za-z0-9_.]*)/gi;
    let m;
    while ((m = refRe.exec(clean)) !== null) {
      const table = normalizeSqlTableIdentifier(m[1]);
      if (table) tables.add(table);
    }
  }

  if (language === 'prisma') {
    const modelRe = /(?:^|\n)[ \t\r]*model[ \t]+([A-Za-z_][A-Za-z0-9_]*)[ \t\r\n]*\{/g;
    let m;
    while ((m = modelRe.exec(clean)) !== null) {
      const table = normalizeSqlTableIdentifier(m[1]);
      if (table) tables.add(table);
    }
  }

  const stem = extractSchemaStem(relPath);
  if (stem) schemaStems.add(stem);

  return {
    tables: [...tables].sort(lexCompare),
    schemaStems: [...schemaStems].sort(lexCompare),
  };
}

function expandOwnedPaths(repoRoot, filePaths, limits = resolveFallbackScanLimits()) {
  assertNoAncestorSymlinks(repoRoot, 'repository root');
  const resolvedRoot = path.resolve(repoRoot);

  const collected = [];
  const seen = new Set();
  const visitedDirs = new Set();
  const limitsHitSet = new Set();
  let dirsVisited = 0;
  let entriesScanned = 0;
  let omittedEntries = 0;

  const dirKey = (st) => (st && typeof st.ino === 'number' && st.ino !== 0 ? `${st.dev}:${st.ino}` : null);

  for (const rawEntry of filePaths) {
    if (collected.length >= limits.maxFiles) {
      limitsHitSet.add('maxFiles');
      omittedEntries += 1;
      continue;
    }
    if (dirsVisited >= limits.maxDirsVisited) {
      limitsHitSet.add('maxDirsVisited');
      omittedEntries += 1;
      continue;
    }
    if (entriesScanned >= limits.maxEntriesScanned) {
      limitsHitSet.add('maxEntriesScanned');
      omittedEntries += 1;
      continue;
    }
    const normEntry = normalizePosixRelPath(rawEntry);
    if (!normEntry) continue;

    const absTarget = path.resolve(resolvedRoot, normEntry);
    const relCheck = path.relative(resolvedRoot, absTarget);
    if (!relCheck || relCheck === '..' || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
      throw new Error(`Refusing path outside repository root: ${rawEntry}`);
    }

    assertNoAncestorSymlinks(absTarget, 'source path');
    const st = assertNotSymlinkIfExists(absTarget, 'source path');
    if (!st) continue;

    if (st.isFile()) {
      if (!seen.has(normEntry)) {
        seen.add(normEntry);
        collected.push({ relPath: normEntry, absPath: absTarget, size: st.size, mtimeMs: st.mtimeMs });
      }
      continue;
    }

    if (st.isDirectory()) {
      const rootDirKey = dirKey(st);
      if (rootDirKey) {
        if (visitedDirs.has(rootDirKey)) continue;
        visitedDirs.add(rootDirKey);
      }
      let sliceCount = 0;
      const stack = [{ absDir: absTarget, relDir: normEntry, depth: 0 }];
      while (stack.length > 0) {
        if (sliceCount >= limits.maxFilesPerSlice) {
          limitsHitSet.add('maxFilesPerSlice');
          omittedEntries += stack.length;
          break;
        }
        if (collected.length >= limits.maxFiles) {
          limitsHitSet.add('maxFiles');
          omittedEntries += stack.length;
          break;
        }
        if (dirsVisited >= limits.maxDirsVisited) {
          limitsHitSet.add('maxDirsVisited');
          omittedEntries += stack.length;
          break;
        }
        if (entriesScanned >= limits.maxEntriesScanned) {
          limitsHitSet.add('maxEntriesScanned');
          omittedEntries += stack.length;
          break;
        }
        const current = stack.pop();
        if (current.depth > limits.maxDepth) {
          limitsHitSet.add('maxDepth');
          omittedEntries += 1;
          continue;
        }
        dirsVisited += 1;
        const entries = fs.readdirSync(current.absDir).sort().reverse();
        for (let idx = 0; idx < entries.length; idx += 1) {
          const name = entries[idx];
          entriesScanned += 1;
          if (entriesScanned > limits.maxEntriesScanned) {
            limitsHitSet.add('maxEntriesScanned');
            omittedEntries += entries.length - idx;
            break;
          }
          if (SKIP_DIRS.has(name)) continue;
          const childAbs = path.join(current.absDir, name);
          const childRel = normalizePosixRelPath(`${current.relDir}/${name}`);
          if (!childRel) continue;
          const childSt = fs.lstatSync(childAbs);
          if (childSt.isSymbolicLink()) {
            throw new Error(`Refusing symlink at source path: ${childAbs}`);
          }
          if (childSt.isDirectory()) {
            const childDirKey = dirKey(childSt);
            if (childDirKey) {
              if (visitedDirs.has(childDirKey)) continue;
              visitedDirs.add(childDirKey);
            }
            if (current.depth + 1 > limits.maxDepth) {
              limitsHitSet.add('maxDepth');
              omittedEntries += 1;
              continue;
            }
            stack.push({ absDir: childAbs, relDir: childRel, depth: current.depth + 1 });
          } else if (childSt.isFile()) {
            if (!seen.has(childRel)) {
              if (sliceCount >= limits.maxFilesPerSlice) {
                limitsHitSet.add('maxFilesPerSlice');
                omittedEntries += entries.length - idx;
                break;
              }
              if (collected.length >= limits.maxFiles) {
                limitsHitSet.add('maxFiles');
                omittedEntries += entries.length - idx;
                break;
              }
              seen.add(childRel);
              collected.push({ relPath: childRel, absPath: childAbs, size: childSt.size, mtimeMs: childSt.mtimeMs });
              sliceCount += 1;
            }
          }
        }
      }
    }
  }

  collected.sort((a, b) => lexCompare(a.relPath, b.relPath));
  return {
    files: collected,
    limitsHit: [...limitsHitSet].sort(lexCompare),
    omittedEntries,
  };
}

/**
 * Fallback bounded regular-file scanner (symlink-safe, configurable budgets)
 * extracting imports, exports, and SQL/schema table identifiers across repo paths.
 */
function extractFallbackImportsAndSymbols(repoRoot, filePaths, options = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim() || repoRoot.includes('\0')) {
    throw new Error('Invalid repoRoot: expected non-empty path without null bytes');
  }
  if (!Array.isArray(filePaths)) {
    throw new Error('Invalid filePaths: expected an array of repo-relative paths');
  }

  const limits = resolveFallbackScanLimits(options);
  const deadline = Date.now() + limits.timeoutMs;

  const expandedResult = expandOwnedPaths(repoRoot, filePaths, limits);
  const expanded = expandedResult.files;
  const limitsHitSet = new Set(expandedResult.limitsHit);
  const skippedByReason = {
    timeout: 0,
    maxTotalBytes: 0,
    maxFileBytes: 0,
    lockfileOrMinified: 0,
    binaryOrLongLine: 0,
  };
  const files = [];
  let totalBytesRead = 0;
  let filesScanned = 0;
  let skippedCount = 0;

  for (const item of expanded) {
    const language = detectLanguage(item.relPath);
    let skipReason = null;
    if (Date.now() > deadline) {
      skipReason = 'timeout';
      limitsHitSet.add('timeout');
    } else if (isSkippableFallbackFile(item.relPath)) {
      skipReason = 'lockfileOrMinified';
    } else if (item.size > limits.maxFileBytes) {
      skipReason = 'maxFileBytes';
      limitsHitSet.add('maxFileBytes');
    } else if (totalBytesRead + item.size > limits.maxTotalBytes) {
      skipReason = 'maxTotalBytes';
      limitsHitSet.add('maxTotalBytes');
    }

    if (skipReason) {
      skippedByReason[skipReason] += 1;
      skippedCount += 1;
      files.push({
        path: item.relPath,
        language,
        imports: [],
        exports: [],
        tables: [],
        schemaStems: [],
        skipped: true,
        skipReason,
        mtimeMs: item.mtimeMs,
      });
      continue;
    }

    const content = readRegularFileBounded(item.absPath, limits.maxFileBytes, 'source file');
    totalBytesRead += Buffer.byteLength(content, 'utf8');
    if (isBinaryOrMinifiedContent(content)) {
      skippedByReason.binaryOrLongLine += 1;
      skippedCount += 1;
      files.push({
        path: item.relPath,
        language,
        imports: [],
        exports: [],
        tables: [],
        schemaStems: [],
        skipped: true,
        skipReason: 'binaryOrLongLine',
        mtimeMs: item.mtimeMs,
      });
      continue;
    }
    filesScanned += 1;
    let imports = [];
    let exportsList = [];

    if (language === 'js' || language === 'ts') {
      const meta = extractJsTsMetadata(item.relPath, content);
      imports = meta.imports;
      exportsList = meta.exports;
    } else if (language === 'rust') {
      const meta = extractRustMetadata(item.relPath, content);
      imports = meta.imports;
      exportsList = meta.exports;
    } else if (language === 'python') {
      const meta = extractPythonMetadata(item.relPath, content);
      imports = meta.imports;
      exportsList = meta.exports;
    }

    const sqlMeta = extractSqlAndSchemaMetadata(item.relPath, content, language);
    files.push({
      path: item.relPath,
      language,
      imports,
      exports: exportsList,
      tables: sqlMeta.tables,
      schemaStems: sqlMeta.schemaStems,
      skipped: false,
      mtimeMs: item.mtimeMs,
    });
  }

  const limitsHit = [...limitsHitSet].sort(lexCompare);
  return {
    files,
    scanStats: {
      filesScanned,
      totalBytesRead,
      skippedCount,
      omittedEntries: expandedResult.omittedEntries,
      limitsHit,
      skippedByReason,
      limits: {
        timeoutMs: limits.timeoutMs,
        maxFiles: limits.maxFiles,
        maxFilesPerSlice: limits.maxFilesPerSlice,
        maxTotalBytes: limits.maxTotalBytes,
        maxFileBytes: limits.maxFileBytes,
        maxDepth: limits.maxDepth,
      },
    },
  };
}

function buildScanNotice(scanStats) {
  if (!scanStats || !Array.isArray(scanStats.limitsHit) || scanStats.limitsHit.length === 0) {
    return null;
  }
  const hit = scanStats.limitsHit.slice(0, 8);
  const parts = [];
  if (scanStats.skippedCount > 0) parts.push(`${scanStats.skippedCount} file(s) skipped`);
  if (scanStats.omittedEntries > 0) parts.push(`${scanStats.omittedEntries} entry/entries not traversed`);
  const detail = parts.length > 0 ? ` (${parts.join(', ')})` : '';
  return {
    partial: true,
    limitsHit: hit,
    skippedCount: Number.isInteger(scanStats.skippedCount) ? scanStats.skippedCount : 0,
    omittedEntries: Number.isInteger(scanStats.omittedEntries) ? scanStats.omittedEntries : 0,
    message: sanitizeBoundedText(
      `Fallback scan hit budget limit(s) [${hit.join(', ')}]${detail}. Raise with --timeout-ms, --max-files, --max-total-bytes, --max-file-bytes, or --max-depth (or CREW_SCAN_* env vars).`,
      240
    ),
  };
}

function extractWriterSlices(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new Error('Invalid flashmob plan: expected a plan object');
  }
  let rawEntries = null;
  if (Array.isArray(plan.members)) {
    rawEntries = plan.members.map((m) => ({
      handle: m && typeof m.handle === 'string' ? m.handle : '',
      kind: m && typeof m.kind === 'string' ? m.kind : 'worker',
      writes: Boolean(m && m.writes),
      owns: m && Array.isArray(m.owns) ? m.owns : [],
    }));
  } else if (Array.isArray(plan.slices)) {
    rawEntries = plan.slices.map((s) => ({
      handle: s && typeof s.id === 'string' ? s.id : '',
      kind: 'worker',
      writes: Boolean(s && s.writes),
      owns: s && Array.isArray(s.owns) ? s.owns : [],
    }));
  } else {
    throw new Error('Invalid flashmob plan: missing members array');
  }

  const writers = [];
  for (const entry of rawEntries) {
    if (entry.kind === 'monitor' || entry.kind === 'verifier' || !entry.writes) continue;
    if (!entry.handle) continue;
    const owns = [];
    for (const rawOwn of entry.owns) {
      const norm = normalizePosixRelPath(rawOwn);
      if (norm && !owns.includes(norm)) owns.push(norm);
    }
    if (owns.length > 0) {
      writers.push({
        handle: entry.handle,
        owns,
        ownsLower: owns.map((p) => p.toLowerCase()),
      });
    }
  }
  return writers;
}

function matchPathToWriterSlice(relPath, writerSlices) {
  if (!relPath) return null;
  const relLower = relPath.toLowerCase();
  for (const slice of writerSlices) {
    for (const ownLower of slice.ownsLower) {
      if (relLower === ownLower || relLower.startsWith(`${ownLower}/`)) {
        return slice;
      }
    }
  }
  return null;
}

function matchCandidateToWriterSlice(candidateRelPath, writerSlices) {
  return matchPathToWriterSlice(candidateRelPath, writerSlices);
}

function sanitizeBoundedText(raw, maxLen) {
  const str = String(raw ?? '').trim();
  let cleaned = '';
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      cleaned += ' ';
    } else {
      cleaned += str[i];
    }
    if (cleaned.length > maxLen) break;
  }
  if (cleaned.length <= maxLen) return cleaned;
  const cut = Math.max(0, maxLen - 3);
  return `${cleaned.slice(0, cut)}...`;
}

function normalizeWarning(raw) {
  const severity = Object.prototype.hasOwnProperty.call(SEVERITY_RANK, raw.severity)
    ? raw.severity
    : 'low';
  const kind = Object.prototype.hasOwnProperty.call(KIND_RANK, raw.kind) ? raw.kind : 'direct-edge';
  const symbols = Array.isArray(raw.symbols)
    ? [
        ...new Set(
          raw.symbols
            .filter((s) => typeof s === 'string' && s.trim())
            .map((s) => sanitizeBoundedText(s, MAX_SYMBOL_LENGTH))
            .filter(Boolean)
        ),
      ]
        .sort(lexCompare)
        .slice(0, MAX_SYMBOLS_PER_WARNING)
    : [];
  const advice = sanitizeBoundedText(raw.advice, MAX_ADVICE_LENGTH);

  return {
    severity,
    kind,
    leftSlice: sanitizeBoundedText(raw.leftSlice, MAX_SLICE_HANDLE_LENGTH),
    rightSlice: sanitizeBoundedText(raw.rightSlice, MAX_SLICE_HANDLE_LENGTH),
    leftPath: sanitizeBoundedText(raw.leftPath, MAX_WARNING_PATH_LENGTH),
    rightPath: sanitizeBoundedText(raw.rightPath, MAX_WARNING_PATH_LENGTH),
    symbols,
    relation:
      raw.relation === undefined || raw.relation === null
        ? null
        : sanitizeBoundedText(raw.relation, MAX_RELATION_LENGTH) || null,
    community:
      raw.community === undefined || raw.community === null
        ? null
        : typeof raw.community === 'number' && Number.isFinite(raw.community)
          ? raw.community
          : sanitizeBoundedText(raw.community, MAX_COMMUNITY_LENGTH) || null,
    advice,
  };
}

function compareScoredWarnings(a, b) {
  const sevDiff = (SEVERITY_RANK[a.warning.severity] ?? 9) - (SEVERITY_RANK[b.warning.severity] ?? 9);
  if (sevDiff !== 0) return sevDiff;
  const kindDiff = (KIND_RANK[a.warning.kind] ?? 9) - (KIND_RANK[b.warning.kind] ?? 9);
  if (kindDiff !== 0) return kindDiff;
  if (b.score !== a.score) return b.score - a.score;
  let cmp = lexCompare(a.warning.leftSlice, b.warning.leftSlice);
  if (cmp !== 0) return cmp;
  cmp = lexCompare(a.warning.rightSlice, b.warning.rightSlice);
  if (cmp !== 0) return cmp;
  cmp = lexCompare(a.warning.leftPath, b.warning.leftPath);
  if (cmp !== 0) return cmp;
  cmp = lexCompare(a.warning.rightPath, b.warning.rightPath);
  if (cmp !== 0) return cmp;
  cmp = lexCompare(a.warning.relation ?? '', b.warning.relation ?? '');
  if (cmp !== 0) return cmp;
  cmp = lexCompare(a.warning.community ?? '', b.warning.community ?? '');
  if (cmp !== 0) return cmp;
  return lexCompare(a.warning.symbols.join(','), b.warning.symbols.join(','));
}

/**
 * Deterministically sort warnings by severity/score and prune trailing entries
 * until `Buffer.byteLength(JSON.stringify(result), 'utf8') <= maxBytes`.
 */
function capSemanticReport(report, maxBytes = MAX_SEMANTIC_OUTPUT_BYTES) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new Error('Invalid semantic report: expected an object');
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 128) {
    throw new Error(`Invalid maxBytes: expected integer >= 128 (got ${maxBytes})`);
  }

  const rawWarnings = Array.isArray(report.warnings) ? report.warnings : [];
  const scored = rawWarnings.map((w) => {
    const score =
      w && typeof w === 'object' && typeof w._score === 'number' && Number.isFinite(w._score)
        ? w._score
        : w && typeof w === 'object' && typeof w.score === 'number' && Number.isFinite(w.score)
          ? w.score
          : 0;
    return { warning: normalizeWarning(w || {}), score };
  });
  scored.sort(compareScoredWarnings);
  const sortedWarnings = scored.map((entry) => entry.warning);

  const priorOmitted =
    Number.isInteger(report.omittedCount) && report.omittedCount > 0 ? report.omittedCount : 0;
  const totalCount = Math.max(
    sortedWarnings.length + priorOmitted,
    Number.isInteger(report.warningCount) && report.warningCount >= 0 ? report.warningCount : 0
  );

  const base = {
    schemaVersion: Number.isInteger(report.schemaVersion) ? report.schemaVersion : SCHEMA_VERSION,
    source: typeof report.source === 'string' && VALID_SOURCES.has(report.source) ? report.source : 'none',
    writerSlicesChecked:
      Number.isInteger(report.writerSlicesChecked) && report.writerSlicesChecked >= 0
        ? report.writerSlicesChecked
        : 0,
  };
  if (report.scanNotice && typeof report.scanNotice === 'object' && report.scanNotice.partial === true) {
    base.scanNotice = {
      partial: true,
      limitsHit: Array.isArray(report.scanNotice.limitsHit)
        ? report.scanNotice.limitsHit.map((s) => sanitizeBoundedText(s, 32)).filter(Boolean).slice(0, 8)
        : [],
      skippedCount: Number.isInteger(report.scanNotice.skippedCount) ? report.scanNotice.skippedCount : 0,
      omittedEntries: Number.isInteger(report.scanNotice.omittedEntries) ? report.scanNotice.omittedEntries : 0,
      message: sanitizeBoundedText(report.scanNotice.message, 240),
    };
  }

  const fullCandidate = {
    ...base,
    warningCount: totalCount,
    truncated: priorOmitted > 0 || Boolean(report.truncated),
    omittedCount: totalCount - sortedWarnings.length,
    warnings: sortedWarnings,
  };

  if (Buffer.byteLength(JSON.stringify(fullCandidate), 'utf8') <= maxBytes) {
    return fullCandidate;
  }

  const emptyEnvelope = {
    ...base,
    warningCount: totalCount,
    truncated: totalCount > 0 || priorOmitted > 0 || Boolean(report.truncated),
    omittedCount: totalCount,
    warnings: [],
  };
  const emptyBytes = Buffer.byteLength(JSON.stringify(emptyEnvelope), 'utf8');
  if (emptyBytes > maxBytes) {
    throw new Error(
      `Invalid maxBytes: ${maxBytes} bytes is too small to fit empty semantic report envelope (${emptyBytes} bytes)`
    );
  }

  let lo = 0;
  let hi = sortedWarnings.length;
  let best = emptyEnvelope;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = {
      ...base,
      warningCount: totalCount,
      truncated: mid < totalCount || priorOmitted > 0 || Boolean(report.truncated),
      omittedCount: totalCount - mid,
      warnings: sortedWarnings.slice(0, mid),
    };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return best;
}

function analyzeGraphWarnings(parsedGraph, writerSlices) {
  const warnings = [];
  const matchedWriterFiles = new Set();
  const nodeSliceMap = new Map();
  const communityBuckets = new Map();

  for (const node of parsedGraph.nodes) {
    if (!node.relPath) continue;
    const slice = matchPathToWriterSlice(node.relPath, writerSlices);
    if (!slice) continue;
    matchedWriterFiles.add(node.relPath);
    nodeSliceMap.set(node.id, { node, slice });

    if (node.community !== null && node.community !== undefined) {
      const cKey = String(node.community);
      let bySlice = communityBuckets.get(cKey);
      if (!bySlice) {
        bySlice = { community: node.community, slices: new Map() };
        communityBuckets.set(cKey, bySlice);
      }
      let bucket = bySlice.slices.get(slice.handle);
      if (!bucket) {
        bucket = { slice, paths: new Set(), symbols: new Set() };
        bySlice.slices.set(slice.handle, bucket);
      }
      bucket.paths.add(node.relPath);
      if (node.symbol) bucket.symbols.add(node.symbol);
    }
  }

  // 1. Direct cross-slice edges & 2. Shared non-slice target references
  const directEdgeGroups = new Map();
  const sharedTargetRefs = new Map();

  for (const edge of parsedGraph.edges) {
    const srcInfo = nodeSliceMap.get(edge.source);
    const tgtInfo = nodeSliceMap.get(edge.target);

    if (srcInfo && tgtInfo && srcInfo.slice.handle !== tgtInfo.slice.handle) {
      const key = `${srcInfo.slice.handle}|${tgtInfo.slice.handle}|${srcInfo.node.relPath}|${tgtInfo.node.relPath}|${edge.relation}`;
      let group = directEdgeGroups.get(key);
      if (!group) {
        group = {
          leftSlice: srcInfo.slice.handle,
          rightSlice: tgtInfo.slice.handle,
          leftPath: srcInfo.node.relPath,
          rightPath: tgtInfo.node.relPath,
          relation: edge.relation,
          sharedCommunities: [],
          anyCommunities: [],
          symbols: new Set(),
          maxScore: 0,
        };
        directEdgeGroups.set(key, group);
      }
      if (srcInfo.node.community !== null && srcInfo.node.community === tgtInfo.node.community) {
        group.sharedCommunities.push(srcInfo.node.community);
      }
      if (srcInfo.node.community !== null && srcInfo.node.community !== undefined) {
        group.anyCommunities.push(srcInfo.node.community);
      }
      if (tgtInfo.node.community !== null && tgtInfo.node.community !== undefined) {
        group.anyCommunities.push(tgtInfo.node.community);
      }
      if (srcInfo.node.symbol) group.symbols.add(srcInfo.node.symbol);
      if (tgtInfo.node.symbol) group.symbols.add(tgtInfo.node.symbol);
      const edgeScore = edge.confidenceScore * Math.max(edge.weight, 0.1);
      if (edgeScore > group.maxScore) group.maxScore = edgeScore;
      continue;
    }

    // Track shared symbol target referenced by 2+ distinct writer slices
    if (srcInfo && !tgtInfo && edge.relation !== 'contains') {
      const tgtNode = parsedGraph.nodesById.get(edge.target);
      if (tgtNode && tgtNode.symbol) {
        let refEntry = sharedTargetRefs.get(tgtNode.id);
        if (!refEntry) {
          refEntry = { targetNode: tgtNode, slices: new Map(), relations: new Set(), maxScore: 0 };
          sharedTargetRefs.set(tgtNode.id, refEntry);
        }
        refEntry.relations.add(edge.relation);
        let sEntry = refEntry.slices.get(srcInfo.slice.handle);
        if (!sEntry) {
          sEntry = { paths: new Set(), symbols: new Set() };
          refEntry.slices.set(srcInfo.slice.handle, sEntry);
        }
        sEntry.paths.add(srcInfo.node.relPath);
        if (srcInfo.node.symbol) sEntry.symbols.add(srcInfo.node.symbol);
        const edgeScore = edge.confidenceScore * Math.max(edge.weight, 0.1);
        if (edgeScore > refEntry.maxScore) refEntry.maxScore = edgeScore;
      }
    }
  }

  for (const group of directEdgeGroups.values()) {
    const severity =
      HIGH_EDGE_RELATIONS.has(group.relation) && group.maxScore >= 0.4 ? 'high' : 'medium';
    const communityPool = group.sharedCommunities.length > 0 ? group.sharedCommunities : group.anyCommunities;
    const community =
      communityPool.length > 0
        ? [...communityPool].sort((a, b) => lexCompare(String(a), String(b)))[0]
        : null;
    warnings.push({
      severity,
      kind: 'direct-edge',
      leftSlice: group.leftSlice,
      rightSlice: group.rightSlice,
      leftPath: group.leftPath,
      rightPath: group.rightPath,
      symbols: [...group.symbols].sort(lexCompare),
      relation: group.relation,
      community,
      advice: `Slice '@${group.leftSlice}' has a '${group.relation}' edge to '@${group.rightSlice}'; coordinate interface contracts or sequence waves.`,
      _score: group.maxScore + 10,
    });
  }

  for (const refEntry of sharedTargetRefs.values()) {
    const handles = [...refEntry.slices.keys()].sort(lexCompare);
    if (handles.length < 2) continue;
    const chosenRelation = [...refEntry.relations].sort((a, b) => {
      const rankA = HIGH_EDGE_RELATIONS.has(a) ? 0 : 1;
      const rankB = HIGH_EDGE_RELATIONS.has(b) ? 0 : 1;
      if (rankA !== rankB) return rankA - rankB;
      return lexCompare(a, b);
    })[0];
    for (let i = 0; i < handles.length; i += 1) {
      for (let j = i + 1; j < handles.length; j += 1) {
        const leftHandle = handles[i];
        const rightHandle = handles[j];
        const leftData = refEntry.slices.get(leftHandle);
        const rightData = refEntry.slices.get(rightHandle);
        const leftPath = [...leftData.paths].sort(lexCompare)[0];
        const rightPath = [...rightData.paths].sort(lexCompare)[0];
        warnings.push({
          severity: 'medium',
          kind: 'shared-symbol',
          leftSlice: leftHandle,
          rightSlice: rightHandle,
          leftPath,
          rightPath,
          symbols: [refEntry.targetNode.symbol],
          relation: chosenRelation,
          community: refEntry.targetNode.community ?? null,
          advice: `Slices '@${leftHandle}' and '@${rightHandle}' both reference shared symbol '${refEntry.targetNode.symbol}'; keep its contract stable.`,
          _score: refEntry.maxScore + 5,
        });
      }
    }
  }

  // 3. Shared communities across distinct writer slices
  for (const bucket of communityBuckets.values()) {
    const handles = [...bucket.slices.keys()].sort(lexCompare);
    if (handles.length < 2) continue;
    for (let i = 0; i < handles.length; i += 1) {
      for (let j = i + 1; j < handles.length; j += 1) {
        const leftHandle = handles[i];
        const rightHandle = handles[j];
        const leftBucket = bucket.slices.get(leftHandle);
        const rightBucket = bucket.slices.get(rightHandle);
        const leftPath = [...leftBucket.paths].sort(lexCompare)[0];
        const rightPath = [...rightBucket.paths].sort(lexCompare)[0];
        const symbols = [...new Set([...leftBucket.symbols, ...rightBucket.symbols])]
          .sort(lexCompare)
          .slice(0, MAX_SYMBOLS_PER_WARNING);
        const labelSuffix =
          parsedGraph.communityLabels &&
          Object.prototype.hasOwnProperty.call(parsedGraph.communityLabels, String(bucket.community))
            ? ` (${parsedGraph.communityLabels[String(bucket.community)]})`
            : '';
        warnings.push({
          severity: 'low',
          kind: 'shared-community',
          leftSlice: leftHandle,
          rightSlice: rightHandle,
          leftPath,
          rightPath,
          symbols,
          relation: 'community',
          community: bucket.community,
          advice: `Slices '@${leftHandle}' and '@${rightHandle}' share graph community ${bucket.community}${labelSuffix}; verify cross-slice behavior after merge.`,
          _score: 1,
        });
      }
    }
  }

  return { warnings, matchedWriterFiles };
}

function analyzeFallbackWarnings(scanResult, writerSlices) {
  const warnings = [];
  const directEdgeGroups = new Map();
  const sharedImportTargets = new Map();
  const tableOwners = new Map();
  const stemOwners = new Map();

  for (const file of scanResult.files) {
    const ownerSlice = matchPathToWriterSlice(file.path, writerSlices);
    if (!ownerSlice) continue;

    // Imports -> direct-edge or shared-symbol
    for (const imp of file.imports) {
      let matchedOtherSlice = null;
      let matchedTargetPath = null;
      for (const candidate of imp.resolvedPaths) {
        const targetSlice = matchCandidateToWriterSlice(candidate, writerSlices);
        if (targetSlice && targetSlice.handle !== ownerSlice.handle) {
          matchedOtherSlice = targetSlice;
          matchedTargetPath = candidate;
          break;
        }
      }

      if (matchedOtherSlice) {
        const relation = imp.kind.startsWith('rust-') ? 'uses' : 'imports';
        const key = `${ownerSlice.handle}|${matchedOtherSlice.handle}|${file.path}|${matchedTargetPath}|${relation}`;
        let group = directEdgeGroups.get(key);
        if (!group) {
          group = {
            leftSlice: ownerSlice.handle,
            rightSlice: matchedOtherSlice.handle,
            leftPath: file.path,
            rightPath: matchedTargetPath,
            relation,
            symbols: new Set(),
          };
          directEdgeGroups.set(key, group);
        }
        for (const sym of imp.symbols) group.symbols.add(sym);
      } else if (imp.resolvedPaths.length > 0) {
        // Not owned by another writer slice: check if it's a shared local dependency
        const targetSelf = imp.resolvedPaths.some((c) => {
          const s = matchCandidateToWriterSlice(c, writerSlices);
          return s && s.handle === ownerSlice.handle;
        });
        if (!targetSelf) {
          const canonicalTarget = imp.resolvedPaths[0].replace(/\.(?:cjs|mjs|jsx|tsx|js|ts|rs|py)$/i, '');
          let targetMap = sharedImportTargets.get(canonicalTarget);
          if (!targetMap) {
            targetMap = {
              relation: imp.kind.startsWith('rust-') ? 'uses' : 'imports',
              slices: new Map(),
            };
            sharedImportTargets.set(canonicalTarget, targetMap);
          }
          let sEntry = targetMap.slices.get(ownerSlice.handle);
          if (!sEntry) {
            sEntry = { paths: new Set(), symbols: new Set() };
            targetMap.slices.set(ownerSlice.handle, sEntry);
          }
          sEntry.paths.add(file.path);
          for (const sym of imp.symbols) sEntry.symbols.add(sym);
        }
      }
    }

    // SQL tables -> shared-schema-migration
    for (const table of file.tables) {
      let bySlice = tableOwners.get(table);
      if (!bySlice) {
        bySlice = new Map();
        tableOwners.set(table, bySlice);
      }
      let pathsSet = bySlice.get(ownerSlice.handle);
      if (!pathsSet) {
        pathsSet = new Set();
        bySlice.set(ownerSlice.handle, pathsSet);
      }
      pathsSet.add(file.path);
    }

    // Schema file stems -> shared-schema-migration (when not already covered by SQL table)
    for (const stem of file.schemaStems) {
      if (file.tables.includes(stem)) continue;
      let bySlice = stemOwners.get(stem);
      if (!bySlice) {
        bySlice = new Map();
        stemOwners.set(stem, bySlice);
      }
      let pathsSet = bySlice.get(ownerSlice.handle);
      if (!pathsSet) {
        pathsSet = new Set();
        bySlice.set(ownerSlice.handle, pathsSet);
      }
      pathsSet.add(file.path);
    }
  }

  for (const group of directEdgeGroups.values()) {
    warnings.push({
      severity: 'high',
      kind: 'direct-edge',
      leftSlice: group.leftSlice,
      rightSlice: group.rightSlice,
      leftPath: group.leftPath,
      rightPath: group.rightPath,
      symbols: [...group.symbols].sort(lexCompare),
      relation: group.relation,
      community: null,
      advice: `Slice '@${group.leftSlice}' (${group.leftPath}) ${group.relation} '@${group.rightSlice}' (${group.rightPath}); coordinate exported signatures or sequence waves.`,
      _score: 12,
    });
  }

  for (const [targetPath, targetMap] of sharedImportTargets.entries()) {
    const handles = [...targetMap.slices.keys()].sort(lexCompare);
    if (handles.length < 2) continue;
    for (let i = 0; i < handles.length; i += 1) {
      for (let j = i + 1; j < handles.length; j += 1) {
        const leftHandle = handles[i];
        const rightHandle = handles[j];
        const leftData = targetMap.slices.get(leftHandle);
        const rightData = targetMap.slices.get(rightHandle);
        const sharedSyms = [...leftData.symbols].filter((s) => rightData.symbols.has(s)).sort(lexCompare);
        // Emit shared-symbol if they share named symbols OR import the exact same local relative module
        const targetBase = path.posix.basename(targetPath, path.posix.extname(targetPath));
        const symbols = sharedSyms.length > 0 ? sharedSyms : [targetBase];
        warnings.push({
          severity: 'medium',
          kind: 'shared-symbol',
          leftSlice: leftHandle,
          rightSlice: rightHandle,
          leftPath: [...leftData.paths].sort(lexCompare)[0],
          rightPath: [...rightData.paths].sort(lexCompare)[0],
          symbols,
          relation: targetMap.relation,
          community: null,
          advice: `Slices '@${leftHandle}' and '@${rightHandle}' both depend on '${targetPath}'; keep shared symbols synchronized.`,
          _score: sharedSyms.length > 0 ? 7 : 5,
        });
      }
    }
  }

  const emittedSchemaPairs = new Set();
  const emitSchemaCoupling = (identifier, bySlice, relation, score) => {
    const handles = [...bySlice.keys()].sort(lexCompare);
    if (handles.length < 2) return;
    for (let i = 0; i < handles.length; i += 1) {
      for (let j = i + 1; j < handles.length; j += 1) {
        const leftHandle = handles[i];
        const rightHandle = handles[j];
        const leftPath = [...bySlice.get(leftHandle)].sort(lexCompare)[0];
        const rightPath = [...bySlice.get(rightHandle)].sort(lexCompare)[0];
        const dedupeKey = `${leftHandle}|${rightHandle}|${identifier}`;
        if (emittedSchemaPairs.has(dedupeKey)) continue;
        emittedSchemaPairs.add(dedupeKey);
        warnings.push({
          severity: 'high',
          kind: 'shared-schema-migration',
          leftSlice: leftHandle,
          rightSlice: rightHandle,
          leftPath,
          rightPath,
          symbols: [identifier],
          relation,
          community: null,
          advice: `Slices '@${leftHandle}' and '@${rightHandle}' both modify or reference schema table '${identifier}'; sequence migrations carefully.`,
          _score: score,
        });
      }
    }
  };

  for (const [table, bySlice] of tableOwners.entries()) {
    emitSchemaCoupling(table, bySlice, 'schema-table', 11);
  }
  for (const [stem, bySlice] of stemOwners.entries()) {
    emitSchemaCoupling(stem, bySlice, 'schema-stem', 9);
  }

  return warnings;
}

function validateAndResolveOutPath(outPath, repoRoot) {
  if (typeof outPath !== 'string' || !outPath.trim() || outPath.includes('\0') || hasControlChars(outPath)) {
    throw new Error('Invalid --out path: expected non-empty path without control characters');
  }
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(outPath)) {
    throw new Error(`Refusing path traversal in --out target: ${outPath}`);
  }
  const resolvedRoot = path.resolve(repoRoot);
  const resolvedOut = path.isAbsolute(outPath)
    ? path.resolve(outPath)
    : path.resolve(resolvedRoot, outPath);
  const rel = path.relative(resolvedRoot, resolvedOut);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Refusing --out target outside repository root: ${outPath}`);
  }
  assertNoAncestorSymlinks(resolvedOut, 'output report');
  assertNotSymlinkIfExists(resolvedOut, 'output report');
  return resolvedOut;
}

function checkGraphStaleness(parsedGraph, repoRoot, writerSlices, limits) {
  const allOwned = writerSlices.flatMap((s) => s.owns);
  const expanded = expandOwnedPaths(repoRoot, allOwned, limits).files;
  if (expanded.length === 0) {
    return { existingCount: 0, stale: false };
  }
  const stale = expanded.some((item) => item.mtimeMs > parsedGraph.mtimeMs + STALE_MTIME_SKEW_MS);
  return { existingCount: expanded.length, stale };
}

/**
 * Run advisory semantic coupling analysis across a validated flashmob plan's
 * disjoint writer slices.
 *
 * Options:
 * - `cwd` / `repoRoot`: repository root directory (defaults to `process.cwd()`)
 * - `graphPath`: explicit path to `rustygraphify-out/graph.json` (fails closed if missing/invalid)
 * - `outPath`: optional traversal-safe path to atomically write full unpruned JSON report (`0o600`)
 * - `maxBytes`: output cap in UTF-8 bytes (defaults to `MAX_SEMANTIC_OUTPUT_BYTES = 8192`)
 * - `maxGraphBytes`: graph read cap in bytes (defaults to `8 MiB`)
 * - `fallbackOnStale`: fall back to AST/import scanner when default graph is stale (defaults to `true`)
 */
function checkSemanticOverlap(plan, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const writerSlices = extractWriterSlices(plan);
  const rawRoot =
    typeof opts.repoRoot === 'string' && opts.repoRoot.trim()
      ? opts.repoRoot
      : typeof opts.cwd === 'string' && opts.cwd.trim()
        ? opts.cwd
        : process.cwd();
  if (rawRoot.includes('\0')) {
    throw new Error('Invalid repository root: contains null byte');
  }
  assertNoAncestorSymlinks(rawRoot, 'repository root');
  const repoRoot = path.resolve(rawRoot);

  const maxBytes = opts.maxBytes === undefined ? MAX_SEMANTIC_OUTPUT_BYTES : opts.maxBytes;
  if (!Number.isInteger(maxBytes) || maxBytes < 128) {
    throw new Error(`Invalid maxBytes: expected integer >= 128 (got ${maxBytes})`);
  }
  const maxGraphBytes =
    Number.isInteger(opts.maxGraphBytes) && opts.maxGraphBytes > 0
      ? opts.maxGraphBytes
      : MAX_GRAPH_BYTES;

  // Validate outPath up front so traversal/symlink targets fail closed before work begins
  const resolvedOutPath =
    opts.outPath !== undefined && opts.outPath !== null && opts.outPath !== ''
      ? validateAndResolveOutPath(opts.outPath, repoRoot)
      : null;

  const hasExplicitGraph =
    opts.graphPath !== undefined && opts.graphPath !== null && String(opts.graphPath).trim() !== '';

  let parsedGraph = null;
  if (hasExplicitGraph) {
    const targetGraphPath = path.isAbsolute(opts.graphPath)
      ? opts.graphPath
      : `${repoRoot}${path.sep}${opts.graphPath}`;
    parsedGraph = parseRustyGraphifyGraph(targetGraphPath, {
      repoRoot,
      maxBytes: maxGraphBytes,
    });
  } else {
    // Priority: .crew/graph.json -> .propellerhead-graph/graph.json -> rustygraphify-out/graph.json
    const candidateRelPaths = [CREW_GRAPH_REL_PATH, PROPELLER_GRAPH_REL_PATH, DEFAULT_GRAPH_REL_PATH];
    for (const rel of candidateRelPaths) {
      const candidatePath = path.join(repoRoot, rel);
      assertNoAncestorSymlinks(candidatePath, 'graph file', repoRoot);
      const graphStat = assertNotSymlinkIfExists(candidatePath, 'graph file');
      if (graphStat) {
        parsedGraph = parseRustyGraphifyGraph(candidatePath, {
          repoRoot,
          maxBytes: maxGraphBytes,
        });
        break;
      }
    }
  }

  const scanLimits = resolveFallbackScanLimits(opts);
  const fallbackOptions = {
    env: opts.env,
    timeoutMs: scanLimits.timeoutMs,
    maxFiles: scanLimits.maxFiles,
    maxFilesPerSlice: scanLimits.maxFilesPerSlice,
    maxTotalBytes: scanLimits.maxTotalBytes,
    maxFileBytes: scanLimits.maxFileBytes,
    maxDepth: scanLimits.maxDepth,
  };

  let source = 'none';
  let rawWarnings = [];
  let scanNotice = null;

  const graphSourceName = parsedGraph ? (parsedGraph.sourceKind || 'rustygraphify') : 'none';
  if (writerSlices.length < 2) {
    source = graphSourceName;
    rawWarnings = [];
  } else if (parsedGraph) {
    const graphAnalysis = analyzeGraphWarnings(parsedGraph, writerSlices);
    const shouldCheckStale = !hasExplicitGraph && opts.fallbackOnStale !== false;
    let useFallback = false;

    if (shouldCheckStale) {
      const staleness = checkGraphStaleness(parsedGraph, repoRoot, writerSlices, scanLimits);
      if (staleness.stale || (graphAnalysis.matchedWriterFiles.size === 0 && staleness.existingCount > 0)) {
        useFallback = true;
      }
    }

    if (useFallback) {
      const allOwned = writerSlices.flatMap((s) => s.owns);
      const scanResult = extractFallbackImportsAndSymbols(repoRoot, allOwned, fallbackOptions);
      scanNotice = buildScanNotice(scanResult.scanStats);
      if (scanResult.files.length > 0) {
        source = 'fallback-ast';
        rawWarnings = analyzeFallbackWarnings(scanResult, writerSlices);
      } else {
        source = graphSourceName;
        rawWarnings = graphAnalysis.warnings;
      }
    } else {
      source = graphSourceName;
      rawWarnings = graphAnalysis.warnings;
    }
  } else {
    const allOwned = writerSlices.flatMap((s) => s.owns);
    const scanResult = extractFallbackImportsAndSymbols(repoRoot, allOwned, fallbackOptions);
    scanNotice = buildScanNotice(scanResult.scanStats);
    if (scanResult.files.length > 0) {
      source = 'fallback-ast';
      rawWarnings = analyzeFallbackWarnings(scanResult, writerSlices);
    } else {
      source = 'none';
      rawWarnings = [];
    }
  }

  const scored = rawWarnings.map((w) => ({
    warning: normalizeWarning(w),
    score: typeof w._score === 'number' && Number.isFinite(w._score) ? w._score : 0,
  }));
  scored.sort(compareScoredWarnings);
  const fullSortedWarnings = scored.map((entry) => entry.warning);

  const fullReport = {
    schemaVersion: SCHEMA_VERSION,
    source,
    writerSlicesChecked: writerSlices.length,
    ...(scanNotice ? { scanNotice } : {}),
    warningCount: fullSortedWarnings.length,
    truncated: false,
    omittedCount: 0,
    warnings: fullSortedWarnings,
  };

  if (resolvedOutPath) {
    writeAtomicNoFollow(
      resolvedOutPath,
      `${JSON.stringify(fullReport, null, 2)}\n`,
      'semantic report',
      0o600
    );
  }

  return capSemanticReport(fullReport, maxBytes);
}

module.exports = {
  SCHEMA_VERSION,
  MAX_SEMANTIC_OUTPUT_BYTES,
  MAX_GRAPH_BYTES,
  MAX_FALLBACK_FILE_BYTES,
  MAX_FALLBACK_TOTAL_BYTES,
  MAX_FALLBACK_TOTAL_FILES,
  MAX_FALLBACK_DIR_DEPTH,
  DEFAULT_FALLBACK_TIMEOUT_MS,
  CREW_GRAPH_REL_PATH,
  PROPELLER_GRAPH_REL_PATH,
  DEFAULT_GRAPH_REL_PATH,
  resolveFallbackScanLimits,
  checkSemanticOverlap,
  parseCodeGraph: parseRustyGraphifyGraph,
  parseRustyGraphifyGraph,
  extractFallbackImportsAndSymbols,
  capSemanticReport,
};
