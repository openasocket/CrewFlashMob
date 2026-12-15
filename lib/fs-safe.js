'use strict';
/**
 * Shared zero-dependency filesystem safety helpers for CrewFlashMob.
 *
 * Enforces fail-closed `lstatSync` symlink checks (ancestor chains, leaf targets,
 * and recursive directory trees), bounded regular-file UTF-8 reads (`O_NOFOLLOW`
 * where supported), atomic `wx` sibling-temp writes with guaranteed `.tmp`
 * cleanup on failure, exclusive sibling `.lock` serialization (`withExclusiveLock`),
 * and `$CREW_CONFIG_DIR` path resolution.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');

const DARWIN_SYSTEM_SYMLINKS = new Set(['/var', '/tmp', '/etc']);
const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const DEFAULT_LOCK_STALE_MS = 30000;
const MAX_RECOVER_STALE_MS = 2000;
const LOCK_RETRY_MIN_MS = 5;
const LOCK_RETRY_MAX_MS = 25;
const MAX_LOCK_BYTES = 4096;
const LOCK_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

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
  let leafStat = null;
  for (const p of chain.reverse()) {
    if (process.platform === 'darwin' && p !== resolved && DARWIN_SYSTEM_SYMLINKS.has(p)) {
      continue;
    }
    leafStat = assertNotSymlinkIfExists(p, label);
  }
  return leafStat;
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

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(LOCK_WAIT_ARRAY, 0, 0, Math.ceil(ms));
}

function writeAllSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) {
      throw new Error('Short write while writing lockfile');
    }
    offset += written;
  }
}

function sameFileIdentity(a, b) {
  if (!a || !b) return false;
  if (a.ino !== 0 && b.ino !== 0) {
    return a.dev === b.dev && a.ino === b.ino;
  }
  return a.mtimeMs === b.mtimeMs && a.size === b.size;
}

function readLockMetaNoFollow(lockPath, lockLabel) {
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(lockPath, openFlags);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    if (err && err.code === 'ELOOP') {
      throw new Error(`Refusing symlink at ${lockLabel}: ${lockPath}`);
    }
    throw err;
  }
  try {
    const fdSt = fs.fstatSync(fd);
    if (!fdSt.isFile()) {
      throw new Error(`Refusing non-regular lockfile at ${lockLabel}: ${lockPath}`);
    }
    if (fdSt.size > MAX_LOCK_BYTES) {
      return { stat: fdSt, meta: null };
    }
    const buf = Buffer.allocUnsafe(Math.max(1, fdSt.size));
    let total = 0;
    while (total < fdSt.size) {
      const n = fs.readSync(fd, buf, total, fdSt.size - total, null);
      if (n === 0) break;
      total += n;
    }
    const raw = buf.subarray(0, total).toString('utf8');
    let meta = null;
    if (raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          meta = parsed;
        }
      } catch {
        meta = null;
      }
    }
    return { stat: fdSt, meta };
  } finally {
    fs.closeSync(fd);
  }
}

function parseLockCreatedAtMs(meta) {
  if (!meta || typeof meta !== 'object') return null;
  const raw = meta.createdAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function isLockExpired(stat, meta, now, staleMs) {
  const mtimeAge = now - stat.mtimeMs;
  const createdAtMs = parseLockCreatedAtMs(meta);
  const metaAge = createdAtMs !== null ? now - createdAtMs : -Infinity;
  return Math.max(mtimeAge, metaAge) > staleMs;
}

function isOwnedLock(current, ownerStat, token, pid, createdAt) {
  if (!current || !current.stat || !current.meta) return false;
  if (!sameFileIdentity(current.stat, ownerStat)) return false;
  return (
    current.meta.token === token &&
    current.meta.pid === pid &&
    current.meta.createdAt === createdAt
  );
}

function tryAcquireRecoveryGuard(recoverPath, recoverLabel, staleMs) {
  const recoverStaleMs = Math.min(staleMs, MAX_RECOVER_STALE_MS);
  const existing = assertNotSymlinkIfExists(recoverPath, recoverLabel);
  if (existing) {
    if (!existing.isFile()) {
      throw new Error(`Refusing non-regular lockfile at ${recoverLabel}: ${recoverPath}`);
    }
    if (Date.now() - existing.mtimeMs > recoverStaleMs) {
      try {
        const recheck = assertNotSymlinkIfExists(recoverPath, recoverLabel);
        if (recheck && recheck.isFile() && sameFileIdentity(recheck, existing)) {
          fs.unlinkSync(recoverPath);
        }
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    }
  }

  let fd;
  try {
    fd = fs.openSync(recoverPath, 'wx', 0o600);
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      const st = assertNotSymlinkIfExists(recoverPath, recoverLabel);
      if (st && !st.isFile()) {
        throw new Error(`Refusing non-regular lockfile at ${recoverLabel}: ${recoverPath}`);
      }
      return null;
    }
    throw err;
  }

  let guardStat = null;
  try {
    guardStat = fs.fstatSync(fd);
    if (process.platform !== 'win32') {
      fs.fchmodSync(fd, 0o600);
    }
    guardStat = fs.fstatSync(fd);
  } catch (guardErr) {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close failure after guard setup error
    }
    if (guardStat) {
      try {
        const st = fs.lstatSync(recoverPath);
        if (!st.isSymbolicLink() && st.isFile() && sameFileIdentity(st, guardStat)) {
          fs.unlinkSync(recoverPath);
        }
      } catch {
        // Best-effort cleanup of partially initialized recovery guard
      }
    }
    throw guardErr;
  }
  fs.closeSync(fd);

  let released = false;
  return () => {
    if (released) return;
    released = true;
    try {
      const st = fs.lstatSync(recoverPath);
      if (!st.isSymbolicLink() && st.isFile() && sameFileIdentity(st, guardStat)) {
        fs.unlinkSync(recoverPath);
      }
    } catch {
      // Best-effort cleanup if already removed
    }
  };
}

function tryRecoverStaleLock(
  lockPath,
  recoverPath,
  lockLabel,
  recoverLabel,
  observedStat,
  observedMeta,
  staleMs
) {
  const releaseGuard = tryAcquireRecoveryGuard(recoverPath, recoverLabel, staleMs);
  if (!releaseGuard) return false;
  try {
    const st = assertNotSymlinkIfExists(lockPath, lockLabel);
    if (!st) return true;
    if (!st.isFile()) {
      throw new Error(`Refusing non-regular lockfile at ${lockLabel}: ${lockPath}`);
    }
    const current = readLockMetaNoFollow(lockPath, lockLabel);
    if (!current) return true;
    if (!sameFileIdentity(current.stat, observedStat)) return false;
    if (
      observedMeta &&
      observedMeta.token !== undefined &&
      (!current.meta || current.meta.token !== observedMeta.token)
    ) {
      return false;
    }
    if (!isLockExpired(current.stat, current.meta, Date.now(), staleMs)) {
      return false;
    }
    try {
      fs.unlinkSync(lockPath);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    return true;
  } finally {
    releaseGuard();
  }
}

/**
 * Serialize critical-section access to `targetPath` via a sibling `<targetPath>.lock`
 * created with `fs.openSync(lockPath, 'wx', 0o600)`.
 *
 * Enforces fail-closed ancestor/leaf symlink rejection, writes `{ pid, createdAt, token }`
 * metadata and closes the lock fd immediately, retries on `EEXIST` with bounded jitter
 * up to `timeoutMs` (default `5000ms`), safely recovers stale locks older than `staleMs`
 * (default `30000ms`) after non-symlink `lstatSync` verification, and only unlinks the
 * owned `.lock` file in `finally` (never unlinking a lock stolen after expiry).
 */
