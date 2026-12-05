'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  HARNESS_PRIORITY,
  HARNESS_ADAPTERS,
  detectAvailableHarnesses,
  resolveHarnessSelection,
  buildE2ePrompt,
  initSandboxGitRepo,
  collectSandboxArtifactChanges,
} = require('../lib/agent-runner');
const { loadScenarios, runCli } = require('../scripts/run-scenarios');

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

function writeExecutableScript(filePath, body) {
  fs.writeFileSync(filePath, body, 'utf8');
  fs.chmodSync(filePath, 0o755);
}

test('HARNESS_ADAPTERS covers all 9 local AI agent harnesses with shell-free argv invocations', () => {
  assert.equal(HARNESS_PRIORITY.length, 9);
  for (const id of HARNESS_PRIORITY) {
    const adapter = HARNESS_ADAPTERS[id];
    assert.ok(adapter, `missing adapter for ${id}`);
    assert.ok(Array.isArray(adapter.binaries) && adapter.binaries.length >= 1);
    const inv = adapter.buildInvocation({
      prompt: 'Run flashmob scenario',
      cwd: '/tmp/sandbox',
      promptFile: '/tmp/prompt.txt',
      lastMessagePath: '/tmp/last.txt',
      model: 'test-model',
    });
    assert.ok(Array.isArray(inv.args) && inv.args.length >= 2);
    assert.ok(inv.args.every((a) => typeof a === 'string'));
  }
});

