'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const {
  PUBLIC_PERSONAS,
  FOUNDING_FIVE_IDS,
  PERSONA_PRESETS,
  personaRepoUrl,
  parsePresetValue,
  parsePersonaValues,
  parseInteractiveSelection,
  parseCliArgs,
  isExpectedOriginUrl,
  resolveSafeInstallerPath,
  detectInstallerFlags,
  syncPersonaGitRepo,
  buildPersonaInstallerArgs,
  getPersonasStatus,
  installPersonas,
  formatStatusReport,
  formatInstallReport,
} = require('../scripts/install-personas');
const { parseCliArgs: parseInstallAllCliArgs } = require('../scripts/install-all');

const INSTALL_PERSONAS_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'install-personas.js');
const INSTALL_ALL_SCRIPT = path.resolve(__dirname, '..', 'scripts', 'install-all.js');

function writeMockPersonaRepo(baseDir, persona, opts = {}) {
  const repoDir = path.join(baseDir, persona.repo);
  fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });

  const manifest = {
    schemaVersion: 1,
    id: persona.id,
    handle: persona.handle,
    version: opts.version || '1.2.3',
    kind: persona.kind,
    squad: persona.squad,
    installerScript: opts.installerScript || 'scripts/install-all.js',
    installerTargets: opts.installerTargets !== undefined ? opts.installerTargets : {
      schemaVersion: 1,
      flag: '--harness',
      format: 'csv',
      harnesses: ['claude', 'codex', 'copilot', 'cursor', 'grok', 'antigravity', 'gemini', 'pi', 'opencode'],
    },
  };
  fs.writeFileSync(path.join(repoDir, 'crew-persona.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  const logFile = opts.logFile || path.join(repoDir, 'invocations.jsonl');
  const scriptLines = [
    '#!/usr/bin/env node',
    '"use strict";',
    'const fs = require("node:fs");',
    opts.supportDryRun === false ? '// dry-run unsupported' : '// supports --dry-run',
    opts.supportNoPull === false ? '// no-pull unsupported' : '// supports --no-pull',
    opts.supportAgMode === false ? '// ag-mode unsupported' : '// supports --antigravity-mode',
    `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), agMode: process.env.CREW_ANTIGRAVITY_MODE || null }) + "\\n");`,
    opts.fail ? 'console.error("simulated failure"); process.exit(1);' : 'console.log("ok");',
  ];
  fs.writeFileSync(path.join(repoDir, 'scripts', 'install-all.js'), `${scriptLines.join('\n')}\n`, { mode: 0o755 });
  return { repoDir, logFile };
}

test('PUBLIC_PERSONAS contains all 16 public Crew personas and never private Crew or crew-bench', () => {
  assert.equal(PUBLIC_PERSONAS.length, 16);
  const ids = PUBLIC_PERSONAS.map((p) => p.id);
  const repos = PUBLIC_PERSONAS.map((p) => p.repo);
  assert.equal(new Set(ids).size, 16);
  assert.equal(new Set(repos).size, 16);
  assert.equal(ids.includes('cipherpunk'), true, 'must include CipherPunk');
  for (const forbidden of ['crew', 'crew-bench', 'crewbench', 'flashmob', 'crewflashmob']) {
    assert.equal(ids.includes(forbidden), false, `must not include ${forbidden}`);
  }
  assert.equal(personaRepoUrl(PUBLIC_PERSONAS[0]), 'https://github.com/openasocket/NeckBeard.git');
  assert.equal(isExpectedOriginUrl('https://github.com/openasocket/CipherPunk.git', { repo: 'CipherPunk' }), true);
  assert.equal(isExpectedOriginUrl('https://github.com/openasocket/TinFoil.git', { repo: 'TinFoil' }), true);
  assert.equal(isExpectedOriginUrl('git@github.com:openasocket/TinFoil.git', { repo: 'TinFoil' }), true);
  assert.equal(isExpectedOriginUrl('https://evil.example/openasocket/TinFoil.git', { repo: 'TinFoil' }), false);
});

test('parseCliArgs parses install-personas and install-all --with-personas flags and fails closed on unknown values', () => {
  const parsed = parseCliArgs([
    '--update',
    '--persona', 'NeckBeard,tinfoil',
    '--harness', 'claude,antigravity',
    '--antigravity-mode=agents',
    '--personas-only',
    '--dry-run',
    '--no-pull',
    '--json',
  ]);
  assert.equal(parsed.mode, 'install');
  assert.deepEqual(parsed.personas, ['neckbeard', 'tinfoil']);
  assert.deepEqual(parsed.harnesses, ['claude', 'antigravity']);
  assert.equal(parsed.antigravityMode, 'agents');
  assert.equal(parsed.includeFlashmob, false);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.autoPull, false);
  assert.equal(parsed.json, true);

  assert.equal(parseCliArgs(['--status']).mode, 'status');
  assert.throws(() => parsePersonaValues('not-a-persona'), /Unknown persona/);
  assert.throws(() => parseCliArgs(['--bogus-flag']), /Unknown option/);
  assert.throws(() => parseCliArgs(['--repos-dir']), /Missing value for --repos-dir/);

  const allOpts = parseInstallAllCliArgs(['--with-personas', '--persona', 'edgelord', '--dry-run']);
  assert.equal(allOpts.withPersonas, true);
  assert.deepEqual(allOpts.personas, ['edgelord']);
  assert.equal(allOpts.dryRun, true);
});

