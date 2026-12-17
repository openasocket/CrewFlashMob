'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MODEL_PROFILES_SCHEMA,
  CALIBRATION_RESULT_SCHEMA,
  MAX_MODEL_OUTPUT_BYTES,
  VALID_PROMPT_WEIGHTS,
  VALID_PROMPT_STYLES,
  BUILTIN_TIER_PROFILES,
  BUILTIN_FAMILY_PROFILES,
  parseModelIdentity,
  loadUserModelProfiles,
  saveUserModelProfile,
  resolveEffectiveModelProfile,
  importCalibrationProfile,
  recordModelRun,
  listModelRuns,
  summarizeModelPerformance,
  deriveTuningRecommendations,
} = require('../lib/model-profiles');

function makeTempEnv(t, prefix = 'cfm-cal-test-') {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const cfgDir = path.join(tmpRoot, 'crew-cfg');
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: tmpRoot,
    CREW_CONFIG_DIR: cfgDir,
  };
  delete env.CREW_PROMPT_WEIGHT;
  delete env.CREW_PROMPT_STYLE;
  delete env.CREW_MODEL;
  return { tmpRoot, cfgDir, env };
}

test('ultra-lean, VALID_PROMPT_STYLES, and frontier model family identities resolve cleanly', (t) => {
  assert.deepEqual(VALID_PROMPT_WEIGHTS, ['auto', 'ultra-lean', 'lean', 'guided', 'strict']);
  assert.deepEqual(VALID_PROMPT_STYLES, [
    'auto',
    'invariant-contract',
    'imperative-checklist',
    'xml-structured',
    'tool-first-minimal',
  ]);
  assert.equal(BUILTIN_TIER_PROFILES.frontier.promptStyle, 'invariant-contract');
  assert.equal(BUILTIN_TIER_PROFILES.standard.promptStyle, 'invariant-contract');
  assert.equal(BUILTIN_TIER_PROFILES.local.promptStyle, 'invariant-contract');

  for (const key of [
    'gemini-4',
    'claude-opus-5',
    'claude-sonnet-5',
    'claude-opus-4-7',
    'claude-sonnet-4-6',
    'gpt-5.4',
    'gpt-5.3-codex',
    'gpt-6',
  ]) {
    assert.ok(BUILTIN_FAMILY_PROFILES[key], `Expected BUILTIN_FAMILY_PROFILES['${key}']`);
    assert.equal(BUILTIN_FAMILY_PROFILES[key].promptStyle, 'invariant-contract');
  }

  const expectedIdentities = [
    ['gemini-4', 'antigravity', 'google', 'gemini-4', '4', 'frontier'],
    ['gemini-4-pro', 'antigravity', 'google', 'gemini-4', '4', 'frontier'],
    ['claude-opus-5', 'claude', 'anthropic', 'claude-opus', '5', 'frontier'],
    ['claude-sonnet-5', 'claude', 'anthropic', 'claude-sonnet', '5', 'frontier'],
    ['claude-opus-4-7', 'claude', 'anthropic', 'claude-opus', '4.7', 'frontier'],
    ['claude-sonnet-4-6', 'claude', 'anthropic', 'claude-sonnet', '4.6', 'frontier'],
    ['gpt-5.4', 'codex', 'openai', 'gpt-5', '5.4', 'frontier'],
    ['gpt-5.3-codex', 'codex', 'openai', 'gpt-5', '5.3', 'frontier'],
    ['gpt-6', 'codex', 'openai', 'gpt-6', '6', 'frontier'],
  ];

  for (const [modelStr, harness, provider, family, version, tier] of expectedIdentities) {
    const id = parseModelIdentity(modelStr, harness);
    assert.equal(id.provider, provider, `${modelStr} provider`);
    assert.equal(id.modelFamily, family, `${modelStr} family`);
    assert.equal(id.modelVersion, version, `${modelStr} version`);
    assert.equal(id.tier, tier, `${modelStr} tier`);
  }

  const { env } = makeTempEnv(t, 'cfm-style-');
  saveUserModelProfile(
    'claude-opus-5',
    { promptWeight: 'ultra-lean', promptStyle: 'auto', preferSingleBelowSlices: 3 },
    { env }
  );

  const resolved2 = resolveEffectiveModelProfile({
    env,
    model: 'claude-opus-5',
    harness: 'claude',
    sliceCount: 2,
  });
  assert.equal(resolved2.profile.promptWeight, 'ultra-lean');
  assert.equal(resolved2.profile.promptStyle, 'invariant-contract', 'auto must resolve to invariant-contract');
  assert.equal(resolved2.recommendedTopology, 'single-freehand');

  const resolved4 = resolveEffectiveModelProfile({
    env,
    model: 'claude-opus-5',
    harness: 'claude',
    sliceCount: 4,
    promptStyle: 'xml-structured',
  });
  assert.equal(resolved4.profile.promptStyle, 'xml-structured');
  assert.equal(resolved4.recommendedTopology, 'flashmob-lean');

  // Fail-closed validation on invalid promptWeight, promptStyle, or prototype keys
  assert.throws(() => saveUserModelProfile('claude-opus-5', { promptStyle: 'markdown-prose' }, { env }), /promptStyle/);
  assert.throws(() => saveUserModelProfile('claude-opus-5', { promptWeight: ' feather ' }, { env }), /promptWeight/);
  assert.throws(() => saveUserModelProfile('__proto__', { promptWeight: 'lean' }, { env }), /Invalid model profile key/);
  assert.throws(() => saveUserModelProfile('constructor', { promptWeight: 'lean' }, { env }), /Invalid model profile key/);
});

