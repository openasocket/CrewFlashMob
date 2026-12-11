'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { planFlashmob, appendBoardPost, parseBoard } = require('../lib/flashmob');
const {
  VALID_OUTCOMES,
  VALID_RUN_SOURCES,
  computeWorkspaceHash,
  buildLiveFlashmobRunId,
  buildLiveSessionRunId,
  recordModelRun,
  listModelRuns,
  summarizeModelPerformance,
  summarizeModelRuns,
  exportModelPerformance,
} = require('../lib/model-profiles');
const { ingestHookEvent } = require('../lib/hq-telemetry');
const {
  recordWaveEventsDeduplicated,
  listWaveEvents,
} = require('../lib/wave-telemetry');
const { routeTaskTopology } = require('../lib/policy-router');
const { runCli } = require('../bin/crew-flashmob');
const { syncAllHarnesses } = require('../scripts/install-all');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function appendNext(boardText, flashmob, from, to, body) {
  const parsed = parseBoard(boardText);
  return appendBoardPost(boardText, flashmob, parsed.posts.length + 1, from, to, body);
}

function writeClaudeTranscript(filePath, { cwd, model, entries }) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const lines = entries.map((e) =>
    JSON.stringify({
      timestamp: e.timestamp,
      cwd,
      message: {
        model,
        usage: {
          input_tokens: e.inputTokens || 0,
          output_tokens: e.outputTokens || 0,
          cache_read_input_tokens: e.cacheReadTokens || 0,
        },
        content: e.content || '',
      },
    })
  );
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
}

