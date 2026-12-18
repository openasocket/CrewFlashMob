'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const {
  MIN_CREW_GRAPH_VERSION,
  TOOL_VERSIONS_SCHEMA,
  parseCrewGraphVersion,
  compareSemver,
  getCrewGraphVersion,
  readToolVersionsCache,
  writeToolVersionsCache,
  verifySha256SumsText,
  checkLatestCrewGraphRelease,
  upgradeCrewGraphBinary,
  getGraphOwnershipStatus,
  ensureRepoGraph,
} = require('../lib/graph-owner');
const {
  LEGACY_GRAPH_NAV_START,
  LEGACY_GRAPH_NAV_END,
  MAX_DOCTOR_OUTPUT_BYTES,
  runDoctor,
  syncClaudeStandbyDiscoveryBridge,
} = require('../lib/crew-infra');
const { runStage0Index } = require('../lib/funnel-audit');
const { buildContextPack } = require('../lib/context-pack');
const { runPreReviewGate } = require('../lib/pre-review-gate');
const { auditBoard } = require('../lib/board-audit');
const { buildInstallPlan, executeInstallPlan, parseCliArgs } = require('../scripts/install-tools');
const { runCli } = require('../bin/crew-flashmob');

function makeTempDir(prefix = 'cfm-graph-ver-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeCrewGraphBin(binDir, versionStr, { writeGraphOnBuild = true } = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const binPath = path.join(binDir, 'crew-graph');
  const script = [
    '#!/usr/bin/env node',
    'const fs = require("fs");',
    'const path = require("path");',
    'const args = process.argv.slice(2);',
    `if (args.includes("--version")) { console.log("crew-graph ${versionStr}"); process.exit(0); }`,
    'if (args[0] === "build") {',
    '  const rootIdx = args.indexOf("--root");',
    '  const root = rootIdx >= 0 ? args[rootIdx + 1] : process.cwd();',
    writeGraphOnBuild
      ? `  fs.mkdirSync(path.join(root, ".crew"), { recursive: true });
  fs.writeFileSync(path.join(root, ".crew", "graph.json"), JSON.stringify({
    schema: "crew.code-graph.v1",
    owner: "crew-flashmob",
    crewGraphVersion: "${versionStr}",
    nodes: [{ id: "src/app.js", file: "src/app.js" }],
    edges: [],
    stats: { nodeCount: 1, edgeCount: 0 }
  }), "utf8");`
      : '  process.stderr.write("forced build failure"); process.exit(1);',
    '  console.log(JSON.stringify({ ok: true, nodeCount: 1, edgeCount: 0 }));',
    '  process.exit(0);',
    '}',
    'process.exit(0);',
  ].join('\n');
  fs.writeFileSync(binPath, script, { mode: 0o755 });
  return binPath;
}

test('parseCrewGraphVersion and compareSemver handle normal, prefixed, prerelease, and malformed inputs linearly', () => {
  assert.equal(parseCrewGraphVersion('crew-graph 0.4.0\n'), '0.4.0');
  assert.equal(parseCrewGraphVersion('v0.3.2-rc.1'), '0.3.2-rc.1');
  assert.equal(parseCrewGraphVersion('not-a-version'), null);
  assert.equal(parseCrewGraphVersion('a'.repeat(4000)), null);

  assert.equal(compareSemver('0.3.0', '0.4.0'), -1);
  assert.equal(compareSemver('0.4.0', '0.4.0'), 0);
  assert.equal(compareSemver('0.4.1', '0.4.0'), 1);
  assert.equal(compareSemver('0.4.0-rc.1', '0.4.0'), -1);
  assert.equal(compareSemver('0.4.0', '0.4.0-rc.1'), 1);
  assert.equal(compareSemver('bad', '0.4.0'), null);
});

