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
  claimGraphOwnership,
  readGraphOwner,
  findCrewGraphBinary,
  getGraphOwnershipStatus,
  runFlashmobGraphBuild,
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
