'use strict';
/**
 * Zero-dependency Slice-Bounded Deterministic Post-Edit Autofix & Manifest Lockstep Checker
 * (`lib/autofix-hook.js`) for CrewFlashMob (`crew-flashmob autofix`, Idea #7).
 *
 * Eliminates mechanical formatting pushback rounds, trailing-whitespace/import churn,
 * and Crew plugin manifest version drift at `$0.00` LLM token cost while preserving
 * strict slice isolation and enclave safety:
 *   1. Strictly scoped to explicit `--files <p1,p2>` and/or modified files within a
 *      declared writer slice's `member.owns` (verified via `lib/slice-audit.js` +
 *      `assertNoAncestorSymlinks` — NEVER formats or touches files outside `member.owns`
 *      or follows symlinks).
 *   2. Auto-detects locally installed formatters without downloading anything
 *      (`--enclave` safe, shell-free `execFileSync` argv invocations only, `shell: false`,
 *      scrubbed child environment, bounded timeout):
 *        - JS/TS: local `node_modules/.bin/eslint --fix` and `node_modules/.bin/prettier --write`
 *          (only when corresponding project configuration exists in the repository).
 *        - Rust: `rustfmt` on `PATH` (only when `.rs` files are in target scope).
 *        - Python: `ruff check --fix` and `ruff format` (only when `.py`/`.pyi` files are in scope).
 *        - Crew plugin repos: optional `--check-manifests` (read-only lockstep version check
 *          across all 11 Crew plugin manifests without silent surprises) and explicit opt-in
 *          `--sync-manifests` (slice-bounded atomic lockstep sync).
 *   3. Supports `--dry-run` (reports which files would change without mutating contents or mtimes).
 *   4. Emits `<= 8192` UTF-8 bytes JSON `{ ok, filesChecked, filesFormatted[], toolsRun[], skippedReasons[], elapsedMs }`.
 */

const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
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
  readRegularFileBounded,
  scrubWorkstationHomePath,
  writeAtomicNoFollow,
} = require('./fs-safe');
const {
  MAX_SLICE_AUDIT_OUTPUT_BYTES,
  auditSliceChanges,
  collectChangedPaths,
} = require('./slice-audit');

let graphOwnerMod = null;
function loadGraphOwnerLazy() {
  if (!graphOwnerMod) {
    graphOwnerMod = require('./graph-owner');
  }
  return graphOwnerMod;
}

const AUTOFIX_SCHEMA_VERSION = 1;
const MAX_AUTOFIX_OUTPUT_BYTES = 8192;
const MIN_AUTOFIX_MAX_BYTES = 512;

const DEFAULT_TOOL_TIMEOUT_MS = 15000;
const MIN_TOOL_TIMEOUT_MS = 50;
const MAX_TOOL_TIMEOUT_MS = 120000;

const MAX_PLAN_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CONFIG_FILE_BYTES = 512 * 1024;
const MAX_MANIFEST_FILE_BYTES = 512 * 1024;
const MAX_TARGET_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOOL_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_REASON_LENGTH = 220;

const JS_TS_EXTENSIONS = new Set([
  '.js',
  '.cjs',
  '.mjs',
  '.jsx',
  '.ts',
  '.cts',
  '.mts',
  '.tsx',
]);

const RUST_EXTENSIONS = new Set(['.rs']);
const PYTHON_EXTENSIONS = new Set(['.py', '.pyi']);

const PRETTIER_CONFIG_FILES = Object.freeze([
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.json5',
  '.prettierrc.yaml',
  '.prettierrc.yml',
  '.prettierrc.toml',
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.mjs',
  'prettier.config.js',
  'prettier.config.cjs',
  'prettier.config.mjs',
  'prettier.config.ts',
]);

const ESLINT_CONFIG_FILES = Object.freeze([
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  'eslint.config.mts',
  'eslint.config.cts',
  '.eslintrc',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.eslintrc.yaml',
  '.eslintrc.yml',
  '.eslintrc.json',
]);

/**
 * Standard 11 versioned manifests in a Crew plugin repository (`AGENTS.md` lockstep invariant).
 */
const CREW_MANIFEST_SPECS = Object.freeze([
  { file: 'package.json', fields: ['version'], markerOnly: false },
  { file: 'plugin.json', fields: ['version'], markerOnly: true },
  { file: 'crew-persona.json', fields: ['version'], markerOnly: true },
  { file: 'gemini-extension.json', fields: ['version'], markerOnly: true },
  { file: '.claude-plugin/plugin.json', fields: ['version'], markerOnly: true },
  { file: '.claude-plugin/marketplace.json', fields: ['plugins[0].version'], markerOnly: true },
  { file: '.codex-plugin/plugin.json', fields: ['version'], markerOnly: true },
  { file: '.cursor-plugin/plugin.json', fields: ['version'], markerOnly: true },
  { file: '.cursor-plugin/marketplace.json', fields: ['version', 'plugins[0].version'], markerOnly: true },
  { file: '.grok-plugin/marketplace.json', fields: ['plugins[0].version'], markerOnly: true },
  { file: '.github/plugin/plugin.json', fields: ['version'], markerOnly: true },
]);

const SCRUBBED_TOOL_ENV_EXACT = new Set([
  'node_options',
  'bash_env',
  'env',
  'ssh_askpass',
  'pager',
  'editor',
  'visual',
]);

const SCRUBBED_ENCLAVE_PROXY_VARS = new Set([
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'ftp_proxy',
]);

function round2(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  const r = Math.round(value * 100) / 100;
  return Object.is(r, -0) ? 0 : r;
}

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

function isEnclaveEnv(env = process.env, explicitFlag = false) {
  if (explicitFlag === true) return true;
  if (!env || typeof env !== 'object') return false;
  const raw = String(env.CREW_ENCLAVE || env.CIPHERPUNK_ENCLAVE || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'yes';
}

function trimTrailingPathSeparators(str) {
  let end = str.length;
  while (end > 0 && (str[end - 1] === '/' || str[end - 1] === '\\')) {
    end -= 1;
  }
  return end === str.length ? str : str.slice(0, end);
}

function sanitizeReason(raw, resolvedRoot, env = process.env) {
  let text = String(raw ?? '').trim();
  if (!text) return '';
  if (typeof resolvedRoot === 'string' && resolvedRoot.length > 1) {
    const rootTrimmed = trimTrailingPathSeparators(resolvedRoot);
    if (text.includes(`${rootTrimmed}/`)) {
      text = text.split(`${rootTrimmed}/`).join('');
    }
    if (text.includes(`${rootTrimmed}\\`)) {
      text = text.split(`${rootTrimmed}\\`).join('');
    }
    if (text.includes(rootTrimmed)) {
      text = text.split(rootTrimmed).join('.');
    }
  }
  text = scrubWorkstationHomePath(text, env, { scrubTmpDir: true });
  let clean = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text.charCodeAt(i);
    clean += c <= 0x1f || c === 0x7f ? ' ' : text[i];
    if (clean.length > MAX_REASON_LENGTH) break;
  }
  clean = clean.replace(/\s+/g, ' ').trim();
  if (clean.length <= MAX_REASON_LENGTH) return clean;
  return `${clean.slice(0, MAX_REASON_LENGTH - 3)}...`;
}

function isCrewOperationalPath(normRelPath) {
  if (typeof normRelPath !== 'string' || !normRelPath) return false;
  const lower = normRelPath.toLowerCase();
  return lower === '.crew' || lower.startsWith('.crew/');
}

function isPathOwnedByEntry(normPath, ownedPath) {
  if (!normPath || !ownedPath) return false;
  if (!pathsConflict(normPath, ownedPath)) return false;
  const target = normPath.toLowerCase();
  const owner = ownedPath.toLowerCase();
  return target === owner || target.startsWith(`${owner}/`);
}

