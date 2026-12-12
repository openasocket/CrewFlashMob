'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const { spawnSync } = require('node:child_process');

const { runCli } = require('../bin/crew-flashmob');
const { appendBoardPost, parseBoard } = require('../lib/flashmob');
const {
  MAX_CLI_JSON_BYTES,
  readTurnCapConfig,
  updateTurnCapConfig,
  promptTurnCapDecision,
  loadAuditCheckpoint,
  buildAuditResumePlan,
} = require('../lib/turn-cap-control');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');

function makeTempWorkspace(prefix = 'cfm-turncap-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cfgDir = path.join(dir, 'crew-cfg');
  const env = { ...process.env, HOME: dir, CREW_CONFIG_DIR: cfgDir };
  delete env.CREW_TURN_CAP_DEFAULT_QUIT;
  delete env.CREW_TURN_CAP_TIMEOUT_SEC;
  delete env.CREW_TURN_CAP_RAISE_STEP;
  return { dir, cfgDir, env };
}

test('1. turn-cap config defaults to default_quit=true, persists atomically at 0o600, and honors CLI + env overrides', () => {
  const { dir, cfgDir, env } = makeTempWorkspace('cfm-tc-cfg-');
  try {
    const def = readTurnCapConfig(env);
    assert.equal(def.default_quit, true);
    assert.equal(def.promptTimeoutSeconds, 60);
    assert.equal(def.raiseStepTurns, 30);
    assert.equal(def.maxCapTurns, 500);

    const cliSet = runCli(
      ['turn-cap', 'config', '--default-quit', 'false', '--timeout', '15', '--raise-step', '25', '--max-cap', '150', '--json'],
      { cwd: dir, env }
    );
    assert.equal(cliSet.ok, true);
    const parsed = JSON.parse(cliSet.stdout);
    assert.equal(parsed.config.default_quit, false);
    assert.equal(parsed.config.promptTimeoutSeconds, 15);
    assert.equal(parsed.config.raiseStepTurns, 25);
    assert.equal(parsed.config.maxCapTurns, 150);

    const cfgPath = path.join(cfgDir, 'turn-cap.json');
    assert.ok(fs.existsSync(cfgPath));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
    }

    // Env override takes precedence without mutating persisted file
    const envOverride = readTurnCapConfig({ ...env, CREW_TURN_CAP_DEFAULT_QUIT: 'true', CREW_TURN_CAP_TIMEOUT_SEC: '45' });
    assert.equal(envOverride.default_quit, true);
    assert.equal(envOverride.promptTimeoutSeconds, 45);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. timed turn-cap prompt handles accept, custom cap, re-prompt on invalid number, quit, and timer expiry under default_quit true/false', async () => {
  const { dir, env } = makeTempWorkspace('cfm-tc-prompt-');
  try {
    // 2a. Timer expires with default_quit=true -> stops cleanly
    const in1 = new PassThrough();
    const out1 = [];
    const resTimeoutQuit = await promptTurnCapDecision({
      handle: 'tinfoil-audit',
      currentTurns: 60,
      currentLimit: 60,
      remaining: 'src/billing.js',
      timeoutMs: 40,
      input: in1,
      output: { write: (s) => out1.push(s) },
      env,
    });
    assert.equal(resTimeoutQuit.decision, 'stop');
    assert.equal(resTimeoutQuit.timedOut, true);
    assert.equal(resTimeoutQuit.default_quit, true);
    assert.equal(resTimeoutQuit.reason, 'timeout_default_quit');
    assert.match(out1.join(''), /TURN CAP ALERT/);
    assert.match(out1.join(''), /default_quit=true/);

    // 2b. Timer expires with default_quit=false -> auto-raises by raiseStepTurns (60 -> 90)
    updateTurnCapConfig({ default_quit: false, raiseStepTurns: 30 }, env);
    const in2 = new PassThrough();
    const resTimeoutRaise = await promptTurnCapDecision({
      handle: 'tinfoil-audit',
      currentTurns: 60,
      currentLimit: 60,
      timeoutMs: 40,
      input: in2,
      output: { write: () => {} },
      env,
    });
    assert.equal(resTimeoutRaise.decision, 'raise');
    assert.equal(resTimeoutRaise.newMaxTurns, 90);
    assert.equal(resTimeoutRaise.timedOut, true);
    assert.equal(resTimeoutRaise.default_quit, false);
    assert.equal(resTimeoutRaise.reason, 'timeout_auto_raise');

    // 2c. User accepts raised cap ("y") before timer expires
    updateTurnCapConfig({ default_quit: true }, env);
    const in3 = new PassThrough();
    const pAccept = promptTurnCapDecision({
      handle: 'neckbeard-audit',
      currentTurns: 60,
      currentLimit: 60,
      timeoutMs: 2000,
      input: in3,
      output: { write: () => {} },
      env,
    });
    in3.write('y\n');
    const resAccept = await pAccept;
    assert.equal(resAccept.decision, 'raise');
    assert.equal(resAccept.newMaxTurns, 90);
    assert.equal(resAccept.timedOut, false);
    assert.equal(resAccept.reason, 'user_accepted_raise');

    // 2d. User enters too-low custom cap first (50 <= 60), gets re-prompted, then enters 115
    const in4 = new PassThrough();
    const out4 = [];
    const pCustom = promptTurnCapDecision({
      handle: 'neckbeard-audit',
      currentTurns: 60,
      currentLimit: 60,
      timeoutMs: 2000,
      input: in4,
      output: { write: (s) => out4.push(s) },
      env,
    });
    in4.write('50\n115\n');
    const resCustom = await pCustom;
    assert.equal(resCustom.decision, 'raise');
    assert.equal(resCustom.newMaxTurns, 115);
    assert.equal(resCustom.reason, 'user_custom_cap');
    assert.match(out4.join(''), /must be greater than current limit 60/);

    // 2e. User explicitly quits ("q")
    const in5 = new PassThrough();
    const pQuit = promptTurnCapDecision({
      handle: 'edgelord-audit',
      currentTurns: 80,
      currentLimit: 80,
      timeoutMs: 2000,
      input: in5,
      output: { write: () => {} },
      env,
    });
    in5.write('q\n');
    const resQuit = await pQuit;
    assert.equal(resQuit.decision, 'stop');
    assert.equal(resQuit.timedOut, false);
    assert.equal(resQuit.reason, 'user_stopped');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. end-to-end turn-cap timeout -> stop & checkpoint -> zero-redo audit-resume -> full report preserves all disk work', () => {
  const { dir, env } = makeTempWorkspace('cfm-tc-resume-');
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'auth.js'), 'exports.login = (u) => u;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'billing.js'), 'exports.charge = (n) => n;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'export.js'), 'exports.dump = () => [];\n', 'utf8');

    // Step 1: audit-plan --write-artifacts persists .crew/audit/demo-audit/plan.json, checkpoint.json, and seeded board
    const planCli = runCli(
      [
        'audit-plan',
        '--name',
        'demo-audit',
        '--cwd',
        dir,
        '--host',
        'claude',
        '--architecture',
        'flat',
        '--personas',
        'tinfoil,neckbeard,edgelord',
        '--write-artifacts',
        '--json',
      ],
      { cwd: dir, env }
    );
    assert.equal(planCli.ok, true);
    const auditPlan = JSON.parse(planCli.stdout);
    assert.equal(auditPlan.planPath, '.crew/audit/demo-audit/plan.json');
    assert.equal(auditPlan.checkpointPath, '.crew/audit/demo-audit/checkpoint.json');
    assert.ok(fs.existsSync(path.join(dir, auditPlan.planPath)));
    assert.ok(fs.existsSync(path.join(dir, auditPlan.checkpointPath)));

    const boardRel = auditPlan.waves[0].boardPath;
    const boardAbs = path.join(dir, boardRel);
    assert.ok(fs.existsSync(boardAbs), 'seeded wave board must exist on disk');

    // Step 2: Simulate partial progress before turn-cap stop:
    //   - tinfoil-audit finishes cleanly (FINDING + COVERAGE)
    //   - neckbeard-audit covers src/auth.js then hits turn cap with src/billing.js remaining
    //   - edgelord-audit has not started yet
    let boardText = fs.readFileSync(boardAbs, 'utf8');
    boardText = appendBoardPost(
      boardText,
      auditPlan.waves[0].flashmob,
      parseBoard(boardText).posts.length + 1,
      'tinfoil-audit',
      'coordinator',
      [
        'FINDING | severity=high | bucket=security | risk=breach | title=Missing auth check | location=src/auth.js:1 | evidence=login returns raw user | recommendation=verify session',
        'COVERAGE | file=src/auth.js | lines=all | mode=full',
      ].join('\n')
    );
    boardText = appendBoardPost(
      boardText,
      auditPlan.waves[0].flashmob,
      parseBoard(boardText).posts.length + 1,
      'neckbeard-audit',
      'coordinator',
      [
        'COVERAGE | file=src/auth.js | lines=all | mode=full',
        'TURN_CAP_HIT | handle=neckbeard-audit | turns=60 | limit=60 | remaining=src/billing.js',
      ].join('\n')
    );
    fs.writeFileSync(boardAbs, boardText, 'utf8');

    // Step 3: `wave next` surfaces turnCapAlerts + turnCapPolicy (default_quit, promptCommand, resumeCommand)
    const waveNextCli = runCli(
      ['wave', 'next', '--cwd', dir, '--file', boardRel, '--plan', auditPlan.planPath, '--json'],
      { cwd: dir, env }
    );
    const waveNextJson = JSON.parse(waveNextCli.stdout);
    assert.ok(Array.isArray(waveNextJson.turnCapAlerts) && waveNextJson.turnCapAlerts.length === 1);
    assert.equal(waveNextJson.turnCapPolicy.default_quit, true);
    assert.equal(waveNextJson.turnCapPolicy.suggestedMaxTurns, 90);
    assert.match(waveNextJson.turnCapPolicy.promptCommand, /turn-cap prompt/);
    assert.match(waveNextJson.turnCapPolicy.resumeCommand, /audit-resume --name demo-audit/);

    // Step 4: Subprocess `turn-cap prompt` with non-interactive / default_quit=true stops cleanly (exit 2) & checkpoints to disk
    const promptProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'turn-cap',
        'prompt',
        '--cwd',
        dir,
        '--name',
        'demo-audit',
        '--handle',
        'neckbeard-audit',
        '--turns',
        '60',
        '--limit',
        '60',
        '--remaining',
        'src/billing.js',
        '--non-interactive',
        '--json',
      ],
      { cwd: dir, env, encoding: 'utf8' }
    );
    assert.equal(promptProc.status, 2, `expected exit 2 on stop, stderr=${promptProc.stderr}`);
    const promptOut = JSON.parse(promptProc.stdout);
    assert.equal(promptOut.decision, 'stop');
    assert.equal(promptOut.default_quit, true);
    assert.equal(promptOut.checkpointPath, '.crew/audit/demo-audit/checkpoint.json');
    assert.match(promptOut.resumeCommand, /audit-resume --name demo-audit --max-turns 90/);

    const savedCkpt = loadAuditCheckpoint(dir, 'demo-audit');
    assert.ok(savedCkpt);
    assert.ok(savedCkpt.completedHandles.includes('tinfoil-audit'));
    assert.ok(savedCkpt.partialHandles.includes('neckbeard-audit'));
    assert.ok(savedCkpt.pendingHandles.includes('edgelord-audit'));
    assert.equal(savedCkpt.totalFindingsOnDisk, 1);

    // Step 5: `audit-resume` skips completed tinfoil-audit, creates continuation brief for neckbeard-audit with raised cap,
    //         and keeps pending edgelord-audit — zero redone work!
    const resumeCli = runCli(['audit-resume', '--cwd', dir, '--name', 'demo-audit', '--json'], { cwd: dir, env });
    assert.equal(resumeCli.ok, true);
    assert.ok(Buffer.byteLength(resumeCli.stdout, 'utf8') <= MAX_CLI_JSON_BYTES);

    const fullResume = buildAuditResumePlan({ cwd: dir, name: 'demo-audit', env });
    assert.equal(fullResume.status, 'ready_to_resume');
    assert.equal(fullResume.completedCount, 1);
    assert.equal(fullResume.recommendedMaxTurns, 90);
    assert.equal(fullResume.totalFindingsPreservedOnDisk, 1);
    assert.ok(Array.isArray(fullResume.waves[0].members));

    const resumedHandles = fullResume.waves[0].members.map((m) => m.handle);
    assert.equal(resumedHandles.includes('tinfoil-audit'), false, 'completed agent must be skipped on resume');
    assert.ok(resumedHandles.includes('neckbeard-audit'));
    assert.ok(resumedHandles.includes('edgelord-audit'));

    const nb = fullResume.waves[0].members.find((m) => m.handle === 'neckbeard-audit');
    assert.equal(nb.resumeState, 'continuation_after_turn_cap');
    assert.equal(nb.recommendedMaxTurns, 90);
    assert.ok(nb.alreadyCoveredTargets.includes('src/auth.js:all'));
    assert.ok(nb.remainingTargets.includes('src/billing.js'));
    assert.match(nb.brief, /Already covered on disk \(DO NOT re-read\): src\/auth\.js:all/);
    assert.match(nb.brief, /Remaining uncovered targets to inspect:.*src\/billing\.js/);

    // Step 6: Resumed agents finish and append to the SAME board; report aggregates pre-pause + resumed findings
    for (const m of fullResume.waves[0].members) {
      boardText = appendBoardPost(
        boardText,
        auditPlan.waves[0].flashmob,
        parseBoard(boardText).posts.length + 1,
        m.handle,
        'coordinator',
        m.handle === 'neckbeard-audit'
          ? [
              'FINDING | severity=medium | bucket=maintainability | risk=rework | title=Unvalidated billing amount | location=src/billing.js:1 | evidence=charge accepts NaN | recommendation=validate finite number',
              'COVERAGE | file=src/billing.js | lines=all | mode=full',
            ].join('\n')
          : 'NO_FINDINGS\nCOVERAGE | file=src/export.js | lines=all | mode=full'
      );
    }
    fs.writeFileSync(boardAbs, boardText, 'utf8');

    const postResume = buildAuditResumePlan({ cwd: dir, name: 'demo-audit', env });
    assert.equal(postResume.status, 'completed');
    assert.equal(postResume.remainingAgentCount, 0);

    const reportRes = runCli(['report', '--cwd', dir, '--boards', boardRel, '--json'], { cwd: dir, env });
    assert.equal(reportRes.ok, true);
    const reportJson = JSON.parse(reportRes.stdout);
    assert.equal(reportJson.severityCounts.total, 2, 'report must include both pre-pause and post-resume findings');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. red-team: symlinked turn-cap.json, symlinked checkpoint, and path traversal fail closed', () => {
  const { dir, cfgDir, env } = makeTempWorkspace('cfm-tc-sec-');
  try {
    if (process.platform !== 'win32') {
      fs.mkdirSync(cfgDir, { recursive: true });
      const outside = path.join(dir, 'outside.json');
      fs.writeFileSync(outside, '{"default_quit":false}', 'utf8');
      const symCfg = path.join(cfgDir, 'turn-cap.json');
      fs.symlinkSync(outside, symCfg);
      assert.throws(() => readTurnCapConfig(env), /symlink/i);
      assert.throws(() => updateTurnCapConfig({ default_quit: true }, env), /symlink/i);
      fs.unlinkSync(symCfg);
    }
    assert.throws(
      () => buildAuditResumePlan({ cwd: dir, planPath: '../escape.json', env }),
      /traversal|outside/i
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. empirically calibrated work-volume turn sizing anchors Maestro-class repos as Medium and scales across Small/Medium/Large/XL for docs, data, mixed, and code corpora', () => {
  const { computeWorkAnchoredTurnBudget } = require('../lib/harness');
  const { dir, env } = makeTempWorkspace('cfm-tc-size-');
  try {
    // Non-code document corpora (1.0x): clean real-world Small / Medium / Large / XLarge tiers
    const docSmall = computeWorkAnchoredTurnBudget({ role: 'audit', bytes: 2 * 1024 * 1024, fileCount: 120, corpusKind: 'documents' });
    const docMedium = computeWorkAnchoredTurnBudget({ role: 'audit', bytes: 25 * 1024 * 1024, fileCount: 2500, corpusKind: 'documents' });
    const docLarge = computeWorkAnchoredTurnBudget({ role: 'audit', bytes: 120 * 1024 * 1024, fileCount: 14000, corpusKind: 'documents' });
    const docXL = computeWorkAnchoredTurnBudget({ role: 'audit', bytes: 320 * 1024 * 1024, fileCount: 35000, corpusKind: 'documents' });
    assert.equal(docSmall.tier, 'small');
    assert.equal(docMedium.tier, 'medium');
    assert.equal(docLarge.tier, 'large');
    assert.equal(docXL.tier, 'xlarge');
    assert.equal(docSmall.recommendedMaxTurns, 60);
    assert.equal(docMedium.recommendedMaxTurns, 95);
    assert.equal(docLarge.recommendedMaxTurns, 140);
    assert.equal(docXL.recommendedMaxTurns, 190);

    // Real-world GitHub anchors:
    // - CrewFlashMob (~5.2 MiB, 233 files) -> small
    const crewFlashMob = computeWorkAnchoredTurnBudget({ role: 'audit', bytes: 5.2 * 1024 * 1024, fileCount: 233, corpusKind: 'code', hasTrustBoundary: true });
    assert.equal(crewFlashMob.tier, 'small');
    assert.equal(crewFlashMob.recommendedMaxTurns, 90); // ceil((60*1.2 + 15)/5)*5 = 90

    // - RunMaestro/Maestro (57.4 MiB, 6,259 files) -> medium (with 256 KiB dense slice + trust boundary)
    const maestroJob = computeWorkAnchoredTurnBudget({
      role: 'audit',
      bytes: 256 * 1024,
      fileCount: 24,
      totalJobBytes: 57.4 * 1024 * 1024,
      totalJobFiles: 6259,
      corpusKind: 'code',
      hasTrustBoundary: true,
    });
    assert.equal(maestroJob.tier, 'medium');
    assert.equal(maestroJob.shardDensityBoost, 25);
    assert.equal(maestroJob.trustBoundaryBoost, 15);
    assert.equal(maestroJob.recommendedMaxTurns, 155); // ceil((95*1.2 + 15 + 25)/5)*5 = 155

    // - Grafana/Sentry (120 MiB, 25,925 files) -> large
    const grafanaJob = computeWorkAnchoredTurnBudget({
      role: 'audit',
      bytes: 120 * 1024 * 1024,
      fileCount: 25925,
      corpusKind: 'code',
      hasTrustBoundary: true,
    });
    assert.equal(grafanaJob.tier, 'large');
    assert.equal(grafanaJob.recommendedMaxTurns, 185); // ceil((140*1.2 + 15)/5)*5 = 185

    // - VS Code / PostHog (256-543 MiB, 22k-54k files) -> xlarge
    const vscodeJob = computeWorkAnchoredTurnBudget({
      role: 'audit',
      bytes: 256 * 1024 * 1024,
      fileCount: 22612,
      corpusKind: 'code',
      hasTrustBoundary: true,
    });
    assert.equal(vscodeJob.tier, 'xlarge');
    assert.equal(vscodeJob.recommendedMaxTurns, 245); // ceil((190*1.2 + 15)/5)*5 = 245

    // Item/file count alone promotes tier even when bytes are smaller (e.g., 12,000 small data/log records)
    const manyDataFiles = computeWorkAnchoredTurnBudget({ role: 'audit', bytes: 20 * 1024 * 1024, fileCount: 12000, corpusKind: 'data' });
    assert.equal(manyDataFiles.tier, 'large');
    assert.equal(manyDataFiles.recommendedMaxTurns, 150); // ceil((140*1.05)/5)*5 = 150

    // CLI `turn-cap size` scans a real non-code document folder vs explicit --bytes/--files
    const docsDir = path.join(dir, 'policies');
    fs.mkdirSync(docsDir, { recursive: true });
    for (let i = 1; i <= 14; i += 1) {
      fs.writeFileSync(path.join(docsDir, `policy-${i}.md`), `# Policy ${i}\n${'Clause text.\n'.repeat(200)}`, 'utf8');
    }
    const cliDocsSize = runCli(['turn-cap', 'size', '--cwd', dir, '--target', 'policies', '--json'], { cwd: dir, env });
    assert.equal(cliDocsSize.ok, true);
    const docsBudget = JSON.parse(cliDocsSize.stdout);
    assert.equal(docsBudget.corpusKind, 'documents');
    assert.equal(docsBudget.tier, 'small');
    assert.equal(docsBudget.recommendedMaxTurns, 60);

    const cliMaestroSize = runCli(
      ['turn-cap', 'size', '--bytes', String(57 * 1024 * 1024), '--files', '6259', '--corpus', 'code', '--role', 'audit', '--trust-boundary', '--json'],
      { cwd: dir, env }
    );
    assert.equal(cliMaestroSize.ok, true);
    const maestroCliBudget = JSON.parse(cliMaestroSize.stdout);
    assert.equal(maestroCliBudget.tier, 'medium');
    assert.equal(maestroCliBudget.recommendedMaxTurns, 130); // ceil((95*1.2 + 15)/5)*5 = 130

    // Solo mode (`--role solo`) and greenfield large builds NEVER drop to tiny 20-50 turn caps
    const soloSmallCode = computeWorkAnchoredTurnBudget({ role: 'solo', bytes: 2 * 1024 * 1024, fileCount: 150, corpusKind: 'code' });
    assert.equal(soloSmallCode.recommendedMaxTurns, 120); // 100 * 1.2
    const soloMaestro = computeWorkAnchoredTurnBudget({ role: 'solo', bytes: 57 * 1024 * 1024, fileCount: 6259, corpusKind: 'code', hasTrustBoundary: true });
    assert.equal(soloMaestro.recommendedMaxTurns, 210); // ceil((160*1.2 + 15)/5)*5 = 210

    const greenfieldWorker = computeWorkAnchoredTurnBudget({
      role: 'worker',
      bytes: 1024,
      fileCount: 1,
      corpusKind: 'code',
      isGreenfield: true,
      multiSurface: true,
      sliceCount: 4,
    });
    assert.equal(greenfieldWorker.tier, 'large');
    assert.equal(greenfieldWorker.scopeFloorApplied, true);
    assert.equal(greenfieldWorker.recommendedMaxTurns, 230); // ceil((190*1.2)/5)*5 = 230

    // Build plans (`planFlashmob` / `crew-flashmob plan`) emit recommendedMaxTurns on plan + members + briefs
    const { planFlashmob } = require('../lib/flashmob');
    const buildPlan = planFlashmob({
      name: 'full-web-build',
      host: 'claude',
      slices: [
        { id: 'backend-api', lane: 'implement', summary: 'Build web application REST API from scratch', owns: ['src/api/server.ts', 'src/api/routes.ts'], writes: true, doneWhen: 'tests pass' },
        { id: 'web-ui', lane: 'experience', summary: 'Build dashboard UI views', owns: ['src/ui/App.tsx', 'src/ui/Dashboard.tsx'], writes: true, doneWhen: 'ui renders' },
        { id: 'auth-layer', lane: 'implement', summary: 'Implement session auth', owns: ['src/auth/session.ts', 'src/auth/guard.ts'], writes: true, doneWhen: 'auth tests pass' },
        { id: 'infra-cfg', lane: 'infra', summary: 'Add Docker and CI config', owns: ['Dockerfile', '.github/workflows/ci.yml'], writes: true, doneWhen: 'build passes' },
      ],
    });
    assert.equal(buildPlan.recommendedMaxTurns, 230);
    const writerMember = buildPlan.members.find((m) => m.handle === 'backend-api');
    assert.equal(writerMember.recommendedMaxTurns, 230);
    assert.match(writerMember.brief, /Turn budget: recommendedMaxTurns=230/);

    // Policy router emits generous recommendedMaxTurns for BOTH solo mode (`single-freehand`) and greenfield builds
    const { routeTaskTopology } = require('../lib/policy-router');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'util.js'), 'exports.x = 1;\n', 'utf8');
    const soloRoute = routeTaskTopology({ cwd: dir, taskType: 'bugfix', files: ['src/util.js'], env });
    assert.equal(soloRoute.recommendedTopology, 'single-freehand');
    assert.ok(soloRoute.recommendedMaxTurns >= 100, `solo mode must never have tiny turn cap, got ${soloRoute.recommendedMaxTurns}`);
    assert.ok(soloRoute.turnBudgets && soloRoute.turnBudgets.solo >= 100 && soloRoute.turnBudgets.hardMax === 500);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
