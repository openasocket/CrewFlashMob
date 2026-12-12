'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const {
  VALID_PROMPT_WEIGHTS,
  resolveEffectiveModelProfile,
} = require('../lib/model-profiles');
const { routeTaskTopology } = require('../lib/policy-router');
const { buildE2ePrompt } = require('../lib/agent-runner');
const { syncAllHarnesses } = require('../scripts/install-all');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'crew-flashmob.js');
const BAND_ACTIONS_PATH = path.join(REPO_ROOT, 'hooks', 'band', 'actions.mjs');

let bandActionsPromise = null;
function loadBandActions() {
  if (!bandActionsPromise) {
    bandActionsPromise = import(pathToFileURL(BAND_ACTIONS_PATH).href);
  }
  return bandActionsPromise;
}

function createMockBandEngine({ env = {}, files = new Map(), onProcessRun, openUrl } = {}) {
  const envMap = new Map(Object.entries(env));
  const fsMap = new Map(files);
  const toasts = [];
  const calls = [];

  const $ = {
    env: {
      async get(key) {
        return envMap.has(key) ? envMap.get(key) : undefined;
      },
    },
    fs: {
      async exists(p) {
        return fsMap.has(p) || fs.existsSync(p);
      },
      async read(p) {
        if (fsMap.has(p)) return fsMap.get(p);
        return fs.readFileSync(p, 'utf8');
      },
      async write(p, content) {
        fsMap.set(p, content);
      },
    },
    process: {
      async run(argv) {
        calls.push(argv);
        if (typeof onProcessRun === 'function') {
          return onProcessRun(argv, { fsMap, envMap, calls });
        }
        return { exitCode: 1, stdout: '', stderr: 'unhandled command' };
      },
    },
    ui: {
      toast(msg) {
        toasts.push(msg);
      },
      ...(typeof openUrl === 'function' ? { openUrl } : {}),
    },
  };

  return { $, toasts, calls, fsMap };
}

