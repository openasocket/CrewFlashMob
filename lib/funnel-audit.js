'use strict';
/**
 * Zero-dependency 3-Stage Graph-Guided Audit Funnel for Large Repositories.
 *
 * Replaces brute-force byte-sharding on large repositories (Maestro-scale and beyond)
 * with a deterministic, cacheable 3-stage pipeline while keeping `<= 8` concurrent
 * slices per wave via `lib/flashmob.js`:
 *
 *   Stage 0 — Deterministic Full-Repo Sweep (`runStage0Index`, $0 LLM):
 *     Scans files, loads `.crew/graph.json` (or extracts static imports), tags
 *     sources/sinks/crypto/trust boundaries, traces multi-hop cross-subsystem
 *     Source -> Sink paths, clusters cohesive Subsystems (bounded to `<= 192 KiB`
 *     each), and computes content-addressed SHA-256 `treeHash` per subsystem.
 *
 *   Stage 1 — Subsystem Readers & Content-Hash Dossier Cache (`planStage1SubsystemWaves`,
 *     `ingestStage1Boards`):
 *     Skips unchanged subsystems via `.crew/audit/<name>/dossiers/index.json` cache hits.
 *     Dispatches `<= 8` read-only slices/wave for cache misses only, writing full
 *     untruncated target lists on disk (`shards/<slice>.txt`) and capturing structured
 *     `DOSSIER`, `EDGE_ASSUMPTION`, `ANOMALY`, and `COVERAGE` records.
 *
 *   Stage 2 — Cross-Cutting Pull-Based Specialists (`planStage2SpecialistWaves`):
 *     Gives Crew personas the compact Dossier Index + Cross-Subsystem Assumption Pairs
 *     + unfiltered Stage 0 Source -> Sink / Crypto / Hub signals (bypassing Stage 1
 *     filtering so a generalist reader can never hide a vulnerability). Automatically
 *     promotes mega-monorepos (> 80 KiB dossier context) to `hierarchical-rollup`
 *     team bundles (`exec/team-<group>.md`).
 *
 *   Stage 3 — Adversarial Verifier & Unified Executive Aggregation
 *     (`planStage3VerifierWave`, `aggregateFunnelReport`):
 *     Verifies critical/high findings independently (`VERIFY_FINDING`), reconciles
 *     cached + fresh `COVERAGE` intervals, and merges into the standard
 *     `aggregateCrewReport()` output shape.
 *
 * Security & Runtime Invariants:
 *   - Zero external npm dependencies (Node stdlib only).
 *   - Fail-closed symlink rejection via `lib/fs-safe.js` (`lstatSync` / `O_NOFOLLOW`).
 *   - Atomic file writes (`0o600`) for all artifacts and caches.
 *   - Strictly O(N) linear scanners/parsers (no backtracking regexes).
 *   - Default `--json` CLI output capped at `<= 8192` UTF-8 bytes.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  LANE_SPECS,
  OFFICIAL_HANDLES,
  appendBoardPost,
  collectFlashmobRequestPersonas,
  collectFlashmobRequestSkills,
  normalizePath,
  parseBoard,
  planFlashmob,
  slugOk,
} = require('./flashmob');
const {
  detectRuntimeHarness,
  DEFAULT_AGENT_TURN_LIMITS,
  computeWorkAnchoredTurnBudget,
} = require('./harness');
const { createUserStyleResolver } = require('./user-style');
const { resolvePersonaSkillPaths, resolvePersonaPluginDirs } = require('./crew-infra');
const {
  VALID_SPARK_MODES,
  evaluateMicroSparkDecision,
  createMicroSparkResolver,
} = require('./brainstorm');
const {
  resolveEffectiveCodexConfig,
  discoverHostCapabilities,
} = require('./host-capabilities');
const { buildAssignmentId } = require('./execution-accounting');
const {
  COVERAGE_FORMAT_TEMPLATE,
  DEFAULT_MAX_AUDIT_FILES,
  detectHasWebUi,
  scanAuditTargetFiles,
  loadTrustBoundaryFiles,
  parseCoverageEntries,
  parseCoverageFromBoard,
} = require('./audit-coverage');
const {
  EXECUTIVE_BUCKETS,
  FINDING_FORMAT_TEMPLATE,
  TURN_CAP_HIT_FORMAT_TEMPLATE,
  aggregateCrewReport,
  recomputeReportMetricsFromFindings,
  parseFindingsFromBoard,
} = require('./report-aggregate');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  getHomeDir,
  readRegularFileBounded,
  scrubWorkstationHomePath,
  writeAtomicNoFollow,
} = require('./fs-safe');
const {
  DEFAULT_FEED_MAX_BYTES,
  buildGraphIndex,
  buildPersonalizedStage2DossierDigest,
  redactGovernanceText,
  redactBoardText,
  redactGovernancePlanPaths,
} = require('./board-feed');
const { collectPrDiffPaths, validateBaseRef } = require('./slice-audit');

let toonFormatMod = null;
function loadToonFormatLazy() {
  if (!toonFormatMod) {
    toonFormatMod = require('./toon-format');
  }
  return toonFormatMod;
}

const FUNNEL_SCHEMA_VERSION = 1;
const DOSSIER_CACHE_SCHEMA = 'crew.funnel-dossier-cache.v1';
const MAX_WAVE_SLICES = 8;
const MAX_FUNNEL_OUTPUT_BYTES = 8192;
const DEFAULT_AUTO_FUNNEL_MIN_BYTES = Math.round(1.5 * 1024 * 1024); // 1.5 MiB
const DEFAULT_AUTO_FUNNEL_MIN_SHARDS = 16;
const DEFAULT_MAX_SUBSYSTEM_KB = 256;
const MAX_ALLOWED_SUBSYSTEM_KB = 4096;
const DEFAULT_MAX_DOSSIER_CONTEXT_BYTES = 80 * 1024;
const MAX_STATIC_SCAN_FILE_BYTES = 512 * 1024;
const MAX_GRAPH_BYTES = 64 * 1024 * 1024;
const MAX_CACHE_BYTES = 8 * 1024 * 1024;
const MAX_CHAIN_DEPTH = 4;
const MAX_CHAINS_RETURNED = 64;
const MAX_SIGNALS_PER_FILE = 32;
const MAX_FINDINGS_PER_VERIFIER = 10;

const DOSSIER_FORMAT_TEMPLATE =
  'DOSSIER | subsystem=<id> | summary=<concise module role> | contracts=<public APIs/IPC/CLI> | invariants=<security/state guards>';
const EDGE_ASSUMPTION_FORMAT_TEMPLATE =
  'EDGE_ASSUMPTION | from=<subsysA> | to=<subsysB> | assumption=<what A expects B to enforce> | location=<file:line>';
const ANOMALY_FORMAT_TEMPLATE =
  'ANOMALY | domain=security|scalability|usability|product | severity=critical|high|medium|low | location=<file:line> | summary=<observation>';
const VERIFY_FINDING_FORMAT_TEMPLATE =
  'VERIFY_FINDING | id=<F-###> | verdict=confirmed|disputed|false_positive | location=<file:line> | evidence=<observed proof>';
const FUNNEL_BOARD_HYGIENE_DIRECTIVE =
  'NEVER write literal `token=`/`secret=` strings `>= 16` chars, PANs, SSNs, or raw JWTs in board posts; mask them as `[REDACTED]`.';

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
]);

const DOC_EXTENSIONS = new Set(['.md', '.mdx', '.txt', '.rst', '.adoc', '.org']);

function isTestOrDocPath(relPath) {
  const lower = String(relPath || '').toLowerCase();
  const ext = path.posix.extname(lower);
  if (DOC_EXTENSIONS.has(ext)) return true;
  return (
    lower.startsWith('test/') ||
    lower.startsWith('tests/') ||
    lower.startsWith('__tests__/') ||
    lower.startsWith('e2e/') ||
    lower.startsWith('plans/') ||
    lower.startsWith('docs/') ||
    lower.startsWith('examples/') ||
    lower.includes('/__tests__/') ||
    lower.includes('/fixtures/') ||
    lower.endsWith('.test.js') ||
    lower.endsWith('.test.ts') ||
    lower.endsWith('.test.tsx') ||
    lower.endsWith('.spec.js') ||
    lower.endsWith('.spec.ts') ||
    lower.endsWith('.spec.tsx')
  );
}
const UI_EXTENSIONS = new Set(['.tsx', '.jsx', '.vue', '.svelte', '.css', '.scss', '.sass', '.less', '.html']);
const INFRA_FILENAMES = new Set([
  'dockerfile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'makefile',
  'justfile',
  'procfile',
  'helmfile.yaml',
  'terraform.tf',
]);

const PERSONA_TO_LANE = Object.freeze(
  Object.fromEntries(Object.entries(LANE_SPECS).map(([lane, spec]) => [spec.persona, lane]))
);

const PERSONA_TO_BUCKET = Object.freeze(
  Object.fromEntries(EXECUTIVE_BUCKETS.flatMap((b) => b.personas.map((p) => [p, b.id])))
);

const BUCKET_BY_ID = Object.freeze(Object.fromEntries(EXECUTIVE_BUCKETS.map((b) => [b.id, b])));

// Strictly O(N) substring/token match tables for Stage 0 static signal extraction.
// Every entry uses plain case-insensitive substring or exact token scanning (zero backtracking regexes).
const SOURCE_TOKENS = Object.freeze([
  { needle: 'ipcmain.handle', kind: 'ipc-handler', domain: 'security' },
  { needle: 'ipcmain.on', kind: 'ipc-listener', domain: 'security' },
  { needle: 'contextbridge.exposeinmainworld', kind: 'preload-bridge', domain: 'security' },
  { needle: 'ipcrenderer.invoke', kind: 'ipc-caller', domain: 'security' },
  { needle: 'http.createserver', kind: 'http-server', domain: 'security' },
  { needle: 'https.createserver', kind: 'https-server', domain: 'security' },
  { needle: 'app.get(', kind: 'http-route', domain: 'security' },
  { needle: 'app.post(', kind: 'http-route', domain: 'security' },
  { needle: 'app.put(', kind: 'http-route', domain: 'security' },
  { needle: 'app.delete(', kind: 'http-route', domain: 'security' },
  { needle: 'router.get(', kind: 'http-route', domain: 'security' },
  { needle: 'router.post(', kind: 'http-route', domain: 'security' },
  { needle: 'process.argv', kind: 'cli-input', domain: 'security' },
  { needle: 'window.addeventlistener(\'message\'', kind: 'postmessage', domain: 'security' },
  { needle: 'window.addeventlistener("message"', kind: 'postmessage', domain: 'security' },
  { needle: '@app.route', kind: 'http-route', domain: 'security' },
  { needle: 'actix_web::', kind: 'http-route', domain: 'security' },
  { needle: 'axum::routing', kind: 'http-route', domain: 'security' },
]);

const SINK_TOKENS = Object.freeze([
  { needle: 'child_process', kind: 'process-exec', severity: 'high', domain: 'security' },
  { needle: 'execsync(', kind: 'shell-exec', severity: 'high', domain: 'security' },
  { needle: 'execfile(', kind: 'process-exec', severity: 'medium', domain: 'security' },
  { needle: 'execfilesync(', kind: 'process-exec', severity: 'medium', domain: 'security' },
  { needle: 'spawn(', kind: 'process-spawn', severity: 'medium', domain: 'security' },
  { needle: 'spawnsync(', kind: 'process-spawn', severity: 'medium', domain: 'security' },
  { needle: `${'shell'}: true`, kind: 'shell-true', severity: 'high', domain: 'security' },
  { needle: `${'shell'}:true`, kind: 'shell-true', severity: 'high', domain: 'security' },
  { needle: 'eval(', kind: 'code-eval', severity: 'critical', domain: 'security' },
  { needle: 'new function(', kind: 'code-eval', severity: 'high', domain: 'security' },
  { needle: 'dangerouslysetinnerhtml', kind: 'xss-sink', severity: 'high', domain: 'security' },
  { needle: '.innerhtml', kind: 'xss-sink', severity: 'high', domain: 'security' },
  { needle: 'rmsync(', kind: 'destructive-fs', severity: 'medium', domain: 'security' },
  { needle: 'unlinksync(', kind: 'destructive-fs', severity: 'medium', domain: 'security' },
  { needle: 'writefilesync(', kind: 'fs-write', severity: 'low', domain: 'security' },
  { needle: 'nodeintegration: true', kind: 'electron-nodeintegration', severity: 'critical', domain: 'security' },
  { needle: 'contextisolation: false', kind: 'electron-no-isolation', severity: 'critical', domain: 'security' },
  { needle: 'sandbox: false', kind: 'electron-no-sandbox', severity: 'high', domain: 'security' },
  { needle: 'rejectunauthorized: false', kind: 'tls-bypass', severity: 'critical', domain: 'security' },
  { needle: 'command::new(', kind: 'rust-process-exec', severity: 'medium', domain: 'security' },
  { needle: 'subprocess.popen', kind: 'py-process-exec', severity: 'high', domain: 'security' },
  { needle: 'os.system(', kind: 'py-shell-exec', severity: 'critical', domain: 'security' },
]);

const CRYPTO_TOKENS = Object.freeze([
  { needle: 'createcipher(', kind: 'deprecated-cipher', severity: 'high' },
  { needle: 'createcipheriv(', kind: 'symmetric-cipher', severity: 'low' },
  { needle: 'createhash(\'md5\'', kind: 'weak-hash-md5', severity: 'high' },
  { needle: 'createhash("md5"', kind: 'weak-hash-md5', severity: 'high' },
  { needle: 'createhash(\'sha1\'', kind: 'weak-hash-sha1', severity: 'medium' },
  { needle: 'createhash("sha1"', kind: 'weak-hash-sha1', severity: 'medium' },
  { needle: 'jsonwebtoken', kind: 'jwt-boundary', severity: 'medium' },
  { needle: 'crypto.subtle', kind: 'webcrypto', severity: 'low' },
  { needle: 'timingsafeequal', kind: 'constant-time-check', severity: 'low' },
  { needle: 'pbkdf2', kind: 'kdf', severity: 'low' },
  { needle: 'scrypt', kind: 'kdf', severity: 'low' },
  { needle: 'argon2', kind: 'kdf', severity: 'low' },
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

function sanitizeLineText(raw, maxLen = 220) {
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

function toSlug(raw, fallback = 'module') {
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
  if (!out || !slugOk(out)) return fallback;
  return out;
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function normalizeGraphRelPath(rawFile, resolvedCwd) {
  if (typeof rawFile !== 'string') return null;
  let s = rawFile.trim();
  if (!s || s.includes('\0')) return null;
  if (s.startsWith('v2:')) s = s.slice(3);
  for (const kindPrefix of ['file:', 'module:', 'symbol:', 'fn:', 'func:', 'class:', 'type:']) {
    if (s.startsWith(kindPrefix)) {
      s = s.slice(kindPrefix.length);
      break;
    }
  }
  const symbolSepIdx = s.indexOf('::');
  if (symbolSepIdx !== -1) s = s.slice(0, symbolSepIdx);
  if (!s) return null;
  if (s.includes('\\')) s = s.replace(/\\/g, '/');
  if (path.isAbsolute(s)) {
    if (!resolvedCwd) return null;
    const rel = path.relative(resolvedCwd, path.resolve(s)).split(path.sep).join('/');
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    s = rel;
  }
  while (s.startsWith('./')) s = s.slice(2);
  while (s.startsWith('/')) s = s.slice(1);
  return normalizePath(s);
}

/**
 * Determine whether `audit-plan --architecture auto` should promote a repository
 * from flat persona-sharded waves to the 3-Stage Graph-Guided Funnel.
 */
function shouldPromoteToFunnel({ totalBytes = 0, totalFiles = 0, shardCount = 0 } = {}, opts = {}) {
  const minBytes =
    Number.isFinite(Number(opts.minBytes)) && Number(opts.minBytes) > 0
      ? Number(opts.minBytes)
      : DEFAULT_AUTO_FUNNEL_MIN_BYTES;
  const minShards =
    Number.isInteger(opts.minShards) && opts.minShards > 0
      ? opts.minShards
      : DEFAULT_AUTO_FUNNEL_MIN_SHARDS;

  if (totalBytes >= minBytes) {
    return {
      architecture: 'funnel',
      promoted: true,
      reason: `Repository scanned size (${Math.round(totalBytes / 1024)} KiB across ${totalFiles} files) meets/exceeds auto-funnel threshold (${Math.round(minBytes / 1024)} KiB).`,
    };
  }
  if (shardCount >= minShards) {
    return {
      architecture: 'funnel',
      promoted: true,
      reason: `Shard count (${shardCount}) meets/exceeds auto-funnel threshold (${minShards} shards).`,
    };
  }
  return {
    architecture: 'flat',
    promoted: false,
    reason: `Repository (${Math.round(totalBytes / 1024)} KiB, ${shardCount} shards) is below auto-funnel threshold; fast flat path selected.`,
  };
}

/**
 * Strictly O(N) static import/require/use extractor for JS/TS, Python, Rust, and Go.
 * Returns normalized candidate relative import specifiers without any backtracking regex.
 */
function extractStaticImportSpecifiers(content, relPath) {
  const specs = [];
  if (typeof content !== 'string' || !content) return specs;
  const ext = path.posix.extname(relPath).toLowerCase();
  const lines = content.split('\n');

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

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line || line.length > 1024) continue;
    if (line.startsWith('//') || line.startsWith('#') || line.startsWith('*')) continue;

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
      // require('...')
      let pos = 0;
      while (pos < line.length) {
        const reqIdx = line.indexOf('require(', pos);
        if (reqIdx === -1) break;
        const spec = extractQuoted(line, reqIdx + 8);
        if (spec && spec.startsWith('.')) specs.push(spec);
        pos = reqIdx + 8;
      }
      // dynamic import('...')
      let dynPos = 0;
      while (dynPos < line.length) {
        const dynIdx = line.indexOf('import(', dynPos);
        if (dynIdx === -1) break;
        const prevCode = dynIdx > 0 ? line.charCodeAt(dynIdx - 1) : 32;
        const isIdentPrev =
          (prevCode >= 65 && prevCode <= 90) ||
          (prevCode >= 97 && prevCode <= 122) ||
          (prevCode >= 48 && prevCode <= 57) ||
          prevCode === 95 ||
          prevCode === 36;
        if (!isIdentPrev) {
          const spec = extractQuoted(line, dynIdx + 7);
          if (spec && spec.startsWith('.')) specs.push(spec);
        }
        dynPos = dynIdx + 7;
      }
      // import ... from '...' / export ... from '...' / }from '...'
      const fromIdx = line.indexOf(' from ');
      const braceFromIdx = fromIdx === -1 ? line.indexOf('}from ') : -1;
      if (fromIdx !== -1) {
        const spec = extractQuoted(line, fromIdx + 6);
        if (spec && spec.startsWith('.')) specs.push(spec);
      } else if (braceFromIdx !== -1) {
        const spec = extractQuoted(line, braceFromIdx + 6);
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

function resolveImportToRepoFile(fromRelPath, spec, fileSet) {
  if (!spec) return null;
  const fromDir = path.posix.dirname(fromRelPath);

  if (spec.startsWith('.')) {
    const base = path.posix.normalize(path.posix.join(fromDir === '.' ? '' : fromDir, spec));
    if (base.startsWith('..')) return null;
    if (fileSet.has(base)) return base;
    const exts = ['.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs', '.mts', '.cts', '.json'];
    for (const ext of exts) {
      if (fileSet.has(`${base}${ext}`)) return `${base}${ext}`;
    }
    // TypeScript NodeNext / Node16 ESM import extension remapping (`./foo.js` -> `./foo.ts`)
    const baseExt = path.posix.extname(base).toLowerCase();
    if (baseExt === '.js' || baseExt === '.jsx' || baseExt === '.mjs' || baseExt === '.cjs') {
      const stem = base.slice(0, -baseExt.length);
      const tsFallbacks =
        baseExt === '.mjs'
          ? ['.mts', '.ts']
          : baseExt === '.cjs'
            ? ['.cts', '.ts']
            : baseExt === '.jsx'
              ? ['.tsx', '.ts']
              : ['.ts', '.tsx'];
      for (const tsExt of tsFallbacks) {
        if (fileSet.has(`${stem}${tsExt}`)) return `${stem}${tsExt}`;
      }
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
    return null;
  }

  return null;
}

/**
 * Strictly O(N) line-by-line deterministic signal extractor (sources, sinks, crypto, domain hints).
 */
function scanStaticFileSignals(content, relPath) {
  const sources = [];
  const sinks = [];
  const cryptoHits = [];
  const lowerRel = relPath.toLowerCase();
  const baseName = path.posix.basename(lowerRel);
  const ext = path.posix.extname(lowerRel);

  const domains = new Set();
  if (UI_EXTENSIONS.has(ext) || lowerRel.includes('/components/') || lowerRel.includes('/ui/') || lowerRel.includes('/views/')) {
    domains.add('usability');
  }
  if (
    INFRA_FILENAMES.has(baseName) ||
    lowerRel.startsWith('.github/') ||
    lowerRel.includes('/ci/') ||
    lowerRel.includes('/deploy/') ||
    lowerRel.includes('/infra/') ||
    baseName === 'package.json' ||
    baseName === 'cargo.toml'
  ) {
    domains.add('scalability');
    domains.add('infra');
  }
  if (
    lowerRel.includes('auth') ||
    lowerRel.includes('security') ||
    lowerRel.includes('crypto') ||
    lowerRel.includes('preload') ||
    lowerRel.includes('ipc') ||
    lowerRel.includes('sandbox') ||
    lowerRel.includes('permission') ||
    lowerRel.includes('token')
  ) {
    domains.add('security');
  }

  if (typeof content !== 'string' || !content || DOC_EXTENSIONS.has(ext)) {
    if (domains.size === 0) domains.add(DOC_EXTENSIONS.has(ext) ? 'product' : 'scalability');
    return { sources, sinks, cryptoHits, domains: [...domains].sort(lexCompare) };
  }

  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (!rawLine || rawLine.length > 2048) continue;
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('#')) continue;
    const lower = trimmed.toLowerCase();
    const lineNum = i + 1;

    if (sources.length < MAX_SIGNALS_PER_FILE) {
      for (const tok of SOURCE_TOKENS) {
        if (lower.includes(tok.needle)) {
          sources.push({ file: relPath, line: lineNum, kind: tok.kind, domain: tok.domain });
          domains.add(tok.domain);
          break;
        }
      }
    }

    if (sinks.length < MAX_SIGNALS_PER_FILE) {
      for (const tok of SINK_TOKENS) {
        if (lower.includes(tok.needle)) {
          sinks.push({
            file: relPath,
            line: lineNum,
            kind: tok.kind,
            severity: tok.severity,
            domain: tok.domain,
          });
          domains.add(tok.domain);
          break;
        }
      }
    }

    if (cryptoHits.length < MAX_SIGNALS_PER_FILE) {
      for (const tok of CRYPTO_TOKENS) {
        if (lower.includes(tok.needle)) {
          cryptoHits.push({ file: relPath, line: lineNum, kind: tok.kind, severity: tok.severity });
          domains.add('security');
          domains.add('crypto');
          break;
        }
      }
    }
  }

  if (domains.size === 0) domains.add('scalability');
  return { sources, sinks, cryptoHits, domains: [...domains].sort(lexCompare) };
}

/**
 * Load `.crew/graph.json` (or fallback `.propellerhead-graph` / `rustygraphify-out`) for
 * community IDs, file-to-file edges, and fan-in metrics.
 */
function loadStage0Graph(resolvedCwd, explicitGraphPath = null) {
  let selectedPath = null;
  let source = null;

  if (typeof explicitGraphPath === 'string' && explicitGraphPath.trim()) {
    if (explicitGraphPath.includes('\0')) {
      throw new Error('Invalid --graph path: contains null byte');
    }
    const candidate = path.isAbsolute(explicitGraphPath)
      ? path.resolve(explicitGraphPath)
      : path.resolve(resolvedCwd, explicitGraphPath);
    assertNoAncestorSymlinks(candidate, 'graph file');
    const st = assertNotSymlinkIfExists(candidate, 'graph file');
    if (!st || !st.isFile()) {
      throw new Error(`Graph file not found: ${explicitGraphPath}`);
    }
    selectedPath = candidate;
    source = 'explicit-graph';
  } else {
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
    return {
      available: false,
      source: 'static-import-fallback',
      path: null,
      communityByFile: new Map(),
      edges: [],
      fanInByFile: new Map(),
    };
  }

  let rawText;
  try {
    rawText = readRegularFileBounded(selectedPath, MAX_GRAPH_BYTES, 'graph file');
  } catch (err) {
    if (!explicitGraphPath) {
      return {
        available: false,
        source: 'static-import-fallback',
        path: null,
        notice: `Skipped oversized/unreadable auto-discovered graph (${path.basename(selectedPath)}): ${err.message}`,
        communityByFile: new Map(),
        edges: [],
        fanInByFile: new Map(),
      };
    }
    throw err;
  }
  const parsed = JSON.parse(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid graph JSON: root must be a JSON object');
  }

  const nodesList = Array.isArray(parsed.nodes) ? parsed.nodes : [];
  const edgesList = Array.isArray(parsed.edges)
    ? parsed.edges
    : Array.isArray(parsed.links)
      ? parsed.links
      : [];

  const nodeToFile = new Map();
  const communityByFile = new Map();
  const fanInByFile = new Map();
  const inboundByFile = new Map();

  for (const node of nodesList) {
    if (typeof node === 'string') {
      const normStr = normalizeGraphRelPath(node, resolvedCwd);
      if (normStr) nodeToFile.set(node.trim(), normStr);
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
    const normFile =
      normalizeGraphRelPath(candidateFile, resolvedCwd) ||
      (rawId ? normalizeGraphRelPath(rawId, resolvedCwd) : null);
    if (!normFile) continue;
    if (rawId) nodeToFile.set(rawId, normFile);

    const rawCommunity =
      node.community !== undefined && node.community !== null
        ? String(node.community).trim()
        : node.cluster !== undefined && node.cluster !== null
          ? String(node.cluster).trim()
          : '';
    if (rawCommunity && !communityByFile.has(normFile)) {
      communityByFile.set(normFile, rawCommunity);
    }

    const rawFanIn = node.fan_in !== undefined ? node.fan_in : node.fanIn;
    if (Number.isInteger(rawFanIn) && rawFanIn >= 0) {
      fanInByFile.set(normFile, Math.max(fanInByFile.get(normFile) || 0, rawFanIn));
    }
  }

  const edgeDedup = new Set();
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
    if (!from || !to || from === to) continue;
    const key = `${from}\0${to}`;
    if (edgeDedup.has(key)) continue;
    edgeDedup.add(key);
    edges.push({ from, to, relation: rel || 'imports' });
    if (!inboundByFile.has(to)) inboundByFile.set(to, new Set());
    inboundByFile.get(to).add(from);
  }

  for (const [f, set] of inboundByFile.entries()) {
    fanInByFile.set(f, Math.max(fanInByFile.get(f) || 0, set.size));
  }

  const relGraphPath =
    path.relative(resolvedCwd, selectedPath).split(path.sep).join('/') || path.basename(selectedPath);

  return {
    available: true,
    source,
    path: relGraphPath,
    communityByFile,
    edges,
    fanInByFile,
  };
}

