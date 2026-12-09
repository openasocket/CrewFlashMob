'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  parseModelIdentity,
  saveUserModelProfile,
  resetUserModelProfile,
  resolveEffectiveModelProfile,
  recordModelRun,
  summarizeModelPerformance,
} = require('../lib/model-profiles');
const { runCli } = require('../bin/crew-flashmob');
const { buildE2ePrompt } = require('../lib/agent-runner');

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