function withExclusiveLock(targetPath, fn, opts = {}) {
  if (typeof fn !== 'function') {
    throw new TypeError('withExclusiveLock requires a callback function');
  }
  if (util.types.isAsyncFunction(fn)) {
    throw new TypeError('withExclusiveLock requires a synchronous callback');
  }
  if (opts !== undefined && opts !== null && (typeof opts !== 'object' || Array.isArray(opts))) {
    throw new TypeError('withExclusiveLock options must be an object');
  }

  const safeOpts = opts || {};
  const label =
    typeof safeOpts.label === 'string' && safeOpts.label.trim() ? safeOpts.label.trim() : 'file';
  const stopDir = safeOpts.stopDir !== undefined ? safeOpts.stopDir : null;
  const timeoutMs =
    safeOpts.timeoutMs !== undefined ? safeOpts.timeoutMs : DEFAULT_LOCK_TIMEOUT_MS;
  const staleMs = safeOpts.staleMs !== undefined ? safeOpts.staleMs : DEFAULT_LOCK_STALE_MS;

  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new RangeError(`Invalid timeoutMs for ${label} lock: ${timeoutMs}`);
  }
  if (typeof staleMs !== 'number' || !Number.isFinite(staleMs) || staleMs <= 0) {
    throw new RangeError(`Invalid staleMs for ${label} lock: ${staleMs}`);
  }

  const lockLabel = `${label} lock`;
  const recoverLabel = `${label} lock recovery`;

  assertNoAncestorSymlinks(targetPath, label, stopDir);
  const resolvedTarget = path.resolve(targetPath);
  const dir = path.dirname(resolvedTarget);
  const lockPath = `${resolvedTarget}.lock`;
  const recoverPath = `${lockPath}.recover`;

  const preLockStat = assertNoAncestorSymlinks(lockPath, lockLabel, stopDir);
  if (preLockStat && !preLockStat.isFile()) {
    throw new Error(`Refusing non-regular lockfile at ${lockLabel}: ${lockPath}`);
  }

  fs.mkdirSync(dir, { recursive: true });

  const pid = process.pid;
  const token = crypto.randomBytes(16).toString('hex');
  const deadline = Date.now() + timeoutMs;
  let ownerStat = null;
  let createdAt = 0;
  let immediateRetries = 0;
  const maxImmediateRetries = 8;

  while (true) {
    const existingBeforeOpen = assertNoAncestorSymlinks(lockPath, lockLabel, stopDir);
    if (existingBeforeOpen && !existingBeforeOpen.isFile()) {
      throw new Error(`Refusing non-regular lockfile at ${lockLabel}: ${lockPath}`);
    }

    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }

      const st = assertNotSymlinkIfExists(lockPath, lockLabel);
      if (!st) {
        if (immediateRetries < maxImmediateRetries && Date.now() <= deadline) {
          immediateRetries += 1;
          continue;
        }
      } else {
        if (!st.isFile()) {
          throw new Error(`Refusing non-regular lockfile at ${lockLabel}: ${lockPath}`);
        }
        const observed = readLockMetaNoFollow(lockPath, lockLabel);
        if (!observed) {
          if (immediateRetries < maxImmediateRetries && Date.now() <= deadline) {
            immediateRetries += 1;
            continue;
          }
        } else if (isLockExpired(observed.stat, observed.meta, Date.now(), staleMs)) {
          const recovered = tryRecoverStaleLock(
            lockPath,
            recoverPath,
            lockLabel,
            recoverLabel,
            observed.stat,
            observed.meta,
            staleMs
          );
          if (recovered && immediateRetries < maxImmediateRetries) {
            immediateRetries += 1;
            continue;
          }
        }
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        const timeoutErr = new Error(
          `Timed out after ${timeoutMs}ms waiting for ${lockLabel}: ${lockPath}`
        );
        timeoutErr.code = 'ETIMEDOUT';
        throw timeoutErr;
      }
      const jitter = crypto.randomInt(LOCK_RETRY_MIN_MS, LOCK_RETRY_MAX_MS + 1);
      sleepSync(Math.min(jitter, remaining));
      continue;
    }

    createdAt = Date.now();
    let partialStat = null;
    try {
      partialStat = fs.fstatSync(fd);
      if (process.platform !== 'win32') {
        fs.fchmodSync(fd, 0o600);
      }
      const payload = Buffer.from(JSON.stringify({ pid, createdAt, token }) + '\n', 'utf8');
      writeAllSync(fd, payload);
      ownerStat = fs.fstatSync(fd);
    } catch (writeErr) {
      if (!partialStat) {
        try {
          partialStat = fs.fstatSync(fd);
        } catch {
          // Ignore fstat failure after write error
        }
      }
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure after write error
      }
      if (partialStat) {
        try {
          const st = fs.lstatSync(lockPath);
          if (!st.isSymbolicLink() && st.isFile() && sameFileIdentity(st, partialStat)) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // Best-effort cleanup of partially written lockfile
        }
      }
      throw writeErr;
    }
    fs.closeSync(fd);
    break;
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;

    const unlinkIfOwned = () => {
      let st;
      try {
        st = fs.lstatSync(lockPath);
      } catch {
        return;
      }
      if (st.isSymbolicLink() || !st.isFile()) return;
      let current;
      try {
        current = readLockMetaNoFollow(lockPath, lockLabel);
      } catch {
        return;
      }
      if (!isOwnedLock(current, ownerStat, token, pid, createdAt)) return;
      try {
        fs.unlinkSync(lockPath);
      } catch (err) {
        if (!err || err.code !== 'ENOENT') throw err;
      }
    };

    const nearExpiry = Date.now() - createdAt >= Math.max(0, staleMs - 1000);
    if (!nearExpiry) {
      unlinkIfOwned();
      return;
    }

    let releaseGuard = null;
    const guardDeadline = Date.now() + 250;
    while (true) {
      try {
        releaseGuard = tryAcquireRecoveryGuard(recoverPath, recoverLabel, staleMs);
      } catch {
        unlinkIfOwned();
        return;
      }
      if (releaseGuard) break;
      if (Date.now() >= guardDeadline) {
        // Another worker holds the recovery guard; if our lock is already past staleMs,
        // do not fall back to an unguarded unlinkSync that could race a fresh lock.
        if (Date.now() - createdAt <= staleMs) {
          unlinkIfOwned();
        }
        return;
      }
      sleepSync(crypto.randomInt(2, 8));
    }
    try {
      unlinkIfOwned();
    } finally {
      releaseGuard();
    }
  };

  try {
    const result = fn();
    if (
      result !== null &&
      (typeof result === 'object' || typeof result === 'function') &&
      typeof result.then === 'function'
    ) {
      if (typeof result.catch === 'function') {
        result.catch(() => {});
      }
      throw new TypeError(
        'withExclusiveLock callback must be synchronous and must not return a Promise'
      );
    }
    return result;
  } finally {
    release();
  }
}

