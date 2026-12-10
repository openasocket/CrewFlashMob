'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MAX_MODEL_OUTPUT_BYTES,
  VALID_WORK_DOMAINS,
  isFallbackModelId,
  resolveModelFromEnv,
  normalizeModelVersion,
  normalizeWorkDomainSlug,
  inferTaskType,
  inferWorkDomain,
  parseModelIdentity,
  saveUserModelProfile,
  resetUserModelProfile,
  resolveEffectiveModelProfile,
  normalizeModelRunInput,
  recordModelRun,
  listModelRuns,
  summarizeModelPerformance,
  deriveTuningRecommendations,
  exportModelPerformance,
} = require('../lib/model-profiles');
const { runCli } = require('../bin/crew-flashmob');
const { buildE2ePrompt, buildChildEnv } = require('../lib/agent-runner');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('parseModelIdentity classifies frontier, standard, and local models with versions', () => {
  const opus = parseModelIdentity('claude-opus-4-6', 'claude');
  assert.equal(opus.provider, 'anthropic');
  assert.equal(opus.modelFamily, 'claude-opus');
  assert.equal(opus.modelVersion, '4.6');
  assert.equal(opus.tier, 'frontier');

  const gpt5 = parseModelIdentity('gpt-5.4', 'codex');
  assert.equal(gpt5.provider, 'openai');
  assert.equal(gpt5.modelFamily, 'gpt-5');
  assert.equal(gpt5.modelVersion, '5.4');
  assert.equal(gpt5.tier, 'frontier');

  const haiku = parseModelIdentity('claude-haiku-4-5', 'claude');
  assert.equal(haiku.modelFamily, 'claude-haiku');
  assert.equal(haiku.tier, 'standard');

  const local = parseModelIdentity('ollama/qwen2.5-coder:14b', '');
  assert.equal(local.provider, 'local');
  assert.equal(local.tier, 'local');
});

