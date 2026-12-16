'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  RESOURCE_LIMITS_SCHEMA,
  MAX_RESOURCE_LIMITS_CLI_BYTES,
  SUPPORTED_HARNESSES,
  HARNESS_AGENT_CEILINGS,
  detectSystemResources,
  computeOptimalResourceLimits,
  buildResourceLimitEnv,
  resolveResourceLimitsConfigPath,
  readResourceLimitsConfig,
  saveResourceLimitsConfig,
  resetResourceLimitsConfig,
  resolveEffectiveResourceLimits,
  upsertTomlSectionIntKey,
  applyResourceLimitsToHarnesses,
  formatShellExports,
} = require('../lib/resource-limits');
const { buildChildEnv, runWaveWithCanary } = require('../lib/agent-runner');
const { runCli } = require('../bin/crew-flashmob');
const { parseCliArgs, syncAllHarnesses } = require('../scripts/install-all');

function makeTempDir(prefix = 'crew-res-limits-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeIsolatedEnv(tmpDir, extra = {}) {
  return {
    ...process.env,
    HOME: tmpDir,
    USERPROFILE: tmpDir,
    CREW_CONFIG_DIR: path.join(tmpDir, '.config', 'crew'),
    PATH: '',
    CREW_RESOURCE_LIMITS: undefined,
    CREW_RESOURCE_PROFILE: undefined,
    CREW_MAX_AGENTS: undefined,
    CREW_CARGO_BUILD_JOBS: undefined,
    CREW_GRAPH_JOBS: undefined,
    CARGO_BUILD_JOBS: undefined,
    RAYON_NUM_THREADS: undefined,
    RUST_TEST_THREADS: undefined,
    GOMAXPROCS: undefined,
    CMAKE_BUILD_PARALLEL_LEVEL: undefined,
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: undefined,
    ...extra,
  };
}

