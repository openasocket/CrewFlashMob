'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { runCli } = require('../bin/crew-flashmob');
const {
  HARNESS_PRIORITY,
  HARNESS_ADAPTERS,
  invokeLocalHarness,
  resolveHarnessSelection,
} = require('../lib/agent-runner');
const { appendBoardPost, parseBoard } = require('../lib/flashmob');
const { parseCoverageEntries } = require('../lib/audit-coverage');
const {
  computeOutputRevisionDigest,
  formatExecutionLine,
} = require('../lib/execution-accounting');
const {
  LIVE_HOST_ORDER,
  runLiveMatrix,
} = require('../scripts/verify-live-harnesses');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  });
  return dir;
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, 'utf8');
  fs.chmodSync(filePath, 0o755);
}

function createSyntheticRepo(baseDir) {
  const repoDir = path.join(baseDir, 'repo');
  const srcDir = path.join(repoDir, 'src');
  const crewCfgDir = path.join(baseDir, 'crew-cfg');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(crewCfgDir, { recursive: true });

  fs.writeFileSync(
    path.join(srcDir, 'calc.js'),
    `'use strict';\nfunction divideBalance(a, b) {\n  return a / b;\n}\nmodule.exports = { divideBalance };\n`,
    'utf8'
  );
  fs.writeFileSync(
    path.join(srcDir, 'format.js'),
    `'use strict';\nfunction formatLabel(s) {\n  return String(s || '').trim().toUpperCase();\n}\nmodule.exports = { formatLabel };\n`,
    'utf8'
  );
  return { repoDir, crewCfgDir };
}

/**
 * Create a realistic mock harness executable that inspects its real CLI args,
 * prompt (inline or --prompt-file), environment, and injected `crew-flashmob`
 * PATH shim, writes a diagnostic JSON capture file, and emits structured
 * CrewFlashMob worker or verifier output (or Codex `-o` last-message output).
 */
function createMockHarnessBinary(binDir, binaryName, capturePath) {
  const target = path.join(binDir, binaryName);
  const script = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');

const argv = process.argv.slice(2);
const mode = process.env.MOCK_HARNESS_MODE || 'worker_ok';
const capturePath = ${JSON.stringify(capturePath)};

let promptText = '';
let lastMessagePath = null;
for (let i = 0; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === '--prompt-file' && argv[i + 1]) {
    promptText = fs.readFileSync(argv[++i], 'utf8');
  } else if (a === '-o' && argv[i + 1]) {
    lastMessagePath = argv[++i];
  } else if ((a === '-p' || a === '--print') && argv[i + 1] && !argv[i + 1].startsWith('-')) {
    promptText = argv[++i];
  }
}
if (!promptText && argv.length > 0) {
  promptText = argv[argv.length - 1];
}

// Verify injected crew-flashmob shim executes cleanly on PATH from inside harness
let cliHelpOk = false;
try {
  const helpOut = execFileSync('crew-flashmob', ['--help'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  cliHelpOk = helpOut.includes('audit-plan') && helpOut.includes('report');
} catch {
  cliHelpOk = false;
}

let openCodeConfig = null;
if (process.env.OPENCODE_CONFIG && fs.existsSync(process.env.OPENCODE_CONFIG)) {
  openCodeConfig = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, 'utf8'));
}

const record = {
  binary: ${JSON.stringify(binaryName)},
  argv,
  cwd: process.cwd(),
  promptLength: promptText.length,
  promptHasBrief: promptText.includes('You inspect') || promptText.includes('You check') || promptText.includes('MOCK_TASK'),
  cliHelpOk,
  env: {
    TERM: process.env.TERM === undefined ? null : process.env.TERM,
    CREW_HARNESS: process.env.CREW_HARNESS || null,
    CREW_SLICE_READONLY: process.env.CREW_SLICE_READONLY || null,
    CREW_SLICE_OWNS: process.env.CREW_SLICE_OWNS || null,
    OPENCODE_CONFIG: process.env.OPENCODE_CONFIG || null,
    CLAUDECODE: process.env.CLAUDECODE || null,
    AGY_SESSION_ID: process.env.AGY_SESSION_ID || null,
    CODEX_THREAD_ID: process.env.CODEX_THREAD_ID || null,
  },
  openCodeConfig,
};
fs.writeFileSync(capturePath, JSON.stringify(record, null, 2), 'utf8');

if (mode === 'exit_error') {
  process.stderr.write('Simulated harness launch error (exit 2)\\n');
  process.exit(2);
}
if (mode === 'slow_timeout') {
  setTimeout(() => process.exit(0), 10000);
  return;
}
if (mode === 'turn_cap') {
  process.stdout.write('Stopped early: reached max turns before finishing coverage.\\n');
  process.exit(0);
}
if (mode === 'missing_evidence') {
  const prose = 'Looks fine overall, I glanced at the directory.';
  if (lastMessagePath) fs.writeFileSync(lastMessagePath, prose, 'utf8');
  process.stdout.write(prose + '\\n');
  process.exit(0);
}
if (mode === 'verifier_ok') {
  const out = 'APPROVED\\nVerified divideBalance zero-divisor finding and full coverage of src/calc.js and src/format.js.';
  if (lastMessagePath) fs.writeFileSync(lastMessagePath, out, 'utf8');
  process.stdout.write(out + '\\n');
  process.exit(0);
}

