'use strict';
/**
 * Verification Suite for Cross-Process Config Locking, Non-TTY / Unattended
 * Auto Run Safety, Cross-Provider Live Telemetry Parity, and Standalone
 * One-Shot Scaffolding (`plan --write-artifacts` + `board init`).
 *
 * Explicitly verifies 100% standalone operation across all harnesses without
 * Maestro installed or running.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { PassThrough } = require('node:stream');

const {
  loadUserModelProfiles,
  saveUserModelProfile,
  listModelRuns,
} = require('../lib/model-profiles');
const {
  readTurnCapConfig,
  updateTurnCapConfig,
  promptTurnCapDecision,
} = require('../lib/turn-cap-control');
const {
  readUserStyleProfile,
  saveUserStyleProfile,
} = require('../lib/user-style');
const {
  resolveAutoUpdatePaths,
  readAutoUpdateState,
  updateAutoUpdateConfig,
} = require('../lib/auto-update');
const { extractBoardLiveTelemetry } = require('../lib/hq-telemetry');
const { runCli } = require('../bin/crew-flashmob');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');

function makeTempEnv(prefix = 'cfm-parity-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cfgDir = path.join(dir, 'crew-cfg');
  fs.mkdirSync(cfgDir, { recursive: true });
  const env = {
    ...process.env,
    CREW_CONFIG_DIR: cfgDir,
    CREW_AUTO_UPDATE: '0',
    CREW_ENCLAVE: '1',
  };
  // Explicitly strip any Maestro or harness env vars so standalone mode is guaranteed
  delete env.MAESTRO_AGENT_ID;
  delete env.CREW_AUTORUN;
  delete env.CREW_NON_INTERACTIVE;
  delete env.CREW_HARNESS;
  delete env.CREW_MODEL;
  delete env.CLAUDECODE;
  delete env.CODEX_THREAD_ID;
  delete env.ANTIGRAVITY_SESSION_ID;
  return { dir, cfgDir, env };
}

function spawnNodeAsync(args, { cwd = process.cwd(), env = process.env, input = null, keepStdinOpen = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
    if (input !== null) {
      child.stdin.write(input, 'utf8');
    }
    if (!keepStdinOpen) {
      child.stdin.end();
    }
  });
}

test('1. Cross-process <targetPath>.lock serializes concurrent config writes and keeps auto-update.json.lock independent of auto-update.lock', async () => {
  const { dir, cfgDir, env } = makeTempEnv('cfm-lock-');
  try {
    // 1a. Concurrent multi-process saveUserModelProfile loses 0 keys
    const workerScript = `
      const { saveUserModelProfile } = require(${JSON.stringify(path.resolve(__dirname, '..', 'lib', 'model-profiles.js'))});
      const key = process.argv[1];
      saveUserModelProfile(key, { promptWeight: 'lean' });
    `;
    const keys = ['model-a', 'model-b', 'model-c', 'model-d', 'model-e', 'model-f'];
    const runs = await Promise.all(
      keys.map((k) => spawnNodeAsync(['-e', workerScript, k], { env }))
    );
    for (const r of runs) {
      assert.equal(r.code, 0, `Concurrent model-profiles writer failed: ${r.stderr}`);
    }
    const store = loadUserModelProfiles({ env });
    for (const k of keys) {
      assert.ok(store.profiles[k], `Missing concurrently written key ${k}`);
      assert.equal(store.profiles[k].promptWeight, 'lean');
    }
    assert.equal(fs.existsSync(path.join(cfgDir, 'model-profiles.json.lock')), false, 'lockfile must be cleaned up');

    // 1b. Holding an active 5-min auto-update.lock lease does NOT block updateAutoUpdateConfig (uses auto-update.json.lock)
    const { lockPath, statePath } = resolveAutoUpdatePaths(env);
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { mode: 0o600 });
    const updated = updateAutoUpdateConfig({ intervalHours: 24, updatePersonas: false }, { env });
    assert.equal(updated.intervalHours, 24);
    assert.equal(updated.updatePersonas, false);
    assert.equal(readAutoUpdateState({ env }).intervalHours, 24);
    assert.equal(fs.existsSync(`${statePath}.lock`), false, 'auto-update.json.lock must be released');
    fs.unlinkSync(lockPath);

    // 1c. turn-cap.json and user-style.json fail closed on symlinked <targetPath>.lock
    const decoy = path.join(dir, 'decoy.txt');
    fs.writeFileSync(decoy, 'decoy', 'utf8');
    fs.symlinkSync(decoy, path.join(cfgDir, 'turn-cap.json.lock'));
    assert.throws(() => updateTurnCapConfig({ raiseStepTurns: 20 }, env), /Refusing symlink/i);
    fs.unlinkSync(path.join(cfgDir, 'turn-cap.json.lock'));

    const tc = updateTurnCapConfig({ raiseStepTurns: 25 }, env);
    assert.equal(tc.config.raiseStepTurns, 25);
    assert.equal(readTurnCapConfig(env).raiseStepTurns, 25);

    fs.symlinkSync(decoy, path.join(cfgDir, 'user-style.json.lock'));
    assert.throws(() => saveUserStyleProfile({ enabled: true, thinkingStyle: { depth: 'deep' } }, { env }), /Refusing symlink/i);
    fs.unlinkSync(path.join(cfgDir, 'user-style.json.lock'));

    saveUserStyleProfile({ enabled: true, thinkingStyle: { depth: 'deep' } }, { env });
    assert.equal(readUserStyleProfile(env).thinkingStyle.depth, 'deep');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('2. turn-cap prompt never stalls on non-TTY piped stdin or CREW_AUTORUN=1 while preserving standalone interactive mode', async () => {
  const { dir, env } = makeTempEnv('cfm-autorun-');
  try {
    // 2a. CREW_AUTORUN=1 short-circuits immediately even with an open PassThrough stream
    const openStream = new PassThrough();
    const t0 = Date.now();
    const autorunRes = await promptTurnCapDecision({
      handle: 'neckbeard-1',
      currentTurns: 60,
      currentLimit: 60,
      timeoutMs: 30_000,
      input: openStream,
      output: { write: () => {} },
      env: { ...env, CREW_AUTORUN: '1' },
    });
    const elapsedAutorun = Date.now() - t0;
    assert.equal(autorunRes.decision, 'stop');
    assert.equal(autorunRes.default_quit, true);
    assert.equal(autorunRes.timedOut, false);
    assert.ok(elapsedAutorun < 1000, `CREW_AUTORUN=1 must not stall, took ${elapsedAutorun}ms`);

    // 2b. Real spawned CLI subprocess with open piped (non-TTY) stdin and NO --non-interactive flag exits immediately (code 2)
    const tSub = Date.now();
    const subRes = await spawnNodeAsync(
      [CLI_BIN, 'turn-cap', 'prompt', '--handle', 'edgelord-audit', '--limit', '60', '--timeout', '30', '--json'],
      { cwd: dir, env, keepStdinOpen: true }
    );
    const elapsedSub = Date.now() - tSub;
    assert.equal(subRes.code, 2, `Expected exit code 2 (clean checkpointed pause), got ${subRes.code}: ${subRes.stderr}`);
    assert.ok(elapsedSub < 3000, `Non-TTY subprocess must not stall for 30s timeout, took ${elapsedSub}ms`);
    const parsedSub = JSON.parse(subRes.stdout);
    assert.equal(parsedSub.decision, 'stop');
    assert.equal(parsedSub.default_quit, true);

    // 2c. Standalone interactive mode (synthetic stream without CREW_AUTORUN) still accepts user answer
    const interactiveIn = new PassThrough();
    const pending = promptTurnCapDecision({
      handle: 'hipster-ui',
      currentTurns: 60,
      currentLimit: 60,
      timeoutMs: 2000,
      input: interactiveIn,
      output: { write: () => {} },
      env,
    });
    interactiveIn.write('y\n');
    const interactiveRes = await pending;
    assert.equal(interactiveRes.decision, 'raise');
    assert.equal(interactiveRes.newMaxTurns, 90);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Cross-provider standalone live telemetry: wave ingest-output and board audit record model_runs, wave_events, and wins.jsonl without Claude hooks or Maestro', () => {
  const { dir, cfgDir, env } = makeTempEnv('cfm-live-tel-');
  try {
    const ws = path.join(dir, 'repo');
    fs.mkdirSync(ws, { recursive: true });

    // Standalone Codex harness (no Maestro, no Claude hooks)
    const codexEnv = { ...env, CREW_HARNESS: 'codex', CREW_MODEL: 'gpt-5.4' };

    const req = {
      name: 'standalone-codex-wave',
      host: 'codex',
      slices: [
        {
          id: 'auth-slice',
          lane: 'implement',
          summary: 'Add timingSafeEqual token check',
          owns: ['src/auth.js'],
          writes: true,
          doneWhen: 'Auth tests pass',
        },
      ],
    };

    // 3a. One-shot standalone scaffolding via `plan --write-artifacts`
    const planRes = runCli(
      ['plan', '--write-artifacts', '--cwd', ws, '--json'],
      { cwd: ws, env: codexEnv, readStdin: () => JSON.stringify(req) }
    );
    assert.equal(planRes.ok, true);
    const planData = JSON.parse(planRes.stdout);
    assert.equal(planData.planPath, '.crew/flashmob/standalone-codex-wave/plan.json');
    assert.equal(planData.boardPath, '.crew/flashmob/standalone-codex-wave/board.md');
    assert.equal(planData.boardSeeded, true);
    assert.ok(fs.existsSync(path.join(ws, planData.planPath)));
    assert.ok(fs.existsSync(path.join(ws, planData.boardPath)));

    // Second `plan --write-artifacts` preserves existing board without overwriting
    const planAgain = runCli(
      ['plan', '--write-artifacts', '--cwd', ws, '--json'],
      { cwd: ws, env: codexEnv, readStdin: () => JSON.stringify(req) }
    );
    assert.equal(JSON.parse(planAgain.stdout).boardSeeded, false);

    // 3b. Ingest worker output + verifier APPROVED verdict via `wave ingest-output --record-live` (no board audit yet)
    const wOut = runCli(
      [
        'wave',
        'ingest-output',
        '--file',
        planData.boardPath,
        '--plan',
        planData.planPath,
        '--from',
        'auth-slice',
        '--body',
        'Implemented timingSafeEqual guard in src/auth.js; npm test passes (12/12).',
        '--cwd',
        ws,
        '--json',
      ],
      { cwd: ws, env: codexEnv }
    );
    assert.equal(wOut.ok, true);

    const vOut = runCli(
      [
        'wave',
        'ingest-output',
        '--file',
        planData.boardPath,
        '--plan',
        planData.planPath,
        '--from',
        'neckbeard-reviewer',
        '--to',
        'auth-slice',
        '--body',
        'APPROVED: Verified timingSafeEqual guard and 12/12 tests pass.',
        '--record-live',
        '--cwd',
        ws,
        '--json',
      ],
      { cwd: ws, env: codexEnv }
    );
    assert.equal(vOut.ok, true);

    // Verify model_runs (`run_source: 'live_flashmob'`), wins.jsonl, and status-cache.json populated on Codex!
    const runs = listModelRuns({ env: codexEnv }).runs;
    assert.ok(runs.length >= 1, 'wave ingest-output --record-live verdict must record model_runs on non-Claude harnesses');
    assert.equal(runs[0].harness, 'codex');
    assert.equal(runs[0].modelId, 'gpt-5.4');
    assert.equal(runs[0].runSource, 'live_flashmob');

    const winsPath = path.join(cfgDir, 'telemetry', 'wins.jsonl');
    assert.ok(fs.existsSync(winsPath), 'wave ingest-output --record-live APPROVED verdict must harvest verified win into wins.jsonl');
    const winsLines = fs.readFileSync(winsPath, 'utf8').trim().split('\n').filter(Boolean);
    assert.ok(winsLines.length >= 1);

    // 3c. extractBoardLiveTelemetry without plan or session falls back to detectRuntimeHarness(env)
    const boardText = fs.readFileSync(path.join(ws, planData.boardPath), 'utf8');
    const geminiEnv = { ...env, CREW_HARNESS: 'gemini', CREW_MODEL: 'gemini-2.5-pro' };
    const extracted = extractBoardLiveTelemetry({ boardText, cwd: ws, env: geminiEnv });
    assert.ok(extracted.modelRuns.length >= 1);
    assert.equal(extracted.modelRuns[0].harness, 'gemini');
    assert.equal(extracted.modelRuns[0].modelId, 'gemini-2.5-pro');

    // 3d. `board audit --harness grok --model grok-4` records explicit harness/model override cleanly
    const auditRes = runCli(
      [
        'board',
        'audit',
        '--file',
        planData.boardPath,
        '--harness',
        'grok',
        '--model',
        'grok-4',
        '--cwd',
        ws,
        '--json',
      ],
      { cwd: ws, env }
    );
    assert.equal(auditRes.ok, true);
    const afterAuditRuns = listModelRuns({ env }).runs;
    assert.ok(
      afterAuditRuns.some((r) => r.harness === 'grok' && r.modelId === 'grok-4'),
      'board audit --harness/--model must persist explicit provider attribution'
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. Standalone board init is idempotent, symlink-safe, and rejects path traversal and flashmob mismatch', () => {
  const { dir, env } = makeTempEnv('cfm-board-init-');
  try {
    const ws = path.join(dir, 'repo');
    fs.mkdirSync(ws, { recursive: true });
    const req = {
      name: 'init-check',
      host: 'antigravity',
      slices: [
        {
          id: 'api-slice',
          lane: 'implement',
          summary: 'Build health endpoint',
          owns: ['src/health.js'],
          writes: true,
          doneWhen: 'Tests pass',
        },
      ],
    };
    const planOut = runCli(['plan', '--json'], { cwd: ws, env, readStdin: () => JSON.stringify(req) });
    assert.equal(planOut.ok, true);
    const planRel = '.crew/flashmob/init-check/plan.json';
    const boardRel = '.crew/flashmob/init-check/board.md';
    fs.mkdirSync(path.join(ws, '.crew/flashmob/init-check'), { recursive: true });
    fs.writeFileSync(path.join(ws, planRel), planOut.stdout, 'utf8');

    // First init creates board
    const init1 = runCli(['board', 'init', '--file', boardRel, '--plan', planRel, '--cwd', ws, '--json'], { cwd: ws, env });
    assert.equal(init1.ok, true);
    const j1 = JSON.parse(init1.stdout);
    assert.equal(j1.created, true);
    assert.equal(j1.idempotent, false);
    assert.equal(j1.flashmob, 'init-check');

    // Second init is idempotent
    const init2 = runCli(['board', 'init', '--file', boardRel, '--plan', planRel, '--cwd', ws, '--json'], { cwd: ws, env });
    assert.equal(init2.ok, true);
    const j2 = JSON.parse(init2.stdout);
    assert.equal(j2.created, false);
    assert.equal(j2.idempotent, true);

    // Mismatched flashmob slug fails closed
    assert.throws(
      () => runCli(['board', 'init', '--file', boardRel, '--flashmob', 'other-slug', '--cwd', ws, '--json'], { cwd: ws, env }),
      /belongs to 'init-check'/i
    );

    // Path traversal & symlink fail closed
    assert.throws(
      () => runCli(['board', 'init', '--file', '../escape.md', '--flashmob', 'init-check', '--cwd', ws, '--json'], { cwd: ws, env }),
      /path traversal/i
    );
    const outside = path.join(dir, 'outside.md');
    fs.writeFileSync(outside, 'x', 'utf8');
    fs.symlinkSync(outside, path.join(ws, '.crew/flashmob/init-check/sym.md'));
    assert.throws(
      () => runCli(['board', 'init', '--file', '.crew/flashmob/init-check/sym.md', '--flashmob', 'init-check', '--cwd', ws, '--json'], { cwd: ws, env }),
      /Refusing symlink/i
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
