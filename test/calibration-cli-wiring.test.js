'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { runCli } = require('../bin/crew-flashmob');
const { planFlashmob, parseBoard } = require('../lib/flashmob');
const { buildE2ePrompt } = require('../lib/agent-runner');
const { routeTaskTopology, MAX_POLICY_ROUTER_OUTPUT_BYTES } = require('../lib/policy-router');
const { CALIBRATION_RESULT_SCHEMA, listModelRuns } = require('../lib/model-profiles');
const { MAX_PROMPT_COMPILE_OUTPUT_BYTES } = require('../lib/prompt-compiler');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');

function makeTempEnv(t, prefix = 'cfm-cli-cal-') {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cfgDir = path.join(tmpRoot, 'crew-cfg');
  const wsDir = path.join(tmpRoot, 'repo');
  fs.mkdirSync(wsDir, { recursive: true });
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: tmpRoot,
    CREW_CONFIG_DIR: cfgDir,
  };
  delete env.CREW_PROMPT_WEIGHT;
  delete env.CREW_PROMPT_STYLE;
  delete env.CREW_MODEL;
  return { tmpRoot, cfgDir, wsDir, env };
}

function spawnCli(args, options = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: options.cwd || process.cwd(),
    env: options.env || process.env,
    input: options.input,
    encoding: 'utf8',
    shell: false,
  });
}

test('CLI prompt-compile compiles persona prompts at $0 within <= 8 KiB JSON and exports full --out text safely', (t) => {
  const { tmpRoot, wsDir, env } = makeTempEnv(t, 'cfm-pcompile-');

  const helpRes = spawnCli(['prompt-compile', '--help'], { cwd: wsDir, env });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /crew-flashmob prompt-compile --persona/);

  const ultraRes = spawnCli(
    [
      'prompt-compile',
      '--persona',
      'neckbeard',
      '--prompt-weight',
      'ultra-lean',
      '--prompt-style',
      'xml-structured',
      '--board-ceremony',
      'minimal',
      '--json',
    ],
    { cwd: wsDir, env }
  );
  assert.equal(ultraRes.status, 0);
  assert.ok(Buffer.byteLength(ultraRes.stdout, 'utf8') <= MAX_PROMPT_COMPILE_OUTPUT_BYTES);
  const ultraData = JSON.parse(ultraRes.stdout);
  assert.equal(ultraData.persona, 'neckbeard');
  assert.equal(ultraData.promptWeight, 'ultra-lean');
  assert.equal(ultraData.promptStyle, 'xml-structured');
  assert.equal(ultraData.boardCeremony, 'minimal');
  assert.equal(ultraData.truncated, false);
  assert.ok(ultraData.estimatedTokens >= 250 && ultraData.estimatedTokens <= 400);
  assert.match(ultraData.text, /^<persona_prompt id="neckbeard"/);

  // Strict prompt exceeds 8 KiB raw: --json caps stdout <= 8192 B while --out writes full untruncated text
  const outRel = 'compiled/coord-strict.txt';
  const strictRes = spawnCli(
    [
      'prompt-compile',
      '--persona',
      'coordinator',
      '--prompt-weight',
      'strict',
      '--prompt-style',
      'imperative-checklist',
      '--board-ceremony',
      'full',
      '--out',
      outRel,
      '--cwd',
      wsDir,
      '--json',
    ],
    { cwd: wsDir, env }
  );
  assert.equal(strictRes.status, 0);
  assert.ok(Buffer.byteLength(strictRes.stdout, 'utf8') <= MAX_PROMPT_COMPILE_OUTPUT_BYTES);
  const strictData = JSON.parse(strictRes.stdout);
  assert.equal(strictData.truncated, true);
  assert.ok(strictData.estimatedTokens >= 3500);
  assert.ok(strictData.byteLength > MAX_PROMPT_COMPILE_OUTPUT_BYTES);

  const diskFull = fs.readFileSync(path.join(wsDir, outRel), 'utf8');
  assert.equal(Buffer.byteLength(diskFull.trimEnd(), 'utf8'), strictData.byteLength);

  // Invalid persona / traversal / symlink fail closed with non-zero exit
  const badPersona = spawnCli(['prompt-compile', '--persona', 'not-a-persona', '--json'], { cwd: wsDir, env });
  assert.notEqual(badPersona.status, 0);

  const badTraversal = spawnCli(
    ['prompt-compile', '--persona', 'neckbeard', '--out', '../escape.txt', '--cwd', wsDir],
    { cwd: wsDir, env }
  );
  assert.notEqual(badTraversal.status, 0);

  if (process.platform !== 'win32') {
    const outside = path.join(tmpRoot, 'outside.txt');
    fs.writeFileSync(outside, 'x', 'utf8');
    const symOut = path.join(wsDir, 'sym-out.txt');
    fs.symlinkSync(outside, symOut);
    const symRes = spawnCli(
      ['prompt-compile', '--persona', 'neckbeard', '--out', 'sym-out.txt', '--cwd', wsDir],
      { cwd: wsDir, env }
    );
    assert.notEqual(symRes.status, 0);
  }
});

