'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'crew-flashmob.js');

function runCliSubprocess(args, { cwd, env }) {
  return spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    env: { PATH: process.env.PATH || '', ...env },
    encoding: 'utf8',
    shell: false,
  });
}

const {
  MICROSPARK_CONFIG_SCHEMA,
  BRAINSTORM_SESSION_SCHEMA,
  MAX_BRAINSTORM_OUTPUT_BYTES,
  MAX_MICROSPARK_DIRECTIVE_BYTES,
  MAX_MICROSPARK_CONFIG_BYTES,
  MAX_BRAINSTORM_BOARD_BYTES,
  MAX_BRAINSTORM_SESSION_BYTES,
  MAX_BRAINSTORM_IDEAS,
  VALID_SPARK_MODES,
  VALID_LENS_MODES,
  VALID_BRAINSTORM_DEPTHS,
  VALID_IDEA_KINDS,
  VALID_SPARK_CONTEXTS,
  FORBIDDEN_WAVE1_DIVERGERS,
  IDEA_FORMAT_TEMPLATE,
  QUESTION_FORMAT_TEMPLATE,
  BUILD_ON_FORMAT_TEMPLATE,
  SHARPEN_FORMAT_TEMPLATE,
  SPARK_HYPOTHESIS_FORMAT_TEMPLATE,
  PERSONA_MICROSPARK_LENSES,
  ALL_PERSONA_IDS,
  DEFAULT_MICROSPARK_CONFIG,
  resolveMicroSparkConfigPath,
  readMicroSparkConfig,
  setMicroSparkEnabled,
  resetMicroSparkConfig,
  isMicroSparkEnabledForPersona,
  summarizeMicroSparkStatus,
  buildMicroSparkDirective,
  createMicroSparkResolver,
  buildStandalonePersonaContract,
  buildFirstPrinciplesFrame,
  evaluateMicroSparkDecision,
  planMicroSpark,
  planBrainstorm,
  synthesizeBrainstorm,
  deepenBrainstorm,
  promoteBrainstormToPlanRequest,
  capBrainstormOutput,
} = require('../lib/brainstorm');
const { planFlashmob, appendBoardPost } = require('../lib/flashmob');
const { routeTaskTopology } = require('../lib/policy-router');
const {
  runStage0Index,
  planStage2SpecialistWaves,
  planFunnelAudit,
  planPrFunnelAudit,
  capFunnelPlanOutput,
  capPrPlanOutput,
} = require('../lib/funnel-audit');
const {
  MAX_MODEL_OUTPUT_BYTES,
  resolveRunsStoragePaths,
  recordModelRun,
  getModelRunById,
  listModelRuns,
} = require('../lib/model-profiles');
const { ingestHookEvent } = require('../lib/hq-telemetry');
const { computeWaveNextAction } = require('../lib/wave-driver');
const { runDoctor } = require('../lib/crew-infra');
const { runCli } = require('../bin/crew-flashmob');

function makeTempEnv(t, prefix = 'cfm-bs-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfgDir = path.join(dir, 'crew-cfg');
  const env = { HOME: dir, USERPROFILE: dir, CREW_CONFIG_DIR: cfgDir };
  return { dir, cfgDir, env };
}

test('Micro-Spark portable config supports global + per-persona toggles across all 16 Crew personas, standalone mode, env overrides, 0o600 permissions, and symlink fail-closed', (t) => {
  const { dir, cfgDir, env } = makeTempEnv(t, 'cfm-ms-cfg-');

  // Defaults: enabled=true, defaultMode=auto, standaloneEnabled=true, all 16 personas known
  assert.equal(ALL_PERSONA_IDS.length, 16);
  const initial = summarizeMicroSparkStatus(env);
  assert.equal(initial.schema, MICROSPARK_CONFIG_SCHEMA);
  assert.equal(initial.enabled, true);
  assert.equal(initial.defaultMode, 'auto');
  assert.equal(initial.standaloneEnabled, true);
  assert.equal(initial.enabledPersonaCount, 16);

  // Disable single persona (`edgelord`) while keeping others enabled
  setMicroSparkEnabled({ enabled: false, personas: ['edgelord'], env });
  assert.equal(isMicroSparkEnabledForPersona('edgelord', { env }), false);
  assert.equal(isMicroSparkEnabledForPersona('edgelord', { env, standalone: true }), false);
  assert.equal(isMicroSparkEnabledForPersona('rainmaker', { env }), true);
  assert.equal(buildMicroSparkDirective('edgelord', { env, standalone: true }), '');
  const rmDir = buildMicroSparkDirective('rainmaker', { env, standalone: true });
  assert.ok(rmDir.length > 0 && Buffer.byteLength(rmDir, 'utf8') <= MAX_MICROSPARK_DIRECTIVE_BYTES);
  assert.match(rmDir, /SPARK_HYPOTHESIS/);

  // Config persisted at 0o600
  const { cfgPath } = resolveMicroSparkConfigPath(env);
  if (process.platform !== 'win32') {
    assert.equal(fs.lstatSync(cfgPath).mode & 0o777, 0o600);
  }

  // Toggle edgelord back on + disable standalone globally
  setMicroSparkEnabled({ toggle: true, personas: ['edgelord'], standalone: false, env });
  assert.equal(isMicroSparkEnabledForPersona('edgelord', { env, standalone: false }), true);
  assert.equal(isMicroSparkEnabledForPersona('edgelord', { env, standalone: true }), false);
  assert.equal(buildMicroSparkDirective('rainmaker', { env, standalone: true }), '');
  assert.ok(buildMicroSparkDirective('rainmaker', { env, standalone: false }).length > 0);

  // Global disable silences all personas (0 B directives)
  setMicroSparkEnabled({ enabled: false, env });
  for (const id of ALL_PERSONA_IDS) {
    assert.equal(buildMicroSparkDirective(id, { env, standalone: false }), '');
    assert.equal(buildMicroSparkDirective(id, { env, standalone: true }), '');
  }

  // Runtime env override CREW_MICROSPARK=on overrides disabled config without mutating disk
  const envOn = { ...env, CREW_MICROSPARK: 'on', CREW_MICROSPARK_STANDALONE: '1' };
  assert.equal(readMicroSparkConfig(envOn).enabled, true);
  assert.equal(readMicroSparkConfig(envOn).defaultMode, 'on');
  assert.equal(isMicroSparkEnabledForPersona('propellerhead', { env: envOn, standalone: true }), true);
  assert.equal(readMicroSparkConfig(env).enabled, false);

  // Reset restores defaults
  const reset = resetMicroSparkConfig(env);
  assert.equal(reset.enabled, true);
  assert.equal(reset.defaultMode, 'auto');
  assert.equal(reset.standaloneEnabled, true);
  assert.deepEqual(reset.personas, {});

  // Standalone persona contract covers all 16 personas cleanly
  const contract = buildStandalonePersonaContract('all', { env });
  assert.equal(contract.count, 16);
  for (const p of contract.personas) {
    assert.ok(p.lens && p.firstPrinciplesQuestion);
    assert.equal(p.enabledStandalone, true);
    assert.equal(p.enabledInCrew, true);
    assert.ok(p.directivePreview.includes('SPARK_HYPOTHESIS'));
    if (FORBIDDEN_WAVE1_DIVERGERS.has(p.id)) {
      assert.equal(p.allowedInWave1Divergence, false);
    }
  }

  // Symlink fail-closed on microspark.json
  const decoy = path.join(dir, 'evil-spark.json');
  fs.writeFileSync(decoy, '{}', 'utf8');
  fs.unlinkSync(cfgPath);
  fs.symlinkSync(decoy, cfgPath);
  assert.throws(() => readMicroSparkConfig(env), /symlink/i);
  assert.ok(MAX_MICROSPARK_CONFIG_BYTES === 16 * 1024);
  assert.ok(MAX_BRAINSTORM_BOARD_BYTES === 4 * 1024 * 1024);
  assert.ok(MAX_BRAINSTORM_IDEAS === 1000);
});

