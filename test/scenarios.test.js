'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planFlashmob } = require('../lib/flashmob');
const {
  HARNESS_PRIORITY,
  HARNESS_ADAPTERS,
  parseTimeoutSeconds,
  buildChildEnv,
  buildE2ePrompt,
  formatSafeWindowsShim,
} = require('../lib/agent-runner');
const {
  SCENARIO_IDS,
  loadScenarios,
  runFullSuite,
  runCli,
} = require('../scripts/run-scenarios');

function createBufferIo() {
  let stdout = '';
  let stderr = '';
  return {
    stdout: { write: (s) => { stdout += s; } },
    stderr: { write: (s) => { stderr += s; } },
    get out() { return stdout; },
    get err() { return stderr; },
  };
}

test('official progress (PaceMaker) and appsec (TinFoil) lanes enforce writer/verifier vs read-only contracts', () => {
  const plan = planFlashmob({
    name: 'pacemaker-tinfoil-check',
    host: 'antigravity',
    slices: [
      {
        id: 'q-briefing',
        lane: 'progress',
        summary: 'Draft quarterly verified progress briefing',
        owns: ['deliverables/q-briefing.md'],
        writes: true,
        doneWhen: 'Receipt-backed Q1-to-Q2 briefing passes privacy check',
      },
      {
        id: 'appsec-pass',
        lane: 'appsec',
        summary: 'Verify exploitability of scanner alerts read-only',
        owns: ['src/api.js'],
        writes: true,
        doneWhen: 'SARIF proof report covers every confirmed exposure',
      },
    ],
  });

  const pace = plan.members.find((m) => m.handle === 'q-briefing');
  assert.equal(pace.personaId, 'pacemaker');
  assert.equal(pace.skill, 'pacemaker');
  assert.equal(pace.writes, true);
  assert.equal(pace.spawn, 'self');

  const paceVerifier = plan.members.find((m) => m.kind === 'verifier' && m.handle === 'pacemaker-auditor');
  assert.ok(paceVerifier, 'PaceMaker writer slice should pair with pacemaker-auditor verifier');
  assert.equal(paceVerifier.skill, 'pacemaker-audit');
  assert.equal(paceVerifier.writes, false);
  assert.equal(paceVerifier.spawn, 'research');

  const tinfoil = plan.members.find((m) => m.handle === 'appsec-pass');
  assert.equal(tinfoil.personaId, 'tinfoil');
  assert.equal(tinfoil.skill, 'tinfoil-audit');
  assert.equal(tinfoil.writes, false);
  assert.equal(tinfoil.writesForcedOff, true);
  assert.equal(tinfoil.spawn, 'research');
  assert.equal(
    plan.members.filter((m) => m.kind === 'verifier' && m.handle === 'tinfoil-auditor').length,
    0,
    'read-only appsec lane should not generate a redundant second verifier'
  );
});

test('all 3 FlashMob showcase scenarios pass plan validation, negative starter controls, and positive reference controls', async () => {
  const scenarios = loadScenarios();
  assert.deepEqual(
    scenarios.map((s) => s.id),
    SCENARIO_IDS
  );

  const runs = await runFullSuite(scenarios);
  assert.equal(runs.length, 3);

  for (const run of runs) {
    assert.equal(run.planOk, true, `${run.scenario.id}: plan.json failed (${run.planError})`);
    assert.equal(run.planSliceCount, 4, `${run.scenario.id}: expected 4 specialist lanes`);
    assert.ok(run.planVerifierCount >= 1, `${run.scenario.id}: expected at least 1 independent read-only verifier`);
    assert.equal(
      run.starterAllLanesFailed,
      true,
      `${run.scenario.id}: every lane must fail on flawed starter/ fixture`
    );
    assert.equal(
      run.reference.passed,
      true,
      `${run.scenario.id}: reference/ fixture must pass all checks (${run.reference.passedCount}/${run.reference.totalCount})`
    );
    assert.equal(
      run.reference.passedCount,
      run.reference.totalCount,
      `${run.scenario.id}: reference/ must pass 100% of lane and verifier checks`
    );
    for (const lane of run.reference.lanes) {
      for (const check of lane.checks) {
        assert.ok(check.label && check.label !== 'check', `${run.scenario.id}: check missing descriptive label`);
        assert.ok(check.evidence && check.evidence.length > 0, `${run.scenario.id}/${check.label}: check missing evidence`);
      }
    }
    assert.ok(fs.existsSync(run.scenario.promptPath), `${run.scenario.id}: PROMPT.md must exist`);
  }
});