test('Band HUD launchDashboardInBrowser opens existing dashboard.html immediately on macOS before background refresh', async () => {
  const { launchDashboardInBrowser } = await loadBandActions();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-band-mac-'));
  try {
    const cfgDir = path.join(tmpRoot, 'crew-cfg');
    const htmlFile = path.join(cfgDir, 'telemetry', 'dashboard.html');
    fs.mkdirSync(path.dirname(htmlFile), { recursive: true });
    fs.writeFileSync(htmlFile, '<html><body>Crew HQ</body></html>', 'utf8');

    const callOrder = [];
    const { $, toasts } = createMockBandEngine({
      env: { HOME: '/Users/testuser', CREW_CONFIG_DIR: cfgDir },
      onProcessRun(argv) {
        callOrder.push(argv[0]);
        if (argv[0] === '/usr/bin/uname') return { exitCode: 0, stdout: 'Darwin\n', stderr: '' };
        if (argv[0] === '/usr/bin/open') {
          assert.equal(argv[1], htmlFile);
          return { exitCode: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'crew-flashmob') return { exitCode: 0, stdout: '{}', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
    });

    const result = await launchDashboardInBrowser($);
    assert.equal(result.ok, true);
    assert.equal(result.existedBefore, true);
    assert.equal(result.launcherUsed, '/usr/bin/open');
    assert.equal(result.htmlFile, htmlFile);
    assert.ok(toasts.includes('Opened Crew HQ dashboard'));

    // `/usr/bin/open` MUST be invoked BEFORE any background `crew-flashmob dashboard --no-open` refresh
    const openIdx = callOrder.indexOf('/usr/bin/open');
    const refreshIdx = callOrder.indexOf('crew-flashmob');
    assert.ok(openIdx >= 0, 'expected /usr/bin/open to be called');
    if (refreshIdx >= 0) {
      assert.ok(openIdx < refreshIdx, 'existing dashboard must open before background refresh runs');
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Band HUD launchDashboardInBrowser builds missing dashboard.html via absolute-node fallback when bare PATH fails, then opens', async () => {
  const { launchDashboardInBrowser } = await loadBandActions();
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-band-build-'));
  try {
    const fakeHome = path.join(tmpRoot, 'home');
    const cfgDir = path.join(tmpRoot, 'crew-cfg');
    const claudeDir = path.join(fakeHome, '.claude');
    const pluginBin = path.join(claudeDir, 'plugins', 'marketplaces', 'crew-flashmob', 'bin', 'crew-flashmob.js');
    fs.mkdirSync(path.dirname(pluginBin), { recursive: true });
    // Mirror real CLI invocation by forwarding process.argv into the repo CLI
    fs.writeFileSync(
      pluginBin,
      `const { runCli } = require(${JSON.stringify(CLI_PATH)});\nconst r = runCli(process.argv.slice(2), { cwd: process.cwd(), env: process.env });\nif (!r.ok) { process.stderr.write(r.stderr || 'failed\\n'); process.exit(1); }\nprocess.stdout.write(r.stdout || '');\n`,
      'utf8'
    );

    const htmlFile = path.join(cfgDir, 'telemetry', 'dashboard.html');
    assert.equal(fs.existsSync(htmlFile), false);

    const { $, toasts, calls } = createMockBandEngine({
      env: { HOME: fakeHome, CREW_CONFIG_DIR: cfgDir, CLAUDE_CONFIG_DIR: claudeDir },
      onProcessRun(argv) {
        // Simulate stripped non-login PATH where bare `crew-flashmob` is ENOENT
        if (argv[0] === 'crew-flashmob') {
          return { exitCode: 127, stdout: '', stderr: 'crew-flashmob: command not found' };
        }
        if (argv[0].endsWith('/node') || argv[0] === 'node') {
          const out = execFileSync(process.execPath, argv.slice(1), {
            env: { HOME: fakeHome, CREW_CONFIG_DIR: cfgDir, PATH: '/usr/bin:/bin' },
            encoding: 'utf8',
          });
          return { exitCode: 0, stdout: out, stderr: '' };
        }
        if (argv[0] === '/usr/bin/uname') return { exitCode: 0, stdout: 'Darwin\n', stderr: '' };
        if (argv[0] === '/usr/bin/open') return { exitCode: 0, stdout: '', stderr: '' };
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
    });

    const result = await launchDashboardInBrowser($);
    assert.equal(result.ok, true);
    assert.equal(result.existedBefore, false);
    assert.equal(fs.existsSync(htmlFile), true, 'CLI fallback must have created real dashboard.html');
    assert.ok(toasts.includes('Building Crew HQ dashboard…'));
    assert.ok(toasts.includes('Opened Crew HQ dashboard'));
    assert.ok(
      calls.some((a) => (a[0].endsWith('/node') || a[0] === 'node') && a[1] === pluginBin && a[2] === 'dashboard'),
      'expected absolute node + plugin CLI fallback'
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Band HUD launchDashboardInBrowser walks launcher fallbacks on non-zero exit and NEVER silently swallows total failure', async () => {
  const { launchDashboardInBrowser } = await loadBandActions();
  const htmlFile = '/tmp/cfm-fake-telemetry/telemetry/dashboard.html';
  const files = new Map([
    [htmlFile, '<html></html>'],
    ['/usr/bin/open', 'bin'],
  ]);

  // 1. Walks /usr/bin/open -> open -> /usr/bin/open file:// until one succeeds
  const { $, calls } = createMockBandEngine({
    env: { HOME: '/Users/testuser', CREW_CONFIG_DIR: '/tmp/cfm-fake-telemetry' },
    files,
    onProcessRun(argv) {
      if (argv[0] === '/usr/bin/uname') return { exitCode: 0, stdout: 'Darwin\n', stderr: '' };
      if (argv[0] === '/usr/bin/open' && argv[1] === htmlFile) {
        return { exitCode: 1, stdout: '', stderr: 'LSOpenURLsWithRole() failed (-10810)' };
      }
      if (argv[0] === 'open') {
        return { exitCode: 1, stdout: '', stderr: 'open failed' };
      }
      if (argv[0] === '/usr/bin/open' && argv[1] === `file://${encodeURI(htmlFile)}`) {
        return { exitCode: 0, stdout: '', stderr: '' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });

  const fallbackRes = await launchDashboardInBrowser($);
  assert.equal(fallbackRes.launcherUsed, '/usr/bin/open');
  assert.ok(calls.some((a) => a[0] === '/usr/bin/open' && a[1] === htmlFile));
  assert.ok(calls.some((a) => a[0] === 'open' && a[1] === htmlFile));
  assert.ok(calls.some((a) => a[0] === '/usr/bin/open' && a[1] === `file://${encodeURI(htmlFile)}`));

  // 2. When every OS launcher exits non-zero, MUST throw diagnostic error (never silent no-op)
  const { $: failEngine } = createMockBandEngine({
    env: { HOME: '/Users/testuser', CREW_CONFIG_DIR: '/tmp/cfm-fake-telemetry' },
    files,
    onProcessRun(argv) {
      if (argv[0] === '/usr/bin/uname') return { exitCode: 0, stdout: 'Darwin\n', stderr: '' };
      return { exitCode: 1, stdout: '', stderr: 'LSOpenURLsWithRole() failed (-10810)' };
    },
  });

  await assert.rejects(
    () => launchDashboardInBrowser(failEngine),
    /browser launch failed \(LSOpenURLsWithRole\(\) failed \(-10810\)\)/
  );

  // 3. Missing dashboard.html when CLI build fails throws explicit not-found error and never calls open
  const missingCalls = [];
  const { $: missingEngine } = createMockBandEngine({
    env: { HOME: '/tmp/no-such-home', CREW_CONFIG_DIR: '/tmp/cfm-nonexistent-cfg-dir-999' },
    onProcessRun(argv) {
      missingCalls.push(argv[0]);
      return { exitCode: 127, stdout: '', stderr: 'not found' };
    },
  });
  await assert.rejects(() => launchDashboardInBrowser(missingEngine), /dashboard\.html not found/);
  assert.equal(missingCalls.includes('/usr/bin/open'), false);
  assert.equal(missingCalls.includes('open'), false);
});

test('Band HUD launchDashboardInBrowser supports Linux xdg-open and Windows cmd start', async () => {
  const { launchDashboardInBrowser } = await loadBandActions();
  const linuxHtml = '/tmp/linux-cfg/telemetry/dashboard.html';
  const linuxFiles = new Map([[linuxHtml, '<html></html>']]);
  const { $: linuxEngine, calls: linuxCalls } = createMockBandEngine({
    env: { HOME: '/home/dev', CREW_CONFIG_DIR: '/tmp/linux-cfg' },
    files: linuxFiles,
    onProcessRun(argv) {
      if (argv[0] === '/usr/bin/uname') return { exitCode: 0, stdout: 'Linux\n', stderr: '' };
      if (argv[0] === 'xdg-open') return { exitCode: 1, stdout: '', stderr: 'not in PATH' };
      if (argv[0] === '/usr/bin/xdg-open') return { exitCode: 0, stdout: '', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  // Override fs.exists for /usr/bin/open so running this test on macOS simulates Linux cleanly
  const origExists = linuxEngine.fs.exists;
  linuxEngine.fs.exists = async (p) => (p === '/usr/bin/open' ? false : origExists(p));

  const linuxRes = await launchDashboardInBrowser(linuxEngine);
  assert.equal(linuxRes.launcherUsed, '/usr/bin/xdg-open');
  assert.ok(linuxCalls.some((a) => a[0] === '/usr/bin/xdg-open' && a[1] === linuxHtml));

  const winHtml = 'C:\\Users\\dev\\.config\\crew/telemetry/dashboard.html';
  const winFiles = new Map([[winHtml, '<html></html>']]);
  const { $: winEngine, calls: winCalls } = createMockBandEngine({
    env: { OS: 'Windows_NT', USERPROFILE: 'C:\\Users\\dev', CREW_CONFIG_DIR: 'C:\\Users\\dev\\.config\\crew' },
    files: winFiles,
    onProcessRun(argv) {
      if (argv[0] === 'cmd') return { exitCode: 0, stdout: '', stderr: '' };
      return { exitCode: 0, stdout: '', stderr: '' };
    },
  });
  const winRes = await launchDashboardInBrowser(winEngine);
  assert.equal(winRes.launcherUsed, 'cmd');
  assert.ok(winCalls.some((a) => a[0] === 'cmd' && a[2] === 'start' && a[4] === winHtml));
});

test('Band HUD promptWeight buttons stay in strict contract parity with model-profiles, CLI, policy-router, and agent-runner', async () => {
  const {
    SUPPORTED_PROMPT_WEIGHTS,
    persistPromptWeightSetting,
    readSavedPromptWeight,
  } = await loadBandActions();
  // 1. Every weight exposed by the Band HUD MUST be accepted by lib/model-profiles.js
  for (const w of SUPPORTED_PROMPT_WEIGHTS) {
    assert.ok(
      VALID_PROMPT_WEIGHTS.includes(w),
      `Band HUD promptWeight "${w}" must be valid in lib/model-profiles.js (${VALID_PROMPT_WEIGHTS.join(', ')})`
    );
  }

  // 2. Round-trip every HUD weight through persistPromptWeightSetting -> real CLI -> readSavedPromptWeight -> resolveModelProfile
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-band-pw-'));
  try {
    const cfgDir = path.join(tmpRoot, 'crew-cfg');
    const env = { HOME: tmpRoot, CREW_CONFIG_DIR: cfgDir };

    const { $ } = createMockBandEngine({
      env,
      onProcessRun(argv) {
        if (argv[0] === 'crew-flashmob') {
          const out = execFileSync(process.execPath, [CLI_PATH, ...argv.slice(1)], {
            env: { ...process.env, ...env },
            encoding: 'utf8',
          });
          return { exitCode: 0, stdout: out, stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
    });

    for (const w of SUPPORTED_PROMPT_WEIGHTS) {
      const ok = await persistPromptWeightSetting($, 'claude-sonnet-4-6', w);
      assert.equal(ok, true, `persistPromptWeightSetting must succeed via CLI for "${w}"`);
      const readBack = await readSavedPromptWeight($, 'claude-sonnet-4-6');
      assert.equal(readBack, w, `readSavedPromptWeight must return "${w}"`);

      const resolved = resolveEffectiveModelProfile({ model: 'claude-sonnet-4-6', env });
      assert.equal(resolved.profile.promptWeight, w, `resolveEffectiveModelProfile must honor saved "${w}"`);
      if (w === 'strict') {
        assert.equal(resolved.profile.boardCeremony, 'full');
        assert.ok(resolved.profile.preferSingleBelowSlices <= 1);
      }
    }

    // 2b. Verify Band HUD default-key persistence (when state.modelId is empty) applies to any model without exact override
    const defaultCfg = path.join(tmpRoot, 'default-cfg');
    const defaultEnv = { HOME: tmpRoot, CREW_CONFIG_DIR: defaultCfg };
    const { $: defaultEngine } = createMockBandEngine({
      env: defaultEnv,
      onProcessRun(argv) {
        if (argv[0] === 'crew-flashmob') {
          const out = execFileSync(process.execPath, [CLI_PATH, ...argv.slice(1)], {
            env: { ...process.env, ...defaultEnv },
            encoding: 'utf8',
          });
          return { exitCode: 0, stdout: out, stderr: '' };
        }
        return { exitCode: 1, stdout: '', stderr: 'unexpected' };
      },
    });
    assert.equal(await persistPromptWeightSetting(defaultEngine, '', 'strict'), true);
    const resolvedFromDefault = resolveEffectiveModelProfile({ model: 'claude-opus-4-6', env: defaultEnv });
    assert.equal(resolvedFromDefault.source, 'user-default');
    assert.equal(resolvedFromDefault.profile.promptWeight, 'strict');
    assert.equal(resolvedFromDefault.profile.boardCeremony, 'full');

    // 3. Verify policy-router honors strict (never downgrades to single-freehand; escalates multi-subsystem to crew-rainmaker-gated)
    const ws = path.join(tmpRoot, 'repo');
    fs.mkdirSync(path.join(ws, 'src', 'billing'), { recursive: true });
    fs.mkdirSync(path.join(ws, 'src', 'orders'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'src', 'billing', 'calc.js'), 'exports.x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(ws, 'src', 'orders', 'submit.js'), 'exports.y = 2;\n', 'utf8');

    const isolatedStrict = routeTaskTopology({
      cwd: ws,
      taskType: 'bugfix',
      files: ['src/billing/calc.js'],
      model: 'claude-sonnet-4-6',
      promptWeight: 'strict',
      env,
    });
    assert.equal(isolatedStrict.promptWeight, 'strict');
    assert.notEqual(isolatedStrict.recommendedTopology, 'single-freehand', 'strict must never skip verification');

    const multiStrict = routeTaskTopology({
      cwd: ws,
      taskType: 'feature',
      files: ['src/billing/calc.js', 'src/orders/submit.js'],
      model: 'claude-sonnet-4-6',
      promptWeight: 'strict',
      env,
    });
    assert.equal(multiStrict.promptWeight, 'strict');
    assert.equal(multiStrict.recommendedTopology, 'crew-rainmaker-gated');

    // 4. Verify agent-runner buildE2ePrompt emits strict governance rule
    const promptPath = path.join(tmpRoot, 'PROMPT.md');
    fs.writeFileSync(promptPath, 'Fix billing rounding bug.\n', 'utf8');
    const strictPrompt = buildE2ePrompt(
      { promptPath, meta: { slug: 'strict-check' } },
      'claude',
      ws,
      { promptWeight: 'strict', topology: 'flashmob-guided' }
    );
    assert.match(strictPrompt, /STRICT GOVERNANCE & ZERO-WAIVER VERIFICATION/);

    // 5. Fallback JSON persistence still works if CLI is unavailable
    const { $: fallbackEngine, fsMap } = createMockBandEngine({
      env: { HOME: tmpRoot, CREW_CONFIG_DIR: path.join(tmpRoot, 'fallback-cfg') },
      onProcessRun() {
        return { exitCode: 127, stdout: '', stderr: 'not found' };
      },
    });
    assert.equal(await persistPromptWeightSetting(fallbackEngine, 'default', 'strict'), true);
    const savedJson = JSON.parse(fsMap.get(path.join(tmpRoot, 'fallback-cfg', 'model-profiles.json')));
    assert.equal(savedJson.profiles.default.promptWeight, 'strict');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Band HUD helper actions (status cache, hidden toggle, roster scan, exit-code normalization) behave deterministically', async () => {
  const {
    isProcessOk,
    resolveHomeDir,
    resolveCrewConfigDir,
    isHudHidden,
    readStatusCache,
    scanWorkspaceRoster,
    runCrewFlashmobCli,
  } = await loadBandActions();
  assert.equal(isProcessOk({ exitCode: 0 }), true);
  assert.equal(isProcessOk({ code: 0 }), true);
  assert.equal(isProcessOk({ exitCode: 1 }), false);
  assert.equal(isProcessOk(null), false);

  const files = new Map([
    ['/Users/dev/.claude/.crew-flashmob-band', 'off\n'],
    [
      '/cfg/crew/telemetry/status-cache.json',
      JSON.stringify({
        installedAgents: 16,
        totalVerifiedVvu: 42.5,
        verifiedWins: 7,
        readinessGrade: 'A',
        vibesActive: true,
        cacheHitPct: 91.2,
      }),
    ],
    ['/ws/.crew/flashmob', 'dir'],
    ['/ws/.crew/flashmob/auth-hardening/board.md', '<!-- POST 1 | neckbeard -> all -->\nDone'],
    ['/ws/.crew/flashmob/auth-hardening/plan.json', '{"members":[{"handle":"edgelord"}]}'],
  ]);

  const { $ } = createMockBandEngine({
    env: { HOME: '/Users/dev', CREW_CONFIG_DIR: '/cfg/crew' },
    files,
    onProcessRun(argv) {
      if (argv[0] === 'ls') return { exitCode: 0, stdout: 'auth-hardening\n', stderr: '' };
      return { exitCode: 1, stdout: '', stderr: '' };
    },
  });

  assert.equal(await resolveHomeDir($), '/Users/dev');
  assert.equal(await resolveCrewConfigDir($), '/cfg/crew');
  assert.equal(await isHudHidden($), true);

  const cache = await readStatusCache($);
  assert.equal(cache.installedAgents, 16);
  assert.equal(cache.totalVerifiedVvu, 42.5);
  assert.equal(cache.verifiedWins, 7);
  assert.equal(cache.readinessGrade, 'A');
  assert.equal(cache.vibesActive, true);

  const rosterRes = await scanWorkspaceRoster($, '/ws', {
    parseRosterFromBoardText: () => [{ id: 'neckbeard', code: 'NB', handle: 'NeckBeard' }],
    parseRosterFromPlanText: () => [{ id: 'edgelord', code: 'EL', handle: 'EdgeLord' }],
    mergeEngagedRoster: (base, add) => [...base, ...add],
  });
  assert.equal(rosterRes.activeBoards, 1);
  assert.equal(rosterRes.activeSlug, 'auth-hardening');
  assert.equal(rosterRes.roster.length, 2);

  // runCrewFlashmobCli returns failure result cleanly when no fallback exists
  const cliFail = await runCrewFlashmobCli($, ['--help']);
  assert.equal(cliFail.exitCode, 1);
});

test('Claude CLI Band HUD passes static checker invariants and real `claude plugin validate --json` with 0 errors and 0 hook warnings', () => {
  const actionsSrc = fs.readFileSync(BAND_ACTIONS_PATH, 'utf8');
  const registerSrc = fs.readFileSync(path.join(REPO_ROOT, 'hooks', 'band', 'register.tsx'), 'utf8');

  // 1. Static invariants required by Claude Code plugin analyzer
  assert.match(actionsSrc, /\bexport\s+(?:async\s+)?function\s+launchDashboardInBrowser\b/);
  assert.doesNotMatch(actionsSrc, /\bmodule\.exports\b/, 'hooks/band/actions.mjs must use ESM exports, never CommonJS module.exports');
  assert.doesNotMatch(actionsSrc, /typeof\s+\$\./, 'never value-test $ SDK methods (Claude plugin checker rejects typeof $.ui.*)');
  assert.doesNotMatch(actionsSrc, /\$\.ui\s*&&/, 'never read $.ui as a runtime boolean value');
  assert.doesNotMatch(actionsSrc, /\$\.ui\.openUrl\b/, 'never call unsupported $.ui.openUrl API');
  assert.doesNotMatch(registerSrc, /\$\.ui\.openUrl\b/, 'register.tsx must never call unsupported $.ui.openUrl API');
  assert.match(registerSrc, /from '\.\/actions\.mjs'/, 'register.tsx must import ESM ./actions.mjs');
  assert.doesNotMatch(registerSrc, /variant:\s*'primary'/, 'Band HUD must use compact 1-line plain buttons (never tall bordered primary buttons)');
  assert.ok(registerSrc.includes('marginBottom={0}'), 'Band HUD must explicitly zero bottom margin to prevent trailing blank space');
  assert.ok(registerSrc.includes('weightColor'), 'Band HUD must color-differentiate lean/guided/strict prompt weights');

  // Verify standalone statusline hook emits exact 1 line with zero trailing newline
  const statusRes = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'hooks', 'crew-statusline.js'), '--harness', 'claude', '--format', 'plain'],
    { encoding: 'utf8', env: { ...process.env, CREW_CONFIG_DIR: path.join(os.tmpdir(), 'cfm-empty-sl-check') }, timeout: 5000 }
  );
  assert.equal(statusRes.status, 0);
  assert.ok(statusRes.stdout.length > 0);
  assert.equal(statusRes.stdout.endsWith('\n'), false, 'crew-statusline.js must not emit a trailing newline');

  // 2. When real `claude` CLI is available on PATH, validate the staged Claude Code bundle end-to-end
  const claudeProbe = spawnSync('claude', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (claudeProbe.status !== 0) return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-claude-validate-'));
  try {
    fs.mkdirSync(path.join(tmp, '.claude'), { recursive: true });
    syncAllHarnesses({
      env: { ...process.env, HOME: tmp, CREW_CONFIG_DIR: path.join(tmp, 'cfg') },
      harnesses: ['claude'],
      autoPull: false,
      skipDashboard: true,
      linkBin: false,
    });
    const ver = require('../package.json').version;
    const bundleDir = path.join(tmp, '.claude', 'plugins', 'cache', 'crew-flashmob', 'crew-flashmob', ver);
    const valRes = spawnSync('claude', ['plugin', 'validate', '--json', bundleDir], {
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(valRes.status, 0, `claude plugin validate failed:\n${valRes.stdout}\n${valRes.stderr}`);
    const parsed = JSON.parse(valRes.stdout);
    assert.equal(parsed.success, true, `expected claude plugin validate success: ${valRes.stdout}`);
    assert.deepEqual(parsed.manifest.errors, []);

    const hooksEntry = (parsed.contents || []).find((c) => c.file.endsWith('hooks/claude-band.json'));
    assert.ok(hooksEntry, 'claude plugin validate must inspect hooks/claude-band.json');
    assert.deepEqual(hooksEntry.errors, [], `hooks/claude-band.json errors: ${JSON.stringify(hooksEntry.errors)}`);
    assert.deepEqual(hooksEntry.warnings, [], `hooks/claude-band.json warnings: ${JSON.stringify(hooksEntry.warnings)}`);
    const registerEntry = (parsed.contents || []).find((c) => c.file.endsWith('hooks/band/register.tsx'));
    if (registerEntry) {
      assert.deepEqual(registerEntry.errors, []);
      assert.deepEqual(registerEntry.warnings, []);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
