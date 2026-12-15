'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const {
  DEFAULT_INTERVAL_HOURS,
  MAX_AUTO_UPDATE_CLI_BYTES,
  normalizeSemver,
  compareSemver,
  parseIntervalHours,
  isRunningInCliHarness,
  readAutoUpdateState,
  writeAutoUpdateState,
  updateAutoUpdateConfig,
  isUpdateCheckDue,
  detectInstalledPublicPersonas,
  applyCrewFlashmobUpdate,
  checkAndMaybeAutoUpdate,
  maybeSpawnBackgroundUpdateCheck,
} = require('../lib/auto-update');
const { renderStatusBar } = require('../lib/status-bar');
const { STANDALONE_CLI_BUNDLE_ITEMS } = require('../lib/harness');
const { runCli } = require('../bin/crew-flashmob');

const REPO_ROOT = path.resolve(__dirname, '..');
const BAND_ACTIONS_PATH = path.join(REPO_ROOT, 'hooks', 'band', 'actions.mjs');

function makeTempDir(prefix = 'cfm-auto-upd-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createCleanEnv(cfgDir, extra = {}) {
  const base = { ...process.env };
  // Strip any active harness env vars from parent environment so harness detection is hermetic
  for (const key of [
    'CREW_HARNESS',
    'CREW_APP',
    'CREW_ACTIVE_PERSONA',
    'CREW_ENCLAVE',
    'CREW_NO_NETWORK',
    'CREW_AUTO_UPDATE',
    'CREW_AUTO_UPDATE_ALLOW_IN_TEST',
    'CLAUDE_PLUGIN_ROOT',
    'CLAUDECODE',
    'CLAUDE_CODE_ENTRYPOINT',
    'CODEX_THREAD_ID',
    'CODEX_SANDBOX',
    'CODEX_CI',
    'ANTIGRAVITY_CLI',
    'AGY_SESSION_ID',
    'ANTIGRAVITY_SESSION_ID',
    'ANTIGRAVITY_CONVERSATION_ID',
    'ANTIGRAVITY_AGENT',
    'AGY_CONFIG_DIR',
    'GROK_SESSION_ID',
    'GROK_HOOK_EVENT',
    'GROK_WORKSPACE_ROOT',
    'GROK_LEADER_SOCKET',
    'CURSOR_PLUGIN_ROOT',
    'CURSOR_AGENT',
    'CURSOR_TRACE_ID',
    'GEMINI_CLI',
    'GEMINI_EXTENSION_DIR',
    'COPILOT_CLI',
    'GITHUB_COPILOT_CLI',
    'OPENCODE',
    'OPENCODE_SESSION_ID',
    'PI_CODING_AGENT',
    'OMP_SESSION_ID',
  ]) {
    delete base[key];
  }
  return { ...base, CREW_CONFIG_DIR: cfgDir, ...extra };
}

test('1. semver comparison, 8-hour default interval validation, and due-time math', () => {
  assert.equal(DEFAULT_INTERVAL_HOURS, 8);
  assert.equal(normalizeSemver('v0.8.4'), '0.8.4');
  assert.equal(normalizeSemver('0.8.3'), '0.8.3');
  assert.equal(normalizeSemver('not-a-version'), null);
  assert.equal(normalizeSemver('0.8.3; rm -rf /'), null);

  assert.equal(compareSemver('0.8.4', '0.8.3'), 1);
  assert.equal(compareSemver('0.8.3', '0.8.3'), 0);
  assert.equal(compareSemver('0.8.2', '0.8.3'), -1);
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1);
  assert.equal(compareSemver('0.8.4', '0.8.4-rc.1'), 1);

  assert.equal(parseIntervalHours(undefined), 8);
  assert.equal(parseIntervalHours(8), 8);
  assert.equal(parseIntervalHours(24), 24);
  assert.throws(() => parseIntervalHours(0), /Invalid auto-update interval/i);
  assert.throws(() => parseIntervalHours(999), /Invalid auto-update interval/i);
  assert.throws(() => parseIntervalHours('abc'), /Invalid auto-update interval/i);

  const baseMs = Date.parse('2026-12-11T00:00:00.000Z');
  const eightHoursMs = 8 * 60 * 60 * 1000;

  // Never checked -> due immediately
  assert.equal(isUpdateCheckDue({ enabled: true, intervalHours: 8, lastCheckedAt: null }, baseMs).due, true);

  // Checked 7h 59m ago -> NOT due
  assert.equal(
    isUpdateCheckDue(
      { enabled: true, intervalHours: 8, lastCheckedAt: new Date(baseMs).toISOString() },
      baseMs + eightHoursMs - 60_000
    ).due,
    false
  );

  // Checked 8h 00m ago -> DUE
  assert.equal(
    isUpdateCheckDue(
      { enabled: true, intervalHours: 8, lastCheckedAt: new Date(baseMs).toISOString() },
      baseMs + eightHoursMs
    ).due,
    true
  );

  // Disabled -> NEVER due
  assert.equal(
    isUpdateCheckDue({ enabled: false, intervalHours: 8, lastCheckedAt: null }, baseMs).due,
    false
  );
});