function validateRepoRoot(rawCwd) {
  if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.includes('\0')) {
    throw new FlashmobError('BadPath', 'Invalid --cwd: expected non-empty directory path without null bytes');
  }
  assertNoAncestorSymlinks(rawCwd, 'working directory');
  const resolved = path.resolve(rawCwd);
  const st = assertNotSymlinkIfExists(resolved, 'working directory');
  if (!st || !st.isDirectory()) {
    throw new FlashmobError('BadPath', `Working directory not found or not a directory: ${rawCwd}`);
  }
  return resolved;
}

function normalizeAutofixPlanInput(planInput) {
  if (!planInput || typeof planInput !== 'object' || Array.isArray(planInput)) {
    throw new FlashmobError('BadPlan', 'Invalid --plan: expected a flashmob plan object');
  }
  if (Array.isArray(planInput.members) && planInput.members.length > 0) {
    return planInput;
  }
  if (Array.isArray(planInput.slices) && planInput.slices.length > 0) {
    return planFlashmob({
      ...planInput,
      host: typeof planInput.host === 'string' && planInput.host.trim() ? planInput.host : 'claude',
    });
  }
  throw new FlashmobError('BadPlan', 'Invalid --plan: expected plan.members[] or request.slices[]');
}

function parseExplicitFilesInput(filesOption) {
  if (filesOption === undefined || filesOption === null) return null;
  const rawItems = [];
  if (Array.isArray(filesOption)) {
    for (const entry of filesOption) {
      if (typeof entry !== 'string') {
        throw new FlashmobError('BadFiles', 'Invalid --files entry: expected string file path');
      }
      for (const token of entry.split(',')) {
        const trimmed = token.trim();
        if (trimmed) rawItems.push(trimmed);
      }
    }
  } else if (typeof filesOption === 'string') {
    for (const token of filesOption.split(',')) {
      const trimmed = token.trim();
      if (trimmed) rawItems.push(trimmed);
    }
  } else {
    throw new FlashmobError('BadFiles', 'Invalid --files option: expected comma-separated string or string[]');
  }
  return rawItems;
}

/**
 * Validate and canonicalize an explicit file path argument so that:
 * - No null bytes, control chars, `..` traversal, or leading `-` CLI flags pass.
 * - Absolute paths outside `resolvedRoot` are rejected.
 * - Every ancestor component and leaf is checked via `assertNoAncestorSymlinks` / `assertNotSymlinkIfExists`
 *   BEFORE any formatter or file read occurs.
 */
function resolveAndValidateCandidatePath(rawFile, resolvedRoot) {
  if (typeof rawFile !== 'string' || !rawFile.trim() || rawFile.includes('\0') || hasControlChars(rawFile)) {
    throw new FlashmobError('BadFiles', 'Invalid target file path: expected non-empty path without control characters');
  }
  const trimmed = rawFile.trim();
  if (hasDotDotSegment(trimmed)) {
    throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in target file: ${trimmed}`);
  }

  let relCandidate;
  let absCandidate;
  if (path.isAbsolute(trimmed)) {
    assertNoAncestorSymlinks(trimmed, 'target file');
    absCandidate = path.resolve(trimmed);
    const rel = path.relative(resolvedRoot, absCandidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new FlashmobError('PathTraversal', `Refusing target file outside working directory: ${trimmed}`);
    }
    relCandidate = rel.split(path.sep).join('/');
  } else {
    const strippedLeadingDot = trimmed.startsWith('./') || trimmed.startsWith('.\\')
      ? trimmed.slice(2)
      : trimmed;
    absCandidate = path.resolve(resolvedRoot, strippedLeadingDot);
    const rel = path.relative(resolvedRoot, absCandidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new FlashmobError('PathTraversal', `Refusing target file outside working directory: ${trimmed}`);
    }
    relCandidate = rel.split(path.sep).join('/');
  }

  const cleanedSegments = [];
  for (const part of relCandidate.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      throw new FlashmobError('PathTraversal', `Refusing path traversal ("..") in target file: ${trimmed}`);
    }
    if (part.startsWith('-')) {
      throw new FlashmobError('BadFiles', `Refusing flag-like target path segment: ${relCandidate}`);
    }
    cleanedSegments.push(part);
  }
  if (cleanedSegments.length === 0) {
    throw new FlashmobError('BadFiles', `Invalid relative target file path: ${trimmed}`);
  }
  const joinedRel = cleanedSegments.join('/');
  const normRel = normalizePath(joinedRel) || joinedRel;

  assertNoAncestorSymlinks(absCandidate, 'target file', resolvedRoot);
  const st = assertNotSymlinkIfExists(absCandidate, 'target file');
  return {
    normRel,
    absPath: absCandidate,
    stat: st,
  };
}

function buildScrubbedToolEnv(baseEnv = process.env, { enclave = false } = {}) {
  const src = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  const out = {};
  for (const [key, val] of Object.entries(src)) {
    if (val === undefined || val === null) continue;
    const lower = key.toLowerCase();
    if (
      lower.startsWith('git_') ||
      lower.startsWith('dyld_') ||
      lower.startsWith('ld_') ||
      lower.startsWith('npm_config_') ||
      SCRUBBED_TOOL_ENV_EXACT.has(lower)
    ) {
      continue;
    }
    if (enclave && SCRUBBED_ENCLAVE_PROXY_VARS.has(lower)) {
      continue;
    }
    out[key] = String(val);
  }
  out.CI = '1';
  out.NO_COLOR = '1';
  out.FORCE_COLOR = '0';
  out.DO_NOT_TRACK = '1';
  if (enclave) {
    out.NO_PROXY = '*';
    out.CREW_ENCLAVE = '1';
  }
  return out;
}

/**
 * Execute a local formatter binary strictly via `execFileSync` with `shell: false`,
 * bounded timeout, and scrubbed environment. Never invokes a shell.
 */
function runFormatterExecFile(binaryPath, argv, { cwd, env, timeoutMs }) {
  try {
    const stdout = execFileSync(binaryPath, argv, {
      cwd,
      env,
      encoding: 'utf8',
      shell: false,
      timeout: timeoutMs,
      maxBuffer: MAX_TOOL_OUTPUT_BYTES,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    return {
      ok: true,
      status: 0,
      code: null,
      signal: null,
      timedOut: false,
      stdout: String(stdout || ''),
      stderr: '',
    };
  } catch (err) {
    const status = typeof err.status === 'number' ? err.status : null;
    const code = typeof err.code === 'string' ? err.code : null;
    const signal = typeof err.signal === 'string' ? err.signal : null;
    const timedOut = code === 'ETIMEDOUT' || signal === 'SIGTERM' && status === null;
    return {
      ok: false,
      status,
      code,
      signal,
      timedOut,
      stdout: Buffer.isBuffer(err.stdout) ? err.stdout.toString('utf8') : String(err.stdout || ''),
      stderr: Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf8') : String(err.stderr || ''),
      message: typeof err.message === 'string' ? err.message : 'Formatter execution failed',
    };
  }
}

function readPackageJsonIfRegular(resolvedRoot) {
  const pkgPath = path.join(resolvedRoot, 'package.json');
  assertNoAncestorSymlinks(pkgPath, 'package.json', resolvedRoot);
  const st = assertNotSymlinkIfExists(pkgPath, 'package.json');
  if (!st || !st.isFile()) return null;
  try {
    const raw = readRegularFileBounded(pkgPath, MAX_CONFIG_FILE_BYTES, 'package.json', resolvedRoot);
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hasAnyProjectConfigFile(resolvedRoot, candidateRelFiles, pkgJsonKey, cachedPkg) {
  for (let i = 0; i < candidateRelFiles.length; i += 1) {
    const rel = candidateRelFiles[i];
    const abs = path.join(resolvedRoot, rel);
    assertNoAncestorSymlinks(abs, `${rel} config`, resolvedRoot);
    const st = assertNotSymlinkIfExists(abs, `${rel} config`);
    if (st && st.isFile()) {
      return rel;
    }
  }
  if (pkgJsonKey && cachedPkg && Object.prototype.hasOwnProperty.call(cachedPkg, pkgJsonKey)) {
    return `package.json#${pkgJsonKey}`;
  }
  return null;
}