test('Brainstorm lifecycle: Stage 0 first-principles strip-down, Wave 1 blind divergence (never led by EdgeLord), Wave 2 remix & hard-constraint sharpen, synthesize (unscored), deepen, and promote to valid FlashmobRequest', (t) => {
  const { dir, env } = makeTempEnv(t, 'cfm-bs-life-');

  // Pure prompt-only (no target repo files needed!)
  const plan = planBrainstorm({
    name: 'weekly-status',
    prompt: 'Improve our weekly team status report dashboard so engineers stop hating manual updates',
    host: 'codex',
    mode: 'first-principles',
    depth: 'standard',
    withCritique: true,
    writeArtifacts: true,
    cwd: dir,
    env,
  });

  assert.equal(plan.writes, false);
  assert.equal(plan.scoringDisabled, true);
  assert.equal(plan.waveCount, 2);
  assert.ok(plan.firstPrinciplesFrame.hardConstraints.length >= 1);
  assert.ok(plan.firstPrinciplesFrame.softAssumptions.length >= 3);
  assert.equal(plan.waves[0].phase, 'blind_divergence');
  assert.equal(plan.waves[0].isolatedFromPeers, true);
  assert.equal(plan.waves[1].phase, 'cross_pollination_and_sharpen');

  // Hard release-gate invariant: adversarial personas NEVER appear in Wave 1 divergence
  for (const m of plan.waves[0].members) {
    assert.equal(FORBIDDEN_WAVE1_DIVERGERS.has(m.personaId), false);
    assert.equal(m.writes, false);
  }
  // Wave 2 includes EdgeLord only because withCritique=true
  assert.ok(plan.waves[1].members.some((m) => m.personaId === 'edgelord' && m.kind === 'sharpener'));

  // Fast mode omits Wave 2 (1-wave Blind Panel)
  const fastPlan = planBrainstorm({
    prompt: 'Quick offline sync ideas',
    host: 'codex',
    depth: 'fast',
    env,
  });
  assert.equal(fastPlan.waveCount, 1);

  // Append synthetic Wave 1 + Wave 2 posts onto saved board
  const boardAbs = path.join(dir, plan.boardPath);
  let boardText = fs.readFileSync(boardAbs, 'utf8');
  const nextNum = () => (boardText.match(/<!-- post \d+/g) || []).length + 1;

  boardText = appendBoardPost(
    boardText,
    plan.name,
    nextNum(),
    'rainmaker-spark',
    'coordinator',
    [
      'IDEA | id=IDEA-01 | kind=first_principles | breaks=A1,A3 | title=Exception-only drift alerts | pitch=Eliminate weekly dashboard; notify only when a milestone slips or PRs collide | upside=Zero status theater | effort=med',
      'IDEA | id=IDEA-02 | kind=modification | breaks=none | title=Auto-draft from merged PRs | pitch=Pre-fill weekly summary from git commits so engineers edit only exceptions | upside=Saves 15m/dev/week | effort=low',
      'QUESTION | id=Q-01 | assumption=A1 | title=Who actually reads weekly status? | why_it_matters=Determines whether async digest or real-time exception alert wins',
    ].join('\n')
  );
  boardText = appendBoardPost(
    boardText,
    plan.name,
    nextNum(),
    'propellerhead-spark',
    'coordinator',
    [
      'IDEA | id=IDEA-03 | kind=adjacent | breaks=A2 | title=Zero-input PR dependency graph pulse | pitch=Infer cross-team blockers directly from PR age and overlapping files | upside=Catches silent stalls days earlier | effort=med',
    ].join('\n')
  );
  boardText = appendBoardPost(
    boardText,
    plan.name,
    nextNum(),
    'propellerhead-remix',
    'coordinator',
    [
      'BUILD_ON | target=IDEA-01,IDEA-03 | kind=remix | pitch=Drive exception-only alerts directly from PR dependency overlap with a 1-click yes/no escalation button',
    ].join('\n')
  );
  boardText = appendBoardPost(
    boardText,
    plan.name,
    nextNum(),
    'edgelord-remix',
    'coordinator',
    [
      'SHARPEN | target=IDEA-01 | hard_constraint=HC1 | blindspot=Alert fatigue if thresholds are noisy | tweak=Cap to <= 1 alert/day per team with deterministic cooldown',
    ].join('\n')
  );
  fs.writeFileSync(boardAbs, boardText, 'utf8');

  // Synthesize clusters ideas by resonance and emits ZERO numeric readiness score
  const synth = synthesizeBrainstorm({
    name: plan.name,
    cwd: dir,
    outPath: `.crew/brainstorm/${plan.name}/ideas.md`,
  });
  assert.equal(synth.scoringDisabled, true);
  assert.equal(synth.readinessScore, null);
  assert.equal(synth.counts.ideas, 3);
  assert.equal(synth.counts.buildOns, 1);
  assert.equal(synth.counts.sharpens, 1);
  assert.equal(synth.counts.questions, 1);
  assert.equal(synth.rankedIdeas[0].id, 'IDEA-01', 'highest resonance idea (1 remix + 1 sharpen) must rank first');
  assert.equal(synth.buckets.firstPrinciplesReframes.length, 2);
  assert.equal(synth.buckets.directModifications.length, 1);
  const ideasMd = fs.readFileSync(path.join(dir, synth.outPath), 'utf8');
  assert.ok(ideasMd.includes('Exception-only drift alerts'));
  assert.ok(ideasMd.includes('Unscored generative synthesis'));
  assert.ok(!/\b100\/100\b|Grade A/.test(ideasMd));

  // Interactive deepen focuses strictly on chosen picks + user steer
  const deepened = deepenBrainstorm({
    name: plan.name,
    picks: ['IDEA-01', 'IDEA-03'],
    steer: 'Keep it local-first with zero external SaaS dependencies',
    cwd: dir,
    env,
  });
  assert.deepEqual(deepened.selectedIdeaIds, ['IDEA-01', 'IDEA-03']);
  assert.equal(deepened.members.length, 3);
  assert.ok(deepened.members[0].brief.includes('local-first'));

  // Promote graduates winning ideas into a valid FlashmobRequest accepted by planFlashmob()!
  const promoted = promoteBrainstormToPlanRequest({
    name: plan.name,
    picks: ['IDEA-01'],
    host: 'codex',
    cwd: dir,
  });
  assert.equal(promoted.flashmobRequest.slices[0].lane, 'value');
  assert.equal(promoted.flashmobRequest.slices[1].lane, 'decompose');
  const validatedPlan = planFlashmob(promoted.flashmobRequest);
  assert.equal(validatedPlan.name, promoted.flashmobRequest.name);
  assert.ok(validatedPlan.members.length >= 3);
});

test('Micro-Spark sub-method integrates cleanly with policy-router, planFlashmob, funnel Stage 2, wave next dispatch_repair, doctor, and CLI under <= 8 KiB caps', (t) => {
  const { dir, env } = makeTempEnv(t, 'cfm-ms-integ-');
  fs.mkdirSync(path.join(dir, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'billing'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'auth', 'token.js'), 'const billing = require("../billing/charge");\nexports.verify = (t) => billing.ok(t);\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'billing', 'charge.js'), 'exports.ok = (x) => Boolean(x);\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.neckbeard.json'), JSON.stringify({ trust_boundaries: ['src/auth/token.js'] }), 'utf8');

  // 1. Policy router skips Micro-Spark on trivial single-freehand and triggers on greenfield/audit/trust-boundary
  const trivialDecision = evaluateMicroSparkDecision({
    taskType: 'bugfix',
    topology: 'single-freehand',
    prompt: 'Fix typo in README',
    env,
  });
  assert.equal(trivialDecision.active, false);
  assert.equal(trivialDecision.estimatedTokens, 0);

  const routeRes = routeTaskTopology({
    cwd: dir,
    taskType: 'audit',
    files: ['src/auth/token.js', 'src/billing/charge.js'],
    env,
  });
  assert.ok(routeRes.microSpark);
  assert.equal(routeRes.microSpark.active, true);
  assert.ok(routeRes.microSpark.recommendedLenses.length >= 2);

  // Disabling Micro-Spark globally turns it off in route, Funnel Stage 2, and doctor!
  setMicroSparkEnabled({ enabled: false, env });
  const routeDisabled = routeTaskTopology({
    cwd: dir,
    taskType: 'audit',
    files: ['src/auth/token.js'],
    env,
  });
  assert.equal(routeDisabled.microSpark.active, false);
  assert.equal(routeDisabled.microSpark.estimatedTokens, 0);

  // Re-enable for remaining checks
  setMicroSparkEnabled({ enabled: true, env });

  // 2. planFlashmob emits 0 extra bytes when microSparkResolver disabled/omitted, and injects <= 512 B directive when enabled
  const baseReq = {
    name: 'spark-check',
    host: 'codex',
    slices: [
      { id: 'auth-impl', lane: 'implement', summary: 'Harden token check', owns: ['src/auth/token.js'], writes: true, doneWhen: 'Tests pass' },
    ],
  };
  const planNoSpark = planFlashmob(baseReq);
  assert.equal(planNoSpark.members[0].brief.includes('Micro-Spark'), false);
  const planWithSpark = planFlashmob(baseReq, {
    microSparkResolver: createMicroSparkResolver({ env, contextKind: 'testing', sparkFlag: 'on' }),
  });
  assert.equal(planWithSpark.members[0].brief.includes('Micro-Spark'), true);
  assert.equal(planWithSpark.members[0].brief.includes('SPARK_HYPOTHESIS'), true);

  // 3. Funnel Stage 2 wires Micro-Spark when cross-subsystem / trust boundary signals exist
  const stage0 = runStage0Index(dir, { target: ['src'] });
  const stage2 = planStage2SpecialistWaves(stage0, { dossiers: {} }, {
    name: 'spark-funnel',
    host: 'codex',
    cwd: dir,
    personas: ['propellerhead', 'neckbeard'],
    env,
  });
  assert.ok(stage2.microSpark);
  assert.equal(stage2.microSpark.active, true);
  assert.ok(stage2.waves[0].members.some((m) => m.brief.includes('Micro-Spark')));

  // 4. wave next surfaces Micro-Spark root-cause inversion hint on dispatch_repair
  const boardFile = path.join(dir, 'repair-board.md');
  const planFile = path.join(dir, 'repair-plan.json');
  fs.writeFileSync(planFile, JSON.stringify(planNoSpark, null, 2), 'utf8');
  let b = planNoSpark.board;
  let nextPostNum = (b.match(/<!-- post \d+/g) || []).length + 1;
  b = appendBoardPost(b, 'spark-check', nextPostNum++, 'auth-impl', 'coordinator', 'Implemented check.');
  const verifier = planNoSpark.members.find((m) => m.kind === 'verifier');
  if (verifier) {
    b = appendBoardPost(b, 'spark-check', nextPostNum++, verifier.handle, 'auth-impl', 'APPROVED | Verified auth-impl.');
  }
  fs.writeFileSync(boardFile, b, 'utf8');
  const nextRepair = computeWaveNextAction({
    boardPath: boardFile,
    plan: planNoSpark,
    cwd: dir,
    failedChecks: ['auth-impl'],
    env,
  });
  assert.equal(nextRepair.state, 'dispatch_repair');
  assert.ok(nextRepair.recommendedAction.microSpark && nextRepair.recommendedAction.microSpark.active);
  assert.ok(Buffer.byteLength(JSON.stringify(nextRepair), 'utf8') <= 2048);

  // 5. doctor surfaces microSpark config cleanly under <= 8 KiB
  const doc = runDoctor({ cwd: dir, env });
  assert.ok(doc.microSpark && doc.microSpark.enabled === true);
  assert.ok(Buffer.byteLength(JSON.stringify(doc), 'utf8') <= 8192);

  // 6. CLI round-trip for brainstorm & microspark stays strictly <= 8 KiB JSON
  const cliStatus = runCli(['microspark', 'status', '--json'], { cwd: dir, env });
  assert.equal(cliStatus.ok, true);
  assert.ok(Buffer.byteLength(cliStatus.stdout, 'utf8') <= MAX_BRAINSTORM_OUTPUT_BYTES);

  const cliDisable = runCli(['microspark', 'disable', '--persona', 'hipster', '--json'], { cwd: dir, env });
  assert.equal(cliDisable.ok, true);
  assert.ok(cliDisable.data.status.disabledPersonas.includes('hipster'));
  assert.ok(Buffer.byteLength(cliDisable.stdout, 'utf8') <= MAX_BRAINSTORM_OUTPUT_BYTES);

  const cliContract = runCli(['microspark', 'persona-contract', '--persona', 'rainmaker', '--json'], { cwd: dir, env });
  assert.equal(cliContract.ok, true);
  assert.equal(cliContract.data.count, 1);
  assert.equal(cliContract.data.personas[0].id, 'rainmaker');
  assert.ok(Buffer.byteLength(cliContract.stdout, 'utf8') <= MAX_BRAINSTORM_OUTPUT_BYTES);

  const cliSparkPlan = runCli(['microspark', 'plan', '--context', 'testing', '--prompt', 'Audit auth session renewal', '--json'], { cwd: dir, env });
  assert.equal(cliSparkPlan.ok, true);
  assert.equal(cliSparkPlan.data.enabled, true);
  assert.ok(Buffer.byteLength(cliSparkPlan.stdout, 'utf8') <= MAX_BRAINSTORM_OUTPUT_BYTES);

  const cliBsPlan = runCli(['brainstorm', 'plan', '--name', 'cli-bs', '--prompt', 'Invent a better local-first CLI note workflow', '--write-artifacts', '--cwd', dir, '--json'], { cwd: dir, env });
  assert.equal(cliBsPlan.ok, true);
  assert.equal(cliBsPlan.data.name, 'cli-bs');
  assert.ok(Buffer.byteLength(cliBsPlan.stdout, 'utf8') <= MAX_BRAINSTORM_OUTPUT_BYTES);
});

function seedTwoSubsystemWorkspace(dir, { extraSubsystems = 0 } = {}) {
  fs.mkdirSync(path.join(dir, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'src', 'billing'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'src', 'auth', 'token.js'),
    'const billing = require("../billing/charge");\nexports.verify = (tok) => billing.authorize(tok);\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'src', 'billing', 'charge.js'),
    'exports.authorize = (tok) => typeof tok === "string" && tok.length > 8;\n',
    'utf8'
  );
  for (let i = 0; i < extraSubsystems; i += 1) {
    const subDir = path.join(dir, 'src', `mod_${String(i).padStart(2, '0')}`);
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, 'service.js'),
      `const auth = require("../auth/token");\nexports.handle_${i} = (t) => auth.verify(t);\n`,
      'utf8'
    );
  }
  fs.writeFileSync(
    path.join(dir, '.neckbeard.json'),
    JSON.stringify({ trust_boundaries: ['src/auth/token.js'] }),
    'utf8'
  );
}