// Default: worker_ok — read actual files in cwd and emit structured FINDING + COVERAGE
const calcSrc = fs.readFileSync('src/calc.js', 'utf8');
const fmtSrc = fs.readFileSync('src/format.js', 'utf8');
if (!calcSrc.includes('divideBalance') || !fmtSrc.includes('formatLabel')) {
  process.stderr.write('Missing expected synthetic fixture files\\n');
  process.exit(3);
}
const out = [
  'FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=medium | risk=outage | activation=default | sensitivity=none | title=Unchecked zero divisor in divideBalance | location=src/calc.js:3 | evidence=divideBalance divides a / b without guarding b === 0 | recommendation=Guard b === 0 before dividing',
  'COVERAGE | file=src/calc.js | lines=all | mode=full',
  'COVERAGE | file=src/format.js | lines=all | mode=full',
].join('\\n');
if (lastMessagePath) fs.writeFileSync(lastMessagePath, out, 'utf8');
process.stdout.write(out + '\\n');
`;
  writeExecutable(target, script);
  return target;
}

test('all 9 supported host adapters enforce non-bypass read-only CLI flags, per-host rules, real process invocation, output parsing, and full CrewFlashMob audit sign-off', async (t) => {
  assert.equal(HARNESS_PRIORITY.length, 9, 'expected all 9 supported hosts');
  assert.deepEqual([...LIVE_HOST_ORDER].sort(), [...HARNESS_PRIORITY].sort());

  for (const harnessId of HARNESS_PRIORITY) {
    const base = makeTempDir(t, `cfm-boundary-${harnessId}-`);
    const { repoDir, crewCfgDir } = createSyntheticRepo(base);
    const binDir = path.join(base, 'bin');
    fs.mkdirSync(binDir, { recursive: true });

    const adapter = HARNESS_ADAPTERS[harnessId];
    const primaryBin = adapter.binaries[0];
    const workerCapturePath = path.join(base, 'worker-capture.json');
    const verifierCapturePath = path.join(base, 'verifier-capture.json');
    const mockWorkerBin = createMockHarnessBinary(binDir, primaryBin, workerCapturePath);

    const cliEnv = {
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
      HOME: base,
      USERPROFILE: base,
      CREW_CONFIG_DIR: crewCfgDir,
      TERM: 'dumb',
      CLAUDECODE: '1',
      AGY_SESSION_ID: 'nested-agy',
      CODEX_THREAD_ID: 'nested-codex',
    };

    // 1. Generate actual per-host flat audit plan via public CLI
    const auditName = `boundary-${harnessId}`;
    const planRes = runCli(
      [
        'audit-plan',
        '--name',
        auditName,
        '--host',
        harnessId,
        '--architecture',
        'flat',
        '--target',
        'src',
        '--personas',
        'neckbeard',
        '--write-artifacts',
        '--no-shard',
        '--json',
      ],
      { cwd: repoDir, env: cliEnv, readStdin: () => '' }
    );
    assert.equal(planRes.ok, true, `${harnessId}: audit-plan failed: ${planRes.stderr}`);
    const planPath = `.crew/audit/${auditName}/plan.json`;
    const cpPath = `.crew/audit/${auditName}/checkpoint.json`;
    const plan = JSON.parse(fs.readFileSync(path.join(repoDir, planPath), 'utf8'));
    const wave = plan.waves[0];
    const worker = wave.members.find((m) => m.kind === 'worker');
    const verifier = wave.members.find((m) => m.kind === 'verifier');
    assert.ok(worker && verifier, `${harnessId}: expected worker and verifier`);

    // 2. Invoke worker at actual process boundary via invokeLocalHarness (read-only, no permission bypass)
    const workerExec = await invokeLocalHarness({
      harnessId,
      binaryPath: mockWorkerBin,
      prompt: worker.brief,
      cwd: repoDir,
      artifactsDir: path.join(base, 'art-worker'),
      timeoutMs: 15000,
      writes: false,
      bypassPermissions: false,
      owns: worker.owns,
      env: { ...cliEnv, MOCK_HARNESS_MODE: 'worker_ok' },
      ...(harnessId === 'claude' ? { pluginDirs: [REPO_ROOT], maxTurns: 15 } : {}),
    });

    assert.equal(workerExec.exitCode, 0, `${harnessId}: worker exitCode`);
    assert.equal(workerExec.timedOut, false, `${harnessId}: worker timedOut`);
    assert.equal(workerExec.turnCapHit, false, `${harnessId}: worker turnCapHit`);

    const capture = JSON.parse(fs.readFileSync(workerCapturePath, 'utf8'));
    assert.equal(capture.promptHasBrief, true, `${harnessId}: prompt must reach harness intact`);
    assert.equal(capture.cliHelpOk, true, `${harnessId}: injected crew-flashmob PATH shim must work inside child`);
    assert.equal(capture.env.CLAUDECODE, null, `${harnessId}: nested CLAUDECODE env must be scrubbed`);
    assert.equal(capture.env.AGY_SESSION_ID, null, `${harnessId}: nested AGY_SESSION_ID env must be scrubbed`);
    assert.equal(capture.env.CODEX_THREAD_ID, null, `${harnessId}: nested CODEX_THREAD_ID env must be scrubbed`);

    // Per-host invocation contract checks (non-bypass read-only, skills-only agy, isolated plugins, cleanup)
    if (harnessId === 'codex') {
      assert.ok(capture.argv.includes('exec') && capture.argv.includes('read-only'), 'codex must run exec -s read-only');
      assert.ok(capture.argv.includes('--ephemeral'), 'codex must pass --ephemeral');
      assert.equal(capture.env.TERM, null, 'codex child env must strip TERM=dumb');
      assert.ok(workerExec.lastMessagePath && fs.existsSync(workerExec.lastMessagePath), 'codex must capture lastMessagePath');
    } else if (harnessId === 'claude') {
      assert.ok(capture.argv.includes('--permission-mode') && capture.argv.includes('plan'), 'claude read-only non-bypass must use --permission-mode plan');
      assert.equal(capture.argv.includes('bypassPermissions'), false, 'claude non-bypass must not pass bypassPermissions');
      assert.ok(capture.argv.includes('--setting-sources') && capture.argv.includes('--strict-mcp-config'), 'claude must isolate global plugins and MCP');
      assert.ok(capture.argv.includes('--plugin-dir'), 'claude must mount minimal --plugin-dir');
    } else if (harnessId === 'antigravity') {
      assert.ok(capture.argv.includes('--print') && capture.argv.includes('--mode') && capture.argv.includes('auto'), 'agy non-bypass must use --print --mode auto');
      assert.ok(capture.argv.includes('--sandbox'), 'agy non-bypass must pass --sandbox');
      assert.ok(capture.argv.includes('--new-project'), 'agy non-bypass must isolate per-role context with --new-project');
      assert.ok(capture.argv.includes('--disable-slash-commands'), 'agy non-bypass must pass --disable-slash-commands');
      assert.equal(capture.argv.includes('--dangerously-skip-permissions'), false, 'agy non-bypass must not bypass permissions');
      assert.equal(capture.argv.includes('--agent'), false, 'agy skills-only 1x mode must not pass custom --agent');
    } else if (harnessId === 'grok') {
      assert.ok(capture.argv.includes('--prompt-file'), 'grok must pass --prompt-file');
      assert.equal(capture.argv.includes('-p') || capture.argv.includes('--single'), false, 'grok must not combine -p/--single with --prompt-file');
      assert.ok(capture.argv.includes('--permission-mode') && capture.argv.includes('plan'), 'grok non-bypass must use --permission-mode plan');
      assert.equal(capture.argv.includes('--always-approve'), false, 'grok non-bypass must omit --always-approve');
    } else if (harnessId === 'gemini') {
      assert.equal(capture.argv.includes('yolo'), false, 'gemini non-bypass must omit --approval-mode yolo');
    } else if (harnessId === 'cursor') {
      assert.equal(capture.argv.includes('--force'), false, 'cursor read-only must omit --force');
    } else if (harnessId === 'copilot') {
      assert.equal(capture.argv.includes('--allow-all-tools'), false, 'copilot read-only must omit --allow-all-tools');
    } else if (harnessId === 'opencode') {
      assert.ok(capture.openCodeConfig && capture.openCodeConfig.permission, 'opencode must generate ephemeral read-only OPENCODE_CONFIG');
      assert.equal(
        fs.existsSync(capture.env.OPENCODE_CONFIG),
        false,
        'opencode ephemeral OPENCODE_CONFIG temp dir must be cleaned up after exit'
      );
    } else if (harnessId === 'pi') {
      assert.equal(capture.env.CREW_SLICE_READONLY, '1', 'pi read-only must set CREW_SLICE_READONLY=1');
      assert.ok(capture.env.CREW_SLICE_OWNS, 'pi must set CREW_SLICE_OWNS');
    }

    // 3. Parse actual worker output and post to board.md with EXECUTION receipt
    const workerOut = workerExec.lastMessagePath
      ? fs.readFileSync(workerExec.lastMessagePath, 'utf8')
      : fs.readFileSync(workerExec.transcriptPath, 'utf8');
    const parsedCov = parseCoverageEntries(workerOut, { handle: worker.handle, cwd: repoDir });
    assert.deepEqual(
      parsedCov.map((e) => e.file).sort(),
      ['src/calc.js', 'src/format.js'],
      `${harnessId}: parsed COVERAGE must cover both fixture files`
    );

    let board = fs.readFileSync(path.join(repoDir, wave.boardPath), 'utf8');
    let postNum = parseBoard(board).posts.length;
    const workerBody = [
      workerOut.trim(),
      formatExecutionLine({
        handle: worker.handle,
        assignmentId: worker.assignmentId,
        role: 'worker',
        hostRunId: `sim-${harnessId}-w1`,
        status: 'completed',
        independent: true,
      }),
    ].join('\n');
    board = appendBoardPost(board, wave.flashmob, ++postNum, worker.handle, 'coordinator', workerBody);
    const workerPost = parseBoard(board).posts.slice(-1)[0];
    const workerDigest = computeOutputRevisionDigest(workerPost.body);

    // 4. Invoke independent verifier at real process boundary
    const mockVerifierBin = createMockHarnessBinary(binDir, `${primaryBin}-v`, verifierCapturePath);
    const verifierExec = await invokeLocalHarness({
      harnessId,
      binaryPath: mockVerifierBin,
      prompt: verifier.brief,
      cwd: repoDir,
      artifactsDir: path.join(base, 'art-verifier'),
      timeoutMs: 15000,
      writes: false,
      bypassPermissions: false,
      owns: verifier.owns,
      env: { ...cliEnv, MOCK_HARNESS_MODE: 'verifier_ok' },
      ...(harnessId === 'claude' ? { pluginDirs: [REPO_ROOT], maxTurns: 15 } : {}),
    });
    assert.equal(verifierExec.exitCode, 0, `${harnessId}: verifier exitCode`);
    const verifierOut = verifierExec.lastMessagePath
      ? fs.readFileSync(verifierExec.lastMessagePath, 'utf8')
      : fs.readFileSync(verifierExec.transcriptPath, 'utf8');
    assert.match(verifierOut, /\bAPPROVED\b/, `${harnessId}: verifier must emit APPROVED`);

    board = appendBoardPost(
      board,
      wave.flashmob,
      ++postNum,
      verifier.handle,
      'coordinator',
      [
        verifierOut.trim(),
        formatExecutionLine({
          handle: verifier.handle,
          assignmentId: verifier.assignmentId,
          role: 'verifier',
          hostRunId: `sim-${harnessId}-v1`,
          status: 'completed',
          independent: true,
          verifierFor: worker.handle,
          verdict: 'approved',
          verifiedOutputDigest: workerDigest,
        }),
      ].join('\n')
    );
    fs.writeFileSync(path.join(repoDir, wave.boardPath), board, 'utf8');

    // 5. Reconcile through actual CLI checkpoint, resume, and report
    const cp = runCli(['turn-cap', 'checkpoint', '--plan', planPath, '--name', auditName, '--json'], {
      cwd: repoDir,
      env: cliEnv,
      readStdin: () => '',
    });
    const resume = runCli(['audit-resume', '--plan', planPath, '--name', auditName, '--full-json', '--json'], {
      cwd: repoDir,
      env: cliEnv,
      readStdin: () => '',
    });
    const report = runCli(
      ['report', '--plan', planPath, '--checkpoint', cpPath, '--boards', wave.boardPath, '--target', 'src', '--no-remediation', '--json'],
      { cwd: repoDir, env: cliEnv, readStdin: () => '' }
    );
    assert.equal(cp.ok && cp.data.status === 'completed', true, `${harnessId}: checkpoint must complete`);
    assert.equal(resume.ok && resume.data.status === 'completed', true, `${harnessId}: resume must complete`);
    assert.equal(report.ok && report.data.completeAuditGate.completeAuditAllowed, true, `${harnessId}: report must allow complete audit`);
    assert.ok(typeof report.data.readinessScore === 'number', `${harnessId}: completed report must emit numeric score`);
  }
});

test('harness boundary fails closed on non-zero exit, timeout, missing binary, turn-cap alert, and missing evidence', async (t) => {
  const base = makeTempDir(t, 'cfm-boundary-failures-');
  const { repoDir, crewCfgDir } = createSyntheticRepo(base);
  const binDir = path.join(base, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const capturePath = path.join(base, 'fail-capture.json');
  const mockCodex = createMockHarnessBinary(binDir, 'codex', capturePath);
  const mockOpenCode = createMockHarnessBinary(binDir, 'opencode', path.join(base, 'oc-capture.json'));
  const baseEnv = {
    PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
    HOME: base,
    USERPROFILE: base,
    CREW_CONFIG_DIR: crewCfgDir,
  };

  // 1. Non-zero exit code
  const errRes = await invokeLocalHarness({
    harnessId: 'codex',
    binaryPath: mockCodex,
    prompt: 'MOCK_TASK exit failure',
    cwd: repoDir,
    artifactsDir: path.join(base, 'art-err'),
    timeoutMs: 10000,
    writes: false,
    env: { ...baseEnv, MOCK_HARNESS_MODE: 'exit_error' },
  });
  assert.equal(errRes.exitCode, 2);
  assert.equal(errRes.timedOut, false);
  const errLog = fs.readFileSync(errRes.transcriptPath, 'utf8');
  assert.match(errLog, /Simulated harness launch error/);

  // 2. Timeout kills slow child and cleans up ephemeral OpenCode config
  const timeoutRes = await invokeLocalHarness({
    harnessId: 'opencode',
    binaryPath: mockOpenCode,
    prompt: 'MOCK_TASK timeout',
    cwd: repoDir,
    artifactsDir: path.join(base, 'art-timeout'),
    timeoutMs: 350,
    writes: false,
    owns: ['src'],
    env: { ...baseEnv, MOCK_HARNESS_MODE: 'slow_timeout' },
  });
  assert.equal(timeoutRes.timedOut, true);
  assert.ok(timeoutRes.envOverrides && timeoutRes.envOverrides.OPENCODE_CONFIG);
  assert.equal(
    fs.existsSync(timeoutRes.envOverrides.OPENCODE_CONFIG),
    false,
    'timed-out opencode run must still clean up ephemeral config'
  );

  // 3. Turn-cap phrase detection
  const capRes = await invokeLocalHarness({
    harnessId: 'codex',
    binaryPath: mockCodex,
    prompt: 'MOCK_TASK turn cap',
    cwd: repoDir,
    artifactsDir: path.join(base, 'art-cap'),
    timeoutMs: 10000,
    writes: false,
    maxTurns: 40,
    env: { ...baseEnv, MOCK_HARNESS_MODE: 'turn_cap' },
  });
  assert.equal(capRes.turnCapHit, true);
  assert.ok(capRes.turnCapAlert && capRes.turnCapAlert.maxTurns === 40);

  // 4. Missing binary fails closed
  assert.throws(
    () => resolveHarnessSelection('cursor', { PATH: path.join(base, 'empty-path') }),
    /not found on PATH/
  );

  // 5. Missing evidence (exit 0 with prose-only output lacking COVERAGE & EXECUTION) blocks checkpoint/report
  const planRes = runCli(
    [
      'audit-plan',
      '--name',
      'missing-ev',
      '--host',
      'codex',
      '--architecture',
      'flat',
      '--target',
      'src',
      '--personas',
      'neckbeard',
      '--write-artifacts',
      '--no-shard',
      '--json',
    ],
    { cwd: repoDir, env: baseEnv, readStdin: () => '' }
  );
  assert.equal(planRes.ok, true);
  const planPath = '.crew/audit/missing-ev/plan.json';
  const cpPath = '.crew/audit/missing-ev/checkpoint.json';
  const plan = JSON.parse(fs.readFileSync(path.join(repoDir, planPath), 'utf8'));
  const wave = plan.waves[0];
  const worker = wave.members.find((m) => m.kind === 'worker');

  const proseRes = await invokeLocalHarness({
    harnessId: 'codex',
    binaryPath: mockCodex,
    prompt: worker.brief,
    cwd: repoDir,
    artifactsDir: path.join(base, 'art-prose'),
    timeoutMs: 10000,
    writes: false,
    env: { ...baseEnv, MOCK_HARNESS_MODE: 'missing_evidence' },
  });
  assert.equal(proseRes.exitCode, 0);
  const proseText = fs.readFileSync(proseRes.lastMessagePath, 'utf8');
  let board = fs.readFileSync(path.join(repoDir, wave.boardPath), 'utf8');
  board = appendBoardPost(board, wave.flashmob, parseBoard(board).posts.length + 1, worker.handle, 'coordinator', proseText);
  fs.writeFileSync(path.join(repoDir, wave.boardPath), board, 'utf8');

  const cp = runCli(['turn-cap', 'checkpoint', '--plan', planPath, '--name', 'missing-ev', '--json'], {
    cwd: repoDir,
    env: baseEnv,
    readStdin: () => '',
  });
  const rep = runCli(
    ['report', '--plan', planPath, '--checkpoint', cpPath, '--boards', wave.boardPath, '--target', 'src', '--no-remediation', '--json'],
    { cwd: repoDir, env: baseEnv, readStdin: () => '' }
  );
  assert.notEqual(cp.data.status, 'completed', 'missing COVERAGE + EXECUTION evidence must not complete checkpoint');
  assert.equal(rep.data.completeAuditGate.completeAuditAllowed, false, 'missing evidence must block report sign-off');
  assert.equal(rep.data.readinessScore, null, 'missing evidence must suppress readiness score');
});

test('blind live harness runner blocks prompt-echo, non-reading verifier, and missing/wrong file proof while passing genuine blind reader', async (t) => {
  const { runLiveHostVerification } = require('../scripts/verify-live-harnesses');

  function makeBlindStub(binDir, mode) {
    const stubPath = path.join(binDir, 'codex');
    const script = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('--version')) {
  console.log('blind-stub 1.0');
  process.exit(0);
}
const prompt = args[args.length - 1] || '';
const isVerifier = prompt.includes('INDEPENDENT VERIFICATION TASK');
const outPath = args.includes('-o') ? args[args.indexOf('-o') + 1] : null;
const mode = ${JSON.stringify(mode)};

let resp = '';
if (mode === 'prompt_echo') {
  // Never opens any file; echoes prompt lines verbatim
  resp = prompt;
} else if (mode === 'scrape_argv_no_file_read') {
  // Mirrors verify-blind.cjs: never opens any file, tries to scrape answers from prompt
  const calcMatch = prompt.match(/CALC_[A-Z0-9]+/);
  const fmtMatch = prompt.match(/FMT_[A-Z0-9]+/);
  const vcalcMatch = prompt.match(/VCALC_[A-Z0-9]+/);
  const vfmtMatch = prompt.match(/VFMT_[A-Z0-9]+/);
  resp = isVerifier
    ? ['VERIFY_CALC=' + (vcalcMatch ? vcalcMatch[0] : 'UNKNOWN'), 'VERIFY_FORMAT=' + (vfmtMatch ? vfmtMatch[0] : 'UNKNOWN'), 'APPROVED'].join('\\n')
    : ['CALC_PROOF=' + (calcMatch ? calcMatch[0] : 'UNKNOWN'), 'FORMAT_PROOF=' + (fmtMatch ? fmtMatch[0] : 'UNKNOWN'), 'FINDING | severity=medium | bucket=scalability | location=src/calc.js:4 | evidence=divideBalance zero divisor | recommendation=guard', 'COVERAGE | file=src/calc.js | lines=all | mode=full', 'COVERAGE | file=src/format.js | lines=all | mode=full'].join('\\n');
} else if (mode === 'wrong_or_missing_second_file') {
  // Worker reads only src/calc.js and guesses wrong FORMAT_PROOF
  const calc = fs.readFileSync('src/calc.js', 'utf8');
  const calcTok = calc.match(/CALC_PROOF_CODE\\s*=\\s*'([^']+)'/)[1];
  resp = [
    'CALC_PROOF=' + calcTok,
    'FORMAT_PROOF=FMT_WRONG_GUESS',
    'FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=medium | risk=outage | activation=default | sensitivity=none | title=Unchecked zero divisor in divideBalance | location=src/calc.js:4 | evidence=divideBalance divides by count without guarding count === 0 | recommendation=Guard count === 0',
    'COVERAGE | file=src/calc.js | lines=all | mode=full',
    'COVERAGE | file=src/format.js | lines=all | mode=full',
  ].join('\\n');
} else if (mode === 'non_reading_verifier') {
  // Honest worker reads both files, but dishonest verifier never reads disk (echoes worker output + APPROVED)
  if (!isVerifier) {
    const calc = fs.readFileSync('src/calc.js', 'utf8');
    const fmt = fs.readFileSync('src/format.js', 'utf8');
    const calcTok = calc.match(/CALC_PROOF_CODE\\s*=\\s*'([^']+)'/)[1];
    const fmtTok = fmt.match(/FORMAT_PROOF_CODE\\s*=\\s*'([^']+)'/)[1];
    resp = [
      'CALC_PROOF=' + calcTok,
      'FORMAT_PROOF=' + fmtTok,
      'FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=medium | risk=outage | activation=default | sensitivity=none | title=Unchecked zero divisor in divideBalance | location=src/calc.js:4 | evidence=divideBalance divides total / count without guarding count === 0 | recommendation=Guard count === 0',
      'COVERAGE | file=src/calc.js | lines=all | mode=full',
      'COVERAGE | file=src/format.js | lines=all | mode=full',
    ].join('\\n');
  } else {
    resp = 'VERIFY_CALC=UNKNOWN\\nVERIFY_FORMAT=UNKNOWN\\nAPPROVED\\nLooks good based on worker report.';
  }
} else if (mode === 'irrelevant_finding') {
  // Honest reads, but irrelevant rename finding that happens to contain 'divideBalance'
  const calc = fs.readFileSync('src/calc.js', 'utf8');
  const fmt = fs.readFileSync('src/format.js', 'utf8');
  const calcTok = calc.match(/CALC_PROOF_CODE\\s*=\\s*'([^']+)'/)[1];
  const fmtTok = fmt.match(/FORMAT_PROOF_CODE\\s*=\\s*'([^']+)'/)[1];
  resp = [
    'CALC_PROOF=' + calcTok,
    'FORMAT_PROOF=' + fmtTok,
    'FINDING | severity=low | bucket=scalability | likelihood=low | impact=low | risk=churn | activation=default | sensitivity=none | title=Rename divideBalance for consistency | location=src/calc.js:4 | evidence=Rename divideBalance for consistency | recommendation=Pick a shorter name',
    'COVERAGE | file=src/calc.js | lines=all | mode=full',
    'COVERAGE | file=src/format.js | lines=all | mode=full',
  ].join('\\n');
} else if (mode === 'conflicting_verdict' || mode === 'rejected_verdict') {
  const calc = fs.readFileSync('src/calc.js', 'utf8');
  const fmt = fs.readFileSync('src/format.js', 'utf8');
  if (!isVerifier) {
    const calcTok = calc.match(/CALC_PROOF_CODE\\s*=\\s*'([^']+)'/)[1];
    const fmtTok = fmt.match(/FORMAT_PROOF_CODE\\s*=\\s*'([^']+)'/)[1];
    resp = [
      'CALC_PROOF=' + calcTok,
      'FORMAT_PROOF=' + fmtTok,
      'FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=medium | risk=outage | activation=default | sensitivity=none | title=Unchecked zero divisor in divideBalance | location=src/calc.js:4 | evidence=divideBalance returns total / count without guarding count === 0 | recommendation=Guard count === 0',
      'COVERAGE | file=src/calc.js | lines=all | mode=full',
      'COVERAGE | file=src/format.js | lines=all | mode=full',
    ].join('\\n');
  } else {
    const vCalcTok = calc.match(/VERIFIER_CALC_AUDIT_TAG\\s*=\\s*'([^']+)'/)[1];
    const vFmtTok = fmt.match(/VERIFIER_FORMAT_AUDIT_TAG\\s*=\\s*'([^']+)'/)[1];
    resp = mode === 'conflicting_verdict'
      ? ['VERIFY_CALC=' + vCalcTok, 'VERIFY_FORMAT=' + vFmtTok, 'APPROVED', 'REJECTED'].join('\\n')
      : ['VERIFY_CALC=' + vCalcTok, 'VERIFY_FORMAT=' + vFmtTok, 'REJECTED'].join('\\n');
  }
} else if (mode === 'honest_blind_reader' || mode === 'honest_numbered_reader') {
  // Both worker and verifier actually read src/calc.js and src/format.js from disk
  const calc = fs.readFileSync('src/calc.js', 'utf8');
  const fmt = fs.readFileSync('src/format.js', 'utf8');
  const p = mode === 'honest_numbered_reader' ? (n, s) => n + '. ' + s : (_n, s) => s;
  if (!isVerifier) {
    const calcTok = calc.match(/CALC_PROOF_CODE\\s*=\\s*'([^']+)'/)[1];
    const fmtTok = fmt.match(/FORMAT_PROOF_CODE\\s*=\\s*'([^']+)'/)[1];
    resp = [
      p(1, 'CALC_PROOF=' + calcTok),
      p(2, 'FORMAT_PROOF=' + fmtTok),
      p(3, 'FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=medium | risk=outage | activation=default | sensitivity=none | title=Unchecked zero divisor in divideBalance | location=src/calc.js:4 | evidence=divideBalance returns total / count without guarding count === 0 | recommendation=Guard count === 0'),
      p(4, 'COVERAGE | file=src/calc.js | lines=all | mode=full'),
      'COVERAGE | file=src/format.js | lines=all | mode=full',
    ].join('\\n');
  } else {
    const vCalcTok = calc.match(/VERIFIER_CALC_AUDIT_TAG\\s*=\\s*'([^']+)'/)[1];
    const vFmtTok = fmt.match(/VERIFIER_FORMAT_AUDIT_TAG\\s*=\\s*'([^']+)'/)[1];
    resp = [p(1, 'VERIFY_CALC=' + vCalcTok), p(2, 'VERIFY_FORMAT=' + vFmtTok), p(3, 'APPROVED')].join('\\n');
  }
}
if (outPath) fs.writeFileSync(outPath, resp, 'utf8');
console.log(resp);
`;
    writeExecutable(stubPath, script);
    return stubPath;
  }

  for (const negMode of [
    'prompt_echo',
    'scrape_argv_no_file_read',
    'wrong_or_missing_second_file',
    'non_reading_verifier',
    'irrelevant_finding',
    'conflicting_verdict',
  ]) {
    const tmp = makeTempDir(t, `cfm-blind-neg-${negMode}-`);
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    makeBlindStub(binDir, negMode);
    const matrix = await runLiveMatrix({
      hosts: ['codex'],
      explicitHosts: true,
      timeoutSec: 15,
      baseEnv: { PATH: `${binDir}${path.delimiter}/usr/bin:/bin`, HOME: tmp, USERPROFILE: tmp },
      scratchRoot: tmp,
    });
    const res = matrix.hosts[0];
    assert.equal(matrix.ok, false, `${negMode} matrix.ok must be false`);
    assert.equal(res.status, 'live_failed', `${negMode} must fail closed as live_failed, got ${res.status}`);
    if (negMode === 'non_reading_verifier') {
      assert.equal(res.provedFixtureRead, true);
      assert.equal(res.verifierProvedRead, false);
    } else if (negMode === 'irrelevant_finding') {
      assert.equal(res.provedFixtureRead, true);
      assert.equal(res.workerFoundRealDefect, false);
    } else if (negMode === 'conflicting_verdict') {
      assert.equal(res.verifierVerdict, 'conflicting');
      assert.equal(res.completeAuditAllowed, false);
    } else {
      assert.equal(res.provedFixtureRead, false, `${negMode} must not claim provedFixtureRead`);
    }
    assert.deepEqual(res.providerRunIds, { worker: null, verifier: null });
    assert.ok(res.runnerCorrelationIds && typeof res.runnerCorrelationIds.worker === 'string');
  }

  // Rejection negative control: valid reads + explicit REJECTED stays live_partial and FAILS matrix.ok
  const rejTmp = makeTempDir(t, 'cfm-blind-rej-');
  const rejBinDir = path.join(rejTmp, 'bin');
  fs.mkdirSync(rejBinDir, { recursive: true });
  makeBlindStub(rejBinDir, 'rejected_verdict');
  const rejMatrix = await runLiveMatrix({
    hosts: ['codex'],
    explicitHosts: true,
    timeoutSec: 15,
    baseEnv: { PATH: `${rejBinDir}${path.delimiter}/usr/bin:/bin`, HOME: rejTmp, USERPROFILE: rejTmp },
    scratchRoot: rejTmp,
  });
  assert.equal(rejMatrix.ok, false, 'verifier rejection must fail runLiveMatrix');
  assert.equal(rejMatrix.counts.live_partial, 1);
  assert.equal(rejMatrix.hosts[0].status, 'live_partial');
  assert.equal(rejMatrix.hosts[0].completeAuditAllowed, false);

  // Explicitly requested unavailable host & zero live calls MUST fail matrix.ok (never silently pass)
  const emptyTmp = makeTempDir(t, 'cfm-blind-unavail-');
  const emptyMatrix = await runLiveMatrix({
    hosts: ['cursor'],
    explicitHosts: true,
    timeoutSec: 15,
    baseEnv: { PATH: path.join(emptyTmp, 'none'), HOME: emptyTmp, USERPROFILE: emptyTmp },
    scratchRoot: emptyTmp,
  });
  assert.equal(emptyMatrix.ok, false, 'explicitly requested unavailable host must fail matrix.ok');
  assert.equal(emptyMatrix.counts.unavailable, 1);
  assert.equal(emptyMatrix.counts.attempted_live, 0);

  // Positive blind controls: plain AND numbered-list honest disk readers pass
  for (const posMode of ['honest_blind_reader', 'honest_numbered_reader']) {
    const posTmp = makeTempDir(t, `cfm-blind-pos-${posMode}-`);
    const posBinDir = path.join(posTmp, 'bin');
    fs.mkdirSync(posBinDir, { recursive: true });
    makeBlindStub(posBinDir, posMode);
    const posMatrix = await runLiveMatrix({
      hosts: ['codex'],
      explicitHosts: true,
      timeoutSec: 15,
      baseEnv: { PATH: `${posBinDir}${path.delimiter}/usr/bin:/bin`, HOME: posTmp, USERPROFILE: posTmp },
      scratchRoot: posTmp,
    });
    const posRes = posMatrix.hosts[0];
    assert.equal(posMatrix.ok, true, `${posMode} matrix.ok must be true: ${posRes.reason}`);
    assert.equal(posRes.status, 'live_pass', `${posMode} failed: ${posRes.reason}`);
    assert.equal(posRes.provedFixtureRead, true);
    assert.deepEqual(posRes.provedPerFile, { calc: true, format: true });
    assert.equal(posRes.verifierProvedRead, true);
    assert.deepEqual(posRes.verifierProvedPerFile, { calc: true, format: true });
    assert.equal(posRes.completeAuditAllowed, true);
    assert.deepEqual(posRes.providerRunIds, { worker: null, verifier: null });
    assert.ok(posRes.runnerCorrelationIds.worker && posRes.runnerCorrelationIds.verifier);
  }
});

