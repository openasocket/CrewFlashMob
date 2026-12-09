'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const FS_SAFE_PATH = path.resolve(__dirname, '..', 'lib', 'fs-safe.js');
const {
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_LOCK_STALE_MS,
  withExclusiveLock,
  writeAtomicNoFollow,
  readRegularFileBounded,
} = require('../lib/fs-safe');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runNodeScript(code, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', code], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (exitCode) => {
      resolve({ exitCode, stdout, stderr });
    });
  });
}

test('withExclusiveLock: writes { pid, createdAt } metadata with 0o600 mode, creates missing parent dir, and cleans up', (t) => {
  const tmp = makeTempDir('crew-lock-meta-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const target = path.join(tmp, 'nested', 'dir', 'state.json');
  const lockPath = `${target}.lock`;

  let observedMeta = null;
  let observedMode = null;
  const ret = withExclusiveLock(target, () => {
    const st = fs.lstatSync(lockPath);
    assert.equal(st.isSymbolicLink(), false);
    assert.equal(st.isFile(), true);
    observedMode = st.mode & 0o777;
    observedMeta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    writeAtomicNoFollow(target, '{"ok":true}\n', 'state file', 0o600);
    return 'done';
  });

  assert.equal(ret, 'done');
  assert.equal(observedMeta.pid, process.pid);
  assert.equal(typeof observedMeta.createdAt, 'number');
  assert.equal(Number.isFinite(observedMeta.createdAt), true);
  assert.equal(typeof observedMeta.token, 'string');
  assert.ok(observedMeta.token.length >= 16);
  if (process.platform !== 'win32') {
    assert.equal(observedMode, 0o600);
  }
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.recover`), false);
  assert.equal(readRegularFileBounded(target, 1024, 'state file'), '{"ok":true}\n');
  assert.equal(DEFAULT_LOCK_TIMEOUT_MS, 5000);
  assert.equal(DEFAULT_LOCK_STALE_MS, 30000);
});

test('withExclusiveLock: serializes 8 parallel callers updating a shared counter file without losing increments', async (t) => {
  const tmp = makeTempDir('crew-lock-parallel-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const counterPath = path.join(tmp, 'counter.txt');
  fs.writeFileSync(counterPath, '0\n', 'utf8');

  const workerCount = 8;
  const incrementsPerWorker = 3;
  const workerScript = `
    const fs = require('node:fs');
    const { withExclusiveLock, writeAtomicNoFollow, readRegularFileBounded } = require(${JSON.stringify(FS_SAFE_PATH)});
    const target = process.env.TARGET_PATH;
    const iters = Number(process.env.ITERS);
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < iters; i += 1) {
      withExclusiveLock(target, () => {
        const current = Number.parseInt(readRegularFileBounded(target, 1024, 'counter').trim(), 10);
        // Deliberate critical-section delay to force heavy contention across all 8 writers.
        Atomics.wait(waitBuf, 0, 0, 8);
        writeAtomicNoFollow(target, String(current + 1) + '\\n', 'counter', 0o600);
      }, { timeoutMs: 5000, staleMs: 30000, label: 'counter' });
    }
    process.stdout.write('ok\\n');
  `;

  const results = await Promise.all(
    Array.from({ length: workerCount }, () =>
      runNodeScript(workerScript, {
        TARGET_PATH: counterPath,
        ITERS: String(incrementsPerWorker),
      })
    )
  );

  for (const res of results) {
    assert.equal(res.exitCode, 0, `worker failed: ${res.stderr}`);
    assert.equal(res.stdout.trim(), 'ok');
  }

  const finalValue = Number.parseInt(fs.readFileSync(counterPath, 'utf8').trim(), 10);
  assert.equal(finalValue, workerCount * incrementsPerWorker);
  assert.equal(fs.existsSync(`${counterPath}.lock`), false);
  assert.equal(fs.existsSync(`${counterPath}.lock.recover`), false);
});

test('withExclusiveLock: releases .lock file when fn() throws synchronously or rejects asynchronously', async (t) => {
  const tmp = makeTempDir('crew-lock-throw-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const target = path.join(tmp, 'board.md');
  const lockPath = `${target}.lock`;

  assert.throws(
    () =>
      withExclusiveLock(target, () => {
        assert.equal(fs.existsSync(lockPath), true);
        throw new Error('boom-sync');
      }),
    /boom-sync/
  );
  assert.equal(fs.existsSync(lockPath), false);

  await assert.rejects(
    () =>
      withExclusiveLock(target, async () => {
        assert.equal(fs.existsSync(lockPath), true);
        await new Promise((r) => setTimeout(r, 10));
        throw new Error('boom-async');
      }),
    /boom-async/
  );
  assert.equal(fs.existsSync(lockPath), false);

  // Lock is immediately re-acquirable after both errors.
  const ok = withExclusiveLock(target, () => 'recovered');
  assert.equal(ok, 'recovered');
  assert.equal(fs.existsSync(lockPath), false);
});

test('withExclusiveLock: rejects pre-existing symlink at <targetPath>.lock (existing target and dangling) fail-closed', (t) => {
  const tmp = makeTempDir('crew-lock-symlink-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const victim = path.join(tmp, 'victim.txt');
  fs.writeFileSync(victim, 'DO-NOT-TOUCH\n', 'utf8');

  const target = path.join(tmp, 'board.md');
  const lockPath = `${target}.lock`;
  fs.symlinkSync(victim, lockPath);

  let ran = false;
  assert.throws(
    () =>
      withExclusiveLock(target, () => {
        ran = true;
      }),
    /Refusing symlink/
  );
  assert.equal(ran, false);
  assert.equal(fs.lstatSync(lockPath).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(victim, 'utf8'), 'DO-NOT-TOUCH\n');

  // Dangling symlink at .lock must also fail closed without creating the target or unlinking the symlink.
  const danglingVictim = path.join(tmp, 'dangling-victim.txt');
  const target2 = path.join(tmp, 'board2.md');
  const lockPath2 = `${target2}.lock`;
  fs.symlinkSync(danglingVictim, lockPath2);

  assert.throws(
    () =>
      withExclusiveLock(target2, () => {
        ran = true;
      }),
    /Refusing symlink/
  );
  assert.equal(ran, false);
  assert.equal(fs.lstatSync(lockPath2).isSymbolicLink(), true);
  assert.equal(fs.existsSync(danglingVictim), false);

  // Symlink ancestor directory and pre-existing directory at .lock must also fail closed.
  const realSub = path.join(tmp, 'real-sub');
  fs.mkdirSync(realSub);
  const symSub = path.join(tmp, 'sym-sub');
  fs.symlinkSync(realSub, symSub);
  assert.throws(
    () => withExclusiveLock(path.join(symSub, 'board.md'), () => {}),
    /Refusing symlink/
  );

  const target3 = path.join(tmp, 'board3.md');
  fs.mkdirSync(`${target3}.lock`);
  assert.throws(
    () => withExclusiveLock(target3, () => {}),
    /Refusing non-regular lockfile/
  );
  assert.equal(fs.lstatSync(`${target3}.lock`).isDirectory(), true);
});

test('withExclusiveLock: recovers expired stale .lock files (metadata age and mtime age) cleanly', (t) => {
  const tmp = makeTempDir('crew-lock-stale-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const target = path.join(tmp, 'board.md');
  const lockPath = `${target}.lock`;

  // Case 1: Stale lock identified via expired createdAt metadata.
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: 999999, createdAt: Date.now() - 60000, token: 'dead-holder-1' }) + '\n',
    'utf8'
  );
  const res1 = withExclusiveLock(
    target,
    () => {
      const meta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      assert.equal(meta.pid, process.pid);
      assert.notEqual(meta.token, 'dead-holder-1');
      return 'recovered-meta';
    },
    { staleMs: 5000, timeoutMs: 2000 }
  );
  assert.equal(res1, 'recovered-meta');
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.recover`), false);

  // Case 2: Stale empty/corrupt lock identified via backdated mtime.
  fs.writeFileSync(lockPath, '{truncated', 'utf8');
  const past = new Date(Date.now() - 60000);
  fs.utimesSync(lockPath, past, past);
  const res2 = withExclusiveLock(target, () => 'recovered-mtime', {
    staleMs: 5000,
    timeoutMs: 2000,
  });
  assert.equal(res2, 'recovered-mtime');
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(fs.existsSync(`${lockPath}.recover`), false);
});