/**
 * Derive a natural architectural subsystem label from a repo-relative path
 * (used when graph communities are absent or degenerate).
 */
function deriveDirectorySubsystemKey(relPath) {
  const segs = relPath.split('/').filter(Boolean);
  if (segs.length <= 1) return 'root';
  const first = segs[0].toLowerCase();
  if (CONTAINER_DIRS.has(first) && segs.length >= 3) {
    return `${segs[0]}/${segs[1]}`;
  }
  return segs[0];
}

/**
 * Cluster scanned files into cohesive subsystems bounded by `maxSubsystemBytes`.
 */
function clusterSubsystems(enrichedFiles, graphData, maxSubsystemBytes) {
  const rawGroups = new Map();
  const communityValues = new Set();
  for (const f of enrichedFiles) {
    const c = graphData.communityByFile.get(f.relPath);
    if (c) communityValues.add(c);
  }
  // Use graph communities only when they cover >= 50% of files and partition into >= 2 clusters
  const graphCoveredCount = enrichedFiles.filter((f) => graphData.communityByFile.has(f.relPath)).length;
  const useCommunities =
    graphData.available &&
    communityValues.size >= 2 &&
    graphCoveredCount >= Math.ceil(enrichedFiles.length * 0.5);

  for (const f of enrichedFiles) {
    let key;
    if (useCommunities && graphData.communityByFile.has(f.relPath)) {
      const dirHint = deriveDirectorySubsystemKey(f.relPath);
      const comm = graphData.communityByFile.get(f.relPath);
      key = `c${comm}-${toSlug(dirHint, 'mod')}`;
    } else {
      key = deriveDirectorySubsystemKey(f.relPath);
    }
    if (!rawGroups.has(key)) rawGroups.set(key, []);
    rawGroups.get(key).push(f);
  }

  // Normalize keys and split any oversized subsystem into contiguous directory-ordered parts
  const subsystems = [];
  const usedIds = new Set();
  const allocId = (base) => {
    const slug = toSlug(base, 'subsys');
    if (!usedIds.has(slug)) {
      usedIds.add(slug);
      return slug;
    }
    let idx = 2;
    while (usedIds.has(`${slug}-${idx}`)) idx += 1;
    const unique = `${slug}-${idx}`;
    usedIds.add(unique);
    return unique;
  };

  const sortedGroupKeys = [...rawGroups.keys()].sort(lexCompare);
  for (const rawKey of sortedGroupKeys) {
    const files = rawGroups.get(rawKey).sort((a, b) => lexCompare(a.relPath, b.relPath));
    const totalGroupBytes = files.reduce((s, f) => s + f.bytes, 0);

    if (totalGroupBytes <= maxSubsystemBytes || files.length === 1) {
      subsystems.push({
        id: allocId(rawKey),
        label: rawKey,
        clusteringSource: useCommunities ? 'graph-community' : 'directory-boundary',
        files,
      });
      continue;
    }

    // Contiguous directory-order packing keeps sibling files in the same sub-cluster
    const parts = [];
    let current = [];
    let currentBytes = 0;
    for (const f of files) {
      if (current.length > 0 && currentBytes + f.bytes > maxSubsystemBytes) {
        parts.push(current);
        current = [];
        currentBytes = 0;
      }
      current.push(f);
      currentBytes += f.bytes;
    }
    if (current.length > 0) parts.push(current);

    for (let i = 0; i < parts.length; i += 1) {
      subsystems.push({
        id: allocId(`${rawKey}-p${i + 1}`),
        label: parts.length > 1 ? `${rawKey} (part ${i + 1}/${parts.length})` : rawKey,
        clusteringSource: useCommunities ? 'graph-community' : 'directory-boundary',
        files: parts[i],
      });
    }
  }

  return subsystems;
}

/**
 * BFS multi-hop Source -> Sink path finder over the file import/call graph.
 * Prioritizes cross-subsystem chains that isolated file shards cannot see.
 */
function findSourceToSinkChains(enrichedFiles, outgoingByFile, fileToSubsystem, maxDepth = MAX_CHAIN_DEPTH) {
  const fileMap = new Map(enrichedFiles.map((f) => [f.relPath, f]));
  // Prefer production source files over test/e2e/doc files as chain entry points
  const prodSources = enrichedFiles.filter((f) => f.sources.length > 0 && !isTestOrDocPath(f.relPath));
  const sourceFiles = prodSources.length > 0 ? prodSources : enrichedFiles.filter((f) => f.sources.length > 0);
  const sinkFileSet = new Set(
    enrichedFiles
      .filter((f) => f.sinks.length > 0 && !isTestOrDocPath(f.relPath))
      .map((f) => f.relPath)
  );
  const chains = [];
  const seenKey = new Set();

  for (const srcFile of sourceFiles) {
    if (chains.length >= MAX_CHAINS_RETURNED) break;
    const queue = [[srcFile.relPath]];
    const visited = new Set([srcFile.relPath]);

    while (queue.length > 0 && chains.length < MAX_CHAINS_RETURNED) {
      const pathArr = queue.shift();
      const tail = pathArr[pathArr.length - 1];

      if (pathArr.length >= 2 && sinkFileSet.has(tail)) {
        const subsystems = [];
        for (const p of pathArr) {
          const sid = fileToSubsystem.get(p);
          if (sid && !subsystems.includes(sid)) subsystems.push(sid);
        }
        const tailInfo = fileMap.get(tail);
        const topSink = tailInfo.sinks[0];
        const topSrc = srcFile.sources[0];
        const dedupKey = `${pathArr.join('->')}:${topSink.kind}`;
        if (!seenKey.has(dedupKey)) {
          seenKey.add(dedupKey);
          chains.push({
            id: `CHAIN-${String(chains.length + 1).padStart(3, '0')}`,
            crossSubsystem: subsystems.length >= 2,
            hopCount: pathArr.length - 1,
            subsystems,
            path: pathArr,
            source: { file: srcFile.relPath, line: topSrc.line, kind: topSrc.kind },
            sink: { file: tail, line: topSink.line, kind: topSink.kind, severity: topSink.severity },
          });
        }
      }

      if (pathArr.length > maxDepth) continue;
      const neighbors = outgoingByFile.get(tail);
      if (!neighbors) continue;
      for (const next of [...neighbors].sort(lexCompare)) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push([...pathArr, next]);
        }
      }
    }
  }

  const sevRank = { critical: 0, high: 1, medium: 2, low: 3 };
  chains.sort((a, b) => {
    if (a.crossSubsystem !== b.crossSubsystem) return a.crossSubsystem ? -1 : 1;
    const sr = (sevRank[a.sink.severity] ?? 9) - (sevRank[b.sink.severity] ?? 9);
    if (sr !== 0) return sr;
    return a.hopCount - b.hopCount || lexCompare(a.path.join('->'), b.path.join('->'));
  });

  // Re-index cleanly after priority sort
  return chains.slice(0, MAX_CHAINS_RETURNED).map((c, idx) => ({
    ...c,
    id: `CHAIN-${String(idx + 1).padStart(3, '0')}`,
  }));
}

/**
 * Stage 0: Deterministic full-repo sweep ($0 LLM cost).
 * Produces cohesive subsystems (each with a SHA-256 `treeHash`), cross-subsystem edges,
 * raw Source -> Sink multi-hop chains, and trust-boundary / crypto / hub tables.
 */
function runStage0Index(cwd, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
    throw new Error('Invalid cwd for funnel Stage 0 index');
  }
  const resolvedCwd = path.resolve(cwd);
  assertNoAncestorSymlinks(resolvedCwd, 'funnel audit cwd');

  const maxSubsystemKb =
    Number.isFinite(Number(opts.maxSubsystemKb)) && Number(opts.maxSubsystemKb) > 0
      ? Math.min(Number(opts.maxSubsystemKb), MAX_ALLOWED_SUBSYSTEM_KB)
      : DEFAULT_MAX_SUBSYSTEM_KB;
  const maxSubsystemBytes = Math.round(maxSubsystemKb * 1024);

  const scanTargets =
    Array.isArray(opts.target) && opts.target.length > 0
      ? opts.target
      : typeof opts.target === 'string' && opts.target.trim()
        ? opts.target.split(',').map((s) => s.trim()).filter(Boolean)
        : ['.'];
  const maxFiles =
    Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : DEFAULT_MAX_AUDIT_FILES;

  const scanResult = scanAuditTargetFiles(resolvedCwd, scanTargets, { maxFiles });
  const trustBoundaryList = loadTrustBoundaryFiles(resolvedCwd);
  const trustBoundarySet = new Set(trustBoundaryList);

  let graphBootstrap = null;
  if (!opts.graphPath && opts.autoBuildGraph !== false && opts.noGraphBuild !== true && scanResult.totalFiles > 0) {
    try {
      const { ensureRepoGraph } = require('./graph-owner');
      graphBootstrap = ensureRepoGraph({
        cwd: resolvedCwd,
        env: opts.env || process.env,
        autoBuild: true,
        refreshIfStaleGenerator: true,
      });
    } catch {
      graphBootstrap = null;
    }
  }

  const graphData = loadStage0Graph(resolvedCwd, opts.graphPath || null);
  const graphStatus = graphData.available ? 'present' : 'absent';
  const graphWarning = graphData.available
    ? null
    : (graphBootstrap && graphBootstrap.warning) ||
      'GRAPH-ABSENT: no reachability/sink analysis (static-import-fallback; install crew-graph or run `crew-flashmob graph build`)';

  const scannedFileSet = new Set(scanResult.files.map((f) => f.relPath));

  // Detect graph-reachable files outside scoped target paths (e.g., portability/compat shims)
  let unownedReachable = null;
  const isScopedTarget = !(scanTargets.length === 1 && (scanTargets[0] === '.' || scanTargets[0] === './'));
  if (graphData.available && isScopedTarget && graphData.edges.length > 0) {
    const fullAdj = new Map();
    for (const e of graphData.edges) {
      if (!e || !e.from || !e.to || e.from === e.to) continue;
      if (!fullAdj.has(e.from)) fullAdj.set(e.from, []);
      fullAdj.get(e.from).push(e.to);
    }
    const visited = new Set(scannedFileSet);
    const queue = [...scannedFileSet];
    const outsideSet = new Set();
    let head = 0;
    while (head < queue.length && outsideSet.size < 500) {
      const cur = queue[head++];
      const nexts = fullAdj.get(cur);
      if (!nexts) continue;
      for (const nxt of nexts) {
        if (visited.has(nxt)) continue;
        visited.add(nxt);
        outsideSet.add(nxt);
        queue.push(nxt);
      }
    }
    if (outsideSet.size > 0) {
      const outsideSorted = [...outsideSet].sort(lexCompare);
      const dirCounts = new Map();
      for (const rel of outsideSorted) {
        const seg = rel.includes('/') ? rel.split('/')[0] : '.';
        dirCounts.set(seg, (dirCounts.get(seg) || 0) + 1);
      }
      const topDirs = [...dirCounts.entries()]
        .sort((a, b) => b[1] - a[1] || lexCompare(a[0], b[0]))
        .slice(0, 6)
        .map(([dir, count]) => ({ dir, count }));
      unownedReachable = {
        count: outsideSorted.length,
        topDirs,
        sampleFiles: outsideSorted.slice(0, 8),
        warning: `UNOWNED_REACHABLE_FILES: ${outsideSorted.length} graph-reachable file(s) outside scoped target (${topDirs.map((d) => `${d.dir}:${d.count}`).join(', ')})`,
      };
    }
  }
  const outgoingByFile = new Map();
  const inboundByFile = new Map();

  const addEdge = (from, to) => {
    if (!from || !to || from === to) return;
    if (!scannedFileSet.has(from) || !scannedFileSet.has(to)) return;
    if (!outgoingByFile.has(from)) outgoingByFile.set(from, new Set());
    outgoingByFile.get(from).add(to);
    if (!inboundByFile.has(to)) inboundByFile.set(to, new Set());
    inboundByFile.get(to).add(from);
  };

  for (const e of graphData.edges) {
    addEdge(e.from, e.to);
  }

  const enrichedFiles = [];
  for (const f of scanResult.files) {
    const absPath = path.resolve(resolvedCwd, f.relPath);
    let content = '';
    let contentHash = sha256Hex(`${f.relPath}:${f.bytes}:${f.lines}`);
    try {
      const st = fs.lstatSync(absPath);
      if (st.isFile() && !st.isSymbolicLink() && st.size <= MAX_STATIC_SCAN_FILE_BYTES) {
        content = readRegularFileBounded(absPath, MAX_STATIC_SCAN_FILE_BYTES, 'stage0 source file', resolvedCwd);
        contentHash = sha256Hex(content);
      }
    } catch {
      // Keep metadata-based hash if file cannot be read within static limit
    }

    const signals = scanStaticFileSignals(content, f.relPath);
    const specs = extractStaticImportSpecifiers(content, f.relPath);
    for (const spec of specs) {
      const targetRel = resolveImportToRepoFile(f.relPath, spec, scannedFileSet);
      if (targetRel) addEdge(f.relPath, targetRel);
    }

    const edgeFanIn = inboundByFile.has(f.relPath) ? inboundByFile.get(f.relPath).size : 0;
    const fanIn = Math.max(edgeFanIn, graphData.fanInByFile.get(f.relPath) || 0);

    enrichedFiles.push({
      relPath: f.relPath,
      bytes: f.bytes,
      lines: f.lines,
      contentHash,
      trustBoundary: trustBoundarySet.has(f.relPath),
      fanIn,
      sources: signals.sources,
      sinks: signals.sinks,
      cryptoHits: signals.cryptoHits,
      domains: signals.domains,
    });
  }

  // Recompute fan-in after static import fallback edges were added
  for (const f of enrichedFiles) {
    const edgeFanIn = inboundByFile.has(f.relPath) ? inboundByFile.get(f.relPath).size : 0;
    f.fanIn = Math.max(f.fanIn, edgeFanIn);
  }

  const rawSubsystems = clusterSubsystems(enrichedFiles, graphData, maxSubsystemBytes);
  const fileToSubsystem = new Map();
  for (const sub of rawSubsystems) {
    for (const f of sub.files) {
      fileToSubsystem.set(f.relPath, sub.id);
    }
  }

  // Compute cross-subsystem dependency graph
  const crossEdgeMap = new Map();
  for (const [fromFile, targets] of outgoingByFile.entries()) {
    const fromSub = fileToSubsystem.get(fromFile);
    if (!fromSub) continue;
    for (const toFile of targets) {
      const toSub = fileToSubsystem.get(toFile);
      if (!toSub || toSub === fromSub) continue;
      const key = `${fromSub}->${toSub}`;
      if (!crossEdgeMap.has(key)) {
        crossEdgeMap.set(key, { from: fromSub, to: toSub, weight: 0, sampleEdges: [] });
      }
      const rec = crossEdgeMap.get(key);
      rec.weight += 1;
      if (rec.sampleEdges.length < 5) {
        rec.sampleEdges.push(`${fromFile} -> ${toFile}`);
      }
    }
  }
  const crossSubsystemEdges = [...crossEdgeMap.values()].sort(
    (a, b) => b.weight - a.weight || lexCompare(a.from, b.from) || lexCompare(a.to, b.to)
  );

  const outboundSubsBySub = new Map();
  const inboundSubsBySub = new Map();
  for (const e of crossSubsystemEdges) {
    if (!outboundSubsBySub.has(e.from)) outboundSubsBySub.set(e.from, []);
    outboundSubsBySub.get(e.from).push(e.to);
    if (!inboundSubsBySub.has(e.to)) inboundSubsBySub.set(e.to, []);
    inboundSubsBySub.get(e.to).push(e.from);
  }

  const sourceToSinkChains = findSourceToSinkChains(enrichedFiles, outgoingByFile, fileToSubsystem);

  const subsystems = rawSubsystems.map((sub) => {
    const sortedFiles = [...sub.files].sort((a, b) => lexCompare(a.relPath, b.relPath));
    const treeHashInput = sortedFiles.map((f) => `${f.relPath}\0${f.bytes}\0${f.contentHash}`).join('\n');
    const treeHash = sha256Hex(treeHashInput);
    const totalBytes = sortedFiles.reduce((s, f) => s + f.bytes, 0);
    const totalLines = sortedFiles.reduce((s, f) => s + f.lines, 0);
    const trustFiles = sortedFiles.filter((f) => f.trustBoundary).map((f) => f.relPath);
    const sources = sortedFiles.flatMap((f) => f.sources);
    const sinks = sortedFiles.flatMap((f) => f.sinks);
    const cryptoHits = sortedFiles.flatMap((f) => f.cryptoHits);
    const maxFanIn = sortedFiles.reduce((m, f) => Math.max(m, f.fanIn), 0);
    const domainSet = new Set(sortedFiles.flatMap((f) => f.domains));
    const outboundSubsystems = [...new Set(outboundSubsBySub.get(sub.id) || [])].sort(lexCompare);
    const inboundSubsystems = [...new Set(inboundSubsBySub.get(sub.id) || [])].sort(lexCompare);
    const crossEdgeDegree = outboundSubsystems.length + inboundSubsystems.length;

    const isTestOrFixture = sortedFiles.every((f) => isTestOrDocPath(f.relPath));

    const rawRiskScore =
      trustFiles.length * 40 +
      sinks.reduce((acc, s) => acc + (s.severity === 'critical' ? 25 : s.severity === 'high' ? 14 : 6), 0) +
      sources.length * 8 +
      cryptoHits.reduce((acc, c) => acc + (c.severity === 'high' ? 14 : 5), 0) +
      crossEdgeDegree * 5 +
      maxFanIn * 3;
    const riskScore = isTestOrFixture ? Math.round(rawRiskScore * 0.15) : rawRiskScore;

    return {
      id: sub.id,
      label: sub.label,
      clusteringSource: sub.clusteringSource,
      treeHash,
      fileCount: sortedFiles.length,
      totalBytes,
      totalLines,
      files: sortedFiles.map((f) => ({
        relPath: f.relPath,
        bytes: f.bytes,
        lines: f.lines,
        trustBoundary: f.trustBoundary,
        fanIn: f.fanIn,
      })),
      trustBoundaryFiles: trustFiles,
      sourceCount: sources.length,
      sinkCount: sinks.length,
      cryptoCount: cryptoHits.length,
      sources: sources.slice(0, 24),
      sinks: sinks.slice(0, 24),
      cryptoHits: cryptoHits.slice(0, 24),
      maxFanIn,
      domains: [...domainSet].sort(lexCompare),
      outboundSubsystems,
      inboundSubsystems,
      riskScore,
    };
  });

  // Order subsystems highest-risk first so Wave 1 always audits trust boundaries & sinks first
  subsystems.sort((a, b) => b.riskScore - a.riskScore || lexCompare(a.id, b.id));

  const topHubs = [...enrichedFiles]
    .filter((f) => f.fanIn > 0)
    .sort((a, b) => b.fanIn - a.fanIn || lexCompare(a.relPath, b.relPath))
    .slice(0, 25)
    .map((f) => ({
      relPath: f.relPath,
      subsystem: fileToSubsystem.get(f.relPath) || 'root',
      fanIn: f.fanIn,
      bytes: f.bytes,
      trustBoundary: f.trustBoundary,
    }));

  const directBypassSignals = {
    trustBoundaryFiles: trustBoundaryList.filter((p) => scannedFileSet.has(p)),
    sourceToSinkChains,
    criticalSinks: enrichedFiles
      .flatMap((f) => f.sinks.filter((s) => s.severity === 'critical' || s.severity === 'high'))
      .slice(0, 60),
    cryptoSignals: enrichedFiles
      .flatMap((f) => f.cryptoHits.map((c) => ({ ...c, subsystem: fileToSubsystem.get(f.relPath) || 'root' })))
      .slice(0, 60),
    topHubs,
  };

  return {
    schemaVersion: FUNNEL_SCHEMA_VERSION,
    stage: 'stage0-index',
    target: scanTargets,
    graphSource: graphData.source,
    graphStatus,
    ...(graphWarning ? { graphWarning } : {}),
    ...(graphBootstrap && graphBootstrap.rebuilt ? { graphBootstrapped: true } : {}),
    ...(unownedReachable ? { unownedReachable } : {}),
    graphPath: graphData.path,
    maxSubsystemKb,
    totalFiles: scanResult.totalFiles,
    totalBytes: scanResult.totalBytes,
    totalLines: scanResult.totalLines,
    hasWebUi: Boolean(scanResult.hasWebUi),
    truncated: Boolean(scanResult.truncated),
    subsystemCount: subsystems.length,
    subsystems,
    crossSubsystemEdges,
    directBypassSignals,
  };
}

function resolveAuditDir(cwd, auditName) {
  const safeName = toSlug(auditName || 'full-audit', 'full-audit');
  const resolvedCwd = path.resolve(cwd);
  const auditDir = path.join(resolvedCwd, '.crew', 'audit', safeName);
  assertNoAncestorSymlinks(auditDir, 'funnel audit directory', resolvedCwd);
  return { safeName, auditDir, dossiersPath: path.join(auditDir, 'dossiers', 'index.json') };
}

/**
 * Load cached Stage 1 Subsystem Dossiers from `.crew/audit/<name>/dossiers/index.json`.
 */
function loadDossierCache(cwd, auditName) {
  const { dossiersPath } = resolveAuditDir(cwd, auditName);
  const st = assertNotSymlinkIfExists(dossiersPath, 'dossier cache');
  if (!st || !st.isFile()) {
    return {
      schema: DOSSIER_CACHE_SCHEMA,
      auditName: toSlug(auditName || 'full-audit'),
      updatedAt: null,
      dossiers: {},
      coverageEntries: [],
      sourceBoards: [],
    };
  }
  const raw = readRegularFileBounded(dossiersPath, MAX_CACHE_BYTES, 'dossier cache', path.resolve(cwd));
  const parsed = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Invalid dossier cache JSON: root must be an object');
  }
  const dossiers = parsed.dossiers && typeof parsed.dossiers === 'object' && !Array.isArray(parsed.dossiers)
    ? parsed.dossiers
    : {};
  const coverageEntries = Array.isArray(parsed.coverageEntries) ? parsed.coverageEntries : [];
  const sourceBoards = Array.isArray(parsed.sourceBoards) ? parsed.sourceBoards : [];
  return {
    schema: parsed.schema || DOSSIER_CACHE_SCHEMA,
    auditName: parsed.auditName || toSlug(auditName || 'full-audit'),
    updatedAt: parsed.updatedAt || null,
    dossiers,
    coverageEntries,
    sourceBoards,
  };
}

/**
 * Atomically persist Stage 1 Subsystem Dossiers to `.crew/audit/<name>/dossiers/index.json`.
 */
function saveDossierCache(cwd, auditName, cacheObj) {
  const resolvedCwd = path.resolve(cwd);
  const { safeName, auditDir, dossiersPath } = resolveAuditDir(resolvedCwd, auditName);
  const dossiersDir = path.dirname(dossiersPath);
  fs.mkdirSync(dossiersDir, { recursive: true });
  assertNoAncestorSymlinks(dossiersPath, 'dossier cache', resolvedCwd);
  const payload = {
    schema: DOSSIER_CACHE_SCHEMA,
    auditName: safeName,
    updatedAt: new Date().toISOString(),
    dossiers: cacheObj && cacheObj.dossiers ? cacheObj.dossiers : {},
    coverageEntries: cacheObj && Array.isArray(cacheObj.coverageEntries) ? cacheObj.coverageEntries : [],
    sourceBoards: cacheObj && Array.isArray(cacheObj.sourceBoards) ? cacheObj.sourceBoards : [],
  };
  writeAtomicNoFollow(dossiersPath, `${JSON.stringify(payload, null, 2)}\n`, 'dossier cache', 0o600, auditDir);
  return {
    path: path.relative(resolvedCwd, dossiersPath).split(path.sep).join('/'),
    count: Object.keys(payload.dossiers).length,
  };
}

/**
 * Diff Stage 0 subsystems against the cached dossier store by exact SHA-256 `treeHash`.
 * Marks 1-hop graph neighbors of changed subsystems as `impactedSubsystems` for Stage 2.
 */
function diffDossierCache(stage0, cacheObj, { useCache = true } = {}) {
  const cachedMap = useCache && cacheObj && cacheObj.dossiers ? cacheObj.dossiers : {};
  const cacheHits = [];
  const cacheMisses = [];
  const neighborMap = new Map();

  for (const e of stage0.crossSubsystemEdges || []) {
    if (!neighborMap.has(e.from)) neighborMap.set(e.from, new Set());
    if (!neighborMap.has(e.to)) neighborMap.set(e.to, new Set());
    neighborMap.get(e.from).add(e.to);
    neighborMap.get(e.to).add(e.from);
  }

  for (const sub of stage0.subsystems || []) {
    const cached = cachedMap[sub.id];
    if (useCache && cached && typeof cached === 'object' && cached.treeHash === sub.treeHash) {
      cacheHits.push({ subsystemId: sub.id, treeHash: sub.treeHash, bytes: sub.totalBytes, fileCount: sub.fileCount });
    } else {
      cacheMisses.push(sub);
    }
  }

  const impactedSet = new Set(cacheMisses.map((s) => s.id));
  for (const miss of cacheMisses) {
    const neighbors = neighborMap.get(miss.id);
    if (neighbors) {
      for (const n of neighbors) impactedSet.add(n);
    }
  }

  const totalSubsystems = (stage0.subsystems || []).length;
  const cacheHitRatePct = totalSubsystems > 0 ? round2((cacheHits.length / totalSubsystems) * 100) : 0;
  const cachedBytes = cacheHits.reduce((s, h) => s + h.bytes, 0);
  const missBytes = cacheMisses.reduce((s, m) => s + m.totalBytes, 0);

  return {
    totalSubsystems,
    cacheHitCount: cacheHits.length,
    cacheMissCount: cacheMisses.length,
    cacheHitRatePct,
    cachedBytes,
    missBytes,
    cacheHits,
    cacheMisses,
    impactedSubsystems: [...impactedSet].sort(lexCompare),
  };
}

/**
 * Derive <= 32 directory-level `owns` prefixes compatible with `lib/flashmob.js` (`MAX_OWNS = 32`).
 */
function deriveSafeOwns(relPaths, fallback = ['src', 'lib', 'README.md']) {
  const cleaned = [];
  const seen = new Set();
  for (const p of relPaths) {
    const norm = normalizePath(p);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      cleaned.push(norm);
    }
  }
  if (cleaned.length === 0) return fallback;
  if (cleaned.length <= 32) return cleaned;

  const dirs = [];
  const seenDirs = new Set();
  for (const p of cleaned) {
    const d = path.posix.dirname(p);
    const entry = d === '.' ? p : d;
    if (normalizePath(entry) && !seenDirs.has(entry)) {
      seenDirs.add(entry);
      dirs.push(entry);
    }
  }
  if (dirs.length > 0 && dirs.length <= 32) return dirs;

  const top = [];
  const seenTop = new Set();
  for (const d of dirs) {
    const first = d.split('/')[0];
    if (first && normalizePath(first) && !seenTop.has(first)) {
      seenTop.add(first);
      top.push(first);
    }
  }
  return top.length > 0 && top.length <= 32 ? top : top.slice(0, 32).length > 0 ? top.slice(0, 32) : fallback;
}