test('2. checkAndMaybeAutoUpdate updates automatically inside CLI harnesses and skips non-CLI / enclave / disabled / <8h throttle', async () => {
  const tmp = makeTempDir('cfm-auto-upd-check-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const fakeRoot = path.join(tmp, 'fake-pkg');
  fs.mkdirSync(fakeRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({ name: 'crew-flashmob', version: '0.8.3' }), 'utf8');

  try {
    const t0 = Date.parse('2026-12-11T10:00:00.000Z');

    // (a) Running inside Crew Desktop (`CREW_APP=1`) -> checks version, does NOT apply update
    let applyCalls = 0;
    const desktopEnv = createCleanEnv(cfgDir, { CREW_APP: '1' });
    assert.equal(isRunningInCliHarness(desktopEnv).isCliHarness, false);
    const desktopRes = await checkAndMaybeAutoUpdate({
      env: desktopEnv,
      rootDir: fakeRoot,
      nowMs: t0,
      fetchLatest: async () => ({ ok: true, version: '0.8.4', source: 'mock' }),
      applyUpdate: async () => {
        applyCalls += 1;
        return { ok: true, installedVersion: '0.8.4' };
      },
    });
    assert.equal(desktopRes.ok, true);
    assert.equal(desktopRes.checked, true);
    assert.equal(desktopRes.updated, false);
    assert.equal(desktopRes.updateAvailable, true);
    assert.equal(desktopRes.status, 'skipped_non_cli');
    assert.equal(applyCalls, 0);

    // (b) Running inside Claude Code CLI 4 hours later -> throttled (< 8h since t0)
    let fetchCalls = 0;
    const claudeEnv = createCleanEnv(cfgDir, { CLAUDECODE: '1' });
    assert.equal(isRunningInCliHarness(claudeEnv).isCliHarness, true);
    const throttledRes = await checkAndMaybeAutoUpdate({
      env: claudeEnv,
      rootDir: fakeRoot,
      nowMs: t0 + 4 * 60 * 60 * 1000,
      fetchLatest: async () => {
        fetchCalls += 1;
        return { ok: true, version: '0.8.4', source: 'mock' };
      },
      applyUpdate: async () => {
        applyCalls += 1;
        return { ok: true, installedVersion: '0.8.4' };
      },
    });
    assert.equal(throttledRes.checked, false);
    assert.equal(throttledRes.reason, 'not_due');
    assert.equal(fetchCalls, 0);
    assert.equal(applyCalls, 0);

    // (c) Running inside Claude Code CLI 8 hours later -> due -> applies update automatically!
    const updatedRes = await checkAndMaybeAutoUpdate({
      env: claudeEnv,
      rootDir: fakeRoot,
      nowMs: t0 + 8 * 60 * 60 * 1000,
      fetchLatest: async () => {
        fetchCalls += 1;
        return { ok: true, version: '0.8.4', source: 'mock' };
      },
      applyUpdate: async ({ latestVersion, harness }) => {
        applyCalls += 1;
        assert.equal(latestVersion, '0.8.4');
        assert.equal(harness, 'claude');
        return { ok: true, method: 'mock-install', installedVersion: '0.8.4' };
      },
    });
    assert.equal(updatedRes.ok, true);
    assert.equal(updatedRes.checked, true);
    assert.equal(updatedRes.updated, true);
    assert.equal(updatedRes.status, 'updated');
    assert.equal(updatedRes.previousVersion, '0.8.3');
    assert.equal(updatedRes.installedVersion, '0.8.4');
    assert.equal(fetchCalls, 1);
    assert.equal(applyCalls, 1);

    const persisted = readAutoUpdateState({ env: claudeEnv, rootDir: fakeRoot });
    assert.equal(persisted.lastCheckStatus, 'updated');
    assert.equal(persisted.latestVersion, '0.8.4');
    assert.equal(persisted.lastUpdatedFrom, '0.8.3');

    // (d) Enclave mode hard-blocks all network checks even with --force
    const enclaveEnv = createCleanEnv(cfgDir, { CLAUDECODE: '1', CREW_ENCLAVE: '1' });
    const enclaveRes = await checkAndMaybeAutoUpdate({
      env: enclaveEnv,
      rootDir: fakeRoot,
      nowMs: t0 + 24 * 60 * 60 * 1000,
      force: true,
      fetchLatest: async () => {
        throw new Error('fetchLatest MUST NOT be called in enclave mode');
      },
    });
    assert.equal(enclaveRes.checked, false);
    assert.equal(enclaveRes.status, 'skipped_enclave');

    // (e) Disabled via user config -> skips without calling network
    updateAutoUpdateConfig({ enabled: false }, { env: claudeEnv, rootDir: fakeRoot });
    const disabledRes = await checkAndMaybeAutoUpdate({
      env: claudeEnv,
      rootDir: fakeRoot,
      nowMs: t0 + 24 * 60 * 60 * 1000,
      fetchLatest: async () => {
        throw new Error('fetchLatest MUST NOT be called when disabled');
      },
    });
    assert.equal(disabledRes.checked, false);
    assert.equal(disabledRes.status, 'skipped_disabled');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('3. dirty git checkout refuses automatic overwrite and active lockfile prevents concurrent update races', async () => {
  const tmp = makeTempDir('cfm-auto-upd-dirty-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const repo = path.join(tmp, 'repo');
  const env = createCleanEnv(cfgDir, { CODEX_THREAD_ID: 'thr-1' });

  try {
    fs.mkdirSync(repo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/openasocket/CrewFlashMob.git'], { cwd: repo, stdio: 'ignore' });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'crew-flashmob', version: '0.8.3' }), 'utf8');
    execFileSync('git', ['add', 'package.json'], { cwd: repo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo, stdio: 'ignore' });

    // Create uncommitted dirty change -> applyCrewFlashmobUpdate MUST NOT pull/overwrite
    fs.writeFileSync(path.join(repo, 'dirty.txt'), 'wip\n', 'utf8');
    const dirtyApply = applyCrewFlashmobUpdate({ latestVersion: '0.8.4', rootDir: repo, env });
    assert.equal(dirtyApply.ok, false);
    assert.equal(dirtyApply.skippedDirtyWorktree, true);
    assert.match(dirtyApply.error, /uncommitted changes/i);

    // Active lock file -> both checkAndMaybeAutoUpdate and maybeSpawnBackgroundUpdateCheck skip cleanly
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(path.join(cfgDir, 'auto-update.lock'), JSON.stringify({ pid: 999999 }), 'utf8');
    const lockedRes = await checkAndMaybeAutoUpdate({
      env,
      rootDir: repo,
      force: true,
      fetchLatest: async () => {
        throw new Error('fetchLatest MUST NOT run while locked');
      },
    });
    assert.equal(lockedRes.checked, false);
    assert.equal(lockedRes.status, 'locked');

    const spawnLocked = maybeSpawnBackgroundUpdateCheck({
      env,
      harness: 'codex',
      allowInTest: true,
      spawn: () => {
        throw new Error('spawn MUST NOT run while locked');
      },
    });
    assert.equal(spawnLocked.spawned, false);
    assert.equal(spawnLocked.reason, 'locked');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('4. maybeSpawnBackgroundUpdateCheck spawns detached background check ONLY when enabled, CLI harness, and >= 8h due', () => {
  const tmp = makeTempDir('cfm-auto-upd-spawn-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  try {
    const t0 = Date.parse('2026-12-11T00:00:00.000Z');
    const env = createCleanEnv(cfgDir, { ANTIGRAVITY_CLI: '1' });

    const spawnedCalls = [];
    let unrefCalled = false;
    const mockSpawn = (cmd, args, opts) => {
      spawnedCalls.push({ cmd, args, opts });
      return {
        unref() {
          unrefCalled = true;
        },
      };
    };

    // Never checked + CLI harness + enabled -> spawns detached background check
    const first = maybeSpawnBackgroundUpdateCheck({
      env,
      nowMs: t0,
      allowInTest: true,
      spawn: mockSpawn,
    });
    assert.equal(first.spawned, true);
    assert.equal(first.harness, 'antigravity');
    assert.equal(unrefCalled, true);
    assert.equal(spawnedCalls.length, 1);
    assert.deepEqual(spawnedCalls[0].args.slice(-4), ['check', '--background', '--harness', 'antigravity']);
    assert.equal(spawnedCalls[0].opts.detached, true);
    assert.equal(spawnedCalls[0].opts.stdio, 'ignore');

    // Record recent check -> 3 hours later MUST NOT spawn
    writeAutoUpdateState({ enabled: true, intervalHours: 8, lastCheckedAt: new Date(t0).toISOString(), lastCheckStatus: 'up_to_date' }, { env });
    const tooSoon = maybeSpawnBackgroundUpdateCheck({
      env,
      nowMs: t0 + 3 * 60 * 60 * 1000,
      allowInTest: true,
      spawn: mockSpawn,
    });
    assert.equal(tooSoon.spawned, false);
    assert.equal(tooSoon.reason, 'not_due');
    assert.equal(spawnedCalls.length, 1);

    // Non-CLI harness (Crew Desktop) -> MUST NOT spawn even after 24h
    const desktop = maybeSpawnBackgroundUpdateCheck({
      env: createCleanEnv(cfgDir, { CREW_APP: '1' }),
      nowMs: t0 + 24 * 60 * 60 * 1000,
      allowInTest: true,
      spawn: mockSpawn,
    });
    assert.equal(desktop.spawned, false);
    assert.equal(desktop.reason, 'non_cli_harness');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('5. CLI update status/config, statusbar rendering, and zero-stdout telemetry hook work end-to-end', () => {
  const tmp = makeTempDir('cfm-auto-upd-cli-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const env = createCleanEnv(cfgDir, { CLAUDECODE: '1' });

  try {
    // Default status: enabled, 8h interval, <= 8 KiB JSON
    const st0 = runCli(['update', 'status', '--json'], { cwd: REPO_ROOT, env });
    assert.equal(st0.ok, true);
    assert.ok(Buffer.byteLength(st0.stdout, 'utf8') <= MAX_AUTO_UPDATE_CLI_BYTES);
    const st0Data = JSON.parse(st0.stdout);
    assert.equal(st0Data.enabled, true);
    assert.equal(st0Data.intervalHours, 8);
    assert.equal(st0Data.isCliHarness, true);

    // Status bar reflects default `upd:8h`
    const barDefault = renderStatusBar({ env, harness: 'claude', format: 'plain', cwd: tmp });
    assert.match(barDefault.text, /upd:8h/);
    assert.equal(barDefault.data.autoUpdate.enabled, true);
    assert.equal(barDefault.data.autoUpdate.intervalHours, 8);

    // Disable via CLI config -> status bar updates immediately to `upd:off`
    const cfgOff = runCli(['update', 'config', '--disable', '--json'], { cwd: REPO_ROOT, env });
    assert.equal(cfgOff.ok, true);
    assert.equal(JSON.parse(cfgOff.stdout).enabled, false);
    const barOff = renderStatusBar({ env, harness: 'claude', format: 'plain', cwd: tmp });
    assert.match(barOff.text, /upd:off/);
    assert.equal(barOff.data.autoUpdate.enabled, false);

    // Re-enable with custom interval (12h) via CLI config -> status bar reflects `upd:12h`
    const cfg12 = runCli(['update', 'config', '--enable', '--interval-hours', '12', '--json'], { cwd: REPO_ROOT, env });
    assert.equal(cfg12.ok, true);
    assert.equal(JSON.parse(cfg12.stdout).intervalHours, 12);
    const bar12 = renderStatusBar({ env, harness: 'claude', format: 'plain', cwd: tmp });
    assert.match(bar12.text, /upd:12h/);

    // When update_available is cached, status bar surfaces `↑v9.9.9 avail`
    writeAutoUpdateState(
      {
        enabled: true,
        intervalHours: 8,
        latestVersion: '9.9.9',
        lastCheckStatus: 'update_available',
        lastCheckedAt: new Date().toISOString(),
      },
      { env }
    );
    const barAvail = renderStatusBar({ env, harness: 'claude', format: 'plain', cwd: tmp });
    assert.match(barAvail.text, /↑v9\.9\.9 avail/);

    // Out-of-band telemetry hook still emits exact 0 stdout bytes
    const hookRes = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, 'hooks', 'crew-telemetry-hook.js'), '--event', 'Stop', '--harness', 'claude'],
      {
        input: JSON.stringify({ session_id: 'auto-upd-zero-stdout', cwd: tmp }),
        encoding: 'utf8',
        env,
        timeout: 15000,
      }
    );
    assert.equal(hookRes.status, 0);
    assert.equal(hookRes.stdout, '');

    // Reject conflicting flags on update config
    assert.throws(
      () => runCli(['update', 'config', '--enable', '--disable'], { cwd: REPO_ROOT, env }),
      /at most one/i
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('6. Band HUD interactive status bar actions persist auto-update toggle and trigger 8h background checks', async () => {
  const {
    readAutoUpdateSetting,
    isBandAutoUpdateDue,
    persistAutoUpdateSetting,
    maybeTriggerBandAutoUpdate,
    runManualBandUpdateCheck,
  } = await import(pathToFileURL(BAND_ACTIONS_PATH).href);
  const tmp = makeTempDir('cfm-auto-upd-band-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  fs.mkdirSync(cfgDir, { recursive: true });

  try {
    const cliInvocations = [];
    const envMap = new Map([
      ['HOME', tmp],
      ['CREW_CONFIG_DIR', cfgDir],
    ]);

    const mockEngine = {
      env: {
        async get(k) {
          return envMap.has(k) ? envMap.get(k) : undefined;
        },
      },
      fs: {
        async exists(p) {
          return fs.existsSync(p);
        },
        async read(p) {
          return fs.readFileSync(p, 'utf8');
        },
        async write(p, data) {
          fs.mkdirSync(path.dirname(p), { recursive: true });
          fs.writeFileSync(p, data, 'utf8');
        },
      },
      process: {
        async run(argv) {
          cliInvocations.push(argv);
          if (argv[0] === 'crew-flashmob' && argv[1] === 'update' && argv[2] === 'config') {
            const res = runCli(argv.slice(1), { cwd: REPO_ROOT, env: createCleanEnv(cfgDir) });
            return { exitCode: res.ok ? 0 : 1, stdout: res.stdout || '', stderr: '' };
          }
          if (argv[0] === 'crew-flashmob' && argv[1] === 'update' && argv[2] === 'check') {
            if (argv.includes('--json')) {
              return {
                exitCode: 0,
                stdout: JSON.stringify({ ok: true, updated: true, installedVersion: '0.8.4', latestVersion: '0.8.4', status: 'updated' }),
                stderr: '',
              };
            }
            return { exitCode: 0, stdout: '', stderr: '' };
          }
          return { exitCode: 1, stdout: '', stderr: 'unhandled' };
        },
      },
      ui: { toast() {} },
    };

    // Default read when file doesn't exist -> enabled: true, 8h
    const initial = await readAutoUpdateSetting(mockEngine);
    assert.equal(initial.enabled, true);
    assert.equal(initial.intervalHours, 8);
    assert.equal(isBandAutoUpdateDue(initial, Date.now()), true);

    // Toggle OFF via Band HUD action -> persisted to auto-update.json via CLI
    const persistedOff = await persistAutoUpdateSetting(mockEngine, { enabled: false, intervalHours: 8 });
    assert.equal(persistedOff, true);
    const afterOff = await readAutoUpdateSetting(mockEngine);
    assert.equal(afterOff.enabled, false);
    assert.equal(isBandAutoUpdateDue(afterOff, Date.now()), false);

    // Background trigger skips while disabled
    const skipDisabled = await maybeTriggerBandAutoUpdate(mockEngine, afterOff, Date.now());
    assert.equal(skipDisabled.triggered, false);
    assert.equal(skipDisabled.reason, 'disabled');

    // Toggle ON -> background trigger fires `--background --harness claude`
    await persistAutoUpdateSetting(mockEngine, { enabled: true, intervalHours: 8 });
    const afterOn = await readAutoUpdateSetting(mockEngine);
    assert.equal(afterOn.enabled, true);
    const triggered = await maybeTriggerBandAutoUpdate(mockEngine, afterOn, Date.now());
    assert.equal(triggered.triggered, true);
    // Flush microtasks so fire-and-forget runCrewFlashmobCli reaches $.process.run
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(
      cliInvocations.some(
        (argv) =>
          argv[0] === 'crew-flashmob' &&
          argv[1] === 'update' &&
          argv[2] === 'check' &&
          argv.includes('--background') &&
          argv.includes('claude')
      )
    );

    // Manual update click parses JSON result cleanly
    const manual = await runManualBandUpdateCheck(mockEngine);
    assert.equal(manual.updated, true);
    assert.equal(manual.installedVersion, '0.8.4');

    // Verify register.tsx wires the configurable status bar button and handler
    const registerSrc = fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'band', 'register.tsx'), 'utf8');
    assert.ok(registerSrc.includes('key="cfm-upd"'), 'register.tsx must render configurable auto-update button');
    assert.ok(registerSrc.includes('toggleAutoUpdate'), 'register.tsx must wire toggleAutoUpdate handler');
    assert.ok(registerSrc.includes('maybeTriggerBandAutoUpdate'), 'register.tsx must trigger 8h background auto-update');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('7. auto-update also updates ONLY already-installed outdated Crew personas (even when CrewFlashMob is up to date) and respects --personas false & enclave', async () => {
  const tmp = makeTempDir('cfm-auto-upd-personas-');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const fakeHome = path.join(tmp, 'home');
  const fakeRoot = path.join(tmp, 'fake-pkg');
  fs.mkdirSync(fakeRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({ name: 'crew-flashmob', version: '0.8.8' }), 'utf8');

  // Install ONLY neckbeard (0.4.3) and tinfoil (0.2.2) in fakeHome; leave the other 14 personas uninstalled
  const nbDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'neckbeard');
  const tfDir = path.join(fakeHome, '.claude', 'plugins', 'tinfoil');
  fs.mkdirSync(nbDir, { recursive: true });
  fs.mkdirSync(tfDir, { recursive: true });
  fs.writeFileSync(path.join(nbDir, 'crew-persona.json'), JSON.stringify({ name: 'neckbeard', version: '0.4.3' }), 'utf8');
  fs.writeFileSync(path.join(tfDir, 'package.json'), JSON.stringify({ name: 'tinfoil', version: '0.2.2' }), 'utf8');

  try {
    const cliEnv = createCleanEnv(cfgDir, { HOME: fakeHome, CLAUDECODE: '1' });

    // 1. detectInstalledPublicPersonas finds ONLY neckbeard + tinfoil (never the 14 uninstalled personas)
    const installed = detectInstalledPublicPersonas(cliEnv);
    assert.deepEqual(
      installed.map((p) => `${p.id}@${p.installedVersion}`),
      ['neckbeard@0.4.3', 'tinfoil@0.2.2']
    );

    // 2. Even when CrewFlashMob itself is already up to date (0.8.8 == 0.8.8), outdated installed personas update automatically!
    const appliedIds = [];
    const res = await checkAndMaybeAutoUpdate({
      env: cliEnv,
      rootDir: fakeRoot,
      nowMs: Date.parse('2026-12-12T08:00:00.000Z'),
      fetchLatest: async () => ({ ok: true, version: '0.8.8', source: 'mock' }),
      fetchLatestPersona: async ({ id }) => {
        if (id === 'neckbeard') return { ok: true, id, version: '0.4.4' };
        if (id === 'tinfoil') return { ok: true, id, version: '0.2.2' }; // already up to date
        return { ok: true, id, version: '9.9.9' };
      },
      applyPersonas: async ({ personaIds }) => {
        appliedIds.push(...personaIds);
        return { ok: true, updated: personaIds };
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.updated, true);
    assert.equal(res.status, 'personas_updated');
    assert.deepEqual(appliedIds, ['neckbeard'], 'must update ONLY outdated already-installed personas');
    assert.deepEqual(res.personas.updated, ['neckbeard@0.4.4']);
    assert.equal(res.personas.checkedCount, 2);
    assert.deepEqual(res.state.lastPersonasUpdated, ['neckbeard@0.4.4']);

    // 3. CLI `update config --personas false` disables persona auto-updates cleanly
    const cfgOff = runCli(['update', 'config', '--personas', 'false', '--json'], { env: cliEnv });
    assert.equal(cfgOff.ok, true);
    assert.equal(JSON.parse(cfgOff.stdout).updatePersonas, false);

    let applyCallsWhenDisabled = 0;
    const resDisabled = await checkAndMaybeAutoUpdate({
      env: cliEnv,
      rootDir: fakeRoot,
      force: true,
      nowMs: Date.parse('2026-12-12T17:00:00.000Z'),
      fetchLatest: async () => ({ ok: true, version: '0.8.8', source: 'mock' }),
      fetchLatestPersona: async ({ id }) => ({ ok: true, id, version: '9.9.9' }),
      applyPersonas: async () => {
        applyCallsWhenDisabled += 1;
        return { ok: true, updated: ['neckbeard'] };
      },
    });
    assert.equal(resDisabled.status, 'up_to_date');
    assert.equal(resDisabled.updated, false);
    assert.equal(applyCallsWhenDisabled, 0);
    assert.equal(resDisabled.personas.status, 'disabled');

    // 4. Re-enable via CLI `update config --personas true` and verify status output
    const cfgOn = runCli(['update', 'config', '--personas', 'true', '--json'], { env: cliEnv });
    assert.equal(cfgOn.ok, true);
    assert.equal(JSON.parse(cfgOn.stdout).updatePersonas, true);
    const statusHuman = runCli(['update', 'status'], { env: cliEnv });
    assert.match(statusHuman.stdout, /installed personas: ENABLED/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('8. Strategy 2 (release-clone-install) stages persistent standalone CLI and never leaves ~/.local/bin shims pointing into deleted os.tmpdir()', () => {
  const tmp = makeTempDir('cfm-auto-upd-strat2-');
  const fakeHome = path.join(tmp, 'home');
  const cfgDir = path.join(tmp, 'crew-cfg');
  const fakeCachedRoot = path.join(fakeHome, '.claude', 'plugins', 'cache', 'crew-flashmob', 'crew-flashmob', '0.8.4');
  const binDir = path.join(fakeHome, '.local', 'bin');
  const repoPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const targetVer = repoPkg.version;
  const isWin = process.platform === 'win32';
  const shimExt = isWin ? '.cmd' : '';

  fs.mkdirSync(fakeCachedRoot, { recursive: true });
  fs.writeFileSync(path.join(fakeCachedRoot, 'package.json'), JSON.stringify({ name: 'crew-flashmob', version: '0.8.4' }), 'utf8');
  fs.mkdirSync(path.join(fakeHome, '.claude', 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, '.claude', 'settings.json'), '{}\n', 'utf8');
  fs.mkdirSync(binDir, { recursive: true });

  // Pre-seed a broken shim pointing into a deleted os.tmpdir() auto-update clone
  const staleBrokenShim = `#!/usr/bin/env sh\nexec node '/tmp/cfm-auto-update-deadbeef-broken/repo/bin/crew-flashmob.js' "$@"\n`;
  fs.writeFileSync(path.join(binDir, `crew-flashmob${shimExt}`), staleBrokenShim, { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, `crew-mob${shimExt}`), staleBrokenShim, { mode: 0o755 });

  try {
    const env = createCleanEnv(cfgDir, {
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      PATH: process.env.PATH || '',
      CLAUDECODE: '1',
    });

    let capturedCloneDir = null;
    const fakeCloneRelease = ({ cloneDir }) => {
      capturedCloneDir = cloneDir;
      fs.mkdirSync(cloneDir, { recursive: true });
      for (const item of STANDALONE_CLI_BUNDLE_ITEMS) {
        const src = path.join(REPO_ROOT, item);
        if (!fs.existsSync(src)) continue;
        fs.cpSync(src, path.join(cloneDir, item), { recursive: true, dereference: false });
      }
      return { ok: true, status: 0, stdout: '', stderr: '' };
    };

    const res = applyCrewFlashmobUpdate({
      latestVersion: targetVer,
      rootDir: fakeCachedRoot,
      env,
      cloneRelease: fakeCloneRelease,
    });

    assert.equal(res.ok, true, `Strategy 2 update failed: ${res.error || 'unknown'}`);
    assert.equal(res.method, 'release-clone-install');
    assert.equal(res.installedVersion, targetVer);

    const expectedCliDir = path.join(fakeHome, '.local', 'share', 'crew-flashmob', 'cli');
    const expectedCliBin = path.join(expectedCliDir, 'bin', 'crew-flashmob.js');
    assert.equal(res.standaloneCliDir, expectedCliDir);

    // Ephemeral clone dir MUST be deleted by Strategy 2 finally block
    assert.ok(capturedCloneDir && capturedCloneDir.includes('cfm-auto-update-'));
    assert.equal(fs.existsSync(capturedCloneDir), false, 'ephemeral clone dir must be cleaned up');

    // Persistent standalone CLI runtime MUST exist with bin/ and scripts/
    assert.equal(fs.existsSync(expectedCliBin), true);
    assert.equal(fs.existsSync(path.join(expectedCliDir, 'scripts', 'install-personas.js')), true);

    // Shims MUST point to persistent standalone CLI and NEVER reference cfm-auto-update-* or deleted cloneDir
    for (const name of ['crew-flashmob', 'crew-mob']) {
      const shimPath = path.join(binDir, `${name}${shimExt}`);
      const shimBody = fs.readFileSync(shimPath, 'utf8');
      assert.equal(shimBody.includes('cfm-auto-update-'), false, `${name} shim must not reference cfm-auto-update temp dir`);
      assert.equal(shimBody.includes(capturedCloneDir), false, `${name} shim must not reference deleted cloneDir`);
      assert.ok(shimBody.includes(expectedCliBin), `${name} shim must point to persistent standalone CLI bin`);

      // Execute the shim after tmpDir deletion to prove it works end-to-end
      if (!isWin) {
        const execRes = spawnSync(shimPath, ['update', 'status', '--json'], {
          env: { HOME: fakeHome, CREW_CONFIG_DIR: cfgDir, PATH: '/usr/bin:/bin' },
          encoding: 'utf8',
          timeout: 10000,
        });
        assert.equal(execRes.status, 0, `${name} update status failed: ${execRes.stderr}`);
        const statusJson = JSON.parse(execRes.stdout);
        assert.equal(statusJson.installedVersion, targetVer);
      }
    }

    // Rollback check: if install-all fails on a subsequent update, previous persistent CLI runtime is restored intact
    const sentinelPath = path.join(expectedCliDir, 'rollback-sentinel.txt');
    fs.writeFileSync(sentinelPath, 'keep-previous-good-cli\n', 'utf8');
    const failedRes = applyCrewFlashmobUpdate({
      latestVersion: targetVer,
      rootDir: fakeCachedRoot,
      env,
      cloneRelease: fakeCloneRelease,
      runInstall: () => ({ ok: false, status: 1, stdout: '', stderr: 'simulated install-all failure' }),
    });
    assert.equal(failedRes.ok, false);
    assert.match(failedRes.error, /simulated install-all failure/);
    assert.equal(fs.readFileSync(sentinelPath, 'utf8'), 'keep-previous-good-cli\n');
    const shareEntries = fs.readdirSync(path.join(fakeHome, '.local', 'share', 'crew-flashmob'));
    assert.deepEqual(shareEntries.filter((e) => e.endsWith('.bak') || e.endsWith('.tmp')), []);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
