'use strict';
/**
 * Shared zero-dependency filesystem safety helpers for CrewFlashMob.
 *
 * Enforces fail-closed `lstatSync` symlink checks (ancestor chains, leaf targets,
 * and recursive directory trees), bounded regular-file UTF-8 reads (`O_NOFOLLOW`
 * where supported), atomic `wx` sibling-temp writes with guaranteed `.tmp`
 * cleanup on failure, and `$CREW_CONFIG_DIR` path resolution.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DARWIN_SYSTEM_SYMLINKS = new Set(['/var', '/tmp', '/etc']);

function assertNonEmptyPath(targetPath, label) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    throw new Error(`Invalid ${label || 'path'}: expected non-empty path without null bytes`);
  }
}

/**
 * Inspect `targetPath` via `fs.lstatSync` without following symlinks.
 * Throws if `targetPath` is a symlink (including dangling symlinks); returns `null` on `ENOENT`.
 */
function assertNotSymlinkIfExists(targetPath, label = 'path') {
  assertNonEmptyPath(targetPath, label);
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink at ${label}: ${targetPath}`);
    }
    return st;
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Walk every path component from `stopDir` (or filesystem root) down to `targetPath`
 * and verify no component is a symlink. Skips macOS system root symlinks (`/var`,
 * `/tmp`, `/etc`) only when they are intermediate ancestors, never when they are the leaf.
 */
function assertNoAncestorSymlinks(targetPath, label = 'path', stopDir = null) {
  assertNonEmptyPath(targetPath, label);
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const stop = stopDir ? path.resolve(stopDir) : root;

  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(targetPath)) {
    const isAbs = path.isAbsolute(targetPath);
    const rawRoot = isAbs ? path.parse(targetPath).root : '';
    let cur = isAbs ? rawRoot : process.cwd();
    const rawSegments = (isAbs ? targetPath.slice(rawRoot.length) : targetPath)
      .split(/[\\/]+/)
      .filter((seg) => seg.length > 0 && seg !== '.');
    for (let i = 0; i < rawSegments.length; i += 1) {
      const seg = rawSegments[i];
      if (seg === '..') {
        cur = path.dirname(cur);
        continue;
      }
      cur = path.join(cur, seg);
      const hasRemainingSegments = i < rawSegments.length - 1 && rawSegments[i + 1] !== '..';
      if (process.platform === 'darwin' && DARWIN_SYSTEM_SYMLINKS.has(cur) && hasRemainingSegments) {
        continue;
      }
      if (stop.startsWith(cur + path.sep)) {
        continue;
      }
      assertNotSymlinkIfExists(cur, label);
    }
  }

  const chain = [];
  let current = resolved;
  while (true) {
    chain.push(current);
    if (current === stop || current === root) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const p of chain.reverse()) {
    if (process.platform === 'darwin' && p !== resolved && DARWIN_SYSTEM_SYMLINKS.has(p)) {
      continue;
    }
    assertNotSymlinkIfExists(p, label);
  }
}

const MAX_TREE_DEPTH = 64;
const CEILING_TREE_DEPTH = 256;
const MAX_TREE_ENTRIES = 250000;
const CEILING_TREE_ENTRIES = 2000000;

function resolveTreeBound(explicitVal, envKey, defaultVal, ceilingVal, env = process.env) {
  let raw = explicitVal;
  if (raw === undefined && env && env[envKey] !== undefined && String(env[envKey]).trim() !== '') {
    raw = Number(String(env[envKey]).trim());
  }
  if (Number.isInteger(raw) && raw > 0) {
    return Math.min(raw, ceilingVal);
  }
  return defaultVal;
}

function dirIdentityKey(st) {
  if (!st || typeof st.ino !== 'number' || st.ino === 0) return null;
  return `${st.dev}:${st.ino}`;
}

/**
 * Walk an existing directory tree iteratively with `fs.lstatSync` (never following
 * symlinks) and throw immediately if the root or any nested file/subdirectory is a symlink.
 * Enforces `(dev, ino)` directory cycle detection plus configurable depth and entry bounds
 * (`options.maxDepth` / `CREW_MAX_TREE_DEPTH`, `options.maxEntries` / `CREW_MAX_TREE_ENTRIES`).
 * Returns `null` if `rootPath` does not exist (`ENOENT`).
 */
function assertNoSymlinksInTree(rootPath, label = 'directory tree', options = {}) {
  const rootStat = assertNotSymlinkIfExists(rootPath, label);
  if (!rootStat || !rootStat.isDirectory()) return rootStat;

  const env = options && options.env && typeof options.env === 'object' ? options.env : process.env;
  const maxDepth = resolveTreeBound(options.maxDepth, 'CREW_MAX_TREE_DEPTH', MAX_TREE_DEPTH, CEILING_TREE_DEPTH, env);
  const maxEntries = resolveTreeBound(
    options.maxEntries,
    'CREW_MAX_TREE_ENTRIES',
    MAX_TREE_ENTRIES,
    CEILING_TREE_ENTRIES,
    env
  );

  const visitedDirs = new Set();
  const rootId = dirIdentityKey(rootStat);
  if (rootId) visitedDirs.add(rootId);

  let entriesScanned = 0;
  const stack = [{ dir: path.resolve(rootPath), depth: 0 }];
  while (stack.length > 0) {
    const { dir: currentDir, depth } = stack.pop();
    if (depth > maxDepth) {
      throw new Error(
        `Directory tree exceeds safe depth limit (${maxDepth}) in ${label}: ${currentDir} (raise via CREW_MAX_TREE_DEPTH, max ${CEILING_TREE_DEPTH})`
      );
    }
    const entries = fs.readdirSync(currentDir).sort().reverse();
    for (const entryName of entries) {
      entriesScanned += 1;
      if (entriesScanned > maxEntries) {
        throw new Error(
          `Directory tree exceeds safe entry limit (${maxEntries}) in ${label}: ${rootPath} (raise via CREW_MAX_TREE_ENTRIES, max ${CEILING_TREE_ENTRIES})`
        );
      }
      const entryPath = path.join(currentDir, entryName);
      const st = fs.lstatSync(entryPath);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing nested symlink in ${label}: ${entryPath}`);
      }
      if (st.isDirectory()) {
        const dirId = dirIdentityKey(st);
        if (dirId) {
          if (visitedDirs.has(dirId)) continue;
          visitedDirs.add(dirId);
        }
        stack.push({ dir: entryPath, depth: depth + 1 });
      }
    }
  }
  return rootStat;
}

