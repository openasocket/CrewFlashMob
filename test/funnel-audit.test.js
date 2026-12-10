'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { appendBoardPost } = require('../lib/flashmob');
const {
  MAX_FUNNEL_OUTPUT_BYTES,
  shouldPromoteToFunnel,
  runStage0Index,
  loadDossierCache,
  diffDossierCache,
  planStage1SubsystemWaves,
  ingestStage1Boards,
  detectCrossSubsystemAssumptionPairs,
  planStage2SpecialistWaves,
  planStage3VerifierWave,
  parseVerifyFindingsFromBoards,
  aggregateFunnelReport,
  capStage0Output,
} = require('../lib/funnel-audit');
const { runCli } = require('../bin/crew-flashmob');

function makeTempDir(prefix = 'cfm-funnel-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

/**
 * Create a realistic multi-subsystem repo with a 4-hop cross-subsystem exploit chain:
 *   src/renderer/panel.js -> src/preload/bridge.js -> src/main/ipc-router.js -> src/runner/exec.js
 * plus a crypto module (`src/auth/tokens.js`) and UI module (`src/ui/button.tsx`).
 */
function buildMultiSubsystemFixture(root) {
  writeRel(
    root,
    '.neckbeard.json',
    JSON.stringify({
      trust_boundaries: ['src/preload/bridge.js', 'src/runner/exec.js'],
    })
  );

  writeRel(
    root,
    'src/renderer/panel.js',
    [
      "const bridge = require('../preload/bridge');",
      'function onSubmitCommand(cmd) {',
      '  window.addEventListener("message", (ev) => bridge.sendCommand(ev.data));',
      '  return bridge.sendCommand(cmd);',
      '}',
      'module.exports = { onSubmitCommand };',
      '',
    ].join('\n')
  );

  writeRel(
    root,
    'src/preload/bridge.js',
    [
      "const { contextBridge, ipcRenderer } = require('electron');",
      "const router = require('../main/ipc-router');",
      'function sendCommand(cmd) {',
      '  return router.dispatch(cmd);',
      '}',
      'contextBridge.exposeInMainWorld("api", { sendCommand });',
      'module.exports = { sendCommand };',
      '',
    ].join('\n')
  );

  writeRel(
    root,
    'src/main/ipc-router.js',
    [
      "const { ipcMain } = require('electron');",
      "const runner = require('../runner/exec');",
      'function dispatch(cmd) {',
      '  return runner.runShell(cmd);',
      '}',
      'ipcMain.handle("run-cmd", (_e, cmd) => dispatch(cmd));',
      'module.exports = { dispatch };',
      '',
    ].join('\n')
  );

  writeRel(
    root,
    'src/runner/exec.js',
    [
      "const { execSync } = require('child_process');",
      'function runShell(cmd) {',
      '  return execSync(cmd, { shell: true, encoding: "utf8" });',
      '}',
      'module.exports = { runShell };',
      '',
    ].join('\n')
  );

  writeRel(
    root,
    'src/auth/tokens.js',
    [
      "const crypto = require('crypto');",
      'function weakDigest(secret) {',
      "  return crypto.createHash('md5').update(secret).digest('hex');",
      '}',
      'module.exports = { weakDigest };',
      '',
    ].join('\n')
  );

  writeRel(
    root,
    'src/ui/button.tsx',
    [
      'export function ActionButton({ label }: { label: string }) {',
      '  return label;',
      '}',
      '',
    ].join('\n')
  );
}

test('shouldPromoteToFunnel stays flat on small repos and promotes large/multi-shard repos', () => {
  const small = shouldPromoteToFunnel({ totalBytes: 250 * 1024, totalFiles: 25, shardCount: 4 });
  assert.equal(small.architecture, 'flat');
  assert.equal(small.promoted, false);

  const bigBytes = shouldPromoteToFunnel({ totalBytes: 2 * 1024 * 1024, totalFiles: 120, shardCount: 10 });
  assert.equal(bigBytes.architecture, 'funnel');
  assert.equal(bigBytes.promoted, true);

  const manyShards = shouldPromoteToFunnel({ totalBytes: 800 * 1024, totalFiles: 180, shardCount: 20 });
  assert.equal(manyShards.architecture, 'funnel');
  assert.equal(manyShards.promoted, true);
});

test('Stage 0 clusters cohesive subsystems, traces multi-hop cross-subsystem Source->Sink chains, and detects crypto/trust signals', () => {
  const tmp = makeTempDir();
  try {
    buildMultiSubsystemFixture(tmp);
    const stage0 = runStage0Index(tmp);

    assert.equal(stage0.totalFiles, 6);
    assert.ok(stage0.subsystemCount >= 5, `expected >=5 subsystems, got ${stage0.subsystemCount}`);
    assert.ok(stage0.crossSubsystemEdges.length >= 3, 'expected cross-subsystem edges from static import fallback');

    const crossChains = stage0.directBypassSignals.sourceToSinkChains.filter((c) => c.crossSubsystem);
    assert.ok(crossChains.length >= 1, 'expected at least one multi-hop cross-subsystem Source->Sink chain');
    const fullChain = crossChains.find(
      (c) => c.path.includes('src/renderer/panel.js') && c.path.includes('src/runner/exec.js')
    );
    assert.ok(fullChain, 'expected chain linking src/renderer/panel.js to src/runner/exec.js');
    assert.equal(fullChain.hopCount, 3);

    assert.ok(
      stage0.directBypassSignals.cryptoSignals.some((c) => c.kind === 'weak-hash-md5' && c.file === 'src/auth/tokens.js'),
      'expected Stage 0 to detect weak MD5 hash directly'
    );
    assert.deepEqual(
      [...stage0.directBypassSignals.trustBoundaryFiles].sort(),
      ['src/preload/bridge.js', 'src/runner/exec.js']
    );

    // Highest-risk subsystem should be prioritized first (trust boundary / sink heavy)
    assert.ok(stage0.subsystems[0].riskScore >= stage0.subsystems[stage0.subsystems.length - 1].riskScore);

    // Output cap invariant (<= 8192 bytes)
    const capped = capStage0Output(stage0);
    assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= MAX_FUNNEL_OUTPUT_BYTES);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 0 splits oversized subsystems cleanly under maxSubsystemKb budget and honors .crew/graph.json communities', () => {
  const tmp = makeTempDir();
  try {
    // Write 4 files of ~6 KiB each in same module, then cap maxSubsystemKb to 10 KiB
    for (let i = 1; i <= 4; i += 1) {
      writeRel(tmp, `src/core/file${i}.js`, `// padding\n${'const x = 1;\n'.repeat(450)}`);
    }
    const splitStage0 = runStage0Index(tmp, { maxSubsystemKb: 10 });
    assert.ok(splitStage0.subsystemCount >= 3, `expected subsystem splitting into >=3 parts, got ${splitStage0.subsystemCount}`);
    for (const sub of splitStage0.subsystems) {
      assert.ok(sub.totalBytes <= 10 * 1024, `subsystem ${sub.id} exceeded 10 KiB cap (${sub.totalBytes} B)`);
    }

    // Now write a .crew/graph.json with 2 explicit communities and verify graph clustering is used
    writeRel(
      tmp,
      '.crew/graph.json',
      JSON.stringify({
        schema: 'crew.graph.v1',
        nodes: [
          { id: 'n1', file: 'src/core/file1.js', community: 'alpha', fan_in: 5 },
          { id: 'n2', file: 'src/core/file2.js', community: 'alpha', fan_in: 2 },
          { id: 'n3', file: 'src/core/file3.js', community: 'beta', fan_in: 1 },
          { id: 'n4', file: 'src/core/file4.js', community: 'beta', fan_in: 0 },
        ],
        edges: [{ from: 'n3', to: 'n1', relation: 'imports' }],
      })
    );
    const graphStage0 = runStage0Index(tmp, { maxSubsystemKb: 64 });
    assert.equal(graphStage0.graphSource, 'crew-graph');
    assert.ok(graphStage0.subsystems.every((s) => s.clusteringSource === 'graph-community'));
    assert.equal(graphStage0.crossSubsystemEdges.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 1 -> ingest -> incremental PR cache hits -> Stage 2 pull-based specialists -> Stage 3 adversarial verification -> unified report', () => {
  const tmp = makeTempDir();
  try {
    buildMultiSubsystemFixture(tmp);
    const stage0 = runStage0Index(tmp);

    // Cold Stage 1 plan writes untruncated shard files on disk
    const s1Cold = planStage1SubsystemWaves(stage0, {
      name: 'maestro-sim',
      host: 'claude',
      cwd: tmp,
      writeArtifacts: true,
    });
    assert.equal(s1Cold.cacheSummary.cacheHitCount, 0);
    assert.equal(s1Cold.totalSlices, stage0.subsystemCount);
    assert.equal(s1Cold.shardFilesWritten.length, stage0.subsystemCount);
    for (const relShard of s1Cold.shardFilesWritten) {
      assert.ok(fs.existsSync(path.join(tmp, relShard)), `expected shard manifest ${relShard}`);
    }

    // Simulate Stage 1 board output with DOSSIER, mutual EDGE_ASSUMPTION mismatch, ANOMALY, and COVERAGE lines
    const s1BoardPath = path.join(tmp, '.crew/flashmob/maestro-sim-s1-w1/board.md');
    fs.mkdirSync(path.dirname(s1BoardPath), { recursive: true });
    let s1Board = appendBoardPost('', 'maestro-sim-s1-w1', 1, 'coordinator', 'all', 'Roster: @reader-1 reader');
    let postNum = 2;
    for (const sub of stage0.subsystems) {
      const covLines = sub.files.map((f) => `COVERAGE | file=${f.relPath} | lines=all | mode=full`).join('\n');
      const extraAssumptions =
        sub.id === 'src-preload'
          ? '\nEDGE_ASSUMPTION | from=src-preload | to=src-main | assumption=main ipc-router validates and allowlists commands | location=src/preload/bridge.js:4'
          : sub.id === 'src-main'
            ? '\nEDGE_ASSUMPTION | from=src-main | to=src-preload | assumption=preload bridge sanitizes untrusted renderer commands | location=src/main/ipc-router.js:4'
            : '';
      const body = [
        `DOSSIER | subsystem=${sub.id} | summary=Handles ${sub.label} | contracts=exports | invariants=trust-boundary`,
        extraAssumptions.trim(),
        sub.id === 'src-runner'
          ? 'ANOMALY | domain=security | severity=critical | location=src/runner/exec.js:3 | summary=Unsanitized shell=true execSync'
          : '',
        covLines,
      ]
        .filter(Boolean)
        .join('\n');
      s1Board = appendBoardPost(s1Board, 'maestro-sim-s1-w1', postNum, `reader-${postNum}`, 'coordinator', body);
      postNum += 1;
    }
    fs.writeFileSync(s1BoardPath, s1Board, 'utf8');

    // Ingest Stage 1 dossiers into persistent content-hash cache
    const ingested = ingestStage1Boards(tmp, 'maestro-sim', [s1BoardPath], stage0);
    assert.equal(ingested.totalDossiers, stage0.subsystemCount);
    assert.equal(ingested.freshCount, stage0.subsystemCount);
    assert.ok(ingested.assumptionPairCount >= 1);
    const mutualSeam = ingested.assumptionPairs.find((p) => p.mutualAssumptionMismatchRisk);
    assert.ok(mutualSeam, 'expected mutual assumption mismatch between src-preload and src-main');

    // Incremental PR simulation: edit ONE file in src/ui/button.tsx -> 5/6 subsystems MUST be cache hits!
    writeRel(tmp, 'src/ui/button.tsx', 'export function ActionButton({ label }: { label: string }) {\n  return `[${label}]`;\n}\n');
    const stage0Inc = runStage0Index(tmp);
    const cacheLoaded = loadDossierCache(tmp, 'maestro-sim');
    const cacheDiff = diffDossierCache(stage0Inc, cacheLoaded);
    assert.equal(cacheDiff.cacheMissCount, 1);
    assert.equal(cacheDiff.cacheHitCount, stage0Inc.subsystemCount - 1);
    assert.ok(cacheDiff.cacheHitRatePct >= 80, `expected >=80% cache hit rate, got ${cacheDiff.cacheHitRatePct}%`);

    const s1Warm = planStage1SubsystemWaves(stage0Inc, {
      name: 'maestro-sim',
      host: 'claude',
      cwd: tmp,
      cacheObj: cacheLoaded,
    });
    assert.equal(s1Warm.totalSlices, 1, 'incremental Stage 1 should only schedule the 1 changed subsystem');

    // Stage 2 pull-based specialists get Stage 0 bypass signals & mutual seam pairs
    const s2Plan = planStage2SpecialistWaves(stage0Inc, cacheLoaded, {
      name: 'maestro-sim',
      host: 'claude',
      cwd: tmp,
      personas: ['tinfoil', 'cipherpunk', 'edgelord'],
      writeArtifacts: true,
    });
    assert.equal(s2Plan.tier, 'dossier-funnel');
    assert.ok(s2Plan.dossierIndexPath && fs.existsSync(path.join(tmp, s2Plan.dossierIndexPath)));
    const allS2Members = s2Plan.waves.flatMap((w) => w.plan.members);
    const tinfoil = allS2Members.find((m) => m.handle === 'tinfoil-investigator');
    const cipherpunk = allS2Members.find((m) => m.handle === 'cipherpunk-investigator');
    const edgelord = allS2Members.find((m) => m.handle === 'edgelord-investigator');
    assert.ok(tinfoil.brief.includes('Stage 0 Source->Sink Chains'), 'TinFoil brief must include raw Stage 0 chains');
    assert.ok(cipherpunk.brief.includes('weak-hash-md5'), 'CipherPunk brief must include raw Stage 0 crypto hits');
    assert.ok(edgelord.brief.includes('MUTUAL-RISK'), 'EdgeLord brief must highlight mutual seam assumption mismatch');

    // Mega-monorepo hierarchical rollup trigger check (low threshold forces rollup)
    const s2Mega = planStage2SpecialistWaves(stage0Inc, cacheLoaded, {
      name: 'maestro-sim',
      host: 'claude',
      cwd: tmp,
      personas: ['tinfoil'],
      maxDossierContextBytes: 50,
      writeArtifacts: true,
    });
    assert.equal(s2Mega.tier, 'hierarchical-rollup');
    assert.ok(s2Mega.teamRollupPaths.length >= 1, 'expected exec/team-*.md rollup files on mega-monorepo trigger');

    // Simulate Stage 2 specialist board with 1 real critical finding + 1 false positive
    const s2BoardPath = path.join(tmp, '.crew/flashmob/maestro-sim-s2-w1/board.md');
    fs.mkdirSync(path.dirname(s2BoardPath), { recursive: true });
    let s2Board = appendBoardPost('', 'maestro-sim-s2-w1', 1, 'coordinator', 'all', 'Roster: @tinfoil-investigator worker');
    s2Board = appendBoardPost(
      s2Board,
      'maestro-sim-s2-w1',
      2,
      'tinfoil-investigator',
      'coordinator',
      [
        'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | title=Unvalidated IPC command reaches shell execSync | location=src/runner/exec.js:3 | evidence=renderer -> preload -> ipc-router -> execSync(cmd, { shell: true }) | recommendation=Use execFileSync with allowlisted binary and argv array',
        'FINDING | severity=high | bucket=security | likelihood=medium | impact=high | risk=breach | title=Alleged XSS in ActionButton | location=src/ui/button.tsx:2 | evidence=Returns label string | recommendation=Escape string',
        'COVERAGE | file=src/ui/button.tsx | lines=all | mode=full',
      ].join('\n')
    );
    fs.writeFileSync(s2BoardPath, s2Board, 'utf8');

    // Stage 3 adversarial verifier wave picks up the 2 critical/high findings
    const s3Plan = planStage3VerifierWave([s2BoardPath], { name: 'maestro-sim', host: 'claude', cwd: tmp });
    assert.equal(s3Plan.candidateCount, 2);
    assert.equal(s3Plan.waveCount, 1);

    // Simulate Stage 3 verifier confirming exec.js:3 and refuting button.tsx:2 as false_positive
    const s3BoardPath = path.join(tmp, '.crew/flashmob/maestro-sim-s3-w1/board.md');
    fs.mkdirSync(path.dirname(s3BoardPath), { recursive: true });
    let s3Board = appendBoardPost('', 'maestro-sim-s3-w1', 1, 'coordinator', 'all', 'Roster: @adv-check-1 worker');
    s3Board = appendBoardPost(
      s3Board,
      'maestro-sim-s3-w1',
      2,
      'adv-check-1',
      'coordinator',
      [
        'VERIFY_FINDING | id=V-001 | verdict=confirmed | location=src/runner/exec.js:3 | evidence=Verified reachable from preload without allowlist',
        'VERIFY_FINDING | id=V-002 | verdict=false_positive | location=src/ui/button.tsx:2 | evidence=React text node auto-escapes; no innerHTML sink',
      ].join('\n')
    );
    fs.writeFileSync(s3BoardPath, s3Board, 'utf8');

    const verdicts = parseVerifyFindingsFromBoards([s3BoardPath], { cwd: tmp });
    assert.equal(verdicts.length, 2);

    // Aggregate unified funnel report using cached Stage 1 coverage + fresh Stage 2 + Stage 3 verdicts!
    const report = aggregateFunnelReport({
      name: 'maestro-sim',
      stage2Boards: [s2BoardPath],
      stage3Boards: [s3BoardPath],
      cwd: tmp,
    });

    assert.equal(report.funnel.architecture, 'funnel');
    assert.equal(report.findings.length, 1, 'false_positive finding must be quarantined out of verified findings');
    assert.equal(report.findings[0].location, 'src/runner/exec.js:3');
    assert.equal(report.findings[0].adversarialVerification.verdict, 'confirmed');
    assert.equal(report.funnel.verification.confirmedCount, 1);
    assert.equal(report.funnel.verification.falsePositiveCount, 1);
    assert.equal(report.coverage.byteCoveragePct, 100, 'cached Stage 1 + fresh Stage 2 coverage should reach 100%');
    assert.equal(report.coverage.isProvisional, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CLI integration: audit-plan --architecture flat|funnel|auto and funnel index|plan|ingest|report', () => {
  const tmp = makeTempDir();
  try {
    buildMultiSubsystemFixture(tmp);

    // audit-plan --architecture auto stays flat on tiny repo
    const autoSmall = runCli(['audit-plan', '--architecture', 'auto', '--cwd', tmp, '--json'], { cwd: tmp });
    assert.equal(autoSmall.ok, true);
    assert.equal(autoSmall.data.architecture, 'flat');

    // audit-plan --architecture funnel emits 3-stage plan
    const explicitFunnel = runCli(['audit-plan', '--architecture', 'funnel', '--name', 'cli-test', '--cwd', tmp, '--json'], { cwd: tmp });
    assert.equal(explicitFunnel.ok, true);
    assert.equal(explicitFunnel.data.architecture, 'funnel');
    assert.equal(explicitFunnel.data.mode, 'funnel-3-stage-read-only-audit');

    // funnel index --json respects <= 8 KiB cap
    const idxRes = runCli(['funnel', 'index', '--name', 'cli-test', '--cwd', tmp, '--json'], { cwd: tmp });
    assert.equal(idxRes.ok, true);
    assert.ok(Buffer.byteLength(idxRes.stdout, 'utf8') <= MAX_FUNNEL_OUTPUT_BYTES);
    assert.ok(idxRes.data.subsystemCount >= 5);

    // funnel plan --stage 1 --write-artifacts
    const plan1Res = runCli(['funnel', 'plan', '--stage', '1', '--name', 'cli-test', '--write-artifacts', '--cwd', tmp, '--json'], { cwd: tmp });
    assert.equal(plan1Res.ok, true);
    assert.ok(plan1Res.data.shardFilesWritten.length >= 5);

    // funnel plan --stage 2
    const plan2Res = runCli(['funnel', 'plan', '--stage', '2', '--name', 'cli-test', '--personas', 'tinfoil,edgelord', '--cwd', tmp, '--json'], { cwd: tmp });
    assert.equal(plan2Res.ok, true);
    assert.equal(plan2Res.data.totalAgents, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 0 down-weights docs/tests and excludes markdown prose from executable sinks', () => {
  const tmp = makeTempDir();
  try {
    buildMultiSubsystemFixture(tmp);
    writeRel(
      tmp,
      'plans/architecture-notes.md',
      '# Notes\nNever call eval(userInput) or execSync(cmd) or ipcMain.handle without checks.\n'
    );
    writeRel(
      tmp,
      'test/runner.test.js',
      "const r = require('../src/runner/exec');\nprocess.argv.slice(2);\nr.runShell('echo hi');\n"
    );

    const stage0 = runStage0Index(tmp);
    const plansSub = stage0.subsystems.find((s) => s.id === 'plans');
    assert.ok(plansSub, 'expected plans subsystem to be scanned');
    assert.equal(plansSub.sinkCount, 0, 'markdown docs must not emit executable sink signals');
    assert.equal(plansSub.sourceCount, 0, 'markdown docs must not emit executable source signals');

    // Production chains must take priority over test harness imports
    const topChain = stage0.directBypassSignals.sourceToSinkChains[0];
    assert.ok(topChain && !topChain.source.file.startsWith('test/'), 'top Source->Sink chain must start in production code');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 0 and audit scanner skip .claude/worktrees, .worktrees, and local AI harness directories', () => {
  const tmp = makeTempDir();
  try {
    buildMultiSubsystemFixture(tmp);
    writeRel(tmp, '.claude/worktrees/agent-123/src/runner/exec.js', 'execSync("boom");\n');
    writeRel(tmp, '.worktrees/branch-a/src/main/ipc-router.js', 'eval("x");\n');
    writeRel(tmp, '.codex/cache/tmp.js', 'eval("y");\n');
    writeRel(tmp, '.cursor/rules/extra.ts', 'execSync("z");\n');
    writeRel(tmp, '.gemini/state/foo.js', 'eval("w");\n');

    const stage0 = runStage0Index(tmp);
    const allRelPaths = stage0.subsystems.flatMap((s) => s.files.map((f) => f.relPath));
    assert.equal(stage0.totalFiles, 6, 'worktree and harness directories must be excluded from scan');
    assert.ok(allRelPaths.every((p) => !p.startsWith('.claude/') && !p.startsWith('.worktrees/') && !p.startsWith('.codex/')));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Funnel stages emit minimal activePersonas/pluginDirs, exclude Hipster on non-UI repos, and carry forward Stage 1 COVERAGE into AUDIT_REPORT.md', () => {
  const tmp = makeTempDir('cfm-funnel-lazy-');
  try {
    const repoDir = path.join(tmp, 'repo');
    fs.mkdirSync(repoDir, { recursive: true });
    // 1. Build a backend-only (no UI) multi-subsystem fixture + hermetic plugin cache outside repoDir
    writeRel(repoDir, 'src/api/server.js', "const auth = require('../auth/guard');\nconst http = require('http');\nhttp.createServer((req, res) => auth.check(req, res));\n");
    writeRel(repoDir, 'src/auth/guard.js', "const runner = require('../jobs/exec');\nfunction check(req) { return runner.run(req.url); }\nmodule.exports = { check };\n");
    writeRel(repoDir, 'src/jobs/exec.js', "const { execSync } = require('child_process');\nfunction run(cmd) { return execSync(cmd, { shell: true }); }\nmodule.exports = { run };\n");
    writeRel(repoDir, 'src/db/store.js', 'function getRecord(id) { return { id }; }\nmodule.exports = { getRecord };\n');
    writeRel(repoDir, 'src/util/format.js', 'function fmt(x) { return String(x); }\nmodule.exports = { fmt };\n');

    const fakeHome = path.join(tmp, 'home');
    const makePlugin = (id, ver = '0.2.0') => {
      const dir = path.join(fakeHome, '.claude', 'plugins', 'cache', id, id, ver);
      fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: id, version: ver }), 'utf8');
      return dir;
    };
    const flashmobDir = makePlugin('crew-flashmob', '0.6.0');
    const rainmakerDir = makePlugin('rainmaker', '0.2.2');
    const propellerDir = makePlugin('propellerhead', '0.2.2');
    const edgelordDir = makePlugin('edgelord', '0.2.2');
    const tinfoilDir = makePlugin('tinfoil', '0.2.3');
    const hipsterDir = makePlugin('hipster', '0.3.2');
    const env = { HOME: fakeHome, USERPROFILE: fakeHome };

    const stage0 = runStage0Index(repoDir);
    assert.equal(stage0.hasWebUi, false, 'backend-only repo must detect hasWebUi: false');

    // Stage 1: coordinator gets flashmob only (or +rainmaker when cutlineGated), workers get propellerhead only
    const s1Default = planStage1SubsystemWaves(stage0, { name: 'tier5-sim', host: 'claude', cwd: repoDir, env });
    assert.deepEqual(s1Default.coordinatorActivePersonas, ['flashmob']);
    assert.deepEqual(s1Default.coordinatorPluginDirs, [flashmobDir]);
    assert.deepEqual(s1Default.activePersonas, ['flashmob', 'propellerhead']);
    assert.deepEqual(s1Default.pluginDirs, [flashmobDir, propellerDir]);
    for (const m of s1Default.waves[0].plan.members.filter((x) => x.kind === 'worker')) {
      assert.deepEqual(m.activePersonas, ['propellerhead']);
      assert.deepEqual(m.pluginDirs, [propellerDir]);
    }

    const s1Cutline = planStage1SubsystemWaves(stage0, {
      name: 'tier5-sim',
      host: 'claude',
      cwd: repoDir,
      cutlineGated: true,
      env,
    });
    assert.deepEqual(s1Cutline.coordinatorActivePersonas, ['flashmob', 'rainmaker']);
    assert.deepEqual(s1Cutline.coordinatorPluginDirs, [flashmobDir, rainmakerDir]);

    // Stage 2 on backend-only repo: automatically omits Hipster
    const s2NoUi = planStage2SpecialistWaves(stage0, { dossiers: {} }, { name: 'tier5-sim', host: 'claude', cwd: repoDir, env });
    assert.equal(s2NoUi.hasWebUi, false);
    assert.equal(s2NoUi.activePersonas.includes('hipster'), false, 'non-UI Stage 2 must exclude hipster');
    assert.equal(s2NoUi.pluginDirs.includes(hipsterDir), false);
    assert.equal(s2NoUi.waves[0].plan.members.some((m) => m.handle === 'hipster-investigator'), false);

    // 2. Simulate Stage 1 board where workers use handle-prefixed subsystem aliases (`subsys-1-src-jobs`) and emit COVERAGE
    const s1BoardPath = path.join(repoDir, '.crew/flashmob/tier5-sim-s1-w1/board.md');
    fs.mkdirSync(path.dirname(s1BoardPath), { recursive: true });
    let s1Board = appendBoardPost('', 'tier5-sim-s1-w1', 1, 'coordinator', 'all', 'Roster: @subsys-1 reader');
    let postNum = 2;
    stage0.subsystems.forEach((sub, idx) => {
      const aliasSubId = `subsys-${idx + 1}-${sub.id}`;
      const covLines = sub.files.map((f) => `COVERAGE | file=${f.relPath} | lines=all | mode=full`).join('\n');
      const body = [
        `DOSSIER | subsystem=${aliasSubId} | summary=Summary for ${sub.id} | contracts=exports | invariants=checked`,
        covLines,
      ].join('\n');
      s1Board = appendBoardPost(s1Board, 'tier5-sim-s1-w1', postNum, aliasSubId, 'coordinator', body);
      postNum += 1;
    });
    fs.writeFileSync(s1BoardPath, s1Board, 'utf8');

    // Ingest Stage 1 boards: MUST capture exact per-post coverageEntries (not empty!)
    const ingested = ingestStage1Boards(repoDir, 'tier5-sim', [s1BoardPath], stage0);
    assert.equal(ingested.totalDossiers, stage0.subsystemCount);
    assert.equal(ingested.coverageEntryCount, stage0.totalFiles, 'ingest must preserve every Stage 1 COVERAGE entry');
    for (const sub of stage0.subsystems) {
      assert.ok(
        ingested.dossiers[sub.id] && ingested.dossiers[sub.id].coverageEntries.length === sub.fileCount,
        `dossier ${sub.id} must retain exact Stage 1 coverageEntries`
      );
    }

    // Stage 2 board reads ONLY 1 file (~20% bytes) to reproduce live Tier 5 pull-based specialist behavior
    const s2BoardPath = path.join(repoDir, '.crew/flashmob/tier5-sim-s2-w1/board.md');
    fs.mkdirSync(path.dirname(s2BoardPath), { recursive: true });
    let s2Board = appendBoardPost('', 'tier5-sim-s2-w1', 1, 'coordinator', 'all', 'Roster: @tinfoil-investigator worker');
    s2Board = appendBoardPost(
      s2Board,
      'tier5-sim-s2-w1',
      2,
      'tinfoil-investigator',
      'coordinator',
      [
        'FINDING | severity=critical | bucket=security | likelihood=high | impact=critical | risk=breach | title=Shell injection in execSync | location=src/jobs/exec.js:2 | evidence=execSync(cmd, { shell: true }) | recommendation=Use execFileSync without shell',
        'COVERAGE | file=src/jobs/exec.js | lines=all | mode=full',
      ].join('\n')
    );
    fs.writeFileSync(s2BoardPath, s2Board, 'utf8');

    // Stage 3 verifier wave mounts strictly flashmob + edgelord
    const s3Plan = planStage3VerifierWave([s2BoardPath], { name: 'tier5-sim', host: 'claude', cwd: repoDir, env });
    assert.deepEqual(s3Plan.activePersonas, ['flashmob', 'edgelord']);
    assert.deepEqual(s3Plan.pluginDirs, [flashmobDir, edgelordDir]);
    assert.equal(s3Plan.pluginDirs.includes(tinfoilDir), false);

    // 3. CLI `funnel report` WITHOUT --stage1-boards merges all Stage 1 dossier COVERAGE into AUDIT_REPORT.md!
    const reportMdPath = path.join(repoDir, '.local', 'AUDIT_REPORT.md');
    fs.mkdirSync(path.dirname(reportMdPath), { recursive: true });
    const cliRep = runCli(
      [
        'funnel',
        'report',
        '--name',
        'tier5-sim',
        '--stage2-boards',
        s2BoardPath,
        '--out',
        reportMdPath,
        '--cwd',
        repoDir,
        '--json',
      ],
      { cwd: repoDir, env }
    );
    assert.equal(cliRep.ok, true);
    assert.equal(cliRep.data.coverage.byteCoveragePct, 100, 'funnel report must carry forward Stage 1 dossier COVERAGE to 100%');
    assert.equal(cliRep.data.coverage.isProvisional, false);
    assert.ok(cliRep.data.funnel.dossierCache.stage1CoverageMergedCount >= stage0.totalFiles);
    const mdText = fs.readFileSync(reportMdPath, 'utf8');
    assert.match(mdText, /100%/);

    // 4. Even with --no-cache (and --stage1-boards omitted), Stage 1 dossier/board COVERAGE still carries forward cleanly
    const noCacheRep = aggregateFunnelReport({
      name: 'tier5-sim',
      stage2Boards: [s2BoardPath],
      useCache: false,
      cwd: repoDir,
      env,
    });
    assert.equal(noCacheRep.coverage.byteCoveragePct, 100, 'non-stale Stage 1 COVERAGE must carry forward even with --no-cache');

    // 5. If a file is edited after Stage 1, stale pre-edit Stage 1 coverage is NOT credited for the edited file
    writeRel(repoDir, 'src/util/format.js', 'function fmt(x) { return `[edited:${x}]`; }\nmodule.exports = { fmt };\n');
    const postEditRep = aggregateFunnelReport({
      name: 'tier5-sim',
      stage2Boards: [s2BoardPath],
      cwd: repoDir,
      env,
    });
    assert.ok(
      postEditRep.coverage.byteCoveragePct < 100 && postEditRep.coverage.byteCoveragePct > 50,
      `expected edited file to drop below 100% while unchanged subsystems stay covered, got ${postEditRep.coverage.byteCoveragePct}%`
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Stage 2 planStage2SpecialistWaves scores Stage 1 dossiers/anomalies/assumptions into <= 4 KiB personalized For-You digests while preserving full dossier-index.md', () => {
  const tmp = makeTempDir('cfm-funnel-personalized-s2-');
  try {
    buildMultiSubsystemFixture(tmp);
    // Add 10 low-risk boilerplate subsystems so personalized feeds shed unrelated noise
    for (let i = 1; i <= 10; i += 1) {
      writeRel(
        tmp,
        `src/misc-${i}/helper.js`,
        `function noop${i}(v) { return String(v || ''); }\nmodule.exports = { noop${i} };\n`
      );
    }

    const stage0 = runStage0Index(tmp);
    assert.ok(stage0.subsystemCount >= 14);

    // Seed Stage 1 dossiers with domain-specific anomalies and mutual seam assumptions
    const s1BoardPath = path.join(tmp, '.crew/flashmob/p-s2-s1-w1/board.md');
    fs.mkdirSync(path.dirname(s1BoardPath), { recursive: true });
    let s1Board = appendBoardPost('', 'p-s2-s1-w1', 1, 'coordinator', 'all', 'Roster: @reader-1 reader');
    let postNum = 2;
    for (const sub of stage0.subsystems) {
      const lines = [
        `DOSSIER | subsystem=${sub.id} | summary=Module ${sub.label} | contracts=exports | invariants=checked`,
      ];
      if (sub.id === 'src-auth') {
        lines.push('ANOMALY | domain=crypto | severity=high | location=src/auth/tokens.js:3 | summary=Weak MD5 token digest without HMAC envelope');
      }
      if (sub.id === 'src-runner') {
        lines.push('ANOMALY | domain=security | severity=critical | location=src/runner/exec.js:3 | summary=Shell injection sink via execSync');
      }
      if (sub.id === 'src-preload') {
        lines.push('EDGE_ASSUMPTION | from=src-preload | to=src-main | assumption=ipc-router validates command argv | location=src/preload/bridge.js:4');
      }
      if (sub.id === 'src-main') {
        lines.push('EDGE_ASSUMPTION | from=src-main | to=src-preload | assumption=preload allowlists command strings | location=src/main/ipc-router.js:4');
      }
      for (const f of sub.files) {
        lines.push(`COVERAGE | file=${f.relPath} | lines=all | mode=full`);
      }
      s1Board = appendBoardPost(s1Board, 'p-s2-s1-w1', postNum, `reader-${postNum}`, 'coordinator', lines.join('\n'));
      postNum += 1;
    }
    fs.writeFileSync(s1BoardPath, s1Board, 'utf8');
    const ingested = ingestStage1Boards(tmp, 'p-s2', [s1BoardPath], stage0);

    const s2 = planStage2SpecialistWaves(stage0, ingested, {
      name: 'p-s2',
      host: 'claude',
      cwd: tmp,
      personas: ['cipherpunk', 'tinfoil', 'hipster'],
    });
    assert.equal(s2.feedMode, 'board-feed');
    assert.ok(s2.maxPerSpecialistFeedBytes <= 4096, `expected <= 4096 B per specialist feed, got ${s2.maxPerSpecialistFeedBytes}`);

    // Full untruncated index MUST exist on disk at .crew/audit/<name>/stage2/dossier-index.md
    assert.equal(s2.dossierIndexPath, '.crew/audit/p-s2/stage2/dossier-index.md');
    const diskIndex = fs.readFileSync(path.join(tmp, s2.dossierIndexPath), 'utf8');
    for (const sub of stage0.subsystems) {
      assert.ok(diskIndex.includes(`[${sub.id}]`), `full disk index must retain every subsystem (${sub.id})`);
    }

    const members = s2.waves.flatMap((w) => w.plan.members);
    const cipherpunk = members.find((m) => m.handle === 'cipherpunk-investigator');
    const tinfoil = members.find((m) => m.handle === 'tinfoil-investigator');
    const hipster = members.find((m) => m.handle === 'hipster-investigator');

    assert.ok(cipherpunk.personalizedFeed.bytes <= 4096);
    assert.equal(cipherpunk.personalizedFeed.topSubsystems[0], 'src-auth', 'CipherPunk top-ranked subsystem must be src-auth');
    assert.ok(cipherpunk.personalizedFeed.droppedSubsystems > 0, 'unrelated misc subsystems should be omitted from For-You digest');
    assert.ok(tinfoil.personalizedFeed.topSubsystems.includes('src-runner'), 'TinFoil top subsystems must include src-runner');
    assert.ok(tinfoil.brief.includes('[MUTUAL-RISK]'), 'cross-subsystem mutual seam assumption must surface in Personalized For-You feed');
    assert.equal(hipster.personalizedFeed.topSubsystems[0], 'src-ui', 'Hipster top-ranked subsystem must be src-ui');

    // CLI --feed-mode pull-only and broadcast modes also work cleanly for A/B validation
    const cliPull = runCli(
      ['funnel', 'plan', '--stage', '2', '--name', 'p-s2', '--personas', 'tinfoil', '--feed-mode', 'pull-only', '--cwd', tmp, '--json'],
      { cwd: tmp }
    );
    assert.equal(cliPull.ok, true);
    assert.equal(cliPull.data.feedMode, 'pull-only');
    assert.equal(cliPull.data.maxPerSpecialistFeedBytes, 0);

    // 25+ subsystem repo: funnel plan --stage 1|2 --write-artifacts --json stays strictly <= 8192 bytes and persists plan.json + briefs/<handle>.md
    for (let i = 11; i <= 26; i += 1) {
      writeRel(tmp, `src/misc-${i}/helper.js`, `exports.fn${i} = () => ${i};\n`);
    }
    const cliS1Capped = runCli(
      ['funnel', 'plan', '--stage', '1', '--name', 'p-s2-large', '--write-artifacts', '--cwd', tmp, '--json'],
      { cwd: tmp }
    );
    assert.equal(cliS1Capped.ok, true);
    assert.ok(
      Buffer.byteLength(cliS1Capped.stdout, 'utf8') <= MAX_FUNNEL_OUTPUT_BYTES,
      `expected funnel plan --stage 1 --json <= ${MAX_FUNNEL_OUTPUT_BYTES} B, got ${Buffer.byteLength(cliS1Capped.stdout, 'utf8')} B`
    );
    const s1PlanDisk = fs.readFileSync(path.join(tmp, '.crew/flashmob/p-s2-large-s1-w1/plan.json'), 'utf8');
    assert.equal(s1PlanDisk.includes(os.homedir()), false, 'persisted plan.json must never leak local home path');
    assert.ok(cliS1Capped.data.waves[0].members[0].briefPath.endsWith('.txt'));
    const s1BriefDisk = fs.readFileSync(path.join(tmp, cliS1Capped.data.waves[0].members[0].briefPath), 'utf8');
    assert.equal(s1BriefDisk.includes(os.homedir()), false, 'persisted brief.txt must never leak local home path');

    const cliS2Capped = runCli(
      ['funnel', 'plan', '--stage', '2', '--name', 'p-s2-large', '--write-artifacts', '--cwd', tmp, '--json'],
      { cwd: tmp }
    );
    assert.equal(cliS2Capped.ok, true);
    assert.ok(
      Buffer.byteLength(cliS2Capped.stdout, 'utf8') <= MAX_FUNNEL_OUTPUT_BYTES,
      `expected funnel plan --stage 2 --json <= ${MAX_FUNNEL_OUTPUT_BYTES} B, got ${Buffer.byteLength(cliS2Capped.stdout, 'utf8')} B`
    );
    const s2PlanDisk = fs.readFileSync(path.join(tmp, '.crew/flashmob/p-s2-large-s2-w1/plan.json'), 'utf8');
    assert.equal(s2PlanDisk.includes(os.homedir()), false, 'persisted stage2 plan.json must never leak local home path');
    assert.ok(cliS2Capped.data.waves[0].members[0].briefPath.endsWith('.txt'));
    const s2BriefDisk = fs.readFileSync(path.join(tmp, cliS2Capped.data.waves[0].members[0].briefPath), 'utf8');
    assert.equal(s2BriefDisk.includes(os.homedir()), false, 'persisted stage2 brief.txt must never leak local home path');
    assert.equal(/\/(?:Users|home)\/[A-Za-z0-9._-]+\//.test(s2BriefDisk), false, 'persisted brief.txt must scrub /Users/<user>/ even under sandboxed HOME override');
    assert.equal(s2BriefDisk.includes('such as src/runner/exec.js:3'), false, 'stage2 format template must not embed dummy .js file paths');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('funnel report emits Machine-Readable Audit Ledger with normalized single-file FINDING locations, standalone FP clearances, and numeric COVERAGE intervals', () => {
  const tmp = makeTempDir('cfm-funnel-ledger-');
  try {
    buildMultiSubsystemFixture(tmp);
    const stage0 = runStage0Index(tmp);

    const s1BoardPath = path.join(tmp, '.crew/flashmob/ledger-s1-w1/board.md');
    fs.mkdirSync(path.dirname(s1BoardPath), { recursive: true });
    let s1Board = appendBoardPost('', 'ledger-s1-w1', 1, 'coordinator', 'all', 'Roster: @r1 reader');
    let p = 2;
    for (const sub of stage0.subsystems) {
      const cov = sub.files.map((f) => `COVERAGE | file=${f.relPath} | lines=all | mode=full`).join('\n');
      s1Board = appendBoardPost(
        s1Board,
        'ledger-s1-w1',
        p,
        `r${p}`,
        'coordinator',
        `DOSSIER | subsystem=${sub.id} | summary=${sub.label}\n${cov}`
      );
      p += 1;
    }
    fs.writeFileSync(s1BoardPath, s1Board, 'utf8');
    ingestStage1Boards(tmp, 'ledger', [s1BoardPath], stage0);

    const s2BoardPath = path.join(tmp, '.crew/flashmob/ledger-s2-w1/board.md');
    fs.mkdirSync(path.dirname(s2BoardPath), { recursive: true });
    let s2Board = appendBoardPost('', 'ledger-s2-w1', 1, 'coordinator', 'all', 'Roster: @tinfoil-investigator worker');
    s2Board = appendBoardPost(
      s2Board,
      'ledger-s2-w1',
      2,
      'tinfoil-investigator',
      'coordinator',
      'FINDING | severity=critical | bucket=security | title=Cross-subsystem IPC RCE chain | location=src/renderer/panel.js:2 -> src/runner/exec.js:3 | evidence=Unsanitized command reaches execSync'
    );
    fs.writeFileSync(s2BoardPath, s2Board, 'utf8');

    const s3BoardPath = path.join(tmp, '.crew/flashmob/ledger-s3-w1/board.md');
    fs.mkdirSync(path.dirname(s3BoardPath), { recursive: true });
    let s3Board = appendBoardPost('', 'ledger-s3-w1', 1, 'coordinator', 'all', 'Roster: @adv-check-1 worker');
    s3Board = appendBoardPost(
      s3Board,
      'ledger-s3-w1',
      2,
      'adv-check-1',
      'coordinator',
      [
        'VERIFY_FINDING | id=V-001 | verdict=confirmed | location=src/renderer/panel.js:2 | evidence=Reachable end-to-end',
        'VERIFY_FINDING | id=FP-001 | verdict=false_positive | location=src/ui/button.tsx:1 | evidence=Verified safe allowlisted React props',
      ].join('\n')
    );
    fs.writeFileSync(s3BoardPath, s3Board, 'utf8');

    const outReportPath = path.join(tmp, 'AUDIT_REPORT.md');
    const cliRep = runCli(
      [
        'funnel',
        'report',
        '--name',
        'ledger',
        '--stage2-boards',
        s2BoardPath,
        '--stage3-boards',
        s3BoardPath,
        '--out',
        outReportPath,
        '--cwd',
        tmp,
        '--json',
      ],
      { cwd: tmp }
    );
    assert.equal(cliRep.ok, true);
    const md = fs.readFileSync(outReportPath, 'utf8');
    assert.ok(md.includes('## Machine-Readable Audit Ledger'));
    assert.ok(
      md.includes('location=src/renderer/panel.js:2 | summary=Cross-subsystem IPC RCE chain'),
      'multi-file location must normalize to single primary file:line while preserving chain paths in summary'
    );
    assert.ok(
      md.includes('chain paths: src/renderer/panel.js:2 -> src/runner/exec.js:3'),
      'participating chain paths must be preserved inside summary/evidence'
    );
    assert.ok(
      md.includes('VERIFY_FINDING | id=FP-001 | verdict=false_positive | location=src/ui/button.tsx:1'),
      'standalone Stage 3 false_positive clearance must appear in AUDIT_REPORT.md'
    );
    assert.ok(
      /COVERAGE \| file=src\/runner\/exec\.js \| lines=1-\d+/.test(md),
      'COVERAGE lines=all must resolve to explicit numeric 1-N line intervals'
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