test('funnel plan --stage 2 and funnel pr-plan preserve microSpark through capped <= 8192 B JSON, honor --spark auto|off over CREW_MICROSPARK, and fail closed on invalid --spark', (t) => {
  const { dir, env } = makeTempEnv(t, 'cfm-funnel-spark-');
  seedTwoSubsystemWorkspace(dir, { extraSubsystems: 18 });

  const gitEnv = {
    ...process.env,
    ...env,
    GIT_AUTHOR_NAME: 'Crew Test',
    GIT_AUTHOR_EMAIL: 'test@crew.local',
    GIT_COMMITTER_NAME: 'Crew Test',
    GIT_COMMITTER_EMAIL: 'test@crew.local',
  };
  execFileSync('git', ['init'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['add', '.'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'base commit'], { cwd: dir, env: gitEnv, stdio: 'ignore' });

  // Mutate trust-boundary file on HEAD for incremental pr-plan diff against HEAD~1
  fs.writeFileSync(
    path.join(dir, 'src', 'auth', 'token.js'),
    'const billing = require("../billing/charge");\nexports.verify = (tok) => Boolean(tok) && billing.authorize(tok.trim());\n',
    'utf8'
  );
  execFileSync('git', ['add', 'src/auth/token.js'], { cwd: dir, env: gitEnv, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'tighten token verify'], { cwd: dir, env: gitEnv, stdio: 'ignore' });

  // 1. funnel plan --stage 2 --spark auto|off --json (+ override over CREW_MICROSPARK & <= 8192 B cap)
  const fpAuto = runCli(
    ['funnel', 'plan', '--stage', '2', '--spark', 'auto', '--cwd', dir, '--json'],
    { cwd: dir, env: { ...env, CREW_MICROSPARK: 'off' } }
  );
  assert.equal(fpAuto.ok, true);
  assert.ok(Buffer.byteLength(fpAuto.stdout, 'utf8') <= 8192);
  assert.ok(fpAuto.data.microSpark, 'capFunnelPlanOutput must preserve microSpark summary');
  assert.equal(fpAuto.data.microSpark.enabled, true);
  assert.equal(fpAuto.data.microSpark.active, true);
  assert.equal(fpAuto.data.microSpark.mode, 'auto');
  assert.equal(fpAuto.data.microSpark.triggerStage, 'stage1_to_stage2');
  assert.ok(Array.isArray(fpAuto.data.microSpark.recommendedLenses));
  assert.ok(fpAuto.data.microSpark.recommendedLenses.length >= 2);

  const fpOff = runCli(
    ['funnel', 'plan', '--stage', '2', '--spark', 'off', '--cwd', dir, '--json'],
    { cwd: dir, env: { ...env, CREW_MICROSPARK: 'on' } }
  );
  assert.equal(fpOff.ok, true);
  assert.ok(Buffer.byteLength(fpOff.stdout, 'utf8') <= 8192);
  assert.ok(fpOff.data.microSpark);
  assert.equal(fpOff.data.microSpark.enabled, true, '--spark off must preserve global enabled state');
  assert.equal(fpOff.data.microSpark.active, false);
  assert.equal(fpOff.data.microSpark.mode, 'off');

  assert.throws(
    () => runCli(['funnel', 'plan', '--stage', '2', '--spark', 'bogus', '--cwd', dir, '--json'], { cwd: dir, env }),
    /Invalid --spark/i
  );
  const fpBogus = runCliSubprocess(
    ['funnel', 'plan', '--stage', '2', '--spark', 'bogus', '--cwd', dir, '--json'],
    { cwd: dir, env }
  );
  assert.notEqual(fpBogus.status, 0);
  assert.match(fpBogus.stderr, /Invalid --spark/i);

  // Direct capFunnelPlanOutput stress check across 8192 B down to tight emergency budget
  const rawFunnelStage2 = planFunnelAudit(dir, { stage: 2, sparkMode: 'auto', env });
  for (const budget of [8192, 1600, 512, 340]) {
    const capped = capFunnelPlanOutput(rawFunnelStage2, budget);
    assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= budget);
    assert.ok(capped.microSpark, `capFunnelPlanOutput must keep microSpark at budget=${budget}`);
    assert.equal(capped.microSpark.active, true);
    assert.equal(capped.microSpark.triggerStage, 'stage1_to_stage2');
  }

  // 2. funnel pr-plan --spark auto|off --json (+ override over CREW_MICROSPARK & <= 8192 B cap)
  const prAuto = runCli(
    ['funnel', 'pr-plan', '--base', 'HEAD~1', '--spark', 'auto', '--cwd', dir, '--json'],
    { cwd: dir, env: { ...gitEnv, CREW_MICROSPARK: 'off' } }
  );
  assert.equal(prAuto.ok, true);
  assert.ok(Buffer.byteLength(prAuto.stdout, 'utf8') <= 8192);
  assert.ok(prAuto.data.microSpark, 'capPrPlanOutput must preserve top-level microSpark');
  assert.equal(prAuto.data.microSpark.active, true);
  assert.equal(prAuto.data.microSpark.mode, 'auto');
  assert.equal(prAuto.data.microSpark.triggerStage, 'stage1_to_stage2');
  assert.ok(prAuto.data.stage2 && prAuto.data.stage2.microSpark);
  assert.equal(prAuto.data.stage2.microSpark.active, true);

  const prOff = runCli(
    ['funnel', 'pr-plan', '--base', 'HEAD~1', '--spark', 'off', '--cwd', dir, '--json'],
    { cwd: dir, env: { ...gitEnv, CREW_MICROSPARK: 'on' } }
  );
  assert.equal(prOff.ok, true);
  assert.ok(Buffer.byteLength(prOff.stdout, 'utf8') <= 8192);
  assert.ok(prOff.data.microSpark);
  assert.equal(prOff.data.microSpark.enabled, true);
  assert.equal(prOff.data.microSpark.active, false);
  assert.equal(prOff.data.microSpark.mode, 'off');
  assert.ok(prOff.data.stage2 && prOff.data.stage2.microSpark);
  assert.equal(prOff.data.stage2.microSpark.active, false);

  assert.throws(
    () => runCli(['funnel', 'pr-plan', '--base', 'HEAD~1', '--spark', 'bogus', '--cwd', dir, '--json'], { cwd: dir, env: gitEnv }),
    /Invalid --spark/i
  );
  const prBogus = runCliSubprocess(
    ['funnel', 'pr-plan', '--base', 'HEAD~1', '--spark', 'bogus', '--cwd', dir, '--json'],
    { cwd: dir, env: gitEnv }
  );
  assert.notEqual(prBogus.status, 0);
  assert.match(prBogus.stderr, /Invalid --spark/i);

  // Direct capPrPlanOutput stress check across 8192 B and emergency fallback budget
  const rawPrPlan = planPrFunnelAudit(dir, { baseRef: 'HEAD~1', sparkMode: 'auto', env: gitEnv });
  for (const budget of [8192, 2400, 640]) {
    const cappedPr = capPrPlanOutput(rawPrPlan, budget);
    assert.ok(Buffer.byteLength(JSON.stringify(cappedPr), 'utf8') <= budget);
    assert.ok(cappedPr.microSpark, `capPrPlanOutput must keep microSpark at budget=${budget}`);
    assert.equal(cappedPr.microSpark.active, true);
    assert.ok(cappedPr.stage2 && cappedPr.stage2.microSpark);
    assert.equal(cappedPr.stage2.microSpark.active, true);
  }
});