test('getGraphOwnershipStatus detects outdated crew-graph binary and stale .crew/graph.json generatorVersion offline', () => {
  const tmp = makeTempDir();
  try {
    const binDir = path.join(tmp, 'bin');
    const cfgDir = path.join(tmp, 'cfg');
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repoDir, '.crew'), { recursive: true });
    makeFakeCrewGraphBin(binDir, '0.3.0');
    const env = { ...process.env, HOME: tmp, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`, CREW_CONFIG_DIR: cfgDir };

    // Outdated binary (< MIN_CREW_GRAPH_VERSION 0.4.0)
    const stOld = getGraphOwnershipStatus({ cwd: repoDir, env, crewConfigDir: cfgDir });
    assert.equal(stOld.binary.available, true);
    assert.equal(stOld.binary.version, '0.3.0');
    assert.equal(stOld.binary.minRecommendedVersion, MIN_CREW_GRAPH_VERSION);
    assert.equal(stOld.binary.belowMinimum, true);
    assert.equal(stOld.binary.outdated, true);

    // Upgrade mock binary to 0.4.0 while repo graph was built by 0.3.0 -> staleGeneratorVersion
    makeFakeCrewGraphBin(binDir, '0.4.0');
    fs.writeFileSync(
      path.join(repoDir, '.crew', 'graph.json'),
      JSON.stringify({ schema: 'crew.code-graph.v1', owner: 'crew-flashmob', crewGraphVersion: '0.3.0', nodes: [], edges: [] }),
      'utf8'
    );
    const stNew = getGraphOwnershipStatus({ cwd: repoDir, env, crewConfigDir: cfgDir });
    assert.equal(stNew.binary.version, '0.4.0');
    assert.equal(stNew.binary.outdated, false);
    assert.equal(stNew.repoGraph.generatorVersion, '0.3.0');
    assert.equal(stNew.repoGraph.staleGeneratorVersion, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('checkLatestCrewGraphRelease caches 24h in tool-versions.json and hard-blocks in enclave mode', async () => {
  const tmp = makeTempDir();
  try {
    const cfgDir = path.join(tmp, 'cfg');
    const env = { ...process.env, HOME: tmp, CREW_CONFIG_DIR: cfgDir };

    // Enclave blocks network fetch when cache is absent
    const encRes = await checkLatestCrewGraphRelease({
      env: { ...env, CREW_ENCLAVE: '1' },
      crewConfigDir: cfgDir,
      fetchJsonFn: async () => { throw new Error('network should not be called in enclave'); },
    });
    assert.equal(encRes.ok, false);
    assert.equal(encRes.enclaveBlocked, true);

    // Non-enclave fetch writes crew.tool-versions.v1 cache
    let calls = 0;
    const nowMs = Date.UTC(2026, 11, 18, 12, 0, 0);
    const first = await checkLatestCrewGraphRelease({
      env,
      crewConfigDir: cfgDir,
      nowMs,
      fetchJsonFn: async () => {
        calls += 1;
        return { tag_name: 'v0.5.0' };
      },
    });
    assert.equal(first.ok, true);
    assert.equal(first.latestVersion, '0.5.0');
    assert.equal(first.fromCache, false);
    assert.equal(calls, 1);

    const cache = readToolVersionsCache({ env, crewConfigDir: cfgDir });
    assert.equal(cache.schema, TOOL_VERSIONS_SCHEMA);
    assert.equal(cache.tools['crew-graph'].latestVersion, '0.5.0');

    // Within 24h TTL: zero network calls
    const second = await checkLatestCrewGraphRelease({
      env,
      crewConfigDir: cfgDir,
      nowMs: nowMs + 60 * 60 * 1000,
      fetchJsonFn: async () => { throw new Error('should hit 24h cache'); },
    });
    assert.equal(second.ok, true);
    assert.equal(second.fromCache, true);
    assert.equal(second.latestVersion, '0.5.0');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('verifySha256SumsText and upgradeCrewGraphBinary verify SHA-256, swap binary atomically, and reject tampering', async () => {
  const tmp = makeTempDir();
  try {
    const binDir = path.join(tmp, 'bin');
    const cfgDir = path.join(tmp, 'cfg');
    makeFakeCrewGraphBin(binDir, '0.3.0');
    const env = { ...process.env, HOME: tmp, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`, CREW_CONFIG_DIR: cfgDir };

    // Build a real .tar.gz containing an upgraded 0.4.2 mock crew-graph binary
    const stageDir = path.join(tmp, 'tar-stage');
    makeFakeCrewGraphBin(stageDir, '0.4.2');
    const assetName = 'crew-graph-aarch64-apple-darwin.tar.gz';
    const archivePath = path.join(tmp, assetName);
    execFileSync('tar', ['-czf', archivePath, '-C', stageDir, 'crew-graph']);
    const archiveBuf = fs.readFileSync(archivePath);
    const shaHex = crypto.createHash('sha256').update(archiveBuf).digest('hex');
    const sumsText = `${shaHex}  ${assetName}\n`;

    assert.equal(verifySha256SumsText(sumsText, assetName, archiveBuf).ok, true);
    assert.equal(verifySha256SumsText(sumsText, assetName, Buffer.from('tampered')).ok, false);

    // Enclave hard-block
    const blocked = await upgradeCrewGraphBinary({ env, crewConfigDir: cfgDir, enclave: true });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.action, 'blocked-enclave');

    // Check-only mode
    const chk = await upgradeCrewGraphBinary({
      env,
      crewConfigDir: cfgDir,
      platform: 'darwin',
      arch: 'arm64',
      checkOnly: true,
      fetchJsonFn: async () => ({ tag_name: 'v0.4.2' }),
    });
    assert.equal(chk.ok, true);
    assert.equal(chk.action, 'update-available');
    assert.equal(chk.installedVersion, '0.3.0');
    assert.equal(chk.latestVersion, '0.4.2');

    // Real SHA-256-verified upgrade swaps the binary in place
    const upg = await upgradeCrewGraphBinary({
      env,
      crewConfigDir: cfgDir,
      platform: 'darwin',
      arch: 'arm64',
      fetchJsonFn: async () => ({ tag_name: 'v0.4.2' }),
      downloadFn: async (url) => (url.endsWith('SHA256SUMS.txt') ? Buffer.from(sumsText, 'utf8') : archiveBuf),
    });
    assert.equal(upg.ok, true);
    assert.equal(upg.action, 'upgraded');
    assert.equal(upg.method, 'prebuilt-sha256');
    assert.equal(upg.previousVersion, '0.3.0');
    assert.equal(upg.installedVersion, '0.4.2');
    assert.equal(getCrewGraphVersion(path.join(binDir, 'crew-graph'), { env }), '0.4.2');

    // Re-running upgrade now short-circuits as up-to-date
    const upToDate = await upgradeCrewGraphBinary({
      env,
      crewConfigDir: cfgDir,
      platform: 'darwin',
      arch: 'arm64',
      fetchJsonFn: async () => ({ tag_name: 'v0.4.2' }),
    });
    assert.equal(upToDate.ok, true);
    assert.equal(upToDate.action, 'up-to-date');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ensureRepoGraph auto-bootstraps missing/stale graphs and emits GRAPH-ABSENT when disabled or missing', () => {
  const tmp = makeTempDir();
  try {
    const binDir = path.join(tmp, 'bin');
    const cfgDir = path.join(tmp, 'cfg');
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'app.js'), 'export const x = 1;\n', 'utf8');
    const env = { ...process.env, HOME: tmp, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`, CREW_CONFIG_DIR: cfgDir };

    // Disabled mode emits explicit GRAPH-ABSENT
    const dis = ensureRepoGraph({ cwd: repoDir, env: { ...env, CREW_GRAPH_NAVIGATION_MODE: 'disabled' } });
    assert.equal(dis.available, false);
    assert.equal(dis.graphStatus, 'absent');
    assert.match(dis.warning, /GRAPH-ABSENT:/);

    // Binary present -> auto-bootstraps .crew/graph.json
    makeFakeCrewGraphBin(binDir, '0.4.0');
    const boot = ensureRepoGraph({ cwd: repoDir, env, crewConfigDir: cfgDir });
    assert.equal(boot.available, true);
    assert.equal(boot.graphStatus, 'present');
    assert.equal(boot.rebuilt, true);
    assert.equal(fs.existsSync(path.join(repoDir, '.crew', 'graph.json')), true);

    // Second call is a fast no-op (rebuilt: false)
    const noop = ensureRepoGraph({ cwd: repoDir, env, crewConfigDir: cfgDir });
    assert.equal(noop.available, true);
    assert.equal(noop.rebuilt, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('funnel-audit detects UNOWNED_REACHABLE_FILES outside scoped targets and emits GRAPH-ABSENT when unavailable', () => {
  const tmp = makeTempDir();
  try {
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'openbsd-compat'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.crew'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'sshd.c'), '#include "../openbsd-compat/bsd-snprintf.c"\nint main(){return 0;}\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'openbsd-compat', 'bsd-snprintf.c'), 'int bsd_snprintf(){return 0;}\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, '.crew', 'graph.json'),
      JSON.stringify({
        schema: 'crew.code-graph.v1',
        owner: 'crew-flashmob',
        crewGraphVersion: '0.4.0',
        nodes: [
          { id: 'src/sshd.c', file: 'src/sshd.c' },
          { id: 'openbsd-compat/bsd-snprintf.c', file: 'openbsd-compat/bsd-snprintf.c' },
        ],
        edges: [{ from: 'src/sshd.c', to: 'openbsd-compat/bsd-snprintf.c' }],
      }),
      'utf8'
    );

    const stage0 = runStage0Index(repoDir, { target: ['src'], noGraphBuild: true });
    assert.equal(stage0.graphStatus, 'present');
    assert.equal(stage0.graphWarning, undefined);
    assert.ok(stage0.unownedReachable, 'expected unownedReachable to flag openbsd-compat/');
    assert.equal(stage0.unownedReachable.count, 1);
    assert.equal(stage0.unownedReachable.topDirs[0].dir, 'openbsd-compat');
    assert.match(stage0.unownedReachable.warning, /UNOWNED_REACHABLE_FILES:/);

    // Without graph + noGraphBuild -> explicit GRAPH-ABSENT
    fs.unlinkSync(path.join(repoDir, '.crew', 'graph.json'));
    const stage0Absent = runStage0Index(repoDir, { target: ['src'], noGraphBuild: true });
    assert.equal(stage0Absent.graphStatus, 'absent');
    assert.match(stage0Absent.graphWarning, /GRAPH-ABSENT:/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('context-pack, pre-review-gate --require-graph, and board-audit surface GRAPH-ABSENT without bloating clean runs', () => {
  const tmp = makeTempDir();
  try {
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'index.js'), 'export const ok = true;\n', 'utf8');
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
    execFileSync('git', ['add', '.'], { cwd: repoDir });
    execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repoDir });
    fs.writeFileSync(path.join(repoDir, 'src', 'index.js'), 'export const ok = 2;\n', 'utf8');

    // Context pack without graph -> explicit GRAPH-ABSENT
    const packAbsent = buildContextPack({ cwd: repoDir, files: ['src/index.js'] });
    assert.equal(packAbsent.graphStatus, 'absent');
    assert.match(packAbsent.graphWarning, /GRAPH-ABSENT:/);

    // Pre-review gate with --require-graph fails closed when .crew/graph.json is absent
    const gateFail = runPreReviewGate({ cwd: repoDir, requireGraph: true });
    assert.equal(gateFail.passed, false);
    assert.equal(gateFail.checks.graphPresence, 'failed');
    assert.equal(gateFail.graphStatus, 'absent');
    assert.match(gateFail.graphWarning, /GRAPH-ABSENT:/);

    // Create .crew/graph.json -> context pack has zero graphWarning, gate passes graphPresence
    fs.mkdirSync(path.join(repoDir, '.crew'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, '.crew', 'graph.json'),
      JSON.stringify({ schema: 'crew.code-graph.v1', nodes: [{ id: 'src/index.js', file: 'src/index.js' }], edges: [] }),
      'utf8'
    );
    const packOk = buildContextPack({ cwd: repoDir, files: ['src/index.js'] });
    assert.equal(packOk.graphStatus, 'present');
    assert.equal(packOk.graphWarning, undefined);

    const gatePass = runPreReviewGate({ cwd: repoDir, requireGraph: true });
    assert.equal(gatePass.checks.graphPresence, 'passed');

    // Board audit detects GRAPH-ABSENT lines when present and omits graphAlerts when clean
    const boardWithAlert = [
      '<!-- crew-board:v1 flashmob=sec-audit -->',
      '<!-- post 1 from=coordinator to=all -->',
      'Roster: @edgelord audit @monitor monitor',
      '<!-- /post -->',
      '<!-- post 2 from=edgelord to=coordinator -->',
      'GRAPH-ABSENT: no reachability/sink analysis (reason=binary-missing)',
      '<!-- /post -->',
      '<!-- /crew-board -->',
    ].join('\n');
    const auditWith = auditBoard({ boardText: boardWithAlert });
    assert.equal(auditWith.graphAlerts.length, 1);
    assert.equal(auditWith.graphAlerts[0].handle, 'edgelord');

    const boardClean = boardWithAlert.replace('GRAPH-ABSENT: no reachability/sink analysis (reason=binary-missing)', 'All checks green.');
    const auditClean = auditBoard({ boardText: boardClean });
    assert.equal(auditClean.graphAlerts, undefined);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('syncClaudeStandbyDiscoveryBridge prunes legacy crew-graph-nav block and doctor warns on stale block + outdated crew-graph', () => {
  const tmp = makeTempDir();
  try {
    const claudeDir = path.join(tmp, '.claude');
    const binDir = path.join(tmp, 'bin');
    const cfgDir = path.join(tmp, 'cfg');
    fs.mkdirSync(claudeDir, { recursive: true });
    makeFakeCrewGraphBin(binDir, '0.3.0');

    const legacyClaudeMd = [
      '# My Custom Rules',
      'Keep this note.',
      '',
      LEGACY_GRAPH_NAV_START,
      '# Codebase graph navigation (standalone lazy-load)',
      'test -f rustygraphify-out/graph.json otherwise use ordinary search/reads.',
      LEGACY_GRAPH_NAV_END,
      '',
    ].join('\n');
    fs.writeFileSync(path.join(claudeDir, 'CLAUDE.md'), legacyClaudeMd, 'utf8');

    const env = {
      ...process.env,
      HOME: tmp,
      CLAUDE_CONFIG_DIR: claudeDir,
      CREW_CONFIG_DIR: cfgDir,
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
    };

    const docBefore = runDoctor({ cwd: tmp, env, crewConfigDir: cfgDir });
    assert.ok(Buffer.byteLength(JSON.stringify(docBefore), 'utf8') <= MAX_DOCTOR_OUTPUT_BYTES);
    assert.equal(docBefore.tools['crew-graph'].version, '0.3.0');
    assert.equal(docBefore.tools['crew-graph'].outdated, true);
    assert.ok(docBefore.warnings.some((w) => w.code === 'CREW_GRAPH_OUTDATED'));
    assert.ok(docBefore.warnings.some((w) => w.code === 'LEGACY_CLAUDE_GRAPH_NAV'));

    // Sync prunes the legacy block while preserving user notes
    const syncRes = syncClaudeStandbyDiscoveryBridge(claudeDir, tmp);
    assert.equal(syncRes.changed, true);
    assert.equal(syncRes.prunedLegacyGraphNav, true);
    const updated = fs.readFileSync(path.join(claudeDir, 'CLAUDE.md'), 'utf8');
    assert.ok(updated.includes('# My Custom Rules'));
    assert.ok(updated.includes('Keep this note.'));
    assert.ok(!updated.includes(LEGACY_GRAPH_NAV_START));
    assert.ok(!updated.includes('rustygraphify'));

    // Doctor no longer reports LEGACY_CLAUDE_GRAPH_NAV
    const docAfter = runDoctor({ cwd: tmp, env, crewConfigDir: cfgDir });
    assert.ok(!docAfter.warnings.some((w) => w.code === 'LEGACY_CLAUDE_GRAPH_NAV'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('install-tools.js supports --upgrade, minVersion/outdated reporting, and --enclave hard-block', () => {
  const tmp = makeTempDir();
  try {
    const binDir = path.join(tmp, 'bin');
    makeFakeCrewGraphBin(binDir, '0.3.0');
    const env = { ...process.env, HOME: tmp, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}` };

    const parsed = parseCliArgs(['--tools', 'crew-graph', '--upgrade', '--enclave', '--dry-run', '--json']);
    assert.equal(parsed.upgrade, true);
    assert.equal(parsed.enclave, true);

    const planCheck = buildInstallPlan({
      env,
      platform: 'darwin',
      tools: ['crew-graph'],
      managers: { cargo: '/usr/bin/cargo' },
      includeDefaultDirs: false,
    });
    assert.equal(planCheck.items[0].installed, true);
    assert.equal(planCheck.items[0].installedVersion, '0.3.0');
    assert.equal(planCheck.items[0].minVersion, MIN_CREW_GRAPH_VERSION);
    assert.equal(planCheck.items[0].outdated, true);
    assert.equal(planCheck.items[0].action, 'already-installed');

    const planUpgrade = buildInstallPlan({
      env,
      platform: 'darwin',
      tools: ['crew-graph'],
      upgrade: true,
      managers: { cargo: '/usr/bin/cargo' },
      includeDefaultDirs: false,
    });
    assert.equal(planUpgrade.items[0].action, 'upgrade');
    assert.ok(planUpgrade.items[0].args.includes('--force'));

    const planEnclave = buildInstallPlan({
      env,
      platform: 'darwin',
      tools: ['crew-graph'],
      upgrade: true,
      enclave: true,
      managers: { cargo: '/usr/bin/cargo' },
      includeDefaultDirs: false,
    });
    assert.equal(planEnclave.items[0].action, 'blocked-enclave');
    const execEnc = executeInstallPlan(planEnclave, { env, dryRun: false });
    assert.equal(execEnc.results[0].status, 'blocked-enclave');
    assert.equal(execEnc.results[0].ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI `crew-flashmob graph status --json` and `graph upgrade --check-only --json` stay compact <= 8 KiB', async () => {
  const tmp = makeTempDir();
  try {
    const binDir = path.join(tmp, 'bin');
    const cfgDir = path.join(tmp, 'cfg');
    makeFakeCrewGraphBin(binDir, '0.4.0');
    const env = { ...process.env, HOME: tmp, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`, CREW_CONFIG_DIR: cfgDir };

    const stRes = runCli(['graph', 'status', '--cwd', tmp, '--json'], { env });
    assert.equal(stRes.ok, true);
    assert.ok(Buffer.byteLength(stRes.stdout, 'utf8') <= 8192);
    const stJson = JSON.parse(stRes.stdout);
    assert.equal(stJson.binary.version, '0.4.0');
    assert.equal(stJson.binary.outdated, false);

    const upRes = runCli(['graph', 'upgrade', '--check-only', '--json'], {
      env,
      fetchJsonFn: async () => ({ tag_name: 'v0.5.0' }),
    });
    assert.equal(typeof upRes.asyncTask, 'function');
    const asyncOut = await upRes.asyncTask();
    assert.equal(asyncOut.ok, true);
    assert.ok(Buffer.byteLength(asyncOut.stdout, 'utf8') <= 8192);
    const upJson = JSON.parse(asyncOut.stdout);
    assert.equal(upJson.action, 'update-available');
    assert.equal(upJson.installedVersion, '0.4.0');
    assert.equal(upJson.latestVersion, '0.5.0');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
