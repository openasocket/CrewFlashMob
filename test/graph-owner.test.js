'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  FLASHMOB_OWNER,
  CREW_GRAPH_REPO_URL,
  CREW_GRAPH_STORE_REL,
  resolveCrewGraphJobs,
  claimGraphOwnership,
  readGraphOwner,
  findCrewGraphBinary,
  getGraphOwnershipStatus,
  runFlashmobGraphBuild,
  runCrewGraphMatch,
  runCrewGraphBatch,
  runCrewGraphPaths,
} = require('../lib/graph-owner');
const { runCli } = require('../bin/crew-flashmob');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('claimGraphOwnership writes atomic 0600 marker and readGraphOwner reads it cleanly', (t) => {
  const tmpHome = makeTempDir('cfm-graph-owner-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };

  const before = readGraphOwner({ env });
  assert.equal(before.exists, false);
  assert.equal(before.ownedByFlashmob, false);

  const claimed = claimGraphOwnership({ env, version: '0.5.0' });
  assert.equal(claimed.claimed, true);
  assert.equal(claimed.owner, FLASHMOB_OWNER);

  const markerPath = path.join(cfgDir, 'graph-owner.json');
  const st = fs.lstatSync(markerPath);
  assert.equal(st.isFile(), true);
  assert.equal(st.isSymbolicLink(), false);
  if (process.platform !== 'win32') {
    assert.equal(st.mode & 0o777, 0o600);
  }

  const after = readGraphOwner({ env });
  assert.equal(after.exists, true);
  assert.equal(after.owner, FLASHMOB_OWNER);
  assert.equal(after.ownedByFlashmob, true);
  assert.equal(after.storePath, CREW_GRAPH_STORE_REL);
  assert.equal(after.repoUrl, CREW_GRAPH_REPO_URL);
});

test('readGraphOwner and claimGraphOwnership refuse symlinked graph-owner.json', (t) => {
  if (process.platform === 'win32') return;
  const tmpHome = makeTempDir('cfm-graph-owner-sym-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  const target = path.join(tmpHome, 'outside.json');
  fs.writeFileSync(target, '{"owner":"evil"}\n');
  fs.symlinkSync(target, path.join(cfgDir, 'graph-owner.json'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };
  assert.throws(() => readGraphOwner({ env }), /symlink/i);
  assert.throws(() => claimGraphOwnership({ env }), /symlink/i);
});

test('CLI `crew-flashmob graph claim|status|build` coordinates ownership with crew-graph', (t) => {
  const tmpHome = makeTempDir('cfm-graph-cli-home-');
  const tmpRepo = makeTempDir('cfm-graph-cli-repo-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpRepo, 'src', 'a.js'), "const b = require('./b');\nmodule.exports = { a: b.b };\n");
  fs.writeFileSync(path.join(tmpRepo, 'src', 'b.js'), 'module.exports = { b: 42 };\n');

  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };

  const claimRes = runCli(['graph', 'claim', '--json'], { env, cwd: tmpRepo });
  assert.equal(claimRes.ok, true);
  const claimData = JSON.parse(claimRes.stdout);
  assert.equal(claimData.claimed, true);
  assert.equal(claimData.owner, FLASHMOB_OWNER);

  const statusRes = runCli(['graph', 'status', '--cwd', tmpRepo, '--json'], { env, cwd: tmpRepo });
  assert.equal(statusRes.ok, true);
  const statusData = JSON.parse(statusRes.stdout);
  assert.equal(statusData.ownedByFlashmob, true);
  assert.equal(statusData.repoGraph.present, false);

  const bin = findCrewGraphBinary(env, { allowLegacy: false });
  if (bin.found) {
    const buildRes = runFlashmobGraphBuild({ cwd: tmpRepo, env });
    assert.equal(buildRes.ok, true, buildRes.error);
    assert.equal(buildRes.owner, FLASHMOB_OWNER);
    assert.equal(buildRes.nodeCount, 2);
    assert.equal(buildRes.edgeCount, 1);

    const statusAfter = getGraphOwnershipStatus({ cwd: tmpRepo, env });
    assert.equal(statusAfter.repoGraph.present, true);
    assert.equal(statusAfter.repoGraph.path, '.crew/graph.json');
    assert.equal(statusAfter.repoGraph.owner, FLASHMOB_OWNER);
    assert.equal(statusAfter.repoGraph.source, 'crew-graph');

    // Solo persona with --respect-owner yields to crew-flashmob without overwriting .crew/graph.json
    const soloRes = spawnSync(
      bin.path,
      ['build', '--json', '--owner', 'neckbeard', '--respect-owner', '--root', tmpRepo],
      { env, encoding: 'utf8', shell: false }
    );
    assert.equal(soloRes.status, 0, soloRes.stderr);
    const soloJson = JSON.parse(soloRes.stdout);
    assert.equal(soloJson.deferred, true);
    assert.equal(soloJson.owner, FLASHMOB_OWNER);
    assert.equal(soloJson.reason, 'owned-by-crew-flashmob');
  }
});

test('resolveCrewGraphJobs coordinates explicit, CREW_GRAPH_JOBS env, and resource-limits budgets', (t) => {
  const tmpHome = makeTempDir('cfm-graph-jobs-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const baseEnv = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };
  delete baseEnv.CREW_GRAPH_JOBS;
  delete baseEnv.CREW_RESOURCE_LIMITS;

  const explicit = resolveCrewGraphJobs({ jobs: 3, env: { ...baseEnv, CREW_GRAPH_JOBS: '5' } });
  assert.equal(explicit.jobs, 3);
  assert.equal(explicit.source, 'explicit');

  const fromEnv = resolveCrewGraphJobs({ env: { ...baseEnv, CREW_GRAPH_JOBS: '4' } });
  assert.equal(fromEnv.jobs, 4);
  assert.equal(fromEnv.source, 'env');

  const soloBudget = resolveCrewGraphJobs({ env: baseEnv, concurrent: false });
  const swarmBudget = resolveCrewGraphJobs({ env: baseEnv, concurrent: true });
  assert.equal(soloBudget.source, 'resource-limits');
  assert.equal(swarmBudget.source, 'resource-limits');
  assert.ok(swarmBudget.jobs >= 1 && swarmBudget.jobs <= soloBudget.jobs);

  assert.throws(() => resolveCrewGraphJobs({ jobs: 0, env: baseEnv }), /Invalid --jobs/);
});

test('crew-graph v0.3.0 helpers: --jobs build, blast-radius match, -0 paths, batch JSONL, and fail-closed guards', (t) => {
  const tmpHome = makeTempDir('cfm-graph-v03-home-');
  const tmpRepo = makeTempDir('cfm-graph-v03-repo-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(tmpRepo, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpRepo, 'src', 'auth.js'),
    'exports.verifyJwt = function verifyJwt(tok) { return Boolean(tok); };\n'
  );
  fs.writeFileSync(
    path.join(tmpRepo, 'src', 'checkout.js'),
    [
      'const { verifyJwt } = require("./auth");',
      '// comment mention: verifyJwt(fake)',
      'exports.pay = function pay(tok) { return verifyJwt(tok); };',
      '',
    ].join('\n')
  );
  fs.writeFileSync(
    path.join(tmpRepo, 'src', 'unrelated.js'),
    'exports.ping = function ping() { return "verifyJwt(string)"; };\n'
  );

  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };

  // Fail-closed validation (runs even without binary)
  assert.throws(() => runCrewGraphMatch({ cwd: tmpRepo, pattern: 'foo()', inBlastRadius: '../etc/passwd', env }), /relative path/i);
  assert.throws(() => runCrewGraphMatch({ cwd: tmpRepo, pattern: '--evil', env }), /leading '-'/i);
  assert.throws(() => runCrewGraphPaths({ cwd: tmpRepo, command: 'rm-rf', env }), /Unsupported crew-graph paths command/i);

  const bin = findCrewGraphBinary(env, { allowLegacy: false });
  if (!bin.found) {
    t.skip('crew-graph binary not installed on PATH');
    return;
  }

  // 1. Parallel build with explicit --jobs
  const buildCli = runCli(['graph', 'build', '--cwd', tmpRepo, '--jobs', '2', '--json'], { env, cwd: tmpRepo });
  assert.equal(buildCli.ok, true, buildCli.stdout);
  const buildData = JSON.parse(buildCli.stdout);
  assert.equal(buildData.ok, true);
  assert.equal(buildData.jobs, 2);

  // 2. Blast-radius scoped structural match (comment/string immune, enclosing fn attributed)
  const matchCli = runCli(
    ['graph', 'match', 'verifyJwt($A)', '--in-blast-radius', 'src/auth.js', '--jobs', '2', '--cwd', tmpRepo, '--json'],
    { env, cwd: tmpRepo }
  );
  assert.equal(matchCli.ok, true, matchCli.stdout);
  assert.ok(Buffer.byteLength(matchCli.stdout, 'utf8') <= 8192);
  const matchData = JSON.parse(matchCli.stdout);
  assert.equal(matchData.ok, true);
  assert.ok(matchData.matches.some((m) => m.file === 'src/checkout.js' && m.function === 'pay'));
  assert.equal(matchData.matches.some((m) => m.file === 'src/unrelated.js'), false);

  // 3. Composable -0 / --paths-only (including exact 0 bytes on empty results)
  const pathsNull = runCli(
    ['graph', 'paths', 'blast-radius', 'src/auth.js', '-0', '--cwd', tmpRepo],
    { env, cwd: tmpRepo }
  );
  assert.equal(pathsNull.ok, true);
  const nulParts = pathsNull.stdout.split('\0').filter(Boolean);
  assert.ok(nulParts.includes('src/checkout.js'));

  const emptyNull = runCli(
    ['graph', 'match', 'nonExistentSymbolXyz($A)', '-0', '--cwd', tmpRepo],
    { env, cwd: tmpRepo }
  );
  assert.equal(emptyNull.ok, true);
  assert.equal(Buffer.byteLength(emptyNull.stdout, 'utf8'), 0, 'empty -0 match must emit 0 bytes');

  // 4. Single-spawn batch JSONL
  const batchRes = runCrewGraphBatch({
    cwd: tmpRepo,
    jobs: 2,
    queries: [
      { command: 'match', pattern: 'verifyJwt($A)', inBlastRadius: 'src/auth.js', top: 4 },
      { command: 'stores', prefix: 'src/', directOnly: true, top: 4 },
    ],
    env,
  });
  assert.equal(batchRes.ok, true, batchRes.error);
  assert.equal(batchRes.count, 2);
  assert.equal(batchRes.results[0].command, 'match');
  assert.equal(batchRes.results[1].command, 'stores');
});