/**
 * Resolve `node_modules/.bin/<toolName>` inside `resolvedRoot` without downloading anything.
 * Accepts npm's internal relative symlink (`node_modules/.bin/prettier -> ../prettier/...`)
 * ONLY when `realpathSync` resolves strictly inside `<resolvedRoot>/node_modules/` and is a
 * regular file; fails closed on any symlink escaping `node_modules/`.
 */
function resolveLocalNodeModuleBinary(resolvedRoot, toolName) {
  const nodeModulesDir = path.join(resolvedRoot, 'node_modules');
  const nmStat = assertNotSymlinkIfExists(nodeModulesDir, 'node_modules directory');
  if (!nmStat || !nmStat.isDirectory()) return null;

  const dotBinDir = path.join(nodeModulesDir, '.bin');
  const binDirStat = assertNotSymlinkIfExists(dotBinDir, 'node_modules/.bin directory');
  if (!binDirStat || !binDirStat.isDirectory()) return null;

  const candidates = process.platform === 'win32'
    ? [path.join(dotBinDir, `${toolName}.cmd`), path.join(dotBinDir, toolName)]
    : [path.join(dotBinDir, toolName)];

  const realNodeModules = fs.realpathSync(nodeModulesDir);
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i];
    let lst;
    try {
      lst = fs.lstatSync(candidate);
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      throw err;
    }
    let realTarget;
    try {
      realTarget = fs.realpathSync(candidate);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        throw new FlashmobError('UnsafeToolBinary', `Refusing dangling formatter binary symlink: ${toolName}`);
      }
      throw err;
    }
    if (
      realTarget !== realNodeModules &&
      !realTarget.startsWith(`${realNodeModules}${path.sep}`)
    ) {
      throw new FlashmobError(
        'UnsafeToolBinary',
        `Refusing formatter binary symlink escaping node_modules: ${toolName}`
      );
    }
    const targetStat = fs.lstatSync(realTarget);
    if (!targetStat.isFile()) continue;
    if (lst.isSymbolicLink() || lst.isFile()) {
      return candidate;
    }
  }
  return null;
}

/**
 * Resolve an installed executable (`rustfmt`, `ruff`) strictly from absolute `PATH`
 * directories (ignoring empty or relative `.` entries in `PATH` to prevent cwd hijacking).
 */
function resolveExecutableOnPath(toolName, env = process.env) {
  const rawPath = env && typeof env.PATH === 'string' ? env.PATH : '';
  if (!rawPath) return null;
  const dirs = rawPath.split(path.delimiter);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', ''] : [''];

  for (let i = 0; i < dirs.length; i += 1) {
    const dir = dirs[i].trim();
    if (!dir || !path.isAbsolute(dir)) continue;
    for (let j = 0; j < exts.length; j += 1) {
      const candidate = path.join(dir, `${toolName}${exts[j]}`);
      try {
        const st = fs.statSync(candidate);
        if (!st.isFile()) continue;
        if (process.platform !== 'win32') {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // Continue probing PATH
      }
    }
  }
  return null;
}

function resolveLocalVenvBinary(resolvedRoot, toolName) {
  for (const venvDirName of ['.venv', 'venv']) {
    const venvDir = path.join(resolvedRoot, venvDirName);
    const venvStat = assertNotSymlinkIfExists(venvDir, `${venvDirName} directory`);
    if (!venvStat || !venvStat.isDirectory()) continue;
    const binSubdir = process.platform === 'win32' ? 'Scripts' : 'bin';
    const binDir = path.join(venvDir, binSubdir);
    const binDirStat = assertNotSymlinkIfExists(binDir, `${venvDirName}/${binSubdir} directory`);
    if (!binDirStat || !binDirStat.isDirectory()) continue;
    const candidate = path.join(binDir, process.platform === 'win32' ? `${toolName}.exe` : toolName);
    const candStat = assertNotSymlinkIfExists(candidate, `${venvDirName} ${toolName} binary`);
    if (candStat && candStat.isFile()) {
      try {
        if (process.platform !== 'win32') {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      } catch {
        // Fall through
      }
    }
  }
  return null;
}

function hashRegularFileSha256(absPath, resolvedRoot) {
  const content = readRegularFileBounded(absPath, MAX_TARGET_FILE_BYTES, 'target file', resolvedRoot);
  return crypto.createHash('sha256').update(content, 'utf8').digest('hex');
}

function matchReportedPathToTargetSet(rawReported, resolvedRoot, targetSet) {
  if (typeof rawReported !== 'string') return null;
  let cleaned = rawReported.trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('a/') || cleaned.startsWith('b/')) {
    const stripped = normalizePath(cleaned.slice(2));
    if (stripped && targetSet.has(stripped)) return stripped;
  }
  if (path.isAbsolute(cleaned)) {
    const rel = path.relative(resolvedRoot, path.resolve(cleaned)).split(path.sep).join('/');
    const norm = normalizePath(rel);
    return norm && targetSet.has(norm) ? norm : null;
  }
  const norm = normalizePath(cleaned);
  return norm && targetSet.has(norm) ? norm : null;
}

function collectLineMatchedPaths(outputText, resolvedRoot, targetSet) {
  const matched = [];
  if (!outputText) return matched;
  const lines = String(outputText).split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;

    // Direct path line (`prettier --list-different`, `rustfmt --check --files-with-diff`)
    const direct = matchReportedPathToTargetSet(line, resolvedRoot, targetSet);
    if (direct) {
      matched.push(direct);
      continue;
    }

    // `Diff in /path/to/file.rs at line 1:` (`rustfmt --check` without `-l`)
    if (line.startsWith('Diff in ')) {
      const atIdx = line.lastIndexOf(' at line ');
      const rawTail = line.slice(8);
      const candidate = atIdx > 8
        ? line.slice(8, atIdx)
        : (rawTail.endsWith(':') ? rawTail.slice(0, -1) : rawTail);
      const m = matchReportedPathToTargetSet(candidate, resolvedRoot, targetSet);
      if (m) {
        matched.push(m);
        continue;
      }
    }

    // `Would reformat: path/to/file.py` (`ruff format --check`)
    if (line.startsWith('Would reformat:')) {
      const candidate = line.slice('Would reformat:'.length).trim();
      const m = matchReportedPathToTargetSet(candidate, resolvedRoot, targetSet);
      if (m) {
        matched.push(m);
        continue;
      }
    }

    // Unified diff header `+++ b/path` or `+++ path` (`ruff --diff`)
    if (line.startsWith('+++ ')) {
      const rawHeader = line.slice(4).split('\t')[0].trim();
      if (rawHeader && rawHeader !== '/dev/null') {
        const m = matchReportedPathToTargetSet(rawHeader, resolvedRoot, targetSet);
        if (m) {
          matched.push(m);
        }
      }
    }
  }
  return matched;
}

function readManifestField(parsed, fieldSpec) {
  if (!parsed || typeof parsed !== 'object') return undefined;
  if (fieldSpec === 'version') {
    return typeof parsed.version === 'string' ? parsed.version : undefined;
  }
  if (fieldSpec === 'plugins[0].version') {
    if (
      Array.isArray(parsed.plugins) &&
      parsed.plugins.length > 0 &&
      parsed.plugins[0] &&
      typeof parsed.plugins[0] === 'object'
    ) {
      return typeof parsed.plugins[0].version === 'string' ? parsed.plugins[0].version : undefined;
    }
    return undefined;
  }
  return undefined;
}