/**
 * Stage 1 Planner: emit read-only Subsystem Reader waves (`<= 8` slices/wave)
 * ONLY for cache-miss subsystems, writing full untruncated target files on disk
 * when `writeArtifacts` is enabled.
 */
function planStage1SubsystemWaves(stage0, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env || process.env;
  const rawName = toSlug(opts.name || 'full-audit', 'full-audit');
  let host = typeof opts.host === 'string' && opts.host.trim() ? opts.host.trim().toLowerCase() : 'auto';
  if (host === 'auto') {
    const detected = detectRuntimeHarness(env, null);
    host = detected.host || 'claude';
  }

  const useCache = opts.useCache !== false;
  const cacheObj = opts.cacheObj || (opts.cwd ? loadDossierCache(opts.cwd, rawName) : { dossiers: {} });
  const cacheDiff = diffDossierCache(stage0, cacheObj, { useCache });
  const onlySubsystemsSet =
    opts.onlySubsystems instanceof Set
      ? opts.onlySubsystems
      : Array.isArray(opts.onlySubsystems)
        ? new Set(opts.onlySubsystems)
        : null;
  let targetCacheMisses;
  if (Array.isArray(opts.orderedSubsystems)) {
    const missById = new Map(cacheDiff.cacheMisses.map((sub) => [sub.id, sub]));
    const seenIds = new Set();
    targetCacheMisses = [];
    for (const item of opts.orderedSubsystems) {
      const id = item && typeof item === 'object' ? item.id : item;
      if (typeof id !== 'string' || seenIds.has(id)) continue;
      if (onlySubsystemsSet && !onlySubsystemsSet.has(id)) continue;
      const found = missById.get(id);
      if (found) {
        seenIds.add(id);
        targetCacheMisses.push(found);
      }
    }
  } else {
    targetCacheMisses = onlySubsystemsSet
      ? cacheDiff.cacheMisses.filter((sub) => onlySubsystemsSet.has(sub.id))
      : cacheDiff.cacheMisses;
  }
  const priorityTierBySub =
    opts.priorityTierBySubsystem instanceof Map
      ? opts.priorityTierBySubsystem
      : opts.priorityTierBySubsystem && typeof opts.priorityTierBySubsystem === 'object'
        ? new Map(Object.entries(opts.priorityTierBySubsystem))
        : null;
  const prChangedBySub =
    opts.prChangedFilesBySubsystem instanceof Map
      ? opts.prChangedFilesBySubsystem
      : opts.prChangedFilesBySubsystem && typeof opts.prChangedFilesBySubsystem === 'object'
        ? new Map(Object.entries(opts.prChangedFilesBySubsystem))
        : null;

  const writeArtifacts = Boolean(opts.writeArtifacts && opts.cwd);
  let shardFilesWritten = [];
  let shardsDirAbs = null;
  let resolvedCwd = null;
  if (writeArtifacts) {
    resolvedCwd = path.resolve(opts.cwd);
    const { auditDir } = resolveAuditDir(resolvedCwd, rawName);
    shardsDirAbs = path.join(auditDir, 'shards');
    fs.mkdirSync(shardsDirAbs, { recursive: true });
    assertNoAncestorSymlinks(shardsDirAbs, 'funnel shards directory', resolvedCwd);
  }

  const sliceMetaByHandle = new Map();
  const allSlices = targetCacheMisses.map((sub, idx) => {
    const handle = toSlug(`subsys-${idx + 1}-${sub.id}`, `subsys-${idx + 1}`);
    const relPaths = sub.files.map((f) => f.relPath);
    let shardListRelPath = null;
    if (writeArtifacts && shardsDirAbs) {
      const targetFile = path.join(shardsDirAbs, `${handle}.txt`);
      const fileLines = [
        `# CrewFlashMob Stage 1 Subsystem Target Manifest`,
        `# subsystem=${sub.id} treeHash=${sub.treeHash} files=${sub.fileCount} bytes=${sub.totalBytes}`,
        ...sub.files.map(
          (f) =>
            `${f.relPath}  # lines=1-${Number.isInteger(f.lines) && f.lines > 0 ? f.lines : 1}${f.trustBoundary ? ' TRUST_BOUNDARY' : ''}`
        ),
        '',
      ].join('\n');
      writeAtomicNoFollow(targetFile, fileLines, 'funnel shard manifest', 0o600, shardsDirAbs);
      shardListRelPath = path.relative(resolvedCwd, targetFile).split(path.sep).join('/');
      shardFilesWritten.push(shardListRelPath);
    }

    sliceMetaByHandle.set(handle, {
      subsystem: sub,
      shardListRelPath,
    });

    return {
      id: handle,
      lane: 'decompose', // PropellerHead read-only structural mapper
      summary: `Stage 1 Subsystem Reader for ${sub.id} (${sub.fileCount} files, ${Math.round(sub.totalBytes / 1024)} KiB): produce structured DOSSIER, EDGE_ASSUMPTION, ANOMALY, and COVERAGE lines`,
      owns: deriveSafeOwns(relPaths),
      writes: false,
      doneWhen: `Read all files in subsystem ${sub.id} and post DOSSIER, EDGE_ASSUMPTION, ANOMALY, and COVERAGE lines to board.md`,
    };
  });

  const cutlineGated = Boolean(opts.cutlineGated || opts.includeRainmaker);
  const coordinatorPersonas = cutlineGated ? ['flashmob', 'rainmaker'] : ['flashmob'];
  const stage0HasWebUi =
    typeof opts.hasWebUi === 'boolean'
      ? opts.hasWebUi
      : typeof stage0.hasWebUi === 'boolean'
        ? stage0.hasWebUi
        : detectHasWebUi((stage0.subsystems || []).flatMap((s) => s.files || []));

  const neededSkills = allSlices.length > 0 ? collectFlashmobRequestSkills({ slices: allSlices }) : [];
  const neededPersonas = [
    ...new Set([
      ...coordinatorPersonas,
      ...(allSlices.length > 0 ? collectFlashmobRequestPersonas({ slices: allSlices }) : []),
    ]),
  ];
  const skillPaths =
    opts.skillPaths && typeof opts.skillPaths === 'object'
      ? opts.skillPaths
      : neededSkills.length > 0
        ? resolvePersonaSkillPaths(env, host, neededSkills)
        : {};
  const pluginDirs =
    opts.pluginDirs && typeof opts.pluginDirs === 'object'
      ? opts.pluginDirs
      : resolvePersonaPluginDirs(env, host, neededPersonas);

  const lookupResolvedPluginDirs = (personaList) => {
    const out = [];
    const seen = new Set();
    for (const p of personaList) {
      const keys = p === 'flashmob' ? ['flashmob', 'crew-flashmob'] : [p];
      for (const k of keys) {
        const val = pluginDirs instanceof Map ? pluginDirs.get(k) : pluginDirs && pluginDirs[k];
        if (typeof val === 'string' && val.trim() && !seen.has(val.trim())) {
          seen.add(val.trim());
          out.push(val.trim());
          break;
        }
      }
    }
    return out;
  };

  const userStyleResolver = createUserStyleResolver(env);
  const stage1CodexPolicyOpts =
    host === 'codex' || opts.includeExecutionPolicy
      ? {
          includeExecutionPolicy: true,
          effectiveConfig:
            opts.effectiveConfig ||
            (host === 'codex'
              ? resolveEffectiveCodexConfig({ env, cwd: opts.cwd || null })
              : null),
          hostCapabilities:
            opts.hostCapabilities ||
            (host === 'codex'
              ? discoverHostCapabilities({ host: 'codex', env, cwd: opts.cwd || null })
              : null),
        }
      : {};
  const waves = [];
  for (let offset = 0; offset < allSlices.length; offset += MAX_WAVE_SLICES) {
    const waveIndex = waves.length + 1;
    const waveSlices = allSlices.slice(offset, offset + MAX_WAVE_SLICES);
    const waveName = `${rawName}-s1-w${waveIndex}`;
    const plan = planFlashmob(
      { name: waveName, host, slices: waveSlices },
      {
        skillPaths,
        pluginDirs,
        coordinatorPersonas,
        hasWebUi: stage0HasWebUi,
        userStyleResolver,
        ...stage1CodexPolicyOpts,
      }
    );

    // Enrich worker briefs with full subsystem contract & untruncated shard path
    for (const member of plan.members) {
      if (!member) continue;
      if (member.kind !== 'worker') {
        member.brief = `${String(member.brief || '').trimEnd()}\nBoard hygiene rule: ${FUNNEL_BOARD_HYGIENE_DIRECTIVE}\n`;
        continue;
      }
      const meta = sliceMetaByHandle.get(member.handle);
      if (!meta) continue;
      const sub = meta.subsystem;
      const preview = sub.files.slice(0, 30).map((f) => f.relPath).join(', ');
      const extraCount = Math.max(0, sub.files.length - 30);
      const prSubFiles = prChangedBySub ? prChangedBySub.get(sub.id) || [] : [];
      const priorityTier = priorityTierBySub ? priorityTierBySub.get(sub.id) || null : null;
      const priorityTierLine =
        priorityTier === 'mutated'
          ? `PR Priority Tier: P0-DIFF-MUTATED (read changed PR files first, then complete remaining files in subsystem ${sub.id} for 100% COVERAGE)`
          : priorityTier === 'neighbor'
            ? `PR Priority Tier: P1-DIFF-NEIGHBOR (1-hop graph/chain neighbor of PR diff; verify boundary contracts with mutated subsystems & post full COVERAGE)`
            : priorityTier === 'baseline'
              ? `PR Priority Tier: P2-COLD-BASELINE-SWEEP (cold baseline subsystem; establish full treeHash DOSSIER, ANOMALY, and COVERAGE so zero repo shards are dropped)`
              : null;
      const subBudget = computeWorkAnchoredTurnBudget({
        role: 'audit',
        bytes: sub.totalBytes,
        fileCount: sub.fileCount,
        totalJobBytes: stage0.totalBytes,
        totalJobFiles: stage0.totalFiles,
        files: sub.files,
        hasTrustBoundary: Array.isArray(sub.trustBoundaryFiles) && sub.trustBoundaryFiles.length > 0,
        explicitMaxTurns:
          Number.isInteger(opts.maxTurns) && opts.maxTurns >= 10 && opts.maxTurns <= DEFAULT_AGENT_TURN_LIMITS.hardMax
            ? opts.maxTurns
            : null,
      });
      member.recommendedMaxTurns = subBudget.recommendedMaxTurns;
      member.workTier = subBudget.tier;
      const extraLines = [
        `Stage 1 Subsystem: ${sub.id} (label=${sub.label}, treeHash=${sub.treeHash.slice(0, 12)}, files=${sub.fileCount}, bytes=${sub.totalBytes}, riskScore=${sub.riskScore})`,
        ...(priorityTierLine ? [priorityTierLine] : []),
        ...(prSubFiles.length > 0
          ? [`PR mutated files in subsystem (${prSubFiles.length}): ${prSubFiles.join(', ')}`]
          : []),
        meta.shardListRelPath
          ? `Full untruncated file manifest on disk: ${meta.shardListRelPath}`
          : `Assigned subsystem files (${sub.files.length}): ${preview}${extraCount > 0 ? ` (+${extraCount} more)` : ''}`,
        `Trust-boundary files in subsystem: ${sub.trustBoundaryFiles.length > 0 ? sub.trustBoundaryFiles.join(', ') : 'none'}`,
        `Static Stage 0 hints: sources=${sub.sourceCount}, sinks=${sub.sinkCount}, crypto=${sub.cryptoCount}, outbound=${sub.outboundSubsystems.join(',') || 'none'}, inbound=${sub.inboundSubsystems.join(',') || 'none'}`,
        `Board hygiene rule: ${FUNNEL_BOARD_HYGIENE_DIRECTIVE}`,
        `Dossier format: ${DOSSIER_FORMAT_TEMPLATE}`,
        `Edge assumption format: ${EDGE_ASSUMPTION_FORMAT_TEMPLATE}`,
        `Anomaly format: ${ANOMALY_FORMAT_TEMPLATE}`,
        `Coverage format: ${COVERAGE_FORMAT_TEMPLATE}`,
        `Turn budget: recommendedMaxTurns=${member.recommendedMaxTurns} (${subBudget.rationale}; if you hit or approach the turn limit before finishing, post: ${TURN_CAP_HIT_FORMAT_TEMPLATE})`,
      ];
      member.subsystemId = sub.id;
      if (priorityTier) member.priorityTier = priorityTier;
      member.treeHash = sub.treeHash;
      member.shardListPath = meta.shardListRelPath;
      const stage1BaseBrief = String(member.brief || '')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('Turn budget: recommendedMaxTurns='))
        .join('\n')
        .trimEnd();
      member.brief = `${stage1BaseBrief}\n${extraLines.join('\n')}\n`;
    }

    const roster = `Roster:${plan.members.map((m) => ` @${m.handle} ${m.role}`).join('')}`;
    let seededBoard = appendBoardPost('', waveName, 1, 'coordinator', 'all', roster);
    let postNum = 2;
    for (const member of plan.members) {
      if (!member || member.kind === 'monitor') continue;
      seededBoard = appendBoardPost(seededBoard, waveName, postNum, 'coordinator', member.handle, member.brief);
      postNum += 1;
    }
    plan.board = seededBoard;

    const monitor = plan.members.find((m) => m && m.kind === 'monitor');
    const waveBoardPath = plan.boardPath || `.crew/flashmob/${waveName}/board.md`;
    const waveMembers = plan.members.filter((m) => m && m.kind !== 'monitor');
    for (const m of waveMembers) {
      m.assignmentId = buildAssignmentId({
        assignmentId: m.assignmentId || null,
        auditId: rawName,
        planRevision: 'r1',
        stage: 1,
        wave: waveIndex,
        flashmob: waveName,
        boardPath: waveBoardPath,
        handle: m.handle,
        kind: m.kind,
      });
    }
    const waveMaxTurns = waveMembers.reduce(
      (m, item) => Math.max(m, Number(item.recommendedMaxTurns || DEFAULT_AGENT_TURN_LIMITS.audit)),
      DEFAULT_AGENT_TURN_LIMITS.audit
    );
    const waveSubIds = waveSlices.map((s) => sliceMetaByHandle.get(s.id).subsystem.id);
    waves.push({
      stage: 1,
      wave: waveIndex,
      flashmob: waveName,
      boardPath: waveBoardPath,
      sliceCount: waveSlices.length,
      recommendedMaxTurns: waveMaxTurns,
      subsystems: waveSubIds,
      ...(priorityTierBySub
        ? {
            prioritySubsystems: waveSubIds.filter((id) => {
              const t = priorityTierBySub.get(id);
              return t === 'mutated' || t === 'neighbor';
            }),
            baselineSubsystems: waveSubIds.filter((id) => priorityTierBySub.get(id) === 'baseline'),
          }
        : {}),
      members: waveMembers,
      ...(plan.dispatchSchedule ? { dispatchSchedule: plan.dispatchSchedule } : {}),
      activePersonas: [...plan.activePersonas],
      pluginDirs: [...plan.pluginDirs],
      coordinatorActivePersonas: monitor ? [...monitor.activePersonas] : [...coordinatorPersonas],
      coordinatorPluginDirs: monitor ? [...monitor.pluginDirs] : lookupResolvedPluginDirs(coordinatorPersonas),
      plan,
    });
  }

  const briefFilesWritten =
    opts.writeArtifacts && opts.cwd
      ? persistFunnelWaveArtifacts(path.resolve(opts.cwd), rawName, 'stage1', waves, env)
      : [];

  const stage1ActivePersonas =
    waves.length > 0
      ? [...new Set(waves.flatMap((w) => w.activePersonas || []))]
      : [...coordinatorPersonas];
  const stage1PluginDirs =
    waves.length > 0
      ? [...new Set(waves.flatMap((w) => w.pluginDirs || []))]
      : lookupResolvedPluginDirs(stage1ActivePersonas);
  const stage1CoordinatorPluginDirs = lookupResolvedPluginDirs(coordinatorPersonas);

  return {
    schemaVersion: FUNNEL_SCHEMA_VERSION,
    stage: 'stage1-subsystems',
    name: rawName,
    host,
    hasWebUi: stage0HasWebUi,
    coordinatorActivePersonas: [...coordinatorPersonas],
    coordinatorPluginDirs: stage1CoordinatorPluginDirs,
    activePersonas: stage1ActivePersonas,
    pluginDirs: stage1PluginDirs,
    cacheSummary: {
      totalSubsystems: cacheDiff.totalSubsystems,
      cacheHitCount: cacheDiff.cacheHitCount,
      cacheMissCount: cacheDiff.cacheMissCount,
      cacheHitRatePct: cacheDiff.cacheHitRatePct,
      cachedBytes: cacheDiff.cachedBytes,
      missBytes: cacheDiff.missBytes,
      impactedSubsystems: cacheDiff.impactedSubsystems,
    },
    totalSlices: allSlices.length,
    waveCount: waves.length,
    shardFilesWritten,
    briefFilesWritten,
    boardPaths: waves.map((w) => w.boardPath),
    waves,
  };
}

/**
 * Atomically persist per-wave `.crew/flashmob/<waveName>/plan.json` and per-worker
 * `.crew/audit/<name>/<stageDirName>/briefs/<wave-flashmob>/<handle>.txt` (`0o600`, symlink-safe,
 * scrubbed of local workstation home-directory paths) so coordinators can pass
 * compact `briefPath` / `planPath` pointers without leaking host paths or triggering
 * `.md` audit report scanners on prompt templates.
 */
function persistFunnelWaveArtifacts(resolvedCwd, auditName, stageDirName, waves, env = process.env) {
  const { auditDir } = resolveAuditDir(resolvedCwd, auditName);
  const briefsDir = path.join(auditDir, stageDirName, 'briefs');
  fs.mkdirSync(briefsDir, { recursive: true });
  assertNoAncestorSymlinks(briefsDir, `${stageDirName} briefs directory`, resolvedCwd);

  const flashmobRoot = path.join(resolvedCwd, '.crew', 'flashmob');
  fs.mkdirSync(flashmobRoot, { recursive: true });
  assertNoAncestorSymlinks(flashmobRoot, 'flashmob root directory', resolvedCwd);

  const briefRelPaths = [];
  for (let wIdx = 0; wIdx < (waves || []).length; wIdx += 1) {
    const wave = waves[wIdx];
    if (!wave || !wave.plan) continue;
    const waveDir = path.join(flashmobRoot, wave.flashmob);
    fs.mkdirSync(waveDir, { recursive: true });
    assertNoAncestorSymlinks(waveDir, 'wave plan directory', resolvedCwd);

    // Scope brief filenames by wave slug so reused verifier handles across waves
    // NEVER overwrite earlier waves' saved briefs on disk.
    const rawWaveSlug = String(wave.flashmob || `w${wave.wave ?? wIdx + 1}`)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-');
    const waveBriefsDir = path.join(briefsDir, rawWaveSlug);
    fs.mkdirSync(waveBriefsDir, { recursive: true });
    assertNoAncestorSymlinks(waveBriefsDir, `${stageDirName} wave briefs directory`, briefsDir);

    for (const member of wave.plan.members || []) {
      if (!member || member.kind === 'monitor') continue;
      const briefFile = path.join(waveBriefsDir, `${member.handle}.txt`);
      const safeBrief = redactGovernanceText(`${String(member.brief || '').trimEnd()}\n`, {
        cwd: resolvedCwd,
        env,
      });
      member.brief = safeBrief;
      writeAtomicNoFollow(
        briefFile,
        safeBrief,
        `${stageDirName} brief`,
        0o600,
        waveBriefsDir
      );
      const briefRel = path.relative(resolvedCwd, briefFile).split(path.sep).join('/');
      member.briefPath = briefRel;
      briefRelPaths.push(briefRel);
    }
    if (typeof wave.plan.board === 'string' && wave.plan.board) {
      wave.plan.board = redactBoardText(wave.plan.board, { cwd: resolvedCwd, env });
    }

    const sanitizedOnDiskPlan = redactGovernancePlanPaths(
      {
        name: wave.plan.name,
        host: wave.plan.host,
        coordinatorDoesTheWork: wave.plan.coordinatorDoesTheWork,
        separateWorkingCopies: wave.plan.separateWorkingCopies,
        gitTrailer: wave.plan.gitTrailer,
        activePersonas: wave.plan.activePersonas,
        ...(wave.plan.dispatchSchedule ? { dispatchSchedule: wave.plan.dispatchSchedule } : {}),
        members: (wave.plan.members || []).map((m) => ({
          ...(m.assignmentId ? { assignmentId: m.assignmentId } : {}),
          handle: m.handle,
          kind: m.kind,
          personaId: m.personaId,
          displayName: m.displayName,
          role: m.role,
          ephemeral: m.ephemeral,
          skill: m.skill,
          basisPersona: m.basisPersona,
          writes: m.writes,
          writesForcedOff: m.writesForcedOff,
          spawn: m.spawn,
          owns: m.owns,
          mustNotTouch: m.mustNotTouch,
          doneWhen: m.doneWhen,
          checks: m.checks,
          activePersonas: m.activePersonas,
          ...(m.executionPolicy ? { executionPolicy: m.executionPolicy } : {}),
          ...(Number.isInteger(m.recommendedMaxTurns) ? { recommendedMaxTurns: m.recommendedMaxTurns } : {}),
          ...(m.briefPath ? { briefPath: m.briefPath } : {}),
        })),
      },
      { cwd: resolvedCwd, env }
    );
    const planFile = path.join(waveDir, 'plan.json');
    writeAtomicNoFollow(
      planFile,
      `${JSON.stringify(sanitizedOnDiskPlan, null, 2)}\n`,
      `${stageDirName} wave plan`,
      0o600,
      waveDir
    );
    wave.planPath = path.relative(resolvedCwd, planFile).split(path.sep).join('/');
  }

  return briefRelPaths;
}

function parsePipeKeyValues(line, prefix) {
  const trimmed = String(line || '').trim();
  if (!trimmed.toUpperCase().startsWith(prefix)) return null;
  const pipeIdx = trimmed.indexOf('|');
  if (pipeIdx === -1) return null;
  const rest = trimmed.slice(pipeIdx + 1);
  const parts = rest.split('|');
  const fields = {};
  for (const part of parts) {
    const seg = part.trim();
    if (!seg) continue;
    const eqIdx = seg.indexOf('=');
    if (eqIdx === -1) continue;
    const key = seg.slice(0, eqIdx).trim().toLowerCase();
    const val = seg.slice(eqIdx + 1).trim();
    if (key && val) fields[key] = val;
  }
  return fields;
}

function resolveStage0SubsystemId(rawSubId, postFrom, postCov, stage0ById, stage0ByLabel, fileToSubId) {
  const candidates = [];
  if (typeof rawSubId === 'string' && rawSubId.trim()) {
    const slug = toSlug(rawSubId, rawSubId.trim().toLowerCase());
    candidates.push(slug);
    const stripped = slug.replace(/^subsys-\d+-/, '');
    if (stripped && stripped !== slug) candidates.push(stripped);
  }
  if (typeof postFrom === 'string' && postFrom.trim()) {
    const fromSlug = toSlug(postFrom, postFrom.trim().toLowerCase());
    const fromStripped = fromSlug.replace(/^subsys-\d+-/, '');
    if (fromStripped && fromStripped !== fromSlug) candidates.push(fromStripped);
  }
  for (const cand of candidates) {
    if (stage0ById.has(cand)) return cand;
    if (stage0ByLabel.has(cand)) return stage0ByLabel.get(cand);
  }
  if (Array.isArray(postCov) && postCov.length > 0 && fileToSubId.size > 0) {
    const hits = new Set();
    for (const c of postCov) {
      const subId = c && c.file ? fileToSubId.get(c.file) : null;
      if (subId) hits.add(subId);
    }
    if (hits.size === 1) {
      return [...hits][0];
    }
  }
  return candidates[0] || null;
}

function serializeCoverageEntry(c) {
  const start = Number.isInteger(c.lineStart)
    ? c.lineStart
    : Number.isInteger(c.startLine)
      ? c.startLine
      : null;
  const end = Number.isInteger(c.lineEnd)
    ? c.lineEnd
    : Number.isInteger(c.endLine)
      ? c.endLine
      : null;
  return {
    file: c.file,
    lines: c.lines || (start && end ? `${start}-${end}` : 'all'),
    lineStart: start,
    lineEnd: end,
    mode: c.mode || 'full',
    reason: c.reason || '',
    agent: c.agent || c.handle || null,
  };
}

function formatCoverageLineFromEntry(c, fallbackReason = '') {
  const linesSpec =
    c.lines && String(c.lines).trim()
      ? String(c.lines).trim()
      : Number.isInteger(c.lineStart) && Number.isInteger(c.lineEnd)
        ? `${c.lineStart}-${c.lineEnd}`
        : 'all';
  const mode = c.mode || 'full';
  const reason = sanitizeLineText(c.reason || fallbackReason || '', 120);
  return reason
    ? `COVERAGE | file=${c.file} | lines=${linesSpec} | mode=${mode} | reason=${reason}`
    : `COVERAGE | file=${c.file} | lines=${linesSpec} | mode=${mode}`;
}

/**
 * Parse Stage 1 board(s) into structured Subsystem Dossiers, Edge Assumptions,
 * Anomalies, and Coverage entries (strictly O(N)).
 */