test('route --json reports exact Micro-Spark directiveBytes and estimatedTokens across trivial bugfix vs greenfield feature and tight --max-bytes 512', (t) => {
  const { dir, env } = makeTempEnv(t, 'cfm-route-spark-');
  seedTwoSubsystemWorkspace(dir);

  // Trivial bugfix with --spark auto -> active: false, directiveBytes: 0, estimatedTokens: 0
  const bugfixCli = runCli(
    [
      'route',
      '--task-type',
      'bugfix',
      '--files',
      'src/billing/charge.js',
      '--prompt',
      'Fix typo in authorize error comment',
      '--spark',
      'auto',
      '--cwd',
      dir,
      '--json',
    ],
    { cwd: dir, env }
  );
  assert.equal(bugfixCli.ok, true);
  assert.ok(Buffer.byteLength(bugfixCli.stdout, 'utf8') <= 8192);
  assert.ok(bugfixCli.data.microSpark);
  assert.equal(bugfixCli.data.microSpark.active, false);
  assert.equal(bugfixCli.data.microSpark.directiveBytes, 0);
  assert.equal(bugfixCli.data.microSpark.estimatedTokens, 0);

  // Greenfield feature with --spark auto -> active: true, 0 < directiveBytes <= 512, estimatedTokens === ceil(directiveBytes / 4)
  const featureCli = runCli(
    [
      'route',
      '--task-type',
      'feature',
      '--prompt',
      'Build a greenfield multi-tenant billing, usage metering, and auth portal from scratch',
      '--spark',
      'auto',
      '--cwd',
      dir,
      '--json',
    ],
    { cwd: dir, env }
  );
  assert.equal(featureCli.ok, true);
  assert.ok(Buffer.byteLength(featureCli.stdout, 'utf8') <= 8192);
  assert.ok(featureCli.data.microSpark);
  assert.equal(featureCli.data.microSpark.active, true);
  assert.ok(
    Number.isInteger(featureCli.data.microSpark.directiveBytes) &&
      featureCli.data.microSpark.directiveBytes > 0 &&
      featureCli.data.microSpark.directiveBytes <= MAX_MICROSPARK_DIRECTIVE_BYTES
  );
  assert.equal(
    featureCli.data.microSpark.estimatedTokens,
    Math.ceil(featureCli.data.microSpark.directiveBytes / 4)
  );

  // Tight --max-bytes 512 cap on crew-rainmaker-gated preserves directiveBytes & estimatedTokens within <= 512 B stdout
  const tightCli = runCli(
    [
      'route',
      '--task-type',
      'feature',
      '--prompt',
      'Build a greenfield multi-tenant billing and auth portal from scratch',
      '--spark',
      'auto',
      '--max-bytes',
      '512',
      '--cwd',
      dir,
      '--json',
    ],
    { cwd: dir, env }
  );
  assert.equal(tightCli.ok, true);
  assert.ok(Buffer.byteLength(tightCli.stdout, 'utf8') <= 512);
  assert.ok(tightCli.data.microSpark);
  assert.equal(tightCli.data.microSpark.active, true);
  assert.equal(tightCli.data.microSpark.directiveBytes, featureCli.data.microSpark.directiveBytes);
  assert.equal(tightCli.data.microSpark.estimatedTokens, featureCli.data.microSpark.estimatedTokens);

  // Invalid --spark fails closed
  assert.throws(
    () => runCli(['route', '--task-type', 'feature', '--spark', 'bogus', '--cwd', dir, '--json'], { cwd: dir, env }),
    /Invalid --spark/i
  );
  const bogusRoute = runCliSubprocess(
    ['route', '--task-type', 'feature', '--spark', 'bogus', '--cwd', dir, '--json'],
    { cwd: dir, env }
  );
  assert.notEqual(bogusRoute.status, 0);
  assert.match(bogusRoute.stderr, /Invalid --spark/i);
});