function getHomeDir(env = process.env) {
  const safeEnv = env || process.env;
  const fromEnv = [safeEnv.HOME, safeEnv.USERPROFILE].find(
    (v) => typeof v === 'string' && v.trim() !== ''
  );
  return fromEnv ? fromEnv.trim() : os.homedir();
}

function isPathSegChar(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 46 ||
    code === 95 ||
    code === 45 ||
    code === 43
  );
}

function scrubUnixPrefixPatternLinear(input, prefix, segCount, replacement) {
  if (!input || !input.includes(prefix)) return input;
  let out = '';
  let cursor = 0;
  while (cursor < input.length) {
    const idx = input.indexOf(prefix, cursor);
    if (idx === -1) {
      out += input.slice(cursor);
      break;
    }
    out += input.slice(cursor, idx);
    let pos = idx + prefix.length;
    let matchedSegs = 0;
    let ok = true;
    while (matchedSegs < segCount) {
      const segStart = pos;
      while (pos < input.length && isPathSegChar(input.charCodeAt(pos))) {
        pos += 1;
      }
      if (pos === segStart || pos - segStart > 96) {
        ok = false;
        break;
      }
      matchedSegs += 1;
      if (matchedSegs < segCount) {
        if (pos >= input.length || input.charCodeAt(pos) !== 47) {
          ok = false;
          break;
        }
        pos += 1;
      }
    }
    if (ok && pos < input.length && input.charCodeAt(pos) === 47) {
      out += replacement;
      cursor = pos;
    } else {
      out += prefix;
      cursor = idx + prefix.length;
    }
  }
  return out;
}