function parseDossiersFromBoards(boardPaths, opts = {}) {
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const stage0Subs = (opts.stage0 && opts.stage0.subsystems) || [];
  const stage0ById = new Map(stage0Subs.map((s) => [s.id, s]));
  const stage0ByLabel = new Map();
  const fileToSubId = new Map();
  for (const s of stage0Subs) {
    if (s.label) {
      const labelSlug = toSlug(s.label, '');
      if (labelSlug && !stage0ByLabel.has(labelSlug)) stage0ByLabel.set(labelSlug, s.id);
    }
    for (const f of s.files || []) {
      if (f && f.relPath) fileToSubId.set(f.relPath, s.id);
    }
  }
  const dossiers = {};
  const allEdgeAssumptions = [];
  const allAnomalies = [];
  const allCoverage = [];
  const sourceBoards = [];

  for (const rawBoard of boardPaths || []) {
    const abs = path.isAbsolute(rawBoard) ? path.resolve(rawBoard) : path.resolve(cwd, rawBoard);
    assertNoAncestorSymlinks(abs, 'stage1 board');
    const text = readRegularFileBounded(abs, 4 * 1024 * 1024, 'stage1 board');
    const relBoard = path.relative(cwd, abs).split(path.sep).join('/');
    if (relBoard && !relBoard.startsWith('..') && !path.isAbsolute(relBoard)) {
      sourceBoards.push(relBoard);
    }
    const parsed = parseBoard(text);

    for (const post of parsed.posts) {
      const senderHandle = String(post.from || '').trim().toLowerCase();
      if (!senderHandle || senderHandle === 'coordinator' || senderHandle === 'monitor') continue;
      const postCov = parseCoverageEntries(String(post.body || ''), {
        handle: senderHandle,
        agent: senderHandle,
        board: parsed.flashmob,
        postNumber: post.number,
        cwd,
      }).map(serializeCoverageEntry);
      allCoverage.push(...postCov);

      const postSubsystems = [];
      let currentSubsys = null;
      const postAssumptions = [];
      const postAnomalies = [];
      const postLines = String(post.body || '').split('\n');

      for (const rawLine of postLines) {
        const line = rawLine.trim();
        if (!line) continue;
        const upper = line.toUpperCase();

        if (upper.startsWith('DOSSIER')) {
          const fields = parsePipeKeyValues(line, 'DOSSIER');
          if (fields && fields.subsystem) {
            const sid = resolveStage0SubsystemId(
              fields.subsystem,
              senderHandle,
              postCov,
              stage0ById,
              stage0ByLabel,
              fileToSubId
            );
            if (!sid) continue;
            currentSubsys = sid;
            if (!postSubsystems.includes(sid)) postSubsystems.push(sid);
            const stage0Sub = stage0ById.get(sid) || null;
            if (!dossiers[sid]) {
              dossiers[sid] = {
                subsystem: sid,
                treeHash: stage0Sub ? stage0Sub.treeHash : fields.treehash || null,
                fileCount: stage0Sub ? stage0Sub.fileCount : 0,
                totalBytes: stage0Sub ? stage0Sub.totalBytes : 0,
                summary: sanitizeLineText(fields.summary || '', 300),
                contracts: sanitizeLineText(fields.contracts || '', 260),
                invariants: sanitizeLineText(fields.invariants || '', 260),
                assumptions: [],
                anomalies: [],
                coverageEntries: [],
                authorHandle: post.from,
                board: parsed.flashmob,
              };
            } else {
              if (fields.summary) dossiers[sid].summary = sanitizeLineText(fields.summary, 300);
              if (fields.contracts) dossiers[sid].contracts = sanitizeLineText(fields.contracts, 260);
              if (fields.invariants) dossiers[sid].invariants = sanitizeLineText(fields.invariants, 260);
            }
          }
        } else if (upper.startsWith('EDGE_ASSUMPTION')) {
          const fields = parsePipeKeyValues(line, 'EDGE_ASSUMPTION');
          if (fields && fields.from && fields.to && fields.assumption) {
            const rec = {
              from: toSlug(fields.from, fields.from.toLowerCase()),
              to: toSlug(fields.to, fields.to.toLowerCase()),
              assumption: sanitizeLineText(fields.assumption, 240),
              location: sanitizeLineText(fields.location || '', 160),
              authorHandle: post.from,
            };
            postAssumptions.push(rec);
            allEdgeAssumptions.push(rec);
          }
        } else if (upper.startsWith('ANOMALY')) {
          const fields = parsePipeKeyValues(line, 'ANOMALY');
          if (fields && fields.summary) {
            const rec = {
              domain: sanitizeLineText((fields.domain || 'scalability').toLowerCase(), 32),
              severity: sanitizeLineText((fields.severity || 'medium').toLowerCase(), 16),
              location: sanitizeLineText(fields.location || 'repository', 200),
              summary: sanitizeLineText(fields.summary, 240),
              authorHandle: post.from,
            };
            postAnomalies.push(rec);
            allAnomalies.push(rec);
          }
        }
      }

      if (postSubsystems.length === 1 && dossiers[postSubsystems[0]]) {
        const sid = postSubsystems[0];
        dossiers[sid].assumptions.push(...postAssumptions);
        dossiers[sid].anomalies.push(...postAnomalies);
        dossiers[sid].coverageEntries.push(...postCov);
      } else if (postSubsystems.length > 1) {
        if (currentSubsys && dossiers[currentSubsys]) {
          dossiers[currentSubsys].assumptions.push(...postAssumptions);
          dossiers[currentSubsys].anomalies.push(...postAnomalies);
        }
        for (const cov of postCov) {
          const matchedSub = fileToSubId.get(cov.file);
          const targetSid = matchedSub && dossiers[matchedSub] ? matchedSub : currentSubsys;
          if (targetSid && dossiers[targetSid]) {
            dossiers[targetSid].coverageEntries.push(cov);
          }
        }
      }
    }
  }

  return {
    dossiers,
    edgeAssumptions: allEdgeAssumptions,
    anomalies: allAnomalies,
    coverageEntries: allCoverage,
    sourceBoards: [...new Set(sourceBoards)].sort(lexCompare),
  };
}

/**
 * Ingest Stage 1 boards, merge with existing cache hits for unchanged subsystems,
 * and persist updated `.crew/audit/<name>/dossiers/index.json`.
 */
function ingestStage1Boards(cwd, auditName, boardPaths, stage0, opts = {}) {
  const existing = loadDossierCache(cwd, auditName);
  const parsed = parseDossiersFromBoards(boardPaths, { cwd, stage0 });
  const mergedDossiers = {};
  const activeSubIds = new Set((stage0.subsystems || []).map((s) => s.id));

  // Keep valid cache hits for active subsystems
  for (const sub of stage0.subsystems || []) {
    if (parsed.dossiers[sub.id]) {
      mergedDossiers[sub.id] = {
        ...parsed.dossiers[sub.id],
        treeHash: sub.treeHash,
        fileCount: sub.fileCount,
        totalBytes: sub.totalBytes,
        cached: false,
      };
    } else if (existing.dossiers[sub.id] && existing.dossiers[sub.id].treeHash === sub.treeHash) {
      mergedDossiers[sub.id] = {
        ...existing.dossiers[sub.id],
        cached: true,
      };
    }
  }

  // Also preserve any explicitly parsed dossiers even if stage0 was minimal
  for (const [sid, dos] of Object.entries(parsed.dossiers)) {
    if (!activeSubIds.has(sid) && !mergedDossiers[sid]) {
      mergedDossiers[sid] = { ...dos, cached: false };
    }
  }

  // Merge deduplicated Stage 1 coverage entries across all retained dossiers + standalone Stage 1 posts
  const covDedup = new Set();
  const mergedCoverageEntries = [];
  const pushCov = (entry) => {
    if (!entry || typeof entry.file !== 'string' || !entry.file) return;
    const norm = serializeCoverageEntry(entry);
    const key = `${norm.file}|${norm.lines}|${norm.mode}`;
    if (covDedup.has(key)) return;
    covDedup.add(key);
    mergedCoverageEntries.push(norm);
  };
  for (const dos of Object.values(mergedDossiers)) {
    if (dos && Array.isArray(dos.coverageEntries)) {
      for (const c of dos.coverageEntries) pushCov(c);
    }
  }
  for (const c of parsed.coverageEntries || []) {
    pushCov(c);
  }
  const mergedSourceBoards = [
    ...new Set([...(existing.sourceBoards || []), ...(parsed.sourceBoards || [])]),
  ].sort(lexCompare);

  let saved = null;
  if (opts.persist !== false) {
    saved = saveDossierCache(cwd, auditName, {
      dossiers: mergedDossiers,
      coverageEntries: mergedCoverageEntries,
      sourceBoards: mergedSourceBoards,
    });
  }

  const assumptionPairs = detectCrossSubsystemAssumptionPairs(mergedDossiers);

  return {
    schemaVersion: FUNNEL_SCHEMA_VERSION,
    auditName: toSlug(auditName || 'full-audit', 'full-audit'),
    totalDossiers: Object.keys(mergedDossiers).length,
    freshCount: Object.values(mergedDossiers).filter((d) => !d.cached).length,
    cachedCount: Object.values(mergedDossiers).filter((d) => d.cached).length,
    coverageEntryCount: mergedCoverageEntries.length,
    assumptionPairCount: assumptionPairs.length,
    assumptionPairs,
    savedCachePath: saved ? saved.path : null,
    dossiers: mergedDossiers,
  };
}

/**
 * Pair cross-subsystem `EDGE_ASSUMPTION` statements across linked subsystems
 * (e.g., A assumes B validates; B assumes A validates — classic seam bugs).
 */
function detectCrossSubsystemAssumptionPairs(dossiersMap) {
  const allAssumptions = [];
  for (const [sid, dos] of Object.entries(dossiersMap || {})) {
    if (!dos || !Array.isArray(dos.assumptions)) continue;
    for (const a of dos.assumptions) {
      allAssumptions.push({ ...a, sourceSubsystem: sid });
    }
  }

  const byEdge = new Map();
  for (const a of allAssumptions) {
    const pairKey = [a.from, a.to].sort(lexCompare).join('<->');
    if (!byEdge.has(pairKey)) byEdge.set(pairKey, []);
    byEdge.get(pairKey).push(a);
  }

  const pairs = [];
  for (const [pairKey, items] of byEdge.entries()) {
    const subA = items[0].from;
    const subB = items[0].to;
    const mutual = items.some((x) => x.from === subA && x.to === subB) &&
      items.some((x) => x.from === subB && x.to === subA);
    pairs.push({
      seam: pairKey,
      subsystems: [subA, subB].sort(lexCompare),
      mutualAssumptionMismatchRisk: mutual,
      assumptions: items.map((i) => ({
        from: i.from,
        to: i.to,
        assumption: i.assumption,
        location: i.location,
      })),
    });
  }

  pairs.sort((a, b) => {
    if (a.mutualAssumptionMismatchRisk !== b.mutualAssumptionMismatchRisk) {
      return a.mutualAssumptionMismatchRisk ? -1 : 1;
    }
    return b.assumptions.length - a.assumptions.length || lexCompare(a.seam, b.seam);
  });

  return pairs;
}

/**
 * Build compact Dossier Index markdown/text for Stage 2 specialists.
 * Automatically reports byte size so mega-monorepos (> 80 KiB) trigger hierarchical team rollups.
 */
function buildCompactDossierIndexText(stage0, dossiersMap) {
  const lines = [];
  for (const sub of stage0.subsystems || []) {
    const dos = dossiersMap && dossiersMap[sub.id];
    if (dos) {
      const anomalyCount = Array.isArray(dos.anomalies) ? dos.anomalies.length : 0;
      lines.push(
        `- [${sub.id}] (${sub.fileCount}f/${Math.round(sub.totalBytes / 1024)}KB, risk=${sub.riskScore}): ${dos.summary || sub.label} | contracts=${dos.contracts || 'n/a'} | invariants=${dos.invariants || 'n/a'} | anomalies=${anomalyCount}`
      );
      for (const anom of (dos.anomalies || []).slice(0, 4)) {
        lines.push(`    * ANOMALY[${anom.domain}/${anom.severity}] ${anom.location}: ${anom.summary}`);
      }
    } else {
      lines.push(
        `- [${sub.id}] (${sub.fileCount}f/${Math.round(sub.totalBytes / 1024)}KB, risk=${sub.riskScore}, uncached): sources=${sub.sourceCount}, sinks=${sub.sinkCount}, crypto=${sub.cryptoCount}, trust=${sub.trustBoundaryFiles.length}`
      );
    }
  }
  const text = lines.join('\n');
  return { text, bytes: Buffer.byteLength(text, 'utf8') };
}

/**
 * Select unfiltered Stage 0 bypass signals routed directly to each persona specialty.
 */
function buildPersonaBypassHints(personaId, stage0, assumptionPairs) {
  const bypass = stage0.directBypassSignals || {};
  const lines = [];

  if (personaId === 'tinfoil' || personaId === 'edgelord' || personaId === 'redline') {
    const chains = (bypass.sourceToSinkChains || []).slice(0, 12);
    if (chains.length > 0) {
      lines.push(
        `Stage 0 Source->Sink Chains (${chains.length}): ${chains.map((c) => `${c.id}[${c.crossSubsystem ? 'CROSS-SUBSYS' : 'local'} ${c.source.kind}->${c.sink.kind}]: ${c.path.join(' -> ')}`).join(' ; ')}`
      );
    }
    const sinks = (bypass.criticalSinks || []).slice(0, 15);
    if (sinks.length > 0) {
      lines.push(
        `Stage 0 Candidate Sinks (unverified static signals — check callers/allowlists; quarantine verified safe false_positive sinks): ${sinks.map((s) => `${s.file}:${s.line}(${s.kind})`).join(', ')}`
      );
    }
    if ((bypass.trustBoundaryFiles || []).length > 0) {
      lines.push(`Trust-Boundary Files: ${bypass.trustBoundaryFiles.slice(0, 20).join(', ')}`);
    }
  }

  if (personaId === 'cipherpunk') {
    const cryptoSigs = (bypass.cryptoSignals || []).slice(0, 20);
    lines.push(
      cryptoSigs.length > 0
        ? `Stage 0 Crypto Signals: ${cryptoSigs.map((c) => `${c.file}:${c.line}(${c.kind}/${c.severity})`).join(', ')}`
        : 'Stage 0 Crypto Signals: none detected statically; inspect auth/session/TLS boundaries.'
    );
  }

  if (personaId === 'edgelord' || personaId === 'tinfoil' || personaId === 'propellerhead') {
    const seamPairs = (assumptionPairs || []).slice(0, 10);
    if (seamPairs.length > 0) {
      lines.push(
        `Cross-Subsystem Seam Assumptions (${seamPairs.length}): ${seamPairs.map((p) => `${p.seam}${p.mutualAssumptionMismatchRisk ? '[MUTUAL-RISK]' : ''}: ${p.assumptions.map((a) => `${a.from}->${a.to}("${a.assumption}")`).join(' vs ')}`).join(' ; ')}`
      );
    }
  }

  if (personaId === 'propellerhead' || personaId === 'neckbeard' || personaId === 'measureup') {
    const hubs = (bypass.topHubs || []).slice(0, 12);
    if (hubs.length > 0) {
      lines.push(
        `Stage 0 High Fan-In Hubs: ${hubs.map((h) => `${h.relPath}(fanIn=${h.fanIn}, subsys=${h.subsystem})`).join(', ')}`
      );
    }
    const edges = (stage0.crossSubsystemEdges || []).slice(0, 10);
    if (edges.length > 0) {
      lines.push(
        `Coupled Subsystem Edges: ${edges.map((e) => `${e.from}->${e.to}(w=${e.weight})`).join(', ')}`
      );
    }
  }

  if (personaId === 'hipster' || personaId === 'userchamp') {
    const uiSubs = (stage0.subsystems || []).filter((s) => s.domains.includes('usability'));
    lines.push(
      uiSubs.length > 0
        ? `UI/UX Subsystems: ${uiSubs.map((s) => `${s.id}(${s.fileCount}f)`).join(', ')}`
        : 'UI/UX Subsystems: inspect CLI/user-facing outputs, errors, and interactive surfaces.'
    );
  }

  if (personaId === 'infrasmith') {
    const infraSubs = (stage0.subsystems || []).filter((s) => s.domains.includes('infra'));
    lines.push(
      infraSubs.length > 0
        ? `Infra/Build/CI Subsystems: ${infraSubs.map((s) => `${s.id}(${s.fileCount}f)`).join(', ')}`
        : 'Infra/Build/CI Subsystems: inspect root manifests, scripts, packaging, and runtime hooks.'
    );
  }

  return lines;
}

function normalizeSparkModeOpt(raw, label = 'sparkMode') {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new Error(`Invalid ${label}: expected one of ${VALID_SPARK_MODES.join(', ')}`);
  }
  const norm = raw.trim().toLowerCase();
  if (!VALID_SPARK_MODES.includes(norm)) {
    throw new Error(`Invalid ${label} "${raw}": expected one of ${VALID_SPARK_MODES.join(', ')}`);
  }
  return norm;
}

function summarizeCompactMicroSpark(ms) {
  if (!ms || typeof ms !== 'object') return null;
  return {
    enabled: Boolean(ms.enabled),
    active: Boolean(ms.active),
    mode: typeof ms.mode === 'string' ? ms.mode : 'off',
    triggerStage: typeof ms.triggerStage === 'string' ? ms.triggerStage : null,
    recommendedLenses: Array.isArray(ms.recommendedLenses) ? ms.recommendedLenses.slice(0, 6) : [],
  };
}

/**
 * Stage 2 Planner: Cross-Cutting Pull-Based Specialists.
 * Gives each Crew persona the compact Dossier Index + Cross-Subsystem Seams +
 * unfiltered Stage 0 signals, with explicit pull-based full-file-read instructions.
 */