test('models record & recordModelRun idempotently migrate legacy 26-column SQLite model_runs DB, persist Micro-Spark telemetry fail-closed, and stay <= 8192 B', (t) => {
  const { dir, env } = makeTempEnv(t, 'cfm-models-spark-');
  const { telemetryDir, sqlitePath } = resolveRunsStoragePaths(env);
  fs.mkdirSync(telemetryDir, { recursive: true, mode: 0o700 });

  let sqliteMod = null;
  try {
    sqliteMod = require('node:sqlite');
  } catch {
    sqliteMod = null;
  }
  assert.ok(sqliteMod && sqliteMod.DatabaseSync, 'node:sqlite DatabaseSync must be available on Node >= 22');

  // Seed a genuine pre-Micro-Spark legacy 26-column model_runs table with 1 existing row
  const legacyDb = new sqliteMod.DatabaseSync(sqlitePath);
  try {
    legacyDb.exec(`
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
        notes TEXT NOT NULL
      );
      INSERT INTO model_runs VALUES (
        'legacy-run-001', '2026-12-01T00:00:00.000Z', 'claude-sonnet-4-6', 'claude-sonnet', '4.6',
        'anthropic', 'frontier', 'claude', 'bugfix', 'single-freehand', 'lean',
        1, 1, 1, 100.0, 4, 4, 1.0, 0, 0, 1200, 800, 200, 0, 0.01, 'legacy row before micro_spark migration'
      );
    `);
    const beforeCols = legacyDb.prepare('PRAGMA table_info(model_runs)').all().map((c) => c.name);
    assert.equal(beforeCols.length, 26);
    assert.equal(beforeCols.includes('micro_spark_mode'), false);
  } finally {
    legacyDb.close();
  }

  // 1. Programmatic recordModelRun triggers idempotent migration and stores structured fields
  const progRes = recordModelRun(
    {
      runId: 'spark-prog-001',
      model: 'claude-sonnet-4-6',
      harness: 'claude',
      taskType: 'audit',
      topology: 'flashmob-audit',
      success: true,
      checksPassed: 5,
      checksTotal: 5,
      microSparkMode: 'on',
      microSparkActive: true,
      microSparkTriggerStage: 'stage1_to_stage2',
      sparkHypothesesCount: 4,
    },
    { env }
  );
  assert.equal(progRes.ok, true);
  assert.equal(progRes.backend, 'node:sqlite');
  assert.equal(progRes.run.microSparkMode, 'on');
  assert.equal(progRes.run.microSparkActive, true);
  assert.equal(progRes.run.microSparkTriggerStage, 'stage1_to_stage2');
  assert.equal(progRes.run.sparkHypothesesCount, 4);

  // 2. CLI models record exercises idempotent re-open on already-migrated DB and echoes <= 8192 B JSON
  const cliRes = runCli(
    [
      'models',
      'record',
      '--model',
      'gpt-5.3-codex',
      '--harness',
      'codex',
      '--task-type',
      'feature',
      '--topology',
      'flashmob-lean',
      '--score',
      '100',
      '--spark-mode',
      'auto',
      '--spark-active',
      'true',
      '--spark-stage',
      'pre_test_design',
      '--spark-hypotheses',
      '3',
      '--json',
    ],
    { cwd: dir, env }
  );
  assert.equal(cliRes.ok, true);
  assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= MAX_MODEL_OUTPUT_BYTES);
  assert.ok(Buffer.byteLength(cliRes.stdout, 'utf8') <= 8192);
  assert.equal(cliRes.data.ok, true);
  assert.equal(cliRes.data.run.microSparkMode, 'auto');
  assert.equal(cliRes.data.run.microSparkActive, true);
  assert.equal(cliRes.data.run.microSparkTriggerStage, 'pre_test_design');
  assert.equal(cliRes.data.run.sparkHypothesesCount, 3);

  // 3. Inspect migrated SQLite schema, index, legacy row preservation, and raw stored values directly
  const verifyDb = new sqliteMod.DatabaseSync(sqlitePath, { open: true, readOnly: true });
  try {
    const afterCols = verifyDb.prepare('PRAGMA table_info(model_runs)').all().map((c) => c.name);
    for (const col of [
      'micro_spark_mode',
      'micro_spark_active',
      'micro_spark_trigger_stage',
      'spark_hypotheses_count',
    ]) {
      assert.equal(afterCols.includes(col), true, `Expected migrated column ${col}`);
    }
    const idxRow = verifyDb
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_model_runs_micro_spark'")
      .get();
    assert.ok(idxRow && idxRow.name === 'idx_model_runs_micro_spark');

    const legacyRow = verifyDb.prepare('SELECT * FROM model_runs WHERE run_id = ?').get('legacy-run-001');
    assert.ok(legacyRow);
    assert.equal(legacyRow.micro_spark_mode, null);
    assert.equal(legacyRow.micro_spark_active, null);
    assert.equal(legacyRow.micro_spark_trigger_stage, null);
    assert.equal(legacyRow.spark_hypotheses_count, null);

    const cliRow = verifyDb.prepare('SELECT * FROM model_runs WHERE run_id = ?').get(cliRes.data.run.runId);
    assert.ok(cliRow);
    assert.equal(cliRow.micro_spark_mode, 'auto');
    assert.equal(cliRow.micro_spark_active, 1);
    assert.equal(cliRow.micro_spark_trigger_stage, 'pre_test_design');
    assert.equal(cliRow.spark_hypotheses_count, 3);
  } finally {
    verifyDb.close();
  }

  // Round-trip query helpers preserve nullable legacy fields and structured Micro-Spark fields
  const loadedLegacy = getModelRunById('legacy-run-001', { env });
  assert.ok(loadedLegacy);
  assert.equal(loadedLegacy.microSparkMode, null);
  assert.equal(loadedLegacy.microSparkActive, null);
  assert.equal(loadedLegacy.microSparkTriggerStage, null);
  assert.equal(loadedLegacy.sparkHypothesesCount, null);

  const allRuns = listModelRuns({ env });
  assert.equal(allRuns.runs.length, 3);
  assert.equal(listModelRuns({ env, sparkMode: 'auto' }).runs.length, 1);
  assert.equal(listModelRuns({ env, sparkActive: true }).runs.length, 2);

  // 4. Automatic $0.00 hq-telemetry live_session hook forwards SPARK_HYPOTHESIS counts into model_runs
  const transcriptPath = path.join(dir, 'live-transcript.jsonl');
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({
        type: 'user',
        message: { role: 'user', content: '/neckbeard harden token replay checks' },
      }),
      JSON.stringify({
        type: 'assistant',
        model: 'claude-sonnet-4-6',
        message: {
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 400, output_tokens: 120 },
          content: [
            {
              type: 'text',
              text: [
                'SPARK_HYPOTHESIS | id=SPK-01 | breaks=A1 | target=auth | hypothesis=Stale token replay | check=Verify nonce expiry',
                'SPARK_HYPOTHESIS | id=SPK-02 | breaks=A2 | target=billing | hypothesis=Double charge on retry | check=Idempotency key test',
                '[NECKBEARD-DONE] Verified token replay and idempotency checks.',
              ].join('\n'),
            },
          ],
        },
      }),
    ].join('\n') + '\n',
    'utf8'
  );
  const hookRes = ingestHookEvent(
    {
      hook_event_name: 'SessionEnd',
      session_id: 'sess-bmsp-01',
      cwd: dir,
      transcript_path: transcriptPath,
    },
    { cwd: dir, env: { ...env, CREW_MICROSPARK: 'on' }, harness: 'claude' }
  );
  assert.equal(hookRes.ok, true);
  const hookRun = listModelRuns({ env }).runs.find((r) => r.runSource === 'live_session');
  assert.ok(hookRun, 'Expected live_session model_runs entry from ingestHookEvent');
  assert.equal(hookRun.microSparkMode, 'on');
  assert.equal(hookRun.microSparkActive, true);
  assert.equal(hookRun.sparkHypothesesCount, 2);

  // 5. Fail-closed validation on invalid Micro-Spark telemetry inputs
  assert.throws(
    () => recordModelRun({ model: 'claude-sonnet-4-6', microSparkMode: 'bogus' }, { env }),
    /Invalid microSparkMode/
  );
  assert.throws(
    () => recordModelRun({ model: 'claude-sonnet-4-6', microSparkActive: 'maybe' }, { env }),
    /Invalid microSparkActive/
  );
  assert.throws(
    () => recordModelRun({ model: 'claude-sonnet-4-6', microSparkTriggerStage: 'bad stage!' }, { env }),
    /Invalid microSparkTriggerStage/
  );
  assert.throws(
    () => recordModelRun({ model: 'claude-sonnet-4-6', sparkHypothesesCount: -1 }, { env }),
    /Invalid sparkHypothesesCount/
  );

  assert.throws(
    () => runCli(['models', 'record', '--model', 'claude-sonnet-4-6', '--spark-mode', 'bogus', '--json'], { cwd: dir, env }),
    /Invalid microSparkMode|Invalid --spark-mode/i
  );
  const badCliMode = runCliSubprocess(
    ['models', 'record', '--model', 'claude-sonnet-4-6', '--spark-mode', 'bogus', '--json'],
    { cwd: dir, env }
  );
  assert.notEqual(badCliMode.status, 0);

  assert.throws(
    () => runCli(['models', 'record', '--model', 'claude-sonnet-4-6', '--spark-hypotheses', '-2', '--json'], { cwd: dir, env }),
    /Invalid sparkHypothesesCount|Invalid --spark-hypotheses/i
  );
  const badCliHyp = runCliSubprocess(
    ['models', 'record', '--model', 'claude-sonnet-4-6', '--spark-hypotheses', '-2', '--json'],
    { cwd: dir, env }
  );
  assert.notEqual(badCliHyp.status, 0);
});

test('contract lock: every schema, enum, cap constant, structured template, and 16-persona lens in lib/brainstorm.js matches docs/BRAINSTORM-MICROSPARK-CONTRACT.md verbatim', () => {
  const contractPath = path.resolve(__dirname, '..', 'docs', 'BRAINSTORM-MICROSPARK-CONTRACT.md');
  const contractDoc = fs.readFileSync(contractPath, 'utf8');

  // 1. Schemas & default config invariants
  assert.ok(contractDoc.includes(`"${MICROSPARK_CONFIG_SCHEMA}"`));
  assert.ok(contractDoc.includes(`"${BRAINSTORM_SESSION_SCHEMA}"`));
  assert.equal(DEFAULT_MICROSPARK_CONFIG.schema, MICROSPARK_CONFIG_SCHEMA);
  assert.equal(DEFAULT_MICROSPARK_CONFIG.schemaVersion, 1);
  assert.equal(DEFAULT_MICROSPARK_CONFIG.enabled, true);
  assert.equal(DEFAULT_MICROSPARK_CONFIG.defaultMode, 'auto');
  assert.equal(DEFAULT_MICROSPARK_CONFIG.standaloneEnabled, true);
  assert.equal(DEFAULT_MICROSPARK_CONFIG.defaultLensMode, 'balanced');
  assert.ok(contractDoc.includes(`"defaultLensMode": "${DEFAULT_MICROSPARK_CONFIG.defaultLensMode}"`));

  // 2. Canonical enums & forbidden Wave 1 divergers
  const assertDocTableArray = (constName, expectedValues) => {
    const serialized = JSON.stringify([...expectedValues]);
    const spaced = serialized.replace(/,/g, ', ');
    assert.ok(
      contractDoc.includes(`| \`${constName}\` | \`${spaced}\` |`),
      `Contract table row drift for ${constName}: expected \`${spaced}\``
    );
  };
  assertDocTableArray('VALID_SPARK_MODES', VALID_SPARK_MODES);
  assertDocTableArray('VALID_LENS_MODES', VALID_LENS_MODES);
  assertDocTableArray('VALID_BRAINSTORM_DEPTHS', VALID_BRAINSTORM_DEPTHS);
  assertDocTableArray('VALID_IDEA_KINDS', VALID_IDEA_KINDS);
  assertDocTableArray('VALID_SPARK_CONTEXTS', VALID_SPARK_CONTEXTS);
  assertDocTableArray('FORBIDDEN_WAVE1_DIVERGERS', [...FORBIDDEN_WAVE1_DIVERGERS]);

  // 3. Axis A & Axis B byte/count caps
  const expectedCaps = [
    ['MAX_BRAINSTORM_OUTPUT_BYTES', 'Axis A', MAX_BRAINSTORM_OUTPUT_BYTES, 8192],
    ['MAX_MICROSPARK_DIRECTIVE_BYTES', 'Axis A', MAX_MICROSPARK_DIRECTIVE_BYTES, 512],
    ['MAX_MICROSPARK_CONFIG_BYTES', 'Axis B', MAX_MICROSPARK_CONFIG_BYTES, 16384],
    ['MAX_BRAINSTORM_BOARD_BYTES', 'Axis B', MAX_BRAINSTORM_BOARD_BYTES, 4194304],
    ['MAX_BRAINSTORM_SESSION_BYTES', 'Axis B', MAX_BRAINSTORM_SESSION_BYTES, 1048576],
    ['MAX_BRAINSTORM_IDEAS', 'Axis B', MAX_BRAINSTORM_IDEAS, 1000],
  ];
  for (const [name, axis, actualVal, canonicalVal] of expectedCaps) {
    assert.equal(actualVal, canonicalVal, `${name} drifted from canonical value ${canonicalVal}`);
    assert.ok(
      contractDoc.includes(`| \`${name}\` | **${axis}** | \`${actualVal}\``),
      `Contract cap row missing or drifted for ${name} (${axis} = ${actualVal})`
    );
  }

  // 4. Structured O(N) board format templates
  for (const [tplName, tplValue] of [
    ['IDEA_FORMAT_TEMPLATE', IDEA_FORMAT_TEMPLATE],
    ['QUESTION_FORMAT_TEMPLATE', QUESTION_FORMAT_TEMPLATE],
    ['BUILD_ON_FORMAT_TEMPLATE', BUILD_ON_FORMAT_TEMPLATE],
    ['SHARPEN_FORMAT_TEMPLATE', SHARPEN_FORMAT_TEMPLATE],
    ['SPARK_HYPOTHESIS_FORMAT_TEMPLATE', SPARK_HYPOTHESIS_FORMAT_TEMPLATE],
  ]) {
    assert.ok(contractDoc.includes(tplName), `Contract missing template heading ${tplName}`);
    assert.ok(contractDoc.includes(`\`${tplValue}\``), `Contract template drift for ${tplName}`);
  }

  // 5. All 16 official persona lenses match PERSONA_MICROSPARK_LENSES verbatim
  const lensIds = Object.keys(PERSONA_MICROSPARK_LENSES);
  assert.equal(lensIds.length, 16);
  assert.deepEqual([...ALL_PERSONA_IDS].sort(), [...lensIds].sort());
  for (const id of lensIds) {
    const spec = PERSONA_MICROSPARK_LENSES[id];
    const rowPrefix = `| \`${spec.id}\` | \`${spec.handle}\` | \`${spec.skill}\` | \`${spec.priority}\` | \`${spec.allowedInWave1Divergence}\` | \`${spec.allowedInWave2Sharpen}\` |`;
    assert.ok(contractDoc.includes(rowPrefix), `Contract persona row drift for ${id}: ${rowPrefix}`);
    assert.ok(contractDoc.includes(spec.lens), `Contract missing lens summary for ${id}`);
    assert.ok(
      contractDoc.includes(spec.firstPrinciplesQuestion),
      `Contract missing firstPrinciplesQuestion for ${id}`
    );
  }

  // 6. Non-collision rule with Crew Desktop spark.rs / .crew/sparks.yaml documented explicitly
  assert.ok(contractDoc.includes('crates/crew-core/src/spark.rs'));
  assert.ok(contractDoc.includes('.crew/sparks.yaml'));
  assert.ok(contractDoc.includes('microspark.json'));
});