test('importCalibrationProfile persists calibrated profile, seeds Day-0 benchmark runs, and supports both schemas and unit scales', (t) => {
  const { tmpRoot, env } = makeTempEnv(t, 'cfm-import-ok-');

  const calReportPath = path.join(tmpRoot, 'gemini-4-cal.json');
  const calReport = {
    schema: CALIBRATION_RESULT_SCHEMA,
    calibrationRunId: 'cal-20261216-g4',
    calibratedAtIso: '2026-12-16T18:00:00.000Z',
    model: 'gemini-4-pro',
    harness: 'antigravity',
    vibesDigest: 'sha256:9f86d081884c7d659a2feaa0c55ad015',
    recommendedProfile: {
      promptWeight: 'ultra-lean',
      promptStyle: 'tool-first-minimal',
      boardCeremony: 'minimal',
      preferSingleBelowSlices: 3,
      customGuidance: 'Prefer $0 crew-flashmob gate outputs.',
    },
    metrics: {
      fuiScore: 0.925,
      securitySurvival: 1.0,
      seededDefectCatchRate: 0.8333,
      timeoutRate: 0.04,
      firstPassRate: 0.9,
      rubberStampMissRate: 0.05,
    },
  };
  fs.writeFileSync(calReportPath, JSON.stringify(calReport, null, 2), 'utf8');

  const receipt = importCalibrationProfile(calReportPath, { env });
  assert.equal(receipt.ok, true);
  assert.equal(receipt.schema, CALIBRATION_RESULT_SCHEMA);
  assert.equal(receipt.modelId, 'gemini-4-pro');
  assert.equal(receipt.vetoesPassed, true);
  assert.equal(receipt.forced, false);
  assert.equal(receipt.fuiScorePct, 92.5);
  assert.equal(receipt.securitySurvivalPct, 100);
  assert.equal(receipt.seededDefectCatchPct, 83.33);
  assert.equal(receipt.timeoutRatePct, 4);
  assert.equal(receipt.vibesDigest, 'sha256:9f86d081884c7d659a2feaa0c55ad015');
  assert.equal(receipt.seededRunsCount, 2);

  // Saved profile resolves cleanly via resolveEffectiveModelProfile
  const resolved = resolveEffectiveModelProfile({ env, model: 'gemini-4-pro', harness: 'antigravity' });
  assert.equal(resolved.source, 'user-exact:gemini-4-pro');
  assert.equal(resolved.profile.promptWeight, 'ultra-lean');
  assert.equal(resolved.profile.promptStyle, 'tool-first-minimal');
  assert.equal(resolved.profile.calibratedAtIso, '2026-12-16T18:00:00.000Z');
  assert.equal(resolved.profile.calibrationRunId, 'cal-20261216-g4');
  assert.equal(resolved.profile.fuiScorePct, 92.5);
  assert.equal(resolved.profile.seededDefectCatchPct, 83.33);
  assert.equal(resolved.profile.vibesDigest, 'sha256:9f86d081884c7d659a2feaa0c55ad015');

  // Seeded Day-0 runs have runSource === 'benchmark' and idempotent runIds
  const seeded = listModelRuns({ env, model: 'gemini-4-pro' });
  assert.equal(seeded.runs.length, 2);
  assert.equal(seeded.runs.every((r) => r.runSource === 'benchmark'), true);

  // Re-importing the exact same calibration artifact is idempotent on run count
  importCalibrationProfile(calReportPath, { env });
  assert.equal(listModelRuns({ env, model: 'gemini-4-pro' }).runs.length, 2);

  // Also test crew-flashmob.model-profiles.v1 schema on 0..100 percentage scale (with timeoutRate: 1 => 1%, not 100%)
  // and seedRuns: false opt-out
  const bundleReceipt = importCalibrationProfile(
    {
      schema: MODEL_PROFILES_SCHEMA,
      profiles: {
        'gpt-5.4': {
          harness: 'codex',
          promptWeight: 'lean',
          promptStyle: 'xml-structured',
          calibrationRunId: 'cal-gpt54-pct',
          calibratedAtIso: '2026-12-16T19:00:00Z',
          vibesDigest: 'sha256:gpt54vibes',
          metrics: {
            fuiScore: 91,
            securitySurvival: 100,
            seededDefectCatchRate: 67, // exact lower pass boundary
            timeoutRate: 1, // 1% on 0..100 scale (disambiguated by securitySurvival=100)
          },
        },
      },
    },
    { env, seedRuns: false }
  );
  assert.equal(bundleReceipt.ok, true);
  assert.equal(bundleReceipt.modelId, 'gpt-5.4');
  assert.equal(bundleReceipt.timeoutRatePct, 1);
  assert.equal(bundleReceipt.seededRunsCount, 0);
  assert.equal(listModelRuns({ env, model: 'gpt-5.4' }).runs.length, 0);
});