/**
 * Scrub local workstation home paths, optional `workspaceRoot`, and macOS `/var/folders/...`
 * temporary sandbox prefixes in strictly `O(N)` time (zero backtracking regexes).
 */
function scrubWorkstationHomePath(text, env = process.env, options = {}) {
  let out = String(text ?? '');
  if (!out) return '';
  const safeOpts = options && typeof options === 'object' ? options : {};

  const stripTrailingSlashes = (raw) => {
    if (typeof raw !== 'string') return '';
    let s = raw.trim();
    while (s.length > 1 && (s.endsWith('/') || s.endsWith('\\'))) {
      s = s.slice(0, -1);
    }
    return s.length > 1 && s !== '/' ? s : '';
  };

  const expandDarwinPrivateVariants = (dirPath) => {
    const clean = stripTrailingSlashes(dirPath);
    if (!clean) return [];
    const variants = [clean];
    if (clean.startsWith('/private/var/')) {
      variants.push(clean.slice('/private'.length));
    } else if (clean.startsWith('/var/')) {
      variants.push(`/private${clean}`);
    }
    return variants;
  };

  if (safeOpts.workspaceRoot) {
    for (const wsVariant of expandDarwinPrivateVariants(safeOpts.workspaceRoot).sort((a, b) => b.length - a.length)) {
      if (out.includes(wsVariant)) {
        out = out.split(wsVariant).join('.');
      }
    }
  }

  const candidateHomes = new Set();
  const addHome = (candidate) => {
    const clean = stripTrailingSlashes(candidate);
    if (clean) candidateHomes.add(clean);
  };
  addHome(getHomeDir(env));
  try {
    addHome(os.homedir());
  } catch {
    // Non-fatal
  }
  try {
    const info = os.userInfo();
    if (info && info.homedir) addHome(info.homedir);
  } catch {
    // Non-fatal
  }
  for (const h of [...candidateHomes].sort((a, b) => b.length - a.length)) {
    if (out.includes(h)) {
      out = out.split(h).join('~');
    }
  }

  out = scrubUnixPrefixPatternLinear(out, '/Users/', 1, '~');
  out = scrubUnixPrefixPatternLinear(out, '/home/', 1, '~');

  if (safeOpts.scrubTmpDir === true) {
    try {
      for (const tmpVariant of expandDarwinPrivateVariants(os.tmpdir()).sort((a, b) => b.length - a.length)) {
        if (out.includes(tmpVariant)) {
          out = out.split(tmpVariant).join('<TMPDIR>');
        }
      }
    } catch {
      // Non-fatal
    }
    out = scrubUnixPrefixPatternLinear(out, '/private/var/folders/', 3, '<TMPDIR>');
    out = scrubUnixPrefixPatternLinear(out, '/var/folders/', 3, '<TMPDIR>');
  }

  return out;
}