test('1. in_progress outcome is strictly excluded from pass rates, VVU, recommendations, and policy-router while tracked in inProgressCount', (t) => {
  assert.ok(VALID_OUTCOMES.includes('in_progress'));
  assert.deepEqual(VALID_RUN_SOURCES, ['benchmark', 'live_flashmob', 'live_session', 'manual']);
  assert.equal(summarizeModelRuns, summarizeModelPerformance);

  const tmpRoot = makeTempDir('cfm-live-inprog-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const env = { ...process.env, HOME: tmpRoot, CREW_CONFIG_DIR: path.join(tmpRoot, 'crew-cfg') };

  // Record 2 completed runs (1 passed, 1 failed -> 50% pass rate)
  recordModelRun(
    {
      runId: 'cmp-1',
      modelId: 'claude-sonnet-4-6',
      harness: 'claude',
      taskType: 'single-slice-bugfix',
      topology: 'single-freehand',
      promptWeight: 'lean',
      success: true,
      score: 100,
      vvu: 2.0,
      wallClockMs: 10000,
      inputTokens: 1000,
      outputTokens: 500,
      costUsd: 0.05,
      runSource: 'benchmark',
    },
    { env }
  );
  recordModelRun(
    {
      runId: 'cmp-2',
      modelId: 'claude-sonnet-4-6',
      harness: 'claude',
      taskType: 'single-slice-bugfix',
      topology: 'flashmob-guided',
      promptWeight: 'guided',
      success: false,
      score: 40,
      vvu: 0,
      wallClockMs: 40000,
      inputTokens: 4000,
      outputTokens: 1500,
      costUsd: 0.25,
      runSource: 'benchmark',
    },
    { env }
  );

  // Record 3 in_progress runs (attempting bogus success/vvu to verify honest accounting)
  for (let i = 1; i <= 3; i += 1) {
    const rec = recordModelRun(
      {
        runId: `live-fm:0123456789abcdef:demo:slice-${i}`,
        modelId: 'claude-sonnet-4-6',
        harness: 'claude',
        taskType: 'single-slice-bugfix',
        topology: 'flashmob-lean',
        promptWeight: 'lean',
        outcome: 'in_progress',
        success: true,
        vvu: 9.5,
        wallClockMs: 5000,
        inputTokens: 2000,
        outputTokens: 400,
        costUsd: 0.04,
        runSource: 'live_flashmob',
        workspaceHash: '0123456789abcdef',
      },
      { env }
    );
    assert.equal(rec.run.outcome, 'in_progress');
    assert.equal(rec.run.success, false);
    assert.equal(rec.run.firstPass, false);
    assert.equal(rec.run.vvu, 0);
    assert.equal(rec.run.failureReason, '');
    assert.equal(rec.run.runSource, 'live_flashmob');
    assert.equal(rec.run.workspaceHash, '0123456789abcdef');
  }

  // Also record a model that ONLY has an in_progress run
  recordModelRun(
    {
      runId: 'live-sess:only-active',
      modelId: 'gpt-5',
      harness: 'codex',
      taskType: 'security-audit',
      topology: 'single-freehand',
      outcome: 'in_progress',
      runSource: 'live_session',
      workspaceHash: 'abcdef0123456789',
    },
    { env }
  );

  const summary = summarizeModelPerformance({ env });
  assert.equal(summary.totalRuns, 2, 'totalRuns must exclude all 4 in_progress rows');
  assert.equal(summary.inProgressCount, 4, 'inProgressCount must track active runs separately');
  assert.equal(summary.modelsTracked, 1, 'gpt-5 with only in_progress rows must not distort byModel');
  assert.equal(summary.byModel[0].modelId, 'claude-sonnet-4-6');
  assert.equal(summary.byModel[0].runs, 2);
  assert.equal(summary.byModel[0].successRate, 50);
  assert.equal(summary.byModel[0].firstPassRate, 50);
  assert.equal(summary.byModel[0].totalVvu, 2);
  assert.equal(summary.byModel[0].inProgressCount, 3);
  assert.equal(
    summary.matrix.some((m) => m.topology === 'flashmob-lean'),
    false,
    'in_progress-only topology must not enter matrix or recommendations'
  );
  assert.equal(
    summary.recommendations.some((r) => r.winner === 'flashmob-lean' || r.loser === 'flashmob-lean'),
    false
  );

  // Policy router ignores in_progress runs too
  const repoDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  const routed = routeTaskTopology({
    cwd: repoDir,
    model: 'gpt-5',
    harness: 'codex',
    taskType: 'security-audit',
    env,
  });
  assert.equal(routed.telemetry.sampleSize, 0, 'policy-router must exclude in_progress runs');

  // CLI `models record` / `models stats` / `models export` accept --source, --workspace-hash, --outcome in_progress
  const cliRec = runCli(
    [
      'models', 'record',
      '--run-id', 'live-sess:cli-active',
      '--model', 'claude-sonnet-4-6',
      '--harness', 'claude',
      '--outcome', 'in_progress',
      '--source', 'manual',
      '--workspace-hash', 'fedcba9876543210',
      '--json',
    ],
    { env }
  );
  assert.equal(cliRec.ok, true);
  const recData = JSON.parse(cliRec.stdout).run;
  assert.equal(recData.outcome, 'in_progress');
  assert.equal(recData.runSource, 'manual');
  assert.equal(recData.workspaceHash, 'fedcba9876543210');

  // Raw filesystem paths rejected for --workspace-hash
  assert.throws(
    () =>
      runCli(
        ['models', 'record', '--model', 'claude-sonnet-4-6', '--workspace-hash', '/Users/secret/repo', '--json'],
        { env }
      ),
    /Invalid --workspace-hash/
  );

  const cliStats = runCli(['models', 'stats', '--source', 'live_flashmob', '--workspace-hash', '0123456789abcdef', '--json'], { env });
  const parsedStats = JSON.parse(cliStats.stdout);
  assert.equal(parsedStats.totalRuns, 0);
  assert.equal(parsedStats.inProgressCount, 3);

  const exportFile = path.join(tmpRoot, 'export.json');
  const cliExport = runCli(['models', 'export', '--out', exportFile, '--source', 'live_flashmob', '--json'], { env });
  assert.equal(cliExport.ok, true);
  const exported = JSON.parse(fs.readFileSync(exportFile, 'utf8'));
  assert.equal(exported.totalRuns, 0);
  assert.equal(exported.inProgressCount, 3);
  assert.equal(exported.runs.length, 3);
  assert.equal(exported.runs[0].runSource, 'live_flashmob');
  assert.equal(exported.runs[0].workspaceHash, '0123456789abcdef');
});

test('2. SQLite migration adds run_source and workspace_hash columns safely, backfills from notes, and rejects raw paths', (t) => {
  let sqlite = null;
  try {
    sqlite = require('node:sqlite');
  } catch {
    t.skip('node:sqlite unavailable');
    return;
  }

  const tmpRoot = makeTempDir('cfm-live-migrate-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const cfgDir = path.join(tmpRoot, 'crew-cfg');
  const telDir = path.join(cfgDir, 'telemetry');
  fs.mkdirSync(telDir, { recursive: true });
  const sqlitePath = path.join(telDir, 'crew-hq.sqlite');

  // Seed legacy 37-column table (without run_source & workspace_hash)
  const db = new sqlite.DatabaseSync(sqlitePath);
  db.exec(`
    CREATE TABLE model_runs (
      run_id TEXT PRIMARY KEY NOT NULL,
      recorded_at TEXT NOT NULL,
      model_id TEXT NOT NULL,
      model_family TEXT NOT NULL,
      model_version TEXT NOT NULL,
      provider TEXT NOT NULL,
      tier TEXT NOT NULL,
      harness TEXT NOT NULL,
      task_type TEXT NOT NULL,
      topology TEXT NOT NULL,
      prompt_weight TEXT NOT NULL,
      slice_count INTEGER NOT NULL,
      success INTEGER NOT NULL,
      first_pass INTEGER NOT NULL,
      score REAL NOT NULL,
      checks_passed INTEGER NOT NULL,
      checks_total INTEGER NOT NULL,
      vvu REAL NOT NULL,
      retries INTEGER NOT NULL,
      rejections INTEGER NOT NULL,
      wall_clock_ms INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL,
      output_tokens INTEGER NOT NULL,
      cached_tokens INTEGER NOT NULL,
      cost_usd REAL NOT NULL,
      notes TEXT NOT NULL,
      pricing_known INTEGER NOT NULL DEFAULT 0,
      tokens_known INTEGER NOT NULL DEFAULT 0,
      outcome TEXT NOT NULL DEFAULT 'failed',
      timed_out INTEGER NOT NULL DEFAULT 0,
      failure_reason TEXT NOT NULL DEFAULT '',
      task_label TEXT NOT NULL DEFAULT '',
      benchmark_id TEXT NOT NULL DEFAULT '',
      persona_id TEXT NOT NULL DEFAULT '',
      lane TEXT NOT NULL DEFAULT '',
      model_fallback INTEGER NOT NULL DEFAULT 0,
      work_domain TEXT NOT NULL DEFAULT ''
    );
  `);
  const ins = db.prepare(`INSERT INTO model_runs VALUES (${Array(37).fill('?').join(', ')})`);
  ins.run(
    'legacy-bench-1', '2026-12-09T09:00:00Z', 'claude-sonnet-4-6', 'claude-sonnet', '4.6', 'anthropic', 'frontier',
    'claude', 'single-slice-bugfix', 'single-freehand', 'lean', 1, 1, 1, 100, 3, 3, 1.0, 0, 0, 12000,
    5000, 1000, 10000, 0.05, 'source=crew-bench taskId=bug1', 1, 1, 'passed', 0, '', 'bug1', 'b1',
    'neckbeard', 'implement', 0, 'software-dev'
  );
  ins.run(
    'live-fm:aabbccddeeff0011:demo', '2026-12-09T10:00:00Z', 'claude-sonnet-4-6', 'claude-sonnet', '4.6', 'anthropic', 'frontier',
    'claude', 'security-audit', 'flashmob-lean', 'lean', 2, 1, 1, 100, 3, 3, 0, 0, 0, 22000,
    8000, 2000, 12000, 0.08, 'source=live_flashmob flashmob=demo workspace=aabbccddeeff0011', 1, 1, 'passed', 0, '', 'demo', '',
    'tinfoil', 'audit', 0, 'security'
  );
  db.close();

  const env = { ...process.env, HOME: tmpRoot, CREW_CONFIG_DIR: cfgDir };
  const listed = listModelRuns({ env });
  assert.equal(listed.runs.length, 2);

  const benchRow = listed.runs.find((r) => r.runId === 'legacy-bench-1');
  assert.equal(benchRow.runSource, 'benchmark');
  assert.equal(benchRow.workspaceHash, '');

  const liveRow = listed.runs.find((r) => r.runId === 'live-fm:aabbccddeeff0011:demo');
  assert.equal(liveRow.runSource, 'live_flashmob');
  assert.equal(liveRow.workspaceHash, 'aabbccddeeff0011');

  // Verify SQLite schema columns exist after migration
  const dbAfter = new sqlite.DatabaseSync(sqlitePath, { open: true, readOnly: true });
  const cols = new Set(dbAfter.prepare('PRAGMA table_info(model_runs)').all().map((c) => c.name));
  assert.ok(cols.has('run_source'));
  assert.ok(cols.has('workspace_hash'));
  dbAfter.close();

  // Privacy: raw path passed into workspaceHash is stripped to ''
  const rawPathRec = recordModelRun(
    {
      runId: 'privacy-check',
      modelId: 'claude-sonnet-4-6',
      harness: 'claude',
      success: true,
      workspaceHash: '/Users/secret/project',
    },
    { env }
  );
  assert.equal(rawPathRec.run.workspaceHash, '');
});

test('3. Idempotent Stop -> SessionEnd -> board audit upserts live FlashMob runs, preserves real model/cost, and deduplicates wave_events', (t) => {
  const tmpRoot = makeTempDir('cfm-live-fm-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const repoDir = path.join(tmpRoot, 'gattdamn');
  const cfgDir = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(repoDir, { recursive: true });
  const env = { ...process.env, HOME: tmpRoot, CREW_CONFIG_DIR: cfgDir };

  const plan = planFlashmob({
    name: 'live-auth-ui',
    host: 'claude',
    slices: [
      {
        id: 'auth-slice',
        lane: 'crypto',
        summary: 'Harden auth middleware',
        owns: ['src/auth/guard.js', 'src/auth/jwt.js'],
        writes: true,
        doneWhen: 'auth tests green',
      },
      {
        id: 'ui-slice',
        lane: 'experience',
        summary: 'Polish login form',
        owns: ['src/ui/login.jsx'],
        writes: true,
        doneWhen: 'a11y checks pass',
      },
    ],
  });

  const fmDir = path.join(repoDir, '.crew', 'flashmob', 'live-auth-ui');
  fs.mkdirSync(fmDir, { recursive: true });
  const planPath = path.join(fmDir, 'plan.json');
  const boardPath = path.join(fmDir, 'board.md');
  fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf8');

  // Also create an OLD stale board (modified 5 hours ago) that MUST be ignored
  const staleDir = path.join(repoDir, '.crew', 'flashmob', 'stale-old-mob');
  fs.mkdirSync(staleDir, { recursive: true });
  const staleBoardPath = path.join(staleDir, 'board.md');
  fs.writeFileSync(staleBoardPath, plan.board.replace(/live-auth-ui/g, 'stale-old-mob'), 'utf8');
  const fiveHoursAgo = new Date(Date.now() - 5 * 60 * 60 * 1000);
  fs.utimesSync(staleBoardPath, fiveHoursAgo, fiveHoursAgo);

  // Stage A: Open board (workers posted, verifiers not done yet) + Stop hook
  let board = plan.board;
  board = appendNext(board, 'live-auth-ui', 'auth-slice', 'coordinator', 'Implemented auth guard');
  board = appendNext(board, 'live-auth-ui', 'ui-slice', 'coordinator', 'Implemented login polish');
  fs.writeFileSync(boardPath, board, 'utf8');

  const txPath = path.join(tmpRoot, 'claude-tx.jsonl');
  const now = Date.now();
  writeClaudeTranscript(txPath, {
    cwd: repoDir,
    model: 'claude-sonnet-4-6',
    entries: [
      { timestamp: new Date(now - 30000).toISOString(), inputTokens: 6000, outputTokens: 1500, cacheReadTokens: 10000, content: '/crew' },
      { timestamp: new Date(now - 5000).toISOString(), inputTokens: 4000, outputTokens: 1500, cacheReadTokens: 10000, content: 'working' },
    ],
  });

  const stopRes1 = ingestHookEvent(
    { session_id: 'sess-live-1', cwd: repoDir, transcript_path: txPath },
    { env, harness: 'claude', event: 'stop', cwd: repoDir }
  );
  assert.equal(stopRes1.ok, true);
  assert.equal(stopRes1.modelRunsRecorded, 2);
  assert.equal(stopRes1.waveEventsRecorded, 0);

  // Repeat Stop hook -> strictly idempotent (still 2 rows)
  ingestHookEvent(
    { session_id: 'sess-live-1', cwd: repoDir, transcript_path: txPath },
    { env, harness: 'claude', event: 'stop', cwd: repoDir }
  );

  const wsHash = computeWorkspaceHash(repoDir);
  assert.match(wsHash, /^[0-9a-f]{16}$/);

  const afterStop = listModelRuns({ env });
  assert.equal(afterStop.runs.length, 2, 'repeated Stop hooks must not duplicate rows or pick up stale boards');
  const authRunStop = afterStop.runs.find((r) => r.runId === buildLiveFlashmobRunId(wsHash, 'live-auth-ui', 'auth-slice'));
  const uiRunStop = afterStop.runs.find((r) => r.runId === buildLiveFlashmobRunId(wsHash, 'live-auth-ui', 'ui-slice'));
  assert.ok(authRunStop && uiRunStop);
  assert.equal(authRunStop.outcome, 'in_progress');
  assert.equal(authRunStop.runSource, 'live_flashmob');
  assert.equal(authRunStop.workspaceHash, wsHash);
  assert.equal(authRunStop.workDomain, 'security');
  assert.equal(authRunStop.modelId, 'claude-sonnet-4-6');
  assert.equal(authRunStop.tokensKnown, true);
  assert.equal(authRunStop.pricingKnown, true);
  assert.ok(authRunStop.costUsd > 0);
  assert.ok(authRunStop.notes.includes(`source=live_flashmob flashmob=live-auth-ui`));
  assert.ok(authRunStop.notes.includes(`workspace=${wsHash}`));
  assert.equal(uiRunStop.workDomain, 'ui-ux');
  assert.equal(uiRunStop.outcome, 'in_progress');

  const summaryMid = summarizeModelPerformance({ env });
  assert.equal(summaryMid.totalRuns, 0);
  assert.equal(summaryMid.inProgressCount, 2);

  // Stage B1: Verifier posts CHANGES REQUESTED on auth-slice -> Stop hook records 'failed' for unresolved rejection
  const authVerifier = plan.members.find((m) => m.kind === 'verifier' && m.checks.includes('auth-slice'));
  const uiVerifier = plan.members.find((m) => m.kind === 'verifier' && m.checks.includes('ui-slice'));
  assert.ok(authVerifier && uiVerifier);

  board = appendNext(board, 'live-auth-ui', authVerifier.handle, 'auth-slice', 'CHANGES REQUESTED: add nonce check');
  fs.writeFileSync(boardPath, board, 'utf8');
  ingestHookEvent(
    { session_id: 'sess-live-1', cwd: repoDir, transcript_path: txPath },
    { env, harness: 'claude', event: 'stop', cwd: repoDir }
  );
  const afterReject = listModelRuns({ env }).runs;
  const authRejected = afterReject.find((r) => r.runId === buildLiveFlashmobRunId(wsHash, 'live-auth-ui', 'auth-slice'));
  assert.equal(authRejected.outcome, 'failed', 'unresolved verifier rejection must record outcome=failed');
  assert.equal(authRejected.success, false);
  assert.equal(authRejected.rejections, 1);

  // Stage B2: auth-slice fixes, then both verifiers APPROVE -> SessionEnd hook transitions to 'passed'
  board = appendNext(board, 'live-auth-ui', 'auth-slice', 'coordinator', 'Added nonce check and tests');
  board = appendNext(board, 'live-auth-ui', authVerifier.handle, 'auth-slice', 'APPROVED: nonce check verified');
  board = appendNext(board, 'live-auth-ui', uiVerifier.handle, 'ui-slice', 'APPROVED: login a11y passes');
  fs.writeFileSync(boardPath, board, 'utf8');

  writeClaudeTranscript(txPath, {
    cwd: repoDir,
    model: 'claude-sonnet-4-6',
    entries: [
      { timestamp: new Date(now - 30000).toISOString(), inputTokens: 6000, outputTokens: 1500, cacheReadTokens: 10000, content: '/crew' },
      { timestamp: new Date(now - 5000).toISOString(), inputTokens: 14000, outputTokens: 4500, cacheReadTokens: 30000, content: 'approved' },
    ],
  });

  const endRes1 = ingestHookEvent(
    { session_id: 'sess-live-1', cwd: repoDir, transcript_path: txPath },
    { env, harness: 'claude', event: 'session-end', cwd: repoDir }
  );
  assert.equal(endRes1.ok, true);
  assert.equal(endRes1.modelRunsRecorded, 2);
  assert.equal(endRes1.waveEventsRecorded, 2, 'auth reject already recorded in Stage B1; auth pass + ui pass = 2 newly added wave events');

  // Repeat SessionEnd -> 0 new wave events, still 2 model_runs
  const endRes2 = ingestHookEvent(
    { session_id: 'sess-live-1', cwd: repoDir, transcript_path: txPath },
    { env, harness: 'claude', event: 'session-end', cwd: repoDir }
  );
  assert.equal(endRes2.waveEventsRecorded, 0);

  const afterEnd = listModelRuns({ env });
  assert.equal(afterEnd.runs.length, 2);
  const authRunEnd = afterEnd.runs.find((r) => r.runId === buildLiveFlashmobRunId(wsHash, 'live-auth-ui', 'auth-slice'));
  const uiRunEnd = afterEnd.runs.find((r) => r.runId === buildLiveFlashmobRunId(wsHash, 'live-auth-ui', 'ui-slice'));
  assert.equal(authRunEnd.outcome, 'passed');
  assert.equal(authRunEnd.success, true);
  assert.equal(authRunEnd.firstPass, false, 'auth-slice had 1 rejection before approval');
  assert.equal(authRunEnd.rejections, 1);
  assert.equal(uiRunEnd.outcome, 'passed');
  assert.equal(uiRunEnd.success, true);
  assert.equal(uiRunEnd.firstPass, true, 'ui-slice passed on first pass');
  assert.equal(uiRunEnd.rejections, 0);
  const savedAuthCost = authRunEnd.costUsd;
  const savedAuthTokens = authRunEnd.inputTokens;
  assert.ok(savedAuthCost > 0 && savedAuthTokens > 0);

  // Stage C: CLI `board audit` runs on the settled board -> preserves metered model/cost/tokens and adds 0 duplicate rows!
  const auditCli = runCli(
    ['board', 'audit', '--file', boardPath, '--plan', planPath, '--cwd', repoDir, '--json'],
    { cwd: repoDir, env }
  );
  assert.equal(auditCli.ok, true);
  assert.equal(JSON.parse(auditCli.stdout).readyToLand, true);

  const afterAudit = listModelRuns({ env });
  assert.equal(afterAudit.runs.length, 2, 'board audit must upsert in place with zero duplicates');
  const authAfterAudit = afterAudit.runs.find((r) => r.runId === authRunEnd.runId);
  assert.equal(authAfterAudit.modelId, 'claude-sonnet-4-6', 'board audit must preserve real hook modelId');
  assert.equal(authAfterAudit.inputTokens, savedAuthTokens, 'board audit must preserve real hook tokens');
  assert.equal(authAfterAudit.costUsd, savedAuthCost, 'board audit must preserve real hook costUsd');

  const waveRows = listWaveEvents({ cwd: repoDir, env }).events;
  assert.equal(waveRows.length, 3, '.local/wave-telemetry.sqlite must have 3 deduplicated verifier events');
  const authWave1 = waveRows.find((e) => e.slice_id === 'auth-slice' && e.wave_number === 1);
  const authWave2 = waveRows.find((e) => e.slice_id === 'auth-slice' && e.wave_number === 2);
  const uiWave1 = waveRows.find((e) => e.slice_id === 'ui-slice' && e.wave_number === 1);
  assert.equal(authWave1.checker_verdict, 'reject');
  assert.equal(authWave2.checker_verdict, 'pass');
  assert.equal(authWave2.retry_count, 1);
  assert.equal(uiWave1.checker_verdict, 'pass');
  assert.equal(uiWave1.files_owned_count, 1);
});

test('4. Non-FlashMob live Crew session upserts deterministic live-sess:<sessionKey> across Stop -> SessionEnd', (t) => {
  const tmpRoot = makeTempDir('cfm-live-sess-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const repoDir = path.join(tmpRoot, 'solo-repo');
  const cfgDir = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(repoDir, { recursive: true });
  const env = { ...process.env, HOME: tmpRoot, CREW_CONFIG_DIR: cfgDir };

  const txPath = path.join(tmpRoot, 'solo-tx.jsonl');
  const now = Date.now();
  writeClaudeTranscript(txPath, {
    cwd: repoDir,
    model: 'claude-opus-4-6',
    entries: [
      { timestamp: new Date(now - 15000).toISOString(), inputTokens: 8000, outputTokens: 2000, cacheReadTokens: 12000, content: 'Running /tinfoil security review' },
    ],
  });

  // Stop -> in_progress
  const stopRes = ingestHookEvent(
    { session_id: 'solo-abc-123', cwd: repoDir, transcript_path: txPath },
    { env, harness: 'claude', event: 'stop', cwd: repoDir }
  );
  assert.equal(stopRes.modelRunsRecorded, 1);
  const mid = listModelRuns({ env }).runs;
  assert.equal(mid.length, 1);
  assert.equal(mid[0].runId, buildLiveSessionRunId('solo-abc-123'));
  assert.equal(mid[0].runSource, 'live_session');
  assert.equal(mid[0].outcome, 'in_progress');
  assert.equal(mid[0].personaId, 'tinfoil');
  assert.equal(mid[0].workDomain, 'security');
  assert.equal(mid[0].workspaceHash, computeWorkspaceHash(repoDir));
  assert.equal(summarizeModelPerformance({ env }).totalRuns, 0);
  assert.equal(summarizeModelPerformance({ env }).inProgressCount, 1);

  // SessionEnd -> transitions same row to passed (still 1 row)
  const endRes = ingestHookEvent(
    { session_id: 'solo-abc-123', cwd: repoDir, transcript_path: txPath },
    { env, harness: 'claude', event: 'session-end', cwd: repoDir }
  );
  assert.equal(endRes.modelRunsRecorded, 1);
  const done = listModelRuns({ env }).runs;
  assert.equal(done.length, 1);
  assert.equal(done[0].outcome, 'passed');
  assert.equal(done[0].success, true);
  assert.equal(summarizeModelPerformance({ env }).totalRuns, 1);
  assert.equal(summarizeModelPerformance({ env }).inProgressCount, 0);
});

test('5. CLI wave ingest-output auto-records deduplicated verifier wave_events and board audit --no-record opts out', (t) => {
  const tmpRoot = makeTempDir('cfm-live-wave-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const repoDir = path.join(tmpRoot, 'app');
  const cfgDir = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(repoDir, { recursive: true });
  const env = { ...process.env, HOME: tmpRoot, CREW_CONFIG_DIR: cfgDir };

  const plan = planFlashmob({
    name: 'single-wave-mob',
    host: 'claude',
    slices: [
      {
        id: 'api-slice',
        lane: 'implement',
        summary: 'Add rate limiter',
        owns: ['src/api/limit.js'],
        writes: true,
        doneWhen: 'tests pass',
      },
    ],
  });
  const fmDir = path.join(repoDir, '.crew', 'flashmob', 'single-wave-mob');
  fs.mkdirSync(fmDir, { recursive: true });
  const planRel = '.crew/flashmob/single-wave-mob/plan.json';
  const boardRel = '.crew/flashmob/single-wave-mob/board.md';
  fs.writeFileSync(path.join(repoDir, planRel), JSON.stringify(plan, null, 2), 'utf8');

  const verifier = plan.members.find((m) => m.kind === 'verifier');
  assert.ok(verifier);

  // 1. Worker posts -> 0 wave events
  runCli(['wave', 'ingest-output', '--file', boardRel, '--plan', planRel, '--from', 'api-slice', '--body', 'Initial draft', '--cwd', repoDir, '--json'], { cwd: repoDir, env });
  assert.equal(listWaveEvents({ cwd: repoDir, env }).events.length, 0);

  // 2. Verifier posts REJECTED -> 1 wave event (wave 1 reject)
  runCli(['wave', 'ingest-output', '--file', boardRel, '--plan', planRel, '--from', verifier.handle, '--to', 'api-slice', '--body', '[REJECTED] Missing burst window', '--cwd', repoDir, '--json'], { cwd: repoDir, env });
  let events = listWaveEvents({ cwd: repoDir, env }).events;
  assert.equal(events.length, 1);
  assert.equal(events[0].wave_number, 1);
  assert.equal(events[0].checker_verdict, 'reject');

  // 3. Worker retries & verifier posts APPROVED -> 2 wave events total (wave 1 reject, wave 2 pass)
  runCli(['wave', 'ingest-output', '--file', boardRel, '--plan', planRel, '--from', 'api-slice', '--body', 'Added burst window', '--cwd', repoDir, '--json'], { cwd: repoDir, env });
  runCli(['wave', 'ingest-output', '--file', boardRel, '--plan', planRel, '--from', verifier.handle, '--to', 'api-slice', '--body', '[APPROVED] All checks pass', '--cwd', repoDir, '--json'], { cwd: repoDir, env });
  events = listWaveEvents({ cwd: repoDir, env }).events;
  assert.equal(events.length, 2);
  assert.equal(events[1].wave_number, 2);
  assert.equal(events[1].checker_verdict, 'pass');

  // 4. Direct deduplicated call + board audit --no-record produce 0 duplicates and --no-record skips model_runs
  const dedupRes = recordWaveEventsDeduplicated(
    [
      {
        flashmob_slug: 'single-wave-mob',
        wave_number: 2,
        slice_id: 'api-slice',
        persona_id: 'neckbeard',
        lane: 'implement',
        checker_handle: verifier.handle,
        worker_model_family: 'claude-sonnet',
        checker_verdict: 'pass',
        files_owned_count: 1,
      },
    ],
    { cwd: repoDir, env }
  );
  assert.equal(dedupRes.recordedCount, 0);
  assert.equal(dedupRes.skippedDuplicates, 1);
  assert.equal(listWaveEvents({ cwd: repoDir, env }).events.length, 2);

  const noRecAudit = runCli(['board', 'audit', '--file', boardRel, '--plan', planRel, '--cwd', repoDir, '--no-record', '--json'], { cwd: repoDir, env });
  assert.equal(noRecAudit.ok, true);
  assert.equal(listModelRuns({ env }).runs.length, 0, '--no-record must skip model_runs recording');

  // Without --no-record, single-slice board audit records board-level runId `live-fm:<hash>:<slug>`
  const recAudit = runCli(['board', 'audit', '--file', boardRel, '--plan', planRel, '--cwd', repoDir, '--json'], { cwd: repoDir, env });
  assert.equal(recAudit.ok, true);
  const runs = listModelRuns({ env }).runs;
  assert.equal(runs.length, 1);
  assert.equal(runs[0].runId, buildLiveFlashmobRunId(computeWorkspaceHash(repoDir), 'single-wave-mob'));
  assert.equal(runs[0].outcome, 'passed');
  assert.equal(runs[0].firstPass, false);
  assert.equal(listWaveEvents({ cwd: repoDir, env }).events.length, 2, 'board audit must not duplicate wave_events');
});

test('6. Symlink fail-closed safety in hook-ingest and install-all hook sync upgrades stale 0.6.0 Claude/Codex/Antigravity hooks', (t) => {
  const tmpRoot = makeTempDir('cfm-live-sync-');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  // 6a. Symlinked .crew/flashmob fails closed without crashing hook-ingest
  const evilRepo = path.join(tmpRoot, 'evil-repo');
  const outsideDir = path.join(tmpRoot, 'outside');
  const cfgDir = path.join(tmpRoot, 'crew-cfg');
  fs.mkdirSync(path.join(evilRepo, '.crew'), { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.symlinkSync(outsideDir, path.join(evilRepo, '.crew', 'flashmob'));
  const hookEnv = { ...process.env, HOME: tmpRoot, CREW_CONFIG_DIR: cfgDir };

  const hookOut = execFileSync(
    process.execPath,
    [path.join(__dirname, '..', 'hooks', 'crew-telemetry-hook.js'), '--harness', 'claude', '--event', 'stop'],
    {
      env: hookEnv,
      input: JSON.stringify({ cwd: evilRepo, session_id: 'sym-test' }),
      encoding: 'utf8',
    }
  );
  assert.equal(hookOut, '');
  assert.equal(listModelRuns({ env: hookEnv }).runs.length, 0);

  // 6b. install-all replaces stale 0.6.0 Claude cache & updates Stop/SessionEnd hooks + Codex notify + Antigravity bundle
  const fakeHome = path.join(tmpRoot, 'fake-home');
  const staleClaudeCache = path.join(fakeHome, '.claude', 'plugins', 'cache', 'crew-flashmob', 'crew-flashmob', '0.6.0');
  fs.mkdirSync(staleClaudeCache, { recursive: true });
  fs.writeFileSync(path.join(staleClaudeCache, 'stale.txt'), 'old', 'utf8');
  fs.writeFileSync(
    path.join(fakeHome, '.claude', 'settings.json'),
    JSON.stringify({
      hooks: {
        Stop: [{ hooks: [{ type: 'command', command: `node "${staleClaudeCache}/hooks/crew-telemetry-hook.js" --harness claude --event stop` }] }],
      },
    }),
    'utf8'
  );
  fs.mkdirSync(path.join(fakeHome, '.codex'), { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.gemini', 'config', 'plugins'), { recursive: true });

  const syncEnv = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    CLAUDE_CONFIG_DIR: path.join(fakeHome, '.claude'),
    CODEX_HOME: path.join(fakeHome, '.codex'),
    CREW_CONFIG_DIR: path.join(fakeHome, '.config', 'crew'),
  };
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  const syncRes = syncAllHarnesses({
    env: syncEnv,
    autoPull: false,
    harnesses: ['claude', 'codex', 'antigravity'],
  });
  assert.equal(syncRes.version, pkg.version);
  assert.equal(fs.existsSync(staleClaudeCache), false, 'stale 0.6.0 Claude cache must be pruned');
  const newClaudeHook = path.join(fakeHome, '.claude', 'plugins', 'cache', 'crew-flashmob', 'crew-flashmob', pkg.version, 'hooks', 'crew-telemetry-hook.js');
  assert.equal(fs.existsSync(newClaudeHook), true);

  const claudeSettings = JSON.parse(fs.readFileSync(path.join(fakeHome, '.claude', 'settings.json'), 'utf8'));
  const stopCmd = claudeSettings.hooks.Stop.find((e) => e.hooks[0].command.includes('crew-telemetry-hook.js')).hooks[0].command;
  const endCmd = claudeSettings.hooks.SessionEnd.find((e) => e.hooks[0].command.includes('crew-telemetry-hook.js')).hooks[0].command;
  assert.ok(stopCmd.includes(pkg.version) && !stopCmd.includes('0.6.0'));
  assert.ok(endCmd.includes(pkg.version) && !endCmd.includes('0.6.0'));

  const codexToml = fs.readFileSync(path.join(fakeHome, '.codex', 'config.toml'), 'utf8');
  assert.ok(codexToml.includes(pkg.version) && codexToml.includes('crew-telemetry-hook.js'));

  const agyHook = path.join(fakeHome, '.gemini', 'config', 'plugins', 'crew-flashmob', 'hooks', 'crew-telemetry-hook.js');
  const agyHqLib = path.join(fakeHome, '.gemini', 'config', 'plugins', 'crew-flashmob', 'lib', 'hq-telemetry.js');
  assert.equal(fs.existsSync(agyHook), true);
  assert.equal(fs.existsSync(agyHqLib), true);
});
