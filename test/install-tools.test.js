'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MAX_INSTALL_OUTPUT_BYTES,
  ALLOWED_WIN_PATHEXT,
  VALID_CATEGORIES,
  SCRUBBED_ENV_KEYS,
  TOOL_CATALOG,
  TOOL_INSTALL_RECIPES,
  PACKAGE_MANAGER_BINARIES,
  filterWindowsPathext,
  scrubChildEnv,
  resolveInstallCommand,
  resolveWindowsSafeInvocation,
  buildInstallPlan,
  capInstallReport,
  executeInstallPlan,
  parseCliArgs,
  runCli,
} = require('../scripts/install-tools');

const INSTALL_TOOLS_BIN = path.resolve(__dirname, '..', 'scripts', 'install-tools.js');

const REQUIRED_SCRUBBED_KEYS = [
  'NODE_OPTIONS',
  'LD_PRELOAD',
  'LD_LIBRARY_PATH',
  'DYLD_INSERT_LIBRARIES',
  'DYLD_LIBRARY_PATH',
  'BASH_ENV',
  'ENV',
  'PROMPT_COMMAND',
  'GIT_SSH_COMMAND',
  'GIT_EXEC_PATH',
];

function withTempDir(fn, prefix = 'crew-install-tools-') {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function captureRunCli(argv, extraIo = {}) {
  const out = [];
  const err = [];
  const code = runCli(argv, {
    stdout: (line) => out.push(String(line)),
    stderr: (line) => err.push(String(line)),
    ...extraIo,
  });
  return {
    code,
    stdout: out.join('\n'),
    stderr: err.join('\n'),
  };
}

test('1. --check --json and --dry-run --json across darwin, linux, win32, and --no-sudo never spawn mutating installs and stay <= 8 KiB', () => {
  const platformScenarios = [
    {
      platform: 'darwin',
      managers: { cargo: '/usr/local/bin/cargo', brew: '/opt/homebrew/bin/brew' },
      extraFlags: [],
      expectedManagers: { 'propeller-graph': 'cargo', sloptimize: 'cargo', jq: 'brew', sqlite3: 'brew' },
    },
    {
      platform: 'linux',
      managers: {
        cargo: '/home/dev/.cargo/bin/cargo',
        apt: '/usr/bin/apt-get',
        sudo: '/usr/bin/sudo',
      },
      extraFlags: [],
      expectedManagers: { 'propeller-graph': 'cargo', sloptimize: 'cargo', jq: 'apt', sqlite3: 'apt' },
    },
    {
      platform: 'linux',
      managers: {
        cargo: '/home/dev/.cargo/bin/cargo',
        apt: '/usr/bin/apt-get',
        brew: '/home/linuxbrew/.linuxbrew/bin/brew',
        sudo: '/usr/bin/sudo',
      },
      extraFlags: ['--no-sudo'],
      expectedManagers: { 'propeller-graph': 'cargo', sloptimize: 'cargo', jq: 'brew', sqlite3: 'brew' },
    },
    {
      platform: 'win32',
      managers: {
        cargo: ['C:', 'Users', 'dev', '.cargo', 'bin', 'cargo.exe'].join('\\'),
        winget: ['C:', 'Users', 'dev', 'AppData', 'Local', 'Microsoft', 'WindowsApps', 'winget.exe'].join('\\'),
      },
      extraFlags: [],
      expectedManagers: { 'propeller-graph': 'cargo', sloptimize: 'cargo', jq: 'winget', sqlite3: 'winget' },
    },
  ];

  for (const mode of ['--check', '--dry-run']) {
    for (const sc of platformScenarios) {
      let spawnCount = 0;
      const res = captureRunCli([mode, '--json', '--platform', sc.platform, ...sc.extraFlags], {
        env: { PATH: '' },
        managers: sc.managers,
        includeDefaultDirs: false,
        skipDetectInstalled: true,
        isRoot: false,
        spawnFn: () => {
          spawnCount += 1;
          throw new Error('Mutating spawnFn must never be called during --check or --dry-run');
        },
      });

      assert.equal(res.code, 0, `${mode} ${sc.platform} stderr=${res.stderr}`);
      assert.equal(spawnCount, 0, `${mode} ${sc.platform} must never call spawnFn`);
      assert.ok(
        Buffer.byteLength(res.stdout, 'utf8') <= MAX_INSTALL_OUTPUT_BYTES,
        `${mode} ${sc.platform} JSON exceeded ${MAX_INSTALL_OUTPUT_BYTES} bytes`
      );

      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.schemaVersion, 1);
      assert.equal(parsed.platform, sc.platform);
      assert.equal(parsed.dryRun, true);
      assert.equal(parsed.checkOnly, mode === '--check');
      assert.equal(parsed.summary.total, 4);
      assert.equal(parsed.summary.installed, 0);
      assert.equal(parsed.summary.failed, 0);
      assert.equal(parsed.summary.wouldInstall, 4);

      const byId = Object.fromEntries(parsed.results.map((r) => [r.id, r]));
      for (const [toolId, expectedMgr] of Object.entries(sc.expectedManagers)) {
        assert.equal(byId[toolId].manager, expectedMgr, `${sc.platform} ${toolId} manager`);
        assert.equal(byId[toolId].status, 'would-install');
        assert.equal(byId[toolId].ok, true);
        if (sc.extraFlags.includes('--no-sudo')) {
          assert.ok(
            !String(byId[toolId].command || '').startsWith('sudo '),
            `--no-sudo must never plan a sudo command for ${toolId}`
          );
        }
      }
    }
  }

  // Linux --no-sudo with ONLY root-requiring managers (apt/dnf/pacman) falls back cleanly to manual-required.
  const noSudoManual = captureRunCli(['--dry-run', '--json', '--platform', 'linux', '--no-sudo', '--tools', 'jq,sqlite3'], {
    env: { PATH: '' },
    managers: { apt: '/usr/bin/apt-get', dnf: '/usr/bin/dnf', pacman: '/usr/bin/pacman', sudo: '/usr/bin/sudo' },
    includeDefaultDirs: false,
    skipDetectInstalled: true,
    isRoot: false,
    spawnFn: () => {
      throw new Error('Must not spawn on --dry-run');
    },
  });
  assert.equal(noSudoManual.code, 0);
  const manualReport = JSON.parse(noSudoManual.stdout);
  assert.equal(manualReport.summary.manualRequired, 2);
  assert.equal(manualReport.summary.wouldInstall, 0);
  for (const row of manualReport.results) {
    assert.equal(row.status, 'manual-required');
    assert.equal(row.binary, null);
    assert.equal(row.command, null);
  }

  // Real subprocess verification for --check --json and --dry-run --json.
  for (const flag of ['--check', '--dry-run']) {
    const proc = spawnSync(process.execPath, [INSTALL_TOOLS_BIN, flag, '--json'], {
      encoding: 'utf8',
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(proc.error, undefined);
    assert.equal(proc.status, 0, `subprocess ${flag} failed: ${proc.stderr}`);
    assert.ok(Buffer.byteLength(proc.stdout, 'utf8') <= MAX_INSTALL_OUTPUT_BYTES);
    const data = JSON.parse(proc.stdout);
    assert.equal(data.schemaVersion, 1);
    assert.equal(data.dryRun, true);
    assert.equal(data.summary.total, 4);
  }

  // capInstallReport strictly caps oversized reports <= MAX_INSTALL_OUTPUT_BYTES.
  const hugeResults = Array.from({ length: 60 }, (_, idx) => ({
    id: `tool-${idx}`,
    category: 'telemetry',
    installed: false,
    action: 'manual-required',
    status: 'manual-required',
    ok: false,
    manager: null,
    command: null,
    note: 'x'.repeat(500),
    error: 'e'.repeat(500),
  }));
  const capped = capInstallReport({
    schemaVersion: 1,
    platform: 'linux',
    dryRun: true,
    checkOnly: false,
    managers: [],
    summary: { total: 60, alreadyInstalled: 0, installed: 0, wouldInstall: 0, failed: 0, manualRequired: 60 },
    results: hugeResults,
  });
  assert.equal(capped.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= MAX_INSTALL_OUTPUT_BYTES);
});

test('2. scrubChildEnv strips all 10 loader/shell/git injection variables across cases while preserving benign env', () => {
  for (const key of REQUIRED_SCRUBBED_KEYS) {
    assert.ok(SCRUBBED_ENV_KEYS.has(key), `SCRUBBED_ENV_KEYS missing ${key}`);
  }

  const poisoned = {
    PATH: '/usr/local/bin:/usr/bin',
    HOME: '/home/tester',
    CARGO_HOME: '/home/tester/.cargo',
    LANG: 'C.UTF-8',
    UNDEFINED_KEY: undefined,
    NODE_OPTIONS: '--require /tmp/pwn.js',
    LD_PRELOAD: '/tmp/evil.so',
    LD_LIBRARY_PATH: '/tmp/evil-libs',
    DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
    DYLD_LIBRARY_PATH: '/tmp/evil-dyld',
    BASH_ENV: '/tmp/pwn.sh',
    ENV: '/tmp/pwn-sh.sh',
    PROMPT_COMMAND: 'id > /tmp/pwned',
    GIT_SSH_COMMAND: 'sh -c evil',
    GIT_EXEC_PATH: '/tmp/evil-git',
    // Lowercase / mixed-case bypass attempts (e.g. Windows case-insensitive env)
    node_options: '--inspect',
    Ld_Preload: '/tmp/evil2.so',
    git_ssh_command: 'evil2',
  };

  const clean = scrubChildEnv(poisoned);

  assert.equal(clean.PATH, '/usr/local/bin:/usr/bin');
  assert.equal(clean.HOME, '/home/tester');
  assert.equal(clean.CARGO_HOME, '/home/tester/.cargo');
  assert.equal(clean.LANG, 'C.UTF-8');
  assert.equal(Object.prototype.hasOwnProperty.call(clean, 'UNDEFINED_KEY'), false);

  for (const k of Object.keys(clean)) {
    assert.equal(
      SCRUBBED_ENV_KEYS.has(k.toUpperCase()),
      false,
      `Scrubbed key leaked into clean env: ${k}`
    );
  }
  for (const requiredKey of REQUIRED_SCRUBBED_KEYS) {
    assert.equal(Object.prototype.hasOwnProperty.call(clean, requiredKey), false);
  }
});

test('3. every install recipe uses strict argv arrays and scripts/install-tools.js has zero curl|sh, wget|sh, bash -c, or shell:true', () => {
  // Verify catalog completeness across categories.
  assert.deepEqual(Object.keys(TOOL_CATALOG).sort(), ['jq', 'propeller-graph', 'sloptimize', 'sqlite3']);
  assert.equal(TOOL_CATALOG['propeller-graph'].category, 'graph');
  assert.deepEqual(TOOL_CATALOG['propeller-graph'].binaries, ['propeller-graph']);
  assert.equal(TOOL_CATALOG.sloptimize.category, 'context');
  assert.deepEqual(TOOL_CATALOG.sloptimize.binaries, ['st']);
  assert.equal(TOOL_CATALOG.jq.category, 'telemetry');
  assert.equal(TOOL_CATALOG.sqlite3.category, 'telemetry');
  assert.deepEqual([...VALID_CATEGORIES].sort(), ['all', 'context', 'graph', 'telemetry']);

  const forbiddenManagers = new Set(['sh', 'bash', 'zsh', 'dash', 'cmd', 'cmd.exe', 'powershell', 'pwsh', 'curl', 'wget']);
  const shellMetaRe = /[|;&`$<>]|\$\(/;

  for (const toolId of Object.keys(TOOL_CATALOG)) {
    const recipe = TOOL_INSTALL_RECIPES[toolId];
    assert.ok(recipe, `Missing recipe for ${toolId}`);
    assert.match(recipe.homepage, /^https:\/\//);

    for (const plat of ['darwin', 'linux', 'win32']) {
      const strategies = recipe[plat];
      assert.ok(Array.isArray(strategies) && strategies.length > 0, `${toolId}.${plat} must have strategies`);
      for (const strat of strategies) {
        assert.equal(typeof strat.manager, 'string');
        assert.ok(
          Object.prototype.hasOwnProperty.call(PACKAGE_MANAGER_BINARIES, strat.manager),
          `Unknown manager ${strat.manager} in ${toolId}.${plat}`
        );
        assert.equal(forbiddenManagers.has(strat.manager), false);
        assert.ok(Array.isArray(strat.args) && strat.args.length > 0, `${toolId}.${plat}.${strat.manager} args must be non-empty array`);
        for (const arg of strat.args) {
          assert.equal(typeof arg, 'string');
          assert.ok(arg.length > 0);
          assert.equal(arg.includes('\0'), false);
          assert.notEqual(arg, '-c', `Shell -c forbidden in ${toolId}.${plat}.${strat.manager}`);
          assert.equal(
            shellMetaRe.test(arg),
            false,
            `Shell metacharacter found in ${toolId}.${plat}.${strat.manager} arg: ${arg}`
          );
        }
      }
    }
  }

  // Static source audit of scripts/install-tools.js for forbidden shell execution patterns.
  const source = fs.readFileSync(INSTALL_TOOLS_BIN, 'utf8');
  assert.equal(/\bshell\s*:\s*true\b/.test(source), false, 'Found forbidden shell: true in scripts/install-tools.js');
  assert.equal(/\bcurl\b[^\n]*\|\s*(?:ba)?sh\b/i.test(source), false, 'Found forbidden curl | sh in scripts/install-tools.js');
  assert.equal(/\bwget\b[^\n]*\|\s*(?:ba)?sh\b/i.test(source), false, 'Found forbidden wget | sh in scripts/install-tools.js');
  assert.equal(/\b(?:ba|z|da)?sh\s+-c\b/i.test(source), false, 'Found forbidden sh -c / bash -c in scripts/install-tools.js');
  assert.equal(/\bexecSync\s*\(|\bchild_process\s*\.\s*exec\s*\(/.test(source), false, 'Found forbidden exec/execSync in scripts/install-tools.js');
});

test('4. unknown --category, unknown --tools, unknown --platform, and unknown flags fail closed with exit code 2', () => {
  const failingArgvs = [
    ['--unknown-flag'],
    ['-z'],
    ['--category', 'bogus'],
    ['--category=graph,bogus'],
    ['--category'],
    ['--tools', 'nonexistent-tool'],
    ['--tools=jq,not-real'],
    ['--tools'],
    ['--platform', 'freebsd'],
    ['--platform='],
    ['--platform'],
  ];

  for (const argv of failingArgvs) {
    const res = captureRunCli(argv, {
      env: { PATH: '' },
      managers: {},
      includeDefaultDirs: false,
      skipDetectInstalled: true,
      spawnFn: () => {
        throw new Error('Must not spawn on invalid CLI arguments');
      },
    });
    assert.equal(res.code, 2, `Expected exit code 2 for ${argv.join(' ')}, got ${res.code}`);
    assert.ok(res.stderr.includes('[crew-flashmob-install-tools]'), `Expected error prefix for ${argv.join(' ')}`);
  }

  // Subprocess fail-closed exit code 2 verification.
  for (const argv of [['--nope'], ['--category', 'nope'], ['--tools', 'nope']]) {
    const proc = spawnSync(process.execPath, [INSTALL_TOOLS_BIN, ...argv], {
      encoding: 'utf8',
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(proc.status, 2, `Subprocess ${argv.join(' ')} expected exit 2, got ${proc.status}`);
  }

  // Valid --help, --category, and --tools filtering return exit 0.
  const helpRes = captureRunCli(['--help']);
  assert.equal(helpRes.code, 0);
  assert.match(helpRes.stdout, /CrewFlashMob Cross-Platform Local CLI Tool Installer/);

  const catRes = captureRunCli(['--dry-run', '--json', '--platform', 'darwin', '--category', 'telemetry'], {
    env: { PATH: '' },
    managers: { brew: '/opt/homebrew/bin/brew' },
    includeDefaultDirs: false,
    skipDetectInstalled: true,
  });
  assert.equal(catRes.code, 0);
  const catData = JSON.parse(catRes.stdout);
  assert.deepEqual(catData.results.map((r) => r.id).sort(), ['jq', 'sqlite3']);

  const parsedOpts = parseCliArgs(['--dry-run', '--category=graph,context', '--tools', 'propeller-graph', '--no-sudo', '--fail-fast', '--json']);
  assert.equal(parsedOpts.dryRun, true);
  assert.equal(parsedOpts.noSudo, true);
  assert.equal(parsedOpts.failFast, true);
  assert.equal(parsedOpts.json, true);
  assert.deepEqual(parsedOpts.categories, ['graph', 'context']);
  assert.deepEqual(parsedOpts.tools, ['propeller-graph']);
});

test('5. mock install execution passes { shell: false } and scrubbed env to injected spawnFn, handles --fail-fast, and resolves Windows .cmd -> sibling .ps1 safely', () => {
  const poisonedEnv = {
    PATH: '/usr/local/bin:/usr/bin',
    HOME: '/home/dev',
    NODE_OPTIONS: '--require /tmp/inject.js',
    LD_PRELOAD: '/tmp/inject.so',
    LD_LIBRARY_PATH: '/tmp/lib',
    DYLD_INSERT_LIBRARIES: '/tmp/inject.dylib',
    DYLD_LIBRARY_PATH: '/tmp/dyld',
    BASH_ENV: '/tmp/bash_env',
    ENV: '/tmp/sh_env',
    PROMPT_COMMAND: 'echo pwn',
    GIT_SSH_COMMAND: 'ssh -o ProxyCommand=evil',
    GIT_EXEC_PATH: '/tmp/git-evil',
  };

  const calls = [];
  const res = captureRunCli(['--json', '--platform', 'darwin', '--tools', 'jq,propeller-graph'], {
    env: poisonedEnv,
    managers: {
      cargo: '/home/dev/.cargo/bin/cargo',
      brew: '/opt/homebrew/bin/brew',
    },
    includeDefaultDirs: false,
    skipDetectInstalled: true,
    spawnFn: (binary, args, opts) => {
      calls.push({ binary, args, opts });
      return { status: 0, stdout: 'ok', stderr: '' };
    },
  });

  assert.equal(res.code, 0, res.stderr);
  assert.equal(calls.length, 2);

  assert.equal(calls[0].binary, '/opt/homebrew/bin/brew');
  assert.deepEqual(calls[0].args, ['install', 'jq']);
  assert.equal(calls[1].binary, '/home/dev/.cargo/bin/cargo');
  assert.deepEqual(calls[1].args, [
    'install',
    '--git',
    'https://github.com/openasocket/PropellerHead.git',
    '--locked',
    'propeller-graph',
  ]);

  for (const call of calls) {
    assert.equal(call.opts.shell, false, 'spawnFn MUST receive shell: false');
    assert.equal(call.opts.env.PATH, '/usr/local/bin:/usr/bin');
    assert.equal(call.opts.env.HOME, '/home/dev');
    for (const k of REQUIRED_SCRUBBED_KEYS) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(call.opts.env, k),
        false,
        `spawnFn env leaked scrubbed key ${k}`
      );
    }
  }

  const report = JSON.parse(res.stdout);
  assert.equal(report.summary.installed, 2);
  assert.equal(report.summary.failed, 0);

  // --fail-fast stops after first failure and exits 1.
  const failCalls = [];
  const failRes = captureRunCli(['--json', '--platform', 'darwin', '--fail-fast', '--tools', 'jq,sqlite3'], {
    env: poisonedEnv,
    managers: { brew: '/opt/homebrew/bin/brew' },
    includeDefaultDirs: false,
    skipDetectInstalled: true,
    spawnFn: (binary, args, opts) => {
      failCalls.push({ binary, args, opts });
      return { status: 1, stdout: '', stderr: 'brew install failed' };
    },
  });
  assert.equal(failRes.code, 1);
  assert.equal(failCalls.length, 1, '--fail-fast must abort after first failed install');
  const failReport = JSON.parse(failRes.stdout);
  assert.equal(failReport.summary.failed, 1);
  assert.equal(failReport.results[0].status, 'failed');

  // Direct executeInstallPlan also honors Linux sudo argv wrapping when non-root and --no-sudo is false.
  const linuxCmd = resolveInstallCommand('jq', {
    platform: 'linux',
    managers: { apt: '/usr/bin/apt-get', sudo: '/usr/bin/sudo' },
    noSudo: false,
    isRoot: false,
  });
  assert.equal(linuxCmd.binary, '/usr/bin/sudo');
  assert.deepEqual(linuxCmd.args, ['--', '/usr/bin/apt-get', 'install', '-y', 'jq']);

  const linuxPlan = buildInstallPlan({
    platform: 'linux',
    tools: ['jq'],
    managers: { apt: '/usr/bin/apt-get', sudo: '/usr/bin/sudo' },
    noSudo: false,
    isRoot: false,
    skipDetectInstalled: true,
  });
  const linuxCalls = [];
  const linuxExec = executeInstallPlan(linuxPlan, {
    env: poisonedEnv,
    spawnFn: (binary, args, opts) => {
      linuxCalls.push({ binary, args, opts });
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(linuxExec.summary.installed, 1);
  assert.equal(linuxCalls.length, 1);
  assert.equal(linuxCalls[0].binary, '/usr/bin/sudo');
  assert.equal(linuxCalls[0].opts.shell, false);

  // Windows .cmd -> regular-file sibling .ps1 safe invocation (and rejecting symlinked .ps1).
  withTempDir((tmpDir) => {
    const cmdShim = path.join(tmpDir, 'scoop.cmd');
    const ps1Sibling = path.join(tmpDir, 'scoop.ps1');
    fs.writeFileSync(cmdShim, '@echo off\r\n', 'utf8');
    fs.writeFileSync(ps1Sibling, 'Write-Host "ok"\n', 'utf8');

    const resolved = resolveWindowsSafeInvocation(cmdShim, ['install', 'jq'], { PATH: '' }, {
      platform: 'win32',
      includeDefaultDirs: false,
    });
    assert.equal(resolved.binary, 'powershell.exe');
    assert.deepEqual(resolved.args, [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      ps1Sibling,
      'install',
      'jq',
    ]);

    // Replace sibling .ps1 with a symlink -> must NOT execute symlinked .ps1.
    const targetPs1 = path.join(tmpDir, 'real-target.ps1');
    fs.writeFileSync(targetPs1, 'Write-Host "symlinked"\n', 'utf8');
    fs.unlinkSync(ps1Sibling);
    fs.symlinkSync(targetPs1, ps1Sibling);

    const symlinkResolved = resolveWindowsSafeInvocation(cmdShim, ['install', 'jq'], { PATH: '' }, {
      platform: 'win32',
      includeDefaultDirs: false,
    });
    assert.equal(symlinkResolved.binary, cmdShim);
    assert.deepEqual(symlinkResolved.args, ['install', 'jq']);
  });

  // filterWindowsPathext strips script-host / dangerous extensions.
  assert.deepEqual(
    filterWindowsPathext('.COM;.EXE;.JS;.VBS;.WSF;.BAT;.CMD;.MSC'),
    ['.com', '.exe', '.bat', '.cmd']
  );
  assert.deepEqual(filterWindowsPathext('.JS;.VBS'), [...ALLOWED_WIN_PATHEXT]);
});

test('6. checker-review regressions: extended env scrubbing, absolute-only PATH, Windows Path/basename/pwsh .exe, non-interactive sudo, manual-required exit 1, home redaction, and real detection', () => {
  const {
    findExecutable,
    detectPackageManagers,
    detectToolBinary,
  } = require('../scripts/install-tools');

  // 6a. Extended env scrubbing strips interpreter/build/git/loader/secret vars while preserving benign vars
  const extraPoisoned = {
    PATH: '/usr/local/bin:/usr/bin',
    HOME: '/home/dev',
    CARGO_HOME: '/home/dev/.cargo',
    RUBYOPT: '-r/tmp/pwn.rb',
    RUBYLIB: '/tmp/pwn',
    RUSTC_WRAPPER: '/tmp/evil-rustc',
    CARGO_BUILD_RUSTC_WRAPPER: '/tmp/evil-rustc2',
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUNNER: '/tmp/evil-runner',
    GIT_CONFIG_PARAMETERS: "'core.sshCommand=evil'",
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.sshCommand',
    GIT_CONFIG_VALUE_0: 'evil',
    GIT_EXTERNAL_DIFF: '/tmp/evil-diff',
    GIT_ASKPASS: '/tmp/evil-askpass',
    DYLD_FRAMEWORK_PATH: '/tmp/evil-fw',
    LD_AUDIT: '/tmp/evil-audit.so',
    'BASH_FUNC_evil%%': '() { id; }',
    NODE_EXTRA_CA_CERTS: '/tmp/evil-ca.pem',
    PYTHONSTARTUP: '/tmp/evil.py',
    PERL5OPT: '-Mevil',
    ANTHROPIC_API_KEY: 'sk-ant-secret',
    GITHUB_TOKEN: 'ghp_secret',
  };
  const scrubbed = scrubChildEnv(extraPoisoned);
  assert.equal(scrubbed.PATH, '/usr/local/bin:/usr/bin');
  assert.equal(scrubbed.HOME, '/home/dev');
  assert.equal(scrubbed.CARGO_HOME, '/home/dev/.cargo');
  for (const bad of Object.keys(extraPoisoned)) {
    if (bad === 'PATH' || bad === 'HOME' || bad === 'CARGO_HOME') continue;
    assert.equal(Object.prototype.hasOwnProperty.call(scrubbed, bad), false, `Expected ${bad} scrubbed`);
  }

  // 6b. Relative PATH entries (e.g. . or ./bin) are ignored to prevent CWD binary hijacking
  assert.equal(
    findExecutable('crew-flashmob.js', { PATH: './bin:.' }, { includeDefaultDirs: false }),
    null
  );

  // 6c. Cross-platform win32 display command uses win32 basename (no C:\... leak on POSIX)
  const winCmd = resolveInstallCommand('propeller-graph', {
    platform: 'win32',
    managers: { cargo: ['C:', 'Users', 'alice-secret', '.cargo', 'bin', 'cargo.exe'].join('\\') },
  });
  assert.equal(
    winCmd.display,
    'cargo.exe install --git https://github.com/openasocket/PropellerHead.git --locked propeller-graph'
  );

  // 6d. Non-interactive sudo receives -n -- /usr/bin/apt-get, and isRoot: true skips sudo
  const rootCmd = resolveInstallCommand('jq', {
    platform: 'linux',
    managers: { apt: '/usr/bin/apt-get', sudo: '/usr/bin/sudo' },
    noSudo: false,
    isRoot: true,
  });
  assert.equal(rootCmd.binary, '/usr/bin/apt-get');
  assert.deepEqual(rootCmd.args, ['install', '-y', 'jq']);

  const sudoCalls = [];
  const sudoPlan = buildInstallPlan({
    platform: 'linux',
    tools: ['jq'],
    managers: { apt: '/usr/bin/apt-get', sudo: '/usr/bin/sudo' },
    noSudo: false,
    isRoot: false,
    skipDetectInstalled: true,
  });
  executeInstallPlan(sudoPlan, {
    env: { PATH: '/usr/bin' },
    inheritStdio: false,
    spawnFn: (binary, args, opts) => {
      sudoCalls.push({ binary, args, opts });
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(sudoCalls[0].binary, '/usr/bin/sudo');
  assert.deepEqual(sudoCalls[0].args, ['-n', '--', '/usr/bin/apt-get', 'install', '-y', 'jq']);

  // 6e. Real install (non-dry-run) exits 1 when any selected tool is manual-required
  const manualRealRes = captureRunCli(['--json', '--platform', 'linux', '--tools', 'jq'], {
    env: { PATH: '' },
    managers: {},
    includeDefaultDirs: false,
    skipDetectInstalled: true,
  });
  assert.equal(manualRealRes.code, 1);
  const manualRealData = JSON.parse(manualRealRes.stdout);
  assert.equal(manualRealData.summary.manualRequired, 1);

  // 6f. Non-fail-fast continues after a failure
  const continueCalls = [];
  const continueRes = captureRunCli(['--json', '--platform', 'darwin', '--tools', 'jq,sqlite3'], {
    env: { PATH: '' },
    managers: { brew: '/opt/homebrew/bin/brew' },
    includeDefaultDirs: false,
    skipDetectInstalled: true,
    spawnFn: (binary, args) => {
      continueCalls.push(args);
      return continueCalls.length === 1
        ? { status: 1, stdout: '', stderr: 'first failed' }
        : { status: 0, stdout: 'second ok', stderr: '' };
    },
  });
  assert.equal(continueRes.code, 1);
  assert.equal(continueCalls.length, 2);

  // 6g. --list behaves as read-only check, and --json redacts HOME from binary/installedPath/error
  const sentinelHome = '/Users/alice-installer-sentinel-99';
  const listRes = captureRunCli(['--list', '--json', '--platform', 'darwin'], {
    env: { PATH: '', HOME: sentinelHome },
    managers: { cargo: `${sentinelHome}/.cargo/bin/cargo`, brew: '/opt/homebrew/bin/brew' },
    includeDefaultDirs: false,
    skipDetectInstalled: true,
  });
  assert.equal(listRes.code, 0);
  assert.equal(listRes.stdout.includes(sentinelHome), false, `JSON leaked HOME: ${listRes.stdout}`);
  const listData = JSON.parse(listRes.stdout);
  assert.equal(listData.checkOnly, true);
  assert.equal(listData.dryRun, true);

  // 6h. capInstallReport fits even under smallest allowed maxBytes (256)
  const tinyCap = capInstallReport(listData, 256);
  assert.ok(Buffer.byteLength(JSON.stringify(tinyCap), 'utf8') <= 256);

  // 6i. Real temp-dir binary detection (findExecutable, detectToolBinary, detectPackageManagers, skipped-installed)
  // plus Windows mixed-case Path & pwsh .exe-only resolution
  withTempDir((tmpDir) => {
    const fakeBin = path.join(tmpDir, 'bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const isHostWin = process.platform === 'win32';
    const ext = isHostWin ? '.cmd' : '';
    const writeExe = (name) => {
      const p = path.join(fakeBin, `${name}${ext}`);
      fs.writeFileSync(p, isHostWin ? '@echo off\r\n' : '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      if (!isHostWin) fs.chmodSync(p, 0o755);
      return p;
    };
    const jqPath = writeExe('jq');
    writeExe('brew');

    const envReal = { PATH: fakeBin, HOME: tmpDir };
    assert.equal(detectToolBinary('jq', envReal, { includeDefaultDirs: false }), jqPath);
    const mgrs = detectPackageManagers(envReal, { includeDefaultDirs: false });
    assert.ok(mgrs.brew);

    const checkReal = captureRunCli(['--check', '--json', '--tools', 'jq'], {
      env: envReal,
      includeDefaultDirs: false,
      skipDetectInstalled: false,
    });
    assert.equal(checkReal.code, 0);
    const checkRealData = JSON.parse(checkReal.stdout);
    assert.equal(checkRealData.summary.alreadyInstalled, 1);
    assert.equal(checkRealData.results[0].status, 'skipped-installed');
    assert.equal(checkReal.stdout.includes(tmpDir), false, 'installedPath must redact HOME');

    // Windows mixed-case Path + .exe-only pwsh lookup (ignores pwsh.cmd hijack)
    const cmdShim = path.join(tmpDir, 'scoop.cmd');
    const ps1Sibling = path.join(tmpDir, 'scoop.ps1');
    fs.writeFileSync(cmdShim, '@echo off\r\n', 'utf8');
    fs.writeFileSync(ps1Sibling, 'Write-Host "ok"\n', 'utf8');
    fs.writeFileSync(path.join(fakeBin, 'pwsh.cmd'), '@echo off\r\n', 'utf8');
    const pwshExe = path.join(fakeBin, 'pwsh.exe');
    fs.writeFileSync(pwshExe, 'fake-pe', 'utf8');

    const winResolved = resolveWindowsSafeInvocation(
      cmdShim,
      ['install', 'jq'],
      scrubChildEnv({ Path: fakeBin, Pathext: '.CMD;.EXE' }),
      { platform: 'win32', includeDefaultDirs: false }
    );
    assert.equal(winResolved.binary, pwshExe);
  });

  // 6j. package.json wires tools:check, tools:dry-run, install:tools, and files entry
  const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['tools:check'], 'node scripts/install-tools.js --check');
  assert.equal(pkg.scripts['tools:dry-run'], 'node scripts/install-tools.js --dry-run');
  assert.equal(pkg.scripts['install:tools'], 'node scripts/install-tools.js');
  assert.ok(Array.isArray(pkg.files) && pkg.files.includes('scripts/install-tools.js'));
});