test('computeOptimalResourceLimits scales cleanly across constrained, standard, workstation, and heavy hardware', () => {
  const GiB = 1024 ** 3;
  const cases = [
    { name: '4c/8GiB laptop', cpus: 4, memGiB: 8, expectedTier: 'constrained' },
    { name: '8c/16GiB laptop', cpus: 8, memGiB: 16, expectedTier: 'standard' },
    { name: '12c/32GiB pro', cpus: 12, memGiB: 32, expectedTier: 'workstation' },
    { name: '18c/128GiB max', cpus: 18, memGiB: 128, expectedTier: 'heavy' },
    { name: '32c/128GiB workstation', cpus: 32, memGiB: 128, expectedTier: 'heavy' },
  ];

  let prevAgents = 0;
  for (const tc of cases) {
    const hw = detectSystemResources({ cpuCores: tc.cpus, totalMemBytes: tc.memGiB * GiB, platform: 'darwin', arch: 'arm64' });
    assert.equal(hw.tier, tc.expectedTier, tc.name);

    const cons = computeOptimalResourceLimits(hw, { profile: 'conservative' });
    const bal = computeOptimalResourceLimits(hw, { profile: 'balanced' });
    const agg = computeOptimalResourceLimits(hw, { profile: 'aggressive' });

    assert.equal(bal.schema, RESOURCE_LIMITS_SCHEMA);
    assert.ok(cons.agents.maxConcurrentAgents <= bal.agents.maxConcurrentAgents, `${tc.name}: conservative <= balanced`);
    assert.ok(bal.agents.maxConcurrentAgents <= agg.agents.maxConcurrentAgents, `${tc.name}: balanced <= aggressive`);
    assert.ok(bal.agents.maxConcurrentAgents >= prevAgents, `${tc.name}: monotonic agent scaling`);
    prevAgents = bal.agents.maxConcurrentAgents;

    // Verify all harnesses respect their native ceilings
    for (const h of SUPPORTED_HARNESSES) {
      assert.ok(bal.harnesses[h], `missing harness ${h}`);
      assert.ok(
        bal.harnesses[h].maxConcurrentAgents <= HARNESS_AGENT_CEILINGS[h],
        `${tc.name} ${h} exceeded native ceiling ${HARNESS_AGENT_CEILINGS[h]}`
      );
      assert.ok(bal.harnesses[h].maxConcurrentAgents >= 1);
    }

    // Verify all 8 toolchains produce finite positive limits
    assert.ok(bal.toolchains.rust.cargoBuildJobs >= 1 && bal.toolchains.rust.cargoBuildJobs <= bal.toolchains.rust.cargoSoloBuildJobs);
    assert.ok(bal.toolchains.rust.rayonNumThreads >= 1);
    assert.ok(bal.toolchains.rust.rustTestThreads >= 1 && bal.toolchains.rust.rustTestThreads <= 8);
    assert.ok(bal.toolchains.node.uvThreadpoolSize >= 4 && bal.toolchains.node.uvThreadpoolSize <= 16);
    assert.ok(bal.toolchains.go.goMaxProcs >= 1);
    assert.ok(bal.toolchains.cpp.cmakeBuildParallelLevel >= 1);
    assert.ok(bal.toolchains.python.ompNumThreads >= 1 && bal.toolchains.python.ompNumThreads <= 4);
    assert.ok(bal.toolchains.jvm.gradleMaxWorkers >= 1);
    assert.ok(bal.toolchains.dotnet.maxCpuCount >= 1);
    assert.ok(bal.toolchains.bazel.localCpuResources >= 1);
    assert.ok(bal.toolchains.graph.crewGraphJobs >= 1 && bal.toolchains.graph.crewGraphJobs <= bal.toolchains.graph.crewGraphSoloJobs);
  }

  // Spot-check 32c/128GiB machine: Claude stays capped at 8, Grok at 4, Codex/Crew scale to 12
  const big = computeOptimalResourceLimits({ cpuCores: 32, totalMemBytes: 128 * GiB }, { profile: 'balanced' });
  assert.equal(big.agents.maxConcurrentAgents, 12);
  assert.equal(big.harnesses.claude.maxConcurrentAgents, 8);
  assert.equal(big.harnesses.claude.claudeMaxConcurrentSubagents, 8);
  assert.equal(big.harnesses.grok.maxConcurrentAgents, 4);
  assert.equal(big.harnesses.codex.codexMaxThreads, 12);
  assert.equal(big.harnesses.crew.maxConcurrentAgents, 12);

  // Spot-check 18c/128GiB machine
  const mMax = computeOptimalResourceLimits({ cpuCores: 18, totalMemBytes: 128 * GiB }, { profile: 'balanced' });
  assert.equal(mMax.agents.maxConcurrentAgents, 8);
  assert.equal(mMax.harnesses.claude.maxConcurrentAgents, 8);
  assert.equal(mMax.toolchains.rust.cargoBuildJobs, 4);

  // Invalid profile rejects cleanly
  assert.throws(() => computeOptimalResourceLimits(null, { profile: 'ludicrous' }), /Invalid resource profile/);
});

