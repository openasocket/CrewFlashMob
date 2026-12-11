'use strict';
/**
 * Zero-dependency Post-Wave Git Diff Ownership & Read-Only Verifier Auditor
 * for CrewFlashMob.
 *
 * Machine-enforces Gate 1 ("Disjoint Ownership") and Gate 2 ("Verified 1:4"
 * read-only verifier guarantee) against actual git diffs after a wave runs:
 * - Collects changed paths via hardened `git` invocations (`shell: false`,
 *   `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.symlinks=false`,
 *   scrubbed environment) using NUL-delimited (`-z`) `diff --name-only` and
 *   `status --porcelain=v1 -z`.
 * - Excludes `.crew/flashmob/<slug>/board.md` board paths by default unless
 *   explicitly audited (`includeBoardPaths: true` or declared in plan `owns`).
 * - Validates writer changes against `member.owns` using `normalizePath` and
 *   ASCII case-insensitive `pathsConflict` containment from `lib/flashmob.js`,
 *   attributing sibling writer conflicts when applicable.
 * - Flags any changed file for read-only workers/verifiers (`writes: false`)
 *   as `readOnlyMutation`.
 * - Supports `handle: 'all'` to verify every modified path belongs to at least
 *   one declared writer slice and zero forbidden untracked artifacts leaked.
 * - Caps JSON verdicts strictly at `<= 8 KiB` UTF-8 bytes.
 */

const { spawnSync } = require('child_process');
const path = require('path');
const { normalizePath, pathsConflict, slugOk } = require('./flashmob');
const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
} = require('./fs-safe');

const SCHEMA_VERSION = 1;
const MAX_SLICE_AUDIT_OUTPUT_BYTES = 8192;
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;
const DEFAULT_GIT_TIMEOUT_MS = 15000;
const MAX_BASE_REF_LENGTH = 256;
const MAX_REASON_LENGTH = 220;
const MAX_SANITIZED_PATH_LENGTH = 240;
const MAX_HANDLE_LENGTH = 64;

const HARDENED_GIT_FLAGS = Object.freeze([
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'core.quotepath=false',
  '-c', 'core.pager=cat',
  '-c', 'diff.relative=false',
]);

const SCRUBBED_EXACT_ENV_VARS = new Set([
  'node_options',
  'bash_env',
  'env',
  'ssh_askpass',
  'pager',
  'editor',
  'visual',
]);

const VIOLATION_KIND_RANK = Object.freeze({
  readOnlyMutation: 0,
  boundaryViolation: 1,
  forbiddenArtifact: 2,
});

const FORBIDDEN_UNTRACKED_BASENAMES = new Set([
  '.ds_store',
  'thumbs.db',
  '.env',
  '.env.local',
]);

const FORBIDDEN_UNTRACKED_SUFFIXES = Object.freeze([
  '.swp',
  '.swo',
  '.tmp',
  '.vibes-backup.json',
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

function sanitizeDisplayPath(rawPath) {
  let out = '';
  const str = String(rawPath ?? '');
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      out += '?';
    } else {
      out += str[i];
    }
    if (out.length >= MAX_SANITIZED_PATH_LENGTH) {
      out = `${out.slice(0, MAX_SANITIZED_PATH_LENGTH - 3)}...`;
      break;
    }
  }
  return out;
}

function truncateReason(raw) {
  let out = '';
  const str = String(raw ?? '').trim();
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : str[i];
    if (out.length > MAX_REASON_LENGTH) break;
  }
  if (out.length <= MAX_REASON_LENGTH) return out;
  return `${out.slice(0, MAX_REASON_LENGTH - 3)}...`;
}

function sanitizeBoundedHandle(raw) {
  let out = '';
  const str = String(raw ?? '').trim();
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? '?' : str[i];
    if (out.length > MAX_HANDLE_LENGTH) break;
  }
  if (out.length <= MAX_HANDLE_LENGTH) return out;
  return `${out.slice(0, MAX_HANDLE_LENGTH - 3)}...`;
}