test('CLI route propagates ultra-lean and promptStyle while keeping security and UI gates intact', (t) => {
  const { wsDir, env } = makeTempEnv(t, 'cfm-route-cal-');

  fs.mkdirSync(path.join(wsDir, 'src', 'utils'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'src', 'utils', 'math.js'), 'exports.add = (a, b) => a + b;\n', 'utf8');

  // Low-blast-radius isolated edit under ultra-lean behaves like lean fast-path
  const lowRiskRes = spawnCli(
    [
      'route',
      '--task-type',
      'bugfix',
      '--files',
      'src/utils/math.js',
      '--model',
      'gemini-4-pro',
      '--host',
      'antigravity',
      '--prompt-weight',
      'ultra-lean',
      '--prompt-style',
      'xml-structured',
      '--cwd',
      wsDir,
      '--json',
    ],
    { cwd: wsDir, env }
  );
  assert.equal(lowRiskRes.status, 0);
  assert.ok(Buffer.byteLength(lowRiskRes.stdout, 'utf8') <= MAX_POLICY_ROUTER_OUTPUT_BYTES);
  const lowRisk = JSON.parse(lowRiskRes.stdout);
  assert.equal(lowRisk.promptWeight, 'ultra-lean');
  assert.equal(lowRisk.promptStyle, 'xml-structured');
  assert.equal(lowRisk.modelProfile.promptStyle, 'xml-structured');
  assert.equal(lowRisk.recommendedTopology, 'single-freehand');
  assert.equal(lowRisk.recommendedModelTier, 'fast');

  // Security & UI surface under ultra-lean MUST NOT skip verifiers or downgrade to single-freehand
  fs.mkdirSync(path.join(wsDir, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(wsDir, 'src', 'ui'), { recursive: true });
  fs.writeFileSync(
    path.join(wsDir, '.neckbeard.json'),
    JSON.stringify({ trust_boundaries: ['src/auth/jwt.js'] }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'auth', 'jwt.js'),
    "const crypto = require('crypto');\nexports.verify = (a, b) => crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));\n",
    'utf8'
  );
  fs.writeFileSync(path.join(wsDir, 'src', 'ui', 'Login.tsx'), 'export const Login = () => <button>Sign in</button>;\n', 'utf8');

  const secUiRoute = routeTaskTopology({
    cwd: wsDir,
    taskType: 'feature',
    files: ['src/auth/jwt.js', 'src/ui/Login.tsx'],
    promptText: 'Update JWT HMAC token verification and WCAG accessible login UI.',
    model: 'gemini-4-pro',
    harness: 'antigravity',
    promptWeight: 'ultra-lean',
    promptStyle: 'tool-first-minimal',
    env,
  });
  assert.equal(secUiRoute.promptWeight, 'ultra-lean');
  assert.equal(secUiRoute.promptStyle, 'tool-first-minimal');
  assert.notEqual(secUiRoute.recommendedTopology, 'single-freehand');
  assert.equal(secUiRoute.verificationRequired, true);
  assert.equal(secUiRoute.attachHipsterVerifier, true);
  assert.equal(secUiRoute.enableWcagPreCheck, true);
  assert.equal(secUiRoute.recommendedVerifiers.includes('cipherpunk-verifier'), true);
  assert.equal(secUiRoute.recommendedVerifiers.includes('edgelord-redteam'), true);
  assert.equal(secUiRoute.recommendedVerifiers.includes('hipster-verifier'), true);

  // Invalid --prompt-weight or --prompt-style fails closed
  const badStyle = spawnCli(['route', '--prompt-style', 'not-a-style', '--cwd', wsDir, '--json'], { cwd: wsDir, env });
  assert.notEqual(badStyle.status, 0);
  const badWeight = spawnCli(['route', '--prompt-weight', 'featherweight', '--cwd', wsDir, '--json'], { cwd: wsDir, env });
  assert.notEqual(badWeight.status, 0);
});

test('planFlashmob, CLI plan, and agent-runner buildE2ePrompt integrate prompt-compiler cleanly while preserving pipelinePriority', (t) => {
  const { wsDir, env } = makeTempEnv(t, 'cfm-plan-cal-');

  const req = {
    name: 'cal-wiring-check',
    host: 'antigravity',
    slices: [
      {
        id: 'impl-slice',
        lane: 'implement',
        summary: 'Implement calibrated profile loader',
        owns: ['lib/loader.js'],
        writes: true,
        doneWhen: 'node --test exits 0',
      },
      {
        id: 'decomp-slice',
        lane: 'decompose',
        summary: 'Lock acyclic DAG boundary contract',
        owns: ['lib/dag.js'],
        writes: true,
        doneWhen: 'node --test exits 0',
      },
    ],
  };

  // Direct planFlashmob with ultra-lean + xml-structured embeds compiled prompt, keeps pipelinePriority (PropellerHead before NeckBeard), and produces valid board
  const compiledPlan = planFlashmob(req, {
    promptWeight: 'ultra-lean',
    promptStyle: 'xml-structured',
    boardCeremony: 'minimal',
  });
  const workers = compiledPlan.members.filter((m) => m.kind === 'worker');
  assert.equal(workers[0].basisPersona, 'propellerhead', 'PropellerHead (30) must precede NeckBeard (40)');
  assert.equal(workers[1].basisPersona, 'neckbeard');
  assert.match(workers[0].brief, /<persona_prompt id="propellerhead"/);
  assert.match(workers[1].brief, /<persona_prompt id="neckbeard"/);
  const parsedBoard = parseBoard(compiledPlan.board);
  assert.equal(parsedBoard.flashmob, 'cal-wiring-check');

  // CLI plan --prompt-weight ultra-lean --prompt-style tool-first-minimal
  const cliPlanRes = runCli(
    [
      'plan',
      '--json',
      '--host',
      'antigravity',
      '--model',
      'claude-opus-5',
      '--prompt-weight',
      'ultra-lean',
      '--prompt-style',
      'tool-first-minimal',
      '--cwd',
      wsDir,
    ],
    {
      cwd: wsDir,
      env,
      readStdin: () => JSON.stringify(req),
    }
  );
  assert.equal(cliPlanRes.ok, true);
  const cliPlanObj = JSON.parse(cliPlanRes.stdout);
  assert.equal(cliPlanObj.modelProfile.profile.promptWeight, 'ultra-lean');
  assert.equal(cliPlanObj.modelProfile.profile.promptStyle, 'tool-first-minimal');
  assert.match(cliPlanObj.members[0].brief, /style=tool-first-minimal\]/);

  // agent-runner buildE2ePrompt invokes prompt-compiler on ultra-lean / explicit promptStyle while preserving pipelinePriority
  const promptMd = path.join(wsDir, 'PROMPT.md');
  fs.writeFileSync(promptMd, '```text\n/crew-flashmob Build calibration router.\n```\n', 'utf8');
  const e2ePrompt = buildE2ePrompt(
    { promptPath: promptMd, meta: { slug: 'cal-e2e' } },
    'antigravity',
    wsDir,
    {
      promptWeight: 'ultra-lean',
      promptStyle: 'imperative-checklist',
      topology: 'flashmob-lean',
      fullAuto: true,
    }
  );
  assert.match(e2ePrompt, /CHECKLIST: HeadHoncho/);
  assert.match(e2ePrompt, /HeadHoncho -> RainMaker -> PropellerHead/);
  assert.match(e2ePrompt, /never lead initial decomposition with EdgeLord/);
  assert.match(e2ePrompt, /Full-Auto Pushback Resolution/);
});