test('persistence round-trips with 0o600 permissions, respects runtime env overrides, and rejects symlinks', () => {
  const tmp = makeTempDir();
  try {
    const env = makeIsolatedEnv(tmp);
    const { cfgPath } = resolveResourceLimitsConfigPath(env);

    // Default read when absent
    const empty = readResourceLimitsConfig(env);
    assert.equal(empty.exists, false);
    assert.equal(empty.enabled, true);
    assert.equal(empty.profile, 'balanced');

    // Save custom override
    const saved = saveResourceLimitsConfig(
      { profile: 'conservative', maxAgents: 5, cargoBuildJobs: 3 },
      env,
      { cpuCores: 16, totalMemBytes: 64 * 1024 ** 3 }
    );
    assert.equal(saved.config.profile, 'conservative');
    assert.equal(saved.limits.agents.maxConcurrentAgents, 5);
    assert.ok(fs.existsSync(cfgPath));
    if (process.platform !== 'win32') {
      const mode = fs.lstatSync(cfgPath).mode & 0o777;
      assert.equal(mode, 0o600, 'resource-limits.json must be mode 0600');
    }

    const loaded = readResourceLimitsConfig(env);
    assert.equal(loaded.exists, true);
    assert.equal(loaded.profile, 'conservative');
    assert.equal(loaded.overrides.maxAgents, 5);
    assert.equal(loaded.overrides.cargoBuildJobs, 3);

    // Runtime env overrides take precedence without mutating disk
    const withEnv = resolveEffectiveResourceLimits({
      env: { ...env, CREW_MAX_AGENTS: '6', CREW_CARGO_BUILD_JOBS: '2', CREW_GRAPH_JOBS: '3' },
      hardware: { cpuCores: 16, totalMemBytes: 64 * 1024 ** 3 },
    });
    assert.equal(withEnv.agents.maxConcurrentAgents, 6);
    assert.equal(withEnv.toolchains.rust.cargoBuildJobs, 2);
    assert.equal(withEnv.toolchains.graph.crewGraphJobs, 3);
    assert.equal(withEnv.env.CREW_GRAPH_JOBS, '3');

    // Kill-switch env CREW_RESOURCE_LIMITS=0 disables auto-tuning
    const disabled = resolveEffectiveResourceLimits({
      env: { ...env, CREW_RESOURCE_LIMITS: '0' },
    });
    assert.equal(disabled.enabled, false);

    // Reset removes file
    const resetRes = resetResourceLimitsConfig(env);
    assert.equal(resetRes.removed, true);
    assert.equal(fs.existsSync(cfgPath), false);

    // Red-team: symlink at resource-limits.json fails closed
    const decoy = path.join(tmp, 'decoy.json');
    fs.writeFileSync(decoy, '{}');
    fs.symlinkSync(decoy, cfgPath);
    assert.throws(() => saveResourceLimitsConfig({ profile: 'balanced' }, env), /symlink/i);
    fs.unlinkSync(cfgPath);

    // Red-team: symlink at resource-limits.json.lock fails closed
    fs.symlinkSync(decoy, `${cfgPath}.lock`);
    assert.throws(() => saveResourceLimitsConfig({ profile: 'balanced' }, env), /symlink/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('upsertTomlSectionIntKey preserves comments and other sections without clobbering unless force=true', () => {
  const sample = [
    '# Codex config',
    'model = "gpt-5.4"',
    '',
    '[features]',
    'multi_agent_v2 = true',
    '',
    '[projects."/tmp/demo"]',
    'trust_level = "trusted"',
    '',
  ].join('\n');

  // Adds missing [agents] section at end
  const added = upsertTomlSectionIntKey(sample, 'agents', 'max_threads', 8);
  assert.equal(added.changed, true);
  assert.match(added.content, /\[features\]\nmulti_agent_v2 = true/);
  assert.match(added.content, /\[agents\]\nmax_threads = 8\n$/);

  // Idempotent when same value
  const same = upsertTomlSectionIntKey(added.content, 'agents', 'max_threads', 8);
  assert.equal(same.changed, false);
  assert.equal(same.preservedExisting, false);

  // Preserves existing custom value unless force=true
  const preserved = upsertTomlSectionIntKey(added.content, 'agents', 'max_threads', 12, { force: false });
  assert.equal(preserved.changed, false);
  assert.equal(preserved.preservedExisting, true);
  assert.match(preserved.content, /max_threads = 8/);

  // Force updates in place
  const forced = upsertTomlSectionIntKey(added.content, 'agents', 'max_threads', 12, { force: true });
  assert.equal(forced.changed, true);
  assert.match(forced.content, /max_threads = 12/);
});

test('applyResourceLimitsToHarnesses safely updates Claude, Codex, and opt-in Cargo configs with symlink protection', () => {
  const tmp = makeTempDir();
  try {
    const env = makeIsolatedEnv(tmp);
    const claudeDir = path.join(tmp, '.claude');
    const codexDir = path.join(tmp, '.codex');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const claudeSettingsPath = path.join(claudeDir, 'settings.json');
    fs.writeFileSync(
      claudeSettingsPath,
      JSON.stringify({
        permissions: { allow: ['Bash(npm test)'] },
        env: {
          MY_CUSTOM_FLAG: 'keep-me',
          CARGO_BUILD_JOBS: '2',
        },
      }, null, 2)
    );
    const codexConfigPath = path.join(codexDir, 'config.toml');
    fs.writeFileSync(codexConfigPath, '[features]\nmulti_agent_v2 = true\n');

    const hw = { cpuCores: 18, totalMemBytes: 128 * 1024 ** 3 };

    // Dry-run makes zero modifications
    const dry = applyResourceLimitsToHarnesses({
      env,
      dryRun: true,
      harnesses: ['claude', 'codex'],
      includeCargo: true,
      hardware: hw,
    });
    assert.equal(dry.dryRun, true);
    assert.equal(fs.existsSync(path.join(tmp, '.cargo', 'config.toml')), false);
    assert.equal(JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8')).env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, undefined);

    // Live apply without force preserves user-set CARGO_BUILD_JOBS=2 & MY_CUSTOM_FLAG
    const applied = applyResourceLimitsToHarnesses({
      env,
      harnesses: ['claude', 'codex'],
      includeCargo: true,
      hardware: hw,
    });
    assert.equal(applied.ok, true);
    const claudeAfter = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
    assert.deepEqual(claudeAfter.permissions, { allow: ['Bash(npm test)'] });
    assert.equal(claudeAfter.env.MY_CUSTOM_FLAG, 'keep-me');
    assert.equal(claudeAfter.env.CARGO_BUILD_JOBS, '2', 'must preserve existing user CARGO_BUILD_JOBS without --force');
    assert.equal(claudeAfter.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, '8');
    assert.equal(claudeAfter.env.RAYON_NUM_THREADS, '4');
    assert.equal(claudeAfter.env.NODE_OPTIONS, undefined, 'must never inject NODE_OPTIONS by default');

    const codexAfter = fs.readFileSync(codexConfigPath, 'utf8');
    assert.match(codexAfter, /\[features\]\nmulti_agent_v2 = true/);
    assert.match(codexAfter, /\[agents\]\nmax_concurrent_threads_per_session = 8/);
    assert.doesNotMatch(codexAfter, /\bmax_threads\s*=/);
    const codexAction = applied.actions.find((a) => a.target === 'codex');
    assert.equal(codexAction.verifiedEffectiveThreads, 8);

    // Preserves explicit user canonical setting without force, and migrates legacy/mixed cleanly with force + CODEX_HOME
    const customCodexHome = path.join(tmp, 'custom-codex-home');
    fs.mkdirSync(customCodexHome, { recursive: true });
    const customCodexCfg = path.join(customCodexHome, 'config.toml');
    fs.writeFileSync(customCodexCfg, '[agents]\nmax_threads = 6\n', 'utf8');
    const customEnv = { ...env, CODEX_HOME: customCodexHome };
    const preserveLegacy = applyResourceLimitsToHarnesses({
      env: customEnv,
      harnesses: ['codex'],
      hardware: hw,
    });
    assert.equal(preserveLegacy.actions.find((a) => a.target === 'codex').status, 'preserved_existing');
    assert.match(fs.readFileSync(customCodexCfg, 'utf8'), /max_threads = 6/);
    assert.doesNotMatch(fs.readFileSync(customCodexCfg, 'utf8'), /max_concurrent_threads_per_session/);

    const forceMigrated = applyResourceLimitsToHarnesses({
      env: customEnv,
      harnesses: ['codex'],
      force: true,
      hardware: hw,
    });
    const migratedText = fs.readFileSync(customCodexCfg, 'utf8');
    assert.match(migratedText, /max_concurrent_threads_per_session = 8/);
    assert.doesNotMatch(migratedText, /\bmax_threads\s*=/);
    assert.equal(forceMigrated.actions.find((a) => a.target === 'codex').verifiedEffectiveThreads, 8);

    const cargoAfter = fs.readFileSync(path.join(tmp, '.cargo', 'config.toml'), 'utf8');
    assert.match(cargoAfter, /\[build\]\njobs = 4/);

    // Force apply updates user-set CARGO_BUILD_JOBS in Claude settings
    applyResourceLimitsToHarnesses({
      env,
      harnesses: ['claude'],
      force: true,
      hardware: hw,
    });
    const claudeForced = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
    assert.equal(claudeForced.env.CARGO_BUILD_JOBS, '4');
    assert.equal(claudeForced.env.MY_CUSTOM_FLAG, 'keep-me');

    // Red-team: symlink at ~/.claude/settings.json fails closed
    const decoy = path.join(tmp, 'evil.json');
    fs.writeFileSync(decoy, '{}');
    fs.unlinkSync(claudeSettingsPath);
    fs.symlinkSync(decoy, claudeSettingsPath);
    assert.throws(
      () => applyResourceLimitsToHarnesses({ env, harnesses: ['claude'], hardware: hw }),
      /symlink/i
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('agent-runner buildChildEnv and runWaveWithCanary integrate hardware-tuned limits safely', async () => {
  const tmp = makeTempDir();
  try {
    const env = makeIsolatedEnv(tmp, { CARGO_BUILD_JOBS: '3' });

    // buildChildEnv injects toolchain limits without clobbering user CARGO_BUILD_JOBS or adding NODE_OPTIONS
    const childEnv = buildChildEnv(env, null, 'claude');
    assert.equal(childEnv.CARGO_BUILD_JOBS, '3', 'must preserve user CARGO_BUILD_JOBS');
    assert.ok(/^\d+$/.test(childEnv.RAYON_NUM_THREADS), 'should inject RAYON_NUM_THREADS');
    assert.ok(/^\d+$/.test(childEnv.CREW_GRAPH_JOBS), 'should inject CREW_GRAPH_JOBS for concurrent swarms');
    assert.ok(/^\d+$/.test(childEnv.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS), 'should inject Claude subagent cap');
    assert.equal(childEnv.NODE_OPTIONS, undefined, 'must never re-inject stripped NODE_OPTIONS');

    // CREW_RESOURCE_LIMITS=0 disables auto-injection
    const disabledEnv = buildChildEnv({ ...env, CARGO_BUILD_JOBS: undefined, CREW_RESOURCE_LIMITS: '0' }, null, 'claude');
    assert.equal(disabledEnv.RAYON_NUM_THREADS, undefined);
    assert.equal(disabledEnv.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, undefined);

    // runWaveWithCanary defaults concurrency from hardware-aware limits (honoring CREW_MAX_AGENTS)
    let active = 0;
    let peak = 0;
    const workers = Array.from({ length: 6 }, (_, i) => ({ handle: `w-${i}` }));
    const res = await runWaveWithCanary({
      workers,
      harness: 'codex',
      noCanary: true,
      env: makeIsolatedEnv(tmp, { CREW_MAX_AGENTS: '2' }),
      runWorker: async () => {
        active += 1;
        if (active > peak) peak = active;
        await new Promise((r) => setTimeout(r, 15));
        active -= 1;
        return { exitCode: 0 };
      },
    });
    assert.equal(res.aborted, false);
    assert.equal(res.results.length, 6);
    assert.equal(peak, 2, 'default concurrency must honor CREW_MAX_AGENTS=2 when concurrency is omitted');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI `crew-flashmob limits` show/tune/apply/env/reset enforce 8 KiB JSON cap and shell formats', () => {
  const tmp = makeTempDir();
  try {
    const env = makeIsolatedEnv(tmp);

    // show with simulated hardware
    const showRes = runCli(['limits', 'show', '--cpus', '8', '--mem-gb', '16', '--json'], { env });
    assert.equal(showRes.ok, true);
    assert.ok(Buffer.byteLength(showRes.stdout, 'utf8') <= MAX_RESOURCE_LIMITS_CLI_BYTES);
    const showData = JSON.parse(showRes.stdout);
    assert.equal(showData.hardware.tier, 'standard');
    assert.equal(showData.hardware.effectiveCpuCores, 8);

    // tune persists config
    const tuneRes = runCli(['limits', 'tune', '--profile', 'aggressive', '--max-agents', '6', '--cargo-jobs', '3', '--json'], { env });
    assert.equal(tuneRes.ok, true);
    assert.ok(Buffer.byteLength(tuneRes.stdout, 'utf8') <= MAX_RESOURCE_LIMITS_CLI_BYTES);
    const tuneData = JSON.parse(tuneRes.stdout);
    assert.equal(tuneData.profile, 'aggressive');
    assert.equal(tuneData.agents.maxConcurrentAgents, 6);
    assert.equal(tuneData.toolchains.rust.cargoBuildJobs, 3);

    // env formats posix, fish, and powershell
    const posixOut = runCli(['limits', 'env', '--harness', 'claude', '--shell', 'posix'], { env });
    assert.match(posixOut.stdout, /export CARGO_BUILD_JOBS='3'/);
    assert.match(posixOut.stdout, /export CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS='6'/);

    const fishOut = runCli(['limits', 'env', '--harness', 'codex', '--shell', 'fish'], { env });
    assert.match(fishOut.stdout, /set -gx CARGO_BUILD_JOBS '3'/);

    const psOut = runCli(['limits', 'env', '--harness', 'codex', '--shell', 'powershell'], { env });
    assert.match(psOut.stdout, /\$env:CARGO_BUILD_JOBS = '3'/);

    // apply dry-run
    const applyDry = runCli(['limits', 'apply', '--dry-run', '--cargo', '--json'], { env });
    assert.equal(applyDry.ok, true);
    assert.ok(Buffer.byteLength(applyDry.stdout, 'utf8') <= MAX_RESOURCE_LIMITS_CLI_BYTES);
    assert.equal(JSON.parse(applyDry.stdout).dryRun, true);

    // reset
    const resetOut = runCli(['limits', 'reset', '--json'], { env });
    assert.equal(resetOut.ok, true);
    assert.equal(JSON.parse(resetOut.stdout).removed, true);

    // formatShellExports strips shell metacharacters
    const safeExports = formatShellExports(
      buildResourceLimitEnv(computeOptimalResourceLimits({ cpuCores: 8, totalMemBytes: 16 * 1024 ** 3 }))
        ? computeOptimalResourceLimits({ cpuCores: 8, totalMemBytes: 16 * 1024 ** 3 })
        : null
    );
    assert.ok(!/[`"$\\]/.test(safeExports));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-all seeds portable resource-limits.json, preserves existing config, and supports --apply-limits', () => {
  const tmp = makeTempDir();
  try {
    const env = makeIsolatedEnv(tmp);
    const claudeDir = path.join(tmp, '.claude');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ env: {} }, null, 2));

    // CLI arg parsing
    const parsed = parseCliArgs(['--apply-limits', '--resource-profile=conservative', '--dry-run']);
    assert.equal(parsed.applyLimits, true);
    assert.equal(parsed.resourceProfile, 'conservative');
    assert.equal(parsed.dryRun, true);

    // Dry-run does not create resource-limits.json
    const { cfgPath } = resolveResourceLimitsConfigPath(env);
    const dryReport = syncAllHarnesses({
      env,
      dryRun: true,
      autoPull: false,
      linkBin: false,
      skipDashboard: true,
      harnesses: ['claude'],
    });
    assert.equal(fs.existsSync(cfgPath), false);
    assert.match(dryReport.resourceLimits.action, /would seed/);

    // First install seeds resource-limits.json
    const firstReport = syncAllHarnesses({
      env,
      dryRun: false,
      autoPull: false,
      linkBin: false,
      skipDashboard: true,
      harnesses: ['claude'],
    });
    assert.equal(fs.existsSync(cfgPath), true);
    assert.match(firstReport.resourceLimits.action, /seeded/);

    // Re-install preserves existing user config
    saveResourceLimitsConfig({ profile: 'conservative', maxAgents: 3 }, env);
    const secondReport = syncAllHarnesses({
      env,
      dryRun: false,
      autoPull: false,
      linkBin: false,
      skipDashboard: true,
      harnesses: ['claude'],
    });
    assert.match(secondReport.resourceLimits.action, /preserved existing/);
    assert.equal(readResourceLimitsConfig(env).overrides.maxAgents, 3);

    // --apply-limits writes Claude env block
    const appliedReport = syncAllHarnesses({
      env,
      dryRun: false,
      autoPull: false,
      linkBin: false,
      skipDashboard: true,
      applyLimits: true,
      harnesses: ['claude'],
    });
    assert.match(appliedReport.resourceLimits.action, /applied/);
    const settingsAfter = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf8'));
    assert.equal(settingsAfter.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, '3');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