/**
 * Build a scrubbed child environment for `git` invocations so inherited repo
 * overrides, config injections, hooks, pagers, and loader hooks cannot hijack
 * diff collection.
 */
function buildScrubbedGitEnv(baseEnv = process.env) {
  const source = baseEnv && typeof baseEnv === 'object' ? baseEnv : process.env;
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    const lower = key.toLowerCase();
    if (
      lower.startsWith('git_') ||
      lower.startsWith('dyld_') ||
      lower.startsWith('ld_') ||
      SCRUBBED_EXACT_ENV_VARS.has(lower)
    ) {
      continue;
    }
    env[key] = value;
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.NO_COLOR = '1';
  return env;
}

const FLASHMOB_METADATA_FILENAMES = new Set([
  'board.md',
  'plan.json',
  'cursors.json',
  'context-pack.json',
  'gate.json',
  'autofix.json',
]);

/**
 * Return true when `relPath` is a standard CrewFlashMob shared operational metadata
 * path (`.crew/flashmob/<slug>/{board.md,plan.json,cursors.json}`, ASCII case-insensitive).
 */
function isFlashmobBoardPath(relPath) {
  if (typeof relPath !== 'string') return false;
  const norm = normalizePath(relPath);
  if (!norm) return false;
  const parts = norm.toLowerCase().split('/');
  return (
    parts.length === 4 &&
    parts[0] === '.crew' &&
    parts[1] === 'flashmob' &&
    slugOk(parts[2]) &&
    FLASHMOB_METADATA_FILENAMES.has(parts[3])
  );
}

/**
 * Return true when `normPath` is contained within `ownedPath` (exact match or
 * descendant directory) using ASCII case-insensitive matching via `pathsConflict`.
 * Rejects parent-path inversion (e.g. `lib` is NOT contained in `lib/a.js`).
 */
function isPathOwnedByEntry(normPath, ownedPath) {
  if (!normPath || !ownedPath) return false;
  if (!pathsConflict(normPath, ownedPath)) return false;
  const target = normPath.toLowerCase();
  const owner = ownedPath.toLowerCase();
  return target === owner || target.startsWith(`${owner}/`);
}

function isForbiddenUntrackedArtifact(normPath, explicitExactPaths) {
  if (!normPath) return false;
  const lower = normPath.toLowerCase();
  if (explicitExactPaths.has(lower)) return false;
  const base = path.posix.basename(lower);
  if (FORBIDDEN_UNTRACKED_BASENAMES.has(base)) return true;
  for (const suffix of FORBIDDEN_UNTRACKED_SUFFIXES) {
    if (base.endsWith(suffix)) return true;
  }
  return false;
}

function validateRepoRoot(repoRoot) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim() || repoRoot.includes('\0')) {
    throw new Error('Invalid repoRoot: expected non-empty directory path without null bytes');
  }
  assertNoAncestorSymlinks(repoRoot, 'repository root');
  const resolved = path.resolve(repoRoot);
  const st = assertNotSymlinkIfExists(resolved, 'repository root');
  if (!st || !st.isDirectory()) {
    throw new Error(`Repository root not found or not a directory: ${repoRoot}`);
  }
  return resolved;
}

function validateBaseRef(baseRef) {
  if (typeof baseRef !== 'string') {
    throw new Error('Invalid baseRef: expected a non-empty git ref string');
  }
  const trimmed = baseRef.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_BASE_REF_LENGTH ||
    trimmed.startsWith('-') ||
    hasControlChars(trimmed) ||
    /\s/.test(trimmed)
  ) {
    throw new Error(`Invalid git base ref '${sanitizeDisplayPath(baseRef)}'`);
  }
  return trimmed;
}