test('per-model profile overrides resolve exact > family > builtin and fail closed on symlinks', (t) => {
  const tmpHome = makeTempDir('cfm-mp-home-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };

  // Built-in frontier default recommends single-freehand for 2 slices (< 3)
  const def2 = resolveEffectiveModelProfile({ env, model: 'claude-opus-4-6', harness: 'claude', sliceCount: 2 });
  assert.equal(def2.profile.promptWeight, 'lean');
  assert.equal(def2.recommendedTopology, 'single-freehand');

  // For 4 slices (>= 3), recommends flashmob-lean
  const def4 = resolveEffectiveModelProfile({ env, model: 'claude-opus-4-6', harness: 'claude', sliceCount: 4 });
  assert.equal(def4.recommendedTopology, 'flashmob-lean');

  // User override on exact model ID takes precedence
  saveUserModelProfile(
    'claude-opus-4-6',
    { promptWeight: 'guided', preferSingleBelowSlices: 4, boardCeremony: 'off', customGuidance: 'Always run npm test.' },
    { env }
  );
  const custom = resolveEffectiveModelProfile({ env, model: 'claude-opus-4-6', harness: 'claude', sliceCount: 3 });
  assert.equal(custom.source, 'user-exact:claude-opus-4-6');
  assert.equal(custom.profile.promptWeight, 'guided');
  assert.equal(custom.profile.preferSingleBelowSlices, 4);
  assert.equal(custom.profile.boardCeremony, 'off');
  assert.equal(custom.profile.customGuidance, 'Always run npm test.');
  assert.equal(custom.recommendedTopology, 'solo-guided');

  // Reset removes user override
  const reset = resetUserModelProfile('claude-opus-4-6', { env });
  assert.equal(reset.removed, true);
  const restored = resolveEffectiveModelProfile({ env, model: 'claude-opus-4-6', harness: 'claude', sliceCount: 2 });
  assert.equal(restored.profile.promptWeight, 'lean');

  // Symlinked model-profiles.json must fail closed
  if (process.platform !== 'win32') {
    const evilTarget = path.join(tmpHome, 'outside.json');
    fs.writeFileSync(evilTarget, '{"profiles":{}}\n');
    const profPath = path.join(cfgDir, 'model-profiles.json');
    fs.rmSync(profPath, { force: true });
    fs.symlinkSync(evilTarget, profPath);
    assert.throws(() => resolveEffectiveModelProfile({ env, model: 'claude-opus-4-6' }), /symlink/i);
  }
});

test('model_runs SQLite store aggregates metrics and derives head-to-head tuning recommendations', (t) => {
  const tmpHome = makeTempDir('cfm-mp-runs-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };

  recordModelRun(
    {
      modelId: 'claude-opus-4-6',
      harness: 'claude',
      taskType: 'single-slice-bugfix',
      topology: 'single-freehand',
      promptWeight: 'lean',
      sliceCount: 1,
      success: true,
      score: 100,
      checksPassed: 6,
      checksTotal: 6,
      vvu: 1.5,
      retries: 0,
      wallClockMs: 18000,
      inputTokens: 12000,
      outputTokens: 1500,
      costUsd: 0.08,
    },
    { env }
  );

  recordModelRun(
    {
      modelId: 'claude-opus-4-6',
      harness: 'claude',
      taskType: 'single-slice-bugfix',
      topology: 'flashmob-guided',
      promptWeight: 'guided',
      sliceCount: 1,
      success: true,
      score: 100,
      checksPassed: 6,
      checksTotal: 6,
      vvu: 1.5,
      retries: 0,
      wallClockMs: 54000,
      inputTokens: 32000,
      outputTokens: 3600,
      costUsd: 0.24,
    },
    { env }
  );

  const summary = summarizeModelPerformance({ env });
  assert.equal(summary.totalRuns, 2);
  assert.equal(summary.modelsTracked, 1);
  assert.equal(summary.byModel[0].modelId, 'claude-opus-4-6');
  assert.equal(summary.byModel[0].modelVersion, '4.6');
  assert.equal(summary.recommendations.length, 1);
  assert.equal(summary.recommendations[0].winner, 'single-freehand');

  // CLI models recommend --apply persists suggested patch into model-profiles.json
  const recRes = runCli(['models', 'recommend', '--apply', '--json'], { env });
  assert.equal(recRes.ok, true);
  const recJson = JSON.parse(recRes.stdout);
  assert.equal(recJson.applied.length, 1);
  assert.equal(recJson.applied[0].modelId, 'claude-opus-4-6');
  assert.equal(recJson.applied[0].patch.promptWeight, 'lean');

  // CLI plan --model --prompt-weight attaches modelProfile without breaking base plan
  const reqJson = JSON.stringify({
    name: 'lean-check',
    host: 'claude',
    slices: [{ id: 'core', summary: 'Fix core concurrency', doneWhen: 'npm test exits 0', owns: ['src/core.js'], writes: true, lane: 'implement' }],
  });
  const planRes = runCli(['plan', '--json', '--model', 'claude-opus-4-6', '--prompt-weight', 'lean'], {
    env,
    readStdin: () => reqJson,
  });
  assert.equal(planRes.ok, true);
  const planObj = JSON.parse(planRes.stdout);
  assert.equal(planObj.modelProfile.profile.promptWeight, 'lean');
  assert.equal(planObj.modelProfile.recommendedTopology, 'single-freehand');
});

test('buildE2ePrompt defaults to standard mode and enables full-auto pushback resolution only when opted in', () => {
  const scenario = {
    id: '02-customer-feature-safely',
    promptPath: path.join(__dirname, '..', 'examples', 'scenarios', '02-customer-feature-safely', 'PROMPT.md'),
    meta: { slug: 'customer-feature-safely' },
  };
  const leanSingle = buildE2ePrompt(scenario, 'claude', '/tmp/ws', { promptWeight: 'lean', topology: 'single-freehand' });
  const leanMob = buildE2ePrompt(scenario, 'claude', '/tmp/ws', { promptWeight: 'lean', topology: 'flashmob-lean' });
  const guidedMob = buildE2ePrompt(scenario, 'claude', '/tmp/ws', { promptWeight: 'guided', topology: 'flashmob-guided' });

  assert.match(leanSingle, /Single Frontier Agent/);
  assert.ok(!leanSingle.includes('CRITICAL E2E ISOLATION'));
  assert.ok(!/Full-Auto Pushback Resolution/i.test(leanSingle));
  assert.match(leanMob, /CrewFlashMob Lean/);
  assert.ok(!/Full-Auto Pushback Resolution/i.test(leanMob), 'flashmob-lean must not enable full-auto by default');
  assert.match(guidedMob, /CRITICAL E2E ISOLATION & COMPLETION RULES/);
  assert.ok(!/FULL-AUTO PUSHBACK RESOLUTION/i.test(guidedMob), 'flashmob-guided must not enable full-auto by default');
  assert.ok(leanSingle.length < guidedMob.length);
  assert.ok(leanMob.length < guidedMob.length);

  // Explicit opt-in enables Full-Auto Pushback Resolution (e.g. for crew-bench benchmark runs)
  const leanMobAuto = buildE2ePrompt(scenario, 'claude', '/tmp/ws', {
    promptWeight: 'lean',
    topology: 'flashmob-lean',
    fullAuto: true,
  });
  const guidedMobAuto = buildE2ePrompt(scenario, 'claude', '/tmp/ws', {
    promptWeight: 'guided',
    topology: 'flashmob-guided',
    fullAuto: true,
  });
  assert.match(leanMobAuto, /Full-Auto Pushback Resolution/i);
  assert.match(guidedMobAuto, /FULL-AUTO PUSHBACK RESOLUTION/i);
});

test('crew-flashmob models record accepts external crew-bench runs via CLI flags and stdin JSON', (t) => {
  const tmpHome = makeTempDir('cfm-mp-bridge-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };

  const flagRes = runCli(
    [
      'models', 'record',
      '--model', 'claude-fable-5-2',
      '--harness', 'claude',
      '--task-type', 'multi-slice-feature',
      '--topology', 'single-freehand',
      '--prompt-weight', 'lean',
      '--slices', '4',
      '--score', '96.43',
      '--checks-passed', '27',
      '--checks-total', '28',
      '--wall-clock-ms', '318000',
      '--input-tokens', '80000',
      '--output-tokens', '12000',
      '--cost-usd', '0.65',
      '--json',
    ],
    { env }
  );
  assert.equal(flagRes.ok, true);
  const flagJson = JSON.parse(flagRes.stdout);
  assert.equal(flagJson.run.modelId, 'claude-fable-5-2');
  assert.equal(flagJson.run.topology, 'single-freehand');

  const stdinPayload = JSON.stringify({
    modelId: 'claude-fable-5-2',
    harness: 'claude',
    taskType: 'multi-slice-feature',
    topology: 'flashmob-lean',
    promptWeight: 'lean',
    sliceCount: 4,
    success: true,
    score: 100,
    checksPassed: 28,
    checksTotal: 28,
    rejections: 2,
    wallClockMs: 390000,
    inputTokens: 120000,
    outputTokens: 18000,
    costUsd: 1.12,
    notes: 'source=crew-bench, pushbacks=2',
  });
  const stdinRes = runCli(['models', 'record', '--json'], { env, readStdin: () => stdinPayload });
  assert.equal(stdinRes.ok, true);
  const stdinJson = JSON.parse(stdinRes.stdout);
  assert.equal(stdinJson.run.topology, 'flashmob-lean');
  assert.equal(stdinJson.run.rejections, 2);

  const statsRes = runCli(['models', 'stats', '--json'], { env });
  assert.equal(statsRes.ok, true);
  const statsJson = JSON.parse(statsRes.stdout);
  assert.equal(statsJson.totalRuns, 2);
});

test('Issue 1: model_version & model_family normalization prevents duplicate byModel buckets', (t) => {
  assert.equal(normalizeModelVersion('claude-fable-5-2', 'claude-fable-5-2'), '5.2');
  assert.equal(normalizeModelVersion('claude-sonnet-4-6', 'claude-sonnet-4-6'), '4.6');
  assert.equal(normalizeModelVersion('v5.2', 'claude-fable-5-2'), '5.2');
  assert.equal(normalizeModelVersion('5.2', 'claude-fable-5-2'), '5.2');
  assert.equal(normalizeModelVersion('default', 'claude-fable-5-2'), '5.2');
  assert.equal(normalizeModelVersion('4.6-20260514', 'claude-sonnet-4-6'), '4.6-20260514');

  const tmpHome = makeTempDir('cfm-mp-norm-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };

  // Record same model with full modelId passed as modelVersion vs clean version
  recordModelRun({
    modelId: 'claude-fable-5-2',
    modelVersion: 'claude-fable-5-2',
    harness: 'claude',
    taskType: 'single-slice-bugfix',
    topology: 'single-freehand',
    success: true,
    score: 100,
    wallClockMs: 40000,
    inputTokens: 10000,
    outputTokens: 2000,
    costUsd: 0.90,
  }, { env });

  recordModelRun({
    modelId: 'claude-fable-5-2',
    modelVersion: '5.2',
    harness: 'claude',
    taskType: 'single-slice-bugfix',
    topology: 'single-freehand',
    success: true,
    score: 90,
    wallClockMs: 50000,
    inputTokens: 12000,
    outputTokens: 3000,
    costUsd: 1.10,
  }, { env });

  recordModelRun({
    modelId: 'claude-fable-5-2',
    modelVersion: '5.2-hotfix',
    harness: 'claude',
    taskType: 'single-slice-bugfix',
    topology: 'single-freehand',
    success: true,
    score: 95,
    wallClockMs: 45000,
    inputTokens: 11000,
    outputTokens: 2500,
    costUsd: 1.00,
  }, { env });

  // Default groupByVersion=false merges all claude-fable-5-2 runs into one byModel row with versions breakdown
  const grouped = summarizeModelPerformance({ env });
  assert.equal(grouped.modelsTracked, 1);
  assert.equal(grouped.byModel[0].modelId, 'claude-fable-5-2');
  assert.equal(grouped.byModel[0].modelFamily, 'claude-fable');
  assert.equal(grouped.byModel[0].modelVersion, '5.2');
  assert.deepEqual(grouped.byModel[0].versions, ['5.2', '5.2-hotfix']);
  assert.equal(grouped.byModel[0].runs, 3);

  // Explicit groupByVersion=true splits only distinct normalized versions (never @claude-fable-5-2)
  const split = summarizeModelPerformance({ env, groupByVersion: true });
  assert.equal(split.modelsTracked, 2);
  assert.deepEqual(split.byModel.map((m) => m.modelVersion).sort(), ['5.2', '5.2-hotfix']);
});

test('Issue 2: unpriced and zero-token runs do not pollute avgCostUsd or avgTokens', (t) => {
  const tmpHome = makeTempDir('cfm-mp-pricing-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };

  // Two priced runs ($1.00 and $2.00) + three unpriced zero-token timeout runs
  recordModelRun({
    modelId: 'claude-fable-5-2',
    harness: 'claude',
    taskType: 'single-slice-bugfix',
    topology: 'single-freehand',
    success: true,
    score: 100,
    wallClockMs: 60000,
    inputTokens: 10000,
    outputTokens: 2000,
    costUsd: 1.00,
  }, { env });
  recordModelRun({
    modelId: 'claude-fable-5-2',
    harness: 'claude',
    taskType: 'single-slice-bugfix',
    topology: 'single-freehand',
    success: true,
    score: 100,
    wallClockMs: 80000,
    inputTokens: 20000,
    outputTokens: 4000,
    costUsd: 2.00,
  }, { env });
  for (let i = 0; i < 3; i += 1) {
    recordModelRun({
      modelId: 'claude-fable-5-2',
      harness: 'claude',
      taskType: 'single-slice-bugfix',
      topology: 'flashmob-lean',
      success: false,
      score: 100,
      vvu: 1.5,
      wallClockMs: 240000,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      notes: 'turns=0, exit=143, TIMEOUT',
    }, { env });
  }
  // Uninstrumented fallback model with 0 priced runs
  recordModelRun({
    modelId: 'antigravity-default',
    harness: 'antigravity',
    taskType: 'single-slice-bugfix',
    topology: 'single-freehand',
    success: false,
    score: 100,
    wallClockMs: 360000,
    inputTokens: 0,
    outputTokens: 0,
    costUsd: 0,
    notes: 'exit=1, TIMEOUT',
  }, { env });
  // Local model with real metered tokens and legitimate $0.00 cost
  recordModelRun({
    modelId: 'ollama/qwen2.5-coder:14b',
    harness: 'opencode',
    taskType: 'single-slice-bugfix',
    topology: 'single-freehand',
    success: true,
    score: 90,
    wallClockMs: 50000,
    inputTokens: 8000,
    outputTokens: 1500,
    costUsd: 0,
  }, { env });

  const summary = summarizeModelPerformance({ env });
  const fable = summary.byModel.find((m) => m.modelId === 'claude-fable-5-2');
  assert.equal(fable.runs, 5);
  assert.equal(fable.pricedRuns, 2);
  assert.equal(fable.unpricedRuns, 3);
  assert.equal(fable.avgCostUsd, 1.5);
  assert.equal(fable.totalCostUsd, 3);
  assert.equal(fable.tokenMeteredRuns, 2);
  assert.equal(fable.avgTokens, 18000);

  const agy = summary.byModel.find((m) => m.modelId === 'antigravity-default');
  assert.equal(agy.pricedRuns, 0);
  assert.equal(agy.unpricedRuns, 1);
  assert.equal(agy.avgCostUsd, null);
  assert.equal(agy.avgTokens, null);
  assert.equal(agy.modelFallback, true);

  const local = summary.byModel.find((m) => m.modelId === 'ollama/qwen2.5-coder:14b');
  assert.equal(local.pricedRuns, 1);
  assert.equal(local.unpricedRuns, 0);
  assert.equal(local.avgCostUsd, 0);
  assert.equal(local.avgTokens, 9500);
});

test('Issue 3: structured outcome, honest VVU on timeout/failed runs, and recommendation winner guards', () => {
  const timedOutRun = normalizeModelRunInput({
    modelId: 'claude-fable-5-2',
    harness: 'claude',
    taskType: 'single-slice-bugfix',
    topology: 'flashmob-guided',
    success: false,
    firstPass: true,
    score: 100,
    checksPassed: 14,
    checksTotal: 14,
    vvu: 1.5,
    retries: 1,
    notes: 'promptBytes=3324, turns=0, exit=143, TIMEOUT, boardPassed=false',
  });
  assert.equal(timedOutRun.outcome, 'timeout');
  assert.equal(timedOutRun.timedOut, true);
  assert.equal(timedOutRun.success, false);
  assert.equal(timedOutRun.firstPass, false);
  assert.equal(timedOutRun.vvu, 0);
  assert.match(timedOutRun.failureReason, /timeout/i);

  const errRun = normalizeModelRunInput({
    modelId: 'gpt-5-codex',
    harness: 'codex',
    taskType: 'single-slice-bugfix',
    topology: 'flashmob-guided',
    success: false,
    score: 25,
    checksPassed: 1,
    checksTotal: 4,
    vvu: 1.0,
    notes: 'promptBytes=2196, turns=0, exit=1',
  });
  assert.equal(errRun.outcome, 'error');
  assert.equal(errRun.timedOut, false);
  assert.equal(errRun.vvu, 0);
  assert.match(errRun.failureReason, /harness_error/i);

  // Guard: 0%-pass timeout cell with score=100% must NEVER be recommended as a winner
  const recsBothZeroPass = deriveTuningRecommendations([
    {
      modelId: 'antigravity-default',
      taskType: 'single-slice-bugfix',
      topology: 'single-freehand',
      promptWeight: 'lean',
      runs: 2,
      successRate: 0,
      timeoutRate: 100,
      avgScore: 100,
      avgRetries: 1,
      avgWallClockMs: 360000,
      avgCostUsd: null,
    },
    {
      modelId: 'antigravity-default',
      taskType: 'single-slice-bugfix',
      topology: 'flashmob-lean',
      promptWeight: 'lean',
      runs: 2,
      successRate: 0,
      timeoutRate: 100,
      avgScore: 100,
      avgRetries: 1,
      avgWallClockMs: 360500,
      avgCostUsd: null,
    },
  ]);
  assert.ok(recsBothZeroPass.every((r) => r.winner === 'tuning-needed'), '0%-pass cells must never win');

  // Guard: passing cell (score 85%, pass 100%) beats 0%-pass timeout cell (score 100%, pass 0%)
  const recsPassVsTimeout = deriveTuningRecommendations([
    {
      modelId: 'claude-fable-5-2',
      taskType: 'single-slice-bugfix',
      topology: 'single-freehand',
      promptWeight: 'lean',
      runs: 2,
      successRate: 100,
      timeoutRate: 0,
      avgScore: 85,
      avgRetries: 0,
      avgWallClockMs: 90000,
      avgCostUsd: 0.9,
    },
    {
      modelId: 'claude-fable-5-2',
      taskType: 'single-slice-bugfix',
      topology: 'flashmob-guided',
      promptWeight: 'guided',
      runs: 2,
      successRate: 0,
      timeoutRate: 100,
      avgScore: 100,
      avgRetries: 1,
      avgWallClockMs: 360000,
      avgCostUsd: null,
    },
  ]);
  const h2h = recsPassVsTimeout.find((r) => r.winner !== 'tuning-needed');
  assert.ok(h2h);
  assert.equal(h2h.winner, 'single-freehand');
  assert.equal(h2h.loser, 'flashmob-guided');
});

test('Issue 4: richer task_type inference and taskLabel/benchmarkId/personaId/lane dimensions', (t) => {
  assert.equal(inferTaskType({ rawTaskType: 'custom', taskLabel: 'tier1-01-bugfix', sliceCount: 1 }), 'single-slice-bugfix');
  assert.equal(inferTaskType({ rawTaskType: 'custom', taskLabel: 'tier1-01-bugfix', sliceCount: 2 }), 'single-slice-bugfix');
  assert.equal(inferTaskType({ rawTaskType: 'custom', taskLabel: 'tier2-01-checkout-trap', sliceCount: 1 }), 'single-slice-feature');
  assert.equal(inferTaskType({ rawTaskType: 'custom', taskLabel: 'tier2-01-checkout-trap', sliceCount: 4 }), 'single-slice-feature');
  assert.equal(inferTaskType({ rawTaskType: 'custom', taskLabel: 'tier3-01-double-charge-race', sliceCount: 3 }), 'single-slice-bugfix');
  assert.equal(inferTaskType({ rawTaskType: 'custom', taskLabel: 'auth-rbac-security-audit', sliceCount: 2 }), 'security-audit');
  assert.equal(inferTaskType({ rawTaskType: 'custom', taskLabel: 'settings-a11y-polish', sliceCount: 1 }), 'ux-polish');
  assert.equal(inferTaskType({ rawTaskType: 'custom', taskLabel: 'cleanup-legacy-router', sliceCount: 2 }), 'refactor');
  assert.equal(inferTaskType({ rawTaskType: 'custom', taskLabel: 'rfc-caching-investigation', sliceCount: 1 }), 'research');
  assert.equal(inferTaskType({ rawTaskType: 'custom', taskLabel: '', sliceCount: 1 }), 'custom');

  const tmpHome = makeTempDir('cfm-mp-dims-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };

  const rec = recordModelRun({
    modelId: 'claude-sonnet-4-6',
    harness: 'claude',
    taskType: 'custom',
    topology: 'flashmob-guided',
    promptWeight: 'guided',
    sliceCount: 3,
    success: true,
    score: 100,
    vvu: 3,
    wallClockMs: 149000,
    inputTokens: 13,
    outputTokens: 10242,
    cachedTokens: 603053,
    costUsd: 0.5699,
    notes: 'source=crew-bench runId=rainmaker-gated-ab-postfix taskId=tier3-01-double-charge-race arm=crew-rainmaker-gated mode=gated',
  }, { env });
  assert.equal(rec.run.taskType, 'single-slice-bugfix');
  assert.equal(rec.run.taskLabel, 'tier3-01-double-charge-race');
  assert.equal(rec.run.benchmarkId, 'rainmaker-gated-ab-postfix');
  assert.equal(rec.run.personaId, 'rainmaker');

  // Explicit CLI flags for persona, lane, task-label
  const cliRec = runCli([
    'models', 'record',
    '--model', 'claude-sonnet-4-6',
    '--harness', 'claude',
    '--task-label', 'oauth-csrf-hardening',
    '--persona', 'tinfoil',
    '--lane', 'security',
    '--topology', 'flashmob-audit',
    '--score', '100',
    '--cost-usd', '0.45',
    '--input-tokens', '5000',
    '--output-tokens', '1200',
    '--json',
  ], { env });
  assert.equal(cliRec.ok, true);
  const cliData = JSON.parse(cliRec.stdout).run;
  assert.equal(cliData.taskType, 'security-audit');
  assert.equal(cliData.personaId, 'tinfoil');
  assert.equal(cliData.lane, 'security');

  const summary = summarizeModelPerformance({ env });
  assert.equal(summary.byPersona.length, 2);
  assert.deepEqual(summary.byPersona.map((p) => p.personaId).sort(), ['rainmaker', 'tinfoil']);
  assert.equal(summary.byTaskType.length, 2);

  const filtered = listModelRuns({ env, persona: 'tinfoil' });
  assert.equal(filtered.runs.length, 1);
  assert.equal(filtered.runs[0].taskLabel, 'oauth-csrf-hardening');
});

test('Issue 5: models export writes full untruncated JSON/NDJSON atomically, respects symlinks, and stats supports pagination', (t) => {
  const tmpHome = makeTempDir('cfm-mp-export-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };

  const taskTypes = ['single-slice-bugfix', 'single-slice-feature', 'multi-slice-feature', 'security-audit', 'refactor'];
  const topologies = ['single-freehand', 'flashmob-lean', 'flashmob-guided'];
  const models = ['claude-fable-5-2', 'claude-sonnet-4-6', 'gpt-5-codex', 'gemini-4-neon-high'];
  for (const m of models) {
    for (const tt of taskTypes) {
      for (const topo of topologies) {
        recordModelRun({
          modelId: m,
          harness: m.startsWith('claude') ? 'claude' : m.startsWith('gpt') ? 'codex' : 'antigravity',
          taskType: tt,
          topology: topo,
          promptWeight: topo === 'flashmob-guided' ? 'guided' : 'lean',
          success: true,
          score: topo === 'single-freehand' ? 98 : 92,
          vvu: 1.5,
          wallClockMs: topo === 'single-freehand' ? 40000 : 120000,
          inputTokens: 15000,
          outputTokens: 3000,
          costUsd: 0.42,
        }, { env });
      }
    }
  }

  // Default models stats stays strictly <= 8192 bytes and still includes byTaskType winners & exportHint
  const statsRes = runCli(['models', 'stats', '--json'], { env });
  assert.equal(statsRes.ok, true);
  assert.ok(Buffer.byteLength(statsRes.stdout, 'utf8') <= MAX_MODEL_OUTPUT_BYTES);
  const stats = JSON.parse(statsRes.stdout);
  assert.equal(stats.totalRuns, 60);
  assert.equal(stats.matrixTotal, 60);
  assert.equal(stats.truncated, true);
  assert.ok(stats.exportHint && stats.exportHint.includes('models export'));
  assert.equal(stats.byTaskType.length, 5);
  assert.ok(stats.byTaskType.every((bt) => bt.bestModel !== null));

  // Pagination via --limit and --offset
  const pageRes = runCli(['models', 'stats', '--limit', '5', '--offset', '10', '--json'], { env });
  assert.equal(pageRes.ok, true);
  const page = JSON.parse(pageRes.stdout);
  assert.equal(page.matrixTotal, 60);
  assert.equal(page.matrixOffset, 10);
  assert.ok(page.matrix.length <= 5);

  // Full atomic JSON export via CLI
  const exportJsonPath = path.join(tmpHome, 'model-efficacy.json');
  const expJsonRes = runCli(['models', 'export', '--out', exportJsonPath, '--json'], { env });
  assert.equal(expJsonRes.ok, true);
  const receipt = JSON.parse(expJsonRes.stdout);
  assert.equal(receipt.ok, true);
  assert.equal(receipt.format, 'json');
  assert.equal(receipt.runCount, 60);
  assert.equal(receipt.matrixRows, 60);
  const exported = JSON.parse(fs.readFileSync(exportJsonPath, 'utf8'));
  assert.equal(exported.runs.length, 60);
  assert.equal(exported.matrix.length, 60);
  assert.equal(exported.byTaskType.length, 5);
  assert.equal(exported.byModel.length, 4);

  // Full atomic NDJSON export via CLI
  const exportNdjsonPath = path.join(tmpHome, 'model-efficacy.ndjson');
  const expNdjsonRes = runCli(['models', 'export', '--out', exportNdjsonPath, '--format', 'ndjson', '--json'], { env });
  assert.equal(expNdjsonRes.ok, true);
  const ndLines = fs.readFileSync(exportNdjsonPath, 'utf8').trim().split('\n');
  assert.equal(ndLines.length, 60);
  assert.equal(JSON.parse(ndLines[0]).modelId !== undefined, true);

  // Symlinked export destination must fail closed
  if (process.platform !== 'win32') {
    const evilTarget = path.join(tmpHome, 'outside-export.json');
    fs.writeFileSync(evilTarget, '{}\n');
    const symOut = path.join(tmpHome, 'symlink-export.json');
    fs.symlinkSync(evilTarget, symOut);
    assert.throws(() => exportModelPerformance({ env, outPath: symOut }), /symlink/i);
  }
});

test('Issue 6: resolves concrete model IDs from harness env/notes and flags unresolved fallbacks', (t) => {
  assert.equal(isFallbackModelId('antigravity-default'), true);
  assert.equal(isFallbackModelId('unknown-default'), true);
  assert.equal(isFallbackModelId('gemini-4-neon-high'), false);

  const fromEnv = resolveModelFromEnv('antigravity', { ANTIGRAVITY_MODEL: 'gemini-4-neon-high' });
  assert.equal(fromEnv.model, 'gemini-4-neon-high');
  assert.equal(fromEnv.source, 'env:ANTIGRAVITY_MODEL');

  const resolvedId = parseModelIdentity('antigravity-default', 'antigravity', {
    env: { AGY_MODEL: 'gemini-4-antigravity' },
  });
  assert.equal(resolvedId.modelId, 'gemini-4-antigravity');
  assert.equal(resolvedId.modelFamily, 'gemini-4');
  assert.equal(resolvedId.modelVersion, '4');
  assert.equal(resolvedId.modelFallback, false);
  assert.equal(resolvedId.modelResolutionSource, 'env:AGY_MODEL');

  const fromNotes = parseModelIdentity('', 'antigravity', {
    notes: 'source=crew-bench model=gemini-4-neon-high',
  });
  assert.equal(fromNotes.modelId, 'gemini-4-neon-high');
  assert.equal(fromNotes.modelFallback, false);
  assert.equal(fromNotes.modelResolutionSource, 'notes');

  const unresolved = parseModelIdentity('', 'antigravity', { env: {} });
  assert.equal(unresolved.modelId, 'antigravity-default');
  assert.equal(unresolved.modelFallback, true);
  assert.equal(unresolved.modelResolutionSource, 'fallback');

  // buildChildEnv propagates CREW_MODEL when model is supplied
  const childEnv = buildChildEnv({}, null, 'antigravity', 'gemini-4-neon-high');
  assert.equal(childEnv.CREW_HARNESS, 'antigravity');
  assert.equal(childEnv.CREW_MODEL, 'gemini-4-neon-high');

  // CLI models record --harness antigravity picks up ANTIGRAVITY_MODEL from env
  const tmpHome = makeTempDir('cfm-mp-env-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir, ANTIGRAVITY_MODEL: 'gemini-4-neon-high' };
  const recRes = runCli([
    'models', 'record',
    '--harness', 'antigravity',
    '--task-type', 'single-slice-bugfix',
    '--score', '100',
    '--json',
  ], { env });
  assert.equal(recRes.ok, true);
  const recRun = JSON.parse(recRes.stdout).run;
  assert.equal(recRun.modelId, 'gemini-4-neon-high');
  assert.equal(recRun.modelFamily, 'gemini-4');
  assert.equal(recRun.modelFallback, false);
});

test('Backward-compatible SQLite migration upgrades legacy 26-column model_runs table safely and idempotently', (t) => {
  let sqlite = null;
  try {
    sqlite = require('node:sqlite');
  } catch {
    t.skip('node:sqlite unavailable');
    return;
  }
  const tmpHome = makeTempDir('cfm-mp-migrate-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  const telDir = path.join(cfgDir, 'telemetry');
  fs.mkdirSync(telDir, { recursive: true });
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const sqlitePath = path.join(telDir, 'crew-hq.sqlite');
  const db = new sqlite.DatabaseSync(sqlitePath);
  // Seed exact legacy 26-column schema with all 6 live data defects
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
      notes TEXT NOT NULL
    );
  `);
  const ins = db.prepare(`
    INSERT INTO model_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  // 1. Legacy fable row with stale model_family='claude'
  ins.run('mr-1', '2026-12-08T08:39:59Z', 'claude-fable-5-2', 'claude', '5.2', 'anthropic', 'frontier', 'claude', 'single-slice-bugfix', 'single-freehand', 'lean', 1, 1, 1, 100, 4, 4, 1.5, 0, 0, 70741, 32895, 8289, 123037, 0.8824, 'turns=4, exit=0');
  // 2. Legacy fable row with model_version='claude-fable-5-2' and task_type='custom'
  ins.run('mr-2', '2026-12-09T10:07:18Z', 'claude-fable-5-2', 'claude-fable', 'claude-fable-5-2', 'anthropic', 'frontier', 'claude', 'custom', 'single-freehand', 'lean', 1, 1, 1, 100, 9, 9, 3.0, 0, 0, 42763, 6, 5112, 73412, 0.3481, 'source=crew-bench runId=r1 taskId=tier1-01-bugfix arm=crew-rainmaker-gated');
  // 3. Legacy fable TIMEOUT row with bogus vvu=1.5 and $0 cost
  ins.run('mr-3', '2026-12-08T08:48:00Z', 'claude-fable-5-2', 'claude-fable', '5.2', 'anthropic', 'frontier', 'claude', 'single-slice-bugfix', 'flashmob-guided', 'guided', 1, 0, 0, 100, 4, 4, 1.5, 1, 0, 240229, 0, 0, 0, 0, 'turns=0, exit=143, TIMEOUT');
  // 4. Legacy antigravity-default TIMEOUT row with bogus vvu=1.5 and $0 cost
  ins.run('mr-4', '2026-12-08T22:53:53Z', 'antigravity-default', 'gemini-4', 'default', 'google', 'frontier', 'antigravity', 'single-slice-bugfix', 'single-freehand', 'lean', 1, 0, 0, 100, 14, 14, 1.5, 1, 0, 360075, 0, 0, 0, 0, 'turns=0, exit=1, TIMEOUT');
  db.close();

  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir, ANTIGRAVITY_MODEL: 'gemini-4-neon-high' };
  // Migration must NOT overwrite historical antigravity-default with current shell env
  const summary = summarizeModelPerformance({ env });
  assert.equal(summary.totalRuns, 4);
  assert.equal(summary.modelsTracked, 2);

  const fable = summary.byModel.find((m) => m.modelId === 'claude-fable-5-2');
  assert.equal(fable.runs, 3);
  assert.equal(fable.modelFamily, 'claude-fable');
  assert.equal(fable.modelVersion, '5.2');
  assert.equal(fable.pricedRuns, 2);
  assert.equal(fable.unpricedRuns, 1);
  assert.equal(fable.avgCostUsd, 0.6153);
  assert.equal(fable.timeoutRuns, 1);
  assert.equal(fable.totalVvu, 4.5);

  const agy = summary.byModel.find((m) => m.modelId === 'antigravity-default');
  assert.equal(agy.runs, 1);
  assert.equal(agy.modelFallback, true);
  assert.equal(agy.avgCostUsd, null);
  assert.equal(agy.totalVvu, 0);
  assert.equal(agy.timeoutRuns, 1);

  assert.equal(summary.byPersona.length, 1);
  assert.equal(summary.byPersona[0].personaId, 'rainmaker');
  assert.equal(summary.byTaskType.length, 1);
  assert.equal(summary.byTaskType[0].taskType, 'single-slice-bugfix');

  // Verify columns persisted cleanly in SQLite and second open is idempotent
  const dbAfter = new sqlite.DatabaseSync(sqlitePath, { open: true, readOnly: true });
  const cols = new Set(dbAfter.prepare('PRAGMA table_info(model_runs)').all().map((c) => c.name));
  for (const col of ['pricing_known', 'tokens_known', 'outcome', 'timed_out', 'failure_reason', 'task_label', 'benchmark_id', 'persona_id', 'lane', 'model_fallback', 'work_domain']) {
    assert.ok(cols.has(col), `expected migrated column ${col}`);
  }
  const mr1 = dbAfter.prepare('SELECT * FROM model_runs WHERE run_id = ?').get('mr-1');
  assert.equal(mr1.work_domain, 'software-dev');
  const mr2 = dbAfter.prepare('SELECT * FROM model_runs WHERE run_id = ?').get('mr-2');
  assert.equal(mr2.work_domain, 'architecture');
  const mr3 = dbAfter.prepare('SELECT * FROM model_runs WHERE run_id = ?').get('mr-3');
  assert.equal(mr3.outcome, 'timeout');
  assert.equal(mr3.timed_out, 1);
  assert.equal(mr3.vvu, 0);
  assert.equal(mr3.pricing_known, 0);
  assert.equal(mr3.work_domain, 'software-dev');
  dbAfter.close();

  // Second read is idempotent and readOnly mode also succeeds
  const roRuns = listModelRuns({ env, readOnly: true });
  assert.equal(roRuns.runs.length, 4);
});

test('work_domain infers all 7 human Work Domains, accepts open-string custom domains, aggregates byWorkDomain, and backfills on migration', (t) => {
  assert.deepEqual(VALID_WORK_DOMAINS, [
    'software-dev',
    'ui-ux',
    'security',
    'architecture',
    'marketing',
    'research',
    'ops-docs',
  ]);

  // Persona -> Work Domain inference
  assert.equal(inferWorkDomain({ personaId: 'hipster' }), 'ui-ux');
  assert.equal(inferWorkDomain({ personaId: 'neckbeard' }), 'software-dev');
  assert.equal(inferWorkDomain({ personaId: 'tinfoil' }), 'security');
  assert.equal(inferWorkDomain({ personaId: 'edgelord' }), 'security');
  assert.equal(inferWorkDomain({ personaId: 'cipherpunk' }), 'security');
  assert.equal(inferWorkDomain({ personaId: 'propellerhead' }), 'architecture');
  assert.equal(inferWorkDomain({ personaId: 'rainmaker' }), 'architecture');
  assert.equal(inferWorkDomain({ personaId: 'headhoncho' }), 'architecture');
  assert.equal(inferWorkDomain({ personaId: 'cloutchaser' }), 'marketing');
  assert.equal(inferWorkDomain({ personaId: 'storyteller' }), 'marketing');
  assert.equal(inferWorkDomain({ personaId: 'dealmaker' }), 'marketing');
  assert.equal(inferWorkDomain({ personaId: 'userchamp' }), 'research');
  assert.equal(inferWorkDomain({ personaId: 'pacemaker' }), 'ops-docs');

  // Lane & taskType fallback inference
  assert.equal(inferWorkDomain({ taskType: 'ux-polish' }), 'ui-ux');
  assert.equal(inferWorkDomain({ taskType: 'single-slice-bugfix' }), 'software-dev');
  assert.equal(inferWorkDomain({ taskType: 'multi-slice-feature' }), 'software-dev');
  assert.equal(inferWorkDomain({ taskType: 'refactor' }), 'software-dev');
  assert.equal(inferWorkDomain({ taskType: 'security-audit' }), 'security');
  assert.equal(inferWorkDomain({ taskType: 'research' }), 'research');
  assert.equal(inferWorkDomain({ lane: 'growth' }), 'marketing');
  assert.equal(inferWorkDomain({ lane: 'progress' }), 'ops-docs');

  // Open-string custom domain preservation & slug normalization
  assert.equal(normalizeWorkDomainSlug('Data Science_ML'), 'data-science-ml');
  assert.equal(inferWorkDomain({ rawWorkDomain: 'Data Science', personaId: 'neckbeard' }), 'data-science');
  assert.equal(inferWorkDomain({ rawWorkDomain: 'mobile-ios', taskType: 'single-slice-feature' }), 'mobile-ios');

  const tmpHome = makeTempDir('cfm-mp-domain-');
  const cfgDir = path.join(tmpHome, 'crew-cfg');
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const env = { ...process.env, HOME: tmpHome, CREW_CONFIG_DIR: cfgDir };

  // Record runs across inferred domains + custom open-string domain via API & CLI
  recordModelRun({
    modelId: 'claude-sonnet-4-6',
    harness: 'claude',
    personaId: 'hipster',
    taskType: 'ux-polish',
    topology: 'single-freehand',
    success: true,
    score: 98,
    wallClockMs: 32000,
    inputTokens: 10000,
    outputTokens: 2000,
    costUsd: 0.25,
  }, { env });

  recordModelRun({
    modelId: 'gemini-4-neon-high',
    harness: 'antigravity',
    personaId: 'tinfoil',
    taskType: 'security-audit',
    topology: 'flashmob-audit',
    success: true,
    score: 100,
    wallClockMs: 41000,
    inputTokens: 14000,
    outputTokens: 3000,
    costUsd: 0.30,
  }, { env });

  recordModelRun({
    modelId: 'claude-sonnet-4-6',
    harness: 'claude',
    personaId: 'cloutchaser',
    taskType: 'custom',
    topology: 'single-freehand',
    success: true,
    score: 94,
    wallClockMs: 28000,
    inputTokens: 8000,
    outputTokens: 1500,
    costUsd: 0.18,
  }, { env });

  const customCliRes = runCli([
    'models', 'record',
    '--model', 'gpt-5-codex',
    '--harness', 'codex',
    '--task-type', 'custom',
    '--work-domain', 'Data Engineering',
    '--score', '95',
    '--cost-usd', '0.55',
    '--input-tokens', '12000',
    '--output-tokens', '2500',
    '--json',
  ], { env });
  assert.equal(customCliRes.ok, true);
  assert.equal(JSON.parse(customCliRes.stdout).run.workDomain, 'data-engineering');

  // summarizeModelPerformance includes byWorkDomain
  const summary = summarizeModelPerformance({ env });
  assert.equal(summary.byWorkDomain.length, 4);
  const domains = new Map(summary.byWorkDomain.map((d) => [d.workDomain, d]));
  assert.equal(domains.get('ui-ux').bestModel, 'claude-sonnet-4-6');
  assert.equal(domains.get('security').bestModel, 'gemini-4-neon-high');
  assert.equal(domains.get('marketing').bestModel, 'claude-sonnet-4-6');
  assert.equal(domains.get('data-engineering').bestModel, 'gpt-5-codex');

  // Filter via CLI --work-domain
  const filteredRes = runCli(['models', 'stats', '--work-domain', 'security', '--json'], { env });
  assert.equal(filteredRes.ok, true);
  const filtered = JSON.parse(filteredRes.stdout);
  assert.equal(filtered.totalRuns, 1);
  assert.equal(filtered.byWorkDomain[0].workDomain, 'security');

  // models export includes full byWorkDomain with per-model breakdown
  const exportPath = path.join(tmpHome, 'domain-export.json');
  const expRes = runCli(['models', 'export', '--out', exportPath, '--json'], { env });
  assert.equal(expRes.ok, true);
  const exported = JSON.parse(fs.readFileSync(exportPath, 'utf8'));
  assert.equal(exported.byWorkDomain.length, 4);
  const secDomain = exported.byWorkDomain.find((d) => d.workDomain === 'security');
  assert.ok(Array.isArray(secDomain.byModel) && secDomain.byModel.length === 1);
  assert.equal(secDomain.byModel[0].modelId, 'gemini-4-neon-high');
  assert.equal(exported.runs.every((r) => typeof r.workDomain === 'string' && r.workDomain.length > 0), true);
});