test('adversarial & security regressions (EdgeLord + TinFoil): Object.prototype hardening, isNativeBare 0 B floor, symlink/slug containment, capBrainstormOutput <= 8192 B, multi-post 1000-idea cap, astral UTF-16 safety, and --spark auto precedence', (t) => {
  const { dir, cfgDir, env } = makeTempEnv(t, 'cfm-adv-sec-');
  const hasLoneSurrogate = (s) =>
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

  // 1. Object.prototype persona key injection (__proto__, constructor, toString, valueOf)
  for (const protoKey of ['__proto__', 'constructor', 'toString', 'valueOf']) {
    assert.equal(isMicroSparkEnabledForPersona(protoKey, { env }), false);
    assert.equal(isMicroSparkDirectiveEmpty(protoKey, env), true);
    assert.throws(
      () => buildStandalonePersonaContract(protoKey, { env }),
      /Unknown Crew persona/
    );
    const cliBadContract = runCliSubprocess(
      ['microspark', 'persona-contract', '--persona', protoKey, '--json'],
      { cwd: dir, env }
    );
    assert.notEqual(cliBadContract.status, 0);
  }
  function isMicroSparkDirectiveEmpty(k, e) {
    return buildMicroSparkDirective(k, { env: { ...e, CREW_MICROSPARK: 'on' }, sparkFlag: 'on' }) === '';
  }

  // Brainstorm Wave 1 excludes prototype keys AND headhoncho (allowedInWave1Divergence === false)
  const protoBs = planBrainstorm({
    prompt: 'Design a resilient local queue',
    personas: ['constructor', '__proto__', 'toString', 'headhoncho'],
    host: 'codex',
    env,
  });
  assert.ok(protoBs.waves[0].members.length >= 2);
  for (const m of protoBs.waves[0].members) {
    assert.equal(Object.prototype.hasOwnProperty.call(PERSONA_MICROSPARK_LENSES, m.personaId), true);
    assert.equal(PERSONA_MICROSPARK_LENSES[m.personaId].allowedInWave1Divergence, true);
    assert.notEqual(m.personaId, 'headhoncho');
    assert.ok(typeof m.displayName === 'string' && m.displayName.length > 0);
  }

  // 2. Contract §2 Priority 1: isNativeBare === true forces 0 B / active: false even under CREW_MICROSPARK=on & sparkFlag='on'
  const forcedOnEnv = { ...env, CREW_MICROSPARK: 'on' };
  assert.equal(
    isMicroSparkEnabledForPersona('neckbeard', { env: forcedOnEnv, sparkFlag: 'on', isNativeBare: true }),
    false
  );
  assert.equal(
    buildMicroSparkDirective('neckbeard', { env: forcedOnEnv, sparkFlag: 'on', isNativeBare: true }),
    ''
  );
  const bareResolver = createMicroSparkResolver({ env: forcedOnEnv, sparkFlag: 'on', isNativeBare: true });
  assert.equal(bareResolver('neckbeard', 'worker'), '');
  const bareDecision = evaluateMicroSparkDecision({
    taskType: 'audit',
    topology: 'funnel',
    hasTrustBoundary: true,
    crossSubsystemEdges: 4,
    sparkFlag: 'on',
    isNativeBare: true,
    env: forcedOnEnv,
  });
  assert.equal(bareDecision.active, false);
  assert.equal(bareDecision.mode, 'off');
  assert.equal(bareDecision.estimatedTokens, 0);
  assert.deepEqual(bareDecision.recommendedLenses, []);

  const barePlan = planMicroSpark({
    prompt: 'Audit token boundary',
    sparkFlag: 'on',
    isNativeBare: true,
    env: forcedOnEnv,
  });
  assert.equal(barePlan.enabled, false);
  assert.equal(barePlan.estimatedTokens, 0);
  assert.equal(barePlan.members.length, 0);

  seedTwoSubsystemWorkspace(dir);
  const bareRoute = routeTaskTopology({
    cwd: dir,
    taskType: 'audit',
    files: ['src/auth/token.js'],
    spark: 'on',
    isNativeBare: true,
    env: forcedOnEnv,
  });
  assert.equal(bareRoute.microSpark.active, false);
  assert.equal(bareRoute.microSpark.mode, 'off');
  assert.equal(bareRoute.microSpark.directiveBytes, 0);
  assert.equal(bareRoute.microSpark.estimatedTokens, 0);

  // 3. Ancestor symlink above cwd rejected fail-closed + invalid --name slugs (".", "a/b") rejected
  const realWs = path.join(dir, 'real-ws');
  fs.mkdirSync(realWs, { recursive: true });
  const symParent = path.join(dir, 'sym-parent');
  fs.symlinkSync(realWs, symParent);
  const nestedUnderSym = path.join(symParent, 'sub');
  fs.mkdirSync(path.join(realWs, 'sub'), { recursive: true });

  assert.throws(
    () => planBrainstorm({ prompt: 'test', writeArtifacts: true, cwd: nestedUnderSym, env }),
    /symlink/i
  );
  assert.throws(
    () => synthesizeBrainstorm({ name: 'valid-slug', cwd: nestedUnderSym }),
    /symlink/i
  );
  // CLI without explicit --cwd running from symlinked working directory fails closed (in-process io.cwd, shell PWD, and --cwd)
  assert.throws(
    () => runCli(['brainstorm', 'plan', '--prompt', 'test', '--write-artifacts', '--json'], { cwd: nestedUnderSym, env }),
    /symlink/i
  );
  const cliSymCwd = runCliSubprocess(['brainstorm', 'plan', '--prompt', 'test', '--write-artifacts', '--json'], {
    cwd: nestedUnderSym,
    env: { ...env, PWD: nestedUnderSym },
  });
  assert.notEqual(cliSymCwd.status, 0);
  assert.match(cliSymCwd.stderr, /symlink/i);
  const cliExplicitSymCwd = runCliSubprocess(
    ['brainstorm', 'plan', '--prompt', 'test', '--write-artifacts', '--cwd', nestedUnderSym, '--json'],
    { cwd: dir, env }
  );
  assert.notEqual(cliExplicitSymCwd.status, 0);
  assert.match(cliExplicitSymCwd.stderr, /symlink/i);

  for (const badSlug of ['.', '..', 'a/b', '../escape']) {
    assert.throws(() => synthesizeBrainstorm({ name: badSlug, cwd: dir }), /Invalid brainstorm --name/i);
    assert.throws(() => deepenBrainstorm({ name: badSlug, cwd: dir, env }), /Invalid brainstorm --name/i);
    assert.throws(() => promoteBrainstormToPlanRequest({ name: badSlug, cwd: dir }), /Invalid brainstorm --name/i);
  }

  // runDoctor surfaces MICROSPARK_SYMLINK_REJECTED (ok: false) when microspark.json is a symlink
  fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
  const decoySpark = path.join(dir, 'decoy-ms.json');
  fs.writeFileSync(decoySpark, '{}', 'utf8');
  const sparkCfgFile = path.join(cfgDir, 'microspark.json');
  fs.symlinkSync(decoySpark, sparkCfgFile);
  const symDoctor = runDoctor({ cwd: dir, env });
  assert.equal(symDoctor.ok, false);
  assert.ok(symDoctor.warnings.some((w) => w.code === 'MICROSPARK_SYMLINK_REJECTED' && w.severity === 'error'));
  fs.unlinkSync(sparkCfgFile);

  // 4. capBrainstormOutput enforces <= 8192 B (and <= 1024 B) on heavy QUESTION/SPARK_HYPOTHESIS boards & persona-contract,
  //    synthesizeBrainstorm enforces MAX_BRAINSTORM_IDEAS=1000 across multiple posts,
  //    malformed IDEA IDs with commas normalize cleanly, and deepenBrainstorm sets top-level writes: false & scoringDisabled: true
  const savedPlan = planBrainstorm({
    name: 'cap-and-id-check',
    prompt: 'Stress test synthesis caps and malformed IDs ' + '🚀'.repeat(260),
    writeArtifacts: true,
    cwd: dir,
    env,
  });
  assert.equal(hasLoneSurrogate(savedPlan.prompt), false);
  assert.equal(hasLoneSurrogate(JSON.stringify(savedPlan)), false);

  const savedBoardAbs = path.join(dir, savedPlan.boardPath);
  let heavyBoard = fs.readFileSync(savedBoardAbs, 'utf8');
  let postNo = (heavyBoard.match(/<!-- post \d+/g) || []).length + 1;
  const postA = [
    'IDEA | id=IDEA-1,2 | kind=first_principles | breaks=A1 | title=Comma ID idea | pitch=Malformed comma ID must normalize cleanly',
    ...Array.from({ length: 600 }, (_, i) => `IDEA | id=A-${i + 1} | kind=addition | title=Idea A ${i + 1} | pitch=${'x'.repeat(120)}`),
    ...Array.from({ length: 60 }, (_, i) => `QUESTION | id=Q-${i + 1} | assumption=A1 | title=Question ${i + 1} ${'q'.repeat(120)} | why_it_matters=${'w'.repeat(160)}`),
  ].join('\n');
  const postB = [
    ...Array.from({ length: 600 }, (_, i) => `IDEA | id=B-${i + 1} | kind=modification | title=Idea B ${i + 1} | pitch=${'y'.repeat(120)}`),
    ...Array.from({ length: 40 }, (_, i) => `SPARK_HYPOTHESIS | id=SPK-${i + 1} | breaks=A2 | target=module-${i} | hypothesis=${'h'.repeat(200)} | check=${'c'.repeat(160)}`),
  ].join('\n');
  heavyBoard = appendBoardPost(heavyBoard, savedPlan.name, postNo++, 'rainmaker-spark', 'coordinator', postA);
  heavyBoard = appendBoardPost(heavyBoard, savedPlan.name, postNo++, 'propellerhead-spark', 'coordinator', postB);
  fs.writeFileSync(savedBoardAbs, heavyBoard, 'utf8');

  const heavySynth = synthesizeBrainstorm({ name: savedPlan.name, cwd: dir });
  assert.equal(heavySynth.counts.ideas, MAX_BRAINSTORM_IDEAS, 'Multi-post board must cap total ideas at 1000');
  assert.ok(heavySynth.rankedIdeas.every((i) => /^[A-Z0-9][A-Z0-9_-]{0,23}$/.test(i.id)));

  const cliHeavySynth = runCli(['brainstorm', 'synthesize', '--name', savedPlan.name, '--cwd', dir, '--json'], {
    cwd: dir,
    env,
  });
  assert.equal(cliHeavySynth.ok, true);
  assert.ok(
    Buffer.byteLength(cliHeavySynth.stdout, 'utf8') <= MAX_BRAINSTORM_OUTPUT_BYTES,
    `brainstorm synthesize --json exceeded 8192 B: ${Buffer.byteLength(cliHeavySynth.stdout, 'utf8')}`
  );

  const tightContract = capBrainstormOutput(buildStandalonePersonaContract('all', { env }), 1024);
  assert.ok(Buffer.byteLength(`${JSON.stringify(tightContract)}\n`, 'utf8') <= 1024);

  const deepenedCheck = deepenBrainstorm({
    name: savedPlan.name,
    picks: ['IDEA-01'],
    cwd: dir,
    env,
  });
  assert.equal(deepenedCheck.writes, false);
  assert.equal(deepenedCheck.scoringDisabled, true);
  assert.deepEqual(deepenedCheck.selectedIdeaIds, ['IDEA-01']);

  // 5. Astral UTF-16 surrogate & small-maxBytes multi-byte UTF-8 truncation in buildMicroSparkDirective
  for (const [ctx, cap] of [
    ['🚀'.repeat(200) + 'x', 512],
    ['漢字'.repeat(30), 48],
    ['\uD83Dorphan-surrogate-' + '⚡'.repeat(80), 96],
  ]) {
    const dirStr = buildMicroSparkDirective('propellerhead', {
      env: forcedOnEnv,
      contextKind: ctx,
      maxBytes: cap,
    });
    assert.ok(Buffer.byteLength(dirStr, 'utf8') <= cap, `Directive (${Buffer.byteLength(dirStr, 'utf8')} B) > cap ${cap}`);
    assert.equal(hasLoneSurrogate(dirStr), false, 'Directive must contain zero lone UTF-16 surrogates');
  }

  // 6. --spark auto precedence over CREW_MICROSPARK=off across evaluateMicroSparkDecision, wave next, and plan --spark auto
  const envForcedOff = { ...env, CREW_MICROSPARK: 'off' };
  const autoOverOff = evaluateMicroSparkDecision({
    isRepairWave: true,
    sparkFlag: 'auto',
    env: envForcedOff,
  });
  assert.equal(autoOverOff.active, true);
  assert.equal(autoOverOff.mode, 'auto');
  assert.equal(autoOverOff.triggerStage, 'dispatch_repair');

  // wave next honors spark='auto' over CREW_MICROSPARK=off and fails closed on invalid spark='bogus'
  const trivialReq = {
    name: 'trivial-plan-spark',
    host: 'codex',
    slices: [
      { id: 'fix-typo', lane: 'implement', summary: 'Fix typo in README', owns: ['src/billing/charge.js'], writes: true, doneWhen: 'Tests pass' },
    ],
  };
  const trivialPlanObj = planFlashmob(trivialReq);
  const wBoardPath = path.join(dir, 'wave-spark-board.md');
  let wb = trivialPlanObj.board;
  let wNum = (wb.match(/<!-- post \d+/g) || []).length + 1;
  wb = appendBoardPost(wb, trivialReq.name, wNum++, 'fix-typo', 'coordinator', 'Fixed typo.');
  const ver = trivialPlanObj.members.find((m) => m.kind === 'verifier');
  if (ver) {
    wb = appendBoardPost(wb, trivialReq.name, wNum++, ver.handle, 'fix-typo', '[APPROVED] Verified.');
  }
  fs.writeFileSync(wBoardPath, wb, 'utf8');

  const waveAutoOverOff = computeWaveNextAction({
    boardPath: wBoardPath,
    plan: trivialPlanObj,
    cwd: dir,
    failedChecks: ['fix-typo'],
    spark: 'auto',
    env: envForcedOff,
  });
  assert.equal(waveAutoOverOff.state, 'dispatch_repair');
  assert.ok(waveAutoOverOff.recommendedAction.microSpark && waveAutoOverOff.recommendedAction.microSpark.active === true);
  assert.throws(
    () =>
      computeWaveNextAction({
        boardPath: wBoardPath,
        plan: trivialPlanObj,
        cwd: dir,
        failedChecks: ['fix-typo'],
        spark: 'bogus',
        env,
      }),
    /Invalid --spark/i
  );

  // plan --spark auto skips 0 B on trivial 1-slice bugfix, while activating on multi-slice / value-cutline request
  const cliPlanTrivialAuto = runCli(['plan', '--spark', 'auto', '--json'], {
    readStdin: () => JSON.stringify(trivialReq),
    cwd: dir,
    env: envForcedOff,
  });
  assert.equal(cliPlanTrivialAuto.ok, true);
  const parsedTrivialAuto = JSON.parse(cliPlanTrivialAuto.stdout);
  assert.equal(parsedTrivialAuto.members[0].brief.includes('Micro-Spark'), false);

  const multiSliceReq = {
    name: 'multi-plan-spark',
    host: 'codex',
    slices: [
      { id: 'cutline', lane: 'value', summary: 'Define greenfield billing MVP cutline', owns: ['docs/cutline.md'], writes: true, doneWhen: 'Cutline locked' },
      { id: 'auth-slice', lane: 'implement', summary: 'Implement auth token boundary', owns: ['src/auth/token.js'], writes: true, doneWhen: 'Tests pass' },
    ],
  };
  const cliPlanMultiAuto = runCli(['plan', '--spark', 'auto', '--json'], {
    readStdin: () => JSON.stringify(multiSliceReq),
    cwd: dir,
    env: envForcedOff,
  });
  assert.equal(cliPlanMultiAuto.ok, true);
  const parsedMultiAuto = JSON.parse(cliPlanMultiAuto.stdout);
  assert.equal(parsedMultiAuto.members[0].brief.includes('Micro-Spark'), true);
});