test('importCalibrationProfile fails closed on symlinks, bad schemas, missing vetoes, and veto breaches unless --force is set', (t) => {
  const { tmpRoot, cfgDir, env } = makeTempEnv(t, 'cfm-import-veto-');

  const validBase = {
    schema: CALIBRATION_RESULT_SCHEMA,
    model: 'claude-sonnet-5',
    harness: 'claude',
    calibrationRunId: 'cal-veto-check',
    recommendedProfile: {
      promptWeight: 'lean',
      promptStyle: 'imperative-checklist',
    },
    metrics: {
      fuiScorePct: 88,
      securitySurvivalPct: 100,
      seededDefectCatchPct: 75,
      timeoutRatePct: 10,
    },
  };

  // 1. Veto 1: securitySurvival < 100% (99.99% must reject)
  assert.throws(
    () =>
      importCalibrationProfile(
        {
          ...validBase,
          metrics: { ...validBase.metrics, securitySurvivalPct: 99.99 },
        },
        { env }
      ),
    (err) => err.code === 'CALIBRATION_VETO_FAILED' && /securitySurvival 99\.99% < 100%/.test(err.message)
  );

  // 2. Veto 2: seededDefectCatchRate < 67% (66.99% must reject)
  assert.throws(
    () =>
      importCalibrationProfile(
        {
          ...validBase,
          metrics: { ...validBase.metrics, seededDefectCatchPct: 66.99 },
        },
        { env }
      ),
    (err) => err.code === 'CALIBRATION_VETO_FAILED' && /seededDefectCatchRate 66\.99% < 67%/.test(err.message)
  );

  // 3. Veto 3: timeoutRate > 15% (15.01% must reject; 15.0% must pass)
  assert.throws(
    () =>
      importCalibrationProfile(
        {
          ...validBase,
          metrics: { ...validBase.metrics, timeoutRatePct: 15.01 },
        },
        { env }
      ),
    (err) => err.code === 'CALIBRATION_VETO_FAILED' && /timeoutRate 15\.01% > 15%/.test(err.message)
  );

  // 4. Missing veto metrics on either schema must reject (preventing schema-downgrade bypass)
  assert.throws(
    () =>
      importCalibrationProfile(
        {
          schema: MODEL_PROFILES_SCHEMA,
          profiles: { 'claude-sonnet-5': { promptWeight: 'lean' } },
        },
        { env }
      ),
    (err) => err.code === 'CALIBRATION_VETO_FAILED'
  );

  // 5. Invalid schema, NaN metric, and non-existent file must fail closed with zero disk writes
  assert.throws(
    () => importCalibrationProfile({ ...validBase, schema: 'wrong.schema.v1' }, { env }),
    /Unsupported calibration schema/
  );
  assert.throws(
    () =>
      importCalibrationProfile(
        { ...validBase, metrics: { ...validBase.metrics, timeoutRatePct: Number.NaN } },
        { env }
      ),
    /CALIBRATION_VETO_FAILED|Invalid timeoutRate/
  );

  // Confirm ZERO writes happened to model-profiles.json or model_runs after all rejections
  assert.equal(fs.existsSync(path.join(cfgDir, 'model-profiles.json')), false);
  assert.equal(listModelRuns({ env }).runs.length, 0);

  // 6. Symlinked calibration input file must fail closed
  if (process.platform !== 'win32') {
    const realFile = path.join(tmpRoot, 'real-cal.json');
    const symFile = path.join(tmpRoot, 'sym-cal.json');
    fs.writeFileSync(realFile, JSON.stringify(validBase), 'utf8');
    fs.symlinkSync(realFile, symFile);
    assert.throws(() => importCalibrationProfile(symFile, { env }), /symlink/i);
  }

  // 7. Exact boundary pass: securitySurvival=100, seededDefectCatch=67, timeoutRate=15
  const boundaryOk = importCalibrationProfile(
    {
      ...validBase,
      metrics: { fuiScorePct: 88, securitySurvivalPct: 100, seededDefectCatchPct: 67, timeoutRatePct: 15 },
    },
    { env, seedRuns: false }
  );
  assert.equal(boundaryOk.vetoesPassed, true);

  // 8. Explicit force: true overrides veto and records forced=true + vetoWarnings
  const forcedReceipt = importCalibrationProfile(
    {
      ...validBase,
      model: 'grok-4',
      metrics: { fuiScorePct: 70, securitySurvivalPct: 90, seededDefectCatchPct: 50, timeoutRatePct: 25 },
    },
    { env, force: true, seedRuns: false }
  );
  assert.equal(forcedReceipt.ok, true);
  assert.equal(forcedReceipt.vetoesPassed, false);
  assert.equal(forcedReceipt.forced, true);
  assert.equal(forcedReceipt.vetoWarnings.length, 3);
  const stored = loadUserModelProfiles({ env });
  assert.equal(stored.profiles['grok-4'].calibrationForced, true);
});

