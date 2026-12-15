'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { appendBoardPost } = require('../lib/flashmob');
const {
  MAX_FUNNEL_OUTPUT_BYTES,
  FUNNEL_BOARD_HYGIENE_DIRECTIVE,
  runStage0Index,
  planStage1SubsystemWaves,
  ingestStage1Boards,
  planStage2SpecialistWaves,
  planStage3VerifierWave,
  planIncrementalPrReview,
  capPrPlanOutput,
} = require('../lib/funnel-audit');
const { runCli } = require('../bin/crew-flashmob');

const EXPECTED_HYGIENE_RULE =
  'NEVER write literal `token=`/`secret=` strings `>= 16` chars, PANs, SSNs, or raw JWTs in board posts; mask them as `[REDACTED]`.';

function makeTempDir(prefix = 'cfm-funnel-cold-pr-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeRel(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

function gitInDir(dir, args) {
  return execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function initTestGitRepo(dir) {
  gitInDir(dir, ['init']);
  gitInDir(dir, ['config', 'user.email', 'test@crew.local']);
  gitInDir(dir, ['config', 'user.name', 'Crew Test']);
}

function buildColdMultiSubsystemRepo(root, subsystemCount = 24) {
  const sinkExpr = ['exec', 'Sync(cmd, { ', 'sh', 'ell: true })'].join('');
  const graphNodes = [];

  for (let i = 1; i <= subsystemCount; i += 1) {
    const id = String(i).padStart(2, '0');
    let body = [
      `function service${id}(payload) {`,
      `  return { id: '${id}', payload };`,
      '}',
      `module.exports = { service${id} };`,
      '',
    ].join('\n');

    if (i === 2) {
      // Ingress route -> sub01 (PR mutated) -> sub03 (sink)
      body = [
        "const sub01 = require('../sub01/mod');",
        'function registerRoutes(app) {',
        '  app.post("/deploy", (req) => sub01.dispatchDeploy(req.body.cmd));',
        '}',
        'module.exports = { registerRoutes };',
        '',
      ].join('\n');
    } else if (i === 1) {
      body = [
        "const sub03 = require('../sub03/mod');",
        'function dispatchDeploy(cmd) {',
        '  return sub03.runDeployCommand(String(cmd || "").trim());',
        '}',
        'module.exports = { dispatchDeploy };',
        '',
      ].join('\n');
    } else if (i === 3) {
      body = [
        "const { execSync } = require('child_process');",
        "const sub04 = require('../sub04/mod');",
        'function runDeployCommand(cmd) {',
        '  sub04.recordAudit(cmd);',
        `  return ${sinkExpr};`,
        '}',
        'module.exports = { runDeployCommand };',
        '',
      ].join('\n');
    } else if (i === 10) {
      body = [
        "const sub11 = require('../sub11/mod');",
        'function computeBilling(amount) {',
        '  return sub11.roundCurrency(amount);',
        '}',
        'module.exports = { computeBilling };',
        '',
      ].join('\n');
    } else if (i === 18) {
      // Unchanged baseline Source -> Sink chain (sub18 -> sub19) that must NOT be lost on a cold PR run
      body = [
        "const sub19 = require('../sub19/mod');",
        'function registerLegacyAdmin(app) {',
        '  app.get("/legacy-exec", (req) => sub19.runLegacy(req.query.task));',
        '}',
        'module.exports = { registerLegacyAdmin };',
        '',
      ].join('\n');
    } else if (i === 19) {
      body = [
        "const { execSync } = require('child_process');",
        'function runLegacy(cmd) {',
        `  return ${sinkExpr};`,
        '}',
        'module.exports = { runLegacy };',
        '',
      ].join('\n');
    }

    const relFile = `src/sub${id}/mod.js`;
    writeRel(root, relFile, body);
    graphNodes.push({ id: relFile, file: relFile });
  }

  writeRel(
    root,
    '.crew/graph.json',
    JSON.stringify({
      schema: 'crew.graph.v1',
      nodes: graphNodes,
      edges: [
        { from: 'src/sub02/mod.js', to: 'src/sub01/mod.js', relation: 'imports' },
        { from: 'src/sub01/mod.js', to: 'src/sub03/mod.js', relation: 'imports' },
        { from: 'src/sub03/mod.js', to: 'src/sub04/mod.js', relation: 'imports' },
        { from: 'src/sub10/mod.js', to: 'src/sub11/mod.js', relation: 'imports' },
        { from: 'src/sub18/mod.js', to: 'src/sub19/mod.js', relation: 'imports' },
      ],
    })
  );
}

function collectAllMemberBriefs(waves) {
  const briefs = [];
  for (const w of waves || []) {
    const members = (w.plan && Array.isArray(w.plan.members) ? w.plan.members : w.members) || [];
    for (const m of members) {
      assert.equal(typeof m.brief, 'string');
      briefs.push(m.brief);
    }
  }
  return briefs;
}

test('cold funnel pr-plan --base HEAD~1 emits diff-neighborhood-first + full-repo baseline sweep plan (100% projected coverage, zero dropped cold shards)', () => {
  const tmp = makeTempDir('cfm-cold-pr-plan-');
  try {
    initTestGitRepo(tmp);
    buildColdMultiSubsystemRepo(tmp, 24);
    gitInDir(tmp, ['add', '.']);
    gitInDir(tmp, ['commit', '-m', 'initial 24-subsystem repo']);

    // Land a 2-file PR touching src-sub01 and src-sub10 with NO warm dossier cache on disk
    writeRel(
      tmp,
      'src/sub01/mod.js',
      [
        "const sub03 = require('../sub03/mod');",
        'function dispatchDeploy(cmd) {',
        '  // PR change: forwards raw command without allowlist validation',
        '  return sub03.runDeployCommand(cmd);',
        '}',
        'module.exports = { dispatchDeploy };',
        '',
      ].join('\n')
    );
    writeRel(
      tmp,
      'src/sub10/mod.js',
      [
        "const sub11 = require('../sub11/mod');",
        'function computeBilling(amount) {',
        '  return sub11.roundCurrency(Number(amount) * 1.05);',
        '}',
        'module.exports = { computeBilling };',
        '',
      ].join('\n')
    );
    gitInDir(tmp, ['add', '.']);
    gitInDir(tmp, ['commit', '-m', 'PR modifying sub01 and sub10']);

    const prPlan = planIncrementalPrReview(tmp, {
      baseRef: 'HEAD~1',
      name: 'cold-pr-audit',
      host: 'claude',
      writeArtifacts: true,
    });

    assert.equal(prPlan.stage, 'pr-plan');
    assert.equal(prPlan.routingStrategy, 'diff-neighborhood-first-full-sweep');
    assert.equal(prPlan.prScope.routingStrategy, 'diff-neighborhood-first-full-sweep');

    // Cache summary reflects cold run (0 hits) while scheduling 100% of subsystems (0 skipped, 0 unscheduled)
    assert.equal(prPlan.cacheSummary.warmCachePresent, false);
    assert.equal(prPlan.cacheSummary.totalSubsystems, 24);
    assert.equal(prPlan.cacheSummary.cacheHitCount, 0);
    assert.equal(prPlan.cacheSummary.skippedSubsystemCount, 0);
    assert.equal(prPlan.cacheSummary.uncachedUnchangedCount, 22);
    assert.equal(prPlan.cacheSummary.preservesFullRepoCoverage, true);

    // Coverage projection must be 100% (never dropping to 4.5% on cold PR runs)
    assert.equal(prPlan.coveragePlan.projectedByteCoveragePct, 100);
    assert.equal(prPlan.coveragePlan.preservesFullRepoCoverage, true);
    assert.equal(prPlan.coveragePlan.projectedCoveredFiles, 24);

    // Diff neighborhood = 2 mutated (src-sub01, src-sub10) + 3 1-hop graph neighbors (src-sub02, src-sub03, src-sub11) = 5 priority shards
    assert.deepEqual(prPlan.prScope.mutatedSubsystems, ['src-sub01', 'src-sub10']);
    assert.deepEqual(prPlan.prScope.neighborSubsystems, ['src-sub02', 'src-sub03', 'src-sub11']);
    assert.equal(prPlan.prScope.prioritySubsystems.length, 5);
    assert.equal(prPlan.prScope.baselineSweepSubsystems.length, 19);

    // Stage 1 schedules all 24 shards across 3 waves of 8, with Wave 1 leading with P0 mutated -> P1 neighbors -> P2 baseline
    assert.equal(prPlan.stage1.totalSlices, 24);
    assert.equal(prPlan.stage1.waveCount, 3);
    const allScheduledStage1 = prPlan.stage1.waves.flatMap((w) => w.subsystems);
    assert.equal(allScheduledStage1.length, 24);
    assert.equal(new Set(allScheduledStage1).size, 24);

    // First 2 scheduled shards are P0 mutated; next 3 are P1 1-hop neighbors; remaining 19 are P2 baseline sweep
    assert.deepEqual(new Set(allScheduledStage1.slice(0, 2)), new Set(['src-sub01', 'src-sub10']));
    assert.deepEqual(
      new Set(allScheduledStage1.slice(2, 5)),
      new Set(['src-sub02', 'src-sub03', 'src-sub11'])
    );

    const wave1Members = prPlan.stage1.waves[0].plan.members;
    assert.equal(wave1Members[0].priorityTier, 'mutated');
    assert.equal(wave1Members[1].priorityTier, 'mutated');
    assert.equal(wave1Members[2].priorityTier, 'neighbor');
    assert.equal(wave1Members[3].priorityTier, 'neighbor');
    assert.equal(wave1Members[4].priorityTier, 'neighbor');
    assert.equal(wave1Members[5].priorityTier, 'baseline');
    assert.ok(wave1Members[0].brief.includes('PR Priority Tier: P0-DIFF-MUTATED'));
    assert.ok(wave1Members[2].brief.includes('PR Priority Tier: P1-DIFF-NEIGHBOR'));
    assert.ok(wave1Members[5].brief.includes('PR Priority Tier: P2-COLD-BASELINE-SWEEP'));

    // Stage 2 keeps all 24 subsystems reachable, ordered diff-neighborhood-first
    assert.equal(prPlan.stage2.scopedSubsystems.length, 24);
    assert.deepEqual(
      new Set(prPlan.stage2.scopedSubsystems.slice(0, 5)),
      new Set(['src-sub01', 'src-sub10', 'src-sub02', 'src-sub03', 'src-sub11'])
    );
    assert.ok(prPlan.stage2.scopedSubsystems.includes('src-sub18'));
    assert.ok(prPlan.stage2.scopedSubsystems.includes('src-sub19'));

    // Every generated Stage 1 and Stage 2 prompt on cold pr-plan carries the explicit token-redaction rule
    assert.equal(FUNNEL_BOARD_HYGIENE_DIRECTIVE, EXPECTED_HYGIENE_RULE);
    const coldBriefs = [
      ...collectAllMemberBriefs(prPlan.stage1.waves),
      ...collectAllMemberBriefs(prPlan.stage2.waves),
    ];
    assert.ok(coldBriefs.length > 24);
    for (const brief of coldBriefs) {
      assert.ok(
        brief.includes(EXPECTED_HYGIENE_RULE),
        'Every cold funnel pr-plan wave prompt must include the explicit board token-redaction directive'
      );
    }

    // Persisted on-disk brief files must also preserve the board hygiene rule verbatim
    const persistedBriefPaths = [
      ...(prPlan.stage1.briefFilesWritten || []),
      ...(prPlan.stage2.briefFilesWritten || []),
    ];
    assert.ok(persistedBriefPaths.length > 24);
    for (const relBriefPath of persistedBriefPaths) {
      const diskBrief = fs.readFileSync(path.join(tmp, relBriefPath), 'utf8');
      assert.ok(diskBrief.includes(EXPECTED_HYGIENE_RULE));
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('cold funnel pr-plan CLI emits compact JSON <= 8192 UTF-8 bytes even on 32-subsystem cold repos, and transitions cleanly to warm-cache-incremental once dossiers are ingested', () => {
  const tmp = makeTempDir('cfm-cold-to-warm-pr-');
  try {
    initTestGitRepo(tmp);
    buildColdMultiSubsystemRepo(tmp, 32);
    gitInDir(tmp, ['add', '.']);
    gitInDir(tmp, ['commit', '-m', 'baseline 32 subsystems']);

    // Commit PR #1 (cold cache)
    writeRel(
      tmp,
      'src/sub01/mod.js',
      [
        "const sub03 = require('../sub03/mod');",
        'function dispatchDeploy(cmd) {',
        '  return sub03.runDeployCommand(cmd);',
        '}',
        'module.exports = { dispatchDeploy };',
        '',
      ].join('\n')
    );
    gitInDir(tmp, ['add', '.']);
    gitInDir(tmp, ['commit', '-m', 'PR #1 on cold cache']);

    const cliColdJson = runCli([
      'funnel',
      'pr-plan',
      '--base',
      'HEAD~1',
      '--name',
      'scale-l-audit',
      '--host',
      'claude',
      '--cwd',
      tmp,
      '--json',
    ]);
    assert.equal(cliColdJson.ok, true);
    const byteLen = Buffer.byteLength(cliColdJson.stdout, 'utf8');
    assert.ok(
      byteLen <= MAX_FUNNEL_OUTPUT_BYTES && byteLen <= 8192,
      `Expected cold funnel pr-plan --json <= 8192 bytes, got ${byteLen}`
    );

    const parsedCold = JSON.parse(cliColdJson.stdout);
    assert.equal(parsedCold.routingStrategy, 'diff-neighborhood-first-full-sweep');
    assert.equal(parsedCold.cacheSummary.totalSubsystems, 32);
    assert.equal(parsedCold.cacheSummary.skippedSubsystemCount, 0);
    assert.equal(parsedCold.coveragePlan.projectedByteCoveragePct, 100);
    assert.equal(parsedCold.coveragePlan.preservesFullRepoCoverage, true);
    assert.equal(parsedCold.stage1.totalSlices, 32);
    assert.equal(parsedCold.prScope.prioritySubsystems.length, 3); // src-sub01 + neighbors src-sub02, src-sub03
    assert.equal(parsedCold.prScope.baselineSweepSubsystemCount, 29);

    // Human-readable output includes strategy and baselineSweep count
    const cliColdHuman = runCli([
      'funnel',
      'pr-plan',
      '--base',
      'HEAD~1',
      '--name',
      'scale-l-audit',
      '--host',
      'claude',
      '--cwd',
      tmp,
    ]);
    assert.equal(cliColdHuman.ok, true);
    assert.ok(cliColdHuman.stdout.includes('strategy=diff-neighborhood-first-full-sweep'));
    assert.ok(cliColdHuman.stdout.includes('baselineSweep=29'));

    // Also verify direct capPrPlanOutput ceiling for compact JSON stdout (matching CLI --json)
    const rawColdPlan = planIncrementalPrReview(tmp, {
      baseRef: 'HEAD~1',
      name: 'scale-l-audit',
      host: 'claude',
    });
    const cappedJsonBytes = Buffer.byteLength(
      JSON.stringify(capPrPlanOutput(rawColdPlan, MAX_FUNNEL_OUTPUT_BYTES - 1)) + '\n',
      'utf8'
    );
    assert.ok(cappedJsonBytes <= 8192, `Expected capped pr-plan <= 8192 B, got ${cappedJsonBytes}`);

    // Now simulate completing the cold Stage 1 dossier sweep across all 32 subsystems
    const stage0Now = runStage0Index(tmp, { name: 'scale-l-audit' });
    const s1BoardPath = path.join(tmp, '.crew/flashmob/scale-l-audit-s1/board.md');
    fs.mkdirSync(path.dirname(s1BoardPath), { recursive: true });
    let boardText = appendBoardPost('', 'scale-l-audit-s1', 1, 'coordinator', 'all', 'Roster: @r1 reader');
    let postIdx = 2;
    for (const sub of stage0Now.subsystems) {
      const cov = sub.files.map((f) => `COVERAGE | file=${f.relPath} | lines=1-${f.lines} | mode=full`).join('\n');
      boardText = appendBoardPost(
        boardText,
        'scale-l-audit-s1',
        postIdx,
        'r1-neckbeard',
        'all',
        [
          `DOSSIER | subsystem=${sub.id} | summary=Baseline dossier for ${sub.id} | contracts=validated | invariants=checked`,
          cov,
        ].join('\n')
      );
      postIdx += 1;
    }
    fs.writeFileSync(s1BoardPath, boardText, 'utf8');
    const ingested = ingestStage1Boards(tmp, 'scale-l-audit', [s1BoardPath], stage0Now);
    assert.equal(ingested.totalDossiers, 32);

    // Land PR #2 touching only src-sub10 (1 mutated + 1 neighbor = 2 impacted; 31/32 unchanged treeHash hits!)
    writeRel(
      tmp,
      'src/sub10/mod.js',
      [
        "const sub11 = require('../sub11/mod');",
        'function computeBilling(amount) {',
        '  return sub11.roundCurrency(Number(amount) * 1.1);',
        '}',
        'module.exports = { computeBilling };',
        '',
      ].join('\n')
    );
    gitInDir(tmp, ['add', '.']);
    gitInDir(tmp, ['commit', '-m', 'PR #2 on warm cache']);

    const warmPrPlan = planIncrementalPrReview(tmp, {
      baseRef: 'HEAD~1',
      name: 'scale-l-audit',
      host: 'claude',
    });
    assert.equal(warmPrPlan.routingStrategy, 'warm-cache-incremental');
    assert.equal(warmPrPlan.cacheSummary.warmCachePresent, true);
    assert.equal(warmPrPlan.cacheSummary.skippedSubsystemCount, 31);
    assert.equal(warmPrPlan.stage1.totalSlices, 1);
    assert.deepEqual(warmPrPlan.stage2.scopedSubsystems, ['src-sub10', 'src-sub11']);
    assert.equal(warmPrPlan.coveragePlan.projectedByteCoveragePct, 100);

    // Every generated warm funnel pr-plan wave prompt ALSO carries the explicit token-redaction rule
    const warmBriefs = [
      ...collectAllMemberBriefs(warmPrPlan.stage1.waves),
      ...collectAllMemberBriefs(warmPrPlan.stage2.waves),
    ];
    assert.ok(warmBriefs.length >= 2);
    for (const brief of warmBriefs) {
      assert.ok(
        brief.includes(EXPECTED_HYGIENE_RULE),
        'Every warm funnel pr-plan wave prompt must include the explicit board token-redaction directive'
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('all funnel wave planners (Stage 1, Stage 2, and Stage 3 Verifier, cold and warm) inject the board token-redaction hygiene directive', () => {
  const tmp = makeTempDir('cfm-funnel-hygiene-all-stages-');
  try {
    buildColdMultiSubsystemRepo(tmp, 6);
    const stage0 = runStage0Index(tmp, { name: 'hygiene-audit' });

    const s1Cold = planStage1SubsystemWaves(stage0, {
      name: 'hygiene-audit',
      host: 'claude',
      cwd: tmp,
      useCache: false,
    });
    const s2Cold = planStage2SpecialistWaves(stage0, { dossiers: {} }, {
      name: 'hygiene-audit',
      host: 'claude',
      cwd: tmp,
    });

    // Stage 2 board with a finding to trigger Stage 3 adversarial verifier wave
    const s2BoardPath = path.join(tmp, '.crew/flashmob/hygiene-audit-s2/board.md');
    fs.mkdirSync(path.dirname(s2BoardPath), { recursive: true });
    let s2Board = appendBoardPost('', 'hygiene-audit-s2', 1, 'coordinator', 'all', 'Stage 2 board');
    s2Board = appendBoardPost(
      s2Board,
      'hygiene-audit-s2',
      2,
      'tinfoil-sec',
      'all',
      'FINDING | severity=critical | confidence=high | domain=security | location=src/sub03/mod.js:5 | cwe=CWE-78 | summary=Shell command injection in deploy runner'
    );
    fs.writeFileSync(s2BoardPath, s2Board, 'utf8');

    const s3Plan = planStage3VerifierWave([s2BoardPath], {
      name: 'hygiene-audit',
      host: 'claude',
      cwd: tmp,
    });

    const allStageBriefs = [
      ...collectAllMemberBriefs(s1Cold.waves),
      ...collectAllMemberBriefs(s2Cold.waves),
      ...collectAllMemberBriefs(s3Plan.waves),
    ];
    assert.ok(allStageBriefs.length >= 8);
    for (const brief of allStageBriefs) {
      assert.ok(
        brief.includes(EXPECTED_HYGIENE_RULE),
        'Stage 1, Stage 2, and Stage 3 funnel prompts must all include the board token-redaction rule'
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
