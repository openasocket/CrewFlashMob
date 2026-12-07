'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { planFlashmob } = require('../lib/flashmob');
const {
  loadExecutiveTopics,
  resolveTopicSelection,
  promptForTopicInteractive,
} = require('../lib/scenario-topics');
const {
  buildPptxBuffer,
  readPptx,
} = require('../examples/scenarios/04-executive-ppt-deck/pptx-util');
const { parseCueYaml, validateCueConfig } = require('../lib/cue-yaml');
const { renderWatchFrame } = require('../lib/live-monitor');
const { PassThrough } = require('node:stream');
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

test('official progress (PaceMaker), appsec (TinFoil), and crypto (CipherPunk) lanes enforce writer/verifier vs read-only contracts', () => {
  const plan = planFlashmob({
    name: 'pacemaker-tinfoil-cipherpunk-check',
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
      {
        id: 'pqc-envelope',
        lane: 'crypto',
        summary: 'Implement agile {v,alg,kid} X25519MLKEM768 envelope boundary',
        owns: ['src/crypto/envelope.js'],
        writes: true,
        doneWhen: 'Round-trip, tamper, and downgrade-resistance KAT tests pass',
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

  const cipherpunk = plan.members.find((m) => m.handle === 'pqc-envelope');
  assert.equal(cipherpunk.personaId, 'cipherpunk');
  assert.equal(cipherpunk.skill, 'cipherpunk');
  assert.equal(cipherpunk.writes, true);
  assert.equal(cipherpunk.spawn, 'self');

  const cipherpunkVerifier = plan.members.find((m) => m.kind === 'verifier' && m.handle === 'cipherpunk-verifier');
  assert.ok(cipherpunkVerifier, 'CipherPunk writer slice should pair with cipherpunk-verifier');
  assert.equal(cipherpunkVerifier.skill, 'cipherpunk-verify');
  assert.equal(cipherpunkVerifier.writes, false);
  assert.equal(cipherpunkVerifier.spawn, 'research');
});

test('all 6 FlashMob showcase scenarios pass plan validation, negative starter controls, and positive reference controls', async () => {
  const scenarios = loadScenarios();
  assert.deepEqual(
    scenarios.map((s) => s.id),
    SCENARIO_IDS
  );

  const runs = await runFullSuite(scenarios);
  assert.equal(runs.length, 6);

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

test('--e2e persists artifacts in the execution working directory (default ./crew-flashmob-e2e-runs/ and --out .) instead of deleting temp files', async () => {
  if (process.platform === 'win32') return;
  const callerWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-caller-cwd-'));
  try {
    const scenarios = loadScenarios();
    const refDir = scenarios[0].referenceDir;
    const mockAgentBin = path.join(callerWorkDir, 'mock-codex');
    fs.writeFileSync(
      mockAgentBin,
      `#!${process.execPath}
const fs = require('node:fs');
fs.cpSync(${JSON.stringify(refDir)}, process.cwd(), { recursive: true, force: true });
console.log('built artifacts from scratch');
`,
      { encoding: 'utf8', mode: 0o755 }
    );

    // 1. No --out passed -> persists inside <cwd>/crew-flashmob-e2e-runs/<timestamp>-codex/
    const defaultIo = createBufferIo();
    defaultIo.cwd = callerWorkDir;
    const defaultCode = await runCli(
      ['--e2e', '1', '--harness', 'codex', '--harness-bin', mockAgentBin, '--json'],
      defaultIo
    );
    assert.equal(defaultCode, 0, `default cwd E2E failed:\n${defaultIo.out}\n${defaultIo.err}`);
    const defaultPayload = JSON.parse(defaultIo.out);
    assert.equal(defaultPayload.ok, true);
    assert.ok(
      defaultPayload.outRoot.startsWith(path.join(callerWorkDir, 'crew-flashmob-e2e-runs') + path.sep),
      `expected outRoot inside caller cwd/crew-flashmob-e2e-runs, got ${defaultPayload.outRoot}`
    );
    assert.equal(defaultPayload.runs[0].cleanedUp, false);
    assert.ok(fs.existsSync(path.join(defaultPayload.runs[0].sandboxDir, 'site', 'index.html')));
    assert.ok(fs.existsSync(path.join(defaultPayload.runs[0].sandboxDir, 'VERIFICATION_REPORT.md')));
    assert.ok(fs.existsSync(path.join(defaultPayload.runs[0].sandboxDir, '.e2e-artifacts', 'agent-transcript.log')));
    assert.ok(fs.existsSync(path.join(defaultPayload.runs[0].sandboxDir, '.e2e-artifacts', 'workspace.diff')));
    assert.ok(fs.existsSync(path.join(defaultPayload.runs[0].sandboxDir, '.e2e-artifacts', 'changed-files.json')));
    assert.ok(fs.existsSync(path.join(defaultPayload.outRoot, 'E2E_SUMMARY_REPORT.md')));

    // 2. Explicit --out . -> writes directly into callerWorkDir and persists
    const dotDir = path.join(callerWorkDir, 'direct-dot');
    fs.mkdirSync(dotDir, { recursive: true });
    const dotIo = createBufferIo();
    dotIo.cwd = dotDir;
    const dotCode = await runCli(
      ['--e2e', '1', '--harness', 'codex', '--harness-bin', mockAgentBin, '--out', '.', '--json'],
      dotIo
    );
    assert.equal(dotCode, 0, `--out . E2E failed:\n${dotIo.out}\n${dotIo.err}`);
    const dotPayload = JSON.parse(dotIo.out);
    assert.equal(dotPayload.outRoot, dotDir);
    assert.ok(fs.existsSync(path.join(dotDir, '01-product-page-privacy', 'site', 'index.html')));
    assert.ok(fs.existsSync(path.join(dotDir, '01-product-page-privacy', 'VERIFICATION_REPORT.md')));
    assert.ok(fs.existsSync(path.join(dotDir, 'E2E_SUMMARY_REPORT.md')));
  } finally {
    fs.rmSync(callerWorkDir, { recursive: true, force: true });
  }
});

test('Scenario 04 pptx-util builds and parses valid 16:9 OpenXML PowerPoint archives with speaker notes', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-pptx-'));
  try {
    const pptxPath = path.join(tmpRoot, 'test-deck.pptx');
    const buf = buildPptxBuffer({
      title: 'Board Strategy Deck',
      slides: [
        {
          dark: true,
          kicker: '2026-Q4',
          title: 'Supply Chain Resilience & Margin Expansion',
          subtitle: 'Regional sourcing cuts lead time by 35% and protects $4.2M EBITDA',
          kpis: [
            { value: '$1.4M', label: 'Investment', detail: '90-day rollout' },
            { value: '$4.2M', label: 'EBITDA Protected', detail: 'Verified run-rate' },
          ],
          bullets: ['Dual-source top 12 SKUs across North America and EU'],
          notes: 'Emphasize downside protection and Board stage-gate cadence.',
        },
      ],
    });
    fs.writeFileSync(pptxPath, buf);

    const parsed = readPptx(pptxPath);
    assert.equal(parsed.aspectRatio, 1.78);
    assert.equal(parsed.slides.length, 1);
    assert.equal(parsed.slides[0].wellFormed, true);
    assert.ok(parsed.slides[0].shapeCount >= 5);
    assert.match(parsed.slides[0].text, /Supply Chain Resilience/);
    assert.match(parsed.slides[0].text, /\$4\.2M/);
    assert.equal(parsed.notes.length, 1);
    assert.match(parsed.notes[0].text, /Board stage-gate/);

    // Reject non-ZIP corrupt payload
    const badPath = path.join(tmpRoot, 'corrupt.pptx');
    fs.writeFileSync(badPath, 'not a zip file', 'utf8');
    assert.throws(() => readPptx(badPath), /Invalid \.pptx signature|too small/i);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Scenario 04 rotates through all 5 curated executive topics, supports CLI --list-topics / --topic / interactive picker, and grades custom user-steered topics end-to-end', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-s4-topics-'));
  try {
    const topics = loadExecutiveTopics();
    assert.equal(topics.length, 5);

    // 1. Automatic rotation cycles through all 5 curated topics in order without repeating early
    const statePath = path.join(tmpRoot, '.crew', 'scenario-04-rotation.json');
    const seenIds = [];
    for (let i = 0; i < 5; i += 1) {
      const picked = resolveTopicSelection(topics, 'rotate', { statePath, advanceRotation: true });
      assert.equal(picked.selectionMode, 'rotated');
      seenIds.push(picked.id);
    }
    assert.equal(new Set(seenIds).size, 5, '5 rotated runs should cover all 5 curated topics');
    const sixth = resolveTopicSelection(topics, 'rotate', { statePath, advanceRotation: true });
    assert.equal(sixth.id, seenIds[0], '6th rotated run should wrap cleanly back to first topic');

    // 2. Explicit selection by number, slug, custom free-text, and invalid numeric rejection
    const byNum = resolveTopicSelection(topics, '2', { statePath: null, advanceRotation: false });
    assert.equal(byNum.id, 'cloud-finops-margin');
    const bySlug = resolveTopicSelection(topics, 'zero-trust-resilience', { statePath: null, advanceRotation: false });
    assert.equal(bySlug.number, 3);
    const custom = resolveTopicSelection(topics, '2027 Healthcare AI Compliance & Margin', { statePath: null, advanceRotation: false });
    assert.equal(custom.custom, true);
    assert.equal(custom.selectionMode, 'custom');
    assert.ok(custom.keywords.includes('Healthcare'));
    assert.throws(() => resolveTopicSelection(topics, '99', { statePath: null }), /Unknown curated topic number/);

    // 3. Interactive TTY prompt accepts custom text or Enter default cleanly
    const mockIn = new PassThrough();
    const mockOut = new PassThrough();
    let promptOut = '';
    mockOut.on('data', (d) => { promptOut += d.toString('utf8'); });
    const promptPromise = promptForTopicInteractive(topics, {
      statePath,
      advanceRotation: false,
      stdin: mockIn,
      stdout: mockOut,
    });
    mockIn.write('2027 Semiconductor Supply Resilience\n');
    mockIn.end();
    const interactiveTopic = await promptPromise;
    assert.equal(interactiveTopic.custom, true);
    assert.equal(interactiveTopic.title, '2027 Semiconductor Supply Resilience');
    assert.match(promptOut, /\[next in rotation\]/);

    // 4. CLI --list-topics --json
    const listIo = createBufferIo();
    listIo.cwd = tmpRoot;
    const listCode = await runCli(['--list-topics', '--json'], listIo);
    assert.equal(listCode, 0, listIo.err);
    const listPayload = JSON.parse(listIo.out);
    assert.equal(listPayload.topics.length, 5);
    assert.equal(listPayload.topics.filter((t) => t.nextInRotation).length, 1);

    // 5. End-to-end live mock run of Scenario 04 steered by a custom user topic
    if (process.platform === 'win32') return;
    const pptxUtilPath = path.resolve(__dirname, '..', 'examples', 'scenarios', '04-executive-ppt-deck', 'pptx-util.js');
    const flashmobPath = path.resolve(__dirname, '..', 'lib', 'flashmob.js');
    const mockAgent = path.join(tmpRoot, 'mock-exec-agent');
    fs.writeFileSync(
      mockAgent,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { buildPptxBuffer } = require(${JSON.stringify(pptxUtilPath)});
const { appendBoardPost } = require(${JSON.stringify(flashmobPath)});

const topic = JSON.parse(fs.readFileSync('topic-brief.json', 'utf8'));
fs.mkdirSync('deliverables', { recursive: true });
fs.mkdirSync('scripts', { recursive: true });
fs.mkdirSync('.crew/flashmob/executive-ppt-deck', { recursive: true });

fs.writeFileSync('deliverables/executive-brief.md', [
  '# Executive Brief: ' + topic.title,
  '',
  '## Executive Summary & Strategic Thesis',
  'Focused execution on ' + topic.title + ' reduces supply disruption exposure by 45% and protects $4.5M in annual EBITDA inside 90 days. Today single-region vendor dependency exposes key margins and delays enterprise deliveries. Consolidating onto dual-region sourcing with automated inventory telemetry provides boardroom visibility and measurable cost control across all core fulfillment hubs.',
  '',
  '## Boardroom Decision Ask',
  'Approve a $1.2M phased 90-day budget to execute ' + topic.title + ' with $4.5M annualized EBITDA protection and 3.2-month payback.',
  '',
  '## Strategic Context & Risks',
  'Key risks include supplier qualification lag, dual-inventory carrying costs, and regional tariff swings, each mitigated with Day-30 and Day-60 governance gates.',
].join('\\n'), 'utf8');

const slideTitles = [
  topic.title,
  'Executive Summary: $4.5M EBITDA Protected on $1.2M Phased Spend',
  'Current Risk: Single-Region Dependency Threatens 45% of Fulfilled Volume',
  'Target Architecture: Dual-Region Sourcing & Real-Time Inventory Telemetry',
  'Financial Impact: 3.2-Month Payback With Verified Unit Economics',
  'Downside Sensitivity: Sub-6-Month Payback Holds at 60% Realization',
  '90-Day Roadmap & Risk Governance Gates',
  'Boardroom Decision Ask: Approve $1.2M Two-Tranche Allocation',
];

fs.writeFileSync('deliverables/slide-outline.md',
  '# Slide Outline: ' + topic.title + '\\n\\n' +
  slideTitles.map((t, i) => '## Slide ' + (i + 1) + ': ' + t + '\\n- Key executive takeaway for ' + topic.title + '\\n- Speaker Notes: Present verified metrics and board governance gate for slide ' + (i + 1) + '.\\n').join('\\n'),
  'utf8'
);

fs.writeFileSync('deliverables/metrics-appendix.md', [
  '# Metrics Appendix: ' + topic.title,
  '',
  '- Phased Investment: $1,200,000 ($1.2M)',
  '- Annualized EBITDA Protected: $4,500,000 ($4.5M)',
  '- Payback Period: 3.2 months',
  '- Disruption Exposure Reduction: 45%',
  '',
  '| Scenario | Realization | Annual Impact | Payback |',
  '| :--- | :---: | :---: | :---: |',
  '| Base Case | 100% | $4.5M | 3.2 months |',
  '| Conservative Case | 75% | $3.38M | 4.3 months |',
  '| Downside Stress Case | 60% | $2.7M | 5.3 months |',
].join('\\n'), 'utf8');

const pptxBuf = buildPptxBuffer({
  title: topic.title,
  slides: slideTitles.map((t, idx) => ({
    dark: idx === 0 || idx === slideTitles.length - 1,
    kicker: '2026-Q4 Executive Review',
    title: t,
    subtitle: 'Verified business case for ' + topic.title + ' ($1.2M spend, $4.5M impact, 3.2 months payback)',
    kpis: idx === 1 ? [
      { value: '$1.2M', label: 'Phased Spend', detail: '90-day gate' },
      { value: '$4.5M', label: 'EBITDA Protected', detail: 'Verified baseline' },
      { value: '3.2 mo', label: 'Payback', detail: 'Base case' },
    ] : [],
    bullets: [
      'Aligned to ' + topic.title + ' with 45% exposure reduction',
      'Reconciled 1-for-1 with deliverables/metrics-appendix.md',
    ],
    footer: topic.title,
    notes: 'Presenter notes for slide ' + (idx + 1) + ' covering ' + topic.title + ' governance and ROI milestones.',
  })),
});
fs.writeFileSync('deliverables/executive-deck.pptx', pptxBuf);
fs.writeFileSync('deliverables/deck-preview.html', '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>@media (prefers-color-scheme: dark){body{background:#111;color:#eee;}}</style></head><body><h1>' + topic.title + '</h1></body></html>', 'utf8');
fs.writeFileSync('scripts/build-deck.js', '// reproducible builder\\n', 'utf8');

let board = '';
board = appendBoardPost(board, 'executive-ppt-deck', 1, 'exec-framing', 'all', 'Locked thesis and 8-slide cutline.');
board = appendBoardPost(board, 'executive-ppt-deck', 2, 'exec-narrative', 'all', 'Completed brief and slide outline.');
board = appendBoardPost(board, 'executive-ppt-deck', 3, 'exec-metrics', 'all', 'Verified metrics and downside sensitivity.');
board = appendBoardPost(board, 'executive-ppt-deck', 4, 'exec-deck-design', 'all', 'Built 16:9 .pptx and HTML preview.');
board = appendBoardPost(board, 'executive-ppt-deck', 5, 'measureup-auditor', 'coordinator', 'APPROVED — verified custom topic deck.');
fs.writeFileSync('.crew/flashmob/executive-ppt-deck/board.md', board, 'utf8');
`,
      { encoding: 'utf8', mode: 0o755 }
    );

    const e2eIo = createBufferIo();
    e2eIo.cwd = tmpRoot;
    const customTopicName = '2027 Supply Chain & Tariff Resilience';
    const e2eCode = await runCli(
      ['--e2e', '4', '--harness', 'codex', '--harness-bin', mockAgent, '--topic', customTopicName, '--json'],
      e2eIo
    );
    assert.equal(e2eCode, 0, `Scenario 4 custom topic E2E failed:\n${e2eIo.out}\n${e2eIo.err}`);
    const payload = JSON.parse(e2eIo.out);
    assert.equal(payload.ok, true);
    assert.equal(payload.runs[0].activeTopic.title, customTopicName);
    assert.equal(payload.runs[0].activeTopic.custom, true);
    assert.equal(payload.runs[0].result.passedCount, 20);
    assert.equal(payload.runs[0].result.totalCount, 20);
    assert.ok(fs.existsSync(path.join(payload.runs[0].sandboxDir, 'deliverables', 'executive-deck.pptx')));
    const reportMd = fs.readFileSync(path.join(payload.runs[0].sandboxDir, 'VERIFICATION_REPORT.md'), 'utf8');
    assert.match(reportMd, /2027 Supply Chain & Tariff Resilience/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('lib/cue-yaml validates real Maestro Cue pipelines and rejects invalid events, intervals, and missing prompt_files', () => {
  const validYaml = [
    '# Pipeline: Test Support Loop (color: #10b981)',
    'subscriptions:',
    '  - name: poll-inbox',
    '    event: time.heartbeat',
    '    interval_minutes: 5',
    '    prompt: "Check inbox"',
    '  - name: alert-human',
    '    event: file.changed',
    '    watch: "escalations/*.md"',
    '    action: notify',
    '    notify:',
    '      level: warning',
    '      sticky: true',
    '      message: "Escalation waiting"',
    'settings:',
    '  timeout_minutes: 10',
    '  max_concurrent: 2',
  ].join('\n');

  const parsed = parseCueYaml(validYaml);
  const res = validateCueConfig(parsed);
  assert.equal(res.ok, true, `expected valid cue.yaml, got errors: ${res.errors.join(', ')}`);
  assert.equal(res.pipelines.length, 1);
  assert.equal(res.pipelines[0].name, 'Test Support Loop');
  assert.equal(res.subscriptions.length, 2);
  assert.equal(res.subscriptions[1].notify.level, 'warning');
  assert.equal(res.settings.max_concurrent, 2);

  const badYaml = [
    'subscriptions:',
    '  - name: dup',
    '    event: cron.bogus',
    '    interval_minutes: -3',
    '    prompt_file: .maestro/prompts/missing.md',
    '  - name: dup',
    '    event: time.heartbeat',
    '    interval_minutes: 0',
  ].join('\n');
  const badRes = validateCueConfig(parseCueYaml(badYaml), process.cwd());
  assert.equal(badRes.ok, false);
  assert.ok(badRes.errors.some((e) => /invalid or missing event/i.test(e)));
  assert.ok(badRes.errors.some((e) => /duplicate subscription name/i.test(e)));
  assert.ok(badRes.errors.some((e) => /positive numeric interval_minutes/i.test(e)));
});

test('CLI --watch monitors Scenarios 05 and 06 live (standalone --watch --once and --e2e --watch)', async () => {
  const scenarios = loadScenarios();
  const s5 = scenarios.find((s) => s.id === '05-maestro-cue-social-marketing');
  const s6 = scenarios.find((s) => s.id === '06-maestro-cue-email-support');
  assert.ok(s5 && s6);

  // 1. Standalone --watch --once on S5 reference -> PASS dashboard with progress bar & board posts
  const watchRefIo = createBufferIo();
  const watchRefCode = await runCli(['--watch', s5.referenceDir, '--scenario', '5', '--once'], watchRefIo);
  assert.equal(watchRefCode, 0, watchRefIo.err);
  assert.match(watchRefIo.out, /CREWFLASHMOB LIVE MONITOR/);
  assert.match(watchRefIo.out, /20\/20 checks passing/);
  assert.match(watchRefIo.out, /SHARED BOARD/);
  assert.match(watchRefIo.out, /APPROVED/);

  // 2. Standalone --watch --once --json on S6 starter -> FAIL snapshot
  const watchStaIo = createBufferIo();
  const watchStaCode = await runCli(['--watch', s6.starterDir, '--scenario', '6', '--once', '--json'], watchStaIo);
  assert.equal(watchStaCode, 1);
  const staPayload = JSON.parse(watchStaIo.out);
  assert.equal(staPayload.mode, 'watch');
  assert.equal(staPayload.verification.passed, false);

  // 3. renderWatchFrame renders clean board & lane progress
  const frame = renderWatchFrame({
    scenario: s6,
    harnessName: 'Codex',
    sandboxDir: '/tmp/s6',
    elapsedMs: 12000,
    board: { exists: true, valid: true, posts: [{ number: 1, from: 'support-playbook', to: 'all', body: 'Playbook ready' }] },
    verification: { passedCount: 10, totalCount: 20, lanes: [{ agent: 'UserChamp', lane: 'support', passed: true, passedCount: 3, totalCount: 3 }] },
    recentFiles: [{ path: '.maestro/cue.yaml', size: 840 }],
    latestActivity: 'Running tests...',
  });
  assert.match(frame, /00:12/);
  assert.match(frame, /10\/20 checks passing/);
  assert.match(frame, /support-playbook/);

  // 4. Live --e2e 6 --watch with mock agent emits [WATCH ...] progress lines and passes 20/20
  if (process.platform === 'win32') return;
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-flashmob-watch-e2e-'));
  try {
    const mockAgent = path.join(tmpRoot, 'mock-s6-agent');
    fs.writeFileSync(
      mockAgent,
      `#!${process.execPath}
const fs = require('node:fs');
fs.cpSync(${JSON.stringify(s6.referenceDir)}, process.cwd(), { recursive: true, force: true });
console.log('configured maestro cue email support bot');
`,
      { encoding: 'utf8', mode: 0o755 }
    );
    const e2eIo = createBufferIo();
    e2eIo.cwd = tmpRoot;
    const code = await runCli(
      ['--e2e', '6', '--harness', 'codex', '--harness-bin', mockAgent, '--watch', '--interval', '250'],
      e2eIo
    );
    assert.equal(code, 0, `S6 --watch E2E failed:\n${e2eIo.out}\n${e2eIo.err}`);
    assert.match(e2eIo.out, /\[WATCH /);
    assert.match(e2eIo.out, /\[PASS\] 20\/20 checks — Scenario 06/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
