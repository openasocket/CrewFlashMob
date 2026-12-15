'use strict';
/**
 * Zero-dependency Application Profile & Finding Activation / Sensitivity Context
 * Analyzer (`lib/readiness-context.js`) for CrewFlashMob's Contextual Readiness Index.
 *
 * Deterministically ($0.00, 0 LLM turns, 0 network calls) classifies:
 *   1. Target repository Scale Tier & logarithmic scale factor (`K_scale`),
 *      Data Sensitivity Profile (`regulated` | `sensitive` | `internal` | `none`),
 *      and Deployment Exposure (`public_network` | `local_loopback` | `cli_library` | `static_client`).
 *   2. Per-finding Default-Install Activation / Reachability (`default` | `conditional` |
 *      `opt_in` | `non_runtime`) via `.crew/graph.json` forward entrypoint BFS,
 *      non-runtime path guards, and opt-in feature-flag inspection.
 *   3. Per-finding Asset Consequence / Sensitivity (`regulated` | `sensitive` | `internal` | `none`).
 *
 * Security & Performance Invariants:
 *   - Node >= 18 stdlib only; all file reads go through `lib/fs-safe.js`.
 *   - Fail-closed symlink rejection on `cwd`, manifests, graph files, and finding files.
 *   - Strictly O(N) linear character/token scanners (zero backtracking regexes).
 */

const fs = require('fs');
const path = require('path');
const { normalizePath } = require('./flashmob');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
} = require('./fs-safe');
const {
  DEFAULT_MAX_AUDIT_FILES,
  UI_FILE_EXTENSIONS,
  loadTrustBoundaryFiles,
} = require('./audit-coverage');

const SCALE_TIERS = Object.freeze(['micro', 'small', 'medium', 'large', 'monorepo']);
const DATA_SENSITIVITY_LEVELS = Object.freeze(['regulated', 'sensitive', 'internal', 'none']);
const DEPLOYMENT_EXPOSURES = Object.freeze([
  'public_network',
  'local_loopback',
  'cli_library',
  'static_client',
]);

const DEFAULT_MAX_SCAN_FILES = 400;
const CEILING_MAX_SCAN_FILES = DEFAULT_MAX_AUDIT_FILES; // 5,000 canonical audit file cap
const MAX_PROFILE_SCAN_FILE_BYTES = 64 * 1024; // <= 64 KiB per-file scan window
const MAX_SINGLE_FILE_READ_BYTES = 8 * 1024 * 1024; // Mirrors DEFAULT_MAX_SINGLE_FILE_READ_BYTES (8 MiB)
const MAX_TOTAL_PROFILE_READ_BYTES = 32 * 1024 * 1024; // Cumulative read ceiling per profile call
const MAX_GRAPH_BYTES = 64 * 1024 * 1024; // Mirrors lib/funnel-audit.js MAX_GRAPH_BYTES (64 MiB)
const MAX_REPO_WALK_DEPTH = 32;
const MAX_LINE_SCAN_CHARS = 8192;

