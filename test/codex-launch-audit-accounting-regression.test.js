'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveEffectiveCodexConfig,
  discoverHostCapabilities,
  inspectHostModelHealth,
  selectRoleExecutionPolicy,
  isSafeFallbackAlternative,
  runBoundedLaunchCheck,
} = require('../lib/host-capabilities');
const { planFlashmob, appendBoardPost, parseBoard } = require('../lib/flashmob');
const { runWaveWithCanary, HARNESS_ADAPTERS, classifyCanaryFailure } = require('../lib/agent-runner');
const { runDoctor } = require('../lib/crew-infra');
const { inspectHarnessOptimizations, optimizeHarnesses } = require('../scripts/optimize-harnesses');
const { syncAllHarnesses } = require('../scripts/install-all');
const { routeTaskTopology } = require('../lib/policy-router');
const {
  scanAuditTargetFiles,
  computeCoverageSummary,
  parseCoverageFromBoard,
  reconcileAuditInventories,
  evaluateCompleteAuditGate,
} = require('../lib/audit-coverage');
const {
  planFullCrewAudit,
  aggregateCrewReport,
  capAggregateReport,
} = require('../lib/report-aggregate');
const {
  renderExecutiveScorecardSvg,
  renderExecutiveSvgBundle,
  renderMarkdownReport,
  renderHtmlReport,
  ensureVisualReportConsistent,
} = require('../lib/report-visuals');
const {
  formatExecutionLine,
  parseExecutionLinesFromBody,
  isSoloNoteBody,
  computeExecutionAccounting,
} = require('../lib/execution-accounting');
const { auditBoard } = require('../lib/board-audit');
const { ingestWorkerOutput, computeWaveNextAction } = require('../lib/wave-driver');
const {
  persistAuditPlanArtifacts,
  saveAuditCheckpoint,
  loadAuditCheckpoint,
  buildAuditResumePlan,
} = require('../lib/turn-cap-control');
const { backfillTelemetryFromBoards } = require('../lib/hq-telemetry');
const { checkAndMaybeAutoUpdate } = require('../lib/auto-update');
const { runCli, formatAggregateReportHuman } = require('../bin/crew-flashmob');

const SYNTHETIC_LIVE_MODELS_CACHE = Object.freeze({
  fetched_at: '2026-12-15T18:00:00.000Z',
  client_version: '0.177.4',
  models: [
    {
      slug: 'gpt-6.3-astra',
      display_name: 'GPT-6.3 Astra',
      visibility: 'list',
      priority: 1,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [
        { effort: 'low' },
        { effort: 'medium' },
        { effort: 'high' },
        { effort: 'xhigh' },
        { effort: 'max' },
      ],
      input_modalities: ['text', 'image', 'audio'],
    },
    {
      slug: 'gpt-6.2-astra',
      display_name: 'GPT-6.2 Astra',
      visibility: 'list',
      priority: 2,
      default_reasoning_level: 'low',
      supported_reasoning_levels: [
        { effort: 'low' },
        { effort: 'medium' },
        { effort: 'high' },
        { effort: 'xhigh' },
      ],
      input_modalities: ['text', 'image'],
    },
    {
      slug: 'gpt-6-astra',
      display_name: 'GPT-6 Astra',
      visibility: 'list',
      priority: 3,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      input_modalities: ['text', 'image'],
    },
    {
      slug: 'gpt-6.2-sol',
      display_name: 'GPT-6.2 Sol',
      visibility: 'list',
      priority: 4,
      default_reasoning_level: 'low',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      input_modalities: ['text', 'image'],
    },
    {
      slug: 'gpt-6.1-sol',
      display_name: 'GPT-6.1 Sol',
      visibility: 'list',
      priority: 5,
      default_reasoning_level: 'low',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      input_modalities: ['text', 'image'],
    },
    {
      slug: 'gpt-6-sol',
      display_name: 'GPT-6 Sol',
      visibility: 'list',
      priority: 6,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      input_modalities: ['text', 'image'],
    },
    {
      slug: 'gpt-6.1-terra',
      display_name: 'GPT-6.1 Terra',
      visibility: 'list',
      priority: 7,
      default_reasoning_level: 'low',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      input_modalities: ['text', 'image'],
    },
    {
      slug: 'gpt-6-luna',
      display_name: 'GPT-6 Luna',
      visibility: 'list',
      priority: 8,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }],
      input_modalities: ['text', 'image'],
    },
    {
      slug: 'gpt-5.6-luna',
      display_name: 'GPT-5.6 Luna',
      visibility: 'list',
      priority: 9,
      default_reasoning_level: 'medium',
      supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }],
      input_modalities: ['text', 'image'],
    },
  ],
});