test('withExclusiveLock: does not unlink a lock stolen and re-acquired by another writer after expiry', (t) => {
  const tmp = makeTempDir('crew-lock-stolen-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const target = path.join(tmp, 'board.md');
  const lockPath = `${target}.lock`;
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));

  let stealerToken = null;
  let stealerStat = null;

  // Writer A acquires lock with tiny staleMs, pauses past expiry, and Writer B steals & holds lock.
  withExclusiveLock(
    target,
    () => {
      // Wait past staleMs so Writer B can legitimately recover the stale lock.
      Atomics.wait(waitBuf, 0, 0, 80);

      // Simulate Writer B recovering stale lock and actively holding its own new lockfile.
      const holderBeforeSteal = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      fs.unlinkSync(lockPath);
      stealerToken = 'writer-b-active-token';
      fs.writeFileSync(
        lockPath,
        JSON.stringify({ pid: process.pid + 1, createdAt: Date.now(), token: stealerToken }) + '\n',
        { mode: 0o600 }
      );
      stealerStat = fs.lstatSync(lockPath);
      assert.notEqual(holderBeforeSteal.token, stealerToken);
      // Writer A now exits its critical section and enters finally/release().
    },
    { staleMs: 40, timeoutMs: 1000 }
  );

  // Writer B's lockfile MUST still exist untouched!
  assert.equal(fs.existsSync(lockPath), true);
  const remainingStat = fs.lstatSync(lockPath);
  assert.equal(remainingStat.ino, stealerStat.ino);
  const remainingMeta = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  assert.equal(remainingMeta.token, stealerToken);

  // Clean up simulated Writer B lock.
  fs.unlinkSync(lockPath);
});

