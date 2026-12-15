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
const { planFlashmob, appendBoardPost } = require('../lib/flashmob');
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
const { runCli } = require('../bin/crew-flashmob');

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
  assert.equal(retryResult.actualModel, 'gpt-6.2-sol');
  assert.equal(retryResult.actualEffort, 'medium');
  assert.equal(retryResult.fallbackAttempted, true);
  assert.match(retryResult.fallbackReason, /unknown_model_fallback:gpt-5\.5-mini->gpt-6\.2-sol/);
  assert.equal(retryResult.hostRunId, 'codex-run-fallback-01');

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
  const workerIngest1 = ingestWorkerOutput({
    boardPath: boardRel,
    plan: plan.waves[0].plan,
    from: 'propellerhead-audit',
    to: 'coordinator',
    cwd: nestedRoot,
    body: 'NO_FINDINGS | Independent worker verification complete.\nCOVERAGE | file=src/queue/handoff.js | lines=all | mode=full',
    executionMeta: {
      role: 'worker',
      hostRunId: 'codex-thread-prop-01',
      status: 'completed',
      requestedModel: 'gpt-5.5-mini',
      actualModel: 'gpt-6.3-astra',
      requestedEffort: 'high',
      actualEffort: 'high',
      scope: ['src/queue/handoff.js'],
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
    body: 'NO_FINDINGS | Independent worker verification complete.\nCOVERAGE | file=src/queue/handoff.js | lines=all | mode=full',
    executionMeta: {
      role: 'worker',
      hostRunId: 'codex-thread-prop-01',
      status: 'completed',
      requestedModel: 'gpt-5.5-mini',
      actualModel: 'gpt-6.3-astra',
      requestedEffort: 'high',
      actualEffort: 'high',
      scope: ['src/queue/handoff.js'],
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