test('CLI models import-calibration validates vetoes, seeds Day-0 runs, supports --force/--no-seed-runs, and warms policy-router', (t) => {
  const { wsDir, env } = makeTempEnv(t, 'cfm-models-imp-');

  const modelsHelp = spawnCli(['models', '--help'], { cwd: wsDir, env });
  assert.equal(modelsHelp.status, 0);
  assert.match(modelsHelp.stdout, /import-calibration <file>/);

  // 1. Vetoed report exits non-zero unless --force is passed
  const vetoedFile = path.join(wsDir, 'vetoed-cal.json');
  fs.writeFileSync(
    vetoedFile,
    JSON.stringify({
      schema: CALIBRATION_RESULT_SCHEMA,
      model: 'gpt-5.3-codex',
      harness: 'codex',
      recommendedProfile: { promptWeight: 'ultra-lean', promptStyle: 'tool-first-minimal' },
      metrics: {
        fuiScorePct: 81,
        securitySurvivalPct: 95, // < 100% veto!
        seededDefectCatchPct: 80,
        timeoutRatePct: 5,
      },
    }),
    'utf8'
  );

  const rejectedRes = spawnCli(['models', 'import-calibration', vetoedFile, '--json'], { cwd: wsDir, env });
  assert.notEqual(rejectedRes.status, 0);
  assert.match(rejectedRes.stderr, /securitySurvival 95% < 100%/);

  // --force --no-seed-runs overrides veto without seeding model_runs
  const forcedRes = spawnCli(
    ['models', 'import-calibration', vetoedFile, '--force', '--no-seed-runs', '--json'],
    { cwd: wsDir, env }
  );
  assert.equal(forcedRes.status, 0);
  const forcedData = JSON.parse(forcedRes.stdout);
  assert.equal(forcedData.forced, true);
  assert.equal(forcedData.vetoesPassed, false);
  assert.equal(forcedData.seededRunsCount, 0);
  assert.equal(listModelRuns({ env, model: 'gpt-5.3-codex' }).runs.length, 0);

  // 2. Clean calibration report imports profile, seeds Day-0 benchmark runs, and warms `route` automatically
  const cleanFile = path.join(wsDir, 'gemini4-clean-cal.json');
  fs.writeFileSync(
    cleanFile,
    JSON.stringify({
      schema: CALIBRATION_RESULT_SCHEMA,
      calibrationRunId: 'cal-g4-live-01',
      calibratedAtIso: '2026-12-16T20:00:00.000Z',
      model: 'gemini-4-pro',
      harness: 'antigravity',
      vibesDigest: 'sha256:g4cleanvibes',
      recommendedProfile: {
        promptWeight: 'ultra-lean',
        promptStyle: 'tool-first-minimal',
        boardCeremony: 'minimal',
        preferSingleBelowSlices: 3,
      },
      metrics: {
        fuiScorePct: 94.5,
        securitySurvivalPct: 100,
        seededDefectCatchPct: 88,
        timeoutRatePct: 2,
      },
    }),
    'utf8'
  );

  const cleanRes = spawnCli(['models', 'import-calibration', cleanFile, '--json'], { cwd: wsDir, env });
  assert.equal(cleanRes.status, 0);
  assert.ok(Buffer.byteLength(cleanRes.stdout, 'utf8') <= 8192);
  const cleanData = JSON.parse(cleanRes.stdout);
  assert.equal(cleanData.ok, true);
  assert.equal(cleanData.vetoesPassed, true);
  assert.equal(cleanData.seededRunsCount, 2);

  // Verify `crew-flashmob route --model gemini-4-pro` automatically picks up calibrated ultra-lean + tool-first-minimal + warm telemetry!
  fs.writeFileSync(path.join(wsDir, 'fix.js'), 'exports.ok = true;\n', 'utf8');
  const warmRouteRes = spawnCli(
    ['route', '--task-type', 'bugfix', '--files', 'fix.js', '--model', 'gemini-4-pro', '--host', 'antigravity', '--cwd', wsDir, '--json'],
    { cwd: wsDir, env }
  );
  assert.equal(warmRouteRes.status, 0);
  const warmRoute = JSON.parse(warmRouteRes.stdout);
  assert.equal(warmRoute.promptWeight, 'ultra-lean');
  assert.equal(warmRoute.promptStyle, 'tool-first-minimal');
  assert.equal(warmRoute.modelProfile.source, 'user-exact:gemini-4-pro');
  assert.ok(warmRoute.telemetry.sampleSize >= 1, 'Day-0 seeded benchmark runs must warm policy-router telemetry');
});

