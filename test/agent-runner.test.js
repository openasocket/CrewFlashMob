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
  invokeLocalHarness,
  recordWaveRunTelemetry,
} = require('../lib/agent-runner');
const { planFlashmob } = require('../lib/flashmob');
const { listWaveEvents } = require('../lib/wave-telemetry');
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

test('opt-in telemetryDb in agent-runner records waves without double-counting verifier owns, fails closed on symlinks/invalid backend, and preserves run result on post-run error', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-agent-runner-telemetry-'));
  try {
    const sandboxDir = path.join(tmpDir, 'sandbox');
    const artifactsDir = path.join(tmpDir, 'artifacts');
    const binDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(sandboxDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    // Validated plan.json has 2 worker files + verifier mirroring the same 2 files.
    // readSandboxPlanDefaults MUST count only worker owns (2, not 4).
    const plan = planFlashmob({
      name: 'runner-telemetry-demo',
      host: 'claude',
      slices: [
        { id: 'slice-a', lane: 'implement', summary: 'a', owns: ['lib/a.js'], writes: true, doneWhen: 'ok' },
        { id: 'slice-b', lane: 'implement', summary: 'b', owns: ['lib/b.js'], writes: true, doneWhen: 'ok' },
      ],
    });
    fs.writeFileSync(path.join(sandboxDir, 'plan.json'), JSON.stringify(plan, null, 2), 'utf8');

    const mockClaude = path.join(binDir, 'claude');
    writeExecutableScript(
      mockClaude,
      `#!/usr/bin/env node
process.stdout.write('{"input_tokens": 1200, "output_tokens": 300, "cached_tokens": 100, "cost_usd": 0.015}\\n');
`
    );

    const dbPath = path.join(tmpDir, 'runner.sqlite');

    // 1. Pre-flight rejects invalid telemetry backend and symlinked dbPath before spawning
    const symDb = path.join(tmpDir, 'sym.sqlite');
    fs.symlinkSync(dbPath, symDb);
    assert.throws(
      () =>
        invokeLocalHarness({
          harnessId: 'claude',
          binaryPath: mockClaude,
          prompt: 'hi',
          cwd: sandboxDir,
          artifactsDir,
          telemetryDb: symDb,
        }),
      /symlink/i
    );
    assert.throws(
      () =>
        invokeLocalHarness({
          harnessId: 'claude',
          binaryPath: mockClaude,
          prompt: 'hi',
          cwd: sandboxDir,
          artifactsDir,
          telemetryDb: dbPath,
          telemetry: { backend: 'bogus-backend' },
        }),
      /Invalid SQLite backend/i
    );

    // 2. recordWaveRunTelemetry rejects symlinked cwd before path.resolve
    const symSandbox = path.join(tmpDir, 'sandbox-link');
    fs.symlinkSync(sandboxDir, symSandbox);
    assert.throws(
      () =>
        recordWaveRunTelemetry({
          telemetryDb: dbPath,
          cwd: `${symSandbox}${path.sep}..${path.sep}sandbox`,
          execution: { exitCode: 0, durationMs: 50, timedOut: false },
        }),
      /symlink/i
    );

    // 3. Happy path invokeLocalHarness with opt-in telemetryDb
    const res = await invokeLocalHarness({
      harnessId: 'claude',
      binaryPath: mockClaude,
      prompt: 'hi',
      cwd: sandboxDir,
      artifactsDir,
      model: 'claude-3-7-sonnet',
      telemetryDb: dbPath,
      telemetry: { sliceId: 'wave-a', personaId: 'neckbeard', retryCount: 1 },
    });
    assert.equal(res.exitCode, 0);
    assert.ok(res.telemetry && res.telemetry.ok === true);
    assert.equal(res.telemetry.event.flashmob_slug, 'runner-telemetry-demo');
    assert.equal(res.telemetry.event.files_owned_count, 2, 'must not double-count verifier owns');
    assert.equal(res.telemetry.event.input_tokens, 1200);
    assert.equal(res.telemetry.event.output_tokens, 300);
    assert.equal(res.telemetry.event.cached_tokens, 100);
    assert.equal(res.telemetry.event.estimated_cost_usd, 0.015);
    assert.equal(res.telemetry.event.worker_model_family, 'anthropic');

    const stored = listWaveEvents({ dbPath });
    assert.equal(stored.events.length, 1);
    assert.equal(stored.events[0].files_owned_count, 2);

    // 4. Post-run persistence failure degrades gracefully without discarding completed run result
    const tamperScript = path.join(binDir, 'claude-tamper');
    const postErrDb = path.join(tmpDir, 'post-err.sqlite');
    writeExecutableScript(
      tamperScript,
      `#!/usr/bin/env node
const fs = require('fs');
fs.mkdirSync(${JSON.stringify(postErrDb)});
process.stdout.write('completed work\\n');
`
    );
    const degraded = await invokeLocalHarness({
      harnessId: 'claude',
      binaryPath: tamperScript,
      prompt: 'hi',
      cwd: sandboxDir,
      artifactsDir: path.join(tmpDir, 'artifacts-degraded'),
      telemetryDb: postErrDb,
    });
    assert.equal(degraded.exitCode, 0, 'completed run exitCode must be preserved');
    assert.equal(degraded.telemetry, null);
    assert.match(degraded.telemetryError, /must be a regular file/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HARNESS_ADAPTERS.claude isolates global plugins via --setting-sources "" + --strict-mcp-config, scopes --plugin-dir minimally, excludes TinFoil on writable slices, gates --mcp-config, and preserves --team', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-claude-scoped-'));
  try {
    const fakeHome = path.join(tmpDir, 'home');
    const pluginCache = path.join(fakeHome, '.claude', 'plugins', 'cache');
    const makeFakePlugin = (id, ver = '0.2.0') => {
      const dir = path.join(pluginCache, id, id, ver);
      fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: id, version: ver }), 'utf8');
      return dir;
    };
    const flashmobDir = makeFakePlugin('crew-flashmob', '0.6.0');
    const neckbeardDir = makeFakePlugin('neckbeard', '0.4.2');
    const edgelordDir = makeFakePlugin('edgelord', '0.2.2');
    const hipsterDir = makeFakePlugin('hipster', '0.3.2');
    const tinfoilDir = makeFakePlugin('tinfoil', '0.2.3');
    // Populate extra unused global plugins to prove they are NEVER mounted eagerly
    makeFakePlugin('storyteller', '0.2.2');
    makeFakePlugin('cloutchaser', '0.2.2');
    makeFakePlugin('dealmaker', '0.2.2');

    const env = { HOME: fakeHome, USERPROFILE: fakeHome };
    const getFlagValues = (args, flag) => {
      const vals = [];
      for (let i = 0; i < args.length; i += 1) {
        if (args[i] === flag && i + 1 < args.length) vals.push(args[i + 1]);
      }
      return vals;
    };

    // 1. Default writable implementation slice: CrewFlashMob + NeckBeard ONLY, isolated global settings & strict MCP
    const implInv = HARNESS_ADAPTERS.claude.buildInvocation({
      prompt: 'Implement auth',
      slicePersona: 'neckbeard',
      writes: true,
      hasWebUi: false,
      mcpConfig: '/tmp/chrome-devtools.mcp.json',
      env,
    });
    assert.deepEqual(getFlagValues(implInv.args, '--setting-sources'), ['']);
    assert.ok(implInv.args.includes('--strict-mcp-config'));
    assert.deepEqual(getFlagValues(implInv.args, '--plugin-dir'), [flashmobDir, neckbeardDir]);
    assert.deepEqual(getFlagValues(implInv.args, '--mcp-config'), [], 'non-UI slice must not attach --mcp-config');
    assert.deepEqual(implInv.activePersonas, ['flashmob', 'neckbeard']);

    // 2. TinFoil is NEVER mounted on writable slices (even if listed in activePersonas, team: all, or explicit pluginDirs)
    const writableWithTinfoil = HARNESS_ADAPTERS.claude.buildInvocation({
      prompt: 'Edit code',
      activePersonas: ['neckbeard', 'tinfoil'],
      writes: true,
      env,
    });
    assert.deepEqual(writableWithTinfoil.activePersonas, ['flashmob', 'neckbeard']);
    assert.equal(getFlagValues(writableWithTinfoil.args, '--plugin-dir').includes(tinfoilDir), false);

    const explicitDirsWithTinfoil = HARNESS_ADAPTERS.claude.buildInvocation({
      prompt: 'Edit code',
      pluginDirs: [flashmobDir, neckbeardDir, tinfoilDir],
      writes: true,
    });
    assert.deepEqual(getFlagValues(explicitDirsWithTinfoil.args, '--plugin-dir'), [flashmobDir, neckbeardDir]);

    // 3. Read-only audit slice explicitly requesting TinFoil DOES mount TinFoil
    const roTinfoil = HARNESS_ADAPTERS.claude.buildInvocation({
      prompt: 'Read-only AppSec audit',
      slicePersona: 'tinfoil',
      writes: false,
      env,
    });
    assert.deepEqual(roTinfoil.activePersonas, ['flashmob', 'tinfoil']);
    assert.deepEqual(getFlagValues(roTinfoil.args, '--plugin-dir'), [flashmobDir, tinfoilDir]);

    // 4. UI task with Hipster + hasWebUi: true attaches --mcp-config; hasWebUi: false excludes Hipster and MCP
    const uiHipster = HARNESS_ADAPTERS.claude.buildInvocation({
      prompt: 'Verify dashboard UI',
      slicePersona: 'hipster',
      writes: true,
      hasWebUi: true,
      mcpConfig: '/tmp/chrome-devtools.mcp.json',
      env,
    });
    assert.deepEqual(uiHipster.activePersonas, ['flashmob', 'hipster']);
    assert.deepEqual(getFlagValues(uiHipster.args, '--plugin-dir'), [flashmobDir, hipsterDir]);
    assert.deepEqual(getFlagValues(uiHipster.args, '--mcp-config'), ['/tmp/chrome-devtools.mcp.json']);

    const nonUiHipster = HARNESS_ADAPTERS.claude.buildInvocation({
      prompt: 'Backend task',
      activePersonas: ['neckbeard', 'hipster'],
      writes: true,
      hasWebUi: false,
      mcpConfig: '/tmp/chrome-devtools.mcp.json',
      env,
    });
    assert.deepEqual(nonUiHipster.activePersonas, ['flashmob', 'neckbeard']);
    assert.deepEqual(getFlagValues(nonUiHipster.args, '--mcp-config'), []);

    // 5. Explicit --team override preserves wider caller roster (still excluding TinFoil on writable sessions)
    const teamInv = HARNESS_ADAPTERS.claude.buildInvocation({
      prompt: 'Cross-functional sprint',
      team: 'neckbeard,edgelord,hipster,tinfoil',
      writes: true,
      hasWebUi: false,
      env,
    });
    assert.deepEqual(teamInv.activePersonas, ['flashmob', 'neckbeard', 'edgelord', 'hipster']);
    assert.deepEqual(getFlagValues(teamInv.args, '--plugin-dir'), [flashmobDir, neckbeardDir, edgelordDir, hipsterDir]);

    // 6. single-freehand topology mounts 0 plugins
    const freehandInv = HARNESS_ADAPTERS.claude.buildInvocation({
      prompt: 'Freehand baseline',
      topology: 'single-freehand',
      env,
    });
    assert.deepEqual(freehandInv.activePersonas, []);
    assert.deepEqual(getFlagValues(freehandInv.args, '--plugin-dir'), []);

    // 7. invokeLocalHarness forwards exact scoped argv to spawned claude process
    const sandboxDir = path.join(tmpDir, 'sandbox');
    const artifactsDir = path.join(tmpDir, 'artifacts');
    fs.mkdirSync(sandboxDir, { recursive: true });
    const argvEchoScript = path.join(tmpDir, 'claude-echo');
    writeExecutableScript(
      argvEchoScript,
      `#!${process.execPath}\nconsole.log(JSON.stringify(process.argv.slice(2)));\n`
    );
    const runRes = await invokeLocalHarness({
      harnessId: 'claude',
      binaryPath: argvEchoScript,
      prompt: 'Stage 3 check',
      cwd: sandboxDir,
      artifactsDir,
      slicePersona: 'edgelord',
      writes: false,
      env,
    });
    assert.equal(runRes.exitCode, 0);
    assert.deepEqual(runRes.activePersonas, ['flashmob', 'edgelord']);
    assert.deepEqual(runRes.pluginDirs, [flashmobDir, edgelordDir]);
    assert.deepEqual(getFlagValues(runRes.args, '--setting-sources'), ['']);
    assert.ok(runRes.args.includes('--strict-mcp-config'));
    assert.deepEqual(getFlagValues(runRes.args, '--plugin-dir'), [flashmobDir, edgelordDir]);
    assert.equal(runRes.turnCapHit, false);

    // 8. Claude invocation forwards valid maxTurns and invokeLocalHarness raises turnCapAlert when agent hits turn cap
    const turnCapScript = path.join(tmpDir, 'claude-turncap');
    writeExecutableScript(
      turnCapScript,
      `#!${process.execPath}\nconsole.error('Error: Reached max turns (60)');\nprocess.exit(1);\n`
    );
    const capRes = await invokeLocalHarness({
      harnessId: 'claude',
      binaryPath: turnCapScript,
      prompt: 'Audit large shard',
      cwd: sandboxDir,
      artifactsDir: path.join(tmpDir, 'artifacts-turncap'),
      slicePersona: 'tinfoil',
      writes: false,
      maxTurns: 60,
      env,
    });
    assert.deepEqual(getFlagValues(capRes.args, '--max-turns'), ['60']);
    assert.equal(capRes.turnCapHit, true);
    assert.ok(capRes.turnCapAlert && /TURN CAP ALERT/.test(capRes.turnCapAlert.message));
    assert.equal(capRes.turnCapAlert.maxTurns, 60);
    const capTranscript = fs.readFileSync(capRes.transcriptPath, 'utf8');
    assert.match(capTranscript, /\[TURN CAP ALERT\]/);

    // 9. invokeLocalHarness adheres to plan.json recommendedMaxTurns automatically, and solo mode never gets a low turn cap
    fs.writeFileSync(
      path.join(sandboxDir, 'plan.json'),
      JSON.stringify({ name: 'big-build', recommendedMaxTurns: 230, activePersonas: ['neckbeard'] }),
      'utf8'
    );
    const planAdherenceRes = await invokeLocalHarness({
      harnessId: 'claude',
      binaryPath: argvEchoScript,
      prompt: 'Execute build wave',
      cwd: sandboxDir,
      artifactsDir: path.join(tmpDir, 'artifacts-plan-turns'),
      slicePersona: 'neckbeard',
      writes: true,
      env,
    });
    assert.deepEqual(getFlagValues(planAdherenceRes.args, '--max-turns'), ['230']);

    const soloRes = await invokeLocalHarness({
      harnessId: 'claude',
      binaryPath: argvEchoScript,
      prompt: 'Solo feature work',
      cwd: sandboxDir,
      artifactsDir: path.join(tmpDir, 'artifacts-solo-turns'),
      topology: 'single-freehand',
      writes: true,
      env,
    });
    const soloTurns = Number(getFlagValues(soloRes.args, '--max-turns')[0]);
    assert.ok(Number.isInteger(soloTurns) && soloTurns >= 100, `solo mode must receive >= 100 turns, got ${soloTurns}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