function runHardenedGit(resolvedRepoRoot, gitArgs, env, timeoutMs) {
  const res = spawnSync('git', [...HARDENED_GIT_FLAGS, ...gitArgs], {
    cwd: resolvedRepoRoot,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
    maxBuffer: MAX_GIT_OUTPUT_BYTES,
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
  for (const raw of stdout.split('\0')) {
    if (!raw) continue;
    out.push(raw);
  }
  return out;
}

function parsePorcelainStatusZ(stdout) {
  const paths = [];
  const untracked = new Set();
  if (!stdout) return { paths, untracked };
  const tokens = stdout.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    if (entry.length < 4 || entry[2] !== ' ') continue;
    const x = entry[0];
    const y = entry[1];
    const primaryPath = entry.slice(3);
    if (primaryPath) {
      paths.push(primaryPath);
      if (x === '?' && y === '?') {
        untracked.add(primaryPath);
      }
    }
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      const origPath = tokens[i + 1];
      if (origPath) {
        paths.push(origPath);
      }
      i += 1;
    }
  }
  return { paths, untracked };
}

function canonicalizeCollectedPath(rawPath) {
  const trimmedTrailing = rawPath.endsWith('/') ? rawPath.replace(/(?<!\/)\/+$/, '') : rawPath;
  const norm = normalizePath(trimmedTrailing);
  return norm || trimmedTrailing;
}

function collectChangedPathDetails(repoRoot, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolvedRoot = validateRepoRoot(repoRoot);
  const env = buildScrubbedGitEnv(opts.env);
  const timeoutMs =
    Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_GIT_TIMEOUT_MS;
  const includeBoardPaths = Boolean(opts.includeBoardPaths);

  const insideRes = runHardenedGit(resolvedRoot, ['rev-parse', '--is-inside-work-tree'], env, timeoutMs);
  if (!insideRes.ok || insideRes.stdout.trim() !== 'true') {
    throw new Error(`Not a git working tree: ${repoRoot}`);
  }

  const changedSet = new Set();
  const untrackedSet = new Set();

  const addPath = (raw, isUntracked = false) => {
    if (typeof raw !== 'string' || !raw) return;
    const canonical = canonicalizeCollectedPath(raw);
    if (!canonical) return;
    if (!includeBoardPaths && isFlashmobBoardPath(canonical)) return;
    changedSet.add(canonical);
    if (isUntracked) {
      untrackedSet.add(canonical);
    }
  };

  const hasBaseRef = opts.baseRef !== undefined && opts.baseRef !== null;
  if (hasBaseRef) {
    const validatedRef = validateBaseRef(opts.baseRef);
    const revRes = runHardenedGit(
      resolvedRoot,
      ['rev-parse', '--verify', '--quiet', `${validatedRef}^{commit}`],
      env,
      timeoutMs
    );
    if (!revRes.ok || !revRes.stdout.trim()) {
      throw new Error(`Unable to resolve git base ref '${validatedRef}' to a commit`);
    }
    const baseSha = revRes.stdout.trim();
    const diffRes = runHardenedGit(
      resolvedRoot,
      ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', baseSha, '--'],
      env,
      timeoutMs
    );
    if (!diffRes.ok) {
      throw new Error(`git diff failed against '${validatedRef}': ${diffRes.stderr.trim() || `exit ${diffRes.status}`}`);
    }
    for (const p of parseNulSeparatedPaths(diffRes.stdout)) {
      addPath(p, false);
    }
  } else {
    const headRes = runHardenedGit(
      resolvedRoot,
      ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
      env,
      timeoutMs
    );
    if (headRes.ok && headRes.stdout.trim()) {
      const diffRes = runHardenedGit(
        resolvedRoot,
        ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', 'HEAD', '--'],
        env,
        timeoutMs
      );
      if (!diffRes.ok) {
        throw new Error(`git diff against HEAD failed: ${diffRes.stderr.trim() || `exit ${diffRes.status}`}`);
      }
      for (const p of parseNulSeparatedPaths(diffRes.stdout)) {
        addPath(p, false);
      }
    } else {
      const wtDiff = runHardenedGit(
        resolvedRoot,
        ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', '--'],
        env,
        timeoutMs
      );
      if (!wtDiff.ok) {
        throw new Error(`git diff failed: ${wtDiff.stderr.trim() || `exit ${wtDiff.status}`}`);
      }
      for (const p of parseNulSeparatedPaths(wtDiff.stdout)) {
        addPath(p, false);
      }
      const stagedDiff = runHardenedGit(
        resolvedRoot,
        ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--cached', '--name-only', '-z', '--'],
        env,
        timeoutMs
      );
      if (!stagedDiff.ok) {
        throw new Error(`git diff --cached failed: ${stagedDiff.stderr.trim() || `exit ${stagedDiff.status}`}`);
      }
      for (const p of parseNulSeparatedPaths(stagedDiff.stdout)) {
        addPath(p, false);
      }
    }
  }

  const statusRes = runHardenedGit(
    resolvedRoot,
    ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
    env,
    timeoutMs
  );
  if (!statusRes.ok) {
    throw new Error(`git status failed: ${statusRes.stderr.trim() || `exit ${statusRes.status}`}`);
  }
  const parsedStatus = parsePorcelainStatusZ(statusRes.stdout);
  for (const p of parsedStatus.paths) {
    addPath(p, parsedStatus.untracked.has(p));
  }

  return {
    paths: [...changedSet].sort(lexCompare),
    untrackedPaths: untrackedSet,
  };
}