function writeManifestField(parsed, fieldSpec, nextVersion) {
  if (fieldSpec === 'version') {
    parsed.version = nextVersion;
    return true;
  }
  if (fieldSpec === 'plugins[0].version') {
    if (
      Array.isArray(parsed.plugins) &&
      parsed.plugins.length > 0 &&
      parsed.plugins[0] &&
      typeof parsed.plugins[0] === 'object'
    ) {
      parsed.plugins[0].version = nextVersion;
      return true;
    }
  }
  return false;
}

/**
 * Verify (or optionally sync) lockstep versions across Crew plugin manifests in `resolvedRoot`.
 * Fails closed on any symlinked manifest or ancestor directory.
 */
function checkCrewPluginManifests(resolvedRoot, options = {}) {
  const sync = options.sync === true;
  const dryRun = options.dryRun === true;
  const allowedPathCheck = typeof options.isPathAllowed === 'function' ? options.isPathAllowed : null;

  const presentManifests = [];
  let hasCrewPluginMarker = false;

  for (let i = 0; i < CREW_MANIFEST_SPECS.length; i += 1) {
    const spec = CREW_MANIFEST_SPECS[i];
    const absPath = path.join(resolvedRoot, spec.file);
    assertNoAncestorSymlinks(absPath, `manifest ${spec.file}`, resolvedRoot);
    const st = assertNotSymlinkIfExists(absPath, `manifest ${spec.file}`);
    if (!st) continue;
    if (!st.isFile()) {
      throw new FlashmobError('BadManifest', `Invalid Crew manifest (expected regular file): ${spec.file}`);
    }
    if (spec.markerOnly) {
      hasCrewPluginMarker = true;
    }
    const raw = readRegularFileBounded(absPath, MAX_MANIFEST_FILE_BYTES, `manifest ${spec.file}`, resolvedRoot);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new FlashmobError('BadManifest', `Invalid JSON in ${spec.file}: ${err.message}`);
    }
    presentManifests.push({
      spec,
      absPath,
      raw,
      parsed,
    });
  }

  if (!hasCrewPluginMarker) {
    return {
      isCrewPluginRepo: false,
      checked: false,
      ok: true,
      canonicalFile: null,
      canonicalVersion: null,
      manifestsChecked: 0,
      mismatches: [],
      syncedFiles: [],
    };
  }

  const anchorEntry =
    presentManifests.find((m) => m.spec.file === 'package.json') ||
    presentManifests.find((m) => m.spec.file === 'crew-persona.json') ||
    presentManifests.find((m) => m.spec.file === 'plugin.json') ||
    presentManifests[0];

  const canonicalVersion = anchorEntry
    ? readManifestField(anchorEntry.parsed, anchorEntry.spec.fields[0])
    : null;

  if (!canonicalVersion || typeof canonicalVersion !== 'string' || !canonicalVersion.trim()) {
    return {
      isCrewPluginRepo: true,
      checked: true,
      ok: false,
      canonicalFile: anchorEntry ? anchorEntry.spec.file : null,
      canonicalVersion: null,
      manifestsChecked: presentManifests.length,
      mismatches: [
        {
          file: anchorEntry ? anchorEntry.spec.file : 'package.json',
          field: anchorEntry ? anchorEntry.spec.fields[0] : 'version',
          expected: 'semver string',
          actual: null,
        },
      ],
      syncedFiles: [],
    };
  }

  const mismatches = [];
  const driftedEntries = new Map();

  for (let i = 0; i < presentManifests.length; i += 1) {
    const entry = presentManifests[i];
    for (let j = 0; j < entry.spec.fields.length; j += 1) {
      const field = entry.spec.fields[j];
      const actual = readManifestField(entry.parsed, field);
      if (actual !== canonicalVersion) {
        mismatches.push({
          file: entry.spec.file,
          field,
          expected: canonicalVersion,
          actual: actual === undefined ? null : actual,
        });
        driftedEntries.set(entry.spec.file, entry);
      }
    }
  }

  if (!sync || mismatches.length === 0) {
    return {
      isCrewPluginRepo: true,
      checked: true,
      ok: mismatches.length === 0,
      canonicalFile: anchorEntry.spec.file,
      canonicalVersion,
      manifestsChecked: presentManifests.length,
      mismatches,
      syncedFiles: [],
    };
  }

  // `--sync-manifests`: enforce slice ownership on every drifted manifest before mutating anything
  if (allowedPathCheck) {
    for (const relFile of driftedEntries.keys()) {
      if (!allowedPathCheck(relFile)) {
        return {
          isCrewPluginRepo: true,
          checked: true,
          ok: false,
          canonicalFile: anchorEntry.spec.file,
          canonicalVersion,
          manifestsChecked: presentManifests.length,
          mismatches,
          syncedFiles: [],
          ownershipRefusedFile: relFile,
        };
      }
    }
  }

  const syncedFiles = [];
  for (const [relFile, entry] of driftedEntries.entries()) {
    if (!dryRun) {
      for (let j = 0; j < entry.spec.fields.length; j += 1) {
        writeManifestField(entry.parsed, entry.spec.fields[j], canonicalVersion);
      }
      const trailingNewline = entry.raw.endsWith('\r\n') ? '\r\n' : '\n';
      const formatted = `${JSON.stringify(entry.parsed, null, 2)}${trailingNewline}`;
      writeAtomicNoFollow(entry.absPath, formatted, `manifest ${relFile}`, 0o644, resolvedRoot);
    }
    syncedFiles.push(relFile);
  }
  syncedFiles.sort(lexCompare);

  return {
    isCrewPluginRepo: true,
    checked: true,
    ok: true,
    canonicalFile: anchorEntry.spec.file,
    canonicalVersion,
    manifestsChecked: presentManifests.length,
    mismatches: dryRun ? mismatches : [],
    syncedFiles,
  };
}

/**
 * Deterministically cap a `runSliceAutofix` report to `<= maxBytes` UTF-8 JSON.
 */