const SKIP_WALK_DIRS = new Set([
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

const BINARY_OR_NON_SOURCE_EXTS = new Set([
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

const NON_RUNTIME_SCAN_EXTS = new Set([
  '.md', '.mdx', '.txt', '.rst', '.adoc', '.org', '.svg', '.lock',
]);

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'cargo.lock',
  'poetry.lock',
  'pipfile.lock',
  'composer.lock',
  'gemfile.lock',
  'go.sum',
]);

const NON_RUNTIME_DIR_SEGMENTS = new Set([
  'test',
  'tests',
  '__tests__',
  'fixtures',
  'fixture',
  '__fixtures__',
  'examples',
  'example',
  'benchmarks',
  'benchmark',
  'docs',
  'doc',
  'mocks',
  'mock',
  '__mocks__',
]);

const CONTAINER_SUBSYSTEM_DIRS = new Set([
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

const KNOWN_MANIFEST_REL_PATHS = Object.freeze([
  'package.json',
  'Dockerfile',
  'Containerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'compose.yml',
  'compose.yaml',
  'Cargo.toml',
  'pyproject.toml',
  'requirements.txt',
  'go.mod',
  'tauri.conf.json',
  'src-tauri/tauri.conf.json',
  'hooks/claude-band.json',
  'hooks/hooks.json',
]);

const GRAPH_CANDIDATE_REL_PATHS = Object.freeze([
  '.crew/graph.json',
  '.propellerhead-graph/graph.json',
  'rustygraphify-out/graph.json',
]);

const REGULATED_PACKAGES = new Map([
  ['stripe', 'payment:stripe'],
  ['@stripe/stripe-js', 'payment:stripe'],
  ['@stripe/react-stripe-js', 'payment:stripe'],
  ['@stripe/stripe-node', 'payment:stripe'],
  ['plaid', 'payment:plaid'],
  ['braintree', 'payment:braintree'],
  ['adyen', 'payment:adyen'],
  ['@adyen/api-library', 'payment:adyen'],
  ['square', 'payment:square'],
  ['fhir-kit-client', 'healthcare:fhir'],
  ['fhir', 'healthcare:fhir'],
  ['hl7', 'healthcare:hl7'],
]);

const SENSITIVE_PACKAGES = new Map([
  ['jsonwebtoken', 'auth:jwt'],
  ['jose', 'auth:jwt'],
  ['jwt-decode', 'auth:jwt'],
  ['oauth', 'auth:oauth'],
  ['oauth2-server', 'auth:oauth'],
  ['simple-oauth2', 'auth:oauth'],
  ['openid-client', 'auth:oidc'],
  ['passport', 'auth:passport'],
  ['passport-jwt', 'auth:passport'],
  ['passport-local', 'auth:passport'],
  ['passport-oauth2', 'auth:passport'],
  ['next-auth', 'auth:next-auth'],
  ['@auth/core', 'auth:authjs'],
  ['better-auth', 'auth:better-auth'],
  ['bcrypt', 'crypto:bcrypt'],
  ['bcryptjs', 'crypto:bcrypt'],
  ['argon2', 'crypto:argon2'],
  ['express-session', 'auth:session'],
  ['cookie-session', 'auth:session'],
  ['iron-session', 'auth:session'],
  ['@aws-sdk/client-kms', 'crypto:kms'],
  ['@google-cloud/kms', 'crypto:kms'],
  ['keytar', 'secrets:keychain'],
]);

const INTERNAL_DATA_PACKAGES = new Map([
  ['sqlite', 'db:sqlite'],
  ['sqlite3', 'db:sqlite'],
  ['better-sqlite3', 'db:sqlite'],
  ['pg', 'db:postgres'],
  ['postgres', 'db:postgres'],
  ['mysql', 'db:mysql'],
  ['mysql2', 'db:mysql'],
  ['mongodb', 'db:mongodb'],
  ['mongoose', 'db:mongodb'],
  ['redis', 'cache:redis'],
  ['ioredis', 'cache:redis'],
  ['prisma', 'db:prisma'],
  ['@prisma/client', 'db:prisma'],
  ['drizzle-orm', 'db:drizzle'],
  ['sequelize', 'db:sequelize'],
  ['typeorm', 'db:typeorm'],
  ['knex', 'db:knex'],
]);

const PUBLIC_SERVER_PACKAGES = new Map([
  ['express', 'server:express'],
  ['fastify', 'server:fastify'],
  ['next', 'server:next'],
  ['koa', 'server:koa'],
  ['@koa/router', 'server:koa'],
  ['@hapi/hapi', 'server:hapi'],
  ['@nestjs/core', 'server:nestjs'],
  ['@nestjs/platform-express', 'server:nestjs'],
  ['@nestjs/platform-fastify', 'server:nestjs'],
  ['apollo-server', 'server:graphql'],
  ['@apollo/server', 'server:graphql'],
  ['ws', 'server:ws'],
  ['socket.io', 'server:socketio'],
  ['hono', 'server:hono'],
  ['elysia', 'server:elysia'],
]);

const DESKTOP_PACKAGES = new Map([
  ['electron', 'desktop:electron'],
  ['electron-builder', 'desktop:electron'],
  ['@electron/remote', 'desktop:electron'],
  ['@tauri-apps/api', 'desktop:tauri'],
  ['@tauri-apps/cli', 'desktop:tauri'],
]);

const REGULATED_CODE_TOKENS = Object.freeze([
  ['stripe', 'payment:stripe'],
  ['plaid', 'payment:plaid'],
  ['braintree', 'payment:braintree'],
  ['card_number', 'pci:card_number'],
  ['credit_card', 'pci:credit_card'],
  ['cvv', 'pci:cvv'],
  ['phi', 'hipaa:phi'],
  ['patient_record', 'hipaa:patient_record'],
  ['medical_record', 'hipaa:medical_record'],
  ['hipaa', 'hipaa:hipaa'],
  ['ssn', 'pii:ssn'],
  ['social_security', 'pii:social_security'],
  ['date_of_birth', 'pii:date_of_birth'],
  ['passport_number', 'pii:passport_number'],
  ['gdpr', 'pii:gdpr'],
  ['pii', 'pii:pii'],
]);

const SENSITIVE_CODE_TOKENS = Object.freeze([
  ['jwt', 'auth:jwt'],
  ['jsonwebtoken', 'auth:jwt'],
  ['oauth', 'auth:oauth'],
  ['oauth2', 'auth:oauth'],
  ['passport', 'auth:passport'],
  ['bcrypt', 'crypto:bcrypt'],
  ['bcryptjs', 'crypto:bcrypt'],
  ['argon2', 'crypto:argon2'],
  ['session_secret', 'secrets:session_secret'],
  ['jwt_secret', 'secrets:jwt_secret'],
  ['api_key', 'secrets:api_key'],
  ['kms', 'crypto:kms'],
  ['tls', 'crypto:tls'],
  ['private_key', 'crypto:private_key'],
  ['password_hash', 'auth:password_hash'],
  ['hashed_password', 'auth:password_hash'],
]);

const INTERNAL_CODE_TOKENS = Object.freeze([
  ['sqlite', 'db:sqlite'],
  ['sqlite3', 'db:sqlite'],
  ['postgres', 'db:postgres'],
  ['postgresql', 'db:postgres'],
  ['mysql', 'db:mysql'],
  ['mongodb', 'db:mongodb'],
  ['redis', 'cache:redis'],
  ['prisma', 'db:prisma'],
  ['sequelize', 'db:sequelize'],
  ['typeorm', 'db:typeorm'],
  ['local_storage', 'state:local_storage'],
  ['localstorage', 'state:local_storage'],
  ['indexeddb', 'state:indexeddb'],
]);

function lexCompare(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function clamp(val, min, max) {
  if (!Number.isFinite(val)) return min;
  if (val < min) return min;
  if (val > max) return max;
  return val;
}

function round3(n) {
  return Math.round((Number(n) || 0) * 1000) / 1000;
}

function toPosixSlashes(str) {
  if (typeof str !== 'string') return '';
  if (!str.includes('\\')) return str;
  let out = '';
  for (let i = 0; i < str.length; i += 1) {
    out += str[i] === '\\' ? '/' : str[i];
  }
  return out;
}

function classifyScaleTier(totalFiles) {
  const n = Math.max(0, Math.floor(Number(totalFiles) || 0));
  if (n <= 10) return 'micro';
  if (n <= 35) return 'small';
  if (n <= 150) return 'medium';
  if (n <= 500) return 'large';
  return 'monorepo';
}

function computeScaleFactor(totalFiles, repoContextAvailable = true) {
  if (!repoContextAvailable) return 1;
  const n = Math.max(1, Number(totalFiles) || 0);
  const raw = 1 + 0.25 * Math.log2(n / 25);
  return round3(clamp(raw, 0.85, 2.0));
}

function isTestOrExampleSuffix(baseLower) {
  if (!baseLower) return false;
  if (baseLower.startsWith('test_') || baseLower.endsWith('_test.py') || baseLower.endsWith('_test.go')) {
    return true;
  }
  const markers = ['.test.', '.spec.', '.stories.', '.mock.'];
  for (const m of markers) {
    if (baseLower.includes(m)) return true;
  }
  return false;
}

/**
 * Return true when a normalized repo-relative path belongs to non-runtime test,
 * fixture, example, benchmark, mock, or documentation trees.
 */
function isNonRuntimeRepoPath(relPath) {
  if (typeof relPath !== 'string' || !relPath) return false;
  const clean = toPosixSlashes(relPath).trim().toLowerCase();
  if (!clean) return false;
  const segments = clean.split('/').filter(Boolean);
  if (segments.length === 0) return false;
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (NON_RUNTIME_DIR_SEGMENTS.has(segments[i])) return true;
  }
  const base = segments[segments.length - 1];
  if (isTestOrExampleSuffix(base)) return true;
  if (
    base === 'readme.md' ||
    base === 'changelog.md' ||
    base === 'contributing.md' ||
    base === 'license' ||
    base === 'license.md' ||
    base === 'license.txt'
  ) {
    return true;
  }
  return false;
}

function deriveSubsystemKey(relPath) {
  const segs = toPosixSlashes(relPath).split('/').filter(Boolean);
  if (segs.length <= 1) return 'root';
  const first = segs[0].toLowerCase();
  if (CONTAINER_SUBSYSTEM_DIRS.has(first) && segs.length >= 3) {
    return `${segs[0]}/${segs[1]}`;
  }
  return segs[0];
}

function countLinesBounded(text) {
  if (!text) return 0;
  let lf = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) lf += 1;
  }
  return text.charCodeAt(text.length - 1) === 10 ? lf : lf + 1;
}

/**
 * Read up to `MAX_PROFILE_SCAN_FILE_BYTES` (64 KiB) of a regular file exclusively via
 * `lib/fs-safe.js` (`assertNoAncestorSymlinks`, `assertNotSymlinkIfExists`, `readRegularFileBounded`).
 */
function readFilePrefixSafe(absPath, resolvedCwd, label, budgetState) {
  assertNoAncestorSymlinks(absPath, label, resolvedCwd);
  const st = assertNotSymlinkIfExists(absPath, label);
  if (!st || !st.isFile()) return null;
  if (st.size === 0) return '';
  if (st.size > MAX_SINGLE_FILE_READ_BYTES) return null;
  if (budgetState && budgetState.bytesRead + st.size > MAX_TOTAL_PROFILE_READ_BYTES) {
    return null;
  }
  const readCap = st.size <= MAX_PROFILE_SCAN_FILE_BYTES ? MAX_PROFILE_SCAN_FILE_BYTES : MAX_SINGLE_FILE_READ_BYTES;
  const full = readRegularFileBounded(absPath, readCap, label, resolvedCwd);
  if (budgetState) {
    budgetState.bytesRead += st.size;
  }
  if (full.includes('\0')) return null;
  return full.length <= MAX_PROFILE_SCAN_FILE_BYTES ? full : full.slice(0, MAX_PROFILE_SCAN_FILE_BYTES);
}

/**
 * Fail-closed check across well-known repository manifests & graph candidates so
 * symlinked manifests/graphs are always rejected even if omitted from precomputed coverage.
 */
function assertRepoManifestsNotSymlinks(resolvedCwd) {
  for (const rel of KNOWN_MANIFEST_REL_PATHS) {
    const abs = path.join(resolvedCwd, rel);
    assertNoAncestorSymlinks(abs, `manifest (${rel})`, resolvedCwd);
    assertNotSymlinkIfExists(abs, `manifest (${rel})`);
  }
  for (const rel of GRAPH_CANDIDATE_REL_PATHS) {
    const abs = path.join(resolvedCwd, rel);
    assertNoAncestorSymlinks(abs, `graph (${rel})`, resolvedCwd);
    assertNotSymlinkIfExists(abs, `graph (${rel})`);
  }
}

/**
 * Fast lstat-only bounded directory walk (up to `CEILING_MAX_SCAN_FILES = 5000` files)
 * that never follows symlinks and returns sorted regular non-binary repo files.
 */
function walkRepoInventoryMetadata(resolvedCwd) {
  const files = [];
  let totalBytes = 0;
  let skippedSymlinks = 0;
  let truncated = false;

  const rootStat = assertNoAncestorSymlinks(resolvedCwd, 'application profile cwd');
  if (!rootStat || !rootStat.isDirectory()) {
    return { files, totalFiles: 0, totalBytes: 0, skippedSymlinks: 0, truncated: false };
  }

  const visitedDirs = new Set();
  if (typeof rootStat.ino === 'number' && rootStat.ino !== 0) {
    visitedDirs.add(`${rootStat.dev}:${rootStat.ino}`);
  }

  const stack = [{ dir: resolvedCwd, relPrefix: '', depth: 0 }];
  while (stack.length > 0) {
    const { dir, relPrefix, depth } = stack.pop();
    if (depth > MAX_REPO_WALK_DEPTH) continue;

    let entries;
    try {
      entries = fs.readdirSync(dir).sort(lexCompare).reverse();
    } catch {
      continue;
    }

    for (const name of entries) {
      if (!name) continue;
      const lowerName = name.toLowerCase();
      if (lowerName === '.ds_store' || lowerName === 'thumbs.db' || lowerName === '.neckbeard.json') {
        continue;
      }
      const fullPath = path.join(dir, name);
      const relPosix = relPrefix ? `${relPrefix}/${name}` : name;

      let st;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }

      if (st.isSymbolicLink()) {
        skippedSymlinks += 1;
        continue;
      }

      if (st.isDirectory()) {
        if (SKIP_WALK_DIRS.has(lowerName) || SKIP_WALK_DIRS.has(name)) continue;
        if (typeof st.ino === 'number' && st.ino !== 0) {
          const id = `${st.dev}:${st.ino}`;
          if (visitedDirs.has(id)) continue;
          visitedDirs.add(id);
        }
        stack.push({ dir: fullPath, relPrefix: relPosix, depth: depth + 1 });
        continue;
      }

      if (!st.isFile()) continue;
      const ext = path.posix.extname(lowerName);
      if (ext && BINARY_OR_NON_SOURCE_EXTS.has(ext)) continue;
      if (relPosix.toLowerCase().endsWith('-remediation.md')) continue;

      if (files.length >= CEILING_MAX_SCAN_FILES) {
        truncated = true;
        break;
      }

      files.push({ relPath: relPosix, bytes: st.size });
      totalBytes += st.size;
    }
    if (truncated) break;
  }

  files.sort((a, b) => lexCompare(a.relPath, b.relPath));
  return {
    files,
    totalFiles: files.length,
    totalBytes,
    skippedSymlinks,
    truncated,
  };
}

/**
 * Strictly O(N) camelCase + non-alphanumeric word splitter.
 * Splits `className` -> `['class', 'name']` (preventing false `ssn` substring hits)
 * while splitting `parseSSNField` -> `['parse', 'ssn', 'field']` and `cardNumber` -> `['card', 'number']`.
 */
function tokenizeWordsLinear(text) {
  const words = [];
  if (typeof text !== 'string' || !text) return words;
  const maxLen = Math.min(text.length, MAX_LINE_SCAN_CHARS);
  let cur = '';

  for (let i = 0; i < maxLen; i += 1) {
    const c = text.charCodeAt(i);
    const isUpper = c >= 65 && c <= 90;
    const isLower = c >= 97 && c <= 122;
    const isDigit = c >= 48 && c <= 57;

    if (!isUpper && !isLower && !isDigit) {
      if (cur.length > 0) {
        words.push(cur.toLowerCase());
        cur = '';
      }
      continue;
    }

    if (cur.length > 0 && isUpper) {
      const prev = text.charCodeAt(i - 1);
      const prevLowerOrDigit = (prev >= 97 && prev <= 122) || (prev >= 48 && prev <= 57);
      const prevUpper = prev >= 65 && prev <= 90;
      const next = i + 1 < maxLen ? text.charCodeAt(i + 1) : 0;
      const nextLower = next >= 97 && next <= 122;
      if (prevLowerOrDigit || (prevUpper && nextLower)) {
        words.push(cur.toLowerCase());
        cur = text[i];
        continue;
      }
    }
    cur += text[i];
  }

  if (cur.length > 0) {
    words.push(cur.toLowerCase());
  }
  return words;
}

function buildWordPhraseSet(words) {
  const set = new Set();
  for (let i = 0; i < words.length; i += 1) {
    const w0 = words[i];
    set.add(w0);
    if (i + 1 < words.length) {
      const w1 = words[i + 1];
      set.add(`${w0}_${w1}`);
      if (i + 2 < words.length) {
        set.add(`${w0}_${w1}_${words[i + 2]}`);
      }
    }
  }
  return set;
}

function normalizeImportedPackageName(rawSpec) {
  if (typeof rawSpec !== 'string') return null;
  const spec = rawSpec.trim();
  if (!spec || spec.startsWith('.') || spec.startsWith('/') || spec.startsWith('node:')) {
    return null;
  }
  const parts = spec.split('/');
  if (spec.startsWith('@')) {
    return parts.length >= 2 ? `${parts[0].toLowerCase()}/${parts[1].toLowerCase()}` : null;
  }
  return parts[0].toLowerCase();
}

function extractQuotedAfterLinear(line, startIdx) {
  const maxEnd = Math.min(line.length, startIdx + 320);
  for (let i = startIdx; i < maxEnd; i += 1) {
    const ch = line[i];
    if (ch === '\'' || ch === '"') {
      const close = line.indexOf(ch, i + 1);
      if (close > i + 1 && close - i <= 240) {
        return line.slice(i + 1, close).trim();
      }
      return null;
    }
    if (ch !== ' ' && ch !== '\t' && ch !== '(') break;
  }
  return null;
}

function extractLineImportPackagesLinear(trimmedLine, ext) {
  const pkgs = [];
  if (!trimmedLine) return pkgs;
  const lower = trimmedLine.toLowerCase();

  if (
    ext === '.js' ||
    ext === '.cjs' ||
    ext === '.mjs' ||
    ext === '.ts' ||
    ext === '.tsx' ||
    ext === '.jsx' ||
    ext === '.mts' ||
    ext === '.cts'
  ) {
    let pos = 0;
    while (pos < trimmedLine.length) {
      const idx = lower.indexOf('require(', pos);
      if (idx === -1) break;
      const spec = extractQuotedAfterLinear(trimmedLine, idx + 8);
      const pkg = normalizeImportedPackageName(spec);
      if (pkg) pkgs.push(pkg);
      pos = idx + 8;
    }
    const fromIdx = lower.indexOf(' from ');
    const braceFromIdx = fromIdx === -1 ? lower.indexOf('}from ') : -1;
    if (fromIdx !== -1) {
      const pkg = normalizeImportedPackageName(extractQuotedAfterLinear(trimmedLine, fromIdx + 6));
      if (pkg) pkgs.push(pkg);
    } else if (braceFromIdx !== -1) {
      const pkg = normalizeImportedPackageName(extractQuotedAfterLinear(trimmedLine, braceFromIdx + 6));
      if (pkg) pkgs.push(pkg);
    } else if (lower.startsWith('import ')) {
      const pkg = normalizeImportedPackageName(extractQuotedAfterLinear(trimmedLine, 7));
      if (pkg) pkgs.push(pkg);
    }
  } else if (ext === '.py') {
    if (lower.startsWith('import ')) {
      const first = lower.slice(7).split(',')[0].split(' ')[0].split('.')[0].trim();
      if (first) pkgs.push(first);
    } else if (lower.startsWith('from ')) {
      const impIdx = lower.indexOf(' import ');
      if (impIdx > 5) {
        const first = lower.slice(5, impIdx).split('.')[0].trim();
        if (first) pkgs.push(first);
      }
    }
  }
  return pkgs;
}

function recordPackageSignals(pkgName, state, isDevOnly = false) {
  if (!pkgName) return;
  const lower = pkgName.toLowerCase();
  if (DESKTOP_PACKAGES.has(lower)) {
    state.desktopSignals.add(DESKTOP_PACKAGES.get(lower));
  }
  if (lower.startsWith('@tauri-apps/')) {
    state.desktopSignals.add('desktop:tauri');
  }
  if (isDevOnly) return;

  if (REGULATED_PACKAGES.has(lower) || lower.startsWith('@stripe/')) {
    state.regulatedSignals.add(REGULATED_PACKAGES.get(lower) || 'payment:stripe');
  }
  if (SENSITIVE_PACKAGES.has(lower) || lower.startsWith('@auth/')) {
    state.sensitiveSignals.add(SENSITIVE_PACKAGES.get(lower) || 'auth:authjs');
  }
  if (INTERNAL_DATA_PACKAGES.has(lower)) {
    state.internalSignals.add(INTERNAL_DATA_PACKAGES.get(lower));
  }
  if (PUBLIC_SERVER_PACKAGES.has(lower)) {
    state.publicServerSignals.add(PUBLIC_SERVER_PACKAGES.get(lower));
  }
  if (lower === 'fastapi' || lower === 'flask' || lower === 'django' || lower === 'aiohttp' || lower === 'tornado') {
    state.publicServerSignals.add(`server:${lower}`);
  }
}

function collectPackageJsonEntrypointPaths(pkg) {
  const paths = [];
  if (!pkg || typeof pkg !== 'object') return paths;
  const addStr = (val) => {
    if (typeof val === 'string' && val.trim() && !val.includes('\0')) {
      const clean = normalizePath(val.trim().replace(/^\.\//, ''));
      if (clean && !clean.startsWith('..')) paths.push(clean);
    }
  };
  addStr(pkg.main);
  addStr(pkg.module);
  if (typeof pkg.bin === 'string') {
    addStr(pkg.bin);
  } else if (pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin)) {
    for (const v of Object.values(pkg.bin)) addStr(v);
  }
  const walkExports = (node, depth = 0) => {
    if (depth > 4 || !node) return;
    if (typeof node === 'string') {
      addStr(node);
      return;
    }
    if (typeof node === 'object' && !Array.isArray(node)) {
      for (const v of Object.values(node)) walkExports(v, depth + 1);
    }
  };
  walkExports(pkg.exports, 0);
  return paths;
}

function scanPackageJsonManifest(content, resolvedCwd, state) {
  let pkg;
  try {
    pkg = JSON.parse(content);
  } catch {
    return;
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return;

  if (
    (typeof pkg.bin === 'string' && pkg.bin.trim()) ||
    (pkg.bin && typeof pkg.bin === 'object' && !Array.isArray(pkg.bin) && Object.keys(pkg.bin).length > 0)
  ) {
    state.hasCliBin = true;
  }
  if (
    (typeof pkg.main === 'string' && pkg.main.trim()) ||
    (typeof pkg.module === 'string' && pkg.module.trim()) ||
    (pkg.exports && (typeof pkg.exports === 'string' || typeof pkg.exports === 'object'))
  ) {
    state.hasLibEntry = true;
  }

  // Fail closed if any declared entrypoint in package.json is a symlink
  if (resolvedCwd) {
    for (const relEntry of collectPackageJsonEntrypointPaths(pkg)) {
      const absEntry = path.resolve(resolvedCwd, relEntry);
      if (absEntry.startsWith(resolvedCwd + path.sep)) {
        assertNoAncestorSymlinks(absEntry, `package.json entrypoint (${relEntry})`, resolvedCwd);
        assertNotSymlinkIfExists(absEntry, `package.json entrypoint (${relEntry})`);
      }
    }
  }

  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) {
    const depObj = pkg[field];
    if (depObj && typeof depObj === 'object' && !Array.isArray(depObj)) {
      for (const depName of Object.keys(depObj)) {
        recordPackageSignals(depName, state, false);
      }
    }
  }
  if (pkg.devDependencies && typeof pkg.devDependencies === 'object' && !Array.isArray(pkg.devDependencies)) {
    for (const depName of Object.keys(pkg.devDependencies)) {
      recordPackageSignals(depName, state, true);
    }
  }
}

/**
 * Strictly O(N) source/schema/manifest file scanner (<= 64 KiB input).
 * Tracks block comments and multiline JS template strings so prose/dictionary strings
 * never trigger false positives, while preserving imports, JSON/object property keys,
 * host-bind IP literals, and schema/SQL/env tokens.
 */
function scanFileForProfileSignals(content, relPath, resolvedCwd, state) {
  if (typeof content !== 'string' || !content) return;
  const lowerRel = toPosixSlashes(relPath).toLowerCase();
  const baseName = path.posix.basename(lowerRel);
  const ext = path.posix.extname(lowerRel);

  if (baseName === 'package.json') {
    scanPackageJsonManifest(content, resolvedCwd, state);
    return;
  }

  if (baseName === 'tauri.conf.json') {
    state.desktopSignals.add('desktop:tauri');
    return;
  }

  if (baseName === 'dockerfile' || baseName === 'containerfile' || baseName.startsWith('dockerfile.')) {
    let start = 0;
    while (start < content.length) {
      let end = content.indexOf('\n', start);
      if (end === -1) end = content.length;
      const line = content.slice(start, Math.min(end, start + 1024)).trim();
      start = end + 1;
      if (!line || line.startsWith('#')) continue;
      const upper = line.toUpperCase();
      if (upper.startsWith('EXPOSE ') || upper.startsWith('EXPOSE\t')) {
        state.publicServerSignals.add('container:dockerfile-expose');
      }
    }
    return;
  }

  if (
    baseName === 'docker-compose.yml' ||
    baseName === 'docker-compose.yaml' ||
    baseName === 'compose.yml' ||
    baseName === 'compose.yaml'
  ) {
    let start = 0;
    while (start < content.length) {
      let end = content.indexOf('\n', start);
      if (end === -1) end = content.length;
      const line = content.slice(start, Math.min(end, start + 1024)).trim().toLowerCase();
      start = end + 1;
      if (!line || line.startsWith('#')) continue;
      if (line === 'ports:' || line.startsWith('ports: ')) {
        state.publicServerSignals.add('container:compose-ports');
      }
    }
    return;
  }

  if (baseName === 'cargo.toml' || baseName === 'pyproject.toml' || baseName === 'requirements.txt' || baseName === 'go.mod') {
    const words = tokenizeWordsLinear(content);
    const wordSet = buildWordPhraseSet(words);
    if (wordSet.has('stripe') || wordSet.has('plaid') || wordSet.has('braintree')) {
      state.regulatedSignals.add('payment:manifest');
    }
    if (wordSet.has('jsonwebtoken') || wordSet.has('jwt') || wordSet.has('bcrypt') || wordSet.has('argon2') || wordSet.has('oauth2')) {
      state.sensitiveSignals.add('auth:manifest');
    }
    if (wordSet.has('axum') || wordSet.has('actix_web') || wordSet.has('fastapi') || wordSet.has('flask') || wordSet.has('django') || wordSet.has('gin')) {
      state.publicServerSignals.add('server:manifest');
    }
    if (wordSet.has('tauri')) {
      state.desktopSignals.add('desktop:tauri');
    }
    if (baseName === 'cargo.toml' && (content.includes('[[bin]]') || content.includes('[lib]'))) {
      state.hasLibEntry = true;
    }
    return;
  }

  const isSchemaOrEnv =
    ext === '.sql' ||
    ext === '.prisma' ||
    ext === '.graphql' ||
    ext === '.gql' ||
    ext === '.proto' ||
    baseName.startsWith('.env') ||
    lowerRel.includes('schema') ||
    lowerRel.includes('migration');

  let inBlockComment = false;
  let inTemplateBacktick = false;
  let fileHasRawServer = false;
  let fileHasLoopbackBind = false;
  let fileHasWildcardBind = false;

  let lineStart = 0;
  while (lineStart < content.length) {
    let lineEnd = content.indexOf('\n', lineStart);
    if (lineEnd === -1) lineEnd = content.length;
    const rawLine = content.slice(lineStart, Math.min(lineEnd, lineStart + MAX_LINE_SCAN_CHARS));
    lineStart = lineEnd + 1;

    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (!inBlockComment && !inTemplateBacktick) {
      if (trimmed.startsWith('//') || trimmed.startsWith('#') || (ext === '.sql' && trimmed.startsWith('--'))) {
        continue;
      }
      for (const impPkg of extractLineImportPackagesLinear(trimmed, ext)) {
        recordPackageSignals(impPkg, state, false);
      }
    }

    let scannableCode = '';
    let lineSawWildcardHost = false;
    let lineSawLoopbackHost = false;

    let i = 0;
    while (i < rawLine.length) {
      if (inBlockComment) {
        const closeIdx = rawLine.indexOf('*/', i);
        if (closeIdx === -1) {
          i = rawLine.length;
          break;
        }
        inBlockComment = false;
        i = closeIdx + 2;
        continue;
      }

      if (inTemplateBacktick) {
        if (rawLine[i] === '\\') {
          i += 2;
          continue;
        }
        if (rawLine[i] === '`') {
          inTemplateBacktick = false;
          i += 1;
          continue;
        }
        i += 1;
        continue;
      }

      const ch = rawLine[i];
      const nextCh = i + 1 < rawLine.length ? rawLine[i + 1] : '';

      if (ch === '/' && nextCh === '*') {
        inBlockComment = true;
        i += 2;
        continue;
      }
      if (ch === '/' && nextCh === '/' && (i === 0 || rawLine[i - 1] !== ':')) {
        break;
      }
      if (ch === '`') {
        let j = i + 1;
        let closedOnLine = false;
        while (j < rawLine.length) {
          if (rawLine[j] === '\\') {
            j += 2;
            continue;
          }
          if (rawLine[j] === '`') {
            closedOnLine = true;
            break;
          }
          j += 1;
        }
        if (!closedOnLine) {
          inTemplateBacktick = true;
          break;
        }
        scannableCode += ' ';
        i = j + 1;
        continue;
      }

      if (ch === '\'' || ch === '"') {
        const q = ch;
        let j = i + 1;
        while (j < rawLine.length) {
          if (rawLine[j] === '\\') {
            j += 2;
            continue;
          }
          if (rawLine[j] === q) break;
          j += 1;
        }
        const literal = rawLine.slice(i + 1, j);
        const lowerLit = literal.trim().toLowerCase();
        if (lowerLit === '0.0.0.0' || lowerLit === '::') {
          lineSawWildcardHost = true;
        } else if (lowerLit === '127.0.0.1' || lowerLit === 'localhost' || lowerLit === '::1') {
          lineSawLoopbackHost = true;
        }

        let k = j + 1;
        while (k < rawLine.length && (rawLine[k] === ' ' || rawLine[k] === '\t')) k += 1;
        const isPropertyKey = k < rawLine.length && rawLine[k] === ':';
        if (isPropertyKey || isSchemaOrEnv) {
          scannableCode += ` ${literal} `;
        } else {
          scannableCode += ' ';
        }
        i = j + 1;
        continue;
      }

      scannableCode += ch;
      i += 1;
    }

    if (lineSawWildcardHost) fileHasWildcardBind = true;
    if (lineSawLoopbackHost) fileHasLoopbackBind = true;

    const lowerCode = scannableCode.toLowerCase();
    if (!lowerCode.trim()) continue;

    if (
      lowerCode.includes('http.createserver(') ||
      lowerCode.includes('https.createserver(') ||
      lowerCode.includes('http2.createserver(') ||
      lowerCode.includes('http2.createsecureserver(') ||
      lowerCode.includes('net.createserver(') ||
      lowerCode.includes('new websocketserver(')
    ) {
      fileHasRawServer = true;
    }

    if (
      lowerCode.includes('fastapi(') ||
      lowerCode.includes('flask(') ||
      lowerCode.includes('actix_web::httpserver') ||
      lowerCode.includes('axum::router') ||
      lowerCode.includes('http.listenandserve(')
    ) {
      state.publicServerSignals.add('server:framework');
    }

    if (lowerCode.includes('.listen(')) {
      if (lineSawWildcardHost) {
        state.hasWildcardListen = true;
      } else if (lineSawLoopbackHost) {
        state.hasLoopbackListen = true;
      } else {
        state.hasUnboundListen = true;
      }
    }

    if (
      lowerCode.includes('ipcmain.handle') ||
      lowerCode.includes('ipcmain.on') ||
      lowerCode.includes('new browserwindow(') ||
      lowerCode.includes('contextbridge.exposeinmainworld') ||
      lowerCode.includes('tauri::builder')
    ) {
      state.desktopSignals.add('desktop:ipc');
    }

    const words = tokenizeWordsLinear(scannableCode);
    if (words.length === 0) continue;
    const phraseSet = buildWordPhraseSet(words);

    for (const [token, label] of REGULATED_CODE_TOKENS) {
      if (phraseSet.has(token)) {
        state.regulatedSignals.add(label);
      }
    }
    for (const [token, label] of SENSITIVE_CODE_TOKENS) {
      if (phraseSet.has(token)) {
        state.sensitiveSignals.add(label);
      }
    }
    for (const [token, label] of INTERNAL_CODE_TOKENS) {
      if (phraseSet.has(token)) {
        state.internalSignals.add(label);
      }
    }
  }

  if (fileHasRawServer) {
    if (fileHasWildcardBind) {
      state.publicServerSignals.add('server:bind-0.0.0.0');
    } else if (fileHasLoopbackBind) {
      state.loopbackServerSignals.add('server:loopback-bind');
    } else {
      state.publicServerSignals.add('server:http-createserver');
    }
  } else if (fileHasWildcardBind && state.hasWildcardListen) {
    state.publicServerSignals.add('server:bind-0.0.0.0');
  }
}

function scoreScanCandidatePriority(relPath) {
  const lower = toPosixSlashes(relPath).toLowerCase();
  const base = path.posix.basename(lower);
  const ext = path.posix.extname(lower);
  if (LOCKFILE_NAMES.has(base) || NON_RUNTIME_SCAN_EXTS.has(ext)) return -1;
  if (isNonRuntimeRepoPath(lower)) return -1;

  if (
    base === 'package.json' ||
    base === 'dockerfile' ||
    base === 'containerfile' ||
    base === 'docker-compose.yml' ||
    base === 'docker-compose.yaml' ||
    base === 'cargo.toml' ||
    base === 'pyproject.toml' ||
    base === 'requirements.txt' ||
    base === 'go.mod' ||
    base === 'tauri.conf.json'
  ) {
    return 100;
  }
  if (
    ext === '.prisma' ||
    ext === '.sql' ||
    ext === '.graphql' ||
    ext === '.gql' ||
    base.startsWith('.env') ||
    lower.includes('schema') ||
    lower.includes('model') ||
    lower.includes('auth') ||
    lower.includes('payment') ||
    lower.includes('billing') ||
    lower.includes('stripe') ||
    lower.includes('patient') ||
    lower.includes('user') ||
    lower.includes('server') ||
    lower.includes('app.') ||
    lower.includes('index.') ||
    lower.includes('main.')
  ) {
    return 80;
  }
  return 50;
}

/**
 * Deterministically classify target repository Scale Tier (`scaleFactor`),
 * Data Sensitivity Inventory, and Deployment Exposure at $0.00 (0 LLM tokens).
 */
function analyzeApplicationProfile({ cwd, coverage, graphIndex, stage0, maxScanFiles = DEFAULT_MAX_SCAN_FILES } = {}) {
  const scanCap =
    Number.isInteger(maxScanFiles) && maxScanFiles > 0
      ? Math.min(maxScanFiles, CEILING_MAX_SCAN_FILES)
      : DEFAULT_MAX_SCAN_FILES;

  let resolvedCwd = null;
  if (cwd !== undefined && cwd !== null) {
    if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
      throw new Error('Invalid cwd for analyzeApplicationProfile');
    }
    resolvedCwd = path.resolve(cwd);
    assertNoAncestorSymlinks(resolvedCwd, 'application profile cwd');
    assertRepoManifestsNotSymlinks(resolvedCwd);
  }

  const trustBoundarySet = new Set();
  if (resolvedCwd) {
    for (const tb of loadTrustBoundaryFiles(resolvedCwd)) {
      trustBoundarySet.add(tb);
    }
  }
  if (coverage && Array.isArray(coverage.trustBoundaryFiles)) {
    for (const tb of coverage.trustBoundaryFiles) {
      if (typeof tb === 'string' && tb.trim()) trustBoundarySet.add(toPosixSlashes(tb.trim()));
    }
  }
  const stage0Bypass =
    stage0 && stage0.directBypassSignals && typeof stage0.directBypassSignals === 'object'
      ? stage0.directBypassSignals
      : null;
  if (stage0Bypass && Array.isArray(stage0Bypass.trustBoundaryFiles)) {
    for (const tb of stage0Bypass.trustBoundaryFiles) {
      if (typeof tb === 'string' && tb.trim()) trustBoundarySet.add(toPosixSlashes(tb.trim()));
    }
  }

  let totalFiles = 0;
  let totalBytes = 0;
  let totalLines = 0;
  let subsystemCount = 0;
  let repoContextAvailable = false;
  let candidateRepoFiles = [];

  // 1. Derive scale metrics from stage0 -> coverage -> graphIndex -> bounded cwd walk
  if (stage0 && typeof stage0 === 'object' && Number.isFinite(Number(stage0.totalFiles)) && Number(stage0.totalFiles) >= 0) {
    totalFiles = Math.floor(Number(stage0.totalFiles));
    totalBytes = Math.max(0, Math.floor(Number(stage0.totalBytes) || 0));
    totalLines = Math.max(0, Math.floor(Number(stage0.totalLines) || 0));
    subsystemCount = Number.isInteger(stage0.subsystemCount)
      ? stage0.subsystemCount
      : Array.isArray(stage0.subsystems)
        ? stage0.subsystems.length
        : 0;
    repoContextAvailable = true;
    if (Array.isArray(stage0.subsystems)) {
      for (const sub of stage0.subsystems) {
        for (const f of (sub && sub.files) || []) {
          const rel = typeof f === 'string' ? f : f && f.relPath;
          if (typeof rel === 'string' && rel) candidateRepoFiles.push({ relPath: rel, bytes: Number(f.bytes) || 0 });
        }
      }
    }
  } else if (
    coverage &&
    typeof coverage === 'object' &&
    (Number.isFinite(Number(coverage.totalRepoFiles)) ||
      (Number.isFinite(Number(coverage.totalFiles)) && (Number(coverage.totalFiles) > 0 || coverage.available === true)))
  ) {
    const covFiles =
      coverage.totalRepoFiles !== undefined ? Number(coverage.totalRepoFiles) : Number(coverage.totalFiles);
    const covBytes =
      coverage.totalRepoBytes !== undefined ? Number(coverage.totalRepoBytes) : Number(coverage.totalBytes);
    const covLines =
      coverage.totalRepoLines !== undefined ? Number(coverage.totalRepoLines) : Number(coverage.totalLines);
    totalFiles = Math.max(0, Math.floor(covFiles || 0));
    totalBytes = Math.max(0, Math.floor(covBytes || 0));
    totalLines = Math.max(0, Math.floor(covLines || 0));
    repoContextAvailable = true;
    if (Array.isArray(coverage.files)) {
      for (const f of coverage.files) {
        const rel = typeof f === 'string' ? f : f && (f.relPath || f.file);
        if (typeof rel === 'string' && rel) {
          candidateRepoFiles.push({
            relPath: rel,
            bytes: Number(f.totalBytes ?? f.bytes) || 0,
          });
        }
      }
    }
  } else if (
    graphIndex &&
    typeof graphIndex === 'object' &&
    ((Number.isInteger(graphIndex.nodeCount) && graphIndex.nodeCount > 0) ||
      (Array.isArray(graphIndex.files) && graphIndex.files.length > 0) ||
      (Array.isArray(graphIndex.nodes) && graphIndex.nodes.length > 0))
  ) {
    totalFiles = Number.isInteger(graphIndex.nodeCount) && graphIndex.nodeCount > 0
      ? graphIndex.nodeCount
      : Array.isArray(graphIndex.files) && graphIndex.files.length > 0
        ? graphIndex.files.length
        : graphIndex.nodes.length;
    repoContextAvailable = true;
    if (Array.isArray(graphIndex.files)) {
      candidateRepoFiles = graphIndex.files.map((rel) => ({ relPath: String(rel), bytes: 0 }));
    }
  }

  let walkedInventory = null;
  if (resolvedCwd && (!repoContextAvailable || candidateRepoFiles.length === 0)) {
    walkedInventory = walkRepoInventoryMetadata(resolvedCwd);
    if (!repoContextAvailable) {
      totalFiles = walkedInventory.totalFiles;
      totalBytes = walkedInventory.totalBytes;
      repoContextAvailable = true;
    }
    if (candidateRepoFiles.length === 0) {
      candidateRepoFiles = walkedInventory.files;
    }
  }

  if (subsystemCount === 0 && candidateRepoFiles.length > 0) {
    const subSet = new Set();
    for (const f of candidateRepoFiles) {
      subSet.add(deriveSubsystemKey(f.relPath));
    }
    subsystemCount = subSet.size;
  }

  // 2. Scan Stage 0 directBypassSignals + bounded O(N) repo files for sensitivity & deployment exposure
  const state = {
    regulatedSignals: new Set(),
    sensitiveSignals: new Set(),
    internalSignals: new Set(),
    publicServerSignals: new Set(),
    loopbackServerSignals: new Set(),
    desktopSignals: new Set(),
    hasCliBin: false,
    hasLibEntry: false,
    hasWildcardListen: false,
    hasLoopbackListen: false,
    hasUnboundListen: false,
    hasStaticUiFiles: false,
    hasBackendRuntimeFiles: false,
  };

  const chainCount = stage0Bypass && Array.isArray(stage0Bypass.sourceToSinkChains)
    ? stage0Bypass.sourceToSinkChains.length
    : 0;
  if (stage0Bypass) {
    if (Array.isArray(stage0Bypass.cryptoSignals) && stage0Bypass.cryptoSignals.length > 0) {
      state.sensitiveSignals.add('stage0:crypto-boundary');
    }
    if (Array.isArray(stage0Bypass.criticalSinks)) {
      for (const sink of stage0Bypass.criticalSinks) {
        if (sink && (sink.kind === 'electron-nodeintegration' || sink.kind === 'electron-no-isolation' || sink.kind === 'electron-no-sandbox')) {
          state.desktopSignals.add('desktop:electron');
        }
        if (sink && sink.kind === 'tls-bypass') {
          state.sensitiveSignals.add('crypto:tls');
        }
      }
    }
    if (chainCount > 0 && trustBoundarySet.size > 0) {
      state.sensitiveSignals.add('stage0:trust-boundary-chain');
    }
  }

  for (const item of candidateRepoFiles) {
    const lower = toPosixSlashes(item.relPath).toLowerCase();
    if (isNonRuntimeRepoPath(lower)) continue;
    const ext = path.posix.extname(lower);
    if (UI_FILE_EXTENSIONS.has(ext)) {
      state.hasStaticUiFiles = true;
    } else if (
      ext === '.js' ||
      ext === '.cjs' ||
      ext === '.mjs' ||
      ext === '.ts' ||
      ext === '.py' ||
      ext === '.rs' ||
      ext === '.go' ||
      ext === '.java' ||
      ext === '.rb' ||
      ext === '.php' ||
      ext === '.cs'
    ) {
      state.hasBackendRuntimeFiles = true;
    }
  }

  let scannedFiles = 0;
  let sampledLinesSum = 0;
  let sampledBytesSum = 0;

  if (resolvedCwd) {
    const budgetState = { bytesRead: 0 };
    const seenPaths = new Set();
    const prioritized = [];

    // Ensure root manifests are always inspected first even if omitted from partial coverage
    for (const relManifest of KNOWN_MANIFEST_REL_PATHS) {
      const absManifest = path.join(resolvedCwd, relManifest);
      const st = assertNotSymlinkIfExists(absManifest, `manifest (${relManifest})`);
      if (st && st.isFile()) {
        seenPaths.add(relManifest);
        prioritized.push({ relPath: relManifest, bytes: st.size, priority: 110 });
      }
    }

    for (const f of candidateRepoFiles) {
      const normRel = toPosixSlashes(f.relPath);
      if (seenPaths.has(normRel)) continue;
      const priority = scoreScanCandidatePriority(normRel);
      if (priority < 0) continue;
      seenPaths.add(normRel);
      prioritized.push({ relPath: normRel, bytes: f.bytes || 0, priority });
    }

    prioritized.sort((a, b) => b.priority - a.priority || lexCompare(a.relPath, b.relPath));

    for (const item of prioritized) {
      if (scannedFiles >= scanCap) break;
      const absPath = path.resolve(resolvedCwd, item.relPath);
      if (!absPath.startsWith(resolvedCwd + path.sep)) continue;
      const prefixContent = readFilePrefixSafe(absPath, resolvedCwd, 'profile scan file', budgetState);
      if (prefixContent === null) continue;
      scannedFiles += 1;
      sampledLinesSum += countLinesBounded(prefixContent);
      sampledBytesSum += Buffer.byteLength(prefixContent, 'utf8');
      scanFileForProfileSignals(prefixContent, item.relPath, resolvedCwd, state);
    }

    if (totalLines === 0 && totalBytes > 0) {
      if (sampledBytesSum > 0 && sampledLinesSum > 0) {
        totalLines = Math.max(sampledLinesSum, Math.round((totalBytes / sampledBytesSum) * sampledLinesSum));
      } else {
        totalLines = Math.max(1, Math.round(totalBytes / 42));
      }
    }
  }

  // 3. Classify Data Sensitivity Level
  let sensitivityLevel = 'none';
  const signals = [];
  if (state.regulatedSignals.size > 0) {
    sensitivityLevel = 'regulated';
    signals.push(...[...state.regulatedSignals].sort(lexCompare));
    signals.push(...[...state.sensitiveSignals].sort(lexCompare).slice(0, 4));
  } else if (state.sensitiveSignals.size > 0) {
    sensitivityLevel = 'sensitive';
    signals.push(...[...state.sensitiveSignals].sort(lexCompare));
    signals.push(...[...state.internalSignals].sort(lexCompare).slice(0, 3));
  } else if (state.internalSignals.size > 0 || trustBoundarySet.size > 0 || chainCount > 0) {
    sensitivityLevel = 'internal';
    signals.push(...[...state.internalSignals].sort(lexCompare));
    if (trustBoundarySet.size > 0) signals.push('boundary:trust-boundary-files');
    if (chainCount > 0) signals.push('stage0:source-to-sink-chains');
  }

  // 4. Classify Deployment Exposure
  let deploymentExposure = 'cli_library';
  const exposureSignals = [];

  const hasWildcardOrContainerExpose =
    state.hasWildcardListen ||
    state.publicServerSignals.has('server:bind-0.0.0.0') ||
    state.publicServerSignals.has('container:dockerfile-expose') ||
    state.publicServerSignals.has('container:compose-ports');

  const hasFrameworkServer = [...state.publicServerSignals].some(
    (s) => s.startsWith('server:') && s !== 'server:http-createserver' && s !== 'server:bind-0.0.0.0'
  );
  const hasRawHttpServer = state.publicServerSignals.has('server:http-createserver');
  const onlyLoopbackListens =
    state.hasLoopbackListen && !state.hasWildcardListen && !state.hasUnboundListen && !hasWildcardOrContainerExpose;

  if (
    hasWildcardOrContainerExpose ||
    (hasFrameworkServer && !onlyLoopbackListens) ||
    (hasRawHttpServer && !onlyLoopbackListens)
  ) {
    deploymentExposure = 'public_network';
    exposureSignals.push(...[...state.publicServerSignals].sort(lexCompare));
  } else if (
    state.desktopSignals.size > 0 ||
    state.loopbackServerSignals.size > 0 ||
    (hasFrameworkServer && onlyLoopbackListens) ||
    (hasRawHttpServer && onlyLoopbackListens) ||
    state.hasLoopbackListen
  ) {
    deploymentExposure = 'local_loopback';
    exposureSignals.push(
      ...[...state.desktopSignals, ...state.loopbackServerSignals].sort(lexCompare)
    );
    if (onlyLoopbackListens && exposureSignals.length === 0) {
      exposureSignals.push('server:loopback-listen');
    }
  } else if (state.hasStaticUiFiles && !state.hasCliBin && !state.hasLibEntry && !state.hasBackendRuntimeFiles) {
    deploymentExposure = 'static_client';
    exposureSignals.push('surface:static-frontend');
  } else {
    deploymentExposure = 'cli_library';
    if (state.hasCliBin) exposureSignals.push('package:bin');
    if (state.hasLibEntry) exposureSignals.push('package:library');
  }

  const scaleTier = repoContextAvailable ? classifyScaleTier(totalFiles) : 'small';
  const scaleFactor = computeScaleFactor(totalFiles, repoContextAvailable);

  return {
    repoContextAvailable,
    scaleTier,
    scaleFactor,
    totalFiles,
    totalBytes,
    totalLines,
    subsystemCount,
    scannedFiles,
    dataSensitivity: {
      level: sensitivityLevel,
      signals: signals.slice(0, 16),
      hasSensitiveData: sensitivityLevel === 'regulated' || sensitivityLevel === 'sensitive',
      trustBoundaryCount: trustBoundarySet.size,
      chainCount,
    },
    deploymentExposure,
    exposureSignals: exposureSignals.slice(0, 12),
  };
}

module.exports = {
  SCALE_TIERS,
  DATA_SENSITIVITY_LEVELS,
  DEPLOYMENT_EXPOSURES,
  DEFAULT_MAX_SCAN_FILES,
  MAX_PROFILE_SCAN_FILE_BYTES,
  classifyScaleTier,
  computeScaleFactor,
  isNonRuntimeRepoPath,
  analyzeApplicationProfile,
};