/**
 * Collect deduplicated, sorted repo-relative changed paths from a git repository
 * using hardened git flags, `shell: false`, scrubbed env, and NUL-delimited (`-z`)
 * diff + status output. Excludes `.crew/flashmob/<slug>/board.md` board paths by
 * default unless `options.includeBoardPaths` is true.
 */
function collectChangedPaths(repoRoot, options = {}) {
  return collectChangedPathDetails(repoRoot, options).paths;
}

/**
 * Collect deduplicated, sorted repo-relative paths changed across a three-dot
 * PR range (`git diff --name-only -z <baseRef>...HEAD --`) using hardened argv-only
 * `git` (`shell: false`, `HARDENED_GIT_FLAGS`, scrubbed environment) and strict
 * `validateBaseRef` + hex-SHA `rev-parse` commit verification.
 *
 * Excludes `.crew/**` operational artifacts by default unless `options.includeCrewPaths`
 * is `true`, and optionally includes uncommitted working-tree changes when
 * `options.includeWorkingTree` is `true`.
 */
function collectPrDiffPaths(repoRoot, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const resolvedRoot = validateRepoRoot(repoRoot);
  const validatedRef = validateBaseRef(opts.baseRef !== undefined ? opts.baseRef : 'HEAD~1');
  const env = buildScrubbedGitEnv(opts.env);
  const timeoutMs =
    Number.isInteger(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_GIT_TIMEOUT_MS;
  const includeCrewPaths = Boolean(opts.includeCrewPaths);
  const includeWorkingTree = Boolean(opts.includeWorkingTree);

  const insideRes = runHardenedGit(resolvedRoot, ['rev-parse', '--is-inside-work-tree'], env, timeoutMs);
  if (!insideRes.ok || insideRes.stdout.trim() !== 'true') {
    throw new Error(`Not a git working tree: ${repoRoot}`);
  }

  const baseRevRes = runHardenedGit(
    resolvedRoot,
    ['rev-parse', '--verify', '--quiet', `${validatedRef}^{commit}`],
    env,
    timeoutMs
  );
  const baseSha = baseRevRes.stdout.trim();
  if (!baseRevRes.ok || !/^[0-9a-f]{40,64}$/i.test(baseSha)) {
    throw new Error(`Unable to resolve git base ref '${validatedRef}' to a commit`);
  }

  const headRevRes = runHardenedGit(
    resolvedRoot,
    ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
    env,
    timeoutMs
  );
  const headSha = headRevRes.stdout.trim();
  if (!headRevRes.ok || !/^[0-9a-f]{40,64}$/i.test(headSha)) {
    throw new Error('Unable to resolve HEAD to a commit');
  }

  const diffRes = runHardenedGit(
    resolvedRoot,
    ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', `${baseSha}...${headSha}`, '--'],
    env,
    timeoutMs
  );
  if (!diffRes.ok) {
    throw new Error(
      `git diff failed for '${validatedRef}...HEAD': ${diffRes.stderr.trim() || `exit ${diffRes.status}`}`
    );
  }

  const changedSet = new Set();
  const addPrPath = (raw) => {
    if (typeof raw !== 'string' || !raw) return;
    const norm = normalizePath(canonicalizeCollectedPath(raw));
    if (!norm) return;
    const lower = norm.toLowerCase();
    if (!includeCrewPaths && (lower === '.crew' || lower.startsWith('.crew/'))) return;
    changedSet.add(norm);
  };

  for (const p of parseNulSeparatedPaths(diffRes.stdout)) {
    addPrPath(p);
  }

  if (includeWorkingTree) {
    const wtDiffRes = runHardenedGit(
      resolvedRoot,
      ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--name-only', '-z', headSha, '--'],
      env,
      timeoutMs
    );
    if (!wtDiffRes.ok) {
      throw new Error(`git diff against HEAD failed: ${wtDiffRes.stderr.trim() || `exit ${wtDiffRes.status}`}`);
    }
    for (const p of parseNulSeparatedPaths(wtDiffRes.stdout)) {
      addPrPath(p);
    }
    const statusRes = runHardenedGit(
      resolvedRoot,
      ['status', '--porcelain=v1', '-z', '--untracked-files=all'],
      env,
      timeoutMs
    );
    if (!statusRes.ok) {
      throw new Error(`git status failed: ${statusRes.stderr.trim() || `exit ${statusRes.status}`}`);
    }
    for (const p of parsePorcelainStatusZ(statusRes.stdout).paths) {
      addPrPath(p);
    }
  }

  return {
    baseRef: validatedRef,
    baseSha,
    headSha,
    paths: [...changedSet].sort(lexCompare),
  };
}

function validateAndNormalizeMembers(plan) {
  if (!plan || typeof plan !== 'object' || Array.isArray(plan)) {
    throw new Error('Invalid flashmob plan: expected a plan object with members');
  }
  if (!Array.isArray(plan.members) || plan.members.length === 0) {
    throw new Error('Invalid flashmob plan: members must be a non-empty array');
  }

  const members = [];
  const byHandle = new Map();
  for (const rawMember of plan.members) {
    if (!rawMember || typeof rawMember !== 'object' || Array.isArray(rawMember)) {
      throw new Error('Invalid flashmob plan: each member must be an object');
    }
    const handle = typeof rawMember.handle === 'string' ? rawMember.handle.trim() : '';
    if (!slugOk(handle)) {
      throw new Error(`Invalid flashmob plan: member handle '${String(rawMember.handle ?? '')}' is not a lowercase slug`);
    }
    if (byHandle.has(handle)) {
      throw new Error(`Invalid flashmob plan: duplicate member handle '${handle}'`);
    }
    if (rawMember.writes !== undefined && typeof rawMember.writes !== 'boolean') {
      throw new Error(`Invalid flashmob plan: member '${handle}' writes must be a boolean`);
    }
    const writes = rawMember.writes === true;
    const rawOwns = rawMember.owns === undefined ? [] : rawMember.owns;
    if (!Array.isArray(rawOwns)) {
      throw new Error(`Invalid flashmob plan: member '${handle}' owns must be an array`);
    }
    const owns = [];
    for (const rawPath of rawOwns) {
      const norm = normalizePath(rawPath);
      if (!norm) {
        throw new Error(
          `Invalid flashmob plan: member '${handle}' path '${String(rawPath)}' is not a relative repo path`
        );
      }
      owns.push(norm);
    }
    const member = {
      handle,
      kind: typeof rawMember.kind === 'string' ? rawMember.kind : 'worker',
      writes,
      owns,
    };
    members.push(member);
    byHandle.set(handle, member);
  }
  return { members, byHandle };
}

function findOwningWriterHandle(normPath, writerMembers, excludeHandle = null) {
  if (!normPath) return null;
  // First check exact/descendant containment
  for (const writer of writerMembers) {
    if (excludeHandle && writer.handle === excludeHandle) continue;
    if (writer.owns.some((owned) => isPathOwnedByEntry(normPath, owned))) {
      return writer.handle;
    }
  }
  // Then check broader conflict (e.g. parent path colliding with a sibling's file)
  for (const writer of writerMembers) {
    if (excludeHandle && writer.handle === excludeHandle) continue;
    if (writer.owns.some((owned) => pathsConflict(normPath, owned))) {
      return writer.handle;
    }
  }
  return null;
}

function normalizeViolation(raw) {
  const kind =
    raw && Object.prototype.hasOwnProperty.call(VIOLATION_KIND_RANK, raw.kind)
      ? raw.kind
      : 'boundaryViolation';
  const rawOwner =
    raw && typeof raw.ownerHandle === 'string' && raw.ownerHandle.trim()
      ? sanitizeBoundedHandle(raw.ownerHandle)
      : null;
  return {
    kind,
    path: sanitizeDisplayPath(raw && raw.path !== undefined ? raw.path : ''),
    ownerHandle: rawOwner || null,
    reason: truncateReason(raw && raw.reason !== undefined ? raw.reason : ''),
  };
}

function compareViolations(a, b) {
  const kindDiff = (VIOLATION_KIND_RANK[a.kind] ?? 9) - (VIOLATION_KIND_RANK[b.kind] ?? 9);
  if (kindDiff !== 0) return kindDiff;
  const ownerPresenceDiff = (a.ownerHandle ? 0 : 1) - (b.ownerHandle ? 0 : 1);
  if (ownerPresenceDiff !== 0) return ownerPresenceDiff;
  let cmp = lexCompare(a.path, b.path);
  if (cmp !== 0) return cmp;
  cmp = lexCompare(a.ownerHandle ?? '', b.ownerHandle ?? '');
  if (cmp !== 0) return cmp;
  return lexCompare(a.reason, b.reason);
}

/**
 * Deterministically sort violations and prune trailing entries until
 * `Buffer.byteLength(JSON.stringify(verdict), 'utf8') <= maxBytes`.
 */
function capSliceAuditReport(report, maxBytes = MAX_SLICE_AUDIT_OUTPUT_BYTES) {
  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    throw new Error('Invalid slice audit report: expected an object');
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 128) {
    throw new Error(`Invalid maxBytes: expected integer >= 128 (got ${maxBytes})`);
  }

  const rawViolations = Array.isArray(report.violations) ? report.violations : [];
  const sortedViolations = rawViolations.map(normalizeViolation).sort(compareViolations);

  const priorOmitted =
    Number.isInteger(report.omittedCount) && report.omittedCount > 0 ? report.omittedCount : 0;
  const totalCount = Math.max(
    sortedViolations.length + priorOmitted,
    Number.isInteger(report.violationCount) && report.violationCount >= 0 ? report.violationCount : 0
  );

  const base = {
    schemaVersion: Number.isInteger(report.schemaVersion) ? report.schemaVersion : SCHEMA_VERSION,
    ok: totalCount === 0 && Boolean(report.ok),
    handle: typeof report.handle === 'string' ? sanitizeBoundedHandle(report.handle) : '',
    writesAllowed: Boolean(report.writesAllowed),
    checkedCount: Number.isInteger(report.checkedCount) && report.checkedCount >= 0 ? report.checkedCount : 0,
  };

  const fullCandidate = {
    ...base,
    violationCount: totalCount,
    truncated: priorOmitted > 0 || Boolean(report.truncated),
    omittedCount: totalCount - sortedViolations.length,
    violations: sortedViolations,
  };

  if (Buffer.byteLength(JSON.stringify(fullCandidate), 'utf8') <= maxBytes) {
    return fullCandidate;
  }

  const emptyEnvelope = {
    ...base,
    violationCount: totalCount,
    truncated: totalCount > 0 || priorOmitted > 0 || Boolean(report.truncated),
    omittedCount: totalCount,
    violations: [],
  };
  const emptyBytes = Buffer.byteLength(JSON.stringify(emptyEnvelope), 'utf8');
  if (emptyBytes > maxBytes) {
    throw new Error(
      `Invalid maxBytes: ${maxBytes} bytes is too small to fit empty slice audit report envelope (${emptyBytes} bytes)`
    );
  }

  let lo = 0;
  let hi = sortedViolations.length;
  let best = emptyEnvelope;

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = {
      ...base,
      violationCount: totalCount,
      truncated: mid < totalCount || priorOmitted > 0 || Boolean(report.truncated),
      omittedCount: totalCount - mid,
      violations: sortedViolations.slice(0, mid),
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

/**
 * Audit repository diff changes against a validated CrewFlashMob plan for a
 * specific member handle or across all declared writer slices (`handle: 'all'`).
 *
 * Options:
 * - `plan`: validated flashmob plan with `members`
 * - `handle`: member handle in `plan.members` or `'all'`
 * - `changedPaths`: optional array of repo-relative paths (if omitted, collected from git)
 * - `repoRoot` / `cwd`: git repository root (defaults to `process.cwd()` when `changedPaths` is omitted)
 * - `baseRef`: optional git ref passed to `git diff --name-only -z <baseRef>`
 * - `includeBoardPaths`: optional boolean (defaults to `false`, auto-enabled if plan owns `.crew/flashmob`)
 * - `maxBytes`: output cap in UTF-8 bytes (defaults to `MAX_SLICE_AUDIT_OUTPUT_BYTES = 8192`)
 * - `env`: optional environment object (always scrubbed before spawning git)
 */
function auditSliceChanges(options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid auditSliceChanges arguments: expected an options object');
  }
  const { plan, handle, changedPaths, repoRoot, cwd, baseRef, includeBoardPaths, maxBytes, env } = options;

  const { members, byHandle } = validateAndNormalizeMembers(plan);
  if (typeof handle !== 'string' || !handle.trim()) {
    throw new Error('Missing required handle: expected a plan member handle or "all"');
  }
  const normalizedHandle = handle.trim();
  const isAll = normalizedHandle === 'all';
  const targetMember = isAll ? null : byHandle.get(normalizedHandle);
  if (!isAll && !targetMember) {
    throw new Error(`Unknown flashmob member handle '${normalizedHandle}'`);
  }

  const effectiveMaxBytes =
    maxBytes === undefined
      ? MAX_SLICE_AUDIT_OUTPUT_BYTES
      : maxBytes;
  if (!Number.isInteger(effectiveMaxBytes) || effectiveMaxBytes < 128) {
    throw new Error(`Invalid maxBytes: expected integer >= 128 (got ${effectiveMaxBytes})`);
  }

  const planAuditsBoard = members.some((m) => m.owns.some((p) => pathsConflict(p, '.crew/flashmob')));
  const shouldIncludeBoard = Boolean(includeBoardPaths) || planAuditsBoard;

  let rawChangedList = [];
  let untrackedPaths = new Set();

  if (changedPaths !== undefined) {
    if (!Array.isArray(changedPaths)) {
      throw new Error('Invalid changedPaths: expected an array of repo-relative path strings');
    }
    const dedup = new Set();
    for (const rawItem of changedPaths) {
      if (typeof rawItem !== 'string' || !rawItem.trim() || rawItem.includes('\0')) {
        throw new Error('Invalid changedPaths entry: expected non-empty string without null bytes');
      }
      const canonical = canonicalizeCollectedPath(rawItem.trim());
      if (!shouldIncludeBoard && isFlashmobBoardPath(canonical)) continue;
      dedup.add(canonical);
    }
    rawChangedList = [...dedup].sort(lexCompare);
  } else {
    const targetRepoRoot =
      typeof repoRoot === 'string' && repoRoot.trim()
        ? repoRoot
        : typeof cwd === 'string' && cwd.trim()
          ? cwd
          : process.cwd();
    const collected = collectChangedPathDetails(targetRepoRoot, {
      baseRef,
      includeBoardPaths: shouldIncludeBoard,
      env,
    });
    rawChangedList = collected.paths;
    untrackedPaths = collected.untrackedPaths;
  }

  const writerMembers = members.filter((m) => m.writes === true);
  const explicitExactWriterPaths = new Set();
  for (const w of writerMembers) {
    for (const owned of w.owns) {
      explicitExactWriterPaths.add(owned.toLowerCase());
    }
  }

  const violations = [];
  let writesAllowed = false;

  if (isAll) {
    writesAllowed = writerMembers.length > 0;
    for (const rawPath of rawChangedList) {
      const norm = normalizePath(rawPath);
      const displayPath = norm || sanitizeDisplayPath(rawPath);
      if (!writesAllowed) {
        violations.push({
          kind: 'readOnlyMutation',
          path: displayPath,
          ownerHandle: null,
          reason: `No writer slices are declared in plan; '${displayPath}' must not be modified.`,
        });
        continue;
      }
      const owningWriter = norm
        ? writerMembers.find((w) => w.owns.some((owned) => isPathOwnedByEntry(norm, owned)))
        : null;
      if (!owningWriter) {
        const isUntracked = untrackedPaths.has(rawPath);
        violations.push({
          kind: 'boundaryViolation',
          path: displayPath,
          ownerHandle: null,
          reason: isUntracked
            ? `Untracked artifact '${displayPath}' does not belong to any declared writer slice.`
            : `Path '${displayPath}' does not belong to any declared writer slice.`,
        });
        continue;
      }
      if (untrackedPaths.has(rawPath) && isForbiddenUntrackedArtifact(norm, explicitExactWriterPaths)) {
        violations.push({
          kind: 'forbiddenArtifact',
          path: displayPath,
          ownerHandle: owningWriter.handle,
          reason: `Forbidden untracked artifact '${displayPath}' leaked inside writer slice '@${owningWriter.handle}'.`,
        });
      }
    }
  } else if (!targetMember.writes) {
    writesAllowed = false;
    for (const rawPath of rawChangedList) {
      const norm = normalizePath(rawPath);
      const displayPath = norm || sanitizeDisplayPath(rawPath);
      const ownerHandle = findOwningWriterHandle(norm, writerMembers, targetMember.handle);
      violations.push({
        kind: 'readOnlyMutation',
        path: displayPath,
        ownerHandle,
        reason: `Read-only member '@${targetMember.handle}' must not modify '${displayPath}'.`,
      });
    }
  } else {
    writesAllowed = true;
    for (const rawPath of rawChangedList) {
      const norm = normalizePath(rawPath);
      const displayPath = norm || sanitizeDisplayPath(rawPath);
      const inOwnSlice =
        Boolean(norm) && targetMember.owns.some((owned) => isPathOwnedByEntry(norm, owned));
      if (!inOwnSlice) {
        const ownerHandle = findOwningWriterHandle(norm, writerMembers, targetMember.handle);
        violations.push({
          kind: 'boundaryViolation',
          path: displayPath,
          ownerHandle,
          reason: ownerHandle
            ? `Path '${displayPath}' is outside '@${targetMember.handle}' ownership and belongs to sibling slice '@${ownerHandle}'.`
            : `Path '${displayPath}' is outside '@${targetMember.handle}' declared ownership.`,
        });
      }
    }
  }

  const fullVerdict = {
    schemaVersion: SCHEMA_VERSION,
    ok: violations.length === 0,
    handle: normalizedHandle,
    writesAllowed,
    checkedCount: rawChangedList.length,
    violationCount: violations.length,
    truncated: false,
    omittedCount: 0,
    violations,
  };

  return capSliceAuditReport(fullVerdict, effectiveMaxBytes);
}

module.exports = {
  SCHEMA_VERSION,
  MAX_SLICE_AUDIT_OUTPUT_BYTES,
  HARDENED_GIT_FLAGS,
  buildScrubbedGitEnv,
  validateBaseRef,
  isFlashmobBoardPath,
  collectChangedPaths,
  collectPrDiffPaths,
  capSliceAuditReport,
  auditSliceChanges,
};