function planStage2SpecialistWaves(stage0, dossierStore, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const env = opts.env || process.env;
  const rawName = toSlug(opts.name || 'full-audit', 'full-audit');
  let host = typeof opts.host === 'string' && opts.host.trim() ? opts.host.trim().toLowerCase() : 'auto';
  if (host === 'auto') {
    const detected = detectRuntimeHarness(env, null);
    host = detected.host || 'claude';
  }

  const maxDossierContextBytes =
    Number.isInteger(opts.maxDossierContextBytes) && opts.maxDossierContextBytes > 0
      ? opts.maxDossierContextBytes
      : DEFAULT_MAX_DOSSIER_CONTEXT_BYTES;
  const maxFeedBytes =
    Number.isInteger(opts.maxFeedBytes) && opts.maxFeedBytes >= 256 && opts.maxFeedBytes <= 8192
      ? opts.maxFeedBytes
      : DEFAULT_FEED_MAX_BYTES;
  const rawFeedMode = String(
    opts.feedMode || env.CREW_STAGE2_FEED_MODE || env.CREW_FEED_MODE || 'board-feed'
  )
    .trim()
    .toLowerCase();
  const feedMode =
    rawFeedMode === 'broadcast' || rawFeedMode === 'pull-only' || rawFeedMode === 'board-feed'
      ? rawFeedMode
      : 'board-feed';

  const dossiersMap = (dossierStore && dossierStore.dossiers) || {};
  const assumptionPairs = detectCrossSubsystemAssumptionPairs(dossiersMap);
  const compactIndex = buildCompactDossierIndexText(stage0, dossiersMap);
  const tier = compactIndex.bytes > maxDossierContextBytes ? 'hierarchical-rollup' : 'dossier-funnel';

  const stage0HasWebUi =
    typeof opts.hasWebUi === 'boolean'
      ? opts.hasWebUi
      : typeof stage0.hasWebUi === 'boolean'
        ? stage0.hasWebUi
        : detectHasWebUi((stage0.subsystems || []).flatMap((s) => s.files || []));

  // Select personas (same bucket/persona filters as flat report-plan)
  let selectedBuckets = EXECUTIVE_BUCKETS;
  if (Array.isArray(opts.buckets) && opts.buckets.length > 0) {
    const wanted = new Set(opts.buckets.map((b) => String(b).trim().toLowerCase()));
    selectedBuckets = EXECUTIVE_BUCKETS.filter((b) => wanted.has(b.id));
  }
  let selectedPersonas = selectedBuckets.flatMap((b) => [...b.personas]);
  const explicitPersonaList = Array.isArray(opts.personas) && opts.personas.length > 0
    ? opts.personas.map((p) => String(p).trim().toLowerCase())
    : null;
  if (explicitPersonaList) {
    const wanted = new Set(explicitPersonaList);
    selectedPersonas = selectedPersonas.filter((p) => wanted.has(p));
  }
  const explicitHipsterRequested = Boolean(explicitPersonaList && explicitPersonaList.includes('hipster'));
  // Exclude `hipster` by default on non-UI repositories unless explicitly requested
  if (!stage0HasWebUi && !explicitHipsterRequested) {
    selectedPersonas = selectedPersonas.filter((p) => p !== 'hipster');
  }
  if (selectedPersonas.length === 0) {
    throw new Error('No Crew personas matched the requested Stage 2 buckets/personas filter');
  }

  let dossierIndexRelPath = null;
  let teamRollupPaths = [];
  const shouldPersistStage2Index =
    Boolean(opts.cwd) && (opts.writeArtifacts === true || opts.writeArtifacts !== false);
  if (shouldPersistStage2Index) {
    const resolvedCwd = path.resolve(opts.cwd);
    const { auditDir } = resolveAuditDir(resolvedCwd, rawName);
    const stage2Dir = path.join(auditDir, 'stage2');
    fs.mkdirSync(stage2Dir, { recursive: true });
    assertNoAncestorSymlinks(stage2Dir, 'stage2 directory', resolvedCwd);
    const idxFile = path.join(stage2Dir, 'dossier-index.md');
    const idxContent = [
      `# CrewFlashMob Stage 2 Dossier Index (${rawName})`,
      `Tier: ${tier} | Subsystems: ${stage0.subsystemCount} | Chains: ${(stage0.directBypassSignals.sourceToSinkChains || []).length}`,
      '',
      '## Subsystem Dossiers',
      compactIndex.text,
      '',
      '## Cross-Subsystem Seam Assumptions',
      assumptionPairs.length > 0
        ? assumptionPairs.map((p) => `- ${p.seam}: ${p.assumptions.map((a) => `${a.from}->${a.to}: ${a.assumption} (${a.location})`).join(' | ')}`).join('\n')
        : '_None recorded yet._',
      '',
    ].join('\n');
    writeAtomicNoFollow(idxFile, idxContent, 'stage2 dossier index', 0o600, resolvedCwd);
    dossierIndexRelPath = path.relative(resolvedCwd, idxFile).split(path.sep).join('/');

    // For mega-monorepos, emit grouped team rollup files in `exec/team-<group>.md`
    if (opts.writeArtifacts && tier === 'hierarchical-rollup') {
      const execDir = path.join(auditDir, 'exec');
      assertNoAncestorSymlinks(execDir, 'exec directory', resolvedCwd);
      fs.mkdirSync(execDir, { recursive: true });
      assertNoAncestorSymlinks(execDir, 'exec directory', resolvedCwd);
      const groups = new Map();
      for (const sub of stage0.subsystems || []) {
        const grp = sub.label.split('/')[0].split(' ')[0] || 'core';
        const grpSlug = toSlug(grp, 'core');
        if (!groups.has(grpSlug)) groups.set(grpSlug, []);
        groups.get(grpSlug).push(sub);
      }
      for (const [grpSlug, subs] of groups.entries()) {
        const rollupFile = path.join(execDir, `team-${grpSlug}.md`);
        const body = [
          `# Team Rollup: ${grpSlug}`,
          `Subsystems: ${subs.length} | Total Bytes: ${subs.reduce((s, x) => s + x.totalBytes, 0)}`,
          '',
          ...subs.map((s) => {
            const d = dossiersMap[s.id];
            return `- **${s.id}** (risk=${s.riskScore}): ${d ? d.summary : s.label}`;
          }),
          '',
        ].join('\n');
        writeAtomicNoFollow(rollupFile, body, 'team rollup', 0o600, resolvedCwd);
        teamRollupPaths.push(path.relative(resolvedCwd, rollupFile).split(path.sep).join('/'));
      }
    }
  }

  const prContext = opts.prContext && typeof opts.prContext === 'object' ? opts.prContext : null;
  const allStage0RelPaths = [
    ...(stage0.subsystems || []).flatMap((s) => (s.files || []).map((f) => f.relPath)),
    ...(prContext && Array.isArray(prContext.affectedChainPaths) ? prContext.affectedChainPaths : []),
  ];
  const stage2DefaultOwns = deriveSafeOwns(
    allStage0RelPaths,
    prContext && Array.isArray(prContext.changedFiles) && prContext.changedFiles.length > 0
      ? deriveSafeOwns(prContext.changedFiles)
      : undefined
  );

  const allSlices = selectedPersonas.map((personaId) => {
    const handle = `${personaId}-investigator`;
    const lane = PERSONA_TO_LANE[personaId];
    const bucket = BUCKET_BY_ID[PERSONA_TO_BUCKET[personaId]];
    const displayName = OFFICIAL_HANDLES[personaId] || personaId;
    return {
      id: handle,
      lane,
      summary: `Stage 2 Pull-Based ${displayName} Specialist (${bucket.shortLabel}): trace cross-subsystem chains from Dossier Index + Stage 0 signals, reading full files on demand`,
      owns: stage2DefaultOwns,
      writes: false,
      doneWhen: `Verify suspicious chains by reading full source files on demand; post FINDING (or NO_FINDINGS) and COVERAGE lines to board.md`,
    };
  });

  const neededSkills = collectFlashmobRequestSkills({ slices: allSlices });
  const neededPersonas = collectFlashmobRequestPersonas({ slices: allSlices });
  const skillPaths =
    opts.skillPaths && typeof opts.skillPaths === 'object'
      ? opts.skillPaths
      : resolvePersonaSkillPaths(env, host, neededSkills);
  const pluginDirs =
    opts.pluginDirs && typeof opts.pluginDirs === 'object'
      ? opts.pluginDirs
      : resolvePersonaPluginDirs(env, host, neededPersonas);
  const effectiveHasWebUi = explicitHipsterRequested ? true : stage0HasWebUi;

  const stage2GraphIndex = opts.cwd
    ? buildGraphIndex({ cwd: path.resolve(opts.cwd), graphPath: opts.graphPath })
    : null;
  const perSpecialistFeedBytes = [];

  const userStyleResolver = createUserStyleResolver(env);
  const explicitSparkMode = normalizeSparkModeOpt(
    opts.sparkMode !== undefined ? opts.sparkMode : opts.spark,
    'sparkMode'
  );
  const sparkEnv = explicitSparkMode
    ? { ...env, CREW_MICROSPARK: explicitSparkMode === 'off' ? '' : explicitSparkMode }
    : env;
  const stage1To2MicroSpark = evaluateMicroSparkDecision({
    taskType: 'audit',
    topology: 'funnel',
    hasTrustBoundary: (stage0.subsystems || []).some(
      (s) => Array.isArray(s.trustBoundaryFiles) && s.trustBoundaryFiles.length > 0
    ),
    crossSubsystemEdges: Array.isArray(stage0.crossSubsystemEdges) ? stage0.crossSubsystemEdges.length : 0,
    assumptionPairs: Array.isArray(assumptionPairs) ? assumptionPairs.length : 0,
    sparkFlag: explicitSparkMode,
    env: sparkEnv,
  });
  const stage2MicroSparkResolver = stage1To2MicroSpark.active
    ? createMicroSparkResolver({ env: sparkEnv, contextKind: 'audit', sparkFlag: explicitSparkMode, active: true })
    : null;
  const stage2CodexPolicyOpts =
    host === 'codex' || opts.includeExecutionPolicy
      ? {
          includeExecutionPolicy: true,
          effectiveConfig:
            opts.effectiveConfig ||
            (host === 'codex'
              ? resolveEffectiveCodexConfig({ env, cwd: opts.cwd || null })
              : null),
          hostCapabilities:
            opts.hostCapabilities ||
            (host === 'codex'
              ? discoverHostCapabilities({ host: 'codex', env, cwd: opts.cwd || null })
              : null),
        }
      : {};
  const waves = [];
  for (let offset = 0; offset < allSlices.length; offset += MAX_WAVE_SLICES) {
    const waveIndex = waves.length + 1;
    const waveSlices = allSlices.slice(offset, offset + MAX_WAVE_SLICES);
    const waveName = `${rawName}-s2-w${waveIndex}`;
    const plan = planFlashmob(
      { name: waveName, host, slices: waveSlices },
      {
        skillPaths,
        pluginDirs,
        coordinatorPersonas: ['flashmob'],
        hasWebUi: effectiveHasWebUi,
        userStyleResolver,
        ...(stage2MicroSparkResolver ? { microSparkResolver: stage2MicroSparkResolver } : {}),
        ...stage2CodexPolicyOpts,
      }
    );

    for (const member of plan.members) {
      if (!member) continue;
      if (member.kind !== 'worker') {
        member.brief = `${String(member.brief || '').trimEnd()}\nBoard hygiene rule: ${FUNNEL_BOARD_HYGIENE_DIRECTIVE}\n`;
        continue;
      }
      const personaId = member.handle.replace(/-investigator$/, '');
      const bypassHints = buildPersonaBypassHints(personaId, stage0, assumptionPairs);
      const fallbackIdxRef = dossierIndexRelPath || `.crew/audit/${rawName}/stage2/dossier-index.md`;

      let dossierSectionLine;
      let feedMeta;

      if (feedMode === 'board-feed') {
        const forYouDigest = buildPersonalizedStage2DossierDigest({
          personaId,
          stage0,
          dossiersMap,
          assumptionPairs,
          graphIndex: stage2GraphIndex,
          dossierIndexRelPath: fallbackIdxRef,
          auditName: rawName,
          maxBytes: maxFeedBytes,
        });
        dossierSectionLine = `Personalized For-You Dossier Digest (<= ${maxFeedBytes}B):\n${forYouDigest.text}`;
        feedMeta = {
          mode: 'board-feed',
          bytes: forYouDigest.bytes,
          includedSubsystems: forYouDigest.includedCount,
          droppedSubsystems: forYouDigest.droppedCount,
          topSubsystems: forYouDigest.topSubsystems,
        };
      } else if (feedMode === 'pull-only') {
        dossierSectionLine = `Pull-Only Mode: Read full Subsystem Dossier Index from ${fallbackIdxRef} on demand before selecting deep source files.`;
        feedMeta = {
          mode: 'pull-only',
          bytes: 0,
          includedSubsystems: 0,
          droppedSubsystems: (stage0.subsystems || []).length,
          topSubsystems: [],
        };
      } else {
        const inlineDossierPreview =
          compactIndex.bytes <= 6144
            ? compactIndex.text
            : `${compactIndex.text.slice(0, 4000)}\n... (full index in ${fallbackIdxRef})`;
        dossierSectionLine = `Compact Dossier Index:\n${inlineDossierPreview}`;
        feedMeta = {
          mode: 'broadcast',
          bytes: Buffer.byteLength(inlineDossierPreview, 'utf8'),
          includedSubsystems: (stage0.subsystems || []).length,
          droppedSubsystems: 0,
          topSubsystems: (stage0.subsystems || []).slice(0, 5).map((s) => s.id),
        };
      }

      perSpecialistFeedBytes.push(feedMeta.bytes);

      const prHeaderLines = prContext
        ? [
            `Incremental PR Review Scope (base=${prContext.baseRef} -> HEAD): changedFiles=${prContext.changedFiles.length} (${prContext.changedFiles.slice(0, 20).join(', ')}${prContext.changedFiles.length > 20 ? `, +${prContext.changedFiles.length - 20} more` : ''})`,
            `Scoped Blast Radius: mutatedSubsystems=[${prContext.mutatedSubsystems.join(', ')}] | neighborSubsystems=[${prContext.neighborSubsystems.join(', ') || 'none'}] | affectedChains=${prContext.affectedChainCount}`,
            ...(prContext.routingStrategy === 'diff-neighborhood-first-full-sweep'
              ? [
                  `Cold-Cache Diff-Neighborhood-First Sweep: Audit priority diff-neighborhood subsystems ([${(prContext.prioritySubsystems || []).join(', ') || 'none'}]) FIRST, then verify high-risk Stage 1 anomalies/chains across baselineSweepSubsystems (${(prContext.baselineSweepSubsystems || []).length} cold subsystem(s)) from ${fallbackIdxRef}.`,
                ]
              : []),
            ...(Array.isArray(prContext.cachedBaselineAnomalies) && prContext.cachedBaselineAnomalies.length > 0
              ? [
                  `Cached Unchanged Baseline Anomalies (${prContext.cachedBaselineAnomalies.length}, treeHash-verified — cite full chainPath hop files in evidence= when re-reporting): ${prContext.cachedBaselineAnomalies
                    .slice(0, 12)
                    .map((a) => `[${a.subsystem}/${a.severity}] ${a.location}: ${a.summary}`)
                    .join(' ; ')}`,
                ]
              : []),
          ]
        : [];
      const stage0AllFiles = (stage0.subsystems || []).flatMap((s) => s.files || []);
      const stage2Budget = computeWorkAnchoredTurnBudget({
        role: 'audit',
        bytes: stage0.totalBytes,
        fileCount: stage0.totalFiles,
        totalJobBytes: stage0.totalBytes,
        totalJobFiles: stage0.totalFiles,
        files: stage0AllFiles,
        hasTrustBoundary: (stage0.subsystems || []).some(
          (s) => Array.isArray(s.trustBoundaryFiles) && s.trustBoundaryFiles.length > 0
        ),
        chainCount: (stage0.directBypassSignals && Array.isArray(stage0.directBypassSignals.sourceToSinkChains))
          ? stage0.directBypassSignals.sourceToSinkChains.length
          : 0,
        subsystemCount: stage0.subsystemCount || 0,
        explicitMaxTurns:
          Number.isInteger(opts.maxTurns) && opts.maxTurns >= 10 && opts.maxTurns <= DEFAULT_AGENT_TURN_LIMITS.hardMax
            ? opts.maxTurns
            : null,
      });
      member.recommendedMaxTurns = stage2Budget.recommendedMaxTurns;
      member.workTier = stage2Budget.tier;
      const extraLines = [
        `Stage 2 Pull-Based Specialist Mode (tier=${tier}, feed=${feedMode}): Do NOT scan random boilerplate; start from your Personalized For-You Dossier Digest + Stage 0 bypass signals below and READ FULL SOURCE FILES ON DEMAND along suspicious multi-file/cross-subsystem paths.`,
        ...prHeaderLines,
        dossierIndexRelPath ? `Full Untruncated Dossier Index on disk: ${dossierIndexRelPath}` : 'Dossier Index: inline below',
        ...bypassHints,
        ...(teamRollupPaths.length > 0 ? [`Mega-Monorepo Team Rollup files: ${teamRollupPaths.join(', ')}`] : []),
        dossierSectionLine,
        `Board hygiene rule: ${FUNNEL_BOARD_HYGIENE_DIRECTIVE}`,
        `Finding format: ${FINDING_FORMAT_TEMPLATE} (location MUST be a SINGLE existing repo-relative file:line; describe multi-hop chain paths in evidence=, NEVER join multiple paths with -> or , inside location=)`,
        `Coverage format: ${COVERAGE_FORMAT_TEMPLATE}`,
        `Turn budget: recommendedMaxTurns=${member.recommendedMaxTurns} (${stage2Budget.rationale}; if you hit or approach the turn limit before finishing, post: ${TURN_CAP_HIT_FORMAT_TEMPLATE})`,
      ];
      member.pullBasedSpecialist = true;
      if (prContext) member.prReviewScoped = true;
      member.stage0BypassHints = bypassHints;
      member.personalizedFeed = feedMeta;
      const stage2BaseBrief = String(member.brief || '')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('Turn budget: recommendedMaxTurns='))
        .join('\n')
        .trimEnd();
      member.brief = `${stage2BaseBrief}\n${extraLines.join('\n')}\n`;
    }

    const roster = `Roster:${plan.members.map((m) => ` @${m.handle} ${m.role}`).join('')}`;
    let seededBoard = appendBoardPost('', waveName, 1, 'coordinator', 'all', roster);
    let postNum = 2;
    for (const member of plan.members) {
      if (!member || member.kind === 'monitor') continue;
      seededBoard = appendBoardPost(seededBoard, waveName, postNum, 'coordinator', member.handle, member.brief);
      postNum += 1;
    }
    plan.board = seededBoard;

    const monitor = plan.members.find((m) => m && m.kind === 'monitor');
    const stage2BoardPath = plan.boardPath || `.crew/flashmob/${waveName}/board.md`;
    const stage2Members = plan.members.filter((m) => m && m.kind !== 'monitor');
    for (const m of stage2Members) {
      m.assignmentId = buildAssignmentId({
        assignmentId: m.assignmentId || null,
        auditId: rawName,
        planRevision: 'r1',
        stage: 2,
        wave: waveIndex,
        flashmob: waveName,
        boardPath: stage2BoardPath,
        handle: m.handle,
        kind: m.kind,
      });
    }
    const stage2MaxTurns = stage2Members.reduce(
      (acc, m) => Math.max(acc, Number(m.recommendedMaxTurns || DEFAULT_AGENT_TURN_LIMITS.audit)),
      DEFAULT_AGENT_TURN_LIMITS.audit
    );
    waves.push({
      stage: 2,
      wave: waveIndex,
      flashmob: waveName,
      boardPath: stage2BoardPath,
      sliceCount: waveSlices.length,
      recommendedMaxTurns: stage2MaxTurns,
      personas: waveSlices.map((s) => LANE_SPECS[s.lane].persona),
      members: stage2Members,
      ...(plan.dispatchSchedule ? { dispatchSchedule: plan.dispatchSchedule } : {}),
      activePersonas: [...plan.activePersonas],
      pluginDirs: [...plan.pluginDirs],
      coordinatorActivePersonas: monitor ? [...monitor.activePersonas] : ['flashmob'],
      coordinatorPluginDirs: monitor ? [...monitor.pluginDirs] : [],
      plan,
    });
  }

  const stage2BriefFilesWritten = shouldPersistStage2Index
    ? persistFunnelWaveArtifacts(path.resolve(opts.cwd), rawName, 'stage2', waves, env)
    : [];
  const stage2ActivePersonas = [...new Set(waves.flatMap((w) => w.activePersonas || []))];
  const stage2PluginDirs = [...new Set(waves.flatMap((w) => w.pluginDirs || []))];
  const stage2CoordPluginDirs = waves.length > 0 ? [...(waves[0].coordinatorPluginDirs || [])] : [];

  return {
    schemaVersion: FUNNEL_SCHEMA_VERSION,
    stage: 'stage2-specialists',
    name: rawName,
    host,
    hasWebUi: stage0HasWebUi,
    coordinatorActivePersonas: ['flashmob'],
    coordinatorPluginDirs: stage2CoordPluginDirs,
    activePersonas: stage2ActivePersonas,
    pluginDirs: stage2PluginDirs,
    tier,
    feedMode,
    microSpark: stage1To2MicroSpark,
    dossierContextBytes: compactIndex.bytes,
    maxPerSpecialistFeedBytes:
      perSpecialistFeedBytes.length > 0 ? Math.max(...perSpecialistFeedBytes) : 0,
    avgPerSpecialistFeedBytes:
      perSpecialistFeedBytes.length > 0
        ? Math.round(perSpecialistFeedBytes.reduce((s, b) => s + b, 0) / perSpecialistFeedBytes.length)
        : 0,
    dossierIndexPath: dossierIndexRelPath,
    teamRollupPaths,
    briefFilesWritten: stage2BriefFilesWritten,
    assumptionPairCount: assumptionPairs.length,
    totalAgents: allSlices.length,
    waveCount: waves.length,
    boardPaths: waves.map((w) => w.boardPath),
    waves,
  };
}

/**
 * Stage 3 Planner: Independent Adversarial Verifier wave for Critical/High Stage 2 findings.
 */
function planStage3VerifierWave(stage2BoardPaths, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const env = opts.env || process.env;
  const rawName = toSlug(opts.name || 'full-audit', 'full-audit');
  let host = typeof opts.host === 'string' && opts.host.trim() ? opts.host.trim().toLowerCase() : 'auto';
  if (host === 'auto') {
    const detected = detectRuntimeHarness(env, null);
    host = detected.host || 'claude';
  }

  const candidateFindings = [];
  for (const rawBoard of stage2BoardPaths || []) {
    const abs = path.isAbsolute(rawBoard) ? path.resolve(rawBoard) : path.resolve(cwd, rawBoard);
    assertNoAncestorSymlinks(abs, 'stage2 board');
    const text = readRegularFileBounded(abs, 4 * 1024 * 1024, 'stage2 board');
    const parsed = parseFindingsFromBoard(text, { board: path.basename(abs) });
    for (const f of parsed.findings || []) {
      if (f.severity === 'critical' || f.severity === 'high') {
        candidateFindings.push(f);
      }
    }
  }

  // Deterministically assign stable IDs
  const numbered = candidateFindings.map((f, idx) => ({
    verifyId: `V-${String(idx + 1).padStart(3, '0')}`,
    ...f,
  }));

  if (numbered.length === 0) {
    const coordPluginDirsMap =
      opts.pluginDirs && typeof opts.pluginDirs === 'object'
        ? opts.pluginDirs
        : resolvePersonaPluginDirs(env, host, ['flashmob']);
    const flashmobDir =
      coordPluginDirsMap instanceof Map
        ? coordPluginDirsMap.get('flashmob') || coordPluginDirsMap.get('crew-flashmob')
        : coordPluginDirsMap && (coordPluginDirsMap.flashmob || coordPluginDirsMap['crew-flashmob']);
    const coordDirs = flashmobDir ? [flashmobDir] : [];
    return {
      schemaVersion: FUNNEL_SCHEMA_VERSION,
      stage: 'stage3-verifier',
      name: rawName,
      host,
      coordinatorActivePersonas: ['flashmob'],
      coordinatorPluginDirs: coordDirs,
      activePersonas: ['flashmob'],
      pluginDirs: coordDirs,
      candidateCount: 0,
      waveCount: 0,
      boardPaths: [],
      waves: [],
    };
  }

  const batches = [];
  for (let i = 0; i < numbered.length; i += MAX_FINDINGS_PER_VERIFIER) {
    batches.push(numbered.slice(i, i + MAX_FINDINGS_PER_VERIFIER));
  }

  const allSlices = batches.map((batch, idx) => {
    const batchFiles = batch
      .map((f) => String(f.location || '').split(':')[0].trim())
      .filter((p) => Boolean(normalizePath(p)));
    return {
      id: `adv-check-${idx + 1}`,
      lane: 'audit', // EdgeLord adversarial verifier
      summary: `Stage 3 Adversarial Verification batch ${idx + 1}: independently prove or refute ${batch.length} critical/high finding(s) against live source`,
      owns: deriveSafeOwns(batchFiles),
      writes: false,
      doneWhen: `Post one VERIFY_FINDING line per finding ID (${batch.length} total) with file:line proof checking callers/mitigations`,
    };
  });

  const neededSkills = collectFlashmobRequestSkills({ slices: allSlices });
  const neededPersonas = collectFlashmobRequestPersonas({ slices: allSlices });
  const skillPaths =
    opts.skillPaths && typeof opts.skillPaths === 'object'
      ? opts.skillPaths
      : resolvePersonaSkillPaths(env, host, neededSkills);
  const pluginDirs =
    opts.pluginDirs && typeof opts.pluginDirs === 'object'
      ? opts.pluginDirs
      : resolvePersonaPluginDirs(env, host, neededPersonas);

  const userStyleResolver = createUserStyleResolver(env);
  const stage3CodexPolicyOpts =
    host === 'codex' || opts.includeExecutionPolicy
      ? {
          includeExecutionPolicy: true,
          effectiveConfig:
            opts.effectiveConfig ||
            (host === 'codex'
              ? resolveEffectiveCodexConfig({ env, cwd: opts.cwd || null })
              : null),
          hostCapabilities:
            opts.hostCapabilities ||
            (host === 'codex'
              ? discoverHostCapabilities({ host: 'codex', env, cwd: opts.cwd || null })
              : null),
        }
      : {};
  const waves = [];
  for (let offset = 0; offset < allSlices.length; offset += MAX_WAVE_SLICES) {
    const waveIndex = waves.length + 1;
    const waveSlices = allSlices.slice(offset, offset + MAX_WAVE_SLICES);
    const waveName = `${rawName}-s3-w${waveIndex}`;
    const plan = planFlashmob(
      { name: waveName, host, slices: waveSlices },
      {
        skillPaths,
        pluginDirs,
        coordinatorPersonas: ['flashmob'],
        userStyleResolver,
        ...stage3CodexPolicyOpts,
      }
    );

    for (const member of plan.members) {
      if (!member) continue;
      if (member.kind !== 'worker') {
        member.brief = `${String(member.brief || '').trimEnd()}\nBoard hygiene rule: ${FUNNEL_BOARD_HYGIENE_DIRECTIVE}\n`;
        continue;
      }
      const batchIdx = Number(member.handle.replace('adv-check-', '')) - 1;
      const batch = batches[batchIdx] || [];
      const itemLines = batch.map(
        (f) => `- ${f.verifyId} | sev=${f.severity} | loc=${f.location} | title=${f.title} | source=${f.sourcePersonaId || f.sourceHandle}`
      );
      const batchLocFiles = batch
        .map((f) => String(f.location || '').split(':')[0].trim())
        .filter(Boolean);
      const stage3Budget = computeWorkAnchoredTurnBudget({
        role: 'verifier',
        bytes: batch.length * 16 * 1024, // Each finding requires reading target + caller/callee context
        fileCount: Math.max(batch.length, batchLocFiles.length),
        findingCount: batch.length,
        files: batchLocFiles,
        hasTrustBoundary: batch.some((f) => f.severity === 'critical' || f.severity === 'high'),
        explicitMaxTurns:
          Number.isInteger(opts.maxTurns) && opts.maxTurns >= 10 && opts.maxTurns <= DEFAULT_AGENT_TURN_LIMITS.hardMax
            ? opts.maxTurns
            : null,
      });
      member.recommendedMaxTurns = stage3Budget.recommendedMaxTurns;
      member.workTier = stage3Budget.tier;
      const extraLines = [
        'Stage 3 Adversarial Verification Contract: For every finding below, open the cited file AND its caller/callee. Emit verdict=confirmed ONLY if the issue is genuinely reachable and unmitigated; emit verdict=false_positive if sanitized/unreachable/mitigated; emit verdict=disputed if partially mitigated.',
        `Board hygiene rule: ${FUNNEL_BOARD_HYGIENE_DIRECTIVE}`,
        `Format: ${VERIFY_FINDING_FORMAT_TEMPLATE}`,
        `Turn budget: recommendedMaxTurns=${member.recommendedMaxTurns} (${stage3Budget.rationale}; if you hit or approach the turn limit before finishing, post: ${TURN_CAP_HIT_FORMAT_TEMPLATE})`,
        `Findings to verify (${batch.length}):`,
        ...itemLines,
      ];
      member.verifyFindingIds = batch.map((f) => f.verifyId);
      const stage3BaseBrief = String(member.brief || '')
        .split('\n')
        .filter((line) => !line.trimStart().startsWith('Turn budget: recommendedMaxTurns='))
        .join('\n')
        .trimEnd();
      member.brief = `${stage3BaseBrief}\n${extraLines.join('\n')}\n`;
    }

    const roster = `Roster:${plan.members.map((m) => ` @${m.handle} ${m.role}`).join('')}`;
    let seededBoard = appendBoardPost('', waveName, 1, 'coordinator', 'all', roster);
    let postNum = 2;
    for (const member of plan.members) {
      if (!member || member.kind === 'monitor') continue;
      seededBoard = appendBoardPost(seededBoard, waveName, postNum, 'coordinator', member.handle, member.brief);
      postNum += 1;
    }
    plan.board = seededBoard;

    const monitor = plan.members.find((m) => m && m.kind === 'monitor');
    const stage3BoardPath = plan.boardPath || `.crew/flashmob/${waveName}/board.md`;
    const stage3Members = plan.members.filter((m) => m && m.kind !== 'monitor');
    for (const m of stage3Members) {
      m.assignmentId = buildAssignmentId({
        assignmentId: m.assignmentId || null,
        auditId: rawName,
        planRevision: 'r1',
        stage: 3,
        wave: waveIndex,
        flashmob: waveName,
        boardPath: stage3BoardPath,
        handle: m.handle,
        kind: m.kind,
      });
    }
    const stage3MaxTurns = stage3Members.reduce(
      (acc, m) => Math.max(acc, Number(m.recommendedMaxTurns || DEFAULT_AGENT_TURN_LIMITS.verifier)),
      DEFAULT_AGENT_TURN_LIMITS.verifier
    );
    waves.push({
      stage: 3,
      wave: waveIndex,
      flashmob: waveName,
      boardPath: stage3BoardPath,
      sliceCount: waveSlices.length,
      recommendedMaxTurns: stage3MaxTurns,
      findingCount: waveSlices.reduce((s, sl) => s + (batches[Number(sl.id.replace('adv-check-', '')) - 1] || []).length, 0),
      members: stage3Members,
      ...(plan.dispatchSchedule ? { dispatchSchedule: plan.dispatchSchedule } : {}),
      activePersonas: [...plan.activePersonas],
      pluginDirs: [...plan.pluginDirs],
      coordinatorActivePersonas: monitor ? [...monitor.activePersonas] : ['flashmob'],
      coordinatorPluginDirs: monitor ? [...monitor.pluginDirs] : [],
      plan,
    });
  }

  const stage3BriefFilesWritten =
    opts.writeArtifacts && opts.cwd
      ? persistFunnelWaveArtifacts(cwd, rawName, 'stage3', waves, env)
      : [];
  const stage3ActivePersonas = [...new Set(waves.flatMap((w) => w.activePersonas || []))];
  const stage3PluginDirs = [...new Set(waves.flatMap((w) => w.pluginDirs || []))];
  const stage3CoordPluginDirs = waves.length > 0 ? [...(waves[0].coordinatorPluginDirs || [])] : [];

  return {
    schemaVersion: FUNNEL_SCHEMA_VERSION,
    stage: 'stage3-verifier',
    name: rawName,
    host,
    coordinatorActivePersonas: ['flashmob'],
    coordinatorPluginDirs: stage3CoordPluginDirs,
    activePersonas: stage3ActivePersonas,
    pluginDirs: stage3PluginDirs,
    candidateCount: numbered.length,
    candidates: numbered.map((f) => ({ verifyId: f.verifyId, severity: f.severity, location: f.location, title: f.title })),
    waveCount: waves.length,
    briefFilesWritten: stage3BriefFilesWritten,
    boardPaths: waves.map((w) => w.boardPath),
    waves,
  };
}

/**
 * Parse Stage 3 `VERIFY_FINDING` verdicts from board(s).
 */
function parseVerifyFindingsFromBoards(boardPaths, opts = {}) {
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const verdicts = [];

  for (const rawBoard of boardPaths || []) {
    const abs = path.isAbsolute(rawBoard) ? path.resolve(rawBoard) : path.resolve(cwd, rawBoard);
    assertNoAncestorSymlinks(abs, 'stage3 board');
    const text = readRegularFileBounded(abs, 4 * 1024 * 1024, 'stage3 board');
    const parsed = parseBoard(text);
    for (const post of parsed.posts) {
      if (post.from === 'coordinator') continue;
      for (const rawLine of String(post.body || '').split('\n')) {
        const trimmed = rawLine.trim();
        if (!trimmed.toUpperCase().startsWith('VERIFY_FINDING')) continue;
        const fields = parsePipeKeyValues(trimmed, 'VERIFY_FINDING');
        if (!fields || !fields.id) continue;
        const rawVerdict = (fields.verdict || '').toLowerCase();
        const verdict =
          rawVerdict === 'confirmed' || rawVerdict === 'disputed' || rawVerdict === 'false_positive'
            ? rawVerdict
            : 'disputed';
        verdicts.push({
          verifyId: sanitizeLineText(fields.id, 32),
          verdict,
          location: sanitizeLineText(fields.location || '', 200),
          evidence: sanitizeLineText(fields.evidence || '', 640),
          verifierHandle: post.from,
          board: parsed.flashmob,
        });
      }
    }
  }
  return verdicts;
}

function discoverStage1BoardsOnDisk(cwd, auditName, cacheObj = null) {
  const found = [];
  const seen = new Set();
  const pushSafeBoard = (rawPath) => {
    if (typeof rawPath !== 'string' || !rawPath.trim()) return;
    const abs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(cwd, rawPath);
    if (seen.has(abs)) return;
    try {
      assertNoAncestorSymlinks(abs, 'stage1 board', cwd);
      const st = assertNotSymlinkIfExists(abs, 'stage1 board');
      if (st && st.isFile() && st.size > 0) {
        seen.add(abs);
        found.push(abs);
      }
    } catch {
      // Ignore unsafe/missing candidate boards
    }
  };

  if (cacheObj && Array.isArray(cacheObj.sourceBoards)) {
    for (const rel of cacheObj.sourceBoards) {
      pushSafeBoard(rel);
    }
  }

  const flashmobDir = path.join(cwd, '.crew', 'flashmob');
  try {
    assertNoAncestorSymlinks(flashmobDir, 'flashmob directory', cwd);
    const st = assertNotSymlinkIfExists(flashmobDir, 'flashmob directory');
    if (st && st.isDirectory()) {
      const prefix = `${auditName}-s1-w`;
      const dirs = fs.readdirSync(flashmobDir).filter((d) => d.startsWith(prefix)).sort(lexCompare);
      for (const dirName of dirs) {
        pushSafeBoard(path.join(flashmobDir, dirName, 'board.md'));
      }
    }
  } catch {
    // No .crew/flashmob dir yet
  }

  return found;
}

/**
 * Unified Funnel Report Aggregator:
 * Combines Stage 0 index + Stage 1 boards (and cached dossier COVERAGE) +
 * Stage 2 specialist boards + Stage 3 adversarial verification verdicts into the
 * standard `aggregateCrewReport()` output shape.
 */