function capAutofixOutput(report, maxBytes = MAX_AUTOFIX_OUTPUT_BYTES) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new FlashmobError('BadReport', 'Invalid autofix report: expected an object');
  }
  if (!Number.isInteger(maxBytes) || maxBytes < MIN_AUTOFIX_MAX_BYTES) {
    throw new FlashmobError(
      'BadMaxBytes',
      `Invalid maxBytes: expected integer >= ${MIN_AUTOFIX_MAX_BYTES} (got ${maxBytes})`
    );
  }

  const fullFormatted = Array.isArray(report.filesFormatted)
    ? [...new Set(report.filesFormatted.map((p) => String(p)))].sort(lexCompare)
    : [];
  const fullTools = Array.isArray(report.toolsRun)
    ? report.toolsRun.map((t) => String(t))
    : [];
  const fullSkipped = Array.isArray(report.skippedReasons)
    ? report.skippedReasons.map((s) => String(s)).filter(Boolean)
    : [];
  const fullViolations = Array.isArray(report.violations) ? report.violations : [];

  const buildCandidate = (fmtCount, skipCount, violCount, includeManifestDetail) => {
    const omitted =
      (fullFormatted.length - fmtCount) +
      (fullSkipped.length - skipCount) +
      (fullViolations.length - violCount);
    const out = {
      schemaVersion: AUTOFIX_SCHEMA_VERSION,
      ok: Boolean(report.ok),
      dryRun: Boolean(report.dryRun),
      enclaveMode: Boolean(report.enclaveMode),
      handle: typeof report.handle === 'string' && report.handle ? report.handle : null,
      filesChecked: Number.isInteger(report.filesChecked) && report.filesChecked >= 0 ? report.filesChecked : 0,
      filesFormatted: fullFormatted.slice(0, fmtCount),
      toolsRun: fullTools,
      skippedReasons: fullSkipped.slice(0, skipCount),
      elapsedMs: round2(report.elapsedMs),
    };
    if (fullViolations.length > 0) {
      out.violations = fullViolations.slice(0, violCount);
    }
    if (report.manifestCheck) {
      if (includeManifestDetail) {
        out.manifestCheck = report.manifestCheck;
      } else {
        out.manifestCheck = {
          checked: Boolean(report.manifestCheck.checked),
          ok: Boolean(report.manifestCheck.ok),
          canonicalVersion: report.manifestCheck.canonicalVersion || null,
          manifestsChecked: report.manifestCheck.manifestsChecked || 0,
          mismatchCount: Array.isArray(report.manifestCheck.mismatches)
            ? report.manifestCheck.mismatches.length
            : 0,
        };
      }
    }
    if (omitted > 0 || report.truncated) {
      out.truncated = true;
      out.omittedCount = omitted + (Number.isInteger(report.omittedCount) ? report.omittedCount : 0);
    }
    return out;
  };

  const full = buildCandidate(fullFormatted.length, fullSkipped.length, fullViolations.length, true);
  if (Buffer.byteLength(JSON.stringify(full), 'utf8') <= maxBytes) {
    return full;
  }

  const compactManifest = buildCandidate(fullFormatted.length, fullSkipped.length, fullViolations.length, false);
  if (Buffer.byteLength(JSON.stringify(compactManifest), 'utf8') <= maxBytes) {
    return compactManifest;
  }

  let fmtKeep = fullFormatted.length;
  let skipKeep = Math.min(fullSkipped.length, 8);
  let violKeep = Math.min(fullViolations.length, 8);

  let lo = 0;
  let hi = fmtKeep;
  let best = buildCandidate(0, 0, 0, false);
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const cand = buildCandidate(mid, skipKeep, violKeep, false);
    if (Buffer.byteLength(JSON.stringify(cand), 'utf8') <= maxBytes) {
      best = cand;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  if (Buffer.byteLength(JSON.stringify(best), 'utf8') <= maxBytes) {
    return best;
  }

  // Final minimal envelope fallback
  skipKeep = Math.min(fullSkipped.length, 2);
  violKeep = Math.min(fullViolations.length, 2);
  const minimal = buildCandidate(0, skipKeep, violKeep, false);
  if (Buffer.byteLength(JSON.stringify(minimal), 'utf8') <= maxBytes) {
    return minimal;
  }
  return buildCandidate(0, 0, 0, false);
}

/**
 * Execute deterministic, slice-bounded post-edit autofix (`runSliceAutofix`).
 */