test('Hostile boundary regressions: non-core official lanes, writes:false read-only worker briefs, relative --cwd import-calibration, calibrated strict/auto plan weights, and 512B capPolicyRouteOutput', (t) => {
  const { tmpRoot, wsDir, env } = makeTempEnv(t, 'cfm-cli-hostile-');

  // 1a. Non-core official lane (narrative -> storyteller) must never throw RangeError under ultra-lean / promptStyle
  const docsPlan = planFlashmob(
    {
      name: 'docs-wave',
      host: 'antigravity',
      slices: [
        {
          id: 'docs-slice',
          lane: 'narrative',
          summary: 'Update user documentation',
          owns: ['README.md'],
          writes: true,
          doneWhen: 'Docs check exits 0',
        },
      ],
    },
    { promptWeight: 'ultra-lean', promptStyle: 'xml-structured' }
  );
  assert.equal(docsPlan.members[0].basisPersona, 'storyteller');

  // 1b. Read-only worker slice (`writes: false`) on a writable-capable lane (`decompose`) must emit writes="false" (never writes="true")
  const roDecompPlan = planFlashmob(
    {
      name: 'ro-decomp',
      host: 'antigravity',
      slices: [
        {
          id: 'arch-inspect',
          lane: 'decompose',
          summary: 'Inspect DAG boundaries read-only',
          owns: ['lib/flashmob.js'],
          writes: false,
          doneWhen: 'Audit note posted',
        },
      ],
    },
    { promptWeight: 'ultra-lean', promptStyle: 'xml-structured' }
  );
  assert.match(roDecompPlan.members[0].brief, /You inspect \(read-only\): lib\/flashmob\.js/);
  assert.match(roDecompPlan.members[0].brief, /writes="false"/);
  assert.equal(roDecompPlan.members[0].brief.includes('writes="true"'), false);

  // 2. Relative `--cwd subws` + relative `<file>` in `models import-calibration` must not double-prefix `subws/subws`
  const subWs = path.join(tmpRoot, 'subws');
  fs.mkdirSync(subWs, { recursive: true });
  fs.writeFileSync(
    path.join(subWs, 'strict-cal.json'),
    JSON.stringify({
      schema: CALIBRATION_RESULT_SCHEMA,
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      recommendedProfile: {
        promptWeight: 'strict',
        promptStyle: 'xml-structured',
      },
      metrics: {
        fuiScorePct: 91,
        securitySurvivalPct: 100,
        seededDefectCatchPct: 85,
        timeoutRatePct: 3,
      },
    }),
    'utf8'
  );

  const relImportRes = spawnCli(
    ['models', 'import-calibration', 'strict-cal.json', '--cwd', 'subws', '--no-seed-runs', '--json'],
    { cwd: tmpRoot, env }
  );
  assert.equal(relImportRes.status, 0, `Expected exit 0 on relative --cwd, stderr=${relImportRes.stderr}`);

  // 3. `plan --model claude-sonnet-4-6` (and `--prompt-weight auto --prompt-style auto`) must preserve calibrated `weight="strict"` (never clobber to `lean`)
  const planReq = JSON.stringify({
    name: 'strict-cal-plan',
    host: 'claude',
    slices: [
      {
        id: 'core-impl',
        lane: 'implement',
        summary: 'Implement core module',
        owns: ['lib/core.js'],
        writes: true,
        doneWhen: 'Tests pass',
      },
    ],
  });
  for (const extraFlags of [[], ['--prompt-weight', 'auto', '--prompt-style', 'auto']]) {
    const strictPlanRes = runCli(
      ['plan', '--json', '--host', 'claude', '--model', 'claude-sonnet-4-6', '--cwd', wsDir, ...extraFlags],
      { cwd: wsDir, env, readStdin: () => planReq }
    );
    assert.equal(strictPlanRes.ok, true);
    const parsedPlan = JSON.parse(strictPlanRes.stdout);
    assert.equal(parsedPlan.modelProfile.profile.promptWeight, 'strict');
    assert.equal(parsedPlan.modelProfile.profile.promptStyle, 'xml-structured');
    assert.match(parsedPlan.members[0].brief, /weight="strict"/);
  }

  const autoRouteRes = spawnCli(
    [
      'route',
      '--task-type',
      'feature',
      '--model',
      'claude-sonnet-4-6',
      '--prompt-weight',
      'auto',
      '--prompt-style',
      'auto',
      '--cwd',
      wsDir,
      '--json',
    ],
    { cwd: wsDir, env }
  );
  assert.equal(autoRouteRes.status, 0);
  const autoRoute = JSON.parse(autoRouteRes.stdout);
  assert.equal(autoRoute.promptWeight, 'strict');
  assert.equal(autoRoute.promptStyle, 'xml-structured');

  // 4. `route --max-bytes 512` (ultraMinimal cap) must retain `promptWeight` and `promptStyle` within <= 512 UTF-8 bytes
  fs.writeFileSync(path.join(wsDir, 'a.js'), 'exports.a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'b.js'), 'exports.b = 2;\n', 'utf8');
  const tightRouteRes = spawnCli(
    [
      'route',
      '--task-type',
      'feature',
      '--files',
      'a.js,b.js',
      '--prompt-weight',
      'ultra-lean',
      '--prompt-style',
      'xml-structured',
      '--max-bytes',
      '512',
      '--cwd',
      wsDir,
      '--json',
    ],
    { cwd: wsDir, env }
  );
  assert.equal(tightRouteRes.status, 0);
  assert.ok(Buffer.byteLength(tightRouteRes.stdout.trimEnd(), 'utf8') <= 512);
  const tightRoute = JSON.parse(tightRouteRes.stdout);
  assert.equal(tightRoute.promptWeight, 'ultra-lean');
  assert.equal(tightRoute.promptStyle, 'xml-structured');
});