test('withExclusiveLock: times out with ETIMEDOUT on active non-stale lock and validates arguments', (t) => {
  const tmp = makeTempDir('crew-lock-timeout-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const target = path.join(tmp, 'board.md');
  const lockPath = `${target}.lock`;

  // Fresh active lock held by another writer.
  fs.writeFileSync(
    lockPath,
    JSON.stringify({ pid: process.pid + 99, createdAt: Date.now(), token: 'active-holder' }) + '\n',
    { mode: 0o600 }
  );

  assert.throws(
    () => withExclusiveLock(target, () => {}, { timeoutMs: 60, staleMs: 30000 }),
    (err) => err && err.code === 'ETIMEDOUT' && /Timed out/.test(err.message)
  );
  // Active holder's lock must still be untouched.
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'active-holder');
  fs.unlinkSync(lockPath);

  // Argument validation.
  assert.throws(() => withExclusiveLock(target, null), TypeError);
  assert.throws(() => withExclusiveLock(target, () => {}, []), TypeError);
  assert.throws(() => withExclusiveLock(target, () => {}, { timeoutMs: -1 }), RangeError);
  assert.throws(() => withExclusiveLock(target, () => {}, { staleMs: 0 }), RangeError);
  assert.throws(() => withExclusiveLock('', () => {}), /Invalid/);
  assert.throws(() => withExclusiveLock('bad\0path', () => {}), /Invalid/);
});