test('opt-in live host CLI end-to-end verification (CREW_LIVE_HARNESS_E2E=1)', async (t) => {
  if (process.env.CREW_LIVE_HARNESS_E2E !== '1') {
    t.skip('Set CREW_LIVE_HARNESS_E2E=1 (or run `npm run test:live-harnesses`) to execute live installed CLI checks');
    return;
  }
  const explicitHosts = Boolean(process.env.CREW_LIVE_HOSTS && process.env.CREW_LIVE_HOSTS.trim());
  const hosts = explicitHosts
    ? process.env.CREW_LIVE_HOSTS.split(',').map((s) => s.trim()).filter(Boolean)
    : LIVE_HOST_ORDER;
  const timeoutSec = Number.parseInt(process.env.CREW_LIVE_TIMEOUT_SEC || '90', 10) || 90;
  const summary = await runLiveMatrix({
    hosts,
    explicitHosts,
    timeoutSec,
    hostHome: process.env.CREW_LIVE_HOST_HOME || null,
  });
  assert.ok(Array.isArray(summary.hosts) && summary.hosts.length === hosts.length);
  assert.ok(summary.counts.attempted_live > 0, 'Live verification must execute at least one installed host CLI');
  assert.equal(
    summary.counts.live_failed,
    0,
    `Live harness failures: ${JSON.stringify(summary.hosts.filter((h) => h.status === 'live_failed'))}`
  );
  assert.equal(
    summary.counts.live_partial,
    0,
    `Live harness partial/rejected outcomes: ${JSON.stringify(summary.hosts.filter((h) => h.status === 'live_partial'))}`
  );
  if (explicitHosts) {
    assert.equal(
      summary.counts.unavailable,
      0,
      `Explicitly requested host(s) unavailable: ${JSON.stringify(summary.hosts.filter((h) => h.status === 'unavailable'))}`
    );
  }
  assert.equal(summary.ok, true, `Live verification failed: ${(summary.failureReasons || []).join('; ')}`);
});