/**
 * Read a UTF-8 regular file after verifying no ancestor or leaf symlinks exist,
 * `st.isFile()` holds, and byte size does not exceed `maxBytes`.
 */
function readRegularFileBounded(filePath, maxBytes, label = 'file', stopDir = null) {
  if (!Number.isInteger(maxBytes) || maxBytes < 0) {
    throw new Error(`Invalid maxBytes for ${label}: ${maxBytes}`);
  }
  assertNoAncestorSymlinks(filePath, label, stopDir);
  const resolved = path.resolve(filePath);
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink at ${label}: ${filePath}`);
  }
  if (!st.isFile()) {
    throw new Error(`Invalid ${label}: must be a regular file (${filePath})`);
  }
  if (st.size > maxBytes) {
    throw new Error(`Invalid ${label}: size ${st.size} bytes exceeds ${maxBytes} byte limit (${filePath})`);
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(resolved, openFlags);
  try {
    const fdSt = fs.fstatSync(fd);
    if (!fdSt.isFile()) {
      throw new Error(`Invalid ${label}: must be a regular file (${filePath})`);
    }
    if (fdSt.size > maxBytes) {
      throw new Error(`Invalid ${label}: size ${fdSt.size} bytes exceeds ${maxBytes} byte limit (${filePath})`);
    }
    if (maxBytes === 0) {
      const probe = Buffer.alloc(1);
      if (fs.readSync(fd, probe, 0, 1, 0) > 0) {
        throw new Error(`Invalid ${label}: content exceeds 0 byte limit (${filePath})`);
      }
      return '';
    }
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) {
        throw new Error(`Invalid ${label}: content exceeds ${maxBytes} byte limit (${filePath})`);
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Atomically write `content` to `filePath` via an exclusive (`wx`) sibling `.tmp` file
 * after verifying `assertNoAncestorSymlinks`. Guarantees `.tmp` cleanup if write or rename fails.
 */
function writeAtomicNoFollow(filePath, content, label = 'file', mode = 0o600, stopDir = null) {
  if (typeof content !== 'string' && !Buffer.isBuffer(content)) {
    throw new TypeError(`Invalid content for ${label}: expected string or Buffer`);
  }
  assertNoAncestorSymlinks(filePath, label, stopDir);
  const resolved = path.resolve(filePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });

  const tmpPath = `${resolved}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let createdTmp = false;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode, flag: 'wx' });
    createdTmp = true;
    if (process.platform !== 'win32') {
      fs.chmodSync(tmpPath, mode);
    }
    assertNotSymlinkIfExists(resolved, label);
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    if (createdTmp || (err && err.code !== 'EEXIST')) {
      try {
        const st = fs.lstatSync(tmpPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          fs.unlinkSync(tmpPath);
        }
      } catch {
        // Best-effort cleanup if tmpPath was never created or already removed
      }
    }
    throw err;
  }
}

function getHomeDir(env = process.env) {
  const safeEnv = env || process.env;
  const fromEnv = [safeEnv.HOME, safeEnv.USERPROFILE].find(
    (v) => typeof v === 'string' && v.trim() !== ''
  );
  return fromEnv ? fromEnv.trim() : os.homedir();
}

/**
 * Resolve the Crew configuration root directory supporting `CREW_CONFIG_DIR`,
 * `XDG_CONFIG_HOME`, and `HOME` / `USERPROFILE` fallbacks.
 */
function resolveCrewConfigDir(env = process.env) {
  const safeEnv = env || process.env;
  if (safeEnv.CREW_CONFIG_DIR && String(safeEnv.CREW_CONFIG_DIR).trim()) {
    return path.resolve(String(safeEnv.CREW_CONFIG_DIR).trim());
  }
  const home = getHomeDir(safeEnv);
  const configBase =
    safeEnv.XDG_CONFIG_HOME && String(safeEnv.XDG_CONFIG_HOME).trim()
      ? path.resolve(String(safeEnv.XDG_CONFIG_HOME).trim())
      : path.join(home, '.config');
  return path.join(configBase, 'crew');
}

module.exports = {
  DARWIN_SYSTEM_SYMLINKS,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
  getHomeDir,
  resolveCrewConfigDir,
};