function aggregateFunnelReport(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const cwd = opts.cwd ? path.resolve(opts.cwd) : process.cwd();
  const auditName = toSlug(opts.name || 'full-audit', 'full-audit');
  const stage1Boards = Array.isArray(opts.stage1Boards) ? opts.stage1Boards : [];
  const stage2Boards = Array.isArray(opts.stage2Boards) ? opts.stage2Boards : [];
  const stage3Boards = Array.isArray(opts.stage3Boards) ? opts.stage3Boards : [];

  const stage0 = opts.stage0 || runStage0Index(cwd, { target: opts.target, graphPath: opts.graphPath });
  const cacheObj = opts.cacheObj || loadDossierCache(cwd, auditName);
  const cacheDiff = diffDossierCache(stage0, cacheObj, { useCache: opts.useCache !== false });

  // Identify files belonging to stale subsystems (treeHash changed since Stage 1 cache)
  // so stale pre-edit Stage 1 coverage is never blindly credited over modified files.
  const staleFileSet = new Set();
  const fileToSub = new Map();
  const fileLineCountByRel = new Map();
  for (const sub of stage0.subsystems || []) {
    for (const f of sub.files || []) {
      if (f && f.relPath) {
        fileToSub.set(f.relPath, sub);
        if (Number.isInteger(f.lines) && f.lines > 0) {
          fileLineCountByRel.set(f.relPath, f.lines);
        }
      }
    }
    const cached = cacheObj && cacheObj.dossiers ? cacheObj.dossiers[sub.id] : null;
    if (cached && typeof cached === 'object' && cached.treeHash && cached.treeHash !== sub.treeHash) {
      for (const f of sub.files || []) {
        if (f && f.relPath) staleFileSet.add(f.relPath);
      }
    }
  }

  // Deterministically collect all Stage 1 dossier COVERAGE intervals:
  // 1) Warm-cache hit dossiers (exact recorded COVERAGE entries, or sub.files fallback for legacy caches)
  // 2) Non-stale ingested dossier coverage entries (including top-level cacheObj.coverageEntries)
  // 3) Auto-discovered on-disk Stage 1 boards (.crew/flashmob/<name>-s1-w*/board.md) when --stage1-boards was omitted
  const combinedBoards = [...stage1Boards, ...stage2Boards];
  let cachedCoverageSyntheticBoard = null;
  const cachedCovLines = [];
  const seenCovKey = new Set();

  const resolveNumericLinesSpec = (norm) => {
    const rawLines = norm.lines && String(norm.lines).trim() ? String(norm.lines).trim() : 'all';
    if (rawLines.toLowerCase() === 'all') {
      const knownLines = fileLineCountByRel.get(norm.file);
      if (knownLines && knownLines > 0) {
        return `1-${knownLines}`;
      }
    }
    return rawLines;
  };

  const pushUniqueCovLine = (entry, fallbackReason = '') => {
    if (!entry || typeof entry.file !== 'string' || !entry.file) return;
    if (staleFileSet.has(entry.file)) return;
    const norm = serializeCoverageEntry(entry);
    norm.lines = resolveNumericLinesSpec(norm);
    const dedupKey = `${norm.file}|${norm.lines}|${norm.mode}`;
    if (seenCovKey.has(dedupKey)) return;
    seenCovKey.add(dedupKey);
    cachedCovLines.push(formatCoverageLineFromEntry(norm, fallbackReason));
  };

  for (const hit of cacheDiff.cacheHits) {
    const dos = cacheObj.dossiers[hit.subsystemId];
    if (!dos) continue;
    const sub = stage0.subsystems.find((s) => s.id === hit.subsystemId);
    if (!sub) continue;
    const reasonTag = `cached-dossier-${hit.treeHash.slice(0, 8)}`;
    if (Array.isArray(dos.coverageEntries) && dos.coverageEntries.length > 0) {
      for (const c of dos.coverageEntries) {
        pushUniqueCovLine(c, reasonTag);
      }
    } else {
      for (const f of sub.files) {
        pushUniqueCovLine({ file: f.relPath, lines: 'all', mode: 'full', reason: reasonTag }, reasonTag);
      }
    }
  }

  // Merge any additional Stage 1 dossier coverage entries persisted under cacheObj.dossiers / cacheObj.coverageEntries
  // (e.g. when --no-cache was passed to report or a Stage 1 reader used an alias subsystem ID).
  if (cacheObj && cacheObj.dossiers) {
    for (const [sid, dos] of Object.entries(cacheObj.dossiers)) {
      if (!dos || !Array.isArray(dos.coverageEntries) || dos.coverageEntries.length === 0) continue;
      const sub = (stage0.subsystems || []).find((s) => s.id === sid);
      if (sub && dos.treeHash && dos.treeHash !== sub.treeHash) continue;
      const reasonTag = `stage1-dossier-${sid}`;
      for (const c of dos.coverageEntries) {
        pushUniqueCovLine(c, reasonTag);
      }
    }
  }
  if (cacheObj && Array.isArray(cacheObj.coverageEntries)) {
    for (const c of cacheObj.coverageEntries) {
      pushUniqueCovLine(c, 'stage1-dossier-coverage');
    }
  }

  // If caller omitted --stage1-boards, also merge non-stale COVERAGE entries from on-disk Stage 1 boards
  // (covers runs where Stage 1 wrote boards before ingest or with --no-cache).
  const autoDiscoveredStage1Boards =
    stage1Boards.length === 0 && opts.autoDiscoverStage1 !== false
      ? discoverStage1BoardsOnDisk(cwd, auditName, cacheObj)
      : [];
  for (const boardAbs of autoDiscoveredStage1Boards) {
    try {
      const boardText = readRegularFileBounded(boardAbs, 4 * 1024 * 1024, 'stage1 board');
      const entries = parseCoverageFromBoard(boardText, { cwd });
      for (const c of entries) {
        pushUniqueCovLine(c, 'stage1-board-coverage');
      }
    } catch {
      // Non-fatal: skip unreadable auto-discovered board
    }
  }

  if (cachedCovLines.length > 0) {
    const { auditDir } = resolveAuditDir(cwd, auditName);
    const cacheDir = path.join(auditDir, 'dossiers');
    fs.mkdirSync(cacheDir, { recursive: true });
    cachedCoverageSyntheticBoard = path.join(cacheDir, 'cached-coverage-board.md');
    let synth = appendBoardPost('', `${auditName}-cached-cov`, 1, 'coordinator', 'all', 'Roster: @dossier-cache reader');
    synth = appendBoardPost(synth, `${auditName}-cached-cov`, 2, 'dossier-cache', 'coordinator', cachedCovLines.join('\n'));
    writeAtomicNoFollow(cachedCoverageSyntheticBoard, synth, 'cached coverage board', 0o600, auditDir);
    combinedBoards.push(cachedCoverageSyntheticBoard);
  }

  if (combinedBoards.length === 0) {
    throw new Error('aggregateFunnelReport requires at least one Stage 1/2 board or cached dossier coverage');
  }

  const baseReport = aggregateCrewReport({
    boards: combinedBoards,
    excludePaths: [
      ...(Array.isArray(opts.excludePaths) ? opts.excludePaths : []),
      ...stage3Boards,
    ],
    baseline: opts.baseline,
    title: opts.title,
    target: opts.target,
    graphPath: opts.graphPath,
    executiveSummary: opts.executiveSummary,
    cwd,
    env: opts.env,
    stage0,
  });

  // Apply Stage 3 Adversarial Verification verdicts
  const verdicts = stage3Boards.length > 0 ? parseVerifyFindingsFromBoards(stage3Boards, { cwd }) : [];
  const verdictByLoc = new Map();
  const verdictById = new Map();
  const fpVerdictByFile = new Map();
  const matchedVerdictSet = new Set();
  for (const v of verdicts) {
    if (v.verifyId) {
      verdictById.set(String(v.verifyId).trim().toLowerCase(), v);
    }
    if (v.location) {
      const lowerLoc = v.location.toLowerCase();
      verdictByLoc.set(lowerLoc, v);
      if (v.verdict === 'false_positive') {
        const fileOnly = lowerLoc.split(':')[0].trim();
        if (fileOnly && !fpVerdictByFile.has(fileOnly)) {
          fpVerdictByFile.set(fileOnly, v);
        }
      }
    }
  }

  const normalizeSingleFindingLocation = (rawLocation, rawEvidence) => {
    const raw = String(rawLocation || '').trim();
    if (!raw || (!raw.includes(',') && !raw.includes('->'))) {
      return { location: raw, evidence: rawEvidence };
    }
    const arrowReplaced = raw.split('->').join(',');
    const segments = arrowReplaced
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    const primary = segments[0] || raw;
    // Handle `src/foo.js:11,20` (comma-joined line numbers on a single file)
    if (
      segments.length >= 2 &&
      primary.includes(':') &&
      segments.slice(1).every((seg) => /^\d+(?:-\d+)?$/.test(seg))
    ) {
      const mergedEv = rawEvidence
        ? `${rawEvidence} (lines: ${raw})`
        : `Lines inspected: ${raw}`;
      return { location: primary, evidence: mergedEv };
    }
    const mergedEv = rawEvidence
      ? `${rawEvidence} (chain paths: ${segments.join(' -> ')})`
      : `Chain paths: ${segments.join(' -> ')}`;
    return { location: primary, evidence: mergedEv };
  };

  const fullStage2EvidenceByLocTitle = new Map();
  const fullStage2EvidenceByLoc = new Map();
  for (const rawBoard of stage2Boards) {
    try {
      const abs = path.isAbsolute(rawBoard) ? path.resolve(rawBoard) : path.resolve(cwd, rawBoard);
      assertNoAncestorSymlinks(abs, 'funnel stage2 board');
      const boardText = readRegularFileBounded(abs, 4 * 1024 * 1024, 'funnel stage2 board');
      for (const rawLine of boardText.split('\n')) {
        const trimmed = rawLine.trim();
        if (!trimmed.toUpperCase().startsWith('FINDING')) continue;
        const fields = parsePipeKeyValues(trimmed, 'FINDING');
        if (!fields || !fields.evidence) continue;
        const fullEv = sanitizeLineText(fields.evidence, 640);
        const locNorm = normalizeSingleFindingLocation(fields.location || '', '').location.toLowerCase();
        const titleNorm = sanitizeLineText(fields.title || fields.summary || '', 140).toLowerCase();
        if (locNorm && titleNorm) fullStage2EvidenceByLocTitle.set(`${locNorm}||${titleNorm}`, fullEv);
        if (locNorm && !fullStage2EvidenceByLoc.has(locNorm)) fullStage2EvidenceByLoc.set(locNorm, fullEv);
      }
    } catch {
      // Non-fatal
    }
  }

  const quarantinedFalsePositives = [];
  const verifiedFindings = [];
  const allFindings = Array.isArray(baseReport.findings) ? baseReport.findings : [];
  let confirmedCount = 0;
  let disputedCount = 0;

  for (const f of allFindings) {
    const initialLoc = normalizeSingleFindingLocation(f.location, '').location.toLowerCase();
    const titleKey = String(f.title || '').trim().toLowerCase();
    const recoveredEv =
      fullStage2EvidenceByLocTitle.get(`${initialLoc}||${titleKey}`) ||
      (typeof f.evidence === 'string' && f.evidence.length >= 235 ? fullStage2EvidenceByLoc.get(initialLoc) : null) ||
      null;
    const baseEvidence =
      recoveredEv && (!f.evidence || recoveredEv.length > String(f.evidence).length)
        ? recoveredEv
        : f.evidence;
    const normLoc = normalizeSingleFindingLocation(f.location, baseEvidence);
    const locKey = String(normLoc.location || '').toLowerCase();
    const fileOnlyKey = locKey.split(':')[0].trim();
    const idMatched = f.id ? verdictById.get(String(f.id).trim().toLowerCase()) || null : null;
    const idLocCompatible =
      idMatched &&
      (!idMatched.location ||
        idMatched.location.toLowerCase().split(':')[0].trim() === fileOnlyKey);
    const matched =
      verdictByLoc.get(locKey) ||
      verdictByLoc.get(String(f.location || '').toLowerCase()) ||
      fpVerdictByFile.get(fileOnlyKey) ||
      (idLocCompatible ? idMatched : null) ||
      null;
    if (matched) matchedVerdictSet.add(matched);
    if (matched && matched.verdict === 'false_positive') {
      quarantinedFalsePositives.push({
        title: f.title,
        severity: f.severity,
        location: normLoc.location || f.location,
        verifierEvidence: matched.evidence,
        verifierHandle: matched.verifierHandle,
      });
      continue;
    }
    if (matched && matched.verdict === 'confirmed') confirmedCount += 1;
    if (matched && matched.verdict === 'disputed') disputedCount += 1;
    const normalizedFinding = {
      ...f,
      location: normLoc.location || f.location,
      ...(normLoc.evidence ? { evidence: normLoc.evidence } : {}),
    };
    verifiedFindings.push(
      matched
        ? {
            ...normalizedFinding,
            adversarialVerification: {
              verdict: matched.verdict,
              evidence: matched.evidence,
              verifier: matched.verifierHandle,
            },
          }
        : normalizedFinding
    );
  }

  // Preserve standalone Stage 3 `false_positive` clearances (e.g., Stage 0 candidate sinks verified safe without a Stage 2 FINDING)
  for (const v of verdicts) {
    if (v.verdict === 'false_positive' && !matchedVerdictSet.has(v) && v.location) {
      const normVLoc = normalizeSingleFindingLocation(v.location, '').location || v.location;
      quarantinedFalsePositives.push({
        title: `Verified-safe candidate sink (${v.verifyId || 'FP'})`,
        severity: 'safe',
        location: normVLoc,
        verifierEvidence: v.evidence || 'Verified safe allowlisted / unreachable candidate sink',
        verifierHandle: v.verifierHandle,
      });
    }
  }

  // Build deterministic numeric `COVERAGE | file=... | lines=1-N` ledger across Stage 1/2/cached coverage
  const structuredCovMap = new Map();
  const recordStructuredCovEntry = (entry, allowStaleSubsystem = false) => {
    if (!entry || typeof entry.file !== 'string' || !entry.file) return;
    if (!allowStaleSubsystem && staleFileSet.has(entry.file)) return;
    const norm = serializeCoverageEntry(entry);
    norm.lines = resolveNumericLinesSpec(norm);
    const key = `${norm.file}|${norm.lines}`;
    if (!structuredCovMap.has(key)) {
      structuredCovMap.set(key, `COVERAGE | file=${norm.file} | lines=${norm.lines}`);
    }
  };
  for (const rawBoard of [...stage1Boards, ...stage2Boards]) {
    try {
      const abs = path.isAbsolute(rawBoard) ? path.resolve(rawBoard) : path.resolve(cwd, rawBoard);
      assertNoAncestorSymlinks(abs, 'funnel coverage board');
      const boardText = readRegularFileBounded(abs, 4 * 1024 * 1024, 'funnel coverage board');
      for (const c of parseCoverageFromBoard(boardText, { cwd })) {
        recordStructuredCovEntry(c, true);
      }
    } catch {
      // Non-fatal
    }
  }
  for (const line of cachedCovLines) {
    const fields = parsePipeKeyValues(line, 'COVERAGE');
    if (fields && fields.file) {
      recordStructuredCovEntry({ file: fields.file, lines: fields.lines || 'all', mode: fields.mode || 'full' });
    }
  }
  const structuredCoverageLines = [...structuredCovMap.values()].sort(lexCompare);

  const assumptionPairs = detectCrossSubsystemAssumptionPairs(cacheObj.dossiers || {});

  // Recompute Readiness Index, severityCounts, 4-bucket scores, orgRisks,
  // corroboration, riskSurface/ROI, waveSummary, executiveSummary & wins strictly
  // from verifiedFindings so Stage 3 false-positive quarantine stays 100% synced.
  const syncedReport = recomputeReportMetricsFromFindings(baseReport, verifiedFindings, {
    cwd,
    target: opts.target,
    graphPath: opts.graphPath,
    env: opts.env,
    executiveSummary: opts.executiveSummary,
    applicationProfile: baseReport.applicationProfile,
    stage0,
  });

  return {
    ...syncedReport,
    summary: {
      ...(baseReport.summary || {}),
      totalFindings: syncedReport.findings.length,
      falsePositivesQuarantined: quarantinedFalsePositives.length,
    },
    funnel: {
      schemaVersion: FUNNEL_SCHEMA_VERSION,
      architecture: 'funnel',
      auditName,
      stage0: {
        graphSource: stage0.graphSource,
        totalFiles: stage0.totalFiles,
        totalBytes: stage0.totalBytes,
        subsystemCount: stage0.subsystemCount,
        crossSubsystemEdgeCount: (stage0.crossSubsystemEdges || []).length,
        sourceToSinkChainCount: (stage0.directBypassSignals.sourceToSinkChains || []).length,
        crossSubsystemChainCount: (stage0.directBypassSignals.sourceToSinkChains || []).filter((c) => c.crossSubsystem).length,
      },
      dossierCache: {
        totalSubsystems: cacheDiff.totalSubsystems,
        cacheHitCount: cacheDiff.cacheHitCount,
        cacheMissCount: cacheDiff.cacheMissCount,
        cacheHitRatePct: cacheDiff.cacheHitRatePct,
        cachedBytes: cacheDiff.cachedBytes,
        missBytes: cacheDiff.missBytes,
        impactedSubsystems: cacheDiff.impactedSubsystems,
        stage1CoverageMergedCount: cachedCovLines.length,
      },
      assumptionPairCount: assumptionPairs.length,
      verification: {
        totalVerdicts: verdicts.length,
        confirmedCount,
        disputedCount,
        falsePositiveCount: quarantinedFalsePositives.length,
        quarantinedFalsePositives,
      },
      structuredCoverageLines,
    },
  };
}

/**
 * Cap a Stage 0 index JSON payload cleanly to `<= maxBytes` (default `<= 8192` bytes) for CLI stdout.
 */
function capStage0Output(stage0, maxBytes = MAX_FUNNEL_OUTPUT_BYTES) {
  const buildPayload = (subLimit, edgeLimit, chainLimit) => ({
    schemaVersion: stage0.schemaVersion,
    stage: stage0.stage,
    graphSource: stage0.graphSource,
    graphPath: stage0.graphPath,
    maxSubsystemKb: stage0.maxSubsystemKb,
    totalFiles: stage0.totalFiles,
    totalBytes: stage0.totalBytes,
    totalLines: stage0.totalLines,
    hasWebUi: Boolean(stage0.hasWebUi),
    truncated: stage0.truncated,
    subsystemCount: stage0.subsystemCount,
    crossSubsystemEdgeCount: (stage0.crossSubsystemEdges || []).length,
    sourceToSinkChainCount: (stage0.directBypassSignals.sourceToSinkChains || []).length,
    subsystems: (stage0.subsystems || []).slice(0, subLimit).map((s) => ({
      id: s.id,
      label: s.label,
      treeHash: s.treeHash.slice(0, 16),
      fileCount: s.fileCount,
      totalBytes: s.totalBytes,
      riskScore: s.riskScore,
      sources: s.sourceCount,
      sinks: s.sinkCount,
      crypto: s.cryptoCount,
      trustBoundaries: s.trustBoundaryFiles.length,
    })),
    topCrossSubsystemEdges: (stage0.crossSubsystemEdges || []).slice(0, edgeLimit).map((e) => ({
      from: e.from,
      to: e.to,
      weight: e.weight,
    })),
    topSourceToSinkChains: (stage0.directBypassSignals.sourceToSinkChains || []).slice(0, chainLimit).map((c) => ({
      id: c.id,
      crossSubsystem: c.crossSubsystem,
      source: `${c.source.file}:${c.source.line}(${c.source.kind})`,
      sink: `${c.sink.file}:${c.sink.line}(${c.sink.kind}/${c.sink.severity})`,
      hops: c.hopCount,
    })),
    outputCapped:
      subLimit < (stage0.subsystems || []).length ||
      edgeLimit < (stage0.crossSubsystemEdges || []).length ||
      chainLimit < (stage0.directBypassSignals.sourceToSinkChains || []).length,
  });

  let subLimit = Math.min(25, (stage0.subsystems || []).length);
  let edgeLimit = Math.min(12, (stage0.crossSubsystemEdges || []).length);
  let chainLimit = Math.min(10, (stage0.directBypassSignals.sourceToSinkChains || []).length);

  for (let attempt = 0; attempt < 16; attempt += 1) {
    const candidate = buildPayload(subLimit, edgeLimit, chainLimit);
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      return candidate;
    }
    if (subLimit > 5) subLimit = Math.max(5, Math.floor(subLimit * 0.65));
    else if (edgeLimit > 3) edgeLimit = Math.max(3, Math.floor(edgeLimit * 0.6));
    else if (chainLimit > 2) chainLimit = Math.max(2, Math.floor(chainLimit * 0.6));
    else {
      subLimit = Math.max(1, subLimit - 1);
      edgeLimit = Math.max(0, edgeLimit - 1);
      chainLimit = Math.max(0, chainLimit - 1);
    }
  }
  return buildPayload(1, 0, 0);
}

/**
 * Cap a Stage 1 / Stage 2 / Stage 3 funnel plan JSON payload cleanly to `<= maxBytes`
 * (default `<= 8192` UTF-8 bytes) for CLI stdout, stripping duplicated `plan.board`
 * and multi-KB inline `member.brief` strings in favor of on-disk `planPath` & `briefPath`.
 */
function capFunnelPlanOutput(planObj, maxBytes = MAX_FUNNEL_OUTPUT_BYTES) {
  if (!planObj || typeof planObj !== 'object') return planObj;
  const compactSpark = summarizeCompactMicroSpark(planObj.microSpark);

  const compactMember = (m, detailLevel, waveMaxTurns) => {
    const hasMemberTurns = Number.isInteger(m.recommendedMaxTurns);
    const includeMemberTurns = hasMemberTurns && (detailLevel >= 2 || m.recommendedMaxTurns !== waveMaxTurns);
    const base = {
      handle: m.handle,
      kind: m.kind,
      personaId: m.personaId,
      skill: m.skill,
      ...(m.assignmentId ? { assignmentId: m.assignmentId } : {}),
      ...(includeMemberTurns ? { recommendedMaxTurns: m.recommendedMaxTurns } : {}),
      ...(m.skillPath ? { skillPath: m.skillPath } : {}),
      ...(m.briefPath ? { briefPath: m.briefPath } : {}),
      ...(m.shardListPath ? { shardListPath: m.shardListPath } : {}),
    };
    if (detailLevel >= 2) {
      if (Array.isArray(m.activePersonas)) base.activePersonas = m.activePersonas;
      if (Array.isArray(m.pluginDirs)) base.pluginDirs = m.pluginDirs;
      if (m.executionPolicy) {
        base.executionPolicy = {
          taskClass: m.executionPolicy.taskClass,
          writes: Boolean(m.executionPolicy.writes),
          sandboxMode: m.executionPolicy.sandboxMode,
          requested: m.executionPolicy.requested,
          ...(m.executionPolicy.codexDispatch ? { codexDispatch: m.executionPolicy.codexDispatch } : {}),
        };
      }
      if (m.personalizedFeed) {
        base.personalizedFeed = {
          mode: m.personalizedFeed.mode,
          bytes: m.personalizedFeed.bytes,
          includedSubsystems: m.personalizedFeed.includedSubsystems,
          droppedSubsystems: m.personalizedFeed.droppedSubsystems,
        };
      }
    }
    return base;
  };

  const buildCandidate = (waveLimit, memberLimit, detailLevel) => {
    const srcWaves = Array.isArray(planObj.waves) ? planObj.waves : [];
    const compactWaves = srcWaves.slice(0, waveLimit).map((w) => {
      const members = Array.isArray(w.members)
        ? w.members.filter((m) => m && m.kind !== 'monitor')
        : ((w.plan && w.plan.members) || []).filter((m) => m && m.kind !== 'monitor');
      const waveMaxTurns = Number.isInteger(w.recommendedMaxTurns) ? w.recommendedMaxTurns : null;
      const waveOut = {
        stage: w.stage,
        wave: w.wave,
        flashmob: w.flashmob,
        boardPath: w.boardPath,
        ...(w.planPath ? { planPath: w.planPath } : {}),
        sliceCount: w.sliceCount,
        ...(waveMaxTurns !== null ? { recommendedMaxTurns: waveMaxTurns } : {}),
      };
      if (detailLevel >= 1) {
        if (w.dispatchSchedule) waveOut.dispatchSchedule = w.dispatchSchedule;
        if (Array.isArray(w.subsystems)) waveOut.subsystems = w.subsystems;
        if (Array.isArray(w.personas)) waveOut.personas = w.personas;
        if (typeof w.findingCount === 'number') waveOut.findingCount = w.findingCount;
      }
      if (memberLimit > 0) {
        waveOut.members = members.slice(0, memberLimit).map((m) => compactMember(m, detailLevel, waveMaxTurns));
        if (members.length > memberLimit) waveOut.membersTruncated = true;
      } else {
        waveOut.members = [];
        if (members.length > 0) waveOut.membersTruncated = true;
      }
      return waveOut;
    });

    const out = {
      schemaVersion: planObj.schemaVersion,
      stage: planObj.stage,
      name: planObj.name,
      host: planObj.host,
      ...(typeof planObj.hasWebUi === 'boolean' ? { hasWebUi: planObj.hasWebUi } : {}),
      ...(planObj.tier ? { tier: planObj.tier } : {}),
      ...(planObj.feedMode ? { feedMode: planObj.feedMode } : {}),
      ...(compactSpark ? { microSpark: compactSpark } : {}),
      ...(typeof planObj.dossierContextBytes === 'number' ? { dossierContextBytes: planObj.dossierContextBytes } : {}),
      ...(typeof planObj.maxPerSpecialistFeedBytes === 'number'
        ? { maxPerSpecialistFeedBytes: planObj.maxPerSpecialistFeedBytes }
        : {}),
      ...(typeof planObj.avgPerSpecialistFeedBytes === 'number'
        ? { avgPerSpecialistFeedBytes: planObj.avgPerSpecialistFeedBytes }
        : {}),
      ...(planObj.dossierIndexPath ? { dossierIndexPath: planObj.dossierIndexPath } : {}),
      ...(typeof planObj.assumptionPairCount === 'number' ? { assumptionPairCount: planObj.assumptionPairCount } : {}),
      ...(planObj.cacheSummary
        ? {
            cacheSummary: {
              totalSubsystems: planObj.cacheSummary.totalSubsystems,
              cacheHitCount: planObj.cacheSummary.cacheHitCount,
              cacheMissCount: planObj.cacheSummary.cacheMissCount,
              cacheHitRatePct: planObj.cacheSummary.cacheHitRatePct,
              cachedBytes: planObj.cacheSummary.cachedBytes,
              missBytes: planObj.cacheSummary.missBytes,
            },
          }
        : {}),
      ...(typeof planObj.totalSlices === 'number' ? { totalSlices: planObj.totalSlices } : {}),
      ...(typeof planObj.totalAgents === 'number' ? { totalAgents: planObj.totalAgents } : {}),
      ...(typeof planObj.candidateCount === 'number' ? { candidateCount: planObj.candidateCount } : {}),
      waveCount: planObj.waveCount,
      ...(detailLevel >= 2 && Array.isArray(planObj.shardFilesWritten)
        ? { shardFilesWritten: planObj.shardFilesWritten }
        : Array.isArray(planObj.shardFilesWritten)
          ? { shardFilesWrittenCount: planObj.shardFilesWritten.length, shardFilesWritten: planObj.shardFilesWritten.slice(0, 8) }
          : {}),
      ...(detailLevel >= 2 && Array.isArray(planObj.briefFilesWritten)
        ? { briefFilesWritten: planObj.briefFilesWritten }
        : Array.isArray(planObj.briefFilesWritten)
          ? { briefFilesWrittenCount: planObj.briefFilesWritten.length }
          : {}),
      coordinatorActivePersonas: planObj.coordinatorActivePersonas || ['flashmob'],
      activePersonas: planObj.activePersonas || [],
      ...(detailLevel >= 2 && Array.isArray(planObj.pluginDirs) ? { pluginDirs: planObj.pluginDirs } : {}),
      boardPaths: Array.isArray(planObj.boardPaths) ? planObj.boardPaths.slice(0, waveLimit) : [],
      waves: compactWaves,
      outputCapped: true,
    };
    return out;
  };

  const totalWaves = Array.isArray(planObj.waves) ? planObj.waves.length : 0;
  const attempts = [
    [totalWaves, 8, 2],
    [totalWaves, 8, 1],
    [totalWaves, 4, 1],
    [totalWaves, 2, 1],
    [totalWaves, 1, 1],
    [totalWaves, 0, 1],
    [Math.min(8, totalWaves), 0, 1],
    [Math.min(4, totalWaves), 0, 0],
    [1, 0, 0],
  ];

  for (const [wLim, mLim, dLvl] of attempts) {
    const cand = buildCandidate(wLim, mLim, dLvl);
    if (Buffer.byteLength(JSON.stringify(cand), 'utf8') <= maxBytes) {
      return cand;
    }
  }
  const fallback = buildCandidate(0, 0, 0);
  if (Buffer.byteLength(JSON.stringify(fallback), 'utf8') <= maxBytes) {
    return fallback;
  }
  return {
    schemaVersion: planObj.schemaVersion,
    stage: planObj.stage,
    name: typeof planObj.name === 'string' ? planObj.name.slice(0, 64) : planObj.name,
    host: planObj.host,
    ...(compactSpark ? { microSpark: compactSpark } : {}),
    waveCount: planObj.waveCount || 0,
    boardPaths: [],
    waves: [],
    outputCapped: true,
  };
}