function runSliceAutofix(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new FlashmobError('BadOptions', 'Invalid runSliceAutofix arguments: expected an options object');
  }

  const t0 = performance.now();
  const env = options.env && typeof options.env === 'object' ? options.env : process.env;
  const dryRun = options.dryRun === true;
  const enclaveMode = isEnclaveEnv(env, options.enclave === true);
  const checkManifests = options.checkManifests === true || options.syncManifests === true;
  const syncManifests = options.syncManifests === true;

  const effectiveMaxBytes =
    options.maxBytes !== undefined && options.maxBytes !== null
      ? options.maxBytes
      : MAX_AUTOFIX_OUTPUT_BYTES;
  if (
    !Number.isInteger(effectiveMaxBytes) ||
    effectiveMaxBytes < MIN_AUTOFIX_MAX_BYTES ||
    effectiveMaxBytes > MAX_AUTOFIX_OUTPUT_BYTES
  ) {
    throw new FlashmobError(
      'BadMaxBytes',
      `Invalid maxBytes: expected integer between ${MIN_AUTOFIX_MAX_BYTES} and ${MAX_AUTOFIX_OUTPUT_BYTES}`
    );
  }

  let timeoutMs = DEFAULT_TOOL_TIMEOUT_MS;
  if (options.timeoutMs !== undefined && options.timeoutMs !== null) {
    if (
      !Number.isInteger(options.timeoutMs) ||
      options.timeoutMs < MIN_TOOL_TIMEOUT_MS ||
      options.timeoutMs > MAX_TOOL_TIMEOUT_MS
    ) {
      throw new FlashmobError(
        'BadTimeout',
        `Invalid timeoutMs: expected integer between ${MIN_TOOL_TIMEOUT_MS} and ${MAX_TOOL_TIMEOUT_MS}`
      );
    }
    timeoutMs = options.timeoutMs;
  }

  const rawRepoRoot =
    typeof options.cwd === 'string' && options.cwd.trim()
      ? options.cwd
      : typeof options.repoRoot === 'string' && options.repoRoot.trim()
        ? options.repoRoot
        : process.cwd();
  const resolvedRoot = validateRepoRoot(rawRepoRoot);

  // Resolve optional `--plan` + `--handle`
  const rawHandle =
    options.handle !== undefined && options.handle !== null
      ? options.handle
      : options.slice !== undefined && options.slice !== null
        ? options.slice
        : null;
  let requestedHandle = null;
  if (rawHandle !== null) {
    if (typeof rawHandle !== 'string' || !rawHandle.trim()) {
      throw new FlashmobError('BadHandle', 'Invalid --handle: expected a non-empty member handle');
    }
    requestedHandle = rawHandle.trim();
    if (requestedHandle !== 'all' && !slugOk(requestedHandle)) {
      throw new FlashmobError('BadHandle', `Invalid --handle '${requestedHandle}': expected lowercase slug`);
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
    assertNotSymlinkIfExists(planTarget, 'plan file');
    const rawPlanJson = readRegularFileBounded(path.resolve(planTarget), MAX_PLAN_FILE_BYTES, 'plan file');
    try {
      planInput = JSON.parse(rawPlanJson);
    } catch (err) {
      throw new FlashmobError('BadPlan', `Invalid JSON in --plan: ${err.message}`);
    }
  }

  if (planInput && requestedHandle === null) {
    throw new FlashmobError('MissingHandle', 'Missing required --handle <member> when --plan is specified');
  }
  if (!planInput && requestedHandle !== null) {
    throw new FlashmobError('MissingPlan', 'Missing required --plan <plan.json> when --handle is specified');
  }

  const explicitRawFiles = parseExplicitFilesInput(options.files);
  const hasExplicitFiles = explicitRawFiles !== null;
  if (hasExplicitFiles && explicitRawFiles.length === 0) {
    throw new FlashmobError('BadFiles', 'Missing file paths in --files <p1,p2>');
  }

  const rawInBlastRadius =
    typeof options.inBlastRadius === 'string' && options.inBlastRadius.trim()
      ? options.inBlastRadius.trim()
      : null;
  if (rawInBlastRadius && (rawInBlastRadius.includes('\0') || hasDotDotSegment(rawInBlastRadius) || path.isAbsolute(rawInBlastRadius))) {
    throw new FlashmobError('PathTraversal', `Refusing unsafe --in-blast-radius path: ${rawInBlastRadius}`);
  }

  if (!hasExplicitFiles && !rawInBlastRadius && !planInput && !checkManifests) {
    throw new FlashmobError(
      'MissingScope',
      'Missing autofix scope: pass --files <p1,p2>, --in-blast-radius <file>, and/or --plan <plan.json> --handle <member>'
    );
  }

  let normalizedPlan = null;
  let targetMember = null;
  let writerMembers = [];
  if (planInput) {
    normalizedPlan = normalizeAutofixPlanInput(planInput);
    writerMembers = normalizedPlan.members.filter((m) => m && m.writes === true);
    if (requestedHandle !== 'all') {
      targetMember = normalizedPlan.members.find((m) => m && m.handle === requestedHandle) || null;
      if (!targetMember) {
        throw new FlashmobError('UnknownHandle', `Unknown flashmob member handle '${requestedHandle}'`);
      }
      if (targetMember.writes !== true) {
        return capAutofixOutput(
          {
            ok: false,
            dryRun,
            enclaveMode,
            handle: requestedHandle,
            filesChecked: 0,
            filesFormatted: [],
            toolsRun: [],
            skippedReasons: [
              `Refused: member '@${requestedHandle}' is read-only (writes: false) and cannot run autofix`,
            ],
            violations: [
              {
                kind: 'readOnlyMutation',
                path: '',
                ownerHandle: null,
                reason: `Read-only member '@${requestedHandle}' is not permitted to run autofix.`,
              },
            ],
            elapsedMs: performance.now() - t0,
          },
          effectiveMaxBytes
        );
      }
    } else if (writerMembers.length === 0) {
      return capAutofixOutput(
        {
          ok: false,
          dryRun,
          enclaveMode,
          handle: requestedHandle,
          filesChecked: 0,
          filesFormatted: [],
          toolsRun: [],
          skippedReasons: ['Refused: plan declares zero writable slices'],
          violations: [
            {
              kind: 'readOnlyMutation',
              path: '',
              ownerHandle: null,
              reason: 'No writer slices are declared in plan.',
            },
          ],
          elapsedMs: performance.now() - t0,
        },
        effectiveMaxBytes
      );
    }
  }

  const isPathAllowedBySlice = (normRelPath) => {
    if (!normalizedPlan) return true;
    if (requestedHandle === 'all') {
      return writerMembers.some(
        (w) => Array.isArray(w.owns) && w.owns.some((owned) => isPathOwnedByEntry(normRelPath, normalizePath(owned)))
      );
    }
    return (
      Array.isArray(targetMember.owns) &&
      targetMember.owns.some((owned) => isPathOwnedByEntry(normRelPath, normalizePath(owned)))
    );
  };

  // Step 1: Collect candidate relative paths and validate symlink safety first
  const toolsRun = [];
  const skippedReasons = [];
  const candidateEntries = [];
  const seenRelPaths = new Set();

  if (hasExplicitFiles) {
    // First validate every explicit file path for traversal & symlinks (fail-closed)
    const prevalidated = [];
    for (let i = 0; i < explicitRawFiles.length; i += 1) {
      const resolvedItem = resolveAndValidateCandidatePath(explicitRawFiles[i], resolvedRoot);
      if (seenRelPaths.has(resolvedItem.normRel)) continue;
      seenRelPaths.add(resolvedItem.normRel);
      prevalidated.push(resolvedItem);
    }

    // Verify slice ownership via `lib/slice-audit.js` BEFORE inspecting or touching contents
    if (normalizedPlan) {
      const sliceVerdict = auditSliceChanges({
        plan: normalizedPlan,
        handle: requestedHandle,
        changedPaths: prevalidated.map((e) => e.normRel),
        maxBytes: MAX_SLICE_AUDIT_OUTPUT_BYTES,
        env,
      });
      const unexpectedOwnsFailure = prevalidated.find((e) => !isPathAllowedBySlice(e.normRel));
      if (!sliceVerdict.ok || unexpectedOwnsFailure) {
        const violations = sliceVerdict.violations && sliceVerdict.violations.length > 0
          ? sliceVerdict.violations
          : [
              {
                kind: 'boundaryViolation',
                path: unexpectedOwnsFailure ? unexpectedOwnsFailure.normRel : '',
                ownerHandle: null,
                reason: `Path is outside '@${requestedHandle}' declared member.owns boundary.`,
              },
            ];
        return capAutofixOutput(
          {
            ok: false,
            dryRun,
            enclaveMode,
            handle: requestedHandle,
            filesChecked: 0,
            filesFormatted: [],
            toolsRun: [],
            skippedReasons: [
              `Refused: ${violations.length} out-of-scope file(s) outside '@${requestedHandle}' member.owns boundary`,
            ],
            violations,
            elapsedMs: performance.now() - t0,
          },
          effectiveMaxBytes
        );
      }
    }

    for (let i = 0; i < prevalidated.length; i += 1) {
      const item = prevalidated[i];
      if (!item.stat) {
        skippedReasons.push(sanitizeReason(`Skipped missing file: ${item.normRel}`, resolvedRoot, env));
        continue;
      }
      if (!item.stat.isFile()) {
        throw new FlashmobError(
          'BadTargetFile',
          `Invalid target file '${item.normRel}': expected a regular file (not a directory or special file)`
        );
      }
      candidateEntries.push(item);
    }
  } else if (rawInBlastRadius) {
    // Scope formatter targets via composable `crew-graph blast-radius -0` (NUL-delimited),
    // strictly intersected with `member.owns` whenever `--plan --handle` is provided.
    const graphTargets = [rawInBlastRadius];
    const { runCrewGraphPaths } = loadGraphOwnerLazy();
    const graphRes = runCrewGraphPaths({
      cwd: resolvedRoot,
      command: 'blast-radius',
      targets: [rawInBlastRadius],
      depth: options.depth,
      direction: options.direction,
      nullDelim: true,
      jobs: options.jobs,
      concurrent: true,
      env,
    });
    if (graphRes.ok && Array.isArray(graphRes.paths)) {
      for (const p of graphRes.paths) {
        if (typeof p === 'string' && p.trim()) graphTargets.push(p.trim());
      }
    } else if (!graphRes.binaryAvailable) {
      skippedReasons.push('crew-graph binary not available; scoped autofix to --in-blast-radius seed file only');
    } else if (graphRes.error) {
      skippedReasons.push(sanitizeReason(`crew-graph blast-radius fallback: ${graphRes.error}`, resolvedRoot, env));
    }

    for (let i = 0; i < graphTargets.length; i += 1) {
      const item = resolveAndValidateCandidatePath(graphTargets[i], resolvedRoot);
      if (seenRelPaths.has(item.normRel)) continue;
      if (isCrewOperationalPath(item.normRel)) continue;
      if (normalizedPlan && !isPathAllowedBySlice(item.normRel)) {
        continue;
      }
      seenRelPaths.add(item.normRel);
      if (!item.stat || !item.stat.isFile()) continue;
      candidateEntries.push(item);
    }
  } else if (normalizedPlan) {
    const planOwnsCrew = normalizedPlan.members.some(
      (m) => Array.isArray(m.owns) && m.owns.some((p) => pathsConflict(normalizePath(p) || '', '.crew'))
    );
    const rawChanged = collectChangedPaths(resolvedRoot, {
      baseRef: options.baseRef,
      env,
    });
    const filteredChanged = planOwnsCrew
      ? rawChanged
      : rawChanged.filter((p) => !isCrewOperationalPath(p));

    // Verify working-tree diff against `lib/slice-audit.js` BEFORE touching any file
    const sliceVerdict = auditSliceChanges({
      plan: normalizedPlan,
      handle: requestedHandle,
      changedPaths: filteredChanged,
      maxBytes: MAX_SLICE_AUDIT_OUTPUT_BYTES,
      env,
    });
    const unownedPath = filteredChanged.find((p) => !isPathAllowedBySlice(p));
    if (!sliceVerdict.ok || unownedPath) {
      const violations = sliceVerdict.violations && sliceVerdict.violations.length > 0
        ? sliceVerdict.violations
        : [
            {
              kind: 'boundaryViolation',
              path: unownedPath || '',
              ownerHandle: null,
              reason: `Path is outside '@${requestedHandle}' declared member.owns boundary.`,
            },
          ];
      return capAutofixOutput(
        {
          ok: false,
          dryRun,
          enclaveMode,
          handle: requestedHandle,
          filesChecked: 0,
          filesFormatted: [],
          toolsRun: [],
          skippedReasons: [
            `Refused: ${violations.length} modified file(s) outside '@${requestedHandle}' member.owns boundary`,
          ],
          violations,
          elapsedMs: performance.now() - t0,
        },
        effectiveMaxBytes
      );
    }

    for (let i = 0; i < filteredChanged.length; i += 1) {
      const item = resolveAndValidateCandidatePath(filteredChanged[i], resolvedRoot);
      if (seenRelPaths.has(item.normRel)) continue;
      seenRelPaths.add(item.normRel);
      if (!item.stat) {
        // File was deleted in the git working tree; nothing to format
        continue;
      }
      if (!item.stat.isFile()) {
        continue;
      }
      candidateEntries.push(item);
    }
  }

  candidateEntries.sort((a, b) => lexCompare(a.normRel, b.normRel));

  // Partition in-scope regular files by language ecosystem
  const jsTargets = [];
  const rsTargets = [];
  const pyTargets = [];
  const unsupportedExts = new Set();
  const preHashes = new Map();

  for (let i = 0; i < candidateEntries.length; i += 1) {
    const entry = candidateEntries[i];
    if (!dryRun) {
      preHashes.set(entry.normRel, hashRegularFileSha256(entry.absPath, resolvedRoot));
    }
    const ext = path.posix.extname(entry.normRel).toLowerCase();
    if (JS_TS_EXTENSIONS.has(ext)) {
      jsTargets.push(entry.normRel);
    } else if (RUST_EXTENSIONS.has(ext)) {
      rsTargets.push(entry.normRel);
    } else if (PYTHON_EXTENSIONS.has(ext)) {
      pyTargets.push(entry.normRel);
    } else {
      unsupportedExts.add(ext || '(no-ext)');
    }
  }

  if (unsupportedExts.size > 0) {
    skippedReasons.push(
      `unsupported file extension(s) skipped: ${[...unsupportedExts].sort(lexCompare).join(', ')}`
    );
  }

  let overallOk = true;
  const formattedSet = new Set();
  const childEnv = buildScrubbedToolEnv(env, { enclave: enclaveMode });

  // Step 2A: JS/TS local project formatters (`eslint --fix`, `prettier --write`)
  if (jsTargets.length > 0) {
    const jsTargetSet = new Set(jsTargets);
    const pkgJson = readPackageJsonIfRegular(resolvedRoot);
    const eslintConfig = hasAnyProjectConfigFile(resolvedRoot, ESLINT_CONFIG_FILES, 'eslintConfig', pkgJson);
    const prettierConfig = hasAnyProjectConfigFile(resolvedRoot, PRETTIER_CONFIG_FILES, 'prettier', pkgJson);

    const eslintBin = eslintConfig ? resolveLocalNodeModuleBinary(resolvedRoot, 'eslint') : null;
    const prettierBin = prettierConfig ? resolveLocalNodeModuleBinary(resolvedRoot, 'prettier') : null;

    let ranAnyJsTool = false;

    if (eslintConfig && eslintBin) {
      ranAnyJsTool = true;
      toolsRun.push('eslint');
      const eslintArgs = dryRun
        ? ['--fix-dry-run', '--format', 'json', '--', ...jsTargets]
        : ['--fix', '--', ...jsTargets];
      const res = runFormatterExecFile(eslintBin, eslintArgs, {
        cwd: resolvedRoot,
        env: childEnv,
        timeoutMs,
      });
      const exitOk = res.ok || res.status === 1;
      if (!exitOk || res.timedOut) {
        overallOk = false;
        skippedReasons.push(
          sanitizeReason(
            res.timedOut
              ? `eslint timed out after ${timeoutMs}ms`
              : `eslint failed (exit ${res.status ?? res.code ?? 'error'}): ${res.stderr || res.message}`,
            resolvedRoot,
            env
          )
        );
      } else if (dryRun && res.stdout.trim()) {
        try {
          const parsed = JSON.parse(res.stdout);
          if (Array.isArray(parsed)) {
            for (let i = 0; i < parsed.length; i += 1) {
              const item = parsed[i];
              if (item && typeof item.output === 'string' && typeof item.filePath === 'string') {
                const matched = matchReportedPathToTargetSet(item.filePath, resolvedRoot, jsTargetSet);
                if (matched) formattedSet.add(matched);
              }
            }
          }
        } catch {
          // Non-JSON custom stub output fallback
          for (const p of collectLineMatchedPaths(res.stdout, resolvedRoot, jsTargetSet)) {
            formattedSet.add(p);
          }
        }
      }
    } else if (eslintConfig && !eslintBin) {
      skippedReasons.push(`eslint: project config (${eslintConfig}) found, but local node_modules/.bin/eslint is not installed`);
    }

    if (prettierConfig && prettierBin) {
      ranAnyJsTool = true;
      toolsRun.push('prettier');
      const prettierArgs = dryRun
        ? ['--list-different', '--', ...jsTargets]
        : ['--write', '--', ...jsTargets];
      const res = runFormatterExecFile(prettierBin, prettierArgs, {
        cwd: resolvedRoot,
        env: childEnv,
        timeoutMs,
      });
      const exitOk = dryRun ? (res.ok || res.status === 1) : res.ok;
      if (!exitOk || res.timedOut) {
        overallOk = false;
        skippedReasons.push(
          sanitizeReason(
            res.timedOut
              ? `prettier timed out after ${timeoutMs}ms`
              : `prettier failed (exit ${res.status ?? res.code ?? 'error'}): ${res.stderr || res.message}`,
            resolvedRoot,
            env
          )
        );
      } else if (dryRun) {
        for (const p of collectLineMatchedPaths(res.stdout, resolvedRoot, jsTargetSet)) {
          formattedSet.add(p);
        }
      }
    } else if (prettierConfig && !prettierBin) {
      skippedReasons.push(`prettier: project config (${prettierConfig}) found, but local node_modules/.bin/prettier is not installed`);
    }

    if (!ranAnyJsTool && !eslintConfig && !prettierConfig) {
      skippedReasons.push('js/ts: no local prettier or eslint project configuration found');
    }
  }

  // Step 2B: Rust (`rustfmt`, only when `.rs` files are in target scope)
  if (rsTargets.length > 0) {
    const rsTargetSet = new Set(rsTargets);
    const rustfmtBin = resolveExecutableOnPath('rustfmt', env);
    if (!rustfmtBin) {
      skippedReasons.push('rust: rustfmt not found on PATH');
    } else {
      toolsRun.push('rustfmt');
      const rustArgs = dryRun
        ? ['--check', '--files-with-diff', '--color', 'never', '--', ...rsTargets]
        : ['--color', 'never', '--', ...rsTargets];
      const res = runFormatterExecFile(rustfmtBin, rustArgs, {
        cwd: resolvedRoot,
        env: childEnv,
        timeoutMs,
      });
      const exitOk = dryRun ? (res.ok || res.status === 1) : res.ok;
      if (!exitOk || res.timedOut) {
        overallOk = false;
        skippedReasons.push(
          sanitizeReason(
            res.timedOut
              ? `rustfmt timed out after ${timeoutMs}ms`
              : `rustfmt failed (exit ${res.status ?? res.code ?? 'error'}): ${res.stderr || res.message}`,
            resolvedRoot,
            env
          )
        );
      } else if (dryRun) {
        for (const p of collectLineMatchedPaths(`${res.stdout}\n${res.stderr}`, resolvedRoot, rsTargetSet)) {
          formattedSet.add(p);
        }
      }
    }
  }

  // Step 2C: Python (`ruff check --fix` & `ruff format`, only when `.py`/`.pyi` files are in scope)
  if (pyTargets.length > 0) {
    const pyTargetSet = new Set(pyTargets);
    const ruffBin = resolveLocalVenvBinary(resolvedRoot, 'ruff') || resolveExecutableOnPath('ruff', env);
    if (!ruffBin) {
      skippedReasons.push('python: ruff not found in local venv or PATH');
    } else {
      toolsRun.push('ruff-check');
      const checkArgs = dryRun
        ? ['check', '--fix', '--diff', '--', ...pyTargets]
        : ['check', '--fix', '--', ...pyTargets];
      const checkRes = runFormatterExecFile(ruffBin, checkArgs, {
        cwd: resolvedRoot,
        env: childEnv,
        timeoutMs,
      });
      const checkExitOk = checkRes.ok || checkRes.status === 1;
      if (!checkExitOk || checkRes.timedOut) {
        overallOk = false;
        skippedReasons.push(
          sanitizeReason(
            checkRes.timedOut
              ? `ruff check timed out after ${timeoutMs}ms`
              : `ruff check failed (exit ${checkRes.status ?? checkRes.code ?? 'error'}): ${checkRes.stderr || checkRes.message}`,
            resolvedRoot,
            env
          )
        );
      } else if (dryRun) {
        for (const p of collectLineMatchedPaths(`${checkRes.stdout}\n${checkRes.stderr}`, resolvedRoot, pyTargetSet)) {
          formattedSet.add(p);
        }
      }

      toolsRun.push('ruff-format');
      const fmtArgs = dryRun
        ? ['format', '--check', '--diff', '--', ...pyTargets]
        : ['format', '--', ...pyTargets];
      const fmtRes = runFormatterExecFile(ruffBin, fmtArgs, {
        cwd: resolvedRoot,
        env: childEnv,
        timeoutMs,
      });
      const fmtExitOk = dryRun ? (fmtRes.ok || fmtRes.status === 1) : fmtRes.ok;
      if (!fmtExitOk || fmtRes.timedOut) {
        overallOk = false;
        skippedReasons.push(
          sanitizeReason(
            fmtRes.timedOut
              ? `ruff format timed out after ${timeoutMs}ms`
              : `ruff format failed (exit ${fmtRes.status ?? fmtRes.code ?? 'error'}): ${fmtRes.stderr || fmtRes.message}`,
            resolvedRoot,
            env
          )
        );
      } else if (dryRun) {
        for (const p of collectLineMatchedPaths(`${fmtRes.stdout}\n${fmtRes.stderr}`, resolvedRoot, pyTargetSet)) {
          formattedSet.add(p);
        }
      }
    }
  }

  // In write mode, determine exact `filesFormatted` via SHA-256 pre/post content comparison
  // while re-verifying symlink invariants on every target file.
  if (!dryRun) {
    for (let i = 0; i < candidateEntries.length; i += 1) {
      const entry = candidateEntries[i];
      assertNoAncestorSymlinks(entry.absPath, 'formatted target file', resolvedRoot);
      const postStat = assertNotSymlinkIfExists(entry.absPath, 'formatted target file');
      if (!postStat || !postStat.isFile()) continue;
      const postHash = hashRegularFileSha256(entry.absPath, resolvedRoot);
      if (postHash !== preHashes.get(entry.normRel)) {
        formattedSet.add(entry.normRel);
      }
    }
  }

  // Step 3: Optional Crew plugin manifest lockstep check (`--check-manifests` / `--sync-manifests`)
  let manifestCheck = null;
  const manifestViolations = [];
  if (checkManifests) {
    const mRes = checkCrewPluginManifests(resolvedRoot, {
      sync: syncManifests,
      dryRun,
      isPathAllowed: normalizedPlan ? isPathAllowedBySlice : null,
    });
    if (!mRes.isCrewPluginRepo) {
      skippedReasons.push('manifests: not a Crew plugin repository');
    } else {
      toolsRun.push(syncManifests ? 'manifest-sync' : 'manifest-check');
      manifestCheck = {
        checked: mRes.checked,
        ok: mRes.ok,
        canonicalFile: mRes.canonicalFile,
        canonicalVersion: mRes.canonicalVersion,
        manifestsChecked: mRes.manifestsChecked,
        mismatches: mRes.mismatches,
      };
      for (let i = 0; i < mRes.syncedFiles.length; i += 1) {
        formattedSet.add(mRes.syncedFiles[i]);
      }
      if (!mRes.ok) {
        overallOk = false;
        if (mRes.ownershipRefusedFile) {
          manifestViolations.push({
            kind: 'boundaryViolation',
            path: mRes.ownershipRefusedFile,
            ownerHandle: null,
            reason: `Drifted manifest '${mRes.ownershipRefusedFile}' is outside '@${requestedHandle}' declared member.owns.`,
          });
        } else {
          for (let i = 0; i < mRes.mismatches.length; i += 1) {
            const mm = mRes.mismatches[i];
            manifestViolations.push({
              kind: 'manifestVersionDrift',
              path: mm.file,
              ownerHandle: null,
              reason: `${mm.file}#${mm.field} expected '${mm.expected}', got '${mm.actual ?? 'missing'}'.`,
            });
          }
        }
      }
    }
  }

  const report = {
    schemaVersion: AUTOFIX_SCHEMA_VERSION,
    ok: overallOk,
    dryRun,
    enclaveMode,
    handle: requestedHandle,
    filesChecked: candidateEntries.length,
    filesFormatted: [...formattedSet].sort(lexCompare),
    toolsRun,
    skippedReasons,
    violations: manifestViolations,
    manifestCheck,
    elapsedMs: performance.now() - t0,
  };

  return capAutofixOutput(report, effectiveMaxBytes);
}