test('detectAvailableHarnesses and resolveHarnessSelection honor PATH, runtime host, and fail closed when missing', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-harness-detect-'));
  try {
    const fakeBinDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(fakeBinDir);
    writeExecutableScript(path.join(fakeBinDir, 'claude'), '#!/bin/sh\necho ok\n');
    writeExecutableScript(path.join(fakeBinDir, 'codex'), '#!/bin/sh\necho ok\n');

    const env = { PATH: fakeBinDir };
    const found = detectAvailableHarnesses(env);
    assert.equal(found.find((h) => h.id === 'claude').available, true);
    assert.equal(found.find((h) => h.id === 'codex').available, true);
    assert.equal(found.find((h) => h.id === 'gemini').available, false);

    // Explicit selection works
    const explicit = resolveHarnessSelection('claude', env);
    assert.equal(explicit.id, 'claude');

    // Auto picks active runtime harness when available
    const runtimeAuto = resolveHarnessSelection('auto', { PATH: fakeBinDir, CLAUDECODE: '1' });
    assert.equal(runtimeAuto.id, 'claude');

    // Auto falls back to priority order when no runtime env var is set
    const fallbackAuto = resolveHarnessSelection('auto', env);
    assert.equal(fallbackAuto.id, 'codex');

    // Missing requested harness fails closed
    assert.throws(() => resolveHarnessSelection('gemini', env), /not found on PATH/);
    assert.throws(() => resolveHarnessSelection('bogus-cli', env), /Unsupported harness/);
    assert.throws(() => resolveHarnessSelection('auto', { PATH: path.join(tmpDir, 'empty') }), /No supported local AI agent harness/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('buildE2ePrompt embeds isolation rules, scenario brief, and board validation instructions', () => {
  const scenarios = loadScenarios();
  for (const s of scenarios) {
    const prompt = buildE2ePrompt(s, 'codex', '/tmp/e2e-sandbox');
    assert.match(prompt, /Work STRICTLY inside the current working directory/);
    assert.match(prompt, /crew-flashmob board validate/);
    assert.match(prompt, new RegExp(s.meta.slug));
    assert.match(prompt, /\/crew-flashmob/);
  }
});

test('--e2e executes a spawned local agent harness from starter/ (never reference/), captures transcript & git diff, and grades real output', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-e2e-mock-'));
  try {
    const fakeBinDir = path.join(tmpDir, 'bin');
    const outRoot = path.join(tmpDir, 'runs');
    fs.mkdirSync(fakeBinDir);

    // Build a mock local `claude` binary that actually runs inside the sandbox,
    // invokes the injected `crew-flashmob` CLI on PATH, develops Scenario 01's
    // deliverables from scratch inside cwd, and posts to the board.
    const scenarios = loadScenarios();
    const s1Ref = scenarios[0].referenceDir;
    const mockClaude = path.join(fakeBinDir, 'claude');
    writeExecutableScript(
      mockClaude,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Confirm starter baseline exists and NO reference/ directory leaked into the sandbox
if (!fs.existsSync('site/index.html') || !fs.existsSync('plan.json')) {
  console.error('Missing starter files in sandbox');
  process.exit(2);
}
if (fs.existsSync('reference')) {
  console.error('reference/ must never be seeded into E2E sandbox');
  process.exit(3);
}

// Confirm injected crew-flashmob shim works on PATH
const planOut = execFileSync('crew-flashmob', ['plan', '--json'], {
  input: fs.readFileSync('plan.json', 'utf8'),
  encoding: 'utf8',
});
const plan = JSON.parse(planOut);
console.log('[mock-claude] validated plan:', plan.name, 'host:', plan.host);

// Simulate the local agent harness writing every required deliverable
const refDir = ${JSON.stringify(s1Ref)};
fs.cpSync(refDir, process.cwd(), { recursive: true, force: true });
console.log('[mock-claude] developed deliverables and posted verifier sign-off to board.md');
`
    );

    const testEnv = {
      ...process.env,
      PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH || ''}`,
    };

    // 1. Dry-run mode creates sandbox + prompt without running the agent
    const dryIo = createBufferIo();
    const dryCode = await runCli(
      ['--e2e', '1', '--harness', 'claude', '--out', path.join(outRoot, 'dry'), '--dry-run'],
      dryIo,
      testEnv
    );
    assert.equal(dryCode, 0, `dry-run failed: ${dryIo.err}`);
    assert.match(dryIo.out, /DRY-RUN/);
    assert.ok(fs.existsSync(path.join(outRoot, 'dry', '01-product-page-privacy', '.e2e-artifacts', 'prompt.txt')));

    // 2. Real E2E mode invokes the spawned local harness, captures transcript + diff, verifies, and writes reports
    const e2eIo = createBufferIo();
    const liveOut = path.join(outRoot, 'live');
    const e2eCode = await runCli(
      ['--e2e', '1', '--harness', 'claude', '--out', liveOut, '--timeout', '60'],
      e2eIo,
      testEnv
    );
    assert.equal(e2eCode, 0, `E2E run failed:\n${e2eIo.out}\n${e2eIo.err}`);
    assert.match(e2eIo.out, /\[PASS\] 18\/18 checks/);

    const sandbox = path.join(liveOut, '01-product-page-privacy');
    const reportText = fs.readFileSync(path.join(sandbox, 'VERIFICATION_REPORT.md'), 'utf8');
    const transcriptText = fs.readFileSync(path.join(sandbox, '.e2e-artifacts', 'agent-transcript.log'), 'utf8');
    const diffText = fs.readFileSync(path.join(sandbox, '.e2e-artifacts', 'workspace.diff'), 'utf8');
    const summaryText = fs.readFileSync(path.join(liveOut, 'E2E_SUMMARY_REPORT.md'), 'utf8');

    assert.match(reportText, /Live Local Agent E2E Execution Metadata/);
    assert.match(reportText, /Claude Code CLI/);
    assert.match(reportText, /Overall Result:\*\* \*\*PASS\*\*/);
    assert.match(transcriptText, /\[mock-claude\] validated plan: product-page-privacy host: claude/);
    assert.match(diffText, /site\/index\.html/);
    assert.match(summaryText, /ALL PASSED/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('initSandboxGitRepo disables commit/tag signing so global gpgsign=true never hangs or fails baseline commit', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-git-gpgsign-'));
  try {
    const sandboxDir = path.join(tmpDir, 'sandbox');
    fs.mkdirSync(sandboxDir, { recursive: true });
    fs.writeFileSync(path.join(sandboxDir, 'starter.txt'), 'hello\n', 'utf8');

    const hostileGitConfig = path.join(tmpDir, 'hostile.gitconfig');
    fs.writeFileSync(
      hostileGitConfig,
      '[commit]\n\tgpgsign = true\n[tag]\n\tgpgsign = true\n[gpg]\n\tprogram = /nonexistent/broken-signer\n',
      'utf8'
    );

    const env = { ...process.env, GIT_CONFIG_GLOBAL: hostileGitConfig };
    const init = initSandboxGitRepo(sandboxDir, env);
    assert.equal(init.initialized, true, `baseline commit must succeed despite global gpgsign: ${init.reason}`);

    const changes = collectSandboxArtifactChanges(sandboxDir, env);
    assert.equal(changes.gitTracked, true);
    assert.equal(changes.all.length, 0, 'clean baseline sandbox must report zero uncommitted artifact changes');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