/**
 * Unified Funnel Audit Stage Planner (`planFunnelAudit`):
 * Dispatches Stage 1 (`planStage1SubsystemWaves`), Stage 2 (`planStage2SpecialistWaves`),
 * or Stage 3 (`planStage3VerifierWave`) with fail-closed `sparkMode` (`auto | on | off`)
 * overriding `CREW_MICROSPARK`.
 */
function planFunnelAudit(cwd, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
    throw new Error('Invalid cwd for funnel audit plan');
  }
  assertNoAncestorSymlinks(cwd, 'funnel plan cwd');
  const resolvedCwd = path.resolve(cwd);
  const cwdSt = assertNotSymlinkIfExists(resolvedCwd, 'funnel plan cwd');
  if (!cwdSt || !cwdSt.isDirectory()) {
    throw new Error(`Working directory not found or not a directory: ${cwd}`);
  }

  const env = opts.env || process.env;
  const sparkMode = normalizeSparkModeOpt(
    opts.sparkMode !== undefined ? opts.sparkMode : opts.spark,
    'sparkMode'
  );
  const stageRaw = String(opts.stage !== undefined ? opts.stage : '2').trim().toLowerCase();
  if (!['1', '2', '3'].includes(stageRaw)) {
    throw new Error(`Invalid stage "${stageRaw}": expected 1, 2, or 3`);
  }
  const auditName = opts.name || 'full-audit';

  if (stageRaw === '3') {
    const s2Boards = Array.isArray(opts.stage2Boards) ? opts.stage2Boards : [];
    if (s2Boards.length === 0) {
      throw new Error('funnel plan --stage 3 requires --stage2-boards <p1,p2,...>');
    }
    return planStage3VerifierWave(s2Boards, {
      name: auditName,
      host: opts.host || 'auto',
      cwd: resolvedCwd,
      maxTurns: opts.maxTurns,
      writeArtifacts: Boolean(opts.writeArtifacts),
      env,
    });
  }

  const stage0 =
    opts.stage0 ||
    runStage0Index(resolvedCwd, {
      target: opts.target,
      graphPath: opts.graphPath,
      maxSubsystemKb: opts.maxSubsystemKb,
      maxFiles: opts.maxFiles,
    });
  const cacheObj = opts.cacheObj || loadDossierCache(resolvedCwd, auditName);

  if (stageRaw === '1') {
    return planStage1SubsystemWaves(stage0, {
      name: auditName,
      host: opts.host || 'auto',
      cwd: resolvedCwd,
      cacheObj,
      useCache: opts.useCache !== false,
      maxTurns: opts.maxTurns,
      skillPaths: opts.skillPaths,
      pluginDirs: opts.pluginDirs,
      writeArtifacts: Boolean(opts.writeArtifacts),
      env,
    });
  }

  return planStage2SpecialistWaves(stage0, cacheObj, {
    name: auditName,
    host: opts.host || 'auto',
    cwd: resolvedCwd,
    graphPath: opts.graphPath,
    buckets: opts.buckets,
    personas: opts.personas,
    maxTurns: opts.maxTurns,
    feedMode: opts.feedMode,
    skillPaths: opts.skillPaths,
    pluginDirs: opts.pluginDirs,
    writeArtifacts: opts.writeArtifacts,
    sparkMode,
    env,
  });
}

/**
 * Incremental PR Review Planner (`crew-flashmob funnel pr-plan --base <ref>`):
 *   1. Collects PR changed paths via hardened argv-only `git diff --name-only <baseRef>...HEAD`
 *      (`shell: false`, strict `validateBaseRef` + hex-SHA `rev-parse` commit check).
 *   2. Runs Stage 0 index and diffs against `.crew/audit/<name>/dossiers/index.json` `treeHash` cache.
 *   3. Scopes Stage 1 strictly to mutated cache-miss subsystems (`0` slices for unchanged cache hits!).
 *   4. Scopes Stage 2 specialists strictly to mutated subsystems + their 1-hop `.crew/graph.json`
 *      (and static-import) neighbors + affected `Source -> Sink` chains.
 *   5. Preserves 100% verifiable `COVERAGE` by combining `treeHash`-verified cached dossiers with
 *      fresh PR subsystem reads.
 */
function planIncrementalPrReview(cwd, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  if (typeof cwd !== 'string' || !cwd.trim() || cwd.includes('\0')) {
    throw new Error('Invalid cwd for funnel incremental PR review');
  }
  assertNoAncestorSymlinks(cwd, 'funnel pr-plan cwd');
  const resolvedCwd = path.resolve(cwd);
  const cwdSt = assertNotSymlinkIfExists(resolvedCwd, 'funnel pr-plan cwd');
  if (!cwdSt || !cwdSt.isDirectory()) {
    throw new Error(`Working directory not found or not a directory: ${cwd}`);
  }

  const env = opts.env || process.env;
  const explicitSparkMode = normalizeSparkModeOpt(
    opts.sparkMode !== undefined ? opts.sparkMode : opts.spark,
    'sparkMode'
  );
  const sparkEnv = explicitSparkMode
    ? { ...env, CREW_MICROSPARK: explicitSparkMode === 'off' ? '' : explicitSparkMode }
    : env;
  const rawBaseRef = opts.baseRef !== undefined ? opts.baseRef : 'HEAD~1';
  const validatedBaseRef = validateBaseRef(rawBaseRef);
  const rawName = toSlug(opts.name || 'full-audit', 'full-audit');
  const useCache = opts.useCache !== false;
  const shouldWriteArtifacts = Boolean(opts.writeArtifacts);

  let host = typeof opts.host === 'string' && opts.host.trim() ? opts.host.trim().toLowerCase() : 'auto';
  if (host === 'auto') {
    const detected = detectRuntimeHarness(env, null);
    host = detected.host || 'claude';
  }

  let baseSha = null;
  let headSha = null;
  let changedFiles = [];

  if (Array.isArray(opts.changedFiles)) {
    const dedup = new Set();
    for (const rawItem of opts.changedFiles) {
      if (typeof rawItem !== 'string' || !rawItem.trim() || rawItem.includes('\0')) {
        throw new Error('Invalid changedFiles entry: expected non-empty repo-relative path string');
      }
      const norm = normalizePath(rawItem.trim());
      if (!norm) {
        throw new Error(`Invalid changedFiles entry '${rawItem}': expected safe repo-relative path`);
      }
      const lower = norm.toLowerCase();
      if (lower === '.crew' || lower.startsWith('.crew/')) continue;
      dedup.add(norm);
    }
    changedFiles = [...dedup].sort(lexCompare);
  } else {
    const prDiff = collectPrDiffPaths(resolvedCwd, {
      baseRef: validatedBaseRef,
      includeWorkingTree: Boolean(opts.includeWorkingTree),
      timeoutMs: opts.timeoutMs,
      env,
    });
    baseSha = prDiff.baseSha;
    headSha = prDiff.headSha;
    changedFiles = prDiff.paths;
  }

  const stage0 =
    opts.stage0 ||
    runStage0Index(resolvedCwd, {
      target: opts.target,
      graphPath: opts.graphPath,
      maxSubsystemKb: opts.maxSubsystemKb,
      maxFiles: opts.maxFiles,
    });
  const cacheObj = opts.cacheObj || loadDossierCache(resolvedCwd, rawName);
  const cachedMap = useCache && cacheObj && cacheObj.dossiers ? cacheObj.dossiers : {};
  const warmCachePresent = Object.keys(cachedMap).length > 0;

  const subById = new Map();
  const fileToSub = new Map();
  for (const sub of stage0.subsystems || []) {
    subById.set(sub.id, sub);
    for (const f of sub.files || []) {
      if (f && f.relPath) fileToSub.set(f.relPath, sub);
    }
  }

  const gitMutatedSet = new Set();
  const prChangedBySub = new Map();
  const deletedFiles = [];

  for (const relPath of changedFiles) {
    const matchedSub = fileToSub.get(relPath);
    if (matchedSub) {
      gitMutatedSet.add(matchedSub.id);
      if (!prChangedBySub.has(matchedSub.id)) prChangedBySub.set(matchedSub.id, []);
      prChangedBySub.get(matchedSub.id).push(relPath);
    } else {
      deletedFiles.push(relPath);
      const dirKey = deriveDirectorySubsystemKey(relPath);
      const dirSlug = toSlug(dirKey, '');
      for (const sub of stage0.subsystems || []) {
        if (
          sub.label === dirKey ||
          (typeof sub.label === 'string' && sub.label.startsWith(`${dirKey} (`)) ||
          (dirSlug && (sub.id === dirSlug || sub.id.startsWith(`${dirSlug}-p`)))
        ) {
          gitMutatedSet.add(sub.id);
        }
      }
    }
  }

  const staleCachedSet = new Set();
  for (const sub of stage0.subsystems || []) {
    const cached = cachedMap[sub.id];
    if (useCache && cached && typeof cached === 'object' && cached.treeHash && cached.treeHash !== sub.treeHash) {
      staleCachedSet.add(sub.id);
    }
  }

  const mutatedSet = new Set([...gitMutatedSet, ...staleCachedSet]);
  const neighborSet = new Set();
  const dependentsOfMutatedSet = new Set(mutatedSet);

  for (const edge of stage0.crossSubsystemEdges || []) {
    if (mutatedSet.has(edge.from) && !mutatedSet.has(edge.to)) {
      neighborSet.add(edge.to);
    }
    if (mutatedSet.has(edge.to) && !mutatedSet.has(edge.from)) {
      neighborSet.add(edge.from);
    }
    if (mutatedSet.has(edge.to)) {
      dependentsOfMutatedSet.add(edge.from);
    }
  }

  const impactedSet = new Set([...mutatedSet, ...neighborSet]);
  const mutatedSubsystems = [...mutatedSet].sort(lexCompare);
  const neighborSubsystems = [...neighborSet].sort(lexCompare);
  const impactedSubsystems = [...impactedSet].sort(lexCompare);
  const unchangedSubsystems = (stage0.subsystems || [])
    .filter((s) => !mutatedSet.has(s.id))
    .map((s) => s.id)
    .sort(lexCompare);

  const changedFileSet = new Set(changedFiles);
  const allChains = (stage0.directBypassSignals && stage0.directBypassSignals.sourceToSinkChains) || [];
  const affectedChains = allChains.filter(
    (c) =>
      (Array.isArray(c.path) && c.path.some((p) => changedFileSet.has(p))) ||
      (Array.isArray(c.subsystems) && c.subsystems.some((sid) => dependentsOfMutatedSet.has(sid)))
  );

  const unchangedCacheHits = [];
  const mutatedCacheHits = [];
  const uncachedUnchangedSubsystems = [];
  const mutatedMissSubsystems = [];

  for (const sub of stage0.subsystems || []) {
    const cached = cachedMap[sub.id];
    const isHit = Boolean(useCache && cached && typeof cached === 'object' && cached.treeHash === sub.treeHash);
    if (mutatedSet.has(sub.id)) {
      if (isHit) {
        mutatedCacheHits.push(sub);
      } else {
        mutatedMissSubsystems.push(sub);
      }
    } else if (isHit) {
      unchangedCacheHits.push(sub);
    } else {
      uncachedUnchangedSubsystems.push(sub);
    }
  }

  const compareSubPriority = (a, b) =>
    (Number(b.riskScore) || 0) - (Number(a.riskScore) || 0) ||
    (Number(b.totalBytes) || 0) - (Number(a.totalBytes) || 0) ||
    lexCompare(a.id, b.id);

  const affectedChainSubIdSet = new Set(
    affectedChains.flatMap((c) => (Array.isArray(c.subsystems) ? c.subsystems : []))
  );
  const hasColdUncachedSubsystems = uncachedUnchangedSubsystems.length > 0;
  const routingStrategy = hasColdUncachedSubsystems
    ? 'diff-neighborhood-first-full-sweep'
    : 'warm-cache-incremental';

  let priorityMissSubsystems;
  let baselineSweepSubsystems;
  let stage1TargetSubsystems;
  let priorityTierBySubsystem = null;

  if (hasColdUncachedSubsystems) {
    const neighborMissSubsystems = [];
    const coldBaselineOnly = [];
    for (const sub of uncachedUnchangedSubsystems) {
      if (neighborSet.has(sub.id) || affectedChainSubIdSet.has(sub.id)) {
        neighborMissSubsystems.push(sub);
      } else {
        coldBaselineOnly.push(sub);
      }
    }
    const sortedMutatedMisses = [...mutatedMissSubsystems].sort(compareSubPriority);
    const sortedNeighborMisses = [...neighborMissSubsystems].sort(compareSubPriority);
    priorityMissSubsystems = [...sortedMutatedMisses, ...sortedNeighborMisses];
    baselineSweepSubsystems = [...coldBaselineOnly].sort(compareSubPriority);
    stage1TargetSubsystems = [...priorityMissSubsystems, ...baselineSweepSubsystems];

    priorityTierBySubsystem = new Map();
    for (const s of sortedMutatedMisses) priorityTierBySubsystem.set(s.id, 'mutated');
    for (const s of sortedNeighborMisses) priorityTierBySubsystem.set(s.id, 'neighbor');
    for (const s of baselineSweepSubsystems) priorityTierBySubsystem.set(s.id, 'baseline');
  } else {
    priorityMissSubsystems = mutatedMissSubsystems;
    baselineSweepSubsystems = [];
    stage1TargetSubsystems = mutatedMissSubsystems;
  }

  const prioritySubsystems = priorityMissSubsystems.map((s) => s.id);
  const baselineSweepSubsystemIds = baselineSweepSubsystems.map((s) => s.id);

  const totalSubsystems = stage0.subsystemCount;
  const cacheHitCount = unchangedCacheHits.length + mutatedCacheHits.length;
  const cacheMissCount = stage1TargetSubsystems.length;
  const skippedSubsystemCount = totalSubsystems - stage1TargetSubsystems.length;
  const cacheHitRatePct = totalSubsystems > 0 ? round2((cacheHitCount / totalSubsystems) * 100) : 100;
  const skippedSubsystemRatePct =
    totalSubsystems > 0 ? round2((skippedSubsystemCount / totalSubsystems) * 100) : 100;

  const validCacheHitSubs = [...unchangedCacheHits, ...mutatedCacheHits];
  const cachedBytes = validCacheHitSubs.reduce((s, sub) => s + sub.totalBytes, 0);
  const cachedCoveredFiles = validCacheHitSubs.reduce((s, sub) => s + sub.fileCount, 0);
  const missBytes = stage1TargetSubsystems.reduce((s, sub) => s + sub.totalBytes, 0);
  const freshReadFiles = stage1TargetSubsystems.reduce((s, sub) => s + sub.fileCount, 0);
  const uncachedUnchangedCount = uncachedUnchangedSubsystems.length;
  const unscheduledColdSubsystemCount = Math.max(
    0,
    totalSubsystems - (validCacheHitSubs.length + stage1TargetSubsystems.length)
  );

  const longestChainByFile = new Map();
  for (const chain of allChains) {
    if (!chain || !Array.isArray(chain.path) || chain.path.length < 2) continue;
    const candidateFiles = new Set(chain.path);
    if (chain.sink && chain.sink.file) candidateFiles.add(chain.sink.file);
    if (chain.source && chain.source.file) candidateFiles.add(chain.source.file);
    for (const fPath of candidateFiles) {
      const prev = longestChainByFile.get(fPath);
      if (!prev || chain.path.length > prev.path.length) {
        longestChainByFile.set(fPath, chain);
      }
    }
  }

  const cachedBaselineAnomalies = [];
  for (const sub of unchangedCacheHits) {
    const dos = cachedMap[sub.id];
    if (!dos || !Array.isArray(dos.anomalies)) continue;
    for (const anom of dos.anomalies) {
      if (!anom || !anom.summary) continue;
      const locStr = String(anom.location || sub.id);
      const locFile = locStr.split(':')[0].trim();
      const matchedChain = locFile ? longestChainByFile.get(locFile) : null;
      const chainPath = matchedChain && Array.isArray(matchedChain.path) ? matchedChain.path : null;
      const rawSummary = String(anom.summary || '');
      const hasAllChainFiles =
        !chainPath || chainPath.every((hopFile) => rawSummary.includes(hopFile));
      const enrichedSummary =
        chainPath && !hasAllChainFiles
          ? `${rawSummary} (chain: ${chainPath.join(' -> ')})`
          : rawSummary;
      cachedBaselineAnomalies.push({
        subsystem: sub.id,
        domain: anom.domain || 'security',
        severity: anom.severity || 'medium',
        location: locStr,
        summary: sanitizeLineText(enrichedSummary, 640),
        ...(chainPath ? { chainPath } : {}),
      });
    }
  }

  const prChangedFileStats = [];
  for (const relPath of changedFiles) {
    const sub = fileToSub.get(relPath);
    const fObj = sub && Array.isArray(sub.files) ? sub.files.find((x) => x.relPath === relPath) : null;
    prChangedFileStats.push({
      file: relPath,
      subsystem: sub ? sub.id : null,
      lines: fObj && Number.isInteger(fObj.lines) ? fObj.lines : null,
      bytes: fObj && Number.isInteger(fObj.bytes) ? fObj.bytes : null,
    });
  }

  const stage1Plan = planStage1SubsystemWaves(stage0, {
    name: rawName,
    host,
    cwd: resolvedCwd,
    cacheObj,
    useCache,
    ...(hasColdUncachedSubsystems
      ? {
          orderedSubsystems: stage1TargetSubsystems,
          priorityTierBySubsystem,
        }
      : {
          onlySubsystems: mutatedSet,
        }),
    prChangedFilesBySubsystem: prChangedBySub,
    maxTurns: opts.maxTurns,
    writeArtifacts: shouldWriteArtifacts,
    env,
  });
  stage1Plan.routingStrategy = routingStrategy;
  stage1Plan.prioritySubsystems = prioritySubsystems;
  stage1Plan.baselineSweepSubsystems = baselineSweepSubsystemIds;
  stage1Plan.cacheSummary = {
    totalSubsystems,
    cacheHitCount,
    unchangedCacheHitCount: unchangedCacheHits.length,
    cacheMissCount,
    cacheHitRatePct,
    skippedSubsystemCount,
    skippedSubsystemRatePct,
    cachedBytes,
    missBytes,
    warmCachePresent,
    uncachedUnchangedCount,
    priorityShardCount: prioritySubsystems.length,
    baselineSweepShardCount: baselineSweepSubsystemIds.length,
    impactedSubsystems,
  };

  let stage2Plan;
  if (mutatedSet.size === 0 && !hasColdUncachedSubsystems) {
    const emptyStage2MicroSpark = evaluateMicroSparkDecision({
      taskType: 'audit',
      topology: 'funnel',
      hasTrustBoundary: false,
      crossSubsystemEdges: 0,
      assumptionPairs: 0,
      sparkFlag: explicitSparkMode,
      env: sparkEnv,
    });
    stage2Plan = {
      schemaVersion: FUNNEL_SCHEMA_VERSION,
      stage: 'stage2-specialists',
      name: rawName,
      host: stage1Plan.host,
      hasWebUi: false,
      coordinatorActivePersonas: ['flashmob'],
      coordinatorPluginDirs: stage1Plan.coordinatorPluginDirs || [],
      activePersonas: ['flashmob'],
      pluginDirs: stage1Plan.coordinatorPluginDirs || [],
      tier: 'dossier-funnel',
      feedMode: String(opts.feedMode || env.CREW_STAGE2_FEED_MODE || env.CREW_FEED_MODE || 'board-feed')
        .trim()
        .toLowerCase(),
      microSpark: emptyStage2MicroSpark,
      scopedSubsystems: [],
      dossierContextBytes: 0,
      maxPerSpecialistFeedBytes: 0,
      avgPerSpecialistFeedBytes: 0,
      dossierIndexPath: null,
      teamRollupPaths: [],
      briefFilesWritten: [],
      assumptionPairCount: 0,
      totalAgents: 0,
      waveCount: 0,
      boardPaths: [],
      waves: [],
    };
  } else if (hasColdUncachedSubsystems) {
    // Cold / partially uncached PR run: order subsystems diff-neighborhood-first (`mutated` -> `1-hop neighbors` -> `baseline`)
    // so For-You specialist feeds rank PR blast-radius chains #1 while keeping full-repo chains/dossiers reachable.
    const coldOrderedSubs = [
      ...stage1TargetSubsystems.map((sub) => {
        const tierBoost = mutatedSet.has(sub.id) ? 40 : impactedSet.has(sub.id) ? 20 : 0;
        return tierBoost > 0 ? { ...sub, riskScore: (Number(sub.riskScore) || 0) + tierBoost } : sub;
      }),
      ...validCacheHitSubs,
    ];
    const affectedIds = new Set(affectedChains.map((c) => c.id));
    const orderedChains = [
      ...affectedChains,
      ...allChains.filter((c) => !affectedIds.has(c.id)),
    ];
    const bypass = stage0.directBypassSignals || {};
    const coldStage0 = {
      ...stage0,
      subsystems: coldOrderedSubs,
      directBypassSignals: {
        ...bypass,
        sourceToSinkChains: orderedChains,
      },
    };
    const coldDossiers = {};
    for (const sub of validCacheHitSubs) {
      const cached = cachedMap[sub.id];
      if (cached) coldDossiers[sub.id] = cached;
    }
    const affectedChainPaths = [...new Set(affectedChains.flatMap((c) => c.path || []))];
    stage2Plan = planStage2SpecialistWaves(
      coldStage0,
      { dossiers: coldDossiers },
      {
        name: rawName,
        host: stage1Plan.host,
        cwd: resolvedCwd,
        graphPath: opts.graphPath,
        buckets: opts.buckets,
        personas: opts.personas,
        maxTurns: opts.maxTurns,
        feedMode: opts.feedMode,
        hasWebUi: stage0.hasWebUi,
        writeArtifacts: shouldWriteArtifacts,
        sparkMode: explicitSparkMode,
        prContext: {
          routingStrategy,
          baseRef: validatedBaseRef,
          changedFiles,
          mutatedSubsystems,
          neighborSubsystems,
          impactedSubsystems,
          prioritySubsystems,
          baselineSweepSubsystems: baselineSweepSubsystemIds,
          affectedChainCount: affectedChains.length,
          affectedChainPaths,
          cachedBaselineAnomalies,
        },
        env,
      }
    );
    stage2Plan.routingStrategy = routingStrategy;
    stage2Plan.prioritySubsystems = prioritySubsystems;
    stage2Plan.baselineSweepSubsystems = baselineSweepSubsystemIds;
    stage2Plan.scopedSubsystems = coldOrderedSubs.map((s) => s.id);
  } else {
    const scopedSubsystemsList = (stage0.subsystems || []).filter((s) => impactedSet.has(s.id));
    const scopedFileSet = new Set(scopedSubsystemsList.flatMap((s) => (s.files || []).map((f) => f.relPath)));
    const affectedChainPaths = [...new Set(affectedChains.flatMap((c) => c.path || []))];
    for (const p of affectedChainPaths) scopedFileSet.add(p);

    const scopedEdges = (stage0.crossSubsystemEdges || []).filter(
      (e) => impactedSet.has(e.from) || impactedSet.has(e.to)
    );
    const bypass = stage0.directBypassSignals || {};
    const scopedHasWebUi = detectHasWebUi(scopedSubsystemsList.flatMap((s) => s.files || []));

    const scopedStage0 = {
      ...stage0,
      totalFiles: scopedSubsystemsList.reduce((s, sub) => s + sub.fileCount, 0),
      totalBytes: scopedSubsystemsList.reduce((s, sub) => s + sub.totalBytes, 0),
      totalLines: scopedSubsystemsList.reduce((s, sub) => s + sub.totalLines, 0),
      hasWebUi: scopedHasWebUi,
      subsystemCount: scopedSubsystemsList.length,
      subsystems: scopedSubsystemsList,
      crossSubsystemEdges: scopedEdges,
      directBypassSignals: {
        trustBoundaryFiles: (bypass.trustBoundaryFiles || []).filter((p) => scopedFileSet.has(p)),
        sourceToSinkChains: affectedChains,
        criticalSinks: (bypass.criticalSinks || []).filter((s) => scopedFileSet.has(s.file)),
        cryptoSignals: (bypass.cryptoSignals || []).filter(
          (c) => impactedSet.has(c.subsystem) || scopedFileSet.has(c.file)
        ),
        topHubs: (bypass.topHubs || []).filter(
          (h) => impactedSet.has(h.subsystem) || scopedFileSet.has(h.relPath)
        ),
      },
    };

    const scopedDossiers = {};
    for (const sub of scopedSubsystemsList) {
      const cached = cachedMap[sub.id];
      if (useCache && cached && typeof cached === 'object' && cached.treeHash === sub.treeHash) {
        scopedDossiers[sub.id] = cached;
      } else if (cached && typeof cached === 'object' && Array.isArray(cached.assumptions) && cached.assumptions.length > 0) {
        // Carry forward pre-PR seam assumptions tagged for re-verification while marking summary as PR-mutated
        scopedDossiers[sub.id] = {
          subsystem: sub.id,
          treeHash: null,
          fileCount: sub.fileCount,
          totalBytes: sub.totalBytes,
          summary: `[MUTATED IN PR — READ CHANGED FILES ON DISK] ${(prChangedBySub.get(sub.id) || []).join(', ') || sub.label}`,
          contracts: cached.contracts || 're-verify against PR diff',
          invariants: 'stale treeHash — verify PR modifications directly',
          assumptions: cached.assumptions.map((a) => ({
            ...a,
            assumption: `[pre-PR seam] ${a.assumption}`,
          })),
          anomalies: [],
          coverageEntries: [],
        };
      }
    }

    stage2Plan = planStage2SpecialistWaves(
      scopedStage0,
      { dossiers: scopedDossiers },
      {
        name: rawName,
        host: stage1Plan.host,
        cwd: resolvedCwd,
        graphPath: opts.graphPath,
        buckets: opts.buckets,
        personas: opts.personas,
        maxTurns: opts.maxTurns,
        feedMode: opts.feedMode,
        hasWebUi: scopedHasWebUi,
        writeArtifacts: shouldWriteArtifacts,
        sparkMode: explicitSparkMode,
        prContext: {
          baseRef: validatedBaseRef,
          changedFiles,
          mutatedSubsystems,
          neighborSubsystems,
          impactedSubsystems,
          affectedChainCount: affectedChains.length,
          affectedChainPaths,
          cachedBaselineAnomalies,
        },
        env,
      }
    );
    stage2Plan.scopedSubsystems = impactedSubsystems;
  }

  const projectedCoveredBytes = cachedBytes + missBytes;
  const projectedByteCoveragePct =
    stage0.totalBytes > 0 ? round2((projectedCoveredBytes / stage0.totalBytes) * 100) : 100;

  return {
    schemaVersion: FUNNEL_SCHEMA_VERSION,
    stage: 'pr-plan',
    mode: 'incremental-pr-review',
    routingStrategy,
    name: rawName,
    host: stage1Plan.host,
    baseRef: validatedBaseRef,
    baseSha,
    headSha,
    hasWebUi: Boolean(stage2Plan.hasWebUi),
    prScope: {
      routingStrategy,
      changedFileCount: changedFiles.length,
      changedFiles,
      changedFileStats: prChangedFileStats,
      deletedFiles,
      mutatedSubsystems,
      neighborSubsystems,
      impactedSubsystems,
      prioritySubsystems,
      baselineSweepSubsystems: baselineSweepSubsystemIds,
      unchangedSubsystems,
      skippedSubsystemCount,
      affectedChainCount: affectedChains.length,
      affectedChains,
    },
    cacheSummary: {
      totalSubsystems,
      cacheHitCount,
      unchangedCacheHitCount: unchangedCacheHits.length,
      cacheMissCount,
      cacheHitRatePct,
      skippedSubsystemCount,
      skippedSubsystemRatePct,
      cachedBytes,
      missBytes,
      warmCachePresent,
      uncachedUnchangedCount,
      priorityShardCount: prioritySubsystems.length,
      baselineSweepShardCount: baselineSweepSubsystemIds.length,
      preservesFullRepoCoverage: unscheduledColdSubsystemCount === 0,
    },
    coveragePlan: {
      routingStrategy,
      totalRepoFiles: stage0.totalFiles,
      totalRepoBytes: stage0.totalBytes,
      cachedCoveredFiles,
      cachedCoveredBytes: cachedBytes,
      freshReadFiles,
      freshReadBytes: missBytes,
      priorityShardCount: prioritySubsystems.length,
      baselineSweepShardCount: baselineSweepSubsystemIds.length,
      projectedCoveredFiles: cachedCoveredFiles + freshReadFiles,
      projectedCoveredBytes,
      projectedByteCoveragePct,
      preservesFullRepoCoverage: unscheduledColdSubsystemCount === 0,
    },
    cachedBaselineAnomalyCount: cachedBaselineAnomalies.length,
    cachedBaselineAnomalies,
    ...(stage2Plan.microSpark ? { microSpark: stage2Plan.microSpark } : {}),
    stage1: stage1Plan,
    stage2: stage2Plan,
    coordinatorActivePersonas: stage1Plan.coordinatorActivePersonas || ['flashmob'],
    activePersonas: [
      ...new Set([...(stage1Plan.activePersonas || []), ...(stage2Plan.activePersonas || [])]),
    ],
  };
}