test('CLI --init creates a clean sandbox and --verify grades both starter (FAIL) and completed output (PASS) with a Markdown report', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-scenarios-'));
  try {
    const sandbox = path.join(tmpRoot, 'scenario-2-run');

    // 1. Initialize sandbox for Scenario 2
    const initIo = createBufferIo();
    const initCode = await runCli(['--init', '2', '--out', sandbox], initIo);
    assert.equal(initCode, 0, `init failed: ${initIo.err}`);
    assert.ok(fs.existsSync(path.join(sandbox, 'PROMPT.md')));
    assert.ok(fs.existsSync(path.join(sandbox, 'plan.json')));
    assert.ok(fs.existsSync(path.join(sandbox, 'src', 'booking-service.js')));

    // 2. Verify untouched starter sandbox -> must FAIL and write VERIFICATION_REPORT.md
    const failIo = createBufferIo();
    const failCode = await runCli(['--verify', sandbox, '--scenario', '2'], failIo);
    assert.equal(failCode, 1);
    const reportPath = path.join(sandbox, 'VERIFICATION_REPORT.md');
    assert.ok(fs.existsSync(reportPath), 'VERIFICATION_REPORT.md should be generated for review');
    const failReport = fs.readFileSync(reportPath, 'utf8');
    assert.match(failReport, /Overall Result:\*\* \*\*FAIL\*\*/);
    assert.match(failReport, /EdgeLord/);

    // 3. Apply reference deliverables into sandbox (simulating completed agent run) and re-verify -> must PASS
    const scenarios = loadScenarios();
    const refDir = scenarios[1].referenceDir;
    fs.cpSync(refDir, sandbox, { recursive: true, force: true });

    const passIo = createBufferIo();
    const passCode = await runCli(['--verify', sandbox, '--scenario', '2'], passIo);
    assert.equal(passCode, 0, `expected PASS on completed sandbox:\n${passIo.out}\n${passIo.err}`);
    const passReport = fs.readFileSync(reportPath, 'utf8');
    assert.match(passReport, /Overall Result:\*\* \*\*PASS\*\*/);
    assert.match(passReport, /18\/18 checks passed/);
    assert.doesNotMatch(passReport, /— check\b/, 'report must not contain placeholder check labels');

    // 4. Symlink hardening: refuse symlinked --report target and missing flag values
    const victim = path.join(tmpRoot, 'victim.txt');
    fs.writeFileSync(victim, 'untouched', 'utf8');
    const symReport = path.join(tmpRoot, 'sym-report.md');
    fs.symlinkSync(victim, symReport);
    const symIo = createBufferIo();
    const symCode = await runCli(['--verify', sandbox, '--scenario', '2', '--report', symReport], symIo);
    assert.equal(symCode, 1, 'symlinked report target must fail closed');
    assert.equal(fs.readFileSync(victim, 'utf8'), 'untouched');

    const missingValIo = createBufferIo();
    const missingValCode = await runCli(['--all', '--report'], missingValIo);
    assert.equal(missingValCode, 1, 'missing --report value must fail with exit 1');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('E2E harness adapters scrub dangerous env, harden Windows shims, and never leak reference/ paths in prompts', () => {
  const scenarios = loadScenarios();
  for (const id of HARNESS_PRIORITY) {
    const spec = HARNESS_ADAPTERS[id];
    const inv = spec.buildInvocation({
      prompt: 'Test prompt body',
      cwd: '/tmp/sandbox',
      promptFile: '/tmp/sandbox/.e2e-artifacts/prompt.txt',
      lastMessagePath: '/tmp/sandbox/.e2e-artifacts/last-message.txt',
      model: 'test-model',
      effort: 'medium',
      timeoutMs: 120000,
    });
    assert.ok(Array.isArray(inv.args) && inv.args.length > 0, `${id} must return array args`);
    assert.ok(inv.args.every((a) => typeof a === 'string'), `${id} args must be strings`);
  }

  assert.throws(() => parseTimeoutSeconds('0'), /Invalid --timeout/);
  assert.throws(() => parseTimeoutSeconds('abc'), /Invalid --timeout/);
  assert.throws(() => formatSafeWindowsShim('C:\\node.exe', 'C:\\a"b\\cli.js'), /unsafe Windows shim/i);
  assert.match(formatSafeWindowsShim('C:\\node.exe', 'C:\\%TEMP%\\cli.js'), /%%TEMP%%/);

  const scrubbed = buildChildEnv(
    {
      PATH: '/usr/bin',
      NODE_OPTIONS: '--require=/tmp/evil.js',
      LD_PRELOAD: '/tmp/evil.so',
      CLAUDECODE: '1',
      AGY_SESSION_ID: 'nested',
    },
    '/tmp/shims',
    'claude'
  );
  assert.equal(scrubbed.NODE_OPTIONS, undefined);
  assert.equal(scrubbed.LD_PRELOAD, undefined);
  assert.equal(scrubbed.CLAUDECODE, undefined);
  assert.equal(scrubbed.AGY_SESSION_ID, undefined);
  assert.equal(scrubbed.CREW_HARNESS, 'claude');

  for (const scenario of scenarios) {
    const prompt = buildE2ePrompt(scenario, 'codex', '/tmp/isolated-sandbox');
    assert.equal(prompt.includes('/reference'), false, `${scenario.id} prompt must never leak reference/`);
    assert.equal(prompt.includes('examples/scenarios'), false, `${scenario.id} prompt must not point at examples/scenarios`);
  }
});

test('live --e2e mode rejects no-op agents and missing binaries cleanly', async () => {
  if (process.platform === 'win32') return;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-e2e-hostile-'));
  try {
    // 1. Hostile case: agent exits 0 without touching any files -> must FAIL E2E
    const noopAgentBin = path.join(tmpRoot, 'noop-agent');
    fs.writeFileSync(noopAgentBin, '#!/usr/bin/env sh\necho "did nothing"\nexit 0\n', { mode: 0o755 });
    const noopIo = createBufferIo();
    const noopCode = await runCli(
      ['--e2e', '1', '--harness', 'claude', '--harness-bin', noopAgentBin, '--out', path.join(tmpRoot, 's1-noop'), '--json'],
      noopIo
    );
    assert.equal(noopCode, 1, 'no-op agent must fail E2E');
    const noopPayload = JSON.parse(noopIo.out);
    assert.equal(noopPayload.ok, false);
    assert.equal(noopPayload.runs[0].artifacts.all.length, 0);

    // 2. Hostile case: missing harness binary on empty PATH fails closed
    const missingIo = createBufferIo();
    const missingCode = await runCli(['--e2e', '1', '--harness', 'codex'], missingIo, { HOME: tmpRoot, PATH: '' });
    assert.equal(missingCode, 1);
    assert.match(missingIo.err, /not found on PATH/i);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