test('resolveSafeInstallerPath and installPersonas fail closed on path traversal and symlinks', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-personas-sec-'));
  try {
    const repoDir = path.join(tmpRoot, 'NeckBeard');
    fs.mkdirSync(path.join(repoDir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'scripts', 'install-all.js'), '// ok\n', 'utf8');

    assert.throws(
      () => resolveSafeInstallerPath(repoDir, { installerScript: '../escape.js' }),
      /path traversal/i
    );
    assert.throws(
      () => resolveSafeInstallerPath(repoDir, { installerScript: '/etc/passwd' }),
      /absolute paths forbidden/i
    );

    if (process.platform !== 'win32') {
      const realRepos = path.join(tmpRoot, 'real-repos');
      const linkRepos = path.join(tmpRoot, 'link-repos');
      fs.mkdirSync(realRepos, { recursive: true });
      fs.symlinkSync(realRepos, linkRepos);

      assert.throws(
        () => installPersonas({
          reposDir: linkRepos,
          siblingRoot: null,
          includeFlashmob: false,
          personas: ['neckbeard'],
          dryRun: true,
        }),
        /symlink/i
      );

      // Symlinked persona directory inside a real reposDir must fail closed (reported per persona)
      const outsideTarget = path.join(tmpRoot, 'outside');
      fs.mkdirSync(outsideTarget, { recursive: true });
      fs.symlinkSync(outsideTarget, path.join(realRepos, 'NeckBeard'));
      const rep = installPersonas({
        reposDir: realRepos,
        siblingRoot: null,
        includeFlashmob: false,
        personas: ['neckbeard'],
        dryRun: true,
      });
      assert.equal(rep.ok, false);
      assert.equal(rep.failed, 1);
      assert.match(rep.results[0].error, /symlink/i);
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('syncPersonaGitRepo guards branch, origin, dirty tree, and dry-run clone without network calls', () => {
  const persona = PUBLIC_PERSONAS[0];
  const dryClone = syncPersonaGitRepo(
    persona,
    { dir: '/tmp/nonexistent-neckbeard', exists: false },
    { gitBin: '/usr/bin/git', autoPull: true, dryRun: true, env: process.env, runner: () => { throw new Error('must not exec in dry-run'); } }
  );
  assert.equal(dryClone.ok, true);
  assert.match(dryClone.action, /would clone https:\/\/github\.com\/openasocket\/NeckBeard\.git/);

  const dirtyRun = syncPersonaGitRepo(
    persona,
    { dir: '/tmp/existing-neckbeard', exists: true },
    {
      gitBin: '/usr/bin/git',
      autoPull: true,
      dryRun: false,
      env: process.env,
      runner: (_bin, args) => {
        if (args.includes('rev-parse')) return { ok: true, stdout: 'main\n', stderr: '' };
        if (args.includes('get-url')) return { ok: true, stdout: 'https://github.com/openasocket/NeckBeard.git\n', stderr: '' };
        if (args.includes('--porcelain')) return { ok: true, stdout: ' M README.md\n', stderr: '' };
        throw new Error(`unexpected git call: ${args.join(' ')}`);
      },
    }
  );
  assert.equal(dirtyRun.ok, true);
  assert.match(dirtyRun.action, /dirty working tree/);

  let pulled = false;
  const cleanPull = syncPersonaGitRepo(
    persona,
    { dir: '/tmp/existing-neckbeard', exists: true },
    {
      gitBin: '/usr/bin/git',
      autoPull: true,
      dryRun: false,
      env: process.env,
      runner: (_bin, args) => {
        if (args.includes('rev-parse')) return { ok: true, stdout: 'main\n', stderr: '' };
        if (args.includes('get-url')) return { ok: true, stdout: 'https://github.com/openasocket/NeckBeard.git\n', stderr: '' };
        if (args.includes('--porcelain')) return { ok: true, stdout: '', stderr: '' };
        if (args.includes('pull')) {
          pulled = true;
          return { ok: true, stdout: 'Already up to date.\n', stderr: '' };
        }
        throw new Error(`unexpected git call: ${args.join(' ')}`);
      },
    }
  );
  assert.equal(cleanPull.ok, true);
  assert.equal(pulled, true);
});

test('installPersonas executes mock persona installers, forwards supported flags, respects dry-run safety, and reports status', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-personas-e2e-'));
  try {
    const fakeHome = path.join(tmpRoot, 'home');
    const reposDir = path.join(tmpRoot, 'repos');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(reposDir, { recursive: true });

    const nb = PUBLIC_PERSONAS.find((p) => p.id === 'neckbeard');
    const ph = PUBLIC_PERSONAS.find((p) => p.id === 'propellerhead');
    const tf = PUBLIC_PERSONAS.find((p) => p.id === 'tinfoil');

    const nbMock = writeMockPersonaRepo(reposDir, nb, { version: '0.3.17', supportDryRun: true, supportNoPull: true, supportAgMode: true });
    const phMock = writeMockPersonaRepo(reposDir, ph, { version: '0.1.10', supportDryRun: false, supportNoPull: false, supportAgMode: true });
    const tfMock = writeMockPersonaRepo(reposDir, tf, { version: '0.1.4', fail: true });

    // 1. Dry-run executes installers supporting --dry-run and safely skips executing those without --dry-run
    const dryReport = installPersonas({
      home: fakeHome,
      env: { ...process.env, HOME: fakeHome },
      reposDir,
      siblingRoot: null,
      includeFlashmob: false,
      personas: ['neckbeard', 'propellerhead'],
      harnesses: ['claude', 'antigravity'],
      antigravityMode: 'skills',
      autoPull: false,
      dryRun: true,
    });
    assert.equal(dryReport.ok, true);
    assert.equal(dryReport.succeeded, 2);
    assert.match(formatInstallReport(dryReport), /DRY RUN/);
    assert.equal(fs.existsSync(phMock.logFile), false, 'installer lacking --dry-run must NOT execute during dry-run');
    const nbDryInvocations = fs.readFileSync(nbMock.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(nbDryInvocations[0].argv, ['--harness', 'claude,antigravity', '--antigravity-mode=skills', '--no-pull', '--dry-run']);
    assert.equal(nbDryInvocations[0].agMode, 'skills');

    // 2. Real run isolates a failing persona without blocking others
    const realReport = installPersonas({
      home: fakeHome,
      env: { ...process.env, HOME: fakeHome },
      reposDir,
      siblingRoot: null,
      includeFlashmob: false,
      personas: ['propellerhead', 'tinfoil'],
      antigravityMode: 'agents',
      autoPull: false,
      dryRun: false,
    });
    assert.equal(realReport.ok, false);
    assert.equal(realReport.succeeded, 1);
    assert.equal(realReport.failed, 1);
    const phInvocations = fs.readFileSync(phMock.logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(phInvocations[0].argv, ['--antigravity-mode=agents']);
    assert.equal(phInvocations[0].agMode, 'agents');
    assert.ok(fs.existsSync(tfMock.logFile));

    // 3. Status report accurately reflects checked-out vs uncloned personas
    const status = getPersonasStatus({
      home: fakeHome,
      env: { ...process.env, HOME: fakeHome },
      reposDir,
      siblingRoot: null,
      personas: ['neckbeard', 'edgelord'],
    });
    assert.equal(status.checkedOutCount, 1);
    assert.equal(status.personas.find((p) => p.id === 'neckbeard').version, '0.3.17');
    assert.equal(status.personas.find((p) => p.id === 'edgelord').checkedOut, false);
    assert.match(formatStatusReport(status), /NeckBeard/);

    // 4. buildPersonaInstallerArgs rejects unsupported harness selection
    const badCap = buildPersonaInstallerArgs(
      { installerTargets: { schemaVersion: 1, flag: '--harness', format: 'csv', harnesses: ['claude'] } },
      detectInstallerFlags(path.join(nbMock.repoDir, 'scripts', 'install-all.js')),
      { selectedHarnesses: new Set(['codex']), antigravityMode: 'skills', dryRun: false }
    );
    assert.equal(badCap.ok, false);
    assert.match(badCap.error, /codex/);

    // 5. CLI integration: install-all.js --with-personas --dry-run --json
    const cliRes = spawnSync(
      process.execPath,
      [INSTALL_ALL_SCRIPT, '--with-personas', '--persona', 'neckbeard', '--repos-dir', reposDir, '--dry-run', '--no-pull', '--json'],
      { env: { ...process.env, HOME: fakeHome, PATH: path.dirname(process.execPath) }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(cliRes.status, 0, `stderr: ${cliRes.stderr}`);
    const payload = JSON.parse(cliRes.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.flashmob.pluginId, 'crew-flashmob');
    assert.equal(payload.results.length, 1);
    assert.equal(payload.results[0].id, 'neckbeard');

    // 6. CLI integration: install-personas.js --help exits 0
    const helpRes = spawnSync(process.execPath, [INSTALL_PERSONAS_SCRIPT, '--help'], { encoding: 'utf8', timeout: 5000 });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--persona/);
    assert.match(helpRes.stdout, /--founding-5/);
    assert.match(helpRes.stdout, /--interactive/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Founding 5, presets, custom composition, and interactive selection parsing work and fail closed', () => {
  assert.deepEqual([...FOUNDING_FIVE_IDS], ['neckbeard', 'rainmaker', 'edgelord', 'propellerhead', 'hipster']);
  assert.equal(PERSONA_PRESETS.all.length, 16);
  assert.equal(PERSONA_PRESETS.executive.length, 11);

  // --founding-5 alone and composed with extra personas
  assert.deepEqual(parseCliArgs(['--founding-5']).personas, [...FOUNDING_FIVE_IDS]);
  assert.deepEqual(parseCliArgs(['--founding5', '--persona', 'tinfoil,cipherpunk,pacemaker']).personas, [
    ...FOUNDING_FIVE_IDS,
    'tinfoil',
    'cipherpunk',
    'pacemaker',
  ]);
  assert.equal(parseCliArgs(['--all-personas']).personas.length, 16);
  assert.deepEqual(parseCliArgs(['--preset', 'ops']).personas, ['infrasmith', 'userchamp', 'redline']);
  assert.deepEqual(parsePersonaValues('founding-5,tinfoil,cipherpunk'), [...FOUNDING_FIVE_IDS, 'tinfoil', 'cipherpunk']);
  assert.throws(() => parsePresetValue('nope'), /Unknown preset/);

  // install-all.js --founding-5 & --preset imply --with-personas
  const allFounding = parseInstallAllCliArgs(['--founding-5']);
  assert.equal(allFounding.withPersonas, true);
  assert.deepEqual(allFounding.personas, [...FOUNDING_FIVE_IDS]);

  const allPreset = parseInstallAllCliArgs(['--preset=growth']);
  assert.equal(allPreset.withPersonas, true);
  assert.deepEqual(allPreset.personas, ['storyteller', 'cloutchaser', 'measureup', 'dealmaker']);

  // Interactive selection parser supports 1-based indices, slugs, and presets, and rejects out-of-range
  assert.deepEqual(parseInteractiveSelection('1, 3, 15, 16'), ['neckbeard', 'edgelord', 'tinfoil', 'cipherpunk']);
  assert.deepEqual(parseInteractiveSelection('founding-5, tinfoil, cipherpunk'), [...FOUNDING_FIVE_IDS, 'tinfoil', 'cipherpunk']);
  assert.throws(() => parseInteractiveSelection('0'), /out of range/);
  assert.throws(() => parseInteractiveSelection('99'), /out of range/);
  assert.throws(() => parseInteractiveSelection('   '), /No personas selected/);

  // Non-TTY --interactive fails closed cleanly without hanging
  const nonTty = spawnSync(process.execPath, [INSTALL_PERSONAS_SCRIPT, '--interactive', '--dry-run'], {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  assert.equal(nonTty.status, 1);
  assert.match(nonTty.stderr, /--interactive requires an interactive TTY/);

  // End-to-end --founding-5 dry-run through install-all.js against real sibling repos (or temp home)
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-f5-home-'));
  try {
    const f5Res = spawnSync(
      process.execPath,
      [INSTALL_ALL_SCRIPT, '--founding-5', '--dry-run', '--no-pull', '--json'],
      { env: { ...process.env, HOME: tmpHome, PATH: path.dirname(process.execPath) }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(f5Res.status, 0, `stderr: ${f5Res.stderr}`);
    const f5Payload = JSON.parse(f5Res.stdout);
    assert.equal(f5Payload.ok, true);
    assert.deepEqual(f5Payload.results.map((r) => r.id), [...FOUNDING_FIVE_IDS]);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});