function planPrFunnelAudit(cwd, options = {}) {
  return planIncrementalPrReview(cwd, options);
}

/**
 * Cap an incremental PR review plan (`pr-plan`) JSON payload cleanly to `<= maxBytes`
 * (default `<= 8192` UTF-8 bytes) for CLI stdout.
 */
function capPrPlanOutput(prPlan, maxBytes = MAX_FUNNEL_OUTPUT_BYTES) {
  if (!prPlan || typeof prPlan !== 'object') return prPlan;
  const topCompactSpark = summarizeCompactMicroSpark(
    prPlan.microSpark || (prPlan.stage2 && prPlan.stage2.microSpark) || (prPlan.stage1 && prPlan.stage1.microSpark)
  );
  const stage1CompactSpark = prPlan.stage1 ? summarizeCompactMicroSpark(prPlan.stage1.microSpark) : null;
  const stage2CompactSpark = prPlan.stage2 ? summarizeCompactMicroSpark(prPlan.stage2.microSpark) : null;

  const buildCandidate = (fileLimit, subLimit, chainLimit, anomLimit, stageBudget) => {
    const scope = prPlan.prScope || {};
    const stage1Capped = prPlan.stage1
      ? {
          ...(prPlan.stage1.routingStrategy ? { routingStrategy: prPlan.stage1.routingStrategy } : {}),
          ...(Array.isArray(prPlan.stage1.prioritySubsystems)
            ? { prioritySubsystems: prPlan.stage1.prioritySubsystems.slice(0, subLimit) }
            : {}),
          ...(Array.isArray(prPlan.stage1.baselineSweepSubsystems)
            ? {
                baselineSweepSubsystemCount: prPlan.stage1.baselineSweepSubsystems.length,
                baselineSweepSubsystems: prPlan.stage1.baselineSweepSubsystems.slice(0, subLimit),
              }
            : {}),
          ...capFunnelPlanOutput(prPlan.stage1, stageBudget),
          ...(stage1CompactSpark ? { microSpark: stage1CompactSpark } : {}),
        }
      : null;
    const stage2Capped = prPlan.stage2
      ? {
          ...(prPlan.stage2.routingStrategy ? { routingStrategy: prPlan.stage2.routingStrategy } : {}),
          ...(prPlan.stage2.scopedSubsystems
            ? { scopedSubsystems: prPlan.stage2.scopedSubsystems.slice(0, subLimit) }
            : {}),
          ...capFunnelPlanOutput(prPlan.stage2, stageBudget),
          ...(stage2CompactSpark ? { microSpark: stage2CompactSpark } : {}),
        }
      : null;

    return {
      schemaVersion: prPlan.schemaVersion,
      stage: prPlan.stage,
      mode: prPlan.mode,
      ...(prPlan.routingStrategy ? { routingStrategy: prPlan.routingStrategy } : {}),
      name: prPlan.name,
      host: prPlan.host,
      baseRef: prPlan.baseRef,
      ...(prPlan.baseSha ? { baseSha: prPlan.baseSha.slice(0, 12) } : {}),
      ...(prPlan.headSha ? { headSha: prPlan.headSha.slice(0, 12) } : {}),
      hasWebUi: Boolean(prPlan.hasWebUi),
      ...(topCompactSpark ? { microSpark: topCompactSpark } : {}),
      prScope: {
        ...(scope.routingStrategy ? { routingStrategy: scope.routingStrategy } : {}),
        changedFileCount: scope.changedFileCount || 0,
        changedFiles: (scope.changedFiles || []).slice(0, fileLimit),
        ...(Array.isArray(scope.changedFileStats) && scope.changedFileStats.length > 0
          ? { changedFileStats: scope.changedFileStats.slice(0, Math.min(16, fileLimit)) }
          : {}),
        ...(Array.isArray(scope.deletedFiles) && scope.deletedFiles.length > 0
          ? { deletedFiles: scope.deletedFiles.slice(0, Math.min(8, fileLimit)) }
          : {}),
        mutatedSubsystems: (scope.mutatedSubsystems || []).slice(0, subLimit),
        neighborSubsystems: (scope.neighborSubsystems || []).slice(0, subLimit),
        impactedSubsystems: (scope.impactedSubsystems || []).slice(0, subLimit),
        ...(Array.isArray(scope.prioritySubsystems)
          ? { prioritySubsystems: scope.prioritySubsystems.slice(0, subLimit) }
          : {}),
        ...(Array.isArray(scope.baselineSweepSubsystems)
          ? {
              baselineSweepSubsystemCount: scope.baselineSweepSubsystems.length,
              baselineSweepSubsystems: scope.baselineSweepSubsystems.slice(0, subLimit),
            }
          : {}),
        unchangedSubsystemCount: (scope.unchangedSubsystems || []).length,
        skippedSubsystemCount: scope.skippedSubsystemCount || 0,
        affectedChainCount: scope.affectedChainCount || 0,
        affectedChains: (scope.affectedChains || []).slice(0, chainLimit).map((c) => ({
          id: c.id,
          crossSubsystem: c.crossSubsystem,
          subsystems: c.subsystems,
          source: `${c.source.file}:${c.source.line}(${c.source.kind})`,
          sink: `${c.sink.file}:${c.sink.line}(${c.sink.kind}/${c.sink.severity})`,
          hops: c.hopCount,
        })),
      },
      cacheSummary: prPlan.cacheSummary,
      coveragePlan: prPlan.coveragePlan,
      cachedBaselineAnomalyCount: prPlan.cachedBaselineAnomalyCount || 0,
      ...(anomLimit > 0 && Array.isArray(prPlan.cachedBaselineAnomalies) && prPlan.cachedBaselineAnomalies.length > 0
        ? { cachedBaselineAnomalies: prPlan.cachedBaselineAnomalies.slice(0, anomLimit) }
        : {}),
      stage1: stage1Capped,
      stage2: stage2Capped,
      coordinatorActivePersonas: prPlan.coordinatorActivePersonas || ['flashmob'],
      activePersonas: prPlan.activePersonas || [],
      outputCapped: true,
    };
  };

  const attempts = [
    [32, 32, 10, 8, 2200],
    [20, 24, 6, 4, 1600],
    [12, 16, 4, 2, 1100],
    [8, 12, 2, 0, 750],
    [4, 8, 0, 0, 480],
    [0, 4, 0, 0, 320],
  ];

  for (const [fLim, sLim, cLim, aLim, sBud] of attempts) {
    const cand = buildCandidate(fLim, sLim, cLim, aLim, sBud);
    if (Buffer.byteLength(JSON.stringify(cand), 'utf8') <= maxBytes) {
      return cand;
    }
  }
  const fallback = buildCandidate(0, 0, 0, 0, 240);
  if (Buffer.byteLength(JSON.stringify(fallback), 'utf8') <= maxBytes) {
    return fallback;
  }
  return {
    schemaVersion: prPlan.schemaVersion,
    stage: prPlan.stage,
    mode: prPlan.mode,
    name: typeof prPlan.name === 'string' ? prPlan.name.slice(0, 64) : prPlan.name,
    host: prPlan.host,
    baseRef: prPlan.baseRef,
    hasWebUi: Boolean(prPlan.hasWebUi),
    ...(topCompactSpark ? { microSpark: topCompactSpark } : {}),
    stage1: prPlan.stage1
      ? { stage: prPlan.stage1.stage, waveCount: prPlan.stage1.waveCount || 0, ...(stage1CompactSpark ? { microSpark: stage1CompactSpark } : {}), outputCapped: true }
      : null,
    stage2: prPlan.stage2
      ? { stage: prPlan.stage2.stage, waveCount: prPlan.stage2.waveCount || 0, ...(stage2CompactSpark ? { microSpark: stage2CompactSpark } : {}), outputCapped: true }
      : null,
    outputCapped: true,
  };
}

function mapStage0SubsystemsToon(subsystems) {
  return (subsystems || []).map((s) => ({
    id: s.id,
    label: s.label,
    treeHash: String(s.treeHash || '').slice(0, 16),
    fileCount: s.fileCount,
    totalBytes: s.totalBytes,
    riskScore: s.riskScore,
    sources: s.sourceCount,
    sinks: s.sinkCount,
    crypto: s.cryptoCount,
    trustBoundaries: (s.trustBoundaryFiles || []).length,
  }));
}

function toToonStage0Output(stage0, cacheDiff = null) {
  if (!stage0 || typeof stage0 !== 'object') return stage0;
  const allEdges = stage0.crossSubsystemEdges || [];
  const chains = (stage0.directBypassSignals && stage0.directBypassSignals.sourceToSinkChains) || [];
  const keptEdges = allEdges.slice(0, 24);
  const keptChains = chains.slice(0, 16);
  const omittedRows = Math.max(0, allEdges.length - keptEdges.length) + Math.max(0, chains.length - keptChains.length);
  const cache = cacheDiff
    ? {
        totalSubsystems: cacheDiff.totalSubsystems,
        cacheHitCount: cacheDiff.cacheHitCount,
        cacheMissCount: cacheDiff.cacheMissCount,
        cacheHitRatePct: cacheDiff.cacheHitRatePct,
      }
    : null;
  return {
    schemaVersion: stage0.schemaVersion,
    stage: stage0.stage,
    graphSource: stage0.graphSource,
    ...(stage0.graphPath ? { graphPath: stage0.graphPath } : {}),
    maxSubsystemKb: stage0.maxSubsystemKb,
    totalFiles: stage0.totalFiles,
    totalBytes: stage0.totalBytes,
    totalLines: stage0.totalLines,
    hasWebUi: Boolean(stage0.hasWebUi),
    subsystemCount: stage0.subsystemCount,
    crossSubsystemEdgeCount: allEdges.length,
    sourceToSinkChainCount: chains.length,
    ...(cache ? { cache } : {}),
    subsystems: mapStage0SubsystemsToon(stage0.subsystems),
    topCrossSubsystemEdges: keptEdges.map((e) => ({ from: e.from, to: e.to, weight: e.weight })),
    topSourceToSinkChains: keptChains.map((c) => ({
      id: c.id,
      crossSubsystem: Boolean(c.crossSubsystem),
      source: `${c.source.file}:${c.source.line}(${c.source.kind})`,
      sink: `${c.sink.file}:${c.sink.line}(${c.sink.kind}/${c.sink.severity})`,
      hops: c.hopCount,
    })),
    truncated: Boolean(stage0.truncated) || omittedRows > 0,
    omittedRows,
  };
}

function capStage0Toon(stage0, maxBytes = MAX_FUNNEL_OUTPUT_BYTES - 1, cacheDiff = null) {
  const { capToonPayload } = loadToonFormatLazy();
  return capToonPayload(toToonStage0Output(stage0, cacheDiff), maxBytes, { minTabularRows: 1 });
}

function extractFlatToonWavesAndSlices(srcWaves) {
  const hasAnyPlanPath = srcWaves.some((w) => Boolean(w && w.planPath));
  const waves = [];
  const rawSlices = [];
  const skillPaths = {};
  let hasAnyShardList = false;
  let hasAnyBriefPath = false;
  for (const w of srcWaves) {
    if (!w) continue;
    const waveMaxTurns = Number.isInteger(w.recommendedMaxTurns) ? w.recommendedMaxTurns : 0;
    const targets = Array.isArray(w.subsystems)
      ? w.subsystems.join(' ')
      : Array.isArray(w.personas)
        ? w.personas.join(' ')
        : '';
    waves.push({
      stage: w.stage,
      wave: w.wave,
      flashmob: w.flashmob,
      boardPath: w.boardPath,
      ...(hasAnyPlanPath ? { planPath: w.planPath || '' } : {}),
      sliceCount: w.sliceCount,
      recommendedMaxTurns: waveMaxTurns,
      targets,
    });
    const members = Array.isArray(w.members)
      ? w.members
      : ((w.plan && w.plan.members) || []);
    for (const m of members) {
      if (!m || m.kind === 'monitor') continue;
      if (m.skill && m.skillPath && !Object.hasOwn(skillPaths, m.skill)) {
        skillPaths[m.skill] = m.skillPath;
      }
      if (m.shardListPath) hasAnyShardList = true;
      if (m.briefPath) hasAnyBriefPath = true;
      rawSlices.push({ w, m, waveMaxTurns });
    }
  }
  const slices = rawSlices.map(({ w, m, waveMaxTurns }) => ({
    wave: w.wave,
    handle: m.handle,
    kind: m.kind,
    personaId: m.personaId,
    skill: m.skill,
    turns: Number.isInteger(m.recommendedMaxTurns) ? m.recommendedMaxTurns : waveMaxTurns,
    ...(hasAnyShardList ? { shardListPath: m.shardListPath || '' } : {}),
    ...(hasAnyBriefPath ? { briefPath: m.briefPath || '' } : {}),
  }));
  return { waves, slices, skillPaths };
}

function compactCacheSummaryForToon(cs) {
  if (!cs || typeof cs !== 'object') return null;
  return {
    totalSubsystems: cs.totalSubsystems,
    cacheHitCount: cs.cacheHitCount,
    cacheMissCount: cs.cacheMissCount,
    cacheHitRatePct: cs.cacheHitRatePct,
    cachedBytes: cs.cachedBytes,
    missBytes: cs.missBytes,
  };
}

function toToonFunnelPlan(planObj) {
  if (!planObj || typeof planObj !== 'object') return planObj;
  const compactSpark = summarizeCompactMicroSpark(planObj.microSpark);
  const cacheSummary = compactCacheSummaryForToon(planObj.cacheSummary);
  const { waves, slices, skillPaths } = extractFlatToonWavesAndSlices(Array.isArray(planObj.waves) ? planObj.waves : []);
  const shardCnt = Array.isArray(planObj.shardFilesWritten) ? planObj.shardFilesWritten.length : 0;
  const briefCnt = Array.isArray(planObj.briefFilesWritten) ? planObj.briefFilesWritten.length : 0;
  return {
    schemaVersion: planObj.schemaVersion,
    stage: planObj.stage,
    name: planObj.name,
    host: planObj.host,
    ...(typeof planObj.hasWebUi === 'boolean' ? { hasWebUi: planObj.hasWebUi } : {}),
    ...(planObj.tier ? { tier: planObj.tier } : {}),
    ...(planObj.feedMode ? { feedMode: planObj.feedMode } : {}),
    ...(compactSpark ? { microSpark: compactSpark } : {}),
    ...(typeof planObj.dossierContextBytes === 'number' ? { dossierContextBytes: planObj.dossierContextBytes } : {}),
    ...(typeof planObj.maxPerSpecialistFeedBytes === 'number' ? { maxPerSpecialistFeedBytes: planObj.maxPerSpecialistFeedBytes } : {}),
    ...(typeof planObj.avgPerSpecialistFeedBytes === 'number' ? { avgPerSpecialistFeedBytes: planObj.avgPerSpecialistFeedBytes } : {}),
    ...(planObj.dossierIndexPath ? { dossierIndexPath: planObj.dossierIndexPath } : {}),
    ...(typeof planObj.assumptionPairCount === 'number' ? { assumptionPairCount: planObj.assumptionPairCount } : {}),
    ...(cacheSummary ? { cacheSummary } : {}),
    ...(typeof planObj.totalSlices === 'number' ? { totalSlices: planObj.totalSlices } : {}),
    ...(typeof planObj.totalAgents === 'number' ? { totalAgents: planObj.totalAgents } : {}),
    ...(typeof planObj.candidateCount === 'number' ? { candidateCount: planObj.candidateCount } : {}),
    waveCount: planObj.waveCount,
    ...(shardCnt > 0 ? { shardFilesWrittenCount: shardCnt } : {}),
    ...(briefCnt > 0 ? { briefFilesWrittenCount: briefCnt } : {}),
    coordinatorActivePersonas: planObj.coordinatorActivePersonas || ['flashmob'],
    activePersonas: planObj.activePersonas || [],
    ...(Object.keys(skillPaths).length > 0 ? { skillPaths } : {}),
    waves,
    slices,
    truncated: false,
    omittedRows: 0,
  };
}

function capFunnelPlanToon(planObj, maxBytes = MAX_FUNNEL_OUTPUT_BYTES - 1) {
  const { capToonPayload } = loadToonFormatLazy();
  return capToonPayload(toToonFunnelPlan(planObj), maxBytes, { minTabularRows: 1 });
}

function compactCoveragePlanForToon(cov) {
  if (!cov || typeof cov !== 'object') return null;
  return {
    totalRepoFiles: cov.totalRepoFiles,
    totalRepoBytes: cov.totalRepoBytes,
    cachedCoveredFiles: cov.cachedCoveredFiles,
    freshReadFiles: cov.freshReadFiles,
    projectedByteCoveragePct: cov.projectedByteCoveragePct,
    preservesFullRepoCoverage: Boolean(cov.preservesFullRepoCoverage),
  };
}

function mapPrChainsAndAnomaliesToon(scope, anomalies) {
  const allChains = scope.affectedChains || [];
  const affectedChains = allChains.slice(0, 12).map((c) => ({
    id: c.id,
    crossSubsystem: Boolean(c.crossSubsystem),
    subsystems: (c.subsystems || []).join('+'),
    source: `${c.source.file}:${c.source.line}(${c.source.kind})`,
    sink: `${c.sink.file}:${c.sink.line}(${c.sink.kind}/${c.sink.severity})`,
    hops: c.hopCount,
  }));
  const allAnoms = anomalies || [];
  const cachedBaselineAnomalies = allAnoms.slice(0, 12).map((a) => ({
    subsystem: a.subsystem || '',
    domain: a.domain || '',
    severity: a.severity || 'medium',
    location: a.location || '',
    summary: a.summary || '',
  }));
  const omitted = Math.max(0, allChains.length - affectedChains.length) + Math.max(0, allAnoms.length - cachedBaselineAnomalies.length);
  return { affectedChains, cachedBaselineAnomalies, omitted };
}

function toToonPrPlan(prPlan) {
  if (!prPlan || typeof prPlan !== 'object') return prPlan;
  const scope = prPlan.prScope || {};
  const topCompactSpark = summarizeCompactMicroSpark(
    prPlan.microSpark || (prPlan.stage2 && prPlan.stage2.microSpark) || (prPlan.stage1 && prPlan.stage1.microSpark)
  );
  const s1 = prPlan.stage1 ? extractFlatToonWavesAndSlices(prPlan.stage1.waves || []) : { waves: [], slices: [] };
  const s2 = prPlan.stage2 ? extractFlatToonWavesAndSlices(prPlan.stage2.waves || []) : { waves: [], slices: [] };
  const { affectedChains, cachedBaselineAnomalies, omitted } = mapPrChainsAndAnomaliesToon(scope, prPlan.cachedBaselineAnomalies);
  const changedFileStats = (scope.changedFileStats || []).map((f) => ({
    file: f.file, subsystem: f.subsystem || '', lines: Number.isInteger(f.lines) ? f.lines : 0, bytes: Number.isInteger(f.bytes) ? f.bytes : 0,
  }));
  const cacheSummary = compactCacheSummaryForToon(prPlan.cacheSummary);
  const coveragePlan = compactCoveragePlanForToon(prPlan.coveragePlan);
  return {
    schemaVersion: prPlan.schemaVersion,
    stage: prPlan.stage,
    mode: prPlan.mode,
    ...(prPlan.routingStrategy ? { routingStrategy: prPlan.routingStrategy } : {}),
    name: prPlan.name,
    host: prPlan.host,
    baseRef: prPlan.baseRef,
    ...(prPlan.baseSha ? { baseSha: prPlan.baseSha.slice(0, 12) } : {}),
    ...(prPlan.headSha ? { headSha: prPlan.headSha.slice(0, 12) } : {}),
    hasWebUi: Boolean(prPlan.hasWebUi),
    ...(topCompactSpark ? { microSpark: topCompactSpark } : {}),
    changedFileCount: scope.changedFileCount || 0,
    changedFileStats,
    ...(Array.isArray(scope.deletedFiles) && scope.deletedFiles.length > 0 ? { deletedFiles: scope.deletedFiles } : {}),
    mutatedSubsystems: scope.mutatedSubsystems || [],
    neighborSubsystems: scope.neighborSubsystems || [],
    impactedSubsystems: scope.impactedSubsystems || [],
    affectedChainCount: scope.affectedChainCount || 0,
    affectedChains,
    ...(cacheSummary ? { cacheSummary } : {}),
    ...(coveragePlan ? { coveragePlan } : {}),
    cachedBaselineAnomalyCount: prPlan.cachedBaselineAnomalyCount || 0,
    ...(cachedBaselineAnomalies.length > 0 ? { cachedBaselineAnomalies } : {}),
    stage1Waves: s1.waves, stage1Slices: s1.slices, stage2Waves: s2.waves, stage2Slices: s2.slices,
    coordinatorActivePersonas: prPlan.coordinatorActivePersonas || ['flashmob'],
    activePersonas: prPlan.activePersonas || [],
    truncated: omitted > 0, omittedRows: omitted,
  };
}

function capPrPlanToon(prPlan, maxBytes = MAX_FUNNEL_OUTPUT_BYTES - 1) {
  const { capToonPayload } = loadToonFormatLazy();
  return capToonPayload(toToonPrPlan(prPlan), maxBytes, { minTabularRows: 1 });
}

module.exports = {
  FUNNEL_SCHEMA_VERSION,
  DOSSIER_CACHE_SCHEMA,
  MAX_FUNNEL_OUTPUT_BYTES,
  DEFAULT_AUTO_FUNNEL_MIN_BYTES,
  DEFAULT_AUTO_FUNNEL_MIN_SHARDS,
  DEFAULT_MAX_SUBSYSTEM_KB,
  DEFAULT_MAX_DOSSIER_CONTEXT_BYTES,
  DOSSIER_FORMAT_TEMPLATE,
  EDGE_ASSUMPTION_FORMAT_TEMPLATE,
  ANOMALY_FORMAT_TEMPLATE,
  VERIFY_FINDING_FORMAT_TEMPLATE,
  FUNNEL_BOARD_HYGIENE_DIRECTIVE,
  shouldPromoteToFunnel,
  extractStaticImportSpecifiers,
  resolveImportToRepoFile,
  scanStaticFileSignals,
  loadStage0Graph,
  runStage0Index,
  loadDossierCache,
  saveDossierCache,
  diffDossierCache,
  planStage1SubsystemWaves,
  parseDossiersFromBoards,
  ingestStage1Boards,
  detectCrossSubsystemAssumptionPairs,
  planStage2SpecialistWaves,
  planStage3VerifierWave,
  parseVerifyFindingsFromBoards,
  aggregateFunnelReport,
  summarizeCompactMicroSpark,
  planFunnelAudit,
  planIncrementalPrReview,
  planPrFunnelAudit,
  capStage0Output,
  capFunnelPlanOutput,
  capPrPlanOutput,
  toToonStage0Output,
  capStage0Toon,
  toToonFunnelPlan,
  capFunnelPlanToon,
  toToonPrPlan,
  capPrPlanToon,
};