test('forged custom agents join Brainstorm Wave 1, Wave 2, and Micro-Spark via microspark_lens while verifier archetype is strictly excluded from Wave 1 divergence', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-forged-bs-'));
  const cfgDir = path.join(dir, 'cfg');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, CREW_CONFIG_DIR: cfgDir };

  const { saveForgedAgent } = require('../lib/domain-forge');
  const { planBrainstorm, planMicroSpark, createMicroSparkResolver } = require('../lib/brainstorm');

  saveForgedAgent(
    {
      id: 'forensic-auditor',
      handle: 'ForensicAuditor',
      code: 'FA',
      domain: 'finance.forensic-accounting',
      archetype: 'investigator',
      priority: 40,
      writesAllowed: true,
      verifiedBy: 'gaap-reviewer',
      toolingNeed: 'optional',
      skills: [],
      toolGaps: [],
      disableModelInvocation: true,
      origin: 'promoted',
      microsparkLens: 'Which double-entry period cutoff assumption hides channel stuffing?',
      frameworks: ['ASC 606'],
      invariants: ['Debits === credits'],
      antiPatterns: ['Small-N Benford'],
      toolingStrategy: ['Stdlib CSV'],
    },
    { scope: 'project', cwd: dir, configDir: cfgDir }
  );
  saveForgedAgent(
    {
      id: 'gaap-reviewer',
      handle: 'GAAPReviewer',
      code: 'GR',
      domain: 'finance.forensic-accounting',
      archetype: 'verifier',
      priority: 65,
      writesAllowed: false,
      verifiedBy: 'none',
      toolingNeed: 'optional',
      skills: [],
      toolGaps: [],
      disableModelInvocation: true,
      origin: 'promoted',
      microsparkLens: 'Against hard GAAP rules only, which evidentiary link fails audit?',
      frameworks: ['GAAP audit standards'],
      invariants: ['Read-only audit'],
      antiPatterns: ['Unreconciled sign-off'],
      toolingStrategy: ['Read-only verification'],
    },
    { scope: 'project', cwd: dir, configDir: cfgDir }
  );

  // Even when gaap-reviewer (verifier) is explicitly requested in personas/customAgents,
  // it MUST be excluded from Wave 1 blind divergence and placed ONLY in Wave 2 as a sharpener!
  const bs = planBrainstorm({
    name: 'forensic-bs',
    prompt: 'Brainstorm forensic accounting ledger anomaly detection workflow',
    host: 'antigravity',
    withCritique: true,
    personas: ['rainmaker', 'propellerhead', 'forensic-auditor', 'gaap-reviewer'],
    customAgents: ['forensic-auditor', 'gaap-reviewer'],
    cwd: dir,
    configDir: cfgDir,
    env,
  });

  assert.ok(bs.pipelineOrdering.wave1Personas.includes('forensic-auditor'));
  assert.equal(bs.pipelineOrdering.wave1Personas.includes('gaap-reviewer'), false, 'verifier MUST NEVER appear in Wave 1');
  assert.ok(bs.pipelineOrdering.forbiddenWave1Personas.includes('gaap-reviewer'));
  assert.ok(bs.pipelineOrdering.wave2Personas.includes('gaap-reviewer'), 'verifier allowed in Wave 2 SHARPEN');
  assert.equal(bs.pluginDirs.some((d) => String(d).includes('forensic-auditor')), false, 'zero eager pluginDirs for forged agents');

  const w1Member = bs.waves[0].members.find((m) => m.personaId === 'forensic-auditor');
  assert.ok(w1Member);
  assert.match(w1Member.brief, /channel stuffing/);
  const w2Verifier = bs.waves[1].members.find((m) => m.personaId === 'gaap-reviewer');
  assert.ok(w2Verifier);
  assert.equal(w2Verifier.kind, 'sharpener');
  assert.match(w2Verifier.brief, /SHARPEN \|/);

  // Micro-Spark plan & resolver support forged lenses <= 512 B
  const sparkPlan = planMicroSpark({
    prompt: 'Check forensic accounting period cutoff',
    host: 'antigravity',
    personas: ['propellerhead', 'forensic-auditor'],
    cwd: dir,
    configDir: cfgDir,
    sparkFlag: 'on',
    env,
  });
  assert.ok(sparkPlan.members.some((m) => m.personaId === 'forensic-auditor'));

  const resolver = createMicroSparkResolver({ env, cwd: dir, configDir: cfgDir, sparkFlag: 'on' });
  const dirText = resolver('forensic-auditor', 'worker');
  assert.ok(dirText.includes('ForensicAuditor lens:') && Buffer.byteLength(dirText, 'utf8') <= 512);

  // Edge regressions:
  // (a) 43..48-char custom agent IDs stay <= 48 chars (`slugOk`) in Wave 1/2 & Micro-Spark and round-trip through synthesizeBrainstorm
  // (b) Custom agent IDs ending in `-remix` / `-spark` (e.g. `audio-remix`, `data-spark`) are preserved without false suffix stripping
  // (c) Saved global agents at $HOME/.crew/agents discover cleanly when CREW_CONFIG_DIR is unset and cwd is omitted
  // (d) Inline customAgents neutralize HTML comment markers and reject invalid domain / traversal agentPath
  const { synthesizeBrainstorm } = require('../lib/brainstorm');
  const { appendBoardPost, parseBoard, slugOk } = require('../lib/flashmob');

  const longIdA = 'senior-forensic-accounting-revenue-specialist'; // 45 chars
  const longIdB = 'senior-forensic-accounting-revenue-specialis2'; // 45 chars sharing 42-char prefix
  const longBs = planBrainstorm({
    name: 'long-forged-bs',
    prompt: 'Audit forensic accounting revenue cutoff and 3d mesh topology',
    host: 'antigravity',
    personas: ['rainmaker', longIdA, longIdB, 'audio-remix'],
    customAgents: [
      {
        id: longIdA,
        handle: 'SeniorRevenue <!-- marker -->',
        domain: 'finance.forensic-accounting',
        archetype: 'investigator',
        microsparkLens: 'What cutoff breaks <!-- here -->?',
      },
      {
        id: longIdB,
        handle: 'SeniorRevenueTwo',
        domain: 'finance.forensic-accounting',
        archetype: 'investigator',
        microsparkLens: 'What deferred balance drifts?',
      },
      {
        id: 'audio-remix',
        handle: 'AudioRemixExpert',
        domain: 'creative.3d-modeling',
        archetype: 'producer',
        microsparkLens: 'Which mesh loop breaks deformation?',
      },
      {
        id: 'bad-inline-domain',
        handle: 'BadDomain',
        domain: 'BAD<!--DOMAIN',
        archetype: 'investigator',
      },
      {
        id: 'bad-inline-path',
        handle: 'BadPath',
        domain: 'creative.3d-modeling',
        archetype: 'investigator',
        agentPath: '../escape.md',
      },
    ],
    cwd: dir,
    writeArtifacts: true,
    env,
  });
  const parsedLongBoard = parseBoard(longBs.board);
  assert.ok(parsedLongBoard.posts.length >= 4);
  assert.equal(longBs.pipelineOrdering.wave1Personas.includes('bad-inline-domain'), false);
  assert.equal(longBs.pipelineOrdering.wave1Personas.includes('bad-inline-path'), false);
  assert.ok(longBs.pipelineOrdering.wave1Personas.includes('audio-remix'));
  for (const w of longBs.waves) {
    for (const m of w.members) {
      assert.ok(m.handle.length <= 48 && slugOk(m.handle), `member handle '${m.handle}' must obey <= 48 slugOk`);
    }
  }
  const w1LongMember = longBs.waves[0].members.find((m) => m.personaId === longIdA);
  const w1AudioMember = longBs.waves[0].members.find((m) => m.personaId === 'audio-remix');
  assert.ok(w1LongMember && w1AudioMember);
  let liveLongBoard = appendBoardPost(
    longBs.board,
    'long-forged-bs',
    parsedLongBoard.posts.length + 1,
    w1LongMember.handle,
    'all',
    'IDEA | id=IDEA-01 | kind=first_principles | breaks=A1 | title=Continuous cutoff | pitch=Event ledger | upside=Zero lag | effort=low'
  );
  liveLongBoard = appendBoardPost(
    liveLongBoard,
    'long-forged-bs',
    parsedLongBoard.posts.length + 2,
    w1AudioMember.handle,
    'all',
    'IDEA | id=IDEA-02 | kind=modification | breaks=none | title=Quad loop check | pitch=Check poles | upside=Clean deform | effort=low'
  );
  const longSynth = synthesizeBrainstorm({ name: 'long-forged-bs', boardText: liveLongBoard, cwd: dir });
  assert.ok(longSynth.participatingPersonas.includes(longIdA));
  assert.ok(longSynth.participatingPersonas.includes('audio-remix'));

  const audioMsPlan = planMicroSpark({
    prompt: 'Check 3d mesh topology',
    personas: ['audio-remix'],
    sparkFlag: 'on',
    customAgents: [
      {
        id: 'audio-remix',
        handle: 'AudioRemixExpert',
        domain: 'creative.3d-modeling',
        archetype: 'producer',
        microsparkLens: 'Which mesh loop breaks deformation?',
      },
    ],
  });
  assert.equal(audioMsPlan.members.length, 1);
  assert.equal(audioMsPlan.members[0].personaId, 'audio-remix');

  const homeOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-home-only-bs-'));
  t.after(() => fs.rmSync(homeOnlyDir, { recursive: true, force: true }));
  const homeOnlyEnv = { ...process.env, HOME: homeOnlyDir };
  delete homeOnlyEnv.CREW_CONFIG_DIR;
  saveForgedAgent(
    {
      id: 'data-spark',
      handle: 'DataSparkAnalyst',
      code: 'DS',
      domain: 'science.biostatistics',
      archetype: 'investigator',
      priority: 40,
      writesAllowed: true,
      verifiedBy: 'edgelord-redteam',
      toolingNeed: 'optional',
      skills: [],
      toolGaps: [],
      disableModelInvocation: true,
      origin: 'promoted',
      microsparkLens: 'Which censoring assumption biases Kaplan-Meier survival curves?',
      frameworks: ['Kaplan-Meier'],
      invariants: ['Check proportional hazards'],
      antiPatterns: ['Uncensored drop-outs'],
      toolingStrategy: ['Stdlib stats'],
    },
    { scope: 'global', cwd: homeOnlyDir, env: homeOnlyEnv }
  );
  const homeOnlyResolver = createMicroSparkResolver({ env: homeOnlyEnv, sparkFlag: 'on' });
  const dataSparkDir = homeOnlyResolver('data-spark', 'worker');
  assert.ok(dataSparkDir.includes('DataSparkAnalyst lens:') && Buffer.byteLength(dataSparkDir, 'utf8') <= 512);
});