function createIsolatedHome(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setupCodexHome(homeDir, { configToml = null, modelsCache = SYNTHETIC_LIVE_MODELS_CACHE } = {}) {
  const codexRoot = path.join(homeDir, '.codex');
  fs.mkdirSync(codexRoot, { recursive: true });
  if (configToml !== null) {
    fs.writeFileSync(path.join(codexRoot, 'config.toml'), configToml, 'utf8');
  }
  if (modelsCache !== null) {
    fs.writeFileSync(path.join(codexRoot, 'models_cache.json'), JSON.stringify(modelsCache, null, 2), 'utf8');
  }
  return codexRoot;
}

function buildNestedSyntheticRepo(t) {
  const parentDir = createIsolatedHome(t, 'cfm-nested-parent-');
  const nestedRoot = path.join(parentDir, 'NestedApp');
  fs.mkdirSync(path.join(nestedRoot, 'src', 'auth'), { recursive: true });
  fs.mkdirSync(path.join(nestedRoot, 'src', 'queue'), { recursive: true });
  fs.mkdirSync(path.join(nestedRoot, 'src', 'ui'), { recursive: true });
  fs.mkdirSync(path.join(nestedRoot, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(nestedRoot, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(nestedRoot, '.git'), { recursive: true });
  fs.mkdirSync(path.join(nestedRoot, 'node_modules', 'dep'), { recursive: true });

  // Distractor sibling file outside nested repo so parent-mode scoped target must NOT count it
  fs.writeFileSync(path.join(parentDir, 'PARENT_NOTES.md'), '# Parent workspace notes\n'.repeat(20), 'utf8');

  // Excluded files inside nested repo (binary + node_modules + .git)
  fs.writeFileSync(path.join(nestedRoot, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n', 'utf8');
  fs.writeFileSync(path.join(nestedRoot, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(nestedRoot, 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  // Real nested repository source files across distinct subsystems
  fs.writeFileSync(
    path.join(nestedRoot, 'README.md'),
    '# NestedApp\nArchitecture overview and operational handbook.\n'.repeat(8),
    'utf8'
  );
  fs.writeFileSync(
    path.join(nestedRoot, 'src', 'auth', 'session.js'),
    [
      'function verifySessionToken(req, secret) {',
      '  const header = req.headers && req.headers.authorization;',
      '  if (!header || !header.startsWith("Bearer ")) return null;',
      '  return header.slice(7) === secret ? { ok: true } : null;',
      '}',
      'module.exports = { verifySessionToken };',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(nestedRoot, 'src', 'queue', 'handoff.js'),
    [
      'class HandoffQueue {',
      '  constructor() { this.items = []; this.inFlight = false; }',
      '  takeBatch() { const out = this.items.splice(0, 4); this.inFlight = out.length > 0; return out; }',
      '  isDone() { return this.items.length === 0 && !this.inFlight; }',
      '}',
      'module.exports = { HandoffQueue };',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(nestedRoot, 'src', 'ui', 'SearchView.jsx'),
    [
      'export function SearchView({ items }) {',
      '  return items.length === 0 ? "<empty/>" : items.map((x) => x.id).join(",");',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(nestedRoot, 'scripts', 'ci-select.sh'),
    '#!/usr/bin/env bash\nset -euo pipefail\necho "select available runtime"\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(nestedRoot, 'tests', 'queue.test.js'),
    'const { HandoffQueue } = require("../src/queue/handoff");\nconsole.log(typeof HandoffQueue);\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(nestedRoot, '.neckbeard.json'),
    JSON.stringify({ trust_boundaries: ['src/auth/session.js'] }, null, 2),
    'utf8'
  );

  return { parentDir, nestedRoot };
}

// ============================================================================
// REQUIREMENT 1: Isolated clean, previously configured & stale-model fixtures;
// effective config + trust gating; stale detection on install/optimize/doctor;
// bounded launch check with single refresh + safe alternative + blocked wave
// ============================================================================

test('Req 1A: clean, valid-configured, and stale-model fixtures preserve user choices, enforce workspace trust, and detect stale models across install, optimize, and doctor', (t) => {
  // 1. Clean fixture (no config.toml yet)
  const cleanHome = createIsolatedHome(t, 'cfm-codex-clean-');
  setupCodexHome(cleanHome, { configToml: null });
  const cleanEnv = { HOME: cleanHome, USERPROFILE: cleanHome, CODEX_HOME: path.join(cleanHome, '.codex'), CREW_CONFIG_DIR: path.join(cleanHome, '.crew-cfg') };
  const cleanHealth = inspectHostModelHealth({ host: 'codex', env: cleanEnv, home: cleanHome });
  assert.equal(cleanHealth.ok, true);
  assert.equal(cleanHealth.staleModels.length, 0);
  assert.equal(cleanHealth.visibleModelCount, 9);

  // 2. Previously configured valid user fixture (valid model + workspace untrusted vs trusted)
  const validHome = createIsolatedHome(t, 'cfm-codex-valid-');
  const workspaceDir = createIsolatedHome(t, 'cfm-codex-ws-');
  fs.mkdirSync(path.join(workspaceDir, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(workspaceDir, '.codex', 'config.toml'),
    'model = "gpt-6.2-sol"\n[agents]\ndefault_subagent_model = "gpt-6.2-sol"\n',
    'utf8'
  );
  setupCodexHome(validHome, {
    configToml: [
      'model = "gpt-6.3-astra"',
      'model_reasoning_effort = "high"',
      '',
      '[agents]',
      'enabled = true',
      'max_concurrent_threads_per_session = 4',
      'max_depth = 1',
      'default_subagent_model = "gpt-6.2-sol"',
      '',
    ].join('\n'),
  });
  const validEnv = { HOME: validHome, USERPROFILE: validHome, CODEX_HOME: path.join(validHome, '.codex'), CREW_CONFIG_DIR: path.join(validHome, '.crew-cfg') };

  // Untrusted workspace override MUST be ignored (mirrors Codex CLI)
  const untrustedEff = resolveEffectiveCodexConfig({ env: validEnv, home: validHome, cwd: workspaceDir });
  assert.equal(untrustedEff.workspaceTrusted, false);
  assert.equal(untrustedEff.workspaceOverrideApplied, false);
  assert.equal(untrustedEff.workspaceOverrideIgnoredReason, 'project_not_trusted');
  assert.equal(untrustedEff.model, 'gpt-6.3-astra');
  assert.equal(untrustedEff.defaultSubagentModel, 'gpt-6.2-sol');
  assert.deepEqual(untrustedEff.hostLimits, { maxConcurrentThreads: 4, maxDepth: 1 });

  // Trusted workspace override loads cleanly
  const trustedEff = resolveEffectiveCodexConfig({
    env: validEnv,
    home: validHome,
    cwd: workspaceDir,
    trustedWorkspace: true,
  });
  assert.equal(trustedEff.workspaceTrusted, true);
  assert.equal(trustedEff.workspaceOverrideApplied, true);
  assert.equal(trustedEff.model, 'gpt-6.2-sol');

  // Optimizer and installer MUST preserve valid user model choice verbatim
  const optValid = optimizeHarnesses({ env: validEnv, home: validHome, harnesses: ['codex'] });
  const codexOptEntry = optValid.results.find((r) => r.id === 'codex');
  assert.equal(codexOptEntry.staleModels, undefined);
  const validTomlAfterOpt = fs.readFileSync(path.join(validHome, '.codex', 'config.toml'), 'utf8');
  assert.ok(validTomlAfterOpt.includes('default_subagent_model = "gpt-6.2-sol"'));
  assert.ok(validTomlAfterOpt.includes('model = "gpt-6.3-astra"'));

  // 3. Stale-model fixture (reproducing `~/.codex/config.toml:238` `default_subagent_model = "gpt-5.5-mini"`)
  const staleHome = createIsolatedHome(t, 'cfm-codex-stale-');
  setupCodexHome(staleHome, {
    configToml: [
      'model = "gpt-6.3-astra"',
      'model_reasoning_effort = "high"',
      '',
      '[agents]',
      'enabled = true',
      'max_concurrent_threads_per_session = 4',
      'max_depth = 1',
      'default_subagent_model = "gpt-5.5-mini"',
      '',
    ].join('\n'),
  });
  const staleEnv = { HOME: staleHome, USERPROFILE: staleHome, CODEX_HOME: path.join(staleHome, '.codex'), CREW_CONFIG_DIR: path.join(staleHome, '.crew-cfg') };

  // Detect stale setting via inspectHostModelHealth
  const staleHealth = inspectHostModelHealth({ host: 'codex', env: staleEnv, home: staleHome, cwd: workspaceDir });
  assert.equal(staleHealth.ok, false);
  assert.equal(staleHealth.staleModels.length, 1);
  assert.equal(staleHealth.staleModels[0].keyPath, 'agents.default_subagent_model');
  assert.equal(staleHealth.staleModels[0].model, 'gpt-5.5-mini');
  assert.ok(staleHealth.staleModels[0].suggestedAlternatives.includes('gpt-6.2-sol'));

  // Detect stale setting on doctor (<= 8 KiB, zero home path leaks)
  const docReport = runDoctor({ cwd: workspaceDir, env: staleEnv });
  assert.ok(Buffer.byteLength(JSON.stringify(docReport), 'utf8') <= 8192);
  assert.ok(docReport.warnings.some((w) => w.code === 'CODEX_STALE_MODEL_CONFIG'));
  assert.equal(docReport.hostCapabilities.codex.ok, false);
  assert.equal(docReport.hostCapabilities.codex.staleModels[0].model, 'gpt-5.5-mini');

  // Detect stale setting on optimize-harnesses without clobbering user config
  const inspectedOpt = inspectHarnessOptimizations({ env: staleEnv, home: staleHome });
  const codexInspected = inspectedOpt.harnesses.codex;
  assert.ok(codexInspected && codexInspected.detected);
  assert.equal(codexInspected.staleModels.length, 1);
  assert.equal(codexInspected.staleModels[0].model, 'gpt-5.5-mini');

  // Detect stale setting on install-all without clobbering user key
  const installRes = syncAllHarnesses({
    env: staleEnv,
    harnesses: ['codex'],
    autoPull: false,
    linkBin: false,
    skipDashboard: true,
    noStatusBar: true,
    noResourceLimits: true,
  });
  const codexInstall = (installRes.results || []).find((r) => r.id === 'codex');
  assert.ok(codexInstall && codexInstall.detected);
  assert.equal(codexInstall.staleModels.length, 1);
  assert.equal(codexInstall.staleModels[0].model, 'gpt-5.5-mini');
  const staleTomlAfterInstall = fs.readFileSync(path.join(staleHome, '.codex', 'config.toml'), 'utf8');
  assert.ok(staleTomlAfterInstall.includes('default_subagent_model = "gpt-5.5-mini"'), 'installer must not silently overwrite user key');
});

test('Req 1B: bounded pre-wave launch check refreshes capabilities and retries once with a safe authorized alternative, rejects silent cost/permission/capability violations, and blocks wave + preserves checkpoint when none works', async (t) => {
  const homeDir = createIsolatedHome(t, 'cfm-launch-check-');
  const repoDir = createIsolatedHome(t, 'cfm-launch-repo-');
  setupCodexHome(homeDir, {
    configToml: 'model = "gpt-6.3-astra"\n[agents]\nmax_concurrent_threads_per_session = 4\nmax_depth = 1\ndefault_subagent_model = "gpt-5.5-mini"\n',
  });
  const env = { HOME: homeDir, USERPROFILE: homeDir, CODEX_HOME: path.join(homeDir, '.codex'), CREW_CONFIG_DIR: path.join(homeDir, '.crew-cfg') };

  // Classify Codex `Unknown model \`gpt-5.5-mini\` for spawn_agent` as provider abort
  const canaryCls = classifyCanaryFailure({
    exitCode: 1,
    stderr: 'Error: Unknown model `gpt-5.5-mini` for spawn_agent',
  });
  assert.equal(canaryCls.abortFanout, true);
  assert.equal(canaryCls.category, 'provider');

  // Case A: Unknown model -> refresh capabilities -> retry ONCE with authorized suitable alternative -> succeeds
  let probeCalls = 0;
  let refreshCalls = 0;
  const retryResult = await runBoundedLaunchCheck({
    host: 'codex',
    env,
    home: homeDir,
    cwd: repoDir,
    taskClass: 'bounded',
    requestedModel: 'gpt-5.5-mini',
    effort: 'medium',
    writes: false,
    refreshCapabilities: async () => {
      refreshCalls += 1;
      return SYNTHETIC_LIVE_MODELS_CACHE;
    },
    launchProbe: async (req) => {
      probeCalls += 1;
      assert.equal(req.fork_turns, 'none');
      assert.equal(req.writes, false);
      assert.equal(req.sandboxMode, 'read-only');
      if (req.model === 'gpt-5.5-mini') {
        return { ok: false, exitCode: 1, stderr: 'Unknown model `gpt-5.5-mini` for spawn_agent' };
      }
      return { ok: true, exitCode: 0, hostRunId: 'codex-run-fallback-01' };
    },
  });
  assert.equal(retryResult.ok, true);
  assert.equal(probeCalls, 2);
  assert.equal(refreshCalls, 1);
  assert.equal(retryResult.requestedModel, 'gpt-5.5-mini');
  assert.equal(retryResult.selectedModel, 'gpt-6.2-sol');
  assert.equal(retryResult.selectedEffort, 'medium');
  assert.equal(retryResult.dispatchedModel, 'gpt-6.2-sol');
  assert.equal(retryResult.dispatchedEffort, 'medium');
  // Probe did NOT confirm model/effort -> actualModel/actualEffort MUST remain unknown (null)!
  assert.equal(retryResult.actualModel, null);
  assert.equal(retryResult.actualEffort, null);
  assert.equal(retryResult.modelConfirmed, false);
  assert.equal(retryResult.effortConfirmed, false);
  assert.equal(retryResult.fallbackAttempted, true);
  assert.match(retryResult.fallbackReason, /unknown_model_fallback:gpt-5\.5-mini->gpt-6\.2-sol/);
  assert.equal(retryResult.hostRunId, 'codex-run-fallback-01');

  // When host probe DOES confirm model & effort, actualModel/actualEffort record host-confirmed values
  const confirmedResult = await runBoundedLaunchCheck({
    host: 'codex',
    env,
    home: homeDir,
    cwd: repoDir,
    taskClass: 'bounded',
    requestedModel: 'gpt-6.2-sol',
    effort: 'medium',
    writes: false,
    launchProbe: async () => ({
      ok: true,
      exitCode: 0,
      hostRunId: 'codex-run-confirmed-01',
      actualModel: 'gpt-6.2-sol',
      actualEffort: 'medium',
    }),
  });
  assert.equal(confirmedResult.ok, true);
  assert.equal(confirmedResult.actualModel, 'gpt-6.2-sol');
  assert.equal(confirmedResult.actualEffort, 'medium');
  assert.equal(confirmedResult.modelConfirmed, true);
  assert.equal(confirmedResult.effortConfirmed, true);

  // Case B: Guardrail rejects silent cost escalation (mechanical -> reasoning) & missing vision & permission widening
  const mechPolicy = { tierRank: 1, costRank: 1, requiresVision: false, writes: false };
  const expensiveAstra = { slug: 'gpt-6.3-astra', tierRank: 3, costRank: 3, visionCapable: true, visibility: 'list', authorized: true };
  assert.equal(isSafeFallbackAlternative(mechPolicy, expensiveAstra), false, 'must block silent cost escalation');

  const visualPolicy = { tierRank: 2, costRank: 2, requiresVision: true, writes: false };
  const textOnlySol = { slug: 'gpt-6.2-sol', tierRank: 2, costRank: 2, visionCapable: false, visibility: 'list', authorized: true };
  assert.equal(isSafeFallbackAlternative(visualPolicy, textOnlySol), false, 'must block capability downgrade (missing vision)');

  const readOnlyPolicy = { tierRank: 2, costRank: 2, requiresVision: false, writes: false };
  const writableCand = { slug: 'gpt-6.2-sol', tierRank: 2, costRank: 2, visionCapable: true, visibility: 'list', authorized: true, writes: true };
  assert.equal(isSafeFallbackAlternative(readOnlyPolicy, writableCand), false, 'must block silent permission widening');

  // Case C: No authorized safe alternative works -> mark wave blocked_launch and preserve checkpoint!
  const { nestedRoot } = buildNestedSyntheticRepo(t);
  const plan = planFullCrewAudit({
    name: 'blocked-demo',
    host: 'codex',
    cwd: nestedRoot,
    target: ['.'],
    personas: ['propellerhead', 'neckbeard'],
    env,
  });
  const persisted = persistAuditPlanArtifacts(nestedRoot, plan, { env });
  let preservedCheckpoint = null;

  const blockedWave = await runWaveWithCanary({
    workers: plan.waves[0].members.filter((m) => m.kind === 'worker'),
    harness: 'codex',
    env,
    home: homeDir,
    cwd: nestedRoot,
    taskClass: 'reasoning',
    requestedModel: 'gpt-5.5-mini',
    effort: 'high',
    writes: false,
    runWorker: async () => {
      throw new Error('should not launch workers when pre-wave launch check fails');
    },
    refreshCapabilities: async () => ({
      models: [{ slug: 'gpt-6-luna', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }], input_modalities: ['text'] }],
    }),
    launchProbe: async () => ({
      ok: false,
      exitCode: 1,
      stderr: 'Unknown model `gpt-5.5-mini` for spawn_agent',
    }),
    onPreserveCheckpoint: async (info) => {
      preservedCheckpoint = saveAuditCheckpoint({
        cwd: nestedRoot,
        name: 'blocked-demo',
        plan,
        status: info.status,
        pauseReason: info.pauseReason,
        launchCheck: { ok: false, blockedReason: info.blockedReason, attempts: info.attempts },
        env,
      });
    },
  });

  assert.equal(blockedWave.aborted, true);
  assert.equal(blockedWave.blocked, true);
  assert.equal(blockedWave.waveState, 'blocked_launch');
  assert.equal(blockedWave.preserveCheckpoint, true);
  assert.equal(blockedWave.results.length, 0);
  assert.ok(preservedCheckpoint);
  assert.equal(preservedCheckpoint.status, 'blocked_launch');
  assert.equal(preservedCheckpoint.pauseReason, 'launch_check_failed');
  const reloadedCp = loadAuditCheckpoint(nestedRoot, 'blocked-demo');
  assert.equal(reloadedCp.status, 'blocked_launch');
  assert.ok(reloadedCp.pendingHandles.length > 0);

  // wave-driver also transitions cleanly to `blocked_launch` without closing gates
  const waveNext = computeWaveNextAction({
    boardPath: persisted.seededBoards[0] || plan.waves[0].boardPath,
    plan,
    cwd: nestedRoot,
    launchCheck: blockedWave.launchCheck,
  });
  assert.equal(waveNext.state, 'blocked_launch');
  assert.equal(waveNext.readyToLand, false);
  assert.equal(waveNext.gates.verified1to4, false);
});

// ============================================================================
// REQUIREMENT 2: Separate persona, write permission, model, effort; structured
// choices/alternatives/reasons; Codex fork_turns="none"; host limits (4, 1);
// capability tiers & independent verifier >= worker capability
// ============================================================================

test('Req 2: separates persona, write permission, model, and effort across all 4 capability tiers, enforces Codex fork_turns="none" + host limits (4, depth 1), and enforces verifier capability & independence', (t) => {
  const homeDir = createIsolatedHome(t, 'cfm-policy-');
  setupCodexHome(homeDir, {
    configToml: 'model = "gpt-6.3-astra"\n[agents]\nmax_concurrent_threads_per_session = 4\nmax_depth = 1\n',
  });
  const env = { HOME: homeDir, USERPROFILE: homeDir, CODEX_HOME: path.join(homeDir, '.codex') };
  const effectiveConfig = resolveEffectiveCodexConfig({ env, home: homeDir });
  const capabilities = discoverHostCapabilities({ host: 'codex', env, home: homeDir });

  // Verify the 4 discovered capability tiers match the host model catalog
  const mech = selectRoleExecutionPolicy({ host: 'codex', personaId: 'measureup', role: 'inventory', writes: false, taskClass: 'mechanical', capabilities, effectiveConfig });
  assert.equal(mech.requested.model, 'gpt-6-luna');
  assert.equal(mech.requested.effort, 'low');
  assert.ok(mech.alternatives.some((a) => a.model === 'gpt-5.6-luna'));
  assert.equal(mech.codexDispatch.fork_turns, 'none');

  const bounded = selectRoleExecutionPolicy({ host: 'codex', personaId: 'neckbeard', role: 'implement', writes: true, taskClass: 'bounded', capabilities, effectiveConfig });
  assert.equal(bounded.requested.model, 'gpt-6.2-sol');
  assert.equal(bounded.requested.effort, 'medium');
  assert.equal(bounded.writes, true);
  assert.equal(bounded.sandboxMode, 'workspace-write');
  assert.ok(bounded.alternatives.some((a) => a.model === 'gpt-6.1-sol'));

  const reasoning = selectRoleExecutionPolicy({ host: 'codex', personaId: 'propellerhead', role: 'audit', writes: false, taskClass: 'reasoning', capabilities, effectiveConfig });
  assert.equal(reasoning.requested.model, 'gpt-6.3-astra');
  assert.equal(reasoning.requested.effort, 'high');
  assert.equal(reasoning.writes, false);
  assert.equal(reasoning.sandboxMode, 'read-only');
  assert.ok(reasoning.alternatives.some((a) => a.model === 'gpt-6.2-astra'));

  const hardException = selectRoleExecutionPolicy({ host: 'codex', personaId: 'edgelord', role: 'audit', writes: false, taskClass: 'reasoning', difficultException: true, capabilities, effectiveConfig });
  assert.equal(hardException.requested.model, 'gpt-6.3-astra');
  assert.equal(hardException.requested.effort, 'xhigh');

  const visual = selectRoleExecutionPolicy({ host: 'codex', personaId: 'hipster', role: 'experience', writes: false, hasWebUi: true, capabilities, effectiveConfig });
  assert.equal(visual.requested.model, 'gpt-6.1-terra');
  assert.equal(visual.requested.effort, 'medium');
  assert.equal(visual.requiresVision, true);

  // Plan 6 slices on Codex -> schedules within maxConcurrentThreads=4, maxDepth=1, fork_turns="none", coordinator owns dispatch
  const plan = planFlashmob(
    {
      name: 'codex-six-slice',
      host: 'codex',
      slices: [
        { id: 'arch-1', lane: 'decompose', summary: 'Decompose core', owns: ['src/core'], writes: false, doneWhen: 'Post findings' },
        { id: 'impl-1', lane: 'implement', summary: 'Implement queue', owns: ['src/queue'], writes: true, doneWhen: 'Tests pass' },
        { id: 'ui-1', lane: 'experience', summary: 'Inspect UI', owns: ['src/ui'], writes: false, doneWhen: 'Post UI notes' },
        { id: 'infra-1', lane: 'infra', summary: 'Review CI', owns: ['scripts'], writes: false, doneWhen: 'Post CI notes' },
        { id: 'sec-1', lane: 'audit', summary: 'Security audit', owns: ['src/auth'], writes: false, doneWhen: 'Post security findings' },
        { id: 'doc-1', lane: 'narrative', summary: 'Review docs', owns: ['README.md'], writes: false, doneWhen: 'Post doc notes' },
      ],
    },
    { hostCapabilities: capabilities, effectiveConfig, hasWebUi: true }
  );

  assert.equal(plan.dispatchSchedule.coordinatorOwnsDispatch, true);
  assert.equal(plan.dispatchSchedule.coordinatorOwnsVerification, true);
  assert.equal(plan.dispatchSchedule.maxConcurrentThreads, 4);
  assert.equal(plan.dispatchSchedule.maxDepth, 1);
  assert.equal(plan.dispatchSchedule.fork_turns, 'none');
  assert.deepEqual(plan.dispatchSchedule.workerBatches.map((b) => b.length), [4, 2]);
  assert.ok(plan.dispatchSchedule.workerBatches.every((b) => b.length <= 4));

  // Read-only deep audit worker gets high reasoning effort (NOT downgraded to low-effort explorer!)
  const secWorker = plan.members.find((m) => m.handle === 'sec-1');
  assert.equal(secWorker.writes, false);
  assert.equal(secWorker.executionPolicy.requested.model, 'gpt-6.3-astra');
  assert.equal(secWorker.executionPolicy.requested.effort, 'high');
  assert.equal(secWorker.executionPolicy.codexDispatch.fork_turns, 'none');
  assert.ok(secWorker.brief.includes('Goal:'));
  assert.ok(secWorker.brief.includes('Done when:'));

  // Verifier has >= worker capability, mustNotReviewOwnWork, and honestly records same-provider limitation
  const neckbeardVerifier = plan.members.find((m) => m.handle === 'neckbeard-reviewer');
  assert.ok(neckbeardVerifier);
  assert.ok(neckbeardVerifier.executionPolicy.tierRank >= bounded.tierRank);
  assert.equal(neckbeardVerifier.executionPolicy.verifierRules.mustNotReviewOwnWork, true);
  assert.equal(neckbeardVerifier.executionPolicy.verifierRules.providerIndependence, 'same_provider');
  assert.match(neckbeardVerifier.executionPolicy.verifierRules.sameProviderLimitation, /shares provider "openai"/);

  // Codex adapter passes explicit effort flag cleanly
  const inv = HARNESS_ADAPTERS.codex.buildInvocation({
    prompt: 'Review src/auth/session.js',
    cwd: homeDir,
    lastMessagePath: path.join(homeDir, 'last.txt'),
    model: 'gpt-6.3-astra',
    effort: 'high',
    writes: false,
    env,
    home: homeDir,
  });
  assert.ok(inv.args.includes('-m'));
  assert.ok(inv.args.includes('gpt-6.3-astra'));
  assert.ok(inv.args.includes('-c'));
  assert.ok(inv.args.includes('model_reasoning_effort="high"'));
  assert.ok(inv.args.includes('read-only'));
});

// ============================================================================
// REQUIREMENT 3: Nested nonempty synthetic repo from parent & root, automatic
// & manual topology, inventory reconciliation, complete-audit blocking, bounded
// primary scopes, deliberate overlap, full/partial/automated-check/exclusion
// ============================================================================

test('Req 3: nested nonempty repo reconciles route, plan, and report inventories from parent and root across auto and manual topologies, tracks bounded scopes & overlap, distinguishes all coverage modes, and blocks incomplete audit claims', (t) => {
  const { parentDir, nestedRoot } = buildNestedSyntheticRepo(t);
  const env = { HOME: parentDir, USERPROFILE: parentDir, CREW_CONFIG_DIR: path.join(parentDir, '.crew-cfg') };

  // 1. Compare route & audit-plan from PARENT (`cwd=parentDir`, target=`NestedApp`) vs ROOT (`cwd=nestedRoot`, target=`.`)
  const routeFromParent = routeTaskTopology({
    cwd: parentDir,
    taskType: 'audit',
    files: ['NestedApp'],
    env,
  });
  const routeFromRoot = routeTaskTopology({
    cwd: nestedRoot,
    taskType: 'audit',
    env,
  });
  assert.ok(routeFromParent.metrics.repoTotalFiles > 0);
  assert.equal(routeFromParent.metrics.repoTotalFiles, routeFromRoot.metrics.repoTotalFiles);
  assert.equal(routeFromParent.metrics.repoTotalBytes, routeFromRoot.metrics.repoTotalBytes);

  // 2. Manual flat sharded, manual flat --no-shard, and automatic topology MUST all measure non-zero sizing!
  const planParentSharded = planFullCrewAudit({
    name: 'nested-parent',
    host: 'codex',
    cwd: parentDir,
    target: ['NestedApp'],
    personas: ['propellerhead', 'neckbeard', 'edgelord', 'hipster'],
    env,
  });
  const planRootSharded = planFullCrewAudit({
    name: 'nested-root',
    host: 'codex',
    cwd: nestedRoot,
    target: ['.'],
    personas: ['propellerhead', 'neckbeard', 'edgelord', 'hipster'],
    env,
  });
  const planManualNoShard = planFullCrewAudit({
    name: 'nested-noshard',
    host: 'codex',
    cwd: parentDir,
    target: ['NestedApp'],
    personas: ['propellerhead', 'neckbeard'],
    noShard: true,
    env,
  });
  const cliAuto = runCli(
    ['audit-plan', '--name', 'nested-auto', '--host', 'codex', '--architecture', 'auto', '--target', 'NestedApp', '--personas', 'propellerhead,neckbeard', '--cwd', parentDir, '--json'],
    { cwd: parentDir, env }
  );
  assert.equal(cliAuto.ok, true);

  // Zero-sizing MUST NEVER happen on a nonempty repo (even with --no-shard!)
  assert.ok(planParentSharded.workSizing.totalFiles > 0);
  assert.ok(planParentSharded.workSizing.totalBytes > 0);
  assert.equal(planParentSharded.workSizing.totalFiles, planRootSharded.workSizing.totalFiles);
  assert.equal(planParentSharded.workSizing.totalBytes, planRootSharded.workSizing.totalBytes);
  assert.equal(planManualNoShard.workSizing.totalFiles, planParentSharded.workSizing.totalFiles);
  assert.equal(planManualNoShard.workSizing.totalBytes, planParentSharded.workSizing.totalBytes);
  assert.equal(cliAuto.data.workSizing.totalFiles, planParentSharded.workSizing.totalFiles);

  // Bounded primary scopes & deliberate overlap tracking
  assert.ok(planParentSharded.coverageManifest);
  assert.ok(Array.isArray(planParentSharded.coverageManifest.deliberateOverlap));
  assert.ok(planParentSharded.coverageManifest.exclusions.binaryFiles >= 1);
  assert.ok(planParentSharded.coverageManifest.exclusions.dirs.some((d) => d.endsWith('node_modules')));

  // 3. Reconcile route, plan, and report inventories (and detect zero-sizing drift)
  const scan = scanAuditTargetFiles(parentDir, ['NestedApp']);
  const syntheticBoard = [
    '<!-- crew-board:v1 flashmob=nested-parent -->',
    '<!-- post 1 from=coordinator to=all -->',
    'Roster: @propellerhead-audit decompose @neckbeard-audit implement @edgelord-audit audit @hipster-audit experience @propellerhead-postmortem audit @neckbeard-reviewer review @hipster-verifier verify @monitor monitor',
    '<!-- /post -->',
    '<!-- post 2 from=edgelord-audit to=coordinator -->',
    'NO_FINDINGS | Verified session token check.',
    'COVERAGE | file=NestedApp/src/auth/session.js | lines=all | mode=full',
    'COVERAGE | file=NestedApp/src/queue/handoff.js | lines=1-3 | mode=partial',
    'COVERAGE | file=NestedApp/scripts/ci-select.sh | lines=all | mode=automated_check | reason=shellcheck',
    'COVERAGE | file=NestedApp/README.md | lines=all | mode=excluded | reason=docs_out_of_scope',
    'EXECUTION | handle=edgelord-audit | run_id=run-edge-1 | status=completed | requested_model=gpt-6.3-astra | actual_model=gpt-6.3-astra | requested_effort=high | actual_effort=high | independent=true',
    '<!-- /post -->',
    '<!-- post 3 from=propellerhead-audit to=coordinator -->',
    'NO_FINDINGS | Deliberate overlap verification on trust boundary.',
    'COVERAGE | file=NestedApp/src/auth/session.js | lines=all | mode=full',
    'EXECUTION | handle=propellerhead-audit | run_id=run-prop-1 | status=completed | requested_model=gpt-6.3-astra | actual_model=gpt-6.3-astra | requested_effort=high | actual_effort=high | independent=true',
    '<!-- /post -->',
    '<!-- /crew-board -->',
  ].join('\n');

  const covEntries = parseCoverageFromBoard(syntheticBoard, { cwd: parentDir });
  const covSummary = computeCoverageSummary(covEntries, scan.files, ['NestedApp/src/auth/session.js'], { cwd: parentDir });

  // Distinguishes full reads, partial reads, automated checks, exclusions, and deliberate overlap!
  assert.equal(covSummary.fullReadFiles, 1);
  assert.deepEqual(covSummary.fullReadFilePaths, ['NestedApp/src/auth/session.js']);
  assert.equal(covSummary.partialReadFiles, 1);
  assert.deepEqual(covSummary.partialReadFilePaths, ['NestedApp/src/queue/handoff.js']);
  assert.equal(covSummary.automatedCheckCount, 1);
  assert.deepEqual(covSummary.automatedCheckFiles, ['NestedApp/scripts/ci-select.sh']);
  assert.equal(covSummary.excludedCount, 1);
  assert.deepEqual(covSummary.excludedFiles, ['NestedApp/README.md']);
  assert.equal(covSummary.deliberateOverlap.length, 1);
  assert.deepEqual(covSummary.deliberateOverlap[0].agents, ['edgelord-audit', 'propellerhead-audit']);

  const report = aggregateCrewReport({
    boards: [{ content: syntheticBoard }],
    cwd: parentDir,
    target: 'NestedApp',
    plan: planParentSharded,
    route: routeFromParent,
  });

  // Route, plan, and report inventories reconcile cleanly!
  const reconciled = reconcileAuditInventories({
    route: routeFromParent,
    plan: planParentSharded,
    report,
  });
  assert.equal(reconciled.reconciled, true);
  assert.equal(reconciled.discrepancies.length, 0);

  // Zero-sizing anomaly is caught immediately
  const zeroDrift = reconcileAuditInventories({
    route: routeFromParent,
    plan: { workSizing: { totalFiles: 0, totalBytes: 0 } },
    report,
  });
  assert.equal(zeroDrift.reconciled, false);
  assert.ok(zeroDrift.discrepancies.some((d) => d.code === 'ZERO_SIZING_ON_NONEMPTY_REPO'));

  // Complete-audit claim MUST be blocked on uncovered files & missing independent verdicts
  assert.equal(report.completeAuditGate.completeAuditBlocked, true);
  assert.ok(report.completeAuditGate.blockers.some((b) => b.code === 'UNCOVERED_FILES'));
  assert.ok(report.completeAuditGate.blockers.some((b) => b.code === 'MISSING_INDEPENDENT_VERDICTS'));
});

// ============================================================================
// REQUIREMENT 4: Failed launches, solo board notes, replay & resume; separate
// counts (roles, launched, completed, independent verdicts); hostRunId/model/
// effort/scope/status/fallbackReason; no inference from handles; reconcile
// checkpoint, wave, board & telemetry without double counting; suppress
// headline score; preserve open gates
// ============================================================================

test('Req 4: solo board notes, failed launches, replay, and resume keep counts separate, suppress headline score, preserve open gates, and reconcile checkpoint, wave, board, and telemetry without double counting', (t) => {
  const { nestedRoot } = buildNestedSyntheticRepo(t);
  const env = { HOME: nestedRoot, USERPROFILE: nestedRoot, CREW_CONFIG_DIR: path.join(nestedRoot, '.crew-cfg') };

  const plan = planFullCrewAudit({
    name: 'solo-recovery',
    host: 'codex',
    cwd: nestedRoot,
    target: ['.'],
    personas: ['propellerhead', 'neckbeard', 'hipster'],
    env,
  });
  const persisted = persistAuditPlanArtifacts(nestedRoot, plan, { env });
  const boardRel = plan.waves[0].boardPath;
  const boardAbs = path.join(nestedRoot, boardRel);

  // 1. Reproduce failed launch + coordinator posting disclosed solo-reviewer notes under worker handles
  let boardText = fs.readFileSync(boardAbs, 'utf8');
  const nextNum = () => (boardText.match(/<!-- post \d+/g) || []).length + 1;

  boardText = appendBoardPost(
    boardText,
    plan.waves[0].flashmob,
    nextNum(),
    'propellerhead-audit',
    'coordinator',
    [
      'Direct engineering review by one Codex reviewer using the PropellerHead brief. No independent worker.',
      'FINDING | severity=medium | bucket=scalability | likelihood=medium | impact=high | risk=outage | title=Queue handoff race | location=src/queue/handoff.js:3 | evidence=takeBatch splices before flag in probe A1 | recommendation=Set inFlight atomically.',
      'COVERAGE | file=src/queue/handoff.js | lines=all | mode=full',
    ].join('\n')
  );
  boardText = appendBoardPost(
    boardText,
    plan.waves[0].flashmob,
    nextNum(),
    'neckbeard-audit',
    'coordinator',
    [
      'Single-reviewer notes from Codex under the neckbeard brief. No independent worker.',
      'FINDING | severity=low | bucket=usability | likelihood=medium | impact=low | risk=churn | title=Search empty state | location=src/ui/SearchView.jsx:2 | evidence=Empty state skips refresh in probe A2 | recommendation=Refresh empty search state.',
      'COVERAGE | file=src/ui/SearchView.jsx | lines=all | mode=full',
    ].join('\n')
  );
  boardText = appendBoardPost(
    boardText,
    plan.waves[0].flashmob,
    nextNum(),
    'hipster-audit',
    'coordinator',
    formatExecutionLine({
      handle: 'hipster-audit',
      role: 'worker',
      status: 'failed_launch',
      requestedModel: 'gpt-5.5-mini',
      requestedEffort: 'medium',
      scope: ['src/ui/SearchView.jsx'],
      fallbackReason: 'unknown_model:gpt-5.5-mini',
      independent: false,
    })
  );
  fs.writeFileSync(boardAbs, boardText, 'utf8');

  // Verify solo-note detection works on both natural disclosure & structured lines
  assert.equal(isSoloNoteBody('Single-reviewer notes from Codex under the neckbeard brief. No independent worker.'), true);

  // Open gates MUST remain preserved (missing verifiers stay open, readyToLand = false)
  const bAudit = auditBoard({ boardText, plan: plan.waves[0].plan });
  assert.equal(bAudit.readyToLand, false);
  assert.equal(bAudit.gates.verified1to4, false);
  assert.equal(bAudit.missingVerifiers.length, 3);

  // Wave state reflects blocked_launch because hipster-audit recorded failed_launch
  const waveState = computeWaveNextAction({ boardPath: boardRel, plan, cwd: nestedRoot });
  assert.equal(waveState.state, 'blocked_launch');
  assert.equal(waveState.readyToLand, false);
  assert.equal(waveState.missingVerifiers.length, 3);

  // Telemetry backfill MUST NOT infer 3 executed model runs from solo notes / failed launch!
  const backfill1 = backfillTelemetryFromBoards({ cwd: nestedRoot, env, boards: [boardRel] });
  assert.equal(backfill1.modelRunsRecorded, 0);
  // Idempotent replay produces 0 duplicates
  const backfill2 = backfillTelemetryFromBoards({ cwd: nestedRoot, env, boards: [boardRel] });
  assert.equal(backfill2.modelRunsRecorded, 0);

  // Checkpoint keeps solo-note and failed-launch handles out of completedHandles (still pending for independent execution!)
  const cpAfterSolo = saveAuditCheckpoint({ cwd: nestedRoot, name: 'solo-recovery', plan, env });
  assert.equal(cpAfterSolo.completedHandles.length, 0);
  assert.deepEqual(cpAfterSolo.soloNoteHandles.sort(), ['neckbeard-audit', 'propellerhead-audit']);
  assert.deepEqual(cpAfterSolo.failedLaunchHandles, ['hipster-audit']);
  assert.equal(cpAfterSolo.executionAccounting.launchedWorkers, 0);
  assert.equal(cpAfterSolo.executionAccounting.completedWorkers, 0);
  assert.equal(cpAfterSolo.executionAccounting.soloNotes, 2);
  assert.equal(cpAfterSolo.executionAccounting.failedLaunches, 1);
  assert.equal(cpAfterSolo.executionAccounting.independentVerdicts, 0);

  // Report MUST suppress headline score (NEVER show 99/100 Grade A!) and keep counts separated
  const suppressedReport = aggregateCrewReport({
    boards: [boardRel],
    cwd: nestedRoot,
    target: '.',
    plan,
    boardAudits: [bAudit],
    checkpoint: cpAfterSolo,
    telemetrySummary: backfill1,
  });
  assert.equal(suppressedReport.headlineScoreSuppressed, true);
  assert.equal(suppressedReport.readinessScore, null);
  assert.equal(suppressedReport.riskGrade, 'UNSCORED');
  assert.match(suppressedReport.overallPosture, /UNSCORED/);
  assert.match(suppressedReport.executiveSummary.headline, /Headline readiness score suppressed/i);
  assert.equal(suppressedReport.executionAccounting.plannedRoles, 6);
  assert.equal(suppressedReport.executionAccounting.plannedWorkerRoles, 3);
  assert.equal(suppressedReport.executionAccounting.plannedVerifierRoles, 3);
  assert.equal(suppressedReport.executionAccounting.launchedWorkers, 0);
  assert.equal(suppressedReport.executionAccounting.completedWorkers, 0);
  assert.equal(suppressedReport.executionAccounting.soloNotes, 2);
  assert.equal(suppressedReport.executionAccounting.failedLaunches, 1);
  assert.equal(suppressedReport.executionAccounting.independentVerdicts, 0);

  // Renderers & compact JSON keep headline score suppressed (never silently overwrite null with 99/100 or 100/100!)
  const synced = ensureVisualReportConsistent(suppressedReport);
  assert.equal(synced.readinessScore, null);
  assert.equal(synced.riskGrade, 'UNSCORED');
  const md = renderMarkdownReport(suppressedReport);
  assert.ok(md.includes('UNSCORED (suppressed)'));
  assert.ok(!md.includes('null/100'));
  const html = renderHtmlReport(suppressedReport);
  assert.ok(html.includes('UNSCORED'));
  assert.ok(!html.includes('null/100'));
  const svg = renderExecutiveScorecardSvg(suppressedReport);
  assert.ok(svg.includes('UNSCORED'));
  const compactJson = capAggregateReport(suppressedReport, 8192);
  assert.ok(Buffer.byteLength(JSON.stringify(compactJson), 'utf8') <= 8192);
  assert.equal(compactJson.readinessScore, null);
  assert.equal(compactJson.headlineScoreSuppressed, true);
  assert.equal(compactJson.executionAccounting.launchedWorkers, 0);

  // 2. Resume & replay with genuine independent worker + verifier runs tied to hostRunId, model, effort, scope, fallbackReason
  const resumePlan = buildAuditResumePlan({ cwd: nestedRoot, name: 'solo-recovery', env });
  assert.equal(resumePlan.status, 'ready_to_resume');
  assert.equal(resumePlan.completedCount, 0);
  assert.equal(resumePlan.remainingAgentCount, 6);

  // Ingest verified independent worker & verifier posts (and replay identical post to prove zero double counting!)
  const propMember = plan.waves[0].members.find((m) => m.handle === 'propellerhead-audit');
  const propOwnedFiles =
    propMember && Array.isArray(propMember.owns) && propMember.owns.length > 0
      ? propMember.owns
      : ['src/queue/handoff.js'];
  const propCovLines = [...new Set(['src/queue/handoff.js', ...propOwnedFiles])].map(
    (f) => `COVERAGE | file=${f.split(':')[0]} | lines=all | mode=full`
  );
  const propWorkerBody = ['NO_FINDINGS | Independent worker verification complete.', ...propCovLines].join('\n');
  const workerIngest1 = ingestWorkerOutput({
    boardPath: boardRel,
    plan: plan.waves[0].plan,
    from: 'propellerhead-audit',
    to: 'coordinator',
    cwd: nestedRoot,
    body: propWorkerBody,
    executionMeta: {
      role: 'worker',
      hostRunId: 'codex-thread-prop-01',
      status: 'completed',
      requestedModel: 'gpt-5.5-mini',
      actualModel: 'gpt-6.3-astra',
      requestedEffort: 'high',
      actualEffort: 'high',
      scope: propOwnedFiles,
      fallbackReason: 'unknown_model_fallback:gpt-5.5-mini->gpt-6.3-astra',
      independent: true,
    },
  });
  assert.equal(workerIngest1.appended, true);

  // Replay identical post -> deduplicated!
  const workerReplay = ingestWorkerOutput({
    boardPath: boardRel,
    plan: plan.waves[0].plan,
    from: 'propellerhead-audit',
    to: 'coordinator',
    cwd: nestedRoot,
    body: propWorkerBody,
    executionMeta: {
      role: 'worker',
      hostRunId: 'codex-thread-prop-01',
      status: 'completed',
      requestedModel: 'gpt-5.5-mini',
      actualModel: 'gpt-6.3-astra',
      requestedEffort: 'high',
      actualEffort: 'high',
      scope: propOwnedFiles,
      fallbackReason: 'unknown_model_fallback:gpt-5.5-mini->gpt-6.3-astra',
      independent: true,
    },
  });
  assert.equal(workerReplay.appended, false);

  // Independent verifier posts APPROVED with distinct hostRunId
  const verifierIngest = ingestWorkerOutput({
    boardPath: boardRel,
    plan: plan.waves[0].plan,
    from: 'propellerhead-postmortem',
    to: 'propellerhead-audit',
    cwd: nestedRoot,
    body: 'APPROVED | Independently verified src/queue/handoff.js findings and coverage.',
    executionMeta: {
      role: 'verifier',
      hostRunId: 'codex-thread-ver-01',
      status: 'completed',
      requestedModel: 'gpt-6.3-astra',
      actualModel: 'gpt-6.3-astra',
      requestedEffort: 'high',
      actualEffort: 'high',
      scope: ['src/queue/handoff.js'],
      verdict: 'pass',
      verifierFor: 'propellerhead-audit',
      independent: true,
    },
  });
  assert.equal(verifierIngest.appended, true);

  // Re-run accounting, checkpoint, and telemetry backfill -> counts reconcile accurately without double counting!
  const updatedBoardText = fs.readFileSync(boardAbs, 'utf8');
  const parsedExecs = parseExecutionLinesFromBody(updatedBoardText);
  const propExec = parsedExecs.find((r) => r.hostRunId === 'codex-thread-prop-01');
  assert.ok(propExec);
  assert.equal(propExec.requestedModel, 'gpt-5.5-mini');
  assert.equal(propExec.actualModel, 'gpt-6.3-astra');
  assert.equal(propExec.actualEffort, 'high');
  assert.equal(propExec.fallbackReason, 'unknown_model_fallback:gpt-5.5-mini->gpt-6.3-astra');

  const cpAfterResume = saveAuditCheckpoint({ cwd: nestedRoot, name: 'solo-recovery', plan, env });
  assert.ok(cpAfterResume.completedHandles.includes('propellerhead-audit'));
  assert.ok(cpAfterResume.completedHandles.includes('propellerhead-postmortem'));
  assert.equal(cpAfterResume.executionAccounting.launchedWorkers, 1);
  assert.equal(cpAfterResume.executionAccounting.completedWorkers, 1);
  assert.equal(cpAfterResume.executionAccounting.independentVerdicts, 1);

  // Telemetry backfill records ONLY the 1 verified launched worker (never the solo note or failed launch) and replay stays idempotent
  const backfillAfterResume1 = backfillTelemetryFromBoards({ cwd: nestedRoot, env, boards: [boardRel] });
  assert.equal(backfillAfterResume1.modelRunsRecorded, 1);
  const backfillAfterResume2 = backfillTelemetryFromBoards({ cwd: nestedRoot, env, boards: [boardRel] });
  assert.equal(backfillAfterResume2.modelRunsRecorded, 1);

  // Self-verification with same hostRunId is rejected by computeExecutionAccounting
  const selfVerifyCheck = computeExecutionAccounting({
    plan,
    executionRecords: [
      {
        flashmob: plan.waves[0].flashmob,
        handle: 'propellerhead-audit',
        role: 'worker',
        hostRunId: 'same-run-123',
        status: 'completed',
        independent: true,
      },
      {
        flashmob: plan.waves[0].flashmob,
        handle: 'propellerhead-postmortem',
        role: 'verifier',
        hostRunId: 'same-run-123',
        status: 'completed',
        verdict: 'pass',
        verifierFor: 'propellerhead-audit',
        independent: true,
      },
    ],
  });
  assert.equal(selfVerifyCheck.launchedWorkers, 1);
  assert.equal(selfVerifyCheck.completedWorkers, 1);
  assert.equal(selfVerifyCheck.independentVerdicts, 0, 'same hostRunId cannot count as an independent verdict');
});

test('Req 1C / 2B / 3B: upgrade path detects stale Codex models without mutating config, cross-provider verifier is preferred when authorized, and manual funnel/flat/auto reconcile on nested repo from parent and root', async (t) => {
  // 1. Upgrade path (`checkAndMaybeAutoUpdate`) surfaces stale Codex model warnings without editing user config
  const staleHome = createIsolatedHome(t, 'cfm-upgrade-stale-');
  const codexRoot = setupCodexHome(staleHome, {
    configToml: 'model = "gpt-6.3-astra"\n[agents]\ndefault_subagent_model = "gpt-5.5-mini"\n',
  });
  const env = {
    HOME: staleHome,
    USERPROFILE: staleHome,
    CODEX_HOME: codexRoot,
    CREW_CONFIG_DIR: path.join(staleHome, '.crew-cfg'),
    CREW_HARNESS: 'codex',
  };
  const upgradeRes = await checkAndMaybeAutoUpdate({
    env,
    force: true,
    harness: 'codex',
    fetchLatest: async () => ({ ok: true, version: '99.0.0' }),
    applyUpdate: async () => ({ ok: true, method: 'mock-upgrade', installedVersion: '99.0.0' }),
    updatePersonasFn: async () => ({ checkedCount: 0, updated: [] }),
  });
  assert.equal(upgradeRes.ok, true);
  assert.equal(upgradeRes.updated, true);
  assert.equal(upgradeRes.staleHostModels.length, 1);
  assert.equal(upgradeRes.staleHostModels[0].model, 'gpt-5.5-mini');
  assert.ok(Array.isArray(upgradeRes.hostModelWarnings) && upgradeRes.hostModelWarnings.length > 0);
  const tomlStillUntouched = fs.readFileSync(path.join(codexRoot, 'config.toml'), 'utf8');
  assert.ok(tomlStillUntouched.includes('default_subagent_model = "gpt-5.5-mini"'));

  // 2. Cross-provider verifier selection when an authorized independent provider model exists
  const multiProviderCaps = discoverHostCapabilities({
    host: 'codex',
    capabilitiesLoader: () => ({
      source: 'multi_provider_fixture',
      models: [
        ...SYNTHETIC_LIVE_MODELS_CACHE.models,
        {
          slug: 'claude-opus-4.6',
          provider: 'anthropic',
          visibility: 'list',
          priority: 1,
          default_reasoning_level: 'high',
          supported_reasoning_levels: [{ effort: 'medium' }, { effort: 'high' }, { effort: 'max' }],
          input_modalities: ['text', 'image'],
        },
      ],
    }),
  });
  const workerPolicy = selectRoleExecutionPolicy({
    host: 'codex',
    personaId: 'neckbeard',
    role: 'implement',
    kind: 'worker',
    writes: true,
    taskClass: 'bounded',
    capabilities: multiProviderCaps,
  });
  const crossVerifier = selectRoleExecutionPolicy({
    host: 'codex',
    personaId: 'neckbeard',
    role: 'review',
    kind: 'verifier',
    writes: false,
    taskClass: 'reasoning',
    capabilities: multiProviderCaps,
    workerPolicy,
  });
  assert.equal(workerPolicy.requested.provider, 'openai');
  assert.equal(crossVerifier.requested.provider, 'anthropic');
  assert.equal(crossVerifier.requested.model, 'claude-opus-4.6');
  assert.equal(crossVerifier.verifierRules.providerIndependence, 'cross_provider');
  assert.equal(crossVerifier.verifierRules.sameProviderLimitation, null);

  // 3. Manual funnel vs manual flat vs auto on nested synthetic repo from BOTH parent and root
  const { parentDir, nestedRoot } = buildNestedSyntheticRepo(t);
  const repoEnv = { HOME: parentDir, USERPROFILE: parentDir, CREW_CONFIG_DIR: path.join(parentDir, '.crew-cfg') };
  const funnelFromParent = runCli(
    ['audit-plan', '--name', 'funnel-parent', '--host', 'codex', '--architecture', 'funnel', '--target', 'NestedApp', '--cwd', parentDir, '--json'],
    { cwd: parentDir, env: repoEnv }
  );
  const funnelFromRoot = runCli(
    ['audit-plan', '--name', 'funnel-root', '--host', 'codex', '--architecture', 'funnel', '--cwd', nestedRoot, '--json'],
    { cwd: nestedRoot, env: repoEnv }
  );
  const flatFromParent = runCli(
    ['audit-plan', '--name', 'flat-parent', '--host', 'codex', '--architecture', 'flat', '--target', 'NestedApp', '--cwd', parentDir, '--json'],
    { cwd: parentDir, env: repoEnv }
  );
  assert.equal(funnelFromParent.ok, true);
  assert.equal(funnelFromRoot.ok, true);
  assert.equal(flatFromParent.ok, true);
  assert.equal(funnelFromParent.data.stage0Summary.totalFiles, funnelFromRoot.data.stage0Summary.totalFiles);
  assert.equal(funnelFromParent.data.stage0Summary.totalBytes, funnelFromRoot.data.stage0Summary.totalBytes);
  assert.equal(funnelFromParent.data.stage0Summary.totalFiles, flatFromParent.data.workSizing.totalFiles);
  assert.equal(funnelFromParent.data.stage0Summary.totalBytes, flatFromParent.data.workSizing.totalBytes);

  const rec = reconcileAuditInventories({
    plan: funnelFromParent.data,
    report: { coverage: { totalFiles: flatFromParent.data.workSizing.totalFiles, totalBytes: flatFromParent.data.workSizing.totalBytes } },
  });
  assert.equal(rec.reconciled, true);
});

// ============================================================================
// RELEASE CRITERIA 1–5 (Codex / CrewFlashMob Gap Analysis Supplement):
// 1. Original-scope sign-off (partial pairs, unrelated narrower boards, full sign-off)
// 2. Cross-wave immutable assignment identity & worker revision invalidation
// 3. Score & grade suppression across JSON, MD, HTML, SVG, and HQ dashboard archive
// 4. End-to-end public CLI + mock host lifecycle across 1, 4, and 8 slots with
//    interrupt/resume, unknown-model fallback propagated to runWorker, and clamped concurrency
// 5. Missing catalog unknown state & canonical Codex config unification
// ============================================================================

test('RC1 & RC3: partial worker/verifier pairs, unrelated narrower boards, empty reports, and unread inputs block sign-off and withhold scores across JSON, MD, HTML, SVG, and HQ dashboard archives', (t) => {
  const { archiveCrewReport, loadArchivedReport, compareReportSnapshots } = require('../lib/hq-reports');
  const { renderCrewHqDashboardHtml } = require('../lib/hq-dashboard');
  const dir = createIsolatedHome(t, 'cfm-rc1-rc3-');
  const cfgDir = path.join(dir, '.crew-cfg');
  fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', 'one.js'), 'export const n = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'app', 'two.js'), 'export const m = 2;\n', 'utf8');
  const env = { HOME: dir, USERPROFILE: dir, CREW_CONFIG_DIR: cfgDir };

  // 1. Empty board via public CLI `plan` + `report` -> score null, NO 100/100 or Grade A anywhere
  const planCli = runCli(['plan', '--json'], {
    cwd: dir,
    env,
    readStdin: () => JSON.stringify({
      host: 'codex',
      name: 'empty-scope',
      slices: [
        { id: 'reader', lane: 'decompose', summary: 'Review app/one.js', owns: ['app/one.js'], writes: false, doneWhen: 'Post findings' },
      ],
    }),
  });
  assert.equal(planCli.ok, true);
  assert.ok(planCli.data.dispatchSchedule, 'public CLI plan must emit dispatchSchedule for Codex');
  assert.ok(planCli.data.members.find((m) => m.kind === 'worker').executionPolicy, 'public CLI plan must emit executionPolicy for Codex');

  fs.mkdirSync(path.join(dir, 'fixture'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'fixture', 'plan.json'), JSON.stringify(planCli.data, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'fixture', 'board.md'), planCli.data.board, 'utf8');

  const emptyRepCli = runCli(
    ['report', '--cwd', dir, '--boards', 'fixture/board.md', '--target', 'app', '--out', 'fixture/report.md', '--html', 'fixture/report.html', '--no-remediation', '--json'],
    { cwd: dir, env }
  );
  assert.equal(emptyRepCli.ok, true);
  assert.equal(emptyRepCli.data.readinessScore, null);
  assert.equal(emptyRepCli.data.riskGrade, 'UNSCORED');
  assert.equal(emptyRepCli.data.headlineScoreSuppressed, true);
  assert.equal(emptyRepCli.data.completeAuditGate.completeAuditAllowed, false);

  const emptyMd = fs.readFileSync(path.join(dir, 'fixture', 'report.md'), 'utf8');
  assert.ok(!/\b100\/100\b/.test(emptyMd), 'empty Markdown report must not display 100/100');
  assert.ok(!/\bGrade A\b/.test(emptyMd), 'empty Markdown report must not display Grade A');
  assert.ok(!/\|\s*Healthy\s*\|/.test(emptyMd), 'empty Markdown bucket table must not display Healthy');
  assert.ok(!/\|\s*\*\*[^|]+\*\*\s*\|\s*Low\s*\|/.test(emptyMd), 'empty Markdown org risk table must not display Low posture');
  const emptyHtml = fs.readFileSync(path.join(dir, 'fixture', 'report.html'), 'utf8');
  assert.ok(!/\b100\/100\b/.test(emptyHtml), 'empty HTML report must not display 100/100');
  assert.ok(!/\b0\s*\/\s*100\b/.test(emptyHtml), 'empty HTML report must not display 0 / 100');
  assert.ok(!/\bGrade A\b/.test(emptyHtml), 'empty HTML report must not display Grade A');
  assert.ok(!/Score 100\/100/.test(emptyHtml), 'empty HTML SVGs must not display Score 100/100');
  assert.ok(!/application posture is healthy/i.test(emptyHtml), 'empty HTML risk matrix must not claim healthy posture');
  assert.ok(!/>Healthy</.test(emptyHtml), 'empty HTML scorecard must not display Healthy bucket pills');

  // HQ dashboard archived snapshot, human CLI text, all SVG visuals, and dashboard HTML preserve UNSCORED / null readiness
  const emptyAgg = aggregateCrewReport({ boards: ['fixture/board.md'], cwd: dir, target: 'app', env });
  assert.ok(emptyAgg.buckets.every((b) => b.readinessScore === null && b.posture === 'UNSCORED'));
  assert.ok(emptyAgg.orgRisks.every((r) => r.posture === 'UNSCORED'));
  assert.equal(emptyAgg.basePosture, 'UNSCORED');
  assert.equal(emptyAgg.riskSurface.remediationRoi.projectedReadinessScore, null);
  assert.equal(emptyAgg.riskSurface.remediationRoi.projectedRiskGrade, 'UNSCORED');
  const emptyHuman = formatAggregateReportHuman(emptyAgg);
  assert.ok(!/\b100\/100\b|\bnull\/100\b|\bGrade A\b|\(Healthy\)/.test(emptyHuman), 'human CLI output must suppress scores and healthy verdicts');
  const emptySvgs = renderExecutiveSvgBundle(emptyAgg, 'light');
  assert.ok(emptySvgs['risk-scorecard.svg'].includes('UNSCORED'));
  assert.ok(emptySvgs['risk-scorecard.svg'].includes('WITHHELD'));
  assert.ok(!/0 \/ 100|>Healthy</.test(emptySvgs['risk-scorecard.svg']));
  assert.ok(emptySvgs['org-risk-map.svg'].includes('Score UNSCORED'));
  assert.ok(!/Score 100\/100|>Low</.test(emptySvgs['org-risk-map.svg']));
  assert.ok(emptySvgs['remediation-roi.svg'].includes('SCORE WITHHELD'));
  assert.ok(!/UNSCORED \(100\)|Low Risk/.test(emptySvgs['remediation-roi.svg']));
  assert.ok(!/application posture is healthy/i.test(emptySvgs['risk-matrix.svg']));

  const archivedEmpty = archiveCrewReport(emptyAgg, { env, cwd: dir, project: 'empty-scope', forceNew: true });
  const loadedEmpty = loadArchivedReport(path.join(cfgDir, 'telemetry'), archivedEmpty.report.reportId);
  assert.equal(loadedEmpty.readinessScore, null);
  assert.equal(loadedEmpty.overallRiskScore, null);
  assert.equal(loadedEmpty.riskGrade, 'UNSCORED');
  assert.equal(loadedEmpty.headlineScoreSuppressed, true);
  assert.ok(Object.values(loadedEmpty.bucketScores).every((b) => b.readinessScore === null && b.riskScore === null));
  const emptyCmp = compareReportSnapshots(loadedEmpty, loadedEmpty);
  assert.equal(emptyCmp.readinessAfter, null);
  assert.equal(emptyCmp.readinessScoreDelta, null);
  assert.equal(emptyCmp.riskScoreDelta, null);
  const hqHtml = renderCrewHqDashboardHtml({ reports: [loadedEmpty], projects: [], portfolio: {} });
  assert.ok(hqHtml.includes('UNSCORED'));
  assert.equal(renderExecutiveScorecardSvg(emptyAgg).includes('UNSCORED'), true);

  // 2. Partial pair (1 of 2 workers & verifiers done) with ALL files covered and omitted boardAudits -> MUST block & withhold score!
  const twoPairPlan = {
    name: 'two-slices',
    workSizing: { totalFiles: 2, totalBytes: 40 },
    members: [
      { handle: 'first', kind: 'worker', owns: ['app/one.js'] },
      { handle: 'second', kind: 'worker', owns: ['app/two.js'] },
      { handle: 'check-one', kind: 'verifier', checks: ['first'] },
      { handle: 'check-two', kind: 'verifier', checks: ['second'] },
    ],
  };
  const allRecords = twoPairPlan.members.map((m, i) => ({
    flashmob: 'two-slices',
    handle: m.handle,
    role: m.kind,
    status: 'completed',
    independent: true,
    hostRunId: `rc1-run-${i}`,
    ...(m.checks ? { verdict: 'approved', verifierFor: m.checks[0] } : {}),
  }));
  const coveredBoard = [
    '<!-- crew-board:v1 flashmob=two-slices -->',
    '<!-- post 1 from=coordinator to=all -->',
    'Roster: @first decompose @second implement @check-one audit @check-two review',
    '<!-- /post -->',
    '<!-- post 2 from=first to=coordinator -->',
    'NO_FINDINGS',
    'COVERAGE | file=app/one.js | lines=all | mode=full',
    'COVERAGE | file=app/two.js | lines=all | mode=full',
    '<!-- /post -->',
    '<!-- /crew-board -->',
  ].join('\n');

  const partialCovered = aggregateCrewReport({
    cwd: dir,
    target: 'app',
    boards: [{ content: coveredBoard }],
    plan: twoPairPlan,
    executionRecords: [allRecords[0], allRecords[2]],
    checkpoint: { status: 'planned', pendingHandles: ['second', 'check-two'], completedHandles: ['first', 'check-one'] },
    requireVerificationEvidence: true,
    env,
  });
  assert.equal(partialCovered.completeAuditGate.completeAuditAllowed, false);
  assert.equal(partialCovered.readinessScore, null);
  assert.equal(partialCovered.headlineScoreSuppressed, true);
  assert.ok(partialCovered.completeAuditGate.blockers.some((b) => b.code === 'INCOMPLETE_WORKERS'));
  assert.ok(partialCovered.completeAuditGate.blockers.some((b) => b.code === 'MISSING_INDEPENDENT_VERDICTS'));
  assert.ok(partialCovered.completeAuditGate.blockers.some((b) => b.code === 'INCOMPLETE_CHECKPOINT'));

  // 3. Unrelated narrower board cannot satisfy parent plan scope -> SCOPE_MISMATCH blocks sign-off
  const unrelatedBoard = [
    '<!-- crew-board:v1 flashmob=targeted-mini-review -->',
    '<!-- post 1 from=coordinator to=all -->',
    'Roster: @mini-worker decompose @mini-checker audit',
    '<!-- /post -->',
    '<!-- post 2 from=mini-worker to=coordinator -->',
    'NO_FINDINGS',
    'COVERAGE | file=app/one.js | lines=all | mode=full',
    'COVERAGE | file=app/two.js | lines=all | mode=full',
    'EXECUTION | handle=mini-worker | role=worker | run_id=mini-1 | status=completed | independent=true',
    '<!-- /post -->',
    '<!-- post 3 from=mini-checker to=mini-worker -->',
    'APPROVED',
    'EXECUTION | handle=mini-checker | role=verifier | run_id=mini-2 | status=completed | independent=true | verdict=pass | verifier_for=mini-worker',
    '<!-- /post -->',
    '<!-- /crew-board -->',
  ].join('\n');
  const substitutedScope = aggregateCrewReport({
    cwd: dir,
    target: 'app',
    boards: [{ content: unrelatedBoard }],
    plan: twoPairPlan,
    requireVerificationEvidence: true,
    env,
  });
  assert.equal(substitutedScope.completeAuditGate.completeAuditAllowed, false);
  assert.equal(substitutedScope.readinessScore, null);
  assert.ok(substitutedScope.completeAuditGate.blockers.some((b) => b.code === 'SCOPE_MISMATCH'));

  // 3b. Public CLI `report --plan ... --checkpoint ...` with unrelated narrower approved board, partial read range, and stale checkpoint
  fs.writeFileSync(path.join(dir, 'fixture', 'two-pair-plan.json'), JSON.stringify(twoPairPlan, null, 2), 'utf8');
  fs.writeFileSync(path.join(dir, 'fixture', 'unrelated-board.md'), unrelatedBoard, 'utf8');
  fs.writeFileSync(
    path.join(dir, 'fixture', 'stale-checkpoint.json'),
    JSON.stringify({ status: 'planned', pendingHandles: ['second', 'check-two'], completedHandles: ['first', 'check-one'] }, null, 2),
    'utf8'
  );
  const cliSubstituted = runCli(
    [
      'report',
      '--cwd', dir,
      '--boards', 'fixture/unrelated-board.md',
      '--plan', 'fixture/two-pair-plan.json',
      '--checkpoint', 'fixture/stale-checkpoint.json',
      '--target', 'app',
      '--out', 'fixture/sub-report.md',
      '--html', 'fixture/sub-report.html',
      '--no-remediation',
      '--json',
    ],
    { cwd: dir, env }
  );
  assert.equal(cliSubstituted.ok, true);
  assert.equal(cliSubstituted.data.completeAuditGate.completeAuditAllowed, false);
  assert.equal(cliSubstituted.data.readinessScore, null);
  assert.equal(cliSubstituted.data.riskGrade, 'UNSCORED');
  assert.ok(!/\b100\/100\b|\bGrade A\b/.test(fs.readFileSync(path.join(dir, 'fixture', 'sub-report.md'), 'utf8')));
  assert.ok(!/\b100\/100\b|\bGrade A\b/.test(fs.readFileSync(path.join(dir, 'fixture', 'sub-report.html'), 'utf8')));

  // 3c. Partial line-range read on a multi-line file MUST stay incomplete and suppress score
  fs.writeFileSync(path.join(dir, 'app', 'one.js'), 'export const n = 1;\nexport const n2 = 2;\nexport const n3 = 3;\nexport const n4 = 4;\n', 'utf8');
  const partialRangeBoard = [
    '<!-- crew-board:v1 flashmob=two-slices -->',
    '<!-- post 1 from=coordinator to=all -->',
    'Roster: @first decompose @second implement @check-one audit @check-two review',
    '<!-- /post -->',
    '<!-- post 2 from=first to=coordinator -->',
    'NO_FINDINGS',
    'COVERAGE | file=app/one.js | lines=1-1 | mode=full',
    'COVERAGE | file=app/two.js | lines=all | mode=full',
    '<!-- /post -->',
    '<!-- /crew-board -->',
  ].join('\n');
  const partialRangeReport = aggregateCrewReport({
    cwd: dir,
    target: 'app',
    boards: [{ content: partialRangeBoard }],
    plan: twoPairPlan,
    executionRecords: allRecords,
    checkpoint: { status: 'completed', pendingHandles: [], completedHandles: ['first', 'second', 'check-one', 'check-two'] },
    requireVerificationEvidence: true,
    env,
  });
  assert.equal(partialRangeReport.completeAuditGate.completeAuditAllowed, false);
  assert.equal(partialRangeReport.readinessScore, null);
  assert.equal(partialRangeReport.riskGrade, 'UNSCORED');
  assert.ok(partialRangeReport.coverage.partialReadFiles >= 1);
  // Restore one-line file for step 4 full sign-off check
  fs.writeFileSync(path.join(dir, 'app', 'one.js'), 'export const n = 1;\n', 'utf8');

  // 4. Full scope + all 4 receipts + complete checkpoint + full coverage -> allowed & scored!
  const fullSignoff = aggregateCrewReport({
    cwd: dir,
    target: 'app',
    boards: [{ content: coveredBoard }],
    plan: twoPairPlan,
    executionRecords: allRecords,
    checkpoint: { status: 'completed', pendingHandles: [], completedHandles: ['first', 'second', 'check-one', 'check-two'] },
    requireVerificationEvidence: true,
    env,
  });
  assert.equal(fullSignoff.completeAuditGate.completeAuditAllowed, true);
  assert.equal(fullSignoff.headlineScoreSuppressed, false);
  assert.equal(fullSignoff.readinessScore, 100);
});

test('RC2: reused verifier handles across waves stay isolated on resume, replays are idempotent, and a newer worker revision invalidates prior approval', (t) => {
  const dir = createIsolatedHome(t, 'cfm-rc2-resume-');
  fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', 'one.js'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'app', 'two.js'), 'export const b = 2;\n', 'utf8');
  const env = { HOME: dir, USERPROFILE: dir, CREW_CONFIG_DIR: path.join(dir, '.crew-cfg') };

  const writeRel = (rel, text) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text, 'utf8');
  };

  const w1BoardPath = 'synthetic/reused-w1/board.md';
  const w2BoardPath = 'synthetic/reused-w2/board.md';
  writeRel(
    w1BoardPath,
    [
      '<!-- crew-board:v1 flashmob=reused-w1 -->',
      '<!-- post 1 from=coordinator to=all -->',
      'Roster: @reader-1 implement @reviewer review',
      '<!-- /post -->',
      '<!-- post 2 from=reader-1 to=coordinator -->',
      'NO_FINDINGS',
      'COVERAGE | file=app/one.js | lines=all | mode=full',
      'EXECUTION | handle=reader-1 | role=worker | run_id=w1-r1 | status=completed | independent=true',
      '<!-- /post -->',
      '<!-- post 3 from=reviewer to=coordinator -->',
      'APPROVED',
      'EXECUTION | handle=reviewer | role=verifier | run_id=w1-v1 | status=completed | independent=true | verdict=approved | verifier_for=reader-1',
      '<!-- /post -->',
      '<!-- /crew-board -->',
    ].join('\n')
  );
  writeRel(
    w2BoardPath,
    [
      '<!-- crew-board:v1 flashmob=reused-w2 -->',
      '<!-- post 1 from=coordinator to=all -->',
      'Roster: @reader-2 implement @reviewer review',
      '<!-- /post -->',
      '<!-- post 2 from=reader-2 to=coordinator -->',
      'NO_FINDINGS',
      'COVERAGE | file=app/two.js | lines=all | mode=full',
      'EXECUTION | handle=reader-2 | role=worker | run_id=w2-r2 | status=completed | independent=true',
      '<!-- /post -->',
      '<!-- /crew-board -->',
    ].join('\n')
  );

  const plan = {
    name: 'reused-verifier-audit',
    architecture: 'funnel',
    host: 'codex',
    waves: [
      {
        wave: 1,
        flashmob: 'reused-w1',
        boardPath: w1BoardPath,
        members: [
          { kind: 'worker', handle: 'reader-1', owns: ['app/one.js'], brief: 'Read one.js' },
          { kind: 'verifier', handle: 'reviewer', checks: ['reader-1'], owns: ['app/one.js'], brief: 'Verify wave 1' },
        ],
      },
      {
        wave: 2,
        flashmob: 'reused-w2',
        boardPath: w2BoardPath,
        members: [
          { kind: 'worker', handle: 'reader-2', owns: ['app/two.js'], brief: 'Read two.js' },
          { kind: 'verifier', handle: 'reviewer', checks: ['reader-2'], owns: ['app/two.js'], brief: 'Verify wave 2' },
        ],
      },
    ],
    boardPaths: [w1BoardPath, w2BoardPath],
  };
  writeRel('synthetic/reused-plan.json', JSON.stringify(plan, null, 2));

  // Wave 1 reviewer posted, Wave 2 reviewer did NOT -> Wave 2 MUST remain pending!
  const resume1 = buildAuditResumePlan({ cwd: dir, env, planPath: 'synthetic/reused-plan.json' });
  assert.equal(resume1.status, 'ready_to_resume');
  assert.equal(resume1.completedCount, 3);
  assert.equal(resume1.remainingAgentCount, 1);
  assert.equal(resume1.skippedCompletedMembers.some((m) => m.wave === 2 && m.handle === 'reviewer'), false);
  assert.equal(resume1.waves.length, 1);
  assert.equal(resume1.waves[0].wave, 2);
  assert.equal(resume1.waves[0].members[0].handle, 'reviewer');
  assert.ok(resume1.waves[0].members[0].assignmentId.includes(':w2:verifier:reviewer'));

  // Replaying an identical Wave 1 worker + verifier receipt MUST be idempotent (no double count, Wave 2 stays pending)
  const w1Replayed = appendBoardPost(
    fs.readFileSync(path.join(dir, w1BoardPath), 'utf8'),
    'reused-w1',
    4,
    'reviewer',
    'coordinator',
    [
      'APPROVED',
      'EXECUTION | handle=reviewer | role=verifier | run_id=w1-v1 | status=completed | independent=true | verdict=approved | verifier_for=reader-1',
    ].join('\n')
  );
  fs.writeFileSync(path.join(dir, w1BoardPath), w1Replayed, 'utf8');
  const resumeAfterReplay = buildAuditResumePlan({ cwd: dir, env, planPath: 'synthetic/reused-plan.json' });
  assert.equal(resumeAfterReplay.status, 'ready_to_resume');
  assert.equal(resumeAfterReplay.completedCount, 3);
  assert.equal(resumeAfterReplay.remainingAgentCount, 1);
  assert.equal(resumeAfterReplay.waves[0].wave, 2);
  assert.equal(resumeAfterReplay.waves[0].members[0].handle, 'reviewer');
  const replayAccounting = computeExecutionAccounting({
    plan,
    boards: [
      parseBoard(w1Replayed),
      parseBoard(fs.readFileSync(path.join(dir, w2BoardPath), 'utf8')),
    ],
    executionRecords: [
      { flashmob: 'reused-w1', handle: 'reviewer', role: 'verifier', hostRunId: 'w1-v1', status: 'completed', independent: true, verdict: 'approved', verifierFor: 'reader-1' },
      { flashmob: 'reused-w1', handle: 'reviewer', role: 'verifier', hostRunId: 'w1-v1', status: 'completed', independent: true, verdict: 'approved', verifierFor: 'reader-1' },
    ],
    requireVerificationEvidence: true,
  });
  assert.equal(replayAccounting.completedWorkers, 2);
  assert.equal(replayAccounting.independentVerdicts, 1);

  // Now reader-1 posts a NEW revision on Wave 1 AFTER post 4's approval -> Wave 1 reviewer approval MUST be invalidated!
  const w1Updated = appendBoardPost(
    fs.readFileSync(path.join(dir, w1BoardPath), 'utf8'),
    'reused-w1',
    5,
    'reader-1',
    'coordinator',
    [
      'FINDING | severity=medium | bucket=engineering | risk=defect | title=Revised finding | location=app/one.js:1 | evidence=Updated after review | recommendation=Fix export',
      'COVERAGE | file=app/one.js | lines=all | mode=full',
      'EXECUTION | handle=reader-1 | role=worker | run_id=w1-r1-rev2 | status=completed | independent=true',
    ].join('\n')
  );
  fs.writeFileSync(path.join(dir, w1BoardPath), w1Updated, 'utf8');

  const resumeAfterRevision = buildAuditResumePlan({ cwd: dir, env, planPath: 'synthetic/reused-plan.json' });
  assert.equal(resumeAfterRevision.status, 'ready_to_resume');
  assert.equal(resumeAfterRevision.completedCount, 2);
  assert.equal(resumeAfterRevision.remainingAgentCount, 2);
  assert.ok(Array.isArray(resumeAfterRevision.invalidatedVerifications) && resumeAfterRevision.invalidatedVerifications.length === 1);
  assert.equal(resumeAfterRevision.waves[0].wave, 1);
  assert.equal(resumeAfterRevision.waves[0].members[0].handle, 'reviewer');
  assert.equal(resumeAfterRevision.waves[0].members[0].resumeState, 'reverify_after_worker_revision');
});

test('RC4 & RC5: public CLI funnel emits policies/schedules, fallback model reaches runWorker, explicit concurrency clamps across 1/4/8 slots with identical completed scope, and missing catalog reports unknown state', async (t) => {
  const dir = createIsolatedHome(t, 'cfm-rc4-rc5-');
  const codexHome = path.join(dir, '.codex');
  fs.mkdirSync(codexHome, { recursive: true });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  for (let i = 1; i <= 6; i += 1) {
    fs.writeFileSync(path.join(dir, 'src', `mod${i}.js`), `export const v${i} = ${i};\n`, 'utf8');
  }
  const env = { HOME: dir, USERPROFILE: dir, CODEX_HOME: codexHome, CREW_CONFIG_DIR: path.join(dir, '.crew-cfg') };

  // Missing catalog is an unknown state (NOT ok: true!)
  fs.writeFileSync(path.join(codexHome, 'config.toml'), '[agents]\nmax_concurrent_threads_per_session = 4\ndefault_subagent_model = "gpt-5.5-mini"\n', 'utf8');
  const missingHealth = inspectHostModelHealth({ host: 'codex', env, home: dir, cwd: dir });
  assert.equal(missingHealth.catalogAvailable, false);
  assert.equal(missingHealth.ok, null);
  assert.equal(missingHealth.status, 'unknown');
  assert.ok(missingHealth.warnings.some((w) => w.code === 'CODEX_CATALOG_UNAVAILABLE'));

  // Public CLI `audit-plan --architecture funnel --write-artifacts` emits policies & schedules on disk
  fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify(SYNTHETIC_LIVE_MODELS_CACHE, null, 2), 'utf8');
  const funnelCli = runCli(
    ['audit-plan', '--name', 'rc4-funnel', '--host', 'codex', '--architecture', 'funnel', '--target', 'src', '--personas', 'propellerhead,neckbeard', '--write-artifacts', '--cwd', dir, '--json'],
    { cwd: dir, env }
  );
  assert.equal(funnelCli.ok, true);
  const diskFunnelPlan = JSON.parse(fs.readFileSync(path.join(dir, '.crew/audit/rc4-funnel/plan.json'), 'utf8'));
  assert.equal(diskFunnelPlan.stage1.waves.filter((w) => w.dispatchSchedule).length, diskFunnelPlan.stage1.waves.length);
  assert.ok(diskFunnelPlan.stage1.waves.flatMap((w) => w.members).every((m) => Boolean(m.executionPolicy)));
  assert.ok(diskFunnelPlan.stage1.waves.flatMap((w) => w.members).every((m) => Boolean(m.assignmentId)));

  // Run 6 slices across 1, 4, and 8 configured host slots with explicit concurrency=8 and one unknown-model fallback
  const completedScopesBySlotCap = [];
  for (const slotCap of [1, 4, 8]) {
    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
      `[agents]\nmax_concurrent_threads_per_session = ${slotCap}\nmax_depth = 1\ndefault_subagent_model = "gpt-5.5-mini"\n`,
      'utf8'
    );
    const workers = Array.from({ length: 6 }, (_, i) => ({ handle: `slice-${i + 1}`, owns: [`src/mod${i + 1}.js`] }));
    let active = 0;
    let peak = 0;
    const dispatched = [];
    const res = await runWaveWithCanary({
      workers,
      harness: 'codex',
      noCanary: true,
      concurrency: 8, // explicit request MUST be clamped by slotCap!
      env,
      home: dir,
      cwd: dir,
      requestedModel: 'gpt-5.5-mini',
      taskClass: 'bounded',
      effort: 'medium',
      writes: false,
      refreshCapabilities: async () => SYNTHETIC_LIVE_MODELS_CACHE,
      launchProbe: async (req) =>
        req.model === 'gpt-5.5-mini'
          ? { ok: false, exitCode: 1, stderr: 'Unknown model `gpt-5.5-mini` for spawn_agent' }
          : { ok: true, exitCode: 0, hostRunId: `run-cap-${slotCap}`, actualModel: req.model, actualEffort: req.effort },
      runWorker: async (w, meta) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 8));
        dispatched.push({ handle: w.handle, selectedModel: meta.selectedModel, selectedEffort: meta.selectedEffort, owns: w.owns[0] });
        active -= 1;
        return { ok: true, exitCode: 0 };
      },
    });
    assert.equal(res.aborted, false);
    assert.ok(peak <= slotCap, `slotCap=${slotCap}: expected peak <= ${slotCap}, got ${peak}`);
    assert.equal(res.selectedExecution.selectedModel, 'gpt-6.2-sol');
    assert.equal(res.selectedExecution.actualModel, 'gpt-6.2-sol');
    assert.equal(dispatched.length, 6);
    assert.ok(dispatched.every((d) => d.selectedModel === 'gpt-6.2-sol' && d.selectedEffort === 'medium'));
    completedScopesBySlotCap.push(dispatched.map((d) => `${d.handle}:${d.owns}`).sort());
  }
  // Identical completed scope across 1, 4, and 8 slots!
  assert.deepEqual(completedScopesBySlotCap[0], completedScopesBySlotCap[1]);
  assert.deepEqual(completedScopesBySlotCap[1], completedScopesBySlotCap[2]);

  // RC5 extras: mixed aliases (current wins over legacy), legacy-only alias, different CODEX_HOME,
  // host env model override preserving concurrency, and unconfirmed launch probe keeping actuals null.
  const mixedHome = createIsolatedHome(t, 'cfm-rc5-mixed-');
  const altCodexHome = path.join(mixedHome, 'alt-codex');
  fs.mkdirSync(altCodexHome, { recursive: true });
  fs.writeFileSync(
    path.join(altCodexHome, 'config.toml'),
    '[agents]\nmax_concurrent_threads_per_session = 4\nmax_threads = 8\nmax_depth = 1\ndefault_subagent_model = "gpt-6.2-sol"\n',
    'utf8'
  );
  const altEnv = { HOME: mixedHome, USERPROFILE: mixedHome, CODEX_HOME: altCodexHome, CREW_CONFIG_DIR: path.join(mixedHome, '.crew-cfg') };
  const mixedEff = resolveEffectiveCodexConfig({ env: altEnv, home: mixedHome, cwd: mixedHome });
  assert.equal(mixedEff.hostLimits.maxConcurrentThreads, 4);

  const overrideEff = resolveEffectiveCodexConfig({
    env: { ...altEnv, CODEX_MODEL: 'gpt-6.3-astra' },
    home: mixedHome,
    cwd: mixedHome,
  });
  assert.equal(overrideEff.hostLimits.maxConcurrentThreads, 4);
  assert.equal(overrideEff.model, 'gpt-6.3-astra');
  assert.equal(overrideEff.modelSource, 'env');

  const unconfirmedProbe = await runBoundedLaunchCheck({
    host: 'codex',
    env: altEnv,
    home: mixedHome,
    cwd: mixedHome,
    effectiveConfig: mixedEff,
    requestedModel: 'gpt-6.3-astra',
    effort: 'high',
    capabilitiesLoader: () => SYNTHETIC_LIVE_MODELS_CACHE,
    launchProbe: async () => ({ ok: true, exitCode: 0, hostRunId: 'unconfirmed-run-1' }),
  });
  assert.equal(unconfirmedProbe.ok, true);
  assert.equal(unconfirmedProbe.actualModel, null, 'unconfirmed model must remain null');
  assert.equal(unconfirmedProbe.actualEffort, null, 'unconfirmed effort must remain null');
});

test('RC4 full lifecycle: public CLI plan -> wave next -> mock host interrupt/resume -> unavailable model retry -> exact-once verification -> CLI report sign-off across 1, 4, and 8 slots', async (t) => {
  const { applyResourceLimitsToHarnesses } = require('../lib/resource-limits');
  const completedScopesBySlots = [];

  for (const slotCap of [1, 4, 8]) {
    const dir = fs.realpathSync(createIsolatedHome(t, `cfm-rc4-lifecycle-s${slotCap}-`));
    const codexHome = path.join(dir, 'codex-home');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    const sliceFiles = [];
    for (let i = 1; i <= 6; i += 1) {
      const rel = `src/slice${i}.js`;
      sliceFiles.push(rel);
      fs.writeFileSync(path.join(dir, rel), `export const slice${i} = ${i};\n`, 'utf8');
    }
    fs.writeFileSync(
      path.join(codexHome, 'config.toml'),
      `[agents]\nmax_concurrent_threads_per_session = ${slotCap}\nmax_depth = 1\ndefault_subagent_model = "gpt-5.5-mini"\n`,
      'utf8'
    );
    fs.writeFileSync(path.join(codexHome, 'models_cache.json'), JSON.stringify(SYNTHETIC_LIVE_MODELS_CACHE, null, 2), 'utf8');
    const env = { HOME: dir, USERPROFILE: dir, CODEX_HOME: codexHome, CREW_CONFIG_DIR: path.join(dir, '.crew-cfg') };

    // Verify stock resource-limit preservation keeps explicit slotCap intact
    const preserveCheck = applyResourceLimitsToHarnesses({
      env,
      harnesses: ['codex'],
      hardware: { cpuCount: 8, totalMemGb: 32, freeMemGb: 16, tier: 'workstation' },
    });
    const codexPreserveAction = preserveCheck.actions.find((a) => a.target === 'codex');
    assert.ok(['preserved_existing', 'unchanged'].includes(codexPreserveAction.status));
    assert.equal(codexPreserveAction.verifiedEffectiveThreads, slotCap);

    // 1. Public CLI `plan` for 6 slices (> 4 slots)
    const planCli = runCli(['plan', '--json'], {
      cwd: dir,
      env,
      readStdin: () =>
        JSON.stringify({
          host: 'codex',
          name: `lifecycle-s${slotCap}`,
          slices: sliceFiles.map((f, idx) => ({
            id: `worker-${idx + 1}`,
            lane: 'decompose',
            summary: `Review ${f}`,
            owns: [f],
            writes: false,
            doneWhen: `Post COVERAGE and EXECUTION for ${f}`,
          })),
        }),
    });
    assert.equal(planCli.ok, true);
    const plan = planCli.data;
    const workers = plan.members.filter((m) => m.kind === 'worker');
    const verifiers = plan.members.filter((m) => m.kind === 'verifier');
    assert.equal(workers.length, 6);
    assert.ok(verifiers.length >= 1);

    const runDir = path.join(dir, '.crew', 'runs', `s${slotCap}`);
    fs.mkdirSync(runDir, { recursive: true });
    const planRel = `.crew/runs/s${slotCap}/plan.json`;
    const boardRel = `.crew/runs/s${slotCap}/board.md`;
    const ckptRel = `.crew/runs/s${slotCap}/checkpoint.json`;
    const planAbs = path.join(dir, planRel);
    const boardAbs = path.join(dir, boardRel);
    fs.writeFileSync(planAbs, JSON.stringify(plan, null, 2), 'utf8');
    fs.writeFileSync(boardAbs, plan.board, 'utf8');

    // 2. Public CLI `wave next` requests worker dispatch
    const nextBefore = runCli(['wave', 'next', '--file', boardAbs, '--plan', planAbs, '--json'], { cwd: dir, env });
    assert.equal(nextBefore.ok, true);
    assert.equal(nextBefore.data.state, 'dispatch_workers');

    const dispatchCountByHandle = new Map();
    const bumpDispatch = (h) => dispatchCountByHandle.set(h, (dispatchCountByHandle.get(h) || 0) + 1);
    const initialPosts = parseBoard(plan.board).posts;
    let nextPostNumber = Math.max(0, ...initialPosts.map((p) => Number(p.number) || 0)) + 1;
    const runBatch = async (batchMembers, { retryUnavailable = false } = {}) => {
      let active = 0;
      let peak = 0;
      let probeAttempts = 0;
      const res = await runWaveWithCanary({
        workers: batchMembers,
        harness: 'codex',
        noCanary: true,
        concurrency: 8,
        env,
        home: dir,
        cwd: dir,
        requestedModel: retryUnavailable ? 'gpt-5.5-mini' : 'gpt-6.2-sol',
        taskClass: 'bounded',
        effort: 'medium',
        writes: false,
        refreshCapabilities: async () => SYNTHETIC_LIVE_MODELS_CACHE,
        launchProbe: async (req) => {
          probeAttempts += 1;
          if (req.model === 'gpt-5.5-mini') {
            return { ok: false, exitCode: 1, stderr: 'Unknown model `gpt-5.5-mini` for spawn_agent' };
          }
          return { ok: true, exitCode: 0, hostRunId: `mock-${slotCap}-${probeAttempts}`, actualModel: req.model, actualEffort: req.effort };
        },
        runWorker: async (member, meta) => {
          active += 1;
          peak = Math.max(peak, active);
          try {
            await new Promise((r) => setTimeout(r, 4));
            bumpDispatch(member.handle);
            const isVerifier = member.kind === 'verifier';
            const postNum = nextPostNumber;
            nextPostNumber += 1;
            const bodyLines = isVerifier
              ? [
                  'APPROVED',
                  ...(member.checks || []).map(
                    (target) =>
                      `EXECUTION | handle=${member.handle} | role=verifier | run_id=lc-${slotCap}-${member.handle}-${target} | status=completed | independent=true | verdict=approved | verifier_for=${target} | actual_model=${meta.selectedModel}`
                  ),
                ]
              : [
                  'NO_FINDINGS',
                  ...member.owns.map((f) => `COVERAGE | file=${f} | lines=all | mode=full`),
                  `EXECUTION | handle=${member.handle} | role=worker | run_id=lc-${slotCap}-${member.handle} | status=completed | independent=true | actual_model=${meta.selectedModel}`,
                ];
            const postCli = runCli(
              [
                'board',
                'post',
                '--file',
                boardAbs,
                '--flashmob',
                plan.name,
                '--number',
                String(postNum),
                '--from',
                member.handle,
                '--to',
                'coordinator',
                '--body',
                bodyLines.join('\n'),
                '--json',
              ],
              { cwd: dir, env }
            );
            assert.equal(postCli.ok, true);
            return { ok: true, exitCode: 0 };
          } finally {
            active -= 1;
          }
        },
      });
      assert.equal(res.aborted, false);
      assert.ok(
        res.results.every((r) => !r.error && r.result && r.result.ok),
        `slotCap=${slotCap}: worker execution failed: ${res.results.map((r) => r.error && r.error.message).filter(Boolean).join('; ')}`
      );
      assert.ok(peak <= slotCap, `slotCap=${slotCap}: expected peak <= ${slotCap}, got ${peak}`);
      if (retryUnavailable) {
        assert.equal(res.selectedExecution.selectedModel, 'gpt-6.2-sol');
        assert.equal(res.selectedExecution.actualModel, 'gpt-6.2-sol');
      }
      return res;
    };

    // 3. Run first 3 of 6 workers (retry unavailable model on first launch), then INTERRUPT midway
    await runBatch(workers.slice(0, 3), { retryUnavailable: true });
    fs.writeFileSync(
      path.join(dir, ckptRel),
      JSON.stringify({
        status: 'interrupted',
        completedHandles: workers.slice(0, 3).map((w) => w.handle),
        pendingHandles: [...workers.slice(3).map((w) => w.handle), ...verifiers.map((v) => v.handle)],
      }),
      'utf8'
    );

    // 4. Mid-run public CLI `report` MUST block completion and withhold score
    const midReport = runCli(
      ['report', '--cwd', dir, '--boards', boardRel, '--plan', planRel, '--checkpoint', ckptRel, '--target', 'src', '--no-remediation', '--json'],
      { cwd: dir, env }
    );
    assert.equal(midReport.ok, true);
    assert.equal(midReport.data.completeAuditGate.completeAuditAllowed, false);
    assert.equal(midReport.data.readinessScore, null);
    assert.equal(midReport.data.riskGrade, 'UNSCORED');

    // 5. Resume via public CLI `wave next` -> `wait_workers` listing ONLY the remaining 3 workers (zero redo!)
    const nextMid = runCli(['wave', 'next', '--file', boardAbs, '--plan', planAbs, '--json'], { cwd: dir, env });
    assert.equal(nextMid.ok, true);
    assert.equal(nextMid.data.state, 'wait_workers');
    const pendingWorkerHandles = new Set(nextMid.data.recommendedAction.targets || []);
    const remainingWorkers = workers.filter((w) => pendingWorkerHandles.has(w.handle));
    assert.equal(remainingWorkers.length, 3);
    assert.ok(workers.slice(0, 3).every((w) => !pendingWorkerHandles.has(w.handle)));

    // 6. Execute remaining 3 workers, then transition to verifiers via public CLI `wave next`
    await runBatch(remainingWorkers);
    const nextVerifiers = runCli(['wave', 'next', '--file', boardAbs, '--plan', planAbs, '--json'], { cwd: dir, env });
    assert.equal(nextVerifiers.ok, true);
    assert.equal(nextVerifiers.data.state, 'dispatch_verifiers');
    await runBatch(verifiers);

    // 7. Public CLI `wave next` reaches `ready_to_land`, `board audit` passes, and final public CLI `report` allows completion
    const nextDone = runCli(['wave', 'next', '--file', boardAbs, '--plan', planAbs, '--json'], { cwd: dir, env });
    assert.equal(nextDone.ok, true);
    assert.equal(nextDone.data.state, 'ready_to_land');
    const auditCli = runCli(['board', 'audit', '--file', boardAbs, '--plan', planAbs, '--json'], { cwd: dir, env });
    assert.equal(auditCli.ok, true);
    assert.equal(auditCli.data.readyToLand, true);

    fs.writeFileSync(
      path.join(dir, ckptRel),
      JSON.stringify({
        status: 'completed',
        completedHandles: plan.members.map((m) => m.handle),
        pendingHandles: [],
      }),
      'utf8'
    );
    const finalReport = runCli(
      ['report', '--cwd', dir, '--boards', boardRel, '--plan', planRel, '--checkpoint', ckptRel, '--target', 'src', '--no-remediation', '--json'],
      { cwd: dir, env }
    );
    assert.equal(finalReport.ok, true);
    assert.equal(finalReport.data.completeAuditGate.completeAuditAllowed, true);
    assert.notEqual(finalReport.data.headlineScoreSuppressed, true);
    assert.equal(finalReport.data.readinessScore, 100);
    assert.equal(finalReport.data.riskGrade, 'A');

    // 8. Every eligible assignment (all workers + all verifiers) ran EXACTLY ONCE
    for (const member of [...workers, ...verifiers]) {
      assert.equal(
        dispatchCountByHandle.get(member.handle),
        1,
        `slotCap=${slotCap}: expected ${member.handle} to execute exactly once`
      );
    }
    completedScopesBySlots.push(
      workers
        .map((w) => `${w.handle}:${(w.owns || []).join(',')}`)
        .concat(verifiers.map((v) => `${v.handle}:checks=${(v.checks || []).join(',')}`))
        .sort()
    );
  }

  // Identical completed scope across 1, 4, and 8 slots
  assert.deepEqual(completedScopesBySlots[0], completedScopesBySlots[1]);
  assert.deepEqual(completedScopesBySlots[1], completedScopesBySlots[2]);
});

test('RC1-RC4 strict verdict binding, per-target digests, historical vs unresolved invalidations, resume receipt/coverage eligibility, and CLI help/report hints', (t) => {
  const { buildAssignmentId, computeOutputRevisionDigest } = require('../lib/execution-accounting');
  const dir = fs.realpathSync(createIsolatedHome(t, 'cfm-strict-verdict-'));
  const env = { HOME: dir, USERPROFILE: dir, CREW_CONFIG_DIR: path.join(dir, '.crew-cfg') };

  fs.mkdirSync(path.join(dir, 'app'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'wave'), { recursive: true });
  const fileRel = 'app/one.js';
  const boardRel = 'wave/board.md';
  const planRel = 'plan.json';
  fs.writeFileSync(path.join(dir, fileRel), 'export const one = 1;\n', 'utf8');

  const members = [
    { kind: 'worker', handle: 'reader', owns: [fileRel], brief: 'Read app/one.js' },
    { kind: 'verifier', handle: 'checker', owns: [fileRel], checks: ['reader'], brief: 'Verify reader' },
  ];
  for (const m of members) {
    m.assignmentId = buildAssignmentId({
      auditId: 'mock-review',
      planRevision: 'r1',
      stage: 1,
      wave: 1,
      boardPath: boardRel,
      flashmob: 'wave-one',
      ...m,
    });
  }
  const plan = {
    name: 'mock-review',
    host: 'codex',
    architecture: 'funnel',
    workSizing: { totalFiles: 1, totalBytes: 22 },
    waves: [{ wave: 1, flashmob: 'wave-one', boardPath: boardRel, members }],
    boardPaths: [boardRel],
  };
  fs.writeFileSync(path.join(dir, planRel), JSON.stringify(plan, null, 2), 'utf8');

  const checkpoint = {
    status: 'completed',
    pendingHandles: [],
    completedHandles: members.map((m) => m.handle),
    completedAssignmentIds: members.map((m) => m.assignmentId),
  };
  const validReceipts = members.map((m) => ({
    flashmob: 'wave-one',
    handle: m.handle,
    role: m.kind,
    assignmentId: m.assignmentId,
    status: 'completed',
    hostRunId: `run-${m.handle}`,
    independent: true,
    ...(m.checks ? { verifierFor: 'reader', verdict: 'approved' } : {}),
  }));

  const roster = appendBoardPost('', 'wave-one', 1, 'coordinator', 'all', 'Roster: @reader implement @checker review');
  const post = (b, n, who, ...lines) => appendBoardPost(b, 'wave-one', n, who, 'coordinator', lines.join('\n'));
  const readLine = `COVERAGE | file=${fileRel} | lines=all | mode=full`;
  const coveredBoard = post(roster, 2, 'reader', 'NO_FINDINGS', readLine);

  const evalGate = (content, executionRecords) =>
    aggregateCrewReport({
      cwd: dir,
      env,
      target: 'app',
      plan,
      boards: [{ content }],
      checkpoint,
      executionRecords,
      requireVerificationEvidence: true,
    });

  // Positive control + replayed receipts
  assert.equal(evalGate(coveredBoard, validReceipts).completeAuditGate.completeAuditAllowed, true);
  assert.equal(evalGate(coveredBoard, [...validReceipts, ...validReceipts]).completeAuditGate.completeAuditAllowed, true);

  // Every invalid receipt mutation MUST block completion and withhold score
  for (const [label, idx, patch] of [
    ['rejected verdict', 1, { verdict: 'reject' }],
    ['wrong assignmentId', 0, { assignmentId: 'obsolete-job' }],
    ['in-flight verifier', 1, { status: 'launched' }],
    ['wrong verification target', 1, { verifierFor: 'unrelated' }],
    ['missing worker hostRunId', 0, { hostRunId: null }],
    ['missing verifier hostRunId', 1, { hostRunId: null }],
    ['same-run self-review', 1, { hostRunId: validReceipts[0].hostRunId }],
  ]) {
    const mutated = validReceipts.map((r, i) => (i === idx ? { ...r, ...patch } : r));
    const rep = evalGate(coveredBoard, mutated);
    assert.equal(rep.completeAuditGate.completeAuditAllowed, false, `${label} must block completion`);
    assert.equal(rep.readinessScore, null, `${label} must suppress readinessScore`);
    assert.equal(rep.riskGrade, 'UNSCORED', `${label} must report UNSCORED`);
  }

  // Resume + report eligibility for bare posts, coverage-only, receipt-without-coverage, revision, and fresh re-approval
  const wExec = (n) => `EXECUTION | handle=reader | role=worker | status=completed | independent=true | run_id=r-${n}`;
  const vExec = (n) => `EXECUTION | handle=checker | role=verifier | status=completed | independent=true | verdict=approved | verifier_for=reader | run_id=v-${n}`;

  const bareBoard = post(post(roster, 2, 'reader', 'NO_FINDINGS'), 3, 'checker', 'APPROVED');
  const covNoReceipt = post(coveredBoard, 3, 'checker', 'APPROVED');
  const receiptNoCov = post(post(roster, 2, 'reader', 'NO_FINDINGS', wExec(1)), 3, 'checker', 'APPROVED', vExec(1));
  const initialOk = post(post(roster, 2, 'reader', 'NO_FINDINGS', readLine, wExec(1)), 3, 'checker', 'APPROVED', vExec(1));
  const revisedStale = post(initialOk, 4, 'reader', 'NO_FINDINGS | revised', readLine, wExec(2));
  const freshApproved = post(revisedStale, 5, 'checker', 'APPROVED', vExec(2));

  for (const [label, boardText, expected] of [
    ['bare posts', bareBoard, false],
    ['coverage without receipts', covNoReceipt, false],
    ['receipt without coverage', receiptNoCov, false],
    ['initial valid approval', initialOk, true],
    ['stale approval after revision', revisedStale, false],
    ['fresh approval after revision', freshApproved, true],
  ]) {
    fs.writeFileSync(path.join(dir, boardRel), boardText, 'utf8');
    const res = buildAuditResumePlan({ cwd: dir, env, planPath: planRel });
    assert.equal(res.remainingAgentCount === 0 && res.completedCount === 2, expected, `resume / ${label}`);
    const rep = evalGate(boardText, []);
    assert.equal(rep.completeAuditGate.completeAuditAllowed, expected, `report / ${label}`);
    if (label === 'fresh approval after revision') {
      assert.equal(rep.readinessScore, 100);
      assert.equal(rep.executionAccounting.invalidatedVerifications.length, 0);
      assert.equal(rep.executionAccounting.historicalInvalidatedVerifications.length, 1);
    }
  }

  // Multi-target single-run verifier with per-target verified_output_digest AND omitted-target rejection
  const multiDir = fs.realpathSync(createIsolatedHome(t, 'cfm-multi-target-digest-'));
  fs.mkdirSync(path.join(multiDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(multiDir, 'wave'), { recursive: true });
  const multiMembers = [];
  for (let i = 1; i <= 4; i += 1) {
    fs.writeFileSync(path.join(multiDir, 'src', `f${i}.js`), `export const x${i} = ${i};\n`, 'utf8');
    multiMembers.push({
      kind: 'worker',
      handle: `w-${i}`,
      owns: [`src/f${i}.js`],
      assignmentId: `multi:r1:s1:w1:worker:w-${i}`,
      brief: `Read src/f${i}.js`,
    });
  }
  multiMembers.push({
    kind: 'verifier',
    handle: 'v-all',
    owns: ['src/f1.js', 'src/f2.js', 'src/f3.js', 'src/f4.js'],
    checks: ['w-1', 'w-2', 'w-3', 'w-4'],
    assignmentId: 'multi:r1:s1:w1:verifier:v-all',
    brief: 'Verify w-1..w-4',
  });
  const multiPlan = {
    name: 'multi',
    host: 'codex',
    architecture: 'funnel',
    waves: [{ wave: 1, flashmob: 'multi-w1', boardPath: 'wave/multi.md', members: multiMembers }],
    boardPaths: ['wave/multi.md'],
  };
  fs.writeFileSync(path.join(multiDir, 'multi-plan.json'), JSON.stringify(multiPlan, null, 2), 'utf8');

  let multiBoard = appendBoardPost('', 'multi-w1', 1, 'coordinator', 'all', 'Roster: @w-1 @w-2 @w-3 @w-4 @v-all');
  const digests = {};
  for (let i = 1; i <= 4; i += 1) {
    const body = [
      'NO_FINDINGS',
      `COVERAGE | file=src/f${i}.js | lines=all | mode=full`,
      formatExecutionLine({
        handle: `w-${i}`,
        role: 'worker',
        assignmentId: `multi:r1:s1:w1:worker:w-${i}`,
        hostRunId: `mrun-w-${i}`,
        status: 'completed',
        independent: true,
      }),
    ].join('\n');
    digests[`w-${i}`] = computeOutputRevisionDigest(body);
    multiBoard = appendBoardPost(multiBoard, 'multi-w1', i + 1, `w-${i}`, 'coordinator', body);
  }
  const verifierLines = [
    'APPROVED',
    ...[1, 2, 3, 4].map((i) =>
      formatExecutionLine({
        handle: 'v-all',
        role: 'verifier',
        assignmentId: 'multi:r1:s1:w1:verifier:v-all',
        hostRunId: 'mrun-v-shared',
        status: 'completed',
        independent: true,
        verdict: 'approved',
        verifierFor: `w-${i}`,
        verifiedOutputDigest: digests[`w-${i}`],
      })
    ),
  ];
  const fullMultiBoard = appendBoardPost(multiBoard, 'multi-w1', 6, 'v-all', 'coordinator', verifierLines.join('\n'));
  fs.writeFileSync(path.join(multiDir, 'wave/multi.md'), fullMultiBoard, 'utf8');

  const multiResumeOk = buildAuditResumePlan({ cwd: multiDir, env, planPath: 'multi-plan.json' });
  assert.equal(multiResumeOk.status, 'completed');
  assert.equal(multiResumeOk.remainingAgentCount, 0);
  const multiRepOk = aggregateCrewReport({
    cwd: multiDir,
    env,
    target: 'src',
    plan: multiPlan,
    boards: [{ content: fullMultiBoard }],
    checkpoint: { status: 'completed', pendingHandles: [], completedHandles: multiMembers.map((m) => m.handle) },
    requireVerificationEvidence: true,
  });
  assert.equal(multiRepOk.completeAuditGate.completeAuditAllowed, true);
  assert.equal(multiRepOk.executionAccounting.independentVerdicts, 4);
  assert.equal(multiRepOk.readinessScore, 100);

  // Drop ONE of the four per-target EXECUTION lines (even without digests) -> MUST NOT expand APPROVED to omitted target!
  const omittedLines = ['APPROVED', ...verifierLines.slice(2)];
  const omittedBoard = appendBoardPost(multiBoard, 'multi-w1', 6, 'v-all', 'coordinator', omittedLines.join('\n'));
  fs.writeFileSync(path.join(multiDir, 'wave/multi.md'), omittedBoard, 'utf8');
  const multiResumeOmitted = buildAuditResumePlan({ cwd: multiDir, env, planPath: 'multi-plan.json' });
  assert.equal(multiResumeOmitted.status, 'ready_to_resume');
  assert.equal(multiResumeOmitted.remainingAgentCount, 1);
  const multiRepOmitted = aggregateCrewReport({
    cwd: multiDir,
    env,
    target: 'src',
    plan: multiPlan,
    boards: [{ content: omittedBoard }],
    checkpoint: { status: 'completed', pendingHandles: [], completedHandles: multiMembers.map((m) => m.handle) },
    requireVerificationEvidence: true,
  });
  assert.equal(multiRepOmitted.completeAuditGate.completeAuditAllowed, false);
  assert.equal(multiRepOmitted.executionAccounting.independentVerdicts, 3);
  assert.equal(multiRepOmitted.readinessScore, null);

  // CLI help & suggested flat/funnel report commands expose --plan, --checkpoint, --route, --require-verification
  const helpOut = runCli(['--help'], { cwd: dir, env }).stdout;
  assert.match(helpOut, /report --boards .*--plan <p>.*--checkpoint <p>.*--route <p>.*--require-verification/);
  const flatHuman = runCli(
    ['audit-plan', '--name', 'hint-check', '--host', 'codex', '--architecture', 'flat', '--target', 'app', '--personas', 'propellerhead', '--write-artifacts', '--cwd', dir],
    { cwd: dir, env }
  );
  assert.equal(flatHuman.ok, true);
  assert.match(flatHuman.stdout, /crew-flashmob report --boards .*--plan \.crew\/audit\/hint-check\/plan\.json --checkpoint \.crew\/audit\/hint-check\/checkpoint\.json/);
});

test('RC1 & RC2 exact coverage ranges, interval unions, directory/--no-shard reconciliation, "." root scope, explicit exclusions, and non-broadening', (t) => {
  // 1. Ordinary sharding vs --no-shard directory target (src/) with outside distractor (other/outside.js)
  for (const mode of ['normal', 'no-shard']) {
    const dir = fs.realpathSync(createIsolatedHome(t, `cfm-dir-cov-${mode}-`));
    const codexHome = path.join(dir, '.codex');
    fs.mkdirSync(codexHome, { recursive: true });
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'other'), { recursive: true });
    const files = ['src/one.js', 'src/two.js'];
    for (const f of files) {
      fs.writeFileSync(path.join(dir, f), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
    }
    // Distractor outside src/ MUST NOT broaden src/ owns scope
    fs.writeFileSync(path.join(dir, 'other', 'outside.js'), 'export const z = 9;\n', 'utf8');
    const env = { HOME: dir, USERPROFILE: dir, CODEX_HOME: codexHome, CREW_CONFIG_DIR: path.join(dir, '.crew-cfg') };

    const planRes = runCli(
      [
        'audit-plan',
        '--name',
        'flat-dir',
        '--host',
        'codex',
        '--architecture',
        'flat',
        '--target',
        'src',
        '--personas',
        'propellerhead,neckbeard',
        '--write-artifacts',
        ...(mode === 'no-shard' ? ['--no-shard'] : []),
        '--cwd',
        dir,
        '--json',
      ],
      { cwd: dir, env }
    );
    assert.equal(planRes.ok, true);
    const planRel = '.crew/audit/flat-dir/plan.json';
    const ckptRel = '.crew/audit/flat-dir/checkpoint.json';
    const plan = JSON.parse(fs.readFileSync(path.join(dir, planRel), 'utf8'));
    const wave = plan.waves[0];
    const boardAbs = path.join(dir, wave.boardPath);
    const originalBoard = fs.readFileSync(boardAbs, 'utf8');
    const members = wave.members.filter((m) => m.kind !== 'monitor');
    const workers = members.filter((m) => m.kind === 'worker');
    const ownedFilesFor = (m) => files.filter((f) => m.owns.some((spec) => spec === 'src' || spec === f));

    const writeScenarioBoard = (scenario) => {
      let board = originalBoard;
      let n = parseBoard(originalBoard).posts.length;
      for (const m of members) {
        const rec = {
          handle: m.handle,
          assignmentId: m.assignmentId,
          role: m.kind,
          hostRunId: `run-${scenario}-${m.handle}`,
          status: 'completed',
          independent: true,
        };
        const lines = [];
        if (m.kind === 'worker') {
          lines.push('NO_FINDINGS');
          for (const f of ownedFilesFor(m)) {
            if (f === 'src/two.js' && scenario === 'omitted') continue;
            if (f === 'src/two.js' && scenario === 'partial') {
              lines.push(`COVERAGE | file=${f} | lines=1-1 | mode=full`);
            } else if (f === 'src/two.js' && scenario === 'split_complete') {
              lines.push(`COVERAGE | file=${f} | lines=1-1 | mode=full`);
              lines.push(`COVERAGE | file=${f} | lines=2-2 | mode=full`);
            } else if (f === 'src/two.js' && scenario === 'grep_only') {
              lines.push(`COVERAGE | file=${f} | lines=all | mode=grep`);
            } else if (f === 'src/two.js' && scenario === 'excluded') {
              lines.push(`COVERAGE | file=${f} | lines=all | mode=excluded | reason=generated_fixture`);
            } else {
              lines.push(`COVERAGE | file=${f} | lines=all | mode=full`);
            }
          }
          lines.push(formatExecutionLine(rec));
        } else {
          lines.push(
            'APPROVED',
            ...(m.checks || []).map((target) => formatExecutionLine({ ...rec, verifierFor: target, verdict: 'approved' }))
          );
        }
        board = appendBoardPost(board, wave.flashmob, ++n, m.handle, 'coordinator', lines.join('\n'));
      }
      fs.writeFileSync(boardAbs, board, 'utf8');
    };

    for (const scenario of ['omitted', 'partial', 'grep_only', 'split_complete', 'excluded', 'complete']) {
      writeScenarioBoard(scenario);
      const cp = runCli(['turn-cap', 'checkpoint', '--cwd', dir, '--plan', planRel, '--name', 'flat-dir', '--json'], { cwd: dir, env }).data;
      const res = runCli(['audit-resume', '--cwd', dir, '--plan', planRel, '--name', 'flat-dir', '--full-json', '--json'], { cwd: dir, env }).data;
      const rep = runCli(
        ['report', '--cwd', dir, '--plan', planRel, '--checkpoint', ckptRel, '--boards', wave.boardPath, '--target', 'src', '--no-remediation', '--json'],
        { cwd: dir, env }
      ).data;

      const shouldComplete = scenario === 'complete' || scenario === 'split_complete' || scenario === 'excluded';
      const pendingHandles = res.waves.flatMap((w) => w.members.map((m) => m.handle)).sort();
      const missingWorkers = shouldComplete ? [] : workers.filter((w) => ownedFilesFor(w).includes('src/two.js')).map((w) => w.handle);
      const expectedPending = members
        .filter((m) => missingWorkers.includes(m.handle) || (m.checks || []).some((chk) => missingWorkers.includes(chk)))
        .map((m) => m.handle)
        .sort();

      assert.equal(cp.status === 'completed', shouldComplete, `${mode}/${scenario}: checkpoint status=${cp.status}`);
      assert.equal(res.status === 'completed', shouldComplete, `${mode}/${scenario}: resume status=${res.status}`);
      assert.deepEqual(pendingHandles, expectedPending, `${mode}/${scenario}: pending handles`);

      if (scenario === 'partial') {
        const twoCov = (cp.coveredFiles || []).find((c) => c.file === 'src/two.js');
        assert.ok(twoCov, `${mode}/partial: expected src/two.js in checkpoint.coveredFiles`);
        assert.equal(twoCov.lines, '1-1', `${mode}/partial: checkpoint must preserve exact 1-1 range (never 'all')`);
        const pendingWorker = res.waves.flatMap((w) => w.members).find((m) => m.kind === 'worker');
        assert.ok(pendingWorker.remainingTargets.includes('src/two.js'), `${mode}/partial: remainingTargets must include src/two.js`);
      }

      if (scenario === 'omitted' || scenario === 'partial' || scenario === 'grep_only') {
        assert.equal(rep.completeAuditGate.completeAuditAllowed, false, `${mode}/${scenario}: report must block`);
        assert.equal(rep.readinessScore, null, `${mode}/${scenario}: report must suppress score`);
      }
      if (scenario === 'complete' || scenario === 'split_complete') {
        assert.equal(rep.completeAuditGate.completeAuditAllowed, true, `${mode}/${scenario}: report must allow completion`);
        assert.equal(rep.readinessScore, 100, `${mode}/${scenario}: report must score 100`);
      }
    }
  }

  // 2. Root "." owns scope + line-range shard target + empty directory fail-closed
  const rootDir = fs.realpathSync(createIsolatedHome(t, 'cfm-root-dot-cov-'));
  const rootEnv = { HOME: rootDir, USERPROFILE: rootDir, CREW_CONFIG_DIR: path.join(rootDir, '.crew-cfg') };
  fs.mkdirSync(path.join(rootDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'empty-dir'), { recursive: true });
  fs.mkdirSync(path.join(rootDir, 'wave'), { recursive: true });
  fs.writeFileSync(path.join(rootDir, 'src', 'alpha.js'), 'export const a = 1;\nexport const b = 2;\n', 'utf8');
  fs.writeFileSync(path.join(rootDir, 'src', 'beta.js'), 'export const c = 3;\nexport const d = 4;\n', 'utf8');

  const dotPlan = {
    name: 'dot-scope',
    host: 'codex',
    architecture: 'flat',
    waves: [
      {
        wave: 1,
        flashmob: 'dot-w1',
        boardPath: 'wave/board.md',
        members: [
          { kind: 'worker', handle: 'root-reader', owns: ['.'], assignmentId: 'dot:r1:s0:w1:worker:root-reader', brief: 'Read .' },
          { kind: 'verifier', handle: 'root-checker', owns: ['.'], checks: ['root-reader'], assignmentId: 'dot:r1:s0:w1:verifier:root-checker', brief: 'Verify' },
        ],
      },
    ],
    boardPaths: ['wave/board.md'],
  };
  fs.writeFileSync(path.join(rootDir, 'dot-plan.json'), JSON.stringify(dotPlan, null, 2), 'utf8');
  const writeDotBoard = (covLines) => {
    let b = appendBoardPost('', 'dot-w1', 1, 'coordinator', 'all', 'Roster: @root-reader @root-checker');
    b = appendBoardPost(
      b,
      'dot-w1',
      2,
      'root-reader',
      'coordinator',
      [
        'NO_FINDINGS',
        ...covLines,
        'EXECUTION | handle=root-reader | role=worker | assignment_id=dot:r1:s0:w1:worker:root-reader | run_id=dr-1 | status=completed | independent=true',
      ].join('\n')
    );
    b = appendBoardPost(
      b,
      'dot-w1',
      3,
      'root-checker',
      'coordinator',
      [
        'APPROVED',
        'EXECUTION | handle=root-checker | role=verifier | assignment_id=dot:r1:s0:w1:verifier:root-checker | run_id=dc-1 | status=completed | independent=true | verdict=approved | verifier_for=root-reader',
      ].join('\n')
    );
    fs.writeFileSync(path.join(rootDir, 'wave', 'board.md'), b, 'utf8');
  };

  // Only 1 of 2 files in "." read -> pending
  writeDotBoard(['COVERAGE | file=src/alpha.js | lines=all | mode=full']);
  const dotOne = buildAuditResumePlan({ cwd: rootDir, env: rootEnv, planPath: 'dot-plan.json' });
  assert.equal(dotOne.status, 'ready_to_resume');
  assert.equal(dotOne.remainingAgentCount, 2);

  // 1 full + half of 2nd file in "." -> pending
  writeDotBoard([
    'COVERAGE | file=src/alpha.js | lines=all | mode=full',
    'COVERAGE | file=src/beta.js | lines=1-1 | mode=full',
  ]);
  const dotHalf = buildAuditResumePlan({ cwd: rootDir, env: rootEnv, planPath: 'dot-plan.json' });
  assert.equal(dotHalf.status, 'ready_to_resume');
  assert.equal(dotHalf.remainingAgentCount, 2);

  // Both files in "." covered in full (beta via split 1-1 + 2-2) -> completed!
  writeDotBoard([
    'COVERAGE | file=src/alpha.js | lines=all | mode=full',
    'COVERAGE | file=src/beta.js | lines=1-1 | mode=full',
    'COVERAGE | file=src/beta.js | lines=2-2 | mode=full',
  ]);
  const dotFull = buildAuditResumePlan({ cwd: rootDir, env: rootEnv, planPath: 'dot-plan.json' });
  assert.equal(dotFull.status, 'completed');
  assert.equal(dotFull.remainingAgentCount, 0);

  // Empty directory owns scope fails closed (stays pending)
  const emptyDirPlan = {
    name: 'empty-dir-scope',
    host: 'codex',
    architecture: 'flat',
    waves: [
      {
        wave: 1,
        flashmob: 'dot-w1',
        boardPath: 'wave/board.md',
        members: [
          { kind: 'worker', handle: 'root-reader', owns: ['empty-dir'], assignmentId: 'dot:r1:s0:w1:worker:root-reader', brief: 'Read empty-dir' },
        ],
      },
    ],
    boardPaths: ['wave/board.md'],
  };
  fs.writeFileSync(path.join(rootDir, 'empty-dir-plan.json'), JSON.stringify(emptyDirPlan, null, 2), 'utf8');
  const emptyRes = buildAuditResumePlan({ cwd: rootDir, env: rootEnv, planPath: 'empty-dir-plan.json' });
  assert.equal(emptyRes.status, 'ready_to_resume');
  assert.equal(emptyRes.remainingAgentCount, 1);

  // Explicit line-range shard target (src/beta.js:1-2) with lines=1-1 -> pending; with 1-1 + 2-2 -> completed!
  const rangePlan = {
    name: 'range-shard',
    host: 'codex',
    architecture: 'flat',
    waves: [
      {
        wave: 1,
        flashmob: 'dot-w1',
        boardPath: 'wave/board.md',
        members: [
          { kind: 'worker', handle: 'root-reader', owns: ['src/beta.js:1-2'], assignmentId: 'dot:r1:s0:w1:worker:root-reader', brief: 'Read lines 1-2' },
        ],
      },
    ],
    boardPaths: ['wave/board.md'],
  };
  fs.writeFileSync(path.join(rootDir, 'range-plan.json'), JSON.stringify(rangePlan, null, 2), 'utf8');
  writeDotBoard(['COVERAGE | file=src/beta.js | lines=1-1 | mode=full']);
  const rangePartial = buildAuditResumePlan({ cwd: rootDir, env: rootEnv, planPath: 'range-plan.json' });
  assert.equal(rangePartial.status, 'ready_to_resume');
  assert.equal(rangePartial.remainingAgentCount, 1);

  writeDotBoard([
    'COVERAGE | file=src/beta.js | lines=1-1 | mode=full',
    'COVERAGE | file=src/beta.js | lines=2-2 | mode=full',
  ]);
  const rangeDone = buildAuditResumePlan({ cwd: rootDir, env: rootEnv, planPath: 'range-plan.json' });
  assert.equal(rangeDone.status, 'completed');
  assert.equal(rangeDone.remainingAgentCount, 0);
});

test('Multi-wave funnel brief persistence scopes verifier briefPath per wave so reused verifier handles never overwrite earlier waves on disk', (t) => {
  const dir = createIsolatedHome(t, 'cfm-brief-collision-');
  const env = { HOME: dir, USERPROFILE: dir, CREW_CONFIG_DIR: path.join(dir, '.crew-cfg') };

  // Create 12 distinct top-level subsystems so Stage 1 emits >= 2 waves (> MAX_WAVE_SLICES=8),
  // each containing a reused verifier handle (`propellerhead-postmortem`).
  for (let i = 1; i <= 12; i += 1) {
    const subDir = path.join(dir, 'packages', `svc-${String(i).padStart(2, '0')}`);
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(
      path.join(subDir, 'index.js'),
      `export function handler${i}(x) { return x + ${i}; }\n`.repeat(12),
      'utf8'
    );
  }

  const cliRes = runCli(
    [
      'audit-plan',
      '--name', 'multi-wave-briefs',
      '--host', 'codex',
      '--architecture', 'funnel',
      '--target', 'packages',
      '--write-artifacts',
      '--cwd', dir,
      '--json',
    ],
    { cwd: dir, env }
  );
  assert.equal(cliRes.ok, true);

  const savedPlan = JSON.parse(
    fs.readFileSync(path.join(dir, '.crew/audit/multi-wave-briefs/plan.json'), 'utf8')
  );
  const waves = savedPlan.stage1.waves;
  assert.ok(waves.length >= 2, `expected >= 2 stage1 waves, got ${waves.length}`);

  const seenBriefPaths = new Set();
  for (const w of waves) {
    const waveWorkerHandles = w.members.filter((m) => m.kind === 'worker').map((m) => m.handle);
    const waveVerifiers = w.members.filter((m) => m.kind === 'verifier');
    assert.ok(waveVerifiers.length >= 1, `expected verifier in wave ${w.wave}`);
    for (const v of waveVerifiers) {
      assert.ok(v.briefPath, `verifier ${v.handle} in wave ${w.wave} must have briefPath`);
      assert.ok(
        v.briefPath.includes(`/${w.flashmob}/`),
        `expected wave-scoped briefPath containing /${w.flashmob}/, got ${v.briefPath}`
      );
      assert.equal(
        seenBriefPaths.has(v.briefPath),
        false,
        `duplicate briefPath collision across waves: ${v.briefPath}`
      );
      seenBriefPaths.add(v.briefPath);

      const diskBrief = fs.readFileSync(path.join(dir, v.briefPath), 'utf8');
      for (const checked of v.checks || []) {
        assert.ok(
          waveWorkerHandles.includes(checked),
          `verifier checked handle ${checked} must belong to wave ${w.wave}`
        );
        assert.ok(
          diskBrief.includes(checked),
          `saved brief ${v.briefPath} must reference its own wave worker ${checked}`
        );
      }
      // Verify brief does NOT reference workers from OTHER waves
      for (const otherWave of waves) {
        if (otherWave.wave === w.wave) continue;
        for (const otherWorker of otherWave.members.filter((m) => m.kind === 'worker')) {
          assert.equal(
            diskBrief.includes(otherWorker.handle),
            false,
            `saved brief ${v.briefPath} must NOT be overwritten with wave ${otherWave.wave} worker ${otherWorker.handle}`
          );
        }
      }
    }
  }
});

test('public CLI flat audit-plan --target . and ./ --no-shard own real eligible root inventory without inventing src/lib/README.md and agree across checkpoint/resume/report', (t) => {
  const runScenarioCycle = ({ cwd, env, target, extraArgs = [], allEligibleFiles, scenarios }) => {
    const cli = (...args) => {
      const res = runCli([...args, '--json'], {
        env,
        cwd,
        readStdin: () => {
          throw new Error('unexpected stdin');
        },
      });
      assert.equal(res.ok, true, `CLI failed for ${args.join(' ')}: ${res.stderr}`);
      return res.data;
    };

    const auditName = 'root-cli-audit';
    cli(
      'audit-plan',
      '--name',
      auditName,
      '--host',
      'codex',
      '--architecture',
      'flat',
      '--target',
      target,
      '--personas',
      'propellerhead,neckbeard',
      '--write-artifacts',
      '--no-shard',
      ...extraArgs
    );

    const planPath = `.crew/audit/${auditName}/plan.json`;
    const cpPath = `.crew/audit/${auditName}/checkpoint.json`;
    const plan = JSON.parse(fs.readFileSync(path.join(cwd, planPath), 'utf8'));
    assert.equal(plan.waves.length, 1);
    const wave = plan.waves[0];
    const originalBoard = fs.readFileSync(path.join(cwd, wave.boardPath), 'utf8');
    const members = wave.members.filter((m) => m.kind !== 'monitor');
    const workers = members.filter((m) => m.kind === 'worker');

    const results = [];
    for (const sc of scenarios) {
      let board = originalBoard;
      let postNum = parseBoard(originalBoard).posts.length;
      for (const m of members) {
        const baseRec = {
          handle: m.handle,
          assignmentId: m.assignmentId,
          role: m.kind,
          hostRunId: `mock-${sc.name}-${m.handle}`,
          status: 'completed',
          independent: true,
        };
        const lines = [];
        if (m.kind === 'worker') {
          lines.push('NO_FINDINGS');
          for (const covLine of sc.buildCoverage(m, allEligibleFiles)) {
            lines.push(covLine);
          }
          lines.push(formatExecutionLine(baseRec));
        } else {
          lines.push(
            'APPROVED',
            ...(m.checks || []).map((verifierFor) =>
              formatExecutionLine({ ...baseRec, verifierFor, verdict: 'approved' })
            )
          );
        }
        board = appendBoardPost(board, wave.flashmob, ++postNum, m.handle, 'coordinator', lines.join('\n'));
      }
      fs.writeFileSync(path.join(cwd, wave.boardPath), board, 'utf8');

      const cp = cli('turn-cap', 'checkpoint', '--plan', planPath, '--name', auditName);
      const resume = cli('audit-resume', '--plan', planPath, '--name', auditName, '--full-json');
      const report = cli(
        'report',
        '--plan',
        planPath,
        '--checkpoint',
        cpPath,
        '--boards',
        wave.boardPath,
        '--target',
        target,
        '--no-remediation'
      );
      const pending = resume.waves.flatMap((w) => w.members.map((m) => m.handle)).sort();
      results.push({ scenario: sc.name, cp, resume, report, pending });
    }
    return { plan, workers, members, originalBoard, results };
  };

  // 1. Explicit "." and "./" on src-only workspace AND workspace with files outside src/ + excluded files
  for (const dotTarget of ['.', './']) {
    const base = fs.realpathSync(createIsolatedHome(t, `cfm-cli-root-${dotTarget === '.' ? 'dot' : 'dotslash'}-`));
    const cwd = path.join(base, 'repo');
    fs.mkdirSync(cwd, { recursive: true });
    const env = { HOME: base, USERPROFILE: base, CREW_CONFIG_DIR: path.join(base, '.crew-cfg') };
    fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(cwd, 'node_modules', 'dep'), { recursive: true });

    const eligible = ['docs/arch.md', 'root-app.js', 'src/one.js', 'src/two.js'];
    for (const rel of eligible) {
      const body = rel === 'docs/arch.md'
        ? '# Arch\n'
        : 'export const a = 1;\nexport const b = 2;\n';
      fs.writeFileSync(path.join(cwd, rel), body, 'utf8');
    }
    // Excluded by scanAuditTargetFiles (binary + node_modules)
    fs.writeFileSync(path.join(cwd, 'assets', 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    fs.writeFileSync(path.join(cwd, 'node_modules', 'dep', 'index.js'), 'module.exports = 1;\n', 'utf8');

    const { plan, workers, members, results } = runScenarioCycle({
      cwd,
      env,
      target: dotTarget,
      allEligibleFiles: eligible,
      scenarios: [
        {
          name: 'src_only_omits_outside_src',
          buildCoverage: () => [
            'COVERAGE | file=src/one.js | lines=all | mode=full',
            'COVERAGE | file=src/two.js | lines=all | mode=full',
          ],
        },
        {
          name: 'partial_outside_src',
          buildCoverage: () => [
            'COVERAGE | file=docs/arch.md | lines=all | mode=full',
            'COVERAGE | file=root-app.js | lines=1-1 | mode=full',
            'COVERAGE | file=src/one.js | lines=all | mode=full',
            'COVERAGE | file=src/two.js | lines=all | mode=full',
          ],
        },
        {
          name: 'explicit_exclusion_and_full_rest',
          buildCoverage: () => [
            'COVERAGE | file=docs/arch.md | lines=all | mode=excluded | reason=generated_doc',
            'COVERAGE | file=root-app.js | lines=all | mode=full',
            'COVERAGE | file=src/one.js | lines=all | mode=full',
            'COVERAGE | file=src/two.js | lines=all | mode=full',
          ],
        },
        {
          name: 'complete_all_root',
          buildCoverage: (_m, files) => files.map((f) => `COVERAGE | file=${f} | lines=all | mode=full`),
        },
      ],
    });

    assert.deepEqual(plan.target, ['.'], `${dotTarget}: plan.target should be ['.']`);
    for (const w of workers) {
      assert.equal(w.shardTargets, undefined, `${dotTarget}: --no-shard must keep shardTargets undefined`);
      assert.deepEqual([...w.owns].sort(), eligible, `${dotTarget}: owns must match real eligible root inventory`);
      assert.equal(w.owns.includes('lib'), false, `${dotTarget}: must not invent nonexistent lib`);
      assert.equal(w.owns.includes('README.md'), false, `${dotTarget}: must not invent nonexistent README.md`);
    }

    const allMemberHandles = members.map((m) => m.handle).sort();
    for (const r of results) {
      const expectDone = r.scenario === 'complete_all_root' || r.scenario === 'explicit_exclusion_and_full_rest';
      assert.equal(r.cp.status === 'completed', expectDone, `${dotTarget}/${r.scenario}: checkpoint=${r.cp.status}`);
      assert.equal(r.resume.status === 'completed', expectDone, `${dotTarget}/${r.scenario}: resume=${r.resume.status}`);
      assert.deepEqual(r.pending, expectDone ? [] : allMemberHandles, `${dotTarget}/${r.scenario}: pending handles`);
      assert.equal(
        r.report.completeAuditGate.completeAuditAllowed,
        expectDone,
        `${dotTarget}/${r.scenario}: report completeAuditAllowed`
      );
      assert.equal(
        r.report.readinessScore,
        expectDone ? 100 : null,
        `${dotTarget}/${r.scenario}: report readinessScore`
      );
      if (r.scenario === 'partial_outside_src') {
        const rootCov = (r.cp.coveredFiles || []).find((c) => c.file === 'root-app.js');
        assert.ok(rootCov, `${dotTarget}/partial: expected root-app.js in checkpoint.coveredFiles`);
        assert.equal(rootCov.lines, '1-1', `${dotTarget}/partial: checkpoint must preserve 1-1 range`);
      }
    }

    // Narrower explicit --target src --no-shard on the SAME workspace must NOT broaden to root-app.js or docs/arch.md
    if (dotTarget === '.') {
      const narrow = runScenarioCycle({
        cwd,
        env,
        target: 'src',
        allEligibleFiles: ['src/one.js', 'src/two.js'],
        scenarios: [
          {
            name: 'src_complete_without_root_files',
            buildCoverage: () => [
              'COVERAGE | file=src/one.js | lines=all | mode=full',
              'COVERAGE | file=src/two.js | lines=all | mode=full',
            ],
          },
        ],
      });
      assert.deepEqual(narrow.plan.target, ['src']);
      assert.match(narrow.plan.coverageFormat, /mode=full\|.*excluded.*\| reason=<optional; required for excluded>/);
      const narrowSeededByRecipient = new Map(
        parseBoard(narrow.originalBoard).posts.map((p) => [p.to, p.body])
      );
      for (const m of narrow.members) {
        assert.equal(m.coverageScope, undefined, `narrow --target src must not set coverageScope on ${m.handle}`);
        const textsToCheck = [
          ['plan.json brief', m.brief],
          ['seeded board post', narrowSeededByRecipient.get(m.handle) || ''],
        ];
        if (m.briefPath) {
          textsToCheck.push(['saved brief file', fs.readFileSync(path.join(cwd, m.briefPath), 'utf8')]);
        }
        for (const [label, text] of textsToCheck) {
          assert.equal(
            text.includes('Effective coverage scope:'),
            false,
            `narrow --target src ${label} for ${m.handle} must not emit abbreviated root-scope notice`
          );
          assert.equal(
            text.includes('abbreviated bounded display list'),
            false,
            `narrow --target src ${label} for ${m.handle} must not claim abbreviated display list`
          );
          const budgetLines = text
            .split('\n')
            .filter((l) => l.trimStart().startsWith('Turn budget: recommendedMaxTurns='));
          assert.equal(
            budgetLines.length,
            1,
            `narrow --target src ${label} for ${m.handle} must contain exactly 1 authoritative Turn budget line, got ${budgetLines.length}`
          );
          assert.ok(
            budgetLines[0].startsWith(`Turn budget: recommendedMaxTurns=${m.recommendedMaxTurns} (`),
            `narrow --target src ${label} for ${m.handle} Turn budget must match recommendedMaxTurns=${m.recommendedMaxTurns}, got: ${budgetLines[0]}`
          );
          if (m.kind === 'worker') {
            assert.match(
              text,
              /Coverage format: COVERAGE \| file=<repo-rel-path> \| lines=<start-end\|all> \| mode=full\|.*excluded \| reason=<optional; required for excluded>/,
              `narrow --target src ${label} for ${m.handle} must include excluded+reason in Coverage format`
            );
          }
        }
      }
      assert.equal(
        narrow.originalBoard.includes('Effective coverage scope:'),
        false,
        'narrow --target src seeded board must not emit root coverageScope notice'
      );
      for (const w of narrow.workers) {
        assert.deepEqual(w.owns, ['src'], 'narrow --target src must preserve owns=[src] without broadening');
      }
      const r = narrow.results[0];
      assert.equal(r.cp.status, 'completed');
      assert.equal(r.resume.status, 'completed');
      assert.deepEqual(r.pending, []);
      assert.equal(r.report.completeAuditGate.completeAuditAllowed, true);
      assert.equal(r.report.readinessScore, 100);
    }
  }

  // 2. Root "--target . --no-shard" with > 32 top-level root files (exceeding MAX_FLASHMOB_SLICE_OWNS)
  const manyBase = fs.realpathSync(createIsolatedHome(t, 'cfm-cli-root-many-'));
  const manyDir = path.join(manyBase, 'repo');
  fs.mkdirSync(manyDir, { recursive: true });
  fs.mkdirSync(path.join(manyDir, 'node_modules', 'pkg'), { recursive: true });
  fs.mkdirSync(path.join(manyDir, 'assets'), { recursive: true });
  const manyEnv = { HOME: manyBase, USERPROFILE: manyBase, CREW_CONFIG_DIR: path.join(manyBase, '.crew-cfg') };
  const manyFiles = [];
  for (let i = 1; i <= 36; i += 1) {
    const name = `r${String(i).padStart(2, '0')}.js`;
    manyFiles.push(name);
    fs.writeFileSync(path.join(manyDir, name), `export const v${i} = ${i};\nexport const w${i} = ${i + 1};\n`, 'utf8');
  }
  fs.writeFileSync(path.join(manyDir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');
  fs.writeFileSync(path.join(manyDir, 'assets', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));

  const manyRun = runScenarioCycle({
    cwd: manyDir,
    env: manyEnv,
    target: '.',
    allEligibleFiles: manyFiles,
    scenarios: [
      {
        name: 'only_first_32_owns_covered',
        buildCoverage: (m) => m.owns.map((f) => `COVERAGE | file=${f} | lines=all | mode=full`),
      },
      {
        name: 'all_36_root_files_covered',
        buildCoverage: (_m, files) => files.map((f) => `COVERAGE | file=${f} | lines=all | mode=full`),
      },
    ],
  });

  const seededPostsByRecipient = new Map(
    parseBoard(manyRun.originalBoard).posts.map((p) => [p.to, p.body])
  );
  for (const w of manyRun.workers) {
    assert.equal(w.owns.length, 32, 'owns must remain bounded at MAX_FLASHMOB_SLICE_OWNS (32)');
    assert.deepEqual(w.coverageScope, ['.'], 'truncated root owns must attach coverageScope=["."]');
    assert.equal(w.shardTargets, undefined);
    const textsToCheck = [
      ['plan.json brief', w.brief],
      ['seeded board post', seededPostsByRecipient.get(w.handle) || ''],
    ];
    if (w.briefPath) {
      textsToCheck.push(['saved brief file', fs.readFileSync(path.join(manyDir, w.briefPath), 'utf8')]);
    }
    for (const [label, text] of textsToCheck) {
      assert.match(
        text,
        /Effective coverage scope: full eligible root inventory \(\.; all 36 eligible files — You inspect \(read-only\) above is an abbreviated bounded display list capped at 32\/36 paths, omitting 4 additional eligible file\(s\) \(e\.g\. r33\.js, r34\.js, r35\.js, r36\.js\)\)/,
        `${w.handle} ${label} must clearly state full eligible root scope and abbreviated bounded display list`
      );
      assert.match(
        text,
        /Completion rule:.*every eligible file under \. \(all 36 files\)/,
        `${w.handle} ${label} must state full root completion rule`
      );
      assert.match(
        text,
        /Scope exclusions:.*node_modules.*1 binary file\(s\).*mode=excluded/,
        `${w.handle} ${label} must state automatic and explicit exclusions`
      );
      assert.match(
        text,
        /Coverage format: COVERAGE \| file=<repo-rel-path> \| lines=<start-end\|all> \| mode=full\|.*excluded \| reason=<optional; required for excluded>/,
        `${w.handle} ${label} Coverage format must consistently include excluded with reason`
      );
      const budgetLines = text
        .split('\n')
        .filter((l) => l.trimStart().startsWith('Turn budget: recommendedMaxTurns='));
      assert.equal(
        budgetLines.length,
        1,
        `${w.handle} ${label} must have exactly 1 authoritative Turn budget line (no conflicting 170 vs ${w.recommendedMaxTurns})`
      );
      assert.ok(
        budgetLines[0].startsWith(`Turn budget: recommendedMaxTurns=${w.recommendedMaxTurns} (`),
        `${w.handle} ${label} Turn budget must match final recommendedMaxTurns=${w.recommendedMaxTurns}, got: ${budgetLines[0]}`
      );
    }
  }
  const manyVerifiers = manyRun.members.filter((m) => m.kind === 'verifier');
  assert.ok(manyVerifiers.length >= 2, 'expected independent verifiers in 36-file plan');
  for (const v of manyVerifiers) {
    assert.deepEqual(v.coverageScope, ['.'], `verifier ${v.handle} must also carry coverageScope=["."]`);
    const textsToCheck = [
      ['plan.json brief', v.brief],
      ['seeded board post', seededPostsByRecipient.get(v.handle) || ''],
    ];
    if (v.briefPath) {
      textsToCheck.push(['saved brief file', fs.readFileSync(path.join(manyDir, v.briefPath), 'utf8')]);
    }
    for (const [label, text] of textsToCheck) {
      assert.match(
        text,
        /Effective coverage scope: full eligible root inventory \(\.; all 36 eligible files — You check above is an abbreviated bounded display list capped at 32\/36 paths, omitting 4 additional eligible file\(s\) \(e\.g\. r33\.js, r34\.js, r35\.js, r36\.js\)\)/,
        `verifier ${v.handle} ${label} must clearly state full eligible root scope and abbreviated You check list`
      );
      assert.match(
        text,
        new RegExp(`Verifier scope check: Confirm ${(v.checks || []).join(', ')} covered the full eligible root inventory \\(\\., all 36 eligible files\\)`),
        `verifier ${v.handle} ${label} must instruct verifier to check full eligible root inventory`
      );
      assert.match(
        text,
        /Scope exclusions:.*node_modules.*1 binary file\(s\).*mode=excluded/,
        `verifier ${v.handle} ${label} must state automatic and explicit exclusions`
      );
      const budgetLines = text
        .split('\n')
        .filter((l) => l.trimStart().startsWith('Turn budget: recommendedMaxTurns='));
      assert.equal(
        budgetLines.length,
        1,
        `verifier ${v.handle} ${label} must have exactly 1 authoritative Turn budget line (no conflicting 105 vs ${v.recommendedMaxTurns})`
      );
      assert.ok(
        budgetLines[0].startsWith(`Turn budget: recommendedMaxTurns=${v.recommendedMaxTurns} (`),
        `verifier ${v.handle} ${label} Turn budget must match final recommendedMaxTurns=${v.recommendedMaxTurns}, got: ${budgetLines[0]}`
      );
    }
  }
  const [only32, all36] = manyRun.results;
  assert.notEqual(only32.cp.status, 'completed', 'reading only 32 of 36 root files must not complete checkpoint');
  assert.notEqual(only32.resume.status, 'completed', 'reading only 32 of 36 root files must not complete resume');
  assert.equal(only32.report.completeAuditGate.completeAuditAllowed, false);
  assert.equal(only32.report.readinessScore, null);
  assert.equal(all36.cp.status, 'completed', 'reading all 36 root files must complete checkpoint');
  assert.equal(all36.resume.status, 'completed', 'reading all 36 root files must complete resume');
  assert.deepEqual(all36.pending, []);
  assert.equal(all36.report.completeAuditGate.completeAuditAllowed, true);
  assert.equal(all36.report.readinessScore, 100);

  // 3. Bounded sample check when omitted root files exceed the 8-item preview cap (45 root files -> +5 more)
  for (let i = 37; i <= 45; i += 1) {
    fs.writeFileSync(path.join(manyDir, `r${String(i).padStart(2, '0')}.js`), `export const v${i} = ${i};\n`, 'utf8');
  }
  const boundedPlanRes = runCli(
    [
      'audit-plan',
      '--name',
      'root-bounded-45',
      '--host',
      'codex',
      '--architecture',
      'flat',
      '--target',
      '.',
      '--personas',
      'propellerhead,neckbeard',
      '--max-turns',
      '120',
      '--write-artifacts',
      '--no-shard',
      '--json',
    ],
    {
      env: manyEnv,
      cwd: manyDir,
      readStdin: () => {
        throw new Error('unexpected stdin');
      },
    }
  );
  assert.equal(boundedPlanRes.ok, true);
  const boundedPlan = JSON.parse(fs.readFileSync(path.join(manyDir, '.crew/audit/root-bounded-45/plan.json'), 'utf8'));
  const boundedBoard = fs.readFileSync(path.join(manyDir, boundedPlan.waves[0].boardPath), 'utf8');
  const boundedPostsByRecipient = new Map(parseBoard(boundedBoard).posts.map((p) => [p.to, p.body]));
  for (const m of boundedPlan.waves[0].members.filter((x) => x.kind !== 'monitor')) {
    assert.equal(m.recommendedMaxTurns, 120, `${m.handle} must honor explicit --max-turns 120 override`);
    assert.match(m.brief, /capped at 32\/45 paths, omitting 13 additional eligible file\(s\) \(e\.g\. r33\.js, .*r40\.js, \+5 more\)/);
    assert.equal(m.brief.includes('r41.js'), false, `bounded brief for ${m.handle} must not dump omitted paths past sample cap`);
    for (const text of [m.brief, boundedPostsByRecipient.get(m.handle) || '']) {
      const budgetLines = text
        .split('\n')
        .filter((l) => l.trimStart().startsWith('Turn budget: recommendedMaxTurns='));
      assert.equal(budgetLines.length, 1, `explicit --max-turns 120 for ${m.handle} must emit exactly 1 Turn budget line`);
      assert.ok(
        budgetLines[0].startsWith('Turn budget: recommendedMaxTurns=120 ('),
        `explicit --max-turns 120 for ${m.handle} must use 120, got: ${budgetLines[0]}`
      );
    }
  }
  assert.match(boundedBoard, /capped at 32\/45 paths, omitting 13 additional eligible file\(s\) \(e\.g\. r33\.js, .*r40\.js, \+5 more\)/);
  assert.equal(boundedBoard.includes('r41.js'), false, 'seeded board omitted sample must remain strictly bounded');
});