const AUTO_UPDATE_TMP_SEGMENT_RE = /^cfm-auto-update-[0-9a-f]/i;

function normalizePathForContainment(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return '';
  let resolved = path.resolve(targetPath.trim());
  if (process.platform === 'darwin') {
    if (resolved === '/var' || resolved.startsWith('/var/')) {
      resolved = `/private${resolved}`;
    } else if (resolved === '/tmp' || resolved.startsWith('/tmp/')) {
      resolved = `/private${resolved}`;
    }
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Return true iff `targetPath` equals `baseDir` or is a descendant of `baseDir`
 * (using lexical containment + macOS `/var`/`/tmp` -> `/private/*` normalization,
 * never following untrusted symlinks).
 */
function isPathInsideDir(targetPath, baseDir) {
  const normTarget = normalizePathForContainment(targetPath);
  const normBase = normalizePathForContainment(baseDir);
  if (!normTarget || !normBase) return false;
  const rel = path.relative(normBase, normTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Return true if `targetPath` contains a CrewFlashMob ephemeral auto-update
 * temp-clone directory segment (`cfm-auto-update-<hex>...`).
 */
function isAutoUpdateTempPath(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  const segments = targetPath.split(/[\\/]+/).filter(Boolean);
  return segments.some((seg) => AUTO_UPDATE_TMP_SEGMENT_RE.test(seg));
}

/**
 * Return true if `targetPath` lives inside an ephemeral OS/env temp directory
 * (`os.tmpdir()`, `TMPDIR`, `TEMP`, `TMP`, POSIX `/tmp`, or `cfm-auto-update-*`).
 *
 * If `home` is provided and `home` itself lives inside a temp root (e.g., an
 * isolated test `$HOME`), paths inside `home` are treated as persistent relative
 * to `home` (unless they contain an explicit `cfm-auto-update-*` segment).
 */
function isEphemeralTempPath(targetPath, home = null, env = process.env) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  if (isAutoUpdateTempPath(targetPath)) return true;

  const safeEnv = env && typeof env === 'object' ? env : process.env;
  const tempRoots = new Set();
  const addTempRoot = (candidate) => {
    if (typeof candidate !== 'string' || !candidate.trim()) return;
    try {
      tempRoots.add(path.resolve(candidate.trim()));
    } catch {
      // ignore invalid path
    }
  };
  try {
    addTempRoot(os.tmpdir());
  } catch {
    // ignore
  }
  if (process.platform !== 'win32') {
    addTempRoot('/tmp');
    addTempRoot('/private/tmp');
  }
  addTempRoot(safeEnv.TMPDIR);
  addTempRoot(safeEnv.TEMP);
  addTempRoot(safeEnv.TMP);

  const resolvedHome = typeof home === 'string' && home.trim() ? path.resolve(home.trim()) : null;
  for (const tmpRoot of tempRoots) {
    if (!isPathInsideDir(targetPath, tmpRoot)) continue;
    if (resolvedHome && isPathInsideDir(resolvedHome, tmpRoot) && isPathInsideDir(targetPath, resolvedHome)) {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Resolve the persistent standalone CrewFlashMob CLI runtime directory
 * (`~/.local/share/crew-flashmob/cli` by default).
 */
function resolveStandaloneCliDir(home = null, env = process.env, explicitDir = null) {
  if (typeof explicitDir === 'string' && explicitDir.trim()) {
    return path.resolve(explicitDir.trim());
  }
  const resolvedHome =
    typeof home === 'string' && home.trim() ? path.resolve(home.trim()) : getHomeDir(env);
  return path.join(resolvedHome, '.local', 'share', 'crew-flashmob', 'cli');
}

function lstatExistsSafe(targetPath) {
  try {
    fs.lstatSync(targetPath);
    return true;
  } catch (err) {
    if (err && err.code === 'ENOENT') return false;
    throw err;
  }
}

/**
 * Atomically copy `items` from `srcDir` into `destDir` via a sibling staging dir
 * with fail-closed symlink verification and recoverable backup-swap.
 *
 * When `options.keepBackup` is true, returns `{ destDir, synced, commit, rollback }`
 * so callers can run post-sync validation and roll back to the previous runtime on failure.
 */
function syncDirectoryBundleAtomic(srcDir, destDir, items, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const label = opts.label || 'bundle destination';
  const resolvedSrc = path.resolve(srcDir);
  const resolvedDest = path.resolve(destDir);
  const keepBackup = Boolean(opts.keepBackup);
  const requiredFiles = Array.isArray(opts.requiredFiles) ? opts.requiredFiles : [];

  if (resolvedSrc === resolvedDest) {
    return {
      destDir: resolvedDest,
      synced: false,
      skippedSamePath: true,
      commit() {},
      rollback() {},
    };
  }

  let stopDir = opts.stopDir ? path.resolve(opts.stopDir) : null;
  if (!stopDir && opts.home) {
    const resolvedHome = path.resolve(opts.home);
    stopDir = isPathInsideDir(resolvedDest, resolvedHome) ? resolvedHome : path.dirname(resolvedDest);
  }

  assertNoAncestorSymlinks(resolvedDest, label, stopDir);
  const existingDest = assertNoSymlinksInTree(resolvedDest, label);
  if (existingDest && !existingDest.isDirectory()) {
    throw new Error(`Invalid ${label}: must be a directory (${destDir})`);
  }

  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  assertNoAncestorSymlinks(resolvedDest, label, stopDir);

  const suffix = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const stageDir = `${resolvedDest}.${suffix}.tmp`;
  const backupDir = `${resolvedDest}.${suffix}.bak`;
  assertNotSymlinkIfExists(stageDir, `${label} staging dir`);
  assertNotSymlinkIfExists(backupDir, `${label} backup dir`);

  let movedToBackup = false;
  let swappedIntoPlace = false;
  try {
    fs.mkdirSync(stageDir, { recursive: false, mode: 0o755 });
    for (const item of items) {
      const srcPath = path.join(resolvedSrc, item);
      if (!lstatExistsSafe(srcPath)) continue;
      assertNoSymlinksInTree(srcPath, `${label} source ${item}`);
      const stageItemPath = path.join(stageDir, item);
      fs.cpSync(srcPath, stageItemPath, {
        recursive: true,
        force: false,
        errorOnExist: true,
        dereference: false,
      });
    }
    for (const relFile of requiredFiles) {
      const reqPath = path.join(stageDir, relFile);
      const reqSt = assertNotSymlinkIfExists(reqPath, `${label} required file ${relFile}`);
      if (!reqSt || !reqSt.isFile()) {
        throw new Error(`Missing required file in ${label}: ${relFile}`);
      }
    }
    assertNoSymlinksInTree(stageDir, `${label} staging dir`);

    const preSwapDest = assertNoSymlinksInTree(resolvedDest, label);
    if (preSwapDest && !preSwapDest.isDirectory()) {
      throw new Error(`Invalid ${label}: must be a directory (${destDir})`);
    }
    if (preSwapDest) {
      fs.renameSync(resolvedDest, backupDir);
      movedToBackup = true;
    }
    fs.renameSync(stageDir, resolvedDest);
    swappedIntoPlace = true;
  } catch (err) {
    if (movedToBackup && !swappedIntoPlace) {
      try {
        if (!lstatExistsSafe(resolvedDest) && lstatExistsSafe(backupDir)) {
          fs.renameSync(backupDir, resolvedDest);
        }
      } catch {
        // Best-effort restore
      }
    }
    try {
      const st = assertNotSymlinkIfExists(stageDir, `${label} staging cleanup`);
      if (st) fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup
    }
    throw err;
  }

  let finalized = false;
  const commit = () => {
    if (finalized) return;
    finalized = true;
    if (movedToBackup) {
      try {
        const bakSt = assertNotSymlinkIfExists(backupDir, `${label} backup cleanup`);
        if (bakSt) fs.rmSync(backupDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup
      }
    }
  };
  const rollback = () => {
    if (finalized) return;
    finalized = true;
    try {
      const curSt = assertNotSymlinkIfExists(resolvedDest, `${label} rollback target`);
      if (curSt) fs.rmSync(resolvedDest, { recursive: true, force: true });
      if (movedToBackup && lstatExistsSafe(backupDir)) {
        fs.renameSync(backupDir, resolvedDest);
      }
    } catch {
      // Best-effort rollback
    }
  };

  if (!keepBackup) {
    commit();
  }

  return {
    destDir: resolvedDest,
    synced: true,
    commit,
    rollback,
  };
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
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_LOCK_STALE_MS,
  assertNotSymlinkIfExists,
  assertNoAncestorSymlinks,
  assertNoSymlinksInTree,
  readRegularFileBounded,
  writeAtomicNoFollow,
  withExclusiveLock,
  getHomeDir,
  scrubWorkstationHomePath,
  resolveCrewConfigDir,
  isPathInsideDir,
  isAutoUpdateTempPath,
  isEphemeralTempPath,
  resolveStandaloneCliDir,
  syncDirectoryBundleAtomic,
};