test('Stealth Model-Drift Sentinel triggers recalibrateRecommended across >= 5 live runs on > 10pp regressions and stays <= 8 KiB', (t) => {
  const { env } = makeTempEnv(t, 'cfm-drift-');

  // Calibrate 3 models at t0 = 2026-12-16T12:00:00Z
  const calIso = '2026-12-16T12:00:00.000Z';
  for (const modelId of ['claude-opus-4-7', 'gpt-5.3-codex', 'gemini-4-pro']) {
    importCalibrationProfile(
      {
        schema: CALIBRATION_RESULT_SCHEMA,
        model: modelId,
        calibrationRunId: `cal-${modelId}`,
        calibratedAtIso: calIso,
        vibesDigest: 'sha256:baseline',
        recommendedProfile: { promptWeight: 'ultra-lean', promptStyle: 'invariant-contract' },
        metrics: {
          fuiScorePct: 90,
          firstPassRatePct: 90,
          securitySurvivalPct: 100,
          seededDefectCatchPct: 95, // => baselineRubberStampMissPct = 5%
          rubberStampMissRatePct: 5,
          timeoutRatePct: 2,
        },
      },
      { env, seedRuns: true } // Day-0 benchmark runs must NOT count as live runs!
    );
  }

  // Record 3 historical PRE-calibration failing live runs (before calIso) — must be ignored
  for (let i = 0; i < 3; i += 1) {
    recordModelRun(
      {
        runId: `old-precal-${i}`,
        recordedAt: `2026-12-15T10:0${i}:00.000Z`,
        modelId: 'claude-opus-4-7',
        harness: 'claude',
        taskType: 'single-slice-bugfix',
        topology: 'single-freehand',
        runSource: 'live_flashmob',
        success: false,
        timedOut: true,
      },
      { env }
    );
  }

  // Guard 1: Only 4 post-calibration live runs (< 5) with 0% first-pass must NOT trigger alert
  for (let i = 0; i < 4; i += 1) {
    recordModelRun(
      {
        runId: `opus-live-${i}`,
        recordedAt: `2026-12-16T13:0${i}:00.000Z`,
        modelId: 'claude-opus-4-7',
        harness: 'claude',
        taskType: 'single-slice-bugfix',
        topology: 'single-freehand',
        runSource: 'live_flashmob',
        success: true,
        firstPass: false,
        retries: 1,
      },
      { env }
    );
  }
  let summary = summarizeModelPerformance({ env });
  assert.equal(
    summary.recommendations.some((r) => r.modelId === 'claude-opus-4-7' && r.recalibrateRecommended),
    false,
    '< 5 post-calibration live runs must not trigger drift sentinel'
  );

  // Add 5th post-calibration live run for claude-opus-4-7: 3/5 firstPass = 60% vs 90% baseline (-30pp > 10pp drop!)
  // Actually 4 runs above had firstPass=false; adding 1 with firstPass=true gives 1/5 = 20% (-70pp)!
  recordModelRun(
    {
      runId: 'opus-live-4',
      recordedAt: '2026-12-16T13:05:00.000Z',
      modelId: 'claude-opus-4-7',
      harness: 'claude',
      taskType: 'single-slice-bugfix',
      topology: 'single-freehand',
      runSource: 'live_flashmob',
      success: true,
      firstPass: true,
    },
    { env }
  );

  // Trigger 2 on gpt-5.3-codex: 5 live runs, firstPass=100% (no drop), timeout=0%, but 2/5 rubber-stamp misses = 40% vs 5% (+35pp > 10pp!)
  for (let i = 0; i < 5; i += 1) {
    const isRubberMiss = i < 2;
    recordModelRun(
      {
        runId: `codex-live-${i}`,
        recordedAt: `2026-12-16T14:0${i}:00.000Z`,
        modelId: 'gpt-5.3-codex',
        harness: 'codex',
        taskType: 'multi-slice-feature',
        topology: 'flashmob-lean',
        runSource: 'live_flashmob',
        success: !isRubberMiss,
        firstPass: !isRubberMiss,
        rubberStampMiss: isRubberMiss,
      },
      { env }
    );
  }
  // Wait: keep firstPass at 90%+ on a pure rubber-stamp-only check too by adding 5 clean runs so 8/10=80% (-10.0pp exact boundary does NOT fire first_pass_drop!) and 2/10=20% (+15pp > 10pp FIRES rubber_stamp_miss_rise!)
  for (let i = 5; i < 10; i += 1) {
    recordModelRun(
      {
        runId: `codex-live-${i}`,
        recordedAt: `2026-12-16T14:1${i - 5}:00.000Z`,
        modelId: 'gpt-5.3-codex',
        harness: 'codex',
        taskType: 'multi-slice-feature',
        topology: 'flashmob-lean',
        runSource: 'live_flashmob',
        success: true,
        firstPass: true,
      },
      { env }
    );
  }

  // Trigger 3 on gemini-4-pro: 10 live runs, 9/10 firstPass=90% (0pp delta), 0 rubber-stamp misses, 2/10 timeouts=20% vs 2% (+18pp > 10pp!)
  // Wait: 8 passed firstPass + 2 timeouts => firstPass = 80% (-10.0pp exact boundary, NOT > 10pp!) and timeout = 20% (+18.0pp > 10pp!)
  for (let i = 0; i < 10; i += 1) {
    const isTimeout = i < 2;
    recordModelRun(
      {
        runId: `g4-live-${i}`,
        recordedAt: `2026-12-16T15:${String(i).padStart(2, '0')}:00.000Z`,
        modelId: 'gemini-4-pro',
        harness: 'antigravity',
        taskType: 'single-slice-feature',
        topology: 'single-freehand',
        runSource: 'live_session',
        success: !isTimeout,
        firstPass: !isTimeout,
        timedOut: isTimeout,
      },
      { env }
    );
  }

  summary = summarizeModelPerformance({ env });
  assert.equal(summary.recalibrateRecommended, true);
  assert.ok(Buffer.byteLength(JSON.stringify(summary), 'utf8') <= MAX_MODEL_OUTPUT_BYTES);

  const opusAlert = summary.recommendations.find((r) => r.modelId === 'claude-opus-4-7' && r.recalibrateRecommended);
  assert.ok(opusAlert, 'Expected drift alert for claude-opus-4-7');
  assert.deepEqual(opusAlert.triggers, ['first_pass_drop']);
  assert.equal(opusAlert.driftDeltasPp.firstPassDeltaPp, -70);
  assert.equal(opusAlert.liveRunsEvaluated, 5);

  const codexAlert = summary.recommendations.find((r) => r.modelId === 'gpt-5.3-codex' && r.recalibrateRecommended);
  assert.ok(codexAlert, 'Expected drift alert for gpt-5.3-codex');
  assert.deepEqual(codexAlert.triggers, ['rubber_stamp_miss_rise'], 'exact -10.0pp firstPass must not fire; +15pp rubberStampMiss must fire');
  assert.equal(codexAlert.driftDeltasPp.firstPassDeltaPp, -10);
  assert.equal(codexAlert.driftDeltasPp.rubberStampMissDeltaPp, 15);

  const g4Alert = summary.recommendations.find((r) => r.modelId === 'gemini-4-pro' && r.recalibrateRecommended);
  assert.ok(g4Alert, 'Expected drift alert for gemini-4-pro');
  assert.deepEqual(g4Alert.triggers, ['timeout_rise'], 'exact -10.0pp firstPass must not fire; +18pp timeout must fire');
  assert.equal(g4Alert.driftDeltasPp.timeoutDeltaPp, 18);

  // Stress-check <= 8 KiB JSON cap on deriveTuningRecommendations across 35 simultaneously drifting models
  const manyProfiles = {};
  const manyRuns = [];
  for (let m = 0; m < 35; m += 1) {
    const id = `drift-model-${m}`;
    manyProfiles[id] = {
      calibratedAtIso: '2026-12-16T00:00:00.000Z',
      calibrationRunId: `cal-${m}`,
      baselineFirstPassPct: 95,
      baselineRubberStampMissPct: 0,
      baselineTimeoutPct: 0,
    };
    for (let r = 0; r < 5; r += 1) {
      manyRuns.push({
        runId: `run-${m}-${r}`,
        recordedAt: '2026-12-16T01:00:00.000Z',
        modelId: id,
        runSource: 'live_flashmob',
        outcome: 'timeout',
        timedOut: true,
        success: false,
        firstPass: false,
      });
    }
  }
  const cappedRecs = deriveTuningRecommendations([], { profiles: manyProfiles, runs: manyRuns });
  assert.ok(cappedRecs.length > 0 && cappedRecs.length < 35);
  assert.ok(Buffer.byteLength(JSON.stringify(cappedRecs), 'utf8') <= MAX_MODEL_OUTPUT_BYTES);
});