function formatAutofixHuman(report) {
  const modeLabel = report.dryRun ? 'dry-run' : 'write';
  const statusLabel = report.ok ? 'OK' : 'FAILED';
  const lines = [
    `CrewFlashMob Autofix [${statusLabel}] (mode=${modeLabel}${report.handle ? `, handle=@${report.handle}` : ''}, checked=${report.filesChecked}, ${report.dryRun ? 'wouldFormat' : 'formatted'}=${(report.filesFormatted || []).length}, ${report.elapsedMs}ms)`,
    `  Tools Run : ${(report.toolsRun || []).join(', ') || 'none'}`,
  ];
  if (Array.isArray(report.filesFormatted) && report.filesFormatted.length > 0) {
    lines.push(
      `  ${report.dryRun ? 'Would Change' : 'Formatted'} : ${report.filesFormatted.join(', ')}`
    );
  }
  if (report.manifestCheck && report.manifestCheck.checked) {
    lines.push(
      `  Manifests : ${report.manifestCheck.ok ? 'LOCKSTEP OK' : 'DRIFT DETECTED'} (${report.manifestCheck.manifestsChecked} checked @ v${report.manifestCheck.canonicalVersion || '?'})`
    );
  }
  for (const reason of report.skippedReasons || []) {
    lines.push(`  - Skipped: ${reason}`);
  }
  for (const v of report.violations || []) {
    lines.push(`  ! [${v.kind}] ${v.path || '(slice)'}: ${v.reason}`);
  }
  return lines.join('\n');
}

module.exports = {
  AUTOFIX_SCHEMA_VERSION,
  MAX_AUTOFIX_OUTPUT_BYTES,
  MIN_AUTOFIX_MAX_BYTES,
  DEFAULT_TOOL_TIMEOUT_MS,
  runSliceAutofix,
  checkCrewPluginManifests,
  capAutofixOutput,
  formatAutofixHuman,
};