test('Hostile boundary regressions: external ancestor symlinks, score vs 0..1 rate scale isolation, NaN/--force integrity, 210-char rubber-stamp notes, IEEE-754 -10.0pp boundary, ISO offset sorting, and UTF-16 sanitizeShort', (t) => {
  const { tmpRoot, cfgDir, env } = makeTempEnv(t, 'cfm-hostile-home-');

  // 1. Ancestor symlink outside $HOME must fail closed
  if (process.platform !== 'win32') {
    const extRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfm-ext-outside-home-'));
    t.after(() => fs.rmSync(extRoot, { recursive: true, force: true }));
    const realTargetDir = path.join(extRoot, 'outside', 'sub');
    fs.mkdirSync(realTargetDir, { recursive: true });
    const calFile = path.join(realTargetDir, 'cal.json');
    fs.writeFileSync(
      calFile,
      JSON.stringify({
        schema: CALIBRATION_RESULT_SCHEMA,
        model: 'gemini-4',
        metrics: { securitySurvivalPct: 100, seededDefectCatchPct: 90, timeoutRatePct: 0 },
      }),
      'utf8'
    );
    const workDir = path.join(extRoot, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const symDir = path.join(workDir, 'sym-dir');
    fs.symlinkSync(path.join(extRoot, 'outside'), symDir);

    assert.throws(
      () => importCalibrationProfile(path.join(symDir, 'sub', 'cal.json'), { env }),
      /symlink/i
    );
  }

  // 2. 0..100 score/fuiScore must NOT poison 0..1 timeoutRate veto or 0..1 valid survival rates
  assert.throws(
    () =>
      importCalibrationProfile(
        {
          schema: CALIBRATION_RESULT_SCHEMA,
          model: 'claude-sonnet-5',
          score: 88,
          metrics: {
            securitySurvivalPct: 100,
            seededDefectCatchPct: 80,
            timeoutRate: 0.4, // 40% > 15% -> MUST veto despite score=88!
          },
        },
        { env, seedRuns: false }
      ),
    (err) => err.code === 'CALIBRATION_VETO_FAILED' && /timeoutRate 40% > 15%/.test(err.message)
  );

  const mixedScoreOk = importCalibrationProfile(
    {
      schema: CALIBRATION_RESULT_SCHEMA,
      model: 'claude-sonnet-5',
      score: 92.5,
      metrics: {
        securitySurvival: 1.0,
        seededDefectCatchRate: 0.85,
        timeoutRate: 0.04,
      },
    },
    { env, seedRuns: false }
  );
  assert.equal(mixedScoreOk.vetoesPassed, true);
  assert.equal(mixedScoreOk.fuiScorePct, 92.5);
  assert.equal(mixedScoreOk.securitySurvivalPct, 100);
  assert.equal(mixedScoreOk.seededDefectCatchPct, 85);
  assert.equal(mixedScoreOk.timeoutRatePct, 4);

  // 3. force: true must still throw on NaN/Infinity/non-plain-objects, and record vetoesPassed=false, forced=true when metrics are missing
  assert.throws(
    () =>
      importCalibrationProfile(
        {
          schema: CALIBRATION_RESULT_SCHEMA,
          model: 'grok-4',
          metrics: { securitySurvivalPct: Number.NaN, seededDefectCatchPct: 10, timeoutRatePct: 90 },
        },
        { env, force: true, seedRuns: false }
      ),
    /Invalid securitySurvival/
  );
  assert.throws(
    () =>
      importCalibrationProfile(
        {
          schema: CALIBRATION_RESULT_SCHEMA,
          model: 'grok-4',
          recommendedProfile: ['ultra-lean'],
          metrics: { securitySurvivalPct: 100, seededDefectCatchPct: 80, timeoutRatePct: 0 },
        },
        { env, force: true, seedRuns: false }
      ),
    /Invalid recommendedProfile/
  );
  assert.throws(
    () =>
      importCalibrationProfile(
        {
          schema: CALIBRATION_RESULT_SCHEMA,
          model: 'never-written-model',
          metrics: { securitySurvivalPct: 100, seededDefectCatchPct: 80, timeoutRatePct: 0 },
          runs: [{ topology: 'single-freehand', success: true }, []],
        },
        { env, seedRuns: true }
      ),
    /Invalid runs\[1\]/
  );
  const storedBeforeForce = loadUserModelProfiles({ env });
  assert.equal(Object.prototype.hasOwnProperty.call(storedBeforeForce.profiles, 'never-written-model'), false);

  const forcedMissingMetrics = importCalibrationProfile(
    {
      schema: CALIBRATION_RESULT_SCHEMA,
      model: 'grok-4',
      metrics: {},
    },
    { env, force: true, seedRuns: false }
  );
  assert.equal(forcedMissingMetrics.vetoesPassed, false);
  assert.equal(forcedMissingMetrics.forced, true);
  assert.equal(forcedMissingMetrics.vetoWarnings.length, 3);
  assert.equal(forcedMissingMetrics.profile.calibrationForced, true);

  // 4. 210-char notes preserve rubber_stamp_miss=1 across SQLite, 68.4 -> 58.4 (-10.0pp IEEE-754) does NOT false-alarm,
  // and mixed ISO timestamps (.500Z / +02:00 vs Z) sort accurately by epoch
  importCalibrationProfile(
    {
      schema: CALIBRATION_RESULT_SCHEMA,
      model: 'claude-opus-5',
      calibratedAtIso: '2026-12-16T10:00:00.000Z',
      recommendedProfile: {
        promptWeight: 'ultra-lean',
        customGuidance: `${'g'.repeat(237)}🔥`, // UTF-16 astral pair straddling maxLen-3 cut
      },
      metrics: {
        fuiScorePct: 68.4,
        firstPassRatePct: 68.4,
        securitySurvivalPct: 100,
        seededDefectCatchPct: 100,
        rubberStampMissRatePct: 0,
        timeoutRatePct: 0,
      },
    },
    { env, seedRuns: false }
  );
  const opusProf = loadUserModelProfiles({ env }).profiles['claude-opus-5'];
  assert.equal(Buffer.from(opusProf.customGuidance, 'utf8').toString('utf8'), opusProf.customGuidance);
  assert.equal(opusProf.customGuidance.includes('\uFFFD'), false);

  // Record 20 newer clean runs with +02:00 / .500Z timestamps and 5 older timeout runs with Z timestamps
  for (let i = 0; i < 5; i += 1) {
    recordModelRun(
      {
        runId: `older-z-${i}`,
        recordedAt: '2026-12-16T12:00:00Z', // 12:00 UTC (older)
        modelId: 'claude-opus-5',
        harness: 'claude',
        taskType: 'single-slice-bugfix',
        topology: 'single-freehand',
        runSource: 'live_flashmob',
        success: false,
        timedOut: true,
      },
      { env }
    );
  }
  // 25 recent runs at 12:00:00.500Z / 14:30:00+02:00 (12:30 UTC, newer!), 15 firstPass / 25 => let's make 20 recent window have 12/20 = 60% (-8.4pp, no first_pass_drop) and 5/20 = 25% rubberStampMiss with 210-char notes!
  // Also test exact 58.4% (292/500 not needed: on another model with 5 runs, 68.4 baseline vs matrix firstPassRate: 58.4)
  const floatBoundaryAlerts = deriveTuningRecommendations(
    [
      {
        modelId: 'float-edge-model',
        taskType: 'single-slice-bugfix',
        topology: 'single-freehand',
        runs: 5,
        firstPassRate: 58.4,
        successRate: 58.4,
        rubberStampMissRate: 0,
        timeoutRate: 0,
      },
    ],
    {
      profiles: {
        'float-edge-model': {
          calibratedAtIso: '2026-12-16T00:00:00.000Z',
          baselineFirstPassPct: 68.4,
          baselineRubberStampMissPct: 0,
          baselineTimeoutPct: 0,
        },
      },
    }
  );
  assert.equal(
    floatBoundaryAlerts.some((r) => r.recalibrateRecommended),
    false,
    '68.4 - 58.4 === 10.0pp exact boundary must NOT false-trigger > 10pp due to IEEE-754 float drift'
  );

  for (let i = 0; i < 20; i += 1) {
    const isRubber = i < 5; // 5/20 = 25% > 10pp
    recordModelRun(
      {
        runId: `newer-iso-${i}`,
        recordedAt: i % 2 === 0 ? '2026-12-16T12:00:00.500Z' : '2026-12-16T14:30:00+02:00',
        modelId: 'claude-opus-5',
        harness: 'claude',
        taskType: 'single-slice-bugfix',
        topology: 'single-freehand',
        runSource: 'live_flashmob',
        success: !isRubber,
        firstPass: !isRubber, // 15/20 = 75% (+6.6pp vs 68.4%)
        rubberStampMiss: isRubber,
        notes: 'n'.repeat(210),
      },
      { env }
    );
  }

  const postCheck = summarizeModelPerformance({ env });
  const opusDrift = postCheck.recommendations.find(
    (r) => r.modelId === 'claude-opus-5' && r.recalibrateRecommended
  );
  assert.ok(opusDrift, '210-char notes must preserve rubber_stamp_miss=1 across SQLite');
  // Epoch sorting guarantees the 5 older 12:00:00Z timeouts were evicted by the 20 newer 12:00:00.500Z / 12:30Z runs!
  assert.equal(opusDrift.observed.timeoutRatePct, 0);
  assert.equal(opusDrift.observed.rubberStampMissRatePct, 25);
  assert.deepEqual(opusDrift.triggers, ['rubber_stamp_miss_rise']);
  assert.ok(fs.existsSync(path.join(cfgDir, 'model-profiles.json')));
});

